// SPDX-License-Identifier: GPL-3.0-or-later
//! Printing: how pages go onto paper (the scale, how many pages to a sheet
//! and in which order, booklets, margins, the paper and which way up it
//! is), saving toner, and drawing whole sheets for the printer and the
//! preview. The same rules as 3.x's print-layout.ts and toner.ts, so a
//! printout looks the same from either.
//!
//! With the usual settings nothing is laid out: each page prints on its own
//! sheet, fitted to whatever paper the printer has.

use std::collections::BTreeSet;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::pdfium::{Bitmap, PdfDocument, PixelOrder, RenderRequest};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum Paper {
    /// A4, or Letter where Letter is the usual paper.
    #[default]
    #[serde(rename = "auto")]
    Auto,
    A4,
    Letter,
    Legal,
    A3,
    A5,
    Tabloid,
}

impl Paper {
    pub const ALL: [Paper; 6] = [Paper::A4, Paper::Letter, Paper::Legal, Paper::A3, Paper::A5, Paper::Tabloid];

    /// Portrait size in millimetres. Auto has none of its own.
    pub fn mm(self) -> Option<(f64, f64)> {
        Some(match self {
            Paper::Auto => return None,
            Paper::A4 => (210., 297.),
            Paper::Letter => (215.9, 279.4),
            Paper::Legal => (215.9, 355.6),
            Paper::A3 => (297., 420.),
            Paper::A5 => (148., 210.),
            Paper::Tabloid => (279.4, 431.8),
        })
    }

    pub fn name(self) -> &'static str {
        match self {
            Paper::Auto => "auto",
            Paper::A4 => "A4",
            Paper::Letter => "Letter",
            Paper::Legal => "Legal",
            Paper::A3 => "A3",
            Paper::A5 => "A5",
            Paper::Tabloid => "Tabloid",
        }
    }

    /// Letter-sized countries think in inches.
    pub fn uses_inches(self) -> bool {
        matches!(self, Paper::Letter | Paper::Legal | Paper::Tabloid)
    }
}

/// Where Letter is the usual paper, by a region code ("US", "IN"…).
pub fn local_paper(region: Option<&str>) -> Paper {
    const LETTER: [&str; 15] = ["US", "CA", "MX", "PH", "CL", "CO", "VE", "GT", "CR", "PR", "DO", "PA", "SV", "NI", "HN"];
    match region {
        Some(r) if LETTER.contains(&r.to_uppercase().as_str()) => Paper::Letter,
        _ => Paper::A4,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Orientation {
    #[default]
    Auto,
    Portrait,
    Landscape,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Order {
    /// Across, then down.
    #[default]
    Rows,
    /// Down, then across.
    Columns,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Scale {
    #[default]
    Fit,
    /// Shrink oversized pages, leave the rest at their own size.
    Shrink,
    Actual,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Margins {
    #[default]
    Default,
    None,
    Minimum,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Sides {
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
    pub left: f64,
}

impl Sides {
    fn even(mm: f64) -> Sides {
        Sides { top: mm, right: mm, bottom: mm, left: mm }
    }
}

/// How to print. The field names are 3.x's, so settings carry over.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PrintSettings {
    pub paper: Paper,
    pub orientation: Orientation,
    /// 1, 2, 4, 6, 9 or 16.
    pub per_sheet: u32,
    pub order: Order,
    /// A thin line around each page.
    pub border: bool,
    /// Pages ordered and two to a side, to print on both sides and fold.
    pub booklet: bool,
    pub scale: Scale,
    /// For a custom scale, 10 to 400.
    pub percent: f64,
    /// The pages the scale is for ("1-3, 7"); empty for all. Others fit.
    pub scale_only: String,
    pub margins: Margins,
    /// Custom margins, in millimetres.
    pub custom: Sides,
}

impl Default for PrintSettings {
    fn default() -> Self {
        PrintSettings {
            paper: Paper::Auto,
            orientation: Orientation::Auto,
            per_sheet: 1,
            order: Order::Rows,
            border: false,
            booklet: false,
            scale: Scale::Fit,
            percent: 100.,
            scale_only: String::new(),
            margins: Margins::Default,
            custom: Sides::even(10.),
        }
    }
}

pub const PER_SHEET: [u32; 6] = [1, 2, 4, 6, 9, 16];

impl PrintSettings {
    /// The usual settings: each page on its own sheet, fitted, as InkLeaf
    /// has always printed.
    pub fn is_plain(&self) -> bool {
        self.paper == Paper::Auto
            && self.orientation == Orientation::Auto
            && self.per_sheet == 1
            && !self.booklet
            && !self.border
            && self.scale == Scale::Fit
            && matches!(self.margins, Margins::Default | Margins::None)
    }
}

/// "1-3, 5" to page numbers (from zero), as 3.x reads them. "4-" runs to the
/// end, "-3" from the start, "5-2" backwards. Each part is a group.
pub fn parse_ranges(text: &str, count: usize) -> Result<Vec<Vec<usize>>, String> {
    let mut groups = Vec::new();
    for raw in text.split([',', ';']) {
        let part = raw.trim();
        if part.is_empty() {
            continue;
        }
        let bad = || format!("“{part}” isn’t a page or range.");
        let lower = part.to_lowercase();
        // a dash, an en dash or the word "to" joins the two ends
        let split = lower.find(['-', '–']).map(|i| (i, lower[i..].chars().next().unwrap().len_utf8())).or_else(|| lower.find("to").map(|i| (i, 2)));
        let number = |s: &str| -> Result<Option<usize>, String> {
            let s = s.trim();
            if s.is_empty() {
                Ok(None)
            } else {
                s.parse::<usize>().map(Some).map_err(|_| bad())
            }
        };
        let (start, end) = match split {
            Some((i, len)) => {
                let (a, b) = (number(&lower[..i])?, number(&lower[i + len..])?);
                if a.is_none() && b.is_none() {
                    return Err(bad());
                }
                (a.unwrap_or(1), b.unwrap_or(count))
            }
            None => {
                let n = number(&lower)?.ok_or_else(bad)?;
                (n, n)
            }
        };
        if start < 1 || end < 1 || start > count || end > count {
            return Err(if count == 1 { "This document has 1 page.".into() } else { format!("This document has {count} pages.") });
        }
        groups.push(if start <= end { (start - 1..end).collect() } else { (end - 1..start).rev().collect() });
    }
    if groups.is_empty() { Err("Enter at least one page.".into()) } else { Ok(groups) }
}

/// Columns and rows for so many pages on a sheet that's landscape or not.
pub fn grid_for(per_sheet: u32, landscape: bool) -> (usize, usize) {
    let (a, b) = match per_sheet {
        2 => (2, 1),
        4 => (2, 2),
        6 => (3, 2),
        9 => (3, 3),
        16 => (4, 4),
        _ => (1, 1),
    };
    if landscape { (a, b) } else { (b, a) }
}

/// The order pages go on the sides of a booklet: each sheet has a front and
/// a back, two pages on each, so that folded in the middle they read in
/// order. Blank places (None) fill it out to a multiple of four.
pub fn booklet_sides(pages: &[usize]) -> Vec<Vec<Option<usize>>> {
    let mut padded: Vec<Option<usize>> = pages.iter().copied().map(Some).collect();
    while !padded.len().is_multiple_of(4) {
        padded.push(None);
    }
    let n = padded.len();
    let mut sides = Vec::new();
    let mut k = 0;
    while k < n / 2 {
        sides.push(vec![padded[n - 1 - k], padded[k]]);
        sides.push(vec![padded[k + 1], padded[n - 2 - k]]);
        k += 2;
    }
    sides
}

#[derive(Debug, Clone, PartialEq)]
pub struct SheetPlan {
    /// The paper as it's printed, in millimetres (already turned for landscape).
    pub paper_w: f64,
    pub paper_h: f64,
    pub paper: Paper,
    pub landscape: bool,
    pub cols: usize,
    pub rows: usize,
    /// Each sheet (side), its places in grid order: a page, or None for an empty place.
    pub sheets: Vec<Vec<Option<usize>>>,
    /// Margins round the sheet, and the gap between pages, in millimetres.
    pub margin: Sides,
    pub gap: f64,
}

/// Lays the chosen pages out on sheets. `sizes` is each page's size as
/// shown, in points, to tell portrait from landscape. `usual` is the paper
/// Auto means here.
pub fn plan_sheets(pages: &[usize], s: &PrintSettings, sizes: &[(f64, f64)], usual: Paper) -> SheetPlan {
    let paper = if s.paper == Paper::Auto { usual } else { s.paper };
    let per_sheet = if s.booklet { 2 } else { s.per_sheet.max(1) as usize };
    // which way up: as most of the pages are, turned for two or six side by side
    let landscape = match s.orientation {
        Orientation::Portrait => false,
        Orientation::Landscape => true,
        Orientation::Auto => {
            let wide = pages.iter().filter(|&&i| sizes.get(i).is_some_and(|(w, h)| w > h)).count();
            let pages_landscape = wide * 2 > pages.len();
            if per_sheet == 2 || per_sheet == 6 { !pages_landscape } else { pages_landscape }
        }
    };
    let (pw, ph) = paper.mm().unwrap_or((210., 297.));
    let (paper_w, paper_h) = if landscape { (ph, pw) } else { (pw, ph) };
    let (cols, rows) = grid_for(per_sheet as u32, landscape);

    let sheets = if s.booklet {
        booklet_sides(pages)
    } else {
        pages
            .chunks(per_sheet)
            .map(|chunk| {
                let mut group: Vec<Option<usize>> = chunk.iter().copied().map(Some).collect();
                group.resize(per_sheet, None);
                if s.order == Order::Columns && per_sheet > 1 {
                    // the group fills down each column first
                    let mut by_column = vec![None; per_sheet];
                    for (k, p) in group.into_iter().enumerate() {
                        by_column[(k % rows) * cols + k / rows] = p;
                    }
                    by_column
                } else {
                    group
                }
            })
            .collect()
    };

    let several = per_sheet > 1;
    let margin = match s.margins {
        Margins::Custom => s.custom,
        Margins::None => Sides::even(0.),
        Margins::Minimum => Sides::even(4.2),
        Margins::Default => Sides::even(if several { 6.35 } else { 0. }),
    };
    SheetPlan { paper_w, paper_h, paper, landscape, cols, rows, sheets, margin, gap: if several && !s.booklet { 3. } else { 0. } }
}

/// The pages (from zero) a custom scale is for, or None for all of them.
pub fn scaled_pages(s: &PrintSettings, count: usize) -> Option<BTreeSet<usize>> {
    if s.scale_only.trim().is_empty() {
        return None;
    }
    parse_ranges(&s.scale_only, count).ok().map(|groups| groups.into_iter().flatten().collect())
}

/// How much to scale a page that's `w` × `h` into a place `cw` × `ch` (same units).
pub fn scale_for(s: &PrintSettings, page: usize, only: Option<&BTreeSet<usize>>, w: f64, h: f64, cw: f64, ch: f64) -> f64 {
    let fit = (cw / w).min(ch / h);
    let mode = if only.is_some_and(|o| !o.contains(&page)) { Scale::Fit } else { s.scale };
    match mode {
        Scale::Shrink => fit.min(1.),
        Scale::Actual => 1.,
        Scale::Custom => (s.percent / 100.).clamp(0.1, 4.),
        Scale::Fit => fit,
    }
}

/// Which pages a sheet shows, for its caption: "3", "1–4", "8, 1".
pub fn sheet_caption(sheet: &[Option<usize>]) -> String {
    let pages: Vec<usize> = sheet.iter().flatten().map(|p| p + 1).collect();
    if pages.is_empty() {
        return "–".into();
    }
    let in_a_row = pages.windows(2).all(|w| w[1] == w[0] + 1);
    if in_a_row && pages.len() > 1 {
        format!("{}–{}", pages[0], pages[pages.len() - 1])
    } else {
        pages.iter().map(usize::to_string).collect::<Vec<_>>().join(", ")
    }
}

// --- saving toner ------------------------------------------------------------------------------

/// Coloured bands, shaded boxes and tinted backgrounds use far more toner
/// than the words on them. Either way it's only the printout: the PDF isn't
/// changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Toner {
    #[default]
    Off,
    /// "Lighter colours": anything that isn't dark prints much lighter; dark
    /// text and lines stay as they are. Colours are kept, just paler.
    Light,
    /// "Text and lines only": black and white. Dark text and lines are kept
    /// (a touch darker), everything lighter becomes paper white.
    Text,
}

/// Below this brightness (0-255) a pixel counts as text or a line.
const DARK: f64 = 80.;
/// Above this it's background: printed at LIGHT_SHARE of its toner.
const PALE: f64 = 150.;
const LIGHT_SHARE: f64 = 0.2;

/// Changes 32-bit pixels in place for the mode.
pub fn save_toner(pixels: &mut [u8], order: PixelOrder, mode: Toner) {
    if mode == Toner::Off {
        return;
    }
    let (ri, bi) = match order {
        PixelOrder::Rgba => (0, 2),
        PixelOrder::Bgra => (2, 0),
    };
    for px in pixels.as_chunks_mut::<4>().0 {
        let (r, g, b) = (px[ri] as f64, px[1] as f64, px[bi] as f64);
        let luma = 0.299 * r + 0.587 * g + 0.114 * b;
        match mode {
            Toner::Light => {
                if luma <= DARK {
                    continue;
                }
                // how much of its toner a pixel keeps: all of it when dark, a fifth
                // when pale, in between for the edges of letters
                let keep = if luma >= PALE { LIGHT_SHARE } else { 1. - ((luma - DARK) / (PALE - DARK)) * (1. - LIGHT_SHARE) };
                px[ri] = (255. - (255. - r) * keep).round() as u8;
                px[1] = (255. - (255. - g) * keep).round() as u8;
                px[bi] = (255. - (255. - b) * keep).round() as u8;
            }
            Toner::Text => {
                // dark stays dark (a little darker), the edges of letters fade
                // smoothly into white, and anything pale goes
                let v = if luma <= 60. {
                    luma * 0.6
                } else if luma >= 150. {
                    255.
                } else {
                    36. + ((luma - 60.) / 90.) * 219.
                };
                let v = v.round() as u8;
                px[ri] = v;
                px[1] = v;
                px[bi] = v;
            }
            Toner::Off => {}
        }
    }
}

// --- drawing sheets ----------------------------------------------------------------------------

/// A page's size as shown, in points: its visible box, turned.
pub fn page_size(pdf: &PdfDocument, page: usize) -> Result<(f64, f64), String> {
    let g = pdf.geometry(page)?;
    Ok(if g.rotate.rem_euclid(180) != 0 { (g.view.h, g.view.w) } else { (g.view.w, g.view.h) })
}

/// Where a page goes on a sheet, in pixels of the sheet: the picture's box,
/// and the place (cell) it's cut to.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Placed {
    pub page: usize,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub cell: (f64, f64, f64, f64),
}

/// The pages of one sheet and where each goes, at `dpi`.
pub fn place_pages(plan: &SheetPlan, sheet: &[Option<usize>], s: &PrintSettings, only: Option<&BTreeSet<usize>>, dpi: f64, sizes: &[(f64, f64)]) -> Vec<Placed> {
    let mm = |v: f64| v / 25.4 * dpi;
    let (sheet_w, sheet_h) = (mm(plan.paper_w).round(), mm(plan.paper_h).round());
    let m = plan.margin;
    let (area_x, area_y) = (mm(m.left), mm(m.top));
    let area_w = (sheet_w - mm(m.left) - mm(m.right)).max(1.);
    let area_h = (sheet_h - mm(m.top) - mm(m.bottom)).max(1.);
    let gap = mm(plan.gap);
    let cell_w = (area_w - gap * (plan.cols as f64 - 1.)) / plan.cols as f64;
    let cell_h = (area_h - gap * (plan.rows as f64 - 1.)) / plan.rows as f64;
    let mut out = Vec::new();
    for (k, page) in sheet.iter().enumerate() {
        let Some(page) = *page else { continue };
        let Some(&(pw, ph)) = sizes.get(page) else { continue };
        let (col, row) = ((k % plan.cols) as f64, (k / plan.cols) as f64);
        let (cx, cy) = (area_x + col * (cell_w + gap), area_y + row * (cell_h + gap));
        // the page's own size on paper, in pixels of this sheet
        let (nat_w, nat_h) = (pw / 72. * dpi, ph / 72. * dpi);
        let k2 = scale_for(s, page, only, nat_w, nat_h, cell_w, cell_h);
        let (w, h) = (nat_w * k2, nat_h * k2);
        // in a booklet the two pages meet at the fold; otherwise centred in their place
        let x = if plan.cols == 2 && s.booklet {
            if col == 0. { cx + cell_w - w } else { cx }
        } else {
            cx + (cell_w - w) / 2.
        };
        let y = cy + (cell_h - h) / 2.;
        out.push(Placed { page, x, y, w, h, cell: (cx, cy, cx + cell_w, cy + cell_h) });
    }
    out
}

/// Draws one sheet of `plan` at `dpi`, each page drawn straight at the
/// size it takes on the sheet (so nothing is stretched), toner saved.
#[allow(clippy::too_many_arguments)] // each is a separate choice the apps make
pub fn draw_sheet(
    pdf: &PdfDocument,
    plan: &SheetPlan,
    sheet: &[Option<usize>],
    s: &PrintSettings,
    sizes: &[(f64, f64)],
    dpi: f64,
    toner: Toner,
    order: PixelOrder,
    cancel: Option<Arc<AtomicBool>>,
) -> Result<Option<Bitmap>, String> {
    let mm = |v: f64| v / 25.4 * dpi;
    let (width, height) = (mm(plan.paper_w).round().max(1.) as u32, mm(plan.paper_h).round().max(1.) as u32);
    let mut out = Bitmap { width, height, pixels: vec![255; width as usize * height as usize * 4] };
    let only = scaled_pages(s, sizes.len());
    for p in place_pages(plan, sheet, s, only.as_ref(), dpi, sizes) {
        let (pw, _) = sizes[p.page];
        // a custom scale can make a page bigger than the paper: draw only what shows
        let (x0, y0) = (p.x.max(p.cell.0).max(0.), p.y.max(p.cell.1).max(0.));
        let (x1, y1) = ((p.x + p.w).min(p.cell.2).min(width as f64), (p.y + p.h).min(p.cell.3).min(height as f64));
        if x1 <= x0 || y1 <= y0 {
            continue;
        }
        let tile = ((x0 - p.x).floor() as i32, (y0 - p.y).floor() as i32, (x1 - x0).ceil() as i32, (y1 - y0).ceil() as i32);
        let request = RenderRequest { tile: Some(tile), order, for_printing: true, cancel: cancel.clone(), ..RenderRequest::page(p.page, p.w / pw) };
        let Some(mut picture) = pdf.render(request)? else { return Ok(None) };
        save_toner(&mut picture.pixels, order, toner);
        blit(&mut out, &picture, x0.floor() as i64, y0.floor() as i64);
        if s.border {
            let thick = mm(0.25).max(1.).round() as i64;
            frame(&mut out, x0.floor() as i64, y0.floor() as i64, (x1 - x0).round() as i64, (y1 - y0).round() as i64, thick);
        }
    }
    Ok(Some(out))
}

/// Copies `from` onto `to` with its top left at (x, y), clipped.
fn blit(to: &mut Bitmap, from: &Bitmap, x: i64, y: i64) {
    for row in 0..from.height as i64 {
        let ty = y + row;
        if ty < 0 || ty >= to.height as i64 {
            continue;
        }
        let start = x.max(0);
        let end = (x + from.width as i64).min(to.width as i64);
        if end <= start {
            continue;
        }
        let src = (row as usize * from.width as usize + (start - x) as usize) * 4;
        let dst = (ty as usize * to.width as usize + start as usize) * 4;
        let len = (end - start) as usize * 4;
        to.pixels[dst..dst + len].copy_from_slice(&from.pixels[src..src + len]);
    }
}

/// A grey line around a box, `thick` pixels, inside it.
fn frame(to: &mut Bitmap, x: i64, y: i64, w: i64, h: i64, thick: i64) {
    // grey is the same either way round
    let grey = [0x4a, 0x4a, 0x4a, 0xff];
    let mut fill = |x0: i64, y0: i64, x1: i64, y1: i64| {
        for yy in y0.max(0)..y1.min(to.height as i64) {
            for xx in x0.max(0)..x1.min(to.width as i64) {
                let i = (yy as usize * to.width as usize + xx as usize) * 4;
                to.pixels[i..i + 4].copy_from_slice(&grey);
            }
        }
    };
    fill(x, y, x + w, y + thick);
    fill(x, y + h - thick, x + w, y + h);
    fill(x, y, x + thick, y + h);
    fill(x + w - thick, y, x + w, y + h);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_read_like_3x() {
        assert_eq!(parse_ranges("1-3, 5", 9).unwrap(), vec![vec![0, 1, 2], vec![4]]);
        assert_eq!(parse_ranges("7-", 9).unwrap(), vec![vec![6, 7, 8]]);
        assert_eq!(parse_ranges("-2", 9).unwrap(), vec![vec![0, 1]]);
        assert_eq!(parse_ranges("3–1", 9).unwrap(), vec![vec![2, 1, 0]]);
        assert_eq!(parse_ranges("2 to 4", 9).unwrap(), vec![vec![1, 2, 3]]);
        assert!(parse_ranges("12", 9).unwrap_err().contains("9 pages"));
        assert!(parse_ranges("x", 9).unwrap_err().contains("isn’t a page"));
        assert!(parse_ranges(" , ", 9).is_err());
    }

    #[test]
    fn booklets_fold_in_order() {
        // 5 pages fill out to 8: two sheets, front and back
        let sides = booklet_sides(&[0, 1, 2, 3, 4]);
        assert_eq!(sides, vec![vec![None, Some(0)], vec![Some(1), None], vec![None, Some(2)], vec![Some(3), Some(4)]]);
    }

    #[test]
    fn plans_follow_3x() {
        let sizes = vec![(595., 842.); 5];
        let s = PrintSettings { per_sheet: 4, order: Order::Columns, ..Default::default() };
        let plan = plan_sheets(&[0, 1, 2, 3, 4], &s, &sizes, Paper::A4);
        assert!(!plan.landscape);
        assert_eq!((plan.cols, plan.rows), (2, 2));
        assert_eq!(plan.sheets[0], vec![Some(0), Some(2), Some(1), Some(3)]);
        assert_eq!(plan.sheets[1], vec![Some(4), None, None, None]);
        assert_eq!(plan.margin.top, 6.35);
        assert_eq!(plan.gap, 3.);
        // two portrait pages side by side turn the paper
        let two = plan_sheets(&[0, 1], &PrintSettings { per_sheet: 2, ..Default::default() }, &sizes, Paper::Letter);
        assert!(two.landscape);
        assert_eq!((two.paper_w, two.paper_h), (279.4, 215.9));
        assert!(PrintSettings::default().is_plain());
        assert_eq!(sheet_caption(&[Some(7), Some(0)]), "8, 1");
        assert_eq!(sheet_caption(&[Some(0), Some(1), None]), "1–2");
    }

    #[test]
    fn toner_keeps_text_and_lightens_the_rest() {
        // BGRA: black text, a mid blue band, white paper
        let mut px = vec![0, 0, 0, 255, 200, 120, 40, 255, 255, 255, 255, 255];
        let mut light = px.clone();
        save_toner(&mut light, PixelOrder::Bgra, Toner::Light);
        assert_eq!(&light[0..4], &[0, 0, 0, 255]);
        assert!((4..7).all(|i| light[i] > [200, 120, 40][i - 4]), "the band is paler: {:?}", &light[4..8]);
        save_toner(&mut px, PixelOrder::Bgra, Toner::Text);
        assert_eq!(&px[0..3], &[0, 0, 0]);
        assert_eq!(px[4], px[5]);
        assert_eq!(&px[8..11], &[255, 255, 255]);
    }

    #[test]
    fn settings_read_3x_json() {
        let s: PrintSettings = serde_json::from_str(r#"{"paper":"A4","perSheet":4,"scale":"custom","percent":80,"margins":"custom","custom":{"top":5,"right":5,"bottom":5,"left":5}}"#).unwrap();
        assert_eq!(s.paper, Paper::A4);
        assert_eq!(s.per_sheet, 4);
        assert_eq!(s.scale, Scale::Custom);
        assert_eq!(s.custom.top, 5.);
        assert!(!s.is_plain());
    }
}
