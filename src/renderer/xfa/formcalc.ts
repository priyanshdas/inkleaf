// SPDX-License-Identifier: GPL-3.0-or-later
// FormCalc: the small scripting language most XFA forms do their sums and
// checks in ("Sum(Item[*].Amount)", "if (Age < 18) then … endif").
//
// This reads a script, then runs it. Everything the script reaches outside
// itself (fields, their values, xfa.host.messageBox…) goes through a host
// object, so this file knows nothing about forms or the screen, and a script
// can't reach the network or files: Get, Post and Put just say no.
//
// Values are numbers, strings or null, as in FormCalc. A script's value is
// the value of the last expression it ran; a calculate script's value goes
// into its field.

import { dateToNum, formatDate, formatNumber, formatText, formatTime, guessKind, numToDate, parseDate, parseNumber, parseText, parseTime, literalText, pictureFor, roundHalfAway } from './pictures';

export type FcValue = number | string | null;

/** One step of a reference like `Item[2].Amount` or `$form.#subform[0]`. */
export interface FcStep {
  name: string;
  /** [n], [*] (all), or none. */
  index?: number | 'all';
  /** A method call on the last step: `.addInstance(1)`. */
  args?: FcValue[];
}

/** What a script reaches through: the form and its objects. */
export interface FcHost {
  /** A reference's value, or values when it's a list (`[*]`, or a call that returns one). */
  get(path: FcStep[]): FcValue | FcValue[];
  set(path: FcStep[], value: FcValue): void;
  /** Calls a method: the last step has its arguments. */
  call(path: FcStep[]): FcValue | FcValue[];
  exists(path: FcStep[]): boolean;
  /** For Date(), Time(): the clock, injectable for tests. */
  now?(): Date;
}

export class FormCalcError extends Error {}

// --- reading ------------------------------------------------------------------

type Tok =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'id'; v: string }
  | { k: 'op'; v: string }
  | { k: 'eof' };

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    // comments: ; or // to the end of the line
    if (c === ';' || (c === '/' && src[i + 1] === '/')) {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '"') {
      let s = '';
      i++;
      for (;;) {
        if (i >= src.length) throw new FormCalcError('A string isn’t closed');
        if (src[i] === '"') {
          if (src[i + 1] === '"') { s += '"'; i += 2; continue; }
          i++;
          break;
        }
        if (src[i] === '\\' && /^u[0-9a-fA-F]{4}/.test(src.slice(i + 1, i + 6))) {
          s += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
          i += 6;
          continue;
        }
        if (src[i] === '\\' && /^U[0-9a-fA-F]{8}/.test(src.slice(i + 1, i + 10))) {
          s += String.fromCodePoint(parseInt(src.slice(i + 2, i + 10), 16));
          i += 10;
          continue;
        }
        s += src[i++];
      }
      out.push({ k: 'str', v: s });
      continue;
    }
    const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(src.slice(i));
    if (num && (c !== '.' || /\d/.test(src[i + 1] ?? ''))) {
      out.push({ k: 'num', v: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    // names: letters, digits, _, $, !, # and @ as SOM uses them
    const id = /^[$!#@]?[\p{L}_][\p{L}\p{N}_$]*|^\$[\p{L}\p{N}_]*|^!/u.exec(src.slice(i));
    if (id) {
      out.push({ k: 'id', v: id[0] });
      i += id[0].length;
      continue;
    }
    const op = /^(?:<=|>=|==|<>|\.\.|\.\*|[-+*/=<>&|().,\[\]!])/.exec(src.slice(i));
    if (op) {
      out.push({ k: 'op', v: op[0] });
      i += op[0].length;
      continue;
    }
    throw new FormCalcError(`Unexpected “${c}”`);
  }
  out.push({ k: 'eof' });
  return out;
}

// --- the tree -------------------------------------------------------------------

type Expr =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'null' }
  | { t: 'ref'; steps: RefStep[] }
  | { t: 'call'; name: string; args: Expr[] }
  | { t: 'unary'; op: string; e: Expr }
  | { t: 'binary'; op: string; a: Expr; b: Expr }
  | { t: 'assign'; target: Expr; e: Expr }
  | { t: 'var'; name: string; e: Expr | null }
  | { t: 'if'; branches: { cond: Expr; body: Expr[] }[]; otherwise: Expr[] | null }
  | { t: 'while'; cond: Expr; body: Expr[] }
  | { t: 'for'; name: string; from: Expr; to: Expr; down: boolean; step: Expr | null; body: Expr[] }
  | { t: 'foreach'; name: string; list: Expr[]; body: Expr[] }
  | { t: 'func'; name: string; params: string[]; body: Expr[] }
  | { t: 'block'; body: Expr[] }
  | { t: 'return'; e: Expr | null }
  | { t: 'break' }
  | { t: 'continue' };

interface RefStep { name: string; index?: Expr | 'all'; args?: Expr[] }

class Parser {
  private i = 0;
  constructor(private toks: Tok[]) {}

  private peek(o = 0): Tok { return this.toks[Math.min(this.i + o, this.toks.length - 1)]; }
  private next(): Tok { return this.toks[this.i++] ?? { k: 'eof' }; }
  private isOp(v: string, o = 0) { const t = this.peek(o); return t.k === 'op' && t.v === v; }
  private isWord(v: string, o = 0) { const t = this.peek(o); return t.k === 'id' && t.v.toLowerCase() === v; }
  private expectOp(v: string) {
    if (!this.isOp(v)) throw new FormCalcError(`Expected “${v}”`);
    this.i++;
  }
  private expectWord(v: string) {
    if (!this.isWord(v)) throw new FormCalcError(`Expected “${v}”`);
    this.i++;
  }
  private name(): string {
    const t = this.next();
    if (t.k !== 'id') throw new FormCalcError('Expected a name');
    return t.v;
  }

  program(): Expr[] {
    const body = this.list(() => this.peek().k === 'eof');
    return body;
  }

  /** Expressions until `stop` says so (an end keyword, or the end). */
  private list(stop: () => boolean): Expr[] {
    const out: Expr[] = [];
    while (!stop()) {
      if (this.peek().k === 'eof') throw new FormCalcError('The script ends too soon');
      out.push(this.statement());
    }
    return out;
  }

  private statement(): Expr {
    if (this.isWord('var')) {
      this.i++;
      const name = this.name();
      let e: Expr | null = null;
      if (this.isOp('=')) { this.i++; e = this.expr(); }
      return { t: 'var', name, e };
    }
    if (this.isWord('func')) {
      this.i++;
      const name = this.name();
      this.expectOp('(');
      const params: string[] = [];
      while (!this.isOp(')')) {
        params.push(this.name());
        if (this.isOp(',')) this.i++;
      }
      this.expectOp(')');
      this.expectWord('do');
      const body = this.list(() => this.isWord('endfunc'));
      this.i++;
      return { t: 'func', name, params, body };
    }
    if (this.isWord('if') && this.isOp('(', 1) && this.ifHasThen()) return this.ifStatement();
    if (this.isWord('while')) {
      this.i++;
      this.expectOp('(');
      const cond = this.expr();
      this.expectOp(')');
      this.expectWord('do');
      const body = this.list(() => this.isWord('endwhile'));
      this.i++;
      return { t: 'while', cond, body };
    }
    if (this.isWord('for')) {
      this.i++;
      if (this.isWord('var')) this.i++;
      const name = this.name();
      this.expectOp('=');
      const from = this.expr();
      let down = false;
      if (this.isWord('upto')) this.i++;
      else if (this.isWord('downto')) { this.i++; down = true; }
      else throw new FormCalcError('Expected “upto” or “downto”');
      const to = this.expr();
      let step: Expr | null = null;
      if (this.isWord('step')) { this.i++; step = this.expr(); }
      this.expectWord('do');
      const body = this.list(() => this.isWord('endfor'));
      this.i++;
      return { t: 'for', name, from, to, down, step, body };
    }
    if (this.isWord('foreach')) {
      this.i++;
      if (this.isWord('var')) this.i++;
      const name = this.name();
      this.expectWord('in');
      this.expectOp('(');
      const list: Expr[] = [];
      while (!this.isOp(')')) {
        list.push(this.expr());
        if (this.isOp(',')) this.i++;
      }
      this.expectOp(')');
      this.expectWord('do');
      const body = this.list(() => this.isWord('endfor'));
      this.i++;
      return { t: 'foreach', name, list, body };
    }
    if (this.isWord('do')) {
      this.i++;
      const body = this.list(() => this.isWord('end'));
      this.i++;
      return { t: 'block', body };
    }
    if (this.isWord('return')) {
      this.i++;
      const done = this.peek().k === 'eof' || ['endfunc', 'endif', 'else', 'elseif', 'endwhile', 'endfor', 'end'].some((w) => this.isWord(w));
      return { t: 'return', e: done ? null : this.expr() };
    }
    if (this.isWord('break')) { this.i++; return { t: 'break' }; }
    if (this.isWord('continue')) { this.i++; return { t: 'continue' }; }
    return this.expr();
  }

  /** `if (…) then` is the statement; `if(a, b, c)` is the function. */
  private ifHasThen(): boolean {
    let depth = 0;
    for (let j = this.i + 1; j < this.toks.length; j++) {
      const t = this.toks[j];
      if (t.k === 'op' && t.v === '(') depth++;
      else if (t.k === 'op' && t.v === ')') {
        depth--;
        if (depth === 0) {
          const after = this.toks[j + 1];
          return after?.k === 'id' && after.v.toLowerCase() === 'then';
        }
      }
    }
    return false;
  }

  private ifStatement(): Expr {
    const branches: { cond: Expr; body: Expr[] }[] = [];
    let otherwise: Expr[] | null = null;
    this.expectWord('if');
    for (;;) {
      this.expectOp('(');
      const cond = this.expr();
      this.expectOp(')');
      this.expectWord('then');
      const body = this.list(() => ['elseif', 'else', 'endif'].some((w) => this.isWord(w)));
      branches.push({ cond, body });
      if (this.isWord('elseif')) { this.i++; continue; }
      if (this.isWord('else')) {
        this.i++;
        otherwise = this.list(() => this.isWord('endif'));
      }
      this.expectWord('endif');
      return { t: 'if', branches, otherwise };
    }
  }

  expr(): Expr {
    const left = this.or();
    if (this.isOp('=')) {
      this.i++;
      return { t: 'assign', target: left, e: this.expr() };
    }
    return left;
  }

  private binaryLevel(next: () => Expr, ops: string[], words: Record<string, string> = {}): Expr {
    let a = next();
    for (;;) {
      const t = this.peek();
      let op: string | null = null;
      if (t.k === 'op' && ops.includes(t.v)) op = t.v;
      else if (t.k === 'id' && words[t.v.toLowerCase()]) op = words[t.v.toLowerCase()];
      if (!op) return a;
      this.i++;
      a = { t: 'binary', op, a, b: next() };
    }
  }
  private or = (): Expr => this.binaryLevel(this.and, ['|'], { or: '|' });
  private and = (): Expr => this.binaryLevel(this.equality, ['&'], { and: '&' });
  private equality = (): Expr => this.binaryLevel(this.relational, ['==', '<>'], { eq: '==', ne: '<>' });
  private relational = (): Expr => this.binaryLevel(this.additive, ['<', '>', '<=', '>='], { lt: '<', gt: '>', le: '<=', ge: '>=' });
  private additive = (): Expr => this.binaryLevel(this.multiplicative, ['+', '-']);
  private multiplicative = (): Expr => this.binaryLevel(this.unary, ['*', '/']);

  private unary = (): Expr => {
    if (this.isOp('-') || this.isOp('+')) {
      const op = (this.next() as { v: string }).v;
      return { t: 'unary', op, e: this.unary() };
    }
    if (this.isWord('not')) {
      this.i++;
      return { t: 'unary', op: 'not', e: this.unary() };
    }
    return this.primary();
  };

  private primary(): Expr {
    const t = this.peek();
    if (t.k === 'num') { this.i++; return { t: 'num', v: t.v }; }
    if (t.k === 'str') { this.i++; return { t: 'str', v: t.v }; }
    if (t.k === 'op' && t.v === '(') {
      this.i++;
      const e = this.expr();
      this.expectOp(')');
      return e;
    }
    if (t.k === 'id') {
      const lower = t.v.toLowerCase();
      if (lower === 'null') { this.i++; return { t: 'null' }; }
      if (lower === 'infinity') { this.i++; return { t: 'num', v: Infinity }; }
      if (lower === 'nan') { this.i++; return { t: 'num', v: NaN }; }
      if (lower === 'if' && this.isOp('(', 1) && this.ifHasThen()) return this.ifStatement();
      // a plain function call: Sum(…), not a method call like a.b(…)
      if (this.isOp('(', 1)) {
        this.i += 2;
        const args = this.args();
        return { t: 'call', name: t.v, args };
      }
      return this.reference();
    }
    throw new FormCalcError('Expected a value');
  }

  private args(): Expr[] {
    const out: Expr[] = [];
    while (!this.isOp(')')) {
      out.push(this.expr());
      if (this.isOp(',')) this.i++;
      else if (!this.isOp(')')) throw new FormCalcError('Expected “,” or “)”');
    }
    this.i++;
    return out;
  }

  private reference(): Expr {
    const steps: RefStep[] = [];
    const step = (): RefStep => {
      const s: RefStep = { name: this.name() };
      if (this.isOp('[')) {
        this.i++;
        if (this.isOp('*')) { this.i++; s.index = 'all'; }
        else s.index = this.expr();
        this.expectOp(']');
      }
      if (this.isOp('(')) {
        this.i++;
        s.args = this.args();
      }
      return s;
    };
    steps.push(step());
    while (this.isOp('.') || this.isOp('..') || this.isOp('.*')) {
      const op = (this.next() as { v: string }).v;
      if (op === '.*') { steps.push({ name: '*' }); continue; }
      if (op === '..') steps.push({ name: '..' });
      steps.push(step());
    }
    return { t: 'ref', steps };
  }
}

export function parse(src: string): Expr[] {
  return new Parser(lex(src)).program();
}

// --- running ----------------------------------------------------------------------

class Break {}
class Continue {}
class Return { constructor(public value: FcValue) {} }

type Fn = { params: string[]; body: Expr[] };

class Scope {
  vars = new Map<string, FcValue>();
  fns = new Map<string, Fn>();
  constructor(public parent: Scope | null = null) {}
  find(name: string): Scope | null {
    for (let s: Scope | null = this; s; s = s.parent) if (s.vars.has(name)) return s;
    return null;
  }
  fn(name: string): Fn | null {
    for (let s: Scope | null = this; s; s = s.parent) {
      const f = s.fns.get(name.toLowerCase());
      if (f) return f;
    }
    return null;
  }
}

const isNull = (v: FcValue): v is null => v === null;

/** A value as a number the FormCalc way: text that isn't a number is 0. */
export function toNumber(v: FcValue): number {
  if (v === null) return 0;
  if (typeof v === 'number') return v;
  const m = /^\s*[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(v);
  return m ? Number(m[0]) : 0;
}

export function toText(v: FcValue): string {
  if (v === null) return '';
  if (typeof v === 'string') return v;
  if (Number.isInteger(v)) return String(v);
  // as FormCalc shows them: up to 8 decimals, no trailing zeros
  return String(Number(v.toFixed(8)));
}

const truthy = (v: FcValue) => toNumber(v) !== 0;

export class FormCalc {
  /** Steps the loops may take before a script is stopped, so a broken form can't hang the app. */
  maxSteps = 2_000_000;
  private steps = 0;

  constructor(private host: FcHost) {}

  /** Runs a script and returns the value of its last expression. */
  run(src: string): FcValue {
    this.steps = 0;
    const program = parse(src);
    const scope = new Scope();
    try {
      return this.block(program, scope);
    } catch (e) {
      if (e instanceof Return) return e.value;
      if (e instanceof Break || e instanceof Continue) return null;
      throw e;
    }
  }

  private tick() {
    if (++this.steps > this.maxSteps) throw new FormCalcError('The script ran for too long and was stopped');
  }

  private block(body: Expr[], scope: Scope): FcValue {
    let last: FcValue = null;
    // functions can be called before they're written
    for (const e of body) if (e.t === 'func') scope.fns.set(e.name.toLowerCase(), { params: e.params, body: e.body });
    for (const e of body) {
      if (e.t === 'func') continue;
      const v = this.eval(e, scope);
      last = Array.isArray(v) ? (v.at(-1) ?? null) : v;
    }
    return last;
  }

  /** A value, or a list of them for `[*]` references. */
  private eval(e: Expr, scope: Scope): FcValue | FcValue[] {
    this.tick();
    switch (e.t) {
      case 'num': return e.v;
      case 'str': return e.v;
      case 'null': return null;
      case 'ref': return this.read(e, scope);
      case 'call': return this.call(e.name, e.args, scope);
      case 'unary': {
        const v = this.one(e.e, scope);
        if (e.op === 'not') return isNull(v) ? null : truthy(v) ? 0 : 1;
        if (isNull(v)) return null;
        return e.op === '-' ? -toNumber(v) : toNumber(v);
      }
      case 'binary': return this.binary(e.op, this.one(e.a, scope), () => this.one(e.b, scope));
      case 'assign': {
        const value = this.one(e.e, scope);
        this.write(e.target, value, scope);
        return value;
      }
      case 'var': {
        const value = e.e ? this.one(e.e, scope) : '';
        scope.vars.set(e.name, value);
        return value;
      }
      case 'if': {
        for (const b of e.branches) {
          if (truthy(this.one(b.cond, scope))) return this.block(b.body, new Scope(scope));
        }
        return e.otherwise ? this.block(e.otherwise, new Scope(scope)) : null;
      }
      case 'while': {
        let last: FcValue = null;
        while (truthy(this.one(e.cond, scope))) {
          this.tick();
          try { last = this.block(e.body, new Scope(scope)); }
          catch (x) { if (x instanceof Break) break; if (x instanceof Continue) continue; throw x; }
        }
        return last;
      }
      case 'for': {
        let last: FcValue = null;
        const inner = new Scope(scope);
        const step = e.step ? toNumber(this.one(e.step, scope)) : 1;
        const to = toNumber(this.one(e.to, scope));
        inner.vars.set(e.name, toNumber(this.one(e.from, scope)));
        for (;;) {
          this.tick();
          const i = toNumber(inner.vars.get(e.name)!);
          if (e.down ? i < to : i > to) break;
          try { last = this.block(e.body, new Scope(inner)); }
          catch (x) { if (x instanceof Break) break; if (!(x instanceof Continue)) throw x; }
          inner.vars.set(e.name, toNumber(inner.vars.get(e.name)!) + (e.down ? -step : step));
        }
        return last;
      }
      case 'foreach': {
        let last: FcValue = null;
        const items = e.list.flatMap((x) => { const v = this.eval(x, scope); return Array.isArray(v) ? v : [v]; });
        for (const item of items) {
          this.tick();
          const inner = new Scope(scope);
          inner.vars.set(e.name, item);
          try { last = this.block(e.body, inner); }
          catch (x) { if (x instanceof Break) break; if (!(x instanceof Continue)) throw x; }
        }
        return last;
      }
      case 'block': return this.block(e.body, new Scope(scope));
      case 'return': throw new Return(e.e ? this.one(e.e, scope) : null);
      case 'break': throw new Break();
      case 'continue': throw new Continue();
      case 'func': return null;
    }
  }

  private one(e: Expr, scope: Scope): FcValue {
    const v = this.eval(e, scope);
    return Array.isArray(v) ? (v[0] ?? null) : v;
  }

  private binary(op: string, a: FcValue, lazyB: () => FcValue): FcValue {
    if (op === '|') {
      if (!isNull(a) && truthy(a)) { lazyB(); return 1; }
      const b = lazyB();
      if (isNull(a) && isNull(b)) return null;
      return truthy(a) || truthy(b) ? 1 : 0;
    }
    if (op === '&') {
      const b = lazyB();
      if (isNull(a) && isNull(b)) return null;
      return truthy(a) && truthy(b) ? 1 : 0;
    }
    const b = lazyB();
    if (op === '==' || op === '<>') {
      let equal: boolean;
      if (isNull(a) || isNull(b)) equal = isNull(a) && isNull(b);
      else if (typeof a === 'string' && typeof b === 'string') equal = a === b;
      else equal = toNumber(a) === toNumber(b);
      return (op === '==') === equal ? 1 : 0;
    }
    if (['<', '>', '<=', '>='].includes(op)) {
      if (isNull(a) && isNull(b)) return op === '<=' || op === '>=' ? 1 : 0;
      const cmp = typeof a === 'string' && typeof b === 'string'
        ? (a < b ? -1 : a > b ? 1 : 0)
        : Math.sign(toNumber(a) - toNumber(b));
      return (op === '<' ? cmp < 0 : op === '>' ? cmp > 0 : op === '<=' ? cmp <= 0 : cmp >= 0) ? 1 : 0;
    }
    // arithmetic: null counts as 0, unless both are null
    if (isNull(a) && isNull(b)) return null;
    const x = toNumber(a), y = toNumber(b);
    switch (op) {
      case '+': return x + y;
      case '-': return x - y;
      case '*': return x * y;
      case '/':
        if (y === 0) throw new FormCalcError('Division by zero');
        return x / y;
    }
    throw new FormCalcError(`Unknown operator ${op}`);
  }

  /** A reference: a variable of the script, or something in the form. */
  private read(e: Extract<Expr, { t: 'ref' }>, scope: Scope): FcValue | FcValue[] {
    const first = e.steps[0];
    if (e.steps.length === 1 && first.index === undefined && !first.args) {
      const s = scope.find(first.name);
      if (s) return s.vars.get(first.name)!;
    }
    const steps = this.steps_(e.steps, scope);
    return steps.at(-1)?.args ? this.host.call(steps) : this.host.get(steps);
  }

  private write(target: Expr, value: FcValue, scope: Scope) {
    if (target.t !== 'ref') throw new FormCalcError('Only a variable or a form object can be assigned to');
    const first = target.steps[0];
    if (target.steps.length === 1 && first.index === undefined) {
      const s = scope.find(first.name);
      if (s) { s.vars.set(first.name, value); return; }
    }
    this.host.set(this.steps_(target.steps, scope), value);
  }

  private steps_(steps: RefStep[], scope: Scope): FcStep[] {
    return steps.map((s) => ({
      name: s.name,
      ...(s.index === 'all' ? { index: 'all' as const } : s.index ? { index: toNumber(this.one(s.index, scope)) } : {}),
      ...(s.args ? { args: s.args.map((a) => this.one(a, scope)) } : {}),
    }));
  }

  /** The values of a function's arguments, with lists ([*]) spread out. */
  private spread(args: Expr[], scope: Scope): FcValue[] {
    return args.flatMap((a) => { const v = this.eval(a, scope); return Array.isArray(v) ? v : [v]; });
  }

  private call(name: string, args: Expr[], scope: Scope): FcValue | FcValue[] {
    const own = scope.fn(name);
    if (own) {
      const inner = new Scope(scope);
      own.params.forEach((p, i) => inner.vars.set(p, args[i] ? this.one(args[i], scope) : null));
      try { return this.block(own.body, inner); }
      catch (x) { if (x instanceof Return) return x.value; throw x; }
    }
    const lower = name.toLowerCase();
    // functions that look at a reference rather than its value
    if (lower === 'exists') {
      const a = args[0];
      return a?.t === 'ref' ? (this.host.exists(this.steps_(a.steps, scope)) ? 1 : 0) : 0;
    }
    if (lower === 'eval') {
      const inner = new FormCalc(this.host);
      return inner.run(toText(this.one(args[0], scope)));
    }
    const fn = BUILTINS[lower];
    if (!fn) throw new FormCalcError(`There's no function called ${name}`);
    return fn(this.spread(args, scope), this.host);
  }
}

// --- built-in functions ----------------------------------------------------------

type Builtin = (args: FcValue[], host: FcHost) => FcValue;

const numbers = (args: FcValue[]) => args.filter((a) => !isNull(a)).map(toNumber);
const arg = (args: FcValue[], i: number, fallback: FcValue = null) => (args.length > i ? args[i] : fallback);

/** null in, null out, for the one-argument number functions. */
const numFn = (f: (n: number) => number): Builtin => (args) => (isNull(arg(args, 0)) ? null : f(toNumber(args[0])));

function nowParts(host: FcHost) {
  return host.now?.() ?? new Date();
}

const DEFAULT_DATE = 'MMM D, YYYY';
const DEFAULT_TIME = 'h:MM:SS A';
const DATE_STYLES = ['M/D/YY', 'MMM D, YYYY', 'MMMM D, YYYY', 'EEEE, MMMM D, YYYY', 'MMM D, YYYY'];
const TIME_STYLES = ['h:MM A', 'h:MM:SS A', 'h:MM:SS A Z', 'h:MM:SS A Z', 'h:MM:SS A'];

/** A picture clause from FormCalc's Format/Parse: "date{…}", "num{…}", or a bare one. */
function formatWithPicture(picture: string, value: FcValue): string {
  const { kind, body } = pictureFor(picture, value === null ? null : typeof value === 'number' ? value : toText(value));
  if (kind === 'null' || kind === 'zero') return literalText(body);
  const k = kind ?? guessKind(body);
  if (k === 'date') {
    const n = typeof value === 'number' ? value : parseDate(toText(value), 'YYYY-MM-DD') || parseDate(toText(value), 'YYYYMMDD');
    return n ? formatDate(n, body) : '';
  }
  if (k === 'time') {
    const ms = typeof value === 'number' ? value : parseTime(toText(value), 'HH:MM:SS');
    return ms >= 0 ? formatTime(ms, body) : '';
  }
  if (k === 'num') return formatNumber(toNumber(value), body);
  return formatText(toText(value), body);
}

function parseWithPicture(picture: string, text: string): FcValue {
  const { kind, body } = pictureFor(picture, text);
  const k = kind ?? guessKind(body);
  if (k === 'date') {
    const n = parseDate(text, body);
    return n ? formatDate(n, 'YYYY-MM-DD') : '';
  }
  if (k === 'time') {
    const ms = parseTime(text, body);
    return ms >= 0 ? formatTime(ms, 'HH:MM:SS') : '';
  }
  if (k === 'num') {
    const n = parseNumber(text, body);
    return Number.isNaN(n) ? '' : toText(n);
  }
  return parseText(text, body) ?? '';
}

const ONES = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const SCALES = ['', 'Thousand', 'Million', 'Billion', 'Trillion'];

function words(n: number): string {
  if (n === 0) return 'Zero';
  const chunk = (x: number): string => {
    const parts: string[] = [];
    if (x >= 100) { parts.push(`${ONES[Math.floor(x / 100)]} Hundred`); x %= 100; }
    if (x >= 20) { parts.push(TENS[Math.floor(x / 10)] + (x % 10 ? `-${ONES[x % 10]}` : '')); x = 0; }
    if (x > 0) parts.push(ONES[x]);
    return parts.join(' ');
  };
  const parts: string[] = [];
  let scale = 0;
  while (n > 0 && scale < SCALES.length) {
    const c = n % 1000;
    if (c) parts.unshift(chunk(c) + (SCALES[scale] ? ` ${SCALES[scale]}` : ''));
    n = Math.floor(n / 1000);
    scale++;
  }
  return parts.join(' ');
}

/** Lengths in inches, for UnitValue. */
const PER_INCH: Record<string, number> = { in: 1, inches: 1, cm: 2.54, centimeters: 2.54, mm: 25.4, millimeters: 25.4, pt: 72, points: 72, mp: 72000, millipoints: 72000, pc: 6, picas: 6 };

function measurement(v: string): { n: number; unit: string } | null {
  const m = /^\s*([-+]?(?:\d+\.?\d*|\.\d+))\s*([a-z]*)\s*$/i.exec(v);
  if (!m) return null;
  return { n: Number(m[1]), unit: (m[2] || 'in').toLowerCase() };
}

const BUILTINS: Record<string, Builtin> = {
  // arithmetic
  abs: numFn(Math.abs),
  ceil: numFn(Math.ceil),
  floor: numFn(Math.floor),
  round: (a) => (isNull(arg(a, 0)) ? null : roundHalfAway(toNumber(a[0]), Math.min(12, Math.max(0, Math.trunc(toNumber(arg(a, 1, 0))))))),
  mod: (a) => {
    if (isNull(arg(a, 0)) || isNull(arg(a, 1))) return null;
    const x = toNumber(a[0]), y = toNumber(a[1]);
    if (y === 0) throw new FormCalcError('Division by zero');
    return x % y;
  },
  sum: (a) => { const n = numbers(a); return n.length ? n.reduce((s, x) => s + x, 0) : null; },
  avg: (a) => { const n = numbers(a); return n.length ? n.reduce((s, x) => s + x, 0) / n.length : null; },
  count: (a) => numbers(a).length,
  max: (a) => { const n = numbers(a); return n.length ? Math.max(...n) : null; },
  min: (a) => { const n = numbers(a); return n.length ? Math.min(...n) : null; },

  // logic
  choose: (a) => { const i = Math.trunc(toNumber(arg(a, 0))); return i >= 1 && i < a.length ? a[i] : ''; },
  hasvalue: (a) => { const v = arg(a, 0); return isNull(v) || (typeof v === 'string' && v.trim() === '') ? 0 : 1; },
  oneof: (a) => {
    const v = arg(a, 0);
    return a.slice(1).some((x) => (typeof v === 'string' && typeof x === 'string' ? v === x : toNumber(v) === toNumber(x) && !isNull(x) === !isNull(v))) ? 1 : 0;
  },
  within: (a) => {
    const [v, lo, hi] = [arg(a, 0), arg(a, 1), arg(a, 2)];
    if (isNull(v)) return null;
    if (typeof v === 'string' && typeof lo === 'string' && typeof hi === 'string') return v >= lo && v <= hi ? 1 : 0;
    const n = toNumber(v);
    return n >= toNumber(lo) && n <= toNumber(hi) ? 1 : 0;
  },
  if: (a) => (truthy(arg(a, 0)) ? arg(a, 1) : arg(a, 2)),
  null: () => null,
  ref: (a) => arg(a, 0),

  // text
  at: (a) => { const s = toText(arg(a, 0)), f = toText(arg(a, 1)); return f ? s.indexOf(f) + 1 : 1; },
  concat: (a) => (a.every(isNull) ? null : a.map(toText).join('')),
  left: (a) => (isNull(arg(a, 0)) ? null : toText(a[0]).slice(0, Math.max(0, toNumber(arg(a, 1, 0))))),
  right: (a) => { if (isNull(arg(a, 0))) return null; const s = toText(a[0]); const n = Math.max(0, toNumber(arg(a, 1, 0))); return n ? s.slice(-n) : ''; },
  len: (a) => toText(arg(a, 0)).length,
  lower: (a) => (isNull(arg(a, 0)) ? null : toText(a[0]).toLowerCase()),
  upper: (a) => (isNull(arg(a, 0)) ? null : toText(a[0]).toUpperCase()),
  ltrim: (a) => (isNull(arg(a, 0)) ? null : toText(a[0]).replace(/^\s+/, '')),
  rtrim: (a) => (isNull(arg(a, 0)) ? null : toText(a[0]).replace(/\s+$/, '')),
  replace: (a) => (isNull(arg(a, 0)) ? null : toText(a[0]).split(toText(arg(a, 1))).join(toText(arg(a, 2, '')))),
  space: (a) => ' '.repeat(Math.max(0, Math.trunc(toNumber(arg(a, 0))))),
  str: (a) => {
    if (isNull(arg(a, 0))) return null;
    const width = Math.trunc(toNumber(arg(a, 1, 10))), digits = Math.max(0, Math.min(15, Math.trunc(toNumber(arg(a, 2, 0)))));
    const s = roundHalfAway(toNumber(a[0]), digits).toFixed(digits);
    return s.length > width ? '*'.repeat(width) : s.padStart(width, ' ');
  },
  stuff: (a) => {
    if (isNull(arg(a, 0))) return null;
    const s = toText(a[0]);
    const start = Math.max(1, Math.trunc(toNumber(arg(a, 1, 1))));
    const del = Math.max(0, Math.trunc(toNumber(arg(a, 2, 0))));
    return s.slice(0, start - 1) + toText(arg(a, 3, '')) + s.slice(start - 1 + del);
  },
  substr: (a) => {
    if (isNull(arg(a, 0))) return null;
    const s = toText(a[0]);
    const start = Math.max(1, Math.trunc(toNumber(arg(a, 1, 1))));
    return s.substr(start - 1, Math.max(0, Math.trunc(toNumber(arg(a, 2, s.length)))));
  },
  uuid: (a) => {
    // the sandbox has no crypto: a random v4 id from Math.random is enough for a form's own ids
    const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16));
    hex[12] = '4';
    hex[16] = '89ab'[Math.floor(Math.random() * 4)];
    const id = `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}`;
    return toNumber(arg(a, 0, 0)) ? id : id.replace(/-/g, '');
  },
  wordnum: (a) => {
    if (isNull(arg(a, 0))) return null;
    const n = toNumber(a[0]);
    if (n < 0 || n >= 1e15) return '*'.repeat(10);
    const style = Math.trunc(toNumber(arg(a, 1, 0)));
    const whole = Math.floor(n), cents = Math.round((n - whole) * 100);
    if (style === 0) return words(whole);
    if (style === 1) return `${words(whole)} Dollars`;
    return `${words(whole)} Dollars And ${words(cents)} Cents`;
  },
  format: (a) => (a.length < 2 ? '' : a.slice(1).map((v) => formatWithPicture(toText(a[0]), v)).join('')),
  parse: (a) => parseWithPicture(toText(arg(a, 0)), toText(arg(a, 1))),
  encode: (a) => {
    const s = toText(arg(a, 0)), kind = toText(arg(a, 1, 'url')).toLowerCase();
    if (kind === 'url') return encodeURIComponent(s);
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, kind === 'xml' ? '&apos;' : '&#39;');
  },
  decode: (a) => {
    const s = toText(arg(a, 0)), kind = toText(arg(a, 1, 'url')).toLowerCase();
    if (kind === 'url') { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; } }
    return s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  },

  // dates and times (days from 1 Jan 1900; milliseconds)
  date: (_a, host) => { const d = nowParts(host); return dateToNum(d.getFullYear(), d.getMonth() + 1, d.getDate()); },
  date2num: (a) => (isNull(arg(a, 0)) ? null : parseDate(toText(a[0]), toText(arg(a, 1, DEFAULT_DATE)))),
  num2date: (a) => (isNull(arg(a, 0)) ? null : formatDate(toNumber(a[0]), toText(arg(a, 1, DEFAULT_DATE)))),
  datefmt: (a) => DATE_STYLES[Math.trunc(toNumber(arg(a, 0, 0)))] ?? DATE_STYLES[0],
  localdatefmt: (a) => DATE_STYLES[Math.trunc(toNumber(arg(a, 0, 0)))] ?? DATE_STYLES[0],
  isodate2num: (a) => {
    const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(toText(arg(a, 0)));
    return m ? dateToNum(Number(m[1]), Number(m[2]), Number(m[3])) : 0;
  },
  isotime2num: (a) => {
    const m = /(?:T|^)(\d{2}):?(\d{2}):?(\d{2})?(?:\.(\d{1,3}))?(Z|[-+]\d{2}:?\d{2})?$/.exec(toText(arg(a, 0)));
    if (!m) return 0;
    let ms = ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3] ?? 0)) * 1000 + Number((m[4] ?? '0').padEnd(3, '0'));
    if (m[5] && m[5] !== 'Z') {
      const sign = m[5][0] === '-' ? -1 : 1;
      const off = m[5].slice(1).replace(':', '');
      ms -= sign * (Number(off.slice(0, 2)) * 60 + Number(off.slice(2))) * 60_000;
    }
    return ms + 1;
  },
  time: (_a, host) => nowParts(host).getTime(),
  time2num: (a) => { const ms = parseTime(toText(arg(a, 0)), toText(arg(a, 1, DEFAULT_TIME))); return ms < 0 ? 0 : ms + 1; },
  num2time: (a) => (isNull(arg(a, 0)) ? null : formatTime(toNumber(a[0]) - 1 - new Date().getTimezoneOffset() * 60_000, toText(arg(a, 1, DEFAULT_TIME)))),
  num2gmtime: (a) => (isNull(arg(a, 0)) ? null : formatTime(toNumber(a[0]) - 1, toText(arg(a, 1, DEFAULT_TIME)))),
  timefmt: (a) => TIME_STYLES[Math.trunc(toNumber(arg(a, 0, 1)))] ?? TIME_STYLES[1],
  localtimefmt: (a) => TIME_STYLES[Math.trunc(toNumber(arg(a, 0, 1)))] ?? TIME_STYLES[1],

  // money
  apr: (a) => {
    const [p, pay, n] = [toNumber(arg(a, 0)), toNumber(arg(a, 1)), toNumber(arg(a, 2))];
    if (p <= 0 || pay <= 0 || n <= 0) throw new FormCalcError('Apr needs positive amounts');
    let r = 0.01;
    for (let i = 0; i < 200; i++) {
      const f = p * r / (1 - (1 + r) ** -n) - pay;
      const d = (p * (1 - (1 + r) ** -n) - p * r * n * (1 + r) ** (-n - 1)) / (1 - (1 + r) ** -n) ** 2;
      const next = r - f / d;
      if (!Number.isFinite(next)) break;
      if (Math.abs(next - r) < 1e-12) { r = next; break; }
      r = next;
    }
    return r * 12;
  },
  cterm: (a) => { const [r, fv, pv] = [toNumber(arg(a, 0)), toNumber(arg(a, 1)), toNumber(arg(a, 2))]; return Math.log(fv / pv) / Math.log(1 + r); },
  fv: (a) => { const [pay, r, n] = [toNumber(arg(a, 0)), toNumber(arg(a, 1)), toNumber(arg(a, 2))]; return r === 0 ? pay * n : pay * (((1 + r) ** n - 1) / r); },
  pv: (a) => { const [pay, r, n] = [toNumber(arg(a, 0)), toNumber(arg(a, 1)), toNumber(arg(a, 2))]; return r === 0 ? pay * n : pay * ((1 - (1 + r) ** -n) / r); },
  pmt: (a) => { const [p, r, n] = [toNumber(arg(a, 0)), toNumber(arg(a, 1)), toNumber(arg(a, 2))]; return r === 0 ? p / n : p * r / (1 - (1 + r) ** -n); },
  npv: (a) => { const r = toNumber(arg(a, 0)); return a.slice(1).reduce<number>((s, v, i) => s + toNumber(v) / (1 + r) ** (i + 1), 0); },
  rate: (a) => { const [fv, pv, n] = [toNumber(arg(a, 0)), toNumber(arg(a, 1)), toNumber(arg(a, 2))]; return (fv / pv) ** (1 / n) - 1; },
  term: (a) => { const [pay, r, fv] = [toNumber(arg(a, 0)), toNumber(arg(a, 1)), toNumber(arg(a, 2))]; return Math.log(1 + fv * r / pay) / Math.log(1 + r); },
  ipmt: (a) => amortise(a).interest,
  ppmt: (a) => amortise(a).principal,

  // measurements
  unittype: (a) => measurement(toText(arg(a, 0)))?.unit ?? 'in',
  unitvalue: (a) => {
    const m = measurement(toText(arg(a, 0)));
    if (!m) return 0;
    const from = PER_INCH[m.unit] ?? 1, to = PER_INCH[toText(arg(a, 1, m.unit)).toLowerCase()] ?? from;
    return (m.n / from) * to;
  },

  // the network: never from a form in InkLeaf
  get: () => { throw new FormCalcError('Forms can’t reach the internet in InkLeaf PDF'); },
  post: () => { throw new FormCalcError('Forms can’t reach the internet in InkLeaf PDF'); },
  put: () => { throw new FormCalcError('Forms can’t reach the internet in InkLeaf PDF'); },
};

/** Interest and principal paid over `count` payments starting at payment `first`. */
function amortise(a: FcValue[]): { interest: number; principal: number } {
  let balance = toNumber(arg(a, 0));
  const r = toNumber(arg(a, 1)), pay = toNumber(arg(a, 2));
  const first = Math.trunc(toNumber(arg(a, 3, 1))), count = Math.trunc(toNumber(arg(a, 4, 1)));
  let interest = 0, principal = 0;
  for (let i = 1; i < first + count && balance > 0; i++) {
    const int = balance * r;
    const prin = Math.min(pay - int, balance);
    if (i >= first) { interest += int; principal += prin; }
    balance -= prin;
  }
  return { interest, principal };
}

export { numToDate, formatDate };
