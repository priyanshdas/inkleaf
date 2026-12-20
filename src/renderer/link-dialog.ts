// SPDX-License-Identifier: GPL-3.0-or-later
// Create Link: where a link goes, and how it looks. Opened by drawing a box
// with the Link tool, and again from the properties panel when a link is
// selected, so one dialog covers making one and changing one.
//
// The four destinations are the ones that matter here: a web address, a page
// in this document, a name the document already gives a position, and an
// email address. Opening a file is deliberately not offered: a link that
// launches something is a security surface, not a convenience.

import { msg, t } from '../shared/i18n';
import { MAX_LINK_BORDER, looksLikeEmail, mailtoUri, normalizeUrl } from './link-targets';
import type { LinkBorder, LinkTarget } from './types';
import { h, modal } from './ui';

export interface LinkChoice {
  target: LinkTarget;
  border: LinkBorder;
}

export interface LinkDialogOptions {
  /** "Create link", or "Edit link" when a link is already there. */
  title: string;
  /** What the link points at now, when editing. */
  target: LinkTarget | null;
  border: LinkBorder;
  /** Every page, so one can be picked by number. */
  pages: { id: string; label: string }[];
  /** Names the document already has; empty means it has none. */
  named: string[];
  /** Where the reader is now, for "use where I am now". */
  where: { pageId: string; down: number } | null;
  /** The page a new link sits on, offered first. */
  onPageId: string | null;
}

const KINDS = ['url', 'page', 'named', 'email'] as const;
type Kind = (typeof KINDS)[number];

// msg() marks a string for translation; t() reads it in the language in hand
const KIND_LABELS: Record<Kind, string> = {
  url: msg('Web address'),
  page: msg('Page in this document'),
  named: msg('Named destination'),
  email: msg('Email address'),
};

const BORDER_STYLES: { label: string; value: LinkBorder['style'] }[] = [
  { label: msg('Solid'), value: 'solid' },
  { label: msg('Dashed'), value: 'dashed' },
  { label: msg('Underline'), value: 'underline' },
];

const HIGHLIGHTS: { label: string; value: LinkBorder['highlight'] }[] = [
  { label: msg('None'), value: 'none' },
  { label: msg('Invert'), value: 'invert' },
  { label: msg('Outline'), value: 'outline' },
  { label: msg('Inset'), value: 'inset' },
];

const BORDER_COLOURS = ['#1a73e8', '#1a1a1a', '#d93025', '#188038', '#b9620f'];

/** The percent of the way down a page, as words: "40% down". */
function downWords(down: number): string {
  const percent = Math.round(Math.max(0, Math.min(1, down)) * 100);
  return percent < 2 ? t('at the top') : t('{percent}% down', { percent });
}

export function linkDialog(options: LinkDialogOptions): Promise<LinkChoice | null> {
  const target = options.target;
  let kind: Kind = target?.kind ?? 'url';
  let chosenPage = target?.kind === 'page' ? target.pageId : options.where?.pageId ?? options.onPageId ?? options.pages[0]?.id ?? '';
  let down = target?.kind === 'page' ? target.down : 0;
  const namedName = target?.kind === 'named' ? target.name : options.named[0] ?? '';

  const border: LinkBorder = { ...options.border };

  // --- the words of the destination -------------------------------------------

  const url = h('input', {
    class: 'field-input', type: 'text', inputmode: 'url', spellcheck: 'false', dir: 'ltr',
    placeholder: t('example.com/page'), value: target?.kind === 'url' ? target.url : '',
    'aria-label': t('Web address'),
  });

  const pageSelect = h('select', { class: 'field-input', 'aria-label': t('Page') }) as HTMLSelectElement;
  for (const page of options.pages) {
    const option = h('option', { value: page.id }, page.label) as HTMLOptionElement;
    pageSelect.append(option);
  }
  pageSelect.value = chosenPage;
  const pageNote = h('p', { class: 'field-hint' });

  const namedSelect = h('select', { class: 'field-input', 'aria-label': t('Named destination') }) as HTMLSelectElement;
  for (const name of options.named) namedSelect.append(h('option', { value: name }, name) as HTMLOptionElement);
  namedSelect.value = namedName;

  const address = h('input', {
    class: 'field-input', type: 'email', spellcheck: 'false', dir: 'ltr',
    placeholder: t('name@example.com'), value: target?.kind === 'email' ? target.address : '',
    'aria-label': t('Email address'),
  });
  const subject = h('input', {
    class: 'field-input', type: 'text', placeholder: t('Subject (optional)'),
    value: target?.kind === 'email' ? target.subject ?? '' : '', 'aria-label': t('Subject'),
  });
  const body = h('input', {
    class: 'field-input', type: 'text', placeholder: t('Message (optional)'),
    value: target?.kind === 'email' ? target.body ?? '' : '', 'aria-label': t('Message'),
  });

  const problem = h('p', { class: 'link-problem', role: 'alert', hidden: true });

  const radios = new Map<Kind, HTMLInputElement>();
  const rows = new Map<Kind, HTMLElement>();
  const fields: Record<Kind, HTMLElement> = {
    url: h('div', { class: 'link-fields' }, url),
    page: h('div', { class: 'link-fields' }, h('div', { class: 'link-row' }, pageSelect,
      h('button', { class: 'btn small', type: 'button' }, t('Use where I am now'))), pageNote),
    named: h('div', { class: 'link-fields' },
      options.named.length ? namedSelect : h('p', { class: 'field-hint' }, t('This document has no named positions. Add a bookmark, or link to a page instead.'))),
    email: h('div', { class: 'link-fields' }, address, subject, body),
  };

  const pick = (next: Kind) => {
    kind = next;
    for (const [key, radio] of radios) radio.checked = key === next;
    for (const [key, row] of rows) row.classList.toggle('picked', key === next);
    for (const key of KINDS) fields[key].hidden = key !== next;
    problem.hidden = true;
    const focus = next === 'url' ? url : next === 'page' ? pageSelect : next === 'named' ? namedSelect : address;
    focus.focus();
    if (focus instanceof HTMLInputElement) focus.select();
  };

  const rowFor = (key: Kind): HTMLElement => {
    const radio = h('input', { type: 'radio', name: 'link-kind', value: key }) as HTMLInputElement;
    radio.checked = key === kind;
    radio.addEventListener('change', () => pick(key));
    radios.set(key, radio);
    const row = h('label', { class: `link-choice${key === kind ? ' picked' : ''}` }, radio, h('span', {}, t(KIND_LABELS[key])));
    rows.set(key, row);
    return row;
  };

  const showDown = () => {
    const page = options.pages.find((p) => p.id === chosenPage);
    pageNote.textContent = page ? t('Opens {page} {where}.', { page: page.label, where: downWords(down) }) : '';
  };
  showDown();
  pageSelect.addEventListener('change', () => {
    chosenPage = pageSelect.value;
    down = 0;
    showDown();
  });
  (fields.page.querySelector('button') as HTMLButtonElement).addEventListener('click', () => {
    if (!options.where) return;
    chosenPage = options.where.pageId;
    down = options.where.down;
    pageSelect.value = chosenPage;
    showDown();
  });

  // --- how it looks ------------------------------------------------------------

  const thickness = h('input', { class: 'field-input link-thickness', type: 'number', dir: 'ltr', min: '0', max: String(MAX_LINK_BORDER), step: '1', value: String(Math.round(border.width)) }) as HTMLInputElement;
  const thicknessNote = h('p', { class: 'field-hint' });
  const showThickness = () => {
    thicknessNote.textContent = Number(thickness.value) > 0
      ? t('A {width} pt border round the box, on screen and on paper.', { width: thickness.value })
      : t('No border: the link is invisible until the pointer is over it.');
  };
  thickness.addEventListener('input', showThickness);
  showThickness();

  const styleRow = h('div', { class: 'segmented' });
  for (const style of BORDER_STYLES) {
    const button = h('button', { class: 'seg', type: 'button', 'aria-pressed': String(border.style === style.value) }, t(style.label));
    button.addEventListener('click', () => {
      border.style = style.value;
      for (const other of Array.from(styleRow.children)) other.setAttribute('aria-pressed', String(other === button));
    });
    styleRow.append(button);
  }

  const highlightRow = h('div', { class: 'segmented' });
  for (const mode of HIGHLIGHTS) {
    const button = h('button', { class: 'seg', type: 'button', 'aria-pressed': String(border.highlight === mode.value) }, t(mode.label));
    button.addEventListener('click', () => {
      border.highlight = mode.value;
      for (const other of Array.from(highlightRow.children)) other.setAttribute('aria-pressed', String(other === button));
    });
    highlightRow.append(button);
  }

  const swatches = h('div', { class: 'swatch-grid' });
  const paint = (colour: string) => {
    border.color = colour;
    for (const swatch of Array.from(swatches.children)) {
      const own = (swatch as HTMLElement).dataset.colour;
      swatch.setAttribute('aria-pressed', String(!!own && own.toLowerCase() === colour.toLowerCase()));
    }
  };
  for (const colour of BORDER_COLOURS) {
    const swatch = h('button', { class: 'swatch', type: 'button', style: `--swatch:${colour}`, title: colour, 'aria-pressed': String(border.color.toLowerCase() === colour.toLowerCase()) });
    (swatch as HTMLElement).dataset.colour = colour;
    swatch.addEventListener('click', () => paint(colour));
    swatches.append(swatch);
  }
  const custom = h('input', { class: 'swatch swatch-custom', type: 'color', value: border.color, title: t('Custom colour') });
  custom.addEventListener('input', () => paint(custom.value));
  swatches.append(custom);

  // --- the two tabs ------------------------------------------------------------

  const destinationPanel = h('div', { class: 'link-panel' },
    ...KINDS.map(rowFor), ...KINDS.map((key) => fields[key]), problem);
  const appearancePanel = h('div', { class: 'link-panel', hidden: true },
    h('label', { class: 'field-label' }, t('Border')),
    thickness, thicknessNote,
    h('label', { class: 'field-label' }, t('Style')), styleRow,
    h('label', { class: 'field-label' }, t('Colour')), swatches,
    h('label', { class: 'field-label' }, t('When clicked')), highlightRow);

  const tabs = h('div', { class: 'segmented link-tabs', role: 'tablist' });
  const tabButtons = new Map<string, HTMLElement>();
  for (const [key, label] of [['destination', t('Destination')], ['appearance', t('Appearance')]] as [string, string][]) {
    const button = h('button', { class: 'seg', type: 'button', role: 'tab', 'aria-pressed': String(key === 'destination') }, label);
    button.addEventListener('click', () => {
      destinationPanel.hidden = key !== 'destination';
      appearancePanel.hidden = key !== 'appearance';
      for (const [other, element] of tabButtons) element.setAttribute('aria-pressed', String(other === key));
    });
    tabButtons.set(key, button);
    tabs.append(button);
  }

  pick(kind);

  let chosen: LinkChoice | null = null;

  /** Reads the dialog: the target it names, or a problem to show in place. */
  const read = (): string | null => {
    const width = Math.max(0, Math.min(MAX_LINK_BORDER, Math.round(Number(thickness.value) || 0)));
    if (kind === 'url') {
      const checked = normalizeUrl(url.value);
      if (!checked.ok) {
        return checked.problem === 'empty' ? t('Type the web address to open.')
          : checked.problem === 'scheme' ? t('Only web addresses (http and https) can be opened from a link.')
            : t('That web address isn’t complete. Check it and try again.');
      }
      chosen = { target: { kind: 'url', url: checked.url }, border: { ...border, width } };
      return null;
    }
    if (kind === 'page') {
      if (!chosenPage) return t('Pick a page for the link to open.');
      chosen = { target: { kind: 'page', pageId: chosenPage, down }, border: { ...border, width } };
      return null;
    }
    if (kind === 'named') {
      if (!namedSelect.value) return t('This document has no named positions to link to.');
      chosen = { target: { kind: 'named', name: namedSelect.value }, border: { ...border, width } };
      return null;
    }
    if (!looksLikeEmail(address.value)) return t('Type an email address, like name@example.com.');
    const mail = { address: address.value.trim(), subject: subject.value.trim(), body: body.value.trim() };
    chosen = { target: { kind: 'email', address: mail.address, ...(mail.subject ? { subject: mail.subject } : {}), ...(mail.body ? { body: mail.body } : {}) }, border: { ...border, width } };
    return null;
  };

  const panel = h('div', { class: 'link-dialog' }, tabs, destinationPanel, appearancePanel);

  return modal({
    title: options.title,
    body: panel,
    wide: true,
    buttons: [
      { label: t('Cancel'), value: 'cancel' },
      { label: t('OK'), value: 'ok', primary: true },
    ],
    validate: () => {
      const complaint = read();
      if (complaint) {
        problem.textContent = complaint;
        problem.hidden = false;
        return false;
      }
      return true;
    },
  }).then((value) => (value === 'ok' ? chosen : null));
}

/** A short line naming where a link goes, for the properties panel and tooltips. */
export function linkSummary(target: LinkTarget, pageNumberOf: (pageId: string) => number | null): string {
  switch (target.kind) {
    case 'url': return target.url;
    case 'email': return mailtoUri(target);
    case 'named': return t('Named position “{name}”', { name: target.name });
    case 'page': {
      const n = pageNumberOf(target.pageId);
      return n === null ? t('A page that is no longer here') : t('Page {n}, {where}', { n, where: downWords(target.down) });
    }
  }
}
