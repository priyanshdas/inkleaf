// SPDX-License-Identifier: GPL-3.0-or-later
//! PDF → PDF/A-2b, the ISO standard for keeping documents readable for
//! decades. The port of 3.x's pdfa.ts.
//!
//! A PDF/A file has to carry everything it needs inside itself:
//!
//! - Every font is embedded. Most PDFs lean on the "standard" fonts
//!   (Helvetica, Times, Courier, and Arial and friends) being on the
//!   reader's computer. Those are swapped for the Liberation fonts, which
//!   have exactly the same letter widths, so nothing on the page moves.
//! - Colours are tied to a known colour space (an sRGB "output intent").
//! - The document describes itself in XMP metadata, including the claim
//!   that it's PDF/A-2b, matching its ordinary document properties.
//! - Nothing can run or reach outside: no JavaScript, no launch actions, no
//!   attached files, and every comment and field has a fixed appearance.
//!
//! Anything that can't be fixed (a font that was never embedded and has no
//! free equivalent, say) is reported rather than hidden.

use super::{load, CoreResult};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream, StringFormat};
use std::collections::{BTreeSet, HashMap};
use std::path::Path;

/// The public-domain sRGB profile by Graeme W. Gill (ArgyllCMS).
const SRGB: &[u8] = include_bytes!("../../assets/sRGB.icc");

pub struct PdfA {
    pub bytes: Vec<u8>,
    /// Things that may stop the file passing a strict validator.
    pub warnings: Vec<String>,
    /// Fonts that were only named in the original and are now embedded.
    pub fonts_embedded: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Family {
    Sans,
    Serif,
    Mono,
}

/// Which Liberation font stands in for a standard (or very common) font,
/// as (family, bold, italic).
fn liberation_for(base_font: &str) -> Option<(Family, bool, bool)> {
    let name = base_font.split_once('+').map_or(base_font, |(_, n)| n).to_ascii_lowercase();
    let starts = |prefixes: &[&str]| prefixes.iter().any(|p| name.starts_with(p));
    let family = if starts(&["helvetica", "arial", "liberationsans", "liberation sans", "arimo"]) {
        Family::Sans
    } else if starts(&["times", "liberationserif", "liberation serif", "tinos"]) {
        Family::Serif
    } else if starts(&["courier", "liberationmono", "liberation mono", "cousine"]) {
        Family::Mono
    } else {
        return None;
    };
    let bold = ["bold", "black", "heavy"].iter().any(|w| name.contains(w));
    let italic = name.contains("italic") || name.contains("oblique");
    Some((family, bold, italic))
}

fn file_name((family, bold, italic): (Family, bool, bool)) -> String {
    let family = match family {
        Family::Sans => "Sans",
        Family::Serif => "Serif",
        Family::Mono => "Mono",
    };
    let style = match (bold, italic) {
        (true, true) => "BoldItalic",
        (true, false) => "Bold",
        (false, true) => "Italic",
        (false, false) => "Regular",
    };
    format!("Liberation{family}-{style}")
}

/// Windows-1252 codes 128–159, which differ from Latin-1.
fn win_ansi(code: u8) -> char {
    const HIGH: [(u8, u32); 27] = [
        (0x80, 0x20ac), (0x82, 0x201a), (0x83, 0x0192), (0x84, 0x201e), (0x85, 0x2026), (0x86, 0x2020), (0x87, 0x2021),
        (0x88, 0x02c6), (0x89, 0x2030), (0x8a, 0x0160), (0x8b, 0x2039), (0x8c, 0x0152), (0x8e, 0x017d), (0x91, 0x2018),
        (0x92, 0x2019), (0x93, 0x201c), (0x94, 0x201d), (0x95, 0x2022), (0x96, 0x2013), (0x97, 0x2014), (0x98, 0x02dc),
        (0x99, 0x2122), (0x9a, 0x0161), (0x9b, 0x203a), (0x9c, 0x0153), (0x9e, 0x017e), (0x9f, 0x0178),
    ];
    HIGH.iter().find(|(c, _)| *c == code).and_then(|(_, u)| char::from_u32(*u)).unwrap_or(code as char)
}

fn resolve<'a>(doc: &'a Document, o: &'a Object) -> &'a Object {
    match o {
        Object::Reference(id) => doc.get_object(*id).unwrap_or(o),
        other => other,
    }
}

fn name_of(doc: &Document, dict: &Dictionary, key: &[u8]) -> Option<String> {
    match resolve(doc, dict.get(key).ok()?) {
        Object::Name(n) => Some(String::from_utf8_lossy(n).into_owned()),
        _ => None,
    }
}

fn dict_at(doc: &Document, dict: &Dictionary, key: &[u8]) -> Option<(Option<ObjectId>, Dictionary)> {
    match dict.get(key).ok()? {
        Object::Reference(id) => doc.get_dictionary(*id).ok().map(|d| (Some(*id), d.clone())),
        Object::Dictionary(d) => Some((None, d.clone())),
        _ => None,
    }
}

fn has_font_file(d: &Dictionary) -> bool {
    d.has(b"FontFile") || d.has(b"FontFile2") || d.has(b"FontFile3")
}

/// The Liberation font files, read once each and embedded once each.
struct Liberation<'a> {
    folder: &'a Path,
    loaded: HashMap<String, (ObjectId, Vec<u8>)>,
}

impl Liberation<'_> {
    fn file(&mut self, doc: &mut Document, name: &str) -> CoreResult<(ObjectId, Vec<u8>)> {
        if let Some(found) = self.loaded.get(name) {
            return Ok(found.clone());
        }
        let path = self.folder.join(format!("{name}.ttf"));
        let data = std::fs::read(&path).map_err(|e| format!("Couldn't read the font {}: {e}", path.display()))?;
        let mut stream = Stream::new(dictionary! { "Length1" => data.len() as i64 }, data.clone());
        let _ = stream.compress();
        let id = doc.add_object(stream);
        self.loaded.insert(name.to_string(), (id, data.clone()));
        Ok((id, data))
    }
}

/// Turns a font that's only named into an embedded TrueType font, with the
/// same code-to-letter mapping and widths that match the embedded file.
fn embed_font(doc: &mut Document, font_id: ObjectId, pick: (Family, bool, bool), fonts: &mut Liberation) -> CoreResult<()> {
    let name = file_name(pick);
    let (file, data) = fonts.file(doc, &name)?;
    let face = ttf_parser::Face::parse(&data, 0).map_err(|_| format!("The font {name} couldn't be read."))?;
    let scale = 1000.0 / face.units_per_em() as f64;
    let font = doc.get_dictionary(font_id).map_err(|e| e.to_string())?.clone();

    // codes → widths, through the font's encoding and any Differences
    let mut differences: HashMap<u8, String> = HashMap::new();
    let encoding = dict_at(doc, &font, b"Encoding");
    if let Some((_, enc)) = &encoding {
        if let Ok(Object::Array(diffs)) = enc.get(b"Differences").map(|d| resolve(doc, d)) {
            let mut code: i64 = 0;
            for item in diffs {
                match resolve(doc, item) {
                    Object::Integer(n) => code = *n,
                    Object::Name(glyph) => {
                        if let Ok(c) = u8::try_from(code) {
                            differences.insert(c, String::from_utf8_lossy(glyph).into_owned());
                        }
                        code += 1;
                    }
                    _ => {}
                }
            }
        }
    }
    let widths: Vec<Object> = (0..=255u8)
        .map(|code| {
            let glyph = differences
                .get(&code)
                .and_then(|n| face.glyph_index_by_name(n))
                .or_else(|| face.glyph_index(win_ansi(code)))
                .unwrap_or(ttf_parser::GlyphId(0));
            Object::Integer((face.glyph_hor_advance(glyph).unwrap_or(0) as f64 * scale).round() as i64)
        })
        .collect();

    let (family, bold, italic) = pick;
    let flags = (family == Family::Mono) as i64 | ((family == Family::Serif) as i64) << 1 | 32 | if italic { 64 } else { 0 };
    let b = face.global_bounding_box();
    let scaled = |v: f64| Object::Integer((v * scale).round() as i64);
    let descriptor = doc.add_object(dictionary! {
        "Type" => "FontDescriptor",
        "FontName" => Object::Name(name.clone().into_bytes()),
        "Flags" => flags,
        "FontBBox" => vec![scaled(b.x_min as f64), scaled(b.y_min as f64), scaled(b.x_max as f64), scaled(b.y_max as f64)],
        "ItalicAngle" => Object::Real(face.italic_angle()),
        "Ascent" => scaled(face.ascender() as f64),
        "Descent" => scaled(face.descender() as f64),
        "CapHeight" => scaled(face.capital_height().unwrap_or(face.ascender()) as f64),
        "StemV" => if bold { 140 } else { 80 },
        "FontFile2" => file,
    });
    let dict = doc.get_dictionary_mut(font_id).map_err(|e| e.to_string())?;
    dict.set("Subtype", "TrueType");
    dict.set("BaseFont", Object::Name(name.into_bytes()));
    dict.set("FirstChar", 0);
    dict.set("LastChar", 255);
    dict.set("Widths", widths);
    dict.set("FontDescriptor", descriptor);
    match encoding {
        // an encoding with Differences: give it WinAnsi as its base
        Some((id, mut enc)) => {
            if !enc.has(b"BaseEncoding") {
                enc.set("BaseEncoding", "WinAnsiEncoding");
                match id {
                    Some(id) => {
                        doc.objects.insert(id, Object::Dictionary(enc));
                    }
                    None => doc.get_dictionary_mut(font_id).map_err(|e| e.to_string())?.set("Encoding", enc),
                }
            }
        }
        // a named encoding other than WinAnsi or MacRoman isn't allowed for
        // TrueType in PDF/A; StandardEncoding text is the same for ASCII
        None => {
            let dict = doc.get_dictionary_mut(font_id).map_err(|e| e.to_string())?;
            if !matches!(dict.get(b"Encoding"), Ok(Object::Name(n)) if n == b"MacRomanEncoding") {
                dict.set("Encoding", "WinAnsiEncoding");
            }
        }
    }
    Ok(())
}

/// A fixed appearance for a sticky note: PDF/A won't let readers draw their own.
fn note_appearance(doc: &mut Document, annot: &Dictionary) -> ObjectId {
    let num = |o: &Object| match o {
        Object::Integer(i) => *i as f64,
        Object::Real(r) => *r as f64,
        _ => 0.0,
    };
    let (w, h) = match annot.get(b"Rect") {
        Ok(Object::Array(r)) if r.len() == 4 => ((num(&r[2]) - num(&r[0])).abs(), (num(&r[3]) - num(&r[1])).abs()),
        _ => (20.0, 20.0),
    };
    let (w, h) = (if w > 0.0 { w } else { 20.0 }, if h > 0.0 { h } else { 20.0 });
    let rgb = match annot.get(b"C") {
        Ok(Object::Array(c)) if c.len() == 3 => [num(&c[0]), num(&c[1]), num(&c[2])],
        _ => [1.0, 0.82, 0.4],
    };
    // a card with three lines, like the note icon on screen
    let content = format!(
        "q {:.3} {:.3} {:.3} rg 0.35 0.35 0.35 RG 0.6 w\n{:.2} {:.2} {:.2} {:.2} re B\n\
         0.3 0.3 0.3 rg {:.2} {:.2} {:.2} {:.2} re f\n{:.2} {:.2} {:.2} {:.2} re f\n{:.2} {:.2} {:.2} {:.2} re f Q",
        rgb[0], rgb[1], rgb[2],
        w * 0.08, h * 0.25, w * 0.84, h * 0.67,
        w * 0.22, h * 0.7, w * 0.56, h * 0.05,
        w * 0.22, h * 0.56, w * 0.56, h * 0.05,
        w * 0.22, h * 0.42, w * 0.36, h * 0.05,
    );
    doc.add_object(Stream::new(
        dictionary! { "Type" => "XObject", "Subtype" => "Form", "BBox" => vec![0.into(), 0.into(), Object::Real(w as f32), Object::Real(h as f32)] },
        content.into_bytes(),
    ))
}

fn pdf_text(text: &str) -> Object {
    let mut bytes = vec![0xFE, 0xFF];
    bytes.extend(text.encode_utf16().flat_map(u16::to_be_bytes));
    Object::String(bytes, StringFormat::Hexadecimal)
}

fn text_of(o: &Object) -> Option<String> {
    let Object::String(bytes, _) = o else { return None };
    Some(if bytes.starts_with(&[0xFE, 0xFF]) {
        String::from_utf16_lossy(&bytes[2..].as_chunks::<2>().0.iter().map(|c| u16::from_be_bytes(*c)).collect::<Vec<_>>())
    } else {
        bytes.iter().map(|b| *b as char).collect()
    })
}

/// Milliseconds since 1970 as (PDF date, ISO date for XMP).
fn dates(ms: f64) -> (String, String) {
    let secs = (ms / 1000.0).floor() as i64;
    let (y, m, d) = crate::decor::civil_from_days(secs.div_euclid(86_400));
    let rest = secs.rem_euclid(86_400);
    let (hh, mm, ss) = (rest / 3600, rest / 60 % 60, rest % 60);
    (format!("D:{y:04}{m:02}{d:02}{hh:02}{mm:02}{ss:02}Z"), format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z"))
}

/// The XMP packet stating PDF/A-2b, matching the document information.
fn xmp(title: &str, author: &str, created: &str, modified: &str) -> String {
    let esc = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let creator = if author.is_empty() { String::new() } else { format!("   <dc:creator><rdf:Seq><rdf:li>{}</rdf:li></rdf:Seq></dc:creator>\n", esc(author)) };
    format!(
        "<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>
<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">
 <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">
  <rdf:Description rdf:about=\"\"
    xmlns:pdfaid=\"http://www.aiim.org/pdfa/ns/id/\"
    xmlns:dc=\"http://purl.org/dc/elements/1.1/\"
    xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\"
    xmlns:pdf=\"http://ns.adobe.com/pdf/1.3/\">
   <pdfaid:part>2</pdfaid:part>
   <pdfaid:conformance>B</pdfaid:conformance>
   <dc:format>application/pdf</dc:format>
   <dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">{}</rdf:li></rdf:Alt></dc:title>
{creator}   <xmp:CreatorTool>InkLeaf PDF</xmp:CreatorTool>
   <xmp:CreateDate>{created}</xmp:CreateDate>
   <xmp:ModifyDate>{modified}</xmp:ModifyDate>
   <xmp:MetadataDate>{modified}</xmp:MetadataDate>
   <pdf:Producer>InkLeaf PDF</pdf:Producer>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end=\"w\"?>",
        esc(title)
    )
}

/// Makes a PDF/A-2b copy. `title` is used when the file has none;
/// `liberation` is the folder holding the Liberation fonts.
pub fn to_pdfa(bytes: &[u8], title: &str, liberation: &Path) -> CoreResult<PdfA> {
    let mut doc = load(bytes, None)?;
    if doc.is_encrypted() {
        return Err("A PDF/A file can't be locked. Unlock this PDF first.".into());
    }
    let mut warnings = BTreeSet::new();
    let mut fonts = Liberation { folder: liberation, loaded: HashMap::new() };
    let mut fonts_embedded = 0;

    // 1. fonts
    let font_ids: Vec<ObjectId> = doc
        .objects
        .iter()
        .filter(|(_, o)| o.as_dict().is_ok_and(|d| d.get(b"Type").and_then(Object::as_name).is_ok_and(|t| t == b"Font")))
        .map(|(id, _)| *id)
        .collect();
    for id in font_ids {
        let font = doc.get_dictionary(id).map_err(|e| e.to_string())?.clone();
        let subtype = name_of(&doc, &font, b"Subtype").unwrap_or_default();
        let base = name_of(&doc, &font, b"BaseFont").unwrap_or_else(|| "unnamed".into());
        if subtype == "Type3" {
            continue;
        }
        if subtype == "Type0" {
            let embedded = match font.get(b"DescendantFonts").map(|d| resolve(&doc, d)) {
                Ok(Object::Array(kids)) => kids.first().and_then(|k| match resolve(&doc, k) {
                    Object::Dictionary(kid) => dict_at(&doc, kid, b"FontDescriptor").map(|(_, fd)| has_font_file(&fd)),
                    _ => None,
                }),
                _ => None,
            };
            if embedded == Some(false) {
                warnings.insert(format!("The font “{base}” isn't embedded and can't be replaced, so the file may not pass a strict PDF/A check."));
            }
            continue;
        }
        let descriptor = dict_at(&doc, &font, b"FontDescriptor");
        if descriptor.as_ref().is_some_and(|(_, d)| has_font_file(d)) {
            continue;
        }
        let Some(pick) = liberation_for(&base) else {
            warnings.insert(format!("The font “{base}” isn't embedded in the original and has no free equivalent, so the file may not pass a strict PDF/A check."));
            continue;
        };
        match (subtype.as_str(), descriptor) {
            // a TrueType font with its metrics but no file only needs the file
            ("TrueType", Some((Some(fd_id), mut fd))) => {
                let (file, _) = fonts.file(&mut doc, &file_name(pick))?;
                fd.set("FontFile2", file);
                doc.objects.insert(fd_id, Object::Dictionary(fd));
            }
            _ => embed_font(&mut doc, id, pick, &mut fonts)?,
        }
        fonts_embedded += 1;
    }

    // 2. nothing that runs or reaches outside
    let catalog_id = doc.trailer.get(b"Root").and_then(Object::as_reference).map_err(|_| "This PDF has no catalog.")?;
    let mut catalog = doc.get_dictionary(catalog_id).map_err(|e| e.to_string())?.clone();
    catalog.remove(b"OpenAction");
    catalog.remove(b"AA");
    if let Some((names_id, mut names)) = dict_at(&doc, &catalog, b"Names") {
        names.remove(b"JavaScript");
        if names.remove(b"EmbeddedFiles").is_some() {
            warnings.insert("Files attached inside the PDF were removed: PDF/A-2 can't carry them.".into());
        }
        match names_id {
            Some(id) => {
                doc.objects.insert(id, Object::Dictionary(names));
            }
            None => catalog.set("Names", names),
        }
    }
    if let Some((form_id, mut form)) = dict_at(&doc, &catalog, b"AcroForm") {
        form.remove(b"NeedAppearances");
        form.remove(b"XFA");
        match form_id {
            Some(id) => {
                doc.objects.insert(id, Object::Dictionary(form));
            }
            None => catalog.set("AcroForm", form),
        }
    }

    // 3. comments and fields: always printed, never hidden, with a fixed look
    const BANNED_ACTIONS: [&[u8]; 11] =
        [b"JavaScript", b"Launch", b"Sound", b"Movie", b"ResetForm", b"ImportData", b"Hide", b"SetOCGState", b"Rendition", b"Trans", b"GoTo3DView"];
    const BANNED_KINDS: [&[u8]; 6] = [b"Sound", b"Movie", b"Screen", b"3D", b"RichMedia", b"FileAttachment"];
    let pages: Vec<ObjectId> = doc.get_pages().into_values().collect();
    for page_id in pages {
        let mut page = doc.get_dictionary(page_id).map_err(|e| e.to_string())?.clone();
        page.remove(b"AA");
        // slide-show transitions mean nothing in an archive
        page.remove(b"Trans");
        let list: Vec<Object> = match page.get(b"Annots").map(|a| resolve(&doc, a)) {
            Ok(Object::Array(a)) => a.clone(),
            _ => Vec::new(),
        };
        let mut kept = Vec::new();
        for item in list {
            let Ok(annot_id) = item.as_reference() else {
                kept.push(item);
                continue;
            };
            let Ok(mut annot) = doc.get_dictionary(annot_id).cloned() else { continue };
            let kind = name_of(&doc, &annot, b"Subtype").unwrap_or_default();
            if BANNED_KINDS.contains(&kind.as_bytes()) {
                continue;
            }
            if let Some((_, action)) = dict_at(&doc, &annot, b"A") {
                if action.get(b"S").and_then(Object::as_name).is_ok_and(|s| BANNED_ACTIONS.contains(&s)) {
                    annot.remove(b"A");
                }
            }
            annot.remove(b"AA");
            if kind != "Popup" {
                // Print on; Invisible, Hidden, NoView and ToggleNoView off
                let flags = annot.get(b"F").and_then(Object::as_i64).unwrap_or(0);
                annot.set("F", (flags | 4) & !(1 | 2 | 32 | 256));
                if kind != "Link" && !annot.has(b"AP") {
                    if kind == "Text" {
                        let look = note_appearance(&mut doc, &annot);
                        annot.set("AP", dictionary! { "N" => look });
                    } else {
                        warnings.insert(format!("A “{kind}” annotation has no fixed appearance, so the file may not pass a strict PDF/A check."));
                    }
                }
                // PDF/A allows one appearance only: no rollover or pressed looks
                if let Some((ap_id, mut ap)) = dict_at(&doc, &annot, b"AP") {
                    ap.remove(b"R");
                    ap.remove(b"D");
                    match ap_id {
                        Some(id) => {
                            doc.objects.insert(id, Object::Dictionary(ap));
                        }
                        None => annot.set("AP", ap),
                    }
                }
            }
            doc.objects.insert(annot_id, Object::Dictionary(annot));
            kept.push(item);
        }
        if page.has(b"Annots") {
            page.set("Annots", kept);
        }
        doc.objects.insert(page_id, Object::Dictionary(page));
    }

    // 4. colour: an sRGB output intent
    let mut profile = Stream::new(dictionary! { "N" => 3 }, SRGB.to_vec());
    let _ = profile.compress();
    let profile = doc.add_object(profile);
    catalog.set(
        "OutputIntents",
        vec![Object::Dictionary(dictionary! {
            "Type" => "OutputIntent",
            "S" => "GTS_PDFA1",
            "OutputConditionIdentifier" => Object::string_literal("sRGB IEC61966-2.1"),
            "Info" => Object::string_literal("sRGB IEC61966-2.1"),
            "RegistryName" => Object::string_literal("http://www.color.org"),
            "DestOutputProfile" => profile,
        })],
    );

    // 5. metadata: document information and matching XMP
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
    let (info_id, mut info) = match doc.trailer.get(b"Info").and_then(Object::as_reference) {
        Ok(id) => (id, doc.get_dictionary(id).cloned().unwrap_or_default()),
        Err(_) => (doc.new_object_id(), Dictionary::new()),
    };
    let existing = |key: &[u8]| info.get(key).ok().and_then(|v| text_of(resolve(&doc, v))).filter(|t| !t.trim().is_empty());
    let doc_title = existing(b"Title").unwrap_or_else(|| title.to_string());
    let author = existing(b"Author").unwrap_or_default();
    let created_ms = existing(b"CreationDate").and_then(|d| crate::read::parse_date(&d)).unwrap_or(now);
    let (created_pdf, created_iso) = dates(created_ms);
    let (modified_pdf, modified_iso) = dates(now);
    // only keys the XMP repeats may stay
    for key in [b"Subject".as_slice(), b"Keywords", b"Creator", b"Trapped"] {
        info.remove(key);
    }
    info.set("Title", pdf_text(&doc_title));
    if !author.is_empty() {
        info.set("Author", pdf_text(&author));
    }
    info.set("Producer", pdf_text("InkLeaf PDF"));
    info.set("CreationDate", Object::string_literal(created_pdf));
    info.set("ModDate", Object::string_literal(modified_pdf));
    doc.objects.insert(info_id, Object::Dictionary(info));
    doc.trailer.set("Info", info_id);
    // XMP must be UTF-8, and is left uncompressed so archives can read it as it is
    let metadata = doc.add_object(Stream::new(dictionary! { "Type" => "Metadata", "Subtype" => "XML" }, xmp(&doc_title, &author, &created_iso, &modified_iso).into_bytes()));
    catalog.set("Metadata", metadata);
    catalog.set("MarkInfo", dictionary! { "Marked" => false });
    let mut prefs = dict_at(&doc, &catalog, b"ViewerPreferences").map(|(_, d)| d).unwrap_or_default();
    prefs.set("DisplayDocTitle", true);
    catalog.set("ViewerPreferences", prefs);
    doc.objects.insert(catalog_id, Object::Dictionary(catalog));

    // 6. a permanent file identifier
    let mut id = [0u8; 16];
    getrandom::fill(&mut id).map_err(|_| "Couldn't make the file's identifier.".to_string())?;
    let id = Object::String(id.to_vec(), StringFormat::Hexadecimal);
    doc.trailer.set("ID", vec![id.clone(), id]);

    // transparency is fine in PDF/A-2, but every stream must be readable
    let lzw = doc.objects.values().any(|o| match o {
        Object::Stream(s) => match s.dict.get(b"Filter") {
            Ok(Object::Name(n)) => n == b"LZWDecode",
            Ok(Object::Array(a)) => a.iter().any(|f| f.as_name().is_ok_and(|n| n == b"LZWDecode")),
            _ => false,
        },
        _ => false,
    });
    if lzw {
        warnings.insert("Some content uses old LZW compression, which PDF/A doesn't allow.".into());
    }

    // a plain cross-reference table, the most widely readable form
    doc.version = "1.7".into();
    let mut bytes = Vec::new();
    crate::pdf::clean_trailer(&mut doc);
    doc.save_to(&mut bytes).map_err(|e| format!("Couldn't write the PDF/A file: {e}"))?;
    Ok(PdfA { bytes, warnings: warnings.into_iter().collect(), fonts_embedded })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standard_fonts_find_their_liberation_twin() {
        assert_eq!(liberation_for("Helvetica-BoldOblique"), Some((Family::Sans, true, true)));
        assert_eq!(liberation_for("ABCDEF+ArialMT"), Some((Family::Sans, false, false)));
        assert_eq!(liberation_for("Times-Italic"), Some((Family::Serif, false, true)));
        assert_eq!(liberation_for("CourierNewPS-BoldMT"), Some((Family::Mono, true, false)));
        assert_eq!(liberation_for("Calibri"), None);
        assert_eq!(file_name((Family::Serif, true, false)), "LiberationSerif-Bold");
        assert_eq!(win_ansi(0x80), '€');
    }
}
