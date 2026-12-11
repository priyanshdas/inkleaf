# InkLeaf PDF 4.0: progress

Where the native rewrite stands. A box is ticked only once Priyansh has
checked it works on his PC. Items marked *(waiting for a check)* are built
and pass their tests here, but aren't confirmed yet; empty boxes are still
to do. 4.0 ships when it does everything 3.x does, so the lists follow
3.x's own features.

Last updated: 11 Dec 2026 (part B).

## The plan

- [x] **Step 1: the shared engine** (Rust, with PDFium for drawing): done 24 Nov 2026
- [ ] **Step 2: the desktop app** (Rust on GPUI, Windows and Linux): moved from Qt to GPUI on 11 Dec; parts A (the window and the pages) and B (reading and printing) are done, part C (editing) to come
- [ ] **Step 3: the Android app** (Kotlin, Jetpack Compose): not started
- [ ] **Catch up with 3.x**: what 3.x gained after the engine was finished (3.3.4 to 3.4.1, and what's planned next)
- [ ] Later: Mac and iPhone
- [ ] Later: InkLeaf Docs, spreadsheets, slides and notes on the same engine

Electron 3.x stays the released version until 4.0 matches it.

## Waiting for your check

- [ ] PDF 2.0 files open and are saved as PDF 2.0 (tested here 27 Nov)
- [ ] The engine fix of 7 Dec: saving a file that had been saved in steps
  (your Scan_20260929 (2).pdf) wrote a stale pointer that InkLeaf then
  couldn't read back. Saves now drop it and check the new file opens
  before writing it; files already saved that way open again. To check
  once the GPUI app can save (part C)
- [ ] The print preview's Layout and Save toner settings, as 3.x has them
  (11 Dec): paper (Usual is A4, or Letter in the US and nearby), orientation,
  pages per sheet (1 to 16) and their order, a border around each page,
  booklets, scale (fit, shrink oversized, actual size, custom %, for all
  pages or only some), margins (default, none, minimum, custom in mm or
  inches), and Save toner (lighter colours, or text and lines only). The
  preview shows the sheets as they'll print and follows every change;
  Reset goes back to the usual way. The settings are remembered for each
  document, the toner choice for all. Windows' print dialog starts on the
  paper picked. Try 2 and 4 per sheet, a booklet, and Text and lines only
  with "Microsoft Print to PDF"

## Working on now

Step 2 on GPUI. Part A (the window and the pages) is done and checked on
your PC (11 Dec). Part B is done too (thumbnails, find, selecting and
copying text, the page box, the zoom menu, sharp pages at any zoom, and
printing with InkLeaf's own preview). The preview's Layout and Save
toner settings are built and waiting for your check. Then part
C: the editing tools, InkLeaf's own text box (passwords too), the
properties panel, undo and save. The Qt app had all of parts A to C
working; its code is in git history (before 11 Dec) if it's ever wanted.

---

## Step 2: the desktop app (GPUI)

Ticks here are for the GPUI app.

### The window

- [x] Start screen: open, recent files (pictures of recent files not yet)
- [x] Tabs, one per open document, in the title bar with Windows' own buttons
- [x] Ribbon, as in 3.x
- [ ] Classic toolbar and rail, as in 3.x
- [x] Page view: continuous scroll, zoom, fit width, fit page
- [x] Page view: sharp at any zoom (tiles)
- [x] Light and dark themes that follow the system
- [x] Page number box you can type in; zoom box with a menu
- [x] Thumbnails sidebar
- [ ] New blank PDF
- [ ] Page view: one page at a time, and two side by side
- [ ] Thumbnails: dragging to reorder
- [ ] All tools page (Ctrl+K), searchable, grouped as in 3.x
- [ ] Bookmarks panel (edit, drag, nest)
- [ ] Comments panel
- [ ] Settings (Ctrl+,): theme, language, defaults
- [ ] The interface in 30 languages (3.x's translations)

### Reading

- [x] Select and copy text, across pages too (3.x's #49)
- [x] Find (Ctrl+F)
- [x] Print (Ctrl+P), with InkLeaf's own preview and Windows' print dialog (on Linux it goes to the default printer through CUPS)
- [ ] The preview's Layout and Save toner settings, as 3.x has them now *(waiting for a check)*
- [ ] Password-protected files (asking for the password)

### Editing

- [ ] InkLeaf's own text box (for typing on pages, and every box in the app) *(the one-line box is done, for find and the page number; the one for typing on pages comes with part C)*
- [ ] Add text, with fonts, size, colour, alignment, background
- [ ] Pen, highlighter, shapes, lines, arrows
- [ ] Select, move, resize (with handles) and erase what's been added
- [ ] Properties panel for the tool or the selected item
- [ ] Undo and redo
- [ ] Save and Save as; asking about unsaved changes on closing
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
- [ ] Convert to and from PDF, web page to PDF (printing HTML with WebView2 on Windows, WebKitGTK on Linux)
- [ ] PDF to pictures
- [ ] Scan to PDF (WIA and TWAIN on Windows, SANE on Linux)
- [ ] Ask this PDF, AI Summarizer, Translate PDF (keys kept in the system keychain)
- [ ] Share securely, receive codes
- [ ] Phone ↔ computer (pair by QR code, send files over Wi-Fi)

### Looking after the user's work

- [ ] Auto-save
- [ ] Crash recovery (unsaved work, new documents too)
- [ ] Default PDF app offer
- [ ] Opening PDFs from downloads and the command line *(command line and dropping on the window: done)*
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

3.x kept moving after the engine was finished (24 Nov, at 3.3.3). 4.0 needs
all of this too. 3.x's ROADMAP.md and the project's 3.4.0 plan have the
details; 3.x's own code is the reference, as it was for Step 1.

### 3.3.4 to 3.3.7

- [ ] The saved-file leak fixes (3.3.4): deleted pages, pages left out and
      redacted content truly gone; check the engine against 3.x's leak tests
- [ ] XFA forms as 3.3.5 shows them: the real form, fill it, save it as an
      XFA form with the answers in its own data, Save as a Regular PDF,
      print, find, thumbnails, required fields marked, tools an XFA form
      can't hold locked with an explanation, hybrid forms cleaned up
- [ ] Scanning from a document feeder through WIA (issue #44): only ask for
      JPEG when the scanner offers it; show WIA's error code

### 3.4.0: complete XFA

- [ ] Import and export form data (XML), encrypted forms too, saved as an
      incremental update like Acrobat
- [ ] Form scripts, FormCalc and JavaScript, in a sandbox with no file or
      network access: calculations, show, hide and lock, lists from data,
      every event 3.x runs (initialize to preSave, prePrint, postPrint)
- [ ] Validate buttons and the form's own messages
- [ ] "Add row" and growing sections; hidden parts that close up
- [ ] Barcodes from the answers (PDF417, QR, Data Matrix and the rest),
      on screen, in print and in regular PDFs
- [ ] Parts only for the screen or only for paper
- [ ] Pictures in forms (TIFF too) and email buttons
- [ ] 3.x's real-forms test library passes (IMM 1344 and the rest)

How: 3.x does XFA on top of pdf.js's form layout. 4.0 draws with PDFium.
The PDFium build 4.0 downloads (pdfium-binaries' plain build) leaves XFA
out; the larger V8 build has PDFium's own XFA. First job: choose between
that and porting InkLeaf's own XFA engine (its scripts, FormCalc and
barcodes) from 3.x.

### 3.4.0: signatures, printing and more

- [ ] Certificate signatures for every PDF and XFA form: sign with a .pfx or
      .p12 (RSA or elliptic-curve), PAdES, as an incremental update; into a
      form's field, a drawn box or invisible; the box shows who and when,
      with the saved handwritten signature if wanted
- [ ] Checking signatures: who, when, timestamps, anything changed since,
      trust (system roots or chosen certificates); saving a signed file
      unchanged keeps its bytes, changing it asks first
- [ ] Repeated parts: find what sits in the same place on most pages
      (header and footer bands, logos, borders) and hide, lighten or recolour
      it everywhere at once
- [ ] Put a mark on other pages (all, or the ones picked)
- [ ] Toner-saving printing: lighter solid areas, or text only *(waiting for a check)*
- [ ] Print settings (issue #45), with the preview following each change *(waiting for a check)*:
      scale, pages per sheet (1 to 16, across or down, border), booklets,
      margins, paper and orientation, remembered per document
- [ ] Microsoft Store version: ask once for a rating after a few saves, with
      coffee, share and the Android QR code; nothing sent unless clicked
- [ ] PDF 2.0 as 3.4.0 has it: every PDF Association sample opens and saves
      without loss; UTF-8 text read everywhere; 2.0-only parts kept on save
      (page-level output intents, black point compensation, structure tree,
      layers, page labels)

### 3.4.1

- [ ] Your own keyboard shortcuts (issue #46): Help › Keyboard Shortcuts
      (Ctrl+/) to change any key; style shortcuts (Alt+1 red underline,
      Alt+4 yellow highlight…)
- [ ] Double-click an empty spot with Select to add a text box (#47) *(waiting for a check)*
- [ ] Text boxes that wrap and resize, fit to text or a set width (#48)
- [ ] Ctrl+A selects the whole document and Ctrl+C copies every page, even
      pages not drawn yet; inside a text box, just its text (#50)
- [ ] Smoother handwriting (#51): ink as you draw, pen pressure, strokes
      kept together, erase one stroke or just the part rubbed over (the
      pen's eraser end too)
- [ ] Open several PDFs at once, starting in the last folder used, even
      after a restart (#52)
- [ ] Drag tabs to reorder them, or Ctrl+Shift+Left and Right; the order is
      kept for next time (#53)
- [ ] Ctrl+F with the find bar open puts the cursor back in it (#54)
- [ ] Bookmarks open at their spot on the page, and files reopen where you
      left them (#55)

### Planned next in 3.x

- [ ] A watermark on just a picture or signature (#56), baked in when saved,
      on the desktop and on Android
- [ ] Form fields on pages merged in from another PDF
- [ ] Share securely on the phone (pickup codes on Android)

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
- [ ] Text written as UTF-8 too (3.x reads UTF-8 everywhere but writes UTF-16, which 2.0 allows)
- [ ] Document details in XMP metadata when saving as PDF 2.0
- [ ] Associated files and tag namespaces kept on save (the other 2.0-only parts are in Catching up)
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
signing, Share securely, and AI; 3.4.0 added certificate signatures and
form scripts for XFA forms. Still to build:

- [ ] Bates numbering (a prefix and a running number across several files)
- [ ] Remove hidden information: metadata, hidden text, layers, attachments, scripts, old comments
- [ ] Accessibility: add and edit tags, reading order, alt text, an accessibility check; tag what InkLeaf adds; drawing and placing marks by keyboard; Windows high contrast (3.x's ACCESSIBILITY.md lists these gaps)
- [ ] Preflight: check files for professional printing, and fix common problems
- [ ] Certificate signatures beyond 3.4.0's: smart cards and the Windows certificate store, long-term validation, and an opt-in timestamp from a timestamp authority
- [ ] TIFF pictures from PDF pages (PNG and JPEG already work)
- [ ] Form JavaScript for ordinary (AcroForm) forms, as 3.4.0 runs it for XFA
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
- [x] Drawing: any zoom, tiles, crops and turns, form fields, cancelling, BGRA for the desktop and RGBA for Android, password-protected files
- [x] The edit model: everything a 3.x document holds in the same JSON, undo and redo, pages, every kind of mark, watermark and header and footer, bookmarks, unsaved changes tracked
- [x] Text: the 14 standard fonts, installed and embedded fonts, every script shaped (right to left too), measuring, language packs, lines with font and colour, ready edits for existing lines, search, selection, copying
- [x] Saving: pages, true redaction, deleted pages really gone, every kind of mark, fonts subset, stamps, pictures, notes, bookmarks, filled and new form fields, extract and split
- [x] Reading what a file holds: bookmarks, sticky notes, form fields
- [x] Whole-file tools: unlock, protect (AES-256), compress, repair, redact, PDF to PNG or JPEG, pictures to PDF, PDF/A-2b, compare, OCR, Enhance (pixel-identical to 3.x), Share securely (codes, device locks, pickups over Wi-Fi and the relay, both ways with 3.x), Translate
- [x] Conversion: Office, OpenDocument, CSV, text and Markdown to PDF (LibreOffice, or print-ready HTML matching 3.x); PDF to Word, Excel, PowerPoint, Markdown, HTML and text (checked against 3.x; open in Office)
- [ ] One-time check: a PDF/A file through veraPDF on the PC
