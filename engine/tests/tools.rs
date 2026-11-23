// SPDX-License-Identifier: GPL-3.0-or-later
//! Selecting text, blank pages, and pictures in and out.

mod common;

use common::{fixture, pdfium};
use inkleaf_engine::document::Document;
use inkleaf_engine::editor::Editor;
use inkleaf_engine::export::export;
use inkleaf_engine::model::{Annot, Shape};
use inkleaf_engine::pdfium::RenderRequest;
use inkleaf_engine::pictures::{images_to_pdf, Fit, Format};

fn sample() -> Editor {
    Editor::new(Document::open(fixture("sample.pdf"), "sample.pdf", None).unwrap(), pdfium())
}

#[test]
fn selecting_text_like_a_reader() {
    let mut e = sample();
    let page = e.doc.pages()[0].id.clone();
    // drag from just before "Invoice" to the middle of "number"'s last letter
    let start = e.caret_at(&page, 71.0, 764.0).unwrap().expect("a caret at the line's start");
    let text = e.text(&page).unwrap();
    let r = text.chars.iter().position(|c| c.ch == 'r').unwrap();
    let [_, _, right, _] = text.chars[r].bounds;
    let end = e.caret_at(&page, right - 0.5, 764.0).unwrap().unwrap();
    assert_eq!(e.selected_text(&page, start, end).unwrap(), "Invoice number");
    // dragging backwards selects the same
    assert_eq!(e.selected_text(&page, end, start).unwrap(), "Invoice number");

    // a double click on "Hotel"
    let hotel = text.text().find("Hotel").unwrap();
    let h = &text.chars[hotel];
    let (a, b) = e.word_at(&page, h.bounds[2] + 3.0, 764.0).unwrap().unwrap();
    assert_eq!(e.selected_text(&page, a, b).unwrap(), "Hotel");

    // from the end of one line onto the next: a line break, and two outlines
    let nights = text.text().find("nights").unwrap();
    let total = text.text().find("Total").unwrap();
    let across = e.selected_text(&page, nights, total + 5).unwrap();
    assert_eq!(across, "nights\nTotal");
    assert_eq!(e.selection_quads(&page, nights, total + 5).unwrap().len(), 2);

    // far from any text, no caret
    assert!(e.caret_at(&page, 400.0, 200.0).unwrap().is_none());
}

#[test]
fn blank_pages() {
    let mut e = sample();
    let ids = e.insert_blank_pages(1, 2, 595.28, 841.89).unwrap();
    assert_eq!(ids.len(), 2);
    assert_eq!(e.doc.pages().len(), 5);
    assert_eq!(e.doc.pages()[1].id, ids[0]);
    assert!(e.doc.undo(), "one undo step");
    assert_eq!(e.doc.pages().len(), 3);
    e.doc.redo();
    assert!(e.insert_blank_pages(0, 1, 10.0, 10.0).is_err(), "too small to be a page");

    let pdf = pdfium().open(export(&e.doc, None).unwrap().bytes.into(), None).unwrap();
    assert_eq!(pdf.page_count(), 5);
    let g = pdf.geometry(1).unwrap();
    assert!((g.view.w - 595.28).abs() < 0.01 && (g.view.h - 841.89).abs() < 0.01);
    assert!(pdf.text(1).unwrap().chars.is_empty());
    let picture = pdf.render(RenderRequest::page(2, 0.25)).unwrap().unwrap();
    assert!(picture.pixels.iter().all(|&v| v == 255), "a blank page is white");
}

fn png(width: u32, height: u32, rgb: [u8; 3]) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    let pixels: Vec<u8> = (0..width * height).flat_map(|_| rgb).collect();
    encoder.write_header().unwrap().write_image_data(&pixels).unwrap();
    bytes
}

fn jpeg(width: u16, height: u16, rgb: [u8; 3]) -> Vec<u8> {
    let pixels: Vec<u8> = (0..width as u32 * height as u32).flat_map(|_| rgb).collect();
    let mut bytes = Vec::new();
    jpeg_encoder::Encoder::new(&mut bytes, 95).encode(&pixels, width, height, jpeg_encoder::ColorType::Rgb).unwrap();
    bytes
}

#[test]
fn pictures_to_pdf() {
    // a tall red PNG and a wide green JPEG
    let pictures = vec![png(300, 400, [220, 30, 30]), jpeg(800, 400, [30, 180, 30])];
    let a4 = pdfium().open(images_to_pdf(&pictures, Fit::A4).unwrap().into(), None).unwrap();
    assert_eq!(a4.page_count(), 2);
    let (tall, wide) = (a4.geometry(0).unwrap().view, a4.geometry(1).unwrap().view);
    assert!(tall.h > tall.w && wide.w > wide.h, "A4 turned to suit each picture");
    let middle = |page: usize| {
        let p = a4.render(RenderRequest::page(page, 0.5)).unwrap().unwrap();
        let i = (((p.height / 2) * p.width + p.width / 2) * 4) as usize;
        (p.pixels[i + 2], p.pixels[i + 1], p.pixels[i])
    };
    let (r, g, _) = middle(0);
    assert!(r > 200 && g < 60, "red in the middle of page 1");
    let (r, g, _) = middle(1);
    assert!(g > 150 && r < 60, "green in the middle of page 2");

    // natural size: 300 × 400 pixels at 96 dpi is 225 × 300 points
    let natural = pdfium().open(images_to_pdf(&pictures, Fit::Natural).unwrap().into(), None).unwrap();
    let g = natural.geometry(0).unwrap().view;
    assert_eq!((g.w.round(), g.h.round()), (225.0, 300.0));
    assert!(images_to_pdf(&[b"GIF89a".to_vec()], Fit::A4).is_err());
}

#[test]
fn pages_as_pictures() {
    let mut e = sample();
    let page = e.doc.pages()[0].id.clone();
    let red = Shape { id: "r".into(), x: 0.0, y: 0.0, w: 100.0, h: 100.0, color: "#000".into(), width: 0.0, fill: Some("#ff0000".into()) };
    e.doc.add_annot(&page, Annot::Rect(red));
    let only = vec![page];
    let pngs = e.page_pictures(Some(&only), 72.0, Format::Png).unwrap();
    assert_eq!(pngs.len(), 1);
    let decoder = png::Decoder::new(std::io::Cursor::new(&pngs[0]));
    let mut reader = decoder.read_info().unwrap();
    let mut buffer = vec![0; reader.output_buffer_size().unwrap()];
    let info = reader.next_frame(&mut buffer).unwrap();
    assert_eq!((info.width, info.height), (595, 842));
    // the edit is in the picture: bottom-left corner is red
    let i = (((info.height - 20) * info.width + 20) * 3) as usize;
    assert_eq!(&buffer[i..i + 3], &[255, 0, 0]);

    let jpegs = e.page_pictures(None, 150.0, Format::Jpeg(90)).unwrap();
    assert_eq!(jpegs.len(), 3);
    assert!(jpegs.iter().all(|j| j.starts_with(&[0xFF, 0xD8])));
    assert!(e.page_pictures(None, 5000.0, Format::Png).is_err());
}
