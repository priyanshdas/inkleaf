# InkLeaf PDF 4.0: progress

Where the native rewrite stands. A box is ticked only once Priyansh has
checked it works on his PC. Items marked *(built, waiting for a check)* are
finished and pass their tests here, but haven't been confirmed yet; empty
ones are still to do. 4.0 ships when it does everything 3.x does, so the
lists below follow 3.x's own features.

Last updated: 24 Nov 2026, 01:25.

## The plan

- [x] **Step 1: the shared engine** (Rust, with PDFium for drawing): done 24 Nov 2026
- [ ] **Step 2: the desktop app** (Qt Widgets, C++, Windows and Linux): started; the window and the page viewer are built
- [ ] **Step 3: the Android app** (Kotlin, Jetpack Compose): not started
- [ ] Later: Mac and iPhone
- [ ] Later: InkLeaf Docs, spreadsheets, slides and notes on the same engine

Electron 3.x stays the released version until 4.0 matches it.

## Waiting for your check

The desktop app's first part: the window and the page viewer (build steps in `desktop/README.md`). Check:

- The welcome screen, and opening PDFs (button, drag and drop, recent files, a password-protected one)
- Tabs: several files open, switching, closing
- Ribbon and classic toolbar (View › Classic toolbar, and back from the InkLeaf menu › Layout); folding the ribbon with Ctrl+F1
- Scrolling, Page Up and Page Down, the page box, Ctrl and the mouse wheel to zoom, the zoom menu, fit width and fit page
- Thumbnails follow the page and take you to a page when clicked
- Light, dark and match-system themes
- Pages look sharp at 125% and 150% Windows scaling

And the second part, find, copy and print:

- Ctrl+F: matches marked in yellow, the current one in orange; Enter and Shift+Enter step through, Esc closes; the match case button
- Selecting text by dragging (also across pages), double-click for a word, Shift-click to stretch, Ctrl+A for all of it
- Ctrl+C or right-click › Copy, then paste into Notepad: the words come out right
- Print (Ctrl+P): all pages, a range, the current page; a wide page turns to fit the paper (try "Microsoft Print to PDF")

## Working on now

Step 2, the desktop app. Built so far: the window, the page viewer, find, copying text and printing (waiting for your check). Next: adding text, drawing, highlights and shapes, the properties panel, undo, and saving.

---

## Step 1: the engine

### Set-up

- [x] New repo, InkLeaf Native (`engine/` and `android/` now; `desktop/` to come)
- [x] PDFium pinned to the build 3.x ships (chromium/8057), fetched and hash-checked by `tools/fetch-pdfium.mjs`
- [x] One C header for both apps (`engine/include/inkleaf_engine.h`, 121 functions)
- [x] Builds and passes its tests on Windows and Linux
- [x] Decided where the repo lives on GitHub: a separate private repo for now (`priyanshdas/inkleaf-native`), moved into `priyanshdas/inkleaf`'s main when 4.0 is ready (a branch there would be public)
- [x] Pushed to the private repo
- [x] Builds run automatically on GitHub (Windows, Linux, Android): `.github/workflows/engine.yml`, on Rust 1.100 as `rust-toolchain.toml` pins it
- [x] ARM builds: Linux arm64 and Windows on ARM, built on every GitHub run
- [x] Android build (NDK r29, as 3.x; Android 7.0 and newer; 64-bit and 32-bit phones and the emulators; ready for 16 KB pages), with `node tools/build-android.mjs`
- [x] The JNI layer for the Kotlin app (`Native.kt`, 111 calls, all tested in a Java VM)

### Drawing pages

- [x] Any page at any zoom, drawn on PDFium's own thread (safe from any app thread)
- [x] InkLeaf's crop and page turns, and the file's own
- [x] Tiles, for deep zoom without huge pictures
- [x] Pixel order for Qt (BGRA) and Android (RGBA)
- [x] Cancelling drawing for pages scrolled past
- [x] Form fields drawn (PDFium leaves them out unless asked)
- [x] Opening password-protected files, with clear errors for wrong passwords and damaged files

### Editing (the edit model)

- [x] Everything a 3.x document holds, in the same JSON shape
- [x] Undo and redo, cheap however big the document
- [x] Pages: reorder, turn, delete, crop, insert from other files
- [x] Marks: pen, line, arrow, box, ellipse, highlight, whiteout, redact, text, edited text, pictures, sticky notes, stamps, form fields
- [x] Watermark, page numbers, header and footer
- [x] Bookmarks
- [x] Unsaved changes tracked, including edits made while saving
- [x] Insert blank pages

### Text

- [x] The 14 standard PDF fonts
- [x] Installed fonts and the document's own fonts (TrueType, CFF, .ttc collections)
- [x] Every script with a language-pack font: shaped properly (Hindi, Bengali, Arabic…), right to left where it should be
- [x] Measuring text, so the screen and the saved file agree
- [x] Knowing which language packs some text needs
- [x] The text on a page as lines, with font, size, angle and colour
- [x] Clicking a line gives a ready edit (cover colour, size, colour, and the file's own font when it's safe)
- [x] Search across pages, matching case or not
- [x] Selecting text: the word under the pointer, and the text and outline of a dragged selection
- [x] Copying selected text out

### Saving

- [x] Page order, turns, crops, pages from other files
- [x] True redaction: redacted and replaced words removed from the file
- [x] Deleted pages really leave the file (even when a bookmark or field pointed at them)
- [x] Pen, lines, arrows, boxes, ellipses, highlights, whiteout
- [x] Text and edited text, fonts subset into the file, copyable back out
- [x] Stamps
- [x] Pictures and signatures (PNG transparency kept)
- [x] Watermark, page numbers, header and footer
- [x] Sticky notes as standard PDF comments
- [x] Bookmarks
- [x] Filling in forms (text, tick boxes, radio buttons, dropdowns, lists), any script
- [x] New form fields as real, fillable fields
- [x] Extract and split (a new file keeps a working form)

### Reading what a file already holds

- [x] Its bookmarks (named destinations too)
- [x] Its sticky notes, read in as editable notes (also when inserting pages)
- [x] Its form fields, for the form layer

### Whole-file tools

- [x] Unlock PDF
- [x] Protect PDF (AES-256)
- [x] Compress PDF
- [x] Repair PDF
- [x] Redact PDF
- [x] PDF to JPG (pages as PNG or JPEG, edits included)
- [x] JPG to PDF (pictures as pages)
- [x] PDF to PDF/A (PDF/A-2b; check once with veraPDF on a real file)
- [x] Compare PDF
- [x] OCR: scanned pages get invisible words over them (Tesseract loaded at run time, any of its languages, sideways scans too)
- [x] Enhance pages: on screen and as an enhanced copy, the same as 3.x to the pixel; the copy now keeps the pages' words searchable
- [x] Share securely: share codes, receive codes, PDFs locked to a device, pickup codes, all opening both ways with 3.x
- [x] Share securely: sending a pickup straight over the same Wi-Fi and through the relay, both ways with 3.x
- [x] Translate PDF: lines read and joined, sent to the AI in batches with 3.x's instructions, missed lines asked for again, and put back on each page in place (the apps make the AI call)

### Conversion

Decided 23 Nov 2026: 4.0 uses the system's own web engine to print HTML and
web pages (WebView2 on Windows, WebView on Android, Qt WebEngine from the
Linux packages), so the installer stays small. The engine makes the HTML.

- [x] Word, Excel, PowerPoint, OpenDocument, CSV, text and Markdown to PDF: LibreOffice when installed, otherwise the built-in converters' print-ready HTML, matching 3.x's (checked against mammoth, ExcelJS and 3.x's own PowerPoint reader)
- [x] PDF to Word, Excel, PowerPoint, Markdown, HTML and text: the same structure as 3.x (checked against its own code), Office files written by the engine itself (they open in Word, Excel and PowerPoint)

---

## Step 2: the desktop app (Qt)

### The window

- [ ] Start screen: open, recent files, new blank PDF *(built, waiting for a check; new blank PDF comes later)*
- [ ] Tabs, one per open document *(built, waiting for a check)*
- [ ] Ribbon or classic toolbar, as in 3.x *(built, waiting for a check)*
- [ ] All tools page (Ctrl+K), searchable, grouped as in 3.x
- [ ] Page view: continuous scroll and single page, zoom, fit width, fit page *(built, waiting for a check; single page comes later)*
- [ ] Thumbnails sidebar, dragging to reorder *(built, waiting for a check; dragging comes later)*
- [ ] Bookmarks panel (edit, drag, nest)
- [ ] Comments panel
- [ ] Settings (Ctrl+,): theme, language, defaults
- [ ] Light and dark themes that follow the system *(built, waiting for a check)*
- [ ] The interface in 30 languages (3.x's translations)

### Tools

- [ ] Edit existing text (click a line, retype)
- [ ] Add text, with fonts, size, colour, alignment, background
- [ ] Pen, highlighter, shapes, lines, arrows
- [ ] Whiteout and redact
- [ ] Sticky notes
- [ ] Stamps (Approved, Paid… and custom)
- [ ] Sign: draw, type or upload, saved signatures
- [ ] Pictures
- [ ] Fill forms, and design new form fields
- [ ] Select and copy text *(built, waiting for a check)*
- [ ] Find (Ctrl+F) *(built, waiting for a check)*
- [ ] Print (Ctrl+P) with preview *(built, waiting for a check; the preview comes later)*
- [ ] Pages: reorder, rotate, delete, insert blank, insert from PDF, crop, extract, split
- [ ] Watermark, page numbers, header and footer dialogs
- [ ] Compress, repair, unlock, protect, PDF/A, compare
- [ ] OCR, with language packs downloaded on demand (ship the Tesseract DLLs in the installer; unpack 3.x's gzipped packs when they're downloaded)
- [ ] Enhance pages
- [ ] Convert to and from PDF, web page to PDF (printing HTML with WebView2 on Windows, Qt WebEngine on Linux)
- [ ] Scan to PDF (WIA and TWAIN on Windows, SANE on Linux)
- [ ] Ask this PDF, AI Summarizer, Translate PDF (optional, with keys kept in the system keychain)
- [ ] Share securely, receive codes
- [ ] Phone ↔ computer (pair by QR code, send files over Wi-Fi)

### Looking after the user's work

- [ ] Auto-save
- [ ] Crash recovery (unsaved work, new documents too)
- [ ] Default PDF app offer
- [ ] Opening PDFs from downloads and the command line
- [ ] Windows Explorer thumbnails and preview (3.x's native module)

---

## Step 3: the Android app (Compose)

- [x] The engine built for Android, with the JNI layer (see Step 1)
- [ ] Files screen: recent files, open from storage and other apps
- [ ] Reading view: smooth scrolling and zoom, thumbnails, bookmarks
- [ ] Editing tools, sized for touch (the same tools as desktop)
- [ ] Fill and sign forms
- [ ] Scan with the camera
- [ ] OCR (Tesseract built for Android) and web page to PDF (printing with WebView)
- [ ] Phone ↔ computer
- [ ] Sharing PDFs into and out of the app
- [ ] The existing Kotlin screens brought over

---

## Carrying over from 3.x

- [ ] Use the same settings folder (`%APPDATA%\Inkleaf`, `~/.config/Inkleaf`)
- [ ] One-time import of saved signatures, styles and preferences (from Electron's storage)
- [ ] One-time import of AI keys (Electron safeStorage; the tauri branch's `keys.rs` already reads them)
- [ ] Language packs already downloaded keep working

## Release

- [ ] Windows installer that replaces a 3.x install cleanly on update
- [ ] Microsoft Store package
- [ ] Linux packages
- [ ] Flathub (submission pending; reviewers asked to look again in 2–3 months)
- [ ] Code signing for 4.0's files
- [ ] Android release (Play Store and the direct download)
- [ ] Website and roadmap updated for the 4.0 release
