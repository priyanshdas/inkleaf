// SPDX-License-Identifier: GPL-3.0-or-later
// What a link points at: the four kinds of destination, reading the links a
// file came with, and checking the words someone types into Create Link.
//
// Nothing here touches the DOM or pdf-lib, so the rules can be checked on
// their own (tests/link-format.mjs). Writing a link into the file is
// link-file.ts; making one on the page is editor.ts and link-dialog.ts.

import type { PDFDocumentProxy } from './pdf';
import type { Box, LinkAnnot, LinkBorder, LinkTarget, PageRef } from './types';

/** The most a border can be: Foxit's own limit, and past it a link is a frame. */
export const MAX_LINK_BORDER = 12;

export function isLink(a: { type: string }): a is LinkAnnot {
  return a.type === 'link';
}

/**
 * True when two links say the same thing: the same box, the same place, the
 * same border. Their ids are not part of it, so a link read from the file can
 * be compared with the one on the page to see whether it was touched.
 */
export function sameLink(a: LinkAnnot, b: LinkAnnot): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
    && JSON.stringify(a.target) === JSON.stringify(b.target)
    && JSON.stringify(a.border) === JSON.stringify(b.border);
}

// --- the words people type --------------------------------------------------

export type UrlCheck = { ok: true; url: string } | { ok: false; problem: 'empty' | 'scheme' | 'host' };

/**
 * A web address as it should be written into the file. A bare host gets
 * https:// in front; anything that isn't http or https is refused, because a
 * link that says `javascript:` or `file:` has no business in a document.
 */
export function normalizeUrl(text: string): UrlCheck {
  const raw = text.trim();
  if (!raw) return { ok: false, problem: 'empty' };
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw);
  const candidate = hasScheme ? raw : `https://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, problem: 'host' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, problem: 'scheme' };
  if (!parsed.hostname) return { ok: false, problem: 'host' };
  return { ok: true, url: candidate };
}

/** True for something shaped like an email address, without the odd cases. */
export function looksLikeEmail(address: string): boolean {
  return /^[^\s@<>()",;:\\]+@[^\s@<>()",;:\\]+\.[^\s@<>()",;:\\]{2,}$/.test(address.trim());
}

const decode = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** The `mailto:` a link writes for an email destination. */
export function mailtoUri(target: { address: string; subject?: string; body?: string }): string {
  const query: string[] = [];
  if (target.subject?.trim()) query.push(`subject=${encodeURIComponent(target.subject.trim())}`);
  if (target.body?.trim()) query.push(`body=${encodeURIComponent(target.body.trim())}`);
  const address = target.address.trim();
  return `mailto:${address}${query.length ? `?${query.join('&')}` : ''}`;
}

/** An email destination read back out of a `mailto:` a file already carries. */
export function parseMailto(uri: string): { address: string; subject?: string; body?: string } | null {
  const match = /^mailto:([^?]*)(?:\?(.*))?$/i.exec(uri.trim());
  if (!match) return null;
  const address = decode(match[1]).trim();
  if (!address) return null;
  const found: { address: string; subject?: string; body?: string } = { address };
  for (const pair of (match[2] ?? '').split('&')) {
    if (!pair) continue;
    const at = pair.indexOf('=');
    const name = (at < 0 ? pair : pair.slice(0, at)).toLowerCase();
    const value = decode(at < 0 ? '' : pair.slice(at + 1));
    if (name === 'subject' && !found.subject) found.subject = value;
    if (name === 'body' && !found.body) found.body = value;
  }
  return found;
}

/** The words a link shows in the panel and in a tooltip. */
export function linkTargetLabel(target: LinkTarget, pageNumberOf: (pageId: string) => number | null = () => null): string {
  switch (target.kind) {
    case 'url': return target.url;
    case 'email': return mailtoUri(target);
    case 'named': return target.name;
    case 'page': {
      const n = pageNumberOf(target.pageId);
      return n === null ? '' : String(n);
    }
  }
}

// --- the links a file already has --------------------------------------------

/** One link found in the file, before it becomes a mark of ours. */
export interface FileLink {
  target: LinkTarget;
  /** Its box, in the page's user space. */
  box: Box;
  /** How the file draws it, so the screen shows the same border. */
  border: LinkBorder;
  /** Its object in the file ("12R"), which is how a delete names it. */
  fileRef: string;
}

/** The border pdf.js reports for a link, as our own. */
function borderOf(a: PdfjsAnnotation): LinkBorder {
  const style = a.borderStyle?.style;
  const width = a.borderStyle?.width ?? 0;
  const c = a.color;
  const hex = c && c.length >= 3
    ? `#${[c[0], c[1], c[2]].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`
    : '#1a73e8';
  return {
    color: hex,
    width: Number.isFinite(width) ? Math.max(0, Math.min(12, width)) : 0,
    style: style === 2 ? 'dashed' : style === 5 ? 'underline' : 'solid',
    // pdf.js does not hand over the /H mode, and a link we do not touch keeps
    // the file's own, so a read link starts at "none"
    highlight: 'none',
  };
}

/** What a page index and a spot on that page mean in this document. */
export interface PlaceOnPage {
  pageId: string;
  /** How far down the page, from 0 (the top) to 1; left out when unknown. */
  down?: number;
}

export interface LinkReadOptions {
  /** The source whose pages are being read. */
  srcId: string;
  /** Every page of the document, so a page of this source can be found by index. */
  pages: readonly PageRef[];
  /** Turns a destination's page index and spot into a page of this document. */
  place: (index: number, left: number | null, top: number | null) => PlaceOnPage | null;
}

/** What pdf.js hands over for one annotation, as far as links are concerned. */
interface PdfjsAnnotation {
  subtype?: string;
  rect?: number[];
  id?: string;
  url?: string;
  unsafeUrl?: string;
  dest?: unknown;
  annotationFlags?: number;
  borderStyle?: { width?: number; style?: number };
  color?: number[] | Uint8ClampedArray;
}

/** Annotations that keep a link off the screen anyway (Hidden, NoView). */
const NOT_SHOWN = 2 | 32;

const coordinate = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Where a destination array lands: [page, /XYZ left top zoom] and the other
 * fit kinds, read the same way the bookmarks sidebar reads them.
 */
function spotOf(dest: readonly unknown[]): { left: number | null; top: number | null } {
  const kind = (dest[1] as { name?: string } | undefined)?.name;
  const [a, , , d] = dest.slice(2);
  const spot = kind === 'XYZ' ? { left: coordinate(a), top: coordinate(dest[3]) }
    : kind === 'FitH' || kind === 'FitBH' ? { left: null, top: coordinate(a) }
      : kind === 'FitV' || kind === 'FitBV' ? { left: coordinate(a), top: null }
        : kind === 'FitR' ? { left: coordinate(a), top: coordinate(d) }
          : { left: null, top: null };
  return spot;
}

/**
 * Every link in one source file, by page id. A link the app cannot follow
 * (a JavaScript action, a file to open, a destination that no longer
 * resolves) is left out, so the file keeps it exactly as it is.
 */
export async function fileLinksIn(pdf: PDFDocumentProxy, options: LinkReadOptions): Promise<Map<string, FileLink[]>> {
  const found = new Map<string, FileLink[]>();
  const mine = options.pages.filter((p) => p.src === options.srcId);
  await Promise.all(mine.map(async (ref) => {
    let list: PdfjsAnnotation[];
    try {
      const page = await pdf.getPage(ref.index + 1);
      list = (await page.getAnnotations({ intent: 'display' })) as PdfjsAnnotation[];
    } catch {
      return;
    }
    const links: FileLink[] = [];
    for (const a of list) {
      if (a.subtype !== 'Link' || !a.rect || a.rect.length !== 4) continue;
      if ((a.annotationFlags ?? 0) & NOT_SHOWN) continue;
      const target = await targetOf(pdf, a, options);
      if (!target) continue;
      const [x0, y0, x1, y1] = a.rect;
      links.push({
        target,
        box: { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) },
        border: borderOf(a),
        fileRef: a.id ?? '',
      });
    }
    if (links.length) found.set(ref.id, links);
  }));
  return found;
}

async function targetOf(pdf: PDFDocumentProxy, a: PdfjsAnnotation, options: LinkReadOptions): Promise<LinkTarget | null> {
  const uri = a.unsafeUrl ?? a.url;
  if (uri) {
    if (/^mailto:/i.test(uri)) {
      const mail = parseMailto(uri);
      return mail ? { kind: 'email', ...mail } : { kind: 'url', url: uri };
    }
    return { kind: 'url', url: uri };
  }
  if (typeof a.dest === 'string') {
    const name = a.dest;
    try {
      const explicit = await pdf.getDestination(name);
      if (Array.isArray(explicit)) {
        const spot = await spotOfPage(pdf, explicit, options);
        if (spot) return { kind: 'named', name, ...spot };
      }
    } catch {
      // a name that does not resolve is still a name: it can be shown and deleted
    }
    return { kind: 'named', name };
  }
  if (Array.isArray(a.dest)) {
    const spot = await spotOfPage(pdf, a.dest, options);
    return spot ? { kind: 'page', pageId: spot.pageId, down: spot.down ?? 0 } : null;
  }
  return null;
}

async function spotOfPage(pdf: PDFDocumentProxy, dest: readonly unknown[], options: LinkReadOptions): Promise<PlaceOnPage | null> {
  const target = dest[0];
  // a destination names its page either by number or by its object in the file
  let index: number | null = null;
  if (typeof target === 'number') index = target;
  else if (target && typeof target === 'object') {
    try {
      index = await pdf.getPageIndex(target as Parameters<typeof pdf.getPageIndex>[0]);
    } catch {
      return null;
    }
  }
  if (index === null) return null;
  const spot = spotOf(dest);
  return options.place(index, spot.left, spot.top);
}

/** The names a document has for its own positions, for the named-destination picker. */
export async function namedDestinationsIn(pdf: PDFDocumentProxy): Promise<string[]> {
  try {
    const all = await pdf.getDestinations();
    return Object.keys(all ?? {}).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}
