// SPDX-License-Identifier: GPL-3.0-or-later
// Bookmarks built from a document's own headings: drives the real app, checks
// the sheet that has to be seen first, and checks what reaches the file.
//
//   xvfb-run -a node tests/bookmark-headings.mjs [file.pdf] [shot.png]
//
// With a file and a shot path it opens that document, opens the sheet and saves
// a picture of it. Without arguments it runs the checks against the fixtures.

import { _electron as electron } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = path.join(root, 'tests', 'fixtures');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'inkleaf-bm-'));
let failures = 0;
const check = (label, ok, extra = '') => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${!ok && extra ? `\n      ${extra}` : ''}`);
  if (!ok) failures++;
};

async function launch(file, options = {}) {
  const profile = fs.mkdtempSync(path.join(out, 'profile-'));
  // INKLEAF_LANG=ar starts the whole app in Arabic, as the maintainer reads it
  if (process.env.INKLEAF_LANG) fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ language: process.env.INKLEAF_LANG }));
  const app = await electron.launch({
    args: ['--no-sandbox', root, ...(file ? [file] : [])],
    cwd: root,
    env: { ...process.env, INKLEAF_USER_DATA: profile },
  });
  const win = await app.firstWindow();
  const errors = [];
  win.on('pageerror', (e) => errors.push(e.message));
  win.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await win.setViewportSize({ width: 1280, height: 860 });
  await win.waitForFunction(() => !!window.__inkleaf?.autosave);
  if (options.autosave !== true) await win.evaluate(() => window.__inkleaf.autosave.setEnabled(false));
  return { app, win, errors };
}

/** Waits for the document to be open and drawn. */
async function waitForPages(win) {
  await win.waitForFunction(() => {
    const doc = window.__inkleaf?.getDoc();
    const viewer = window.__inkleaf?.viewer;
    const first = doc && viewer.views.get(doc.pages[0].id);
    return !!first?.renderedKey && first.renderedKey.startsWith(viewer.scale.toFixed(4));
  }, null, { timeout: 60000 });
  await win.waitForTimeout(400);
}

/** Opens the bookmarks panel and presses the button that reads the document. */
async function openSheet(win) {
  await waitForPages(win);
  await win.evaluate(() => window.__inkleaf.run('show-bookmarks'));
  await win.waitForSelector('#bookmarks .side-actions-row');
  const button = await win.waitForSelector('#bookmarks button[data-build="headings"]');
  await button.click();
  // a document with nothing to find says so in a toast instead of opening a sheet
  const sheet = await Promise.race([
    win.waitForSelector('.bm-build', { timeout: 120000 }).then(() => true).catch(() => false),
    win.waitForSelector('#toasts .toast', { timeout: 120000 }).then(() => false).catch(() => false),
  ]);
  if (sheet) await win.waitForSelector('.modal-backdrop.show');
  return sheet;
}

const rows = (win) => win.$$eval('.bm-build-row', (list) => list.map((row) => ({
  title: row.querySelector('.bm-build-title').value,
  depth: getComputedStyle(row).getPropertyValue('--depth').trim(),
  checked: row.querySelector('.bm-build-box').checked,
  unsure: !!row.querySelector('.bm-build-unsure'),
})));

const argFile = process.argv[2];
const argShot = process.argv[3];

if (argFile) {
  // picture of the sheet on a document of your choosing
  const { app, win, errors } = await launch(path.resolve(argFile));
  const sheet = await openSheet(win);
  const found = sheet ? await rows(win) : [];
  const lead = sheet ? await win.textContent('.bm-build-lead') : await win.textContent('#toasts .toast');
  await win.waitForTimeout(500);
  const shot = path.resolve(argShot ?? path.join(out, 'sheet.png'));
  await win.screenshot({ path: shot });
  console.log(`${found.length} rows, ${found.filter((r) => r.checked).length} ticked — ${lead}`);
  if (sheet && process.env.INKLEAF_TREE) {
    // and the tree it becomes, in the panel
    await win.click('.modal-actions .btn-primary');
    await win.waitForSelector('.bm-build', { state: 'detached' });
    await win.waitForTimeout(600);
    const tree = shot.replace(/\.png$/, '-tree.png');
    await win.screenshot({ path: tree });
    console.log('tree picture:', tree);
  }
  if (errors.length) console.log('page errors:', errors.slice(0, 3).join(' | '));
  await app.close();
  process.exit(0);
}

// --- the checks ------------------------------------------------------------------

const headings = path.join(fixtures, 'headings.pdf');
const flat = path.join(fixtures, 'flat-text.pdf');
for (const file of [headings, flat]) {
  if (!fs.existsSync(file)) {
    console.log(`  ! ${path.basename(file)} missing: run tests/make_fixtures.py`);
    process.exit(1);
  }
}

{
  const { app, win, errors } = await launch(headings);
  await openSheet(win);
  const found = await rows(win);
  check('the sheet lists the headings it found', found.length >= 6, `${found.length} rows`);
  const titles = found.map((r) => r.title);
  check('a numbered heading is read whole', titles.includes('1 Introduction'), titles.join(' / '));
  check('a heading set in the body face is found by its weight', titles.includes('2.1 Earlier work'), titles.join(' / '));
  check('the title of the document is one heading, not two', titles.filter((x) => x.startsWith('Annual Report')).length === 1);
  const deep = found.filter((r) => Number(r.depth) > 0);
  check('subheadings are nested a level in', deep.length >= 2, `${deep.length} indented`);
  check('the last page number is not offered as a heading', !titles.some((x) => /^\d+$/.test(x)), titles.join(' / '));

  // throw one away and write the rest
  await win.click('.bm-build-row:nth-child(2) .bm-build-box');
  await win.click('.modal-actions .btn-primary');
  await win.waitForSelector('.bm-build', { state: 'detached' });
  const outline = await win.evaluate(() => {
    const doc = window.__inkleaf.getDoc();
    const walk = (list) => list.reduce((n, it) => n + 1 + walk(it.children), 0);
    return { count: walk(doc.outline ?? []), first: doc.outline?.[0]?.title ?? '', pages: doc.outline?.length ?? 0 };
  });
  check('the bookmarks are written to the document', outline.count === found.length - 1, JSON.stringify(outline));
  check('they are in the panel as a tree', outline.pages >= 1);

  // one undo puts it back
  await win.evaluate(() => window.__inkleaf.getDoc().undo());
  const after = await win.evaluate(() => window.__inkleaf.getDoc().outline);
  check('one undo removes them again', after === null, JSON.stringify(after));
  check('no page errors', errors.length === 0, errors.slice(0, 2).join(' | '));
  await app.close();
}

{
  const { app, win } = await launch(flat);
  await waitForPages(win);
  await win.evaluate(() => window.__inkleaf.run('show-bookmarks'));
  await win.waitForSelector('#bookmarks .side-actions-row');
  await win.click('#bookmarks button[data-build="headings"]');
  const toast = await win.waitForSelector('#toasts .toast', { timeout: 60000 });
  const said = await toast.textContent();
  check('a document with no headings says so instead of guessing', /No headings found/.test(said ?? ''), said ?? '');
  check('and no sheet is opened', (await win.$('.bm-build')) === null);
  const untouched = await win.evaluate(() => window.__inkleaf.getDoc().outline);
  check('and nothing is written', untouched === null);
  await app.close();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
