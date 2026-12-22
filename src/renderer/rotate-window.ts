// SPDX-License-Identifier: GPL-3.0-or-later
// Rotate pages from All tools: which way to turn them and which pages, using
// the same page chooser as the crop and page decorations windows. The ribbon's
// Rotate left and Rotate right buttons still turn the pages picked in the
// thumbnails straight away.

import { t } from '../shared/i18n';
import type { EditorDoc } from './document';
import { inPageSet, pageRangeControl, type PageSet } from './page-range';
import { h, modal, toast } from './ui';

/** Page numbers written short, the way people type them: "1-3, 7". */
function asList(numbers: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < numbers.length; i++) {
    let j = i;
    while (j + 1 < numbers.length && numbers[j + 1] === numbers[j] + 1) j++;
    parts.push(j > i ? `${numbers[i]}-${numbers[j]}` : String(numbers[i]));
    i = j;
  }
  return parts.join(', ');
}

/**
 * Opens the window. `currentPageId` is the page on screen; `picked` the pages
 * picked in the thumbnails, which start out chosen when there are several.
 * Returns true when pages were turned.
 */
export async function rotateWindow(doc: EditorDoc, currentPageId: string, picked: string[]): Promise<boolean> {
  const total = doc.pages.length;
  const current = doc.pageIndex(currentPageId) + 1;
  const several = picked.length > 1
    ? { kind: 'list', list: asList(picked.map((id) => doc.pageIndex(id) + 1).filter((n) => n > 0)) } as PageSet
    : undefined;

  const angle = h('select', { class: 'field-input' },
    new Option(t('A quarter turn right'), '90'), new Option(t('Upside down'), '180'), new Option(t('A quarter turn left'), '-90'));
  const pages = pageRangeControl({ total, currentPage: current, set: several, startCurrent: !several });

  const choice = await modal({
    title: t('Rotate pages'),
    body: h('div', { class: 'rotate-pages' },
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, t('Turn')), angle),
      pages.el),
    buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Rotate'), value: 'ok', primary: true }],
  });
  if (choice !== 'ok') return false;

  let ids: string[];
  if (pages.current()) {
    ids = [currentPageId];
  } else {
    const set = pages.value();
    if (!set) {
      toast(t('That list of pages couldn’t be read, so nothing was turned.'), 'error');
      return false;
    }
    ids = doc.pages.filter((_, i) => inPageSet(set, i, total)).map((p) => p.id);
  }
  if (!ids.length) return false;
  doc.rotatePages(ids, Number(angle.value));
  return true;
}
