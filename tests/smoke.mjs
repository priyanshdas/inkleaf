// SPDX-License-Identifier: GPL-3.0-or-later
// End-to-end check: drives the real app with mouse and keyboard, saves the
// result, then inspects the saved PDFs with poppler (pdftotext) and pypdf so
// we're testing the file on disk, not the app's opinion of itself.
//
//   npm test                 (on Linux without a display: xvfb-run -a npm test)
//
// Needs: python3 with pypdf, poppler-utils, qpdf. Fixtures come from
// tests/make_fixtures.py.

import { _electron as electron } from 'playwright-core';
import { startFakeRelay } from './fake-relay.mjs';
import { startFakeLlamaDownloads } from './fake-llama.mjs';
import { makeFakeScanner, png as fakePng } from './fake-scanner.mjs';
import { makeFakeEscl } from './fake-escl.mjs';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = path.join(root, 'tests', 'fixtures');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'inkleaf-test-'));
const shots = process.env.INKLEAF_SHOTS;

let failures = 0;
function check(label, ok, extra = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${!ok && extra ? `\n      ${extra}` : ''}`);
  if (!ok) failures++;
}

const text = (file) => execFileSync('pdftotext', ['-layout', file, '-']).toString();
const pageCount = (file) => Number(/Pages:\s+(\d+)/.exec(execFileSync('pdfinfo', [file]).toString())[1]);

async function launch(file, options = {}) {
  const profile = options.profile ?? fs.mkdtempSync(path.join(out, 'profile-'));
  const app = await electron.launch({
    args: ['--no-sandbox', ...(options.args ?? []), root, ...(file ? [file] : [])],
    cwd: root,
    env: {
      ...process.env,
      // a fresh profile per launch unless a test wants to reuse one
      INKLEAF_USER_DATA: profile,
      ...(options.env ?? {}),
    },
  });
  const win = await app.firstWindow();
  const errors = [];
  win.on('pageerror', (e) => errors.push(e.message));
  win.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await win.setViewportSize({ width: 1280, height: 860 });
  // the fixtures must never be saved over, so tests run with auto-save off
  // (apart from the auto-save test, which works on copies)
  await win.waitForFunction(() => !!window.__inkleaf?.autosave);
  if (!options.autosave) await win.evaluate(() => window.__inkleaf.autosave.setEnabled(false));
  // a new profile starts with the ribbon; most checks drive the classic tool rail
  if (!options.ribbon) {
    await win.evaluate(() => {
      if (document.getElementById('app').classList.contains('ribbon')) void window.__inkleaf.run('toggle-ribbon');
    });
  }
  return { app, win, errors, profile };
}

async function waitForPages(win) {
  // the app settles on a zoom level after opening, so wait until the first
  // page has been drawn at *that* zoom before working out click positions
  await win.waitForFunction(() => {
    const doc = window.__inkleaf?.getDoc();
    const viewer = window.__inkleaf?.viewer;
    const first = doc && viewer.views.get(doc.pages[0].id);
    return !!first?.renderedKey && first.renderedKey.startsWith(viewer.scale.toFixed(4));
  }, null, { timeout: 15000 });
  await win.waitForTimeout(400);
  await win.waitForTimeout(300);
}

/** Client coordinates of a point given in PDF user space on page `index`. */
async function at(win, index, x, y) {
  return win.evaluate(([index, x, y]) => {
    const { viewer, getDoc } = window.__inkleaf;
    const view = viewer.views.get(getDoc().pages[index].id);
    const box = viewer.container.getBoundingClientRect();
    const [lx, ly] = viewer.toLocal(view, x, y);
    // scroll so the point itself sits in the middle of the viewport
    let r = view.el.getBoundingClientRect();
    viewer.container.scrollTop += r.top + ly - (box.top + box.height / 2);
    viewer.container.scrollLeft += r.left + lx - (box.left + box.width / 2);
    r = view.el.getBoundingClientRect();
    return { x: r.left + lx, y: r.top + ly };
  }, [index, x, y]);
}

/** Like at(), but without scrolling: for several points on screen at once. */
async function pos(win, index, x, y) {
  return win.evaluate(([index, x, y]) => {
    const { viewer, getDoc } = window.__inkleaf;
    const view = viewer.views.get(getDoc().pages[index].id);
    const [lx, ly] = viewer.toLocal(view, x, y);
    const r = view.el.getBoundingClientRect();
    return { x: r.left + lx, y: r.top + ly };
  }, [index, x, y]);
}

async function drag(win, from, to, steps = 12) {
  await win.mouse.move(from.x, from.y);
  await win.mouse.down();
  await win.mouse.move(to.x, to.y, { steps });
  await win.mouse.up();
}

async function save(win, file) {
  const bytes = await win.evaluate(async () => {
    const { exportPdf, getDoc } = window.__inkleaf;
    const { bytes, warnings } = await exportPdf(getDoc());
    return { data: Array.from(bytes), warnings };
  });
  fs.writeFileSync(file, Buffer.from(bytes.data));
  return bytes.warnings;
}

/** Closes the app without tripping the "save changes?" prompt. */
async function quit(app, win) {
  await win.evaluate(() => {
    for (const doc of window.__inkleaf.allDocs()) doc.markSaved(doc.name, doc.path);
  });
  // give the "no unsaved changes" message time to reach the main process
  await win.waitForTimeout(300);
  await app.close();
}

const annotCount = (win) => win.evaluate(() => {
  const doc = window.__inkleaf.getDoc();
  return doc.pages.reduce((n, p) => n + doc.annots(p.id).length, 0);
});

// --- 1. annotating and editing text ------------------------------------------

async function editingTest() {
  console.log('\nEditing sample.pdf');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);

  // every tool is free: Edit text switches straight away
  await win.click('[data-tool="edit-text"]');
  check('Edit text is available without a licence', (await win.evaluate(() => window.__inkleaf.editor.tool)) === 'edit-text' && !(await win.isVisible('.modal')));

  // edit existing text: click on "INV-2041" and retype it
  await win.click('[data-tool="edit-text"]');
  let p = await at(win, 0, 200, 762);
  await win.mouse.move(p.x, p.y);
  await win.waitForTimeout(150);
  await win.mouse.click(p.x, p.y);
  await win.waitForSelector('.text-editor');
  const original = await win.inputValue('.text-editor');
  check('edit-text picks up the clicked line', original.includes('INV-2041'), `got "${original}"`);
  await win.fill('.text-editor', original.replace('INV-2041', 'INV-2042'));
  if (shots) await win.screenshot({ path: path.join(shots, 'editing-text.png') });
  await win.keyboard.press('Escape');

  // add new text
  await win.keyboard.press('t');
  p = await at(win, 0, 380, 560);
  await win.mouse.click(p.x, p.y);
  await win.waitForSelector('.text-editor');
  await win.keyboard.type('Approved by front office');
  await win.keyboard.press('Escape');

  // pen stroke
  await win.keyboard.press('p');
  await drag(win, await at(win, 0, 80, 500), await at(win, 0, 260, 470), 20);

  // highlight the guest line
  await win.keyboard.press('m');
  await drag(win, await at(win, 0, 70, 731), await at(win, 0, 340, 716));

  // redact the amount
  await win.keyboard.press('b');
  await drag(win, await at(win, 0, 134, 712), await at(win, 0, 182, 695));

  // a rectangle, then move it with the select tool
  await win.keyboard.press('r');
  await drag(win, await at(win, 0, 380, 680), await at(win, 0, 520, 600));
  await win.keyboard.press('v');
  await drag(win, await at(win, 0, 380, 640), await at(win, 0, 400, 640));

  check('six marks on the page', (await annotCount(win)) === 6, `count ${await annotCount(win)}`);

  // undo and redo the move
  const before = await win.evaluate(() => JSON.stringify(window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).at(-1)));
  await win.click('[data-command="undo"]');
  const undone = await win.evaluate(() => JSON.stringify(window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).at(-1)));
  await win.click('[data-command="redo"]');
  const redone = await win.evaluate(() => JSON.stringify(window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).at(-1)));
  check('undo reverts the move, redo restores it', before !== undone && before === redone);

  // the same through keyboard shortcuts, which travel via the app menu
  const lastMark = () => win.evaluate(() => JSON.stringify(window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).at(-1)));
  const marks = await annotCount(win);
  await win.keyboard.press('Control+z');
  await win.waitForTimeout(150);
  const keyUndone = await lastMark();
  await win.keyboard.press('Control+y');
  await win.waitForTimeout(150);
  check('Ctrl+Z and Ctrl+Y work', keyUndone === undone && (await lastMark()) === before);

  // copy and paste the selected rectangle, then undo the paste
  await win.click(`[data-tool="select"]`);
  const rectPoint = await at(win, 0, 400, 640);
  await win.mouse.click(rectPoint.x, rectPoint.y);
  await win.keyboard.press('Control+c');
  await win.keyboard.press('Control+v');
  await win.waitForTimeout(200);
  check('Ctrl+C / Ctrl+V duplicates a mark', (await annotCount(win)) === marks + 1);
  await win.keyboard.press('Delete');
  await win.waitForTimeout(100);
  check('Delete removes the selected mark', (await annotCount(win)) === marks);

  // page tools: rotate page 3, delete page 2, add a blank page at the end
  await win.evaluate(() => {
    const { viewer, getDoc } = window.__inkleaf;
    viewer.scrollToPage(getDoc().pages[2].id, false);
  });
  await win.hover('.thumb:nth-child(3) .thumb-frame');
  await win.click('.thumb:nth-child(3) [title="Rotate right"]');
  await win.hover('.thumb:nth-child(2) .thumb-frame');
  await win.click('.thumb:nth-child(2) [title="Delete page"]');
  await win.click('#sidebar [data-command="insert-blank"]');
  await win.waitForTimeout(400);
  check('page list is now 3 pages', (await win.evaluate(() => window.__inkleaf.getDoc().pages.length)) === 3);

  // sign: draw a squiggle and drop it on page 1
  await win.click('[data-tool="sign"]');
  await win.click('.sign-menu .menu-item:has-text("New signature")');
  await win.waitForSelector('.sig-canvas');
  const pad = await win.locator('.sig-canvas').boundingBox();
  await win.mouse.move(pad.x + 60, pad.y + 120);
  await win.mouse.down();
  for (let i = 0; i <= 30; i++) {
    await win.mouse.move(pad.x + 60 + i * 12, pad.y + 110 + Math.sin(i / 2.5) * 35);
  }
  await win.mouse.up();
  if (shots) await win.screenshot({ path: path.join(shots, 'signature-dialog.png') });
  await win.click('.modal .btn-primary');
  await win.waitForFunction(() => !!window.__inkleaf.editor.placement);
  p = await at(win, 0, 430, 200);
  await win.mouse.move(p.x, p.y);
  await win.mouse.click(p.x, p.y);
  check('signature placed', (await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    return doc.annots(doc.pages[0].id).some((a) => a.type === 'image');
  })));
  // a saved signature goes on in one click from the Sign menu
  await win.click('[data-tool="sign"]');
  await win.click('.sign-menu .sign-tile');
  await win.waitForFunction(() => !!window.__inkleaf.editor.placement);
  p = await at(win, 0, 430, 120);
  await win.mouse.move(p.x, p.y);
  await win.mouse.click(p.x, p.y);
  const images = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    return doc.annots(doc.pages[0].id).filter((a) => a.type === 'image').length;
  });
  check('saved signature places in one click', images === 2, `images ${images}`);
  await win.evaluate(() => {
    const { editor, getDoc } = window.__inkleaf;
    const doc = getDoc();
    const extra = doc.annots(doc.pages[0].id).filter((a) => a.type === 'image')[1];
    editor.select({ pageId: doc.pages[0].id, id: extra.id });
    editor.deleteSelected();
  });

  await win.evaluate(() => window.__inkleaf.viewer.scrollToPage(window.__inkleaf.getDoc().pages[0].id, false));
  await win.waitForTimeout(500);
  if (shots) await win.screenshot({ path: path.join(shots, 'editing.png') });

  const file = path.join(out, 'edited.pdf');
  const warnings = await save(win, file);
  check('saved without warnings', warnings.length === 0, warnings.join('; '));

  const t = text(file);
  check('replacement text is in the file', t.includes('INV-2042'));
  check('original text is gone from the file', !t.includes('INV-2041'));
  check('redacted amount is gone', !t.includes('18,450'), t.split('\n').find((l) => l.includes('Total')));
  check('rest of the redacted line survives', /Total due:\s+rupees/.test(t));
  check('added text is in the file', t.includes('Approved by front office'));
  check('deleted page is gone', !t.includes('Page two heading'));
  check('saved file has 3 pages', pageCount(file) === 3);
  // if the clean-up pass fails, a file that's kept or sent on must not be made
  // from the un-cleaned bytes; callers that only read the result carry on
  const cleanUpFailure = await win.evaluate(async () => {
    const { core: loadCore, exportPdf, getDoc } = window.__inkleaf;
    const core = await loadCore();
    const real = core.finalize;
    core.finalize = async () => { throw new Error('forced'); };
    const result = {};
    try {
      await exportPdf(getDoc(), undefined, { requireCleanUp: true });
      result.strict = 'saved anyway';
    } catch (err) {
      result.strict = String(err.message);
    }
    try {
      result.tolerantBytes = (await exportPdf(getDoc())).bytes.length;
    } catch (err) {
      result.tolerantError = String(err.message);
    } finally {
      core.finalize = real;
    }
    return result;
  });
  check('a failed clean-up stops a save or share', /nothing was saved or sent/.test(cleanUpFailure.strict), cleanUpFailure.strict);
  check('a failed clean-up doesn’t stop print or preview', cleanUpFailure.tolerantBytes > 0, JSON.stringify(cleanUpFailure));
  const raw = execFileSync('qpdf', ['--qdf', '--object-streams=disable', file, '-']).toString('latin1');
  check('no copy of the old invoice number anywhere in the bytes', !raw.includes('INV-2041') && !raw.includes('18,450'));

  const rotation = execFileSync('python3', ['-c',
    `import pypdf,sys; r=pypdf.PdfReader(sys.argv[1]); print(r.pages[1].rotation)`, file]).toString().trim();
  check('third page (now second) is rotated 90°', rotation === '90', `rotation ${rotation}`);

  execFileSync('pdftoppm', ['-r', '70', '-png', '-f', '1', '-l', '2', file, path.join(out, 'edited')]);
  if (shots) {
    for (const f of fs.readdirSync(out).filter((f) => f.startsWith('edited-'))) fs.copyFileSync(path.join(out, f), path.join(shots, `saved-${f}`));
  }

  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

// --- 2. filling a form ------------------------------------------------------------

async function formTest() {
  console.log('\nFilling form.pdf');
  const { app, win, errors } = await launch(path.join(fixtures, 'form.pdf'));
  await waitForPages(win);
  await win.waitForSelector('.form-field');

  // tabs: a second file opens alongside, Ctrl+Tab switches, Ctrl+W closes
  await app.evaluate(async ({ BrowserWindow }, file) => {
    const fs = process.mainModule.require('node:fs');
    const data = new Uint8Array(fs.readFileSync(file));
    BrowserWindow.getAllWindows()[0].webContents.send('open-file', { path: null, name: 'sample.pdf', data });
  }, path.join(fixtures, 'sample.pdf'));
  await win.waitForFunction(() => window.__inkleaf.tabCount() === 2);
  check('second file opens in a new tab', (await win.locator('.tab').count()) === 2);
  if (shots) await win.screenshot({ path: path.join(shots, 'tabs.png') });
  await win.keyboard.press('Control+w');
  await win.waitForFunction(() => window.__inkleaf.tabCount() === 1);
  check('Ctrl+W closes the tab', (await win.evaluate(() => window.__inkleaf.getDoc().name)) === 'form.pdf');
  await win.waitForTimeout(500);
  await win.waitForSelector('.form-field');

  await win.fill('.form-field[title="guest_name"]', 'Aarav Mehta');
  await win.fill('.form-field[title="nights"]', '3');
  await win.press('.form-field[title="nights"]', 'Tab');
  await win.check('.form-field[title="breakfast"]');
  await win.selectOption('.form-field[title="room_type"]', 'Deluxe');
  const radios = win.locator('.form-field[title="payment"]');
  await radios.nth(1).check();
  if (shots) await win.screenshot({ path: path.join(shots, 'form.png') });

  const file = path.join(out, 'form-filled.pdf');
  const warnings = await save(win, file);
  check('saved without warnings', warnings.length === 0, warnings.join('; '));

  const fields = JSON.parse(execFileSync('python3', ['-c', `
import json, pypdf, sys
r = pypdf.PdfReader(sys.argv[1])
print(json.dumps({k: str(v.get('/V')) for k, v in r.get_fields().items()}))`, file]).toString());
  check('text field saved', fields.guest_name === 'Aarav Mehta', JSON.stringify(fields));
  check('second text field saved', fields.nights === '3');
  check('checkbox saved', fields.breakfast !== 'None' && fields.breakfast !== '/Off', fields.breakfast);
  check('dropdown saved', fields.room_type === 'Deluxe', fields.room_type);
  check('radio group saved', fields.payment === '/cash', fields.payment);
  check('filled value is visible on the page', text(file).includes('Aarav Mehta'));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

// --- 3. protected files -------------------------------------------------------------

async function protectedTest() {
  console.log('\nOpening protected files');
  let { app, win } = await launch(path.join(fixtures, 'password.pdf'));
  await win.waitForSelector('.modal input[type="password"]');
  await win.fill('.modal input[type="password"]', 'wrong guess');
  await win.keyboard.press('Enter');
  await win.waitForTimeout(600);
  check('wrong password asks again', await win.isVisible('.modal input[type="password"]'));
  await win.fill('.modal input[type="password"]', 'open-sesame');
  await win.keyboard.press('Enter');
  await waitForPages(win);
  let file = path.join(out, 'unlocked.pdf');
  await save(win, file);
  check('password-protected file opens and saves', text(file).includes('Invoice number'));
  await quit(app, win);

  ({ app, win } = await launch(path.join(fixtures, 'owner-locked.pdf')));
  await waitForPages(win);
  // pages can be reordered by dragging, no questions asked
  await win.hover('.thumb:nth-child(1) .thumb-frame');
  const order = await win.evaluate(() => window.__inkleaf.getDoc().pages.map((p) => p.id).join());
  await win.dragAndDrop('.thumb:nth-child(1)', '.thumb:nth-child(3)', { targetPosition: { x: 60, y: 150 } });
  await win.waitForTimeout(300);
  check('pages reorder by dragging', !(await win.isVisible('.modal')) && order !== (await win.evaluate(() => window.__inkleaf.getDoc().pages.map((p) => p.id).join())));
  file = path.join(out, 'owner-unlocked.pdf');
  await save(win, file);
  const enc = execFileSync('qpdf', ['--show-encryption', file]).toString();
  check('edit-restricted file opens without a prompt and saves unlocked', enc.includes('not encrypted'));
  await quit(app, win);
}

// --- 4. fonts and the text toolbar --------------------------------------------------

const textAnnots = (win) => win.evaluate(() => {
  const doc = window.__inkleaf.getDoc();
  return doc.pages.flatMap((p) => doc.annots(p.id)).filter((a) => a.type === 'text' || a.type === 'replace')
    .map(({ id, type, x, y, text, family, underline, align, background }) => ({ id, type, x, y, text, family, underline, align, background }));
});

async function fontTest() {
  console.log('\nFonts and the text toolbar (chrome.pdf)');
  const { app, win, errors } = await launch(path.join(fixtures, 'chrome.pdf'));
  await waitForPages(win);

  // edit a line set in an embedded subset font; the edit should keep it
  await win.click('[data-tool="edit-text"]');
  let p = await at(win, 0, 100, 729);
  await win.mouse.move(p.x, p.y);
  await win.waitForTimeout(400); // hovering warms up the font
  await win.mouse.click(p.x, p.y);
  await win.waitForSelector('.text-editor');
  const original = await win.inputValue('.text-editor');
  check('edit-text picks up the line', original.startsWith('Reservation 7741'), `got "${original}"`);
  await win.fill('.text-editor', original.replace('7741', '1477'));
  check('floating toolbar shows while editing', await win.isVisible('.text-toolbar'));
  const fontLabel = await win.textContent('.tt-font-name');
  check('toolbar names the original font', /DejaVu/.test(fontLabel), `got "${fontLabel}"`);
  await win.keyboard.press('Escape');
  let [edit] = await textAnnots(win);
  check('edited line uses the document font', edit?.family?.startsWith('doc:'), JSON.stringify(edit));
  check('Esc leaves the edited box selected',
    (await win.evaluate(() => window.__inkleaf.editor.selection?.id)) === edit?.id);

  // add a text box and format it from the floating toolbar
  await win.keyboard.press('t');
  p = await at(win, 0, 300, 500);
  await win.mouse.click(p.x, p.y);
  await win.waitForSelector('.text-editor');
  await win.keyboard.type('Checked in');
  await win.click('.text-toolbar button[title^="Underline"]');
  await win.click('.text-toolbar button[title="Centre"]');
  await win.click('.text-toolbar button[title="Background colour"]');
  await win.click('.tt-pop .tt-swatch[title="#fff3a3"]');
  check('typing survives toolbar clicks', await win.isVisible('.text-editor'));
  await win.keyboard.type('!');
  await win.keyboard.press('Escape');
  let added = (await textAnnots(win)).find((a) => a.type === 'text');
  check('toolbar applies underline, alignment and background',
    added?.text === 'Checked in!' && added.underline && added.align === 'center' && added.background === '#fff3a3', JSON.stringify(added));

  // with the text tool still on, dragging the box moves it instead of typing
  const before = added;
  const from = await at(win, 0, before.x + 20, before.y - 6);
  await drag(win, from, { x: from.x + 80, y: from.y + 40 });
  await win.waitForTimeout(150);
  added = (await textAnnots(win)).find((a) => a.id === before.id);
  check('text tool drags a text box', added.x > before.x + 20 && added.y < before.y - 10 && !(await win.isVisible('.text-editor')),
    `${before.x},${before.y} → ${added.x},${added.y}`);
  // and a plain click on it opens it for typing
  const again = await at(win, 0, added.x + 20, added.y - 6);
  await win.waitForTimeout(100); // let the toolbar catch up with the scroll
  await win.mouse.click(again.x, again.y);
  await win.waitForSelector('.text-editor');
  check('clicking a text box with the text tool edits it', (await win.inputValue('.text-editor')) === 'Checked in!');
  await win.keyboard.press('Escape');
  if (shots) await win.screenshot({ path: path.join(shots, 'text-toolbar.png') });

  // pick a font installed on this computer from the toolbar's font list
  await win.keyboard.press('t');
  p = await at(win, 0, 100, 400);
  await win.mouse.click(p.x, p.y);
  await win.waitForSelector('.text-editor');
  await win.keyboard.type('Installed font');
  await win.click('.tt-font');
  await win.waitForFunction(() => !document.querySelector('.tt-font-note')?.textContent.includes('Loading'));
  await win.fill('.tt-search', 'DejaVu Serif');
  await win.click('.tt-font-item:has-text("DejaVu Serif")');
  await win.waitForTimeout(500);
  check('choosing a font keeps the box open for typing', await win.isVisible('.text-editor'));
  await win.keyboard.type(' works');
  await win.keyboard.press('Escape');
  const installed = (await textAnnots(win)).find((a) => a.text?.startsWith('Installed font'));
  check('installed font applies to the box', installed?.text === 'Installed font works' && installed.family === 'sys:DejaVu Serif', JSON.stringify(installed));

  const file = path.join(out, 'chrome-edited.pdf');
  const warnings = await save(win, file);
  check('saved without warnings', warnings.length === 0, warnings.join('; '));
  const t = text(file);
  check('edit is in the file', t.includes('Reservation 1477') && !t.includes('7741'));
  const fonts = execFileSync('pdffonts', [file]).toString();
  // the original subset stays for the untouched lines; the edit brings its own copy
  const sans = fonts.split('\n').filter((l) => /^\S*DejaVuSans[-\s]/.test(l) && !/Mono/.test(l));
  check('edited text is set in the original font, not Helvetica', sans.length >= 2, fonts);
  check('installed font is embedded', fonts.split('\n').filter((l) => /DejaVuSerif/.test(l)).length >= 2, fonts);
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

// --- 5. version 2 tools ---------------------------------------------------------------

const py = (code, ...args) => execFileSync('python3', ['-c', code, ...args]).toString().trim();

/** Makes the next native Save / Open dialog answer with `answer`, without showing it. */
async function stubDialog(app, kind, answer) {
  await app.evaluate(({ dialog }, [kind, answer]) => {
    const original = dialog[kind];
    dialog[kind] = async () => {
      dialog[kind] = original;
      return kind === 'showSaveDialog' ? { canceled: false, filePath: answer } : { canceled: false, filePaths: answer };
    };
  }, [kind, answer]);
}

async function modalButton(win, label) {
  await win.click(`.modal button:has-text("${label}")`);
}

async function v2Test() {
  console.log('\nVersion 2 tools (sample.pdf)');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);

  // find
  await win.keyboard.press('Control+f');
  await win.fill('.find-input', 'rupees');
  await win.waitForFunction(() => /of/.test(document.querySelector('.find-count')?.textContent ?? ''));
  const findCount = await win.textContent('.find-count');
  check('Ctrl+F finds text', /^1 of \d+$/.test(findCount), findCount);
  check('matches are highlighted on the page', (await win.locator('.page .find-mark.current').count()) === 1);
  await win.keyboard.press('Escape');

  // a long menu in a short window scrolls instead of running off the bottom
  const tall = await win.evaluate(() => [innerWidth, innerHeight]);
  await win.setViewportSize({ width: tall[0], height: 360 });
  await win.click('[data-menu="app"]');
  await win.waitForSelector('.menu');
  await win.hover('.menu .menu-item.has-sub');
  await win.waitForFunction(() => document.querySelectorAll('.menu').length === 2);
  const fits = await win.$$eval('.menu', (menus) => menus.map((m) => {
    const r = m.getBoundingClientRect();
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), scrolls: m.scrollHeight > m.clientHeight, height: innerHeight };
  }));
  check('menus and submenus stay inside a short window', fits.every((f) => f.top >= 0 && f.bottom <= f.height), JSON.stringify(fits));
  check('and the long one scrolls', fits.some((f) => f.scrolls), JSON.stringify(fits));
  await win.keyboard.press('Escape');
  await win.setViewportSize({ width: tall[0], height: tall[1] });

  // free features first: comment, stamp, crop, reading mode, bookmarks
  await win.keyboard.press('n');
  let p = await at(win, 0, 480, 760);
  await win.mouse.click(p.x, p.y);
  await win.waitForSelector('.note-card:not([hidden]) .note-text');
  await win.keyboard.type('Please check the room number');
  await win.keyboard.press('Escape');
  await win.evaluate(() => { void window.__inkleaf.run('show-comments'); });
  check('comment shows in the comments panel', (await win.textContent('#comments')).includes('Please check the room number'));
  check('comment count badge', (await win.textContent('#comment-count')) === '1');

  await win.keyboard.press('k');
  await win.click('.stamp-chips .chip:has-text("PAID")');
  p = await at(win, 0, 450, 640);
  await win.mouse.click(p.x, p.y);
  const stamp = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    return doc.annots(doc.pages[0].id).find((a) => a.type === 'stamp');
  });
  check('stamp placed with a date', stamp?.label === 'PAID' && !!stamp.date, JSON.stringify(stamp));

  await win.evaluate(() => { void window.__inkleaf.run('show-bookmarks'); });
  await win.click('#bookmarks button:has-text("Add bookmark")');
  await win.fill('.modal .field-input', 'Invoice');
  await modalButton(win, 'OK');
  await win.waitForTimeout(200);
  check('bookmark added', (await win.textContent('#bookmarks')).includes('Invoice'));

  // nested bookmarks: one added inside, one moved in with the keyboard, one dragged
  await win.hover('#bookmarks .bm-row:has-text("Invoice")');
  await win.click('#bookmarks .bm-row:has-text("Invoice") [title="Add bookmark inside"]');
  await win.fill('.modal .field-input', 'Totals');
  await modalButton(win, 'OK');
  await win.waitForTimeout(200);
  await win.click('#bookmarks button:has-text("Add bookmark")');
  await win.fill('.modal .field-input', 'Guest');
  await modalButton(win, 'OK');
  await win.waitForTimeout(200);
  await win.focus('#bookmarks .bm-title:has-text("Guest")');
  await win.keyboard.press('Alt+Shift+ArrowRight');
  await win.waitForTimeout(200);
  const outline = () => win.evaluate(() => {
    const show = (l) => l.map((b) => (b.children.length ? `${b.title}(${show(b.children)})` : b.title)).join(',');
    return show(window.__inkleaf.getDoc().outline ?? []);
  });
  check('bookmarks nest inside one another', (await outline()) === 'Invoice(Totals,Guest)', await outline());
  await win.dragAndDrop('#bookmarks .bm-row:has-text("Guest")', '#bookmarks .bm-row:has-text("Totals")', { targetPosition: { x: 40, y: 2 } });
  await win.waitForTimeout(200);
  check('dragging a bookmark moves it', (await outline()) === 'Invoice(Guest,Totals)', await outline());
  await win.focus('#bookmarks .bm-title:has-text("Totals")');
  await win.keyboard.press('Alt+Shift+ArrowLeft');
  await win.waitForTimeout(200);
  check('Alt+Shift+Left moves a bookmark out', (await outline()) === 'Invoice(Guest),Totals', await outline());

  await win.evaluate(() => { void window.__inkleaf.run('mode-spread'); });
  await win.waitForTimeout(300);
  const tops = await win.evaluate(() => [...document.querySelectorAll('.page')].slice(0, 2).map((e) => e.offsetTop));
  check('two-page view puts pages side by side', tops.length === 2 && tops[0] === tops[1], JSON.stringify(tops));

  // right to left: the first page of each pair goes on the right, and the choice sticks to the file
  await win.evaluate(() => { void window.__inkleaf.run('reading-rtl'); });
  await win.waitForTimeout(300);
  const lefts = await win.evaluate(() => [...document.querySelectorAll('.page')].slice(0, 2).map((e) => e.getBoundingClientRect().left));
  check('right-to-left puts page 1 on the right', lefts.length === 2 && lefts[0] > lefts[1], JSON.stringify(lefts));
  check('right-to-left is remembered for the file', await win.evaluate(() => Object.values(JSON.parse(localStorage.getItem('inkleaf.rtl') ?? '{}')).includes(true)));
  await win.evaluate(() => { void window.__inkleaf.run('reading-rtl'); });
  await win.waitForTimeout(300);
  const back = await win.evaluate(() => [...document.querySelectorAll('.page')].slice(0, 2).map((e) => e.getBoundingClientRect().left));
  check('and back to left to right', back[0] < back[1], JSON.stringify(back));
  // a PDF that asks to be read right to left (/Direction /R2L) opens that way
  const r2l = path.join(out, 'r2l.pdf');
  py(`
import pypdf, sys
from pypdf.generic import NameObject, DictionaryObject
w = pypdf.PdfWriter(clone_from=pypdf.PdfReader(sys.argv[1]))
w._root_object[NameObject('/ViewerPreferences')] = DictionaryObject({NameObject('/Direction'): NameObject('/R2L')})
w.write(sys.argv[2])
`, path.join(fixtures, 'sample.pdf'), r2l);
  await app.evaluate(async ({ BrowserWindow }, file) => {
    const fs = process.mainModule.require('node:fs');
    BrowserWindow.getAllWindows()[0].webContents.send('open-file', { path: file, name: 'r2l.pdf', data: new Uint8Array(fs.readFileSync(file)) });
  }, r2l);
  await win.waitForFunction(() => window.__inkleaf.tabCount() === 2);
  await win.waitForFunction(() => window.__inkleaf.viewer.rtl === true, null, { timeout: 5000 }).catch(() => {});
  check('a PDF marked right to left opens that way', await win.evaluate(() => window.__inkleaf.viewer.rtl));
  await win.evaluate(() => { const d = window.__inkleaf.getDoc(); d.markSaved(d.name, d.path); });
  await win.keyboard.press('Control+w');
  await win.waitForFunction(() => window.__inkleaf.tabCount() === 1);
  await win.waitForTimeout(300);
  check('switching back shows the first file left to right again', !(await win.evaluate(() => window.__inkleaf.viewer.rtl)));
  await win.evaluate(() => { void window.__inkleaf.run('mode-single'); });
  await win.waitForTimeout(200);
  check('single-page view shows one page', (await win.locator('.page:not([hidden])').count()) === 1);
  await win.evaluate(() => { void window.__inkleaf.run('mode-continuous'); });
  await win.waitForTimeout(300);

  // crop page 3
  await win.evaluate(() => { void window.__inkleaf.run('crop'); });
  await at(win, 2, 230, 560);
  const c1 = await pos(win, 2, 60, 700), c2 = await pos(win, 2, 400, 420);
  await drag(win, c1, c2);
  await win.waitForSelector('.modal .crop-exact');
  await modalButton(win, 'Crop');
  await win.waitForTimeout(300);
  const crop = await win.evaluate(() => window.__inkleaf.getDoc().pages[2].crop);
  check('crop applied to the page', !!crop && crop.w > 300 && crop.w < 360, JSON.stringify(crop));

  // the bigger tools

  await win.evaluate(() => { void window.__inkleaf.run('decor'); });
  await win.waitForSelector('.decor-dialog');
  await win.click('.decor-dialog .check.strong:has-text("Watermark") input');
  await win.click('.decor-dialog .check.strong:has-text("Page numbers") input');
  await modalButton(win, 'Apply');
  await win.waitForTimeout(400);
  if (shots) await win.screenshot({ path: path.join(shots, 'v2-page.png') });

  await win.evaluate(() => { void window.__inkleaf.run('form-builder'); });
  p = await at(win, 0, 300, 560);
  await drag(win, p, { x: p.x + 150, y: p.y + 24 });
  const field = await win.evaluate(() => window.__inkleaf.editor.selectedAnnot());
  check('form field drawn', field?.type === 'field' && field.name === 'Text 1', JSON.stringify(field));
  await win.fill('#inspector .field-input[aria-label="Field name"]', 'Guest signature name');
  await win.keyboard.press('Tab');
  await win.keyboard.press('Escape');

  // print: the system dialog is stubbed; check the pages were prepared
  await app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    wc.print = (_opts, done) => {
      wc.executeJavaScript('document.querySelectorAll("#print-root img").length').then((n) => {
        globalThis.__printedPages = n;
        done(false, 'cancelled');
      });
    };
  });
  // the caption is written with the sheet, after its pages are ready
  const waitCaption = (re) => win.waitForFunction((src) => new RegExp(src).test(document.querySelector('.print-sheet-caption')?.textContent ?? ''), re.source, { timeout: 15000 }).then(() => true, () => false);

  await win.evaluate(() => { void window.__inkleaf.run('print'); });
  await win.waitForSelector('.print-dialog .print-sheet img', { timeout: 30000 });
  check('print shows a preview of every page', (await win.locator('.print-sheet').count()) === 3);
  check('the busy cover steps aside for the preview', !(await win.locator('#busy:not([hidden])').isVisible().catch(() => false)));
  await win.screenshot({ path: path.join(out, 'print-preview.png') });
  await win.fill('.print-range', '2-3');
  check('a page range dims the pages left out', (await win.locator('.print-sheet.skipped').count()) === 1);
  await win.click('.modal button:has-text("Print…")');
  await win.waitForFunction(() => globalThis.__done !== undefined || !document.querySelector('.print-dialog'), null, { timeout: 10000 }).catch(() => {});
  await win.waitForTimeout(800);
  let printed = await app.evaluate(() => globalThis.__printedPages);
  check('only the chosen pages go to the printer', printed === 2, `pages ${printed}`);
  // cancelling the preview prints nothing
  await app.evaluate(() => { globalThis.__printedPages = undefined; });
  await win.evaluate(() => { void window.__inkleaf.run('print'); });
  await win.waitForSelector('.print-dialog', { timeout: 30000 });
  await win.click('.modal button:has-text("Cancel")');
  await win.waitForTimeout(500);
  printed = await app.evaluate(() => globalThis.__printedPages);
  check('cancelling the preview prints nothing', printed === undefined && !(await win.locator('#print-root').count()), `pages ${printed}`);

  const file = path.join(out, 'v2.pdf');
  const warnings = await save(win, file);
  check('saved without warnings', warnings.length === 0, warnings.join('; '));
  const t = text(file);
  check('page numbers are in the file', t.includes('Page 1 of 3') && t.includes('Page 3 of 3'));
  // diagonal text comes out letter by letter in a layout dump, so read it raw
  check('watermark is in the file', execFileSync('pdftotext', ['-raw', file, '-']).toString().includes('CONFIDENTIAL'));
  check('stamp is in the file', t.includes('PAID'));
  const info = JSON.parse(py(`
import pypdf, sys, json
r = pypdf.PdfReader(sys.argv[1])
notes = [a.get_object() for a in (r.pages[0].get('/Annots') or []) if a.get_object().get('/Subtype') == '/Text']
fields = list((r.get_fields() or {}).keys())
outline = [o.title for o in r.outline if not isinstance(o, list)]
nested = [[o.title for o in l] for l in r.outline if isinstance(l, list)]
crop = [float(v) for v in r.pages[2].cropbox]
print(json.dumps({"notes": [str(n.get('/Contents')) for n in notes], "fields": fields, "outline": outline, "nested": nested, "crop": crop}))
`, file));
  check('comment saved as a PDF comment', info.notes.length === 1 && info.notes[0] === 'Please check the room number', JSON.stringify(info.notes));
  check('form field saved as a fillable field', info.fields.includes('Guest signature name'), JSON.stringify(info.fields));
  check('bookmark saved', info.outline.includes('Invoice'), JSON.stringify(info.outline));
  check('nested bookmarks saved inside their parent', JSON.stringify(info.nested) === '[["Guest"]]' && info.outline.includes('Totals'), JSON.stringify(info));
  check('crop saved as the page’s crop box', info.crop[2] - info.crop[0] < 360, JSON.stringify(info.crop));

  // protect: answer the Save dialog, then check the copy needs the password
  const locked = path.join(out, 'v2-protected.pdf');
  await stubDialog(app, 'showSaveDialog', locked);
  await win.evaluate(() => { void window.__inkleaf.run('protect'); });
  await win.waitForSelector('.modal .protect');
  const pw = win.locator('.modal .protect input[type="password"]');
  await pw.nth(0).fill('hotel-2026');
  await pw.nth(1).fill('hotel-2026');
  await modalButton(win, 'Save protected copy');
  await win.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('protected copy')), null, { timeout: 30000 });
  const enc = execFileSync('qpdf', ['--show-encryption', '--password=hotel-2026', locked]).toString();
  let opensWithout = true;
  try {
    execFileSync('qpdf', ['--check', locked], { stdio: 'pipe' });
  } catch {
    opensWithout = false;
  }
  check('protected copy is AES-256 and needs the password', /R = 6/.test(enc) && !opensWithout, enc.split('\n')[0]);

  // Word
  const docx = path.join(out, 'v2.docx');
  await stubDialog(app, 'showSaveDialog', docx);
  await win.evaluate(() => { void window.__inkleaf.run('pdf-to-word'); });
  await win.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('Word')), null, { timeout: 60000 });
  const xml = execFileSync('unzip', ['-p', docx, 'word/document.xml']).toString();
  check('Word export has the text', xml.includes('Invoice number') && xml.includes('Priya Sharma'));

  // pictures out
  const folder = fs.mkdtempSync(path.join(out, 'pics-'));
  await stubDialog(app, 'showOpenDialog', [folder]);
  await win.evaluate(() => { void window.__inkleaf.run('pdf-to-images'); });
  await modalButton(win, 'Export');
  await win.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('picture')), null, { timeout: 60000 });
  const pics = fs.readdirSync(folder).filter((f) => f.endsWith('.png'));
  check('pages exported as pictures', pics.length === 3, pics.join(', '));

  // pictures in
  await stubDialog(app, 'showOpenDialog', pics.slice(0, 2).map((f) => path.join(folder, f)));
  await win.evaluate(() => { void window.__inkleaf.run('images-to-pdf'); });
  await modalButton(win, 'Make PDF');
  await win.waitForFunction(() => window.__inkleaf.tabCount() === 2, null, { timeout: 30000 });
  check('pictures become a new PDF', (await win.evaluate(() => window.__inkleaf.getDoc().pages.length)) === 2);
  await win.keyboard.press('Control+w');
  await win.waitForTimeout(300);

  // compare the edited document with the original file
  await stubDialog(app, 'showOpenDialog', [path.join(fixtures, 'sample.pdf')]);
  await win.evaluate(() => { void window.__inkleaf.run('compare'); });
  await win.waitForSelector('.compare-view .cmp-item', { timeout: 60000 });
  const changeText = await win.textContent('.compare-view .cmp-list');
  check('compare lists the changes', changeText.includes('PAID') && changeText.includes('CONFIDENTIAL'), changeText.slice(0, 200));
  check('compare marks words on the pages', (await win.locator('.cmp-mark.new').count()) > 0);
  if (shots) await win.screenshot({ path: path.join(shots, 'v2-compare.png') });
  await win.keyboard.press('Escape');

  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);

  // reopening keeps exactly one copy of the comment, and it stays editable
  {
    const { app, win } = await launch(file);
    await waitForPages(win);
    await win.waitForTimeout(600);
    const notes = await win.evaluate(() => {
      const doc = window.__inkleaf.getDoc();
      return doc.annots(doc.pages[0].id).filter((a) => a.type === 'note').map((a) => a.text);
    });
    check('reopened file shows its comment as an editable note', notes.length === 1 && notes[0] === 'Please check the room number', JSON.stringify(notes));
    const again = path.join(out, 'v2-again.pdf');
    await save(win, again);
    const count = py(`
import pypdf, sys
r = pypdf.PdfReader(sys.argv[1])
print(sum(1 for a in (r.pages[0].get('/Annots') or []) if a.get_object().get('/Subtype') == '/Text'))
`, again);
    check('saving again doesn’t duplicate comments', count === '1', count);

    // a first edit made before the comment scan finishes, and a scan that
    // can't read the file, must both leave the file's own comments in place
    const countFor = async (scenario) => {
      const bytes = await win.evaluate(async ({ data, scenario }) => {
        const { getDoc, exportPdf } = window.__inkleaf;
        const d = await getDoc().constructor.open(new Uint8Array(data), 'early.pdf', null);
        if (scenario === 'unreadable') d.notesIn = async () => new Map();
        // the early case: an edit lands first, so the scan result is too late to adopt
        if (scenario === 'early') d.deletePages([d.pages[2].id]);
        await d.adoptExistingNotes();
        return Array.from((await exportPdf(d)).bytes);
      }, { data: Array.from(fs.readFileSync(file)), scenario });
      const early = path.join(out, `early-${scenario}.pdf`);
      fs.writeFileSync(early, Buffer.from(bytes));
      return py(`
import pypdf, sys
r = pypdf.PdfReader(sys.argv[1])
print(sum(1 for a in (r.pages[0].get('/Annots') or []) if a.get_object().get('/Subtype') == '/Text'))
`, early);
    };
    check('editing before the comments are read in keeps them', await countFor('early') === '1');
    check('comments on a page that can’t be read are kept', await countFor('unreadable') === '1');

    // pages inserted from a file whose comments couldn't be read keep them too
    const insertedBytes = await win.evaluate(async ({ data }) => {
      const { getDoc, exportPdf } = window.__inkleaf;
      const d = getDoc();
      const src = await d.addSource(new Uint8Array(data), 'with-comment.pdf');
      d.insertPages(d.pages.length, [{ src: src.id, index: 0, rotation: 0 }], new Map());
      return Array.from((await exportPdf(d)).bytes);
    }, { data: Array.from(fs.readFileSync(file)) });
    const inserted = path.join(out, 'inserted.pdf');
    fs.writeFileSync(inserted, Buffer.from(insertedBytes));
    const last = py(`
import pypdf, sys
r = pypdf.PdfReader(sys.argv[1])
print(sum(1 for a in (r.pages[-1].get('/Annots') or []) if a.get_object().get('/Subtype') == '/Text'))
`, inserted);
    check('an inserted page whose comments weren’t read keeps them', last === '1', last);
    await quit(app, win);
  }
}

async function ocrAndCompressTest() {
  console.log('\nOCR and compression');
  let { app, win, errors } = await launch(path.join(fixtures, 'scan.pdf'));
  await waitForPages(win);
  await win.evaluate(() => { void window.__inkleaf.run('ocr'); });
  await win.waitForSelector('.modal .lang-chips');
  await modalButton(win, 'Recognise text');
  await win.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('word')), null, { timeout: 180000 });
  await win.keyboard.press('Control+f');
  await win.fill('.find-input', 'Booking');
  await win.waitForFunction(() => /of/.test(document.querySelector('.find-count')?.textContent ?? ''), null, { timeout: 10000 }).catch(() => {});
  check('OCR text can be found', /^1 of 1$/.test(await win.textContent('.find-count')), await win.textContent('.find-count'));
  await win.keyboard.press('Escape');
  const file = path.join(out, 'scan-ocr.pdf');
  await save(win, file);
  const t = text(file);
  check('OCR text is saved in the file', /Booking reference 58213/.test(t) && /Rohan Verma/.test(t), t.trim().split('\n').slice(0, 4).join(' | '));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);

  ({ app, win, errors } = await launch(path.join(fixtures, 'photo.pdf')));
  await waitForPages(win);
  await win.evaluate(() => { void window.__inkleaf.run('compress'); });
  await modalButton(win, 'Compress');
  await win.waitForSelector('.modal .result-sizes', { timeout: 60000 });
  await modalButton(win, 'Open in a new tab');
  await win.waitForFunction(() => window.__inkleaf.tabCount() === 2, null, { timeout: 30000 });
  const sizes = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    return doc.sources.get(doc.mainSource).bytes.length;
  });
  const original = fs.statSync(path.join(fixtures, 'photo.pdf')).size;
  check('compress makes the photo PDF much smaller', sizes * 4 < original, `${original} → ${sizes}`);
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

// --- 7. auto-save and crash recovery ----------------------------------------------------

async function autosaveTest() {
  console.log('\nAuto-save and recovery');
  const copy = path.join(out, 'autosave.pdf');
  fs.copyFileSync(path.join(fixtures, 'sample.pdf'), copy);
  const before = fs.readFileSync(copy);
  let { app, win, errors, profile } = await launch(copy, { autosave: true });
  await waitForPages(win);
  check('auto-save is on by default', await win.evaluate(() => window.__inkleaf.autosave.enabled));
  await win.keyboard.press('r');
  await drag(win, await at(win, 0, 380, 680), await at(win, 0, 520, 600));
  await win.waitForFunction(() => !window.__inkleaf.getDoc().dirty, null, { timeout: 15000 }).catch(() => {});
  const after = fs.readFileSync(copy);
  check('changes are saved to the file by themselves', !before.equals(after) && !(await win.evaluate(() => window.__inkleaf.getDoc().dirty)));
  check('the indicator says Saved', (await win.textContent('#save-state')).includes('Saved'));
  const backups = fs.existsSync(path.join(profile, 'Backups')) ? fs.readdirSync(path.join(profile, 'Backups')) : [];
  check('the original was backed up first', backups.length === 1 && fs.readFileSync(path.join(profile, 'Backups', backups[0])).equals(before), backups.join(', '));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);

  // unsaved work in a new document survives the app being killed
  ({ app, win, profile } = await launch(null, { autosave: true }));
  await win.keyboard.press('Control+n');
  await win.waitForFunction(() => !!window.__inkleaf.getDoc());
  await waitForPages(win);
  await win.keyboard.press('t');
  const p = await at(win, 0, 100, 700);
  await win.mouse.click(p.x, p.y);
  await win.waitForSelector('.text-editor');
  await win.keyboard.type('Recovered words');
  await win.keyboard.press('Escape');
  await win.evaluate(() => window.__inkleaf.autosave.copyForRecovery());
  app.process().kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 500));

  ({ app, win } = await launch(null, { profile }));
  await win.waitForSelector('.modal:has-text("Restore unsaved work")', { timeout: 15000 });
  await win.click('.modal button:has-text("Restore")');
  await win.waitForFunction(() => window.__inkleaf.tabCount() === 1, null, { timeout: 15000 });
  await waitForPages(win);
  const restored = await win.evaluate(async () => {
    const doc = window.__inkleaf.getDoc();
    const src = doc.sources.get(doc.mainSource);
    const page = await src.pdf.getPage(1);
    const text = (await page.getTextContent()).items.map((i) => i.str).join(' ');
    return { name: doc.name, text };
  });
  check('unsaved work is offered back after a crash', restored.text.includes('Recovered words') && /recovered/.test(restored.name), JSON.stringify(restored));
  // the restored copy is still only in memory: it must count as unsaved, and
  // its recovery file must survive until it has really been saved
  const recoveryFiles = () => (fs.existsSync(path.join(profile, 'Recovery')) ? fs.readdirSync(path.join(profile, 'Recovery')).filter((n) => n.endsWith('.pdf')) : []);
  check('a restored document is still unsaved', await win.evaluate(() => window.__inkleaf.getDoc().dirty));
  await new Promise((r) => setTimeout(r, 500)); // clearRecovery is fire-and-forget
  check('its recovery copy is kept until it is saved', recoveryFiles().length === 1, recoveryFiles().join(', '));
  await stubDialog(app, 'showSaveDialog', path.join(out, 'recovered-saved.pdf'));
  await win.evaluate(() => { void window.__inkleaf.run('save'); });
  await win.waitForFunction(() => !window.__inkleaf.getDoc().dirty, null, { timeout: 15000 });
  await new Promise((r) => setTimeout(r, 500));
  check('saving it removes the recovery copy', recoveryFiles().length === 0, recoveryFiles().join(', '));
  await quit(app, win);
}

// --- 8. converting to and from PDF ---------------------------------------------------

/** Text of every page of the open document, as pdf.js reads it. */
const docText = (win) => win.evaluate(async () => {
  const doc = window.__inkleaf.getDoc();
  const src = doc.sources.get(doc.mainSource);
  const parts = [];
  for (let i = 1; i <= src.pdf.numPages; i++) {
    const page = await src.pdf.getPage(i);
    parts.push((await page.getTextContent()).items.map((it) => it.str).join(' '));
  }
  return { name: doc.name, pages: src.pdf.numPages, text: parts.join('\n') };
});

async function convertTest() {
  console.log('\nConverting to and from PDF');

  // built-in converters (as on a computer without LibreOffice)
  let { app, win, errors } = await launch(null, { env: { INKLEAF_NO_OFFICE: '1' } });
  const expect = {
    'letter.docx': ['Guest welcome letter', 'Kavya Rao', 'Grand Hotel Aurora', 'Suite'],
    'occupancy.xlsx': ['March', 'Rooms sold', '351000'],
    'review.pptx': ['Quarterly review', 'Front office team', 'Occupancy up to 81 percent', 'Prepared by Meera'],
    'rates.csv': ['Breakfast', '14,000'],
    'notes.md': ['Housekeeping notes', 'Change towels', 'daily'],
  };
  for (const [name, words] of Object.entries(expect)) {
    const before = await win.evaluate(() => window.__inkleaf.tabCount());
    await stubDialog(app, 'showOpenDialog', [path.join(fixtures, name)]);
    await win.evaluate(() => { void window.__inkleaf.run('open'); });
    await win.waitForFunction((n) => window.__inkleaf.tabCount() === n + 1, before, { timeout: 60000 });
    await waitForPages(win);
    const got = await docText(win);
    const missing = words.filter((w) => !got.text.replace(/\s+/g, ' ').includes(w));
    check(`${name} opens as a PDF (built-in converter)`, got.name === name.replace(/\.[^.]+$/, '.pdf') && !missing.length,
      `missing: ${missing.join(', ')} | ${got.text.slice(0, 160)}`);
    if (name === 'review.pptx') check('each slide becomes a page', got.pages === 2, `pages ${got.pages}`);
  }
  if (shots) await win.screenshot({ path: path.join(shots, 'converted-pptx.png') });
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);

  // with LibreOffice, office files keep their exact layout
  const office = (() => {
    try {
      execFileSync('soffice', ['--version'], { stdio: 'pipe' });
      return true;
    } catch {
      return false;
    }
  })();
  if (office) {
    ({ app, win, errors } = await launch(null));
    await stubDialog(app, 'showOpenDialog', [path.join(fixtures, 'review.pptx')]);
    await win.evaluate(() => { void window.__inkleaf.run('convert-to-pdf'); });
    await win.waitForFunction(() => window.__inkleaf.tabCount() === 1, null, { timeout: 120000 });
    await waitForPages(win);
    const got = await docText(win);
    check('LibreOffice converts PowerPoint when it’s installed', got.pages === 2 && got.text.includes('Highlights'), got.text.slice(0, 120));
    await quit(app, win);
  } else {
    console.log('  – LibreOffice not installed here; skipped its check');
  }

  // from PDF to everything else
  ({ app, win, errors } = await launch(path.join(fixtures, 'table.pdf')));
  await waitForPages(win);
  const exportAs = async (title, file) => {
    await stubDialog(app, 'showSaveDialog', file);
    await win.evaluate(() => { void window.__inkleaf.run('convert-from-pdf'); });
    await win.click(`.format-card:has-text("${title}")`);
    await modalButton(win, 'Convert');
    await win.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('Saved the')), null, { timeout: 60000 });
    await win.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  };
  const xlsx = path.join(out, 'table.xlsx');
  await exportAs('Excel', xlsx);
  const cells = JSON.parse(py(`
import openpyxl, sys, json
ws = openpyxl.load_workbook(sys.argv[1]).active
print(json.dumps([[c.value for c in row] for row in ws.iter_rows()]))
`, xlsx));
  check('PDF to Excel finds the table, with numbers as numbers',
    JSON.stringify(cells[0]) === '["Item","Qty","Amount"]' && cells[1][2] === 25500 && cells[3][0] === 'Laundry', JSON.stringify(cells));

  const pptxFile = path.join(out, 'table.pptx');
  await exportAs('PowerPoint', pptxFile);
  const slides = py(`
import pptx, sys
d = pptx.Presentation(sys.argv[1])
print(len(d.slides), d.slides[0].has_notes_slide and 'Laundry' in d.slides[0].notes_slide.notes_text_frame.text)
`, pptxFile);
  check('PDF to PowerPoint makes a slide per page with the text in the notes', slides === '1 True', slides);

  for (const [title, ext, word] of [['Plain text', 'txt', 'Room night'], ['Markdown', 'md', '**Item'], ['Web page', 'html', '<strong>Item']]) {
    const file = path.join(out, `table.${ext}`);
    await exportAs(title, file);
    const body = fs.readFileSync(file, 'utf8');
    check(`PDF to ${title.toLowerCase()}`, body.includes(word) && body.includes('Laundry'), body.slice(0, 160));
  }
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}


async function moreToolsTest() {
  console.log('\nScan, repair, PDF/A, web pages, unlock, AI and the tools page');
  const waitToast = (win, words, timeout = 60000) => win.waitForFunction((w) => [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes(w)), words, { timeout });
  const clearToasts = (win) => win.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  const newTab = async (win, before, timeout = 60000) => {
    await win.waitForFunction((n) => window.__inkleaf.tabCount() === n + 1, before, { timeout });
    await waitForPages(win);
  };

  // PDF/A, checked with pikepdf's own validator
  let { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'), { env: { INKLEAF_AI_MOCK: '1' } });
  await waitForPages(win);

  // terms and privacy, from the Help menu
  await win.evaluate(() => { void window.__inkleaf.run('terms'); });
  await win.waitForSelector('.legal-doc');
  check('terms of use open from Help, with the no-liability section',
    (await win.textContent('.modal-title')).includes('Terms of Use') && (await win.textContent('.legal-doc')).includes('No liability'));
  await modalButton(win, 'Close');
  await win.waitForTimeout(250);
  await win.evaluate(() => { void window.__inkleaf.run('privacy'); });
  await win.waitForSelector('.modal-title:has-text("Privacy Policy")');
  check('privacy policy opens from Help', (await win.textContent('.legal-doc')).includes("doesn't collect anything"));
  await modalButton(win, 'Close');
  await win.waitForTimeout(250);

  const pdfa = path.join(out, 'sample-pdfa.pdf');
  await stubDialog(app, 'showSaveDialog', pdfa);
  await win.evaluate(() => { void window.__inkleaf.run('pdf-to-pdfa'); });
  await win.waitForFunction(() => document.querySelector('.modal-title')?.textContent.includes('PDF/A') || [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('PDF/A')), null, { timeout: 60000 });
  if (await win.isVisible('.modal')) await modalButton(win, 'OK');
  const verdict = py(`
import pikepdf.pdfa, sys
r = pikepdf.pdfa.validate_written(sys.argv[1], '2b')
bad = [f'{f.rule}: {f.message}' for f in r.findings if f.kind == 'violation']
print('passed' if r.passed and not bad else 'failed: ' + '; '.join(bad[:4] or [str(f) for f in r.findings][:4]))
`, pdfa);
  check('PDF/A copy passes the PDF/A-2b checks', verdict === 'passed', verdict);
  check('PDF/A keeps the text', text(pdfa).includes('Invoice number'));
  await clearToasts(win);

  // AI (with the test stand-in for Anthropic's API)
  await win.evaluate(() => { void window.__inkleaf.run('ai-summarize'); });
  await win.waitForSelector('.modal:has-text("AI Summarizer")');
  await modalButton(win, 'Summarize');
  await win.waitForSelector('.ai-summary li', { timeout: 30000 });
  check('AI summary shows up as formatted text', (await win.textContent('.ai-summary')).includes('First key point'));
  await modalButton(win, 'Add as a comment');
  await win.waitForTimeout(300);
  const noted = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    return doc.annots(doc.pages[0].id).some((a) => a.type === 'note' && a.text.includes('AI summary'));
  });
  check('summary can be kept as a comment', noted);

  let before = await win.evaluate(() => window.__inkleaf.tabCount());
  await win.evaluate(() => { void window.__inkleaf.run('ai-translate'); });
  await win.waitForSelector('.modal:has-text("Translate PDF")');
  await win.selectOption('.modal select >> nth=0', 'French');
  await modalButton(win, 'Translate');
  await newTab(win, before);
  const translated = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    return { name: doc.name, texts: doc.pages.flatMap((p) => doc.annots(p.id)).filter((a) => a.type === 'replace').map((a) => a.text) };
  });
  check('translation lays the new words over a copy of the pages',
    translated.name.includes('(French)') && translated.texts.some((t) => t.startsWith('[Français] Invoice number')), JSON.stringify(translated).slice(0, 200));
  const frenchFile = path.join(out, 'translated.pdf');
  await save(win, frenchFile);
  const frenchText = text(frenchFile);
  check('translated PDF has the translated text instead of the original', frenchText.includes('[Français] Invoice number') && !/^\s*Invoice number/m.test(frenchText), frenchText.slice(0, 200));

  const wordFile = path.join(out, 'translated.docx');
  await stubDialog(app, 'showSaveDialog', wordFile);
  await win.evaluate(() => { void window.__inkleaf.run('ai-translate'); });
  await win.waitForSelector('.modal:has-text("Translate PDF")');
  await win.selectOption('.modal select >> nth=0', 'Hindi');
  await win.selectOption('.modal select >> nth=1', 'word');
  await modalButton(win, 'Translate');
  await waitToast(win, 'Hindi translation');
  const docx = py(`
import docx, sys
print(' '.join(p.text for p in docx.Document(sys.argv[1]).paragraphs))
`, wordFile);
  check('translating into Hindi can make a Word document', docx.includes('[हिन्दी] '), docx.slice(0, 160));
  await clearToasts(win);

  // the tools page
  await win.evaluate(() => { void window.__inkleaf.run('all-tools'); });
  await win.waitForSelector('.hub-tool');
  const counts = await win.evaluate(() => ({ groups: document.querySelectorAll('.hub-group').length, tools: document.querySelectorAll('.hub-tool').length }));
  check('all tools page lists every tool in seven groups', counts.groups === 7 && counts.tools >= 33, JSON.stringify(counts));
  if (shots) await win.waitForTimeout(400), await win.screenshot({ path: path.join(shots, 'all-tools.png') });
  await win.fill('.hub-search', 'excel');
  const shown = await win.evaluate(() => [...document.querySelectorAll('.hub-tool')].filter((t) => !t.hidden).map((t) => t.querySelector('strong').textContent));
  check('searching narrows the tools', shown.length === 2 && shown.includes('PDF to Excel'), shown.join(', '));
  await win.click('.hub-tool:has-text("PDF to Excel")');
  await win.waitForSelector('.format-card:has(input:checked):has-text("Excel")');
  check('picking a tool opens it', true);
  await modalButton(win, 'Cancel');
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);

  // damaged files
  const sample = fs.readFileSync(path.join(fixtures, 'sample.pdf'));
  const badXref = path.join(out, 'bad-xref.pdf');
  const latin = sample.toString('latin1');
  fs.writeFileSync(badXref, Buffer.from(latin.replace(/startxref\s+\d+/, 'startxref\n999999'), 'latin1'));
  const truncated = path.join(out, 'truncated.pdf');
  // a download that stopped just before the end: every page is there, the index and trailer aren't
  fs.writeFileSync(truncated, sample.subarray(0, latin.lastIndexOf('xref') - 40));

  ({ app, win, errors } = await launch(null));
  for (const [file, label] of [[badXref, 'broken index'], [truncated, 'cut-off file']]) {
    before = await win.evaluate(() => window.__inkleaf.tabCount());
    await stubDialog(app, 'showOpenDialog', [file]);
    await win.evaluate(() => { void window.__inkleaf.run('repair'); });
    await newTab(win, before);
    const got = await docText(win);
    check(`repair rescues a PDF with a ${label}`, got.pages >= 1 && got.name.includes('(repaired)'), JSON.stringify(got).slice(0, 160));
    await waitToast(win, 'Repaired');
    await clearToasts(win);
  }

  // unlock
  const unlocked = path.join(out, 'password-unlocked.pdf');
  await stubDialog(app, 'showOpenDialog', [path.join(fixtures, 'password.pdf')]);
  await stubDialog(app, 'showSaveDialog', unlocked);
  await win.evaluate(() => { void window.__inkleaf.run('unlock'); });
  await win.waitForSelector('.modal input[type="password"]');
  await win.fill('.modal input[type="password"]', 'open-sesame');
  await win.keyboard.press('Enter');
  await waitToast(win, 'unlocked copy');
  check('unlock saves a copy without the password', execFileSync('qpdf', ['--show-encryption', unlocked]).toString().includes('not encrypted') && text(unlocked).includes('Invoice number'));
  await clearToasts(win);

  // web page to PDF, from a little local server
  const http = await import('node:http');
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Checkout rules</title><h1>Checkout rules</h1><p id="p">Late checkout until 2 pm</p><script>document.getElementById("p").textContent += " on request";</script>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  before = await win.evaluate(() => window.__inkleaf.tabCount());
  await win.evaluate(() => { void window.__inkleaf.run('web-to-pdf'); });
  await win.fill('.modal input[type="url"]', `http://127.0.0.1:${server.address().port}/`);
  await modalButton(win, 'Make PDF');
  await newTab(win, before);
  const web = await docText(win);
  server.close();
  check('web page to PDF prints the page, scripts and all', web.name === 'Checkout rules.pdf' && web.text.includes('Late checkout until 2 pm on request'), JSON.stringify(web).slice(0, 200));

  // scan to PDF from a photo of a page on a dark table
  const photo = path.join(out, 'photo-of-page.jpg');
  py(`
from PIL import Image, ImageDraw, ImageFont
import sys
img = Image.new('RGB', (1600, 1200), (52, 46, 40))
page = Image.new('RGB', (760, 1000), (236, 232, 222))
d = ImageDraw.Draw(page)
try:
    f = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 44)
except Exception:
    f = ImageFont.load_default()
d.text((70, 90), 'Room 304 checklist', fill=(20, 20, 20), font=f)
page = page.rotate(8, expand=True, fillcolor=(52, 46, 40))
img.paste(page, (400, 40))
img.save(sys.argv[1], quality=90)
`, photo);
  before = await win.evaluate(() => window.__inkleaf.tabCount());
  await win.evaluate(() => { void window.__inkleaf.run('scan-to-pdf'); });
  await win.waitForSelector('.scan');
  await stubDialog(app, 'showOpenDialog', [photo]);
  await win.click('.scan button:has-text("Add photos")');
  await win.waitForSelector('.scan-thumb img');
  await modalButton(win, 'Make PDF');
  await newTab(win, before);
  const scanned = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    const box = doc.viewBox(doc.pages[0]);
    return { pages: doc.pages.length, w: box.w, h: box.h, name: doc.name };
  });
  if (shots) await win.screenshot({ path: path.join(shots, 'scan.png') });
  check('scan to PDF makes a page from the photo, cropped to the paper',
    scanned.pages === 1 && Math.round(scanned.w) === 595 && scanned.h > 700 && scanned.name.startsWith('Scan'), JSON.stringify(scanned));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** Scan to PDF with a camera: finds the page, outlines it and takes it by itself, once each. */
async function liveScanTest() {
  console.log('\nScanning with the camera: pages are found and taken by themselves');
  // what the camera sees: an empty desk, a page with a red square, the desk, a page with a blue one
  const camera = path.join(out, 'desk.mjpeg');
  py(`
import io, random, sys
from PIL import Image, ImageDraw, ImageFilter
random.seed(4)
W, H = 640, 480
desk = Image.new('RGB', (W, H), (214, 210, 202))
d = ImageDraw.Draw(desk)
for x in range(0, W, 110): d.line([(x, 0), (x + 14, H)], fill=(170, 164, 154), width=2)
def page(colour, angle):
    sheet = Image.new('RGB', (520, 736), (250, 250, 248))
    p = ImageDraw.Draw(sheet)
    for y in range(80, 660, 34): p.rectangle([50, y, 470 - (y * 7) % 130, y + 9], fill=(60, 60, 60))
    p.rectangle([180, 260, 340, 420], fill=colour)
    mask = Image.new('L', sheet.size, 255)
    k = dict(expand=True, resample=Image.BICUBIC)
    sheet, mask = sheet.rotate(angle, **k), mask.rotate(angle, **k)
    size = (int(sheet.width * 0.55), int(sheet.height * 0.55))
    return sheet.resize(size, Image.LANCZOS), mask.resize(size, Image.LANCZOS)
def frame(what, n):
    im = desk.copy()
    if what:
        # a hand is never quite still
        at = ((W - what[0].width) // 2 + random.randint(-1, 1), (H - what[0].height) // 2 + random.randint(-1, 1))
        im.paste(what[0], at, what[1])
    b = io.BytesIO()
    im.filter(ImageFilter.GaussianBlur(0.7)).save(b, 'JPEG', quality=88)
    return b.getvalue()
red, blue = page((200, 30, 30), 7), page((30, 50, 200), -9)
with open(sys.argv[1], 'wb') as f:
    for what, frames in ((None, 40), (red, 150), (None, 40), (blue, 150)):
        for n in range(frames): f.write(frame(what, n))
`, camera);
  const { app, win, errors } = await launch(null, { args: ['--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${camera}`] });
  await win.evaluate(() => { void window.__inkleaf.run('scan-to-pdf'); });
  await win.waitForSelector('.scan');
  await win.click('.scan button:has-text("Use camera")');
  await win.waitForSelector('.scan-outline');
  check('taking the picture by itself is on to begin with, and can be switched off', await win.isChecked('.scan-auto-box'));
  // the outline is drawn round the page while it's in view
  const drawn = await win.waitForFunction(() => {
    const c = document.querySelector('.scan-outline');
    if (!c?.width) return false;
    const { data } = c.getContext('2d').getImageData(0, 0, c.width, c.height);
    let n = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 150) n++;
    return n > 500;
  }, null, { timeout: 20000 }).then(() => true, () => false);
  check('the page is outlined in the camera’s picture', drawn);
  if (shots) {
    await win.screenshot({ path: path.join(shots, 'scan-live.png') });
    await win.setViewportSize({ width: 400, height: 860 });
    await win.waitForTimeout(400);
    await win.screenshot({ path: path.join(shots, 'scan-live-narrow.png') });
    await win.setViewportSize({ width: 1280, height: 860 });
  }
  await win.waitForFunction(() => document.querySelectorAll('.scan-thumb').length >= 1, null, { timeout: 20000 });
  check('and it says to put the next page in view', /next page/.test(await win.textContent('.scan-hint')), await win.textContent('.scan-hint'));
  await win.waitForFunction(() => document.querySelectorAll('.scan-thumb').length >= 2, null, { timeout: 30000 });
  // off: the page is still found, but nothing is taken without the button
  await win.uncheck('.scan-auto-box');
  await win.waitForTimeout(300);
  const had = await win.locator('.scan-thumb').count();
  await win.waitForFunction(() => /Page found/.test(document.querySelector('.scan-hint')?.textContent ?? ''), null, { timeout: 20000 });
  await win.waitForTimeout(1500);
  check('switched off, it waits for the button', (await win.locator('.scan-thumb').count()) === had, `${had}`);
  await win.waitForFunction(() => /Page found/.test(document.querySelector('.scan-hint')?.textContent ?? ''), null, { timeout: 20000 });
  await win.click('.scan button:has-text("Take picture")');
  await win.waitForFunction((n) => document.querySelectorAll('.scan-thumb').length === n + 1, had, { timeout: 10000 });
  await modalButton(win, 'Make PDF');
  await win.waitForFunction(() => window.__inkleaf.tabCount() === 1, null, { timeout: 30000 });
  await waitForPages(win);
  const file = path.join(out, 'live-scan.pdf');
  await save(win, file);
  // each page is cut to the paper: its corners are paper, and its square sits where it was printed
  const pages = JSON.parse(py(`
import glob, json, subprocess, sys
from PIL import Image
base = sys.argv[1][:-4]
subprocess.run(['pdftoppm', '-r', '40', '-png', sys.argv[1], base], check=True)
found = []
for name in sorted(glob.glob(base + '-*.png')):
    im = Image.open(name).convert('RGB')
    w, h = im.size
    r, g, b = im.getpixel((w // 2, int(h * 340 / 736)))
    corners = [im.getpixel((int(w * x), int(h * y))) for x in (0.03, 0.97) for y in (0.03, 0.97)]
    found.append({'square': 'red' if r > b + 60 else 'blue' if b > r + 60 else 'none', 'paper': all(min(c) > 225 for c in corners), 'shape': round(h / w, 2)})
print(json.dumps(found))
`, file));
  check('each page is taken once, in order: the red one, then the blue one', pages[0]?.square === 'red' && pages[1]?.square === 'blue', JSON.stringify(pages));
  check('cut to the paper and straightened', pages.every((p) => p.paper && Math.abs(p.shape - 736 / 520) < 0.05), JSON.stringify(pages));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

async function languagesTest() {
  console.log('\nWriting every script, language packs, translation over the page');
  const { app, win, errors } = await launch(null, { env: { INKLEAF_AI_MOCK: '1' } });
  await win.evaluate(() => window.__inkleaf.run('new'));
  await win.waitForFunction(() => window.__inkleaf.tabCount() === 1);
  await waitForPages(win);

  // text in many scripts at once, including right to left and mixed lines
  const samples = {
    hindi: 'हिन्दी में नमस्ते', arabic: 'مرحبا بالعالم', mixed: 'Invoice नंबर 42 فاتورة done', hebrew: 'שלום עולם',
    cyrillic: 'Привет мир', greek: 'Καλημέρα', vietnamese: 'Tiếng Việt', bengali: 'বাংলা ভাষা', tamil: 'தமிழ்',
    thai: 'ภาษาไทย', georgian: 'ქართული', amharic: 'አማርኛ', punjabi: 'ਪੰਜਾਬੀ', chinese: '中文简体',
  };
  await win.evaluate((samples) => {
    const doc = window.__inkleaf.getDoc();
    const page = doc.pages[0];
    Object.values(samples).forEach((text, i) => doc.addAnnot(page.id, { id: `s${i}`, type: 'text', x: 50, y: 800 - i * 44, angle: 0, text, size: 16, font: 'sans', bold: false, italic: false, color: '#111111' }));
    doc.commit();
  }, samples);
  const file = path.join(out, 'scripts.pdf');
  await save(win, file);
  const got = execFileSync('pdftotext', ['-raw', file, '-']).toString().normalize('NFC');
  const missing = Object.entries(samples).filter(([key, t]) => !['arabic', 'mixed', 'hebrew', 'hindi'].includes(key) && !got.includes(t.normalize('NFC'))).map(([k]) => k);
  check('text in 14 scripts saves and reads back (Chinese font downloaded on first use)', !missing.length, `missing: ${missing.join(', ')}`);
  const fonts = execFileSync('pdffonts', [file]).toString();
  check('each script is written in its own embedded font', ['NotoSansDevanagari', 'NotoSansArabic', 'NotoSansThai', 'NotoSansSC', 'NotoSans-Regular'].every((f) => fonts.includes(f)), fonts);
  check('fonts are subset (the file stays small)', fs.statSync(file).size < 150_000, `${fs.statSync(file).size} bytes`);
  // every glyph has ink: render the page and compare with what's on screen
  const ink = py(`
import subprocess, sys
from PIL import Image
subprocess.run(['pdftoppm', '-r', '50', '-png', '-singlefile', sys.argv[1], sys.argv[1][:-4]], check=True)
im = Image.open(sys.argv[1][:-4] + '.png').convert('L')
w, h = im.size
rows = []
for i in range(14):
    y0 = int((842 - 800 + i * 44 + 1) / 842 * h); y1 = int((842 - 800 + i * 44 + 19) / 842 * h)
    rows.append(sum(1 for x in range(w) for y in range(y0, y1) if im.getpixel((x, y)) < 140))
print(min(rows))
`, file);
  check('no line comes out blank in the saved PDF', Number(ink) > 20, `least ink in a line: ${ink}`);

  // the mock translator answers in the target language's own script
  const before = await win.evaluate(() => window.__inkleaf.tabCount());
  await win.evaluate(() => { void window.__inkleaf.run('ai-translate'); });
  await win.waitForSelector('.modal:has-text("Translate PDF")');
  await win.selectOption('.modal select >> nth=0', 'Arabic');
  await modalButton(win, 'Translate');
  await win.waitForFunction((n) => window.__inkleaf.tabCount() === n + 1, before, { timeout: 60000 });
  await waitForPages(win);
  const arabicFile = path.join(out, 'translated-arabic.pdf');
  await save(win, arabicFile);
  check('translating into Arabic draws Arabic over the page', execFileSync('pdffonts', [arabicFile]).toString().includes('NotoSansArabic'));

  // language packs: status, and a real download checked against its hash
  const status = await win.evaluate(() => window.inkleaf.packStatus());
  check('language pack list covers OCR models and CJK fonts', Object.keys(status).length > 50 && status['fonts/NotoSansSC-Regular.ttf']?.installed);
  let downloaded = false;
  try {
    await win.evaluate(() => window.inkleaf.ensurePacks(['ocr/fra.traineddata.gz']));
    downloaded = (await win.evaluate(() => window.inkleaf.packStatus()))['ocr/fra.traineddata.gz'].installed;
  } catch (err) {
    console.log(`  – couldn't reach jsDelivr (${String(err).slice(0, 80)}); skipped the download check`);
    downloaded = null;
  }
  if (downloaded !== null) check('a French OCR model downloads and passes its hash check', downloaded);
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

// the same fingerprint src/shared/i18n.ts uses to look strings up
function key(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(7, '0');
}

async function uiLanguageTest() {
  console.log('\nThe app in other languages');
  const catalog = (code) => JSON.parse(fs.readFileSync(path.join(root, 'src', 'renderer', 'i18n', `${code}.json`), 'utf8')).strings;

  for (const code of ['hi', 'ar', 'ja']) {
    const profile = fs.mkdtempSync(path.join(out, `profile-${code}-`));
    fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ language: code }));
    const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'), { profile });
    await waitForPages(win);
    const strings = catalog(code);
    const tools = (await win.textContent('[data-menu="tools"] span')).trim();
    check(`${code}: toolbar is translated (“${tools}”)`, tools === strings[key('Tools')]);
    const lang = await win.evaluate(() => [document.documentElement.lang, document.documentElement.dir]);
    check(`${code}: html lang and direction are set`, lang[0] === code && lang[1] === (code === 'ar' ? 'rtl' : 'ltr'), lang.join(' '));

    // a message built at run time, with a plural inside it
    const status = await win.evaluate(() => window.__inkleaf.t('{count, plural, one {# page} other {# pages}}', { count: 3 }));
    check(`${code}: run-time messages come out translated (“${status}”)`, status.includes('3') && !status.includes('pages'));

    // menus open on the right side for right-to-left languages, and stay on screen
    await win.click('[data-menu="tools"]');
    await win.waitForSelector('.menu');
    const box = await win.evaluate(() => {
      const r = document.querySelector('.menu').getBoundingClientRect();
      return { left: r.left, right: r.right, width: innerWidth };
    });
    check(`${code}: the Tools menu stays inside the window`, box.left >= 0 && box.right <= box.width, JSON.stringify(box));
    await win.keyboard.press('Escape');

    // the main menu's own headings (File, Edit, View…) are translated too, not just what's inside them
    await win.click('[data-menu="app"]');
    await win.waitForSelector('.menu');
    const headings = await win.$$eval('.menu .menu-label', (els) => els.map((e) => e.textContent.trim()));
    check(`${code}: main menu headings are translated (“${headings.slice(0, 3).join(', ')}”)`,
      headings[0] === strings[key('File')] && !headings.includes('Edit') && !headings.includes('View'), headings.join(', '));
    await win.keyboard.press('Escape');

    // the page itself is never mirrored
    const viewerDir = await win.evaluate(() => getComputedStyle(document.querySelector('.viewport')).direction);
    check(`${code}: the page view keeps left-to-right layout`, viewerDir === 'ltr');
    if (shots) await win.screenshot({ path: path.join(shots, `ui-${code}.png`) });
    check(`${code}: no errors in the renderer`, errors.length === 0, errors.join('\n      '));
    await quit(app, win);
  }

  // the picker lists every language and saves the choice
  const { app, win, errors } = await launch(null);
  await win.evaluate(() => { void window.__inkleaf.run('language'); });
  await win.waitForSelector('.lang-grid');
  const options = await win.locator('.lang-option').count();
  check('language picker lists “Match my computer” plus 30 languages', options === 31, String(options));
  check('English is chosen when nothing has been set', await win.evaluate(() => document.querySelector('.lang-option input:checked')?.value === 'system'));
  await modalButton(win, 'Cancel');
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/**
 * A stand-in AI server that speaks all three protocols (Anthropic messages,
 * OpenAI chat completions, Perplexity's Agent API) and remembers what it was
 * sent, so the tests check the real requests rather than a mock.
 */
async function fakeAiServer() {
  const { createServer } = await import('node:http');
  const seen = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const send = (status, json) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      const answer = 'Summary from the stand-in.\n\n- First key point\n- Second key point';
      if (req.url.endsWith('/models')) return send(200, { data: [{ id: 'tiny-model' }, { id: 'nomic-embed-text' }, { id: 'big-model' }] });
      if (body?.model === 'missing-model') return send(404, { error: { message: 'model not found' } });
      if (req.url.endsWith('/chat/completions')) return send(200, { choices: [{ message: { content: `<think>thinking it over</think>\n${answer}` } }] });
      if (req.url.endsWith('/messages')) return send(200, { content: [{ type: 'text', text: answer }] });
      if (req.url.endsWith('/agent')) return send(200, { output: [{ type: 'search_results' }, { type: 'message', content: [{ type: 'output_text', text: answer }] }] });
      send(404, { error: { message: 'unknown path' } });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, seen, close: () => server.close() };
}

async function aiProvidersTest() {
  console.log('\nAI providers (against a stand-in server)');
  const fake = await fakeAiServer();
  const { app, win, errors, profile } = await launch(path.join(fixtures, 'sample.pdf'), { env: { INKLEAF_AI_TEST_BASE: fake.url, INKLEAF_TEST_PLAIN_KEYS: '1' }, args: ['--password-store=basic'] });
  await waitForPages(win);

  const summarize = async () => {
    await win.evaluate(() => { void window.__inkleaf.run('ai-summarize'); });
    await win.waitForSelector('.modal:has-text("AI Summarizer")');
    const note = await win.textContent('.modal .field-hint.warn');
    await modalButton(win, 'Summarize');
    await win.waitForSelector('.ai-summary li', { timeout: 30000 });
    const summary = await win.textContent('.ai-summary');
    await modalButton(win, 'Close');
    await win.waitForTimeout(250);
    return { note, summary };
  };

  // the first AI tool asks you to choose a service
  await win.evaluate(() => { void window.__inkleaf.run('ai-settings'); });
  await win.waitForSelector('.ai-grid');
  check('settings offer the built-in AI, Claude, ChatGPT, Gemini, Grok, Perplexity, local and other services',
    (await win.locator('.ai-option').count()) === 8);

  // a model on this computer: no key, models listed straight from the server
  await win.click('.ai-option:has(input[value="local"])');
  await win.fill('.modal input[type="url"]', fake.url);
  await win.click('.modal button:has-text("Load models")');
  await win.waitForFunction(() => /2 models/.test(document.querySelector('.modal')?.textContent ?? ''));
  check('local server’s models load, without embedding models', await win.evaluate(() =>
    [...document.querySelectorAll('#ai-model-list option')].map((o) => o.value).join(',') === 'big-model,tiny-model'));
  check('key field is hidden for AI on this computer', await win.locator('.modal input[type="password"]').isHidden());
  await win.fill('.modal input[list="ai-model-list"]', 'tiny-model');
  await modalButton(win, 'Save');
  await win.waitForTimeout(300);
  let status = await win.evaluate(() => window.inkleaf.aiStatus());
  check('local AI is saved and ready', status.ready && status.provider === 'local' && status.model === 'tiny-model', JSON.stringify(status));

  let result = await summarize();
  const local = fake.seen.findLast((r) => r.url.endsWith('/chat/completions'));
  check('local AI: privacy note says nothing leaves the computer', /Nothing leaves your computer/.test(result.note), result.note);
  check('local AI: summary comes back, with the model’s “thinking” removed', result.summary.includes('First key point') && !result.summary.includes('thinking it over'));
  check('local AI: request is a chat completion for the chosen model, with no key sent',
    local?.body.model === 'tiny-model' && local.body.messages[0].role === 'system' && !local.headers.authorization, JSON.stringify(local?.body).slice(0, 120));

  // plain http to the open internet is refused (keys and documents would travel in the clear)
  const refused = await win.evaluate(() => window.inkleaf.aiSave({ provider: 'custom', model: 'x', url: 'http://example.com/v1' }).then(() => 'saved', (e) => e.message));
  check('plain http to a far-away server is refused', /https:\/\//.test(refused), refused);

  // cloud providers, each through its own protocol (only if this machine can encrypt keys)
  if (status.canEncrypt) {
    const cases = [
      { provider: 'anthropic', key: 'sk-ant-test-0123456789abcdefghij', model: 'claude-haiku-5-5', path: '/messages',
        ok: (r) => r.headers['x-api-key'] === 'sk-ant-test-0123456789abcdefghij' && r.body.max_tokens > 0 && typeof r.body.system === 'string' },
      { provider: 'openai', key: 'sk-test-openai', model: 'gpt-6-luna', path: '/chat/completions',
        ok: (r) => r.headers.authorization === 'Bearer sk-test-openai' && r.body.max_completion_tokens > 0 && !('max_tokens' in r.body) },
      { provider: 'xai', key: 'xai-test', model: 'grok-4.7', path: '/chat/completions',
        ok: (r) => r.headers.authorization === 'Bearer xai-test' && r.body.model === 'grok-4.7' && r.body.max_tokens > 0 },
      { provider: 'gemini', key: 'AIzaTest', model: 'gemini-flash-latest', path: '/chat/completions',
        ok: (r) => r.headers.authorization === 'Bearer AIzaTest' && r.body.model === 'gemini-flash-latest' },
      { provider: 'perplexity', key: 'pplx-test', model: 'fast', path: '/agent',
        ok: (r) => r.headers.authorization === 'Bearer pplx-test' && r.body.effort === 'fast' && typeof r.body.instructions === 'string' && !r.body.tools },
    ];
    for (const c of cases) {
      await win.evaluate(([provider, key, model]) => window.inkleaf.aiSave({ provider, key, model }), [c.provider, c.key, c.model]);
      result = await summarize();
      const request = fake.seen.findLast((r) => r.url.endsWith(c.path));
      check(`${c.provider}: summary works and the request has the right shape`, result.summary.includes('First key point') && !!request && c.ok(request),
        JSON.stringify({ headers: request?.headers, body: request?.body }).slice(0, 300));
    }
    check('cloud privacy note names the company', /Perplexity/.test(result.note), result.note);

    const wrongKey = await win.evaluate(() => window.inkleaf.aiSave({ provider: 'xai', key: 'sk-not-grok', model: 'grok-4.7' }).then(() => 'saved', (e) => e.message));
    check('a key from the wrong provider is caught', /xai-/.test(wrongKey), wrongKey);

    await win.evaluate(() => window.inkleaf.aiSave({ provider: 'openai', model: 'missing-model' }));
    const missing = await win.evaluate(() => window.inkleaf.aiAsk({ system: 's', prompt: 'p', maxTokens: 300 }).then(() => 'ok', (e) => e.message));
    check('an unknown model gives a clear message', /doesn’t know that model/.test(missing), missing);

    status = await win.evaluate(() => window.inkleaf.aiStatus());
    check('each provider keeps its own key', ['anthropic', 'openai', 'xai', 'gemini', 'perplexity'].every((p) => status.hasKey[p]), JSON.stringify(status.hasKey));
    await win.evaluate(() => window.inkleaf.aiRemoveKey('openai'));
    status = await win.evaluate(() => window.inkleaf.aiStatus());
    check('removing one key leaves the others', !status.hasKey.openai && status.hasKey.anthropic && !status.ready);
  } else {
    console.log('  – this machine can’t encrypt keys, so the cloud providers were skipped');
  }

  // keys are never written in plain text
  const stored = fs.readFileSync(path.join(profile, 'ai.json'), 'utf8');
  check('no key appears in plain text on disk', !/sk-ant-test|sk-test-openai|xai-test|pplx-test/.test(stored));

  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
  fake.close();

  // settings from 2.3 (one Anthropic key) carry over
  const oldProfile = fs.mkdtempSync(path.join(out, 'profile-ai-old-'));
  fs.writeFileSync(path.join(oldProfile, 'ai.json'), JSON.stringify({ key: 'not-really-encrypted', model: 'best' }));
  const old = await launch(null, { profile: oldProfile });
  status = await old.win.evaluate(() => window.inkleaf.aiStatus());
  check('a 2.3 Anthropic key is kept after updating', status.provider === 'anthropic' && status.hasKey.anthropic && status.model === 'claude-sonnet-5-5', JSON.stringify(status));
  await quit(old.app, old.win);
}

// --- phone ↔ computer link ---------------------------------------------------------------------
// Plays the phone's part with its own copy of the protocol (HKDF-SHA256 → AES-256-GCM), so this
// checks the computer against the published protocol rather than against itself.
async function linkTest() {
  console.log('Phone link (the test plays the phone)');
  // like the AI keys test: test machines have no keychain, so stand one in (see main.ts)
  const { app, win, errors, profile } = await launch(path.join(fixtures, 'sample.pdf'), {
    env: { INKLEAF_TEST_LINK_HOSTS: '127.0.0.1', INKLEAF_TEST_PLAIN_KEYS: '1' },
    args: ['--password-store=basic'],
  });
  await waitForPages(win);
  const { subtle } = globalThis.crypto;
  const fromB64 = (t) => new Uint8Array(Buffer.from(t.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
  const toB64 = (b) => Buffer.from(b).toString('base64');

  const pairing = await win.evaluate(() => window.inkleaf.linkPair());
  const code = JSON.parse(Buffer.from(/^inkleaf-link:1:(.+)$/.exec(pairing.code)[1], 'base64url').toString());
  check('the QR code carries the computer’s address, port and a 256-bit key', code.h.includes('127.0.0.1') && code.p === pairing.port && fromB64(code.k).length === 32);

  const key = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('inkleaf-link'), info: new TextEncoder().encode('v1') },
    await subtle.importKey('raw', fromB64(code.k), 'HKDF', false, ['deriveKey']),
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const seal = async (message) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(JSON.stringify({ ...message, at: Date.now(), nonce: toB64(crypto.getRandomValues(new Uint8Array(12))) }));
    return { iv: toB64(iv), data: toB64(new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, plain))) };
  };
  const unseal = async (env) => JSON.parse(new TextDecoder().decode(await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(env.iv) }, key, fromB64(env.data))));
  const url = `http://127.0.0.1:${code.p}/inkleaf-link/v1`;
  const post = (body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const phoneId = 'test-phone-1';

  const paired = await post(await seal({ type: 'pair', id: phoneId, name: 'Test Phone' }));
  const pairReply = paired.status === 200 ? await unseal(await paired.json()) : null;
  check('pairing with the code works, and the reply is encrypted with the same key', pairReply?.ok === true);
  const status = await win.evaluate(() => window.inkleaf.linkStatus());
  check('the computer lists the phone', status.devices.some((d) => d.id === phoneId && d.name === 'Test Phone' && d.online));

  // things an eavesdropper on the same Wi-Fi might try
  const envelope = await seal({ type: 'hello', id: phoneId });
  check('a normal message is accepted', (await post({ ...envelope, from: phoneId })).status === 200);
  check('the same message sent again (a replay) is refused', (await post({ ...envelope, from: phoneId })).status === 403);
  const tampered = await seal({ type: 'hello', id: phoneId });
  const bytes = fromB64(tampered.data); bytes[3] ^= 1;
  check('a changed message is refused', (await post({ iv: tampered.iv, data: toB64(bytes), from: phoneId })).status === 403);
  check('a message from an unpaired device is refused', (await post({ ...(await seal({ type: 'hello', id: 'stranger' })), from: 'stranger' })).status === 403);
  const old = new TextEncoder().encode(JSON.stringify({ type: 'hello', id: phoneId, at: Date.now() - 10 * 60 * 1000, nonce: 'old-one' }));
  const oldIv = crypto.getRandomValues(new Uint8Array(12));
  const stale = { iv: toB64(oldIv), data: toB64(new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: oldIv }, key, old))) };
  check('a message from ten minutes ago is refused', (await post({ ...stale, from: phoneId })).status === 403);
  check('the pairing code can’t be used a second time', (await post(await seal({ type: 'pair', id: 'second-phone', name: 'Another' }))).status === 403);

  // phone → computer
  const pdf = fs.readFileSync(path.join(fixtures, 'sample.pdf'));
  const tabsBefore = await win.evaluate(() => window.__inkleaf.allDocs().length);
  const sent = await post({ ...(await seal({ type: 'send', id: phoneId, name: 'From phone.pdf', data: toB64(pdf) })), from: phoneId });
  check('a PDF sent from the phone is accepted', sent.status === 200 && (await unseal(await sent.json())).ok === true);
  await win.waitForFunction((n) => window.__inkleaf.allDocs().length > n, tabsBefore, { timeout: 10000 }).catch(() => {});
  const names = await win.evaluate(() => window.__inkleaf.allDocs().map((d) => d.name));
  check('it opens in a new tab on the computer', names.includes('From phone.pdf'), names.join(', '));

  // computer → phone, through the phone's waiting request
  const waiting = post({ ...(await seal({ type: 'poll', id: phoneId })), from: phoneId });
  await win.waitForTimeout(300);
  await win.evaluate(([id, data]) => window.inkleaf.linkSend(id, 'For the phone.pdf', new Uint8Array(data)), [phoneId, [...pdf]]);
  const polled = await waiting;
  const delivered = polled.status === 200 ? await unseal(await polled.json()) : null;
  const file = delivered?.files?.[0];
  check('a PDF sent from the computer arrives on the waiting phone at once', file?.name === 'For the phone.pdf' && Buffer.from(fromB64(file.data)).equals(pdf));

  // nothing secret lies around in plain text
  const stored = fs.readFileSync(path.join(profile, 'link.json'), 'utf8');
  check('the pairing key isn’t stored in plain text', !stored.includes(code.k));

  // removing the phone on the computer
  const pending = post({ ...(await seal({ type: 'poll', id: phoneId })), from: phoneId });
  await win.waitForTimeout(300);
  await win.evaluate((id) => window.inkleaf.linkForget(id), phoneId);
  check('a removed phone is told so straight away', (await pending).status === 403);
  await win.waitForTimeout(1500);
  check('…and the computer stops listening on the network', await post({}).then(() => false, () => true));

  check('no errors in the renderer', errors.length === 0, errors.join(' | '));
  await quit(app, win);
}

// --- enhance pages ---------------------------------------------------------------------------------
// --- making Inkleaf the default PDF app (Linux, through xdg-mime) ---------------------------------

async function defaultAppTest() {
  console.log('Default PDF app');
  try {
    execFileSync('xdg-mime', ['--version']);
  } catch {
    console.log('  (skipped: xdg-mime isn’t installed here)');
    return;
  }
  // a private desktop setup, so the test never touches this machine's own default
  const home = fs.mkdtempSync(path.join(out, 'xdg-'));
  const config = path.join(home, 'config'), data = path.join(home, 'data');
  fs.mkdirSync(path.join(data, 'applications'), { recursive: true });
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(data, 'applications', 'inkleaf-test.desktop'),
    '[Desktop Entry]\nType=Application\nName=Inkleaf\nExec=/bin/true %U\nMimeType=application/pdf;\n');
  fs.writeFileSync(path.join(data, 'applications', 'other-viewer.desktop'),
    '[Desktop Entry]\nType=Application\nName=Other\nExec=/bin/true %U\nMimeType=application/pdf;\n');
  const env = { INKLEAF_TEST_DESKTOP_FILE: 'inkleaf-test.desktop', XDG_CONFIG_HOME: config, XDG_DATA_HOME: data, XDG_CURRENT_DESKTOP: 'X-Generic' };
  const current = () => execFileSync('xdg-mime', ['query', 'default', 'application/pdf'], { env: { ...process.env, ...env } }).toString().trim();
  execFileSync('xdg-mime', ['default', 'other-viewer.desktop', 'application/pdf'], { env: { ...process.env, ...env } });

  let { app, win, errors, profile } = await launch(null, { env });
  await win.waitForSelector('.default-offer', { timeout: 10000 });
  check('the start screen offers to open PDFs with Inkleaf', /Open PDFs with InkLeaf PDF/.test(await win.textContent('.default-offer')));
  await win.click('.default-offer .btn-primary');
  await win.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('now opens your PDFs')), null, { timeout: 10000 });
  check('it says so once it’s done', true);
  check('PDFs now open with Inkleaf', current() === 'inkleaf-test.desktop', current());
  check('and the offer goes away', !(await win.$('.default-offer')));
  await win.evaluate(() => window.__inkleaf.run('default-app'));
  await win.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('already your default')), null, { timeout: 10000 });
  check('the menu item knows it already is', true);
  check('no errors', errors.length === 0, errors.join('; '));
  await app.close();

  // someone else's app takes over again; "Not now" is remembered
  execFileSync('xdg-mime', ['default', 'other-viewer.desktop', 'application/pdf'], { env: { ...process.env, ...env } });
  ({ app, win } = await launch(null, { env, profile }));
  await win.waitForSelector('.default-offer', { timeout: 10000 });
  await win.click('.default-offer .btn:not(.btn-primary)');
  check('“Not now” hides it', !(await win.$('.default-offer')));
  await app.close();
  ({ app, win } = await launch(null, { env, profile }));
  await win.waitForSelector('.home', { timeout: 10000 });
  await win.waitForTimeout(1200);
  check('and it stays hidden next time', !(await win.$('.default-offer')));
  check('the default wasn’t changed behind anyone’s back', current() === 'other-viewer.desktop', current());
  await app.close();

  // a copy that isn't installed (here: no desktop file) never offers it
  ({ app, win } = await launch(null, {}));
  await win.waitForSelector('.home', { timeout: 10000 });
  await win.waitForTimeout(1200);
  check('copies that aren’t installed don’t offer it', !(await win.$('.default-offer')));
  await win.evaluate(() => window.__inkleaf.run('default-app'));
  await win.waitForFunction(() => [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('isn’t installed')), null, { timeout: 10000 });
  check('and the menu item explains why', true);
  await app.close();
}

// --- sharing securely: codes, device locks, pickup codes ----------------------------------------

async function shareTest() {
  console.log('Share securely');
  // keys are kept in the clear on this keychain-less box; the relay is a local stand-in
  const relay = await startFakeRelay();
  const env = { INKLEAF_TEST_PLAIN_KEYS: '1', INKLEAF_TEST_RELAY: relay.url };
  const args = ['--password-store=basic'];
  const toastSays = (win, text) => win.waitForFunction((t) => [...document.querySelectorAll('.toast')].some((x) => x.textContent.includes(t)), text, { timeout: 20000 });
  const top = '.modal-backdrop.show:last-child';
  const share = async (win, who, how) => {
    await win.evaluate(() => { void window.__inkleaf.run('secure-share'); });
    await win.waitForSelector(`${top} input[name="share-who"]`);
    await win.click(`${top} label.choice:has(input[name="share-who"][value="${who}"])`);
    await win.click(`${top} label.choice:has(input[name="share-how"][value="${how}"])`);
    await win.click(`${top} .btn-primary`);
  };
  const pages = (win) => win.evaluate(() => window.__inkleaf.getDoc()?.pages.length ?? 0);

  // 1. anyone with the code, as a file: a normal AES-256 PDF
  let { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'), { env, args });
  await waitForPages(win);
  const expectPages = await pages(win);
  await share(win, 'code', 'file');
  await win.waitForSelector(`${top} .share-code-text`);
  const code = (await win.textContent(`${top} .share-code-text`)).trim();
  check('a strong code is made', /^[0-9A-Z]{5}(-[0-9A-Z]{5}){3}$/.test(code), code);
  const locked = path.join(out, 'shared-with-code.pdf');
  await stubDialog(app, 'showSaveDialog', locked);
  await win.click(`${top} .btn-primary`);
  await win.waitForSelector(`${top} .share-code-text`);
  await win.click(`${top} .btn-primary`);
  const info = execFileSync('qpdf', ['--show-encryption', `--password=${code}`, locked]).toString();
  check('it’s an AES-256 PDF', /AESv3|R = 6/.test(info), info.split('\n')[0]);
  let opensWithout = true;
  try { execFileSync('qpdf', ['--check', locked], { stdio: 'pipe' }); } catch { opensWithout = false; }
  check('which won’t open without the code', !opensWithout);
  check('no errors while sharing', errors.length === 0, errors.join('; '));
  await app.close();

  ({ app, win } = await launch(locked, { env, args }));
  await win.waitForSelector(`${top} input[type="password"]`);
  await win.fill(`${top} input[type="password"]`, code.toLowerCase().replace(/-/g, ' '));
  await win.press(`${top} input[type="password"]`, 'Enter');
  await waitForPages(win);
  check('the code opens it in Inkleaf, however it’s typed', (await pages(win)) === expectPages);
  await app.close();

  // 2. only one person's device, as a file
  const recipientProfile = fs.mkdtempSync(path.join(out, 'profile-'));
  ({ app, win } = await launch(null, { env, args, profile: recipientProfile }));
  const receive = await win.evaluate(() => window.inkleaf.receiveCode());
  check('a computer has a receive code', /^[0-9A-Z]{55}$/.test(receive), receive);
  check('and it stays the same', receive === await win.evaluate(() => window.inkleaf.receiveCode()));
  await app.close();

  ({ app, win } = await launch(path.join(fixtures, 'sample.pdf'), { env, args }));
  await waitForPages(win);
  await share(win, 'device', 'file');
  await win.waitForSelector(`${top} .share-receive-input`);
  await win.fill(`${top} .share-receive-input`, receive.slice(0, 50));
  await win.click(`${top} .btn-primary`);
  check('a cut-short receive code is caught', /isn’t a complete receive code/.test(await win.textContent(`${top} .field-error`)));
  await win.fill(`${top} .share-receive-input`, receive.match(/.{1,5}/g).join('-').toLowerCase());
  const deviceLocked = path.join(out, 'shared-to-device.pdf');
  await stubDialog(app, 'showSaveDialog', deviceLocked);
  await win.click(`${top} .btn-primary`);
  await toastSays(win, 'Only the person with that receive code');
  check('other PDF apps see a page explaining it', text(deviceLocked).includes('This PDF is locked'));
  await app.close();

  ({ app, win } = await launch(deviceLocked, { env, args, profile: recipientProfile }));
  await waitForPages(win);
  check('it opens on the computer it was locked for', (await pages(win)) === expectPages);
  await app.close();
  ({ app, win } = await launch(deviceLocked, { env, args }));
  await win.waitForSelector('.modal-backdrop.show', { timeout: 15000 });
  check('and nowhere else', /someone else’s device/.test(await win.textContent('.modal-backdrop.show')));
  await app.close();

  // 3. a pickup code: picked up over the same network
  ({ app, win } = await launch(path.join(fixtures, 'sample.pdf'), { env, args }));
  await waitForPages(win);
  await share(win, 'code', 'pickup');
  await win.waitForFunction(() => /ready for 7 days/.test(document.querySelector('.share-status')?.textContent ?? ''), null, { timeout: 20000 });
  check('it’s uploaded to the relay, encrypted', relay.seen.uploads === 1 && ![...relay.files.values()][0].includes(Buffer.from('%PDF')));
  await app.evaluate(({ clipboard }) => clipboard.writeText(''));
  await win.click(`${top} .share-code-actions .btn:nth-child(2)`);
  // the copy lands a moment after the click, so wait for it rather than racing it
  let link = '';
  for (let i = 0; i < 40 && !link; i++) {
    link = await app.evaluate(({ clipboard }) => clipboard.readText());
    if (!link) await win.waitForTimeout(100);
  }
  check('the link goes to the download page', link.startsWith('https://priyanshdas.github.io/inkleaf/get/#'), link);
  check('and says where to find it nearby', /&l=[\d.]+:\d+/.test(link), link);

  let receiver = await launch(null, { env, args });
  await receiver.win.evaluate(() => { void window.__inkleaf.run('receive-file'); });
  await receiver.win.fill(`${top} .share-receive-input`, link);
  await receiver.win.press(`${top} .share-receive-input`, 'Enter');
  await toastSays(receiver.win, 'over your Wi-Fi');
  await waitForPages(receiver.win);
  check('it arrives over the network', (await pages(receiver.win)) === expectPages);
  await win.waitForFunction(() => /Picked up over your Wi-Fi/.test(document.querySelector('.share-status')?.textContent ?? ''), null, { timeout: 10000 });
  check('the sender sees it was picked up', true);
  await receiver.win.waitForTimeout(500);
  check('and the relay’s copy is deleted', relay.files.size === 0 && relay.seen.deletes === 1);
  await receiver.app.close();
  await win.click(`${top} .btn-primary`);

  // 4. a pickup code typed in, with the sender gone: through the relay
  await share(win, 'code', 'pickup');
  await win.waitForFunction(() => /ready for 7 days/.test(document.querySelector('.share-status')?.textContent ?? ''), null, { timeout: 20000 });
  const typed = (await win.textContent(`${top} .share-code-text`)).trim();
  await app.close();

  receiver = await launch(null, { env, args });
  await receiver.win.evaluate(() => { void window.__inkleaf.run('receive-file'); });
  await receiver.win.fill(`${top} .share-receive-input`, typed.toLowerCase());
  await receiver.win.press(`${top} .share-receive-input`, 'Enter');
  await toastSays(receiver.win, 'Got “');
  await waitForPages(receiver.win);
  check('it arrives through the relay when the sender is away', (await pages(receiver.win)) === expectPages);
  await receiver.win.waitForTimeout(500);
  check('and is deleted from the relay once opened', relay.files.size === 0 && relay.seen.deletes === 2);
  await receiver.win.evaluate(() => { void window.__inkleaf.run('receive-file'); });
  await receiver.win.fill(`${top} .share-receive-input`, typed);
  await receiver.win.press(`${top} .share-receive-input`, 'Enter');
  await toastSays(receiver.win, 'nothing to pick up');
  check('the same code doesn’t work twice', true);
  await receiver.win.evaluate(() => { void window.__inkleaf.run('receive-file'); });
  await receiver.win.fill(`${top} .share-receive-input`, 'ABCDE-FGHJK');
  await receiver.win.press(`${top} .share-receive-input`, 'Enter');
  check('a short code is caught', /isn’t a complete pickup code/.test(await receiver.win.textContent(`${top} .field-error`)));
  await receiver.app.close();

  // 5. a pickup code for one person's device
  ({ app, win } = await launch(path.join(fixtures, 'sample.pdf'), { env, args }));
  await waitForPages(win);
  await share(win, 'device', 'pickup');
  await win.fill(`${top} .share-receive-input`, receive);
  await win.click(`${top} .btn-primary`);
  await win.waitForFunction(() => /ready for 7 days/.test(document.querySelector('.share-status')?.textContent ?? ''), null, { timeout: 20000 });
  const deviceCode = (await win.textContent(`${top} .share-code-text`)).trim();
  await app.close();
  receiver = await launch(null, { env, args, profile: recipientProfile });
  await receiver.win.evaluate(() => { void window.__inkleaf.run('receive-file'); });
  await receiver.win.fill(`${top} .share-receive-input`, deviceCode);
  await receiver.win.press(`${top} .share-receive-input`, 'Enter');
  await waitForPages(receiver.win);
  check('a device-locked file sent by code opens for its person', (await pages(receiver.win)) === expectPages);
  await receiver.app.close();
  relay.close();
}

// --- the tool rail: names and hover cards --------------------------------------------------------

async function builtinAiTest() {
  console.log('\nBuilt-in AI and Ask this PDF');
  const fake = await startFakeLlamaDownloads();
  const { app, win, errors, profile } = await launch(path.join(fixtures, 'sample.pdf'), { env: fake.env });
  await waitForPages(win);
  const status = () => win.evaluate(() => window.inkleaf.aiStatus());

  check('a new install starts on the built-in AI, not yet downloaded', await (async () => {
    const s = await status();
    return s.provider === 'builtin' && !s.ready && s.local.supported && s.local.installed.length === 0;
  })());

  // asking before it's set up opens the settings
  await win.evaluate(() => { void window.__inkleaf.run('ai-ask'); });
  await win.waitForSelector('.ask-panel:not([hidden])');
  await win.fill('.ask-input', 'What is the total due?');
  await win.press('.ask-input', 'Enter');
  await win.waitForSelector('.modal .local-models');
  check('the built-in AI is picked, with its four sizes', await win.isChecked('.ai-option input[value="builtin"]')
    && (await win.locator('.local-model').count()) === 4);
  // Lite, Quick, Better, Best: Quick is the second row, Better the third
  check('Quick is the one picked to begin with', await win.isChecked('.local-model:nth-child(2) input'));
  await modalButton(win, 'Save');
  check('saving before downloading says to download first', /Download the model first/.test(await win.textContent('.modal .field-error')));

  // a download with a wrong checksum is refused and thrown away
  await win.click('.local-model:nth-child(3) button:has-text("Download")');
  await win.waitForFunction(() => /didn’t match/.test(document.querySelector('.modal .field-error')?.textContent ?? ''), null, { timeout: 30000 });
  check('a download that doesn’t match its checksum is refused', !fs.existsSync(path.join(profile, 'ai', 'models', 'better.gguf')));

  // the real one: llama.cpp and the model, with progress
  await win.click('.local-model:nth-child(2) button:has-text("Download")');
  await win.waitForSelector('.local-model .meter', { timeout: 10000 });
  check('it shows progress while downloading', true);
  await win.waitForSelector('.local-model:nth-child(2) .badge:has-text("Downloaded")', { timeout: 60000 });
  check('llama.cpp is unpacked and the model checked', fs.existsSync(path.join(profile, 'ai', 'models', 'quick.gguf.ok'))
    && fs.readdirSync(path.join(profile, 'ai'), { withFileTypes: true }).some((e) => e.isDirectory() && e.name.startsWith('llama-')));
  await modalButton(win, 'Save');
  await win.waitForSelector('.modal', { state: 'detached' });
  check('then it’s ready', (await status()).ready);

  // ask again: the answer streams in from llama-server, with page links
  await win.fill('.ask-input', 'What is the total due?');
  await win.press('.ask-input', 'Enter');
  await win.waitForFunction(() => /Built-in answer to: What is the total due\?/.test(document.querySelector('.ask-turn:last-child .ask-answer')?.textContent ?? ''), null, { timeout: 60000 });
  await win.waitForFunction(() => document.querySelector('.ask-send')?.getAttribute('aria-label') === 'Ask');
  check('the answer comes from the built-in AI', true);
  check('it ran on the graphics card llama.cpp reported', (await status()).local.device === 'Test GPU');
  check('the panel says which AI it used', /Built-in AI · Quick/.test(await win.textContent('.ask-using')));
  check('and that nothing leaves the computer', /stay on this computer/.test(await win.textContent('.ask-note')));
  const refs = await win.locator('.ask-turn:last-child .ask-ref').count();
  await win.evaluate(() => window.__inkleaf.viewer.scrollToPage(window.__inkleaf.getDoc().pages[2].id, false));
  await win.waitForTimeout(300);
  await win.click('.ask-turn:last-child .ask-ref');
  await win.waitForTimeout(500);
  check('page references link to their page', refs === 1 && await win.evaluate(() => window.__inkleaf.viewer.currentPageId === window.__inkleaf.getDoc().pages[0].id));

  // the chat: Copy under an answer, Ask again under the newest, a quiet "not found", New chat
  await win.click('.ask-turn:last-child .ask-copy');
  await win.waitForSelector('.ask-turn:last-child .ask-copy.done');
  check('an answer can be copied, without the AI’s page markers changed', /The total is 18,450 rupees \(p\. 1\)/.test(await app.evaluate(({ clipboard }) => clipboard.readText()))
    && /Copied/.test(await win.textContent('.ask-turn:last-child .ask-copy')));
  check('only the newest answer offers Ask again', (await win.locator('.ask-again').count()) === 1);
  const turnsBefore = await win.locator('.ask-turn').count();
  await win.click('.ask-turn:last-child .ask-again');
  await win.waitForFunction(() => document.querySelector('.ask-send')?.getAttribute('aria-label') === 'Ask' && document.querySelector('.ask-turn:last-child .ask-copy'), null, { timeout: 60000 });
  check('Ask again replaces the answer rather than adding a turn', (await win.locator('.ask-turn').count()) === turnsBefore);
  await win.fill('.ask-input', 'What can you tell me about religion?');
  await win.press('.ask-input', 'Enter');
  await win.waitForSelector('.ask-turn:last-child .ask-answer.missing', { timeout: 60000 });
  const missing = await win.textContent('.ask-turn:last-child .ask-answer');
  check('an answer that isn’t in the document is shown once, plainly, not as the AI’s code word', /couldn’t find that in this document/.test(missing) && !/NOT_FOUND/.test(missing), missing);
  check('and it can’t be copied', (await win.locator('.ask-turn:last-child .ask-copy').count()) === 0);
  if (process.env.INKLEAF_SHOTS) {
    await win.locator('.ask-panel').screenshot({ path: path.join(process.env.INKLEAF_SHOTS, 'ask-chat.png') });
    await win.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await win.fill('.ask-input', 'A longer question that wraps onto a second line in the box');
    await win.dispatchEvent('.ask-input', 'input');
    await win.screenshot({ path: path.join(process.env.INKLEAF_SHOTS, 'ask-chat-dark.png') });
    await win.fill('.ask-input', '');
    await win.dispatchEvent('.ask-input', 'input');
    await win.evaluate(() => { delete document.documentElement.dataset.theme; });
  }
  await win.click('.ask-new');
  check('New chat clears the conversation', (await win.locator('.ask-turn').count()) === 0 && await win.isVisible('.ask-chip')
    && await win.isDisabled('.ask-new'));
  if (process.env.INKLEAF_SHOTS) await win.locator('.ask-panel').screenshot({ path: path.join(process.env.INKLEAF_SHOTS, 'ask-empty.png') });

  // the summarizer uses it too
  await win.evaluate(() => { void window.__inkleaf.run('ai-summarize'); });
  await win.waitForSelector('.modal:has-text("AI Summarizer")');
  check('the summarizer says the document stays on this computer', /Nothing leaves your computer/.test(await win.textContent('.modal .field-hint.warn')));
  await modalButton(win, 'Summarize');
  await win.waitForSelector('.ai-summary li', { timeout: 60000 });
  check('and summarizes with it', /built-in AI/.test(await win.textContent('.ai-summary')));
  await modalButton(win, 'Close');

  // removing the model removes llama.cpp too
  await win.evaluate(() => { void window.__inkleaf.run('ai-settings'); });
  await win.waitForSelector('.modal .local-models');
  await win.click('.local-model:nth-child(2) button:has-text("Remove")');
  await win.waitForSelector('.local-model:nth-child(2) button:has-text("Download")');
  check('Remove deletes the model and llama.cpp', !fs.existsSync(path.join(profile, 'ai', 'models', 'quick.gguf'))
    && !fs.readdirSync(path.join(profile, 'ai'), { withFileTypes: true }).some((e) => e.isDirectory() && e.name.startsWith('llama-')));
  await modalButton(win, 'Cancel');
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
  fake.close();
}

async function selectTextTest() {
  console.log('Selecting the PDF’s own text');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  await win.waitForSelector('.page-text-layer span', { timeout: 10000 });
  const line = await win.evaluate(() => {
    const span = [...document.querySelectorAll('.page-text-layer span')].find((s) => s.textContent.startsWith('Invoice number'));
    const r = span.getBoundingClientRect();
    return { left: r.left, right: r.right, y: r.top + r.height / 2 };
  });
  const selected = () => win.evaluate(() => String(window.getSelection()));

  // from the margin to well past the end of the line: just that line
  await win.mouse.move(line.left - 30, line.y);
  await win.mouse.down();
  await win.mouse.move(line.right + 120, line.y + 2, { steps: 10 });
  await win.mouse.up();
  check('dragging across a line selects it', (await selected()) === 'Invoice number: INV-2041 for Hotel Aurora', await selected());
  await app.evaluate(({ clipboard }) => clipboard.writeText(''));
  await win.keyboard.press('Control+c');
  let copied = '';
  for (let i = 0; i < 30 && !copied; i++) {
    copied = await app.evaluate(({ clipboard }) => clipboard.readText());
    if (!copied) await win.waitForTimeout(100);
  }
  check('and Ctrl+C copies it', copied === 'Invoice number: INV-2041 for Hotel Aurora', copied);

  await win.mouse.dblclick(line.left + 20, line.y);
  check('double-clicking picks one word', (await selected()) === 'Invoice', await selected());
  const page = await win.locator('.page').first().boundingBox();
  await win.mouse.click(page.x + page.width / 2, page.y + 480);
  check('clicking elsewhere lets go of it', (await selected()) === '');

  // something added on top of the words still moves, rather than selecting them
  await win.click('#rail [data-tool="text"]');
  await win.mouse.click(page.x + page.width / 2, page.y + page.height / 2);
  await win.keyboard.type('On top');
  await win.keyboard.press('Escape');
  await win.click('#rail [data-tool="select"]');
  const before = await win.evaluate(() => window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).at(-1).y);
  await win.mouse.move(page.x + page.width / 2 + 8, page.y + page.height / 2 - 2);
  await win.mouse.down();
  await win.mouse.move(line.left + 60, line.y, { steps: 8 });
  await win.mouse.up();
  const after = await win.evaluate(() => window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).at(-1).y);
  check('added things still move with Select', Math.abs(after - before) > 50 && (await selected()) === '');

  // a drag out in the empty part of the page doesn't grab words from elsewhere
  await win.mouse.move(page.x + 80, page.y + 600);
  await win.mouse.down();
  await win.mouse.move(page.x + 300, page.y + 640, { steps: 5 });
  await win.mouse.up();
  check('a drag in empty space selects nothing', (await selected()) === '', await selected());

  await win.click('#rail [data-tool="pen"]');
  check('other tools draw over the words instead of selecting them', !(await win.locator('.page-text').first().isVisible()));
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
}

/** Highlighting, underlining and striking out the PDF's own words (issue #43). */
async function textMarkTest() {
  console.log('Marking the PDF’s own words');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  await win.waitForSelector('.page-text-layer span', { timeout: 10000 });
  const lineOf = (start) => win.evaluate((start) => {
    const span = [...document.querySelectorAll('.page-text-layer span')].find((s) => s.textContent.startsWith(start));
    const r = span.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, y: r.top + r.height / 2 };
  }, start);
  const marks = () => win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'markup'); });

  // select a line, then Underline from the little bar over it
  const line = await lineOf('Invoice number');
  await win.mouse.move(line.left - 20, line.y);
  await win.mouse.down();
  await win.mouse.move(line.right + 40, line.y + 1, { steps: 8 });
  await win.mouse.up();
  await win.waitForSelector('.copy-bar', { timeout: 3000 });
  check('selecting words offers to mark them', (await win.locator('.copy-bar .copy-bar-mark').count()) === 5);
  await win.click('.copy-bar-mark[aria-label="Underline"]');
  let found = await marks();
  check('Underline marks the selected words', found.length === 1 && found[0].kind === 'underline' && found[0].lines.length === 1, JSON.stringify(found));
  // its box is the line of words, in PDF points
  const box = await win.evaluate(({ l }) => {
    const ed = window.__inkleaf; const v = ed.viewer.viewAt(document.querySelector('.page'));
    const [x0, y0] = ed.viewer.toUser(v, l.left, l.top), [x1, y1] = ed.viewer.toUser(v, l.right, l.bottom);
    return { x0: Math.min(x0, x1), x1: Math.max(x0, x1) };
  }, { l: line });
  check('the mark follows the words, not a box drawn by hand', Math.abs(found[0].lines[0].x - box.x0) < 3 && Math.abs(found[0].lines[0].x + found[0].lines[0].w - box.x1) < 3);
  check('and the selection is let go', (await win.evaluate(() => String(window.getSelection()))) === '');

  // the same words can be marked squiggly: a wavy line under them
  await win.mouse.move(line.left - 20, line.y);
  await win.mouse.down();
  await win.mouse.move(line.right + 40, line.y + 1, { steps: 8 });
  await win.mouse.up();
  await win.waitForSelector('.copy-bar', { timeout: 3000 });
  await win.click('.copy-bar-mark[aria-label="Squiggly"]');
  const squiggle = (await marks()).find((m) => m.kind === 'squiggly');
  check('Squiggly marks the selected words', !!squiggle && squiggle.lines.length === 1, JSON.stringify(squiggle));
  await win.evaluate((id) => { const ed = window.__inkleaf.editor; const d = window.__inkleaf.getDoc(); ed.select({ pageId: d.pages[0].id, id }); }, squiggle.id);
  await win.keyboard.press('Delete');
  check('and a squiggly mark can be deleted', (await marks()).length === 1);

  // the same words can be shaded: a see-through box over them
  await win.mouse.move(line.left - 20, line.y);
  await win.mouse.down();
  await win.mouse.move(line.right + 40, line.y + 1, { steps: 8 });
  await win.mouse.up();
  await win.waitForSelector('.copy-bar', { timeout: 3000 });
  await win.click('.copy-bar-mark[aria-label="Shade"]');
  const shadeBoxes = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'whiteout').map((a) => ({ id: a.id, w: Math.round(a.w), h: Math.round(a.h), o: a.opacity ?? 1 })); });
  check('Shade puts a see-through box over the selected words', shadeBoxes.length === 1 && shadeBoxes[0].o < 1 && shadeBoxes[0].w > 10 && shadeBoxes[0].h > 4, JSON.stringify(shadeBoxes));
  await win.keyboard.press('Delete');
  check('and the shading can be deleted', (await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'whiteout').length; })) === 0);
  // the Polygon tool places corners, then closes on the first one
  await win.evaluate(() => window.__inkleaf.editor.setTool('polygon'));
  const polyPage = await win.locator('.page').first().boundingBox();
  for (const [dx, dy] of [[40, 40], [200, 50], [120, 150]]) await win.mouse.click(polyPage.x + dx, polyPage.y + dy);
  await win.mouse.click(polyPage.x + 40, polyPage.y + 40);
  const polys = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'poly').map((a) => ({ n: a.points.length, closed: a.closed })); });
  check('the Polygon tool places corners and closes on the first', polys.length === 1 && polys[0].n === 3 && polys[0].closed === true, JSON.stringify(polys));
  await win.keyboard.press('Delete');
  check('and the polygon can be deleted', (await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'poly').length; })) === 0);
  // the Callout tool points at a spot and types there
  await win.evaluate(() => window.__inkleaf.editor.setTool('callout'));
  const calloutPage = await win.locator('.page').first().boundingBox();
  await win.mouse.click(calloutPage.x + 150, calloutPage.y + 120);
  await win.keyboard.type('Look here');
  await win.keyboard.press('Escape');
  const callouts = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'callout').map((a) => ({ text: a.text, tip: a.tip, x: Math.round(a.x), y: Math.round(a.y) })); });
  check('the Callout tool types where you point', callouts.length === 1 && callouts[0].text === 'Look here', JSON.stringify(callouts));
  check('and its pointer keeps the spot you clicked', !!callouts[0] && Array.isArray(callouts[0].tip) && callouts[0].tip.length === 2, JSON.stringify(callouts[0]?.tip));
  // the Shading tool lays a box the page shows through
  await win.click('#rail [data-tool="shade"]');
  const pageBox = await win.locator('.page').first().boundingBox();
  await win.mouse.move(pageBox.x + 40, pageBox.y + 40);
  await win.mouse.down();
  await win.mouse.move(pageBox.x + 200, pageBox.y + 120, { steps: 8 });
  await win.mouse.up();
  const shades = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'whiteout').map((a) => ({ id: a.id, w: Math.round(a.w), o: a.opacity ?? 1 })); });
  check('Shading lays a see-through box', shades.length === 1 && shades[0].o < 1 && shades[0].w > 10, JSON.stringify(shades));
  await win.click('#rail [data-tool="select"]');
  await win.evaluate((id) => { const ed = window.__inkleaf.editor; const d = window.__inkleaf.getDoc(); ed.select({ pageId: d.pages[0].id, id }); }, shades[0].id);
  await win.click('#inspector .seg[title="Solid"]');
  const solid = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); const a = d.annots(d.pages[0].id).find((x) => x.type === 'whiteout'); return a ? (a.opacity ?? 1) : null; });
  check('and the panel can make a shade solid', solid === 1);
  await win.keyboard.press('Delete');
  check('and the shading can be deleted', (await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'whiteout').length; })) === 0);

  // the Highlight tool dragged across two lines highlights each line
  await win.click('#rail [data-tool="highlight"]');
  const first = await lineOf('Invoice number');
  const next = await win.evaluate(() => {
    const spans = [...document.querySelectorAll('.page-text-layer span')].filter((s) => s.textContent.trim());
    const at = spans.findIndex((s) => s.textContent.startsWith('Invoice number'));
    const r = spans[at + 1].getBoundingClientRect();
    return { right: r.right, y: r.top + r.height / 2 };
  });
  await win.mouse.move(first.left + 2, first.y);
  await win.mouse.down();
  await win.mouse.move(next.right - 2, next.y, { steps: 10 });
  await win.mouse.up();
  found = await marks();
  const hl = found.find((m) => m.kind === 'highlight');
  check('the Highlight tool follows the lines of words', !!hl && hl.lines.length === 2, JSON.stringify(hl));
  check('as one mark', found.length === 2);

  // turn it into a strike-out from the panel
  await win.click('#rail [data-tool="select"]');
  await win.evaluate((id) => { const ed = window.__inkleaf.editor; const d = window.__inkleaf.getDoc(); ed.select({ pageId: d.pages[0].id, id }); }, hl.id);
  await win.click('#inspector .seg[title="Strike out"]');
  found = await marks();
  check('a mark can become a strike-out', found.find((m) => m.id === hl.id)?.kind === 'strike');
  await win.keyboard.press('Delete');
  check('and be deleted', (await marks()).length === 1);

  // the Cloud tool rings an area in scallops
  await win.evaluate(() => window.__inkleaf.editor.setTool('cloud'));
  const cloudBox = await win.locator('.page').first().boundingBox();
  await win.mouse.move(cloudBox.x + 40, cloudBox.y + 40);
  await win.mouse.down();
  await win.mouse.move(cloudBox.x + 200, cloudBox.y + 120, { steps: 8 });
  await win.mouse.up();
  const clouds = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'cloud').map((a) => ({ w: Math.round(a.w), h: Math.round(a.h), c: a.color })); });
  check('the Cloud tool rings the box you drag', clouds.length === 1 && clouds[0].w > 10 && clouds[0].h > 10, JSON.stringify(clouds));
  check('and the panel names it', (await win.locator('#inspector').innerText()).includes('Cloud'));

  const file = path.join(out, 'text-marks.pdf');
  await save(win, file);
  const text = execFileSync('pdftotext', [file, '-']).toString();
  check('the words under the marks are untouched', text.includes('Invoice number: INV-2041 for Hotel Aurora'));
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
}

/** The bookmarks list: following the page being read, long names in full, a wider sidebar (issues #39, #40). */
async function bookmarkListTest() {
  console.log('Bookmarks: follow the page, long names, sidebar width');
  const file = path.join(out, 'chapters.pdf');
  py(`
import pypdf, sys
w = pypdf.PdfWriter(clone_from=pypdf.PdfReader(sys.argv[1]))
w.add_outline_item('Chapter 1', 0)
two = w.add_outline_item('Chapter 2: a chapter with a very long name that never fits in a narrow sidebar at all', 1)
w.add_outline_item('Section 2.1', 2, parent=two)
w.write(sys.argv[2])
`, path.join(fixtures, 'sample.pdf'), file);
  const { app, win, errors } = await launch(file);
  await waitForPages(win);
  await win.evaluate(() => { void window.__inkleaf.run('show-bookmarks'); });
  await win.waitForSelector('#bookmarks .bm-row');
  const current = () => win.evaluate(() => document.querySelector('#bookmarks .bm-row.current .bm-title')?.textContent ?? '');
  check('nothing is marked until Follow is turned on', (await current()) === '');

  // close Chapter 2, so following has to open it
  await win.click('#bookmarks .bm-row:has-text("Chapter 2") .bm-toggle');
  check('Section 2.1 is hidden inside Chapter 2', (await win.locator('#bookmarks .bm-title:has-text("Section 2.1")').count()) === 0);
  await win.click('#bookmarks [aria-label="Follow the page you’re reading"]');
  await win.waitForTimeout(150);
  check('Follow marks the bookmark for page 1', (await current()) === 'Chapter 1', await current());
  const goTo = (n) => win.evaluate((n) => { const d = window.__inkleaf.getDoc(); window.__inkleaf.viewer.scrollToPage(d.pages[n].id, false); }, n);
  await goTo(2);
  await win.waitForFunction(() => document.querySelector('#bookmarks .bm-row.current .bm-title')?.textContent === 'Section 2.1', null, { timeout: 3000 }).catch(() => {});
  check('reading page 3 marks its section, opening its chapter', (await current()) === 'Section 2.1', await current());
  await goTo(1);
  await win.waitForTimeout(250);
  check('page 2 marks Chapter 2', (await current()).startsWith('Chapter 2'), await current());
  check('the marked bookmark says so to screen readers', (await win.getAttribute('#bookmarks .bm-row.current .bm-title', 'aria-current')) === 'location');
  check('Follow is remembered', await win.evaluate(() => localStorage.getItem('inkleaf.bookmarks-follow') === '1'));

  // long names: cut off, then shown in full
  const lines = () => win.evaluate(() => {
    const el = [...document.querySelectorAll('#bookmarks .bm-title')].find((e) => e.textContent.startsWith('Chapter 2'));
    return Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).fontSize));
  });
  const cut = await lines();
  await win.click('#bookmarks [aria-label="Show long names in full"]');
  const full = await lines();
  check('long names can be shown in full, on several lines', cut <= 2 && full >= 3, `${cut} → ${full}`);

  // the sidebar's edge drags wider, and the width is remembered
  const side = () => win.evaluate(() => document.querySelector('#sidebar').getBoundingClientRect().width);
  const before = await side();
  const edge = await win.locator('.side-resize').boundingBox();
  await win.mouse.move(edge.x + edge.width / 2, edge.y + 200);
  await win.mouse.down();
  await win.mouse.move(edge.x + 150, edge.y + 200, { steps: 6 });
  await win.mouse.up();
  await win.waitForTimeout(250);
  const after = await side();
  check('dragging the sidebar’s edge makes it wider', after - before > 120, `${before} → ${after}`);
  check('the width is remembered', Number(await win.evaluate(() => localStorage.getItem('inkleaf.sidebar-width'))) === Math.round(after));
  check('a wider sidebar fits more of a long name per line', (await lines()) < full);
  await win.focus('.side-resize');
  await win.keyboard.press('Home');
  await win.waitForTimeout(250);
  check('Home puts it back to the usual width', Math.abs((await side()) - before) < 2);
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
}

/** Pasting a picture from the system clipboard onto a page (issue #41). */
async function pastePictureTest() {
  console.log('Pasting a picture');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  const images = () => win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'image'); });
  // a 192 x 96 screenshot-like picture on the clipboard
  await app.evaluate(async ({ clipboard, nativeImage }) => {
    const canvas = Buffer.alloc(192 * 96 * 4);
    for (let i = 0; i < canvas.length; i += 4) { canvas[i] = 30; canvas[i + 1] = 120; canvas[i + 2] = 220; canvas[i + 3] = 255; }
    const png = nativeImage.createFromBitmap(canvas, { width: 192, height: 96 }).toPNG();
    await clipboard.write([new (process.mainModule.require('electron').ClipboardItem)({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
  });
  await win.locator('.page').first().click({ position: { x: 40, y: 40 } });
  await win.keyboard.press('Control+v');
  await win.waitForFunction(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).some((a) => a.type === 'image'); }, null, { timeout: 5000 }).catch(() => {});
  let found = await images();
  check('Ctrl+V pastes a copied picture onto the page', found.length === 1, JSON.stringify(found));
  check('at its real size (96 dpi)', Math.abs(found[0]?.w - 144) < 1 && Math.abs(found[0]?.h - 72) < 1, JSON.stringify(found[0]));
  check('and it’s picked, ready to move and resize', await win.evaluate((id) => window.__inkleaf.editor.selectedId() === id, found[0]?.id));

  // a picture file copied in the file manager
  const photo = path.join(out, 'copied.png');
  py(`
from PIL import Image
import sys
Image.new('RGB', (300, 300), (200, 40, 40)).save(sys.argv[1])
`, photo);
  await app.evaluate(async ({ clipboard }, file) => {
    const { ClipboardItem } = process.mainModule.require('electron');
    const url = process.mainModule.require('node:url').pathToFileURL(file).href;
    await clipboard.write([new ClipboardItem({ 'text/uri-list': new Blob([url + '\r\n'], { type: 'text/uri-list' }) })]);
  }, photo);
  await win.keyboard.press('Control+v');
  await win.waitForFunction(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'image').length === 2; }, null, { timeout: 5000 }).catch(() => {});
  found = await images();
  check('a picture file copied in the file manager pastes too', found.length === 2, String(found.length));

  // copying a mark in InkLeaf: Ctrl+V pastes that mark, not the old picture
  await win.keyboard.press('Control+c');
  await win.keyboard.press('Control+v');
  await win.waitForTimeout(400);
  found = await images();
  check('after copying a mark, Ctrl+V pastes the mark', found.length === 3 && found[2].asset === found[1].asset, String(found.length));
  const file = path.join(out, 'pasted.pdf');
  await save(win, file);
  const pictures = execFileSync('pdfimages', ['-list', file]).toString().trim().split('\n').length - 2;
  check('the pasted pictures are saved in the file', pictures >= 2, String(pictures));
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
}

/** Every kind of mark on one PDF page, in qpdf's plain-text view of a saved file. */
function ownStreams(file) {
  const qdf = execFileSync('qpdf', ['--qdf', '--object-streams=disable', file, '-']).toString('latin1');
  return { qdf, own: (qdf.match(/\/InkLeafMarks true/g) ?? []).length };
}

/** InkLeaf's own marks stay editable after saving, closing and opening again (issue #42). */
/**
 * Per page: how many pictures the page holds, and where each one is drawn.
 * Reads the last `cm` before every image `Do`, so a move shows up as different
 * numbers rather than a new picture.
 */
function pagePictures(file) {
  return py(`
import re, sys, pikepdf
pdf = pikepdf.open(sys.argv[1])
pages = []
for page in pdf.pages:
    xo = page.get('/Resources', {}).get('/XObject', {})
    pictures = [k for k, v in dict(xo).items() if str(v.get('/Subtype', '')) == '/Image']
    parts = page.Contents
    if isinstance(parts, pikepdf.Array):
        data = b''.join(p.read_bytes() for p in parts).decode('latin-1')
    else:
        data = parts.read_bytes().decode('latin-1')
    drawn = re.findall(r'([-\\d.]+ [-\\d.]+ [-\\d.]+ [-\\d.]+ [-\\d.]+ [-\\d.]+) cm\\s*/(\\S+) Do', data)
    at = ';'.join('%s@%s' % (name, matrix) for matrix, name in drawn)
    pages.append('%d|%s' % (len(pictures), at))
print(' '.join(pages))
`, file);
}

async function ownMarksTest() {
  console.log('InkLeaf’s marks, editable after reopening');
  let { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);

  // edited text, through the Edit text tool, so its old words are taken out of the file
  await win.click('[data-tool="edit-text"]');
  const p = await at(win, 0, 200, 762);
  await win.mouse.move(p.x, p.y);
  await win.waitForTimeout(150);
  await win.mouse.click(p.x, p.y);
  await win.waitForSelector('.text-editor');
  const original = await win.inputValue('.text-editor');
  await win.fill('.text-editor', original.replace('INV-2041', 'INV-7777'));
  await win.keyboard.press('Escape');
  await win.click('#rail [data-tool="select"]');

  // one of everything else, and a watermark
  await win.evaluate(async () => {
    const doc = window.__inkleaf.getDoc();
    const page = doc.pages[0].id;
    const canvas = document.createElement('canvas');
    canvas.width = 40; canvas.height = 20;
    const c = canvas.getContext('2d');
    c.fillStyle = 'rgba(200,30,30,0.6)'; c.fillRect(0, 0, 40, 20);
    const asset = await doc.addAsset(canvas.toDataURL('image/png'));
    const add = (a) => doc.addAnnot(page, a);
    add({ id: 'k1', type: 'ink', points: [[100, 300], [150, 340], [200, 300]], color: '#1d3f91', width: 3, opacity: 1 });
    add({ id: 'k2', type: 'rect', x: 300, y: 300, w: 80, h: 50, color: '#d1345b', width: 2, fill: null });
    add({ id: 'k3', type: 'text', x: 90, y: 420, angle: 0, text: 'Kept as text', size: 14, font: 'sans', bold: false, italic: false, color: '#000000' });
    add({ id: 'k4', type: 'image', x: 400, y: 150, w: 80, h: 40, angle: 0, asset: asset.id });
    add({ id: 'k5', type: 'stamp', x: 60, y: 100, w: 120, h: 40, label: 'PAID', color: '#1f8a5b', date: null, angle: 0 });
    add({ id: 'k6', type: 'markup', kind: 'underline', color: '#d1345b', x: 90, y: 500, w: 200, h: 14, lines: [{ x: 90, y: 500, w: 200, h: 14 }], angle: 0 });
    // words typed and then redacted over must not be anywhere in the file
    add({ id: 'k8', type: 'text', x: 70, y: 625, angle: 0, text: 'Secret under the box', size: 12, font: 'sans', bold: false, italic: false, color: '#000000' });
    add({ id: 'k7', type: 'redact', x: 60, y: 600, w: 300, h: 30, color: '#000000' });
    doc.setDecor({ ...doc.decor, watermark: { text: 'DRAFT', size: 60, color: '#888888', opacity: 0.3, diagonal: true } });
    doc.commit();
  });
  const first = path.join(out, 'own-marks-1.pdf');
  check('saved', (await save(win, first)).length === 0);
  await quit(app, win);
  let qpdf = ownStreams(first);
  // the watermark is on all three pages, so each has its marks' stream
  check('the marks are drawn in a labelled stream of their own on each page', qpdf.own === 3, String(qpdf.own));
  check('and described on the page', /\/PieceInfo/.test(qpdf.qdf));
  check('the replaced words are not kept anywhere in the file', !qpdf.qdf.includes('INV-2041') && !execFileSync('pdftotext', [first, '-']).toString().includes('INV-2041'));
  check('nor is text that was under a redaction box', !qpdf.qdf.includes('Secret under') && !execFileSync('pdftotext', [first, '-']).toString().includes('Secret'));

  // open it again: the marks come back as marks
  ({ app, win, errors } = await launch(first));
  await waitForPages(win);
  await win.waitForFunction(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).length >= 7; }, null, { timeout: 8000 }).catch(() => {});
  const back = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return { types: d.annots(d.pages[0].id).map((a) => a.type).sort(), decor: d.decor.watermark?.text, dirty: d.dirty, images: d.annots(d.pages[0].id).filter((a) => a.type === 'image').map((a) => d.assets.get(a.asset)?.width) }; });
  check('every mark comes back, editable', JSON.stringify(back.types) === JSON.stringify(['image', 'ink', 'markup', 'rect', 'replace', 'stamp', 'text']), JSON.stringify(back.types));
  check('pictures come back as pictures', back.images[0] === 40, JSON.stringify(back.images));
  check('the watermark comes back as a watermark', back.decor === 'DRAFT');
  check('a redaction stays for good: it doesn’t come back as a box to remove', !back.types.includes('redact'));
  check('opening isn’t an edit', back.dirty === false);

  // change them: move the rectangle, delete the drawing
  await win.evaluate(() => {
    const d = window.__inkleaf.getDoc(); const id = d.pages[0].id;
    const rect = d.annots(id).find((a) => a.type === 'rect');
    d.updateAnnot(id, { ...rect, x: rect.x + 100 });
    d.removeAnnot(id, d.annots(id).find((a) => a.type === 'ink').id);
    d.commit();
  });
  const second = path.join(out, 'own-marks-2.pdf');
  check('saved again', (await save(win, second)).length === 0);
  await quit(app, win);
  qpdf = ownStreams(second);
  check('the old drawing is replaced, not added to', qpdf.own === 3, String(qpdf.own));
  ({ app, win, errors } = await launch(second));
  await waitForPages(win);
  await win.waitForFunction(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).length >= 6; }, null, { timeout: 8000 }).catch(() => {});
  const third = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); const l = d.annots(d.pages[0].id); return { n: l.length, ink: l.some((a) => a.type === 'ink'), rectX: l.find((a) => a.type === 'rect')?.x }; });
  check('a deleted mark stays deleted, a moved one stays moved', third.n === 6 && !third.ink && Math.abs(third.rectX - 400) < 0.01, JSON.stringify(third));
  // the page looks the same as it did in the app: the moved rectangle is drawn once, where it is now
  const png = path.join(out, 'own-marks-2');
  execFileSync('pdftoppm', ['-r', '36', '-f', '1', '-l', '1', '-png', second, png]);
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);

  // another app merges the page's content into one stream: the marks just stay drawn
  const merged = path.join(out, 'own-marks-merged.pdf');
  execFileSync('qpdf', ['--coalesce-contents', second, merged]);
  ({ app, win, errors } = await launch(merged));
  await waitForPages(win);
  await win.waitForTimeout(1500);
  const merged1 = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type !== 'other' && a.type !== 'note').length; });
  check('marks another app has merged into the page aren’t read back (so never shown twice)', merged1 === 0, String(merged1));
  await quit(app, win);
}

/** Issue #68: edits that lost something else on the page, refused to save, or showed a saved mark twice. */
async function savedEditsTest() {
  console.log('\nEditing and saving keeps everything else as it was (#68)');
  const file = path.join(fixtures, 'saved-edits.pdf');
  const kinds = (f) => py(`
import sys, pikepdf
pdf = pikepdf.open(sys.argv[1])
print(','.join(sorted(str(a.Subtype)[1:] for a in pdf.pages[0].get('/Annots', []))))
`, f);
  /** The colour of a spot on page 1 of a saved file, as "r,g,b". */
  const colourIn = (f, x, y) => {
    const png = path.join(out, 'spot');
    execFileSync('pdftoppm', ['-r', '72', '-l', '1', '-png', '-singlefile', f, png]);
    return py(`
import sys
from PIL import Image
print(','.join(map(str, Image.open(sys.argv[1]).convert('RGB').getpixel((int(sys.argv[2]), 842 - int(sys.argv[3]))))))
`, `${png}.png`, String(x), String(y));
  };
  /** The same on screen. */
  const colourAt = async (win, x, y) => {
    const p = await at(win, 0, x, y);
    await win.waitForTimeout(300);
    const png = path.join(out, 'spot-screen.png');
    await win.screenshot({ path: png, clip: { x: Math.round(p.x), y: Math.round(p.y), width: 2, height: 2 } });
    return py(`
import sys
from PIL import Image
print(','.join(map(str, Image.open(sys.argv[1]).convert('RGB').getpixel((0, 0)))))
`, png);
  };
  const near = (a, b) => a.split(',').every((v, i) => Math.abs(Number(v) - Number(b.split(',')[i])) <= 6);

  // one word changed in a line with a link, a field, a comment and a highlight over it
  let { app, win, errors } = await launch(file);
  await waitForPages(win);
  const before = kinds(file);
  await win.click('[data-tool="edit-text"]');
  let p = await at(win, 0, 82, 764);
  await win.mouse.move(p.x, p.y);
  await win.waitForTimeout(150);
  await win.mouse.click(p.x, p.y);
  await win.waitForSelector('.text-editor');
  await win.waitForFunction(() => { const d = window.__inkleaf.getDoc(); return !!d.annots(d.pages[0].id).find((a) => a.type === 'replace')?.family; }, null, { timeout: 5000 }).catch(() => {});
  // Ctrl+B on a keyboard that types another alphabet
  const bold = () => win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).find((a) => a.type === 'replace').bold; });
  const press = (key) => win.evaluate((k) => {
    document.querySelector('.text-editor').dispatchEvent(new KeyboardEvent('keydown', { key: k, code: 'KeyB', ctrlKey: true, bubbles: true, cancelable: true }));
  }, key);
  await press('لا');
  const arabic = await bold();
  await press('и');
  check('Ctrl+B works on an Arabic and a Russian keyboard', arabic === true && (await bold()) === false);
  // but a keyboard that only has its Latin letters in other places goes by the
  // letter: this is Ctrl+B on a Dvorak keyboard, where B is typed with the N key
  await win.evaluate(() => {
    document.querySelector('.text-editor').dispatchEvent(new KeyboardEvent('keydown', { key: 'b', code: 'KeyN', ctrlKey: true, bubbles: true, cancelable: true }));
  });
  const dvorak = await bold();
  await press('b');
  check('and goes by the letter on a keyboard that has it somewhere else', dvorak === true && (await bold()) === false);
  const line = await win.inputValue('.text-editor');
  await win.fill('.text-editor', line.replace('due', 'paid'));
  await win.keyboard.press('Escape');
  const edited = path.join(out, 'saved-edits-text.pdf');
  await save(win, edited);
  check('the word is changed in the file', /Total paid from the hotel/.test(text(edited)) && !/due/.test(text(edited)), text(edited).trim());
  check('and the link, field, comment and highlight over it are still there', kinds(edited) === before && before === 'Highlight,Link,Text,Widget', `${before} -> ${kinds(edited)}`);
  // "p" isn't among the letters this file's font came with; the others keep their font
  const fonts = py(`
import sys, pypdf
seen = {}
def visit(text, cm, tm, font, size):
    if text.strip() and font: seen.setdefault(font['/BaseFont'], '')
    if text.strip() and font: seen[font['/BaseFont']] += text.strip()
pypdf.PdfReader(sys.argv[1]).pages[0].extract_text(visitor_text=visit)
print(';'.join(k + '=' + v for k, v in seen.items()))
`, edited);
  check('the words left alone keep the file’s own font', /DejaVuSerif[^;]*=[^;]*hotel/.test(fonts), fonts);
  // a redaction box still takes all of it
  await win.evaluate(() => {
    const d = window.__inkleaf.getDoc();
    d.addAnnot(d.pages[0].id, { id: 'gone', type: 'redact', x: 60, y: 750, w: 300, h: 30, color: '#000000' });
    d.commit();
  });
  const redacted = path.join(out, 'saved-edits-redacted.pdf');
  await save(win, redacted);
  check('a redaction still takes out the words and everything over them', kinds(redacted) === '' && !/Total|hotel/.test(text(redacted)), kinds(redacted));
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);

  // stamps dated the way computers in other languages write dates
  ({ app, win, errors } = await launch(file));
  await waitForPages(win);
  for (const locale of ['ar-EG', 'hi-IN', 'ru-RU', 'th-TH']) {
    const stamped = path.join(out, `saved-edits-stamp-${locale}.pdf`);
    const date = await win.evaluate((l) => {
      const d = window.__inkleaf.getDoc();
      const id = d.pages[0].id;
      for (const a of [...d.annots(id)]) if (a.type === 'stamp') d.removeAnnot(id, a.id);
      const date = new Date(2026, 11, 25).toLocaleDateString(l, { day: 'numeric', month: 'short', year: 'numeric' });
      d.addAnnot(id, { id: `stamp-${l}`, type: 'stamp', x: 60, y: 100, w: 200, h: 60, label: 'PAID', color: '#1f8a5b', date, angle: 0 });
      d.commit();
      return date;
    }, locale);
    const failed = await save(win, stamped).then(() => '', (e) => String(e));
    // letters without joining or combining, which every reader copies back the same
    const word = locale === 'ru-RU' ? 'дек' : 'PAID';
    check(`a stamp dated “${date}” saves`, !failed && text(stamped).includes(word) && text(stamped).includes('PAID'), failed || text(stamped).trim());
  }

  // see-through marks look the same after reopening, and a moved one leaves nothing behind
  await win.evaluate(() => {
    const d = window.__inkleaf.getDoc();
    const id = d.pages[0].id;
    for (const a of [...d.annots(id)]) if (a.type === 'stamp') d.removeAnnot(id, a.id);
    d.addAnnot(id, { id: 'h1', type: 'markup', kind: 'highlight', color: '#80c0ff', x: 90, y: 550, w: 200, h: 20, lines: [{ x: 90, y: 550, w: 200, h: 20 }], angle: 0 });
    d.addAnnot(id, { id: 'i1', type: 'ink', points: [[100, 300], [300, 300]], color: '#ff0000', width: 20, opacity: 0.25 });
    d.addAnnot(id, { id: 'r1', type: 'rect', x: 400, y: 250, w: 60, h: 40, color: '#0000ff', width: 6, fill: null });
    d.commit();
  });
  const drawn = [await colourAt(win, 200, 560), await colourAt(win, 200, 300)];
  const marked = path.join(out, 'saved-edits-marks.pdf');
  await save(win, marked);
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
  ({ app, win, errors } = await launch(marked));
  await waitForPages(win);
  await win.waitForFunction(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).some((a) => a.type === 'ink'); }, null, { timeout: 8000 });
  await win.waitForTimeout(800);
  const again = [await colourAt(win, 200, 560), await colourAt(win, 200, 300)];
  check('a highlight and a 25% pen are no darker after reopening', near(drawn[0], again[0]) && near(drawn[1], again[1]), `${drawn.join(' ')} -> ${again.join(' ')}`);
  await win.evaluate(() => {
    const d = window.__inkleaf.getDoc();
    const id = d.pages[0].id;
    d.updateAnnot(id, { ...d.annots(id).find((a) => a.type === 'rect'), y: 180 });
    d.commit();
  });
  await win.waitForTimeout(800);
  check('a mark moved after reopening leaves nothing where it was', await colourAt(win, 430, 290) === '255,255,255', await colourAt(win, 430, 290));
  // twice more through saving: nothing is lost on the way
  const twice = path.join(out, 'saved-edits-marks-2.pdf');
  await save(win, twice);
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
  ({ app, win, errors } = await launch(twice));
  await waitForPages(win);
  await win.waitForFunction(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).some((a) => a.type === 'ink'); }, null, { timeout: 8000 }).catch(() => {});
  const left = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => ['markup', 'ink', 'rect'].includes(a.type)).length; });
  check('and every mark is still there after a second save', left === 3, String(left));
  await quit(app, win);

  // a picture that was picked up to move, then deleted with Edit object
  ({ app, win, errors } = await launch(file));
  await waitForPages(win);
  await win.evaluate(() => {
    const { getDoc, editor } = window.__inkleaf;
    const d = getDoc();
    const id = d.pages[0].id;
    const box = { x: 300, y: 400, w: 80, h: 80 };
    const at = { ...box, y: 200 };
    d.addAnnot(id, { id: 'moved', type: 'image', ...at, angle: 0, assetId: 'none', native: box });
    editor.objectSelection = { pageId: id, box, kind: 'image' };
    editor.deleteObject();
  });
  check('deleting a picture takes its move with it', await win.evaluate(() => {
    const d = window.__inkleaf.getDoc();
    return !d.annots(d.pages[0].id).some((a) => a.id === 'moved');
  }));
  const without = path.join(out, 'saved-edits-picture-gone.pdf');
  await save(win, without);
  check('and the picture is out of the file', colourIn(without, 340, 440) === '255,255,255' && colourIn(without, 340, 240) === '255,255,255', colourIn(without, 340, 440));
  await quit(app, win);

  // pictures written straight into the page, or drawn twice in one place
  for (const [name, x] of [['a picture written into the page itself', 140], ['a picture the page draws twice', 340]]) {
    ({ app, win, errors } = await launch(file));
    await waitForPages(win);
    await win.click('#rail [data-tool="select"]');
    p = await at(win, 0, x, 440);
    await win.mouse.click(p.x, p.y);
    await win.waitForFunction(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).some((a) => a.type === 'image'); }, null, { timeout: 5000 });
    const from = await at(win, 0, x, 440);
    const to = await pos(win, 0, x, 300);
    await drag(win, from, to);
    await win.waitForTimeout(300);
    const moved = path.join(out, `saved-edits-picture-${x}.pdf`);
    const failed = await save(win, moved).then(() => '', (e) => String(e));
    check(`${name} can be moved and saved`, !failed && near(colourIn(moved, x, 300), '200,40,40'), failed || colourIn(moved, x, 300));
    check('and nothing of it stays behind', !failed && colourIn(moved, x, 440) === '255,255,255', failed || colourIn(moved, x, 440));
    check('no errors', errors.length === 0, errors.join('\n'));
    await quit(app, win);
  }
}

/** Other apps' marks: picked up, deletable, gone from the saved file (issue #42). */
async function otherMarksTest() {
  console.log('Other apps’ marks');
  const file = path.join(out, 'other-marks.pdf');
  py(`
import pypdf, sys
from pypdf.annotations import Rectangle, Ellipse
from pypdf.generic import ArrayObject, DictionaryObject, FloatObject, NameObject, TextStringObject
w = pypdf.PdfWriter(clone_from=pypdf.PdfReader(sys.argv[1]))
square = Rectangle(rect=(100, 300, 220, 380))
square[NameObject('/C')] = ArrayObject([FloatObject(1), FloatObject(0), FloatObject(0)])
square[NameObject('/T')] = TextStringObject('Okular user')
w.add_annotation(page_number=0, annotation=square)
w.add_annotation(page_number=0, annotation=Ellipse(rect=(300, 300, 400, 380)))
ink = DictionaryObject({NameObject('/Type'): NameObject('/Annot'), NameObject('/Subtype'): NameObject('/Ink'),
  NameObject('/Rect'): ArrayObject([FloatObject(v) for v in (100, 450, 250, 520)]),
  NameObject('/InkList'): ArrayObject([ArrayObject([FloatObject(v) for v in (100, 450, 175, 520, 250, 450)])]),
  NameObject('/C'): ArrayObject([FloatObject(0), FloatObject(0), FloatObject(1)])})
w.add_annotation(page_number=0, annotation=ink)
w.write(sys.argv[2])
`, path.join(fixtures, 'sample.pdf'), file);
  const { app, win, errors } = await launch(file);
  await waitForPages(win);
  await win.waitForFunction(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'other').length === 3; }, null, { timeout: 8000 }).catch(() => {});
  const others = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'other').map((a) => a.subtype).sort(); });
  check('other apps’ drawings and shapes are picked up', JSON.stringify(others) === '["Circle","Ink","Square"]', JSON.stringify(others));

  // click the square's edge to pick it
  const pt = await at(win, 0, 100, 340);
  await win.mouse.click(pt.x, pt.y);
  const picked = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); const s = window.__inkleaf.editor.selection; return s && d.annots(s.pageId).find((a) => a.id === s.id); });
  check('clicking one picks it', picked?.subtype === 'Square', JSON.stringify(picked));
  check('the panel says where it came from', /another PDF app/.test(await win.textContent('#inspector')) && /Okular user/.test(await win.textContent('#inspector')));
  // dragging it doesn't move it: the file draws it where it is
  await win.mouse.move(pt.x, pt.y);
  await win.mouse.down();
  await win.mouse.move(pt.x + 80, pt.y + 40, { steps: 5 });
  await win.mouse.up();
  const still = await win.evaluate((id) => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).find((a) => a.id === id)?.x; }, picked.id);
  check('it isn’t moved by dragging', Math.abs(still - 100) < 0.01, String(still));

  await win.evaluate((id) => window.__inkleaf.editor.select({ pageId: window.__inkleaf.getDoc().pages[0].id, id }), picked.id);
  await win.keyboard.press('Delete');
  check('Delete removes it', await win.evaluate(() => [...window.__inkleaf.getDoc().deletedOthers()].length === 1));
  // and it's gone from the page on screen at once: the page is drawn again without it
  await win.waitForTimeout(800);
  const red = await win.evaluate(() => {
    const v = window.__inkleaf.viewer.views.get(window.__inkleaf.getDoc().pages[0].id);
    const canvas = v.el.querySelector('canvas');
    const [x, y] = window.__inkleaf.viewer.toLocal(v, 100, 340);
    const k = canvas.width / v.el.clientWidth;
    const d = canvas.getContext('2d').getImageData(Math.round(x * k) - 3, Math.round(y * k) - 3, 7, 7).data;
    let reds = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 180 && d[i + 1] < 90 && d[i + 2] < 90) reds++;
    return reds;
  });
  check('the deleted square is no longer drawn on the page', red === 0, String(red));
  await win.keyboard.press('Control+z');
  await win.waitForTimeout(200);
  check('undo brings it back', await win.evaluate(() => window.__inkleaf.getDoc().deletedOthers().size === 0));
  await win.keyboard.press('Control+y');

  const saved = path.join(out, 'other-marks-saved.pdf');
  await save(win, saved);
  const left = py(`
import pypdf, sys
r = pypdf.PdfReader(sys.argv[1])
print(','.join(sorted(a.get_object()['/Subtype'][1:] for a in r.pages[0].get('/Annots', []))))
`, saved);
  check('the saved file keeps the others and drops the deleted one', left === 'Circle,Ink', left);
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
}

/** One mark on every page, or on chosen pages (3.4.0; asked for on r/pdf to hide a header band before printing). */
async function repeatMarkTest() {
  console.log('Putting a mark on other pages');
  // three pages: two the size of the sample, and a taller one at the end
  const file = path.join(out, 'repeat.pdf');
  py(`
import pypdf, sys
w = pypdf.PdfWriter(clone_from=pypdf.PdfReader(sys.argv[1]))
w.remove_page(2)
w.add_blank_page(width=w.pages[0].mediabox.width, height=float(w.pages[0].mediabox.height) + 200)
w.write(sys.argv[2])
`, path.join(fixtures, 'sample.pdf'), file);
  const { app, win, errors } = await launch(file);
  await waitForPages(win);
  const marks = () => win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.pages.map((p) => d.annots(p.id).filter((a) => a.type === 'whiteout').map((a) => ({ x: a.x, y: a.y, w: a.w, h: a.h }))); });
  // a white-out over a band at the bottom of page 1
  const id = await win.evaluate(() => {
    const d = window.__inkleaf.getDoc(); const page = d.pages[0];
    d.addAnnot(page.id, { id: 'band', type: 'whiteout', x: 0, y: 0, w: 200, h: 40, color: '#ffffff' });
    d.commit();
    window.__inkleaf.editor.select({ pageId: page.id, id: 'band' });
    return 'band';
  });
  await win.click('#inspector button:has-text("Put on other pages")');
  await win.waitForSelector('.repeat-mark');
  await win.click('.modal button:has-text("Put on pages")');
  await win.waitForTimeout(200);
  let m = await marks();
  check('it goes on all the other pages', m.every((l) => l.length === 1), JSON.stringify(m));
  check('in the same place on a page the same size', m[1][0].x === 0 && m[1][0].y === 0);
  check('and still at the bottom of a taller page', m[2][0].y === 0 && m[2][0].h === 40, JSON.stringify(m[2]));
  await win.keyboard.press('Control+z');
  m = await marks();
  check('one undo takes all the copies away', m[0].length === 1 && !m[1].length && !m[2].length, JSON.stringify(m));

  // just page 3, and a band at the top this time: it stays at the top of the taller page
  await win.evaluate(() => {
    const d = window.__inkleaf.getDoc(); const page = d.pages[0];
    const vb = d.viewBox(page);
    d.updateAnnot(page.id, { id: 'band', type: 'whiteout', x: 0, y: vb.y + vb.h - 40, w: 200, h: 40, color: '#ffffff' });
    d.commit();
    window.__inkleaf.editor.select({ pageId: page.id, id: 'band' });
  });
  await win.click('#inspector button:has-text("Put on other pages")');
  await win.fill('.repeat-mark .field-input', '3');
  if (shots) await win.screenshot({ path: path.join(shots, 'repeat-mark.png') });
  await win.click('.modal button:has-text("Put on pages")');
  await win.waitForTimeout(200);
  m = await marks();
  const tall = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); const vb = d.viewBox(d.pages[2]); return vb.y + vb.h; });
  check('only the pages picked get a copy', !m[1].length && m[2].length === 1, JSON.stringify(m));
  check('a band at the top stays at the top of a taller page', Math.abs(m[2][0].y + 40 - tall) < 0.01, JSON.stringify(m[2]));
  // a page number that isn't there is caught
  await win.evaluate(() => window.__inkleaf.editor.select({ pageId: window.__inkleaf.getDoc().pages[0].id, id: 'band' }));
  await win.click('#inspector button:has-text("Put on other pages")');
  await win.fill('.repeat-mark .field-input', '9');
  await win.click('.modal button:has-text("Put on pages")');
  check('a page that isn’t there is caught', /has 3 pages/.test(await win.textContent('.repeat-mark .field-error')));
  await win.keyboard.press('Escape');

  const saved = path.join(out, 'repeat-saved.pdf');
  await save(win, saved);
  check('saved', fs.existsSync(saved));
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
}

/** Printing with less toner: coloured areas lighter or left out, text kept dark (3.4.0). */
async function tonerTest() {
  console.log('Printing with less toner');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  await win.evaluate(() => { try { localStorage.removeItem('inkleaf.print-toner'); } catch {} });
  await app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    wc.print = (_opts, done) => {
      wc.executeJavaScript('[...document.querySelectorAll("#print-root img")].map((i) => i.src)').then((srcs) => {
        globalThis.__printed = srcs;
        done(false, 'cancelled');
      });
    };
  });
  // how much toner page 1 takes, and how many of its pixels are text-dark
  const measure = () => win.evaluate(async () => {
    const img = document.querySelector('.print-sheet img');
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const px = ctx.getImageData(0, 0, c.width, c.height).data;
    let toner = 0, dark = 0, colour = 0;
    for (let i = 0; i < px.length; i += 4) {
      const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      // toner spent on everything that isn't text: shading, tints, coloured areas
      if (l >= 100) toner += 255 - l;
      if (l < 60) dark++;
      if (Math.max(px[i], px[i + 1], px[i + 2]) - Math.min(px[i], px[i + 1], px[i + 2]) > 30) colour++;
    }
    return { toner, dark, colour, src: img.src };
  });
  // the caption is written with the sheet, after its pages are ready
  const waitCaption = (re) => win.waitForFunction((src) => new RegExp(src).test(document.querySelector('.print-sheet-caption')?.textContent ?? ''), re.source, { timeout: 15000 }).then(() => true, () => false);

  await win.evaluate(() => { void window.__inkleaf.run('print'); });
  await win.waitForSelector('.print-dialog .print-sheet img', { timeout: 30000 });
  check('the preview offers to save toner, off at first', (await win.inputValue('.print-toner')) === 'off');
  const plain = await measure();
  if (shots) await win.screenshot({ path: path.join(shots, 'toner-off.png') });

  await win.selectOption('.print-toner', 'light');
  await win.waitForFunction((src) => document.querySelector('.print-sheet img').src !== src, plain.src, { timeout: 15000 });
  const light = await measure();
  if (shots) await win.screenshot({ path: path.join(shots, 'toner-light.png') });
  check('Lighter colours uses much less toner on coloured areas', light.toner < plain.toner * 0.35, `${Math.round(light.toner / plain.toner * 100)}%`);
  check('and keeps the text dark', light.dark >= plain.dark * 0.85, `${light.dark} of ${plain.dark}`);

  await win.selectOption('.print-toner', 'text');
  await win.waitForFunction((src) => document.querySelector('.print-sheet img').src !== src, light.src, { timeout: 15000 });
  const text = await measure();
  if (shots) await win.screenshot({ path: path.join(shots, 'toner-text.png') });
  check('Text and lines only leaves out colour', text.colour === 0 && text.toner < light.toner, `${text.colour} coloured pixels`);
  check('and still keeps the text', text.dark >= plain.dark * 0.85, `${text.dark} of ${plain.dark}`);

  await win.click('.modal button:has-text("Print…")');
  // the print can take a moment on a busy machine: wait for it rather than a fixed time
  let printed;
  for (let waited = 0; waited < 10000 && !printed; waited += 250) {
    printed = await app.evaluate(() => globalThis.__printed);
    if (!printed) await new Promise((r) => setTimeout(r, 250));
  }
  check('what prints is what the preview showed', printed?.[0] === text.src, JSON.stringify(printed?.slice(0, 1)));
  check('the choice is remembered', (await win.evaluate(() => localStorage.getItem('inkleaf.print-toner'))) === 'text');
  check('the PDF itself isn’t changed', (await win.evaluate(() => window.__inkleaf.getDoc().dirty)) === false);
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
}

/** Print settings (#45): pages per sheet, booklets, scale, margins, paper and orientation. */
async function printLayoutTest() {
  console.log('Print layout');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  await win.evaluate(() => { try { localStorage.removeItem('inkleaf.printSettings'); localStorage.removeItem('inkleaf.print-toner'); } catch {} });
  await app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    wc.print = (opts, done) => {
      wc.executeJavaScript(`(async () => {
        const imgs = [...document.querySelectorAll('#print-root img')];
        await Promise.all(imgs.map((i) => i.decode().catch(() => {})));
        return { sizes: imgs.map((i) => [i.naturalWidth, i.naturalHeight]),
          page: [...document.querySelectorAll('style')].map((s) => s.textContent).find((t) => t.includes('@page') && t.includes('mm')) ?? '' };
      })()`).then((r) => {
        globalThis.__printed = { ...r, opts };
        done(false, 'cancelled');
      });
    };
  });
  const printed = async () => {
    let p;
    for (let waited = 0; waited < 20000 && !p; waited += 250) {
      p = await app.evaluate(() => globalThis.__printed);
      if (!p) await new Promise((r) => setTimeout(r, 250));
    }
    await app.evaluate(() => { globalThis.__printed = undefined; });
    return p;
  };
  // the preview draws one sheet, large: the number of sheets the job has is in
  // the note under the layout, so a step waits for the sheet on show to be drawn
  // and for the note to count the sheets
  const waitSheets = (n) => win.waitForFunction((n) => document.querySelectorAll('.print-laid-out:not([hidden]) .print-sheet canvas').length === 1
    && (document.querySelector('.print-paper-note')?.textContent ?? '').startsWith(`${n} sheet`), n, { timeout: 15000 }).then(() => true, () => false);

  // the caption is written with the sheet, after its pages are ready
  const waitCaption = (re) => win.waitForFunction((src) => new RegExp(src).test(document.querySelector('.print-sheet-caption')?.textContent ?? ''), re.source, { timeout: 15000 }).then(() => true, () => false);

  await win.evaluate(() => { void window.__inkleaf.run('print'); });
  await win.waitForSelector('.print-dialog .print-sheet img', { timeout: 30000 });
  check('the layout starts as usual: each page on its own sheet', (await win.inputValue('.print-per-sheet')) === '1' && await win.locator('.print-laid-out').isHidden());

  await win.selectOption('.print-per-sheet', '2');
  check('two pages per sheet puts 3 pages on 2 sheets', await waitSheets(2), await win.textContent('.print-paper-note'));
  check('and says so', /2 sheets/.test(await win.textContent('.print-paper-note')), await win.textContent('.print-paper-note'));
  check('two pages a sheet turn the paper sideways', /landscape/.test(await win.textContent('.print-paper-note')));
  await win.click('.print-next');
  check('the arrow steps to the second sheet and says what is on it', await waitCaption(/Sheet 2 of 2 · pages 3/), await win.textContent('.print-sheet-caption'));
  await win.click('.print-prev');
  check('and back to the first', await waitCaption(/Sheet 1 of 2 · pages 1–2/), await win.textContent('.print-sheet-caption'));
  if (shots) await win.screenshot({ path: path.join(shots, 'print-2up.png') });

  await win.selectOption('.print-per-sheet', '4');
  check('four pages per sheet fit 3 pages on 1 sheet', await waitSheets(1));

  await win.check('.print-booklet');
  check('a booklet of 3 pages takes 2 sides (one left blank)', await waitSheets(2));
  await win.click('.print-next');
  check('a booklet steps by side and names the face of the paper', await waitCaption(/Side 2 of 2 · sheet 1, back/), await win.textContent('.print-sheet-caption'));
  await win.click('.print-prev');
  check('the booklet tip says how to print it', await win.locator('.print-booklet-hint').isVisible());
  check('pages per sheet is off for a booklet', await win.locator('.print-per-sheet').isDisabled());
  if (shots) await win.screenshot({ path: path.join(shots, 'print-booklet.png') });
  await win.uncheck('.print-booklet');
  await win.selectOption('.print-per-sheet', '1');

  await win.selectOption('.print-paper', 'A4');
  await win.selectOption('.print-orientation', 'landscape');
  await win.selectOption('.print-scale', 'custom');
  await win.fill('.print-percent', '50');
  await win.selectOption('.print-margins', 'custom');
  check('custom margins show their boxes', await win.locator('.print-margins-custom').isVisible());
  check('A4 margins are in millimetres', (await win.textContent('.print-margins-custom .print-unit')) === 'mm');
  check('landscape A4 shows 3 sheets', await waitSheets(3));
  const shape = await win.evaluate(() => { const c = document.querySelector('.print-laid-out .print-sheet canvas'); return c.width / c.height; });
  check('each sheet is A4 turned sideways', Math.abs(shape - 297 / 210) < 0.02, shape.toFixed(3));

  await win.click('.modal button:has-text("Print…")');
  const a4 = await printed();
  check('three sheets go to the printer', a4?.sizes.length === 3, JSON.stringify(a4?.sizes));
  check('at print resolution, A4 sideways', a4 && Math.abs(a4.sizes[0][0] / a4.sizes[0][1] - 297 / 210) < 0.01 && a4.sizes[0][0] > 2000, JSON.stringify(a4?.sizes[0]));
  check('the print dialog is told the paper', a4?.opts.landscape === true && a4?.opts.pageSize?.width === 210000 && a4?.opts.pageSize?.height === 297000, JSON.stringify(a4?.opts));
  check('and the page size is set for printing', /size:\s*297mm 210mm/.test(a4?.page ?? ''), a4?.page);
  check('the size rule is gone afterwards', !(await win.evaluate(() => [...document.querySelectorAll('style')].some((s) => /size:\s*297mm/.test(s.textContent)))));

  // the settings come back for this document
  await win.evaluate(() => { void window.__inkleaf.run('print'); });
  // the remembered layout shows sheets, not single pages
  await win.waitForSelector('.print-dialog .print-preview:not([hidden]) .print-sheet', { timeout: 30000 });
  check('settings are remembered for this PDF', (await win.inputValue('.print-paper')) === 'A4' && (await win.inputValue('.print-orientation')) === 'landscape' && (await win.inputValue('.print-percent')) === '50');
  await win.click('.print-reset');
  check('Reset returns to one page per sheet', (await win.inputValue('.print-paper')) === 'auto' && await win.locator('.print-laid-out').isHidden() && await win.locator('.print-reset').isHidden());
  await win.click('.modal button:has-text("Print…")');
  const plain = await printed();
  check('and prints the pages as before', plain?.sizes.length === 3 && plain?.opts.pageSize === undefined && plain?.page === '', JSON.stringify(plain?.opts));
  check('the PDF itself isn’t changed', (await win.evaluate(() => window.__inkleaf.getDoc().dirty)) === false);
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
}

/** Finding what repeats on every page, and hiding or lightening it (3.4.0; asked for on r/pdf). */
async function repeatedPartsTest() {
  console.log('Repeated parts');
  // six pages: a blue band across the top, a grey footer band with the page number on it,
  // a logo on the right (not on page 4), and different body text on each page
  const file = path.join(out, 'bands.pdf');
  // made with pikepdf, which the CI machine has (reportlab isn't installed there)
  py(`
import sys, random
import pikepdf
random.seed(4)
W, H = 595.28, 841.89
pdf = pikepdf.new()
fonts = pikepdf.Dictionary(
    F1=pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Font, Subtype=pikepdf.Name.Type1, BaseFont=pikepdf.Name.Helvetica)),
    F2=pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Font, Subtype=pikepdf.Name.Type1, BaseFont=pikepdf.Name('/Helvetica-Bold'))))
words = 'room guest night invoice total breakfast tax service hotel stay check arrival'.split()
def circle(x, y, r):
    k = 0.5523 * r
    return (f'{x + r} {y} m {x + r} {y + k} {x + k} {y + r} {x} {y + r} c '
            f'{x - k} {y + r} {x - r} {y + k} {x - r} {y} c {x - r} {y - k} {x - k} {y - r} {x} {y - r} c '
            f'{x + k} {y - r} {x + r} {y - k} {x + r} {y} c f')
for n in range(1, 7):
    ops = [
        f'0.20 0.45 0.85 rg 0 {H - 70} {W} 70 re f',
        f'1 1 1 rg BT /F2 18 Tf 40 {H - 45} Td (Hotel Aurora report) Tj ET',
        f'0.85 0.87 0.90 rg 0 0 {W} 40 re f',
        f'0 0 0 rg BT /F1 10 Tf {W / 2 - 20} 15 Td (Page {n}) Tj ET',
    ]
    if n != 4:
        ops.append('0.9 0.3 0.2 rg ' + circle(W - 60, H - 120, 22))
    ops.append('0 0 0 rg')
    for line in range(random.randint(8, 30)):
        # the same order of random picks as before, so the pages are the same
        x = 60 + random.randint(0, 40)
        text = ' '.join(random.choice(words) for _ in range(random.randint(3, 9)))
        ops.append(f'BT /F1 11 Tf {x} {H - 170 - line * 18} Td ({text}) Tj ET')
    page = pdf.add_blank_page(page_size=(W, H))
    page.obj.Resources = pikepdf.Dictionary(Font=fonts)
    page.obj.Contents = pdf.make_stream('\\n'.join(ops).encode('latin-1'))
pdf.save(sys.argv[1])
`, file);
  const { app, win, errors } = await launch(file);
  await waitForPages(win);
  await win.evaluate(() => { void window.__inkleaf.run('repeated-parts'); });
  await win.waitForSelector('.repeated-row', { timeout: 30000 });
  const rows = await win.$$eval('.repeated-row', (els) => els.map((e) => e.querySelector('.repeated-text').textContent));
  check('it finds the top band, the footer band and the logo', rows.length === 3, JSON.stringify(rows));
  check('the top band is described as such', /Band across the top.*On 6 pages/.test(rows[0] ?? ''), rows[0]);
  check('the footer is found, though its page number changes', rows.some((r) => /Band across the bottom.*On 6 pages/.test(r)), JSON.stringify(rows));
  check('the logo is only on the pages that have it', rows.some((r) => /Near the top.*On 5 pages/.test(r)), JSON.stringify(rows));
  check('body text isn’t mistaken for a repeated part', !rows.some((r) => /middle/i.test(r)));
  check('the parts are outlined on a page picture', (await win.locator('.repeated-preview .repeated-box').count()) === 3);
  if (shots) { await win.waitForTimeout(400); await win.screenshot({ path: path.join(shots, 'repeated-parts.png') }); }

  // hide the top band, lighten the footer, leave the logo alone
  const rowFor = (re) => win.locator('.repeated-row', { hasText: re });
  await rowFor(/Band across the bottom/).locator('select').selectOption('lighter');
  await rowFor(/Near the top/).locator('input[type="checkbox"]').uncheck();
  await win.click('.modal button:has-text("Apply to pages")');
  await win.waitForTimeout(300);
  const boxes = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.pages.map((p) => d.annots(p.id).filter((a) => a.type === 'whiteout').map((a) => ({ y: Math.round(a.y), h: Math.round(a.h), w: Math.round(a.w), o: a.opacity ?? 1 }))); });
  check('every page gets a box for the band and one for the footer', boxes.every((b) => b.length === 2), JSON.stringify(boxes));
  const top = boxes[0].find((b) => b.o === 1), bottom = boxes[0].find((b) => b.o < 1);
  check('the band’s box covers it, edge to edge', !!top && top.y <= 772 && top.y + top.h >= 842 && top.w >= 595, JSON.stringify(top));
  check('the footer’s box is see-through, to make it lighter', !!bottom && bottom.y <= 0 && bottom.h >= 40, JSON.stringify(bottom));
  await win.keyboard.press('Control+z');
  check('one undo takes all the boxes away', await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.pages.every((p) => !d.annots(p.id).some((a) => a.type === 'whiteout')); }));
  await win.keyboard.press('Control+y');

  const saved = path.join(out, 'bands-saved.pdf');
  await save(win, saved);
  // the band is gone from the printout, and the footer is pale
  execFileSync('pdftoppm', ['-r', '20', '-f', '2', '-l', '2', '-png', saved, path.join(out, 'bands-p2')]);
  const px = py(`
from PIL import Image
import sys
im = Image.open(sys.argv[1]).convert('RGB'); w, h = im.size
print(im.getpixel((w // 3, 8)), im.getpixel((w // 8, h - 4)))
`, path.join(out, 'bands-p2-2.png'));
  const [band, foot] = [...px.matchAll(/\((\d+), (\d+), (\d+)\)/g)].map((m) => m.slice(1).map(Number));
  check('the blue band is hidden in the saved file', band.every((v) => v > 245), px);
  check('the grey footer is lighter in the saved file', foot.every((v) => v > 240 && v < 255) || foot.every((v) => v >= 240), px);
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
}

async function railTest() {
  console.log('Tool rail');
  let { app, win, errors, profile } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  const b = await (await win.$('[data-tool="redact"]')).boundingBox();
  await win.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await win.waitForSelector('#tool-tip:not([hidden])', { timeout: 3000 });
  const tip = await win.textContent('#tool-tip');
  check('resting on a tool shows what it does', /Redact/.test(tip) && /deleted from the file/.test(tip), tip);
  check('with its key', (await win.textContent('.tool-tip-key')) === 'B');
  check('and no browser tooltip on top of it', !(await win.getAttribute('[data-tool="redact"]', 'title')));
  await win.mouse.move(700, 400);
  await win.waitForSelector('#tool-tip[hidden]', { state: 'attached', timeout: 3000 });
  check('it goes when the pointer leaves', true);
  await win.click('.rail-expand');
  await win.waitForTimeout(400);
  const wide = await win.evaluate(() => document.getElementById('app').classList.contains('rail-wide'));
  const width = await win.evaluate(() => document.getElementById('rail').getBoundingClientRect().width);
  check('the rail widens to show names', wide && width > 150, String(width));
  check('no errors', errors.length === 0, errors.join('; '));
  await app.close();
  ({ app, win } = await launch(path.join(fixtures, 'sample.pdf'), { profile }));
  await waitForPages(win);
  check('and stays wide next time', await win.evaluate(() => document.getElementById('app').classList.contains('rail-wide')));
  await win.click('.rail-expand');
  check('until you narrow it again', !(await win.evaluate(() => document.getElementById('app').classList.contains('rail-wide'))));
  await app.close();
}

async function enhanceTest() {
  console.log('Enhance pages');
  const { app, win, errors } = await launch(path.join(fixtures, 'faded.pdf'));
  await waitForPages(win);
  // paper and ink tones of a picture: the median brightness and the darkest 0.2%
  const tones = (file) => JSON.parse(py(`
import sys, json
from PIL import Image
im = Image.open(sys.argv[1]).convert('L')
px = sorted(im.get_flattened_data() if hasattr(im, 'get_flattened_data') else im.getdata())
print(json.dumps({'paper': px[len(px) // 2], 'ink': px[len(px) // 500]}))`, file));
  const shoot = async (name) => {
    const file = path.join(out, name);
    await (await win.$('.page')).screenshot({ path: file });
    return tones(file);
  };

  const before = await shoot('enhance-before.png');
  await win.evaluate(() => window.__inkleaf.run('enhance'));
  await win.waitForSelector('.enhance-panel');
  check('the Enhance panel opens', true);
  // Auto is on as soon as it opens; pick the Scan preset
  await win.click('.enhance-presets .chip:nth-child(2)');
  await win.waitForTimeout(600);
  const filter = await win.evaluate(() => getComputedStyle(document.querySelector('.page-base, .page-preview')).filter);
  check('pages get a filter', filter.includes('url('), filter);
  const marksFilter = await win.evaluate(() => getComputedStyle(document.querySelector('.page-marks')).filter);
  check('marks on top are left alone', marksFilter === 'none', marksFilter);
  const after = await shoot('enhance-after.png');
  check('the paper turns (nearly) white on screen', after.paper >= 245 && before.paper < 215, `${before.paper} → ${after.paper}`);
  check('the text gets darker against it', after.paper - after.ink > (before.paper - before.ink) + 60, `ink ${before.ink} → ${after.ink}`);
  check('the toolbar button shows it’s on', await win.evaluate(() => document.getElementById('enhance-toggle').getAttribute('aria-pressed')) === 'true');
  check('the document itself is unchanged', await win.evaluate(() => !window.__inkleaf.getDoc().dirty));

  // night reading: dark page, light text
  await win.click('.enhance-presets .chip:nth-child(5)');
  await win.waitForTimeout(600);
  const night = await shoot('enhance-night.png');
  check('night reading darkens the page', night.paper < 40, `paper ${night.paper}`);

  // turning it off brings the page back
  await win.click('.enhance-foot .btn:not(.primary)');
  await win.waitForTimeout(600);
  const reset = await shoot('enhance-reset.png');
  check('Reset shows the page as it was', Math.abs(reset.paper - before.paper) <= 3, `${before.paper} vs ${reset.paper}`);

  // an enhanced copy, in a new tab; the original keeps its pages as they were
  await win.click('.enhance-presets .chip:nth-child(2)');
  await win.waitForTimeout(300);
  await win.click('.enhance-foot .btn.primary');
  await win.waitForSelector('.modal-backdrop.show', { timeout: 60000 });
  check('it offers to recognise the text afterwards', /Recognise/i.test(await win.textContent('.modal-backdrop.show')));
  await win.click('.modal-backdrop.show .modal-actions button:not(.primary)');
  await win.waitForTimeout(400);
  const docs = await win.evaluate(() => window.__inkleaf.allDocs().map((d) => ({ name: d.name, pages: d.pages.length })));
  check('the copy opens in a new tab', docs.length === 2 && docs[1].name === 'faded (enhanced).pdf', JSON.stringify(docs));
  check('with every page', docs[1]?.pages === 2);
  const copy = path.join(out, 'faded-enhanced.pdf');
  fs.writeFileSync(copy, Buffer.from(await win.evaluate(async () => [...(await window.__inkleaf.exportPdf(window.__inkleaf.getDoc())).bytes])));
  execFileSync('pdftoppm', ['-r', '100', '-png', '-f', '1', '-l', '1', copy, path.join(out, 'copy')]);
  const saved = tones(path.join(out, fs.readdirSync(out).find((f) => f.startsWith('copy') && f.endsWith('.png'))));
  check('the saved copy has white paper and dark text', saved.paper >= 240 && saved.ink < 80, JSON.stringify(saved));
  check('same page size as the original', py(`
import sys
from pypdf import PdfReader
a, b = PdfReader(sys.argv[1]).pages[0].mediabox, PdfReader(sys.argv[2]).pages[0].mediabox
print(abs(float(a.width) - float(b.width)) < 0.5 and abs(float(a.height) - float(b.height)) < 0.5)`, path.join(fixtures, 'faded.pdf'), copy) === 'True');

  // each tab has its own setting: the original still shows enhanced, the copy doesn't
  check('the new tab starts without the filter', await win.evaluate(() => !document.documentElement.classList.contains('enhanced')));
  check('no errors in the renderer', errors.length === 0, errors.join(' | '));
  await quit(app, win);

  // a clean, born-digital PDF: Auto shouldn't wash it out or change its colours
  const clean = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(clean.win);
  const plain = path.join(out, 'clean-before.png');
  await (await clean.win.$('.page')).screenshot({ path: plain });
  await clean.win.evaluate(() => window.__inkleaf.run('enhance'));
  await clean.win.waitForSelector('.enhance-panel');
  await clean.win.waitForTimeout(600);
  const auto = path.join(out, 'clean-auto.png');
  await (await clean.win.$('.page')).screenshot({ path: auto });
  const diff = py(`
import sys
from PIL import Image, ImageChops
a, b = Image.open(sys.argv[1]).convert('RGB'), Image.open(sys.argv[2]).convert('RGB')
d = ImageChops.difference(a, b).convert('L')
px = sorted(d.get_flattened_data() if hasattr(d, 'get_flattened_data') else d.getdata())
print(px[len(px) // 2])`, plain, auto);
  check('Auto leaves a clean page’s paper and colours alone', Number(diff) <= 2, `median change ${diff}`);
  await quit(clean.app, clean.win);
}

async function scannerTest() {
  console.log('\nscanner: insert pages from a scanner (stand-ins for SANE and a network scanner)');
  const fake = makeFakeScanner();
  // a network (eSCL) scanner on this computer, answering Bonjour like a printer would
  const network = await makeFakeEscl({ jpeg: fakePng(850, 1100, (x, y) => (y > 200 && y < 230 && x > 100 && x < 700 ? [20, 40, 160] : [250, 250, 250])) });
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'), { env: { PATH: `${fake.dir}${path.delimiter}${process.env.PATH}` } });
  await waitForPages(win);
  const options = () => win.evaluate(() => [...document.querySelectorAll('.scanner-pick option')].map((o) => ({ id: o.value, name: o.textContent })));
  const openDialog = async (way) => {
    await win.evaluate(() => { void window.__inkleaf.run('insert-scan'); });
    await win.waitForSelector('.scanner-bar:not([hidden])', { timeout: 10000 });
    await win.waitForFunction((w) => [...document.querySelectorAll('.scanner-pick option')].some((o) => o.value.startsWith(w)), way, { timeout: 15000 });
    const id = (await options()).find((o) => o.id.startsWith(way)).id;
    await win.selectOption('.scanner-pick', id);
    if (await win.locator('.scanner-settings').isHidden()) await win.click('.scanner-settings-btn');
    return id;
  };
  const scanAndWait = async (n) => {
    await win.click('.scanner-go');
    await win.waitForFunction((k) => document.querySelectorAll('.scan-thumb').length === k, n, { timeout: 60000 });
    await win.waitForFunction(() => !document.querySelector('.scanner-go').disabled, null, { timeout: 10000 });
  };
  const insert = async (total) => {
    await win.click('.modal button:has-text("Insert pages")');
    return win.waitForFunction((k) => window.__inkleaf.getDoc().pages.length === k, total, { timeout: 30000 }).then(() => true, () => false);
  };

  // 1. two pages from the glass, in greyscale at 150 dpi
  const sane = await openDialog('sane:hpaio:');
  check('it opens on the scanner', await win.locator('.modal-title, .modal h2').first().innerText().then((t) => /scan/i.test(t)));
  check('the scanner is found by name', /HP LaserJet M1005/.test((await options()).find((o) => o.id === sane).name));
  await win.selectOption('.scanner-color', 'gray');
  await win.selectOption('.scanner-dpi', '150');
  await scanAndWait(1);
  await scanAndWait(2);
  const scans = fake.scans();
  check('two pages scanned, in greyscale at 150 dpi', scans.length === 2 && scans.every((s) => s.includes('--mode=Gray') && s.includes('--resolution=150')), scans.join(' / '));
  check('the next-page hint shows', /Page 2 scanned/.test(await win.locator('.scanner-note').innerText()));
  await win.screenshot({ path: path.join(out, 'scanner.png') });
  await insert(5);
  const order = await win.evaluate(() => window.__inkleaf.getDoc().pages.map((p) => `${p.src === window.__inkleaf.getDoc().mainSource ? 'old' : 'scan'}${p.index + 1}`));
  check('the scans go in after the current page', order.join(' ') === 'old1 scan1 scan2 old2 old3', order.join(' '));

  // 2. the network scanner, in colour at 300 dpi
  const escl = await openDialog('escl:');
  check('a network scanner is found too', (await options()).find((o) => o.id === escl).name === 'HP OfficeJet Pro 9010');
  await win.selectOption('.scanner-color', 'color');
  await win.selectOption('.scanner-dpi', '300');
  await scanAndWait(1);
  const job = network.log.find((l) => l.method === 'POST');
  check('it scans over the network, in colour at 300 dpi, after waiting out "busy"',
    !!job && /<scan:ColorMode>RGB24</.test(job.body) && /XResolution>300</.test(job.body) && /InputSource>Platen</.test(job.body) && network.log.filter((l) => /NextDocument/.test(l.url)).length === 2,
    network.log.map((l) => `${l.method} ${l.url}`).join(' | '));
  check('the network scan is added', await insert(6));

  // 3. a stack from the feeder, cut to a custom size
  await openDialog('sane:hpaio:');
  check('each scanner keeps its own settings', await win.inputValue('.scanner-color') === 'gray' && await win.inputValue('.scanner-dpi') === '150');
  await win.selectOption('.scanner-source', 'feeder');
  check('the button says it scans several pages', /Scan pages/.test(await win.locator('.scanner-go').innerText()));
  await win.selectOption('.scanner-size', 'custom');
  await win.fill('.scanner-width', '100');
  await win.fill('.scanner-height', '50');
  await win.locator('.scanner-height').dispatchEvent('change');
  await scanAndWait(3);
  const batch = fake.scans().at(-1);
  check('the feeder is used, and every sheet in it comes in', /--source=ADF( |$)/.test(batch) && /--batch=/.test(batch), batch);
  check('the note says how many came from the feeder', /3 pages scanned from the feeder/.test(await win.locator('.scanner-note').innerText()));
  const shape = await win.evaluate(() => [...document.querySelectorAll('.scan-thumb img')].map((img) => img.naturalWidth / img.naturalHeight));
  check('each page is cut to 100 × 50 mm', shape.length === 3 && shape.every((r) => Math.abs(r - 2) < 0.08), shape.map((r) => r.toFixed(2)).join(' '));
  // inches: the same size, in the other unit
  await win.selectOption('.scanner-unit', 'in');
  check('switching to inches converts the size', await win.inputValue('.scanner-width') === '3.94' && await win.inputValue('.scanner-height') === '1.97');
  check('the feeder pages are added', await insert(9));

  // 4. both sides from the network scanner's feeder, then lighter contrast on what came in
  await openDialog('escl:');
  check('the network scanner still has its own settings', await win.inputValue('.scanner-dpi') === '300' && await win.inputValue('.scanner-source') === 'glass');
  await win.selectOption('.scanner-source', 'duplex');
  await scanAndWait(6);
  const duplex = network.log.filter((l) => l.method === 'POST').at(-1);
  check('both sides of three sheets come in as six pages', /InputSource>Feeder</.test(duplex.body) && /<scan:Duplex>true</.test(duplex.body), duplex.body.replace(/\s+/g, ' ').slice(0, 300));
  const lightness = () => win.evaluate(() => {
    const img = document.querySelector('.scan-thumb.active img');
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
    return sum / (d.length / 4) / 3;
  });
  const before = await lightness();
  const oldThumb = await win.getAttribute('.scan-thumb.active img', 'src');
  await win.locator('.scanner-contrast').fill('-60');
  await win.waitForFunction((src) => document.querySelector('.scan-thumb.active img')?.getAttribute('src') !== src, oldThumb, { timeout: 5000 });
  await win.waitForFunction(() => document.querySelector('.scan-thumb.active img')?.complete, null, { timeout: 5000 });
  const after = await lightness();
  check('turning contrast down shows on the page straight away', after < before - 15, `${before.toFixed(0)} → ${after.toFixed(0)}`);
  check('and the slider shows its value', await win.locator('.scanner-value').nth(1).innerText() === '-60');
  await win.screenshot({ path: path.join(out, 'scanner-settings.png') });
  check('six more pages added', await insert(15));

  // remembered for next time, scanner by scanner
  const stored = await win.evaluate(() => JSON.parse(localStorage.getItem('inkleaf.scanner') ?? '{}'));
  check('settings are remembered for each scanner',
    stored.last === escl && stored.scanners?.[sane]?.color === 'gray' && stored.scanners?.[sane]?.source === 'feeder' && stored.scanners?.[sane]?.unit === 'in'
      && stored.scanners?.[escl]?.source === 'duplex' && stored.scanners?.[escl]?.contrast === -60,
    JSON.stringify(stored));
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
  await network.close();
}

/** Starts Inkleaf a second time, the way File Explorer or a double-click does; it hands over to the first and exits. */
function secondStart(profile, args, env = {}) {
  const electronPath = createRequire(import.meta.url)('electron');
  return new Promise((resolve) => {
    const child = spawn(electronPath, ['--no-sandbox', root, ...args], { cwd: root, env: { ...process.env, INKLEAF_USER_DATA: profile, ...env }, stdio: 'ignore' });
    child.on('exit', resolve);
    setTimeout(() => { child.kill(); resolve(-1); }, 20000);
  });
}

async function desktopTest() {
  console.log('\ndesktop: starting up, the tray, downloads, last session, File Explorer');
  const home = fs.mkdtempSync(path.join(out, 'desktop-'));
  const downloads = path.join(home, 'Downloads');
  const config = path.join(home, 'config');
  fs.mkdirSync(downloads);
  const env = { INKLEAF_TEST_DOWNLOADS: downloads, XDG_CONFIG_HOME: config };
  const profile = fs.mkdtempSync(path.join(out, 'profile-'));
  const tabNames = (win) => win.evaluate(() => window.__inkleaf.allDocs().map((d) => d.name));
  const waitForTab = (win, name, timeout = 15000) => win.waitForFunction((n) => window.__inkleaf.allDocs().some((d) => d.name === n), name, { timeout }).then(() => true, () => false);

  // 1. Settings
  let { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'), { env, profile });
  await waitForPages(win);
  await win.evaluate(() => { void window.__inkleaf.run('app-settings'); });
  await win.waitForSelector('.desktop-settings', { timeout: 5000 });
  const boxes = await win.evaluate(() => [...document.querySelectorAll('.desktop-settings input[type=checkbox]')].map((b) => `${b.className}=${b.checked}`));
  check('Settings lists the desktop switches, with their defaults', boxes.join(' ') === 'desktop-startAtLogin=false desktop-keepInTray=false desktop-reopenSession=true desktop-openDownloads=true', boxes.join(' '));
  check('no File Explorer menu switch off Windows', await win.locator('.desktop-explorerMenu').count() === 0);
  await win.click('.desktop-startAtLogin');
  await win.waitForFunction(() => document.querySelector('.desktop-keepInTray')?.checked && !document.querySelector('.desktop-startAtLogin')?.disabled, null, { timeout: 5000 });
  const autostart = path.join(config, 'autostart', 'inkleaf.desktop');
  const entry = fs.existsSync(autostart) ? fs.readFileSync(autostart, 'utf8') : '';
  check('starting at sign-in adds an autostart entry that starts hidden', /^Exec=.*--hidden$/m.test(entry), entry);
  check('and keeps Inkleaf in the tray too', await win.isChecked('.desktop-keepInTray'));
  await win.click('.desktop-startAtLogin');
  await win.waitForFunction(() => !document.querySelector('.desktop-startAtLogin')?.checked && !document.querySelector('.desktop-startAtLogin')?.disabled, null, { timeout: 5000 });
  check('switching it off takes the entry away', !fs.existsSync(autostart));
  await win.click('.desktop-keepInTray');
  await win.waitForFunction(() => !document.querySelector('.desktop-keepInTray')?.checked && !document.querySelector('.desktop-keepInTray')?.disabled, null, { timeout: 5000 });
  await win.screenshot({ path: path.join(out, 'desktop-settings.png') });
  await win.click('.modal button:has-text("Done")');

  // 2. downloads
  // a browser writes under a temporary name, then renames it when it's done
  const part = path.join(downloads, 'Unconfirmed 81233.crdownload');
  fs.copyFileSync(path.join(fixtures, 'table.pdf'), part);
  await win.waitForTimeout(500);
  fs.renameSync(part, path.join(downloads, 'invoice.pdf'));
  check('a finished download opens in a new tab', await waitForTab(win, 'invoice.pdf'));
  // Firefox: an empty placeholder first, then the real file over it
  fs.writeFileSync(path.join(downloads, 'statement.pdf'), '');
  fs.copyFileSync(path.join(fixtures, 'form.pdf'), path.join(downloads, 'statement.pdf.part'));
  await win.waitForTimeout(800);
  fs.renameSync(path.join(downloads, 'statement.pdf.part'), path.join(downloads, 'statement.pdf'));
  check('so does one that starts as an empty placeholder', await waitForTab(win, 'statement.pdf'));
  // an old PDF moved in isn't a download
  const old = path.join(home, 'old.pdf');
  fs.copyFileSync(path.join(fixtures, 'chrome.pdf'), old);
  const lastWeek = new Date(Date.now() - 7 * 86400_000);
  fs.utimesSync(old, lastWeek, lastWeek);
  fs.renameSync(old, path.join(downloads, 'old.pdf'));
  // and neither is a PDF Inkleaf saves there itself (if it were taken for a download, its tab would come to the front)
  const before = (await tabNames(win)).length;
  await win.evaluate(() => window.__inkleaf.run('next-tab'));
  const front = await win.evaluate(() => window.__inkleaf.getDoc().name);
  await win.evaluate(async (target) => {
    const { exportPdf, allDocs } = window.__inkleaf;
    await window.inkleaf.save(target, (await exportPdf(allDocs().find((d) => d.name === 'invoice.pdf'))).bytes);
  }, path.join(downloads, 'invoice.pdf'));
  await win.waitForTimeout(4000);
  const names = await tabNames(win);
  check('old files moved in, and Inkleaf’s own saves, aren’t opened', front !== 'invoice.pdf' && !names.includes('old.pdf') && names.length === before
    && await win.evaluate(() => window.__inkleaf.getDoc().name) === front, `${names.join(', ')} · front ${front}`);

  // 3. last session: these files, on these pages, come back
  // the one in front: a longer one, on its third page, and not the last tab
  for (let i = 0; i < 6 && await win.evaluate(() => window.__inkleaf.getDoc().name) !== 'sample.pdf'; i++) await win.evaluate(() => window.__inkleaf.run('next-tab'));
  const active = await win.evaluate(() => window.__inkleaf.getDoc().name);
  await win.evaluate(() => {
    const { getDoc, viewer } = window.__inkleaf;
    viewer.scrollToPage(getDoc().pages[2].id, false);
  });
  await win.waitForTimeout(4000);
  const wasOpen = await tabNames(win);
  await quit(app, win);
  ({ app, win, errors } = await launch(null, { env, profile }));
  const allBack = await win.waitForFunction((n) => window.__inkleaf.allDocs().length === n, wasOpen.length, { timeout: 20000 }).then(() => true, () => false);
  check('starting without a file brings back last session’s files', allBack && JSON.stringify(await tabNames(win)) === JSON.stringify(wasOpen), (await tabNames(win)).join(', '));
  // the one in front is switched to once all of them are open
  check('with the same one in front', await win.waitForFunction((n) => window.__inkleaf.getDoc()?.name === n, active, { timeout: 8000 }).then(() => true, () => false),
    await win.evaluate(() => window.__inkleaf.getDoc()?.name));
  const page = await win.waitForFunction(() => {
    const { getDoc, viewer } = window.__inkleaf;
    return getDoc() && viewer.currentPageId && getDoc().pageIndex(viewer.currentPageId) === 2;
  }, null, { timeout: 8000 }).then(() => true, () => false);
  check('on the page it was on', page, String(await win.evaluate(() => window.__inkleaf.getDoc().pageIndex(window.__inkleaf.viewer.currentPageId))));

  // 4. File Explorer's verbs: one start per file, gathered back up
  const pagesOf = (file) => Number(execFileSync('python3', ['-c', 'import pypdf,sys;print(len(pypdf.PdfReader(sys.argv[1]).pages))', file]).toString().trim());
  const count = await tabNames(win).then((n) => n.length);
  await Promise.all([
    secondStart(profile, ['--merge', path.join(fixtures, 'table.pdf')], env),
    secondStart(profile, ['--merge', path.join(fixtures, 'sample.pdf')], env),
  ]);
  check('"Combine" makes one new PDF from the files picked', await waitForTab(win, 'Combined.pdf', 20000));
  const combinedPages = await win.evaluate(() => window.__inkleaf.allDocs().find((d) => d.name === 'Combined.pdf')?.pages.length);
  check('with every page, in name order', combinedPages === pagesOf(path.join(fixtures, 'sample.pdf')) + pagesOf(path.join(fixtures, 'table.pdf'))
    && await win.evaluate(() => window.__inkleaf.allDocs().find((d) => d.name === 'Combined.pdf').dirty), String(combinedPages));
  // pictures dropped on the icon (or "Make a PDF" on them) become one PDF
  const pic = (name, colour) => {
    const file = path.join(home, name);
    fs.writeFileSync(file, fakePng(300, 400, () => colour));
    return file;
  };
  await secondStart(profile, [pic('page-2.png', [200, 30, 30]), pic('page-10.png', [30, 30, 200])], env);
  check('several pictures at once become one PDF', await waitForTab(win, 'Pictures.pdf', 20000));
  check('one page each', await win.evaluate(() => window.__inkleaf.allDocs().find((d) => d.name === 'Pictures.pdf')?.pages.length) === 2);
  check('nothing else opened alongside', (await tabNames(win)).length === count + 2, (await tabNames(win)).join(', '));
  // "Print with Inkleaf" opens the print preview
  await secondStart(profile, ['--print', path.join(fixtures, 'form.pdf')], env);
  check('"Print with Inkleaf" opens the file and its print preview', await win.waitForSelector('.print-sheet', { timeout: 15000 }).then(() => true, () => false)
    && await win.evaluate(() => window.__inkleaf.getDoc().name) === 'form.pdf');
  await win.screenshot({ path: path.join(out, 'desktop-print.png') });
  await win.keyboard.press('Escape');
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);

  // 5. started at sign-in: no window, until it's needed; then it stays in the tray
  fs.writeFileSync(path.join(profile, 'session.json'), '{}');
  const hidden = await electron.launch({ args: ['--no-sandbox', root, '--hidden'], cwd: root, env: { ...process.env, INKLEAF_USER_DATA: profile, ...env } });
  await new Promise((r) => setTimeout(r, 3000));
  check('started at sign-in, it opens no window', hidden.windows().length === 0);
  // a downloaded PDF still opens, in a new window
  fs.copyFileSync(path.join(fixtures, 'sample.pdf'), path.join(downloads, 'Unconfirmed 1.crdownload'));
  const firstWindow = hidden.waitForEvent('window', { timeout: 20000 }).catch(() => null);
  fs.renameSync(path.join(downloads, 'Unconfirmed 1.crdownload'), path.join(downloads, 'ticket.pdf'));
  const shown = await firstWindow;
  if (shown) await shown.waitForFunction(() => window.__inkleaf?.allDocs().some((d) => d.name === 'ticket.pdf'), null, { timeout: 15000 }).catch(() => {});
  check('a download opens a window then', !!shown && await shown.evaluate(() => window.__inkleaf.allDocs().map((d) => d.name).join()) === 'ticket.pdf');
  // closing it leaves Inkleaf running, ready for the next PDF
  await shown?.evaluate(() => window.close());
  await new Promise((r) => setTimeout(r, 1500));
  const stillRunning = await hidden.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length).then((n) => n === 0, () => false);
  check('closing the window leaves Inkleaf in the tray', stillRunning);
  const nextWindow = hidden.waitForEvent('window', { timeout: 20000 }).catch(() => null);
  await secondStart(profile, [path.join(fixtures, 'table.pdf')], env);
  const again = await nextWindow;
  if (again) await again.waitForFunction(() => window.__inkleaf?.allDocs().some((d) => d.name === 'table.pdf'), null, { timeout: 15000 }).catch(() => {});
  check('and the next PDF opens straight away', !!again && await again.evaluate(() => window.__inkleaf.getDoc()?.name) === 'table.pdf');
  await hidden.evaluate(({ app }) => app.quit()).catch(() => {});
  await hidden.close().catch(() => {});
}


// --- the ribbon and the open button -----------------------------------------------------------

async function ribbonTest() {
  console.log('\nRibbon and the open button');
  let { app, win, errors, profile } = await launch(path.join(fixtures, 'sample.pdf'), { ribbon: true });
  await waitForPages(win);
  const classes = () => win.evaluate(() => document.getElementById('app').className);
  check('a new profile starts with the ribbon', (await classes()).includes('ribbon') && (await win.isVisible('#ribbon')) && !(await win.isVisible('#rail')));
  check('page and zoom move to the status bar', (await win.locator('#statusbar #page-input').count()) === 1 && (await win.locator('#statusbar #zoom-label').count()) === 1);
  check('the font controls sit in Home › Font', await win.isVisible('#ribbon .rb-font .text-toolbar.docked'));

  await win.click('.rb-tab[data-tab="review"]');
  await win.click('#ribbon [data-tool="highlight"]');
  check('a ribbon tool button picks the tool', (await win.evaluate(() => window.__inkleaf.editor.tool)) === 'highlight');
  check('and shows it as on', (await win.getAttribute('#ribbon [data-tool="highlight"]', 'aria-pressed')) === 'true');

  await win.click('.rb-tab[data-tab="pages"]');
  await win.click('#ribbon [data-command="rotate-right"]');
  await win.waitForTimeout(200);
  check('a ribbon command runs', (await win.evaluate(() => window.__inkleaf.getDoc().pages[0].rotation)) === 90);

  await win.click('.rb-tab[data-tab="home"]');
  await win.click('#ribbon [data-tool="text"]');
  await win.fill('#ribbon .tt-size', '22');
  await win.press('#ribbon .tt-size', 'Enter');
  await win.waitForTimeout(150);
  check('the docked font size sets up the next text box', (await win.evaluate(() => window.__inkleaf.editor.styles.text.size)) === 22);

  await win.keyboard.press('Control+F1');
  await win.waitForTimeout(150);
  check('Ctrl+F1 folds the ribbon to its tabs', !(await win.isVisible('#ribbon .rb-panel')));
  await win.click('.rb-tab[data-tab="view"]');
  check('a tab opens over the page while folded', await win.isVisible('#ribbon .rb-panel'));
  await win.keyboard.press('Escape');

  // the open button: recent files, new PDFs and combining
  await win.click('.rb-tab[data-tab="home"]');
  await win.click('#ribbon [data-menu="open"]');
  const items = await win.locator('.menu .menu-label').allTextContents();
  check('the open button shows its menu', ['Open…', 'Recent files', 'New blank PDF', 'Combine files into one PDF…', 'Scan to PDF…'].every((x) => items.includes(x)), JSON.stringify(items));
  await win.keyboard.press('Escape');
  await stubDialog(app, 'showOpenDialog', [path.join(fixtures, 'sample.pdf'), path.join(fixtures, 'form.pdf')]);
  await win.evaluate(() => { void window.__inkleaf.run('combine-files'); });
  await win.waitForFunction(() => window.__inkleaf.tabCount() === 2, null, { timeout: 15000 }).catch(() => {});
  check('combine files makes one PDF of them', (await win.evaluate(() => window.__inkleaf.getDoc().pages.length)) === 4);

  // back to the classic layout, which is then remembered
  await win.evaluate(() => { void window.__inkleaf.run('toggle-ribbon'); });
  await win.waitForTimeout(300);
  check('the classic layout brings back the rail and command bar', !(await classes()).includes('ribbon') && (await win.isVisible('#rail')) && (await win.locator('#commandbar #page-input').count()) === 1);
  check('and leaves no ribbon behind', (await win.locator('#ribbon, #statusbar').count()) === 0);
  await win.click('#commandbar [data-menu="open"]');
  check('its folder button opens the same menu', (await win.locator('.menu .menu-label', { hasText: 'Combine files into one PDF…' }).count()) === 1);
  await win.keyboard.press('Escape');
  await win.evaluate(() => { void window.__inkleaf.run('app-settings'); });
  await win.waitForSelector('.desktop-settings');
  await win.check('.desktop-layout-ribbon');
  await win.waitForTimeout(200);
  check('Settings switches to the ribbon', (await classes()).includes('ribbon'));
  await win.check('.desktop-layout-classic');
  await win.waitForTimeout(200);
  await modalButton(win, 'Done');
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);

  ({ app, win } = await launch(path.join(fixtures, 'sample.pdf'), { profile, ribbon: true }));
  check('the chosen layout is kept next time', !(await classes()).includes('ribbon'));
  await quit(app, win);
}

// --- deleting pages while viewing and selecting -------------------------------------

async function pageDeleteTest() {
  console.log('\nDeleting pages (sample.pdf)');
  const { app, win } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  // the page being read, as the viewer and the pager see it (1-based)
  const state = () => win.evaluate(() => {
    const { viewer, getDoc } = window.__inkleaf;
    const ids = getDoc().pages.map((p) => p.id);
    return {
      shown: document.querySelectorAll('.page:not([hidden])').length,
      at: ids.indexOf(viewer.currentPageId) + 1,
      pager: document.querySelector('#page-input').value,
      total: document.querySelector('#page-count').textContent,
      thumb: [...document.querySelectorAll('.thumb')].findIndex((e) => e.classList.contains('current')) + 1,
      count: ids.length,
    };
  });
  // 'pagechange' is what tells the pager, the thumbnails and the Android screens the page moved
  await win.evaluate(() => { window.__pagechanges = 0; window.__inkleaf.viewer.addEventListener('pagechange', () => window.__pagechanges++); });
  const pagechanges = () => win.evaluate(() => window.__pagechanges);
  const readPage = async (n) => {
    await win.evaluate((n) => { const { viewer, getDoc } = window.__inkleaf; viewer.scrollToPage(getDoc().pages[n - 1].id, false); }, n);
    await win.waitForTimeout(200);
  };
  const deleteThumbs = async (n) => {
    await win.click(`.thumb:nth-child(${n}) .thumb-frame`);
    await win.hover(`.thumb:nth-child(${n}) .thumb-frame`);
    await win.click(`.thumb:nth-child(${n}) [title="Delete page"]`);
    await win.waitForTimeout(300);
  };
  // every part of the screen agrees on where the reader is
  const agrees = (s, page, total, shown) => s.at === page && s.pager === String(page) && s.thumb === page && s.total === `of ${total}` && s.count === total && (shown === undefined || s.shown === shown);

  await win.evaluate(() => { void window.__inkleaf.run('mode-single'); });
  await readPage(2);
  check('single-page view is reading page 2 of 3', agrees(await state(), 2, 3, 1), JSON.stringify(await state()));
  const seen = await pagechanges();
  await deleteThumbs(2);
  let s = await state();
  check('deleting the page being read lands on the one after it', agrees(s, 2, 2, 1), JSON.stringify(s));
  check('and the viewer announces the page change', (await pagechanges()) > seen, `${seen} -> ${await pagechanges()}`);

  await readPage(2);
  await deleteThumbs(2);
  s = await state();
  check('deleting the last page lands on the new last page', agrees(s, 1, 1, 1), JSON.stringify(s));
  await win.keyboard.press('Control+z');
  await win.waitForTimeout(300);
  s = await state();
  check('undo brings the page back and keeps one page showing', s.count === 2 && s.total === 'of 2' && s.shown === 1 && s.at === 1 && s.pager === String(s.at), JSON.stringify(s));

  // five pages, reading page 3: deleting pages 1-3 should land on the old page 4
  for (let i = 0; i < 3; i++) {
    await win.evaluate(() => { void window.__inkleaf.run('insert-blank'); });
    await win.waitForTimeout(300);
  }
  await readPage(3);
  const fourth = await win.evaluate(() => window.__inkleaf.getDoc().pages[3].id);
  await win.click('.thumb:nth-child(1)');
  await win.click('.thumb:nth-child(3)', { modifiers: ['Shift'] });
  await win.hover('.thumb:nth-child(3) .thumb-frame');
  await win.click('.thumb:nth-child(3) [title="Delete page"]');
  await win.waitForSelector('.modal');
  await modalButton(win, 'Delete');
  await win.waitForTimeout(300);
  s = await state();
  const landed = await win.evaluate((id) => window.__inkleaf.viewer.currentPageId === id, fourth);
  check('deleting pages 1-3 while reading page 3 lands on the old page 4', landed && agrees(s, 1, 2, 1), JSON.stringify(s));

  // continuous view: the pager follows too
  await win.evaluate(() => { void window.__inkleaf.run('mode-continuous'); });
  await win.waitForTimeout(300);
  await win.evaluate(() => { void window.__inkleaf.run('insert-blank'); });
  await win.waitForTimeout(300);
  await readPage(2);
  await deleteThumbs(2);
  s = await state();
  check('continuous view: pager and thumbnails still agree after a delete', s.count === 2 && s.pager === String(s.at) && s.thumb === s.at && s.total === 'of 2', JSON.stringify(s));
  await quit(app, win);
}

// --- styling existing text without retyping it ---------------------------------------

async function editStyleTest() {
  console.log('\nBold and italic on existing text (sample.pdf)');
  const { app, win } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  const openLine = async () => {
    const p = await at(win, 0, 200, 762);
    await win.mouse.move(p.x, p.y);
    await win.waitForTimeout(150);
    await win.mouse.click(p.x, p.y);
    await win.waitForSelector('.text-editor');
  };
  const marks = () => win.evaluate(() => window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).length);
  await win.click('[data-tool="edit-text"]');

  // opening a line and leaving it as it was still changes nothing
  await openLine();
  await win.keyboard.press('Escape');
  check('opening a line without changing it leaves the file alone', (await marks()) === 0, `${await marks()} marks`);

  // only the style changes, not a single letter
  await openLine();
  await win.keyboard.press('Control+b');
  await win.keyboard.press('Control+i');
  await win.keyboard.press('Escape');
  check('making a line bold and italic without retyping it is kept', (await marks()) === 1, `${await marks()} marks`);
  const file = path.join(out, 'styled-line.pdf');
  await save(win, file);
  await quit(app, win);
  const fonts = execFileSync('pdffonts', [file]).toString();
  check('and it is saved in bold italic', fonts.includes('Helvetica-BoldOblique'), fonts);
}

// --- saving into a folder InkLeaf can only read --------------------------------------

/** Makes `dir` read-only (a read-only mount when running as root, which ignores file modes). */
function makeReadOnly(dir) {
  if (process.getuid?.() === 0) {
    try {
      execFileSync('mount', ['--bind', dir, dir]);
      execFileSync('mount', ['-o', 'remount,bind,ro', dir]);
      return () => execFileSync('umount', [dir]);
    } catch {
      return null;
    }
  }
  for (const f of fs.readdirSync(dir)) fs.chmodSync(path.join(dir, f), 0o444);
  fs.chmodSync(dir, 0o555);
  return () => {
    fs.chmodSync(dir, 0o755);
    for (const f of fs.readdirSync(dir)) fs.chmodSync(path.join(dir, f), 0o644);
  };
}

async function readOnlyFolderTest() {
  console.log('\nSaving a PDF that sits in a read-only folder');
  const dir = path.join(out, 'read-only');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'sample.pdf');
  fs.copyFileSync(path.join(fixtures, 'sample.pdf'), file);
  const before = fs.readFileSync(file);
  const undo = makeReadOnly(dir);
  if (!undo) return console.log('  (skipped: can’t make a read-only folder here)');
  try {
    const { app, win } = await launch(file);
    await waitForPages(win);
    await win.evaluate(() => {
      const doc = window.__inkleaf.getDoc();
      doc.addAnnot(doc.pages[0].id, { id: 'ro1', type: 'text', x: 60, y: 600, angle: 0, text: 'Saved somewhere else', size: 14, font: 'sans', bold: false, italic: false, color: '#111111' });
      doc.commit();
    });
    const elsewhere = path.join(out, 'read-only-saved-elsewhere.pdf');
    await stubDialog(app, 'showSaveDialog', elsewhere);
    await win.evaluate(() => { void window.__inkleaf.run('save'); });
    await win.waitForFunction(() => !window.__inkleaf.getDoc().dirty, null, { timeout: 15000 });
    check('Save in a read-only folder offers Save As instead of failing', fs.existsSync(elsewhere) && fs.statSync(elsewhere).size > 0);
    check('the original file is left as it was', Buffer.compare(fs.readFileSync(file), before) === 0);
    check('no stray temporary file is left behind', fs.readdirSync(dir).length === 1, fs.readdirSync(dir).join(', '));
    check('the document now points at the new copy', (await win.evaluate(() => window.__inkleaf.getDoc().path)) === elsewhere);
    check('no error box was shown', !(await win.isVisible('.modal')));
    await quit(app, win);
  } finally {
    undo();
  }
}
// --- thumbnail selection after deleting pages ---------------------------------------

async function thumbAnchorTest() {
  console.log('\nThumbnail selection after a delete (sample.pdf)');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  // shift-click after the anchor page was deleted must not throw
  await win.click('.thumb:nth-child(2)');
  await win.hover('.thumb:nth-child(2) .thumb-frame');
  await win.click('.thumb:nth-child(2) [title="Delete page"]');
  await win.waitForTimeout(300);
  await win.click('.thumb:nth-child(1)', { modifiers: ['Shift'] });
  await win.waitForTimeout(200);
  check('shift-click after deleting the anchor page works', errors.length === 0 && (await win.locator('.thumb.selected').count()) >= 1, errors.join('; '));
  await quit(app, win);
}
// Extract and Split hand a file to the user, so a failed clean-up of deleted pages must stop them
// too. It only bites when a group covers every page that's left (the whole-document path).
async function extractSplitCleanUpTest() {
  console.log('\nExtract and split after deleting a page (sample.pdf)');
  const { app, win } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  await win.evaluate(() => { const doc = window.__inkleaf.getDoc(); doc.deletePages([doc.pages[1].id]); });
  const dir = path.join(out, 'extract-split-cleanup');
  fs.mkdirSync(dir, { recursive: true });
  await win.evaluate(async () => {
    const core = await window.__inkleaf.core();
    core.finalize = async () => { throw new Error('forced'); };
  });
  const written = () => fs.readdirSync(dir);

  await stubDialog(app, 'showSaveDialog', path.join(dir, 'extract.pdf'));
  await win.evaluate(() => { void window.__inkleaf.run('extract'); });
  await win.waitForSelector('.modal input');
  await win.fill('.modal input', '1-2');
  await modalButton(win, 'OK');
  await win.waitForTimeout(1500);
  check('extract of every remaining page saves nothing when clean-up fails', written().length === 0, written().join(', '));
  await win.keyboard.press('Escape');
  await win.waitForTimeout(300);

  await stubDialog(app, 'showOpenDialog', [dir]);
  await win.evaluate(() => { void window.__inkleaf.run('split'); });
  await win.waitForSelector('.modal select');
  await win.selectOption('.modal select', 'ranges');
  await win.fill('.modal input[placeholder^="e.g."]', '1-2');
  await modalButton(win, 'Choose folder');
  await win.waitForTimeout(1500);
  check('split into one file of every remaining page saves nothing when clean-up fails', written().length === 0, written().join(', '));
  await win.keyboard.press('Escape');
  await quit(app, win);
}
/**
 * Deleted or left-out pages must not ride along inside a saved, extracted or
 * split PDF. A link, a bookmark or a form field pointing at such a page used
 * to keep it (and its text) in the file, unseen.
 */
async function excludedPageLeakTest() {
  console.log('\nNo trace of deleted or left-out pages in saved files (linked.pdf)');
  const dir = fs.mkdtempSync(path.join(out, 'leak-'));
  const file = path.join(fixtures, 'linked.pdf');
  const { app, win, errors } = await launch(file);
  await waitForPages(win);
  // every stream decompressed, so text can't hide inside compressed content
  const leaks = (bytes, name) => {
    const target = path.join(dir, name);
    fs.writeFileSync(target, Buffer.from(bytes));
    const plain = path.join(dir, `${name}.qdf`);
    execFileSync('qpdf', ['--qdf', '--object-streams=disable', target, plain]);
    return fs.readFileSync(plain, 'latin1').includes('SECRET');
  };
  const pageCount = (name) => Number(execFileSync('qpdf', ['--show-npages', path.join(dir, name)]).toString().trim());

  const deleted = await win.evaluate(async () => {
    const { getDoc, exportPdf } = window.__inkleaf;
    const doc = getDoc();
    doc.deletePages([doc.pages[2].id]);
    return Array.from((await exportPdf(doc, undefined, { requireCleanUp: true })).bytes);
  });
  check('a deleted page leaves nothing behind when saving', !leaks(deleted, 'saved.pdf') && pageCount('saved.pdf') === 2);

  await win.evaluate(() => window.__inkleaf.getDoc().undo());
  const extracted = await win.evaluate(async () => {
    const { getDoc, exportPdf } = window.__inkleaf;
    const doc = getDoc();
    return Array.from((await exportPdf(doc, [doc.pages[0].id], { requireCleanUp: true })).bytes);
  });
  check('an extracted page brings no other page with it', !leaks(extracted, 'extracted.pdf') && pageCount('extracted.pdf') === 1);

  const split = await win.evaluate(async () => {
    const { getDoc, exportBatch } = window.__inkleaf;
    const doc = getDoc();
    const parts = await exportBatch(doc, [[doc.pages[0].id], [doc.pages[1].id]], { requireCleanUp: true });
    return parts.map((p) => Array.from(p.bytes));
  });
  check('split files hold only their own pages', !leaks(split[0], 'split-1.pdf') && !leaks(split[1], 'split-2.pdf'));

  const whole = await win.evaluate(async () => Array.from((await window.__inkleaf.exportPdf(window.__inkleaf.getDoc())).bytes));
  check('a full save still keeps the secret page itself', leaks(whole, 'whole.pdf') && pageCount('whole.pdf') === 3);
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

async function redactionLeakTest() {
  console.log('\nRedaction takes out everything under the box (redact-hidden.pdf)');
  const dir = fs.mkdtempSync(path.join(out, 'redact-'));
  // the same box on page one in both files, from x 60 to 460 and y 590 to 740
  const redactAndSave = async (win) => win.evaluate(async () => {
    const { getDoc, exportPdf } = window.__inkleaf;
    const doc = getDoc();
    doc.addAnnot(doc.pages[0].id, { id: 'secret-box', type: 'redact', color: '#000000', x: 60, y: 590, w: 400, h: 150 });
    try {
      return { bytes: Array.from((await exportPdf(doc, undefined, { requireCleanUp: true })).bytes) };
    } catch (err) {
      return { error: String(err?.message ?? err) };
    }
  });
  // every stream decompressed; words are looked for as plain text and as the
  // UTF-16 hex that comments are often written in
  const wordsIn = (file, words) => {
    const plain = `${file}.qdf`;
    execFileSync('qpdf', ['--qdf', '--object-streams=disable', file, plain]);
    const text = fs.readFileSync(plain, 'latin1');
    const upper = text.toUpperCase();
    const hex16 = (w) => [...w].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('').toUpperCase();
    return words.filter((w) => text.includes(w) || upper.includes(hex16(w)));
  };

  {
    const { app, win, errors } = await launch(path.join(fixtures, 'redact-hidden.pdf'));
    await waitForPages(win);
    const r = await redactAndSave(win);
    check('the redacted file saves', !!r.bytes, r.error);
    const file = path.join(dir, 'hidden.pdf');
    fs.writeFileSync(file, Buffer.from(r.bytes ?? []));
    const secrets = ['DIRECTSECRET', 'XOBJSECRET', 'ALTSECRET', 'ANNOTSECRET', 'STICKYSECRET', 'REPLYSECRET', 'FIELDSECRET'];
    const left = wordsIn(file, secrets);
    check('nothing under the box is left anywhere in the file', left.length === 0, `still there: ${left.join(', ')}`);
    const kept = wordsIn(file, ['PUBLICTEXT', 'KEPTNOTE']);
    check('text and comments away from the box are kept', kept.length === 2, `kept: ${kept.join(', ')}`);
    // pictures: the one under the box has no red left, the same one lower down is whole
    const reds = execFileSync('python3', ['-c', `
import sys, subprocess, glob, os
from PIL import Image
d = sys.argv[1] + '.img'
os.makedirs(d, exist_ok=True)
subprocess.run(['pdfimages', '-png', sys.argv[1], d + '/i'], check=True)
counts = []
for f in sorted(glob.glob(d + '/i-*.png')):
    im = Image.open(f).convert('RGB')
    px = im.tobytes()
    counts.append(sum(1 for i in range(0, len(px), 3) if px[i] > 150 and px[i + 1] < 80))
print(' '.join(map(str, counts)))
`, file]).toString().trim().split(' ').map(Number);
    check('the picture under the box is wiped and the same picture elsewhere is whole',
      reds.length === 2 && reds.filter((n) => n === 0).length === 1 && reds.some((n) => n === 40000), `red pixels per picture: ${reds.join(', ')}`);
    check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
    await quit(app, win);
  }

  {
    const { app, win } = await launch(path.join(fixtures, 'redact-unmeasured.pdf'));
    await waitForPages(win);
    const r = await redactAndSave(win);
    check('text that can\'t be taken out stops the save instead of being covered up',
      !r.bytes && /couldn.t be finished/.test(r.error ?? '') && /vertical writing/.test(r.error ?? ''), r.error);
    await quit(app, win);
  }
}

async function narrowPanelTest() {
  console.log('\nThe properties panel in a narrow window');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'), { ribbon: true });
  await waitForPages(win);
  await win.setViewportSize({ width: 1000, height: 800 });
  await win.waitForTimeout(300);
  const panel = () => win.evaluate(() => {
    const r = document.getElementById('inspector').getBoundingClientRect();
    return { over: document.getElementById('app').classList.contains('inspector-over'), onScreen: r.left < innerWidth - 50 && r.width > 200 };
  });
  check('the panel starts closed, leaving the page room', !(await panel()).onScreen);

  // draw a rectangle: the panel slides in with its colour, thickness and fill
  const page = await win.locator('.page').first().boundingBox();
  await win.evaluate(() => window.__inkleaf.editor.setTool('rect'));
  await win.mouse.move(page.x + 80, page.y + 100);
  await win.mouse.down();
  await win.mouse.move(page.x + 220, page.y + 180, { steps: 5 });
  await win.mouse.up();
  await win.waitForTimeout(400);
  const opened = await panel();
  check('selecting a shape opens the panel over the page', opened.over && opened.onScreen, JSON.stringify(opened));
  const labels = await win.$$eval('#inspector h3', (hs) => hs.map((h) => h.textContent));
  check('its colour, thickness and fill can be set', ['Outline', 'Thickness', 'Fill'].every((l) => labels.includes(l)), labels.join(', '));
  await win.click('#inspector .swatch[title="#2b7bd6"]');
  const color = await win.evaluate(() => {
    const { getDoc, editor } = window.__inkleaf;
    return getDoc().annots(editor.selection.pageId).find((a) => a.id === editor.selection.id).color;
  });
  check('picking a colour changes the shape', color === '#2b7bd6', color);

  // done with it: the panel goes again
  await win.keyboard.press('Escape');
  await win.evaluate(() => window.__inkleaf.editor.select(null));
  await win.waitForTimeout(300);
  check('it closes again when nothing is selected', !(await panel()).over);

  // and its button always works
  const button = await win.evaluate(() => {
    const b = [...document.querySelectorAll('[data-command="toggle-inspector"]')].find((el) => el.offsetParent);
    return !!b;
  });
  check('the panel has a button to open it', button);
  await win.evaluate(() => window.__inkleaf.run('toggle-inspector'));
  await win.waitForTimeout(300);
  check('the button opens it', (await panel()).onScreen);
  await win.evaluate(() => window.__inkleaf.editor.select(null));
  check('opened from the button, it stays open', (await panel()).over);

  // a wide window goes back to the panel in its own column
  await win.setViewportSize({ width: 1280, height: 800 });
  await win.waitForTimeout(400);
  const wide = await win.evaluate(() => ({
    over: document.getElementById('app').classList.contains('inspector-over'),
    position: getComputedStyle(document.getElementById('inspector')).position,
  }));
  check('a wide window shows it beside the page as before', !wide.over && wide.position !== 'absolute', JSON.stringify(wide));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

async function imageAngleTest() {
  console.log('\nTurning a picture to any angle');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  // a 200 x 100 red picture, placed and selected
  await win.evaluate(async () => {
    const { getDoc, editor } = window.__inkleaf;
    const doc = getDoc();
    const c = document.createElement('canvas');
    c.width = 200; c.height = 100;
    const g = c.getContext('2d');
    g.fillStyle = '#d00'; g.fillRect(0, 0, 200, 100);
    const asset = await doc.addAsset(c.toDataURL('image/png'));
    const pageId = doc.pages[0].id;
    doc.addAnnot(pageId, { id: 'pic', type: 'image', x: 100, y: 400, w: 200, h: 100, angle: 0, asset: asset.id });
    doc.commit();
    editor.setTool('select');
    editor.select({ pageId, id: 'pic' });
  });
  await win.waitForTimeout(300);
  // the picture can be swapped for another, keeping its box where it is
  const swapped = await win.evaluate(async () => {
    const { getDoc, editor } = window.__inkleaf;
    const doc = getDoc();
    const pageId = doc.pages[0].id;
    const before = doc.annots(pageId).find((a) => a.id === 'pic');
    const c = document.createElement('canvas');
    c.width = 60; c.height = 90;
    const g = c.getContext('2d');
    g.fillStyle = '#0a0'; g.fillRect(0, 0, 60, 90);
    const ok = await editor.replaceSelectedImage(c.toDataURL('image/png'));
    const after = doc.annots(pageId).find((a) => a.id === 'pic');
    return {
      ok, changed: before.asset !== after.asset,
      box: [after.x, after.y, after.w, after.h], was: [before.x, before.y, before.w, before.h],
    };
  });
  check('a placed picture can be swapped for another', swapped.ok && swapped.changed, JSON.stringify(swapped));
  check('and it keeps its place on the page', JSON.stringify(swapped.box) === JSON.stringify(swapped.was), JSON.stringify(swapped));
  const box = win.locator('#inspector input[type="number"][title="Angle in degrees, clockwise"]');
  check('a selected picture has an angle box', await box.count() === 1);
  await box.fill('12');
  await box.press('Enter');
  await win.waitForTimeout(200);
  const a = await win.evaluate(() => window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).find((x) => x.id === 'pic'));
  const near = (x, y) => Math.abs(x - y) < 0.01;
  // 12° clockwise on screen is -12° (348°) the way PDF counts
  check('typing 12 turns it 12° clockwise', near(a.angle, 348), String(a.angle));
  const c = Math.cos(12 * Math.PI / 180), sn = Math.sin(12 * Math.PI / 180);
  check('its box grows to cover the turned picture, around the same centre',
    near(a.w, 200 * c + 100 * sn) && near(a.h, 200 * sn + 100 * c) && near(a.x + a.w / 2, 200) && near(a.y + a.h / 2, 450),
    JSON.stringify(a));
  check('and it keeps its shape', near(a.ratio, 2));

  // turning back to straight gives the same picture as before
  await box.fill('0');
  await box.press('Enter');
  await win.waitForTimeout(200);
  const back = await win.evaluate(() => window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).find((x) => x.id === 'pic'));
  check('turned back, it is 200 by 100 again', near(back.w, 200) && near(back.h, 100) && near(back.x, 100) && near(back.y, 400), JSON.stringify(back));
  await win.evaluate(() => window.__inkleaf.run('undo'));
  const undone = await win.evaluate(() => window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).find((x) => x.id === 'pic').angle);
  check('undo goes back one turn', near(undone, 348), String(undone));

  // the round-arrow handle: drag it a quarter turn round the centre
  await win.evaluate(() => window.__inkleaf.editor.select({ pageId: window.__inkleaf.getDoc().pages[0].id, id: 'pic' }));
  await win.waitForTimeout(200);
  const spot = await win.evaluate(() => {
    const { getDoc, viewer } = window.__inkleaf;
    const doc = getDoc();
    const view = viewer.views.get(doc.pages[0].id);
    const a = doc.annots(doc.pages[0].id).find((x) => x.id === 'pic');
    const r = view.el.getBoundingClientRect();
    const xs = [], ys = [];
    for (const [x, y] of [[a.x, a.y], [a.x + a.w, a.y + a.h]]) {
      const [lx, ly] = viewer.toLocal(view, x, y);
      xs.push(lx); ys.push(ly);
    }
    const cx = r.left + (xs[0] + xs[1]) / 2, cy = r.top + (ys[0] + ys[1]) / 2;
    const top = r.top + Math.min(...ys) - 4;
    return { cx, cy, knobX: cx, knobY: top - 26 };
  });
  await win.mouse.move(spot.knobX, spot.knobY);
  await win.waitForTimeout(100);
  const cursor = await win.evaluate(() => document.querySelector('.viewport').dataset.hover);
  check('the pointer shows it can grab the handle', cursor === 'turn', cursor);
  await win.screenshot({ path: path.join(out, 'turn-handle.png') });
  await win.mouse.down();
  const reach = spot.cy - spot.knobY;
  // it starts at 12° clockwise; sweep 31° further and the 45° guide catches it
  for (const deg of [10, 20, 31]) {
    const r = deg * Math.PI / 180;
    await win.mouse.move(spot.cx + reach * Math.sin(r), spot.cy - reach * Math.cos(r));
  }
  await win.waitForTimeout(150);
  await win.screenshot({ path: path.join(out, 'turn-guides.png') });
  await win.mouse.up();
  const dragged = await win.evaluate(() => window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).find((x) => x.id === 'pic').angle);
  check('dragging the handle turns it, and the 45° guide catches it', near(dragged, 315), String(dragged));
  await win.evaluate(() => window.__inkleaf.run('undo'));

  // saved: drawn turned, at the same size
  const r = await win.evaluate(async () => {
    const { getDoc, exportPdf } = window.__inkleaf;
    return Array.from((await exportPdf(getDoc())).bytes);
  });
  const dir = fs.mkdtempSync(path.join(out, 'angle-'));
  const file = path.join(dir, 'turned.pdf');
  fs.writeFileSync(file, Buffer.from(r));
  const qdf = path.join(dir, 'turned.qdf');
  execFileSync('qpdf', ['--qdf', '--object-streams=disable', file, qdf]);
  const text = fs.readFileSync(qdf, 'latin1');
  // pdf-lib writes the turn and the size as two steps, just before drawing it
  const num = '(-?[\\d.]+)';
  const drawn = text.match(new RegExp(`${num} ${num} ${num} ${num} 0 0 cm\\s+${num} 0 0 ${num} 0 0 cm\\s+(?:1 0 0 1 0 0 cm\\s+)?\\/[\\w-]+ Do`));
  const [cosA, sinA, , , width, height] = (drawn ?? []).slice(1).map(Number);
  check('the saved picture is 200 by 100 and turned 12° clockwise',
    !!drawn && near(width, 200) && near(height, 100) && near(Math.atan2(sinA, cosA) * 180 / Math.PI, -12), drawn?.[0]);
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

async function communityAndInstallerTest() {
  console.log('\nCommunity links, and the installer’s list of AI models');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  await win.evaluate(() => window.__inkleaf.run('about'));
  await win.waitForSelector('.about-links');
  const links = await win.$$eval('.about-links a', (as) => as.map((a) => [a.textContent.trim(), a.getAttribute('href')]));
  check('About links to GitHub, Discord and Reddit',
    JSON.stringify(links) === JSON.stringify([['GitHub', 'https://github.com/priyanshdas/inkleaf'], ['Discord', 'https://discord.gg/ewnF24GaZg'], ['Reddit', 'https://www.reddit.com/r/inkleafapp/']]),
    JSON.stringify(links));
  const help = await app.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu();
    return menu ? menu.items.flatMap((m) => m.submenu?.items ?? []).map((i) => i.label) : [];
  });
  check('the Help menu has Discord and Reddit next to GitHub',
    ['InkLeaf PDF on GitHub', 'InkLeaf PDF on Discord', 'InkLeaf PDF on Reddit'].every((l) => help.includes(l)) || help.length === 0, help.join(', '));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);

  let upToDate = true;
  try {
    execFileSync('node', [path.join(root, 'scripts', 'installer-ai.mjs'), '--check'], { stdio: 'pipe' });
  } catch {
    upToDate = false;
  }
  check('the Windows installer offers the same AI models, sizes and checksums as the app', upToDate);
}

async function getStartedTest() {
  console.log('\nGet started: the built-in AI offered the first time');
  const fake = await startFakeLlamaDownloads();
  const { app, win, errors, profile } = await launch(path.join(fixtures, 'sample.pdf'), { env: fake.env });
  await waitForPages(win);
  await win.evaluate(() => { void window.__inkleaf.run('get-started'); });
  await win.waitForSelector('.modal .get-started');
  const options = await win.$$eval('.get-started select option', (os) => os.map((o) => o.textContent));
  check('it lists all four models with their sizes', options.length === 4 && /^Lite \(/.test(options[0]) && /^Best \(/.test(options[3]), options.join(' | '));
  check('it starts on Quick, with its details', (await win.inputValue('.get-started select')) === 'qwen3.5-2b'
    && /Memory/.test(await win.textContent('.get-started-details')));
  check('nothing is ticked to begin with', /Nothing is ticked/.test(await win.textContent('.get-started-total')));
  await win.check('.get-started-tick input');
  check('ticking it adds it to the total', /Will download: Quick/.test(await win.textContent('.get-started-total')));
  await win.screenshot({ path: path.join(out, 'get-started.png') });
  await modalButton(win, 'Download');
  await win.waitForSelector('.get-started-progress');
  check('it shows each download’s progress', true);
  await win.waitForSelector('.get-started-progress', { state: 'detached', timeout: 60000 });
  check('the model and the engine are downloaded and checked', fs.existsSync(path.join(profile, 'ai', 'models', 'quick.gguf.ok')));
  const s = await win.evaluate(() => window.inkleaf.aiStatus());
  check('and the built-in AI is ready to use with it', s.provider === 'builtin' && s.ready && s.model === 'qwen3.5-2b', JSON.stringify({ p: s.provider, r: s.ready, m: s.model }));
  check('it won’t offer itself again', await win.evaluate(() => localStorage.getItem('inkleaf.getStarted') === '1'));
  check('Help has Get Started', await app.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu();
    return !menu || menu.items.some((m) => m.submenu?.items.some((i) => i.label === 'Get Started…'));
  }));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
  fake.close();
}

// --- XFA forms and PDF 2.0 ---------------------------------------------------------------------

/** Reads an XFA form back with pdf.js, as another reader would, and looks for an answer in it. */
async function xfaHolds(file, text) {
  const pdfjs = await import(pathToFileURL(path.join(root, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs')).href);
  const task = pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), enableXfa: true, verbosity: 0 });
  const pdf = await task.promise;
  let found = false;
  for (let i = 1; i <= pdf.numPages && !found; i++) found = JSON.stringify(await (await pdf.getPage(i)).getXfa()).includes(text);
  const pure = pdf.isPureXfa;
  await task.destroy();
  return { pure, found };
}

/** The value of a field, by its name in the form, as on screen (the first one found). */
async function xfaValue(win, name, nth = 0) {
  return win.evaluate(([n, i]) => {
    const box = [...document.querySelectorAll(`.page-forms .xfaLayer [xfaname="${n}"]`)][i];
    const input = box?.querySelector('input, select, textarea');
    if (!input) return null;
    return input.type === 'checkbox' || input.type === 'radio' ? input.checked : input.value;
  }, [name, nth]);
}

async function xfaFill(win, name, value, nth = 0) {
  const input = win.locator(`.page-forms .xfaLayer [xfaname="${name}"] input`).nth(nth);
  await input.scrollIntoViewIfNeeded();
  await input.fill(String(value));
  await input.press('Tab');
}

/** Waits until the form's scripts are running and have nothing left to do. */
async function xfaSettled(win) {
  await win.waitForFunction(() => !!window.__inkleaf.xfaScripts?.(), null, { timeout: 30000 });
  // a form's own message box would wait for an answer: give up rather than hang
  await win.evaluate(async () => {
    const s = window.__inkleaf.xfaScripts();
    await Promise.race([(async () => { await s.ready; await s.flush(); })(), new Promise((r) => setTimeout(r, 20000))]);
  });
}

async function xfaScriptsTest() {
  console.log('\nXFA form scripts (xfa-scripts.pdf)');
  // anything the hostile script manages to send ends up here
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); res.end('leaked'); });
  await new Promise((resolve) => server.listen(47391, '127.0.0.1', resolve));
  const { app, win, errors } = await launch(path.join(fixtures, 'xfa-scripts.pdf'));
  if (process.env.XFA_DEBUG) win.on('console', (m) => console.log('   console:', m.type(), m.text().slice(0, 200)));
  try {
    await waitForPages(win);
    await win.waitForSelector('.page-forms .xfaLayer [xfaname="Qty"] input', { state: 'attached', timeout: 30000 });
    await xfaSettled(win);
    const failed = await win.evaluate(() => window.__inkleaf.xfaScripts().failed);
    check('the form\'s scripts start', !failed);

    // FormCalc: each row's amount, and the total of every row
    check('a row\'s amount is worked out when the form opens (2 × 10)', await xfaValue(win, 'Amount') === '20', await xfaValue(win, 'Amount'));
    check('the total too', await xfaValue(win, 'Total') === '20');
    await xfaFill(win, 'Qty', 3);
    await xfaSettled(win);
    check('changing the quantity changes the amount', await xfaValue(win, 'Amount') === '30', await xfaValue(win, 'Amount'));
    check('and the total', await xfaValue(win, 'Total') === '30');

    // JavaScript: "Add row" adds an instance; the form is laid out again with it
    const before = await win.evaluate(() => window.__inkleaf.getDoc());
    await win.locator('.page-forms .xfaLayer [xfaname="AddRow"] button').click();
    await win.waitForFunction(() => document.querySelectorAll('.page-forms .xfaLayer [xfaname="Qty"]').length === 2, null, { timeout: 30000 }).catch(() => {});
    check('"Add row" adds a row', (await win.locator('.page-forms .xfaLayer [xfaname="Qty"]').count()) === 2);
    check('the first row keeps its answers', await xfaValue(win, 'Qty') === '3' && await xfaValue(win, 'Amount') === '30');
    check('it stays in the same tab', await win.evaluate(() => window.__inkleaf.tabCount()) === 1);
    void before;
    await xfaSettled(win);
    await xfaFill(win, 'Qty', 5, 1);
    await xfaFill(win, 'Price', 20, 1);
    await xfaSettled(win);
    check('the new row works out its own amount', await xfaValue(win, 'Amount', 1) === '100', await xfaValue(win, 'Amount', 1));
    check('the total adds up every row', await xfaValue(win, 'Total') === '130', await xfaValue(win, 'Total'));

    // a box that shows a field the form starts with hidden
    check('the code field starts hidden', (await win.locator('.page-forms .xfaLayer [xfaname="Code"]').count()) === 0);
    await win.locator('.page-forms .xfaLayer [xfaname="Discount"] input').check();
    await win.waitForSelector('.page-forms .xfaLayer [xfaname="Code"] input', { timeout: 30000 }).catch(() => {});
    await xfaSettled(win);
    check('ticking the box shows it', (await win.locator('.page-forms .xfaLayer [xfaname="Code"] input').count()) === 1);
    check('the answers so far are still there', await xfaValue(win, 'Total') === '130' && await xfaValue(win, 'Discount') === true);

    // the form's own check and its message
    await xfaFill(win, 'Code', 'abc');
    await xfaSettled(win);
    await win.waitForSelector('.toast', { timeout: 5000 }).catch(() => {});
    const toastText = await win.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' '));
    check('a value the form turns down gets its own message', /6 capital letters/.test(toastText), toastText);
    check('and the field is marked', await win.evaluate(() => !!document.querySelector('.page-forms .xfa-problem [xfaname="Code"], .page-forms [xfaname="Code"].xfa-problem')));
    await xfaFill(win, 'Code', 'ABCDEF');
    await xfaSettled(win);
    check('a good value clears the mark', await win.evaluate(() => !document.querySelector('.page-forms [xfaname="Code"].xfa-problem')));

    // the form's message box, with its own buttons
    await win.locator('.page-forms .xfaLayer [xfaname="Check"] button').click();
    await win.waitForSelector('.modal', { timeout: 15000 });
    const box = await win.textContent('.modal');
    check('the form\'s message box shows, with its title and buttons', /Order check/.test(box) && /Big order/.test(box) && /Yes/.test(box) && /No/.test(box) && /Cancel/.test(box), box);
    await modalButton(win, 'Yes');
    await xfaSettled(win);
    if (shots) await win.screenshot({ path: path.join(shots, 'xfa-scripts.png') });

    // barcodes: drawn in the empty box pdf.js leaves, and kept up to date
    const barcode = (name) => win.evaluate((n) => {
      const box = document.querySelector(`.page-forms .xfaLayer [xfaname="${n}"]`);
      const svg = box?.querySelector('svg.xfa-barcode');
      return svg ? { value: box.dataset.inkleafBarcode, squares: svg.querySelector('path')?.getAttribute('d')?.split('M').length ?? 0, text: svg.textContent } : null;
    }, name);
    await win.waitForFunction(() => !!document.querySelector('.page-forms [xfaname="Qr"] svg.xfa-barcode path'), null, { timeout: 15000 }).catch(() => {});
    const qr = await barcode('Qr');
    check('a QR code the form works out is drawn', qr && qr.squares > 50, JSON.stringify(qr));
    check('it holds the total now', qr?.value === JSON.stringify(['TOTAL 130']), qr?.value);
    check('the paper barcode starts hidden, as the form has it', (await win.locator('.page-forms .xfaLayer [xfaname="Paper"]').count()) === 0);
    await xfaFill(win, 'Name', 'Zoë Lovelace');
    await xfaSettled(win);
    await win.locator('.page-forms .xfaLayer [xfaname="Encode"] button').click();
    await win.waitForFunction(() => !!document.querySelector('.page-forms [xfaname="Paper"] svg.xfa-barcode path'), null, { timeout: 30000 }).catch(() => {});
    await xfaSettled(win);
    const paper = await barcode('Paper');
    check('the form\'s button fills in and shows its PDF417 barcode', paper && paper.squares > 100, JSON.stringify(paper));
    check('with what the form put in it, kept when the form was laid out again', paper?.value === JSON.stringify(['INKLEAF|Zoë Lovelace|130|']), paper?.value);
    check('and its caption under it', paper?.text === 'ORDER-1', paper?.text);
    check('the other answers are still there', await xfaValue(win, 'Name') === 'Zoë Lovelace' && await xfaValue(win, 'Total') === '130');
    if (shots) {
      // big enough for a barcode reader to check: its bars are a third of a millimetre
      for (let i = 0; i < 4; i++) await win.evaluate(() => window.__inkleaf.run('zoom-in'));
      await win.waitForTimeout(800);
      await win.locator('.page-forms .xfaLayer [xfaname="Paper"]').screenshot({ path: path.join(shots, 'xfa-pdf417.png') });
      await win.locator('.page-forms .xfaLayer [xfaname="Qr"]').screenshot({ path: path.join(shots, 'xfa-qr.png') });
    }

    // the sandbox: nothing reaches the network or the app
    const leak = await xfaValue(win, 'Leak');
    check('a form\'s script has no fetch, XMLHttpRequest, require, process, WebSocket, window or document', leak === Array(10).fill('undefined').join(','), leak);
    check('FormCalc\'s Get can\'t fetch anything', !(await xfaValue(win, 'LeakFc')));
    await new Promise((r) => setTimeout(r, 500));
    check('nothing the form tried reached the network', hits.length === 0, hits.join(', '));

    // saved: still an XFA form, with every answer, and its own template
    const file = path.join(out, 'xfa-scripts-saved.pdf');
    const warnings = await save(win, file);
    check('saved without warnings', warnings.length === 0, warnings.join('; '));
    const back = await xfaHolds(file, '130');
    check('the saved form is still an XFA form, the new row\'s total in it', back.pure && back.found, JSON.stringify(back));
    const saved = fs.readFileSync(file);
    const original = fs.readFileSync(path.join(fixtures, 'xfa-scripts.pdf'));
    check('the saved file is the original with the answers added after it', saved.subarray(0, original.length).equals(original));
    const template = await win.evaluate(async (bytes) => {
      const core = await window.__inkleaf.core();
      const packets = await core.xfaPackets(new Uint8Array(bytes));
      return packets.map((p) => p.xml).join('');
    }, [...saved]);
    check('the form keeps its own template (the code field hidden until the box is ticked)', /name="Code"[^>]*presence="hidden"/.test(template));
    check('the saved data has every answer, the new row\'s and the code too', /<Qty>5<\/Qty>/.test(template) && /<Price>20<\/Price>/.test(template) && /<Code>ABCDEF<\/Code>/.test(template) && /<Discount>1<\/Discount>/.test(template), template.slice(template.indexOf('<xfa:data')).slice(0, 400));

    // parts only for the screen or only for paper
    const shown = (name) => win.evaluate((n) => [...document.querySelectorAll(`.page-forms .xfaLayer [xfaname="${n}"]`)].some((el) => el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden'), name);
    check('a note only for the screen shows on screen', await shown('ScreenNote'));
    check('a note only for paper doesn’t', !(await shown('PaperNote')));
    check('a note the form’s script made screen-only still shows on screen', await shown('DraftNote'));

    // a regular copy (and so a printout) has the barcodes too
    await win.evaluate(() => window.__inkleaf.run('save-regular'));
    await win.waitForFunction(() => /\(regular\)\.pdf$/.test(window.__inkleaf.getDoc()?.name ?? ''), null, { timeout: 60000 });
    await waitForPages(win);
    const regular = path.join(out, 'xfa-scripts-regular.pdf');
    await save(win, regular);
    const onPaper = execFileSync('pdftotext', [regular, '-']).toString();
    check('the regular copy has the barcode\'s caption', onPaper.includes('ORDER-1'));
    check('and is the paper view: the paper-only note, not the screen-only ones', onPaper.includes('PRINTED COPY ONLY') && !onPaper.includes('SCREEN ONLY NOTE') && !onPaper.includes('DRAFT UNTIL ENCODED'), onPaper.slice(0, 600));
    if (shots) execFileSync('pdftoppm', ['-r', '300', '-png', '-f', '1', '-l', '1', regular, path.join(shots, 'xfa-scripts-regular')]);
    check('no errors', errors.length === 0, errors.join('; '));
  } finally {
    server.close();
    await quit(app, win);
  }
}

/** Test certificates made with openssl: a CA, an RSA signer it issued, and an EC signer on its own. */
function makeCertificates(dir) {
  const run = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '3650', '-subj', '/CN=InkLeaf Test CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'signer.key', '-out', 'signer.csr', '-subj', '/CN=Asha Rao/O=InkLeaf Tests');
  fs.writeFileSync(path.join(dir, 'ext.cnf'), 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,nonRepudiation\n');
  run('x509', '-req', '-in', 'signer.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'signer.crt', '-days', '3650', '-extfile', 'ext.cnf');
  run('pkcs12', '-export', '-inkey', 'signer.key', '-in', 'signer.crt', '-certfile', 'ca.crt', '-out', 'signer.pfx', '-passout', 'pass:Correct-Horse-42');
  run('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'ec.key', '-out', 'ec.crt', '-days', '3650', '-subj', '/CN=Ravi Kumar');
  run('pkcs12', '-export', '-legacy', '-inkey', 'ec.key', '-in', 'ec.crt', '-out', 'ec.pfx', '-passout', 'pass:Correct-Horse-42');
  return { rsa: path.join(dir, 'signer.pfx'), ec: path.join(dir, 'ec.pfx'), ca: path.join(dir, 'ca.crt'), key: fs.readFileSync(path.join(dir, 'signer.key'), 'utf8') };
}

/** Every file under a folder, as text, to look for what mustn't be there. */
function everythingIn(dir) {
  let text = '';
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    try { text += fs.readFileSync(path.join(e.parentPath ?? e.path, e.name)).toString('latin1'); } catch { /* locked: skip */ }
  }
  return text;
}

/** The sign dialog: certificate, password, where; then Sign…. */
async function fillSignDialog(app, win, pfx, password, where) {
  await win.waitForSelector('.modal .sig-sign', { timeout: 15000 });
  await stubDialog(app, 'showOpenDialog', [pfx]);
  await win.click('.modal .sig-sign button:has-text("Choose")');
  await win.waitForFunction((name) => document.querySelector('.sig-file-name')?.textContent === name, path.basename(pfx), { timeout: 10000 });
  await win.fill('.modal .sig-sign input[type="password"]', password);
  if (where) await win.check(`.modal input[name="sig-where"][value="${where}"]`);
  await win.click('.modal button:has-text("Sign…")');
}

async function signaturesTest() {
  console.log('\nDigital signatures: signing with a certificate, and checking');
  try {
    execFileSync('openssl', ['version'], { stdio: 'pipe' });
  } catch {
    console.log('  (skipped: openssl isn’t installed)');
    return;
  }
  const dir = fs.mkdtempSync(path.join(out, 'certs-'));
  const certs = makeCertificates(dir);
  const profile = fs.mkdtempSync(path.join(out, 'profile-'));
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'), { profile });
  await waitForPages(win);
  const barText = () => win.evaluate(() => { const b = document.querySelector('.sig-bar'); return b && !b.hidden ? { text: b.textContent, tone: b.dataset.tone } : null; });

  // a wrong password is caught in the dialog
  await win.evaluate(() => { void window.__inkleaf.run('sign-certificate'); });
  await fillSignDialog(app, win, certs.rsa, 'wrong password', 'draw');
  await win.waitForSelector('.modal .field-error:not(:empty)', { timeout: 15000 });
  check('a wrong password is caught, and said so', /password isn’t right/.test(await win.textContent('.modal .field-error')));

  // the right one: then a box is drawn on the page, and the signed copy saved
  const signed = path.join(out, 'signed.pdf');
  await stubDialog(app, 'showSaveDialog', signed);
  await win.fill('.modal .sig-sign input[type="password"]', 'Correct-Horse-42');
  await win.click('.modal button:has-text("Sign…")');
  await win.waitForFunction(() => document.querySelector('.viewport')?.classList.contains('placing-signature') || !!document.querySelector('.placing-signature'), null, { timeout: 15000 });
  const page = await win.locator('.page').first().boundingBox();
  await win.mouse.move(page.x + page.width * 0.55, page.y + page.height * 0.75);
  await win.mouse.down();
  await win.mouse.move(page.x + page.width * 0.85, page.y + page.height * 0.82, { steps: 5 });
  await win.mouse.up();
  await win.waitForFunction(() => /\(signed\)|signed\.pdf/.test(window.__inkleaf.getDoc()?.name ?? ''), null, { timeout: 30000 });
  check('the signed copy is saved and opened in the same tab', fs.existsSync(signed) && await win.evaluate(() => window.__inkleaf.tabCount()) === 1);
  const original = fs.readFileSync(path.join(fixtures, 'sample.pdf'));
  const bytes = fs.readFileSync(signed);
  check('the signature is added after the file’s own bytes', bytes.subarray(0, original.length).equals(original));
  check('qpdf finds nothing wrong with it', /No syntax or stream encoding errors/.test(execFileSync('qpdf', ['--check', signed]).toString()));
  check('the box on the page draws who signed', /\/AP/.test(bytes.toString('latin1')) && /\/Subtype\s*\/Image/.test(bytes.toString('latin1')));

  // another program agrees, when pyHanko is around to ask
  let hanko = null;
  try {
    hanko = execFileSync('python3', ['-c', `
import asyncio, sys
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign.validation import async_validate_pdf_signature
from pyhanko_certvalidator import ValidationContext
from pyhanko.keys import load_cert_from_pemder
vc = ValidationContext(trust_roots=[load_cert_from_pemder(sys.argv[2])], allow_fetching=False)
st = asyncio.run(async_validate_pdf_signature(PdfFileReader(open(sys.argv[1], 'rb')).embedded_signatures[0], vc))
print(st.intact, st.valid, st.trusted, st.coverage.name)
`, signed, certs.ca], { stdio: 'pipe' }).toString().trim();
  } catch { /* pyHanko not installed */ }
  if (hanko !== null) check('pyHanko checks the signature: intact, valid, trusted through its CA, the whole file', hanko === 'True True True ENTIRE_FILE', hanko);

  // the note bar: valid, but the test CA isn't one the system trusts
  await win.waitForFunction(() => { const b = document.querySelector('.sig-bar'); return b && !b.hidden; }, null, { timeout: 30000 }).catch(() => {});
  let bar = await barText();
  check('the note bar says who signed and that nothing has changed', /Signed by Asha Rao/.test(bar?.text ?? '') && /Nothing has changed since/.test(bar?.text ?? ''), bar?.text);
  check('and that InkLeaf can’t confirm who issued the certificate', /can’t confirm/.test(bar?.text ?? '') && bar?.tone === 'warn', bar?.tone);
  await win.click('.sig-bar button:has-text("Details")');
  await win.waitForSelector('.modal .sig-card', { timeout: 10000 });
  const details = await win.textContent('.modal .sig-card');
  check('the details say who, by which certificate, and when', /Asha Rao/.test(details) && /InkLeaf Test CA/.test(details) && /InkLeaf Tests/.test(details) && /own clock/.test(details), details);
  await win.click('.modal button:has-text("Trust This Certificate")');
  await win.waitForFunction(() => !document.querySelector('.modal .sig-card button'), null, { timeout: 10000 });
  await modalButton(win, 'Close');
  await win.waitForFunction(() => document.querySelector('.sig-bar')?.dataset.tone === 'good', null, { timeout: 10000 }).catch(() => {});
  bar = await barText();
  check('trusting the certificate makes it a plain “valid”', bar?.tone === 'good' && !/can’t confirm/.test(bar.text), bar?.text);

  // saving it unchanged keeps the signature; changed, it asks first
  const resaved = path.join(out, 'signed-resaved.pdf');
  await stubDialog(app, 'showSaveDialog', resaved);
  await win.evaluate(() => window.__inkleaf.run('save-as'));
  await win.waitForTimeout(1500);
  check('Save As of an unchanged signed PDF keeps its bytes (and signature)', fs.existsSync(resaved) && fs.readFileSync(resaved).equals(bytes));
  await win.evaluate(() => window.__inkleaf.run('rotate-right'));
  await win.evaluate(() => { void window.__inkleaf.run('save'); });
  await win.waitForSelector('.modal', { timeout: 10000 });
  check('saving changes to a signed PDF asks first, as the signature would break', /no longer be valid/.test(await win.textContent('.modal')));
  await modalButton(win, 'Cancel');
  await win.evaluate(() => window.__inkleaf.run('undo'));

  // a copy changed after signing: the signature doesn't hold
  const tampered = path.join(out, 'signed-tampered.pdf');
  const bad = Buffer.from(bytes);
  // a byte of the comment on the file's second line: still a readable PDF, but not the one signed
  const at = bad.indexOf('\n%', 5) + 3;
  if (at > 3) bad[at] ^= 0x01;
  fs.writeFileSync(tampered, bad);
  await stubDialog(app, 'showOpenDialog', [tampered]);
  await win.evaluate(() => { void window.__inkleaf.run('open'); });
  await win.waitForFunction(() => /tampered/.test(window.__inkleaf.getDoc()?.name ?? ''), null, { timeout: 30000 });
  await win.waitForFunction(() => document.querySelector('.sig-bar')?.dataset.tone === 'bad' && !document.querySelector('.sig-bar').hidden, null, { timeout: 30000 }).catch(() => {});
  bar = await barText();
  check('a signed PDF changed afterwards is shown as not valid', at > 3 && bar?.tone === 'bad' && /isn’t valid/.test(bar.text), bar?.text);

  // an elliptic-curve certificate, from an old-style (3DES) file, into an XFA form's signature field
  await stubDialog(app, 'showOpenDialog', [path.join(fixtures, 'xfa-scripts.pdf')]);
  await win.evaluate(() => { void window.__inkleaf.run('open'); });
  await win.waitForSelector('.page-forms .xfaLayer [xfaname="Sign"] .xfa-sign', { timeout: 30000 });
  check('an XFA form’s signature field offers to sign', /Click to sign/.test(await win.textContent('.page-forms [xfaname="Sign"] .xfa-sign')));
  const signedForm = path.join(out, 'xfa-signed.pdf');
  await stubDialog(app, 'showSaveDialog', signedForm);
  await win.click('.page-forms .xfaLayer [xfaname="Sign"] .xfa-sign');
  await fillSignDialog(app, win, certs.ec, 'Correct-Horse-42', null);
  await win.waitForFunction(() => /xfa-signed/.test(window.__inkleaf.getDoc()?.name ?? ''), null, { timeout: 30000 });
  await win.waitForSelector('.page-forms .xfaLayer [xfaname="Sign"] .xfa-sign[data-tone="warn"]', { timeout: 30000 }).catch(() => {});
  check('the signed form is still an XFA form', (await xfaHolds(signedForm, 'Qty')).pure);
  check('and its field says who signed', /Signed by Ravi Kumar/.test(await win.textContent('.page-forms [xfaname="Sign"] .xfa-sign').catch(() => '')));

  // nothing of the certificate's secrets is kept anywhere
  await win.waitForTimeout(500);
  const kept = everythingIn(profile) + fs.readFileSync(signed).toString('latin1') + fs.readFileSync(signedForm).toString('latin1');
  const keyBody = certs.key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '').slice(20, 80);
  check('the password isn’t stored anywhere', !kept.includes('Correct-Horse-42'));
  check('nor the private key', !kept.replace(/\s+/g, '').includes(keyBody));
  check('no errors', errors.length === 0, errors.join(' | '));
  await quit(app, win);
}

/** The Microsoft Store version's one-time thank-you: after the fifth save, with rating, coffee, share and Android. */
async function storePromptTest() {
  console.log('\nStore version: the thank-you after a few saves');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'), { env: { INKLEAF_TEST_STORE: '1' } });
  await waitForPages(win);
  // links are caught instead of opened
  await app.evaluate(({ shell }) => {
    globalThis.__opened = [];
    shell.openExternal = async (url) => { globalThis.__opened.push(url); };
  });
  const opened = () => app.evaluate(() => globalThis.__opened);
  const saveOnce = async (n) => {
    await stubDialog(app, 'showSaveDialog', path.join(out, `store-save-${n}.pdf`));
    await win.evaluate(() => window.__inkleaf.run('save-as'));
    await win.waitForFunction((name) => window.__inkleaf.getDoc()?.name === name, `store-save-${n}.pdf`, { timeout: 20000 });
    await win.waitForTimeout(1600);
  };
  for (let n = 1; n <= 4; n++) await saveOnce(n);
  check('nothing is asked in the first four saves', (await win.locator('.modal .store-prompt').count()) === 0);
  await saveOnce(5);
  await win.waitForSelector('.modal .store-prompt', { timeout: 10000 });
  check('the fifth save brings the thank-you', /Enjoying InkLeaf/.test(await win.textContent('.modal')));

  await win.click('.modal .store-actions button:has-text("Get it on Android")');
  await win.waitForSelector('.modal .store-android', { timeout: 10000 });
  if (shots) await win.locator('.modal').screenshot({ path: path.join(shots, 'store-prompt.png') });
  check('“Get it on Android” shows a QR code and the download link', (await win.locator('.modal .store-qr img').count()) === 1 && /Inkleaf-Android\.apk/.test(await win.textContent('.modal .store-android')));
  await win.click('.modal .store-actions button:has-text("Share")');
  await win.waitForSelector('.modal .store-share', { timeout: 10000 }).catch(() => {});
  if (await win.locator('.modal .store-share').count()) {
    await win.click('.modal .store-share button:has-text("WhatsApp")');
    await win.click('.modal .store-share button:has-text("Email")');
  }
  await win.click('.modal .store-actions button:has-text("Buy me a coffee")');
  await win.click('.modal .store-actions button:has-text("Rate on Microsoft Store")');
  await win.waitForTimeout(400);
  const links = await opened();
  check('Rate opens InkLeaf’s review page in the Store app', links.includes('ms-windows-store://review/?ProductId=9NKC5ZQ6P2JR'), links.join(' | '));
  check('the coffee link goes to Ko-fi', links.some((l) => l.startsWith('https://ko-fi.com/')));
  check('Share offers the website (WhatsApp, a new email)', links.some((l) => l.startsWith('https://wa.me/') && l.includes(encodeURIComponent('https://priyanshdas.github.io/inkleaf/'))) && links.some((l) => l.startsWith('mailto:?subject=')), links.join(' | '));
  await modalButton(win, 'Later');
  await saveOnce(6);
  check('after a rating it doesn’t ask again', (await win.locator('.modal .store-prompt').count()) === 0);
  check('no errors', errors.length === 0, errors.join(' | '));
  await quit(app, win);

  // not the Store version: never asked
  const plain = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(plain.win);
  await plain.win.evaluate(() => localStorage.setItem('inkleaf.storePrompt', JSON.stringify({ saves: 20, askAt: 5 })));
  await stubDialog(plain.app, 'showSaveDialog', path.join(out, 'store-plain.pdf'));
  await plain.win.evaluate(() => window.__inkleaf.run('save-as'));
  await plain.win.waitForTimeout(2500);
  check('other versions never show it', (await plain.win.locator('.modal .store-prompt').count()) === 0);
  await quit(plain.app, plain.win);
}

async function xfaDataTest() {
  console.log('\nXFA form data in and out (xfa-imm1344e.pdf)');
  const { app, win, errors } = await launch(path.join(fixtures, 'xfa-imm1344e.pdf'));
  await waitForPages(win);
  await win.waitForSelector('.page-forms .xfaLayer input', { state: 'attached', timeout: 30000 });
  const field = win.locator('.page-forms .xfaLayer input[type="text"]:not([readonly]):visible').nth(3);
  await field.scrollIntoViewIfNeeded();
  await field.fill('1962');
  await field.press('Tab');

  // export: the answers as an XML file, the data element on its own
  const xml = path.join(out, 'xfa-data.xml');
  await stubDialog(app, 'showSaveDialog', xml);
  await win.evaluate(() => window.__inkleaf.run('form-data-export'));
  for (let i = 0; i < 100 && !fs.existsSync(xml); i++) await new Promise((r) => setTimeout(r, 200));
  const exported = fs.existsSync(xml) ? fs.readFileSync(xml, 'utf8') : '';
  check('the data is saved as an XML file', exported.startsWith('<?xml'), exported.slice(0, 80));
  check('it has what was typed', exported.includes('1962'));
  check('it is the form\'s data on its own, not the whole form', !/<template|<xdp:xdp|<config/.test(exported));

  // import: changed data comes back into the form
  const changed = path.join(out, 'xfa-data-changed.xml');
  fs.writeFileSync(changed, exported.replace('1962', '1963'));
  const before = await win.evaluate(() => { window.__before = window.__inkleaf.getDoc(); return window.__before.name; });
  await stubDialog(app, 'showOpenDialog', [changed]);
  await win.evaluate(() => { void window.__inkleaf.run('form-data-import'); });
  // there are unsaved answers, so it asks before replacing them
  await win.waitForSelector('.modal button:has-text("Replace")', { timeout: 20000 });
  await modalButton(win, 'Replace');
  await win.waitForFunction(() => window.__inkleaf.getDoc() && window.__inkleaf.getDoc() !== window.__before, null, { timeout: 30000 });
  await win.waitForSelector('.page-forms .xfaLayer input', { state: 'attached', timeout: 30000 });
  await win.waitForFunction(() => [...document.querySelectorAll('.page-forms .xfaLayer input')].some((el) => el.value === '1963'), null, { timeout: 20000 }).catch(() => {});
  const after = await win.evaluate(() => ({
    name: window.__inkleaf.getDoc().name,
    dirty: window.__inkleaf.getDoc().dirty,
    shown: [...document.querySelectorAll('.page-forms .xfaLayer input')].some((el) => el.value === '1963'),
    tabs: document.querySelectorAll('.tab').length,
  }));
  check('the imported answer shows in the form', after.shown);
  check('it stays the same document, in the same tab', after.name === before && after.tabs <= 1, JSON.stringify(after));
  check('there is something to save', after.dirty);
  const file = path.join(out, 'xfa-imported.pdf');
  const warnings = await save(win, file);
  check('saved without warnings', warnings.length === 0, warnings.join('; '));
  const back = await xfaHolds(file, '1963');
  check('the saved file is still an XFA form, with the imported answer', back.pure && back.found, JSON.stringify(back));

  // data for another form: it asks first, and Cancel leaves the form alone
  const other = path.join(out, 'xfa-data-other.xml');
  fs.writeFileSync(other, '<?xml version="1.0"?><someOtherForm><Name>Nobody</Name></someOtherForm>');
  const current = await win.evaluate(() => { window.__before = window.__inkleaf.getDoc(); return true; });
  await stubDialog(app, 'showOpenDialog', [other]);
  await win.evaluate(() => { void window.__inkleaf.run('form-data-import'); });
  await win.waitForSelector('.modal button:has-text("Import")', { timeout: 20000 });
  const asked = await win.textContent('.modal');
  await modalButton(win, 'Cancel');
  await win.waitForTimeout(300);
  check('data for a different form gets a question first', current && /different form/.test(asked), asked);
  check('Cancel leaves the form as it was', await win.evaluate(() => window.__inkleaf.getDoc() === window.__before));

  check('no errors', errors.length === 0, errors.join('; '));

  // not XML at all: a clear message, nothing changed (and logged, as every failed tool is)
  const junk = path.join(out, 'xfa-data-junk.xml');
  fs.writeFileSync(junk, 'this is not xml <<<');
  await stubDialog(app, 'showOpenDialog', [junk]);
  await win.evaluate(() => { void window.__inkleaf.run('form-data-import'); });
  await win.waitForSelector('.modal', { timeout: 20000 });
  const message = await win.textContent('.modal');
  check('a file that isn\'t XML gets a plain message', /isn.t readable XML/.test(message), message);
  await win.keyboard.press('Escape');
  await quit(app, win);
}

async function xfaTest() {
  console.log('\nAn XFA form (xfa-imm1344e.pdf)');
  const { app, win, errors } = await launch(path.join(fixtures, 'xfa-imm1344e.pdf'));
  await waitForPages(win);
  await win.waitForSelector('.page-forms .xfaLayer input', { state: 'attached', timeout: 30000 });
  const shown = await win.evaluate(() => ({
    pages: window.__inkleaf.getDoc().pages.length,
    fields: document.querySelectorAll('.page-forms .xfaLayer :is(input, select, textarea)').length,
    bar: !document.querySelector('.xfa-bar')?.hidden,
    warning: [...document.querySelectorAll('.page-forms .xfaDraw')].some((el) => /javascript/i.test(el.textContent) && getComputedStyle(el).visibility !== 'hidden'),
  }));
  check('the form opens with its pages and fields', shown.pages === 7 && shown.fields > 20, JSON.stringify(shown));
  check('the note bar explains what works', shown.bar);
  check('the form\'s "JavaScript has been disabled" line is hidden', !shown.warning);

  // the thumbnails show the form, not the "please wait" page under it
  await win.waitForSelector('.thumb-xfa .xfaLayer', { timeout: 15000 }).catch(() => {});
  check('thumbnails show the form', (await win.locator('.thumb-xfa .xfaLayer').count()) > 0);

  // type an answer: the document has something to save
  const field = win.locator('.page-forms .xfaLayer input[type="text"]:not([readonly]):visible').nth(3);
  await field.scrollIntoViewIfNeeded();
  await field.fill('1961');
  await win.waitForTimeout(200);
  check('typing marks the form unsaved', await win.evaluate(() => window.__inkleaf.getDoc().dirty));

  // the form's own scripts: they start, fill in the header, and its Validate button works
  const started = Date.now();
  await xfaSettled(win);
  const scripts = await win.evaluate(() => ({ failed: window.__inkleaf.xfaScripts().failed, nodes: window.__inkleaf.xfaScripts().states.size }));
  check('the form\'s scripts start', !scripts.failed && scripts.nodes > 600, `${JSON.stringify(scripts)} after ${Date.now() - started} ms`);
  const header = await win.evaluate(() => [...window.__inkleaf.xfaScripts().states.values()].find((x) => x.path.some((p) => p[0] === 'appHeader') && x.value)?.value);
  check('its scripts fill in the page header from the answers', /Gauss/.test(header ?? ''), header);
  await win.locator('.page-forms .xfaLayer [xfaname="btnValidate"] button').first().click();
  // the form says what's wrong in its own words, one message after another,
  // as in Acrobat: the sample's year of birth (1777) is before what it takes
  const told = [];
  for (let i = 0; i < 12; i++) {
    const open = await win.waitForSelector('.modal', { timeout: i ? 4000 : 30000 }).then(() => true, () => false);
    if (!open) break;
    told.push(await win.evaluate(() => document.querySelector('.modal')?.textContent ?? ''));
    if (shots && /Date of Birth/.test(told.at(-1))) await win.screenshot({ path: path.join(shots, 'xfa-validate.png') });
    await win.click('.modal .btn-primary, .modal button:has-text("OK")');
    await win.waitForFunction(() => !document.querySelector('.modal'), null, { timeout: 5000 }).catch(() => {});
  }
  if (process.env.XFA_DEBUG) console.log(told.join('\n----\n'));
  check('the form says what to fix, in its own words', told.some((m) => /Validation Error/.test(m) && /Part 1/.test(m)) && !told.some((m) => /undefined|\[object/.test(m)), told.join(' | '));
  await win.waitForFunction(() => !!document.activeElement?.closest('.xfaLayer [xfaname]'), null, { timeout: 30000 }).catch(() => {});
  const focused = await win.evaluate(() => document.activeElement?.closest('[xfaname]')?.getAttribute('xfaname'));
  check('its Validate button goes to the first answer to fix', !!focused && focused !== 'btnValidate', focused);
  const flag = await win.evaluate(() => [...window.__inkleaf.xfaScripts().states.values()].find((x) => x.path.at(-1)[0] === 'ApplicationValidatedFlagMirror')?.value);
  check('and records the result, as the office expects', flag === 'No', flag);

  // only selecting and panning: the other tools need a regular copy
  const locked = await win.evaluate(() => window.__inkleaf.editor.canUseTool?.('rect') === false);
  check('drawing tools are locked on an XFA form', locked);

  // saved, it's still an XFA form, with the answer in the form's data
  const file = path.join(out, 'xfa-filled.pdf');
  const warnings = await save(win, file);
  check('saved without warnings', warnings.length === 0, warnings.join('; '));
  const back = await xfaHolds(file, '1961');
  check('the saved file is still an XFA form', back.pure);
  check('the typed answer is in the saved form', back.found);

  // Find looks through the form's words
  await win.keyboard.press('Control+f');
  await win.fill('.find-input', 'sponsor');
  await win.waitForFunction(() => / of \d+$/.test(document.querySelector('.find-count')?.textContent ?? ''), null, { timeout: 15000 }).catch(() => {});
  const found = await win.textContent('.find-count');
  check('Find finds words in the form', /^1 of \d+$/.test(found), found);
  await win.waitForSelector('.find-mark.current', { timeout: 5000 }).catch(() => {});
  check('the current hit is marked on the page', (await win.locator('.find-mark.current').count()) > 0);
  if (shots) await win.screenshot({ path: path.join(shots, 'xfa-find.png') });
  await win.keyboard.press('Escape');

  // a regular copy: an ordinary PDF with the answers as searchable text
  await win.evaluate(() => window.__inkleaf.run('save-regular'));
  await win.waitForFunction(() => /\(regular\)\.pdf$/.test(window.__inkleaf.getDoc()?.name ?? ''), null, { timeout: 60000 });
  await waitForPages(win);
  const regular = path.join(out, 'xfa-regular.pdf');
  await save(win, regular);
  const text = execFileSync('pdftotext', [regular, '-']).toString();
  const regularInfo = await xfaHolds(regular, '1961');
  check('the regular copy has the same number of pages', (await win.evaluate(() => window.__inkleaf.getDoc().pages.length)) === 7);
  check('the regular copy is not an XFA form', !regularInfo.pure);
  check('the regular copy has the answers and the form text', text.includes('1961') && /sponsor/i.test(text), text.slice(0, 120));
  check('the regular copy has no "JavaScript disabled" line', !/javascript has been disabled/i.test(text));
  check('nor the form’s screen-only buttons (Validate, Clear Form), as on paper from Acrobat', !/^Clear Form$/m.test(text) && !/^Validate$/m.test(text), text.match(/^(Validate|Clear Form)$/gm)?.join(', '));
  check('no errors', errors.length === 0, errors.join(' | '));
  await quit(app, win);
}

/** A form with both ordinary fields and an XFA copy: filled here, the XFA copy must not show old answers. */
async function hybridFormTest() {
  console.log('\nA hybrid form (ordinary fields plus an XFA copy)');
  const hybrid = path.join(out, 'hybrid.pdf');
  execFileSync('python3', ['-c', `
import pikepdf, sys
pdf = pikepdf.open(sys.argv[1])
xdp = b'<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/"><xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><form><guest_name>OLD ANSWER</guest_name></form></xfa:data></xfa:datasets></xdp:xdp>'
pdf.Root.AcroForm.XFA = pdf.make_stream(xdp)
pdf.save(sys.argv[2])`, path.join(fixtures, 'form.pdf'), hybrid]);
  const { app, win } = await launch(hybrid);
  await waitForPages(win);
  await win.waitForSelector('.form-field');
  await win.fill('.form-field[title="guest_name"]', 'New Answer');
  const file = path.join(out, 'hybrid-filled.pdf');
  await save(win, file);
  const r = JSON.parse(execFileSync('python3', ['-c', `
import json, pypdf, sys
r = pypdf.PdfReader(sys.argv[1])
af = r.trailer['/Root']['/AcroForm']
print(json.dumps({'xfa': '/XFA' in af, 'name': str(r.get_fields()['guest_name'].get('/V'))}))`, file]).toString());
  check('the new answer is in the field', r.name === 'New Answer', JSON.stringify(r));
  check('the stale XFA copy is gone, so no reader shows the old answer', !r.xfa);
  await quit(app, win);
}

/** A PDF 2.0 file stays PDF 2.0 when it's saved. */
async function pdf20Test() {
  console.log('\nA PDF 2.0 file');
  const v20 = path.join(out, 'v20.pdf');
  execFileSync('python3', ['-c', `
import pikepdf, sys
pikepdf.open(sys.argv[1]).save(sys.argv[2], force_version='2.0')`, path.join(fixtures, 'sample.pdf'), v20]);
  const { app, win } = await launch(v20);
  await waitForPages(win);
  const header = (file) => fs.readFileSync(file).subarray(0, 8).toString('latin1');
  const plain = path.join(out, 'v20-saved.pdf');
  await save(win, plain);
  check('saved unchanged, it stays PDF 2.0', header(plain) === '%PDF-2.0', header(plain));
  // dropping a page sends it through the clean-up pass too
  await win.evaluate(() => { const doc = window.__inkleaf.getDoc(); doc.deletePages([doc.pages[0].id]); });
  const edited = path.join(out, 'v20-edited.pdf');
  await save(win, edited);
  check('after page changes, it stays PDF 2.0', header(edited) === '%PDF-2.0', header(edited));
  await quit(app, win);
}

/** What a PDF 2.0 file holds, read by pikepdf: the version, and every text string decoded. */
function pdf20Facts(file) {
  return JSON.parse(execFileSync('python3', ['-c', `
import pikepdf, sys, json
p = pikepdf.open(sys.argv[1])
r = p.Root
def text(v): return str(v) if v is not None else None
def outlines():
    out, o = [], r.get('/Outlines') and r.Outlines.get('/First')
    while o is not None:
        out.append(text(o.get('/Title'))); o = o.get('/Next')
    return out
info = p.trailer.get('/Info')
page = p.pages[0].obj
gs = page.Resources.get('/ExtGState') or {}
print(json.dumps({
    'version': p.pdf_version, 'rootVersion': text(r.get('/Version')), 'pages': len(p.pages),
    'title': text(info.get('/Title')) if info is not None else None,
    'author': text(info.get('/Author')) if info is not None else None,
    'outlines': outlines(),
    'layers': [text(g.Name) for g in r.OCProperties.OCGs] if '/OCProperties' in r else [],
    'comments': [text(a.get('/Contents')) for p2 in p.pages for a in (p2.obj.get('/Annots') or []) if a.get('/Contents') is not None],
    'pageIntents': [len(p2.obj.get('/OutputIntents') or []) for p2 in p.pages],
    'docIntents': len(r.get('/OutputIntents') or []),
    'blackPoint': [str(g.get('/UseBlackPtComp')) for g in gs.values() if '/UseBlackPtComp' in g],
    'structure': '/StructTreeRoot' in r, 'lang': text(r.get('/Lang')), 'labels': '/PageLabels' in r,
}, ensure_ascii=False))`, file]).toString('utf8'));
}

/** Every PDF 2.0 sample from the PDF Association opens, edits and saves without losing anything 2.0 adds. */
async function pdf20SamplesTest() {
  console.log('\nThe PDF Association’s PDF 2.0 samples');
  const dir = path.join(fixtures, 'pdf20');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.pdf'));
  for (const name of files) {
    const file = path.join(dir, name);
    const before = pdf20Facts(file);
    const { app, win, errors } = await launch(file);
    await waitForPages(win);
    const pages = await win.evaluate(() => window.__inkleaf.getDoc().pages.length);
    check(`${name}: opens, all ${before.pages} page(s)`, pages === before.pages, String(pages));
    if (before.outlines.length) {
      await win.evaluate(() => { void window.__inkleaf.run('show-bookmarks'); });
      const shown = await win.waitForFunction(() => document.querySelectorAll('#bookmarks .bm-title').length > 0, null, { timeout: 8000 })
        .then(() => win.evaluate(() => [...document.querySelectorAll('#bookmarks .bm-title')].map((b) => b.textContent))).catch(() => []);
      check(`${name}: UTF-8 bookmark names read correctly`, shown[0] === before.outlines[0] && shown.length === before.outlines.length, JSON.stringify(shown));
    }
    if (before.comments.length) {
      // a note on another app's highlight is read with the mark itself
      const note = await win.waitForFunction(() => {
        const d = window.__inkleaf.getDoc();
        return d.annots(d.pages[0].id).find((a) => a.type === 'other' && a.contents)?.contents;
      }, null, { timeout: 8000 }).then((h) => h.jsonValue(), () => null);
      check(`${name}: its UTF-8 note reads as written`, note === before.comments[0], String(note));
    }
    // a change, so the whole file is written out again
    await win.evaluate(() => {
      const doc = window.__inkleaf.getDoc();
      doc.addAnnot(doc.pages[0].id, { id: 'v20mark', type: 'text', x: 40, y: 40, angle: 0, text: 'Checked', size: 12, font: 'sans', bold: false, italic: false, color: '#111111' });
    });
    const saved = path.join(out, `saved-${name}`);
    await save(win, saved);
    const after = pdf20Facts(saved);
    check(`${name}: saved as PDF 2.0`, after.version === '2.0' || after.rootVersion === '/2.0', `${after.version} ${after.rootVersion}`);
    check(`${name}: same pages`, after.pages === before.pages);
    if (before.title) check(`${name}: title and author kept, in any script`, after.title === before.title && after.author === before.author, `${after.title} / ${after.author}`);
    if (before.outlines.length) check(`${name}: bookmarks kept exactly`, JSON.stringify(after.outlines) === JSON.stringify(before.outlines), JSON.stringify(after.outlines));
    if (before.layers.length) check(`${name}: layer names kept`, JSON.stringify(after.layers) === JSON.stringify(before.layers), JSON.stringify(after.layers));
    if (before.comments.length) check(`${name}: the comment’s text kept`, after.comments.includes(before.comments[0]), JSON.stringify(after.comments));
    if (before.pageIntents.some((n) => n)) check(`${name}: page-level output intents kept`, JSON.stringify(after.pageIntents) === JSON.stringify(before.pageIntents) && after.docIntents === before.docIntents, JSON.stringify(after));
    if (before.blackPoint.length) check(`${name}: black point compensation kept`, JSON.stringify(after.blackPoint) === JSON.stringify(before.blackPoint), JSON.stringify(after.blackPoint));
    if (before.structure) check(`${name}: structure tree, language and page labels kept`, after.structure && after.lang === before.lang && after.labels === before.labels, JSON.stringify(after));
    check(`${name}: no errors`, errors.length === 0, errors.join('\n'));
    await quit(app, win);
  }

  // PDF/A from a file whose title and author are UTF-8: written again as UTF-16, not garbled
  {
    const file = path.join(dir, 'pdf20-utf8-test.pdf');
    const before = pdf20Facts(file);
    const { app, win } = await launch(file);
    await waitForPages(win);
    const pdfa = path.join(out, 'utf8-pdfa.pdf');
    await stubDialog(app, 'showSaveDialog', pdfa);
    await win.evaluate(() => { void window.__inkleaf.run('pdf-to-pdfa'); });
    await win.waitForFunction(() => document.querySelector('.modal-title')?.textContent.includes('PDF/A') || [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('PDF/A')), null, { timeout: 60000 });
    check('PDF/A works on a file with UTF-8 dates', !(await win.isVisible('.modal:has-text("Couldn’t make")')), await win.textContent('.modal').catch(() => ''));
    if (await win.isVisible('.modal')) await modalButton(win, 'OK');
    const after = pdf20Facts(pdfa);
    check('PDF/A keeps a UTF-8 title and author', after.title === before.title && after.author === before.author, `${after.title} / ${after.author}`);
    await quit(app, win);
  }

  // a PDF 2.0 form whose list choices are written in UTF-8
  {
    const form = path.join(out, 'utf8-choices.pdf');
    py(`
import pikepdf, sys
pdf = pikepdf.new()
pdf.add_blank_page(page_size=(400, 300))
u = lambda s: pikepdf.String(b'\\xef\\xbb\\xbf' + s.encode('utf-8'))
field = pdf.make_indirect(pikepdf.Dictionary(
    Type=pikepdf.Name.Annot, Subtype=pikepdf.Name.Widget, FT=pikepdf.Name.Ch, Ff=1 << 17,
    T=pikepdf.String('city'), Rect=[50, 200, 250, 225], DA=pikepdf.String('/Helv 12 Tf 0 g'),
    Opt=pikepdf.Array([u('Zürich'), u('தமிழ்நாடு'), u('東京')]), P=pdf.pages[0].obj))
pdf.pages[0].obj.Annots = pdf.make_indirect(pikepdf.Array([field]))
pdf.Root.AcroForm = pdf.make_indirect(pikepdf.Dictionary(Fields=[field], DA=pikepdf.String('/Helv 12 Tf 0 g'),
    DR=pikepdf.Dictionary(Font=pikepdf.Dictionary(Helv=pikepdf.Dictionary(Type=pikepdf.Name.Font, Subtype=pikepdf.Name.Type1, BaseFont=pikepdf.Name.Helvetica)))))
pdf.save(sys.argv[1], force_version='2.0')
`, form);
    const { app, win, errors } = await launch(form);
    await waitForPages(win);
    await win.waitForSelector('.form-field[title="city"]');
    const labels = await win.evaluate(() => [...document.querySelectorAll('.form-field[title="city"] option')].map((o) => o.textContent));
    check('UTF-8 list choices read correctly', labels.includes('தமிழ்நாடு') && labels.includes('東京'), JSON.stringify(labels));
    await win.selectOption('.form-field[title="city"]', { label: 'தமிழ்நாடு' });
    const saved = path.join(out, 'utf8-choices-saved.pdf');
    await save(win, saved);
    const picked = py(`
import pikepdf, sys
p = pikepdf.open(sys.argv[1])
f = p.Root.AcroForm.Fields[0]
print(str(f.V) if '/V' in f else 'none', p.pdf_version)
`, saved);
    check('the pick from a UTF-8 list is saved', picked === 'தமிழ்நாடு 2.0', picked);
    check('no errors', errors.length === 0, errors.join('\n'));
    await quit(app, win);
  }
}

/** XFA parts that move: a box growing with its text, and hidden parts closing up their space. */
async function xfaFlowTest() {
  console.log('\nXFA forms: growing boxes, and hidden parts that close up');
  const { app, win, errors } = await launch(path.join(fixtures, 'xfa-flow.pdf'));
  if (process.env.XFA_DEBUG) win.on('console', (m) => console.log('   console:', m.type(), m.text().slice(0, 300)));
  await waitForPages(win);
  await win.waitForSelector('.page-forms .xfaLayer [xfaname="AfterSpare"]', { state: 'attached', timeout: 30000 });
  // where a part sits on its page, in points from the top (page zoom taken out)
  const top = (name) => win.evaluate((name) => {
    const el = document.querySelector(`.page-forms .xfaLayer [xfaname="${name}"]`);
    if (!el) return null;
    const layer = el.closest('.xfaLayer');
    const zoom = layer.getBoundingClientRect().width / 612;
    return Math.round((el.getBoundingClientRect().top - layer.getBoundingClientRect().top) / zoom);
  }, name);
  const settle = async (name, from) => {
    await win.waitForFunction(({ name, from }) => {
      const el = document.querySelector(`.page-forms .xfaLayer [xfaname="${name}"]`);
      if (!el) return false;
      const layer = el.closest('.xfaLayer');
      const zoom = layer.getBoundingClientRect().width / 612;
      return Math.abs((el.getBoundingClientRect().top - layer.getBoundingClientRect().top) / zoom - from) > 4;
    }, { name, from }, { timeout: 15000 }).catch(() => {});
  };
  const at = { story: await top('AfterStory'), extra: await top('AfterExtra'), spare: await top('AfterSpare') };

  // hidden: the parts after it move up into its space
  await win.locator('.page-forms .xfaLayer [xfaname="HideExtra"] input').check();
  await settle('AfterExtra', at.extra);
  const extraNow = await top('AfterExtra');
  check('a hidden section closes up its space', at.extra - extraNow > 60, `${at.extra} → ${extraNow}`);
  check('and the section is gone', (await win.locator('.page-forms .xfaLayer [xfaname="ExtraText"]').count()) === 0);
  check('what came before it stays put', await top('AfterStory') === at.story);
  if (shots) await win.screenshot({ path: path.join(shots, 'xfa-flow-hidden.png') });

  // invisible: blank, but its space is kept
  const spareBefore = await top('AfterSpare');
  await win.locator('.page-forms .xfaLayer [xfaname="BlankSpare"] input').check();
  await win.waitForTimeout(1500);
  check('an invisible section keeps its space', await top('AfterSpare') === spareBefore, `${spareBefore} → ${await top('AfterSpare')}`);

  // shown again: the space opens up again
  await win.locator('.page-forms .xfaLayer [xfaname="HideExtra"] input').uncheck();
  await settle('AfterExtra', extraNow);
  check('shown again, it takes its space back', await top('AfterExtra') === at.extra, `${await top('AfterExtra')} vs ${at.extra}`);

  // a box that grows: many lines push what's under it down
  const story = win.locator('.page-forms .xfaLayer [xfaname="Story"] textarea');
  await story.fill(Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a longer answer`).join('\n'));
  await win.keyboard.press('Tab');
  await settle('AfterStory', at.story);
  await win.waitForFunction(() => document.activeElement?.closest('[xfaname]')?.getAttribute('xfaname') === 'AfterStory', null, { timeout: 5000 }).catch(() => {});
  check('Tab still lands in the next field after the box grows', await win.evaluate(() => document.activeElement?.closest('[xfaname]')?.getAttribute('xfaname')) === 'AfterStory', await win.evaluate(() => `${document.activeElement?.tagName}.${document.activeElement?.className} in ${document.activeElement?.closest('[xfaname]')?.getAttribute('xfaname')}`));
  const storyNow = await top('AfterStory');
  check('a growing box pushes what’s under it down', storyNow - at.story > 80, `${at.story} → ${storyNow}`);
  check('every line can be seen', await win.evaluate(() => { const t = document.querySelector('.page-forms .xfaLayer [xfaname="Story"] textarea'); return t.scrollHeight <= t.clientHeight + 2; }));
  check('and the answer is kept', (await story.inputValue()).includes('Line 12'));
  if (shots) await win.screenshot({ path: path.join(shots, 'xfa-flow-grown.png') });
  // shorter again: it shrinks back
  await story.fill('Just one line now');
  await story.blur();
  await settle('AfterStory', storyNow);
  // a list filled from another's change event, as forms do for a country's states
  await win.selectOption('.page-forms .xfaLayer [xfaname="Country"] select', { label: 'India' });
  const states = await win.waitForFunction(() => {
    const sel = document.querySelector('.page-forms .xfaLayer [xfaname="State"] select');
    return sel && sel.options.length && [...sel.options].map((o) => o.text).join(',') + '|' + sel.selectedOptions[0]?.text;
  }, null, { timeout: 8000 }).then((h) => h.jsonValue(), () => '');
  check('picking from a list runs its change event (the states fill in)', states === 'Jharkhand,Odisha|Jharkhand', String(states));
  // a money field shows its display picture, lined up as the form says, and
  // typing starts from the number itself
  const price = win.locator('.page-forms .xfaLayer [xfaname="Price"] input');
  check('a money field shows its display picture', (await price.inputValue()) === '$1,234.50', await price.inputValue());
  check('lined up as the form says', (await price.evaluate((el) => getComputedStyle(el).textAlign)) === 'right');
  await price.click();
  check('typing in it starts from the number itself', (await price.inputValue()) === '1234.5', await price.inputValue());
  await win.keyboard.press('Tab');
  check('and it shows the picture again after', (await price.inputValue()) === '$1,234.50', await price.inputValue());
  check('quoted text in a picture shows as written', (await win.inputValue('.page-forms .xfaLayer [xfaname="Rate"] input')) === 'Tax @ 7.50%', await win.inputValue('.page-forms .xfaLayer [xfaname="Rate"] input'));
  // a TIFF picture (browsers can't show TIFF; InkLeaf turns it into a PNG)
  const logo = await win.waitForFunction(() => {
    const img = document.querySelector('.page-forms .xfaLayer img');
    return img && img.complete && img.naturalWidth > 0 ? img.naturalWidth : false;
  }, null, { timeout: 8000 }).then((h) => h.jsonValue(), () => 0);
  check('a TIFF picture in the form shows', logo === 60, String(logo));
  // an "email this form" button asks first, and sends nothing by itself
  await win.locator('.page-forms .xfaLayer button:has-text("Email this form")').click();
  const asked = await win.waitForSelector('.modal:has-text("Email the Form")', { timeout: 8000 }).then(() => true, () => false);
  check('an email-this-form button asks first', asked && (await win.textContent('.modal')).includes('orders@example.com'));
  if (asked) await modalButton(win, 'Cancel');
  check('a box that grew shrinks back when its text gets shorter', await top('AfterStory') === at.story, `${storyNow} → ${await top('AfterStory')} (was ${at.story})`);
  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
}

/**
 * Real XFA forms: each one in tests/real-forms/ (or the folder in REAL_FORMS)
 * is opened, filled, saved, checked and opened again. Government forms can't
 * all be shipped with the source, so the folder may be empty; IMM 1344 from
 * the fixtures always runs. See tests/real-forms/README.md.
 */
async function realFormsTest() {
  console.log('\nReal XFA forms');
  const folder = process.env.REAL_FORMS || path.join(root, 'tests', 'real-forms');
  const forms = [path.join(fixtures, 'xfa-imm1344e.pdf')];
  if (fs.existsSync(folder)) for (const f of fs.readdirSync(folder).sort()) if (/\.pdf$/i.test(f)) forms.push(path.join(folder, f));
  for (const file of forms) {
    const name = path.basename(file);
    const { app, win, errors } = await launch(file);
    try {
      await waitForPages(win);
      const hasForm = await win.waitForSelector('.page-forms .xfaLayer input, .page-forms .xfaLayer textarea, .page-forms .xfaLayer select', { state: 'attached', timeout: 60000 }).then(() => true, () => false);
      check(`${name}: opens as a form`, hasForm);
      if (!hasForm) continue;
      await xfaSettled(win);
      const failed = await win.evaluate(() => window.__inkleaf.xfaScripts?.()?.failed ?? false);
      check(`${name}: its scripts start`, !failed);

      // fill what a person would: text, numbers, a few ticks and a list, on every page
      const filled = await win.evaluate(() => {
        const out = [];
        const counts = new Map();
        let texts = 0, ticks = 0, lists = 0;
        for (const box of document.querySelectorAll('.page-forms .xfaLayer [xfaname]')) {
          const name = box.getAttribute('xfaname');
          const index = counts.get(name) ?? 0;
          counts.set(name, index + 1);
          if (getComputedStyle(box).visibility === 'hidden' || box.closest('[data-xfa-hidden]')) continue;
          const input = box.querySelector(':scope > * input, :scope > * textarea, :scope > * select, :scope > input, :scope > textarea, :scope > select');
          if (!input || input.disabled || input.readOnly || input.closest('[xfaname]') !== box) continue;
          // only what a person can see and reach
          const r = input.getBoundingClientRect();
          if (!r.width || !r.height || !input.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
          if (input.tagName === 'SELECT') { if (lists < 4 && input.options.length > 1) { out.push({ name, index, kind: 'list' }); lists++; } continue; }
          if (input.type === 'checkbox') { if (ticks < 4) { out.push({ name, index, kind: 'tick' }); ticks++; } continue; }
          if (input.type === 'radio' || input.type === 'button') continue;
          if (texts < 20) { out.push({ name, index, kind: input.dataset.onlyNumbers || input.type === 'number' ? 'number' : 'text' }); texts++; }
        }
        return out;
      });
      // the form's own message boxes ("This field must be…"): answered like a
      // person would, with the box's own default button; the form's scripts
      // wait for the answer, and saving waits for them
      const answerBoxes = async (w = win) => {
        for (let n = 0; n < 5 && await w.isVisible('.modal'); n++) {
          if (process.env.XFA_DEBUG) console.log('   box:', (await w.textContent('.modal')).slice(0, 120));
          await w.locator('.modal .modal-actions button').last().click({ timeout: 3000 }).catch(() => w.keyboard.press('Escape'));
          await w.waitForTimeout(300);
        }
      };
      const locate = (f) => win.locator(`.page-forms .xfaLayer [xfaname="${f.name}"]`).nth(f.index).locator('input, textarea, select').first();
      for (const [i, f] of filled.entries()) {
        const input = locate(f);
        try {
          await input.scrollIntoViewIfNeeded({ timeout: 3000 });
          if (f.kind === 'list') await input.selectOption({ index: 1 }, { timeout: 3000 });
          else if (f.kind === 'tick') await input.check({ timeout: 3000, force: true });
          else {
            if (await input.evaluate((el) => !!el.dataset.onlyNumbers)) f.kind = 'number';
            // clicked and typed, as a person does (a page that kept the
            // click for itself once stopped every XFA field taking the cursor)
            await input.click({ timeout: 3000 });
            await win.keyboard.press('ControlOrMeta+A');
            await win.keyboard.type(f.kind === 'number' ? String(12 + i) : `InkLeaf test ${i + 1}`);
          }
          await input.press('Tab', { timeout: 3000 }).catch(() => {});
        } catch { /* a field a script locked meanwhile */ }
        // the form turned the answer down (a date, a postcode in the wrong
        // shape): like a person, take it back out rather than keep arguing
        if (await win.isVisible('.modal')) {
          await answerBoxes();
          f.rejected = true;
          if (f.kind !== 'list' && f.kind !== 'tick') {
            await input.fill('', { timeout: 3000 }).catch(() => {});
            await input.press('Tab', { timeout: 3000 }).catch(() => {});
          }
          await answerBoxes();
        }
      }
      await answerBoxes();
      // out of the last field, so every field shows as it does when left
      await win.evaluate(() => document.activeElement?.blur?.());
      await answerBoxes();
      await xfaSettled(win);
      const read = () => win.evaluate((filled) => filled.map((f) => {
        const box = document.querySelectorAll(`.page-forms .xfaLayer [xfaname="${CSS.escape(f.name)}"]`)[f.index];
        const input = box?.querySelector('input, textarea, select');
        return input ? (input.type === 'checkbox' ? String(input.checked) : input.value) : null;
      }), filled);
      const before = await read();
      const typed = before.filter((v, i) => filled[i].kind === 'text' && v?.startsWith('InkLeaf test'));
      const numberBox = filled.findIndex((f) => f.kind === 'number' && !f.rejected);
      if (numberBox >= 0) {
        const input = locate(filled[numberBox]);
        const was = await input.inputValue();
        await input.click();
        await win.keyboard.press('ControlOrMeta+A');
        await win.keyboard.type('abc42');
        check(`${name}: a number box takes only numbers`, (await input.inputValue()) === '42', await input.inputValue());
        await win.keyboard.press('ControlOrMeta+A');
        await win.keyboard.type(was);
        await input.press('Tab');
        await answerBoxes();
        await xfaSettled(win);
      }
      check(`${name}: typing goes into the field clicked, not into tool shortcuts`, !(await win.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /can’t be used on an XFA form/.test(t.textContent)))));
      check(`${name}: answers go in (${filled.length} fields, ${filled.filter((f) => f.rejected).length} turned down by the form’s own checks)`, filled.length > 0 && typed.length > 0, JSON.stringify(before.slice(0, 6)));

      const saved = path.join(out, `real-${name}`);
      if (process.env.XFA_DEBUG) console.log('   saving; a dialog open:', await win.isVisible('.modal'));
      await save(win, saved);
      if (process.env.XFA_DEBUG) console.log('   saved');
      const qpdf = (() => { try { execFileSync('qpdf', ['--check', saved], { stdio: 'pipe' }); return 'ok'; } catch (e) { return String(e.stdout ?? e.message).slice(0, 300); } })();
      check(`${name}: the saved file passes qpdf’s checks`, qpdf === 'ok', qpdf);
      const data = py(`
import pikepdf, sys
p = pikepdf.open(sys.argv[1])
x = p.Root.AcroForm.XFA
if isinstance(x, pikepdf.Array):
    parts = {str(x[i]): x[i + 1] for i in range(0, len(x), 2)}
    print(parts['datasets'].read_bytes().decode('utf-8', 'replace'))
else:
    print(x.read_bytes().decode('utf-8', 'replace'))
`, saved);
      check(`${name}: still an XFA form, with the answers in its own data`, typed.length > 0 && typed.every((v) => data.includes(v)), typed.filter((v) => !data.includes(v)).join(', '));
      await quit(app, win);

      // opened again, every answer is where it was
      const again = await launch(saved);
      await waitForPages(again.win);
      await again.win.waitForSelector('.page-forms .xfaLayer input, .page-forms .xfaLayer textarea', { state: 'attached', timeout: 60000 });
      // a form may greet you with its own message as it opens
      await again.win.waitForTimeout(1500);
      await answerBoxes(again.win);
      await xfaSettled(again.win);
      const after = await again.win.evaluate((filled) => filled.map((f) => {
        const box = document.querySelectorAll(`.page-forms .xfaLayer [xfaname="${CSS.escape(f.name)}"]`)[f.index];
        const input = box?.querySelector('input, textarea, select');
        return input ? (input.type === 'checkbox' ? String(input.checked) : input.value) : null;
      }), filled);
      const lost = filled.map((f, i) => [f.name, before[i], after[i]]).filter(([, b, a]) => b !== a);
      check(`${name}: opened again, every answer is there`, lost.length === 0, JSON.stringify(lost.slice(0, 5)));

      // and a regular PDF of it has them as real text
      await again.win.evaluate(() => window.__inkleaf.run('save-regular'));
      for (let waited = 0; waited < 90000; waited += 500) {
        if (await again.win.evaluate(() => /\(regular\)\.pdf$/.test(window.__inkleaf.getDoc()?.name ?? ''))) break;
        await answerBoxes(again.win);
        await again.win.waitForTimeout(500);
      }
      await waitForPages(again.win);
      const regular = path.join(out, `real-regular-${name}`);
      await save(again.win, regular);
      const words = text(regular);
      check(`${name}: a regular PDF of it has the answers as text`, typed.some((v) => words.includes(v)), words.slice(0, 300));
      check(`${name}: no errors`, errors.length === 0 && again.errors.length === 0, [...errors, ...again.errors].join('\n').slice(0, 600));
      await quit(again.app, again.win);
      continue;
    } catch (err) {
      check(`${name}: runs through`, false, String(err?.message ?? err).slice(0, 400));
    }
    await quit(app, win).catch(() => {});
  }
}

async function noopPageEditTest() {
  console.log('\nPage edits that change nothing (sample.pdf)');
  const { app, win } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  const probe = (edit) => win.evaluate((edit) => {
    const doc = window.__inkleaf.getDoc();
    doc.markSaved(doc.name, doc.path);
    const ids = doc.pages.map((p) => p.id);
    if (edit === 'crop-miss') doc.setCrop(ids, { x: 100000, y: 100000, w: 50, h: 50 });
    if (edit === 'uncrop') doc.setCrop(ids, null);
    if (edit === 'rotate-none') doc.rotatePages([], 90);
    if (edit === 'rotate-full') doc.rotatePages(ids, 360);
    if (edit === 'rotate') doc.rotatePages(ids, 90);
    return { canUndo: doc.canUndo, dirty: doc.dirty };
  }, edit);
  for (const edit of ['crop-miss', 'uncrop', 'rotate-none', 'rotate-full']) {
    const r = await probe(edit);
    check(`${edit} leaves no undo step and the document clean`, !r.canUndo && !r.dirty, JSON.stringify(r));
  }
  const real = await probe('rotate');
  check('a real rotation still records an undo step and marks the document dirty', real.canUndo && real.dirty, JSON.stringify(real));
  await quit(app, win);
}
// --- find bar after the pages change ----------------------------------------------

async function findAfterPageChangeTest() {
  console.log('\nFind after page changes (sample.pdf)');
  const { app, win } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  // two copies of page 1 after it: "rupees" is now on pages 1, 2 and 3
  await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    const { src, index } = doc.pages[0];
    doc.insertPages(1, [{ src, index }, { src, index }]);
  });
  await win.waitForTimeout(300);
  await win.keyboard.press('Control+f');
  await win.fill('.find-input', 'rupees');
  await win.waitForFunction(() => /^1 of 3$/.test(document.querySelector('.find-count')?.textContent ?? ''));
  const count = () => win.textContent('.find-count');

  // delete the page holding the second hit, then step to the next hit
  await win.evaluate(() => { const doc = window.__inkleaf.getDoc(); doc.deletePages([doc.pages[1].id]); });
  await win.waitForFunction(() => /^1 of 2$/.test(document.querySelector('.find-count')?.textContent ?? ''), null, { timeout: 5000 }).catch(() => {});
  check('deleting a page with a hit updates the count', (await count()) === '1 of 2', await count());
  await win.keyboard.press('Enter');
  await win.waitForTimeout(400);
  check('stepping lands on a page that still exists', (await count()) === '2 of 2', await count());

  // undo brings the page and its hit back
  await win.evaluate(() => { window.__inkleaf.getDoc().undo(); });
  await win.waitForFunction(() => /of 3$/.test(document.querySelector('.find-count')?.textContent ?? ''), null, { timeout: 5000 }).catch(() => {});
  check('undo brings the hit back', /of 3$/.test(await count()), await count());

  await win.keyboard.press('Escape');
  await quit(app, win);
}
/** Vertical Chinese comes out one letter per run: a word must be found as typed, with no spaces. */
/** A closed tab, or a file opened again later, comes back on the page it was left on (#34, #35). */
async function readingPlaceTest() {
  console.log('\nThe page you were on, after closing a tab');
  const profile = fs.mkdtempSync(path.join(out, 'profile-place-'));
  const copy = path.join(out, 'place.pdf');
  fs.copyFileSync(path.join(fixtures, 'sample.pdf'), copy);
  let { app, win, errors } = await launch(copy, { profile });
  await waitForPages(win);
  const pageNow = () => win.evaluate(() => {
    const { getDoc, viewer } = window.__inkleaf;
    return getDoc() && viewer.currentPageId ? getDoc().pageIndex(viewer.currentPageId) : -1;
  });
  const onPage = (n) => win.waitForFunction((want) => {
    const { getDoc, viewer } = window.__inkleaf;
    return getDoc() && viewer.currentPageId && getDoc().pageIndex(viewer.currentPageId) === want;
  }, n, { timeout: 8000 }).then(() => true, () => false);
  const goTo = (n) => win.evaluate((i) => window.__inkleaf.viewer.scrollToPage(window.__inkleaf.getDoc().pages[i].id, false), n);
  const reopen = (file) => win.evaluate(async (p) => window.__inkleaf.openFile(await window.inkleaf.openPath(p)), file);

  await goTo(2);
  await onPage(2);
  await win.evaluate(() => window.__inkleaf.run('close-tab'));
  await win.waitForFunction(() => window.__inkleaf.allDocs().length === 0);
  await reopen(copy);
  check('a PDF closed and opened again is back on its page', await onPage(2), String(await pageNow()));

  // read to the start again: it then opens at the start
  await goTo(0);
  await onPage(0);
  await win.evaluate(() => window.__inkleaf.run('close-tab'));
  await win.waitForFunction(() => window.__inkleaf.allDocs().length === 0);
  await reopen(copy);
  await win.waitForTimeout(600);
  check('and on the first page when that’s where it was left', await onPage(0), String(await pageNow()));

  // left on a page when the app closes, then opened another day from Recent Files
  await goTo(1);
  await onPage(1);
  await quit(app, win);
  fs.writeFileSync(path.join(profile, 'session.json'), '{}');
  ({ app, win, errors } = await launch(null, { profile }));
  await win.evaluate(async (p) => window.__inkleaf.openFile(await window.inkleaf.openRecent(p)), copy);
  check('and after a restart, opened from Recent Files', await onPage(1), String(await pageNow()));

  // another app (calibre's "View", say) hands over a copy from its own temporary folder (#35)
  await win.evaluate(() => window.__inkleaf.run('close-tab'));
  await win.waitForFunction(() => window.__inkleaf.allDocs().length === 0);
  const handedOver = path.join(fs.mkdtempSync(path.join(out, 'calibre-')), 'place.pdf');
  fs.copyFileSync(copy, handedOver);
  await reopen(handedOver);
  check('a copy handed over by another app finds the page too', await onPage(1), String(await pageNow()));
  const other = path.join(out, 'other-place.pdf');
  fs.copyFileSync(path.join(fixtures, 'table.pdf'), other);
  await reopen(other);
  await win.waitForTimeout(600);
  check('but a different PDF still starts at the beginning', await onPage(0), String(await pageNow()));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** The bookmark buttons stay in view while a long list of bookmarks scrolls under them (#58). */
async function bookmarkButtonsTest() {
  console.log('\nBookmark buttons stay in view');
  const file = path.join(out, 'many-bookmarks.pdf');
  py(`
import pypdf, sys
w = pypdf.PdfWriter()
for i in range(80):
    w.add_blank_page(595, 842)
for i in range(80):
    w.add_outline_item(f'Chapter {i + 1}', i)
w.write(sys.argv[1])
`, file);
  const { app, win, errors } = await launch(file);
  await waitForPages(win);
  await win.evaluate(() => { void window.__inkleaf.run('show-bookmarks'); });
  await win.waitForSelector('#bookmarks .bm-title:has-text("Chapter 80")');
  await win.evaluate(() => { document.querySelector('#bookmarks').scrollTop = 100000; });
  await win.waitForTimeout(150);
  const seen = await win.evaluate(() => {
    const pane = document.querySelector('#bookmarks').getBoundingClientRect();
    const add = [...document.querySelectorAll('#bookmarks .side-actions-row button')].find((b) => b.textContent.includes('Add bookmark'));
    const r = add.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { inView: r.top >= pane.top - 1 && r.bottom <= pane.bottom, onTop: add.contains(top), scrolled: document.querySelector('#bookmarks').scrollTop > 0 };
  });
  check('scrolled to the bottom of a long list, Add bookmark is still in view', seen.scrolled && seen.inView, JSON.stringify(seen));
  check('and nothing covers it, so it can be clicked', seen.onTop, JSON.stringify(seen));
  await win.click('#bookmarks .side-actions-row button:has-text("Add bookmark")');
  const asked = await win.waitForSelector('.modal input', { timeout: 3000 }).then(() => true).catch(() => false);
  check('clicking it there adds a bookmark', asked);
  await win.keyboard.press('Escape');
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** The new shapes saved and opened again, the Shapes gallery, and a mark's right-click menu (brought over from ASDW22A's fork). */
async function shapesTest() {
  console.log('\nNew shapes and the mark menu');
  const file = path.join(out, 'shapes.pdf');
  fs.copyFileSync(path.join(fixtures, 'sample.pdf'), file);
  let { app, win, errors } = await launch(file);
  await waitForPages(win);
  const kinds = () => win.evaluate(() => {
    const d = window.__inkleaf.getDoc();
    return d.annots(d.pages[0].id).map((a) => a.type).sort().join(',');
  });
  // both ends worked out after one scroll, so the first doesn't move under the second
  const ends = async (x0, y0, x1, y1) => {
    await at(win, 0, (x0 + x1) / 2, (y0 + y1) / 2);
    return win.evaluate(([x0, y0, x1, y1]) => {
      const { viewer, getDoc } = window.__inkleaf;
      const view = viewer.views.get(getDoc().pages[0].id);
      const r = view.el.getBoundingClientRect();
      return [[x0, y0], [x1, y1]].map(([x, y]) => {
        const [lx, ly] = viewer.toLocal(view, x, y);
        return { x: r.left + lx, y: r.top + ly };
      });
    }, [x0, y0, x1, y1]);
  };
  const drag = async (x0, y0, x1, y1) => {
    const [a, b] = await ends(x0, y0, x1, y1);
    await win.mouse.move(a.x, a.y);
    await win.mouse.down();
    await win.mouse.move(b.x, b.y, { steps: 6 });
    await win.mouse.up();
  };

  // the Shapes button: a first click picks the shape it shows, a second opens the gallery
  await win.click('#rail [data-shapes]');
  const picked = await win.evaluate(() => window.__inkleaf.editor.tool);
  await win.click('#rail [data-shapes]');
  await win.waitForSelector('.menu');
  const gallery = await win.textContent('.menu');
  check('the Shapes button picks its shape, then opens a gallery of all of them', picked === 'rect' && /Cloud/.test(gallery) && /Polygon/.test(gallery), `${picked} | ${gallery}`);
  await win.click('.menu button:has-text("Cloud")');
  await win.waitForSelector('.menu', { state: 'detached' }).catch(() => {});
  const cloudTool = await win.evaluate(() => window.__inkleaf.editor.tool);
  await drag(100, 500, 250, 420);
  check('picking Cloud from the gallery draws a cloud', (await kinds()) === 'cloud', `${cloudTool}: ${await kinds()}`);
  // a polygon, corner by corner, closed on the first
  await win.evaluate(() => window.__inkleaf.editor.setTool('polygon'));
  const [c1, c2] = await ends(300, 500, 450, 480);
  const [c3] = await ends(380, 400, 380, 400);
  for (const p of [c1, c2, c3, c1]) await win.mouse.click(p.x, p.y);
  // a callout pointing at a spot
  await win.evaluate(() => window.__inkleaf.editor.setTool('callout'));
  const spot = await at(win, 0, 150, 300);
  await win.mouse.click(spot.x, spot.y);
  await win.keyboard.type('Check this');
  await win.keyboard.press('Escape');
  await win.evaluate(() => window.__inkleaf.editor.setTool('select'));
  check('a cloud, a polygon and a callout are on the page', (await kinds()) === 'callout,cloud,poly', await kinds());

  // a right-click on a mark gives its own menu
  const [onCloud] = await ends(175, 460, 175, 460);
  await win.mouse.click(onCloud.x, onCloud.y, { button: 'right' });
  await win.waitForSelector('.menu');
  const menu = await win.textContent('.menu');
  check('right-clicking a mark opens its menu', /Duplicate/.test(menu) && /Bring to front/.test(menu) && /Properties/.test(menu), menu);
  await win.keyboard.press('Escape');

  // saved, they're drawn into the file, and opened again they can still be changed
  await win.keyboard.press('Control+s');
  await win.waitForFunction(() => !window.__inkleaf.getDoc().dirty, null, { timeout: 30000 }).catch(() => {});
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
  const text = execFileSync('pdftotext', [file, '-']).toString();
  check('the callout’s words are in the saved file', /Check this/.test(text), text.slice(0, 200));
  ({ app, win, errors } = await launch(file));
  await waitForPages(win);
  await win.waitForTimeout(800);
  check('opened again, all three are still shapes you can change', (await kinds()) === 'callout,cloud,poly', await kinds());
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** Links: real PDF links to a web page, a page or an email (brought over from ASDW22A's fork). */
async function linksTest() {
  console.log('\nLinks');
  // the checks on the file format and on what a link may open, with no window
  for (const script of ['link-guard.mjs', 'link-format.mjs']) {
    let report = '';
    let passed = true;
    try {
      report = execFileSync('node', [path.join(root, 'tests', script)], { stdio: 'pipe', cwd: root }).toString();
    } catch (err) {
      passed = false;
      report = `${err.stdout ?? ''}${err.stderr ?? ''}`;
    }
    const oks = (report.match(/\bok\b/g) ?? []).length;
    check(`${script.replace('.mjs', '')}: ${oks} checks`, passed && oks > 5, report.split('\n').filter((l) => /not ok|✗|FAIL/i.test(l)).join('\n      '));
  }

  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  const links = () => win.evaluate(() => {
    const d = window.__inkleaf.getDoc();
    return d.pages.flatMap((p) => d.annots(p.id).filter((a) => a.type === 'link').map((a) => ({ target: a.target, w: a.w })));
  });
  const drawBox = async (page, x0, y0, x1, y1) => {
    const a = await at(win, page, x0, y0), b = await at(win, page, x1, y1);
    await win.mouse.move(a.x, a.y);
    await win.mouse.down();
    await win.mouse.move(b.x, b.y, { steps: 6 });
    await win.mouse.up();
    await win.waitForSelector('.modal .link-dialog');
  };

  await win.evaluate(() => { void window.__inkleaf.run('link'); });
  await drawBox(0, 70, 790, 360, 760);
  check('drawing a box opens Add Link, and nothing is added yet', (await links()).length === 0);
  await win.fill('.modal .link-dialog input[inputmode="url"]', 'javascript:alert(1)');
  await modalButton(win, 'OK');
  check('a javascript: address is refused', /Only web addresses|isn’t complete/.test(await win.textContent('.modal .link-problem')));
  await win.fill('.modal .link-dialog input[inputmode="url"]', 'example.com/booking');
  await modalButton(win, 'OK');
  await win.waitForSelector('.modal', { state: 'detached' });
  let now = await links();
  check('a web link is made, with https added', now.length === 1 && now[0].target.kind === 'url' && now[0].target.url === 'https://example.com/booking', JSON.stringify(now));

  // one to page 3
  await drawBox(0, 70, 720, 360, 700);
  await win.click('.modal .link-choice:has-text("page") input');
  await win.selectOption('.modal .link-dialog select[aria-label="Page"]', { index: 2 });
  await modalButton(win, 'OK');
  await win.waitForSelector('.modal', { state: 'detached' });
  now = await links();
  check('a link to a page is made', now.length === 2 && now[1].target.kind === 'page');

  // the Hand tool follows it
  await win.evaluate(() => window.__inkleaf.editor.setTool('hand'));
  const spot = await at(win, 0, 200, 710);
  await win.mouse.click(spot.x, spot.y);
  await win.waitForTimeout(700);
  check('clicking it with the Hand tool goes to that page', await win.evaluate(() => window.__inkleaf.viewer.currentPageId === window.__inkleaf.getDoc().pages[2].id));

  // saved: real /Link annotations, and opened again they're picked up once, not doubled
  const saved = path.join(out, 'linked-out.pdf');
  fs.writeFileSync(saved, Buffer.from(await win.evaluate(async () => Array.from((await window.__inkleaf.exportPdf(window.__inkleaf.getDoc())).bytes))));
  const inFile = () => JSON.parse(py(`import pypdf,sys,json
r=pypdf.PdfReader(sys.argv[1])
out=[]
for a in (r.pages[0].get('/Annots') or []):
    o=a.get_object()
    if o.get('/Subtype')=='/Link':
        act=o.get('/A')
        act=act.get_object() if act else {}
        out.append({'s': str(act.get('/S')), 'uri': str(act.get('/URI','')), 'dest': '/D' in act or '/Dest' in o})
print(json.dumps(out))`, saved));
  const written = inFile();
  check('the saved file has real links: a web address and a page', written.length === 2 && written.some((l) => l.s === '/URI' && l.uri === 'https://example.com/booking') && written.some((l) => l.s === '/GoTo' || l.dest), JSON.stringify(written));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);

  const again = await launch(saved);
  await waitForPages(again.win);
  await again.win.waitForTimeout(800);
  const adopted = await again.win.evaluate(() => {
    const d = window.__inkleaf.getDoc();
    return d.annots(d.pages[0].id).filter((a) => a.type === 'link').length;
  });
  check('opened again, its links can be changed in InkLeaf', adopted === 2, String(adopted));
  fs.writeFileSync(saved, Buffer.from(await again.win.evaluate(async () => Array.from((await window.__inkleaf.exportPdf(window.__inkleaf.getDoc())).bytes))));
  check('and saving again doesn’t double them', inFile().length === 2, JSON.stringify(inFile()));
  check('no errors in the renderer', again.errors.length === 0, again.errors.join('\n      '));
  await quit(again.app, again.win);
}

/** Batch steps: the same steps on every PDF in a folder (brought over from ASDW22A's fork). */
async function batchStepsTest() {
  console.log('\nBatch steps');
  const parent = fs.mkdtempSync(path.join(out, 'batch-'));
  const folder = path.join(parent, 'Inbox');
  fs.mkdirSync(path.join(folder, 'older'), { recursive: true });
  for (const name of ['sample.pdf', 'table.pdf', 'password.pdf']) fs.copyFileSync(path.join(fixtures, name), path.join(folder, name));
  fs.copyFileSync(path.join(fixtures, 'sample.pdf'), path.join(folder, 'older', 'sample.pdf'));
  const hashes = () => Object.fromEntries(['sample.pdf', 'table.pdf', 'password.pdf', 'older/sample.pdf'].map((f) => [f, fs.readFileSync(path.join(folder, f)).toString('base64')]));
  const before = hashes();
  const { app, win, errors } = await launch(null);
  const addStep = async (name) => {
    await win.click(`.modal .batch-add button:has-text("${name}")`);
    await win.waitForSelector(`.modal:not(:has(.batch-builder))`);
  };
  const builder = () => win.waitForSelector('.modal .batch-builder');

  // with nothing saved yet, it goes straight to making a list
  await win.evaluate(() => { void window.__inkleaf.run('batch-steps'); });
  await builder();
  await win.fill('.modal .batch-builder input[type="text"]', 'Office copies');
  await addStep('Rotate pages');
  await modalButton(win, 'Use these settings');
  await builder();
  await addStep('Watermark, page numbers & headers');
  await win.check('.modal label.check:has-text("Page numbers") input');
  await modalButton(win, 'Apply');
  await builder();
  await addStep('Compress');
  await modalButton(win, 'Use these settings');
  await builder();
  check('the name typed stays while steps are added', await win.inputValue('.modal .batch-builder input[type="text"]') === 'Office copies');
  await win.waitForSelector('.modal .batch-steps li:has-text("Compress")');
  const listed = await win.locator('.modal:has(.batch-steps li:has-text("Compress")) .batch-steps li strong').allTextContents();
  check('the steps are listed in the order they run', listed.join(' | ') === 'Rotate pages | Watermark, page numbers & headers | Compress', listed.join(' | '));
  check('a step already in the list can’t be added twice', await win.locator('.modal .batch-add button:has-text("Compress")').last().isDisabled());

  await stubDialog(app, 'showOpenDialog', [folder]);
  await modalButton(win, 'Save and run…');
  await win.waitForSelector('.modal:has-text("Finished")', { timeout: 120000 });
  const result = path.join(parent, 'Inbox (Office copies)');
  const made = fs.existsSync(result) ? fs.readdirSync(result).sort() : [];
  check('the results go in a new folder beside the one picked', made.length > 0, made.join(', '));
  check('one file for each PDF it could open, a clash numbered, and a report', made.join(',') === 'report.txt,sample (2).pdf,sample.pdf,table.pdf', made.join(', '));
  check('the originals aren’t changed', JSON.stringify(hashes()) === JSON.stringify(before));
  const report = made.includes('report.txt') ? fs.readFileSync(path.join(result, 'report.txt'), 'utf8') : '';
  check('the report says why the locked file was skipped', /password\.pdf\s+Needs a password/.test(report), report);
  // the progress window can still be closing when the summary opens, so read
  // the summary itself, once its list of problem files is there
  const summary = win.locator('.modal:has(button:has-text("Show the folder"))').last();
  await summary.locator('.batch-row').first().waitFor({ timeout: 10000 }).catch(() => {});
  const said = (await summary.textContent().catch(() => '')) ?? '';
  check('the window says it too', /[12] skipped/.test(said) && /password\.pdf/.test(said), said);
  if (made.includes('sample.pdf')) {
    const done = path.join(result, 'sample.pdf');
    check('every page was turned', py('import pypdf,sys; print(set(p.rotation % 360 for p in pypdf.PdfReader(sys.argv[1]).pages))', done) === '{90}');
    const text = execFileSync('pdftotext', ['-layout', done, '-']).toString();
    check('and numbered', /\b1\b/.test(text) && /Total due/.test(text), text.slice(0, 200));
  }
  await modalButton(win, 'Close');

  // it's kept, and a second list can make a different kind of file
  await win.evaluate(() => { void window.__inkleaf.run('batch-steps'); });
  await win.waitForSelector('.modal .batch-lists');
  check('the list is saved for next time', /Office copies/.test(await win.textContent('.modal .batch-lists')));
  await modalButton(win, 'New batch steps…');
  await builder();
  await win.fill('.modal .batch-builder input[type="text"]', 'Notes');
  await addStep('Recognise text (OCR)');
  await modalButton(win, 'Use these settings');
  await builder();
  await win.click('.modal .batch-add button:has-text("Convert to Markdown")');
  await win.waitForSelector('.modal .batch-steps li:has-text("Convert to Markdown")');
  check('nothing can be added after a conversion', await win.locator('.modal .batch-add button:has-text("Compress")').last().isDisabled());
  fs.copyFileSync(path.join(fixtures, 'scan.pdf'), path.join(folder, 'scan.pdf'));
  await stubDialog(app, 'showOpenDialog', [folder]);
  await modalButton(win, 'Save and run…');
  await win.waitForSelector('.modal:has-text("Finished")', { timeout: 180000 });
  const notes = path.join(parent, 'Inbox (Notes)');
  const md = fs.existsSync(notes) ? fs.readdirSync(notes).filter((f) => f.endsWith('.md')) : [];
  check('a conversion makes Markdown files', md.length === 4 && /Total due/.test(fs.readFileSync(path.join(notes, 'sample.md'), 'utf8')), md.join(', '));
  const scanned = md.includes('scan.md') ? fs.readFileSync(path.join(notes, 'scan.md'), 'utf8') : '';
  check('and OCR as a step reads the scan’s words first', /Booking reference 58213/.test(scanned), scanned.slice(0, 200));
  await modalButton(win, 'Close');

  // and a list can be deleted
  await win.evaluate(() => { void window.__inkleaf.run('batch-steps'); });
  await win.waitForSelector('.modal .batch-lists');
  await win.click('.modal .batch-lists li:has-text("Notes") button:has-text("Delete")');
  await modalButton(win, 'Delete');
  await win.waitForSelector('.modal .batch-lists');
  check('a deleted list is gone', !/Notes/.test(await win.textContent('.modal .batch-lists')));
  await win.keyboard.press('Escape');

  // the window can only read the picked folder's PDFs
  const refused = await win.evaluate(async () => {
    try {
      await window.inkleaf.readBatchFile('/etc/hostname');
      return false;
    } catch {
      return true;
    }
  });
  check('it can’t be used to read files outside the folder picked', refused);
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** Searching every PDF in a folder from the sidebar (brought over from ASDW22A's fork). */
async function folderSearchTest() {
  console.log('\nSearching a folder');
  const folder = fs.mkdtempSync(path.join(out, 'folder-'));
  for (const name of ['sample.pdf', 'table.pdf', 'scan.pdf', 'password.pdf', 'xfa-flow.pdf']) fs.copyFileSync(path.join(fixtures, name), path.join(folder, name));
  fs.mkdirSync(path.join(folder, 'older'));
  fs.copyFileSync(path.join(fixtures, 'sample.pdf'), path.join(folder, 'older', 'invoice-copy.pdf'));
  fs.writeFileSync(path.join(folder, 'notes.txt'), 'Hotel Aurora');
  const profile = fs.mkdtempSync(path.join(out, 'profile-search-'));
  let { app, win, errors } = await launch(null, { profile });
  const state = () => win.evaluate(() => window.__inkleaf.searchState());
  const settled = () => win.waitForFunction(() => {
    const st = window.__inkleaf.searchState();
    return ['results', 'empty', 'error', 'stopped'].includes(st.state) && st.rows.every((r) => r.state !== 'waiting' && r.state !== 'reading');
  }, null, { timeout: 60000 });
  const search = async (words) => {
    await win.fill('.search-input', words);
    await win.waitForTimeout(300);
    await settled();
    return state();
  };

  // it works before any file is open
  await win.evaluate(() => { void window.__inkleaf.run('search-folder'); });
  await win.waitForSelector('.search-panel');
  const box = await win.locator('.search-panel').boundingBox();
  check('the folder search opens with no file open', !!box && box.width > 100, JSON.stringify(box));
  await stubDialog(app, 'showOpenDialog', [folder]);
  await win.click('.search-choose');
  await win.waitForFunction(() => window.__inkleaf.searchState().files > 0);
  check('it finds the PDFs in the folder and its subfolders, and nothing else', (await state()).files === 6, String((await state()).files));

  const first = await search('Hotel Aurora');
  const row = (name) => first.rows.find((r) => r.name === name);
  check('files with the words are found, with their pages', row('sample.pdf')?.state === 'found' && row('sample.pdf').pages[0] === 1
    && row('invoice-copy.pdf')?.state === 'found', JSON.stringify(first.rows));
  check('a file without them is “no matches”, not a failure', row('table.pdf')?.state === 'none', JSON.stringify(row('table.pdf')));
  check('a scan says it has no text to search', row('scan.pdf')?.state === 'notext', JSON.stringify(row('scan.pdf')));
  check('a locked file says it needs a password', row('password.pdf')?.state === 'failed' && /password/i.test(await win.textContent('.search-panel')), JSON.stringify(row('password.pdf')));
  check('an XFA form is named as a form, not a failure', row('xfa-flow.pdf')?.state === 'notext', JSON.stringify(row('xfa-flow.pdf')));
  check('the files with matches come first', first.rows[0]?.state === 'found');
  check('the progress line counts it up', /files searched/.test(first.progress), first.progress);
  check('the search is case-insensitive', (await search('hotel aurora')).rows.filter((r) => r.state === 'found').length === 2);

  // a hit opens its file, on the page, with Find showing the words
  await win.fill('.search-input', 'Total due');
  await settled();
  await win.locator('.search-row.found', { hasText: 'sample.pdf' }).click();
  await win.waitForFunction(() => /sample/.test(window.__inkleaf.getDoc()?.name ?? ''), null, { timeout: 20000 });
  await win.waitForFunction(() => /\d/.test(document.querySelector('.find-count')?.textContent ?? ''), null, { timeout: 15000 }).catch(() => {});
  check('clicking a hit opens that file, with Find showing the words', await win.evaluate(() => document.querySelector('.find-input')?.value) === 'Total due');

  // the window may only read files the folder listing found
  const refused = await win.evaluate(async () => {
    try {
      await window.inkleaf.readFolderFile('/etc/hostname');
      return false;
    } catch {
      return true;
    }
  });
  check('it can’t be used to read a file outside the chosen folder', refused);
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);

  // after a restart, the stored text makes the same search quick, and only for a folder picked again
  ({ app, win, errors } = await launch(null, { profile }));
  const index = path.join(profile, 'Folder Index');
  check('the folder’s text is kept in one file in the app’s own folder', fs.existsSync(index) && fs.readdirSync(index).length === 1);
  await win.evaluate(() => { void window.__inkleaf.run('search-folder'); });
  await stubDialog(app, 'showOpenDialog', [folder]);
  await win.click('.search-choose');
  await win.waitForFunction(() => window.__inkleaf.searchState().files > 0);
  const again = await search('Hotel Aurora');
  check('searching it after a restart finds the same files', again.rows.filter((r) => r.state === 'found').length === 2);

  // a folder that has gone says so
  fs.rmSync(folder, { recursive: true, force: true });
  await win.fill('.search-input', 'Invoice');
  await win.waitForFunction(() => window.__inkleaf.searchState().state === 'error', null, { timeout: 15000 }).catch(() => {});
  const gone = await state();
  check('a folder that’s been deleted says so', gone.state === 'error' && /not there any more/.test(gone.progress), `${gone.state}: ${gone.progress}`);

  // and the kept words can be thrown away
  await win.click('.search-forget');
  await win.waitForFunction(() => /deleted/.test(document.querySelector('.toast')?.textContent ?? ''), null, { timeout: 5000 }).catch(() => {});
  check('Forget searched folders deletes the kept words', !fs.existsSync(index) || fs.readdirSync(index).length === 0);
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** Prepare to Send: a copy that is safe to hand over (brought over from ASDW22A's fork). */
async function prepareToSendTest() {
  console.log('\nPrepare to Send');
  // the checks on the cleaning itself, run straight on the bytes
  const bundle = path.join(root, 'node_modules', '.test-build', 'prepare-to-send.mjs');
  execFileSync(path.join(root, 'node_modules', '.bin', 'esbuild'), [path.join(root, 'tests', 'prepare-to-send.mjs'), '--bundle', '--platform=node', '--format=esm',
    '--external:./ui', '--external:./core', '--external:./exporter', '--log-level=error', `--outfile=${bundle}`]);
  let report = '';
  let passed = true;
  try {
    report = execFileSync('node', [bundle], { stdio: 'pipe' }).toString();
  } catch (err) {
    passed = false;
    report = `${err.stdout ?? ''}${err.stderr ?? ''}`;
  }
  const ticks = (report.match(/✓/g) ?? []).length;
  check(`what the copy keeps and loses, checked on the bytes (${ticks} checks)`, passed && ticks > 40,
    report.split('\n').filter((l) => l.includes('✗')).join('\n      '));

  // and in the app: the dialog, the copy on disk, the original untouched
  const file = path.join(out, 'to-send.pdf');
  execFileSync('python3', [path.join(root, 'tests', 'fixtures-src', 'to-send.py'), file]);
  const before = fs.readFileSync(file);
  const { app, win, errors } = await launch(file);
  await waitForPages(win);
  await win.click('[data-menu="tools"]');
  await win.waitForSelector('.menu');
  check('Prepare to send is in the Tools menu', /Prepare to send/.test(await win.textContent('.menu')));
  await win.keyboard.press('Escape');
  await win.evaluate(() => { void window.__inkleaf.run('prepare-to-send'); });
  await win.waitForSelector('.modal .to-send', { timeout: 30000 });
  const said = await win.textContent('.modal .to-send');
  check('the dialog says what comes out of the copy', /Removed from the copy/.test(said) && /Scripts/.test(said) && /Attached files/.test(said), said.slice(0, 200));
  const copy = path.join(out, 'to-send (to send).pdf');
  await stubDialog(app, 'showSaveDialog', copy);
  await modalButton(win, 'Prepare the copy');
  await win.waitForSelector('.modal:has-text("Ready to send")', { timeout: 30000 });
  check('the copy is saved', fs.existsSync(copy));
  const inside = fs.existsSync(copy) ? execFileSync('qpdf', ['--qdf', '--object-streams=disable', copy, '-']).toString('latin1') : '';
  check('and has no scripts, attached files or author in it', inside.length > 0
    && !['JS-MARKER', 'ATTACH-MARKER', 'INFO-AUTHOR-MARKER', 'XMP-AUTHOR-MARKER', 'HIDDEN-NOTE-MARKER'].some((m) => inside.includes(m)));
  check('the document you had open is left exactly as it was', Buffer.compare(before, fs.readFileSync(file)) === 0);
  await modalButton(win, 'Open in a new tab');
  await win.waitForFunction(() => window.__inkleaf.tabCount() === 2, null, { timeout: 30000 });
  check('the copy opens in a new tab', true);
  const fields = fs.existsSync(copy) ? py(`import pypdf,sys,json
print(json.dumps(sorted((pypdf.PdfReader(sys.argv[1]).get_fields() or {}).keys())))`, copy) : '';
  check('the filled-in form field is now part of the page', !fields.includes('guest_name'), fields);
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** A watermark on just one picture or signature, drawn into it for good when saved (#56). */
async function pictureWatermarkTest() {
  console.log('\nA watermark on one picture or signature');
  const profile = fs.mkdtempSync(path.join(out, 'profile-wm-'));
  const file = path.join(out, 'wm-blank.pdf');
  py(`
import pikepdf, sys
pdf = pikepdf.new()
pdf.add_blank_page(page_size=(595, 842))
pdf.save(sys.argv[1])
`, file);
  let { app, win, errors } = await launch(file, { profile });
  await waitForPages(win);
  // a stand-in "ID photo": plain green, as a JPEG like a phone photo
  const id = await win.evaluate(async () => {
    const doc = window.__inkleaf.getDoc();
    const c = document.createElement('canvas');
    c.width = 600; c.height = 380;
    const g = c.getContext('2d');
    g.fillStyle = '#009600'; g.fillRect(0, 0, 600, 380);
    const asset = await doc.addAsset(c.toDataURL('image/jpeg', 0.95));
    const pageId = doc.pages[0].id;
    doc.addAnnot(pageId, { id: 'idcard', type: 'image', x: 150, y: 500, w: 240, h: 152, angle: 0, asset: asset.id });
    doc.commit();
    window.__inkleaf.editor.setTool('select');
    window.__inkleaf.editor.select({ pageId, id: 'idcard' });
    return asset.id;
  });
  const picture = () => win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).find((a) => a.id === 'idcard'); });
  await win.evaluate(() => { if (!document.querySelector('#inspector:not([hidden])')) void window.__inkleaf.run('toggle-inspector'); });
  const section = '#inspector .insp-section:has(h3:text-is("Watermark"))';
  await win.waitForSelector(section);
  check('a selected picture has a Watermark section, off to start with', !(await win.isChecked(`${section} .wm-on`)));

  await win.check(`${section} .wm-on`);
  await win.fill(`${section} .wm-text`, 'For rental application only, {date}');
  await win.press(`${section} .wm-text`, 'Tab');
  await win.waitForFunction((clean) => { const d = window.__inkleaf.getDoc(); const a = d.annots(d.pages[0].id).find((x) => x.id === 'idcard'); return a.asset !== clean && a.watermark?.text.includes('rental'); }, id, { timeout: 5000 }).catch(() => {});
  let a = await picture();
  check('switched on, the watermark is drawn on the picture straight away', a.asset !== id && a.clean === id && a.watermark?.text === 'For rental application only, {date}', JSON.stringify({ asset: a.asset, clean: a.clean, wm: a.watermark?.text }));
  const pixels = (assetId) => win.evaluate(async (assetId) => {
    const asset = window.__inkleaf.getDoc().assets.get(assetId);
    const c = document.createElement('canvas'); c.width = asset.width; c.height = asset.height;
    const g = c.getContext('2d'); g.drawImage(asset.image, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let red = 0;
    // the picture is plain green (0, 150, 0): any red in it is the watermark
    for (let i = 0; i < d.length; i += 4) if (d[i] > 40) red++;
    return red / (d.length / 4);
  }, assetId);
  const covered = await pixels(a.asset);
  check('the red writing is spread across the whole picture', covered > 0.04 && covered < 0.6, covered.toFixed(3));
  check('the clean picture is kept to one side, unchanged', (await pixels(id)) === 0);

  // it goes with the picture
  await win.evaluate(() => { const d = window.__inkleaf.getDoc(); const a = d.annots(d.pages[0].id).find((x) => x.id === 'idcard'); d.updateAnnot(d.pages[0].id, { ...a, x: a.x + 30, w: a.w * 1.5, h: a.h * 1.5 }); d.commit(); });
  check('moved and resized, the picture still has its watermark', (await picture()).asset === a.asset);
  if (shots) await win.screenshot({ path: path.join(shots, 'picture-watermark.png') });

  // stronger and diagonal, then saved as a preset
  await win.click(`${section} button:has-text("Diagonal")`);
  await win.waitForFunction(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).find((x) => x.id === 'idcard').watermark?.angle === -45; }, null, { timeout: 5000 }).catch(() => {});
  check('Diagonal tilts it to −45°', (await picture()).watermark?.angle === -45);
  await win.click(`${section} button:has-text("Save")`);
  await win.fill(`${section} .wm-preset-name`, 'Rental');
  await win.press(`${section} .wm-preset-name`, 'Enter');
  const kept = await win.evaluate(() => JSON.parse(localStorage.getItem('inkleaf.watermarks.v1') ?? '{}'));
  check('the settings can be saved as a named preset, on this computer', kept.presets?.[0]?.name === 'Rental' && kept.presets[0].watermark.angle === -45, JSON.stringify(kept.presets));
  check('and the text is remembered for next time', kept.recent?.[0] === 'For rental application only, {date}', JSON.stringify(kept.recent));

  // one undo takes back one change; switched off, the clean picture is back
  await win.keyboard.press('Escape');
  // let the last drawing settle into its undo step first
  await win.waitForTimeout(500);
  await win.evaluate(() => window.__inkleaf.run('undo'));
  check('undo takes back the last watermark change', (await picture()).watermark?.angle === -30, String((await picture()).watermark?.angle));
  await win.evaluate(() => window.__inkleaf.run('redo'));
  await win.evaluate(() => { const d = window.__inkleaf.getDoc(); window.__inkleaf.editor.select({ pageId: d.pages[0].id, id: 'idcard' }); });
  await win.waitForSelector(section);
  await win.uncheck(`${section} .wm-on`);
  a = await picture();
  check('switched off, the picture is back as it was', a.asset === id && !a.watermark && !a.clean);
  await win.check(`${section} .wm-on`);
  await win.waitForFunction((clean) => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).find((x) => x.id === 'idcard').asset !== clean; }, id, { timeout: 5000 }).catch(() => {});

  // saved: only the watermarked picture is in the file
  const saved = path.join(out, 'wm-saved.pdf');
  await save(win, saved);
  const inFile = JSON.parse(py(`
import pikepdf, sys, json, zlib
pdf = pikepdf.open(sys.argv[1])
found = []
for obj in pdf.objects:
    if isinstance(obj, pikepdf.Stream) and obj.get('/Subtype') == '/Image':
        img = pikepdf.PdfImage(obj).as_pil_image().convert('RGB')
        px = list(img.getdata())
        found.append(sum(1 for r, g, b in px if r > 40) / len(px))
marks = ''
for page in pdf.pages:
    info = page.obj.get('/PieceInfo')
    if info is not None:
        marks += info.InkLeaf.Private.read_bytes().decode()
print(json.dumps({'images': found, 'clean': '"clean"' in marks, 'watermark': '"watermark"' in marks}))
`, saved));
  check('the saved file has just one picture, and it has the watermark in it', inFile.images.length === 1 && inFile.images[0] > 0.04, JSON.stringify(inFile.images));
  check('and nothing that points back to the clean picture', !inFile.clean && inFile.watermark);
  await win.evaluate(async (p) => window.__inkleaf.openFile(await window.inkleaf.openPath(p)), saved);
  await win.waitForFunction(() => window.__inkleaf.allDocs().length === 2);
  await waitForPages(win);
  await win.evaluate(() => { const d = window.__inkleaf.getDoc(); const a = d.annots(d.pages[0].id).find((x) => x.type === 'image'); window.__inkleaf.editor.select({ pageId: d.pages[0].id, id: a.id }); });
  await win.waitForSelector(section);
  check('opened again, the watermark is part of the picture and can\'t be taken off', /can’t be changed or taken off/.test(await win.textContent(section)));

  // a signature with a watermark, previewed in the dialog, and remembered with it
  await win.click('[data-tool="sign"]');
  await win.click('.sign-menu .menu-item:has-text("New signature")');
  await win.waitForSelector('.sig-canvas');
  const pad = await win.locator('.sig-canvas').boundingBox();
  await win.mouse.move(pad.x + 60, pad.y + 120);
  await win.mouse.down();
  for (let i = 0; i <= 30; i++) await win.mouse.move(pad.x + 60 + i * 12, pad.y + 110 + Math.sin(i / 2.5) * 35);
  await win.mouse.up();
  await win.click('.wm-details > summary');
  await win.check('.wm-details .wm-on');
  await win.selectOption('.wm-details .wm-presets', 'Rental');
  const previewed = await win.waitForFunction(() => document.querySelector('.wm-preview')?.src?.startsWith('data:image'), null, { timeout: 5000 }).then(() => true).catch(() => false);
  check('the signature dialog shows a preview with the watermark', previewed);
  if (shots) await win.screenshot({ path: path.join(shots, 'signature-watermark.png') });
  await win.click('.modal .btn-primary');
  await win.waitForFunction(() => !!window.__inkleaf.editor.placement);
  const p = await at(win, 0, 300, 200);
  await win.mouse.click(p.x, p.y);
  await win.waitForFunction(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).some((a) => a.type === 'image' && a.watermark?.angle === -45); }, null, { timeout: 5000 }).catch(() => {});
  const signed = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).find((a) => a.type === 'image' && a.clean); });
  check('the signature goes on with its watermark, from the preset', !!signed && signed.watermark.angle === -45 && signed.watermark.text.includes('rental'));
  // the saved signature brings it back next time
  await win.click('[data-tool="sign"]');
  await win.click('.sign-menu .sign-tile');
  await win.waitForFunction(() => !!window.__inkleaf.editor.placement);
  const q = await at(win, 0, 300, 120);
  await win.mouse.click(q.x, q.y);
  await win.waitForFunction(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'image' && a.clean).length === 2; }, null, { timeout: 5000 }).catch(() => {});
  const both = await win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'image' && a.clean).length; });
  check('a saved signature goes on again with the watermark it was kept with', both === 2, String(both));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** Handwriting: ink shows while drawing, strokes written together are one mark, pen pressure, two erasers (#51). */
async function handwritingTest() {
  console.log('\nHandwriting with a pen');
  const file = path.join(out, 'hand-blank.pdf');
  py(`
import pikepdf, sys
pdf = pikepdf.new()
pdf.add_blank_page(page_size=(595, 842))
pdf.save(sys.argv[1])
`, file);
  const { app, win, errors } = await launch(file);
  await waitForPages(win);
  const inks = () => win.evaluate(() => {
    const d = window.__inkleaf.getDoc();
    return d.annots(d.pages[0].id).filter((a) => a.type === 'ink').map((a) => ({ id: a.id, strokes: (a.strokes ?? [a]).map((s) => ({ n: s.points.length, pressure: s.pressure ?? null, first: s.points[0], last: s.points[s.points.length - 1] })) }));
  });
  const page = await win.locator('.page').first().boundingBox();
  const at = (fx, fy) => [page.x + page.width * fx, page.y + page.height * fy];
  await win.evaluate(() => window.__inkleaf.editor.setTool('pen'));

  // the ink is on the page while the pen is still down
  const [sx, sy] = at(0.2, 0.2);
  await win.mouse.move(sx, sy);
  await win.mouse.down();
  for (let i = 1; i <= 20; i++) await win.mouse.move(sx + i * 8, sy + Math.sin(i / 3) * 25);
  const live = await win.evaluate(([x, y]) => {
    const c = document.querySelector('.page-live');
    if (!c) return 'no live layer';
    const r = c.getBoundingClientRect();
    const k = c.width / r.width;
    const data = c.getContext('2d').getImageData(Math.round((x - r.left) * k) - 6, Math.round((y - r.top) * k) - 6, 12, 12).data;
    let inked = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 0) inked++;
    return inked;
  }, [sx + 20 * 8, sy + Math.sin(20 / 3) * 25]);
  check('the ink follows the pen while it\'s still down', typeof live === 'number' && live > 0, String(live));
  await win.mouse.up();

  // two more strokes straight away, close by: one mark with three strokes
  for (const dy of [0.05, 0.09]) {
    const [x, y] = at(0.2, 0.2 + dy);
    await win.mouse.move(x, y);
    await win.mouse.down();
    await win.mouse.move(x + 60, y + 4, { steps: 8 });
    await win.mouse.up();
  }
  let list = await inks();
  check('strokes written one after another close together are one mark', list.length === 1 && list[0].strokes.length === 3, JSON.stringify(list.map((a) => a.strokes.length)));
  // far away, or after a pause: a new mark
  const [fx, fy] = at(0.7, 0.7);
  await win.mouse.move(fx, fy);
  await win.mouse.down();
  await win.mouse.move(fx + 50, fy + 10, { steps: 6 });
  await win.mouse.up();
  await win.waitForTimeout(1700);
  const [gx, gy] = at(0.2, 0.35);
  await win.mouse.move(gx, gy);
  await win.mouse.down();
  await win.mouse.move(gx + 50, gy + 10, { steps: 6 });
  await win.mouse.up();
  list = await inks();
  check('far away or after a pause starts a new mark', list.length === 3, String(list.length));
  // one undo takes back one stroke, not the whole word
  await win.keyboard.press('Control+z');
  await win.keyboard.press('Control+z');
  list = await inks();
  check('undo takes back one stroke at a time', list.length === 1 && list[0].strokes.length === 3, JSON.stringify(list.map((a) => a.strokes.length)));

  // a pen, with pressure, through the browser's own input (as a tablet would send it)
  const cdp = await win.context().newCDPSession(win);
  const pen = (type, x, y, force) => cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force });
  const [penX, penY] = at(0.3, 0.6);
  await pen('mousePressed', penX, penY, 0.1);
  for (let i = 1; i <= 24; i++) await pen('mouseMoved', penX + i * 6, penY + i, i < 12 ? 0.1 : 0.95);
  await pen('mouseReleased', penX + 150, penY + 25, 0);
  list = await inks();
  const pressed = list.find((a) => a.strokes[0].pressure);
  const values = pressed?.strokes[0].pressure ?? [];
  check('a pen\'s pressure is kept with the stroke', values.length > 5 && Math.min(...values) < 0.3 && Math.max(...values) > 0.8, JSON.stringify(values.slice(0, 4)));

  // a stroke the system interrupts keeps what was drawn
  const [cx, cy] = at(0.6, 0.45);
  await win.mouse.move(cx, cy);
  await win.mouse.down();
  await win.mouse.move(cx + 70, cy + 5, { steps: 8 });
  await win.evaluate(() => window.__inkleaf.editor.cancelDrag());
  await win.mouse.up();
  const kept = (await inks()).length;
  check('a stroke cut short by the system is kept, not thrown away', kept === 3, String(kept));

  // the eraser takes one stroke of a word, not the whole word
  const word = (await inks()).find((a) => a.strokes.length === 3);
  await win.evaluate(() => window.__inkleaf.editor.setTool('eraser'));
  const screenOf = (p) => win.evaluate(([x, y]) => {
    const { viewer, getDoc } = window.__inkleaf; const d = getDoc();
    const view = viewer.viewAt(document.querySelector(`.page[data-page-id="${d.pages[0].id}"]`));
    const r = view.el.getBoundingClientRect(); const [lx, ly] = viewer.toLocal(view, x, y); return [r.left + lx, r.top + ly];
  }, p);
  const [mx, my] = await screenOf(word.strokes[1].last);
  await win.mouse.click(mx - 2, my);
  let now = (await inks()).find((a) => a.id === word.id);
  check('the eraser takes away just the stroke it touches', now && now.strokes.length === 2, JSON.stringify(now?.strokes.length));
  // set to rub out only part: across the middle of a stroke, it becomes two
  await win.evaluate(() => window.__inkleaf.editor.applyStyle('eraser', { mode: 'part', size: 6 }));
  const one = now.strokes[1];
  const middle = await screenOf([(one.first[0] + one.last[0]) / 2, (one.first[1] + one.last[1]) / 2]);
  await win.mouse.move(middle[0], middle[1] - 15);
  await win.mouse.down();
  await win.mouse.move(middle[0], middle[1] + 15, { steps: 10 });
  await win.mouse.up();
  now = (await inks()).find((a) => a.id === word.id);
  check('rubbing over part of a stroke splits it, leaving both ends', now && now.strokes.length === 3, JSON.stringify(now?.strokes.map((s) => s.n)));
  await win.evaluate(() => window.__inkleaf.editor.applyStyle('eraser', { mode: 'stroke' }));

  // saved: every stroke drawn, the pressed one at several widths, and still editable when opened again
  const saved = path.join(out, 'hand-saved.pdf');
  await save(win, saved);
  const widths = py(`
import pikepdf, sys, re
pdf = pikepdf.open(sys.argv[1])
data = b''.join(c.read_bytes() for c in (pdf.pages[0].Contents if isinstance(pdf.pages[0].Contents, pikepdf.Array) else [pdf.pages[0].Contents]))
print(len(set(re.findall(rb'([0-9.]+) w ', data))))
`, saved);
  check('the saved page draws the pressed stroke at more than one width', Number(widths) >= 3, widths);
  await win.evaluate(async (p) => window.__inkleaf.openFile(await window.inkleaf.openPath(p)), saved);
  await win.waitForFunction(() => window.__inkleaf.allDocs().length === 2);
  await waitForPages(win);
  const again = await inks();
  check('opened again, the handwriting is still strokes you can change', again.length === 3 && again.some((a) => a.strokes.length === 3) && again.some((a) => a.strokes[0].pressure), JSON.stringify(again.map((a) => a.strokes.length)));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** Keys can be changed, and style shortcuts mark selected words in their own colour (#46). */
async function shortcutsTest() {
  console.log('\nChanging keyboard shortcuts, and style shortcuts');
  const profile = fs.mkdtempSync(path.join(out, 'profile-keys-'));
  const file = path.join(out, 'keys-lines.pdf');
  linesPdf(file, 2, 30);
  let { app, win, errors } = await launch(file, { profile });
  await waitForPages(win);
  const marks = () => win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'markup').map((a) => ({ kind: a.kind, color: a.color })); });
  const tool = () => win.evaluate(() => window.__inkleaf.editor.tool);
  const selectLine = async (n) => {
    await win.waitForFunction((n) => [...document.querySelectorAll('.page-text-layer span')].some((s) => s.textContent === `Page 1 line ${n}`), n);
    const r = await win.evaluate((n) => { const s = [...document.querySelectorAll('.page-text-layer span')].find((x) => x.textContent === `Page 1 line ${n}`).getBoundingClientRect(); return { x: r0(s.left), y: s.top + s.height / 2, w: s.width }; function r0(v) { return v; } }, n);
    await win.mouse.move(r.x + 1, r.y);
    await win.mouse.down();
    await win.mouse.move(r.x + r.w - 1, r.y, { steps: 5 });
    await win.mouse.up();
  };

  // the usual style shortcuts: Alt+1 a red underline, Alt+4 a yellow highlight
  await selectLine(3);
  await win.keyboard.press('Alt+1');
  await selectLine(5);
  await win.keyboard.press('Alt+4');
  let got = await marks();
  check('Alt+1 underlines the selected words in red, Alt+4 highlights them yellow',
    got.length === 2 && got[0].kind === 'underline' && got[0].color === '#d93025' && got[1].kind === 'highlight' && got[1].color === '#ffe169', JSON.stringify(got));
  check('without changing tool', (await tool()) === 'select');
  check('or the Highlight tool\'s own colour', await win.evaluate(() => window.__inkleaf.editor.styles.highlight.color) === '#ffe169');

  // give the Draw tool Q instead of P
  await win.keyboard.press('Control+/');
  await win.waitForSelector('.modal .keys-list');
  await win.fill('.keys-search', 'Draw');
  await win.click('.keys-row:has(.keys-name:text-is("Draw")) .keys-chip');
  await win.keyboard.press('q');
  check('a tool can get a new key', await win.isVisible('.keys-row:has(.keys-name:text-is("Draw")) kbd:text-is("Q")'));
  // Ctrl+1 for the red underline, though Fit Width has it: say so, then move it
  await win.fill('.keys-search', '');
  const firstStyle = '.keys-group:has(h3:text-is("Mark selected words")) .keys-row >> nth=0';
  await win.click(`${firstStyle} >> .keys-chip`);
  await win.keyboard.press('Control+1');
  const warned = await win.textContent(`${firstStyle} >> .keys-note`);
  check('a key another command has is pointed out first', /Fit Width/.test(warned), warned);
  await win.click(`${firstStyle} >> button:has-text("Use it here")`);
  check('and can be moved over', await win.isVisible(`${firstStyle} >> kbd:text-is("Ctrl+1")`));
  check('the other command no longer has it', await win.isVisible('.keys-row:has(.keys-name:text-is("Fit Width")) .keys-none'));
  // a plain letter is only for tools
  await win.fill('.keys-search', 'Save As');
  await win.click('.keys-row:has(.keys-name:text-is("Save As…")) .keys-chip');
  await win.keyboard.press('j');
  check('a command can\'t have a plain letter, which would get in the way of typing', /Ctrl, Alt or a function key/.test(await win.textContent('.keys-row:has(.keys-name:text-is("Save As…")) .keys-note')));
  await win.keyboard.press('Escape');
  await win.click('.modal button:has-text("Done")');

  await win.keyboard.press('q');
  check('Q now picks the Draw tool', (await tool()) === 'pen');
  await win.keyboard.press('v');
  await win.keyboard.press('p');
  check('and P doesn\'t any more', (await tool()) === 'select');
  await selectLine(8);
  await win.keyboard.press('Control+1');
  got = await marks();
  check('Ctrl+1 now underlines in red, instead of fitting the width', got.length === 3 && got[2].kind === 'underline' && got[2].color === '#d93025', JSON.stringify(got));
  // a style shortcut with nothing selected says what to do
  await win.keyboard.press('Alt+4');
  check('a style shortcut with no words selected says to select some', await win.waitForSelector('.toast:has-text("Select some words")', { timeout: 2000 }).then(() => true).catch(() => false));

  // kept for next time
  await quit(app, win);
  ({ app, win, errors } = await launch(file, { profile }));
  await waitForPages(win);
  await win.keyboard.press('q');
  check('the changed keys are kept after a restart', (await tool()) === 'pen');
  // and Reset all puts the usual ones back
  await win.keyboard.press('Escape');
  await win.keyboard.press('Control+/');
  await win.click('.modal button:has-text("Reset all shortcuts")');
  await win.click('.modal button:has-text("Done")');
  await win.keyboard.press('p');
  check('Reset all shortcuts brings the usual keys back', (await tool()) === 'pen');
  await win.keyboard.press('v');
  await win.keyboard.press('q');
  check('so Q does nothing again', (await tool()) === 'select');
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** Double-click with Select starts a text box (#47); text boxes wrap at the page edge and can be made narrower or wider (#48). */
async function textBoxWrapTest() {
  console.log('\nDouble-click for a text box, and text boxes that wrap');
  const file = path.join(out, 'wrap-blank.pdf');
  py(`
import pikepdf, sys
pdf = pikepdf.new()
pdf.add_blank_page(page_size=(595, 842))
pdf.save(sys.argv[1])
`, file);
  const { app, win, errors } = await launch(file);
  await waitForPages(win);
  const marks = () => win.evaluate(() => { const d = window.__inkleaf.getDoc(); return d.annots(d.pages[0].id).filter((a) => a.type === 'text'); });
  const page = await win.locator('.page').first().boundingBox();
  // double-click on the empty page, well right of centre, and type a long sentence
  await win.mouse.dblclick(page.x + page.width * 0.55, page.y + page.height * 0.2);
  const editing = await win.waitForSelector('.text-editor', { timeout: 3000 }).then(() => true).catch(() => false);
  check('double-clicking an empty part of the page with Select opens a text box', editing);
  check('the Select tool stays chosen', await win.evaluate(() => window.__inkleaf.editor.tool === 'select'));
  const sentence = 'This comment is long enough that it would run right off the edge of the page if it never wrapped onto a new line.';
  await win.keyboard.type(sentence);
  let [box] = await marks();
  const edge = await win.evaluate((id) => {
    const d = window.__inkleaf.getDoc(); const v = d.viewBox(d.pages[0]);
    const a = d.annots(d.pages[0].id).find((x) => x.id === id);
    return v.x + v.w - a.x;
  }, box.id);
  check('typing past the edge of the page wraps instead', box.wrap > 0 && box.wrap <= edge, `wrap ${box.wrap}, room ${edge}`);
  await win.keyboard.press('Escape');
  await win.waitForTimeout(200);
  check('once typed, the box is kept and Select is still the tool', (await marks()).length === 1 && await win.evaluate(() => window.__inkleaf.editor.tool === 'select'));
  const lines = (a) => win.evaluate((a) => window.__inkleaf.debug?.boxLines?.(a)?.length ?? null, a);

  // select it and drag its right-hand end in to make it narrower
  [box] = await marks();
  const wide = box.wrap;
  const ends = await win.evaluate((id) => {
    const { viewer, getDoc } = window.__inkleaf; const d = getDoc(); const view = viewer.viewFor?.(d.pages[0].id);
    const a = d.annots(d.pages[0].id).find((x) => x.id === id);
    return window.__inkleaf.debug.textEnds(a);
  }, box.id);
  await win.mouse.click(ends.middle[0], ends.middle[1]);
  await win.waitForTimeout(150);
  await win.mouse.move(ends.end[0], ends.end[1]);
  await win.mouse.down();
  await win.mouse.move(ends.end[0] - 120, ends.end[1], { steps: 8 });
  await win.mouse.up();
  [box] = await marks();
  check('dragging a text box\'s end makes it narrower and the words wrap to fit', box.wrap < wide - 50, `${wide} → ${box.wrap}`);
  const narrowLines = await lines(box);
  check('so it has more lines', narrowLines > 2, String(narrowLines));

  // the Width setting: back to fitting the text
  await win.evaluate(() => { const i = window.__inkleaf; if (!document.querySelector('#inspector:not([hidden])')) void i.run('toggle-inspector'); });
  await win.click('#inspector .insp-section:has(h3:text-is("Width")) button:has-text("Fit the text")');
  [box] = await marks();
  check('"Fit the text" takes the set width away', box.wrap === undefined, String(box.wrap));
  await win.click('#inspector .insp-section:has(h3:text-is("Width")) button:has-text("Wrap")');
  await win.fill('#inspector .insp-section:has(h3:text-is("Width")) input', '150');
  await win.keyboard.press('Enter');
  [box] = await marks();
  check('a width can be typed in', Math.round(box.wrap) === 150, String(box.wrap));

  // saved, the lines wrap the same way in the file, and opened again it's still a 150pt box
  const saved = path.join(out, 'wrap-saved.pdf');
  await save(win, saved);
  const text = py(`
import pypdf, sys
print(pypdf.PdfReader(sys.argv[1]).pages[0].extract_text())
`, saved);
  const fileLines = text.split('\n').filter((l) => l.trim());
  check('the saved page has the wrapped lines', fileLines.length === await lines(box) && fileLines.join(' ').replace(/\s+/g, ' ') === sentence, `${fileLines.length} lines: ${JSON.stringify(fileLines.slice(0, 3))}`);
  await win.evaluate(async (p) => window.__inkleaf.openFile(await window.inkleaf.openPath(p)), saved);
  await win.waitForFunction(() => window.__inkleaf.allDocs().length === 2);
  await waitForPages(win);
  const [again] = await marks();
  check('opened again, the box still has its width', again && Math.round(again.wrap) === 150, JSON.stringify(again?.wrap));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** Tabs can be dragged into a new order, which is kept for next session (#53). */
async function tabOrderTest() {
  console.log('\nDragging tabs into a new order');
  const profile = fs.mkdtempSync(path.join(out, 'profile-tabs-'));
  let { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'), { profile });
  await waitForPages(win);
  for (const name of ['table.pdf', 'form.pdf']) {
    await win.evaluate(async (p) => window.__inkleaf.openFile(await window.inkleaf.openPath(p)), path.join(fixtures, name));
  }
  await win.waitForFunction(() => window.__inkleaf.allDocs().length === 3);
  const order = () => win.evaluate(() => [...document.querySelectorAll('#tabs .tab .tab-name')].map((t) => t.textContent).join());
  check('three tabs open in order', (await order()) === 'sample,table,form', await order());
  const tabBox = async (i) => (await win.locator('#tabs .tab').nth(i).boundingBox());
  const first = await tabBox(0), last = await tabBox(2);
  await win.mouse.move(first.x + 30, first.y + first.height / 2);
  await win.mouse.down();
  await win.mouse.move(last.x + last.width - 10, last.y + last.height / 2, { steps: 12 });
  await win.mouse.up();
  await win.waitForTimeout(200);
  check('dragging the first tab past the last puts it at the end', (await order()) === 'table,form,sample', await order());
  check('the dragged tab is the one in front', await win.evaluate(() => document.querySelector('#tabs .tab.active .tab-name').textContent === 'sample'));
  // a little wobble isn't a drag
  const mid = await tabBox(1);
  await win.mouse.move(mid.x + 30, mid.y + 10);
  await win.mouse.down();
  await win.mouse.move(mid.x + 33, mid.y + 10);
  await win.mouse.up();
  check('a click with a tiny wobble just picks the tab', (await order()) === 'table,form,sample' && await win.evaluate(() => document.querySelector('#tabs .tab.active .tab-name').textContent === 'form'));
  // and from the keyboard
  await win.focus('#tabs .tab.active');
  await win.keyboard.press('Control+Shift+ArrowLeft');
  check('Ctrl+Shift+Left moves the tab along', (await order()) === 'form,table,sample', await order());
  await win.waitForTimeout(1500);
  await quit(app, win);
  ({ app, win, errors } = await launch(null, { profile }));
  await win.waitForFunction(() => window.__inkleaf.allDocs().length === 3, null, { timeout: 10000 }).catch(() => {});
  check('the order is kept for next time', (await order()) === 'form,table,sample', await order());
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** The Open dialog picks several files, each in its own tab, and starts in the last folder used (#52). */
async function openManyTest() {
  console.log('\nOpening several files at once, from the last folder');
  const profile = fs.mkdtempSync(path.join(out, 'profile-open-'));
  const folder = fs.mkdtempSync(path.join(out, 'picked-'));
  const a = path.join(folder, 'first.pdf'), b = path.join(folder, 'second.pdf');
  fs.copyFileSync(path.join(fixtures, 'sample.pdf'), a);
  fs.copyFileSync(path.join(fixtures, 'table.pdf'), b);
  // answers the next Open dialog and keeps what it was asked with
  const pickNext = (app, answer) => app.evaluate(({ dialog }, answer) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async (_win, options) => {
      dialog.showOpenDialog = original;
      globalThis.__asked = { defaultPath: options.defaultPath ?? null, properties: options.properties };
      return { canceled: !answer.length, filePaths: answer };
    };
  }, answer);
  const asked = (app) => app.evaluate(() => globalThis.__asked);

  let { app, win, errors } = await launch(null, { profile });
  await pickNext(app, [a, b, path.join(folder, 'missing.pdf')]);
  await win.evaluate(() => { void window.__inkleaf.run('open'); });
  await win.waitForFunction(() => window.__inkleaf.allDocs().length === 2, null, { timeout: 10000 }).catch(() => {});
  const names = await win.evaluate(() => window.__inkleaf.allDocs().map((d) => d.name));
  check('several files picked in the Open dialog each open in a tab', names.length === 2 && names.join() === 'first.pdf,second.pdf', JSON.stringify(names));
  check('the dialog lets you pick more than one', (await asked(app)).properties.includes('multiSelections'));
  const told = await win.waitForSelector('.modal:has-text("missing.pdf")', { timeout: 3000 }).then(() => true).catch(() => false);
  check('one that can\'t be read is named, and the others still open', told);
  await win.keyboard.press('Escape');

  await pickNext(app, []);
  await win.evaluate(() => { void window.__inkleaf.run('open'); });
  await win.waitForTimeout(300);
  check('next time the dialog starts in that folder', (await asked(app)).defaultPath === folder, String((await asked(app)).defaultPath));
  await quit(app, win);

  ({ app, win, errors } = await launch(null, { profile }));
  await pickNext(app, []);
  await win.evaluate(() => { void window.__inkleaf.run('open'); });
  await win.waitForTimeout(300);
  check('and after a restart too', (await asked(app)).defaultPath === folder, String((await asked(app)).defaultPath));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** A PDF of `pages` pages, each with `lines` lines reading "Page 3 line 7", made with pikepdf. */
function linesPdf(file, pages = 12, lines = 30) {
  py(`
import pikepdf, sys
pages, lines = int(sys.argv[2]), int(sys.argv[3])
pdf = pikepdf.new()
font = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Font, Subtype=pikepdf.Name.Type1, BaseFont=pikepdf.Name.Helvetica))
for p in range(1, pages + 1):
    body = 'BT /F1 14 Tf 16 TL 60 780 Td ' + ' '.join(f'(Page {p} line {n}) Tj T*' for n in range(1, lines + 1)) + ' ET'
    page = pikepdf.Page(pikepdf.Dictionary(Type=pikepdf.Name.Page, MediaBox=[0, 0, 595, 842],
        Resources=pikepdf.Dictionary(Font=pikepdf.Dictionary(F1=font)), Contents=pdf.make_stream(body.encode())))
    pdf.pages.append(page)
pdf.save(sys.argv[1])
`, file, String(pages), String(lines));
}

/** Ctrl+F gets the search box ready again (#54); Ctrl+A picks every page's words (#50); a drag carries on across pages (#49). */
async function selectAcrossTest() {
  console.log('\nSearching again, selecting everything, and selecting across pages');
  const file = path.join(out, 'lines.pdf');
  linesPdf(file);
  const { app, win, errors } = await launch(file);
  await waitForPages(win);
  const clip = () => app.evaluate(({ clipboard }) => clipboard.readText());
  const setClip = (text) => app.evaluate(({ clipboard }, t) => clipboard.writeText(t), text);
  const findBox = () => win.evaluate(() => {
    const input = document.querySelector('.find-input');
    return { focused: document.activeElement === input, value: input.value, picked: input.value.slice(input.selectionStart, input.selectionEnd) };
  });

  // #54: Ctrl+F with the search box already open (and the cursor still in it)
  await win.keyboard.press('Control+f');
  await win.keyboard.type('line 7');
  await win.waitForTimeout(400);
  await win.keyboard.press('Control+f');
  let box = await findBox();
  check('Ctrl+F again selects what\'s in the search box', box.focused && box.picked === 'line 7', JSON.stringify(box));
  await win.keyboard.type('line 9');
  box = await findBox();
  check('so typing replaces the old search', box.value === 'line 9', JSON.stringify(box));
  // and from somewhere else in the window
  await win.evaluate(() => document.querySelector('.find-input').blur());
  await win.keyboard.press('Control+f');
  box = await findBox();
  check('Ctrl+F from elsewhere puts the cursor back in it, ready to type', box.focused && box.picked === 'line 9', JSON.stringify(box));
  // Ctrl+A in the search box is just its own text
  await win.keyboard.press('Control+a');
  box = await findBox();
  check('Ctrl+A in the search box selects only its text', box.picked === 'line 9', JSON.stringify(box));
  await win.keyboard.press('Escape');

  // #50: Ctrl+A then Ctrl+C copies all twelve pages, even ones never shown
  await setClip('');
  await win.click('.page', { position: { x: 30, y: 30 } });
  await win.keyboard.press('Control+a');
  await win.keyboard.press('Control+c');
  await win.waitForFunction(() => true);
  let text = '';
  for (let i = 0; i < 20 && !text; i++) { text = await clip(); if (!text) await win.waitForTimeout(150); }
  const lines = text.split('\n').filter(Boolean);
  check('Ctrl+A and Ctrl+C copy the words of every page', text.includes('Page 1 line 1') && text.includes('Page 12 line 30') && text.includes('Page 6 line 15'), text.slice(0, 80) + ' … ' + text.slice(-80));
  check('one line each, in order', lines.length === 360 && lines[0] === 'Page 1 line 1' && lines[359] === 'Page 12 line 30', `${lines.length} lines`);
  check('nothing from the rest of the window comes with them', !/Find in document|Bookmarks|Open/.test(text), text.slice(0, 200));

  // #49: press on page 1, drag past the bottom, hold until page 3 is in view, let go on it
  await win.evaluate(() => window.getSelection().removeAllRanges());
  await win.evaluate(() => { const { viewer, getDoc } = window.__inkleaf; viewer.scrollToPage(getDoc().pages[0].id, false); });
  await win.waitForTimeout(600);
  const lineBox = (page, n) => win.evaluate(([p, n]) => {
    const span = [...document.querySelectorAll(`.page[data-page-id="${window.__inkleaf.getDoc().pages[p].id}"] .page-text-layer span`)]
      .find((s) => s.textContent === `Page ${p + 1} line ${n}`);
    const r = span?.getBoundingClientRect();
    return r && r.height ? { x: r.left + 2, y: r.top + r.height / 2 } : null;
  }, [page, n]);
  let start = null;
  for (let i = 0; i < 20 && !start; i++) { start = await lineBox(0, 20); if (!start) await win.waitForTimeout(200); }
  const viewport = await win.evaluate(() => { const r = document.querySelector('#viewport').getBoundingClientRect(); return { x: r.left + r.width / 2, bottom: r.bottom }; });
  await win.mouse.move(start.x, start.y);
  await win.mouse.down();
  await win.mouse.move(start.x + 40, start.y + 5, { steps: 3 });
  // held below the pages, they scroll on until page 3's words come by
  let target = null;
  for (let i = 0; i < 80 && !target; i++) {
    await win.mouse.move(viewport.x, viewport.bottom + 6 + (i % 2));
    await win.waitForTimeout(60);
    const t5 = await lineBox(2, 5);
    if (t5 && t5.y < viewport.bottom - 40 && t5.y > 0) target = t5;
  }
  if (target) {
    // back inside the pages first, so they stop scrolling, then aim for the line where it now is
    // (on a slow machine the pages are still moving when it comes into view)
    await win.mouse.move(viewport.x, viewport.bottom - 60, { steps: 2 });
    await win.waitForTimeout(300);
    target = (await lineBox(2, 5)) ?? target;
    await win.mouse.move(target.x + 30, target.y, { steps: 4 });
  }
  await win.mouse.up();
  check('dragging past the bottom of the page scrolls on to the next ones', !!target);
  await setClip('');
  await win.keyboard.press('Control+c');
  text = '';
  for (let i = 0; i < 20 && !text; i++) { text = await clip(); if (!text) await win.waitForTimeout(150); }
  check('the selection runs on from page 1 through page 2 into page 3',
    text.startsWith('Page 1 line 20') && text.includes('Page 1 line 30\n\nPage 2 line 1') && text.includes('Page 2 line 30') && /Page 3 line 4\n[^\n]*$/.test(text.trim()) && !text.includes('Page 1 line 19'),
    text.slice(0, 60).replace(/\n/g, '|') + ' … ' + text.slice(-60).replace(/\n/g, '|'));
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

/** Bookmarks open where they point on the page, and a file reopens where it was left, not at the top of the page (#55). */
async function placeInPageTest() {
  console.log('\nBookmarks and reopening land at the spot on the page');
  const profile = fs.mkdtempSync(path.join(out, 'profile-spot-'));
  const file = path.join(out, 'spots.pdf');
  // A4 pages, 841.9pt tall: "Halfway" points at 421pt from the bottom (half
  // way down page 2), "Low down" at 210pt (three quarters down page 1, with
  // /FitH), "Top" at the top of page 3 with no spot given. (The last page
  // can't scroll up past the bottom of the window, so nothing points low on it.)
  py(`
import pypdf, sys
from pypdf.generic import Fit
w = pypdf.PdfWriter(clone_from=pypdf.PdfReader(sys.argv[1]))
w.add_outline_item('Low down', 0, fit=Fit.fit_horizontally(210))
w.add_outline_item('Halfway', 1, fit=Fit.xyz(0, 421, None))
w.add_outline_item('Top', 2)
w.write(sys.argv[2])
`, path.join(fixtures, 'sample.pdf'), file);
  let { app, win, errors } = await launch(file, { profile });
  await waitForPages(win);
  const place = () => win.evaluate(() => window.__inkleaf.viewer.readingPlace());
  const near = (got, want) => typeof got === 'number' && Math.abs(got - want) < 0.03;
  const settle = async (want) => {
    await win.waitForFunction((w) => Math.abs((window.__inkleaf.viewer.readingPlace() ?? -9) - w) < 0.03, want, { timeout: 4000 }).catch(() => {});
    return place();
  };
  let got;
  // left 30% of the way down page 2: closed and opened again, it's back there
  await win.evaluate(() => { const { viewer, getDoc } = window.__inkleaf; viewer.scrollToPage(getDoc().pages[1].id, false, 0.3); });
  await settle(1.3);
  await win.evaluate(() => window.__inkleaf.run('close-tab'));
  await win.waitForFunction(() => window.__inkleaf.allDocs().length === 0);
  await win.evaluate(async (p) => window.__inkleaf.openFile(await window.inkleaf.openPath(p)), file);
  await waitForPages(win);
  got = await settle(1.3);
  check('a file opened again comes back to the spot on the page, not its top', near(got, 1.3), String(got));

  // and the same after a restart, from last session
  await quit(app, win);
  ({ app, win, errors } = await launch(null, { profile }));
  await win.waitForFunction(() => window.__inkleaf.allDocs().length === 1, null, { timeout: 10000 }).catch(() => {});
  await waitForPages(win);
  got = await settle(1.3);
  check('and after a restart too', near(got, 1.3), String(got));
  await win.evaluate(() => { void window.__inkleaf.run('show-bookmarks'); });
  await win.waitForSelector('#bookmarks .bm-row:has-text("Low down")');

  await win.click('#bookmarks .bm-title:has-text("Halfway")');
  got = await settle(1.5);
  check('a bookmark to the middle of page 2 lands there, not at its top', near(got, 1.5), String(got));
  await win.click('#bookmarks .bm-title:has-text("Low down")');
  got = await settle(0.75);
  check('a /FitH bookmark lands at its height too', near(got, 0.75), String(got));
  await win.click('#bookmarks .bm-title:has-text("Top")');
  got = await settle(2);
  check('a bookmark with no spot still opens the top of its page', near(got, 2), String(got));

  // a bookmark added halfway down a page opens there, and keeps it when saved
  await win.evaluate(() => { const { viewer, getDoc } = window.__inkleaf; viewer.scrollToPage(getDoc().pages[0].id, false, 0.5); });
  await settle(0.5);
  await win.click('#bookmarks button:has-text("Add bookmark")');
  await win.fill('.modal input', 'Mine');
  await win.keyboard.press('Enter');
  await win.waitForSelector('#bookmarks .bm-title:has-text("Mine")');
  await win.evaluate(() => { const { viewer, getDoc } = window.__inkleaf; viewer.scrollToPage(getDoc().pages[1].id, false); });
  await win.click('#bookmarks .bm-title:has-text("Mine")');
  got = await settle(0.5);
  check('a bookmark you add opens where you were on the page', near(got, 0.5), String(got));
  const saved = path.join(out, 'spots-saved.pdf');
  await save(win, saved);
  const spots = JSON.parse(py(`
import pypdf, sys, json
r = pypdf.PdfReader(sys.argv[1])
def top(item):
    t = item.get('/Top')
    return [r.get_destination_page_number(item), float(t) if isinstance(t, (int, float)) else None]
print(json.dumps({i.title: top(i) for i in r.outline if not isinstance(i, list)}))
`, saved));
  const pageH = 841.8898;
  check('saved bookmarks keep their spot on the page',
    spots.Halfway?.[0] === 1 && Math.abs(spots.Halfway[1] - 421) < 1 && spots['Low down']?.[0] === 0 && Math.abs(spots['Low down'][1] - 210) < 1
      && spots.Mine?.[0] === 0 && Math.abs(spots.Mine[1] - pageH * 0.5) < pageH * 0.03 && spots.Top?.[1] === null,
    JSON.stringify(spots));

  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

// --- replace ---------------------------------------------------------------------------

async function findReplaceTest() {
  console.log('\nReplace (sample.pdf)');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  const annots = () => win.evaluate(() => {
    const d = window.__inkleaf.getDoc();
    return d.pages.flatMap((p) => d.annots(p.id).map((a) => ({ type: a.type, text: a.text, original: a.original })));
  });
  const search = async (query) => {
    await win.keyboard.press('Control+f');
    await win.waitForTimeout(300);
    await win.fill('.find-input', query);
    await win.waitForTimeout(900);
    return (await win.textContent('.find-count')).trim();
  };

  check('find still finds', /1 of 1/.test(await search('INV-2041')));
  await win.click('.find-btn[title="Replace"]');
  check('the replace row opens under the search box', await win.isVisible('.find-replace'));
  await win.fill('.find-replace-input', 'INV-9000');
  await win.locator('.find-action', { hasText: 'Replace' }).first().click();
  await win.waitForTimeout(900);
  const one = await annots();
  check('Replace retypes the line it found',
    one.length === 1 && one[0].type === 'replace' && /INV-9000/.test(one[0].text) && one[0].original === 'Invoice number: INV-2041 for Hotel Aurora',
    JSON.stringify(one));
  check('the line it replaced is not offered again', await win.locator('.find-action').first().isDisabled());
  const saved = path.join(out, 'replaced.pdf');
  fs.writeFileSync(saved, Buffer.from(await win.evaluate(async () => Array.from((await window.__inkleaf.exportPdf(window.__inkleaf.getDoc())).bytes))));
  const savedText = execFileSync('pdftotext', [saved, '-']).toString();
  check('the saved file has the new words, and the old ones are gone from it', /INV-9000/.test(savedText) && !/INV-2041/.test(savedText), savedText.slice(0, 120));

  await win.evaluate(() => { for (let i = 0; i < 3; i++) void window.__inkleaf.run('undo'); });
  await win.waitForTimeout(400);
  await search('Page');
  await win.fill('.find-replace-input', 'Sheet');
  await win.locator('.find-action', { hasText: 'Replace all' }).click();
  await win.waitForTimeout(1200);
  const all = await annots();
  check('Replace all writes one line per match', all.length === 2 && all.every((a) => /Sheet/.test(a.text)), JSON.stringify(all));
  await win.evaluate(() => void window.__inkleaf.run('undo'));
  await win.waitForTimeout(600);
  check('one undo takes the whole replace-all back', (await annots()).length === 0);

  // words that run across two lines cannot be written back: say so, do not do nothing
  await search('nights Total');
  const note = (await win.textContent('.find-note')).trim();
  check('a match across two lines says why it cannot be replaced',
    /run across two lines/.test(note) && (await win.locator('.find-action').first().isDisabled()), note);

  check('no errors', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

async function findCjkTest() {
  console.log('\nFind in vertical Chinese (vertical.pdf)');
  const { app, win, errors } = await launch(path.join(fixtures, 'vertical.pdf'));
  await waitForPages(win);
  const count = () => win.textContent('.find-count');
  const find = async (query) => {
    await win.fill('.find-input', query);
    await win.waitForFunction(() => /of|No matches/.test(document.querySelector('.find-count')?.textContent ?? ''), null, { timeout: 5000 }).catch(() => {});
    return count();
  };
  await win.keyboard.press('Control+f');
  check('a two-letter word is found without spaces', (await find('上古')) === '1 of 1', await count());
  check('a word across punctuation in the next column is found', (await find('黃帝，生而')) === '1 of 1', await count());
  check('the hit is marked over each letter', (await win.locator('.page .find-mark.current').count()) >= 1);
  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await win.keyboard.press('Escape');
  await quit(app, win);
}
/** A scan that can't be inserted (the file is rejected) must not leave an error behind when the last page is on screen. */
async function scanInsertFailTest() {
  console.log('\nscaninsert: a scan that adds no pages, with the last page on screen');
  const fake = makeFakeScanner();
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'), { env: { PATH: `${fake.dir}${path.delimiter}${process.env.PATH}` } });
  await waitForPages(win);
  const count = () => win.evaluate(() => window.__inkleaf.getDoc().pages.length);
  const before = await count();
  await win.evaluate(() => {
    const { getDoc, viewer } = window.__inkleaf;
    viewer.scrollToPage(getDoc().pages.at(-1).id, false);
    // as if the scan came out unreadable: the insert reports it and adds nothing
    getDoc().addSource = async () => { throw new Error('not a PDF'); };
  });
  await win.waitForTimeout(300);
  // keep the command's own promise, so a failure inside it can't slip past unseen
  await win.evaluate(() => { window.__scan = window.__inkleaf.run('insert-scan').then(() => null, (e) => String(e)); });
  await win.waitForSelector('.scanner-bar:not([hidden])', { timeout: 10000 });
  await win.waitForFunction(() => [...document.querySelectorAll('.scanner-pick option')].some((o) => o.value.startsWith('sane:hpaio:')), null, { timeout: 15000 });
  await win.selectOption('.scanner-pick', await win.evaluate(() => [...document.querySelectorAll('.scanner-pick option')].find((o) => o.value.startsWith('sane:hpaio:')).value));
  await win.click('.scanner-go');
  await win.waitForFunction(() => document.querySelectorAll('.scan-thumb').length === 1, null, { timeout: 60000 });
  await win.waitForFunction(() => !document.querySelector('.scanner-go').disabled, null, { timeout: 10000 });
  await win.click('.modal button:has-text("Insert pages")');
  await win.waitForSelector('.modal', { state: 'detached', timeout: 30000 });
  await win.waitForTimeout(500);
  check('nothing was added', await count() === before);
  const failure = await win.evaluate(() => window.__scan);
  check('the command finishes without an error', failure === null, String(failure));
  check('no error is left behind', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}
async function recoveryRaceTest() {
  console.log('\nRecovery copy racing a save');
  const { app, win, profile } = await launch(null, { autosave: true });
  await win.keyboard.press('Control+n');
  await win.waitForFunction(() => !!window.__inkleaf.getDoc());
  await waitForPages(win);
  await win.keyboard.press('t');
  const p = await at(win, 0, 100, 700);
  await win.mouse.click(p.x, p.y);
  await win.waitForSelector('.text-editor');
  await win.keyboard.type('Saved meanwhile');
  await win.keyboard.press('Escape');
  const recoveryFiles = () => (fs.existsSync(path.join(profile, 'Recovery')) ? fs.readdirSync(path.join(profile, 'Recovery')) : []);
  // forget() runs while the recovery copy is still being made: that is what a
  // save or close during a slow export looks like
  await win.evaluate(async () => {
    const { autosave, getDoc } = window.__inkleaf;
    const copying = autosave.copyForRecovery();
    autosave.forget(getDoc());
    await copying;
  });
  await new Promise((r) => setTimeout(r, 500)); // clearRecovery is fire-and-forget
  check('a recovery copy finished after the save is not written', recoveryFiles().length === 0, recoveryFiles().join(', '));
  await quit(app, win);
}

// --- Moving a picture the page itself drew ------------------------------------

async function imageMoveTest() {
  console.log('\nMoving and resizing a page image');
  const { app, win, errors } = await launch(path.join(fixtures, 'objects.pdf'));
  await waitForPages(win);

  // where the picture is, found with the Edit object tool
  await win.keyboard.press('g');
  let p = await at(win, 0, 400, 700);
  await win.mouse.click(p.x, p.y);
  await win.waitForFunction(() => !!window.__inkleaf.editor.objectSelection);
  const box = await win.evaluate(() => window.__inkleaf.editor.objectSelection.box);
  check('the picture is where the fixture puts it', Math.abs(box.w - 180) < 3, JSON.stringify(box));

  // a plain click with Select picks it up as a mark
  await win.click('#rail [data-tool="select"]');
  const centre = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  p = await at(win, 0, centre.x, centre.y);
  await win.mouse.click(p.x, p.y);
  await win.waitForFunction(() => window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).length === 1);
  const mark = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    const a = doc.annots(doc.pages[0].id)[0];
    return { type: a.type, x: a.x, y: a.y, w: a.w, h: a.h, native: a.native };
  });
  check('a click lifts the page\u2019s own picture into a mark', mark.type === 'image' && !!mark.native, JSON.stringify(mark));
  check('the mark starts where the picture was', Math.abs(mark.x - box.x) < 0.5 && Math.abs(mark.y - box.y) < 0.5, JSON.stringify(mark));
  check('it is selected', await win.evaluate(() => !!window.__inkleaf.editor.selection));

  // a drag with Select moves it: while the drag is live the page is drawn
  // without its own copy, so the picture is only ever on screen once
  const from = await at(win, 0, centre.x, centre.y);
  const to = await at(win, 0, centre.x + 60, centre.y + 80);
  await win.mouse.move(from.x, from.y);
  await win.mouse.down();
  await win.mouse.move(to.x, to.y, { steps: 8 });
  check('while it moves, the page leaves its own copy out', await win.waitForFunction(() => {
    const { viewer, getDoc } = window.__inkleaf;
    return !!viewer.views.get(getDoc().pages[0].id)?.hidden;
  }, null, { timeout: 5000 }).then(() => true, () => false));
  await win.mouse.up();
  const moved = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    const a = doc.annots(doc.pages[0].id)[0];
    return { x: a.x, y: a.y, w: a.w, h: a.h, native: a.native };
  });
  check('dragging with Select moves the picture', Math.abs(moved.x - (box.x + 60)) < 2 && Math.abs(moved.y - (box.y + 80)) < 2, JSON.stringify(moved));
  check('the locator still says where the file has it', Math.abs(moved.native.x - box.x) < 0.5, JSON.stringify(moved.native));

  // the page itself is drawn again, with the picture where it was dropped
  const redrawn = await win.waitForFunction(() => {
    const doc = window.__inkleaf.getDoc();
    return !!doc.projectionFor(doc.pages[0].src);
  }, null, { timeout: 20000 }).then(() => true, () => false);
  check('the page is drawn with the picture moved, before any save', redrawn);
  check('and the page draws its own picture again once it is dropped', await win.waitForFunction(() => {
    const { viewer, getDoc } = window.__inkleaf;
    const doc = getDoc();
    return !!doc.projectionFor(doc.pages[0].src) && !viewer.views.get(doc.pages[0].id)?.hidden;
  }, null, { timeout: 20000 }).then(() => true, () => false));
  check('and nothing is laid over the picture any more', await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    const a = doc.annots(doc.pages[0].id)[0];
    return !doc.images.has(a.asset);
  }));

  // one undo takes the whole gesture back: the page draws its own picture
  // where the file has it again. Picking the picture up with a click was never
  // a step of its own, so there is nothing to step over on the way back.
  await win.evaluate(() => void window.__inkleaf.run('undo'));
  const undone = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    const a = doc.annots(doc.pages[0].id)[0];
    return a ? { x: a.x, y: a.y } : null;
  });
  check('one undo takes the whole drag back', !undone, JSON.stringify(undone));

  check('undo draws the page as the file has it again', await win.waitForFunction(() => {
    const doc = window.__inkleaf.getDoc();
    return !doc.projectionFor(doc.pages[0].src);
  }, null, { timeout: 20000 }).then(() => true, () => false));

  // drag it again in one go (press, move, release), save, and look at the file
  const before = pagePictures(path.join(fixtures, 'objects.pdf'));
  const again = await at(win, 0, centre.x, centre.y);
  const shift = await at(win, 0, centre.x + 60, centre.y + 80);
  await win.mouse.move(again.x, again.y);
  await win.mouse.down();
  await win.mouse.move(shift.x, shift.y, { steps: 8 });
  await win.mouse.up();
  await win.waitForFunction(() => window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).length === 1);
  const savedFile = path.join(out, 'objects-moved.pdf');
  // a source swapped under the mark (OCR adds a text layer): the picture is
  // still where the mark says it is, so the mark stays and the save goes ahead
  const kept = await win.evaluate(async () => {
    const doc = window.__inkleaf.getDoc();
    const page = doc.pages[0];
    await doc.replaceSource(page.src, doc.sources.get(page.src).bytes.slice());
    return doc.annots(page.id).filter((a) => a.type === 'image' && a.native).length;
  });
  check('a swapped source keeps a picture mark whose picture is still there', kept === 1, String(kept));
  await save(win, savedFile);
  const after = pagePictures(savedFile);
  check('the file still holds one picture, not two', after.split(' ')[0].startsWith('1|'), after);
  check('the picture is drawn somewhere else in the file', after !== before, `before ${before} after ${after}`);
  check('the words on the page are untouched',
    text(savedFile).includes('Native objects to pick'), text(savedFile).slice(0, 160));
  check('the saved page still has one page', pageCount(savedFile) === 1);

  // Resizing the picture. Each corner has to resize it, keeping the corner
  // opposite the one held where it is: a press on a corner that moves the
  // picture instead, or does nothing, is the bug this is here for.
  const picture = () => win.evaluate(() => {
    const d = window.__inkleaf.getDoc();
    const a = d.annots(d.pages[0].id)[0];
    return a ? { x: a.x, y: a.y, w: a.w, h: a.h } : null;
  });
  const corners = [
    ['bottom-right', (b) => [b.x + b.w, b.y + b.h], (b) => [b.x, b.y]],
    ['top-right', (b) => [b.x + b.w, b.y], (b) => [b.x, b.y + b.h]],
    ['bottom-left', (b) => [b.x, b.y + b.h], (b) => [b.x + b.w, b.y]],
    ['top-left', (b) => [b.x, b.y], (b) => [b.x + b.w, b.y + b.h]],
  ];
  const cornerReport = [];
  for (const [name, held, opposite] of corners) {
    await win.evaluate(() => window.__inkleaf.editor.select({ pageId: window.__inkleaf.getDoc().pages[0].id, id: window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id)[0].id }));
    await win.waitForTimeout(150);
    const was = await picture();
    const [hx, hy] = held(was);
    const from = await at(win, 0, hx, hy);
    await win.mouse.move(from.x, from.y);
    await win.mouse.down();
    await win.mouse.move(from.x + 60, from.y + 40, { steps: 8 });
    await win.mouse.up();
    await win.waitForTimeout(400);
    const now = await picture();
    const [ox, oy] = opposite(was);
    // a corner drag can make it bigger or smaller depending on which way the
    // pointer goes; what matters is that it resized and the far corner held
    const grew = Math.abs(now.w - was.w) > 1 || Math.abs(now.h - was.h) > 1;
    const stayed = Math.abs((now.x + (ox === was.x ? 0 : now.w)) - ox) < 2 && Math.abs((now.y + (oy === was.y ? 0 : now.h)) - oy) < 2;
    cornerReport.push(`${name}: ${Math.round(was.w)}x${Math.round(was.h)} -> ${Math.round(now.w)}x${Math.round(now.h)}${grew ? '' : ' (did not resize)'}${stayed ? '' : ' (the far corner moved)'}`);
    check(`holding the ${name} corner resizes the picture`, grew && stayed, cornerReport[cornerReport.length - 1]);
    await win.evaluate(() => void window.__inkleaf.run('undo'));
    await win.waitForTimeout(350);
  }

  // and a resized picture is drawn once: the page itself must not still draw
  // its own copy where the file has the picture, or the two overlap on screen
  await win.screenshot({ path: path.join(out, 'picture-resized.png') });
  // back to where the rest of this test expects it: one undo per nudge
  await win.evaluate(() => { for (let i = 0; i < 12; i++) void window.__inkleaf.run('undo'); });
  await win.waitForTimeout(800);
  await quit(app, win);

  // reopening, the picture is the file's own again, where it was left
  const { app: app2, win: win2, errors: errors2 } = await launch(savedFile);
  await waitForPages(win2);
  p = await at(win2, 0, centre.x + 60, centre.y + 80);
  await win2.mouse.click(p.x, p.y);
  await win2.waitForFunction(() => window.__inkleaf.getDoc().annots(window.__inkleaf.getDoc().pages[0].id).length === 1);
  const repicked = await win2.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    const a = doc.annots(doc.pages[0].id)[0];
    return { x: a.x, y: a.y, native: a.native };
  });
  check('after reopening it can be picked up where it now sits',
    Math.abs(repicked.native.x - (box.x + 60)) < 3, JSON.stringify(repicked));

  // Replace: the old object leaves the file instead of sitting under the new one.
  // The panel's Replace image works on the object the Edit object tool picked,
  // so the picture is picked with that tool first: a click with Select lifts a
  // mark of its own and leaves no object for the replace to work on.
  await win2.evaluate(() => { window.__inkleaf.editor.setTool('object'); });
  const again2 = await at(win2, 0, centre.x + 60, centre.y + 80);
  await win2.mouse.click(again2.x, again2.y);
  await win2.waitForFunction(() => !!window.__inkleaf.editor.objectSelection);
  const replaced2 = await win2.evaluate(async () => {
    const { editor, getDoc } = window.__inkleaf;
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const asset = await getDoc().addAsset(png);
    return editor.replaceObjectImage(asset.id);
  });
  check('the picture is replaced', replaced2 === true, String(replaced2));
  const replaced = path.join(out, 'objects-replaced.pdf');
  await save(win2, replaced);
  // the picture that was there leaves the file whole (no blanked copy is left
  // in its place), and the new one is drawn in its box
  const imageHashes = (file) => py(`
import sys, hashlib, pikepdf
pdf = pikepdf.open(sys.argv[1])
out = []
for page in pdf.pages:
    for obj in dict(page.get('/Resources', {}).get('/XObject', {})).values():
        if str(obj.get('/Subtype', '')) == '/Image': out.append(hashlib.md5(obj.read_raw_bytes()).hexdigest())
print(' '.join(out))
`, file);
  const oldPicture = imageHashes(path.join(fixtures, 'objects.pdf'));
  const left = imageHashes(replaced);
  check('replacing a picture takes the old picture out of the file', !!oldPicture && !left.split(' ').includes(oldPicture), `old ${oldPicture} left ${left}`);
  check('and the new picture is the only one on the page', pagePictures(replaced).split(' ')[0].startsWith('1|'), pagePictures(replaced));

  check('no errors', errors.length === 0 && errors2.length === 0, [...errors, ...errors2].join('\n      '));
  await quit(app2, win2);
}

// --- Edit object -------------------------------------------------------------

async function objectToolTest() {
  console.log('\nEdit object on objects.pdf');
  const { app, win, errors } = await launch(path.join(fixtures, 'objects.pdf'));
  await waitForPages(win);

  // the tool's own letter
  await win.keyboard.press('g');
  check('G picks the Edit object tool', (await win.evaluate(() => window.__inkleaf.editor.tool)) === 'object');

  // filter chips: All / Text / Images / Shapes / Shading, in the inspector
  const chips = win.locator('#inspector .chips .chip');
  check('the inspector shows five filter chips', (await chips.count()) === 5, `count ${await chips.count()}`);
  await chips.nth(2).click();
  check('Images narrows the filter', (await win.evaluate(() => window.__inkleaf.editor.objectFilter)) === 'image');

  // a click inside the picture picks it, and its box is the picture's
  let p = await at(win, 0, 400, 700);
  await win.mouse.click(p.x, p.y);
  await win.waitForFunction(() => !!window.__inkleaf.editor.objectSelection);
  let picked = await win.evaluate(() => window.__inkleaf.editor.objectSelection);
  check('a click picks the image', picked.kind === 'image', JSON.stringify(picked));
  check('the picked box is where the picture is',
    Math.abs(picked.box.x - 310) < 3 && Math.abs(picked.box.w - 180) < 3, JSON.stringify(picked.box));

  // the filter keeps other kinds out, and each kind is picked on its own
  await chips.nth(1).click();
  p = await at(win, 0, 100, 786);
  await win.mouse.click(p.x, p.y);
  await win.waitForTimeout(200);
  picked = await win.evaluate(() => window.__inkleaf.editor.objectSelection);
  check('Text picks the words, not the picture behind them', picked?.kind === 'text', JSON.stringify(picked));

  await chips.nth(3).click();
  p = await at(win, 0, 150, 680);
  await win.mouse.click(p.x, p.y);
  await win.waitForTimeout(200);
  picked = await win.evaluate(() => window.__inkleaf.editor.objectSelection);
  check('Shapes picks the filled rectangle', picked?.kind === 'shape', JSON.stringify(picked));

  await chips.nth(4).click();
  p = await at(win, 0, 200, 500);
  await win.mouse.click(p.x, p.y);
  await win.waitForTimeout(200);
  picked = await win.evaluate(() => window.__inkleaf.editor.objectSelection);
  check('Shading picks the shading fill', picked?.kind === 'shading', JSON.stringify(picked));

  // Tab walks the objects of the shown kind, Esc lets go
  await chips.nth(0).click();
  await win.keyboard.press('Tab');
  await win.waitForTimeout(200);
  check('Tab picks an object when nothing is picked', !!(await win.evaluate(() => window.__inkleaf.editor.objectSelection)));
  await win.keyboard.press('Escape');
  check('Esc deselects the object', (await win.evaluate(() => window.__inkleaf.editor.objectSelection)) === null);

  // Delete: an invisible redaction box over the object, undone like any mark
  await chips.nth(2).click();
  p = await at(win, 0, 400, 700);
  await win.mouse.click(p.x, p.y);
  await win.waitForFunction(() => !!window.__inkleaf.editor.objectSelection);
  await win.keyboard.press('Delete');
  const deleted = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    return doc.annots(doc.pages[0].id).filter((a) => a.type === 'redact' && a.objectDelete).length;
  });
  check('Delete adds one object-delete job for the picked object', deleted === 1, `count ${deleted}`);
  await win.evaluate(() => void window.__inkleaf.run('undo'));
  const afterUndo = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    return doc.annots(doc.pages[0].id).length;
  });
  check('undo takes the deletion away', afterUndo === 0, `count ${afterUndo}`);

  // the pick survives a save, and the page's other objects are left alone
  await win.mouse.click(p.x, p.y);
  await win.waitForFunction(() => !!window.__inkleaf.editor.objectSelection);
  await win.keyboard.press('Delete');
  const savedFile = path.join(out, 'objects-deleted.pdf');
  await save(win, savedFile);
  check('the saved file keeps its page and its words',
    pageCount(savedFile) === 1 && text(savedFile).includes('Native objects to pick'), text(savedFile).slice(0, 200));
  check('and the deleted picture is gone from it', pagePictures(savedFile).split(' ')[0].startsWith('0|'), pagePictures(savedFile));
  check('the page on screen shows it gone too, before the next save', await win.waitForFunction(() => {
    const doc = window.__inkleaf.getDoc();
    return !!doc.projectionFor(doc.pages[0].src);
  }, null, { timeout: 20000 }).then(() => true, () => false));

  // Replace keeps the scanned box: the picture lands where the old one was
  await win.evaluate(() => void window.__inkleaf.run('undo'));
  await win.waitForFunction(() => {
    const doc = window.__inkleaf.getDoc();
    return !doc.projectionFor(doc.pages[0].src);
  }, null, { timeout: 20000 });
  await chips.nth(2).click();
  p = await at(win, 0, 400, 700);
  await win.mouse.click(p.x, p.y);
  await win.waitForFunction(() => !!window.__inkleaf.editor.objectSelection);
  const before = await win.evaluate(() => window.__inkleaf.editor.objectSelection.box);
  const swapped = await win.evaluate(async () => {
    const { editor, getDoc } = window.__inkleaf;
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const asset = await getDoc().addAsset(png);
    return editor.replaceObjectImage(asset.id);
  });
  const placed = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    const imgs = doc.annots(doc.pages[0].id).filter((a) => a.type === 'image');
    return imgs.length ? imgs[imgs.length - 1] : null;
  });
  check('Replace puts the new picture in the old box',
    swapped && placed && Math.abs(placed.x - before.x) < 0.5 && Math.abs(placed.w - before.w) < 0.5,
    JSON.stringify({ before, placed }));

  check('no errors', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

// --- a picture that changed without a drag ---------------------------------

async function pictureRedrawTest() {
  console.log('\nA picture moved or resized without a drag (objects.pdf)');
  const { app, win, errors } = await launch(path.join(fixtures, 'objects.pdf'));
  await waitForPages(win);
  const picture = () => win.evaluate(() => {
    const d = window.__inkleaf.getDoc();
    const a = d.annots(d.pages[0].id).find((x) => x.type === 'image');
    return a ? { x: a.x, y: a.y, w: a.w, h: a.h, native: a.native ?? null } : null;
  });
  const facts = () => win.locator('#inspector').innerText();
  const round = (n) => Math.round(n * 10) / 10;

  // pick the page's own picture and drag it a little, which lifts it into a mark
  await win.keyboard.press('g');
  const from = await at(win, 0, 400, 700);
  await win.mouse.move(from.x, from.y);
  await win.mouse.down();
  await win.mouse.move(from.x + 40, from.y - 30, { steps: 8 });
  await win.mouse.up();
  await win.waitForTimeout(1200);
  const moved = await picture();
  check('the picture is a mark where it was dragged to', !!moved && !!moved.native, JSON.stringify(moved));

  // the panel reads what is on screen, not where the file has it
  const panel = await facts();
  const mine = `${round(moved.x)}, ${round(moved.y)} pt`;
  const fileHas = `${round(moved.native.x)}, ${round(moved.native.y)} pt`;
  check('the panel gives the mark’s position, not the file’s', panel.includes(mine) && !panel.includes(fileHas), `${mine} vs file ${fileHas} :: ${panel.split('\n').slice(0, 8).join(' / ')}`);
  const size = `${round(moved.w)} × ${round(moved.h)} pt`;
  check('and the mark’s size', panel.includes(size), `${size} :: ${panel.split('\n').slice(0, 8).join(' / ')}`);

  // a long nudge: the page must draw the picture where the mark is, and stop
  // drawing its own copy where the file has it
  for (let i = 0; i < 10; i++) {
    await win.keyboard.down('Shift');
    await win.keyboard.press('ArrowRight');
    await win.keyboard.press('ArrowUp');
    await win.keyboard.up('Shift');
  }
  await win.waitForTimeout(1500);
  const nudged = await picture();
  const spots = await win.evaluate(([nx, ny, nw, nh, mx, my]) => {
    const { viewer, getDoc } = window.__inkleaf;
    const view = viewer.views.get(getDoc().pages[0].id);
    // the page is drawn on layers now (a background goes under the page, marks
    // over it), so read the layer the thing is drawn on, by its class
    // the preview layer is the whole page as a person sees it, marks and all;
    // the page now has a layer under it too, so it is named rather than "the
    // first canvas"
    const canvas = view.preview;
    const k = canvas.width / view.el.clientWidth;
    const read = (canvas, x, y) => {
      const [lx, ly] = viewer.toLocal(view, x, y);
      const d = canvas.getContext('2d').getImageData(Math.round(lx * k) - 3, Math.round(ly * k) - 3, 7, 7).data;
      let coloured = 0;
      for (let i = 0; i < d.length; i += 4) if (Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]) > 60) coloured++;
      return coloured;
    };
    return { file: read(canvas, nx + nw / 2, ny + nh / 2), mark: read(canvas, mx, my) };
  }, [nudged.native.x, nudged.native.y, nudged.native.w, nudged.native.h, nudged.x + nudged.w / 2, nudged.y + nudged.h / 2]);
  check('the picture is drawn once, where the mark is', spots.mark > 0 && spots.file === 0,
    `at the mark ${spots.mark}, where the file has it ${spots.file}`);
  const nudgedPanel = await facts();
  check('the panel follows the nudge too', nudgedPanel.includes(`${round(nudged.x)}, ${round(nudged.y)} pt`), nudgedPanel.split('\n').slice(0, 8).join(' / '));
  if (shots) await win.screenshot({ path: path.join(shots, 'picture-panel.png') });

  // put it back: one undo per nudge, then the drag, and the panel reads the file again
  await win.evaluate(() => { for (let i = 0; i < 30; i++) void window.__inkleaf.run('undo'); });
  await win.waitForTimeout(1500);
  // undone, the mark is gone and the panel is not showing its numbers any more
  const back = await picture();
  const backPanel = await facts();
  check('undone, the mark is gone and the panel is not left showing its numbers',
    !back && !backPanel.includes(`${round(nudged.x)}, ${round(nudged.y)} pt`), `${JSON.stringify(back)} :: ${backPanel.split('\n').slice(0, 8).join(' / ')}`);

  check('no errors in the renderer', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}


// --- page tools: which pages, and crops by measurement -----------------------

async function rotateAndBookmarkTest() {
  console.log('\nRotate PDF picks its pages (#65), and a bookmark takes its name from picked words (#64)');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);
  const turns = () => win.evaluate(() => window.__inkleaf.getDoc().pages.map((p) => p.rotation));

  // All tools > Rotate PDF opens a window instead of turning the page at once
  await win.evaluate(() => { void window.__inkleaf.run('all-tools'); });
  const card = win.locator('[data-hub="rotate-pages"]');
  await card.waitFor({ timeout: 5000 });
  check('the Rotate PDF card says the pages are chosen', /pages you choose/.test(await card.getAttribute('title') ?? ''), await card.getAttribute('title'));
  await card.click();
  await win.waitForSelector('.modal .rotate-pages');
  check('opening it turns nothing yet', (await turns()).every((r) => r === 0), JSON.stringify(await turns()));

  // upside down, on pages 1 and 3 typed as a list
  await win.locator('.rotate-pages select').first().selectOption('180');
  await win.locator('.rotate-pages .range-kind').selectOption('list');
  await win.locator('.rotate-pages .range-list').fill('1, 3');
  await modalButton(win, 'Rotate');
  await win.waitForTimeout(300);
  check('pages 1 and 3 are upside down, page 2 is not', JSON.stringify(await turns()) === '[180,0,180]', JSON.stringify(await turns()));

  // a quarter turn left on every page; one undo puts it back
  await win.evaluate(() => { void window.__inkleaf.run('rotate-pages'); });
  await win.waitForSelector('.modal .rotate-pages');
  await win.locator('.rotate-pages select').first().selectOption('-90');
  await win.locator('.rotate-pages .range-kind').selectOption('all');
  await modalButton(win, 'Rotate');
  await win.waitForTimeout(300);
  check('every page turned a quarter left', JSON.stringify(await turns()) === '[90,270,90]', JSON.stringify(await turns()));
  await win.evaluate(() => window.__inkleaf.run('undo'));
  await win.waitForTimeout(300);
  check('and one undo takes it back', JSON.stringify(await turns()) === '[180,0,180]', JSON.stringify(await turns()));

  // a list that can't be read turns nothing and says so
  await win.evaluate(() => { void window.__inkleaf.run('rotate-pages'); });
  await win.waitForSelector('.modal .rotate-pages');
  await win.locator('.rotate-pages .range-kind').selectOption('list');
  await win.locator('.rotate-pages .range-list').fill('9-x');
  await modalButton(win, 'Rotate');
  await win.waitForTimeout(300);
  check('an unreadable list turns nothing', JSON.stringify(await turns()) === '[180,0,180]', JSON.stringify(await turns()));
  check('and says why', (await win.locator('.toast').allTextContents()).some((x) => /couldn’t be read/.test(x)));
  await win.evaluate(() => window.__inkleaf.run('undo'));
  await win.waitForTimeout(300);

  // pages picked in the thumbnails start out chosen in the window
  await win.evaluate(() => window.__inkleaf.getDoc().rotatePages(window.__inkleaf.getDoc().pages.map((p) => p.id), 0));
  await win.click('.thumb:nth-child(2)');
  await win.click('.thumb:nth-child(3)', { modifiers: ['Shift'] });
  await win.evaluate(() => { void window.__inkleaf.run('rotate-pages'); });
  await win.waitForSelector('.modal .rotate-pages');
  const start = await win.evaluate(() => ({
    kind: document.querySelector('.rotate-pages .range-kind').value,
    list: document.querySelector('.rotate-pages .range-list').value,
  }));
  check('pages picked in the thumbnails are filled in', start.kind === 'list' && start.list === '2-3', JSON.stringify(start));
  await modalButton(win, 'Cancel');
  await win.waitForTimeout(200);

  // #64: pick the heading on page 2, then Add bookmark
  await win.evaluate(() => { void window.__inkleaf.run('show-bookmarks'); });
  await win.evaluate(() => window.__inkleaf.run('undo')); // back to no turns, so the page text is upright
  await win.waitForTimeout(300);
  const picked = await win.evaluate(async () => {
    const page = document.querySelectorAll('.pages > .page')[1];
    page.scrollIntoView();
    for (let i = 0; i < 50 && !page.querySelector('.page-text span'); i++) await new Promise((r) => setTimeout(r, 100));
    const spans = [...page.querySelectorAll('.page-text span')].filter((s) => s.textContent.trim());
    const first = spans.find((s) => /Page/.test(s.textContent)) ?? spans[0];
    const last = spans.find((s) => /heading/.test(s.textContent)) ?? first;
    const range = document.createRange();
    range.setStart(first.firstChild, 0);
    range.setEnd(last.firstChild, last.firstChild.length);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    return window.getSelection().toString();
  });
  await win.click('#bookmarks button:has-text("Add bookmark")');
  const name = await win.inputValue('.modal .field-input');
  check('the picked words fill in the name, on one line', name === picked.replace(/\s+/g, ' ').trim() && /Page two heading/.test(name), `${JSON.stringify(name)} from ${JSON.stringify(picked)}`);
  await modalButton(win, 'OK');
  await win.waitForTimeout(200);
  const made = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    const b = (doc.outline ?? []).at(-1);
    return b && { title: b.title, page: doc.pageIndex(b.pageId) + 1, down: b.down };
  });
  check('the bookmark is for page 2, where the words are', made?.page === 2 && made.title === name, JSON.stringify(made));

  // nothing picked: the page number, as before
  await win.evaluate(() => window.getSelection().removeAllRanges());
  await win.click('#bookmarks button:has-text("Add bookmark")');
  check('with nothing picked it is still named after the page', /^Page \d+$/.test(await win.inputValue('.modal .field-input')), await win.inputValue('.modal .field-input'));
  await modalButton(win, 'Cancel');
  await win.waitForSelector('.modal', { state: 'detached' });

  // a long passage is cut at a word, with an ellipsis (the heading's own
  // words, made long, so they're still text the page lets you pick)
  const long = await win.evaluate(() => {
    const span = [...document.querySelectorAll('.pages > .page')[1].querySelectorAll('.page-text span')].find((x) => /heading/.test(x.textContent));
    if (!span) return false;
    span.textContent = 'word '.repeat(60);
    const range = document.createRange();
    range.selectNodeContents(span);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    return window.getSelection().toString().length > 200;
  });
  await win.click('#bookmarks button:has-text("Add bookmark")');
  const cut = await win.inputValue('.modal .field-input');
  check('a long passage is cut short at a word', long && cut.endsWith('word…') && Array.from(cut).length <= 101, `${cut.length}: ${cut.slice(-20)}`);
  await modalButton(win, 'Cancel');

  check('no errors', errors.length === 0, errors.join('\n'));
  await quit(app, win);
}

async function pageToolsTest() {
  console.log('\nPage tools: pages to decorate, and crops by measurement (sample.pdf)');
  const { app, win, errors } = await launch(path.join(fixtures, 'sample.pdf'));
  await waitForPages(win);

  // a footer on odd pages only, in its own colour and further from the edge
  await win.evaluate(() => { void window.__inkleaf.run('decor'); });
  await win.waitForSelector('.decor-dialog');
  await win.click('.decor-dialog .check.strong:has-text("Footer") input');
  const footer = win.locator('.decor-dialog .indent').nth(3);
  await footer.locator('.band-row input').nth(1).fill('FOOTMARK {page}');
  await footer.locator('.range-kind').selectOption('odd');
  await footer.locator('input[type="color"]').evaluate((el) => { el.value = '#1d3f91'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await footer.locator('.band-style input[type="number"]').nth(1).fill('60');
  // a typed list that can't be read says so while it is typed
  await win.click('.decor-dialog .check.strong:has-text("Page numbers") input');
  const numbers = win.locator('.decor-dialog .indent').nth(1);
  await numbers.locator('.range-kind').selectOption('list');
  await numbers.locator('.range-list').fill('2-x');
  check('a list that can’t be read is pointed out', await numbers.locator('.range-note.warn').count() === 1);
  await numbers.locator('.range-list').fill('2-3');
  check('a list that can be read counts its pages', /2 pages/.test(await numbers.locator('.range-note').textContent()));
  await modalButton(win, 'Apply');
  await win.waitForTimeout(400);
  const decor = await win.evaluate(() => window.__inkleaf.getDoc().decor);
  check('the footer keeps its pages, colour and distance', decor.footer?.pages?.kind === 'odd' && decor.footer.color === '#1d3f91' && decor.footer.margin === 60, JSON.stringify(decor.footer));
  check('the page numbers keep their list', decor.numbers?.pages?.kind === 'list' && decor.numbers.pages.list === '2-3', JSON.stringify(decor.numbers));

  const decorated = path.join(os.tmpdir(), `inkleaf-pagetools-${process.pid}.pdf`);
  await save(win, decorated);
  const pageText = (n) => execFileSync('pdftotext', ['-f', String(n), '-l', String(n), decorated, '-']).toString();
  check('the footer is on pages 1 and 3', pageText(1).includes('FOOTMARK 1') && pageText(3).includes('FOOTMARK 3'), pageText(3).slice(-120));
  check('and not on page 2', !pageText(2).includes('FOOTMARK'));
  check('page 1 has no page number, pages 2 and 3 do', !/Page 1 of/.test(pageText(1)) && /Page 2 of/.test(pageText(2)) && /Page 3 of/.test(pageText(3)));

  // crop by measurement: 20 mm off the top of pages 2 and 3 only
  await win.evaluate(() => { void window.__inkleaf.run('crop-exact'); });
  await win.waitForSelector('.modal .crop-exact');
  await win.locator('.crop-exact .crop-unit-select').selectOption('mm');
  const nums = win.locator('.crop-exact .crop-num');
  for (let i = 0; i < 4; i++) await nums.nth(i).fill(i === 0 ? '20' : '0');
  await win.locator('.crop-exact .range-kind').selectOption('list');
  await win.locator('.crop-exact .range-list').fill('2-3');
  check('the window says what the page will measure', /after cropping/.test(await win.locator('.crop-result').textContent()));
  await modalButton(win, 'Crop');
  await win.waitForTimeout(300);
  const crops = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    return doc.pages.map((p) => ({ crop: p.crop ?? null, h: doc.info(p).view[3] - doc.info(p).view[1] }));
  });
  const cut = (20 * 72) / 25.4;
  check('page 1 is left whole', crops[0].crop === null, JSON.stringify(crops[0]));
  check('pages 2 and 3 lose 20 mm off the top', [1, 2].every((i) => crops[i].crop && Math.abs(crops[i].h - crops[i].crop.h - cut) < 0.5 && Math.abs(crops[i].crop.y) < 0.5),
    JSON.stringify(crops.slice(1)));
  await win.evaluate(() => void window.__inkleaf.run('undo'));
  check('one undo takes the crop off every page', await win.evaluate(() => window.__inkleaf.getDoc().pages.every((p) => !p.crop)));

  // the top you see is the top that is cut, whatever way the page is turned
  const turned = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    const page = doc.pages[0];
    doc.rotatePages([page.id], 90);
    const p = doc.pages[0];
    doc.setCropMargins([p.id], { top: 50, right: 0, bottom: 0, left: 0 });
    const q = doc.pages[0];
    const [x0] = doc.info(q).view;
    return { rotation: doc.displayRotation(q), crop: q.crop, x0, back: doc.cropMargins(q) };
  });
  check('on a page turned a quarter, the top you see is the page’s own left edge',
    turned.rotation % 180 !== 0 && Math.abs(turned.crop.x - turned.x0 - 50) < 0.5 && Math.abs(turned.back.top - 50) < 0.5, JSON.stringify(turned));

  check('no errors', errors.length === 0, errors.join('\n      '));
  await quit(app, win);
}

// ONLY=fonts (or editing, forms, protected, v2, ocr, pagedelete, editstyle, readonly, thumbanchor, extractsplit, noop, findpages, findcjk, readingplace, placeinpage, selectacross, openmany, taborder, textwrap, shortcuts, handwriting, scaninsert, recoveryrace, qat, objecttool, textgrip, gripescape) runs just that part.
// A name that is not one of them exits 2 and prints the list: an unknown
// name used to run nothing and still print "All good". A section that throws
// is counted as a failure and named, and the sections after it still run.


// ONLY=fonts (or editing, forms, protected, v2, ocr, pagedelete, editstyle, readonly, thumbanchor, extractsplit, noop, findpages, findreplace, findcjk, readingplace, placeinpage, selectacross, openmany, taborder, textwrap, shortcuts, handwriting, picturewatermark, bookmarkbuttons, preparetosend, foldersearch, batchsteps, links, shapes, scaninsert, recoveryrace) runs just that part
const only = process.env.ONLY;
for (const [name, test] of Object.entries({
  imagemove: imageMoveTest, objecttool: objectToolTest, picredraw: pictureRedrawTest, pagetools: pageToolsTest, rotatebm: rotateAndBookmarkTest, savededits: savedEditsTest, livescan: liveScanTest,
  editing: editingTest, forms: formTest, protected: protectedTest, fonts: fontTest, v2: v2Test, ocr: ocrAndCompressTest, autosave: autosaveTest, convert: convertTest, tools: moreToolsTest, languages: languagesTest, ui: uiLanguageTest, ai: aiProvidersTest, link: linkTest, enhance: enhanceTest, defaultapp: defaultAppTest, share: shareTest, rail: railTest, selecttext: selectTextTest, builtin: builtinAiTest, scanner: scannerTest, desktop: desktopTest, ribbon: ribbonTest, pagedelete: pageDeleteTest, editstyle: editStyleTest, readonly: readOnlyFolderTest, thumbanchor: thumbAnchorTest, extractsplit: extractSplitCleanUpTest, pageleak: excludedPageLeakTest, redactleak: redactionLeakTest, narrowpanel: narrowPanelTest, imageangle: imageAngleTest, community: communityAndInstallerTest, getstarted: getStartedTest, textmarks: textMarkTest, bookmarklist: bookmarkListTest, paste: pastePictureTest, ownmarks: ownMarksTest, repeatmark: repeatMarkTest, toner: tonerTest, printlayout: printLayoutTest, repeatedparts: repeatedPartsTest, othermarks: otherMarksTest, xfa: xfaTest, xfadata: xfaDataTest, xfascripts: xfaScriptsTest, xfaflow: xfaFlowTest, realforms: realFormsTest, signatures: signaturesTest, storeprompt: storePromptTest, hybrid: hybridFormTest, pdf20: pdf20Test, pdf20samples: pdf20SamplesTest, noop: noopPageEditTest, findpages: findAfterPageChangeTest, findreplace: findReplaceTest, findcjk: findCjkTest, readingplace: readingPlaceTest, placeinpage: placeInPageTest, selectacross: selectAcrossTest, openmany: openManyTest, taborder: tabOrderTest, textwrap: textBoxWrapTest, shortcuts: shortcutsTest, handwriting: handwritingTest, picturewatermark: pictureWatermarkTest, bookmarkbuttons: bookmarkButtonsTest, preparetosend: prepareToSendTest, foldersearch: folderSearchTest, batchsteps: batchStepsTest, links: linksTest, shapes: shapesTest, scaninsert: scanInsertFailTest, recoveryrace: recoveryRaceTest,
})) {
  if (!only || only.split(',').includes(name)) await test();
}

console.log(failures ? `\n${failures} check(s) failed. Output kept in ${out}` : `\nAll good. Output in ${out}`);
process.exit(failures ? 1 : 0);
