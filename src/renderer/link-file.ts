// SPDX-License-Identifier: GPL-3.0-or-later
// Links written into the file. A link is a real /Link annotation, so every
// reader can follow it; a drawn box would go nowhere. Nothing here is drawn
// into the page (see own-marks.ts for why), and nothing here is a mark.
//
// Two rules this file exists to keep:
//
// 1. A name tree is never written. A named destination is only used when the
//    document already has it; where it does not (a page taken out on its own,
//    say), the link is written as a page destination instead. So a file that
//    never gets a link from us keeps its name tree byte for byte.
// 2. A page reference is only ever taken from the output being built. A
//    destination that points at a page outside the output is left out of that
//    output, because a reference to a dropped page would keep that page, and
//    its text, inside the file.
//
// Only pdf-lib here, no DOM: the format can be tested on its own
// (tests/link-format.mjs).

import { normalizeUrl } from './link-targets';
import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFObject, PDFPage, PDFRef, PDFString,
} from 'pdf-lib';
import type { Box, LinkAnnot, LinkTarget } from './types';

/** Marks a link as ours, so a save replaces it instead of adding a second one. */
const OWN = PDFName.of('InkLeafLink');
/** The annotation's own name starts with this, so its id survives a save. */
const NM = 'InkLeaf ';

/** Where a destination lands, in the output being built. */
export interface LinkSpot {
  /** The output page it lands on. */
  ref: PDFRef;
  /** The spot in that page's user space; null means "leave that side alone". */
  left: number | null;
  top: number | null;
}

/** Turns a link's target into a place in the output, or null when it has none there. */
export type LinkSpots = (target: LinkTarget) => LinkSpot | null;

/** One output page, with what belongs on it. */
export interface PageLinks {
  page: PDFPage;
  /**
   * The links to write on this page: the ones made or changed here. A link
   * still exactly as the file had it is not among them (and never written,
   * see below).
   */
  links: readonly LinkAnnot[];
  /** The id of every link the page has, written or left as the file had it. */
  present: readonly string[];
  /** The file's own links here were read in, so ours may replace them. */
  adopted: boolean;
  /** Boxes of the file's own links deleted here, which go on save. */
  gone: readonly Box[];
}

export interface WriteLinksResult {
  written: number;
  /** Links left out because their page is not in this output. */
  dropped: LinkAnnot[];
}

/**
 * Writes every page's links, replacing the ones this app wrote last time.
 * Called once per output, after the page list is final: that is the only
 * moment the page references in a destination can be trusted.
 */
export function writeLinks(out: PDFDocument, pages: readonly PageLinks[], spots: LinkSpots, named: ReadonlySet<string>): WriteLinksResult {
  const result: WriteLinksResult = { written: 0, dropped: [] };
  for (const entry of pages) {
    const ctx = out.context;
    const list = entry.page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (list) {
      // our own from an earlier save make way for these, unless the page still
      // has that link; another app's stay exactly as they are
      if (entry.adopted) removeOurs(list, new Set(entry.present));
      if (entry.gone.length) removeAt(list, entry.gone);
    }
    for (const link of entry.links) {
      // the file's own link is already in the page; writing ours as well would
      // put two links in the same box
      if (link.fileRef) continue;
      const dict = linkDict(ctx, link, spots, named);
      if (dict === 'gone') {
        result.dropped.push(link);
        continue;
      }
      if (!dict) continue;
      entry.page.node.addAnnot(ctx.register(dict));
      result.written++;
    }
  }
  return result;
}

// --- removing what a save replaces -------------------------------------------

function removeOurs(list: PDFArray, keep: ReadonlySet<string>) {
  for (let i = list.size() - 1; i >= 0; i--) {
    const dict = list.lookupMaybe(i, PDFDict);
    if (!dict?.get(OWN)) continue;
    const named = dict.get(PDFName.of('NM'));
    const id = named instanceof PDFString || named instanceof PDFHexString ? named.decodeText().slice(NM.length) : '';
    if (!keep.has(id)) list.remove(i);
  }
}

/**
 * Takes the file's own links out, by kind and box: the same test
 * other-marks.ts uses for a deleted mark, since the file's object numbers do
 * not survive a page being copied into another document.
 */
function removeAt(list: PDFArray, boxes: readonly Box[]) {
  const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
  const gone = new Set<string>();
  for (let i = 0; i < list.size(); i++) {
    const dict = list.lookupMaybe(i, PDFDict);
    if (!dict) continue;
    if (dict.lookupMaybe(PDFName.of('Subtype'), PDFName)?.decodeText() !== 'Link') continue;
    const rect = dict.lookupMaybe(PDFName.of('Rect'), PDFArray)?.asArray()
      .map((n) => (n instanceof PDFNumber ? n.asNumber() : NaN));
    if (!rect || rect.length !== 4) continue;
    const x = Math.min(rect[0], rect[2]);
    const y = Math.min(rect[1], rect[3]);
    const w = Math.abs(rect[2] - rect[0]);
    const h = Math.abs(rect[3] - rect[1]);
    if (boxes.some((b) => near(b.x, x) && near(b.y, y) && near(b.w, w) && near(b.h, h))) gone.add(list.get(i).toString());
  }
  for (let i = list.size() - 1; i >= 0; i--) {
    if (gone.has(list.get(i).toString())) list.remove(i);
  }
}

// --- one link's dictionary ---------------------------------------------------

const HIGHLIGHT: Record<LinkAnnot['border']['highlight'], string> = {
  none: 'N', invert: 'I', outline: 'O', inset: 'P',
};

function colour(hex: string): number[] {
  const v = hex.replace('#', '');
  const full = v.length === 3 ? v.split('').map((c) => c + c).join('') : v.padEnd(6, '0');
  const n = parseInt(full.slice(0, 6), 16) || 0;
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** The link's dictionary, 'gone' when its page is not in this output, or null when it cannot be written. */
function linkDict(
  ctx: PDFDocument['context'],
  link: LinkAnnot,
  spots: LinkSpots,
  named: ReadonlySet<string>,
): PDFDict | 'gone' | null {
  const x0 = Math.min(link.x, link.x + link.w), x1 = Math.max(link.x, link.x + link.w);
  const y0 = Math.min(link.y, link.y + link.h), y1 = Math.max(link.y, link.y + link.h);
  if (x1 - x0 < 0.5 || y1 - y0 < 0.5) return null;

  const dict = ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [x0, y0, x1, y1], F: 4 });
  const target = link.target;
  if (target.kind === 'url') {
    if (!target.url) return null;
    // checked where it is written, not only where it was typed: a file that
    // arrives carrying a javascript: or vbscript: link does not keep it
    const safe = normalizeUrl(target.url);
    if (!safe.ok) return null;
    dict.set(PDFName.of('A'), ctx.obj({ Type: 'Action', S: 'URI', URI: PDFString.of(asciiUri(safe.url)) }));
  } else if (target.kind === 'email') {
    if (!target.address) return null;
    dict.set(PDFName.of('A'), ctx.obj({ Type: 'Action', S: 'URI', URI: PDFString.of(asciiUri(mailto(target))) }));
  } else if (target.kind === 'named' && named.has(target.name)) {
    // the document already knows this name: use it, and never touch the tree
    dict.set(PDFName.of('A'), ctx.obj({ Type: 'Action', S: 'GoTo', D: PDFString.of(target.name) }));
  } else {
    const spot = spots(target);
    if (!spot) return 'gone';
    dict.set(PDFName.of('A'), ctx.obj({
      Type: 'Action', S: 'GoTo', D: ctx.obj([spot.ref, 'XYZ', spot.left, spot.top, null]),
    }));
  }

  // Appearance: no border at all is the default, and then nothing is drawn by
  // anyone. With a border, an appearance stream is the only thing every reader
  // shows, so /Border stays at zero and the stream is the whole drawing.
  dict.set(PDFName.of('Border'), ctx.obj([0, 0, 0]));
  dict.set(PDFName.of('C'), ctx.obj(colour(link.border.color)));
  dict.set(PDFName.of('H'), PDFName.of(HIGHLIGHT[link.border.highlight] ?? 'N'));
  if (link.border.width > 0) {
    dict.set(PDFName.of('AP'), ctx.obj({ N: ctx.register(borderAppearance(ctx, link)) }));
  }
  dict.set(PDFName.of('NM'), PDFHexString.fromText(`${NM}${link.id}`));
  dict.set(PDFName.of('Contents'), PDFHexString.fromText(describe(link.target)));
  dict.set(OWN, ctx.obj(true));
  const when = PDFString.fromDate(new Date());
  dict.set(PDFName.of('M'), when);
  dict.set(PDFName.of('CreationDate'), when);
  return dict;
}

/**
 * A URI as the plain bytes a URI is: a PDF string holds PDFDocEncoding, which
 * would mangle anything outside it, so a web address with Arabic (or any other
 * non-ASCII) in it is percent-encoded first, the way a browser would send it.
 */
function asciiUri(uri: string): string {
  if (!/[^\x20-\x7e]/.test(uri)) return uri;
  try {
    return new URL(uri).href;
  } catch {
    return encodeURI(uri);
  }
}

/** What a reader shows when the pointer rests on the link. */
function describe(target: LinkTarget): string {
  switch (target.kind) {
    case 'url': return target.url;
    case 'email': return target.address;
    case 'named': return target.name;
    case 'page': return '';
  }
}

function mailto(target: { address: string; subject?: string; body?: string }): string {
  const query: string[] = [];
  if (target.subject?.trim()) query.push(`subject=${encodeURIComponent(target.subject.trim())}`);
  if (target.body?.trim()) query.push(`body=${encodeURIComponent(target.body.trim())}`);
  return `mailto:${target.address.trim()}${query.length ? `?${query.join('&')}` : ''}`;
}

/**
 * The border as an appearance stream, built the way markupAppearance() builds
 * a text mark's: a rectangle, a dashed rectangle, or just the bottom edge for
 * an underline, drawn in the link's own colour.
 */
function borderAppearance(ctx: PDFDocument['context'], link: LinkAnnot): PDFObject {
  const [r, g, b] = colour(link.border.color).map((v) => v.toFixed(3));
  const width = Math.max(0.1, Math.min(link.border.width, 12));
  const inset = width / 2;
  const w = Math.max(link.w, width);
  const h = Math.max(link.h, width);
  const ops = ['q', `${r} ${g} ${b} RG`, `${width} w`, '1 J'];
  if (link.border.style === 'dashed') ops.push('[3 2] 0 d');
  if (link.border.style === 'underline') {
    ops.push(`${inset.toFixed(2)} ${inset.toFixed(2)} m ${(w - inset).toFixed(2)} ${inset.toFixed(2)} l S`);
  } else {
    ops.push(`${inset.toFixed(2)} ${inset.toFixed(2)} ${(w - 2 * inset).toFixed(2)} ${(h - 2 * inset).toFixed(2)} re S`);
  }
  ops.push('Q');
  return ctx.stream(ops.join('\n'), {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [0, 0, w, h],
  });
}

// --- the names a document already has ---------------------------------------

/**
 * Every named destination in the output, read only. A tree this cannot read
 * is a tree it leaves alone: the links that used those names are written as
 * page destinations instead.
 */
export function namedDestinations(out: PDFDocument): Set<string> {
  const names = new Set<string>();
  try {
    const catalog = out.catalog;
    const tree = catalog.lookupMaybe(PDFName.of('Names'), PDFDict)?.lookupMaybe(PDFName.of('Dests'), PDFDict);
    if (tree) collect(out, tree, names, 0);
    // the older, PDF 1.1 shape: a plain dictionary of names
    const old = catalog.lookupMaybe(PDFName.of('Dests'), PDFDict);
    if (old) for (const key of old.keys()) names.add(key.decodeText());
  } catch {
    // unreadable: treat as no names, which only means a page destination instead
  }
  return names;
}

function collect(out: PDFDocument, node: PDFDict, names: Set<string>, depth: number) {
  if (depth > 32) return;
  const pairs = node.lookupMaybe(PDFName.of('Names'), PDFArray);
  if (pairs) {
    for (let i = 0; i + 1 < pairs.size(); i += 2) {
      const key = pairs.lookup(i);
      if (key instanceof PDFString || key instanceof PDFHexString) names.add(key.decodeText());
    }
  }
  const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
  if (kids) {
    for (let i = 0; i < kids.size(); i++) {
      const kid = kids.lookupMaybe(i, PDFDict);
      if (kid) collect(out, kid, names, depth + 1);
    }
  }
}

/** True when this file has links this app wrote. */
export function hasOwnLinks(out: PDFDocument): boolean {
  for (const page of out.getPages()) {
    const list = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!list) continue;
    for (let i = 0; i < list.size(); i++) {
      if (list.lookupMaybe(i, PDFDict)?.get(OWN)) return true;
    }
  }
  return false;
}
