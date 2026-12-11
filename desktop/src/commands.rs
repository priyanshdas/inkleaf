// Every command the window has, by name, as in 3.x (the names match its
// data-command and data-tool marks). The ribbon, the menus and the keyboard
// all go through these, so a command is wired up once and works from
// wherever it's started.
//
// Commands that aren't built yet still get their button, greyed out, so the
// window has its full shape while the rest is filled in.

pub struct Command {
    pub name: &'static str,
    pub label: &'static str,
    pub icon: &'static str,
    /// The shortcut, written the way it's shown ("Ctrl+S"); empty for none.
    pub key: &'static str,
    /// Longer words for the tooltip.
    pub tip: &'static str,
}

const fn c(name: &'static str, label: &'static str, icon: &'static str, key: &'static str, tip: &'static str) -> Command {
    Command { name, label, icon, key, tip }
}

pub static COMMANDS: &[Command] = &[
    // file
    c("open", "Open", "folder-open", "Ctrl+O", "Open a PDF, a recent file, or make a new one."),
    c("new", "New blank PDF", "file-text", "Ctrl+N", ""),
    c("save", "Save", "save", "Ctrl+S", ""),
    c("save-as", "Save as", "file-down", "Ctrl+Shift+S", ""),
    c("print", "Print", "printer", "Ctrl+P", ""),
    c("close-tab", "Close tab", "x", "Ctrl+W", ""),
    c("quit", "Quit", "", "Ctrl+Q", ""),
    c("about", "About InkLeaf PDF", "info", "", ""),
    c("donate", "Buy me a coffee", "coffee", "", "InkLeaf PDF is free. If it helps you, you can buy me a coffee on Ko-fi"),
    c("convert-to-pdf", "Convert to PDF", "file-input", "", "Word, Excel, PowerPoint, pictures and more."),
    c("all-tools", "All tools", "layout-grid", "", "Merge, scan, compress, translate…"),
    // editing
    c("undo", "Undo", "undo-2", "Ctrl+Z", ""),
    c("redo", "Redo", "redo-2", "Ctrl+Y", ""),
    c("cut", "Cut", "scissors", "Ctrl+X", ""),
    c("copy", "Copy", "copy", "Ctrl+C", ""),
    c("paste", "Paste", "clipboard-paste", "Ctrl+V", ""),
    c("duplicate", "Duplicate", "layers", "Ctrl+D", ""),
    c("find", "Find", "search", "Ctrl+F", ""),
    // pages
    c("prev-page", "Previous page", "chevron-left", "PgUp", ""),
    c("next-page", "Next page", "chevron-right", "PgDown", ""),
    c("insert-blank", "Blank page", "file-plus-2", "", ""),
    c("insert-pdf", "Another PDF", "file-plus", "", ""),
    c("insert-scan", "From scanner", "printer", "", ""),
    c("form-builder", "Form fields", "text-cursor", "", ""),
    c("decor", "Watermark & numbers", "droplets", "", "Watermarks, page numbers, headers and footers."),
    c("rotate-left", "Rotate left", "rotate-ccw", "", ""),
    c("rotate-right", "Rotate right", "rotate-cw", "", ""),
    c("delete-pages", "Delete pages", "trash-2", "", ""),
    c("extract", "Extract pages", "file-output", "", ""),
    c("split", "Split document", "scissors", "", ""),
    c("crop", "Crop pages", "crop", "", ""),
    c("uncrop-all", "Remove crop", "maximize-2", "", ""),
    c("enhance", "Enhance pages", "contrast", "Ctrl+Shift+E", ""),
    // review
    c("show-comments", "Show comments", "message-square", "", ""),
    c("compare", "Compare", "git-compare", "", ""),
    c("protect", "Password", "shield-check", "", ""),
    c("secure-share", "Share securely", "qr-code", "", ""),
    c("link-send", "Send to phone", "smartphone", "", ""),
    // convert
    c("images-to-pdf", "Pictures", "images", "", ""),
    c("web-to-pdf", "Web page", "globe", "", ""),
    c("scan-to-pdf", "Scan", "scan-line", "", ""),
    c("convert-from-pdf", "Convert PDF to…", "file-output", "", "Word, Excel, PowerPoint, pictures and more."),
    c("ocr", "Recognise text", "scan-text", "", "Makes scans searchable and copyable (OCR)."),
    c("compress", "Compress", "file-archive", "", ""),
    c("pdf-to-pdfa", "PDF/A", "archive", "", ""),
    c("repair", "Repair", "wrench", "", ""),
    // AI
    c("ai-summarize", "Summarize", "sparkles", "", ""),
    c("ai-translate", "Translate", "languages", "", ""),
    c("ai-ask", "Ask this PDF", "message-circle-question", "", ""),
    c("ai-settings", "AI settings", "settings-2", "", ""),
    // view
    c("zoom-in", "Zoom in", "zoom-in", "Ctrl+=", ""),
    c("zoom-out", "Zoom out", "zoom-out", "Ctrl+-", ""),
    c("zoom-reset", "Actual size", "ratio", "Ctrl+0", ""),
    c("zoom-fit-width", "Fit width", "maximize-2", "Ctrl+1", ""),
    c("zoom-fit-page", "Fit page", "file-text", "Ctrl+2", ""),
    c("mode-continuous", "Continuous scroll", "rectangle-vertical", "", ""),
    c("mode-spread", "Two pages side by side", "columns-2", "", ""),
    c("mode-single", "One page at a time", "book-open", "", ""),
    c("reading-rtl", "Read right to left", "arrow-right-left", "", ""),
    c("toggle-sidebar", "Pages", "panel-left", "Ctrl+B", "Show or hide pages"),
    c("show-bookmarks", "Bookmarks", "bookmark", "", ""),
    c("toggle-inspector", "Properties", "panel-right", "Ctrl+I", "Show or hide properties"),
    c("theme-system", "Match system", "monitor", "", ""),
    c("theme-light", "Light", "sun", "", ""),
    c("theme-dark", "Dark", "moon", "", ""),
    c("new-window", "New window", "app-window", "Ctrl+Shift+N", ""),
    c("fullscreen", "Full screen", "fullscreen", "F11", ""),
    c("language", "Language", "languages", "", ""),
    c("toggle-ribbon", "Classic toolbar", "panel-left", "", "Go back to the tool rail and toolbar InkLeaf PDF had before."),
    // tools: one is on at a time
    c("tool:select", "Select", "mouse-pointer-2", "V", "Pick, move and resize anything you’ve added. Drag across the PDF’s own words to copy them."),
    c("tool:hand", "Pan", "hand", "H", "Drag the page around. Hold Space to do this with any tool."),
    c("tool:edit-text", "Edit text", "text-cursor-input", "E", "Click a line in the PDF and retype it. The old words are removed from the file when you save."),
    c("tool:text", "Add text", "type", "T", "Click anywhere on the page and type."),
    c("tool:pen", "Draw", "pen-line", "P", "Draw freehand, like with a pen."),
    c("tool:highlight", "Highlight", "highlighter", "M", "Drag across text to highlight it."),
    c("tool:rect", "Shapes", "shapes", "R", "Rectangles, ellipses, lines and arrows."),
    c("tool:ellipse", "Ellipse", "circle", "", ""),
    c("tool:line", "Line", "minus", "", ""),
    c("tool:arrow", "Arrow", "move-up-right", "", ""),
    c("tool:whiteout", "White-out", "rectangle-horizontal", "W", "Cover part of the page with white, to hide it or write over it."),
    c("tool:redact", "Redact", "eye-off", "B", "Black out private text. It’s deleted from the file when you save."),
    c("tool:eraser", "Erase", "eraser", "X", "Click things you’ve added to remove them."),
    c("tool:note", "Comment", "message-square", "N", "Pin a comment to the page. Other PDF apps show it too."),
    c("tool:stamp", "Stamp", "stamp", "K", "Approved, Paid, Confidential and more, with the date if you like."),
    c("tool:sign", "Sign", "signature", "", "Draw, type or upload your signature."),
    c("tool:image", "Image", "image", "", "Place a picture on the page."),
];

pub fn find(name: &str) -> &'static Command {
    COMMANDS.iter().find(|c| c.name == name).unwrap_or_else(|| panic!("There's no command called \"{name}\""))
}

/// The command a key press starts. Tool letters only count when no
/// modifier is held.
pub fn for_key(key: &str, ctrl: bool, shift: bool, alt: bool) -> Option<&'static str> {
    let mut want = String::new();
    if ctrl {
        want += "ctrl+";
    }
    if shift {
        want += "shift+";
    }
    if alt {
        want += "alt+";
    }
    want += &match key {
        "pageup" => "pgup".to_string(),
        "pagedown" => "pgdown".to_string(),
        "+" => "=".to_string(),
        other => other.to_lowercase(),
    };
    COMMANDS.iter().find(|c| !c.key.is_empty() && c.key.to_lowercase() == want).map(|c| c.name)
}

/// The tooltip 3.x showed: the label and shortcut, then the longer words.
pub fn tooltip(c: &Command) -> String {
    let head = if c.key.is_empty() { c.label.to_string() } else { format!("{} ({})", c.label, c.key) };
    if c.tip.is_empty() { head } else { format!("{head}\n{}", c.tip) }
}
