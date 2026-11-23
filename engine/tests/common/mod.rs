// SPDX-License-Identifier: GPL-3.0-or-later
//! What every test file needs: PDFium for this computer, and the sample PDFs.

#![allow(dead_code)]

use inkleaf_engine::pdfium::Pdfium;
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
