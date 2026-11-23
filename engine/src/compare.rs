// SPDX-License-Identifier: GPL-3.0-or-later
//! Comparing two PDFs word by word: which words were removed from the first
//! and which were added in the second, with where each sits on its page, so
//! the app can mark them side by side and step through the changes. The
//! port of 3.x's compare.ts.
//!
//! It works on the text, not the pixels: it finds the smallest set of words
//! to remove and add to turn one version into the other (Myers' diff),
//! first line by line and then word by word inside the lines that changed,
//! which keeps it quick even for long documents.

use crate::pdfium::{PdfDocument, Pdfium};
use crate::runs::{outline, runs};
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Word {
    pub text: String,
    /// Page index in its file.
    pub page: usize,
    /// Corners in user space: top-left, top-right, bottom-right, bottom-left.
    pub quad: [[f64; 2]; 4],
}

/// One change: words taken out of the first file, words put into the second.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Change {
    pub removed: Vec<Word>,
    pub added: Vec<Word>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Op {
    Same(usize, usize),
    Removed(usize),
    Added(usize),
}

/// Myers' shortest edit script between two lists, or None when they differ
/// by more than `limit` edits (too different to be worth showing).
fn diff(a: &[String], b: &[String], limit: usize) -> Option<Vec<Op>> {
    let (n, m) = (a.len() as isize, b.len() as isize);
    let max = (n + m) as usize;
    let offset = max as isize + 1;
    let mut v = vec![0isize; 2 * max + 3];
    let mut trace: Vec<Vec<isize>> = Vec::new();
    let mut found = None;
    'search: for d in 0..=max.min(limit) as isize {
        trace.push(v.clone());
        let mut k = -d;
        while k <= d {
            let at = |k: isize| (offset + k) as usize;
            let down = k == -d || (k != d && v[at(k - 1)] < v[at(k + 1)]);
            let mut x = if down { v[at(k + 1)] } else { v[at(k - 1)] + 1 };
            let mut y = x - k;
            while x < n && y < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            v[at(k)] = x;
            if x >= n && y >= m {
                found = Some(d);
                break 'search;
            }
            k += 2;
        }
    }
    let found = found?;
    trace.push(v);

    // walk back through the saved frontiers to recover the edits
    let mut ops = Vec::new();
    let (mut x, mut y) = (n, m);
    for d in (1..=found).rev() {
        let prev = &trace[d as usize];
        let k = x - y;
        let at = |k: isize| (offset + k) as usize;
        let down = k == -d || (k != d && prev[at(k - 1)] < prev[at(k + 1)]);
        let pk = if down { k + 1 } else { k - 1 };
        let px = prev[at(pk)];
        let py = px - pk;
        while x > px && y > py {
            x -= 1;
            y -= 1;
            ops.push(Op::Same(x as usize, y as usize));
        }
        if down {
            y -= 1;
            ops.push(Op::Added(y as usize));
        } else {
            x -= 1;
            ops.push(Op::Removed(x as usize));
        }
    }
    while x > 0 && y > 0 {
        x -= 1;
        y -= 1;
        ops.push(Op::Same(x as usize, y as usize));
    }
    ops.reverse();
    Some(ops)
}

struct Line {
    text: String,
    words: Vec<Word>,
}

/// Every line of text in a file, as words with their outlines.
fn lines_of(pdf: &PdfDocument) -> Result<Vec<Line>, String> {
    let mut lines = Vec::new();
    for page in 0..pdf.page_count() {
        let text = pdf.text(page)?;
        // in reading order, top to bottom then left to right, rather than the
        // order the file happens to write them in: an edited line is usually
        // written last, and should still line up with the line it replaced
        let mut found = runs(&text);
        found.sort_by(|a, b| {
            let row = |r: &crate::runs::TextRun| (-r.y / (r.size.max(1.0) * 0.5)).round() as i64;
            row(a).cmp(&row(b)).then(a.x.total_cmp(&b.x))
        });
        for run in found {
            let mut words = Vec::new();
            let mut start: Option<usize> = None;
            for i in run.start..=run.end {
                let blank = i == run.end || text.chars[i].ch.is_whitespace();
                match (blank, start) {
                    (false, None) => start = Some(i),
                    (true, Some(s)) => {
                        let word: String = text.chars[s..i].iter().map(|c| c.ch).collect();
                        if let Some(quad) = outline(&text, s, i).into_iter().next() {
                            words.push(Word { text: word, page, quad });
                        }
                        start = None;
                    }
                    _ => {}
                }
            }
            if !words.is_empty() {
                let text = words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ");
                lines.push(Line { text, words });
            }
        }
    }
    Ok(lines)
}

/// Words removed and added, grouped into changes in reading order.
fn changes(a: &[Line], b: &[Line]) -> Option<Vec<Change>> {
    let texts = |lines: &[Line]| lines.iter().map(|l| l.text.clone()).collect::<Vec<_>>();
    let by_line = diff(&texts(a), &texts(b), 3000)?;
    let mut out = Vec::new();
    let (mut removed_lines, mut added_lines): (Vec<&Line>, Vec<&Line>) = (Vec::new(), Vec::new());

    let flush = |removed_lines: &mut Vec<&Line>, added_lines: &mut Vec<&Line>, out: &mut Vec<Change>| {
        if removed_lines.is_empty() && added_lines.is_empty() {
            return;
        }
        // within the changed block, find exactly which words differ
        let aw: Vec<&Word> = removed_lines.iter().flat_map(|l| &l.words).collect();
        let bw: Vec<&Word> = added_lines.iter().flat_map(|l| &l.words).collect();
        let words = |list: &[&Word]| list.iter().map(|w| w.text.clone()).collect::<Vec<_>>();
        match diff(&words(&aw), &words(&bw), 2000) {
            None => out.push(Change { removed: aw.into_iter().cloned().collect(), added: bw.into_iter().cloned().collect() }),
            Some(ops) => {
                let mut current: Option<Change> = None;
                for op in ops {
                    match op {
                        Op::Same(..) => {
                            if let Some(c) = current.take() {
                                out.push(c);
                            }
                        }
                        Op::Removed(i) => current.get_or_insert_with(Change::default).removed.push(aw[i].clone()),
                        Op::Added(j) => current.get_or_insert_with(Change::default).added.push(bw[j].clone()),
                    }
                }
                if let Some(c) = current {
                    out.push(c);
                }
            }
        }
        removed_lines.clear();
        added_lines.clear();
    };
    for op in by_line {
        match op {
            Op::Same(..) => flush(&mut removed_lines, &mut added_lines, &mut out),
            Op::Removed(i) => removed_lines.push(&a[i]),
            Op::Added(j) => added_lines.push(&b[j]),
        }
    }
    flush(&mut removed_lines, &mut added_lines, &mut out);
    Some(out)
}

/// Compares two PDFs (unlocked bytes) word by word.
pub fn compare(pdfium: &Pdfium, first: &[u8], second: &[u8]) -> Result<Vec<Change>, String> {
    let open = |bytes: &[u8]| pdfium.open(bytes.to_vec().into(), None).map_err(|e| e.to_string());
    let (a, b) = (lines_of(&open(first)?)?, lines_of(&open(second)?)?);
    changes(&a, &b).ok_or_else(|| "These files are too different to compare word by word.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(s: &str) -> Vec<String> {
        s.split_whitespace().map(str::to_string).collect()
    }

    #[test]
    fn shortest_edits() {
        let ops = diff(&words("the quick brown fox"), &words("the slow brown dog fox"), 100).unwrap();
        let removed: Vec<usize> = ops.iter().filter_map(|o| if let Op::Removed(i) = o { Some(*i) } else { None }).collect();
        let added: Vec<usize> = ops.iter().filter_map(|o| if let Op::Added(j) = o { Some(*j) } else { None }).collect();
        assert_eq!(removed, [1], "quick");
        assert_eq!(added, [1, 3], "slow, dog");
        assert!(diff(&words("a b c"), &words("a b c"), 0).unwrap().iter().all(|o| matches!(o, Op::Same(..))));
        assert!(diff(&words("a b c d"), &words("w x y z"), 3).is_none(), "too different within the limit");
        assert_eq!(diff(&[], &words("new"), 10).unwrap(), [Op::Added(0)]);
    }
}
