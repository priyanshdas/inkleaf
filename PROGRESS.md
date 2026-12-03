# InkLeaf PDF 4.0: progress

Where the native rewrite stands. A box is ticked only once Priyansh has
checked it works on his PC. Items marked *(waiting for a check)* are built
and pass their tests here, but aren't confirmed yet; empty boxes are still
to do. 4.0 ships when it does everything 3.x does, so the lists follow
3.x's own features.

Last updated: 3 Dec 2026.

## The plan

- [x] **Step 1: the shared engine** (Rust, with PDFium for drawing): done 24 Nov 2026
- [ ] **Step 2: the desktop app** (Qt Widgets, C++, Windows and Linux): the window, page viewer, find, copy and print are done; editing is next
- [ ] **Step 3: the Android app** (Kotlin, Jetpack Compose): not started
- [ ] **Catch up with 3.x**: what 3.x gained after the engine was finished (XFA forms, and 3.4.0's work)
- [ ] Later: Mac and iPhone
- [ ] Later: InkLeaf Docs, spreadsheets, slides and notes on the same engine

Electron 3.x stays the released version until 4.0 matches it.

## Waiting for your check

- [ ] PDF 2.0 files open and are saved as PDF 2.0 (tested here 27 Nov)

## Working on now

Step 2, part 3: adding text, drawing, highlights and shapes, the properties
panel, undo, saving, and InkLeaf's own print preview. Before you get it, the
leak checks on saved files run too.

---

## Step 2: the desktop app (Qt)

### The window

- [x] Start screen: open, recent files
- [x] Tabs, one per open document
- [x] Ribbon or classic toolbar, as in 3.x
- [x] Page view: continuous scroll, zoom, fit width, fit page
- [x] Thumbnails sidebar
- [x] Light and dark themes that follow the system
- [ ] New blank PDF
- [ ] Page view: one page at a time, and two side by side
- [ ] Thumbnails: dragging to reorder
- [ ] All tools page (Ctrl+K), searchable, grouped as in 3.x
- [ ] Bookmarks panel (edit, drag, nest)
- [ ] Comments panel
- [ ] Settings (Ctrl+,): theme, language, defaults
- [ ] The interface in 30 languages (3.x's translations)
- [ ] The tabs in Windows' own title bar, keeping Snap working (as 3.x looks)

### Reading

- [x] Select and copy text
- [x] Find (Ctrl+F)
- [x] Print (Ctrl+P)
- [ ] Print preview, InkLeaf's own (Windows 11's print dialog shows none for desktop apps)

### Editing (next)

- [ ] Add text, with fonts, size, colour, alignment, background
- [ ] Pen, highlighter, shapes, lines, arrows
- [ ] Select, move, resize and erase what's been added
- [ ] Properties panel for the tool or the selected item
- [ ] Undo and redo
- [ ] Save and Save as
- [ ] Edit existing text (click a line, retype)
- [ ] Whiteout and redact
- [ ] Sticky notes
- [ ] Stamps (Approved, Paid… and custom)
- [ ] Sign: draw, type or upload, saved signatures
- [ ] Pictures
- [ ] Fill forms, and design new form fields

### Pages and whole-file tools

- [ ] Pages: reorder, rotate, delete, insert blank, insert from PDF, crop, extract, split
- [ ] Watermark, page numbers, header and footer
- [ ] Compress, repair, unlock, protect, PDF/A, compare
- [ ] Enhance pages
- [ ] OCR, with language packs downloaded on demand (ship the Tesseract DLLs; unpack 3.x's gzipped packs when they're downloaded)
- [ ] Convert to and from PDF, web page to PDF (printing HTML with WebView2 on Windows, Qt WebEngine on Linux)
- [ ] PDF to pictures
- [ ] Scan to PDF (WIA and TWAIN on Windows, SANE on Linux)
- [ ] Ask this PDF, AI Summarizer, Translate PDF (keys kept in the system keychain)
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

## Catching up with 3.x

3.x kept moving after the engine was finished. 4.0 needs these too (the
details are in the project's XFA and PDF 2.0 plan).

- [ ] XFA forms, as 3.3.5 does: show the real form, fill it, save it as an
      XFA form with the answers in its own data, Save as a Regular PDF,
      print, find, required fields marked, tools an XFA form can't hold
      locked with an explanation, hybrid forms cleaned up
- [ ] Whatever 3.4.0 ships: complete XFA (form scripts, barcodes, growing
      forms, XML data, XFA signatures) and bulk editing of what repeats on
      every page (header and footer bands, to save toner)

## Carrying over from 3.x

- [ ] Use the same settings folder (`%APPDATA%\Inkleaf`, `~/.config/Inkleaf`)
- [ ] One-time import of saved signatures, styles and preferences (from Electron's storage)
- [ ] One-time import of AI keys (Electron safeStorage; the tauri branch's `keys.rs` already reads them; that branch is kept in `tauri.bundle` on the PC)
- [ ] 3.x's device key, so files locked to this computer still open
- [ ] Language packs already downloaded keep working

## Release

- [ ] Leak checks on saved files: deleted pages, redacted words and removed
      items truly gone (before every release, not after)
- [ ] Windows installer that replaces a 3.x install cleanly on update
- [ ] Microsoft Store package
- [ ] Linux packages
- [ ] Flathub (submission pending; reviewers asked to look again in 2–3 months)
- [ ] Code signing for 4.0's files
- [ ] Android release (Play Store and the direct download)
- [ ] Website and roadmap updated for the 4.0 release
- [ ] The source made public with the first public build (4.0.0-alpha.1 at the earliest, once editing and saving work)

---

## After 4.0: the full PDF standard, and Acrobat's paid features for free

The goal: the engine handles the newest PDF standard, and InkLeaf gives
everything Acrobat keeps behind its paid plans for free. Checked against
Adobe's plan pages and the ISO list on 27 Nov 2026.

### The PDF standard

The newest version is still PDF 2.0 (ISO 32000-2:2020, confirmed in 2026);
its first amendment is nearly out.

- [x] Password protection with AES-256, the strongest kind in PDF 2.0
- [ ] Newer encryption and hashes: AES-GCM (ISO/TS 32003), SHA-3 (ISO/TS 32001); reading them at least
- [ ] Passwords with any characters (accents, other scripts)
- [ ] Text written as UTF-8 wherever InkLeaf writes it (titles, bookmarks, field values)
- [ ] Document details in XMP metadata when saving as PDF 2.0
- [ ] 2.0-only parts kept on save: associated files, page-level output intents, tag namespaces
- [ ] Files attached to the document or a page
- [ ] Layers: show and hide them, and print what's shown
- [ ] Tagged PDF: keep tags when editing, and the PDF 2.0 tag set
- [ ] PDF/A: also 1b, 2u, 3b and PDF/A-4 (the PDF 2.0 one)
- [ ] PDF/UA-1 and PDF/UA-2: check files are accessible and say what to fix
- [ ] PDF/X-4 and PDF/X-6 for printers
- [ ] Later, when published: Amendment 1, multilingual strings (ISO/TS 32009), integrity protection (ISO/TS 32004)

### Acrobat's paid features

InkLeaf already gives these for free: editing text and pictures, organising
pages, Office files to and from PDF, forms, passwords, OCR, true redaction,
compare, compress, PDF/A, watermarks and page numbers, PDF to pictures,
signing, Share securely, and AI. Still to build:

- [ ] Bates numbering (a prefix and a running number across several files)
- [ ] Remove hidden information: metadata, hidden text, layers, attachments, scripts, old comments
- [ ] Accessibility: add and edit tags, reading order, alt text, an accessibility check
- [ ] Preflight: check files for professional printing, and fix common problems
- [ ] Certificate signatures: a digital ID, a timestamp and the document's fingerprint, so any later change shows; checking signatures (PAdES)
- [ ] TIFF pictures from PDF pages (PNG and JPEG already work)
- [ ] Form calculations and checks (form JavaScript, run with no file or network access)
- [ ] Audio, video and other interactive objects
- [ ] Measuring: distances, areas and perimeters
- [ ] Batch jobs: the same steps on many files at once

### Adobe's cloud services, without a cloud

The PDF itself carries the work, passed on by Wi-Fi, a pickup code, email or
a folder the user already syncs. The only server is InkLeaf's relay, which
holds locked files it can't read and deletes them once they're picked up.

- [ ] Send for filling: send a form; a Responses view lines the returned
      answers up in a table, exportable as a spreadsheet
- [ ] Send for signing: mark where each person signs, and send each signer
      their copy, one by one or in bulk from a list; signers confirm their
      email with a code; a signing record page at the end
- [ ] Agreements list on your own computer: sent, opened, signed
- [ ] Shared review: live over the same Wi-Fi; otherwise comments travel as
      small XFDF files by pickup code, email or a synced folder, and InkLeaf
      merges them
- [ ] Email: open the user's own mail app with the code ready, or send
      through the user's own email account (for bulk sending)

### Nobody can use the documents for training AI

The rule: no document, answer, signature or comment ever reaches anyone in a
form they can read, unless the user sends it to a person on purpose.

- [ ] Everything that leaves the device is locked end to end: the relay,
      email and synced folders only ever carry locked files or codes
- [ ] Emails carry a pickup code, not the document
- [ ] Files written into a synced folder are locked with a key only the
      people in that review share
- [ ] The relay keeps no logs of contents and deletes each file once it's
      picked up, and anything never picked up after a short, fixed time
- [ ] No analytics, tracking or usage reports in the app, ever
- [ ] AI runs on the device by default; online AI only with the user's own
      key, saying which company the text goes to before the first send
- [ ] `.inkpdf`, InkLeaf's own locked file: a PDF in a locked wrapper,
      opened only by InkLeaf with the key (password, chosen devices or both:
      still to decide), with a way to recover a lost key. Ordinary PDF stays
      the default; this is "Save as locked"
- [ ] Every `.inkpdf` carries all three "do not train" marks, hidden from
      readers: W3C TDMRep, IPTC's data-mining field and Content Credentials
      (C2PA). Check each one's exact wording before building. They're signs
      rule-following AI companies honour; the lock is the real protection
- [ ] Ordinary PDFs InkLeaf saves carry the TDMRep mark too (on by default)
- [ ] No hidden "AI, skip this" text in pages: unreliable, and screen
      readers would read it aloud
- [ ] The privacy policy and website say all this plainly; the website asks
      AI crawlers to stay away
- [ ] A network leak test before every release: fails if anything readable
      goes out

No app can promise more than this: once someone you send a document to
opens it, they can copy it. InkLeaf says so plainly.

---

## Step 1: the engine (done 24 Nov 2026)

Everything here is checked on Priyansh's PC and in the GitHub builds
(Windows, Linux, Android, ARM Linux, Windows on ARM; Rust pinned to 1.100).

- [x] Set-up: the repo (`engine/`, `android/`, `desktop/`), PDFium pinned to 3.x's build (chromium/8057) and hash-checked, one C header (121 functions), the private GitHub repo, automatic builds
- [x] Android: NDK r29, Android 7.0 and newer, 64- and 32-bit, 16 KB pages, the JNI layer (`Native.kt`, 111 calls, tested in a Java VM)
- [x] Drawing: any zoom, tiles, crops and turns, form fields, cancelling, BGRA for Qt and RGBA for Android, password-protected files
- [x] The edit model: everything a 3.x document holds in the same JSON, undo and redo, pages, every kind of mark, watermark and header and footer, bookmarks, unsaved changes tracked
- [x] Text: the 14 standard fonts, installed and embedded fonts, every script shaped (right to left too), measuring, language packs, lines with font and colour, ready edits for existing lines, search, selection, copying
- [x] Saving: pages, true redaction, deleted pages really gone, every kind of mark, fonts subset, stamps, pictures, notes, bookmarks, filled and new form fields, extract and split
- [x] Reading what a file holds: bookmarks, sticky notes, form fields
- [x] Whole-file tools: unlock, protect (AES-256), compress, repair, redact, PDF to PNG or JPEG, pictures to PDF, PDF/A-2b, compare, OCR, Enhance (pixel-identical to 3.x), Share securely (codes, device locks, pickups over Wi-Fi and the relay, both ways with 3.x), Translate
- [x] Conversion: Office, OpenDocument, CSV, text and Markdown to PDF (LibreOffice, or print-ready HTML matching 3.x); PDF to Word, Excel, PowerPoint, Markdown, HTML and text (checked against 3.x; open in Office)
- [ ] One-time check: a PDF/A file through veraPDF on the PC
