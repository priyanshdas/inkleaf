// SPDX-License-Identifier: GPL-3.0-or-later
//! Digital signatures: the PDF side of them.
//!
//! A PDF signature is a signature dictionary whose /Contents holds a CMS
//! (PKCS #7) signature over the whole file except that /Contents string
//! itself. /ByteRange says which bytes are covered: everything before the
//! string and everything after it.
//!
//! Signing happens in two steps. `prepare` adds the signature (its field,
//! its widget on the page, its dictionary) as an incremental update after the
//! original bytes, with room for the signature left empty and /ByteRange
//! filled in. The app then works out the CMS signature over those bytes
//! (with the person's certificate, which never comes here) and writes it
//! into the room left for it. Nothing before the update changes, so earlier
//! signatures stay valid.
//!
//! An encrypted file gets its new objects encrypted like the rest, except
//! /Contents, which the standard keeps in the clear: it's written as a
//! placeholder name (names aren't encrypted) and swapped for the hex string
//! once the file is written.
//!
//! `signatures` reads the signatures already in a file, for checking.

use std::io::Write;

use flate2::write::ZlibEncoder;
use flate2::Compression;
use lopdf::{Dictionary, Document, IncrementalDocument, Object, ObjectId, Stream, StringFormat};
use serde::{Deserialize, Serialize};

use crate::{load, CoreResult};

/// What to sign, and how it shows.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignRequest {
    /// The signature field's full name: an empty one in the file to fill in,
    /// or the name for a new one.
    pub field: String,
    /// Zero-based page for a new field.
    #[serde(default)]
    pub page: usize,
    /// Where a new visible field goes, in PDF points: [x0, y0, x1, y1]. None
    /// makes an invisible signature (what an XFA form takes).
    #[serde(default)]
    pub rect: Option<[f64; 4]>,
    /// "D:20261202153000+05'30'"
    pub date: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub location: String,
    #[serde(default)]
    pub contact: String,
    /// Bytes to keep free for the CMS signature.
    pub size: usize,
    /// The picture shown in the field (its width and height in pixels; the
    /// RGBA pixels come separately).
    #[serde(default)]
    pub picture: Option<[u32; 2]>,
}

/// The prepared file's /ByteRange: the bytes the signature covers are
/// `[0, b)` and `[c, c + d)`; between them is the `<…>` hex string the
/// signature goes in, padded with zeros.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prepared {
    pub byte_range: [usize; 4],
}

const RANGE_PLACEHOLDER: &str = "[0 9999999999 9999999999 9999999999]";

/// A text string the PDF way: plain when it's printable ASCII, UTF-16 otherwise.
fn text(s: &str) -> Object {
    if s.bytes().all(|b| (0x20..0x7f).contains(&b)) {
        return Object::String(s.as_bytes().to_vec(), StringFormat::Literal);
    }
    let mut bytes = vec![0xfe, 0xff];
    for unit in s.encode_utf16() {
        bytes.extend_from_slice(&unit.to_be_bytes());
    }
    Object::String(bytes, StringFormat::Hexadecimal)
}

fn name(s: &str) -> Object {
    Object::Name(s.as_bytes().to_vec())
}

fn deflate(data: &[u8]) -> CoreResult<Vec<u8>> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(data).map_err(|e| e.to_string())?;
    encoder.finish().map_err(|e| e.to_string())
}

/// The field's look: the picture, stretched over the box.
fn appearance(update: &mut IncrementalDocument, w: f64, h: f64, picture: Option<([u32; 2], &[u8])>) -> CoreResult<ObjectId> {
    let mut resources = Dictionary::new();
    let mut content = String::new();
    if let Some(([pw, ph], rgba)) = picture {
        let pixels = (pw as usize) * (ph as usize);
        if rgba.len() != pixels * 4 {
            return Err("The signature's picture is the wrong size.".into());
        }
        let mut rgb = Vec::with_capacity(pixels * 3);
        let mut alpha = Vec::with_capacity(pixels);
        for px in rgba.as_chunks::<4>().0 {
            rgb.extend_from_slice(&px[..3]);
            alpha.push(px[3]);
        }
        let mut mask = Dictionary::new();
        mask.set("Type", name("XObject"));
        mask.set("Subtype", name("Image"));
        mask.set("Width", Object::Integer(pw as i64));
        mask.set("Height", Object::Integer(ph as i64));
        mask.set("ColorSpace", name("DeviceGray"));
        mask.set("BitsPerComponent", Object::Integer(8));
        mask.set("Filter", name("FlateDecode"));
        let mask_id = update.new_document.add_object(Stream::new(mask, deflate(&alpha)?));
        let mut image = Dictionary::new();
        image.set("Type", name("XObject"));
        image.set("Subtype", name("Image"));
        image.set("Width", Object::Integer(pw as i64));
        image.set("Height", Object::Integer(ph as i64));
        image.set("ColorSpace", name("DeviceRGB"));
        image.set("BitsPerComponent", Object::Integer(8));
        image.set("Filter", name("FlateDecode"));
        image.set("SMask", Object::Reference(mask_id));
        let image_id = update.new_document.add_object(Stream::new(image, deflate(&rgb)?));
        let mut xobjects = Dictionary::new();
        xobjects.set("Sig", Object::Reference(image_id));
        resources.set("XObject", Object::Dictionary(xobjects));
        content = format!("q {w:.3} 0 0 {h:.3} 0 0 cm /Sig Do Q");
    }
    let mut form = Dictionary::new();
    form.set("Type", name("XObject"));
    form.set("Subtype", name("Form"));
    form.set("BBox", Object::Array(vec![0.into(), 0.into(), Object::Real(w as f32), Object::Real(h as f32)]));
    form.set("Resources", Object::Dictionary(resources));
    Ok(update.new_document.add_object(Stream::new(form, content.into_bytes())))
}

/// A field's own name and its parents', joined with dots.
fn full_name(doc: &Document, dict: &Dictionary) -> String {
    let mut parts = Vec::new();
    let mut current = Some(dict.clone());
    let mut depth = 0;
    while let Some(d) = current.take() {
        if let Ok(Object::String(t, _)) = d.get(b"T") {
            parts.push(decode_text(t));
        }
        depth += 1;
        if depth > 32 {
            break;
        }
        if let Ok(Object::Reference(parent)) = d.get(b"Parent") {
            current = doc.get_dictionary(*parent).ok().cloned();
        }
    }
    parts.reverse();
    parts.join(".")
}

/// A PDF text string as Rust text: UTF-16 with its mark, UTF-8 with its mark, or PDFDocEncoding (close enough to Latin-1).
pub fn decode_text(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xfe, 0xff]) {
        let units: Vec<u16> = bytes[2..].as_chunks::<2>().0.iter().map(|c| u16::from_be_bytes(*c)).collect();
        return String::from_utf16_lossy(&units);
    }
    if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    bytes.iter().map(|&b| b as char).collect()
}

fn inherited<'a>(doc: &'a Document, dict: &'a Dictionary, key: &[u8]) -> Option<&'a Object> {
    let mut current = dict;
    for _ in 0..32 {
        if let Ok(v) = current.get(key) {
            return Some(v);
        }
        match current.get(b"Parent") {
            Ok(Object::Reference(p)) => current = doc.get_dictionary(*p).ok()?,
            _ => return None,
        }
    }
    None
}

/// Every terminal field, as (object id, full name), Kids followed.
fn terminal_fields(doc: &Document, fields: &[Object]) -> Vec<(ObjectId, String)> {
    let mut out = Vec::new();
    let mut stack: Vec<(Object, usize)> = fields.iter().rev().map(|f| (f.clone(), 0)).collect();
    while let Some((item, depth)) = stack.pop() {
        let Object::Reference(id) = item else { continue };
        let Ok(dict) = doc.get_dictionary(id) else { continue };
        // a field's kids are either more fields or just its widgets
        let kids: Vec<Object> = match dict.get(b"Kids") {
            Ok(Object::Array(k)) => k.clone(),
            Ok(Object::Reference(r)) => doc.get_object(*r).and_then(|o| o.as_array()).cloned().unwrap_or_default(),
            _ => Vec::new(),
        };
        let kid_fields: Vec<Object> = kids
            .iter()
            .filter(|k| matches!(k, Object::Reference(r) if doc.get_dictionary(*r).is_ok_and(|d| d.has(b"T"))))
            .cloned()
            .collect();
        if kid_fields.is_empty() || depth > 30 {
            out.push((id, full_name(doc, dict)));
        } else {
            for k in kid_fields.into_iter().rev() {
                stack.push((k, depth + 1));
            }
        }
    }
    out
}

fn is_signature_field(doc: &Document, dict: &Dictionary) -> bool {
    matches!(inherited(doc, dict, b"FT"), Some(Object::Name(n)) if n == b"Sig")
}

/// The widgets of a field: the field itself when they're merged, or its kids.
fn widgets_of(doc: &Document, id: ObjectId) -> Vec<ObjectId> {
    let Ok(dict) = doc.get_dictionary(id) else { return Vec::new() };
    if matches!(dict.get(b"Subtype"), Ok(Object::Name(n)) if n == b"Widget") {
        return vec![id];
    }
    match dict.get(b"Kids") {
        Ok(Object::Array(kids)) => kids.iter().filter_map(|k| k.as_reference().ok()).collect(),
        _ => Vec::new(),
    }
}

fn rect_of(dict: &Dictionary) -> Option<[f64; 4]> {
    let Ok(Object::Array(r)) = dict.get(b"Rect") else { return None };
    if r.len() != 4 {
        return None;
    }
    let mut v = [0.0; 4];
    for (i, n) in r.iter().enumerate() {
        v[i] = match n {
            Object::Integer(x) => *x as f64,
            Object::Real(x) => *x as f64,
            _ => return None,
        };
    }
    Some([v[0].min(v[2]), v[1].min(v[3]), v[0].max(v[2]), v[1].max(v[3])])
}

/// Where the catalog keeps the AcroForm: its own object, or inside the catalog.
struct FormHome {
    catalog_id: ObjectId,
    acro_form_id: Option<ObjectId>,
    acro_form: Dictionary,
    fields_id: Option<ObjectId>,
    fields: Vec<Object>,
}

fn form_home(doc: &Document) -> CoreResult<FormHome> {
    let catalog_id = doc.trailer.get(b"Root").and_then(|o| o.as_reference()).map_err(|_| "The PDF has no catalog.")?;
    let catalog = doc.get_dictionary(catalog_id).map_err(|_| "The PDF has no catalog.")?;
    let (acro_form_id, acro_form) = match catalog.get(b"AcroForm") {
        Ok(Object::Reference(id)) => (Some(*id), doc.get_dictionary(*id).cloned().unwrap_or_default()),
        Ok(Object::Dictionary(d)) => (None, d.clone()),
        _ => (None, Dictionary::new()),
    };
    let (fields_id, fields) = match acro_form.get(b"Fields") {
        Ok(Object::Reference(id)) => (Some(*id), doc.get_object(*id).and_then(|o| o.as_array()).cloned().unwrap_or_default()),
        Ok(Object::Array(a)) => (None, a.clone()),
        _ => (None, Vec::new()),
    };
    Ok(FormHome { catalog_id, acro_form_id, acro_form, fields_id, fields })
}

/// Adds the signature as an incremental update, with room for the CMS
/// signature left empty. `rgba` is the picture's pixels, if it has one.
pub fn prepare(bytes: &[u8], req: &SignRequest, rgba: &[u8]) -> CoreResult<(Vec<u8>, Prepared)> {
    let prev = load(bytes, None)?;
    if prev.is_encrypted() {
        return Err("This PDF is locked with a password.".into());
    }
    if req.size < 256 || req.size > 1_000_000 {
        return Err("The room for the signature is the wrong size.".into());
    }
    let home = form_home(&prev)?;
    let pages: Vec<ObjectId> = prev.get_pages().values().copied().collect();
    let existing = terminal_fields(&prev, &home.fields)
        .into_iter()
        .find(|(id, full)| full == &req.field && prev.get_dictionary(*id).is_ok_and(|d| is_signature_field(&prev, d)));
    if let Some((id, _)) = existing {
        if prev.get_dictionary(id).is_ok_and(|d| d.has(b"V")) {
            return Err("That signature field is already signed.".into());
        }
    }
    let picture = req.picture.map(|size| (size, rgba));
    let mut update = IncrementalDocument::create_from(bytes.to_vec(), prev);

    // the signature dictionary, with placeholders for /ByteRange and /Contents
    let placeholder = format!("InkLeafSignature{}", "0".repeat(req.size * 2 + 1 - "InkLeafSignature".len()));
    let mut sig = Dictionary::new();
    sig.set("Type", name("Sig"));
    sig.set("Filter", name("Adobe.PPKLite"));
    sig.set("SubFilter", name("ETSI.CAdES.detached"));
    sig.set("ByteRange", Object::Array(vec![0.into(), Object::Integer(9_999_999_999), Object::Integer(9_999_999_999), Object::Integer(9_999_999_999)]));
    sig.set("Contents", Object::Name(placeholder.as_bytes().to_vec()));
    sig.set("M", Object::String(req.date.as_bytes().to_vec(), StringFormat::Literal));
    if !req.name.is_empty() {
        sig.set("Name", text(&req.name));
    }
    if !req.reason.is_empty() {
        sig.set("Reason", text(&req.reason));
    }
    if !req.location.is_empty() {
        sig.set("Location", text(&req.location));
    }
    if !req.contact.is_empty() {
        sig.set("ContactInfo", text(&req.contact));
    }
    let mut app = Dictionary::new();
    app.set("Name", name("InkLeaf"));
    let mut build = Dictionary::new();
    build.set("App", Object::Dictionary(app));
    sig.set("Prop_Build", Object::Dictionary(build));
    let sig_id = update.new_document.add_object(sig);

    let mut acro_form = home.acro_form.clone();
    acro_form.set("SigFlags", Object::Integer(3));

    match existing {
        Some((field_id, _)) => {
            // an empty field the document already has: fill it in, drawn in its own box
            let prev = update.get_prev_documents();
            let mut field = prev.get_dictionary(field_id).map_err(|e| e.to_string())?.clone();
            let widgets = widgets_of(prev, field_id);
            let mut changed_widgets = Vec::new();
            for wid in widgets {
                if wid == field_id {
                    continue;
                }
                if let Ok(w) = prev.get_dictionary(wid) {
                    changed_widgets.push((wid, w.clone()));
                }
            }
            field.set("V", Object::Reference(sig_id));
            if let Some(r) = rect_of(&field).filter(|r| r[2] > r[0] && r[3] > r[1]) {
                let ap = appearance(&mut update, r[2] - r[0], r[3] - r[1], picture)?;
                let mut apd = Dictionary::new();
                apd.set("N", Object::Reference(ap));
                field.set("AP", Object::Dictionary(apd));
            }
            for (wid, mut w) in changed_widgets {
                if let Some(r) = rect_of(&w).filter(|r| r[2] > r[0] && r[3] > r[1]) {
                    let ap = appearance(&mut update, r[2] - r[0], r[3] - r[1], picture)?;
                    let mut apd = Dictionary::new();
                    apd.set("N", Object::Reference(ap));
                    w.set("AP", Object::Dictionary(apd));
                    update.new_document.set_object(wid, Object::Dictionary(w));
                }
            }
            update.new_document.set_object(field_id, Object::Dictionary(field));
        }
        None => {
            // a new field, merged with its widget, on the page asked for
            let page_id = *pages.get(req.page).ok_or("There's no such page.")?;
            // a dotted name is a field inside parent fields ("form1[0].Sign[0]",
            // as an XFA form names them): the parents the form has are used,
            // the others made
            let parts: Vec<&str> = req.field.split('.').filter(|p| !p.is_empty()).collect();
            let (leaf, parents) = parts.split_last().ok_or("The signature field needs a name.")?;
            let mut top_fields = home.fields.clone();
            let mut parent: Option<ObjectId> = None;
            for part in parents {
                let siblings = match parent {
                    None => top_fields.clone(),
                    Some(pid) => kids_of(&current_dict(&update, pid)?, update.get_prev_documents()),
                };
                let found = siblings.iter().find_map(|o| {
                    let id = o.as_reference().ok()?;
                    let d = current_dict(&update, id).ok()?;
                    let named = matches!(d.get(b"T"), Ok(Object::String(t, _)) if decode_text(t) == *part);
                    (named && (d.has(b"Kids") || !d.has(b"FT"))).then_some(id)
                });
                let id = match found {
                    Some(id) => id,
                    None => {
                        let mut d = Dictionary::new();
                        d.set("T", text(part));
                        d.set("Kids", Object::Array(Vec::new()));
                        if let Some(pid) = parent {
                            d.set("Parent", Object::Reference(pid));
                        }
                        let id = update.new_document.add_object(d);
                        attach(&mut update, id, parent, &mut top_fields)?;
                        id
                    }
                };
                parent = Some(id);
            }
            let mut field = Dictionary::new();
            field.set("Type", name("Annot"));
            field.set("Subtype", name("Widget"));
            field.set("FT", name("Sig"));
            field.set("T", text(leaf));
            if let Some(pid) = parent {
                field.set("Parent", Object::Reference(pid));
            }
            field.set("V", Object::Reference(sig_id));
            field.set("P", Object::Reference(page_id));
            match req.rect {
                Some(r) => {
                    let [x0, y0, x1, y1] = [r[0].min(r[2]), r[1].min(r[3]), r[0].max(r[2]), r[1].max(r[3])];
                    if x1 - x0 < 1.0 || y1 - y0 < 1.0 {
                        return Err("The signature box is too small.".into());
                    }
                    field.set("Rect", Object::Array(vec![Object::Real(x0 as f32), Object::Real(y0 as f32), Object::Real(x1 as f32), Object::Real(y1 as f32)]));
                    // printed, and locked
                    field.set("F", Object::Integer(4 | 128));
                    let ap = appearance(&mut update, x1 - x0, y1 - y0, picture)?;
                    let mut apd = Dictionary::new();
                    apd.set("N", Object::Reference(ap));
                    field.set("AP", Object::Dictionary(apd));
                }
                None => {
                    // invisible: no box on the page (an XFA form shows its own)
                    field.set("Rect", Object::Array(vec![0.into(), 0.into(), 0.into(), 0.into()]));
                    field.set("F", Object::Integer(2 | 128));
                }
            }
            let field_id = update.new_document.add_object(field);

            // on the page
            let prev = update.get_prev_documents();
            let mut page = prev.get_dictionary(page_id).map_err(|e| e.to_string())?.clone();
            match page.get(b"Annots") {
                Ok(Object::Reference(list_id)) => {
                    let list_id = *list_id;
                    let mut list = prev.get_object(list_id).and_then(|o| o.as_array()).cloned().unwrap_or_default();
                    list.push(Object::Reference(field_id));
                    update.new_document.set_object(list_id, Object::Array(list));
                }
                Ok(Object::Array(list)) => {
                    let mut list = list.clone();
                    list.push(Object::Reference(field_id));
                    page.set("Annots", Object::Array(list));
                    update.new_document.set_object(page_id, Object::Dictionary(page));
                }
                _ => {
                    page.set("Annots", Object::Array(vec![Object::Reference(field_id)]));
                    update.new_document.set_object(page_id, Object::Dictionary(page));
                }
            }

            // in the form's list of fields, or its parent's
            attach(&mut update, field_id, parent, &mut top_fields)?;
            if top_fields != home.fields {
                match home.fields_id {
                    Some(id) => update.new_document.set_object(id, Object::Array(top_fields)),
                    None => acro_form.set("Fields", Object::Array(top_fields)),
                }
            }
        }
    }

    match home.acro_form_id {
        Some(id) => update.new_document.set_object(id, Object::Dictionary(acro_form)),
        None => {
            let mut catalog = update.get_prev_documents().get_dictionary(home.catalog_id).map_err(|e| e.to_string())?.clone();
            catalog.set("AcroForm", Object::Dictionary(acro_form));
            update.new_document.set_object(home.catalog_id, Object::Dictionary(catalog));
        }
    }

    let mut out = Vec::new();
    update.save_to(&mut out).map_err(|e| format!("Couldn't write the PDF: {e}"))?;

    // the room for the signature: the placeholder name becomes a hex string of zeros
    let start = bytes.len();
    let token = format!("/{placeholder}");
    let at = find_once(&out[start..], token.as_bytes()).ok_or("Couldn't make room for the signature.")? + start;
    let hex = format!("<{}>", "0".repeat(req.size * 2));
    debug_assert_eq!(hex.len(), token.len());
    out[at..at + hex.len()].copy_from_slice(hex.as_bytes());
    let contents_start = at;
    let contents_end = at + hex.len();
    let byte_range = [0, contents_start, contents_end, out.len() - contents_end];

    // and /ByteRange, padded to the placeholder's length
    let range_at = find_once(&out[start..], RANGE_PLACEHOLDER.as_bytes()).ok_or("Couldn't write the signature's byte range.")? + start;
    let mut range = format!("[{} {} {} {}]", byte_range[0], byte_range[1], byte_range[2], byte_range[3]);
    if range.len() > RANGE_PLACEHOLDER.len() {
        return Err("The file is too big to sign.".into());
    }
    while range.len() < RANGE_PLACEHOLDER.len() {
        range.push(' ');
    }
    out[range_at..range_at + range.len()].copy_from_slice(range.as_bytes());

    Ok((out, Prepared { byte_range }))
}

/// A dictionary as the update has it now: changed in it already, or as the file has it.
fn current_dict(update: &IncrementalDocument, id: ObjectId) -> CoreResult<Dictionary> {
    if let Some(Object::Dictionary(d)) = update.new_document.objects.get(&id) {
        return Ok(d.clone());
    }
    update.get_prev_documents().get_dictionary(id).cloned().map_err(|e| e.to_string())
}

fn kids_of(dict: &Dictionary, doc: &Document) -> Vec<Object> {
    match dict.get(b"Kids") {
        Ok(Object::Array(k)) => k.clone(),
        Ok(Object::Reference(r)) => doc.get_object(*r).and_then(|o| o.as_array()).cloned().unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// Puts a field among its parent's kids, or the form's top-level fields.
fn attach(update: &mut IncrementalDocument, child: ObjectId, parent: Option<ObjectId>, top: &mut Vec<Object>) -> CoreResult<()> {
    match parent {
        None => top.push(Object::Reference(child)),
        Some(pid) => {
            let mut d = current_dict(update, pid)?;
            let mut kids = kids_of(&d, update.get_prev_documents());
            kids.push(Object::Reference(child));
            d.set("Kids", Object::Array(kids));
            update.new_document.set_object(pid, Object::Dictionary(d));
        }
    }
    Ok(())
}

fn find_once(hay: &[u8], needle: &[u8]) -> Option<usize> {
    let first = hay.windows(needle.len()).position(|w| w == needle)?;
    let again = hay[first + 1..].windows(needle.len()).any(|w| w == needle);
    if again {
        None
    } else {
        Some(first)
    }
}

/// One signature in a file, as read for checking.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureInfo {
    pub field: String,
    /// False for an empty signature field, waiting to be signed.
    pub signed: bool,
    /// "Sig" or "DocTimeStamp"
    pub kind: String,
    pub sub_filter: String,
    pub byte_range: Vec<i64>,
    /// The CMS signature, as hex, read from the file itself.
    pub contents: String,
    pub date: String,
    pub name: String,
    pub reason: String,
    pub location: String,
    /// Zero-based page of its widget, if it has one.
    pub page: Option<usize>,
    pub rect: Option<[f64; 4]>,
    /// A certifying signature (DocMDP): the author's, saying which changes are allowed after it.
    pub certifies: Option<i64>,
}

/// The signatures in a file, in the order its fields list them.
pub fn signatures(bytes: &[u8]) -> CoreResult<Vec<SignatureInfo>> {
    let doc = load(bytes, None)?;
    if doc.is_encrypted() {
        return Err("This PDF is locked with a password.".into());
    }
    let home = form_home(&doc)?;
    let mut page_of = std::collections::HashMap::new();
    for (index, page_id) in doc.get_pages().values().enumerate() {
        let Ok(page) = doc.get_dictionary(*page_id) else { continue };
        let annots = match page.get(b"Annots") {
            Ok(Object::Array(a)) => a.clone(),
            Ok(Object::Reference(r)) => doc.get_object(*r).and_then(|o| o.as_array()).cloned().unwrap_or_default(),
            _ => Vec::new(),
        };
        for a in annots {
            if let Object::Reference(id) = a {
                page_of.insert(id, index);
            }
        }
    }
    let plain = |d: &Dictionary, key: &[u8]| match d.get(key) {
        Ok(Object::String(s, _)) => decode_text(s),
        _ => String::new(),
    };
    let mut out = Vec::new();
    for (id, full) in terminal_fields(&doc, &home.fields) {
        let Ok(field) = doc.get_dictionary(id) else { continue };
        if !is_signature_field(&doc, field) {
            continue;
        }
        let sig = match field.get(b"V") {
            Ok(Object::Reference(r)) => doc.get_dictionary(*r).ok().cloned(),
            Ok(Object::Dictionary(d)) => Some(d.clone()),
            _ => None,
        };
        let widget = widgets_of(&doc, id).into_iter().next();
        let (page, rect) = match widget {
            Some(w) => (page_of.get(&w).copied(), doc.get_dictionary(w).ok().and_then(rect_of).filter(|r| r[2] > r[0] && r[3] > r[1])),
            None => (None, None),
        };
        let Some(sig) = sig else {
            // an empty field: where a signature can go
            out.push(SignatureInfo {
                field: full,
                signed: false,
                kind: String::new(),
                sub_filter: String::new(),
                byte_range: Vec::new(),
                contents: String::new(),
                date: String::new(),
                name: String::new(),
                reason: String::new(),
                location: String::new(),
                page,
                rect,
                certifies: None,
            });
            continue;
        };
        // in an encrypted file, lopdf gives up decrypting a signature
        // dictionary at its /Contents (which isn't encrypted), so its other
        // strings are read from the file and decrypted here
        let raw = match (field.get(b"V"), doc.encryption_state.as_ref()) {
            (Ok(Object::Reference(id)), Some(state)) => match doc.reference_table.get(id.0) {
                Some(lopdf::xref::XrefEntry::Normal { offset, .. }) => {
                    let mut found = raw_strings(bytes, *offset as usize);
                    for value in found.values_mut() {
                        let mut obj = Object::String(std::mem::take(value), StringFormat::Literal);
                        if lopdf::encryption::decrypt_object(state, *id, &mut obj).is_ok() {
                            if let Object::String(clear, _) = obj {
                                *value = clear;
                            }
                        }
                    }
                    Some(found)
                }
                _ => None,
            },
            _ => None,
        };
        let string = |d: &Dictionary, key: &[u8]| match raw.as_ref().and_then(|r| r.get(key)) {
            Some(v) => decode_text(v),
            None => plain(d, key),
        };
        let byte_range: Vec<i64> = match sig.get(b"ByteRange") {
            Ok(Object::Array(a)) => a.iter().filter_map(|n| n.as_i64().ok()).collect(),
            _ => Vec::new(),
        };
        // /Contents straight from the file: it isn't encrypted even when the file is
        let mut contents = String::new();
        if byte_range.len() == 4 && byte_range.iter().all(|n| *n >= 0) {
            let (from, to) = ((byte_range[0] + byte_range[1]) as usize, byte_range[2] as usize);
            if from < to && to <= bytes.len() {
                let region = &bytes[from..to];
                let first = region.iter().position(|b| !b.is_ascii_whitespace()).map(|i| region[i]);
                contents = if first != Some(b'<') && first != Some(b'(') {
                    String::new()
                } else if first == Some(b'(') {
                    // the standard wants hex, but a literal string turns up in files other tools rewrote
                    let mut lexer = crate::lexer::Lexer::new(region);
                    match lexer.next_token().map(|t| t.token) {
                        Some(crate::lexer::Token::Str(raw)) => raw.iter().map(|b| format!("{b:02x}")).collect(),
                        _ => String::new(),
                    }
                } else {
                    region.iter().filter(|b| b.is_ascii_hexdigit()).map(|&b| b as char).collect()
                };
            }
        }
        if contents.is_empty() {
            // /ByteRange doesn't point at the signature (the file was rewritten
            // after it was signed): read it from the dictionary instead, so the
            // check can say the file changed rather than that it's unreadable
            let raw_contents = raw.as_ref().and_then(|r| r.get(b"Contents".as_slice()).cloned());
            let value = raw_contents.or_else(|| match sig.get(b"Contents") {
                Ok(Object::String(v, _)) if doc.encryption_state.is_none() => Some(v.clone()),
                _ => None,
            });
            if let Some(v) = value {
                contents = v.iter().map(|b| format!("{b:02x}")).collect();
            }
        }
        let certifies = match sig.get(b"Reference") {
            Ok(Object::Array(refs)) => refs.iter().find_map(|r| {
                let d = match r {
                    Object::Reference(id) => doc.get_dictionary(*id).ok()?,
                    Object::Dictionary(d) => d,
                    _ => return None,
                };
                if !matches!(d.get(b"TransformMethod"), Ok(Object::Name(n)) if n == b"DocMDP") {
                    return None;
                }
                let params = match d.get(b"TransformParams") {
                    Ok(Object::Dictionary(p)) => Some(p.clone()),
                    Ok(Object::Reference(r)) => doc.get_dictionary(*r).ok().cloned(),
                    _ => None,
                };
                Some(params.and_then(|p| p.get(b"P").ok().and_then(|v| v.as_i64().ok())).unwrap_or(2))
            }),
            _ => None,
        };
        let name_of = |key: &[u8]| match sig.get(key) {
            Ok(Object::Name(n)) => String::from_utf8_lossy(n).into_owned(),
            _ => String::new(),
        };
        out.push(SignatureInfo {
            field: full,
            signed: true,
            kind: name_of(b"Type"),
            sub_filter: name_of(b"SubFilter"),
            byte_range,
            contents,
            date: string(&sig, b"M"),
            name: string(&sig, b"Name"),
            reason: string(&sig, b"Reason"),
            location: string(&sig, b"Location"),
            page,
            rect,
            certifies,
        });
    }
    Ok(out)
}

/// The strings directly in the dictionary of the object at `offset`, as
/// written in the file (still encrypted, if the file is), by key.
fn raw_strings(bytes: &[u8], offset: usize) -> std::collections::HashMap<Vec<u8>, Vec<u8>> {
    use crate::lexer::{Lexer, Token};
    let mut out = std::collections::HashMap::new();
    let Some(rest) = bytes.get(offset..) else { return out };
    let mut lexer = Lexer::new(rest);
    let mut depth = 0usize;
    let mut key: Option<Vec<u8>> = None;
    let mut started = false;
    while let Some(t) = lexer.next_token() {
        match t.token {
            Token::DictStart => {
                depth += 1;
                started = true;
                key = None;
            }
            Token::DictEnd => {
                depth = depth.saturating_sub(1);
                if started && depth == 0 {
                    break;
                }
            }
            Token::Operator(op) if op == "endobj" || op == "stream" => break,
            Token::Name(n) if depth == 1 && key.is_none() => key = Some(n),
            Token::Str(v) if depth == 1 => {
                if let Some(k) = key.take() {
                    out.insert(k, v);
                }
            }
            _ if depth == 1 => key = None,
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::dictionary;

    fn one_page_pdf() -> Vec<u8> {
        let mut doc = Document::with_version("1.7");
        let pages_id = doc.new_object_id();
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        });
        doc.objects.insert(pages_id, Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![page_id.into()],
            "Count" => 1,
        }));
        let catalog_id = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", catalog_id);
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    fn request(rect: Option<[f64; 4]>) -> SignRequest {
        SignRequest {
            field: "Signature1".into(),
            page: 0,
            rect,
            date: "D:20261202120000Z".into(),
            name: "Zoë Signer".into(),
            reason: "I agree".into(),
            location: String::new(),
            contact: String::new(),
            size: 4096,
            picture: Some([2, 1]),
        }
    }

    #[test]
    fn leaves_room_for_the_signature_and_covers_everything_else() {
        let original = one_page_pdf();
        let (out, prepared) = prepare(&original, &request(Some([50.0, 50.0, 250.0, 120.0])), &[255, 0, 0, 255, 0, 0, 255, 128]).unwrap();
        assert!(out.starts_with(&original), "the original bytes stay as they were");
        let [a, b, c, d] = prepared.byte_range;
        assert_eq!(a, 0);
        assert_eq!(out[b], b'<');
        assert_eq!(out[c - 1], b'>');
        assert_eq!(c - b, 4096 * 2 + 2);
        assert!(out[b + 1..c - 1].iter().all(|&x| x == b'0'));
        assert_eq!(c + d, out.len());
        // /ByteRange in the file says the same
        let text = String::from_utf8_lossy(&out);
        assert!(text.contains(&format!("/ByteRange[0 {b} {c} {d}]")), "{}", &text[original.len()..]);

        let back = signatures(&out).unwrap();
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].field, "Signature1");
        assert_eq!(back[0].name, "Zoë Signer");
        assert_eq!(back[0].page, Some(0));
        assert_eq!(back[0].contents.len(), 4096 * 2);
        assert_eq!(back[0].sub_filter, "ETSI.CAdES.detached");
    }

    #[test]
    fn an_invisible_signature_has_an_empty_box() {
        let (out, _) = prepare(&one_page_pdf(), &request(None), &[0; 8]).unwrap();
        let back = signatures(&out).unwrap();
        assert_eq!(back.len(), 1);
        assert!(back[0].rect.is_none());
    }

    #[test]
    fn an_empty_field_is_listed_and_then_signed_in_place() {
        // a visible signature field with nothing in it yet
        let (signed, _) = prepare(&one_page_pdf(), &request(Some([50.0, 50.0, 250.0, 120.0])), &[0; 8]).unwrap();
        let mut doc = Document::load_mem(&signed).unwrap();
        let field_id = doc.objects.iter().find(|(_, o)| o.as_dict().is_ok_and(|d| d.has(b"FT"))).map(|(id, _)| *id).unwrap();
        doc.get_dictionary_mut(field_id).unwrap().remove(b"V");
        doc.get_dictionary_mut(field_id).unwrap().set("T", Object::string_literal("Empty"));
        let mut empty = Vec::new();
        doc.save_to(&mut empty).unwrap();
        let listed = signatures(&empty).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(!listed[0].signed);
        assert_eq!(listed[0].rect, Some([50.0, 50.0, 250.0, 120.0]));

        let mut req = request(None);
        req.field = "Empty".into();
        let (out, _) = prepare(&empty, &req, &[0; 8]).unwrap();
        let back = signatures(&out).unwrap();
        assert_eq!(back.len(), 1, "signed in the field it had, not a new one");
        assert!(back[0].signed);
        assert!(back[0].rect.is_some());
    }

    #[test]
    fn a_dotted_name_makes_parent_fields() {
        let mut req = request(None);
        req.field = "form1[0].Page1[0].Sign[0]".into();
        let (out, _) = prepare(&one_page_pdf(), &req, &[0; 8]).unwrap();
        let back = signatures(&out).unwrap();
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].field, "form1[0].Page1[0].Sign[0]");
        let doc = Document::load_mem(&out).unwrap();
        // no part of a name has a dot in it
        for obj in doc.objects.values() {
            if let Ok(d) = obj.as_dict() {
                if let Ok(Object::String(t, _)) = d.get(b"T") {
                    assert!(!t.contains(&b'.'), "{}", String::from_utf8_lossy(t));
                }
            }
        }
    }

    #[test]
    fn a_second_signature_keeps_the_first_one_s_bytes() {
        let (first, _) = prepare(&one_page_pdf(), &request(None), &[0; 8]).unwrap();
        let mut second_req = request(Some([10.0, 10.0, 100.0, 50.0]));
        second_req.field = "Signature2".into();
        let (second, _) = prepare(&first, &second_req, &[0; 8]).unwrap();
        assert!(second.starts_with(&first));
        assert_eq!(signatures(&second).unwrap().len(), 2);
        // the first field can't be signed twice
        assert!(prepare(&second, &request(None), &[0; 8]).is_err());
    }
}
