// SPDX-License-Identifier: GPL-3.0-or-later
// A file saved in steps keeps a /Prev pointer to its earlier index. Saving it
// whole must drop that pointer, or InkLeaf can't open its own saved file
// (found 7 Dec 2026 with a phone scan).

mod common;

#[test]
fn a_saved_file_opens_again_even_when_the_original_had_prev() {
    let bytes = common::fixture("sample.pdf");
    let mut doc = lopdf::Document::load_mem(&bytes).unwrap();
    // what the phone scanner's file had in its trailer
    doc.trailer.set("Prev", 0);
    let mut written = Vec::new();
    doc.save_to(&mut written).unwrap();

    let editor = inkleaf_engine::document::Document::open(written, "scan.pdf", None).expect("the original opens");
    let saved = inkleaf_engine::export::export(&editor, None).expect("it saves").bytes;
    assert!(!String::from_utf8_lossy(&saved).contains("/Prev"), "the stale pointer is gone");
    inkleaf_engine::document::Document::open(saved, "scan.pdf", None).expect("and the saved file opens again");
}

#[test]
fn a_file_already_saved_with_a_dangling_prev_still_opens() {
    // what InkLeaf 4.0 wrote before the fix: a whole file whose trailer says /Prev 0
    let bytes = common::fixture("sample.pdf");
    let mut doc = lopdf::Document::load_mem(&bytes).unwrap();
    doc.trailer.set("Prev", 0);
    let mut written = Vec::new();
    doc.save_with_options(&mut written, lopdf::SaveOptions::builder().use_object_streams(true).use_xref_streams(true).build())
        .unwrap();
    assert!(lopdf::Document::load_mem(&written).is_err(), "lopdf on its own can't read it");
    let editor = inkleaf_engine::document::Document::open(written, "scan.pdf", None).expect("InkLeaf opens it anyway");
    assert!(!editor.pages().is_empty());
}
