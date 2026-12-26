// SPDX-License-Identifier: GPL-3.0-or-later
// Keyboard shortcuts you can change (issue #46). Every menu command and every
// tool can have its own keys, and "style shortcuts" mark the selected words
// of a PDF in one go: Alt+1 for a red underline, Alt+4 for a yellow
// highlight and so on, without changing tool or colour first.
//
// What you change is kept on this computer, as differences from the usual
// keys, so a new version's new shortcuts still arrive. Keys are written the
// same way as in the menu table ("Mod+Shift+S"), where Mod is Ctrl, or Cmd
// on a Mac.

import { msg, t } from '../shared/i18n';
import { AppCommand, displayShortcut, MENU, MenuItemSpec, shortcutFor } from '../shared/commands';
import type { MarkupKind, Tool } from './types';

const STORE = 'inkleaf.shortcuts';

/** A shortcut that marks the selected words of a PDF in its own colour. */
export interface StyleShortcut {
  id: string;
  mark: MarkupKind;
  color: string;
  key: string | null;
}

/** Something a key can do. */
export type Action =
  | { kind: 'command'; command: AppCommand }
  | { kind: 'tool'; tool: Tool }
  | { kind: 'style'; style: StyleShortcut };

interface Saved {
  /** Changed keys by action id ('cmd:save', 'tool:pen'); null means none. */
  keys?: Record<string, string | null>;
  styles?: StyleShortcut[];
}

/** The tools that have a key, with their usual one. */
export const TOOL_KEYS: { tool: Tool; key: string; label: string }[] = [
  { tool: 'select', key: 'V', label: msg('Select') },
  { tool: 'hand', key: 'H', label: msg('Pan') },
  { tool: 'edit-text', key: 'E', label: msg('Edit existing text') },
  { tool: 'text', key: 'T', label: msg('Add text') },
  { tool: 'pen', key: 'P', label: msg('Draw') },
  { tool: 'highlight', key: 'M', label: msg('Highlight') },
  { tool: 'rect', key: 'R', label: msg('Rectangle') },
  { tool: 'ellipse', key: 'O', label: msg('Ellipse') },
  { tool: 'object', key: 'G', label: msg('Edit object') },
  { tool: 'line', key: 'L', label: msg('Line') },
  { tool: 'arrow', key: 'A', label: msg('Arrow') },
  { tool: 'cloud', key: 'C', label: msg('Cloud') },
  { tool: 'polygon', key: 'Y', label: msg('Polygon') },
  { tool: 'callout', key: 'U', label: msg('Callout') },
  { tool: 'whiteout', key: 'W', label: msg('White-out') },
  { tool: 'shade', key: 'S', label: msg('Shading') },
  { tool: 'redact', key: 'B', label: msg('Redact') },
  { tool: 'eraser', key: 'X', label: msg('Eraser') },
  { tool: 'note', key: 'N', label: msg('Comment') },
  { tool: 'stamp', key: 'K', label: msg('Stamp') },
  { tool: 'link', key: 'I', label: msg('Link') },
];

/** The style shortcuts a new copy starts with. */
export const DEFAULT_STYLES: StyleShortcut[] = [
  { id: 's1', mark: 'underline', color: '#d93025', key: 'Alt+1' },
  { id: 's2', mark: 'underline', color: '#1a73e8', key: 'Alt+2' },
  { id: 's3', mark: 'underline', color: '#188038', key: 'Alt+3' },
  { id: 's4', mark: 'highlight', color: '#ffe169', key: 'Alt+4' },
  { id: 's5', mark: 'highlight', color: '#9be59b', key: 'Alt+5' },
];

export const MARK_NAMES: Record<MarkupKind, string> = {
  highlight: msg('Highlight'),
  underline: msg('Underline'),
  strike: msg('Strike out'),
  squiggly: msg('Squiggly'),
};

const isMac = /Mac/.test(navigator.platform);

// --- writing keys down ----------------------------------------------------------------------------

const MODIFIERS = ['Mod', 'Ctrl', 'Alt', 'Shift'];

/** Splits "Mod+Shift++" into its parts, the last being the key itself. */
function parts(key: string): string[] {
  const plus = key.endsWith('++');
  const list = (plus ? key.slice(0, -2) : key).split('+').filter(Boolean);
  if (plus) list.push('+');
  return list;
}

/**
 * One way of writing each shortcut, so two can be compared: modifiers in a
 * fixed order, letters in capitals, and (except on a Mac, which has both)
 * Ctrl written as Mod.
 */
export function normalKey(key: string): string {
  const list = parts(key.trim());
  const main = list.pop() ?? '';
  const mods = new Set(list.map((m) => {
    const name = m.length > 1 ? m[0].toUpperCase() + m.slice(1).toLowerCase() : m;
    if (name === 'Cmd' || name === 'Meta' || name === 'Command') return 'Mod';
    if (name === 'Control') return isMac ? 'Ctrl' : 'Mod';
    if (name === 'Option') return 'Alt';
    return name === 'Ctrl' && !isMac ? 'Mod' : name;
  }));
  const ordered = MODIFIERS.filter((m) => mods.has(m));
  return [...ordered, main.length === 1 ? main.toUpperCase() : main].join('+');
}

/** The shortcut a key press makes, written as normalKey writes it; '' for a modifier on its own. */
export function keyOf(e: KeyboardEvent): string {
  if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Dead', 'Unidentified'].includes(e.key)) return '';
  const mods: string[] = [];
  if (isMac ? e.metaKey : e.ctrlKey) mods.push('Mod');
  if (isMac && e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  // with Alt (or on a Mac's Option) the key gives a special letter, and with
  // Shift a digit gives a symbol, so letters and digits are read from where
  // they are on the keyboard; other keys go by what they type.
  //
  // Ctrl and Cmd are the same: a shortcut is the key's place on the keyboard,
  // not the letter it types. On an Arabic, Russian or Greek layout the Z key
  // types a letter of that alphabet, and reading that letter would mean
  // Ctrl+Z did nothing at all there. So whenever a command key is held, the
  // letter comes from the keyboard's own code.
  let main = e.key;
  const command = isMac ? e.metaKey : e.ctrlKey;
  if (/^Digit\d$/.test(e.code) && (e.altKey || e.shiftKey || command || main.length !== 1)) main = e.code.slice(5);
  else if (/^Key[A-Z]$/.test(e.code) && (e.altKey || command || main.length !== 1 || !/\p{L}/u.test(main))) main = e.code.slice(3);
  if (main === ' ') main = 'Space';
  return normalKey([...mods, main].join('+'));
}

/** How a shortcut is shown: "Ctrl+Shift+S", or "⌘⇧S" on a Mac. */
export function showKey(key: string): string {
  return displayShortcut(key, isMac);
}

// --- what's kept ----------------------------------------------------------------------------------

function load(): Saved {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) ?? '{}');
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

function keep(saved: Saved) {
  try {
    localStorage.setItem(STORE, JSON.stringify(saved));
  } catch {
    // not kept for next time, but works until then
  }
  saved_ = saved;
  for (const fn of listeners) fn();
}

let saved_: Saved = load();
const listeners = new Set<() => void>();

/** Told whenever a shortcut changes (to refresh menus and the Mac's menu bar). */
export function onShortcutsChanged(fn: () => void) {
  listeners.add(fn);
}

// --- everything that can have a key -----------------------------------------------------------------

export interface Entry {
  id: string;
  label: string;
  group: string;
  action: Action;
  /** The usual key, or null for none. */
  usual: string | null;
}

/** Menu commands that don't make sense to rebind here (they belong to the window or are for developers). */
const FIXED = new Set<AppCommand>(['devtools']);

/** Everything that can have a shortcut, with its usual key. Style shortcuts come last. */
export function entries(): Entry[] {
  const list: Entry[] = TOOL_KEYS.map(({ tool, key, label }) => ({
    id: `tool:${tool}`, label, group: msg('Tools'), action: { kind: 'tool', tool }, usual: key,
  }));
  for (const section of MENU) {
    for (const item of section.items) {
      if (item === 'separator' || FIXED.has(item.command)) continue;
      const usual = shortcutFor(item as MenuItemSpec, isMac);
      list.push({ id: `cmd:${item.command}`, label: item.label, group: section.label, action: { kind: 'command', command: item.command }, usual: usual ? normalKey(usual) : null });
    }
  }
  for (const style of styleShortcuts()) {
    list.push({ id: `style:${style.id}`, label: styleName(style), group: msg('Mark selected words'), action: { kind: 'style', style }, usual: null });
  }
  return list;
}

/** "Red underline", in words, for the list. */
export function styleName(style: StyleShortcut): string {
  return t('{mark} in {colour}', { mark: t(MARK_NAMES[style.mark]), colour: style.color });
}

/** The key an action has now: yours if you've set one, otherwise the usual one. */
export function keyFor(entry: Pick<Entry, 'id' | 'usual' | 'action'>): string | null {
  if (entry.action.kind === 'style') return entry.action.style.key ? normalKey(entry.action.style.key) : null;
  const mine = saved_.keys?.[entry.id];
  if (mine !== undefined) return mine ? normalKey(mine) : null;
  return entry.usual;
}

/** The key a menu command has now (for showing in menus). */
export function commandKey(command: AppCommand): string | null {
  const entry = entries().find((e) => e.id === `cmd:${command}`);
  return entry ? keyFor(entry) : null;
}

/** The key a tool has now (for the tool tips). */
export function toolKey(tool: Tool): string | null {
  const entry = entries().find((e) => e.id === `tool:${tool}`);
  return entry ? keyFor(entry) : null;
}

export function styleShortcuts(): StyleShortcut[] {
  return saved_.styles ?? DEFAULT_STYLES;
}

/** Whether an action's key is different from the usual one. */
export function changed(entry: Entry): boolean {
  return entry.action.kind !== 'style' && saved_.keys?.[entry.id] !== undefined && keyFor(entry) !== entry.usual;
}

/** Gives an action a new key (null for none), taking it away from anything else that had it. */
export function setKey(entry: Entry, key: string | null) {
  const normal = key ? normalKey(key) : null;
  const next: Saved = { keys: { ...saved_.keys }, styles: styleShortcuts().map((s) => ({ ...s })) };
  if (normal) {
    for (const other of entries()) {
      if (other.id === entry.id || keyFor(other) !== normal) continue;
      if (other.action.kind === 'style') {
        const id = other.action.style.id;
        next.styles!.find((s) => s.id === id)!.key = null;
      } else {
        next.keys![other.id] = null;
      }
    }
  }
  if (entry.action.kind === 'style') {
    const id = entry.action.style.id;
    next.styles!.find((s) => s.id === id)!.key = normal;
  } else if (normal === entry.usual) {
    delete next.keys![entry.id];
  } else {
    next.keys![entry.id] = normal;
  }
  keep(next);
}

/** What else already uses a key, if anything. */
export function usedBy(key: string, except?: string): Entry | null {
  const normal = normalKey(key);
  return entries().find((e) => e.id !== except && keyFor(e) === normal) ?? null;
}

/** Adds, changes or removes a style shortcut. */
export function saveStyles(styles: StyleShortcut[]) {
  keep({ ...saved_, styles });
}

/** Back to the usual keys and style shortcuts. */
export function resetAll() {
  keep({});
}

// --- pressing keys ---------------------------------------------------------------------------------

/** Keys that also do something without being listed (Ctrl++ zooms in like Ctrl+=). */
const ALIASES: [string, AppCommand][] = [
  ['Mod+Shift+Z', 'redo'],
  ['Mod++', 'zoom-in'],
  ['Mod+Shift++', 'zoom-in'],
];

/** The action a key press asks for, if any. */
export function actionFor(key: string): Action | null {
  if (!key) return null;
  const entry = entries().find((e) => keyFor(e) === key);
  if (entry) return entry.action;
  const alias = ALIASES.find(([k]) => normalKey(k) === key);
  return alias ? { kind: 'command', command: alias[1] } : null;
}

/** The keys for the Mac's menu bar: every command whose key you've changed. */
export function menuOverrides(): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const entry of entries()) {
    if (entry.action.kind === 'command' && changed(entry)) out[entry.action.command] = keyFor(entry);
  }
  return out;
}
