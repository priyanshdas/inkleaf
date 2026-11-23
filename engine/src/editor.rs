// SPDX-License-Identifier: GPL-3.0-or-later
//! A document being edited, together with what's needed to draw it: the
//! piece both apps hold for each open tab.
//!
//! The apps ask for pages by their editor id, and get them drawn the way the
//! editor shows them (InkLeaf's crop and turns included), without having to
//! know which file each page came from.

use crate::document::{new_id, Document};
use crate::enhance::{self, measure_levels, Enhance, Levels, FLAT, MEASURE_SIDE};
use crate::geometry::Affine;
use crate::model::{Cover, OutlineItem, Rect, Replace, TextStyle};
use crate::read::{self, FileBookmark, FormWidget};
use crate::pdf;
use crate::pdfium::{Bitmap, OpenError, PageText, PdfDocument, Pdfium, PixelOrder, RenderRequest};
use crate::runs::{self, TextRun};
use crate::text::{self, fonts, BASELINE};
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
    /// Apply the editor's page enhancement (`Editor::enhance`).
    pub enhance: bool,
}

pub struct Editor {
    pub doc: Document,
    pdfium: Pdfium,
    /// Each source file open in PDFium, opened the first time it's drawn.
    open: HashMap<String, Arc<PdfDocument>>,
    /// Each source page's text and runs, worked out once.
    texts: HashMap<(String, usize), Arc<PageText>>,
    runs: HashMap<(String, usize), Arc<Vec<TextRun>>>,
    /// The document's own font files, by family key, once read (None: unusable).
    doc_fonts: HashMap<String, Option<Arc<[u8]>>>,
    /// How pages look on screen (Enhance pages); the file isn't touched.
    pub enhance: Enhance,
    /// Each source page's paper and ink, measured once for Enhance.
    levels: HashMap<(String, usize), Levels>,
}

impl Editor {
    pub fn new(doc: Document, pdfium: Pdfium) -> Editor {
        Editor {
            doc,
            pdfium,
            open: HashMap::new(),
            texts: HashMap::new(),
            runs: HashMap::new(),
            doc_fonts: HashMap::new(),
            enhance: Enhance::default(),
            levels: HashMap::new(),
        }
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
        self.runs.retain(|(s, _), _| s != src);
        self.texts.retain(|(s, _), _| s != src);
        self.levels.retain(|(s, _), _| s != src);
        self.doc_fonts.retain(|k, _| !k.starts_with(&format!("doc:{src}:")));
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
        let enhance = Some(self.enhance).filter(|e| options.enhance && !e.is_neutral());
        // sharpening looks at each pixel's neighbours, so a tile is drawn a
        // pixel bigger all round and trimmed after; tiles then meet cleanly
        let pad = if enhance.is_some_and(|e| e.sharpness > 0.0) && options.tile.is_some() { 1 } else { 0 };
        let request = RenderRequest {
            page: page.index,
            view: Some(self.doc.view_box(&page)),
            rotation: Some(self.doc.display_rotation(&page)),
            scale: options.scale,
            tile: options.tile.map(|(x, y, w, h)| (x - pad, y - pad, w + 2 * pad, h + 2 * pad)),
            order: options.order,
            annotations: !options.hide_saved_annotations,
            lcd_text: options.lcd_text,
            grayscale: options.grayscale,
            for_printing: options.for_printing,
            cancel: options.cancel.clone(),
        };
        let pdf = self.pdf(&page.src)?;
        let Some(mut picture) = pdf.render(request.clone())? else { return Ok(None) };
        let Some(settings) = enhance else { return Ok(Some(picture)) };

        // the whole page's paper and ink, so every tile of it matches
        let levels = if settings.whiten {
            let key = (page.src.clone(), page.index);
            match self.levels.get(&key) {
                Some(levels) => *levels,
                None => {
                    let (w, h) = self.doc.display_size(&page);
                    let small = RenderRequest { scale: (MEASURE_SIDE / w.max(h)).min(1.0), tile: None, cancel: None, ..request };
                    let Some(sample) = pdf.render(small)? else { return Ok(None) };
                    let levels = measure_levels(&sample.pixels, options.order);
                    self.levels.insert(key, levels);
                    levels
                }
            }
        } else {
            FLAT
        };
        enhance::apply(&mut picture.pixels, picture.width, picture.height, options.order, &settings, &levels);
        if pad > 0 {
            picture = trim(picture, pad as u32);
        }
        Ok(Some(picture))
    }

    /// The text of a page, in its user space (the same space marks use).
    pub fn text(&mut self, page_id: &str) -> Result<Arc<PageText>, String> {
        let page = self.doc.page(page_id).ok_or("No such page.")?.clone();
        let key = (page.src.clone(), page.index);
        if let Some(hit) = self.texts.get(&key) {
            return Ok(hit.clone());
        }
        let text = Arc::new(self.pdf(&page.src)?.text(page.index)?);
        self.texts.insert(key, text.clone());
        Ok(text)
    }

    // --- editing the text already on a page ------------------------------------------

    /// The text on a page as runs (lines in one font), in user space.
    pub fn text_runs(&mut self, page_id: &str) -> Result<Arc<Vec<TextRun>>, String> {
        let page = self.doc.page(page_id).ok_or("No such page.")?.clone();
        let key = (page.src.clone(), page.index);
        if let Some(hit) = self.runs.get(&key) {
            return Ok(hit.clone());
        }
        let text = self.text(page_id)?;
        let found = Arc::new(runs::runs(&text));
        self.runs.insert(key, found.clone());
        Ok(found)
    }

    /// Clicking on existing text: an edit for the line under the point
    /// (user space), ready to change, or None if there's no text there.
    /// The old words get covered in the background colour around them, and
    /// the new ones start in the same size, colour and, when it's safe to
    /// type with, the file's own font.
    pub fn replacement_at(&mut self, page_id: &str, x: f64, y: f64) -> Result<Option<Replace>, String> {
        let all = self.text_runs(page_id)?;
        let Some(run) = runs::run_at(&all, x, y).cloned() else { return Ok(None) };
        let page = self.doc.page(page_id).ok_or("No such page.")?.clone();
        let cover = runs::run_box(&run, 0.6);
        let background = self.background_around(&page.src, page.index, cover)?;
        let size = (run.size * 10.0).round() / 10.0;
        // our text frame starts at the top of the line, a little above the baseline
        let (dx, dy) = Affine::rotate(run.angle).apply(0.0, size * BASELINE);
        let family = self.document_family(&page.src, page.index, &run);
        Ok(Some(Replace {
            id: new_id("r"),
            style: TextStyle {
                text: run.text.clone(),
                size,
                font: run.font,
                family,
                bold: run.bold,
                italic: run.italic,
                underline: None,
                color: run.colour.clone().unwrap_or_else(|| "#000000".into()),
                background: None,
                align: None,
                opacity: None,
            },
            x: run.x + dx,
            y: run.y + dy,
            angle: run.angle,
            cover: Cover { x: cover.x, y: cover.y, w: cover.w, h: cover.h, color: background },
            original: run.text,
        }))
    }

    // --- translating ----------------------------------------------------------------------

    /// The lines to translate on these pages, in page order, with pieces of
    /// one printed line joined. The same list, in the same order, goes back
    /// to `apply_translation`.
    pub fn translation_lines(&mut self, page_ids: &[String]) -> Result<Vec<(String, TextRun)>, String> {
        let mut out = Vec::new();
        for id in page_ids {
            let runs = self.text_runs(id)?;
            out.extend(crate::translate::join_lines(&runs).into_iter().filter(|r| !r.text.trim().is_empty()).map(|r| (id.clone(), r)));
        }
        Ok(out)
    }

    /// Puts translated lines (one for each of `translation_lines`, in order)
    /// over the originals: each on the background around it, in its ink,
    /// squeezed to the original width within reason. Lines that came back
    /// the same are left alone. One undo step; returns how many lines changed.
    pub fn apply_translation(&mut self, page_ids: &[String], translated: &[String]) -> Result<usize, String> {
        let lines = self.translation_lines(page_ids)?;
        if lines.len() != translated.len() {
            return Err(format!("{} lines were translated, but these pages have {}.", translated.len(), lines.len()));
        }
        let mut colours: HashMap<String, Option<PageColours>> = HashMap::new();
        let mut changed = 0;
        for ((page_id, run), text) in lines.into_iter().zip(translated) {
            if text.trim().is_empty() || text.trim() == run.text.trim() {
                continue;
            }
            if !colours.contains_key(&page_id) {
                let page = self.doc.page(&page_id).ok_or("No such page.")?.clone();
                colours.insert(page_id.clone(), self.page_colours(&page.src, page.index).ok());
            }
            let cover = runs::run_box(&run, 0.6);
            let background = colours[&page_id].as_ref().map_or_else(|| "#ffffff".to_string(), |c| c.around(cover));
            let mut style = TextStyle {
                text: text.clone(),
                size: (run.size * 10.0).round() / 10.0,
                font: run.font,
                family: None,
                bold: run.bold,
                italic: run.italic,
                underline: None,
                color: run.colour.clone().unwrap_or_else(|| "#1a1a1a".into()),
                background: None,
                align: None,
                opacity: None,
            };
            // squeeze longer translations into the original width, within reason
            let natural = text::measure(&style).0;
            if natural > run.width * 1.08 {
                style.size = (style.size * 0.6).max(style.size * run.width * 1.05 / natural);
            }
            let (dx, dy) = Affine::rotate(run.angle).apply(0.0, style.size * BASELINE);
            let mark = Replace {
                id: new_id("r"),
                style,
                x: run.x + dx,
                y: run.y + dy,
                angle: run.angle,
                cover: Cover { x: cover.x, y: cover.y, w: cover.w, h: cover.h, color: background },
                original: run.text,
            };
            self.doc.add_annot(&page_id, crate::model::Annot::Replace(mark));
            changed += 1;
        }
        if changed > 0 {
            self.doc.commit();
        }
        Ok(changed)
    }

    /// A source page drawn once, to read the colours behind its lines.
    fn page_colours(&mut self, src: &str, index: usize) -> Result<PageColours, String> {
        const SCALE: f64 = 1.5;
        let pdf = self.pdf(src)?;
        let view = pdf.geometry(index)?.view;
        let request = RenderRequest { view: Some(view), rotation: Some(0), ..RenderRequest::page(index, SCALE) };
        let picture = pdf.render(request)?.ok_or("Cancelled.")?;
        Ok(PageColours { picture, view, scale: SCALE })
    }

    /// The colour around a box on a page: the most common one just outside
    /// it, so a cover over old words blends in.
    fn background_around(&mut self, src: &str, index: usize, area: Rect) -> Result<String, String> {
        const MARGIN: f64 = 3.0;
        const SCALE: f64 = 3.0;
        let view = Rect { x: area.x - MARGIN, y: area.y - MARGIN, w: area.w + 2.0 * MARGIN, h: area.h + 2.0 * MARGIN };
        let request = RenderRequest { view: Some(view), rotation: Some(0), ..RenderRequest::page(index, SCALE) };
        let Some(picture) = self.pdf(src)?.render(request)? else { return Ok("#ffffff".into()) };
        let (w, h) = (picture.width as i64, picture.height as i64);
        let ring = (MARGIN * SCALE / 2.0) as i64;
        let mut counts: HashMap<(u8, u8, u8), (usize, [u8; 3])> = HashMap::new();
        let mut look = |px: i64, py: i64| {
            if px < 0 || py < 0 || px >= w || py >= h {
                return;
            }
            let i = ((py * w + px) * 4) as usize;
            let rgb = [picture.pixels[i + 2], picture.pixels[i + 1], picture.pixels[i]];
            // similar shades count together, so anti-aliased edges don't win
            let entry = counts.entry((rgb[0] >> 3, rgb[1] >> 3, rgb[2] >> 3)).or_insert((0, rgb));
            entry.0 += 1;
        };
        for i in 0..=32 {
            let (tx, ty) = (i * (w - 1) / 32, i * (h - 1) / 32);
            look(tx, ring);
            look(tx, h - 1 - ring);
            look(ring, ty);
            look(w - 1 - ring, ty);
        }
        let [r, g, b] = counts.into_values().max_by_key(|(n, _)| *n).map_or([255, 255, 255], |(_, rgb)| rgb);
        Ok(format!("#{r:02x}{g:02x}{b:02x}"))
    }

    /// The family key for a run's own embedded font, if it's safe to type
    /// with: its character map must be Unicode (some PDF makers use private
    /// codes, which would turn typing into gibberish), it must have every
    /// letter of the line, and set them at the line's own width (within 4%).
    fn document_family(&mut self, src: &str, index: usize, run: &TextRun) -> Option<String> {
        let stripped = run.font_name.split_once('+').map_or(run.font_name.as_str(), |(_, n)| n).to_string();
        if stripped.is_empty() {
            return None;
        }
        let key = format!("doc:{src}:{stripped}");
        let data = match self.doc_fonts.get(&key) {
            Some(known) => known.clone()?,
            None => {
                let bytes = self.doc.source(src)?.bytes.clone();
                let request = pdf::FontRequest { page: index, name: run.font_name.clone() };
                let read = pdf::font_file(&bytes, &request).ok().map(|(data, _)| Arc::<[u8]>::from(data));
                self.doc_fonts.insert(key.clone(), read.clone());
                read?
            }
        };
        let face = fonts::Face::load(data.clone(), 0, run.bold, run.italic).ok()?;
        if !face.unicode || !face.covers(&run.text) {
            return None;
        }
        let width = text::shape(&face, &run.text, false).iter().map(|g| g.x_advance).sum::<f64>() / face.units_per_em * run.size;
        if run.width > 0.0 && (width - run.width).abs() / run.width > 0.04 {
            return None;
        }
        // the file knows its own proper name better than we can guess it
        let name = if face.family_name.is_empty() { stripped.clone() } else { face.family_name.clone() };
        if fonts::family_face(&key, run.bold, run.italic).is_none() {
            fonts::add_face(&key, &name, fonts::Source::Document, run.bold, run.italic, fonts::Origin::Bytes(data), 0);
        }
        Some(key)
    }

    // --- search ------------------------------------------------------------------

    /// Every place `query` appears, page by page in document order. Each
    /// match is outlined line by line, so a match running onto the next line
    /// gets two outlines.
    pub fn find(&mut self, query: &str, match_case: bool) -> Result<Vec<Match>, String> {
        if query.trim().is_empty() {
            return Ok(Vec::new());
        }
        let fold = |c: char| if match_case { c } else { c.to_lowercase().next().unwrap_or(c) };
        let needle: Vec<char> = query.chars().map(fold).collect();
        let ids: Vec<String> = self.doc.pages().iter().map(|p| p.id.clone()).collect();
        let mut found = Vec::new();
        for page_id in ids {
            let text = self.text(&page_id)?;
            // A space in the search matches any run of spaces and line breaks,
            // so "a b" still finds "a" ending one line and "b" starting the next.
            let hay: Vec<char> = text.chars.iter().map(|c| fold(c.ch)).collect();
            let mut at = 0;
            while at < hay.len() {
                match match_at(&hay, at, &needle) {
                    Some(end) => {
                        found.push(Match { page_id: page_id.clone(), quads: runs::outline(&text, at, end) });
                        at = end.max(at + 1);
                    }
                    None => at += 1,
                }
            }
        }
        Ok(found)
    }

    // --- selecting text --------------------------------------------------------------

    /// Where a text caret goes for a point (user space): a position between
    /// characters, 0..=count, or None when the point is nowhere near text.
    /// Dragging from one caret to another selects the characters between.
    pub fn caret_at(&mut self, page_id: &str, x: f64, y: f64) -> Result<Option<usize>, String> {
        let text = self.text(page_id)?;
        let mut best: Option<(f64, usize)> = None;
        for (i, c) in text.chars.iter().enumerate() {
            if c.ch == '\r' || c.ch == '\n' {
                continue;
            }
            // measure along the character's own line, so turned text works too
            let size = c.font_size.max(1.0);
            let to_frame = Affine::translate(-c.origin[0], -c.origin[1]).then(&Affine::rotate(-c.angle));
            let (lx, ly) = to_frame.apply(x, y);
            let [l, b, r, t] = c.bounds;
            let width = [(l, b), (r, b), (l, t), (r, t)].iter().map(|&(px, py)| to_frame.apply(px, py).0).fold(0.0, f64::max);
            // off the line (above its top or below its descenders) doesn't count
            let above = ly - size * runs::ASCENT;
            let below = -size * runs::DESCENT - ly;
            let off_line = above.max(below).max(0.0);
            if off_line > size * 0.6 {
                continue;
            }
            let along = if lx < 0.0 { -lx } else if lx > width { lx - width } else { 0.0 };
            let distance = along + off_line * 4.0;
            if best.is_none_or(|(d, _)| distance < d) {
                // the near half of a character puts the caret before it, the far half after
                let caret = if lx < width / 2.0 { i } else { i + 1 };
                best = Some((distance, caret));
            }
        }
        Ok(best.filter(|(d, _)| *d < 72.0).map(|(_, caret)| caret))
    }

    /// The word under a point, as a caret range start..end (a double click).
    pub fn word_at(&mut self, page_id: &str, x: f64, y: f64) -> Result<Option<(usize, usize)>, String> {
        let Some(caret) = self.caret_at(page_id, x, y)? else { return Ok(None) };
        let text = self.text(page_id)?;
        let in_word = |c: char| !c.is_whitespace() && !c.is_ascii_punctuation() && !"“”‘’«»—–…।".contains(c);
        let chars = &text.chars;
        // start on the character the point is over
        let mut at = caret.min(chars.len().saturating_sub(1));
        if !in_word(chars[at].ch) && at > 0 && in_word(chars[at - 1].ch) {
            at -= 1;
        }
        if !in_word(chars[at].ch) {
            return Ok(Some((at, at + 1)));
        }
        let mut start = at;
        while start > 0 && in_word(chars[start - 1].ch) {
            start -= 1;
        }
        let mut end = at + 1;
        while end < chars.len() && in_word(chars[end].ch) {
            end += 1;
        }
        Ok(Some((start, end)))
    }

    /// The text between two carets, for copying: lines end with a line
    /// break, words keep the spaces between them.
    pub fn selected_text(&mut self, page_id: &str, from: usize, to: usize) -> Result<String, String> {
        let text = self.text(page_id)?;
        let (a, b) = (from.min(to).min(text.chars.len()), from.max(to).min(text.chars.len()));
        let mut out: String = text.chars[a..b].iter().map(|c| c.ch).filter(|c| *c != '\r').collect();
        // PDFium puts a space at the end of some lines as well as the break
        while out.contains(" \n") {
            out = out.replace(" \n", "\n");
        }
        Ok(out)
    }

    /// Outlines around the text between two carets, one per line, to show the selection.
    pub fn selection_quads(&mut self, page_id: &str, from: usize, to: usize) -> Result<Vec<[[f64; 2]; 4]>, String> {
        let text = self.text(page_id)?;
        let (a, b) = (from.min(to).min(text.chars.len()), from.max(to).min(text.chars.len()));
        Ok(runs::outline(&text, a, b))
    }

    // --- blank pages ------------------------------------------------------------------

    /// Puts `count` blank pages of `width` × `height` points in at `at`.
    /// Returns their ids. One undo step.
    pub fn insert_blank_pages(&mut self, at: usize, count: usize, width: f64, height: f64) -> Result<Vec<String>, String> {
        if count == 0 {
            return Ok(Vec::new());
        }
        if !(width >= 36.0 && height >= 36.0 && width <= 14_400.0 && height <= 14_400.0) {
            return Err("A page has to be between half an inch and 200 inches across.".into());
        }
        let src = self.doc.add_source(pdf::blank_pages(count, width, height)?, "Blank pages")?;
        let pages: Vec<(String, usize)> = (0..count).map(|i| (src.clone(), i)).collect();
        Ok(self.doc.insert_pages(at, &pages, None))
    }

    // --- pages as pictures --------------------------------------------------------------

    /// Pages (all, or these) with every edit baked in, as pictures at `dpi`.
    pub fn page_pictures(&mut self, page_ids: Option<&[String]>, dpi: f64, format: crate::pictures::Format) -> Result<Vec<Vec<u8>>, String> {
        if !(dpi.is_finite() && (36.0..=1200.0).contains(&dpi)) {
            return Err("Pictures can be made at 36 to 1200 dpi.".into());
        }
        let saved = crate::export::export(&self.doc, page_ids)?;
        let pdf = self.pdfium.open(saved.bytes.into(), None).map_err(|e| e.to_string())?;
        (0..pdf.page_count())
            .map(|i| {
                let picture = pdf.render(RenderRequest::page(i, dpi / 72.0))?.ok_or("Cancelled.")?;
                crate::pictures::encode(&picture, format)
            })
            .collect()
    }

    // --- text recognition (OCR) ---------------------------------------------------------

    /// True when a page already has words of its own (more than a few
    /// letters), so OCR isn't needed. As 3.x judged it.
    pub fn has_text(&mut self, page_id: &str) -> Result<bool, String> {
        let text = self.text(page_id)?;
        Ok(text.chars.iter().filter(|c| !c.ch.is_whitespace() && !c.generated).count() > 15)
    }

    /// Reads scanned pages with Tesseract and lays their words over them as
    /// invisible text. `languages` is like "eng" or "eng+hin". `progress` is
    /// told how many pages are done (and returns false to stop: what's read
    /// so far is kept). Not an undoable edit, like 3.x: the scan's own file
    /// gains the words. Returns (pages read, words found).
    pub fn recognise(
        &mut self,
        page_ids: &[String],
        languages: &str,
        progress: &mut dyn FnMut(usize, usize) -> bool,
    ) -> Result<(usize, usize), String> {
        use crate::geometry::view_to_screen;
        use crate::pdf::text_layer::LayerWord;
        const DPI: f64 = 300.0;
        // a bigger picture only slows Tesseract down
        const MAX_SIDE: f64 = 5000.0;

        let tesseract = crate::ocr::Tesseract::running().ok_or("Text recognition hasn't been set up (Tesseract isn't loaded).")?;
        let mut layers: HashMap<String, std::collections::BTreeMap<usize, Vec<LayerWord>>> = HashMap::new();
        let (mut done, mut words_found) = (0, 0);
        for (n, page_id) in page_ids.iter().enumerate() {
            if !progress(n, page_ids.len()) {
                break;
            }
            let page = self.doc.page(page_id).ok_or("No such page.")?.clone();
            let pdf = self.pdf(&page.src)?;
            let geometry = pdf.geometry(page.index)?;
            // upright as the file shows it, so a sideways scan reads the right way
            let longest = geometry.view.w.max(geometry.view.h);
            let scale = (DPI / 72.0).min(MAX_SIDE / longest);
            let request = RenderRequest { order: PixelOrder::Rgba, annotations: false, ..RenderRequest::page(page.index, scale) };
            let picture = pdf.render(request)?.ok_or("Cancelled.")?;
            let ppi = (scale * 72.0).round() as u32;
            let found = tesseract.recognise(&picture.pixels, picture.width, picture.height, 4, ppi, languages)?;

            // pixels back to the page's own user space
            let to_pixels = view_to_screen(geometry.view, geometry.rotate, scale);
            let back = to_pixels.invert().ok_or("This page has no size.")?;
            // each line's height, from its tallest word, sizes all its words alike
            let mut line_heights = Vec::with_capacity(found.len());
            let mut current = 0.0f64;
            let mut start = 0;
            for (i, w) in found.iter().enumerate() {
                if w.starts_line && i > 0 {
                    line_heights.extend(std::iter::repeat_n(current, i - start));
                    start = i;
                    current = 0.0;
                }
                current = current.max((w.bounds[3] - w.bounds[1]) as f64);
            }
            line_heights.extend(std::iter::repeat_n(current, found.len() - start));

            let mut words = Vec::with_capacity(found.len());
            for (w, line_height) in found.iter().zip(line_heights) {
                let [l, _, r, _] = w.bounds.map(f64::from);
                let [x1, y1, x2, y2] = w.baseline.map(f64::from);
                // the baseline under the word's left and right edges
                let at = |x: f64| if (x2 - x1).abs() < 1e-6 { y1 } else { y1 + (x - x1) * (y2 - y1) / (x2 - x1) };
                let (sx, sy) = back.apply(l, at(l));
                let (ex, ey) = back.apply(r, at(r));
                let width = (ex - sx).hypot(ey - sy);
                if width <= 0.0 {
                    continue;
                }
                words.push(LayerWord {
                    text: w.text.clone(),
                    x: sx,
                    y: sy,
                    size: line_height / scale,
                    width,
                    angle: (ey - sy).atan2(ex - sx).to_degrees(),
                });
            }
            words_found += words.len();
            layers.entry(page.src.clone()).or_default().insert(page.index, words);
            done += 1;
        }
        progress(done, page_ids.len());

        // each file gets its layer written once, however many of its pages were read
        for (src, pages) in layers {
            let bytes = self.doc.source(&src).ok_or("A page's file is no longer open.")?.bytes.clone();
            let with_text = crate::pdf::text_layer::add_text_layer(&bytes, &pages)?;
            self.doc.replace_source(&src, with_text)?;
            self.forget_source(&src);
        }
        Ok((done, words_found))
    }

    // --- what the file already holds ---------------------------------------------------

    /// The first editor page showing a page of the main file.
    fn main_page(&self, index: usize) -> Option<String> {
        self.doc.pages().iter().find(|p| p.src == self.doc.main_source && p.index == index).map(|p| p.id.clone())
    }

    /// The main file's own bookmarks, pointing at editor pages, ready to edit.
    pub fn file_bookmarks(&self) -> Result<Vec<OutlineItem>, String> {
        let bytes = self.doc.source(&self.doc.main_source).ok_or("The main file isn't open.")?.bytes.clone();
        fn convert(editor: &Editor, list: Vec<FileBookmark>) -> Vec<OutlineItem> {
            list.into_iter()
                .map(|b| OutlineItem {
                    id: new_id("bm"),
                    title: b.title,
                    page_id: b.page.and_then(|i| editor.main_page(i)),
                    children: convert(editor, b.children),
                })
                .collect()
        }
        Ok(convert(self, read::bookmarks(&bytes)?))
    }

    /// Reads the main file's sticky notes into the document, so they can be
    /// read, edited and deleted like any made here. Done once, right after
    /// opening. Returns how many were found.
    pub fn adopt_notes(&mut self) -> Result<usize, String> {
        let bytes = self.doc.source(&self.doc.main_source).ok_or("The main file isn't open.")?.bytes.clone();
        let notes = read::notes(&bytes)?;
        let count = notes.values().map(Vec::len).sum();
        self.doc.adopt_existing_notes(notes);
        Ok(count)
    }

    /// Inserts pages from a file, bringing their sticky notes along as
    /// notes. Returns the new pages' ids.
    pub fn insert_pages(&mut self, at: usize, pages: &[(String, usize)]) -> Vec<String> {
        let mut notes = std::collections::BTreeMap::new();
        let mut sources: Vec<&String> = pages.iter().map(|(s, _)| s).collect();
        sources.dedup();
        // notes are matched by page number in their file, so they come along
        // when the pages are from one file (which is how the apps insert them)
        if let [src] = sources[..] {
            if let Some(source) = self.doc.source(src) {
                notes = read::notes(&source.bytes).unwrap_or_default();
            }
        }
        self.doc.insert_pages(at, pages, (!notes.is_empty()).then_some(&notes))
    }

    /// The main file's form, widget by widget, with the editor page each
    /// shows on (a page used twice lists its widgets twice).
    pub fn form_widgets(&self) -> Result<Vec<(String, FormWidget)>, String> {
        let bytes = self.doc.source(&self.doc.main_source).ok_or("The main file isn't open.")?.bytes.clone();
        let widgets = read::form_widgets(&bytes)?;
        let mut out = Vec::new();
        for page in self.doc.pages().iter().filter(|p| p.src == self.doc.main_source) {
            for w in widgets.iter().filter(|w| w.page == page.index) {
                out.push((page.id.clone(), w.clone()));
            }
        }
        Ok(out)
    }
}

/// Where a match starting at `at` ends, if the needle matches there.
fn match_at(hay: &[char], at: usize, needle: &[char]) -> Option<usize> {
    let mut i = at;
    let mut n = 0;
    while n < needle.len() {
        if needle[n].is_whitespace() {
            // one or more spaces or line breaks
            let start = i;
            while i < hay.len() && hay[i].is_whitespace() {
                i += 1;
            }
            if i == start {
                return None;
            }
            while n < needle.len() && needle[n].is_whitespace() {
                n += 1;
            }
        } else {
            if hay.get(i) != Some(&needle[n]) {
                return None;
            }
            i += 1;
            n += 1;
        }
    }
    Some(i)
}

/// A search result: the page, and outlines around the matched text.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Match {
    pub page_id: String,
    /// Each outline's corners in user space: top-left, top-right,
    /// bottom-right, bottom-left (as the text reads).
    pub quads: Vec<[[f64; 2]; 4]>,
}

/// A picture with `by` pixels cut from every side.
fn trim(picture: Bitmap, by: u32) -> Bitmap {
    let (width, height) = (picture.width.saturating_sub(2 * by), picture.height.saturating_sub(2 * by));
    let row = picture.width as usize * 4;
    let mut pixels = Vec::with_capacity(width as usize * height as usize * 4);
    for y in by..by + height {
        let start = y as usize * row + by as usize * 4;
        pixels.extend_from_slice(&picture.pixels[start..start + width as usize * 4]);
    }
    Bitmap { width, height, pixels }
}

/// A drawn page, for reading the colour around a line.
struct PageColours {
    picture: Bitmap,
    view: Rect,
    scale: f64,
}

impl PageColours {
    /// The most common colour just outside a box, as 3.x's colorsAround.
    fn around(&self, area: Rect) -> String {
        let (w, h) = (self.picture.width as f64, self.picture.height as f64);
        let to_pixels = |x: f64, y: f64| ((x - self.view.x) * self.scale, (self.view.y + self.view.h - y) * self.scale);
        let (ax, ay) = to_pixels(area.x, area.y);
        let (bx, by) = to_pixels(area.x + area.w, area.y + area.h);
        let (x0, x1, y0, y1) = (ax.min(bx), ax.max(bx), ay.min(by), ay.max(by));
        let mut counts: HashMap<(u8, u8, u8), (usize, [u8; 3])> = HashMap::new();
        const EDGE: f64 = 2.0;
        const STEPS: usize = 16;
        for i in 0..=STEPS {
            let t = i as f64 / STEPS as f64;
            for (px, py) in [
                (x0 + (x1 - x0) * t, y0 - EDGE),
                (x0 + (x1 - x0) * t, y1 + EDGE),
                (x0 - EDGE, y0 + (y1 - y0) * t),
                (x1 + EDGE, y0 + (y1 - y0) * t),
            ] {
                let (px, py) = (px.round().clamp(0.0, w - 1.0) as usize, py.round().clamp(0.0, h - 1.0) as usize);
                let i = (py * self.picture.width as usize + px) * 4;
                let rgb = [self.picture.pixels[i + 2], self.picture.pixels[i + 1], self.picture.pixels[i]];
                // similar shades count together, so anti-aliasing doesn't win
                counts.entry((rgb[0] >> 3, rgb[1] >> 3, rgb[2] >> 3)).or_insert((0, rgb)).0 += 1;
            }
        }
        let [r, g, b] = counts.into_values().max_by_key(|(n, _)| *n).map_or([255, 255, 255], |(_, rgb)| rgb);
        format!("#{r:02x}{g:02x}{b:02x}")
    }
}
