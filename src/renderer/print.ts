// SPDX-License-Identifier: GPL-3.0-or-later
// Printing. The document is saved to memory first (so every mark, form
// value, crop and watermark is exactly as it will be in the file), each page
// is drawn as a sharp picture, and Inkleaf shows those pictures as a preview,
// with a choice of which pages to print and how: the scale, pages per sheet,
// booklets, margins, paper and orientation (print-layout.ts), and saving
// toner. The preview follows every change. Then the system print dialog takes
// it from there (on Windows that dialog has no preview of its own).

import { t } from '../shared/i18n';
import type { EditorDoc } from './document';
import { parseRanges } from './page-tools';
import { loadPdf } from './pdf';
import {
  DEFAULT_SETTINGS, PAPER_MM, drawSheet, isPlain, localPaper, planSheets, rememberSettings, rememberedSettings,
  scaledPages, sheetCaption, usesInches, type PagePicture, type PerSheet, type PrintSettings, type SheetPlan,
} from './print-layout';
import { rememberedToner, rememberToner, tonerPicture, type TonerMode } from './toner';
import { h, modal } from './ui';

/** Print resolution. 200 dpi is crisp on paper without huge memory use. */
const DPI = 200;
const MAX_SIDE = 4200;
/** The preview's sheets: enough to read, quick to draw again. */
const PREVIEW_DPI = 48;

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
  const sizeRule = document.createElement('style');
  const urls: string[] = [];
  const sizes: { w: number; h: number }[] = [];
  try {
    for (let i = 1; i <= pdf.numPages; i++) {
      progress(i - 1, pdf.numPages);
      const page = await pdf.getPage(i);
      const base = page.getViewport({ scale: 1 });
      sizes.push({ w: base.width, h: base.height });
      const scale = Math.min(DPI / 72, MAX_SIDE / Math.max(base.width, base.height));
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const ctx = canvas.getContext('2d', { alpha: false })!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: ctx, viewport, intent: 'print' }).promise;
      urls.push(URL.createObjectURL(await jpeg(canvas)));
      canvas.width = canvas.height = 0;
    }
    progress(pdf.numPages, pdf.numPages);
    beforePreview?.();
    const fingerprint = pdf.fingerprints?.[0] ?? null;
    const picked = await choosePages(urls, sizes, Math.min(current, urls.length - 1), rememberedSettings(doc.path, fingerprint));
    if (!picked) return;
    rememberSettings(doc.path, fingerprint, picked.settings);

    let paper: { w: number; h: number } | undefined;
    if (isPlain(picked.settings)) {
      // each page on its own sheet, fitted to the paper
      for (const i of picked.pages) root.append(h('img', { src: picked.urls[i], alt: '' }));
    } else {
      // the pages laid out on sheets of the chosen paper, at print resolution
      const plan = planSheets(picked.pages, picked.settings, sizes);
      const only = scaledPages(picked.settings, urls.length);
      const pictures = await loadPictures(picked.urls, sizes, (n, total) => progress(n, total));
      const canvas = document.createElement('canvas');
      for (const sheet of plan.sheets) {
        drawSheet(canvas, plan, sheet, picked.settings, only, DPI, (p) => pictures[p]);
        const url = URL.createObjectURL(await jpeg(canvas));
        made.push(url);
        root.append(h('img', { src: url, alt: '' }));
      }
      canvas.width = canvas.height = 0;
      paper = plan.paper;
      // the paper size goes to the print dialog, so it starts on the right paper
      sizeRule.textContent = `@media print { @page { size: ${paper.w}mm ${paper.h}mm; margin: 0; } }`;
      document.head.append(sizeRule);
    }
    document.body.append(root);
    await Promise.all([...root.querySelectorAll('img')].map((img) => img.decode().catch(() => {})));
    document.documentElement.classList.add('printing');
    const result = await window.inkleaf.print(paper ? { widthMm: paper.w, heightMm: paper.h } : undefined);
    if (!result.ok && result.reason && !/cancel/i.test(result.reason)) throw new Error(t('Printing didn’t work: {reason}', { reason: result.reason }));
  } finally {
    document.documentElement.classList.remove('printing');
    root.remove();
    sizeRule.remove();
    urls.forEach((u) => URL.revokeObjectURL(u));
    made.forEach((u) => URL.revokeObjectURL(u));
    made.length = 0;
    pdf.loadingTask.destroy();
  }
}

function jpeg(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error(t('Couldn’t prepare a page for printing')))), 'image/jpeg', 0.92));
}

/** The page pictures, decoded, to draw onto sheets. */
async function loadPictures(urls: string[], sizes: { w: number; h: number }[], progress?: (n: number, total: number) => void): Promise<PagePicture[]> {
  const out: PagePicture[] = [];
  for (let i = 0; i < urls.length; i++) {
    progress?.(i, urls.length);
    const img = new Image();
    img.src = urls[i];
    await img.decode();
    out.push({ image: img, px: { w: img.naturalWidth, h: img.naturalHeight }, pt: sizes[i] });
  }
  return out;
}

/** Page pictures made with toner saved, and sheets, to free once printing is done. */
const made: string[] = [];

/**
 * The preview: every page as it will print, which of them to print, how they
 * go on the paper, and whether to save toner. Returns the chosen pages
 * (zero-based, in order), the page pictures to print them from and the
 * settings, or null if cancelled.
 */
async function choosePages(urls: string[], sizes: { w: number; h: number }[], current: number, remembered: PrintSettings): Promise<{ pages: number[]; urls: string[]; settings: PrintSettings } | null> {
  const total = urls.length;
  let chosen = urls.map((_, i) => i);
  const settings: PrintSettings = { ...remembered, custom: { ...remembered.custom } };
  // the page pictures for each way of saving toner, made when first chosen
  const versions = new Map<TonerMode, string[]>([['off', urls]]);
  let toner: TonerMode = 'off';
  let preparing: Promise<void> | null = null;

  // the preview: the pages themselves, or the sheets they're laid out on
  const sheets = urls.map((url, i) => h('figure', { class: 'print-sheet' },
    h('img', { src: url, alt: t('Page {n}', { n: i + 1 }), loading: 'lazy' }),
    h('figcaption', {}, String(i + 1))));
  const pages = h('div', { class: 'print-preview', role: 'list' }, ...sheets);
  const laidOut = h('div', { class: 'print-preview print-laid-out', role: 'list', hidden: true });
  const previewSize = h('p', { class: 'field-hint print-paper-note' });

  const choice = (value: string, label: string, checked = false) =>
    h('label', { class: 'print-choice' }, h('input', { type: 'radio', name: 'print-pages', value, checked }), h('span', {}, label));
  const all = choice('all', t('All pages ({n})', { n: total }), true);
  const one = choice('current', t('Current page ({n})', { n: current + 1 }));
  const some = choice('some', t('Pages:'));
  const range = h('input', { class: 'field-input print-range', type: 'text', placeholder: t('e.g. 1-3, 5'), spellcheck: 'false', 'aria-label': t('Pages to print') }) as HTMLInputElement;
  some.append(range);
  const summary = h('p', { class: 'field-hint print-summary' });
  const error = h('p', { class: 'field-error' });

  // --- the layout settings ---
  const select = (cls: string, label: string, options: [string, string][]) =>
    h('select', { class: `field-input ${cls}`, 'aria-label': label }, ...options.map(([v, l]) => new Option(l, v))) as HTMLSelectElement;
  const row = (label: string, ...controls: (Node | string)[]) =>
    h('label', { class: 'print-row' }, h('span', {}, label), h('span', { class: 'print-row-controls' }, ...controls));
  const local = localPaper();
  const paper = select('print-paper', t('Paper'), [
    ['auto', t('Usual ({paper})', { paper: local })],
    ...(['A4', 'Letter', 'Legal', 'A3', 'A5', 'Tabloid'] as const).map((p): [string, string] => [p, p]),
  ]);
  const orientation = select('print-orientation', t('Orientation'), [['auto', t('Automatic')], ['portrait', t('Portrait')], ['landscape', t('Landscape')]]);
  const perSheet = select('print-per-sheet', t('Pages per sheet'), ['1', '2', '4', '6', '9', '16'].map((n): [string, string] => [n, n]));
  const order = select('print-order', t('Page order'), [['rows', t('Across, then down')], ['columns', t('Down, then across')]]);
  const border = h('input', { type: 'checkbox', class: 'print-border' }) as HTMLInputElement;
  const booklet = h('input', { type: 'checkbox', class: 'print-booklet' }) as HTMLInputElement;
  const bookletHint = h('p', { class: 'field-hint print-booklet-hint', hidden: true }, t('Print on both sides, flipping on the short edge, then fold the stack in half.'));
  const scale = select('print-scale', t('Scale'), [['fit', t('Fit to page')], ['shrink', t('Shrink oversized pages')], ['actual', t('Actual size')], ['custom', t('Custom')]]);
  const percent = h('input', { class: 'field-input print-percent', type: 'number', min: '10', max: '400', step: '5', 'aria-label': t('Scale, in percent') }) as HTMLInputElement;
  const scaleFor = select('print-scale-for', t('Scale applies to'), [['all', t('All pages')], ['some', t('Only pages:')]]);
  const scaleRange = h('input', { class: 'field-input print-scale-range', type: 'text', placeholder: t('e.g. 1-3, 5'), spellcheck: 'false', 'aria-label': t('Pages the scale applies to') }) as HTMLInputElement;
  const margins = select('print-margins', t('Margins'), [['default', t('Default')], ['none', t('None')], ['minimum', t('Minimum')], ['custom', t('Custom')]]);
  const side = (cls: string, label: string) => h('input', { class: `field-input print-margin ${cls}`, type: 'number', min: '0', step: '0.5', 'aria-label': label }) as HTMLInputElement;
  const mTop = side('print-margin-top', t('Top margin'));
  const mBottom = side('print-margin-bottom', t('Bottom margin'));
  const mLeft = side('print-margin-left', t('Left margin'));
  const mRight = side('print-margin-right', t('Right margin'));
  const unit = h('span', { class: 'print-unit' });
  const customMargins = h('div', { class: 'print-margins-custom', hidden: true },
    h('label', {}, h('span', {}, t('Top')), mTop), h('label', {}, h('span', {}, t('Bottom')), mBottom),
    h('label', {}, h('span', {}, t('Left')), mLeft), h('label', {}, h('span', {}, t('Right')), mRight), unit);
  const reset = h('button', { class: 'btn small print-reset', type: 'button' }, t('Reset'));

  const inches = () => usesInches(settings.paper === 'auto' ? local : settings.paper);
  const toShown = (mm: number) => (inches() ? Math.round((mm / 25.4) * 100) / 100 : Math.round(mm * 10) / 10);
  const fromShown = (v: number) => (inches() ? v * 25.4 : v);

  /** The controls showing `settings`. */
  const showSettings = () => {
    paper.value = settings.paper;
    orientation.value = settings.orientation;
    perSheet.value = String(settings.perSheet);
    order.value = settings.order;
    border.checked = settings.border;
    booklet.checked = settings.booklet;
    scale.value = settings.scale;
    percent.value = String(settings.percent);
    scaleFor.value = settings.scaleOnly ? 'some' : 'all';
    scaleRange.value = settings.scaleOnly;
    margins.value = settings.margins;
    mTop.value = String(toShown(settings.custom.top));
    mBottom.value = String(toShown(settings.custom.bottom));
    mLeft.value = String(toShown(settings.custom.left));
    mRight.value = String(toShown(settings.custom.right));
    unit.textContent = inches() ? t('inches') : t('mm');
    enable();
  };
  /** What depends on what: a custom scale needs its percentage, a booklet has its own layout. */
  const enable = () => {
    percent.disabled = settings.scale !== 'custom';
    scaleRange.hidden = scaleFor.value !== 'some';
    perSheet.disabled = order.disabled = settings.booklet;
    order.disabled ||= settings.perSheet === 1;
    customMargins.hidden = settings.margins !== 'custom';
    bookletHint.hidden = !settings.booklet;
    reset.hidden = isPlain(settings);
  };
  /** `settings` from the controls. */
  const readSettings = () => {
    settings.paper = paper.value as PrintSettings['paper'];
    settings.orientation = orientation.value as PrintSettings['orientation'];
    settings.perSheet = Number(perSheet.value) as PerSheet;
    settings.order = order.value as PrintSettings['order'];
    settings.border = border.checked;
    settings.booklet = booklet.checked;
    settings.scale = scale.value as PrintSettings['scale'];
    const pct = Number(percent.value);
    if (Number.isFinite(pct) && pct >= 10 && pct <= 400) settings.percent = pct;
    settings.scaleOnly = scaleFor.value === 'some' ? scaleRange.value.trim() : '';
    settings.margins = margins.value as PrintSettings['margins'];
    const read = (input: HTMLInputElement, was: number) => {
      const v = Number(input.value);
      return Number.isFinite(v) && v >= 0 && v < 200 ? fromShown(v) : was;
    };
    settings.custom = { top: read(mTop, settings.custom.top), right: read(mRight, settings.custom.right), bottom: read(mBottom, settings.custom.bottom), left: read(mLeft, settings.custom.left) };
    enable();
  };

  // --- the preview of laid-out sheets ---
  /** Small page pictures for the preview, made once for each toner version. */
  const previewPictures = new Map<string, Promise<PagePicture>>();
  const previewPicture = (url: string, i: number) => {
    let p = previewPictures.get(url);
    if (!p) {
      p = (async () => {
        const blob = await (await fetch(url)).blob();
        const width = Math.max(1, Math.round((sizes[i].w / 72) * PREVIEW_DPI * 2));
        const image = await createImageBitmap(blob, { resizeWidth: width, resizeQuality: 'medium' });
        return { image, px: { w: image.width, h: image.height }, pt: sizes[i] };
      })();
      previewPictures.set(url, p);
    }
    return p;
  };
  let drawing = 0;
  let plan: SheetPlan | null = null;
  /** The sheet on show: one canvas, drawn again where it is so the pane does not
   * jump, with what it is made of under it. Made the first time a laid-out job is
   * drawn, so a plain job's dialog holds nothing but its pages. */
  let sheetCanvas: HTMLCanvasElement | null = null;
  let sheetFacts: HTMLElement | null = null;
  let sheetFigure: HTMLElement | null = null;
  const sheetOnShow = () => {
    if (!sheetFigure) {
      sheetCanvas = h('canvas') as HTMLCanvasElement;
      sheetFacts = h('p', { class: 'print-facts' });
      sheetFigure = h('figure', { class: 'print-sheet laid-out', role: 'listitem' }, sheetCanvas, sheetFacts);
      laidOut.append(sheetFigure);
    }
    return { canvas: sheetCanvas!, facts: sheetFacts!, figure: sheetFigure! };
  };

  /** What the sheet on show is made of: the page's own size and the paper's, in
   * the units the window is already counting margins in. */
  const factsLine = (sheet: (number | null)[], paper: SheetPlan['paper']): string => {
    const page = sheet.find((pg): pg is number => pg !== null) ?? current;
    const size = sizes[page] ?? { w: 595, h: 842 };
    const showPt = (pt: number) => (inches() ? Math.round((pt / 72) * 100) / 100 : Math.round((pt / 72) * 25.4 * 10) / 10);
    const showMm = (mm: number) => (inches() ? Math.round((mm / 25.4) * 100) / 100 : Math.round(mm * 10) / 10);
    return t('Document: {w} × {h} {unit} · Paper: {pw} × {ph} {unit}', {
      w: String(showPt(size.w)), h: String(showPt(size.h)),
      pw: String(showMm(paper.w)), ph: String(showMm(paper.h)),
      unit: inches() ? t('inches') : t('mm'),
    });
  };

  // --- stepping through what the preview shows --------------------------------
  /** Which sheet (a laid-out job) or page (a plain one) the preview is on. */
  let shown = 0;
  const pageNumber = h('input', { class: 'field-input print-page-number', type: 'text', inputmode: 'numeric', 'aria-label': t('Page') }) as HTMLInputElement;
  const totalText = h('b', { class: 'print-total' });
  const previous = h('button', { class: 'btn small print-prev', type: 'button', 'aria-label': t('Previous page'), title: t('Previous page') }, '‹');
  const nextButton = h('button', { class: 'btn small print-next', type: 'button', 'aria-label': t('Next page'), title: t('Next page') }, '›');
  const slider = h('input', { class: 'print-slider', type: 'range', min: '1', max: '1', value: '1', 'aria-label': t('Page') }) as HTMLInputElement;
  const sheetLine = h('p', { class: 'print-sheet-caption' });
  const nav = h('div', { class: 'print-preview-nav' },
    h('div', { class: 'print-pager' }, previous, h('div', { class: 'print-counter' }, pageNumber, h('span', { class: 'print-of' }, '/', totalText)), nextButton),
    slider,
    sheetLine);

  /** How many of them there are: the sheets of a laid-out job, the pages of a
   * plain one. */
  const hereTotal = () => (isPlain(settings) ? total : Math.max(1, plan?.sheets.length ?? 1));

  /** What is on show, in words: which sheet, and the pages on it, with the face
   * of the paper for a booklet. A plain job shows every page and numbers them
   * already, so it has no line of its own. */
  const lineFor = (sheet: (number | null)[], at: number): string => {
    const pages = sheetCaption(sheet);
    const count = Math.max(1, plan?.sheets.length ?? 1);
    if (!settings.booklet) return t('Sheet {n} of {total} · pages {pages}', { n: at + 1, total: count, pages });
    return t('Side {n} of {total} · sheet {sheet}, {side} · pages {pages}', {
      n: at + 1, total: count, sheet: Math.floor(at / 2) + 1, side: at % 2 === 0 ? t('front') : t('back'), pages,
    });
  };

  /** The counter, the arrows and the slider, for the thing on show. */
  const showHere = () => {
    const count = hereTotal();
    shown = Math.max(0, Math.min(shown, count - 1));
    if (document.activeElement !== pageNumber) pageNumber.value = String(shown + 1);
    totalText.textContent = String(count);
    slider.max = String(count);
    slider.value = String(shown + 1);
    previous.disabled = shown <= 0;
    nextButton.disabled = shown >= count - 1;
  };

  /** Marks the page on show, in a job that shows every page at once. */
  const markPage = () => {
    sheets.forEach((figure, i) => figure.classList.toggle('current', i === shown));
  };

  /** Goes to one of them and draws it. */
  const goTo = (index: number) => {
    shown = Math.max(0, Math.min(index, hereTotal() - 1));
    if (isPlain(settings)) {
      markPage();
      sheets[shown]?.scrollIntoView({ block: 'nearest' });
      showHere();
      return;
    }
    void drawPreview();
  };

  previous.addEventListener('click', () => goTo(shown - 1));
  nextButton.addEventListener('click', () => goTo(shown + 1));
  slider.addEventListener('input', () => goTo(Number(slider.value) - 1));
  const commitPage = () => {
    const typed = Number(pageNumber.value);
    goTo(Number.isFinite(typed) && typed >= 1 ? Math.round(typed) - 1 : shown);
    showHere();
  };
  pageNumber.addEventListener('change', commitPage);
  pageNumber.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    commitPage();
  });

  const drawPreview = async () => {
    const run = ++drawing;
    const plain = isPlain(settings);
    pages.hidden = !plain;
    laidOut.hidden = plain;
    if (plain) {
      previewSize.textContent = '';
      sheetLine.hidden = true;
      markPage();
      showHere();
      return;
    }
    plan = planSheets(chosen, settings, sizes);
    const only = scaledPages(settings, total);
    const list = versions.get(toner) ?? urls;
    const p = plan.paper;
    previewSize.textContent = t('{count, plural, one {# sheet} other {# sheets}} of {paper}, {orientation}', {
      count: plan.sheets.length, paper: p.name, orientation: p.landscape ? t('landscape') : t('portrait'),
    });
    // One sheet, as large as the pane, drawn as the paper it will print on: the
    // sheet the arrows, the number and the slider are on. It opens on the first
    // sheet of the job.
    showHere();
    const onShow = plan.sheets[shown] ?? plan.sheets[0];
    if (!onShow) return;
    const pics = new Map<number, PagePicture>();
    for (const pg of onShow) if (pg !== null) pics.set(pg, await previewPicture(list[pg] ?? urls[pg], pg));
    if (run !== drawing) return;
    const { canvas, facts, figure } = sheetOnShow();
    drawSheet(canvas, plan, onShow, settings, only, PREVIEW_DPI * 2, (pg) => pics.get(pg) ?? null);
    // a sheet with none of its pages being printed is still shown, faded, so the
    // preview keeps saying what the job will do
    const printing = new Set(chosen);
    figure.classList.toggle('skipped', !onShow.some((pg) => pg !== null && printing.has(pg)));
    facts.textContent = factsLine(onShow, plan.paper);
    sheetLine.hidden = false;
    sheetLine.textContent = lineFor(onShow, shown);
  };
  let pending = 0;
  const redraw = () => {
    window.clearTimeout(pending);
    // back to plain pages shows them straight away; sheets take a moment to draw
    if (isPlain(settings)) {
      void drawPreview();
      return;
    }
    pending = window.setTimeout(() => void drawPreview(), 120);
  };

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
    redraw();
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
    redraw();
  };
  tonerChoice.addEventListener('change', () => {
    const mode = tonerChoice.value as TonerMode;
    rememberToner(mode);
    void showToner(mode);
  });
  const tonerBox = h('div', { class: 'print-toner-box' },
    h('label', { class: 'field-label' }, t('Save toner'), tonerChoice), tonerHint);

  const layoutBox = h('div', { class: 'print-layout' },
    h('h3', { class: 'print-heading' }, t('Layout'), reset),
    row(t('Paper'), paper),
    row(t('Orientation'), orientation),
    row(t('Pages per sheet'), perSheet),
    row(t('Page order'), order),
    h('label', { class: 'print-check' }, border, h('span', {}, t('Border around each page'))),
    h('label', { class: 'print-check' }, booklet, h('span', {}, t('Print as a booklet'))),
    bookletHint,
    row(t('Scale'), scale, percent, h('span', { class: 'print-unit' }, '%')),
    row(t('Scale applies to'), scaleFor),
    scaleRange,
    row(t('Margins'), margins),
    customMargins,
    previewSize);
  layoutBox.addEventListener('input', (e) => {
    if (e.target === scaleRange || (e.target as HTMLElement).classList.contains('print-margin') || e.target === percent) {
      readSettings();
      redraw();
    }
  });
  layoutBox.addEventListener('change', () => {
    const paperBefore = inches();
    readSettings();
    // a different paper may count in other units: show the margins in them
    if (inches() !== paperBefore) showSettings();
    redraw();
  });
  reset.addEventListener('click', () => {
    Object.assign(settings, { ...DEFAULT_SETTINGS, custom: { ...DEFAULT_SETTINGS.custom } });
    showSettings();
    redraw();
  });

  const pagesForm = h('div', { class: 'print-options' }, all, one, total > 1 ? some : '', summary, error, layoutBox, tonerBox);
  if (total < 2) one.remove();
  pagesForm.querySelectorAll('input[name="print-pages"]').forEach((r) => r.addEventListener('change', update));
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
  showSettings();
  update();
  tonerChoice.value = rememberedToner();
  void showToner(tonerChoice.value as TonerMode);

  const answer = await modal({
    title: t('Print preview'),
    wide: true,
    body: h('div', { class: 'print-dialog' }, h('div', { class: 'print-previews' }, pages, laidOut, nav), pagesForm),
    buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Print…'), value: 'print', primary: true }],
    validate: async (value) => {
      if (value !== 'print') return true;
      // pages still being prepared for saving toner: wait for them
      while (preparing) await preparing;
      readSettings();
      update();
      if (settings.scaleOnly && !scaledPages(settings, total)) {
        error.textContent = t('Check the pages the scale applies to.');
        scaleRange.focus();
        return false;
      }
      if (chosen.length) return true;
      error.textContent ||= t('Enter at least one page.');
      range.focus();
      return false;
    },
    onOpen: () => sheets[current]?.scrollIntoView({ block: 'nearest' }),
  });
  window.clearTimeout(pending);
  drawing++;
  for (const p of previewPictures.values()) void p.then((pic) => (pic.image as ImageBitmap).close?.()).catch(() => {});
  return answer === 'print' ? { pages: chosen, urls: versions.get(toner) ?? urls, settings: { ...settings } } : null;
}

/** For tests and the curious: the paper sizes InkLeaf knows, in millimetres. */
export const PAPERS = PAPER_MM;
