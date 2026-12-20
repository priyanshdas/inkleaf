// SPDX-License-Identifier: GPL-3.0-or-later
// Cropping by numbers: how much to take off each edge, in millimetres, inches
// or points, and which pages to do it on. Opened after a crop is drawn on the
// page (with the drawn box filled in) or straight from the menu.
//
// The margins are measured from the edges of the whole page as you see it, so
// "top" is always the top on screen, and pages of different sizes each lose
// the same margins rather than all being cut to one box.

import { msg, t } from '../shared/i18n';
import type { CropMargins, EditorDoc } from './document';
import { inPageSet, pageRangeControl } from './page-range';
import type { Box } from './types';
import { h, modal, toast } from './ui';

type Unit = 'mm' | 'in' | 'pt';
const PER_POINT: Record<Unit, number> = { mm: 25.4 / 72, in: 1 / 72, pt: 1 };
const STEP: Record<Unit, string> = { mm: '0.5', in: '0.01', pt: '1' };
const UNIT_KEY = 'inkleaf.cropUnit';

function savedUnit(): Unit {
  try {
    const u = localStorage.getItem(UNIT_KEY);
    if (u === 'mm' || u === 'in' || u === 'pt') return u;
  } catch {
    // storage can be switched off; millimetres it is
  }
  return 'mm';
}

/** A length in points, written in `unit` without needless decimals. */
function shown(points: number, unit: Unit): string {
  const v = points * PER_POINT[unit];
  const places = unit === 'in' ? 2 : unit === 'mm' ? 1 : 0;
  return String(Number(v.toFixed(places)));
}

/**
 * Opens the window for the page `pageId`. `drawn` is a box drawn on that page
 * (user space), used to fill the margins in. Returns true when pages were cropped.
 */
export async function cropWindow(doc: EditorDoc, pageId: string, drawn?: Box): Promise<boolean> {
  const page = doc.pages.find((p) => p.id === pageId);
  if (!page) return false;
  const total = doc.pages.length;
  const number = doc.pageIndex(pageId) + 1;
  const start = doc.cropMargins(page, drawn);
  // the full page as shown, for the size readout
  const sideways = doc.displayRotation(page) % 180 !== 0;
  const [vx0, vy0, vx1, vy1] = doc.info(page).view;
  const full = sideways ? { w: vy1 - vy0, h: vx1 - vx0 } : { w: vx1 - vx0, h: vy1 - vy0 };

  let unit = savedUnit();
  const unitSelect = h('select', { class: 'field-input crop-unit-select', 'aria-label': t('Unit') },
    new Option(t('Millimetres'), 'mm'), new Option(t('Inches'), 'in'), new Option(t('Points'), 'pt'));
  unitSelect.value = unit;

  // the margins, kept in points; the boxes show them in the chosen unit
  const points: CropMargins = { ...start };
  const sides: [keyof CropMargins, string][] = [['top', msg('Top')], ['bottom', msg('Bottom')], ['left', msg('Left')], ['right', msg('Right')]];
  const inputs = new Map<keyof CropMargins, HTMLInputElement>();
  for (const [side] of sides) {
    const input = h('input', { class: 'field-input crop-num', type: 'number', min: '0', step: STEP[unit], value: shown(points[side], unit), dir: 'ltr' });
    input.addEventListener('input', () => {
      const v = Number(input.value);
      points[side] = Number.isFinite(v) && v > 0 ? v / PER_POINT[unit] : 0;
      update();
    });
    inputs.set(side, input);
  }
  const result = h('p', { class: 'crop-result' });
  const update = () => {
    const w = full.w - points.left - points.right;
    const hgt = full.h - points.top - points.bottom;
    const ok = w >= 10 && hgt >= 10;
    result.classList.toggle('warn', !ok);
    result.textContent = ok
      ? t('Page {n} after cropping: {w} × {h} {unit}', { n: number, w: shown(w, unit), h: shown(hgt, unit), unit })
      : t('These margins leave nothing of page {n}.', { n: number });
  };
  unitSelect.addEventListener('change', () => {
    unit = unitSelect.value as Unit;
    try { localStorage.setItem(UNIT_KEY, unit); } catch { /* not kept */ }
    for (const [side, input] of inputs) {
      input.step = STEP[unit];
      input.value = shown(points[side], unit);
    }
    update();
  });
  update();

  const pages = pageRangeControl({ total, currentPage: number, startCurrent: true });
  const field = (label: string, input: HTMLElement) => h('label', { class: 'field' }, h('span', { class: 'field-label' }, t(label)), input);
  const body = h('div', { class: 'crop-exact' },
    h('p', { class: 'modal-text' }, t('How much to take off each edge of the page as you see it. Nothing is deleted: the crop can be removed again.')),
    h('div', { class: 'crop-exact-grid' }, ...sides.map(([side, label]) => field(label, inputs.get(side)!)), field(msg('Unit'), unitSelect)),
    result,
    pages.el);

  const cropped = doc.pages.some((p) => p.crop);
  const choice = await modal({
    title: t('Crop pages'),
    body,
    buttons: [
      ...(cropped ? [{ label: t('Remove crop'), value: 'remove', danger: true }] : []),
      { label: t('Cancel'), value: 'cancel' },
      { label: t('Crop'), value: 'ok', primary: true },
    ],
  });
  const targets = (): string[] | null => {
    if (pages.current()) return [pageId];
    const set = pages.value();
    if (!set) return null;
    return doc.pages.filter((_, i) => inPageSet(set, i, total)).map((p) => p.id);
  };
  if (choice === 'remove') {
    const ids = targets();
    if (!ids) return false;
    doc.setCrop(ids, null);
    return true;
  }
  if (choice !== 'ok') return false;
  const ids = targets();
  if (!ids) {
    toast(t('That list of pages couldn’t be read, so nothing was cropped.'), 'error');
    return false;
  }
  const w = full.w - points.left - points.right;
  const hgt = full.h - points.top - points.bottom;
  if (w < 10 || hgt < 10) {
    toast(t('Nothing was cropped: those margins would leave nothing of the page.'), 'error');
    return false;
  }
  return doc.setCropMargins(ids, points);
}
