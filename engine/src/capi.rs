// SPDX-License-Identifier: GPL-3.0-or-later
//! The C interface in include/inkleaf_engine.h. The header is where each
//! function is explained; this file only turns C's pointers and strings into
//! Rust's types and back.
//!
//! Every function catches panics, so a bug in the engine becomes an error
//! the app can show instead of bringing the app down with it.

#![allow(clippy::missing_safety_doc)]

use crate::document::{Document, Version};
use crate::editor::{DrawOptions, Editor};
use crate::export;
use crate::model::{Annot, Decor, FormValue, OutlineItem, Rect, TextStyle};
use crate::text::{self, fonts, scripts::Script};
use crate::pdf;
use crate::pdfium::{Bitmap, OpenError, PageText, PdfDocument, Pdfium, PixelOrder, RenderRequest};
use std::cell::RefCell;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub const IK_OK: c_int = 0;
pub const IK_ERR_FAILED: c_int = -1;
pub const IK_ERR_PASSWORD: c_int = -2;
pub const IK_ERR_DAMAGED: c_int = -3;
pub const IK_ERR_SECURITY: c_int = -4;
pub const IK_ERR_NO_PDFIUM: c_int = -5;
pub const IK_ERR_CANCELLED: c_int = -6;
pub const IK_ERR_ARGUMENT: c_int = -7;
pub const IK_ERR_OTHER_DEVICE: c_int = -8;
pub const IK_ERR_GONE: c_int = -9;
pub const IK_ERR_OFFLINE: c_int = -10;

const DRAW_NO_ANNOTATIONS: c_int = 1 << 0;
const DRAW_LCD_TEXT: c_int = 1 << 1;
const DRAW_GRAYSCALE: c_int = 1 << 2;
const DRAW_PRINTING: c_int = 1 << 3;
const DRAW_ENHANCED: c_int = 1 << 4;

// --- errors ---------------------------------------------------------------------------

thread_local! {
    static LAST_ERROR: RefCell<CString> = RefCell::new(CString::default());
    static LAST_CODE: std::cell::Cell<c_int> = const { std::cell::Cell::new(IK_OK) };
}

/// Remembers why a call failed and hands back its code.
fn fail(code: c_int, why: impl Into<String>) -> c_int {
    let why = why.into().replace('\0', " ");
    LAST_ERROR.with(|e| *e.borrow_mut() = CString::new(why).unwrap_or_default());
    LAST_CODE.with(|c| c.set(code));
    code
}

fn open_error(e: OpenError) -> c_int {
    let code = match e {
        OpenError::Password => IK_ERR_PASSWORD,
        OpenError::Damaged => IK_ERR_DAMAGED,
        OpenError::Security => IK_ERR_SECURITY,
        OpenError::Other(_) => IK_ERR_FAILED,
    };
    fail(code, e.to_string())
}

/// Runs `f`, turning a panic into `fallback` and an error message.
fn guard<T>(fallback: T, f: impl FnOnce() -> T) -> T {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or_else(|_| {
        fail(IK_ERR_FAILED, "Something went wrong inside InkLeaf's PDF engine.");
        fallback
    })
}

/// For calls that return a status: `Ok` is IK_OK, `Err` a code already recorded.
fn status(f: impl FnOnce() -> Result<c_int, c_int>) -> c_int {
    guard(IK_ERR_FAILED, || f().unwrap_or_else(|code| code))
}

/// For calls that hand back a pointer: null on failure.
fn pointer<T>(f: impl FnOnce() -> Result<*mut T, c_int>) -> *mut T {
    guard(std::ptr::null_mut(), || f().unwrap_or(std::ptr::null_mut()))
}

#[no_mangle]
pub extern "C" fn ik_last_error() -> *const c_char {
    LAST_ERROR.with(|e| e.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn ik_last_error_code() -> c_int {
    LAST_CODE.with(|c| c.get())
}

#[no_mangle]
pub extern "C" fn ik_version() -> *const c_char {
    concat!(env!("CARGO_PKG_VERSION"), "\0").as_ptr().cast()
}

// --- reading what the app passes in -------------------------------------------------------

unsafe fn bytes_in<'a>(data: *const u8, len: usize) -> Result<&'a [u8], c_int> {
    match (data.is_null(), len) {
        (_, 0) => Ok(&[]),
        (true, _) => Err(fail(IK_ERR_ARGUMENT, "No data was given.")),
        // SAFETY: the caller promises `len` readable bytes at `data`
        (false, _) => Ok(std::slice::from_raw_parts(data, len)),
    }
}

unsafe fn text_in<'a>(text: *const c_char, what: &str) -> Result<&'a str, c_int> {
    if text.is_null() {
        return Err(fail(IK_ERR_ARGUMENT, format!("No {what} was given.")));
    }
    // SAFETY: the caller promises a zero-terminated string
    CStr::from_ptr(text).to_str().map_err(|_| fail(IK_ERR_ARGUMENT, format!("The {what} isn't valid UTF-8.")))
}

unsafe fn optional_text_in<'a>(text: *const c_char, what: &str) -> Result<Option<&'a str>, c_int> {
    if text.is_null() { Ok(None) } else { text_in(text, what).map(Some) }
}

unsafe fn json_in<T: serde::de::DeserializeOwned>(text: *const c_char, what: &str) -> Result<T, c_int> {
    let text = text_in(text, what)?;
    serde_json::from_str(text).map_err(|e| fail(IK_ERR_ARGUMENT, format!("The {what} doesn't fit: {e}")))
}

unsafe fn ids_in(text: *const c_char) -> Result<Vec<String>, c_int> {
    json_in::<Vec<String>>(text, "page list")
}

unsafe fn out<'a, T>(ptr: *mut T) -> Result<&'a mut T, c_int> {
    // SAFETY: the caller gives somewhere valid to write, or null
    ptr.as_mut().ok_or_else(|| fail(IK_ERR_ARGUMENT, "Nowhere was given to put the result."))
}

unsafe fn editor<'a>(editor: *const IkEditor) -> Result<&'a IkEditor, c_int> {
    // SAFETY: the caller passes an editor from ik_editor_open, or null
    editor.as_ref().ok_or_else(|| fail(IK_ERR_ARGUMENT, "No document was given."))
}

unsafe fn editor_mut<'a>(editor: *mut IkEditor) -> Result<&'a mut IkEditor, c_int> {
    // SAFETY: as above, and the caller doesn't share it between threads mid-call
    editor.as_mut().ok_or_else(|| fail(IK_ERR_ARGUMENT, "No document was given."))
}

fn failed(why: String) -> c_int {
    fail(IK_ERR_FAILED, why)
}

/// 1 if something changed, 0 if not.
fn changed(yes: bool) -> Result<c_int, c_int> {
    Ok(yes as c_int)
}

// --- handing things back -----------------------------------------------------------------

#[repr(C)]
pub struct IkBytes {
    pub data: *mut u8,
    pub len: usize,
}

fn bytes_out(bytes: Vec<u8>) -> IkBytes {
    let boxed = bytes.into_boxed_slice();
    let len = boxed.len();
    IkBytes { data: Box::into_raw(boxed).cast(), len }
}

#[no_mangle]
pub unsafe extern "C" fn ik_bytes_free(bytes: IkBytes) {
    if !bytes.data.is_null() {
        // SAFETY: made by bytes_out with this exact length
        drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(bytes.data, bytes.len)));
    }
}

fn string_out(text: String) -> *mut c_char {
    CString::new(text.replace('\0', " ")).unwrap_or_default().into_raw()
}

fn json_out<T: serde::Serialize>(value: &T) -> Result<*mut c_char, c_int> {
    serde_json::to_string(value).map(string_out).map_err(|e| failed(format!("Couldn't write JSON: {e}")))
}

#[no_mangle]
pub unsafe extern "C" fn ik_string_free(text: *mut c_char) {
    if !text.is_null() {
        // SAFETY: made by string_out
        drop(CString::from_raw(text));
    }
}

#[repr(C)]
pub struct IkBitmap {
    pub pixels: *mut u8,
    pub width: u32,
    pub height: u32,
}

fn bitmap_out(bitmap: Bitmap) -> IkBitmap {
    let IkBytes { data, .. } = bytes_out(bitmap.pixels);
    IkBitmap { pixels: data, width: bitmap.width, height: bitmap.height }
}

#[no_mangle]
pub unsafe extern "C" fn ik_bitmap_free(bitmap: IkBitmap) {
    let len = bitmap.width as usize * bitmap.height as usize * 4;
    ik_bytes_free(IkBytes { data: bitmap.pixels, len });
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct IkChar {
    pub ch: u32,
    pub left: f32,
    pub bottom: f32,
    pub right: f32,
    pub top: f32,
    pub font_size: f32,
    pub angle: f32,
    pub font: u32,
    pub generated: u8,
}

pub struct IkText {
    chars: Vec<IkChar>,
    fonts: Vec<CString>,
}

fn text_out(text: PageText) -> *mut IkText {
    let chars = text
        .chars
        .iter()
        .map(|c| IkChar {
            ch: c.ch as u32,
            left: c.bounds[0] as f32,
            bottom: c.bounds[1] as f32,
            right: c.bounds[2] as f32,
            top: c.bounds[3] as f32,
            font_size: c.font_size as f32,
            angle: c.angle as f32,
            font: c.font as u32,
            generated: c.generated as u8,
        })
        .collect();
    let fonts = text.fonts.into_iter().map(|f| CString::new(f.replace('\0', " ")).unwrap_or_default()).collect();
    Box::into_raw(Box::new(IkText { chars, fonts }))
}

#[no_mangle]
pub unsafe extern "C" fn ik_text_count(text: *const IkText) -> usize {
    text.as_ref().map_or(0, |t| t.chars.len())
}

#[no_mangle]
pub unsafe extern "C" fn ik_text_chars(text: *const IkText) -> *const IkChar {
    text.as_ref().map_or(std::ptr::null(), |t| t.chars.as_ptr())
}

#[no_mangle]
pub unsafe extern "C" fn ik_text_font(text: *const IkText, index: usize) -> *const c_char {
    text.as_ref().and_then(|t| t.fonts.get(index)).map_or(std::ptr::null(), |f| f.as_ptr())
}

#[no_mangle]
pub unsafe extern "C" fn ik_text_free(text: *mut IkText) {
    if !text.is_null() {
        // SAFETY: made by text_out
        drop(Box::from_raw(text));
    }
}

// --- starting up and cancelling ----------------------------------------------------------------

#[no_mangle]
pub unsafe extern "C" fn ik_start(library: *const c_char) -> c_int {
    status(|| {
        let path = optional_text_in(library, "PDFium path")?;
        Pdfium::start(path.map(Path::new)).map(|_| IK_OK).map_err(|why| fail(IK_ERR_NO_PDFIUM, why))
    })
}

fn pdfium() -> Result<Pdfium, c_int> {
    Pdfium::running().ok_or_else(|| fail(IK_ERR_NO_PDFIUM, "PDFium hasn't been started."))
}

pub struct IkCancel(Arc<AtomicBool>);

#[no_mangle]
pub extern "C" fn ik_cancel_new() -> *mut IkCancel {
    Box::into_raw(Box::new(IkCancel(Arc::new(AtomicBool::new(false)))))
}

#[no_mangle]
pub unsafe extern "C" fn ik_cancel_set(cancel: *mut IkCancel) {
    if let Some(c) = cancel.as_ref() {
        c.0.store(true, Ordering::Relaxed);
    }
}

#[no_mangle]
pub unsafe extern "C" fn ik_cancel_free(cancel: *mut IkCancel) {
    if !cancel.is_null() {
        // SAFETY: made by ik_cancel_new. A request still holding the flag keeps its own Arc.
        drop(Box::from_raw(cancel));
    }
}

unsafe fn cancel_in(cancel: *const IkCancel) -> Option<Arc<AtomicBool>> {
    cancel.as_ref().map(|c| c.0.clone())
}

fn order_in(order: c_int) -> PixelOrder {
    if order == 1 { PixelOrder::Rgba } else { PixelOrder::Bgra }
}

fn tile_in(x: c_int, y: c_int, w: c_int, h: c_int) -> Option<(i32, i32, i32, i32)> {
    (w > 0 && h > 0).then_some((x, y, w, h))
}

fn drawn(result: Result<Option<Bitmap>, String>, into: &mut IkBitmap) -> Result<c_int, c_int> {
    match result.map_err(failed)? {
        Some(bitmap) => {
            *into = bitmap_out(bitmap);
            Ok(IK_OK)
        }
        None => Err(fail(IK_ERR_CANCELLED, "Cancelled.")),
    }
}

// --- a PDF on its own ---------------------------------------------------------------------------

pub struct IkPdf(PdfDocument);

#[no_mangle]
pub unsafe extern "C" fn ik_pdf_open(data: *const u8, len: usize, password: *const c_char, error: *mut c_int) -> *mut IkPdf {
    let mut code = IK_OK;
    let pdf = pointer(|| {
        let result = (|| {
            let bytes = bytes_in(data, len)?;
            let password = optional_text_in(password, "password")?;
            let doc = pdfium()?.open(bytes.into(), password).map_err(open_error)?;
            Ok(Box::into_raw(Box::new(IkPdf(doc))))
        })();
        if let Err(c) = result {
            code = c;
        }
        result
    });
    if let Some(e) = error.as_mut() {
        *e = if pdf.is_null() && code == IK_OK { IK_ERR_FAILED } else { code };
    }
    pdf
}

#[no_mangle]
pub unsafe extern "C" fn ik_pdf_close(pdf: *mut IkPdf) {
    if !pdf.is_null() {
        guard((), || drop(Box::from_raw(pdf)));
    }
}

#[no_mangle]
pub unsafe extern "C" fn ik_pdf_page_count(pdf: *const IkPdf) -> c_int {
    guard(0, || pdf.as_ref().map_or(0, |p| p.0.page_count() as c_int))
}

unsafe fn pdf_in<'a>(pdf: *const IkPdf) -> Result<&'a PdfDocument, c_int> {
    pdf.as_ref().map(|p| &p.0).ok_or_else(|| fail(IK_ERR_ARGUMENT, "No PDF was given."))
}

fn page_in(page: c_int) -> Result<usize, c_int> {
    usize::try_from(page).map_err(|_| fail(IK_ERR_ARGUMENT, "No such page."))
}

#[repr(C)]
pub struct IkPageGeometry {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub rotate: i32,
}

#[no_mangle]
pub unsafe extern "C" fn ik_pdf_page_geometry(pdf: *const IkPdf, page: c_int, into: *mut IkPageGeometry) -> c_int {
    status(|| {
        let g = pdf_in(pdf)?.geometry(page_in(page)?).map_err(failed)?;
        *out(into)? = IkPageGeometry { x: g.view.x, y: g.view.y, width: g.view.w, height: g.view.h, rotate: g.rotate };
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_pdf_draw(
    pdf: *const IkPdf,
    page: c_int,
    rotation: c_int,
    scale: f64,
    tile_x: c_int,
    tile_y: c_int,
    tile_width: c_int,
    tile_height: c_int,
    order: c_int,
    flags: c_int,
    cancel: *const IkCancel,
    into: *mut IkBitmap,
) -> c_int {
    status(|| {
        let into = out(into)?;
        let request = RenderRequest {
            rotation: (rotation >= 0).then_some(rotation),
            tile: tile_in(tile_x, tile_y, tile_width, tile_height),
            order: order_in(order),
            annotations: flags & DRAW_NO_ANNOTATIONS == 0,
            lcd_text: flags & DRAW_LCD_TEXT != 0,
            grayscale: flags & DRAW_GRAYSCALE != 0,
            for_printing: flags & DRAW_PRINTING != 0,
            cancel: cancel_in(cancel),
            ..RenderRequest::page(page_in(page)?, scale)
        };
        drawn(pdf_in(pdf)?.render(request), into)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_pdf_text(pdf: *const IkPdf, page: c_int, into: *mut *mut IkText) -> c_int {
    status(|| {
        let into = out(into)?;
        *into = text_out(pdf_in(pdf)?.text(page_in(page)?).map_err(failed)?);
        Ok(IK_OK)
    })
}

// --- whole-file tools ------------------------------------------------------------------------------

#[repr(C)]
pub struct IkInspection {
    pub encrypted: u8,
    pub opens_without_password: u8,
    pub page_count: u32,
}

#[no_mangle]
pub unsafe extern "C" fn ik_file_inspect(data: *const u8, len: usize, into: *mut IkInspection) -> c_int {
    status(|| {
        let into = out(into)?;
        let i = pdf::inspect(bytes_in(data, len)?).map_err(|why| fail(IK_ERR_DAMAGED, why))?;
        *into = IkInspection {
            encrypted: i.encrypted as u8,
            opens_without_password: i.opens_without_password as u8,
            page_count: i.page_count as u32,
        };
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_file_decrypt(data: *const u8, len: usize, password: *const c_char, into: *mut IkBytes) -> c_int {
    status(|| {
        let into = out(into)?;
        let password = optional_text_in(password, "password")?.unwrap_or("");
        *into = bytes_out(pdf::decrypt(bytes_in(data, len)?, password).map_err(|why| fail(IK_ERR_PASSWORD, why))?);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_file_repair(data: *const u8, len: usize, into: *mut IkBytes) -> c_int {
    status(|| {
        let into = out(into)?;
        let (bytes, _pages) = pdf::repair(bytes_in(data, len)?).map_err(|why| fail(IK_ERR_DAMAGED, why))?;
        *into = bytes_out(bytes);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_file_compress(data: *const u8, len: usize, level: c_int, into: *mut IkBytes, report: *mut *mut c_char) -> c_int {
    status(|| {
        let into = out(into)?;
        let level = match level {
            0 => pdf::compress::Level::Light,
            2 => pdf::compress::Level::Strong,
            _ => pdf::compress::Level::Balanced,
        };
        let (bytes, what) = pdf::compress_pdf(bytes_in(data, len)?, level).map_err(failed)?;
        if let Some(r) = report.as_mut() {
            *r = json_out(&what)?;
        }
        *into = bytes_out(bytes);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_file_protect(data: *const u8, len: usize, request: *const c_char, into: *mut IkBytes) -> c_int {
    status(|| {
        let into = out(into)?;
        let request: pdf::ProtectRequest = json_in(request, "protection settings")?;
        *into = bytes_out(pdf::protect(bytes_in(data, len)?, &request).map_err(failed)?);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_file_redact(data: *const u8, len: usize, jobs: *const c_char, into: *mut IkBytes, report: *mut *mut c_char) -> c_int {
    status(|| {
        let into = out(into)?;
        let jobs: Vec<pdf::RedactJob> = json_in(jobs, "redaction boxes")?;
        let (bytes, what) = pdf::redact(bytes_in(data, len)?, &jobs).map_err(failed)?;
        if let Some(r) = report.as_mut() {
            *r = json_out(&what)?;
        }
        *into = bytes_out(bytes);
        Ok(IK_OK)
    })
}

// --- editing ---------------------------------------------------------------------------------------

pub struct IkEditor(Editor);

#[no_mangle]
pub unsafe extern "C" fn ik_editor_open(data: *const u8, len: usize, name: *const c_char, path: *const c_char, error: *mut c_int) -> *mut IkEditor {
    let mut code = IK_OK;
    let editor = pointer(|| {
        let result = (|| {
            let bytes = bytes_in(data, len)?.to_vec();
            let name = text_in(name, "file name")?;
            let path = optional_text_in(path, "path")?;
            let pdfium = pdfium()?;
            let doc = Document::open(bytes, name, path).map_err(|why| fail(IK_ERR_DAMAGED, why))?;
            Ok(Box::into_raw(Box::new(IkEditor(Editor::new(doc, pdfium)))))
        })();
        if let Err(c) = result {
            code = c;
        }
        result
    });
    if let Some(e) = error.as_mut() {
        *e = if editor.is_null() && code == IK_OK { IK_ERR_FAILED } else { code };
    }
    editor
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_free(editor: *mut IkEditor) {
    if !editor.is_null() {
        guard((), || drop(Box::from_raw(editor)));
    }
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_pages(e: *const IkEditor) -> *mut c_char {
    pointer(|| json_out(&editor(e)?.0.doc.pages()))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_marks(e: *const IkEditor, page_id: *const c_char) -> *mut c_char {
    pointer(|| json_out(&editor(e)?.0.doc.annots(text_in(page_id, "page id")?)))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_forms(e: *const IkEditor) -> *mut c_char {
    pointer(|| json_out(editor(e)?.0.doc.forms()))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_decor(e: *const IkEditor) -> *mut c_char {
    pointer(|| json_out(editor(e)?.0.doc.decor()))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_outline(e: *const IkEditor) -> *mut c_char {
    pointer(|| json_out(&editor(e)?.0.doc.outline()))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_sources(e: *const IkEditor) -> *mut c_char {
    pointer(|| {
        let sources: Vec<serde_json::Value> = editor(e)?
            .0
            .doc
            .sources()
            .map(|s| serde_json::json!({ "id": s.id, "name": s.name, "pages": s.pages }))
            .collect();
        json_out(&sources)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_page_pixels(e: *const IkEditor, page_id: *const c_char, scale: f64, width: *mut u32, height: *mut u32) -> c_int {
    status(|| {
        let (w, h) = editor(e)?.0.page_pixels(text_in(page_id, "page id")?, scale).ok_or_else(|| fail(IK_ERR_ARGUMENT, "No such page."))?;
        *out(width)? = w;
        *out(height)? = h;
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_draw(
    e: *mut IkEditor,
    page_id: *const c_char,
    scale: f64,
    tile_x: c_int,
    tile_y: c_int,
    tile_width: c_int,
    tile_height: c_int,
    order: c_int,
    flags: c_int,
    cancel: *const IkCancel,
    into: *mut IkBitmap,
) -> c_int {
    status(|| {
        let into = out(into)?;
        let options = DrawOptions {
            scale,
            tile: tile_in(tile_x, tile_y, tile_width, tile_height),
            order: order_in(order),
            hide_saved_annotations: flags & DRAW_NO_ANNOTATIONS != 0,
            lcd_text: flags & DRAW_LCD_TEXT != 0,
            grayscale: flags & DRAW_GRAYSCALE != 0,
            for_printing: flags & DRAW_PRINTING != 0,
            cancel: cancel_in(cancel),
            enhance: flags & DRAW_ENHANCED != 0,
        };
        drawn(editor_mut(e)?.0.draw(text_in(page_id, "page id")?, &options), into)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_text(e: *mut IkEditor, page_id: *const c_char, into: *mut *mut IkText) -> c_int {
    status(|| {
        let into = out(into)?;
        *into = text_out((*editor_mut(e)?.0.text(text_in(page_id, "page id")?).map_err(failed)?).clone());
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_add_mark(e: *mut IkEditor, page_id: *const c_char, annot: *const c_char) -> c_int {
    status(|| {
        let doc = &mut editor_mut(e)?.0.doc;
        let page = text_in(page_id, "page id")?;
        if doc.page(page).is_none() {
            return Err(fail(IK_ERR_ARGUMENT, "No such page."));
        }
        doc.add_annot(page, json_in::<Annot>(annot, "mark")?);
        changed(true)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_update_mark(e: *mut IkEditor, page_id: *const c_char, annot: *const c_char) -> c_int {
    status(|| changed(editor_mut(e)?.0.doc.update_annot(text_in(page_id, "page id")?, json_in::<Annot>(annot, "mark")?)))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_remove_mark(e: *mut IkEditor, page_id: *const c_char, annot_id: *const c_char) -> c_int {
    status(|| changed(editor_mut(e)?.0.doc.remove_annot(text_in(page_id, "page id")?, text_in(annot_id, "mark id")?)))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_bring_to_front(e: *mut IkEditor, page_id: *const c_char, annot_id: *const c_char) -> c_int {
    status(|| changed(editor_mut(e)?.0.doc.bring_to_front(text_in(page_id, "page id")?, text_in(annot_id, "mark id")?)))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_set_form(e: *mut IkEditor, name: *const c_char, value: *const c_char) -> c_int {
    status(|| changed(editor_mut(e)?.0.doc.set_form(text_in(name, "field name")?, json_in::<FormValue>(value, "field value")?)))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_set_decor(e: *mut IkEditor, decor: *const c_char) -> c_int {
    status(|| changed(editor_mut(e)?.0.doc.set_decor(json_in::<Decor>(decor, "decor")?)))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_set_outline(e: *mut IkEditor, outline: *const c_char) -> c_int {
    status(|| changed(editor_mut(e)?.0.doc.set_outline(json_in::<Option<Vec<OutlineItem>>>(outline, "bookmarks")?)))
}

fn as_strs(ids: &[String]) -> Vec<&str> {
    ids.iter().map(String::as_str).collect()
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_set_crop(e: *mut IkEditor, page_ids: *const c_char, crop: *const c_char) -> c_int {
    status(|| {
        let ids = ids_in(page_ids)?;
        let crop = json_in::<Option<Rect>>(crop, "crop box")?;
        changed(editor_mut(e)?.0.doc.set_crop(&as_strs(&ids), crop))
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_rotate_pages(e: *mut IkEditor, page_ids: *const c_char, degrees: c_int) -> c_int {
    status(|| {
        if degrees % 90 != 0 {
            return Err(fail(IK_ERR_ARGUMENT, "Pages turn in quarter turns."));
        }
        let ids = ids_in(page_ids)?;
        changed(editor_mut(e)?.0.doc.rotate_pages(&as_strs(&ids), degrees))
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_delete_pages(e: *mut IkEditor, page_ids: *const c_char) -> c_int {
    status(|| {
        let ids = ids_in(page_ids)?;
        changed(editor_mut(e)?.0.doc.delete_pages(&as_strs(&ids)).map_err(failed)?)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_move_pages(e: *mut IkEditor, page_ids: *const c_char, to: c_int) -> c_int {
    status(|| {
        let ids = ids_in(page_ids)?;
        changed(editor_mut(e)?.0.doc.move_pages(&as_strs(&ids), to.max(0) as usize))
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_add_source(e: *mut IkEditor, data: *const u8, len: usize, name: *const c_char) -> *mut c_char {
    pointer(|| {
        let bytes = bytes_in(data, len)?.to_vec();
        let name = text_in(name, "file name")?;
        let id = editor_mut(e)?.0.doc.add_source(bytes, name).map_err(|why| fail(IK_ERR_DAMAGED, why))?;
        Ok(string_out(id))
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_insert_pages(e: *mut IkEditor, at: c_int, pages: *const c_char) -> *mut c_char {
    pointer(|| {
        let pages: Vec<(String, usize)> = json_in(pages, "page list")?;
        let created = editor_mut(e)?.0.insert_pages(at.max(0) as usize, &pages);
        if created.is_empty() && !pages.is_empty() {
            return Err(fail(IK_ERR_ARGUMENT, "None of those pages exist."));
        }
        json_out(&created)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_add_picture(e: *mut IkEditor, data: *const u8, len: usize) -> *mut c_char {
    pointer(|| {
        let bytes = bytes_in(data, len)?.to_vec();
        let id = editor_mut(e)?.0.doc.add_asset(bytes).map_err(|why| fail(IK_ERR_ARGUMENT, why))?;
        Ok(string_out(id))
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_commit(e: *mut IkEditor) -> c_int {
    status(|| changed(editor_mut(e)?.0.doc.commit()))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_revert(e: *mut IkEditor) {
    guard((), || {
        if let Ok(e) = editor_mut(e) {
            e.0.doc.revert();
        }
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_undo(e: *mut IkEditor) -> c_int {
    status(|| changed(editor_mut(e)?.0.doc.undo()))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_redo(e: *mut IkEditor) -> c_int {
    status(|| changed(editor_mut(e)?.0.doc.redo()))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_can_undo(e: *const IkEditor) -> c_int {
    guard(0, || editor(e).map_or(0, |e| e.0.doc.can_undo() as c_int))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_can_redo(e: *const IkEditor) -> c_int {
    guard(0, || editor(e).map_or(0, |e| e.0.doc.can_redo() as c_int))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_is_dirty(e: *const IkEditor) -> c_int {
    guard(0, || editor(e).map_or(0, |e| e.0.doc.is_dirty() as c_int))
}

// --- saving ----------------------------------------------------------------------------------------

pub struct IkSavePoint(Version);

#[no_mangle]
pub unsafe extern "C" fn ik_editor_save_point(e: *const IkEditor) -> *mut IkSavePoint {
    pointer(|| Ok(Box::into_raw(Box::new(IkSavePoint(editor(e)?.0.doc.version())))))
}

#[no_mangle]
pub unsafe extern "C" fn ik_save_point_free(point: *mut IkSavePoint) {
    if !point.is_null() {
        // SAFETY: made by ik_editor_save_point
        drop(Box::from_raw(point));
    }
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_save(e: *const IkEditor, page_ids: *const c_char, into: *mut IkBytes, warnings: *mut *mut c_char) -> c_int {
    status(|| {
        let into = out(into)?;
        let doc = &editor(e)?.0.doc;
        let ids = if page_ids.is_null() { None } else { Some(ids_in(page_ids)?) };
        let saved = export::export(doc, ids.as_deref()).map_err(failed)?;
        if let Some(w) = warnings.as_mut() {
            *w = json_out(&saved.warnings)?;
        }
        *into = bytes_out(saved.bytes);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_mark_saved(e: *mut IkEditor, name: *const c_char, path: *const c_char, point: *const IkSavePoint) -> c_int {
    status(|| {
        let name = text_in(name, "file name")?;
        let path = optional_text_in(path, "path")?;
        let point = point.as_ref().ok_or_else(|| fail(IK_ERR_ARGUMENT, "No save point was given."))?;
        editor_mut(e)?.0.doc.mark_saved(name, path, point.0.clone());
        Ok(IK_OK)
    })
}

// --- fonts and text --------------------------------------------------------------------------------

fn source_in(source: c_int) -> fonts::Source {
    if source == 1 { fonts::Source::Document } else { fonts::Source::System }
}

fn index_in(index: c_int) -> Result<u32, c_int> {
    u32::try_from(index).map_err(|_| fail(IK_ERR_ARGUMENT, "A font's index can't be negative."))
}

#[no_mangle]
pub unsafe extern "C" fn ik_fonts_add(key: *const c_char, name: *const c_char, source: c_int, bold: c_int, italic: c_int, path: *const c_char, index: c_int) -> c_int {
    status(|| {
        let origin = fonts::Origin::Path(text_in(path, "font path")?.into());
        fonts::add_face(text_in(key, "font key")?, text_in(name, "font name")?, source_in(source), bold != 0, italic != 0, origin, index_in(index)?);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_fonts_add_data(
    key: *const c_char,
    name: *const c_char,
    source: c_int,
    bold: c_int,
    italic: c_int,
    data: *const u8,
    len: usize,
    index: c_int,
) -> c_int {
    status(|| {
        let origin = fonts::Origin::Bytes(bytes_in(data, len)?.into());
        fonts::add_face(text_in(key, "font key")?, text_in(name, "font name")?, source_in(source), bold != 0, italic != 0, origin, index_in(index)?);
        Ok(IK_OK)
    })
}

unsafe fn script_in(script: *const c_char) -> Result<Script, c_int> {
    let name = text_in(script, "writing system")?;
    Script::from_name(name).ok_or_else(|| fail(IK_ERR_ARGUMENT, format!("\"{name}\" isn't a writing system InkLeaf knows.")))
}

#[no_mangle]
pub unsafe extern "C" fn ik_fonts_add_script(script: *const c_char, bold: c_int, italic: c_int, path: *const c_char, index: c_int) -> c_int {
    status(|| {
        let origin = fonts::Origin::Path(text_in(path, "font path")?.into());
        fonts::add_script_face(script_in(script)?, bold != 0, italic != 0, origin, index_in(index)?);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_fonts_set_han(script: *const c_char) -> c_int {
    status(|| {
        let script = script_in(script)?;
        if !script.is_cjk() {
            return Err(fail(IK_ERR_ARGUMENT, "Chinese characters take \"sc\", \"tc\", \"jp\" or \"kr\" forms."));
        }
        fonts::set_han(script);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub extern "C" fn ik_fonts_list() -> *mut c_char {
    pointer(|| {
        let list: Vec<serde_json::Value> = fonts::families()
            .into_iter()
            .map(|f| {
                serde_json::json!({
                    "key": f.key,
                    "name": f.name,
                    "source": if f.source == fonts::Source::Document { "document" } else { "system" },
                    "styles": f.styles,
                })
            })
            .collect();
        json_out(&list)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_text_measure(style: *const c_char, width: *mut f64, height: *mut f64) -> c_int {
    status(|| {
        let style: TextStyle = json_in(style, "text style")?;
        let (w, h) = text::measure(&style);
        *out(width)? = w;
        *out(height)? = h;
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_text_missing_scripts(style: *const c_char) -> *mut c_char {
    pointer(|| {
        let style: TextStyle = json_in(style, "text style")?;
        let names: Vec<&str> = text::missing_scripts(&style).into_iter().map(Script::name).collect();
        json_out(&names)
    })
}

// --- headers, footers and the rest ---------------------------------------------------------

#[no_mangle]
pub unsafe extern "C" fn ik_editor_set_date_text(e: *mut IkEditor, date: *const c_char) -> c_int {
    status(|| {
        let date = optional_text_in(date, "date")?.map(str::to_string);
        editor_mut(e)?.0.doc.date_text = date;
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_decor_texts(e: *const IkEditor, page_id: *const c_char) -> *mut c_char {
    pointer(|| {
        let doc = &editor(e)?.0.doc;
        let page = doc.page(text_in(page_id, "page id")?).ok_or_else(|| fail(IK_ERR_ARGUMENT, "No such page."))?;
        json_out(&crate::decor::decor_texts(doc, page))
    })
}

// --- reading what's on the pages and in the file ----------------------------------------------------

#[no_mangle]
pub unsafe extern "C" fn ik_editor_text_runs(e: *mut IkEditor, page_id: *const c_char) -> *mut c_char {
    pointer(|| {
        let runs = editor_mut(e)?.0.text_runs(text_in(page_id, "page id")?).map_err(failed)?;
        json_out(&*runs)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_replacement_at(e: *mut IkEditor, page_id: *const c_char, x: f64, y: f64) -> *mut c_char {
    pointer(|| {
        let found = editor_mut(e)?.0.replacement_at(text_in(page_id, "page id")?, x, y).map_err(failed)?;
        json_out(&found.map(Annot::Replace))
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_find(e: *mut IkEditor, query: *const c_char, match_case: c_int) -> *mut c_char {
    pointer(|| {
        let found = editor_mut(e)?.0.find(text_in(query, "search")?, match_case != 0).map_err(failed)?;
        json_out(&found)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_file_bookmarks(e: *const IkEditor) -> *mut c_char {
    pointer(|| json_out(&editor(e)?.0.file_bookmarks().map_err(failed)?))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_adopt_notes(e: *mut IkEditor) -> c_int {
    status(|| Ok(editor_mut(e)?.0.adopt_notes().map_err(failed)? as c_int))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_form_widgets(e: *const IkEditor) -> *mut c_char {
    pointer(|| {
        let widgets: Vec<serde_json::Value> = editor(e)?
            .0
            .form_widgets()
            .map_err(failed)?
            .into_iter()
            .map(|(page_id, w)| {
                let mut entry = serde_json::to_value(&w).unwrap_or_default();
                if let Some(map) = entry.as_object_mut() {
                    map.remove("page");
                    map.insert("pageId".into(), page_id.into());
                }
                entry
            })
            .collect();
        json_out(&widgets)
    })
}

// --- selecting text, blank pages, pictures -----------------------------------------------------------

fn caret_in(caret: c_int) -> Result<usize, c_int> {
    usize::try_from(caret).map_err(|_| fail(IK_ERR_ARGUMENT, "A caret can't be negative."))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_caret_at(e: *mut IkEditor, page_id: *const c_char, x: f64, y: f64, caret: *mut c_int) -> c_int {
    status(|| {
        let into = out(caret)?;
        match editor_mut(e)?.0.caret_at(text_in(page_id, "page id")?, x, y).map_err(failed)? {
            Some(at) => {
                *into = at as c_int;
                Ok(1)
            }
            None => Ok(0),
        }
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_word_at(e: *mut IkEditor, page_id: *const c_char, x: f64, y: f64, start: *mut c_int, end: *mut c_int) -> c_int {
    status(|| {
        let (start, end) = (out(start)?, out(end)?);
        match editor_mut(e)?.0.word_at(text_in(page_id, "page id")?, x, y).map_err(failed)? {
            Some((a, b)) => {
                *start = a as c_int;
                *end = b as c_int;
                Ok(1)
            }
            None => Ok(0),
        }
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_selected_text(e: *mut IkEditor, page_id: *const c_char, from: c_int, to: c_int) -> *mut c_char {
    pointer(|| {
        let text = editor_mut(e)?.0.selected_text(text_in(page_id, "page id")?, caret_in(from)?, caret_in(to)?).map_err(failed)?;
        Ok(string_out(text))
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_selection_quads(e: *mut IkEditor, page_id: *const c_char, from: c_int, to: c_int) -> *mut c_char {
    pointer(|| json_out(&editor_mut(e)?.0.selection_quads(text_in(page_id, "page id")?, caret_in(from)?, caret_in(to)?).map_err(failed)?))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_insert_blank_pages(e: *mut IkEditor, at: c_int, count: c_int, width: f64, height: f64) -> *mut c_char {
    pointer(|| {
        let count = usize::try_from(count).map_err(|_| fail(IK_ERR_ARGUMENT, "Can't add a negative number of pages."))?;
        let ids = editor_mut(e)?.0.insert_blank_pages(at.max(0) as usize, count, width, height).map_err(|why| fail(IK_ERR_ARGUMENT, why))?;
        json_out(&ids)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_pdf_page_picture(pdf: *const IkPdf, page: c_int, dpi: f64, format: c_int, quality: c_int, into: *mut IkBytes) -> c_int {
    status(|| {
        let into = out(into)?;
        if !(dpi.is_finite() && (36.0..=1200.0).contains(&dpi)) {
            return Err(fail(IK_ERR_ARGUMENT, "Pictures can be made at 36 to 1200 dpi."));
        }
        let format = if format == 1 { crate::pictures::Format::Jpeg(quality.clamp(1, 100) as u8) } else { crate::pictures::Format::Png };
        let picture = pdf_in(pdf)?.render(RenderRequest::page(page_in(page)?, dpi / 72.0)).map_err(failed)?.ok_or_else(|| fail(IK_ERR_CANCELLED, "Cancelled."))?;
        *into = bytes_out(crate::pictures::encode(&picture, format).map_err(failed)?);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_images_to_pdf(images: *const IkBytes, count: usize, fit: c_int, into: *mut IkBytes) -> c_int {
    status(|| {
        let into = out(into)?;
        if images.is_null() && count > 0 {
            return Err(fail(IK_ERR_ARGUMENT, "No pictures were given."));
        }
        // SAFETY: the caller gives `count` IkBytes, each pointing at its picture
        let list = if count == 0 { &[][..] } else { std::slice::from_raw_parts(images, count) };
        let pictures: Vec<Vec<u8>> = list.iter().map(|b| bytes_in(b.data, b.len).map(<[u8]>::to_vec)).collect::<Result<_, _>>()?;
        let fit = if fit == 1 { crate::pictures::Fit::Natural } else { crate::pictures::Fit::A4 };
        *into = bytes_out(crate::pictures::images_to_pdf(&pictures, fit).map_err(failed)?);
        Ok(IK_OK)
    })
}

// --- PDF/A and compare -------------------------------------------------------------------------------

#[no_mangle]
pub unsafe extern "C" fn ik_file_pdfa(data: *const u8, len: usize, title: *const c_char, fonts_dir: *const c_char, into: *mut IkBytes, report: *mut *mut c_char) -> c_int {
    status(|| {
        let into = out(into)?;
        let title = optional_text_in(title, "title")?.unwrap_or("Document");
        let fonts = text_in(fonts_dir, "fonts folder")?;
        let made = pdf::pdfa::to_pdfa(bytes_in(data, len)?, title, Path::new(fonts)).map_err(failed)?;
        if let Some(r) = report.as_mut() {
            *r = json_out(&serde_json::json!({ "warnings": made.warnings, "fontsEmbedded": made.fonts_embedded }))?;
        }
        *into = bytes_out(made.bytes);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_compare(first: *const u8, first_len: usize, second: *const u8, second_len: usize, changes: *mut *mut c_char) -> c_int {
    status(|| {
        let into = out(changes)?;
        let found = crate::compare::compare(&pdfium()?, bytes_in(first, first_len)?, bytes_in(second, second_len)?).map_err(failed)?;
        *into = json_out(&found)?;
        Ok(IK_OK)
    })
}

// --- text recognition (OCR) ------------------------------------------------------------------

/// Told how many pages are done; returning 0 stops (what's read is kept).
pub type IkProgress = Option<unsafe extern "C" fn(context: *mut c_void, done: c_int, total: c_int) -> c_int>;

#[no_mangle]
pub unsafe extern "C" fn ik_ocr_start(library: *const c_char, tessdata: *const c_char) -> c_int {
    status(|| {
        let library = text_in(library, "Tesseract library")?;
        let tessdata = text_in(tessdata, "language folder")?;
        crate::ocr::Tesseract::start(Path::new(library), Path::new(tessdata)).map_err(failed)?;
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_has_text(e: *mut IkEditor, page_id: *const c_char) -> c_int {
    status(|| Ok(editor_mut(e)?.0.has_text(text_in(page_id, "page id")?).map_err(failed)? as c_int))
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_recognise(
    e: *mut IkEditor,
    page_ids: *const c_char,
    languages: *const c_char,
    progress: IkProgress,
    context: *mut c_void,
    words: *mut c_int,
) -> c_int {
    status(|| {
        let editor = editor_mut(e)?;
        let ids = ids_in(page_ids)?;
        let languages = text_in(languages, "languages")?;
        let mut tell = |done: usize, total: usize| match progress {
            // SAFETY: the app's own function, given back its own context
            Some(f) => unsafe { f(context, done as c_int, total as c_int) != 0 },
            None => true,
        };
        let (pages, found) = editor.0.recognise(&ids, languages, &mut tell).map_err(failed)?;
        if let Some(words) = words.as_mut() {
            *words = found as c_int;
        }
        Ok(pages as c_int)
    })
}

// --- enhance pages -----------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn ik_enhance_presets() -> *mut c_char {
    pointer(|| {
        let list: Vec<serde_json::Value> =
            crate::enhance::presets().into_iter().map(|(id, settings)| serde_json::json!({ "id": id, "settings": settings })).collect();
        json_out(&list)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_editor_set_enhance(e: *mut IkEditor, settings: *const c_char) -> c_int {
    status(|| {
        let editor = editor_mut(e)?;
        editor.0.enhance = if settings.is_null() { Default::default() } else { json_in(settings, "enhance settings")? };
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_enhanced_copy(
    data: *const u8,
    len: usize,
    settings: *const c_char,
    progress: IkProgress,
    context: *mut c_void,
    out_pdf: *mut IkBytes,
) -> c_int {
    status(|| {
        let into = out(out_pdf)?;
        let settings: crate::enhance::Enhance = json_in(settings, "enhance settings")?;
        let mut tell = |done: usize, total: usize| match progress {
            // SAFETY: the app's own function, given back its own context
            Some(f) => unsafe { f(context, done as c_int, total as c_int) != 0 },
            None => true,
        };
        let copy = crate::enhance::enhanced_copy(&pdfium()?, bytes_in(data, len)?, &settings, &mut tell).map_err(failed)?;
        *into = bytes_out(copy);
        Ok(IK_OK)
    })
}

// --- share securely ------------------------------------------------------------------------------

use crate::share::{self, DeviceKey, LockedError, Pickup};

#[no_mangle]
pub extern "C" fn ik_share_new_code() -> *mut c_char {
    pointer(|| Ok(string_out(share::new_share_code().map_err(failed)?)))
}

#[no_mangle]
pub unsafe extern "C" fn ik_share_check_code(typed: *const c_char) -> *mut c_char {
    pointer(|| Ok(share::as_share_code(text_in(typed, "code")?).map(string_out).unwrap_or(std::ptr::null_mut())))
}

#[no_mangle]
pub unsafe extern "C" fn ik_code_group(code: *const c_char) -> *mut c_char {
    pointer(|| Ok(string_out(share::group_code(text_in(code, "code")?))))
}

#[no_mangle]
pub unsafe extern "C" fn ik_device_key_new(private_key: *mut IkBytes) -> c_int {
    status(|| {
        let into = out(private_key)?;
        *into = bytes_out(DeviceKey::generate().map_err(failed)?.private_bytes().to_vec());
        Ok(IK_OK)
    })
}

unsafe fn device_key_in(data: *const u8, len: usize) -> Result<DeviceKey, c_int> {
    DeviceKey::from_bytes(bytes_in(data, len)?).map_err(|e| fail(IK_ERR_ARGUMENT, e))
}

#[no_mangle]
pub unsafe extern "C" fn ik_device_receive_code(private_key: *const u8, len: usize) -> *mut c_char {
    pointer(|| Ok(string_out(device_key_in(private_key, len)?.receive_code())))
}

#[no_mangle]
pub unsafe extern "C" fn ik_receive_code_check(code: *const c_char) -> c_int {
    status(|| {
        let code = text_in(code, "receive code")?;
        Ok(if share::public_key_from(code).is_some() {
            1
        } else if share::looks_like_receive_code(code) {
            2
        } else {
            0
        })
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_lock_for_device(data: *const u8, len: usize, receive_code: *const c_char, name: *const c_char, out_pdf: *mut IkBytes) -> c_int {
    status(|| {
        let into = out(out_pdf)?;
        let recipient = share::public_key_from(text_in(receive_code, "receive code")?)
            .ok_or_else(|| fail(IK_ERR_ARGUMENT, "That receive code isn't right. Check it was copied in full."))?;
        let locked = share::lock_for(&recipient, text_in(name, "name")?, bytes_in(data, len)?).map_err(failed)?;
        *into = bytes_out(share::wrap_locked(&locked).map_err(failed)?);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_is_device_locked(data: *const u8, len: usize) -> c_int {
    status(|| Ok(share::is_device_locked(bytes_in(data, len)?) as c_int))
}

#[no_mangle]
pub unsafe extern "C" fn ik_open_device_locked(
    data: *const u8,
    len: usize,
    private_key: *const u8,
    key_len: usize,
    name: *mut *mut c_char,
    out_pdf: *mut IkBytes,
) -> c_int {
    status(|| {
        let into = out(out_pdf)?;
        let key = device_key_in(private_key, key_len)?;
        match share::open_device_locked(bytes_in(data, len)?, &key) {
            Ok((sent_as, pdf)) => {
                if let Some(name) = name.as_mut() {
                    *name = string_out(sent_as);
                }
                *into = bytes_out(pdf);
                Ok(IK_OK)
            }
            Err(LockedError::OtherDevice) => Err(fail(IK_ERR_OTHER_DEVICE, "This PDF was locked for someone else's device.")),
            Err(LockedError::Damaged) => Err(fail(IK_ERR_DAMAGED, "This locked PDF is damaged and can't be opened.")),
        }
    })
}

/// A pickup code and what comes from it.
pub struct IkPickup(Pickup);

#[no_mangle]
pub extern "C" fn ik_pickup_new() -> *mut IkPickup {
    pointer(|| Ok(Box::into_raw(Box::new(IkPickup(share::new_pickup().map_err(failed)?)))))
}

#[no_mangle]
pub unsafe extern "C" fn ik_pickup_read(text: *const c_char, nearby: *mut *mut c_char) -> *mut IkPickup {
    pointer(|| {
        let Some((pickup, addresses)) = share::read_pickup(text_in(text, "pickup code")?) else {
            return Err(fail(IK_ERR_ARGUMENT, "That isn't a pickup code. Check it was copied in full."));
        };
        if let Some(nearby) = nearby.as_mut() {
            *nearby = json_out(&addresses)?;
        }
        Ok(Box::into_raw(Box::new(IkPickup(pickup))))
    })
}

unsafe fn pickup_in<'a>(pickup: *const IkPickup) -> Result<&'a Pickup, c_int> {
    // SAFETY: the caller passes a pickup from ik_pickup_new or ik_pickup_read, or null
    pickup.as_ref().map(|p| &p.0).ok_or_else(|| fail(IK_ERR_ARGUMENT, "No pickup code was given."))
}

#[no_mangle]
pub unsafe extern "C" fn ik_pickup_info(pickup: *const IkPickup) -> *mut c_char {
    pointer(|| {
        let p = pickup_in(pickup)?;
        json_out(&serde_json::json!({ "code": p.code, "id": p.id, "check": p.check, "deleteToken": p.delete_token }))
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_pickup_link(pickup: *const IkPickup, nearby: *const c_char) -> *mut c_char {
    pointer(|| {
        let addresses: Vec<String> = if nearby.is_null() { Vec::new() } else { json_in(nearby, "addresses")? };
        Ok(string_out(share::pickup_link(pickup_in(pickup)?, &addresses)))
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_pickup_seal(pickup: *const IkPickup, name: *const c_char, data: *const u8, len: usize, sealed: *mut IkBytes) -> c_int {
    status(|| {
        let into = out(sealed)?;
        *into = bytes_out(share::seal_for_pickup(pickup_in(pickup)?, text_in(name, "name")?, bytes_in(data, len)?).map_err(failed)?);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_pickup_open(pickup: *const IkPickup, data: *const u8, len: usize, name: *mut *mut c_char, file: *mut IkBytes) -> c_int {
    status(|| {
        let into = out(file)?;
        let (sent_as, bytes) = share::open_pickup(pickup_in(pickup)?, bytes_in(data, len)?)
            .ok_or_else(|| fail(IK_ERR_DAMAGED, "This file didn't come with that code, or it was damaged on the way."))?;
        if let Some(name) = name.as_mut() {
            *name = string_out(sent_as);
        }
        *into = bytes_out(bytes);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_pickup_free(pickup: *mut IkPickup) {
    if !pickup.is_null() {
        // SAFETY: made by ik_pickup_new or ik_pickup_read, freed once
        drop(Box::from_raw(pickup));
    }
}

// --- sending pickups -----------------------------------------------------------------------------

use crate::send::{self, SendEvent};

#[no_mangle]
pub unsafe extern "C" fn ik_relay_set(url: *const c_char) -> c_int {
    status(|| {
        send::set_relay(optional_text_in(url, "relay address")?);
        Ok(IK_OK)
    })
}

/// Told what happens to a file being sent: state is 0 uploading (with a
/// percent), 1 uploaded, 2 upload failed (with a message), 3 taken over Wi-Fi.
pub type IkSendEvent = Option<unsafe extern "C" fn(context: *mut c_void, id: *const c_char, state: c_int, percent: c_int, message: *const c_char)>;

/// The app's function and context, carried to the threads that send.
struct Listener {
    f: unsafe extern "C" fn(*mut c_void, *const c_char, c_int, c_int, *const c_char),
    context: usize,
}

#[no_mangle]
pub unsafe extern "C" fn ik_pickup_send(pickup: *const IkPickup, sealed: *const u8, len: usize, events: IkSendEvent, context: *mut c_void, nearby: *mut *mut c_char) -> c_int {
    status(|| {
        let p = pickup_in(pickup)?;
        let data = bytes_in(sealed, len)?.to_vec();
        let listener = events.map(|f| Listener { f, context: context as usize });
        let report: send::Report = std::sync::Arc::new(move |id: &str, event: SendEvent| {
            let Some(l) = &listener else { return };
            let (state, percent, message) = match event {
                SendEvent::Uploading(p) => (0, p as c_int, String::new()),
                SendEvent::Uploaded => (1, 100, String::new()),
                SendEvent::UploadFailed(m) => (2, 0, m),
                SendEvent::Taken => (3, 100, String::new()),
            };
            let id = CString::new(id).unwrap_or_default();
            let message = CString::new(message).unwrap_or_default();
            // SAFETY: the app's own function, given back its own context, which it keeps alive while sending
            unsafe { (l.f)(l.context as *mut c_void, id.as_ptr(), state, percent, message.as_ptr()) };
        });
        let addresses = send::start_sending(p, data, report);
        if let Some(nearby) = nearby.as_mut() {
            *nearby = json_out(&addresses)?;
        }
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_pickup_stop(pickup: *const IkPickup) -> c_int {
    status(|| {
        send::stop_sending(&pickup_in(pickup)?.id);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_pickup_fetch(pickup: *const IkPickup, nearby: *const c_char, sealed: *mut IkBytes, via: *mut c_int) -> c_int {
    status(|| {
        let into = out(sealed)?;
        let p = pickup_in(pickup)?;
        let addresses: Vec<String> = if nearby.is_null() { Vec::new() } else { json_in(nearby, "addresses")? };
        match send::fetch(p, &addresses) {
            Ok((data, how)) => {
                *into = bytes_out(data);
                if let Some(via) = via.as_mut() {
                    *via = match how {
                        send::Via::Wifi => 0,
                        send::Via::Internet => 1,
                    };
                }
                Ok(IK_OK)
            }
            Err(send::FetchError::Gone) => Err(fail(IK_ERR_GONE, "That file isn't there any more. It may have been picked up already, or it was sent more than 7 days ago.")),
            Err(send::FetchError::Offline) => Err(fail(IK_ERR_OFFLINE, "This device seems to be offline.")),
        }
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_pickup_forget(pickup: *const IkPickup) -> c_int {
    status(|| {
        send::forget(pickup_in(pickup)?);
        Ok(IK_OK)
    })
}

// --- translate PDF -------------------------------------------------------------------------------

/// A translation under way, for one document's pages.
pub struct IkTranslation {
    job: Option<crate::translate::Translation>,
    page_ids: Vec<String>,
}

#[no_mangle]
pub unsafe extern "C" fn ik_translation_new(e: *mut IkEditor, page_ids: *const c_char, language: *const c_char, budget: usize, small: c_int) -> *mut IkTranslation {
    pointer(|| {
        let editor = editor_mut(e)?;
        let ids = match optional_text_in(page_ids, "page list")? {
            Some(_) => ids_in(page_ids)?,
            None => editor.0.doc.pages().iter().map(|p| p.id.clone()).collect(),
        };
        let lines: Vec<String> = editor.0.translation_lines(&ids).map_err(failed)?.into_iter().map(|(_, r)| r.text).collect();
        if lines.is_empty() {
            return Err(fail(IK_ERR_FAILED, "There's no text on these pages to translate. If they're scans, recognise the text first (OCR)."));
        }
        let job = crate::translate::Translation::new(lines, text_in(language, "language")?, budget, small != 0);
        Ok(Box::into_raw(Box::new(IkTranslation { job: Some(job), page_ids: ids })))
    })
}

unsafe fn translation_mut<'a>(t: *mut IkTranslation) -> Result<&'a mut crate::translate::Translation, c_int> {
    // SAFETY: the caller passes a translation from ik_translation_new, or null
    t.as_mut().and_then(|t| t.job.as_mut()).ok_or_else(|| fail(IK_ERR_ARGUMENT, "No translation was given, or it's finished."))
}

#[no_mangle]
pub unsafe extern "C" fn ik_translation_next(t: *mut IkTranslation) -> *mut c_char {
    pointer(|| match translation_mut(t)?.next_batch() {
        Some(batch) => json_out(&batch),
        None => Ok(std::ptr::null_mut()),
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_translation_answer(t: *mut IkTranslation, id: usize, reply: *const c_char) -> c_int {
    status(|| {
        let reply = optional_text_in(reply, "reply")?.unwrap_or("");
        translation_mut(t)?.answer(id, reply);
        Ok(IK_OK)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_translation_finish(t: *mut IkTranslation, e: *mut IkEditor, missed: *mut c_int) -> c_int {
    status(|| {
        let editor = editor_mut(e)?;
        // SAFETY: as in translation_mut
        let t = t.as_mut().ok_or_else(|| fail(IK_ERR_ARGUMENT, "No translation was given."))?;
        let job = t.job.take().ok_or_else(|| fail(IK_ERR_ARGUMENT, "This translation is already finished."))?;
        let (lines, left) = job.finish().map_err(failed)?;
        let changed = editor.0.apply_translation(&t.page_ids, &lines).map_err(failed)?;
        if let Some(missed) = missed.as_mut() {
            *missed = left as c_int;
        }
        Ok(changed as c_int)
    })
}

#[no_mangle]
pub unsafe extern "C" fn ik_translation_free(t: *mut IkTranslation) {
    if !t.is_null() {
        // SAFETY: made by ik_translation_new, freed once
        drop(Box::from_raw(t));
    }
}

// --- converting other files to PDF ---------------------------------------------------------------

#[no_mangle]
pub extern "C" fn ik_office_find() -> *mut c_char {
    pointer(|| Ok(crate::convert::find_office().map(|p| string_out(p.to_string_lossy().into_owned())).unwrap_or(std::ptr::null_mut())))
}

#[no_mangle]
pub unsafe extern "C" fn ik_convert_to_pdf(
    name: *const c_char,
    data: *const u8,
    len: usize,
    soffice: *const c_char,
    office_profile: *const c_char,
    pdf: *mut IkBytes,
    details: *mut *mut c_char,
) -> c_int {
    status(|| {
        let into = out(pdf)?;
        let office = match (optional_text_in(soffice, "LibreOffice")?, optional_text_in(office_profile, "LibreOffice profile")?) {
            (Some(program), Some(profile)) => Some(crate::convert::Office { soffice: program.into(), profile: profile.into() }),
            (Some(_), None) => return Err(fail(IK_ERR_ARGUMENT, "LibreOffice needs a profile folder too.")),
            _ => None,
        };
        let result = crate::convert::to_pdf(text_in(name, "file name")?, bytes_in(data, len)?, office.as_ref()).map_err(failed)?;
        let (kind, about) = match result {
            crate::convert::ToPdf::Pdf { bytes, notes } => {
                *into = bytes_out(bytes);
                (0, serde_json::json!({ "notes": notes }))
            }
            crate::convert::ToPdf::Html { html, page, notes } => {
                *into = IkBytes { data: std::ptr::null_mut(), len: 0 };
                (1, serde_json::json!({ "html": html, "page": page, "notes": notes }))
            }
        };
        if let Some(details) = details.as_mut() {
            *details = json_out(&about)?;
        }
        Ok(kind)
    })
}

// --- PDF to other formats ------------------------------------------------------------------------

#[no_mangle]
pub unsafe extern "C" fn ik_pdf_export(pdf: *const IkPdf, format: c_int, title: *const c_char, progress: IkProgress, context: *mut c_void, into: *mut IkBytes) -> c_int {
    status(|| {
        use crate::formats;
        let into = out(into)?;
        let pdf = pdf_in(pdf)?;
        let title = optional_text_in(title, "title")?.unwrap_or("Document");
        let mut tell = |done: usize, total: usize| match progress {
            // SAFETY: the app's own function, given back its own context
            Some(f) => unsafe { f(context, done as c_int, total as c_int) != 0 },
            None => true,
        };
        let bytes = match format {
            0 => formats::pdf_to_word(&formats::document_structure(pdf, &mut tell).map_err(failed)?, title).map_err(failed)?,
            1 => formats::pdf_to_excel(pdf, &mut tell).map_err(failed)?,
            2 => formats::pdf_to_powerpoint(pdf, title, &mut tell).map_err(failed)?,
            3 => formats::to_markdown(&formats::document_structure(pdf, &mut tell).map_err(failed)?).into_bytes(),
            4 => formats::to_html(&formats::document_structure(pdf, &mut tell).map_err(failed)?, title).into_bytes(),
            5 => formats::to_text(&formats::document_structure(pdf, &mut tell).map_err(failed)?).into_bytes(),
            _ => return Err(fail(IK_ERR_ARGUMENT, "That isn't a format InkLeaf can make.")),
        };
        *into = bytes_out(bytes);
        Ok(IK_OK)
    })
}
