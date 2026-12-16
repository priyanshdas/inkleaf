<div align="center">

<img src="website/icon-180.png" alt="Inkleaf" width="180">

# Inkleaf PDF

**A free, open-source PDF editor for Windows, macOS, Linux and Android that
works entirely offline. Open a PDF, change it, save it. Your files stay on
your computer unless you choose to send one, there are no accounts, and
every tool is free. Built by Priyansh Das.**
<br>
## Supported Platforms
![Windows](https://img.shields.io/badge/WINDOWS-SUPPORTED-00C853?style=for-the-badge&logo=windows&logoColor=white)
![Linux](https://img.shields.io/badge/Linux-Supported-3DDC84?style=for-the-badge&logo=linux&logoColor=black)
![macOS](https://img.shields.io/badge/macOS-Coming_Soon-FF0000?style=for-the-badge&logo=apple&logoColor=white)
![IOS](https://img.shields.io/badge/IOS-Coming_Soon-FF0000?style=for-the-badge&logo=apple&logoColor=white)
![Android](https://img.shields.io/badge/Android-Supported-3DDC84?style=for-the-badge&logo=android&logoColor=white)
<br>
## Download URLs
[![Github](https://img.shields.io/badge/GITHUB-InkLeaf_Releases-0078D4?style=flat-square&logo=github&logoColor=white)](https://www.github.com/priyanshdas/inkleaf-releases/releases)
[![Microsoft Store](https://img.shields.io/badge/Microsoft_Store-Download-0078D4?style=flat-square&logo=microsoftstore&logoColor=white)](https://apps.microsoft.com/detail/9NKC5ZQ6P2JR)
[![Snapcraft](https://img.shields.io/badge/Snapcraft-Install-E95420?style=flat-square&logo=snapcraft&logoColor=white)](https://snapcraft.io/inkleaf)
## Microsoft Store Analytics
![Page Views](badges/store-page-views.svg)
![Installs](badges/store-installs.svg)
![Acquisitions](badges/store-acquisitions.svg)
![Conversion](badges/store-conversion.svg)
## Project Information
[![CI](https://img.shields.io/github/actions/workflow/status/priyanshdas/inkleaf/.github/workflows/ci.yml?style=flat-square&label=CI)](https://github.com/priyanshdas/inkleaf/actions)
[![License](https://img.shields.io/badge/License-GPL--3.0--or--later-blue?style=flat-square)](LICENSE)
[![Latest Release](https://img.shields.io/github/v/release/priyanshdas/inkleaf-releases?style=flat-square&label=Latest%20Release)](https://github.com/priyanshdas/inkleaf-releases/releases)
[![Total Downloads](https://img.shields.io/github/downloads/priyanshdas/inkleaf-releases/total?style=flat-square&label=Total%20Downloads)](https://github.com/priyanshdas/inkleaf-releases/releases)
<br>
![Offline](https://img.shields.io/badge/Offline-First-16A34A?style=flat-square&logo=wifi&logoColor=white)
![Privacy](https://img.shields.io/badge/Privacy-First-16A34A?style=flat-square&logo=shield&logoColor=white)
![PDF 2.0](https://img.shields.io/badge/PDF-2.0-DC2626?style=flat-square)
![XFA](https://img.shields.io/badge/XFA-Supported-2563EB?style=flat-square)
![Local AI](https://img.shields.io/badge/Local%20AI-Supported-8B5CF6?style=flat-square)
![OCR](https://img.shields.io/badge/OCR-Supported-0D9488?style=flat-square)
<br>

# Buy Me A Ko-Fi
[![Ko-fi](https://img.shields.io/badge/Ko--fi-Support-FF5E5B?style=for-the-badge&logo=ko-fi&logoColor=white)](https://ko-fi.com/inkleaf)
</div>

<br>

## Why another PDF editor?

There are lots of free PDF tools, and many are good at one job. Xournal++
is great for writing and drawing on a PDF, PDF Arranger for reordering and
merging pages, and LibreOffice Draw can open a PDF and change its text,
though the layout and fonts often shift when it does. What I couldn't find
was one free app that changes the text that's actually in the file, so the
old words are really gone, and also signs, fills forms, cleans up scans and
handles pages. And I wanted it to do all that offline, without an account,
on my computer and my phone.

That's what InkLeaf PDF is for. It isn't trying to replace every tool above.
If one of them already does what you need, it's a fine choice.

## What it does

- **Edit existing text.** Click a line in the PDF, retype it. When you save, the
  original words are actually removed from the file, not just hidden under a
  white box, so nobody can copy them back out.
- **Redact.** Draw a box over anything sensitive; the text underneath is deleted
  from the file on save.
- **Annotate.** Pen, highlighter, rectangles, ellipses, lines, arrows, text
  boxes, white-out and images. Everything can be selected, moved, resized,
  restyled, copied and deleted.
- **Select and copy text.** With the Select tool, drag across the PDF's own
  words to select them and press Ctrl+C (⌘C) to copy. Double-click picks a
  single word. Anything you've added on top still moves as usual.
- **Sign.** Draw, type or upload a signature (with optional white-background
  removal for photos of paper signatures). Saved signatures can be reused.
  Signature fields in a PDF are clickable.
- **Digital signatures.** Sign with a certificate file (.pfx or .p12, RSA or
  elliptic-curve keys) in a form's own signature field, an empty field, a
  box you draw, or invisibly (File › Sign with a Certificate). Signatures
  are PAdES, added without touching earlier ones, so those stay valid.
  File › Signatures checks any signature in a PDF, wherever it was made:
  who signed, when, its timestamp, whether anything changed since, and
  whether the certificate is trusted.
- **Fill forms.** Text fields, checkboxes, radio buttons and dropdowns are
  filled in place and saved back into the form, so they stay fillable.
- **XFA forms**, the kind many governments, tax offices and banks still use
  (Canada's immigration forms, for one), which most free PDF apps can't
  open. InkLeaf PDF shows the real form and runs its own scripts safely
  sandboxed: sums that add themselves up, checks with the form's own
  messages, Validate buttons, "Add row" buttons, parts that show and hide
  (closing up the space they leave), boxes that grow with their text, and
  the barcodes some forms print from your answers. Save keeps it an XFA
  form with your answers in its own data; File › Import Form Data and Export
  Form Data move answers in and out as XML; Save as a Regular PDF makes an
  ordinary copy every other tool can work on.
- **Pages.** Reorder by dragging thumbnails, rotate, delete, insert blank pages,
  merge in other PDFs, extract pages to a new file, or split a document.
- **Protected files.** Opens password-protected PDFs (after asking for the
  password) and "view only" PDFs. Saved copies are unprotected; the app tells
  you when that happens.
- **Comments.** Sticky notes saved as standard PDF comments, so Acrobat,
  Chrome and phone viewers show them too. Comments already in a file open as
  editable notes, and the sidebar lists every one.
- **Stamps.** Approved, Paid, Received, Rejected, Confidential and others (or
  your own words), with today's date if you like.
- **Find (Ctrl+F)**, **Print (Ctrl+P)** with a preview that follows every
  setting: which pages, the paper and which way up, scale (fit, shrink,
  actual size or a percentage), several pages to a sheet, booklets ready to
  fold, margins, and saving toner (lighter colours, or text and lines only).
  The settings are remembered for each PDF. **Bookmarks** (read, add, rename, delete, and
  put inside one another like a book's chapters and sections: drag one onto
  another, or use Alt+Shift and the arrow keys; saved with the file),
  **crop pages**, and continuous, two-page and one-page reading modes. The
  two-page view can read **right to left** for books bound on the right
  (Chinese, Japanese and Korean vertical text, Arabic, Hebrew); each PDF
  remembers its choice, and one marked right to left opens that way.
- **Text recognition (OCR).** Makes scans searchable and editable in 56
  languages, from English, Spanish and Arabic to Hindi, Chinese, Japanese,
  Swahili and Amharic. English and Hindi come built in; any other language
  is downloaded once (a few MB, checked against a known hash) and then works
  offline. The scan looks exactly the same afterwards.
- **Type in any major script.** New and edited text is shaped properly for
  Devanagari, Bengali, Tamil, Arabic, Hebrew, Thai and the rest, right-to-left
  lines included, and saved with the matching Noto font built into the file.
  Chinese, Japanese and Korean fonts are larger, so they're fetched the first
  time you need them.
- **In your language.** Menus, dialogs and messages are available in 30
  languages: English, Hindi, Bengali, Marathi, Tamil, Telugu, Gujarati, Urdu,
  Spanish, French, German, Italian, Portuguese, Dutch, Polish, Ukrainian,
  Russian, Turkish, Arabic, Persian, Hebrew, Chinese (Simplified and
  Traditional), Japanese, Korean, Vietnamese, Thai, Indonesian, Malay and
  Swahili. InkLeaf PDF follows your computer's language, or pick one under
  View › Language. Arabic, Persian, Urdu and Hebrew mirror the whole window,
  while the PDF itself stays the right way round.
- **Compress** (scanned pages saved at full scanner resolution shrink from
  tens of megabytes each to a few hundred kilobytes, and InkLeaf PDF points this
  out when a saved file is that big), **password-protect** (AES-256, with optional print, copy and
  edit restrictions), **watermarks, page numbers, headers and footers**,
  **form builder** (text boxes, paragraphs, checkboxes, dropdowns), and
  **compare two PDFs** word by word.
- **Repeated parts** (Tools › Repeated Parts): InkLeaf PDF finds what sits in
  the same place on most pages (a coloured header or footer band, a logo,
  a page border) and hides, lightens or recolours it on every page at once.
  And any mark you draw, a white-out box or a stamp say, can be put on every
  other page, or the pages you pick, in one go.
- **PDF 2.0.** Files made to the newest PDF standard open, edit and save
  as PDF 2.0, keeping what's new in it: UTF-8 text in titles, bookmarks,
  layer names, comments and form choices, page-level colour settings, and
  the document's structure. Checked against every PDF 2.0 sample from the
  PDF Association.
- **Enhance pages** (View › Enhance Pages, or the half-circle button): makes
  faded scans, grey photocopies and photos of documents easier to read, with
  contrast, brightness, sharpness, whitened paper, greyscale and a night
  reading mode, plus presets (Auto, Scan, Faded, Darker text, Night). Each
  page is measured on its own, so yellowed or blue-grey paper comes out
  neutral white. It only changes your view; the file isn't touched.
  **Save enhanced copy** bakes it into a new PDF instead, and offers to run
  OCR on it so the text can be searched again.
- **Convert to PDF:** Word, Excel, PowerPoint, OpenDocument, CSV, text,
  Markdown, web pages and pictures. Just open or drop the file. If
  [LibreOffice](https://www.libreoffice.org) is installed, office files go
  through it and keep their exact layout; otherwise InkLeaf PDF's built-in
  converters keep the text, headings, lists, tables, pictures and slide
  layout. (Old .doc/.xls/.ppt and OpenDocument files need LibreOffice.)
- **Convert PDF to:** Word, Excel (tables become real rows, columns and
  numbers), PowerPoint (a slide per page, text in the notes), PNG or JPEG
  pictures, plain text, Markdown, HTML and **PDF/A** (the archiving
  standard: fonts built in, colour profile, XMP metadata).
- **Web page to PDF:** type an address and the page is printed onto A4,
  loaded privately without your logins or cookies.
- **Scan to PDF:** scan from a scanner or all-in-one printer, take
  pictures of paper with your webcam, or add photos from your phone.
  InkLeaf PDF finds the page, lets you drag its corners, straightens it, and
  whitens the paper (or makes it black and white). Text recognition can
  run straight after. Pages › Insert from Scanner adds scanned pages to the
  open PDF.
- **Scanners:** InkLeaf PDF talks to scanners through WIA and TWAIN on
  Windows, SANE on Linux, and eSCL (AirScan) over the network on every
  system, so most flatbeds, all-in-ones and network printers work without
  extra software beyond their own driver. The scanner settings cover the
  glass or the document feeder (one side or both), resolution, page size
  (A4, A5, Letter, Legal or your own), brightness and contrast, and are
  remembered for each scanner.
- **Repair PDF:** rebuilds a broken index, reads back what it can from
  cut-off files, and as a last resort redraws the pages. Offered
  automatically when a file won't open.
- **Unlock PDF:** saves a copy of a protected file (with the password you
  know) without its password.
- **Ask this PDF, AI Summarizer and Translate PDF** (optional). Ask a
  question and the answer points to the pages it came from (tap a page
  number to jump there). Pick the AI in Tools › AI settings:
  - **Built-in AI**, free, with no key and no account. InkLeaf PDF downloads a
    small open model once ([Qwen 3.5](https://huggingface.co/Qwen), Apache
    2.0, in four sizes: Lite 0.5 GB, Quick 1.3 GB, Better 2.7 GB and Best
    5.6 GB) and runs it with
    [llama.cpp](https://github.com/ggml-org/llama.cpp), on your graphics card
    if it can. It works offline after that and nothing leaves your computer.
    The Android app runs the same models on the phone itself. On Windows,
    the installer can download them for you, and add desktop and Start menu
    shortcuts if you want them.
  - **Claude, ChatGPT, Gemini, Grok or Perplexity**, with your own API key.
    You pay the provider directly, and each key is stored encrypted and
    only ever sent to its own provider.
  - **AI on this computer**, through [Ollama](https://ollama.com),
    [LM Studio](https://lmstudio.ai), Jan or llama.cpp. Free, works
    offline, and nothing leaves your computer.
  - **Any other service** with an OpenAI-compatible API (OpenRouter, Groq,
    Mistral, a server on your network…).

  InkLeaf PDF loads each provider's current list of models, so new models show
  up without an update. Cloud AI is the only thing in InkLeaf PDF that sends
  your document anywhere, and only when you run it; Ask this PDF sends only
  the parts of the document that match the question. Translation goes into
  any of 56 languages and either lays the new words over a copy of the
  pages, keeping the layout, or makes a Word document. Words that a PDF
  stores one by one (anything justified in Word) are joined back into lines
  first, and any line the AI misses is asked for again.
- **All tools** (Ctrl+K or ⌘K): every tool on one searchable page, grouped
  as Organize, Optimize, Convert, Edit, Security and Intelligence.
- Several PDFs open at once in tabs, a recent-files home screen, and a
  View menu switch between light, dark and match-system themes.
- **Auto-save.** Documents you've opened or saved before are saved a few
  seconds after each change (switch it off from the "Saved" indicator or the
  File menu). Before a file is auto-saved over for the first time in a
  session, the original is copied to a Backups folder (the newest 40 are
  kept). Protected PDFs are never auto-saved, since that would remove their
  protection without asking.
- **Crash recovery.** Unsaved work, including brand-new documents, is copied
  somewhere safe every minute and offered back if InkLeaf PDF closes unexpectedly.
- **On your phone.** The Android app has its own native screens: your files
  first, a Tools tab and a Computer tab. Documents open for reading; tap the
  pencil for an edit sheet with annotate, text, sign and page tools. Pinch to
  zoom. Open PDFs from your files or cloud storage, or share them to InkLeaf PDF
  from any app. Editing is done by the same engine as the desktop app, so
  everything behaves the same. The phone has the desktop's tools too: Ask
  this PDF and the built-in AI, Share securely and Receive a file, Enhance
  pages, selecting and copying a PDF's own text (hold a finger on a word),
  backups of documents before they're saved over, and an update check for
  the APK from GitHub.
- **Phone ↔ computer.** Pair a phone with your computer by scanning a QR code
  (Tools › Connect a Phone), then send PDFs either way with one tap. Files go
  straight between the two over your Wi-Fi, encrypted (AES-256-GCM); there's
  no cloud and no account.
- **Share securely.** Lock a copy so only the right person can open it:
  with a strong generated code (it opens in any PDF app), or to one
  person's computer (it opens only in InkLeaf PDF there, so there's no code to
  leak). Save the locked file to send yourself, or send it with a pickup
  code: the other person types the code or scans its QR code and the file
  comes to them, straight over your Wi-Fi or through the relay for up to 7
  days. Without InkLeaf PDF, scanning the QR code downloads it in a browser.
  The relay only ever holds encrypted files; its source is in `relay/`.
- **Copy a PDF's own text.** With the Select tool, drag across the words
  in any PDF (or double-click one) and copy them.
- **Ribbon or classic toolbar.** The ribbon puts everything in tabs of
  labelled buttons along the top, like Word: Home, Insert, Pages, Review,
  Convert, AI and View, with the font controls in Home and page and zoom in
  a status bar at the bottom. Ctrl+F1 (or double-clicking a tab) folds it
  down to the tab names. The classic layout keeps the tool rail on the
  left: rest the pointer on a tool for its name, shortcut and what it does.
  Switch in View › Ribbon Toolbar or in Settings. New installs start with
  the ribbon; people updating keep the layout they know.
- **The open button** opens a menu: Open, recent files, a new blank PDF or
  window, and the ways to make a PDF (combine files, convert documents,
  pictures, scan, or a web page).
- **Default PDF app.** The start screen offers once to make InkLeaf PDF the app
  that opens PDFs (also under Help › Make InkLeaf PDF the Default PDF App). On
  Linux it's set straight away; Windows only lets you choose that yourself,
  so InkLeaf PDF opens Settings on its own entry for you to confirm, and notices
  when you have. File Explorer then shows a picture of each PDF's first
  page instead of an icon, and its preview pane shows every page to scroll
  through, in the installed and Microsoft Store versions alike: InkLeaf PDF
  installs its own thumbnail maker and previewer for File Explorer, drawn
  with PDFium, so nothing else is needed. The portable version and the
  AppImage aren't installed, so they don't offer it.
- **Fits in with your computer** (View › Settings, Ctrl+,):
  - starts when you sign in, waiting in the tray, so PDFs open straight
    away; or just stays in the tray when you close its windows;
  - opens PDFs as soon as your browser finishes downloading them;
  - reopens the files you had open last time, on the page you were reading;
  - on Windows, right-click PDFs in File Explorer to **combine** several
    into one, **print** or **compress** them, or right-click pictures and
    documents to **make a PDF** (installed version; on Windows 11 under
    "Show more options");
  - recent files, "New window" and "Open a PDF" on the taskbar button;
  - drop several pictures on InkLeaf PDF's icon and they become one PDF.
- Updates itself (installed version) when a new release is published.
- Unlimited undo, light and dark mode, keyboard shortcuts for every tool
  (press Ctrl+/ or ⌘/ to see them).

## Free and open source

Every tool is included for everyone: no paid tiers, licence keys or trial
limits. The code is licensed under the GNU GPL, version 3 or later, so you can
use, study, share and change it. If you share a changed version, it has to
stay open source under the same licence.

If InkLeaf PDF saves you time, you can buy me a coffee on
[Ko-fi](https://ko-fi.com/inkleaf). The app links there too, from
Help › Buy Me a Coffee, the coffee button in the title bar and the About box. (The link lives in
`src/shared/config.ts`; `.github/FUNDING.yml` adds the Sponsor button on
GitHub.)

## Contributing

Bug reports, ideas, translations and pull requests are all welcome. See
[ROADMAP.md](ROADMAP.md) for what's being worked on and what comes next,
[CONTRIBUTING.md](CONTRIBUTING.md) to get started and
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for how we treat each other. Please
report security problems privately, as described in [SECURITY.md](SECURITY.md).

Want to ask a question, share how you use InkLeaf or suggest an idea? Come
say hi on [r/inkleafapp](https://www.reddit.com/r/inkleafapp/) or the
[InkLeaf Discord](https://discord.gg/ewnF24GaZg). Bugs still
go to [GitHub Issues](https://github.com/priyanshdas/inkleaf/issues), so they
get tracked and fixed.

### Translating InkLeaf PDF

Every message in the app is written in English and wrapped in `t('…')`.
Translations live in `src/renderer/i18n/<code>.json`, one file per language.

```bash
npm run i18n                          # refresh the English list and show what each language is missing
node scripts/i18n.mjs --missing fr    # list the French strings still to do
```

Keep `{placeholders}` exactly as they are, keep both halves of
`{count, plural, one {…} other {…}}`, and leave shortcuts such as `Ctrl+S`
untouched. To add a language, add its code to `UI_LANGUAGES` in
`src/shared/i18n.ts` (and to `RTL_LANGUAGES` if it's written right to left),
then create its JSON file.

## Getting started

You need [Node.js](https://nodejs.org) 22 or newer.

```bash
npm install
npm start
```

That's it. The Rust core ships precompiled as `core/prebuilt/inkleaf_core.wasm`,
so you don't need Rust unless you change it.

## Building installers

Each platform's installer is best built on that platform:

```bash
npm run dist:win         # on Windows: NSIS installer + portable .exe
npm run dist:win:store   # on Windows: the Microsoft Store package (.appx)
npm run dist:mac         # on macOS:   .dmg + .zip, for Apple Silicon and Intel
npm run dist:linux       # on Linux:   AppImage + .deb (x64 and ARM) and .rpm (x64)
```

Output lands in `dist/`. `dist:win` makes an installer (`Inkleaf-Setup.exe`)
and a portable `.exe` that runs without installing. It can also be built on
Linux if Wine is installed. The Linux `.rpm` needs `rpmbuild`
(`sudo apt install rpm` on Ubuntu).

Which Linux file to download:

| You use | Download |
| --- | --- |
| Ubuntu, Debian, Mint, Pop!_OS | `.deb` (double-click to install) |
| Fedora, openSUSE, RHEL | `.rpm` |
| Anything else, or no install rights | `.AppImage` (make it executable, then run it) |

### Signing

Unsigned Windows builds trigger SmartScreen ("Windows protected your PC";
people click **More info → Run anyway**). Signing with a code-signing
certificate removes that warning and is worth doing before a public release.

On a Mac, apps from outside the App Store need to be signed with a
"Developer ID Application" certificate and notarised by Apple, or macOS
refuses to open them with a scary message. With an Apple Developer account:

1. In Xcode › Settings › Accounts (or at developer.apple.com › Certificates),
   create a **Developer ID Application** certificate.
2. In Keychain Access, export it with its private key as a `.p12` file and
   give it a password. Turn it into text with `base64 -i cert.p12 | pbcopy`.
3. At account.apple.com › Sign-In and Security › App-Specific Passwords,
   make a password for "Inkleaf notarisation".
4. Add these secrets to the repository (Settings › Secrets and variables ›
   Actions): `MAC_CERTIFICATE` (the base64 text), `MAC_CERTIFICATE_PASSWORD`,
   `APPLE_ID` (your developer account email), `APPLE_APP_SPECIFIC_PASSWORD`
   and `APPLE_TEAM_ID` (10 characters, shown at developer.apple.com ›
   Membership).

The release workflow then signs and notarises the Mac app automatically.
Until those secrets exist it still builds one, ad-hoc signed: it runs, but
people have to right-click › Open the first time, and it can't update
itself.

## Publishing an update

The installed app checks GitHub Releases for a newer version 15 seconds after
starting (and every six hours), downloads it in the background and offers a
restart. The portable `.exe` can't update itself; it says so if asked.

Updates come from the public repository `priyanshdas/inkleaf-releases` (see
`build.publish` in `package.json`), which holds only installers and update
files. GitHub Actions builds and publishes them for you:

1. Create the empty public repository `inkleaf-releases` on GitHub (once).
2. Make a fine-grained GitHub token with **Contents: read and write** on that
   repository, and add it to this repository's secrets as `RELEASES_TOKEN`
   (once).
3. For each release, raise `version` in `package.json` (for example to
   `2.4.1`), commit, then tag and push. Use the same number as
   `package.json`, with a `v` in front:

   ```bash
   git tag v2.4.1
   git push origin main v2.4.1
   ```

   `.github/workflows/release.yml` builds Windows, macOS and Linux installers
   and publishes them. Everyone on the installed version gets the update
   within a few hours.

To publish from your own computer instead, set `GH_TOKEN` and run
`npm run release:win` (or `npm run release` on each platform).

### Microsoft Store

The Store version doesn't update itself; Microsoft Store does that, and
"Check for updates" says so. Each release also needs a new Store submission:

1. The release workflow builds the Store package. Open the run on the
   **Actions** tab and download **Inkleaf-Microsoft-Store** from the bottom
   of its summary page (or build it yourself with `npm run dist:win:store`).
2. In [Partner Center](https://partner.microsoft.com/dashboard), open InkLeaf PDF,
   choose **Start update**, then **Packages**. Remove the old package, upload
   the new `.appx`, and submit.
3. Certification takes from a few hours to a few days. Store users then get
   the update automatically.

The Store only accepts a package with a higher version number than the last
one, so the version in `package.json` must always go up.

After a few PDFs are saved, the Store version asks once for a rating on the
Store, with a coffee link, ways to share InkLeaf PDF and a QR code for the
Android app. "Later" asks again much later, "Don't Ask Again" means never,
and nothing is sent anywhere unless a button is clicked
(`src/renderer/store-prompt.ts`; try it in development with
`INKLEAF_TEST_STORE=1`).

## The phone app

The Android app's screens are native, written in Kotlin with Jetpack Compose
(`mobile/android/ui`). The PDF itself is shown and edited by the same editor
as the desktop app, running underneath in a web view
([Capacitor](https://capacitorjs.com)) with its own buttons hidden: the
reader leaves its middle clear, and the page shows through there.

- `src/renderer/engine.ts` is the editor's side: the commands the native
  screens send it, and the state it reports back.
- `mobile/android/app/.../Engine.kt` is the native side, and
  `MainActivity.kt` puts the two together.
- `src/mobile/bridge.ts` gives the editor the phone's versions of the file,
  settings and link functions the desktop app gets from Electron.

The native screens use the same translations as everything else: `tr("…")`
and `msg("…")` in the Kotlin files are picked up by `scripts/i18n.mjs`.

In Android Studio, open the `mobile/android` folder. Run `npm run build:mobile`
first (and again after changing anything outside `mobile/android`), then
press Run.

Tests that need no phone:

```bash
cd mobile/android
./gradlew :ui:testDebugUnitTest :app:testDebugUnitTest
# pictures of every screen, in ui/build/shots/:
./gradlew :ui:testDebugUnitTest -Droborazzi.test.record=true
```

You need the Android SDK (Android Studio installs it) and JDK 21:

```bash
npm run android:apk                  # a debug APK to install on your own phone
npm run android:release              # the release APK and the Play Store bundle (.aab)
npm run build:mobile                 # or just update the app's pages, then
npx cap open android                 # open it in Android Studio to run on a phone or emulator
```

The built-in AI is compiled into the app from C++
(`mobile/android/app/src/main/cpp`), so the build also needs the Android NDK
and CMake 3.31 (Gradle installs both if they're missing) and Git. The first
build downloads llama.cpp at the pinned release into `mobile/android/app/.llama`
and checks it's the exact commit; that build takes several minutes, later
ones are quick. Only 64-bit ARM phones get the model runner; on other phones
the AI settings simply don't offer the built-in AI.

The app's version always matches `version` in `package.json`.

### Signing the Android app

Phones only install signed apps, and every update must be signed with the
same key, so make one key and keep it safe (a password manager and an
offline backup). Losing it means people would have to uninstall and
reinstall to get updates.

```bash
keytool -genkeypair -v -keystore inkleaf-upload.jks -alias inkleaf \
  -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 inkleaf-upload.jks          # on macOS: base64 -i inkleaf-upload.jks
```

Add these repository secrets: `ANDROID_KEYSTORE` (the base64 text),
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (`inkleaf` above) and
`ANDROID_KEY_PASSWORD`. Never commit the `.jks` file; `.gitignore` already
keeps it out.

The release workflow then attaches `Inkleaf-Android.apk` (to install
directly) and `Inkleaf-Android.aab` (for Google Play) to each release. For
Google Play, turn on Play App Signing and upload the `.aab`; the key above
becomes your upload key.

### iPhone

The iPhone app uses the same code. It needs a Mac with Xcode to build
(`npx cap add ios`, then `npx cap open ios`) and an Apple Developer account
to put on the App Store. It's planned but not released yet.

## How it's put together

```
src/main/        Electron main process: windows, menus, file access, the phone link server
src/renderer/    the editor UI (TypeScript, no framework), shared by desktop and phone
src/mobile/      the phone side: Capacitor bridge, phone end of the link
mobile/android/ui/  the Android app's native screens (Kotlin + Compose)
src/shared/      code both sides use: the API types, AI services, the link protocol, locking and pickup codes
mobile/android/  the Android project: the app around the screens and the engine, plus Java for saving, printing and opening files
core/            Rust PDF core, compiled to WebAssembly
relay/           the small Vercel service that holds pickup files until they're collected
website/         the project website, including the browser download page for pickup codes (website/get)
tests/           fixtures and the end-to-end test
scripts/         build scripts
```

The phone link: the computer runs a small server on your local network
(port 47731) only while a phone is paired. Pairing shares a random key
through the QR code; every message after that is sealed with AES-256-GCM
using a key derived from it, and carries a timestamp and nonce so it can't
be replayed. The phone keeps one request open while InkLeaf PDF is on screen, so
files sent from the computer arrive straight away. See
`src/shared/link-protocol.ts`.

Share securely, in two parts (`src/shared/lock.ts` and `src/shared/pickup.ts`):

- **Locking.** "Anyone with the code" makes a 20-character code (100 bits)
  and uses it as the password of an ordinary AES-256 PDF, so any PDF app
  can open it. "One person's device" gives each computer a key pair (X25519),
  with the private half kept in the system keychain through Electron's
  `safeStorage`. Its public half is the receive code. A file locked for that
  code is sealed with AES-256-GCM under a key agreed with it, and wrapped in
  a one-page PDF that explains what it is to other apps.
- **Pickup codes.** A 24-character code: the first 7 characters name the
  file, and the other 17 are the secret. The key, and a token for deleting
  the file, are derived from that secret, so the relay only ever sees
  encrypted bytes and never the code. While InkLeaf PDF is open, the sender
  also serves the file on the local network; the receiver looks for it
  there first (UDP port 47733), then falls back to the relay. The relay
  keeps a file until it's picked up or for 7 days at most, up to 100 MB.
  `relay/README.md` covers deploying your own and pointing InkLeaf PDF at it.

The renderer never touches the file system. It asks the main process to open
and save files through a small API (`src/shared/api.ts`), and the main process
only lets a window overwrite files that window opened or picked in Save As.

Rendering uses [pdf.js](https://mozilla.github.io/pdf.js/), and its text
layer lies invisibly over each page so the Select tool can select the PDF's
own words (`src/renderer/text-select.ts`). Saving uses
[pdf-lib](https://pdf-lib.js.org) to draw annotations, fill forms and rearrange
pages. The Rust core (built on [lopdf](https://github.com/J-F-Liu/lopdf)) does
the parts pdf-lib can't:

- **Redaction**, used by both Redact and Edit text. It replays each page's
  content stream, works out where every glyph lands, and drops the ones inside
  a redaction box while inserting spacing so the surviving glyphs don't move.
  Everything else in the stream is copied through byte for byte.
- **Unlocking** encrypted PDFs so they can be edited.
- **Clean-up** before writing: anything no longer reachable (deleted pages,
  replaced text) is dropped so it doesn't linger in the saved file.

Edits are kept as a list of changes on top of the original file until you save.
That's what makes undo cheap, and why an edited line stays editable after
saving for as long as the document is open.

### Changing the Rust core

Install Rust from [rustup.rs](https://rustup.rs), then:

```bash
rustup target add wasm32-unknown-unknown
npm run build:core     # rebuilds core/prebuilt/inkleaf_core.wasm
npm run test:core      # Rust unit and integration tests
```

`core/examples/ikcli.rs` is a small command-line wrapper that's handy for trying
the core on real files:
`cargo run --example ikcli -- redact in.pdf out.pdf '[{"page":0,"rects":[{"x0":100,"y0":700,"x1":200,"y1":720}]}]'`

## Tests

```bash
python3 tests/make_fixtures.py   # needs reportlab and qpdf
npm test                         # on a headless Linux box: xvfb-run -a npm test
```

The end-to-end test drives the real app with the mouse and keyboard (edits
text, draws, redacts, signs, fills a form, rearranges pages, opens protected
files), saves, and then checks the saved files with poppler and pypdf rather
than trusting the app's own state. Set `INKLEAF_SHOTS=/some/folder` to keep
screenshots, and `ONLY=<name>` to run one part (`ONLY=print`, say; the
names are at the bottom of `tests/smoke.mjs`).

PDF 2.0 files are checked against the PDF Association's samples in
`tests/fixtures/pdf20/`. XFA forms are checked against real forms with
`ONLY=realforms`: put any forms you want to test in `tests/real-forms/` (see
the README there; the forms themselves aren't shared in the repository).


The Windows thumbnail maker's drawing code has its own check, which needs a
C++ compiler and PDFium (`pip install pypdfium2`): `node tests/thumbnails.mjs`.
The DLL itself is rebuilt with `native/thumbnails/build.sh` (MinGW-w64);
PDFium is downloaded at a fixed version when a Windows build is made.
## Performance

`tests/bench/` has two benchmarks that drive the real app on a 300-page PDF
(`python3 tests/bench/make_big.py` makes it):

- `bench.mjs` times start-up, opening, page jumps, zoom, undo, saving, extract and split.
- `frames.mjs` measures frame times while drawing, dragging, scrolling and typing.
  Run it with `DPR=2` to simulate a high-DPI laptop screen, where slowdowns show first.

Things that keep it fast, worth preserving when changing the viewer:

- Only pages near the viewport keep full-resolution canvases; others keep a small preview.
- While scrolling, pages get a quick low-resolution render first and sharpen once you pause.
- Highlights are painted into the page render, not a blended layer (blending is costly every frame).
- The mark being drawn or dragged lives on its own temporary layer, so a frame repaints one mark, not the page.
- Undo snapshots share unchanged data instead of copying the document.
- The PDF writer loads after start-up, and split parses the document once for all output files.

## Known limits

- **Scanned PDFs** are pictures of text. Run Tools › Recognise text (OCR)
  first; after that Find, copy and Edit text work on them. Edited words on a
  scan are covered and retyped; the picture underneath isn't changed, and
  Redact on a scan covers the area rather than removing pixels.
- **Share securely** is in the desktop app only for now; the phone app
  can't lock, send or receive files this way yet. Files sent through the
  relay can be up to 100 MB and wait 7 days at most. A file locked to one
  person's computer won't open after that computer is reset or replaced, so
  they'll need a new copy.
- **Selecting text** works on the words in the PDF. Pictures and drawings
  that were already in the file can't be selected or moved, only things
  you've added.
- **Compare** works on the words. Pictures, colours and layout changes aren't
  reported.
- **PDF to Word, Markdown and HTML** rebuild paragraphs and headings from
  where the text sits. Columns come out as plain paragraphs; scanned pages
  are copied in as pictures. **PDF to Excel** finds tables by how the text
  lines up, which works well for invoices and statements but not for tables
  drawn as pictures (run OCR first).
- **Translating over the page** replaces each line where it was. Longer
  translations are shrunk to fit the original line, so check the result;
  for long documents the Word option often reads better.
- **Small models** (the built-in AI's Quick model, or a few-billion-parameter
  model in Ollama) summarize and answer questions well, and translate
  line by line; their translations are plainer than a cloud model's. If
  some lines come back untranslated, InkLeaf PDF says how many; try Better or a
  cloud provider for those documents. On a phone the built-in AI reads less
  of the document per question, so answers stay quick on its processor.
- **Language packs** (OCR models and the Chinese, Japanese and Korean fonts)
  need an internet connection the first time each one is used. They come
  from jsDelivr; your pages are never sent anywhere.
- **Interface translations** were written for this release and haven't all
  been checked by native speakers yet. If something reads oddly in your
  language, please open an issue or a pull request.
- **Scan to PDF** finds the page by looking for the bright sheet on a darker
  background. On a white desk, drag the corners into place yourself.
- **Scanners:** InkLeaf PDF uses the scanner's own driver, so some scanners need
  their maker's full software installed (not just the printer driver).
  Older drivers sometimes show their own scan window even when InkLeaf PDF asks
  them not to. Scanning from a scanner on a Mac works with network scanners
  (eSCL/AirScan) only, for now.
- **File Explorer** (Windows): the thumbnails and preview pane only apply
  while InkLeaf PDF is your default PDF app. PDFs locked with a password show
  InkLeaf PDF's icon and no preview. The right-click menu entries need the
  installed version; on Windows 11 they're under "Show more options".
- **Opening downloads** only works while InkLeaf PDF is running; switch on
  "Start InkLeaf PDF when I sign in" in Settings to have it always ready.
- **PDF/A** output is PDF/A-2b. Files with transparency groups or unusual
  fonts may still need a dedicated tool to pass a strict validator; InkLeaf PDF
  lists anything it couldn't fix.
- **Without LibreOffice**, converted Word files lose page headers, footers and
  exact fonts, and slides drop charts, SmartArt and effects.
- **Print** sends the pages as 200 dpi pictures, which keeps every mark and
  form value exactly as on screen but makes large print jobs slower than
  printing from a dedicated PDF reader. Booklets need a printer that prints
  on both sides (or turning the stack over by hand).
- Edited text keeps the document's own font when that font is embedded with
  a proper Unicode character map (PDFs saved from browsers and Office usually
  are). Embedded fonts are often subsets holding only the letters the
  document used, so typing a letter the subset lacks switches that line to
  the closest standard font (Helvetica, Times or Courier). Fonts that map
  their own private codes, or whose licence forbids embedding, are never
  reused. Lines in scripts that need shaping (Devanagari, Arabic, Thai and
  so on) are always written in the matching Noto font.
- Installed fonts in the text toolbar's font list come from the system font
  list. Fonts stored in collection files (.ttc) can't be embedded in a PDF
  and are refused with a message.
- Text drawn inside embedded form objects (some PDF generators wrap whole pages
  in one) is covered but not removed. Text in vertical CJK fonts or unusual
  multi-byte encodings is also left in place; the app warns about those when
  you save.
- Form fields are fillable on the original document's pages. Pages merged in
  from another PDF keep their fields' appearance but not their fillability.
- **XFA forms:** when a form's script hides a part, or a box grows with its
  text, the form is laid out again, which takes a moment on very large
  forms. Signing works with certificate files; smart cards and the Windows
  certificate store aren't supported yet.

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io),
certificate by [SignPath Foundation](https://signpath.org).

Windows builds are signed in GitHub Actions straight from this repository's
source, and only after a maintainer approves each release. Nothing built on
anyone's own computer is signed.

**Team roles**

| Role | Who |
| --- | --- |
| Committers and reviewers | [Priyansh Das (@priyanshdas)](https://github.com/priyanshdas) |
| Approvers | [Priyansh Das (@priyanshdas)](https://github.com/priyanshdas) |

Pull requests from anyone else are reviewed by a committer before they're
merged.

**Privacy.** InkLeaf PDF doesn't send any information to other networked
systems unless you ask it to: when you use the AI tools, Web page to PDF,
send or receive a file with a pickup code, download a language pack, check
for updates, or open the scanner (which looks for network scanners on your
own network only). See the
[Privacy Policy](PRIVACY.md) for exactly what is sent, and to whom.

## Terms and privacy

Using InkLeaf PDF means agreeing to the [Terms of Use](TERMS.md) and
[Privacy Policy](PRIVACY.md). The installer shows both before installing,
the portable and Linux builds ask once on first start, and both are under
Help in the app. In short: InkLeaf PDF is provided as is, with no warranty and
no liability for how it's used, and it collects nothing about you. Both
also list what InkLeaf PDF changes on your computer (startup, File Explorer's
menu and thumbnails) and what it does on it (opening downloaded PDFs,
finding scanners), all of which you can switch off in Settings.

## Licence

Copyright © 2026 Priyansh Das.

InkLeaf PDF is free software: you can redistribute it and/or modify it under the
terms of the GNU General Public License as published by the Free Software
Foundation, either version 3 of the License, or (at your option) any later
version. It is distributed in the hope that it will be useful, but WITHOUT ANY
WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR
A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the full text.

InkLeaf PDF is built on other open-source projects under their own licences, all
compatible with the GPL; [THIRD-PARTY.md](THIRD-PARTY.md) lists them.
