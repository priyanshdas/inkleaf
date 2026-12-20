// SPDX-License-Identifier: GPL-3.0-or-later
// Reading a document's headings, so a bookmark tree can be built from what is
// actually on the pages.
//
// A PDF records where each piece of text is drawn, not what it means. So this
// rebuilds the meaning: a line set larger than the body, or in a heavier face,
// or carrying a number that climbs as the document goes on, short and standing
// alone, is offered as a heading. Nothing here writes anything: the caller
// shows the list for review first (see bookmark-review.ts).
//
// The reading is in two parts on purpose. readDocument() is the expensive half
// (a page's text, its columns, its lines) and runs once; classify() is pure and
// cheap, so the review sheet can re-run it whenever a setting changes.

import type { EditorDoc } from './document';
import { downThePage, newId } from './geometry';
import type { PDFPageProxy } from './pdf';
import type { OutlineItem, PageRef } from './types';

export interface Piece {
  str: string;
  x: number;
  y: number;
  size: number;
  width: number;
  /** The font's resource key inside the page, e.g. "g_d0_f2". Not its name:
   *  pdf.js stopped reporting names, but the key still tells faces apart. */
  font: string;
}

/** One line of one column, with everything the classifier needs about it. */
export interface ScanLine {
  text: string;
  /** Index into doc.pages. */
  page: number;
  pageId: string;
  /** How far down its page it sits, 0 at the top. */
  down: number;
  x0: number;
  x1: number;
  size: number;
  /** The font resource carrying most of the line. */
  font: string;
  rtl: boolean;
  /** There is more text after it on the same baseline, at its size or larger. */
  continues: boolean;
  /** Which column of the page it is in, 0 first: reading order, not left to right. */
  col: number;
  /** The space above and below it, in multiples of its own size: a heading has more than prose. */
  gapAbove: number;
  gapBelow: number;
  /** The line above or below it is set the same way, at the space of ordinary
   *  leading: it is the middle of a paragraph, not a heading. */
  proseAbove: boolean;
  proseBelow: boolean;
  /** How many lines of text it holds: a title wrapped over three lines is one. */
  lines: number;
  /** Width of the column it sits in, for the "short line" test. */
  columnWidth: number;
  /** The first line of its column on its page. */
  firstInColumn: boolean;
  /** Nothing else is on the page. */
  aloneOnPage: boolean;
  /** In the top or bottom margin band, where running heads and page numbers live. */
  band: 'top' | 'bottom' | null;
}

export type HeadingReason = 'size' | 'weight' | 'numbering' | 'alone' | 'top';

export interface HeadingCandidate {
  id: string;
  title: string;
  /** Index into doc.pages. */
  page: number;
  pageId: string;
  down: number;
  /** 1 for a chapter, 2 for a section inside it, and so on. */
  level: number;
  /** 0 to 1: how sure the reading is. Below CHECKED_AT the sheet leaves it unticked. */
  score: number;
  reasons: HeadingReason[];
  /** The number it starts with, as written, or null. */
  numbering: string | null;
  /** The title looks misread: shown marked, and not ticked by default. */
  doubt: boolean;
}

export interface ScanStats {
  pages: number;
  /** Pages with no text to read: scans, or pictures. */
  empty: number;
  lines: number;
}

/** The document as read: everything classify() needs, and nothing it doesn't. */
export interface DocRead {
  lines: ScanLine[];
  stats: ScanStats;
}

export interface ScanProgress {
  page: number;
  total: number;
  done: boolean;
}

/** Characters of Arabic, Hebrew and their presentation forms. */
const RTL_CHAR = /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F\u0750-\u077F\u08A0-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

/** A page with fewer characters than this has no text worth reading: it's a scan. */
const NO_TEXT = 20;

/** Text pieces on a page, upright only, with the font resource kept. */
async function readPieces(page: PDFPageProxy): Promise<Piece[]> {
  // drawing the page once is what makes pdf.js load the page's fonts at all
  await page.getOperatorList();
  const content = await page.getTextContent();
  const out: Piece[] = [];
  for (const item of content.items) {
    // pdf.js bridges gaps with space-only items as wide as the gap; the gap
    // itself is what tells words apart, so those are skipped
    if (!('str' in item) || !item.str.trim()) continue;
    const [a, b, , d, e, f] = item.transform as number[];
    if (Math.abs(b) > 0.01 * Math.abs(a)) continue; // turned text: not a heading we can read
    const size = Math.abs(d) || Math.abs(a);
    if (!size || !item.width) continue;
    out.push({ str: item.str, x: e, y: f, size, width: item.width, font: item.fontName });
  }
  return out;
}

/**
 * The page's columns: pieces split at the widest empty strip inside the text.
 * A two-column page drawn as one column would otherwise put a heading and the
 * text beside it on the same line ("2 Related Work to improve the robustness…").
 * Pieces that straddle the strip are kept together as their own group, so a
 * full-width title is not cut in half.
 */
export function columnsOf(pieces: readonly Piece[], width: number): { groups: Piece[][]; cut: number | null } {
  const whole = { groups: [[...pieces]], cut: null };
  if (pieces.length < 8) return whole;
  // The gutter is worked out from the body text alone. A figure's lettering and
  // a full-width title reach across it, and counting them would hide it.
  const counts = new Map<number, number>();
  for (const p of pieces) {
    const size = Math.round(p.size * 10) / 10;
    counts.set(size, (counts.get(size) ?? 0) + p.str.trim().length);
  }
  const median = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  const body = pieces.filter((p) => p.size >= median * 0.75 && p.size <= median * 1.35);
  const bins = new Uint32Array(Math.max(1, Math.ceil(width) + 1));
  let lo = Infinity, hi = -Infinity;
  for (const p of body) {
    lo = Math.min(lo, p.x);
    hi = Math.max(hi, p.x + p.width);
    const from = Math.max(0, Math.floor(p.x));
    const to = Math.min(bins.length - 1, Math.ceil(p.x + p.width));
    for (let x = from; x < to; x++) bins[x] += 1;
  }
  if (!Number.isFinite(lo) || hi <= lo) return whole;

  // The gutter is the emptiest strip through the middle of the text. Rarely
  // quite empty: a page with a full-width table or caption has a few pieces
  // reaching across it, and insisting on a blank strip would call the page one
  // column and run its two columns together.
  const from = Math.floor(lo + (hi - lo) * 0.25);
  const to = Math.ceil(lo + (hi - lo) * 0.75);
  let least = Infinity;
  for (let x = from; x <= to; x++) least = Math.min(least, bins[x]);
  if (least > Math.max(2, body.length * 0.06)) return whole;

  // the widest strip with that little in it
  let best = 0, bestAt = -1, run = 0;
  for (let x = from; x <= to; x++) {
    if (bins[x] <= least) {
      run++;
      if (run > best) { best = run; bestAt = x - run + 1; }
    } else run = 0;
  }
  // a gutter is a real gap: narrower runs are the spaces between words
  if (best < Math.max(6, width * 0.012)) return whole;

  const cut = bestAt + best / 2;
  const left: Piece[] = [], right: Piece[] = [], wide: Piece[] = [];
  for (const p of pieces) {
    if (p.x < cut - 1 && p.x + p.width > cut + 1) wide.push(p);
    else if (p.x + p.width / 2 < cut) left.push(p);
    else right.push(p);
  }
  const fewest = Math.max(4, pieces.length * 0.15);
  if (left.length < fewest || right.length < fewest) return whole;
  return { groups: wide.length ? [left, right, wide] : [left, right], cut };
}

/** A line's pieces, split where the size changes or a new word starts in a
 *  different face: a heading often shares its baseline with the first line of
 *  the paragraph it starts. A face change inside a word is not a split: Arabic
 *  letters of one word can come from different fonts. */
function segmentsOf(pieces: readonly Piece[]): Piece[][] {
  const sorted = [...pieces].sort((a, b) => a.x - b.x);
  const out: Piece[][] = [];
  let cur: Piece[] = [];
  let size = 0, font = '', end = 0;
  for (const p of sorted) {
    const gap = p.x - end;
    const newWord = gap > size * 0.15;
    if (cur.length && (Math.abs(p.size - size) > 0.5 || (p.font !== font && newWord))) {
      out.push(cur);
      cur = [];
    }
    if (!cur.length) { size = p.size; font = p.font; }
    cur.push(p);
    end = p.x + p.width;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Most common value, by count. */
function mode<T>(values: readonly T[]): T | undefined {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** True when most of the line is written in a right-to-left script. */
export function isRtl(pieces: readonly Piece[]): boolean {
  let rtl = 0, ltr = 0;
  for (const p of pieces) {
    for (const ch of p.str) {
      if (RTL_CHAR.test(ch)) rtl++;
      else if (/[A-Za-z]/.test(ch)) ltr++;
    }
  }
  return rtl > ltr;
}

/**
 * A line's words, left to right, for text drawn left to right.
 * Pieces are joined with a space where the gap between them is wide enough to
 * be one, which is what separates words in a PDF.
 */
function ltrText(pieces: readonly Piece[], size: number): string {
  let out = '';
  let end = -Infinity;
  let last = '';
  for (const p of pieces) {
    const gap = p.x - end;
    // a word gap, or a number running straight into the word after it
    if (out && (gap > size * 0.15 || (gap > 0 && /\p{N}$/u.test(last) && /^\p{L}/u.test(p.str)))) out += ' ';
    out += p.str;
    end = p.x + p.width;
    last = p.str;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * A line's words for text drawn right to left.
 *
 * Arabic arrives one of two ways. Word and Acrobat write the letters in reading
 * order; Chrome and Skia write them in the order they are painted (right to
 * left) and as the joined glyph shapes of U+FE70.., so joining pieces left to
 * right gives the line backwards and one letter at a time. Either way the fix
 * is the same shape: read the runs of one direction from the right, keep Latin
 * words and numbers in their own order, then let NFKC turn the glyph shapes
 * back into ordinary letters. Spaces come from the gaps, because a reversed
 * line has none of its own.
 */
export function rtlText(pieces: readonly Piece[], size: number): string {
  const direction = (s: string) => (RTL_CHAR.test(s) ? 'rtl' : 'ltr');
  const runs: { dir: 'rtl' | 'ltr'; items: Piece[] }[] = [];
  for (const p of pieces) {
    const dir = direction(p.str);
    const last = runs[runs.length - 1];
    if (last && last.dir === dir) last.items.push(p);
    else runs.push({ dir, items: [p] });
  }
  const parts: string[] = [];
  for (const run of [...runs].reverse()) {
    const items = run.dir === 'rtl' ? [...run.items].reverse() : run.items;
    let out = '';
    items.forEach((p, i) => {
      if (i > 0) {
        const prev = items[i - 1];
        const gap = run.dir === 'rtl' ? prev.x - (p.x + p.width) : p.x - (prev.x + prev.width);
        const touchesWord = /\p{N}$/u.test(prev.str) && /^\p{L}/u.test(p.str);
        if (gap > size * 0.15 || (gap > 0 && touchesWord)) out += ' ';
      }
      out += p.str;
    });
    if (out) parts.push(out);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim().normalize('NFKC');
}

/** A line's text, in reading order. */
export function lineText(pieces: readonly Piece[], size: number): string {
  return isRtl(pieces) ? rtlText(pieces, size) : ltrText(pieces, size);
}

/** One column's lines on a page, before the page-level facts are added. */
interface RawLine {
  text: string;
  pieces: Piece[];
  size: number;
  font: string;
  x0: number;
  x1: number;
  y: number;
  rtl: boolean;
  /** There is more text after it on the same baseline, at its size or larger. */
  continues: boolean;
  gapAbove: number;
  gapBelow: number;
  proseAbove: boolean;
  proseBelow: boolean;
}

/** Baseline lines of one column, each split where its style changes. */
function rawLines(column: readonly Piece[]): RawLine[] {
  const sorted = [...column].sort((a, b) => b.y - a.y || a.x - b.x);
  const baselines: Piece[][] = [];
  const sizes: number[] = [];
  for (const p of sorted) {
    const at = baselines.findIndex((line, i) => Math.abs(line[0].y - p.y) < Math.max(2, Math.min(sizes[i], p.size) * 0.5));
    if (at >= 0) {
      baselines[at].push(p);
      sizes[at] = Math.max(sizes[at], p.size);
    } else {
      baselines.push([p]);
      sizes.push(p.size);
    }
  }

  const out: RawLine[] = [];
  for (const pieces of baselines) {
    const rtl = isRtl(pieces);
    // A right-to-left line is never cut into segments: Arabic letters of one
    // word come from different fonts, and a cut would drop the rest of the word.
    // The line is read whole instead (rtlText puts its words in order).
    const segments = rtl ? [pieces] : segmentsOf(pieces);
    const first = segments[0];
    if (!first?.length) continue;
    const size = mode(first.map((p) => Math.round(p.size * 10) / 10)) ?? first[0].size;
    const rest = segments.slice(1).flat();
    const biggest = rest.length ? Math.max(...rest.map((p) => p.size)) : 0;
    const x0 = Math.min(...first.map((p) => p.x));
    const x1 = Math.max(...first.map((p) => p.x + p.width));
    out.push({
      text: lineText(first, size),
      pieces: first,
      size,
      font: mode(first.map((p) => p.font)) ?? first[0].font,
      x0,
      x1,
      y: first[0].y,
      rtl,
      continues: rest.length > 0 && biggest >= size - 0.5,
      gapAbove: 99,
      gapBelow: 99,
      proseAbove: false,
      proseBelow: false,
    });
  }
  // how much air there is around each line, and whether ordinary leading joins
  // it to the line above or below: that is what tells a heading from prose
  for (let i = 0; i < out.length; i++) {
    const row = out[i];
    const above = out[i - 1];
    const below = out[i + 1];
    row.gapAbove = above ? (above.y - row.y) / row.size : 99;
    row.gapBelow = below ? (row.y - below.y) / row.size : 99;
    const same = (other: RawLine) => Math.abs(other.size - row.size) < 0.6 && other.font === row.font;
    row.proseAbove = !!above && same(above) && row.gapAbove <= 1.5;
    row.proseBelow = !!below && same(below) && row.gapBelow <= 1.5;
  }
  return out;
}

/**
 * Reads every page of the document: its columns, its lines, and how each line
 * sits on its page. A page with no text (a scan, a picture) is counted and
 * left out, because there is nothing in it to read.
 */
export async function readDocument(
  doc: EditorDoc,
  progress?: (state: ScanProgress) => void,
  cancelled?: () => boolean,
): Promise<DocRead> {
  const pages = doc.pages;
  const total = pages.length;
  const perPage: ScanLine[][] = new Array(total);
  let empty = 0;
  let done = 0;
  progress?.({ page: 1, total, done: false });

  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, total) }, async () => {
    while (next < total) {
      const i = next++;
      if (cancelled?.()) return;
      const ref = pages[i];
      const lines = await readPageLines(doc, ref, i);
      if (!lines.length) empty++;
      perPage[i] = lines;
      done++;
      progress?.({ page: Math.min(done + 1, total), total, done: false });
    }
  }));

  const lines: ScanLine[] = [];
  let count = 0;
  for (const list of perPage) {
    if (!list) continue;
    for (const line of list) {
      lines.push(line);
      count++;
    }
  }
  progress?.({ page: total, total, done: true });
  return { lines, stats: { pages: total, empty, lines: count } };
}

/** One page's lines, with where each sits on the page. */
async function readPageLines(doc: EditorDoc, ref: PageRef, index: number): Promise<ScanLine[]> {
  const source = doc.sources.get(ref.src);
  if (!source) return [];
  let page: PDFPageProxy;
  try {
    page = await source.pdf.getPage(ref.index + 1);
  } catch {
    return [];
  }
  try {
    const pieces = await readPieces(page);
    const characters = pieces.reduce((sum, p) => sum + p.str.trim().length, 0);
    if (characters < NO_TEXT) return []; // a scan or a picture page

    const box = doc.viewBox(ref);
    const rotation = doc.displayRotation(ref);
    const { groups, cut } = columnsOf(pieces, box.x + box.w);
    const out: ScanLine[] = [];
    let onPage = 0;
    for (const column of groups) {
      const rows = rawLines(column);
      const span = rows.length ? Math.max(...rows.map((r) => r.x1)) - Math.min(...rows.map((r) => r.x0)) : box.w;
      onPage += rows.length;
      rows.forEach((row, at) => {
        // a heading points at where it starts: the left edge, or the right on
        // a right-to-left line
        const down = downThePage(box, rotation, row.rtl ? row.x1 : row.x0, row.y) ?? 0;
        // reading order: the first column is the left one, or the right one in a
        // right-to-left document; a full-width line belongs with the first
        const col = cut === null ? 0 : row.rtl ? (row.x1 > cut ? 0 : 1) : row.x0 < cut ? 0 : 1;
        out.push({
          text: row.text,
          page: index,
          pageId: ref.id,
          down,
          x0: row.x0,
          x1: row.x1,
          size: row.size,
          font: row.font,
          rtl: row.rtl,
          continues: row.continues,
          col,
          gapAbove: row.gapAbove,
          gapBelow: row.gapBelow,
          proseAbove: row.proseAbove,
          proseBelow: row.proseBelow,
          lines: 1,
          columnWidth: span,
          firstInColumn: at === 0,
          aloneOnPage: false,
          band: down < 0.12 ? 'top' : down > 0.88 ? 'bottom' : null,
        });
      });
    }
    for (const line of out) line.aloneOnPage = onPage === 1;
    return out;
  } finally {
    // what pdf.js kept for reading this page isn't needed again
    page.cleanup();
  }
}

/** Below this score the review sheet leaves a heading unticked. */
export const CHECKED_AT = 0.45;

interface Parsed {
  /** The number as it was written, for the sheet to show. */
  text: string;
  /** 1 for "3", 2 for "3.1", 3 for "3.1.2". */
  depth: number;
  kind: 'decimal' | 'roman' | 'letter' | 'word';
}

const ARABIC_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/g;

/** Arabic-Indic digits as ordinary ones, so "٣.٢" can be counted like "3.2". */
function asciiDigits(text: string): string {
  return text.replace(ARABIC_DIGITS, (d) => {
    const cp = d.codePointAt(0)!;
    return String(cp >= 0x06f0 ? cp - 0x06f0 : cp - 0x0660);
  });
}

/** Arabic with its vowel marks taken off, so "أولًا" and "أولا" match. */
const bare = (text: string) => text.normalize('NFKC').replace(/[\u064b-\u0652\u0670]/g, '');

/** The chapter and part words that number a heading without using a digit. */
const ARABIC_PARTS: { word: string; depth: number }[] = [
  { word: 'باب', depth: 1 }, { word: 'جزء', depth: 1 },
  { word: 'فصل', depth: 2 },
  { word: 'قسم', depth: 3 }, { word: 'مبحث', depth: 3 },
  { word: 'مقدمة', depth: 1 }, { word: 'خاتمة', depth: 1 }, { word: 'تمهيد', depth: 1 }, { word: 'ملحق', depth: 1 },
];

/**
 * The number a heading starts with, if it starts with one, and how deep that
 * number is. A number only counts when a word follows it: "12 768 12 3.99" is
 * a table row and "0 1 2 3 4 5" is an axis, and neither is a heading.
 */
export function numberingOf(text: string): Parsed | null {
  const ascii = asciiDigits(text);
  const decimal = /^(\d{1,2}(?:[.\u066b]\d{1,2}){0,3})[.)\u066b]?\s+(?=[\p{L}])/u.exec(ascii);
  if (decimal) {
    const parts = decimal[1].split(/[.\u066b]/).map(Number);
    // a chapter numbered 72, or a section 3.140, is a number that isn't a heading
    if (parts[0] >= 1 && parts[0] <= 40 && parts.every((n) => n <= 99)) {
      return { text: text.slice(0, decimal[0].trimEnd().length), depth: parts.length, kind: 'decimal' };
    }
    return null;
  }
  const roman = /^([IVXLC]{1,5})[.)]\s+(?=[\p{L}])/u.exec(text);
  if (roman) return { text: roman[1], depth: 1, kind: 'roman' };
  // the period is what makes "A. Something" a heading and "P E ( pos, 2 i )" not
  const letter = /^([A-Za-z])[.)]\s+(?=[\p{L}])/u.exec(text);
  if (letter) return { text: letter[1], depth: 1, kind: 'letter' };
  const words = bare(text);
  for (const part of ARABIC_PARTS) {
    if (new RegExp(`^(?:ال)?${part.word}(?:\\s|$|[\\u060c:])`).test(words)) {
      return { text: words.slice(0, words.indexOf(part.word) + part.word.length), depth: part.depth, kind: 'word' };
    }
  }
  if (/^(?:أولا|ثانيا|ثالثا|رابعا|خامسا|سادسا|سابعا|ثامنا|تاسعا|عاشرا)(?:\s|$|:)/u.test(words)) {
    return { text: words.split(/\s/)[0], depth: 2, kind: 'word' };
  }
  return null;
}

/** A line's words with its numbers flattened, so a page number matches itself. */
const patternOf = (text: string) => asciiDigits(text).toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();

/**
 * The lines that repeat on page after page and sit in the margin: running
 * heads, footers and page numbers. A line is only dropped where it actually
 * sits in a margin, so a chapter title that also runs across the top of its
 * pages keeps the one place it is really a heading.
 */
function runningHeads(lines: readonly ScanLine[], pages: number): Set<string> {
  const counts = new Map<string, { all: number; band: number }>();
  for (const line of lines) {
    const key = patternOf(line.text);
    if (!key) continue;
    const entry = counts.get(key) ?? { all: 0, band: 0 };
    entry.all++;
    if (line.band) entry.band++;
    counts.set(key, entry);
  }
  const least = Math.max(3, pages * 0.3);
  const out = new Set<string>();
  for (const [key, entry] of counts) {
    if (entry.all >= least && entry.band / entry.all >= 0.7) out.add(key);
  }
  return out;
}

/**
 * Whether a title looks like it was read wrong: two lines run together, or it
 * ends the way a sentence ends, which a heading rarely does. Such a row is
 * shown marked, and left unticked, so a wrong title cannot pass for a right one.
 */
function doubtful(title: string, lines: number): boolean {
  const text = title.trim();
  if (/[.\u060c,;:]$/.test(text)) return true;
  if (/\s{2,}/.test(title)) return true;
  return lines > 1 && text.length > 55;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
}

interface Found extends HeadingCandidate {
  parsed: Parsed | null;
  ratio: number;
  size: number;
  col: number;
}

/**
 * The headings in a document that has been read. Pure and cheap, so the sheet
 * can ask again without reading the pages twice. Everything that might be a
 * heading is returned with a score; the sheet decides what starts out ticked.
 */
export function classify(read: DocRead): HeadingCandidate[] {
  const lines = read.lines;
  if (!lines.length) return [];

  // the body of the document: the size, and the face, that carry the most words
  const sizes = new Map<number, number>();
  const faces = new Map<string, number>();
  for (const line of lines) {
    const size = Math.round(line.size * 10) / 10;
    sizes.set(size, (sizes.get(size) ?? 0) + line.text.length);
    faces.set(line.font, (faces.get(line.font) ?? 0) + line.text.length);
  }
  const body = [...sizes.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const bodyFont = [...faces.entries()].sort((a, b) => b[1] - a[1])[0][0];
  if (!body) return [];
  const running = runningHeads(lines, read.stats.pages);

  // Reading order, not left to right: the page, then the column, then down it.
  const ordered = [...lines].sort((a, b) => a.page - b.page || a.col - b.col || a.down - b.down);
  // A title wrapped over two or three lines is one heading, not three. Only
  // text larger than the body is joined, so a paragraph of body text can never
  // be swallowed into a heading.
  const blocks: ScanLine[] = [];
  for (const line of ordered) {
    const prev = blocks[blocks.length - 1];
    const joins = prev
      && prev.page === line.page && prev.col === line.col
      && prev.size >= body * 1.05
      && Math.abs(prev.size - line.size) < 0.6
      && prev.font === line.font
      && line.gapAbove <= 1.9
      && prev.lines < 4;
    if (joins) {
      prev.text = `${prev.text} ${line.text}`.trim();
      prev.x1 = Math.max(prev.x1, line.x1);
      prev.continues = line.continues;
      prev.gapBelow = line.gapBelow;
      prev.proseBelow = line.proseBelow;
      prev.lines += 1;
      continue;
    }
    blocks.push({ ...line });
  }

  const found: Found[] = [];
  const seen = new Set<string>();
  for (let at = 0; at < blocks.length; at++) {
    const line = blocks[at];
    // the line that follows it, in the same column of the same page
    const next = blocks[at + 1];
    const below = next && next.page === line.page && next.col === line.col ? next : null;
    const text = line.text;
    if (text.length < 2 || text.length > (line.lines > 1 ? 120 : 90)) continue;
    // a heading starts with a letter or a number, not with punctuation or a
    // bullet: that is a line of a list, or an email address in a title block
    if (!/^[\p{L}\p{N}]/u.test(text)) continue;
    // a price, a total or a figure ("Rs 320", "€ 12.50", "84.4%") is mostly
    // numbers: a heading is mostly words, even a numbered one
    if (!numberingOf(text) && (text.match(/\p{N}/gu)?.length ?? 0) > (text.match(/\p{L}/gu)?.length ?? 0)) continue;
    // a heading is never smaller than the body text
    if (line.size < body * 0.95) continue;

    const ratio = line.size / body;
    const otherFace = line.font !== bodyFont;
    const parsed = numberingOf(text);
    const bigger = ratio >= 1.08;
    const alone = line.aloneOnPage || (line.firstInColumn && line.band === 'top' && ratio >= 1.02);
    // A heading is a line of its own. One that a paragraph runs on from still
    // counts when the heading is larger than that paragraph, or when it carries
    // a number and the paragraph is set in the body's own face: "2.1 Approaches
    // works in this direction" is a heading, "Note: please read this" is not.
    if (line.continues && !(ratio >= 1.04 || (parsed && otherFace && text.length <= 60))) continue;
    // A heading does not sit inside a paragraph: ordinary leading to a line set
    // the same way means this line is prose. (Width alone will not do: a
    // section heading can fill its column, "2.1 Unsupervised Feature-based
    // Approaches" does.)
    // Prose running on below always disqualifies: a heading is followed by a
    // change of style. Prose above only disqualifies a line with no number,
    // because a numbered heading does follow the paragraph before it closely.
    if (line.proseBelow || (line.proseAbove && !(parsed && otherFace))) continue;
    // and it is not a running head
    if (line.band && running.has(patternOf(text))) continue;

    if (!bigger && !(otherFace && ratio >= 0.98) && !parsed && !alone) continue;
    // A change of face alone is weak: bold body text sits inside paragraphs and
    // figure labels are short. It needs the space above it that a heading has.
    if (!bigger && !parsed && line.gapAbove < 1.5 && !line.aloneOnPage) continue;
    // A heading introduces text set in the body's face. A short line in some
    // other face with another label under it is lettering inside a figure.
    if (!bigger && !parsed && !line.aloneOnPage && below?.font !== bodyFont) continue;

    let score = 0.3;
    if (ratio >= 1.5) score += 0.25;
    else if (ratio >= 1.15) score += 0.2;
    else if (ratio >= 1.08) score += 0.12;
    if (otherFace) score += 0.2;
    if (parsed) score += 0.15;
    if (line.aloneOnPage) score += 0.15;
    else if (line.firstInColumn && line.band === 'top') score += 0.05;
    // a number on its own, in the body's own face at the body's own size, is as
    // likely a sentence that starts with a number as it is a heading: it is
    // offered, but left unticked
    if (!bigger && !otherFace) score = Math.min(score, 0.4);
    // a change of face with no air below it is a label inside a figure as often
    // as it is a heading: offered, but left unticked
    if (!bigger && !parsed && line.gapBelow < 1.4 && !line.aloneOnPage) score = Math.min(score, 0.42);

    const reasons: HeadingReason[] = [];
    if (bigger) reasons.push('size');
    if (otherFace) reasons.push('weight');
    if (parsed) reasons.push('numbering');
    if (line.aloneOnPage) reasons.push('alone');
    else if (line.firstInColumn && line.band === 'top') reasons.push('top');

    // one heading per place on a page: the same text twice is one of them
    const key = `${line.pageId}|${Math.round(line.down * 400)}|${patternOf(text)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const title = text.replace(/^([\p{N}]+(?:[.\u066b][\p{N}]+)*)(?=\p{L})/u, '$1 ');
    found.push({
      id: newId('h'),
      title,
      page: line.page,
      pageId: line.pageId,
      down: line.down,
      level: 1,
      score: Math.min(1, score),
      reasons,
      numbering: parsed?.text ?? null,
      doubt: doubtful(title, line.lines),
      parsed,
      ratio,
      size: line.size,
      col: line.col,
    });
  }
  if (!found.length) return [];

  // the document's own ladder of levels: what size its chapter numbers are set
  // in, what size its section numbers are, and so on
  const byLevel = new Map<number, number[]>();
  for (const item of found) {
    if (!item.parsed) continue;
    const level = Math.min(4, Math.max(1, item.parsed.depth));
    const list = byLevel.get(level) ?? [];
    list.push(item.size);
    byLevel.set(level, list);
  }
  const ladder = [...byLevel.entries()].map(([level, list]) => ({ level, size: median(list) })).sort((a, b) => a.level - b.level);
  const distinct = [...new Set(found.map((f) => Math.round(f.size * 10) / 10))].sort((a, b) => b - a);

  for (const item of found) {
    if (item.parsed) {
      item.level = Math.min(4, Math.max(1, item.parsed.depth));
      continue;
    }
    if (ladder.length) {
      // an unnumbered heading sits at the level whose numbers are set in its size
      let best = ladder[0];
      for (const rung of ladder) if (Math.abs(rung.size - item.size) < Math.abs(best.size - item.size)) best = rung;
      item.level = Math.abs(best.size - item.size) <= 1.2 ? best.level
        : item.size > ladder[0].size ? 1
        : ladder[ladder.length - 1].level;
    } else {
      item.level = Math.min(3, Math.max(1, distinct.indexOf(Math.round(item.size * 10) / 10) + 1));
    }
  }

  found.sort((a, b) => a.page - b.page || a.col - b.col || a.down - b.down);
  // a level never goes more than one deeper than the heading above it: a
  // document whose first heading is numbered 2.1 still starts at the top
  let previous = 1;
  for (const item of found) {
    item.level = Math.max(1, Math.min(item.level, previous + 1));
    previous = item.level;
  }

  return found
    .filter((item) => item.score >= 0.35)
    .map(({ parsed: _parsed, ratio: _ratio, size: _size, col: _col, ...rest }) => rest);
}

/** The headings as a bookmark tree: each one inside the one above it until a shallower one starts. */
export function buildOutline(candidates: readonly HeadingCandidate[]): OutlineItem[] {
  const top: OutlineItem[] = [];
  const open: { level: number; item: OutlineItem }[] = [];
  for (const candidate of candidates) {
    const item: OutlineItem = { id: newId('bm'), title: candidate.title, pageId: candidate.pageId, down: candidate.down, children: [] };
    while (open.length && open[open.length - 1].level >= candidate.level) open.pop();
    if (open.length) open[open.length - 1].item.children.push(item);
    else top.push(item);
    open.push({ level: candidate.level, item });
  }
  return top;
}
