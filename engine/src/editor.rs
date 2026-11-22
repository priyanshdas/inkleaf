// SPDX-License-Identifier: GPL-3.0-or-later
//! A document being edited, together with what's needed to draw it: the
//! piece both apps hold for each open tab.
//!
//! The apps ask for pages by their editor id, and get them drawn the way the
//! editor shows them (InkLeaf's crop and turns included), without having to
//! know which file each page came from.

use crate::document::Document;
use crate::pdfium::{Bitmap, OpenError, PageText, PdfDocument, Pdfium, PixelOrder, RenderRequest};
use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

/// How to draw an editor page. The page's crop and rotation come from the
/// document; this is only about size and quality.
#[derive(Debug, Clone, Default)]
pub struct DrawOptions {
    /// Pixels per point.
    pub scale: f64,
    /// x, y, width, height of the part to draw, in pixels of the whole page.
    pub tile: Option<(i32, i32, i32, i32)>,
    pub order: PixelOrder,
    /// Leave out the annotations saved in the file (when the editor is
    /// showing its own copies of them, as with adopted sticky notes).
    pub hide_saved_annotations: bool,
    pub lcd_text: bool,
    pub grayscale: bool,
    pub for_printing: bool,
    pub cancel: Option<Arc<AtomicBool>>,
}

pub struct Editor {
    pub doc: Document,
    pdfium: Pdfium,
    /// Each source file open in PDFium, opened the first time it's drawn.
    open: HashMap<String, Arc<PdfDocument>>,
}

impl Editor {
    pub fn new(doc: Document, pdfium: Pdfium) -> Editor {
        Editor { doc, pdfium, open: HashMap::new() }
    }

    /// The source file a page comes from, open in PDFium.
    fn pdf(&mut self, src: &str) -> Result<Arc<PdfDocument>, String> {
        if let Some(pdf) = self.open.get(src) {
            return Ok(pdf.clone());
        }
        let source = self.doc.source(src).ok_or("That page's file is no longer open.")?;
        let pdf = Arc::new(self.pdfium.open(source.bytes.clone(), None).map_err(|e: OpenError| e.to_string())?);
        self.open.insert(src.to_string(), pdf.clone());
        Ok(pdf)
    }

    /// Call after `doc.replace_source`, so drawing picks up the new bytes.
    pub fn forget_source(&mut self, src: &str) {
        self.open.remove(src);
    }

    /// Size in pixels that a whole page comes out at this scale.
    pub fn page_pixels(&self, page_id: &str, scale: f64) -> Option<(u32, u32)> {
        let page = self.doc.page(page_id)?;
        let (w, h) = self.doc.display_size(page);
        Some(((w * scale).round().max(1.0) as u32, (h * scale).round().max(1.0) as u32))
    }

    /// Draws (part of) a page as the editor shows it. `Ok(None)` if cancelled.
    pub fn draw(&mut self, page_id: &str, options: &DrawOptions) -> Result<Option<Bitmap>, String> {
        let page = self.doc.page(page_id).ok_or("No such page.")?.clone();
        let request = RenderRequest {
            page: page.index,
            view: Some(self.doc.view_box(&page)),
            rotation: Some(self.doc.display_rotation(&page)),
            scale: options.scale,
            tile: options.tile,
            order: options.order,
            annotations: !options.hide_saved_annotations,
            lcd_text: options.lcd_text,
            grayscale: options.grayscale,
            for_printing: options.for_printing,
            cancel: options.cancel.clone(),
        };
        self.pdf(&page.src)?.render(request)
    }

    /// The text of a page, in its user space (the same space marks use).
    pub fn text(&mut self, page_id: &str) -> Result<PageText, String> {
        let page = self.doc.page(page_id).ok_or("No such page.")?.clone();
        self.pdf(&page.src)?.text(page.index)
    }
}
