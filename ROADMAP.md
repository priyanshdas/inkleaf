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

## Next for 3.x: 3.4.1

Ideas from people using InkLeaf every day, to make reading, marking up and
writing on PDFs quicker.

- [x] **Your own keyboard shortcuts** ([#46](https://github.com/priyanshdas/inkleaf/issues/46)). Help › Keyboard
      Shortcuts (Ctrl+/) lists every tool and command: click a key and press
      a new one, or Backspace for none. A key another command already has is
      pointed out before it's moved over. Style shortcuts mark the selected
      words without changing tool or colour: Alt+1 a red underline, Alt+4 a
      yellow highlight and so on, each with its own colour and key.
- [x] **Double-click to add a text box** ([#47](https://github.com/priyanshdas/inkleaf/issues/47)). With the Select tool,
      double-click an empty part of the page and start typing; when you're
      done, you're still in the Select tool.
- [x] **Text boxes that wrap and resize** ([#48](https://github.com/priyanshdas/inkleaf/issues/48)). Typing past the
      edge of the page wraps onto the next line, and dragging either end of
      a box makes it wider or narrower, with the words following. The
      properties panel switches a box between fitting its text and a set
      width.
- [x] **Select text across pages** ([#49](https://github.com/priyanshdas/inkleaf/issues/49)). Drag past the top or bottom
      of a page and the selection carries on into the next one, scrolling as
      you go.
- [x] **Ctrl+A selects the whole document** ([#50](https://github.com/priyanshdas/inkleaf/issues/50)), and Ctrl+C copies
      every page's words, even pages never scrolled to. Inside a text box it
      still selects just that box's text.
- [x] **Smoother handwriting with a pen or stylus** ([#51](https://github.com/priyanshdas/inkleaf/issues/51)):
  - [x] Ink shows as you draw, not only when you lift the pen
  - [x] Fast writing stays joined up, and curves stay curves (a pen no longer
        scrolls the page and cuts a stroke short)
  - [x] Pen pressure sets the line's thickness, where the pen supports it
  - [x] Fewer separate marks in the file: strokes written one after another
        are kept together as one mark
  - [x] Handwriting stays editable lines, never turned into a picture: move
        it, resize it, and erase one stroke or just the part you rub over
        (the pen's eraser end works too)
- [x] **Open several PDFs at once, from the last folder you used**
      ([#52](https://github.com/priyanshdas/inkleaf/issues/52)). Pick many files in the Open dialog (Ctrl-click or
      Shift-click) and each opens in its own tab. The dialog starts in the
      folder you last opened from, even after a restart.
- [x] **Drag tabs to reorder them** ([#53](https://github.com/priyanshdas/inkleaf/issues/53)), or move the tab in front
      with Ctrl+Shift+Left and Right. The order is kept for next time.
- [x] **Ctrl+F jumps back to the search box** ([#54](https://github.com/priyanshdas/inkleaf/issues/54)). If the search
      bar is already open, Ctrl+F puts the cursor in it and selects what's
      there, so you can type a new search straight away.
- [x] **Bookmarks and reopened files land on the right spot**
      ([#55](https://github.com/priyanshdas/inkleaf/issues/55)). A bookmark that
      points halfway down a page opens there, not at the top of the page, and
      a file opens again exactly where you left it. Bookmarks you add or edit
      keep their spot when saved.

## Next for 3.x: 3.5.0

The biggest 3.x update yet. Much of it started in
[ASDW22A](https://github.com/ASDW22A)'s fork of InkLeaf
([#63](https://github.com/priyanshdas/inkleaf/issues/63)) and was brought over
and fitted to InkLeaf PDF.

- [x] **A watermark on just a picture or signature** ([#56](https://github.com/priyanshdas/inkleaf/issues/56)), so an
      ID photo or a signature placed in a PDF always shows what it was for
      and can't easily be reused. The rest of the page stays as it is.
  - [x] An optional Watermark section for a picture (in its properties) and
        when signing (drawn, typed or uploaded), off unless you switch it on
  - [x] Text, size, colour, angle (with a quick diagonal), how faint or
        strong, and the gap between the repeated lines
  - [x] `{date}` in the text fills in the day it's placed, with the time
        if you want it
  - [x] A live preview of the picture with its watermark before placing it
  - [x] The watermark goes with the picture: moved, resized, turned, copied
        and deleted together. On top by default, or behind on a busy picture
  - [x] When saved, the watermark is baked into the picture itself, so no
        other editor can take it off
  - [x] Recent watermark texts to pick from, and named presets ("ID
        verification", "Rental application") kept only on your computer
  - [x] A saved signature remembers its watermark
  - [x] The same on the desktop app and on Android
- [x] **Bookmark buttons stay in view** ([#58](https://github.com/priyanshdas/inkleaf/issues/58)).
      Add bookmark, Follow the page, Show long names and Collapse all stay at
      the top of the bookmarks panel while a long list scrolls under them.
- [x] **Edit the pictures already in a PDF.** Drag one to move it, pull a
      corner to resize it, turn it, replace it or delete it, with Select or
      the new Edit object tool (G).
  - [x] The picture keeps its own bytes, so moving it loses no quality
  - [x] A deleted or replaced picture leaves the file whole: the words and
        drawings it was over stay
  - [x] Edit object picks words, pictures, shapes and shadings the PDF drew,
        shows what each one is (pixel size, format, position, dpi), and
        deletes them
- [x] **Prepare to Send**: a clean copy to hand on, with comments and forms
      drawn into the pages and scripts, attachments, hidden notes and author
      details taken out
- [x] **Search a folder** for a word across every PDF in it, with a button to
      forget the folders searched
- [x] **Batch steps**: save a list of steps (recognise text, watermark and page
      numbers, rotate, crop, compress, Prepare to Send, convert) and run it
      over a folder; results go into a new folder, never over your files
- [x] **Find & Replace**, saved into the file
- [x] **Links**: add links to web pages, pages or named places, and follow
      them with the Hand tool or Ctrl+click
- [x] **New shapes and marks**: cloud, polygon, callout, squiggly underline
      and shading, a shapes gallery, and a right-click menu on every mark
- [x] **Page tools**:
  - [x] Each watermark, page number, header and footer goes on the pages you
        choose: all, odd, even or a list like `1-3, 7`
  - [x] Headers and footers get a colour and a distance from the edge
  - [x] Crop by measurements: an exact amount off each edge, in mm, inches or
        points, on the pages you choose
  - [x] Bookmarks from headings: InkLeaf reads the document's titles, you
        check the list, and they're added in one go
- [x] **Text recognition fully offline** on the desktop: all 56 languages
      built in
- [x] Translated into all 30 languages

## Next for 3.x: after 3.5.0

- [x] **A calmer Android app**: fewer things on each screen, larger text, and
      lists in place of walls of cards
  - [x] The PDFs on your phone, listed from the first launch once you allow
        it (or just one folder), with search, sorting and first-page pictures
  - [x] Open one from the list and save into the same file, with a backup
  - [x] Edit, Sign, Pages and Ask in a bar under an open document
- [x] **Accessibility on Android**: names and states for TalkBack on every
      button, text up to the phone's largest size, 48 dp targets, a
      high-contrast look, and keyboard shortcuts
- [x] **Live scanning.** The camera outlines the page as you point it and takes
      the picture by itself once it's held still (you can switch that off).
      Finding the page goes by its edges now, so white paper on a white table
      works too. All of it runs on your own device.
- [x] **Edits keep everything else on the page** ([#68](https://github.com/priyanshdas/inkleaf/issues/68)):
      links, comments, highlights and form fields over a changed word, the
      line's own font, and see-through marks after reopening. Dated stamps save
      in every language, and more kinds of pictures can be moved.
- [x] Rotate PDF asks which pages to turn (#65)
- [x] A new bookmark takes its name from the selected text (#64)

## Next

- [ ] **Flathub.** InkLeaf PDF has been submitted; the reviewers asked to look
      at it again once the app has been out a little longer. Until then the
      Flatpak on the website keeps itself up to date.
- [ ] **Signed Windows installers** through SignPath Foundation, so the
      installer from GitHub no longer shows a SmartScreen warning. The
      Microsoft Store version already installs without one.
- [x] **Share securely on the phone**: lock, send and receive files with a
      pickup code, as the desktop app can. A phone sends through the relay,
      since Android pauses apps in the background.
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
