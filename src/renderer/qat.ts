// SPDX-License-Identifier: GPL-3.0-or-later
// The Quick Access Toolbar: a slim strip of your own favourite buttons in the
// title bar, which is there in both the classic and the Ribbon layout.
//
// Any button with a data-command, data-tool or data-menu mark can be pinned
// (right-click it, or use the arrow at the end of the strip). The strip's
// buttons carry the same mark as the button they came from, so app.ts's click
// handler runs them as it runs any other. Nothing here lists the buttons:
// what can be pinned is whatever is in the window, so a button added to the
// app later shows up by itself.

import { t } from '../shared/i18n';
import { icons } from './generated/icons';
import { h, icon, modal } from './ui';

export type QatKind = 'command' | 'tool' | 'menu';
export interface QatItem {
  kind: QatKind;
  id: string;
}

/** What app.ts lends us: its popover menu and its way of choosing a tool. */
export interface QatHooks {
  showMenu(anchor: HTMLElement, items: (QatMenuEntry | 'separator')[]): void;
  chooseTool(tool: string): void;
}
export interface QatMenuEntry {
  label: string;
  icon?: string;
  action?: () => void;
  disabled?: boolean;
}

const STORE = 'inkleaf.qat.v1';
/** How each pinned button looked the last time it was on screen (see resolve()). */
const LOOKS = 'inkleaf.qat.looks.v1';
const KINDS: QatKind[] = ['command', 'tool', 'menu'];
const BUTTONS = 'button[data-command], button[data-tool], button[data-menu]';

const DEFAULTS: QatItem[] = [
  { kind: 'command', id: 'save' },
  { kind: 'command', id: 'undo' },
  { kind: 'command', id: 'redo' },
  { kind: 'command', id: 'print' },
];

const keyOf = (item: QatItem) => `${item.kind}:${item.id}`;
const same = (a: QatItem, b: QatItem) => a.kind === b.kind && a.id === b.id;

// --- what's kept ----------------------------------------------------------------------------------

/** Only what's well-formed, each button once. */
function clean(list: unknown): QatItem[] {
  if (!Array.isArray(list)) return DEFAULTS.map((x) => ({ ...x }));
  const out: QatItem[] = [];
  for (const entry of list as Partial<QatItem>[]) {
    const kind = entry?.kind;
    const id = entry?.id;
    if (!kind || !KINDS.includes(kind) || typeof id !== 'string' || !id) continue;
    if (!out.some((x) => x.kind === kind && x.id === id)) out.push({ kind, id });
  }
  return out;
}

/** Used when the browser won't keep settings: the choice lasts until the window closes. */
let kept: QatItem[] | null = null;

/** The pinned buttons, in order. Without a saved choice, the usual four. */
export function loadQat(): QatItem[] {
  try {
    const raw = localStorage.getItem(STORE);
    if (raw === null) return kept ? clean(kept) : DEFAULTS.map((x) => ({ ...x }));
    return clean(JSON.parse(raw));
  } catch {
    return kept ? clean(kept) : DEFAULTS.map((x) => ({ ...x }));
  }
}

export function saveQat(items: QatItem[]) {
  kept = clean(items);
  try {
    localStorage.setItem(STORE, JSON.stringify(kept));
  } catch {
    // not kept for next time, but works until then
  }
}

/** Back to the usual four: forgetting the choice is what makes them the default again. */
export function resetQat() {
  kept = null;
  try {
    localStorage.removeItem(STORE);
  } catch {
    // nothing to forget
  }
  renderQat();
}

export const isPinned = (item: QatItem) => loadQat().some((x) => same(x, item));

export function togglePinned(item: QatItem) {
  const items = loadQat();
  const at = items.findIndex((x) => same(x, item));
  if (at >= 0) items.splice(at, 1);
  else items.push({ kind: item.kind, id: item.id });
  saveQat(items);
  renderQat();
}

// --- finding the buttons --------------------------------------------------------------------------

function itemOf(el: Element): QatItem | null {
  for (const kind of KINDS) {
    const id = el.getAttribute(`data-${kind}`);
    if (id) return { kind, id };
  }
  return null;
}

/** A button we can copy has its icon first; that leaves out the text-only ones and the brand. */
function pinnable(el: HTMLElement): boolean {
  const first = el.firstElementChild;
  return !!itemOf(el) && !(el as HTMLButtonElement).hidden && first instanceof SVGElement && first.classList.contains('icon');
}

/** Every button in the window that can be pinned, by kind and id (a button can be in the rail and the ribbon). */
function sources(): Map<string, HTMLButtonElement[]> {
  const found = new Map<string, HTMLButtonElement[]>();
  for (const el of document.querySelectorAll<HTMLButtonElement>(BUTTONS)) {
    if (el.closest('#qat') || !pinnable(el)) continue;
    const key = keyOf(itemOf(el)!);
    found.set(key, [...(found.get(key) ?? []), el]);
  }
  return found;
}

// --- how a button looks -----------------------------------------------------------------------------

interface Look {
  label: string;
  title: string;
  svg: SVGElement;
  /** The name in the icon set, where we could tell. */
  name?: string;
}

let iconNames: Map<string, string> | null = null;
/** The icon set's name for a drawn icon: the drawing is all there is to go by. */
function nameOfIcon(svg: SVGElement): string | undefined {
  if (!iconNames) {
    iconNames = new Map();
    const scratch = document.createElement('div');
    for (const [name, markup] of Object.entries(icons)) {
      scratch.innerHTML = markup;
      iconNames.set(scratch.firstElementChild!.innerHTML, name);
    }
  }
  return iconNames.get(svg.innerHTML);
}

function lookOf(el: HTMLElement, item: QatItem): Look {
  const own = el.querySelector(':scope > .rb-label, :scope > span')?.textContent?.trim();
  // "Save (Ctrl+S)" is a tooltip; the name is the part before the key
  const fromTitle = el.title.split('\n')[0].replace(/\s*\([^)]*\)\s*$/, '').trim();
  const label = own || fromTitle || el.getAttribute('aria-label') || item.id;
  const svg = (el.firstElementChild as SVGElement).cloneNode(true) as SVGElement;
  return { label, title: el.title || label, svg, name: nameOfIcon(svg) };
}

type Looks = Record<string, { label: string; title: string; icon: string }>;

function readLooks(): Looks {
  try {
    const saved = JSON.parse(localStorage.getItem(LOOKS) ?? '{}');
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

/**
 * The button as it is now if it's on screen. The ribbon only draws the tab
 * you're on, and the classic layout has no ribbon at all, so a pinned button
 * often has no original to copy: then it's how it looked last time.
 */
function resolve(item: QatItem, found: Map<string, HTMLButtonElement[]>, looks: Looks): Look {
  const original = found.get(keyOf(item))?.[0];
  if (original) return lookOf(original, item);
  const old = looks[keyOf(item)];
  if (old && icons[old.icon]) return { label: old.label, title: old.title, svg: icon(old.icon), name: old.icon };
  return { label: item.id, title: item.id, svg: icon('square'), name: 'square' };
}

// --- the strip -----------------------------------------------------------------------------------------

let hooks: QatHooks | null = null;
let strip: HTMLElement | null = null;

function qatButton(item: QatItem, look: Look): HTMLButtonElement {
  return h('button', {
    class: 'qat-btn',
    type: 'button',
    title: look.title,
    'aria-label': look.label,
    [`data-${item.kind}`]: item.id,
    'aria-haspopup': item.kind === 'menu' ? 'menu' : undefined,
  }, look.svg);
}

/** Draws the strip from what's pinned. Call it again after anything changes. */
export function renderQat(host: HTMLElement | null = strip) {
  if (!host) return;
  strip = host;
  const items = loadQat();
  const found = sources();
  const looks = readLooks();
  const next: Looks = {};
  const buttons = items.map((item) => {
    const look = resolve(item, found, looks);
    if (look.name) next[keyOf(item)] = { label: look.label, title: look.title, icon: look.name };
    return qatButton(item, look);
  });
  try {
    // only the pinned ones are worth keeping
    if (JSON.stringify(next) !== JSON.stringify(looks)) localStorage.setItem(LOOKS, JSON.stringify(next));
  } catch {
    // they'll be copied from the window next time
  }
  const more = h('button', {
    class: 'qat-btn qat-more', type: 'button', 'data-menu': 'qat-more', 'aria-haspopup': 'menu', title: t('More commands'), hidden: true,
  }, '»');
  const arrow = h('button', {
    class: 'qat-btn qat-arrow', type: 'button', 'data-menu': 'qat', 'aria-haspopup': 'menu', title: t('Customize Quick Access Toolbar'),
  }, icon('chevron-down'));
  host.setAttribute('role', 'toolbar');
  host.setAttribute('aria-label', t('Quick Access Toolbar'));
  host.replaceChildren(...buttons, more, arrow);
  syncState();
  fit();
}

/** Copies "greyed out" and "switched on" from the buttons these stand for. */
function syncState() {
  if (!strip) return;
  const found = sources();
  const noDoc = !!document.getElementById('app')?.classList.contains('no-doc');
  for (const b of strip.querySelectorAll<HTMLButtonElement>('.qat-btn[data-command], .qat-btn[data-tool], .qat-btn[data-menu]:not(.qat-more):not(.qat-arrow)')) {
    const originals = found.get(keyOf(itemOf(b)!));
    if (!originals) continue; // not on screen right now: leave it as it is
    // a ribbon tab is drawn fresh (and so enabled) when you open it, so any one greyed-out copy counts;
    // the classic layout hides what needs a document by hiding its whole bar, and that is a copy to go by
    // only when there's no other
    b.disabled = originals.some((o) => o.disabled) || (noDoc && originals.every((o) => o.closest('.needs-doc')));
    if (originals.some((o) => o.getAttribute('aria-pressed') === 'true')) b.setAttribute('aria-pressed', 'true');
    else b.removeAttribute('aria-pressed');
  }
}

/** Buttons that didn't fit, for the » menu. */
let overflow: QatItem[] = [];

/**
 * When the strip is wider than its room, the last buttons move into the » menu.
 * This is worked out from the buttons' sizes and only touches the page when the answer changes,
 * so a window that is being resized (or a page that settles slowly) can't set it going in circles.
 */
function fit() {
  const host = strip;
  const bar = document.getElementById('titlebar');
  if (!host || !bar || !host.isConnected || !bar.clientWidth) return;
  const all = [...host.querySelectorAll<HTMLElement>('.qat-btn:not(.qat-more):not(.qat-arrow)')];
  const more = host.querySelector<HTMLElement>('.qat-more');
  const arrow = host.querySelector<HTMLElement>('.qat-arrow');
  if (!more || !arrow) return;
  // sizes from the stylesheet, read from the arrow, which is never hidden
  const gap = parseFloat(getComputedStyle(host).columnGap) || 0;
  const cell = parseFloat(getComputedStyle(all[0] ?? more).width) || 28;
  const room = Math.max(96, Math.min(440, bar.clientWidth * 0.34));
  const arrowWidth = arrow.offsetWidth + gap;
  let shown = all.length;
  if (shown * (cell + gap) + arrowWidth > room) {
    shown = Math.max(0, Math.floor((room - arrowWidth - (cell + gap)) / (cell + gap)));
  }
  const width = Math.ceil(shown * (cell + gap) + (shown < all.length ? cell + gap : 0) + arrowWidth);
  all.forEach((b, at) => { if (b.hidden !== at >= shown) b.hidden = at >= shown; });
  if (more.hidden !== (shown >= all.length)) more.hidden = shown >= all.length;
  if (host.style.width !== `${width}px`) host.style.width = `${width}px`;
  overflow = all.slice(shown).map((b) => itemOf(b)!);
}

// --- the menus ---------------------------------------------------------------------------------------

/** The arrow at the end of the strip. */
export function qatMenu(): (QatMenuEntry | 'separator')[] {
  return [
    { label: t('Customize Quick Access Toolbar…'), icon: 'settings-2', action: () => void openCustomize() },
    'separator',
    { label: t('Reset to defaults'), icon: 'rotate-ccw', action: resetQat },
  ];
}

/** What a click on one of the buttons that didn't fit should do. */
let proxy: HTMLButtonElement | null = null;
function activate(item: QatItem, near: DOMRect) {
  if (item.kind === 'tool') return hooks?.chooseTool(item.id);
  // a button of the same kind, put where the » is: app.ts runs it and opens menus beside it
  proxy ??= h('button', { class: 'qat-proxy', type: 'button', tabindex: '-1', 'aria-hidden': 'true' });
  if (!proxy.isConnected) document.body.append(proxy);
  for (const kind of KINDS) proxy.removeAttribute(`data-${kind}`);
  proxy.removeAttribute('aria-expanded');
  proxy.setAttribute(`data-${item.kind}`, item.id);
  proxy.style.left = `${near.left}px`;
  proxy.style.top = `${near.top}px`;
  proxy.style.width = `${near.width}px`;
  proxy.style.height = `${near.height}px`;
  proxy.click();
}

/** The » menu: the buttons that didn't fit. */
export function qatOverflowMenu(): (QatMenuEntry | 'separator')[] {
  if (!strip) return [];
  const near = strip.querySelector('.qat-more')!.getBoundingClientRect();
  const found = sources();
  const looks = readLooks();
  return overflow.map((item) => {
    const look = resolve(item, found, looks);
    const button = strip!.querySelector<HTMLButtonElement>(`.qat-btn[data-${item.kind}="${CSS.escape(item.id)}"]`);
    return { label: look.label, icon: look.name, disabled: !!button?.disabled, action: () => activate(item, near) };
  });
}

let anchor: HTMLElement | null = null;
/** An empty spot under the pointer for a menu to open from. */
function pointAt(x: number, y: number): HTMLElement {
  anchor ??= h('div', { class: 'qat-anchor', 'aria-hidden': 'true' });
  if (!anchor.isConnected) document.body.append(anchor);
  // showMenu treats an open anchor as "close it", and nothing closes this one's mark
  anchor.removeAttribute('aria-expanded');
  anchor.style.left = `${x}px`;
  anchor.style.top = `${y}px`;
  return anchor;
}

/** Right-click on a button: add it to the strip, or take it off. The one listener for the whole window. */
export function qatContextMenu(e: MouseEvent) {
  if (!hooks) return;
  const button = (e.target as HTMLElement).closest<HTMLElement>(BUTTONS);
  const item = button && itemOf(button);
  if (!button || !item) return;
  const onStrip = !!button.closest('#qat');
  // the » and the arrow are the strip's own controls, not things to pin
  if (onStrip && (button.classList.contains('qat-more') || button.classList.contains('qat-arrow'))) return;
  if (!onStrip && !pinnable(button)) return;
  e.preventDefault();
  const entries: (QatMenuEntry | 'separator')[] = onStrip || isPinned(item)
    ? [{ label: t('Remove from Quick Access Toolbar'), icon: 'x', action: () => togglePinned(item) }]
    : [{ label: t('Add to Quick Access Toolbar'), icon: 'check', action: () => togglePinned(item) }];
  if (onStrip) entries.push({ label: t('Customize Quick Access Toolbar…'), icon: 'settings-2', action: () => void openCustomize() });
  hooks.showMenu(pointAt(e.clientX, e.clientY), entries);
}

// --- the customize window ------------------------------------------------------------------------------

/** Lists every button that can be pinned: tick to pin, arrows to reorder. */
export async function openCustomize() {
  const found = sources();
  const looks = readLooks();
  let draft = loadQat();
  const list = h('div', { class: 'qat-list' });
  const everything = new Map<string, { item: QatItem; look: Look }>();
  for (const [key, els] of found) {
    const item = itemOf(els[0])!;
    everything.set(key, { item, look: lookOf(els[0], item) });
  }
  const lookFor = (item: QatItem) => everything.get(keyOf(item))?.look ?? resolve(item, found, looks);

  const draw = (focus?: string) => {
    const scroll = list.scrollTop;
    const row = (item: QatItem, at: number | null) => {
      const look = lookFor(item);
      const key = keyOf(item);
      const box = h('input', { type: 'checkbox', 'data-focus': `box ${key}`, 'aria-label': look.label });
      box.checked = at !== null;
      box.addEventListener('change', () => {
        if (box.checked) draft.push({ ...item });
        else draft = draft.filter((x) => !same(x, item));
        draw(`box ${key}`);
      });
      const move = (by: number) => {
        const to = (at ?? 0) + by;
        [draft[at!], draft[to]] = [draft[to], draft[at!]];
        draw(`move ${by} ${key}`);
      };
      const tool = (label: string, name: string, key2: string, onClick: () => void, off = false) =>
        h('button', { class: 'cmd small', type: 'button', title: label, 'aria-label': label, 'data-focus': key2, disabled: off, onclick: onClick }, icon(name));
      return h('div', { class: 'qat-row' },
        box,
        h('span', { class: 'qat-row-icon' }, look.svg.cloneNode(true)),
        h('span', { class: 'qat-row-label', title: look.title }, look.label),
        at === null ? null : tool(t('Move up'), 'arrow-up', `move -1 ${key}`, () => move(-1), at === 0),
        at === null ? null : tool(t('Move down'), 'arrow-down', `move 1 ${key}`, () => move(1), at === draft.length - 1),
        at === null ? null : tool(t('Remove'), 'x', `remove ${key}`, () => {
          draft = draft.filter((x) => !same(x, item));
          draw();
        }),
      );
    };
    const others = [...everything.values()]
      .filter(({ item }) => !draft.some((x) => same(x, item)))
      .sort((a, b) => a.look.label.localeCompare(b.look.label));
    list.replaceChildren(
      h('div', { class: 'qat-heading' }, t('On the toolbar')),
      ...(draft.length ? draft.map((item, at) => row(item, at)) : [h('p', { class: 'qat-empty' }, t('Nothing here yet.'))]),
      h('div', { class: 'qat-heading' }, t('Other commands')),
      ...others.map(({ item }) => row(item, null)),
    );
    list.scrollTop = scroll;
    if (focus) list.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focus)}"]`)?.focus();
  };
  draw();

  const body = h('div', { class: 'qat-custom' },
    h('p', { class: 'modal-text' }, t('Tick a command to put it on the toolbar. You can also right-click any button and choose Add to Quick Access Toolbar.')),
    list,
  );
  const result = await modal({
    title: t('Customize Quick Access Toolbar'),
    body,
    wide: true,
    buttons: [
      { label: t('Reset to defaults'), value: 'reset' },
      { label: t('Cancel'), value: 'cancel' },
      { label: t('Save'), value: 'save', primary: true },
    ],
    // "Reset" changes the list but leaves the window open, so it can still be cancelled
    validate: (value) => {
      if (value !== 'reset') return true;
      draft = DEFAULTS.map((x) => ({ ...x }));
      draw();
      return false;
    },
  });
  if (result !== 'save') return;
  saveQat(draft);
  renderQat();
}

// --- setting it up -------------------------------------------------------------------------------------------

/** Call once, after the window's buttons are drawn. */
export function initQat(lent: QatHooks) {
  const host = document.getElementById('qat');
  if (!host) return;
  hooks = lent;
  // commands and menus are run by app.ts's own click handler; only tools need us
  host.addEventListener('click', (e) => {
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>('.qat-btn[data-tool]');
    if (button && !button.disabled) lent.chooseTool(button.dataset.tool!);
  });
  renderQat(host);

  const app = document.getElementById('app');
  let pending = 0;
  const later = () => {
    if (pending) return;
    pending = requestAnimationFrame(() => {
      pending = 0;
      syncState();
    });
  };
  if (app) {
    // greyed out, switched on, or the whole window waiting for a document
    new MutationObserver((records) => {
      if (records.some((r) => r.target === app || (r.target instanceof Element && r.target.matches(BUTTONS) && !host.contains(r.target)))) later();
    }).observe(app, { subtree: true, attributes: true, attributeFilter: ['disabled', 'aria-pressed', 'class'] });
    // another ribbon tab brings other buttons
    app.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.rb-tab')) later();
    });
  }
  const bar = document.getElementById('titlebar');
  if (bar) new ResizeObserver(fit).observe(bar);
}
