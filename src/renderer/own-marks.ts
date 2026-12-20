// SPDX-License-Identifier: GPL-3.0-or-later
// Keeping InkLeaf's own marks editable after the file is saved and opened
// again (issue #42).
//
// Marks are drawn into the page when a file is saved, so every PDF reader
// shows them exactly as they look here. On their own, though, drawn marks
// are just part of the page: open the file again and they can't be picked
// up, moved or deleted. So each page also keeps a description of its marks,
// in the place the PDF standard sets aside for an app's own data on a page
// (its /PieceInfo), and the drawing of them goes in content streams of their
// own, labelled /InkLeafMarks. Opening the file reads the description back
// into marks you can edit; saving again takes the old drawing out and draws
// the marks as they are now.
//
// Anything that doesn't add up (a page whose drawing another app has merged
// into the rest of the page, a picture that can't be read back) means the
// file's marks are left exactly as drawn, as ordinary page content: never
// shown twice, never lost.
//
// What's kept: drawings, lines, shapes, highlights and text marks, white-out,
// text, edited text (the new words, never the old ones), pictures, stamps,
// and the watermark, page numbers, header and footer. Not kept: redaction
// boxes (a redaction is for good), and comments and form fields, which are
// real PDF annotations and fields already.

import {
  PDFArray, PDFBool, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObject, PDFPage, PDFRawStream, PDFRef, PDFStream, PDFString,
  decodePDFRawStream,
} from 'pdf-lib';
import type { Annot, Decor } from './types';

const OWN = PDFName.of('InkLeafMarks');
const PIECE = PDFName.of('PieceInfo');
const APP = PDFName.of('InkLeaf');
const PRIVATE = PDFName.of('Private');
const IMAGES = PDFName.of('Images');
const CONTENTS = PDFName.of('Contents');
const FORMAT = 1;

/** Marks that are drawn into the page and described alongside it. */
export function keptAsMark(a: Annot): boolean {
  // a picture the page itself drew is moved in the page, not drawn again, and
  // there are no picture bytes of ours to describe it with
  if (a.type === 'image' && a.native) return false;
  // a link is a real PDF annotation (link-file.ts): drawn into the page it
  // would be a box that goes nowhere
  return a.type !== 'note' && a.type !== 'field' && a.type !== 'redact' && a.type !== 'other' && a.type !== 'link';
}

/** What's written for one page. */
interface PageData {
  v: number;
  marks: Annot[];
  decor?: Decor;
}

// --- the page's content streams ------------------------------------------------------------------

function contents(page: PDFPage): PDFObject[] {
  const raw = page.node.get(CONTENTS);
  if (!raw) return [];
  const found = page.doc.context.lookup(raw);
  return found instanceof PDFArray ? found.asArray() : [raw];
}

function isOwn(page: PDFPage, entry: PDFObject): boolean {
  const stream = page.doc.context.lookup(entry);
  return stream instanceof PDFStream && stream.dict.get(OWN) === PDFBool.True;
}

function setContents(page: PDFPage, list: PDFObject[]) {
  page.node.set(CONTENTS, page.doc.context.obj(list));
}

/** The page's own InkLeaf data, if it has any. */
function appData(page: PDFPage): PDFDict | undefined {
  return page.node.lookupMaybe(PIECE, PDFDict)?.lookupMaybe(APP, PDFDict);
}

function forgetAppData(page: PDFPage) {
  const piece = page.node.lookupMaybe(PIECE, PDFDict);
  if (!piece) return;
  piece.delete(APP);
  if (!piece.keys().length) page.node.delete(PIECE);
}

/**
 * Takes the page's earlier drawing of InkLeaf marks out: they've been read
 * back in (`adopted`) and are about to be drawn again as they are now. If
 * they weren't read back in (the page came from another file, say), they
 * stay on the page for good, as ordinary content.
 */
export function clearOwnMarks(page: PDFPage, adopted: boolean) {
  const list = contents(page);
  if (adopted) {
    if (list.some((e) => isOwn(page, e))) setContents(page, list.filter((e) => !isOwn(page, e)));
  } else {
    for (const entry of list) {
      const stream = page.doc.context.lookup(entry);
      if (stream instanceof PDFStream) stream.dict.delete(OWN);
    }
  }
  forgetAppData(page);
}

/**
 * Starts the next drawing on a page in a content stream of its own. pdf-lib
 * otherwise keeps adding to the one it last made.
 */
export function newDrawing(page: PDFPage) {
  const p = page as unknown as { contentStream?: unknown; contentStreamRef?: unknown };
  p.contentStream = undefined;
  p.contentStreamRef = undefined;
  // wrap the page's existing content now, so the wrapping isn't mistaken for marks
  (page.node as unknown as { normalizedEntries(): unknown }).normalizedEntries();
}

/** The page's content streams right now, to tell afterwards which are new. */
export function contentsNow(page: PDFPage): Set<string> {
  return new Set(contents(page).map((e) => e.toString()));
}

/**
 * Labels the content streams drawn since `before` as InkLeaf's marks and
 * writes down what the marks are, with the pictures they use.
 */
export function describeMarks(page: PDFPage, before: Set<string>, marks: Annot[], decor: Decor | null, images: Map<string, PDFRef>) {
  const ctx = page.doc.context;
  const drawn = contents(page).filter((e) => !before.has(e.toString()));
  if (!drawn.length) return;
  for (const entry of drawn) {
    const stream = ctx.lookup(entry);
    if (stream instanceof PDFStream) stream.dict.set(OWN, PDFBool.True);
  }
  const data: PageData = { v: FORMAT, marks: marks.map(withoutHistory) };
  if (decor) data.decor = decor;
  const json = ctx.flateStream(new TextEncoder().encode(JSON.stringify(data)));
  const pictures = ctx.obj({});
  for (const [id, ref] of images) pictures.set(PDFName.of(id), ref);
  const piece = page.node.lookupMaybe(PIECE, PDFDict) ?? ctx.obj({});
  piece.set(APP, ctx.obj({
    LastModified: PDFString.fromDate(new Date()),
    Private: ctx.register(json),
    Images: pictures,
  }));
  page.node.set(PIECE, piece);
}

/**
 * What's kept of a mark. Edited text forgets the words it replaced: those
 * were taken out of the file on purpose, and must not come back with it. A
 * watermarked picture forgets the clean picture it was drawn from: the
 * point of the watermark is that the file never has the picture without it.
 */
function withoutHistory(a: Annot): Annot {
  if (a.type === 'replace') return { ...a, original: '' };
  if (a.type === 'image' && a.clean) {
    const { clean: _clean, ...kept } = a;
    return kept;
  }
  return a;
}

/** A quick note in the file's Info that it has InkLeaf marks to read back. */
export function flagMarks(out: PDFDocument, has: boolean) {
  const info = (out as unknown as { getInfoDict(): PDFDict }).getInfoDict();
  if (has) info.set(OWN, PDFName.of('Yes'));
  else info.delete(OWN);
}

// --- reading them back -------------------------------------------------------------------------

export interface OwnMarks {
  /** Marks by zero-based page index. Their pictures' `asset` is a key into `pictures`. */
  pages: Map<number, Annot[]>;
  pictures: Map<string, string>;
  decor: Decor | null;
}

/**
 * Reads back the marks InkLeaf saved in a file, or null if there are none,
 * or if anything about them doesn't add up (then they simply stay drawn).
 */
export async function readOwnMarks(bytes: Uint8Array): Promise<OwnMarks | null> {
  let pdf: PDFDocument;
  try {
    pdf = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: false });
  } catch {
    return null;
  }
  const found: OwnMarks = { pages: new Map(), pictures: new Map(), decor: null };
  const pages = pdf.getPages();
  for (let index = 0; index < pages.length; index++) {
    const page = pages[index];
    const data = appData(page);
    const drawn = contents(page).some((e) => isOwn(page, e));
    if (!data && !drawn) continue;
    // a description with no drawing, or a drawing with no description: leave it all alone
    if (!data || !drawn) return null;
    const parsed = readJson(pdf, data.get(PRIVATE));
    if (!parsed || parsed.v !== FORMAT || !Array.isArray(parsed.marks)) return null;
    const images = data.lookupMaybe(IMAGES, PDFDict);
    for (const mark of parsed.marks) {
      if (mark.type !== 'image') continue;
      if (found.pictures.has(mark.asset)) continue;
      const ref = images?.get(PDFName.of(mark.asset));
      const url = ref ? await pictureOf(pdf, ref) : null;
      if (!url) return null;
      found.pictures.set(mark.asset, url);
    }
    if (parsed.marks.length) found.pages.set(index, parsed.marks.filter(keptAsMark));
    if (parsed.decor && !found.decor) found.decor = parsed.decor;
  }
  return found.pages.size || found.decor ? found : null;
}

function readJson(pdf: PDFDocument, ref: PDFObject | undefined): PageData | null {
  try {
    const stream = ref && pdf.context.lookup(ref);
    if (!(stream instanceof PDFRawStream)) return null;
    return JSON.parse(new TextDecoder().decode(decodePDFRawStream(stream).decode())) as PageData;
  } catch {
    return null;
  }
}

/** One picture XObject as a data: URL, or null if it isn't one we can read back. */
async function pictureOf(pdf: PDFDocument, ref: PDFObject): Promise<string | null> {
  try {
    const stream = pdf.context.lookup(ref);
    if (!(stream instanceof PDFRawStream)) return null;
    const dict = stream.dict;
    const width = dict.lookupMaybe(PDFName.of('Width'), PDFNumber)?.asNumber() ?? 0;
    const height = dict.lookupMaybe(PDFName.of('Height'), PDFNumber)?.asNumber() ?? 0;
    if (!width || !height || width * height > 40_000_000) return null;
    const filters = filterNames(dict);
    const mask = dict.get(PDFName.of('SMask'));
    const maskStream = mask ? pdf.context.lookup(mask) : null;

    // a JPEG with nothing see-through: the very same bytes
    if (filters.length === 1 && filters[0] === 'DCTDecode' && !maskStream) {
      return `data:image/jpeg;base64,${base64(stream.contents)}`;
    }
    const rgba = new Uint8ClampedArray(width * height * 4);
    if (filters.includes('DCTDecode')) {
      if (filters.length !== 1) return null;
      const jpeg = await decodeJpeg(stream.contents, width, height);
      if (!jpeg) return null;
      rgba.set(jpeg);
    } else {
      const pixels = plainPixels(stream, width, height);
      if (!pixels) return null;
      const { data, channels } = pixels;
      for (let i = 0, o = 0; i < width * height; i++, o += 4) {
        const v = data[i * channels];
        rgba[o] = v;
        rgba[o + 1] = channels === 3 ? data[i * 3 + 1] : v;
        rgba[o + 2] = channels === 3 ? data[i * 3 + 2] : v;
        rgba[o + 3] = 255;
      }
    }
    if (maskStream) {
      if (!(maskStream instanceof PDFRawStream)) return null;
      const alpha = plainPixels(maskStream, width, height);
      if (!alpha || alpha.channels !== 1) return null;
      for (let i = 0; i < width * height; i++) rgba[i * 4 + 3] = alpha.data[i];
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d')!.putImageData(new ImageData(rgba, width, height), 0, 0);
    return canvas.toDataURL('image/png');
  } catch {
    return null;
  }
}

function filterNames(dict: PDFDict): string[] {
  const f = dict.lookup(PDFName.of('Filter'));
  if (!f) return [];
  if (f instanceof PDFName) return [f.decodeText()];
  if (f instanceof PDFArray) return f.asArray().map((x) => (x instanceof PDFName ? x.decodeText() : '?'));
  return ['?'];
}

/** 8-bit grey or RGB pixels with ordinary compression (no predictors, no palettes). */
function plainPixels(stream: PDFRawStream, width: number, height: number): { data: Uint8Array; channels: number } | null {
  const dict = stream.dict;
  if (dict.lookupMaybe(PDFName.of('BitsPerComponent'), PDFNumber)?.asNumber() !== 8) return null;
  if (dict.get(PDFName.of('DecodeParms'))) return null;
  // a Decode array that changes nothing ([0 1] for each channel) is fine; any other isn't
  const decode = dict.lookupMaybe(PDFName.of('Decode'), PDFArray)?.asArray()
    .map((n) => (n instanceof PDFNumber ? n.asNumber() : NaN));
  if (decode && !decode.every((n, i) => n === i % 2)) return null;
  const space = dict.lookup(PDFName.of('ColorSpace'));
  const channels = space instanceof PDFName ? ({ DeviceRGB: 3, DeviceGray: 1 } as Record<string, number>)[space.decodeText()] : undefined;
  if (!channels) return null;
  const data = decodePDFRawStream(stream).decode();
  return data.length >= width * height * channels ? { data, channels } : null;
}

async function decodeJpeg(bytes: Uint8Array, width: number, height: number): Promise<Uint8ClampedArray | null> {
  const blob = new Blob([bytes as BlobPart], { type: 'image/jpeg' });
  const bitmap = await createImageBitmap(blob).catch(() => null);
  if (!bitmap || bitmap.width !== width || bitmap.height !== height) return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0);
  return ctx.getImageData(0, 0, width, height).data;
}

function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
