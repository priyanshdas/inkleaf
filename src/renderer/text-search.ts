// SPDX-License-Identifier: GPL-3.0-or-later
// Comparing Arabic text the way a person types it.
//
// The same Arabic word can sit in a PDF in several forms: with or without the
// hamza, with the alef written as أ or ا, with a teh marbuta or a heh, with
// harakat, with a tatweel drawn between letters, or as presentation forms
// (U+FE70 and up) that a shaped line leaves behind. A person types one of them
// and expects to find the others. This module folds both sides to one form and
// keeps a map from the folded text back to the original, so a hit can still be
// drawn on the page and replaced in the file.

/** Harakat, Quranic marks and the tatweel: they change nothing about the word. */
const MARKS = /[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u0640]/;
/**
 * Letters that one Arabic document writes one way and another writes another
 * way: the alef with a hamza or a madda against a bare alef, the Persian yeh
 * and heh that some producers substitute, the keheh for a kaf, the teh marbuta
 * against a heh. A search for one should find the other.
 */
const LETTERS: Record<string, string> = {
  '\u0622': '\u0627', '\u0623': '\u0627', '\u0625': '\u0627', '\u0671': '\u0627',
  '\u0649': '\u064a', '\u06cc': '\u064a', '\u06d2': '\u064a', '\u0626': '\u064a',
  '\u0629': '\u0647', '\u06be': '\u0647', '\u06c1': '\u0647', '\u06d5': '\u0647',
  '\u06a9': '\u0643',
  '\u0624': '\u0648',
};

/** Arabic-Indic and Persian digits, read as the digits on the keyboard. */
const DIGITS: Record<string, string> = {};
for (let i = 0; i < 10; i++) {
  DIGITS[String.fromCharCode(0x660 + i)] = String(i);
  DIGITS[String.fromCharCode(0x6f0 + i)] = String(i);
}
/** Joiners and direction marks: invisible, and they would split a word. */
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

export interface Folded {
  /** The folded text: what is compared. */
  text: string;
  /** For each character of `text`, where it came from in the source string. */
  map: number[];
}

/**
 * Folds a string to the form searches compare, and remembers where each
 * character came from. NFKC turns presentation forms and the lam-alef ligature
 * into ordinary letters; one source character can become two, and both keep
 * the same source index.
 */
export function foldWithMap(source: string, lower = true): Folded {
  let text = '';
  const map: number[] = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (MARKS.test(ch) || INVISIBLE.test(ch)) continue;
    let out = ch.normalize('NFKC');
    if (out.length === 1) out = LETTERS[out] ?? DIGITS[out] ?? out;
    if (lower) out = out.toLowerCase();
    for (let k = 0; k < out.length; k++) {
      text += out[k];
      map.push(i);
    }
  }
  return { text, map };
}

/** The folded text alone, for comparing a query with what it is looking for. */
export function fold(source: string, lower = true): string {
  return foldWithMap(source, lower).text;
}


/**
 * The text a line should be given when a hit is replaced by `typed`: the
 * characters that differ come from what was typed, and every character that is
 * the same word written another way (a hamza the file draws, a Persian yeh, a
 * teh marbuta) keeps the character the page already has. Replacing a word with
 * itself therefore changes nothing at all, and replacing one word with another
 * changes only the letters that actually differ.
 */
export function preserve(original: string, typed: string): string {
  const a = foldWithMap(original, false);
  const b = foldWithMap(typed, false);
  if (a.text === b.text) return original;
  // walked by the typed text's own characters, in order: a mark the person
  // typed has no fold position of its own, and dropping it (or taking the
  // page's form for a letter they marked) is what flattened every lam-alef
  // to لا. A letter keeps the page's form only when it is the plain letter
  // and the page has one left to pair it with; everything else is theirs.
  let out = '';
  let i = 0;
  for (let j = 0; j < typed.length; j++) {
    const ch = typed[j];
    const folded = ch.normalize('NFKC');
    if (!folded.length || !b.text.includes(folded)) {
      // a mark, a tatweel, or a letter that folds away: appended as typed
      out += ch;
      continue;
    }
    if (folded !== ch) {
      // marked (أ, إ, آ, a Persian yeh): the mark is theirs
      out += ch;
      continue;
    }
    // the plain letter: keep the page's form only when the two words are the
    // same word written another way - the same letters, or one with letters
    // added. A different word pairs nothing, or a page's إ would turn a typed
    // لا into لإ; and a word with letters added keeps the forms it inherited
    // (ایجار -> ایجارات), which is the case that matters most in practice.
    const sameWord = a.text.length === b.text.length
      || b.text.startsWith(a.text) || a.text.startsWith(b.text);
    if (!sameWord) {
      out += ch;
      continue;
    }
    let at = -1;
    for (let k = i; k < a.text.length; k++) if (a.text[k] === folded) { at = k; break; }
    if (at >= 0) {
      out += original[a.map[at]];
      i = at + 1;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Where `needle` sits in `hay`, as [from, to) pairs, stepping past each hit so
 * they never overlap. Both sides are already folded.
 */
export function findRanges(hay: string, needle: string): [number, number][] {
  const found: [number, number][] = [];
  if (!needle) return found;
  const step = Math.max(1, needle.length);
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + step)) {
    found.push([at, at + needle.length]);
  }
  return found;
}
