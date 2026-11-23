// SPDX-License-Identifier: GPL-3.0-or-later
//! Enhance pages: makes faded scans, grey photocopies and photos of
//! documents easier to read. The same steps and numbers as 3.x's
//! enhance.ts, so pages look the same in both.
//!
//! Two ways to use it:
//!   - on screen, applied to each page as it's drawn (the file isn't
//!     touched, and the user's own marks, drawn on top, aren't changed);
//!   - an enhanced copy: every page drawn with the steps applied, saved as
//!     a new PDF.
//!
//! The steps, in order: greyscale, levels (whiten the paper, deepen the
//! ink), brightness and contrast, sharpen, night (light text on dark).

use crate::geometry::view_to_screen;
use crate::pdf::text_layer::{add_text_layer, LayerWord};
use crate::pdfium::{Bitmap, Pdfium, PixelOrder, RenderRequest};
use crate::pictures::{encode, picture_pages, Format, PicturePage};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Enhance {
    /// -50 to 100.
    pub contrast: f64,
    /// -50 to 50.
    pub brightness: f64,
    /// 0 to 100.
    pub sharpness: f64,
    /// Make the paper white and the ink dark, measured for each page.
    pub whiten: bool,
    pub greyscale: bool,
    /// Light text on a dark page, for reading at night. Screen only.
    pub night: bool,
}

impl Enhance {
    /// No change at all.
    pub fn is_neutral(&self) -> bool {
        self.contrast == 0.0 && self.brightness == 0.0 && self.sharpness == 0.0 && !self.whiten && !self.greyscale && !self.night
    }

    /// The weight of each neighbour in the 3×3 sharpening kernel.
    fn sharpen_weight(&self) -> f64 {
        self.sharpness.clamp(0.0, 100.0) / 100.0 * 0.9
    }
}

/// The ready-made settings the panel offers, by id. The apps translate the names.
pub fn presets() -> Vec<(&'static str, Enhance)> {
    let p = |contrast, brightness, sharpness, whiten, greyscale, night| Enhance { contrast, brightness, sharpness, whiten, greyscale, night };
    vec![
        ("auto", p(15.0, 0.0, 35.0, true, false, false)),
        ("scan", p(25.0, 0.0, 55.0, true, true, false)),
        ("faded", p(45.0, -6.0, 40.0, true, false, false)),
        ("ink", p(35.0, -12.0, 30.0, true, true, false)),
        ("night", p(10.0, 0.0, 0.0, true, false, true)),
    ]
}

/// Where a page's ink (black) and paper (white) sit, from 0 to 1. The
/// paper is measured per colour, so yellowed or blue-grey paper comes out
/// neutral white rather than brighter and still tinted.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Levels {
    pub black: [f64; 3],
    pub white: [f64; 3],
    /// The ink's and paper's brightness, used when the page is made grey.
    pub grey_black: f64,
    pub grey_white: f64,
}

pub const FLAT: Levels = Levels { black: [0.0; 3], white: [1.0; 3], grey_black: 0.0, grey_white: 1.0 };

/// How long a page's longest side is when it's measured: small enough to
/// be quick, big enough that thin text keeps its tone.
pub const MEASURE_SIDE: f64 = 800.0;

fn luma(r: f64, g: f64, b: f64) -> f64 {
    r * 0.2126 + g * 0.7152 + b * 0.0722
}

/// Which bytes of a pixel are red, green and blue.
fn channels(order: PixelOrder) -> [usize; 3] {
    match order {
        PixelOrder::Bgra => [2, 1, 0],
        PixelOrder::Rgba => [0, 1, 2],
    }
}

/// Measures a page (4 bytes a pixel): the paper is the most common bright
/// tone, the ink the darkest few pixels. Pages that are already clean are
/// left alone (FLAT).
pub fn measure_levels(pixels: &[u8], order: PixelOrder) -> Levels {
    let [ri, gi, bi] = channels(order);
    let tone = |p: &[u8]| luma(p[ri] as f64, p[gi] as f64, p[bi] as f64);
    let mut hist = [0u32; 256];
    let mut n = 0u64;
    for p in pixels.as_chunks::<4>().0 {
        hist[(tone(p) as usize).min(255)] += 1;
        n += 1;
    }
    if n == 0 {
        return FLAT;
    }
    // paper: the busiest tone in the brighter part of the page
    let (mut paper, mut most) = (255usize, 0u32);
    for (v, &count) in hist.iter().enumerate().skip(110) {
        if count > most {
            most = count;
            paper = v;
        }
    }
    // ink: the darkest 0.2% (ignoring specks)
    let (mut seen, mut ink) = (0u64, 0usize);
    for (v, &count) in hist.iter().enumerate() {
        seen += count as u64;
        if seen as f64 >= n as f64 * 0.002 {
            ink = v;
            break;
        }
    }
    // the colours of both: the average of the pixels with those tones, so a
    // tinted page turns neutral (black on white) instead of just brighter
    let (mut paper_sum, mut ink_sum) = ([0.0f64; 3], [0.0f64; 3]);
    let (mut paper_count, mut ink_count) = (0u64, 0u64);
    for p in pixels.as_chunks::<4>().0 {
        let l = tone(p);
        let rgb = [p[ri] as f64, p[gi] as f64, p[bi] as f64];
        if (l - paper as f64).abs() <= 6.0 {
            for c in 0..3 {
                paper_sum[c] += rgb[c];
            }
            paper_count += 1;
        } else if l <= ink as f64 {
            for c in 0..3 {
                ink_sum[c] += rgb[c];
            }
            ink_count += 1;
        }
    }
    // a little under the paper's tone, so its grain turns white too
    let white_point = |v: f64| ((v - 8.0) / 255.0).max(0.55);
    // faded ink can sit halfway to the paper; pulling it down to black is the point
    let black_point = |v: f64| {
        let b = (v / 255.0).min(0.5);
        if b < 0.05 { 0.0 } else { b }
    };
    let average = |sum: f64, count: u64, otherwise: usize| if count > 0 { sum / count as f64 } else { otherwise as f64 };
    let mut white = paper_sum.map(|v| white_point(average(v, paper_count, paper)));
    let black = ink_sum.map(|v| black_point(average(v, ink_count, ink)));
    let mut grey_white = white_point(paper as f64);
    let grey_black = black_point(ink as f64);
    if white.iter().all(|&w| w > 0.97) {
        white = [1.0; 3];
        grey_white = 1.0;
    }
    if grey_white - grey_black < 0.18 {
        return FLAT;
    }
    Levels { black, white, grey_black, grey_white }
}

/// Levels, brightness and contrast together, as one straight line per
/// colour: out = in × slope + intercept (both 0 to 1).
fn tone_curves(s: &Enhance, levels: &Levels) -> [(f64, f64); 3] {
    let l = if s.whiten { levels } else { &FLAT };
    let k = 1.0 + s.contrast / 100.0;
    let b = s.brightness / 100.0 * 0.5;
    [0, 1, 2].map(|c| {
        let (white, black) = if s.greyscale { (l.grey_white, l.grey_black) } else { (l.white[c], l.black[c]) };
        let a = 1.0 / (white - black).max(0.05);
        let shift = -black * a;
        (a * k, (shift - 0.5) * k + 0.5 + b)
    })
}

fn byte(v: f64) -> u8 {
    v.round_ties_even().clamp(0.0, 255.0) as u8
}

/// Applies the steps to a drawn picture (4 bytes a pixel), in place.
/// `levels` is the whole page's measure (so every tile of it matches).
pub fn apply(pixels: &mut [u8], width: u32, height: u32, order: PixelOrder, s: &Enhance, levels: &Levels) {
    if s.is_neutral() {
        return;
    }
    let ch = channels(order);
    let luts = tone_curves(s, levels).map(|(slope, intercept)| {
        let mut lut = [0u8; 256];
        for (v, out) in lut.iter_mut().enumerate() {
            *out = ((v as f64 / 255.0 * slope + intercept) * 255.0).round().clamp(0.0, 255.0) as u8;
        }
        lut
    });
    for p in pixels.as_chunks_mut::<4>().0 {
        let mut rgb = [p[ch[0]], p[ch[1]], p[ch[2]]];
        if s.greyscale {
            let g = luma(rgb[0] as f64, rgb[1] as f64, rgb[2] as f64).round() as u8;
            rgb = [g; 3];
        }
        for c in 0..3 {
            p[ch[c]] = luts[c][rgb[c] as usize];
        }
    }

    let w = s.sharpen_weight();
    let (width, height) = (width as usize, height as usize);
    if w > 0.0 && width > 0 && height > 0 {
        let src = pixels.to_vec();
        let row = width * 4;
        for y in 0..height {
            // the edges repeat themselves, as 3.x's filter does
            let up = if y > 0 { row } else { 0 };
            let down = if y + 1 < height { row } else { 0 };
            for x in 0..width {
                let i = y * row + x * 4;
                let left = if x > 0 { 4 } else { 0 };
                let right = if x + 1 < width { 4 } else { 0 };
                for &c in &ch {
                    let p = i + c;
                    let around = src[p - up] as f64 + src[p + down] as f64 + src[p - left] as f64 + src[p + right] as f64;
                    pixels[p] = byte(src[p] as f64 * (1.0 + 4.0 * w) - w * around);
                }
            }
        }
    }

    if s.night {
        // turned to a soft dark grey with light grey text, then the colours
        // turned back round so red stays red-ish (a 180° hue turn)
        const HUE_180: [[f64; 3]; 3] = [[-0.574, 1.430, 0.144], [0.426, 0.430, 0.144], [0.426, 1.430, -0.856]];
        for p in pixels.as_chunks_mut::<4>().0 {
            let inverted = [p[ch[0]], p[ch[1]], p[ch[2]]].map(|v| (v as f64 / 255.0 * -0.8 + 0.9).clamp(0.0, 1.0));
            for (c, m) in HUE_180.iter().enumerate() {
                let v = m[0] * inverted[0] + m[1] * inverted[1] + m[2] * inverted[2];
                p[ch[c]] = byte(v.clamp(0.0, 1.0) * 255.0);
            }
        }
    }
}

// --- the enhanced copy -------------------------------------------------------------------------

/// Print-quality pictures without huge files.
const COPY_DPI: f64 = 200.0;
const MAX_SIDE: f64 = 3600.0;
const JPEG_QUALITY: u8 = 85;

/// Every page of a PDF drawn with the steps applied (night left out), as a
/// new PDF with the same page sizes. Pages with text of their own keep it,
/// laid invisibly over the picture, so the copy can still be searched and
/// copied from; scans can be read with OCR afterwards. `progress` is told
/// how many pages are done and returns false to stop (an error).
pub fn enhanced_copy(pdfium: &Pdfium, bytes: &[u8], s: &Enhance, progress: &mut dyn FnMut(usize, usize) -> bool) -> Result<Vec<u8>, String> {
    let settings = Enhance { night: false, ..*s };
    let pdf = pdfium.open(bytes.into(), None).map_err(|e| e.to_string())?;
    let count = pdf.page_count();
    let mut pictures = Vec::with_capacity(count);
    let mut sizes = Vec::with_capacity(count);
    let mut layers: BTreeMap<usize, Vec<LayerWord>> = BTreeMap::new();

    for index in 0..count {
        if !progress(index, count) {
            return Err("Stopped.".into());
        }
        let geometry = pdf.geometry(index)?;
        let sideways = geometry.rotate.rem_euclid(180) != 0;
        let (w, h) = if sideways { (geometry.view.h, geometry.view.w) } else { (geometry.view.w, geometry.view.h) };
        let longest = w.max(h);

        let levels = if settings.whiten {
            let request = RenderRequest { for_printing: true, ..RenderRequest::page(index, (MEASURE_SIDE / longest).min(1.0)) };
            let small = pdf.render(request)?.ok_or("Stopped.")?;
            measure_levels(&small.pixels, PixelOrder::Bgra)
        } else {
            FLAT
        };
        let scale = (COPY_DPI / 72.0).min(MAX_SIDE / longest);
        let mut picture: Bitmap = pdf.render(RenderRequest { for_printing: true, ..RenderRequest::page(index, scale) })?.ok_or("Stopped.")?;
        apply(&mut picture.pixels, picture.width, picture.height, PixelOrder::Bgra, &settings, &levels);
        pictures.push(encode(&picture, Format::Jpeg(JPEG_QUALITY))?);
        sizes.push((w, h));

        // the page's own words, moved to where the picture puts them
        let to_page = view_to_screen(geometry.view, geometry.rotate, 1.0);
        let words: Vec<LayerWord> = crate::runs::runs(&pdf.text(index)?)
            .into_iter()
            .filter(|run| !run.text.trim().is_empty() && run.width > 0.0)
            .map(|run| {
                let (s, c) = run.angle.to_radians().sin_cos();
                let (x0, y0) = to_page.apply(run.x, run.y);
                let (x1, y1) = to_page.apply(run.x + c * run.width, run.y + s * run.width);
                // the picture's page runs y up; the drawn view runs y down
                let (x0, y0, x1, y1) = (x0, h - y0, x1, h - y1);
                LayerWord { text: run.text, x: x0, y: y0, size: run.size, width: (x1 - x0).hypot(y1 - y0), angle: (y1 - y0).atan2(x1 - x0).to_degrees() }
            })
            .collect();
        if !words.is_empty() {
            layers.insert(index, words);
        }
    }
    progress(count, count);

    let pages: Vec<PicturePage> = pictures
        .iter()
        .zip(&sizes)
        .map(|(picture, &(w, h))| PicturePage { picture, size: (w, h), place: (0.0, 0.0, w, h) })
        .collect();
    let copy = picture_pages(&pages)?;
    if layers.is_empty() { Ok(copy) } else { add_text_layer(&copy, &layers) }
}
