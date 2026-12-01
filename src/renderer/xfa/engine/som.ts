// SPDX-License-Identifier: GPL-3.0-or-later
// SOM, the XFA way of naming things in a form: "Total", "Item[2].Amount",
// "Item[*].Amount", "$form.form1.Part1", "$data.form1.Name", "!LOVFile".
//
// A name without a starting point is looked for from the script's own
// container outwards: its children first, then its parent's, and so on up.
// That's what makes "Amount" in a row's script mean that row's Amount.

import { FormNode, type Form } from './model';
import type { XNode } from './xml';

/** Something a SOM expression can reach: a container of the form, or a node of the data. */
export type SomTarget = FormNode | XNode;

export interface SomContext {
  form: Form;
  /** The <xfa:datasets> element (holds data, and lists such as LOVFile). */
  datasets: XNode;
}

export const isFormNode = (t: unknown): t is FormNode => t instanceof FormNode;

interface Step { name: string; index: number | 'all' | { relative: number } | null; descend: boolean }

/** "a.b[2]..c[*]" into steps. Dots inside brackets don't split. */
export function splitSom(expr: string): Step[] {
  const steps: Step[] = [];
  let i = 0;
  let descend = false;
  while (i < expr.length) {
    if (expr[i] === '.') {
      if (expr[i + 1] === '.') { descend = true; i += 2; } else i++;
      continue;
    }
    let j = i;
    while (j < expr.length && expr[j] !== '.' && expr[j] !== '[') j++;
    const name = expr.slice(i, j);
    let index: Step['index'] = null;
    if (expr[j] === '[') {
      const close = expr.indexOf(']', j);
      const inner = expr.slice(j + 1, close < 0 ? expr.length : close).trim();
      if (inner === '*') index = 'all';
      else if (/^[-+]\d+$/.test(inner)) index = { relative: Number(inner) };
      else if (/^\d+$/.test(inner)) index = Number(inner);
      j = close < 0 ? expr.length : close + 1;
    }
    steps.push({ name, index, descend });
    descend = false;
    i = j;
  }
  return steps;
}

const matches = (n: FormNode, name: string) => (name.startsWith('#') ? n.className === name.slice(1) : n.name === name);
const dataMatches = (d: XNode, name: string) => (name.startsWith('#') ? true : d.name === name);

function pick<T>(list: T[], index: Step['index'], current?: number): T[] {
  if (index === 'all') return list;
  if (index === null) return list.length ? [list[0]] : [];
  if (typeof index === 'number') return list[index] ? [list[index]] : [];
  const at = (current ?? 0) + index.relative;
  return list[at] ? [list[at]] : [];
}

/** Every container below, named or not, for "..name" searches. */
function descendants(n: FormNode): FormNode[] {
  const out: FormNode[] = [];
  for (const c of n.children) { out.push(c); out.push(...descendants(c)); }
  return out;
}

function dataDescendants(n: XNode): XNode[] {
  const out: XNode[] = [];
  for (const c of n.children) { out.push(c); out.push(...dataDescendants(c)); }
  return out;
}

/** Looks for the first step from `from` outwards, as unqualified names are. */
function searchOutwards(from: FormNode, step: Step): FormNode[] {
  for (let cur: FormNode | null = from; cur; cur = cur.namedParent()) {
    const found = cur.named().filter((n) => matches(n, step.name));
    if (found.length) return pick(found, step.index, step.index && typeof step.index === 'object' ? found.indexOf(from) : 0);
    // the container itself, by its own name (a script in "Total" saying "Total")
    if (!cur.parent && matches(cur, step.name)) return [cur];
  }
  return [];
}

/**
 * The nodes an expression reaches from `from`. Returns [] when there are
 * none. Starting points xfa.host, $event and the like aren't nodes; the
 * script layer handles those before asking here.
 */
export function resolve(ctx: SomContext, expr: string, from: FormNode | null): SomTarget[] {
  // full names as somExpression gives them: xfa[0].form[0].form1[0]…
  let text = expr.trim()
    .replace(/^xfa\[0\]/, 'xfa')
    .replace(/^xfa\.(form|datasets|record)\[0\]/, 'xfa.$1')
    .replace(/^xfa\.datasets\.data\[0\]/, 'xfa.datasets.data');
  if (!text) return [];
  let current: SomTarget[] | null = null;
  let data = false;

  const starts: [RegExp, () => SomTarget[], boolean][] = [
    [/^(xfa\.form|\$form)(?=\.|$)/, () => [], false],
    [/^(xfa\.datasets\.data|\$data)(?=\.|$)/, () => [ctx.form.data], true],
    [/^(xfa\.datasets|!)(?=\.|$|[A-Za-z_])/, () => [ctx.datasets], true],
    [/^(xfa\.record|\$record)(?=\.|$)/, () => [ctx.form.record], true],
    [/^\$(?=\.|$)/, () => (from ? [from] : []), false],
  ];
  for (const [re, start, isData] of starts) {
    const m = re.exec(text);
    if (!m) continue;
    text = text.slice(m[0].length).replace(/^\./, '');
    current = start();
    data = isData;
    // $form: the next name is the top subform
    if (current.length === 0 && /form/.test(m[0])) {
      const steps = splitSom(text);
      if (!steps.length) return [ctx.form.root];
      const first = steps.shift()!;
      if (!matches(ctx.form.root, first.name)) return [];
      current = [ctx.form.root];
      return walkFrom(current, steps, data);
    }
    break;
  }

  const steps = splitSom(text);
  if (!steps.length) return current ?? [];
  if (current === null) {
    if (!from) {
      const first = steps.shift()!;
      current = matches(ctx.form.root, first.name) ? [ctx.form.root] : searchOutwards(ctx.form.root, first);
    } else {
      current = searchOutwards(from, steps.shift()!);
    }
  }
  return walkFrom(current, steps, data);
}

function walkFrom(current: SomTarget[], steps: Step[], data: boolean): SomTarget[] {
  for (const step of steps) {
    const next: SomTarget[] = [];
    for (const n of current) {
      if (!data && n instanceof FormNode) {
        const pool = step.descend ? descendants(n) : n.named();
        next.push(...pick(pool.filter((c) => matches(c, step.name)), step.index));
      } else if (!(n instanceof FormNode)) {
        const pool = step.descend ? dataDescendants(n) : n.children;
        next.push(...pick(pool.filter((c) => dataMatches(c, step.name)), step.index));
      }
    }
    current = next;
    if (!current.length) return [];
  }
  return current;
}
