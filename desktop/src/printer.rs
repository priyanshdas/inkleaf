// Sending a print job to the printer. On Windows: the system's print dialog
// (starting on the paper the preview chose), then each page, or each laid-out
// sheet, as a sharp picture. On Linux: CUPS, through `lp`.

use std::sync::Arc;

use gpui::Window;
use inkleaf_engine::pdfium::{Bitmap, PdfDocument, PixelOrder, RenderRequest};
use inkleaf_engine::print::{draw_sheet, plan_sheets, save_toner, Paper, PrintSettings, Toner};

/// Pages go to the printer at no more than this many dots per inch: crisp
/// on paper without huge memory use.
#[cfg_attr(not(windows), allow(dead_code))]
const MOST_DPI: f64 = 300.;

/// Everything needed to print, chosen in the preview.
#[derive(Clone)]
pub struct Job {
    pub pdf: Arc<PdfDocument>,
    /// The document as saved, for printers that take the PDF itself.
    /// Only Linux uses it (lp takes the file); Windows draws every page.
    #[cfg_attr(windows, allow(dead_code))]
    pub bytes: Arc<[u8]>,
    pub name: String,
    /// The pages, from zero, in order.
    pub pages: Vec<usize>,
    /// Each page's size as shown, in points.
    pub sizes: Vec<(f64, f64)>,
    pub settings: PrintSettings,
    pub toner: Toner,
    /// The paper "Usual" means here.
    pub usual: Paper,
}

impl Job {
    /// The paper and its turn the printer should start on, when the layout
    /// picks one (plain printing leaves it to the printer).
    pub fn paper(&self) -> Option<(Paper, bool)> {
        if self.settings.is_plain() {
            return None;
        }
        let plan = plan_sheets(&self.pages, &self.settings, &self.sizes, self.usual);
        Some((plan.paper, plan.landscape))
    }
}

/// A page drawn for paper, toner saved: pixels (BGRA, top row first) and
/// their size. A sideways page turns to fit upright paper and the other way.
#[cfg_attr(not(windows), allow(dead_code))]
fn page_for_paper(pdf: &PdfDocument, page: usize, dpi: f64, paper_wide: bool, toner: Toner) -> Option<Bitmap> {
    let g = pdf.geometry(page).ok()?;
    let turned = g.rotate.rem_euclid(180) != 0;
    let page_wide = if turned { g.view.h > g.view.w } else { g.view.w > g.view.h };
    let rotation = if page_wide != paper_wide { (g.rotate + 90).rem_euclid(360) } else { g.rotate };
    let request = RenderRequest { rotation: Some(rotation), for_printing: true, ..RenderRequest::page(page, dpi / 72.) };
    let mut bitmap = pdf.render(request).ok()??;
    save_toner(&mut bitmap.pixels, PixelOrder::Bgra, toner);
    Some(bitmap)
}

#[cfg(windows)]
mod system {
    use super::*;
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use windows::Win32::Foundation::{GlobalFree, HGLOBAL, HWND};
    use windows::Win32::Graphics::Gdi::{
        DeleteDC, GetDeviceCaps, StretchDIBits, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DEVMODEW, DIB_RGB_COLORS, DMORIENT_LANDSCAPE,
        DMORIENT_PORTRAIT, DMPAPER_A3, DMPAPER_A4, DMPAPER_A5, DMPAPER_LEGAL, DMPAPER_LETTER, DMPAPER_TABLOID, DM_ORIENTATION,
        DM_PAPERSIZE, HDC, HORZRES, LOGPIXELSX, PHYSICALHEIGHT, PHYSICALOFFSETX, PHYSICALOFFSETY, PHYSICALWIDTH, SRCCOPY, VERTRES,
    };
    use windows::Win32::Graphics::Printing::GetDefaultPrinterW;
    use windows::Win32::Storage::Xps::{AbortDoc, EndDoc, EndPage, StartDocW, StartPage, DOCINFOW};
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GHND};
    use windows::Win32::UI::Controls::Dialogs::{
        PrintDlgExW, PD_NOCURRENTPAGE, PD_NOPAGENUMS, PD_NOSELECTION, PD_RESULT_PRINT, PD_RETURNDC, PD_USEDEVMODECOPIESANDCOLLATE,
        PRINTDLGEXW, START_PAGE_GENERAL,
    };
    use windows::core::{PCWSTR, PWSTR};

    /// A printer picked in the system's dialog, ready to print to.
    pub struct Printer(HDC);

    // the printer's drawing handle is used by one thread at a time
    unsafe impl Send for Printer {}

    /// The default printer, set to start on `paper`, for the dialog to open on.
    unsafe fn start_on(paper: Paper, landscape: bool) -> Option<HGLOBAL> {
        let mut name = [0u16; 256];
        let mut len = name.len() as u32;
        // SAFETY: the buffer is as long as we say
        if !unsafe { GetDefaultPrinterW(Some(PWSTR(name.as_mut_ptr())), &mut len) }.as_bool() {
            return None;
        }
        let memory = unsafe { GlobalAlloc(GHND, std::mem::size_of::<DEVMODEW>()) }.ok()?;
        let mode = unsafe { GlobalLock(memory) } as *mut DEVMODEW;
        if mode.is_null() {
            let _ = unsafe { GlobalFree(Some(memory)) };
            return None;
        }
        // SAFETY: the memory is a zeroed DEVMODEW, locked
        unsafe {
            let m = &mut *mode;
            let n = name.iter().position(|&c| c == 0).unwrap_or(31).min(31);
            m.dmDeviceName[..n].copy_from_slice(&name[..n]);
            m.dmSize = std::mem::size_of::<DEVMODEW>() as u16;
            m.dmFields = DM_PAPERSIZE | DM_ORIENTATION;
            m.Anonymous1.Anonymous1.dmPaperSize = match paper {
                Paper::Letter => DMPAPER_LETTER,
                Paper::Legal => DMPAPER_LEGAL,
                Paper::A3 => DMPAPER_A3,
                Paper::A5 => DMPAPER_A5,
                Paper::Tabloid => DMPAPER_TABLOID,
                Paper::A4 | Paper::Auto => DMPAPER_A4,
            } as i16;
            m.Anonymous1.Anonymous1.dmOrientation = if landscape { DMORIENT_LANDSCAPE } else { DMORIENT_PORTRAIT } as i16;
            let _ = GlobalUnlock(memory);
        }
        Some(memory)
    }

    /// Shows the system's print dialog. None if it was cancelled.
    pub fn choose(window: &Window, paper: Option<(Paper, bool)>) -> Result<Option<Printer>, String> {
        // Window has a window_handle() of its own, so the system one is named in full
        let hwnd = match HasWindowHandle::window_handle(window).map(|h| h.as_raw()) {
            Ok(RawWindowHandle::Win32(h)) => HWND(h.hwnd.get() as *mut _),
            _ => return Err("The window couldn't be found.".into()),
        };
        let mut dialog = PRINTDLGEXW {
            lStructSize: std::mem::size_of::<PRINTDLGEXW>() as u32,
            hwndOwner: hwnd,
            Flags: PD_RETURNDC | PD_NOPAGENUMS | PD_NOSELECTION | PD_NOCURRENTPAGE | PD_USEDEVMODECOPIESANDCOLLATE,
            nCopies: 1,
            nStartPage: START_PAGE_GENERAL,
            ..Default::default()
        };
        if let Some((paper, landscape)) = paper
            && let Some(mode) = unsafe { start_on(paper, landscape) }
        {
            dialog.hDevMode = mode;
        }
        // SAFETY: the struct is filled in as the call expects, and the handles it gives back are freed below
        let shown = unsafe { PrintDlgExW(&mut dialog) };
        unsafe {
            if !dialog.hDevMode.is_invalid() {
                let _ = GlobalFree(Some(dialog.hDevMode));
            }
            if !dialog.hDevNames.is_invalid() {
                let _ = GlobalFree(Some(dialog.hDevNames));
            }
        }
        shown.map_err(|e| format!("The print dialog didn't open ({e})."))?;
        if dialog.dwResultAction != PD_RESULT_PRINT || dialog.hDC.is_invalid() {
            return Ok(None);
        }
        Ok(Some(Printer(dialog.hDC)))
    }

    /// Puts a picture on the printer's page at (x, y), `w` × `h` device pixels.
    unsafe fn put(dc: HDC, picture: &Bitmap, x: i32, y: i32, w: i32, h: i32) {
        let header = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: picture.width as i32,
            biHeight: -(picture.height as i32), // top row first
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        };
        let info = BITMAPINFO { bmiHeader: header, ..Default::default() };
        // SAFETY: the pixels are width × height × 4 bytes, as the header says
        unsafe {
            StretchDIBits(dc, x, y, w, h, 0, 0, picture.width as i32, picture.height as i32, Some(picture.pixels.as_ptr().cast()), &info, DIB_RGB_COLORS, SRCCOPY);
        }
    }

    /// Prints the job: each page fitted to the paper, or the laid-out sheets.
    pub fn print(printer: Printer, job: &Job) -> Result<(), String> {
        let dc = printer.0;
        let title: Vec<u16> = job.name.encode_utf16().chain(Some(0)).collect();
        let info = DOCINFOW { cbSize: std::mem::size_of::<DOCINFOW>() as i32, lpszDocName: PCWSTR(title.as_ptr()), ..Default::default() };
        // SAFETY: dc came from the print dialog and is only used here
        let result = unsafe {
            // the part the printer can print on, and the whole sheet with where that part sits
            let (area_w, area_h) = (GetDeviceCaps(Some(dc), HORZRES), GetDeviceCaps(Some(dc), VERTRES));
            let (paper_w, paper_h) = (GetDeviceCaps(Some(dc), PHYSICALWIDTH), GetDeviceCaps(Some(dc), PHYSICALHEIGHT));
            let (off_x, off_y) = (GetDeviceCaps(Some(dc), PHYSICALOFFSETX), GetDeviceCaps(Some(dc), PHYSICALOFFSETY));
            let dpi = (GetDeviceCaps(Some(dc), LOGPIXELSX) as f64).clamp(72., MOST_DPI);
            if StartDocW(dc, &info) <= 0 {
                Err("The printer couldn't be started.".to_string())
            } else {
                let mut problem = None;
                let sheet = |picture: Option<Bitmap>, whole_paper: bool| -> Result<(), String> {
                    let picture = picture.ok_or("A page couldn't be drawn.")?;
                    if StartPage(dc) <= 0 {
                        return Err("The printer stopped taking pages.".into());
                    }
                    // a laid-out sheet is the whole paper, margins and all; a plain
                    // page goes as big as fits the printable part, in the middle
                    let (room_w, room_h, ox, oy) = if whole_paper { (paper_w, paper_h, -off_x, -off_y) } else { (area_w, area_h, 0, 0) };
                    let fit = (room_w as f64 / picture.width as f64).min(room_h as f64 / picture.height as f64);
                    let (w, h) = ((picture.width as f64 * fit) as i32, (picture.height as f64 * fit) as i32);
                    put(dc, &picture, ox + (room_w - w) / 2, oy + (room_h - h) / 2, w, h);
                    if EndPage(dc) <= 0 {
                        return Err("The printer stopped taking pages.".into());
                    }
                    Ok(())
                };
                if job.settings.is_plain() {
                    for &page in &job.pages {
                        if let Err(why) = sheet(page_for_paper(&job.pdf, page, dpi, area_w > area_h, job.toner), false) {
                            problem = Some(why);
                            break;
                        }
                    }
                } else {
                    let plan = plan_sheets(&job.pages, &job.settings, &job.sizes, job.usual);
                    for places in &plan.sheets {
                        let drawn = draw_sheet(&job.pdf, &plan, places, &job.settings, &job.sizes, dpi, job.toner, PixelOrder::Bgra, None).ok().flatten();
                        if let Err(why) = sheet(drawn, true) {
                            problem = Some(why);
                            break;
                        }
                    }
                }
                match problem {
                    Some(why) => {
                        AbortDoc(dc);
                        Err(why)
                    }
                    None => {
                        EndDoc(dc);
                        Ok(())
                    }
                }
            }
        };
        unsafe {
            let _ = DeleteDC(dc);
        }
        result
    }
}

#[cfg(not(windows))]
mod system {
    use super::*;

    /// On Linux the pages go to the default printer through CUPS (`lp`).
    pub struct Printer;

    pub fn choose(_window: &Window, _paper: Option<(Paper, bool)>) -> Result<Option<Printer>, String> {
        Ok(Some(Printer))
    }

    pub fn print(_printer: Printer, job: &Job) -> Result<(), String> {
        let file = std::env::temp_dir().join(format!("inkleaf-print-{}.pdf", std::process::id()));
        let mut lp = std::process::Command::new("lp");
        lp.arg("-t").arg(&job.name);
        if job.settings.is_plain() && job.toner == Toner::Off {
            // the PDF itself, which is sharper and lighter than pictures of it
            std::fs::write(&file, &job.bytes).map_err(|e| format!("Couldn't get the pages ready: {e}"))?;
            let list: Vec<String> = job.pages.iter().map(|p| (p + 1).to_string()).collect();
            lp.arg("-P").arg(list.join(","));
        } else {
            // the laid-out sheets (or toner-saved pages) as pictures in a PDF
            let dpi = 200.;
            let mut pictures = Vec::new();
            let encode = |b: &Bitmap| inkleaf_engine::pictures::encode(b, inkleaf_engine::pictures::Format::Jpeg(92));
            if job.settings.is_plain() {
                for &page in &job.pages {
                    let request = RenderRequest { for_printing: true, ..RenderRequest::page(page, dpi / 72.) };
                    let mut b = job.pdf.render(request)?.ok_or("Cancelled.")?;
                    save_toner(&mut b.pixels, PixelOrder::Bgra, job.toner);
                    pictures.push(encode(&b)?);
                }
            } else {
                let plan = plan_sheets(&job.pages, &job.settings, &job.sizes, job.usual);
                for places in &plan.sheets {
                    let b = draw_sheet(&job.pdf, &plan, places, &job.settings, &job.sizes, dpi, job.toner, PixelOrder::Bgra, None)?.ok_or("Cancelled.")?;
                    pictures.push(encode(&b)?);
                }
            }
            let pdf = inkleaf_engine::pictures::images_to_pdf(&pictures, inkleaf_engine::pictures::Fit::Natural)?;
            std::fs::write(&file, pdf).map_err(|e| format!("Couldn't get the pages ready: {e}"))?;
            lp.arg("-o").arg("fit-to-page");
        }
        let sent = lp.arg(&file).output();
        let _ = std::fs::remove_file(&file);
        match sent {
            Ok(out) if out.status.success() => Ok(()),
            Ok(out) => Err(String::from_utf8_lossy(&out.stderr).trim().to_string()),
            Err(_) => Err("Printing needs CUPS (the lp command), which isn't installed.".into()),
        }
    }
}

pub use system::{choose, print};
