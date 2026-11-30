// SPDX-License-Identifier: GPL-3.0-or-later
// The sidebar's inner edge can be dragged to make it wider, so long bookmark
// names and big thumbnails have room. The width is remembered. Keyboard:
// focus the edge with Tab, then the arrow keys; Home puts it back.

import { t } from '../shared/i18n';
import { h } from './ui';

const KEY = 'inkleaf.sidebar-width';
const NORMAL = 212;
const NARROWEST = 170;

/** As wide as it may get: 600px, and never more than half the window. */
const widest = () => Math.max(NARROWEST, Math.min(600, Math.round(window.innerWidth / 2)));
const clamp = (w: number) => Math.round(Math.min(widest(), Math.max(NARROWEST, w)));

export function sidebarResizer(app: HTMLElement, sidebar: HTMLElement, workspace: HTMLElement) {
  let width = NORMAL;
  try {
    const saved = Number(localStorage.getItem(KEY));
    if (saved) width = clamp(saved);
  } catch { /* the usual width, then */ }

  const edge = h('div', {
    class: 'side-resize', role: 'separator', tabindex: '0',
    'aria-orientation': 'vertical', 'aria-label': t('Sidebar width'),
    'aria-valuemin': String(NARROWEST), title: t('Drag to resize. Double-click for the usual width.'),
  });
  sidebar.append(edge);

  const apply = (w: number, keep: boolean) => {
    width = clamp(w);
    app.style.setProperty('--side-w', `${width}px`);
    edge.setAttribute('aria-valuenow', String(width));
    edge.setAttribute('aria-valuemax', String(widest()));
    if (keep) {
      try { localStorage.setItem(KEY, String(width)); } catch { /* fine: it's just not remembered */ }
    }
  };
  apply(width, false);

  edge.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    edge.setPointerCapture(e.pointerId);
    edge.classList.add('dragging');
    workspace.classList.add('resizing');
    const rtl = getComputedStyle(sidebar).direction === 'rtl';
    const box = sidebar.getBoundingClientRect();
    const move = (ev: PointerEvent) => apply(rtl ? box.right - ev.clientX : ev.clientX - box.left, false);
    const done = () => {
      edge.removeEventListener('pointermove', move);
      edge.classList.remove('dragging');
      workspace.classList.remove('resizing');
      apply(width, true);
      // the pages pane and the page view fit themselves to the new space
      window.dispatchEvent(new Event('resize'));
    };
    edge.addEventListener('pointermove', move);
    edge.addEventListener('pointerup', done, { once: true });
    edge.addEventListener('pointercancel', done, { once: true });
  });
  edge.addEventListener('dblclick', () => {
    apply(NORMAL, true);
    window.dispatchEvent(new Event('resize'));
  });
  edge.addEventListener('keydown', (e) => {
    const rtl = getComputedStyle(sidebar).direction === 'rtl';
    const step = e.shiftKey ? 64 : 16;
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = width + (rtl ? -step : step);
    else if (e.key === 'ArrowLeft') next = width + (rtl ? step : -step);
    else if (e.key === 'Home') next = NORMAL;
    if (next === null) return;
    e.preventDefault();
    apply(next, true);
    window.dispatchEvent(new Event('resize'));
  });
  // a smaller window: keep the sidebar within its half
  window.addEventListener('resize', () => {
    if (width > widest()) apply(width, false);
  });
}
