// SPDX-License-Identifier: GPL-3.0-or-later
// Marks made in other apps: drawings, shapes, stamps, text marks and the
// like that Acrobat, Okular, Preview, Xodo and others save as PDF
// annotations (issue #42). InkLeaf picks them up when a file is opened, so
// they can be clicked on and deleted like its own.
//
// The file keeps drawing them (the PDF knows best how they look); a deleted
// one is hidden from pdf.js's drawing of the page at once, and taken out of
// the file when it's saved. Sticky notes are handled as comments instead
// (document.ts), and links and form fields aren't marks.

import { PDFArray, PDFDict, PDFName, PDFNumber, PDFPage } from 'pdf-lib';
import { newId } from './geometry';
import type { PDFDocumentProxy } from './pdf';
import type { OtherAnnot } from './types';

/** The kinds of annotation that count as marks someone can delete. */
const MARK_KINDS = new Set([
  'Ink', 'Square', 'Circle', 'Line', 'Polygon', 'PolyLine', 'FreeText', 'Stamp',
  'Highlight', 'Underline', 'StrikeOut', 'Squiggly', 'Caret', 'FileAttachment', 'Sound', 'Redact',
]);

/** Annotation flags that keep it off the screen anyway (Hidden, NoView). */
const NOT_SHOWN = 2 | 32;

interface PdfjsAnnotation {
  subtype?: string;
  rect?: number[];
  id?: string;
  annotationFlags?: number;
  titleObj?: { str?: string };
  contentsObj?: { str?: string };
}

/** The other apps' marks on each page of a file, by zero-based page index. */
export async function otherMarksIn(pdf: PDFDocumentProxy): Promise<Map<number, OtherAnnot[]>> {
  const found = new Map<number, OtherAnnot[]>();
  await Promise.all(Array.from({ length: pdf.numPages }, async (_, index) => {
    try {
      const page = await pdf.getPage(index + 1);
      const list = (await page.getAnnotations({ intent: 'display' })) as PdfjsAnnotation[];
      const marks = list
        .filter((a) => a.subtype && MARK_KINDS.has(a.subtype) && a.rect && a.id && !((a.annotationFlags ?? 0) & NOT_SHOWN))
        .map((a): OtherAnnot => {
          const [x0, y0, x1, y1] = a.rect!;
          return {
            id: newId('other'), type: 'other', subtype: a.subtype!, fileRef: a.id!,
            x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0),
            ...(a.titleObj?.str ? { author: a.titleObj.str } : {}),
            ...(a.contentsObj?.str ? { contents: a.contentsObj.str } : {}),
          };
        });
      if (marks.length) found.set(index, marks);
    } catch {
      // a page whose annotations can't be read: nothing to pick up there
    }
  }));
  return found;
}

/**
 * Has pdf.js leave some of a file's annotations out when it draws a page:
 * the ones deleted here. pdf.js does the same for annotations its own
 * editor is replacing, through `modifiedIds`; this sets that list.
 */
export function hideDeleted(pdf: PDFDocumentProxy, deleted: () => Set<string>) {
  const storage = pdf.annotationStorage as unknown as object;
  let last = '';
  let value = { ids: new Set<string>(), hash: '' };
  Object.defineProperty(storage, 'modifiedIds', {
    configurable: true,
    get() {
      const ids = deleted();
      const hash = [...ids].sort().join(',');
      if (hash !== last) {
        last = hash;
        value = { ids, hash: hash ? `inkleaf:${hash}` : '' };
      }
      return value;
    },
  });
}

/**
 * Takes deleted marks out of a saved page. They're found by kind and place,
 * which stay the same however the file's objects get renumbered on the way.
 */
export function removeFromPage(page: PDFPage, deleted: readonly OtherAnnot[]) {
  if (!deleted.length) return;
  const ctx = page.doc.context;
  const list = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  if (!list) return;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
  const matches = (dict: PDFDict) => {
    const kind = dict.lookupMaybe(PDFName.of('Subtype'), PDFName)?.decodeText();
    const rect = dict.lookupMaybe(PDFName.of('Rect'), PDFArray)?.asArray()
      .map((n) => (ctx.lookup(n) instanceof PDFNumber ? (ctx.lookup(n) as PDFNumber).asNumber() : NaN));
    if (!kind || !rect || rect.length !== 4) return false;
    const box = { x: Math.min(rect[0], rect[2]), y: Math.min(rect[1], rect[3]), w: Math.abs(rect[2] - rect[0]), h: Math.abs(rect[3] - rect[1]) };
    return deleted.some((d) => d.subtype === kind && near(d.x, box.x) && near(d.y, box.y) && near(d.w, box.w) && near(d.h, box.h));
  };
  const gone = new Set<string>();
  for (let i = 0; i < list.size(); i++) {
    const dict = list.lookupMaybe(i, PDFDict);
    if (!dict || !matches(dict)) continue;
    gone.add(list.get(i).toString());
    // its pop-up window goes with it
    const popup = dict.get(PDFName.of('Popup'));
    if (popup) gone.add(popup.toString());
  }
  for (let i = list.size() - 1; i >= 0; i--) {
    if (gone.has(list.get(i).toString())) list.remove(i);
  }
}
