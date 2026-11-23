// SPDX-License-Identifier: GPL-3.0-or-later
//! Turning other files into PDFs: Word, Excel, PowerPoint, OpenDocument,
//! text, Markdown, CSV, web pages and pictures. The same as 3.x's to-pdf.ts.
//!
//! When LibreOffice is installed, office files go through it, which keeps
//! their layout exactly. Without it, InkLeaf's own converters turn them into
//! a print-ready HTML page, and the app prints that with the system's web
//! engine (WebView2 on Windows, WebView on Android, Qt WebEngine on Linux):
//! Word documents keep their text, headings, lists, tables and pictures;
//! spreadsheets become tables, one sheet after another; slides keep their
//! text, pictures and simple shapes. Everything happens on the device.

mod docx;
mod office;
mod pptx;
mod xlsx;
mod xml;

pub use office::{find_office, office_to_pdf, Office};
pub(crate) use xml::base64;
use serde::Serialize;

/// How the app should print an HTML page.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HtmlPage {
    /// Page size in inches; A4 when missing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<f64>,
    pub landscape: bool,
    /// Margins in inches; about 2 cm (0.8) when missing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub margin: Option<f64>,
    /// Print backgrounds and colours.
    pub backgrounds: bool,
    /// Let the page's own CSS @page size win (slides set theirs).
    pub css_page_size: bool,
    /// Load nothing but the page itself and data: pictures, and run no scripts.
    pub offline: bool,
}

/// Something the user should know about how faithful a conversion is. The
/// code is for the apps to show it in the user's language.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Note {
    pub code: &'static str,
    pub text: &'static str,
}

const BUILT_IN: Note = Note {
    code: "built-in",
    text: "Converted with InkLeaf PDF's built-in converter. For an exact copy of the layout, install LibreOffice (free) and convert again.",
};
const SIMPLIFIED: Note = Note { code: "simplified", text: "Some formatting in the Word file had no equivalent and was simplified." };
const WEB_OFFLINE: Note = Note {
    code: "web-offline",
    text: "Web pages are printed without running their scripts or loading anything from the internet, so pictures that live online won't appear.",
};

/// What converting a file gives.
#[derive(Debug, Clone, PartialEq)]
pub enum ToPdf {
    /// A finished PDF.
    Pdf { bytes: Vec<u8>, notes: Vec<Note> },
    /// An HTML page for the app to print to PDF.
    Html { html: String, page: HtmlPage, notes: Vec<Note> },
}

/// Formats LibreOffice can turn into a PDF.
pub const OFFICE_FORMATS: [&str; 10] = ["doc", "docx", "odt", "rtf", "xls", "xlsx", "ods", "ppt", "pptx", "odp"];

pub(crate) fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
    out
}

/// Styles for documents printed from HTML: plain, readable, print-friendly.
const DOC_CSS: &str = r#"
  /* ligatures would turn "office" into o-ﬃ-ce for anyone copying or searching the PDF */
  * { font-variant-ligatures: none; font-feature-settings: "liga" 0, "clig" 0; }
  body { font: 11pt/1.5 Calibri, Carlito, "Segoe UI", Arial, sans-serif; color: #1a1a1a; }
  h1 { font-size: 20pt; margin: 0 0 10pt; } h2 { font-size: 15pt; margin: 16pt 0 8pt; } h3 { font-size: 12.5pt; margin: 14pt 0 6pt; }
  p { margin: 0 0 8pt; }
  img { max-width: 100%; height: auto; }
  table { border-collapse: collapse; margin: 8pt 0 12pt; max-width: 100%; }
  td, th { border: 0.75pt solid #b5bcc0; padding: 3pt 6pt; vertical-align: top; }
  th { background: #f0f3f1; text-align: left; }
  pre, code { font-family: Consolas, "DejaVu Sans Mono", monospace; font-size: 9.5pt; }
  pre { white-space: pre-wrap; word-wrap: break-word; }
  blockquote { margin: 0 0 8pt; padding-left: 10pt; border-left: 3pt solid #d4dbd7; color: #4a5852; }
  a { color: #1d3f91; }
"#;

fn page(title: &str, body: &str, extra_css: &str) -> String {
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{}</title><style>{DOC_CSS}{extra_css}</style></head><body>{body}</body></html>",
        escape(title)
    )
}

/// A document page as 3.x printed it: A4, about 2 cm margins, backgrounds on, nothing loaded.
fn document_page() -> HtmlPage {
    HtmlPage { backgrounds: true, css_page_size: true, offline: true, ..Default::default() }
}

fn decode(data: &[u8]) -> String {
    let text = String::from_utf8_lossy(data);
    text.strip_prefix('\u{feff}').unwrap_or(&text).to_string()
}

/// RFC 4180 CSV, also accepting semicolons (common in Europe) or tabs when there are no commas.
pub fn parse_csv(text: &str) -> Vec<Vec<String>> {
    let first = text.split('\n').next().unwrap_or_default();
    let sep = if !first.contains(',') && first.contains(';') {
        ';'
    } else if first.contains('\t') && !first.contains(',') {
        '\t'
    } else {
        ','
    };
    let mut rows = Vec::new();
    let (mut row, mut cell, mut quoted) = (Vec::new(), String::new(), false);
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if quoted {
            if c == '"' && chars.peek() == Some(&'"') {
                cell.push('"');
                chars.next();
            } else if c == '"' {
                quoted = false;
            } else {
                cell.push(c);
            }
        } else if c == '"' && cell.is_empty() {
            quoted = true;
        } else if c == sep {
            row.push(std::mem::take(&mut cell));
        } else if c == '\n' || c == '\r' {
            if c == '\r' && chars.peek() == Some(&'\n') {
                chars.next();
            }
            row.push(std::mem::take(&mut cell));
            rows.push(std::mem::take(&mut row));
        } else {
            cell.push(c);
        }
    }
    if !cell.is_empty() || !row.is_empty() {
        row.push(cell);
        rows.push(row);
    }
    rows.retain(|r: &Vec<String>| r.iter().any(|c| !c.trim().is_empty()));
    rows
}

fn table_html(rows: &[Vec<String>]) -> String {
    let mut out = String::from("<table>");
    for (i, r) in rows.iter().enumerate() {
        out.push_str("<tr>");
        for c in r {
            let tag = if i == 0 { "th" } else { "td" };
            out.push_str(&format!("<{tag}>{}</{tag}>", escape(c)));
        }
        out.push_str("</tr>");
    }
    out.push_str("</table>");
    out
}

/// Bare web addresses in Markdown text become links, as GitHub-style
/// Markdown (and 3.x's converter) does.
fn autolink<'a>(events: impl Iterator<Item = pulldown_cmark::Event<'a>>) -> Vec<pulldown_cmark::Event<'a>> {
    use pulldown_cmark::{CowStr, Event, LinkType, Tag, TagEnd};
    let mut out = Vec::new();
    let mut inside = 0usize;
    for event in events {
        match &event {
            Event::Start(Tag::Link { .. } | Tag::CodeBlock(_) | Tag::Image { .. }) => inside += 1,
            Event::End(TagEnd::Link | TagEnd::CodeBlock | TagEnd::Image) => inside = inside.saturating_sub(1),
            _ => {}
        }
        let Event::Text(text) = &event else {
            out.push(event);
            continue;
        };
        if inside > 0 {
            out.push(event);
            continue;
        }
        let text = text.to_string();
        let mut rest = text.as_str();
        while let Some(start) = ["https://", "http://", "www."].iter().filter_map(|p| rest.find(p)).min() {
            // only where a word starts
            if start > 0 && !rest[..start].ends_with(|c: char| c.is_whitespace() || "(<*_~".contains(c)) {
                let skip = start + 1;
                out.push(Event::Text(CowStr::from(rest[..skip].to_string())));
                rest = &rest[skip..];
                continue;
            }
            let length = rest[start..].find(char::is_whitespace).unwrap_or(rest.len() - start);
            let address = rest[start..start + length].trim_end_matches(|c: char| ".,;:!?)'\"".contains(c));
            if address.len() <= 8 {
                out.push(Event::Text(CowStr::from(rest[..start + length].to_string())));
                rest = &rest[start + length..];
                continue;
            }
            if start > 0 {
                out.push(Event::Text(CowStr::from(rest[..start].to_string())));
            }
            let href = if address.starts_with("www.") { format!("http://{address}") } else { address.to_string() };
            out.push(Event::Start(Tag::Link { link_type: LinkType::Autolink, dest_url: CowStr::from(href), title: CowStr::from(""), id: CowStr::from("") }));
            out.push(Event::Text(CowStr::from(address.to_string())));
            out.push(Event::End(TagEnd::Link));
            rest = &rest[start + address.len()..];
        }
        if !rest.is_empty() {
            out.push(Event::Text(CowStr::from(rest.to_string())));
        }
    }
    out
}

fn extension(name: &str) -> String {
    name.rsplit_once('.').map(|(_, e)| e.to_lowercase()).unwrap_or_default()
}

/// Converts one file. `office` is LibreOffice, when it's installed (see
/// `find_office`). Pictures other than PNG and JPEG are turned into PNG by
/// the app first. An error says, readably, when a format can't be done here.
pub fn to_pdf(name: &str, data: &[u8], office: Option<&Office>) -> Result<ToPdf, String> {
    let kind = extension(name);
    let title = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    let html = |html: String, page: HtmlPage, notes: Vec<Note>| Ok(ToPdf::Html { html, page, notes });

    match kind.as_str() {
        "pdf" => return Ok(ToPdf::Pdf { bytes: data.to_vec(), notes: vec![] }),
        "jpg" | "jpeg" | "png" => {
            return Ok(ToPdf::Pdf { bytes: crate::pictures::images_to_pdf(&[data.to_vec()], crate::pictures::Fit::A4)?, notes: vec![] });
        }
        "webp" | "gif" | "bmp" => return Err(format!("Turn .{kind} pictures into PNG first.")),
        _ => {}
    }
    if let Some(office) = office.filter(|_| OFFICE_FORMATS.contains(&kind.as_str())) {
        return Ok(ToPdf::Pdf { bytes: office_to_pdf(office, name, data)?, notes: vec![] });
    }

    match kind.as_str() {
        "docx" => {
            let (body, simplified) = docx::to_html(data)?;
            let mut notes = vec![BUILT_IN];
            if simplified {
                notes.push(SIMPLIFIED);
            }
            html(page(title, &body, ""), document_page(), notes)
        }
        "xlsx" => {
            let (body, wide) = xlsx::to_html(data)?;
            let css = "td { font-size: 9.5pt; } h2 { font-size: 12pt; }";
            html(page(title, &body, css), HtmlPage { landscape: wide, margin: Some(0.5), ..document_page() }, vec![BUILT_IN])
        }
        "csv" => {
            let rows = parse_csv(&decode(data));
            if rows.is_empty() {
                return Err("This CSV file is empty.".into());
            }
            let wide = rows.iter().map(Vec::len).max().unwrap_or(0) > 7;
            html(page(title, &table_html(&rows), "td, th { font-size: 9.5pt; }"), HtmlPage { landscape: wide, margin: Some(0.5), ..document_page() }, vec![])
        }
        "pptx" => {
            let deck = pptx::to_html(data)?;
            let size = HtmlPage { width: Some(deck.width), height: Some(deck.height), margin: Some(0.0), ..document_page() };
            html(deck.html, size, vec![BUILT_IN])
        }
        "md" | "markdown" => {
            // raw HTML inside Markdown is shown as text, not run
            let source = decode(data).replace('<', "&lt;");
            let mut options = pulldown_cmark::Options::empty();
            options.insert(pulldown_cmark::Options::ENABLE_TABLES);
            options.insert(pulldown_cmark::Options::ENABLE_STRIKETHROUGH);
            options.insert(pulldown_cmark::Options::ENABLE_TASKLISTS);
            let mut body = String::new();
            pulldown_cmark::html::push_html(&mut body, autolink(pulldown_cmark::Parser::new_ext(&source, options)).into_iter());
            html(page(title, &body, ""), document_page(), vec![])
        }
        "txt" => html(page(title, &format!("<pre>{}</pre>", escape(&decode(data))), "pre { font-size: 10pt; }"), document_page(), vec![]),
        // printed as it is; scripts don't run and nothing loads from the internet
        "html" | "htm" => html(decode(data), HtmlPage { css_page_size: true, backgrounds: true, offline: true, ..Default::default() }, vec![WEB_OFFLINE]),
        _ => {
            let format = match kind.as_str() {
                "doc" => "Old Word (.doc)".to_string(),
                "odt" => "OpenDocument text".into(),
                "rtf" => "RTF".into(),
                "xls" => "Old Excel (.xls)".into(),
                "ods" => "OpenDocument spreadsheet".into(),
                "ppt" => "Old PowerPoint (.ppt)".into(),
                "odp" => "OpenDocument presentation".into(),
                other => format!(".{other}"),
            };
            Err(format!(
                "{format} files need LibreOffice to convert. It's free from libreoffice.org; once it's installed, InkLeaf PDF uses it automatically. Or save the file as .docx, .xlsx or .pptx and convert that."
            ))
        }
    }
}
