// SPDX-License-Identifier: GPL-3.0-or-later
// Finds a sheet of paper in a picture, for Scan to PDF. It has to be quick
// enough to run on every few frames of the camera, so it works on a small copy
// of the picture and only looks for one thing: four long straight edges that
// make a page-like shape.
//
// How it works: find where the colour changes sharply, let each of those
// points vote for the straight line it could be part of (a Hough transform),
// then try the strongest lines four at a time and keep the shape whose sides
// really are edges all the way along. Going by edges, not brightness, is what
// lets it see white paper on a white table, or a dark page on a dark one.
//
// Everything happens on the person's own device; no picture leaves it.

export type Pt = { x: number; y: number };
/** Top-left, top-right, bottom-right, bottom-left. */
export type Quad = [Pt, Pt, Pt, Pt];

/** The longest side of the copy that's searched. */
export const FIND_SIZE = 256;

interface Edges {
  w: number;
  h: number;
  /** How sharply the colour changes at each point, and which way. */
  mag: Float32Array;
  gx: Float32Array;
  gy: Float32Array;
  /** A change this big counts as an edge. */
  floor: number;
  /** The picture itself, smoothed: red, green and blue for each point. */
  px: Float32Array;
}

/** Evens out noise and paper grain: a 5-point blur each way, on each colour. */
function blurred(rgba: Uint8ClampedArray, w: number, h: number): Float32Array {
  const a = new Float32Array(w * h * 3), b = new Float32Array(w * h * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    a[j] = rgba[i];
    a[j + 1] = rgba[i + 1];
    a[j + 2] = rgba[i + 2];
  }
  const pass = (from: Float32Array, to: Float32Array, step: number, length: number, lines: number, lineStep: number) => {
    for (let l = 0; l < lines; l++) {
      const start = l * lineStep;
      for (let i = 0; i < length; i++) {
        const p = start + i * step;
        const p1 = start + Math.max(0, i - 1) * step, p2 = start + Math.max(0, i - 2) * step;
        const n1 = start + Math.min(length - 1, i + 1) * step, n2 = start + Math.min(length - 1, i + 2) * step;
        // written out for the three colours: this runs for every point of every frame
        to[p] = (from[p2] + 4 * from[p1] + 6 * from[p] + 4 * from[n1] + from[n2]) / 16;
        to[p + 1] = (from[p2 + 1] + 4 * from[p1 + 1] + 6 * from[p + 1] + 4 * from[n1 + 1] + from[n2 + 1]) / 16;
        to[p + 2] = (from[p2 + 2] + 4 * from[p1 + 2] + 6 * from[p + 2] + 4 * from[n1 + 2] + from[n2 + 2]) / 16;
      }
    }
  };
  pass(a, b, 3, w, h, w * 3);
  pass(b, a, w * 3, h, w, 3);
  return a;
}

function edgesOf(rgba: Uint8ClampedArray, w: number, h: number): Edges {
  const px = blurred(rgba, w, h);
  const mag = new Float32Array(w * h), gx = new Float32Array(w * h), gy = new Float32Array(w * h);
  const hist = new Uint32Array(256);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const p = y * w + x;
      let best = 0, bx = 0, by = 0;
      // whichever colour changes the most, so a cream page on a pale blue cloth still has edges
      for (let c = 0; c < 3; c++) {
        const k = p * 3 + c, up = k - w * 3, down = k + w * 3;
        const nw = px[up - 3], ne = px[up + 3], sw = px[down - 3], se = px[down + 3];
        const sx = ne + 2 * px[k + 3] + se - nw - 2 * px[k - 3] - sw;
        const sy = sw + 2 * px[down] + se - nw - 2 * px[up] - ne;
        const m = sx * sx + sy * sy;
        if (m > best) {
          best = m;
          bx = sx;
          by = sy;
        }
      }
      const m = Math.sqrt(best) / 4;
      mag[p] = m;
      gx[p] = bx;
      gy[p] = by;
      hist[Math.min(255, m | 0)]++;
    }
  }
  // well above what most of the picture does by itself (grain, camera noise),
  // but low enough for the faint edge of white paper on a white table
  let left = (w * h) / 2, usual = 0;
  while (usual < 255 && left > 0) left -= hist[usual++];
  return { w, h, mag, gx, gy, px, floor: Math.max(2.5, Math.min(12, usual * 2)) };
}

const ANGLES = 120;
const COS = Array.from({ length: ANGLES }, (_, i) => Math.cos((i * Math.PI) / ANGLES));
const SIN = Array.from({ length: ANGLES }, (_, i) => Math.sin((i * Math.PI) / ANGLES));

/** A line as the angle it faces (an index into COS and SIN) and its distance from the middle. */
interface Line { a: number; r: number; votes: number }

function linesIn(e: Edges): { lines: Line[]; thin: Uint8Array } {
  const { w, h, mag, gx, gy, floor } = e;
  const reach = Math.ceil(Math.hypot(w, h) / 2) + 2;
  const wide = reach * 2 + 1;
  const votes = new Float32Array(ANGLES * wide);
  const thin = new Uint8Array(w * h);
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      const p = y * w + x, m = mag[p];
      if (m < floor) continue;
      // only the crest of an edge votes, not its slopes
      const ax = Math.abs(gx[p]), ay = Math.abs(gy[p]);
      const step = ax > ay * 2.4 ? 1 : ay > ax * 2.4 ? w : gx[p] * gy[p] > 0 ? w + 1 : w - 1;
      if (m < mag[p - step] || m < mag[p + step]) continue;
      thin[p] = 1;
      let angle = Math.atan2(gy[p], gx[p]);
      if (angle < 0) angle += Math.PI;
      const mid = Math.round((angle / Math.PI) * ANGLES);
      // a faint edge counts nearly as much as a strong one: being long matters more
      const weight = Math.min(1, 0.5 + m / 40);
      for (let d = -4; d <= 4; d++) {
        const a = (mid + d + ANGLES) % ANGLES;
        const r = Math.round((x - w / 2) * COS[a] + (y - h / 2) * SIN[a]) + reach;
        votes[a * wide + r] += weight;
      }
    }
  }
  // the strongest lines, each at least a sixth of the picture's short side long
  const least = Math.min(w, h) * 0.16;
  const near = (a: number, r: number) => votes[a * wide + r] + 0.5 * ((votes[a * wide + r - 1] ?? 0) + (votes[a * wide + r + 1] ?? 0));
  const found: Line[] = [];
  for (let a = 0; a < ANGLES; a++) {
    for (let r = 1; r < wide - 1; r++) {
      const v = near(a, r);
      if (v >= least) found.push({ a, r: r - reach, votes: v });
    }
  }
  found.sort((p, q) => q.votes - p.votes);
  const lines: Line[] = [];
  for (const l of found) {
    const again = lines.some((k) => {
      let da = Math.abs(k.a - l.a), r = l.r;
      // facing almost opposite ways is the same direction, measured from the other side
      if (da > ANGLES / 2) [da, r] = [ANGLES - da, -r];
      return da <= 4 && Math.abs(k.r - r) <= 3;
    });
    if (again) continue;
    lines.push(l);
    if (lines.length === 40) break;
  }
  return { lines, thin };
}

function crossing(p: Line, q: Line, w: number, h: number): Pt | null {
  const det = COS[p.a] * SIN[q.a] - COS[q.a] * SIN[p.a];
  if (Math.abs(det) < 0.2) return null;
  return { x: (p.r * SIN[q.a] - q.r * SIN[p.a]) / det + w / 2, y: (COS[p.a] * q.r - COS[q.a] * p.r) / det + h / 2 };
}

/** Puts four corners in order, starting from the top left. */
export function inOrder(points: Pt[]): Quad {
  const cx = points.reduce((s, p) => s + p.x, 0) / 4, cy = points.reduce((s, p) => s + p.y, 0) / 4;
  const round = [...points].sort((p, q) => Math.atan2(p.y - cy, p.x - cx) - Math.atan2(q.y - cy, q.x - cx));
  let first = 0;
  round.forEach((p, i) => { if (p.x + p.y < round[first].x + round[first].y) first = i; });
  return [0, 1, 2, 3].map((i) => round[(first + i) % 4]) as Quad;
}

export function areaOf(q: readonly Pt[]): number {
  return Math.abs(q.reduce((s, p, i) => { const n = q[(i + 1) % q.length]; return s + p.x * n.y - n.x * p.y; }, 0)) / 2;
}

/** A page seen at an angle: four corners, none very sharp or very flat, and opposite sides not wildly different. */
function pageLike(q: Quad): boolean {
  let turn = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[(i + 3) % 4], b = q[i], c = q[(i + 1) % 4];
    const ux = a.x - b.x, uy = a.y - b.y, vx = c.x - b.x, vy = c.y - b.y;
    const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
    if (lu < 12 || lv < 12) return false;
    if (Math.abs((ux * vx + uy * vy) / (lu * lv)) > 0.64) return false; // 50° to 130°
    const cross = Math.sign(ux * vy - uy * vx);
    if (turn && cross !== turn) return false;
    turn = cross;
  }
  const side = (i: number) => Math.hypot(q[i].x - q[(i + 1) % 4].x, q[i].y - q[(i + 1) % 4].y);
  const alike = (a: number, b: number) => Math.max(a, b) / Math.min(a, b) < 2.2;
  return alike(side(0), side(2)) && alike(side(1), side(3));
}

/** How much of the way from `p` to `q` really is an edge facing the right way, from 0 to 1. */
function support(e: Edges, thin: Uint8Array, p: Pt, q: Pt): number {
  const { w, h, gx, gy, mag } = e;
  const length = Math.hypot(q.x - p.x, q.y - p.y);
  const nx = -(q.y - p.y) / length, ny = (q.x - p.x) / length;
  const steps = Math.max(12, Math.round(length / 2));
  let hits = 0, seen = 0;
  // corners are often rounded, curled or under a thumb, so the ends don't count
  for (let i = 0; i <= steps; i++) {
    const f = 0.04 + (0.92 * i) / steps;
    const x = p.x + (q.x - p.x) * f, y = p.y + (q.y - p.y) * f;
    seen++;
    for (let d = -2; d <= 2; d++) {
      const k = Math.round(y + ny * d) * w + Math.round(x + nx * d);
      const col = Math.round(x + nx * d), row = Math.round(y + ny * d);
      if (col < 2 || row < 2 || col >= w - 2 || row >= h - 2 || !thin[k]) continue;
      if (Math.abs(gx[k] * nx + gy[k] * ny) / (mag[k] * 4 || 1) < 0.9) continue;
      hits++;
      break;
    }
  }
  return hits / seen;
}

/**
 * How different the two sides of an edge are. A page's edge has paper on one
 * side and table on the other; a line between tiles, a crack in the wood or a
 * frame printed on the page has the same thing on both.
 */
function step(e: Edges, p: Pt, q: Pt): number {
  const { w, h, px } = e;
  const length = Math.hypot(q.x - p.x, q.y - p.y);
  const nx = -(q.y - p.y) / length, ny = (q.x - p.x) / length;
  const steps = Math.max(12, Math.min(28, Math.round(length / 5)));
  // Looked at close by and a little further off, and the smaller answer counts:
  // the blur round a thin line is gone at the second.
  const across = (d: number) => {
    const diff: number[][] = [[], [], []];
    for (let i = 0; i <= steps; i++) {
      const f = 0.06 + (0.88 * i) / steps;
      const x = p.x + (q.x - p.x) * f, y = p.y + (q.y - p.y) * f;
      const x1 = Math.round(x + nx * d), y1 = Math.round(y + ny * d), x2 = Math.round(x - nx * d), y2 = Math.round(y - ny * d);
      if (Math.min(x1, x2, y1, y2) < 0 || Math.max(x1, x2) >= w || Math.max(y1, y2) >= h) continue;
      for (let c = 0; c < 3; c++) diff[c].push(px[(y1 * w + x1) * 3 + c] - px[(y2 * w + x2) * 3 + c]);
    }
    if (diff[0].length < 5) return 0;
    // the middle value, so a thumb or a few letters near the edge don't matter
    return Math.max(...diff.map((v) => Math.abs(v.sort((a, b) => a - b)[v.length >> 1])));
  };
  return Math.min(across(4), across(6));
}

/** Moves each side onto the edge itself, better than a whole pixel, and works the corners out again. */
function settle(e: Edges, quad: Quad, search: number): Quad {
  const { w, h, mag, gx, gy, floor } = e;
  const sides = quad.map((p, i) => {
    const q = quad[(i + 1) % 4];
    const length = Math.hypot(q.x - p.x, q.y - p.y) || 1;
    const nx = -(q.y - p.y) / length, ny = (q.x - p.x) / length;
    const points: Pt[] = [];
    const steps = Math.min(120, Math.max(16, Math.round(length / 3)));
    for (let s = 0; s <= steps; s++) {
      const f = 0.06 + (0.88 * s) / steps;
      const x = p.x + (q.x - p.x) * f, y = p.y + (q.y - p.y) * f;
      let best = 0, at = 0;
      const value = (d: number) => {
        const col = Math.round(x + nx * d), row = Math.round(y + ny * d);
        if (col < 1 || row < 1 || col >= w - 1 || row >= h - 1) return 0;
        const k = row * w + col;
        return Math.abs(gx[k] * nx + gy[k] * ny) / 4;
      };
      for (let d = -search; d <= search; d++) {
        // the nearer of two equal edges
        const v = value(d) * (1 - 0.35 * Math.abs(d) / (search + 1));
        if (v > best) [best, at] = [v, d];
      }
      if (best < floor * 0.6) continue;
      const before = value(at - 1), here = value(at), after = value(at + 1);
      const bend = before - 2 * here + after;
      const fine = bend < 0 ? Math.max(-0.5, Math.min(0.5, (before - after) / (2 * bend))) : 0;
      points.push({ x: x + nx * (at + fine), y: y + ny * (at + fine) });
    }
    return fitLine(points) ?? { x: p.x, y: p.y, dx: (q.x - p.x) / length, dy: (q.y - p.y) / length };
  });
  void mag;
  const corners = quad.map((old, i) => {
    const a = sides[(i + 3) % 4], b = sides[i];
    const det = a.dx * b.dy - a.dy * b.dx;
    if (Math.abs(det) < 0.2) return old;
    const t = ((b.x - a.x) * b.dy - (b.y - a.y) * b.dx) / det;
    const p = { x: a.x + a.dx * t, y: a.y + a.dy * t };
    // a side that wandered off onto something else keeps its old corner
    return Math.hypot(p.x - old.x, p.y - old.y) > search * 3 + 2 ? old : p;
  });
  return corners as Quad;
}

/** The straight line through most of the points, leaving out the strays. */
function fitLine(points: Pt[]): { x: number; y: number; dx: number; dy: number } | null {
  let use = points, line = null as { x: number; y: number; dx: number; dy: number } | null;
  for (let round = 0; round < 3; round++) {
    if (use.length < 6) return line;
    const mx = use.reduce((s, p) => s + p.x, 0) / use.length, my = use.reduce((s, p) => s + p.y, 0) / use.length;
    let xx = 0, yy = 0, xy = 0;
    for (const p of use) {
      xx += (p.x - mx) ** 2;
      yy += (p.y - my) ** 2;
      xy += (p.x - mx) * (p.y - my);
    }
    const angle = 0.5 * Math.atan2(2 * xy, xx - yy);
    const l = { x: mx, y: my, dx: Math.cos(angle), dy: Math.sin(angle) };
    line = l;
    const away = (p: Pt) => Math.abs((p.x - l.x) * l.dy - (p.y - l.y) * l.dx);
    const usual = [...use].map(away).sort((a, b) => a - b)[use.length >> 1];
    use = points.filter((p) => away(p) <= Math.max(0.6, usual * 2.5));
  }
  return line;
}

/** Finds the page in a small picture, or null when there's nothing that looks like one. */
export function findQuad(rgba: Uint8ClampedArray, w: number, h: number): Quad | null {
  const e = edgesOf(rgba, w, h);
  const { lines, thin } = linesIn(e);
  // opposite sides of a page: close to parallel, and well apart
  const pairs: { p: Line; q: Line; a: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const p = lines[i], q = lines[j];
      let da = Math.abs(p.a - q.a), r = q.r;
      if (da > ANGLES / 2) [da, r] = [ANGLES - da, -r];
      if (da > ANGLES / 6 || Math.abs(p.r - r) < Math.min(w, h) * 0.2) continue;
      pairs.push({ p, q, a: p.a });
    }
  }
  // sides already measured: many shapes share them
  const known = new Map<number, number>();
  const steps = new Map<number, number>();
  let best: { quad: Quad; score: number } | null = null;
  const slack = Math.min(w, h) * 0.01;
  for (let i = 0; i < pairs.length; i++) {
    for (let j = i + 1; j < pairs.length; j++) {
      let turn = Math.abs(pairs[i].a - pairs[j].a);
      if (turn > ANGLES / 2) turn = ANGLES - turn;
      if (turn < ANGLES / 3.6) continue;
      const { p: a, q: b } = pairs[i], { p: c, q: d } = pairs[j];
      const points = [crossing(a, c, w, h), crossing(c, b, w, h), crossing(b, d, w, h), crossing(d, a, w, h)];
      if (points.some((p) => !p || p.x < -slack || p.y < -slack || p.x > w + slack || p.y > h + slack)) continue;
      const quad = inOrder(points as Pt[]);
      const share = areaOf(quad) / (w * h);
      if (share < 0.07) continue;
      // not worth measuring if perfect sides still wouldn't beat the best so far
      const size = 0.35 + 0.65 * Math.sqrt(share);
      if ((best && size + 0.15 <= best.score) || !pageLike(quad)) continue;
      let total = 0, worst = 1;
      const ids = [0, 0, 0, 0];
      for (let s = 0; s < 4 && worst > 0.45; s++) {
        const p = quad[s], q = quad[(s + 1) % 4];
        const id = ids[s] = (((p.x + 8) | 0) * 512 + ((p.y + 8) | 0)) * 262144 + ((q.x + 8) | 0) * 512 + ((q.y + 8) | 0);
        let v = known.get(id);
        if (v === undefined) known.set(id, (v = support(e, thin, p, q)));
        total += v;
        worst = Math.min(worst, v);
      }
      // a hand can hide part of one side, but not much of several
      if (worst <= 0.45 || total < 2.9) continue;
      const edges = (total / 4) ** 2 * size, whole = worst * 0.15;
      if (best && edges + whole <= best.score) continue;
      let change = 0, plain = 1;
      for (let s = 0; s < 4 && plain >= 0.45; s++) {
        let d = steps.get(ids[s]);
        if (d === undefined) steps.set(ids[s], (d = step(e, quad[s], quad[(s + 1) % 4])));
        // a clear step counts fully, the same on both sides not at all
        const clear = Math.min(1, d / Math.max(5, e.floor * 1.5));
        change += clear / 4;
        plain = Math.min(plain, clear);
      }
      if (change < 0.6 || plain < 0.45) continue;
      // of two good shapes, the bigger one: a page rather than a box printed on it
      const score = edges * (0.3 + 0.7 * change) + whole;
      if (!best || score > best.score) best = { quad, score };
    }
  }
  return best ? settle(e, best.quad, 2) : null;
}

/** Lines corners found on a small copy up with the edges of a bigger one. Both are in the bigger copy's pixels. */
export function sharpen(rgba: Uint8ClampedArray, w: number, h: number, quad: Quad, search: number): Quad {
  const better = settle(edgesOf(rgba, w, h), quad, search);
  return pageLike(better) ? better : quad;
}

// --- following the page in the camera ---------------------------------------------------------

/** What the camera view should show and do after a frame. */
export interface Seen {
  /** Where the page is, smoothed; null when there's none. */
  quad: Quad | null;
  /** 0 to 1: how long it has been held still. 1 means take the picture. */
  steady: number;
  /** This page has already been taken. */
  taken: boolean;
}

/** How long a page has to stay still before the picture is taken by itself. */
const HOLD = 900;
/** How long a page may flicker out of view and still be the same page. */
const GONE = 450;

/**
 * Follows one page from frame to frame: smooths the outline, tells when it's
 * being held still, and makes sure one page isn't taken twice. The next
 * picture waits until this page has gone or another one lies in its place.
 */
export class PageFollower {
  private shown: Quad | null = null;
  private anchor: Quad | null = null;
  private since = 0;
  private lastSeen = -Infinity;
  private looks: Float32Array | null = null;
  private takenLooks: Float32Array | null = null;
  private different = 0;
  private waiting = false;

  /** `looks` is what's on the page, from `looksOf`. `size` is the picture's longest side. */
  see(found: Quad | null, looks: Float32Array | null, size: number, now: number): Seen {
    if (!found) {
      if (now - this.lastSeen > GONE) {
        this.shown = this.anchor = null;
        this.waiting = false;
      }
      return { quad: this.shown, steady: 0, taken: this.waiting };
    }
    const far = (a: Quad, b: Quad) => Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y))) / size;
    this.lastSeen = now;
    this.looks = looks;
    // a big jump goes straight there; small shakes are smoothed away
    const jump = this.shown ? far(this.shown, found) : 1;
    const pull = jump > 0.08 ? 1 : 0.45;
    this.shown = this.shown && pull < 1
      ? (this.shown.map((p, i) => ({ x: p.x + (found[i].x - p.x) * pull, y: p.y + (found[i].y - p.y) * pull })) as Quad)
      : found;
    if (this.waiting) {
      // another sheet in the same place, for a few looks running so a passing hand isn't one
      this.different = looks && this.takenLooks && unlike(looks, this.takenLooks) > 0.16 ? this.different + 1 : 0;
      if (this.different < 4) return { quad: this.shown, steady: 0, taken: true };
      this.waiting = false;
      this.anchor = null;
    }
    if (!this.anchor || far(this.anchor, found) > 0.02) {
      this.anchor = found;
      this.since = now;
    }
    return { quad: this.shown, steady: Math.min(1, (now - this.since) / HOLD), taken: false };
  }

  /** The page in view has been taken, by itself or with the button. */
  took() {
    this.waiting = !!this.shown;
    this.takenLooks = this.looks;
    this.different = 0;
    this.anchor = null;
  }
}

const COLS = 18, ROWS = 24;

/** What's on the page, as a tiny grey picture of it, wherever the camera sees it from. */
export function looksOf(rgba: Uint8ClampedArray, w: number, h: number, q: Quad): Float32Array {
  const out = new Float32Array(COLS * ROWS);
  let sum = 0;
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const u = (c + 0.5) / COLS, v = (r + 0.5) / ROWS;
      const x = (q[0].x * (1 - u) + q[1].x * u) * (1 - v) + (q[3].x * (1 - u) + q[2].x * u) * v;
      const y = (q[0].y * (1 - u) + q[1].y * u) * (1 - v) + (q[3].y * (1 - u) + q[2].y * u) * v;
      let grey = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const k = (Math.max(0, Math.min(h - 1, Math.round(y) + dy)) * w + Math.max(0, Math.min(w - 1, Math.round(x) + dx))) * 4;
          grey += rgba[k] * 0.299 + rgba[k + 1] * 0.587 + rgba[k + 2] * 0.114;
          n++;
        }
      }
      out[r * COLS + c] = grey / n;
      sum += grey / n;
    }
  }
  // against the page's own brightness, so a cloud passing isn't a new page
  const mean = sum / out.length || 1;
  for (let i = 0; i < out.length; i++) out[i] /= mean;
  return out;
}

/** How different two pages look: 0 for the same page, near 1 for nothing alike. */
export function unlike(a: Float32Array, b: Float32Array): number {
  let diff = 0, ink = 0;
  for (let i = 0; i < a.length; i++) {
    diff += Math.abs(a[i] - b[i]);
    ink += Math.abs(a[i] - 1) + Math.abs(b[i] - 1);
  }
  // blank paper has nothing to compare, and a little noise on it means nothing
  return diff / Math.max(ink, a.length * 0.12);
}
