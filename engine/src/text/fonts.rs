// SPDX-License-Identifier: GPL-3.0-or-later
//! The fonts text can be set in, beyond the 14 every PDF reader has built in.
//!
//! The apps tell the engine where fonts are:
//! - families the person can pick (installed fonts, the document's own),
//! - one family per writing system (the Noto fonts from InkLeaf's language
//!   packs, and DejaVu Sans for symbols), used behind the scenes for any
//!   character the chosen font doesn't have.
//!
//! A font file is only read the first time text needs it, and then kept.
//! The list is shared by the whole process, like the fonts on a computer.

use super::scripts::Script;
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, OnceLock, RwLock};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// Installed on this computer or phone.
    System,
    /// Embedded in a PDF being edited.
    Document,
    /// A writing system's fallback font (language packs).
    Script,
}

/// Where a font file comes from.
#[derive(Debug, Clone)]
pub enum Origin {
    Path(PathBuf),
    Bytes(Arc<[u8]>),
}

/// One loaded font: a face (Regular, Bold…) of a family.
pub struct Face {
    /// Unique for this face for as long as the program runs.
    pub key: String,
    pub postscript_name: String,
    pub family_name: String,
    pub bold: bool,
    pub italic: bool,
    data: Arc<[u8]>,
    /// Which font inside a collection (.ttc) file; 0 for a plain font.
    pub index: u32,
    pub units_per_em: f64,
    pub ascender: f64,
    pub descender: f64,
    pub cap_height: f64,
    pub italic_angle: f64,
    /// x0, y0, x1, y1 in font units.
    pub bbox: [f64; 4],
    /// CFF outlines (.otf) rather than TrueType ones.
    pub cff: bool,
    /// Its character map is Unicode (some PDF makers use private codes instead).
    pub unicode: bool,
    coverage: HashSet<u32>,
}

impl Face {
    /// Reads a font file. Fails with a message fit to show, when the file
    /// can't be read or its licence doesn't allow putting it in a PDF.
    pub fn load(data: Arc<[u8]>, index: u32, bold: bool, italic: bool) -> Result<Face, String> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let face = ttf_parser::Face::parse(&data, index).map_err(|_| "This font couldn't be read.".to_string())?;
        if face.tables().cff2.is_some() {
            return Err("This font's outlines are in a format InkLeaf can't put in a PDF yet (CFF2).".into());
        }
        if face.permissions() == Some(ttf_parser::Permissions::Restricted) {
            return Err("This font's licence doesn't allow embedding it in a PDF.".into());
        }
        let name = |id: u16| {
            face.names().into_iter().filter(|n| n.name_id == id).find_map(|n| n.to_string()).unwrap_or_default()
        };
        let postscript_name = name(ttf_parser::name_id::POST_SCRIPT_NAME);
        let family_name = Some(name(ttf_parser::name_id::TYPOGRAPHIC_FAMILY))
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| name(ttf_parser::name_id::FAMILY));

        let mut coverage = HashSet::new();
        let mut unicode = false;
        if let Some(cmap) = face.tables().cmap {
            for sub in cmap.subtables {
                if sub.is_unicode() {
                    unicode = true;
                    sub.codepoints(|cp| {
                        if sub.glyph_index(cp).is_some_and(|g| g.0 != 0) {
                            coverage.insert(cp);
                        }
                    });
                }
            }
        }
        let b = face.global_bounding_box();
        let upem = face.units_per_em() as f64;
        Ok(Face {
            key: format!("face{}", NEXT.fetch_add(1, Ordering::Relaxed)),
            postscript_name: if postscript_name.is_empty() { family_name.replace(' ', "") } else { postscript_name },
            family_name,
            bold,
            italic,
            index,
            units_per_em: upem,
            ascender: face.ascender() as f64,
            descender: face.descender() as f64,
            cap_height: face.capital_height().map_or(face.ascender() as f64 * 0.7, |h| h as f64),
            italic_angle: face.italic_angle() as f64,
            bbox: [b.x_min as f64, b.y_min as f64, b.x_max as f64, b.y_max as f64],
            cff: face.tables().cff.is_some(),
            unicode,
            coverage,
            data,
        })
    }

    pub fn data(&self) -> &Arc<[u8]> {
        &self.data
    }

    pub fn has(&self, c: char) -> bool {
        self.coverage.contains(&(c as u32))
    }

    /// True when every character (line breaks aside) has a glyph here.
    pub fn covers(&self, text: &str) -> bool {
        text.chars().filter(|c| *c != '\n' && *c != '\r').all(|c| self.has(c))
    }

    /// A glyph's own advance width, in font units.
    pub fn advance(&self, glyph: u16) -> f64 {
        ttf_parser::Face::parse(&self.data, self.index)
            .ok()
            .and_then(|f| f.glyph_hor_advance(ttf_parser::GlyphId(glyph)))
            .unwrap_or(0) as f64
    }
}

impl std::fmt::Debug for Face {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Face({} {})", self.key, self.postscript_name)
    }
}

/// A face that may not be read yet.
#[derive(Clone)]
struct Slot {
    bold: bool,
    italic: bool,
    origin: Origin,
    index: u32,
    loaded: Arc<OnceLock<Result<Arc<Face>, String>>>,
}

impl Slot {
    fn get(&self) -> Result<Arc<Face>, String> {
        self.loaded
            .get_or_init(|| {
                let data: Arc<[u8]> = match &self.origin {
                    Origin::Bytes(b) => b.clone(),
                    Origin::Path(p) => std::fs::read(p).map_err(|e| format!("Couldn't read the font {}: {e}", p.display()))?.into(),
                };
                Face::load(data, self.index, self.bold, self.italic).map(Arc::new)
            })
            .clone()
    }
}

/// The closest face to the wanted weight and slant: the right weight
/// matters more than the right slant.
fn best(slots: &[Slot], bold: bool, italic: bool) -> Option<Slot> {
    let score = |s: &Slot| (if s.bold == bold { 0 } else { 2 }) + (if s.italic == italic { 0 } else { 1 });
    slots.iter().min_by_key(|s| score(s)).cloned()
}

struct Family {
    name: String,
    source: Source,
    faces: Vec<Slot>,
}

struct Library {
    families: BTreeMap<String, Family>,
    scripts: BTreeMap<Script, Vec<Slot>>,
    han: Script,
}

static LIBRARY: LazyLock<RwLock<Library>> =
    LazyLock::new(|| RwLock::new(Library { families: BTreeMap::new(), scripts: BTreeMap::new(), han: Script::Sc }));

fn slot(bold: bool, italic: bool, origin: Origin, index: u32) -> Slot {
    Slot { bold, italic, origin, index, loaded: Arc::new(OnceLock::new()) }
}

/// Adds a face to a family the person can choose, making the family if it's
/// new. `key` is how text styles refer to the family (their `family` field).
pub fn add_face(key: &str, name: &str, source: Source, bold: bool, italic: bool, origin: Origin, index: u32) {
    let mut library = LIBRARY.write().unwrap_or_else(|e| e.into_inner());
    let family = library.families.entry(key.to_string()).or_insert_with(|| Family { name: name.to_string(), source, faces: Vec::new() });
    // the same style added again replaces the old one
    family.faces.retain(|s| !(s.bold == bold && s.italic == italic));
    family.faces.push(slot(bold, italic, origin, index));
}

/// Sets the font for a writing system in one style.
pub fn add_script_face(script: Script, bold: bool, italic: bool, origin: Origin, index: u32) {
    let mut library = LIBRARY.write().unwrap_or_else(|e| e.into_inner());
    let faces = library.scripts.entry(script).or_default();
    faces.retain(|s| !(s.bold == bold && s.italic == italic));
    faces.push(slot(bold, italic, origin, index));
}

/// Which Chinese forms Chinese characters take when the text doesn't say:
/// Sc, Tc, Jp or Kr.
pub fn set_han(script: Script) {
    if script.is_cjk() {
        LIBRARY.write().unwrap_or_else(|e| e.into_inner()).han = script;
    }
}

pub fn han() -> Script {
    LIBRARY.read().unwrap_or_else(|e| e.into_inner()).han
}

#[derive(Debug, Clone)]
pub struct FamilyInfo {
    pub key: String,
    pub name: String,
    pub source: Source,
    pub styles: Vec<(bool, bool)>,
}

/// The families the person can choose from.
pub fn families() -> Vec<FamilyInfo> {
    let library = LIBRARY.read().unwrap_or_else(|e| e.into_inner());
    library
        .families
        .iter()
        .map(|(key, f)| FamilyInfo {
            key: key.clone(),
            name: f.name.clone(),
            source: f.source,
            styles: f.faces.iter().map(|s| (s.bold, s.italic)).collect(),
        })
        .collect()
}

/// The face of a family closest to this style, read if it wasn't yet. None
/// if there's no such family; an error if its file can't be used.
pub fn family_face(key: &str, bold: bool, italic: bool) -> Option<Result<Arc<Face>, String>> {
    let chosen = {
        let library = LIBRARY.read().unwrap_or_else(|e| e.into_inner());
        best(&library.families.get(key)?.faces, bold, italic)?
    };
    Some(chosen.get())
}

pub fn family_name(key: &str) -> Option<String> {
    LIBRARY.read().unwrap_or_else(|e| e.into_inner()).families.get(key).map(|f| f.name.clone())
}

/// A writing system's font closest to this style, or None if none was
/// given for it (its language pack isn't installed) or it couldn't be read.
pub fn script_face(script: Script, bold: bool, italic: bool) -> Option<Arc<Face>> {
    let chosen = {
        let library = LIBRARY.read().unwrap_or_else(|e| e.into_inner());
        best(library.scripts.get(&script)?, bold, italic)?
    };
    chosen.get().ok()
}
