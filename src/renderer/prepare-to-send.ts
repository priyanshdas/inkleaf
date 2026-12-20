// SPDX-License-Identifier: GPL-3.0-or-later
// Prepare to send: one command that makes a copy safe to hand to someone else.
//
// It writes a copy, never the document that is open. In the copy it draws the
// comments and form fields into the pages, so they look the same and can't be
// changed, and takes out what the sender should not carry along: scripts,
// attached files, hidden comments, the author and program strings, the file's
// identifier, this app's own description of the marks it drew, and the objects
// nothing points at any more. pdf-clean.ts does the work; the reasoning is in
// docs/prepare-to-send.md.
//
// Two things are never touched: the pages themselves, and the original file.

import { PDFArray, PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import { t } from '../shared/i18n';
import {
  countLayers, countPhotoDetails, countSignatures, flattenAnnotations, flattenFields, hasXfa,
  removeHiddenAnnotations, removeHiddenWidgets, stripAttachments, stripCommentAuthors, stripDangerousActions,
  stripDocumentScripts, stripIdentity, stripPagePrivateData, stripRiskyAnnotations,
} from './pdf-clean';
import type { EditorDoc } from './document';
import type { ToolHost } from './tools';

/**
 * Whether a form stays fillable when nothing else says otherwise. Flattening is
 * the safe answer: the recipient reads the answers and can't change them. This
 * one line decides the default for every dialog.
 */
export const KEEP_FORMS_FILLABLE = false;

export interface PrepareOptions {
  /** Keep the form fillable instead of drawing its fields into the page. */
  keepFormFillable?: boolean;
  /** Keep the document's title: it is the document's name, not the sender's. */
  keepTitle?: boolean;
  /** Removes objects nothing points at any more. The app passes the Rust core's. */
  finalize?: (bytes: Uint8Array) => Promise<Uint8Array>;
}

export interface PrepareReport {
  removed: {
    scripts: number;
    actions: number;
    attachments: number;
    hiddenComments: number;
    riskyComments: number;
    privateData: number;
    thumbnails: number;
    details: boolean;
  };
  flattened: { annotations: number; fields: number };
  kept: {
    comments: number;
    links: number;
    fields: number;
    layers: { total: number; hidden: number };
    photoDetails: number;
    signatures: number;
  };
  /** Things the copy still carries that the person should know about. */
  warnings: string[];
}

export interface Prepared {
  bytes: Uint8Array;
  report: PrepareReport;
}

const commentsIn = (pdf: PDFDocument): number => {
  let found = 0;
  for (const page of pdf.getPages()) {
    const list = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    for (let i = 0; list && i < list.size(); i++) {
      const kind = list.lookupMaybe(i, PDFDict)?.lookupMaybe(PDFName.of('Subtype'), PDFName)?.decodeText();
      if (kind === 'Text') found++;
    }
  }
  return found;
};

const fieldsIn = (pdf: PDFDocument): number => {
  const form = pdf.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  return form?.lookupMaybe(PDFName.of('Fields'), PDFArray)?.size() ?? 0;
};

/**
 * Makes the copy. Pure: no app state, no window, so a test can run it on its own
 * and a failure leaves nothing behind.
 */
export async function prepare(bytes: Uint8Array, options: PrepareOptions = {}): Promise<Prepared> {
  let pdf: PDFDocument;
  try {
    pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    if (/encrypt/i.test((err as Error).message)) {
      throw new Error(t('This PDF is locked. Remove its password first, then prepare the copy.'));
    }
    throw err;
  }

  // An XFA form's pages are drawn from XML inside the file, so there is nothing
  // to flatten and no page to draw on. Say so instead of making a bad copy.
  if (hasXfa(pdf)) {
    throw new Error(t('This is an XFA form. Make a regular PDF copy first (File › Save as a Regular PDF…), then prepare that.'));
  }

  const layers = countLayers(pdf);
  const signatures = countSignatures(pdf);
  const photoDetails = countPhotoDetails(pdf);
  const comments = commentsIn(pdf);

  const scripts = stripDocumentScripts(pdf);
  const actions = stripDangerousActions(pdf);
  const attachments = stripAttachments(pdf);
  const riskyComments = stripRiskyAnnotations(pdf);
  const hiddenComments = removeHiddenAnnotations(pdf);

  const marks = flattenAnnotations(pdf);
  const keepFormFillable = options.keepFormFillable ?? KEEP_FORMS_FILLABLE;
  const fields = keepFormFillable
    ? { flattened: 0, kept: fieldsIn(pdf), signatures: 0, missed: [] as string[] }
    : flattenFields(pdf);
  if (keepFormFillable) removeHiddenWidgets(pdf);

  stripCommentAuthors(pdf);
  const privateData = stripPagePrivateData(pdf);
  const details = stripIdentity(pdf, { keepTitle: options.keepTitle ?? true });

  let out: Uint8Array = await pdf.save({ useObjectStreams: true, updateFieldAppearances: false });
  if (options.finalize) {
    try {
      out = await options.finalize(out);
    } catch (err) {
      // the copy is still safe to send: only objects nothing points at are left
      console.warn('finalize failed', err);
    }
  }

  const warnings: string[] = [];
  for (const kind of marks.missed) {
    warnings.push(t('A “{kind}” comment had no fixed appearance, so it was left in the copy as it was.', { kind }));
  }
  for (const name of fields.missed) {
    warnings.push(t('Form field “{name}” couldn’t be drawn into the page, so it was left as a field.', { name }));
  }

  return {
    bytes: out,
    report: {
      removed: {
        scripts,
        actions,
        attachments,
        hiddenComments,
        riskyComments,
        privateData: privateData.pieces,
        thumbnails: privateData.thumbnails,
        details,
      },
      flattened: { annotations: marks.flattened, fields: fields.flattened },
      kept: {
        comments,
        links: marks.links,
        fields: keepFormFillable ? fieldsIn(pdf) : fields.kept,
        layers,
        photoDetails,
        signatures,
      },
      warnings,
    },
  };
}

/** The name the copy gets, next to the document's own. */
export function sentName(name: string): string {
  return `${name.replace(/\.pdf$/i, '')} (to send).pdf`;
}

// --- the dialog -------------------------------------------------------------------

/** Rows of label and count, built the way the other tools' dialogs are. */
async function dialogBody(report: PrepareReport, keepFormFillable: boolean, name: string) {
  const { h } = await import('./ui');
  const row = (label: string, value: string | number) =>
    h('div', { class: 'to-send-row' }, h('span', {}, label), h('span', { class: 'to-send-value' }, String(value)));

  const removeRows = [
    report.removed.scripts ? row(t('Scripts'), report.removed.scripts) : null,
    report.removed.attachments ? row(t('Attached files'), report.removed.attachments) : null,
    report.removed.hiddenComments ? row(t('Hidden comments'), report.removed.hiddenComments) : null,
    report.removed.riskyComments ? row(t('Comments with a file or a clip'), report.removed.riskyComments) : null,
    row(t('The file’s identifier'), ''),
    report.removed.details ? row(t('The file’s details: author, program, dates'), '') : null,
  ].filter(Boolean) as HTMLElement[];

  const formChoice = h('input', { type: 'checkbox' }) as HTMLInputElement;
  formChoice.checked = keepFormFillable;

  const body = h('div', { class: 'to-send' },
    h('p', { class: 'modal-text' }, t('InkLeaf will make a copy that is safe to hand over. Your document stays as it is.')),
    h('p', { class: 'modal-text' }, t('The copy is saved as “{name}”.', { name: sentName(name) })),
    h('div', { class: 'field-label' }, t('Removed from the copy')),
    h('div', { class: 'to-send-rows' }, ...removeRows),
    // a file with nothing to flatten does not need a section about flattening,
    // and a form choice with no form to keep is a question with no answer
    ...(report.flattened.annotations || report.flattened.fields
      ? [
        h('div', { class: 'field-label' }, t('Flattened into the page')),
        h('div', { class: 'to-send-rows' },
          row(t('Annotations'), report.flattened.annotations),
          row(t('Form fields'), report.flattened.fields)),
        h('p', { class: 'field-hint' }, t('They look the same and cannot be edited afterwards.')),
        h('p', { class: 'field-hint' }, t('What you drew on the pages stays exactly as it is, but this copy won’t be editable in InkLeaf again.')),
        report.kept.fields ? h('label', { class: 'check' }, formChoice, t(' Keep the form fillable')) : null,
      ].filter(Boolean)
      : []),
    h('div', { class: 'field-label' }, t('Kept as it is')),
    h('p', { class: 'field-hint' }, t('The pages, the text, the bookmarks, the links and the page boxes.')),
    report.kept.comments
      ? h('p', { class: 'field-hint' }, t('{count, plural, one {# comment stays} other {# comments stay}} readable by whoever gets the file.', { count: report.kept.comments }))
      : null,
    report.kept.layers.total || report.kept.signatures || report.kept.photoDetails || report.warnings.length
      ? h('div', { class: 'field-label' }, t('What this file has that this version cannot handle'))
      : null,
    report.kept.layers.total
      ? h('p', { class: 'field-hint warn' }, t('Layers: {count}. Content in a layer that is switched off is not removed in this version, so check it before sending.', { count: report.kept.layers.total }))
      : null,
    report.kept.signatures
      ? h('p', { class: 'field-hint warn' }, t('This PDF is digitally signed. The prepared copy will show the signature as the document having changed, not as valid.'))
      : null,
    report.kept.photoDetails
      ? h('p', { class: 'field-hint warn' }, t('Photo details: {count}. They carry camera or location details and stay as they are.', { count: report.kept.photoDetails }))
      : null,
    ...report.warnings.map((line) => h('p', { class: 'field-hint warn' }, line)),
  );
  return { body, formChoice };
}

/**
 * The command itself: check the file, say what will be lost, then write the
 * copy. Nothing is written and nothing on screen changes if the person cancels.
 */

/** The one choice this window makes, asked on its own when a macro captures it. */
async function modalCapture(): Promise<boolean | void> {
  const { modal } = await import('./ui');
  const { h } = await import('./ui');
  const box = h('input', { type: 'checkbox' }) as HTMLInputElement;
  box.checked = KEEP_FORMS_FILLABLE;
  const body = h('div', {},
    h('p', { class: 'modal-text' }, t('Prepare to send')),
    h('p', { class: 'modal-text' }, t('The copy drops the file’s identifier, its author, program and dates, scripts, actions, attached files and hidden or risky comments, and draws annotations and form fields into the page.')),
    h('label', { class: 'check' }, box, t(' Keep the form fillable')));
  const go = await modal({
    title: t('Prepare to send'),
    body,
    buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Use these settings'), value: 'ok', primary: true }],
  });
  if (go !== 'ok') return;
  return box.checked;
}

export async function prepareToSendDialog(doc: EditorDoc, host: ToolHost, options: { capture?: boolean } = {}): Promise<boolean | void> {
  const [{ modal, toast }, { core }, { exportPdf }] = await Promise.all([
    import('./ui'), import('./core'), import('./exporter'),
  ]);

  // a macro keeps the form choice and prepares at run time; nothing is written here
  if (options.capture) {
    const answer = await modalCapture();
    return answer;
  }
  const source = await host.withBusy(t('Reading the document…'), async () => (await exportPdf(doc, undefined, { requireCleanUp: true })).bytes);
  const make = (keepFormFillable: boolean) => prepare(source, { keepFormFillable, finalize: (bytes) => core.finalize(bytes) });

  let keepFormFillable = KEEP_FORMS_FILLABLE;
  let prepared: Prepared;
  try {
    prepared = await host.withBusy(t('Checking the file…'), () => make(keepFormFillable));
  } catch (err) {
    await modal({ title: t('Prepare to send'), body: (err as Error).message, buttons: [{ label: t('Close'), value: 'close', primary: true }] });
    return;
  }

  const { body, formChoice } = await dialogBody(prepared.report, keepFormFillable, doc.name);
  const answer = await modal({
    title: t('Prepare to send'),
    body,
    buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Prepare the copy'), value: 'ok', primary: true }],
  });
  if (answer !== 'ok') return;

  // the form choice changes what the copy holds, so the copy is made again when it moved
  if (formChoice.checked !== keepFormFillable) {
    keepFormFillable = formChoice.checked;
    prepared = await host.withBusy(t('Preparing the copy…'), () => make(keepFormFillable));
  }

  const path = await window.inkleaf.saveCopy(prepared.bytes, sentName(doc.name), 'pdf');
  if (!path) return;

  const removed = prepared.report.removed;
  const drawn = prepared.report.flattened.annotations + prepared.report.flattened.fields;
  const done = await modal({
    title: t('Ready to send'),
    body: [
      t('Nothing that should not travel is left in this copy.'),
      removed.scripts + removed.actions + removed.attachments + removed.hiddenComments + removed.riskyComments
        ? t('{count, plural, one {# thing was removed} other {# things were removed}}.', {
          count: removed.scripts + removed.actions + removed.attachments + removed.hiddenComments + removed.riskyComments,
        })
        : '',
      drawn ? t('{count, plural, one {# item was drawn into the page} other {# items were drawn into the page}}.', { count: drawn }) : '',
      ...prepared.report.warnings,
    ].filter(Boolean).join(' '),
    buttons: [
      { label: t('Close'), value: 'close' },
      { label: t('Show in folder'), value: 'folder' },
      { label: t('Open in a new tab'), value: 'open', primary: true },
    ],
  });
  if (done === 'open') await host.openBytes(prepared.bytes, sentName(doc.name));
  if (done === 'folder') window.inkleaf.showInFolder(path);
  toast(t('Saved the copy to send.'), 'success', 4000);
}
