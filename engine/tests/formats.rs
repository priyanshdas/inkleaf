// SPDX-License-Identifier: GPL-3.0-or-later
//! PDF to Word, Excel, PowerPoint, Markdown, HTML and text. The structure
//! was checked against 3.x's own pdf-structure.ts run on the same files, and
//! the Office files opened in LibreOffice and python-docx/openpyxl/python-pptx.

mod common;

use common::{fixture, pdfium};
use inkleaf_engine::convert::{to_pdf, ToPdf};
use inkleaf_engine::formats::*;
use std::io::Read;

fn structure(name: &str) -> Vec<PageStructure> {
    let pdf = pdfium().open(fixture(name).into(), None).unwrap();
    document_structure(&pdf, &mut |_, _| true).unwrap()
}

fn part(file: &[u8], name: &str) -> String {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(file.to_vec())).unwrap();
    let mut text = String::new();
    zip.by_name(name).unwrap_or_else(|_| panic!("no {name}")).read_to_string(&mut text).unwrap();
    text
}

#[test]
fn markdown_and_text_as_3x_writes_them() {
    let pages = structure("sample.pdf");
    // exactly what 3.x made of this file
    assert_eq!(
        to_markdown(&pages),
        "Invoice number: INV-2041 for Hotel Aurora\n\nGuest: Priya Sharma, Room 304, three nights Total due: 18,450 rupees\n\nText on a tinted background\n\n---\n\n*[Page 2 is a picture]*\n\n---\n\nThird page in Courier\n"
    );
    assert!(to_text(&pages).contains("[picture]\n\n--- page 2 ---"));
    let html = to_html(&pages, "Sample <1>");
    assert!(html.contains("<title>Sample &lt;1&gt;</title>") && html.contains("<img src=\"data:image/jpeg;base64,/9j/"));
    assert!(html.contains("<p><code>Third page in Courier</code></p>"));

    let book = to_markdown(&structure("office/handbook.pdf"));
    assert!(book.starts_with("# Kitchen handbook\n\n**Opening checks**\n\nCheck the *walk-in fridge* before ***every*** shift."), "{book}");
    assert!(book.contains("• Temperature log"), "Word's symbol-font bullets become plain bullets");
}

#[test]
fn tables_find_their_columns() {
    let pdf = pdfium().open(fixture("table.pdf").into(), None).unwrap();
    let (list, _, _) = pieces(&pdf, 0).unwrap();
    assert_eq!(
        page_table(&to_lines(&list)),
        [["Item", "Qty", "Amount"], ["Room night", "3", "25,500"], ["Breakfast", "3", "1,800"], ["Laundry", "1", "450"]]
    );
    for (text, number) in [("1,234.50", Some(1234.5)), ("₹ 18,450", Some(18450.0)), ("12%", Some(0.12)), ("(300)", Some(-300.0)), ("-4", Some(-4.0)), ("3 nights", None), ("1.2.3", None), ("", None)] {
        assert_eq!(as_number(text), number, "{text}");
    }
}

#[test]
fn excel_has_numbers_it_can_add_up() {
    let pdf = pdfium().open(fixture("table.pdf").into(), None).unwrap();
    let book = pdf_to_excel(&pdf, &mut |_, _| true).unwrap();
    assert!(part(&book, "xl/workbook.xml").contains("<sheet name=\"Page 1\" sheetId=\"1\""));
    let sheet = part(&book, "xl/worksheets/sheet1.xml");
    assert!(sheet.contains("<c r=\"C2\"><v>25500</v></c>"), "25,500 is a number");
    assert!(sheet.contains("<c r=\"A2\" t=\"inlineStr\"><is><t xml:space=\"preserve\">Room night</t></is></c>"));
    assert!(sheet.contains("<col min=\"1\" max=\"1\" width=\"12\" customWidth=\"1\"/>"), "sized to \"Room night\"");
}

#[test]
fn word_keeps_headings_paragraphs_and_scans() {
    let book = pdf_to_word(&structure("office/handbook.pdf"), "Handbook").unwrap();
    let document = part(&book, "word/document.xml");
    assert!(document.contains("<w:pStyle w:val=\"Heading1\"/>"));
    assert!(document.contains("<w:b/><w:bCs/><w:i/><w:iCs/>"), "bold italic kept");
    assert!(part(&book, "docProps/core.xml").contains("<dc:title>Handbook</dc:title>"));
    // the engine's own Word reader reads it back
    let ToPdf::Html { html, .. } = to_pdf("handbook.docx", &book, None).unwrap() else { panic!() };
    assert!(html.contains("<h1>Kitchen handbook</h1><p><strong>Opening checks</strong></p>") && html.contains("<em> walk-in fridge</em>"), "{html}");

    // a scan becomes a picture, sized to the page, after a page break
    let scans = pdf_to_word(&structure("scan.pdf"), "Scan").unwrap();
    assert!(part(&scans, "word/document.xml").contains("<a:blip r:embed=\"rIdImg1\"/>"));
    let samples = pdf_to_word(&structure("sample.pdf"), "Sample").unwrap();
    assert_eq!(part(&samples, "word/document.xml").matches("<w:br w:type=\"page\"/>").count(), 2);
}

#[test]
fn powerpoint_shows_each_page_with_its_text_in_the_notes() {
    let pdf = pdfium().open(fixture("sample.pdf").into(), None).unwrap();
    let mut seen = Vec::new();
    let deck = pdf_to_powerpoint(&pdf, "Sample", &mut |done, total| {
        seen.push((done, total));
        true
    })
    .unwrap();
    assert_eq!(seen.last(), Some(&(3, 3)));
    let presentation = part(&deck, "ppt/presentation.xml");
    assert_eq!(presentation.matches("<p:sldId ").count(), 3);
    assert!(presentation.contains("<p:sldSz cx=\"7560000\" cy=\"10692000\"/>"), "the first page's size: {presentation}");
    assert!(part(&deck, "ppt/notesSlides/notesSlide1.xml").contains("<a:t>Invoice number: INV-2041 for Hotel Aurora</a:t>"));
    assert!(part(&deck, "ppt/slides/slide2.xml").contains("<a:blip r:embed=\"rId2\"/>"));
    // stopping part-way is an error, not half a file
    assert!(pdf_to_powerpoint(&pdf, "Sample", &mut |done, _| done < 1).is_err());
}
