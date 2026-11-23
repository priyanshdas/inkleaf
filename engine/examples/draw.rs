// SPDX-License-Identifier: GPL-3.0-or-later
//! Draws one page of a PDF to a picture, to see what the engine sees.
//!
//!   cargo run --example draw -- file.pdf [page] [zoom] [out.ppm]
//!
//! Writes a PPM (a plain picture format most viewers open). Set
//! INKLEAF_PDFIUM to the PDFium library if it isn't beside the program.

use inkleaf_engine::pdfium::{Pdfium, RenderRequest};
use std::path::PathBuf;

fn main() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let file = args.first().ok_or("usage: draw file.pdf [page] [zoom] [out.ppm]")?;
    let page: usize = args.get(1).and_then(|p| p.parse().ok()).unwrap_or(1);
    let zoom: f64 = args.get(2).and_then(|z| z.parse().ok()).unwrap_or(1.0);
    let out = args.get(3).cloned().unwrap_or_else(|| "page.ppm".into());

    let library = std::env::var_os("INKLEAF_PDFIUM").map(PathBuf::from);
    let pdfium = Pdfium::start(library.as_deref())?;
    let bytes = std::fs::read(file).map_err(|e| format!("Couldn't read {file}: {e}"))?;
    let doc = pdfium.open(bytes.into(), None).map_err(|e| e.to_string())?;
    let picture = doc.render(RenderRequest::page(page.saturating_sub(1), zoom))?.ok_or("cancelled")?;

    let mut ppm = format!("P6\n{} {}\n255\n", picture.width, picture.height).into_bytes();
    for bgra in picture.pixels.as_chunks::<4>().0.iter() {
        ppm.extend_from_slice(&[bgra[2], bgra[1], bgra[0]]);
    }
    std::fs::write(&out, ppm).map_err(|e| format!("Couldn't write {out}: {e}"))?;
    println!("page {page} of {}: {}×{} pixels → {out}", doc.page_count(), picture.width, picture.height);
    Ok(())
}
