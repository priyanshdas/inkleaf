// SPDX-License-Identifier: GPL-3.0-or-later
//! Things that go on every page: a watermark, page numbers, and header and
//! footer text. They're described once for the document (`Decor`) and
//! turned into ordinary text blocks per page here, so the screen and the
//! saved PDF draw them with exactly the same code as any other text. The
//! port of 3.x's decor.ts.

use crate::document::Document;
use crate::model::{Edge, FontFamily, NumberStyle, PageRef, Rect, Text, TextAlign, TextStyle};
use crate::text;

/// Distance from the page edge to header, footer and page numbers, in points.
const MARGIN: f64 = 28.0;

/// Maps a point given "as displayed" (points from the top-left corner of the
/// page as you see it, y going down) to PDF user space, for a page shown
/// turned `rotation` degrees clockwise.
pub fn display_to_user(view: Rect, rotation: i32, dx: f64, dy: f64) -> (f64, f64) {
    let (x0, y0, x1, y1) = (view.x, view.y, view.x + view.w, view.y + view.h);
    match rotation.rem_euclid(360) {
        90 => (x0 + dy, y0 + dx),
        180 => (x1 - dx, y0 + dy),
        270 => (x1 - dy, y1 - dx),
        _ => (x0 + dx, y1 - dy),
    }
}

fn page_label(style: NumberStyle, n: i64, total: i64) -> String {
    match style {
        NumberStyle::Plain => n.to_string(),
        NumberStyle::OfTotal => format!("{n} of {total}"),
        NumberStyle::Page => format!("Page {n}"),
        NumberStyle::PageOfTotal => format!("Page {n} of {total}"),
    }
}

/// Today as "23 Nov 2026", for {date} when the app hasn't given its own.
pub fn today() -> String {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let (y, m, d) = civil_from_days(secs.div_euclid(86_400));
    format!("{d} {} {y}", MONTHS[(m - 1) as usize])
}

/// Days since 1970 to (year, month, day), from Howard Hinnant's algorithm.
pub fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + if month <= 2 { 1 } else { 0 }, month, day)
}

struct Values<'a> {
    page: usize,
    total: usize,
    file: &'a str,
    date: &'a str,
}

/// Fills in {page}, {total}, {file} and {date}, in any letter case.
fn fill(template: &str, v: &Values) -> String {
    let file = v.file.strip_suffix(".pdf").or_else(|| v.file.strip_suffix(".PDF")).unwrap_or(v.file);
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open..];
        let close = after.find('}');
        let word = close.map(|c| after[1..c].to_ascii_lowercase());
        let value = match word.as_deref() {
            Some("page") => Some(v.page.to_string()),
            Some("total") => Some(v.total.to_string()),
            Some("file") => Some(file.to_string()),
            Some("date") => Some(v.date.to_string()),
            _ => None,
        };
        match (value, close) {
            (Some(value), Some(c)) => {
                out.push_str(&value);
                rest = &after[c + 1..];
            }
            _ => {
                out.push('{');
                rest = &after[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn style(words: String, size: f64, color: &str, align: TextAlign, opacity: f64) -> TextStyle {
    TextStyle {
        text: words,
        size,
        font: FontFamily::Sans,
        family: None,
        bold: false,
        italic: false,
        underline: None,
        color: color.to_string(),
        background: None,
        align: Some(align),
        opacity: (opacity < 1.0).then_some(opacity),
    }
}

#[derive(Clone, Copy)]
enum VAlign {
    Top,
    Middle,
    Bottom,
}

/// The decorations for one page, as text blocks in that page's user space.
pub fn decor_texts(doc: &Document, page: &PageRef) -> Vec<Text> {
    let decor = doc.decor();
    if decor.is_empty() {
        return Vec::new();
    }
    let Some(index) = doc.page_index(&page.id) else { return Vec::new() };
    let total = doc.pages().len();
    let view = doc.view_box(page);
    let rotation = doc.display_rotation(page);
    let (pw, ph) = doc.display_size(page);
    let date = doc.date_text.clone().unwrap_or_else(today);
    let values = Values { page: index + 1, total, file: &doc.name, date: &date };
    let mut out = Vec::new();

    // Places one block of text at a point as displayed, turned `turn` degrees counter-clockwise.
    let mut place = |id: &str, style: TextStyle, anchor: (f64, f64), valign: VAlign, turn: f64| {
        if style.text.trim().is_empty() {
            return;
        }
        let (width, height) = text::measure(&style);
        // the block's top-left relative to the anchor, before turning
        let ox = match style.align() {
            TextAlign::Left => 0.0,
            TextAlign::Center => -width / 2.0,
            TextAlign::Right => -width,
        };
        let oy = match valign {
            VAlign::Top => 0.0,
            VAlign::Middle => -height / 2.0,
            VAlign::Bottom => -height,
        };
        // turning counter-clockwise on screen, where y points down
        let (s, c) = turn.to_radians().sin_cos();
        let (rx, ry) = (ox * c + oy * s, ox * s - oy * c);
        let (x, y) = display_to_user(view, rotation, anchor.0 + rx, anchor.1 - ry);
        out.push(Text { id: format!("decor-{id}"), style, x, y, angle: rotation as f64 + turn });
    };

    // header and footer: left, centre and right text along the top or bottom edge
    for (b, header) in [(&decor.header, true), (&decor.footer, false)] {
        let Some(b) = b else { continue };
        let (y, valign, name) = if header { (MARGIN, VAlign::Top, "header") } else { (ph - MARGIN, VAlign::Bottom, "footer") };
        let grey = "#444444";
        let parts = [
            ("l", &b.left, TextAlign::Left, MARGIN),
            ("c", &b.center, TextAlign::Center, pw / 2.0),
            ("r", &b.right, TextAlign::Right, pw - MARGIN),
        ];
        for (side, template, align, x) in parts {
            place(&format!("{name}-{side}"), style(fill(template, &values), b.size, grey, align, 1.0), (x, y), valign, 0.0);
        }
    }

    if let Some(numbers) = &decor.numbers {
        if !(numbers.skip_first && index == 0) {
            let skipped = numbers.skip_first as i64;
            let n = numbers.start + index as i64 - skipped;
            let shown_total = total as i64 - skipped + numbers.start - 1;
            let x = match numbers.align {
                TextAlign::Left => MARGIN,
                TextAlign::Right => pw - MARGIN,
                TextAlign::Center => pw / 2.0,
            };
            // keep clear of a header or footer on the same edge
            let sharing = if numbers.vertical == Edge::Top { &decor.header } else { &decor.footer };
            let shift = sharing.as_ref().map_or(0.0, |b| b.size * 1.6);
            let (y, valign) = if numbers.vertical == Edge::Top { (MARGIN + shift, VAlign::Top) } else { (ph - MARGIN - shift, VAlign::Bottom) };
            let words = page_label(numbers.style, n, shown_total);
            place("number", style(words, numbers.size, "#333333", numbers.align, 1.0), (x, y), valign, 0.0);
        }
    }

    if let Some(w) = decor.watermark.as_ref().filter(|w| !w.text.trim().is_empty()) {
        // diagonal from bottom-left to top-right, whatever the page's shape
        let turn = if w.diagonal { ph.atan2(pw).to_degrees() } else { 0.0 };
        // shrink to fit small (or cropped) pages rather than run off the edge
        let room = if w.diagonal { pw.hypot(ph) } else { pw } * 0.8;
        let natural = text::measure(&style(w.text.clone(), w.size, &w.color, TextAlign::Center, 1.0)).0;
        let size = if natural > room { w.size * room / natural } else { w.size };
        place("watermark", style(w.text.clone(), size, &w.color, TextAlign::Center, w.opacity), (pw / 2.0, ph / 2.0), VAlign::Middle, turn);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn templates() {
        let v = Values { page: 3, total: 12, file: "Report.pdf", date: "23 Nov 2026" };
        assert_eq!(fill("{FILE} – page {page} of {Total}, {date}", &v), "Report – page 3 of 12, 23 Nov 2026");
        assert_eq!(fill("{unknown} and {", &v), "{unknown} and {");
        assert_eq!(civil_from_days(20_780), (2026, 11, 23));
    }

    #[test]
    fn display_corners() {
        let view = Rect { x: 0.0, y: 0.0, w: 100.0, h: 200.0 };
        // the top-left corner as you see it
        assert_eq!(display_to_user(view, 0, 0.0, 0.0), (0.0, 200.0));
        assert_eq!(display_to_user(view, 90, 0.0, 0.0), (0.0, 0.0));
        assert_eq!(display_to_user(view, 180, 0.0, 0.0), (100.0, 0.0));
        assert_eq!(display_to_user(view, 270, 0.0, 0.0), (100.0, 200.0));
    }
}
