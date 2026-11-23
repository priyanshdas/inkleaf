// SPDX-License-Identifier: GPL-3.0-or-later
//! PDF to Word, Excel, PowerPoint, Markdown, HTML and plain text. The same
//! as 3.x's pdf-structure.ts, export-formats.ts and word.ts.
//!
//! A PDF only knows where each piece of text is drawn, not what it means, so
//! this rebuilds it: pieces on the same baseline become a line, lines close
//! together in the same size become a paragraph, noticeably larger text
//! becomes a heading, and pages that are mostly pictures (scans) are kept as
//! a picture. Columns and tables come out as plain paragraphs (the Excel
//! export has its own way of finding columns).

mod excel;
mod powerpoint;
mod word;
mod zipout;

pub use excel::{as_number, page_table, pdf_to_excel};
pub use powerpoint::pdf_to_powerpoint;
pub use word::pdf_to_word;

use crate::pdfium::{PdfDocument, PixelOrder, RenderRequest};
use crate::pictures::{encode, Format};

/// A piece of text drawn in one go, upright, in the page's visible area
/// (points from its bottom-left corner).
#[derive(Debug, Clone, PartialEq)]
pub struct Piece {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub size: f64,
    pub width: f64,
    pub bold: bool,
    pub italic: bool,
    /// A common font to stand in for the PDF's: "Calibri", "Times New Roman" or "Courier New".
    pub font: &'static str,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Line {
    pub pieces: Vec<Piece>,
    pub y: f64,
    pub size: f64,
    pub x0: f64,
    pub x1: f64,
}

/// A run of text in one style.
#[derive(Debug, Clone, PartialEq)]
pub struct Span {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub size: f64,
    pub font: &'static str,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Block {
    Heading { level: u8, spans: Vec<Span>, centred: bool, size: f64 },
    Paragraph { spans: Vec<Span>, centred: bool, size: f64 },
    /// The page drawn as a JPEG, with its size in pixels (at 150 dpi).
    Picture { data: Vec<u8>, width: u32, height: u32 },
}

#[derive(Debug, Clone, PartialEq)]
pub struct PageStructure {
    /// Page size in points.
    pub width: f64,
    pub height: f64,
    pub blocks: Vec<Block>,
    pub lines: Vec<Line>,
}

fn stand_in_font(name: &str) -> &'static str {
    let n = name.to_ascii_lowercase();
    if ["mono", "courier", "consol"].iter().any(|w| n.contains(w)) {
        "Courier New"
    } else if ["serif", "times", "georgia", "garamond", "cambria"].iter().any(|w| n.contains(w)) && !n.contains("sans") {
        "Times New Roman"
    } else {
        "Calibri"
    }
}

/// The page's upright text as pieces: characters in one font and size, on
/// one baseline, without a wide gap between them. Spaces PDFium worked out
/// from gaps become real spaces; wide gaps (table columns) start a new piece.
pub fn pieces(pdf: &PdfDocument, page: usize) -> Result<(Vec<Piece>, f64, f64), String> {
    let geometry = pdf.geometry(page)?;
    let view = geometry.view;
    let text = pdf.text(page)?;
    let mut out: Vec<Piece> = Vec::new();
    let mut current: Option<(Piece, usize, f64)> = None; // the piece, its font, where its last letter ends
    let flush = |current: &mut Option<(Piece, usize, f64)>, out: &mut Vec<Piece>| {
        if let Some((mut piece, _, _)) = current.take() {
            piece.text = piece.text.trim_end().to_string();
            if !piece.text.trim().is_empty() {
                out.push(piece);
            }
        }
    };
    for c in &text.chars {
        if c.ch == '\r' || c.ch == '\n' {
            flush(&mut current, &mut out);
            continue;
        }
        // turned text is left out, as 3.x did
        let turn = c.angle.rem_euclid(360.0);
        if turn.min(360.0 - turn) > 0.6 {
            flush(&mut current, &mut out);
            continue;
        }
        let (x, y) = (c.origin[0] - view.x, c.origin[1] - view.y);
        let right = c.bounds[2] - view.x;
        if c.ch.is_whitespace() {
            // a space joins the piece it's in; it never starts one
            if let Some((piece, _, _)) = current.as_mut() {
                if !piece.text.ends_with(' ') {
                    piece.text.push(' ');
                }
            }
            continue;
        }
        let fits = current.as_ref().is_some_and(|(p, font, end)| {
            *font == c.font && (c.font_size - p.size).abs() <= p.size * 0.05 && (y - p.y).abs() <= p.size * 0.2 && x >= *end - p.size * 0.5 && x - *end <= p.size * 0.8
        });
        if !fits {
            flush(&mut current, &mut out);
            let name = text.fonts.get(c.font).map(String::as_str).unwrap_or_default();
            let lower = name.to_ascii_lowercase();
            let piece = Piece {
                text: String::new(),
                x,
                y,
                size: c.font_size,
                width: 0.0,
                bold: c.weight >= 600 || ["bold", "black", "heavy", "semibold", "demi"].iter().any(|w| lower.contains(w)),
                italic: c.italic || lower.contains("italic") || lower.contains("oblique"),
                font: stand_in_font(name),
            };
            current = Some((piece, c.font, x));
        }
        let (piece, _, end) = current.as_mut().expect("a piece was just started");
        piece.text.push(symbol_bullet(c.ch));
        let reach = right.max(x);
        piece.width = piece.width.max(reach - piece.x);
        *end = reach;
    }
    flush(&mut current, &mut out);
    let sideways = geometry.rotate.rem_euclid(180) != 0;
    let (w, h) = if sideways { (view.h, view.w) } else { (view.w, view.h) };
    Ok((out, w, h))
}

/// Word draws list bullets with private Symbol and Wingdings codes, which
/// mean nothing outside those fonts; they become a plain bullet.
fn symbol_bullet(c: char) -> char {
    match c {
        '\u{f0b7}' | '\u{f0a7}' | '\u{f06c}' | '\u{f0d8}' | '\u{f076}' | '\u{f0fc}' | '\u{f0a8}' => '•',
        c => c,
    }
}

pub fn to_lines(list: &[Piece]) -> Vec<Line> {
    let mut sorted = list.to_vec();
    sorted.sort_by(|p, q| q.y.total_cmp(&p.y).then(p.x.total_cmp(&q.x)));
    let mut lines: Vec<Line> = Vec::new();
    for p in sorted {
        if let Some(line) = lines.iter_mut().find(|l| (l.y - p.y).abs() < 2f64.max(l.size.min(p.size) * 0.5)) {
            line.size = line.size.max(p.size);
            line.x0 = line.x0.min(p.x);
            line.x1 = line.x1.max(p.x + p.width);
            line.pieces.push(p);
        } else {
            lines.push(Line { y: p.y, size: p.size, x0: p.x, x1: p.x + p.width, pieces: vec![p] });
        }
    }
    for l in &mut lines {
        l.pieces.sort_by(|p, q| p.x.total_cmp(&q.x));
    }
    lines.sort_by(|p, q| q.y.total_cmp(&p.y));
    lines
}

/// A line's text as styled spans, with spaces where the PDF left gaps.
pub fn line_spans(line: &Line) -> Vec<Span> {
    let mut out: Vec<Span> = Vec::new();
    let mut end = f64::NEG_INFINITY;
    let mut last = String::new();
    for p in &line.pieces {
        let gap = p.x - end;
        let needs_space = end > f64::NEG_INFINITY && gap > p.size * 0.15 && !last.ends_with(char::is_whitespace) && !p.text.starts_with(char::is_whitespace);
        let text = if needs_space { format!(" {}", p.text) } else { p.text.clone() };
        // neighbours in the same style merge, so exports aren't one span per word
        match out.last_mut() {
            Some(prev) if prev.bold == p.bold && prev.italic == p.italic && prev.font == p.font && (prev.size - p.size).abs() < 0.3 => prev.text.push_str(&text),
            _ => out.push(Span { text: text.clone(), bold: p.bold, italic: p.italic, size: p.size, font: p.font }),
        }
        end = p.x + p.width;
        last = text;
    }
    out
}

fn median(values: &[f64]) -> f64 {
    let mut s = values.to_vec();
    s.sort_by(f64::total_cmp);
    s.get(s.len() / 2).copied().unwrap_or(11.0)
}

/// The whole page as a JPEG (quality 85) at `dpi`, with its size in pixels.
pub fn page_picture(pdf: &PdfDocument, page: usize, dpi: f64) -> Result<(Vec<u8>, u32, u32), String> {
    let request = RenderRequest { order: PixelOrder::Bgra, for_printing: true, ..RenderRequest::page(page, dpi / 72.0) };
    let picture = pdf.render(request)?.ok_or("Cancelled.")?;
    Ok((encode(&picture, Format::Jpeg(85))?, picture.width, picture.height))
}

/// Headings, paragraphs and pictures for one page.
pub fn page_structure(pdf: &PdfDocument, page: usize) -> Result<PageStructure, String> {
    let (list, width, height) = pieces(pdf, page)?;
    let characters: usize = list.iter().map(|p| p.text.trim().chars().count()).sum();
    let lines = to_lines(&list);

    if characters < 20 {
        // a scan or a picture page: keep it as a picture
        let (data, w, h) = page_picture(pdf, page, 150.0)?;
        return Ok(PageStructure { width, height, lines, blocks: vec![Block::Picture { data, width: w, height: h }] });
    }

    let body = median(&lines.iter().map(|l| l.size).collect::<Vec<_>>());
    let mut blocks = Vec::new();
    let mut paragraph: Vec<&Line> = Vec::new();
    let flush = |paragraph: &mut Vec<&Line>, blocks: &mut Vec<Block>| {
        let Some(first) = paragraph.first() else { return };
        let size = first.size;
        // centred if every line sits in the middle of the page
        let centred = paragraph.iter().all(|l| ((l.x0 + l.x1) / 2.0 - width / 2.0).abs() < width * 0.04) && first.x1 - first.x0 < width * 0.7;
        let mut spans: Vec<Span> = Vec::new();
        for (i, l) in paragraph.iter().enumerate() {
            if i > 0 {
                if let Some(last) = spans.last_mut().filter(|s| !s.text.ends_with(char::is_whitespace) && !s.text.ends_with('-')) {
                    last.text.push(' ');
                }
            }
            spans.extend(line_spans(l));
        }
        blocks.push(if size >= body * 1.6 {
            Block::Heading { level: 1, spans, centred, size }
        } else if size >= body * 1.25 {
            Block::Heading { level: 2, spans, centred, size }
        } else {
            Block::Paragraph { spans, centred, size }
        });
        paragraph.clear();
    };
    for line in &lines {
        // a new paragraph after a bigger gap, a size change, or an indented first line
        let starts_new = match paragraph.last() {
            None => true,
            Some(prev) => (prev.size - line.size).abs() >= 0.6 || prev.y - line.y > line.size * 1.75 || line.x0 > prev.x0 + line.size * 1.5,
        };
        if starts_new {
            flush(&mut paragraph, &mut blocks);
        }
        paragraph.push(line);
    }
    flush(&mut paragraph, &mut blocks);
    Ok(PageStructure { width, height, lines, blocks })
}

/// Every page's structure, telling `progress` (pages done, total) as it goes;
/// returning false stops it.
pub fn document_structure(pdf: &PdfDocument, progress: &mut dyn FnMut(usize, usize) -> bool) -> Result<Vec<PageStructure>, String> {
    let total = pdf.page_count();
    let mut out = Vec::with_capacity(total);
    for page in 0..total {
        if !progress(page, total) {
            return Err("Stopped.".into());
        }
        out.push(page_structure(pdf, page)?);
    }
    progress(total, total);
    Ok(out)
}

// --- text, Markdown, HTML ------------------------------------------------------------

fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn plain(spans: &[Span]) -> String {
    collapse(&spans.iter().map(|s| s.text.as_str()).collect::<String>())
}

pub fn to_text(pages: &[PageStructure]) -> String {
    let many = pages.len() > 1;
    let parts: Vec<String> = pages
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let body = p
                .blocks
                .iter()
                .map(|b| match b {
                    Block::Picture { .. } => "[picture]".to_string(),
                    Block::Heading { spans, .. } | Block::Paragraph { spans, .. } => plain(spans),
                })
                .collect::<Vec<_>>()
                .join("\n\n");
            if many { format!("{body}\n\n--- page {} ---", i + 1) } else { body }
        })
        .collect();
    format!("{}\n", parts.join("\n\n").trim())
}

/// Markdown escapes for characters that would otherwise start formatting.
fn md(text: &str, specials: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if specials.contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

const MD_SPECIALS: &str = "\\`*_[]#<>|";

fn md_spans(spans: &[Span]) -> String {
    let joined: String = spans
        .iter()
        .map(|s| {
            let t = &s.text;
            if t.trim().is_empty() || (!s.bold && !s.italic) {
                return md(t, MD_SPECIALS);
            }
            // keep the spaces outside the markers, or Markdown ignores them
            let core = t.trim();
            let lead = &t[..t.len() - t.trim_start().len()];
            let trail = &t[t.trim_end().len()..];
            let mark = if s.bold && s.italic { "***" } else if s.bold { "**" } else { "*" };
            format!("{lead}{mark}{}{mark}{trail}", md(core, MD_SPECIALS))
        })
        .collect();
    collapse(&joined)
}

pub fn to_markdown(pages: &[PageStructure]) -> String {
    let mut out: Vec<String> = Vec::new();
    for (i, p) in pages.iter().enumerate() {
        if i > 0 {
            out.push("---".into());
        }
        for b in &p.blocks {
            out.push(match b {
                Block::Picture { .. } => format!("*[Page {} is a picture]*", i + 1),
                Block::Heading { level, spans, .. } => format!("{} {}", if *level == 1 { "#" } else { "##" }, md(&plain(spans), "\\`*_[]#")),
                Block::Paragraph { spans, .. } => md_spans(spans),
            });
        }
    }
    format!("{}\n", out.join("\n\n"))
}

fn html_spans(spans: &[Span]) -> String {
    spans
        .iter()
        .map(|s| {
            let mut t = crate::convert::escape(&s.text);
            if s.bold {
                t = format!("<strong>{t}</strong>");
            }
            if s.italic {
                t = format!("<em>{t}</em>");
            }
            if s.font == "Courier New" {
                t = format!("<code>{t}</code>");
            }
            t
        })
        .collect()
}

pub fn to_html(pages: &[PageStructure], title: &str) -> String {
    let body = pages
        .iter()
        .map(|p| {
            let blocks = p
                .blocks
                .iter()
                .map(|b| match b {
                    Block::Picture { data, .. } => format!("<img src=\"data:image/jpeg;base64,{}\" alt=\"\">", crate::convert::base64(data)),
                    Block::Heading { level, spans, centred, .. } => {
                        let style = if *centred { " style=\"text-align:center\"" } else { "" };
                        format!("<h{level}{style}>{}</h{level}>", html_spans(spans))
                    }
                    Block::Paragraph { spans, centred, .. } => {
                        let style = if *centred { " style=\"text-align:center\"" } else { "" };
                        format!("<p{style}>{}</p>", html_spans(spans))
                    }
                })
                .collect::<Vec<_>>()
                .join("\n");
            format!("<section class=\"page\">\n{blocks}\n</section>")
        })
        .collect::<Vec<_>>()
        .join("\n<hr>\n");
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="InkLeaf PDF">
<title>{}</title>
<style>
  body {{ max-width: 46rem; margin: 2rem auto; padding: 0 1rem; font: 16px/1.6 system-ui, sans-serif; color: #1a1a1a; }}
  h1, h2 {{ line-height: 1.25; }}
  img {{ max-width: 100%; height: auto; border: 1px solid #ddd; }}
  hr {{ border: 0; border-top: 1px solid #ddd; margin: 2.5rem 0; }}
  code {{ font-family: ui-monospace, Consolas, monospace; }}
</style>
</head>
<body>
{body}
</body>
</html>
"#,
        crate::convert::escape(title)
    )
}
