// SPDX-License-Identifier: GPL-3.0-or-later
//! Removes glyphs that fall inside given rectangles from a page's content
//! stream, without disturbing anything else on the page.
//!
//! The idea is the same one Acrobat's redaction uses: replay the content
//! stream with a minimal graphics/text state machine, work out where each
//! glyph lands in user space, and when a redaction box covers any part of a
//! glyph, drop it from the string and put a positioning adjustment in its
//! place so the glyphs after it don't shift.
//!
//! Touching is enough, not swallowing: a box has to cover part of the glyph,
//! not its middle. People drag a band over a line by eye and land a little
//! short of the top or the bottom of it most of the time, and a word left
//! alive under the black box is the one thing a redaction must never do.

use crate::fonts::FontMetrics;
use crate::lexer::{parse_ops, Op, Operand};
use std::collections::{HashMap, HashSet};

/// A box in PDF user space (y up). Corners can come in any order.
#[derive(Debug, Clone, Copy, serde::Deserialize)]
pub struct Rect {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
}

/// How far above the baseline a glyph can reach, in ems. Caps stop at about
/// 0.72 and the tallest ascenders just past 0.75.
const GLYPH_TOP: f64 = 0.75;
/// How far below the baseline a glyph can reach, in ems: descenders.
const GLYPH_BOTTOM: f64 = -0.22;
/// How much of a glyph a box has to cover for the glyph to count as under it.
/// Glyphs sit edge to edge, so a box that stops exactly on the boundary
/// between two of them has covered neither, and a hair of slack keeps a
/// covered glyph's neighbours.
const EDGE: f64 = 1e-3;

impl Rect {
    fn contains(&self, x: f64, y: f64) -> bool {
        let (lx, hx) = if self.x0 < self.x1 { (self.x0, self.x1) } else { (self.x1, self.x0) };
        let (ly, hy) = if self.y0 < self.y1 { (self.y0, self.y1) } else { (self.y1, self.y0) };
        x >= lx && x <= hx && y >= ly && y <= hy
    }

    /// True when the box touches the given area (edges included).
    pub fn overlaps(&self, area: [f64; 4]) -> bool {
        let (lx, hx) = (self.x0.min(self.x1), self.x0.max(self.x1));
        let (ly, hy) = (self.y0.min(self.y1), self.y0.max(self.y1));
        area[0] <= hx && area[2] >= lx && area[1] <= hy && area[3] >= ly
    }

    /// Whether `area` lies inside this box, give or take `slack` on every side.
    pub fn holds(&self, area: [f64; 4], slack: f64) -> bool {
        let (lx, hx) = (self.x0.min(self.x1), self.x0.max(self.x1));
        let (ly, hy) = (self.y0.min(self.y1), self.y0.max(self.y1));
        let a = normalised(area);
        a[0] >= lx - slack && a[2] <= hx + slack && a[1] >= ly - slack && a[3] <= hy + slack
    }

    pub fn contains_point(&self, x: f64, y: f64) -> bool {
        self.contains(x, y)
    }

    /// True when the box covers part of `area` (a glyph's own box), by more
    /// than a hair. Touching an edge alone covers nothing.
    pub fn covers(&self, area: [f64; 4]) -> bool {
        let (lx, hx) = (self.x0.min(self.x1), self.x0.max(self.x1));
        let (ly, hy) = (self.y0.min(self.y1), self.y0.max(self.y1));
        let (al, ab, ar, at) = (area[0].min(area[2]), area[1].min(area[3]), area[0].max(area[2]), area[1].max(area[3]));
        (hx.min(ar) - lx.max(al)) > EDGE && (hy.min(at) - ly.max(ab)) > EDGE
    }
}

pub type Matrix = [f64; 6];
pub const IDENTITY: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

/// `a` then `b`, using PDF's row-vector convention.
pub fn mul(a: &Matrix, b: &Matrix) -> Matrix {
    [
        a[0] * b[0] + a[1] * b[2],
        a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2],
        a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4],
        a[4] * b[1] + a[5] * b[3] + b[5],
    ]
}

pub fn apply(m: &Matrix, x: f64, y: f64) -> (f64, f64) {
    (x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5])
}

#[derive(Clone)]
struct GraphicsState {
    ctm: Matrix,
    char_spacing: f64,
    word_spacing: f64,
    h_scale: f64,
    leading: f64,
    font: Option<Vec<u8>>,
    font_size: f64,
    rise: f64,
}

impl Default for GraphicsState {
    fn default() -> Self {
        GraphicsState {
            ctm: IDENTITY,
            char_spacing: 0.0,
            word_spacing: 0.0,
            h_scale: 1.0,
            leading: 0.0,
            font: None,
            font_size: 0.0,
            rise: 0.0,
        }
    }
}

/// The area a matrix maps the given box onto, as [left, bottom, right, top].
pub fn bounds(m: &Matrix, x0: f64, y0: f64, x1: f64, y1: f64) -> [f64; 4] {
    let corners = [apply(m, x0, y0), apply(m, x1, y0), apply(m, x0, y1), apply(m, x1, y1)];
    let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
    for (x, y) in corners {
        b[0] = b[0].min(x);
        b[1] = b[1].min(y);
        b[2] = b[2].max(x);
        b[3] = b[3].max(y);
    }
    b
}

/// A picture that should be drawn somewhere else, with its own bytes left
/// exactly as they are: `box4` is where it sits now (page space, as
/// `[left, bottom, right, top]`), `matrix` where its unit square should land.
#[derive(Clone, Debug, serde::Deserialize)]
pub struct Placement {
    #[serde(rename = "box")]
    pub box4: [f64; 4],
    pub matrix: Matrix,
}

/// `m` undone, so a matrix can be stated in the space it is drawn into.
pub fn invert(m: &Matrix) -> Option<Matrix> {
    let det = m[0] * m[3] - m[1] * m[2];
    if !det.is_finite() || det.abs() < 1e-9 {
        return None;
    }
    let (a, b, c, d) = (m[3] / det, -m[1] / det, -m[2] / det, m[0] / det);
    Some([a, b, c, d, -(m[4] * a + m[5] * c), -(m[4] * b + m[5] * d)])
}

/// `[left, bottom, right, top]`, however the corners were given.
pub fn normalised(b: [f64; 4]) -> [f64; 4] {
    [b[0].min(b[2]), b[1].min(b[3]), b[0].max(b[2]), b[1].max(b[3])]
}

/// Two areas describing the same place, give or take rounding.
fn same_area(a: [f64; 4], b: [f64; 4], tolerance: f64) -> bool {
    let (a, b) = (normalised(a), normalised(b));
    (0..4).all(|i| (a[i] - b[i]).abs() <= tolerance)
}

/// The extra work one pass over a stream can do besides taking text out.
pub struct StreamEdits<'a> {
    /// `Do` calls (by their order in the stream) that should draw something else.
    pub renames: &'a HashMap<usize, Vec<u8>>,
    /// Resource names that are pictures, so a placement only ever moves one.
    pub image_names: &'a HashSet<Vec<u8>>,
    pub placements: &'a [Placement],
    /// One flag per placement, set when it was applied.
    pub used: &'a mut Vec<bool>,
    /// `Do` calls (by their order in the stream) that draw nothing any more: a
    /// picture that was deleted, or replaced by one drawn on top.
    pub dropped: &'a HashSet<usize>,
    /// Boxes that take an inline picture (BI ... EI) out whole. These have no
    /// `Do` to count, so they can't be listed in `dropped`.
    pub drop_inline: &'a [Rect],
    /// This is the page's own content, not a form it draws. An inline picture
    /// can then be drawn again at the end of the page, with the same resources.
    pub page_level: bool,
}

#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct StreamReport {
    pub removed_glyphs: usize,
    pub skipped_fonts: Vec<String>,
    /// Inline pictures (BI ... EI) that sat under a box and were taken out.
    pub removed_inline_images: usize,
    /// Fonts we can't measure that have text which may sit under a box.
    /// That text can't be removed safely, so the caller has to stop.
    pub unsure_fonts: Vec<String>,
    /// Every `Do` in the stream: the resource name and the matrix it was drawn with.
    #[serde(skip)]
    pub drawn: Vec<(Vec<u8>, Matrix)>,
    /// Marked-content ids whose text lost glyphs, so their tags' alt text can go too.
    #[serde(skip)]
    pub touched_mcids: Vec<i64>,
    /// Pictures drawn somewhere else, from a placement.
    pub placed: usize,
    /// Pictures taken out of the place they were drawn and left for the page
    /// to draw again at the top of its content: the `Do`'s order in the stream,
    /// the resource name to lift and the matrix to draw it through, in page
    /// space.
    #[serde(skip)]
    pub lifted: Vec<(usize, Vec<u8>, Matrix)>,
    /// The same for inline pictures: their bytes, BI to EI, and the matrix.
    #[serde(skip)]
    pub lifted_inline: Vec<(Vec<u8>, Matrix)>,
    /// `q`s the stream left open. A layer added after the stream has to close
    /// them, or it inherits whatever clip was in force where the stream ended.
    #[serde(skip)]
    pub unclosed_saves: usize,
}

/// One open marked-content section (BMC/BDC ... EMC).
struct Marked {
    op: usize,
    tag: Vec<u8>,
    mcid: Option<i64>,
    /// It carries a spoken or copied version of its text (ActualText, Alt, E).
    has_text_copy: bool,
    touched: bool,
}

enum Piece {
    Glyphs(Vec<u8>),
    Shift(f64),
}

struct Redactor<'a> {
    fonts: &'a HashMap<Vec<u8>, FontMetrics>,
    rects: &'a [Rect],
    gs: GraphicsState,
    stack: Vec<GraphicsState>,
    tm: Matrix,
    tlm: Matrix,
    report: StreamReport,
    warned: HashSet<Vec<u8>>,
    marked: Vec<Marked>,
    /// The `Do` calls to rename, the pictures to move, and which of them are done.
    edits: StreamEdits<'a>,
    /// BDC ops whose copy of the text has to be dropped, with what to write instead.
    rewrite_marks: Vec<(usize, Vec<u8>)>,
}

impl<'a> Redactor<'a> {
    fn new(fonts: &'a HashMap<Vec<u8>, FontMetrics>, rects: &'a [Rect], ctm: Matrix, edits: StreamEdits<'a>) -> Self {
        let gs = GraphicsState { ctm, ..Default::default() };
        Redactor {
            fonts,
            rects,
            gs,
            stack: Vec::new(),
            tm: IDENTITY,
            tlm: IDENTITY,
            report: StreamReport::default(),
            warned: HashSet::new(),
            marked: Vec::new(),
            edits,
            rewrite_marks: Vec::new(),
        }
    }

    fn move_line(&mut self, tx: f64, ty: f64) {
        self.tlm = mul(&[1.0, 0.0, 0.0, 1.0, tx, ty], &self.tlm);
        self.tm = self.tlm;
    }

    fn advance(&mut self, tx: f64) {
        self.tm = mul(&[1.0, 0.0, 0.0, 1.0, tx, 0.0], &self.tm);
    }

    fn current_font(&mut self) -> Option<&'a FontMetrics> {
        let name = self.gs.font.clone()?;
        let Some(metrics) = self.fonts.get(&name) else {
            if self.warned.insert(name.clone()) {
                self.report.skipped_fonts.push(format!("{} (not found)", String::from_utf8_lossy(&name)));
            }
            return None;
        };
        if let Some(reason) = &metrics.unsupported {
            if self.warned.insert(name.clone()) {
                self.report
                    .skipped_fonts
                    .push(format!("{} ({})", String::from_utf8_lossy(&name), reason));
            }
            return None;
        }
        Some(metrics)
    }

    /// Walks one string or TJ array, advancing the text matrix as a viewer
    /// would. Returns the rewritten pieces, or None when nothing was removed
    /// (so the caller can leave the original bytes alone).
    fn show(&mut self, items: &[Operand]) -> Option<Vec<Piece>> {
        let fs = self.gs.font_size;
        let th = self.gs.h_scale;
        let font = self.current_font();

        // Without a usable font we can't place glyphs, so the text has to stay.
        // That's only all right when it's clearly nowhere near a box.
        let Some(font) = font.filter(|_| fs != 0.0 && th != 0.0) else {
            self.check_unplaceable(items);
            return None;
        };

        let mut pieces: Vec<Piece> = Vec::new();
        let mut removed_any = false;

        for item in items {
            match item {
                Operand::Number(n) => {
                    self.advance(-n / 1000.0 * fs * th);
                    push_shift(&mut pieces, *n);
                }
                Operand::Str(bytes) => {
                    for (code, raw) in font.codes(bytes) {
                        let w0 = font.width_of(code) * font.scale;
                        let word = if font.code_bytes == 1 && code == 32 { self.gs.word_spacing } else { 0.0 };
                        let tx = (w0 * fs + self.gs.char_spacing + word) * th;

                        let trm = mul(
                            &[fs * th, 0.0, 0.0, fs, 0.0, self.gs.rise],
                            &mul(&self.tm, &self.gs.ctm),
                        );
                        // the glyph's own box: its advance across, and the
                        // ink it can reach above and below the baseline
                        let area = bounds(&trm, 0.0, GLYPH_BOTTOM, w0, GLYPH_TOP);
                        let hit = self.rects.iter().any(|r| r.covers(area));

                        if hit {
                            removed_any = true;
                            for m in &mut self.marked {
                                m.touched = true;
                            }
                            self.report.removed_glyphs += 1;
                            push_shift(&mut pieces, -tx * 1000.0 / (fs * th));
                        } else {
                            match pieces.last_mut() {
                                Some(Piece::Glyphs(g)) => g.extend_from_slice(&raw),
                                _ => pieces.push(Piece::Glyphs(raw)),
                            }
                        }
                        self.advance(tx);
                    }
                }
                _ => {}
            }
        }

        removed_any.then_some(pieces)
    }

    /// Text we can't place glyph by glyph. Each code takes at most about an
    /// em in any direction (vertical writing goes down, not across), so the
    /// area around the start point, one em per byte each way, is sure to hold
    /// it. If that area touches a box, the text might be under it.
    fn check_unplaceable(&mut self, items: &[Operand]) {
        let bytes: usize = items.iter().map(|i| if let Operand::Str(s) = i { s.len() } else { 0 }).sum();
        if bytes == 0 {
            return;
        }
        let reach = bytes as f64 + 1.0;
        let trm = mul(
            &[self.gs.font_size * self.gs.h_scale, 0.0, 0.0, self.gs.font_size, 0.0, self.gs.rise],
            &mul(&self.tm, &self.gs.ctm),
        );
        let area = bounds(&trm, -reach, -reach, reach, reach);
        if self.rects.iter().any(|r| r.overlaps(area)) {
            let name = self.gs.font.clone().unwrap_or_default();
            let label = String::from_utf8_lossy(&name).into_owned();
            let reason = self.fonts.get(&name).and_then(|f| f.unsupported.clone()).unwrap_or_else(|| "not found".into());
            let entry = format!("{label} ({reason})");
            if !self.report.unsure_fonts.contains(&entry) {
                self.report.unsure_fonts.push(entry);
            }
        }
    }

    /// Returns replacement bytes for `op`, or None to keep it as-is.
    fn process(&mut self, index: usize, op: &Op, data: &[u8]) -> Option<Vec<u8>> {
        let nums: Vec<f64> = op.operands.iter().filter_map(Operand::num).collect();
        let n = |i: usize| nums.get(i).copied().unwrap_or(0.0);

        match op.operator.as_str() {
            "q" => self.stack.push(self.gs.clone()),
            "Q" => {
                if let Some(gs) = self.stack.pop() {
                    self.gs = gs;
                }
            }
            "cm" if nums.len() == 6 => {
                let m = [n(0), n(1), n(2), n(3), n(4), n(5)];
                self.gs.ctm = mul(&m, &self.gs.ctm);
            }
            "BT" => {
                self.tm = IDENTITY;
                self.tlm = IDENTITY;
            }
            "Tc" => self.gs.char_spacing = n(0),
            "Tw" => self.gs.word_spacing = n(0),
            "Tz" => self.gs.h_scale = n(0) / 100.0,
            "TL" => self.gs.leading = n(0),
            "Ts" => self.gs.rise = n(0),
            "Tf" => {
                if let Some(Operand::Name(name)) = op.operands.first() {
                    self.gs.font = Some(name.clone());
                }
                self.gs.font_size = nums.last().copied().unwrap_or(0.0);
            }
            "Td" => self.move_line(n(0), n(1)),
            "TD" => {
                self.gs.leading = -n(1);
                self.move_line(n(0), n(1));
            }
            "Tm" if nums.len() == 6 => {
                self.tlm = [n(0), n(1), n(2), n(3), n(4), n(5)];
                self.tm = self.tlm;
            }
            "T*" => self.move_line(0.0, -self.gs.leading),
            "Do" => {
                let Operand::Name(name) = op.operands.first()?.clone() else { return None };
                let nth = self.report.drawn.len();
                self.report.drawn.push((name.clone(), self.gs.ctm));
                // a deleted picture is simply not drawn; what it was over shows
                if self.edits.dropped.contains(&nth) {
                    return Some(Vec::new());
                }
                let renamed = self.edits.renames.get(&nth).cloned();
                // A picture the user moved: its bytes stay as they are, but it
                // is not drawn here any more. The page draws it again at the
                // top of its own content (see redact_doc::lift_pictures), so
                // the place it came from keeps nothing of it, and no clip path
                // or later drawing on the page reaches the moved copy.
                if self.edits.image_names.contains(&name) {
                    let area = bounds(&self.gs.ctm, 0.0, 0.0, 1.0, 1.0);
                    let hit = self
                        .edits
                        .placements
                        .iter()
                        .enumerate()
                        .find(|(i, p)| !self.edits.used[*i] && same_area(p.box4, area, 1.5))
                        .map(|(i, p)| (i, p.matrix));
                    if let Some((i, matrix)) = hit {
                        self.edits.used[i] = true;
                        self.report.placed += 1;
                        // A picture that is being taken out anyway (a replace,
                        // a delete: the box round it is blanked) is not lifted:
                        // the cleaned copy is drawn where the placement puts it,
                        // which is what a replace has always done, and nothing
                        // of the old picture is left to draw a second time.
                        if let Some(fresh) = renamed.clone() {
                            let mut out = Vec::new();
                            if let Some(back) = invert(&self.gs.ctm) {
                                out.extend_from_slice(b"q ");
                                out.extend_from_slice(fmt_matrix(&mul(&matrix, &back)).as_bytes());
                                out.extend_from_slice(b" cm ");
                            }
                            out.push(b'/');
                            out.extend(fresh.iter().flat_map(|&c| name_byte(c)));
                            out.extend_from_slice(b" Do");
                            if invert(&self.gs.ctm).is_some() {
                                out.extend_from_slice(b" Q");
                            }
                            return Some(out);
                        }
                        self.report.lifted.push((nth, name.clone(), matrix));
                        return Some(Vec::new());
                    }
                    // Some files draw the same picture twice in one place. The
                    // second drawing goes with the first, or the picture would
                    // still be seen where it was.
                    let twin = self.edits.placements.iter().enumerate().any(|(i, p)| {
                        self.edits.used[i]
                            && same_area(p.box4, area, 1.5)
                            && self.report.lifted.iter().any(|(_, n, m)| *n == name && *m == p.matrix)
                    });
                    if twin {
                        return Some(Vec::new());
                    }
                }
                let fresh = renamed?;
                let mut out = Vec::new();
                out.push(b'/');
                out.extend(fresh.iter().flat_map(|&c| name_byte(c)));
                out.extend_from_slice(b" Do");
                return Some(out);
            }
            "BI" => {
                // an inline picture fills the unit square of the current matrix
                let area = bounds(&self.gs.ctm, 0.0, 0.0, 1.0, 1.0);
                if self.rects.iter().any(|r| r.overlaps(area)) {
                    self.report.removed_inline_images += 1;
                    return Some(Vec::new());
                }
                if self.edits.drop_inline.iter().any(|r| r.holds(area, 2.0)) {
                    self.report.removed_inline_images += 1;
                    return Some(Vec::new());
                }
                let hit = self
                    .edits
                    .placements
                    .iter()
                    .enumerate()
                    .find(|(i, p)| !self.edits.used[*i] && same_area(p.box4, area, 1.5))
                    .map(|(i, p)| (i, p.matrix));
                if let Some((i, matrix)) = hit {
                    let raw = &data[op.start..op.end];
                    // A stencil is painted in the colour set just before it,
                    // and one inside a form may use the form's resources, so
                    // those two are moved where they stand in the stream.
                    if self.edits.page_level && !is_stencil(raw) {
                        self.edits.used[i] = true;
                        self.report.placed += 1;
                        self.report.lifted_inline.push((raw.to_vec(), matrix));
                        return Some(Vec::new());
                    }
                    if let Some(back) = invert(&self.gs.ctm) {
                        self.edits.used[i] = true;
                        self.report.placed += 1;
                        let mut out = b"q ".to_vec();
                        out.extend_from_slice(fmt_matrix(&mul(&matrix, &back)).as_bytes());
                        out.extend_from_slice(b" cm ");
                        out.extend_from_slice(raw);
                        out.extend_from_slice(b" Q");
                        return Some(out);
                    }
                }
            }
            "BMC" | "BDC" => {
                let tag = match op.operands.first() {
                    Some(Operand::Name(n)) => n.clone(),
                    _ => b"Span".to_vec(),
                };
                let raw = &data[op.start..op.end];
                self.marked.push(Marked {
                    op: index,
                    tag,
                    mcid: find_mcid(raw),
                    has_text_copy: op.operator == "BDC" && has_text_copy(raw),
                    touched: false,
                });
            }
            "EMC" => {
                if let Some(m) = self.marked.pop() {
                    if m.touched {
                        if let Some(id) = m.mcid {
                            self.report.touched_mcids.push(id);
                        }
                        if m.has_text_copy {
                            // keep the tag and its id, lose the words
                            let mut out = Vec::new();
                            out.push(b'/');
                            out.extend(m.tag.iter().flat_map(|&c| name_byte(c)));
                            match m.mcid {
                                Some(id) => out.extend_from_slice(format!(" <</MCID {id}>> BDC").as_bytes()),
                                None => out.extend_from_slice(b" BMC"),
                            }
                            self.rewrite_marks.push((m.op, out));
                        }
                    }
                }
            }
            "Tj" => {
                let s = op.operands.first()?.clone();
                let pieces = self.show(&[s])?;
                return Some(encode_tj(&pieces, ""));
            }
            "TJ" => {
                let Some(Operand::Array(items)) = op.operands.first() else { return None };
                let items = items.clone();
                let pieces = self.show(&items)?;
                return Some(encode_tj(&pieces, ""));
            }
            "'" => {
                self.move_line(0.0, -self.gs.leading);
                let s = op.operands.first()?.clone();
                let pieces = self.show(&[s])?;
                return Some(encode_tj(&pieces, "T* "));
            }
            "\"" => {
                // aw ac string "
                self.gs.word_spacing = n(0);
                self.gs.char_spacing = n(1);
                self.move_line(0.0, -self.gs.leading);
                let s = op.operands.last()?.clone();
                let pieces = self.show(&[s])?;
                let prefix = format!("{} Tw {} Tc T* ", fmt_num(n(0)), fmt_num(n(1)));
                return Some(encode_tj(&pieces, &prefix));
            }
            _ => {}
        }
        None
    }
}

/// Whether an inline picture is a stencil (/IM true): a shape to paint through.
fn is_stencil(raw: &[u8]) -> bool {
    // only the picture's settings, never its pixels
    let end = raw
        .windows(4)
        .position(|w| w[0].is_ascii_whitespace() && &w[1..3] == b"ID" && w[3].is_ascii_whitespace())
        .unwrap_or(raw.len());
    let head = String::from_utf8_lossy(&raw[..end]).replace('/', " /");
    let words: Vec<&str> = head.split_whitespace().collect();
    words.windows(2).any(|w| (w[0] == "/IM" || w[0] == "/ImageMask") && w[1] == "true")
}

/// The MCID in a BDC's property list, if it has one written inline.
fn find_mcid(raw: &[u8]) -> Option<i64> {
    let at = raw.windows(5).position(|w| w == b"/MCID")? + 5;
    let digits: String = raw[at..]
        .iter()
        .skip_while(|c| c.is_ascii_whitespace())
        .take_while(|c| c.is_ascii_digit())
        .map(|&c| c as char)
        .collect();
    digits.parse().ok()
}

/// Whether a BDC's property list holds a copy of its text.
fn has_text_copy(raw: &[u8]) -> bool {
    [&b"/ActualText"[..], b"/Alt", b"/E"].iter().any(|key| {
        raw.windows(key.len()).enumerate().any(|(i, w)| {
            w == *key && raw.get(i + key.len()).is_some_and(|c| c.is_ascii_whitespace() || *c == b'(' || *c == b'<')
        })
    })
}

/// One byte of a name, escaped if it needs to be.
fn name_byte(c: u8) -> Vec<u8> {
    if c.is_ascii_alphanumeric() || b"-_.".contains(&c) {
        vec![c]
    } else {
        format!("#{c:02X}").into_bytes()
    }
}

fn push_shift(pieces: &mut Vec<Piece>, amount: f64) {
    if let Some(Piece::Shift(prev)) = pieces.last_mut() {
        *prev += amount;
    } else {
        pieces.push(Piece::Shift(amount));
    }
}

pub fn fmt_matrix(m: &Matrix) -> String {
    m.iter().map(|v| fmt_num(*v)).collect::<Vec<_>>().join(" ")
}

fn fmt_num(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e9 {
        format!("{}", n as i64)
    } else {
        let s = format!("{:.4}", n);
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

fn encode_tj(pieces: &[Piece], prefix: &str) -> Vec<u8> {
    let mut out = String::from(prefix);
    out.push('[');
    for piece in pieces {
        match piece {
            Piece::Glyphs(bytes) => {
                out.push('<');
                for b in bytes {
                    out.push_str(&format!("{:02X}", b));
                }
                out.push('>');
            }
            Piece::Shift(amount) => {
                if amount.abs() > 1e-6 {
                    out.push(' ');
                    out.push_str(&fmt_num(*amount));
                    out.push(' ');
                }
            }
        }
    }
    out.push_str("] TJ");
    out.into_bytes()
}

/// Rewrites a decoded content stream, dropping glyphs inside `rects`.
/// `ctm` is the matrix the stream starts with (identity for page content).
pub fn redact_stream(
    data: &[u8],
    fonts: &HashMap<Vec<u8>, FontMetrics>,
    rects: &[Rect],
    ctm: Matrix,
) -> (Vec<u8>, StreamReport) {
    redact_stream_with(data, fonts, rects, ctm, &HashMap::new())
}

/// Like `redact_stream`, and also points the n-th `Do` at another resource
/// name, for drawings that got a cleaned copy of their own.
pub fn redact_stream_with(
    data: &[u8],
    fonts: &HashMap<Vec<u8>, FontMetrics>,
    rects: &[Rect],
    ctm: Matrix,
    renames: &HashMap<usize, Vec<u8>>,
) -> (Vec<u8>, StreamReport) {
    let images = HashSet::new();
    let mut used = Vec::new();
    let none = HashSet::new();
    let edits = StreamEdits { renames, image_names: &images, placements: &[], used: &mut used, dropped: &none, drop_inline: &[], page_level: false };
    redact_stream_edits(data, fonts, rects, ctm, edits)
}

/// One pass over a stream: takes text out of `rects`, points renamed `Do`
/// calls at their new resource, and draws placed pictures where they belong.
pub fn redact_stream_edits(
    data: &[u8],
    fonts: &HashMap<Vec<u8>, FontMetrics>,
    rects: &[Rect],
    ctm: Matrix,
    edits: StreamEdits,
) -> (Vec<u8>, StreamReport) {
    let ops = parse_ops(data);
    let mut redactor = Redactor::new(fonts, rects, ctm, edits);
    let mut replacements: Vec<Option<Vec<u8>>> = Vec::with_capacity(ops.len());
    for (i, op) in ops.iter().enumerate() {
        replacements.push(redactor.process(i, op, data));
    }
    // a section left open at the end still counts
    while !redactor.marked.is_empty() {
        redactor.process(ops.len(), &Op { operator: "EMC".into(), operands: Vec::new(), start: 0, end: 0 }, data);
    }
    for (i, bytes) in std::mem::take(&mut redactor.rewrite_marks) {
        replacements[i] = Some(bytes);
    }
    // how many `q`s the stream left open, so a layer drawn after it starts
    // from the state the page began with rather than inside a clip
    redactor.report.unclosed_saves = redactor.stack.len();

    let mut out = Vec::with_capacity(data.len());
    let mut cursor = 0;
    for (op, replacement) in ops.iter().zip(replacements) {
        if let Some(replacement) = replacement {
            out.extend_from_slice(&data[cursor..op.start]);
            out.extend_from_slice(&replacement);
            cursor = op.end;
        }
    }
    out.extend_from_slice(&data[cursor..]);
    (out, redactor.report)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monospace(name: &str) -> HashMap<Vec<u8>, FontMetrics> {
        let mut fonts = HashMap::new();
        fonts.insert(
            name.as_bytes().to_vec(),
            FontMetrics {
                code_bytes: 1,
                widths: HashMap::new(),
                default_width: 600.0,
                scale: 0.001,
                unsupported: None,
            },
        );
        fonts
    }

    #[test]
    fn removes_only_glyphs_inside_the_box() {
        let fonts = monospace("F1");
        // 10pt Courier-like font: every glyph is 6pt wide, starting at x=100
        let content = b"BT /F1 10 Tf 100 700 Td (ABCDEF) Tj ET";
        // cover C and D (x 112..124)
        let rect = Rect { x0: 112.0, y0: 695.0, x1: 124.0, y1: 712.0 };
        let (out, report) = redact_stream(content, &fonts, &[rect], IDENTITY);
        assert_eq!(report.removed_glyphs, 2);
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("[<4142> -1200 <4546>] TJ"), "{text}");
    }

    #[test]
    fn leaves_untouched_streams_byte_identical() {
        let fonts = monospace("F1");
        let content = b"q 1 0 0 1 0 0 cm BT /F1 10 Tf 100 700 Td (Hello) Tj ET Q";
        let rect = Rect { x0: 0.0, y0: 0.0, x1: 50.0, y1: 50.0 };
        let (out, report) = redact_stream(content, &fonts, &[rect], IDENTITY);
        assert_eq!(report.removed_glyphs, 0);
        assert_eq!(out, content);
    }

    /// Two 10pt Courier lines, 12pt apart: "Total due" at y 700 and
    /// "Second line" at y 688, both starting at x 100. Each glyph is 6pt
    /// wide, so glyph boxes run 100, 106, 112, ... and the ink reaches 2.2pt
    /// below the baseline and 7.5pt above it.
    const TWO_LINES: &[u8] = b"BT /F1 10 Tf 100 700 Td (Total due) Tj 0 -12 Td (Second line) Tj ET";

    #[test]
    fn a_box_over_the_top_of_a_line_takes_the_line_out() {
        let fonts = monospace("F1");
        // the upper third of the first line: 703 to 708, short of both ends
        let rect = Rect { x0: 99.0, y0: 703.0, x1: 160.0, y1: 708.0 };
        let (out, report) = redact_stream(TWO_LINES, &fonts, &[rect], IDENTITY);
        assert_eq!(report.removed_glyphs, 9, "the whole first line");
        let text = String::from_utf8(out).unwrap();
        assert!(!text.contains("Total"), "{text}");
        assert!(text.contains("(Second line) Tj"), "the second line stays: {text}");
    }

    #[test]
    fn a_box_over_the_bottom_of_a_line_takes_the_line_out() {
        let fonts = monospace("F1");
        // 696 to 699: only the descender end of the first line, and clear of
        // the second line's ink, which starts at 695.5
        let rect = Rect { x0: 99.0, y0: 696.0, x1: 160.0, y1: 699.0 };
        let (out, report) = redact_stream(TWO_LINES, &fonts, &[rect], IDENTITY);
        assert_eq!(report.removed_glyphs, 9, "the whole first line");
        assert!(String::from_utf8(out).unwrap().contains("(Second line) Tj"));
    }

    #[test]
    fn a_box_over_one_word_takes_only_that_word() {
        let fonts = monospace("F1");
        // "due" is the 7th to 9th glyph: x 136 to 154, clipped at the top
        let rect = Rect { x0: 136.0, y0: 703.0, x1: 154.0, y1: 708.0 };
        let (out, report) = redact_stream(TWO_LINES, &fonts, &[rect], IDENTITY);
        assert_eq!(report.removed_glyphs, 3);
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("<546F74616C20>"), "Total stays: {text}");
        assert!(!text.contains("647565"), "due is gone: {text}");
    }

    #[test]
    fn a_box_in_the_gap_between_two_lines_leaves_both_alone() {
        let fonts = monospace("F1");
        // 695.8 to 697.5 sits between the first line's descenders (697.8) and
        // the second line's ascenders (695.5): it covers no ink at all
        let rect = Rect { x0: 99.0, y0: 695.8, x1: 160.0, y1: 697.5 };
        let (out, report) = redact_stream(TWO_LINES, &fonts, &[rect], IDENTITY);
        assert_eq!(report.removed_glyphs, 0);
        assert_eq!(out, TWO_LINES);
    }

    #[test]
    fn a_box_stopping_on_a_glyph_edge_takes_nothing_from_it() {
        let fonts = monospace("F1");
        // ends exactly where the third glyph (x 112..118) begins
        let rect = Rect { x0: 99.0, y0: 700.0, x1: 112.0, y1: 707.0 };
        let (out, report) = redact_stream(b"BT /F1 10 Tf 100 700 Td (ABCD) Tj ET", &fonts, &[rect], IDENTITY);
        assert_eq!(report.removed_glyphs, 2, "A and B, not C");
        assert!(String::from_utf8(out).unwrap().contains("<4344>"), "C and D stay");
    }

    #[test]
    fn respects_the_ctm() {
        let fonts = monospace("F1");
        // text drawn at 0,0 but translated to 300,300
        let content = b"1 0 0 1 300 300 cm BT /F1 10 Tf (AB) Tj ET";
        let rect = Rect { x0: 299.0, y0: 299.0, x1: 305.0, y1: 310.0 };
        let (out, report) = redact_stream(content, &fonts, &[rect], IDENTITY);
        assert_eq!(report.removed_glyphs, 1);
        assert!(String::from_utf8(out).unwrap().contains("[ -600 <42>] TJ"));
    }
}
