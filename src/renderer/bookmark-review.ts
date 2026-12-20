// SPDX-License-Identifier: GPL-3.0-or-later
// The sheet that shows the headings a document was read for, before any of them
// becomes a bookmark.
//
// Reading a PDF for headings is a guess, so the guess is never written down
// directly: this lists what it found, each title editable, each row there to be
// thrown away. Only what is left when he presses the button is written.

import { t } from '../shared/i18n';
import type { HeadingCandidate, HeadingReason, ScanStats } from './bookmark-scan';
import { h, modal } from './ui';

export interface ReviewOptions {
  candidates: readonly HeadingCandidate[];
  stats: ScanStats;
  /** The page number to show for a page id, counting from 1. */
  pageNumber: (pageId: string) => number;
  /** How many bookmarks the document already has. They are always kept. */
  existing: number;
  /** How sure a heading has to be to start out ticked: above 1 is surer. */
  strictness: number;
  /** Shows a heading's place on the page. */
  onShow: (candidate: HeadingCandidate) => void;
}

interface Row {
  candidate: HeadingCandidate;
  title: string;
  level: number;
  checked: boolean;
}

/** The reasons a heading was picked, in the sheet's own words. */
function why(reason: HeadingReason): string {
  switch (reason) {
    case 'size': return t('set larger than the text');
    case 'weight': return t('set in a heavier face');
    case 'numbering': return t('numbered');
    case 'alone': return t('alone on its page');
    case 'top': return t('at the top of its page');
  }
}

/**
 * Asks which of the headings to keep. Returns them with any changes he made, or
 * null if he closed the sheet: nothing has been written either way.
 */
export async function reviewHeadings(options: ReviewOptions): Promise<HeadingCandidate[] | null> {
  const { stats } = options;
  let strictness = options.strictness;
  let rows: Row[] = [];
  const sure = () => Math.min(1, 0.45 + (strictness - 1) * 0.2);

  const take = (candidates: readonly HeadingCandidate[]) => {
    rows = candidates.map((candidate) => ({
      candidate,
      title: candidate.title,
      level: candidate.level,
      // a title that looks misread is never ticked for you
      checked: !candidate.doubt && candidate.score >= sure(),
    }));
  };
  take(options.candidates);

  const count = h('span', { class: 'bm-build-count' });
  const list = h('div', { class: 'bm-build-list', role: 'group', 'aria-label': t('Headings found') });
  const lead = h('p', { class: 'bm-build-lead' });
  const notes = h('div', { class: 'bm-build-notes' });

  const refreshCount = () => {
    const chosen = rows.filter((row) => row.checked).length;
    count.textContent = t('Chosen {count} of {total}', { count: chosen, total: rows.length });
  };

  /** Ticks and unticks what is on screen, leaving titles and levels as he set them. */
  const syncChecks = () => {
    const boxes = list.querySelectorAll<HTMLInputElement>('.bm-build-box');
    rows.forEach((row, at) => {
      const box = boxes[at];
      if (!box) return;
      box.checked = row.checked;
      box.closest('.bm-build-row')?.classList.toggle('off', !row.checked);
    });
    refreshCount();
  };

  const draw = () => {
    lead.textContent = t('Found {count, plural, one {# heading} other {# headings}} in {pages, plural, one {# page} other {# pages}}.', {
      count: rows.length,
      pages: stats.pages,
    });
    notes.replaceChildren(
      ...(stats.empty
        ? [h('p', { class: 'bm-build-note' }, t('{count, plural, one {# page has} other {# pages have}} no text: they are scans. Run Tools › Recognise text first to include them.', { count: stats.empty }))]
        : []),
      ...(options.existing
        ? [h('p', { class: 'bm-build-note' }, t('This PDF already has {count, plural, one {# bookmark} other {# bookmarks}}. They are kept, and the new ones go after them.', { count: options.existing }))]
        : []),
    );

    list.replaceChildren(...rows.map((row, at) => {
      const page = options.pageNumber(row.candidate.pageId);
      const box = h('input', { type: 'checkbox', class: 'bm-build-box', 'aria-label': row.title || t('Heading') }) as HTMLInputElement;
      box.checked = row.checked;
      box.addEventListener('change', () => {
        row.checked = box.checked;
        refreshCount();
      });

      const title = h('input', { type: 'text', class: 'bm-build-title', dir: 'auto', value: row.title }) as HTMLInputElement;
      title.addEventListener('input', () => {
        row.title = title.value;
        box.setAttribute('aria-label', title.value || t('Heading'));
      });
      // the title is edited in place; everything else about the row opens the page
      title.addEventListener('click', (e) => e.stopPropagation());

      const go = h('button', {
        type: 'button', class: 'bm-build-go', title: t('Show this on the page'),
      }, h('span', { class: 'bm-build-page' }, page > 0 ? String(page) : '–'));
      go.addEventListener('click', () => options.onShow(row.candidate));

      const out = h('button', { type: 'button', class: 'bm-build-level', title: t('Move out a level'), tabindex: '-1' }, '←');
      out.addEventListener('click', () => {
        const floor = at > 0 ? 1 : 1;
        row.level = Math.max(floor, row.level - 1);
        apply();
      });
      const into = h('button', { type: 'button', class: 'bm-build-level', title: t('Move in a level'), tabindex: '-1' }, '→');
      into.addEventListener('click', () => {
        const ceiling = at > 0 ? rows[at - 1].level + 1 : 1;
        row.level = Math.min(4, Math.min(ceiling, row.level + 1));
        apply();
      });

      const unsure = row.candidate.doubt || row.candidate.score < sure();
      const marks = h('span', { class: 'bm-build-marks' },
        unsure
          ? h('span', {
              class: 'bm-build-unsure',
              title: row.candidate.doubt
                ? t('Read badly: two lines may have run together. Check it on the page.')
                : t('Not sure: check it on the page'),
            }, '?')
          : null);

      // why it was picked, on hover: the row itself is for the title
      const rowEl = h('div', {
        class: `bm-build-row${row.checked ? '' : ' off'}`,
        style: `--depth:${row.level - 1}`,
        title: [...row.candidate.reasons.map(why), ...(row.candidate.doubt ? [t('read badly')] : [])].join(', '),
      }, box, out, into, title, go, marks);
      return rowEl;
    }));
    refreshCount();
  };

  /** Only the indentation changes when a level moves, so the list is not rebuilt. */
  const apply = () => {
    const rowEls = list.querySelectorAll<HTMLElement>('.bm-build-row');
    rows.forEach((row, at) => {
      const el = rowEls[at];
      if (el) el.style.setProperty('--depth', String(row.level - 1));
    });
  };

  const all = h('button', { type: 'button', class: 'btn small' }, t('Choose all'));
  all.addEventListener('click', () => {
    rows.forEach((row) => (row.checked = true));
    syncChecks();
  });
  const none = h('button', { type: 'button', class: 'btn small' }, t('Choose none'));
  none.addEventListener('click', () => {
    rows.forEach((row) => (row.checked = false));
    syncChecks();
  });

  const howSure = h('select', { class: 'field-input bm-build-sure', 'aria-label': t('How sure') }) as HTMLSelectElement;
  for (const [value, label] of [['1.3', t('Surer')], ['1', t('Balanced')], ['0.7', t('More')]] as const) {
    howSure.append(h('option', { value }, label));
  }
  howSure.value = String(strictness);
  howSure.addEventListener('change', () => {
    strictness = Number(howSure.value);
    rows.forEach((row) => (row.checked = row.candidate.score >= sure()));
    syncChecks();
  });

  const body = h('div', { class: 'bm-build' },
    lead, notes,
    h('div', { class: 'bm-build-tools' }, all, none, count, howSure),
    list);

  draw();

  const answer = await modal({
    title: t('Bookmarks from headings'),
    body,
    buttons: [
      { label: t('Cancel'), value: 'cancel' },
      { label: t('Add bookmarks'), value: 'add', primary: true },
    ],
    validate: (value) => {
      if (value !== 'add') return true;
      // a title emptied out is left out rather than written as nothing
      rows.forEach((row) => {
        if (row.checked && !row.title.trim()) row.checked = false;
      });
      if (rows.some((row) => row.checked)) return true;
      count.textContent = t('Choose at least one heading.');
      return false;
    },
  });
  if (answer !== 'add') return null;

  return rows
    .filter((row) => row.checked && row.title.trim())
    .map((row) => ({ ...row.candidate, title: row.title.trim(), level: row.level }));
}
