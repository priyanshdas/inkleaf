// SPDX-License-Identifier: GPL-3.0-or-later
// The Batch steps window: your saved lists of steps, a builder for a new one,
// and the run over a folder with its progress and report.
//
// Each step's settings are chosen in the same window the tool opens for one
// file (the watermark window, the OCR languages…), shown against a blank page,
// so a step does in a batch exactly what the tool does by hand. Brought over
// from ASDW22A's fork of InkLeaf and fitted to InkLeaf's tools.

import { t } from '../shared/i18n';
import type { EditorDoc } from './document';
import type { Macro, MacroStep, StepKind } from './macros';
import { addStep, canAddStep, DOCUMENT_STEPS, FINISH_STEPS, OUTPUT_STEPS, orderedSteps, parseMacro, rowNote, serialiseMacro } from './macros';
import type { ToolHost } from './tools';
import { h, icon, modal } from './ui';

const api = () => window.inkleaf;

/** What each step is called in the window. */
const NAMES: Record<StepKind, string> = {
  ocr: 'Recognise text (OCR)',
  decor: 'Watermark, page numbers & headers',
  rotate: 'Rotate pages',
  crop: 'Trim the margins',
  compress: 'Compress',
  prepare: 'Prepare to send',
  word: 'Convert to Word',
  html: 'Convert to a web page',
  markdown: 'Convert to Markdown',
};

/** A short line under a step saying how it's set. */
function detail(step: MacroStep): string {
  const s = step.settings;
  switch (step.kind) {
    case 'ocr': return t('{languages} · {pages}', {
      languages: (Array.isArray(s.langs) ? s.langs : []).join(', '),
      pages: s.which === 'all' ? t('Every page') : t('Pages without text (scans)'),
    });
    case 'rotate': return s.angle === 180 ? t('Upside down') : s.angle === 270 ? t('A quarter turn left') : t('A quarter turn right');
    case 'crop': return t('{size} pt off every edge', { size: Number(s.margin) || 0 });
    case 'compress': return s.level === 'light' ? t('Light') : s.level === 'strong' ? t('Smallest file') : t('Balanced');
    case 'prepare': return s.keepFormFillable ? t('Forms stay fillable') : t('Forms flattened');
    default: return '';
  }
}

/**
 * Asks for a step's settings in the tool's own window, against a blank page.
 * Null means it was cancelled.
 */
async function chooseSettings(kind: StepKind, scratch: () => Promise<EditorDoc>, host: ToolHost): Promise<MacroStep | null> {
  switch (kind) {
    case 'ocr': {
      const { askForBatch } = await import('./ocr');
      const choice = await askForBatch(await scratch());
      return choice ? { kind, settings: { langs: choice.langs, which: choice.which } } : null;
    }
    case 'decor': {
      const { decorDialog } = await import('./tools');
      const doc = await scratch();
      const before = doc.decor;
      await decorDialog(doc);
      const after = doc.decor;
      const anything = after.watermark || after.numbers || after.header || after.footer;
      return after !== before && anything ? { kind, settings: { decor: after } } : null;
    }
    case 'rotate': {
      const angle = h('select', { class: 'field-input' },
        new Option(t('A quarter turn right'), '90'), new Option(t('Upside down'), '180'), new Option(t('A quarter turn left'), '270'));
      const go = await modal({
        title: t('Rotate pages'),
        body: h('label', { class: 'field' }, h('span', { class: 'field-label' }, t('Turn every page of every file')), angle),
        buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Use these settings'), value: 'ok', primary: true }],
      });
      return go === 'ok' ? { kind, settings: { angle: Number(angle.value) } } : null;
    }
    case 'crop': {
      const margin = h('input', { class: 'field-input', type: 'number', min: '1', max: '200', value: '18' });
      const go = await modal({
        title: t('Trim the margins'),
        body: h('label', { class: 'field' }, h('span', { class: 'field-label' }, t('Points off every edge of every page')), margin,
          h('span', { class: 'field-hint' }, t('72 points is one inch, about 2.5 cm.'))),
        buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Use these settings'), value: 'ok', primary: true }],
      });
      const value = Math.max(1, Math.min(200, Number(margin.value) || 0));
      return go === 'ok' ? { kind, settings: { margin: value } } : null;
    }
    case 'compress': {
      const { compressLevels } = await import('./tools');
      const level = compressLevels();
      const go = await modal({
        title: t('Compress'),
        body: level.el,
        buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Use these settings'), value: 'ok', primary: true }],
      });
      return go === 'ok' ? { kind, settings: { level: level.value } } : null;
    }
    case 'prepare': {
      const { prepareToSendDialog } = await import('./prepare-to-send');
      const keep = await prepareToSendDialog(await scratch(), host, { capture: true });
      return typeof keep === 'boolean' ? { kind, settings: { keepFormFillable: keep } } : null;
    }
    default:
      // a conversion has nothing to set: it's the last step and changes the kind of file
      return { kind, settings: {} };
  }
}

/** The builder: a name and its steps. Resolves to the list to keep, or null if closed. */
async function buildSteps(start: Macro, scratch: () => Promise<EditorDoc>, host: ToolHost): Promise<{ macro: Macro; run: boolean } | null> {
  let macro = start;
  let complaint = '';
  for (;;) {
    const name = h('input', { class: 'field-input', type: 'text', value: macro.name, placeholder: t('For example: Scans for the office'), maxlength: '60' });
    const steps = orderedSteps(macro);
    const list = steps.length
      ? h('ol', { class: 'batch-steps' }, ...steps.map((step) => {
        const remove = h('button', { class: 'chip-x', type: 'button', title: t('Remove this step'), 'aria-label': t('Remove this step') }, icon('x'));
        remove.dataset.remove = step.kind;
        return h('li', {}, h('span', {}, h('strong', {}, t(NAMES[step.kind])), detail(step) ? h('span', { class: 'field-hint' }, detail(step)) : null), remove);
      }))
      : h('p', { class: 'field-hint' }, t('No steps yet. Add them below; they run in the order shown.'));
    const adders = (kinds: StepKind[]) => h('div', { class: 'batch-add' }, ...kinds.map((kind) => {
      const button = h('button', { class: 'btn small', type: 'button', disabled: !canAddStep(macro, { kind, settings: {} }).ok }, icon('plus'), h('span', {}, t(NAMES[kind])));
      button.dataset.add = kind;
      return button;
    }));
    const error = h('p', { class: 'field-error' }, complaint);
    const body = h('div', { class: 'batch-builder' },
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, t('Name')), name),
      h('span', { class: 'field-label spaced' }, t('Steps')),
      list,
      h('span', { class: 'field-label spaced' }, t('Change the pages')),
      adders(DOCUMENT_STEPS),
      h('span', { class: 'field-label spaced' }, t('Finish each file')),
      adders(FINISH_STEPS),
      h('span', { class: 'field-label spaced' }, t('Or make a different kind of file')),
      adders(OUTPUT_STEPS),
      error);

    // a click on Add or Remove closes this window with what was clicked, and
    // it opens again afterwards: only one window is shown at a time
    const answer = await modal({
      title: start.name ? t('Edit “{name}”', { name: start.name }) : t('New batch steps'),
      wide: true,
      body,
      buttons: [
        { label: t('Cancel'), value: 'cancel' },
        { label: t('Save'), value: 'save' },
        { label: t('Save and run…'), value: 'run', primary: true },
      ],
      onOpen: (close) => {
        body.addEventListener('click', (e) => {
          const target = (e.target as HTMLElement).closest<HTMLElement>('[data-add], [data-remove]');
          if (!target) return;
          macro = { ...macro, name: name.value.trim() };
          close(target.dataset.add ? `add:${target.dataset.add}` : `remove:${target.dataset.remove}`);
        });
      },
      validate: (value) => {
        macro = { ...macro, name: name.value.trim() };
        if (value !== 'save' && value !== 'run') return true;
        error.textContent = !macro.name ? t('Give it a name.') : !macro.steps.length ? t('Add at least one step.') : '';
        return !error.textContent;
      },
    });
    complaint = '';
    if (answer === 'save' || answer === 'run') return { macro, run: answer === 'run' };
    if (answer.startsWith('remove:')) {
      macro = { ...macro, steps: macro.steps.filter((s) => s.kind !== answer.slice(7)) };
      continue;
    }
    if (answer.startsWith('add:')) {
      const step = await chooseSettings(answer.slice(4) as StepKind, scratch, host);
      if (step) {
        const added = addStep(macro, step);
        if (added.refused) complaint = t(added.refused.why);
        else macro = added.macro;
      }
      continue;
    }
    return null;
  }
}

async function savedLists(): Promise<Macro[]> {
  const texts = await api().listMacros().catch(() => [] as string[]);
  return texts.flatMap((text) => {
    const read = parseMacro(text);
    return 'macro' in read ? [read.macro] : [];
  });
}

/** Runs a list over a folder the person picks, showing each file as it's done. */
async function runSteps(macro: Macro, scratchHost: { open(bytes: Uint8Array, name: string): Promise<EditorDoc>; export(doc: EditorDoc): Promise<Uint8Array> }) {
  const picked = await api().pickBatchFolder();
  if (!picked) return;
  if (!picked.files.length) {
    await modal({ title: t('No PDFs there'), body: t('That folder has no PDFs in it, or in the folders inside it.') });
    return;
  }
  const out = await api().startBatch(macro.name);
  const { runMacro } = await import('./macros-run');
  const { applyDocumentStep } = await import('./macros-apply');
  const { core } = await import('./core');

  let stop = false;
  const line = h('p', { class: 'modal-text' }, t('Starting…'));
  const bar = h('div', { class: 'meter batch-meter' }, h('span', { style: 'width: 0%' }));
  const rows = h('ul', { class: 'batch-rows' });
  let closeProgress: (value: string) => void = () => {};
  const progressDone = modal({
    title: macro.name,
    wide: true,
    body: h('div', {}, line, bar, rows),
    buttons: [{ label: t('Stop'), value: 'stop', danger: true }],
    dismissValue: 'stop',
    onOpen: (close) => (closeProgress = close),
  }).then(() => {
    stop = true;
    line.textContent = t('Stopping after this file…');
  });

  const result = await runMacro(macro, picked.files, {
    read: (file) => api().readBatchFile(file),
    inspect: (bytes) => core.inspect(bytes),
    open: (bytes, name) => scratchHost.open(bytes, name),
    apply: (doc, step) => applyDocumentStep(doc, step),
    export: (doc) => scratchHost.export(doc),
    finish: async (step, bytes) => {
      if (step.kind === 'compress') {
        const { pdf, report } = await core.compress(bytes, (String(step.settings.level || 'balanced')) as never);
        return report.before - report.after < 1024 ? { bytes, note: t('Already compact') } : { bytes: pdf };
      }
      const { prepare } = await import('./prepare-to-send');
      const prepared = await prepare(bytes, { keepFormFillable: step.settings.keepFormFillable === true, finalize: (b) => core.finalize(b) });
      return { bytes: prepared.bytes };
    },
    convert: async (kind, bytes, name) => {
      const { loadPdf } = await import('./pdf');
      const pdf = await loadPdf(bytes);
      const stem = name.replace(/\.pdf$/i, '');
      try {
        if (kind === 'word') {
          const { pdfToWord } = await import('./word');
          return { bytes: await pdfToWord(pdf, () => {}), name: `${stem}.docx` };
        }
        const formats = await import('./export-formats');
        const text = kind === 'html' ? await formats.pdfToHtml(pdf, stem, () => {}) : await formats.pdfToMarkdown(pdf, () => {});
        return { bytes: new TextEncoder().encode(text), name: `${stem}.${kind === 'html' ? 'html' : 'md'}` };
      } finally {
        await pdf.loadingTask.destroy();
      }
    },
    write: (name, bytes) => api().writeBatchFile(name, bytes),
    close: (doc) => doc.destroy(),
  }, {
    stopped: () => stop,
    progress: ({ file, index, total }) => {
      line.textContent = t('Working on {file} ({n} of {total})…', { file, n: index + 1, total });
      (bar.firstElementChild as HTMLElement).style.width = `${Math.round((index / total) * 100)}%`;
    },
    row: (r) => {
      rows.append(h('li', { class: `batch-row ${r.outcome}` }, h('span', {}, r.input), h('span', {}, t(rowNote(r)))));
      rows.lastElementChild?.scrollIntoView({ block: 'nearest' });
    },
  });
  closeProgress('done');
  await progressDone;

  const { report } = result;
  const summary = [
    t('{count, plural, one {# file done} other {# files done}}', { count: report.done }),
    report.skipped ? t('{count} skipped', { count: report.skipped }) : '',
    report.failed ? t('{count} didn’t work', { count: report.failed }) : '',
  ].filter(Boolean).join(', ');
  const problems = report.rows.filter((r) => r.outcome !== 'done');
  const choice = await modal({
    title: result.stopped ? t('Stopped') : t('Finished'),
    body: h('div', {},
      h('p', { class: 'modal-text' }, `${summary}.`),
      h('p', { class: 'field-hint' }, t('Saved in {folder}, with a report.txt listing every file. The originals weren’t changed.', { folder: out })),
      problems.length ? h('ul', { class: 'batch-rows' }, ...problems.map((r) => h('li', { class: `batch-row ${r.outcome}` }, h('span', {}, r.input), h('span', {}, t(r.note))))) : null),
    buttons: [{ label: t('Close'), value: 'close' }, { label: t('Show the folder'), value: 'folder', primary: true }],
  });
  if (choice === 'folder') api().showInFolder(out);
}

/** The Batch steps window: run, edit or delete a saved list, or make a new one. */
export async function batchStepsDialog(host: ToolHost, docs: {
  scratch(): Promise<EditorDoc>;
  open(bytes: Uint8Array, name: string): Promise<EditorDoc>;
  export(doc: EditorDoc): Promise<Uint8Array>;
}) {
  const editAndMaybeRun = async (start: Macro) => {
    const built = await buildSteps(start, docs.scratch, host);
    if (!built) return;
    await api().writeMacro(built.macro.id, serialiseMacro(built.macro));
    if (built.run) await runSteps(built.macro, docs);
  };

  for (;;) {
    const lists = await savedLists();
    if (!lists.length) {
      // nothing saved yet: straight to making the first list
      return editAndMaybeRun({ id: `steps-${Date.now().toString(36)}`, name: '', steps: [] });
    }
    const rows = lists.map((list) => {
      const buttons = (['run', 'edit', 'delete'] as const).map((action) => {
        const b = h('button', { class: action === 'run' ? 'btn small btn-primary' : 'btn small', type: 'button' },
          t(action === 'run' ? 'Run…' : action === 'edit' ? 'Edit' : 'Delete'));
        b.dataset.action = `${action}:${list.id}`;
        return b;
      });
      return h('li', {},
        h('span', {}, h('strong', {}, list.name), h('span', { class: 'field-hint' }, orderedSteps(list).map((s) => t(NAMES[s.kind])).join(' → '))),
        h('span', { class: 'batch-actions' }, ...buttons));
    });
    const body = h('div', {},
      h('p', { class: 'modal-text' }, t('Run the same steps on every PDF in a folder. The results go in a new folder beside it; the originals aren’t changed.')),
      h('ul', { class: 'batch-lists' }, ...rows));
    const answer = await modal({
      title: t('Batch steps'),
      wide: true,
      body,
      buttons: [{ label: t('Close'), value: 'cancel' }, { label: t('New batch steps…'), value: 'new', primary: true }],
      onOpen: (close) => body.addEventListener('click', (e) => {
        const target = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
        if (target) close(target.dataset.action!);
      }),
    });
    if (answer === 'new') return editAndMaybeRun({ id: `steps-${Date.now().toString(36)}`, name: '', steps: [] });
    const [action, id] = answer.split(':');
    const list = lists.find((l) => l.id === id);
    if (!list) return;
    if (action === 'run') return runSteps(list, docs);
    if (action === 'edit') return editAndMaybeRun(list);
    if (action === 'delete') {
      const sure = await modal({
        title: t('Delete “{name}”?', { name: list.name }),
        body: t('The list of steps is deleted. Files it already made stay where they are.'),
        buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Delete'), value: 'delete', primary: true, danger: true }],
      });
      if (sure === 'delete') await api().deleteMacro(list.id);
    }
  }
}
