// SPDX-License-Identifier: GPL-3.0-or-later
// A watermark on one picture or signature (issue #56), not the whole page:
// "For ID verification only, 2026-12-11" written over an ID photo, so if
// the picture is lifted out of the PDF it still says what it was for.
//
// The watermark is drawn into the picture's own pixels, so it moves,
// resizes, turns, copies and deletes with it, and no editor can take it off
// once the file is saved. While the file is open in InkLeaf the clean
// picture is kept to one side, so the watermark can still be changed or
// removed. It's never written to the file: a saved file only has the
// picture with its watermark (see withoutHistory in own-marks.ts).
//
// Recent texts and named presets are kept in this app's own storage on this
// computer (or phone), and go nowhere else.

import { msg, t } from '../shared/i18n';
import type { EditorDoc } from './document';
import { imageLocalSize } from './geometry';
import type { ImageAnnot } from './types';
import { h, icon } from './ui';

export interface Watermark {
  /** What it says. {date} and {time} are filled in with when it was first put on. */
  text: string;
  /** Text size in points, as the picture is placed on the page. */
  size: number;
  color: string;
  /** 0 (can't be seen) to 1 (solid). */
  opacity: number;
  /** Degrees, clockwise; negative tilts it up to the right. */
  angle: number;
  /** The gap between the repeated lines, in points. */
  spacing: number;
  /** Under the picture instead of over it (for a signature on a busy page). */
  behind?: boolean;
}

/** A watermark on a picture, with when it was put on (for {date} and {time}). */
export interface PlacedWatermark extends Watermark {
  at: number;
}

export const DEFAULT_WATERMARK: Watermark = {
  text: msg('For verification only, {date}'),
  size: 10,
  color: '#c62828',
  opacity: 0.45,
  angle: -30,
  spacing: 18,
};

// --- the words ------------------------------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, '0');

/** The text with {date} and {time} filled in for the moment `at`. */
export function watermarkWords(text: string, at: number): string {
  const d = new Date(at);
  return text
    .replace(/\{date\}/g, `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`)
    .replace(/\{time\}/g, `${pad(d.getHours())}:${pad(d.getMinutes())}`)
    .trim();
}

// --- drawing it into a picture ----------------------------------------------------------------------

/** The longest side a watermarked picture is drawn at, so a phone photo doesn't fill the memory. */
const MAX_SIDE = 4000;

/**
 * The picture with its watermark drawn into it, as a data URL. `pxPerPt` is
 * how many of the picture's pixels make one point on the page, so the text
 * is the size asked for however big the picture is.
 */
export async function bakeWatermark(image: HTMLImageElement, wm: PlacedWatermark, pxPerPt: number, jpeg: boolean): Promise<string> {
  const shrink = Math.min(1, MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
  const width = Math.max(1, Math.round(image.naturalWidth * shrink));
  const height = Math.max(1, Math.round(image.naturalHeight * shrink));
  const scale = pxPerPt * shrink;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  if (!wm.behind) ctx.drawImage(image, 0, 0, width, height);
  drawWatermark(ctx, width, height, wm, scale);
  if (wm.behind) ctx.drawImage(image, 0, 0, width, height);
  // a photo stays a JPEG (a PNG of one would be many times bigger); anything that may be see-through stays a PNG
  const out = jpeg && !wm.behind ? canvas.toDataURL('image/jpeg', 0.92) : canvas.toDataURL('image/png');
  canvas.width = canvas.height = 0;
  return out;
}

/** Repeated lines of the watermark across a `width` × `height` area, `scale` pixels to the point. */
export function drawWatermark(ctx: CanvasRenderingContext2D, width: number, height: number, wm: PlacedWatermark, scale: number) {
  const words = watermarkWords(wm.text, wm.at);
  if (!words) return;
  const size = Math.max(1, wm.size * scale);
  const step = size * 1.25 + Math.max(0, wm.spacing) * scale;
  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0, wm.opacity));
  ctx.fillStyle = wm.color;
  ctx.font = `600 ${size}px "Liberation Sans", Arial, "Noto Sans", sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.translate(width / 2, height / 2);
  ctx.rotate((wm.angle * Math.PI) / 180);
  // enough lines, and enough of each, to cover the picture at any angle
  const reach = Math.hypot(width, height) / 2 + size * 2;
  const gap = size * 2;
  const run = ctx.measureText(words).width + gap;
  for (let row = 0, y = -reach; y <= reach; y += step, row++) {
    // every other line starts half a run along, so there are no clean gaps to crop between
    for (let x = -reach - (row % 2 ? run / 2 : 0); x <= reach; x += run) ctx.fillText(words, x, y);
  }
  ctx.restore();
}

// --- putting it on a picture in a document ------------------------------------------------------------

/** Whether a picture's watermark can still be changed: false once it was saved into the file and opened again. */
export function canChangeWatermark(a: ImageAnnot): boolean {
  return !a.watermark || !!a.clean;
}

/**
 * Puts a watermark on a picture (or changes it, or takes it off with null),
 * drawing it from the clean picture each time. Doesn't commit, so the caller
 * decides what's one undo step. Returns the picture as it is now.
 */
export async function setWatermark(doc: EditorDoc, pageId: string, a: ImageAnnot, wm: Watermark | null, stillWanted: () => boolean = () => true): Promise<ImageAnnot | null> {
  if (!canChangeWatermark(a)) return null;
  const cleanId = a.clean ?? a.asset;
  const clean = doc.assets.get(cleanId);
  if (!clean) return null;
  if (!wm || !watermarkWords(wm.text, Date.now())) {
    const { watermark: _w, clean: _c, ...plain } = a;
    const next: ImageAnnot = { ...plain, asset: cleanId };
    doc.updateAnnot(pageId, next);
    return next;
  }
  const placed: PlacedWatermark = { ...wm, at: a.watermark?.at ?? Date.now() };
  const { lw } = imageLocalSize(a);
  const pxPerPt = clean.width / Math.max(1, lw);
  const dataUrl = await bakeWatermark(clean.image, placed, pxPerPt, clean.dataUrl.startsWith('data:image/jpeg'));
  const asset = await doc.addAsset(dataUrl);
  // a newer change may have come in, or the picture moved or was deleted, while it was drawn
  const now = doc.annots(pageId).find((x) => x.id === a.id);
  if (now?.type !== 'image' || !stillWanted()) return null;
  const next: ImageAnnot = { ...now, asset: asset.id, clean: cleanId, watermark: placed };
  doc.updateAnnot(pageId, next);
  return next;
}

// --- remembered texts and presets ---------------------------------------------------------------------

const STORE = 'inkleaf.watermarks.v1';
const MAX_RECENT = 8;

export interface Preset {
  name: string;
  watermark: Watermark;
}

interface Saved {
  recent?: string[];
  presets?: Preset[];
  /** The settings used last, to start from next time. */
  last?: Watermark;
}

function load(): Saved {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) ?? '{}');
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

function keep(patch: Saved) {
  try {
    localStorage.setItem(STORE, JSON.stringify({ ...load(), ...patch }));
  } catch {
    // not kept for next time
  }
}

export const recentTexts = (): string[] => load().recent ?? [];
export const presets = (): Preset[] => load().presets ?? [];
export const lastWatermark = (): Watermark => ({ ...DEFAULT_WATERMARK, text: t(DEFAULT_WATERMARK.text), ...load().last });

/** Remembers a watermark that was used: its text for the list, its settings to start from next time. */
export function rememberWatermark(wm: Watermark) {
  const text = wm.text.trim();
  if (!text) return;
  keep({ recent: [text, ...recentTexts().filter((x) => x !== text)].slice(0, MAX_RECENT), last: wm });
}

export function savePreset(name: string, wm: Watermark) {
  const clean = name.trim();
  if (!clean) return;
  keep({ presets: [...presets().filter((p) => p.name !== clean), { name: clean, watermark: { ...wm } }].sort((a, b) => a.name.localeCompare(b.name)) });
}

export function deletePreset(name: string) {
  keep({ presets: presets().filter((p) => p.name !== name) });
}

// --- the settings -----------------------------------------------------------------------------------

/**
 * The Watermark settings, used in the properties panel for a picture and in
 * the signature dialog. Off unless `initial` is given. `onChange` hears
 * every change (null when it's switched off); `done` is true when a change
 * is finished (a slider let go, a box left), for one undo step.
 */
export function watermarkControls(initial: Watermark | null, onChange: (wm: Watermark | null, done: boolean) => void): HTMLElement {
  let wm: Watermark = initial ? { ...initial } : lastWatermark();
  const on = h('input', { type: 'checkbox', class: 'wm-on' });
  on.checked = !!initial;
  const settings = h('div', { class: 'wm-settings' });
  settings.hidden = !initial;

  const tell = (done: boolean) => onChange(on.checked ? { ...wm } : null, done);
  const set = (patch: Partial<Watermark>, done: boolean) => {
    wm = { ...wm, ...patch };
    tell(done);
  };
  on.addEventListener('change', () => {
    settings.hidden = !on.checked;
    tell(true);
  });

  // the words, with the texts used lately to pick from
  const listId = `wm-recent-${Math.random().toString(36).slice(2, 8)}`;
  const text = h('input', { type: 'text', class: 'field-input wm-text', list: listId, value: wm.text, 'aria-label': t('Watermark text'), placeholder: t('Watermark text') });
  const recent = h('datalist', { id: listId }, ...recentTexts().map((x) => h('option', { value: x })));
  text.addEventListener('input', () => set({ text: text.value }, false));
  text.addEventListener('change', () => set({ text: text.value }, true));
  const insert = (token: string) => {
    const at = text.selectionStart ?? text.value.length;
    text.value = text.value.slice(0, at) + token + text.value.slice(text.selectionEnd ?? at);
    text.focus();
    text.setSelectionRange(at + token.length, at + token.length);
    set({ text: text.value }, true);
  };
  const addDate = h('button', { type: 'button', class: 'btn small', title: t('Put in the date it’s placed') }, icon('plus'), t('Date'));
  const addTime = h('button', { type: 'button', class: 'btn small', title: t('Put in the time it’s placed') }, icon('plus'), t('Time'));
  addDate.addEventListener('click', () => insert('{date}'));
  addTime.addEventListener('click', () => insert('{time}'));

  const number = (label: string, value: number, min: number, max: number, step: number, apply: (n: number) => Partial<Watermark>) => {
    const box = h('input', { type: 'number', class: 'number', min: String(min), max: String(max), step: String(step), value: String(value), 'aria-label': t(label) });
    box.addEventListener('input', () => box.value.trim() && set(apply(Math.min(max, Math.max(min, Number(box.value)))), false));
    box.addEventListener('change', () => set(apply(Math.min(max, Math.max(min, Number(box.value) || min))), true));
    return box;
  };
  const range = (label: string, value: number, min: number, max: number, step: number, apply: (n: number) => Partial<Watermark>) => {
    const slider = h('input', { type: 'range', class: 'insp-range', min: String(min), max: String(max), step: String(step), value: String(value), 'aria-label': t(label) });
    slider.addEventListener('input', () => set(apply(Number(slider.value)), false));
    slider.addEventListener('change', () => set(apply(Number(slider.value)), true));
    return slider;
  };

  const size = number('Text size in points', wm.size, 4, 72, 1, (size) => ({ size }));
  const colour = h('input', { type: 'color', class: 'keys-colour', value: wm.color, 'aria-label': t('Colour'), title: t('Colour') });
  colour.addEventListener('input', () => set({ color: colour.value }, false));
  colour.addEventListener('change', () => set({ color: colour.value }, true));
  const angle = number('Angle in degrees, clockwise', wm.angle, -90, 90, 1, (angle) => ({ angle }));
  const tilt = (degrees: number) => {
    angle.value = String(degrees);
    set({ angle: degrees }, true);
  };
  const diagonal = h('button', { type: 'button', class: 'btn small', title: t('Tilt it to −45°') }, t('Diagonal'));
  diagonal.addEventListener('click', () => tilt(-45));
  const strength = range('How strong', Math.round(wm.opacity * 100), 10, 100, 1, (n) => ({ opacity: n / 100 }));
  const spacing = range('Space between lines', wm.spacing, 0, 120, 1, (spacing) => ({ spacing }));
  const place = h('select', { class: 'field-select', 'aria-label': t('Where it goes') },
    new Option(t('On top of the picture'), 'top', false, !wm.behind),
    new Option(t('Behind the picture'), 'behind', false, !!wm.behind));
  place.addEventListener('change', () => set({ behind: place.value === 'behind' }, true));

  // presets: a whole set of settings under a name
  const show = () => {
    text.value = wm.text;
    size.value = String(wm.size);
    colour.value = wm.color;
    angle.value = String(wm.angle);
    strength.value = String(Math.round(wm.opacity * 100));
    spacing.value = String(wm.spacing);
    place.value = wm.behind ? 'behind' : 'top';
  };
  const presetList = h('select', { class: 'field-select wm-presets', 'aria-label': t('Presets') });
  const fillPresets = (chosen = '') => {
    presetList.replaceChildren(new Option(t('Presets…'), '', false, !chosen), ...presets().map((p) => new Option(p.name, p.name, false, p.name === chosen)));
    removePreset.disabled = !chosen;
  };
  const savePresetButton = h('button', { type: 'button', class: 'btn small', title: t('Save these settings as a preset') }, icon('plus'), t('Save'));
  const removePreset = h('button', { type: 'button', class: 'btn small icon-only btn-ghost', title: t('Delete this preset'), 'aria-label': t('Delete this preset') }, icon('trash-2'));
  presetList.addEventListener('change', () => {
    const found = presets().find((p) => p.name === presetList.value);
    removePreset.disabled = !found;
    if (!found) return;
    wm = { ...DEFAULT_WATERMARK, ...found.watermark };
    show();
    tell(true);
  });
  // a name typed in place, so it works the same in a dialog as in the panel
  const nameBox = h('input', { type: 'text', class: 'field-input wm-preset-name', placeholder: t('Preset name, like “ID verification”'), 'aria-label': t('Preset name') });
  const nameRow = h('div', { class: 'wm-row' }, nameBox);
  nameRow.hidden = true;
  savePresetButton.addEventListener('click', () => {
    if (nameRow.hidden) {
      nameRow.hidden = false;
      nameBox.value = presetList.value;
      nameBox.focus();
      return;
    }
    savePreset(nameBox.value, wm);
    nameRow.hidden = true;
    fillPresets(nameBox.value.trim());
  });
  nameBox.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      savePresetButton.click();
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      nameRow.hidden = true;
    }
  });
  removePreset.addEventListener('click', () => {
    if (!presetList.value) return;
    deletePreset(presetList.value);
    fillPresets();
  });
  fillPresets();

  const row = (label: string, ...items: HTMLElement[]) => h('div', { class: 'wm-row' }, h('span', { class: 'wm-label' }, t(label)), ...items);
  settings.append(
    h('div', { class: 'wm-row' }, presetList, savePresetButton, removePreset),
    nameRow,
    h('div', { class: 'wm-row' }, text, recent),
    h('div', { class: 'wm-row wm-tokens' }, addDate, addTime),
    row('Size', size, h('span', { class: 'insp-unit' }, t('pt')), colour),
    row('Angle', angle, h('span', { class: 'insp-unit' }, '°'), diagonal),
    row('Strength', strength),
    row('Spacing', spacing),
    row('Place', place),
  );

  return h('div', { class: 'wm' },
    h('label', { class: 'check' }, on, t(' Add a watermark to this picture')),
    h('p', { class: 'field-hint' }, t('Written over just this picture, so it shows what it was for if anyone copies it. It’s drawn into the picture when the PDF is saved, so it can’t be taken off.')),
    settings,
  );
}
