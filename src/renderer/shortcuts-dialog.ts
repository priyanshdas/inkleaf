// SPDX-License-Identifier: GPL-3.0-or-later
// Help › Keyboard Shortcuts: every tool and menu command with its key, each
// one changeable. Click a key, press the new one; Backspace takes the key
// away, Esc leaves it as it was. A key another command already has can be
// moved over, after saying which one loses it. Below the list, the style
// shortcuts that mark selected words in their own colour.

import { t } from '../shared/i18n';
import { newId } from './geometry';
import {
  changed, Entry, entries, keyFor, keyOf, MARK_NAMES, resetAll, saveStyles, setKey, showKey,
  StyleShortcut, styleShortcuts, usedBy,
} from './shortcuts';
import type { MarkupKind } from './types';
import { h, icon, modal } from './ui';

/** Keys that are needed for moving around and can't be given to a command. */
const RESERVED = new Set(['Tab', 'Shift+Tab', 'Enter', 'Escape', 'Space', 'Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown']);

const isMac = /Mac/.test(navigator.platform);

export function shortcutsDialog(): Promise<string> {
  const list = h('div', { class: 'keys-list' });
  const search = h('input', { type: 'search', class: 'field-input keys-search', placeholder: t('Find a command'), 'aria-label': t('Find a command') });
  let filter = '';
  /** The row waiting for a new key, if any; Esc or a click elsewhere gives up. */
  let stopListening: (() => void) | null = null;

  const draw = () => {
    stopListening?.();
    const groups = new Map<string, Entry[]>();
    for (const entry of entries()) {
      if (entry.action.kind === 'style') continue;
      if (filter && !t(entry.label).toLowerCase().includes(filter)) continue;
      const group = groups.get(entry.group) ?? [];
      group.push(entry);
      groups.set(entry.group, group);
    }
    list.replaceChildren(
      ...[...groups].map(([group, rows]) => h('section', { class: 'keys-group' },
        h('h3', {}, t(group)),
        ...rows.map((entry) => row(entry)))),
      styleSection(),
      ...(filter ? [] : [otherKeys()]),
    );
  };

  /** One command or tool: its name, its key (click to change), and a way back to the usual key. */
  const row = (entry: Entry): HTMLElement => {
    const key = keyFor(entry);
    const chip = h('button', { type: 'button', class: 'keys-chip', title: t('Change the shortcut'), 'aria-label': t('Shortcut for {name}: {key}. Change it', { name: t(entry.label), key: key ? showKey(key) : t('none') }) },
      key ? h('kbd', {}, showKey(key)) : h('span', { class: 'keys-none' }, t('None')));
    const note = h('div', { class: 'keys-note', hidden: true, role: 'status' });
    const reset = changed(entry)
      ? h('button', { type: 'button', class: 'btn small icon-only btn-ghost keys-reset', title: t('Back to the usual key'), 'aria-label': t('Back to the usual key') }, icon('rotate-ccw'))
      : null;
    reset?.addEventListener('click', () => {
      setKey(entry, entry.usual);
      draw();
    });
    chip.addEventListener('click', () => listen(entry, chip, note));
    return h('div', { class: 'keys-row' }, h('span', { class: 'keys-name' }, t(entry.label)), h('div', { class: 'keys-key' }, chip, reset), note);
  };

  /** Waits for the next key press and gives it to `entry` (after asking, if something else has it). */
  const listen = (entry: Entry, chip: HTMLElement, note: HTMLElement) => {
    stopListening?.();
    chip.classList.add('listening');
    chip.replaceChildren(h('span', {}, t('Press the new keys…')));
    note.hidden = false;
    note.textContent = t('Backspace for no shortcut, Esc to keep this one.');
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === 'Escape') return draw();
      if (e.key === 'Backspace' || e.key === 'Delete') {
        setKey(entry, null);
        return draw();
      }
      const key = keyOf(e);
      if (!key) return; // just Ctrl or Shift so far
      if (RESERVED.has(key)) {
        note.textContent = t('{key} is needed for moving around, so it can’t be a shortcut. Try another.', { key: showKey(key) });
        return;
      }
      const plain = !/(^|\+)(Mod|Ctrl|Alt)\+/.test(key) && !/^F\d+$/.test(key.replace(/^Shift\+/, ''));
      if (plain && entry.action.kind !== 'tool') {
        note.textContent = t('A shortcut for a command needs {mod}, Alt or a function key, so typing isn’t taken over. Try another.', { mod: isMac ? '⌘' : 'Ctrl' });
        return;
      }
      const other = usedBy(key, entry.id);
      if (!other) {
        setKey(entry, key);
        return draw();
      }
      // already taken: say by what, and let them decide
      stopListening?.();
      chip.classList.remove('listening');
      chip.replaceChildren(h('kbd', {}, showKey(key)));
      const use = h('button', { type: 'button', class: 'btn small btn-primary' }, t('Use it here'));
      const keepIt = h('button', { type: 'button', class: 'btn small' }, t('Cancel'));
      use.addEventListener('click', () => {
        setKey(entry, key);
        draw();
      });
      keepIt.addEventListener('click', draw);
      note.replaceChildren(
        h('span', {}, t('{key} is already the shortcut for “{name}”. Using it here takes it away from there.', { key: showKey(key), name: t(other.label) })),
        h('span', { class: 'keys-note-actions' }, use, keepIt));
      use.focus();
    };
    const away = (e: PointerEvent) => {
      if (!chip.contains(e.target as Node) && !note.contains(e.target as Node)) draw();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', away, true);
    stopListening = () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', away, true);
      stopListening = null;
    };
  };

  /** The style shortcuts: what each one marks, in which colour, and its key. */
  const styleSection = (): HTMLElement => {
    const styles = styleShortcuts();
    const update = (next: StyleShortcut[]) => {
      saveStyles(next);
      draw();
    };
    const rows = styles.map((style, i) => {
      const entry = entries().find((e) => e.id === `style:${style.id}`)!;
      const kind = h('select', { class: 'field-select keys-mark', 'aria-label': t('What it does') },
        ...(['highlight', 'underline', 'strike', 'squiggly'] as MarkupKind[]).map((m) => new Option(t(MARK_NAMES[m]), m, false, m === style.mark)));
      kind.addEventListener('change', () => update(styles.map((s, j) => (j === i ? { ...s, mark: kind.value as MarkupKind } : s))));
      const colour = h('input', { type: 'color', class: 'keys-colour', value: style.color, 'aria-label': t('Colour'), title: t('Colour') });
      colour.addEventListener('change', () => update(styles.map((s, j) => (j === i ? { ...s, color: colour.value } : s))));
      const remove = h('button', { type: 'button', class: 'btn small icon-only btn-ghost', title: t('Remove this shortcut'), 'aria-label': t('Remove this shortcut') }, icon('trash-2'));
      remove.addEventListener('click', () => update(styles.filter((_, j) => j !== i)));
      const r = row(entry);
      r.querySelector('.keys-name')!.replaceChildren(h('span', { class: 'keys-style' }, colour, kind));
      r.querySelector('.keys-key')!.append(remove);
      return r;
    });
    const add = h('button', { type: 'button', class: 'btn small' }, icon('plus'), t('Add a style shortcut'));
    add.addEventListener('click', () => update([...styles, { id: newId('s'), mark: 'highlight', color: '#ffe169', key: null }]));
    return h('section', { class: 'keys-group' },
      h('h3', {}, t('Mark selected words')),
      h('p', { class: 'field-hint' }, t('Select words on the page with the Select tool, then press one of these to mark them, without changing tool or colour.')),
      ...rows,
      add);
  };

  /** Keys that work everywhere and aren't changed here. */
  const otherKeys = (): HTMLElement => {
    const mod = isMac ? '⌘' : 'Ctrl';
    const rows: [string, string, boolean?][] = [
      [t('Hold Space'), t('Pan with any tool')],
      [t('Double-click an empty part of a page'), t('Add a text box (with Select)'), true],
      [t('Delete'), t('Delete the selected mark')],
      [t('Arrow keys'), t('Nudge (Shift for 10×)')],
      [t('Shift while drawing'), t('Square, circle, 45° lines')],
      [`${mod}+${t('wheel')}`, t('Zoom')],
      [t('Page Up / Down'), t('Previous / next page')],
      [`Ctrl+Shift+← / →`, t('Move the tab along')],
    ];
    return h('section', { class: 'keys-group' },
      h('h3', {}, t('Other keys')),
      h('dl', { class: 'shortcuts' }, ...rows.flatMap(([k, v, words]) => [h('dt', {}, words ? k : h('kbd', {}, k)), h('dd', {}, v)])));
  };

  search.addEventListener('input', () => {
    filter = search.value.trim().toLowerCase();
    draw();
  });
  const resetButton = h('button', { type: 'button', class: 'btn small' }, icon('rotate-ccw'), t('Reset all shortcuts'));
  resetButton.addEventListener('click', () => {
    resetAll();
    draw();
  });
  draw();

  return modal({
    title: t('Keyboard shortcuts'),
    wide: true,
    body: h('div', { class: 'keys' }, h('div', { class: 'keys-top' }, search, resetButton), list),
    buttons: [{ label: t('Done'), value: 'ok', primary: true }],
  }).finally(() => stopListening?.());
}

