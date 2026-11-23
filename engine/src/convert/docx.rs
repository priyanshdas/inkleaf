// SPDX-License-Identifier: GPL-3.0-or-later
//! Word (.docx) to HTML, for printing when LibreOffice isn't installed.
//! It follows what 3.x got from the mammoth library: headings, paragraphs,
//! bold, italic, strikethrough, superscript and subscript, links, lists
//! (nested, bulleted or numbered), tables (with merged cells), pictures,
//! and footnotes at the end. Page layout, fonts and colours are left to
//! the printer's plain style.

use super::escape;
use super::xml::{attr, data_url, kid, kids, Node, Package, Rel, RELS_NS};
use roxmltree::Document;
use std::collections::HashMap;

/// Formatting a piece of text carries.
#[derive(Debug, Clone, Default, PartialEq)]
struct Format {
    bold: bool,
    italic: bool,
    strike: bool,
    sup: bool,
    sub: bool,
    link: Option<String>,
}

/// Inline content of a paragraph: formatted pieces of HTML, merged when next
/// to each other with the same formatting.
#[derive(Default)]
struct Inline {
    pieces: Vec<(Format, String)>,
}

impl Inline {
    fn push(&mut self, format: &Format, html: &str) {
        if html.is_empty() {
            return;
        }
        match self.pieces.last_mut() {
            Some((f, h)) if f == format => h.push_str(html),
            _ => self.pieces.push((format.clone(), html.to_string())),
        }
    }

    fn is_blank(&self) -> bool {
        self.pieces.iter().all(|(_, h)| h.trim().is_empty() || h == "\t")
    }

    fn html(&self) -> String {
        let mut out = String::new();
        let mut i = 0;
        while i < self.pieces.len() {
            // a link spans every piece that shares it
            if let Some(href) = &self.pieces[i].0.link {
                let mut inner = String::new();
                while i < self.pieces.len() && self.pieces[i].0.link.as_ref() == Some(href) {
                    inner.push_str(&styled(&self.pieces[i].0, &self.pieces[i].1));
                    i += 1;
                }
                out.push_str(&format!("<a href=\"{}\">{inner}</a>", escape(href)));
            } else {
                out.push_str(&styled(&self.pieces[i].0, &self.pieces[i].1));
                i += 1;
            }
        }
        out
    }
}

fn styled(f: &Format, html: &str) -> String {
    let mut out = html.to_string();
    for (on, tag) in [(f.strike, "s"), (f.sup, "sup"), (f.sub, "sub"), (f.italic, "em"), (f.bold, "strong")] {
        if on {
            out = format!("<{tag}>{out}</{tag}>");
        }
    }
    out
}

/// Whether a w:b, w:i, w:strike and the like is switched on.
fn on(node: Option<Node>) -> bool {
    node.is_some_and(|n| attr(Some(n), "val").is_none_or(|v| !matches!(v, "0" | "false" | "off" | "none")))
}

struct Reader<'p> {
    package: &'p mut Package,
    rels: HashMap<String, Rel>,
    /// Style id → name, and the numbering a paragraph style brings.
    style_names: HashMap<String, String>,
    style_numbering: HashMap<String, (String, u32)>,
    /// (numId, level) → numbered (true) or bulleted.
    ordered: HashMap<(String, u32), bool>,
    footnotes: HashMap<String, String>,
    used_notes: Vec<String>,
    simplified: bool,
}

/// Paragraph styles that need no special treatment, so aren't "simplified".
const PLAIN_STYLES: [&str; 12] =
    ["normal", "list paragraph", "body text", "no spacing", "default paragraph font", "footnote text", "endnote text", "caption", "quote", "subtitle", "title", "normal (web)"];

impl Reader<'_> {
    fn heading(&mut self, p_pr: Option<Node>) -> Option<&'static str> {
        let id = attr(kid(p_pr, "pStyle"), "val")?;
        let name = self.style_names.get(id).cloned().unwrap_or_else(|| id.to_string()).to_lowercase();
        let compact = name.replace(' ', "");
        if let Some(n) = compact.strip_prefix("heading").and_then(|n| n.parse::<u8>().ok()) {
            return Some(["h1", "h2", "h3", "h4", "h5", "h6"][(n.clamp(1, 6) - 1) as usize]);
        }
        if name == "title" {
            return Some("h1");
        }
        if !PLAIN_STYLES.contains(&name.as_str()) && !name.starts_with("toc") {
            self.simplified = true;
        }
        None
    }

    /// The list a paragraph is in: (numbered, level), or None.
    fn list(&self, p_pr: Option<Node>) -> Option<(bool, u32)> {
        let num_pr = kid(p_pr, "numPr");
        let (id, level) = match num_pr {
            Some(n) => (attr(kid(Some(n), "numId"), "val")?.to_string(), attr(kid(Some(n), "ilvl"), "val").and_then(|v| v.parse().ok()).unwrap_or(0)),
            None => self.style_numbering.get(attr(kid(p_pr, "pStyle"), "val")?)?.clone(),
        };
        // numId 0 means "no list"
        if id == "0" {
            return None;
        }
        Some((*self.ordered.get(&(id, level)).unwrap_or(&false), level))
    }

    fn inline(&mut self, node: Node, format: &Format, out: &mut Inline) {
        for child in node.children().filter(|c| c.is_element()) {
            match child.tag_name().name() {
                "r" => self.run(child, format, out),
                "hyperlink" => {
                    let href = child
                        .attribute((RELS_NS, "id"))
                        .and_then(|id| self.rels.get(id))
                        .filter(|r| r.external)
                        .map(|r| r.target.clone())
                        .or_else(|| attr(Some(child), "anchor").map(|a| format!("#{a}")));
                    let linked = Format { link: href.or_else(|| format.link.clone()), ..format.clone() };
                    self.inline(child, &linked, out);
                }
                "ins" | "smartTag" | "customXml" | "fldSimple" | "dir" | "bdo" => self.inline(child, format, out),
                "sdt" => {
                    if let Some(content) = kid(Some(child), "sdtContent") {
                        self.inline(content, format, out);
                    }
                }
                // deleted text, and anything else, is left out
                _ => {}
            }
        }
    }

    fn run(&mut self, r: Node, outer: &Format, out: &mut Inline) {
        let r_pr = kid(Some(r), "rPr");
        let style = attr(kid(r_pr, "rStyle"), "val").and_then(|id| self.style_names.get(id)).map(|n| n.to_lowercase());
        let vert = attr(kid(r_pr, "vertAlign"), "val");
        let format = Format {
            bold: on(kid(r_pr, "b")) || style.as_deref() == Some("strong"),
            italic: on(kid(r_pr, "i")) || style.as_deref() == Some("emphasis"),
            strike: on(kid(r_pr, "strike")) || on(kid(r_pr, "dstrike")),
            sup: vert == Some("superscript"),
            sub: vert == Some("subscript"),
            link: outer.link.clone(),
        };
        for c in r.children().filter(|c| c.is_element()) {
            match c.tag_name().name() {
                "t" => out.push(&format, &escape(c.text().unwrap_or_default())),
                "tab" => out.push(&format, "\t"),
                "br" | "cr" => {
                    // a page break doesn't carry over; a line break does
                    if attr(Some(c), "type").is_none_or(|t| t == "textWrapping") {
                        out.push(&format, "<br />");
                    }
                }
                "noBreakHyphen" => out.push(&format, "\u{2011}"),
                "drawing" | "pict" | "object" => {
                    if let Some(img) = self.picture(c) {
                        out.push(&Format { link: format.link.clone(), ..Default::default() }, &img);
                    } else {
                        self.simplified = true;
                    }
                }
                "footnoteReference" | "endnoteReference" => {
                    if let Some(id) = attr(Some(c), "id") {
                        let n = match self.used_notes.iter().position(|u| u == id) {
                            Some(i) => i + 1,
                            None => {
                                self.used_notes.push(id.to_string());
                                self.used_notes.len()
                            }
                        };
                        let note = format!("<sup><a href=\"#footnote-{n}\" id=\"footnote-ref-{n}\">[{n}]</a></sup>");
                        out.push(&Format { link: None, ..Default::default() }, &note);
                    }
                }
                _ => {}
            }
        }
    }

    /// A picture as <img>, from DrawingML (a:blip) or older VML (v:imagedata).
    fn picture(&mut self, node: Node) -> Option<String> {
        let blip = node.descendants().find(|n| n.is_element() && matches!(n.tag_name().name(), "blip" | "imagedata"))?;
        let id = blip.attribute((RELS_NS, "embed")).or_else(|| blip.attribute((RELS_NS, "id")))?;
        let rel = self.rels.get(id)?.clone();
        if rel.external {
            return None;
        }
        let url = data_url(&rel.target, &self.package.bytes(&rel.target)?)?;
        let alt = node
            .descendants()
            .find(|n| n.is_element() && n.tag_name().name() == "docPr")
            .and_then(|d| attr(Some(d), "descr").or_else(|| attr(Some(d), "title")))
            .unwrap_or_default();
        Some(if alt.is_empty() { format!("<img src=\"{url}\" />") } else { format!("<img alt=\"{}\" src=\"{url}\" />", escape(alt)) })
    }

    /// Body content: paragraphs, lists and tables, in order.
    fn blocks(&mut self, node: Node) -> String {
        let mut html = String::new();
        // open lists: (level, tag)
        let mut lists: Vec<(u32, &'static str)> = Vec::new();
        let close_all = |html: &mut String, lists: &mut Vec<(u32, &'static str)>| {
            while let Some((_, tag)) = lists.pop() {
                html.push_str(&format!("</li></{tag}>"));
            }
        };
        for child in node.children().filter(|c| c.is_element()) {
            match child.tag_name().name() {
                "p" => {
                    let p_pr = kid(Some(child), "pPr");
                    let mut inline = Inline::default();
                    self.inline(child, &Format::default(), &mut inline);
                    // empty paragraphs are left out, as mammoth does
                    if inline.is_blank() {
                        continue;
                    }
                    let content = inline.html();
                    if let Some((numbered, level)) = self.list(p_pr) {
                        let tag = if numbered { "ol" } else { "ul" };
                        while lists.last().is_some_and(|(l, _)| *l > level) {
                            let (_, t) = lists.pop().unwrap_or((0, "ul"));
                            html.push_str(&format!("</li></{t}>"));
                        }
                        match lists.last() {
                            Some((l, t)) if *l == level && *t == tag => html.push_str("</li><li>"),
                            Some((l, _)) if *l == level => {
                                let (_, t) = lists.pop().unwrap_or((0, "ul"));
                                html.push_str(&format!("</li></{t}><{tag}><li>"));
                                lists.push((level, tag));
                            }
                            _ => {
                                html.push_str(&format!("<{tag}><li>"));
                                lists.push((level, tag));
                            }
                        }
                        html.push_str(&content);
                    } else {
                        close_all(&mut html, &mut lists);
                        let tag = self.heading(p_pr).unwrap_or("p");
                        html.push_str(&format!("<{tag}>{content}</{tag}>"));
                    }
                }
                "tbl" => {
                    close_all(&mut html, &mut lists);
                    html.push_str(&self.table(child));
                }
                "sdt" => {
                    if let Some(content) = kid(Some(child), "sdtContent") {
                        close_all(&mut html, &mut lists);
                        html.push_str(&self.blocks(content));
                    }
                }
                "customXml" => {
                    close_all(&mut html, &mut lists);
                    html.push_str(&self.blocks(child));
                }
                _ => {}
            }
        }
        close_all(&mut html, &mut lists);
        html
    }

    fn table(&mut self, tbl: Node) -> String {
        // first, which cells are merged down into the ones below them
        let rows: Vec<Vec<(Node, usize, Option<bool>)>> = kids(Some(tbl), "tr")
            .map(|tr| {
                kids(Some(tr), "tc")
                    .map(|tc| {
                        let tc_pr = kid(Some(tc), "tcPr");
                        let span = attr(kid(tc_pr, "gridSpan"), "val").and_then(|v| v.parse().ok()).unwrap_or(1).max(1);
                        // Some(true) starts a merge down, Some(false) continues one
                        let merge = kid(tc_pr, "vMerge").map(|m| attr(Some(m), "val") == Some("restart"));
                        (tc, span, merge)
                    })
                    .collect()
            })
            .collect();
        let column_of = |row: &[(Node, usize, Option<bool>)], index: usize| row[..index].iter().map(|c| c.1).sum::<usize>();
        let mut html = String::from("<table>");
        for (r, row) in rows.iter().enumerate() {
            let header = kids(Some(tbl), "tr").nth(r).is_some_and(|tr| on(kid(kid(Some(tr), "trPr"), "tblHeader")));
            html.push_str("<tr>");
            for (i, (tc, span, merge)) in row.iter().enumerate() {
                if *merge == Some(false) {
                    continue;
                }
                let mut rowspan = 1;
                if *merge == Some(true) {
                    let col = column_of(row, i);
                    for below in &rows[r + 1..] {
                        let continues = below.iter().enumerate().any(|(j, c)| column_of(below, j) == col && c.2 == Some(false));
                        if !continues {
                            break;
                        }
                        rowspan += 1;
                    }
                }
                let tag = if header { "th" } else { "td" };
                let mut attrs = String::new();
                if *span > 1 {
                    attrs.push_str(&format!(" colspan=\"{span}\""));
                }
                if rowspan > 1 {
                    attrs.push_str(&format!(" rowspan=\"{rowspan}\""));
                }
                html.push_str(&format!("<{tag}{attrs}>{}</{tag}>", self.blocks(*tc)));
            }
            html.push_str("</tr>");
        }
        html.push_str("</table>");
        html
    }
}

fn read_styles(package: &mut Package) -> (HashMap<String, String>, HashMap<String, (String, u32)>) {
    let (mut names, mut numbering) = (HashMap::new(), HashMap::new());
    let Some(text) = package.text("word/styles.xml") else { return (names, numbering) };
    let Ok(doc) = Document::parse(&text) else { return (names, numbering) };
    for style in kids(Some(doc.root_element()), "style") {
        let Some(id) = attr(Some(style), "styleId") else { continue };
        if let Some(name) = attr(kid(Some(style), "name"), "val") {
            names.insert(id.to_string(), name.to_string());
        }
        let num_pr = kid(kid(Some(style), "pPr"), "numPr");
        if let Some(num_id) = attr(kid(num_pr, "numId"), "val") {
            let level = attr(kid(num_pr, "ilvl"), "val").and_then(|v| v.parse().ok()).unwrap_or(0);
            numbering.insert(id.to_string(), (num_id.to_string(), level));
        }
    }
    (names, numbering)
}

/// (numId, level) → numbered or bulleted.
fn read_numbering(package: &mut Package) -> HashMap<(String, u32), bool> {
    let mut out = HashMap::new();
    let Some(text) = package.text("word/numbering.xml") else { return out };
    let Ok(doc) = Document::parse(&text) else { return out };
    let root = Some(doc.root_element());
    let mut abstracts: HashMap<String, HashMap<u32, bool>> = HashMap::new();
    for a in kids(root, "abstractNum") {
        let Some(id) = attr(Some(a), "abstractNumId") else { continue };
        let levels = kids(Some(a), "lvl")
            .filter_map(|l| {
                let level = attr(Some(l), "ilvl")?.parse().ok()?;
                let format = attr(kid(Some(l), "numFmt"), "val").unwrap_or("bullet");
                Some((level, !matches!(format, "bullet" | "none")))
            })
            .collect();
        abstracts.insert(id.to_string(), levels);
    }
    for num in kids(root, "num") {
        let (Some(id), Some(abstract_id)) = (attr(Some(num), "numId"), attr(kid(Some(num), "abstractNumId"), "val")) else { continue };
        for (level, ordered) in abstracts.get(abstract_id).cloned().unwrap_or_default() {
            out.insert((id.to_string(), level), ordered);
        }
    }
    out
}

/// The Word document's body as HTML, and whether anything had to be simplified.
pub(super) fn to_html(data: &[u8]) -> Result<(String, bool), String> {
    let mut package = Package::open(data, "Word")?;
    let text = package.text("word/document.xml").ok_or("This doesn't look like a Word file.")?;
    let doc = Document::parse(&text).map_err(|_| "This Word file is damaged.")?;
    let body = kid(Some(doc.root_element()), "body").ok_or("This Word file has no body.")?;
    let rels = package.rels("word/document.xml");
    let (style_names, style_numbering) = read_styles(&mut package);
    let ordered = read_numbering(&mut package);
    let footnote_part = rels.values().find(|r| r.target.ends_with("footnotes.xml")).map(|r| r.target.clone()).unwrap_or_else(|| "word/footnotes.xml".into());
    let footnote_text = package.text(&footnote_part);
    let mut reader = Reader {
        package: &mut package,
        rels,
        style_names,
        style_numbering,
        ordered,
        footnotes: HashMap::new(),
        used_notes: Vec::new(),
        simplified: false,
    };
    let mut html = reader.blocks(body);

    // footnotes, numbered in the order they're first referred to
    if !reader.used_notes.is_empty() {
        if let Some(notes) = footnote_text.as_deref().and_then(|t| Document::parse(t).ok()) {
            for note in kids(Some(notes.root_element()), "footnote") {
                if let Some(id) = attr(Some(note), "id") {
                    let content = reader.blocks(note);
                    reader.footnotes.insert(id.to_string(), content);
                }
            }
        }
        html.push_str("<ol>");
        for (n, id) in reader.used_notes.clone().iter().enumerate() {
            let n = n + 1;
            let content = reader.footnotes.get(id).cloned().unwrap_or_default();
            html.push_str(&format!("<li id=\"footnote-{n}\">{content}<p><a href=\"#footnote-ref-{n}\">↑</a></p></li>"));
        }
        html.push_str("</ol>");
    }
    Ok((html, reader.simplified))
}
