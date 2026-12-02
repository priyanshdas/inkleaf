// SPDX-License-Identifier: GPL-3.0-or-later
// Printing. The document is saved to memory first (so every mark, form
// value, crop and watermark is exactly as it will be in the file), each page
// is drawn as a sharp picture, and Inkleaf shows those pictures as a preview,
// with a choice of which pages to print. Then the system print dialog takes
// it from there (on Windows that dialog has no preview of its own).

import { t } from '../shared/i18n';
import type { EditorDoc } from './document';
import { parseRanges } from './page-tools';
import { loadPdf } from './pdf';
import { rememberedToner, rememberToner, tonerPicture, type TonerMode } from './toner';
import { h, modal } from './ui';

/** Print resolution. 200 dpi is crisp on paper without huge memory use. */
const DPI = 200;
const MAX_SIDE = 4200;

/**
 * Prints `doc`. `current` is the page on screen (zero-based), offered as
 * "Current page" in the preview.
 */
export async function printDocument(doc: EditorDoc, progress: (done: number, total: number) => void, current = 0, beforePreview?: () => void): Promise<void> {
  // an XFA form's own scripts get to run before and after it's printed (a
  // last check, a warning that it isn't finished yet)
  const { xfaOf } = await import('./xfa');
  const { scriptsOf } = await import('./xfa/scripting');
  const scripts = scriptsOf(xfaOf(doc));
  if (scripts && !scripts.failed) {
    await scripts.flush();
    await scripts.before('prePrint');
  }
  try {
    await printPages(doc, progress, current, beforePreview);
  } finally {
    if (scripts && !scripts.failed) await scripts.before('postPrint');
  }
}

async function printPages(doc: EditorDoc, progress: (done: number, total: number) => void, current: number, beforePreview?: () => void): Promise<void> {
  const { exportPdf } = await import('./exporter');
  // an XFA form is printed from a regular PDF copy, as its pages are HTML (xfa.ts)
  const { xfaOf, xfaToRegularPdf } = await import('./xfa');
  const form = xfaOf(doc);
  const { bytes } = form
    ? { bytes: await xfaToRegularPdf(form, (html) => window.inkleaf.htmlToPdf(html, { margin: 0 })) }
    : await exportPdf(doc);
  // phones print the PDF itself, which is sharper and lighter than pictures of the pages
  if (window.inkleaf.printPdf) {
    progress(1, 1);
    return window.inkleaf.printPdf(doc.name, bytes);
  }
  const pdf = await loadPdf(bytes);
  const root = document.createElement('div');
  root.id = 'print-root';
  const urls: string[] = [];
  try {
    for (let i = 1; i <= pdf.numPages; i++) {
      progress(i - 1, pdf.numPages);
      const page = await pdf.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(DPI / 72, MAX_SIDE / Math.max(base.width, base.height));
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const ctx = canvas.getContext('2d', { alpha: false })!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: ctx, viewport, intent: 'print' }).promise;
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error(t('Couldn’t prepare a page for printing')))), 'image/jpeg', 0.92));
      canvas.width = canvas.height = 0;
      urls.push(URL.createObjectURL(blob));
    }
    progress(pdf.numPages, pdf.numPages);
    beforePreview?.();
    const picked = await choosePages(urls, Math.min(current, urls.length - 1));
    if (!picked) return;
    for (const i of picked.pages) {
      const img = document.createElement('img');
      img.src = picked.urls[i];
      img.alt = '';
      root.append(img);
    }
    document.body.append(root);
    await Promise.all([...root.querySelectorAll('img')].map((img) => img.decode().catch(() => {})));
    document.documentElement.classList.add('printing');
    const result = await window.inkleaf.print();
    if (!result.ok && result.reason && !/cancel/i.test(result.reason)) throw new Error(t('Printing didn’t work: {reason}', { reason: result.reason }));
  } finally {
    document.documentElement.classList.remove('printing');
    root.remove();
    urls.forEach((u) => URL.revokeObjectURL(u));
    made.forEach((u) => URL.revokeObjectURL(u));
    made.length = 0;
    pdf.loadingTask.destroy();
  }
}

/** Page pictures made with toner saved, to free once printing is done. */
const made: string[] = [];

/**
 * The preview: every page as it will print, which of them to print, and
 * whether to save toner. Returns the chosen pages (zero-based, in order) and
 * the page pictures to print them from, or null if cancelled.
 */
async function choosePages(urls: string[], current: number): Promise<{ pages: number[]; urls: string[] } | null> {
  const total = urls.length;
  let chosen = urls.map((_, i) => i);
  // the page pictures for each way of saving toner, made when first chosen
  const versions = new Map<TonerMode, string[]>([['off', urls]]);
  let toner: TonerMode = 'off';
  let preparing: Promise<void> | null = null;

  const sheets = urls.map((url, i) => h('figure', { class: 'print-sheet' },
    h('img', { src: url, alt: t('Page {n}', { n: i + 1 }), loading: 'lazy' }),
    h('figcaption', {}, String(i + 1))));
  const pages = h('div', { class: 'print-preview', role: 'list' }, ...sheets);

  const choice = (value: string, label: string, checked = false) =>
    h('label', { class: 'print-choice' }, h('input', { type: 'radio', name: 'print-pages', value, checked }), h('span', {}, label));
  const all = choice('all', t('All pages ({n})', { n: total }), true);
  const one = choice('current', t('Current page ({n})', { n: current + 1 }));
  const some = choice('some', t('Pages:'));
  const range = h('input', { class: 'field-input print-range', type: 'text', placeholder: t('e.g. 1-3, 5'), spellcheck: 'false', 'aria-label': t('Pages to print') }) as HTMLInputElement;
  some.append(range);
  const summary = h('p', { class: 'field-hint print-summary' });
  const error = h('p', { class: 'field-error' });

  const update = () => {
    const mode = (pagesForm.querySelector<HTMLInputElement>('input[name="print-pages"]:checked'))?.value;
    error.textContent = '';
    if (mode === 'current') chosen = [current];
    else if (mode === 'some') {
      const parsed = range.value.trim() ? parseRanges(range.value, total) : t('Enter at least one page.');
      if (typeof parsed === 'string') {
        chosen = [];
        if (range.value.trim()) error.textContent = parsed;
      } else chosen = parsed.flat();
    } else chosen = urls.map((_, i) => i);
    const on = new Set(chosen);
    sheets.forEach((sheet, i) => sheet.classList.toggle('skipped', !on.has(i)));
    summary.textContent = t('{count, plural, one {# page will print.} other {# pages will print.}}', { count: chosen.length });
  };
  const tonerChoice = h('select', { class: 'field-input print-toner', 'aria-label': t('Save toner') },
    new Option(t('Off'), 'off'),
    new Option(t('Lighter colours'), 'light'),
    new Option(t('Text and lines only'), 'text')) as HTMLSelectElement;
  const tonerHint = h('p', { class: 'field-hint' });
  const tonerHints: Record<TonerMode, string> = {
    off: t('Prints the pages as they are.'),
    light: t('Coloured areas print much lighter; text and lines stay dark.'),
    text: t('Prints in black and white, leaving out coloured areas and shading.'),
  };
  const showToner = async (mode: TonerMode) => {
    toner = mode;
    tonerHint.textContent = tonerHints[mode];
    let list = versions.get(mode);
    if (!list) {
      list = [];
      versions.set(mode, list);
      const job = (async () => {
        for (let i = 0; i < urls.length; i++) {
          summary.textContent = t('Preparing page {n} of {total}…', { n: i + 1, total: urls.length });
          const url = URL.createObjectURL(await tonerPicture(urls[i], mode));
          made.push(url);
          list![i] = url;
          if (toner === mode) (sheets[i].querySelector('img') as HTMLImageElement).src = url;
        }
      })();
      preparing = job;
      await job.catch(() => versions.delete(mode));
      if (preparing === job) preparing = null;
      update();
      return;
    }
    sheets.forEach((sheet, i) => { (sheet.querySelector('img') as HTMLImageElement).src = list![i] ?? urls[i]; });
  };
  tonerChoice.addEventListener('change', () => {
    const mode = tonerChoice.value as TonerMode;
    rememberToner(mode);
    void showToner(mode);
  });
  const tonerBox = h('div', { class: 'print-toner-box' },
    h('label', { class: 'field-label' }, t('Save toner'), tonerChoice), tonerHint);

  const pagesForm = h('div', { class: 'print-options' }, all, one, total > 1 ? some : '', summary, error, tonerBox);
  if (total < 2) one.remove();
  pagesForm.addEventListener('change', update);
  range.addEventListener('input', () => {
    some.querySelector('input')!.checked = true;
    update();
  });
  range.addEventListener('focus', () => {
    some.querySelector('input')!.checked = true;
    update();
  });
  // clicking a page in the preview prints just that one
  sheets.forEach((sheet, i) => sheet.addEventListener('click', () => {
    if (total < 2) return;
    some.querySelector('input')!.checked = true;
    range.value = String(i + 1);
    update();
  }));
  update();
  tonerChoice.value = rememberedToner();
  void showToner(tonerChoice.value as TonerMode);

  const answer = await modal({
    title: t('Print preview'),
    wide: true,
    body: h('div', { class: 'print-dialog' }, pages, pagesForm),
    buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Print…'), value: 'print', primary: true }],
    validate: async (value) => {
      if (value !== 'print') return true;
      // pages still being prepared for saving toner: wait for them
      while (preparing) await preparing;
      update();
      if (chosen.length) return true;
      error.textContent ||= t('Enter at least one page.');
      range.focus();
      return false;
    },
    onOpen: () => sheets[current]?.scrollIntoView({ block: 'nearest' }),
  });
  return answer === 'print' ? { pages: chosen, urls: versions.get(toner) ?? urls } : null;
}
