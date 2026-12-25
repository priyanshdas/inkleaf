// SPDX-License-Identifier: GPL-3.0-or-later
import { clearPageText, holdToSelect, onShadeSelection, onTextMarks, selectedLines, selectWordAt, startTextSelect } from './text-select';
import type { EditorDoc } from './document';
import { annotBounds, clockwiseDegrees, dragHandle, handlesFor, hitTest, inkStrokes, moveAnnot, newId, normBox, Point, rubOut, strokeAt, tidyStroke, turnHandle, turnImage, withStrokes } from './geometry';
import { linkLook, turnGuide } from './render';
import { DEFAULT_STYLES, LINE_COLOUR, loadStyles, saveStyles, ToolStyles } from './styles';
import { TextEditor } from './text-editor';
import { originalFamily, replacementFor, runAt, runBox, textRuns, within } from './text-finder';
import { lineWidth } from './fonts';
import type { Annot, Box, CalloutAnnot, FieldAnnot, FieldKind, ImageAnnot, InkAnnot, InkStroke, LinkBorder, MarkupAnnot, MarkupKind, NoteAnnot, StampAnnot, TextAnnot, Tool, WhiteoutAnnot } from './types';
import { isModalOpen } from './ui';
import { isMobile } from '../shared/platform';
import type { PageView, Viewer } from './viewer';
import { setWatermark, Watermark } from './watermark';
import type { HiddenPicture } from './viewer';
import { movedPicture } from './placement';
import { scanPageDrawn, scanPageObjects } from './object-scan';
import type { PDFPageProxy } from './pdf';
import type { PageObject } from './object-scan';
import { objectAt, stepObject } from './object-tool';
import type { ObjectFilter, ObjectSelection } from './object-tool';

type Drag =
  | { kind: 'pan'; x: number; y: number; left: number; top: number }
  | { kind: 'move'; view: PageView; original: Annot; start: Point; moved: boolean; editOnClick?: boolean; hidden?: HiddenPicture }
  | { kind: 'handle'; view: PageView; original: Annot; index: number }
  | { kind: 'turn'; view: PageView; original: ImageAnnot; centre: Point; start: number }
  | { kind: 'ink'; view: PageView; id: string; points: Point[]; pressure: number[] | null; base: InkAnnot | null }
  | { kind: 'box'; view: PageView; id: string; start: Point }
  | { kind: 'line'; view: PageView; id: string; start: Point }
  | { kind: 'erase'; view: PageView; erased: number }
  | { kind: 'crop'; view: PageView; start: Point; el: HTMLDivElement }
  | { kind: 'linkbox'; view: PageView; start: Point; el: HTMLDivElement };

/** Who new comments are from; set in the comments panel. */
export function commentAuthor(): string {
  try {
    return localStorage.getItem('inkleaf.author') ?? '';
  } catch {
    return '';
  }
}

/** Default size of a new form field of each kind, in points. */
const FIELD_SIZES: Record<FieldKind, [number, number]> = {
  text: [170, 22], multiline: [220, 64], checkbox: [14, 14], dropdown: [150, 22],
};
/** A link made with a click rather than a drag: about a line of text. */
const DEFAULT_LINK_WIDTH = 180;
const DEFAULT_LINK_HEIGHT = 18;

const FIELD_NAMES: Record<FieldKind, string> = {
  text: 'Text', multiline: 'Comments', checkbox: 'Check', dropdown: 'Choice',
};

export interface Placement {
  assetId: string;
  /** A watermark to put on it as it's placed (a saved signature's, #56). */
  watermark?: Watermark | null;
  /** Default width in points when dropped. */
  width: number;
  /** Tool to return to afterwards. */
  then: Tool;
}

/**
 * The page's own copy of a picture mark, as the page draws it now: what a drag
 * of that mark leaves out of the page until it is dropped. A mark made from the
 * file's picture (ImageAnnot.native) is drawn by the page itself, so there is
 * nothing else on screen to hide it with.
 */
function nativeCover(a: Annot): HiddenPicture | undefined {
  if (a.type !== 'image' || !a.native) return undefined;
  return { box: { x: a.x, y: a.y, w: a.w, h: a.h } };
}

const BOX_TOOLS = new Set<Tool>(['highlight', 'rect', 'ellipse', 'cloud', 'whiteout', 'shade', 'redact', 'field']);
/** A pen stroke started within this long (ms) of the last one, close to it, joins it as one mark. */
const JOIN_MS = 1500;

export interface Selection {
  pageId: string;
  id: string;
}

/**
 * What a click on the page leaves alone, so it can take the cursor: InkLeaf's
 * own text boxes, ordinary form fields, and an XFA form's own fields, tick
 * boxes, lists and buttons (pdf.js draws those itself, in .xfaLayer).
 */
const TYPED_INTO = '.text-editor, .form-field, .xfaLayer :is(input, textarea, select, button)';

export class Editor extends EventTarget {
  tool: Tool = 'select';
  selection: Selection | null = null;
  /** What the Edit object tool has picked, of the page's own PDF objects. */
  objectSelection: ObjectSelection | null = null;
  /** Which kinds of native object the Edit object tool can pick. */
  objectFilter: ObjectFilter = 'all';
  styles: ToolStyles = loadStyles();
  placement: Placement | null = null;
  readonly text: TextEditor;
  /**
   * Asked before switching to a tool. Returning false blocks the switch and
   * fires a 'locked' event naming the tool, so the app can explain why.
   */
  canUseTool: (tool: Tool) => boolean = () => true;

  private drag: Drag | null = null;
  /**
   * A press that landed on a picture the PDF drew, held until the scan that
   * turns that picture into a mark comes back: the drag the press started
   * begins as soon as the mark exists, so the first drag moves it.
   */
  private pick: { pointerId: number; ux: number; uy: number } | null = null;
  /** A polygon being drawn: the page and mark it lives in, and the corners so far. */
  private polygon: { pageId: string; id: string; points: Point[] } | null = null;
  private spaceDown = false;
  /** The last handwriting mark and when its last stroke ended, so the next stroke close by can join it. */
  private lastInk: { pageId: string; id: string; at: number } | null = null;
  /** Set once a pen (stylus) is used: from then on a finger on the page moves it instead of drawing. */
  private penSeen = false;
  private toolBeforeSpace: Tool | null = null;
  private clipboard: { annot: Annot; pasteCount: number } | null = null;
  private hoverOutline: HTMLDivElement | null = null;
  private ghost: HTMLImageElement | null = null;
  /** Pictures cut out of the page for marks that move the page's own pictures, by the mark's asset id. */
  private cutOuts = new Map<string, HTMLCanvasElement>();
  /** Scanned native objects for each page, cleared whenever a pick could change them. */
  private objectCache = new Map<string, PageObject[]>();

  constructor(private viewer: Viewer, private getDoc: () => EditorDoc | null) {
    super();
    this.text = new TextEditor(viewer, getDoc);
    // After Esc the box stays selected, so it can be dragged or restyled
    // straight away without hunting for it again.
    this.text.onFinished = ({ pageId, id, kept, byKey }) => {
      if (kept && byKey) this.select({ pageId, id });
      this.dispatchEvent(new CustomEvent('selectionchange'));
    };
    this.text.onStarted = () => this.dispatchEvent(new CustomEvent('selectionchange'));
    this.text.onStyleKey = (name) => {
      const a = this.activeAnnot()?.annot;
      if (a && (a.type === 'text' || a.type === 'replace' || a.type === 'callout')) this.applyStyle('text', { [name]: !a[name] });
    };
    this.attach();
    onTextMarks((kind) => this.markSelectedText(kind), () => {
      // the Highlight tool, dragged across words: they're highlighted at once
      if (this.tool !== 'highlight') return false;
      return this.markSelectedText('highlight');
    });
    onShadeSelection(() => this.shadeSelectedText());
  }

  /**
   * Marks the selected words of the PDF: a highlight over each line of them,
   * or a line under or through them. One mark for each page they're on.
   */
  markSelectedText(kind: MarkupKind, colour?: string): boolean {
    const doc = this.doc;
    if (!doc || !this.canUseTool('highlight')) return false;
    // a style shortcut brings its own colour; otherwise the Highlight tool's, or the usual line colour
    const color = colour ?? (kind === 'highlight' ? this.styles.highlight.color : LINE_COLOUR);
    let last: { pageId: string; id: string } | null = null;
    for (const { page, lines } of selectedLines()) {
      const view = this.viewer.viewAt(page);
      if (!view?.viewport) continue;
      const boxes = lines.map((r) => {
        const [x0, y0] = this.viewer.toUser(view, r.left, r.top);
        const [x1, y1] = this.viewer.toUser(view, r.right, r.bottom);
        return normBox(x0, y0, x1, y1);
      }).filter((b) => b.w > 0.5 && b.h > 0.5);
      if (!boxes.length) continue;
      const x0 = Math.min(...boxes.map((b) => b.x)), y0 = Math.min(...boxes.map((b) => b.y));
      const x1 = Math.max(...boxes.map((b) => b.x + b.w)), y1 = Math.max(...boxes.map((b) => b.y + b.h));
      const annot: MarkupAnnot = {
        id: newId('mk'), type: 'markup', kind, color, lines: boxes,
        x: x0, y: y0, w: x1 - x0, h: y1 - y0, angle: doc.displayRotation(view.ref),
      };
      doc.addAnnot(view.ref.id, annot);
      last = { pageId: view.ref.id, id: annot.id };
    }
    if (!last) return false;
    doc.commit();
    clearPageText();
    this.select(last);
    return true;
  }

  /**
   * Shades the selected words: a see-through box over each line of them, in the
   * Shading tool's colour, so the page still shows through and the words stay
   * readable. One box per line, so a selection down a paragraph follows the
   * words instead of squaring off the gaps beside them.
   */
  shadeSelectedText(): boolean {
    const doc = this.doc;
    if (!doc || !this.canUseTool('shade')) return false;
    const { color, opacity } = this.styles.shade;
    let last: { pageId: string; id: string } | null = null;
    for (const { page, lines } of selectedLines()) {
      const view = this.viewer.viewAt(page);
      if (!view?.viewport) continue;
      for (const r of lines) {
        const [x0, y0] = this.viewer.toUser(view, r.left, r.top);
        const [x1, y1] = this.viewer.toUser(view, r.right, r.bottom);
        const box = normBox(x0, y0, x1, y1);
        if (box.w <= 0.5 || box.h <= 0.5) continue;
        const annot: WhiteoutAnnot = { id: newId('sh'), type: 'whiteout', color, opacity, ...box };
        doc.addAnnot(view.ref.id, annot);
        last = { pageId: view.ref.id, id: annot.id };
      }
    }
    if (!last) return false;
    doc.commit();
    clearPageText();
    this.select(last);
    return true;
  }

  private get doc() {
    return this.getDoc();
  }

  /** A drag (drawing, moving, resizing) is under way. */
  get gesturing(): boolean {
    return this.drag !== null;
  }

  // --- hooks used by the viewer ---------------------------------------------

  hidden(): Set<string> {
    const ids = new Set<string>();
    const doc = this.doc;
    if (this.text.active && doc) {
      const found = doc.findAnnot(this.text.editingId);
      if (found?.annot.type === 'text') ids.add(found.annot.id);
    }
    return ids;
  }

  coverOnly(): Set<string> {
    const doc = this.doc;
    if (!this.text.active || !doc) return new Set();
    const found = doc.findAnnot(this.text.editingId);
    return found?.annot.type === 'replace' ? new Set([found.annot.id]) : new Set();
  }

  selectedId(): string | null {
    return this.text.active ? null : this.selection?.id ?? null;
  }

  // --- tool & selection --------------------------------------------------------

  setTool(tool: Tool) {
    // leaving the Polygon tool keeps the corners placed so far
    if (this.polygon && tool !== 'polygon') this.finishPolygon(false);
    if (!this.canUseTool(tool)) {
      this.dispatchEvent(new CustomEvent<Tool>('locked', { detail: tool }));
      return;
    }
    if (this.text.active) this.text.finish();
    if (tool !== 'image' && tool !== 'sign') this.cancelPlacement();
    if (tool !== 'select') this.select(null);
    const wasLink = this.tool === 'link';
    if (tool !== 'object' && this.objectSelection) this.setObjectSelection(null);
    if (tool === 'object') this.objectCache.clear();
    this.tool = tool;
    // every link box shows while the Link tool is in hand: a link with no
    // border is invisible otherwise, and nobody can check what they can't see
    linkLook.tool = tool === 'link';
    if (linkLook.tool || wasLink) this.viewer.redraw();
    this.viewer.container.dataset.tool = tool;
    this.viewer.setTextSelectable(tool === 'select' || tool === 'highlight');
    if (tool !== 'select') clearPageText();
    this.clearHover();
    this.dispatchEvent(new CustomEvent('toolchange'));
  }

  /**
   * Follows the link under the pointer, if there is one: the app decides where
   * it goes (a page here, or out to a browser), so this only says which link.
   */
  private openLinkAt(view: PageView, ux: number, uy: number): boolean {
    const link = this.topmostAt(view, ux, uy, (a) => a.type === 'link');
    if (!link) return false;
    this.select({ pageId: view.ref.id, id: link.id });
    this.dispatchEvent(new CustomEvent<{ pageId: string; id: string }>('link-open', { detail: { pageId: view.ref.id, id: link.id } }));
    return true;
  }

  select(selection: Selection | null) {
    const before = this.selection;
    this.selection = selection;
    const pages = [before?.pageId, selection?.pageId].filter((p): p is string => !!p);
    this.viewer.redraw([...new Set(pages)]);
    this.dispatchEvent(new CustomEvent('selectionchange'));
  }

  selectedAnnot(): Annot | null {
    if (!this.selection || !this.doc) return null;
    return this.doc.annots(this.selection.pageId).find((a) => a.id === this.selection!.id) ?? null;
  }

  /** The annotation the options bar should describe: being edited, or selected. */
  activeAnnot(): { pageId: string; annot: Annot } | null {
    const doc = this.doc;
    if (!doc) return null;
    if (this.text.active) return doc.findAnnot(this.text.editingId);
    const a = this.selectedAnnot();
    return a ? { pageId: this.selection!.pageId, annot: a } : null;
  }

  /** Changes style for the current tool and anything selected or being edited. */
  applyStyle<K extends keyof ToolStyles>(group: K, patch: Partial<ToolStyles[K]>, options: { remember?: boolean; focus?: boolean } = {}) {
    // a font from inside one PDF means nothing to the next, so that kind of
    // choice changes the text in hand without becoming the default
    if (options.remember !== false) {
      Object.assign(this.styles[group], patch);
      saveStyles(this.styles);
    }

    const doc = this.doc;
    const active = this.activeAnnot();
    if (doc && active) {
      const a = active.annot;
      let updated = { ...a, ...patch } as Annot;
      if (updated.type === 'stamp' && 'date' in patch) {
        // the tool remembers "with a date"; a stamp stores the date itself
        const want = (patch as { date?: boolean }).date;
        updated = { ...updated, date: want ? (a.type === 'stamp' && a.date) || new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : null };
      }
      if (this.text.active) {
        this.text.restyle(patch as Partial<TextAnnot>, { focus: options.focus });
      } else if (styleGroupFor(a.type) === group) {
        doc.updateAnnot(active.pageId, updated);
        doc.commit();
      }
    }
    this.dispatchEvent(new CustomEvent('stylechange'));
  }

  /**
   * Changes how a selected link looks. Its border lives in one object on the
   * link, so it is not spread over the mark the way a colour is; and the same
   * choice becomes the border of the next link made.
   */
  setLinkBorder(patch: Partial<LinkBorder>): boolean {
    const doc = this.doc;
    const active = this.activeAnnot();
    if (!doc || active?.annot.type !== 'link') return false;
    Object.assign(this.styles.link, patch);
    saveStyles(this.styles);
    const link = active.annot;
    doc.updateAnnot(active.pageId, { ...link, border: { ...link.border, ...patch } });
    doc.commit();
    this.dispatchEvent(new CustomEvent('stylechange'));
    return true;
  }

  resetStyles() {
    this.styles = structuredClone(DEFAULT_STYLES);
    saveStyles(this.styles);
    this.dispatchEvent(new CustomEvent('stylechange'));
  }

  // --- the page's own objects (Edit object) ---------------------------------------

  /** The picked object, when it is on this page (the viewer draws its box). */
  objectSelectionFor(pageId: string): ObjectSelection | null {
    return this.objectSelection?.pageId === pageId ? this.objectSelection : null;
  }

  /** Narrows what the Edit object tool can pick (All / Text / Images / Shapes / Shading). */
  setObjectFilter(filter: ObjectFilter) {
    if (this.objectFilter === filter) return;
    this.objectFilter = filter;
    this.setObjectSelection(null);
    this.dispatchEvent(new CustomEvent('objectfilter'));
  }

  private setObjectSelection(selection: ObjectSelection | null) {
    const before = this.objectSelection?.pageId;
    this.objectSelection = selection;
    const pages = [before, selection?.pageId].filter((p): p is string => !!p);
    this.viewer.redraw([...new Set(pages)]);
    this.dispatchEvent(new CustomEvent('selectionchange'));
  }

  /**
   * The pictures the page draws, cached against the page itself: the same page
   * object keeps the same answer, and a new one (a display copy, say) does not.
   */
  private imageCache = new Map<string, { page: PDFPageProxy; objects: PageObject[] }>();

  /**
   * Reads a page's pictures before the pointer presses on one. A press cannot
   * start a drag until it knows what it pressed, and on a page carrying a photo
   * that read costs more than the redraw it enables.
   *
   * Called as the pointer moves over a page rather than as the page is drawn: a
   * hand reaches the picture over a few frames, which is enough, and pages
   * scrolled past without the pointer on them cost nothing. Reading every page
   * as it was drawn made scrolling a 300-page document about 9% slower.
   */
  warmImageScan(view: PageView) {
    if (!this.doc || this.tool !== 'select' || !view.pdfPage || !view.renderedKey) return;
    if (this.imageCache.get(view.ref.id)?.page === view.pdfPage) return;
    this.scanImages(view).catch(() => {
      // a page whose pictures cannot be read is one nothing can be picked on
    });
  }

  private scanImages(view: PageView): Promise<PageObject[]> {
    const pageId = view.ref.id;
    const cached = this.imageCache.get(pageId);
    if (cached && cached.page === view.pdfPage) return Promise.resolve(cached.objects);
    if (!view.pdfPage) return Promise.resolve([]);
    const page = view.pdfPage;
    return scanPageDrawn(page).then((objects) => {
      const images = objects.filter((o) => o.kind === 'image');
      this.imageCache.set(pageId, { page, objects: images });
      return images;
    });
  }

  private scanObjects(view: PageView): Promise<PageObject[]> {
    const pageId = view.ref.id;
    const cached = this.objectCache.get(pageId);
    if (cached) return Promise.resolve(cached);
    if (!view.pdfPage) return Promise.resolve([]);
    return scanPageObjects(view.pdfPage).then((objects) => {
      this.objectCache.set(pageId, objects);
      return objects;
    });
  }

  /** Picks the smallest object under the pointer, of the kinds the filter shows. */
  private pickObject(view: PageView, ux: number, uy: number) {
    this.scanObjects(view).then((objects) => {
      if (this.tool !== 'object') return;
      const hit = objectAt(objects, ux, uy, this.objectFilter, this.tolerance());
      this.setObjectSelection(hit ? { pageId: view.ref.id, kind: hit.kind, box: hit.box, unavailable: !!hit.unavailable, image: hit.image } : null);
    });
  }

  /** Tab / Shift+Tab: the next object of the shown kinds on the picked page. */
  private cycleObject(view: PageView, delta: 1 | -1) {
    this.scanObjects(view).then((objects) => {
      if (this.tool !== 'object') return;
      const from = this.objectSelection?.pageId === view.ref.id ? this.objectSelection : null;
      const next = stepObject(objects, this.objectFilter, from, delta);
      this.setObjectSelection(next ? { pageId: view.ref.id, kind: next.kind, box: next.box, unavailable: !!next.unavailable, image: next.image } : null);
    });
  }

  /**
   * A click on a picture the PDF itself drew: it becomes an ordinary image mark
   * that the save moves for real, so the file keeps its own bytes and nothing
   * under the picture is touched (see exporter.ts).
   */
  private pickPageImage(view: PageView, ux: number, uy: number, pointerId: number) {
    const doc = this.doc;
    if (!doc) return;
    void this.scanImages(view).then((objects) => {
      if ((this.tool !== 'select' && this.tool !== 'object') || !this.doc) return;
      const hit = objectAt(objects, ux, uy, 'image', this.tolerance());
      if (!hit || hit.unavailable) {
        this.pick = null;
        return;
      }
      const at = hit.box;
      // the picture as the page draws it, so the page can be drawn again
      // without it while the drag is live (Viewer.setHidden)
      const hidden: HiddenPicture = { box: at, widthPx: hit.image?.widthPx, heightPx: hit.image?.heightPx };
      // the same picture picked up before and left where it was is used again,
      // rather than stacking a second mark on it
      const near = (n: Box) => Math.abs(n.x - at.x) < 0.5 && Math.abs(n.y - at.y) < 0.5 && Math.abs(n.w - at.w) < 0.5 && Math.abs(n.h - at.h) < 0.5;
      const earlier = doc.annots(view.ref.id).find((a): a is ImageAnnot => a.type === 'image' && !!a.native && near(a.native) && !movedPicture(a));
      const annot: ImageAnnot = earlier ?? {
        // the mark's own picture is a cut-out of the page, kept under this name
        // while it is dragged (see cutOut); nothing else is stored for it
        id: newId('img'), type: 'image', x: at.x, y: at.y, w: at.w, h: at.h, angle: doc.displayRotation(view.ref),
        asset: newId('img'), native: { x: at.x, y: at.y, w: at.w, h: at.h },
      };
      // Not an undo step of its own: picking a picture up changes nothing you
      // can see, so the step is the move or resize that follows it.
      if (!earlier) doc.addAnnot(view.ref.id, annot);
      // Edit object keeps its own pick (and its panel) until the picture moves
      if (this.tool !== 'object') this.select({ pageId: view.ref.id, id: annot.id });
      // The press that picked it up is still down. Until now that press only
      // selected the picture and the drag that followed did nothing, which
      // reads as the app ignoring the first drag: carry on into the move.
      const pick = this.pick;
      this.pick = null;
      // a press that also started selecting the page's words keeps selecting them
      if (!pick || pick.pointerId !== pointerId || this.doc !== doc || this.selectingText) return;
      this.drag = { kind: 'move', view, original: annot, start: [pick.ux, pick.uy], moved: false, hidden };
      try {
        this.viewer.container.setPointerCapture(pointerId);
      } catch {
        // the pointer has gone already: nothing to drag
      }
    });
  }

  /**
   * The picture as it looks on screen right now, cut out of the page. Only for
   * showing it while it's dragged: the file keeps its own pixels.
   */
  private cutOut(view: PageView, box: { x: number; y: number; w: number; h: number }): HTMLCanvasElement | null {
    const vp = view.viewport;
    if (!vp) return null;
    const [x0, y0] = vp.convertToViewportPoint(box.x, box.y + box.h);
    const [x1, y1] = vp.convertToViewportPoint(box.x + box.w, box.y);
    const source = view.base.width ? view.base : view.preview;
    const r = source.width / (vp.width || source.width || 1);
    const left = Math.round(Math.min(x0, x1) * r);
    const top = Math.round(Math.min(y0, y1) * r);
    const width = Math.max(1, Math.round(Math.abs(x1 - x0) * r));
    const height = Math.max(1, Math.round(Math.abs(y1 - y0) * r));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) return null;
    try {
      context.drawImage(source, left, top, width, height, 0, 0, width, height);
    } catch {
      return null;
    }
    return canvas;
  }

  /**
   * Keeps the picture under the pointer while a picture the page drew is moved:
   * until the page is drawn again with it in its new place (projections.ts),
   * the page still shows it where the file has it.
   */
  private holdPicture(view: PageView, annot: Annot) {
    if (annot.type !== 'image' || !annot.native) return;
    const doc = this.doc;
    if (!doc) return;
    let cut = this.cutOuts.get(annot.asset);
    if (!cut) {
      const made = this.cutOut(view, annot);
      if (!made) return;
      cut = made;
      this.cutOuts.set(annot.asset, cut);
    }
    doc.images.set(annot.asset, cut);
  }

  /**
   * The page draws the picture itself again, so the copy cut out of it can go.
   * With no source given, only copies whose mark has gone.
   */
  forgetPictures(srcId?: string, pageId?: string) {
    const doc = this.doc;
    for (const assetId of [...this.cutOuts.keys()]) {
      const mark = this.markWithAsset(assetId);
      const stale = !mark
        || (srcId !== undefined && doc?.pages.find((p) => p.id === mark.pageId)?.src === srcId)
        || (pageId !== undefined && mark.pageId === pageId);
      if (!stale) continue;
      this.cutOuts.delete(assetId);
      doc?.images.delete(assetId);
    }
  }

  /**
   * A dropped picture stays a layer where it was dropped: the page keeps
   * drawing itself without it and the mark keeps drawing it, the way a PDF
   * viewer keeps its content and its objects apart. Nothing waits for the page
   * to be redrawn, so the drop is finished the moment the button comes up.
   *
   * The page takes the picture back when it has been drawn with it in its new
   * place (projections.ts, from the change handler). Dropped back where the
   * file has it, it takes it back at once: there is nothing to wait for.
   */
  private settleHidden(drag: Extract<Drag, { kind: 'move' }>) {
    if (!drag.hidden) return;
    const pageId = drag.view.ref.id;
    const a = this.doc?.annots(pageId).find((x) => x.id === drag.original.id);
    const img = a && a.type === 'image' ? a : null;
    const native = img?.native ?? null;
    const back = !img || (!!native &&
      Math.abs(img.x - native.x) < 0.5 && Math.abs(img.y - native.y) < 0.5 &&
      Math.abs(img.w - native.w) < 0.5 && Math.abs(img.h - native.h) < 0.5);
    if (!back) return;
    this.viewer.setHidden(pageId, null);
    this.forgetPictures(pageId);
  }

  private markWithAsset(assetId: string): { pageId: string; annot: Annot } | null {
    const doc = this.doc;
    if (!doc) return null;
    for (const page of doc.pages) {
      const found = doc.annots(page.id).find((a) => a.type === 'image' && a.native && a.asset === assetId);
      if (found) return { pageId: page.id, annot: found };
    }
    return null;
  }

  /**
   * Deletes the picked native object for real: an invisible redaction box over
   * it makes the save strip what is underneath out of the file (see
   * exporter.ts redactionJobs). An ordinary annotation, so undo works.
   */
  /** Takes one of the page's own pictures out on save; what it was drawn over stays. */
  private dropPagePicture(pageId: string, at: Box) {
    this.doc?.addAnnot(pageId, {
      id: newId('obj'), type: 'redact', x: at.x, y: at.y, w: at.w, h: at.h, color: '#000000', objectDelete: true, objectKind: 'image',
    });
  }

  /**
   * Drops the marks that move the page's own picture at this box.
   *
   * Deleting or replacing that picture puts a box in the file that strips it
   * out. A mark that also moves it would send the save a move for a picture the
   * file no longer draws where the move says, and the save refuses the whole
   * file rather than write something it cannot honour. The delete or the
   * replacement wins, so those marks go with it.
   */
  private dropMovesFor(pageId: string, box: Box): void {
    const doc = this.doc;
    if (!doc) return;
    const same = (a: number, b: number) => Math.abs(a - b) <= 0.5;
    for (const a of doc.annots(pageId)) {
      if (a.type !== 'image' || !a.native) continue;
      const at = a.native;
      if (!same(at.x, box.x) || !same(at.y, box.y) || !same(at.w, box.w) || !same(at.h, box.h)) continue;
      doc.removeAnnot(pageId, a.id);
    }
  }

  deleteObject(): boolean {
    const sel = this.objectSelection;
    const doc = this.doc;
    if (!sel || !doc) return false;
    const box = sel.box;
    doc.addAnnot(sel.pageId, {
      id: newId('obj'), type: 'redact', x: box.x, y: box.y, w: box.w, h: box.h, color: '#000000', objectDelete: true,
      objectKind: sel.kind,
    });
    this.dropMovesFor(sel.pageId, box);
    doc.commit();
    this.objectCache.delete(sel.pageId);
    this.setObjectSelection(null);
    return true;
  }

  /**
   * Puts a new picture in the picked image's place: the old object is removed
   * on save (the same redaction box) and the picture keeps the scanned box.
   */
  replaceObjectImage(assetId: string): boolean {
    const sel = this.objectSelection;
    const doc = this.doc;
    const asset = doc?.assets.get(assetId);
    const view = sel && this.viewer.views.get(sel.pageId);
    if (!sel || !doc || !asset || !view) return false;
    const box = sel.box;
    const annot: ImageAnnot = {
      id: newId('img'), type: 'image', x: box.x, y: box.y, w: box.w, h: box.h, angle: doc.displayRotation(view.ref), asset: asset.id,
    };
    doc.addAnnot(sel.pageId, annot);
    // the picture it replaces has to leave the file, or both would be drawn
    doc.addAnnot(sel.pageId, {
      id: newId('obj'), type: 'redact', x: box.x, y: box.y, w: box.w, h: box.h, color: '#000000', objectDelete: true,
      objectKind: 'image',
    });
    this.dropMovesFor(sel.pageId, box);
    doc.commit();
    this.objectCache.delete(sel.pageId);
    this.setObjectSelection(null);
    this.setTool('select');
    this.select({ pageId: sel.pageId, id: annot.id });
    return true;
  }

  /** Edits the words of the picked text object through the usual Edit text flow. */
  editObjectText(): boolean {
    const sel = this.objectSelection;
    const view = sel && this.viewer.views.get(sel.pageId);
    if (!sel || !view || sel.kind !== 'text') return false;
    const [ux, uy] = [sel.box.x + sel.box.w / 2, sel.box.y + sel.box.h / 2];
    this.setObjectSelection(null);
    this.startEditTextAt(view, ux, uy);
    return true;
  }

  editSelectedText() {
    const a = this.selectedAnnot();
    const view = this.selection && this.viewer.views.get(this.selection.pageId);
    if (!a || !view || (a.type !== 'text' && a.type !== 'replace')) return;
    this.select(null);
    this.text.start(view, a);
  }

  // --- placing images and signatures ---------------------------------------------

  startPlacement(placement: Placement) {
    this.setTool(placement.then === 'sign' ? 'sign' : 'image');
    this.placement = placement;
    this.dispatchEvent(new CustomEvent('toolchange'));
  }

  cancelPlacement() {
    this.placement = null;
    this.ghost?.remove();
    this.ghost = null;
  }

  private placeAt(view: PageView, ux: number, uy: number) {
    const doc = this.doc!;
    const placement = this.placement!;
    const asset = doc.assets.get(placement.assetId);
    if (!asset) return;
    // the page is shown turned clockwise by its rotation, so turning the
    // picture counter-clockwise by the same amount makes it read upright
    const angle = doc.displayRotation(view.ref);
    const lw = placement.width;
    const lh = (lw * asset.height) / asset.width;
    const sideways = angle % 180 !== 0;
    const w = sideways ? lh : lw, h = sideways ? lw : lh;
    const annot: ImageAnnot = { id: newId('img'), type: 'image', x: ux - w / 2, y: uy - h / 2, w, h, angle, asset: asset.id };
    doc.addAnnot(view.ref.id, annot);
    // placed with its watermark as one step, so one undo takes both away
    if (placement.watermark) void setWatermark(doc, view.ref.id, annot, placement.watermark).then(() => doc.commit());
    else doc.commit();
    this.cancelPlacement();
    this.setTool('select');
    this.select({ pageId: view.ref.id, id: annot.id });
  }

  private showGhost(view: PageView, clientX: number, clientY: number) {
    const doc = this.doc!;
    const asset = doc.assets.get(this.placement!.assetId);
    if (!asset) return;
    if (!this.ghost) {
      this.ghost = new Image();
      this.ghost.className = 'placement-ghost';
      this.ghost.src = asset.dataUrl;
    }
    if (this.ghost.parentElement !== view.overlay) view.overlay.append(this.ghost);
    const [x, y] = this.viewer.local(view, clientX, clientY);
    const wPx = this.placement!.width * this.viewer.scale;
    const hPx = (wPx * asset.height) / asset.width;
    Object.assign(this.ghost.style, { left: `${x - wPx / 2}px`, top: `${y - hPx / 2}px`, width: `${wPx}px`, height: `${hPx}px` });
  }

  // --- deleting, copying -----------------------------------------------------------

  /** Whether a copied mark is waiting to be pasted (the mark menu greys Paste out when not). */
  get canPaste() {
    return !!this.clipboard;
  }

  deleteSelected() {
    const doc = this.doc;
    if (!doc || !this.selection) return false;
    const a = this.selectedAnnot();
    doc.removeAnnot(this.selection.pageId, this.selection.id);
    // a picture picked up off the page: taking the mark away would only put
    // the picture back where it was, so the page's own copy goes instead
    if (a?.type === 'image' && a.native) this.dropPagePicture(this.selection.pageId, a.native);
    doc.commit();
    this.select(null);
    return true;
  }

  copySelected(cut = false) {
    const a = this.selectedAnnot();
    // another app's mark is drawn by the file, so there's nothing here to copy,
    // and neither is a picture picked up off the page: its pixels stay in the file
    if (!a || a.type === 'other' || (a.type === 'image' && a.native)) return false;
    this.clipboard = { annot: structuredClone(a), pasteCount: 0 };
    if (cut) this.deleteSelected();
    return true;
  }

  paste() {
    const doc = this.doc;
    if (!doc || !this.clipboard) return false;
    const pageId = this.viewer.currentPageId ?? doc.pages[0]?.id;
    if (!pageId) return false;
    this.clipboard.pasteCount++;
    const offset = 12 * this.clipboard.pasteCount;
    const copy = { ...moveAnnot(structuredClone(this.clipboard.annot), offset, -offset), id: newId('a') } as Annot;
    // a pasted replacement no longer sits on the text it replaced, so it
    // becomes ordinary text
    const annot: Annot = copy.type === 'replace'
      ? { id: copy.id, type: 'text', x: copy.x, y: copy.y, angle: copy.angle, text: copy.text, size: copy.size, font: copy.font, family: copy.family, bold: copy.bold, italic: copy.italic, underline: copy.underline, color: copy.color, background: copy.background, align: copy.align, opacity: copy.opacity }
      : copy;
    doc.addAnnot(pageId, annot);
    doc.commit();
    if (this.tool !== 'select') this.setTool('select');
    this.select({ pageId, id: annot.id });
    return true;
  }

  duplicateSelected() {
    if (!this.copySelected()) return false;
    const pageId = this.selection!.pageId;
    const current = this.viewer.currentPageId;
    this.viewer.currentPageId = pageId;
    this.paste();
    this.viewer.currentPageId = current;
    return true;
  }

  /**
   * Swaps the picture in the selected image mark for another one, leaving the
   * box exactly where it was, so a replaced picture keeps its place on the page.
   */
  async replaceSelectedImage(dataUrl: string): Promise<boolean> {
    const doc = this.doc;
    const at = this.selection;
    if (!doc || !at) return false;
    const annot = doc.annots(at.pageId).find((a) => a.id === at.id);
    if (!annot || annot.type !== 'image') return false;
    const asset = await doc.addAsset(dataUrl);
    // a turned picture no longer says its own shape through the box, so keep the ratio
    const ratio = annot.angle % 90 !== 0 ? asset.width / asset.height : undefined;
    // a picture picked up off the page becomes a picture of ours, and the
    // page's own copy leaves the file instead of being moved
    const { native, ...rest } = annot;
    doc.updateAnnot(at.pageId, { ...rest, asset: asset.id, ratio });
    if (native) this.dropPagePicture(at.pageId, native);
    doc.commit();
    this.select(at);
    return true;
  }

  nudge(dxPx: number, dyPx: number) {    const doc = this.doc;
    const a = this.selectedAnnot();
    const view = this.selection && this.viewer.views.get(this.selection.pageId);
    if (!doc || !a || a.type === 'other' || !view?.viewport) return;
    // convert a screen-direction nudge into user space, honouring rotation
    const [x0, y0] = view.viewport.convertToPdfPoint(0, 0);
    const [x1, y1] = view.viewport.convertToPdfPoint(dxPx * this.viewer.scale, dyPx * this.viewer.scale);
    doc.updateAnnot(this.selection!.pageId, moveAnnot(a, x1 - x0, y1 - y0));
  }

  // --- pointer handling -----------------------------------------------------------

  private attach() {
    const root = this.viewer.container;
    root.addEventListener('pointerdown', (e) => {
      if (this.touchDown(e)) return;
      this.onPointerDown(e);
    });
    // a pinch takes over from whatever the first finger started
    root.addEventListener('pointermove', (e) => this.touchMove(e));
    const lift = (e: PointerEvent) => this.touchUp(e);
    root.addEventListener('pointerup', lift);
    root.addEventListener('pointercancel', lift);
    // Clicking the page shouldn't move keyboard focus (or start a text
    // selection); otherwise a text box we just opened would lose focus at once.
    // A Select press on the PDF's own words is followed in text-select.ts,
    // which sets the selection itself, so all this does is keep it.
    root.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement).closest(TYPED_INTO)) return;
      e.preventDefault();
      if (!this.selectingText) clearPageText();
      this.selectingText = false;
    });
    this.viewer.setTextSelectable(this.tool === 'select' || this.tool === 'highlight');
    root.addEventListener('pointermove', (e) => this.onPointerMove(e));
    root.addEventListener('pointerup', (e) => this.onPointerUp(e));
    root.addEventListener('pointercancel', () => this.cancelDrag());
    root.addEventListener('dblclick', (e) => this.onDoubleClick(e));
    // a held finger selects words our way (text-select.ts); the phone's own
    // long-press menu and selection handles would fight it. On a computer a
    // right-click on a mark picks it and asks app.ts for its menu; the page
    // and the page list have no menu of their own yet.
    root.addEventListener('contextmenu', (e) => {
      if ((e.target as HTMLElement).closest('.page-text')) e.preventDefault();
      if (isMobile()) return;
      const view = this.viewer.viewAt(e.target);
      if (!view?.viewport || !this.doc) return;
      const [ux, uy] = this.viewer.toUser(view, e.clientX, e.clientY);
      const hit = this.topmostAt(view, ux, uy);
      if (!hit) return;
      e.preventDefault();
      this.select({ pageId: view.ref.id, id: hit.id });
      this.dispatchEvent(new CustomEvent('mark-menu', {
        detail: { pageId: view.ref.id, id: hit.id, clientX: e.clientX, clientY: e.clientY },
      }));
    });
    root.addEventListener('pointerleave', () => {
      this.clearHover();
      this.ghost?.remove();
    });
    root.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      // trackpad pinches arrive as small ctrl+wheel deltas
      const factor = Math.exp(-e.deltaY * (Math.abs(e.deltaY) < 10 ? 0.01 : 0.002));
      this.viewer.setScale(this.viewer.scale * factor, e);
    }, { passive: false });

    window.addEventListener('keydown', (e) => this.onKeyDown(e));
    window.addEventListener('keyup', (e) => this.onKeyUp(e));
  }

  // --- touch: two fingers zoom and scroll, whatever tool is picked ---------------------------------

  private touches = new Map<number, { x: number; y: number }>();
  /** Set by a Select press that started selecting the page's words, so mousedown keeps it. */
  private selectingText = false;
  private pinch: { distance: number; scale: number; mid: { x: number; y: number }; frame: number } | null = null;

  private fingers() {
    const [a, b] = [...this.touches.values()];
    return { distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  }

  /** Returns true when the touch belongs to a pinch, so the tools should leave it alone. */
  private touchDown(e: PointerEvent): boolean {
    if (e.pointerType !== 'touch') return false;
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.touches.size < 2) return this.pinch !== null;
    if (!this.pinch) {
      // undo whatever the first finger began (a stroke, a move) and switch to zooming
      this.cancelDrag();
      const { distance, mid } = this.fingers();
      this.pinch = { distance, scale: this.viewer.scale, mid, frame: 0 };
    }
    return true;
  }

  private touchMove(e: PointerEvent) {
    if (e.pointerType !== 'touch' || !this.touches.has(e.pointerId)) return;
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pinch = this.pinch;
    if (!pinch || this.touches.size < 2) return;
    e.stopImmediatePropagation();
    if (pinch.frame) return;
    pinch.frame = requestAnimationFrame(() => {
      pinch.frame = 0;
      if (this.pinch !== pinch || this.touches.size < 2) return;
      const { distance, mid } = this.fingers();
      this.viewer.setScale(pinch.scale * (distance / pinch.distance), { clientX: mid.x, clientY: mid.y });
      const c = this.viewer.container;
      c.scrollLeft -= mid.x - pinch.mid.x;
      c.scrollTop -= mid.y - pinch.mid.y;
      pinch.mid = mid;
    });
  }

  private touchUp(e: PointerEvent) {
    if (e.pointerType !== 'touch') return;
    this.touches.delete(e.pointerId);
    // the pinch ends once every finger is off the screen
    if (!this.touches.size && this.pinch) {
      cancelAnimationFrame(this.pinch.frame);
      this.pinch = null;
    }
  }

  private tolerance() {
    return 5 / this.viewer.scale;
  }

  private topmostAt(view: PageView, ux: number, uy: number, filter?: (a: Annot) => boolean): Annot | null {
    const annots = this.doc!.annots(view.ref.id);
    for (let i = annots.length - 1; i >= 0; i--) {
      const a = annots[i];
      if (filter && !filter(a)) continue;
      if (hitTest(a, ux, uy, this.tolerance())) return a;
    }
    return null;
  }

  private handleAt(view: PageView, clientX: number, clientY: number): number {
    const a = this.selectedAnnot();
    if (!a || this.selection!.pageId !== view.ref.id) return -1;
    const [px, py] = this.viewer.local(view, clientX, clientY);
    const handles = handlesFor(a);
    for (let i = 0; i < handles.length; i++) {
      const [hx, hy] = this.viewer.toLocal(view, ...handles[i]);
      if (Math.abs(hx - px) <= 7 && Math.abs(hy - py) <= 7) return i;
    }
    return -1;
  }

  /** The selected picture's turning handle, if the pointer is on it. */
  private turnHandleAt(view: PageView, clientX: number, clientY: number): { original: ImageAnnot; centre: Point } | null {
    const a = this.selectedAnnot();
    if (a?.type !== 'image' || this.selection!.pageId !== view.ref.id) return null;
    const b = annotBounds(a);
    const corners = ([[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]] as Point[])
      .map(([x, y]) => this.viewer.toLocal(view, x, y) as Point);
    const { centre, knob, radius } = turnHandle(corners, 1, view.el.getBoundingClientRect().height);
    const [px, py] = this.viewer.local(view, clientX, clientY);
    return Math.hypot(px - knob[0], py - knob[1]) <= radius + 3 ? { original: a, centre } : null;
  }

  private onPointerDown(e: PointerEvent) {
    const doc = this.doc;
    if (!doc || e.button === 1 || (e.button === 0 && this.spaceDown)) {
      if (doc) this.startPan(e);
      return;
    }
    // the eraser end of a pen rubs out, whatever the tool
    const penEraser = e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32) !== 0);
    if (e.button !== 0 && !penEraser) return;
    if ((e.target as HTMLElement).closest(TYPED_INTO)) return;

    const view = this.viewer.viewAt(e.target);
    const wasEditing = this.text.active;
    if (wasEditing) this.text.finish();

    if (!view?.viewport) {
      this.select(null);
      if (this.tool === 'hand' || e.pointerType === 'touch') this.startPan(e);
      return;
    }

    const [ux, uy] = this.viewer.toUser(view, e.clientX, e.clientY);
    const pageId = view.ref.id;
    const capture = () => this.viewer.container.setPointerCapture(e.pointerId);

    let tool: Tool = penEraser ? 'eraser' : this.tool;
    // With Edit object, a mark of ours (a picture already picked up, or
    // anything drawn) and its handles work just as they do with Select
    if (tool === 'object' && (this.turnHandleAt(view, e.clientX, e.clientY) || this.handleAt(view, e.clientX, e.clientY) >= 0
      // a picture only picked up, not yet moved, is still the page's own object
      || this.topmostAt(view, ux, uy, (a) => !(a.type === 'image' && a.native && !movedPicture(a))))) {
      this.setObjectSelection(null);
      tool = 'select';
    }
    switch (tool) {
      case 'hand':
        // the Hand tool is how a link is followed, the way it is in a reader:
        // dragging still moves the page, a click on a link opens it
        if (this.openLinkAt(view, ux, uy)) return;
        this.startPan(e);
        return;

      case 'select': {
        this.pick = null;
        // Ctrl (or Cmd) turns a click into "go there", whatever is selected
        if ((e.ctrlKey || e.metaKey) && this.openLinkAt(view, ux, uy)) {
          e.preventDefault();
          return;
        }
        const turn = this.turnHandleAt(view, e.clientX, e.clientY);
        if (turn) {
          const [px, py] = this.viewer.local(view, e.clientX, e.clientY);
          this.drag = { kind: 'turn', view, original: turn.original, centre: turn.centre, start: Math.atan2(py - turn.centre[1], px - turn.centre[0]) };
          Object.assign(turnGuide, { active: true, pointer: [px, py], snapped: false });
          this.viewer.beginLive(pageId, this.selection!.id);
          capture();
          return;
        }
        const handle = this.handleAt(view, e.clientX, e.clientY);
        if (handle >= 0) {
          const original = this.selectedAnnot()!;
          this.drag = { kind: 'handle', view, original, index: handle };
          this.holdPicture(view, original);
          this.viewer.beginLive(pageId, this.selection!.id);
          capture();
          return;
        }
        const hit = this.topmostAt(view, ux, uy);
        if (hit?.type === 'other') {
          // another app's mark: it can be picked (to delete), not moved
          this.select({ pageId, id: hit.id });
        } else if (hit) {
          this.select({ pageId, id: hit.id });
          this.drag = { kind: 'move', view, original: hit, start: [ux, uy], moved: false, hidden: nativeCover(hit) };
          capture();
        } else {
          this.select(null);
          // a picture the PDF drew: picking it up makes it a mark the save can move,
          // and the press carries on into a drag of it (see pickPageImage)
          this.pick = { pointerId: e.pointerId, ux, uy };
          this.pickPageImage(view, ux, uy, e.pointerId);
          // on a touch screen, dragging an empty spot scrolls the page
          // (holding a finger still on a word selects it instead)
          if (e.pointerType === 'touch') {
            clearPageText();
            this.startPan(e);
            holdToSelect(e, () => {
              this.drag = null;
              this.viewer.container.classList.remove('panning');
            });
          }
          // on or beside the page's own words, select them to copy
          else this.selectingText = startTextSelect(e);
        }
        return;
      }

      case 'eraser': {
        this.drag = { kind: 'erase', view, erased: 0 };
        this.eraseAt(view, ux, uy);
        capture();
        return;
      }

      case 'pen': {
        if (e.pointerType === 'pen') this.penSeen = true;
        // once a pen is in use, a hand resting on the screen moves the page instead of drawing
        if (e.pointerType === 'touch' && this.penSeen) {
          this.startPan(e);
          return;
        }
        const s = this.styles.pen;
        const points: Point[] = [[ux, uy]];
        // a pen says how hard it's pressed; a mouse or finger doesn't
        const pressure = e.pointerType === 'pen' ? [e.pressure || 0.5] : null;
        // a stroke started soon after the last one, close to it, joins it as one mark
        const base = this.joinableInk(view, ux, uy);
        let id: string;
        if (base) {
          id = base.id;
        } else {
          id = newId('ink');
          doc.addAnnot(pageId, { id, type: 'ink', points, ...(pressure ? { pressure } : {}), color: s.color, width: s.width, opacity: s.opacity });
        }
        this.drag = { kind: 'ink', view, id, points, pressure, base };
        this.viewer.beginLive(pageId, id);
        if (base) this.showStroke(this.drag, { points, ...(pressure ? { pressure } : {}) }, true);
        capture();
        e.preventDefault();
        return;
      }

      case 'line':
      case 'arrow': {
        const s = this.styles.line;
        const id = newId('ln');
        doc.addAnnot(pageId, { id, type: tool, x1: ux, y1: uy, x2: ux, y2: uy, color: s.color, width: s.width });
        this.drag = { kind: 'line', view, id, start: [ux, uy] };
        this.viewer.beginLive(pageId, id);
        capture();
        return;
      }

      case 'callout': {
        // press on an existing callout to type in it again
        const existing = this.topmostAt(view, ux, uy, (a) => a.type === 'callout');
        if (existing) {
          this.pressText(view, existing, ux, uy, capture);
          return;
        }
        if (wasEditing) return; // that click just closed the editor
        this.newCalloutAt(view, e.clientX, e.clientY);
        e.preventDefault();
        return;
      }

      case 'text': {
        // the selected box's ends make it wider or narrower
        const handle = this.handleAt(view, e.clientX, e.clientY);
        if (handle >= 0) {
          this.drag = { kind: 'handle', view, original: this.selectedAnnot()!, index: handle };
          this.viewer.beginLive(pageId, this.selection!.id);
          capture();
          return;
        }
        // press on a text box: drag moves it, a plain click types in it
        const existing = this.topmostAt(view, ux, uy, (a) => a.type === 'text' || a.type === 'replace' || a.type === 'callout');
        if (existing) {
          this.pressText(view, existing, ux, uy, capture);
          return;
        }
        if (wasEditing) return; // that click just closed the editor
        if (this.selection) {
          this.select(null);
          return; // first click away from a selected box just lets go of it
        }
        this.newTextAt(view, e.clientX, e.clientY);
        e.preventDefault();
        return;
      }

      case 'edit-text': {
        if (wasEditing) return;
        e.preventDefault();
        const existing = this.topmostAt(view, ux, uy, (a) => a.type === 'text' || a.type === 'replace' || a.type === 'callout');
        if (existing) {
          this.pressText(view, existing, ux, uy, capture);
          return;
        }
        this.select(null);
        this.startEditTextAt(view, ux, uy);
        return;
      }

      case 'object': {
        e.preventDefault();
        this.select(null);
        this.pickObject(view, ux, uy);
        // a picture can be dragged straight away, as with Select
        if (this.objectFilter === 'all' || this.objectFilter === 'image') {
          this.pick = { pointerId: e.pointerId, ux, uy };
          this.pickPageImage(view, ux, uy, e.pointerId);
        }
        return;
      }

      case 'image':
      case 'sign':
        if (this.placement) this.placeAt(view, ux, uy);
        return;

      case 'note': {
        // a click on an existing note opens it rather than stacking another
        const existing = this.topmostAt(view, ux, uy, (a) => a.type === 'note');
        if (existing) {
          this.select({ pageId, id: existing.id });
          this.drag = { kind: 'move', view, original: existing, start: [ux, uy], moved: false };
          capture();
          return;
        }
        const s = this.styles.note;
        const note: NoteAnnot = {
          id: newId('note'), type: 'note', x: ux - 4, y: uy - 16, w: 20, h: 20,
          text: '', color: s.color, author: commentAuthor(), created: Date.now(),
        };
        doc.addAnnot(pageId, note);
        doc.commit();
        this.select({ pageId, id: note.id });
        this.dispatchEvent(new CustomEvent('note-created', { detail: note.id }));
        e.preventDefault();
        return;
      }

      case 'stamp': {
        const stamp = this.newStamp(view, ux, uy);
        doc.addAnnot(pageId, stamp);
        doc.commit();
        this.setTool('select');
        this.select({ pageId, id: stamp.id });
        return;
      }

      case 'link': {
        // a box, drawn the way a crop box is, and the dialog comes when it is
        // finished: nothing is added to the document until it says where to
        const el = document.createElement('div');
        el.className = 'link-rect';
        view.overlay.append(el);
        this.drag = { kind: 'linkbox', view, start: [ux, uy], el };
        capture();
        e.preventDefault();
        return;
      }

      case 'crop': {
        const el = document.createElement('div');
        el.className = 'crop-rect';
        view.overlay.append(el);
        this.drag = { kind: 'crop', view, start: [ux, uy], el };
        capture();
        e.preventDefault();
        return;
      }

      case 'polygon': {
        const poly = this.polygon;
        if (poly) {
          const [fx, fy] = poly.points[0];
          const backToStart = poly.points.length >= 3 && Math.hypot(ux - fx, uy - fy) <= this.tolerance() * 1.5;
          if (backToStart) {
            this.finishPolygon(true);
            return;
          }
          const points = [...poly.points, [ux, uy] as Point];
          this.polygon = { ...poly, points };
          const mark = doc.annots(poly.pageId).find((a) => a.id === poly.id);
          if (mark && mark.type === 'poly') doc.updateAnnot(poly.pageId, { ...mark, points });
          return;
        }
        const style = this.styles.line;
        const id = newId('poly');
        doc.addAnnot(pageId, { id, type: 'poly', points: [[ux, uy]] as Point[], closed: false, color: style.color, width: style.width });
        this.viewer.beginLive(pageId, id);
        this.polygon = { pageId, id, points: [[ux, uy]] };
        return;
      }

      default:
        // the Highlight tool pressed on the PDF's words follows them, line by
        // line, like selecting them; pressed anywhere else it draws a box
        if (this.tool === 'highlight' && e.pointerType !== 'touch' && startTextSelect(e)) {
          this.selectingText = true;
          return;
        }
        if (BOX_TOOLS.has(this.tool)) {
          const id = newId('box');
          doc.addAnnot(pageId, this.newBox(id, ux, uy));
          this.drag = { kind: 'box', view, id, start: [ux, uy] };
          this.viewer.beginLive(pageId, id);
          capture();
        }
    }
  }

  /**
   * Opens the line of the PDF's own text nearest a point, as a replacement, and
   * starts typing in it. Shared by the Edit text tool and the Edit object tool.
   */
  private startEditTextAt(view: PageView, ux: number, uy: number) {
    const doc = this.doc;
    if (!doc) return;
    const pageId = view.ref.id;
    textRuns(view).then(async (runs) => {
      const run = runAt(runs, ux, uy, this.tolerance());
      if (!run || (this.tool !== 'edit-text' && this.tool !== 'object')) return;
      this.clearHover();
      const annot = replacementFor(this.viewer, view, run);
      // Keep the line's own font when it's embedded and safe to reuse.
      // Usually it's already loaded from hovering; don't keep the click
      // waiting long if it isn't.
      const lookup = originalFamily(doc, view, run);
      const family = await within(lookup, 700, null);
      if ((this.tool !== 'edit-text' && this.tool !== 'object') || this.text.active) return;
      if (family) annot.family = family.key;
      doc.addAnnot(pageId, annot);
      this.text.start(view, annot, { isNew: true, selectAll: true });
      if (!family) {
        // arrived late: switch over if the user is still in that box
        lookup.then((late) => {
          if (late && this.text.isEditing(annot.id)) this.text.restyle({ family: late.key });
        });
      }
    });
  }

  /** Starts a press on a text box: dragging moves it, a click edits it. */
  private pressText(view: PageView, annot: Annot, ux: number, uy: number, capture: () => void) {
    this.select({ pageId: view.ref.id, id: annot.id });
    this.drag = { kind: 'move', view, original: annot, start: [ux, uy], moved: false, editOnClick: true };
    capture();
  }

  private newBox(id: string, x: number, y: number): Annot {
    const base = { id, x, y, w: 0, h: 0 };
    switch (this.tool) {
      case 'highlight':
        return { ...base, type: 'highlight', color: this.styles.highlight.color };
      case 'whiteout':
        return { ...base, type: 'whiteout', color: this.styles.whiteout.color };
      case 'shade':
        return { ...base, type: 'whiteout', color: this.styles.shade.color, opacity: this.styles.shade.opacity };
      case 'redact':
        return { ...base, type: 'redact', color: this.styles.redact.color };
      case 'ellipse':
        return { ...base, type: 'ellipse', ...this.styles.shape };
      case 'cloud':
        return { ...base, type: 'cloud', color: this.styles.shape.color, width: this.styles.shape.width };
      case 'field': {
        const kind = this.styles.field.kind;
        const field: FieldAnnot = { ...base, type: 'field', kind, name: this.fieldName(kind), options: kind === 'dropdown' ? ['Option 1', 'Option 2'] : [], required: false, angle: 0 };
        return field;
      }
      default:
        return { ...base, type: 'rect', ...this.styles.shape };
    }
  }

  /**
   * Ends the polygon being drawn: closed joins the last corner to the first.
   * Fewer than two corners is not a shape, so the mark is taken away again.
   */
  private finishPolygon(closed: boolean) {
    const poly = this.polygon;
    const doc = this.doc;
    this.polygon = null;
    if (!poly || !doc) return;
    const mark = doc.annots(poly.pageId).find((a) => a.id === poly.id);
    if (!mark || mark.type !== 'poly' || poly.points.length < 2) {
      if (mark) doc.removeAnnot(poly.pageId, poly.id);
      this.viewer.endLive();
      doc.commit();
      this.setTool('select');
      return;
    }
    doc.updateAnnot(poly.pageId, { ...mark, closed });
    this.viewer.endLive();
    doc.commit();
    this.setTool('select');
    this.select({ pageId: poly.pageId, id: poly.id });
  }

  /** A name no other field in the document has yet: "Text 1", "Text 2"... */
  private fieldName(kind: FieldKind): string {
    const doc = this.doc!;
    const used = new Set(doc.pages.flatMap((p) => doc.annots(p.id)).filter((a) => a.type === 'field').map((a) => (a as FieldAnnot).name));
    let n = 1;
    while (used.has(`${FIELD_NAMES[kind]} ${n}`)) n++;
    return `${FIELD_NAMES[kind]} ${n}`;
  }

  /** A stamp centred on (ux, uy), sized to fit its words and turned upright. */
  private newStamp(view: PageView, ux: number, uy: number): StampAnnot {
    const s = this.styles.stamp;
    const h = 40;
    const date = s.date ? new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : null;
    const labelSize = date ? h * 0.42 : h * 0.56;
    const words = lineWidth({ font: 'sans', bold: true, italic: false }, s.label, labelSize);
    const w = Math.max(h * 2.2, words / 0.86 + h * 0.5);
    const angle = this.doc!.displayRotation(view.ref);
    const sideways = angle % 180 !== 0;
    const bw = sideways ? h : w, bh = sideways ? w : h;
    return { id: newId('stamp'), type: 'stamp', x: ux - bw / 2, y: uy - bh / 2, w: bw, h: bh, label: s.label, color: s.color, date, angle };
  }

  private startPan(e: PointerEvent) {
    const c = this.viewer.container;
    this.drag = { kind: 'pan', x: e.clientX, y: e.clientY, left: c.scrollLeft, top: c.scrollTop };
    c.setPointerCapture(e.pointerId);
    c.classList.add('panning');
    e.preventDefault();
  }

  /**
   * The Eraser: takes away the stroke of handwriting it touches (not the
   * whole word it's part of), or any other mark it touches. Set to rub out
   * only part, it takes away just the bits of handwriting it passes over.
   */
  private eraseAt(view: PageView, ux: number, uy: number) {
    const doc = this.doc;
    if (!doc || this.drag?.kind !== 'erase') return;
    const pageId = view.ref.id;
    const { mode, size } = this.styles.eraser;
    if (mode === 'part') {
      for (const a of doc.annots(pageId)) {
        if (a.type !== 'ink') continue;
        const rest = rubOut(a, ux, uy, size / 2);
        if (rest === a) continue;
        if (rest) doc.updateAnnot(pageId, rest);
        else doc.removeAnnot(pageId, a.id);
        this.drag.erased++;
      }
      return;
    }
    const hit = this.topmostAt(view, ux, uy);
    if (!hit) return;
    if (hit.type === 'ink') {
      const k = strokeAt(hit, ux, uy, this.tolerance());
      const rest = withStrokes(hit, inkStrokes(hit).filter((_, i) => i !== k));
      if (rest) doc.updateAnnot(pageId, rest);
      else doc.removeAnnot(pageId, hit.id);
    } else {
      doc.removeAnnot(pageId, hit.id);
    }
    this.drag.erased++;
  }

  /** Puts the stroke being drawn into its mark, as it is so far; `quiet` while drawing, so only the page repaints. */
  private showStroke(drag: Extract<Drag, { kind: 'ink' }>, stroke: InkStroke, quiet: boolean) {
    const doc = this.doc;
    const pageId = drag.view.ref.id;
    const a = doc?.annots(pageId).find((x) => x.id === drag.id);
    if (!doc || a?.type !== 'ink') return;
    const next = withStrokes(a, drag.base ? [...inkStrokes(drag.base), stroke] : [stroke]);
    if (!next) return;
    doc.updateAnnot(pageId, next, { quiet });
    if (quiet) this.viewer.redraw([pageId]);
  }

  /** The pen is lifted: the stroke is tidied up and kept (one undo step each). */
  private finishInk(drag: Extract<Drag, { kind: 'ink' }>) {
    const doc = this.doc;
    if (!doc) return;
    this.showStroke(drag, tidyStroke({ points: drag.points, ...(drag.pressure ? { pressure: drag.pressure } : {}) }, 0.35), false);
    doc.commit();
    this.lastInk = { pageId: drag.view.ref.id, id: drag.id, at: performance.now() };
  }

  /**
   * The handwriting mark a new stroke here would join: the last one written,
   * if it was moments ago, near here, and in the same pen. So a word or a sum
   * is one mark, not one for every lift of the pen.
   */
  private joinableInk(view: PageView, ux: number, uy: number): InkAnnot | null {
    const last = this.lastInk;
    if (!last || last.pageId !== view.ref.id || performance.now() - last.at > JOIN_MS) return null;
    const a = this.doc?.annots(last.pageId).find((x) => x.id === last.id);
    const s = this.styles.pen;
    if (a?.type !== 'ink' || a.color !== s.color || a.width !== s.width || a.opacity !== s.opacity) return null;
    const b = annotBounds(a);
    const reach = Math.max(36, s.width * 15);
    return ux > b.x - reach && ux < b.x + b.w + reach && uy > b.y - reach && uy < b.y + b.h + reach ? a : null;
  }

  private onPointerMove(e: PointerEvent) {
    const doc = this.doc;
    if (!doc) return;
    const drag = this.drag;

    if (!drag) {
      this.hover(e);
      return;
    }
    if (drag.kind === 'pan') {
      const c = this.viewer.container;
      c.scrollLeft = drag.left - (e.clientX - drag.x);
      c.scrollTop = drag.top - (e.clientY - drag.y);
      return;
    }

    const view = drag.view;
    if (!view.viewport) return;
    const pageId = view.ref.id;
    const [ux, uy] = this.viewer.toUser(view, e.clientX, e.clientY);

    switch (drag.kind) {
      case 'move': {
        const dx = ux - drag.start[0], dy = uy - drag.start[1];
        if (!drag.moved && Math.hypot(dx, dy) * this.viewer.scale < 3) return;
        if (!drag.moved) {
          this.viewer.beginLive(pageId, drag.original.id);
          if (this.objectSelection) this.setObjectSelection(null);
          if (this.selection?.id !== drag.original.id) this.select({ pageId, id: drag.original.id });
        }
        if (!drag.moved && drag.hidden) {
          // the page still draws this picture: draw the page again without it,
          // so the copy under the pointer is the only one on screen. The page
          // is the one already open, so this costs a raster, not a parse.
          // The copy is cut out of the page before it is redrawn, and it stays
          // the picture until the page takes it back (settleHidden).
          this.holdPicture(view, drag.original);
          this.viewer.setHidden(pageId, drag.hidden);
        }
        drag.moved = true;
        doc.updateAnnot(pageId, moveAnnot(drag.original, dx, dy));
        break;
      }
      case 'turn': {
        // like turning a dial: the picture follows the pointer around its centre
        const [px, py] = this.viewer.local(view, e.clientX, e.clientY);
        const swept = (Math.atan2(py - drag.centre[1], px - drag.centre[0]) - drag.start) * (180 / Math.PI);
        let shown = clockwiseDegrees(drag.original.angle) + swept;
        let snapped = false;
        if (e.shiftKey) {
          shown = Math.round(shown / 15) * 15; // Shift: steps of 15°
          snapped = true;
        } else {
          // the guide lines catch it when it's close to straight or a diagonal
          const nearest = Math.round(shown / 45) * 45;
          if (Math.abs(shown - nearest) < 3) {
            shown = nearest;
            snapped = true;
          }
        }
        Object.assign(turnGuide, { pointer: [px, py], snapped });
        doc.updateAnnot(pageId, turnImage(drag.original, -shown));
        break;
      }
      case 'handle':
        // pictures and handwriting keep their shape unless Shift is held; boxes the other way round
        doc.updateAnnot(pageId, dragHandle(drag.original, drag.index, ux, uy, drag.original.type === 'image' || drag.original.type === 'ink' ? !e.shiftKey : e.shiftKey));
        break;
      case 'ink': {
        // every sample since the last event (fast writing has many), so letters stay joined and curves stay round
        const events = e.getCoalescedEvents?.() ?? [e];
        for (const ev of events.length ? events : [e]) {
          drag.points.push(this.viewer.toUser(view, ev.clientX, ev.clientY));
          drag.pressure?.push(ev.pressure || 0.5);
        }
        // and a little of where the pen is about to go, drawn now and
        // replaced by where it really goes, so the ink keeps up with the tip
        const ahead = (e.getPredictedEvents?.() ?? []).slice(0, 2).map((ev) => this.viewer.toUser(view, ev.clientX, ev.clientY));
        const lastPress = drag.pressure?.[drag.pressure.length - 1] ?? 0.5;
        this.showStroke(drag, {
          points: [...drag.points, ...ahead],
          ...(drag.pressure ? { pressure: [...drag.pressure, ...ahead.map(() => lastPress)] } : {}),
        }, true);
        break;
      }
      case 'box': {
        const a = doc.annots(pageId).find((x) => x.id === drag.id);
        if (!a || !('w' in a)) break;
        let [x1, y1] = [ux, uy];
        if (e.shiftKey && (a.type === 'rect' || a.type === 'ellipse')) {
          const side = Math.max(Math.abs(ux - drag.start[0]), Math.abs(uy - drag.start[1]));
          x1 = drag.start[0] + Math.sign(ux - drag.start[0] || 1) * side;
          y1 = drag.start[1] + Math.sign(uy - drag.start[1] || 1) * side;
        }
        doc.updateAnnot(pageId, { ...a, ...normBox(drag.start[0], drag.start[1], x1, y1) });
        break;
      }
      case 'line': {
        const a = doc.annots(pageId).find((x) => x.id === drag.id);
        if (!a || (a.type !== 'line' && a.type !== 'arrow')) break;
        let [x2, y2] = [ux, uy];
        if (e.shiftKey) {
          // snap to 45° steps
          const angle = Math.round(Math.atan2(uy - drag.start[1], ux - drag.start[0]) / (Math.PI / 4)) * (Math.PI / 4);
          const len = Math.hypot(ux - drag.start[0], uy - drag.start[1]);
          x2 = drag.start[0] + Math.cos(angle) * len;
          y2 = drag.start[1] + Math.sin(angle) * len;
        }
        doc.updateAnnot(pageId, { ...a, x2, y2 });
        break;
      }
      case 'erase':
        // every sample, so a quick rub doesn't skip over strokes
        for (const ev of e.getCoalescedEvents?.() ?? [e]) this.eraseAt(view, ...this.viewer.toUser(view, ev.clientX, ev.clientY));
        break;
      case 'linkbox':
      case 'crop': {
        const [ax, ay] = this.viewer.toLocal(view, drag.start[0], drag.start[1]);
        const [bx, by] = this.viewer.toLocal(view, ux, uy);
        Object.assign(drag.el.style, {
          left: `${Math.min(ax, bx)}px`, top: `${Math.min(ay, by)}px`,
          width: `${Math.abs(bx - ax)}px`, height: `${Math.abs(by - ay)}px`,
        });
        break;
      }
    }
  }

  private onPointerUp(e: PointerEvent) {
    const doc = this.doc;
    const drag = this.drag;
    this.pick = null;
    this.drag = null;
    this.viewer.endLive();
    this.viewer.container.classList.remove('panning');
    if (!doc || !drag || drag.kind === 'pan') return;
    const pageId = drag.view.ref.id;

    if (drag.kind === 'linkbox') {
      drag.el.remove();
      const [ux, uy] = this.viewer.toUser(drag.view, e.clientX, e.clientY);
      let box = normBox(drag.start[0], drag.start[1], ux, uy);
      if (box.w * this.viewer.scale < 4 || box.h * this.viewer.scale < 4) {
        // a click with no drag makes a box the size of a line of text, the way
        // a click with the form field tool does
        box = { x: drag.start[0], y: drag.start[1] - DEFAULT_LINK_HEIGHT, w: DEFAULT_LINK_WIDTH, h: DEFAULT_LINK_HEIGHT };
      }
      this.dispatchEvent(new CustomEvent<{ pageId: string; box: Box }>('link-created', { detail: { pageId, box } }));
      return;
    }

    if (drag.kind === 'crop') {
      const [ux, uy] = this.viewer.toUser(drag.view, e.clientX, e.clientY);
      const box = normBox(drag.start[0], drag.start[1], ux, uy);
      if (box.w * this.viewer.scale < 12 || box.h * this.viewer.scale < 12) {
        drag.el.remove();
        return;
      }
      // the app asks which pages to crop, then removes the outline
      this.dispatchEvent(new CustomEvent<{ pageId: string; box: Box; el: HTMLElement }>('crop', { detail: { pageId, box, el: drag.el } }));
      return;
    }

    switch (drag.kind) {
      case 'move':
        if (drag.moved) {
          doc.commit();
          this.settleHidden(drag);
        } else if (drag.editOnClick) {
          const a = doc.annots(pageId).find((x) => x.id === drag.original.id);
          if (a && (a.type === 'text' || a.type === 'replace')) {
            this.select(null);
            this.text.start(drag.view, a);
          }
        }
        break;
      case 'turn':
        turnGuide.active = false;
        doc.commit();
        this.viewer.redraw([pageId]);
        break;
      case 'handle':
      case 'erase':
        doc.commit();
        break;
      case 'ink':
        this.finishInk(drag);
        break;
      case 'box': {
        const a = doc.annots(pageId).find((x) => x.id === drag.id);
        const tooSmall = !a || !('w' in a) || a.w * this.viewer.scale < 4 || a.h * this.viewer.scale < 4;
        if (tooSmall && a && (a.type === 'rect' || a.type === 'ellipse')) {
          // a plain click drops a default-sized shape
          doc.updateAnnot(pageId, { ...a, x: a.x - 40, y: a.y - 30, w: 80, h: 60 });
        } else if (tooSmall && a?.type === 'field') {
          const [w, h] = FIELD_SIZES[a.kind];
          doc.updateAnnot(pageId, { ...a, y: a.y - h, w, h });
        } else if (tooSmall) {
          doc.removeAnnot(pageId, drag.id);
          doc.revert();
          return;
        }
        doc.commit();
        if (a && (a.type === 'rect' || a.type === 'ellipse' || a.type === 'field')) this.select({ pageId, id: a.id });
        break;
      }
      case 'line': {
        const a = doc.annots(pageId).find((x) => x.id === drag.id);
        if (a && (a.type === 'line' || a.type === 'arrow') && Math.hypot(a.x2 - a.x1, a.y2 - a.y1) * this.viewer.scale < 4) {
          doc.removeAnnot(pageId, drag.id);
          doc.revert();
          return;
        }
        doc.commit();
        if (a) this.select({ pageId, id: a.id });
        break;
      }
    }
  }

  cancelDrag() {
    this.pick = null;
    turnGuide.active = false;
    // the page drew itself without a picture for a drag that is now undone
    if (this.drag?.kind === 'move' && this.drag.hidden) this.viewer.setHidden(this.drag.view.ref.id, null);
    if (this.drag?.kind === 'crop' || this.drag?.kind === 'linkbox') this.drag.el.remove();
    // a stroke the system interrupted keeps what was written so far
    else if (this.drag?.kind === 'ink') this.finishInk(this.drag);
    else if (this.drag && this.drag.kind !== 'pan') this.doc?.revert();
    this.drag = null;
    this.viewer.endLive();
    this.viewer.container.classList.remove('panning');
  }

  /** Opens a new, empty text box with the caret where the pointer is, in the Text tool's style. */
  private newTextAt(view: PageView, clientX: number, clientY: number) {
    const doc = this.doc!;
    const s = this.styles.text;
    const angle = doc.displayRotation(view.ref);
    // put the caret where the click was, roughly centred on the line
    const [ox, oy] = this.viewer.toUser(view, clientX - 2, clientY - s.size * this.viewer.scale * 0.6);
    const annot: TextAnnot = { id: newId('txt'), type: 'text', x: ox, y: oy, angle, text: '', ...s };
    doc.addAnnot(view.ref.id, annot);
    this.text.start(view, annot, { isNew: true });
  }

  /**
   * A callout: the click is where the pointer touches, and the box floats up
   * and to the left of it so the pointer has room to be seen.
   */
  private newCalloutAt(view: PageView, clientX: number, clientY: number) {
    const doc = this.doc!;
    const s = this.styles.text;
    const angle = doc.displayRotation(view.ref);
    const [tx, ty] = this.viewer.toUser(view, clientX, clientY);
    const [ox, oy] = this.viewer.toUser(view, clientX - 150, clientY - s.size * this.viewer.scale * 3);
    const annot: CalloutAnnot = { id: newId('cal'), type: 'callout', x: ox, y: oy, angle, text: '', tip: [tx, ty] as [number, number], ...s };
    doc.addAnnot(view.ref.id, annot);
    this.text.start(view, annot, { isNew: true });
  }

  private onDoubleClick(e: MouseEvent) {
    if (this.tool !== 'select' || !this.doc || (e.target as HTMLElement).closest(TYPED_INTO)) return;
    const view = this.viewer.viewAt(e.target);
    if (!view?.viewport) return;
    const [ux, uy] = this.viewer.toUser(view, e.clientX, e.clientY);
    const hit = this.topmostAt(view, ux, uy, (a) => a.type === 'text' || a.type === 'replace' || a.type === 'callout');
    if (hit && (hit.type === 'text' || hit.type === 'replace' || hit.type === 'callout')) {
      this.select(null);
      this.text.start(view, hit);
      return;
    }
    if (this.topmostAt(view, ux, uy)) return;
    // a double-click on the page's own words picks the whole word; on an
    // empty part of the page it starts a text box there, and once you've
    // typed you're back to selecting (the tool never changed)
    if (selectWordAt(e) || this.onPageWords(e)) return;
    window.getSelection()?.removeAllRanges();
    this.newTextAt(view, e.clientX, e.clientY);
    e.preventDefault();
  }

  /** Whether a point is on the page's own words (between two of them counts). */
  private onPageWords(e: MouseEvent): boolean {
    const under = document.elementsFromPoint(e.clientX, e.clientY);
    return under.some((el) => el.matches('.page-text-layer span') && el.textContent?.trim());
  }

  // --- hover feedback -------------------------------------------------------------

  private clearHover() {
    this.hoverOutline?.remove();
    this.hoverOutline = null;
  }

  private hover(e: PointerEvent) {
    const view = this.viewer.viewAt(e.target);
    const container = this.viewer.container;
    if (!view?.viewport) {
      this.clearHover();
      return;
    }

    if (this.placement) {
      this.showGhost(view, e.clientX, e.clientY);
      return;
    }

    const [ux, uy] = this.viewer.toUser(view, e.clientX, e.clientY);

    if (this.tool === 'select') {
      // the picture a press is heading for is read on the way, not on the press
      this.warmImageScan(view);
      const onTurn = !!this.turnHandleAt(view, e.clientX, e.clientY);
      const onHandle = !onTurn && this.handleAt(view, e.clientX, e.clientY) >= 0;
      const onAnnot = !onTurn && !onHandle && !!this.topmostAt(view, ux, uy);
      // a text box's handles only make it wider or narrower
      const sideways = onHandle && this.selectedAnnot()?.type === 'text';
      container.dataset.hover = onTurn ? 'turn' : sideways ? 'side' : onHandle ? 'handle' : onAnnot ? 'annot' : '';
      return;
    }

    if (this.tool === 'hand' || this.tool === 'link') {
      const onLink = !!this.topmostAt(view, ux, uy, (a) => a.type === 'link');
      container.dataset.hover = onLink ? 'link' : '';
      return;
    }

    if (this.tool === 'text' || this.tool === 'edit-text') {
      const onText = !this.text.active && !!this.topmostAt(view, ux, uy, (a) => a.type === 'text' || a.type === 'replace');
      const onEnd = this.tool === 'text' && !this.text.active && this.handleAt(view, e.clientX, e.clientY) >= 0;
      container.dataset.hover = onEnd ? 'side' : onText ? 'annot' : '';
      if (this.tool === 'text') return;
    }

    if (this.tool === 'edit-text' && !this.text.active) {
      if (this.topmostAt(view, ux, uy, (a) => a.type === 'text' || a.type === 'replace')) {
        this.clearHover();
        return;
      }
      textRuns(view).then((runs) => {
        const run = runAt(runs, ux, uy, this.tolerance());
        if (!run || this.tool !== 'edit-text') {
          this.clearHover();
          return;
        }
        if (this.doc) void originalFamily(this.doc, view, run); // warm up the font for the click
        const box = runBox(run);
        const [ax, ay] = this.viewer.toLocal(view, box.x, box.y);
        const [bx, by] = this.viewer.toLocal(view, box.x + box.w, box.y + box.h);
        if (!this.hoverOutline) {
          this.hoverOutline = document.createElement('div');
          this.hoverOutline.className = 'text-hover';
        }
        if (this.hoverOutline.parentElement !== view.overlay) view.overlay.append(this.hoverOutline);
        Object.assign(this.hoverOutline.style, {
          left: `${Math.min(ax, bx)}px`,
          top: `${Math.min(ay, by)}px`,
          width: `${Math.abs(bx - ax)}px`,
          height: `${Math.abs(by - ay)}px`,
        });
      });
    }
  }

  // --- keyboard --------------------------------------------------------------------

  private onKeyDown(e: KeyboardEvent) {
    if (isModalOpen()) return;
    const target = e.target as HTMLElement;
    const typing = target.closest('input, textarea, select, [contenteditable="true"]');
    if (typing) return;
    const mod = e.metaKey || e.ctrlKey;

    if (e.key === ' ' && !this.spaceDown) {
      this.spaceDown = true;
      if (this.tool !== 'hand') {
        this.toolBeforeSpace = this.tool;
        this.viewer.container.dataset.tool = 'hand';
      }
      e.preventDefault();
      return;
    }

    if (e.key === 'Enter' && this.polygon) {
      this.finishPolygon(true);
      e.preventDefault();
      return;
    }

    if (e.key === 'Escape') {
      if (this.polygon) this.finishPolygon(false);
      else if (this.placement) this.setTool('select');
      else if (this.objectSelection) this.setObjectSelection(null);
      else if (this.selection) this.select(null);
      else if (this.tool !== 'select') this.setTool('select');
      return;
    }

    if (e.key === 'Tab' && this.tool === 'object' && !mod) {
      const pageId = this.objectSelection?.pageId ?? this.viewer.currentPageId ?? this.doc?.pages[0]?.id;
      const view = pageId ? this.viewer.views.get(pageId) : null;
      if (!view) return;
      e.preventDefault();
      this.cycleObject(view, e.shiftKey ? -1 : 1);
      return;
    }

    if ((e.key === 'Delete' || e.key === 'Backspace') && (this.selection || this.objectSelection)) {
      e.preventDefault();
      if (this.objectSelection) this.deleteObject();
      else this.deleteSelected();
      return;
    }

    if (e.key.startsWith('Arrow') && this.selection && !mod) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      this.nudge(dx, dy);
      return;
    }

    // copy/cut/paste/undo arrive through the menu, and the tools' letters
    // through the shortcuts (see app.ts), so they can be changed
  }

  private onKeyUp(e: KeyboardEvent) {
    if (e.key === ' ' && this.spaceDown) {
      this.spaceDown = false;
      this.viewer.container.dataset.tool = this.toolBeforeSpace ?? this.tool;
      this.toolBeforeSpace = null;
    }
    if (e.key.startsWith('Arrow') && this.selection) this.doc?.commit();
  }

  /** Bounds of the selection in client pixels, for positioning popovers. */
  selectionRect(): DOMRect | null {
    const a = this.selectedAnnot();
    const view = this.selection && this.viewer.views.get(this.selection.pageId);
    if (!a || !view?.viewport) return null;
    const b = annotBounds(a);
    const [x0, y0] = this.viewer.toLocal(view, b.x, b.y);
    const [x1, y1] = this.viewer.toLocal(view, b.x + b.w, b.y + b.h);
    const r = view.el.getBoundingClientRect();
    return new DOMRect(r.left + Math.min(x0, x1), r.top + Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
  }
}

export function styleGroupFor(type: Annot['type']): keyof ToolStyles {
  switch (type) {
    case 'ink': return 'pen';
    case 'highlight':
    case 'markup': return 'highlight';
    case 'rect':
    case 'ellipse':
    case 'cloud': return 'shape';
    case 'line':
    case 'arrow':
    case 'poly': return 'line';
    case 'whiteout': return 'whiteout';
    case 'redact': return 'redact';
    case 'note': return 'note';
    case 'stamp': return 'stamp';
    case 'field': return 'field';
    case 'link': return 'link';
    default: return 'text';
  }
}
