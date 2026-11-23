// SPDX-License-Identifier: GPL-3.0-or-later
//! The text already on a page, as runs: stretches of one line in one font,
//! with where they sit and how they're set. The editor uses them to find
//! the line under the pointer and turn it into an edit (see
//! `Editor::replacement_at`). The port of 3.x's text-finder.ts, built on
//! PDFium's characters instead of pdf.js.

use crate::geometry::Affine;
use crate::model::{FontFamily, Rect};
use crate::pdfium::{PageText, TextChar};
use serde::Serialize;

/// Above the baseline and below it, as fractions of the size, for a line's box.
pub const ASCENT: f64 = 0.9;
pub const DESCENT: f64 = 0.24;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRun {
    pub text: String,
    /// Where the baseline starts, in user space.
    pub x: f64,
    pub y: f64,
    /// Length along the baseline, in points.
    pub width: f64,
    pub size: f64,
    /// Counter-clockwise, in degrees.
    pub angle: f64,
    pub font: FontFamily,
    pub bold: bool,
    pub italic: bool,
    /// The font's name inside the PDF, such as "ABCDEF+Calibri-Bold".
    pub font_name: String,
    /// The text's colour, when the file says.
    pub colour: Option<String>,
    /// Which of the page's characters it covers: start..end.
    pub start: usize,
    pub end: usize,
}

/// A best guess at the standard font closest to a PDF font.
pub fn guess_family(name: &str) -> FontFamily {
    let s = name.to_ascii_lowercase();
    if ["mono", "courier", "consol", "menlo"].iter().any(|w| s.contains(w)) {
        FontFamily::Mono
    } else if ["serif", "times", "georgia", "garamond", "roman", "cambria", "minion", "book"].iter().any(|w| s.contains(w))
        && !s.contains("sans")
    {
        FontFamily::Serif
    } else {
        FontFamily::Sans
    }
}

fn looks_bold(name: &str) -> bool {
    let s = name.to_ascii_lowercase();
    ["bold", "black", "heavy", "semibold", "demi"].iter().any(|w| s.contains(w))
}

fn looks_italic(name: &str) -> bool {
    let s = name.to_ascii_lowercase();
    s.contains("italic") || s.contains("oblique")
}

/// Where a character sits along a run's baseline (lx) and above it (ly),
/// and how far along the baseline its right edge reaches.
fn in_frame(c: &TextChar, x: f64, y: f64, angle: f64) -> (f64, f64, f64) {
    let to_frame = Affine::translate(-x, -y).then(&Affine::rotate(-angle));
    let (lx, ly) = to_frame.apply(c.origin[0], c.origin[1]);
    let [l, b, r, t] = c.bounds;
    let right = [(l, b), (r, b), (l, t), (r, t)].iter().map(|&(px, py)| to_frame.apply(px, py).0).fold(f64::MIN, f64::max);
    (lx, ly, right)
}

/// Groups a page's characters into runs.
pub fn runs(text: &PageText) -> Vec<TextRun> {
    let mut out: Vec<TextRun> = Vec::new();
    let mut current: Option<TextRun> = None;
    let finish = |run: Option<TextRun>, out: &mut Vec<TextRun>| {
        if let Some(mut run) = run {
            let trimmed = run.text.trim_end().len();
            run.text.truncate(trimmed);
            if !run.text.trim().is_empty() && run.width > 0.0 && run.size > 0.0 {
                out.push(run);
            }
        }
    };

    for (i, c) in text.chars.iter().enumerate() {
        if c.ch == '\r' || c.ch == '\n' {
            finish(current.take(), &mut out);
            continue;
        }
        let space = c.ch.is_whitespace();
        let font_name = text.fonts.get(c.font).cloned().unwrap_or_default();
        let size = c.font_size;

        // does this character carry on the run?
        let fits = current.as_ref().is_some_and(|run| {
            let (lx, ly, _) = in_frame(c, run.x, run.y, run.angle);
            let same_line = ly.abs() <= run.size * 0.2 && lx >= run.width - run.size * 0.5 && lx - run.width <= run.size * 1.5;
            let same_style = space || (run.font_name == font_name && (size - run.size).abs() <= run.size * 0.05);
            let turn = (c.angle - run.angle).rem_euclid(360.0);
            let same_turn = turn.min(360.0 - turn) < 1.0;
            same_line && same_style && same_turn
        });
        if !fits {
            finish(current.take(), &mut out);
            if space {
                continue;
            }
            current = Some(TextRun {
                text: String::new(),
                x: c.origin[0],
                y: c.origin[1],
                width: 0.0,
                size,
                angle: c.angle,
                font: guess_family(&font_name),
                bold: c.weight >= 600 || looks_bold(&font_name),
                italic: c.italic || looks_italic(&font_name),
                font_name,
                colour: c.colour.clone(),
                start: i,
                end: i,
            });
        }
        let run = current.as_mut().expect("a run was just started");
        run.text.push(c.ch);
        run.end = i + 1;
        if !space {
            let (_, _, right) = in_frame(c, run.x, run.y, run.angle);
            run.width = run.width.max(right);
        }
    }
    finish(current, &mut out);
    out
}

/// A point in a run's own frame: along the baseline, and up from it.
fn local(run: &TextRun, x: f64, y: f64) -> (f64, f64) {
    Affine::translate(-run.x, -run.y).then(&Affine::rotate(-run.angle)).apply(x, y)
}

/// The run under a point in user space, if any.
pub fn run_at(runs: &[TextRun], x: f64, y: f64) -> Option<&TextRun> {
    let tolerance = 1.0;
    runs.iter().find(|run| {
        let (lx, ly) = local(run, x, y);
        lx >= -tolerance && lx <= run.width + tolerance && ly >= -run.size * DESCENT - tolerance && ly <= run.size * ASCENT + tolerance
    })
}

/// The area a run occupies, as an upright box in user space.
pub fn run_box(run: &TextRun, pad: f64) -> Rect {
    let frame = Affine::rotate(run.angle).then(&Affine::translate(run.x, run.y));
    let (top, bottom) = (run.size * ASCENT, -run.size * DESCENT);
    let corners = [(-pad, bottom), (run.width + pad, bottom), (-pad, top), (run.width + pad, top)].map(|(lx, ly)| frame.apply(lx, ly));
    let x0 = corners.iter().map(|c| c.0).fold(f64::MAX, f64::min);
    let x1 = corners.iter().map(|c| c.0).fold(f64::MIN, f64::max);
    let y0 = corners.iter().map(|c| c.1).fold(f64::MAX, f64::min);
    let y1 = corners.iter().map(|c| c.1).fold(f64::MIN, f64::max);
    Rect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

/// Outlines around characters start..end, one per line they're on.
pub fn outline(text: &PageText, start: usize, end: usize) -> Vec<[[f64; 2]; 4]> {
    let mut out = Vec::new();
    let mut i = start;
    while i < end {
        // skip line breaks; each line gets its own outline
        let c = &text.chars[i];
        if c.ch == '\r' || c.ch == '\n' {
            i += 1;
            continue;
        }
        let (x, y, angle, size) = (c.origin[0], c.origin[1], c.angle, c.font_size.max(1.0));
        let to_frame = Affine::translate(-x, -y).then(&Affine::rotate(-angle));
        let mut right = 0.0f64;
        while i < end {
            let c = &text.chars[i];
            if c.ch == '\r' || c.ch == '\n' {
                break;
            }
            let (_, ly) = to_frame.apply(c.origin[0], c.origin[1]);
            if ly.abs() > size * 0.3 {
                break;
            }
            let [l, b, r, t] = c.bounds;
            for (px, py) in [(l, b), (r, b), (l, t), (r, t)] {
                right = right.max(to_frame.apply(px, py).0);
            }
            i += 1;
        }
        let back = Affine::rotate(angle).then(&Affine::translate(x, y));
        let corner = |lx: f64, ly: f64| {
            let (px, py) = back.apply(lx, ly);
            [px, py]
        };
        let (top, bottom) = (size * ASCENT, -size * DESCENT);
        out.push([corner(0.0, top), corner(right, top), corner(right, bottom), corner(0.0, bottom)]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn family_guesses() {
        assert_eq!(guess_family("ABCDEF+TimesNewRomanPSMT"), FontFamily::Serif);
        assert_eq!(guess_family("NotoSans-Regular"), FontFamily::Sans);
        assert_eq!(guess_family("Consolas"), FontFamily::Mono);
        assert!(looks_bold("Arial-BoldMT") && looks_italic("Calibri-Italic") && !looks_bold("Helvetica"));
    }
}
