// SPDX-License-Identifier: GPL-3.0-or-later
// An XFA form's own scripts, running: sums that fill themselves in, fields
// that show, hide or lock, lists that fill from other answers, the form's
// Validate button and its messages.
//
// The scripts run in a sandbox in a background worker (script-worker.ts),
// with InkLeaf's form engine (engine/). This side links the engine's view of
// the form to what pdf.js put on screen, sends it what the person does, and
// shows what the scripts change.
//
// Matching the two: pdf.js names every subform and field it draws after the
// form (xfaName), and gives each the same id on every page it appears on, so
// "form1 › Part1 › Item (2nd) › Amount" is found on both sides.

import type { PDFDocumentProxy } from 'pdfjs-dist';
import { t } from '../../shared/i18n';
import { modal, promptDialog, toast } from '../ui';
import { paintBarcode } from './barcodes';
import type { NodeState, Update } from './engine/engine';
import type { ScriptMessage, ScriptRequest } from './script-worker';

interface XfaHtml {
  name: string;
  attributes?: { id?: string; class?: string[]; xfaName?: string; dataId?: string; xfaOn?: string; xfaOff?: string; type?: string };
  children?: XfaHtml[];
}

export interface ScriptHooks {
  /** Rows were added or taken away, or a part was shown that isn't on the page: lay the form out again. */
  onStructure(): void;
  /** Something was typed or picked: there's something to save. */
  onEdit(): void;
  /** A signature field, which pdf.js draws empty: its box goes in `el`. `field` is its full name. */
  signatureField?(el: HTMLElement, field: string): void;
  /** A button of the form asked to send it (by email, or to a web address). */
  onSubmit?(submit: { target: string; format: string }): void;
}

/** The form's packets, as the engine needs them. */
export interface FormPackets {
  template: string;
  datasets: string;
  config?: string;
}

const scriptsByPdf = new WeakMap<PDFDocumentProxy, FormScripts>();

/** The running scripts of a form, if it has them. */
export function scriptsOf(pdf: PDFDocumentProxy | null | undefined): FormScripts | null {
  return (pdf && scriptsByPdf.get(pdf)) || null;
}

/** What a text field shows when it isn't being typed in: its display picture's version of the value, if it has one. */
function shownText(s: NodeState): string {
  return s.value === null ? (s.formatted || '') : (s.formatted || s.value);
}

/**
 * A number box takes only what can be part of a number, as in Acrobat:
 * digits, a sign, and a decimal point or comma (numbers are written both
 * ways around the world). Letters or spaces typed or pasted into it would be
 * dropped from the form's data anyway, and vanish the next time it's opened.
 */
function onlyNumbers(input: HTMLInputElement) {
  if (input.dataset.onlyNumbers) return;
  input.dataset.onlyNumbers = '1';
  input.inputMode = 'decimal';
  input.addEventListener('beforeinput', (e) => {
    if (e.data && /[^\d.,+\-\u2212]/.test(e.data)) e.preventDefault();
  });
}

/**
 * Growing boxes laid out taller than their smallest, by their place in the
 * form. Kept here, not in a form's scripts, as a new layout starts those again.
 */
const grown = new Set<string>();

export class FormScripts {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, { resolve: (s: string) => void; reject: (e: Error) => void }>();
  /** Every engine node as last reported. */
  readonly states = new Map<number, NodeState>();
  private byKey = new Map<string, number>();
  /** pdf.js's element ids → engine node; and back. */
  private byElement = new Map<string, number>();
  private elementsOf = new Map<number, string[]>();
  /** pdf.js's storage keys for each field's value. */
  private storageOf = new Map<number, string[]>();
  private roots = new Set<HTMLElement>();
  private problems = new Map<number, string>();
  /** Set once loading has failed: the form works as before, without its scripts. */
  failed = false;
  readonly ready: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private pdf: PDFDocumentProxy, packets: Promise<FormPackets>, private hooks: ScriptHooks) {
    scriptsByPdf.set(pdf, this);
    this.worker = new Worker('./script-worker.js', { type: 'module' });
    this.worker.onmessage = (event: MessageEvent<ScriptMessage>) => void this.onMessage(event.data);
    this.ready = this.start(packets).catch((err) => {
      this.failed = true;
      console.warn('XFA form scripts are off for this form:', err);
    });
  }

  private async start(packetsLater: Promise<FormPackets>) {
    const [packets] = await Promise.all([packetsLater, this.request({ id: 0, op: 'start' })]);
    const states = JSON.parse(await this.call('load', JSON.stringify({ ...packets, pageCount: this.pdf.numPages }))) as NodeState[];
    for (const s of states) {
      this.states.set(s.uid, s);
      this.byKey.set(keyOf(s.path), s.uid);
    }
    this.contentRoot = states[0]?.path[0]?.[0] ?? null;
    await this.link();
    this.resolveLinks();
    await this.call('setPages', JSON.stringify({ pages: this.pages, count: this.pdf.numPages }));
    this.apply(JSON.parse(await this.call('ready')) as Update, true);
  }

  destroy() {
    this.worker.terminate();
    scriptsByPdf.delete(this.pdf);
    for (const p of this.pending.values()) p.reject(new Error('closed'));
    this.pending.clear();
  }

  // --- talking to the worker -------------------------------------------------------

  private request(r: Omit<ScriptRequest, 'id'> & { id?: number }): Promise<string> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...r, id });
    });
  }

  private call(method: string, ...args: (string | number | null)[]): Promise<string> {
    return this.request({ op: 'call', method, args });
  }

  private async onMessage(m: ScriptMessage) {
    if ('log' in m) {
      console.debug('[form]', m.log);
      return;
    }
    if ('ask' in m) {
      const text = await this.answer(JSON.parse(m.json));
      this.worker.postMessage({ answer: m.ask, text });
      return;
    }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (m.ok) p.resolve(m.result);
    else p.reject(new Error(m.error));
  }

  /** A form's message box, or its question, as an InkLeaf dialog. */
  private async answer(q: { kind: string; message?: string; title?: string; buttons?: number; value?: string; password?: boolean }): Promise<string> {
    const title = q.title?.trim() || t('Message from the form');
    if (q.kind === 'response') {
      const value = await promptDialog(title, q.message ?? '', { value: q.value ?? '', type: q.password ? 'password' : 'text' });
      return value === null ? '\u0000' : value;
    }
    // XFA's buttons: 0 OK, 1 OK/Cancel, 2 Yes/No, 3 Yes/No/Cancel; answers OK 1, Cancel 2, No 3, Yes 4
    const sets: Record<number, { label: string; value: string; primary?: boolean }[]> = {
      0: [{ label: t('OK'), value: '1', primary: true }],
      1: [{ label: t('Cancel'), value: '2' }, { label: t('OK'), value: '1', primary: true }],
      2: [{ label: t('No'), value: '3' }, { label: t('Yes'), value: '4', primary: true }],
      3: [{ label: t('Cancel'), value: '2' }, { label: t('No'), value: '3' }, { label: t('Yes'), value: '4', primary: true }],
    };
    const buttons = sets[q.buttons ?? 0] ?? sets[0];
    const choice = await modal({ title, body: q.message ?? '', buttons });
    // closing the box is its "no": Cancel when there is one, otherwise the only button
    return choice === 'cancel' || !choice ? (buttons.find((b) => b.value === '2' || b.value === '3')?.value ?? buttons[0].value) : choice;
  }

  /** Engine calls one after another, each applied before the next. */
  private send(method: string, ...args: (string | number | null)[]): Promise<void> {
    return this.enqueue(() => this.sendNow(method, ...args));
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.queue.then(work);
    this.queue = run.catch((err) => console.warn('form script:', err));
    return run.catch(() => undefined);
  }

  /** One engine call and its changes on screen; only from inside the queue. */
  private async sendNow(method: string, ...args: (string | number | null)[]) {
    await this.ready;
    if (this.failed) return;
    const update = JSON.parse(await this.call(method, ...args)) as Update;
    this.apply(update, false);
  }

  // --- linking engine nodes to pdf.js's elements ------------------------------------------

  private links: { key: string; id: string; dataIds: string[]; page: number; radioOf?: string }[] = [];
  private pages: Record<string, number> = {};

  /** Reads every page's layout once, to know where each engine node is drawn. */
  private async link() {
    const seen = new Map<string, string[]>();
    for (let p = 1; p <= this.pdf.numPages; p++) {
      const page = await this.pdf.getPage(p);
      const html = (await page.getXfa()) as XfaHtml | null;
      if (html) this.walk(html, null, null, seen, p - 1, null);
    }
  }

  private walk(node: XfaHtml, parentKey: string | null, pageKey: string | null, seen: Map<string, string[]>, page: number, groupKey: string | null) {
    const a = node.attributes ?? {};
    const cls = a.class ?? [];
    let key = parentKey;
    let nextGroup = groupKey;
    if (cls.includes('xfaPage') && a.xfaName) {
      pageKey = `page:${a.xfaName}`;
      key = null;
    } else if (a.xfaName && a.id && (cls.includes('xfaSubform') || cls.includes('xfaField') || cls.includes('xfaExclgroup') || cls.includes('xfaDraw'))) {
      if (groupKey) {
        // a button of an exclusion group: it's the group's
        this.links.push({ key: groupKey, id: a.id, dataIds: [], page, radioOf: groupKey });
      } else {
        if (parentKey === null && cls.includes('xfaSubform') && a.xfaName === this.contentRoot) {
          // the form's top subform, continued on each page
          key = `${a.xfaName}[0]`;
        } else if (parentKey === null && pageKey) {
          // the page's own fields and drawings (headers, page numbers): the same on every page
          key = `${pageKey}/${a.xfaName}`;
        } else if (parentKey?.startsWith('page:')) {
          key = `${parentKey}/${a.xfaName}`;
        } else if (parentKey !== null) {
          const sibs = `${parentKey}/${a.xfaName}`;
          const ids = seen.get(sibs) ?? [];
          if (!ids.includes(a.id)) ids.push(a.id);
          seen.set(sibs, ids);
          key = `${parentKey}/${a.xfaName}[${ids.indexOf(a.id)}]`;
        }
        if (key) this.links.push({ key, id: a.id, dataIds: [], page });
        if (key && cls.includes('xfaExclgroup')) nextGroup = key;
      }
    }
    if (a.dataId && this.links.length) {
      const last = this.links[this.links.length - 1];
      if (!last.dataIds.includes(a.dataId)) last.dataIds.push(a.dataId);
    }
    for (const c of node.children ?? []) this.walk(c, key, pageKey, seen, page, nextGroup);
  }

  private contentRoot: string | null = null;

  private resolveLinks() {
    for (const link of this.links) {
      const uid = this.byKey.get(link.key);
      if (uid === undefined) continue;
      this.byElement.set(link.id, uid);
      const ids = this.elementsOf.get(uid) ?? [];
      if (!ids.includes(link.id)) ids.push(link.id);
      this.elementsOf.set(uid, ids);
      if (link.dataIds.length) {
        const keys = this.storageOf.get(uid) ?? [];
        for (const d of link.dataIds) if (!keys.includes(d)) keys.push(d);
        this.storageOf.set(uid, keys);
      }
      if (!link.radioOf && this.pages[uid] === undefined) this.pages[uid] = link.page;
    }
    this.links = [];
  }

  // --- the screen -------------------------------------------------------------------

  /** A page's form as pdf.js laid it out: shown as the scripts have it, and listened to. */
  attach(root: HTMLElement) {
    if (!this.roots.has(root)) {
      this.roots.add(root);
      root.addEventListener('focusin', (e) => this.onFocus(e));
      root.addEventListener('focusout', (e) => this.onBlur(e));
      root.addEventListener('change', (e) => this.onChange(e));
      root.addEventListener('click', (e) => this.onClick(e));
    }
    void this.ready.then(() => {
      if (this.failed) return;
      for (const el of root.querySelectorAll<HTMLElement>('[data-element-id]')) {
        const uid = this.byElement.get(el.dataset.elementId!);
        const s = uid !== undefined ? this.states.get(uid) : undefined;
        if (s) this.show(el, s, true);
      }
    });
  }

  private uidOf(target: EventTarget | null): { uid: number; el: HTMLElement } | null {
    let el = target instanceof HTMLElement ? target : null;
    while (el && !el.classList.contains('xfaLayer')) {
      // pdf.js keeps each element's id in data-element-id
      const id = el.dataset.elementId;
      if (id) {
        const uid = this.byElement.get(id);
        if (uid !== undefined) return { uid, el };
      }
      el = el.parentElement;
    }
    return null;
  }

  /**
   * Something the person did, sent once the scripts are ready: which field it
   * was is only known then, if they're still starting (the form was just laid
   * out again). The value is taken now, as it was when they did it.
   */
  private whenReady(target: EventTarget | null, act: (uid: number, el: HTMLElement) => [string, ...(string | number | null)[]]) {
    if (this.failed) return;
    void this.enqueue(async () => {
      await this.ready;
      const hit = this.uidOf(target);
      if (!hit) return;
      const [method, ...args] = act(hit.uid, hit.el);
      await this.sendNow(method, ...args);
    });
  }

  private onFocus(e: Event) {
    const input = e.target;
    // typing starts from the value itself, not its display ($1,234.50 → 1234.5)
    if ((input instanceof HTMLInputElement && input.type === 'text') || input instanceof HTMLTextAreaElement) {
      const hit = this.uidOf(input);
      const s = hit ? this.states.get(hit.uid) : undefined;
      if (s && !input.readOnly && input.value === shownText(s) && input.value !== (s.value ?? '')) input.value = s.value ?? '';
    }
    if (isEditable(e.target)) this.whenReady(e.target, (uid) => ['enter', uid]);
  }

  private onBlur(e: Event) {
    const input = e.target;
    if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) || input.type === 'checkbox' || input.type === 'radio') return;
    // a read-only field (a sum, say) hasn't been typed in: what it shows may
    // be a moment old, and sending it back would stop it adding up
    if (input.readOnly) {
      const hit = this.uidOf(input);
      const s = hit ? this.states.get(hit.uid) : undefined;
      if (s) input.value = shownText(s);
      this.whenReady(input, (uid) => ['exit', uid]);
      return;
    }
    const value = input.value === '' ? null : input.value;
    // left without a change: show its display again, and send no new value
    const hit = this.uidOf(input);
    const before = hit ? this.states.get(hit.uid) : undefined;
    if (before && (value ?? '') === (before.value ?? '')) {
      input.value = shownText(before);
      this.whenReady(input, (uid) => ['exit', uid]);
      return;
    }
    this.whenReady(input, (uid, el) => {
      this.problems.delete(uid);
      el.classList.remove('xfa-problem');
      return ['commit', uid, value];
    });
  }

  private onChange(e: Event) {
    const input = e.target;
    if (input instanceof HTMLSelectElement) {
      this.hooks.onEdit();
      const value = input.value === '' ? null : input.value;
      this.whenReady(input, (uid) => ['commit', uid, value]);
    } else if (input instanceof HTMLInputElement && (input.type === 'checkbox' || input.type === 'radio')) {
      this.hooks.onEdit();
      const on = input.getAttribute('xfaOn') ?? '1';
      const off = input.getAttribute('xfaOff') ?? (input.type === 'radio' ? '' : '0');
      const value = input.checked ? on : off;
      this.whenReady(input, (uid) => ['click', uid, value]);
    }
  }

  private onClick(e: Event) {
    const button = (e.target as HTMLElement | null)?.closest?.('button, .xfaButton');
    if (button) this.whenReady(button, (uid) => ['click', uid, '\u0000']);
  }

  /** What the scripts changed, on screen and in what pdf.js will save and print. */
  private apply(update: Update, first: boolean) {
    if (update.submit) this.hooks.onSubmit?.(update.submit);
    for (const change of update.nodes) {
      const uid = change.uid!;
      const s = { ...(this.states.get(uid) ?? {}), ...change } as NodeState;
      this.states.set(uid, s);
      if ('value' in change) {
        for (const key of this.storageOf.get(uid) ?? []) this.pdf.annotationStorage.setValue(key, { value: s.value ?? '' });
      }
      for (const el of this.elements(uid)) this.show(el, s, false, change);
    }
    for (const p of update.problems) {
      // the engine's own wording, for forms that don't give a message, in the person's language
      p.message = ENGINE_MESSAGES[p.message]?.() ?? p.message;
      this.problems.set(p.uid, p.message);
      for (const el of this.elements(p.uid)) {
        el.classList.add('xfa-problem');
        el.title = p.message;
      }
    }
    if (!first && update.problems.length) toast(update.problems[0].message, update.problems[0].severity === 'error' ? 'error' : 'info', 7000);
    for (const e of update.errors) console.debug('[form script]', e);
    if (update.focus !== undefined) {
      const el = this.elements(update.focus)[0]?.querySelector<HTMLElement>('input, select, textarea');
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        el.focus({ preventScroll: true });
      }
    }
    // pdf.js leaves hidden parts out altogether: one shown now needs a new layout
    const shownButMissing = update.nodes.some((c) => c.presence === 'visible' && !(this.elementsOf.get(c.uid!)?.length));
    // and a part hidden now ("hidden", not just "invisible") gives its space
    // back to what comes after it, which also takes a new layout
    const closesUp = update.nodes.some((c) => (c.presence === 'hidden' || c.presence === 'inactive') && this.elementsOf.get(c.uid!)?.length);
    // a box that grows with its text, whose text no longer fits (or fits in less)
    const regrows = !first && update.nodes.some((c) => 'value' in c && this.states.get(c.uid!)?.grows && this.needsNewHeight(c.uid!));
    if (update.structure || (!first && (shownButMissing || closesUp)) || regrows) this.hooks.onStructure();
  }


  /**
   * Whether a growing box needs laying out again for its text: it doesn't
   * all fit, or it was made taller before and now needs much less.
   */
  private needsNewHeight(uid: number): boolean {
    const path = this.states.get(uid)?.path;
    const key = path ? path.map(([n, i]) => `${n}[${i}]`).join('.') : String(uid);
    for (const el of this.elements(uid)) {
      const box = el.querySelector<HTMLTextAreaElement | HTMLInputElement>('textarea, input');
      if (!box) continue;
      const shown = box.clientHeight;
      if (box.scrollHeight > shown + 2) {
        grown.add(key);
        return true;
      }
      if (grown.has(key)) {
        // how tall the text is now, measured with the box squeezed flat
        const was = box.style.height;
        box.style.height = '0px';
        const needed = box.scrollHeight;
        box.style.height = was;
        const line = parseFloat(getComputedStyle(box).lineHeight) || 14;
        if (needed < shown - line) {
          if (needed <= line * 1.5) grown.delete(key);
          return true;
        }
      }
    }
    return false;
  }

  private elements(uid: number): HTMLElement[] {
    const out: HTMLElement[] = [];
    for (const id of this.elementsOf.get(uid) ?? []) {
      for (const root of this.roots) {
        if (!root.isConnected) { this.roots.delete(root); continue; }
        const el = root.querySelector<HTMLElement>(`[data-element-id="${CSS.escape(id)}"]`);
        if (el) out.push(el);
      }
    }
    return out;
  }

  /** One element as its node's state says. `all` on a fresh page, else only what changed. */
  private show(el: HTMLElement, s: NodeState, all: boolean, change: Partial<NodeState> = s) {
    if (all || 'presence' in change) {
      const hidden = s.presence !== 'visible';
      el.style.visibility = hidden ? 'hidden' : '';
      el.toggleAttribute('data-xfa-hidden', hidden);
    }
    // pdf.js draws a barcode field as an empty box: the barcode goes in it
    if (s.barcode && (all || 'value' in change)) void paintBarcode(el, s.barcode, s.value);
    // only on paper, or only on screen: pdf.js hides the first on screen
    // itself (by its class); a script can change either
    if ('print' in change || (all && s.print)) {
      el.classList.toggle('xfaPrintOnly', s.print === 'only');
      if (s.print === 'never') el.dataset.xfaPrint = 'never';
      else delete el.dataset.xfaPrint;
    }
    // a signature field too: signing it, or who signed it, goes in it
    if (s.signature && all) this.hooks.signatureField?.(el, s.path.map(([n, i]) => `${n}[${i}]`).join('.'));
    const inputs = el.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea');
    if (!inputs.length) return;
    if (all && s.numeric) for (const input of inputs) if (input instanceof HTMLInputElement && input.type === 'text') onlyNumbers(input);
    if (all || 'items' in change) {
      for (const sel of el.querySelectorAll('select')) if (s.items) fillSelect(sel, s.items, s.value);
    }
    if (all && s.align) for (const input of inputs) if (!(input instanceof HTMLSelectElement)) input.style.textAlign = s.align;
    if (all || 'value' in change || 'formatted' in change) {
      for (const input of inputs) {
        if (input instanceof HTMLInputElement && (input.type === 'checkbox' || input.type === 'radio')) {
          input.checked = (input.getAttribute('xfaOn') ?? '1') === (s.value ?? '');
        } else if (input instanceof HTMLSelectElement) {
          if (input.value !== (s.value ?? '')) input.value = s.value ?? '';
        } else if (input !== document.activeElement || input.readOnly) {
          // as the form's display picture has it ($1,234.50, a date written
          // out) when not being typed in (a read-only field never is); the
          // value itself while it is
          const shown = shownText(s);
          if (input.value !== shown) input.value = shown;
        } else if (!all && input.value !== (s.value ?? '')) {
          input.value = s.value ?? '';
        }
      }
    }
    if (all || 'access' in change) {
      const locked = s.access === 'readOnly' || s.access === 'protected' || s.access === 'nonInteractive';
      for (const input of inputs) {
        if ('readOnly' in input) input.readOnly = locked;
        input.disabled = s.access === 'protected' || (locked && (input instanceof HTMLSelectElement || (input as HTMLInputElement).type === 'checkbox' || (input as HTMLInputElement).type === 'radio'));
      }
    }
    if (all || 'mandatory' in change) {
      for (const input of inputs) input.required = s.mandatory === 'error';
    }
    if (all || 'fill' in change) {
      const color = rgb(s.fill);
      for (const input of inputs) input.style.backgroundColor = color ?? '';
    }
  }

  // --- what the app asks -----------------------------------------------------------------

  /**
   * Marks, in a copy of the form laid out for paper (printing, the regular
   * PDF), what's only for the screen, as the form says now (its scripts may
   * have changed it, before printing say).
   */
  async markPrintParts(root: HTMLElement) {
    await this.ready;
    if (this.failed) return;
    await this.enqueue(async () => undefined);
    for (const el of root.querySelectorAll<HTMLElement>('[data-element-id]')) {
      const uid = this.byElement.get(el.dataset.elementId!);
      const s = uid !== undefined ? this.states.get(uid) : undefined;
      if (!s) continue;
      if (s.print === 'never') el.dataset.xfaPrint = 'never';
      else delete el.dataset.xfaPrint;
    }
  }

  /** Draws the barcodes into a copy of the form laid out elsewhere (a thumbnail, the regular PDF). */
  async paintBarcodes(root: HTMLElement) {
    await this.ready;
    if (this.failed) return;
    await this.enqueue(async () => undefined);
    const jobs: Promise<void>[] = [];
    for (const el of root.querySelectorAll<HTMLElement>('[data-element-id]')) {
      const uid = this.byElement.get(el.dataset.elementId!);
      const s = uid !== undefined ? this.states.get(uid) : undefined;
      if (s?.barcode) jobs.push(paintBarcode(el, s.barcode, s.value));
    }
    await Promise.all(jobs);
  }

  /** The field being typed in counts before saving or printing. */
  async flush() {
    const active = document.activeElement;
    if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && !active.readOnly) {
      const hit = this.uidOf(active);
      if (hit && active.type !== 'checkbox' && active.type !== 'radio') await this.send('commit', hit.uid, active.value === '' ? null : active.value);
    }
    await this.enqueue(async () => undefined);
  }

  /** The form's own preSave / prePrint scripts. */
  async before(activity: 'preSave' | 'prePrint' | 'postSave' | 'postPrint') {
    await this.send('before', activity);
  }

  /** Runs every check in the form; true when all passed. */
  async validateAll(): Promise<boolean> {
    let ok = true;
    await this.enqueue(async () => {
      await this.ready;
      if (this.failed) return;
      const update = JSON.parse(await this.call('validateAll')) as Update;
      ok = update.problems.length === 0;
      this.apply(update, false);
    });
    return ok;
  }

  /** What a new layout needs: the data now, and the template with what scripts have shown. */
  async layoutPackets(): Promise<{ datasets: string; template: string } | null> {
    await this.ready;
    if (this.failed) return null;
    let out: { datasets: string; template: string } | null = null;
    await this.enqueue(async () => { out = { datasets: await this.call('datasets'), template: await this.call('displayTemplate') }; });
    return out;
  }

  /** The form's data now, as a datasets packet; null when the scripts aren't running. */
  async datasets(): Promise<string | null> {
    await this.ready;
    if (this.failed) return null;
    let out: string | null = null;
    await this.enqueue(async () => { out = await this.call('datasets'); });
    return out;
  }
}

/** What the engine says when a form gives no message of its own. */
const ENGINE_MESSAGES: Record<string, () => string> = {
  'This field is required.': () => t('This field is required.'),
  'The value isn’t valid.': () => t('The value isn’t valid.'),
};

function keyOf(path: [string, number][]): string {
  if (path[1]?.[0] === '#pageSet') return `page:${path.slice(2).map(([n]) => n).join('/')}`;
  return path.map(([n, i]) => `${n}[${i}]`).join('/');
}

function isEditable(t: EventTarget | null) {
  return t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement;
}

function fillSelect(sel: HTMLSelectElement, items: { display: string[]; save: string[] }, value: string | null) {
  const same = sel.options.length === items.display.length && [...sel.options].every((o, i) => o.value === (items.save[i] ?? items.display[i]) && o.text === items.display[i]);
  if (!same) {
    const keepBlank = sel.options[0]?.value === '' && items.save[0] !== '';
    sel.replaceChildren(...(keepBlank ? [new Option('', '')] : []), ...items.display.map((d, i) => new Option(d, items.save[i] ?? d)));
  }
  sel.value = value ?? '';
}

/** XFA's "r,g,b" as CSS. */
function rgb(value: string | undefined): string | null {
  const m = /^\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(value ?? '');
  return m ? `rgb(${m[1]}, ${m[2]}, ${m[3]})` : null;
}
