// SPDX-License-Identifier: GPL-3.0-or-later
//! Writing text into the PDF: the port of the text half of 3.x's exporter.
//!
//! Text in a standard font is written as it is, in WinAnsi. Text in any
//! other font is written glyph by glyph, exactly where the shaper put each
//! one, and the font goes into the file cut down to just those glyphs (a
//! Chinese font is 10 MB; the few dozen characters typed in it are a few KB).
//! Each embedded font carries a map back to Unicode, so the saved text can
//! still be searched, selected and copied.

use super::{colour, n3, Canvas};
use crate::model::TextStyle;
use crate::text::fonts::Face;
use crate::text::{self, Run, RunFont, BASELINE, LINE_HEIGHT, TEXT_PAD, UNDERLINE_OFFSET, UNDERLINE_THICKNESS};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt::Write as _;
use std::sync::Arc;
use subsetter::GlyphRemapper;

/// A text block's own frame: its top-left corner, x along the lines, y
/// going down them, turned `angle` degrees counter-clockwise.
#[derive(Debug, Clone, Copy)]
pub struct Frame {
    pub x: f64,
    pub y: f64,
    pub angle: f64,
}

impl Frame {
    /// A point in the frame, in the page's user space.
    pub fn to_user(self, lx: f64, ly: f64) -> (f64, f64) {
        let (s, c) = self.angle.to_radians().sin_cos();
        (self.x + lx * c + ly * s, self.y + lx * s - ly * c)
    }
}

/// A font being put into the file, and the glyphs used from it so far.
struct Embedding {
    face: Arc<Face>,
    id: ObjectId,
    glyphs: GlyphRemapper,
    /// What each new glyph number reads as, for copying text out again.
    unicode: BTreeMap<u16, String>,
}

/// Everything kept while one PDF is being written, shared by all its
/// pages: fonts, pictures, and things to tell the user.
#[derive(Default)]
pub struct Writer {
    standard: HashMap<&'static str, ObjectId>,
    embedded: HashMap<String, Embedding>,
    /// Pictures already in the file, by asset id.
    pub images: HashMap<String, ObjectId>,
    pub warnings: BTreeSet<String>,
}

impl Writer {
    pub fn standard(&mut self, out: &mut Document, name: &'static str) -> ObjectId {
        *self.standard.entry(name).or_insert_with(|| {
            out.add_object(dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => name, "Encoding" => "WinAnsiEncoding" })
        })
    }

    fn embedding(&mut self, out: &mut Document, face: &Arc<Face>) -> &mut Embedding {
        self.embedded.entry(face.key.clone()).or_insert_with(|| Embedding {
            face: face.clone(),
            // the font dictionary is written at the end, once the glyphs are known
            id: out.new_object_id(),
            glyphs: GlyphRemapper::new(),
            unicode: BTreeMap::new(),
        })
    }

    /// Writes every embedded font, cut down to the glyphs used.
    pub fn finish(self, out: &mut Document) -> Result<(), String> {
        for e in self.embedded.into_values() {
            write_font(out, e)?;
        }
        Ok(())
    }
}

/// Six capital letters naming a subset, as the PDF format asks, stable for
/// the same font and glyphs.
fn subset_tag(name: &str, glyphs: &GlyphRemapper) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in name.bytes().chain(glyphs.remapped_gids().flat_map(u16::to_be_bytes)) {
        hash = (hash ^ b as u64).wrapping_mul(0x100_0000_01b3);
    }
    (0..6).map(|i| (b'A' + ((hash >> (i * 5)) % 26) as u8) as char).collect()
}

fn write_font(out: &mut Document, e: Embedding) -> Result<(), String> {
    let face = &e.face;
    let subset = subsetter::subset(face.data(), face.index, &e.glyphs)
        .map_err(|err| format!("Couldn't prepare the font {} for the PDF: {err}", face.postscript_name))?;
    let name = format!("{}+{}", subset_tag(&face.postscript_name, &e.glyphs), face.postscript_name.replace([' ', '/', '(', ')'], ""));
    let k = 1000.0 / face.units_per_em;
    let scaled = |v: f64| Object::Integer((v * k).round() as i64);

    let (file_key, file) = if face.cff {
        // CFF outlines go in as the bare CFF table
        let raw = ttf_parser::RawFace::parse(&subset, 0).map_err(|_| "The font subset couldn't be read back.".to_string())?;
        let cff = raw.table(ttf_parser::Tag::from_bytes(b"CFF ")).ok_or("The font subset lost its outlines.")?.to_vec();
        ("FontFile3", Stream::new(dictionary! { "Subtype" => "CIDFontType0C" }, cff))
    } else {
        ("FontFile2", Stream::new(Dictionary::new(), subset))
    };
    let mut file = file;
    let _ = file.compress();
    let file = out.add_object(file);

    let mut flags = 4; // symbolic: glyphs are picked by number, not by a standard encoding
    if face.italic || face.italic_angle != 0.0 {
        flags |= 64;
    }
    let descriptor = out.add_object(dictionary! {
        "Type" => "FontDescriptor",
        "FontName" => Object::Name(name.clone().into_bytes()),
        "Flags" => flags,
        "FontBBox" => vec![scaled(face.bbox[0]), scaled(face.bbox[1]), scaled(face.bbox[2]), scaled(face.bbox[3])],
        "ItalicAngle" => Object::Real(face.italic_angle as f32),
        "Ascent" => scaled(face.ascender),
        "Descent" => scaled(face.descender),
        "CapHeight" => scaled(face.cap_height),
        "StemV" => 80,
        file_key => file,
    });

    // widths of every glyph in the subset, in order of their new numbers
    let widths: Vec<Object> = e.glyphs.remapped_gids().map(|old| scaled(face.advance(old))).collect();
    let mut cid_font = dictionary! {
        "Type" => "Font",
        "Subtype" => if face.cff { "CIDFontType0" } else { "CIDFontType2" },
        "BaseFont" => Object::Name(name.clone().into_bytes()),
        "CIDSystemInfo" => dictionary! {
            "Registry" => Object::string_literal("Adobe"),
            "Ordering" => Object::string_literal("Identity"),
            "Supplement" => 0,
        },
        "FontDescriptor" => descriptor,
        "W" => vec![Object::Integer(0), Object::Array(widths)],
    };
    if !face.cff {
        cid_font.set("CIDToGIDMap", "Identity");
    }
    let cid_font = out.add_object(cid_font);

    let mut to_unicode = Stream::new(Dictionary::new(), unicode_cmap(&e.unicode).into_bytes());
    let _ = to_unicode.compress();
    let to_unicode = out.add_object(to_unicode);

    out.objects.insert(
        e.id,
        Object::Dictionary(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type0",
            "BaseFont" => Object::Name(name.into_bytes()),
            "Encoding" => "Identity-H",
            "DescendantFonts" => vec![Object::Reference(cid_font)],
            "ToUnicode" => to_unicode,
        }),
    );
    Ok(())
}

/// The map from glyph numbers back to text, as a CMap.
fn unicode_cmap(map: &BTreeMap<u16, String>) -> String {
    let mut cmap = String::from(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n\
         /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
         /CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n\
         1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n",
    );
    let entries: Vec<(&u16, &String)> = map.iter().filter(|(_, t)| !t.is_empty()).collect();
    // at most 100 entries per block, as the format asks
    for block in entries.chunks(100) {
        let _ = writeln!(cmap, "{} beginbfchar", block.len());
        for (glyph, text) in block {
            let hex: String = text.encode_utf16().map(|u| format!("{u:04X}")).collect();
            let _ = writeln!(cmap, "<{glyph:04X}> <{hex}>");
        }
        cmap += "endbfchar\n";
    }
    cmap += "endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n";
    cmap
}

/// Text in a PDF content stream: start of a text object, font, colour and
/// placement. Bold a face doesn't have is imitated the usual way, by
/// outlining the letters as well as filling them; italic by slanting 12°.
#[allow(clippy::too_many_arguments)]
fn begin_text(canvas: &mut Canvas, font: &str, size: f64, ink: [f64; 3], fake_bold: bool, fake_italic: bool, angle: f64, x: f64, y: f64) {
    let [r, g, b] = ink;
    let _ = write!(canvas.ops, "BT\n/{font} {} Tf\n{} {} {} rg\n", n3(size), n3(r), n3(g), n3(b));
    if fake_bold {
        let _ = writeln!(canvas.ops, "2 Tr {} {} {} RG {} w", n3(r), n3(g), n3(b), n3(size * 0.035));
    }
    let (s, c) = angle.to_radians().sin_cos();
    let skew = if fake_italic { 12f64.to_radians().tan() } else { 0.0 };
    let _ = writeln!(canvas.ops, "{} {} {} {} {} {} Tm", n3(c), n3(s), n3(-s + skew * c), n3(c + skew * s), n3(x), n3(y));
}

/// One run in a standard font.
#[allow(clippy::too_many_arguments)]
fn standard_run(canvas: &mut Canvas, out: &mut Document, writer: &mut Writer, style: &TextStyle, run: &Run, ink: [f64; 3], at: (f64, f64), angle: f64) {
    let name = text::standard_name(style.font, style.bold, style.italic);
    let id = writer.standard(out, name);
    let resource = canvas.font(id);
    begin_text(canvas, &resource, style.size, ink, false, false, angle, at.0, at.1);
    let hex: String = run.text.chars().filter_map(text::win_ansi).map(|b| format!("{b:02X}")).collect();
    let _ = write!(canvas.ops, "<{hex}> Tj\nET\n");
}

/// One shaped run. Each glyph sits exactly where the shaper put it: advances
/// that differ from the font's own widths (kerning, joined Arabic letters)
/// become TJ adjustments, and marks above or below a letter (Hindi vowel
/// signs, Arabic vowels) use text rise.
#[allow(clippy::too_many_arguments)]
fn shaped_run(canvas: &mut Canvas, out: &mut Document, writer: &mut Writer, face: &Arc<Face>, style: &TextStyle, run: &Run, ink: [f64; 3], at: (f64, f64), angle: f64) {
    let glyphs = text::shape(face, &run.text, run.rtl);
    if glyphs.is_empty() {
        return;
    }
    let k = 1000.0 / face.units_per_em;
    let size = style.size;
    let embedding = writer.embedding(out, face);

    // Which text each glyph stands for. A cluster drawn with one glyph is
    // told to the font's map back to Unicode. A cluster drawn with several
    // glyphs (a Hindi letter with its vowel sign, say), or a glyph that
    // already stands for other text elsewhere, is wrapped in an ActualText
    // span instead, which readers use when copying and searching.
    let mut starts: Vec<usize> = glyphs.iter().map(|g| g.cluster).collect();
    starts.sort_unstable();
    starts.dedup();
    let cluster_text = |start: usize| -> &str {
        let end = starts.iter().find(|&&s| s > start).copied().unwrap_or(run.text.len());
        run.text.get(start..end).unwrap_or("")
    };

    let mut body = String::new();
    let mut items = String::new();
    let mut rise = 0.0;
    let flush = |items: &mut String, body: &mut String| {
        if !items.is_empty() {
            let _ = writeln!(body, "[{}] TJ", items.trim_end());
            items.clear();
        }
    };
    let mut i = 0;
    while i < glyphs.len() {
        // the glyphs of this cluster
        let cluster = glyphs[i].cluster;
        let end = glyphs[i..].iter().position(|g| g.cluster != cluster).map_or(glyphs.len(), |n| i + n);
        let words = cluster_text(cluster);
        let ids: Vec<u16> = glyphs[i..end].iter().map(|g| embedding.glyphs.remap(g.id)).collect();
        let simple = ids.len() == 1 && match embedding.unicode.get(&ids[0]) {
            Some(known) => known == words,
            None => {
                embedding.unicode.insert(ids[0], words.to_string());
                true
            }
        };
        if !simple {
            flush(&mut items, &mut body);
            let utf16: String = std::iter::once(0xFEFF).chain(words.encode_utf16()).map(|u| format!("{u:04X}")).collect();
            let _ = writeln!(body, "/Span <</ActualText <{utf16}>>> BDC");
        }
        for (g, id) in glyphs[i..end].iter().zip(&ids) {
            let want_rise = g.y_offset * k * size / 1000.0;
            if (want_rise - rise).abs() > 1e-4 {
                flush(&mut items, &mut body);
                let _ = writeln!(body, "{} Ts", n3(want_rise));
                rise = want_rise;
            }
            // TJ numbers move left by thousandths of the size
            if g.x_offset != 0.0 {
                let _ = write!(items, "{} ", n3(-g.x_offset * k));
            }
            let _ = write!(items, "<{id:04X}> ");
            let extra = g.x_advance - g.x_offset - face.advance(g.id);
            if extra.abs() > 0.01 {
                let _ = write!(items, "{} ", n3(-extra * k));
            }
        }
        if !simple {
            flush(&mut items, &mut body);
            body += "EMC\n";
        }
        i = end;
    }
    flush(&mut items, &mut body);

    let resource = canvas.font(embedding.id);
    let fake_bold = style.bold && !face.bold;
    let fake_italic = style.italic && !face.italic;
    begin_text(canvas, &resource, size, ink, fake_bold, fake_italic, angle, at.0, at.1);
    canvas.ops += &body;
    canvas.ops += "ET\n";
}

/// Draws a text block (new text, or the new words of edited text) the way
/// the editor lays it out.
pub fn draw_text(canvas: &mut Canvas, out: &mut Document, writer: &mut Writer, style: &TextStyle, frame: Frame) {
    let lines = text::text_lines(&style.text);
    let (width, height) = text::measure(style);
    let offsets = text::line_offsets(style, width);
    let ink = colour(&style.color);
    let size = style.size;

    if let Some(family) = &style.family {
        if !text::needs_shaping(&style.text) && text::active_face(style).is_none() {
            let name = crate::text::fonts::family_name(family).unwrap_or_else(|| "its chosen font".into());
            writer.warnings.insert(format!(
                "Some text couldn't use {name} (it doesn't have every letter typed), so it was saved in a standard font."
            ));
        }
    }

    canvas.ops += "q\n";
    let opacity = style.opacity().clamp(0.0, 1.0);
    if opacity < 1.0 {
        let alpha = Object::Real(opacity as f32);
        let gs = canvas.state(dictionary! { "Type" => "ExtGState", "ca" => alpha.clone(), "CA" => alpha });
        let _ = writeln!(canvas.ops, "/{gs} gs");
    }

    if let Some(background) = &style.background {
        let pad = size * TEXT_PAD;
        let corners = [(-pad, -pad), (width + pad, -pad), (width + pad, height + pad), (-pad, height + pad)];
        canvas.fill_colour(background);
        for (i, (lx, ly)) in corners.iter().enumerate() {
            let (x, y) = frame.to_user(*lx, *ly);
            let _ = write!(canvas.ops, "{} {} {} ", n3(x), n3(y), if i == 0 { "m" } else { "l" });
        }
        canvas.ops += "h f\n";
    }

    let mut missing = false;
    for (i, line) in lines.iter().enumerate() {
        if line.is_empty() {
            continue;
        }
        let baseline = i as f64 * size * LINE_HEIGHT + size * BASELINE;
        let mut cursor = offsets[i];
        let runs = text::line_runs(style, line);
        for run in &runs {
            let width = text::run_width(style, run, size);
            let at = frame.to_user(cursor, baseline);
            match &run.font {
                RunFont::Face(face) => shaped_run(canvas, out, writer, face, style, run, ink, at, frame.angle),
                RunFont::Standard if !run.text.trim().is_empty() => standard_run(canvas, out, writer, style, run, ink, at, frame.angle),
                RunFont::Standard => {}
                RunFont::Missing(_) => missing = true,
            }
            cursor += width;
        }
        if style.underline() {
            let under = i as f64 * size * LINE_HEIGHT + size * (BASELINE + UNDERLINE_OFFSET + UNDERLINE_THICKNESS / 2.0);
            let line_width: f64 = runs.iter().map(|r| text::run_width(style, r, size)).sum();
            let (x1, y1) = frame.to_user(offsets[i], under);
            let (x2, y2) = frame.to_user(offsets[i] + line_width, under);
            let [r, g, b] = ink;
            let _ = writeln!(
                canvas.ops,
                "{} {} {} RG {} w 0 J {} {} m {} {} l S",
                n3(r), n3(g), n3(b), n3((size * UNDERLINE_THICKNESS).max(0.5)), n3(x1), n3(y1), n3(x2), n3(y2)
            );
        }
    }
    canvas.ops += "Q\n";
    if missing {
        writer.warnings.insert(
            "Some text needs a language pack that isn't installed, so it was left out. Install the pack and save again.".into(),
        );
    }
}
