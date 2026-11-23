// SPDX-License-Identifier: GPL-3.0-or-later
//! Walking a PDF's form (its AcroForm): the fields, by full name, and the
//! widgets that show them. Shared by reading a form and saving one.

use lopdf::{dictionary, Dictionary, Document, Object, ObjectId};
use std::collections::BTreeMap;

pub fn resolve<'a>(doc: &'a Document, o: &'a Object) -> &'a Object {
    match o {
        Object::Reference(id) => doc.get_object(*id).unwrap_or(o),
        other => other,
    }
}

/// A field attribute, looked up on the node or inherited from its parents.
pub fn inherited(doc: &Document, node: ObjectId, key: &[u8]) -> Option<Object> {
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

pub fn text_of(o: &Object) -> Option<String> {
    let Object::String(bytes, _) = o else { return None };
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = bytes[2..].as_chunks::<2>().0.iter().map(|c| u16::from_be_bytes(*c)).collect();
        Some(String::from_utf16_lossy(&units))
    } else {
        // PDFDocEncoding matches Latin-1 for everything forms use in practice
        Some(bytes.iter().map(|b| *b as char).collect())
    }
}

/// A terminal field: one value, shown by one or more widgets.
pub struct FieldNode {
    pub id: ObjectId,
    pub widgets: Vec<ObjectId>,
}

/// Every terminal field in the form, by full name ("address.street").
pub fn fields(doc: &Document, acroform: &Dictionary) -> BTreeMap<String, FieldNode> {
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
pub fn acroform_id(doc: &mut Document, create: bool) -> Option<ObjectId> {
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
