// SPDX-License-Identifier: GPL-3.0-or-later
//! Redaction across a whole page, not just its text.
//!
//! redact.rs takes glyphs out of one content stream. A page holds more than
//! that, and every part of it can carry what's under a black box:
//!
//! - Form XObjects: pieces of content drawn with `Do`, each a stream of its
//!   own, often nested. They're redacted the same way, through their own
//!   fonts and placement.
//! - Pictures: the pixels under the box are painted over in the picture
//!   itself, so a scanned page keeps the rest of its image.
//! - Comments, links and form fields whose box touches a redaction box are
//!   removed, with their pop-ups and replies.
//! - Tags: text that was cut also loses its "actual text" and alt text, which
//!   screen readers and copy-paste would otherwise still hand out.
//! - The page thumbnail, a small picture of the page as it was, is dropped.
//!
//! When something under a box can't be cleaned (a font we can't measure, a
//! picture stored in a way we can't edit), the whole redaction fails. A file
//! that looks redacted but isn't is worse than no file.

use crate::compress::{channels, encode_jpeg, filters, int, unwrap_layers};
use crate::fonts::{self, FontMetrics};
use crate::redact::{self, apply, bounds, mul, normalised, Matrix, Placement, Rect, IDENTITY};
use crate::stray_pages::unlink;
use lopdf::{Dictionary, Document, Object, ObjectId, Stream};
use std::collections::{HashMap, HashSet};

/// How deep Form XObjects may nest before we give up (real files rarely pass 3).
const MAX_DEPTH: usize = 16;

#[derive(Default)]
pub struct PageOutcome {
    pub removed_glyphs: usize,
    pub cleaned_images: usize,
    pub removed_annots: usize,
    pub skipped_fonts: Vec<String>,
    /// Reasons the page can't be redacted safely. Any of these stops the save.
    pub problems: Vec<String>,
    pub touched_mcids: Vec<i64>,
    /// Pictures drawn somewhere else.
    pub placed: usize,
    /// Pictures taken out of the place they were drawn, waiting for the page to
    /// draw them again at the top of its content: the object holding their
    /// bytes and the matrix to draw them through, in page space.
    pub lifted: Vec<(ObjectId, Matrix)>,
    /// The same for inline pictures, which are bytes in the page's content
    /// (BI to EI) rather than objects of their own.
    pub lifted_inline: Vec<(Vec<u8>, Matrix)>,
    /// `q`s the page's content leaves open, closed before the lifted layer is
    /// drawn so no clip in force at the end of the page reaches it.
    pub unclosed_saves: usize,
    /// Pictures that were asked for but aren't where they were said to be.
    pub unplaced: Vec<[f64; 4]>,
}

impl PageOutcome {
    pub fn changed(&self) -> bool {
        self.removed_glyphs + self.cleaned_images + self.removed_annots + self.placed > 0
    }
}

fn resolve<'a>(doc: &'a Document, object: &'a Object) -> &'a Object {
    match object {
        Object::Reference(id) => doc.get_object(*id).unwrap_or(object),
        other => other,
    }
}

fn dict_at(doc: &Document, dict: &Dictionary, key: &[u8]) -> Option<Dictionary> {
    match resolve(doc, dict.get(key).ok()?) {
        Object::Dictionary(d) => Some(d.clone()),
        _ => None,
    }
}

fn numbers(doc: &Document, dict: &Dictionary, key: &[u8]) -> Option<Vec<f64>> {
    let items = resolve(doc, dict.get(key).ok()?).as_array().ok()?;
    items.iter().map(|o| resolve(doc, o).as_float().ok().map(f64::from)).collect()
}

fn name_of<'a>(dict: &'a Dictionary, key: &[u8]) -> Option<&'a [u8]> {
    dict.get(key).ok().and_then(|o| o.as_name().ok())
}

/// The resources a page uses, following inheritance up the page tree.
fn page_resources(doc: &Document, page: ObjectId) -> Dictionary {
    let mut at = Some(page);
    let mut seen = HashSet::new();
    while let Some(id) = at.filter(|id| seen.insert(*id)) {
        let Ok(node) = doc.get_dictionary(id) else { break };
        if let Some(res) = dict_at(doc, node, b"Resources") {
            return res;
        }
        at = node.get(b"Parent").ok().and_then(|p| p.as_reference().ok());
    }
    Dictionary::new()
}

fn fonts_of(doc: &Document, resources: &Dictionary) -> HashMap<Vec<u8>, FontMetrics> {
    let Some(fonts) = dict_at(doc, resources, b"Font") else { return HashMap::new() };
    fonts
        .iter()
        .filter_map(|(name, value)| match resolve(doc, value) {
            Object::Dictionary(d) => Some((name.clone(), fonts::load(doc, d))),
            _ => None,
        })
        .collect()
}

fn decoded(stream: &Stream) -> Option<Vec<u8>> {
    if filters(&stream.dict).is_empty() {
        Some(stream.content.clone())
    } else {
        stream.decompressed_content().ok()
    }
}

/// The boxes to take out, the pictures to move, and which of them have been
/// placed already: the same three at every depth of a nested form, so they
/// travel together rather than as three more arguments to every step.
struct Walk<'a> {
    rects: &'a [Rect],
    /// Boxes that take pictures out and leave everything else: the white box a
    /// replaced or deleted picture carries. The words under it stay in the file.
    pictures: &'a [Rect],
    placements: &'a [Placement],
    used: &'a mut Vec<bool>,
}

impl Walk<'_> {
    /// Whether a picture drawn over `area` is one the user took off the page
    /// whole (deleted, or replaced by one of their own): it goes, rather than
    /// being blanked where it stands, so nothing is left in its place.
    fn takes_whole(&self, area: [f64; 4]) -> bool {
        self.pictures.iter().any(|r| r.holds(area, 2.0))
    }
}

/// Redacts one content stream and whatever it draws. Gives back the new
/// stream (when its own text changed) and new resources (when something it
/// draws had to be replaced).
fn redact_content(
    doc: &mut Document,
    data: &[u8],
    resources: &Dictionary,
    walk: &mut Walk,
    ctm: Matrix,
    depth: usize,
    out: &mut PageOutcome,
) -> (Option<Vec<u8>>, Option<Dictionary>) {
    let fonts = fonts_of(doc, resources);
    let image_names = image_names(doc, resources);
    let (_, report) = redact::redact_stream(data, &fonts, walk.rects, ctm);
    out.removed_glyphs += report.removed_glyphs;
    out.cleaned_images += report.removed_inline_images;
    for f in report.skipped_fonts {
        if !out.skipped_fonts.contains(&f) {
            out.skipped_fonts.push(f);
        }
    }
    for f in report.unsure_fonts {
        out.problems.push(format!("it has text in font {f} that InkLeaf can't take out"));
    }
    if depth == 0 {
        out.touched_mcids.extend(report.touched_mcids);
    }
    let inline_removed = report.removed_inline_images;
    let own_changed = report.removed_glyphs + report.removed_inline_images > 0;

    // Each drawing that touches a box gets a cleaned copy under a new name,
    // used only by that one `Do`: the same picture may be drawn again
    // elsewhere on the page, away from any box, and must stay whole there.
    let original = dict_at(doc, resources, b"XObject");
    let mut xobjects = original.clone().unwrap_or_default();
    let mut renames: HashMap<usize, Vec<u8>> = HashMap::new();
    let mut dropped: HashSet<usize> = HashSet::new();
    for (nth, (name, at)) in report.drawn.iter().enumerate() {
        let Some(Object::Reference(id)) = original.as_ref().and_then(|d| d.get(name).ok()).cloned() else { continue };
        let Ok(stream) = doc.get_object(id).and_then(Object::as_stream).cloned() else { continue };
        let is_image = name_of(&stream.dict, b"Subtype") == Some(b"Image");
        if is_image && walk.takes_whole(redact::bounds(at, 0.0, 0.0, 1.0, 1.0)) {
            dropped.insert(nth);
            out.cleaned_images += 1;
            continue;
        }
        let replacement = match name_of(&stream.dict, b"Subtype") {
            Some(b"Form") => redact_form(doc, &stream, resources, walk, *at, depth, out),
            // only a redaction box blanks part of a picture
            Some(b"Image") => clean_image(doc, &stream, walk.rects, *at, out, true),
            _ => None,
        };
        if let Some(new_stream) = replacement {
            let mut fresh = name.clone();
            fresh.extend_from_slice(b"_r");
            let mut n = nth;
            while xobjects.has(&[fresh.as_slice(), n.to_string().as_bytes()].concat()) {
                n += 1000;
            }
            fresh.extend_from_slice(n.to_string().as_bytes());
            xobjects.set(fresh.clone(), Object::Reference(doc.add_object(new_stream)));
            renames.insert(nth, fresh);
        }
    }
    // a name no longer drawn anywhere here comes off the list, or the
    // uncleaned original would stay in the file through it. This waits for the
    // second pass below: a picture that is lifted is not drawn here any more
    // either, and its name would keep the picture's bytes in the file for
    // nothing.
    // one more pass: the new names, and the pictures to draw elsewhere
    let edits = redact::StreamEdits {
        renames: &renames,
        image_names: &image_names,
        placements: walk.placements,
        used: &mut *walk.used,
        dropped: &dropped,
        drop_inline: walk.pictures,
        page_level: depth == 0,
    };
    let (rewritten, report) = redact::redact_stream_edits(data, &fonts, walk.rects, ctm, edits);
    out.placed += report.placed;
    // the first pass counted the ones under a redaction box; the rest were
    // deleted or replaced with Edit object
    let inline_dropped = report.removed_inline_images.saturating_sub(inline_removed);
    out.cleaned_images += inline_dropped;
    out.lifted_inline.extend(report.lifted_inline.iter().cloned());
    if depth == 0 {
        out.unclosed_saves = report.unclosed_saves;
    }
    // Pictures this stream drew and the page is now to draw at its top: the
    // name is resolved here, where the resources that hold the picture are
    // known, so the page gets the object itself rather than a name that means
    // something else (or nothing) among its own resources.
    let lifted: HashSet<usize> = report.lifted.iter().map(|(nth, _, _)| *nth).collect();
    for (_, name, matrix) in &report.lifted {
        if let Ok(Object::Reference(id)) = xobjects.get(name) {
            out.lifted.push((*id, *matrix));
        }
    }
    // A name nothing draws here any more goes: either the page draws that
    // picture in its own layer now, or it was taken out altogether, and either
    // way a name left behind would keep its bytes in the file for nothing.
    let mut dropped_name = false;
    for (name, _) in &report.drawn {
        let still_used = report.drawn.iter().enumerate().any(|(other, (n, _))| {
            n == name && !renames.contains_key(&other) && !lifted.contains(&other) && !dropped.contains(&other)
        });
        if !still_used && xobjects.has(name) {
            xobjects.remove(name);
            dropped_name = true;
        }
    }
    if renames.is_empty() && !dropped_name {
        return ((own_changed || report.placed + inline_dropped > 0 || !dropped.is_empty()).then_some(rewritten), None);
    }
    let mut new_resources = resources.clone();
    new_resources.set("XObject", xobjects);
    (Some(rewritten), Some(new_resources))
}
/// Whether two areas touch, however their corners were given.
fn overlaps(a: [f64; 4], b: [f64; 4]) -> bool {
    let (a, b) = (normalised(a), normalised(b));
    a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]
}

/// The resource names on this page (or in this form) that are pictures.
fn image_names(doc: &Document, resources: &Dictionary) -> HashSet<Vec<u8>> {
    let Some(xobjects) = dict_at(doc, resources, b"XObject") else { return HashSet::new() };
    xobjects
        .iter()
        .filter(|(_, obj)| {
            let Object::Reference(id) = obj else { return false };
            doc.get_object(*id)
                .and_then(Object::as_stream)
                .is_ok_and(|s| name_of(&s.dict, b"Subtype") == Some(b"Image".as_slice()))
        })
        .map(|(name, _)| name.clone())
        .collect()
}

/// A Form XObject drawn at `at`: redacted into a fresh copy, since the same
/// form may also be drawn on pages that aren't being redacted.
fn redact_form(
    doc: &mut Document,
    stream: &Stream,
    parent_resources: &Dictionary,
    walk: &mut Walk,
    at: Matrix,
    depth: usize,
    out: &mut PageOutcome,
) -> Option<Stream> {
    let matrix = numbers(doc, &stream.dict, b"Matrix")
        .filter(|m| m.len() == 6)
        .map(|m| [m[0], m[1], m[2], m[3], m[4], m[5]])
        .unwrap_or(IDENTITY);
    let ctm = mul(&matrix, &at);
    // a form that can't reach any box, and holds no picture to move, can be
    // left alone
    if let Some(b) = numbers(doc, &stream.dict, b"BBox").filter(|b| b.len() == 4) {
        let area = bounds(&ctm, b[0], b[1], b[2], b[3]);
        let wanted = walk.rects.iter().chain(walk.pictures.iter()).any(|r| r.overlaps(area))
            || walk.placements.iter().enumerate().any(|(i, p)| !walk.used[i] && overlaps(p.box4, area));
        if !wanted {
            return None;
        }
    }
    if depth >= MAX_DEPTH {
        out.problems.push("its content is nested too deeply to check".into());
        return None;
    }
    let Some(data) = decoded(stream) else {
        out.problems.push("part of its content is stored in a way InkLeaf can't read".into());
        return None;
    };
    let resources = dict_at(doc, &stream.dict, b"Resources").unwrap_or_else(|| parent_resources.clone());
    let (content, new_resources) = redact_content(doc, &data, &resources, walk, ctm, depth + 1, out);
    if content.is_none() && new_resources.is_none() {
        return None;
    }
    let mut dict = stream.dict.clone();
    dict.remove(b"Filter");
    dict.remove(b"DecodeParms");
    dict.remove(b"Length");
    if let Some(r) = new_resources {
        dict.set("Resources", r);
    }
    let mut fresh = Stream::new(dict, content.unwrap_or(data));
    let _ = fresh.compress();
    Some(fresh)
}

/// Colour components per pixel, for the colour spaces a picture can use.
fn components(doc: &Document, dict: &Dictionary) -> Option<usize> {
    if matches!(dict.get(b"ImageMask"), Ok(Object::Boolean(true))) {
        return Some(1);
    }
    if let Some(n) = channels(doc, dict) {
        return Some(n);
    }
    match resolve(doc, dict.get(b"ColorSpace").ok()?) {
        Object::Name(n) if n == b"DeviceCMYK" || n == b"CMYK" => Some(4),
        Object::Name(n) if n == b"DeviceRGB" || n == b"RGB" => Some(3),
        Object::Name(n) if n == b"DeviceGray" || n == b"G" => Some(1),
        Object::Array(a) => match a.first().and_then(|o| o.as_name().ok())? {
            b"Indexed" | b"I" | b"Separation" => Some(1),
            b"Lab" | b"CalRGB" => Some(3),
            b"CalGray" => Some(1),
            b"DeviceN" => Some(resolve(doc, a.get(1)?).as_array().ok()?.len()),
            b"ICCBased" => {
                let profile = resolve(doc, a.get(1)?).as_stream().ok()?;
                int(&profile.dict, b"N").map(|n| n as usize)
            }
            _ => None,
        },
        _ => None,
    }
}

fn invert(m: &Matrix) -> Option<Matrix> {
    let det = m[0] * m[3] - m[1] * m[2];
    if det.abs() < 1e-12 {
        return None;
    }
    Some([
        m[3] / det,
        -m[1] / det,
        -m[2] / det,
        m[0] / det,
        (m[2] * m[5] - m[3] * m[4]) / det,
        (m[1] * m[4] - m[0] * m[5]) / det,
    ])
}

/// Sets every pixel whose centre is under a box to zero. Which colour zero
/// is doesn't matter: the box is painted on top, and what was there is gone.
/// Returns how many pixels changed.
fn blank_pixels(pixels: &mut [u8], w: usize, h: usize, bits_per_pixel: usize, at: &Matrix, rects: &[Rect]) -> usize {
    let Some(back) = invert(at) else { return 0 };
    let row = (w * bits_per_pixel).div_ceil(8);
    let mut changed = 0;
    for r in rects {
        // the box in picture space, to only look at pixels near it
        let b = bounds(&back, r.x0, r.y0, r.x1, r.y1);
        let i0 = ((b[0] * w as f64).floor().max(0.0) as usize).min(w);
        let i1 = ((b[2] * w as f64).ceil().max(0.0) as usize).min(w);
        let j0 = (((1.0 - b[3]) * h as f64).floor().max(0.0) as usize).min(h);
        let j1 = (((1.0 - b[1]) * h as f64).ceil().max(0.0) as usize).min(h);
        for j in j0..j1 {
            let v = 1.0 - (j as f64 + 0.5) / h as f64;
            for i in i0..i1 {
                let (x, y) = apply(at, (i as f64 + 0.5) / w as f64, v);
                if !r.contains_point(x, y) {
                    continue;
                }
                let start = j * row * 8 + i * bits_per_pixel;
                for bit in start..start + bits_per_pixel {
                    pixels[bit / 8] &= !(0x80 >> (bit % 8));
                }
                changed += 1;
            }
        }
    }
    changed
}

/// A picture drawn at `at` that touches a box: a copy with the covered pixels
/// blanked. Its soft mask (transparency) is blanked too, as it holds the same
/// shapes.
fn clean_image(doc: &mut Document, stream: &Stream, rects: &[Rect], at: Matrix, out: &mut PageOutcome, with_mask: bool) -> Option<Stream> {
    let area = bounds(&at, 0.0, 0.0, 1.0, 1.0);
    if !rects.iter().any(|r| r.overlaps(area)) {
        return None;
    }
    let dict = &stream.dict;
    let fail = |out: &mut PageOutcome, why: &str| {
        out.problems.push(format!("a picture under a redaction box {why}"));
        None
    };
    let (Some(w), Some(h)) = (int(dict, b"Width"), int(dict, b"Height")) else {
        return fail(out, "has no size");
    };
    let (w, h) = (w.max(0) as usize, h.max(0) as usize);
    if w == 0 || h == 0 || w > 30000 || h > 30000 {
        return fail(out, "has a size InkLeaf can't handle");
    }
    let is_mask = matches!(dict.get(b"ImageMask"), Ok(Object::Boolean(true)));
    let bpc = if is_mask { 1 } else { int(dict, b"BitsPerComponent").unwrap_or(8) as usize };
    let Some(comps) = components(doc, dict) else {
        return fail(out, "uses colours InkLeaf can't edit");
    };
    if ![1, 2, 4, 8, 16].contains(&bpc) {
        return fail(out, "uses colours InkLeaf can't edit");
    }

    let fl = filters(dict);
    let (mut pixels, was_jpeg) = match fl.last().map(Vec::as_slice) {
        Some(b"DCTDecode") | Some(b"DCT") => {
            let Some(jpeg) = unwrap_layers(stream.content.clone(), &fl[..fl.len() - 1]) else {
                return fail(out, "couldn't be read");
            };
            let mut decoder = jpeg_decoder::Decoder::new(jpeg.as_slice());
            let Ok(pixels) = decoder.decode() else { return fail(out, "couldn't be read") };
            let Some(info) = decoder.info() else { return fail(out, "couldn't be read") };
            let got = match info.pixel_format {
                jpeg_decoder::PixelFormat::L8 => 1,
                jpeg_decoder::PixelFormat::RGB24 => 3,
                _ => return fail(out, "is a kind of JPEG InkLeaf can't edit"),
            };
            if got != comps || info.width as usize != w || info.height as usize != h {
                return fail(out, "is a kind of JPEG InkLeaf can't edit");
            }
            (pixels, true)
        }
        Some(b"CCITTFaxDecode") | Some(b"CCF") | Some(b"JBIG2Decode") | Some(b"JPXDecode") => {
            return fail(out, "is stored as fax, JBIG2 or JPEG 2000, which InkLeaf can't edit yet");
        }
        _ => match decoded(stream) {
            Some(p) => (p, false),
            None => return fail(out, "couldn't be read"),
        },
    };
    let bits_per_pixel = comps * bpc;
    if pixels.len() < (w * bits_per_pixel).div_ceil(8) * h {
        return fail(out, "is damaged");
    }
    let changed = blank_pixels(&mut pixels, w, h, bits_per_pixel, &at, rects);

    let mut new_dict = dict.clone();
    let mut mask_changed = false;
    if with_mask {
        if let Ok(Object::Reference(mask_id)) = dict.get(b"SMask") {
            let mask = doc.get_object(*mask_id).and_then(Object::as_stream).ok().cloned();
            if let Some(mask) = mask.and_then(|m| clean_image(doc, &m, rects, at, out, false)) {
                new_dict.set("SMask", Object::Reference(doc.add_object(mask)));
                mask_changed = true;
            }
        }
    }
    if changed == 0 && !mask_changed {
        return None;
    }
    if changed > 0 {
        out.cleaned_images += 1;
    }

    new_dict.remove(b"Length");
    new_dict.remove(b"DecodeParms");
    if was_jpeg {
        if let Some(jpeg) = encode_jpeg(&pixels, w, h, comps, 92) {
            new_dict.set("Filter", Object::Name(b"DCTDecode".to_vec()));
            let mut fresh = Stream::new(new_dict, jpeg);
            fresh.allows_compression = false;
            return Some(fresh);
        }
    }
    new_dict.remove(b"Filter");
    let mut fresh = Stream::new(new_dict, pixels);
    let _ = fresh.compress();
    Some(fresh)
}

fn annot_rect(doc: &Document, annot: &Dictionary) -> Option<[f64; 4]> {
    let r = numbers(doc, annot, b"Rect").filter(|r| r.len() == 4)?;
    Some([r[0].min(r[2]), r[1].min(r[3]), r[0].max(r[2]), r[1].max(r[3])])
}

/// Removes comments, links and form fields that touch a box, with their
/// pop-ups and replies. A form field goes from the form as well, along with
/// any parent field left with no boxes.
fn remove_annotations(doc: &mut Document, page: ObjectId, rects: &[Rect], out: &mut PageOutcome) {
    let Some(annots) = doc.get_dictionary(page).ok().and_then(|p| p.get(b"Annots").ok()).cloned() else { return };
    let list = resolve(doc, &annots).as_array().cloned().unwrap_or_default();
    let mut gone: HashSet<ObjectId> = HashSet::new();
    let mut direct_hits = 0;
    let mut kept = Vec::new();
    for entry in &list {
        let hit = match resolve(doc, entry) {
            Object::Dictionary(d) => annot_rect(doc, d).is_some_and(|area| rects.iter().any(|r| r.overlaps(area))),
            _ => false,
        };
        match (entry, hit) {
            (Object::Reference(id), true) => {
                gone.insert(*id);
            }
            (_, true) => direct_hits += 1,
            (_, false) => kept.push(entry.clone()),
        }
    }
    if direct_hits > 0 || !gone.is_empty() {
        // the page keeps only what's clear of the boxes; written in place, as
        // the list itself may be shared
        if let Ok(p) = doc.get_object_mut(page).and_then(Object::as_dict_mut) {
            p.set("Annots", Object::Array(kept));
        }
    }
    out.removed_annots += direct_hits;
    if gone.is_empty() {
        return;
    }
    out.removed_annots += gone.len();

    // pop-ups and replies of what's going
    loop {
        let more: Vec<ObjectId> = doc
            .objects
            .iter()
            .filter(|(id, _)| !gone.contains(id))
            .filter_map(|(id, o)| {
                let d = o.as_dict().ok()?;
                let parent = d.get(b"Parent").ok().and_then(|p| p.as_reference().ok());
                let reply_to = d.get(b"IRT").ok().and_then(|p| p.as_reference().ok());
                let popup_of_gone = name_of(d, b"Subtype") == Some(b"Popup") && parent.is_some_and(|p| gone.contains(&p));
                (popup_of_gone || reply_to.is_some_and(|r| gone.contains(&r))).then_some(*id)
            })
            .collect();
        if more.is_empty() {
            break;
        }
        gone.extend(more);
    }

    // cut them loose, then any form field left with no boxes, and so on up
    loop {
        for object in doc.objects.values_mut() {
            unlink(object, &gone, false);
        }
        let empty_fields: Vec<ObjectId> = doc
            .objects
            .iter()
            .filter(|(id, _)| !gone.contains(id))
            .filter_map(|(id, o)| {
                let d = o.as_dict().ok()?;
                let kids = d.get(b"Kids").ok()?.as_array().ok()?;
                (kids.is_empty() && (d.has(b"FT") || d.has(b"T"))).then_some(*id)
            })
            .collect();
        if empty_fields.is_empty() {
            break;
        }
        gone.extend(empty_fields);
    }
}

/// Tags around text that was cut lose their alt text and actual text.
fn strip_tag_text(doc: &mut Document, page: ObjectId, mcids: &[i64]) {
    if mcids.is_empty() {
        return;
    }
    let wanted: HashSet<i64> = mcids.iter().copied().collect();
    let holds = |k: &Object| -> bool {
        match k {
            Object::Integer(n) => wanted.contains(n),
            Object::Dictionary(d) => {
                d.get(b"MCID").ok().and_then(|m| m.as_i64().ok()).is_some_and(|n| wanted.contains(&n))
                    && d.get(b"Pg").ok().and_then(|p| p.as_reference().ok()).is_none_or(|p| p == page)
            }
            _ => false,
        }
    };
    let hits: Vec<ObjectId> = doc
        .objects
        .iter()
        .filter_map(|(id, o)| {
            let d = o.as_dict().ok()?;
            if d.get(b"Pg").ok().and_then(|p| p.as_reference().ok()).is_some_and(|p| p != page) {
                return None;
            }
            let k = d.get(b"K").ok()?;
            let found = match k {
                Object::Array(items) => items.iter().any(holds),
                other => holds(other),
            };
            found.then_some(*id)
        })
        .collect();
    for id in hits {
        if let Ok(d) = doc.get_object_mut(id).and_then(Object::as_dict_mut) {
            d.remove(b"Alt");
            d.remove(b"ActualText");
            d.remove(b"E");
        }
    }
}

/// The app draws its own marks into content streams labelled /InkLeafMarks,
/// and describes them on the page, so they can be edited when the file is
/// opened again. Redacting merges a page's content into one stream, which
/// would lose that label. So before redacting: if the app has read the marks
/// back in and will draw them again (`drop`), their old drawing goes;
/// otherwise the label goes, and they're redacted like the rest of the page.
pub fn settle_own_marks(doc: &mut Document, page: ObjectId, drop: bool) {
    let ids = doc.get_page_contents(page);
    let own: Vec<ObjectId> = ids
        .iter()
        .copied()
        .filter(|id| doc.get_object(*id).and_then(Object::as_stream).is_ok_and(|s| s.dict.has(b"InkLeafMarks")))
        .collect();
    if own.is_empty() {
        return;
    }
    if drop {
        let keep: Vec<Object> = ids.iter().filter(|id| !own.contains(id)).map(|id| Object::Reference(*id)).collect();
        if let Ok(p) = doc.get_object_mut(page).and_then(Object::as_dict_mut) {
            p.set("Contents", Object::Array(keep));
        }
    } else {
        for id in own {
            if let Ok(Object::Stream(s)) = doc.get_object_mut(id) {
                s.dict.remove(b"InkLeafMarks");
            }
        }
    }
}

/// Redacts everything on one page under `rects`.
pub fn redact_page(doc: &mut Document, page: ObjectId, rects: &[Rect]) -> PageOutcome {
    redact_page_edits(doc, page, &PageEdits { rects, ..PageEdits::default() })
}

/// Draws the page's moved pictures at the top of its content.
///
/// A picture the user moved is no longer drawn where the page drew it: it is
/// taken out of that stream (see redact.rs, the `Do` arm) and drawn here, in a
/// stream of its own at the end of the page's content. Being last means nothing
/// the page draws can cover the moved copy, and being outside every `q` the page
/// left open means no clip path around its old place reaches it either. The
/// bytes drawn are the page's own picture object, so nothing is recompressed.
fn lift_pictures(doc: &mut Document, page: ObjectId, lifted: &[(ObjectId, Matrix)], inline: &[(Vec<u8>, Matrix)], unclosed: usize) {
    if lifted.is_empty() && inline.is_empty() {
        return;
    }
    let mut resources = page_resources(doc, page);
    let mut xobjects = dict_at(doc, &resources, b"XObject").unwrap_or_default();
    let mut body = String::new();
    for _ in 0..unclosed {
        body.push_str("Q ");
    }
    for (nth, (id, matrix)) in lifted.iter().enumerate() {
        // a name of its own among the page's pictures: the one it had inside a
        // form means nothing here, and the page may already use it
        let mut name = format!("ImLift{nth}").into_bytes();
        let mut n = nth;
        while xobjects.has(&name) {
            n += 1000;
            name = format!("ImLift{n}").into_bytes();
        }
        xobjects.set(name.clone(), Object::Reference(*id));
        body.push_str("q ");
        body.push_str(&redact::fmt_matrix(matrix));
        body.push_str(" cm /");
        body.push_str(&String::from_utf8_lossy(&name));
        body.push_str(" Do Q\n");
    }
    resources.set("XObject", xobjects);
    if let Ok(p) = doc.get_object_mut(page).and_then(Object::as_dict_mut) {
        p.set("Resources", resources);
    }
    let mut body = body.into_bytes();
    for (raw, matrix) in inline {
        body.extend_from_slice(b"q ");
        body.extend_from_slice(redact::fmt_matrix(matrix).as_bytes());
        body.extend_from_slice(b" cm ");
        body.extend_from_slice(raw);
        body.extend_from_slice(b" Q\n");
    }
    append_content(doc, page, body);
}

/// Adds a content stream to the end of a page's content, where a PDF draws it
/// last.
fn append_content(doc: &mut Document, page: ObjectId, bytes: Vec<u8>) {
    let mut stream = Stream::new(Dictionary::new(), bytes);
    let _ = stream.compress();
    let id = doc.add_object(stream);
    let contents = doc
        .get_object(page)
        .and_then(Object::as_dict)
        .and_then(|d| d.get(b"Contents"))
        .cloned();
    let mut list: Vec<Object> = match contents {
        Ok(Object::Reference(r)) => match doc.get_object(r) {
            Ok(Object::Array(a)) => a.clone(),
            _ => vec![Object::Reference(r)],
        },
        Ok(Object::Array(a)) => a,
        _ => Vec::new(),
    };
    list.push(Object::Reference(id));
    if let Ok(p) = doc.get_object_mut(page).and_then(Object::as_dict_mut) {
        p.set("Contents", Object::Array(list));
    }
}

/// Everything one save changes in a page's own content.
#[derive(Default)]
pub struct PageEdits<'a> {
    /// Redaction boxes: whatever touches one goes, comments, links and form
    /// fields included.
    pub rects: &'a [Rect],
    /// Boxes round words that were edited, or words and shapes that were
    /// deleted. What the page draws there goes. Comments, links and form
    /// fields are objects of their own and stay (issue #68).
    pub edits: &'a [Rect],
    /// Boxes that take pictures out and leave everything else.
    pub pictures: &'a [Rect],
    /// Pictures to draw somewhere else.
    pub placements: &'a [Placement],
}

/// Takes out what's under the boxes and draws the placed pictures somewhere else.
pub fn redact_page_edits(doc: &mut Document, page: ObjectId, edits: &PageEdits) -> PageOutcome {
    let PageEdits { rects: erase, pictures, placements, .. } = *edits;
    let mut out = PageOutcome::default();
    if erase.is_empty() && edits.edits.is_empty() && pictures.is_empty() && placements.is_empty() {
        return out;
    }
    let all: Vec<Rect> = erase.iter().chain(edits.edits).copied().collect();
    let rects = all.as_slice();
    let mut used = vec![false; placements.len()];
    let resources = page_resources(doc, page);
    let content = doc.get_page_content(page);
    let (new_content, new_resources) = {
        let mut walk = Walk { rects, pictures, placements, used: &mut used };
        redact_content(doc, &content, &resources, &mut walk, IDENTITY, 0, &mut out)
    };

    if let Some(bytes) = new_content {
        let mut stream = Stream::new(Dictionary::new(), bytes);
        let _ = stream.compress();
        let id = doc.add_object(stream);
        if let Ok(p) = doc.get_object_mut(page).and_then(Object::as_dict_mut) {
            p.set("Contents", Object::Reference(id));
        }
    }
    if let Some(res) = new_resources {
        // set on the page itself, so pages sharing the old resources keep them
        if let Ok(p) = doc.get_object_mut(page).and_then(Object::as_dict_mut) {
            p.set("Resources", res);
        }
    }
    lift_pictures(doc, page, &out.lifted, &out.lifted_inline, out.unclosed_saves);
    remove_annotations(doc, page, erase, &mut out);
    let mcids = std::mem::take(&mut out.touched_mcids);
    strip_tag_text(doc, page, &mcids);
    if out.changed() {
        if let Ok(p) = doc.get_object_mut(page).and_then(Object::as_dict_mut) {
            // a little picture of the page as it was
            p.remove(b"Thumb");
        }
    }
    out.unplaced = placements.iter().enumerate().filter(|(i, _)| !used[*i]).map(|(_, p)| p.box4).collect();
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::dictionary;

    /// One page drawing the same form twice, once under the box and once
    /// below it, and a 10x10 grey picture half under the box.
    fn sample() -> (Document, ObjectId) {
        let mut doc = Document::with_version("1.7");
        let pages_id = doc.new_object_id();
        let font = doc.add_object(dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Courier" });
        let form = doc.add_object(Stream::new(
            dictionary! { "Type" => "XObject", "Subtype" => "Form", "BBox" => vec![0.into(), 0.into(), 300.into(), 50.into()],
                "Resources" => dictionary! { "Font" => dictionary! { "F1" => font } } },
            b"BT /F1 12 Tf 10 10 Td (SECRET) Tj ET".to_vec(),
        ));
        let image = doc.add_object(Stream::new(
            dictionary! { "Type" => "XObject", "Subtype" => "Image", "Width" => 10, "Height" => 10,
                "ColorSpace" => "DeviceGray", "BitsPerComponent" => 8 },
            vec![200u8; 100],
        ));
        let content = doc.add_object(Stream::new(
            dictionary! {},
            b"q 1 0 0 1 0 700 cm /Fm Do Q q 1 0 0 1 0 100 cm /Fm Do Q q 100 0 0 100 250 400 cm /Im Do Q".to_vec(),
        ));
        let page = doc.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages_id, "Contents" => content,
            "Resources" => dictionary! { "XObject" => dictionary! { "Fm" => form, "Im" => image } },
        });
        doc.objects.insert(pages_id, dictionary! { "Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1 }.into());
        let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", catalog);
        (doc, page)
    }

    fn texts(doc: &Document) -> String {
        let mut all = String::new();
        for o in doc.objects.values() {
            if let Ok(s) = o.as_stream() {
                all.push_str(&String::from_utf8_lossy(&decoded(s).unwrap_or_default()));
            }
        }
        all
    }

    #[test]
    fn a_form_is_cleaned_only_where_it_sits_under_the_box() {
        let (mut doc, page) = sample();
        let boxes = [Rect { x0: 0.0, y0: 690.0, x1: 400.0, y1: 760.0 }];
        let out = redact_page(&mut doc, page, &boxes);
        assert_eq!(out.removed_glyphs, 6);
        assert!(out.problems.is_empty());
        doc.prune_objects();
        // the copy below the box still says it, once; the one under the box doesn't
        assert_eq!(texts(&doc).matches("(SECRET)").count(), 1);
        let content = String::from_utf8(doc.get_page_content(page)).unwrap();
        assert!(content.contains("/Fm_r0 Do") && content.contains("/Fm Do"), "{content}");
    }

    #[test]
    fn a_picture_loses_only_the_pixels_under_the_box() {
        let (mut doc, page) = sample();
        // the picture spans x 250-350; the box takes its left half
        let boxes = [Rect { x0: 200.0, y0: 380.0, x1: 300.0, y1: 520.0 }];
        let out = redact_page(&mut doc, page, &boxes);
        assert_eq!(out.cleaned_images, 1);
        let res = page_resources(&doc, page);
        let xobjects = dict_at(&doc, &res, b"XObject").unwrap();
        assert!(!xobjects.has(b"Im"), "the uncleaned picture is off the page");
        let cleaned = doc.get_object(xobjects.get(b"Im_r2").unwrap().as_reference().unwrap()).unwrap().as_stream().unwrap();
        let pixels = decoded(cleaned).unwrap();
        for row in pixels.chunks(10) {
            assert_eq!(row, &[0, 0, 0, 0, 0, 200, 200, 200, 200, 200]);
        }
    }

    #[test]
    fn the_apps_own_marks_are_dropped_or_unlabelled_before_redacting() {
        let (mut doc, page) = sample();
        let base = doc.add_object(Stream::new(dictionary! {}, b"BT /F1 12 Tf 50 720 Td (SECRET) Tj ET".to_vec()));
        let marks = doc.add_object(Stream::new(dictionary! { "InkLeafMarks" => true }, b"0 0 1 rg 10 10 50 50 re f".to_vec()));
        doc.get_object_mut(page).unwrap().as_dict_mut().unwrap().set("Contents", vec![Object::Reference(base), Object::Reference(marks)]);

        let mut kept = doc.clone();
        settle_own_marks(&mut kept, page, false);
        assert_eq!(kept.get_page_contents(page), vec![base, marks]);
        assert!(!kept.get_object(marks).unwrap().as_stream().unwrap().dict.has(b"InkLeafMarks"));

        settle_own_marks(&mut doc, page, true);
        assert_eq!(doc.get_page_contents(page), vec![base]);
    }

    fn placement(area: [f64; 4], matrix: Matrix) -> Placement {
        Placement { box4: area, matrix }
    }

    /// Where the page draws a lifted picture: the `q ... cm` before its `Do`
    /// in the page's content, which is page space and nothing else.
    fn lifted_matrix(content: &str, nth: usize) -> Matrix {
        let at = content
            .find(&format!("/ImLift{nth} Do"))
            .unwrap_or_else(|| panic!("no lifted picture in {content:?}"));
        let start = content[..at].rfind("q ").expect("a q before the lift") + 2;
        let nums: Vec<f64> = content[start..at].split_whitespace().filter_map(|v| v.parse().ok()).collect();
        assert_eq!(nums.len(), 6, "{content:?}");
        [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]]
    }

    fn assert_matrix(actual: Matrix, wanted: Matrix, content: &str) {
        for i in 0..6 {
            assert!((actual[i] - wanted[i]).abs() < 1e-6, "{actual:?} should be {wanted:?} in {content:?}");
        }
    }

    #[test]
    fn a_picture_is_drawn_elsewhere_without_its_bytes_changing() {
        let (mut doc, page) = sample();
        let image_before = {
            let res = page_resources(&doc, page);
            let xobjects = dict_at(&doc, &res, b"XObject").unwrap();
            doc.get_object(xobjects.get(b"Im").unwrap().as_reference().unwrap()).unwrap().as_stream().unwrap().content.clone()
        };
        // it sits at 250 400 100x100 and should move to 0 600 100x100
        let moves = [placement([250.0, 400.0, 350.0, 500.0], [100.0, 0.0, 0.0, 100.0, 0.0, 600.0])];
        let out = redact_page_edits(&mut doc, page, &PageEdits { placements: &moves, ..PageEdits::default() });
        assert_eq!(out.placed, 1);
        assert!(out.unplaced.is_empty());
        assert_eq!(out.removed_glyphs, 0);
        let content = String::from_utf8(doc.get_page_content(page)).unwrap();
        // nothing is drawn where it was: no part of it stays behind
        assert!(!content.contains("/Im Do"), "{content}");
        // and it is drawn at 0 600 100x100, last, as a layer of its own
        assert_matrix(lifted_matrix(&content, 0), [100.0, 0.0, 0.0, 100.0, 0.0, 600.0], &content);
        assert!(content.trim_end().ends_with("cm /ImLift0 Do Q"), "{content}");
        // the picture itself is the same bytes, and the text is untouched
        let res = page_resources(&doc, page);
        let xobjects = dict_at(&doc, &res, b"XObject").unwrap();
        let lifted = xobjects.get(b"ImLift0").unwrap().as_reference().unwrap();
        let after = doc.get_object(lifted).unwrap().as_stream().unwrap().content.clone();
        assert_eq!(texts(&doc).matches("SECRET").count(), 1, "the words are still there");
        assert_eq!(image_before, after);
    }

    #[test]
    fn a_moved_picture_is_drawn_in_page_space_whatever_it_was_drawn_through() {
        let (mut doc, page) = sample();
        // drawn through a 50,20 shift, which the lifted copy must not inherit
        let content = doc.add_object(Stream::new(dictionary! {}, b"q 1 0 0 1 50 20 cm q 100 0 0 100 250 400 cm /Im Do Q Q".to_vec()));
        doc.get_object_mut(page).unwrap().as_dict_mut().unwrap().set("Contents", content);
        let moves = [placement([300.0, 420.0, 400.0, 520.0], [100.0, 0.0, 0.0, 100.0, 0.0, 600.0])];
        let out = redact_page_edits(&mut doc, page, &PageEdits { placements: &moves, ..PageEdits::default() });
        assert_eq!(out.placed, 1);
        let content = String::from_utf8(doc.get_page_content(page)).unwrap();
        assert!(!content.contains("/Im Do"), "{content}");
        assert_matrix(lifted_matrix(&content, 0), [100.0, 0.0, 0.0, 100.0, 0.0, 600.0], &content);
    }

    #[test]
    fn a_clipped_picture_is_drawn_outside_the_clip() {
        let (mut doc, page) = sample();
        // the picture sits inside a clip that cuts it down to 20x20, and the
        // page never closes the `q` that turned the clip on
        let content = doc.add_object(Stream::new(dictionary! {}, b"q 250 400 20 20 re W n q 100 0 0 100 250 400 cm /Im Do Q".to_vec()));
        doc.get_object_mut(page).unwrap().as_dict_mut().unwrap().set("Contents", content);
        let moves = [placement([250.0, 400.0, 350.0, 500.0], [100.0, 0.0, 0.0, 100.0, 0.0, 600.0])];
        let out = redact_page_edits(&mut doc, page, &PageEdits { placements: &moves, ..PageEdits::default() });
        assert_eq!(out.placed, 1);
        assert_eq!(out.unclosed_saves, 1);
        let content = String::from_utf8(doc.get_page_content(page)).unwrap();
        assert!(!content.contains("/Im Do"), "{content}");
        // the clip the page left on is turned off before the picture is drawn,
        // so not one edge of it is cut
        assert!(content.trim_end().ends_with("Q q 100 0 0 100 0 600 cm /ImLift0 Do Q"), "{content}");
    }

    #[test]
    fn a_placement_that_finds_no_picture_there_is_reported() {
        let (mut doc, page) = sample();
        let before = doc.get_page_content(page);
        let moves = [placement([0.0, 0.0, 10.0, 10.0], [100.0, 0.0, 0.0, 100.0, 0.0, 600.0])];
        let out = redact_page_edits(&mut doc, page, &PageEdits { placements: &moves, ..PageEdits::default() });
        assert_eq!(out.placed, 0);
        assert_eq!(out.unplaced.len(), 1);
        assert_eq!(before, doc.get_page_content(page), "nothing is written when nothing moved");
    }

    #[test]
    fn a_picture_inside_a_form_is_moved_where_the_form_is_drawn() {
        let (mut doc, page) = sample();
        // the form is drawn at 0,700 and 0,100; put a picture in it
        let image = {
            let res = page_resources(&doc, page);
            dict_at(&doc, &res, b"XObject").unwrap().get(b"Im").unwrap().as_reference().unwrap()
        };
        let form = doc.add_object(Stream::new(
            dictionary! { "Type" => "XObject", "Subtype" => "Form", "BBox" => vec![0.into(), 0.into(), 100.into(), 100.into()],
                "Resources" => dictionary! { "XObject" => dictionary! { "Im" => image } } },
            b"q 100 0 0 100 0 0 cm /Im Do Q".to_vec(),
        ));
        let content = doc.add_object(Stream::new(dictionary! {}, b"q 1 0 0 1 0 300 cm /Fm Do Q".to_vec()));
        {
            let page_dict = doc.get_object_mut(page).unwrap().as_dict_mut().unwrap();
            page_dict.set("Contents", content);
            page_dict.set("Resources", dictionary! { "XObject" => dictionary! { "Fm" => form } });
        }
        // inside the form it sits at 0,0 100x100; drawn at 0,300 that is 0 300 100 400
        let moves = [placement([0.0, 300.0, 100.0, 400.0], [100.0, 0.0, 0.0, 100.0, 200.0, 500.0])];
        let out = redact_page_edits(&mut doc, page, &PageEdits { placements: &moves, ..PageEdits::default() });
        assert_eq!(out.placed, 1, "the form is opened for a picture that has to move");
        // the page draws the picture itself now, above its own content
        let content = String::from_utf8(doc.get_page_content(page)).unwrap();
        assert_matrix(lifted_matrix(&content, 0), [100.0, 0.0, 0.0, 100.0, 200.0, 500.0], &content);
        // and the form was given a fresh copy that no longer draws it, so the
        // picture is gone from the form itself rather than moved inside it
        let res = page_resources(&doc, page);
        let xobjects = dict_at(&doc, &res, b"XObject").unwrap();
        let fresh = xobjects.iter().find(|(name, _)| name.starts_with(b"Fm")).map(|(_, o)| o.clone()).unwrap();
        let form_content = doc.get_object(fresh.as_reference().unwrap()).unwrap().as_stream().unwrap().decompressed_content().unwrap();
        let form_content = String::from_utf8(form_content).unwrap();
        assert!(!form_content.contains("/Im Do"), "{form_content}");
    }

    #[test]
    fn an_inline_picture_can_be_moved_and_deleted() {
        let inline = "q 0 0 5 5 re W n 100 0 0 100 250 400 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \u{1} EI Q";
        let with_inline = |content: &str| {
            let (mut doc, page) = sample();
            let content = doc.add_object(Stream::new(dictionary! {}, content.as_bytes().to_vec()));
            doc.get_object_mut(page).unwrap().as_dict_mut().unwrap().set("Contents", content);
            (doc, page)
        };
        let moves = [placement([250.0, 400.0, 350.0, 500.0], [100.0, 0.0, 0.0, 100.0, 0.0, 600.0])];

        // moved: drawn once, last, and outside the clip round its old place
        let (mut doc, page) = with_inline(inline);
        let out = redact_page_edits(&mut doc, page, &PageEdits { placements: &moves, ..PageEdits::default() });
        assert_eq!((out.placed, out.unplaced.len()), (1, 0));
        let content = String::from_utf8(doc.get_page_content(page)).unwrap();
        assert_eq!(content.matches("BI ").count(), 1, "{content}");
        assert!(content.contains("q 100 0 0 100 0 600 cm BI /W 1"), "{content}");

        // a stencil keeps the colour set before it, so it moves where it stands
        let (mut doc, page) = with_inline("q 1 0 0 rg 100 0 0 100 250 400 cm BI /W 1 /H 1 /IM true ID \u{1} EI Q");
        let out = redact_page_edits(&mut doc, page, &PageEdits { placements: &moves, ..PageEdits::default() });
        assert_eq!((out.placed, out.unplaced.len()), (1, 0));
        let content = String::from_utf8(doc.get_page_content(page)).unwrap();
        let (red, picture) = (content.find("1 0 0 rg").unwrap(), content.find("BI ").unwrap());
        assert!(red < picture && content[picture..].trim_end().ends_with("EI Q Q"), "{content}");

        // deleted with Edit object
        let (mut doc, page) = with_inline(inline);
        let gone = [Rect { x0: 250.0, y0: 400.0, x1: 350.0, y1: 500.0 }];
        let out = redact_page_edits(&mut doc, page, &PageEdits { pictures: &gone, ..PageEdits::default() });
        assert_eq!(out.cleaned_images, 1);
        assert!(!String::from_utf8(doc.get_page_content(page)).unwrap().contains("BI "));
    }

    #[test]
    fn a_picture_drawn_twice_in_one_place_moves_whole() {
        let (mut doc, page) = sample();
        let twice = b"q 100 0 0 100 250 400 cm /Im Do Q q 100 0 0 100 250 400 cm /Im Do Q q 50 0 0 50 0 0 cm /Im Do Q";
        let content = doc.add_object(Stream::new(dictionary! {}, twice.to_vec()));
        doc.get_object_mut(page).unwrap().as_dict_mut().unwrap().set("Contents", content);
        let moves = [placement([250.0, 400.0, 350.0, 500.0], [100.0, 0.0, 0.0, 100.0, 0.0, 600.0])];
        let out = redact_page_edits(&mut doc, page, &PageEdits { placements: &moves, ..PageEdits::default() });
        assert_eq!(out.placed, 1);
        let content = String::from_utf8(doc.get_page_content(page)).unwrap();
        // the copy drawn somewhere else on the page isn't touched
        assert_eq!(content.matches("/Im Do").count(), 1, "{content}");
        assert_eq!(content.matches("/ImLift0 Do").count(), 1, "{content}");
    }

    #[test]
    fn editing_words_keeps_the_link_over_them_and_redacting_does_not() {
        let with_link = || {
            let (mut doc, page) = sample();
            let link = doc.add_object(dictionary! { "Type" => "Annot", "Subtype" => "Link",
                "Rect" => vec![0.into(), 700.into(), 200.into(), 730.into()] });
            doc.get_object_mut(page).unwrap().as_dict_mut().unwrap().set("Annots", vec![Object::Reference(link)]);
            (doc, page)
        };
        let links = |doc: &Document, page| doc.get_dictionary(page).unwrap().get(b"Annots").unwrap().as_array().unwrap().len();
        let boxes = [Rect { x0: 0.0, y0: 690.0, x1: 400.0, y1: 760.0 }];

        let (mut doc, page) = with_link();
        let out = redact_page_edits(&mut doc, page, &PageEdits { edits: &boxes, ..PageEdits::default() });
        assert_eq!((out.removed_glyphs, out.removed_annots), (6, 0));
        assert_eq!(links(&doc, page), 1);

        let (mut doc, page) = with_link();
        let out = redact_page(&mut doc, page, &boxes);
        assert_eq!((out.removed_glyphs, out.removed_annots), (6, 1));
        assert_eq!(links(&doc, page), 0);
    }

    #[test]
    fn text_in_a_font_that_cant_be_measured_stops_the_redaction() {
        let (mut doc, page) = sample();
        let content = doc.add_object(Stream::new(dictionary! {}, b"BT /Missing 12 Tf 50 720 Td (SECRET) Tj ET".to_vec()));
        doc.get_object_mut(page).unwrap().as_dict_mut().unwrap().set("Contents", content);
        let near = redact_page(&mut doc, page, &[Rect { x0: 0.0, y0: 700.0, x1: 200.0, y1: 740.0 }]);
        assert_eq!(near.problems.len(), 1);
        let far = redact_page(&mut doc, page, &[Rect { x0: 0.0, y0: 0.0, x1: 200.0, y1: 40.0 }]);
        assert!(far.problems.is_empty());
    }
}
