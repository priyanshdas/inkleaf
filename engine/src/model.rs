// SPDX-License-Identifier: GPL-3.0-or-later
//! Everything an edit can contain, the same as InkLeaf 3.x's types.ts.
//!
//! All coordinates are in PDF user space for the page they sit on: points,
//! origin bottom-left, y going up, measured against the page *before* any
//! rotation. That way an annotation stays glued to the content when someone
//! rotates the page.
//!
//! The JSON these types read and write is the same shape 3.x used (camelCase
//! names, `"type"` telling annotations apart), so both apps and any tooling
//! can share one format.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum FontFamily {
    #[default]
    Sans,
    Serif,
    Mono,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum TextAlign {
    #[default]
    Left,
    Center,
    Right,
}

/// How a piece of text looks. Shared by new text and edits to existing text.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextStyle {
    pub text: String,
    pub size: f64,
    /// Standard PDF font, and the fallback when a custom font can't be used.
    pub font: FontFamily,
    /// A document or installed font, if one is chosen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub family: Option<String>,
    pub bold: bool,
    pub italic: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub underline: Option<bool>,
    pub color: String,
    /// Fill behind the text, or none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub align: Option<TextAlign>,
    /// 0 to 1; fully opaque when missing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opacity: Option<f64>,
}

impl TextStyle {
    pub fn opacity(&self) -> f64 {
        self.opacity.unwrap_or(1.0)
    }
    pub fn align(&self) -> TextAlign {
        self.align.unwrap_or_default()
    }
    pub fn underline(&self) -> bool {
        self.underline.unwrap_or(false)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Ink {
    pub id: String,
    pub points: Vec<[f64; 2]>,
    pub color: String,
    pub width: f64,
    pub opacity: f64,
}

/// A straight line; an arrow is the same with a head at (x2, y2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Line {
    pub id: String,
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    pub color: String,
    pub width: f64,
}

/// A rectangle or ellipse filling its box.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Shape {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub color: String,
    pub width: f64,
    pub fill: Option<String>,
}

/// A plain coloured box: highlights, whiteout and redaction all look like this.
/// Whiteout only paints over things; redaction also strips the text underneath
/// out of the file on save.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Fill {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub color: String,
}

/// Free text. (x, y) is the top-left corner of the text as you read it, and
/// `angle` is how far it's turned counter-clockwise in user space, normally
/// the page's rotation when it was placed, so it reads upright.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Text {
    pub id: String,
    #[serde(flatten)]
    pub style: TextStyle,
    pub x: f64,
    pub y: f64,
    pub angle: f64,
}

/// Where the original words of a replaced line were, and what colour to
/// paint over them with.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cover {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub color: String,
}

/// An edit to text already in the PDF: the original words are removed from
/// the file on save (`cover` marks where), and the new text goes in their place.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Replace {
    pub id: String,
    #[serde(flatten)]
    pub style: TextStyle,
    pub x: f64,
    pub y: f64,
    pub angle: f64,
    pub cover: Cover,
    pub original: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Image {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// Rotation of the picture itself; the box is always upright.
    pub angle: f64,
    /// Which of the document's assets to draw.
    pub asset: String,
}

/// A sticky note: an icon on the page with a comment behind it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Note {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub text: String,
    pub color: String,
    pub author: String,
    /// Milliseconds since 1970.
    pub created: f64,
}

/// A rubber stamp such as APPROVED or PAID, with an optional date line.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Stamp {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub label: String,
    pub color: String,
    /// Already formatted, or none for no date line.
    pub date: Option<String>,
    pub angle: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FieldKind {
    Text,
    Multiline,
    Checkbox,
    Dropdown,
}

/// A fillable form field being added to the PDF.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Field {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub kind: FieldKind,
    pub name: String,
    /// Choices, for dropdowns.
    pub options: Vec<String>,
    pub required: bool,
    pub angle: f64,
}

/// Anything that can be put on a page. Listed in the order it's drawn: later
/// ones sit on top.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Annot {
    Ink(Ink),
    Line(Line),
    Arrow(Line),
    Rect(Shape),
    Ellipse(Shape),
    Highlight(Fill),
    Whiteout(Fill),
    Redact(Fill),
    Text(Text),
    Replace(Replace),
    Image(Image),
    Note(Note),
    Stamp(Stamp),
    Field(Field),
}

impl Annot {
    pub fn id(&self) -> &str {
        match self {
            Annot::Ink(a) => &a.id,
            Annot::Line(a) | Annot::Arrow(a) => &a.id,
            Annot::Rect(a) | Annot::Ellipse(a) => &a.id,
            Annot::Highlight(a) | Annot::Whiteout(a) | Annot::Redact(a) => &a.id,
            Annot::Text(a) => &a.id,
            Annot::Replace(a) => &a.id,
            Annot::Image(a) => &a.id,
            Annot::Note(a) => &a.id,
            Annot::Stamp(a) => &a.id,
            Annot::Field(a) => &a.id,
        }
    }
}

/// One page of the document being edited: which file and page it comes from,
/// and what's been done to it as a whole.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PageRef {
    /// Stable id for this page for as long as the document is open.
    pub id: String,
    /// Which loaded PDF it comes from.
    pub src: String,
    /// Zero-based page index inside that PDF.
    pub index: usize,
    /// Extra clockwise rotation added in InkLeaf, on top of the page's own.
    pub rotation: i32,
    /// Visible area, in the page's user space, when cropped in InkLeaf.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop: Option<Rect>,
}

/// A form field's value: text (or the chosen option), or ticked/unticked.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FormValue {
    Checked(bool),
    Text(String),
}

// --- things drawn on every page --------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Watermark {
    pub text: String,
    pub size: f64,
    pub color: String,
    /// 0 to 1.
    pub opacity: f64,
    pub diagonal: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum NumberStyle {
    #[serde(rename = "n")]
    Plain,
    #[serde(rename = "n-of-total")]
    OfTotal,
    #[serde(rename = "page-n")]
    Page,
    #[serde(rename = "page-n-of-total")]
    PageOfTotal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Edge {
    Top,
    Bottom,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageNumbers {
    pub style: NumberStyle,
    pub vertical: Edge,
    pub align: TextAlign,
    pub size: f64,
    /// Number shown on the first numbered page.
    pub start: i64,
    /// Leave the first page (a cover) unnumbered.
    pub skip_first: bool,
}

/// Text across the top or bottom margin. {page}, {total}, {date} and {file}
/// are filled in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Band {
    pub left: String,
    pub center: String,
    pub right: String,
    pub size: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Decor {
    pub watermark: Option<Watermark>,
    pub numbers: Option<PageNumbers>,
    pub header: Option<Band>,
    pub footer: Option<Band>,
}

impl Decor {
    pub fn is_empty(&self) -> bool {
        self.watermark.is_none() && self.numbers.is_none() && self.header.is_none() && self.footer.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineItem {
    pub id: String,
    pub title: String,
    /// Page it opens, or none if that page has been deleted.
    pub page_id: Option<String>,
    pub children: Vec<OutlineItem>,
}

/// Form values by field name.
pub type Forms = BTreeMap<String, FormValue>;
