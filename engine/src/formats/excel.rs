// SPDX-License-Identifier: GPL-3.0-or-later
//! PDF to Excel: each page's table on a sheet of its own, with numbers as
//! numbers Excel can add up. The same as 3.x's export-formats.ts.

use super::zipout::{core_properties, package, xml_text};
use super::{pieces, to_lines, Line};
use crate::pdfium::PdfDocument;

#[derive(Debug, Clone)]
struct Cell {
    x0: f64,
    x1: f64,
    text: String,
}

/// Finds the table in a page: each line is a row, and its words are split
/// into cells where there's a wide gap. Cell positions from every row are
/// then clustered into columns, so a value lands in the same column as the
/// ones above it even when some rows have empty cells.
pub fn page_table(lines: &[Line]) -> Vec<Vec<String>> {
    let rows: Vec<Vec<Cell>> = lines
        .iter()
        .map(|line| {
            let mut cells: Vec<Cell> = Vec::new();
            for p in &line.pieces {
                let gap = cells.last().map_or(f64::INFINITY, |c| p.x - c.x1);
                if cells.is_empty() || gap > (p.size * 1.2).max(8.0) {
                    cells.push(Cell { x0: p.x, x1: p.x + p.width, text: p.text.clone() });
                } else if let Some(current) = cells.last_mut() {
                    if gap > p.size * 0.15 && !current.text.ends_with(char::is_whitespace) {
                        current.text.push(' ');
                    }
                    current.text.push_str(&p.text);
                    current.x1 = p.x + p.width;
                }
            }
            cells.into_iter().map(|c| Cell { text: c.text.trim().to_string(), ..c }).filter(|c| !c.text.is_empty()).collect()
        })
        .collect();

    // Columns are the horizontal bands that table cells occupy: cells that
    // overlap sideways belong together, which keeps right-aligned numbers
    // under their heading. Only rows with several cells shape the columns, so
    // a long title line doesn't swallow the whole table.
    let mut shaping: Vec<&Cell> = rows.iter().filter(|r| r.len() > 1).flatten().collect();
    shaping.sort_by(|a, b| a.x0.total_cmp(&b.x0));
    let mut bands: Vec<(f64, f64)> = Vec::new();
    for c in shaping {
        match bands.last_mut() {
            Some(last) if c.x0 <= last.1 + 3.0 => last.1 = last.1.max(c.x1),
            _ => bands.push((c.x0, c.x1)),
        }
    }
    if bands.is_empty() {
        bands.push((f64::NEG_INFINITY, f64::INFINITY));
    }
    let column_of = |c: &Cell| {
        let mut best = (0, f64::NEG_INFINITY);
        for (i, b) in bands.iter().enumerate() {
            let overlap = b.1.min(c.x1) - b.0.max(c.x0);
            let score = if overlap > 0.0 { overlap } else { -(c.x0 - b.0).abs().min((c.x1 - b.1).abs()) };
            if score > best.1 {
                best = (i, score);
            }
        }
        best.0
    };
    rows.iter()
        .filter(|r| !r.is_empty())
        .map(|r| {
            let mut out = vec![String::new(); bands.len()];
            for c in r {
                let i = column_of(c);
                out[i] = if out[i].is_empty() { c.text.clone() } else { format!("{} {}", out[i], c.text) };
            }
            // trailing empty cells aren't worth keeping
            while out.last().is_some_and(String::is_empty) {
                out.pop();
            }
            out
        })
        .collect()
}

/// "1,234.50", "₹ 18,450", "12%" → numbers Excel can add up; anything else stays text.
pub fn as_number(text: &str) -> Option<f64> {
    let t: String = text.chars().filter(|c| !c.is_whitespace() && !",₹$€£".contains(*c)).collect();
    let b = t.as_bytes();
    // ^[-+(]?\d+(\.\d+)?\)?%?$
    let mut i = 0;
    if i < b.len() && b"-+(".contains(&b[i]) {
        i += 1;
    }
    let digits = |i: &mut usize| {
        let start = *i;
        while *i < b.len() && b[*i].is_ascii_digit() {
            *i += 1;
        }
        *i > start
    };
    if !digits(&mut i) {
        return None;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        if !digits(&mut i) {
            return None;
        }
    }
    if i < b.len() && b[i] == b')' {
        i += 1;
    }
    if i < b.len() && b[i] == b'%' {
        i += 1;
    }
    if i != b.len() {
        return None;
    }
    let mut n: f64 = t.chars().filter(|c| !"()%".contains(*c)).collect::<String>().parse().ok()?;
    // accounting negatives
    if t.starts_with('(') && t.ends_with(')') {
        n = -n;
    }
    if t.ends_with('%') {
        n /= 100.0;
    }
    n.is_finite().then_some(n)
}

/// A number as JavaScript writes it, for sizing columns.
fn js_number(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e21 { format!("{}", n as i64) } else { format!("{n}") }
}

fn column_name(mut n: usize) -> String {
    let mut name = Vec::new();
    n += 1;
    while n > 0 {
        let r = (n - 1) % 26;
        name.push(b'A' + r as u8);
        n = (n - 1) / 26;
    }
    name.reverse();
    String::from_utf8(name).unwrap_or_default()
}

fn sheet_xml(table: &[Vec<String>]) -> String {
    let columns = table.iter().map(Vec::len).max().unwrap_or(0);
    let mut widths = vec![8usize; columns];
    let mut rows = String::new();
    for (r, row) in table.iter().enumerate() {
        let mut cells = String::new();
        for (c, text) in row.iter().enumerate() {
            if text.is_empty() {
                continue;
            }
            let reference = format!("{}{}", column_name(c), r + 1);
            match as_number(text) {
                Some(n) => {
                    widths[c] = widths[c].max(js_number(n).chars().count());
                    // percentages keep showing as percentages
                    let style = if text.ends_with('%') { " s=\"1\"" } else { "" };
                    cells.push_str(&format!("<c r=\"{reference}\"{style}><v>{}</v></c>", js_number(n)));
                }
                None => {
                    widths[c] = widths[c].max(text.chars().count());
                    cells.push_str(&format!("<c r=\"{reference}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">{}</t></is></c>", xml_text(text)));
                }
            }
        }
        rows.push_str(&format!("<row r=\"{}\">{cells}</row>", r + 1));
    }
    // sized to their longest value, within reason
    let cols = if columns == 0 {
        String::new()
    } else {
        let list: String = widths.iter().enumerate().map(|(i, w)| format!("<col min=\"{0}\" max=\"{0}\" width=\"{1}\" customWidth=\"1\"/>", i + 1, (w + 2).min(60))).collect();
        format!("<cols>{list}</cols>")
    };
    format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">{cols}<sheetData>{rows}</sheetData></worksheet>"#
    )
}

/// Every page's table as an Excel workbook, a sheet a page.
pub fn pdf_to_excel(pdf: &PdfDocument, progress: &mut dyn FnMut(usize, usize) -> bool) -> Result<Vec<u8>, String> {
    let total = pdf.page_count();
    let mut sheets = Vec::with_capacity(total);
    for page in 0..total {
        if !progress(page, total) {
            return Err("Stopped.".into());
        }
        let (list, _, _) = pieces(pdf, page)?;
        sheets.push(sheet_xml(&page_table(&to_lines(&list))));
    }
    progress(total, total);

    let main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    let rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    let overrides: String = (1..=total)
        .map(|n| format!("<Override PartName=\"/xl/worksheets/sheet{n}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>"))
        .collect();
    let mut parts = vec![
        (
            "[Content_Types].xml".to_string(),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>{overrides}</Types>"#
            )
            .into_bytes(),
        ),
        (
            "_rels/.rels".into(),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="{rel}/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>"#
            )
            .into_bytes(),
        ),
        ("docProps/core.xml".into(), core_properties("")),
        (
            "xl/workbook.xml".into(),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="{main}" xmlns:r="{rel}"><sheets>{}</sheets></workbook>"#,
                (1..=total).map(|n| format!("<sheet name=\"Page {n}\" sheetId=\"{n}\" r:id=\"rId{n}\"/>")).collect::<String>()
            )
            .into_bytes(),
        ),
        (
            "xl/_rels/workbook.xml.rels".into(),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{}<Relationship Id="rId{}" Type="{rel}/styles" Target="styles.xml"/></Relationships>"#,
                (1..=total).map(|n| format!("<Relationship Id=\"rId{n}\" Type=\"{rel}/worksheet\" Target=\"worksheets/sheet{n}.xml\"/>")).collect::<String>(),
                total + 1
            )
            .into_bytes(),
        ),
        (
            "xl/styles.xml".into(),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="{main}"><numFmts count="1"><numFmt numFmtId="164" formatCode="0.##%"/></numFmts><fonts count="1"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>"#
            )
            .into_bytes(),
        ),
    ];
    for (n, sheet) in sheets.into_iter().enumerate() {
        parts.push((format!("xl/worksheets/sheet{}.xml", n + 1), sheet.into_bytes()));
    }
    package(&parts)
}
