// SPDX-License-Identifier: GPL-3.0-or-later
//! Checks drawing with the real PDFium: pages land the right way up, crops and
//! turns put things where you'd expect, tiles join up, and text comes back
//! where it sits on the page.
//!
//! Needs PDFium: run `node tools/fetch-pdfium.mjs` first, or point
//! INKLEAF_PDFIUM at a pdfium library.

mod common;

use common::{fixture, pdfium};
use inkleaf_engine::model::Rect;
use inkleaf_engine::pdfium::{OpenError, PixelOrder, RenderRequest};
use lopdf::content::{Content, Operation};
use lopdf::{dictionary, Document, Object, Stream};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

/// A one-page PDF with a red square in the top-left corner of `view` and a
/// blue one in its bottom-right, both 20 pt, on a page with these boxes.
fn marked_page(media: [f64; 4], crop: Option<[f64; 4]>, rotate: i64, view: [f64; 4]) -> Vec<u8> {
    let [x0, y0, x1, y1] = view;
    let square = |x: f64, y: f64, r: f64, g: f64, b: f64| {
        vec![
            Operation::new("rg", vec![r.into(), g.into(), b.into()]),
            Operation::new("re", vec![x.into(), y.into(), 20.into(), 20.into()]),
            Operation::new("f", vec![]),
        ]
    };
    let mut ops = square(x0, y1 - 20.0, 1.0, 0.0, 0.0);
    ops.extend(square(x1 - 20.0, y0, 0.0, 0.0, 1.0));
    let content = Content { operations: ops }.encode().unwrap();

    let mut doc = Document::with_version("1.7");
    let pages_id = doc.new_object_id();
    let stream = doc.add_object(Stream::new(dictionary! {}, content));
    let box_of = |b: [f64; 4]| Object::Array(b.iter().map(|v| Object::Real(*v as f32)).collect());
    let mut page = dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => box_of(media),
        "Contents" => stream,
        "Rotate" => rotate,
    };
    if let Some(c) = crop {
        page.set("CropBox", box_of(c));
    }
    let page_id = doc.add_object(page);
    doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![page_id.into()], "Count" => 1 }));
    let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    doc.trailer.set("Root", catalog);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

/// The colour of a pixel, as (r, g, b), from a BGRA picture.
fn pixel(bitmap: &inkleaf_engine::pdfium::Bitmap, x: u32, y: u32) -> (u8, u8, u8) {
    let i = ((y * bitmap.width + x) * 4) as usize;
    (bitmap.pixels[i + 2], bitmap.pixels[i + 1], bitmap.pixels[i])
}

fn name(c: (u8, u8, u8)) -> &'static str {
    match c {
        (r, g, b) if r > 200 && g < 60 && b < 60 => "red",
        (r, g, b) if b > 200 && r < 60 && g < 60 => "blue",
        (r, g, b) if r > 240 && g > 240 && b > 240 => "white",
        _ => "other",
    }
}

/// What's in each corner, a few pixels in: [top-left, top-right, bottom-left, bottom-right].
fn corners(bitmap: &inkleaf_engine::pdfium::Bitmap) -> [&'static str; 4] {
    let (w, h) = (bitmap.width - 4, bitmap.height - 4);
    [name(pixel(bitmap, 3, 3)), name(pixel(bitmap, w, 3)), name(pixel(bitmap, 3, h)), name(pixel(bitmap, w, h))]
}

#[test]
fn whole_page_upright() {
    let bytes = marked_page([0.0, 0.0, 300.0, 400.0], None, 0, [0.0, 0.0, 300.0, 400.0]);
    let doc = pdfium().open(bytes.into(), None).unwrap();
    assert_eq!(doc.page_count(), 1);
    let picture = doc.render(RenderRequest::page(0, 1.0)).unwrap().unwrap();
    assert_eq!((picture.width, picture.height), (300, 400));
    assert_eq!(corners(&picture), ["red", "white", "white", "blue"]);
}

#[test]
fn the_files_own_turn_is_followed() {
    // a page that says "show me turned a quarter clockwise"
    let bytes = marked_page([0.0, 0.0, 300.0, 400.0], None, 90, [0.0, 0.0, 300.0, 400.0]);
    let doc = pdfium().open(bytes.into(), None).unwrap();
    let g = doc.geometry(0).unwrap();
    assert_eq!(g.rotate, 90);
    let picture = doc.render(RenderRequest::page(0, 1.0)).unwrap().unwrap();
    assert_eq!((picture.width, picture.height), (400, 300));
    // turning clockwise carries the top-left corner to the top-right
    assert_eq!(corners(&picture), ["white", "red", "blue", "white"]);
}

#[test]
fn every_turn_on_top_of_every_turn() {
    // what the corners hold after turning an upright page clockwise
    let expected = |turn: i32| match turn {
        0 => ["red", "white", "white", "blue"],
        90 => ["white", "red", "blue", "white"],
        180 => ["blue", "white", "white", "red"],
        _ => ["white", "blue", "red", "white"],
    };
    let pdfium = pdfium();
    for own in [0, 90, 180, 270] {
        let bytes = marked_page([0.0, 0.0, 300.0, 400.0], None, own as i64, [0.0, 0.0, 300.0, 400.0]);
        let doc = pdfium.open(bytes.into(), None).unwrap();
        for extra in [0, 90, 180, 270] {
            let total = (own + extra) % 360;
            let request = RenderRequest { rotation: Some(total), ..RenderRequest::page(0, 0.5) };
            let picture = doc.render(request).unwrap().unwrap();
            let size = if total % 180 == 0 { (150, 200) } else { (200, 150) };
            assert_eq!((picture.width, picture.height), size, "own {own}, extra {extra}");
            assert_eq!(corners(&picture), expected(total), "own {own}, extra {extra}");
        }
    }
}

#[test]
fn the_files_crop_box_is_what_you_see() {
    // the marks sit at the corners of the crop box, not the paper
    let crop = [50.0, 60.0, 250.0, 360.0];
    let bytes = marked_page([0.0, 0.0, 300.0, 400.0], Some(crop), 0, crop);
    let doc = pdfium().open(bytes.into(), None).unwrap();
    let g = doc.geometry(0).unwrap();
    assert_eq!(g.view, Rect { x: 50.0, y: 60.0, w: 200.0, h: 300.0 });
    let picture = doc.render(RenderRequest::page(0, 1.0)).unwrap().unwrap();
    assert_eq!((picture.width, picture.height), (200, 300));
    assert_eq!(corners(&picture), ["red", "white", "white", "blue"]);
}

#[test]
fn inkleafs_own_crop_on_a_turned_page() {
    // the file is turned 270°, has its own crop box, and InkLeaf crops further and turns 90° more
    let ours = [100.0, 100.0, 200.0, 300.0];
    let bytes = marked_page([0.0, 0.0, 300.0, 400.0], Some([20.0, 20.0, 280.0, 380.0]), 270, ours);
    let doc = pdfium().open(bytes.into(), None).unwrap();
    let request = RenderRequest {
        view: Some(Rect { x: 100.0, y: 100.0, w: 100.0, h: 200.0 }),
        rotation: Some(0),
        ..RenderRequest::page(0, 2.0)
    };
    let picture = doc.render(request).unwrap().unwrap();
    assert_eq!((picture.width, picture.height), (200, 400));
    assert_eq!(corners(&picture), ["red", "white", "white", "blue"]);
}

#[test]
fn tiles_join_up_exactly() {
    let bytes = marked_page([0.0, 0.0, 300.0, 400.0], None, 90, [0.0, 0.0, 300.0, 400.0]);
    let doc = pdfium().open(bytes.into(), None).unwrap();
    let whole = doc.render(RenderRequest::page(0, 1.5)).unwrap().unwrap();
    // the bottom-right quarter, drawn on its own
    let (tw, th) = (whole.width / 2, whole.height / 2);
    let tile = RenderRequest { tile: Some((tw as i32, th as i32, tw as i32, th as i32)), ..RenderRequest::page(0, 1.5) };
    let part = doc.render(tile).unwrap().unwrap();
    let mut differing = 0;
    for y in 0..th {
        for x in 0..tw {
            if pixel(&part, x, y) != pixel(&whole, x + tw, y + th) {
                differing += 1;
            }
        }
    }
    assert_eq!(differing, 0, "the tile should be pixel-for-pixel the same as that part of the whole page");
}

#[test]
fn rgba_for_android() {
    let bytes = marked_page([0.0, 0.0, 100.0, 100.0], None, 0, [0.0, 0.0, 100.0, 100.0]);
    let doc = pdfium().open(bytes.into(), None).unwrap();
    let picture = doc.render(RenderRequest { order: PixelOrder::Rgba, ..RenderRequest::page(0, 1.0) }).unwrap().unwrap();
    // red comes first in RGBA
    assert_eq!(&picture.pixels[..4], &[255, 0, 0, 255]);
}

#[test]
fn cancelled_requests_are_skipped() {
    let bytes = marked_page([0.0, 0.0, 100.0, 100.0], None, 0, [0.0, 0.0, 100.0, 100.0]);
    let doc = pdfium().open(bytes.into(), None).unwrap();
    let cancel = Arc::new(AtomicBool::new(true));
    let picture = doc.render(RenderRequest { cancel: Some(cancel), ..RenderRequest::page(0, 1.0) }).unwrap();
    assert!(picture.is_none());
}

#[test]
fn drawing_from_many_threads_at_once() {
    let bytes: Arc<[u8]> = marked_page([0.0, 0.0, 200.0, 200.0], None, 0, [0.0, 0.0, 200.0, 200.0]).into();
    let pdfium = pdfium();
    let workers: Vec<_> = (0..8)
        .map(|_| {
            let (pdfium, bytes) = (pdfium.clone(), bytes.clone());
            std::thread::spawn(move || {
                let doc = pdfium.open(bytes, None).unwrap();
                for _ in 0..10 {
                    let picture = doc.render(RenderRequest::page(0, 1.0)).unwrap().unwrap();
                    assert_eq!(corners(&picture), ["red", "white", "white", "blue"]);
                }
            })
        })
        .collect();
    for w in workers {
        w.join().unwrap();
    }
}

#[test]
fn passwords() {
    let pdfium = pdfium();
    assert_eq!(pdfium.open(fixture("password.pdf").into(), None).err(), Some(OpenError::Password));
    assert_eq!(pdfium.open(fixture("password.pdf").into(), Some("wrong")).err(), Some(OpenError::Password));
    assert!(pdfium.open(fixture("password.pdf").into(), Some("open-sesame")).is_ok());
    // owner-only protection opens without asking
    assert!(pdfium.open(fixture("owner-locked.pdf").into(), None).is_ok());
    assert_eq!(pdfium.open(b"not a pdf at all".to_vec().into(), None).err(), Some(OpenError::Damaged));
}

#[test]
fn text_comes_back_where_it_sits() {
    let doc = pdfium().open(fixture("sample.pdf").into(), None).unwrap();
    let text = doc.text(0).unwrap();
    assert!(!text.chars.is_empty());
    assert!(!text.fonts.is_empty());
    let g = doc.geometry(0).unwrap();
    for c in text.chars.iter().filter(|c| !c.generated && !c.ch.is_whitespace()) {
        let [l, b, r, t] = c.bounds;
        assert!(l <= r && b <= t, "{c:?}");
        assert!(l >= g.view.x - 1.0 && r <= g.view.x + g.view.w + 1.0, "{c:?} is off the page");
        assert!(c.font < text.fonts.len());
    }
}

/// Pixels that aren't white, in a box of the picture.
fn inked(bitmap: &inkleaf_engine::pdfium::Bitmap, x0: u32, y0: u32, x1: u32, y1: u32) -> usize {
    (y0..y1).flat_map(|y| (x0..x1).map(move |x| (x, y))).filter(|&(x, y)| pixel(bitmap, x, y) != (255, 255, 255)).count()
}

#[test]
fn form_fields_are_drawn() {
    // form.pdf's "breakfast" tick box sits at x 220–236, y 656–672 (A4, 842 tall)
    let doc = pdfium().open(fixture("form.pdf").into(), None).unwrap();
    let shown = doc.render(RenderRequest::page(0, 1.0)).unwrap().unwrap();
    let (x0, y0) = (220, 842 - 672);
    assert!(inked(&shown, x0, y0, x0 + 16, y0 + 16) > 20, "the tick box should be drawn");
    let hidden = doc.render(RenderRequest { annotations: false, ..RenderRequest::page(0, 1.0) }).unwrap().unwrap();
    assert_eq!(inked(&hidden, x0, y0, x0 + 16, y0 + 16), 0, "and left out when annotations are off");
}

#[test]
fn form_fields_line_up_when_turned_and_tiled() {
    let doc = pdfium().open(fixture("form.pdf").into(), None).unwrap();
    let request = |tile| RenderRequest { rotation: Some(90), tile, ..RenderRequest::page(0, 1.5) };
    let whole = doc.render(request(None)).unwrap().unwrap();
    let (tw, th) = (whole.width / 2, whole.height / 2);
    let part = doc.render(request(Some((tw as i32, 0, tw as i32, th as i32)))).unwrap().unwrap();
    // PDFium puts form fields on whole pixels, so an edge may land one pixel
    // over; a pixel only counts as wrong if nothing within a pixel matches it
    let close = |a: (u8, u8, u8), b: (u8, u8, u8)| (a.0 as i32 - b.0 as i32).abs() < 40 && (a.2 as i32 - b.2 as i32).abs() < 40;
    let mut differing = 0;
    for y in 1..th - 1 {
        for x in 1..tw - 1 {
            let mine = pixel(&part, x, y);
            let near = (-1i32..=1).any(|dy| {
                (-1i32..=1).any(|dx| close(mine, pixel(&whole, ((x + tw) as i32 + dx) as u32, (y as i32 + dy) as u32)))
            });
            if !near {
                differing += 1;
            }
        }
    }
    // PDFium's anti-aliasing of turned text also varies a shade with where a
    // tile starts; a field drawn out of place would differ by thousands
    assert!(differing < 1000, "{differing} pixels differ between the tile and the whole page");
    // and turned, the fields are drawn too (the page's top-right quarter holds them)
    assert!(inked(&part, 0, 0, tw, th) > 500);
}

