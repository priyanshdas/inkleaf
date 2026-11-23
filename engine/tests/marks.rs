// SPDX-License-Identifier: GPL-3.0-or-later
//! Saving stamps, pictures, watermarks, page numbers, headers and footers.
//! Each saved file is opened again with PDFium and looked at.

mod common;

use common::{fixture, pdfium};
use inkleaf_engine::document::Document;
use inkleaf_engine::export::export;
use inkleaf_engine::model::{Annot, Band, Decor, Edge, Image, NumberStyle, PageNumbers, Stamp, TextAlign, Watermark};
use inkleaf_engine::pdfium::{Bitmap, PdfDocument, RenderRequest};

fn sample() -> Document {
    Document::open(fixture("sample.pdf"), "Report.pdf", None).unwrap()
}

fn reopen(doc: &Document) -> (PdfDocument, Vec<String>) {
    let saved = export(doc, None).unwrap();
    (pdfium().open(saved.bytes.into(), None).unwrap(), saved.warnings)
}

/// The colour at a point in user space on a page drawn upright at 1:1.
fn colour_at(pdf: &PdfDocument, picture: &Bitmap, page: usize, x: f64, y: f64) -> (u8, u8, u8) {
    let g = pdf.geometry(page).unwrap();
    let (px, py) = ((x - g.view.x) as u32, (g.view.y + g.view.h - y) as u32);
    let i = ((py * picture.width + px) * 4) as usize;
    (picture.pixels[i + 2], picture.pixels[i + 1], picture.pixels[i])
}

fn upright(pdf: &PdfDocument, page: usize) -> Bitmap {
    pdf.render(RenderRequest { rotation: Some(0), ..RenderRequest::page(page, 1.0) }).unwrap().unwrap()
}

/// Where a line of text sits: (left, bottom, right, top) around its letters.
fn find(pdf: &PdfDocument, page: usize, words: &str) -> Option<[f64; 4]> {
    let text = pdf.text(page).unwrap();
    let start = text.text().find(words)?;
    let start = text.text()[..start].chars().count();
    let chars = &text.chars[start..start + words.chars().count()];
    Some([
        chars.iter().map(|c| c.bounds[0]).fold(f64::MAX, f64::min),
        chars.iter().map(|c| c.bounds[1]).fold(f64::MAX, f64::min),
        chars.iter().map(|c| c.bounds[2]).fold(f64::MIN, f64::max),
        chars.iter().map(|c| c.bounds[3]).fold(f64::MIN, f64::max),
    ])
}

#[test]
fn header_footer_numbers_and_watermark() {
    let mut doc = sample();
    doc.date_text = Some("23 Nov 2026".into());
    doc.set_decor(Decor {
        header: Some(Band { left: "{file}".into(), center: String::new(), right: "{date}".into(), size: 9.0 }),
        footer: Some(Band { left: "Confidential".into(), center: String::new(), right: String::new(), size: 9.0 }),
        numbers: Some(PageNumbers { style: NumberStyle::PageOfTotal, vertical: Edge::Bottom, align: TextAlign::Right, size: 10.0, start: 1, skip_first: true }),
        watermark: Some(Watermark { text: "DRAFT".into(), size: 90.0, color: "#ff0000".into(), opacity: 0.25, diagonal: true }),
    });
    let (pdf, warnings) = reopen(&doc);
    assert!(warnings.is_empty(), "{warnings:?}");
    let g = pdf.geometry(1).unwrap();
    let (top, right) = (g.view.y + g.view.h, g.view.x + g.view.w);

    // the header's left side names the file, without ".pdf", near the top-left corner
    let file = find(&pdf, 1, "Report").expect("header on page 2");
    assert!(file[0] < 40.0 && file[3] > top - 40.0, "{file:?}");
    let date = find(&pdf, 1, "23 Nov 2026").expect("date in the header");
    assert!(date[2] > right - 40.0, "right-aligned: {date:?}");
    // the cover isn't numbered, so page 2 is "Page 1 of 2", bottom right, above the footer line
    assert!(find(&pdf, 0, "Page").is_none(), "the cover shouldn't be numbered");
    let number = find(&pdf, 1, "Page 1 of 2").expect("page number");
    let footer = find(&pdf, 1, "Confidential").unwrap();
    assert!(number[2] > right - 40.0 && number[1] > footer[3], "{number:?} {footer:?}");
    // a faint red watermark across the middle
    assert!(find(&pdf, 1, "DRAFT").is_some());
    let picture = upright(&pdf, 2);
    let reddish = picture.pixels.as_chunks::<4>().0.iter().filter(|p| p[2] > 230 && p[1] < 215 && p[1] > 150 && p[0] < 215).count();
    assert!(reddish > 2000, "the watermark should show faintly, found {reddish} pixels");
}

#[test]
fn page_numbers_on_a_turned_page_read_the_right_way_up() {
    let mut doc = sample();
    let first = doc.pages()[0].id.clone();
    doc.rotate_pages(&[&first], 90);
    doc.set_decor(Decor {
        numbers: Some(PageNumbers { style: NumberStyle::Plain, vertical: Edge::Bottom, align: TextAlign::Center, size: 30.0, start: 7, skip_first: false }),
        ..Decor::default()
    });
    let (pdf, _) = reopen(&doc);
    // shown turned, the page is wider than tall; "7" sits centred at the bottom as you see it
    let picture = pdf.render(RenderRequest::page(0, 1.0)).unwrap().unwrap();
    assert!(picture.width > picture.height);
    let dark_rows: Vec<u32> = (0..picture.height)
        .filter(|y| (picture.width / 2 - 20..picture.width / 2 + 20).any(|x| picture.pixels[((y * picture.width + x) * 4) as usize] < 100))
        .collect();
    assert!(dark_rows.iter().any(|y| *y > picture.height - 70), "the number should be near the bottom as shown");
    // and it reads upright: the text's angle matches the page's turn
    let text = pdf.text(0).unwrap();
    let seven = text.chars.iter().find(|c| c.ch == '7' && c.font_size > 20.0).expect("the number");
    assert!((seven.angle - 90.0).abs() < 1.0 || (seven.angle - 270.0).abs() < 1.0, "angle {}", seven.angle);
}

#[test]
fn stamps() {
    let mut doc = sample();
    let page = doc.pages()[1].id.clone();
    let paid = Stamp { id: "s".into(), x: 300.0, y: 200.0, w: 160.0, h: 60.0, label: "PAID".into(), color: "#008000".into(), date: Some("23 Nov 2026".into()), angle: 0.0 };
    doc.add_annot(&page, Annot::Stamp(paid));
    let (pdf, warnings) = reopen(&doc);
    assert!(warnings.is_empty());
    let label = find(&pdf, 1, "PAID").unwrap();
    let date = find(&pdf, 1, "23 Nov 2026").unwrap();
    // label above the date, both centred on the stamp
    assert!(label[1] > date[3], "{label:?} {date:?}");
    assert!(((label[0] + label[2]) / 2.0 - 380.0).abs() < 3.0 && ((date[0] + date[2]) / 2.0 - 380.0).abs() < 3.0);
    // a green border, and the inside only faintly tinted
    let picture = upright(&pdf, 1);
    let (r, g, b) = colour_at(&pdf, &picture, 1, 380.0, 200.0 + 1.5);
    assert!(r < 60 && g > 100 && b < 60, "border: {:?}", (r, g, b));
    let (r, g, b) = colour_at(&pdf, &picture, 1, 305.0, 230.0);
    assert!(r > 220 && g > 230 && b > 220 && g > r, "faint fill: {:?}", (r, g, b));
}

/// A 40×40 PNG: blue, with a see-through square in the middle.
fn png_with_hole() -> Vec<u8> {
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, 40, 40);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().unwrap();
        let pixels: Vec<u8> = (0..40 * 40)
            .flat_map(|i| {
                let (x, y) = (i % 40, i / 40);
                let hole = (15..25).contains(&x) && (15..25).contains(&y);
                [0, 0, 255, if hole { 0 } else { 255 }]
            })
            .collect();
        writer.write_image_data(&pixels).unwrap();
    }
    bytes
}

/// A 60×30 JPEG: red on the left half, green on the right.
fn two_tone_jpeg() -> Vec<u8> {
    let pixels: Vec<u8> = (0..60 * 30).flat_map(|i| if i % 60 < 30 { [230u8, 20, 20] } else { [20, 200, 20] }).collect();
    let mut bytes = Vec::new();
    jpeg_encoder::Encoder::new(&mut bytes, 95).encode(&pixels, 60, 30, jpeg_encoder::ColorType::Rgb).unwrap();
    bytes
}

#[test]
fn pictures_keep_their_see_through_parts_and_turn() {
    let mut doc = sample();
    let page = doc.pages()[1].id.clone();
    let png = doc.add_asset(png_with_hole()).unwrap();
    let jpeg = doc.add_asset(two_tone_jpeg()).unwrap();
    doc.add_annot(&page, Annot::Image(Image { id: "p".into(), x: 100.0, y: 100.0, w: 120.0, h: 120.0, angle: 0.0, asset: png.clone() }));
    // the same PNG again: it goes into the file once
    doc.add_annot(&page, Annot::Image(Image { id: "p2".into(), x: 100.0, y: 400.0, w: 40.0, h: 40.0, angle: 0.0, asset: png }));
    // the JPEG turned a quarter: its box is 60 wide, 120 tall
    doc.add_annot(&page, Annot::Image(Image { id: "j".into(), x: 300.0, y: 100.0, w: 60.0, h: 120.0, angle: 90.0, asset: jpeg }));
    let saved = export(&doc, None).unwrap();
    let images = lopdf::Document::load_mem(&saved.bytes)
        .unwrap()
        .objects
        .values()
        .filter(|o| o.as_stream().is_ok_and(|s| s.dict.get(b"Subtype").and_then(|t| t.as_name()).is_ok_and(|n| n == b"Image")))
        .count();
    assert_eq!(images, 3, "the PNG, its transparency mask, and the JPEG");

    let pdf = pdfium().open(saved.bytes.into(), None).unwrap();
    let picture = upright(&pdf, 1);
    let at = |x: f64, y: f64| colour_at(&pdf, &picture, 1, x, y);
    assert_eq!(at(110.0, 110.0), (0, 0, 255), "blue PNG");
    assert_eq!(at(160.0, 160.0), (255, 255, 255), "the page shows through the hole");
    // turned a quarter counter-clockwise, the JPEG's left (red) half is now at the bottom
    let (r, g, _) = at(330.0, 120.0);
    assert!(r > 200 && g < 60, "red at the bottom: {:?}", at(330.0, 120.0));
    let (r, g, _) = at(330.0, 200.0);
    assert!(g > 170 && r < 60, "green at the top: {:?}", at(330.0, 200.0));
}

/// Not a check: writes page 2 with every kind of mark here to target/marks.ppm.
#[test]
#[ignore]
fn look() {
    let mut doc = sample();
    let page = doc.pages()[1].id.clone();
    doc.date_text = Some("23 Nov 2026".into());
    doc.set_decor(Decor {
        header: Some(Band { left: "{file}".into(), center: "Quarterly report".into(), right: "{date}".into(), size: 9.0 }),
        footer: None,
        numbers: Some(PageNumbers { style: NumberStyle::PageOfTotal, vertical: Edge::Bottom, align: TextAlign::Center, size: 10.0, start: 1, skip_first: false }),
        watermark: Some(Watermark { text: "DRAFT".into(), size: 110.0, color: "#d62828".into(), opacity: 0.15, diagonal: true }),
    });
    let png = doc.add_asset(png_with_hole()).unwrap();
    let jpeg = doc.add_asset(two_tone_jpeg()).unwrap();
    doc.add_annot(&page, Annot::Stamp(Stamp { id: "s".into(), x: 330.0, y: 560.0, w: 180.0, h: 64.0, label: "APPROVED".into(), color: "#2a9d8f".into(), date: Some("23 Nov 2026".into()), angle: 0.0 }));
    doc.add_annot(&page, Annot::Stamp(Stamp { id: "t".into(), x: 80.0, y: 520.0, w: 140.0, h: 50.0, label: "PAID".into(), color: "#d62828".into(), date: None, angle: 15.0 }));
    doc.add_annot(&page, Annot::Image(Image { id: "p".into(), x: 90.0, y: 250.0, w: 120.0, h: 120.0, angle: 0.0, asset: png }));
    doc.add_annot(&page, Annot::Image(Image { id: "j".into(), x: 300.0, y: 250.0, w: 60.0, h: 120.0, angle: 90.0, asset: jpeg }));
    let (pdf, warnings) = reopen(&doc);
    println!("warnings: {warnings:?}");
    let p = pdf.render(RenderRequest::page(1, 0.9)).unwrap().unwrap();
    let mut ppm = format!("P6\n{} {}\n255\n", p.width, p.height).into_bytes();
    p.pixels.as_chunks::<4>().0.iter().for_each(|c| ppm.extend_from_slice(&[c[2], c[1], c[0]]));
    std::fs::write(concat!(env!("CARGO_MANIFEST_DIR"), "/../target/marks.ppm"), ppm).unwrap();
}
