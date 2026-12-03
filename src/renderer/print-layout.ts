// SPDX-License-Identifier: GPL-3.0-or-later
// How pages go onto paper when printing: the scale, how many pages to a
// sheet and in which order, booklets, margins, the paper and which way up it
// is. With the usual settings nothing is laid out here at all: each page is
// printed on its own sheet, fitted to the paper, as before.
//
// Pages are drawn from their print pictures (print.ts), so what the preview
// shows is exactly what's printed, toner saving included.

import { parseRanges } from './page-tools';

export type Paper = 'auto' | 'A4' | 'Letter' | 'Legal' | 'A3' | 'A5' | 'Tabloid';
export type Orientation = 'auto' | 'portrait' | 'landscape';
export type PerSheet = 1 | 2 | 4 | 6 | 9 | 16;
export type Scale = 'fit' | 'shrink' | 'actual' | 'custom';
export type Margins = 'default' | 'none' | 'minimum' | 'custom';

export interface PrintSettings {
  paper: Paper;
  orientation: Orientation;
  perSheet: PerSheet;
  /** Across then down ("rows"), or down then across ("columns"). */
  order: 'rows' | 'columns';
  /** A thin line around each page. */
  border: boolean;
  /** Pages ordered and two to a side, to print on both sides and fold. */
  booklet: boolean;
  scale: Scale;
  /** For a custom scale. */
  percent: number;
  /** The pages the scale is for ("1-3, 7"), counted in the document; empty for all. Others fit. */
  scaleOnly: string;
  margins: Margins;
  /** Custom margins, in millimetres. */
  custom: { top: number; right: number; bottom: number; left: number };
}

export const DEFAULT_SETTINGS: PrintSettings = {
  paper: 'auto',
  orientation: 'auto',
  perSheet: 1,
  order: 'rows',
  border: false,
  booklet: false,
  scale: 'fit',
  percent: 100,
  scaleOnly: '',
  margins: 'default',
  custom: { top: 10, right: 10, bottom: 10, left: 10 },
};

/** Paper sizes, portrait, in millimetres. */
export const PAPER_MM: Record<Exclude<Paper, 'auto'>, [number, number]> = {
  A4: [210, 297],
  Letter: [215.9, 279.4],
  Legal: [215.9, 355.6],
  A3: [297, 420],
  A5: [148, 210],
  Tabloid: [279.4, 431.8],
};

/** Where Letter is the usual paper, by the region in the language setting. */
const LETTER_REGIONS = new Set(['US', 'CA', 'MX', 'PH', 'CL', 'CO', 'VE', 'GT', 'CR', 'PR', 'DO', 'PA', 'SV', 'NI', 'HN']);

export function localPaper(language = typeof navigator !== 'undefined' ? navigator.language : 'en-GB'): Exclude<Paper, 'auto'> {
  const region = /[-_]([A-Za-z]{2})\b/.exec(language)?.[1]?.toUpperCase();
  return region && LETTER_REGIONS.has(region) ? 'Letter' : 'A4';
}

/** Letter-sized countries think in inches. */
export const usesInches = (paper: Exclude<Paper, 'auto'>) => paper === 'Letter' || paper === 'Legal' || paper === 'Tabloid';

/** The usual settings: each page on its own sheet, fitted, as InkLeaf has always printed. */
export function isPlain(s: PrintSettings): boolean {
  return s.paper === 'auto' && s.orientation === 'auto' && s.perSheet === 1 && !s.booklet && !s.border
    && s.scale === 'fit' && (s.margins === 'default' || s.margins === 'none');
}

/** Columns and rows for so many pages on a sheet that's landscape or not. */
export function gridFor(perSheet: PerSheet, landscape: boolean): { cols: number; rows: number } {
  const wide: Record<PerSheet, [number, number]> = { 1: [1, 1], 2: [2, 1], 4: [2, 2], 6: [3, 2], 9: [3, 3], 16: [4, 4] };
  const [a, b] = wide[perSheet];
  return landscape ? { cols: a, rows: b } : { cols: b, rows: a };
}

/**
 * The order pages go on the sides of a booklet: each sheet has a front and a
 * back, two pages on each, so that folded in the middle they read in order.
 * Blank pages (null) fill it out to a multiple of four.
 */
export function bookletSides(pages: number[]): (number | null)[][] {
  const padded: (number | null)[] = [...pages];
  while (padded.length % 4) padded.push(null);
  const n = padded.length;
  const sides: (number | null)[][] = [];
  for (let k = 0; k < n / 2; k += 2) {
    sides.push([padded[n - 1 - k], padded[k]]);
    sides.push([padded[k + 1], padded[n - 2 - k]]);
  }
  return sides;
}

export interface SheetPlan {
  /** The paper as it's printed, in millimetres (already turned for landscape). */
  paper: { w: number; h: number; name: Exclude<Paper, 'auto'>; landscape: boolean };
  cols: number;
  rows: number;
  /** Each sheet (side), its pages in grid order: a page index, or null for an empty place. */
  sheets: (number | null)[][];
  /** Margins round the sheet and the gap between pages, in millimetres. */
  margin: { top: number; right: number; bottom: number; left: number };
  gap: number;
}

/**
 * Lays the chosen pages out on sheets. `sizes` is each page's size in
 * points, to tell portrait from landscape.
 */
export function planSheets(pages: number[], s: PrintSettings, sizes: { w: number; h: number }[], language?: string): SheetPlan {
  const name = s.paper === 'auto' ? localPaper(language) : s.paper;
  const perSheet: PerSheet = s.booklet ? 2 : s.perSheet;
  // which way up: as most of the pages are, turned for two or six side by side
  let landscape: boolean;
  if (s.orientation !== 'auto') landscape = s.orientation === 'landscape';
  else {
    const wide = pages.filter((i) => sizes[i] && sizes[i].w > sizes[i].h).length;
    const pagesLandscape = wide * 2 > pages.length;
    landscape = perSheet === 2 || perSheet === 6 ? !pagesLandscape : pagesLandscape;
  }
  const [pw, ph] = PAPER_MM[name];
  const paper = { w: landscape ? ph : pw, h: landscape ? pw : ph, name, landscape };
  const { cols, rows } = gridFor(perSheet, landscape);

  let sheets: (number | null)[][];
  if (s.booklet) sheets = bookletSides(pages);
  else {
    sheets = [];
    for (let i = 0; i < pages.length; i += perSheet) {
      const group: (number | null)[] = pages.slice(i, i + perSheet);
      while (group.length < perSheet) group.push(null);
      // "columns": the group fills down each column first
      if (s.order === 'columns' && perSheet > 1) {
        const byColumn: (number | null)[] = new Array(perSheet).fill(null);
        group.forEach((p, k) => { byColumn[(k % rows) * cols + Math.floor(k / rows)] = p; });
        sheets.push(byColumn);
      } else sheets.push(group);
    }
  }

  const several = perSheet > 1;
  const even = (mm: number) => ({ top: mm, right: mm, bottom: mm, left: mm });
  const margin = s.margins === 'custom' ? { ...s.custom }
    : s.margins === 'none' ? even(0)
      : s.margins === 'minimum' ? even(4.2)
        : even(several ? 6.35 : 0);
  return { paper, cols, rows, sheets, margin, gap: several && !s.booklet ? 3 : 0 };
}

/** The pages (zero-based) a custom scale is for, or null for all of them. */
export function scaledPages(s: PrintSettings, total: number): Set<number> | null {
  if (!s.scaleOnly.trim()) return null;
  const parsed = parseRanges(s.scaleOnly, total);
  return typeof parsed === 'string' ? null : new Set(parsed.flat());
}

/** How much to scale a page that's `w` × `h` into a place `cw` × `ch` (same units). */
export function scaleFor(s: PrintSettings, page: number, only: Set<number> | null, w: number, h: number, cw: number, ch: number): number {
  const fit = Math.min(cw / w, ch / h);
  const mode = only && !only.has(page) ? 'fit' : s.scale;
  if (mode === 'shrink') return Math.min(1, fit);
  if (mode === 'actual') return 1;
  if (mode === 'custom') return Math.max(0.1, Math.min(4, s.percent / 100));
  return fit;
}

export interface PagePicture {
  /** The page drawn at print resolution. */
  image: CanvasImageSource;
  /** Its own size, in pixels of that picture. */
  px: { w: number; h: number };
  /** Its size on paper, in points. */
  pt: { w: number; h: number };
}

/**
 * Draws one sheet of `plan` onto a canvas `dpi` dots per inch. `picture`
 * gives a page's picture (null leaves the place empty).
 */
export function drawSheet(
  canvas: HTMLCanvasElement,
  plan: SheetPlan,
  sheet: (number | null)[],
  s: PrintSettings,
  only: Set<number> | null,
  dpi: number,
  picture: (page: number) => PagePicture | null,
): void {
  const mm = (v: number) => (v / 25.4) * dpi;
  canvas.width = Math.round(mm(plan.paper.w));
  canvas.height = Math.round(mm(plan.paper.h));
  const ctx = canvas.getContext('2d', { alpha: false })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  const m = plan.margin;
  const areaX = mm(m.left), areaY = mm(m.top);
  const areaW = Math.max(1, canvas.width - mm(m.left) - mm(m.right));
  const areaH = Math.max(1, canvas.height - mm(m.top) - mm(m.bottom));
  const gap = mm(plan.gap);
  const cellW = (areaW - gap * (plan.cols - 1)) / plan.cols;
  const cellH = (areaH - gap * (plan.rows - 1)) / plan.rows;
  sheet.forEach((page, k) => {
    if (page === null) return;
    const pic = picture(page);
    if (!pic) return;
    const col = k % plan.cols, row = Math.floor(k / plan.cols);
    const cx = areaX + col * (cellW + gap), cy = areaY + row * (cellH + gap);
    // the page's own size on paper, in pixels of this sheet
    const natW = (pic.pt.w / 72) * dpi, natH = (pic.pt.h / 72) * dpi;
    const k2 = scaleFor(s, page, only, natW, natH, cellW, cellH);
    const w = natW * k2, hgt = natH * k2;
    // in a booklet the two pages meet at the fold; otherwise centred in their place
    const x = plan.cols === 2 && s.booklet ? (col === 0 ? cx + cellW - w : cx) : cx + (cellW - w) / 2;
    const y = cy + (cellH - hgt) / 2;
    ctx.save();
    ctx.beginPath();
    ctx.rect(cx, cy, cellW, cellH);
    ctx.clip();
    ctx.drawImage(pic.image, 0, 0, pic.px.w, pic.px.h, x, y, w, hgt);
    if (s.border) {
      ctx.strokeStyle = '#4a4a4a';
      ctx.lineWidth = Math.max(1, mm(0.25));
      ctx.strokeRect(Math.max(x, cx), Math.max(y, cy), Math.min(w, cellW), Math.min(hgt, cellH));
    }
    ctx.restore();
  });
}

/** Which pages a sheet shows, for its caption: "3", "1–4", "8, 1". */
export function sheetCaption(sheet: (number | null)[]): string {
  const pages = sheet.filter((p): p is number => p !== null).map((p) => p + 1);
  if (!pages.length) return '–';
  const sorted = [...pages].sort((a, b) => a - b);
  const runs = sorted.every((p, i) => i === 0 || p === sorted[i - 1] + 1) && pages.every((p, i) => i === 0 || p > pages[i - 1]);
  return runs && pages.length > 1 ? `${pages[0]}–${pages[pages.length - 1]}` : pages.join(', ');
}

// --- remembered for each document -------------------------------------------------------

const KEY = 'inkleaf.printSettings';
const KEEP = 200;

type Stored = Record<string, { s: Partial<PrintSettings>; at: number }>;

function load(): Stored {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Stored;
  } catch {
    return {};
  }
}

const keysFor = (path: string | null, fingerprint: string | null) =>
  [path ? `path:${path}` : null, fingerprint ? `id:${fingerprint}` : null].filter((k): k is string => !!k);

/** The settings last printed with for this document, or the usual ones. */
export function rememberedSettings(path: string | null, fingerprint: string | null): PrintSettings {
  const stored = load();
  const found = keysFor(path, fingerprint).map((k) => stored[k]).filter(Boolean).sort((a, b) => b.at - a.at)[0];
  return { ...DEFAULT_SETTINGS, ...(found?.s ?? {}), custom: { ...DEFAULT_SETTINGS.custom, ...(found?.s?.custom ?? {}) } };
}

/** Remembers the settings for this document; the usual settings just forget it. */
export function rememberSettings(path: string | null, fingerprint: string | null, s: PrintSettings) {
  const keys = keysFor(path, fingerprint);
  if (!keys.length) return;
  const stored = load();
  // the pages a scale is for belong to one printout, not to the document
  const keep: Partial<PrintSettings> = { ...s, scaleOnly: '' };
  for (const key of keys) {
    if (isPlain(s) && s.margins === 'default') delete stored[key];
    else stored[key] = { s: keep, at: Date.now() };
  }
  const kept = Object.entries(stored).sort((a, b) => b[1].at - a[1].at).slice(0, KEEP * 2);
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // storage full or switched off: it just won't be remembered
  }
}
