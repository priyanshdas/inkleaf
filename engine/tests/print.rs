// SPDX-License-Identifier: GPL-3.0-or-later
//! Checks sheets drawn for printing with the real PDFium: pages land in the
//! right places on the paper, in the right order, toner saving takes the
//! colour out, and borders go round each page.
//!
//! Needs PDFium: run `node tools/fetch-pdfium.mjs` first, or point
//! INKLEAF_PDFIUM at a pdfium library.

mod common;

use common::pdfium;
use inkleaf_engine::pdfium::{Bitmap, PixelOrder};
use inkleaf_engine::print::{draw_sheet, page_size, plan_sheets, Order, Paper, PrintSettings, Toner};
use lopdf::content::{Content, Operation};
use lopdf::{dictionary, Document, Object, Stream};

/// A PDF of A4 pages, each filled all over with one colour (r, g, b).
fn coloured_pages(colours: &[(f64, f64, f64)]) -> Vec<u8> {
    let mut doc = Document::with_version("1.7");
    let pages_id = doc.new_object_id();
    let mut kids = Vec::new();
    for &(r, g, b) in colours {
        let ops = vec![
            Operation::new("rg", vec![r.into(), g.into(), b.into()]),
            Operation::new("re", vec![0.into(), 0.into(), 595.into(), 842.into()]),
            Operation::new("f", vec![]),
        ];
        let stream = doc.add_object(Stream::new(dictionary! {}, Content { operations: ops }.encode().unwrap()));
        let page = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
            "Contents" => stream,
        });
        kids.push(page.into());
    }
    let count = kids.len() as i64;
    doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => count }));
    let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    doc.trailer.set("Root", catalog);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

/// The colour at a fraction of the way across and down, as (r, g, b), from BGRA.
fn at(sheet: &Bitmap, fx: f64, fy: f64) -> (u8, u8, u8) {
    let (x, y) = ((sheet.width as f64 * fx) as u32, (sheet.height as f64 * fy) as u32);
    let i = ((y * sheet.width + x) * 4) as usize;
    (sheet.pixels[i + 2], sheet.pixels[i + 1], sheet.pixels[i])
}

fn name(c: (u8, u8, u8)) -> &'static str {
    match c {
        (r, g, b) if r > 200 && g < 60 && b < 60 => "red",
        (r, g, b) if g > 100 && r < 60 && b < 60 => "green",
        (r, g, b) if b > 200 && r < 60 && g < 60 => "blue",
        (r, g, b) if r < 40 && g < 40 && b < 40 => "black",
        (r, g, b) if r > 240 && g > 240 && b > 240 => "white",
        _ => "other",
    }
}

const COLOURS: [(f64, f64, f64); 4] = [(1., 0., 0.), (0., 0.6, 0.), (0., 0., 1.), (0., 0., 0.)];

#[test]
fn four_to_a_sheet_go_across_then_down() {
    let pdfium = pdfium();
    let pdf = pdfium.open(coloured_pages(&COLOURS).into(), None).unwrap();
    let sizes: Vec<_> = (0..4).map(|i| page_size(&pdf, i).unwrap()).collect();
    let s = PrintSettings { per_sheet: 4, ..Default::default() };
    let plan = plan_sheets(&[0, 1, 2, 3], &s, &sizes, Paper::A4);
    let sheet = draw_sheet(&pdf, &plan, &plan.sheets[0], &s, &sizes, 50., Toner::Off, PixelOrder::Bgra, None).unwrap().unwrap();
    // A4 at 50 dpi
    assert_eq!((sheet.width, sheet.height), (413, 585));
    let quarters = [at(&sheet, 0.25, 0.25), at(&sheet, 0.75, 0.25), at(&sheet, 0.25, 0.75), at(&sheet, 0.75, 0.75)].map(name);
    assert_eq!(quarters, ["red", "green", "blue", "black"]);
    // the margin round the sheet is paper
    assert_eq!(name(at(&sheet, 0.005, 0.5)), "white");

    // down, then across
    let s = PrintSettings { per_sheet: 4, order: Order::Columns, ..Default::default() };
    let plan = plan_sheets(&[0, 1, 2, 3], &s, &sizes, Paper::A4);
    let sheet = draw_sheet(&pdf, &plan, &plan.sheets[0], &s, &sizes, 50., Toner::Off, PixelOrder::Bgra, None).unwrap().unwrap();
    let quarters = [at(&sheet, 0.25, 0.25), at(&sheet, 0.75, 0.25), at(&sheet, 0.25, 0.75), at(&sheet, 0.75, 0.75)].map(name);
    assert_eq!(quarters, ["red", "blue", "green", "black"]);
}

#[test]
fn booklet_sides_meet_at_the_fold() {
    let pdfium = pdfium();
    let pdf = pdfium.open(coloured_pages(&COLOURS).into(), None).unwrap();
    let sizes: Vec<_> = (0..4).map(|i| page_size(&pdf, i).unwrap()).collect();
    let s = PrintSettings { booklet: true, ..Default::default() };
    let plan = plan_sheets(&[0, 1, 2, 3], &s, &sizes, Paper::A4);
    assert!(plan.landscape);
    // the outside of the sheet: page 4 on the left, page 1 on the right
    let front = draw_sheet(&pdf, &plan, &plan.sheets[0], &s, &sizes, 40., Toner::Off, PixelOrder::Bgra, None).unwrap().unwrap();
    assert_eq!([name(at(&front, 0.3, 0.5)), name(at(&front, 0.7, 0.5))], ["black", "red"]);
    // no gap at the fold
    assert_ne!(name(at(&front, 0.499, 0.5)), "white");
    assert_ne!(name(at(&front, 0.501, 0.5)), "white");
}

#[test]
fn saving_toner_takes_the_colour_out() {
    let pdfium = pdfium();
    // a pale blue band (much toner, little meaning), a mid red, and black text
    let pdf = pdfium.open(coloured_pages(&[(0.6, 0.8, 1.), (1., 0., 0.), (0., 0., 0.)]).into(), None).unwrap();
    let sizes: Vec<_> = (0..3).map(|i| page_size(&pdf, i).unwrap()).collect();
    let s = PrintSettings { paper: Paper::A4, ..Default::default() };
    let plan = plan_sheets(&[0, 1, 2], &s, &sizes, Paper::A4);
    let draw = |sheet: usize, toner| draw_sheet(&pdf, &plan, &plan.sheets[sheet], &s, &sizes, 30., toner, PixelOrder::Bgra, None).unwrap().unwrap();

    // lighter colours: the pale band nearly goes, dark stays as it is
    let (r, g, b) = at(&draw(0, Toner::Light), 0.5, 0.5);
    assert!(r > 220 && g > 230 && b > 245, "the band prints much paler: {:?}", (r, g, b));
    assert_eq!(name(at(&draw(2, Toner::Light), 0.5, 0.5)), "black");

    // text and lines only: grey levels, the pale band gone, red as dark grey, black kept
    assert_eq!(name(at(&draw(0, Toner::Text), 0.5, 0.5)), "white");
    let (r, g, b) = at(&draw(1, Toner::Text), 0.5, 0.5);
    assert!(r == g && g == b && r < 120, "red turns dark grey: {:?}", (r, g, b));
    assert_eq!(name(at(&draw(2, Toner::Text), 0.5, 0.5)), "black");
}

#[test]
fn borders_go_round_each_page() {
    let pdfium = pdfium();
    let pdf = pdfium.open(coloured_pages(&[(1., 1., 1.), (1., 1., 1.)]).into(), None).unwrap();
    let sizes: Vec<_> = (0..2).map(|i| page_size(&pdf, i).unwrap()).collect();
    let s = PrintSettings { per_sheet: 2, border: true, ..Default::default() };
    let plan = plan_sheets(&[0, 1], &s, &sizes, Paper::A4);
    let sheet = draw_sheet(&pdf, &plan, &plan.sheets[0], &s, &sizes, 60., Toner::Off, PixelOrder::Bgra, None).unwrap().unwrap();
    // somewhere along the middle row there's grey line: the edges of the two pages
    let row = sheet.height / 2;
    let greys = (0..sheet.width)
        .filter(|&x| {
            let i = ((row * sheet.width + x) * 4) as usize;
            sheet.pixels[i] == 0x4a && sheet.pixels[i + 1] == 0x4a && sheet.pixels[i + 2] == 0x4a
        })
        .count();
    assert!(greys >= 4, "four page edges cross the middle row, found {greys} grey pixels");
}
