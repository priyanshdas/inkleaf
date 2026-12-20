// SPDX-License-Identifier: GPL-3.0-or-later
// Replacing or deleting a picture must not take the page's words with it.
//
// The white box a replaced picture carries, and the box Delete adds, are there
// to take the old picture out of the file. The save used to treat them as
// redaction boxes and take out everything inside them, so a line of text under
// the picture left the file: not hidden, gone. This drives the app on a page
// with words under a picture, saves, and reads the words back with pdftotext.
//
//   node scripts/build.mjs && xvfb-run -a node tests/picture-cover-keeps-content.mjs
//
// Screenshots land in INKLEAF_SHOTS when it is set, in a temporary folder
// otherwise. Nothing is ever written into /downloads.

import { _electron as electron } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shots = process.env.INKLEAF_SHOTS ?? fs.mkdtempSync(path.join(os.tmpdir(), 'inkleaf-cover-shots-'));
fs.mkdirSync(shots, { recursive: true });
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'inkleaf-cover-'));
let failures = 0;
const check = (label, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${!ok && extra ? `\n      ${extra}` : ''}`);
  if (!ok) failures++;
};

const WORDS = 'HIDDEN-WORDS-UNDER-PICTURE';

// --- the page: one line of words, one picture painted over it --------------------

const FIXTURE = `
import sys, os, pikepdf
from pikepdf import Pdf, Dictionary, Name
pdf = Pdf.new()
page = pdf.add_blank_page(page_size=(500, 600))
font = pdf.make_indirect(Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica, Encoding=Name.WinAnsiEncoding))
image = pdf.make_stream(bytes([255, 0, 0]) * (300 * 200), Width=300, Height=200,
    ColorSpace=Name.DeviceRGB, BitsPerComponent=8, Type=Name.XObject, Subtype=Name.Image)
page.obj['/Resources'] = pdf.make_indirect(Dictionary(XObject=Dictionary(Im0=image), Font=Dictionary(F1=font)))
# the words first, the picture over them: hidden on the page, present in the file
page.Contents = pdf.make_stream(
    b"BT /F1 24 Tf 1 0 0 1 30 500 Tm (HIDDEN-WORDS-UNDER-PICTURE) Tj ET\\n"
    b"q 300 0 0 200 50 450 cm /Im0 Do Q\\n")
pdf.save(os.path.join(sys.argv[1], 'under.pdf'))
`;

const fixtureDir = path.join(out, 'fixtures');
fs.mkdirSync(fixtureDir, { recursive: true });
fs.writeFileSync(path.join(out, 'fixture.py'), FIXTURE);
execFileSync('python3', [path.join(out, 'fixture.py'), fixtureDir]);
const source = path.join(fixtureDir, 'under.pdf');

/** The words pdftotext finds in a saved file. */
const words = (file) => execFileSync('pdftotext', [file, '-']).toString();

/** The pictures a saved file's page holds, by their own bytes. */
const pictures = (file) => execFileSync('python3', ['-c', `
import sys, hashlib, pikepdf
pdf = pikepdf.open(sys.argv[1])
print(' '.join(hashlib.md5(v.read_raw_bytes()).hexdigest() for page in pdf.pages
    for v in dict(page.get('/Resources', {}).get('/XObject', {})).values()
    if str(v.get('/Subtype', '')) == '/Image'))
`, file]).toString().trim();

async function launch(file) {
  const profile = fs.mkdtempSync(path.join(out, 'profile-'));
  const app = await electron.launch({
    args: ['--no-sandbox', root, file],
    cwd: root,
    env: { ...process.env, INKLEAF_USER_DATA: profile },
  });
  const win = await app.firstWindow();
  const errors = [];
  win.on('pageerror', (e) => errors.push(e.message));
  win.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await win.setViewportSize({ width: 1280, height: 860 });
  await win.waitForFunction(() => !!window.__inkleaf?.autosave);
  await win.evaluate(() => window.__inkleaf.autosave.setEnabled(false));
  await win.evaluate(() => { if (document.getElementById('app').classList.contains('ribbon')) void window.__inkleaf.run('toggle-ribbon'); });
  await win.waitForFunction(() => {
    const doc = window.__inkleaf?.getDoc();
    const viewer = window.__inkleaf?.viewer;
    const first = doc && viewer.views.get(doc.pages[0].id);
    return !!first?.renderedKey && first.renderedKey.startsWith(viewer.scale.toFixed(4));
  }, null, { timeout: 30000 });
  await win.waitForTimeout(600);
  return { app, win, errors };
}

const pos = (win, x, y) => win.evaluate(([x, y]) => {
  const { viewer, getDoc } = window.__inkleaf;
  const view = viewer.views.get(getDoc().pages[0].id);
  const [lx, ly] = viewer.toLocal(view, x, y);
  const r = view.el.getBoundingClientRect();
  return { x: r.left + lx, y: r.top + ly };
}, [x, y]);

async function save(win, file) {
  const got = await win.evaluate(async () => {
    const { exportPdf, getDoc } = window.__inkleaf;
    const { bytes, warnings } = await exportPdf(getDoc());
    return { data: Array.from(bytes), warnings };
  });
  fs.writeFileSync(file, Buffer.from(got.data));
  return got.warnings;
}

async function quit(app, win) {
  await win.evaluate(() => { for (const doc of window.__inkleaf.allDocs()) doc.markSaved(doc.name, doc.path); });
  await win.waitForTimeout(300);
  await app.close();
}

/** Picks the picture with the Edit object tool. */
async function pick(win) {
  await win.click('#rail [data-tool="object"]');
  await win.waitForTimeout(250);
  const p = await pos(win, 200, 550);
  await win.mouse.click(p.x, p.y);
  await win.waitForFunction(() => !!window.__inkleaf.editor.objectSelection, null, { timeout: 8000 });
  return win.evaluate(() => window.__inkleaf.editor.objectSelection);
}

console.log('The words under a picture, after the picture is replaced or deleted');
check('the fixture has the words under the picture', words(source).includes(WORDS), JSON.stringify(words(source).trim()));
const beforePictures = pictures(source);

// --- replace ---------------------------------------------------------------------
{
  const saved = path.join(out, 'replaced.pdf');
  const { app, win, errors } = await launch(source);
  const picked = await pick(win);
  check('replace: the picture is picked', picked?.kind === 'image', JSON.stringify(picked));
  const done = await win.evaluate(async () => {
    const { editor, getDoc } = window.__inkleaf;
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const asset = await getDoc().addAsset(png);
    return editor.replaceObjectImage(asset.id);
  });
  check('replace: the picture is replaced', done === true);
  await win.screenshot({ path: path.join(shots, 'replaced.png') });
  check('replace: saved', (await save(win, saved)).length === 0);
  check('replace: no errors', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
  const after = words(saved);
  check('replace: the words under the picture are still in the file', after.includes(WORDS), JSON.stringify(after.trim().slice(0, 80)));
  check('replace: the old picture is out of the file', !pictures(saved).split(' ').includes(beforePictures), `${beforePictures} -> ${pictures(saved)}`);
}

// --- delete ----------------------------------------------------------------------
{
  const saved = path.join(out, 'deleted.pdf');
  const { app, win, errors } = await launch(source);
  const picked = await pick(win);
  check('delete: the picture is picked', picked?.kind === 'image', JSON.stringify(picked));
  const done = await win.evaluate(() => window.__inkleaf.editor.deleteObject());
  check('delete: the picture is deleted', done === true);
  await win.screenshot({ path: path.join(shots, 'deleted.png') });
  check('delete: saved', (await save(win, saved)).length === 0);
  check('delete: no errors', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
  const after = words(saved);
  check('delete: the words under the picture are still in the file', after.includes(WORDS), JSON.stringify(after.trim().slice(0, 80)));
  check('delete: the picture is out of the file', !pictures(saved).split(' ').includes(beforePictures), `${beforePictures} -> ${pictures(saved)}`);
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll good.');
process.exit(failures ? 1 : 0);
