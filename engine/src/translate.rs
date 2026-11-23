// SPDX-License-Identifier: GPL-3.0-or-later
//! Translate PDF: everything except talking to the AI, which the apps do
//! with the service and key the user chose. The same steps as 3.x's
//! ai-tools.ts:
//!
//! 1. The page's lines, with pieces on one printed line joined (`join_lines`).
//! 2. A `Translation` hands out numbered batches (`next_batch`) of lines to send to the AI,
//!    reads its numbered replies, and asks again for lines it missed.
//! 3. Each translated line goes where the original was, on the same
//!    background and in the same ink, squeezed to fit if it's longer
//!    (`Editor::apply_translation`).

use crate::geometry::Affine;
use crate::runs::TextRun;
use std::collections::VecDeque;

/// Joins the pieces of each printed line. Many PDFs (anything justified in
/// Word, for one) place every word separately; translated one word at a
/// time they'd make no sense, so pieces on the same baseline, close enough
/// together, become one line.
pub fn join_lines(runs: &[TextRun]) -> Vec<TextRun> {
    let mut lines: Vec<TextRun> = Vec::new();
    for run in runs {
        if let Some(line) = lines.last_mut() {
            if (line.angle - run.angle).abs() < 1.0 && (line.size - run.size).abs() <= line.size * 0.15 {
                // where this piece starts, measured along and across the line so far
                let (along, across) = Affine::rotate(-line.angle).apply(run.x - line.x, run.y - line.y);
                let gap = along - line.width;
                if across.abs() < line.size * 0.35 && gap > -line.size * 0.3 && gap < line.size * 2.5 {
                    let space = gap > line.size * 0.12 && !line.text.ends_with(char::is_whitespace) && !run.text.starts_with(char::is_whitespace);
                    if space {
                        line.text.push(' ');
                    }
                    line.text.push_str(&run.text);
                    line.width = line.width.max(along + run.width);
                    line.bold &= run.bold;
                    line.italic &= run.italic;
                    line.end = run.end;
                    continue;
                }
            }
        }
        lines.push(run.clone());
    }
    lines
}

/// One request for the AI.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Batch {
    /// Give this back with the reply.
    pub id: usize,
    pub system: String,
    pub prompt: String,
    pub max_tokens: usize,
    /// For the progress message: a first go, or filling in lines it missed.
    pub retry: bool,
    /// This batch's number, and how many batches there are in this round.
    pub number: usize,
    pub of: usize,
}

/// Translating many lines one-for-one, in batches the AI can handle.
pub struct Translation {
    lines: Vec<String>,
    out: Vec<Option<String>>,
    /// The lines with letters in them; the rest stay as they are.
    todo: Vec<usize>,
    system: String,
    batch_chars: usize,
    max_lines: usize,
    queue: VecDeque<Vec<usize>>,
    sent: Vec<Vec<usize>>,
    retry: bool,
    round_size: usize,
    handed_out: usize,
}

impl Translation {
    /// `budget` is how many characters the AI can take at once; `small` is
    /// for a model on this device, which keeps its place better with fewer lines.
    pub fn new(lines: Vec<String>, language: &str, budget: usize, small: bool) -> Translation {
        let (batch_chars, max_lines) = if small { ((budget / 6).min(1500), 30) } else { ((budget / 4).min(6000), 100) };
        let system = format!(
            "You are a professional translator. Translate each numbered line into {language}. The lines come one after another from the same document, so read them together for meaning, but keep every line separate. Reply with only the translated lines, one per line, each starting with its number and a vertical bar, like \"7| translated text\". Keep numbers, names, codes, email addresses and URLs as they are. A line that is only numbers, symbols or dots stays as it is."
        );
        let mut out = vec![None; lines.len()];
        let mut todo = Vec::new();
        for (i, line) in lines.iter().enumerate() {
            // nothing to translate: keep it as it is
            if line.chars().any(char::is_alphabetic) {
                todo.push(i);
            } else {
                out[i] = Some(line.clone());
            }
        }
        let mut t = Translation {
            lines,
            out,
            todo,
            system,
            batch_chars: batch_chars.max(1),
            max_lines,
            queue: VecDeque::new(),
            sent: Vec::new(),
            retry: false,
            round_size: 0,
            handed_out: 0,
        };
        let first = t.groups(&t.todo, t.batch_chars, t.max_lines);
        t.round_size = first.len();
        t.queue = first.into();
        t
    }

    fn groups(&self, indices: &[usize], max_chars: usize, max_lines: usize) -> Vec<Vec<usize>> {
        let mut result = Vec::new();
        let (mut group, mut size) = (Vec::new(), 0);
        for &i in indices {
            let length = self.lines[i].chars().count();
            if !group.is_empty() && (size + length > max_chars || group.len() >= max_lines) {
                result.push(std::mem::take(&mut group));
                size = 0;
            }
            group.push(i);
            size += length + 6;
        }
        if !group.is_empty() {
            result.push(group);
        }
        result
    }

    /// The next request to send, or None when it's all done (then `finish`).
    pub fn next_batch(&mut self) -> Option<Batch> {
        if self.queue.is_empty() && !self.retry {
            // a second go at whatever didn't come back, a few lines at a time
            self.retry = true;
            let missing: Vec<usize> = self.todo.iter().copied().filter(|&i| self.out[i].is_none()).collect();
            let retries = self.groups(&missing, (self.batch_chars / 3).max(400), 8);
            self.round_size = retries.len();
            self.handed_out = 0;
            self.queue = retries.into();
        }
        let group = self.queue.pop_front()?;
        self.handed_out += 1;
        let size: usize = group.iter().map(|&i| self.lines[i].chars().count()).sum();
        let prompt = format!(
            "<lines>\n{}\n</lines>",
            group.iter().enumerate().map(|(n, &i)| format!("{}| {}", n + 1, one_line(&self.lines[i]))).collect::<Vec<_>>().join("\n")
        );
        let max_tokens = if self.retry { (size * 3 + 200).min(4000) } else { (size * 3 + 300).min(16000) };
        self.sent.push(group);
        Some(Batch {
            id: self.sent.len() - 1,
            system: self.system.clone(),
            prompt,
            max_tokens,
            retry: self.retry,
            number: self.handed_out,
            of: self.round_size,
        })
    }

    /// What the AI said for a batch. An empty reply (the AI failed) just
    /// leaves those lines for the second go.
    pub fn answer(&mut self, id: usize, reply: &str) {
        let Some(group) = self.sent.get(id).cloned() else { return };
        for (k, text) in read_reply(reply, group.len()).into_iter().enumerate() {
            if let Some(text) = text {
                self.out[group[k]] = Some(text);
            }
        }
    }

    /// The translated lines (one for each line given; any the AI missed stay
    /// as they were) and how many were missed. An error when nothing came back.
    pub fn finish(self) -> Result<(Vec<String>, usize), String> {
        let missed = self.todo.iter().filter(|&&i| self.out[i].is_none()).count();
        if !self.todo.is_empty() && missed == self.todo.len() {
            return Err("The AI didn't send back a translation. Try again, or pick a bigger model or another AI.".into());
        }
        Ok((self.out.into_iter().zip(self.lines).map(|(o, line)| o.unwrap_or(line)).collect(), missed))
    }
}

fn one_line(text: &str) -> String {
    // line breaks inside a line become spaces, as 3.x sent them
    let mut out = String::with_capacity(text.len());
    let mut in_break = false;
    for c in text.chars() {
        if c == '\n' || c == '\r' {
            if !in_break {
                while out.ends_with(char::is_whitespace) {
                    out.pop();
                }
                out.push(' ');
            }
            in_break = true;
        } else if in_break && c.is_whitespace() {
            continue;
        } else {
            in_break = false;
            out.push(c);
        }
    }
    out
}

/// "7| some text" → (7, "some text"), for the numbered lines the AI replies with.
fn numbered(line: &str) -> Option<(usize, &str)> {
    let line = line.trim_start();
    let digits = line.len() - line.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    if digits == 0 {
        return None;
    }
    let n: usize = line[..digits].parse().ok()?;
    let rest = line[digits..].trim_start();
    let mut chars = rest.chars();
    let mark = chars.next()?;
    if !"|｜)]:.-".contains(mark) {
        return None;
    }
    let rest = chars.as_str();
    Some((n, rest.strip_prefix(|c: char| c.is_whitespace()).unwrap_or(rest)))
}

/// What came back, by position. A model that drops, merges or garbles a
/// line only loses that one, not the whole batch.
pub fn read_reply(reply: &str, count: usize) -> Vec<Option<String>> {
    let mut got: Vec<Option<String>> = vec![None; count];
    let cleaned = reply.replace("<lines>", "").replace("</lines>", "");
    for line in cleaned.split('\n') {
        let Some((n, text)) = numbered(line) else { continue };
        let text = text.trim();
        if n >= 1 && n <= count && got[n - 1].is_none() && !text.is_empty() {
            got[n - 1] = Some(text.to_string());
        }
    }
    // a model that answered with a JSON list instead
    if got.iter().all(Option::is_none) {
        if let (Some(a), Some(b)) = (reply.find('['), reply.rfind(']')) {
            if let Ok(serde_json::Value::Array(items)) = serde_json::from_str::<serde_json::Value>(&reply[a..=b]) {
                if items.len() == count {
                    for (slot, v) in got.iter_mut().zip(items) {
                        *slot = Some(match v {
                            serde_json::Value::String(s) => s,
                            other => other.to_string(),
                        });
                    }
                }
            }
        }
    }
    got
}
