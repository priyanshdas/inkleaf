// SPDX-License-Identifier: GPL-3.0-or-later
// The link file format, checked on its own: no window, no DOM, no Rust.
//
//   node tests/link-format.mjs
//
// What it proves, in order:
//   1. A file with no links comes out unchanged, and no name tree appears.
//   2. Another app's links are left exactly as they are, adopted or not.
//   3. Our four destinations write the dictionaries a reader expects.
//   4. A link to a page that is not in the output is left out of that output,
//      and no page is dragged along outside the page tree.
//   5. A named destination is used only when the document already has it;
//      otherwise the link lands on the page, and the name tree is untouched.
//   6. Saving twice leaves one link, not two.
//
// It builds the two modules with esbuild first, the same way the app is built,
// so what it tests is the code that ships.

import { build } from 'esbuild';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFString, PDFHexString } from 'pdf-lib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'node_modules', '.linkbuild');

let failures = 0;
const check = (label, ok, extra = '') => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${label}${!ok && extra ? `\n        ${extra}` : ''}`);
  if (!ok) failures++;
};

// --- build the modules the way the app builds them ----------------------------

fs.rmSync(out, { recursive: true, force: true });
await build({
  entryPoints: [path.join(root, 'src/renderer/link-file.ts'), path.join(root, 'src/renderer/link-targets.ts')],
  outdir: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['pdf-lib'],
  logLevel: 'error',
});
const { writeLinks, namedDestinations, hasOwnLinks } = await import(pathToFileURL(path.join(out, 'link-file.js')).href);
const targets = await import(pathToFileURL(path.join(out, 'link-targets.js')).href);

// --- helpers -----------------------------------------------------------------

const BORDER = { color: '#1a73e8', width: 0, style: 'solid', highlight: 'none' };
const box = (x, y, w = 120, h = 18) => ({ x, y, w, h });

/** Every indirect object typed /Page, whether or not the page tree holds it. */
function pageObjects(doc) {
  let n = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && obj.get(PDFName.of('Type'))?.toString() === '/Page') n++;
  }
  return n;
}

function annotsOf(doc, index) {
  const list = doc.getPage(index).node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  if (!list) return [];
  return Array.from({ length: list.size() }, (_, i) => list.lookupMaybe(i, PDFDict)).filter(Boolean);
}

const dictText = (dict) => dict.toString();
const name = (dict, key) => dict.get(PDFName.of(key))?.toString();
const number = (dict, key) => dict.lookupMaybe(PDFName.of(key), PDFNumber)?.asNumber();
const string = (dict, key) => {
  const value = dict.lookup(PDFName.of(key));
  return value instanceof PDFString || value instanceof PDFHexString ? value.decodeText() : null;
};
const action = (dict) => dict.lookupMaybe(PDFName.of('A'), PDFDict);

/** Three plain pages, with a note on the first one, like a file from elsewhere. */
async function plainDoc(annot) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 3; i++) doc.addPage([595, 842]);
  if (annot) {
    const ctx = doc.context;
    doc.getPage(0).node.addAnnot(ctx.register(ctx.obj(annot)));
  }
  return doc;
}

/** A document with a /Names /Dests tree holding one name, pointing at page 3. */
async function docWithName() {
  const doc = await plainDoc();
  const ctx = doc.context;
  const tree = ctx.obj({
    Names: [PDFString.of('Chapter1'), ctx.obj([doc.getPage(2).ref, PDFName.of('Fit')])],
  });
  doc.catalog.set(PDFName.of('Names'), ctx.obj({ Dests: ctx.register(tree) }));
  return doc;
}


const noSpots = () => null;

console.log('link format');

// --- 1. a file with no links is left alone -----------------------------------

{
  const doc = await plainDoc({ Type: 'Annot', Subtype: 'Text', Rect: [10, 10, 30, 30], Contents: PDFString.of('hi') });
  const before = annotsOf(doc, 0).map(dictText).join('|');
  const pages = [0, 1, 2].map((i) => ({ page: doc.getPage(i), links: [], present: [], adopted: false, gone: [] }));
  const result = writeLinks(doc, pages, noSpots, namedDestinations(doc));
  const bytes = await doc.save();
  const back = await PDFDocument.load(bytes);

  check('nothing written, nothing dropped', result.written === 0 && result.dropped.length === 0);
  check('the file still has its three pages', back.getPageCount() === 3);
  check('no page outside the page tree', pageObjects(back) === 3, `${pageObjects(back)} /Page objects`);
  check('no name tree was created', !back.catalog.get(PDFName.of('Names')));
  check('the note it came with is untouched', annotsOf(back, 0).map(dictText).join('|') === before);
  check('it does not look like a file of ours', hasOwnLinks(back) === false);
}

// --- 2. another app's links are left exactly as they are ---------------------

for (const adopted of [false, true]) {
  const doc = await plainDoc();
  const ctx = doc.context;
  const uri = ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [72, 700, 200, 720], Border: [0, 0, 1], A: ctx.obj({ S: 'URI', URI: PDFString.of('https://example.com/theirs') }) });
  const inner = ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [72, 660, 200, 680], Dest: [doc.getPage(2).ref, PDFName.of('Fit')] });
  doc.getPage(0).node.addAnnot(ctx.register(uri));
  doc.getPage(0).node.addAnnot(ctx.register(inner));
  const before = annotsOf(doc, 0).map(dictText);

  writeLinks(doc, [0, 1, 2].map((i) => ({ page: doc.getPage(i), links: [], present: [], adopted, gone: [] })), noSpots, namedDestinations(doc));
  const back = await PDFDocument.load(await doc.save());
  const after = annotsOf(back, 0).map(dictText);

  check(`a file's own links survive (adopted: ${adopted})`, after.length === 2 && after.every((t, i) => t === before[i]));
  check(`no page dragged along (adopted: ${adopted})`, pageObjects(back) === 3);
}

// --- 3. our four destinations -------------------------------------------------

{
  const doc = await docWithName();
  const ctx = doc.context;
  const link = (id, target, border, y) => ({ id, type: 'link', ...box(72, y), target, border, fileRef: undefined });
  const links = [
    link('link_web', { kind: 'url', url: 'https://example.com/a?b=c' }, { ...BORDER, width: 1 }, 700),
    link('link_page', { kind: 'page', pageId: 'p3', down: 0.25 }, BORDER, 660),
    link('link_named', { kind: 'named', name: 'Chapter1' }, BORDER, 620),
    link('link_mail', { kind: 'email', address: 'hi@example.com', subject: 'Hello there' }, BORDER, 580),
    link('link_bare', { kind: 'url', url: 'https://example.com/plain' }, BORDER, 540),
  ];
  const spots = (target) => (target.kind === 'page' ? { ref: doc.getPage(2).ref, left: null, top: 842 * (1 - target.down) } : null);
  const pages = [0, 1, 2].map((i) => ({ page: doc.getPage(i), links: i === 0 ? links : [], present: i === 0 ? links.map((l) => l.id) : [], adopted: false, gone: [] }));
  const result = writeLinks(doc, pages, spots, namedDestinations(doc));
  const back = await PDFDocument.load(await doc.save());
  const written = annotsOf(back, 0);

  check('all five links written', result.written === 5 && written.length === 5, `${result.written} / ${written.length}`);

  const web = written.find((d) => string(d, 'Contents') === 'https://example.com/a?b=c');
  check('a web address is a URI action', name(action(web), 'S') === '/URI' && string(action(web), 'URI') === 'https://example.com/a?b=c');
  check('the link prints', number(web, 'F') === 4);
  check('its border is drawn by the appearance stream only', web.get(PDFName.of('Border'))?.toString() === '[ 0 0 0 ]' && web.get(PDFName.of('AP')));
  check('it says it is ours', web.get(PDFName.of('InkLeafLink'))?.toString() === 'true' && string(web, 'NM') === 'InkLeaf link_web');

  const page = written.find((d) => string(d, 'NM') === 'InkLeaf link_page');
  const dest = action(page)?.lookupMaybe(PDFName.of('D'), PDFArray);
  check('a page destination is a GoTo action', name(action(page), 'S') === '/GoTo');
  check('it points at the page it was made on', dest?.get(0)?.toString() === back.getPage(2).ref.toString(), dest?.toString());
  check('and lands where it was asked to', dest?.get(1)?.toString() === '/XYZ' && dest.get(3)?.toString() === String(842 * 0.75));

  const named = written.find((d) => string(d, 'NM') === 'InkLeaf link_named');
  const namedDest = action(named)?.lookup(PDFName.of('D'));
  check('a name the document has is used as a name', namedDest instanceof PDFString && namedDest.decodeText() === 'Chapter1');
  check('the name tree was not written to', namedDestinations(back).has('Chapter1'));

  const mail = written.find((d) => string(d, 'NM') === 'InkLeaf link_mail');
  check('an email is a mailto: URI, subject and all', string(action(mail), 'URI') === 'mailto:hi@example.com?subject=Hello%20there');

  const bare = written.find((d) => string(d, 'NM') === 'InkLeaf link_bare');
  check('no border means no appearance stream', !bare.get(PDFName.of('AP')) && bare.get(PDFName.of('Border'))?.toString() === '[ 0 0 0 ]');
}

// --- 4. a page that is not in the output -------------------------------------

{
  // the source has three pages; the output is pages one and two, as Extract
  // and Split build it. The link on page one points at page three, which the
  // output does not have.
  const source = await docWithName();
  const away = { id: 'link_away', type: 'link', ...box(72, 700), target: { kind: 'page', pageId: 'p3', down: 0.5 }, border: BORDER };
  const here = { id: 'link_here', type: 'link', ...box(72, 660), target: { kind: 'url', url: 'https://example.com' }, border: BORDER };

  const outDoc = await PDFDocument.create();
  const copied = await outDoc.copyPages(source, [0, 1]);
  for (const page of copied) outDoc.addPage(page);

  // the exporter's spots callback only knows the output's own pages, so a
  // target outside it has no spot at all
  const spots = () => null;
  const result = writeLinks(outDoc, [
    { page: outDoc.getPage(0), links: [away, here], present: ['link_away', 'link_here'], adopted: false, gone: [] },
    { page: outDoc.getPage(1), links: [], present: [], adopted: false, gone: [] },
  ], spots, namedDestinations(outDoc));
  const back = await PDFDocument.load(await outDoc.save());

  check('the link to the page left out is dropped', result.dropped.length === 1 && result.dropped[0].id === 'link_away');
  check('the link that stays is written', result.written === 1);
  check('no page outside the tree, no third page', back.getPageCount() === 2 && pageObjects(back) === 2, `${back.getPageCount()} pages, ${pageObjects(back)} /Page`);
  check('the dropped link is not in the file', annotsOf(back, 0).length === 1);
}

// --- 5. a name the document does not have ------------------------------------

{
  // the name tree cannot be read, so the name is not one the document has
  const doc = await plainDoc();
  const ctx = doc.context;
  doc.catalog.set(PDFName.of('Names'), ctx.obj({ Dests: ctx.obj({ Names: 'not a name tree' }) }));
  const namesBefore = doc.catalog.get(PDFName.of('Names'))?.toString();
  const link = { id: 'link_n', type: 'link', ...box(72, 700), target: { kind: 'named', name: 'Chapter9', pageId: 'p2', down: 0.5 }, border: BORDER };
  const spots = (target) => (target.kind === 'named' && target.pageId === 'p2' ? { ref: doc.getPage(1).ref, left: null, top: 400 } : null);
  const result = writeLinks(doc, [0, 1, 2].map((i) => ({ page: doc.getPage(i), links: i === 0 ? [link] : [], present: i === 0 ? [link.id] : [], adopted: false, gone: [] })), spots, namedDestinations(doc));
  const back = await PDFDocument.load(await doc.save());
  const written = annotsOf(back, 0)[0];
  const dest = action(written)?.lookupMaybe(PDFName.of('D'), PDFArray);

  check('the name is not one the document has', !namedDestinations(back).has('Chapter9'));
  check('so the link lands on the page instead', result.written === 1 && dest?.get(0)?.toString() === back.getPage(1).ref.toString());
  check('and the unreadable name tree is untouched', back.catalog.get(PDFName.of('Names'))?.toString() === namesBefore);
}

{
  // a document with no names at all: nothing is created for a named link
  const doc = await plainDoc();
  const link = { id: 'link_n2', type: 'link', ...box(72, 700), target: { kind: 'named', name: 'Nowhere', pageId: 'p1', down: 0 }, border: BORDER };
  const spots = () => ({ ref: doc.getPage(0).ref, left: null, top: 800 });
  writeLinks(doc, [0, 1, 2].map((i) => ({ page: doc.getPage(i), links: i === 0 ? [link] : [], present: i === 0 ? [link.id] : [], adopted: false, gone: [] })), spots, namedDestinations(doc));
  const back = await PDFDocument.load(await doc.save());
  check('no name tree is created for a link with a name', !back.catalog.get(PDFName.of('Names')));
  check('the link still lands somewhere', annotsOf(back, 0).length === 1);
}

// --- 6. saving twice leaves one link, and an untouched one is not rewritten --

{
  const doc = await plainDoc();
  const link = { id: 'link_twice', type: 'link', ...box(72, 700), target: { kind: 'url', url: 'https://example.com/once' }, border: { ...BORDER, width: 1 } };
  const spots = () => null;
  writeLinks(doc, [0, 1, 2].map((i) => ({ page: doc.getPage(i), links: i === 0 ? [link] : [], present: i === 0 ? [link.id] : [], adopted: false, gone: [] })), spots, namedDestinations(doc));
  const once = await PDFDocument.load(await doc.save());
  check('one link after the first save', annotsOf(once, 0).length === 1);
  const firstText = annotsOf(once, 0).map(dictText)[0];

  // open it again: the file's link is read back in, unchanged, so the save
  // leaves the annotation exactly as it is (and does not write a second one)
  writeLinks(once, [0, 1, 2].map((i) => ({ page: once.getPage(i), links: i === 0 ? [{ ...link, fileRef: 'read-back' }] : [], present: i === 0 ? [link.id] : [], adopted: i === 0, gone: [] })), spots, namedDestinations(once));
  const twice = await PDFDocument.load(await once.save());
  const links = annotsOf(twice, 0);
  check('still one link after the second save', links.length === 1, `${links.length} links`);
  check('an untouched link is left byte for byte as it was', links.length === 1 && dictText(links[0]) === firstText);

  // a link that was changed takes the file's old one with it, and is written
  // again as ours (the exporter drops the fileRef when it decides to write one)
  const moved = { ...link, x: 300, y: 700 };
  writeLinks(twice, [0, 1, 2].map((i) => ({
    page: twice.getPage(i), links: i === 0 ? [moved] : [], present: i === 0 ? [link.id] : [], adopted: i === 0,
    gone: i === 0 ? [box(72, 700)] : [],
  })), spots, namedDestinations(twice));
  const thrice = await PDFDocument.load(await twice.save());
  const after = annotsOf(thrice, 0);
  check('a changed link replaces the file’s own', after.length === 1 && after[0].get(PDFName.of('Rect'))?.toString() === '[ 300 700 420 718 ]', after.map((d) => d.get(PDFName.of('Rect'))?.toString()).join(' '));

  // and a link that still carries its fileRef is never written a second time,
  // even if a caller hands it over by mistake
  const doc2 = await plainDoc();
  writeLinks(doc2, [0, 1, 2].map((i) => ({ page: doc2.getPage(i), links: i === 0 ? [{ ...link, fileRef: 'read-back' }] : [], present: [], adopted: false, gone: [] })), spots, namedDestinations(doc2));
  check('a link that is the file’s own is never doubled', annotsOf(doc2, 0).length === 0);
}

// --- 7. the words people type ------------------------------------------------

{
  const { normalizeUrl, parseMailto, mailtoUri, looksLikeEmail } = targets;
  check('a bare host becomes https', JSON.stringify(normalizeUrl('example.com/x')) === JSON.stringify({ ok: true, url: 'https://example.com/x' }));
  check('http is allowed', normalizeUrl('http://example.com').ok);
  check('javascript: is refused', normalizeUrl('javascript:alert(1)').ok === false);
  check('file: is refused', normalizeUrl('file:///C:/secret.pdf').ok === false);
  check('data: is refused', normalizeUrl('data:text/html,hi').ok === false);
  check('vbscript: is refused', normalizeUrl('vbscript:msgbox(1)').ok === false);
  check('an empty box is refused', normalizeUrl('   ').ok === false);
  check('a mailto round trip keeps subject and body', mailtoUri({ address: 'a@b.co', subject: 'Hi there', body: 'One & two' }) === 'mailto:a@b.co?subject=Hi%20there&body=One%20%26%20two');
  const mail = parseMailto('mailto:a@b.co?subject=Hi%20there&body=One%20%26%20two');
  check('and reads back the same', mail?.address === 'a@b.co' && mail.subject === 'Hi there' && mail.body === 'One & two');
  check('an address without a domain is not an email', !looksLikeEmail('nobody') && looksLikeEmail('a@b.co'));
}

fs.rmSync(out, { recursive: true, force: true });
console.log(failures ? `\n${failures} failed` : '\nAll good.');
process.exit(failures ? 1 : 0);
