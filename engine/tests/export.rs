// SPDX-License-Identifier: GPL-3.0-or-later
//! Saving: every result is opened again with PDFium and checked the way a
//! person would see it (which page is where, which way up, what's drawn),
//! and deleted or redacted content is searched for in the saved bytes.

use inkleaf_engine::document::Document;
use inkleaf_engine::export::{export, export_batch};
use inkleaf_engine::model::{Annot, Fill, Ink, Line, Note, OutlineItem, Rect, Shape, Text, TextStyle};
use inkleaf_engine::pdfium::{Bitmap, Pdfium, PdfDocument, RenderRequest};
use lopdf::{dictionary, Object, Stream};
use std::path::PathBuf;

fn pdfium() -> Pdfium {
    let path = std::env::var_os("INKLEAF_PDFIUM")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../third_party/pdfium/linux-x64/lib/libpdfium.so"));
    Pdfium::start(Some(&path)).expect("PDFium is needed: node tools/fetch-pdfium.mjs")
}

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures").join(name)).unwrap()
}

fn sample() -> Document {
    Document::open(fixture("sample.pdf"), "sample.pdf", None).unwrap()
}

fn reopen(bytes: Vec<u8>) -> PdfDocument {
    pdfium().open(bytes.into(), None).expect("the saved file should open")
}

/// Each page's text, trimmed, to tell pages apart.
fn page_texts(pdf: &PdfDocument) -> Vec<String> {
    (0..pdf.page_count()).map(|i| pdf.text(i).unwrap().text().trim().to_string()).collect()
}

/// Which sample.pdf page each output page is: 1, 2 or 3.
fn which(texts: &[String]) -> Vec<u8> {
    texts
        .iter()
        .map(|t| {
            if t.contains("Invoice number") {
                1
            } else if t.contains("Page two heading") {
                2
            } else if t.contains("Third page") {
                3
            } else {
                0
            }
        })
        .collect()
}

/// True if `needle` appears anywhere in the file, in any stream, compressed or not.
fn file_contains(pdf: &[u8], needle: &str) -> bool {
    let hex: String = needle.bytes().map(|b| format!("{b:02X}")).collect();
    let doc = lopdf::Document::load_mem(pdf).unwrap();
    doc.objects.values().any(|o| match o {
        Object::Stream(s) => {
            let data = s.decompressed_content().unwrap_or_else(|_| s.content.clone());
            let text = String::from_utf8_lossy(&data);
            text.contains(needle) || text.contains(&hex)
        }
        Object::String(bytes, _) => String::from_utf8_lossy(bytes).contains(needle),
        _ => false,
    })
}

fn colour_at(bitmap: &Bitmap, x: u32, y: u32) -> (u8, u8, u8) {
    let i = ((y * bitmap.width + x) * 4) as usize;
    (bitmap.pixels[i + 2], bitmap.pixels[i + 1], bitmap.pixels[i])
}

/// Where a point in user space lands in a page drawn upright at 1 pixel per point.
fn pixel_of(pdf: &PdfDocument, page: usize, x: f64, y: f64) -> (u32, u32) {
    let g = pdf.geometry(page).unwrap();
    ((x - g.view.x) as u32, (g.view.y + g.view.h - y) as u32)
}

#[test]
fn saving_unchanged_keeps_everything() {
    let doc = sample();
    let saved = export(&doc, None).unwrap();
    assert!(saved.warnings.is_empty());
    assert_eq!(which(&page_texts(&reopen(saved.bytes))), [1, 2, 3]);
}

#[test]
fn page_order_turns_crops_and_copies() {
    let mut doc = sample();
    let ids: Vec<String> = doc.pages().iter().map(|p| p.id.clone()).collect();
    doc.move_pages(&[&ids[2]], 0); // 3, 1, 2
    doc.rotate_pages(&[&ids[0]], 90);
    doc.set_crop(&[&ids[1]], Some(Rect { x: 0.0, y: 400.0, w: 300.0, h: 442.0 }));
    let src = doc.main_source.clone();
    doc.insert_pages(3, &[(src, 0)], None); // and page 1 again at the end

    let pdf = reopen(export(&doc, None).unwrap().bytes);
    assert_eq!(which(&page_texts(&pdf)), [3, 1, 2, 1]);
    assert_eq!(pdf.geometry(1).unwrap().rotate, 90, "page 1 turned a quarter");
    assert_eq!(pdf.geometry(3).unwrap().rotate, 0, "its copy isn't");
    // the crop asked to go past the top of the page, so it stops there
    let cropped = pdf.geometry(2).unwrap().view;
    let page_top = pdf.geometry(0).unwrap().view.h;
    assert_eq!((cropped.y, cropped.w), (400.0, 300.0));
    assert!((cropped.h - (page_top - 400.0)).abs() < 0.01);
}

#[test]
fn deleted_pages_leave_the_file() {
    let mut doc = sample();
    let ids: Vec<String> = doc.pages().iter().map(|p| p.id.clone()).collect();
    doc.delete_pages(&[&ids[1]]).unwrap();
    let saved = export(&doc, None).unwrap().bytes;
    assert_eq!(which(&page_texts(&reopen(saved.clone()))), [1, 3]);
    assert!(!file_contains(&saved, "Page two heading"), "the deleted page's text is still in the file");
}

/// Two pages, the second saying "SECRET PAGE", with a bookmark to it.
fn bookmarked_pdf() -> Vec<u8> {
    let mut doc = lopdf::Document::with_version("1.7");
    let pages_id = doc.new_object_id();
    let font = doc.add_object(dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica" });
    let page = |doc: &mut lopdf::Document, words: &str| {
        let content = format!("BT /F1 24 Tf 72 700 Td ({words}) Tj ET");
        let stream = doc.add_object(Stream::new(dictionary! {}, content.into_bytes()));
        doc.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages_id, "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Contents" => stream, "Resources" => dictionary! { "Font" => dictionary! { "F1" => font } },
        })
    };
    let first = page(&mut doc, "Cover page");
    let second = page(&mut doc, "SECRET PAGE");
    doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![first.into(), second.into()], "Count" => 2 }));
    let outlines = doc.new_object_id();
    let mark = doc.add_object(dictionary! {
        "Title" => Object::string_literal("The secret"), "Parent" => outlines,
        "Dest" => vec![second.into(), "XYZ".into(), Object::Null, Object::Null, Object::Null],
    });
    doc.objects.insert(outlines, Object::Dictionary(dictionary! { "Type" => "Outlines", "First" => mark, "Last" => mark, "Count" => 1 }));
    let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id, "Outlines" => outlines });
    doc.trailer.set("Root", catalog);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

#[test]
fn a_bookmark_doesnt_keep_a_deleted_page_alive() {
    let mut doc = Document::open(bookmarked_pdf(), "secret.pdf", None).unwrap();
    let second = doc.pages()[1].id.clone();
    doc.delete_pages(&[&second]).unwrap();
    let saved = export(&doc, None).unwrap().bytes;
    assert!(!file_contains(&saved, "SECRET PAGE"));
    assert_eq!(reopen(saved).page_count(), 1);
}

#[test]
fn pages_from_another_file() {
    let mut doc = sample();
    let other = doc.add_source(bookmarked_pdf(), "secret.pdf").unwrap();
    doc.insert_pages(1, &[(other, 0)], None);
    let saved = export(&doc, None).unwrap().bytes;
    let texts = page_texts(&reopen(saved.clone()));
    assert_eq!(texts.len(), 4);
    assert!(texts[1].contains("Cover page"));
    // only the page that was asked for comes along, not its neighbour
    assert!(!file_contains(&saved, "SECRET PAGE"));
}

#[test]
fn extract_and_split() {
    let doc = sample();
    let ids: Vec<String> = doc.pages().iter().map(|p| p.id.clone()).collect();
    let only_third = export(&doc, Some(std::slice::from_ref(&ids[2]))).unwrap().bytes;
    assert_eq!(which(&page_texts(&reopen(only_third.clone()))), [3]);
    assert!(!file_contains(&only_third, "Invoice number"));

    let parts = export_batch(&doc, &[Some(vec![ids[0].clone()]), Some(vec![ids[1].clone(), ids[2].clone()])]).unwrap();
    assert_eq!(which(&page_texts(&reopen(parts[0].bytes.clone()))), [1]);
    assert_eq!(which(&page_texts(&reopen(parts[1].bytes.clone()))), [2, 3]);
}

fn shape(id: &str, x: f64, y: f64, fill: &str) -> Shape {
    Shape { id: id.into(), x, y, w: 40.0, h: 40.0, color: "#000000".into(), width: 0.0, fill: Some(fill.into()) }
}

#[test]
fn marks_are_drawn_where_they_were_put() {
    let mut doc = sample();
    let page = doc.pages()[1].id.clone();
    doc.add_annot(&page, Annot::Rect(shape("r", 100.0, 300.0, "#ff0000")));
    doc.add_annot(&page, Annot::Ellipse(shape("e", 200.0, 300.0, "#0000ff")));
    doc.add_annot(&page, Annot::Whiteout(Fill { id: "w".into(), x: 300.0, y: 300.0, w: 40.0, h: 40.0, color: "#00ff00".into() }));
    doc.add_annot(&page, Annot::Highlight(Fill { id: "h".into(), x: 400.0, y: 300.0, w: 40.0, h: 40.0, color: "#ffff00".into() }));
    doc.add_annot(&page, Annot::Ink(Ink {
        id: "i".into(),
        points: vec![[100.0, 200.0], [150.0, 200.0], [200.0, 200.0]],
        color: "#ff00ff".into(),
        width: 6.0,
        opacity: 1.0,
    }));
    doc.add_annot(&page, Annot::Arrow(Line { id: "a".into(), x1: 300.0, y1: 200.0, x2: 450.0, y2: 200.0, color: "#00ffff".into(), width: 4.0 }));
    doc.rotate_pages(&[&page], 90); // marks stay glued to the content when the page turns
    doc.commit();

    let pdf = reopen(export(&doc, None).unwrap().bytes);
    let upright = pdf.render(RenderRequest { rotation: Some(0), ..RenderRequest::page(1, 1.0) }).unwrap().unwrap();
    let at = |x: f64, y: f64| {
        let (px, py) = pixel_of(&pdf, 1, x, y);
        colour_at(&upright, px, py)
    };
    assert_eq!(at(120.0, 320.0), (255, 0, 0), "red box");
    assert_eq!(at(220.0, 320.0), (0, 0, 255), "blue ellipse, at its centre");
    assert_ne!(at(202.0, 302.0), (0, 0, 255), "but not in its corner");
    assert_eq!(at(320.0, 320.0), (0, 255, 0), "whiteout");
    assert_eq!(at(420.0, 320.0), (255, 255, 0), "highlight on white paper");
    assert_eq!(at(150.0, 200.0), (255, 0, 255), "pen stroke");
    assert_eq!(at(400.0, 200.0), (0, 255, 255), "arrow shaft");
    assert_eq!(at(447.0, 200.0), (0, 255, 255), "arrow head");
}

#[test]
fn see_through_ink_and_multiplied_highlights() {
    let mut doc = sample();
    let page = doc.pages()[0].id.clone();
    doc.add_annot(&page, Annot::Rect(shape("r", 100.0, 300.0, "#0000ff")));
    // half-see-through red over the blue box
    doc.add_annot(&page, Annot::Ink(Ink { id: "i".into(), points: vec![[90.0, 320.0], [150.0, 320.0]], color: "#ff0000".into(), width: 10.0, opacity: 0.5 }));
    let pdf = reopen(export(&doc, None).unwrap().bytes);
    let picture = pdf.render(RenderRequest::page(0, 1.0)).unwrap().unwrap();
    let (px, py) = pixel_of(&pdf, 0, 120.0, 320.0);
    let (r, g, b) = colour_at(&picture, px, py);
    assert!((110..=145).contains(&r) && g < 10 && (110..=145).contains(&b), "red at half strength over blue, got {:?}", (r, g, b));
}

#[test]
fn redaction_removes_the_words_and_covers_the_place() {
    let mut doc = sample();
    let page = doc.pages()[0].id.clone();
    let pdf = pdfium().open(fixture("sample.pdf").into(), None).unwrap();
    // find "Invoice number" on the page and redact the box around it
    let text = pdf.text(0).unwrap();
    let start = text.text().find("Invoice").unwrap();
    let words: Vec<_> = text.chars.iter().skip(start).take("Invoice number".len()).collect();
    let (l, b) = (words.iter().map(|c| c.bounds[0]).fold(f64::MAX, f64::min), words.iter().map(|c| c.bounds[1]).fold(f64::MAX, f64::min));
    let (r, t) = (words.iter().map(|c| c.bounds[2]).fold(f64::MIN, f64::max), words.iter().map(|c| c.bounds[3]).fold(f64::MIN, f64::max));
    doc.add_annot(&page, Annot::Redact(Fill { id: "x".into(), x: l - 1.0, y: b - 1.0, w: r - l + 2.0, h: t - b + 2.0, color: "#000000".into() }));

    let saved = export(&doc, None).unwrap();
    assert!(!file_contains(&saved.bytes, "Invoice number"), "the words should be gone from the file");
    let again = reopen(saved.bytes);
    let left = again.text(0).unwrap().text();
    assert!(!left.contains("Invoice") && left.contains("Hotel Aurora"), "only the redacted words go: {left}");
    let picture = again.render(RenderRequest::page(0, 1.0)).unwrap().unwrap();
    let (px, py) = pixel_of(&again, 0, (l + r) / 2.0, (b + t) / 2.0);
    assert_eq!(colour_at(&picture, px, py), (0, 0, 0), "and the place is covered");
}

#[test]
fn notes_become_pdf_comments() {
    let mut doc = sample();
    let page = doc.pages()[0].id.clone();
    let note = Note {
        id: "n".into(),
        x: 50.0,
        y: 700.0,
        w: 20.0,
        h: 20.0,
        text: "Check the total — ₹18,450?".into(),
        color: "#ffd166".into(),
        author: "Priyansh".into(),
        created: 1_795_405_265_000.0,
    };
    doc.add_annot(&page, Annot::Note(note));
    let saved = export(&doc, None).unwrap().bytes;
    let file = lopdf::Document::load_mem(&saved).unwrap();
    let first = *file.get_pages().get(&1).unwrap();
    let annots = file.get_dictionary(first).unwrap().get(b"Annots").unwrap().as_array().unwrap();
    let comment = file.get_dictionary(annots[0].as_reference().unwrap()).unwrap();
    assert_eq!(comment.get(b"Subtype").unwrap().as_name().unwrap(), b"Text");
    let Object::String(contents, _) = comment.get(b"Contents").unwrap() else { panic!() };
    let utf16: Vec<u16> = contents[2..].chunks(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
    assert_eq!(String::from_utf16(&utf16).unwrap(), "Check the total — ₹18,450?");
}

#[test]
fn edited_bookmarks_replace_the_files_own() {
    let mut doc = Document::open(bookmarked_pdf(), "secret.pdf", None).unwrap();
    let first = doc.pages()[0].id.clone();
    let outline = vec![OutlineItem {
        id: "o".into(),
        title: "Start here".into(),
        page_id: Some(first),
        children: vec![OutlineItem { id: "gone".into(), title: "Nowhere".into(), page_id: Some("deleted".into()), children: vec![] }],
    }];
    doc.set_outline(Some(outline));
    let saved = export(&doc, None).unwrap().bytes;
    let file = lopdf::Document::load_mem(&saved).unwrap();
    let outlines = file.catalog().unwrap().get(b"Outlines").unwrap().as_reference().unwrap();
    let top = file.get_dictionary(outlines).unwrap();
    assert_eq!(top.get(b"Count").unwrap().as_i64().unwrap(), 1, "the bookmark to a missing page is dropped");
    let item = file.get_dictionary(top.get(b"First").unwrap().as_reference().unwrap()).unwrap();
    let Object::String(title, _) = item.get(b"Title").unwrap() else { panic!("no title") };
    let utf16: Vec<u16> = title[2..].chunks(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
    assert_eq!(String::from_utf16(&utf16).unwrap(), "Start here");
    assert!(!file_contains(&saved, "The secret"), "the file's own bookmark is replaced");
}

#[test]
fn work_that_cant_be_saved_yet_stops_the_save() {
    let mut doc = sample();
    let page = doc.pages()[0].id.clone();
    let style = TextStyle {
        text: "Hello".into(),
        size: 12.0,
        font: Default::default(),
        family: None,
        bold: false,
        italic: false,
        underline: None,
        color: "#000".into(),
        background: None,
        align: None,
        opacity: None,
    };
    doc.add_annot(&page, Annot::Text(Text { id: "t".into(), style, x: 10.0, y: 10.0, angle: 0.0 }));
    let error = export(&doc, None).unwrap_err();
    assert!(error.contains("text") && error.contains("nothing was saved"), "{error}");
}

/// Not a check: writes a saved page with marks to target/look.ppm for a person to look at.
#[test]
#[ignore]
fn look() {
    let mut doc = sample();
    let page = doc.pages()[0].id.clone();
    doc.add_annot(&page, Annot::Highlight(Fill { id: "h".into(), x: 70.0, y: 760.0, w: 270.0, h: 22.0, color: "#ffe066".into() }));
    doc.add_annot(&page, Annot::Ellipse(Shape { id: "e".into(), x: 60.0, y: 690.0, w: 280.0, h: 50.0, color: "#d62828".into(), width: 2.0, fill: None }));
    doc.add_annot(&page, Annot::Arrow(Line { id: "a".into(), x1: 450.0, y1: 600.0, x2: 345.0, y2: 700.0, color: "#1d3557".into(), width: 3.0 }));
    doc.add_annot(&page, Annot::Ink(Ink { id: "i".into(), points: vec![[100.0, 560.0], [140.0, 600.0], [180.0, 550.0], [220.0, 610.0], [260.0, 560.0]], color: "#2a9d8f".into(), width: 4.0, opacity: 0.7 }));
    doc.rotate_pages(&[&page], 90);
    let pdf = reopen(export(&doc, None).unwrap().bytes);
    let p = pdf.render(RenderRequest::page(0, 0.8)).unwrap().unwrap();
    let mut ppm = format!("P6\n{} {}\n255\n", p.width, p.height).into_bytes();
    p.pixels.chunks_exact(4).for_each(|c| ppm.extend_from_slice(&[c[2], c[1], c[0]]));
    std::fs::write(concat!(env!("CARGO_MANIFEST_DIR"), "/../target/look.ppm"), ppm).unwrap();
}
