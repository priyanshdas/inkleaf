// SPDX-License-Identifier: GPL-3.0-or-later
// Everything a document edit can contain. All coordinates are in PDF user
// space for the page they sit on: points, origin bottom-left, y going up,
// measured against the page *before* any rotation is applied. That way an
// annotation stays glued to the content when someone rotates the page.

import type { PageSet } from './page-range';
import type { PlacedWatermark } from './watermark';

export type FontFamily = 'sans' | 'serif' | 'mono';

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Base {
  id: string;
}

/**
 * One pen stroke: where it went, and (from a pen that can tell) how hard it
 * was pressed at each point, from 0 to 1.
 */
export interface InkStroke {
  points: [number, number][];
  pressure?: number[];
}

/**
 * Handwriting. A word or a sum written in one go is one mark, however many
 * times the pen was lifted: each lift starts a new stroke in `strokes`. A
 * mark from before strokes were kept together has just `points` (and
 * `pressure`); one with `strokes` has its first stroke in `points` too, so
 * older copies of InkLeaf still show something.
 */
export interface InkAnnot extends Base {
  type: 'ink';
  points: [number, number][];
  pressure?: number[];
  strokes?: InkStroke[];
  color: string;
  width: number;
  opacity: number;
}

export interface LineAnnot extends Base {
  type: 'line' | 'arrow';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  width: number;
}

export interface ShapeAnnot extends Base, Box {
  type: 'rect' | 'ellipse';
  color: string;
  width: number;
  fill: string | null;
}

export interface HighlightAnnot extends Base, Box {
  type: 'highlight';
  color: string;
}

/** How a text mark shows: a highlight over the words, a line under them, a line through them, or a wavy line under them. */
export type MarkupKind = 'highlight' | 'underline' | 'strike' | 'squiggly';

/**
 * A mark on the PDF's own words, made by selecting them: it follows the
 * lines of text exactly. (x, y, w, h) is the box around all of it.
 */
export interface MarkupAnnot extends Base, Box {
  type: 'markup';
  kind: MarkupKind;
  color: string;
  /** One box for each line of words, in user space. */
  lines: Box[];
  /** Which way the words read: the page's rotation when the mark was made, like pictures. */
  angle: number;
}

/** A cloud outline around an area: the review mark for "look at this". */
export interface CloudAnnot extends Base, Box {
  type: 'cloud';
  color: string;
  width: number;
  /** How wide one scallop is, in points. Smaller means more bumps. */
  bump?: number;
}

/** A polygon: corners placed one click at a time, then closed. */
export interface PolyAnnot extends Base {
  type: 'poly';
  /** The corners, in user space. */
  points: [number, number][];
  /** True once the last corner joins the first. */
  closed: boolean;
  color: string;
  width: number;
}

/**
 * A callout: a text box with a pointer line to the place it is about, the
 * mark used to write "this bit here" on a drawing.
 */
export interface CalloutAnnot extends Base, TextStyle {
  type: 'callout';
  x: number;
  y: number;
  angle: number;
  /** Where the pointer touches the page, in user space. */
  tip: [number, number];
}

/** Paints over whatever is underneath. Doesn't remove anything from the file. */
export interface WhiteoutAnnot extends Base, Box {
  type: 'whiteout';
  color: string;
  /** Under 1, what's underneath shows through: "make lighter" (repeated-parts.ts). */
  opacity?: number;
}

/** A filled box that also strips the text underneath out of the PDF on save. */
export interface RedactAnnot extends Base, Box {
  type: 'redact';
  color: string;
  /**
   * Set on the invisible box the Edit object tool adds when you delete a
   * native object: it is not painted, but it still removes what is under it
   * from the file on save.
   */
  objectDelete?: true;
  /**
   * What a delete box takes out. A picture leaves the page and whatever it was
   * drawn over stays; words, shapes and shadings go with everything in the box.
   */
  objectKind?: 'text' | 'image' | 'shape' | 'shading';
}

export type TextAlign = 'left' | 'center' | 'right';

export interface TextStyle {
  text: string;
  size: number;
  /** Standard PDF font, and the fallback when a custom font can't be used. */
  font: FontFamily;
  /** A document or installed font (see custom-fonts.ts), if one is chosen. */
  family?: string;
  bold: boolean;
  italic: boolean;
  underline?: boolean;
  color: string;
  /** Fill behind the text, or none. */
  background?: string | null;
  align?: TextAlign;
  /** 0–1; 1 when missing. */
  opacity?: number;
  /**
   * How wide the box is, in points: lines longer than this wrap onto the
   * next one. Missing means the box is as wide as its longest line.
   */
  wrap?: number;
}

/**
 * Free text. (x, y) is the top-left corner of the text as you read it, and
 * `angle` is how far the text is turned counter-clockwise in user space,
 * normally the page's rotation at the time it was placed so it reads upright.
 */
export interface TextAnnot extends Base, TextStyle {
  type: 'text';
  x: number;
  y: number;
  angle: number;
}

/**
 * An edit to text that was already in the PDF: the original words are removed
 * from the file on save (`cover` marks where), and new text goes in their place.
 */
export interface ReplaceAnnot extends Base, TextStyle {
  type: 'replace';
  x: number;
  y: number;
  angle: number;
  cover: Box & { color: string };
  original: string;
}

export interface ImageAnnot extends Base, Box {
  type: 'image';
  /** Rotation of the picture itself; the box is always axis-aligned. */
  angle: number;
  /**
   * The picture's own width over its height. Only needed once it's turned
   * to an angle that isn't a quarter turn: the box then is the area the
   * turned picture covers, which no longer says what shape the picture is.
   */
  ratio?: number;
  asset: string;
  /** A watermark drawn into this picture alone (watermark.ts), with when it was put on. */
  watermark?: PlacedWatermark;
  /**
   * The picture before its watermark, while the file is open, so the
   * watermark can still be changed. Never saved: in a saved file the
   * watermark is part of the picture for good.
   */
  clean?: string;
  /**
   * Set when this is a picture the PDF itself drew, and the mark only stands
   * for where it should go: the box it was found at. The save moves the real
   * object's placement in the content stream and never draws this mark, so the
   * file keeps the original bytes (see exporter.ts).
   */
  native?: { x: number; y: number; w: number; h: number };
}

/** A sticky note: an icon on the page with a comment behind it. */
export interface NoteAnnot extends Base, Box {
  type: 'note';
  text: string;
  color: string;
  author: string;
  /** Milliseconds since 1970. */
  created: number;
  /** For a comment read from the file: its object there, and the comment it replies to. */
  fileRef?: string;
  replyTo?: string;
}

/**
 * A mark made in another app (a drawing, shape, stamp or text mark), read
 * from the file. The file draws it; it can be picked and deleted here.
 */
export interface OtherAnnot extends Base, Box {
  type: 'other';
  /** The PDF's word for what it is: Ink, Square, Stamp, Highlight… */
  subtype: string;
  /** Its object in the file ("12R"), so it can be hidden once deleted. */
  fileRef: string;
  author?: string;
  contents?: string;
}

/** A rubber stamp such as APPROVED or PAID, optionally with a date. */
export interface StampAnnot extends Base, Box {
  type: 'stamp';
  label: string;
  color: string;
  /** Already formatted, or null for no date line. */
  date: string | null;
  /** Turned to read upright on rotated pages, like images. */
  angle: number;
}

/** How a link looks: a border round its box, or none at all. */
export interface LinkBorder {
  color: string;
  /** 0 means no border: the link is invisible until it is hovered. */
  width: number;
  style: 'solid' | 'dashed' | 'underline';
  /** What a reader does when it is clicked. */
  highlight: 'none' | 'invert' | 'outline' | 'inset';
}

/**
 * Where a link goes. A page is kept as this document's own page id, so it
 * stays the right page when pages are moved or deleted; `down` is how far
 * down it lands, the same 0-1 a bookmark uses.
 *
 * A named destination keeps the document's own name, and the place it was
 * found at: a file that still has the name uses it, and a page taken out on
 * its own, where the name is gone, lands at the place instead.
 */
export type LinkTarget =
  | { kind: 'url'; url: string }
  | { kind: 'page'; pageId: string; down: number }
  | { kind: 'named'; name: string; pageId?: string; down?: number }
  | { kind: 'email'; address: string; subject?: string; body?: string };

/**
 * A link on the page: a real PDF /Link annotation, so every reader follows
 * it. Not drawn into the page, and not a mark (own-marks.ts): a flattened
 * link is a box that goes nowhere.
 */
export interface LinkAnnot extends Base, Box {
  type: 'link';
  target: LinkTarget;
  border: LinkBorder;
  /** Set on a link read from the file: its object there ("12R"). */
  fileRef?: string;
}

export type FieldKind = 'text' | 'multiline' | 'checkbox' | 'dropdown';

/** A fillable form field being added to the PDF. */
export interface FieldAnnot extends Base, Box {
  type: 'field';
  kind: FieldKind;
  name: string;
  /** Choices, for dropdowns. */
  options: string[];
  required: boolean;
  angle: number;
}

export type Annot =
  | InkAnnot
  | NoteAnnot
  | StampAnnot
  | FieldAnnot
  | LineAnnot
  | ShapeAnnot
  | HighlightAnnot
  | MarkupAnnot
  | WhiteoutAnnot
  | CloudAnnot
  | PolyAnnot
  | CalloutAnnot
  | RedactAnnot
  | TextAnnot
  | ReplaceAnnot
  | ImageAnnot
  | LinkAnnot
  | OtherAnnot;

export type AnnotType = Annot['type'];

export interface PageRef {
  /** Stable id for this page in this editing session. */
  id: string;
  /** Which loaded PDF it comes from. */
  src: string;
  /** Zero-based page index inside that PDF. */
  index: number;
  /** Extra clockwise rotation added in Inkleaf, on top of the page's own. */
  rotation: number;
  /** Visible area, in the page's user space, when cropped in Inkleaf. */
  crop?: Box;
}

export type FormValue = string | boolean;

// --- things drawn on every page --------------------------------------------------

export interface Watermark {
  text: string;
  size: number;
  color: string;
  /** 0–1 */
  opacity: number;
  diagonal: boolean;
  /** The pages it goes on; every page when missing. */
  pages?: PageSet;
}

export type NumberStyle = 'n' | 'n-of-total' | 'page-n' | 'page-n-of-total';

export interface PageNumbers {
  style: NumberStyle;
  vertical: 'top' | 'bottom';
  align: TextAlign;
  size: number;
  /** Number shown on the first numbered page. */
  start: number;
  /** Leave the first page (a cover) unnumbered. */
  skipFirst: boolean;
  /** The pages that show a number; every page when missing. */
  pages?: PageSet;
}

/** Text across the top or bottom margin. {page}, {total}, {date}, {file} are filled in. */
export interface Band {
  left: string;
  center: string;
  right: string;
  size: number;
  /** Text colour; dark grey when missing. */
  color?: string;
  /** Distance from the edge of the page, in points; 28 when missing. */
  margin?: number;
  /** The pages it goes on; every page when missing. */
  pages?: PageSet;
}

export interface Decor {
  watermark: Watermark | null;
  numbers: PageNumbers | null;
  header: Band | null;
  footer: Band | null;
}

export interface OutlineItem {
  id: string;
  title: string;
  /** Page it opens, or null if that page is gone. */
  pageId: string | null;
  /** How far down that page it opens, from 0 (the top) to 1; the top when missing. */
  down?: number;
  children: OutlineItem[];
}

/** The undoable part of a document. */
export interface Snapshot {
  pages: PageRef[];
  annots: Record<string, Annot[]>;
  forms: Record<string, FormValue>;
  decor: Decor;
  /** Bookmarks, once edited in Inkleaf; null keeps the file's own. */
  outline: OutlineItem[] | null;
}

export type Tool =
  | 'select' | 'hand' | 'text' | 'edit-text' | 'pen' | 'highlight'
  | 'rect' | 'ellipse' | 'line' | 'arrow' | 'cloud' | 'polygon' | 'callout' | 'whiteout' | 'shade' | 'redact'
  | 'image' | 'sign' | 'eraser' | 'note' | 'stamp' | 'field' | 'crop' | 'link' | 'object';
