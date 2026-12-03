// SPDX-License-Identifier: GPL-3.0-or-later
// XFA picture clauses: the patterns forms use to show and read dates, times,
// numbers and text, like "MM/DD/YYYY", "h:MM A" or "zzz,zz9.99".
//
// Dates are counted the FormCalc way: day 1 is 1 January 1900. Times are
// milliseconds since midnight. Only English names are built in for now; a
// form's own locale set can add others later.

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** A date picture's letters, longest first, so "MMMM" wins over "MM". */
const DATE_SYMBOLS = ['YYYY', 'YY', 'MMMM', 'MMM', 'MM', 'M', 'DD', 'D', 'JJJ', 'J', 'EEEE', 'EEE', 'EE', 'E', 'e', 'G', 'w', 'WW'];
const TIME_SYMBOLS = ['HH', 'H', 'hh', 'h', 'kk', 'k', 'KK', 'K', 'MM', 'M', 'SS', 'S', 'FFF', 'A', 'Z', 'z'];

const DAY_MS = 86_400_000;
/** 1 January 1900 is day 1. */
const EPOCH = Date.UTC(1900, 0, 1) - DAY_MS;

export function dateToNum(year: number, month: number, day: number): number {
  const ms = Date.UTC(year, month - 1, day);
  if (Number.isNaN(ms) || year < 1900) return 0;
  return Math.round((ms - EPOCH) / DAY_MS);
}

export function numToDate(n: number): { year: number; month: number; day: number; weekday: number; yearDay: number } {
  const d = new Date(EPOCH + Math.floor(n) * DAY_MS);
  const yearDay = Math.round((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY_MS) + 1;
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay(), yearDay };
}

/** The picture split into symbols and the literal text between them ('quoted' text is literal too). */
function tokens(picture: string, symbols: string[]): { symbol?: string; text?: string }[] {
  const out: { symbol?: string; text?: string }[] = [];
  let i = 0;
  while (i < picture.length) {
    if (picture[i] === "'") {
      const end = picture.indexOf("'", i + 1);
      const text = end < 0 ? picture.slice(i + 1) : picture.slice(i + 1, end);
      out.push({ text: text || "'" });
      i = end < 0 ? picture.length : end + 1;
      continue;
    }
    const symbol = symbols.find((s) => picture.startsWith(s, i));
    if (symbol) {
      out.push({ symbol });
      i += symbol.length;
    } else {
      out.push({ text: picture[i] });
      i++;
    }
  }
  return out;
}

const pad = (n: number, width: number) => String(Math.trunc(n)).padStart(width, '0');

export function formatDate(n: number, picture: string): string {
  if (n < 1) return '';
  const d = numToDate(n);
  return tokens(picture, DATE_SYMBOLS).map((t) => {
    switch (t.symbol) {
      case undefined: return t.text;
      case 'YYYY': return pad(d.year, 4);
      case 'YY': return pad(d.year % 100, 2);
      case 'MMMM': return MONTHS[d.month - 1];
      case 'MMM': return MONTHS[d.month - 1].slice(0, 3);
      case 'MM': return pad(d.month, 2);
      case 'M': return String(d.month);
      case 'DD': return pad(d.day, 2);
      case 'D': return String(d.day);
      case 'JJJ': return pad(d.yearDay, 3);
      case 'J': return String(d.yearDay);
      case 'EEEE': return DAYS[d.weekday];
      case 'EEE': return DAYS[d.weekday].slice(0, 3);
      case 'EE': return pad(d.weekday + 1, 2);
      case 'E': return String(d.weekday + 1);
      case 'e': return String(d.weekday === 0 ? 7 : d.weekday);
      case 'G': return d.year > 0 ? 'AD' : 'BC';
      default: return '';
    }
  }).join('');
}

/** Reads a date written the way `picture` says. 0 when it doesn't fit. */
export function parseDate(text: string, picture: string): number {
  let year = 1900, month = 1, day = 1, at = 0;
  const s = text.trim();
  const digits = (min: number, max: number) => {
    const m = new RegExp(`^\\d{${min},${max}}`).exec(s.slice(at));
    if (!m) throw new Error('no');
    at += m[0].length;
    return Number(m[0]);
  };
  const name = (list: string[], short: boolean) => {
    const rest = s.slice(at).toLowerCase();
    const i = list.findIndex((n) => rest.startsWith((short ? n.slice(0, 3) : n).toLowerCase()));
    if (i < 0) throw new Error('no');
    at += short ? 3 : list[i].length;
    return i;
  };
  try {
    for (const t of tokens(picture, DATE_SYMBOLS)) {
      switch (t.symbol) {
        case undefined:
          if (s.slice(at, at + t.text!.length).toLowerCase() !== t.text!.toLowerCase()) return 0;
          at += t.text!.length;
          break;
        case 'YYYY': year = digits(4, 4); break;
        case 'YY': { const y = digits(2, 2); year = y < 30 ? 2000 + y : 1900 + y; break; }
        case 'MMMM': month = name(MONTHS, false) + 1; break;
        case 'MMM': month = name(MONTHS, true) + 1; break;
        case 'MM': month = digits(2, 2); break;
        case 'M': month = digits(1, 2); break;
        case 'DD': day = digits(2, 2); break;
        case 'D': day = digits(1, 2); break;
        case 'EEEE': name(DAYS, false); break;
        case 'EEE': name(DAYS, true); break;
        case 'J': case 'JJJ': { const yd = digits(1, 3); month = 1; day = yd; break; }
        default: digits(1, 2);
      }
    }
  } catch {
    return 0;
  }
  if (at !== s.length || month < 1 || month > 12 || day < 1) return 0;
  const n = dateToNum(year, month, day);
  const back = numToDate(n);
  // 31 February isn't a date
  if (!picture.includes('J') && (back.month !== month || back.day !== day)) return 0;
  return n;
}

/** Milliseconds since midnight as `picture` says (local time unless `gmt`). */
export function formatTime(ms: number, picture: string): string {
  const day = ((Math.floor(ms) % DAY_MS) + DAY_MS) % DAY_MS;
  const h = Math.floor(day / 3_600_000), m = Math.floor(day / 60_000) % 60, sec = Math.floor(day / 1000) % 60, f = day % 1000;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return tokens(picture, TIME_SYMBOLS).map((t) => {
    switch (t.symbol) {
      case undefined: return t.text;
      case 'HH': return pad(h, 2);
      case 'H': return String(h);
      case 'hh': return pad(h12, 2);
      case 'h': return String(h12);
      case 'kk': return pad(h === 0 ? 24 : h, 2);
      case 'k': return String(h === 0 ? 24 : h);
      case 'KK': return pad(h % 12, 2);
      case 'K': return String(h % 12);
      case 'MM': return pad(m, 2);
      case 'M': return String(m);
      case 'SS': return pad(sec, 2);
      case 'S': return String(sec);
      case 'FFF': return pad(f, 3);
      case 'A': return h < 12 ? 'AM' : 'PM';
      case 'Z': case 'z': return 'GMT';
      default: return '';
    }
  }).join('');
}

/** Reads a time; milliseconds since midnight, or -1 when it doesn't fit. */
export function parseTime(text: string, picture: string): number {
  let h = 0, m = 0, sec = 0, f = 0, pm: boolean | null = null, at = 0, twelve = false;
  const s = text.trim();
  const digits = (min: number, max: number) => {
    const r = new RegExp(`^\\d{${min},${max}}`).exec(s.slice(at));
    if (!r) throw new Error('no');
    at += r[0].length;
    return Number(r[0]);
  };
  try {
    for (const t of tokens(picture, TIME_SYMBOLS)) {
      switch (t.symbol) {
        case undefined:
          if (s.slice(at, at + t.text!.length) !== t.text) return -1;
          at += t.text!.length;
          break;
        case 'HH': case 'kk': h = digits(2, 2) % 24; break;
        case 'H': case 'k': h = digits(1, 2) % 24; break;
        case 'hh': case 'KK': h = digits(2, 2); twelve = true; break;
        case 'h': case 'K': h = digits(1, 2); twelve = true; break;
        case 'MM': m = digits(2, 2); break;
        case 'M': m = digits(1, 2); break;
        case 'SS': sec = digits(2, 2); break;
        case 'S': sec = digits(1, 2); break;
        case 'FFF': f = digits(3, 3); break;
        case 'A': {
          const ap = s.slice(at, at + 2).toUpperCase();
          if (ap !== 'AM' && ap !== 'PM') return -1;
          pm = ap === 'PM';
          at += 2;
          break;
        }
        case 'Z': case 'z':
          if (s.slice(at, at + 3).toUpperCase() === 'GMT') at += 3;
          break;
      }
    }
  } catch {
    return -1;
  }
  if (at !== s.length || m > 59 || sec > 59) return -1;
  if (twelve) {
    if (h < 1 || h > 12) return -1;
    if (pm !== null) h = (h % 12) + (pm ? 12 : 0);
  }
  return ((h * 60 + m) * 60 + sec) * 1000 + f;
}

// --- numbers ----------------------------------------------------------------

/**
 * A number shown with a numeric picture: 9 is a digit (0 when there's none),
 * z a digit or nothing, Z a digit or a space, "," a grouping comma shown only
 * among digits, "." or "v" the decimal point, $ and other text as written,
 * s or - for the sign, CR/DB for negative amounts, E for an exponent.
 */
export function formatNumber(value: number, picture: string): string {
  return withLiterals(picture, (p) => formatNumberPlain(value, p));
}

function formatNumberPlain(value: number, picture: string): string {
  if (!Number.isFinite(value)) return '';
  const dot = picture.search(/[.vV]/);
  const intPart = dot < 0 ? picture : picture.slice(0, dot);
  const fracPart = dot < 0 ? '' : picture.slice(dot + 1);
  const fracDigits = (fracPart.match(/[9zZ8]/g) ?? []).length;
  const negative = value < 0;
  const rounded = roundHalfAway(Math.abs(value), fracDigits);
  const [whole, frac = ''] = rounded.toFixed(fracDigits).split('.');

  // the whole part, right to left. A lone "0" counts as no digits, so
  // "zzz.99" shows 0.5 as ".50" while "zz9.99" shows "0.50"
  const intSlots = (intPart.match(/[9zZ8]/g) ?? []).length;
  const digits = whole === '0' ? '' : whole;
  if (digits.length > intSlots) return '*'.repeat(Math.max(1, picture.length));
  let wi = digits.length - 1;
  const left: string[] = [];
  for (let i = intPart.length - 1; i >= 0; i--) {
    const c = intPart[i];
    const nineToLeft = /[98]/.test(intPart.slice(0, i));
    if (c === '9' || c === '8') {
      left.push(wi >= 0 ? digits[wi] : '0');
      wi--;
    } else if (c === 'z' || c === 'Z') {
      if (wi >= 0) left.push(digits[wi]);
      else if (nineToLeft) left.push('0');
      else if (c === 'Z') left.push(' ');
      wi--;
    } else if (c === ',') {
      // only between digits that are shown
      if (wi >= 0 || nineToLeft) left.push(',');
      else if (/Z/.test(intPart.slice(0, i))) left.push(' ');
    } else if (c === 's' || c === '-') {
      left.push(negative ? '-' : '');
    } else if (c === 'S') {
      left.push(negative ? '-' : '+');
    } else {
      left.push(c);
    }
  }
  let out = left.reverse().join('');

  if (dot >= 0) {
    out += picture[dot] === '.' ? '.' : '';
    let fi = 0;
    for (const c of fracPart) {
      if (c === '9' || c === '8' || c === 'z' || c === 'Z') out += frac[fi++] ?? '0';
      else if (c === 'C' || c === 'R' || c === 'D' || c === 'B') continue;
      else if (c === 's' || c === '-') out += negative ? '-' : '';
      else if (c === 'S') out += negative ? '-' : '+';
      else out += c;
    }
  }
  if (/CR$/i.test(picture)) out += negative ? 'CR' : '  ';
  else if (/DB$/i.test(picture)) out += negative ? 'DB' : '  ';
  else if (negative && !/[sS-]/.test(picture) && Number(rounded) !== 0) out = `-${out}`;
  return out;
}

export function roundHalfAway(value: number, digits: number): number {
  const f = 10 ** digits;
  const scaled = Math.abs(value) * f;
  // tiny nudge so 1.005 rounds to 1.01, as people expect
  const r = Math.floor(scaled + 0.5 + 1e-9) / f;
  return value < 0 ? -r : r;
}

/** Reads a number written with a numeric picture; NaN when it doesn't fit. */
export function parseNumber(text: string, picture: string): number {
  let s = text.trim();
  // quoted text in the picture ('Tax @ ') is taken out of the text as written
  for (const m of picture.matchAll(/'((?:[^']|'')*)'/g)) {
    const literal = m[1].replace(/''/g, "'");
    if (literal) s = s.split(literal).join('');
  }
  picture = picture.replace(/'((?:[^']|'')*)'/g, '');
  const negative = /^-|-$|^\(.*\)$|CR$|DB$/i.test(s);
  const literals = picture.replace(/[9zZ8.,vVsS\-]|CR|DB|E/g, '');
  for (const ch of new Set(literals)) s = s.split(ch).join('');
  s = s.replace(/[(),\s]|CR$|DB$/gi, '').replace(/^[-+]|[-+]$/g, '');
  if (!/^\d*\.?\d*$/.test(s) || !/\d/.test(s)) return NaN;
  const n = Number(s);
  return negative ? -n : n;
}

// --- text ---------------------------------------------------------------------

/** Text with a text picture: 9 a digit, A a letter, X any character, O a letter or digit, the rest as written. */
export function formatText(value: string, picture: string): string {
  return withLiterals(picture, (p) => formatTextPlain(value, p));
}

function formatTextPlain(value: string, picture: string): string {
  let vi = 0;
  let out = '';
  for (const c of picture) {
    if ('9AXOt0'.includes(c)) {
      out += value[vi++] ?? '';
    } else {
      out += c;
    }
  }
  return out;
}

export function parseText(text: string, picture: string): string | null {
  let ti = 0;
  let out = '';
  for (const c of picture) {
    const ch = text[ti];
    if (c === '9') { if (!ch || !/\d/.test(ch)) return null; out += ch; ti++; }
    else if (c === 'A') { if (!ch || !/\p{L}/u.test(ch)) return null; out += ch; ti++; }
    else if (c === 'O' || c === '0') { if (!ch || !/[\p{L}\d]/u.test(ch)) return null; out += ch; ti++; }
    else if (c === 'X' || c === 't') { if (ch === undefined) return null; out += ch; ti++; }
    else { if (ch !== c) return null; ti++; }
  }
  return ti === text.length ? out : null;
}

// --- pictures with a category: date{…}, time{…}, num{…}, text{…} -----------------

export type PictureKind = 'date' | 'time' | 'datetime' | 'num' | 'text' | 'zero' | 'null';

/** One picture clause, or the first of several separated by "|". */
export function splitPicture(picture: string): { kind: PictureKind | null; body: string }[] {
  // alternatives are separated by "|", outside quotes and braces:
  // null{'none'}|num{z9.99}|'Tax 'z9.99'%'
  const parts: string[] = [];
  let quoted = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < picture.length; i++) {
    const c = picture[i];
    if (c === "'") quoted = !quoted;
    else if (!quoted && c === '{') depth++;
    else if (!quoted && c === '}') depth = Math.max(0, depth - 1);
    else if (!quoted && depth === 0 && c === '|') {
      parts.push(picture.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(picture.slice(start));
  const out: { kind: PictureKind | null; body: string }[] = [];
  for (const part of parts) {
    const m = /^\s*(date|time|datetime|num|text|zero|null)(?:\([^)]*\))?\{([\s\S]*)\}\s*$/.exec(part);
    if (m) out.push({ kind: m[1] as PictureKind, body: m[2] });
    else if (part.trim()) out.push({ kind: null, body: part });
  }
  if (!out.length) out.push({ kind: null, body: picture });
  return out;
}

/**
 * The picture to use for a value: the "null" alternative for no value, the
 * "zero" one for 0 (when the picture has them), otherwise the first of the rest.
 */
export function pictureFor(picture: string, value: string | number | null): { kind: PictureKind | null; body: string } {
  const all = splitPicture(picture);
  if (value === null || value === '') return all.find((p) => p.kind === 'null') ?? { kind: 'null', body: '' };
  if (Number(value) === 0 && String(value).trim() !== '') {
    const zero = all.find((p) => p.kind === 'zero');
    if (zero) return zero;
  }
  return all.find((p) => p.kind !== 'null' && p.kind !== 'zero') ?? all[0];
}

/** Quoted text in a picture ('Tax @ ') is shown as written: it's swapped out while the rest is worked through. */
function withLiterals(picture: string, work: (picture: string) => string): string {
  const literals: string[] = [];
  const plain = picture.replace(/'((?:[^']|'')*)'/g, (_, text: string) => {
    literals.push(text.replace(/''/g, "'"));
    return String.fromCharCode(0xe000 + literals.length - 1);
  });
  if (!literals.length) return work(picture);
  return work(plain).replace(/[\ue000-\ue0ff]/g, (c) => literals[c.charCodeAt(0) - 0xe000] ?? '');
}

/** The text a picture shows on its own: a "null" alternative's 'No value', say. */
export function literalText(picture: string): string {
  return withLiterals(picture, (p) => p);
}

/** What kind of picture a bare one (no category) most likely is. */
export function guessKind(picture: string): 'date' | 'time' | 'num' | 'text' {
  // quoted text ('State Tax @ ') says nothing about the kind
  const body = picture.replace(/'((?:[^']|'')*)'/g, '');
  if (/[YMDJE]/.test(body) && !/[9z]/.test(body)) return 'date';
  if (/[hHkKS]/.test(body) && !/[9z]/.test(body)) return 'time';
  if (/[9zZ]/.test(body) && /^[9zZ8.,vV$sS\-\s€£¥%()CRDBE]+$/.test(body)) return 'num';
  return 'text';
}
