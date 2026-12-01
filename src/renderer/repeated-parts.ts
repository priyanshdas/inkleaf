// SPDX-License-Identifier: GPL-3.0-or-later
// Finding what repeats on every page (a coloured header or footer band, a
// logo, a page border, a running title) so it can be hidden, made lighter or
// covered in another colour everywhere at once. Asked for on r/pdf by
// someone printing a long document with blue bands on every page.
//
// How it's found: every page is drawn small (30 dpi is plenty for bands and
// logos), and for each spot on the page InkLeaf asks: is there ink here on
// most pages, and is it the same colour each time? Spots where both are true
// are joined into parts. Body text moves around from page to page, so it
// isn't picked up; a band with a different page number on it each time
// still is, because its colour is the same.
//
// What's done with them: each part becomes a white-out box (whole, lighter
// or in a colour) on every page where it's actually there, which prints
// and saves like any other mark, and can be moved or deleted afterwards.
// The PDF's own content underneath isn't changed.

import { t } from '../shared/i18n';
import type { EditorDoc } from './document';
import { newId } from './geometry';
import type { PageRef, WhiteoutAnnot } from './types';
import { h, modal } from './ui';

const DPI = 30;
/** Pages are compared on a coarser grid (every Nth pixel) to decide which pages have a part. */
const SHRINK = 3;

/** One page, drawn small. */
export interface Frame {
  width: number;
  height: number;
  /** RGBA, width × height. */
  data: Uint8ClampedArray;
}

/** A box in a frame's pixels, edges included. */
export interface PixelBox { x0: number; y0: number; x1: number; y1: number }

/** Something that repeats: where it is, its usual colour, and which frames have it. */
export interface RepeatedPart {
  box: PixelBox;
  /** Its usual colour, as #rrggbb. */
  colour: string;
  /** Indices of the frames it's on. */
  frames: number[];
  /** Share of the page it covers, 0-1. */
  area: number;
}

const inked = (r: number, g: number, b: number) =>
  0.299 * r + 0.587 * g + 0.114 * b < 242 || Math.max(r, g, b) - Math.min(r, g, b) > 14;

/**
 * Finds the parts that repeat across frames of one size. A spot counts when
 * at least `share` of the frames have ink there in nearly the same colour.
 */
export function findRepeated(frames: readonly Frame[], share = 0.6): RepeatedPart[] {
  if (frames.length < 3) return [];
  const { width: w, height: h } = frames[0];
  const n = w * h;
  const count = new Uint16Array(n);
  const sum = new Float32Array(n * 3);
  const sq = new Float32Array(n * 3);
  for (const f of frames) {
    const px = f.data;
    for (let i = 0; i < n; i++) {
      const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
      if (!inked(r, g, b)) continue;
      count[i]++;
      sum[i * 3] += r; sum[i * 3 + 1] += g; sum[i * 3 + 2] += b;
      sq[i * 3] += r * r; sq[i * 3 + 1] += g * g; sq[i * 3 + 2] += b * b;
    }
  }
  // the spots that repeat: ink on most pages, in about the same colour
  const need = Math.max(3, Math.ceil(frames.length * share));
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const c = count[i];
    if (c < need) continue;
    let steady = true;
    for (let k = 0; k < 3 && steady; k++) {
      const mean = sum[i * 3 + k] / c;
      // the same colour nearly every time: a band or a logo is; text that
      // merely falls in the same rows isn't (letters and gaps take turns)
      steady = sq[i * 3 + k] / c - mean * mean <= 14 * 14;
    }
    if (steady) mask[i] = 1;
  }

  // join nearby spots (the letters of a running title, a logo's pieces) into parts
  const grown = dilate(mask, w, h, 2);
  const label = new Int32Array(n).fill(-1);
  const boxes: (PixelBox & { pixels: number })[] = [];
  const stack: number[] = [];
  for (let start = 0; start < n; start++) {
    if (!grown[start] || label[start] >= 0) continue;
    const id = boxes.length;
    const box = { x0: w, y0: h, x1: -1, y1: -1, pixels: 0 };
    label[start] = id;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop()!;
      const x = i % w, y = (i - x) / w;
      if (mask[i]) {
        box.pixels++;
        if (x < box.x0) box.x0 = x;
        if (x > box.x1) box.x1 = x;
        if (y < box.y0) box.y0 = y;
        if (y > box.y1) box.y1 = y;
      }
      if (x > 0 && grown[i - 1] && label[i - 1] < 0) { label[i - 1] = id; stack.push(i - 1); }
      if (x < w - 1 && grown[i + 1] && label[i + 1] < 0) { label[i + 1] = id; stack.push(i + 1); }
      if (y > 0 && grown[i - w] && label[i - w] < 0) { label[i - w] = id; stack.push(i - w); }
      if (y < h - 1 && grown[i + w] && label[i + w] < 0) { label[i + w] = id; stack.push(i + w); }
    }
    boxes.push(box);
  }

  const parts: RepeatedPart[] = [];
  for (const b of boxes) {
    if (b.x1 < 0) continue;
    const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
    // specks are left out; long thin things (rules, borders) are kept
    if (b.pixels < 12 && Math.max(bw / w, bh / h) < 0.15) continue;
    if (bw * bh < 0.0015 * n && Math.max(bw / w, bh / h) < 0.08) continue;
    // a real part is mostly the same from page to page; a few matching spots
    // scattered over a box (lines of body text at the same heights) aren't one
    const thin = Math.min(bw, bh) <= 3;
    if (!thin && b.pixels < 0.2 * bw * bh) continue;
    // its usual colour: the average over its steady spots
    let r = 0, g = 0, bl = 0, k = 0;
    for (let y = b.y0; y <= b.y1; y++) {
      for (let x = b.x0; x <= b.x1; x++) {
        const i = y * w + x;
        if (!mask[i]) continue;
        r += sum[i * 3] / count[i]; g += sum[i * 3 + 1] / count[i]; bl += sum[i * 3 + 2] / count[i]; k++;
      }
    }
    const colour = `#${[r, g, bl].map((v) => Math.round(v / k).toString(16).padStart(2, '0')).join('')}`;
    parts.push({ box: { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 }, colour, frames: [], area: (bw * bh) / n });
  }

  // which frames actually have each part: their own colours there match the usual ones
  for (const part of parts) {
    const { x0, y0, x1, y1 } = part.box;
    frames.forEach((f, index) => {
      let seen = 0, same = 0;
      for (let y = y0; y <= y1; y += SHRINK) {
        for (let x = x0; x <= x1; x += SHRINK) {
          const i = y * w + x;
          if (!mask[i]) continue;
          seen++;
          const px = f.data;
          const c = count[i];
          const dr = px[i * 4] - sum[i * 3] / c, dg = px[i * 4 + 1] - sum[i * 3 + 1] / c, db = px[i * 4 + 2] - sum[i * 3 + 2] / c;
          if (dr * dr + dg * dg + db * db <= 60 * 60) same++;
        }
      }
      if (seen && same / seen >= 0.7) part.frames.push(index);
    });
  }
  return parts.filter((p) => p.frames.length >= need).sort((a, b) => a.box.y0 - b.box.y0 || a.box.x0 - b.box.x0);
}

function dilate(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  // rows, then columns: a square of side 2r+1
  const across = new Uint8Array(mask.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      for (let dx = -r; dx <= r; dx++) {
        const xx = x + dx;
        if (xx >= 0 && xx < w) across[y * w + xx] = 1;
      }
    }
  }
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!across[y * w + x]) continue;
      for (let dy = -r; dy <= r; dy++) {
        const yy = y + dy;
        if (yy >= 0 && yy < h) out[yy * w + x] = 1;
      }
    }
  }
  return out;
}

// --- drawing the pages, and the dialog ---------------------------------------------------------

/** Pages of one size, drawn small, with what's needed to turn pixels back into page points. */
interface SizeGroup {
  refs: PageRef[];
  frames: Frame[];
  /** Turns a frame pixel into PDF user space, for each page. */
  toUser: ((x: number, y: number) => [number, number])[];
  /** The first page of the group, drawn for the preview. */
  preview: HTMLCanvasElement;
}

async function drawPages(doc: EditorDoc, progress: (done: number, total: number) => void): Promise<SizeGroup[]> {
  const groups = new Map<string, SizeGroup>();
  const pages = doc.pages;
  for (let i = 0; i < pages.length; i++) {
    progress(i, pages.length);
    const ref = pages[i];
    const pdf = doc.sources.get(ref.src)?.pdf;
    if (!pdf) continue;
    const page = await pdf.getPage(ref.index + 1);
    const viewport = page.getViewport({ scale: DPI / 72, rotation: doc.displayRotation(ref) });
    const width = Math.max(1, Math.round(viewport.width)), height = Math.max(1, Math.round(viewport.height));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    await page.render({ canvas, canvasContext: ctx, viewport, intent: 'print' }).promise;
    const key = `${width}x${height}`;
    let group = groups.get(key);
    if (!group) {
      group = { refs: [], frames: [], toUser: [], preview: canvas };
      groups.set(key, group);
    }
    group.refs.push(ref);
    group.frames.push({ width, height, data: ctx.getImageData(0, 0, width, height).data });
    group.toUser.push((x, y) => viewport.convertToPdfPoint(x, y) as [number, number]);
    if (group.preview !== canvas) canvas.width = canvas.height = 0;
  }
  progress(pages.length, pages.length);
  return [...groups.values()];
}

/** Where a part sits, in words. */
function placeOf(box: PixelBox, w: number, h: number): string {
  const cx = (box.x0 + box.x1) / 2 / w, cy = (box.y0 + box.y1) / 2 / h;
  const bw = (box.x1 - box.x0 + 1) / w, bh = (box.y1 - box.y0 + 1) / h;
  if (bw > 0.85 && bh > 0.85) return t('Around the whole page');
  if (cy < 0.2) return bw > 0.6 ? t('Band across the top') : t('Near the top');
  if (cy > 0.8) return bw > 0.6 ? t('Band across the bottom') : t('Near the bottom');
  if (cx < 0.2) return t('Down the left side');
  if (cx > 0.8) return t('Down the right side');
  return t('In the middle of the page');
}

type Action = 'hide' | 'lighter' | 'colour';

/**
 * Finds the parts that repeat on the document's pages and lets you hide,
 * lighten or recolour them on every page at once. Returns how many boxes
 * were added (0 if nothing was found or it was cancelled).
 */
export async function repeatedPartsDialog(doc: EditorDoc, busy: <T>(message: string, work: () => Promise<T>) => Promise<T>, progress: (message: string) => void): Promise<number> {
  if (doc.pages.length < 3) {
    await modal({ title: t('Repeated parts'), body: t('This needs a document of at least three pages, to tell what repeats.') });
    return 0;
  }
  const found = await busy(t('Looking for parts that repeat on every page…'), async () => {
    const groups = await drawPages(doc, (done, total) => progress(t('Looking at page {n} of {total}…', { n: Math.min(done + 1, total), total })));
    return groups.map((g) => ({ group: g, parts: findRepeated(g.frames) })).filter((r) => r.parts.length);
  });
  if (!found.length) {
    await modal({ title: t('Repeated parts'), body: t('Nothing was found that repeats in the same place on most pages.') });
    return 0;
  }

  // one list for all page sizes, biggest groups first
  found.sort((a, b) => b.group.refs.length - a.group.refs.length);
  const rows: { group: SizeGroup; part: RepeatedPart; on: HTMLInputElement; action: HTMLSelectElement; colour: HTMLInputElement }[] = [];
  const first = found[0];
  const preview = h('div', { class: 'repeated-preview' });
  preview.append(first.group.preview);

  const list = h('div', { class: 'repeated-list' });
  let number = 0;
  for (const { group, parts } of found) {
    for (const part of parts) {
      number++;
      if (group === first.group) {
        const { x0, y0, x1, y1 } = part.box;
        const w = group.frames[0].width, ht = group.frames[0].height;
        preview.append(h('span', {
          class: 'repeated-box',
          style: `left:${(x0 / w) * 100}%;top:${(y0 / ht) * 100}%;width:${((x1 - x0 + 1) / w) * 100}%;height:${((y1 - y0 + 1) / ht) * 100}%`,
        }, h('b', {}, String(number))));
      }
      const on = h('input', { type: 'checkbox', checked: true, 'aria-label': t('Change part {n}', { n: number }) }) as HTMLInputElement;
      const action = h('select', { class: 'field-input', 'aria-label': t('What to do with part {n}', { n: number }) },
        new Option(t('Hide'), 'hide'),
        new Option(t('Make lighter'), 'lighter'),
        new Option(t('Cover with a colour'), 'colour')) as HTMLSelectElement;
      const colour = h('input', { type: 'color', class: 'repeated-colour', value: '#e9ecef', 'aria-label': t('Colour for part {n}', { n: number }), hidden: true }) as HTMLInputElement;
      action.addEventListener('change', () => { colour.hidden = action.value !== 'colour'; });
      const w = group.frames[0].width, ht = group.frames[0].height;
      list.append(h('div', { class: 'repeated-row' },
        on,
        h('span', { class: 'repeated-number' }, String(number)),
        h('span', { class: 'repeated-swatch', style: `background:${part.colour}` }),
        h('span', { class: 'repeated-text' },
          h('strong', {}, placeOf(part.box, w, ht)),
          h('span', {}, t('{count, plural, one {On # page} other {On # pages}}', { count: part.frames.length }))),
        action, colour));
      rows.push({ group, part, on, action, colour });
    }
  }

  const answer = await modal({
    title: t('Repeated parts'),
    wide: true,
    body: h('div', { class: 'repeated-dialog' },
      preview,
      h('div', {},
        h('p', { class: 'modal-text' }, t('These are in the same place on most pages. Choose what to do with each; anything on top of a part, like a page number, goes with it. The PDF underneath isn’t changed, and each page’s box can be moved or deleted afterwards.')),
        list)),
    buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Apply to pages'), value: 'ok', primary: true }],
  });
  if (answer !== 'ok') return 0;

  let added = 0;
  for (const { group, part, on, action, colour } of rows) {
    if (!on.checked) continue;
    const how = action.value as Action;
    for (const f of part.frames) {
      const ref = group.refs[f];
      const toUser = group.toUser[f];
      // a pixel's worth of margin all round, so no edge of the part peeks out
      const { x0, y0, x1, y1 } = part.box;
      const [ax, ay] = toUser(x0 - 1, y0 - 1);
      const [bx, by] = toUser(x1 + 2, y1 + 2);
      const box: WhiteoutAnnot = {
        id: newId('wo'), type: 'whiteout',
        x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay),
        color: how === 'colour' ? colour.value : '#ffffff',
        ...(how === 'lighter' ? { opacity: 0.75 } : {}),
      };
      doc.addAnnot(ref.id, box);
      added++;
    }
  }
  if (added) doc.commit();
  return added;
}
