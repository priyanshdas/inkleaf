// SPDX-License-Identifier: GPL-3.0-or-later
import { scriptsOf } from './xfa/scripting';
import { t } from '../shared/i18n';
import { downThePage, newId } from './geometry';
import { fileLinksIn, isLink, sameLink } from './link-targets';
import { loadPdf, PageInfo, PDFDocumentProxy, readPageInfo } from './pdf';
import { hideDeleted, otherMarksIn } from './other-marks';
import { readOwnMarks } from './own-marks';
import { core } from './core';
import { placementSignature } from './placement';
import type { Annot, Box, Decor, FormValue, LinkAnnot, LinkTarget, NoteAnnot, OtherAnnot, OutlineItem, PageRef, Snapshot } from './types';

export interface Source {
  id: string;
  name: string;
  /** Unencrypted bytes. Everything we save is built from these. */
  bytes: Uint8Array;
  pdf: PDFDocumentProxy;
  pages: PageInfo[];
}

export interface Asset {
  id: string;
  dataUrl: string;
  image: HTMLImageElement;
  width: number;
  height: number;
}

export type ChangeKind = 'pages' | 'annots' | 'forms' | 'decor' | 'outline' | 'all';

export interface ChangeDetail {
  kind: ChangeKind;
  /** Pages whose annotations changed, when kind is 'annots'. */
  pageIds?: string[];
}

const MAX_HISTORY = 200;

/** Distances in points from each edge of a page, as the page is shown. */
export interface CropMargins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * Turning a page clockwise moves its edges round: on a page turned 90°, the
 * edge you see at the top is the page's own left edge, and so on.
 */
function userMargins(m: CropMargins, rotation: number): CropMargins {
  switch (rotation) {
    case 90: return { left: m.top, top: m.right, right: m.bottom, bottom: m.left };
    case 180: return { bottom: m.top, left: m.right, top: m.bottom, right: m.left };
    case 270: return { right: m.top, bottom: m.right, left: m.bottom, top: m.left };
    default: return m;
  }
}

function displayMargins(u: CropMargins, rotation: number): CropMargins {
  switch (rotation) {
    case 90: return { top: u.left, right: u.top, bottom: u.right, left: u.bottom };
    case 180: return { top: u.bottom, right: u.left, bottom: u.top, left: u.right };
    case 270: return { top: u.right, right: u.bottom, bottom: u.left, left: u.top };
    default: return u;
  }
}

export const NO_DECOR: Decor = { watermark: null, numbers: null, header: null, footer: null };

function shallowEqual(a: object, b: object): boolean {
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k]);
}

/**
 * One open document. The PDF files themselves never change while you edit;
 * everything you do is recorded here and only baked into a new PDF on save.
 */
export class EditorDoc extends EventTarget {
  readonly sources = new Map<string, Source>();
  readonly assets = new Map<string, Asset>();
  readonly images = new Map<string, CanvasImageSource>();

  name = 'Untitled.pdf';
  path: string | null = null;
  mainSource = '';
  /**
   * An XFA form laid out again for its scripts (rows added, parts shown) is
   * opened from a copy made for showing it; saving starts from the file as it
   * was, so the form's own template goes back unchanged (xfa.ts saveXfa).
   */
  xfaSaveBase: Uint8Array | null = null;
  /** Set when the original file was password-protected or locked. */
  wasProtected = false;

  private state: Snapshot = { pages: [], annots: {}, forms: {}, decor: NO_DECOR, outline: null };
  /** Changes outside the undo history (OCR adds a text layer to a source). */
  private sourceEdits = 0;
  private sourceEditsSaved = 0;
  private history: Snapshot[] = [];
  private cursor = -1;
  /**
   * Pages whose original comments now live in the editor as notes. Only on
   * these may the exporter drop the file's own comments; anywhere else they
   * are the only copy and have to be left alone.
   */
  private adoptedNotes = new Set<string>();
  /** Pages whose InkLeaf marks were read back from the file (own-marks.ts): the exporter redraws them. */
  private adoptedMarks = new Set<string>();
  /** Other apps' marks as they were in the file, by page id (other-marks.ts). */
  private othersFound = new Map<string, OtherAnnot[]>();
  /** Pages whose links were read back from the file (link-targets.ts): the exporter replaces them. */
  private adoptedLinks = new Set<string>();
  /** The file's own links as they were, by page id, so a deleted one can go on save. */
  private linksFound = new Map<string, LinkAnnot[]>();
  /**
   * Display-only copies of sources, with the pictures the marks moved drawn
   * where they were dropped (projections.ts). The file is never changed: the
   * save re-applies the same placements to the source's own bytes.
   */
  private projections = new Map<string, { key: string; pdf: PDFDocumentProxy }>();
  private savedAt!: Snapshot;
  private openedAt!: Snapshot;

  static async open(bytes: Uint8Array, name: string, path: string | null): Promise<EditorDoc> {
    const doc = new EditorDoc();
    doc.name = name;
    doc.path = path;
    const source = await doc.addSource(bytes, name);
    doc.mainSource = source.id;
    doc.state.pages = source.pages.map((_, index) => ({ id: newId('p'), src: source.id, index, rotation: 0 }));
    doc.resetHistory();
    return doc;
  }

  /**
   * Picks up the sticky notes already in the file, so they can be read,
   * edited and deleted like any made here. Called once after opening; it
   * isn't an edit, so it doesn't make the document unsaved or undoable.
   */
  async adoptExistingNotes() {
    const notes = await this.notesIn(this.mainSource);
    if (!notes.size || this.history.length !== 1) return;
    const annots = { ...this.state.annots };
    const adopted = new Set(this.adoptedNotes);
    for (const page of this.state.pages) {
      const found = page.src === this.mainSource ? notes.get(page.index) : undefined;
      if (!found?.length) continue;
      annots[page.id] = [...(annots[page.id] ?? []), ...found];
      adopted.add(page.id);
    }
    this.adoptedNotes = adopted;
    this.state = { ...this.state, annots };
    this.resetHistory();
    this.emit({ kind: 'annots', pageIds: this.state.pages.map((p) => p.id) });
  }

  /**
   * Picks up the marks already in the file: InkLeaf's own from an earlier
   * save, and other apps' drawings, shapes and stamps, so they can be
   * edited or deleted. Called once after opening, like adoptExistingNotes;
   * if anything's been edited by the time they're read, they're left as
   * they are in the file.
   */
  async adoptExistingMarks() {
    const source = this.sources.get(this.mainSource);
    if (!source) return;
    const meta = await source.pdf.getMetadata().catch(() => null);
    // pdf.js hands the Info's own keys over as a Map
    const custom = (meta?.info as { Custom?: Map<string, unknown> | Record<string, unknown> } | undefined)?.Custom;
    const flagged = !!(custom instanceof Map ? custom.get('InkLeafMarks') : custom?.InkLeafMarks);
    const [own, others] = await Promise.all([
      flagged ? readOwnMarks(source.bytes) : Promise.resolve(null),
      otherMarksIn(source.pdf),
    ]);
    if (this.history.length !== 1 || (!own && !others.size)) return;

    // pictures first: each becomes an asset of this document
    const assetFor = new Map<string, string>();
    for (const [old, url] of own?.pictures ?? []) {
      try {
        assetFor.set(old, (await this.addAsset(url)).id);
      } catch {
        return; // a picture that won't load: leave every mark as drawn
      }
    }
    if (this.history.length !== 1) return;
    // a copy of the file to show that leaves its drawing of these marks out,
    // made first so the marks are never on screen twice (projections.ts)
    const bare = own && !this.xfaSaveBase ? await this.withoutOwnMarks(source.bytes) : null;
    if (this.history.length !== 1 || this.sources.get(this.mainSource) !== source) {
      void bare?.loadingTask.destroy();
      return;
    }

    const annots = { ...this.state.annots };
    for (const page of this.state.pages) {
      if (page.src !== this.mainSource) continue;
      const mine = (own?.pages.get(page.index) ?? []).map((a): Annot => (
        a.type === 'image' ? { ...a, id: newId('img'), asset: assetFor.get(a.asset) ?? a.asset } : { ...a, id: newId('mk') }
      ));
      const theirs = others.get(page.index) ?? [];
      if (own) this.adoptedMarks.add(page.id);
      if (theirs.length) this.othersFound.set(page.id, theirs);
      if (!mine.length && !theirs.length) continue;
      // their marks sit under ours, as they do in the file
      annots[page.id] = [...theirs, ...mine, ...(annots[page.id] ?? [])];
    }
    this.state = { ...this.state, annots, ...(own?.decor ? { decor: own.decor } : {}) };
    if (others.size) hideDeleted(source.pdf, () => this.deletedOthers());
    if (bare) this.setProjection(this.mainSource, placementSignature(this, this.mainSource), bare);
    this.resetHistory();
    this.emit({ kind: 'all' });
  }

  /** The main file without its drawing of InkLeaf's marks, for showing only; null if that can't be made. */
  private async withoutOwnMarks(bytes: Uint8Array): Promise<PDFDocumentProxy | null> {
    const jobs = this.state.pages
      .filter((p) => p.src === this.mainSource)
      .map((p) => ({ page: p.index, rects: [], dropOwnMarks: true }));
    try {
      return await loadPdf((await core.redact(bytes, jobs)).pdf);
    } catch {
      return null;
    }
  }

  /**
   * Picks up the links already in the file, so they can be followed, edited
   * and deleted like any made here. Called once after opening, like
   * adoptExistingNotes: if anything's been edited by the time they're read,
   * they're left exactly as they are in the file.
   *
   * A link the app cannot follow (a JavaScript action, a file to open, a
   * destination that no longer resolves) is not picked up at all, and so is
   * never rewritten.
   */
  async adoptExistingLinks() {
    const source = this.sources.get(this.mainSource);
    if (!source || this.history.length !== 1) return;
    const found = await fileLinksIn(source.pdf, {
      srcId: this.mainSource,
      pages: this.state.pages,
      place: (index, left, top) => {
        const page = this.state.pages.find((p) => p.src === this.mainSource && p.index === index);
        if (!page) return null;
        const down = downThePage(this.viewBox(page), this.displayRotation(page), left, top);
        return down === undefined ? { pageId: page.id } : { pageId: page.id, down };
      },
    });
    if (this.history.length !== 1 || !found.size) return;

    const annots = { ...this.state.annots };
    const adopted = new Set(this.adoptedLinks);
    for (const page of this.state.pages) {
      const here = found.get(page.id);
      if (!here?.length) continue;
      const links = here.map((l): LinkAnnot => ({
        id: newId('link'), type: 'link', ...l.box, target: l.target, border: l.border, fileRef: l.fileRef,
      }));
      annots[page.id] = [...(annots[page.id] ?? []), ...links];
      this.linksFound.set(page.id, links);
      adopted.add(page.id);
    }
    this.adoptedLinks = adopted;
    this.state = { ...this.state, annots };
    this.resetHistory();
    this.emit({ kind: 'annots', pageIds: [...found.keys()] });
  }

  /** True when this page's links were read back in, so the saved file may replace them. */
  hasAdoptedLinks(pageId: string): boolean {
    return this.adoptedLinks.has(pageId);
  }

  /**
   * Changes where a link goes. The link keeps its id, and if the file came
   * with a different destination its own annotation is replaced on save.
   */
  setLinkTarget(pageId: string, id: string, target: LinkTarget) {
    const link = this.annots(pageId).find((a) => a.id === id);
    if (!link || link.type !== 'link') return;
    this.updateAnnot(pageId, { ...link, target });
    this.commit();
  }

  /**
   * The file's own links on one page that are no longer there, or that have
   * been changed: deleted, or edited into a link of ours. They are taken out
   * of the page on save, and a changed one is written again in its place.
   */
  deletedLinksOn(pageId: string): LinkAnnot[] {
    const found = this.linksFound.get(pageId);
    if (!found?.length) return [];
    const present = new Map<string, LinkAnnot>();
    for (const a of this.annots(pageId)) {
      if (isLink(a) && a.fileRef) present.set(a.fileRef, a);
    }
    return found.filter((original) => {
      const now = original.fileRef ? present.get(original.fileRef) : undefined;
      return !now || !sameLink(now, original);
    });
  }

  /**
   * True when a link on the page is ours to write: made here, or changed from
   * the one the file came with. A link still exactly as the file had it is
   * left alone, so another app's annotation is never rewritten for nothing.
   */
  linkNeedsWriting(pageId: string, link: LinkAnnot): boolean {
    if (!link.fileRef) return true;
    const original = this.linksFound.get(pageId)?.find((a) => a.fileRef === link.fileRef);
    return !original || !sameLink(link, original);
  }

  /** True when this page's InkLeaf marks were read back in, so the saved file redraws them. */
  hasAdoptedMarks(pageId: string): boolean {
    return this.adoptedMarks.has(pageId);
  }

  /** Other apps' marks deleted from the main file, by their object there. */
  deletedOthers(): Set<string> {
    const present = new Set<string>();
    for (const list of Object.values(this.state.annots)) for (const a of list) if (a.type === 'other') present.add(a.fileRef);
    const gone = new Set<string>();
    for (const list of this.othersFound.values()) for (const a of list) if (!present.has(a.fileRef)) gone.add(a.fileRef);
    return gone;
  }

  /** Other apps' marks deleted from one page, to take out of it on save. */
  deletedOthersOn(pageId: string): OtherAnnot[] {
    const found = this.othersFound.get(pageId);
    if (!found) return [];
    const gone = this.deletedOthers();
    return found.filter((a) => gone.has(a.fileRef));
  }

  /** True when the editor holds this page's original comments, so the saved file may replace them. */
  hasAdoptedNotes(pageId: string): boolean {
    return this.adoptedNotes.has(pageId);
  }

  /** Sticky-note comments in one source file, by zero-based page index. */
  async notesIn(srcId: string): Promise<Map<number, NoteAnnot[]>> {
    const source = this.sources.get(srcId);
    const found = new Map<number, NoteAnnot[]>();
    if (!source) return found;
    await Promise.all(source.pages.map(async (_, index) => {
      try {
        const page = await source.pdf.getPage(index + 1);
        const annots = (await page.getAnnotations({ intent: 'display' })) as {
          subtype?: string; rect?: number[]; contentsObj?: { str?: string }; titleObj?: { str?: string };
          id?: string; inReplyTo?: string | null;
          color?: Uint8ClampedArray | null; modificationDate?: string | null; creationDate?: string | null;
        }[];
        const notes = annots.filter((a) => a.subtype === 'Text' && a.rect).map((a): NoteAnnot => {
          const [x0, y0, x1, y1] = a.rect!;
          const c = a.color && a.color.length >= 3 ? a.color : [255, 209, 102];
          return {
            id: newId('note'),
            type: 'note',
            // our icon is a fixed 20 pt square, anchored at the note's top-left
            x: Math.min(x0, x1), y: Math.max(y0, y1) - 20, w: 20, h: 20,
            text: a.contentsObj?.str ?? '',
            author: a.titleObj?.str ?? '',
            color: `#${[c[0], c[1], c[2]].map((v) => v.toString(16).padStart(2, '0')).join('')}`,
            created: parsePdfDate(a.creationDate ?? a.modificationDate) ?? Date.now(),
            ...(a.id ? { fileRef: a.id } : {}),
            ...(a.inReplyTo ? { replyTo: a.inReplyTo } : {}),
          };
        });
        if (notes.length) found.set(index, notes);
      } catch {
        // a page whose annotations can't be read just has no notes for us
      }
    }));
    return found;
  }

  /**
   * Swaps in new bytes for a source (OCR adds an invisible text layer). Page
   * ids stay the same, so marks and history are untouched.
   */
  async replaceSource(srcId: string, bytes: Uint8Array) {
    const old = this.sources.get(srcId);
    if (!old) return;
    const pdf = await loadPdf(bytes);
    const pages = await readPageInfo(pdf);
    this.sources.set(srcId, { ...old, bytes, pdf, pages });
    old.pdf.loadingTask.destroy();
    this.clearProjection(srcId);
    await this.repointPictures(srcId);
    this.sourceEdits++;
    this.emit({ kind: 'all', pageIds: this.state.pages.map((p) => p.id) });
    this.dispatchEvent(new CustomEvent('history'));
  }

  /**
   * A moved picture's mark points at the place its picture sits in the source.
   * New bytes can move that picture or take it away, and the save refuses the
   * whole file when a picture isn't where it was said to be, so a mark whose
   * picture has gone goes too, out of the document and out of every undo step.
   */
  private async repointPictures(srcId: string) {
    const source = this.sources.get(srcId);
    if (!source) return;
    const pages = this.state.pages.filter((p) => p.src === srcId && this.annots(p.id).some((a) => a.type === 'image' && a.native));
    if (!pages.length) return;
    const { scanPageObjects } = await import('./object-scan');
    const gone = new Map<string, string[]>();
    for (const page of pages) {
      const proxy = await source.pdf.getPage(page.index + 1);
      const pictures = (await scanPageObjects(proxy)).filter((o) => o.kind === 'image' && !o.unavailable);
      const lost: string[] = [];
      for (const a of this.annots(page.id)) {
        if (a.type !== 'image' || !a.native) continue;
        const at = a.native;
        if (!pictures.some((o) => samePlace(o.box, at))) lost.push(a.id);
      }
      if (lost.length) gone.set(page.id, lost);
    }
    if (!gone.size) return;
    const drop = new Set([...gone.values()].flat());
    // the same input array always gives back the same output array, so a page
    // nobody touched keeps sharing its marks with every snapshot
    const trimmed = new Map<readonly Annot[], Annot[]>();
    const keep = (list: readonly Annot[]): Annot[] => {
      let out = trimmed.get(list);
      if (!out) {
        out = list.filter((a) => !drop.has(a.id));
        trimmed.set(list, out);
      }
      return out;
    };
    const strip = (snapshot: Snapshot): Snapshot => ({
      ...snapshot,
      annots: Object.fromEntries(Object.entries(snapshot.annots).map(([pageId, list]) => [pageId, keep(list)])),
    });
    this.state = strip(this.state);
    this.history = this.history.map(strip);
    this.savedAt = strip(this.savedAt);
    this.openedAt = strip(this.openedAt);
    this.emit({ kind: 'annots', pageIds: [...gone.keys()] });
  }

  async addSource(bytes: Uint8Array, name: string): Promise<Source> {
    const pdf = await loadPdf(bytes);
    const source: Source = { id: newId('s'), name, bytes, pdf, pages: await readPageInfo(pdf) };
    this.sources.set(source.id, source);
    return source;
  }

  destroy() {
    for (const s of this.sources.values()) {
      // an XFA form's scripts stop with it
      scriptsOf(s.pdf)?.destroy();
      s.pdf.loadingTask.destroy();
    }
    this.sources.clear();
    for (const p of this.projections.values()) p.pdf.loadingTask.destroy();
    this.projections.clear();
  }

  // --- display copies -------------------------------------------------------

  /** What the display copy of a source was made for, or '' if there is none. */
  projectionKey(srcId: string): string {
    return this.projections.get(srcId)?.key ?? '';
  }

  /** The file with its moved pictures drawn where the marks put them, for showing only. */
  projectionFor(srcId: string): PDFDocumentProxy | null {
    return this.projections.get(srcId)?.pdf ?? null;
  }

  /** The file as the screen shows it: its display copy if it has one. */
  shownPdf(srcId: string): PDFDocumentProxy {
    return this.projections.get(srcId)?.pdf ?? this.sources.get(srcId)!.pdf;
  }

  /** Installs a display copy; false when it is the one already showing. */
  setProjection(srcId: string, key: string, pdf: PDFDocumentProxy): boolean {
    const old = this.projections.get(srcId);
    if (old?.key === key) return false;
    old?.pdf.loadingTask.destroy();
    if (srcId === this.mainSource && this.othersFound.size) hideDeleted(pdf, () => this.deletedOthers());
    this.projections.set(srcId, { key, pdf });
    return true;
  }

  /** Drops a display copy, so the page is drawn from the source again; false when there was none. */
  clearProjection(srcId: string): boolean {
    const old = this.projections.get(srcId);
    if (!old) return false;
    this.projections.delete(srcId);
    old.pdf.loadingTask.destroy();
    return true;
  }

  // --- reading -------------------------------------------------------------

  get pages(): readonly PageRef[] {
    return this.state.pages;
  }

  get forms(): Readonly<Record<string, FormValue>> {
    return this.state.forms;
  }

  get decor(): Decor {
    return this.state.decor;
  }

  get outline(): readonly OutlineItem[] | null {
    return this.state.outline;
  }

  page(id: string): PageRef | undefined {
    return this.state.pages.find((p) => p.id === id);
  }

  pageIndex(id: string): number {
    return this.state.pages.findIndex((p) => p.id === id);
  }

  annots(pageId: string): readonly Annot[] {
    return this.state.annots[pageId] ?? [];
  }

  info(page: PageRef): PageInfo {
    return this.sources.get(page.src)!.pages[page.index];
  }

  /** Total clockwise rotation the page is displayed with. */
  displayRotation(page: PageRef): number {
    return (((this.info(page).rotate + page.rotation) % 360) + 360) % 360;
  }

  /** The visible part of the page in user space: its crop, or the whole page. */
  viewBox(page: PageRef): Box {
    if (page.crop) return page.crop;
    const [x0, y0, x1, y1] = this.info(page).view;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  /** Page size as displayed (after rotation and crop), in points. */
  displaySize(page: PageRef): { width: number; height: number } {
    const box = this.viewBox(page);
    const sideways = this.displayRotation(page) % 180 !== 0;
    return sideways ? { width: box.h, height: box.w } : { width: box.w, height: box.h };
  }

  findAnnot(id: string): { pageId: string; annot: Annot } | null {
    for (const [pageId, list] of Object.entries(this.state.annots)) {
      const annot = list.find((a) => a.id === id);
      if (annot) return { pageId, annot };
    }
    return null;
  }

  // --- annotation edits ------------------------------------------------------
  // These change the live state and redraw, but don't create an undo step on
  // their own. Call commit() when the gesture is finished.

  addAnnot(pageId: string, annot: Annot) {
    this.state.annots[pageId] = [...this.annots(pageId), annot];
    this.emit({ kind: 'annots', pageIds: [pageId] });
  }

  /** `quiet` skips the change event, for edits nothing on screen depends on. */
  updateAnnot(pageId: string, annot: Annot, options: { quiet?: boolean } = {}) {
    const list = this.annots(pageId);
    const current = list.find((a) => a.id === annot.id);
    // an update that changes nothing shouldn't count as an edit
    if (current && shallowEqual(current, annot)) return;
    this.state.annots[pageId] = list.map((a) => (a.id === annot.id ? annot : a));
    if (!options.quiet) this.emit({ kind: 'annots', pageIds: [pageId] });
  }

  removeAnnot(pageId: string, id: string) {
    this.state.annots[pageId] = this.annots(pageId).filter((a) => a.id !== id);
    this.emit({ kind: 'annots', pageIds: [pageId] });
  }

  /** Moves an annotation to the top of the stack on its page. */
  bringToFront(pageId: string, id: string) {
    const list = this.annots(pageId);
    const target = list.find((a) => a.id === id);
    if (!target) return;
    this.state.annots[pageId] = [...list.filter((a) => a.id !== id), target];
    this.emit({ kind: 'annots', pageIds: [pageId] });
  }

  /** Moves an annotation to the bottom of the stack on its page. */
  sendToBack(pageId: string, id: string) {
    const list = this.annots(pageId);
    const target = list.find((a) => a.id === id);
    if (!target) return;
    this.state.annots[pageId] = [target, ...list.filter((a) => a.id !== id)];
    this.emit({ kind: 'annots', pageIds: [pageId] });
  }

  setForm(name: string, value: FormValue) {
    this.state.forms = { ...this.state.forms, [name]: value };
    this.emit({ kind: 'forms' });
  }

  // --- whole-document settings (each is its own undo step) ----------------------

  setDecor(decor: Decor) {
    this.state.decor = decor;
    this.emit({ kind: 'decor' });
    this.commit();
  }

  setOutline(outline: OutlineItem[] | null) {
    this.state.outline = outline;
    this.emit({ kind: 'outline' });
    this.commit();
  }

  /** Crops pages to `box` (clipped to each page), or uncrops them with null. */
  setCrop(ids: string[], box: Box | null) {
    const targets = new Set(ids);
    const pages = this.state.pages.map((p) => {
      if (!targets.has(p.id)) return p;
      if (!box) {
        if (!p.crop) return p;
        const { crop: _, ...rest } = p;
        return rest;
      }
      const [x0, y0, x1, y1] = this.info(p).view;
      const cx0 = Math.max(x0, box.x), cy0 = Math.max(y0, box.y);
      const cx1 = Math.min(x1, box.x + box.w), cy1 = Math.min(y1, box.y + box.h);
      if (cx1 - cx0 < 10 || cy1 - cy0 < 10) return p; // the box misses this page
      return { ...p, crop: { x: cx0, y: cy0, w: cx1 - cx0, h: cy1 - cy0 } };
    });
    if (pages.every((p, i) => p === this.state.pages[i])) return; // nothing changed
    this.state.pages = pages;
    this.emit({ kind: 'pages' });
    this.commit();
  }

  /**
   * Crops each page in `ids` by the same margins, measured in points from the
   * edges of the whole page as it is shown (top is the top you see, whatever
   * the page's rotation). Pages of different sizes each keep their own size
   * less the margins. One undo step for all of them.
   */
  setCropMargins(ids: string[], m: CropMargins) {
    const targets = new Set(ids);
    const pages = this.state.pages.map((p) => {
      if (!targets.has(p.id)) return p;
      const [x0, y0, x1, y1] = this.info(p).view;
      const u = userMargins(m, this.displayRotation(p));
      const box = { x: x0 + u.left, y: y0 + u.bottom, w: x1 - x0 - u.left - u.right, h: y1 - y0 - u.bottom - u.top };
      if (box.w < 10 || box.h < 10) return p; // nothing would be left of this page
      const whole = u.left <= 0 && u.right <= 0 && u.top <= 0 && u.bottom <= 0;
      if (whole) {
        if (!p.crop) return p;
        const { crop: _, ...rest } = p;
        return rest;
      }
      return { ...p, crop: box };
    });
    if (pages.every((p, i) => p === this.state.pages[i])) return false;
    this.state.pages = pages;
    this.emit({ kind: 'pages' });
    this.commit();
    return true;
  }

  /** A page's crop as margins from the edges of the whole page, as shown. */
  cropMargins(page: PageRef, box: Box = this.viewBox(page)): CropMargins {
    const [x0, y0, x1, y1] = this.info(page).view;
    const u = { left: box.x - x0, bottom: box.y - y0, right: x1 - (box.x + box.w), top: y1 - (box.y + box.h) };
    return displayMargins(u, this.displayRotation(page));
  }

  // --- page edits (each is its own undo step) ---------------------------------

  /** Adds pages; `notes` are comments already in those pages, by source index. */
  insertPages(at: number, pages: Omit<PageRef, 'id'>[], notes?: Map<number, NoteAnnot[]>): PageRef[] {
    const created = pages.map((p) => ({ ...p, id: newId('p') }));
    const list = [...this.state.pages];
    list.splice(at, 0, ...created);
    this.state.pages = list;
    if (notes?.size) {
      const annots = { ...this.state.annots };
      const adopted = new Set(this.adoptedNotes);
      for (const page of created) {
        const found = notes.get(page.index);
        if (!found?.length) continue;
        annots[page.id] = found.map((n) => ({ ...n, id: newId('note') }));
        adopted.add(page.id);
      }
      this.state.annots = annots;
      this.adoptedNotes = adopted;
    }
    this.emit({ kind: 'pages' });
    this.emit({ kind: 'annots', pageIds: created.map((p) => p.id) });
    this.commit();
    return created;
  }

  deletePages(ids: string[]) {
    const remove = new Set(ids);
    if (remove.size >= this.state.pages.length) throw new Error(t('A PDF needs at least one page.'));
    this.state.pages = this.state.pages.filter((p) => !remove.has(p.id));
    // the links on those pages go with them, and so does every link that
    // pointed at one: a link to a page that is gone has nowhere to go
    const annots: Record<string, Annot[]> = { ...this.state.annots };
    for (const id of remove) delete annots[id];
    for (const [pageId, list] of Object.entries(annots)) {
      const kept = list.filter((a) => !(isLink(a) && a.target.kind === 'page' && remove.has(a.target.pageId)));
      if (kept.length !== list.length) annots[pageId] = kept;
    }
    this.state.annots = annots;
    this.emit({ kind: 'pages' });
    this.commit();
  }

  /** Moves pages (keeping their relative order) so they start at `to`. */
  movePages(ids: string[], to: number) {
    const moving = new Set(ids);
    const picked = this.state.pages.filter((p) => moving.has(p.id));
    const rest = this.state.pages.filter((p) => !moving.has(p.id));
    // `to` is an index into the list *with* the pages still in it
    const before = this.state.pages.slice(0, to).filter((p) => !moving.has(p.id)).length;
    rest.splice(before, 0, ...picked);
    if (rest.every((p, i) => p.id === this.state.pages[i].id)) return;
    this.state.pages = rest;
    this.emit({ kind: 'pages' });
    this.commit();
  }

  rotatePages(ids: string[], delta: number) {
    const targets = new Set(ids);
    const turn = (p: PageRef) => (((p.rotation + delta) % 360) + 360) % 360;
    const pages = this.state.pages.map((p) =>
      targets.has(p.id) && turn(p) !== p.rotation ? { ...p, rotation: turn(p) } : p,
    );
    if (pages.every((p, i) => p === this.state.pages[i])) return; // nothing changed
    this.state.pages = pages;
    this.emit({ kind: 'pages' });
    this.commit();
  }

  // --- assets -----------------------------------------------------------------

  async addAsset(dataUrl: string): Promise<Asset> {
    const existing = [...this.assets.values()].find((a) => a.dataUrl === dataUrl);
    if (existing) return existing;
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    const asset: Asset = { id: newId('img'), dataUrl, image, width: image.naturalWidth, height: image.naturalHeight };
    this.assets.set(asset.id, asset);
    this.images.set(asset.id, image);
    return asset;
  }

  // --- history ------------------------------------------------------------------
  // Edits never change objects in place: every change makes a new page list,
  // a new annotation array for the page touched, a new form record. So a
  // snapshot only needs to remember *which* objects were current, and
  // unchanged pages share their data with every other snapshot. That keeps
  // undo instant and cheap however big the document gets.

  private snapshot(): Snapshot {
    return { ...this.state, annots: { ...this.state.annots } };
  }

  private static same(a: Snapshot, b: Snapshot): boolean {
    if (a.pages !== b.pages || a.forms !== b.forms || a.decor !== b.decor || a.outline !== b.outline) return false;
    const ka = Object.keys(a.annots), kb = Object.keys(b.annots);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => a.annots[k] === b.annots[k]);
  }

  private resetHistory() {
    const now = this.snapshot();
    this.history = [now];
    this.cursor = 0;
    this.savedAt = now;
    this.openedAt = now;
  }

  /**
   * Nothing has been changed since the file was opened, saved or not: its
   * bytes are still the file's own. A signed file has to be kept like that,
   * as rewriting it would break its signatures.
   */
  get untouched(): boolean {
    return EditorDoc.same(this.history[this.cursor], this.openedAt) && this.sourceEdits === 0;
  }

  /** Records the current state as an undo step if anything changed. */
  commit(): boolean {
    if (EditorDoc.same(this.state, this.history[this.cursor])) return false;
    this.history = this.history.slice(0, this.cursor + 1);
    this.history.push(this.snapshot());
    if (this.history.length > MAX_HISTORY) this.history.shift();
    this.cursor = this.history.length - 1;
    this.dispatchEvent(new CustomEvent('history'));
    return true;
  }

  /** Throws away uncommitted changes (e.g. a cancelled drag). */
  revert() {
    this.restore(this.history[this.cursor]);
  }

  get canUndo() {
    return this.cursor > 0;
  }

  get canRedo() {
    return this.cursor < this.history.length - 1;
  }

  undo() {
    if (!this.canUndo) return;
    this.cursor--;
    this.restore(this.history[this.cursor]);
  }

  redo() {
    if (!this.canRedo) return;
    this.cursor++;
    this.restore(this.history[this.cursor]);
  }

  private restore(snap: Snapshot) {
    const before = this.state;
    this.state = { ...snap, annots: { ...snap.annots } };
    if (before.pages !== this.state.pages) {
      this.emit({ kind: 'all', pageIds: this.state.pages.map((p) => p.id) });
    } else {
      // only repaint the pages whose marks actually differ
      const pageIds = this.state.pages.map((p) => p.id).filter((id) => before.annots[id] !== this.state.annots[id]);
      if (pageIds.length) this.emit({ kind: 'annots', pageIds });
    }
    if (before.forms !== this.state.forms) this.emit({ kind: 'forms' });
    if (before.decor !== this.state.decor) this.emit({ kind: 'decor' });
    if (before.outline !== this.state.outline) this.emit({ kind: 'outline' });
    this.dispatchEvent(new CustomEvent('history'));
  }

  get dirty(): boolean {
    return !EditorDoc.same(this.history[this.cursor], this.savedAt) || this.sourceEdits !== this.sourceEditsSaved;
  }

  /** A document made in Inkleaf (converted, say) that exists nowhere on disk yet. */
  markUnsaved() {
    this.sourceEdits++;
    this.dispatchEvent(new CustomEvent('history'));
  }

  /**
   * Identifies the state a save is being made from. Saving takes a moment,
   * and edits made meanwhile mustn't be marked as saved.
   */
  version(): { snapshot: Snapshot; sourceEdits: number } {
    return { snapshot: this.history[this.cursor], sourceEdits: this.sourceEdits };
  }

  markSaved(name: string, path: string | null, at = this.version()) {
    this.name = name;
    this.path = path;
    this.sourceEditsSaved = at.sourceEdits;
    this.savedAt = at.snapshot;
    this.dispatchEvent(new CustomEvent('history'));
  }

  private emit(detail: ChangeDetail) {
    this.dispatchEvent(new CustomEvent<ChangeDetail>('change', { detail }));
  }
}

/** "D:20240131120000+05'30'" → milliseconds, or null. */
export function parsePdfDate(text: string | null | undefined): number | null {
  const m = text?.match(/^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?([Zz+-])?(\d{2})?'?(\d{2})?/);
  if (!m) return null;
  const [, y, mo = '01', d = '01', hh = '00', mi = '00', ss = '00', sign, oh = '00', om = '00'] = m;
  let ms = Date.UTC(+y, +mo - 1, +d, +hh, +mi, +ss);
  if (sign === '+' || sign === '-') ms -= (sign === '+' ? 1 : -1) * (+oh * 60 + +om) * 60000;
  return Number.isFinite(ms) ? ms : null;
}

/** Where a scan has to find a picture for a moved-picture mark to still mean anything. */
function samePlace(box: Box, at: { x: number; y: number; w: number; h: number }): boolean {
  const slack = 2;
  return Math.abs(box.x - at.x) <= slack && Math.abs(box.y - at.y) <= slack && Math.abs(box.w - at.w) <= slack && Math.abs(box.h - at.h) <= slack;
}
