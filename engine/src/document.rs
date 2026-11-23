// SPDX-License-Identifier: GPL-3.0-or-later
//! One open document, the same as 3.x's EditorDoc.
//!
//! The PDF files themselves never change while you edit. Everything you do is
//! recorded here and only baked into a new PDF when you save (see export.rs).
//!
//! Undo is cheap however big the document gets: edits never change data in
//! place, they swap in a new page list, a new annotation list for the page
//! touched, a new set of form values. Each of those sits behind an `Arc`, so
//! an undo step only remembers *which* lists were current, and pages nobody
//! touched share their data with every other step.

use crate::model::{Annot, Decor, Forms, FormValue, Note, OutlineItem, PageRef, Rect};
use crate::pdf::{self, PageInfo};
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

const MAX_HISTORY: usize = 200;

/// A PDF file the document takes pages from. The first one opened is the
/// main source; inserting pages from another file adds more.
#[derive(Debug, Clone)]
pub struct Source {
    pub id: String,
    pub name: String,
    /// Unencrypted bytes. Everything we save is built from these.
    pub bytes: Arc<[u8]>,
    pub pages: Vec<PageInfo>,
}

/// A picture placed on a page (or a signature), kept once however many
/// times it's used.
#[derive(Debug, Clone)]
pub struct Asset {
    pub id: String,
    pub bytes: Arc<[u8]>,
    pub kind: ImageKind,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageKind {
    Png,
    Jpeg,
}

/// The undoable part of a document.
#[derive(Debug, Clone, Default)]
pub struct Snapshot {
    pub pages: Arc<Vec<PageRef>>,
    pub annots: BTreeMap<String, Arc<Vec<Annot>>>,
    pub forms: Arc<Forms>,
    pub decor: Arc<Decor>,
    /// Bookmarks, once edited in InkLeaf; none keeps the file's own.
    pub outline: Arc<Option<Vec<OutlineItem>>>,
}

impl Snapshot {
    /// True when both hold the very same lists (not just equal ones).
    fn same(&self, other: &Snapshot) -> bool {
        Arc::ptr_eq(&self.pages, &other.pages)
            && Arc::ptr_eq(&self.forms, &other.forms)
            && Arc::ptr_eq(&self.decor, &other.decor)
            && Arc::ptr_eq(&self.outline, &other.outline)
            && self.annots.len() == other.annots.len()
            && self.annots.iter().all(|(k, v)| other.annots.get(k).is_some_and(|o| Arc::ptr_eq(v, o)))
    }
}

/// Which state a save was made from. Saving takes a moment, and edits made
/// meanwhile mustn't be marked as saved.
#[derive(Debug, Clone)]
pub struct Version {
    snapshot: Snapshot,
    source_edits: u64,
}

pub struct Document {
    pub name: String,
    /// How {date} reads in headers and footers, in the user's own format.
    /// When none, it's written like "23 Nov 2026".
    pub date_text: Option<String>,
    pub path: Option<String>,
    pub main_source: String,
    /// Set when the original file was password-protected or locked.
    pub was_protected: bool,
    sources: BTreeMap<String, Source>,
    assets: BTreeMap<String, Asset>,
    state: Snapshot,
    history: Vec<Snapshot>,
    cursor: usize,
    saved_at: Snapshot,
    /// Changes outside the undo history (OCR adding a text layer to a source).
    source_edits: u64,
    source_edits_saved: u64,
    /// Pages whose original comments now live here as notes. Only on these may
    /// the exporter drop the file's own comments; anywhere else they are the
    /// only copy and have to be left alone.
    adopted_notes: HashSet<String>,
}

/// Makes ids like 3.x did: a prefix, then random letters and digits.
pub fn new_id(prefix: &str) -> String {
    const LETTERS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut random = [0u8; 10];
    if getrandom::fill(&mut random).is_err() {
        // no system randomness: the clock is still unique enough for ids
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        random.iter_mut().enumerate().for_each(|(i, b)| *b = (nanos >> (i * 6)) as u8);
    }
    let tail: String = random.iter().map(|b| LETTERS[*b as usize % LETTERS.len()] as char).collect();
    format!("{prefix}_{tail}")
}

impl Document {
    /// Opens a PDF for editing. `bytes` must already be unlocked (see
    /// `pdf::decrypt`), since everything saved is built from them.
    pub fn open(bytes: Vec<u8>, name: &str, path: Option<&str>) -> Result<Document, String> {
        let mut doc = Document {
            name: name.to_string(),
            date_text: None,
            path: path.map(str::to_string),
            main_source: String::new(),
            was_protected: false,
            sources: BTreeMap::new(),
            assets: BTreeMap::new(),
            state: Snapshot::default(),
            history: Vec::new(),
            cursor: 0,
            saved_at: Snapshot::default(),
            source_edits: 0,
            source_edits_saved: 0,
            adopted_notes: HashSet::new(),
        };
        let source = doc.add_source(bytes, name)?;
        let pages = (0..doc.sources[&source].pages.len())
            .map(|index| PageRef { id: new_id("p"), src: source.clone(), index, rotation: 0, crop: None })
            .collect();
        doc.main_source = source;
        doc.state.pages = Arc::new(pages);
        doc.reset_history();
        Ok(doc)
    }

    /// Adds another PDF to take pages from, and returns its id.
    pub fn add_source(&mut self, bytes: Vec<u8>, name: &str) -> Result<String, String> {
        let pages = pdf::page_info(&bytes)?;
        if pages.is_empty() {
            return Err("This PDF has no pages.".into());
        }
        let id = new_id("s");
        self.sources.insert(id.clone(), Source { id: id.clone(), name: name.to_string(), bytes: bytes.into(), pages });
        Ok(id)
    }

    /// Swaps in new bytes for a source (OCR adds an invisible text layer).
    /// Page ids stay the same, so marks and history are untouched.
    pub fn replace_source(&mut self, src: &str, bytes: Vec<u8>) -> Result<(), String> {
        let pages = pdf::page_info(&bytes)?;
        let source = self.sources.get_mut(src).ok_or("That file isn't part of this document.")?;
        if pages.len() != source.pages.len() {
            return Err("The new copy has a different number of pages.".into());
        }
        source.bytes = bytes.into();
        source.pages = pages;
        self.source_edits += 1;
        Ok(())
    }

    /// Picks up the sticky notes already in the main file, so they can be
    /// read, edited and deleted like any made here. Done once, right after
    /// opening; it isn't an edit, so it's neither unsaved nor undoable.
    pub fn adopt_existing_notes(&mut self, notes: BTreeMap<usize, Vec<Note>>) {
        if notes.is_empty() || self.history.len() != 1 {
            return;
        }
        for page in self.state.pages.iter() {
            if page.src != self.main_source {
                continue;
            }
            let Some(found) = notes.get(&page.index).filter(|n| !n.is_empty()) else { continue };
            let mut list = self.annots(&page.id).to_vec();
            list.extend(found.iter().cloned().map(Annot::Note));
            self.state.annots.insert(page.id.clone(), Arc::new(list));
            self.adopted_notes.insert(page.id.clone());
        }
        self.reset_history();
    }

    pub fn has_adopted_notes(&self, page_id: &str) -> bool {
        self.adopted_notes.contains(page_id)
    }

    // --- reading -------------------------------------------------------------

    pub fn sources(&self) -> impl Iterator<Item = &Source> {
        self.sources.values()
    }

    pub fn source(&self, id: &str) -> Option<&Source> {
        self.sources.get(id)
    }

    pub fn asset(&self, id: &str) -> Option<&Asset> {
        self.assets.get(id)
    }

    pub fn pages(&self) -> &[PageRef] {
        &self.state.pages
    }

    pub fn forms(&self) -> &Forms {
        &self.state.forms
    }

    pub fn decor(&self) -> &Decor {
        &self.state.decor
    }

    pub fn outline(&self) -> Option<&[OutlineItem]> {
        self.state.outline.as_deref()
    }

    pub fn page(&self, id: &str) -> Option<&PageRef> {
        self.state.pages.iter().find(|p| p.id == id)
    }

    pub fn page_index(&self, id: &str) -> Option<usize> {
        self.state.pages.iter().position(|p| p.id == id)
    }

    pub fn annots(&self, page_id: &str) -> &[Annot] {
        self.state.annots.get(page_id).map(|a| a.as_slice()).unwrap_or(&[])
    }

    pub fn info(&self, page: &PageRef) -> &PageInfo {
        &self.sources[&page.src].pages[page.index]
    }

    /// Total clockwise rotation the page is shown with: its own plus ours.
    pub fn display_rotation(&self, page: &PageRef) -> i32 {
        (self.info(page).rotate + page.rotation).rem_euclid(360)
    }

    /// The visible part of the page in user space: its crop, or the whole page.
    pub fn view_box(&self, page: &PageRef) -> Rect {
        page.crop.unwrap_or_else(|| {
            let [x0, y0, x1, y1] = self.info(page).view;
            Rect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
        })
    }

    /// Page size as shown (after rotation and crop), in points.
    pub fn display_size(&self, page: &PageRef) -> (f64, f64) {
        let b = self.view_box(page);
        if self.display_rotation(page) % 180 != 0 { (b.h, b.w) } else { (b.w, b.h) }
    }

    pub fn find_annot(&self, id: &str) -> Option<(&str, &Annot)> {
        self.state.annots.iter().find_map(|(page, list)| list.iter().find(|a| a.id() == id).map(|a| (page.as_str(), a)))
    }

    // --- annotation edits ---------------------------------------------------------
    // These change the live state but don't make an undo step on their own.
    // Call commit() when the gesture is finished (or revert() if it's cancelled).

    fn set_annots(&mut self, page_id: &str, list: Vec<Annot>) {
        self.state.annots.insert(page_id.to_string(), Arc::new(list));
    }

    pub fn add_annot(&mut self, page_id: &str, annot: Annot) {
        let mut list = self.annots(page_id).to_vec();
        list.push(annot);
        self.set_annots(page_id, list);
    }

    /// Replaces the annotation with the same id. False if nothing changed.
    pub fn update_annot(&mut self, page_id: &str, annot: Annot) -> bool {
        let list = self.annots(page_id);
        match list.iter().position(|a| a.id() == annot.id()) {
            Some(i) if list[i] != annot => {
                let mut list = list.to_vec();
                list[i] = annot;
                self.set_annots(page_id, list);
                true
            }
            _ => false,
        }
    }

    pub fn remove_annot(&mut self, page_id: &str, id: &str) -> bool {
        let list = self.annots(page_id);
        if !list.iter().any(|a| a.id() == id) {
            return false;
        }
        let kept = list.iter().filter(|a| a.id() != id).cloned().collect();
        self.set_annots(page_id, kept);
        true
    }

    /// Moves an annotation to the top of the stack on its page.
    pub fn bring_to_front(&mut self, page_id: &str, id: &str) -> bool {
        let list = self.annots(page_id);
        let Some(i) = list.iter().position(|a| a.id() == id) else { return false };
        if i + 1 == list.len() {
            return false;
        }
        let mut list = list.to_vec();
        let picked = list.remove(i);
        list.push(picked);
        self.set_annots(page_id, list);
        true
    }

    pub fn set_form(&mut self, name: &str, value: FormValue) -> bool {
        if self.state.forms.get(name) == Some(&value) {
            return false;
        }
        let mut forms = (*self.state.forms).clone();
        forms.insert(name.to_string(), value);
        self.state.forms = Arc::new(forms);
        true
    }

    // --- whole-document settings (each is its own undo step) ----------------------

    pub fn set_decor(&mut self, decor: Decor) -> bool {
        if *self.state.decor == decor {
            return false;
        }
        self.state.decor = Arc::new(decor);
        self.commit()
    }

    pub fn set_outline(&mut self, outline: Option<Vec<OutlineItem>>) -> bool {
        if *self.state.outline == outline {
            return false;
        }
        self.state.outline = Arc::new(outline);
        self.commit()
    }

    /// Crops pages to `crop` (clipped to each page), or uncrops them with none.
    pub fn set_crop(&mut self, ids: &[&str], crop: Option<Rect>) -> bool {
        let mut changed = false;
        let pages: Vec<PageRef> = self
            .state
            .pages
            .iter()
            .map(|p| {
                if !ids.contains(&p.id.as_str()) {
                    return p.clone();
                }
                let new_crop = crop.and_then(|b| {
                    let [x0, y0, x1, y1] = self.info(p).view;
                    let (cx0, cy0) = (x0.max(b.x), y0.max(b.y));
                    let (cx1, cy1) = (x1.min(b.x + b.w), y1.min(b.y + b.h));
                    // a box that misses this page (or barely touches it) leaves it as it is
                    (cx1 - cx0 >= 10.0 && cy1 - cy0 >= 10.0).then_some(Rect { x: cx0, y: cy0, w: cx1 - cx0, h: cy1 - cy0 })
                });
                let new_crop = if crop.is_some() && new_crop.is_none() { p.crop } else { new_crop };
                if new_crop == p.crop {
                    return p.clone();
                }
                changed = true;
                PageRef { crop: new_crop, ..p.clone() }
            })
            .collect();
        if !changed {
            return false;
        }
        self.state.pages = Arc::new(pages);
        self.commit()
    }

    // --- page edits (each is its own undo step) ---------------------------------

    /// Adds pages at `at`. Each is (source id, page index). `notes` are the
    /// comments already in those pages, by source page index. Returns the new ids.
    pub fn insert_pages(&mut self, at: usize, pages: &[(String, usize)], notes: Option<&BTreeMap<usize, Vec<Note>>>) -> Vec<String> {
        let created: Vec<PageRef> = pages
            .iter()
            .filter(|(src, index)| self.sources.get(src).is_some_and(|s| *index < s.pages.len()))
            .map(|(src, index)| PageRef { id: new_id("p"), src: src.clone(), index: *index, rotation: 0, crop: None })
            .collect();
        if created.is_empty() {
            return Vec::new();
        }
        let mut list = (*self.state.pages).clone();
        let at = at.min(list.len());
        list.splice(at..at, created.iter().cloned());
        self.state.pages = Arc::new(list);
        if let Some(notes) = notes {
            for page in &created {
                let Some(found) = notes.get(&page.index).filter(|n| !n.is_empty()) else { continue };
                let fresh = found.iter().map(|n| Annot::Note(Note { id: new_id("note"), ..n.clone() })).collect();
                self.set_annots(&page.id, fresh);
                self.adopted_notes.insert(page.id.clone());
            }
        }
        self.commit();
        created.into_iter().map(|p| p.id).collect()
    }

    pub fn delete_pages(&mut self, ids: &[&str]) -> Result<bool, String> {
        let remaining: Vec<PageRef> = self.state.pages.iter().filter(|p| !ids.contains(&p.id.as_str())).cloned().collect();
        if remaining.is_empty() {
            return Err("A PDF needs at least one page.".into());
        }
        if remaining.len() == self.state.pages.len() {
            return Ok(false);
        }
        self.state.pages = Arc::new(remaining);
        for id in ids {
            self.state.annots.remove(*id);
        }
        Ok(self.commit())
    }

    /// Moves pages (keeping their order among themselves) so they start at
    /// `to`, an index into the list *with* the moving pages still in it.
    pub fn move_pages(&mut self, ids: &[&str], to: usize) -> bool {
        let moving = |p: &PageRef| ids.contains(&p.id.as_str());
        let picked: Vec<PageRef> = self.state.pages.iter().filter(|p| moving(p)).cloned().collect();
        let mut rest: Vec<PageRef> = self.state.pages.iter().filter(|p| !moving(p)).cloned().collect();
        let before = self.state.pages.iter().take(to).filter(|p| !moving(p)).count();
        rest.splice(before..before, picked);
        if rest.iter().zip(self.state.pages.iter()).all(|(a, b)| a.id == b.id) {
            return false;
        }
        self.state.pages = Arc::new(rest);
        self.commit()
    }

    /// Turns pages clockwise by `delta` degrees (a multiple of 90).
    pub fn rotate_pages(&mut self, ids: &[&str], delta: i32) -> bool {
        let mut changed = false;
        let pages: Vec<PageRef> = self
            .state
            .pages
            .iter()
            .map(|p| {
                let turned = (p.rotation + delta).rem_euclid(360);
                if ids.contains(&p.id.as_str()) && turned != p.rotation {
                    changed = true;
                    PageRef { rotation: turned, ..p.clone() }
                } else {
                    p.clone()
                }
            })
            .collect();
        if !changed {
            return false;
        }
        self.state.pages = Arc::new(pages);
        self.commit()
    }

    // --- pictures -----------------------------------------------------------------

    /// Adds a PNG or JPEG, or finds the copy already added, and returns its id.
    pub fn add_asset(&mut self, bytes: Vec<u8>) -> Result<String, String> {
        if let Some(existing) = self.assets.values().find(|a| *a.bytes == *bytes) {
            return Ok(existing.id.clone());
        }
        let (kind, width, height) = image_size(&bytes).ok_or("That picture isn't a PNG or JPEG InkLeaf can read.")?;
        let id = new_id("img");
        self.assets.insert(id.clone(), Asset { id: id.clone(), bytes: bytes.into(), kind, width, height });
        Ok(id)
    }

    // --- history ------------------------------------------------------------------

    fn reset_history(&mut self) {
        self.history = vec![self.state.clone()];
        self.cursor = 0;
        self.saved_at = self.state.clone();
    }

    /// Records the current state as an undo step, if anything changed.
    pub fn commit(&mut self) -> bool {
        if self.state.same(&self.history[self.cursor]) {
            return false;
        }
        self.history.truncate(self.cursor + 1);
        self.history.push(self.state.clone());
        if self.history.len() > MAX_HISTORY {
            self.history.remove(0);
        }
        self.cursor = self.history.len() - 1;
        true
    }

    /// Throws away changes made since the last commit (a cancelled drag, say).
    pub fn revert(&mut self) {
        self.state = self.history[self.cursor].clone();
    }

    pub fn can_undo(&self) -> bool {
        self.cursor > 0
    }

    pub fn can_redo(&self) -> bool {
        self.cursor + 1 < self.history.len()
    }

    pub fn undo(&mut self) -> bool {
        if !self.can_undo() {
            return false;
        }
        self.cursor -= 1;
        self.state = self.history[self.cursor].clone();
        true
    }

    pub fn redo(&mut self) -> bool {
        if !self.can_redo() {
            return false;
        }
        self.cursor += 1;
        self.state = self.history[self.cursor].clone();
        true
    }

    /// Pages whose marks differ between now and `before`, for repainting
    /// only what changed after an undo or redo.
    pub fn pages_changed_since(&self, before: &Version) -> Vec<String> {
        let then = &before.snapshot;
        if !Arc::ptr_eq(&then.pages, &self.state.pages) {
            return self.state.pages.iter().map(|p| p.id.clone()).collect();
        }
        self.state
            .pages
            .iter()
            .filter(|p| match (then.annots.get(&p.id), self.state.annots.get(&p.id)) {
                (Some(a), Some(b)) => !Arc::ptr_eq(a, b),
                (None, None) => false,
                _ => true,
            })
            .map(|p| p.id.clone())
            .collect()
    }

    pub fn is_dirty(&self) -> bool {
        !self.history[self.cursor].same(&self.saved_at) || self.source_edits != self.source_edits_saved
    }

    /// For a document made in InkLeaf (converted, say) that isn't on disk yet.
    pub fn mark_unsaved(&mut self) {
        self.source_edits += 1;
    }

    pub fn version(&self) -> Version {
        Version { snapshot: self.history[self.cursor].clone(), source_edits: self.source_edits }
    }

    pub fn mark_saved(&mut self, name: &str, path: Option<&str>, at: Version) {
        self.name = name.to_string();
        self.path = path.map(str::to_string);
        self.source_edits_saved = at.source_edits;
        self.saved_at = at.snapshot;
    }
}

/// What kind of picture this is and how many pixels it has, from its header.
pub fn image_size(bytes: &[u8]) -> Option<(ImageKind, u32, u32)> {
    if bytes.len() >= 24 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") && &bytes[12..16] == b"IHDR" {
        let w = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
        let h = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
        return (w > 0 && h > 0).then_some((ImageKind::Png, w, h));
    }
    if bytes.starts_with(&[0xFF, 0xD8]) {
        // walk the JPEG's markers to the frame header, which holds the size
        let mut i = 2;
        while i + 9 < bytes.len() {
            if bytes[i] != 0xFF {
                return None;
            }
            let marker = bytes[i + 1];
            if marker == 0xFF {
                i += 1;
                continue;
            }
            let len = u16::from_be_bytes([bytes[i + 2], bytes[i + 3]]) as usize;
            let is_frame = matches!(marker, 0xC0..=0xCF) && !matches!(marker, 0xC4 | 0xC8 | 0xCC);
            if is_frame {
                let h = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
                let w = u16::from_be_bytes([bytes[i + 7], bytes[i + 8]]) as u32;
                return (w > 0 && h > 0).then_some((ImageKind::Jpeg, w, h));
            }
            i += 2 + len;
        }
    }
    None
}
