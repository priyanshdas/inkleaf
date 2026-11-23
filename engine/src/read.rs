// SPDX-License-Identifier: GPL-3.0-or-later
//! Reading what a PDF already holds besides its pages: its bookmarks, its
//! sticky-note comments and its form fields. The editor reads them when a
//! file opens, so they can be shown, edited and saved back.

use crate::document::new_id;
use crate::model::Note;
use crate::pdf::acroform::{fields, inherited, resolve, text_of};
use crate::pdf;
use lopdf::{Dictionary, Document, Object, ObjectId};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};

fn number(doc: &Document, o: &Object) -> Option<f64> {
    match resolve(doc, o) {
        Object::Integer(i) => Some(*i as f64),
        Object::Real(r) => Some(*r as f64),
        _ => None,
    }
}

fn rect(doc: &Document, o: Option<&Object>) -> Option<[f64; 4]> {
    let Object::Array(a) = resolve(doc, o?) else { return None };
    if a.len() != 4 {
        return None;
    }
    let v: Vec<f64> = a.iter().filter_map(|n| number(doc, n)).collect();
    (v.len() == 4).then(|| [v[0].min(v[2]), v[1].min(v[3]), v[0].max(v[2]), v[1].max(v[3])])
}

fn page_index(doc: &Document) -> HashMap<ObjectId, usize> {
    doc.get_pages().into_values().enumerate().map(|(i, id)| (id, i)).collect()
}

fn annots_of(doc: &Document, page: ObjectId) -> Vec<(ObjectId, &Dictionary)> {
    let Ok(dict) = doc.get_dictionary(page) else { return Vec::new() };
    let Ok(Object::Array(list)) = dict.get(b"Annots").map(|a| resolve(doc, a)) else { return Vec::new() };
    list.iter().filter_map(|a| a.as_reference().ok()).filter_map(|id| doc.get_dictionary(id).ok().map(|d| (id, d))).collect()
}

fn subtype(d: &Dictionary) -> &[u8] {
    d.get(b"Subtype").and_then(Object::as_name).unwrap_or(b"")
}

// --- bookmarks -----------------------------------------------------------------------

/// A bookmark as the file has it: the page it opens by index in that file.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FileBookmark {
    pub title: String,
    pub page: Option<usize>,
    pub children: Vec<FileBookmark>,
}

/// Looks a name up in a name tree (the catalog's /Names /Dests).
fn name_tree(doc: &Document, node: &Object, wanted: &[u8], depth: usize) -> Option<Object> {
    if depth > 32 {
        return None;
    }
    let Object::Dictionary(d) = resolve(doc, node) else { return None };
    if let Ok(Object::Array(pairs)) = d.get(b"Names").map(|n| resolve(doc, n)) {
        for pair in pairs.as_chunks::<2>().0 {
            if let Object::String(key, _) = resolve(doc, &pair[0]) {
                if key == wanted {
                    return Some(resolve(doc, &pair[1]).clone());
                }
            }
        }
    }
    if let Ok(Object::Array(kids)) = d.get(b"Kids").map(|k| resolve(doc, k)) {
        return kids.iter().find_map(|k| name_tree(doc, k, wanted, depth + 1));
    }
    None
}

/// The page a destination (an array, or the name of one) opens.
fn destination_page(doc: &Document, dest: &Object, pages: &HashMap<ObjectId, usize>) -> Option<usize> {
    let dest = match resolve(doc, dest) {
        Object::String(name, _) | Object::Name(name) => {
            let catalog = doc.catalog().ok()?;
            let named = catalog
                .get(b"Names")
                .ok()
                .and_then(|n| match resolve(doc, n) {
                    Object::Dictionary(names) => names.get(b"Dests").ok().and_then(|tree| name_tree(doc, tree, name, 0)),
                    _ => None,
                })
                .or_else(|| match catalog.get(b"Dests").map(|d| resolve(doc, d)) {
                    Ok(Object::Dictionary(old)) => old.get(name).ok().map(|d| resolve(doc, d).clone()),
                    _ => None,
                })?;
            // a named destination is the array itself, or a dictionary holding it as /D
            match named {
                Object::Dictionary(d) => resolve(doc, d.get(b"D").ok()?).clone(),
                other => other,
            }
        }
        other => other.clone(),
    };
    let Object::Array(parts) = dest else { return None };
    match parts.first()? {
        Object::Reference(page) => pages.get(page).copied(),
        // a page number, as remote links use
        Object::Integer(n) => usize::try_from(*n).ok(),
        _ => None,
    }
}

/// The file's own bookmarks.
pub fn bookmarks(bytes: &[u8]) -> Result<Vec<FileBookmark>, String> {
    let doc = pdf::load(bytes, None)?;
    let pages = page_index(&doc);
    let Some(first) = doc
        .catalog()
        .ok()
        .and_then(|c| c.get(b"Outlines").ok())
        .and_then(|o| match resolve(&doc, o) {
            Object::Dictionary(d) => d.get(b"First").ok().and_then(|f| f.as_reference().ok()),
            _ => None,
        })
    else {
        return Ok(Vec::new());
    };

    fn level(doc: &Document, first: ObjectId, pages: &HashMap<ObjectId, usize>, seen: &mut HashSet<ObjectId>, depth: usize) -> Vec<FileBookmark> {
        let mut out = Vec::new();
        let mut next = Some(first);
        while let Some(id) = next {
            // a looped list in a damaged file mustn't hang us
            if depth > 32 || !seen.insert(id) {
                break;
            }
            let Ok(item) = doc.get_dictionary(id) else { break };
            let title = item.get(b"Title").ok().and_then(|t| text_of(resolve(doc, t))).unwrap_or_default();
            let dest = item.get(b"Dest").ok().cloned().or_else(|| match item.get(b"A").map(|a| resolve(doc, a)) {
                Ok(Object::Dictionary(action)) if action.get(b"S").and_then(Object::as_name).is_ok_and(|s| s == b"GoTo") => action.get(b"D").ok().cloned(),
                _ => None,
            });
            let children = match item.get(b"First").and_then(Object::as_reference) {
                Ok(child) => level(doc, child, pages, seen, depth + 1),
                Err(_) => Vec::new(),
            };
            out.push(FileBookmark {
                title: if title.trim().is_empty() { "Untitled".into() } else { title },
                page: dest.and_then(|d| destination_page(doc, &d, pages)),
                children,
            });
            next = item.get(b"Next").and_then(Object::as_reference).ok();
        }
        out
    }
    Ok(level(&doc, first, &pages, &mut HashSet::new(), 0))
}

// --- sticky notes ---------------------------------------------------------------------

/// A PDF date ("D:20261123094500+05'30'") as milliseconds since 1970.
pub fn parse_date(text: &str) -> Option<f64> {
    let s = text.trim().strip_prefix("D:").unwrap_or(text.trim());
    let digits = |from: usize, len: usize, default: i64| -> i64 { s.get(from..from + len).and_then(|d| d.parse().ok()).unwrap_or(default) };
    let year = s.get(0..4)?.parse::<i64>().ok()?;
    let (month, day) = (digits(4, 2, 1).clamp(1, 12), digits(6, 2, 1).clamp(1, 31));
    let (hour, minute, second) = (digits(8, 2, 0), digits(10, 2, 0), digits(12, 2, 0));
    // days since 1970 (Howard Hinnant's days_from_civil)
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let mut secs = days * 86_400 + hour * 3600 + minute * 60 + second;
    // the time zone, if given: Z, or +hh'mm' / -hh'mm'
    if let Some(zone) = s.get(14..) {
        let sign = match zone.chars().next() {
            Some('+') => 1,
            Some('-') => -1,
            _ => 0,
        };
        if sign != 0 {
            let z: String = zone[1..].chars().filter(char::is_ascii_digit).collect();
            let (zh, zm) = (z.get(0..2).and_then(|v| v.parse::<i64>().ok()).unwrap_or(0), z.get(2..4).and_then(|v| v.parse::<i64>().ok()).unwrap_or(0));
            secs -= sign * (zh * 3600 + zm * 60);
        }
    }
    Some(secs as f64 * 1000.0)
}

/// The sticky-note comments in a file, by page index. Each note's icon is a
/// 20 pt square anchored at the comment's top-left, as the editor draws them.
pub fn notes(bytes: &[u8]) -> Result<BTreeMap<usize, Vec<Note>>, String> {
    let doc = pdf::load(bytes, None)?;
    let mut found = BTreeMap::new();
    for (index, page) in doc.get_pages().into_values().enumerate() {
        let list: Vec<Note> = annots_of(&doc, page)
            .into_iter()
            .filter(|(_, a)| subtype(a) == b"Text")
            .filter_map(|(_, a)| {
                let [x0, _, _, y1] = rect(&doc, a.get(b"Rect").ok())?;
                let text = |key: &[u8]| a.get(key).ok().and_then(|v| text_of(resolve(&doc, v))).unwrap_or_default();
                let colour = match a.get(b"C").map(|c| resolve(&doc, c)) {
                    Ok(Object::Array(c)) if c.len() >= 3 => {
                        let v: Vec<u8> = c.iter().take(3).map(|n| (number(&doc, n).unwrap_or(0.0).clamp(0.0, 1.0) * 255.0).round() as u8).collect();
                        format!("#{:02x}{:02x}{:02x}", v[0], v[1], v[2])
                    }
                    _ => "#ffd166".into(),
                };
                let created = [b"CreationDate".as_slice(), b"M"].iter().find_map(|k| parse_date(&text(k)));
                let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
                Some(Note {
                    id: new_id("note"),
                    x: x0,
                    y: y1 - 20.0,
                    w: 20.0,
                    h: 20.0,
                    text: text(b"Contents"),
                    color: colour,
                    author: text(b"T"),
                    created: created.unwrap_or(now),
                })
            })
            .collect();
        if !list.is_empty() {
            found.insert(index, list);
        }
    }
    Ok(found)
}

// --- form fields --------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WidgetKind {
    Text,
    Checkbox,
    Radio,
    Dropdown,
    List,
    Button,
    Signature,
}

/// One place on a page where a form field shows, with what the app needs
/// to put an input there.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormWidget {
    /// The field's full name, the key for its value ("address.street").
    pub name: String,
    pub kind: WidgetKind,
    /// Page index in the file.
    pub page: usize,
    /// x0, y0, x1, y1 in user space.
    pub rect: [f64; 4],
    /// Text, the chosen option, or "Off"/the on-state for boxes and buttons.
    pub value: Option<String>,
    /// The name this box or radio button has when it's on.
    pub on_value: Option<String>,
    /// Choices for dropdowns and lists: (value saved, text shown).
    pub options: Vec<(String, String)>,
    pub multiline: bool,
    pub read_only: bool,
    pub required: bool,
    pub max_length: Option<usize>,
    /// From the field's default appearance; 0 means "fit the box".
    pub font_size: f64,
    /// Turned this many degrees (0, 90, 180, 270).
    pub rotation: i64,
}

/// Every widget of the file's form, in page order.
pub fn form_widgets(bytes: &[u8]) -> Result<Vec<FormWidget>, String> {
    let doc = pdf::load(bytes, None)?;
    let Some(form) = doc.catalog().ok().and_then(|c| c.get(b"AcroForm").ok()).and_then(|f| match resolve(&doc, f) {
        Object::Dictionary(d) => Some(d.clone()),
        _ => None,
    }) else {
        return Ok(Vec::new());
    };
    let pages = page_index(&doc);
    // which page each widget sits on: from the page's own list, or its /P
    let mut on_page: HashMap<ObjectId, usize> = HashMap::new();
    for (&page, &i) in &pages {
        for (id, _) in annots_of(&doc, page) {
            on_page.insert(id, i);
        }
    }
    let default_da = form.get(b"DA").ok().and_then(|d| text_of(resolve(&doc, d))).unwrap_or_default();

    let mut out = Vec::new();
    for (name, field) in fields(&doc, &form) {
        let get = |key: &[u8]| inherited(&doc, field.id, key);
        let kind = get(b"FT").and_then(|t| t.as_name().ok().map(<[u8]>::to_vec)).unwrap_or_default();
        let flags = get(b"Ff").and_then(|f| f.as_i64().ok()).unwrap_or(0);
        let kind = match kind.as_slice() {
            b"Tx" => WidgetKind::Text,
            b"Ch" if flags & (1 << 17) != 0 => WidgetKind::Dropdown,
            b"Ch" => WidgetKind::List,
            b"Btn" if flags & (1 << 16) != 0 => WidgetKind::Button,
            b"Btn" if flags & (1 << 15) != 0 => WidgetKind::Radio,
            b"Btn" => WidgetKind::Checkbox,
            b"Sig" => WidgetKind::Signature,
            _ => continue,
        };
        let value = get(b"V").and_then(|v| match &v {
            Object::Name(n) => Some(String::from_utf8_lossy(n).into_owned()),
            Object::Array(a) => a.first().and_then(|x| text_of(resolve(&doc, x))),
            other => text_of(other),
        });
        let options: Vec<(String, String)> = match get(b"Opt") {
            Some(Object::Array(list)) => list
                .iter()
                .filter_map(|o| match resolve(&doc, o) {
                    Object::Array(pair) if pair.len() == 2 => Some((text_of(resolve(&doc, &pair[0]))?, text_of(resolve(&doc, &pair[1]))?)),
                    other => text_of(other).map(|t| (t.clone(), t)),
                })
                .collect(),
            _ => Vec::new(),
        };
        let da = get(b"DA").and_then(|d| text_of(&d)).unwrap_or_else(|| default_da.clone());
        let font_size = da.split_whitespace().collect::<Vec<_>>().windows(2).find(|w| w[1] == "Tf").and_then(|w| w[0].parse().ok()).unwrap_or(0.0);

        for &widget in &field.widgets {
            let Ok(w) = doc.get_dictionary(widget) else { continue };
            // hidden widgets (annotation flag 2) aren't shown, so get no input
            if w.get(b"F").and_then(Object::as_i64).is_ok_and(|f| f & 2 != 0) {
                continue;
            }
            let page = on_page.get(&widget).copied().or_else(|| w.get(b"P").and_then(Object::as_reference).ok().and_then(|p| pages.get(&p).copied()));
            let (Some(page), Some(rect)) = (page, rect(&doc, w.get(b"Rect").ok())) else { continue };
            let on_value = match w.get(b"AP").map(|a| resolve(&doc, a)) {
                Ok(Object::Dictionary(ap)) => match ap.get(b"N").map(|n| resolve(&doc, n)) {
                    Ok(Object::Dictionary(normal)) => normal.iter().map(|(k, _)| k).find(|k| k.as_slice() != b"Off").map(|k| String::from_utf8_lossy(k).into_owned()),
                    _ => None,
                },
                _ => None,
            };
            let rotation = match w.get(b"MK").map(|m| resolve(&doc, m)) {
                Ok(Object::Dictionary(mk)) => mk.get(b"R").ok().and_then(|r| number(&doc, r)).unwrap_or(0.0) as i64,
                _ => 0,
            };
            out.push(FormWidget {
                name: name.clone(),
                kind,
                page,
                rect,
                value: value.clone(),
                on_value: if matches!(kind, WidgetKind::Checkbox | WidgetKind::Radio) { on_value } else { None },
                options: options.clone(),
                multiline: kind == WidgetKind::Text && flags & (1 << 12) != 0,
                read_only: flags & 1 != 0,
                required: flags & 2 != 0,
                max_length: get(b"MaxLen").and_then(|m| m.as_i64().ok()).and_then(|m| usize::try_from(m).ok()),
                font_size,
                rotation: rotation.rem_euclid(360),
            });
        }
    }
    out.sort_by(|a, b| a.page.cmp(&b.page).then(b.rect[3].total_cmp(&a.rect[3])).then(a.rect[0].total_cmp(&b.rect[0])));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_dates() {
        assert_eq!(parse_date("D:19700101000000Z"), Some(0.0));
        assert_eq!(parse_date("D:20261123034105Z"), Some(1_795_405_265_000.0));
        // 09:11:05 in India is 03:41:05 UTC
        assert_eq!(parse_date("D:20261123091105+05'30'"), Some(1_795_405_265_000.0));
        assert_eq!(parse_date("D:2026"), parse_date("D:20260101000000"));
        assert_eq!(parse_date("yesterday"), None);
    }
}
