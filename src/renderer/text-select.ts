// SPDX-License-Identifier: GPL-3.0-or-later
// Selecting the PDF's own words with the Select tool. The words are laid
// out invisibly over each page (see PageView.layOutText). Left to itself the
// browser jumps to the end of the page as soon as the pointer leaves a word,
// and won't start a selection in the margin, so the drag is followed here
// instead: each end of the selection snaps to the word nearest the pointer.
// A drag can carry on from one page into the next, scrolling as it goes, and
// Ctrl+A picks the words of every page. Only the pages near the screen have
// their words laid out, so copying fetches the text of the pages in between
// from the PDF itself.

import { t } from '../shared/i18n';
import type { MarkupKind } from './types';
import { h, icon, toast } from './ui';

interface Spot { node: Node; offset: number }

/** How far above or below a line (in screen pixels) a press still starts selecting it. */
const NEAR = 6;

let anchor: Spot | null = null;
let layer: HTMLElement | null = null;
/** Where the pointer is while selecting, for scrolling on when it's held past the edge. */
let pointer: { x: number; y: number } | null = null;
let scrolling = 0;

/** Starts selecting if the press is on, or beside, a page's words. */
export function startTextSelect(e: PointerEvent): boolean {
  const page = (e.target as HTMLElement).closest('.page');
  const found = page?.querySelector<HTMLElement>('.page-text-layer');
  if (!found || !found.querySelector('span')) return false;
  // only on or level with a line of text: a press out in the empty part of
  // the page shouldn't grab words from somewhere else
  const spot = spotAt(found, e.clientX, e.clientY, false, NEAR);
  if (!spot) return false;
  anchor = spot;
  layer = found;
  pointer = { x: e.clientX, y: e.clientY };
  window.getSelection()?.collapse(spot.node, spot.offset);
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
  return true;
}

/** Double-click on a word selects the whole word. */
export function selectWordAt(e: MouseEvent): boolean {
  const page = (e.target as HTMLElement).closest('.page');
  const found = page?.querySelector<HTMLElement>('.page-text-layer');
  if (!found) return false;
  const spot = spotAt(found, e.clientX, e.clientY, true);
  if (!spot) return false;
  const text = spot.node.textContent ?? '';
  let a = spot.offset, b = spot.offset;
  while (a > 0 && WORD.test(text[a - 1])) a--;
  while (b < text.length && WORD.test(text[b])) b++;
  if (a === b) return false;
  window.getSelection()?.setBaseAndExtent(spot.node, a, spot.node, b);
  showCopyBar();
  return true;
}

/** The words selected on the pages, if any (as the browser sees them: see copyableText for all of them). */
export function pageTextSelection(): string {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return '';
  if (wholeDocument(selection)) return selection.toString() || ' ';
  const node = selection.anchorNode;
  const el = node instanceof Element ? node : node?.parentElement;
  return el?.closest('.page-text') ? selection.toString() : '';
}

/** The pages (#pages) when Ctrl+A has picked the words of all of them. */
function wholeDocument(selection: Selection): HTMLElement | null {
  if (!selection.rangeCount) return null;
  const r = selection.getRangeAt(0);
  const el = r.startContainer;
  return el === r.endContainer && el instanceof HTMLElement && el.classList.contains('pages')
    && r.startOffset === 0 && r.endOffset === el.childNodes.length ? el : null;
}

/**
 * Picks the words of every page in the document (Ctrl+A). Pages laid out
 * later, as you scroll to them, are part of it too.
 */
export function selectAllText(pages: HTMLElement) {
  hideCopyBar();
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(pages);
  selection.removeAllRanges();
  selection.addRange(range);
}

/** The text of a whole page, read from the PDF: set by the app. */
let wholePageText: ((pageId: string) => Promise<string>) | null = null;
export function onWholePageText(read: (pageId: string) => Promise<string>) {
  wholePageText = read;
}

/**
 * The selected words as they'll be copied, with a line break at the end of
 * each line and a blank line between pages. Pages that are picked whole are
 * read from the PDF, so the ones never scrolled to are there too.
 */
export async function copyableText(): Promise<string> {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !pageTextSelection()) return '';
  const range = selection.getRangeAt(0);
  const root = range.commonAncestorContainer;
  const pagesEl = (root instanceof Element ? root : root.parentElement)?.closest('.pages')
    ?? (root instanceof HTMLElement && root.classList.contains('pages') ? root : null);
  const pages = pagesEl ? [...pagesEl.querySelectorAll<HTMLElement>(':scope > .page')] : [];
  const parts: string[] = [];
  for (const page of pages) {
    if (!range.intersectsNode(page)) continue;
    const whole = document.createRange();
    whole.selectNodeContents(page);
    const all = range.compareBoundaryPoints(Range.START_TO_START, whole) <= 0 && range.compareBoundaryPoints(Range.END_TO_END, whole) >= 0;
    const words = page.querySelector<HTMLElement>('.page-text-layer');
    let text = '';
    if (all && wholePageText && page.dataset.pageId) text = await wholePageText(page.dataset.pageId).catch(() => '');
    else if (words) text = textIn(range, words);
    text = text.replace(/[ \t]+\n/g, '\n').trim();
    if (text) parts.push(text);
  }
  // not on the pages after all (shouldn't happen): what the browser has
  return parts.length ? parts.join('\n\n') : selection.toString();
}

/** The part of a page's words inside a range, with a line break for each of pdf.js's line ends. */
function textIn(range: Range, words: HTMLElement): string {
  let out = '';
  const walk = document.createTreeWalker(words, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    if (node instanceof HTMLBRElement) {
      out += '\n';
    } else if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? '';
      const from = node === range.startContainer ? range.startOffset : 0;
      const to = node === range.endContainer ? range.endOffset : text.length;
      out += text.slice(from, to);
    }
  }
  return out;
}

/** Copies the selected words; false if nothing could be copied. */
export async function copySelectedText(): Promise<boolean> {
  const words = await copyableText();
  if (!words) return false;
  try {
    await navigator.clipboard.writeText(words);
    return true;
  } catch {
    return false;
  }
}

export function clearPageText() {
  hideCopyBar();
  if (pageTextSelection()) window.getSelection()?.removeAllRanges();
}

// --- touch: press and hold on a word ----------------------------------------------------------------

/** How long a finger has to rest on a word before it's selected (ms). */
const HOLD = 450;
/** How far a finger can wander (px) and still count as resting. */
const STILL = 8;

/** The far end of the word picked by a hold, so dragging backwards keeps the whole word. */
let wordEnd: Spot | null = null;

/**
 * On a touch screen a drag scrolls, so selecting starts with a hold instead:
 * a finger resting on a word for a moment selects it, and moving it after
 * that stretches the selection. `began` is called when the hold takes, so
 * the caller can stop scrolling.
 */
export function holdToSelect(e: PointerEvent, began: () => void) {
  hideCopyBar();
  const page = (e.target as HTMLElement).closest('.page');
  const found = page?.querySelector<HTMLElement>('.page-text-layer');
  if (!found || !found.querySelector('span')) return;
  const id = e.pointerId;
  const x = e.clientX, y = e.clientY;
  let px = x, py = y;
  const stop = () => {
    clearTimeout(timer);
    window.removeEventListener('pointermove', wander);
    window.removeEventListener('pointerup', stop);
    window.removeEventListener('pointercancel', stop);
    window.removeEventListener('pointerdown', stop, true);
  };
  const wander = (m: PointerEvent) => {
    if (m.pointerId !== id) return;
    px = m.clientX;
    py = m.clientY;
    if (Math.hypot(px - x, py - y) > STILL) stop();
  };
  const timer = window.setTimeout(() => {
    stop();
    const word = wordAt(found, px, py);
    if (!word) return;
    began();
    navigator.vibrate?.(10);
    anchor = word.start;
    wordEnd = word.end;
    layer = found;
    window.getSelection()?.setBaseAndExtent(word.start.node, word.start.offset, word.end.node, word.end.offset);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  }, HOLD);
  window.addEventListener('pointermove', wander);
  window.addEventListener('pointerup', stop);
  window.addEventListener('pointercancel', stop);
  // a second finger means a pinch, not a hold
  window.addEventListener('pointerdown', stop, true);
}

/** The word at a point, or the nearest one on that line. */
function wordAt(found: HTMLElement, x: number, y: number): { start: Spot; end: Spot } | null {
  const spot = spotAt(found, x, y, false, NEAR * 2);
  if (!spot) return null;
  const text = spot.node.textContent ?? '';
  let a = spot.offset, b = spot.offset;
  while (a > 0 && WORD.test(text[a - 1])) a--;
  while (b < text.length && WORD.test(text[b])) b++;
  // between two words: take the one the finger is just after
  if (a === b) {
    while (a > 0 && !WORD.test(text[a - 1])) a--;
    b = a;
    while (a > 0 && WORD.test(text[a - 1])) a--;
  }
  if (a === b) return null;
  return { start: { node: spot.node, offset: a }, end: { node: spot.node, offset: b } };
}

const WORD = /[\p{L}\p{N}_'’-]/u;

/** Whether `a` comes before `b` in the page's text. */
function before(a: Spot, b: Spot): boolean {
  if (a.node === b.node) return a.offset < b.offset;
  return !!(a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING);
}

function move(e: PointerEvent) {
  if (!anchor || !layer) return;
  pointer = { x: e.clientX, y: e.clientY };
  follow();
  keepScrolling();
}

/** Moves the loose end of the selection to the words nearest the pointer, on whichever page it's over. */
function follow() {
  if (!anchor || !layer || !pointer) return;
  // over a page whose words aren't there yet, the selection waits for them
  const words = layerNear(layer, pointer.x, pointer.y);
  const spot = words && spotAt(words, pointer.x, pointer.y);
  if (!spot) return;
  const selection = window.getSelection();
  if (!wordEnd) {
    selection?.setBaseAndExtent(anchor.node, anchor.offset, spot.node, spot.offset);
    return;
  }
  // after a hold the held word always stays selected, whichever way the finger goes
  if (before(spot, anchor)) selection?.setBaseAndExtent(wordEnd.node, wordEnd.offset, spot.node, spot.offset);
  else if (before(spot, wordEnd)) selection?.setBaseAndExtent(anchor.node, anchor.offset, wordEnd.node, wordEnd.offset);
  else selection?.setBaseAndExtent(anchor.node, anchor.offset, spot.node, spot.offset);
}

/**
 * The words of the page the pointer is over or nearest, on the same set of
 * pages as `from`; null if that page's words aren't laid out yet (it's
 * about to be, as it comes on screen).
 */
function layerNear(from: HTMLElement, x: number, y: number): HTMLElement | null {
  const pagesEl = from.closest('.pages');
  if (!pagesEl) return null;
  let best: HTMLElement | null = null;
  let bestDistance = Infinity;
  for (const page of pagesEl.querySelectorAll<HTMLElement>(':scope > .page')) {
    const r = page.getBoundingClientRect();
    const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    const distance = dy * 10 + dx;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = page;
    }
    if (r.top > y + window.innerHeight) break;
  }
  const words = best?.querySelector<HTMLElement>('.page-text-layer');
  if (!words && best?.dataset.pageId) wordsWanted?.(best.dataset.pageId);
  return words?.querySelector('span') ? words : null;
}

/** Asks for a page's words to be laid out straight away: set by the app. */
let wordsWanted: ((pageId: string) => void) | null = null;
export function onWordsWanted(want: (pageId: string) => void) {
  wordsWanted = want;
}

/**
 * Held above or below the pages (or right by their edge), the selection
 * scrolls them along, faster the further out the pointer is.
 */
function keepScrolling() {
  if (scrolling || !layer) return;
  const step = () => {
    scrolling = 0;
    const scroller = layer?.closest<HTMLElement>('.viewport');
    if (!anchor || !pointer || !scroller) return;
    const box = scroller.getBoundingClientRect();
    const EDGE = 28;
    const over = pointer.y < box.top + EDGE ? pointer.y - (box.top + EDGE)
      : pointer.y > box.bottom - EDGE ? pointer.y - (box.bottom - EDGE) : 0;
    if (!over) return;
    const before = scroller.scrollTop;
    scroller.scrollTop += Math.sign(over) * Math.min(40, 4 + Math.abs(over) * 0.5);
    if (scroller.scrollTop === before) return; // at the very top or bottom
    follow();
    scrolling = requestAnimationFrame(step);
  };
  scrolling = requestAnimationFrame(step);
}

function end() {
  cancelAnimationFrame(scrolling);
  scrolling = 0;
  pointer = null;
  anchor = null;
  wordEnd = null;
  layer = null;
  window.removeEventListener('pointermove', move);
  window.removeEventListener('pointerup', end);
  window.removeEventListener('pointercancel', end);
  if (!pageTextSelection()) return;
  // a text tool (Highlight) marks the words straight away; otherwise offer what can be done with them
  if (selectedHook?.()) return;
  showCopyBar();
}

// --- marking the selected words --------------------------------------------------------------------

/** One page's selected words, as boxes on the screen: one for each line. */
export interface SelectedLines {
  page: HTMLElement;
  lines: DOMRect[];
}

/**
 * Where the selected words are, page by page, as screen boxes with the bits
 * of each line joined into one box. Empty if no words on a page are selected.
 */
export function selectedLines(): SelectedLines[] {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !pageTextSelection()) return [];
  const byPage = new Map<HTMLElement, DOMRect[]>();
  for (let i = 0; i < selection.rangeCount; i++) {
    for (const r of selection.getRangeAt(i).getClientRects()) {
      if (r.width < 1 || r.height < 1) continue;
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest<HTMLElement>('.page')
        ?? pageOfRange(selection.getRangeAt(i));
      if (!el) continue;
      const list = byPage.get(el) ?? [];
      list.push(r);
      byPage.set(el, list);
    }
  }
  return [...byPage].map(([page, rects]) => ({ page, lines: joinLines(rects) }));
}

function pageOfRange(range: Range): HTMLElement | null {
  const node = range.startContainer;
  return (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('.page') ?? null;
}

/** Joins boxes that sit on the same line (they share most of their height) into one box per line. */
function joinLines(rects: DOMRect[]): DOMRect[] {
  const lines: DOMRect[] = [];
  for (const r of [...rects].sort((a, b) => a.top - b.top || a.left - b.left)) {
    const same = lines.findIndex((l) => {
      const overlap = Math.min(l.bottom, r.bottom) - Math.max(l.top, r.top);
      return overlap > Math.min(l.height, r.height) * 0.5;
    });
    if (same < 0) {
      lines.push(DOMRect.fromRect(r));
      continue;
    }
    const l = lines[same];
    const left = Math.min(l.left, r.left), top = Math.min(l.top, r.top);
    lines[same] = new DOMRect(left, top, Math.max(l.right, r.right) - left, Math.max(l.bottom, r.bottom) - top);
  }
  return lines;
}

/** Marks the selected words: set by the editor (see Editor.markSelectedText). */
let markHook: ((kind: MarkupKind) => void) | null = null;
/** Shades the selected words; set by the editor (see Editor.shadeSelectedText). */
let shadeHook: (() => boolean) | null = null;
/** Called when a selection is finished; true if it was used up (the Highlight tool marks it at once). */
let selectedHook: (() => boolean) | null = null;
export function onTextMarks(mark: (kind: MarkupKind) => void, selected: () => boolean) {
  markHook = mark;
  selectedHook = selected;
}

/** Told when the bar's Shade button is pressed. */
export function onShadeSelection(shade: () => boolean) {
  shadeHook = shade;
}

// --- the little Copy bar a touch selection gets ------------------------------------------------

let bar: HTMLElement | null = null;

function hideCopyBar() {
  bar?.remove();
  bar = null;
}

function showCopyBar() {
  hideCopyBar();
  const selection = window.getSelection();
  const text = pageTextSelection();
  if (!selection || !text) return;
  const r = selection.getRangeAt(0).getBoundingClientRect();
  const keep = (e: Event) => e.stopPropagation();
  const mark = (kind: MarkupKind, label: string, iconName: string) => h('button', {
    type: 'button', title: label, 'aria-label': label, class: 'copy-bar-mark',
    onpointerdown: keep, onmousedown: keep,
    onclick: () => {
      hideCopyBar();
      markHook?.(kind);
    },
  }, icon(iconName));
  const act = (label: string, iconName: string, run: () => void) => h('button', {
    type: 'button', title: label, 'aria-label': label, class: 'copy-bar-mark',
    onpointerdown: keep, onmousedown: keep,
    onclick: () => {
      hideCopyBar();
      run();
    },
  }, icon(iconName));
  bar = h('div', { class: 'copy-bar', role: 'toolbar', 'aria-label': t('Selected text') },
    h('button', {
      type: 'button',
      // keep the selection: a press on the bar shouldn't count as a press on the page
      onpointerdown: keep,
      onmousedown: keep,
      onclick: async () => {
        const copied = (await copySelectedText()) || document.execCommand('copy');
        clearPageText();
        if (copied) toast(t('Copied.'), 'success');
      },
    }, icon('copy'), t('Copy')),
    markHook ? mark('highlight', t('Highlight'), 'highlighter') : null,
    markHook ? mark('underline', t('Underline'), 'underline') : null,
    markHook ? mark('strike', t('Strike out'), 'strikethrough') : null,
    markHook ? mark('squiggly', t('Squiggly'), 'waves') : null,
    shadeHook ? act(t('Shade'), 'paint-bucket', () => shadeHook?.()) : null);
  document.body.append(bar);
  // above the words if there's room, otherwise below them
  const height = bar.offsetHeight;
  const top = r.top - height - 10 > 8 ? r.top - height - 10 : Math.min(r.bottom + 10, window.innerHeight - height - 8);
  const left = Math.max(8, Math.min(r.left + r.width / 2 - bar.offsetWidth / 2, window.innerWidth - bar.offsetWidth - 8));
  bar.style.top = `${top}px`;
  bar.style.left = `${left}px`;
  // the words move when the page scrolls or zooms, so the bar goes
  window.addEventListener('scroll', hideCopyBar, { capture: true, once: true });
}

/**
 * The place in the text nearest a point: inside the word under it, or at
 * the start or end of the nearest line when the point is beside the text.
 * With `onWord`, only a point actually on a word counts.
 */
function spotAt(layer: HTMLElement, x: number, y: number, onWord = false, maxDy = Infinity): Spot | null {
  let best: HTMLElement | null = null;
  let bestRect: DOMRect | null = null;
  let bestScore = Infinity;
  let bestDy = Infinity;
  for (const span of layer.querySelectorAll<HTMLElement>('span:not(.markedContent)')) {
    const node = span.firstChild;
    if (!node || node.nodeType !== Node.TEXT_NODE || !node.textContent) continue;
    const r = span.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    // distance to the line counts far more than distance along it, so a
    // point in the margin picks its own line rather than the one above
    const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    const score = dy * 10 + dx;
    if (score < bestScore) {
      bestScore = score;
      bestDy = dy;
      best = span;
      bestRect = r;
    }
  }
  if (!best || !bestRect) return null;
  if (onWord && bestScore > 0) return null;
  if (bestDy > maxDy) return null;
  const node = best.firstChild as Text;
  return { node, offset: offsetAt(node, x, y) };
}

/**
 * Which character boundary along a line is nearest a point. Measured along
 * the line's own direction, so it works on turned pages and slanted text.
 */
function offsetAt(node: Text, x: number, y: number): number {
  const length = node.textContent!.length;
  const range = document.createRange();
  const centres: [number, number][] = [];
  for (let i = 0; i < length; i++) {
    range.setStart(node, i);
    range.setEnd(node, i + 1);
    const r = range.getBoundingClientRect();
    centres.push([r.left + r.width / 2, r.top + r.height / 2]);
  }
  if (!length) return 0;
  const [x0, y0] = centres[0];
  const [x1, y1] = centres[length - 1];
  let ax = x1 - x0, ay = y1 - y0;
  const n = Math.hypot(ax, ay);
  if (n < 0.5) [ax, ay] = [1, 0]; // one character: assume left to right
  else [ax, ay] = [ax / n, ay / n];
  const along = (px: number, py: number) => (px - x0) * ax + (py - y0) * ay;
  const t = along(x, y);
  let offset = 0;
  for (const [cx, cy] of centres) if (along(cx, cy) < t) offset++;
  return offset;
}
