// SPDX-License-Identifier: GPL-3.0-or-later
import { measureText } from './fonts';
import type { Annot, Box, ImageAnnot, ReplaceAnnot, TextAnnot } from './types';

export type Point = [number, number];

const RAD = Math.PI / 180;

export function normBox(x0: number, y0: number, x1: number, y1: number): Box {
  return { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
}

export function boxContains(b: Box, x: number, y: number, pad = 0): boolean {
  return x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad;
}

export function unionBox(points: Point[], pad = 0): Box {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of points) {
    x0 = Math.min(x0, x); y0 = Math.min(y0, y);
    x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  }
  return { x: x0 - pad, y: y0 - pad, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 };
}

/** Rotates a vector counter-clockwise (y up) by `deg`. */
export function rotateVec(x: number, y: number, deg: number): Point {
  const c = Math.cos(deg * RAD), s = Math.sin(deg * RAD);
  return [x * c - y * s, x * s + y * c];
}

// --- text frames -----------------------------------------------------------
// Text lives in its own little frame: origin at the top-left of the first
// line, x along the line, y going *down* the lines, turned by `angle`.

type Frame = Pick<TextAnnot, 'x' | 'y' | 'angle'>;

export function frameToUser(f: Frame, lx: number, ly: number): Point {
  const [dx, dy] = rotateVec(lx, -ly, f.angle);
  return [f.x + dx, f.y + dy];
}

export function userToFrame(f: Frame, ux: number, uy: number): Point {
  const [lx, ly] = rotateVec(ux - f.x, uy - f.y, -f.angle);
  return [lx, -ly];
}

/** The text block in its own frame, including any background padding. */
function textFrameBox(a: TextAnnot | ReplaceAnnot) {
  const { width, height } = measureText(a);
  const pad = a.background ? a.size * 0.18 : 0;
  return { x0: -pad, y0: -pad, x1: width + pad, y1: height + pad };
}

export function textBounds(a: TextAnnot | ReplaceAnnot): Box {
  const b = textFrameBox(a);
  return unionBox([
    frameToUser(a, b.x0, b.y0),
    frameToUser(a, b.x1, b.y0),
    frameToUser(a, b.x0, b.y1),
    frameToUser(a, b.x1, b.y1),
  ]);
}

/** Width/height of an image as it appears on the page, before box rotation. */
export function imageLocalSize(a: ImageAnnot): { lw: number; lh: number } {
  if (isQuarterTurn(a.angle)) {
    const sideways = Math.abs(Math.round(a.angle / 90)) % 2 === 1;
    return sideways ? { lw: a.h, lh: a.w } : { lw: a.w, lh: a.h };
  }
  // the largest picture of the right shape that, turned, fits the box
  const rad = (a.angle * Math.PI) / 180;
  const c = Math.abs(Math.cos(rad)), s = Math.abs(Math.sin(rad));
  const r = a.ratio && a.ratio > 0 ? a.ratio : a.w / a.h;
  const lh = Math.min(a.w / (r * c + s), a.h / (r * s + c));
  return { lw: r * lh, lh };
}

/**
 * The round-arrow handle for turning a picture, in the page's screen
 * coordinates (`unit` is one CSS pixel in them). It sits above the picture,
 * or below it when the picture is too close to the top of the page.
 */
export function turnHandle(corners: Point[], unit: number, pageHeight: number): { centre: Point; knob: Point; edge: Point; radius: number } {
  const xs = corners.map((c) => c[0]), ys = corners.map((c) => c[1]);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const top = Math.min(...ys) - 4 * unit, bottom = Math.max(...ys) + 4 * unit;
  const gap = 26 * unit, radius = 11 * unit;
  const above = top - gap - radius >= 0 || bottom + gap + radius > pageHeight;
  return {
    centre: [cx, cy],
    knob: [cx, above ? top - gap : bottom + gap],
    edge: [cx, above ? top : bottom],
    radius,
  };
}

/** An angle as people describe it: clockwise on screen, from -179 to 180. PDF counts the other way. */
export function clockwiseDegrees(angle: number): number {
  let d = -angle % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

function isQuarterTurn(angle: number): boolean {
  return Math.abs(angle / 90 - Math.round(angle / 90)) < 1e-9;
}

/**
 * The same picture turned to `angle` (degrees, anticlockwise as PDF counts
 * them), around its centre, with its box grown or shrunk to cover it.
 */
export function turnImage(a: ImageAnnot, angle: number): ImageAnnot {
  const { lw, lh } = imageLocalSize(a);
  const turned = ((angle % 360) + 360) % 360;
  const rad = (turned * Math.PI) / 180;
  const c = Math.abs(Math.cos(rad)), s = Math.abs(Math.sin(rad));
  const w = lw * c + lh * s, h = lw * s + lh * c;
  const cx = a.x + a.w / 2, cy = a.y + a.h / 2;
  return { ...a, angle: turned, ratio: lw / lh, x: cx - w / 2, y: cy - h / 2, w, h };
}

/** Marks that tint the page under them (multiplied in), so they go below everything else. */
export function tints(a: Annot): boolean {
  return a.type === 'highlight' || (a.type === 'markup' && a.kind === 'highlight');
}

// --- bounds & hit testing ----------------------------------------------------

export function annotBounds(a: Annot): Box {
  switch (a.type) {
    case 'ink':
      return unionBox(a.points, a.width / 2);
    case 'line':
    case 'arrow': {
      const pad = a.type === 'arrow' ? Math.max(a.width * 3, 8) : a.width / 2;
      return unionBox([[a.x1, a.y1], [a.x2, a.y2]], pad);
    }
    case 'text':
    case 'replace':
      return textBounds(a);
    default:
      return { x: a.x, y: a.y, w: a.w, h: a.h };
  }
}

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** Does a click at (x, y) user space land on this annotation? `tol` is in points. */
export function hitTest(a: Annot, x: number, y: number, tol: number): boolean {
  switch (a.type) {
    case 'ink': {
      const reach = a.width / 2 + tol;
      if (a.points.length === 1) return Math.hypot(x - a.points[0][0], y - a.points[0][1]) <= reach;
      for (let i = 1; i < a.points.length; i++) {
        const [x1, y1] = a.points[i - 1], [x2, y2] = a.points[i];
        if (distToSegment(x, y, x1, y1, x2, y2) <= reach) return true;
      }
      return false;
    }
    case 'line':
    case 'arrow':
      return distToSegment(x, y, a.x1, a.y1, a.x2, a.y2) <= a.width / 2 + tol;
    case 'rect': {
      if (a.fill) return boxContains(a, x, y, tol);
      const edge = a.width / 2 + tol;
      const outer = boxContains(a, x, y, edge);
      const inner = a.w > edge * 2 && a.h > edge * 2 &&
        x > a.x + edge && x < a.x + a.w - edge && y > a.y + edge && y < a.y + a.h - edge;
      return outer && !inner;
    }
    case 'ellipse': {
      const rx = a.w / 2, ry = a.h / 2;
      if (rx <= 0 || ry <= 0) return false;
      const cx = a.x + rx, cy = a.y + ry;
      const r = Math.hypot((x - cx) / rx, (y - cy) / ry);
      if (a.fill) return r <= 1 + tol / Math.min(rx, ry);
      return Math.abs(r - 1) * Math.min(rx, ry) <= a.width / 2 + tol;
    }
    case 'text':
    case 'replace': {
      const b = textFrameBox(a);
      const [lx, ly] = userToFrame(a, x, y);
      return lx >= b.x0 - tol && lx <= b.x1 + tol && ly >= b.y0 - tol && ly <= b.y1 + tol;
    }
    case 'markup':
      // on one of its lines, not in the gaps between them
      return a.lines.some((line) => boxContains(line, x, y, tol));
    default:
      return boxContains(a, x, y, tol);
  }
}

/**
 * Where a text mark's line goes on one line of words, in user space: under
 * them for an underline, through their middle for a strike-out. "Down" is
 * down as the words read, which on a turned page isn't down the page.
 */
export function markupStroke(line: Box, kind: 'underline' | 'strike', angle: number): { from: Point; to: Point; width: number } {
  const sideways = angle % 180 !== 0;
  const along = sideways ? line.h : line.w;
  const across = sideways ? line.w : line.h;
  const [rx, ry] = rotateVec(1, 0, angle);
  const [dx, dy] = rotateVec(0, -1, angle);
  const cx = line.x + line.w / 2, cy = line.y + line.h / 2;
  // a line of words is boxed with room for descenders: the strike sits a
  // little above the middle, the underline just above the bottom
  const down = kind === 'underline' ? across * 0.4 : -across * 0.08;
  const mx = cx + dx * down, my = cy + dy * down;
  return {
    from: [mx - (rx * along) / 2, my - (ry * along) / 2],
    to: [mx + (rx * along) / 2, my + (ry * along) / 2],
    width: Math.max(0.6, across * 0.07),
  };
}

// --- moving & resizing -------------------------------------------------------

export function moveAnnot<T extends Annot>(a: T, dx: number, dy: number): T {
  switch (a.type) {
    case 'ink':
      return { ...a, points: a.points.map(([x, y]) => [x + dx, y + dy]) };
    case 'line':
    case 'arrow':
      return { ...a, x1: a.x1 + dx, y1: a.y1 + dy, x2: a.x2 + dx, y2: a.y2 + dy };
    case 'markup':
      return { ...a, x: a.x + dx, y: a.y + dy, lines: a.lines.map((l) => ({ ...l, x: l.x + dx, y: l.y + dy })) };
    // a replacement's cover stays where the original text was; only the new
    // words move
    default:
      return { ...a, x: a.x + dx, y: a.y + dy };
  }
}

/** Corner handles for box-like annotations, endpoints for lines. */
export function handlesFor(a: Annot): Point[] {
  switch (a.type) {
    case 'line':
    case 'arrow':
      return [[a.x1, a.y1], [a.x2, a.y2]];
    case 'rect':
    case 'ellipse':
    case 'highlight':
    case 'whiteout':
    case 'redact':
    case 'image':
    case 'stamp':
    case 'field':
      return [[a.x, a.y], [a.x + a.w, a.y], [a.x, a.y + a.h], [a.x + a.w, a.y + a.h]];
    default:
      return [];
  }
}

/** Drags handle `index` (from handlesFor) to (x, y). */
export function dragHandle<T extends Annot>(a: T, index: number, x: number, y: number, keepRatio: boolean): T {
  if (a.type === 'line' || a.type === 'arrow') {
    return index === 0 ? { ...a, x1: x, y1: y } : { ...a, x2: x, y2: y };
  }
  if (!('w' in a)) return a;

  const corners = handlesFor(a);
  const [fx, fy] = corners[3 - index]; // the opposite corner stays put
  let box = normBox(fx, fy, x, y);

  if (keepRatio && a.w > 0 && a.h > 0) {
    const ratio = a.w / a.h;
    const w = Math.max(box.w, box.h * ratio);
    const h = w / ratio;
    box = normBox(fx, fy, fx + Math.sign(x - fx || 1) * w, fy + Math.sign(y - fy || 1) * h);
  }
  const min = 2;
  return { ...a, ...box, w: Math.max(box.w, min), h: Math.max(box.h, min) };
}

/** Drops points closer than `minDist` to keep pen strokes light. */
export function simplifyStroke(points: Point[], minDist: number): Point[] {
  if (points.length < 3) return points;
  const out: Point[] = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const [lx, ly] = out[out.length - 1];
    if (Math.hypot(points[i][0] - lx, points[i][1] - ly) >= minDist) out.push(points[i]);
  }
  out.push(points[points.length - 1]);
  return out;
}

/**
 * How far down a page, as shown, a bookmark or link lands: from 0 (the top)
 * to 1 (the bottom). PDFs say where with a spot in the page's own
 * coordinates (`left` and `top`, either of which may be missing), measured
 * from the page's bottom-left corner before it's turned. `box` is the part
 * of the page that shows and `rotation` how far it's turned clockwise.
 * Undefined when the PDF doesn't say, which means the top of the page.
 */
export function downThePage(box: Box, rotation: number, left: number | null, top: number | null): number | undefined {
  const fraction = (v: number) => Math.min(1, Math.max(0, v));
  switch (((rotation % 360) + 360) % 360) {
    case 0: return top === null ? undefined : fraction((box.y + box.h - top) / box.h);
    case 180: return top === null ? undefined : fraction((top - box.y) / box.h);
    // turned on its side, the page's left edge becomes the top (or the bottom)
    case 90: return left === null ? undefined : fraction((left - box.x) / box.w);
    case 270: return left === null ? undefined : fraction((box.x + box.w - left) / box.w);
    default: return undefined;
  }
}

/** The other way round: the `left` and `top` to write in a PDF so it lands `down` the page. */
export function spotOnPage(box: Box, rotation: number, down: number): { left: number | null; top: number | null } {
  switch (((rotation % 360) + 360) % 360) {
    case 90: return { left: box.x + down * box.w, top: null };
    case 180: return { left: null, top: box.y + down * box.h };
    case 270: return { left: box.x + box.w - down * box.w, top: null };
    default: return { left: null, top: box.y + box.h - down * box.h };
  }
}

export function newId(prefix = 'a'): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-3)}`;
}
