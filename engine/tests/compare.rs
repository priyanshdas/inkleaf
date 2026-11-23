// SPDX-License-Identifier: GPL-3.0-or-later
//! Comparing two versions of a PDF word by word.

mod common;

use common::{fixture, pdfium};
use inkleaf_engine::compare::compare;
use inkleaf_engine::document::Document;
use inkleaf_engine::editor::Editor;
use inkleaf_engine::export::export;
use inkleaf_engine::model::Annot;

#[test]
fn finds_what_changed_and_where() {
    // the second version: one word edited, a page dropped
    let original = fixture("sample.pdf");
    let mut e = Editor::new(Document::open(original.clone(), "sample.pdf", None).unwrap(), pdfium());
    let first = e.doc.pages()[0].id.clone();
    let mut edit = e.replacement_at(&first, 100.0, 764.0).unwrap().unwrap();
    edit.style.text = edit.style.text.replace("Invoice", "Bill");
    e.doc.add_annot(&first, Annot::Replace(edit));
    let third = e.doc.pages()[2].id.clone();
    e.doc.delete_pages(&[&third]).unwrap();
    let second = export(&e.doc, None).unwrap().bytes;

    let changes = compare(&pdfium(), &original, &second).unwrap();
    let said = |c: &inkleaf_engine::compare::Change| {
        let words = |list: &[inkleaf_engine::compare::Word]| list.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ");
        (words(&c.removed), words(&c.added))
    };
    let summary: Vec<(String, String)> = changes.iter().map(said).collect();
    assert_eq!(summary[0], ("Invoice".to_string(), "Bill".to_string()), "just the one word: {summary:?}");
    // the last page's words are all gone
    let gone: String = changes.iter().flat_map(|c| &c.removed).filter(|w| w.page == 2).map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ");
    assert!(gone.contains("Third page"), "{gone}");
    // each word knows where it is: "Invoice" on page 1, near the top
    let invoice = &changes[0].removed[0];
    assert_eq!(invoice.page, 0);
    assert!(invoice.quad[0][1] > 760.0 && invoice.quad[3][1] < 760.0, "{:?}", invoice.quad);

    assert!(compare(&pdfium(), &original, &original).unwrap().is_empty(), "a file matches itself");
}
