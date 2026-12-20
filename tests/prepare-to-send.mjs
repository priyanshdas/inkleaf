// SPDX-License-Identifier: GPL-3.0-or-later
// What "Prepare to send" leaves in the copy, and what it takes out.
//
// The fixture (tests/fixtures-src/to-send.py) carries a marker inside every
// thing that should not travel, so this reads the copy back with qpdf and
// pypdf and proves each marker is gone, rather than trusting the report the
// command gives the person. It also proves the pages still look the same.
//
// Written by ASDW22A for their fork of InkLeaf, and brought back here. The
// smoke suite bundles and runs it (ONLY=preparetosend); to run it alone:
//
//   npx esbuild tests/prepare-to-send.mjs --bundle --platform=node --format=esm --external:./ui --external:./core --external:./exporter --outfile=node_modules/.test-build/prepare-to-send.mjs
//   node node_modules/.test-build/prepare-to-send.mjs

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepare } from '../src/renderer/prepare-to-send.ts';

// the bundle runs from node_modules/.test-build, so the repo root is found by
// walking up to the folder that holds package.json
const root = (() => {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'src'))) return dir;
    dir = path.dirname(dir);
  }
  return process.cwd();
})();
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'inkleaf-send-'));

let failures = 0;
const check = (label, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${!ok && extra ? `\n      ${extra}` : ''}`);
  if (!ok) failures++;
};

const py = (code, ...args) => execFileSync('python3', ['-c', code, ...args]).toString().trim();
const qdf = (file) => execFileSync('qpdf', ['--qdf', '--object-streams=disable', file, '-']).toString('latin1');
const count = (text, needle) => text.split(needle).length - 1;

const original = path.join(work, 'to-send.pdf');
execFileSync('python3', [path.join(root, 'tests', 'fixtures-src', 'to-send.py'), original]);
const source = new Uint8Array(fs.readFileSync(original));
const before = qdf(original);

// --- the copy, the way the command makes it -----------------------------------------

const prepared = await prepare(source);
const copy = path.join(work, 'to-send (copy).pdf');
fs.writeFileSync(copy, prepared.bytes);
const after = qdf(copy);

console.log('\nremoved');
for (const marker of [
  'JS-MARKER', 'JS-NAMED-MARKER', 'JS-ANNOT-MARKER',
  'ATTACH-MARKER', 'salary-workings',
  'HIDDEN-NOTE-MARKER',
  'XMP-AUTHOR-MARKER', 'XMP-TOOL-MARKER', 'XMP-PRODUCER-MARKER',
  'INFO-AUTHOR-MARKER', 'INFO-CREATOR-MARKER', 'INFO-PRODUCER-MARKER',
  'INFO-SUBJECT-MARKER', 'INFO-KEYWORDS-MARKER',
  'TEXTBOX-MARKER',
  '/PieceInfo', '/Metadata', '/EmbeddedFiles', '/OpenAction', '/Collection', '/Thumb',
]) {
  check(`${marker} is gone`, count(after, marker) === 0, `still there: ${count(after, marker)}`);
}

check('the hidden comment\'s pop-up went with it', count(after, '/Popup') === 0);

// The fingerprint this app leaves on a page: a page's /PieceInfo holds a
// compressed description of every mark, with the text of each text box in it.
// Unzip it, rather than searching for the word /PieceInfo.
const pieceInfo = (file) => py(`import pypdf,sys
r=pypdf.PdfReader(sys.argv[1])
found=[]
for page in r.pages:
    piece=page.get('/PieceInfo')
    if not piece: continue
    leaf=piece.get('/InkLeaf')
    if not leaf: continue
    private=leaf.get_object().get('/Private')
    if not private: continue
    found.append(private.get_object().get_data().decode('utf-8','replace'))
print(chr(10).join(found))`, file);
const originalPiece = pieceInfo(original);
check('the original really does carry the text of a text box in /PieceInfo', originalPiece.includes('TEXTBOX-MARKER'), originalPiece.slice(0, 120));
check('the copy carries no /PieceInfo description at all', pieceInfo(copy) === '');

console.log('\nkept');
for (const marker of ['INVISIBLE-OCR-MARKER', 'KEPT-TITLE-MARKER', 'KEPT-BOOKMARK-MARKER', 'KEPT-URI-MARKER', 'NOTE-SECRET-MARKER', 'EXIF-GPS-MARKER']) {
  check(`${marker} is still there`, count(after, marker) > 0);
}
check('the comment\'s author is gone', count(after, 'MARK-AUTHOR-MARKER') === 0);
check('the pages are still there', py('import pypdf,sys; print(len(pypdf.PdfReader(sys.argv[1]).pages))', copy) === '3');
check('the page boxes are unchanged',
  py('import pypdf,sys; r=pypdf.PdfReader(sys.argv[1]); print([list(map(float,p.mediabox)) for p in r.pages])', copy)
  === py('import pypdf,sys; r=pypdf.PdfReader(sys.argv[1]); print([list(map(float,p.mediabox)) for p in r.pages])', original));

console.log('\nflattened');
const annots = py(`import pypdf,sys,json
r=pypdf.PdfReader(sys.argv[1])
kinds=[]
for p in r.pages:
    for a in (p.get('/Annots') or []):
        o=a.get_object()
        kinds.append(str(o.get('/Subtype')))
print(json.dumps(kinds))`, copy);
check('the highlight and the ink are page content now', !annots.includes('/Highlight') && !annots.includes('/Ink'), annots);
check('the link is still a link', annots.includes('/Link'), annots);
check('the comment is still a comment', annots.includes('/Text'), annots);
check('the flattened marks are drawn as XObjects', count(after, '/Flat') > 0);
check('the layer structure is kept, and reported', count(after, '/OCProperties') === 1 && prepared.report.kept.layers.total === 1);
const fields = py(`import pypdf,sys,json
r=pypdf.PdfReader(sys.argv[1])
print(json.dumps(sorted((r.get_fields() or {}).keys())))`, copy);
check('the answered field is no longer a field, the signature still is', fields === '["approval"]', fields);
check('the signature field is kept', fields.includes('approval'));

console.log('\nthe file as a whole');
check('the identifier is new',
  py(`import pypdf,sys
print(pypdf.PdfReader(sys.argv[1]).trailer.get('/ID') == pypdf.PdfReader(sys.argv[2]).trailer.get('/ID'))`, copy, original) === 'False');
check('qpdf reads it without complaint', execFileSync('qpdf', ['--check', copy], { stdio: 'pipe' }).toString().includes('No syntax or stream encoding errors'));

console.log('\nthe page still looks the same');
const shot = (file, page, tag) => {
  const stem = path.join(work, `${tag}-${page}`);
  execFileSync('pdftoppm', ['-r', '70', '-png', '-f', page, '-l', page, file, stem]);
  return fs.readdirSync(work).filter((f) => f.startsWith(`${tag}-${page}`)).map((f) => path.join(work, f))[0];
};
const same = (a, b) => py(`import sys
from PIL import Image
a=Image.open(sys.argv[1]).convert('RGB'); b=Image.open(sys.argv[2]).convert('RGB')
print(a.size == b.size and a.tobytes() == b.tobytes())`, a, b) === 'True';
check('page two, which has no marks, is pixel for pixel the same',
  same(shot(original, '2', 'in'), shot(copy, '2', 'out')));
check('page one changed where its marks were', !same(shot(original, '1', 'in'), shot(copy, '1', 'out')));

// --- the form left fillable ---------------------------------------------------------

console.log('\nwith the form kept fillable');
const kept = await prepare(source, { keepFormFillable: true });
const keptFile = path.join(work, 'kept.pdf');
fs.writeFileSync(keptFile, kept.bytes);
const keptFields = py(`import pypdf,sys,json
r=pypdf.PdfReader(sys.argv[1])
print(json.dumps(sorted((r.get_fields() or {}).keys())))`, keptFile);
check('the answered field is still a field', keptFields.includes('guest_name'), keptFields);
check('its answer is still in the file', count(qdf(keptFile), 'Ali Hassan') > 0);
check('the report says the field was kept', kept.report.kept.fields >= 1, JSON.stringify(kept.report.kept));

// --- what the report says -----------------------------------------------------------

console.log('\nthe report');
const report = prepared.report;
check('it counts the scripts it took out', report.removed.scripts >= 2, JSON.stringify(report.removed));
check('it counts the attached file', report.removed.attachments >= 1);
check('it counts the hidden comment', report.removed.hiddenComments === 1);
check('it counts the flattened comments', report.flattened.annotations >= 2, JSON.stringify(report.flattened));
check('it says the file has layers', report.kept.layers.total === 1 && report.kept.layers.hidden === 1, JSON.stringify(report.kept.layers));
check('it says the file is signed', report.kept.signatures === 1);
check('it counts the pictures with camera details', report.kept.photoDetails === 1, String(report.kept.photoDetails));

// --- an XFA form is refused ---------------------------------------------------------

console.log('\nan XFA form');
const xfa = path.join(work, 'xfa.pdf');
py(`import pypdf,sys
from pypdf.generic import NameObject, TextStringObject
w=pypdf.PdfWriter(clone_from=pypdf.PdfReader(sys.argv[1]))
f=w._root_object['/AcroForm'].get_object()
f[NameObject('/XFA')]=TextStringObject('x')
w.write(sys.argv[2])`, original, xfa);
let refused = '';
try {
  await prepare(new Uint8Array(fs.readFileSync(xfa)));
} catch (err) {
  refused = err.message;
}
check('it says to make a regular PDF first', /regular PDF/.test(refused), refused);

// --- files that are not tidy --------------------------------------------------------

console.log('\nfiles that are not tidy');
// redact-hidden.pdf holds a form entry whose /FT is a string instead of a name,
// which made pdf-lib's own lookup throw before these reads checked the type
const odd = path.join(root, 'tests', 'fixtures', 'redact-hidden.pdf');
let oddOk = false;
try {
  const made = await prepare(new Uint8Array(fs.readFileSync(odd)));
  oddOk = made.bytes.length > 0 && made.report.kept.layers.total === 0;
} catch (err) {
  oddOk = false;
  console.log(`      ${err.message}`);
}
check('a file with an odd form entry still goes through', oddOk);

const locked = path.join(root, 'tests', 'fixtures', 'password.pdf');
let lockedMessage = '';
try {
  await prepare(new Uint8Array(fs.readFileSync(locked)));
} catch (err) {
  lockedMessage = err.message;
}
check('a locked file is refused in plain words', /Remove its password/.test(lockedMessage), lockedMessage);

// the Rust prune is handed the bytes the copy was built from, and what it
// gives back is what the copy is made of
{
  const source = new Uint8Array(fs.readFileSync(path.join(root, 'tests', 'fixtures', 'sample.pdf')));
  let handed = 0;
  let handedBytes = null;
  const plain = await prepare(source, {});
  const pruned = await prepare(source, {
    finalize: async (bytes) => {
      handed++;
      handedBytes = bytes;
      return new Uint8Array([...bytes, 0]);
    },
  });
  check('the prune is called once, with the copy', handed === 1, `${handed} calls`);
  check('and with bytes that are a PDF of the copy', !!handedBytes && handedBytes.length > 1000, `${handedBytes?.length} bytes`);
  check('and what it returns is what the copy becomes', pruned.bytes.length === plain.bytes.length + 1, `${pruned.bytes.length} against ${plain.bytes.length}`);
}

console.log(failures ? `\n${failures} failed` : '\nAll prepare-to-send checks passed.');
process.exit(failures ? 1 : 0);
