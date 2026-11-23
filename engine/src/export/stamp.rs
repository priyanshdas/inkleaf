// SPDX-License-Identifier: GPL-3.0-or-later
//! Rubber stamps (APPROVED, PAID…): a rounded box with the label and an
//! optional date line, laid out the same way as on screen.

use super::text::{draw_text, Writer, Frame};
use super::{n3, Canvas};
use crate::model::{FontFamily, Stamp, TextAlign, TextStyle};
use crate::text::{self, BASELINE};
use lopdf::{dictionary, Document, Object};
use std::fmt::Write as _;

/// Baseline below the middle of a stamp's line, as a fraction of its size.
pub const STAMP_BASELINE: f64 = 0.36;

/// Where the words go inside a stamp, in its own frame: centred on the
/// stamp, y going down, before any turn. The port of 3.x's stampLayout.
pub struct StampLayout {
    /// The stamp's width and height before it's turned.
    pub lw: f64,
    pub lh: f64,
    pub label_size: f64,
    pub label_width: f64,
    pub label_mid: f64,
    pub date_size: f64,
    pub date_width: f64,
    pub date_mid: f64,
    pub border: f64,
    pub radius: f64,
}

fn words(text: &str, size: f64, bold: bool) -> TextStyle {
    TextStyle {
        text: text.to_string(),
        size,
        font: FontFamily::Sans,
        family: None,
        bold,
        italic: false,
        underline: None,
        color: String::new(),
        background: None,
        align: None,
        opacity: None,
    }
}

pub fn stamp_layout(s: &Stamp) -> StampLayout {
    let sideways = ((s.angle / 90.0).round() as i64).rem_euclid(2) == 1;
    let (lw, lh) = if sideways { (s.h, s.w) } else { (s.w, s.h) };
    let label_width = |size: f64| text::line_width(&words(&s.label, size, true), &s.label, size);
    let mut label_size = if s.date.is_some() { lh * 0.42 } else { lh * 0.56 };
    let room = lw * 0.86;
    if label_width(label_size) > room {
        label_size *= room / label_width(label_size);
    }
    let date_size = (lh * 0.2).min(label_size * 0.6);
    let date_width = s.date.as_deref().map_or(0.0, |d| text::line_width(&words(d, date_size, false), d, date_size));
    StampLayout {
        lw,
        lh,
        label_size,
        label_width: label_width(label_size),
        label_mid: if s.date.is_some() { -lh * 0.12 } else { 0.0 },
        date_size,
        date_width,
        date_mid: lh * 0.26,
        border: (lh * 0.055).max(1.2),
        radius: lh * 0.16,
    }
}

pub fn draw_stamp(canvas: &mut Canvas, out: &mut Document, writer: &mut Writer, s: &Stamp) {
    let l = stamp_layout(s);
    // a point in the stamp's own frame (y down from its centre) in user space
    let centre = Frame { x: s.x + s.w / 2.0, y: s.y + s.h / 2.0, angle: s.angle };
    let p = |x: f64, y: f64| {
        let (ux, uy) = centre.to_user(x, y);
        format!("{} {}", n3(ux), n3(uy))
    };

    // the box: a rounded rectangle inset by half the border, faint fill, strong outline
    let inset = l.border / 2.0;
    let (w, h) = (l.lw - l.border, l.lh - l.border);
    let r = l.radius.min(w / 2.0).min(h / 2.0);
    let (x0, y0) = (-l.lw / 2.0 + inset, -l.lh / 2.0 + inset);
    let (x1, y1) = (x0 + w, y0 + h);
    // each corner is a quarter circle, as a cubic curve
    let k = r * 0.552_284_75;
    canvas.ops += "q\n";
    let gs = canvas.state(dictionary! { "Type" => "ExtGState", "ca" => Object::Real(0.07), "CA" => Object::Real(0.92) });
    let _ = writeln!(canvas.ops, "/{gs} gs");
    canvas.fill_colour(&s.color);
    canvas.stroke_colour(&s.color);
    let _ = write!(
        canvas.ops,
        "{} w\n{} m\n{} l\n{} {} {} c\n{} l\n{} {} {} c\n{} l\n{} {} {} c\n{} l\n{} {} {} c\nh B\nQ\n",
        n3(l.border),
        p(x0 + r, y0),
        p(x1 - r, y0),
        p(x1 - r + k, y0), p(x1, y0 + r - k), p(x1, y0 + r),
        p(x1, y1 - r),
        p(x1, y1 - r + k), p(x1 - r + k, y1), p(x1 - r, y1),
        p(x0 + r, y1),
        p(x0 + r - k, y1), p(x0, y1 - r + k), p(x0, y1 - r),
        p(x0, y0 + r),
        p(x0, y0 + r - k), p(x0 + r - k, y0), p(x0 + r, y0),
    );

    // the words, centred: draw_text wants each line's top-left, so step up
    // from where the baseline should be
    let mut line = |text: &str, size: f64, width: f64, mid: f64, bold: bool| {
        let mut style = words(text, size, bold);
        style.color = s.color.clone();
        style.opacity = Some(0.92);
        style.align = Some(TextAlign::Left);
        let (x, y) = centre.to_user(-width / 2.0, mid + size * STAMP_BASELINE - size * BASELINE);
        draw_text(canvas, out, writer, &style, Frame { x, y, angle: s.angle });
    };
    line(&s.label, l.label_size, l.label_width, l.label_mid, true);
    if let Some(date) = &s.date {
        line(date, l.date_size, l.date_width, l.date_mid, false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_labels_shrink_to_fit() {
        let stamp = |label: &str| Stamp {
            id: "s".into(),
            x: 0.0,
            y: 0.0,
            w: 120.0,
            h: 40.0,
            label: label.into(),
            color: "#000".into(),
            date: Some("23 Nov 2026".into()),
            angle: 0.0,
        };
        let short = stamp_layout(&stamp("OK"));
        assert!((short.label_size - 40.0 * 0.42).abs() < 1e-9);
        let long = stamp_layout(&stamp("CONFIDENTIAL AND PRIVILEGED"));
        assert!(long.label_width <= 120.0 * 0.86 + 1e-6);
        assert!(long.label_size < short.label_size);
    }
}
