// SPDX-License-Identifier: GPL-3.0-or-later
// Builds everything Electron needs into ./app
//
//   node scripts/build.mjs          one-off build
//   node scripts/build.mjs --watch  rebuild TypeScript on change
//   node scripts/build.mjs --core   also recompile the Rust core (needs cargo)

import { build, context } from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'app');
const args = new Set(process.argv.slice(2));
const watch = args.has('--watch');

const r = (...p) => path.join(root, ...p);
const nm = (...p) => r('node_modules', ...p);

/**
 * One fix to pdf.js's XFA layout. An XFA text box with no set height grows
 * with its text, but when its caption sits beside it (on the left, the usual
 * place) pdf.js took the caption's height as the box's and forgot the text's,
 * so the box never grew and its text was cut off. The box is now as tall as
 * the taller of the two. The pattern has to match exactly once: if a pdf.js
 * update changes this code, the build stops here so the fix can be checked.
 */
function fixPdfjsWorker(file) {
  const code = fs.readFileSync(file, 'utf8');
  const beside = /case"left":case"right":case"inline":(\w+)\+=(\w+);break;case"top":case"bottom":(\w+)\+=(\w+)/g;
  const found = code.match(beside) ?? [];
  if (found.length !== 1) throw new Error(`pdf.js worker: the XFA caption-height fix matched ${found.length} times, not once. Check it against this pdf.js version (scripts/build.mjs).`);
  fs.writeFileSync(file, code.replace(beside, 'case"left":case"right":case"inline":$1+=$2;$3=Math.max($3,$4);break;case"top":case"bottom":$3+=$4'));
}

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
}

// --- Rust core -------------------------------------------------------------

const prebuiltWasm = r('core', 'prebuilt', 'inkleaf_core.wasm');

if (args.has('--core')) {
  console.log('compiling Rust core to WebAssembly…');
  // The bytes have to come out the same on every machine, or the CI check that
  // compares them with the committed file can never pass. rustc writes the full
  // path of every dependency source file into the module (the panic locations),
  // so a build under /home/runner and a build under /home/sandbox differ by the
  // length of that prefix alone. Map the cargo registry onto a fixed path, so
  // what the module contains depends on the code and the pinned toolchain and
  // on nothing else. The --cfg repeats what core/.cargo/config.toml sets for
  // this target: an env override replaces that file's flags wholesale.
  const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
  const coreFlags = [
    '--cfg', 'getrandom_backend="custom"',
    `--remap-path-prefix=${path.join(cargoHome, 'registry')}=/cargo-registry`,
  ].join('\x1f');
  execFileSync('cargo', ['build', '--release', '--target', 'wasm32-unknown-unknown', '--locked'], {
    cwd: r('core'),
    stdio: 'inherit',
    env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: coreFlags },
  });
  copy(r('core', 'target', 'wasm32-unknown-unknown', 'release', 'inkleaf_core.wasm'), prebuiltWasm);
}

if (!fs.existsSync(prebuiltWasm)) {
  console.error('core/prebuilt/inkleaf_core.wasm is missing. Run `npm run build:core` (needs Rust).');
  process.exit(1);
}

// --- icons -----------------------------------------------------------------
// We inline the few Lucide icons we use so buttons can colour them with CSS.

const iconNames = [
  'mouse-pointer-2', 'hand', 'type', 'text-cursor-input', 'pen-line', 'highlighter',
  'square', 'circle', 'minus', 'move-up-right', 'eraser', 'image', 'signature',
  'folder-open', 'save', 'undo-2', 'redo-2', 'zoom-in', 'zoom-out', 'rotate-ccw',
  'rotate-cw', 'trash-2', 'file-plus', 'files', 'scissors', 'file-output', 'panel-left',
  'chevron-left', 'chevron-right', 'chevron-down', 'x', 'bold', 'italic',
  'rectangle-horizontal', 'copy', 'plus', 'file-text', 'upload', 'check', 'keyboard',
  'grip-vertical', 'maximize-2', 'shapes', 'info', 'pencil', 'file-plus-2', 'layers',
  'eye-off', 'lock-open', 'square-pen', 'paint-bucket', 'brush', 'panel-right', 'sun', 'moon', 'monitor', 'clock', 'coffee', 'file-input', 'table', 'presentation', 'globe',
  'underline', 'align-left', 'align-center', 'align-right', 'baseline', 'search',
  'message-square', 'stamp', 'text-cursor', 'crop', 'printer', 'bookmark', 'list-tree', 'scan-text', 'file-archive',
  'key-round', 'lock', 'image-up', 'panel-left-open', 'panel-left-close', 'message-circle-question',
  'smartphone', 'qr-code', 'share-2', 'send', 'menu', 'more-vertical', 'shield-check', 'badge-check', 'shield-alert', 'shield-x', 'star', 'mail', 'link', 'git-compare', 'droplets', 'file-image', 'images', 'file-type', 'hash', 'wrench', 'refresh-cw',
  'arrow-up', 'arrow-down', 'book-open', 'rectangle-vertical', 'columns-2', 'case-sensitive', 'pen-tool', 'download', 'contrast',
  'scan-line', 'camera', 'aperture', 'maximize', 'ruler', 'sliders-horizontal', 'sparkles', 'languages', 'file-minus', 'layout-grid', 'sheet', 'archive', 'list-ordered',
  'corner-down-right', 'chevrons-down-up', 'chevrons-up-down', 'arrow-right-left',
  'clipboard-paste', 'chevron-up', 'ratio', 'app-window', 'fullscreen', 'settings-2', 'file-down',
  'git-branch', 'message-circle', 'messages-square',
  'locate', 'wrap-text', 'strikethrough', 'image-plus', 'waves', 'cloud', 'pentagon',
];

function writeIcons() {
  const lines = [
    '// Generated by scripts/build.mjs from lucide-static (ISC licence).',
    '// Add names to the list in that script rather than editing this file.',
    '',
    'export const icons: Record<string, string> = {',
  ];
  for (const name of iconNames) {
    const raw = fs.readFileSync(nm('lucide-static', 'icons', `${name}.svg`), 'utf8');
    const svg = raw
      .replace(/<!--.*?-->/gs, '')
      .replace(/\s*class="[^"]*"/, '')
      .replace(/\s*width="24"\s*height="24"/, '')
      .replace(/\s+/g, ' ')
      .replace(/> </g, '><')
      .replace(/ >/g, '>')
      .trim();
    lines.push(`  '${name}': '${svg.replace(/'/g, "\\'")}',`);
  }
  lines.push('};', '');
  const target = r('src', 'renderer', 'generated', 'icons.ts');
  const next = lines.join('\n');
  if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== next) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, next);
  }
}

// --- terms and privacy ------------------------------------------------------
// TERMS.md and PRIVACY.md are the single source. The app shows them from
// Help, and the installers show them (as plain text) before installing.

function plainText(markdown) {
  return markdown
    .replace(/^#+\s*/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/^\| --- .*\n/gm, '')
    .replace(/^\| (.*) \|$/gm, (_, row) => row.split(' | ').join(' - '))
    .replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/—/g, '-');
}

function writeLegal() {
  const terms = fs.readFileSync(r('TERMS.md'), 'utf8');
  const privacy = fs.readFileSync(r('PRIVACY.md'), 'utf8');
  const legal = path.join(out, 'renderer', 'legal');
  fs.mkdirSync(legal, { recursive: true });
  fs.writeFileSync(path.join(legal, 'terms.md'), terms);
  fs.writeFileSync(path.join(legal, 'privacy.md'), privacy);
  const text = [
    'Please read these terms and the privacy policy. By installing InkLeaf PDF you agree to them.',
    '',
    plainText(terms),
    '',
    '========================================================================',
    '',
    plainText(privacy),
    '',
    '========================================================================',
    '',
    'InkLeaf PDF is free software under the GNU General Public License, version 3 or later.',
    'The full licence is installed with the app (LICENSE.txt) and is at https://www.gnu.org/licenses/gpl-3.0.html',
    '',
  ].join('\r\n').replace(/\r?\n/g, '\r\n');
  // a byte-order mark tells the Windows installer the file is UTF-8
  fs.writeFileSync(r('build', 'installer-terms.txt'), '\ufeff' + text);
  // electron-builder would put a build/license_en.txt on the Mac disk image
  // too, and the disk-image tool can't read that byte-order mark, so make
  // sure an old copy isn't lying around
  fs.rmSync(r('build', 'license_en.txt'), { force: true });
}

// --- static files ----------------------------------------------------------

function copyStatic() {
  const renderer = path.join(out, 'renderer');
  // the tray icon (src/main/desktop.ts)
  copy(r('build', 'icon.png'), path.join(out, 'icon.png'));
  copy(r('src', 'renderer', 'index.html'), path.join(renderer, 'index.html'));
  copy(r('src', 'renderer', 'styles.css'), path.join(renderer, 'styles.css'));
  copy(r('src', 'renderer', 'assets'), path.join(renderer, 'assets'));
  // interface translations (strings.json is only the English list, for translators)
  const i18n = r('src', 'renderer', 'i18n');
  if (fs.existsSync(i18n)) {
    for (const f of fs.readdirSync(i18n).filter((f) => f.endsWith('.json') && f !== 'strings.json')) {
      copy(path.join(i18n, f), path.join(renderer, 'i18n', f));
    }
  }
  const font = nm('@fontsource-variable', 'instrument-sans', 'files');
  for (const subset of ['latin', 'latin-ext']) {
    for (const style of ['normal', 'italic']) {
      copy(path.join(font, `instrument-sans-${subset}-standard-${style}.woff2`),
        path.join(renderer, 'assets', 'fonts', `instrument-sans-${subset}-${style}.woff2`));
    }
  }
  copy(prebuiltWasm, path.join(renderer, 'core.wasm'));

  // Noto fonts for every script except Chinese, Japanese and Korean (those
  // are large and download on first use): about 200 KB a style each.
  const noto = path.join(renderer, 'assets', 'fonts', 'noto');
  for (const pkg of NOTO_PACKAGES) {
    const dir = nm('@expo-google-fonts', pkg);
    const base = fs.readdirSync(path.join(dir, '400Regular')).find((f) => f.endsWith('.ttf')).replace(/_400Regular\.ttf$/, '');
    const styles = { '400Regular': 'Regular', '700Bold': 'Bold', '400Regular_Italic': 'Italic', '700Bold_Italic': 'BoldItalic' };
    for (const [weight, style] of Object.entries(styles)) {
      const from = path.join(dir, weight, `${base}_${weight}.ttf`);
      if (fs.existsSync(from)) copy(from, path.join(noto, `${base}-${style}.ttf`));
    }
  }
  copy(nm('@expo-google-fonts', 'noto-sans', 'LICENSE_FONT'), path.join(noto, 'OFL.txt'));

  const pdfjs = path.join(renderer, 'vendor', 'pdfjs');
  copy(nm('pdfjs-dist', 'build', 'pdf.worker.min.mjs'), path.join(pdfjs, 'pdf.worker.mjs'));
  fixPdfjsWorker(path.join(pdfjs, 'pdf.worker.mjs'));
  for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
    copy(nm('pdfjs-dist', dir), path.join(pdfjs, dir));
  }
  copy(nm('pdfjs-dist', 'LICENSE'), path.join(pdfjs, 'LICENSE'));
  // the look of XFA forms (src/renderer/xfa.ts): only pdf.js's XFA rules,
  // as the rest of its viewer styles would clash with InkLeaf's own
  const viewerCss = fs.readFileSync(nm('pdfjs-dist', 'web', 'pdf_viewer.css'), 'utf8');
  const xfaStart = viewerCss.indexOf(':root {\n  --xfa-unfocused-field-background');
  const xfaEnd = viewerCss.indexOf('\n.canvasWrapper {', xfaStart);
  if (xfaStart < 0 || xfaEnd < 0) throw new Error('pdf.js has changed its XFA styles: update scripts/build.mjs');
  fs.writeFileSync(path.join(pdfjs, 'xfa.css'), viewerCss.slice(xfaStart, xfaEnd));

  // OCR runs fully offline: the engine, its worker and the language models
  // all ship with the app. Only the LSTM builds are needed (that's the
  // recognition mode we use), with and without SIMD for older CPUs.
  const ocr = path.join(renderer, 'vendor', 'tesseract');
  copy(nm('tesseract.js', 'dist', 'worker.min.js'), path.join(ocr, 'worker.min.js'));
  for (const core of ['tesseract-core-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm.js', 'tesseract-core-relaxedsimd-lstm.wasm.js']) {
    copy(nm('tesseract.js-core', core), path.join(ocr, 'core', core));
  }
  for (const lang of OCR_LANGUAGES) {
    // the "best_int" models where there is one; Tagalog only comes as the plain one
    const best = nm('@tesseract.js-data', lang, '4.0.0_best_int', `${lang}.traineddata.gz`);
    copy(fs.existsSync(best) ? best : nm('@tesseract.js-data', lang, '4.0.0', `${lang}.traineddata.gz`), path.join(ocr, 'lang', `${lang}.traineddata.gz`));
  }
  copy(nm('tesseract.js', 'LICENSE.md'), path.join(ocr, 'LICENSE.md'));

  // QuickJS, the sandbox XFA form scripts run in
  const quickjs = path.join(renderer, 'vendor', 'quickjs');
  copy(nm('@jitl', 'quickjs-wasmfile-release-asyncify', 'dist', 'emscripten-module.wasm'), path.join(quickjs, 'quickjs.wasm'));
  // its licence covers both QuickJS (Bellard and Gordon) and quickjs-emscripten
  copy(nm('@jitl', 'quickjs-wasmfile-release-asyncify', 'LICENSE'), path.join(quickjs, 'LICENSE'));

  // HarfBuzz's font subsetter, for writing fonts into PDFs
  copy(nm('harfbuzzjs', 'dist', 'harfbuzz-subset.wasm'), path.join(renderer, 'vendor', 'harfbuzz', 'harfbuzz-subset.wasm'));
  copy(nm('harfbuzzjs', 'LICENSE'), path.join(renderer, 'vendor', 'harfbuzz', 'LICENSE'));
}

const NOTO_PACKAGES = [
  'noto-sans', 'noto-sans-arabic', 'noto-sans-hebrew', 'noto-sans-devanagari', 'noto-sans-bengali',
  'noto-sans-gujarati', 'noto-sans-gurmukhi', 'noto-sans-tamil', 'noto-sans-telugu', 'noto-sans-kannada',
  'noto-sans-malayalam', 'noto-sans-oriya', 'noto-sans-sinhala', 'noto-sans-thai', 'noto-sans-lao',
  'noto-sans-khmer', 'noto-sans-myanmar', 'noto-sans-ethiopic', 'noto-sans-georgian', 'noto-sans-armenian',
];

/** Languages OCR can read without downloading anything. Each adds 1–3 MB to the app. */
// every language text recognition can read ships with the app, so OCR works
// with no internet at all (one package per language, listed in package.json)
const OCR_LANGUAGES = Object.keys(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).devDependencies)
  .filter((name) => name.startsWith('@tesseract.js-data/'))
  .map((name) => name.slice('@tesseract.js-data/'.length));

// --- TypeScript ------------------------------------------------------------

const common = {
  bundle: true,
  sourcemap: watch ? 'inline' : false,
  // INKLEAF_PROFILE=1 keeps names readable for CPU profiles
  minify: !watch && !process.env.INKLEAF_PROFILE,
  legalComments: 'linked',
  logLevel: 'info',
  target: 'es2023',
};

const targets = [
  {
    ...common,
    entryPoints: [r('src', 'main', 'main.ts')],
    outfile: path.join(out, 'main.js'),
    platform: 'node',
    format: 'cjs',
    // the updater ships as a normal dependency and is loaded from node_modules
    external: ['electron', 'electron-updater', '@vercel/blob', '@vercel/blob/client'],
    // the TWAIN scanner code is C#, compiled on the person's computer by PowerShell
    loader: { '.cs': 'text' },
  },
  {
    ...common,
    entryPoints: [r('src', 'main', 'preload.ts')],
    outfile: path.join(out, 'preload.js'),
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
  },
  {
    ...common,
    entryPoints: [r('src', 'renderer', 'app.ts')],
    outdir: path.join(out, 'renderer'),
    // the PDF writer and its fonts become separate files, loaded on first use
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
    platform: 'browser',
    format: 'esm',
  },
  {
    ...common,
    entryPoints: [r('src', 'renderer', 'core-worker.ts')],
    outfile: path.join(out, 'renderer', 'core-worker.js'),
    platform: 'browser',
    format: 'esm',
  },
  // XFA form scripts: the worker holding the sandbox, and the form engine
  // that runs inside it (src/renderer/xfa/scripting.ts)
  {
    ...common,
    entryPoints: [r('src', 'renderer', 'xfa', 'script-worker.ts')],
    outfile: path.join(out, 'renderer', 'script-worker.js'),
    platform: 'browser',
    format: 'esm',
  },
  {
    ...common,
    entryPoints: [r('src', 'renderer', 'xfa', 'engine', 'sandbox.ts')],
    outfile: path.join(out, 'renderer', 'xfa-engine.js'),
    platform: 'neutral',
    format: 'iife',
    target: 'es2020',
  },
];

fs.rmSync(out, { recursive: true, force: true });
writeIcons();
copyStatic();
writeLegal();

if (watch) {
  for (const options of targets) {
    const ctx = await context(options);
    await ctx.watch();
  }
  fs.watch(r('src', 'renderer'), (_, file) => {
    if (file === 'index.html' || file === 'styles.css') copyStatic();
  });
  console.log('watching for changes…');
} else {
  await Promise.all(targets.map((options) => build(options)));
}
