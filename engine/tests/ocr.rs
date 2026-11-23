// SPDX-License-Identifier: GPL-3.0-or-later
//! Text recognition: scanned pages gain invisible words, in the right places.

mod common;

use common::{fixture, pdfium, tesseract};
use inkleaf_engine::document::Document;
use inkleaf_engine::editor::Editor;
use inkleaf_engine::export::export;
use inkleaf_engine::pdfium::RenderRequest;
use lopdf::Object;

fn ocr(e: &mut Editor) -> (usize, usize) {
    let ids: Vec<String> = e.doc.pages().iter().map(|p| p.id.clone()).collect();
    let mut steps = Vec::new();
    let result = e.recognise(&ids, "eng", &mut |done, total| {
        steps.push((done, total));
        true
    });
    assert_eq!(steps.last(), Some(&(ids.len(), ids.len())), "progress reaches the end");
    result.unwrap()
}

#[test]
fn a_scan_becomes_searchable() {
    let Some(_) = tesseract() else { return };
    let mut e = Editor::new(Document::open(fixture("scan.pdf"), "scan.pdf", None).unwrap(), pdfium());
    let page = e.doc.pages()[0].id.clone();
    assert!(!e.has_text(&page).unwrap(), "a scan has no words of its own");
    let before = e.draw(&page, &inkleaf_engine::editor::DrawOptions { scale: 0.5, ..Default::default() }).unwrap().unwrap();

    let (pages, words) = ocr(&mut e);
    assert_eq!(pages, 1);
    assert!(words >= 12, "found {words} words");
    assert!(e.has_text(&page).unwrap());
    assert!(e.doc.is_dirty() && !e.doc.can_undo(), "the file changed, but it isn't an undo step");

    // the words are where they are on the scan: "Grand Hotel Aurora" is the top line
    let found = e.find("Rohan Verma", false).unwrap();
    assert_eq!(found.len(), 1, "the guest's name can be found");
    let hotel = e.find("Grand Hotel", false).unwrap()[0].quads[0];
    let guest = found[0].quads[0];
    assert!(hotel[3][1] > guest[0][1], "the hotel's line is above the guest's");
    // 180 px in from the left at 200 dpi is 65 pt
    assert!((hotel[0][0] - 65.0).abs() < 8.0, "{hotel:?}");

    // and the page looks just as it did
    let after = e.draw(&page, &inkleaf_engine::editor::DrawOptions { scale: 0.5, ..Default::default() }).unwrap().unwrap();
    assert_eq!(before.pixels, after.pixels, "invisible text changes nothing you can see");

    // the words survive saving
    let saved = pdfium().open(export(&e.doc, None).unwrap().bytes.into(), None).unwrap();
    assert!(saved.text(0).unwrap().text().contains("Booking reference"));
}

/// scan.pdf's picture stored sideways on a landscape page, with /Rotate 90
/// turning it upright, as some scanners save.
fn sideways_scan() -> Vec<u8> {
    let mut doc = lopdf::Document::load_mem(&fixture("scan.pdf")).unwrap();
    let page = *doc.get_pages().get(&1).unwrap();
    let contents = doc.get_dictionary(page).unwrap().get(b"Contents").unwrap().as_reference().unwrap();
    let image_name = {
        let stream = doc.get_object(contents).unwrap().as_stream().unwrap();
        let ops = stream.decompressed_content().unwrap_or_else(|_| stream.content.clone());
        let text = String::from_utf8_lossy(&ops).to_string();
        let at = text.find(" Do").unwrap();
        text[..at].rsplit('/').next().unwrap().to_string()
    };
    let drawing = format!("q 0 595.2756 -841.8898 0 841.8898 0 cm /{image_name} Do Q");
    doc.objects.insert(contents, Object::Stream(lopdf::Stream::new(lopdf::Dictionary::new(), drawing.into_bytes())));
    let dict = doc.get_dictionary_mut(page).unwrap();
    dict.set("MediaBox", vec![0.into(), 0.into(), Object::Real(841.8898), Object::Real(595.2756)]);
    dict.set("Rotate", 90);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

#[test]
fn a_sideways_scan_reads_the_right_way() {
    let Some(_) = tesseract() else { return };
    let mut e = Editor::new(Document::open(sideways_scan(), "sideways.pdf", None).unwrap(), pdfium());
    let page = e.doc.pages()[0].id.clone();
    // shown upright it's portrait
    let shown = e.draw(&page, &inkleaf_engine::editor::DrawOptions { scale: 0.25, ..Default::default() }).unwrap().unwrap();
    assert!(shown.height > shown.width);
    let (_, words) = ocr(&mut e);
    assert!(words >= 12, "found {words} words");
    assert_eq!(e.find("Booking reference 58213", false).unwrap().len(), 1);
    // in the file's own space the words run up the page, turned with it
    let runs = e.text_runs(&page).unwrap();
    let booking = runs.iter().find(|r| r.text.contains("Booking")).expect("the booking line");
    assert!((booking.angle - 90.0).abs() < 3.0, "angle {}", booking.angle);
    let _ = RenderRequest::page(0, 1.0);
}
