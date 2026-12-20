// SPDX-License-Identifier: GPL-3.0-or-later
// Find in document (Ctrl+F). Searches every page's text, highlights all the
// matches on the pages you can see and steps through them one at a time.

import { t } from '../shared/i18n';
import type { EditorDoc } from './document';
import { matchQuads, pageText, PageText, placeQuad, Quad, replacementFor, TextRun } from './text-finder';
import { h, icon, toast } from './ui';
import type { PageView, Viewer } from './viewer';
import { xfaCount, xfaHitBoxes, xfaOf } from './xfa';

interface Match {
  pageId: string;
  quads: Quad[];
  /** On an XFA form: which hit on its page this is (xfa.ts). */
  nth?: number;
  /**
   * The line of the PDF's own text the match sits in, and where it sits in
   * that line, when the whole match is inside one run: that is what makes it
   * replaceable (the same run the Edit text tool would retype).
   */
  run?: TextRun;
  from?: number;
  to?: number;
}

/** One line of a page's own text, as a key: enough to know a line again. */
const runKey = (pageId: string, run: TextRun) => `${pageId}|${run.x}|${run.y}|${run.str}`;

/** The index of the run a character offset of PageText.text sits in, or null. */
function lineAt(pt: PageText, at: number): number | null {
  for (let i = 0; i < pt.runs.length; i++) {
    const start = pt.starts[i];
    if (at >= start && at < start + pt.runs[i].str.length) return i;
  }
  return null;
}

export class FindBar {
  private el: HTMLDivElement;
  private input: HTMLInputElement;
  private count: HTMLSpanElement;
  private caseButton: HTMLButtonElement;
  private matches: Match[] = [];
  private current = -1;
  private matchCase = false;
  private searchId = 0;
  private timer = 0;
  /** What the last search looked for, as compared (lower case unless matching case). */
  private needle = '';
  private needleCase = false;
  private replaceRow: HTMLDivElement;
  private replaceInput: HTMLInputElement;
  private replaceToggle: HTMLButtonElement;
  private replaceButton: HTMLButtonElement;
  private replaceAllButton: HTMLButtonElement;
  private note: HTMLSpanElement;
  /** Lines already replaced in this session, so the same line is not written twice. */
  private replaced = new Set<string>();
  /** Page text, per source document and page index. */
  private texts = new WeakMap<object, Map<number, Promise<PageText>>>();

  constructor(private viewer: Viewer, private getDoc: () => EditorDoc | null) {
    this.input = h('input', { class: 'find-input', type: 'search', placeholder: t('Find in document'), 'aria-label': t('Find in document'), spellcheck: 'false' });
    this.count = h('span', { class: 'find-count', 'aria-live': 'polite' });
    this.caseButton = h('button', { class: 'find-btn', title: t('Match case'), 'aria-pressed': 'false' }, icon('case-sensitive'));
    const prev = h('button', { class: 'find-btn', title: t('Previous (Shift+Enter)') }, icon('arrow-up'));
    const next = h('button', { class: 'find-btn', title: t('Next (Enter)') }, icon('arrow-down'));
    const close = h('button', { class: 'find-btn', title: t('Close (Esc)') }, icon('x'));
    // replace: a second row, folded away until it is asked for
    this.replaceToggle = h('button', { class: 'find-btn', title: t('Replace'), 'aria-pressed': 'false', 'aria-expanded': 'false' }, icon('chevron-down'));
    this.replaceInput = h('input', { class: 'find-replace-input', type: 'text', placeholder: t('Replace with'), 'aria-label': t('Replace with'), spellcheck: 'false' });
    this.replaceButton = h('button', { class: 'find-action', type: 'button' }, t('Replace'));
    this.replaceAllButton = h('button', { class: 'find-action', type: 'button' }, t('Replace all'));
    this.note = h('span', { class: 'find-note', 'aria-live': 'polite' });
    this.replaceRow = h('div', { class: 'find-replace', hidden: true },
      this.replaceInput, this.replaceButton, this.replaceAllButton, this.note);
    this.el = h('div', { class: 'find-bar', role: 'search', hidden: true },
      icon('search'), this.input, this.count, this.caseButton, h('span', { class: 'find-sep' }), prev, next, this.replaceToggle, close,
      this.replaceRow);
    viewer.container.parentElement!.append(this.el);

    this.input.addEventListener('input', () => {
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.search(), 160);
    });
    this.input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        // Ctrl+F again: ready for a new search, like a browser
        e.preventDefault();
        this.input.select();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        this.step(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    });
    this.caseButton.addEventListener('click', () => {
      this.matchCase = !this.matchCase;
      this.caseButton.setAttribute('aria-pressed', String(this.matchCase));
      this.search();
    });
    prev.addEventListener('click', () => this.step(-1));
    next.addEventListener('click', () => this.step(1));
    close.addEventListener('click', () => this.close());
    this.replaceToggle.addEventListener('click', () => this.toggleReplace());
    this.replaceButton.addEventListener('click', () => this.replaceOne());
    this.replaceAllButton.addEventListener('click', () => this.replaceAll());
    this.replaceInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        this.replaceOne();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    });
  }

  get isOpen() {
    return !this.el.hidden;
  }

  /**
   * Shows the bar with the cursor in the search box and what's there selected,
   * so typing starts a new search (Ctrl+F does this whether or not it's open).
   * `initial` is text selected on the page, to search for that instead.
   */
  open(initial?: string) {
    this.el.hidden = false;
    if (initial && initial !== this.input.value) {
      this.input.value = initial;
      this.search();
    }
    this.input.focus();
    this.input.select();
    this.updateReplaceRow();
    // opening it again doesn't search again (that would jump back to the first match)
    if (this.input.value && !this.matches.length) this.search();
  }

  close() {
    this.el.hidden = true;
    this.replaced.clear();
    this.searchId++;
    this.matches = [];
    this.current = -1;
    this.clearMarks();
    this.viewer.container.focus();
  }

  /** The document changed under us (tab switch, OCR): start over. */
  reset() {
    // a new document: lines replaced in the last one have nothing to do with this one
    this.replaced.clear();
    this.texts = new WeakMap();
    if (this.isOpen && this.input.value) this.search();
    else {
      this.matches = [];
      this.clearMarks();
    }
  }

  /** Pages were added, removed or reordered: the hits we hold point at the old layout. */
  refresh() {
    if (this.isOpen && this.input.value) this.search();
  }

  private text(doc: EditorDoc, pageId: string): Promise<PageText> | null {
    const ref = doc.page(pageId);
    const source = ref && doc.sources.get(ref.src);
    if (!ref || !source) return null;
    let perDoc = this.texts.get(source.pdf);
    if (!perDoc) {
      perDoc = new Map();
      this.texts.set(source.pdf, perDoc);
    }
    let pending = perDoc.get(ref.index);
    if (!pending) {
      pending = source.pdf.getPage(ref.index + 1).then(pageText);
      perDoc.set(ref.index, pending);
    }
    return pending;
  }

  private async search(keep?: number) {
    const doc = this.getDoc();
    const query = this.input.value;
    const id = ++this.searchId;
    this.matches = [];
    this.current = -1;
    this.clearMarks();
    if (!doc || !query.trim()) {
      this.count.textContent = '';
      this.updateReplaceRow();
      return;
    }
    const needle = this.matchCase ? query : query.toLowerCase();
    this.needle = needle;
    this.needleCase = this.matchCase;
    this.count.textContent = t('Searching…');
    const xfa = xfaOf(doc);

    // start from the page you're on, so the first hit is the nearest one
    const startAt = Math.max(0, this.viewer.currentPageId ? doc.pageIndex(this.viewer.currentPageId) : 0);
    let firstAfter = -1;
    for (let k = 0; k < doc.pages.length; k++) {
      const ref = doc.pages[k];
      if (xfa) {
        const hits = await xfaCount(xfa, ref.index, needle, this.matchCase);
        if (id !== this.searchId) return;
        for (let nth = 0; nth < hits; nth++) {
          if (firstAfter < 0 && k >= startAt) firstAfter = this.matches.length;
          this.matches.push({ pageId: ref.id, quads: [], nth });
        }
        continue;
      }
      const pending = this.text(doc, ref.id);
      if (!pending) continue;
      const pt = await pending;
      if (id !== this.searchId) return; // a newer search took over
      const hay = this.matchCase ? pt.text : pt.text.toLowerCase();
      for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + Math.max(1, needle.length))) {
        if (firstAfter < 0 && k >= startAt) firstAfter = this.matches.length;
        // which line of the page's own text it sits in, when the whole match is
        // inside one line: that is the line replace would retype
        const line = lineAt(pt, at);
        const whole = line !== null && at + needle.length <= pt.starts[line] + pt.runs[line].str.length;
        this.matches.push({
          pageId: ref.id,
          quads: matchQuads(pt, at, at + needle.length),
          ...(whole ? { run: pt.runs[line], from: at - pt.starts[line], to: at - pt.starts[line] + needle.length } : {}),
        });
      }
      // show progress on long documents without redrawing on every page
      if (k % 20 === 19) this.count.textContent = t('{count} so far…', { count: this.matches.length });
    }
    if (!this.matches.length) {
      this.count.textContent = t('No matches');
      this.updateReplaceRow();
      return;
    }
    this.current = keep !== undefined && keep < this.matches.length ? keep : (firstAfter >= 0 ? firstAfter : 0);
    this.show();
  }

  private step(delta: number) {
    if (!this.matches.length) {
      if (this.input.value) this.search();
      return;
    }
    this.current = (this.current + delta + this.matches.length) % this.matches.length;
    this.show();
  }

  private show() {
    const m = this.matches[this.current];
    this.count.textContent = t('{n} of {total}', { n: this.current + 1, total: this.matches.length });
    this.updateReplaceRow();
    const view = this.viewer.views.get(m.pageId);
    if (!view) return;
    if (this.viewer.mode === 'single') this.viewer.scrollToPage(m.pageId, false);
    // bring the match into the middle of the window once the page is laid out
    requestAnimationFrame(() => {
      this.paintAll();
      if (!view.viewport) {
        this.viewer.scrollToPage(m.pageId, false);
        requestAnimationFrame(() => this.reveal(view, m));
        return;
      }
      this.reveal(view, m);
    });
  }

  private reveal(view: PageView, m: Match) {
    const c = this.viewer.container;
    if (m.nth !== undefined) {
      this.paintAll();
      view.overlay.querySelector('.find-mark.current')?.scrollIntoView({ block: 'center', inline: 'nearest' });
      return;
    }
    const quad = m.quads[0];
    if (!quad) return;
    let top = view.el.offsetTop, left = view.el.offsetLeft;
    if (view.viewport) {
      const [x, y] = this.viewer.toLocal(view, quad[0][0], quad[0][1]);
      top += y;
      left += x;
    }
    const pad = 120;
    if (top < c.scrollTop + pad || top > c.scrollTop + c.clientHeight - pad) c.scrollTop = top - c.clientHeight / 3;
    if (left < c.scrollLeft || left > c.scrollLeft + c.clientWidth - 60) c.scrollLeft = left - c.clientWidth / 3;
    this.paintAll();
  }

  // --- replace --------------------------------------------------------------------------

  private toggleReplace() {
    const opening = this.replaceRow.hidden;
    this.replaceRow.hidden = !opening;
    this.replaceToggle.setAttribute('aria-expanded', String(opening));
    this.replaceToggle.setAttribute('aria-pressed', String(opening));
    this.updateReplaceRow();
    if (opening) {
      this.replaceInput.focus();
      this.replaceInput.select();
    } else this.input.focus();
  }

  /**
   * Why this match can't be replaced, or null when it can. A match is
   * replaceable when it sits inside one line of the PDF's own text, on a page
   * the view has laid out: that is exactly what the Edit text tool retypes and
   * what the save writes back. Everything else says why, rather than doing
   * nothing when the button is pressed.
   */
  private whyNot(m: Match): string | null {
    if (m.nth !== undefined) return t('A form field is filled in, not replaced. Click the field to change its answer.');
    if (!m.run || m.from === undefined || m.to === undefined) return t('Those words run across two lines here, so they can’t be replaced in one go.');
    if (this.replaced.has(runKey(m.pageId, m.run))) return t('That line has already been replaced here.');
    if (!this.viewer.views.get(m.pageId)) return t('That page isn’t drawn yet. Scroll to it, then replace.');
    return null;
  }

  private updateReplaceRow() {
    if (!this.replaceRow || this.replaceRow.hidden) return;
    const m = this.matches[this.current];
    const why = m ? this.whyNot(m) : null;
    this.replaceButton.disabled = !m || !!why;
    this.replaceAllButton.disabled = !this.matches.length || this.matches.every((x) => !!this.whyNot(x));
    this.note.textContent = why ?? '';
    this.note.classList.toggle('warn', !!why);
  }

  /** Puts one new line of text in place of the old one; the caller commits, so a run is one undo step. */
  private replaceLine(doc: EditorDoc, pageId: string, run: TextRun, hits: { from: number; to: number }[], text: string): number {
    const view = this.viewer.views.get(pageId);
    if (!view) return 0;
    let next = run.str;
    // right to left, so an earlier hit's offsets still line up
    for (const hit of [...hits].sort((a, b) => b.from - a.from)) next = next.slice(0, hit.from) + text + next.slice(hit.to);
    const annot = replacementFor(this.viewer, view, run);
    annot.text = next;
    doc.addAnnot(pageId, annot);
    this.replaced.add(runKey(pageId, run));
    return hits.length;
  }

  private replaceOne() {
    const doc = this.getDoc();
    const m = this.matches[this.current];
    if (!doc || !m) return;
    const why = this.whyNot(m);
    if (why) {
      this.note.textContent = why;
      this.note.classList.add('warn');
      return;
    }
    const done = this.replaceLine(doc, m.pageId, m.run!, [{ from: m.from!, to: m.to! }], this.replaceInput.value);
    if (!done) return;
    doc.commit();
    // the match we replaced is gone from the page's own text only after a
    // save, so step past the line we just wrote
    void this.search(this.current);
  }

  private replaceAll() {
    const doc = this.getDoc();
    if (!doc || !this.matches.length) return;
    const text = this.replaceInput.value;
    // every match in the same line goes into that line's one new mark
    const perLine = new Map<string, { pageId: string; run: TextRun; hits: { from: number; to: number }[] }>();
    let skipped = 0;
    for (const m of this.matches) {
      if (this.whyNot(m) || !m.run || m.from === undefined || m.to === undefined) {
        skipped++;
        continue;
      }
      const key = runKey(m.pageId, m.run);
      const entry = perLine.get(key) ?? { pageId: m.pageId, run: m.run, hits: [] };
      entry.hits.push({ from: m.from, to: m.to });
      perLine.set(key, entry);
    }
    let done = 0;
    for (const entry of perLine.values()) done += this.replaceLine(doc, entry.pageId, entry.run, entry.hits, text);
    if (done) {
      doc.commit(); // one undo step for the whole of it
      const replaced = t('Replaced {count, plural, one {# match} other {# matches}}.', { count: done });
      toast(skipped ? `${replaced} ${t('{count} could not be replaced here.', { count: skipped })}` : replaced, 'success');
    } else {
      const why = this.matches[0] ? this.whyNot(this.matches[0]) : null;
      toast(why ?? t('Nothing here can be replaced.'), 'info');
    }
    void this.search();
  }

  private clearMarks() {
    this.viewer.container.querySelectorAll('.find-mark').forEach((el) => el.remove());
  }

  private paintAll() {
    for (const view of this.viewer.views.values()) this.layout(view);
  }

  /** Re-places the highlights on one page; called after each page render. */
  layout(view: PageView) {
    view.overlay.querySelectorAll('.find-mark').forEach((el) => el.remove());
    if (!this.isOpen || !view.viewport || !this.matches.length) return;
    const active = this.matches[this.current];
    if (this.matches.some((m) => m.nth !== undefined && m.pageId === view.ref.id)) {
      this.layoutXfa(view, active);
      return;
    }
    for (const m of this.matches) {
      if (m.pageId !== view.ref.id) continue;
      for (const q of m.quads) {
        const el = h('div', { class: `find-mark${m === active ? ' current' : ''}` });
        placeQuad(el, q, (x, y) => this.viewer.toLocal(view, x, y));
        view.overlay.append(el);
      }
    }
  }

  /** Marks the hits on a page of an XFA form, over the words on screen. */
  private layoutXfa(view: PageView, active: Match) {
    const boxes = xfaHitBoxes(view.forms, this.needle, this.needleCase);
    const base = view.overlay.getBoundingClientRect();
    // the page may be scaled while zooming: boxes are in screen pixels
    const k = view.overlay.offsetWidth ? base.width / view.overlay.offsetWidth : 1;
    for (const m of this.matches) {
      if (m.pageId !== view.ref.id || m.nth === undefined) continue;
      for (const r of boxes[m.nth] ?? []) {
        const el = h('div', { class: `find-mark${m === active ? ' current' : ''}` });
        Object.assign(el.style, {
          left: `${(r.left - base.left) / k}px`,
          top: `${(r.top - base.top) / k}px`,
          width: `${r.width / k}px`,
          height: `${r.height / k}px`,
        });
        view.overlay.append(el);
      }
    }
  }
}
