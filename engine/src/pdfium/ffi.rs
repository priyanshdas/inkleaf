// SPDX-License-Identifier: GPL-3.0-or-later
//! The parts of PDFium's C interface the engine uses, looked up when the
//! library is loaded rather than linked against. That way one engine build
//! works with whichever pdfium.dll / libpdfium.so ships beside it, and a
//! missing library is an error message, not a crash at start-up.
//!
//! Signatures follow PDFium's public headers (fpdfview.h, fpdf_text.h).

use libloading::Library;
use std::ffi::{c_char, c_int, c_uint, c_ulong, c_void};

pub type Doc = *mut c_void;
pub type Page = *mut c_void;
pub type Bitmap = *mut c_void;
pub type TextPage = *mut c_void;
pub type Form = *mut c_void;

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct Matrix {
    pub a: f32,
    pub b: f32,
    pub c: f32,
    pub d: f32,
    pub e: f32,
    pub f: f32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct RectF {
    pub left: f32,
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
}

pub const BITMAP_BGRA: c_int = 4;

pub const DRAW_ANNOTATIONS: c_int = 0x01;
pub const LCD_TEXT: c_int = 0x02;
pub const GRAYSCALE: c_int = 0x08;
pub const REVERSE_BYTE_ORDER: c_int = 0x10;
pub const PRINTING: c_int = 0x800;

pub const ERR_FILE: c_ulong = 2;
pub const ERR_FORMAT: c_ulong = 3;
pub const ERR_PASSWORD: c_ulong = 4;
pub const ERR_SECURITY: c_ulong = 5;

macro_rules! pdfium_api {
    ($( $field:ident = $symbol:literal : fn($($arg:ty),*) $(-> $ret:ty)?; )*) => {
        /// PDFium's functions, found by name in the loaded library.
        pub struct Api {
            $( pub $field: unsafe extern "C" fn($($arg),*) $(-> $ret)?, )*
            // keeps the library loaded for as long as the pointers above are used
            _library: Library,
        }

        impl Api {
            /// Opens the library at `path` and finds every function the engine needs.
            pub fn load(path: &std::path::Path) -> Result<Api, String> {
                // SAFETY: loading PDFium runs no code of ours; its start-up
                // only sets up its own globals.
                let library = unsafe { Library::new(path) }
                    .map_err(|e| format!("Couldn't load PDFium from {}: {e}", path.display()))?;
                // SAFETY: each symbol is given the type PDFium's headers declare.
                unsafe {
                    Ok(Api {
                        $( $field: *library
                            .get::<unsafe extern "C" fn($($arg),*) $(-> $ret)?>(concat!($symbol, "\0").as_bytes())
                            .map_err(|_| format!("This PDFium is missing {}; it may be too old.", $symbol))?, )*
                        _library: library,
                    })
                }
            }
        }
    };
}

pdfium_api! {
    init_library = "FPDF_InitLibrary": fn();
    last_error = "FPDF_GetLastError": fn() -> c_ulong;
    load_mem_document = "FPDF_LoadMemDocument64": fn(*const c_void, usize, *const c_char) -> Doc;
    close_document = "FPDF_CloseDocument": fn(Doc);
    page_count = "FPDF_GetPageCount": fn(Doc) -> c_int;
    load_page = "FPDF_LoadPage": fn(Doc, c_int) -> Page;
    close_page = "FPDF_ClosePage": fn(Page);
    page_width = "FPDF_GetPageWidthF": fn(Page) -> f32;
    page_height = "FPDF_GetPageHeightF": fn(Page) -> f32;
    page_bounding_box = "FPDF_GetPageBoundingBox": fn(Page, *mut RectF) -> c_int;
    page_rotation = "FPDFPage_GetRotation": fn(Page) -> c_int;
    bitmap_create = "FPDFBitmap_CreateEx": fn(c_int, c_int, c_int, *mut c_void, c_int) -> Bitmap;
    bitmap_fill = "FPDFBitmap_FillRect": fn(Bitmap, c_int, c_int, c_int, c_int, c_ulong) -> c_int;
    bitmap_destroy = "FPDFBitmap_Destroy": fn(Bitmap);
    render_with_matrix = "FPDF_RenderPageBitmapWithMatrix": fn(Bitmap, Page, *const Matrix, *const RectF, c_int);
    text_load_page = "FPDFText_LoadPage": fn(Page) -> TextPage;
    text_close_page = "FPDFText_ClosePage": fn(TextPage);
    text_count_chars = "FPDFText_CountChars": fn(TextPage) -> c_int;
    text_unicode = "FPDFText_GetUnicode": fn(TextPage, c_int) -> c_uint;
    text_char_box = "FPDFText_GetCharBox": fn(TextPage, c_int, *mut f64, *mut f64, *mut f64, *mut f64) -> c_int;
    text_font_size = "FPDFText_GetFontSize": fn(TextPage, c_int) -> f64;
    text_font_info = "FPDFText_GetFontInfo": fn(TextPage, c_int, *mut c_void, c_ulong, *mut c_int) -> c_ulong;
    text_char_angle = "FPDFText_GetCharAngle": fn(TextPage, c_int) -> f32;
    text_is_generated = "FPDFText_IsGenerated": fn(TextPage, c_int) -> c_int;
    text_char_origin = "FPDFText_GetCharOrigin": fn(TextPage, c_int, *mut f64, *mut f64) -> c_int;
    text_font_weight = "FPDFText_GetFontWeight": fn(TextPage, c_int) -> c_int;
    text_fill_colour = "FPDFText_GetFillColor": fn(TextPage, c_int, *mut c_uint, *mut c_uint, *mut c_uint, *mut c_uint) -> c_int;
    form_init = "FPDFDOC_InitFormFillEnvironment": fn(Doc, *mut c_void) -> Form;
    form_exit = "FPDFDOC_ExitFormFillEnvironment": fn(Form);
    form_page_loaded = "FORM_OnAfterLoadPage": fn(Page, Form);
    form_page_closing = "FORM_OnBeforeClosePage": fn(Page, Form);
    form_draw = "FPDF_FFLDraw": fn(Form, Bitmap, Page, c_int, c_int, c_int, c_int, c_int, c_int);
}

/// FPDF_FORMFILLINFO, which PDFium keeps a pointer to while the form is open.
/// Version 1 with every callback left empty: forms are drawn, nothing more
/// (no JavaScript, no pop-ups). Kept zeroed and roomy so no field is missed.
#[repr(C, align(8))]
pub struct FormInfo([u8; 1024]);

impl FormInfo {
    pub fn new() -> Box<FormInfo> {
        let mut info = Box::new(FormInfo([0; 1024]));
        // the first field is `int version`
        info.0[..4].copy_from_slice(&1i32.to_ne_bytes());
        info
    }
}
