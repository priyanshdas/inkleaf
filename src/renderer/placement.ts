// SPDX-License-Identifier: GPL-3.0-or-later
// Where a moved picture goes.
//
// A picture the PDF itself drew is never copied: its bytes stay as they are
// and only the matrix it is drawn through changes. The save does that to the
// file (exporter.ts) and the display does it to a throwaway copy of the page
// (projections.ts), from the same numbers worked out here.

import { imageLocalSize, rotateVec } from './geometry';
import type { Annot, Box, ImageAnnot, PageRef } from './types';

export interface Placement {
  /** Where the picture sits in the file: [left, bottom, right, top], page space. */
  box: [number, number, number, number];
  /** Where its own unit square should land, page space. */
  matrix: number[];
}

/** The matrix that maps a picture's own unit square onto the page. */
export function imagePlacement(a: ImageAnnot): number[] {
  const { lw, lh } = imageLocalSize(a);
  const [dx, dy] = rotateVec(-lw / 2, -lh / 2, a.angle);
  const rad = (a.angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [lw * cos, lw * sin, -lh * sin, lh * cos, a.x + a.w / 2 + dx, a.y + a.h / 2 + dy];
}

/** True when the mark no longer draws the picture where the file has it. */
export function movedPicture(a: ImageAnnot): boolean {
  const at = a.native;
  if (!at) return false;
  const was = imagePlacement({ ...a, x: at.x, y: at.y, w: at.w, h: at.h });
  return imagePlacement(a).some((v, i) => Math.abs(v - was[i]) > 0.01);
}

/** A page's moved pictures, in the shape the core takes (see core.ts RedactJob). */
export function placementsOn(annots: readonly Annot[]): Placement[] {
  const found: Placement[] = [];
  for (const a of annots) {
    if (a.type !== 'image' || !a.native || !movedPicture(a)) continue;
    const at = a.native;
    found.push({ box: [at.x, at.y, at.x + at.w, at.y + at.h], matrix: imagePlacement(a) });
  }
  return found;
}

type Rect = { x0: number; y0: number; x1: number; y1: number };
const rect = (b: Box): Rect => ({ x0: b.x, y0: b.y, x1: b.x + b.w, y1: b.y + b.h });

/** True for the box the Edit object tool leaves over a deleted or replaced picture. */
export function picturesOnly(a: Annot): boolean {
  return a.type === 'redact' && !!a.objectDelete && a.objectKind === 'image';
}

/**
 * What the Edit object tool has taken off a page: pictures, which leave what
 * they were drawn over alone, and words or shapes, which go with their box.
 */
export function removalsOn(annots: readonly Annot[]): { editRects: Rect[]; pictureRects: Rect[] } {
  const editRects: Rect[] = [];
  const pictureRects: Rect[] = [];
  for (const a of annots) {
    if (a.type !== 'redact' || !a.objectDelete) continue;
    (picturesOnly(a) ? pictureRects : editRects).push(rect(a));
  }
  return { editRects, pictureRects };
}

export interface SourceJob {
  page: number;
  rects: Rect[];
  editRects: Rect[];
  pictureRects: Rect[];
  placements: Placement[];
  /** The page's saved marks are drawn live on top, so the page leaves its own drawing of them out. */
  dropOwnMarks?: boolean;
}

/** What working out a source's display copy needs from a document. */
interface Marked {
  pages: readonly PageRef[];
  annots(pageId: string): readonly Annot[];
  hasAdoptedMarks(pageId: string): boolean;
}

/**
 * What one source needs moved or taken out, by the file's own page number:
 * the same pass the save runs, so the screen can show the result straight away.
 */
export function sourcePlacements(doc: Marked, srcId: string): SourceJob[] {
  const jobs: SourceJob[] = [];
  for (const page of doc.pages) {
    if (page.src !== srcId) continue;
    const annots = doc.annots(page.id);
    const placements = placementsOn(annots);
    const { editRects, pictureRects } = removalsOn(annots);
    const dropOwnMarks = doc.hasAdoptedMarks(page.id);
    if (placements.length || editRects.length || pictureRects.length || dropOwnMarks) {
      jobs.push({ page: page.index, rects: [], editRects, pictureRects, placements, ...(dropOwnMarks ? { dropOwnMarks } : {}) });
    }
  }
  return jobs;
}

/**
 * Identifies what a source's display copy should show, so a copy made earlier
 * can be told apart from one the marks have since made out of date. Empty when
 * nothing on that source has moved and none of its marks were read back in.
 */
export function placementSignature(doc: Marked, srcId: string): string {
  const jobs = sourcePlacements(doc, srcId);
  return jobs.length ? JSON.stringify(jobs) : '';
}
