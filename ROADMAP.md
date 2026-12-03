# Roadmap

What's being worked on for InkLeaf PDF, and what comes after. There are no
dates: a version ships when it's ready and the tests pass. Plans change, so
treat anything under **Later** as an idea rather than a promise.

Want to help with something here? Items marked **help wanted** are good
places to start. Open an issue first so we can talk it through, and see
[CONTRIBUTING.md](CONTRIBUTING.md). If something you need isn't listed,
[open an issue](https://github.com/priyanshdas/inkleaf/issues) and say what
you're trying to do.

## Now: 4.0, rebuilt as native apps

InkLeaf PDF moves from a web-based app (Electron) to apps made for each kind
of device, sharing one engine underneath. Until 4.0 is ready, 3.x keeps
getting fixes.

- [ ] **Desktop app for Windows and Linux** built with [Qt](https://www.qt.io):
      starts faster, uses less memory, and works like a real desktop program
- [ ] **A new Android app** made natively for phones (Kotlin)
- [ ] **One shared engine**: pages drawn by [PDFium](https://pdfium.googlesource.com/pdfium/),
      the PDF engine inside Chrome, and InkLeaf's own Rust engine (`core/`)
      for editing and saving
- [ ] Every tool from 3.x, on all three
- [ ] Your settings, saved signatures, language packs and AI keys carried over
      from 3.x, with nothing to set up again
- [x] A new website, with release notes, a features page and this roadmap

## Now for 3.x: 3.4.0

While 4.0 is built, 3.4.0 brings the last big features to the current app.

- [x] **XFA forms, complete.** Everything a form expects, for every kind of
      XFA form:
  - [x] Fill a form from a data file, and save just the data (File › Import
        Form Data and Export Form Data), encrypted forms included
  - [x] The form's own scripts (FormCalc and JavaScript), safely sandboxed:
        calculations, checks, and fields that show, hide and lock
  - [x] Validate buttons and the form's own messages
  - [x] "Add row" buttons
  - [x] Sections that grow with their text, and hidden parts that close up
  - [x] The barcodes government forms print from your answers (PDF417, QR,
        Data Matrix and every other kind XFA has), sharp on screen and on paper
  - [x] The form's own "before printing" and "after printing" scripts
  - [x] Parts only for the screen (Validate buttons, notes) stay off paper,
        and parts only for paper print, as the form and its scripts say
  - [x] Digital signatures, for XFA forms and every other PDF: sign with a
        certificate file (.pfx, .p12; RSA or elliptic-curve), in a form's own
        signature field, an empty field, a box you draw or invisibly; and
        check signatures made anywhere (who, when, timestamps, whether
        anything changed since, whether the certificate is trusted)
- [x] **Change repeated parts of every page at once.** InkLeaf finds what sits
      in the same place on most pages (a coloured header or footer band, a
      logo, a page border) and lets you hide, lighten or recolour it
      everywhere in one go (Tools › Repeated Parts).
- [x] **Repeat a mark on other pages.** Draw a white-out box, a stamp or any
      other mark once and put it on every other page, or on the pages you pick.
- [x] **Toner-saving printing.** Print solid coloured areas lighter, or text
      only, while text stays sharp and dark.
- [x] **Print settings, like a browser's** ([#45](https://github.com/priyanshdas/inkleaf/issues/45)).
      In the Print dialog, with the preview following every change:
  - [x] Scale: fit to page, shrink oversized pages, actual size, or a
        percentage, for every page or just the ones you pick
  - [x] Pages per sheet: 1, 2, 4, 6, 9 or 16, across or down, with an
        optional border; and booklets, ready to fold
  - [x] Margins: default, none, minimum, or your own for each side
  - [x] Paper (A4, Letter, Legal, A3, A5, Tabloid) and orientation:
        automatic, portrait or landscape
  - [x] Remembered for each document
- [x] **A thank-you in the Microsoft Store version.** After a few saved PDFs
      it asks once for a rating, with a coffee link, ways to share InkLeaf
      and a QR code for the Android app. "Later" asks again much later;
      "Don't ask again" means never.
- [x] **PDF 2.0, complete.** Every sample file from the PDF Association opens
      and saves correctly; UTF-8 text (titles, bookmarks, layer names,
      comments, list choices, dates) reads and saves correctly everywhere; and
      nothing new in 2.0 is lost on save (page-level output intents, black
      point compensation, the structure tree).

## Next

- [ ] **Flathub.** InkLeaf PDF has been submitted; the reviewers asked to look
      at it again once the app has been out a little longer. Until then the
      Flatpak on the website keeps itself up to date.
- [ ] **Signed Windows installers** through SignPath Foundation, so the
      installer from GitHub no longer shows a SmartScreen warning. The
      Microsoft Store version already installs without one.
- [ ] **Share securely on the phone**: lock, send and receive files with a
      pickup code, as the desktop app can.
- [ ] **Form fields on merged pages.** Pages merged in from another PDF keep
      their fields' look but can't be filled yet.

## Later

- [ ] **Mac**, signed and notarised, for Apple Silicon and Intel, then
      **iPhone and iPad**.
- [ ] **Change your edits after saving.** Today, text and objects you add can
      be moved and restyled until you save; after that they're part of the
      page. The idea is to keep them editable when the file is opened again in
      InkLeaf PDF, with an option to flatten them for sending.
- [ ] **Vertical Chinese, Japanese and Korean text**: editing it in place.
      Finding it already works.
- [ ] **InkLeaf Suite**: InkLeaf Docs, and later spreadsheets, slides and
      notes, as native apps on the same engine as InkLeaf PDF. Each one can be
      downloaded on its own, or all of them together as the Suite. All free,
      offline and open source.

## Always welcome

- **Translations** (help wanted). The interface comes in 30 languages, and not
  all of them have been checked by someone who speaks the language. Fixes are
  very welcome; see [Translating InkLeaf PDF](README.md#translating-inkleaf-pdf).
- **Bug reports with a sample file.** A PDF that shows the problem makes it
  much quicker to fix.

## Done

Everything that has shipped is in the
[release notes](https://github.com/priyanshdas/inkleaf-releases/releases).
