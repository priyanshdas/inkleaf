// SPDX-License-Identifier: GPL-3.0-or-later
// The live form: the template merged with its data, as scripts see it.
//
// Each container in the template (subform, field, exclusion group, drawing)
// becomes one FormNode per instance. A FormNode keeps its own copy of the
// template's properties (border, value, items, validate…), so a script that
// changes one row's colour doesn't change every row's. Fields are bound to a
// node in the data, which is where their values live, as in Acrobat: two
// fields bound to the same data show the same value.
//
// The merge follows XFA's normal data binding: a named subform or field
// takes the first unused data node of its name under its parent's data; a
// repeating subform makes one instance per matching data group (within its
// occur limits); bind match="none" keeps a container away from the data;
// match="global" shares one value by name anywhere in the data; and nameless
// subforms are see-through, their contents binding as if they weren't there.
// pdf.js does the same merge to lay the form out, which is how a FormNode
// finds its field on screen (by names and instance numbers).

import { clone, element, type XNode } from './xml';

export const CONTAINERS = new Set(['subform', 'field', 'exclGroup', 'draw', 'subformSet', 'area', 'pageSet', 'pageArea', 'contentArea']);
/** Containers that don't count as a level of names: their children are found as if they were the parent's. */
const SEE_THROUGH = new Set(['subformSet', 'area']);

export type Value = string | number | null;

let nextUid = 1;

export class FormNode {
  readonly uid = nextUid++;
  children: FormNode[] = [];
  /** This instance's copy of the template's properties (not its child containers). */
  props: XNode;
  /** The data node it's bound to: a group for subforms, a value for fields. */
  data: XNode | null = null;
  /** For fields with match="global" and the like: nothing more to do at merge. */
  bound = false;
  /** Script objects (<variables><script name=…>) by name, once they've been run. */
  scriptObjects = new Map<string, unknown>();
  /** Set by the engine when something on screen needs to follow (presence, access…). */
  dirty = new Set<string>();

  constructor(readonly tpl: XNode, public parent: FormNode | null) {
    // its own properties only: child containers become FormNodes of their own
    this.props = { tag: tpl.tag, name: tpl.name, attrs: { ...tpl.attrs }, children: [], text: '' };
    for (const c of tpl.children) {
      if (!CONTAINERS.has(c.name) && c.name !== 'proto') this.props.children.push(clone(c, this.props));
    }
  }

  get className(): string {
    return this.tpl.name;
  }

  get name(): string {
    return this.tpl.attrs.name ?? '';
  }

  /** Nameless subforms and areas: their children are named as if they were the parent's. */
  get transparent(): boolean {
    return SEE_THROUGH.has(this.className) || (!this.name && (this.className === 'subform' || this.className === 'exclGroup'));
  }

  attr(name: string): string | undefined {
    return this.props.attrs[name];
  }

  setAttr(name: string, value: string) {
    if (this.props.attrs[name] === value) return;
    this.props.attrs[name] = value;
    this.dirty.add(name);
  }

  prop(name: string): XNode | undefined {
    return this.props.children.find((c) => c.name === name);
  }

  /** A property element, made if it isn't there (as Acrobat does when a script sets it). */
  ensure(...path: string[]): XNode {
    let node = this.props;
    for (const name of path) {
      let next = node.children.find((c) => c.name === name);
      if (!next) {
        next = element(name, {}, node);
        node.children.push(next);
      }
      node = next;
    }
    return node;
  }

  /** Children as names see them: see-through containers opened up. */
  named(): FormNode[] {
    const out: FormNode[] = [];
    for (const c of this.children) {
      if (c.transparent) out.push(...c.named());
      // a nameless container is see-through, but still counts as itself for #class searches
      if (!c.transparent || c.name) out.push(c);
    }
    return out;
  }

  /** Others with the same name and class under the same named parent, in order (instances of a repeat). */
  siblings(): FormNode[] {
    const parent = this.namedParent();
    if (!parent) return [this];
    return parent.named().filter((n) => n.name === this.name && n.className === this.className);
  }

  get index(): number {
    return Math.max(0, this.siblings().indexOf(this));
  }

  /** The nearest parent that isn't see-through. */
  namedParent(): FormNode | null {
    let p = this.parent;
    while (p && p.transparent && p.parent) p = p.parent;
    return p;
  }

  /** The full name, like xfa[0].form[0].form1[0].Part1[0].Total[0]. */
  get somExpression(): string {
    const parts: string[] = [];
    for (let n: FormNode | null = this; n; n = n.namedParent()) {
      if (n.transparent && n !== this) continue;
      parts.unshift(`${n.name || `#${n.className}`}[${n.index}]`);
    }
    return `xfa[0].form[0].${parts.join('.')}`;
  }

  /** The containers of a given class below, in document order. */
  *walk(): Generator<FormNode> {
    yield this;
    for (const c of this.children) yield* c.walk();
  }

  presence(): string {
    return this.attr('presence') ?? 'visible';
  }
}

// --- the occur rules --------------------------------------------------------------

export function occurOf(tpl: XNode): { min: number; max: number; initial: number } {
  const occur = tpl.children.find((c) => c.name === 'occur');
  const num = (v: string | undefined, fallback: number) => (v === undefined || v === '' ? fallback : Number(v));
  const min = Math.max(0, num(occur?.attrs.min, 1));
  const maxRaw = num(occur?.attrs.max, min > 1 ? min : 1);
  const max = maxRaw < 0 ? Infinity : Math.max(maxRaw, min);
  const initial = Math.min(max, Math.max(min, num(occur?.attrs.initial, min)));
  return { min, max, initial };
}

function bindOf(tpl: XNode): { match: string; ref?: string } {
  const bind = tpl.children.find((c) => c.name === 'bind');
  const match = bind?.attrs.match ?? (tpl.attrs.name ? 'once' : 'none');
  return { match, ref: bind?.attrs.ref };
}

// --- data nodes --------------------------------------------------------------------

const XFA_DATA_NS = 'http://www.xfa.org/schema/xfa-data/1.0/';

/** A data node is a group when it holds elements, or is marked as one. */
export function isGroup(d: XNode): boolean {
  if (d.attrs['xfa:dataNode'] === 'dataGroup') return true;
  if (d.attrs['xfa:dataNode'] === 'dataValue') return false;
  return d.children.some((c) => c.name !== 'body' && !c.tag.startsWith('xhtml'));
}

/**
 * An element with nothing in it (<form1/>), as blank forms often ship their
 * data. XFA reads it as a value, but where a subform needs a group of that
 * name and there's no other, Acrobat fills this one in, and so does InkLeaf:
 * making a second one beside it would leave readers (pdf.js included) taking
 * the first, empty one, and every answer would seem lost.
 */
function emptyElement(d: XNode): boolean {
  return !d.children.length && !d.text.trim() && !d.attrs['xfa:dataNode'] && d.attrs['xsi:nil'] !== 'true';
}

export function dataValue(d: XNode | null): string | null {
  if (!d) return null;
  if (d.attrs['xfa:contentType'] === 'text/html' && d.children.length) return d.children.map((c) => c.raw ?? c.text).join('');
  if (d.attrs['xsi:nil'] === 'true' && !d.text) return null;
  return d.text;
}

/** An empty value is written as an empty element, as Acrobat does. */
export function setDataValue(d: XNode, value: string | null) {
  d.text = value ?? '';
  d.children = [];
  delete d.attrs['xsi:nil'];
}

function newData(parent: XNode, name: string, group: boolean): XNode {
  const d = element(name, group ? { 'xfa:dataNode': 'dataGroup' } : {}, parent);
  parent.children.push(d);
  return d;
}

// --- merge --------------------------------------------------------------------------

export interface Form {
  root: FormNode;
  /** The data root (<xfa:data>), and its first group: the record. */
  data: XNode;
  record: XNode;
  /** The page set, with its page areas (headers and footers can hold fields). */
  pageSet: FormNode | null;
  /** Fields bound to each data node, so a value set on one reaches the others. */
  boundTo: Map<XNode, FormNode[]>;
  /**
   * One more instance of a repeating subform, after `after` (or at the end),
   * with a data group of its own, as an "add row" button makes.
   */
  addInstance(after: FormNode): FormNode;
  /** Takes an instance and its data out. */
  removeInstance(node: FormNode): void;
}

/**
 * Merges the template's root subform with the data. `dataRoot` is the
 * <xfa:data> element, made if the form has none yet.
 */
export function merge(template: XNode, dataRoot: XNode): Form {
  const top = template.children.find((c) => c.name === 'subform');
  if (!top) throw new Error('The form has no subform');
  const boundTo = new Map<XNode, FormNode[]>();
  const used = new Set<XNode>();
  const bindData = (node: FormNode, d: XNode) => {
    node.data = d;
    used.add(d);
    const list = boundTo.get(d) ?? [];
    list.push(node);
    boundTo.set(d, list);
  };

  // the record: the data group named like the top subform, made if missing
  let record = dataRoot.children.find((c) => c.name === top.attrs.name && isGroup(c))
    ?? dataRoot.children.find((c) => c.name === top.attrs.name && emptyElement(c))
    ?? dataRoot.children.find((c) => isGroup(c));
  if (!record) record = newData(dataRoot, top.attrs.name || 'form1', true);

  /** Every data node of that name anywhere, for match="global". */
  const globalFind = (name: string): XNode | null => {
    const stack = [dataRoot];
    while (stack.length) {
      const d = stack.shift()!;
      for (const c of d.children) {
        if (c.name === name && !isGroup(c)) return c;
        stack.push(c);
      }
    }
    return null;
  };

  const root = new FormNode(top, null);
  bindData(root, record);

  const mergeChildren = (tplParent: XNode, formParent: FormNode, scope: XNode | null) => {
    for (const t of tplParent.children) {
      if (!CONTAINERS.has(t.name)) continue;
      if (t.name === 'pageSet' || t.name === 'contentArea') continue;
      mergeOne(t, formParent, scope);
    }
  };

  const mergeOne = (t: XNode, formParent: FormNode, scope: XNode | null) => {
    const { match, ref } = bindOf(t);
    const name = t.attrs.name ?? '';

    if (t.name === 'subformSet' || t.name === 'area') {
      const n = new FormNode(t, formParent);
      formParent.children.push(n);
      mergeChildren(t, n, scope);
      return;
    }

    if (t.name === 'subform') {
      const { min, max, initial } = occurOf(t);
      let groups: XNode[] = [];
      if (scope && match === 'once' && name) {
        groups = scope.children.filter((c) => c.name === name && isGroup(c) && !used.has(c));
        if (!groups.length) groups = scope.children.filter((c) => c.name === name && emptyElement(c) && !used.has(c)).slice(0, 1);
      } else if (scope && match === 'dataRef' && ref) {
        groups = resolveDataRef(ref, scope, dataRoot).filter((c) => !used.has(c));
      }
      if (max === 1) groups = groups.slice(0, 1);
      else if (Number.isFinite(max)) groups = groups.slice(0, max);
      const count = groups.length ? Math.max(groups.length, min) : initial;
      for (let i = 0; i < count; i++) {
        const n = new FormNode(t, formParent);
        formParent.children.push(n);
        let d: XNode | null = groups[i] ?? null;
        if (!d && scope && match === 'once' && name) d = newData(scope, name, true);
        if (d) bindData(n, d);
        // nameless, or bound to nothing (bind match="none", common in forms
        // made with Adobe Designer): the section has no place of its own in
        // the data, and what's inside binds to the parent's data, as the
        // XFA spec says and pdf.js does. Leaving it out of the data instead
        // lost every answer typed into such a form.
        mergeChildren(t, n, d ?? scope);
      }
      return;
    }

    if (t.name === 'field' || t.name === 'exclGroup') {
      const n = new FormNode(t, formParent);
      formParent.children.push(n);
      if (match === 'global' && name) {
        const d = globalFind(name) ?? (scope ? newData(scope, name, false) : null);
        if (d) bindData(n, d);
      } else if (match === 'dataRef' && ref && scope) {
        const d = resolveDataRef(ref, scope, dataRoot)[0];
        if (d) bindData(n, d);
      } else if (match === 'once' && name && scope) {
        let d = scope.children.find((c) => c.name === name && !used.has(c) && !isGroup(c));
        if (!d) {
          d = newData(scope, name, false);
          const initialValue = defaultValue(n);
          setDataValue(d, initialValue);
        }
        bindData(n, d);
      }
      if (t.name === 'exclGroup') {
        // its buttons don't bind on their own: they share the group's value
        for (const f of t.children) if (f.name === 'field') n.children.push(new FormNode(f, n));
      }
      return;
    }

    // drawings and anything else: no data
    const n = new FormNode(t, formParent);
    formParent.children.push(n);
  };

  mergeChildren(top, root, record);

  // the page set: page areas can hold fields too (repeated headers)
  let pageSet: FormNode | null = null;
  const ps = top.children.find((c) => c.name === 'pageSet');
  if (ps) {
    pageSet = new FormNode(ps, root);
    root.children.unshift(pageSet);
    const addAreas = (tpl: XNode, parent: FormNode) => {
      for (const c of tpl.children) {
        if (c.name === 'pageArea') {
          const pa = new FormNode(c, parent);
          parent.children.push(pa);
          for (const k of c.children) {
            if (k.name === 'field' || k.name === 'draw' || k.name === 'subform' || k.name === 'exclGroup' || k.name === 'area') mergeOne(k, pa, null);
          }
        } else if (c.name === 'pageSet') {
          const sub = new FormNode(c, parent);
          parent.children.push(sub);
          addAreas(c, sub);
        }
      }
    };
    addAreas(ps, pageSet);
  }

  const addInstance = (after: FormNode): FormNode => {
    const parent = after.parent!;
    const t = after.tpl;
    const { match } = bindOf(t);
    const name = t.attrs.name ?? '';
    const n = new FormNode(t, parent);
    parent.children.splice(parent.children.indexOf(after) + 1, 0, n);
    // its data goes right after the last instance's, so the order stays the same
    const scope = after.data?.parent ?? null;
    let d: XNode | null = null;
    if (scope && match === 'once' && name) {
      d = element(name, { 'xfa:dataNode': 'dataGroup' }, scope);
      const at = after.data ? scope.children.indexOf(after.data) + 1 : scope.children.length;
      scope.children.splice(at, 0, d);
      bindData(n, d);
    }
    mergeChildren(t, n, d ?? (match === 'none' ? null : findScope(after)));
    return n;
  };

  const removeInstance = (node: FormNode) => {
    const parent = node.parent;
    if (!parent) return;
    parent.children = parent.children.filter((c) => c !== node);
    if (node.data?.parent && node.className === 'subform') {
      node.data.parent.children = node.data.parent.children.filter((c) => c !== node.data);
    }
    for (const x of node.walk()) {
      if (x.data) boundTo.set(x.data, (boundTo.get(x.data) ?? []).filter((f) => f !== x));
    }
  };

  /** The data a nameless or unbound instance's contents would bind to: its nearest bound parent's. */
  const findScope = (n: FormNode): XNode | null => {
    for (let p = n.parent; p; p = p.parent) if (p.data && p.className === 'subform') return p.data;
    return record;
  };

  return { root, data: dataRoot, record, pageSet, boundTo, addInstance, removeInstance };
}

/** A field's value as the template gives it, before any data. */
export function defaultValue(n: FormNode): string | null {
  const v = n.prop('value');
  const content = v?.children.find((c) => c.name !== '#text');
  if (!content) return null;
  if (content.raw !== undefined) return content.raw;
  return content.text === '' ? null : content.text;
}

/**
 * The data nodes a bind ref points to: "$.Name", "$record.A.B[*]", "!x",
 * relative to the parent's data. Only the forms forms use in practice.
 */
export function resolveDataRef(ref: string, scope: XNode, dataRoot: XNode): XNode[] {
  let nodes: XNode[];
  let rest = ref.trim();
  if (rest.startsWith('$record')) { nodes = [dataRoot.children.find(isGroup) ?? dataRoot]; rest = rest.slice(7); }
  else if (rest.startsWith('$data')) { nodes = [dataRoot]; rest = rest.slice(5); }
  else if (rest.startsWith('$')) { nodes = [scope]; rest = rest.slice(1); }
  else if (rest.startsWith('!')) { nodes = [dataRoot]; rest = rest.slice(1); }
  else nodes = [scope];
  rest = rest.replace(/^\./, '');
  if (!rest) return nodes;
  for (const part of rest.split('.')) {
    const m = /^([^[]+)(?:\[(\*|\d+)\])?$/.exec(part);
    if (!m) return [];
    const next: XNode[] = [];
    for (const n of nodes) {
      const found = n.children.filter((c) => c.name === m[1]);
      if (m[2] === '*') next.push(...found);
      else if (found[Number(m[2] ?? 0)]) next.push(found[Number(m[2] ?? 0)]);
    }
    nodes = next;
  }
  return nodes;
}

void XFA_DATA_NS;
