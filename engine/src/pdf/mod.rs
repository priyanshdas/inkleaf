// SPDX-License-Identifier: GPL-3.0-or-later
//! Work on whole PDF files: reading, unlocking, true redaction, repair,
//! compression and password protection. This is the code that ran as
//! WebAssembly inside InkLeaf 3.x, now called natively.

pub mod acroform;
pub mod pdfa;
pub mod text_layer;
pub mod base14;
pub mod compress;
pub mod fonts;
pub mod lexer;
pub mod redact;

use lopdf::encryption::crypt_filters::{Aes256CryptFilter, CryptFilter};
use lopdf::{Document, EncryptionState, EncryptionVersion, LoadOptions, Object, ObjectId, Permissions, SaveOptions, Stream};
use std::sync::Arc;
use redact::Rect;
use serde::{Deserialize, Serialize};
use sha2::Digest;
use std::collections::{BTreeMap, HashMap};

pub type CoreResult<T> = Result<T, String>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inspection {
    pub encrypted: bool,
    /// True when the file opens with an empty user password (owner-only
    /// protection, the common "you can view but not edit" kind).
    pub opens_without_password: bool,
    pub page_count: usize,
}

pub(crate) fn load(bytes: &[u8], password: Option<&str>) -> CoreResult<Document> {
    let options = || LoadOptions { password: password.map(str::to_string), ..Default::default() };
    match Document::load_mem_with_options(bytes, options()) {
        Ok(doc) => Ok(doc),
        Err(first) => {
            // Some files point back to an earlier index that isn't there (InkLeaf
            // 4.0 before 7 Dec 2026 wrote "/Prev 0"). Other readers skip such a
            // pointer; so do we, then try again.
            match without_dangling_prev(bytes) {
                Some(fixed) => Document::load_mem_with_options(&fixed, options()),
                None => Err(first),
            }
            .map_err(|e| format!("Couldn't read this PDF: {e}"))
        }
    }
}

/// The file with every /Prev that doesn't lead to an index blanked out
/// (same length, so nothing else moves), or None if there were none.
fn without_dangling_prev(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut out = bytes.to_vec();
    let mut changed = false;
    let mut i = 0;
    while let Some(at) = bytes[i..].windows(5).position(|w| w == b"/Prev").map(|p| p + i) {
        i = at + 5;
        let mut j = i;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        let digits = bytes[j..].iter().take_while(|b| b.is_ascii_digit()).count();
        let Some(offset) = std::str::from_utf8(&bytes[j..j + digits]).ok().and_then(|t| t.parse::<usize>().ok()) else {
            continue;
        };
        if !index_at(bytes, offset) {
            out[at..j + digits].fill(b' ');
            changed = true;
        }
    }
    changed.then_some(out)
}

/// True when a cross-reference table ("xref") or stream ("12 0 obj") starts at `offset`.
fn index_at(bytes: &[u8], offset: usize) -> bool {
    let Some(rest) = bytes.get(offset..) else { return false };
    let rest = &rest[rest.iter().take_while(|b| b.is_ascii_whitespace()).count()..];
    if rest.starts_with(b"xref") {
        return true;
    }
    let number = rest.iter().take_while(|b| b.is_ascii_digit()).count();
    number > 0 && rest[number..].iter().take(16).copied().collect::<Vec<u8>>().windows(3).any(|w| w == b"obj")
}

/// A file saved in steps (an "incremental update") points back to its
/// earlier index with /Prev. Written out whole, that pointer is stale; a
/// reader that follows it (lopdf does) finds nothing there and gives up.
/// Every whole-file write goes through this first.
pub(crate) fn clean_trailer(doc: &mut Document) {
    for key in [&b"Prev"[..], b"XRefStm"] {
        doc.trailer.remove(key);
    }
}

pub(crate) fn save(doc: &mut Document) -> CoreResult<Vec<u8>> {
    clean_trailer(doc);
    let mut out = Vec::new();
    let options = SaveOptions::builder().use_object_streams(true).use_xref_streams(true).build();
    doc.save_with_options(&mut out, options)
        .map_err(|e| format!("Couldn't write the PDF: {e}"))?;
    // Never hand back a file InkLeaf itself couldn't open again.
    if let Err(why) = Document::load_mem(&out) {
        return Err(format!("The PDF came out unreadable, so it wasn't saved ({why}). Please report this with the file."));
    }
    Ok(out)
}

fn looks_encrypted(bytes: &[u8]) -> bool {
    // lopdf strips /Encrypt from the trailer as it decrypts, so to tell a
    // protected file apart we peek at the raw bytes for the trailer key.
    bytes.windows(8).any(|w| w == b"/Encrypt")
}

pub fn inspect(bytes: &[u8]) -> CoreResult<Inspection> {
    let encrypted = looks_encrypted(bytes);
    match load(bytes, None) {
        Ok(doc) => {
            let still_locked = doc.is_encrypted();
            Ok(Inspection {
                encrypted: encrypted || doc.was_encrypted(),
                opens_without_password: !still_locked && !doc.get_pages().is_empty(),
                page_count: doc.get_pages().len(),
            })
        }
        Err(_) if encrypted => Ok(Inspection { encrypted: true, opens_without_password: false, page_count: 0 }),
        Err(e) => Err(e),
    }
}

/// Returns an unprotected copy of the document. Works for owner-password
/// files with an empty password, or with the user's password when given.
pub fn decrypt(bytes: &[u8], password: &str) -> CoreResult<Vec<u8>> {
    let pw = if password.is_empty() { None } else { Some(password) };
    let mut doc = load(bytes, pw)?;
    if doc.is_encrypted() {
        // older lopdf paths leave the dict in place; try the explicit route
        doc.decrypt(password).map_err(|_| "That password didn't unlock the file.".to_string())?;
    }
    if doc.get_pages().is_empty() {
        return Err("That password didn't unlock the file.".into());
    }
    doc.encryption_state = None;
    doc.trailer.remove(b"Encrypt");
    save(&mut doc)
}

#[derive(Deserialize)]
pub struct RedactJob {
    /// Zero-based page index.
    pub page: usize,
    pub rects: Vec<Rect>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RedactReport {
    pub removed_glyphs: usize,
    pub pages_changed: Vec<usize>,
    pub warnings: Vec<String>,
}

pub fn redact(bytes: &[u8], jobs: &[RedactJob]) -> CoreResult<(Vec<u8>, RedactReport)> {
    let mut doc = load(bytes, None)?;
    let pages: Vec<ObjectId> = doc.get_pages().values().copied().collect();
    let mut report = RedactReport::default();

    // Merge jobs per page so each content stream is rewritten once.
    let mut by_page: BTreeMap<usize, Vec<Rect>> = BTreeMap::new();
    for job in jobs {
        by_page.entry(job.page).or_default().extend(job.rects.iter().copied());
    }

    for (page_index, rects) in by_page {
        let Some(&page_id) = pages.get(page_index) else {
            report.warnings.push(format!("Page {} doesn't exist", page_index + 1));
            continue;
        };

        let fonts: HashMap<Vec<u8>, fonts::FontMetrics> = doc
            .get_page_fonts(page_id)
            .map(|map| map.into_iter().map(|(name, dict)| (name, fonts::load(&doc, dict))).collect())
            .unwrap_or_default();

        let content = doc.get_page_content(page_id);
        let (rewritten, stream_report) = redact::redact_stream(&content, &fonts, &rects, [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);

        for font in stream_report.skipped_fonts {
            report.warnings.push(format!(
                "Page {}: text in font {} couldn't be removed, only covered",
                page_index + 1,
                font
            ));
        }
        if stream_report.removed_glyphs == 0 {
            continue;
        }

        report.removed_glyphs += stream_report.removed_glyphs;
        report.pages_changed.push(page_index);

        let mut stream = Stream::new(lopdf::Dictionary::new(), rewritten);
        let _ = stream.compress();
        let stream_id = doc.add_object(stream);
        if let Ok(page) = doc.get_object_mut(page_id).and_then(Object::as_dict_mut) {
            page.set("Contents", Object::Reference(stream_id));
        }
    }

    // The old content streams are now orphaned. Dropping them is the whole
    // point: otherwise the removed text would still be sitting in the file.
    doc.prune_objects();
    let bytes = save(&mut doc)?;
    Ok((bytes, report))
}

/// Rebuilds a damaged file: reads whatever objects can be found (lopdf
/// rebuilds a broken cross-reference table by scanning the file), drops
/// anything unreachable, numbers the rest afresh and writes a clean copy.
pub fn repair(bytes: &[u8]) -> CoreResult<(Vec<u8>, usize)> {
    let mut doc = load(bytes, None)?;
    let pages = doc.get_pages().len();
    if pages == 0 {
        return Err("No pages could be recovered from this file.".into());
    }
    doc.prune_objects();
    doc.renumber_objects();
    Ok((save(&mut doc)?, pages))
}

/// Last pass before writing to disk: throw away anything no longer reachable
/// from the document (deleted pages, replaced streams, old revisions).
pub fn finalize(bytes: &[u8]) -> CoreResult<Vec<u8>> {
    let mut doc = load(bytes, None)?;
    doc.prune_objects();
    save(&mut doc)
}

// --- compress & protect ---------------------------------------------------------

pub fn compress_pdf(bytes: &[u8], level: compress::Level) -> CoreResult<(Vec<u8>, compress::CompressReport)> {
    let mut doc = load(bytes, None)?;
    if doc.is_encrypted() {
        return Err("Unlock this PDF before compressing it.".into());
    }
    let mut report = compress::compress(&mut doc, level);
    let out = save(&mut doc)?;
    report.before = bytes.len();
    // never hand back something bigger than what came in
    if out.len() >= bytes.len() {
        report.after = bytes.len();
        return Ok((bytes.to_vec(), report));
    }
    report.after = out.len();
    Ok((out, report))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtectRequest {
    /// Needed to open the file. May be empty for "restrict editing only".
    pub user_password: String,
    /// Needed to change the restrictions. Random when empty.
    pub owner_password: String,
    pub allow_print: bool,
    pub allow_copy: bool,
    pub allow_edit: bool,
}

/// Encrypts with AES-256 (PDF 2.0, the strongest standard PDF encryption).
pub fn protect(bytes: &[u8], request: &ProtectRequest) -> CoreResult<Vec<u8>> {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|_| "Couldn't get random numbers for the encryption key.".to_string())?;
    protect_with_seed(bytes, request, &seed)
}

/// Same as `protect`, with the 32 bytes the file key comes from given
/// rather than drawn at random. Tests use it to get repeatable files.
pub fn protect_with_seed(bytes: &[u8], request: &ProtectRequest, seed: &[u8; 32]) -> CoreResult<Vec<u8>> {
    let mut doc = load(bytes, None)?;
    if doc.is_encrypted() {
        return Err("This PDF is still locked. Open it with its password first.".into());
    }
    doc.encryption_state = None;
    doc.trailer.remove(b"Encrypt");

    let mut permissions = Permissions::COPYABLE_FOR_ACCESSIBILITY;
    if request.allow_print {
        permissions |= Permissions::PRINTABLE | Permissions::PRINTABLE_IN_HIGH_QUALITY;
    }
    if request.allow_copy {
        permissions |= Permissions::COPYABLE;
    }
    if request.allow_edit {
        permissions |= Permissions::MODIFIABLE | Permissions::ANNOTABLE | Permissions::FILLABLE | Permissions::ASSEMBLABLE;
    }

    // derive the file key and a fallback owner password from the seed
    let file_key: [u8; 32] = sha2::Sha256::digest([seed.as_slice(), b"file-key"].concat()).into();
    let owner = if request.owner_password.is_empty() {
        sha2::Sha256::digest([seed.as_slice(), b"owner"].concat()).iter().map(|b| format!("{b:02x}")).collect::<String>()
    } else {
        request.owner_password.clone()
    };

    let filter: Arc<dyn CryptFilter> = Arc::new(Aes256CryptFilter);
    let version = EncryptionVersion::V5 {
        encrypt_metadata: true,
        crypt_filters: BTreeMap::from([(b"StdCF".to_vec(), filter)]),
        file_encryption_key: &file_key,
        stream_filter: b"StdCF".to_vec(),
        string_filter: b"StdCF".to_vec(),
        owner_password: &owner,
        user_password: &request.user_password,
        permissions,
    };
    let state = EncryptionState::try_from(version).map_err(|e| format!("Couldn't set up encryption: {e}"))?;
    doc.encrypt(&state).map_err(|e| format!("Couldn't encrypt the PDF: {e}"))?;

    // classic cross-reference table: object streams would hide objects from
    // the per-object encryption some readers expect
    let mut out = Vec::new();
    clean_trailer(&mut doc);
    doc.save_to(&mut out).map_err(|e| format!("Couldn't write the PDF: {e}"))?;
    Ok(out)
}

#[derive(Deserialize)]
pub struct FontRequest {
    /// Zero-based page index.
    pub page: usize,
    /// The font's PostScript name as pdf.js reports it, with or without the
    /// six-letter subset prefix ("ABCDEF+Calibri").
    pub name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FontInfo {
    /// "truetype" (FontFile2) or "opentype" (FontFile3 /OpenType).
    pub kind: String,
    pub base_font: String,
}

fn strip_subset(name: &str) -> &str {
    match name.split_once('+') {
        Some((prefix, rest)) if prefix.len() == 6 && prefix.bytes().all(|b| b.is_ascii_uppercase()) => rest,
        _ => name,
    }
}

/// Finds the font file embedded for a font used on a page, so edited text can
/// be written in the document's own typeface. Only TrueType and OpenType
/// programs are returned; bare CFF and Type 1 can't be re-embedded as they are.
pub fn font_file(bytes: &[u8], request: &FontRequest) -> CoreResult<(Vec<u8>, FontInfo)> {
    let doc = load(bytes, None)?;
    let pages: Vec<ObjectId> = doc.get_pages().values().copied().collect();
    let page_id = *pages.get(request.page).ok_or("No such page")?;
    let wanted = strip_subset(&request.name).to_string();

    let deref = |o: &Object| -> Option<Object> {
        match o {
            Object::Reference(id) => doc.get_object(*id).ok().cloned(),
            other => Some(other.clone()),
        }
    };

    let fonts = doc.get_page_fonts(page_id).map_err(|e| format!("Couldn't read the page's fonts: {e}"))?;
    for font in fonts.values() {
        let base = font
            .get(b"BaseFont")
            .ok()
            .and_then(|o| o.as_name().ok())
            .map(|n| String::from_utf8_lossy(n).into_owned())
            .unwrap_or_default();
        if strip_subset(&base) != wanted {
            continue;
        }

        // simple fonts carry the descriptor; Type0 fonts keep it on the descendant
        let mut descriptor = font.get(b"FontDescriptor").ok().and_then(&deref);
        if descriptor.is_none() {
            if let Some(Object::Array(kids)) = font.get(b"DescendantFonts").ok().and_then(&deref) {
                if let Some(Object::Dictionary(cid)) = kids.first().and_then(&deref) {
                    descriptor = cid.get(b"FontDescriptor").ok().and_then(&deref);
                }
            }
        }
        let Some(Object::Dictionary(descriptor)) = descriptor else { continue };

        let (stream, kind) = if let Ok(Object::Reference(id)) = descriptor.get(b"FontFile2") {
            (doc.get_object(*id).ok().and_then(|o| o.as_stream().ok()), "truetype")
        } else if let Ok(Object::Reference(id)) = descriptor.get(b"FontFile3") {
            let stream = doc.get_object(*id).ok().and_then(|o| o.as_stream().ok());
            let subtype = stream
                .and_then(|s| s.dict.get(b"Subtype").ok())
                .and_then(|o| o.as_name().ok())
                .map(|n| n.to_vec())
                .unwrap_or_default();
            if subtype != b"OpenType" {
                continue;
            }
            (stream, "opentype")
        } else {
            continue;
        };
        let Some(stream) = stream else { continue };
        let data = stream.decompressed_content().unwrap_or_else(|_| stream.content.clone());
        return Ok((data, FontInfo { kind: kind.into(), base_font: base }));
    }
    Err("The font isn't embedded in a form Inkleaf can reuse".into())
}

// --- page sizes -------------------------------------------------------------------

/// What the editor needs to know about a page before drawing it.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct PageInfo {
    /// The visible area, [x0, y0, x1, y1] in user space: the crop box where
    /// there is one, kept inside the media box, the same as pdf.js reported.
    pub view: [f64; 4],
    /// The page's own /Rotate, in degrees clockwise: 0, 90, 180 or 270.
    pub rotate: i32,
}

impl PageInfo {
    pub fn width(&self) -> f64 {
        self.view[2] - self.view[0]
    }
    pub fn height(&self) -> f64 {
        self.view[3] - self.view[1]
    }
}

/// Looks up a page attribute that may be set on the page or any parent.
pub(crate) fn inherited<'a>(doc: &'a Document, page: ObjectId, key: &[u8]) -> Option<&'a Object> {
    let mut node = doc.get_dictionary(page).ok()?;
    for _ in 0..32 {
        if let Ok(value) = node.get(key) {
            return match value {
                Object::Reference(id) => doc.get_object(*id).ok(),
                other => Some(other),
            };
        }
        let parent = node.get(b"Parent").and_then(Object::as_reference).ok()?;
        node = doc.get_dictionary(parent).ok()?;
    }
    None
}

fn number(o: &Object) -> Option<f64> {
    match o {
        Object::Integer(i) => Some(*i as f64),
        Object::Real(r) => Some(*r as f64),
        _ => None,
    }
}

fn read_box(doc: &Document, o: Option<&Object>) -> Option<[f64; 4]> {
    let array = o?.as_array().ok()?;
    if array.len() != 4 {
        return None;
    }
    let mut v = [0.0; 4];
    for (slot, item) in v.iter_mut().zip(array) {
        let item = match item {
            Object::Reference(id) => doc.get_object(*id).ok()?,
            other => other,
        };
        *slot = number(item)?;
    }
    // corners can come in any order
    Some([v[0].min(v[2]), v[1].min(v[3]), v[0].max(v[2]), v[1].max(v[3])])
}

/// Every page's visible box and rotation, in page order.
pub fn page_info(bytes: &[u8]) -> CoreResult<Vec<PageInfo>> {
    let doc = load(bytes, None)?;
    if doc.is_encrypted() {
        return Err("This PDF is locked. Open it with its password first.".into());
    }
    Ok(doc.get_pages().values().map(|&id| page_info_of(&doc, id)).collect())
}

pub(crate) fn page_info_of(doc: &Document, id: ObjectId) -> PageInfo {
    // US Letter when a file forgets its media box, as pdf.js and PDFium do
    let media = read_box(doc, inherited(doc, id, b"MediaBox")).unwrap_or([0.0, 0.0, 612.0, 792.0]);
    let view = match read_box(doc, inherited(doc, id, b"CropBox")) {
        Some(c) => {
            let v = [c[0].max(media[0]), c[1].max(media[1]), c[2].min(media[2]), c[3].min(media[3])];
            if v[2] > v[0] && v[3] > v[1] { v } else { media }
        }
        None => media,
    };
    let rotate = inherited(doc, id, b"Rotate").and_then(number).map(|r| r as i32).unwrap_or(0);
    let rotate = if rotate % 90 == 0 { rotate.rem_euclid(360) } else { 0 };
    PageInfo { view, rotate }
}

/// A PDF of `count` empty pages, `width` × `height` points each.
pub fn blank_pages(count: usize, width: f64, height: f64) -> CoreResult<Vec<u8>> {
    let mut doc = Document::with_version("1.7");
    let pages_id = doc.new_object_id();
    let size = vec![Object::Integer(0), Object::Integer(0), Object::Real(width as f32), Object::Real(height as f32)];
    let kids: Vec<Object> = (0..count)
        .map(|_| {
            let page = lopdf::dictionary! { "Type" => "Page", "Parent" => pages_id, "MediaBox" => size.clone(), "Resources" => lopdf::Dictionary::new() };
            Object::Reference(doc.add_object(page))
        })
        .collect();
    doc.objects.insert(pages_id, Object::Dictionary(lopdf::dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => count as i64 }));
    let catalog = doc.add_object(lopdf::dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    doc.trailer.set("Root", catalog);
    save(&mut doc)
}
