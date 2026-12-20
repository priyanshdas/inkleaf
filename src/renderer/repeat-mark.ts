// SPDX-License-Identifier: GPL-3.0-or-later
// Putting one mark on every page, or on the pages you pick: a white-out box
// over a coloured band, a stamp, a logo, a line of text. Each copy is a mark
// of its own, so it can be moved or deleted on its own page afterwards.
//
// A copy goes in the same place on the paper. When pages differ in size, it
// keeps its distance from the nearest corner, so a footer band stays at the
// bottom of a taller page and a logo on the right stays on the right.

import { t } from '../shared/i18n';
import type { EditorDoc } from './document';
import { annotBounds, moveAnnot, newId } from './geometry';
import { describePages, parseRanges } from './page-tools';
import type { Annot } from './types';
import { h, modal } from './ui';

/** Marks that can be put on other pages. Not form fields (their names must differ), notes, edited words or other apps' marks. */
export function canRepeat(a: Annot): boolean {
  return a.type !== 'field' && a.type !== 'note' && a.type !== 'replace' && a.type !== 'other' && !(a.type === 'image' && a.native);
}

/**
 * Copies of `a` (on page `from`) for each page in `to`, placed as described above.
 * Returned by page id; the page it's already on is skipped.
 */
export function copiesFor(doc: EditorDoc, from: string, a: Annot, to: readonly string[]): Map<string, Annot> {
  const source = doc.page(from);
  const copies = new Map<string, Annot>();
  if (!source) return copies;
  const sb = doc.viewBox(source);
  const box = annotBounds(a);
  // which corner it's nearest to, on the page it's on
  const right = box.x + box.w / 2 > sb.x + sb.w / 2;
  const top = box.y + box.h / 2 > sb.y + sb.h / 2;
  for (const id of to) {
    if (id === from) continue;
    const page = doc.page(id);
    if (!page) continue;
    const tb = doc.viewBox(page);
    const dx = right ? tb.x + tb.w - (sb.x + sb.w) : tb.x - sb.x;
    const dy = top ? tb.y + tb.h - (sb.y + sb.h) : tb.y - sb.y;
    copies.set(id, { ...moveAnnot(structuredClone(a), dx, dy), id: newId('a') } as Annot);
  }
  return copies;
}

/** Asks where to, then puts a copy of the mark on each of those pages, as one step to undo. */
export async function repeatMark(doc: EditorDoc, from: string, a: Annot): Promise<number> {
  const count = doc.pages.length;
  const here = doc.pageIndex(from);
  const others = Array.from({ length: count }, (_, i) => i).filter((i) => i !== here);
  const every = h('input', { type: 'radio', name: 'repeat-where', value: 'all', checked: true }) as HTMLInputElement;
  const some = h('input', { type: 'radio', name: 'repeat-where', value: 'some' }) as HTMLInputElement;
  const pages = h('input', {
    type: 'text', class: 'field-input', value: describePages(others), spellcheck: 'false',
    'aria-label': t('Pages'), placeholder: t('For example 2-5, 8'),
  }) as HTMLInputElement;
  const problem = h('p', { class: 'field-error', role: 'alert' });
  pages.addEventListener('focus', () => { some.checked = true; });
  let chosen: number[] = [];

  const answer = await modal({
    title: t('Put on other pages'),
    body: h('div', { class: 'repeat-mark' },
      h('p', { class: 'modal-text' }, t('A copy goes in the same place on each page. Each copy can be moved or deleted on its own afterwards.')),
      h('label', { class: 'radio-row' }, every, t('All the other pages ({count})', { count: others.length })),
      h('label', { class: 'radio-row' }, some, t('These pages:')),
      pages,
      problem),
    buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Put on pages'), value: 'ok', primary: true }],
    validate: () => {
      if (every.checked) {
        chosen = others;
        return true;
      }
      const parsed = parseRanges(pages.value, count);
      if (typeof parsed === 'string') {
        problem.textContent = parsed;
        pages.focus();
        return false;
      }
      chosen = [...new Set(parsed.flat())].filter((i) => i !== here);
      if (!chosen.length) {
        problem.textContent = t('Pick at least one page other than this one.');
        return false;
      }
      return true;
    },
  });
  if (answer !== 'ok' || !chosen.length) return 0;
  const copies = copiesFor(doc, from, a, chosen.map((i) => doc.pages[i].id));
  for (const [pageId, copy] of copies) doc.addAnnot(pageId, copy);
  if (copies.size) doc.commit();
  return copies.size;
}
