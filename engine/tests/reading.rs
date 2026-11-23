// SPDX-License-Identifier: GPL-3.0-or-later
//! Reading what's already in a file: its text as editable lines, search,
//! bookmarks, sticky notes and form fields.

mod common;

use common::{fixture, font_path, pdfium};
use inkleaf_engine::document::Document;
use inkleaf_engine::editor::Editor;
use inkleaf_engine::model::FontFamily;
use inkleaf_engine::runs::runs;
use lopdf::{dictionary, Object, Stream};

fn editor(name: &str) -> Editor {
    Editor::new(Document::open(fixture(name), name, None).unwrap(), pdfium())
}

#[test]
fn lines_of_text_with_their_style() {
    let pdf = pdfium().open(fixture("sample.pdf").into(), None).unwrap();
    let first = runs(&pdf.text(0).unwrap());
    let texts: Vec<&str> = first.iter().map(|r| r.text.as_str()).collect();
    assert_eq!(texts, ["Invoice number: INV-2041 for Hotel Aurora", "Guest: Priya Sharma, Room 304, three nights", "Total due: 18,450 rupees", "Text on a tinted background"]);
    assert_eq!((first[0].x, first[0].y, first[0].size), (72.0, 760.0, 14.0));
    assert_eq!(first[3].font, FontFamily::Serif);
    let second = runs(&pdf.text(1).unwrap());
    assert!(second[0].bold, "the heading is bold");
    // reportlab turned this line 30° counter-clockwise; it's one run, not twenty letters
    assert_eq!(second[1].text, "Slanted line of text");
    assert!((second[1].angle - 30.0).abs() < 0.5, "{}", second[1].angle);
}

#[test]
fn clicking_text_makes_a_ready_edit() {
    let mut e = editor("sample.pdf");
    let page = e.doc.pages()[0].id.clone();
    assert!(e.replacement_at(&page, 300.0, 100.0).unwrap().is_none(), "nothing to edit on empty paper");

    let r = e.replacement_at(&page, 100.0, 764.0).unwrap().expect("the invoice line");
    assert_eq!(r.original, "Invoice number: INV-2041 for Hotel Aurora");
    assert_eq!((r.style.size, r.style.color.as_str(), r.cover.color.as_str()), (14.0, "#000000", "#ffffff"));
    // the frame's top sits above the baseline, so the new words land where the old ones were
    assert!((r.y - (760.0 + 14.0 * 0.94)).abs() < 0.01);
    assert!(r.cover.x < 72.0 && r.cover.x + r.cover.w > 72.0 + 264.0);

    // on a tinted background, the cover takes the tint
    let tinted = e.replacement_at(&page, 120.0, 629.0).unwrap().unwrap();
    assert_eq!(tinted.original, "Text on a tinted background");
    assert_ne!(tinted.cover.color, "#ffffff", "the cover should match the tint");
    let (r, g, b) = (&tinted.cover.color[1..3], &tinted.cover.color[3..5], &tinted.cover.color[5..7]);
    assert!(u8::from_str_radix(b, 16).unwrap() > u8::from_str_radix(r, 16).unwrap(), "a bluish tint, got #{r}{g}{b}");

    // a turned line keeps its turn
    let page2 = e.doc.pages()[1].id.clone();
    let slanted = e.replacement_at(&page2, 330.0, 420.0).unwrap().expect("the slanted line");
    assert!((slanted.angle - 30.0).abs() < 0.5);
}

/// A PDF whose text is set in Liberation Sans, embedded whole (with its
/// Unicode character map), so it can be typed with again.
fn pdf_with_full_font() -> Vec<u8> {
    let mut doc = lopdf::Document::with_version("1.7");
    let pages = doc.new_object_id();
    let data = std::fs::read(font_path("LiberationSans-Regular.ttf")).unwrap();
    let face = ttf_parser::Face::parse(&data, 0).unwrap();
    // widths of the printable ASCII letters, in thousandths of the size
    let widths: Vec<Object> = (32u8..=126)
        .map(|c| {
            let glyph = face.glyph_index(char::from(c)).unwrap_or(ttf_parser::GlyphId(0));
            let advance = face.glyph_hor_advance(glyph).unwrap_or(0) as f64;
            Object::Integer((advance * 1000.0 / face.units_per_em() as f64).round() as i64)
        })
        .collect();
    let file = doc.add_object(Stream::new(dictionary! {}, data.clone()));
    let descriptor = doc.add_object(dictionary! {
        "Type" => "FontDescriptor", "FontName" => "LiberationSans", "Flags" => 32, "FontBBox" => vec![(-544).into(), (-303).into(), 1302.into(), 980.into()],
        "ItalicAngle" => 0, "Ascent" => 905, "Descent" => (-212), "CapHeight" => 729, "StemV" => 80, "FontFile2" => file,
    });
    let font = doc.add_object(dictionary! {
        "Type" => "Font", "Subtype" => "TrueType", "BaseFont" => "LiberationSans", "FirstChar" => 32, "LastChar" => 126,
        "Widths" => widths, "FontDescriptor" => descriptor, "Encoding" => "WinAnsiEncoding",
    });
    let content = doc.add_object(Stream::new(dictionary! {}, b"BT /F1 18 Tf 72 700 Td (Liberation all the way) Tj ET".to_vec()));
    let page = doc.add_object(dictionary! {
        "Type" => "Page", "Parent" => pages, "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Contents" => content, "Resources" => dictionary! { "Font" => dictionary! { "F1" => font } },
    });
    doc.objects.insert(pages, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1 }));
    let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages });
    doc.trailer.set("Root", catalog);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

#[test]
fn the_files_own_font_is_reused_when_its_safe() {
    let mut e = Editor::new(Document::open(pdf_with_full_font(), "liberation.pdf", None).unwrap(), pdfium());
    let page = e.doc.pages()[0].id.clone();
    let r = e.replacement_at(&page, 100.0, 704.0).unwrap().expect("the line");
    assert_eq!(r.original, "Liberation all the way");
    let family = r.style.family.clone().expect("the embedded font should be offered");
    assert!(family.starts_with("doc:"), "{family}");
    let listed = inkleaf_engine::text::fonts::families();
    assert!(listed.iter().any(|f| f.key == family && f.name.contains("Liberation")), "and listed by its own name");

    // reportlab's subset fonts in sample.pdf have no Unicode map: not offered
    let mut sample = editor("sample.pdf");
    let first = sample.doc.pages()[0].id.clone();
    let guest = sample.replacement_at(&first, 100.0, 724.0).unwrap().unwrap();
    assert!(guest.style.family.is_none(), "a subset font can't be typed with safely");
}

#[test]
fn search_finds_words_across_pages_and_lines() {
    let mut e = editor("sample.pdf");
    let pages: Vec<String> = e.doc.pages().iter().map(|p| p.id.clone()).collect();
    let found = e.find("priya", false).unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].page_id, pages[0]);
    // the outline sits around the word on its line (y 720)
    let quad = found[0].quads[0];
    assert!(quad[0][1] > 720.0 && quad[3][1] < 720.0, "{quad:?}");
    assert!(quad[1][0] - quad[0][0] > 20.0, "about as wide as the word");
    assert!(e.find("priya", true).unwrap().is_empty(), "match case");
    assert_eq!(e.find("Priya", true).unwrap().len(), 1);
    // a phrase that runs from one line onto the next: two outlines
    let across = e.find("nights Total", false).unwrap();
    assert_eq!(across.len(), 1);
    assert_eq!(across[0].quads.len(), 2);
    // and the turned line on page two
    let slanted = e.find("line of", false).unwrap();
    assert_eq!(slanted[0].page_id, pages[1]);
    let q = slanted[0].quads[0];
    assert!(q[1][1] > q[0][1] + 5.0, "the outline turns with the text: {q:?}");
    assert!(e.find("   ", false).unwrap().is_empty());
}

/// Two pages with bookmarks: one by page, one by a named destination with a child.
fn pdf_with_bookmarks() -> Vec<u8> {
    let mut doc = lopdf::Document::with_version("1.7");
    let pages = doc.new_object_id();
    let page = |doc: &mut lopdf::Document| {
        doc.add_object(dictionary! { "Type" => "Page", "Parent" => pages, "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()] })
    };
    let (first, second) = (page(&mut doc), page(&mut doc));
    doc.objects.insert(pages, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![first.into(), second.into()], "Count" => 2 }));
    let outlines = doc.new_object_id();
    let (a, b, child) = (doc.new_object_id(), doc.new_object_id(), doc.new_object_id());
    doc.objects.insert(a, Object::Dictionary(dictionary! {
        "Title" => Object::string_literal("Introduction"), "Parent" => outlines, "Next" => b,
        "Dest" => vec![first.into(), "Fit".into()],
    }));
    let goto = dictionary! { "S" => "GoTo", "D" => Object::string_literal("chapter-two") };
    doc.objects.insert(b, Object::Dictionary(dictionary! {
        "Title" => Object::string_literal("Chapter two"), "Parent" => outlines, "Prev" => a, "A" => goto,
        "First" => child, "Last" => child, "Count" => 1,
    }));
    doc.objects.insert(child, Object::Dictionary(dictionary! { "Title" => Object::string_literal("Nowhere"), "Parent" => b }));
    doc.objects.insert(outlines, Object::Dictionary(dictionary! { "Type" => "Outlines", "First" => a, "Last" => b, "Count" => 3 }));
    let dests = dictionary! { "Names" => vec![Object::string_literal("chapter-two"), Object::Array(vec![second.into(), "Fit".into()])] };
    let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages, "Outlines" => outlines, "Names" => dictionary! { "Dests" => dests } });
    doc.trailer.set("Root", catalog);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

#[test]
fn the_files_bookmarks() {
    let e = Editor::new(Document::open(pdf_with_bookmarks(), "book.pdf", None).unwrap(), pdfium());
    let pages: Vec<String> = e.doc.pages().iter().map(|p| p.id.clone()).collect();
    let marks = e.file_bookmarks().unwrap();
    assert_eq!(marks.len(), 2);
    assert_eq!((marks[0].title.as_str(), marks[0].page_id.as_deref()), ("Introduction", Some(pages[0].as_str())));
    assert_eq!(marks[1].page_id.as_deref(), Some(pages[1].as_str()), "found through the named destination");
    assert_eq!(marks[1].children[0].title, "Nowhere");
    assert!(marks[1].children[0].page_id.is_none());
    assert!(editor("sample.pdf").file_bookmarks().unwrap().is_empty());
}

#[test]
fn sticky_notes_come_back_in() {
    // save a note with the engine, then open the result fresh
    let mut doc = Document::open(fixture("sample.pdf"), "sample.pdf", None).unwrap();
    let page = doc.pages()[1].id.clone();
    let note = inkleaf_engine::model::Note {
        id: "n".into(), x: 100.0, y: 500.0, w: 20.0, h: 20.0, text: "बिल दोबारा देखें".into(),
        color: "#4ea8de".into(), author: "Priyansh".into(), created: 1_795_405_265_000.0,
    };
    doc.add_annot(&page, inkleaf_engine::model::Annot::Note(note));
    let saved = inkleaf_engine::export::export(&doc, None).unwrap().bytes;

    let mut e = Editor::new(Document::open(saved, "noted.pdf", None).unwrap(), pdfium());
    assert_eq!(e.adopt_notes().unwrap(), 1);
    assert!(!e.doc.is_dirty() && !e.doc.can_undo(), "reading notes in isn't an edit");
    let page = e.doc.pages()[1].id.clone();
    let inkleaf_engine::model::Annot::Note(n) = &e.doc.annots(&page)[0] else { panic!("expected a note") };
    assert_eq!((n.text.as_str(), n.author.as_str(), n.color.as_str()), ("बिल दोबारा देखें", "Priyansh", "#4ea8de"));
    assert_eq!((n.x, n.y, n.created), (100.0, 500.0, 1_795_405_265_000.0));
}

#[test]
fn form_widgets_for_the_form_layer() {
    let e = editor("form.pdf");
    let page = e.doc.pages()[0].id.clone();
    let widgets = e.form_widgets().unwrap();
    let names: Vec<&str> = widgets.iter().map(|(_, w)| w.name.as_str()).collect();
    assert_eq!(names, ["guest_name", "nights", "breakfast", "room_type", "payment", "payment"], "top to bottom");
    assert!(widgets.iter().all(|(p, _)| *p == page));
    let get = |n: &str| widgets.iter().find(|(_, w)| w.name == n).unwrap().1.clone();
    use inkleaf_engine::read::WidgetKind;
    assert_eq!(get("guest_name").kind, WidgetKind::Text);
    assert_eq!(get("guest_name").rect, [160.0, 732.0, 410.0, 752.0]);
    assert_eq!(get("breakfast").kind, WidgetKind::Checkbox);
    let room = get("room_type");
    assert_eq!((room.kind, room.value.as_deref()), (WidgetKind::Dropdown, Some("Standard")));
    assert_eq!(room.options.iter().map(|o| o.0.as_str()).collect::<Vec<_>>(), ["Standard", "Deluxe", "Suite"]);
    let payments: Vec<_> = widgets.iter().filter(|(_, w)| w.name == "payment").map(|(_, w)| w.on_value.clone().unwrap()).collect();
    assert_eq!(payments, ["card", "cash"]);
    assert_eq!(get("payment").value.as_deref(), Some("card"));
}
