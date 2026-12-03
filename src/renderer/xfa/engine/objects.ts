// SPDX-License-Identifier: GPL-3.0-or-later
// The objects form scripts work with: fields, subforms and their properties,
// data nodes, instance managers, and xfa.host / xfa.event / xfa.layout.
//
// They're JavaScript proxies over the engine's model, so `this.rawValue`,
// `Part1.Total.presence = "hidden"` and `this.border.fill.color.value` read
// and change the model directly. The same objects serve FormCalc scripts.

import { formatDate, formatNumber, formatText, formatTime, guessKind, parseDate, parseNumber, parseText, literalText, parseTime, pictureFor } from '../pictures';
import { dataValue, defaultValue, FormNode, isGroup, setDataValue, type Value } from './model';
import { isFormNode, resolve, type SomContext } from './som';
import { element, parseXml, type XNode } from './xml';

/** What the objects need from the engine. */
export interface Runtime {
  ctx: SomContext;
  /** Asks the person something (xfa.host.messageBox, app.alert); returns the button number. */
  ask(kind: 'message' | 'response', payload: Record<string, unknown>): string;
  /** Things that happen on screen right away: focus, page changes. */
  notify(message: Record<string, unknown>): void;
  /** Runs one of a node's events (execEvent). */
  runEvent(node: FormNode, activity: string): void;
  calculate(node?: FormNode): void;
  validate(node?: FormNode): boolean;
  initialize(node?: FormNode): void;
  addInstance(manager: FormNode, merge: boolean, at?: number): FormNode | null;
  removeInstance(manager: FormNode, index: number): void;
  resetData(nodes: FormNode[] | null): void;
  /** The event being handled, for xfa.event. */
  event: Record<string, unknown>;
  /** What the layout knows: pages, and the page each node is on. */
  layout: { pageCount: number; pageOf: (node: FormNode) => number; currentPage: number };
  /** Called after a value changes, so data-bound twins and the screen follow. */
  valueChanged(node: FormNode): void;
  log(text: string): void;
}

// --- values -----------------------------------------------------------------------

const VALUE_TYPES = new Set(['text', 'integer', 'decimal', 'float', 'date', 'time', 'dateTime', 'boolean', 'exData', 'image']);

/** The kind of value a field holds (from its <value> element). */
export function valueType(n: FormNode): string {
  const v = n.prop('value');
  return v?.children.find((c) => VALUE_TYPES.has(c.name))?.name ?? (n.className === 'field' && uiType(n) === 'numericEdit' ? 'decimal' : 'text');
}

export function uiType(n: FormNode): string {
  const ui = n.prop('ui');
  return ui?.children[0]?.name ?? 'textEdit';
}

/** A field's raw value, typed: numbers for numeric fields, null when empty. */
export function rawValue(n: FormNode): Value {
  let text: string | null;
  if (n.data) text = dataValue(n.data);
  else if (n.className === 'exclGroup') text = groupValue(n);
  else text = localValue(n);
  if (text === null || text === '') return null;
  const type = valueType(n);
  if (type === 'integer' || type === 'decimal' || type === 'float') {
    const num = Number(text);
    return Number.isFinite(num) ? num : text;
  }
  return text;
}

function localValue(n: FormNode): string | null {
  const v = n.prop('value')?.children.find((c) => VALUE_TYPES.has(c.name));
  if (!v) return defaultValue(n);
  return v.raw ?? (v.text === '' ? null : v.text);
}

function groupValue(g: FormNode): string | null {
  for (const f of g.children) {
    const on = itemValues(f)[0];
    const v = localValue(f);
    if (on !== undefined && v === on) return on;
  }
  return null;
}

/** A value as text the way XFA stores it (numbers plainly, no exponent). */
export function valueText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return '';
    if (Number.isInteger(v)) return String(v);
    return String(Number(v.toPrecision(15)));
  }
  if (typeof v === 'boolean') return v ? '1' : '0';
  return String(v);
}

export function setRawValue(rt: Runtime, n: FormNode, value: unknown) {
  let text = valueText(value);
  if (text === '') text = null;
  if (n.className === 'exclGroup') {
    // pick the button whose "on" value it is; the others go off
    for (const f of n.children) {
      const [on, off] = itemValues(f);
      const v = f.ensure('value', valueTag(f));
      v.text = on !== undefined && on === text ? on : off ?? '';
    }
  }
  const type = valueType(n);
  if (text !== null && (type === 'integer') && /^-?\d+(\.\d+)?$/.test(text)) text = String(Math.round(Number(text)));
  if (n.data) setDataValue(n.data, text);
  const v = n.ensure('value', valueTag(n));
  v.text = text ?? '';
  rt.valueChanged(n);
}

function valueTag(n: FormNode): string {
  return n.prop('value')?.children.find((c) => VALUE_TYPES.has(c.name))?.name ?? 'text';
}

/** A check box's or button's values: on, off and neutral (from its <items>). */
export function itemValues(n: FormNode): string[] {
  const items = n.props.children.filter((c) => c.name === 'items');
  const list = items.find((i) => i.attrs.save === '1') ?? items[0];
  if (list) return list.children.map((c) => c.text);
  return uiType(n) === 'checkButton' ? ['1', '0', ''] : [];
}

/** A choice list's entries: what's shown, and what's saved. */
export function choiceItems(n: FormNode): { display: string[]; save: string[] } {
  const lists = n.props.children.filter((c) => c.name === 'items');
  const saveList = lists.find((l) => l.attrs.save === '1') ?? lists[1] ?? lists[0];
  const displayList = lists.find((l) => l !== saveList && l.attrs.save !== '1') ?? lists[0];
  const display = displayList ? displayList.children.map((c) => c.text) : [];
  const save = saveList ? saveList.children.map((c) => c.text) : display;
  return { display, save };
}

export function setChoiceItems(n: FormNode, display: string[], save: string[] | null) {
  n.props.children = n.props.children.filter((c) => c.name !== 'items');
  const shown = element('items', {}, n.props);
  shown.children = display.map((t) => ({ ...element('text', {}, shown), text: t }));
  n.props.children.push(shown);
  if (save) {
    const saved = element('items', { save: '1', presence: 'hidden' }, n.props);
    saved.children = save.map((t) => ({ ...element('text', {}, saved), text: t }));
    n.props.children.push(saved);
  }
  n.dirty.add('items');
}

/** The picture a field shows its value with (<format><picture>). */
function formatPicture(n: FormNode): string | null {
  return n.prop('format')?.children.find((c) => c.name === 'picture')?.text ?? null;
}

export function formattedValue(n: FormNode): string {
  const raw = rawValue(n);
  const picture = formatPicture(n);
  // no value: what the picture's "null" alternative says, if it has one
  if (raw === null) return picture ? literalText(pictureFor(picture, null).body) : '';
  if (uiType(n) === 'choiceList') {
    const { display, save } = choiceItems(n);
    const i = save.indexOf(String(raw));
    if (i >= 0 && display[i] !== undefined) return display[i];
  }
  if (!picture) return String(raw);
  const { kind, body } = pictureFor(picture, raw as string | number);
  if (kind === 'null' || kind === 'zero') return literalText(body);
  const k = kind ?? guessKind(body);
  try {
    if (k === 'date') {
      const d = parseDate(String(raw), 'YYYY-MM-DD') || parseDate(String(raw), 'YYYYMMDD');
      return d ? formatDate(d, body) : String(raw);
    }
    if (k === 'time') {
      const t = parseTime(String(raw), 'HH:MM:SS');
      return t >= 0 ? formatTime(t, body) : String(raw);
    }
    if (k === 'num') return formatNumber(Number(raw), body);
    if (k === 'text') return formatText(String(raw), body);
  } catch {
    // a picture this doesn't understand: show the value as it is
  }
  return String(raw);
}

export function setFormattedValue(rt: Runtime, n: FormNode, text: string) {
  const picture = formatPicture(n);
  if (!picture || text === '') return setRawValue(rt, n, text);
  const { kind, body } = pictureFor(picture, text);
  const k = kind ?? guessKind(body);
  if (k === 'date') {
    const d = parseDate(text, body);
    return setRawValue(rt, n, d ? formatDate(d, 'YYYY-MM-DD') : text);
  }
  if (k === 'time') {
    const t = parseTime(text, body);
    return setRawValue(rt, n, t >= 0 ? formatTime(t, 'HH:MM:SS') : text);
  }
  if (k === 'num') {
    const num = parseNumber(text, body);
    return setRawValue(rt, n, Number.isNaN(num) ? text : num);
  }
  if (k === 'text') return setRawValue(rt, n, parseText(text, body) ?? text);
  setRawValue(rt, n, text);
}

// --- mandatory, validation messages ---------------------------------------------------

export function mandatory(n: FormNode): string {
  return n.prop('validate')?.attrs.nullTest ?? 'disabled';
}

function setMandatory(n: FormNode, level: string) {
  const v = n.ensure('validate');
  v.attrs.nullTest = level;
  n.dirty.add('mandatory');
}

/** The message for one kind of failed check (<validate><message><text name="scriptTest">). */
export function validateMessage(n: FormNode, kind: 'nullTest' | 'formatTest' | 'scriptTest'): string | null {
  const msg = n.prop('validate')?.children.find((c) => c.name === 'message');
  const texts = msg?.children.filter((c) => c.name === 'text') ?? [];
  return texts.find((t) => t.attrs.name === kind)?.text ?? null;
}

function setValidateMessage(n: FormNode, kind: string, text: string) {
  const msg = n.ensure('validate', 'message');
  let t = msg.children.find((c) => c.name === 'text' && c.attrs.name === kind);
  if (!t) {
    t = element('text', { name: kind }, msg);
    msg.children.push(t);
  }
  t.text = text;
}

// --- property objects ---------------------------------------------------------------

/** Elements that hold a value as text, read and written through `.value`. */
const TEXT_VALUED = new Set([...VALUE_TYPES, 'script', 'text', 'speak', 'toolTip']);
const COLOR_KEYS: Record<string, string[]> = { fillColor: ['border', 'fill', 'color'], borderColor: ['border', 'edge', 'color'], fontColor: ['font', 'fill', 'color'] };

const propCache = new WeakMap<XNode, object>();

/** A property element (border, font, caption…) as scripts see it. */
export function propObject(rt: Runtime, owner: FormNode, node: XNode): object {
  const known = propCache.get(node);
  if (known) return known;
  const target = Object.create(null);
  const proxy: object = new Proxy(target, {
    get(_t, key) {
      if (typeof key !== 'string') return undefined;
      switch (key) {
        case 'className': return node.name;
        case 'name': return node.attrs.name ?? '';
        case 'oneOfChild': {
          // an empty <ui/> is a text box, an empty <fill/> is solid, as in XFA
          let c = node.children.find((k) => !k.tag.startsWith('#'));
          if (!c && ONE_OF_DEFAULTS[node.name]) {
            c = element(ONE_OF_DEFAULTS[node.name], {}, node);
            node.children.push(c);
          }
          return c ? propObject(rt, owner, c) : null;
        }
        case 'nodes': return listObject(node.children.map((c) => propObject(rt, owner, c)), {
          append: (obj: object) => { const x = propNodes.get(obj); if (x) { x.parent = node; node.children.push(x); owner.dirty.add('props'); } },
          remove: (obj: object) => { const x = propNodes.get(obj); if (x) { node.children = node.children.filter((c) => c !== x); owner.dirty.add('props'); } },
          insert: (obj: object, before: object) => {
            const x = propNodes.get(obj), ref = propNodes.get(before);
            if (!x) return;
            x.parent = node;
            const at = ref ? node.children.indexOf(ref) : -1;
            if (at < 0) node.children.push(x); else node.children.splice(at, 0, x);
            owner.dirty.add('props');
          },
        });
        case 'parent': return node.parent ? propObject(rt, owner, node.parent) : null;
        case 'isPropertySpecified': return (name: string) => name in node.attrs || node.children.some((c) => c.name === name);
        case 'resolveNode': return (som: string) => {
          const r = resolveInProps(node, som)[0];
          if (r) return propObject(rt, owner, r);
          // "#text" that isn't there: Acrobat gives an empty one rather than nothing
          const m = /^#([A-Za-z]+)$/.exec(String(som));
          return m ? propObject(rt, owner, element(m[1], {})) : null;
        };
        // getElement("edge", 1): the second edge, made (with the ones before it) if it isn't there
        case 'getElement': return (name: string, index = 0) => propObject(rt, owner, nthElement(node, String(name), Number(index) || 0));
        case 'setElement': return () => undefined;
        case 'clone': return () => { const copy = cloneNode(node); return propObject(rt, owner, copy); };
        case 'resolveNodes': return (som: string) => listObject(resolveInProps(node, som).map((r) => propObject(rt, owner, r)));
        case 'toString': return () => `[object ${node.name}]`;
        case 'value':
          if (TEXT_VALUED.has(node.name)) return node.raw ?? node.text;
          if ('value' in node.attrs) return node.attrs.value;
          break;
      }
      if (key in node.attrs) return node.attrs[key];
      const kid = node.children.find((c) => c.name === key);
      if (kid) return TEXT_VALUED.has(kid.name) && key === 'value' ? kid.text : propObject(rt, owner, kid);
      // a property that isn't written yet: made on the way, so chains like border.fill.color work
      if (/^[a-z][A-Za-z]*$/.test(key) && !ATTRIBUTE_NAMES.has(key)) {
        const made = element(key, {}, node);
        node.children.push(made);
        return propObject(rt, owner, made);
      }
      return ATTRIBUTE_DEFAULTS[key] ?? '';
    },
    set(_t, key, value) {
      if (typeof key !== 'string') return false;
      const text = valueText(value) ?? '';
      if (key === 'value' && TEXT_VALUED.has(node.name)) {
        node.text = text;
        delete node.raw;
      } else {
        node.attrs[key] = text;
      }
      owner.dirty.add('props');
      return true;
    },
    has(_t, key) {
      return typeof key === 'string' && (key in node.attrs || node.children.some((c) => c.name === key));
    },
  });
  propCache.set(node, proxy);
  propNodes.set(proxy, node);
  return proxy;
}

const propNodes = new WeakMap<object, XNode>();

function nthElement(node: XNode, name: string, index: number): XNode {
  let list = node.children.filter((c) => c.name === name);
  while (list.length <= index) {
    // a new one starts as a copy of the last, as XFA's edges and corners do
    const made = list.length ? cloneNode(list[list.length - 1]) : element(name, {}, node);
    made.parent = node;
    node.children.push(made);
    list = node.children.filter((c) => c.name === name);
  }
  return list[index];
}

function cloneNode(x: XNode): XNode {
  const copy: XNode = { tag: x.tag, name: x.name, attrs: { ...x.attrs }, children: [], text: x.text, parent: x.parent };
  if (x.raw !== undefined) copy.raw = x.raw;
  copy.children = x.children.map((c) => { const k = cloneNode(c); k.parent = copy; return k; });
  return copy;
}

/** "#choiceList" or "border.edge[1]" below a property element. */
function resolveInProps(node: XNode, som: string): XNode[] {
  let current = [node];
  for (const part of som.split('.').filter(Boolean)) {
    const m = /^(#?)([^[]+)(?:\[(\*|\d+)\])?$/.exec(part);
    if (!m) return [];
    const next: XNode[] = [];
    for (const c of current) {
      const found = c.children.filter((k) => k.name === m[2] || (!m[1] && k.attrs.name === m[2]));
      if (m[3] === '*') next.push(...found);
      else if (found[Number(m[3] ?? 0)]) next.push(found[Number(m[3] ?? 0)]);
    }
    current = next;
  }
  return current;
}

const ONE_OF_DEFAULTS: Record<string, string> = { ui: 'textEdit', fill: 'solid', value: 'text', pattern: 'solid', format: 'picture' };

/** Attribute names that shouldn't be made into elements when read. */
const ATTRIBUTE_NAMES = new Set(['presence', 'access', 'hand', 'thickness', 'stroke', 'join', 'radius', 'typeface', 'size', 'weight', 'posture', 'underline', 'baselineShift', 'hAlign', 'vAlign', 'placement', 'reserve', 'nullTest', 'formatTest', 'scriptTest', 'contentType', 'runAt', 'activity', 'ref', 'match', 'min', 'max', 'initial', 'save', 'open', 'commitOn', 'textEntry', 'multiLine', 'hScrollPolicy', 'vScrollPolicy', 'shape', 'mark', 'allowNeutral', 'override', 'layout', 'locale', 'anchorType', 'colSpan', 'columnWidths', 'relevant', 'use', 'usehref', 'id', 'x', 'y', 'w', 'h', 'minH', 'maxH', 'minW', 'maxW', 'name']);
const ATTRIBUTE_DEFAULTS: Record<string, string> = { presence: 'visible', access: 'open', hand: 'even', thickness: '0.5pt', stroke: 'solid', size: '10pt', weight: 'normal', posture: 'normal', hAlign: 'left', vAlign: 'top' };

/** A list as scripts expect it: .length, .item(i), [i], .namedItem(name). */
export function listObject<T extends object>(items: T[], extra: Record<string, unknown> = {}): T[] & Record<string, unknown> {
  const list = [...items] as T[] & Record<string, unknown>;
  Object.defineProperty(list, 'item', { value: (i: number) => list[i] ?? null });
  Object.defineProperty(list, 'namedItem', { value: (name: string) => list.find((x) => (x as { name?: string }).name === name) ?? null });
  for (const [k, v] of Object.entries(extra)) Object.defineProperty(list, k, { value: v });
  return list;
}

// --- data nodes -------------------------------------------------------------------

const dataCache = new WeakMap<XNode, object>();

export function dataObject(rt: Runtime, node: XNode): object {
  const known = dataCache.get(node);
  if (known) return known;
  const proxy: object = new Proxy(Object.create(null), {
    get(_t, key) {
      if (typeof key !== 'string') return undefined;
      switch (key) {
        case 'value': return dataValue(node) ?? '';
        case 'name': return node.name;
        case 'className': return isGroup(node) ? 'dataGroup' : 'dataValue';
        case 'isNull': return dataValue(node) === null || dataValue(node) === '';
        case 'isContainer': return isGroup(node);
        case 'parent': return node.parent ? dataObject(rt, node.parent) : null;
        case 'index': return node.parent ? node.parent.children.filter((c) => c.name === node.name).indexOf(node) : 0;
        case 'nodes': return nodesOf(rt, node);
        case 'resolveNode': return (som: string) => { const r = resolveFromData(rt, node, som)[0]; return r ? wrap(rt, r) : null; };
        case 'resolveNodes': return (som: string) => listObject(resolveFromData(rt, node, som).map((r) => wrap(rt, r)));
        case 'createNode': return (type: string, name?: string) => createDataNode(type, name ?? '');
        // assignNode("a.b.c", value, 0): sets a value somewhere below, making the nodes on the way
        case 'assignNode': return (som: string, value?: unknown) => {
          let cur = node;
          for (const part of String(som).split('.').filter(Boolean)) {
            const name = part.replace(/\[\d+\]$/, '');
            let next = cur.children.find((c) => c.name === name);
            if (!next) {
              next = element(name, {}, cur);
              cur.children.push(next);
            }
            cur = next;
          }
          if (value !== undefined) setDataValue(cur, valueText(value));
          return dataObject(rt, cur);
        };
        case 'toString': return () => dataValue(node) ?? '';
        case 'saveXML': return () => '';
        // loadXML(xml, ignoreRoot, overwrite): data from a string, as forms carry lists of choices
        case 'loadXML': return (xml: unknown, ignoreRoot?: unknown, overwrite?: unknown) => {
          const doc = parseXml(String(xml ?? ''));
          const top = doc.children[0];
          if (!top) return;
          const incoming = ignoreRoot ? top.children : [top];
          if (overwrite) node.children = [];
          for (const c of incoming) { c.parent = node; node.children.push(c); }
        };
      }
      const kids = node.children.filter((c) => c.name === key);
      if (kids.length) return dataObject(rt, kids[0]);
      // attributes in the data are nodes too, in XFA (<item lic="17"> has item.lic.value)
      if (Object.prototype.hasOwnProperty.call(node.attrs, key) && !key.includes(':')) {
        return { name: key, className: 'dataValue', contains: 'metaData', get value() { return node.attrs[key]; }, set value(v: unknown) { node.attrs[key] = valueText(v) ?? ''; } };
      }
      return undefined;
    },
    set(_t, key, value) {
      if (key === 'value') {
        setDataValue(node, valueText(value));
        // fields bound to it follow
        for (const f of rt.ctx.form.boundTo.get(node) ?? []) rt.valueChanged(f);
        return true;
      }
      return false;
    },
  });
  dataCache.set(node, proxy);
  dataNodes.set(proxy, node);
  return proxy;
}

/** Back from a data object to its node, for nodes.append(). */
const dataNodes = new WeakMap<object, XNode>();

function nodesOf(rt: Runtime, node: XNode) {
  const kids = node.children.map((c) => dataObject(rt, c));
  return listObject(kids, {
    append: (obj: object) => {
      const n = dataNodes.get(obj) ?? pendingData.get(obj);
      if (!n) return;
      n.parent = node;
      node.children.push(n);
    },
    remove: (obj: object) => {
      const n = dataNodes.get(obj);
      if (n) node.children = node.children.filter((c) => c !== n);
    },
    insert: (obj: object, before: object) => {
      const n = dataNodes.get(obj) ?? pendingData.get(obj);
      const ref = dataNodes.get(before);
      if (!n) return;
      n.parent = node;
      const at = ref ? node.children.indexOf(ref) : -1;
      if (at < 0) node.children.push(n); else node.children.splice(at, 0, n);
    },
  });
}

const pendingData = new WeakMap<object, XNode>();

function createDataNode(type: string, name: string): object {
  const n = element(name || type, type === 'dataGroup' ? { 'xfa:dataNode': 'dataGroup' } : {});
  // a fresh node isn't in the data yet; dataObject needs a runtime only for lookups
  const proxy = new Proxy(Object.create(null), {
    get(_t, key) {
      if (key === 'value') return n.text;
      if (key === 'name') return n.name;
      if (key === 'className') return type;
      return undefined;
    },
    set(_t, key, value) {
      if (key === 'value') { n.text = valueText(value) ?? ''; return true; }
      if (key === 'name') { n.name = n.tag = String(value); return true; }
      return false;
    },
  });
  pendingData.set(proxy, n);
  return proxy;
}

function resolveFromData(rt: Runtime, node: XNode, som: string) {
  // data SOM, relative to this data node
  const parts = som.split('.').filter(Boolean);
  let current: XNode[] = [node];
  for (const p of parts) {
    const m = /^([^[]+)(?:\[(\*|\d+)\])?$/.exec(p);
    if (!m) return [];
    const next: XNode[] = [];
    for (const c of current) {
      const found = c.children.filter((k) => k.name === m[1]);
      if (m[2] === '*') next.push(...found);
      else if (found[Number(m[2] ?? 0)]) next.push(found[Number(m[2] ?? 0)]);
    }
    current = next;
  }
  void rt;
  return current;
}

// --- form nodes -------------------------------------------------------------------

const nodeCache = new WeakMap<FormNode, object>();
const nodeOf = new WeakMap<object, FormNode>();

/** Back from a script object to the model, when one is passed to setFocus and the like. */
export function unwrap(obj: unknown): FormNode | null {
  return obj && typeof obj === 'object' ? nodeOf.get(obj) ?? null : null;
}

export function wrap(rt: Runtime, target: FormNode | XNode): object {
  return isFormNode(target) ? formObject(rt, target) : dataObject(rt, target);
}

/** The instance manager of a repeating subform, as `_Name` or `Name.instanceManager`. */
export function managerObject(rt: Runtime, first: FormNode): object {
  const siblings = () => first.siblings();
  const occur = () => {
    const o = first.tpl.children.find((c) => c.name === 'occur');
    const min = Number(o?.attrs.min ?? 1);
    const maxRaw = Number(o?.attrs.max ?? (min > 1 ? min : 1));
    return { min, max: maxRaw < 0 ? -1 : maxRaw };
  };
  return {
    get count() { return siblings().length; },
    get min() { return occur().min; },
    get max() { return occur().max; },
    get name() { return `_${first.name}`; },
    className: 'instanceManager',
    addInstance: (merge?: unknown) => { const n = rt.addInstance(siblings().at(-1) ?? first, !!merge); return n ? formObject(rt, n) : null; },
    insertInstance: (at: number, merge?: unknown) => { const n = rt.addInstance(siblings().at(-1) ?? first, !!merge, at); return n ? formObject(rt, n) : null; },
    removeInstance: (i: number) => rt.removeInstance(first, Number(i)),
    setInstances: (count: number) => {
      const want = Math.max(occur().min, Number(count));
      while (siblings().length < want) if (!rt.addInstance(siblings().at(-1) ?? first, false)) break;
      while (siblings().length > want && siblings().length > 0) rt.removeInstance(first, siblings().length - 1);
    },
    moveInstance: (from: number, to: number) => {
      const list = siblings();
      const node = list[from];
      const parent = node?.parent;
      if (!node || !parent) return;
      parent.children.splice(parent.children.indexOf(node), 1);
      const target = list[to] ?? list.at(-1)!;
      const at = parent.children.indexOf(target);
      parent.children.splice(to > from ? at + 1 : at, 0, node);
      rt.notify({ type: 'structure' });
    },
  };
}

export function formObject(rt: Runtime, n: FormNode): object {
  const known = nodeCache.get(n);
  if (known) return known;
  const self = (): object => formObject(rt, n);
  const api: Record<string, () => unknown> = {
    rawValue: () => rawValue(n),
    formattedValue: () => formattedValue(n),
    isNull: () => rawValue(n) === null,
    presence: () => n.presence(),
    access: () => n.attr('access') ?? 'open',
    relevant: () => n.attr('relevant') ?? '',
    mandatory: () => mandatory(n),
    validationMessage: () => validateMessage(n, 'scriptTest') ?? validateMessage(n, 'nullTest') ?? '',
    formatMessage: () => validateMessage(n, 'formatTest') ?? '',
    mandatoryMessage: () => validateMessage(n, 'nullTest') ?? '',
    name: () => n.name,
    className: () => n.className,
    index: () => n.index,
    somExpression: () => n.somExpression,
    parent: () => { const p = n.namedParent(); return p ? formObject(rt, p) : null; },
    nodes: () => listObject([...n.children.map((c) => formObject(rt, c)), ...n.props.children.map((c) => propObject(rt, n, c))]),
    all: () => listObject(n.siblings().map((s) => formObject(rt, s))),
    instanceManager: () => managerObject(rt, n.siblings()[0] ?? n),
    length: () => choiceItems(n).display.length,
    selectedIndex: () => { const v = rawValue(n); return v === null ? -1 : choiceItems(n).save.indexOf(String(v)); },
    locale: () => n.attr('locale') ?? 'en_US',
    fillColor: () => colorOf(n, COLOR_KEYS.fillColor),
    borderColor: () => colorOf(n, COLOR_KEYS.borderColor),
    fontColor: () => colorOf(n, COLOR_KEYS.fontColor),
    x: () => n.attr('x') ?? '0in', y: () => n.attr('y') ?? '0in', w: () => n.attr('w') ?? '0in', h: () => n.attr('h') ?? '0in',
    layout: () => n.attr('layout') ?? 'position',
    // methods
    resolveNode: () => (som: string) => resolveAny(rt, n, String(som))[0] ?? null,
    resolveNodes: () => (som: string) => listObject(resolveAny(rt, n, String(som))),
    execEvent: () => (activity: string) => rt.runEvent(n, String(activity)),
    execCalculate: () => () => rt.calculate(n),
    execValidate: () => () => rt.validate(n),
    execInitialize: () => () => rt.initialize(n),
    clearItems: () => () => setChoiceItems(n, [], null),
    addItem: () => (display: unknown, save?: unknown) => {
      const { display: d, save: s } = choiceItems(n);
      const hasSave = n.props.children.some((c) => c.name === 'items' && c.attrs.save === '1') || save !== undefined;
      setChoiceItems(n, [...d, String(display)], hasSave ? [...s, String(save ?? display)] : null);
    },
    deleteItem: () => (i: number) => {
      const { display, save } = choiceItems(n);
      display.splice(i, 1);
      save.splice(i, 1);
      setChoiceItems(n, display, save);
    },
    setItems: () => (list: string, columns = 1) => {
      const parts = String(list).split(',');
      if (Number(columns) === 2) setChoiceItems(n, parts.filter((_, i) => i % 2 === 0), parts.filter((_, i) => i % 2 === 1));
      else setChoiceItems(n, parts, null);
    },
    boundItem: () => (display: string) => { const { display: d, save } = choiceItems(n); const i = d.indexOf(String(display)); return i >= 0 ? save[i] : display; },
    getDisplayItem: () => (i: number) => choiceItems(n).display[i] ?? null,
    getSaveItem: () => (i: number) => choiceItems(n).save[i] ?? null,
    getItemState: () => (i: number) => String(rawValue(n)) === choiceItems(n).save[i],
    setItemState: () => (i: number, on: unknown) => { if (on) setRawValue(rt, n, choiceItems(n).save[i]); else if (String(rawValue(n)) === choiceItems(n).save[i]) setRawValue(rt, n, null); },
    isPropertySpecified: () => (name: string) => name in n.props.attrs || n.props.children.some((c) => c.name === name),
    getElement: () => (name: string, index = 0) => propObject(rt, n, nthElement(n.props, String(name), Number(index) || 0)),
    // Acrobat's record of changes to undo; InkLeaf keeps none, so there's nothing to restore
    getDeltas: () => () => listObject([]),
    toString: () => () => n.somExpression,
  };

  const proxy: object = new Proxy(Object.create(null), {
    get(_t, key) {
      if (typeof key !== 'string') return undefined;
      const fn = api[key];
      if (fn) return fn();
      const stashed = extras.get(n);
      if (stashed && key in stashed) return stashed[key];
      // _Name: the instance manager of the repeat called Name
      if (key.startsWith('_') && key.length > 1) {
        const first = n.named().find((c) => c.name === key.slice(1) && c.className === 'subform');
        if (first) return managerObject(rt, first);
      }
      // a child container by name, or by #class
      const kids = n.named().filter((c) => (key.startsWith('#') ? c.className === key.slice(1) : c.name === key));
      if (kids.length) return formObject(rt, kids[0]);
      // a script object of this subform
      const script = scriptObjectOf(n, key);
      if (script !== undefined) return script;
      // a property element (border, ui, caption, font, value, items…)
      const prop = n.prop(key);
      if (prop) return propObject(rt, n, prop);
      if (key in n.props.attrs) return n.props.attrs[key];
      if (PROPERTY_ELEMENTS.has(key)) return propObject(rt, n, n.ensure(key));
      return undefined;
    },
    set(_t, key, value) {
      if (typeof key !== 'string') return false;
      switch (key) {
        case 'rawValue': setRawValue(rt, n, value); return true;
        case 'formattedValue': setFormattedValue(rt, n, valueText(value) ?? ''); return true;
        case 'presence': n.setAttr('presence', String(value)); return true;
        case 'access': n.setAttr('access', String(value)); return true;
        case 'relevant': n.setAttr('relevant', String(value)); return true;
        case 'mandatory': setMandatory(n, String(value)); return true;
        case 'validationMessage': setValidateMessage(n, 'scriptTest', String(value)); setValidateMessage(n, 'nullTest', String(value)); return true;
        case 'formatMessage': setValidateMessage(n, 'formatTest', String(value)); return true;
        case 'mandatoryMessage': setValidateMessage(n, 'nullTest', String(value)); return true;
        case 'selectedIndex': { const s = choiceItems(n).save[Number(value)]; setRawValue(rt, n, Number(value) < 0 ? null : s ?? null); return true; }
        case 'fillColor': case 'borderColor': case 'fontColor': {
          const node = n.ensure(...COLOR_KEYS[key]);
          node.attrs.value = String(value);
          n.dirty.add('props');
          return true;
        }
        case 'x': case 'y': case 'w': case 'h': case 'locale': case 'layout': n.setAttr(key, String(value)); return true;
      }
      // anything else: kept on the object, as scripts sometimes stash things there
      extras.set(n, { ...(extras.get(n) ?? {}), [key]: value });
      return true;
    },
    has(_t, key) {
      return typeof key === 'string' && (key in api || n.named().some((c) => c.name === key));
    },
  });
  nodeCache.set(n, proxy);
  nodeOf.set(proxy, n);
  void self;
  return proxy;
}

const extras = new WeakMap<FormNode, Record<string, unknown>>();

/**
 * resolveNode from a container: other containers and data first, then (for
 * "ui.#textEdit" or "Field1.border.edge") properties below the last container.
 */
function resolveAny(rt: Runtime, n: FormNode, som: string): object[] {
  const hits = resolve(rt.ctx, som, n);
  if (hits.length) return hits.map((h) => wrap(rt, h));
  const parts = som.split('.');
  for (let cut = parts.length - 1; cut >= 0; cut--) {
    const base = cut === 0 ? [n] : resolve(rt.ctx, parts.slice(0, cut).join('.'), n).filter(isFormNode);
    if (!base.length) continue;
    const rest = parts.slice(cut).join('.');
    const found = base.flatMap((b) => resolveInProps(b.props, rest).map((x) => propObject(rt, b, x)));
    if (found.length) return found;
  }
  return [];
}

const PROPERTY_ELEMENTS = new Set(['border', 'caption', 'font', 'margin', 'para', 'ui', 'value', 'assist', 'validate', 'calculate', 'format', 'items', 'bind', 'occur', 'keep', 'break', 'traversal', 'desc', 'extras', 'variables']);

function colorOf(n: FormNode, path: string[]): string {
  let node: XNode | undefined = n.props;
  for (const p of path) node = node?.children.find((c) => c.name === p);
  return node?.attrs.value ?? (path[0] === 'font' ? '0,0,0' : '255,255,255');
}

// --- script objects ------------------------------------------------------------------

/** Filled in by the engine: a subform's script object by name, made on first use. */
export const scriptObjects = { find: (_n: FormNode, _name: string): unknown => undefined };

function scriptObjectOf(n: FormNode, name: string): unknown {
  return scriptObjects.find(n, name);
}
