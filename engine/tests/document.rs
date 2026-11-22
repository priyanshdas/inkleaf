// SPDX-License-Identifier: GPL-3.0-or-later
//! The edit model: page edits, marks, undo and redo, and the JSON shape
//! shared with InkLeaf 3.x.

use inkleaf_engine::document::Document;
use inkleaf_engine::model::{Annot, Decor, Fill, FormValue, OutlineItem, Rect, Watermark};
use inkleaf_engine::pdf;
use inkleaf_engine::pdfium::Pdfium;
use std::path::PathBuf;

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures").join(name)).unwrap()
}

/// sample.pdf (three pages) with a copy of its first page added at the end.
fn four_pages() -> Document {
    let mut doc = Document::open(fixture("sample.pdf"), "sample.pdf", None).unwrap();
    let src = doc.main_source.clone();
    doc.insert_pages(3, &[(src, 0)], None);
    assert_eq!(doc.pages().len(), 4);
    doc
}

fn ids(doc: &Document) -> Vec<String> {
    doc.pages().iter().map(|p| p.id.clone()).collect()
}

fn whiteout(id: &str) -> Annot {
    Annot::Whiteout(Fill { id: id.into(), x: 10.0, y: 10.0, w: 50.0, h: 20.0, color: "#ffffff".into() })
}

#[test]
fn opening_is_not_an_edit() {
    let doc = Document::open(fixture("sample.pdf"), "sample.pdf", None).unwrap();
    assert!(!doc.is_dirty());
    assert!(!doc.can_undo());
    assert_eq!(doc.pages().len(), 3);
}

#[test]
fn page_edits_undo_and_redo() {
    let mut doc = four_pages();
    let start = ids(&doc);

    assert!(doc.move_pages(&[&start[0]], 4));
    assert_eq!(ids(&doc), [start[1].clone(), start[2].clone(), start[3].clone(), start[0].clone()]);
    // moving a page to where it already is changes nothing
    assert!(!doc.move_pages(&[&start[1]], 0));

    assert!(doc.rotate_pages(&[&start[1]], -90));
    assert_eq!(doc.page(&start[1]).unwrap().rotation, 270);

    assert!(doc.delete_pages(&[&start[2]]).unwrap());
    assert_eq!(doc.pages().len(), 3);
    assert!(doc.delete_pages(&ids(&doc).iter().map(String::as_str).collect::<Vec<_>>()).is_err(), "can't delete every page");

    assert!(doc.undo());
    assert_eq!(doc.pages().len(), 4);
    assert!(doc.undo());
    assert_eq!(doc.page(&start[1]).unwrap().rotation, 0);
    assert!(doc.redo());
    assert_eq!(doc.page(&start[1]).unwrap().rotation, 270);
}

#[test]
fn marks_are_one_undo_step_per_commit() {
    let mut doc = four_pages();
    let page = doc.pages()[0].id.clone();
    let before = doc.version();
    doc.mark_saved("sample.pdf", None, before.clone());

    doc.add_annot(&page, whiteout("w1"));
    doc.add_annot(&page, whiteout("w2"));
    assert!(doc.commit());
    assert!(!doc.commit(), "nothing new to commit");
    assert_eq!(doc.annots(&page).len(), 2);
    assert_eq!(doc.pages_changed_since(&before), vec![page.clone()]);

    // a drag that gets cancelled
    let mut moved = whiteout("w1");
    if let Annot::Whiteout(f) = &mut moved {
        f.x = 99.0;
    }
    assert!(doc.update_annot(&page, moved));
    doc.revert();
    assert_eq!(doc.annots(&page)[0], whiteout("w1"));

    assert!(doc.bring_to_front(&page, "w1"));
    doc.commit();
    assert_eq!(doc.annots(&page)[1].id(), "w1");

    doc.undo();
    doc.undo();
    assert!(doc.annots(&page).is_empty());
    assert!(!doc.is_dirty());
}

#[test]
fn saved_state_and_dirty() {
    let mut doc = four_pages();
    assert!(doc.is_dirty(), "inserted pages are unsaved");
    let at = doc.version();
    // an edit made while saving isn't marked as saved
    doc.set_form("name", FormValue::Text("Priya".into()));
    doc.commit();
    doc.mark_saved("out.pdf", Some("/tmp/out.pdf"), at);
    assert!(doc.is_dirty());
    doc.undo();
    assert!(!doc.is_dirty());
}

#[test]
fn crops_stay_on_the_page() {
    let mut doc = four_pages();
    let page = doc.pages()[0].clone();
    let view = doc.view_box(&page);
    // a crop box hanging off the page is trimmed to it
    assert!(doc.set_crop(&[&page.id], Some(Rect { x: view.x - 100.0, y: view.y + 50.0, w: 300.0, h: 200.0 })));
    let crop = doc.page(&page.id).unwrap().crop.unwrap();
    assert_eq!(crop.x, view.x);
    assert_eq!(crop.w, 200.0);
    // one that misses the page entirely leaves it alone
    assert!(!doc.set_crop(&[&page.id], Some(Rect { x: -500.0, y: -500.0, w: 10.0, h: 10.0 })));
    assert!(doc.set_crop(&[&page.id], None));
    assert!(doc.page(&page.id).unwrap().crop.is_none());
}

#[test]
fn decor_and_outline_are_undoable() {
    let mut doc = four_pages();
    let decor = Decor {
        watermark: Some(Watermark { text: "DRAFT".into(), size: 60.0, color: "#ff0000".into(), opacity: 0.2, diagonal: true }),
        ..Decor::default()
    };
    assert!(doc.set_decor(decor.clone()));
    assert!(!doc.set_decor(decor));
    let page = doc.pages()[2].id.clone();
    let outline = vec![OutlineItem { id: "o1".into(), title: "Third".into(), page_id: Some(page), children: vec![] }];
    assert!(doc.set_outline(Some(outline)));
    doc.undo();
    assert!(doc.outline().is_none());
    doc.undo();
    assert!(doc.decor().is_empty());
}

#[test]
fn pictures_are_kept_once() {
    let mut doc = four_pages();
    // a 1×1 PNG
    let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89\0\0\0\rIDATx\x9cc\xf8\xcf\xc0\xf0\x1f\0\x05\0\x01\xff\x89\x99=\x1d\0\0\0\0IEND\xaeB`\x82".to_vec();
    let a = doc.add_asset(png.clone()).unwrap();
    let b = doc.add_asset(png).unwrap();
    assert_eq!(a, b);
    assert_eq!((doc.asset(&a).unwrap().width, doc.asset(&a).unwrap().height), (1, 1));
    assert!(doc.add_asset(b"GIF89a".to_vec()).is_err());
}

#[test]
fn reads_the_json_3x_writes() {
    // as InkLeaf 3.x's types.ts lays it out
    let json = r##"[
        {"id":"i1","type":"ink","points":[[1,2],[3,4]],"color":"#000","width":2,"opacity":1},
        {"id":"a1","type":"arrow","x1":0,"y1":0,"x2":10,"y2":10,"color":"#f00","width":1},
        {"id":"r1","type":"rect","x":1,"y":2,"w":3,"h":4,"color":"#000","width":1,"fill":null},
        {"id":"t1","type":"text","text":"Hello","size":12,"font":"serif","bold":true,"italic":false,
         "color":"#111","align":"center","x":5,"y":6,"angle":90},
        {"id":"x1","type":"replace","text":"New","size":11,"font":"sans","family":"Calibri","bold":false,
         "italic":false,"underline":true,"color":"#000","background":null,"x":1,"y":2,"angle":0,
         "cover":{"x":1,"y":2,"w":30,"h":12,"color":"#fff"},"original":"Old"},
        {"id":"n1","type":"note","x":0,"y":0,"w":20,"h":20,"text":"Look","color":"#ffd166","author":"P","created":1700000000000},
        {"id":"s1","type":"stamp","x":0,"y":0,"w":100,"h":40,"label":"PAID","color":"#0a0","date":null,"angle":0},
        {"id":"f1","type":"field","x":0,"y":0,"w":100,"h":20,"kind":"dropdown","name":"size","options":["S","M"],"required":true,"angle":0}
    ]"##;
    let annots: Vec<Annot> = serde_json::from_str(json).unwrap();
    assert_eq!(annots.len(), 8);
    let Annot::Text(text) = &annots[3] else { panic!("expected text") };
    assert_eq!(text.style.font, inkleaf_engine::model::FontFamily::Serif);
    assert_eq!(text.style.opacity(), 1.0);
    // and writes it back the same way
    let again: Vec<Annot> = serde_json::from_str(&serde_json::to_string(&annots).unwrap()).unwrap();
    assert_eq!(again, annots);
    let written = serde_json::to_value(&annots[1]).unwrap();
    assert_eq!(written["type"], "arrow");

    let forms: inkleaf_engine::model::Forms = serde_json::from_str(r#"{"agree":true,"name":"Priya"}"#).unwrap();
    assert_eq!(forms["agree"], FormValue::Checked(true));
    let numbers: inkleaf_engine::model::PageNumbers =
        serde_json::from_str(r#"{"style":"page-n-of-total","vertical":"bottom","align":"right","size":9,"start":1,"skipFirst":true}"#).unwrap();
    assert!(numbers.skip_first);
}

#[test]
fn page_boxes_agree_with_pdfium() {
    // the editor reads page boxes itself; they must match what PDFium draws
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../third_party/pdfium/linux-x64/lib/libpdfium.so");
    let Ok(pdfium) = Pdfium::start(Some(&path)) else {
        eprintln!("skipped: PDFium isn't fetched (node tools/fetch-pdfium.mjs)");
        return;
    };
    for name in ["sample.pdf", "chrome.pdf", "faded.pdf", "form.pdf", "photo.pdf", "scan.pdf", "table.pdf", "vertical.pdf", "owner-locked.pdf"] {
        let bytes = pdf::decrypt(&fixture(name), "").unwrap_or_else(|_| fixture(name));
        let ours = pdf::page_info(&bytes).unwrap();
        let doc = pdfium.open(bytes.into(), None).unwrap();
        assert_eq!(ours.len(), doc.page_count(), "{name}");
        for (i, info) in ours.iter().enumerate() {
            let g = doc.geometry(i).unwrap();
            assert_eq!(info.rotate, g.rotate, "{name} page {}", i + 1);
            let near = |a: f64, b: f64| (a - b).abs() < 0.01;
            assert!(
                near(info.view[0], g.view.x) && near(info.view[1], g.view.y) && near(info.width(), g.view.w) && near(info.height(), g.view.h),
                "{name} page {}: ours {:?}, PDFium's {:?}",
                i + 1,
                info.view,
                g.view
            );
        }
    }
}
