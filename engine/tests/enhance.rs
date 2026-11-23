// SPDX-License-Identifier: GPL-3.0-or-later
//! Enhance pages: on screen as pages are drawn, and as an enhanced copy.
//! (The maths was checked byte for byte against 3.x's enhance.ts.)

mod common;

use common::{fixture, pdfium};
use inkleaf_engine::document::Document;
use inkleaf_engine::editor::{DrawOptions, Editor};
use inkleaf_engine::enhance::{enhanced_copy, presets, Enhance};
use inkleaf_engine::pdfium::{Bitmap, PixelOrder};

fn preset(id: &str) -> Enhance {
    presets().into_iter().find(|(name, _)| *name == id).unwrap().1
}

fn open(name: &str) -> (Editor, String) {
    let e = Editor::new(Document::open(fixture(name), name, None).unwrap(), pdfium());
    let page = e.doc.pages()[0].id.clone();
    (e, page)
}

fn draw(e: &mut Editor, page: &str, scale: f64, enhance: bool, tile: Option<(i32, i32, i32, i32)>) -> Bitmap {
    let options = DrawOptions { scale, tile, order: PixelOrder::Rgba, enhance, ..Default::default() };
    e.draw(page, &options).unwrap().unwrap()
}

/// Average red, green and blue of the pixels brighter than the page's middle tone (the paper).
fn paper(b: &Bitmap) -> [f64; 3] {
    let bright: Vec<&[u8; 4]> = b.pixels.as_chunks::<4>().0.iter().filter(|p| p[0] as u32 + p[1] as u32 + p[2] as u32 > 450).collect();
    let n = bright.len().max(1) as f64;
    [0, 1, 2].map(|c| bright.iter().map(|p| p[c] as f64).sum::<f64>() / n)
}

/// The darkest pixel's brightness (the ink).
fn darkest(b: &Bitmap) -> u32 {
    b.pixels.as_chunks::<4>().0.iter().map(|p| p[0] as u32 + p[1] as u32 + p[2] as u32).min().unwrap()
}

#[test]
fn the_presets_are_3x_s() {
    let ids: Vec<&str> = presets().iter().map(|(id, _)| *id).collect();
    assert_eq!(ids, ["auto", "scan", "faded", "ink", "night"]);
    let faded = preset("faded");
    assert_eq!((faded.contrast, faded.brightness, faded.sharpness, faded.whiten, faded.greyscale), (45.0, -6.0, 40.0, true, false));
    // and settings read the same JSON 3.x saved
    let saved: Enhance = serde_json::from_str(r#"{"contrast":25,"brightness":0,"sharpness":55,"whiten":true,"greyscale":true,"night":false}"#).unwrap();
    assert_eq!(saved, preset("scan"));
    assert!(serde_json::from_str::<Enhance>("{}").unwrap().is_neutral());
}

#[test]
fn a_faded_copy_gets_white_paper_and_dark_ink() {
    let (mut e, page) = open("faded.pdf");
    let before = draw(&mut e, &page, 0.5, false, None);
    e.enhance = preset("faded");
    let after = draw(&mut e, &page, 0.5, true, None);
    let (old, new) = (paper(&before), paper(&after));
    assert!(old[2] < 190.0, "the paper starts yellowed: {old:?}");
    assert!(new.iter().all(|&c| c > 248.0), "and ends up white: {new:?}");
    assert!(darkest(&after) + 60 < darkest(&before), "the ink is darker: {} → {}", darkest(&before), darkest(&after));
    // without the flag the page draws as it is: thumbnails, say
    assert!(draw(&mut e, &page, 0.5, false, None).pixels == before.pixels);
}

#[test]
fn a_clean_page_keeps_its_white_paper() {
    let (mut e, page) = open("sample.pdf");
    let before = draw(&mut e, &page, 0.5, false, None);
    e.enhance = preset("auto");
    let after = draw(&mut e, &page, 0.5, true, None);
    assert!(paper(&after).iter().all(|&c| c > 250.0), "{:?}", paper(&after));
    assert!(darkest(&after) <= darkest(&before));
}

#[test]
fn tiles_match_the_whole_page() {
    let (mut e, page) = open("faded.pdf");
    e.enhance = preset("scan");
    let whole = draw(&mut e, &page, 1.0, true, None);
    let (x, y, w, h) = (90, 110, 160, 90);
    let tile = draw(&mut e, &page, 1.0, true, Some((x, y, w, h)));
    assert_eq!((tile.width, tile.height), (w as u32, h as u32));
    let mut off = 0;
    for row in 0..h as usize {
        for col in 0..w as usize {
            let a = &tile.pixels[(row * w as usize + col) * 4..][..3];
            let b = &whole.pixels[((y as usize + row) * whole.width as usize + x as usize + col) * 4..][..3];
            off += a.iter().zip(b).filter(|(p, q)| p.abs_diff(**q) > 2).count();
        }
    }
    // the same paper-and-ink measure for both, and sharpening sees past the tile's edge
    assert!(off < (w * h) as usize / 500, "{off} bytes differ");
}

#[test]
fn night_reading_is_dark() {
    let (mut e, page) = open("sample.pdf");
    e.enhance = preset("night");
    let night = draw(&mut e, &page, 0.25, true, None);
    let average = night.pixels.as_chunks::<4>().0.iter().map(|p| p[0] as f64 + p[1] as f64 + p[2] as f64).sum::<f64>() / (night.pixels.len() / 4) as f64 / 3.0;
    assert!((20.0..60.0).contains(&average), "a soft dark grey page: {average}");
    // 3.x's night: white paper comes out at 0.9 - 0.8 = 0.1 grey
    assert!(night.pixels[..3].iter().all(|&v| (24..=28).contains(&v)), "{:?}", &night.pixels[..4]);
}

#[test]
fn the_enhanced_copy_keeps_pages_and_words() {
    let p = pdfium();
    let original = fixture("sample.pdf");
    let mut steps = Vec::new();
    let copy = enhanced_copy(&p, &original, &preset("auto"), &mut |done, total| {
        steps.push((done, total));
        true
    })
    .unwrap();
    assert_eq!(steps.first(), Some(&(0, 3)));
    assert_eq!(steps.last(), Some(&(3, 3)));

    let (before, after) = (p.open(original.into(), None).unwrap(), p.open(copy.into(), None).unwrap());
    assert_eq!(after.page_count(), before.page_count());
    for i in 0..before.page_count() {
        let (a, b) = (before.geometry(i).unwrap(), after.geometry(i).unwrap());
        let shown = if a.rotate.rem_euclid(180) != 0 { (a.view.h, a.view.w) } else { (a.view.w, a.view.h) };
        assert!((b.view.w - shown.0).abs() < 0.01 && (b.view.h - shown.1).abs() < 0.01, "page {i} keeps its size");
        assert_eq!(b.rotate, 0, "and is upright");
    }
    // the words are still there to find, where they were
    let (old_text, new_text) = (before.text(0).unwrap(), after.text(0).unwrap());
    assert_eq!(new_text.text(), old_text.text(), "the same words, in the same order");
    // where "Aurora" starts on the page
    let at = |t: &inkleaf_engine::pdfium::PageText| {
        let chars: Vec<char> = t.chars.iter().map(|c| c.ch).collect();
        let word: Vec<char> = "Aurora".chars().collect();
        let i = chars.windows(word.len()).position(|w| w == word.as_slice()).expect("Aurora is on the page");
        t.chars[i].origin
    };
    let (o, n) = (at(&old_text), at(&new_text));
    assert!((o[0] - n[0]).abs() < 3.0 && (o[1] - n[1]).abs() < 3.0, "{o:?} vs {n:?}");

    // stopping part-way is an error, not half a file
    assert!(enhanced_copy(&p, &fixture("sample.pdf"), &preset("auto"), &mut |done, _| done < 1).is_err());
}

#[test]
fn a_turned_page_stays_turned_with_its_words() {
    let p = pdfium();
    let copy = enhanced_copy(&p, &fixture("vertical.pdf"), &preset("scan"), &mut |_, _| true).unwrap();
    let (before, after) = (p.open(fixture("vertical.pdf").into(), None).unwrap(), p.open(copy.into(), None).unwrap());
    for i in 0..before.page_count() {
        let words: String = before.text(i).unwrap().text().split_whitespace().take(3).collect::<Vec<_>>().join(" ");
        if !words.is_empty() {
            assert!(after.text(i).unwrap().text().split_whitespace().collect::<Vec<_>>().join(" ").contains(&words), "page {i}: {words}");
        }
    }
}
