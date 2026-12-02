// SPDX-License-Identifier: GPL-3.0-or-later
// Digital signatures, on screen: signing a PDF with a certificate, and
// showing whether the signatures in a PDF hold up.
//
// The note bar over the pages says it in a sentence ("Signed by Asha Rao.
// Nothing has changed since."), and its Details lists each signature: who,
// when, by which certificate, and whether the system or the person trusts
// that certificate. The checking and signing themselves are in
// digital-signatures.ts and core/src/sign.rs.

import { t } from '../shared/i18n';
import { core, type SignatureInfo } from './core';
import type { EditorDoc } from './document';
import type { SigningIdentity, SignatureCheck } from './digital-signatures';
import { savedSignatures } from './signature';
import { h, icon, modal, toast } from './ui';
import type { Viewer } from './viewer';

type Sig = typeof import('./digital-signatures');
let sigModule: Promise<Sig> | null = null;
/** The signing code is large (certificates, CMS): loaded only when a PDF has signatures or one is made. */
const sigs = () => (sigModule ??= import('./digital-signatures'));

export interface SignatureState {
  /** Every signature field: signed ones, checked, and empty ones. */
  checks: SignatureCheck[];
  empty: SignatureInfo[];
}

const NONE: SignatureState = { checks: [], empty: [] };
const states = new WeakMap<EditorDoc, Promise<SignatureState>>();

/** The bytes a document's signatures are in: the file as it was opened. */
function fileBytes(doc: EditorDoc): Uint8Array | null {
  return doc.xfaSaveBase ?? doc.sources.get(doc.mainSource)?.bytes ?? null;
}

/** The file's own bytes, for saving or signing a signed PDF nobody has changed. */
export function signedFileBytes(doc: EditorDoc): Uint8Array {
  const bytes = fileBytes(doc);
  if (!bytes) throw new Error(t('The document’s file isn’t open any more.'));
  return bytes;
}

/** The document's signatures, checked once and remembered. */
export function signatureState(doc: EditorDoc, roots: () => Promise<string[]>): Promise<SignatureState> {
  let state = states.get(doc);
  if (!state) {
    state = (async () => {
      const bytes = fileBytes(doc);
      if (!bytes) return NONE;
      const m = await sigs();
      if (!m.mayHaveSignatures(bytes)) return NONE;
      const list = await core.signatures(bytes).catch(() => [] as SignatureInfo[]);
      const checks = await Promise.all(list.filter((s) => s.signed).map((s) => m.checkSignature(bytes, s, roots)));
      return { checks, empty: list.filter((s) => !s.signed) };
    })().catch((err) => {
      console.warn('Couldn’t check the signatures:', err);
      return NONE;
    });
    states.set(doc, state);
  }
  return state;
}

/** Forget what was found, so it's checked again (after trusting a certificate, say). */
export function recheckSignatures(doc: EditorDoc) {
  states.delete(doc);
}

// --- the note bar ---------------------------------------------------------------------

type Tone = 'good' | 'warn' | 'bad';

/** One sentence for the whole document, and how it should look. */
function summary(checks: SignatureCheck[]): { text: string; tone: Tone } {
  const people = checks.filter((c) => !c.timestampOnly);
  const shown = people.length ? people : checks;
  const bad = checks.filter((c) => c.status !== 'valid');
  if (bad.length) {
    return {
      text: checks.length === 1
        ? t('This PDF’s signature isn’t valid: the document was changed after it was signed, or the signature is damaged.')
        : t('{count, plural, one {# signature in this PDF isn’t valid.} other {# signatures in this PDF aren’t valid.}} The document was changed after signing, or a signature is damaged.', { count: bad.length }),
      tone: 'bad',
    };
  }
  const last = checks.reduce((a, b) => (b.info.byteRange[1] > a.info.byteRange[1] ? b : a));
  const untrusted = shown.some((c) => !c.trusted);
  const who = shown.length === 1
    ? t('Signed by {name}.', { name: shown[0].signer?.name ?? t('an unnamed signer') })
    : t('{count} signatures, all valid.', { count: shown.length });
  const since = last.coversWholeFile ? t('Nothing has changed since.') : t('More was added to the file after the last signature.');
  const trust = untrusted ? ` ${t('InkLeaf can’t confirm who issued the certificate.')}` : '';
  return { text: `${who} ${since}${trust}`, tone: untrusted || !last.coversWholeFile ? 'warn' : 'good' };
}

/** The note over the pages while a signed PDF is open. */
export class SignatureBar {
  private el: HTMLElement;
  private text: HTMLElement;
  private mark: HTMLElement;
  private doc: EditorDoc | null = null;
  private dismissed = new WeakSet<EditorDoc>();

  constructor(host: HTMLElement, private roots: () => Promise<string[]>, private onDetails: (doc: EditorDoc) => void) {
    this.text = h('span', { class: 'xfa-bar-text' });
    this.mark = h('span', { class: 'sig-bar-mark' });
    const details = h('button', { class: 'xfa-bar-btn' }, t('Details'));
    const close = h('button', { class: 'xfa-bar-close', title: t('Hide'), 'aria-label': t('Hide') }, icon('x'));
    this.el = h('div', { class: 'xfa-bar sig-bar', role: 'status', hidden: true }, this.mark, this.text, details, close);
    details.addEventListener('click', () => this.doc && this.onDetails(this.doc));
    close.addEventListener('click', () => {
      if (this.doc) this.dismissed.add(this.doc);
      this.el.hidden = true;
    });
    host.append(this.el);
  }

  async update(doc: EditorDoc | null) {
    this.doc = doc;
    this.el.hidden = true;
    if (!doc || this.dismissed.has(doc)) return;
    const state = await signatureState(doc, this.roots);
    if (this.doc !== doc || !state.checks.length) return;
    const { text, tone } = summary(state.checks);
    this.text.textContent = text;
    this.mark.replaceChildren(icon(tone === 'good' ? 'badge-check' : tone === 'warn' ? 'shield-alert' : 'shield-x'));
    this.el.dataset.tone = tone;
    this.el.hidden = false;
  }
}

// --- an XFA form's signature fields ---------------------------------------------------------

/**
 * An XFA form's signature field, which pdf.js draws as an empty box: a
 * button to sign in it, or, once signed, who signed (click for the details).
 */
export function paintSignatureField(el: HTMLElement, field: string, state: Promise<SignatureState>, onSign: () => void, onDetails: () => void) {
  void state.then((s) => {
    if (!el.isConnected && !el.parentElement) return;
    const signed = s.checks.find((c) => c.info.field === field);
    el.querySelector(':scope > .xfa-sign')?.remove();
    const tone: Tone | 'empty' = !signed ? 'empty' : signed.status !== 'valid' ? 'bad' : signed.trusted ? 'good' : 'warn';
    const label = signed
      ? t('Signed by {name}', { name: signed.signer?.name ?? t('an unnamed signer') })
      : t('Click to sign with a certificate');
    const button = h('button', { class: 'xfa-sign', type: 'button', 'data-tone': tone },
      icon(tone === 'empty' ? 'signature' : tone === 'good' ? 'badge-check' : tone === 'warn' ? 'shield-alert' : 'shield-x'),
      h('span', {}, label));
    button.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (signed) onDetails();
      else onSign();
    });
    el.append(button);
  });
}

// --- the details ------------------------------------------------------------------------

const when = (d: Date | null) => (d ? new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeStyle: 'short' }).format(d) : t('an unknown time'));

/** Every signature in the document, one after another, with what's known about each. */
export async function showSignatureDetails(doc: EditorDoc, roots: () => Promise<string[]>, onChange: () => void): Promise<void> {
  const state = await signatureState(doc, roots);
  const m = await sigs();
  const list = h('div', { class: 'sig-list' });
  const render = (checks: SignatureCheck[]) => {
    list.replaceChildren(...checks.map((c) => {
      const s = c.signer;
      const lines: (string | Node)[] = [];
      if (s?.organization) lines.push(s.organization);
      if (s?.email) lines.push(s.email);
      if (s?.issuer) lines.push(t('Certificate issued by {issuer}', { issuer: s.issuer }));
      lines.push(c.timestamped
        ? t('Signed {when}, a time vouched for by a timestamp authority', { when: when(c.signedAt) })
        : t('Signed {when}, by the signer’s own clock', { when: when(c.signedAt) }));
      if (c.info.reason) lines.push(t('Reason: {reason}', { reason: c.info.reason }));
      if (c.info.location) lines.push(t('Location: {location}', { location: c.info.location }));
      if (c.info.page !== null) lines.push(t('On page {n}', { n: c.info.page + 1 }));

      const facts: { tone: Tone; text: string }[] = [];
      if (c.status === 'valid') {
        facts.push({ tone: 'good', text: c.timestampOnly ? t('The document hasn’t changed since it was timestamped.') : t('The signed document hasn’t changed since it was signed.') });
        facts.push(c.coversWholeFile
          ? { tone: 'good', text: t('Nothing was added to the file after it.') }
          : { tone: 'warn', text: t('More was added to the file after it: later signatures, filled-in fields or other changes.') });
      } else {
        facts.push({ tone: 'bad', text: c.problem ?? t('This signature isn’t valid.') });
      }
      if (c.info.certifies !== null) facts.push({ tone: 'good', text: t('This is a certifying signature: the author’s, saying which changes are allowed after it.') });
      if (c.certificateOutOfDate) facts.push({ tone: 'warn', text: t('The certificate wasn’t valid when it signed: it had expired, or wasn’t valid yet.') });
      if (s) {
        facts.push(c.trusted
          ? { tone: 'good', text: t('The certificate is one your system or you trust.') }
          : { tone: 'warn', text: t('InkLeaf can’t confirm who issued this certificate. If you know it’s genuine (the signer gave it to you, say), you can trust it on this device.') });
      }

      const trust = s && !c.trusted && c.status === 'valid'
        ? h('button', { class: 'btn' }, t('Trust This Certificate'))
        : null;
      trust?.addEventListener('click', async () => {
        m.trustSigner(s!);
        recheckSignatures(doc);
        const next = await signatureState(doc, roots);
        render(next.checks);
        onChange();
      });
      const title = c.timestampOnly
        ? t('Timestamp by {name}', { name: s?.name ?? t('an unnamed authority') })
        : t('Signed by {name}', { name: s?.name ?? t('an unnamed signer') });
      const tone: Tone = c.status !== 'valid' ? 'bad' : c.trusted && c.coversWholeFile ? 'good' : 'warn';
      return h('section', { class: 'sig-card', 'data-tone': tone },
        h('header', { class: 'sig-card-head' }, icon(tone === 'good' ? 'badge-check' : tone === 'warn' ? 'shield-alert' : 'shield-x'), h('strong', {}, title)),
        h('ul', { class: 'sig-facts' }, ...facts.map((f) => h('li', { 'data-tone': f.tone }, f.text))),
        h('p', { class: 'sig-lines' }, ...lines.flatMap((l, i) => (i ? [h('br'), l] : [l]))),
        h('p', { class: 'field-hint' }, t('Field: {name}', { name: c.info.field })),
        ...(trust ? [trust] : []));
    }));
  };
  render(state.checks);
  await modal({
    title: t('Signatures'),
    wide: true,
    body: h('div', { class: 'sig-details' }, list,
      h('p', { class: 'field-hint' }, t('InkLeaf doesn’t go online to check whether a certificate has been revoked.'))),
    buttons: [{ label: t('Close'), value: 'ok', primary: true }],
  });
}

// --- signing ----------------------------------------------------------------------------

export interface SignChoice {
  identity: SigningIdentity;
  /** An empty field of the document, a box drawn on a page, or no box at all. */
  where: { kind: 'field'; field: SignatureInfo } | { kind: 'draw' } | { kind: 'invisible' };
  reason: string;
  location: string;
  /** A saved handwritten signature to show in the box. */
  picture: string | null;
}

/**
 * Asks for the certificate, its password and where the signature goes.
 * `fixedField` is an XFA form's signature field: the form shows the box
 * itself, so the signature is invisible in the PDF.
 */
export async function askToSign(state: SignatureState, pick: () => Promise<{ name: string; data: Uint8Array }[]>, fixedField?: string): Promise<SignChoice | null> {
  let file: { name: string; data: Uint8Array } | null = null;
  let identity: SigningIdentity | null = null;
  const fileName = h('span', { class: 'sig-file-name' }, t('No file chosen'));
  const choose = h('button', { class: 'btn', type: 'button' }, t('Choose…'));
  const password = h('input', { class: 'field-input', type: 'password', autocomplete: 'off', spellcheck: 'false', 'aria-label': t('Password') }) as HTMLInputElement;
  const reason = h('input', { class: 'field-input', type: 'text', maxlength: '200', 'aria-label': t('Reason (optional)') }) as HTMLInputElement;
  const location = h('input', { class: 'field-input', type: 'text', maxlength: '200', 'aria-label': t('Location (optional)') }) as HTMLInputElement;
  const error = h('p', { class: 'field-error', role: 'alert' });
  choose.addEventListener('click', async () => {
    const [picked] = await pick();
    if (!picked) return;
    file = picked;
    identity = null;
    fileName.textContent = picked.name;
    password.focus();
  });

  const option = (value: string, label: string, checked: boolean) =>
    h('label', { class: 'print-choice' }, h('input', { type: 'radio', name: 'sig-where', value, checked }), h('span', {}, label));
  const places = fixedField ? [] : [
    ...state.empty.map((f, i) => option(`field:${i}`, f.page !== null
      ? t('In the field “{name}” on page {n}', { name: f.field, n: f.page + 1 })
      : t('In the field “{name}”', { name: f.field }), i === 0)),
    option('draw', t('In a box I draw on the page'), !state.empty.length),
    option('invisible', t('No box on the page (the signature is still in the file)'), false),
  ];
  const handwritten = savedSignatures('signature')[0] ?? null;
  const useHand = h('input', { type: 'checkbox', checked: !!handwritten }) as HTMLInputElement;
  const handRow = handwritten && !fixedField
    ? h('label', { class: 'sig-check' }, useHand, h('span', {}, t('Show my saved handwritten signature in the box')))
    : null;

  const row = (label: string, ...control: Node[]) => h('div', { class: 'sig-row' }, h('span', { class: 'field-label' }, label), ...control);
  const body = h('div', { class: 'sig-sign' },
    h('p', { class: 'field-hint' }, t('A digital signature proves who signed and that nothing changed afterwards. You need a certificate file (.pfx or .p12) with its password, from your certificate provider, employer or government.')),
    row(t('Certificate'), choose, fileName),
    row(t('Password'), password),
    ...(places.length ? [row(t('Where'), h('div', { class: 'sig-places' }, ...places))] : []),
    ...(handRow ? [handRow] : []),
    row(t('Reason (optional)'), reason),
    row(t('Location (optional)'), location),
    error);

  const answer = await modal({
    title: t('Sign with a Certificate'),
    body,
    buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Sign…'), value: 'sign', primary: true }],
    validate: async (value) => {
      if (value !== 'sign') return true;
      error.textContent = '';
      if (!file) {
        error.textContent = t('Choose your certificate file first.');
        return false;
      }
      try {
        identity = await (await sigs()).readIdentity(file.data, password.value);
      } catch (err) {
        error.textContent = String((err as Error)?.message ?? err);
        password.select();
        return false;
      }
      return true;
    },
  });
  // the password is only needed to open the file: drop it now
  password.value = '';
  if (answer !== 'sign' || !identity) return null;
  const picked = body.querySelector<HTMLInputElement>('input[name="sig-where"]:checked')?.value ?? 'invisible';
  const where: SignChoice['where'] = fixedField
    ? { kind: 'invisible' }
    : picked.startsWith('field:') ? { kind: 'field', field: state.empty[Number(picked.slice(6))] }
      : picked === 'draw' ? { kind: 'draw' } : { kind: 'invisible' };
  return {
    identity,
    where,
    reason: reason.value.trim(),
    location: location.value.trim(),
    picture: handRow && useHand.checked ? handwritten : null,
  };
}

/**
 * Lets the person drag a box on a page for the signature. A click without
 * dragging makes a box of the usual size there. Null if they press Escape.
 */
export function placeBox(viewer: Viewer): Promise<{ pageId: string; rect: [number, number, number, number] } | null> {
  return new Promise((resolve) => {
    const root = viewer.container;
    root.classList.add('placing-signature');
    let start: { pageId: string; ux: number; uy: number; x: number; y: number } | null = null;
    let box: HTMLDivElement | null = null;
    const viewAt = (e: PointerEvent) => [...viewer.views.values()].find((v) => v.viewport && v.el.contains(e.target as Node));
    const local = (el: HTMLElement, e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      return [e.clientX - r.left - el.clientLeft, e.clientY - r.top - el.clientTop];
    };
    const done = (result: { pageId: string; rect: [number, number, number, number] } | null) => {
      root.classList.remove('placing-signature');
      root.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('keydown', key, true);
      box?.remove();
      resolve(result);
    };
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const view = viewAt(e);
      if (!view) return;
      e.preventDefault();
      e.stopPropagation();
      const [ux, uy] = viewer.toUser(view, e.clientX, e.clientY);
      const [x, y] = local(view.el, e);
      start = { pageId: view.ref.id, ux, uy, x, y };
      box = h('div', { class: 'sig-place-rect' }) as HTMLDivElement;
      view.el.append(box);
    };
    const move = (e: PointerEvent) => {
      if (!start || !box) return;
      const view = viewer.views.get(start.pageId);
      if (!view) return;
      e.preventDefault();
      const [x, y] = local(view.el, e);
      Object.assign(box.style, {
        left: `${Math.min(x, start.x)}px`, top: `${Math.min(y, start.y)}px`,
        width: `${Math.abs(x - start.x)}px`, height: `${Math.abs(y - start.y)}px`,
      });
    };
    const up = (e: PointerEvent) => {
      if (!start) return;
      const view = viewer.views.get(start.pageId);
      if (!view?.viewport) return done(null);
      e.preventDefault();
      e.stopPropagation();
      let [ux, uy] = viewer.toUser(view, e.clientX, e.clientY);
      // a click, not a drag: the usual size, centred where they clicked
      const [x, y] = local(view.el, e);
      if (Math.abs(x - start.x) < 8 && Math.abs(y - start.y) < 8) {
        const w = 200, hgt = 70;
        start.ux -= w / 2;
        start.uy -= hgt / 2;
        ux = start.ux + w;
        uy = start.uy + hgt;
      }
      done({ pageId: start.pageId, rect: [Math.min(start.ux, ux), Math.min(start.uy, uy), Math.max(start.ux, ux), Math.max(start.uy, uy)] });
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      done(null);
    };
    root.addEventListener('pointerdown', down, true);
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('keydown', key, true);
    toast(t('Drag a box on the page where the signature should go, or click for one of the usual size. Esc cancels.'), 'info', 8000);
  });
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('picture'));
    img.src = url;
  });
}

/**
 * What the signature box shows, drawn as a picture so names in any script
 * come out right: the handwritten signature if there is one, and who signed
 * and when. `w` and `h` are the box's size in points.
 */
export async function signaturePicture(w: number, hgt: number, lines: string[], handwritten: string | null): Promise<{ width: number; height: number; rgba: Uint8Array }> {
  const scale = Math.min(4, 1600 / Math.max(w, 1), 800 / Math.max(hgt, 1));
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(hgt * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  let textX = width * 0.04;
  if (handwritten) {
    try {
      const img = await loadImage(handwritten);
      const room = width * 0.45;
      const fit = Math.min(room / img.width, (height * 0.9) / img.height);
      const iw = img.width * fit, ih = img.height * fit;
      ctx.drawImage(img, width * 0.02 + (room - iw) / 2, (height - ih) / 2, iw, ih);
      textX = width * 0.5;
    } catch {
      // the saved picture won't load: just the words
    }
  }
  const room = width - textX - width * 0.03;
  let size = Math.min((height * 0.9) / (lines.length * 1.3), height * 0.3);
  const font = (s: number, bold: boolean) => `${bold ? '600 ' : ''}${s}px system-ui, "Segoe UI", "Noto Sans", Roboto, sans-serif`;
  const widest = () => Math.max(...lines.map((l, i) => { ctx.font = font(size, i === 0); return ctx.measureText(l).width; }));
  while (size > 4 && widest() > room) size *= 0.92;
  ctx.fillStyle = '#16202a';
  ctx.textBaseline = 'middle';
  const block = lines.length * size * 1.3;
  lines.forEach((line, i) => {
    ctx.font = font(size, i === 0);
    ctx.fillText(line, textX, (height - block) / 2 + size * 1.3 * (i + 0.5));
  });
  const rgba = new Uint8Array(ctx.getImageData(0, 0, width, height).data.buffer);
  return { width, height, rgba };
}

/** The lines the box shows. */
export function signatureLines(name: string, at: Date, reason: string, location: string): string[] {
  const lines = [t('Digitally signed by {name}', { name }), new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(at)];
  if (reason) lines.push(t('Reason: {reason}', { reason }));
  if (location) lines.push(t('Location: {location}', { location }));
  return lines;
}

/** A field name not used yet: Signature1, Signature2… */
export function newFieldName(state: SignatureState): string {
  const taken = new Set([...state.checks.map((c) => c.info.field), ...state.empty.map((f) => f.field)]);
  let n = 1;
  while (taken.has(`Signature${n}`)) n++;
  return `Signature${n}`;
}

/**
 * Signs `base` (the bytes of the document to sign). Returns the signed file,
 * already checked: a signature that doesn't come out valid is never handed back.
 */
export async function signBytes(
  base: Uint8Array,
  choice: SignChoice,
  place: { field: string; page: number; rect: [number, number, number, number] | null },
  picture: { width: number; height: number; rgba: Uint8Array } | undefined,
  at: Date,
): Promise<Uint8Array> {
  const m = await sigs();
  // room for the signature: as big as one comes out, and some to spare
  const sample = await m.signData(choice.identity, new Uint8Array(32));
  const size = sample.length + 512;
  const prepared = await core.signPrepare(base, {
    field: place.field,
    page: place.page,
    rect: place.rect,
    date: m.toPdfDate(at),
    name: choice.identity.details.name,
    reason: choice.reason,
    location: choice.location,
    size,
  }, picture);
  const cms = await m.signData(choice.identity, m.coveredBytes(prepared.pdf, prepared.byteRange));
  const signed = m.placeSignature(prepared.pdf, prepared.byteRange, cms);
  const back = (await core.signatures(signed)).find((s) => s.signed && s.field === place.field);
  const check = back ? await m.checkSignature(signed, back, async () => []) : null;
  if (check?.status !== 'valid') throw new Error(t('The signature didn’t come out right, so nothing was saved.'));
  return signed;
}
