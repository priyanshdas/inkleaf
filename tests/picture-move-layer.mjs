// SPDX-License-Identifier: GPL-3.0-or-later
// A picture the page itself draws, moved: the saved file draws it whole at its
// new place, as a layer above the page, and leaves nothing of it behind.
//
// The four ways a page can make that go wrong are here, each a file of its own:
// a picture inside a clipping path, one with words drawn over it, one inside a
// Form XObject, and one on a page turned 90 degrees, plus the ordinary picture
// nothing touches, a picture moved only a little so the two places overlap, a
// picture dropped onto something the page paints later, and a picture the page
// draws twice (only the one that is moved may go).
//
// Every check reads the file the app saved, not the screen: the pixels are
// counted in a render of that file, the picture's own bytes are compared with
// the bytes it had, and the page's content is read to see that the picture is
// the last thing drawn. What the app shows is the same core pass (projections),
// so a file that is right is what the user sees.
//
//   node scripts/build.mjs && xvfb-run -a node tests/picture-move-layer.mjs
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
const shots = process.env.INKLEAF_SHOTS ?? fs.mkdtempSync(path.join(os.tmpdir(), 'inkleaf-move-shots-'));
fs.mkdirSync(shots, { recursive: true });
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'inkleaf-move-layer-'));
let failures = 0;
const check = (label, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${!ok && extra ? `\n      ${extra}` : ''}`);
  if (!ok) failures++;
};

// --- the files the checks run on -------------------------------------------------

/** Solid red picture, 200x100 points, on a 500x600 page: every pixel is findable. */
const FIXTURES = `
import sys, os, pikepdf
from pikepdf import Pdf, Dictionary, Array, Name
OUT = sys.argv[1]
W, H, IW, IH = 500, 600, 200, 100

def image(pdf, colour=(255, 0, 0)):
    return pdf.make_stream(bytes(colour) * (IW * IH), Width=IW, Height=IH,
        ColorSpace=Name.DeviceRGB, BitsPerComponent=8, Type=Name.XObject, Subtype=Name.Image)

def font(pdf):
    return pdf.make_indirect(Dictionary(Type=Name.Font, Subtype=Name.Type1,
        BaseFont=Name.Helvetica, Encoding=Name.WinAnsiEncoding))

def page(pdf, rotate=0):
    p = pdf.add_blank_page(page_size=(W, H))
    if rotate: p.obj['/Rotate'] = rotate
    return p

def save(name, build):
    pdf = Pdf.new()
    build(pdf)
    pdf.save(os.path.join(OUT, name))

def plain(pdf):
    p = page(pdf); im = image(pdf); f = font(pdf)
    p.obj['/Resources'] = pdf.make_indirect(Dictionary(XObject=Dictionary(Im0=im), Font=Dictionary(F1=f)))
    p.Contents = pdf.make_stream(b"q 200 0 0 100 50 300 cm /Im0 Do Q\\n"
        b"BT /F1 14 Tf 1 0 0 1 50 200 Tm (Reference line of text) Tj ET\\n")

def clipped(pdf):
    p = page(pdf); im = image(pdf)
    p.obj['/Resources'] = pdf.make_indirect(Dictionary(XObject=Dictionary(Im0=im)))
    p.Contents = pdf.make_stream(b"q 50 300 80 40 re W n 200 0 0 100 50 300 cm /Im0 Do Q\\n")

def under_text(pdf):
    p = page(pdf); im = image(pdf); f = font(pdf)
    p.obj['/Resources'] = pdf.make_indirect(Dictionary(XObject=Dictionary(Im0=im), Font=Dictionary(F1=f)))
    p.Contents = pdf.make_stream(b"q 200 0 0 100 50 300 cm /Im0 Do Q\\n"
        b"BT /F1 28 Tf 1 0 0 1 62 338 Tm (OVER) Tj ET\\n")

def in_form(pdf):
    p = page(pdf); im = image(pdf)
    form = pdf.make_stream(b"q 200 0 0 100 0 0 cm /Im0 Do Q\\n", Type=Name.XObject, Subtype=Name.Form,
        BBox=Array([0, 0, IW, IH]), Resources=Dictionary(XObject=Dictionary(Im0=im)))
    p.obj['/Resources'] = pdf.make_indirect(Dictionary(XObject=Dictionary(Fm0=form)))
    p.Contents = pdf.make_stream(b"q 1 0 0 1 50 300 cm /Fm0 Do Q\\n")

def rotated(pdf):
    p = page(pdf, rotate=90); im = image(pdf)
    p.obj['/Resources'] = pdf.make_indirect(Dictionary(XObject=Dictionary(Im0=im)))
    p.Contents = pdf.make_stream(b"q 200 0 0 100 50 300 cm /Im0 Do Q\\n")

def covered(pdf):
    p = page(pdf); im = image(pdf)
    p.obj['/Resources'] = pdf.make_indirect(Dictionary(XObject=Dictionary(Im0=im)))
    p.Contents = pdf.make_stream(b"q 200 0 0 100 50 300 cm /Im0 Do Q\\n"
        b"q 1 0 0 1 0 0 cm 0 0 0 rg 200 100 200 100 re f Q\\n")

def two(pdf):
    # two different pictures: the one that is replaced can leave the file whole
    p = page(pdf)
    left = image(pdf, (0, 160, 0))
    right = image(pdf)
    p.obj['/Resources'] = pdf.make_indirect(Dictionary(XObject=Dictionary(ImL=left, ImR=right)))
    p.Contents = pdf.make_stream(b"q 200 0 0 100 50 300 cm /ImL Do Q\\n"
        b"q 200 0 0 100 50 100 cm /ImR Do Q\\n")

def twice(pdf):
    p = page(pdf); im = image(pdf)
    p.obj['/Resources'] = pdf.make_indirect(Dictionary(XObject=Dictionary(Im0=im)))
    p.Contents = pdf.make_stream(b"q 200 0 0 100 50 300 cm /Im0 Do Q\\n"
        b"q 200 0 0 100 50 100 cm /Im0 Do Q\\n")

def form_twice(pdf):
    p = page(pdf); im = image(pdf)
    form = pdf.make_stream(b"q 200 0 0 100 0 0 cm /Im0 Do Q\\n", Type=Name.XObject, Subtype=Name.Form,
        BBox=Array([0, 0, IW, IH]), Resources=Dictionary(XObject=Dictionary(Im0=im)))
    p.obj['/Resources'] = pdf.make_indirect(Dictionary(XObject=Dictionary(Fm0=form)))
    p.Contents = pdf.make_stream(b"q 1 0 0 1 50 300 cm /Fm0 Do Q\\n"
        b"q 1 0 0 1 50 100 cm /Fm0 Do Q\\n")

for name, build in [('plain', plain), ('clipped', clipped), ('under-text', under_text),
                    ('in-form', in_form), ('rotated', rotated), ('covered', covered),
                    ('twice', twice), ('form-twice', form_twice), ('two', two)]:
    save(name + '.pdf', build)
`;

/** Reads the saved file: red pixels in the boxes asked about, the picture's own bytes, the words left. */
const READ = `
import sys, json, os, tempfile, subprocess, hashlib, pikepdf
from PIL import Image

pdf_path, spec_path, out_json = sys.argv[1], sys.argv[2], sys.argv[3]
spec = json.load(open(spec_path))
pdf = pikepdf.open(pdf_path)
page = pdf.pages[0]
media = [float(v) for v in page.get('/MediaBox')]
rotate = int(page.get('/Rotate', 0)) % 360

def device(x, y):
    # where pdftoppm puts a point of page space, at 72dpi (one pixel a point)
    if rotate == 90:
        return (y - media[1], x - media[0])
    if rotate == 180:
        return (media[2] - x, y - media[1])
    if rotate == 270:
        return (media[3] - y, media[2] - x)
    return (x - media[0], media[3] - y)

def span(box):
    x0, y0 = device(box[0], box[3])
    x1, y1 = device(box[2], box[1])
    x0, x1 = sorted((int(round(x0)), int(round(x1))))
    y0, y1 = sorted((int(round(y0)), int(round(y1))))
    return x0, y0, x1, y1

tmp = tempfile.mkdtemp()
base = os.path.join(tmp, 'p')
subprocess.run(['pdftoppm', '-r', '72', '-png', '-singlefile', pdf_path, base], check=True)
img = Image.open(base + '.png').convert('RGB')
px = img.load()
w, h = img.size

def is_red(x, y):
    r, g, b = px[x, y]
    return r > 180 and g < 90 and b < 90

counts = []
for item in spec.get('boxes', []):
    x0, y0, x1, y1 = span(item['box'])
    skip = span(item['skip']) if item.get('skip') else None
    n = 0
    bx0 = by0 = 10**9; bx1 = by1 = -1
    for y in range(max(0, y0), min(h, y1)):
        for x in range(max(0, x0), min(w, x1)):
            if not is_red(x, y):
                continue
            if skip and skip[0] <= x < skip[2] and skip[1] <= y < skip[3]:
                continue
            n += 1
            bx0 = min(bx0, x); bx1 = max(bx1, x); by0 = min(by0, y); by1 = max(by1, y)
    counts.append({'count': n, 'box': None if bx1 < 0 else [bx0, by0, bx1, by1]})

# the picture's own bytes: every image the page can reach, and whether any was re-encoded
images = []
def walk(res, depth=0):
    xo = res.get('/XObject', {})
    for name, ref in dict(xo).items():
        if ref.get('/Subtype') == '/Image':
            images.append({'name': str(name), 'sha': hashlib.sha256(ref.read_raw_bytes()).hexdigest(),
                           'w': int(ref.get('/Width')), 'h': int(ref.get('/Height'))})
        elif ref.get('/Subtype') == '/Form' and depth < 8:
            walk(ref.get('/Resources', {}), depth + 1)
walk(page.get('/Resources', {}))

contents = page.Contents
raw = b''.join(s.read_bytes() for s in contents) if isinstance(contents, pikepdf.Array) else contents.read_bytes()

json.dump({'size': [w, h], 'rotate': rotate, 'counts': counts, 'images': images,
           'content': raw.decode('latin-1')}, open(out_json, 'w'))
`;

const fixtureDir = path.join(out, 'fixtures');
fs.mkdirSync(fixtureDir, { recursive: true });
const fixturesScript = path.join(out, 'fixtures.py');
fs.writeFileSync(fixturesScript, FIXTURES);
execFileSync('python3', [fixturesScript, fixtureDir]);

const readScript = path.join(out, 'read.py');
fs.writeFileSync(readScript, READ);

let reads = 0;
/** Red pixels and the picture's bytes, read out of a saved file by the python helper. */
function readFile(file, boxes = []) {
  const spec = path.join(out, `spec-${reads}.json`);
  const json = path.join(out, `read-${reads}.json`);
  reads++;
  fs.writeFileSync(spec, JSON.stringify({ boxes }));
  execFileSync('python3', [readScript, file, spec, json]);
  return JSON.parse(fs.readFileSync(json, 'utf8'));
}

/** The device-pixel rectangle a page-space box covers in the render. */
function deviceRect(got, box) {
  const [x0, y0, x1, y1] = box;
  const [ax, ay, bx, by] = got.rotate === 90
    ? [y0, x0, y1, x1]
    : [x0, 600 - y1, x1, 600 - y0];
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}

const within = (a, b, tol) => !!a && a.every((v, i) => Math.abs(v - b[i]) <= tol);

/** The bytes of every picture in a file, as the file holds them. */
const shaOf = (file) => readFile(file).images.map((i) => i.sha);

// --- driving the app -------------------------------------------------------------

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

/** Client coordinates of a point in PDF user space on the first page. */
const pos = (win, x, y) => win.evaluate(([x, y]) => {
  const { viewer, getDoc } = window.__inkleaf;
  const view = viewer.views.get(getDoc().pages[0].id);
  const [lx, ly] = viewer.toLocal(view, x, y);
  const r = view.el.getBoundingClientRect();
  return { x: r.left + lx, y: r.top + ly };
}, [x, y]);

/** The picture as the app holds it: the mark, and where the file had it. */
const picture = (win) => win.evaluate(() => {
  const d = window.__inkleaf.getDoc();
  const a = d.annots(d.pages[0].id).find((x) => x.type === 'image' && x.native);
  return a ? { x: a.x, y: a.y, w: a.w, h: a.h, angle: a.angle ?? 0, native: a.native } : null;
});

async function save(win, file) {
  const got = await win.evaluate(async () => {
    const { exportPdf, getDoc } = window.__inkleaf;
    const { bytes, warnings } = await exportPdf(getDoc());
    return { data: Array.from(bytes), warnings };
  });
  fs.writeFileSync(file, Buffer.from(got.data));
  return got.warnings;
}

// --- the cases -------------------------------------------------------------------

const NEW = [200, 100, 400, 200]; // where the picture is dropped, page space
const OLD = [50, 300, 250, 400]; // where the file had it
const PIXELS = 200 * 100; // one pixel a point, at 72dpi

const cases = [
  { name: 'plain', from: [150, 350], to: [300, 150], old: OLD, now: NEW, text: 'Reference line of text' },
  { name: 'clipped', from: [150, 350], to: [300, 150], old: OLD, now: NEW },
  { name: 'clipped-near', fixture: 'clipped', from: [150, 350], to: [170, 330], old: OLD, now: [70, 280, 270, 380] },
  { name: 'under-text', from: [150, 350], to: [300, 150], old: OLD, now: NEW, text: 'OVER' },
  { name: 'in-form', from: [150, 350], to: [300, 150], old: OLD, now: NEW },
  { name: 'rotated', from: [150, 350], to: [300, 150], old: OLD, now: NEW },
  { name: 'covered', from: [150, 350], to: [300, 150], old: OLD, now: NEW },
  // the page draws the picture twice; the copy that is not moved stays whole
  { name: 'twice', from: [150, 350], to: [300, 150], old: OLD, now: NEW, keep: [50, 100, 250, 200] },
  { name: 'form-twice', from: [150, 350], to: [300, 150], old: OLD, now: NEW, keep: [50, 100, 250, 200] },
];

console.log('A moved picture is drawn as a layer above the page');
for (const c of cases) {
  const source = path.join(fixtureDir, `${c.fixture ?? c.name}.pdf`);
  const saved = path.join(out, `${c.name}-moved.pdf`);
  const { app, win, errors } = await launch(source);
  await win.click('#rail [data-tool="object"]');
  await win.waitForTimeout(250);
  const a = await pos(win, c.from[0], c.from[1]);
  const b = await pos(win, c.to[0], c.to[1]);
  await win.mouse.move(a.x, a.y);
  await win.mouse.down();
  await win.mouse.move(b.x, b.y, { steps: 14 });
  await win.mouse.up();
  await win.waitForTimeout(900);
  const mark = await picture(win);
  check(`${c.name}: the page's picture is picked up and moved`, !!mark
    && Math.abs(mark.x - c.now[0]) < 2 && Math.abs(mark.y - c.now[1]) < 2, JSON.stringify(mark));
  await win.screenshot({ path: path.join(shots, `${c.name}-moved.png`) });
  check(`${c.name}: saved`, (await save(win, saved)).length === 0);
  check(`${c.name}: no errors`, errors.length === 0, errors.join('\n      '));
  await win.evaluate(() => { for (const doc of window.__inkleaf.allDocs()) doc.markSaved(doc.name, doc.path); });
  await app.close();

  const got = readFile(saved, [
    { box: c.now },
    { box: c.old, skip: c.now },
    ...(c.keep ? [{ box: c.keep }] : []),
  ]);
  const [here, left, kept] = got.counts;
  const rect = deviceRect(got, c.now);
  check(`${c.name}: the whole picture is drawn at its new place`, here.count >= PIXELS * 0.97 && here.count <= PIXELS * 1.05,
    `${here.count} of ${PIXELS} pixels`);
  check(`${c.name}: at the place the app showed`, within(here.box, rect, 2), `drawn ${here.box} wanted ${rect}`);
  check(`${c.name}: nothing of it is left where it was`, left.count === 0, `${left.count} pixels still there`);
  const before = shaOf(source);
  const after = got.images.map((i) => i.sha);
  check(`${c.name}: the picture's own bytes are untouched`, after.length > 0 && after.every((s) => before.includes(s)),
    `${after.length} picture(s): ${after.join(', ')}`);
  check(`${c.name}: it is the last thing the page draws`, /cm\s+\/[^\s/]+\s+Do\s+Q(\s+Q)*\s*$/.test(got.content.trim()),
    got.content.trim().slice(-80));
  if (c.keep) {
    check(`${c.name}: the copy that was not moved is still there`, kept.count >= PIXELS * 0.97, `${kept.count} of ${PIXELS} pixels`);
  }
  if (c.text) {
    const words = execFileSync('pdftotext', [saved, '-']).toString();
    check(`${c.name}: the page's words are still there`, words.includes(c.text), JSON.stringify(words.slice(0, 60)));
  }
}


// --- a picture replaced, and a replace next to a move ---------------------------
//
// The lift must not get in the way of a replace: the picture being replaced is
// taken off the page whole (nothing blanked is left where it was), the
// replacement is drawn in its box, and the old picture's bytes leave the file.
// The saved file's picture count is what says whether that held.

const BLUE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** Picks the page's own picture with the object tool and replaces it. */
async function replaceAt(win, x, y) {
  await win.click('#rail [data-tool="object"]');
  await win.waitForTimeout(200);
  const p = await pos(win, x, y);
  await win.mouse.click(p.x, p.y);
  await win.waitForFunction(() => !!window.__inkleaf.editor.objectSelection, null, { timeout: 8000 });
  return win.evaluate(async (png) => {
    const { editor, getDoc } = window.__inkleaf;
    const asset = await getDoc().addAsset(png);
    return editor.replaceObjectImage(asset.id);
  }, BLUE);
}

console.log('\nA replaced picture, and a replace next to a move');

{
  const source = path.join(fixtureDir, 'plain.pdf');
  const oldShas = shaOf(source);
  const saved = path.join(out, 'replaced.pdf');
  const { app, win, errors } = await launch(source);
  check('replaced: the picture is replaced', await replaceAt(win, 150, 350) === true);
  check('replaced: saved', (await save(win, saved)).length === 0);
  check('replaced: no errors', errors.length === 0, errors.join('\n      '));
  await win.evaluate(() => { for (const doc of window.__inkleaf.allDocs()) doc.markSaved(doc.name, doc.path); });
  await app.close();
  const got = readFile(saved);
  const shas = got.images.map((i) => i.sha);
  check('replaced: the old picture is out of the file', !shas.some((s) => oldShas.includes(s)), shas.join(' '));
  check('replaced: one picture in the file (the replacement; nothing blanked is left behind)', shas.length === 1, `${shas.length}: ${shas.join(' ')}`);
  const draws = got.content.match(/\/[^\s/]+\s+Do/g) ?? [];
  check('replaced: the page draws exactly one picture', draws.length === 1, draws.join(' '));
}

{
  const source = path.join(fixtureDir, 'plain.pdf');
  const oldShas = shaOf(source);
  const moved = path.join(out, 'moved-then-replaced.pdf');
  const { app, win, errors } = await launch(source);
  await win.click('#rail [data-tool="object"]');
  const a = await pos(win, 150, 350);
  const b = await pos(win, 300, 150);
  await win.mouse.move(a.x, a.y);
  await win.mouse.down();
  await win.mouse.move(b.x, b.y, { steps: 12 });
  await win.mouse.up();
  await win.waitForTimeout(800);
  check('moved-then-replaced: saved after the move', (await save(win, moved)).length === 0);
  check('moved-then-replaced: no errors', errors.length === 0, errors.join('\n      '));
  await win.evaluate(() => { for (const doc of window.__inkleaf.allDocs()) doc.markSaved(doc.name, doc.path); });
  await app.close();

  const saved = path.join(out, 'moved-then-replaced-2.pdf');
  const back = await launch(moved);
  check('moved-then-replaced: the picture is replaced where it was dropped', await replaceAt(back.win, 300, 150) === true);
  check('moved-then-replaced: saved again', (await save(back.win, saved)).length === 0);
  check('moved-then-replaced: no errors on the second save', back.errors.length === 0, back.errors.join('\n      '));
  await back.win.evaluate(() => { for (const doc of window.__inkleaf.allDocs()) doc.markSaved(doc.name, doc.path); });
  await back.app.close();
  const got = readFile(saved);
  const shas = got.images.map((i) => i.sha);
  check('moved-then-replaced: the old picture is out of the file', !shas.some((s) => oldShas.includes(s)), shas.join(' '));
  check('moved-then-replaced: one picture, the replacement', shas.length === 1, `${shas.length}: ${shas.join(' ')}`);
}

{
  const source = path.join(fixtureDir, 'two.pdf');
  // the two pictures on this page: the red one is the same bytes as plain.pdf's,
  // so the green one is the other
  const redSha = shaOf(path.join(fixtureDir, 'plain.pdf'))[0];
  const greenSha = shaOf(source).find((s) => s !== redSha);
  const saved = path.join(out, 'replaced-and-moved.pdf');
  const { app, win, errors } = await launch(source);
  check('replaced-and-moved: the left picture is replaced', await replaceAt(win, 150, 350) === true);
  await win.click('#rail [data-tool="object"]');
  await win.waitForTimeout(200);
  const a = await pos(win, 150, 150);
  const b = await pos(win, 350, 500);
  await win.mouse.move(a.x, a.y);
  await win.mouse.down();
  await win.mouse.move(b.x, b.y, { steps: 12 });
  await win.mouse.up();
  await win.waitForTimeout(800);
  check('replaced-and-moved: saved', (await save(win, saved)).length === 0);
  check('replaced-and-moved: no errors', errors.length === 0, errors.join('\n      '));
  await win.evaluate(() => { for (const doc of window.__inkleaf.allDocs()) doc.markSaved(doc.name, doc.path); });
  await app.close();
  const got = readFile(saved, [{ box: [250, 450, 450, 550] }, { box: [50, 100, 250, 200], skip: [250, 450, 450, 550] }]);
  const [movedHere, leftAtOld] = got.counts;
  const shas = got.images.map((i) => i.sha);
  check('replaced-and-moved: the green picture is out of the file', !!greenSha && !shas.includes(greenSha), `${greenSha} / ${shas.join(' ')}`);
  check('replaced-and-moved: two pictures (the replacement, the moved one)', shas.length === 2, `${shas.length}: ${shas.join(' ')}`);
  check('replaced-and-moved: the moved picture is drawn whole at its new place', movedHere.count >= PIXELS * 0.97, `${movedHere.count} of ${PIXELS}`);
  check('replaced-and-moved: and nothing of it is left where it was', leftAtOld.count === 0, `${leftAtOld.count} pixels`);
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll good.');
process.exit(failures ? 1 : 0);
