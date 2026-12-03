// SPDX-License-Identifier: GPL-3.0-or-later
// The form engine: runs an XFA form's own scripts against the live form.
//
// It runs inside the script sandbox (scripting.ts), together with the form's
// scripts, and talks to InkLeaf only through plain messages: what the person
// did (typed, left a field, clicked), and what changed as a result (values,
// what's shown or hidden, what's required, list entries, focus, messages).
//
// Scripts are JavaScript or FormCalc. In JavaScript, names that aren't
// variables are looked up in the form the XFA way (from the script's own
// container outwards), through a `with` scope, as Acrobat does.

import { FormCalc, type FcHost, type FcStep, type FcValue } from '../formcalc';
import { formatDate, formatTime, dateToNum } from '../pictures';
import { FormNode, merge, type Form } from './model';
import { choiceItems, dataObject, formObject, formattedValue, listObject, managerObject, mandatory, propObject, rawValue, scriptObjects, setChoiceItems, setRawValue, uiType, unwrap, validateMessage, valueText, wrap, type Runtime } from './objects';
import { resolve, type SomContext } from './som';
import { child, clone, element, parseXml, rootElement, serialize, type XNode } from './xml';

/** One container as InkLeaf's screen sees it: where it is in the form, and its state. */
export interface NodeState {
  uid: number;
  className: string;
  /** Names and instance numbers from the top subform down. */
  path: [string, number][];
  value: string | null;
  formatted: string;
  presence: string;
  access: string;
  mandatory: string;
  items?: { display: string[]; save: string[] };
  fill?: string;
  /** For a barcode field: how its barcode is drawn (it doesn't change). */
  barcode?: BarcodeSpec;
  /** A signature field: signed with a certificate, not typed in. */
  signature?: boolean;
  /** Only on paper ("+print"), or only on screen ("-print"), from its relevant attribute. */
  print?: 'only' | 'never';
  /** A text box with no set height: it grows with its text, and what's under it moves down. */
  grows?: boolean;
  /** A number box (numericEdit): only a number can be typed in it. */
  numeric?: boolean;
  /** How the field's text lines up (<para hAlign>), when not on the left. */
  align?: 'center' | 'right' | 'justify';
}

/** A barcode field's settings from the template, sizes in points. */
export interface BarcodeSpec {
  /** XFA's name for the kind of barcode: pdf417, QRCode, code128… */
  type: string;
  moduleWidth: number;
  moduleHeight: number;
  /** -1 when the template leaves it to the encoder. */
  errorCorrectionLevel: number;
  dataColumnCount: number;
  dataRowCount: number;
  /** Where a 1D barcode's text goes: below, above, none… */
  textLocation: string;
  /** The field's inner margins: top, right, bottom, left. */
  margin: [number, number, number, number];
  caption?: { text: string; placement: string; reserve: number; size: number };
}

export interface Update {
  nodes: Partial<NodeState>[];
  /** Something added or took away rows: the form needs laying out again. */
  structure: boolean;
  focus?: number;
  /** Failed checks, for the person to see. */
  problems: { uid: number; message: string; severity: 'error' | 'warning' }[];
  /** Script errors, for the log (not shown to the person). */
  errors: string[];
  /**
   * A button asked to send the form (<submit>): where to, and as what. The
   * form never sends anything itself: InkLeaf asks the person what to do.
   */
  submit?: { target: string; format: string };
}

interface Script { code: string; lang: 'js' | 'formcalc'; runAt: string }

function scriptOf(el: XNode | undefined, defaultLang: 'js' | 'formcalc'): Script | null {
  const s = el?.children.find((c) => c.name === 'script');
  if (!s || !s.text.trim()) return null;
  const type = s.attrs.contentType ?? '';
  const lang = /javascript/i.test(type) ? 'js' : /formcalc/i.test(type) ? 'formcalc' : defaultLang;
  return { code: s.text, lang, runAt: s.attrs.runAt ?? 'client' };
}

/** Top-level names a script object declares (its vars and functions), to make them its members. */
export function topLevelNames(code: string): string[] {
  const names = new Set<string>();
  let depth = 0;
  let i = 0;
  let prev = '';
  const n = code.length;
  const isId = (c: string) => /[A-Za-z0-9_$]/.test(c);
  while (i < n) {
    const c = code[i];
    if (c === '/' && code[i + 1] === '/') { while (i < n && code[i] !== '\n') i++; continue; }
    if (c === '/' && code[i + 1] === '*') { const e = code.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === '"' || c === "'" || c === '`') {
      i++;
      while (i < n && code[i] !== c) { if (code[i] === '\\') i++; i++; }
      i++;
      prev = 'x';
      continue;
    }
    if (c === '/' && /[(,=:[!&|?{};+\-*%<>~^]$|^$/.test(prev)) {
      // a regular expression
      i++;
      let inClass = false;
      while (i < n && (code[i] !== '/' || inClass)) {
        if (code[i] === '\\') i++;
        else if (code[i] === '[') inClass = true;
        else if (code[i] === ']') inClass = false;
        i++;
      }
      i++;
      while (i < n && /[a-z]/.test(code[i])) i++;
      prev = 'x';
      continue;
    }
    if (c === '{' || c === '(' || c === '[') { depth++; prev = c; i++; continue; }
    if (c === '}' || c === ')' || c === ']') { depth--; prev = c; i++; continue; }
    if (isId(c)) {
      let j = i;
      while (j < n && isId(code[j])) j++;
      const word = code.slice(i, j);
      if (depth === 0 && (word === 'function' || word === 'var' || word === 'let' || word === 'const')) {
        // the declared name(s)
        let k = j;
        while (k < n && /\s/.test(code[k])) k++;
        if (word === 'function') {
          let e = k;
          while (e < n && isId(code[e])) e++;
          if (e > k) names.add(code.slice(k, e));
        } else {
          // var a = 1, b, c = f(x, y);  — names after the keyword and after top-level commas
          let local = 0;
          let expectName = true;
          while (k < n) {
            const ch = code[k];
            if (expectName && isId(ch)) {
              let e = k;
              while (e < n && isId(code[e])) e++;
              names.add(code.slice(k, e));
              k = e;
              expectName = false;
              continue;
            }
            if (ch === '"' || ch === "'") { const q = ch; k++; while (k < n && code[k] !== q) { if (code[k] === '\\') k++; k++; } k++; continue; }
            if (ch === '(' || ch === '[' || ch === '{') local++;
            else if (ch === ')' || ch === ']' || ch === '}') local--;
            else if (ch === ',' && local === 0) expectName = true;
            else if ((ch === ';' || ch === '\n') && local === 0 && !expectName) break;
            k++;
          }
          i = k;
          prev = 'x';
          continue;
        }
      }
      i = j;
      prev = word;
      continue;
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return [...names].filter((x) => /^[A-Za-z_$][\w$]*$/.test(x));
}

// The script runner: `with` puts the form's names in scope; direct eval keeps a
// script's last value (what validate and calculate scripts give back).
// eslint-disable-next-line no-new-func
const runWith = new Function('__inkleafScope', '__inkleafCode', 'with (__inkleafScope) { return eval(__inkleafCode); }') as (this: unknown, scope: object, code: string) => unknown;

const JS_GLOBALS = new Set(['undefined', 'NaN', 'Infinity', 'Math', 'Date', 'String', 'Number', 'Boolean', 'Array', 'Object', 'RegExp', 'JSON', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'eval', 'arguments', 'this', 'Function', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'escape', 'unescape', 'Symbol', 'Map', 'Set', 'Promise']);

export interface EngineInput {
  template: string;
  datasets: string;
  config?: string;
  /** Which pages each node is on, from the layout: path key → page (0-based). */
  pageCount: number;
}

export interface Host {
  /** Asks the person (message boxes); returns what they picked. */
  ask(json: string): string;
  log(text: string): void;
}

export class Engine {
  form!: Form;
  ctx!: SomContext;
  private datasetsRoot!: XNode;
  private templateRoot!: XNode;
  private defaultLang: 'js' | 'formcalc' = 'formcalc';
  private snapshot = new Map<number, NodeState>();
  private structure = false;
  private focus: number | undefined;
  private problems: Update['problems'] = [];
  private errors: string[] = [];
  private scopes = new WeakMap<FormNode, object>();
  private event: Record<string, unknown> = {};
  private pageCount = 1;
  private currentPage = 0;
  private pages = new Map<number, number>();
  private calculating = false;
  /** Values the person typed into fields that also calculate themselves. */
  private overridden = new Set<FormNode>();
  /** Worked out once, until rows come or go: each node's path, and the nodes to report on or calculate. */
  private paths = new Map<FormNode, [string, number][]>();
  private reported: FormNode[] | null = null;
  private calculated: FormNode[] | null = null;
  private byUid = new Map<number, FormNode>();

  private refresh() {
    this.paths.clear();
    this.byUid.clear();
    this.reported = [];
    this.calculated = [];
    for (const n of this.form.root.walk()) {
      this.byUid.set(n.uid, n);
      if (scriptOf(n.prop('calculate'), this.defaultLang)) this.calculated.push(n);
      if (n.className === 'pageSet' || n.className === 'pageArea' || n.className === 'contentArea') continue;
      if (n.parent?.className === 'exclGroup') continue;
      this.reported.push(n);
    }
    for (const n of this.reported) this.paths.set(n, pathOf(n));
  }
  readonly rt: Runtime;

  constructor(private host: Host) {
    const engine = this;
    this.rt = {
      get ctx() { return engine.ctx; },
      ask: (kind, payload) => this.host.ask(JSON.stringify({ kind, ...payload })),
      notify: (m) => { if (m.type === 'structure') this.structure = true; },
      runEvent: (node, activity) => this.runEvents(node, activity),
      calculate: (node) => this.calculateAll(node),
      validate: (node) => this.validateTree(node ?? this.form.root, true),
      initialize: (node) => { for (const n of (node ?? this.form.root).walk()) this.runEvents(n, 'initialize'); },
      addInstance: (after, _merge, at) => {
        const siblings = after.siblings();
        const occurMax = Number(after.tpl.children.find((c) => c.name === 'occur')?.attrs.max ?? 1);
        if (occurMax >= 0 && siblings.length >= occurMax) return null;
        const anchor = at !== undefined && siblings[at - 1] ? siblings[at - 1] : after;
        const n = this.form.addInstance(anchor);
        this.structure = true;
        for (const x of n.walk()) this.runEvents(x, 'initialize');
        return n;
      },
      removeInstance: (first, index) => {
        const list = first.siblings();
        const min = Number(first.tpl.children.find((c) => c.name === 'occur')?.attrs.min ?? 1);
        if (list.length <= min || !list[index]) return;
        this.form.removeInstance(list[index]);
        this.structure = true;
      },
      resetData: (nodes) => this.resetData(nodes),
      get event() { return engine.event; },
      layout: {
        get pageCount() { return engine.pageCount; },
        pageOf: (node) => engine.pageOf(node),
        get currentPage() { return engine.currentPage; },
      },
      valueChanged: (node) => {
        // fields sharing the data follow by themselves (they read it); nothing to copy
        void node;
      },
      log: (text) => this.host.log(text),
    };
    scriptObjects.find = (n, name) => this.findScriptObject(n, name);
  }

  // --- loading -----------------------------------------------------------------

  load(input: EngineInput): NodeState[] {
    const template = rootElement(parseXml(input.template));
    if (!template) throw new Error('The form has no template');
    this.templateRoot = template;
    const datasetsDoc = parseXml(input.datasets || '<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data/></xfa:datasets>');
    this.datasetsRoot = rootElement(datasetsDoc) ?? datasetsDoc;
    let data = child(this.datasetsRoot, 'data');
    if (!data) {
      data = { tag: 'xfa:data', name: 'data', attrs: {}, children: [], text: '', parent: this.datasetsRoot };
      this.datasetsRoot.children.unshift(data);
    }
    // the config says which language scripts are in when they don't say
    if (input.config && /<scripting[\s\S]*?<currentScriptLanguage>\s*javascript/i.test(input.config)) this.defaultLang = 'js';
    this.form = merge(template, data);
    this.ctx = { form: this.form, datasets: this.datasetsRoot };
    this.pageCount = input.pageCount;
    this.bindItems();
    return this.states();
  }

  /**
   * Choice lists filled from the data (<bindItems ref="…" labelRef="$" valueRef="lic">),
   * as lists of countries or relationships kept in the form's data.
   */
  private bindItems() {
    for (const n of this.form.root.walk()) {
      const b = n.prop('bindItems');
      if (!b?.attrs.ref) continue;
      const rows = resolve(this.ctx, b.attrs.ref, n).filter((x): x is XNode => !(x instanceof FormNode));
      const pick = (row: XNode, ref: string | undefined) => {
        if (!ref || ref === '$') return row.text;
        const name = ref.replace(/^\$\./, '');
        return row.attrs[name] ?? row.children.find((c) => c.name === name)?.text ?? '';
      };
      setChoiceItems(n, rows.map((r) => pick(r, b.attrs.labelRef)), rows.map((r) => pick(r, b.attrs.valueRef ?? b.attrs.labelRef)));
    }
  }

  /** Pages for each container, from what's on screen (uid → page). */
  setPages(pages: Record<string, number>, count: number) {
    this.pages = new Map(Object.entries(pages).map(([k, v]) => [Number(k), v]));
    this.pageCount = count;
  }

  private pageOf(node: FormNode): number {
    for (let n: FormNode | null = node; n; n = n.parent) {
      const p = this.pages.get(n.uid);
      if (p !== undefined) return p;
    }
    return 0;
  }

  /** Everything InkLeaf's screen needs to know about, with each node's state now. */
  states(): NodeState[] {
    this.refresh();
    const out: NodeState[] = [];
    for (const n of this.reported!) {
      const s = this.stateOf(n);
      this.snapshot.set(n.uid, s);
      out.push(s);
    }
    return out;
  }

  private stateOf(n: FormNode): NodeState {
    const field = n.className === 'field' || n.className === 'exclGroup';
    const raw = field ? rawValue(n) : null;
    const s: NodeState = {
      uid: n.uid,
      className: n.className,
      path: this.paths.get(n) ?? pathOf(n),
      value: valueText(raw),
      formatted: field && (n.prop('format') || uiType(n) === 'choiceList') ? formattedValue(n) : (valueText(raw) ?? ''),
      presence: n.presence(),
      access: n.attr('access') ?? 'open',
      mandatory: field ? mandatory(n) : 'disabled',
    };
    if (field && uiType(n) === 'choiceList') s.items = choiceItems(n);
    if (field && uiType(n) === 'barcode') s.barcode = barcodeSpec(n);
    if (field && uiType(n) === 'signature') s.signature = true;
    if (field && uiType(n) === 'textEdit' && !n.attr('h')) s.grows = true;
    if (field && uiType(n) === 'numericEdit') s.numeric = true;
    const hAlign = field ? n.prop('para')?.attrs.hAlign : undefined;
    if (hAlign === 'center' || hAlign === 'right' || hAlign === 'justify') s.align = hAlign;
    const print = printView(n.attr('relevant'));
    if (print) s.print = print;
    const fill = n.prop('border')?.children.find((c) => c.name === 'fill')?.children.find((c) => c.name === 'color')?.attrs.value;
    if (fill) s.fill = fill;
    return s;
  }

  /** What changed since the last report. */
  private collect(): Update {
    if (this.structure || !this.reported) this.refresh();
    const nodes: Partial<NodeState>[] = [];
    for (const n of this.reported!) {
      const now = this.stateOf(n);
      const before = this.snapshot.get(n.uid);
      this.snapshot.set(n.uid, now);
      if (!before) { nodes.push(now); continue; }
      const diff: Partial<NodeState> = {};
      let changed = false;
      for (const key of ['value', 'formatted', 'presence', 'access', 'mandatory', 'fill', 'print'] as const) {
        if (before[key] !== now[key]) { (diff as Record<string, unknown>)[key] = now[key] ?? null; changed = true; }
      }
      if (JSON.stringify(before.items) !== JSON.stringify(now.items)) { diff.items = now.items; changed = true; }
      if (changed) nodes.push({ uid: n.uid, path: now.path, ...diff });
    }
    const update: Update = { nodes, structure: this.structure, problems: this.problems, errors: this.errors };
    if (this.focus !== undefined) update.focus = this.focus;
    if (this.submitting) update.submit = this.submitting;
    this.submitting = undefined;
    this.structure = false;
    this.focus = undefined;
    this.problems = [];
    this.errors = [];
    return update;
  }

  // --- what the person does ------------------------------------------------------

  /** Opening: initialize, calculate, then the ready events. */
  ready(): Update {
    for (const n of this.form.root.walk()) this.runEvents(n, 'initialize');
    this.calculateAll();
    for (const n of this.form.root.walk()) this.runEvents(n, 'ready');
    for (const n of this.form.root.walk()) this.runEvents(n, 'docReady');
    this.calculateAll();
    return this.collect();
  }

  enter(uid: number): Update {
    const n = this.find(uid);
    if (n) this.runEvents(n, 'enter', { target: formObject(this.rt, n) });
    return this.collect();
  }

  /** Typing: the change event sees the text as it would be. */
  change(uid: number, newText: string, prevText: string): Update {
    const n = this.find(uid);
    if (n) this.runEvents(n, 'change', { newText, prevText, change: newText, fullText: newText, target: formObject(this.rt, n) });
    return this.collect();
  }

  /** The person finished with a field: its value goes in, then exit, sums and checks. */
  commit(uid: number, value: string | null): Update {
    const n = this.find(uid);
    if (!n) return this.collect();
    if (valueText(rawValue(n)) !== value) {
      // a pick from a list: its change event first, as in Acrobat, with the
      // words picked in xfa.event.newText (the value isn't set yet). Forms
      // use it to fill one list from another, a country's states, say
      if (uiType(n) === 'choiceList') {
        const { display, save } = choiceItems(n);
        const i = value === null ? -1 : save.indexOf(value);
        const newText = value === null ? '' : i >= 0 ? (display[i] ?? value) : value;
        this.runEvents(n, 'change', { target: formObject(this.rt, n), newText, prevText: formattedValue(n), change: newText });
      }
      setRawValue(this.rt, n, value);
      if (scriptOf(n.prop('calculate'), this.defaultLang)) this.overridden.add(n);
      this.calculateAll();
    }
    this.runEvents(n, 'exit', { target: formObject(this.rt, n) });
    this.calculateAll();
    this.validateOne(n, false);
    return this.collect();
  }

  click(uid: number, value?: string | null): Update {
    const n = this.find(uid);
    if (!n) return this.collect();
    if (value !== undefined) {
      const group = n.parent?.className === 'exclGroup' ? n.parent : n;
      if (valueText(rawValue(group)) !== value) setRawValue(this.rt, group, value);
      this.runEvents(n, 'change', { target: formObject(this.rt, n), newText: value ?? '' });
      if (group !== n) this.runEvents(group, 'change', { target: formObject(this.rt, group) });
    }
    this.runEvents(n, 'click', { target: formObject(this.rt, n) });
    if (n.parent?.className === 'exclGroup') this.runEvents(n.parent, 'click', { target: formObject(this.rt, n.parent) });
    this.calculateAll();
    return this.collect();
  }

  exit(uid: number): Update {
    const n = this.find(uid);
    if (n) this.runEvents(n, 'exit', { target: formObject(this.rt, n) });
    return this.collect();
  }

  /** Before saving or printing: the form's own preSave / prePrint scripts. */
  before(activity: 'preSave' | 'prePrint' | 'postSave' | 'postPrint'): Update {
    for (const n of this.form.root.walk()) this.runEvents(n, activity);
    return this.collect();
  }

  /** Every check in the form, as a Validate button does. */
  validateAll(): Update {
    this.validateTree(this.form.root, true);
    return this.collect();
  }

  /**
   * The template with what scripts have shown since it was laid out marked
   * visible: pdf.js leaves hidden parts out of the page altogether, so a part
   * a script shows needs laying out again. For showing only: the file keeps
   * its own template when saved.
   */
  displayTemplate(): string {
    const changed: [XNode, string | undefined, string?][] = [];
    const swapped: [XNode, XNode[]][] = [];
    const instances = new Map<XNode, number>();
    for (const n of this.form.root.walk()) instances.set(n.tpl, (instances.get(n.tpl) ?? 0) + 1);
    for (const n of this.form.root.walk()) {
      const was = n.tpl.attrs.presence;
      const now = n.presence();
      if (now === 'visible' && (was === 'hidden' || was === 'invisible' || was === 'inactive')) {
        changed.push([n.tpl, was]);
        n.tpl.attrs.presence = 'visible';
      } else if (now !== 'visible' && now !== (was ?? 'visible') && instances.get(n.tpl) === 1) {
        // hidden by a script: left out of the new layout, so what comes
        // after it moves up (or, "invisible", kept blank in its place)
        changed.push([n.tpl, was]);
        n.tpl.attrs.presence = now;
      }
      // what scripts set that the template says otherwise: paper or screen
      // only, and locked or open (rows of a repeat share one template)
      if (instances.get(n.tpl) === 1) {
        for (const key of ['relevant', 'access'] as const) {
          const now = n.attr(key);
          const was = n.tpl.attrs[key];
          if (now !== undefined && now !== was) {
            changed.push([n.tpl, was, key]);
            n.tpl.attrs[key] = now;
          }
        }
      }
      // a value a script gave a field that isn't kept in the data (a barcode,
      // a "validated" flag): the new layout starts from the template, so the
      // value goes in there for it, or it would be lost. Only for fields that
      // appear once: rows of a repeat share one template.
      const value = n.prop('value');
      if (n.className === 'field' && !n.data && value && n.parent?.className !== 'exclGroup' && instances.get(n.tpl) === 1) {
        const at = n.tpl.children.findIndex((c) => c.name === 'value');
        const before = at >= 0 ? serialize(n.tpl.children[at]).join('') : '';
        if (serialize(value).join('') !== before) {
          swapped.push([n.tpl, n.tpl.children]);
          const copy = clone(value, n.tpl);
          n.tpl.children = at >= 0 ? n.tpl.children.map((c, i) => (i === at ? copy : c)) : [...n.tpl.children, copy];
        }
      }
    }
    try {
      return serialize(this.templateRoot).join('');
    } finally {
      for (const [tpl, was, key = 'presence'] of changed) {
        if (was === undefined) delete tpl.attrs[key];
        else tpl.attrs[key] = was;
      }
      for (const [tpl, children] of swapped) tpl.children = children;
    }
  }

  /** The data now, as a datasets packet. */
  datasets(): string {
    return serialize(this.datasetsRoot).join('');
  }

  private find(uid: number): FormNode | null {
    if (!this.reported) this.refresh();
    return this.byUid.get(uid) ?? null;
  }

  // --- events ----------------------------------------------------------------------

  /** A send the form's button asked for, passed on with the next update. */
  private submitting?: { target: string; format: string };

  private runEvents(n: FormNode, activity: string, event: Record<string, unknown> = {}) {
    for (const e of n.props.children) {
      if (e.name !== 'event' || e.attrs.activity !== activity) continue;
      const submit = e.children.find((c) => c.name === 'submit');
      if (submit) this.submitting = { target: (submit.attrs.target ?? '').trim(), format: submit.attrs.format ?? 'xdp' };
      const script = scriptOf(e, this.defaultLang);
      if (!script || script.runAt === 'server') continue;
      const before = this.event;
      this.event = { name: activity, ...event };
      try {
        this.runScript(n, script);
      } catch (err) {
        this.errors.push(`${n.somExpression} ${activity}: ${messageOf(err)}`);
      } finally {
        this.event = before;
      }
    }
  }

  private runScript(n: FormNode, script: Script): unknown {
    if (script.lang === 'formcalc') {
      return new FormCalc(this.formCalcHost(n)).run(script.code);
    }
    return runWith.call(formObject(this.rt, n), this.scopeOf(n), script.code);
  }

  /** Runs every calculate script until the values settle (sums of sums need a few rounds). */
  private calculateAll(only?: FormNode) {
    if (this.calculating) return;
    this.calculating = true;
    try {
      if (!this.calculated || this.structure) this.refresh();
      const nodes = only ? [only] : this.calculated!;
      for (let round = 0; round < 4; round++) {
        let changed = false;
        for (const n of nodes) {
          const script = scriptOf(n.prop('calculate'), this.defaultLang);
          if (!script || script.runAt === 'server' || this.overridden.has(n)) continue;
          let result: unknown;
          this.event = { name: 'calculate', target: formObject(this.rt, n) };
          try {
            result = this.runScript(n, script);
          } catch (err) {
            this.errors.push(`${n.somExpression} calculate: ${messageOf(err)}`);
            continue;
          }
          if (result === undefined || n.className !== 'field' && n.className !== 'exclGroup') continue;
          const next = valueText(unwrap(result) ? rawValue(unwrap(result)!) : result as FcValue);
          if (valueText(rawValue(n)) !== (next === '' ? null : next)) {
            setRawValue(this.rt, n, next);
            changed = true;
          }
        }
        if (!changed) break;
      }
    } finally {
      this.calculating = false;
      this.event = {};
    }
  }

  // --- validation -----------------------------------------------------------------

  /** All checks below `root`. True when everything passed. */
  private validateTree(root: FormNode, report: boolean): boolean {
    let ok = true;
    for (const n of root.walk()) {
      if (n.parent?.className === 'exclGroup') continue;
      if (!this.validateOne(n, report)) ok = false;
    }
    return ok;
  }

  /** One container's checks: required, picture, then its validate script. */
  private validateOne(n: FormNode, report: boolean): boolean {
    if (n.presence() !== 'visible') return true;
    const isField = n.className === 'field' || n.className === 'exclGroup';
    const v = n.prop('validate');
    const fail = (kind: 'nullTest' | 'formatTest' | 'scriptTest', fallback: string) => {
      const severity = (v?.attrs[kind] ?? (kind === 'scriptTest' ? 'error' : 'disabled')) === 'warning' ? 'warning' : 'error';
      this.problems.push({ uid: n.uid, message: validateMessage(n, kind) ?? fallback, severity });
      return false;
    };
    if (isField && mandatory(n) !== 'disabled' && rawValue(n) === null && report) {
      return fail('nullTest', 'This field is required.');
    }
    const script = scriptOf(v, this.defaultLang);
    if (script && rawValue(n) !== null || script && !isField) {
      let result: unknown;
      this.event = { name: 'validate', target: formObject(this.rt, n) };
      try {
        result = this.runScript(n, script!);
      } catch (err) {
        this.errors.push(`${n.somExpression} validate: ${messageOf(err)}`);
        return true;
      } finally {
        this.event = {};
      }
      const passed = !(result === false || result === 0 || result === '0');
      if (!passed) return fail('scriptTest', 'The value isn’t valid.');
    }
    return true;
  }

  private resetData(nodes: FormNode[] | null) {
    const targets = nodes ?? [this.form.root];
    for (const t of targets) {
      for (const n of t.walk()) {
        if (n.className !== 'field' && n.className !== 'exclGroup') continue;
        const tplValue = n.tpl.children.find((c) => c.name === 'value')?.children[0];
        setRawValue(this.rt, n, tplValue?.text || null);
        this.overridden.delete(n);
      }
    }
  }

  // --- script scope ----------------------------------------------------------------

  /** The names a script in `n` can use without saying where they are. */
  private scopeOf(n: FormNode): object {
    const known = this.scopes.get(n);
    if (known) return known;
    const cache = new Map<string, unknown>();
    const lookup = (key: string): unknown => {
      if (cache.has(key)) return cache.get(key);
      let found: unknown;
      if (key === 'xfa') found = this.xfaObject();
      else if (key === 'event') found = this.eventObject();
      else if (key === 'app') found = this.appObject();
      else if (key === 'console') found = this.consoleObject();
      else if (key === 'util') found = this.findScriptObject(n, 'util') ?? this.utilObject();
      else {
        const script = this.findScriptObject(n, key);
        if (script !== undefined) found = script;
        else if (key.startsWith('_') && key.length > 1) {
          const first = resolve(this.ctx, key.slice(1), n)[0];
          if (first instanceof FormNode) found = managerObject(this.rt, first);
        } else {
          const hit = resolve(this.ctx, key, n)[0];
          if (hit) found = wrap(this.rt, hit);
        }
      }
      // names found in the form don't move while scripts run, unless rows come and go
      if (found !== undefined && !this.structure) cache.set(key, found);
      return found;
    };
    const proxy = new Proxy(Object.create(null), {
      has: (_t, key) => {
        if (typeof key !== 'string' || key.startsWith('__inkleaf') || JS_GLOBALS.has(key)) return false;
        if (key === 'xfa' || key === 'event' || key === 'app' || key === 'util' || key === 'console') return true;
        return lookup(key) !== undefined;
      },
      get: (_t, key) => (typeof key === 'string' ? lookup(key) : undefined),
      set: (_t, key, value) => {
        (globalThis as Record<string, unknown>)[key as string] = value;
        return true;
      },
    });
    this.scopes.set(n, proxy);
    return proxy;
  }

  /** A script object (<variables><script name=…>) visible from `n`, made the first time it's used. */
  private findScriptObject(n: FormNode, name: string): unknown {
    for (let p: FormNode | null = n; p; p = p.parent) {
      if (p.scriptObjects.has(name)) return p.scriptObjects.get(name);
      const vars = p.prop('variables');
      const s = vars?.children.find((c) => c.attrs.name === name);
      if (!s) continue;
      // form variables that hold a value (<text name="flag">), read and set through .value
      if (s.name !== 'script') return propObject(this.rt, p, s);
      const code = s.text;
      const names = topLevelNames(code);
      const exports = `return {${names.map((x) => `get ${x}() { return ${x}; }, set ${x}(v) { ${x} = v; }`).join(', ')}};`;
      // the script node itself answers for what the script doesn't declare (.value is its text)
      const node = propObject(this.rt, p, s) as Record<string, unknown>;
      const members: Record<string, unknown> = {};
      const obj = new Proxy(members, {
        get: (t, key) => (typeof key === 'string' && key in t ? t[key] : node[key as string]),
        set: (t, key, value) => { (t as Record<string | symbol, unknown>)[key] = value; return true; },
        has: (t, key) => key in t,
      });
      p.scriptObjects.set(name, obj); // while it's being made, a script that names it gets this one
      try {
        // eslint-disable-next-line no-new-func
        const make = new Function('__inkleafScope', `with (__inkleafScope) { ${code}\n;${exports} }`);
        Object.defineProperties(members, Object.getOwnPropertyDescriptors(make.call(formObject(this.rt, p), this.scopeOf(p))));
      } catch (err) {
        // not JavaScript after all (some forms keep XML in a script): just the node
        if (!/^\s*</.test(code)) this.errors.push(`script object ${name}: ${messageOf(err)}`);
      }
      return obj;
    }
    return undefined;
  }

  // --- xfa, xfa.host, xfa.event, xfa.layout, app ------------------------------------

  private xfaCache: object | null = null;
  private xfaObject(): object {
    if (this.xfaCache) return this.xfaCache;
    const engine = this;
    const formRoot = {
      get [this.form.root.name || 'form1']() { return formObject(engine.rt, engine.form.root); },
      recalculate: () => this.calculateAll(),
      execCalculate: () => this.calculateAll(),
      execValidate: () => this.validateTree(this.form.root, true),
      execInitialize: () => { for (const n of this.form.root.walk()) this.runEvents(n, 'initialize'); },
      remerge: () => undefined,
      get nodes() { return listObject([formObject(engine.rt, engine.form.root)]); },
      // a new, loose element (a fill, an edge) for a script to put somewhere with nodes.append
      createNode: (className: unknown, name?: unknown) => {
        const el = element(String(className), name ? { name: String(name) } : {});
        return propObject(engine.rt, engine.form.root, el);
      },
      resolveNode: (som: string) => { const r = resolve(this.ctx, som, null)[0]; return r ? wrap(this.rt, r) : null; },
      resolveNodes: (som: string) => listObject(resolve(this.ctx, som, null).map((r) => wrap(this.rt, r))),
      className: 'form',
    };
    const datasets = dataObject(this.rt, this.datasetsRoot);
    this.xfaCache = {
      form: formRoot,
      get datasets() { return datasets; },
      get record() { return dataObject(engine.rt, engine.form.record); },
      host: this.hostObject(),
      get event() { return engine.eventObject(); },
      layout: this.layoutObject(),
      resolveNode: (som: string) => { const r = resolve(this.ctx, String(som), null)[0]; return r ? wrap(this.rt, r) : null; },
      resolveNodes: (som: string) => listObject(resolve(this.ctx, String(som), null).map((r) => wrap(this.rt, r))),
      className: 'xfa',
      log: { message: (_level: unknown, text: unknown) => this.host.log(String(text)), setMode: () => undefined },
      template: {},
      config: {},
    };
    return this.xfaCache;
  }

  private hostObject(): object {
    const engine = this;
    return {
      name: 'Acrobat',
      appType: 'Exchange-Pro',
      variation: 'Full',
      version: '11.0',
      platform: 'WIN',
      language: 'en_US',
      title: '',
      validationsEnabled: 1,
      calculationsEnabled: 1,
      get numPages() { return engine.pageCount; },
      get currentPage() { return engine.currentPage; },
      set currentPage(p: number) { engine.currentPage = Number(p); },
      messageBox: (message: unknown, title?: unknown, icon?: unknown, buttons?: unknown) =>
        Number(this.rt.ask('message', { message: String(message ?? ''), title: String(title ?? ''), icon: Number(icon ?? 0), buttons: Number(buttons ?? 0) })) || 1,
      response: (question: unknown, title?: unknown, value?: unknown, password?: unknown) => {
        const answer = this.rt.ask('response', { message: String(question ?? ''), title: String(title ?? ''), value: String(value ?? ''), password: !!password });
        return answer === '\u0000' ? null : answer;
      },
      setFocus: (target: unknown) => {
        const node = typeof target === 'string' ? resolve(this.ctx, target, null)[0] : unwrap(target);
        if (node instanceof FormNode) this.focus = node.uid;
      },
      getFocus: () => null,
      resetData: (...soms: unknown[]) => {
        const list = soms.flatMap((s) => String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean));
        this.resetData(list.length ? list.flatMap((s) => resolve(this.ctx, s, null)).filter((x): x is FormNode => x instanceof FormNode) : null);
      },
      beep: () => undefined,
      // a form can't send anything anywhere, print by itself or reach files
      gotoURL: () => undefined,
      print: () => undefined,
      exportData: () => undefined,
      importData: () => undefined,
      openList: () => undefined,
      pageUp: () => { this.currentPage = Math.max(0, this.currentPage - 1); },
      pageDown: () => { this.currentPage = Math.min(this.pageCount - 1, this.currentPage + 1); },
      className: 'hostPseudoModel',
    };
  }

  private eventObject(): object {
    const e = this.event;
    return new Proxy(e, {
      get: (t, key) => {
        if (key === 'target') return t.target ?? null;
        if (typeof key === 'string' && key in t) return t[key];
        if (key === 'newText' || key === 'prevText' || key === 'change' || key === 'fullText') return '';
        if (key === 'selStart' || key === 'selEnd' || key === 'commitKey' || key === 'modifier' || key === 'shift' || key === 'keyDown') return 0;
        return undefined;
      },
      set: (t, key, value) => { (t as Record<string | symbol, unknown>)[key] = value; return true; },
    });
  }

  private layoutObject(): object {
    const engine = this;
    const nodeOf = (x: unknown) => unwrap(x) ?? (typeof x === 'string' ? resolve(this.ctx, x, null)[0] : null);
    return {
      pageCount: () => engine.pageCount,
      absPageCount: () => engine.pageCount,
      page: (x: unknown) => { const n = nodeOf(x); return n instanceof FormNode ? engine.pageOf(n) + 1 : -1; },
      absPage: (x: unknown) => { const n = nodeOf(x); return n instanceof FormNode ? engine.pageOf(n) : -1; },
      pageSpan: () => 1,
      relayout: () => { engine.structure = true; },
      h: (x: unknown) => sizeOf(nodeOf(x), 'h'),
      w: (x: unknown) => sizeOf(nodeOf(x), 'w'),
      x: (x: unknown) => sizeOf(nodeOf(x), 'x'),
      y: (x: unknown) => sizeOf(nodeOf(x), 'y'),
      ready: true,
      className: 'layoutPseudoModel',
    };
  }

  private appObject(): object {
    return {
      alert: (message: unknown, icon?: unknown, buttons?: unknown, title?: unknown) => {
        const m = message && typeof message === 'object' ? message as Record<string, unknown> : { cMsg: message, nIcon: icon, nType: buttons, cTitle: title };
        return Number(this.rt.ask('message', { message: String(m.cMsg ?? ''), title: String(m.cTitle ?? ''), icon: Number(m.nIcon ?? 0), buttons: Number(m.nType ?? 0) })) || 1;
      },
      beep: () => undefined,
      viewerType: 'Exchange-Pro',
      viewerVersion: 11,
      viewerVariation: 'Full',
      platform: 'WIN',
      language: 'ENU',
      runtimeHighlight: true,
      calculate: true,
      formsVersion: 11,
      execMenuItem: () => undefined,
      launchURL: () => undefined,
      mailMsg: () => undefined,
    };
  }

  /** Acrobat's JavaScript console: what scripts print goes to the log, nothing is shown. */
  private consoleObject(): object {
    return {
      println: (text: unknown) => this.host.log(String(text)),
      show: () => undefined,
      hide: () => undefined,
      clear: () => undefined,
    };
  }

  /** Acrobat's own `util`, for forms that don't bring their own. */
  private utilObject(): object {
    return {
      printd: (format: unknown, date: unknown) => {
        const d = date instanceof Date ? date : new Date(String(date));
        if (Number.isNaN(d.getTime())) return '';
        const f = String(format).replace(/yyyy/g, 'YYYY').replace(/dd/g, 'DD').replace(/mmmm/g, 'MMMM').replace(/mmm/g, 'MMM').replace(/mm/g, 'MM');
        return formatDate(dateToNum(d.getFullYear(), d.getMonth() + 1, d.getDate()), f) || formatTime(d.getHours() * 3_600_000, f);
      },
      printf: (format: unknown, ...args: unknown[]) => {
        let i = 0;
        return String(format).replace(/%(\d*)\.?(\d*)([dsfx%])/g, (_m, _w, prec, kind) => {
          if (kind === '%') return '%';
          const v = args[i++];
          if (kind === 'd') return String(Math.trunc(Number(v)));
          if (kind === 'f') return Number(v).toFixed(prec ? Number(prec) : 6);
          if (kind === 'x') return Math.trunc(Number(v)).toString(16);
          return String(v);
        });
      },
      scand: (_format: unknown, text: unknown) => { const d = new Date(String(text)); return Number.isNaN(d.getTime()) ? null : d; },
    };
  }

  // --- FormCalc ---------------------------------------------------------------------

  /** FormCalc reaches the form through the same objects JavaScript uses. */
  private formCalcHost(self: FormNode): FcHost {
    const engine = this;
    const valueOf = (x: unknown): FcValue => {
      if (x === null || x === undefined) return null;
      const node = unwrap(x);
      if (node) return rawValue(node);
      if (typeof x === 'object') {
        const v = (x as { value?: unknown }).value;
        return v === undefined ? null : (valueText(v) ?? null);
      }
      return typeof x === 'number' || typeof x === 'string' ? x : valueText(x);
    };
    /** The objects a path reaches; the last step's call isn't made here. */
    const walk = (steps: FcStep[]): unknown[] => {
      let current: unknown[] = [];
      steps.forEach((step, i) => {
        const name = step.name;
        if (i === 0) {
          if (name === '$') current = [formObject(engine.rt, self)];
          else if (name === '$form') current = [engine.xfaObject() && (engine.xfaObject() as Record<string, unknown>).form];
          else if (name === '$data') current = [dataObject(engine.rt, engine.form.data)];
          else if (name === '$record') current = [dataObject(engine.rt, engine.form.record)];
          else if (name === '$host') current = [(engine.xfaObject() as Record<string, unknown>).host];
          else if (name === '$event') current = [engine.eventObject()];
          else if (name === '$layout') current = [(engine.xfaObject() as Record<string, unknown>).layout];
          else if (name === 'xfa') current = [engine.xfaObject()];
          else if (name.startsWith('!')) current = [(dataObject(engine.rt, engine.datasetsRoot) as Record<string, unknown>)[name.slice(1)]];
          else {
            const som = `${name}${step.index === 'all' ? '[*]' : step.index !== undefined ? `[${step.index}]` : ''}`;
            const hits = resolve(engine.ctx, som, self);
            current = hits.length ? hits.map((h) => wrap(engine.rt, h)) : [engine.scopeLookup(self, name)];
            if (step.args) current = current.map((c) => c);
          }
          return;
        }
        const next: unknown[] = [];
        for (const obj of current) {
          if (obj === null || obj === undefined) continue;
          const node = unwrap(obj);
          if (node && !step.args) {
            const som = `${name}${step.index === 'all' ? '[*]' : step.index !== undefined ? `[${step.index}]` : ''}`;
            const hits = resolve(engine.ctx, som, node).filter((h) => !(h instanceof FormNode) || h.namedParent() === node || node.transparent);
            if (hits.length) { next.push(...hits.map((h) => wrap(engine.rt, h))); continue; }
          }
          if (i === steps.length - 1 && step.args) { next.push(obj); continue; }
          const v = (obj as Record<string, unknown>)[name];
          if (v !== undefined) next.push(v);
        }
        current = next;
      });
      return current;
    };
    return {
      get(steps) {
        const found = walk(steps);
        const values = found.map(valueOf);
        return steps.some((s) => s.index === 'all') ? values : (values[0] ?? null);
      },
      set(steps, value) {
        const last = steps[steps.length - 1];
        const found = walk(steps);
        const target = found[0];
        if (target && (unwrap(target) || (typeof target === 'object' && 'value' in (target as object)))) {
          const node = unwrap(target);
          if (node) setRawValue(engine.rt, node, value);
          else (target as Record<string, unknown>).value = value;
          return;
        }
        // a property: $.presence = "hidden"
        const parent = walk(steps.slice(0, -1))[0];
        if (parent && typeof parent === 'object') (parent as Record<string, unknown>)[last.name] = value;
      },
      call(steps) {
        const last = steps[steps.length - 1];
        const owner = walk(steps.slice(0, -1))[0] ?? (steps.length === 1 ? engine.scopeLookup(self, last.name) : null);
        const fn = owner && typeof owner === 'object' ? (owner as Record<string, unknown>)[last.name] : null;
        if (typeof fn !== 'function') throw new Error(`${last.name} isn’t something that can be called`);
        const result = (fn as (...a: unknown[]) => unknown).apply(owner, last.args ?? []);
        return valueOf(result);
      },
      exists(steps) {
        return walk(steps).some((x) => x !== undefined && x !== null);
      },
    };
  }

  scopeLookup(n: FormNode, key: string): unknown {
    return (this.scopeOf(n) as Record<string, unknown>)[key];
  }
}

function sizeOf(n: unknown, key: 'h' | 'w' | 'x' | 'y'): number {
  if (!(n instanceof FormNode)) return 0;
  const v = n.attr(key);
  if (!v) return 0;
  const m = /^(-?[\d.]+)\s*(in|mm|cm|pt)?$/.exec(v);
  if (!m) return 0;
  const num = Number(m[1]);
  return m[2] === 'mm' ? num / 25.4 : m[2] === 'cm' ? num / 2.54 : m[2] === 'pt' ? num / 72 : num;
}

/**
 * Whether something is for paper only or the screen only. `relevant` lists
 * views with + or - ("-print": everywhere but on paper; "+print": only on
 * paper); views other than print (simplex, duplex, a form's own) don't
 * change what's on screen or printed here.
 */
function printView(relevant: string | undefined): 'only' | 'never' | undefined {
  for (const token of (relevant ?? '').trim().split(/\s+/)) {
    if (token === '+print') return 'only';
    if (token === '-print') return 'never';
  }
  return undefined;
}

/** A measurement ("0.338mm", "2in", "10pt") in points; `fallback` when it's missing or unreadable. */
function points(v: string | undefined, fallback: number): number {
  const m = /^\s*(-?[\d.]+)\s*(in|mm|cm|pt|mp)?\s*$/.exec(v ?? '');
  if (!m) return fallback;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return fallback;
  const unit = m[2] ?? 'in';
  return unit === 'mm' ? num * 72 / 25.4 : unit === 'cm' ? num * 72 / 2.54 : unit === 'pt' ? num : unit === 'mp' ? num / 1000 : num * 72;
}

function barcodeSpec(n: FormNode): BarcodeSpec {
  const bc = n.prop('ui')!.children[0];
  const a = bc.attrs;
  const whole = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v.trim()) ? Number(v) : -1);
  const inset = n.prop('margin')?.attrs ?? {};
  const spec: BarcodeSpec = {
    type: a.type ?? '',
    moduleWidth: points(a.moduleWidth, points('0.25mm', 0)),
    moduleHeight: points(a.moduleHeight, points('5mm', 0)),
    errorCorrectionLevel: whole(a.errorCorrectionLevel),
    dataColumnCount: whole(a.dataColumnCount),
    dataRowCount: whole(a.dataRowCount),
    textLocation: a.textLocation ?? 'below',
    margin: [points(inset.topInset, 0), points(inset.rightInset, 0), points(inset.bottomInset, 0), points(inset.leftInset, 0)],
  };
  const caption = n.prop('caption');
  const text = caption?.children.find((c) => c.name === 'value')?.children.find((c) => c.name === 'text')?.text.trim();
  if (caption && text && caption.attrs.presence !== 'hidden' && caption.attrs.presence !== 'invisible') {
    const font = caption.children.find((c) => c.name === 'font') ?? n.prop('font');
    spec.caption = {
      text,
      placement: caption.attrs.placement ?? 'left',
      reserve: points(caption.attrs.reserve, -1),
      size: points(font?.attrs.size, 10),
    };
  }
  return spec;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Names and instance numbers from the top subform down, skipping nameless containers. */
export function pathOf(n: FormNode): [string, number][] {
  const out: [string, number][] = [];
  for (let x: FormNode | null = n; x; x = x.namedParent()) {
    if (x.transparent && x !== n) continue;
    if (x.parent?.className === 'pageArea' || x.className === 'pageArea') {
      out.unshift([x.name, x.index]);
      continue;
    }
    out.unshift([x.name || `#${x.className}`, x.index]);
  }
  return out;
}

