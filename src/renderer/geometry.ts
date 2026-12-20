// SPDX-License-Identifier: GPL-3.0-or-later
import { measureText } from './fonts';
import type { Annot, Box, CalloutAnnot, ImageAnnot, InkAnnot, InkStroke, MarkupKind, ReplaceAnnot, TextAnnot } from './types';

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
function textFrameBox(a: TextAnnot | ReplaceAnnot | CalloutAnnot) {
  const { width, height } = measureText(a);
  const pad = a.background ? a.size * 0.18 : 0;
  return { x0: -pad, y0: -pad, x1: width + pad, y1: height + pad };
}

export function textBounds(a: TextAnnot | ReplaceAnnot | CalloutAnnot): Box {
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
      return unionBox(inkStrokes(a).flatMap((s) => s.points), (a.width * MAX_PRESS) / 2);
    case 'line':
    case 'arrow': {
      const pad = a.type === 'arrow' ? Math.max(a.width * 3, 8) : a.width / 2;
      return unionBox([[a.x1, a.y1], [a.x2, a.y2]], pad);
    }
    case 'poly':
      return unionBox(a.points, a.width / 2);
    case 'text':
    case 'replace':
    case 'callout':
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
    case 'ink':
      return strokeAt(a, x, y, tol) >= 0;
    case 'line':
    case 'arrow':
      return distToSegment(x, y, a.x1, a.y1, a.x2, a.y2) <= a.width / 2 + tol;
    case 'poly': {
      const edge = a.width / 2 + tol;
      for (let i = 1; i < a.points.length; i++) {
        const [x0, y0] = a.points[i - 1], [x1, y1] = a.points[i];
        if (distToSegment(x, y, x0, y0, x1, y1) <= edge) return true;
      }
      if (a.closed && a.points.length > 2) {
        const [x0, y0] = a.points[a.points.length - 1], [x1, y1] = a.points[0];
        return distToSegment(x, y, x0, y0, x1, y1) <= edge;
      }
      return false;
    }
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
    case 'replace':
    case 'callout': {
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

/**
 * The path a text mark is drawn along, in user space: two points for an
 * underline or a strike-out, a zigzag for a squiggly underline. Draw it as a
 * polyline so the screen and the saved PDF use the same points.
 */
export function markupPath(line: Box, kind: MarkupKind, angle: number): { points: Point[]; width: number } {
  // a highlight is a filled box, not a stroke, so it never reaches here: the
  // two that do draw a line, and a squiggly draws a wavy one
  const stroke = markupStroke(line, kind === 'strike' ? 'strike' : 'underline', angle);
  if (kind !== 'squiggly') return { points: [stroke.from, stroke.to], width: stroke.width };
  const [ax, ay] = stroke.from;
  const [bx, by] = stroke.to;
  const length = Math.hypot(bx - ax, by - ay);
  if (length < 1) return { points: [stroke.from, stroke.to], width: stroke.width };
  // the waves are as tall as the line is thick, and never finer than 2 points
  const amplitude = Math.max(0.7, stroke.width * 1.4);
  const steps = Math.max(4, Math.round(length / Math.max(2, amplitude * 1.6)));
  const nx = -(by - ay) / length, ny = (bx - ax) / length;
  const points: Point[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    // the two ends sit on the line, so the mark starts and stops where the words do
    const off = i === 0 || i === steps ? 0 : (i % 2 ? amplitude : -amplitude);
    points.push([ax + (bx - ax) * t + nx * off, ay + (by - ay) * t + ny * off]);
  }
  return { points, width: Math.max(0.5, stroke.width * 0.85) };
}

/**
 * The outline of a cloud mark around a box: scallops all the way round, in
 * user space, drawn as a closed polyline so the screen and the saved PDF use
 * the same points.
 */
export function cloudPath(b: Box, bump = 14): Point[] {
  const step = Math.max(6, bump);
  const points: Point[] = [];
  // one edge of the box: scallops of about `step` wide, bulging outwards along (nx, ny)
  const edge = (x0: number, y0: number, x1: number, y1: number, nx: number, ny: number) => {
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 0.5) return;
    const count = Math.max(1, Math.round(len / step));
    const seg = len / count;
    const ux = (x1 - x0) / len, uy = (y1 - y0) / len;
    const pieces = 4;
    for (let i = 0; i < count; i++) {
      const ax = x0 + ux * seg * i, ay = y0 + uy * seg * i;
      const mx = ax + (ux * seg) / 2, my = ay + (uy * seg) / 2;
      for (let k = 0; k <= pieces; k++) {
        const a = (Math.PI * k) / pieces;
        points.push([
          mx + ux * Math.cos(a) * (seg / 2) + nx * Math.sin(a) * (seg / 2),
          my + uy * Math.cos(a) * (seg / 2) + ny * Math.sin(a) * (seg / 2),
        ]);
      }
    }
  };
  edge(b.x, b.y + b.h, b.x + b.w, b.y + b.h, 0, 1);
  edge(b.x + b.w, b.y + b.h, b.x + b.w, b.y, 1, 0);
  edge(b.x + b.w, b.y, b.x, b.y, 0, -1);
  edge(b.x, b.y, b.x, b.y + b.h, -1, 0);
  return points;
}

/** The corner of a box nearest a point: where a callout's pointer starts. */
export function nearestCorner(b: Box, p: Point): Point {
  const xs = [b.x, b.x + b.w], ys = [b.y, b.y + b.h];
  let best: Point = [xs[0], ys[0]];
  let bestD = Infinity;
  for (const x of xs) {
    for (const y of ys) {
      const d = Math.hypot(x - p[0], y - p[1]);
      if (d < bestD) { bestD = d; best = [x, y]; }
    }
  }
  return best;
}

// --- moving & resizing -------------------------------------------------------

export function moveAnnot<T extends Annot>(a: T, dx: number, dy: number): T {
  switch (a.type) {
    case 'ink':
      return mapInk(a, ([x, y]) => [x + dx, y + dy]) as T;
    case 'line':
    case 'arrow':
      return { ...a, x1: a.x1 + dx, y1: a.y1 + dy, x2: a.x2 + dx, y2: a.y2 + dy };
    case 'poly':
      return { ...a, points: a.points.map(([x, y]): [number, number] => [x + dx, y + dy]) };
    case 'markup':
      return { ...a, x: a.x + dx, y: a.y + dy, lines: a.lines.map((l) => ({ ...l, x: l.x + dx, y: l.y + dy })) };
    // a replacement's cover stays where the original text was; only the new
    // words move
    default:
      return { ...a, x: a.x + dx, y: a.y + dy };
  }
}

/**
 * How far a line of text starting at (x, y) and running at `angle` can go
 * before it leaves the page (`box`, the part that shows), in points.
 */
export function roomAlong(box: Box, x: number, y: number, angle: number): number {
  const [dx, dy] = rotateVec(1, 0, angle);
  let room = Infinity;
  if (dx > 1e-6) room = Math.min(room, (box.x + box.w - x) / dx);
  if (dx < -1e-6) room = Math.min(room, (box.x - x) / dx);
  if (dy > 1e-6) room = Math.min(room, (box.y + box.h - y) / dy);
  if (dy < -1e-6) room = Math.min(room, (box.y - y) / dy);
  return Math.max(0, room);
}

/** The narrowest a wrapping text box can be made, in points. */
export const MIN_TEXT_WIDTH = 24;

// --- handwriting ---------------------------------------------------------------

/** A pen stroke is drawn this many times its set width where pressed hardest, and down to MIN_PRESS times where barely touching. */
export const MAX_PRESS = 1.6;
export const MIN_PRESS = 0.4;

/** How wide a stroke is where the pen pressed this hard (0–1); without pressure, its set width. */
export function pressedWidth(width: number, pressure: number | undefined): number {
  if (pressure === undefined) return width;
  return width * (MIN_PRESS + (MAX_PRESS - MIN_PRESS) * Math.min(1, Math.max(0, pressure)));
}

/** A handwriting mark's strokes, however it was stored. */
export function inkStrokes(a: InkAnnot): InkStroke[] {
  return a.strokes?.length ? a.strokes : [{ points: a.points, pressure: a.pressure }];
}

/** A handwriting mark with these strokes (none: null, so it can be removed). */
export function withStrokes(a: InkAnnot, strokes: InkStroke[]): InkAnnot | null {
  const kept = strokes.filter((s) => s.points.length);
  if (!kept.length) return null;
  const next: InkAnnot = { ...a, points: kept[0].points, pressure: kept[0].pressure, strokes: kept.length > 1 ? kept : undefined };
  if (!next.pressure) delete next.pressure;
  if (!next.strokes) delete next.strokes;
  return next;
}

/** Moves or resizes every point of a handwriting mark. */
function mapInk(a: InkAnnot, fn: (p: Point) => Point): InkAnnot {
  return withStrokes(a, inkStrokes(a).map((s) => ({ ...s, points: s.points.map((p) => fn(p)) })))!;
}

/** Which stroke of a handwriting mark is at (x, y), or -1. */
export function strokeAt(a: InkAnnot, x: number, y: number, tol: number): number {
  const strokes = inkStrokes(a);
  for (let k = strokes.length - 1; k >= 0; k--) {
    const { points, pressure } = strokes[k];
    const reach = (i: number) => pressedWidth(a.width, pressure?.[i]) / 2 + tol;
    if (points.length === 1 && Math.hypot(x - points[0][0], y - points[0][1]) <= reach(0)) return k;
    for (let i = 1; i < points.length; i++) {
      const [x1, y1] = points[i - 1], [x2, y2] = points[i];
      if (distToSegment(x, y, x1, y1, x2, y2) <= reach(i)) return k;
    }
  }
  return -1;
}

/**
 * Rubs out the part of a handwriting mark within `radius` of (x, y): a
 * stroke crossed by the eraser becomes two strokes. Null when nothing's left;
 * the same mark when the eraser missed it.
 */
export function rubOut(a: InkAnnot, x: number, y: number, radius: number): InkAnnot | null {
  let touched = false;
  const out: InkStroke[] = [];
  for (const stroke of inkStrokes(a)) {
    const reach = (i: number) => radius + pressedWidth(a.width, stroke.pressure?.[i]) / 2;
    let piece: InkStroke = { points: [], pressure: stroke.pressure ? [] : undefined };
    const flush = () => {
      if (piece.points.length) out.push(piece);
      piece = { points: [], pressure: stroke.pressure ? [] : undefined };
    };
    stroke.points.forEach(([px, py], i) => {
      if (Math.hypot(px - x, py - y) <= reach(i)) {
        touched = true;
        flush();
        return;
      }
      piece.points.push([px, py]);
      piece.pressure?.push(stroke.pressure![i]);
    });
    flush();
  }
  return touched ? withStrokes(a, out) : a;
}

/** Corner handles for box-like annotations, endpoints for lines, and the two ends of a text box (to set its width). */
export function handlesFor(a: Annot): Point[] {
  switch (a.type) {
    case 'line':
    case 'arrow':
      return [[a.x1, a.y1], [a.x2, a.y2]];
    case 'rect':
    case 'ellipse':
    case 'cloud':
    case 'highlight':
    case 'whiteout':
    case 'redact':
    case 'image':
    case 'stamp':
    case 'field':
    case 'link':
      return [[a.x, a.y], [a.x + a.w, a.y], [a.x, a.y + a.h], [a.x + a.w, a.y + a.h]];
    case 'ink': {
      // the corners of the writing itself, to make it bigger or smaller
      const b = unionBox(inkStrokes(a).flatMap((s) => s.points));
      return [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]];
    }
    case 'text': {
      // halfway down the start and the end of the lines
      const { width, height } = measureText(a);
      return [frameToUser(a, 0, height / 2), frameToUser(a, width, height / 2)];
    }
    default:
      return [];
  }
}

/** Drags handle `index` (from handlesFor) to (x, y). */
export function dragHandle<T extends Annot>(a: T, index: number, x: number, y: number, keepRatio: boolean): T {
  if (a.type === 'line' || a.type === 'arrow') {
    return index === 0 ? { ...a, x1: x, y1: y } : { ...a, x2: x, y2: y };
  }
  if (a.type === 'ink') {
    // handwriting grows or shrinks from the opposite corner, keeping its shape unless asked not to
    const corners = handlesFor(a);
    const [fx, fy] = corners[3 - index];
    const [ox, oy] = corners[index];
    const w0 = ox - fx, h0 = oy - fy;
    let sx = Math.abs(w0) > 0.5 ? (x - fx) / w0 : 1;
    let sy = Math.abs(h0) > 0.5 ? (y - fy) / h0 : 1;
    if (keepRatio) sx = sy = Math.max(Math.abs(w0) > 0.5 ? sx : sy, Math.abs(h0) > 0.5 ? sy : sx);
    // never turned inside out, or squashed to nothing
    sx = Math.max(0.05, sx);
    sy = Math.max(0.05, sy);
    return mapInk(a, ([px, py]) => [fx + (px - fx) * sx, fy + (py - fy) * sy]) as T;
  }
  if (a.type === 'text') {
    // the ends of a text box set how wide it is, and the words wrap to fit;
    // dragging the start end moves the box too, so the other end stays put
    const width = measureText(a).width;
    const [lx] = userToFrame(a, x, y);
    if (index === 1) return { ...a, wrap: Math.max(MIN_TEXT_WIDTH, lx) };
    const start = Math.min(lx, width - MIN_TEXT_WIDTH);
    const [nx, ny] = frameToUser(a, start, 0);
    return { ...a, x: nx, y: ny, wrap: width - start };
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

/**
 * Tidies a finished pen stroke: evens out the tiny wobbles between samples
 * (each point moves a quarter of the way towards its neighbours' middle,
 * which keeps curves round and corners where they are), then drops points
 * closer than `minDist`, keeping the pressure in step.
 */
export function tidyStroke(stroke: InkStroke, minDist: number): InkStroke {
  const { points, pressure } = stroke;
  if (points.length < 3) return stroke;
  const smooth: Point[] = points.map((p, i) => {
    if (i === 0 || i === points.length - 1) return p;
    const [ax, ay] = points[i - 1], [bx, by] = points[i + 1];
    return [p[0] * 0.5 + (ax + bx) * 0.25, p[1] * 0.5 + (ay + by) * 0.25];
  });
  const keep: number[] = [0];
  for (let i = 1; i < smooth.length - 1; i++) {
    const [lx, ly] = smooth[keep[keep.length - 1]];
    if (Math.hypot(smooth[i][0] - lx, smooth[i][1] - ly) >= minDist) keep.push(i);
  }
  keep.push(smooth.length - 1);
  return { points: keep.map((i) => smooth[i]), ...(pressure ? { pressure: keep.map((i) => pressure[i]) } : {}) };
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
