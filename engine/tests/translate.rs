// SPDX-License-Identifier: GPL-3.0-or-later
//! Translate PDF: reading the AI's replies, batching, and rebuilding pages.
//! The AI here is a stand-in that "translates" by rule.

mod common;

use common::{fixture, pdfium};
use inkleaf_engine::document::Document;
use inkleaf_engine::editor::Editor;
use inkleaf_engine::export::export;
use inkleaf_engine::model::Annot;
use inkleaf_engine::translate::{read_reply, Translation};

#[test]
fn replies_are_read_line_by_line() {
    let reply = "<lines>\n1| Bonjour\n2) le monde\n  3 :  trois  \n4｜quatre\nnot a line\n2| twice\n9| too far\n</lines>";
    assert_eq!(
        read_reply(reply, 5),
        [Some("Bonjour".into()), Some("le monde".into()), Some("trois".into()), Some("quatre".into()), None]
    );
    // a model that answered with a JSON list instead
    assert_eq!(read_reply("Sure! [\"un\", \"deux\"]", 2), [Some("un".into()), Some("deux".into())]);
    assert_eq!(read_reply("[\"un\"]", 2), [None, None], "a list of the wrong length is no use");
    assert_eq!(read_reply("", 1), [None]);
}

/// Plays the AI: each numbered line comes back in capitals, except lines
/// containing `skip`, which it leaves out (only on the first go if `once`).
/// The translated lines and how many were missed, or why it failed.
type Outcome = Result<(Vec<String>, usize), String>;

fn run(lines: &[&str], budget: usize, small: bool, skip: &str, once: bool) -> (Outcome, Vec<usize>) {
    let mut t = Translation::new(lines.iter().map(|s| s.to_string()).collect(), "French", budget, small);
    let mut sizes = Vec::new();
    while let Some(batch) = t.next_batch() {
        assert!(batch.system.contains("into French") && batch.prompt.starts_with("<lines>\n1| "));
        let numbered: Vec<&str> = batch.prompt.lines().filter(|l| l.contains("| ")).collect();
        sizes.push(numbered.len());
        let reply: Vec<String> = numbered
            .iter()
            .filter(|l| skip.is_empty() || !l.contains(skip) || (once && batch.retry))
            .map(|l| {
                let (n, text) = l.split_once("| ").unwrap();
                format!("{n}| {}", text.to_uppercase())
            })
            .collect();
        t.answer(batch.id, &reply.join("\n"));
    }
    (t.finish(), sizes)
}

#[test]
fn lines_go_in_batches_and_come_back_in_order() {
    let lines: Vec<String> = (0..250).map(|i| format!("line number {i} of the menu")).collect();
    let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
    let (result, sizes) = run(&refs, 100_000, false, "", false);
    let (out, missed) = result.unwrap();
    assert_eq!(missed, 0);
    assert_eq!(out[249], "LINE NUMBER 249 OF THE MENU");
    assert_eq!(sizes, [100, 100, 50], "at most 100 lines a batch for a cloud AI");
    // a small model on this device gets smaller batches
    let (_, small) = run(&refs, 8000, true, "", false);
    assert!(small.iter().all(|&n| n <= 30) && small.len() > 8, "{small:?}");
}

#[test]
fn missed_lines_are_asked_for_again() {
    let lines = ["Welcome", "1,200.00", "Room 304", "See you soon"];
    // missed on the first go, given on the second
    let (result, sizes) = run(&lines, 100_000, false, "Room", true);
    assert_eq!(result.unwrap(), (vec!["WELCOME".into(), "1,200.00".into(), "ROOM 304".into(), "SEE YOU SOON".into()], 0));
    assert_eq!(sizes, [3, 1], "numbers alone aren't sent; one retry for the missed line");
    // never given: left as it was, and counted
    let (result, _) = run(&lines, 100_000, false, "Room", false);
    assert_eq!(result.unwrap().1, 1);
    // nothing at all back is an error
    let (result, _) = run(&lines, 100_000, false, "|", false);
    assert!(result.is_err());
}

#[test]
fn translated_lines_go_where_the_originals_were() {
    let mut e = Editor::new(Document::open(fixture("sample.pdf"), "sample.pdf", None).unwrap(), pdfium());
    let ids: Vec<String> = e.doc.pages().iter().map(|p| p.id.clone()).collect();
    let lines = e.translation_lines(&ids).unwrap();
    let translated: Vec<String> = lines
        .iter()
        .map(|(_, r)| match r.text.as_str() {
            "Total due: 18,450 rupees" => "Totale dovuto: 18.450 rupie, da pagare entro la fine del soggiorno".to_string(),
            "Third page in Courier" => r.text.clone(),
            t => format!("IT: {t}"),
        })
        .collect();
    assert_eq!(e.apply_translation(&ids, &translated).unwrap(), lines.len() - 1, "an unchanged line is left alone");
    assert!(e.doc.can_undo(), "one undo step");

    let marks: Vec<_> = e.doc.pages().iter().flat_map(|p| e.doc.annots(&p.id).to_vec()).collect();
    let replace = |start: &str| {
        marks.iter().find_map(|a| match a {
            Annot::Replace(r) if r.style.text.starts_with(start) => Some(r.clone()),
            _ => None,
        })
    };
    // the long one is squeezed to fit, the tinted one sits on its tint
    let long = replace("Totale").unwrap();
    assert!(long.style.size < 12.0 && long.style.size >= 12.0 * 0.6, "size {}", long.style.size);
    let tinted = replace("IT: Text on a tinted").unwrap();
    assert_ne!(tinted.cover.color, "#ffffff", "covered in the tint around it");
    assert_eq!(replace("IT: Invoice").unwrap().cover.color, "#ffffff");
    let slanted = replace("IT: Slanted").unwrap();
    let original = lines.iter().find(|(_, r)| r.text == "Slanted line of text").unwrap();
    assert!((slanted.angle - original.1.angle).abs() < 0.01 && slanted.angle.abs() > 1.0, "turned with its line");

    // and in the saved file the old words are gone, the new ones there
    let saved = pdfium().open(export(&e.doc, None).unwrap().bytes.into(), None).unwrap();
    let first = saved.text(0).unwrap().text();
    assert!(first.contains("IT: Guest: Priya Sharma"), "{first}");
    assert_eq!(first.matches("Guest: Priya Sharma").count(), 1, "the original is removed, not just covered: {first}");
}

/// A line written word by word in separate pieces, as many PDF makers do, with
/// a bold word in the middle.
fn word_by_word() -> Vec<u8> {
    use lopdf::{dictionary, Document as Pdf, Object, Stream};
    let mut doc = Pdf::with_version("1.7");
    let pages = doc.new_object_id();
    let font = |name: &str| dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => name.to_string() };
    let ops = "BT /F1 12 Tf 72 700 Td (Fresh) Tj ET BT /F2 12 Tf 107 700 Td (local) Tj ET BT /F1 12 Tf 141 700 Td (fish) Tj ET \
               BT /F1 12 Tf 400 700 Td (Price) Tj ET";
    let content = doc.add_object(Stream::new(dictionary! {}, ops.as_bytes().to_vec()));
    let page = doc.add_object(dictionary! {
        "Type" => "Page", "Parent" => pages, "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()], "Contents" => content,
        "Resources" => dictionary! { "Font" => dictionary! { "F1" => font("Helvetica"), "F2" => font("Helvetica-Bold") } },
    });
    doc.objects.insert(pages, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1 }));
    let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages });
    doc.trailer.set("Root", catalog);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

#[test]
fn pieces_of_one_line_are_translated_together() {
    let mut e = Editor::new(Document::open(word_by_word(), "menu.pdf", None).unwrap(), pdfium());
    let ids = vec![e.doc.pages()[0].id.clone()];
    let pieces = e.text_runs(&ids[0]).unwrap().len();
    let lines: Vec<String> = e.translation_lines(&ids).unwrap().into_iter().map(|(_, r)| r.text).collect();
    assert!(pieces >= lines.len());
    assert_eq!(lines, ["Fresh local fish", "Price"], "a far-off word stays its own line, like a table cell");
}
