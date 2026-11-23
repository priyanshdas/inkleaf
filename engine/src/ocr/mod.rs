// SPDX-License-Identifier: GPL-3.0-or-later
//! Text recognition (OCR) with Tesseract, fully offline.
//!
//! Each page is drawn upright at 300 dpi and read by Tesseract; each word it
//! finds becomes invisible text laid over the scan, exactly where the word
//! is (see `pdf::text_layer`). The scan looks the same, but its words can
//! now be found, selected, copied and edited.
//!
//! Tesseract is loaded at run time, like PDFium, from the library the app
//! ships, and reads the same language models (.traineddata) as 3.x's packs.

use libloading::Library;
use std::ffi::{c_char, c_float, c_int, c_void, CStr, CString};
use std::path::Path;
use std::sync::{Mutex, OnceLock};

type Api = *mut c_void;
type Iter = *mut c_void;

/// Levels Tesseract reports at.
const LINE: c_int = 2;
const WORD: c_int = 3;

struct Functions {
    create: unsafe extern "C" fn() -> Api,
    delete: unsafe extern "C" fn(Api),
    init: unsafe extern "C" fn(Api, *const c_char, *const c_char) -> c_int,
    set_variable: unsafe extern "C" fn(Api, *const c_char, *const c_char) -> c_int,
    set_image: unsafe extern "C" fn(Api, *const u8, c_int, c_int, c_int, c_int),
    set_resolution: unsafe extern "C" fn(Api, c_int),
    recognize: unsafe extern "C" fn(Api, *mut c_void) -> c_int,
    iterator: unsafe extern "C" fn(Api) -> Iter,
    page_iterator: unsafe extern "C" fn(Iter) -> *const c_void,
    bounding_box: unsafe extern "C" fn(*const c_void, c_int, *mut c_int, *mut c_int, *mut c_int, *mut c_int) -> c_int,
    baseline: unsafe extern "C" fn(*const c_void, c_int, *mut c_int, *mut c_int, *mut c_int, *mut c_int) -> c_int,
    at_start_of: unsafe extern "C" fn(*const c_void, c_int) -> c_int,
    text: unsafe extern "C" fn(Iter, c_int) -> *mut c_char,
    confidence: unsafe extern "C" fn(Iter, c_int) -> c_float,
    next: unsafe extern "C" fn(Iter, c_int) -> c_int,
    delete_iterator: unsafe extern "C" fn(Iter),
    delete_text: unsafe extern "C" fn(*const c_char),
    end: unsafe extern "C" fn(Api),
    _library: Library,
}

/// Opens Tesseract's library. On Windows the DLLs it needs (Leptonica and the
/// image libraries) are looked for in its own folder first, so it works
/// without that folder being on the PATH.
fn open(library: &Path) -> Result<Library, libloading::Error> {
    #[cfg(windows)]
    {
        use libloading::os::windows::{Library as WinLibrary, LOAD_WITH_ALTERED_SEARCH_PATH};
        // SAFETY: loading Tesseract runs only its own set-up
        let absolute = std::path::absolute(library).unwrap_or_else(|_| library.to_path_buf());
        unsafe { WinLibrary::load_with_flags(absolute, LOAD_WITH_ALTERED_SEARCH_PATH) }.map(Into::into)
    }
    #[cfg(not(windows))]
    {
        // SAFETY: loading Tesseract runs only its own set-up
        unsafe { Library::new(library) }
    }
}

/// Tesseract, once loaded, with the folder its language models are in.
pub struct Tesseract {
    f: Functions,
    tessdata: CString,
}

static LOADED: OnceLock<Mutex<Option<std::sync::Arc<Tesseract>>>> = OnceLock::new();

/// One word Tesseract found, in the picture's pixels (y going down).
#[derive(Debug, Clone, PartialEq)]
pub struct Word {
    pub text: String,
    /// left, top, right, bottom.
    pub bounds: [i32; 4],
    /// Where its line's baseline runs: x1, y1, x2, y2.
    pub baseline: [i32; 4],
    /// 0 to 100.
    pub confidence: f32,
    /// The first word of a line.
    pub starts_line: bool,
}

impl Tesseract {
    /// Loads Tesseract from `library` (libtesseract.so, a tesseract .dll)
    /// with language models in `tessdata`. Loading again replaces it.
    pub fn start(library: &Path, tessdata: &Path) -> Result<std::sync::Arc<Tesseract>, String> {
        let lib = open(library).map_err(|e| format!("Couldn't load Tesseract from {}: {e}", library.display()))?;
        macro_rules! get {
            ($name:literal) => {
                // SAFETY: each symbol is given the type of Tesseract's C API (capi.h)
                *unsafe { lib.get(concat!($name, "\0").as_bytes()) }.map_err(|_| format!("This Tesseract is missing {}; it may be too old.", $name))?
            };
        }
        let f = Functions {
            create: get!("TessBaseAPICreate"),
            delete: get!("TessBaseAPIDelete"),
            init: get!("TessBaseAPIInit3"),
            set_variable: get!("TessBaseAPISetVariable"),
            set_image: get!("TessBaseAPISetImage"),
            set_resolution: get!("TessBaseAPISetSourceResolution"),
            recognize: get!("TessBaseAPIRecognize"),
            iterator: get!("TessBaseAPIGetIterator"),
            page_iterator: get!("TessResultIteratorGetPageIteratorConst"),
            bounding_box: get!("TessPageIteratorBoundingBox"),
            baseline: get!("TessPageIteratorBaseline"),
            at_start_of: get!("TessPageIteratorIsAtBeginningOf"),
            text: get!("TessResultIteratorGetUTF8Text"),
            confidence: get!("TessResultIteratorConfidence"),
            next: get!("TessResultIteratorNext"),
            delete_iterator: get!("TessResultIteratorDelete"),
            delete_text: get!("TessDeleteText"),
            end: get!("TessBaseAPIEnd"),
            _library: lib,
        };
        let tessdata = CString::new(tessdata.to_string_lossy().as_bytes()).map_err(|_| "That language folder's name can't be used.")?;
        let loaded = std::sync::Arc::new(Tesseract { f, tessdata });
        *LOADED.get_or_init(|| Mutex::new(None)).lock().unwrap_or_else(|e| e.into_inner()) = Some(loaded.clone());
        Ok(loaded)
    }

    /// Tesseract, if it's been loaded.
    pub fn running() -> Option<std::sync::Arc<Tesseract>> {
        LOADED.get()?.lock().ok()?.clone()
    }

    /// Reads the words in a picture: 3 bytes a pixel (RGB) or 4 (any order
    /// with alpha last is fine; Tesseract reads the brightness). `languages`
    /// is like "eng" or "eng+hin". Each call uses its own Tesseract
    /// instance, so pages can be read on several threads at once.
    pub fn recognise(&self, pixels: &[u8], width: u32, height: u32, bytes_per_pixel: u32, ppi: u32, languages: &str) -> Result<Vec<Word>, String> {
        let langs = CString::new(languages).map_err(|_| "Those language names can't be used.")?;
        let f = &self.f;
        // SAFETY: the instance is made, used and freed here; the pixels
        // outlive recognition, which finishes before this returns
        unsafe {
            let api = (f.create)();
            if api.is_null() {
                return Err("Tesseract couldn't start.".into());
            }
            let finish = |api: Api| {
                (f.end)(api);
                (f.delete)(api);
            };
            if (f.init)(api, self.tessdata.as_ptr(), langs.as_ptr()) != 0 {
                finish(api);
                return Err(format!("Tesseract couldn't load the language models for \"{languages}\". Their language packs may not be installed."));
            }
            // keep the spaces between words in the text Tesseract reports
            let _ = (f.set_variable)(api, c"preserve_interword_spaces".as_ptr(), c"1".as_ptr());
            (f.set_image)(api, pixels.as_ptr(), width as c_int, height as c_int, bytes_per_pixel as c_int, (width * bytes_per_pixel) as c_int);
            (f.set_resolution)(api, ppi as c_int);
            if (f.recognize)(api, std::ptr::null_mut()) != 0 {
                finish(api);
                return Err("Tesseract couldn't read this page.".into());
            }
            let mut words = Vec::new();
            let it = (f.iterator)(api);
            if !it.is_null() {
                let page = (f.page_iterator)(it);
                loop {
                    let raw = (f.text)(it, WORD);
                    if !raw.is_null() {
                        let text = CStr::from_ptr(raw).to_string_lossy().trim().to_string();
                        (f.delete_text)(raw);
                        let (mut l, mut t, mut r, mut b) = (0, 0, 0, 0);
                        let (mut x1, mut y1, mut x2, mut y2) = (0, 0, 0, 0);
                        let boxed = (f.bounding_box)(page, WORD, &mut l, &mut t, &mut r, &mut b) != 0;
                        let has_baseline = (f.baseline)(page, WORD, &mut x1, &mut y1, &mut x2, &mut y2) != 0;
                        if boxed && !text.is_empty() && r > l && b > t {
                            words.push(Word {
                                text,
                                bounds: [l, t, r, b],
                                baseline: if has_baseline { [x1, y1, x2, y2] } else { [l, b, r, b] },
                                confidence: (f.confidence)(it, WORD),
                                starts_line: (f.at_start_of)(page, LINE) != 0,
                            });
                        }
                    }
                    if (f.next)(it, WORD) == 0 {
                        break;
                    }
                }
                (f.delete_iterator)(it);
            }
            finish(api);
            Ok(words)
        }
    }
}
