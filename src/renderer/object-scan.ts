// SPDX-License-Identifier: GPL-3.0-or-later
// Lists the objects the PDF itself drew on a page, without any
// content-stream surgery. Only the top-level content stream is selectable;
// objects painted through a Form XObject (paintXObject) are reported but
// left unavailable (greyed) — the way other PDF editors show them.
//
// Non-text objects come from the pdf.js operator list: a PDFOperatorList
// ({ fnArray, argsArray }), whose fnArray holds numeric OPS codes, not
// names. Path points are rebuilt through the save/restore/transform ops
// so bboxes come out in PDF user space (the same space the text runs from
// text-finder.ts use). Text objects come from pageRuns().
//
// opIndex identifies an object within one scan of one page render. It is
// session-ephemeral: callers must convert it to an Annot or exporter job
// immediately and never persist it (see PageObject).

import { OPS } from './pdf';
import type { PDFPageProxy } from './pdf';
import { pageRuns, runBox } from './text-finder';
import type { Box } from './types';

export interface PageObject {
  kind: 'text' | 'image' | 'shape' | 'shading';
  /** Bounding box in PDF user space (1 unit = 1 point = 1/72 inch). */
  box: Box;
  /** Index within the scanned operator/run list — never persisted. */
  opIndex: number;
  /** True for objects we can see but cannot edit (inside a Form XObject). */
  unavailable?: boolean;
  /**
   * Images only: intrinsic pixel size when the operator list carries it, and
   * the name of the picture object the op paints.
   */
  image?: { widthPx?: number; heightPx?: number; ref?: string };
  /** Shading only: true when the box is the page box, not a clip path. */
  shading?: { approx: boolean };
}

export const ALL_KINDS: PageObject['kind'][] = ['text', 'image', 'shape', 'shading'];

export function available(obj: PageObject): boolean {
  return !obj.unavailable;
}

/** A 2x3 transformation matrix: [a b c d e f]. */
type Mat = number[];
type Pt = { x: number; y: number };

const identity = (): Mat => [1, 0, 0, 1, 0, 0];

/** Matrix product a x b (apply b first, then a), PDF concatenation order. */
function compose(a: Mat, b: Mat): Mat {
  const [a1, b1, c1, d1, e1, f1] = a;
  const [a2, b2, c2, d2, e2, f2] = b;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

function applyPoint(m: Mat, x: number, y: number): Pt {
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

function boxFromPoints(pts: Pt[], ctm: Mat): Box {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const p of pts) {
    const q = applyPoint(ctm, p.x, p.y);
    x0 = Math.min(x0, q.x);
    y0 = Math.min(y0, q.y);
    x1 = Math.max(x1, q.x);
    y1 = Math.max(y1, q.y);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Bbox of the unit square mapped through m (how pdf.js places images). */
function unitBox(m: Mat): Box {
  return boxFromPoints([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }], m);
}

function isMat(v: unknown): v is Mat {
  return Array.isArray(v) && v.length >= 6 && v.every((n) => typeof n === 'number');
}

interface ImgLike {
  width?: number;
  height?: number;
}

function imageInfo(args: unknown[]): PageObject['image'] {
  const first = args[0] as ImgLike | string | undefined;
  const info: NonNullable<PageObject['image']> = {};
  // a named picture's op carries [name, width, height]; an inline one carries
  // the picture itself, which has no name to recognise it by
  if (typeof first === 'string') info.ref = first;
  const inline = typeof first === 'object' && first !== null ? first : undefined;
  const w = typeof args[1] === 'number' ? args[1] : inline?.width;
  const h = typeof args[2] === 'number' ? args[2] : inline?.height;
  if (typeof w === 'number') info.widthPx = w;
  if (typeof h === 'number') info.heightPx = h;
  return Object.keys(info).length ? info : undefined;
}

/**
 * Enumerate the native objects on one page. This is the only entry
 * point: callers act on the results immediately (see the header note on
 * opIndex lifetimes).
 */
export async function scanPageObjects(page: PDFPageProxy): Promise<PageObject[]> {
  const [text, nonText] = await Promise.all([scanText(page), scanNonText(page)]);
  return [...nonText, ...text];
}

/**
 * Just the objects the page draws, with no text runs: what picking a picture
 * needs, and cheaper than the whole page because the words are read separately.
 */
export async function scanPageDrawn(page: PDFPageProxy): Promise<PageObject[]> {
  return scanNonText(page);
}

async function scanText(page: PDFPageProxy): Promise<PageObject[]> {
  const runs = await pageRuns(page);
  const out: PageObject[] = [];
  runs.forEach((run, i) => {
    const box = runBox(run, 0);
    if (box.w > 0 && box.h > 0) out.push({ kind: 'text', box, opIndex: i });
  });
  return out;
}

async function scanNonText(page: PDFPageProxy): Promise<PageObject[]> {
  const list = await page.getOperatorList();
  const { fnArray, argsArray } = list;
  const objects: PageObject[] = [];
  const ctmStack: Mat[] = [];
  let ctm = identity();
  let path: Pt[] = [];
  let clipBox: Box | null = null;
  /** Index of the last constructPath, until the op after it says what it was for. */
  let pendingAt = -1;

  const flushShape = (opIndex: number) => {
    if (path.length >= 2) {
      const box = boxFromPoints(path, ctm);
      if (box.w > 0 && box.h > 0) objects.push({ kind: 'shape', box, opIndex });
    }
    path = [];
  };

  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const args = argsArray[i] as unknown[];

    // pdf.js bundles a whole path into one constructPath op, and the operator
    // that follows says what the path was for: a clip, a shading's clip box,
    // or a painted shape when no separate fill op follows.
    if (pendingAt >= 0) {
      const at = pendingAt;
      pendingAt = -1;
      if (fn === OPS.clip || fn === OPS.shadingFill) {
        if (path.length >= 2) clipBox = boxFromPoints(path, ctm);
        path = [];
      } else if (fn === OPS.endPath) {
        path = [];
      } else if (fn !== OPS.fill && fn !== OPS.stroke && fn !== OPS.fillStroke && fn !== OPS.eoFill && fn !== OPS.eoFillStroke) {
        flushShape(at);
      }
    }

    switch (fn) {
      case OPS.save:
        ctmStack.push(ctm.slice());
        break;
      case OPS.restore:
        ctm = ctmStack.pop() ?? identity();
        break;
      case OPS.transform: {
        // pdf.js passes the matrix as the op's own operands ([a b c d e f]);
        // some builds wrap it in an array
        const m = isMat(args) ? args : isMat(args[0]) ? args[0] : null;
        if (m) ctm = compose(ctm, m);
        break;
      }
      case OPS.moveTo:
      case OPS.lineTo:
        path.push({ x: args[0] as number, y: args[1] as number });
        break;
      case OPS.curveTo:
        path.push({ x: args[0] as number, y: args[1] as number });
        path.push({ x: args[2] as number, y: args[3] as number });
        path.push({ x: args[4] as number, y: args[5] as number });
        break;
      case OPS.curveTo2:
        path.push({ x: args[0] as number, y: args[1] as number });
        path.push({ x: args[2] as number, y: args[3] as number });
        break;
      case OPS.curveTo3:
        path.push({ x: args[0] as number, y: args[1] as number });
        path.push({ x: args[2] as number, y: args[3] as number });
        break;
      case OPS.closePath:
        break;
      case OPS.constructPath: {
        // pdf.js bundles a whole path into one op. Its operands are
        // [opCount, [commandList], minMax]; minMax is [x0, y0, x1, y1] in the
        // space of the path, so it is the box we want. Without it, take every
        // pair of numbers in the command list as a point.
        const minMax = args[2] as ArrayLike<number> | undefined;
        if (minMax && typeof minMax.length === 'number' && minMax.length === 4 && typeof minMax[0] === 'number') {
          path = [{ x: minMax[0], y: minMax[1] }, { x: minMax[2], y: minMax[3] }];
        } else {
          const list = args[1] as ArrayLike<ArrayLike<number>> | undefined;
          const flat = list && typeof list.length === 'number' ? Array.from(list[0] ?? []) : [];
          const nums = flat.filter((n) => typeof n === 'number');
          path = [];
          for (let k = 0; k + 1 < nums.length; k += 2) path.push({ x: nums[k], y: nums[k + 1] });
        }
        pendingAt = i;
        break;
      }
      case OPS.rectangle: {
        const [x, y, w, h] = args as number[];
        path.push({ x, y }, { x: x + w, y: y + h });
        break;
      }
      case OPS.fill:
      case OPS.stroke:
      case OPS.fillStroke:
      case OPS.eoFill:
      case OPS.eoFillStroke:
        flushShape(i);
        break;
      case OPS.endPath:
        path = [];
        break;
      case OPS.clip:
      case OPS.eoClip:
        // Clipping intersects the current clip with this path but does not
        // consume it (endPath follows); remember it for a following shFill.
        if (path.length >= 2) clipBox = boxFromPoints(path, ctm);
        break;
      case OPS.shadingFill: {
        const hadClip = clipBox !== null;
        const box = clipBox ?? pageBox(page);
        clipBox = null;
        path = [];
        if (box.w > 0 && box.h > 0) {
          objects.push({ kind: 'shading', box, opIndex: i, shading: { approx: !hadClip } });
        }
        break;
      }
      case OPS.paintImageXObject: {
        // args are [image] (transform already applied via OPS.transform) or
        // [image, transform] depending on the pdf.js version's evaluator.
        const m = isMat(args[1]) ? args[1] : ctm;
        const box = unitBox(m);
        if (box.w > 0 && box.h > 0) {
          objects.push({ kind: 'image', box, opIndex: i, image: imageInfo(args) });
        }
        break;
      }
      case OPS.paintInlineImageXObject:
        // An inline picture (BI ... EI) is drawn inside the page's content
        // stream, not through a named XObject, so the save has nothing to
        // point at when it is asked to move or remove one: it either leaves
        // the picture where it was or refuses the file. Left out of what can
        // be picked until it can be edited for real.
        break;
      case OPS.paintXObject:
        // A Form XObject: its contents are not in this operator list, so
        // we can show where it lands but cannot edit inside it.
        objects.push({ kind: 'image', box: unitBox(ctm), opIndex: i, unavailable: true });
        break;
      default:
        break;
    }
  }
  return objects;
}

function pageBox(page: PDFPageProxy): Box {
  const vp = page.getViewport({ scale: 1 });
  return { x: 0, y: 0, w: vp.width, h: vp.height };
}
