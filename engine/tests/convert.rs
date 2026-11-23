// SPDX-License-Identifier: GPL-3.0-or-later
//! Other files to PDF. The built-in converters' HTML was checked against
//! what 3.x made of the same files (mammoth, ExcelJS, 3.x's pptx.ts), and
//! printed with Chrome to look at.

mod common;

use common::{fixture, pdfium};
use inkleaf_engine::convert::{find_office, parse_csv, to_pdf, Office, ToPdf};

fn html(name: &str) -> (String, inkleaf_engine::convert::HtmlPage, Vec<&'static str>) {
    match to_pdf(name, &fixture(&format!("office/{name}")), None).unwrap() {
        ToPdf::Html { html, page, notes } => (html, page, notes.iter().map(|n| n.code).collect()),
        ToPdf::Pdf { .. } => panic!("{name} should give HTML without LibreOffice"),
    }
}

#[test]
fn word_files_keep_their_structure() {
    let (letter, page, notes) = html("letter.docx");
    assert!(letter.contains("<h1>Guest welcome letter</h1><p>Dear Ms. Kavya Rao, thank you for choosing <strong>Grand Hotel Aurora</strong>. Breakfast is served from 7 am.</p><table><tr><td><p>Room</p></td>"));
    assert_eq!(notes, ["built-in"]);
    assert!(page.offline && page.width.is_none(), "A4, with nothing loaded from outside");

    let (book, _, notes) = html("handbook.docx");
    for part in [
        "<h1>Kitchen handbook</h1>",
        "before <strong><em>every</em></strong> shift",
        "<ul><li>Temperature log</li>",
        "<ol><li>Prep onions</li><li>Prep garlic</li></ol>",
        "<a href=\"https://example.org/haccp\">the HACCP guide</a> for H<sub>2</sub>O",
        "<img src=\"data:image/png;base64,",
        "<td colspan=\"2\"><p>Station</p></td>",
        "<td rowspan=\"2\"><p>Grill</p></td>",
    ] {
        assert!(book.contains(part), "missing {part}");
    }
    assert_eq!(notes, ["built-in", "simplified"], "its unusual quote style is noted");
}

#[test]
fn spreadsheets_become_tables() {
    let (sheet, page, _) = html("occupancy.xlsx");
    assert!(sheet.contains("<h2>March</h2><table><tr><td style=\"font-weight:700\">Date</td>"));
    assert!(sheet.contains("<td style=\"text-align:right\">351000</td>"), "numbers line up right");
    assert!(!page.landscape);

    let (stock, page, _) = html("stock.xlsx");
    assert!(stock.contains("<td style=\"text-align:center\">Order Friday</td>") && stock.contains("background:#FFF2CC"));
    assert!(stock.contains("Check &amp; sign") && stock.contains(">true</td>"));
    assert!(!stock.contains("secret"), "hidden sheets stay hidden");
    assert!(stock.contains("<h2>Wide</h2>") && page.landscape, "a sheet wider than 7 columns prints landscape");
}

#[test]
fn slides_keep_their_layout() {
    let (deck, page, _) = html("review.pptx");
    assert_eq!((page.width, page.height, page.margin), (Some(10.0), Some(7.5), Some(0.0)));
    assert!(deck.contains("@page { size: 720pt 540pt; margin: 0; }"));
    assert!(deck.contains("<span style=\"font-size:40pt\">Quarterly review</span>"));
    assert!(deck.contains("<span class=\"bu\">•</span><span style=\"font-size:22pt\">Occupancy up to 81 percent</span>"));
    assert_eq!(deck.matches("<section class=\"slide\"").count(), 2);

    let (menu, _, _) = html("menu.pptx");
    assert!(menu.contains("background:rgb(255,248,231)"), "the slide's own background");
    assert!(menu.contains("border-radius:50%") && menu.contains("font-weight:700\">New!"), "an ellipse with bold text");
    assert!(menu.contains("<img class=\"sp\" src=\"data:image/png;base64,"));
    assert!(menu.contains("Grouped one") && menu.contains("font-style:italic;color:rgb(170,0,0)\">Dal"));
}

#[test]
fn text_csv_and_markdown() {
    let (csv, _, notes) = html("rates.csv");
    assert!(csv.contains("<tr><th>Room</th><th>Rate</th><th>Breakfast</th></tr><tr><td>Deluxe</td>"));
    assert!(csv.contains("<td>14,000</td>"), "a quoted comma stays in its cell");
    assert!(notes.is_empty());
    assert_eq!(parse_csv("a;b\r\n\"say \"\"hi\"\"\";2\n\n"), [vec!["a", "b"], vec!["say \"hi\"", "2"]], "semicolons, quotes, blank lines");
    assert_eq!(parse_csv("a\tb\n1\t2"), [vec!["a", "b"], vec!["1", "2"]]);

    let (md, _, _) = html("notes.md");
    assert!(md.contains("<h1>Housekeeping notes</h1>") && md.contains("<li>Change towels <strong>daily</strong></li>"));
    let raw = match to_pdf("x.md", b"Hi <script>alert(1)</script> see www.inkleaf.app", None).unwrap() {
        ToPdf::Html { html, .. } => html,
        _ => unreachable!(),
    };
    assert!(raw.contains("&lt;script&gt;") && !raw.contains("<script>"), "HTML inside Markdown is shown, not run");
    assert!(raw.contains("<a href=\"http://www.inkleaf.app\">www.inkleaf.app</a>"));

    let text = match to_pdf("x.txt", "\u{feff}line <one>\nline two".as_bytes(), None).unwrap() {
        ToPdf::Html { html, .. } => html,
        _ => unreachable!(),
    };
    assert!(text.contains("<pre>line &lt;one&gt;\nline two</pre>"));
    match to_pdf("page.html", b"<p>hi</p>", None).unwrap() {
        ToPdf::Html { html, notes, page } => assert!(html == "<p>hi</p>" && notes[0].code == "web-offline" && page.offline),
        _ => unreachable!(),
    }
}

#[test]
fn pdfs_pictures_and_formats_that_need_libreoffice() {
    assert!(matches!(to_pdf("a.pdf", b"%PDF-", None).unwrap(), ToPdf::Pdf { bytes, .. } if bytes == b"%PDF-"));
    let png = {
        let picture = inkleaf_engine::pdfium::Bitmap { width: 4, height: 2, pixels: vec![200; 32] };
        inkleaf_engine::pictures::encode(&picture, inkleaf_engine::pictures::Format::Png).unwrap()
    };
    let ToPdf::Pdf { bytes, .. } = to_pdf("photo.PNG", &png, None).unwrap() else { panic!() };
    assert_eq!(pdfium().open(bytes.into(), None).unwrap().page_count(), 1);
    let err = to_pdf("old.doc", b"x", None).unwrap_err();
    assert!(err.starts_with("Old Word (.doc) files need LibreOffice"), "{err}");
    assert!(to_pdf("broken.docx", b"not a zip", None).unwrap_err().contains("doesn't look like a Word file"));
}

#[test]
fn libreoffice_keeps_the_exact_layout() {
    let Some(soffice) = find_office() else {
        eprintln!("skipped: LibreOffice isn't installed");
        return;
    };
    let profile = std::env::temp_dir().join(format!("inkleaf-lo-profile-{}", std::process::id()));
    let office = Office { soffice, profile: profile.clone() };
    let ToPdf::Pdf { bytes, notes } = to_pdf("Letter to Kavya.docx", &fixture("office/letter.docx"), Some(&office)).unwrap() else {
        panic!("LibreOffice makes the PDF itself")
    };
    assert!(notes.is_empty());
    let pdf = pdfium().open(bytes.into(), None).unwrap();
    assert!(pdf.text(0).unwrap().text().contains("Grand Hotel Aurora"));
    // CSV and Markdown don't go through it
    assert!(matches!(to_pdf("rates.csv", &fixture("office/rates.csv"), Some(&office)).unwrap(), ToPdf::Html { .. }));
    let _ = std::fs::remove_dir_all(profile);
}
