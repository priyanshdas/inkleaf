// SPDX-License-Identifier: GPL-3.0-or-later
//! Forms: filling in a PDF's own fields, adding new ones, and keeping the
//! form in step when pages are deleted or extracted.

mod common;

use common::{fixture, pdfium, register_fonts};
use inkleaf_engine::document::Document;
use inkleaf_engine::export::export;
use inkleaf_engine::model::{Annot, Field, FieldKind, FormValue};
use inkleaf_engine::pdfium::{Bitmap, PdfDocument, RenderRequest};
use lopdf::{Dictionary, Object};

fn form_doc() -> Document {
    Document::open(fixture("form.pdf"), "form.pdf", None).unwrap()
}

/// The saved file, read back with lopdf, and its form fields by name.
struct Saved {
    file: lopdf::Document,
    bytes: Vec<u8>,
    warnings: Vec<String>,
}

impl Saved {
    fn of(doc: &Document, pages: Option<&[String]>) -> Saved {
        let out = export(doc, pages).unwrap();
        Saved { file: lopdf::Document::load_mem(&out.bytes).unwrap(), bytes: out.bytes, warnings: out.warnings }
    }

    fn form(&self) -> Option<Dictionary> {
        let form = self.file.catalog().ok()?.get(b"AcroForm").ok()?;
        match form {
            Object::Reference(r) => self.file.get_dictionary(*r).ok().cloned(),
            Object::Dictionary(d) => Some(d.clone()),
            _ => None,
        }
    }

    /// Top-level fields by name.
    fn fields(&self) -> Vec<(String, Dictionary)> {
        let Some(form) = self.form() else { return Vec::new() };
        let Ok(Object::Array(list)) = form.get(b"Fields") else { return Vec::new() };
        list.iter()
            .filter_map(|f| self.file.get_dictionary(f.as_reference().ok()?).ok())
            .map(|d| (text(d.get(b"T").unwrap()), d.clone()))
            .collect()
    }

    fn field(&self, name: &str) -> Dictionary {
        self.fields().into_iter().find(|(n, _)| n == name).unwrap_or_else(|| panic!("no field {name}")).1
    }

    fn pdf(&self) -> PdfDocument {
        pdfium().open(self.bytes.clone().into(), None).unwrap()
    }
}

fn text(o: &Object) -> String {
    let Object::String(bytes, _) = o else { panic!("not text: {o:?}") };
    if bytes.starts_with(&[0xFE, 0xFF]) {
        String::from_utf16(&bytes[2..].chunks(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect::<Vec<_>>()).unwrap()
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

fn name(o: &Object) -> String {
    String::from_utf8_lossy(o.as_name().unwrap()).into_owned()
}

/// How many dark pixels are inside a box of user space on page 1.
fn dark_inside(pdf: &PdfDocument, picture: &Bitmap, x0: f64, y0: f64, x1: f64, y1: f64) -> usize {
    let g = pdf.geometry(0).unwrap();
    let top = g.view.y + g.view.h;
    let mut n = 0;
    for py in (top - y1) as u32 + 2..(top - y0) as u32 - 2 {
        for px in (x0 - g.view.x) as u32 + 2..(x1 - g.view.x) as u32 - 2 {
            let i = ((py * picture.width + px) * 4) as usize;
            if picture.pixels[i] < 110 && picture.pixels[i + 1] < 110 && picture.pixels[i + 2] < 110 {
                n += 1;
            }
        }
    }
    n
}

#[test]
fn filling_in_every_kind_of_field() {
    register_fonts();
    let mut doc = form_doc();

    doc.set_form("guest_name", FormValue::Text("प्रिया Sharma".into()));
    doc.set_form("nights", FormValue::Text("3".into()));
    doc.set_form("breakfast", FormValue::Checked(true));
    doc.set_form("room_type", FormValue::Text("Deluxe".into()));
    doc.set_form("payment", FormValue::Text("cash".into()));
    doc.commit();
    let saved = Saved::of(&doc, None);
    assert!(saved.warnings.is_empty(), "{:?}", saved.warnings);

    assert_eq!(text(saved.field("guest_name").get(b"V").unwrap()), "प्रिया Sharma");
    assert_eq!(text(saved.field("nights").get(b"V").unwrap()), "3");
    assert_eq!(name(saved.field("breakfast").get(b"V").unwrap()), "Yes");
    assert_eq!(name(saved.field("breakfast").get(b"AS").unwrap()), "Yes");
    assert_eq!(text(saved.field("room_type").get(b"V").unwrap()), "Deluxe");
    let payment = saved.field("payment");
    assert_eq!(name(payment.get(b"V").unwrap()), "cash");
    let states: Vec<String> = payment
        .get(b"Kids")
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .map(|k| name(saved.file.get_dictionary(k.as_reference().unwrap()).unwrap().get(b"AS").unwrap()))
        .collect();
    assert_eq!(states, ["Off", "cash"], "card off, cash on");

    // and the values show: the name box and the nights box have ink in them
    let pdf = saved.pdf();
    let filled = pdf.render(RenderRequest::page(0, 1.0)).unwrap().unwrap();
    assert!(dark_inside(&pdf, &filled, 160.0, 732.0, 410.0, 752.0) > 100, "the name should be drawn in its box");
    assert!(dark_inside(&pdf, &filled, 160.0, 692.0, 220.0, 712.0) > 10, "the number of nights too");
}

#[test]
fn mistakes_become_warnings() {
    let mut doc = form_doc();
    doc.set_form("no_such_field", FormValue::Text("x".into()));
    doc.set_form("payment", FormValue::Text("cheque".into()));
    let saved = Saved::of(&doc, None);
    assert!(saved.warnings.iter().any(|w| w.contains("no_such_field")), "{:?}", saved.warnings);
    assert!(saved.warnings.iter().any(|w| w.contains("payment") && w.contains("cheque")), "{:?}", saved.warnings);
    // the choice that couldn't be made leaves the field as it was
    assert_eq!(name(saved.field("payment").get(b"V").unwrap()), "card");
}

fn field(id: &str, name: &str, kind: FieldKind, x: f64, y: f64) -> Annot {
    Annot::Field(Field {
        id: id.into(),
        x,
        y,
        w: 160.0,
        h: if kind == FieldKind::Multiline { 60.0 } else { 22.0 },
        kind,
        name: name.into(),
        options: vec!["Small".into(), " Large ".into(), "".into()],
        required: kind == FieldKind::Text,
        angle: 0.0,
    })
}

#[test]
fn new_fields_become_real_fillable_ones() {
    let mut doc = Document::open(fixture("sample.pdf"), "sample.pdf", None).unwrap();
    let page = doc.pages()[1].id.clone();
    doc.add_annot(&page, field("a", "Full name", FieldKind::Text, 72.0, 600.0));
    doc.add_annot(&page, field("b", "Notes", FieldKind::Multiline, 72.0, 500.0));
    doc.add_annot(&page, field("c", "Agree", FieldKind::Checkbox, 72.0, 450.0));
    doc.add_annot(&page, field("d", "Size", FieldKind::Dropdown, 72.0, 400.0));
    doc.add_annot(&page, field("e", "Full name", FieldKind::Text, 72.0, 350.0));
    let saved = Saved::of(&doc, None);
    assert!(saved.warnings.iter().any(|w| w.contains("Full name 2")), "{:?}", saved.warnings);

    let names: Vec<String> = saved.fields().into_iter().map(|(n, _)| n).collect();
    assert_eq!(names, ["Full name", "Notes", "Agree", "Size", "Full name 2"]);
    let full = saved.field("Full name");
    assert_eq!(name(full.get(b"FT").unwrap()), "Tx");
    assert_eq!(full.get(b"Ff").unwrap().as_i64().unwrap() & 2, 2, "required");
    assert_eq!(saved.field("Notes").get(b"Ff").unwrap().as_i64().unwrap() & 4096, 4096, "multi-line");
    let size = saved.field("Size");
    assert_eq!(size.get(b"Ff").unwrap().as_i64().unwrap() & (1 << 17), 1 << 17, "a dropdown");
    let options: Vec<String> = size.get(b"Opt").unwrap().as_array().unwrap().iter().map(text).collect();
    assert_eq!(options, ["Small", "Large"], "trimmed, empty ones dropped");
    let agree = saved.field("Agree");
    assert_eq!(name(agree.get(b"FT").unwrap()), "Btn");
    let normal = agree.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_dict().unwrap();
    assert!(normal.has(b"Yes") && normal.has(b"Off"), "ticked and unticked looks");

    // each one shows as a white box with a grey border on page 2
    let pdf = saved.pdf();
    let picture = pdf.render(RenderRequest::page(1, 1.0)).unwrap().unwrap();
    let g = pdf.geometry(1).unwrap();
    let edge = ((72.0 + 80.0 - g.view.x) as u32, (g.view.y + g.view.h - 600.5) as u32);
    let i = ((edge.1 * picture.width + edge.0) * 4) as usize;
    let (r, gg, b) = (picture.pixels[i + 2], picture.pixels[i + 1], picture.pixels[i]);
    assert!(r < 200 && gg < 210 && b < 205 && r > 100, "grey border: {:?}", (r, gg, b));
}

#[test]
fn deleting_the_forms_page_takes_its_fields_and_values_with_it() {
    let mut doc = form_doc();
    let src = doc.add_source(fixture("sample.pdf"), "sample.pdf").unwrap();
    doc.insert_pages(1, &[(src, 0)], None);
    doc.set_form("guest_name", FormValue::Text("Confidential Guest".into()));
    let form_page = doc.pages()[0].id.clone();
    doc.delete_pages(&[&form_page]).unwrap();
    let saved = Saved::of(&doc, None);
    assert!(saved.fields().is_empty(), "no fields should be left: {:?}", saved.fields().iter().map(|f| &f.0).collect::<Vec<_>>());
    let all_text: String = saved.file.objects.values().filter_map(|o| match o {
        Object::String(..) => Some(text(o)),
        _ => None,
    }).collect();
    assert!(!all_text.contains("Confidential Guest"), "the typed value should be gone too");
}

#[test]
fn extracting_the_forms_page_keeps_a_working_form() {
    let mut doc = form_doc();
    let src = doc.add_source(fixture("sample.pdf"), "sample.pdf").unwrap();
    doc.insert_pages(1, &[(src, 0)], None);
    doc.set_form("nights", FormValue::Text("5".into()));
    let page = doc.pages()[0].id.clone();
    let saved = Saved::of(&doc, Some(std::slice::from_ref(&page)));
    let names: Vec<String> = saved.fields().into_iter().map(|(n, _)| n).collect();
    for wanted in ["guest_name", "nights", "breakfast", "room_type", "payment"] {
        assert!(names.contains(&wanted.to_string()), "{wanted} missing from {names:?}");
    }
    assert_eq!(text(saved.field("nights").get(b"V").unwrap()), "5");
}

/// Not a check: writes the filled-in form, with new fields added, to target/form.ppm.
#[test]
#[ignore]
fn look() {
    register_fonts();
    let mut doc = form_doc();
    doc.set_form("guest_name", FormValue::Text("प्रिया Sharma".into()));
    doc.set_form("nights", FormValue::Text("3".into()));
    doc.set_form("breakfast", FormValue::Checked(true));
    doc.set_form("room_type", FormValue::Text("Deluxe".into()));
    doc.set_form("payment", FormValue::Text("cash".into()));
    let page = doc.pages()[0].id.clone();
    doc.add_annot(&page, field("a", "Email", FieldKind::Text, 160.0, 520.0));
    doc.add_annot(&page, field("b", "Notes", FieldKind::Multiline, 160.0, 440.0));
    doc.add_annot(&page, field("c", "Agree", FieldKind::Checkbox, 160.0, 400.0));
    doc.add_annot(&page, field("d", "Size", FieldKind::Dropdown, 160.0, 360.0));
    let saved = Saved::of(&doc, None);
    println!("warnings: {:?}", saved.warnings);
    let pdf = saved.pdf();
    let p = pdf.render(RenderRequest::page(0, 1.4)).unwrap().unwrap();
    let mut ppm = format!("P6\n{} {}\n255\n", p.width, p.height).into_bytes();
    p.pixels.as_chunks::<4>().0.iter().for_each(|c| ppm.extend_from_slice(&[c[2], c[1], c[0]]));
    std::fs::write(concat!(env!("CARGO_MANIFEST_DIR"), "/../target/form.ppm"), ppm).unwrap();
}
