// SPDX-License-Identifier: GPL-3.0-or-later
//! XFA forms: reading the XML a form is made of, and writing new form data
//! back into the file.
//!
//! An XFA form keeps its parts as XML "packets" in the AcroForm's /XFA entry:
//! either one stream holding the whole XDP document, or an array of
//! (name, stream) pairs: template, datasets (the answers), config, and so on.
//!
//! New data goes in the way Acrobat and pdf.js save a filled form: as an
//! incremental update. The original bytes stay exactly as they were and the
//! changed objects are added after them. An encrypted form (many government
//! forms are, with no password needed to open them) gets its new objects
//! encrypted with the file's own key, so it stays protected as it was, and
//! any usage-rights signature over the original bytes stays intact.

use std::io::Write;

use flate2::write::ZlibEncoder;
use flate2::Compression;
use lopdf::{Dictionary, Document, IncrementalDocument, Object, ObjectId, Stream};
use serde::Serialize;

use crate::{load, CoreResult};

/// One packet of the form, by name, in the order the file keeps them.
#[derive(Serialize)]
pub struct Packet {
    pub name: String,
    pub xml: String,
}

/// Where the /XFA entry lives, so a changed copy can be written back to the same place.
enum XfaHome {
    /// /XFA is an array, kept as its own object.
    ArrayObject(ObjectId, Vec<Object>),
    /// /XFA is an array written into the AcroForm dictionary.
    ArrayInline(Vec<Object>),
    /// /XFA is one stream with the whole XDP document.
    Stream(ObjectId),
}

struct Located {
    catalog_id: ObjectId,
    /// The AcroForm dictionary's own object, or None when it's written into the catalog.
    acro_form_id: Option<ObjectId>,
    acro_form: Dictionary,
    home: XfaHome,
}

fn locate(doc: &Document) -> CoreResult<Located> {
    let no_form = || "This PDF isn't an XFA form.".to_string();
    let catalog_id = doc.trailer.get(b"Root").and_then(Object::as_reference).map_err(|_| no_form())?;
    let catalog = doc.get_dictionary(catalog_id).map_err(|_| no_form())?;
    let (acro_form_id, acro_form) = match catalog.get(b"AcroForm").map_err(|_| no_form())? {
        Object::Reference(id) => (Some(*id), doc.get_dictionary(*id).map_err(|_| no_form())?.clone()),
        Object::Dictionary(d) => (None, d.clone()),
        _ => return Err(no_form()),
    };
    let home = match acro_form.get(b"XFA").map_err(|_| no_form())? {
        Object::Array(items) => XfaHome::ArrayInline(items.clone()),
        Object::Reference(id) => match doc.get_object(*id).map_err(|_| no_form())? {
            Object::Array(items) => XfaHome::ArrayObject(*id, items.clone()),
            Object::Stream(_) => XfaHome::Stream(*id),
            _ => return Err(no_form()),
        },
        _ => return Err(no_form()),
    };
    Ok(Located { catalog_id, acro_form_id, acro_form, home })
}

fn stream_text(doc: &Document, id: ObjectId) -> CoreResult<String> {
    let stream = doc.get_object(id).and_then(Object::as_stream).map_err(|_| "A part of the form is missing.".to_string())?;
    let bytes = stream.decompressed_content().unwrap_or_else(|_| stream.content.clone());
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn packet_name(item: &Object) -> Option<String> {
    match item {
        Object::String(bytes, _) => Some(String::from_utf8_lossy(bytes).into_owned()),
        Object::Name(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
        _ => None,
    }
}

/// The form's packets. A form kept as one stream comes back as a single packet named "xdp".
pub fn packets(bytes: &[u8]) -> CoreResult<Vec<Packet>> {
    let doc = load(bytes, None)?;
    if doc.is_encrypted() {
        return Err("This PDF is locked with a password.".into());
    }
    let found = locate(&doc)?;
    let items = match &found.home {
        XfaHome::Stream(id) => return Ok(vec![Packet { name: "xdp".into(), xml: stream_text(&doc, *id)? }]),
        XfaHome::ArrayObject(_, items) | XfaHome::ArrayInline(items) => items,
    };
    let mut out = Vec::new();
    for pair in items.chunks(2) {
        let [name, value] = pair else { continue };
        let (Some(name), Object::Reference(id)) = (packet_name(name), value) else { continue };
        out.push(Packet { name, xml: stream_text(&doc, *id)? });
    }
    Ok(out)
}

fn flate_stream(text: &str) -> CoreResult<Stream> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    let data = encoder.finish().map_err(|e| e.to_string())?;
    let mut dict = Dictionary::new();
    dict.set("Filter", Object::Name(b"FlateDecode".to_vec()));
    Ok(Stream::new(dict, data))
}

/// Puts `datasets` in place of the XDP document's own datasets packet, or
/// adds it before the closing tag when there's none yet.
pub fn replace_datasets_in_xdp(xdp: &str, datasets: &str) -> CoreResult<String> {
    replace_packet_in_xdp(xdp, "datasets", datasets)
}

/// Where `<prefix:local` or `<local` opens (followed by space, `>` or `/`).
fn find_tag_start(xml: &str, local: &str) -> Option<usize> {
    let bytes = xml.as_bytes();
    let mut i = 0;
    while let Some(at) = xml[i..].find('<') {
        let open = i + at;
        let mut j = open + 1;
        while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || matches!(bytes[j], b'_' | b'-' | b'.' | b':')) {
            j += 1;
        }
        let name = &xml[open + 1..j];
        let bare = name.rsplit(':').next().unwrap_or(name);
        if bare == local && j < bytes.len() && matches!(bytes[j], b' ' | b'>' | b'/' | b'\n' | b'\r' | b'\t') {
            return Some(open);
        }
        i = open + 1;
    }
    None
}

/// The end of the element that opens at `start` (after its closing tag, or its `/>`).
fn find_close_end(xml: &str, start: usize, local: &str) -> Option<usize> {
    let open_end = start + xml[start..].find('>')?;
    if xml.as_bytes()[open_end - 1] == b'/' {
        return Some(open_end + 1);
    }
    let mut i = open_end + 1;
    while let Some(at) = xml[i..].find("</") {
        let close = i + at;
        let end = close + xml[close..].find('>')?;
        let name = xml[close + 2..end].trim();
        if name.rsplit(':').next() == Some(local) {
            return Some(end + 1);
        }
        i = end + 1;
    }
    None
}

/// The file with `datasets` (a whole `<xfa:datasets>` element) as the form's
/// data, written as an incremental update after the original bytes.
pub fn set_data(bytes: &[u8], datasets: &str) -> CoreResult<Vec<u8>> {
    set_packets(bytes, &[("datasets".to_string(), datasets.to_string())])
}

/// The file with some of the form's packets replaced (each a whole element,
/// like `<template …>…</template>`), as an incremental update. A packet the
/// file doesn't have yet is added.
pub fn set_packets(bytes: &[u8], packets: &[(String, String)]) -> CoreResult<Vec<u8>> {
    let prev = load(bytes, None)?;
    if prev.is_encrypted() {
        return Err("This PDF is locked with a password.".into());
    }
    let found = locate(&prev)?;
    let mut update = IncrementalDocument::create_from(bytes.to_vec(), prev);

    match found.home {
        XfaHome::Stream(id) => {
            let mut xdp = stream_text(update.get_prev_documents(), id)?;
            for (name, xml) in packets {
                xdp = replace_packet_in_xdp(&xdp, name, xml)?;
            }
            update.new_document.set_object(id, Object::Stream(flate_stream(&xdp)?));
        }
        XfaHome::ArrayObject(_, ref items) | XfaHome::ArrayInline(ref items) => {
            let mut list = items.clone();
            let mut list_changed = false;
            for (name, xml) in packets {
                let existing = list.chunks(2).find_map(|pair| match pair {
                    [n, Object::Reference(id)] if packet_name(n).as_deref() == Some(name.as_str()) => Some(*id),
                    _ => None,
                });
                let stream = Object::Stream(flate_stream(xml)?);
                if let Some(id) = existing {
                    // the same object, newer version: nothing else needs to change
                    update.new_document.set_object(id, stream);
                } else {
                    // not there yet: add it before "form", or else before the closing part
                    let id = update.new_document.add_object(stream);
                    let names: Vec<Option<String>> = list.iter().step_by(2).map(packet_name).collect();
                    let at = names.iter().position(|n| n.as_deref() == Some("form"))
                        .or_else(|| names.iter().position(|n| n.as_deref().is_some_and(|n| n.contains("</xdp:xdp>"))))
                        .unwrap_or(names.len());
                    list.insert(at * 2, Object::Reference(id));
                    list.insert(at * 2, Object::String(name.as_bytes().to_vec(), lopdf::StringFormat::Literal));
                    list_changed = true;
                }
            }
            if list_changed {
                match found.home {
                    XfaHome::ArrayObject(array_id, _) => update.new_document.set_object(array_id, Object::Array(list)),
                    _ => {
                        let mut acro_form = found.acro_form.clone();
                        acro_form.set("XFA", Object::Array(list));
                        match found.acro_form_id {
                            Some(acro_id) => update.new_document.set_object(acro_id, Object::Dictionary(acro_form)),
                            None => {
                                let mut catalog = update.get_prev_documents().get_dictionary(found.catalog_id)
                                    .map_err(|e| e.to_string())?.clone();
                                catalog.set("AcroForm", Object::Dictionary(acro_form));
                                update.new_document.set_object(found.catalog_id, Object::Dictionary(catalog));
                            }
                        }
                    }
                }
            }
        }
    }

    let mut out = Vec::new();
    update.save_to(&mut out).map_err(|e| format!("Couldn't write the PDF: {e}"))?;
    Ok(out)
}

/// Puts `packet` (a whole element) in place of the XDP document's packet of
/// the same name, or adds it before the closing tag.
pub fn replace_packet_in_xdp(xdp: &str, name: &str, packet: &str) -> CoreResult<String> {
    if let Some(start) = find_tag_start(xdp, name) {
        let end = find_close_end(xdp, start, name).ok_or("The form's XML is damaged.")?;
        return Ok(format!("{}{}{}", &xdp[..start], packet, &xdp[end..]));
    }
    let close = xdp.rfind("</xdp:xdp>").ok_or("The form's XML is damaged.")?;
    Ok(format!("{}{}{}", &xdp[..close], packet, &xdp[close..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn swaps_the_datasets_packet() {
        let xdp = "<xdp:xdp><template/><xfa:datasets xmlns:xfa=\"x\"><xfa:data><a>1</a></xfa:data></xfa:datasets><config/></xdp:xdp>";
        let out = replace_datasets_in_xdp(xdp, "<xfa:datasets><xfa:data><a>2</a></xfa:data></xfa:datasets>").unwrap();
        assert_eq!(out, "<xdp:xdp><template/><xfa:datasets><xfa:data><a>2</a></xfa:data></xfa:datasets><config/></xdp:xdp>");
    }

    #[test]
    fn adds_datasets_when_there_are_none() {
        let out = replace_datasets_in_xdp("<xdp:xdp><template/></xdp:xdp>", "<xfa:datasets/>").unwrap();
        assert_eq!(out, "<xdp:xdp><template/><xfa:datasets/></xdp:xdp>");
    }

    #[test]
    fn a_data_element_named_like_the_packet_is_not_mistaken_for_it() {
        // <datasetsInfo> starts with the same letters but isn't the packet
        let xdp = "<xdp:xdp><template><datasetsInfo/></template><xfa:datasets><x/></xfa:datasets></xdp:xdp>";
        let out = replace_datasets_in_xdp(xdp, "<xfa:datasets><y/></xfa:datasets>").unwrap();
        assert!(out.contains("<datasetsInfo/>") && out.contains("<y/>") && !out.contains("<x/>"));
    }
}
