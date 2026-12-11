// The pages of one document, one under another: layout, zoom, scrolling,
// and drawing them in the background, nearest the middle of the screen
// first. The view paints everything itself (pages, shadows, the scroll
// bar), so later the marks people add can be drawn on top the same way.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;

use gpui::{
    canvas, div, fill, point, prelude::*, px, size, App, BoxShadow, Bounds, Context, Corners, Entity, EventEmitter,
    Hsla, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, Point, RenderImage, ScrollDelta, ScrollEvent, Window,
};
use image::{Frame, ImageBuffer};
use inkleaf_engine::editor::{DrawOptions, Match};
use smallvec::SmallVec;

use crate::document::Document;
use crate::theme::colors;

// room around and between the pages, in screen pixels
const PAD_TOP: f32 = 28.;
const PAD_SIDE: f32 = 32.;
const PAD_BOTTOM: f32 = 72.;
const GAP: f32 = 20.;

const ZOOM_STEPS: &[f64] = &[0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1., 1.1, 1.25, 1.5, 1.75, 2., 2.5, 3., 4., 5.];
pub const MIN_ZOOM: f64 = 0.1;
pub const MAX_ZOOM: f64 = 8.;

/// A page is drawn whole up to this many pixels. Past it (zoomed far in, or
/// a huge page) it's drawn in tiles, only the ones on screen, over a smaller
/// whole picture that fills in until they come.
const WHOLE_MOST: f64 = 8_000_000.;
const PREVIEW_MOST: f64 = 2_000_000.;
const TILE: u32 = 512;
/// Pages this far either side of the screen keep their pictures.
const KEEP_AROUND: usize = 6;

const SCROLLBAR: f32 = 10.;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fit {
    None,
    Width,
    Page,
}

/// A place in the text: a page, and a caret position on it (between characters).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Spot {
    page: usize,
    caret: usize,
}

/// A page's picture and the scale (pixels per point) it was drawn at.
struct Picture {
    scale: f64,
    image: Arc<RenderImage>,
}

pub enum PageViewEvent {
    /// The page in view, the zoom or the fit changed.
    Moved,
}

pub struct PageView {
    pub doc: Rc<Document>,
    /// screen pixels per point
    pub zoom: f64,
    pub fit: Fit,
    /// how far the content is scrolled, in screen pixels
    scroll: Point<f32>,
    /// where the view sits in the window, as last laid out
    bounds: Bounds<Pixels>,
    pictures: HashMap<String, Picture>,
    /// (page id, scale key, column, row) to a tile's picture
    tiles: HashMap<(String, u64, u32, u32), Arc<RenderImage>>,
    drawing: HashSet<String>,
    /// pictures no longer needed, to free on the next paint
    unused: Vec<Arc<RenderImage>>,
    pub current_page: usize,
    // dragging
    panning: Option<(Point<Pixels>, Point<f32>)>,
    dragging_thumb: Option<(f32, f32)>,
    pub hand_tool: bool,
    // find
    matches: Vec<Match>,
    current_match: Option<usize>,
    // the PDF's own text, picked with the pointer
    anchor: Option<Spot>,
    focus: Option<Spot>,
    selecting: bool,
    selection_cache: HashMap<usize, Vec<[[f64; 2]; 4]>>,
    over_text: bool,
}

impl EventEmitter<PageViewEvent> for PageView {}

/// Where everything goes this frame.
struct Layout {
    pages: Vec<(usize, Bounds<Pixels>)>,
    content: gpui::Size<f32>,
}

impl PageView {
    pub fn new(doc: Rc<Document>) -> PageView {
        PageView {
            doc,
            zoom: 1.,
            fit: Fit::Width,
            scroll: point(0., 0.),
            bounds: Bounds::default(),
            pictures: HashMap::new(),
            tiles: HashMap::new(),
            drawing: HashSet::new(),
            unused: Vec::new(),
            current_page: 0,
            panning: None,
            dragging_thumb: None,
            hand_tool: false,
            matches: Vec::new(),
            current_match: None,
            anchor: None,
            focus: None,
            selecting: false,
            selection_cache: HashMap::new(),
            over_text: false,
        }
    }

    pub fn page_count(&self) -> usize {
        self.doc.pages.len()
    }

    // --- layout ---------------------------------------------------------------------------

    fn widest(&self) -> f64 {
        self.doc.pages.iter().map(|p| p.width).fold(1., f64::max)
    }

    /// The zoom a fit asks for, in a view this size.
    fn fit_zoom(&self, fit: Fit) -> f64 {
        let room_w = f32::from(self.bounds.size.width) - 2. * PAD_SIDE - SCROLLBAR;
        let room_h = f32::from(self.bounds.size.height) - PAD_TOP - GAP;
        let by_width = room_w as f64 / self.widest();
        let zoom = match fit {
            Fit::Width | Fit::None => by_width,
            Fit::Page => {
                let page = self.doc.pages.get(self.current_page);
                let tallest = page.map(|p| p.height).unwrap_or(1.).max(1.);
                let widest = page.map(|p| p.width).unwrap_or(1.).max(1.);
                (room_h as f64 / tallest).min(room_w as f64 / widest)
            }
        };
        zoom.clamp(MIN_ZOOM, MAX_ZOOM)
    }

    /// Each page's place in the content (before scrolling), and the
    /// content's size.
    fn content_layout(&self) -> (Vec<Bounds<f32>>, gpui::Size<f32>) {
        let view_w = f32::from(self.bounds.size.width);
        let widest = (self.widest() * self.zoom) as f32;
        let width = (widest + 2. * PAD_SIDE).max(view_w);
        let mut y = PAD_TOP;
        let mut rects = Vec::with_capacity(self.doc.pages.len());
        for page in &self.doc.pages {
            let w = (page.width * self.zoom) as f32;
            let h = (page.height * self.zoom) as f32;
            rects.push(Bounds::new(point(((width - w) / 2.).round(), y.round()), size(w, h)));
            y += h + GAP;
        }
        let height = if rects.is_empty() { PAD_TOP } else { y - GAP } + PAD_BOTTOM;
        (rects, size(width, height))
    }

    fn max_scroll(&self, content: gpui::Size<f32>) -> Point<f32> {
        let view = self.bounds.size;
        let over_x = content.width - f32::from(view.width);
        // a pixel or two over is rounding, not a reason to scroll sideways
        point(if over_x > 2. { over_x } else { 0. }, (content.height - f32::from(view.height)).max(0.))
    }

    fn clamp_scroll(&mut self) {
        let (_, content) = self.content_layout();
        let most = self.max_scroll(content);
        self.scroll.x = self.scroll.x.clamp(0., most.x);
        self.scroll.y = self.scroll.y.clamp(0., most.y);
    }

    fn layout(&self) -> Layout {
        let (rects, content) = self.content_layout();
        let origin = self.bounds.origin;
        let pages = rects
            .into_iter()
            .enumerate()
            .map(|(i, r)| {
                let at = point(origin.x + px(r.origin.x - self.scroll.x), origin.y + px(r.origin.y - self.scroll.y));
                (i, Bounds::new(at, size(px(r.size.width), px(r.size.height))))
            })
            .collect();
        Layout { pages, content }
    }

    /// The page a third of the way down the view: the one being read.
    fn page_in_view(&self) -> usize {
        let (rects, content) = self.content_layout();
        // scrolled to the very end: the last page, even if it's short
        let most = self.max_scroll(content).y;
        if most > 0. && self.scroll.y >= most - 1. {
            return rects.len().saturating_sub(1);
        }
        let line = self.scroll.y + f32::from(self.bounds.size.height) / 3.;
        rects
            .iter()
            .enumerate()
            .min_by(|(_, a), (_, b)| {
                let da = if line >= a.origin.y && line <= a.origin.y + a.size.height { 0. } else { (a.center().y - line).abs() };
                let db = if line >= b.origin.y && line <= b.origin.y + b.size.height { 0. } else { (b.center().y - line).abs() };
                da.total_cmp(&db)
            })
            .map(|(i, _)| i)
            .unwrap_or(0)
    }

    fn moved(&mut self, cx: &mut Context<Self>) {
        self.current_page = self.page_in_view();
        cx.emit(PageViewEvent::Moved);
        cx.notify();
    }

    // --- zoom and scrolling -----------------------------------------------------------------

    /// Zooms keeping the point `at` (in the window) still; the middle of the
    /// view if none.
    pub fn zoom_to(&mut self, zoom: f64, at: Option<Point<Pixels>>, fit: Fit, cx: &mut Context<Self>) {
        let zoom = zoom.clamp(MIN_ZOOM, MAX_ZOOM);
        self.fit = fit;
        let at = at.unwrap_or_else(|| self.bounds.center());
        let local = point(f32::from(at.x - self.bounds.origin.x), f32::from(at.y - self.bounds.origin.y));
        let ratio = (zoom / self.zoom) as f32;
        // what's under the point stays under it
        let before = point(self.scroll.x + local.x, self.scroll.y + local.y);
        self.zoom = zoom;
        self.scroll = point(before.x * ratio - local.x, before.y * ratio - local.y);
        self.clamp_scroll();
        self.moved(cx);
    }

    pub fn zoom_step(&mut self, larger: bool, cx: &mut Context<Self>) {
        let next = if larger {
            ZOOM_STEPS.iter().copied().find(|z| *z > self.zoom + 0.001).unwrap_or(MAX_ZOOM)
        } else {
            ZOOM_STEPS.iter().rev().copied().find(|z| *z < self.zoom - 0.001).unwrap_or(MIN_ZOOM)
        };
        self.zoom_to(next, None, Fit::None, cx);
    }

    pub fn set_fit(&mut self, fit: Fit, cx: &mut Context<Self>) {
        let page = self.current_page;
        self.fit = fit;
        self.zoom = self.fit_zoom(fit);
        self.clamp_scroll();
        if fit == Fit::Page {
            self.go_to_page(page, cx);
        }
        self.moved(cx);
    }

    pub fn scroll_by(&mut self, dx: f32, dy: f32, cx: &mut Context<Self>) {
        self.scroll = point(self.scroll.x + dx, self.scroll.y + dy);
        self.clamp_scroll();
        self.moved(cx);
    }

    pub fn go_to_page(&mut self, index: usize, cx: &mut Context<Self>) {
        let (rects, _) = self.content_layout();
        let Some(r) = rects.get(index) else { return };
        self.scroll.y = r.origin.y - PAD_TOP / 2.;
        self.clamp_scroll();
        self.moved(cx);
        self.current_page = index;
    }

    pub fn page_step(&mut self, forward: bool, cx: &mut Context<Self>) {
        let last = self.page_count().saturating_sub(1);
        let to = if forward { (self.current_page + 1).min(last) } else { self.current_page.saturating_sub(1) };
        self.go_to_page(to, cx);
    }

    pub fn go_home(&mut self, end: bool, cx: &mut Context<Self>) {
        let (_, content) = self.content_layout();
        self.scroll.y = if end { self.max_scroll(content).y } else { 0. };
        self.moved(cx);
    }

    // --- the PDF's own text ---------------------------------------------------------------------

    /// The page under a point of the window; the nearest one if `nearest`.
    fn page_at(&self, at: Point<Pixels>, nearest: bool) -> Option<usize> {
        let layout = self.layout();
        if let Some((i, _)) = layout.pages.iter().find(|(_, b)| b.contains(&at)) {
            return Some(*i);
        }
        if !nearest {
            return None;
        }
        layout
            .pages
            .iter()
            .min_by(|(_, a), (_, b)| {
                let da = f32::from((a.center().y - at.y).abs());
                let db = f32::from((b.center().y - at.y).abs());
                da.total_cmp(&db)
            })
            .map(|(i, _)| *i)
    }

    /// A point of the window in page `index`'s user space.
    fn to_user(&self, index: usize, at: Point<Pixels>) -> (f64, f64) {
        let (rects, _) = self.content_layout();
        let r = rects[index];
        let sx = (f32::from(at.x - self.bounds.left()) + self.scroll.x - r.origin.x) as f64 / self.zoom;
        let sy = (f32::from(at.y - self.bounds.top()) + self.scroll.y - r.origin.y) as f64 / self.zoom;
        self.doc.pages[index].to_user(sx, sy)
    }

    fn text_length(&self, index: usize) -> usize {
        let id = &self.doc.pages[index].id;
        self.doc.editor.lock().ok().and_then(|mut e| e.text(id).ok()).map(|t| t.chars.len()).unwrap_or(0)
    }

    fn spot_at(&self, at: Point<Pixels>, nearest: bool) -> Option<Spot> {
        let page = self.page_at(at, nearest)?;
        let (x, y) = self.to_user(page, at);
        let id = &self.doc.pages[page].id;
        let caret = self.doc.editor.lock().ok()?.caret_at(id, x, y).ok().flatten();
        if let Some(caret) = caret {
            return Some(Spot { page, caret });
        }
        if !nearest {
            return None;
        }
        // dragged off the text: above a page counts as its start, below as its end
        let (_, b) = self.layout().pages.into_iter().find(|(i, _)| *i == page)?;
        if at.y < b.top() {
            return Some(Spot { page, caret: 0 });
        }
        if at.y > b.bottom() {
            return Some(Spot { page, caret: self.text_length(page) });
        }
        None
    }

    fn set_selection(&mut self, from: Option<Spot>, to: Option<Spot>, cx: &mut Context<Self>) {
        self.anchor = from;
        self.focus = to;
        self.selection_cache.clear();
        cx.emit(PageViewEvent::Moved);
        cx.notify();
    }

    pub fn has_selection(&self) -> bool {
        matches!((self.anchor, self.focus), (Some(a), Some(b)) if a != b)
    }

    pub fn clear_selection(&mut self, cx: &mut Context<Self>) {
        if self.anchor.is_some() || self.focus.is_some() {
            self.set_selection(None, None, cx);
        }
    }

    /// Picks all the text in the document.
    pub fn select_all(&mut self, cx: &mut Context<Self>) {
        let Some(last) = self.page_count().checked_sub(1) else { return };
        let end = self.text_length(last);
        self.set_selection(Some(Spot { page: 0, caret: 0 }), Some(Spot { page: last, caret: end }), cx);
    }

    /// The picked text, pages joined by a line break.
    pub fn selected_text(&self) -> String {
        let (Some(a), Some(b)) = (self.anchor, self.focus) else { return String::new() };
        let (a, b) = (a.min(b), a.max(b));
        let mut parts = Vec::new();
        for page in a.page..=b.page {
            let from = if page == a.page { a.caret } else { 0 };
            let to = if page == b.page { b.caret } else { self.text_length(page) };
            if to > from
                && let Ok(text) = self.doc.editor.lock().map_err(|_| ()).and_then(|mut e| e.selected_text(&self.doc.pages[page].id, from, to).map_err(|_| ()))
            {
                parts.push(text);
            }
        }
        parts.join("\n")
    }

    /// The outlines of the picked text on page `index`, in user space.
    fn selection_on(&mut self, index: usize) -> Vec<[[f64; 2]; 4]> {
        let (Some(a), Some(b)) = (self.anchor, self.focus) else { return Vec::new() };
        let (a, b) = (a.min(b), a.max(b));
        if index < a.page || index > b.page || a == b {
            return Vec::new();
        }
        if let Some(quads) = self.selection_cache.get(&index) {
            return quads.clone();
        }
        let from = if index == a.page { a.caret } else { 0 };
        let to = if index == b.page { b.caret } else { self.text_length(index) };
        let id = self.doc.pages[index].id.clone();
        let quads = if to > from {
            self.doc.editor.lock().ok().and_then(|mut e| e.selection_quads(&id, from, to).ok()).unwrap_or_default()
        } else {
            Vec::new()
        };
        self.selection_cache.insert(index, quads.clone());
        quads
    }

    /// Outlines in user space to boxes on screen, on page `index`.
    fn quads_on_screen(&self, index: usize, page_bounds: Bounds<Pixels>, quads: &[[[f64; 2]; 4]]) -> Vec<Bounds<Pixels>> {
        let page = &self.doc.pages[index];
        let z = self.zoom;
        quads
            .iter()
            .map(|quad| {
                let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
                for c in quad {
                    let (x, y) = page.to_shown(c[0], c[1]);
                    x0 = x0.min(x);
                    y0 = y0.min(y);
                    x1 = x1.max(x);
                    y1 = y1.max(y);
                }
                Bounds::from_corners(
                    point(page_bounds.left() + px((x0 * z) as f32), page_bounds.top() + px((y0 * z) as f32)),
                    point(page_bounds.left() + px((x1 * z) as f32), page_bounds.top() + px((y1 * z) as f32)),
                )
            })
            .collect()
    }

    // --- find --------------------------------------------------------------------------------

    pub fn set_matches(&mut self, found: Vec<Match>, cx: &mut Context<Self>) {
        self.matches = found;
        self.current_match = None;
        cx.notify();
    }

    /// Shows match `index` as the current one and scrolls to it, unless
    /// it's well in sight already.
    pub fn reveal_match(&mut self, index: usize, cx: &mut Context<Self>) {
        self.current_match = Some(index);
        let Some(m) = self.matches.get(index) else { return };
        let Some(page_index) = self.doc.pages.iter().position(|p| p.id == m.page_id) else { return };
        let Some(corner) = m.quads.first().map(|q| q[0]) else { return };
        let (rects, _) = self.content_layout();
        let page = &self.doc.pages[page_index];
        let (sx, sy) = page.to_shown(corner[0], corner[1]);
        let at = point(rects[page_index].origin.x + (sx * self.zoom) as f32, rects[page_index].origin.y + (sy * self.zoom) as f32);
        let view = self.bounds.size;
        let pad = 120.;
        if at.y < self.scroll.y + pad || at.y > self.scroll.y + f32::from(view.height) - pad {
            self.scroll.y = at.y - f32::from(view.height) / 3.;
        }
        if at.x < self.scroll.x || at.x > self.scroll.x + f32::from(view.width) - 60. {
            self.scroll.x = at.x - f32::from(view.width) / 3.;
        }
        self.clamp_scroll();
        self.moved(cx);
    }

    /// The outline of each match on the pages in view, on screen.
    fn match_boxes(&self, layout: &Layout) -> Vec<(Bounds<Pixels>, bool)> {
        let mut out = Vec::new();
        for (n, m) in self.matches.iter().enumerate() {
            let Some(i) = self.doc.pages.iter().position(|p| p.id == m.page_id) else { continue };
            let Some((_, page_bounds)) = layout.pages.iter().find(|(j, _)| *j == i) else { continue };
            if page_bounds.bottom() < self.bounds.top() || page_bounds.top() > self.bounds.bottom() {
                continue;
            }
            for b in self.quads_on_screen(i, *page_bounds, &m.quads) {
                out.push((b, Some(n) == self.current_match));
            }
        }
        out
    }

    // --- drawing pages ------------------------------------------------------------------------

    /// Asks for pictures of the pages on (and near) the screen, nearest the
    /// middle first, and lets go of the ones far away.
    fn ask_for_pictures(&mut self, layout: &Layout, scale_factor: f32, cx: &mut Context<Self>) {
        let view = self.bounds;
        let middle = view.center();
        let reach = view.size.height; // a screen's worth above and below
        let mut wanted: Vec<(f32, usize, Bounds<Pixels>)> = layout
            .pages
            .iter()
            .filter(|(_, b)| b.bottom() > view.top() - reach && b.top() < view.bottom() + reach)
            .map(|(i, b)| (f32::from((b.center().y - middle.y).abs()), *i, *b))
            .collect();
        wanted.sort_by(|a, b| a.0.total_cmp(&b.0));

        let first = wanted.iter().map(|w| w.1).min().unwrap_or(0);
        let last = wanted.iter().map(|w| w.1).max().unwrap_or(0);
        let keep: HashSet<String> = self
            .doc
            .pages
            .iter()
            .enumerate()
            .filter(|(i, _)| *i + KEEP_AROUND >= first && *i <= last + KEEP_AROUND)
            .map(|(_, p)| p.id.clone())
            .collect();
        let far: Vec<String> = self.pictures.keys().filter(|id| !keep.contains(*id)).cloned().collect();
        for id in far {
            if let Some(p) = self.pictures.remove(&id) {
                self.unused.push(p.image);
            }
        }

        // tiles are kept only while they're for this zoom and near the screen
        let full_scale = self.zoom * scale_factor as f64;
        let key = scale_key(full_scale);
        let near = view.dilate(view.size.height);
        let mut tiles_near: HashSet<(String, u64, u32, u32)> = HashSet::new();
        for (_, index, b) in &wanted {
            for (tx, ty, tile_bounds, _) in self.tiles_of(*index, *b, scale_factor) {
                if tile_bounds.intersects(&near) {
                    tiles_near.insert((self.doc.pages[*index].id.clone(), key, tx, ty));
                }
            }
        }
        let stale: Vec<_> = self.tiles.keys().filter(|k| !tiles_near.contains(*k)).cloned().collect();
        for k in stale {
            if let Some(image) = self.tiles.remove(&k) {
                self.unused.push(image);
            }
        }

        // one at a time: PDFium draws one page at a time anyway, and asking
        // in order means the nearest page always comes next
        if !self.drawing.is_empty() {
            return;
        }
        for (_, index, b) in wanted {
            let page = &self.doc.pages[index];
            let pixels = page.width * page.height * full_scale * full_scale;
            let tiled = pixels > WHOLE_MOST;
            let whole_scale = if tiled { full_scale * (PREVIEW_MOST / pixels).sqrt() } else { full_scale };
            let sharp = self.pictures.get(&page.id).is_some_and(|p| (p.scale - whole_scale).abs() / whole_scale < 0.02);
            if !sharp {
                self.draw(page.id.clone(), whole_scale, None, cx);
                return;
            }
            if !tiled || !b.intersects(&view) {
                continue;
            }
            // the missing tile on screen nearest the middle
            let missing = self
                .tiles_of(index, b, scale_factor)
                .into_iter()
                .filter(|(tx, ty, tb, _)| tb.intersects(&view) && !self.tiles.contains_key(&(page.id.clone(), key, *tx, *ty)))
                .min_by(|a, b| {
                    let da = f32::from((a.2.center().x - middle.x).abs() + (a.2.center().y - middle.y).abs());
                    let db = f32::from((b.2.center().x - middle.x).abs() + (b.2.center().y - middle.y).abs());
                    da.total_cmp(&db)
                });
            if let Some((tx, ty, _, rect)) = missing {
                self.draw(page.id.clone(), full_scale, Some((tx, ty, rect)), cx);
                return;
            }
        }
    }

    /// The tiles of page `index` drawn at this zoom: column, row, place on
    /// screen, and the pixels they cover of the whole page. None if the page
    /// is small enough to be drawn whole.
    fn tiles_of(&self, index: usize, page_bounds: Bounds<Pixels>, scale_factor: f32) -> Vec<TilePlace> {
        let page = &self.doc.pages[index];
        let scale = self.zoom * scale_factor as f64;
        if page.width * page.height * scale * scale <= WHOLE_MOST {
            return Vec::new();
        }
        let w = (page.width * scale).round().max(1.) as u32;
        let h = (page.height * scale).round().max(1.) as u32;
        let mut out = Vec::new();
        for ty in 0..h.div_ceil(TILE) {
            for tx in 0..w.div_ceil(TILE) {
                let (x, y) = (tx * TILE, ty * TILE);
                let (tw, th) = (TILE.min(w - x), TILE.min(h - y));
                let at = point(page_bounds.left() + px(x as f32 / scale_factor), page_bounds.top() + px(y as f32 / scale_factor));
                let shown = Bounds::new(at, size(px(tw as f32 / scale_factor), px(th as f32 / scale_factor)));
                out.push((tx, ty, shown, (x as i32, y as i32, tw as i32, th as i32)));
            }
        }
        out
    }

    /// Draws a whole page, or one tile of it, in the background.
    fn draw(&mut self, id: String, scale: f64, tile: Option<(u32, u32, TileRect)>, cx: &mut Context<Self>) {
        let job_name = match tile {
            Some((tx, ty, _)) => format!("{id}|{tx}|{ty}"),
            None => id.clone(),
        };
        self.drawing.insert(job_name.clone());
        let editor = self.doc.editor.clone();
        let page_id = id.clone();
        let job = cx.background_spawn(async move {
            let options = DrawOptions { scale, tile: tile.map(|t| t.2), ..Default::default() };
            let bitmap = editor.lock().map_err(|_| "The document is busy.".to_string())?.draw(&page_id, &options)?;
            let Some(bitmap) = bitmap else { return Ok(None) };
            let buffer = ImageBuffer::from_raw(bitmap.width, bitmap.height, bitmap.pixels)
                .ok_or_else(|| "The page came back the wrong size.".to_string())?;
            let frames: SmallVec<[Frame; 1]> = SmallVec::from_elem(Frame::new(buffer), 1);
            Ok::<_, String>(Some(Arc::new(RenderImage::new(frames))))
        });
        cx.spawn(async move |this, cx| {
            let result = job.await;
            this.update(cx, |view, cx| {
                view.drawing.remove(&job_name);
                match (result, tile) {
                    (Ok(Some(image)), None) => {
                        if let Some(old) = view.pictures.insert(id, Picture { scale, image }) {
                            view.unused.push(old.image);
                        }
                    }
                    (Ok(Some(image)), Some((tx, ty, _))) => {
                        if let Some(old) = view.tiles.insert((id, scale_key(scale), tx, ty), image) {
                            view.unused.push(old);
                        }
                    }
                    (Ok(None), _) => {}
                    (Err(why), _) => eprintln!("Couldn't draw a page: {why}"),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    // --- the pointer ----------------------------------------------------------------------------

    fn thumb(&self, content: gpui::Size<f32>) -> Option<Bounds<Pixels>> {
        let view = self.bounds;
        let view_h = f32::from(view.size.height);
        if content.height <= view_h + 1. {
            return None;
        }
        let length = (view_h * view_h / content.height).max(32.);
        let travel = view_h - length;
        let at = travel * self.scroll.y / (content.height - view_h);
        Some(Bounds::new(
            point(view.right() - px(SCROLLBAR), view.top() + px(at)),
            size(px(SCROLLBAR - 2.), px(length)),
        ))
    }

    fn mouse_down(&mut self, e: &MouseDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let (_, content) = self.content_layout();
        if let Some(thumb) = self.thumb(content) {
            let gutter = Bounds::new(point(thumb.left() - px(4.), self.bounds.top()), size(px(SCROLLBAR + 4.), self.bounds.size.height));
            if gutter.contains(&e.position) {
                if !thumb.contains(&e.position) {
                    // a click beside the thumb jumps there
                    let view_h = f32::from(self.bounds.size.height);
                    let wanted = f32::from(e.position.y - self.bounds.top()) / view_h;
                    self.scroll.y = wanted * content.height - view_h / 2.;
                    self.clamp_scroll();
                    self.moved(cx);
                }
                self.dragging_thumb = Some((f32::from(e.position.y), self.scroll.y));
                return;
            }
        }
        if e.button == MouseButton::Middle || (e.button == MouseButton::Left && self.hand_tool) {
            self.panning = Some((e.position, self.scroll));
            cx.notify();
            return;
        }
        if e.button != MouseButton::Left {
            return;
        }
        if e.click_count == 2 {
            // a double click picks the word
            if let Some(page) = self.page_at(e.position, false) {
                let (x, y) = self.to_user(page, e.position);
                let id = self.doc.pages[page].id.clone();
                let word = self.doc.editor.lock().ok().and_then(|mut ed| ed.word_at(&id, x, y).ok().flatten());
                if let Some((start, end)) = word {
                    self.set_selection(Some(Spot { page, caret: start }), Some(Spot { page, caret: end }), cx);
                }
            }
            return;
        }
        match self.spot_at(e.position, false) {
            Some(spot) => {
                // Shift-click stretches what's picked; a plain click starts afresh
                let anchor = if e.modifiers.shift && self.anchor.is_some() { self.anchor } else { Some(spot) };
                self.set_selection(anchor, Some(spot), cx);
                self.selecting = true;
            }
            None => self.clear_selection(cx),
        }
    }

    fn mouse_move(&mut self, e: &MouseMoveEvent, _window: &mut Window, cx: &mut Context<Self>) {
        if let Some((from_y, from_scroll)) = self.dragging_thumb {
            let (_, content) = self.content_layout();
            let view_h = f32::from(self.bounds.size.height);
            let per_pixel = content.height / view_h;
            self.scroll.y = from_scroll + (f32::from(e.position.y) - from_y) * per_pixel;
            self.clamp_scroll();
            self.moved(cx);
        } else if let Some((from, scroll)) = self.panning {
            self.scroll = point(scroll.x - f32::from(e.position.x - from.x), scroll.y - f32::from(e.position.y - from.y));
            self.clamp_scroll();
            self.moved(cx);
        } else if self.selecting {
            // dragging past the top or bottom scrolls along
            let edge = 24.;
            if e.position.y < self.bounds.top() + px(edge) {
                self.scroll_by(0., -18., cx);
            } else if e.position.y > self.bounds.bottom() - px(edge) {
                self.scroll_by(0., 18., cx);
            }
            if let Some(spot) = self.spot_at(e.position, true)
                && Some(spot) != self.focus
            {
                let anchor = self.anchor;
                self.set_selection(anchor, Some(spot), cx);
            }
        } else if !self.hand_tool {
            // an I-beam over text says it can be picked
            let over = self.spot_at(e.position, false).is_some();
            if over != self.over_text {
                self.over_text = over;
                cx.notify();
            }
        }
    }

    fn mouse_up(&mut self, _e: &MouseUpEvent, _window: &mut Window, cx: &mut Context<Self>) {
        self.selecting = false;
        if self.panning.take().is_some() || self.dragging_thumb.take().is_some() {
            cx.notify();
        }
    }

    fn wheel(&mut self, e: &ScrollEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let delta = e.delta.pixel_delta(px(40.));
        if e.modifiers.control || e.modifiers.platform {
            // Ctrl + wheel zooms around the pointer: a tenth per notch of a
            // mouse wheel, smoothly with a touchpad
            let factor = match e.delta {
                ScrollDelta::Lines(lines) => 1.1_f64.powf(lines.y as f64),
                ScrollDelta::Pixels(p) => 1.0025_f64.powf(f32::from(p.y) as f64),
            };
            self.zoom_to(self.zoom * factor, Some(e.position), Fit::None, cx);
            return;
        }
        let (dx, dy) = if e.modifiers.shift { (f32::from(delta.y), 0.) } else { (f32::from(delta.x), f32::from(delta.y)) };
        self.scroll_by(-dx, -dy, cx);
    }

    /// Called with the view's place once it's laid out; returns what to paint.
    fn prepare(&mut self, bounds: Bounds<Pixels>, scale_factor: f32, cx: &mut Context<Self>) -> Painting {
        let resized = bounds.size != self.bounds.size;
        let page_before = self.current_page;
        self.bounds = bounds;
        if resized && self.fit != Fit::None {
            self.zoom = self.fit_zoom(self.fit);
        }
        if resized {
            self.clamp_scroll();
            self.current_page = self.page_in_view();
            if self.current_page != page_before {
                cx.emit(PageViewEvent::Moved);
            }
        }
        let layout = self.layout();
        self.ask_for_pictures(&layout, scale_factor, cx);

        let pages = layout
            .pages
            .iter()
            .filter(|(_, b)| b.bottom() > bounds.top() && b.top() < bounds.bottom())
            .map(|(i, b)| {
                let id = &self.doc.pages[*i].id;
                let key = scale_key(self.zoom * scale_factor as f64);
                let tiles = self
                    .tiles_of(*i, *b, scale_factor)
                    .into_iter()
                    .filter(|(_, _, tb, _)| tb.intersects(&bounds))
                    .filter_map(|(tx, ty, tb, _)| self.tiles.get(&(id.clone(), key, tx, ty)).map(|t| (tb, t.clone())))
                    .collect();
                (*b, self.pictures.get(id).map(|p| p.image.clone()), tiles)
            })
            .collect();
        let mut picked = Vec::new();
        for (i, b) in layout.pages.iter().filter(|(_, b)| b.bottom() > bounds.top() && b.top() < bounds.bottom()) {
            let quads = self.selection_on(*i);
            picked.extend(self.quads_on_screen(*i, *b, &quads));
        }
        Painting {
            picked,
            matches: self.match_boxes(&layout),
            pages,
            thumb: self.thumb(layout.content),
            thumb_active: self.dragging_thumb.is_some(),
            unused: std::mem::take(&mut self.unused),
        }
    }
}

/// Pixels of the whole page a tile covers: x, y, width, height.
type TileRect = (i32, i32, i32, i32);

/// One tile: column, row, its place on screen, and the pixels it covers.
type TilePlace = (u32, u32, Bounds<Pixels>, TileRect);

/// A page to paint: its place, its whole picture, and its tiles.
type PagePaint = (Bounds<Pixels>, Option<Arc<RenderImage>>, Vec<(Bounds<Pixels>, Arc<RenderImage>)>);

/// A scale, as a whole number, for telling tiles of one zoom from another.
fn scale_key(scale: f64) -> u64 {
    (scale * 10_000.).round() as u64
}

struct Painting {
    picked: Vec<Bounds<Pixels>>,
    matches: Vec<(Bounds<Pixels>, bool)>,
    pages: Vec<PagePaint>,
    thumb: Option<Bounds<Pixels>>,
    thumb_active: bool,
    unused: Vec<Arc<RenderImage>>,
}

impl Render for PageView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let this = cx.entity();
        let shadow: Hsla = gpui::black().opacity(if c.dark { 0.45 } else { 0.12 });
        let thumb_colour = c.ink3.opacity(0.45);
        let thumb_hot = c.ink3.opacity(0.75);
        let picked_colour = c.accent.opacity(0.3);
        let hit: Hsla = gpui::Rgba { r: 1., g: 0.78, b: 0., a: 0.32 }.into();
        let hit_now: Hsla = gpui::Rgba { r: 1., g: 0.47, b: 0., a: 0.4 }.into();
        let hit_ring: Hsla = gpui::Rgba { r: 0.9, g: 0.4, b: 0., a: 0.9 }.into();

        div()
            .id("pages")
            .size_full()
            .bg(c.desk)
            .overflow_hidden()
            .cursor(if self.panning.is_some() {
                gpui::CursorStyle::ClosedHand
            } else if self.hand_tool {
                gpui::CursorStyle::OpenHand
            } else if self.over_text || self.selecting {
                gpui::CursorStyle::IBeam
            } else {
                gpui::CursorStyle::Arrow
            })
            .on_scroll(cx.listener(Self::wheel))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::mouse_down))
            .on_mouse_down(MouseButton::Middle, cx.listener(Self::mouse_down))
            .on_mouse_move(cx.listener(Self::mouse_move))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::mouse_up))
            .on_mouse_up(MouseButton::Middle, cx.listener(Self::mouse_up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::mouse_up))
            .child(
                canvas(
                    move |bounds, window, cx: &mut App| {
                        let scale_factor = window.scale_factor();
                        this.update(cx, |view, cx| view.prepare(bounds, scale_factor, cx))
                    },
                    move |_bounds, painting: Painting, window, _cx| {
                        for old in painting.unused {
                            window.drop_image(old).ok();
                        }
                        for (b, picture, tiles) in painting.pages {
                            // a soft shadow, like 3.x's --page-shadow
                            window.paint_drop_shadows(
                                b,
                                Corners::default(),
                                &[BoxShadow {
                                    color: shadow,
                                    offset: point(px(0.), px(2.)),
                                    blur_radius: px(8.),
                                    spread_radius: px(0.),
                                    inset: false,
                                }],
                            );
                            window.paint_quad(fill(b, gpui::white()));
                            if let Some(image) = picture {
                                window.paint_image(b, b, Corners::default(), image, 0, false).ok();
                            }
                            for (tb, image) in tiles {
                                let clip = tb.intersect(&b);
                                window.paint_image(clip, tb, Corners::default(), image, 0, false).ok();
                            }
                        }
                        // search hits, as 3.x: soft yellow, the current one orange with a ring
                        for (b, current) in painting.matches {
                            let b = b.dilate(px(1.));
                            if current {
                                window.paint_quad(gpui::quad(
                                    b,
                                    Corners::all(px(2.)),
                                    hit_now,
                                    gpui::Edges::all(px(1.5)),
                                    hit_ring,
                                    gpui::BorderStyle::default(),
                                ));
                            } else {
                                window.paint_quad(gpui::quad(b, Corners::all(px(2.)), hit, gpui::Edges::default(), gpui::transparent_black(), gpui::BorderStyle::default()));
                            }
                        }
                        for b in painting.picked {
                            window.paint_quad(fill(b, picked_colour));
                        }
                        if let Some(thumb) = painting.thumb {
                            let colour = if painting.thumb_active { thumb_hot } else { thumb_colour };
                            window.paint_quad(gpui::quad(
                                thumb,
                                Corners::all(px(4.)),
                                colour,
                                gpui::Edges::default(),
                                gpui::transparent_black(),
                                gpui::BorderStyle::default(),
                            ));
                        }
                    },
                )
                .size_full(),
            )
    }
}

/// Opens a view of `doc` as its own entity.
pub fn view(doc: Rc<Document>, cx: &mut App) -> Entity<PageView> {
    cx.new(|_| PageView::new(doc))
}
