// SPDX-License-Identifier: GPL-3.0-or-later
//! Drawing pages with PDFium, the PDF engine inside Chrome.
//!
//! PDFium isn't thread-safe: two calls at once, even on different documents,
//! can crash it. So the engine gives PDFium a thread of its own and every
//! call goes through it, one at a time. The apps can ask from any thread
//! they like (a scrolling view, a thumbnail strip, a print job) and never
//! have to think about it.
//!
//! Requests carry an optional cancel flag. When someone scrolls quickly past
//! fifty pages, the pages they've already left are dropped before they're
//! drawn instead of holding up the one they stopped at.

mod ffi;

use crate::geometry::{view_to_screen, Affine};
use crate::model::Rect;
use std::collections::HashMap;
use std::ffi::{c_int, CString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;

/// Why a PDF couldn't be opened, so the app can say the right thing (and
/// ask for a password only when one is actually needed).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenError {
    /// Locked with a password, and none (or the wrong one) was given.
    Password,
    /// Not a PDF, or too damaged to read. Worth trying `pdf::repair`.
    Damaged,
    /// Protected with a kind of security PDFium doesn't support.
    Security,
    Other(String),
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OpenError::Password => write!(f, "This PDF needs a password to open."),
            OpenError::Damaged => write!(f, "This file isn't a PDF, or it's too damaged to open."),
            OpenError::Security => write!(f, "This PDF is protected in a way InkLeaf can't open."),
            OpenError::Other(why) => write!(f, "{why}"),
        }
    }
}

/// How the four bytes of each pixel are ordered. Qt's ARGB32 images and
/// Windows bitmaps want BGRA; Android's ARGB_8888 bitmaps want RGBA.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PixelOrder {
    #[default]
    Bgra,
    Rgba,
}

/// What to draw. The page is shown the way the editor shows it: the `view`
/// area of the page (its crop, or the whole visible page), turned
/// `rotation` degrees clockwise in total, at `scale` pixels per point.
/// Only the `tile` part of that picture is drawn, so a page zoomed to 800%
/// can be drawn in screen-sized pieces.
#[derive(Debug, Clone)]
pub struct RenderRequest {
    pub page: usize,
    pub view: Option<Rect>,
    /// None shows the page turned the way the file says.
    pub rotation: Option<i32>,
    pub scale: f64,
    /// x, y, width, height in pixels of the whole (scaled, turned) page.
    /// None draws all of it.
    pub tile: Option<(i32, i32, i32, i32)>,
    pub order: PixelOrder,
    /// Draw annotations and form fields saved in the file. Usually yes.
    pub annotations: bool,
    /// Text smoothed for the screen it'll be shown on (LCD subpixels).
    pub lcd_text: bool,
    pub grayscale: bool,
    /// Drawing for a printer: annotations that are marked "don't print" stay off.
    pub for_printing: bool,
    pub cancel: Option<Arc<AtomicBool>>,
}

impl RenderRequest {
    /// The whole page, upright as PDFium sees it, at `scale` pixels per point.
    pub fn page(page: usize, scale: f64) -> RenderRequest {
        RenderRequest {
            page,
            view: None,
            rotation: None,
            scale,
            tile: None,
            order: PixelOrder::Bgra,
            annotations: true,
            lcd_text: false,
            grayscale: false,
            for_printing: false,
            cancel: None,
        }
    }
}

/// A drawn page: 32-bit pixels, rows top first, `width * 4` bytes each,
/// fully opaque (pages are drawn on white paper).
#[derive(Debug, Clone)]
pub struct Bitmap {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

/// What PDFium knows about a page's size and turn.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PageGeometry {
    /// The visible area in user space (crop box inside the media box).
    pub view: Rect,
    /// The page's own /Rotate in degrees clockwise.
    pub rotate: i32,
}

/// One character on a page, where it sits in user space and how it's set.
#[derive(Debug, Clone, PartialEq)]
pub struct TextChar {
    pub ch: char,
    /// left, bottom, right, top in user space.
    pub bounds: [f64; 4],
    pub font_size: f64,
    /// Index into `PageText::fonts`.
    pub font: usize,
    /// Degrees counter-clockwise, as the text runs.
    pub angle: f64,
    /// A space or line break PDFium added to keep words apart; not in the file.
    pub generated: bool,
    /// Where the character starts on its baseline, in user space.
    pub origin: [f64; 2],
    /// 400 is regular, 700 bold; 0 when the font doesn't say.
    pub weight: i32,
    /// The font is marked italic.
    pub italic: bool,
    /// Its fill colour, as "#rrggbb", when PDFium knows it.
    pub colour: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct PageText {
    pub chars: Vec<TextChar>,
    /// Font names, as embedded (subset prefix and all).
    pub fonts: Vec<String>,
}

impl PageText {
    pub fn text(&self) -> String {
        self.chars.iter().map(|c| c.ch).collect()
    }
}

// --- the worker thread ---------------------------------------------------------------

type Job = Box<dyn FnOnce(&mut Worker) + Send>;

struct OpenDoc {
    handle: ffi::Doc,
    /// Lets PDFium draw form fields, which it otherwise leaves out.
    form: ffi::Form,
    // PDFium reads from these for as long as the document is open
    _form_info: Box<ffi::FormInfo>,
    _bytes: Arc<[u8]>,
}

struct Worker {
    api: ffi::Api,
    docs: HashMap<u64, OpenDoc>,
    next_id: u64,
}

/// A loaded page, closed again when dropped.
struct LoadedPage<'a> {
    api: &'a ffi::Api,
    handle: ffi::Page,
    form: ffi::Form,
}

impl Drop for LoadedPage<'_> {
    fn drop(&mut self) {
        // SAFETY: the handle came from FPDF_LoadPage and is closed only here,
        // after the form has let go of it.
        unsafe {
            if !self.form.is_null() {
                (self.api.form_page_closing)(self.handle, self.form);
            }
            (self.api.close_page)(self.handle)
        }
    }
}

impl Worker {
    /// Closes a document, its form first.
    fn close(&self, doc: OpenDoc) {
        // SAFETY: open until now, and taken out of the list so it can't be closed twice
        unsafe {
            if !doc.form.is_null() {
                (self.api.form_exit)(doc.form);
            }
            (self.api.close_document)(doc.handle);
        }
    }

    fn page(&self, doc: u64, index: usize) -> Result<LoadedPage<'_>, String> {
        let open = self.docs.get(&doc).ok_or("That document is already closed.")?;
        let index = c_int::try_from(index).map_err(|_| "No such page.")?;
        // SAFETY: the document is open; PDFium checks the index itself.
        let handle = unsafe { (self.api.load_page)(open.handle, index) };
        if handle.is_null() {
            return Err(format!("Page {} couldn't be read.", index + 1));
        }
        if !open.form.is_null() {
            // SAFETY: page and form belong to the same open document
            unsafe { (self.api.form_page_loaded)(handle, open.form) };
        }
        Ok(LoadedPage { api: &self.api, handle, form: open.form })
    }

    fn geometry(&self, page: &LoadedPage) -> PageGeometry {
        let mut b = ffi::RectF::default();
        // SAFETY: page is loaded and `b` is a valid out-pointer.
        let ok = unsafe { (self.api.page_bounding_box)(page.handle, &mut b) } != 0;
        let view = if ok {
            Rect {
                x: b.left.min(b.right) as f64,
                y: b.bottom.min(b.top) as f64,
                w: (b.right - b.left).abs() as f64,
                h: (b.top - b.bottom).abs() as f64,
            }
        } else {
            // SAFETY: as above
            let (w, h) = unsafe { ((self.api.page_width)(page.handle), (self.api.page_height)(page.handle)) };
            Rect { x: 0.0, y: 0.0, w: w as f64, h: h as f64 }
        };
        // SAFETY: as above
        let quarter_turns = unsafe { (self.api.page_rotation)(page.handle) };
        PageGeometry { view, rotate: quarter_turns.rem_euclid(4) * 90 }
    }

    fn render(&self, doc: u64, request: &RenderRequest) -> Result<Bitmap, String> {
        if !(request.scale.is_finite() && request.scale > 0.0) {
            return Err("Can't draw a page at that size.".into());
        }
        let page = self.page(doc, request.page)?;
        let geometry = self.geometry(&page);
        let view = request.view.unwrap_or(geometry.view);
        let rotation = request.rotation.unwrap_or(geometry.rotate);

        // the whole page at this size, then the part of it we're drawing
        let sideways = rotation.rem_euclid(180) != 0;
        let (full_w, full_h) = if sideways { (view.h, view.w) } else { (view.w, view.h) };
        let full_w = (full_w * request.scale).round().max(1.0) as i32;
        let full_h = (full_h * request.scale).round().max(1.0) as i32;
        let (tx, ty, width, height) = request.tile.unwrap_or((0, 0, full_w, full_h));
        if width < 1 || height < 1 {
            return Err("Can't draw a page at that size.".into());
        }
        // a 4-byte pixel row must still fit in an int for PDFium
        let stride = width.checked_mul(4).ok_or("That's too big to draw in one go.")?;
        let bytes = (stride as usize).checked_mul(height as usize).ok_or("That's too big to draw in one go.")?;
        if bytes > 1 << 30 {
            return Err("That's too big to draw in one go.".into());
        }

        // PDFium first maps user space to its own upright view of the page
        // (its box, its /Rotate, in points). We undo that, then apply ours.
        let pdfium_view = view_to_screen(geometry.view, geometry.rotate, 1.0);
        let ours = view_to_screen(view, rotation, request.scale).then(&Affine::translate(-tx as f64, -ty as f64));
        let m = pdfium_view.invert().ok_or("This page has no size.")?.then(&ours);
        let matrix = ffi::Matrix { a: m.a as f32, b: m.b as f32, c: m.c as f32, d: m.d as f32, e: m.e as f32, f: m.f as f32 };
        let clip = ffi::RectF { left: 0.0, top: 0.0, right: width as f32, bottom: height as f32 };

        let mut flags = 0;
        if request.annotations {
            flags |= ffi::DRAW_ANNOTATIONS;
        }
        if request.lcd_text {
            flags |= ffi::LCD_TEXT;
        }
        if request.grayscale {
            flags |= ffi::GRAYSCALE;
        }
        if request.for_printing {
            flags |= ffi::PRINTING;
        }
        if request.order == PixelOrder::Rgba {
            flags |= ffi::REVERSE_BYTE_ORDER;
        }

        let mut pixels = vec![0u8; bytes];
        // SAFETY: `pixels` outlives the bitmap, which is destroyed below, and
        // is exactly height rows of `stride` bytes.
        unsafe {
            let bitmap = (self.api.bitmap_create)(width, height, ffi::BITMAP_BGRA, pixels.as_mut_ptr().cast(), stride);
            if bitmap.is_null() {
                return Err("Not enough memory to draw this page.".into());
            }
            // white paper first: most PDFs leave the page itself see-through
            (self.api.bitmap_fill)(bitmap, 0, 0, width, height, 0xFFFF_FFFF);
            (self.api.render_with_matrix)(bitmap, page.handle, &matrix, &clip, flags);
            // Form fields are drawn separately. Their call takes a position,
            // size and quarter turns rather than a matrix: where the page's
            // whole box lands under our transform gives exactly those.
            if request.annotations && !page.form.is_null() {
                let to_pixels = view_to_screen(view, rotation, request.scale).then(&Affine::translate(-tx as f64, -ty as f64));
                let corners = [
                    to_pixels.apply(geometry.view.x, geometry.view.y),
                    to_pixels.apply(geometry.view.x + geometry.view.w, geometry.view.y + geometry.view.h),
                ];
                let (x0, x1) = (corners[0].0.min(corners[1].0), corners[0].0.max(corners[1].0));
                let (y0, y1) = (corners[0].1.min(corners[1].1), corners[0].1.max(corners[1].1));
                let extra_turns = (rotation - geometry.rotate).rem_euclid(360) / 90;
                (self.api.form_draw)(
                    page.form,
                    bitmap,
                    page.handle,
                    x0.round() as c_int,
                    y0.round() as c_int,
                    (x1 - x0).round() as c_int,
                    (y1 - y0).round() as c_int,
                    extra_turns,
                    flags,
                );
            }
            (self.api.bitmap_destroy)(bitmap);
        }
        Ok(Bitmap { width: width as u32, height: height as u32, pixels })
    }

    fn text(&self, doc: u64, index: usize) -> Result<PageText, String> {
        let page = self.page(doc, index)?;
        let api = &self.api;
        // SAFETY: page is loaded; the text page is closed before it goes.
        unsafe {
            let text = (api.text_load_page)(page.handle);
            if text.is_null() {
                return Err(format!("The text on page {} couldn't be read.", index + 1));
            }
            let mut out = PageText::default();
            let mut font_index: HashMap<String, usize> = HashMap::new();
            let mut name_buf = vec![0u8; 256];
            for i in 0..(api.text_count_chars)(text).max(0) {
                let code = (api.text_unicode)(text, i);
                let Some(ch) = char::from_u32(code) else { continue };
                let (mut l, mut r, mut b, mut t) = (0.0, 0.0, 0.0, 0.0);
                (api.text_char_box)(text, i, &mut l, &mut r, &mut b, &mut t);

                let mut flags = 0;
                let mut needed = (api.text_font_info)(text, i, name_buf.as_mut_ptr().cast(), name_buf.len() as _, &mut flags) as usize;
                if needed > name_buf.len() {
                    name_buf.resize(needed, 0);
                    needed = (api.text_font_info)(text, i, name_buf.as_mut_ptr().cast(), name_buf.len() as _, &mut flags) as usize;
                }
                // the length PDFium reports includes the closing zero
                let name = String::from_utf8_lossy(&name_buf[..needed.saturating_sub(1).min(name_buf.len())]).into_owned();
                let next = font_index.len();
                let font = *font_index.entry(name.clone()).or_insert_with(|| {
                    out.fonts.push(name);
                    next
                });

                let (mut ox, mut oy) = (l, b);
                (api.text_char_origin)(text, i, &mut ox, &mut oy);
                let (mut cr, mut cg, mut cb, mut ca) = (0, 0, 0, 0);
                let colour = ((api.text_fill_colour)(text, i, &mut cr, &mut cg, &mut cb, &mut ca) != 0)
                    .then(|| format!("#{:02x}{:02x}{:02x}", cr.min(255), cg.min(255), cb.min(255)));
                out.chars.push(TextChar {
                    ch,
                    bounds: [l, b, r, t],
                    font_size: (api.text_font_size)(text, i),
                    font,
                    // PDFium measures clockwise (its y goes down); user space turns counter-clockwise
                    angle: (360.0 - ((api.text_char_angle)(text, i) as f64).to_degrees()).rem_euclid(360.0),
                    generated: (api.text_is_generated)(text, i) == 1,
                    origin: [ox, oy],
                    weight: (api.text_font_weight)(text, i).max(0),
                    // FontInfo flags: bit 7 (64) is italic
                    italic: flags & 64 != 0,
                    colour,
                });
            }
            (api.text_close_page)(text);
            Ok(out)
        }
    }
}

// --- the handle the rest of the engine uses ---------------------------------------------

/// The way in to PDFium. Cheap to clone; every clone talks to the same thread.
#[derive(Clone)]
pub struct Pdfium {
    jobs: Arc<Mutex<Sender<Job>>>,
}

// Held while starting, so two threads starting at once still get one PDFium.
static STARTED: Mutex<Option<Pdfium>> = Mutex::new(None);

/// Where PDFium is looked for when no path is given: beside the running
/// program (or, on Android, wherever the system keeps the app's libraries).
pub fn default_library_path() -> PathBuf {
    let name = if cfg!(windows) {
        "pdfium.dll"
    } else if cfg!(target_os = "macos") {
        "libpdfium.dylib"
    } else {
        "libpdfium.so"
    };
    if cfg!(target_os = "android") {
        return PathBuf::from(name);
    }
    std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.join(name))).unwrap_or_else(|| PathBuf::from(name))
}

impl Pdfium {
    /// Loads PDFium and starts its thread. PDFium can only be started once per
    /// process, so later calls get the one already running (whatever path
    /// they give).
    pub fn start(library: Option<&Path>) -> Result<Pdfium, String> {
        let mut started = STARTED.lock().map_err(|_| "PDFium failed to start earlier.".to_string())?;
        if let Some(running) = started.as_ref() {
            return Ok(running.clone());
        }
        let path = library.map(Path::to_path_buf).unwrap_or_else(default_library_path);
        let (jobs, inbox) = mpsc::channel::<Job>();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        thread::Builder::new()
            .name("inkleaf-pdfium".into())
            .spawn(move || {
                let api = match ffi::Api::load(&path) {
                    Ok(api) => api,
                    Err(why) => {
                        let _ = ready_tx.send(Err(why));
                        return;
                    }
                };
                // SAFETY: first and only call, on the thread that will make every other call.
                unsafe { (api.init_library)() };
                let _ = ready_tx.send(Ok(()));
                run(Worker { api, docs: HashMap::new(), next_id: 1 }, inbox);
            })
            .map_err(|e| format!("Couldn't start PDFium's thread: {e}"))?;
        ready_rx.recv().map_err(|_| "PDFium stopped while starting.".to_string())??;
        let pdfium = Pdfium { jobs: Arc::new(Mutex::new(jobs)) };
        *started = Some(pdfium.clone());
        Ok(pdfium)
    }

    /// PDFium, if it's been started.
    pub fn running() -> Option<Pdfium> {
        STARTED.lock().ok().and_then(|s| s.clone())
    }

    /// Runs `job` on PDFium's thread and waits for its answer.
    fn call<R: Send + 'static>(&self, job: impl FnOnce(&mut Worker) -> R + Send + 'static) -> Result<R, String> {
        let (reply, answer) = mpsc::sync_channel(1);
        self.send(Box::new(move |worker| {
            let _ = reply.send(job(worker));
        }))?;
        answer.recv().map_err(|_| "PDFium stopped unexpectedly.".to_string())
    }

    fn send(&self, job: Job) -> Result<(), String> {
        let jobs = self.jobs.lock().map_err(|_| "PDFium stopped unexpectedly.")?;
        jobs.send(job).map_err(|_| "PDFium stopped unexpectedly.".to_string())
    }

    /// Opens a PDF held in memory. `password` is only needed for locked files.
    pub fn open(&self, bytes: Arc<[u8]>, password: Option<&str>) -> Result<PdfDocument, OpenError> {
        let password = match password {
            Some(p) => Some(CString::new(p).map_err(|_| OpenError::Password)?),
            None => None,
        };
        let id = self
            .call(move |w| {
                let pw = password.as_ref().map_or(std::ptr::null(), |p| p.as_ptr());
                // SAFETY: `bytes` is kept with the document until it's closed.
                let handle = unsafe { (w.api.load_mem_document)(bytes.as_ptr().cast(), bytes.len(), pw) };
                if handle.is_null() {
                    // SAFETY: plain query of PDFium's last error on this thread
                    return Err(match unsafe { (w.api.last_error)() } {
                        ffi::ERR_PASSWORD => OpenError::Password,
                        ffi::ERR_SECURITY => OpenError::Security,
                        ffi::ERR_FORMAT | ffi::ERR_FILE => OpenError::Damaged,
                        code => OpenError::Other(format!("PDFium couldn't open this file (error {code}).")),
                    });
                }
                let mut form_info = ffi::FormInfo::new();
                // SAFETY: the info stays alive (boxed in OpenDoc) until the form is closed
                let form = unsafe { (w.api.form_init)(handle, (&mut *form_info as *mut ffi::FormInfo).cast()) };
                let id = w.next_id;
                w.next_id += 1;
                w.docs.insert(id, OpenDoc { handle, form, _form_info: form_info, _bytes: bytes });
                Ok(id)
            })
            .map_err(OpenError::Other)??;
        Ok(PdfDocument { id, pdfium: self.clone() })
    }
}

fn run(mut worker: Worker, inbox: Receiver<Job>) {
    // ends when every Pdfium handle is gone
    while let Ok(job) = inbox.recv() {
        // a bug in one request shouldn't take drawing down for the whole app
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| job(&mut worker)));
    }
    let open: Vec<OpenDoc> = worker.docs.drain().map(|(_, doc)| doc).collect();
    for doc in open {
        worker.close(doc);
    }
}

/// A PDF open in PDFium, for drawing and reading text. Closed when dropped.
pub struct PdfDocument {
    id: u64,
    pdfium: Pdfium,
}

impl PdfDocument {
    pub fn page_count(&self) -> usize {
        let id = self.id;
        self.pdfium
            .call(move |w| match w.docs.get(&id) {
                // SAFETY: the document is open
                Some(d) => unsafe { (w.api.page_count)(d.handle) }.max(0) as usize,
                None => 0,
            })
            .unwrap_or(0)
    }

    /// A page's visible box and own rotation.
    pub fn geometry(&self, page: usize) -> Result<PageGeometry, String> {
        let id = self.id;
        self.pdfium.call(move |w| w.page(id, page).map(|p| w.geometry(&p)))?
    }

    /// Draws (part of) a page. Returns `Ok(None)` if it was cancelled first.
    pub fn render(&self, request: RenderRequest) -> Result<Option<Bitmap>, String> {
        let id = self.id;
        self.pdfium.call(move |w| {
            if request.cancel.as_ref().is_some_and(|c| c.load(Ordering::Relaxed)) {
                return Ok(None);
            }
            w.render(id, &request).map(Some)
        })?
    }

    /// Every character on a page, with where it sits.
    pub fn text(&self, page: usize) -> Result<PageText, String> {
        let id = self.id;
        self.pdfium.call(move |w| w.text(id, page))?
    }
}

impl Drop for PdfDocument {
    fn drop(&mut self) {
        let id = self.id;
        // no need to wait: the thread closes it before anything sent later
        let _ = self.pdfium.send(Box::new(move |w| {
            if let Some(doc) = w.docs.remove(&id) {
                w.close(doc);
            }
        }));
    }
}
