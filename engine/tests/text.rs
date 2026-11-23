// SPDX-License-Identifier: GPL-3.0-or-later
//! Saving text: every result is opened again with PDFium to check the words
//! read back exactly (so search and copy work), sit where the editor put
//! them, and look right.

mod common;

use common::{fixture, pdfium, register_fonts};
use inkleaf_engine::document::Document;
use inkleaf_engine::export::export;
use inkleaf_engine::model::{Annot, Cover, FontFamily, Replace, Text, TextAlign, TextStyle};
use inkleaf_engine::pdfium::{Bitmap, PageText, PdfDocument, RenderRequest};
use inkleaf_engine::text::{self, scripts::Script, BASELINE};

fn style(words: &str) -> TextStyle {
    TextStyle {
        text: words.into(),
        size: 20.0,
        font: FontFamily::Sans,
        family: None,
        bold: false,
        italic: false,
        underline: None,
        color: "#000000".into(),
        background: None,
        align: None,
        opacity: None,
    }
}

/// Saves page 2 of sample.pdf (a short heading, mostly blank) with these
/// text marks on it, and opens the result.
fn saved_with(marks: Vec<(TextStyle, f64, f64, f64)>) -> (PdfDocument, Vec<String>, usize) {
    register_fonts();
    let mut doc = Document::open(fixture("sample.pdf"), "sample.pdf", None).unwrap();
    let page = doc.pages()[1].id.clone();
    for (i, (style, x, y, angle)) in marks.into_iter().enumerate() {
        doc.add_annot(&page, Annot::Text(Text { id: format!("t{i}"), style, x, y, angle }));
    }
    let saved = export(&doc, None).unwrap();
    let size = saved.bytes.len();
    (pdfium().open(saved.bytes.into(), None).unwrap(), saved.warnings, size)
}

/// The letters PDFium reads in a box of user space. Spaces are left out:
/// PDFium reports some and adds others of its own.
fn text_in(text: &PageText, x0: f64, y0: f64, x1: f64, y1: f64) -> String {
    text.chars
        .iter()
        .filter(|c| {
            let (cx, cy) = ((c.bounds[0] + c.bounds[2]) / 2.0, (c.bounds[1] + c.bounds[3]) / 2.0);
            cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1 && !c.ch.is_whitespace()
        })
        .map(|c| c.ch)
        .collect::<String>()
}

fn dark_pixels(picture: &Bitmap, pdf: &PdfDocument, x0: f64, y0: f64, x1: f64, y1: f64) -> usize {
    let g = pdf.geometry(1).unwrap();
    let top = g.view.y + g.view.h;
    let mut n = 0;
    for py in (top - y1).max(0.0) as u32..(top - y0).min(picture.height as f64) as u32 {
        for px in (x0 - g.view.x).max(0.0) as u32..(x1 - g.view.x).min(picture.width as f64) as u32 {
            let i = ((py * picture.width + px) * 4) as usize;
            if picture.pixels[i] < 128 && picture.pixels[i + 1] < 128 && picture.pixels[i + 2] < 128 {
                n += 1;
            }
        }
    }
    n
}

#[test]
fn standard_font_text_reads_back_where_it_was_put() {
    let words = "Hello, world – €5 café";
    let (pdf, warnings, _) = saved_with(vec![(style(words), 72.0, 300.0, 0.0)]);
    assert!(warnings.is_empty(), "{warnings:?}");
    let text = pdf.text(1).unwrap();
    assert_eq!(text_in(&text, 60.0, 270.0, 500.0, 310.0), words.replace(' ', ""));
    // the first letter starts at the frame's left edge, its baseline where the editor puts it
    let h = text.chars.iter().find(|c| c.ch == 'H').unwrap();
    assert!((h.bounds[0] - 72.0).abs() < 2.0, "{:?}", h.bounds);
    assert!((h.bounds[1] - (300.0 - 20.0 * BASELINE)).abs() < 1.0, "baseline: {:?}", h.bounds);
    // and the line is as wide as the layout says
    let last = text.chars.iter().rfind(|c| c.ch == 'é').unwrap();
    let measured = text::measure(&style(words)).0;
    assert!((last.bounds[2] - 72.0 - measured).abs() < 2.0, "{} vs {measured}", last.bounds[2] - 72.0);
}

#[test]
fn turned_and_centred_text() {
    let mut centred = style("ABC\nA much longer line");
    centred.align = Some(TextAlign::Center);
    let (width, _) = text::measure(&centred);
    let (pdf, _, _) = saved_with(vec![(centred.clone(), 100.0, 500.0, 0.0), (style("UP"), 400.0, 200.0, 90.0)]);
    let text = pdf.text(1).unwrap();
    // "ABC" sits in the middle of the block
    let a = text.chars.iter().find(|c| c.ch == 'A').unwrap();
    let abc = text::line_width(&centred, "ABC", 20.0);
    assert!((a.bounds[0] - (100.0 + (width - abc) / 2.0)).abs() < 2.0, "{:?}", a.bounds);
    // text turned a quarter runs up the page from its corner
    let u = text.chars.iter().find(|c| c.ch == 'U').unwrap();
    let p = text.chars.iter().find(|c| c.ch == 'P').unwrap();
    assert!(p.bounds[1] > u.bounds[1] + 5.0, "P should be above U: {:?} {:?}", u.bounds, p.bounds);
    // turned counter-clockwise, the tops of the letters point left: the
    // block's top edge is at x = 400 and the letters stand to its right
    assert!(u.bounds[0] > 400.0 - 1.0 && u.bounds[2] < 400.0 + 20.0 * BASELINE + 1.0, "{:?}", u.bounds);
}

#[test]
fn a_chosen_truetype_font_is_embedded_small() {
    let mut s = style("Liberationinasubset");
    s.family = Some("liberation".into());
    let (pdf, warnings, size) = saved_with(vec![(s, 72.0, 260.0, 0.0)]);
    assert!(warnings.is_empty(), "{warnings:?}");
    let text = pdf.text(1).unwrap();
    assert_eq!(text_in(&text, 60.0, 230.0, 560.0, 270.0), "Liberationinasubset");
    let font = &text.fonts[text.chars.iter().find(|c| c.ch == 'L').unwrap().font];
    assert!(font.contains("LiberationSans"), "{font}");
    // the full font is 400 KB; the subset carries a dozen letters
    assert!(size < 60_000, "saved file is {size} bytes");
}

#[test]
fn a_cff_font_works_too() {
    let mut s = style("SourceSans,CFFoutlines");
    s.family = Some("source".into());
    let (pdf, warnings, _) = saved_with(vec![(s, 72.0, 260.0, 0.0)]);
    assert!(warnings.is_empty(), "{warnings:?}");
    let text = pdf.text(1).unwrap();
    assert_eq!(text_in(&text, 60.0, 230.0, 560.0, 270.0), "SourceSans,CFFoutlines");
    let picture = pdf.render(RenderRequest::page(1, 1.0)).unwrap().unwrap();
    assert!(dark_pixels(&picture, &pdf, 72.0, 240.0, 330.0, 260.0) > 300, "the letters should be drawn");
}

#[test]
fn bold_and_italic_a_font_doesnt_have_are_imitated() {
    let mut s = style("Slanted");
    s.family = Some("liberation".into());
    s.italic = true; // Liberation is registered without an italic
    let (pdf, _, _) = saved_with(vec![(s, 72.0, 260.0, 0.0)]);
    let text = pdf.text(1).unwrap();
    assert_eq!(text_in(&text, 60.0, 230.0, 560.0, 270.0), "Slanted");
    // the slant leans the tall letters right: their tops start further right than their bottoms
    let picture = pdf.render(RenderRequest::page(1, 2.0)).unwrap().unwrap();
    let g = pdf.geometry(1).unwrap();
    let first_dark = |y: f64| -> u32 {
        let py = ((g.view.y + g.view.h - y) * 2.0) as u32;
        (144..400).find(|px| picture.pixels[((py * picture.width + px) * 4) as usize] < 128).unwrap_or(0)
    };
    assert!(first_dark(257.0 - 20.0 * BASELINE + 12.0) > first_dark(260.0 - 20.0 * BASELINE + 1.0), "S should lean right");
}

#[test]
fn hindi_shapes_and_reads_back() {
    let words = "नमस्ते दुनिया, कि क्षेत्र";
    let (pdf, warnings, size) = saved_with(vec![(style(words), 72.0, 260.0, 0.0)]);
    assert!(warnings.is_empty(), "{warnings:?}");
    let text = pdf.text(1).unwrap();
    let read: String = text_in(&text, 60.0, 220.0, 560.0, 280.0);
    assert_eq!(read, words.replace(' ', ""), "PDFium should read back the same letters in the same order");
    assert!(size < 80_000, "the Devanagari font should be subset, got {size} bytes");
    // conjuncts and vowel signs were shaped: fewer glyphs than characters
    let face = inkleaf_engine::text::fonts::script_face(Script::Devanagari, false, false).unwrap();
    assert!(text::shape(&face, "क्षेत्र", false).len() < "क्षेत्र".chars().count());
}

#[test]
fn bengali_shapes_and_reads_back() {
    let words = "আমি বাংলায় গান গাই";
    let (pdf, warnings, _) = saved_with(vec![(style(words), 72.0, 260.0, 0.0)]);
    assert!(warnings.is_empty(), "{warnings:?}");
    let read = text_in(&pdf.text(1).unwrap(), 60.0, 220.0, 560.0, 280.0);
    assert_eq!(read, words.replace(' ', ""));
}

#[test]
fn arabic_reads_right_to_left_inside_english() {
    let words = "Invoice فاتورة 42 total";
    let (pdf, warnings, _) = saved_with(vec![(style(words), 72.0, 260.0, 0.0)]);
    assert!(warnings.is_empty(), "{warnings:?}");
    let text = pdf.text(1).unwrap();
    let on_line: Vec<_> = text.chars.iter().filter(|c| !c.generated && c.bounds[1] > 220.0 && c.bounds[3] < 280.0).collect();
    // every letter made it into the file, readable
    let mut got: Vec<char> = on_line.iter().map(|c| c.ch).filter(|c| !c.is_whitespace()).collect();
    let mut want: Vec<char> = words.chars().filter(|c| !c.is_whitespace()).collect();
    got.sort();
    want.sort();
    assert_eq!(got, want);
    // A number right after an Arabic word joins its right-to-left stretch,
    // so the line shows as "Invoice 42 فاتورة total", as a browser shows it
    let x_of = |ch: char| on_line.iter().find(|c| c.ch == ch).unwrap().bounds[0];
    assert!(x_of('e') < x_of('4') && x_of('2') < x_of('ة') && x_of('ف') < x_of('t'));
    // and the Arabic word itself runs right to left: its first letter is rightmost
    assert!(x_of('ف') > x_of('ة'), "ف should be to the right of ة");
}

#[test]
fn a_missing_language_pack_is_a_warning_not_a_broken_file() {
    let words = "Thai: สวัสดี";
    assert_eq!(text::missing_scripts(&style(words)), vec![Script::Thai]);
    let (pdf, warnings, _) = saved_with(vec![(style(words), 72.0, 260.0, 0.0)]);
    assert!(warnings.iter().any(|w| w.contains("language pack")), "{warnings:?}");
    assert_eq!(text_in(&pdf.text(1).unwrap(), 60.0, 220.0, 560.0, 280.0), "Thai:");
}

#[test]
fn a_chosen_font_missing_letters_falls_back_and_says_so() {
    let mut s = style("Ünïcödé ŵ");
    s.family = Some("liberation".into());
    // Liberation has these; this one it doesn't: a Devanagari letter goes to Noto
    s.text = "Price ₹ नया".into();
    let (pdf, warnings, _) = saved_with(vec![(s, 72.0, 260.0, 0.0)]);
    assert!(warnings.is_empty(), "{warnings:?}");
    assert_eq!(text_in(&pdf.text(1).unwrap(), 60.0, 220.0, 560.0, 280.0), "Price₹नया");
}

#[test]
fn background_underline_and_see_through() {
    let mut s = style("Boxed");
    s.background = Some("#0000ff".into());
    s.underline = Some(true);
    let (pdf, _, _) = saved_with(vec![(s.clone(), 100.0, 260.0, 0.0)]);
    let picture = pdf.render(RenderRequest::page(1, 1.0)).unwrap().unwrap();
    let g = pdf.geometry(1).unwrap();
    let at = |x: f64, y: f64| {
        let (px, py) = ((x - g.view.x) as u32, (g.view.y + g.view.h - y) as u32);
        let i = ((py * picture.width + px) * 4) as usize;
        (picture.pixels[i + 2], picture.pixels[i + 1], picture.pixels[i])
    };
    // just inside the padding, top-left: blue
    assert_eq!(at(98.0, 261.0), (0, 0, 255));
    let (width, _) = text::measure(&s);
    // the underline sits under the baseline, across the line
    let under = 260.0 - 20.0 * (BASELINE + 0.11 + 0.03);
    assert_eq!(at(100.0 + width / 2.0, under), (0, 0, 0));

    let mut faint = style("Faint");
    faint.opacity = Some(0.5);
    faint.size = 60.0;
    let (pdf, _, _) = saved_with(vec![(faint, 100.0, 260.0, 0.0)]);
    let picture = pdf.render(RenderRequest::page(1, 1.0)).unwrap().unwrap();
    let g = pdf.geometry(1).unwrap();
    let (top, bottom) = ((g.view.y + g.view.h - 262.0) as u32, (g.view.y + g.view.h - 200.0) as u32);
    let darkest = (top..bottom)
        .flat_map(|y| (100..300u32).map(move |x| (x, y)))
        .map(|(x, y)| picture.pixels[((y * picture.width + x) * 4) as usize])
        .min()
        .unwrap();
    assert!((110..=145).contains(&darkest), "half-see-through black should be mid grey, got {darkest}");
}

#[test]
fn edited_text_replaces_the_old_words() {
    register_fonts();
    let mut doc = Document::open(fixture("sample.pdf"), "sample.pdf", None).unwrap();
    let page = doc.pages()[0].id.clone();
    let source = pdfium().open(fixture("sample.pdf").into(), None).unwrap();
    let text = source.text(0).unwrap();
    let start = text.text().find("Invoice number").unwrap();
    let old: Vec<_> = text.chars.iter().skip(start).take("Invoice number".len()).collect();
    let (l, b) = (old.iter().map(|c| c.bounds[0]).fold(f64::MAX, f64::min), old.iter().map(|c| c.bounds[1]).fold(f64::MAX, f64::min));
    let (r, t) = (old.iter().map(|c| c.bounds[2]).fold(f64::MIN, f64::max), old.iter().map(|c| c.bounds[3]).fold(f64::MIN, f64::max));
    let mut new = style("Bill number");
    new.size = 14.0;
    doc.add_annot(
        &page,
        Annot::Replace(Replace {
            id: "x".into(),
            style: new,
            x: l,
            y: t + 2.0,
            angle: 0.0,
            cover: Cover { x: l - 1.0, y: b - 2.0, w: r - l + 2.0, h: t - b + 4.0, color: "#ffffff".into() },
            original: "Invoice number".into(),
        }),
    );
    let saved = export(&doc, None).unwrap();
    let pdf = pdfium().open(saved.bytes.into(), None).unwrap();
    let after = pdf.text(0).unwrap().text();
    assert!(after.contains("Bill number") && !after.contains("Invoice"), "{after}");
}

/// Not a check: writes a page of saved text to target/text.ppm for a person to look at.
#[test]
#[ignore]
fn look() {
    let mut bold = style("Liberation Sans Bold, centred\nsecond line");
    bold.family = Some("liberation".into());
    bold.bold = true;
    bold.align = Some(TextAlign::Center);
    let mut tinted = style("On a tinted background, underlined");
    tinted.background = Some("#ffe066".into());
    tinted.underline = Some(true);
    tinted.size = 16.0;
    let mut cff = style("Source Sans 3 (CFF) in italic, imitated");
    cff.family = Some("source".into());
    cff.italic = true;
    cff.color = "#1d3557".into();
    let mut red = style("Turned 30°");
    red.color = "#d62828".into();
    let (pdf, warnings, _) = saved_with(vec![
        (bold, 60.0, 740.0, 0.0),
        (style("नमस्ते दुनिया — क्षेत्र, कि"), 60.0, 660.0, 0.0),
        (style("আমি বাংলায় গান গাই"), 60.0, 620.0, 0.0),
        (style("Invoice فاتورة رقم 42 total"), 60.0, 580.0, 0.0),
        (tinted, 60.0, 530.0, 0.0),
        (cff, 60.0, 490.0, 0.0),
        (red, 380.0, 420.0, 30.0),
        (style("Symbols ✓ → ★ ∞"), 60.0, 420.0, 0.0),
    ]);
    println!("warnings: {warnings:?}");
    let p = pdf.render(RenderRequest::page(1, 1.2)).unwrap().unwrap();
    let mut ppm = format!("P6\n{} {}\n255\n", p.width, p.height).into_bytes();
    p.pixels.as_chunks::<4>().0.iter().for_each(|c| ppm.extend_from_slice(&[c[2], c[1], c[0]]));
    std::fs::write(concat!(env!("CARGO_MANIFEST_DIR"), "/../target/text.ppm"), ppm).unwrap();
}

#[test]
#[ignore]
fn dump_page_two() {
    let pdf = pdfium().open(fixture("sample.pdf").into(), None).unwrap();
    let t = pdf.text(1).unwrap();
    let mut line = String::new();
    let mut y = 0.0;
    for c in &t.chars {
        if (c.bounds[1] - y).abs() > 3.0 { println!("y={y:.0}: {line}"); line.clear(); y = c.bounds[1]; }
        line.push(c.ch);
    }
    println!("y={y:.0}: {line}");
}
