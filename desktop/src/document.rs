// One open PDF: the engine's editor for it, and what the window needs to
// know about its pages. The editor sits behind a lock so pages can be drawn
// in the background while the window carries on.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use inkleaf_engine::document::Document as EngineDocument;
use inkleaf_engine::editor::Editor;
use inkleaf_engine::pdf;
use inkleaf_engine::pdfium::Pdfium;

#[derive(Clone, Debug)]
pub struct Page {
    pub id: String,
    /// Size as shown (turned and cropped), in points.
    pub width: f64,
    pub height: f64,
    /// The visible part in user space: x0, y0, x1, y1.
    view: [f64; 4],
    /// Clockwise turn as shown: 0, 90, 180 or 270.
    rotation: i32,
}

impl Page {
    /// A point in the page's user space (points, y up, as the PDF and the
    /// engine have it) to the page as shown (points from its top-left
    /// corner, y down, after turning and cropping).
    pub fn to_shown(&self, x: f64, y: f64) -> (f64, f64) {
        let [x0, y0, x1, y1] = self.view;
        match self.rotation {
            90 => (y - y0, x - x0),
            180 => (x1 - x, y - y0),
            270 => (y1 - y, x1 - x),
            _ => (x - x0, y1 - y),
        }
    }

    /// The other way: a point on the page as shown to user space.
    pub fn to_user(&self, sx: f64, sy: f64) -> (f64, f64) {
        let [x0, y0, x1, y1] = self.view;
        match self.rotation {
            90 => (sy + x0, sx + y0),
            180 => (x1 - sx, sy + y0),
            270 => (x1 - sy, y1 - sx),
            _ => (sx + x0, y1 - sy),
        }
    }
}

pub struct Document {
    pub editor: Arc<Mutex<Editor>>,
    pub name: String,
    pub path: Option<PathBuf>,
    pub pages: Vec<Page>,
    /// It had a password or restrictions when opened (saving asks first).
    #[allow(dead_code)]
    pub was_protected: bool,
}

pub enum OpenError {
    /// It needs a password to open (asking for one comes with the text box).
    NeedsPassword,
    Failed(String),
}

impl Document {
    pub fn open(path: &Path) -> Result<Document, OpenError> {
        let mut bytes = std::fs::read(path).map_err(|why| OpenError::Failed(why.to_string()))?;

        // a protected file is unlocked first; the editor works on the plain copy
        let mut was_protected = false;
        if let Ok(inspection) = pdf::inspect(&bytes)
            && inspection.encrypted
        {
            was_protected = true;
            if !inspection.opens_without_password {
                return Err(OpenError::NeedsPassword);
            }
            bytes = pdf::decrypt(&bytes, "").map_err(OpenError::Failed)?;
        }

        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "Untitled.pdf".into());
        let full = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let shown = full.to_string_lossy().trim_start_matches(r"\\?\").to_string();
        let pdfium = Pdfium::running().ok_or_else(|| OpenError::Failed("PDFium hasn't been started.".into()))?;
        let doc = EngineDocument::open(bytes, &name, Some(&shown)).map_err(OpenError::Failed)?;
        let editor = Editor::new(doc, pdfium);

        let mut opened = Document {
            editor: Arc::new(Mutex::new(editor)),
            name,
            path: Some(PathBuf::from(shown)),
            pages: Vec::new(),
            was_protected,
        };
        opened.read_pages();
        Ok(opened)
    }

    /// Reads the page list again (after pages are added, turned or cropped).
    pub fn read_pages(&mut self) {
        let editor = self.editor.lock().unwrap();
        self.pages = editor
            .doc
            .pages()
            .iter()
            .map(|p| {
                let (width, height) = editor.doc.display_size(p);
                let b = editor.doc.view_box(p);
                let rotation = editor.doc.display_rotation(p).rem_euclid(360);
                Page { id: p.id.clone(), width, height, view: [b.x, b.y, b.x + b.w, b.y + b.h], rotation }
            })
            .collect();
    }

    pub fn is_dirty(&self) -> bool {
        self.editor.lock().map(|e| e.doc.is_dirty()).unwrap_or(false)
    }
}
