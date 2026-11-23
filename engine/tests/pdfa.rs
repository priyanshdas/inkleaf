// SPDX-License-Identifier: GPL-3.0-or-later
//! PDF/A: everything the archive standard asks for, with nothing on the page moving.

mod common;

use common::{fixture, liberation_dir, pdfium};
use inkleaf_engine::pdf::pdfa::to_pdfa;
use inkleaf_engine::pdfium::RenderRequest;
use lopdf::{dictionary, Object, Stream};

fn file(bytes: &[u8]) -> lopdf::Document {
    lopdf::Document::load_mem(bytes).unwrap()
}

#[test]
fn every_font_gets_embedded_and_nothing_moves() {
    let original = fixture("sample.pdf");
    let result = to_pdfa(&original, "Sample", &liberation_dir()).unwrap();
    assert!(result.fonts_embedded >= 3, "Helvetica, Helvetica-Bold and Times were only named: {}", result.fonts_embedded);
    assert!(result.warnings.is_empty(), "{:?}", result.warnings);

    let doc = file(&result.bytes);
    for o in doc.objects.values() {
        let Ok(d) = o.as_dict() else { continue };
        if d.get(b"Type").and_then(Object::as_name).is_ok_and(|t| t == b"Font") && d.get(b"Subtype").and_then(Object::as_name).is_ok_and(|s| s != b"Type0") {
            let fd = doc.get_dictionary(d.get(b"FontDescriptor").unwrap().as_reference().unwrap()).unwrap();
            assert!(fd.has(b"FontFile2") || fd.has(b"FontFile3") || fd.has(b"FontFile"), "{:?} has no font file", d.get(b"BaseFont"));
        }
    }

    // the same words, and the same look (Liberation has exactly the same widths)
    let before = pdfium().open(original.into(), None).unwrap();
    let after = pdfium().open(result.bytes.clone().into(), None).unwrap();
    assert_eq!(before.page_count(), after.page_count());
    for page in 0..before.page_count() {
        assert_eq!(before.text(page).unwrap().text(), after.text(page).unwrap().text());
        let (a, b) = (before.text(page).unwrap(), after.text(page).unwrap());
        // every letter starts where it did (its ink can differ a little: Liberation's
        // letters have the same widths as Courier's or Times', not the same shapes)
        for (x, y) in a.chars.iter().zip(&b.chars) {
            let moved = (x.origin[0] - y.origin[0]).hypot(x.origin[1] - y.origin[1]);
            assert!(moved < 0.01, "'{}' moved {moved} pt on page {}", x.ch, page + 1);
        }
    }
    let (pa, pb) = (before.render(RenderRequest::page(0, 1.0)).unwrap().unwrap(), after.render(RenderRequest::page(0, 1.0)).unwrap().unwrap());
    let ink = |p: &inkleaf_engine::pdfium::Bitmap| p.pixels.as_chunks::<4>().0.iter().filter(|c| c[0] < 128).count() as f64;
    assert!((ink(&pa) - ink(&pb)).abs() / ink(&pa) < 0.15, "about the same amount of ink: {} vs {}", ink(&pa), ink(&pb));
}

#[test]
fn the_archive_parts_are_there() {
    let result = to_pdfa(&fixture("sample.pdf"), "Sample", &liberation_dir()).unwrap();
    assert!(result.bytes.starts_with(b"%PDF-1.7"));
    let doc = file(&result.bytes);
    let catalog = doc.catalog().unwrap();
    let intents = catalog.get(b"OutputIntents").unwrap().as_array().unwrap();
    let intent = intents[0].as_dict().unwrap();
    assert_eq!(intent.get(b"S").unwrap().as_name().unwrap(), b"GTS_PDFA1");
    let metadata = doc.get_object(catalog.get(b"Metadata").unwrap().as_reference().unwrap()).unwrap().as_stream().unwrap();
    let xmp = String::from_utf8(metadata.content.clone()).unwrap();
    assert!(xmp.contains("<pdfaid:part>2</pdfaid:part>") && xmp.contains("<pdfaid:conformance>B</pdfaid:conformance>"));
    // the file's own title and author are kept, and repeated in the XMP
    assert!(xmp.contains("<dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">Inkleaf sample</rdf:li>"), "{xmp}");
    assert!(xmp.contains("<rdf:li>anonymous</rdf:li>"));
    let id = doc.trailer.get(b"ID").unwrap().as_array().unwrap();
    assert_eq!(id.len(), 2);
}

/// A page with JavaScript that runs on opening, a hidden comment without
/// a look of its own, and a file attached.
fn risky_pdf() -> Vec<u8> {
    let mut doc = lopdf::Document::with_version("1.7");
    let pages = doc.new_object_id();
    let note = doc.add_object(dictionary! {
        "Type" => "Annot", "Subtype" => "Text", "Rect" => vec![50.into(), 50.into(), 70.into(), 70.into()],
        "Contents" => Object::string_literal("hello"), "F" => 2,
    });
    let page = doc.add_object(dictionary! {
        "Type" => "Page", "Parent" => pages, "MediaBox" => vec![0.into(), 0.into(), 200.into(), 200.into()], "Annots" => vec![note.into()],
    });
    doc.objects.insert(pages, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1 }));
    let attached = doc.add_object(Stream::new(dictionary! { "Type" => "EmbeddedFile" }, b"secret".to_vec()));
    let spec = doc.add_object(dictionary! { "Type" => "Filespec", "F" => Object::string_literal("a.txt"), "EF" => dictionary! { "F" => attached } });
    let catalog = doc.add_object(dictionary! {
        "Type" => "Catalog", "Pages" => pages,
        "OpenAction" => dictionary! { "S" => "JavaScript", "JS" => Object::string_literal("app.alert('hi')") },
        "Names" => dictionary! { "EmbeddedFiles" => dictionary! { "Names" => vec![Object::string_literal("a.txt"), spec.into()] } },
    });
    doc.trailer.set("Root", catalog);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

#[test]
fn nothing_runs_and_nothing_hides() {
    let result = to_pdfa(&risky_pdf(), "Risky", &liberation_dir()).unwrap();
    assert!(result.warnings.iter().any(|w| w.contains("attached")), "{:?}", result.warnings);
    let doc = file(&result.bytes);
    let catalog = doc.catalog().unwrap();
    assert!(!catalog.has(b"OpenAction"), "the JavaScript should be gone");
    let names = catalog.get(b"Names").unwrap().as_dict().unwrap();
    assert!(!names.has(b"EmbeddedFiles"));
    let page = doc.get_dictionary(*doc.get_pages().get(&1).unwrap()).unwrap();
    let note = doc.get_dictionary(page.get(b"Annots").unwrap().as_array().unwrap()[0].as_reference().unwrap()).unwrap();
    assert_eq!(note.get(b"F").unwrap().as_i64().unwrap(), 4, "printed, not hidden");
    assert!(note.has(b"AP"), "the note gets a fixed look");

    // locked files have to be unlocked first
    assert!(to_pdfa(&fixture("password.pdf"), "x", &liberation_dir()).is_err());
}
