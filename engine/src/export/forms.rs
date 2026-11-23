// SPDX-License-Identifier: GPL-3.0-or-later
//! Forms: filling in the fields a PDF already has, and turning fields
//! designed in InkLeaf into real, fillable ones. The port of fillForms and
//! createFields in 3.x's exporter.ts.
//!
//! Every field gets a fresh appearance (what it looks like with its value),
//! drawn with the same text code as the rest of the page, so a filled-in
//! value in Hindi or Arabic shows correctly in any reader.

use super::text::{draw_text, Frame, Writer};
use super::{n3, pdf_text, Canvas};
use crate::model::{Field, FieldKind, FontFamily, FormValue, Forms, TextAlign, TextStyle};
use crate::text::{self, LINE_HEIGHT};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream};
use std::collections::{BTreeMap, HashSet};
use std::fmt::Write as _;

// field flags (PDF 32000-1, 12.7.3 and 12.7.4)
const REQUIRED: i64 = 1 << 1;
const MULTILINE: i64 = 1 << 12;
const RADIO: i64 = 1 << 15;
const PUSHBUTTON: i64 = 1 << 16;
const COMBO: i64 = 1 << 17;

/// Space between a field's edge and its text, in points.
const PAD: f64 = 2.0;

fn resolve<'a>(doc: &'a Document, o: &'a Object) -> &'a Object {
    match o {
        Object::Reference(id) => doc.get_object(*id).unwrap_or(o),
        other => other,
    }
}

/// A field attribute, looked up on the node or inherited from its parents.
fn inherited(doc: &Document, node: ObjectId, key: &[u8]) -> Option<Object> {
    let mut id = node;
    for _ in 0..32 {
        let dict = doc.get_dictionary(id).ok()?;
        if let Ok(v) = dict.get(key) {
            return Some(resolve(doc, v).clone());
        }
        id = dict.get(b"Parent").and_then(Object::as_reference).ok()?;
    }
    None
}

fn text_of(o: &Object) -> Option<String> {
    let Object::String(bytes, _) = o else { return None };
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
        Some(String::from_utf16_lossy(&units))
    } else {
        // PDFDocEncoding matches Latin-1 for everything forms use in practice
        Some(bytes.iter().map(|b| *b as char).collect())
    }
}

/// A terminal field: one value, shown by one or more widgets.
struct FieldNode {
    id: ObjectId,
    widgets: Vec<ObjectId>,
}

/// Every terminal field in the form, by full name ("address.street").
fn fields(doc: &Document, acroform: &Dictionary) -> BTreeMap<String, FieldNode> {
    fn walk(doc: &Document, id: ObjectId, parent: &str, out: &mut BTreeMap<String, FieldNode>, depth: usize) {
        if depth > 32 {
            return;
        }
        let Ok(dict) = doc.get_dictionary(id) else { return };
        let own = dict.get(b"T").ok().and_then(|t| text_of(resolve(doc, t)));
        let name = match (&own, parent.is_empty()) {
            (Some(own), true) => own.clone(),
            (Some(own), false) => format!("{parent}.{own}"),
            (None, _) => parent.to_string(),
        };
        let kids: Vec<ObjectId> = match dict.get(b"Kids").map(|k| resolve(doc, k)) {
            Ok(Object::Array(a)) => a.iter().filter_map(|k| k.as_reference().ok()).collect(),
            _ => Vec::new(),
        };
        // kids without names of their own are this field's widgets
        let named_kids: Vec<ObjectId> = kids.iter().copied().filter(|k| doc.get_dictionary(*k).is_ok_and(|d| d.has(b"T"))).collect();
        if named_kids.is_empty() {
            let widgets = if kids.is_empty() { vec![id] } else { kids };
            out.insert(name, FieldNode { id, widgets });
        } else {
            for kid in named_kids {
                walk(doc, kid, &name, out, depth + 1);
            }
        }
    }
    let mut out = BTreeMap::new();
    if let Ok(Object::Array(list)) = acroform.get(b"Fields") {
        for f in list.iter().filter_map(|f| f.as_reference().ok()) {
            walk(doc, f, "", &mut out, 0);
        }
    }
    out
}

/// The AcroForm dictionary's id, made indirect if it was written inline,
/// or made from scratch when `create` is set.
fn acroform_id(doc: &mut Document, create: bool) -> Option<ObjectId> {
    let catalog = doc.catalog().ok()?;
    match catalog.get(b"AcroForm") {
        Ok(Object::Reference(id)) => Some(*id),
        Ok(Object::Dictionary(d)) => {
            let d = d.clone();
            let id = doc.add_object(d);
            doc.catalog_mut().ok()?.set("AcroForm", id);
            Some(id)
        }
        _ if create => {
            let id = doc.add_object(dictionary! { "Fields" => Vec::<Object>::new() });
            doc.catalog_mut().ok()?.set("AcroForm", id);
            Some(id)
        }
        _ => None,
    }
}

// --- appearances ---------------------------------------------------------------------

/// A widget's box in its own upright frame, and how that frame is turned
/// onto the page (/MK /R, in degrees counter-clockwise).
fn widget_frame(doc: &Document, widget: ObjectId) -> (f64, f64, i64) {
    let Ok(dict) = doc.get_dictionary(widget) else { return (0.0, 0.0, 0) };
    let num = |o: &Object| match resolve(doc, o) {
        Object::Integer(i) => *i as f64,
        Object::Real(r) => *r as f64,
        _ => 0.0,
    };
    let (w, h) = match dict.get(b"Rect").map(|r| resolve(doc, r)) {
        Ok(Object::Array(r)) if r.len() == 4 => ((num(&r[2]) - num(&r[0])).abs(), (num(&r[3]) - num(&r[1])).abs()),
        _ => (0.0, 0.0),
    };
    let turn = match dict.get(b"MK").map(|m| resolve(doc, m)) {
        Ok(Object::Dictionary(mk)) => mk.get(b"R").ok().map(&num).unwrap_or(0.0) as i64,
        _ => 0,
    }
    .rem_euclid(360);
    if turn % 180 == 90 { (h, w, turn) } else { (w, h, turn) }
}

/// Colours from a widget's /MK entry (BG background, BC border), as RGB.
fn mk_colour(doc: &Document, widget: ObjectId, key: &[u8]) -> Option<[f64; 3]> {
    let mk = match doc.get_dictionary(widget).ok()?.get(b"MK").ok().map(|m| resolve(doc, m))? {
        Object::Dictionary(d) => d.clone(),
        _ => return None,
    };
    let Ok(Object::Array(c)) = mk.get(key).map(|c| resolve(doc, c)) else { return None };
    let n: Vec<f64> = c.iter().filter_map(|v| match v {
        Object::Integer(i) => Some(*i as f64),
        Object::Real(r) => Some(*r as f64),
        _ => None,
    }).collect();
    match n.len() {
        1 => Some([n[0]; 3]),
        3 => Some([n[0], n[1], n[2]]),
        // CMYK, roughly
        4 => Some([(1.0 - n[0]) * (1.0 - n[3]), (1.0 - n[1]) * (1.0 - n[3]), (1.0 - n[2]) * (1.0 - n[3])]),
        _ => None,
    }
}

fn hex([r, g, b]: [f64; 3]) -> String {
    format!("#{:02x}{:02x}{:02x}", (r * 255.0).round() as u8, (g * 255.0).round() as u8, (b * 255.0).round() as u8)
}

/// Starts a field appearance: background and border, as /MK asks.
fn frame_canvas(doc: &Document, widget: ObjectId, w: f64, h: f64) -> Canvas {
    let mut canvas = Canvas::default();
    if let Some(bg) = mk_colour(doc, widget, b"BG") {
        canvas.fill_colour(&hex(bg));
        let _ = writeln!(canvas.ops, "0 0 {} {} re f", n3(w), n3(h));
    }
    if let Some(bc) = mk_colour(doc, widget, b"BC") {
        canvas.stroke_colour(&hex(bc));
        let _ = writeln!(canvas.ops, "1 w 0.5 0.5 {} {} re S", n3(w - 1.0), n3(h - 1.0));
    }
    canvas
}

/// Wraps a drawing into a form XObject the size of the widget, turned to fit it.
fn appearance(out: &mut Document, canvas: Canvas, w: f64, h: f64, turn: i64) -> ObjectId {
    let matrix: [f64; 6] = match turn {
        90 => [0.0, 1.0, -1.0, 0.0, h, 0.0],
        180 => [-1.0, 0.0, 0.0, -1.0, w, h],
        270 => [0.0, -1.0, 1.0, 0.0, 0.0, w],
        _ => [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
    };
    let dict = dictionary! {
        "Type" => "XObject",
        "Subtype" => "Form",
        "BBox" => vec![0.into(), 0.into(), Object::Real(w as f32), Object::Real(h as f32)],
        "Matrix" => matrix.iter().map(|v| Object::Real(*v as f32)).collect::<Vec<_>>(),
        "Resources" => canvas.resources(),
    };
    let mut stream = Stream::new(dict, canvas.ops.into_bytes());
    let _ = stream.compress();
    out.add_object(stream)
}

/// Font, size and colour from a default-appearance string ("/Helv 12 Tf 0 g").
struct Da {
    font: FontFamily,
    bold: bool,
    size: f64,
    colour: String,
}

fn parse_da(da: &str) -> Da {
    let words: Vec<&str> = da.split_whitespace().collect();
    let mut out = Da { font: FontFamily::Sans, bold: false, size: 0.0, colour: "#000000".into() };
    let num = |s: &str| s.parse::<f64>().unwrap_or(0.0);
    for (i, w) in words.iter().enumerate() {
        match *w {
            "Tf" if i >= 2 => {
                let name = words[i - 2].trim_start_matches('/').to_ascii_lowercase();
                out.font = if name.contains("cour") {
                    FontFamily::Mono
                } else if name.starts_with("ti") || name.contains("times") {
                    FontFamily::Serif
                } else {
                    FontFamily::Sans
                };
                out.bold = name.contains("bo");
                out.size = num(words[i - 1]);
            }
            "g" if i >= 1 => out.colour = hex([num(words[i - 1]).clamp(0.0, 1.0); 3]),
            "rg" if i >= 3 => out.colour = hex([num(words[i - 3]), num(words[i - 2]), num(words[i - 1])].map(|v| v.clamp(0.0, 1.0))),
            _ => {}
        }
    }
    out
}

fn style_for(da: &Da, text: &str, size: f64) -> TextStyle {
    TextStyle {
        text: text.to_string(),
        size,
        font: da.font,
        family: None,
        bold: da.bold,
        italic: false,
        underline: None,
        color: da.colour.clone(),
        background: None,
        align: None,
        opacity: None,
    }
}

/// Breaks text into lines that fit `width`, at spaces where it can.
fn wrap(da: &Da, value: &str, size: f64, width: f64) -> Vec<String> {
    let fits = |line: &str| text::line_width(&style_for(da, line, size), line, size) <= width;
    let mut lines = Vec::new();
    for paragraph in value.split('\n') {
        let mut line = String::new();
        for word in paragraph.split(' ') {
            let tried = if line.is_empty() { word.to_string() } else { format!("{line} {word}") };
            if fits(&tried) || line.is_empty() {
                line = tried;
            } else {
                lines.push(std::mem::take(&mut line));
                line = word.to_string();
            }
        }
        lines.push(line);
    }
    lines
}

/// Draws a text or combo field's value: one line centred top to bottom, or
/// wrapped lines from the top for a multi-line field. A size of 0 means
/// "as big as fits", as the PDF format says.
#[allow(clippy::too_many_arguments)]
fn draw_value(canvas: &mut Canvas, out: &mut Document, writer: &mut Writer, da: &Da, value: &str, align: i64, multiline: bool, w: f64, h: f64) {
    let room = (w - 2.0 * PAD).max(1.0);
    let (lines, size) = if multiline {
        let mut size = if da.size > 0.0 { da.size } else { 12.0 };
        let mut lines = wrap(da, value, size, room);
        while da.size <= 0.0 && size > 4.0 && lines.len() as f64 * size * LINE_HEIGHT > h - 2.0 * PAD {
            size *= 0.9;
            lines = wrap(da, value, size, room);
        }
        (lines, size)
    } else {
        let line = value.replace(['\n', '\r'], " ");
        let mut size = if da.size > 0.0 { da.size } else { ((h - 2.0 * PAD) / LINE_HEIGHT).min(12.0) };
        if da.size <= 0.0 {
            let width = text::line_width(&style_for(da, &line, size), &line, size);
            if width > room {
                size *= room / width;
            }
            size = size.max(4.0);
        }
        (vec![line], size)
    };

    let top = if multiline { h - PAD } else { (h + size * LINE_HEIGHT) / 2.0 };
    let _ = writeln!(canvas.ops, "/Tx BMC\nq {} {} {} {} re W n", n3(PAD - 1.0), n3(PAD - 1.0), n3(w - 2.0 * PAD + 2.0), n3(h - 2.0 * PAD + 2.0));
    for (i, line) in lines.iter().enumerate() {
        if line.is_empty() {
            continue;
        }
        let mut style = style_for(da, line, size);
        style.align = Some(TextAlign::Left);
        let width = text::line_width(&style, line, size);
        let x = PAD + match align {
            1 => (room - width) / 2.0,
            2 => room - width,
            _ => 0.0,
        };
        let y = top - i as f64 * size * LINE_HEIGHT;
        draw_text(canvas, out, writer, &style, Frame { x, y, angle: 0.0 });
    }
    canvas.ops += "Q\nEMC\n";
}

fn set_appearance(out: &mut Document, widget: ObjectId, normal: Object) {
    if let Ok(dict) = out.get_dictionary_mut(widget) {
        dict.set("AP", dictionary! { "N" => normal });
    }
}

// --- filling in -----------------------------------------------------------------------

/// The names a check box or radio button uses for "on", from its appearances.
fn on_states(doc: &Document, widget: ObjectId) -> Vec<Vec<u8>> {
    let Ok(dict) = doc.get_dictionary(widget) else { return Vec::new() };
    let Ok(Object::Dictionary(ap)) = dict.get(b"AP").map(|a| resolve(doc, a)) else { return Vec::new() };
    let Ok(Object::Dictionary(normal)) = ap.get(b"N").map(|n| resolve(doc, n)) else { return Vec::new() };
    normal.iter().map(|(k, _)| k.clone()).filter(|k| k != b"Off").collect()
}

/// Fills in the PDF's own form with the values typed into it.
pub fn fill(doc: &mut Document, values: &Forms, writer: &mut Writer) {
    let Some(form_id) = acroform_id(doc, false) else {
        if !values.is_empty() {
            writer.warnings.insert("This PDF's form couldn't be found, so the values typed into it weren't saved.".into());
        }
        return;
    };
    let Ok(form) = doc.get_dictionary(form_id).cloned() else { return };
    let all = fields(doc, &form);
    let default_da = form.get(b"DA").ok().and_then(|d| text_of(resolve(doc, d))).unwrap_or_else(|| "/Helv 0 Tf 0 g".into());

    for (name, value) in values {
        let Some(field) = all.get(name) else {
            writer.warnings.insert(format!("Couldn't find form field “{name}” in the file, so its value wasn't saved."));
            continue;
        };
        let kind = inherited(doc, field.id, b"FT").and_then(|t| t.as_name().ok().map(<[u8]>::to_vec)).unwrap_or_default();
        let flags = inherited(doc, field.id, b"Ff").and_then(|f| f.as_i64().ok()).unwrap_or(0);
        let result = match (kind.as_slice(), value) {
            (b"Tx", value) => {
                let mut text = match value {
                    FormValue::Text(t) => t.clone(),
                    FormValue::Checked(c) => c.to_string(),
                };
                if let Some(max) = inherited(doc, field.id, b"MaxLen").and_then(|m| m.as_i64().ok()) {
                    text = text.chars().take(max.max(0) as usize).collect();
                }
                fill_text(doc, writer, field, &text, flags & MULTILINE != 0, &default_da);
                Ok(())
            }
            (b"Btn", _) if flags & PUSHBUTTON != 0 => Ok(()),
            (b"Btn", FormValue::Checked(on)) if flags & RADIO == 0 => {
                tick(doc, field, *on);
                Ok(())
            }
            (b"Btn", FormValue::Text(choice)) => choose_radio(doc, field, choice),
            (b"Ch", value) => {
                let text = match value {
                    FormValue::Text(t) => t.clone(),
                    FormValue::Checked(_) => String::new(),
                };
                fill_choice(doc, writer, field, &text, flags & COMBO != 0, &default_da);
                Ok(())
            }
            _ => Err("its kind of field isn't one InkLeaf can fill".to_string()),
        };
        if let Err(why) = result {
            writer.warnings.insert(format!("Form field “{name}” couldn't be filled: {why}."));
        }
    }

    // A form that also has XFA data would show that instead of these values
    // in Acrobat; like 3.x, the fields become the only copy.
    if let Ok(form) = doc.get_dictionary_mut(form_id) {
        form.remove(b"XFA");
    }
}

fn fill_text(doc: &mut Document, writer: &mut Writer, field: &FieldNode, value: &str, multiline: bool, default_da: &str) {
    if let Ok(dict) = doc.get_dictionary_mut(field.id) {
        dict.set("V", pdf_text(value));
    }
    for &widget in &field.widgets {
        let da = inherited(doc, widget, b"DA").and_then(|d| text_of(&d)).unwrap_or_else(|| default_da.to_string());
        let align = inherited(doc, widget, b"Q").and_then(|q| q.as_i64().ok()).unwrap_or(0);
        let (w, h, turn) = widget_frame(doc, widget);
        let mut canvas = frame_canvas(doc, widget, w, h);
        draw_value(&mut canvas, doc, writer, &parse_da(&da), value, align, multiline, w, h);
        let ap = appearance(doc, canvas, w, h, turn);
        set_appearance(doc, widget, Object::Reference(ap));
    }
}

fn fill_choice(doc: &mut Document, writer: &mut Writer, field: &FieldNode, value: &str, combo: bool, default_da: &str) {
    if let Ok(dict) = doc.get_dictionary_mut(field.id) {
        if value.is_empty() {
            dict.remove(b"V");
        } else {
            dict.set("V", pdf_text(value));
        }
        dict.remove(b"I");
    }
    // the options, as (export value, shown text)
    let options: Vec<(String, String)> = match inherited(doc, field.id, b"Opt") {
        Some(Object::Array(list)) => list
            .iter()
            .filter_map(|o| match resolve(doc, o) {
                Object::Array(pair) if pair.len() == 2 => Some((text_of(resolve(doc, &pair[0]))?, text_of(resolve(doc, &pair[1]))?)),
                other => text_of(other).map(|t| (t.clone(), t)),
            })
            .collect(),
        _ => Vec::new(),
    };
    let shown = options.iter().find(|(export, _)| export == value).map_or(value.to_string(), |(_, shown)| shown.clone());
    for &widget in &field.widgets {
        let da = parse_da(&inherited(doc, widget, b"DA").and_then(|d| text_of(&d)).unwrap_or_else(|| default_da.to_string()));
        let (w, h, turn) = widget_frame(doc, widget);
        let mut canvas = frame_canvas(doc, widget, w, h);
        if combo {
            draw_value(&mut canvas, doc, writer, &da, &shown, 0, false, w, h);
        } else {
            // a list box: every option, the chosen one highlighted
            let size = if da.size > 0.0 { da.size } else { 12.0 };
            let line_h = size * LINE_HEIGHT;
            let _ = writeln!(canvas.ops, "/Tx BMC\nq {} {} {} {} re W n", n3(PAD - 1.0), n3(PAD - 1.0), n3(w - 2.0 * PAD + 2.0), n3(h - 2.0 * PAD + 2.0));
            for (i, (export, text)) in options.iter().enumerate() {
                let top = h - PAD - i as f64 * line_h;
                if export == value {
                    canvas.fill_colour("#99c1da");
                    let _ = writeln!(canvas.ops, "{} {} {} {} re f", n3(PAD - 1.0), n3(top - line_h), n3(w - 2.0 * PAD + 2.0), n3(line_h));
                }
                let mut style = style_for(&da, text, size);
                style.align = Some(TextAlign::Left);
                draw_text(&mut canvas, doc, writer, &style, Frame { x: PAD, y: top, angle: 0.0 });
            }
            canvas.ops += "Q\nEMC\n";
        }
        let ap = appearance(doc, canvas, w, h, turn);
        set_appearance(doc, widget, Object::Reference(ap));
    }
}

/// Ticks or unticks a check box (all its widgets).
fn tick(doc: &mut Document, field: &FieldNode, on: bool) {
    let state = field.widgets.iter().flat_map(|w| on_states(doc, *w)).next().unwrap_or_else(|| b"Yes".to_vec());
    let value = if on { state.clone() } else { b"Off".to_vec() };
    if let Ok(dict) = doc.get_dictionary_mut(field.id) {
        dict.set("V", Object::Name(value));
    }
    for &widget in &field.widgets {
        let own = on_states(doc, widget).into_iter().next().unwrap_or_else(|| state.clone());
        if let Ok(dict) = doc.get_dictionary_mut(widget) {
            dict.set("AS", Object::Name(if on { own } else { b"Off".to_vec() }));
        }
    }
}

/// Picks one option of a radio group, by its name or export value.
fn choose_radio(doc: &mut Document, field: &FieldNode, choice: &str) -> Result<(), String> {
    // export values, when the group lists them, go with the widgets in order
    let exports: Vec<String> = match inherited(doc, field.id, b"Opt") {
        Some(Object::Array(list)) => list.iter().filter_map(|o| text_of(resolve(doc, o))).collect(),
        _ => Vec::new(),
    };
    let mut chosen: Option<Vec<u8>> = None;
    let states: Vec<(ObjectId, Vec<u8>)> = field
        .widgets
        .iter()
        .filter_map(|w| on_states(doc, *w).into_iter().next().map(|s| (*w, s)))
        .collect();
    for (i, (_, state)) in states.iter().enumerate() {
        let name = String::from_utf8_lossy(state);
        if name == choice || exports.get(i).is_some_and(|e| e == choice) {
            chosen = Some(state.clone());
            break;
        }
    }
    let Some(chosen) = chosen else {
        return Err(format!("“{choice}” isn't one of its options"));
    };
    if let Ok(dict) = doc.get_dictionary_mut(field.id) {
        dict.set("V", Object::Name(chosen.clone()));
    }
    for (widget, state) in states {
        if let Ok(dict) = doc.get_dictionary_mut(widget) {
            dict.set("AS", Object::Name(if state == chosen { state } else { b"Off".to_vec() }));
        }
    }
    Ok(())
}

// --- new fields ---------------------------------------------------------------------------

/// Fields designed in InkLeaf become real, fillable form fields. `placed`
/// pairs each output page with the fields drawn on it.
pub fn create(out: &mut Document, placed: &[(ObjectId, Vec<&Field>)], writer: &mut Writer) {
    if placed.iter().all(|(_, f)| f.is_empty()) {
        return;
    }
    let Some(form_id) = acroform_id(out, true) else { return };
    let form = out.get_dictionary(form_id).cloned().unwrap_or_default();
    let mut taken: HashSet<String> = fields(out, &form).into_keys().collect();

    // the fonts fields name in their default appearances
    let helv = writer.standard(out, "Helvetica");
    let zapf = out.add_object(dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "ZapfDingbats" });
    let mut new_fields: Vec<Object> = Vec::new();

    for (page, list) in placed {
        for f in list {
            let mut name = Some(f.name.trim()).filter(|n| !n.is_empty()).unwrap_or("Field").replace('.', " ");
            if taken.contains(&name) {
                let mut n = 2;
                while taken.contains(&format!("{name} {n}")) {
                    n += 1;
                }
                writer.warnings.insert(format!("Two form fields were both called “{name}”, so one was saved as “{name} {n}”."));
                name = format!("{name} {n}");
            }
            taken.insert(name.clone());

            let turn = (f.angle.round() as i64).rem_euclid(360);
            let mut dict = dictionary! {
                "Type" => "Annot",
                "Subtype" => "Widget",
                "Rect" => vec![Object::Real(f.x as f32), Object::Real(f.y as f32), Object::Real((f.x + f.w) as f32), Object::Real((f.y + f.h) as f32)],
                "F" => 4,
                "P" => *page,
                "T" => pdf_text(&name),
                "MK" => dictionary! {
                    "BC" => vec![Object::Real(0.55), Object::Real(0.6), Object::Real(0.58)],
                    "BG" => vec![Object::Integer(1), Object::Integer(1), Object::Integer(1)],
                    "R" => turn,
                },
                "BS" => dictionary! { "W" => 1, "S" => "S" },
            };
            let required = if f.required { REQUIRED } else { 0 };
            match f.kind {
                FieldKind::Text | FieldKind::Multiline => {
                    dict.set("FT", "Tx");
                    dict.set("Ff", required | if f.kind == FieldKind::Multiline { MULTILINE } else { 0 });
                    dict.set("DA", Object::string_literal("/Helv 0 Tf 0 g"));
                }
                FieldKind::Dropdown => {
                    dict.set("FT", "Ch");
                    dict.set("Ff", required | COMBO);
                    let options: Vec<Object> = f.options.iter().map(|o| o.trim()).filter(|o| !o.is_empty()).map(pdf_text).collect();
                    dict.set("Opt", options);
                    dict.set("DA", Object::string_literal("/Helv 0 Tf 0 g"));
                }
                FieldKind::Checkbox => {
                    dict.set("FT", "Btn");
                    dict.set("Ff", required);
                    dict.set("V", "Off");
                    dict.set("AS", "Off");
                    dict.set("DA", Object::string_literal("/ZaDb 0 Tf 0 g"));
                    if let Ok(Object::Dictionary(mk)) = dict.get_mut(b"MK") {
                        mk.set("CA", Object::string_literal("4"));
                    }
                }
            }
            let widget = out.add_object(dict);

            // what it looks like: an empty white box with a grey border, and
            // for a check box, the same with a tick
            let (w, h, turn) = widget_frame(out, widget);
            let empty = appearance(out, frame_canvas(out, widget, w, h), w, h, turn);
            let normal = if f.kind == FieldKind::Checkbox {
                let mut ticked = frame_canvas(out, widget, w, h);
                let size = w.min(h) * 0.8;
                // ZapfDingbats "4" is a tick, 846/1000 of the size wide
                let _ = writeln!(
                    ticked.ops,
                    "0 g BT /ZaDb {} Tf {} {} Td (4) Tj ET",
                    n3(size),
                    n3((w - 0.846 * size) / 2.0),
                    n3((h - size * 0.7) / 2.0)
                );
                ticked.fonts.push(("ZaDb".into(), zapf));
                let yes = appearance(out, ticked, w, h, turn);
                Object::Dictionary(dictionary! { "Yes" => yes, "Off" => empty })
            } else {
                Object::Reference(empty)
            };
            set_appearance(out, widget, normal);

            add_to_page(out, *page, widget);
            new_fields.push(Object::Reference(widget));
        }
    }

    if let Ok(form) = out.get_dictionary_mut(form_id) {
        let mut list = match form.get(b"Fields") {
            Ok(Object::Array(a)) => a.clone(),
            _ => Vec::new(),
        };
        list.extend(new_fields);
        form.set("Fields", list);
        if !form.has(b"DA") {
            form.set("DA", Object::string_literal("/Helv 0 Tf 0 g"));
        }
        let mut resources = match form.get(b"DR") {
            Ok(Object::Dictionary(d)) => d.clone(),
            _ => Dictionary::new(),
        };
        let mut fonts = match resources.get(b"Font") {
            Ok(Object::Dictionary(d)) => d.clone(),
            _ => Dictionary::new(),
        };
        if !fonts.has(b"Helv") {
            fonts.set("Helv", helv);
        }
        if !fonts.has(b"ZaDb") {
            fonts.set("ZaDb", zapf);
        }
        resources.set("Font", fonts);
        form.set("DR", resources);
    }
}

fn add_to_page(out: &mut Document, page: ObjectId, annot: ObjectId) {
    let mut list = match out.get_dictionary(page).ok().and_then(|d| d.get(b"Annots").ok()).cloned() {
        Some(Object::Array(a)) => a,
        Some(Object::Reference(r)) => out.get_object(r).ok().and_then(|o| o.as_array().ok()).cloned().unwrap_or_default(),
        _ => Vec::new(),
    };
    list.push(Object::Reference(annot));
    if let Ok(dict) = out.get_dictionary_mut(page) {
        dict.set("Annots", list);
    }
}

// --- keeping the form in step with the pages ----------------------------------------------

/// Every annotation on these pages.
fn annots_on(out: &Document, pages: &[ObjectId]) -> HashSet<ObjectId> {
    pages
        .iter()
        .filter_map(|p| out.get_dictionary(*p).ok()?.get(b"Annots").ok().cloned())
        .flat_map(|a| match a {
            Object::Array(list) => list,
            Object::Reference(r) => out.get_object(r).ok().and_then(|o| o.as_array().ok()).cloned().unwrap_or_default(),
            _ => Vec::new(),
        })
        .filter_map(|a| a.as_reference().ok())
        .collect()
}

/// Takes fields whose widgets were all on pages that are gone out of the
/// form, so a deleted page's fields (and the values in them) leave the file
/// with it.
pub fn drop_fields_off_the_pages(out: &mut Document, pages: &[ObjectId]) {
    let Some(form_id) = acroform_id(out, false) else { return };
    let on_pages = annots_on(out, pages);

    /// Whether a field node still shows anywhere, pruning its kids as it goes.
    fn keep(out: &mut Document, id: ObjectId, on_pages: &HashSet<ObjectId>, depth: usize) -> bool {
        if depth > 32 {
            return true;
        }
        let Ok(dict) = out.get_dictionary(id).cloned() else { return false };
        let kids: Vec<ObjectId> = match dict.get(b"Kids").map(|k| resolve(out, k).clone()) {
            Ok(Object::Array(a)) => a.iter().filter_map(|k| k.as_reference().ok()).collect(),
            _ => Vec::new(),
        };
        if kids.is_empty() {
            // Only a widget whose page link was cut (its page is gone) goes.
            // Some files have widgets no page lists; those are left alone.
            let page_gone = matches!(dict.get(b"P"), Ok(Object::Null));
            return on_pages.contains(&id) || !page_gone;
        }
        let kept: Vec<Object> = kids.into_iter().filter(|k| keep(out, *k, on_pages, depth + 1)).map(Object::Reference).collect();
        let any = !kept.is_empty();
        if let Ok(d) = out.get_dictionary_mut(id) {
            d.set("Kids", kept);
        }
        any
    }

    let list: Vec<ObjectId> = match out.get_dictionary(form_id).ok().and_then(|f| f.get(b"Fields").ok()).map(|l| resolve(out, l).clone()) {
        Some(Object::Array(a)) => a.iter().filter_map(|f| f.as_reference().ok()).collect(),
        _ => return,
    };
    let kept: Vec<Object> = list.into_iter().filter(|f| keep(out, *f, &on_pages, 0)).map(Object::Reference).collect();
    if let Ok(form) = out.get_dictionary_mut(form_id) {
        form.set("Fields", kept);
    }
}

/// Pages copied into a new file (Extract, Split) bring their form widgets
/// with them; this gives the new file a form made of those fields, so they
/// can still be filled in.
pub fn adopt_copied_fields(out: &mut Document, pages: &[ObjectId], writer: &mut Writer) {
    let widgets: Vec<ObjectId> = annots_on(out, pages)
        .into_iter()
        .filter(|a| out.get_dictionary(*a).is_ok_and(|d| d.get(b"Subtype").and_then(Object::as_name).is_ok_and(|s| s == b"Widget")))
        .collect();
    if widgets.is_empty() {
        return;
    }
    // each widget's topmost field
    let mut roots: Vec<ObjectId> = Vec::new();
    for w in widgets {
        let mut id = w;
        for _ in 0..32 {
            match out.get_dictionary(id).ok().and_then(|d| d.get(b"Parent").ok()).and_then(|p| p.as_reference().ok()) {
                Some(parent) if out.get_dictionary(parent).is_ok() => id = parent,
                _ => break,
            }
        }
        if !roots.contains(&id) {
            roots.push(id);
        }
    }
    let Some(form_id) = acroform_id(out, true) else { return };
    let helv = writer.standard(out, "Helvetica");
    if let Ok(form) = out.get_dictionary_mut(form_id) {
        // fields made in InkLeaf may already be listed
        let mut list = match form.get(b"Fields") {
            Ok(Object::Array(a)) => a.clone(),
            _ => Vec::new(),
        };
        for root in roots {
            if !list.contains(&Object::Reference(root)) {
                list.push(Object::Reference(root));
            }
        }
        form.set("Fields", list);
        if !form.has(b"DA") {
            form.set("DA", Object::string_literal("/Helv 0 Tf 0 g"));
        }
        let mut resources = match form.get(b"DR") {
            Ok(Object::Dictionary(d)) => d.clone(),
            _ => Dictionary::new(),
        };
        let mut fonts = match resources.get(b"Font") {
            Ok(Object::Dictionary(d)) => d.clone(),
            _ => Dictionary::new(),
        };
        if !fonts.has(b"Helv") {
            fonts.set("Helv", helv);
        }
        resources.set("Font", fonts);
        form.set("DR", resources);
    }
    // widgets of the same fields on pages that weren't copied don't come along
    drop_fields_off_the_pages(out, pages);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_default_appearances() {
        let da = parse_da("/Helv 12 Tf .1 .2 .3 rg");
        assert_eq!((da.font, da.bold, da.size), (FontFamily::Sans, false, 12.0));
        assert_eq!(da.colour, "#1a334d");
        let da = parse_da("/CourBo 0 Tf 0.5 g");
        assert_eq!((da.font, da.bold, da.size, da.colour.as_str()), (FontFamily::Mono, true, 0.0, "#808080"));
    }

    #[test]
    fn wraps_at_spaces() {
        let da = parse_da("/Helv 10 Tf 0 g");
        let lines = wrap(&da, "the quick brown fox jumps over the lazy dog", 10.0, 80.0);
        assert!(lines.len() > 1);
        assert!(lines.iter().all(|l| text::line_width(&style_for(&da, l, 10.0), l, 10.0) <= 80.0 || !l.contains(' ')));
        assert_eq!(lines.join(" "), "the quick brown fox jumps over the lazy dog");
    }
}
