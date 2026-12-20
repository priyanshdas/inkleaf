// SPDX-License-Identifier: GPL-3.0-or-later
// What a PDF carries besides its pages.
//
// A PDF keeps more than the words and pictures on it: scripts that run when it
// opens, files attached inside it, layers that are switched off, the author's
// name and the program that made it, an identifier every copy of the file
// shares, and this app's own description of the marks it drew. None of that is
// the document, and all of it travels when the file is sent.
//
// These are the pieces "Prepare to send" takes out. The PDF/A converter needs
// some of the same work (pdfa.ts), so the pieces live here and both use them: a
// script missed in one place would be missed everywhere.
//
// Clause numbers are ISO 32000-1:2008 (PDF 1.7).

import {
  concatTransformationMatrix, drawObject, popGraphicsState, pushGraphicsState,
  PDFArray, PDFContext, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFObject, PDFPage, PDFRef, PDFStream,
} from 'pdf-lib';

const N = PDFName.of;

/** Action types that run code, start a program, or reach outside the file. */
const DANGEROUS_ACTIONS = new Set([
  'JavaScript', 'Launch', 'Sound', 'Movie', 'ResetForm', 'ImportData', 'Hide', 'SetOCGState', 'Rendition', 'Trans', 'GoTo3DView',
]);

/** Annotation kinds that carry a file, a sound, a film or a 3D scene. */
const RISKY_ANNOTS = new Set(['Sound', 'Movie', 'Screen', '3D', 'RichMedia']);

/** Annotation flags that keep it off the screen: Invisible, Hidden, NoView. */
const NOT_SHOWN = 1 | 2 | 32;

// A file can put anything in any entry, and pdf-lib's own lookup throws when
// the kind of object doesn't match. Every read here resolves the reference and
// checks the type, so one odd entry can't stop the copy being made.
const valueAt = (ctx: PDFContext, object: PDFObject | undefined): PDFObject | undefined =>
  (object === undefined ? undefined : ctx.lookup(object));

const dictOf = (ctx: PDFContext, object: PDFObject | undefined): PDFDict | undefined => {
  const value = valueAt(ctx, object);
  return value instanceof PDFDict ? value : undefined;
};

function entryOf(ctx: PDFContext, dict: PDFDict | undefined, key: string): PDFObject | undefined {
  return valueAt(ctx, dict?.get(N(key)));
}

function dictAt(ctx: PDFContext, dict: PDFDict | undefined, key: string): PDFDict | undefined {
  const value = entryOf(ctx, dict, key);
  return value instanceof PDFDict ? value : undefined;
}

function arrayAt(ctx: PDFContext, dict: PDFDict | undefined, key: string): PDFArray | undefined {
  const value = entryOf(ctx, dict, key);
  return value instanceof PDFArray ? value : undefined;
}

function nameOf(ctx: PDFContext, dict: PDFDict | undefined, key: string): string | undefined {
  const value = entryOf(ctx, dict, key);
  return value instanceof PDFName ? value.decodeText() : undefined;
}

function numberOf(ctx: PDFContext, dict: PDFDict | undefined, key: string): number | undefined {
  const value = entryOf(ctx, dict, key);
  return value instanceof PDFNumber ? value.asNumber() : undefined;
}

function annotsOf(ctx: PDFContext, page: PDFPage): PDFArray | undefined {
  return arrayAt(ctx, page.node, 'Annots');
}

/** Removes the entry equal to `ref` from a list, if it is there. */
function removeEntry(list: PDFArray, ref: PDFObject): boolean {
  for (let i = list.size() - 1; i >= 0; i--) {
    if (String(list.get(i)) === String(ref)) {
      list.remove(i);
      return true;
    }
  }
  return false;
}

// --- scripts and actions ----------------------------------------------------------

/**
 * The document's own scripts: what runs on opening (catalog /OpenAction and
 * /AA), and the named JavaScript in /Names (ISO 32000-1, 7.7.4 and 12.6.4).
 */
export function stripDocumentScripts(pdf: PDFDocument): number {
  const { context: ctx, catalog } = pdf;
  let gone = 0;
  for (const key of ['OpenAction', 'AA']) {
    if (catalog.get(N(key))) {
      catalog.delete(N(key));
      gone++;
    }
  }
  const names = dictAt(ctx, catalog, 'Names');
  if (names?.get(N('JavaScript'))) {
    names.delete(N('JavaScript'));
    gone++;
  }
  return gone;
}

/**
 * Every action on a page, comment, form field or bookmark that runs code or
 * starts something outside the file. A link to a page or a web address is not
 * touched.
 */
export function stripDangerousActions(pdf: PDFDocument): number {
  const { context: ctx } = pdf;
  let gone = 0;
  const clean = (dict: PDFDict) => {
    const action = dictAt(ctx, dict, 'A');
    const kind = nameOf(ctx, action, 'S');
    if (kind && DANGEROUS_ACTIONS.has(kind)) {
      dict.delete(N('A'));
      gone++;
    }
    if (dict.get(N('AA'))) {
      dict.delete(N('AA'));
      gone++;
    }
  };

  for (const page of pdf.getPages()) {
    page.node.delete(N('AA'));
    // a slide-show transition has no place in a document being handed over
    page.node.delete(N('Trans'));
    const list = annotsOf(ctx, page);
    for (let i = 0; list && i < list.size(); i++) {
      const annot = dictOf(ctx, list.get(i));
      if (annot) clean(annot);
    }
  }

  const form = dictAt(ctx, pdf.catalog, 'AcroForm');
  const fields = arrayAt(ctx, form, 'Fields');
  const walkField = (node: PDFObject | undefined) => {
    const field = dictOf(ctx, node);
    if (!field) return;
    clean(field);
    const kids = arrayAt(ctx, field, 'Kids');
    for (let i = 0; kids && i < kids.size(); i++) walkField(kids.get(i));
  };
  for (let i = 0; fields && i < fields.size(); i++) walkField(fields.get(i));

  // bookmarks, and the bookmarks inside them
  const outline = dictAt(ctx, pdf.catalog, 'Outlines');
  const seen = new Set<string>();
  const walkItem = (node: PDFObject | undefined, depth: number) => {
    if (depth > 64) return;
    const item = dictOf(ctx, node);
    if (!item) return;
    const id = String(node);
    if (id !== '[object Object]') {
      if (seen.has(id)) return;
      seen.add(id);
    }
    clean(item);
    walkItem(item.get(N('First')), depth + 1);
    walkItem(item.get(N('Next')), depth + 1);
  };
  walkItem(outline?.get(N('First')), 0);

  return gone;
}

// --- files inside the file --------------------------------------------------------

/** How many names a name tree holds, walking its kids (ISO 32000-1, 7.9.6). */
function nameTreeCount(ctx: PDFContext, node: PDFObject | undefined, depth = 0): number {
  if (depth > 16) return 0;
  const dict = dictOf(ctx, node);
  if (!dict) return 0;
  const names = arrayAt(ctx, dict, 'Names');
  let count = names ? Math.floor(names.size() / 2) : 0;
  const kids = arrayAt(ctx, dict, 'Kids');
  for (let i = 0; kids && i < kids.size(); i++) count += nameTreeCount(ctx, kids.get(i), depth + 1);
  return count;
}

/**
 * Attached files and portfolios: the name tree, the collection entry that shows
 * them as a portfolio, PDF 2.0 associated files (/AF), and the annotations that
 * stand for them (ISO 32000-1, 7.11.4 and 12.7.5).
 */
export function stripAttachments(pdf: PDFDocument): number {
  const { context: ctx, catalog } = pdf;
  let gone = 0;
  const names = dictAt(ctx, catalog, 'Names');
  if (names?.get(N('EmbeddedFiles'))) {
    gone += Math.max(1, nameTreeCount(ctx, names.get(N('EmbeddedFiles'))));
    names.delete(N('EmbeddedFiles'));
  }
  if (catalog.get(N('Collection'))) {
    catalog.delete(N('Collection'));
    gone++;
  }
  const dropAf = (dict: PDFDict | undefined) => {
    if (dict?.get(N('AF'))) dict.delete(N('AF'));
  };
  dropAf(catalog);
  for (const page of pdf.getPages()) {
    dropAf(page.node);
    const list = annotsOf(ctx, page);
    for (let i = list ? list.size() - 1 : -1; i >= 0; i--) {
      const annot = dictOf(ctx, list!.get(i));
      if (!annot) continue;
      dropAf(annot);
      if (nameOf(ctx, annot, 'Subtype') === 'FileAttachment') {
        list!.remove(i);
        gone++;
      }
    }
  }
  return gone;
}

/** Comments that carry a sound, a film, a 3D scene or a rich media clip. */
export function stripRiskyAnnotations(pdf: PDFDocument): number {
  const { context: ctx } = pdf;
  let gone = 0;
  for (const page of pdf.getPages()) {
    const list = annotsOf(ctx, page);
    for (let i = list ? list.size() - 1 : -1; i >= 0; i--) {
      const kind = nameOf(ctx, dictOf(ctx, list!.get(i)), 'Subtype');
      if (kind && RISKY_ANNOTS.has(kind)) {
        list!.remove(i);
        gone++;
      }
    }
  }
  return gone;
}

// --- things the file hides ---------------------------------------------------------

/**
 * Comments and marks the file itself hides, with the pop-ups that belong to
 * them. A form field's widget is left to the form path: taking it out here would
 * leave the field pointing at nothing.
 */
export function removeHiddenAnnotations(pdf: PDFDocument): number {
  const { context: ctx } = pdf;
  let gone = 0;
  for (const page of pdf.getPages()) {
    const list = annotsOf(ctx, page);
    for (let i = list ? list.size() - 1 : -1; i >= 0; i--) {
      const annot = dictOf(ctx, list!.get(i));
      if (!annot) continue;
      if ((numberOf(ctx, annot, 'F') ?? 0) & NOT_SHOWN) {
        if (annot.get(N('FT')) || nameOf(ctx, annot, 'Subtype') === 'Widget') continue;
        const popup = annot.get(N('Popup'));
        list!.remove(i);
        gone++;
        if (popup) removeEntry(list!, popup);
      }
    }
  }
  return gone;
}

/** Optional content: how many layers the file has, and how many start switched off. */
export function countLayers(pdf: PDFDocument): { total: number; hidden: number } {
  const { context: ctx, catalog } = pdf;
  const properties = dictAt(ctx, catalog, 'OCProperties');
  const groups = arrayAt(ctx, properties, 'OCGs');
  const config = dictAt(ctx, properties, 'D');
  const off = arrayAt(ctx, config, 'OFF');
  return { total: groups?.size() ?? 0, hidden: off?.size() ?? 0 };
}

/** A page's own private data: other apps' settings, its thumbnail, its dates. */
export function stripPagePrivateData(pdf: PDFDocument): { pieces: number; thumbnails: number } {
  let pieces = 0;
  let thumbnails = 0;
  for (const page of pdf.getPages()) {
    if (page.node.get(N('PieceInfo'))) {
      page.node.delete(N('PieceInfo'));
      pieces++;
    }
    if (page.node.get(N('LastModified'))) page.node.delete(N('LastModified'));
    if (page.node.get(N('Metadata'))) page.node.delete(N('Metadata'));
    if (page.node.get(N('Thumb'))) {
      page.node.delete(N('Thumb'));
      thumbnails++;
    }
  }
  return { pieces, thumbnails };
}

/**
 * Who made the file: the document information dictionary (ISO 32000-1, 14.3.3)
 * and the XMP block beside it (14.3.2). The title can stay: it is the document's
 * own name, not the sender's.
 */
export function stripIdentity(pdf: PDFDocument, options: { keepTitle?: boolean } = {}): boolean {
  const { context: ctx, catalog } = pdf;
  let found = false;
  const info = (pdf as unknown as { getInfoDict(): PDFDict }).getInfoDict();
  for (const key of ['Author', 'Creator', 'Producer', 'Subject', 'Keywords', 'Trapped', 'CreationDate']) {
    if (info.get(N(key))) {
      info.delete(N(key));
      found = true;
    }
  }
  if (!options.keepTitle && info.get(N('Title'))) {
    info.delete(N('Title'));
    found = true;
  }
  if (catalog.get(N('Metadata'))) {
    catalog.delete(N('Metadata'));
    found = true;
  }
  // a fresh pair, so this copy can't be tied to the file it came from
  // (ISO 32000-1, 14.4: the first string is the permanent identifier)
  const id = PDFHexString.of(Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''));
  ctx.trailerInfo.ID = ctx.obj([id, id]);
  return found;
}

/** How many pictures in the file carry camera, date or location details. */
export function countPhotoDetails(pdf: PDFDocument): number {
  const { context: ctx } = pdf;
  let found = 0;
  for (const [, object] of ctx.enumerateIndirectObjects()) {
    if (!(object instanceof PDFStream)) continue;
    const dict = object.dict;
    if (nameOf(ctx, dict, 'Subtype') !== 'Image') continue;
    const filter = dict.lookup(N('Filter'));
    const names = filter instanceof PDFArray
      ? Array.from({ length: filter.size() }, (_, i) => (filter.lookup(i) as PDFName | undefined)?.decodeText())
      : filter instanceof PDFName ? [filter.decodeText()] : [];
    if (!names.includes('DCTDecode')) continue;
    // the JPEG's own APP1 marker, which is where camera and GPS details live
    const bytes = object.getContents();
    const end = Math.min(bytes.length - 8, 65536);
    for (let i = 0; i < end; i++) {
      if (bytes[i] === 0xff && bytes[i + 1] === 0xe1 && bytes[i + 4] === 0x45 && bytes[i + 5] === 0x78
        && bytes[i + 6] === 0x69 && bytes[i + 7] === 0x66) {
        found++;
        break;
      }
    }
  }
  return found;
}

/** Form fields that carry a digital signature, so a caller can warn before changing the file. */
export function countSignatures(pdf: PDFDocument): number {
  const { context: ctx } = pdf;
  const form = dictAt(ctx, pdf.catalog, 'AcroForm');
  const fields = arrayAt(ctx, form, 'Fields');
  let found = 0;
  const walk = (node: PDFObject | undefined, inherited: boolean) => {
    const field = dictOf(ctx, node);
    if (!field) return;
    const kind = nameOf(ctx, field, 'FT');
    const isSig = kind ? kind === 'Sig' : inherited;
    const kids = arrayAt(ctx, field, 'Kids');
    for (let i = 0; kids && i < kids.size(); i++) walk(kids.get(i), isSig);
    if (isSig && field.get(N('V'))) found++;
  };
  for (let i = 0; fields && i < fields.size(); i++) walk(fields.get(i), false);
  return found;
}

/** An XFA form draws its pages from XML, so it can't be worked on as a PDF. */
export function hasXfa(pdf: PDFDocument): boolean {
  return !!dictAt(pdf.context, pdf.catalog, 'AcroForm')?.get(N('XFA'));
}

// --- drawing a comment into the page ------------------------------------------------

type Matrix = [number, number, number, number, number, number];

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function numbersIn(list: PDFArray | undefined, count: number): number[] | null {
  if (!list || list.size() !== count) return null;
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const value = list.lookup(i);
    if (!(value instanceof PDFNumber)) return null;
    out.push(value.asNumber());
  }
  return out;
}

function matrixOf(ctx: PDFContext, stream: PDFStream): Matrix {
  const values = numbersIn(arrayAt(ctx, stream.dict, 'Matrix'), 6);
  return values ? (values as Matrix) : IDENTITY;
}

function boxOf(ctx: PDFContext, stream: PDFStream): [number, number, number, number] {
  const values = numbersIn(arrayAt(ctx, stream.dict, 'BBox'), 4);
  if (!values) return [0, 0, 1, 1];
  return [Math.min(values[0], values[2]), Math.min(values[1], values[3]), Math.max(values[0], values[2]), Math.max(values[1], values[3])];
}

function rectOf(ctx: PDFContext, dict: PDFDict): [number, number, number, number] | null {
  const values = numbersIn(arrayAt(ctx, dict, 'Rect'), 4);
  if (!values) return null;
  return [Math.min(values[0], values[2]), Math.min(values[1], values[3]), Math.max(values[0], values[2]), Math.max(values[1], values[3])];
}

/** apply `a` first, then `b`, the way two `cm` operators do */
function then(a: Matrix, b: Matrix): Matrix {
  return [
    b[0] * a[0] + b[2] * a[1],
    b[1] * a[0] + b[3] * a[1],
    b[0] * a[2] + b[2] * a[3],
    b[1] * a[2] + b[3] * a[3],
    b[0] * a[4] + b[2] * a[5] + b[4],
    b[1] * a[4] + b[3] * a[5] + b[5],
  ];
}

/**
 * The appearance stream to draw for a comment or a field widget: /AP /N, which
 * is either a stream or a dictionary of states (a checkbox has one per state).
 */
function appearanceOf(ctx: PDFContext, dict: PDFDict): PDFRef | null {
  const ap = dictAt(ctx, dict, 'AP');
  const entry = ap?.get(N('N'));
  if (!entry) return null;
  const asStream = (ref: PDFObject | undefined): PDFRef | null => {
    if (!ref) return null;
    const target = ctx.lookup(ref);
    if (!(target instanceof PDFStream)) return null;
    return ref instanceof PDFRef ? ref : ctx.register(target);
  };
  const direct = asStream(entry);
  if (direct) return direct;
  const states = dictOf(ctx, entry);
  if (!states) return null;
  const wanted = nameOf(ctx, dict, 'AS');
  const chosen = (wanted ? states.get(N(wanted)) : undefined) ?? states.values()[0];
  return asStream(chosen);
}

/** Whether this comment or widget can be drawn at all: an appearance and a box. */
function canDraw(ctx: PDFContext, dict: PDFDict): boolean {
  return !!appearanceOf(ctx, dict) && !!rectOf(ctx, dict);
}

/**
 * Draws one comment or field widget into its page, as the PDF standard places
 * an appearance: its /BBox, after its /Matrix, mapped onto its /Rect
 * (ISO 32000-1, 12.5.5).
 */
function drawAppearance(page: PDFPage, dict: PDFDict): boolean {
  const ctx = page.doc.context;
  const ref = appearanceOf(ctx, dict);
  const rect = rectOf(ctx, dict);
  if (!ref || !rect) return false;
  const stream = ctx.lookup(ref);
  if (!(stream instanceof PDFStream)) return false;
  const [bx0, by0, bx1, by1] = boxOf(ctx, stream);
  const m = matrixOf(ctx, stream);
  // where the box lands once the stream's own matrix has been applied
  const corners = [[bx0, by0], [bx1, by0], [bx0, by1], [bx1, by1]].map(([x, y]) => [
    m[0] * x + m[2] * y + m[4],
    m[1] * x + m[3] * y + m[5],
  ]);
  const minX = Math.min(...corners.map((c) => c[0]));
  const maxX = Math.max(...corners.map((c) => c[0]));
  const minY = Math.min(...corners.map((c) => c[1]));
  const maxY = Math.max(...corners.map((c) => c[1]));
  const sx = maxX - minX > 0 ? (rect[2] - rect[0]) / (maxX - minX) : 1;
  const sy = maxY - minY > 0 ? (rect[3] - rect[1]) / (maxY - minY) : 1;
  const fit: Matrix = [sx, 0, 0, sy, rect[0] - minX * sx, rect[1] - minY * sy];
  const total = then(m, fit);
  const key = page.node.newXObject('Flat', ref);
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(...total),
    drawObject(key),
    popGraphicsState(),
  );
  return true;
}

export interface FlattenReport {
  flattened: number;
  /** Sticky notes, which stay as comments. */
  comments: number;
  /** Links, which stay as links. */
  links: number;
  /** Comments that couldn't be drawn, by kind, with their pop-ups left in place. */
  missed: string[];
}

/**
 * Comments and marks become page content. Links stay links: a flattened link is
 * a box that goes nowhere. Sticky notes stay notes: their text lives in a
 * pop-up, so drawing the icon and dropping the text would lose it.
 */
export function flattenAnnotations(pdf: PDFDocument): FlattenReport {
  const { context: ctx } = pdf;
  const report: FlattenReport = { flattened: 0, comments: 0, links: 0, missed: [] };
  const missed = new Set<string>();

  for (const page of pdf.getPages()) {
    const list = annotsOf(ctx, page);
    for (let i = list ? list.size() - 1 : -1; i >= 0; i--) {
      const annot = dictOf(ctx, list!.get(i));
      if (!annot) continue;
      const kind = nameOf(ctx, annot, 'Subtype');
      if (!kind) continue;
      if (kind === 'Link') {
        report.links++;
        continue;
      }
      if (kind === 'Text') {
        report.comments++;
        continue;
      }
      if (kind === 'Popup' || kind === 'Widget') continue;
      if (!canDraw(ctx, annot) || !drawAppearance(page, annot)) {
        missed.add(kind);
        continue;
      }
      const popup = annot.get(N('Popup'));
      list!.remove(i);
      report.flattened++;
      if (popup) removeEntry(list!, popup);
    }
  }

  report.missed = [...missed];
  return report;
}

export interface FieldReport {
  flattened: number;
  kept: number;
  signatures: number;
  /** Fields that couldn't be drawn, by name, left as they were. */
  missed: string[];
}

/** Where each widget is written, by reference, so its page can be found. */
function pagesOfWidgets(pdf: PDFDocument): Map<string, PDFPage> {
  const { context: ctx } = pdf;
  const found = new Map<string, PDFPage>();
  for (const page of pdf.getPages()) {
    const list = annotsOf(ctx, page);
    for (let i = 0; list && i < list.size(); i++) found.set(String(list.get(i)), page);
  }
  return found;
}

function pageOf(pdf: PDFDocument, widget: PDFDict, ref: PDFObject, known: Map<string, PDFPage>): PDFPage | undefined {
  const byRef = known.get(String(ref));
  if (byRef) return byRef;
  const stated = widget.get(N('P'));
  if (stated) {
    const page = pdf.getPages().find((candidate) => String(candidate.ref) === String(stated));
    if (page) return page;
  }
  // a widget written straight into the field, with no /P: the page that lists it
  for (const page of pdf.getPages()) {
    const list = annotsOf(page.doc.context, page);
    for (let i = 0; list && i < list.size(); i++) {
      if (list.lookup(i) === widget) return page;
    }
  }
  return undefined;
}

/**
 * Form fields become page content: each widget's appearance is drawn where the
 * widget sat, and the field is taken out of the form. A signature field with a
 * signature in it is left alone: its value is the evidence that someone signed.
 */
export function flattenFields(pdf: PDFDocument): FieldReport {
  const { context: ctx, catalog } = pdf;
  const report: FieldReport = { flattened: 0, kept: 0, signatures: 0, missed: [] };
  const form = dictAt(ctx, catalog, 'AcroForm');
  const fields = arrayAt(ctx, form, 'Fields');
  if (!form || !fields) return report;
  const known = pagesOfWidgets(pdf);

  interface Widget { dict: PDFDict; ref: PDFObject; page: PDFPage }
  const keptFields: PDFObject[] = [];

  const walk = (node: PDFObject | undefined, inheritedSig: boolean): boolean => {
    const field = dictOf(ctx, node);
    if (!field) return false;
    const kind = nameOf(ctx, field, 'FT');
    const isSig = kind ? kind === 'Sig' : inheritedSig;
    if (isSig && field.get(N('V'))) {
      report.signatures++;
      return false;
    }
    const kids = arrayAt(ctx, field, 'Kids');
    const widgets: Widget[] = [];
    if (field.get(N('Rect'))) {
      const page = pageOf(pdf, field, node!, known);
      if (page) widgets.push({ dict: field, ref: node!, page });
    }
    for (let i = 0; kids && i < kids.size(); i++) {
      const kid = kids.get(i);
      const dict = dictOf(ctx, kid);
      if (!dict?.get(N('Rect'))) continue;
      const page = pageOf(pdf, dict, kid, known);
      if (page) widgets.push({ dict, ref: kid, page });
    }
    if (!widgets.length) return false;
    // draw only if every widget can be: half a field flattened is worse than none
    if (widgets.some((widget) => !canDraw(ctx, widget.dict))) {
      report.missed.push(nameOf(ctx, field, 'T') ?? '');
      return false;
    }
    for (const widget of widgets) {
      drawAppearance(widget.page, widget.dict);
      const list = annotsOf(widget.page.doc.context, widget.page);
      if (list) removeEntry(list, widget.ref);
      report.flattened++;
    }
    return true;
  };

  for (let i = 0; i < fields.size(); i++) {
    const field = fields.get(i);
    if (!walk(field, false)) keptFields.push(field);
  }
  if (!keptFields.length) catalog.delete(N('AcroForm'));
  else form.set(N('Fields'), ctx.obj(keptFields));
  report.kept = keptFields.length;
  return report;
}

/**
 * Fields are being kept fillable, so only the widgets the file hides are taken
 * out: a hidden field is invisible to the recipient and can carry anything.
 */
export function removeHiddenWidgets(pdf: PDFDocument): number {
  const { context: ctx, catalog } = pdf;
  const form = dictAt(ctx, catalog, 'AcroForm');
  const fields = arrayAt(ctx, form, 'Fields');
  if (!form || !fields) return 0;
  const known = pagesOfWidgets(pdf);
  let gone = 0;
  const hidden = (dict: PDFDict) => ((numberOf(ctx, dict, 'F') ?? 0) & NOT_SHOWN) !== 0;

  const dropWidget = (dict: PDFDict, ref: PDFObject) => {
    const page = pageOf(pdf, dict, ref, known);
    const list = page ? annotsOf(ctx, page) : undefined;
    if (list && removeEntry(list, ref)) gone++;
  };

  /** true when something of the field is still there to keep */
  const keep = (node: PDFObject | undefined): boolean => {
    const field = dictOf(ctx, node);
    if (!field) return false;
    let anyWidget = false;
    let anyKept = false;
    if (field.get(N('Rect'))) {
      anyWidget = true;
      if (hidden(field)) dropWidget(field, node!);
      else anyKept = true;
    }
    const kids = arrayAt(ctx, field, 'Kids');
    for (let i = 0; kids && i < kids.size(); i++) {
      const kid = kids.get(i);
      const dict = dictOf(ctx, kid);
      if (!dict) continue;
      if (dict.get(N('Rect'))) {
        anyWidget = true;
        if (hidden(dict)) dropWidget(dict, kid);
        else anyKept = true;
      } else if (keep(kid)) {
        anyKept = true;
      }
    }
    return !anyWidget || anyKept;
  };

  const kept: PDFObject[] = [];
  for (let i = 0; i < fields.size(); i++) {
    const field = fields.get(i);
    if (keep(field)) kept.push(field);
  }
  form.set(N('Fields'), ctx.obj(kept));
  return gone;
}

/**
 * The author's name on each comment, with the comment itself left readable. A
 * form field's /T is its name, not a person, so fields keep theirs.
 */
export function stripCommentAuthors(pdf: PDFDocument): number {
  const { context: ctx } = pdf;
  let gone = 0;
  for (const page of pdf.getPages()) {
    const list = annotsOf(ctx, page);
    for (let i = 0; list && i < list.size(); i++) {
      const annot = dictOf(ctx, list.get(i));
      if (!annot) continue;
      if (annot.get(N('FT')) || nameOf(ctx, annot, 'Subtype') === 'Widget') continue;
      if (annot.get(N('T'))) {
        annot.delete(N('T'));
        gone++;
      }
    }
  }
  return gone;
}
