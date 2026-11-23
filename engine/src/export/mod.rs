// SPDX-License-Identifier: GPL-3.0-or-later
//! Saving: bakes a document's edits into a new PDF. The port of 3.x's
//! exporter.ts, on lopdf instead of pdf-lib.
//!
//! Everything a document can hold is saved: page order, pages from other
//! files, rotation, crop, true redaction, bookmarks, sticky notes, the
//! drawn marks, text in any font and script (text.rs), stamps (stamp.rs),
//! pictures (image.rs), watermark, page numbers, header and footer
//! (crate::decor), and forms, both filling in and new fields (forms.rs).

mod forms;
pub(crate) mod image;
mod stamp;
mod text;

use crate::document::Document as EditDoc;
use crate::model::{Annot, Fill, Ink, Line, Note, OutlineItem, PageRef, Shape};
use text::{Writer, Frame};
use crate::pdf::{self, RedactJob};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream, StringFormat};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

#[derive(Debug, Clone, Default)]
pub struct Exported {
    pub bytes: Vec<u8>,
    /// Things the user should hear about (text that could only be covered,
    /// not removed, say). The file was still made.
    pub warnings: Vec<String>,
}

/// Builds a PDF from the document as it is now. `page_ids` picks some pages
/// (Extract), kept in document order; none means all of them.
pub fn export(doc: &EditDoc, page_ids: Option<&[String]>) -> Result<Exported, String> {
    let groups = [page_ids.map(<[String]>::to_vec)];
    Ok(export_batch(doc, &groups)?.remove(0))
}

/// Builds several PDFs at once (Split). Each source file is redacted once
/// for the whole batch. A `None` group means the whole document.
pub fn export_batch(doc: &EditDoc, groups: &[Option<Vec<String>>]) -> Result<Vec<Exported>, String> {
    let group_pages: Vec<Vec<&PageRef>> = groups
        .iter()
        .map(|ids| {
            let pages: Vec<&PageRef> = doc.pages().iter().filter(|p| ids.as_ref().is_none_or(|ids| ids.contains(&p.id))).collect();
            if pages.is_empty() { Err("There are no pages to save.".to_string()) } else { Ok(pages) }
        })
        .collect::<Result<_, _>>()?;
    let every_page: Vec<&PageRef> = {
        let mut seen = HashSet::new();
        group_pages.iter().flatten().copied().filter(|p| seen.insert(&p.id)).collect()
    };

    // 1. Strip redacted and replaced text out of the source files first,
    //    while page numbers still refer to the originals.
    let mut warnings = Vec::new();
    let mut redacted: HashMap<String, Vec<u8>> = HashMap::new();
    for (src, jobs) in redaction_jobs(doc, &every_page) {
        let source = doc.source(&src).ok_or("A page's file is no longer open.")?;
        let (bytes, report) = pdf::redact(&source.bytes, &jobs)?;
        warnings.extend(report.warnings);
        redacted.insert(src, bytes);
    }
    let bytes_for = |src: &str| -> Result<&[u8], String> {
        match redacted.get(src) {
            Some(bytes) => Ok(bytes),
            None => Ok(&doc.source(src).ok_or("A page's file is no longer open.")?.bytes),
        }
    };

    let mut results = Vec::new();
    for pages in &group_pages {
        let whole = pages.len() == doc.pages().len();
        let mut out = build(doc, pages, whole, &bytes_for)?;
        out.warnings.extend(warnings.iter().cloned());
        let mut seen = HashSet::new();
        out.warnings.retain(|w| seen.insert(w.clone()));
        results.push(out);
    }
    Ok(results)
}

fn redaction_jobs(doc: &EditDoc, pages: &[&PageRef]) -> BTreeMap<String, Vec<RedactJob>> {
    let mut by_source: BTreeMap<String, Vec<RedactJob>> = BTreeMap::new();
    for page in pages {
        let rects: Vec<pdf::redact::Rect> = doc
            .annots(&page.id)
            .iter()
            .filter_map(|a| match a {
                Annot::Redact(f) => Some((f.x, f.y, f.w, f.h)),
                Annot::Replace(r) => Some((r.cover.x, r.cover.y, r.cover.w, r.cover.h)),
                _ => None,
            })
            .map(|(x, y, w, h)| pdf::redact::Rect { x0: x, y0: y, x1: x + w, y1: y + h })
            .collect();
        if !rects.is_empty() {
            by_source.entry(page.src.clone()).or_default().push(RedactJob { page: page.index, rects });
        }
    }
    by_source
}

/// Makes one output file from `pages`.
fn build<'a>(doc: &EditDoc, pages: &[&PageRef], whole: bool, bytes_for: &dyn Fn(&str) -> Result<&'a [u8], String>) -> Result<Exported, String> {
    // The whole document keeps the main file as the base, so its forms,
    // bookmarks and metadata come along. Some pages start a fresh file, so
    // the rest of the document is never carried (or needs cleaning out).
    let mut writer = Writer::default();
    let mut out = if whole { pdf::load(bytes_for(&doc.main_source)?, None)? } else { fresh_document() };
    if whole && !doc.forms().is_empty() {
        forms::fill(&mut out, doc.forms(), &mut writer);
    }
    let root = pages_root(&mut out)?;
    let originals: Vec<ObjectId> = if whole { out.get_pages().into_values().collect() } else { Vec::new() };

    // where each (source, page index) lives in the output, before any are reused
    let mut placed: HashMap<(String, usize), ObjectId> = HashMap::new();
    if whole {
        for (index, id) in originals.iter().enumerate() {
            flatten_inherited(&mut out, *id);
            placed.insert((doc.main_source.clone(), index), *id);
        }
    }
    let mut sources: Vec<&str> = pages.iter().map(|p| p.src.as_str()).filter(|s| !(whole && *s == doc.main_source)).collect();
    sources.sort();
    sources.dedup();
    for src in sources {
        let mut from = pdf::load(bytes_for(src)?, None)?;
        if src == doc.main_source && !doc.forms().is_empty() {
            // fill the form before its pages are copied, so they carry the values
            let mut filling = Writer::default();
            forms::fill(&mut from, doc.forms(), &mut filling);
            let found = std::mem::take(&mut filling.warnings);
            filling.finish(&mut from)?;
            writer.warnings.extend(found);
        }
        let all: Vec<ObjectId> = from.get_pages().into_values().collect();
        let mut wanted: Vec<usize> = pages.iter().filter(|p| p.src == src).map(|p| p.index).collect();
        wanted.sort();
        wanted.dedup();
        let ids: Vec<ObjectId> = wanted.iter().filter_map(|i| all.get(*i).copied()).collect();
        let copied = copy_pages(&mut out, &from, &ids);
        for (index, id) in wanted.iter().zip(&ids) {
            if let Some(new) = copied.get(id) {
                placed.insert((src.to_string(), *index), *new);
            }
        }
    }

    // the new page list; a page used twice gets its own copy of the page
    // dictionary (sharing its content), since one object can't sit in a page tree twice
    let mut used = HashSet::new();
    let mut kids = Vec::new();
    for page in pages {
        let id = *placed.get(&(page.src.clone(), page.index)).ok_or_else(|| format!("Page {} of a file couldn't be found.", page.index + 1))?;
        let id = if used.insert(id) {
            id
        } else {
            let copy = out.get_dictionary(id).map_err(|e| e.to_string())?.clone();
            out.add_object(copy)
        };
        kids.push(id);
    }

    let unchanged = whole && kids == originals;
    let dropped: HashSet<ObjectId> = originals.iter().filter(|id| !kids.contains(id)).copied().collect();
    if !unchanged {
        for id in &kids {
            if let Ok(page) = out.get_dictionary_mut(*id) {
                page.set("Parent", root);
            }
        }
        let tree = out.get_dictionary_mut(root).map_err(|e| e.to_string())?;
        tree.set("Kids", kids.iter().map(|id| Object::Reference(*id)).collect::<Vec<_>>());
        tree.set("Count", kids.len() as i64);
        tree.remove(b"Parent");
    }
    if !dropped.is_empty() {
        forget_pages(&mut out, &dropped);
    }

    for (page, id) in pages.iter().zip(&kids) {
        decorate_page(&mut out, *id, page, doc, &mut writer)?;
    }
    let placed: Vec<(ObjectId, Vec<&crate::model::Field>)> = pages
        .iter()
        .zip(&kids)
        .map(|(page, id)| (*id, doc.annots(&page.id).iter().filter_map(|a| if let Annot::Field(f) = a { Some(f) } else { None }).collect()))
        .collect();
    forms::create(&mut out, &placed, &mut writer);
    if whole {
        if !dropped.is_empty() {
            forms::drop_fields_off_the_pages(&mut out, &kids);
        }
    } else {
        forms::adopt_copied_fields(&mut out, &kids, &mut writer);
    }
    let warnings: Vec<String> = writer.warnings.iter().cloned().collect();
    writer.finish(&mut out)?;
    if let Some(outline) = doc.outline() {
        let refs: HashMap<&str, ObjectId> = pages.iter().zip(&kids).map(|(p, id)| (p.id.as_str(), *id)).collect();
        write_outline(&mut out, outline, &refs)?;
    }
    set_info(&mut out);
    // Anything nothing refers to any more leaves the file: dropped pages and
    // what only they used, replaced bookmarks, the text redaction took out.
    // A saved file shouldn't carry what the user removed.
    prune(&mut out);
    let bytes = pdf::save(&mut out)?;
    Ok(Exported { bytes, warnings })
}

fn fresh_document() -> Document {
    let mut doc = Document::with_version("1.7");
    let pages = doc.add_object(dictionary! { "Type" => "Pages", "Kids" => Vec::<Object>::new(), "Count" => 0 });
    let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages });
    doc.trailer.set("Root", catalog);
    doc
}

fn pages_root(doc: &mut Document) -> Result<ObjectId, String> {
    doc.catalog()
        .and_then(|c| c.get(b"Pages"))
        .and_then(Object::as_reference)
        .map_err(|_| "This PDF's page list is missing.".to_string())
}

/// Page attributes that can be set on a parent in the page tree instead of
/// the page itself. They're copied down before a page changes parents.
const INHERITED: [&[u8]; 4] = [b"Resources", b"MediaBox", b"CropBox", b"Rotate"];

fn flatten_inherited(doc: &mut Document, page: ObjectId) {
    let mut found = Vec::new();
    for key in INHERITED {
        let Ok(dict) = doc.get_dictionary(page) else { return };
        if dict.has(key) {
            continue;
        }
        let mut node = dict.get(b"Parent").and_then(Object::as_reference).ok();
        for _ in 0..32 {
            let Some(id) = node else { break };
            let Ok(parent) = doc.get_dictionary(id) else { break };
            if let Ok(value) = parent.get(key) {
                found.push((key, value.clone()));
                break;
            }
            node = parent.get(b"Parent").and_then(Object::as_reference).ok();
        }
    }
    if let Ok(dict) = doc.get_dictionary_mut(page) {
        for (key, value) in found {
            dict.set(key.to_vec(), value);
        }
    }
}

fn is_page_node(object: &Object) -> bool {
    let dict = match object {
        Object::Dictionary(d) => d,
        _ => return false,
    };
    matches!(dict.get(b"Type").and_then(Object::as_name), Ok(b"Page") | Ok(b"Pages"))
}

/// Copies pages, and everything they use, from another file into `out`.
/// Returns where each page landed. Links from a copied page to pages that
/// weren't asked for are cut, so their content never comes along.
fn copy_pages(out: &mut Document, from: &Document, pages: &[ObjectId]) -> HashMap<ObjectId, ObjectId> {
    let mut from = from.clone();
    for id in pages {
        flatten_inherited(&mut from, *id);
    }
    let wanted: HashSet<ObjectId> = pages.iter().copied().collect();
    let other_pages: HashSet<ObjectId> = from.get_pages().into_values().filter(|id| !wanted.contains(id)).collect();

    // everything reachable from the pages, not climbing back up the page tree
    let mut order = Vec::new();
    let mut seen: HashSet<ObjectId> = HashSet::new();
    let mut queue: VecDeque<ObjectId> = pages.iter().copied().collect();
    while let Some(id) = queue.pop_front() {
        if !seen.insert(id) {
            continue;
        }
        let Ok(object) = from.get_object(id) else { continue };
        order.push(id);
        let skip_parent = is_page_node(object);
        visit_refs(object, skip_parent, &mut |r| {
            if !seen.contains(&r) && !other_pages.contains(&r) {
                queue.push_back(r);
            }
        });
    }

    let mut renumber: HashMap<ObjectId, ObjectId> = HashMap::new();
    for id in &order {
        out.max_id += 1;
        renumber.insert(*id, (out.max_id, 0));
    }
    for id in &order {
        let Ok(object) = from.get_object(*id) else { continue };
        let mut copy = object.clone();
        if is_page_node(&copy) {
            if let Object::Dictionary(d) = &mut copy {
                d.remove(b"Parent");
            }
        }
        rewrite_refs(&mut copy, &mut |r| renumber.get(&r).map(|n| Object::Reference(*n)).unwrap_or(Object::Null));
        out.objects.insert(renumber[id], copy);
    }
    pages.iter().filter_map(|id| renumber.get(id).map(|n| (*id, *n))).collect()
}

fn visit_refs(object: &Object, skip_parent: bool, found: &mut dyn FnMut(ObjectId)) {
    match object {
        Object::Reference(id) => found(*id),
        Object::Array(items) => items.iter().for_each(|o| visit_refs(o, false, found)),
        Object::Dictionary(d) => d.iter().filter(|(k, _)| !(skip_parent && k.as_slice() == b"Parent")).for_each(|(_, v)| visit_refs(v, false, found)),
        Object::Stream(s) => s.dict.iter().for_each(|(_, v)| visit_refs(v, false, found)),
        _ => {}
    }
}

fn rewrite_refs(object: &mut Object, map: &mut dyn FnMut(ObjectId) -> Object) {
    match object {
        Object::Reference(id) => *object = map(*id),
        Object::Array(items) => items.iter_mut().for_each(|o| rewrite_refs(o, map)),
        Object::Dictionary(d) => d.iter_mut().for_each(|(_, v)| rewrite_refs(v, map)),
        Object::Stream(s) => s.dict.iter_mut().for_each(|(_, v)| rewrite_refs(v, map)),
        _ => {}
    }
}

/// Cuts every link to pages that are no longer in the document: bookmarks,
/// links and form widgets would otherwise keep them (and their content) in
/// the file. Bookmarks and links that pointed only at those pages lose
/// their target rather than pointing at nothing.
fn forget_pages(doc: &mut Document, dropped: &HashSet<ObjectId>) {
    for object in doc.objects.values_mut() {
        rewrite_refs(object, &mut |id| if dropped.contains(&id) { Object::Null } else { Object::Reference(id) });
        let dict = match object {
            Object::Dictionary(d) => d,
            Object::Stream(s) => &mut s.dict,
            _ => continue,
        };
        let points_nowhere = |o: &Object| matches!(o, Object::Array(a) if matches!(a.first(), Some(Object::Null)));
        if dict.get(b"Dest").is_ok_and(points_nowhere) {
            dict.remove(b"Dest");
        }
        if dict.get(b"D").is_ok_and(points_nowhere) && dict.get(b"S").and_then(Object::as_name).is_ok_and(|s| s == b"GoTo") {
            dict.remove(b"D");
        }
    }
}

/// Drops every object nothing refers to any more.
fn prune(doc: &mut Document) {
    let mut seen: HashSet<ObjectId> = HashSet::new();
    let mut queue: VecDeque<ObjectId> = VecDeque::new();
    visit_refs(&Object::Dictionary(doc.trailer.clone()), false, &mut |id| queue.push_back(id));
    while let Some(id) = queue.pop_front() {
        if !seen.insert(id) {
            continue;
        }
        if let Some(object) = doc.objects.get(&id) {
            visit_refs(object, false, &mut |r| {
                if !seen.contains(&r) {
                    queue.push_back(r);
                }
            });
        }
    }
    doc.objects.retain(|id, _| seen.contains(id));
}

// --- drawing on pages --------------------------------------------------------------------

/// "#rgb" or "#rrggbb" → 0–1 components. Anything unreadable is black.
fn colour(hex: &str) -> [f64; 3] {
    let v = hex.trim_start_matches('#');
    let full: String = if v.len() == 3 { v.chars().flat_map(|c| [c, c]).collect() } else { format!("{v:0<6}") };
    let n = u32::from_str_radix(full.get(..6).unwrap_or("000000"), 16).unwrap_or(0);
    [((n >> 16) & 255) as f64 / 255.0, ((n >> 8) & 255) as f64 / 255.0, (n & 255) as f64 / 255.0]
}

/// Short numbers: a tenth of a point is finer than anyone can see.
fn n1(v: f64) -> String {
    let r = (v * 10.0).round() / 10.0;
    if r.fract() == 0.0 { format!("{}", r as i64) } else { format!("{r:.1}") }
}

fn n3(v: f64) -> String {
    let r = (v * 1000.0).round() / 1000.0;
    format!("{r}")
}

/// PDF drawing commands for one page's marks, plus the graphics states
/// (transparency, blending) they need.
#[derive(Default)]
struct Canvas {
    ops: String,
    states: Vec<(String, Dictionary)>,
    fonts: Vec<(String, ObjectId)>,
    images: Vec<(String, ObjectId)>,
}

impl Canvas {
    /// The name this page's drawing uses for a font.
    fn font(&mut self, id: ObjectId) -> String {
        if let Some((name, _)) = self.fonts.iter().find(|(_, f)| *f == id) {
            return name.clone();
        }
        let name = format!("IkF{}", self.fonts.len());
        self.fonts.push((name.clone(), id));
        name
    }

    /// The resources this drawing needs, for a drawing of its own (a form
    /// field's appearance) rather than one added to a page.
    fn resources(&self) -> Dictionary {
        let mut resources = Dictionary::new();
        let named = |list: &[(String, ObjectId)]| -> Dictionary {
            list.iter().map(|(n, id)| (n.clone().into_bytes(), Object::Reference(*id))).collect()
        };
        if !self.fonts.is_empty() {
            resources.set("Font", named(&self.fonts));
        }
        if !self.images.is_empty() {
            resources.set("XObject", named(&self.images));
        }
        if !self.states.is_empty() {
            let states: Dictionary = self.states.iter().map(|(n, d)| (n.clone().into_bytes(), Object::Dictionary(d.clone()))).collect();
            resources.set("ExtGState", states);
        }
        resources
    }

    /// The name this page's drawing uses for a picture.
    fn image(&mut self, id: ObjectId) -> String {
        if let Some((name, _)) = self.images.iter().find(|(_, i)| *i == id) {
            return name.clone();
        }
        let name = format!("IkIm{}", self.images.len());
        self.images.push((name.clone(), id));
        name
    }

    fn state(&mut self, dict: Dictionary) -> String {
        if let Some((name, _)) = self.states.iter().find(|(_, d)| *d == dict) {
            return name.clone();
        }
        let name = format!("IkGS{}", self.states.len());
        self.states.push((name.clone(), dict));
        name
    }

    fn fill_colour(&mut self, hex: &str) {
        let [r, g, b] = colour(hex);
        self.ops += &format!("{} {} {} rg\n", n3(r), n3(g), n3(b));
    }

    fn stroke_colour(&mut self, hex: &str) {
        let [r, g, b] = colour(hex);
        self.ops += &format!("{} {} {} RG\n", n3(r), n3(g), n3(b));
    }

    fn rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        self.ops += &format!("{} {} {} {} re\n", n1(x), n1(y), n1(w), n1(h));
    }

    /// A box filled with one colour: highlights, whiteout, redaction.
    fn fill(&mut self, f: &Fill, multiply: bool) {
        self.ops += "q\n";
        if multiply {
            let gs = self.state(dictionary! { "Type" => "ExtGState", "BM" => "Multiply" });
            self.ops += &format!("/{gs} gs\n");
        }
        self.fill_colour(&f.color);
        self.rect(f.x, f.y, f.w, f.h);
        self.ops += "f\nQ\n";
    }

    /// Fill and outline in one go, the outline centred on the edge.
    fn paint(&mut self, s: &Shape) -> &'static str {
        if let Some(fill) = &s.fill {
            self.fill_colour(fill);
        }
        if s.width > 0.0 {
            self.stroke_colour(&s.color);
            self.ops += &format!("{} w\n", n3(s.width));
        }
        match (s.fill.is_some(), s.width > 0.0) {
            (true, true) => "B",
            (true, false) => "f",
            (false, true) => "S",
            (false, false) => "n",
        }
    }

    fn rectangle(&mut self, s: &Shape) {
        self.ops += "q\n";
        let how = self.paint(s);
        self.rect(s.x, s.y, s.w, s.h);
        self.ops += &format!("{how}\nQ\n");
    }

    fn ellipse(&mut self, s: &Shape) {
        // four cubic curves, the usual close fit to a quarter circle
        const K: f64 = 0.552_284_75;
        let (cx, cy, rx, ry) = (s.x + s.w / 2.0, s.y + s.h / 2.0, s.w / 2.0, s.h / 2.0);
        let (ox, oy) = (rx * K, ry * K);
        self.ops += "q\n";
        let how = self.paint(s);
        let p = |x: f64, y: f64| format!("{} {}", n1(x), n1(y));
        self.ops += &format!(
            "{} m\n{} {} {} c\n{} {} {} c\n{} {} {} c\n{} {} {} c\n{how}\nQ\n",
            p(cx + rx, cy),
            p(cx + rx, cy + oy), p(cx + ox, cy + ry), p(cx, cy + ry),
            p(cx - ox, cy + ry), p(cx - rx, cy + oy), p(cx - rx, cy),
            p(cx - rx, cy - oy), p(cx - ox, cy - ry), p(cx, cy - ry),
            p(cx + ox, cy - ry), p(cx + rx, cy - oy), p(cx + rx, cy),
        );
    }

    fn line(&mut self, l: &Line, arrow: bool) {
        self.ops += "q\n";
        self.stroke_colour(&l.color);
        self.ops += &format!("{} w 1 J 1 j\n", n3(l.width));
        let (mut ex, mut ey) = (l.x2, l.y2);
        let mut head = None;
        if arrow {
            // the same head the editor draws (3.x's render.ts arrowHead)
            let len = (l.width * 4.0).max(8.0);
            let angle = (l.y2 - l.y1).atan2(l.x2 - l.x1);
            let spread = 26f64.to_radians();
            let left = (l.x2 - len * (angle - spread).cos(), l.y2 - len * (angle - spread).sin());
            let right = (l.x2 - len * (angle + spread).cos(), l.y2 - len * (angle + spread).sin());
            // the shaft stops a little short so its round end doesn't poke past the tip
            ex = l.x2 - len * 0.7 * angle.cos();
            ey = l.y2 - len * 0.7 * angle.sin();
            head = Some((left, right));
        }
        self.ops += &format!("{} {} m {} {} l S\n", n1(l.x1), n1(l.y1), n1(ex), n1(ey));
        if let Some((left, right)) = head {
            self.fill_colour(&l.color);
            self.ops += &format!("{} {} m {} {} l {} {} l h f\n", n1(l.x2), n1(l.y2), n1(left.0), n1(left.1), n1(right.0), n1(right.1));
        }
        self.ops += "Q\n";
    }

    /// A pen stroke: the same curve through the midpoints the screen draws,
    /// each quadratic piece written as the matching cubic.
    fn ink(&mut self, ink: &Ink) {
        let Some(first) = ink.points.first() else { return };
        self.ops += "q\n";
        if ink.opacity < 1.0 {
            let alpha = Object::Real(ink.opacity.clamp(0.0, 1.0) as f32);
            let gs = self.state(dictionary! { "Type" => "ExtGState", "CA" => alpha });
            self.ops += &format!("/{gs} gs\n");
        }
        self.stroke_colour(&ink.color);
        self.ops += &format!("{} w 1 J 1 j\n{} {} m\n", n3(ink.width), n1(first[0]), n1(first[1]));
        let points = &ink.points;
        if points.len() == 1 {
            self.ops += &format!("{} {} l\n", n1(first[0] + 0.01), n1(first[1]));
        } else {
            let (mut px, mut py) = (first[0], first[1]);
            for i in 1..points.len() - 1 {
                let [cx, cy] = points[i];
                let (ex, ey) = ((cx + points[i + 1][0]) / 2.0, (cy + points[i + 1][1]) / 2.0);
                self.ops += &format!(
                    "{} {} {} {} {} {} c\n",
                    n1(px + 2.0 / 3.0 * (cx - px)),
                    n1(py + 2.0 / 3.0 * (cy - py)),
                    n1(ex + 2.0 / 3.0 * (cx - ex)),
                    n1(ey + 2.0 / 3.0 * (cy - ey)),
                    n1(ex),
                    n1(ey)
                );
                (px, py) = (ex, ey);
            }
            let last = points[points.len() - 1];
            self.ops += &format!("{} {} l\n", n1(last[0]), n1(last[1]));
        }
        self.ops += "S\nQ\n";
    }

    fn draw(&mut self, a: &Annot) {
        match a {
            Annot::Ink(ink) => self.ink(ink),
            Annot::Line(l) => self.line(l, false),
            Annot::Arrow(l) => self.line(l, true),
            Annot::Rect(s) => self.rectangle(s),
            Annot::Ellipse(s) => self.ellipse(s),
            Annot::Highlight(f) => self.fill(f, true),
            Annot::Whiteout(f) | Annot::Redact(f) => self.fill(f, false),
            // notes are real PDF comments, added separately; the rest are
            // and form fields become real fields, added after the drawing (see forms.rs)
            _ => {}
        }
    }
}

/// Rotation, crop and marks for one output page.
fn decorate_page(out: &mut Document, id: ObjectId, page: &PageRef, doc: &EditDoc, writer: &mut Writer) -> Result<(), String> {
    let rotation = doc.display_rotation(page);
    {
        let dict = out.get_dictionary_mut(id).map_err(|e| e.to_string())?;
        if rotation == 0 {
            dict.remove(b"Rotate");
        } else {
            dict.set("Rotate", rotation as i64);
        }
        if let Some(c) = page.crop {
            let crop = vec![Object::Real(c.x as f32), Object::Real(c.y as f32), Object::Real((c.x + c.w) as f32), Object::Real((c.y + c.h) as f32)];
            dict.set("CropBox", crop);
            // trim boxes beyond the crop make some viewers show the old edges
            for key in [b"TrimBox".as_slice(), b"BleedBox", b"ArtBox"] {
                dict.remove(key);
            }
        }
    }

    let annots = doc.annots(&page.id);
    let mut canvas = Canvas::default();
    // highlights first so later marks sit on top of them, as on screen
    annots.iter().filter(|a| matches!(a, Annot::Highlight(_))).for_each(|a| canvas.draw(a));
    // then watermark, page numbers, header and footer, under everything else
    for t in crate::decor::decor_texts(doc, page) {
        text::draw_text(&mut canvas, out, writer, &t.style, Frame { x: t.x, y: t.y, angle: t.angle });
    }
    for a in annots.iter().filter(|a| !matches!(a, Annot::Highlight(_))) {
        match a {
            Annot::Text(t) => text::draw_text(&mut canvas, out, writer, &t.style, Frame { x: t.x, y: t.y, angle: t.angle }),
            Annot::Replace(r) => {
                // the old words are already out of the file; paint over where they were, then write the new ones
                let c = &r.cover;
                canvas.fill(&Fill { id: String::new(), x: c.x, y: c.y, w: c.w, h: c.h, color: c.color.clone() }, false);
                text::draw_text(&mut canvas, out, writer, &r.style, Frame { x: r.x, y: r.y, angle: r.angle });
            }
            Annot::Stamp(s) => stamp::draw_stamp(&mut canvas, out, writer, s),
            Annot::Image(i) => image::draw_image(&mut canvas, out, writer, doc, i),
            other => canvas.draw(other),
        }
    }
    if !canvas.ops.is_empty() {
        add_content(out, id, canvas)?;
    }

    let notes: Vec<&Note> = annots.iter().filter_map(|a| if let Annot::Note(n) = a { Some(n) } else { None }).collect();
    replace_notes(out, id, &notes, doc.has_adopted_notes(&page.id));
    Ok(())
}

/// Puts new drawing on top of a page. The page's own content is wrapped in
/// q/Q first, so whatever state it leaves behind can't shift our marks.
fn add_content(out: &mut Document, page: ObjectId, canvas: Canvas) -> Result<(), String> {
    let mut stream = Stream::new(Dictionary::new(), canvas.ops.into_bytes());
    let _ = stream.compress();
    let ours = out.add_object(stream);
    let open = out.add_object(Stream::new(Dictionary::new(), b"q\n".to_vec()));
    let close = out.add_object(Stream::new(Dictionary::new(), b"\nQ\n".to_vec()));

    let existing: Vec<Object> = match out.get_dictionary(page).map_err(|e| e.to_string())?.get(b"Contents") {
        Ok(Object::Reference(r)) => match out.get_object(*r) {
            Ok(Object::Array(items)) => items.clone(),
            _ => vec![Object::Reference(*r)],
        },
        Ok(Object::Array(items)) => items.clone(),
        _ => Vec::new(),
    };
    let mut contents = vec![Object::Reference(open)];
    contents.extend(existing);
    contents.push(Object::Reference(close));
    contents.push(Object::Reference(ours));

    if !canvas.states.is_empty() || !canvas.fonts.is_empty() || !canvas.images.is_empty() {
        let mut resources = own_dictionary(out, page, b"Resources")?;
        let mut merge = |key: &[u8], entries: Vec<(String, Object)>| {
            if entries.is_empty() {
                return;
            }
            let mut existing = match resources.get(key) {
                Ok(Object::Dictionary(d)) => d.clone(),
                Ok(Object::Reference(r)) => out.get_dictionary(*r).cloned().unwrap_or_default(),
                _ => Dictionary::new(),
            };
            for (name, value) in entries {
                existing.set(name.into_bytes(), value);
            }
            resources.set(key.to_vec(), existing);
        };
        merge(b"ExtGState", canvas.states.into_iter().map(|(n, d)| (n, Object::Dictionary(d))).collect());
        merge(b"Font", canvas.fonts.into_iter().map(|(n, id)| (n, Object::Reference(id))).collect());
        merge(b"XObject", canvas.images.into_iter().map(|(n, id)| (n, Object::Reference(id))).collect());
        out.get_dictionary_mut(page).map_err(|e| e.to_string())?.set("Resources", resources);
    }
    out.get_dictionary_mut(page).map_err(|e| e.to_string())?.set("Contents", contents);
    Ok(())
}

/// A page's dictionary-valued entry as a copy this page alone can change.
fn own_dictionary(out: &Document, page: ObjectId, key: &[u8]) -> Result<Dictionary, String> {
    Ok(match out.get_dictionary(page).map_err(|e| e.to_string())?.get(key) {
        Ok(Object::Dictionary(d)) => d.clone(),
        Ok(Object::Reference(r)) => out.get_dictionary(*r).cloned().unwrap_or_default(),
        _ => Dictionary::new(),
    })
}

/// Text for a PDF string: UTF-16 with a byte-order mark, which every reader understands.
fn pdf_text(text: &str) -> Object {
    let mut bytes = vec![0xFE, 0xFF];
    bytes.extend(text.encode_utf16().flat_map(u16::to_be_bytes));
    Object::String(bytes, StringFormat::Hexadecimal)
}

/// Milliseconds since 1970 as a PDF date, "D:20260123094500Z".
fn pdf_date(ms: f64) -> Object {
    let secs = (ms / 1000.0).floor() as i64;
    let (days, rest) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // days since 1970 → year, month, day (Howard Hinnant's civil_from_days)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
    let text = format!("D:{year:04}{month:02}{day:02}{:02}{:02}{:02}Z", rest / 3600, rest / 60 % 60, rest % 60);
    Object::String(text.into_bytes(), StringFormat::Literal)
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

/// Sticky notes become standard PDF comments, which every reader shows. On
/// pages whose original comments were read into the editor, those are taken
/// out first (they may have been edited or deleted since). Anywhere else,
/// the file's comments are the only copy and stay as they are.
fn replace_notes(out: &mut Document, page: ObjectId, notes: &[&Note], adopted: bool) {
    let mut list: Vec<Object> = match out.get_dictionary(page).ok().and_then(|d| d.get(b"Annots").ok()) {
        Some(Object::Array(a)) => a.clone(),
        Some(Object::Reference(r)) => out.get_object(*r).ok().and_then(|o| o.as_array().ok()).cloned().unwrap_or_default(),
        _ => Vec::new(),
    };
    if !adopted && notes.is_empty() {
        return;
    }
    if adopted {
        let subtype = |o: &Object| -> Option<Vec<u8>> {
            let dict = match o {
                Object::Reference(r) => out.get_dictionary(*r).ok()?,
                Object::Dictionary(d) => d,
                _ => return None,
            };
            dict.get(b"Subtype").and_then(Object::as_name).ok().map(<[u8]>::to_vec)
        };
        let parent_subtype = |o: &Object| -> Option<Vec<u8>> {
            let dict = match o {
                Object::Reference(r) => out.get_dictionary(*r).ok()?,
                Object::Dictionary(d) => d,
                _ => return None,
            };
            subtype(dict.get(b"Parent").ok()?)
        };
        list.retain(|a| match subtype(a).as_deref() {
            Some(b"Text") => false,
            Some(b"Popup") => parent_subtype(a).as_deref() != Some(b"Text"),
            _ => true,
        });
    }
    for n in notes {
        let [r, g, b] = colour(&n.color);
        let when = pdf_date(n.created);
        let author = if n.author.is_empty() { "InkLeaf PDF" } else { &n.author };
        let dict = dictionary! {
            "Type" => "Annot",
            "Subtype" => "Text",
            "Rect" => vec![Object::Real(n.x as f32), Object::Real(n.y as f32), Object::Real((n.x + n.w) as f32), Object::Real((n.y + n.h) as f32)],
            "Contents" => pdf_text(&n.text),
            "T" => pdf_text(author),
            "C" => vec![Object::Real(r as f32), Object::Real(g as f32), Object::Real(b as f32)],
            "Name" => "Comment",
            // print, don't zoom, don't rotate: an icon that stays icon-sized
            "F" => 4 | 8 | 16,
            "Open" => false,
            "M" => when.clone(),
            "CreationDate" => when,
            "P" => page,
        };
        list.push(Object::Reference(out.add_object(dict)));
    }
    if let Ok(dict) = out.get_dictionary_mut(page) {
        if list.is_empty() {
            dict.remove(b"Annots");
        } else {
            dict.set("Annots", list);
        }
    }
}

/// Writes the bookmarks edited in InkLeaf, in place of the file's own.
fn write_outline(out: &mut Document, items: &[OutlineItem], pages: &HashMap<&str, ObjectId>) -> Result<(), String> {
    // a bookmark whose page is gone stays only if it still has children
    fn usable(list: &[OutlineItem], pages: &HashMap<&str, ObjectId>) -> Vec<OutlineItem> {
        list.iter()
            .map(|it| OutlineItem { children: usable(&it.children, pages), ..it.clone() })
            .filter(|it| it.page_id.as_deref().is_some_and(|p| pages.contains_key(p)) || !it.children.is_empty())
            .collect()
    }
    let top = usable(items, pages);
    if top.is_empty() {
        out.catalog_mut().map_err(|e| e.to_string())?.remove(b"Outlines");
        return Ok(());
    }

    /// Writes one level and returns (first, last, how many entries in all).
    fn level(out: &mut Document, list: &[OutlineItem], parent: ObjectId, pages: &HashMap<&str, ObjectId>) -> (ObjectId, ObjectId, i64) {
        let ids: Vec<ObjectId> = list.iter().map(|_| out.new_object_id()).collect();
        let mut count = list.len() as i64;
        for (i, item) in list.iter().enumerate() {
            let mut dict = dictionary! { "Title" => pdf_text(&item.title), "Parent" => parent };
            if i > 0 {
                dict.set("Prev", ids[i - 1]);
            }
            if i + 1 < list.len() {
                dict.set("Next", ids[i + 1]);
            }
            if let Some(target) = item.page_id.as_deref().and_then(|p| pages.get(p)) {
                dict.set("Dest", vec![Object::Reference(*target), "XYZ".into(), Object::Null, Object::Null, Object::Null]);
            }
            if !item.children.is_empty() {
                let (first, last, below) = level(out, &item.children, ids[i], pages);
                dict.set("First", first);
                dict.set("Last", last);
                dict.set("Count", below);
                count += below;
            }
            out.objects.insert(ids[i], Object::Dictionary(dict));
        }
        (ids[0], ids[ids.len() - 1], count)
    }

    let root = out.new_object_id();
    let (first, last, count) = level(out, &top, root, pages);
    out.objects.insert(root, Object::Dictionary(dictionary! { "Type" => "Outlines", "First" => first, "Last" => last, "Count" => count }));
    out.catalog_mut().map_err(|e| e.to_string())?.set("Outlines", root);
    Ok(())
}

fn set_info(out: &mut Document) {
    let existing = match out.trailer.get(b"Info") {
        Ok(Object::Reference(r)) => Some(*r),
        _ => None,
    };
    let id = match existing {
        Some(id) if out.get_dictionary(id).is_ok() => id,
        _ => {
            let id = out.add_object(Dictionary::new());
            out.trailer.set("Info", id);
            id
        }
    };
    if let Ok(info) = out.get_dictionary_mut(id) {
        info.set("Producer", pdf_text("InkLeaf PDF"));
        info.set("ModDate", pdf_date(now_ms()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates() {
        let Object::String(text, _) = pdf_date(0.0) else { panic!() };
        assert_eq!(text, b"D:19700101000000Z");
        // 2026-11-23 03:41:05 UTC
        let Object::String(text, _) = pdf_date(1_795_405_265_000.0) else { panic!() };
        assert_eq!(text, b"D:20261123034105Z");
    }

    #[test]
    fn colours() {
        assert_eq!(colour("#fff"), [1.0, 1.0, 1.0]);
        assert_eq!(colour("#ff0000"), [1.0, 0.0, 0.0]);
        assert_eq!(colour("nonsense"), [0.0, 0.0, 0.0]);
    }

    #[test]
    fn numbers_stay_short() {
        assert_eq!(n1(12.0), "12");
        assert_eq!(n1(12.04), "12");
        assert_eq!(n1(-3.26), "-3.3");
        assert_eq!(n3(0.33333), "0.333");
    }
}
