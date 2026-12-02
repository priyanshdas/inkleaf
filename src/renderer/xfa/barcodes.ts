// SPDX-License-Identifier: GPL-3.0-or-later
// Barcodes on XFA forms.
//
// Many government forms carry a barcode or two that holds the answers, so the
// office can scan a printed copy instead of typing it in again (the IMM forms'
// "paper forms barcodes", for one). The form's scripts work out what goes in
// the barcode; this draws it, as an SVG over the field, at the sizes the form
// asks for: each bar or square exactly its module width, rows of a PDF417
// exactly its module height. Being SVG, it stays sharp when printed.
//
// The encoding itself (turning text into bars and squares) is bwip-js, which
// knows every kind of barcode XFA has. It's large, so it's only loaded when a
// form has a barcode to draw.

import type { BarcodeSpec } from './engine/engine';

const SVG = 'http://www.w3.org/2000/svg';

/** XFA's barcode types, as bwip-js names them. Types missing here aren't drawn. */
const ENCODERS: Record<string, string> = {
  aztec: 'azteccode',
  codabar: 'rationalizedCodabar',
  code11: 'code11',
  code2of5industrial: 'industrial2of5',
  code2of5interleaved: 'interleaved2of5',
  code2of5matrix: 'matrix2of5',
  code2of5standard: 'code2of5',
  code3of9: 'code39',
  code3of9extended: 'code39ext',
  code49: 'code49',
  code93: 'code93',
  code128: 'code128',
  code128a: 'code128',
  code128b: 'code128',
  code128c: 'code128',
  code128sscc: 'sscc18',
  datamatrix: 'datamatrix',
  ean8: 'ean8',
  ean8add2: 'ean8',
  ean8add5: 'ean8',
  ean13: 'ean13',
  ean13add2: 'ean13',
  ean13add5: 'ean13',
  ean13pwcd: 'ean13',
  logmars: 'code39',
  maxicode: 'maxicode',
  upsmaxicode: 'maxicode',
  msi: 'msi',
  pdf417: 'pdf417',
  pdf417macro: 'pdf417',
  plessey: 'plessey',
  postauscust2: 'auspost',
  postauscust3: 'auspost',
  postausreplypaid: 'auspost',
  postausstd: 'auspost',
  postukrm4scc: 'royalmail',
  postus5zip: 'postnet',
  postusdpbc: 'postnet',
  postusstandard: 'postnet',
  postusimb: 'onecode',
  qrcode: 'qrcode',
  rss14: 'databaromni',
  rss14expanded: 'databarexpanded',
  rss14limited: 'databarlimited',
  rss14stacked: 'databarstacked',
  rss14stackedomni: 'databarstackedomni',
  rss14truncated: 'databartruncated',
  telepen: 'telepen',
  ucc128: 'gs1-128',
  ucc128random: 'gs1-128',
  ucc128sscc: 'sscc18',
  upca: 'upca',
  upcaadd2: 'upca',
  upcaadd5: 'upca',
  upcapwcd: 'upca',
  upce: 'upce',
  upceadd2: 'upce',
  upceadd5: 'upce',
  upcean2: 'ean2',
  upcean5: 'ean5',
};

/** Kinds made of squares in a grid, square modules both ways. */
const SQUARE = new Set(['qrcode', 'datamatrix', 'azteccode']);

interface Matrix { pixs: number[]; pixx: number; pixy: number }
interface Bars { sbs: number[]; bhs?: number[]; bbs?: number[] }
interface Bwip {
  raw(options: Record<string, unknown>): (Matrix | Bars)[];
  toSVG(options: Record<string, unknown>): string;
}

let bwip: Promise<Bwip> | null = null;
function encoder(): Promise<Bwip> {
  bwip ??= import('bwip-js/browser').then((m) => (m as unknown as { default: Bwip }).default);
  return bwip;
}

/**
 * The text as the encoder takes it: one byte per character. Anything outside
 * Latin-1 is sent as UTF-8 bytes, which is what scanners expect of a modern form.
 */
function asBytes(text: string): string {
  if (!/[^\u0000-ÿ]/.test(text)) return text;
  return Array.from(new TextEncoder().encode(text), (b) => String.fromCharCode(b)).join('');
}

/** Where the barcode itself goes: the field less its margins and its caption. */
function barcodeBox(spec: BarcodeSpec, w: number, h: number) {
  const [top, right, bottom, left] = spec.margin;
  const box = { x: left, y: top, w: Math.max(0, w - left - right), h: Math.max(0, h - top - bottom) };
  let caption: { x: number; y: number; w: number; h: number } | null = null;
  const c = spec.caption;
  if (c) {
    const across = c.placement === 'left' || c.placement === 'right';
    const room = c.reserve >= 0 ? c.reserve : across ? Math.min(box.w / 3, c.text.length * c.size * 0.55) : c.size * 1.4;
    if (c.placement === 'top') { caption = { ...box, h: room }; box.y += room; box.h -= room; }
    else if (c.placement === 'bottom') { caption = { ...box, y: box.y + box.h - room, h: room }; box.h -= room; }
    else if (c.placement === 'right') { caption = { ...box, x: box.x + box.w - room, w: room }; box.w -= room; }
    else if (c.placement === 'left') { caption = { ...box, w: room }; box.x += room; box.w -= room; }
    box.w = Math.max(0, box.w);
    box.h = Math.max(0, box.h);
  }
  return { box, caption };
}

function el<K extends keyof SVGElementTagNameMap>(name: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

/** Text in a box: a caption, or a 1D barcode's human-readable line. */
function textIn(text: string, x: number, y: number, w: number, h: number, size: number, anchor = 'middle'): SVGTextElement {
  const fit = Math.min(size, h * 0.9);
  const node = el('text', {
    x: anchor === 'middle' ? x + w / 2 : x,
    y: y + h / 2,
    'font-size': fit,
    'font-family': 'Helvetica, Arial, sans-serif',
    'text-anchor': anchor,
    'dominant-baseline': 'central',
    fill: '#000',
  });
  node.textContent = text;
  return node;
}

/** The dark squares as one path, each `mw` × `mh` points, the top left at (x, y). */
function matrixPath(m: Matrix, x: number, y: number, mw: number, mh: number): SVGPathElement {
  const parts: string[] = [];
  for (let row = 0; row < m.pixy; row++) {
    // runs of dark modules along the row, as one rectangle each
    let col = 0;
    while (col < m.pixx) {
      if (!m.pixs[row * m.pixx + col]) { col++; continue; }
      const start = col;
      while (col < m.pixx && m.pixs[row * m.pixx + col]) col++;
      parts.push(`M${r(x + start * mw)} ${r(y + row * mh)}h${r((col - start) * mw)}v${r(mh)}h${r(-(col - start) * mw)}z`);
    }
  }
  return el('path', { d: parts.join(''), fill: '#000', 'shape-rendering': 'crispEdges' });
}

const r = (n: number) => Math.round(n * 1000) / 1000;

/** The options for the encoder that come from the form's settings. */
function optionsFor(bcid: string, spec: BarcodeSpec, box: { w: number }): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  const ec = spec.errorCorrectionLevel;
  if (bcid === 'pdf417') {
    // each row drawn once, at the form's module height
    o.rowmult = 1;
    if (ec >= 0) o.eclevel = Math.min(8, ec);
    // as many columns as fit the field, as Acrobat does when the form doesn't say
    if (spec.dataColumnCount > 0) o.columns = Math.min(30, spec.dataColumnCount);
    else if (spec.moduleWidth > 0) o.columns = Math.max(1, Math.min(30, Math.floor((box.w / spec.moduleWidth - 69) / 17)));
    if (spec.dataRowCount > 0) o.rows = Math.min(90, Math.max(3, spec.dataRowCount));
  } else if (bcid === 'qrcode' && ec >= 0) {
    o.eclevel = ['L', 'M', 'Q', 'H'][Math.min(3, ec)];
  } else if (bcid === 'azteccode' && ec > 0) {
    o.eclevel = Math.min(90, ec);
  }
  return o;
}

/** The encoding, or null when the value can't go in this kind of barcode (letters in an EAN, say). */
function encode(bwipjs: Bwip, bcid: string, text: string, options: Record<string, unknown>): Matrix | Bars | null {
  try {
    return bwipjs.raw({ bcid, text, ...options })[0] ?? null;
  } catch {
    if (!('columns' in options || 'rows' in options)) return null;
    // a size the form asked for that the value doesn't fit: let the encoder choose
    const rest = { ...options };
    delete rest.columns;
    delete rest.rows;
    try {
      return bwipjs.raw({ bcid, text, ...rest })[0] ?? null;
    } catch {
      return null;
    }
  }
}

/**
 * The barcode for `value` as an SVG `w` × `h` points (the field's size), or
 * null when there's nothing to draw: no value, a kind InkLeaf doesn't know,
 * or a value that kind of barcode can't hold.
 */
export async function barcodeSvg(spec: BarcodeSpec, value: string | null, w: number, h: number): Promise<SVGSVGElement | null> {
  const bcid = ENCODERS[spec.type.toLowerCase()];
  if (!bcid || !w || !h) return null;
  // styled inline: it's also printed into the regular PDF, without InkLeaf's stylesheet
  const svg = el('svg', {
    viewBox: `0 0 ${r(w)} ${r(h)}`,
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
    style: 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;overflow:visible',
  });
  svg.classList.add('xfa-barcode');
  const { box, caption } = barcodeBox(spec, w, h);
  if (caption && spec.caption) {
    const anchor = spec.caption.placement === 'left' || spec.caption.placement === 'right' ? 'start' : 'middle';
    svg.append(textIn(spec.caption.text, caption.x, caption.y, caption.w, caption.h, spec.caption.size, anchor));
  }
  if (value === null || value === '' || box.w <= 0 || box.h <= 0) return caption ? svg : null;

  const bwipjs = await encoder();
  const text = asBytes(value);

  if (bcid === 'maxicode') {
    // a grid of hexagons around a bullseye, always about an inch across: the
    // encoder's own drawing, placed in the field
    let drawn: string;
    try {
      drawn = bwipjs.toSVG({ bcid, text });
    } catch {
      return caption ? svg : null;
    }
    const side = Math.min(box.w, box.h, 72 * 1.2);
    svg.append(el('image', {
      href: `data:image/svg+xml;base64,${btoa(drawn)}`,
      x: r(box.x + (box.w - side) / 2), y: r(box.y + (box.h - side) / 2), width: r(side), height: r(side),
      preserveAspectRatio: 'xMidYMid meet',
    }));
    return svg;
  }

  const code = encode(bwipjs, bcid, text, optionsFor(bcid, spec, box));
  if (!code) return caption ? svg : null;

  if ('pixs' in code && code.pixx && code.pixy) {
    // a 2D barcode (or a stacked one): rows and columns of squares
    let mw = spec.moduleWidth || 1;
    let mh = bcid === 'pdf417' ? spec.moduleHeight || mw * 2 : mw;
    if (SQUARE.has(bcid)) mh = mw;
    // too big for the field at the asked-for size: smaller, keeping its shape
    const shrink = Math.min(1, box.w / (code.pixx * mw), box.h / (code.pixy * mh));
    mw *= shrink;
    mh *= shrink;
    const bw = code.pixx * mw, bh = code.pixy * mh;
    svg.append(matrixPath(code, box.x + (box.w - bw) / 2, box.y + (box.h - bh) / 2, mw, mh));
    return svg;
  }

  // a 1D barcode: bars and spaces, widths in modules, starting with a bar
  const bars = code as Bars;
  const modules = bars.sbs.reduce((a, b) => a + b, 0);
  if (!modules) return caption ? svg : null;
  const mw = Math.min(spec.moduleWidth || 1, box.w / modules);
  const showText = spec.textLocation !== 'none' && !/^(auspost|royalmail|postnet|onecode)$/.test(bcid);
  const textH = showText ? Math.min(10, box.h * 0.25) : 0;
  const above = spec.textLocation.startsWith('above');
  const barTop = box.y + (above ? textH : 0);
  const barH = Math.max(0, box.h - textH);
  // postal codes have bars of different heights: bhs is each bar's height, bbs where it starts from the bottom
  const tallest = Math.max(...bars.sbs.map((_, i) => (bars.bbs?.[i] ?? 0) + (bars.bhs?.[i] ?? 1)));
  const start = box.x + (box.w - modules * mw) / 2;
  const parts: string[] = [];
  let x = start;
  bars.sbs.forEach((width, i) => {
    const bar = i % 2 === 0;
    const k = i >> 1;
    if (bar && width > 0) {
      const height = ((bars.bhs?.[k] ?? 1) / tallest) * barH;
      const bottom = ((bars.bbs?.[k] ?? 0) / tallest) * barH;
      parts.push(`M${r(x)} ${r(barTop + barH - bottom - height)}h${r(width * mw)}v${r(height)}h${r(-width * mw)}z`);
    }
    x += width * mw;
  });
  svg.append(el('path', { d: parts.join(''), fill: '#000', 'shape-rendering': 'crispEdges' }));
  if (showText && textH > 0) {
    svg.append(textIn(value, start, above ? box.y : barTop + barH, modules * mw, textH, textH));
  }
  return svg;
}

/** A field's size in points as pdf.js laid it out (its style is in CSS pixels, one per point). */
export function fieldSize(field: HTMLElement): { w: number; h: number } {
  const w = parseFloat(field.style.width) || field.offsetWidth;
  const h = parseFloat(field.style.height) || field.offsetHeight;
  return { w, h };
}

/**
 * Draws a barcode field's barcode into the field pdf.js drew empty. The
 * latest call wins: a value that changes while an older one is still being
 * drawn doesn't leave the older barcode behind.
 */
export async function paintBarcode(field: HTMLElement, spec: BarcodeSpec, value: string | null): Promise<void> {
  const key = JSON.stringify([value]);
  if (field.dataset.inkleafBarcode === key) return;
  field.dataset.inkleafBarcode = key;
  const { w, h } = fieldSize(field);
  const svg = await barcodeSvg(spec, value, w, h).catch((err) => {
    console.warn('barcode:', err);
    return null;
  });
  if (field.dataset.inkleafBarcode !== key) return;
  field.querySelector(':scope > svg.xfa-barcode')?.remove();
  if (svg) field.append(svg);
}
