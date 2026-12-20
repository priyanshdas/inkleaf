# Third-party software

InkLeaf PDF is licensed under the GNU General Public License, version 3 or later
(see `LICENSE`). It's built on these open-source projects, each under its own
licence. All of them can be combined with GPL-3.0 software; their notices
must travel with any copy of InkLeaf PDF you share.

| Component | Used for | Licence |
| --- | --- | --- |
| [Electron](https://www.electronjs.org) | The desktop app shell | MIT |
| [pdf.js](https://github.com/mozilla/pdf.js) | Drawing pages, reading text | Apache-2.0 |
| [pdf-lib](https://github.com/Hopding/pdf-lib) | Writing PDFs | MIT |
| [@pdf-lib/fontkit](https://github.com/Hopding/fontkit) | Reading and embedding fonts | MIT |
| [lopdf](https://github.com/J-F-Liu/lopdf) | The Rust PDF core | MIT |
| [QuickJS](https://bellard.org/quickjs/) and [quickjs-emscripten](https://github.com/justjake/quickjs-emscripten) | The sandbox XFA forms' own scripts run in | MIT |
| [bwip-js](https://github.com/metafloor/bwip-js) and [Barcode Writer in Pure PostScript](https://bwipp.terryburton.co.uk) | Encoding the barcodes on XFA forms | MIT |
| [UTIF.js](https://github.com/photopea/UTIF.js) and [pako](https://github.com/nodeca/pako) | Showing TIFF pictures in XFA forms (browsers can't) | MIT |
| [PKI.js](https://github.com/PeculiarVentures/PKI.js) and [ASN1.js](https://github.com/PeculiarVentures/ASN1.js) | Making and checking digital signatures | BSD-3-Clause |
| [Forge](https://github.com/digitalbazaar/forge) | Opening certificate files (.pfx, .p12) to sign with | BSD-3-Clause |
| [jpeg-decoder](https://github.com/image-rs/jpeg-decoder), [jpeg-encoder](https://github.com/vstroebel/jpeg-encoder) | Compressing photos | MIT / Apache-2.0 |
| [sha2](https://github.com/RustCrypto/hashes), [flate2](https://github.com/rust-lang/flate2-rs), [serde](https://serde.rs) | Rust core helpers | MIT / Apache-2.0 |
| [Tesseract](https://github.com/tesseract-ocr/tesseract) and [tesseract.js](https://github.com/naptha/tesseract.js) | Text recognition (OCR) | Apache-2.0 |
| [tessdata](https://github.com/tesseract-ocr/tessdata_best) language models, packaged as [@tesseract.js-data](https://github.com/naptha/tessdata) | OCR in all 56 languages on a computer; English, Hindi, Bengali and Italian built into the phone app | Apache-2.0 (models), MIT (packaging) |
| [docx](https://github.com/dolanmiu/docx) | Exporting to Word | MIT |
| [mammoth](https://github.com/mwilliamson/mammoth.js) | Reading Word files | BSD-2-Clause |
| [ExcelJS](https://github.com/exceljs/exceljs) | Reading and writing Excel files | MIT |
| [PptxGenJS](https://github.com/gitbrent/PptxGenJS) | Writing PowerPoint files | MIT |
| [JSZip](https://github.com/Stuk/jszip) | Reading PowerPoint files | MIT |
| [marked](https://github.com/markedjs/marked) | Reading Markdown | MIT |
| [LibreOffice](https://www.libreoffice.org) | Exact office conversion, when the user has it installed (not bundled) | MPL-2.0 |
| [electron-updater](https://github.com/electron-userland/electron-builder) | Automatic updates | MIT |
| [HarfBuzz](https://github.com/harfbuzz/harfbuzzjs) (harfbuzzjs) | Trimming fonts down to the characters a saved PDF uses | MIT |
| [bidi-js](https://github.com/lojjic/bidi-js) | Ordering right-to-left text | MIT |
| [regenerator-runtime](https://github.com/facebook/regenerator/tree/main/packages/runtime) | Support code fontkit needs for Indic and South-East Asian scripts | MIT |
| [@vercel/blob](https://github.com/vercel/storage/tree/main/packages/blob) | Sending files between phone and computer through the share relay | Apache-2.0 |
| [Lucide](https://lucide.dev) | Icons | ISC |
| [Instrument Sans](https://github.com/Instrument/instrument-sans) | Interface font | SIL Open Font License 1.1 |
| [DejaVu fonts](https://dejavu-fonts.github.io) | Fallback font in saved PDFs | Bitstream Vera licence |
| [Liberation fonts](https://github.com/liberationfonts/liberation-fonts) | Built-in fonts for PDF/A | SIL Open Font License 1.1 |
| [Noto fonts](https://fonts.google.com/noto) | Typing in Hindi, Bengali, Arabic and other scripts | SIL Open Font License 1.1 |
| [PDFium](https://pdfium.googlesource.com/pdfium/), built by [pdfium-binaries](https://github.com/bblanchon/pdfium-binaries) | Drawing File Explorer's PDF thumbnails (Windows) | BSD-3-Clause; the libraries inside it (FreeType, ICU, libjpeg-turbo, OpenJPEG, Little CMS, libpng, zlib, Abseil, AGG and others) are under their own permissive licences, shipped in `resources/thumbnails/licenses` |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) | The built-in AI (downloaded on a computer when you turn it on; built into the Android app) | MIT |
| [Qwen 3.5](https://huggingface.co/Qwen) models | The built-in AI's Lite, Quick, Better and Best models (downloaded when you choose one; not bundled) | Apache-2.0 |
| sRGB colour profile by Graeme W. Gill (from ArgyllCMS) | Colour profile for PDF/A | Public domain |
| The AI service you pick in AI settings (Claude, ChatGPT, Gemini, Grok, Perplexity, a local model or any compatible service) | AI Summarizer and Translate (optional, your own key; not bundled) | That service's own terms |

Test files only (in the source code, not in the app):

| Files | Used for | Licence |
| --- | --- | --- |
| [PDF 2.0 examples](https://github.com/pdf-association/pdf20examples) by the PDF Association (`tests/fixtures/pdf20/`) | Checking that PDF 2.0 files open, read and save correctly | CC BY-SA 4.0 |

The full licence texts ship inside each package (`node_modules/<name>/LICENSE`
when building from source) and next to the bundled files in the app.

## Contributors' code

Prepare to Send, Search a folder, batch steps, Find & Replace, links, the
cloud, polygon, callout, squiggly and shading marks, editing the pictures
already in a PDF (with the Rust core's picture moving), and bookmarks from
headings were brought over from [ASDW22A](https://github.com/ASDW22A)'s fork,
[inkleaf-pdf-editor](https://github.com/ASDW22A/inkleaf-pdf-editor), under the
same GPL-3.0-or-later licence, and adapted to InkLeaf PDF.
