// SPDX-License-Identifier: GPL-3.0-or-later
//! What every test file needs: PDFium for this computer, and the sample PDFs.

#![allow(dead_code)]

use inkleaf_engine::pdfium::Pdfium;
use inkleaf_engine::text::fonts::{self, Origin, Source};
use inkleaf_engine::text::scripts::Script;
use std::sync::Once;
use std::path::PathBuf;

/// PDFium as fetched by `node tools/fetch-pdfium.mjs`, for whichever system
/// the tests run on. INKLEAF_PDFIUM points somewhere else instead.
pub fn pdfium() -> Pdfium {
    let path = std::env::var_os("INKLEAF_PDFIUM").map(PathBuf::from).unwrap_or_else(|| {
        let file = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("windows", "aarch64") => "win-arm64/bin/pdfium.dll",
            ("windows", _) => "win-x64/bin/pdfium.dll",
            ("linux", "aarch64") => "linux-arm64/lib/libpdfium.so",
            ("linux", _) => "linux-x64/lib/libpdfium.so",
            (os, arch) => panic!("No PDFium is set up for {os} {arch}; set INKLEAF_PDFIUM to one."),
        };
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../third_party/pdfium").join(file)
    });
    assert!(path.exists(), "PDFium isn't at {}. Run `node tools/fetch-pdfium.mjs` first.", path.display());
    Pdfium::start(Some(&path)).unwrap_or_else(|why| panic!("PDFium wouldn't start: {why}"))
}

pub fn fixture(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures").join(name);
    std::fs::read(&path).unwrap_or_else(|e| panic!("Couldn't read {}: {e}", path.display()))
}

pub fn font_path(name: &str) -> PathBuf {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    // the Liberation fonts are shared with the apps (PDF/A needs them too)
    if name.starts_with("Liberation") {
        return root.join("assets/fonts/liberation").join(name);
    }
    root.join("tests/fonts").join(name)
}

pub fn liberation_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../assets/fonts/liberation")
}

/// Gives the engine the test fonts, the way the apps give it the installed
/// and language-pack fonts: Liberation Sans (TrueType) and Source Sans
/// (CFF) to choose from, Noto for Hindi, Bengali and Arabic, DejaVu for
/// symbols. Thai is left out on purpose, as a language pack not installed.
pub fn register_fonts() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let path = |n: &str| Origin::Path(font_path(n));
        fonts::add_face("liberation", "Liberation Sans", Source::System, false, false, path("LiberationSans-Regular.ttf"), 0);
        fonts::add_face("liberation", "Liberation Sans", Source::System, true, false, path("LiberationSans-Bold.ttf"), 0);
        fonts::add_face("source", "Source Sans 3", Source::System, false, false, path("SourceSans3-Regular.otf"), 0);
        fonts::add_script_face(Script::Devanagari, false, false, path("NotoSansDevanagari-Regular.ttf"), 0);
        fonts::add_script_face(Script::Bengali, false, false, path("NotoSansBengali-Regular.ttf"), 0);
        fonts::add_script_face(Script::Arabic, false, false, path("NotoSansArabic-Regular.ttf"), 0);
        fonts::add_script_face(Script::Symbols, false, false, path("DejaVuSans.ttf"), 0);
    });
}

/// Tesseract for the OCR tests: INKLEAF_TESSERACT (the library) and
/// INKLEAF_TESSDATA (the language models), or a Linux install. None, with a
/// note, when it isn't there: unlike PDFium it isn't fetched for the tests yet.
pub fn tesseract() -> Option<std::sync::Arc<inkleaf_engine::ocr::Tesseract>> {
    if let Some(t) = inkleaf_engine::ocr::Tesseract::running() {
        return Some(t);
    }
    let library = std::env::var_os("INKLEAF_TESSERACT").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/usr/lib/x86_64-linux-gnu/libtesseract.so.5"));
    let tessdata = std::env::var_os("INKLEAF_TESSDATA").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/usr/share/tesseract-ocr/5/tessdata"));
    if !library.exists() || !tessdata.join("eng.traineddata").exists() {
        eprintln!("skipped: Tesseract isn't installed (set INKLEAF_TESSERACT and INKLEAF_TESSDATA)");
        return None;
    }
    Some(inkleaf_engine::ocr::Tesseract::start(&library, &tessdata).expect("Tesseract should load"))
}
