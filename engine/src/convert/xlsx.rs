// SPDX-License-Identifier: GPL-3.0-or-later
//! Excel (.xlsx) to HTML tables, one visible sheet after another, keeping
//! bold, italic, cell fills and alignment, as 3.x did with ExcelJS.

use super::escape;
use super::xml::{attr, kid, kids, Package, RELS_NS};
use roxmltree::Document;

#[derive(Debug, Clone, Default)]
struct Style {
    bold: bool,
    italic: bool,
    align: Option<String>,
    fill: Option<String>,
}

/// The column of a cell reference: "C7" → 3.
fn column(reference: &str) -> usize {
    reference.bytes().take_while(u8::is_ascii_alphabetic).fold(0, |n, b| n * 26 + (b.to_ascii_uppercase() - b'A') as usize + 1)
}

fn styles(package: &mut Package) -> Vec<Style> {
    let Some(text) = package.text("xl/styles.xml") else { return Vec::new() };
    let Ok(doc) = Document::parse(&text) else { return Vec::new() };
    let root = Some(doc.root_element());
    let fonts: Vec<(bool, bool)> = kids(kid(root, "fonts"), "font")
        .map(|f| {
            let on = |name: &'static str| kid(Some(f), name).is_some_and(|b| attr(Some(b), "val").is_none_or(|v| v != "0" && v != "false"));
            (on("b"), on("i"))
        })
        .collect();
    let fills: Vec<Option<String>> = kids(kid(root, "fills"), "fill")
        .map(|f| {
            let pattern = kid(Some(f), "patternFill");
            let solid = attr(pattern, "patternType").is_some_and(|t| t != "none");
            attr(kid(pattern, "fgColor"), "rgb").filter(|rgb| solid && rgb.len() == 8 && *rgb != "FFFFFFFF").map(|rgb| format!("#{}", &rgb[2..]))
        })
        .collect();
    kids(kid(root, "cellXfs"), "xf")
        .map(|xf| {
            let index = |name: &str| attr(Some(xf), name).and_then(|v| v.parse::<usize>().ok());
            let (bold, italic) = index("fontId").and_then(|i| fonts.get(i).copied()).unwrap_or_default();
            Style {
                bold,
                italic,
                align: attr(kid(Some(xf), "alignment"), "horizontal").map(str::to_string),
                fill: index("fillId").and_then(|i| fills.get(i).cloned().flatten()),
            }
        })
        .collect()
}

fn shared_strings(package: &mut Package) -> Vec<String> {
    let Some(text) = package.text("xl/sharedStrings.xml") else { return Vec::new() };
    let Ok(doc) = Document::parse(&text) else { return Vec::new() };
    kids(Some(doc.root_element()), "si").map(string_item).collect()
}

/// The text of a string item: plain, or rich text in runs (phonetic hints left out).
fn string_item(si: roxmltree::Node) -> String {
    si.descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "t" && !n.ancestors().any(|a| a.tag_name().name() == "rPh"))
        .filter_map(|t| t.text())
        .collect()
}

/// A number as JavaScript writes it: 351000, 0.5, 1e21.
fn number_text(raw: &str) -> String {
    match raw.parse::<f64>() {
        Ok(v) if v.fract() == 0.0 && v.abs() < 1e21 => format!("{}", v as i64),
        Ok(v) => format!("{v}"),
        Err(_) => raw.to_string(),
    }
}

/// The sheets as HTML, and whether any is wider than 7 columns (printed landscape).
pub(super) fn to_html(data: &[u8]) -> Result<(String, bool), String> {
    let mut package = Package::open(data, "Excel")?;
    let book_text = package.text("xl/workbook.xml").ok_or("This doesn't look like an Excel file.")?;
    let book = Document::parse(&book_text).map_err(|_| "This Excel file is damaged.")?;
    let rels = package.rels("xl/workbook.xml");
    let strings = shared_strings(&mut package);
    let styles = styles(&mut package);

    let mut widest = 0;
    let mut sections = Vec::new();
    for sheet in book.descendants().filter(|n| n.is_element() && n.tag_name().name() == "sheet") {
        if attr(Some(sheet), "state").is_some_and(|s| s != "visible") {
            continue;
        }
        let name = attr(Some(sheet), "name").unwrap_or("Sheet");
        let Some(file) = sheet.attribute((RELS_NS, "id")).and_then(|id| rels.get(id)).map(|r| r.target.clone()) else { continue };
        let Some(text) = package.text(&file) else { continue };
        let Ok(doc) = Document::parse(&text) else { continue };
        let data_rows: Vec<roxmltree::Node> = kids(kid(Some(doc.root_element()), "sheetData"), "row").collect();
        // every row gets as many cells as the widest one, so columns line up
        let columns = data_rows.iter().flat_map(|r| kids(Some(*r), "c")).filter_map(|c| attr(Some(c), "r").map(column)).max().unwrap_or(0);
        let mut rows = Vec::new();
        for row in data_rows {
            let mut cells: Vec<(String, Option<usize>, bool)> = vec![(String::new(), None, false); columns];
            let mut any = false;
            for (n, c) in kids(Some(row), "c").enumerate() {
                let col = attr(Some(c), "r").map(column).unwrap_or(n + 1);
                let Some(slot) = cells.get_mut(col.wrapping_sub(1)) else { continue };
                let kind = attr(Some(c), "t").unwrap_or("n");
                let value = kid(Some(c), "v").and_then(|v| v.text()).unwrap_or_default();
                let text = match kind {
                    "s" => value.parse::<usize>().ok().and_then(|i| strings.get(i).cloned()).unwrap_or_default(),
                    "inlineStr" => kid(Some(c), "is").map(string_item).unwrap_or_default(),
                    "b" => if value == "1" { "true".into() } else { "false".into() },
                    "str" | "e" => value.to_string(),
                    _ => number_text(value),
                };
                let numeric = kind == "n" && !value.is_empty();
                any |= !text.is_empty();
                *slot = (text, attr(Some(c), "s").and_then(|s| s.parse().ok()), numeric);
            }
            if !any {
                continue;
            }
            let html: String = cells
                .iter()
                .map(|(text, style, numeric)| {
                    let s = style.and_then(|i| styles.get(i)).cloned().unwrap_or_default();
                    let mut css = Vec::new();
                    if s.bold {
                        css.push("font-weight:700".to_string());
                    }
                    if s.italic {
                        css.push("font-style:italic".to_string());
                    }
                    let align = s.align.clone().or_else(|| numeric.then(|| "right".to_string()));
                    if let Some(a) = align.filter(|a| ["left", "center", "right"].contains(&a.as_str())) {
                        css.push(format!("text-align:{a}"));
                    }
                    if let Some(fill) = s.fill {
                        css.push(format!("background:{fill}"));
                    }
                    let style = if css.is_empty() { String::new() } else { format!(" style=\"{}\"", css.join(";")) };
                    format!("<td{style}>{}</td>", escape(text))
                })
                .collect();
            widest = widest.max(cells.len());
            rows.push(format!("<tr>{html}</tr>"));
        }
        if !rows.is_empty() {
            sections.push(format!("<h2>{}</h2><table>{}</table>", escape(name), rows.concat()));
        }
    }
    if sections.is_empty() {
        return Err("This spreadsheet is empty.".into());
    }
    Ok((sections.join("<div style=\"break-after:page\"></div>"), widest > 7))
}
