# InkLeaf Native

InkLeaf PDF 4.0, rebuilt as native apps: Rust with GPUI on Windows and
Linux, Jetpack Compose on Android, both on one shared engine. The rest of the
InkLeaf Suite (Docs, then spreadsheets, slides and notes) will follow on
the same engine.

InkLeaf 3.x (Electron) stays the released version until 4.0 does
everything it does.

## What's here

```
engine/            the shared engine (Rust)
  include/         inkleaf_engine.h, the C interface the apps use
  src/pdfium/      drawing pages and reading their text, with PDFium
  src/model.rs     every kind of edit, the same JSON shape as 3.x
  src/document.rs  an open document: pages, marks, forms, undo
  src/editor.rs    a document drawn the way the editor shows it
  src/decor.rs     watermark, page numbers, header and footer per page
  src/text/        laying out text: fonts, scripts, shaping, right to left
  src/export/      saving: bakes the edits into a new PDF
  src/pdf/         whole-file tools from 3.x: unlock, redact, repair,
                   compress, protect
  src/capi.rs      the C interface itself
  tests/           Rust tests, and tests/c for a C++ program using the header
android/           the engine for the Android app
  src/lib.rs       the JNI layer: the C interface for Kotlin
  kotlin/          Native.kt, what the Kotlin app calls
  tests/           EngineCheck.java, which runs the JNI layer in a Java VM
tests/fixtures/    sample PDFs the tests use
tests/fonts/       fonts the tests use (see its README for licences)
assets/            files the engine and apps share: the Liberation fonts
tools/             fetch-pdfium.mjs, build-android.mjs, and the script behind base14.rs
PROGRESS.md        what's done and what's left, with tick boxes
```

`desktop/` is the Windows and Linux app (see its README). Still to come:
the Compose app itself.

## How the engine fits together

PDFium (the PDF engine in Chrome) draws pages. Our own code, built on
lopdf, does everything that changes a file. Rust owns both. The desktop
app (Rust too) calls the engine directly; the Android app goes through its
C interface and a thin JNI layer. Both get the same behaviour.

PDFium isn't thread-safe, so the engine gives it a thread of its own and
queues every call there. The apps can ask for pages from any thread. A
request can carry a cancel flag, so pages scrolled past are skipped instead
of delaying the one you stop on.

Edits work the way they did in 3.x: the PDF files never change while you
work. Everything is recorded as a layer over the original pages, with cheap
undo, and only written into a new PDF when you save.

## Building and testing

You need Rust and Node.js (only to fetch PDFium). The Rust version is
pinned in `rust-toolchain.toml` (1.100.0); `rustup toolchain install` in
this folder fetches it, and every build here, on a PC or on GitHub, uses it.

```sh
node tools/fetch-pdfium.mjs        # PDFium for this computer, checked against its hash
cargo test                         # the engine's tests
engine/tests/c/run.sh              # C++ through the header (Linux)
```

`node tools/fetch-pdfium.mjs all` fetches every platform. PDFium is the
same build 3.x ships (chromium/8057), from
[pdfium-binaries](https://github.com/bblanchon/pdfium-binaries).

`cargo build --release` makes `inkleaf_engine.dll` on Windows and
`libinkleaf_engine.so` on Linux and Android. PDFium is loaded at run time
from beside the program, so ship `pdfium.dll` / `libpdfium.so` next to it.

OCR loads Tesseract the same way, from a path the app gives
(`ik_ocr_start`), with its unpacked `.traineddata` language models. The OCR
tests run when Tesseract is found: on Linux `apt install libtesseract5
tesseract-ocr-eng` is enough; elsewhere set `INKLEAF_TESSERACT` to the
library and `INKLEAF_TESSDATA` to the models folder. Without it they skip.

Sending pickups has one test that uses the real relay and Vercel Blob; it
only runs when asked: `cargo test --test send -- --ignored`.

### Android

The Android app loads `libinkleaf.so` (the engine with its JNI layer) and
`libpdfium.so`, and calls the engine through `android/kotlin/…/Native.kt`.
To build both for every kind of phone (64-bit and 32-bit ARM, and the
emulators), for Android 7.0 and newer:

```sh
cargo install cargo-ndk
rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android i686-linux-android
ANDROID_NDK_HOME=/path/to/ndk/29.0.14206865 node tools/build-android.mjs
```

They land in `android/jniLibs/<abi>/`, for the app's `src/main/jniLibs`. The
NDK is r29, the same version 3.x builds with, and the 64-bit libraries are
ready for 16 KB pages, as Google Play requires.

The JNI layer is tested without a phone: `node android/tests/run.mjs`
builds it for this computer and runs every call through a Java VM, using a
Java stand-in made from `Native.kt` (it also checks that `Native.kt` and the
Rust side match). It needs a JDK; Android Studio's own works (set
`JAVA_HOME` to its `jbr` folder).

To see a page the way the engine draws it:

```sh
INKLEAF_PDFIUM=third_party/pdfium/linux-x64/lib/libpdfium.so \
  cargo run --example draw -- some.pdf 1 1.5 page.ppm
```

## Where 4.0 stands

Step 1 is the shared engine. Done so far:

- drawing with PDFium: any page, any zoom, InkLeaf's own crop and turns,
  tiles for deep zoom, BGRA for the desktop or RGBA for Android, cancelling, and
  form fields (which PDFium leaves out unless asked)
- page text with positions and fonts, for selecting, searching and editing
- the edit model and undo, ported from 3.x's document.ts
- 3.x's Rust core: unlock, true redaction, repair, compress, protect
- saving: page order, pages from other files, turns, crops, redaction,
  sticky notes, bookmarks, and pen, line, arrow, box, ellipse, highlight
  and whiteout marks
- text, new and edited: the 14 standard fonts, installed and document
  fonts (TrueType, CFF, .ttc collections), and every script with a
  language-pack font, shaped with HarfBuzz's rules (rustybuzz), right to
  left where it should be, subset into the file and copyable back out
- stamps, pictures and signatures (PNG transparency kept), watermarks,
  page numbers, headers and footers
- forms: values filled into the PDF's own fields with fresh appearances,
  new fields designed in the editor saved as real fillable ones; a
  deleted page's fields leave with it, and Extract keeps a working form
- the C interface, used from C++ in tests/c

Saving now covers everything a 3.x document can hold. Next in the engine:
reusing a document's own fonts for edited text, then the rest of 3.x's PDF
logic still in TypeScript (search, compare, PDF/A, secure share, OCR text
layer, conversion), and the Android build with its JNI layer.

Then: the desktop app (GPUI), then the Android app.

## Licence

GPL-3.0-or-later, like the rest of InkLeaf. PDFium is BSD-3-Clause and
Apache-2.0; its licences come with each download in
`third_party/pdfium/<platform>/licenses`.
