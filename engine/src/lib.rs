// SPDX-License-Identifier: GPL-3.0-or-later
//! The engine under InkLeaf 4.0, shared by the desktop app (Qt, which calls
//! the C interface in capi.rs directly) and the Android app (through JNI).
//!
//! - `pdfium`: drawing pages and reading their text, with PDFium.
//! - `model` and `document`: what you've done to a document, with undo.
//! - `compare`: two PDFs word by word.
//! - `convert`: other files to PDF (LibreOffice, or HTML for the app to print).
//! - `decor`: watermark, page numbers, header and footer, as text per page.
//! - `editor`: a document together with PDFium, drawn the way the editor shows it.
//! - `capi`: the C interface the apps call (see include/inkleaf_engine.h).
//! - `enhance`: Enhance pages, on screen and as a copy.
//! - `ocr`: reading scanned pages with Tesseract.
//! - `pdf`: work on whole files: unlock, redact, repair, compress, protect.
//! - `pictures`: JPG to PDF, and pages as PNG or JPEG.
//! - `read`: what a file already holds: bookmarks, sticky notes, form fields.
//! - `runs`: the text already on a page, as lines to click on and edit.
//! - `send`: moving pickup files, over the same Wi-Fi or through the relay.
//! - `share`: Share securely (codes, device locks, pickup codes).
//! - `translate`: Translate PDF, all but the call to the AI.
//! - `text`: laying out text: which font each character uses, shaping, right to left.
//! - `export`: bakes a document's edits into a new PDF on save.
//! - `print`: laying pages out on paper, and saving toner, for printing.
//! - `formats`: PDF to Word, Excel, PowerPoint, Markdown, HTML and text.

pub mod capi;
pub mod compare;
pub mod convert;
pub mod decor;
pub mod document;
pub mod editor;
pub mod enhance;
pub mod export;
pub mod formats;
pub mod geometry;
pub mod model;
pub mod ocr;
pub mod pdf;
pub mod pdfium;
pub mod pictures;
pub mod print;
pub mod read;
pub mod runs;
pub mod send;
pub mod share;
pub mod text;
pub mod translate;
