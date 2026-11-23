// SPDX-License-Identifier: GPL-3.0-or-later
//! Invisible text over scanned pages: what OCR adds. The words are written
//! in Tesseract's "GlyphLessFont", which draws nothing but maps every code
//! back to Unicode, so the page looks exactly the same while its words can
//! be found, selected and copied. The same approach Tesseract's own PDF
//! output takes.

use super::{inherited, load, save, CoreResult};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream};
use std::collections::BTreeMap;
use std::fmt::Write as _;

/// Tesseract's pdf.ttf (Apache-2.0, Google Inc.): a font with nothing to draw.
const GLYPHLESS: &[u8] = include_bytes!("../../assets/glyphless.ttf");

/// Each character is half a font size wide in the glyphless font.
const CHAR_WIDTH: f64 = 0.5;

/// One word to lay over a page, in that page's user space.
#[derive(Debug, Clone, PartialEq)]
pub struct LayerWord {
    pub text: String,
    /// Where its baseline starts.
    pub x: f64,
    pub y: f64,
    /// Line height, in points.
    pub size: f64,
    /// Length along the baseline, in points.
    pub width: f64,
    /// Counter-clockwise, in degrees.
    pub angle: f64,
}

/// The glyphless font, written into a file once.
fn glyphless_font(doc: &mut Document) -> ObjectId {
    let mut file = Stream::new(dictionary! { "Length1" => GLYPHLESS.len() as i64 }, GLYPHLESS.to_vec());
    let _ = file.compress();
    let file = doc.add_object(file);
    // every character code shows glyph 1, the empty one
    let mut map = Stream::new(Dictionary::new(), [0u8, 1].repeat(65_536));
    let _ = map.compress();
    let map = doc.add_object(map);
    let descriptor = doc.add_object(dictionary! {
        "Type" => "FontDescriptor",
        "FontName" => "GlyphLessFont",
        "Flags" => 5,
        "FontBBox" => vec![0.into(), Object::Integer(-200), 500.into(), 800.into()],
        "ItalicAngle" => 0,
        "Ascent" => 800,
        "Descent" => Object::Integer(-200),
        "CapHeight" => 800,
        "StemV" => 80,
        "FontFile2" => file,
    });
    let cid_font = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "CIDFontType2",
        "BaseFont" => "GlyphLessFont",
        "CIDSystemInfo" => dictionary! {
            "Registry" => Object::string_literal("Adobe"),
            "Ordering" => Object::string_literal("Identity"),
            "Supplement" => 0,
        },
        "FontDescriptor" => descriptor,
        "DW" => (CHAR_WIDTH * 1000.0) as i64,
        "CIDToGIDMap" => map,
    });
    // codes are UTF-16 units, and read back as themselves
    let cmap = "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n\
        /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
        /CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n\
        1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n\
        1 beginbfrange\n<0000> <FFFF> <0000>\nendbfrange\n\
        endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n";
    let mut to_unicode = Stream::new(Dictionary::new(), cmap.as_bytes().to_vec());
    let _ = to_unicode.compress();
    let to_unicode = doc.add_object(to_unicode);
    doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type0",
        "BaseFont" => "GlyphLessFont",
        "Encoding" => "Identity-H",
        "DescendantFonts" => vec![Object::Reference(cid_font)],
        "ToUnicode" => to_unicode,
    })
}

/// Lays invisible words over pages (by index) of a PDF, and returns the new file.
pub fn add_text_layer(bytes: &[u8], pages: &BTreeMap<usize, Vec<LayerWord>>) -> CoreResult<Vec<u8>> {
    let mut doc = load(bytes, None)?;
    if doc.is_encrypted() {
        return Err("This PDF is locked. Open it with its password first.".into());
    }
    let ids: Vec<ObjectId> = doc.get_pages().into_values().collect();
    let font = glyphless_font(&mut doc);

    for (&index, words) in pages {
        let Some(&page) = ids.get(index) else { continue };
        if words.is_empty() {
            continue;
        }
        let mut ops = String::from("BT\n3 Tr\n");
        let mut size_now = -1.0;
        for w in words {
            let units: Vec<u16> = w.text.encode_utf16().collect();
            if units.is_empty() || w.size <= 0.0 || w.width <= 0.0 {
                continue;
            }
            if (w.size - size_now).abs() > 1e-3 {
                let _ = writeln!(ops, "/IkOcr {:.2} Tf", w.size);
                size_now = w.size;
            }
            // stretch the word to fill its box
            let stretch = 100.0 * w.width / (units.len() as f64 * CHAR_WIDTH * w.size);
            let (s, c) = w.angle.to_radians().sin_cos();
            let hex: String = units.iter().map(|u| format!("{u:04X}")).collect();
            let _ = writeln!(ops, "{c:.5} {s:.5} {:.5} {c:.5} {:.3} {:.3} Tm {stretch:.2} Tz <{hex}> Tj", -s, w.x, w.y);
        }
        ops += "ET\n";

        // the page's own drawing goes in q/Q, so nothing it leaves behind shifts the words
        let mut layer = Stream::new(Dictionary::new(), ops.into_bytes());
        let _ = layer.compress();
        let layer = doc.add_object(layer);
        let open = doc.add_object(Stream::new(Dictionary::new(), b"q\n".to_vec()));
        let close = doc.add_object(Stream::new(Dictionary::new(), b"\nQ\n".to_vec()));
        let existing: Vec<Object> = match doc.get_dictionary(page).map_err(|e| e.to_string())?.get(b"Contents") {
            Ok(Object::Reference(r)) => match doc.get_object(*r) {
                Ok(Object::Array(items)) => items.clone(),
                _ => vec![Object::Reference(*r)],
            },
            Ok(Object::Array(items)) => items.clone(),
            _ => Vec::new(),
        };
        let mut contents = vec![Object::Reference(open)];
        contents.extend(existing);
        contents.push(Object::Reference(close));
        contents.push(Object::Reference(layer));

        // the page's resources (perhaps inherited) with the font added
        let mut resources = match inherited(&doc, page, b"Resources") {
            Some(Object::Dictionary(d)) => d.clone(),
            _ => Dictionary::new(),
        };
        let mut fonts = match resources.get(b"Font") {
            Ok(Object::Dictionary(d)) => d.clone(),
            Ok(Object::Reference(r)) => doc.get_dictionary(*r).cloned().unwrap_or_default(),
            _ => Dictionary::new(),
        };
        fonts.set("IkOcr", font);
        resources.set("Font", fonts);
        let dict = doc.get_dictionary_mut(page).map_err(|e| e.to_string())?;
        dict.set("Resources", resources);
        dict.set("Contents", contents);
    }
    save(&mut doc)
}
