// SPDX-License-Identifier: GPL-3.0-or-later
// Which pages something applies to: every page, odd or even pages, or a list
// typed the way people write it ("1-3, 7, 10-"). One small control used by the
// page decorations window and the crop window, so both read the same way.

import { msg, t } from '../shared/i18n';
import { h } from './ui';

export interface PageSet {
  kind: 'all' | 'odd' | 'even' | 'list';
  /** For 'list': page numbers as typed, counted from 1. */
  list?: string;
}

export const ALL_PAGES: PageSet = { kind: 'all' };

/** Arabic-Indic and Persian digits read as the digits they are. */
function westernDigits(text: string): string {
  return text
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/**
 * Reads a typed list of pages. Gives the page numbers (from 1, in order, each
 * once) or null when part of it can't be read or names no page that exists.
 * "5-" runs to the last page; "-3" starts at the first.
 */
export function parsePageList(text: string, total: number): number[] | null {
  const parts = westernDigits(text).split(/[,;،]/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const pages = new Set<number>();
  for (const part of parts) {
    const m = /^(\d*)\s*[-–—]\s*(\d*)$/.exec(part);
    if (m) {
      const from = m[1] ? Number(m[1]) : 1;
      const to = m[2] ? Number(m[2]) : total;
      if (!m[1] && !m[2]) return null;
      const [a, b] = from <= to ? [from, to] : [to, from];
      for (let n = Math.max(1, a); n <= Math.min(total, b); n++) pages.add(n);
    } else if (/^\d+$/.test(part)) {
      const n = Number(part);
      if (n >= 1 && n <= total) pages.add(n);
    } else {
      return null;
    }
  }
  return pages.size ? [...pages].sort((a, b) => a - b) : null;
}

/** Whether page `index` (from 0) of `total` is in the set. */
export function inPageSet(set: PageSet | undefined, index: number, total: number): boolean {
  if (!set || set.kind === 'all') return true;
  const n = index + 1;
  if (set.kind === 'odd') return n % 2 === 1;
  if (set.kind === 'even') return n % 2 === 0;
  return parsePageList(set.list ?? '', total)?.includes(n) ?? false;
}

export interface PageRangeControl {
  el: HTMLElement;
  /** The set chosen, or null while a typed list can't be read. */
  value(): PageSet | null;
  /** 'current' when "This page" is picked, for windows that offer it. */
  current(): boolean;
}

/**
 * The control itself. `current` adds a "This page" choice (picked first when
 * `startCurrent` is set); `total` checks a typed list as it is typed.
 */
export function pageRangeControl(opts: { set?: PageSet; total: number; currentPage?: number; startCurrent?: boolean }): PageRangeControl {
  const { total } = opts;
  const choices: [string, string][] = [
    ...(opts.currentPage ? [['current', t('This page ({n})', { n: opts.currentPage })] as [string, string]] : []),
    ['all', t('All pages')],
    ['odd', t('Odd pages')],
    ['even', t('Even pages')],
    ['list', t('Pages…')],
  ];
  const select = h('select', { class: 'field-input range-kind' }, ...choices.map(([v, label]) => new Option(label, v)));
  select.value = opts.startCurrent && opts.currentPage ? 'current' : opts.set?.kind ?? 'all';
  const list = h('input', {
    class: 'field-input range-list', value: opts.set?.list ?? '', placeholder: t('e.g. 1-3, 7'),
    dir: 'ltr', inputmode: 'numeric', 'aria-label': t('Pages'),
  });
  const note = h('span', { class: 'field-hint range-note' });
  const sync = () => {
    const typed = select.value === 'list';
    list.hidden = !typed;
    if (!typed) {
      note.textContent = '';
      note.classList.remove('warn');
      return;
    }
    const pages = parsePageList(list.value, total);
    note.classList.toggle('warn', !pages && !!list.value.trim());
    note.textContent = pages
      ? t('{count, plural, one {# page} other {# pages}}', { count: pages.length })
      : list.value.trim() ? t('Use page numbers from 1 to {total}, like 1-3, 7.', { total }) : '';
  };
  select.addEventListener('change', () => {
    sync();
    if (select.value === 'list') list.focus();
  });
  list.addEventListener('input', sync);
  sync();
  return {
    el: h('div', { class: 'range-control' }, h('span', { class: 'field-label' }, t(msg('Pages'))), h('div', { class: 'range-row' }, select, list), note),
    value() {
      if (select.value === 'current' || select.value === 'all') return ALL_PAGES;
      if (select.value === 'list') return parsePageList(list.value, total) ? { kind: 'list', list: list.value.trim() } : null;
      return { kind: select.value as 'odd' | 'even' };
    },
    current: () => select.value === 'current',
  };
}
