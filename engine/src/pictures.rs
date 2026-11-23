// SPDX-License-Identifier: GPL-3.0-or-later
//! Pictures in and out: JPG to PDF (each picture a page) and PDF to JPG
//! (each page a picture). The same results as 3.x's imagesToPdf and
//! pdfToImages.

use crate::document::image_size;
use crate::export::image::embed_bytes;
use crate::pdfium::Bitmap;
use lopdf::{dictionary, Document, Object, Stream};

/// How pictures become pages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fit {
    /// Each picture centred on an A4 page, turned to suit its shape.
    A4,
    /// Each page exactly the picture, no margins.
    Natural,
}

/// A PDF with one picture per page, in the order given. Pictures must be
/// PNG or JPEG; the apps turn WebP, GIF and BMP into PNG first.
pub fn images_to_pdf(images: &[Vec<u8>], fit: Fit) -> Result<Vec<u8>, String> {
    if images.is_empty() {
        return Err("There are no pictures to make a PDF from.".into());
    }
    let mut pages = Vec::with_capacity(images.len());
    for (n, bytes) in images.iter().enumerate() {
        let (_, width, height) = image_size(bytes).ok_or_else(|| format!("Picture {} isn't a PNG or JPEG InkLeaf can read.", n + 1))?;
        // pictures are taken as 96 dpi when they set the page size
        let (w, h) = (width as f64 * 72.0 / 96.0, height as f64 * 72.0 / 96.0);
        pages.push(match fit {
            Fit::Natural => PicturePage { picture: bytes, size: (w, h), place: (0.0, 0.0, w, h) },
            Fit::A4 => {
                let (pw, ph) = if width > height { (841.89, 595.28) } else { (595.28, 841.89) };
                let margin = 28.0;
                let scale = ((pw - margin * 2.0) / w).min((ph - margin * 2.0) / h).min(1.5);
                let (dw, dh) = (w * scale, h * scale);
                PicturePage { picture: bytes, size: (pw, ph), place: ((pw - dw) / 2.0, (ph - dh) / 2.0, dw, dh) }
            }
        });
    }
    picture_pages(&pages)
}

/// A page that's one picture: the page's size, and where the picture goes (x, y, width, height).
pub(crate) struct PicturePage<'a> {
    pub picture: &'a [u8],
    pub size: (f64, f64),
    pub place: (f64, f64, f64, f64),
}

/// A PDF of picture pages.
pub(crate) fn picture_pages(pages: &[PicturePage]) -> Result<Vec<u8>, String> {
    let mut doc = Document::with_version("1.7");
    let pages_id = doc.new_object_id();
    let mut kids = Vec::new();
    for (n, page) in pages.iter().enumerate() {
        let (kind, _, _) = image_size(page.picture).ok_or_else(|| format!("Picture {} isn't a PNG or JPEG InkLeaf can read.", n + 1))?;
        let image = embed_bytes(&mut doc, page.picture, kind)?;
        let (x, y, dw, dh) = page.place;
        let ops = format!("q {dw:.3} 0 0 {dh:.3} {x:.3} {y:.3} cm /Im0 Do Q");
        let mut content = Stream::new(dictionary! {}, ops.into_bytes());
        let _ = content.compress();
        let content = doc.add_object(content);
        let page = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), Object::Real(page.size.0 as f32), Object::Real(page.size.1 as f32)],
            "Contents" => content,
            "Resources" => dictionary! { "XObject" => dictionary! { "Im0" => image } },
        });
        kids.push(Object::Reference(page));
    }
    let count = kids.len() as i64;
    doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => count }));
    let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    doc.trailer.set("Root", catalog);
    let info = doc.add_object(dictionary! { "Producer" => Object::string_literal("InkLeaf PDF") });
    doc.trailer.set("Info", info);
    crate::pdf::save(&mut doc)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    /// Sharpest. Best for text, diagrams and screenshots.
    Png,
    /// Smaller files. Best for photos. Quality 1–100.
    Jpeg(u8),
}

/// A drawn page (BGRA, as the engine draws for Qt) as a PNG or JPEG.
pub fn encode(picture: &Bitmap, format: Format) -> Result<Vec<u8>, String> {
    let rgb: Vec<u8> = picture.pixels.as_chunks::<4>().0.iter().flat_map(|p| [p[2], p[1], p[0]]).collect();
    let mut out = Vec::new();
    match format {
        Format::Png => {
            let mut encoder = png::Encoder::new(&mut out, picture.width, picture.height);
            encoder.set_color(png::ColorType::Rgb);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().map_err(|e| format!("Couldn't write the PNG: {e}"))?;
            writer.write_image_data(&rgb).map_err(|e| format!("Couldn't write the PNG: {e}"))?;
        }
        Format::Jpeg(quality) => {
            let (w, h) = (u16::try_from(picture.width), u16::try_from(picture.height));
            let (Ok(w), Ok(h)) = (w, h) else { return Err("That page is too big for a JPEG; try a lower resolution or PNG.".into()) };
            jpeg_encoder::Encoder::new(&mut out, quality.clamp(1, 100))
                .encode(&rgb, w, h, jpeg_encoder::ColorType::Rgb)
                .map_err(|e| format!("Couldn't write the JPEG: {e}"))?;
        }
    }
    Ok(out)
}
