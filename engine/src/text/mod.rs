// SPDX-License-Identifier: GPL-3.0-or-later
//! Laying out text: which font each character is written in, which way it
//! reads, and how wide each line is. The port of 3.x's fonts.ts.
//!
//! The editor on screen and the saved PDF both ask here, so text sits in the
//! same place in both.
//!
//! A line is split into runs: stretches in one font and one direction.
//! Each character gets the first font that has it: the font the person
//! chose, then the standard PDF fonts (Western European letters), then the
//! font for its writing system. Runs are put in visual order with the
//! Unicode bidirectional algorithm, so Arabic and Hebrew read right to
//! left while numbers and Latin words inside them don't.

pub mod fonts;
pub mod scripts;

use crate::model::{FontFamily, TextAlign, TextStyle};
use crate::pdf::base14;
use fonts::Face;
use scripts::{classify, han_for, CharClass, Script};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};

/// Line spacing, as a multiple of the font size.
pub const LINE_HEIGHT: f64 = 1.2;
/// From the top of a line to its baseline, as a fraction of the size.
pub const BASELINE: f64 = 0.94;
/// Space around text with a background, as a fraction of the size.
pub const TEXT_PAD: f64 = 0.18;
pub const UNDERLINE_OFFSET: f64 = 0.11;
pub const UNDERLINE_THICKNESS: f64 = 0.06;

// --- the 14 standard PDF fonts ------------------------------------------------------------

/// The standard font for a style: regular, bold, italic, bold italic.
pub fn standard_name(font: FontFamily, bold: bool, italic: bool) -> &'static str {
    let names = match font {
        FontFamily::Sans => ["Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Helvetica-BoldOblique"],
        FontFamily::Serif => ["Times-Roman", "Times-Bold", "Times-Italic", "Times-BoldItalic"],
        FontFamily::Mono => ["Courier", "Courier-Bold", "Courier-Oblique", "Courier-BoldOblique"],
    };
    names[bold as usize + 2 * italic as usize]
}

/// The characters Windows-1252 puts at 0x80–0x9F.
const WIN_ANSI_HIGH: [(u8, u32); 27] = [
    (0x80, 0x20ac), (0x82, 0x201a), (0x83, 0x0192), (0x84, 0x201e), (0x85, 0x2026), (0x86, 0x2020), (0x87, 0x2021),
    (0x88, 0x02c6), (0x89, 0x2030), (0x8a, 0x0160), (0x8b, 0x2039), (0x8c, 0x0152), (0x8e, 0x017d), (0x91, 0x2018),
    (0x92, 0x2019), (0x93, 0x201c), (0x94, 0x201d), (0x95, 0x2022), (0x96, 0x2013), (0x97, 0x2014), (0x98, 0x02dc),
    (0x99, 0x2122), (0x9a, 0x0161), (0x9b, 0x203a), (0x9c, 0x0153), (0x9e, 0x017e), (0x9f, 0x0178),
];

/// The byte a character is written as with a standard font, if it can be.
pub fn win_ansi(c: char) -> Option<u8> {
    let cp = c as u32;
    if (0x20..=0x7e).contains(&cp) || (0xa0..=0xff).contains(&cp) {
        return Some(cp as u8);
    }
    WIN_ANSI_HIGH.iter().find(|(_, u)| *u == cp).map(|(b, _)| *b)
}

/// True when a line needs more than the standard fonts (or right-to-left handling).
pub fn needs_shaping(line: &str) -> bool {
    line.chars().any(|c| win_ansi(c).is_none())
}

/// Widths in thousandths of the size, by WinAnsi byte.
fn standard_widths(name: &str) -> &'static [u16; 256] {
    static TABLES: LazyLock<HashMap<&'static str, [u16; 256]>> = LazyLock::new(|| {
        let build = |table: &[(&str, u16)]| {
            let mut widths = [0u16; 256];
            for (byte, glyph) in base14::WIN_ANSI.iter().enumerate() {
                if let Some((_, w)) = table.iter().find(|(n, _)| n == glyph) {
                    widths[byte] = *w;
                }
            }
            widths
        };
        let mut t = HashMap::new();
        // the slanted Helveticas have the same widths as the upright ones
        t.insert("Helvetica", build(base14::HELVETICA));
        t.insert("Helvetica-Bold", build(base14::HELVETICA_BOLD));
        t.insert("Times-Roman", build(base14::TIMES_ROMAN));
        t.insert("Times-Bold", build(base14::TIMES_BOLD));
        t.insert("Times-Italic", build(base14::TIMES_ITALIC));
        t.insert("Times-BoldItalic", build(base14::TIMES_BOLD_ITALIC));
        t.insert("Courier", [600; 256]);
        t
    });
    let base = match name {
        "Helvetica-Oblique" => "Helvetica",
        "Helvetica-BoldOblique" => "Helvetica-Bold",
        n if n.starts_with("Courier") => "Courier",
        n => n,
    };
    &TABLES[base]
}

/// Width of text in a standard font, in points. Characters it can't write count as nothing.
pub fn standard_width(name: &str, text: &str, size: f64) -> f64 {
    let widths = standard_widths(name);
    text.chars().filter_map(win_ansi).map(|b| widths[b as usize] as f64).sum::<f64>() / 1000.0 * size
}

// --- shaping -------------------------------------------------------------------------------

/// One glyph placed by the shaper, in font units.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Glyph {
    pub id: u16,
    /// Byte offset in the run's text of the characters this glyph shows.
    pub cluster: usize,
    pub x_advance: f64,
    pub x_offset: f64,
    pub y_offset: f64,
}

/// Shapes a run with HarfBuzz's rules (via rustybuzz): ligatures, Indic
/// conjuncts and vowel signs, joined Arabic letters, kerning, marks.
/// Right-to-left runs come back in visual order, left to right.
pub fn shape(face: &Face, text: &str, rtl: bool) -> Arc<Vec<Glyph>> {
    // shaped runs by face, direction and text: the editor asks for the same lines again and again
    type Cache = HashMap<(String, bool, String), Arc<Vec<Glyph>>>;
    static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);
    let key = (face.key.clone(), rtl, text.to_string());
    if let Some(hit) = CACHE.lock().ok().and_then(|c| c.get(&key).cloned()) {
        return hit;
    }
    let glyphs = match rustybuzz::Face::from_slice(face.data(), face.index) {
        Some(rb) => {
            let mut buffer = rustybuzz::UnicodeBuffer::new();
            buffer.push_str(text);
            buffer.set_direction(if rtl { rustybuzz::Direction::RightToLeft } else { rustybuzz::Direction::LeftToRight });
            buffer.guess_segment_properties();
            let out = rustybuzz::shape(&rb, &[], buffer);
            out.glyph_infos()
                .iter()
                .zip(out.glyph_positions())
                .map(|(info, pos)| Glyph {
                    id: info.glyph_id as u16,
                    cluster: info.cluster as usize,
                    x_advance: pos.x_advance as f64,
                    x_offset: pos.x_offset as f64,
                    y_offset: pos.y_offset as f64,
                })
                .collect()
        }
        None => Vec::new(),
    };
    let glyphs = Arc::new(glyphs);
    if let Ok(mut cache) = CACHE.lock() {
        if cache.len() > 4000 {
            cache.clear();
        }
        cache.insert(key, glyphs.clone());
    }
    glyphs
}

// --- runs ----------------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub enum RunFont {
    /// The standard PDF font for the style.
    Standard,
    Face(Arc<Face>),
    /// No font for this writing system yet (its language pack isn't
    /// installed). Measured roughly and left out when saving.
    Missing(Script),
}

#[derive(Debug, Clone)]
pub struct Run {
    pub text: String,
    pub font: RunFont,
    pub rtl: bool,
}

impl Run {
    fn same_font(&self, other: &RunFont) -> bool {
        match (&self.font, other) {
            (RunFont::Standard, RunFont::Standard) => true,
            (RunFont::Face(a), RunFont::Face(b)) => a.key == b.key,
            (RunFont::Missing(a), RunFont::Missing(b)) => a == b,
            _ => false,
        }
    }
}

/// The face the person chose for this text, whatever it covers. None for
/// a standard font, or a chosen font that can't be used.
pub fn chosen_face(style: &TextStyle) -> Option<Arc<Face>> {
    fonts::family_face(style.family.as_deref()?, style.bold, style.italic)?.ok()
}

/// The chosen face when it has every character of the text. Otherwise the
/// text falls back to standard and script fonts, on screen and in the file alike.
pub fn active_face(style: &TextStyle) -> Option<Arc<Face>> {
    chosen_face(style).filter(|f| f.covers(&style.text))
}

/// Brackets and the like flip in right-to-left text. The shaper does this
/// for script fonts; standard-font runs need it done here.
fn mirrored(c: char) -> char {
    match c {
        '(' => ')', ')' => '(', '[' => ']', ']' => '[', '{' => '}', '}' => '{', '<' => '>', '>' => '<',
        '«' => '»', '»' => '«', '‹' => '›', '›' => '‹',
        other => other,
    }
}

/// Splits a line into runs, in visual (left to right) order.
pub fn line_runs(style: &TextStyle, line: &str) -> Vec<Run> {
    if !needs_shaping(line) {
        let font = match active_face(style) {
            Some(face) => RunFont::Face(face),
            None => RunFont::Standard,
        };
        return vec![Run { text: line.to_string(), font, rtl: false }];
    }

    let chosen = chosen_face(style);
    let han = han_for(line, fonts::han());
    let (bold, italic) = (style.bold, style.italic);
    let pick = |c: char, class: CharClass| -> RunFont {
        if let Some(face) = chosen.as_ref().filter(|f| f.has(c)) {
            return RunFont::Face(face.clone());
        }
        if win_ansi(c).is_some() {
            return RunFont::Standard;
        }
        let script = match class {
            CharClass::Script(s) => s,
            CharClass::Han => han,
            CharClass::Mark | CharClass::Common => Script::Symbols,
        };
        let mut wanted_missing = false;
        for s in [script, Script::Symbols, Script::Latin] {
            match fonts::script_face(s, bold, italic) {
                Some(face) if face.has(c) => return RunFont::Face(face),
                None if s == script => wanted_missing = true,
                _ => {}
            }
        }
        RunFont::Missing(if wanted_missing { script } else { Script::Symbols })
    };

    let chars: Vec<(usize, char)> = line.char_indices().collect();
    let mut fonts_of: Vec<RunFont> = Vec::with_capacity(chars.len());
    for (i, &(_, c)) in chars.iter().enumerate() {
        let class = classify(c);
        // marks and joiners belong with the letter before them
        if class == CharClass::Mark && i > 0 {
            let previous = fonts_of[i - 1].clone();
            fonts_of.push(previous);
        } else {
            fonts_of.push(pick(c, class));
        }
    }

    let bidi = unicode_bidi::BidiInfo::new(line, None);
    let level = |byte: usize| bidi.levels.get(byte).map_or(0, |l| l.number());

    // logical runs: same font, same level
    let mut logical: Vec<(Run, u8)> = Vec::new();
    for (i, &(byte, c)) in chars.iter().enumerate() {
        let lvl = level(byte);
        match logical.last_mut() {
            Some((run, l)) if *l == lvl && run.same_font(&fonts_of[i]) => run.text.push(c),
            _ => logical.push((Run { text: c.to_string(), font: fonts_of[i].clone(), rtl: lvl % 2 == 1 }, lvl)),
        }
    }

    // UAX #9 rule L2: from the highest level down to the lowest odd one,
    // reverse every stretch of runs at that level or higher
    let max = logical.iter().map(|(_, l)| *l).max().unwrap_or(0);
    let min_odd = logical.iter().map(|(_, l)| *l).filter(|l| l % 2 == 1).min().unwrap_or(u8::MAX);
    let mut lvl = max;
    while lvl >= min_odd && lvl > 0 {
        let mut i = 0;
        while i < logical.len() {
            if logical[i].1 < lvl {
                i += 1;
                continue;
            }
            let mut j = i;
            while j < logical.len() && logical[j].1 >= lvl {
                j += 1;
            }
            logical[i..j].reverse();
            i = j;
        }
        lvl -= 1;
    }

    logical
        .into_iter()
        .map(|(mut run, _)| {
            // the shaper puts right-to-left glyphs in visual order itself;
            // standard-font runs aren't shaped, so they're turned round here
            if run.rtl && !matches!(run.font, RunFont::Face(_)) {
                run.text = run.text.chars().rev().map(mirrored).collect();
            }
            run
        })
        .collect()
}

/// Width of a run in points.
pub fn run_width(style: &TextStyle, run: &Run, size: f64) -> f64 {
    match &run.font {
        RunFont::Face(face) => shape(face, &run.text, run.rtl).iter().map(|g| g.x_advance).sum::<f64>() / face.units_per_em * size,
        RunFont::Standard => standard_width(standard_name(style.font, style.bold, style.italic), &run.text, size),
        // a rough guess until the font arrives
        RunFont::Missing(_) => run.text.chars().count() as f64 * size * 0.6,
    }
}

pub fn text_lines(text: &str) -> Vec<&str> {
    text.split('\n').collect()
}

/// Width of one line in points.
pub fn line_width(style: &TextStyle, line: &str, size: f64) -> f64 {
    line_runs(style, line).iter().map(|r| run_width(style, r, size)).sum()
}

/// Size of a block of text in its own (unturned) frame, in points.
pub fn measure(style: &TextStyle) -> (f64, f64) {
    let lines = text_lines(&style.text);
    let width = lines.iter().map(|l| line_width(style, l, style.size)).fold(0.0, f64::max);
    (width.max(style.size * 0.3), lines.len() as f64 * style.size * LINE_HEIGHT)
}

/// How far each line is pushed right inside the block, for the alignment.
pub fn line_offsets(style: &TextStyle, block_width: f64) -> Vec<f64> {
    let factor = match style.align() {
        TextAlign::Left => 0.0,
        TextAlign::Center => 0.5,
        TextAlign::Right => 1.0,
    };
    text_lines(&style.text)
        .iter()
        .map(|line| if factor == 0.0 { 0.0 } else { (block_width - line_width(style, line, style.size)) * factor })
        .collect()
}

/// Writing systems this text needs fonts for that haven't been given yet.
/// The app can fetch their language packs before saving.
pub fn missing_scripts(style: &TextStyle) -> Vec<Script> {
    let mut missing: Vec<Script> = text_lines(&style.text)
        .iter()
        .flat_map(|l| line_runs(style, l))
        .filter_map(|r| if let RunFont::Missing(s) = r.font { Some(s) } else { None })
        .collect();
    missing.sort();
    missing.dedup();
    missing
}
