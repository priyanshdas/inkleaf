// SPDX-License-Identifier: GPL-3.0-or-later
import { t, msg } from '../shared/i18n';
import { isMobile } from '../shared/platform';
import { getFamily } from './custom-fonts';
import type { EditorDoc } from './document';
import { Editor, styleGroupFor } from './editor';
import { canRepeat, repeatMark } from './repeat-mark';
import { HIGHLIGHT_COLORS, INK_COLORS, LINE_COLOUR, NOTE_COLORS, STAMP_COLORS, STAMPS, ToolStyles } from './styles';
import type { Annot, FieldAnnot, FieldKind, FontFamily, ImageAnnot, MarkupKind, TextAnnot, Tool } from './types';
import { clockwiseDegrees, MIN_TEXT_WIDTH, turnImage } from './geometry';
import { measureText } from './fonts';
import { canChangeWatermark, rememberWatermark, setWatermark, Watermark, watermarkControls } from './watermark';
import { h, icon, toast } from './ui';

// The properties panel on the right. It describes whatever you're about to
// do (the current tool) or have selected, and shows the document when
// there's nothing more specific to say.

interface ToolInfo {
  title: string;
  icon: string;
  hint: string;
}

const TOOLS: Record<Tool, ToolInfo> = {
  select: { title: msg('Select'), icon: 'mouse-pointer-2', hint: msg('Click a mark to select it. Double-click text to edit it.') },
  hand: { title: msg('Pan'), icon: 'hand', hint: msg('Drag to move around. You can also hold Space with any tool.') },
  'edit-text': { title: msg('Edit text'), icon: 'text-cursor-input', hint: msg('Click a line of text in the PDF to change it. The old words are removed from the file when you save.') },
  text: { title: msg('Add text'), icon: 'type', hint: msg('Click anywhere on a page to start typing.') },
  pen: { title: msg('Draw'), icon: 'pen-line', hint: msg('Draw freehand on the page.') },
  highlight: { title: msg('Highlight'), icon: 'highlighter', hint: msg('Drag across words to highlight them line by line, or drag a box anywhere else. To underline or strike out words, select them with the Select tool.') },
  rect: { title: msg('Shapes'), icon: 'shapes', hint: msg('Drag to draw. Hold Shift for a perfect square or circle.') },
  ellipse: { title: msg('Shapes'), icon: 'shapes', hint: msg('Drag to draw. Hold Shift for a perfect square or circle.') },
  line: { title: msg('Shapes'), icon: 'shapes', hint: msg('Drag to draw. Hold Shift to snap to 45°.') },
  arrow: { title: msg('Shapes'), icon: 'shapes', hint: msg('Drag to draw. Hold Shift to snap to 45°.') },
  whiteout: { title: msg('White-out'), icon: 'rectangle-horizontal', hint: msg('Covers what’s underneath. To remove text from the file for good, use Redact.') },
  redact: { title: msg('Redact'), icon: 'eye-off', hint: msg('Drag over sensitive text. It’s permanently removed from the file when you save.') },
  eraser: { title: msg('Erase'), icon: 'eraser', hint: msg('Click or drag across marks to remove them.') },
  sign: { title: msg('Sign'), icon: 'signature', hint: msg('Click on the page to place your signature. Press Esc to cancel.') },
  image: { title: msg('Image'), icon: 'image', hint: msg('Click on the page to place the image. Press Esc to cancel.') },
  note: { title: msg('Comment'), icon: 'message-square', hint: msg('Click on the page to add a sticky note. Saved as a standard PDF comment that any reader can open.') },
  stamp: { title: msg('Stamp'), icon: 'stamp', hint: msg('Pick a stamp, then click on the page to place it.') },
  field: { title: msg('Form field'), icon: 'text-cursor', hint: msg('Drag a box on the page (or just click) to add a fillable field.') },
  crop: { title: msg('Crop'), icon: 'crop', hint: msg('Drag around the part of the page to keep. You’ll be asked whether to crop just this page or all of them.') },
};

const ANNOT_NAMES: Record<Annot['type'], string> = {
  ink: msg('Drawing'), line: msg('Line'), arrow: msg('Arrow'), rect: msg('Rectangle'), ellipse: msg('Ellipse'),
  highlight: msg('Highlight'), markup: msg('Text mark'), whiteout: msg('White-out'), redact: msg('Redaction'), text: msg('Text'),
  replace: msg('Edited text'), image: msg('Image'), note: msg('Comment'), stamp: msg('Stamp'), field: msg('Form field'),
  other: msg('Mark from another app'),
};

/** Other apps' marks, by the PDF's own name for them. */
const OTHER_KINDS: Record<string, string> = {
  Ink: msg('Drawing'), Square: msg('Rectangle'), Circle: msg('Ellipse'), Line: msg('Line'), Polygon: msg('Shape'),
  PolyLine: msg('Shape'), FreeText: msg('Text'), Stamp: msg('Stamp'), Highlight: msg('Highlight'), Underline: msg('Underline'),
  StrikeOut: msg('Strike out'), Squiggly: msg('Squiggly underline'), Caret: msg('Insert mark'), FileAttachment: msg('Attached file'),
  Sound: msg('Sound'), Redact: msg('Redaction (not applied)'),
};

const MARKUP_KINDS: { label: string; value: MarkupKind; icon: string }[] = [
  { label: msg('Highlight'), value: 'highlight', icon: 'highlighter' },
  { label: msg('Underline'), value: 'underline', icon: 'underline' },
  { label: msg('Strike out'), value: 'strike', icon: 'strikethrough' },
];

const FIELD_KINDS: { label: string; value: FieldKind }[] = [
  { label: msg('Text'), value: 'text' }, { label: msg('Paragraph'), value: 'multiline' },
  { label: msg('Checkbox'), value: 'checkbox' }, { label: msg('Dropdown'), value: 'dropdown' },
];

const SHAPES: { tool: Tool; label: string; icon: string }[] = [
  { tool: 'rect', label: msg('Rectangle'), icon: 'square' },
  { tool: 'ellipse', label: msg('Ellipse'), icon: 'circle' },
  { tool: 'line', label: msg('Line'), icon: 'minus' },
  { tool: 'arrow', label: msg('Arrow'), icon: 'move-up-right' },
];

const WIDTHS = [0.5, 1, 2, 4, 8];

function groupForTool(tool: Tool): keyof ToolStyles | null {
  switch (tool) {
    case 'pen': return 'pen';
    case 'highlight': return 'highlight';
    case 'rect':
    case 'ellipse': return 'shape';
    case 'line':
    case 'arrow': return 'line';
    case 'text':
    case 'edit-text': return 'text';
    case 'whiteout': return 'whiteout';
    case 'redact': return 'redact';
    case 'note': return 'note';
    case 'stamp': return 'stamp';
    case 'field': return 'field';
    case 'eraser': return 'eraser';
    default: return null;
  }
}

function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export class Inspector {
  constructor(
    private root: HTMLElement,
    private editor: Editor,
    private getDoc: () => EditorDoc | null,
    private run: (command: string) => void,
  ) {
    for (const event of ['toolchange', 'selectionchange', 'stylechange']) {
      editor.addEventListener(event, () => this.render());
    }
    // keep focus on the text being edited when clicking our buttons
    root.addEventListener('mousedown', (e) => {
      const target = e.target as HTMLElement;
      if (this.editor.text.active && target.closest('button') && !target.closest('select, input')) e.preventDefault();
    });
    this.render();
  }

  render() {
    const editor = this.editor;
    const doc = this.getDoc();
    if (!doc) {
      this.root.replaceChildren();
      return;
    }
    const active = editor.activeAnnot();
    const tool = editor.tool;
    const parts: (HTMLElement | null)[] = [];

    if (active?.annot.type === 'other') {
      // made in another app: the file draws it, so it can be deleted but not restyled
      const a = active.annot;
      parts.push(this.header('pen-tool', ANNOT_NAMES.other, msg('Made in another PDF app. You can delete it; to change it, use the app it came from.')));
      parts.push(this.section(msg('Details'), h('dl', { class: 'facts' },
        h('dt', {}, t('Kind')), h('dd', {}, t(OTHER_KINDS[a.subtype] ?? a.subtype)),
        a.author ? h('dt', {}, t('By')) : null, a.author ? h('dd', {}, a.author) : null,
        a.contents ? h('dt', {}, t('Note')) : null, a.contents ? h('dd', {}, a.contents) : null)));
      parts.push(this.section(msg('Actions'), h('div', { class: 'insp-actions' },
        this.actionButton('trash-2', msg('Delete'), () => editor.deleteSelected(), { danger: true, hint: t('Del') }))));
      this.root.replaceChildren(...parts.filter((p): p is HTMLElement => !!p));
      return;
    }
    if (active) {
      parts.push(this.header(active.annot.type === 'image' ? 'image' : TOOLS[toolFor(active.annot.type)].icon,
        editor.text.active ? t('Editing: {what}', { what: t(ANNOT_NAMES[active.annot.type]) }) : ANNOT_NAMES[active.annot.type],
        editor.text.active ? msg('Press Esc or click outside when you’re done.') : null));
    } else {
      const info = TOOLS[tool];
      parts.push(this.header(info.icon, info.title, info.hint));
    }

    if (!active && (tool === 'rect' || tool === 'ellipse' || tool === 'line' || tool === 'arrow')) {
      parts.push(this.section(msg('Shape'), this.shapePicker(tool)));
    }

    const group = active ? styleGroupFor(active.annot.type) : groupForTool(tool);
    if (group && active?.annot.type !== 'image') {
      const values = active ? { ...editor.styles[group], ...(active.annot as object) } : editor.styles[group];
      parts.push(...this.controls(group, values as Record<string, unknown>));
    }

    if (active?.annot.type === 'field') parts.push(...this.fieldProperties(active.pageId, active.annot));
    if (!active && tool === 'crop') parts.push(this.section(msg('Crop'), h('div', { class: 'insp-actions' },
      this.actionButton('maximize-2', msg('Remove crop from this page'), () => this.run('uncrop-page')),
      this.actionButton('files', msg('Remove crop from all pages'), () => this.run('uncrop-all')),
    )));
    if (active?.annot.type === 'image') parts.push(this.imageAngle(active.pageId, active.annot), this.imageWatermark(active.pageId, active.annot));
    if (active?.annot.type === 'text') parts.push(this.textWidth(active.pageId, active.annot));
    if (active && !editor.text.active) parts.push(this.section(msg('Actions'), this.actions(active.annot)));
    if (!active && (tool === 'select' || tool === 'hand')) parts.push(...this.documentPanel(doc));

    this.root.replaceChildren(...parts.filter((p): p is HTMLElement => !!p));
  }

  // --- building blocks --------------------------------------------------------

  private header(iconName: string, title: string, hint: string | null) {
    return h('header', { class: 'insp-head' },
      h('div', { class: 'insp-title' }, h('span', { class: 'insp-icon' }, icon(iconName)), h('h2', {}, t(title))),
      hint ? h('p', { class: 'insp-hint' }, t(hint)) : null,
    );
  }

  private section(label: string, ...content: (HTMLElement | null)[]) {
    return h('section', { class: 'insp-section' },
      h('h3', {}, t(label)),
      ...content,
    );
  }

  private apply<K extends keyof ToolStyles>(group: K, patch: Partial<ToolStyles[K]>) {
    this.editor.applyStyle(group, patch);
  }

  private swatches(colors: string[], current: string, onPick: (c: string) => void, allowCustom = true) {
    const row = h('div', { class: 'swatch-grid' });
    for (const color of colors) {
      const b = h('button', {
        class: 'swatch',
        style: `--swatch:${color}`,
        title: color,
        'aria-label': t('Colour {color}', { color }),
        'aria-pressed': String(color.toLowerCase() === current?.toLowerCase()),
      });
      b.addEventListener('click', () => onPick(color));
      row.append(b);
    }
    if (allowCustom) {
      const custom = h('input', { type: 'color', class: 'swatch swatch-custom', value: current?.startsWith('#') ? current : '#000000', title: t('Custom colour') });
      custom.addEventListener('change', () => onPick(custom.value));
      row.append(custom);
    }
    return row;
  }

  /** Segmented buttons that show each thickness as a line. */
  private widths(current: number, onPick: (w: number) => void) {
    const row = h('div', { class: 'segmented' });
    for (const w of WIDTHS) {
      const b = h('button', { class: 'seg', title: t('{w} pt', { w }), 'aria-pressed': String(Math.abs(w - current) < 0.01) },
        h('span', { class: 'width-line', style: `height:${Math.max(1, Math.min(w, 8))}px;opacity:${w < 1 ? 0.5 : 1}` }));
      b.addEventListener('click', () => onPick(w));
      row.append(b);
    }
    return row;
  }

  private segmented<T extends string | number>(options: { label: string; value: T; icon?: string }[], current: T, onPick: (v: T) => void) {
    const row = h('div', { class: 'segmented' });
    for (const o of options) {
      const b = h('button', { class: 'seg', title: t(o.label), 'aria-pressed': String(o.value === current) },
        o.icon ? icon(o.icon) : t(o.label));
      b.addEventListener('click', () => onPick(o.value));
      row.append(b);
    }
    return row;
  }

  private shapePicker(tool: Tool) {
    return this.segmented(SHAPES.map((s) => ({ label: s.label, value: s.tool, icon: s.icon })), tool, (t) => this.editor.setTool(t));
  }

  private controls(group: keyof ToolStyles, v: Record<string, unknown>): HTMLElement[] {
    switch (group) {
      case 'pen':
        return [
          this.section(msg('Colour'), this.swatches(INK_COLORS, v.color as string, (color) => this.apply('pen', { color }))),
          this.section(msg('Thickness'), this.widths(v.width as number, (width) => this.apply('pen', { width }))),
          this.section(msg('Opacity'), this.segmented(
            [{ label: '25%', value: 0.25 }, { label: '50%', value: 0.5 }, { label: '75%', value: 0.75 }, { label: '100%', value: 1 }],
            v.opacity as number, (opacity) => this.apply('pen', { opacity }))),
        ];
      case 'highlight': {
        // a mark on selected words can also be an underline or a strike-out
        const kind = v.kind as MarkupKind | undefined;
        if (!kind) return [this.section(msg('Colour'), this.swatches(HIGHLIGHT_COLORS, v.color as string, (color) => this.apply('highlight', { color })))];
        const lined = kind !== 'highlight';
        const recolour = (color: string) => this.editor.applyStyle('highlight', { color }, { remember: !lined });
        return [
          this.section(msg('Mark'), this.segmented(MARKUP_KINDS, kind, (next) => {
            const color = next === 'highlight' ? this.editor.styles.highlight.color : LINE_COLOUR;
            this.editor.applyStyle('highlight', { kind: next, color } as never, { remember: false });
          })),
          this.section(msg('Colour'), this.swatches(lined ? INK_COLORS.slice(0, 7) : HIGHLIGHT_COLORS, v.color as string, recolour)),
        ];
      }
      case 'shape': {
        const fill = v.fill === null || v.fill === undefined ? 'none' : v.fill === '#ffffff' ? 'white' : 'tint';
        return [
          this.section(msg('Outline'), this.swatches(INK_COLORS.slice(0, 7), v.color as string, (color) =>
            this.apply('shape', { color, ...(fill === 'tint' ? { fill: tint(color) } : {}) }))),
          this.section(msg('Thickness'), this.widths(v.width as number, (width) => this.apply('shape', { width }))),
          this.section(msg('Fill'), this.segmented(
            [{ label: t('None'), value: 'none' }, { label: t('White'), value: 'white' }, { label: t('Tint'), value: 'tint' }],
            fill, (f) => this.apply('shape', { fill: f === 'none' ? null : f === 'white' ? '#ffffff' : tint(v.color as string) }))),
        ];
      }
      case 'line':
        return [
          this.section(msg('Colour'), this.swatches(INK_COLORS.slice(0, 7), v.color as string, (color) => this.apply('line', { color }))),
          this.section(msg('Thickness'), this.widths(v.width as number, (width) => this.apply('line', { width }))),
        ];
      case 'text':
        return this.textControls(v);
      case 'eraser': {
        const part = v.mode === 'part';
        return [
          this.section(msg('Erase'), this.segmented(
            [{ label: t('Whole strokes'), value: 'stroke' }, { label: t('Only what I rub over'), value: 'part' }],
            v.mode as 'stroke' | 'part', (mode) => this.apply('eraser', { mode }))),
          h('p', { class: 'field-hint' }, part
            ? t('Rubs out just the bits of handwriting the eraser passes over. Other marks are left alone.')
            : t('Takes away each pen stroke you touch, or any other mark.')),
          part ? this.section(msg('Eraser size'), this.segmented(
            [{ label: t('Small'), value: 6 }, { label: t('Medium'), value: 12 }, { label: t('Large'), value: 24 }],
            v.size as number, (size) => this.apply('eraser', { size }))) : null,
        ].filter((x): x is HTMLElement => !!x);
      }
      case 'whiteout':
        return [this.section(msg('Colour'), this.swatches(['#ffffff', '#f8f8f4', '#000000'], v.color as string, (color) => this.apply('whiteout', { color })))];
      case 'redact':
        return [this.section(msg('Box colour'), this.swatches(['#000000', '#ffffff'], v.color as string, (color) => this.apply('redact', { color }), false))];
      case 'note':
        return [this.section(msg('Colour'), this.swatches(NOTE_COLORS, v.color as string, (color) => this.apply('note', { color }), false))];
      case 'stamp':
        return this.stampControls(v);
      case 'field':
        {
        const kinds = this.segmented(FIELD_KINDS, v.kind as FieldKind, (kind) => this.apply('field', { kind }));
        kinds.classList.add('two-rows');
        return [this.section(msg('Field type'), kinds)];
      }
    }
  }

  private stampControls(v: Record<string, unknown>): HTMLElement[] {
    const label = String(v.label ?? '');
    const chips = h('div', { class: 'chips stamp-chips' }, ...STAMPS.map((s) => {
      const b = h('button', { class: 'chip', 'aria-pressed': String(s === label) }, s);
      b.addEventListener('click', () => this.apply('stamp', { label: s }));
      return b;
    }));
    const custom = h('input', { class: 'field-input', placeholder: t('Your own words'), value: STAMPS.includes(label) ? '' : label, maxlength: '40' });
    custom.addEventListener('change', () => {
      const text = custom.value.trim().toUpperCase();
      if (text) this.apply('stamp', { label: text });
    });
    const dated = h('input', { type: 'checkbox', checked: !!v.date });
    dated.addEventListener('change', () => this.apply('stamp', { date: dated.checked }));
    return [
      this.section(msg('Stamp'), chips, custom),
      this.section(msg('Colour'), this.swatches(STAMP_COLORS, v.color as string, (color) => this.apply('stamp', { color }), false)),
      this.section(msg('Date'), h('label', { class: 'check' }, dated, t(' Add today’s date'))),
    ];
  }

  /** Name, choices and "required" for a form field being designed. */
  private fieldProperties(pageId: string, f: FieldAnnot): HTMLElement[] {
    const doc = this.getDoc();
    const update = (patch: Partial<FieldAnnot>) => {
      const current = doc?.annots(pageId).find((a) => a.id === f.id);
      if (!doc || current?.type !== 'field') return;
      doc.updateAnnot(pageId, { ...current, ...patch });
      doc.commit();
    };
    const name = h('input', { class: 'field-input', value: f.name, maxlength: '60', 'aria-label': t('Field name') });
    name.addEventListener('change', () => update({ name: name.value.trim() || f.name }));
    const required = h('input', { type: 'checkbox', checked: f.required });
    required.addEventListener('change', () => update({ required: required.checked }));
    const parts = [
      this.section(msg('Name'), name, h('p', { class: 'insp-note' }, t('Shown to people filling the form, and used when the answers are collected.'))),
      this.section(msg('Rules'), h('label', { class: 'check' }, required, t(' Must be filled in'))),
    ];
    if (f.kind === 'dropdown') {
      const options = h('textarea', { class: 'field-input', rows: '4', 'aria-label': t('Choices, one per line') });
      options.value = f.options.join('\n');
      options.addEventListener('change', () => update({ options: options.value.split('\n').map((o) => o.trim()).filter(Boolean) }));
      parts.splice(1, 0, this.section(msg('Choices'), options, h('p', { class: 'insp-note' }, t('One per line.'))));
    }
    return parts;
  }

  private textControls(v: Record<string, unknown>): HTMLElement[] {
    const font = h('select', { class: 'field-select', title: t('Font') },
      new Option(t('Sans serif'), 'sans'), new Option(t('Serif'), 'serif'), new Option(t('Monospace'), 'mono'));
    // a document or installed font shows up as its own entry at the top
    const custom = getFamily(v.family as string | undefined);
    if (custom) font.prepend(new Option(custom.source === 'document' ? `${custom.name} (original)` : custom.name, 'custom'));
    font.value = custom ? 'custom' : v.font as string;
    font.addEventListener('change', () => {
      if (font.value !== 'custom') this.apply('text', { font: font.value as FontFamily, family: undefined });
    });

    const size = h('input', { class: 'number', type: 'number', min: '4', max: '200', step: '0.5', value: String(v.size), title: t('Font size') });
    const setSize = (n: number) => {
      const clamped = Math.max(4, Math.min(200, Math.round(n * 2) / 2));
      size.value = String(clamped);
      this.apply('text', { size: clamped });
    };
    size.addEventListener('change', () => setSize(Number(size.value) || 12));
    const smaller = h('button', { class: 'step', title: t('Smaller') }, icon('minus'));
    smaller.addEventListener('click', () => setSize(Number(size.value) - 1));
    const larger = h('button', { class: 'step', title: t('Larger') }, icon('plus'));
    larger.addEventListener('click', () => setSize(Number(size.value) + 1));

    const toggle = (name: 'bold' | 'italic' | 'underline', title: string) => {
      const b = h('button', { class: 'seg', title, 'aria-pressed': String(!!v[name]) }, icon(name));
      b.addEventListener('click', () => this.apply('text', { [name]: !v[name] } as Partial<ToolStyles['text']>));
      return b;
    };

    return [
      this.section(msg('Font'), font, h('div', { class: 'insp-row' },
        h('div', { class: 'stepper' }, smaller, size, larger),
        h('div', { class: 'segmented compact' }, toggle('bold', t('Bold')), toggle('italic', t('Italic')), toggle('underline', t('Underline'))))),
      this.section(msg('Colour'), this.swatches(INK_COLORS, v.color as string, (color) => this.apply('text', { color }))),
    ];
  }

  /**
   * How wide a text box is: as wide as its longest line (it grows as you
   * type), or a set width that the words wrap to. Dragging the box's ends
   * sets a width too.
   */
  private textWidth(pageId: string, a: TextAnnot) {
    const doc = this.getDoc();
    const update = (wrap: number | undefined) => {
      const now = doc?.annots(pageId).find((x) => x.id === a.id);
      if (!doc || now?.type !== 'text') return;
      const next: TextAnnot = { ...now, wrap };
      if (wrap === undefined) delete next.wrap;
      doc.updateAnnot(pageId, next);
      doc.commit();
    };
    const box = h('input', {
      class: 'number', type: 'number', min: String(MIN_TEXT_WIDTH), max: '2000', step: '1',
      value: a.wrap ? String(Math.round(a.wrap)) : '', placeholder: t('Auto'), title: t('Width in points'),
    });
    box.addEventListener('change', () => {
      const n = Number(box.value);
      update(box.value.trim() && n > 0 ? Math.max(MIN_TEXT_WIDTH, n) : undefined);
    });
    const fit = this.segmented(
      [{ label: t('Fit the text'), value: 'auto' }, { label: t('Wrap'), value: 'wrap' }],
      a.wrap ? 'wrap' : 'auto',
      (mode) => update(mode === 'auto' ? undefined : a.wrap ?? Math.max(MIN_TEXT_WIDTH, Math.round(measureText(a).width))),
    );
    return this.section(msg('Width'), fit, a.wrap ? h('div', { class: 'insp-row' }, box, h('span', { class: 'insp-unit' }, t('pt'))) : null);
  }

  private actionButton(iconName: string, label: string, fn: () => void, options: { danger?: boolean; hint?: string } = {}) {
    const b = h('button', { class: `insp-action${options.danger ? ' danger' : ''}` },
      icon(iconName),
      h('span', {}, t(label)),
      options.hint ? h('kbd', {}, options.hint) : null,
    );
    b.addEventListener('click', fn);
    return b;
  }

  /**
   * Turning a picture to any angle: a slider to drag and a box to type in.
   * Shown clockwise, the way people describe turning something; PDF counts
   * the other way round.
   */
  /**
   * A watermark on just this picture or signature (#56). The picture on the
   * page shows each change as it's made, so it is the preview.
   */
  private imageWatermark(pageId: string, a: ImageAnnot) {
    const doc = this.getDoc();
    if (!canChangeWatermark(a)) {
      return this.section(msg('Watermark'), h('p', { class: 'field-hint' }, t('This picture’s watermark was saved into it, so it can’t be changed or taken off.')));
    }
    // each change draws the picture again; only the newest drawing counts
    let turn = 0;
    let timer = 0;
    const apply = async (wm: Watermark | null, done: boolean) => {
      const mine = ++turn;
      const now = doc?.annots(pageId).find((x) => x.id === a.id);
      if (!doc || now?.type !== 'image') return;
      await setWatermark(doc, pageId, now, wm, () => mine === turn);
      if (mine !== turn) return;
      if (done) {
        doc.commit();
        if (wm) rememberWatermark(wm);
      }
    };
    const controls = watermarkControls(a.watermark ?? null, (wm, done) => {
      clearTimeout(timer);
      // while a slider moves, draw at most every so often
      if (done) void apply(wm, true);
      else timer = window.setTimeout(() => void apply(wm, false), 90);
    });
    return this.section(msg('Watermark'), controls);
  }

  private imageAngle(pageId: string, a: ImageAnnot) {
    const doc = this.getDoc();
    const start = String(Math.round(clockwiseDegrees(a.angle)));
    const slider = h('input', { class: 'insp-range', type: 'range', min: '-180', max: '180', step: '1', value: start, 'aria-label': t('Angle') });
    const box = h('input', { class: 'number', type: 'number', min: '-180', max: '180', step: '1', value: start, title: t('Angle in degrees, clockwise') });
    const turn = (degrees: number, done: boolean) => {
      const now = doc?.annots(pageId).find((x) => x.id === a.id);
      if (!doc || now?.type !== 'image') return;
      doc.updateAnnot(pageId, turnImage(now, -degrees));
      if (done) doc.commit();
    };
    slider.addEventListener('input', () => {
      box.value = slider.value;
      turn(Number(slider.value), false);
    });
    slider.addEventListener('change', () => turn(Number(slider.value), true));
    box.addEventListener('change', () => {
      const d = Math.max(-180, Math.min(180, Math.round(Number(box.value) || 0)));
      box.value = slider.value = String(d);
      turn(d, true);
    });
    const straight = h('button', { class: 'step', title: t('Straighten') }, icon('rotate-ccw'));
    straight.addEventListener('click', () => {
      box.value = slider.value = '0';
      turn(0, true);
    });
    return this.section(msg('Angle'), slider, h('div', { class: 'insp-row' }, box, h('span', { class: 'insp-note' }, '°'), straight));
  }

  private actions(a: Annot) {
    const editor = this.editor;
    const doc = this.getDoc();
    const list = h('div', { class: 'insp-actions' });
    if (a.type === 'text' || a.type === 'replace') {
      list.append(this.actionButton('pencil', msg('Edit text'), () => editor.editSelectedText(), { hint: t('Dbl-click') }));
    }
    if (a.type === 'image') {
      list.append(this.actionButton('rotate-cw', msg('Rotate 90°'), () => {
        if (!doc || !editor.selection) return;
        // turn clockwise on screen, keeping the image centred in place
        doc.updateAnnot(editor.selection.pageId, turnImage(a, a.angle - 90));
        doc.commit();
      }));
    }
    list.append(
      this.actionButton('layers', msg('Bring to front'), () => {
        if (!doc || !editor.selection) return;
        doc.bringToFront(editor.selection.pageId, a.id);
        doc.commit();
      }),
      this.actionButton('copy', msg('Duplicate'), () => editor.duplicateSelected(), { hint: isMobile() ? undefined : t('Ctrl+D') }),
    );
    // one mark, on every page: a white-out over a header band, a stamp, a logo
    if (doc && doc.pages.length > 1 && canRepeat(a)) {
      list.append(this.actionButton('files', msg('Put on other pages…'), () => {
        const at = editor.selection;
        if (!at) return;
        void repeatMark(doc, at.pageId, a).then((n) => {
          if (n) toast(t('{count, plural, one {Put on # more page.} other {Put on # more pages.}}', { count: n }), 'success');
        });
      }));
    }
    list.append(
      this.actionButton('trash-2', msg('Delete'), () => editor.deleteSelected(), { danger: true, hint: t('Del') }),
    );
    return list;
  }

  private documentPanel(doc: EditorDoc): HTMLElement[] {
    const main = doc.sources.get(doc.mainSource);
    const facts: [string, string][] = [
      [t('Pages'), String(doc.pages.length)],
      [t('Size'), main ? formatBytes(main.bytes.length) : '—'],
      [t('Location'), doc.path ?? t('Not saved yet')],
    ];
    if (doc.wasProtected) facts.push([t('Protection'), t('Was protected; saves unlocked')]);
    if (doc.dirty) facts.push([t('Changes'), t('Not saved')]);

    return [
      this.section(msg('Document'),
        h('p', { class: 'doc-name', title: doc.name }, doc.name),
        h('dl', { class: 'facts' }, ...facts.flatMap(([k, v]) => [h('dt', {}, k), h('dd', { title: v }, v)])),
      ),
      this.section(msg('Pages'), h('div', { class: 'insp-actions' },
        this.actionButton('rotate-cw', msg('Rotate current page'), () => this.run('rotate-right')),
        this.actionButton('file-plus-2', msg('Insert blank page'), () => this.run('insert-blank')),
        this.actionButton('file-plus', msg('Merge another PDF'), () => this.run('insert-pdf')),
        this.actionButton('file-output', msg('Extract pages'), () => this.run('extract')),
        this.actionButton('scissors', msg('Split document'), () => this.run('split')),
      )),
    ];
  }
}

function toolFor(type: Annot['type']): Tool {
  switch (type) {
    case 'ink': return 'pen';
    case 'replace': return 'edit-text';
    case 'text': return 'text';
    case 'highlight':
    case 'markup': return 'highlight';
    case 'whiteout': return 'whiteout';
    case 'redact': return 'redact';
    case 'image': return 'image';
    case 'line': return 'line';
    case 'arrow': return 'arrow';
    case 'ellipse': return 'ellipse';
    case 'note': return 'note';
    case 'stamp': return 'stamp';
    case 'field': return 'field';
    default: return 'rect';
  }
}

/** A pale version of a colour, for shape fills. */
function tint(hex: string): string {
  const n = parseInt(hex.replace('#', ''), 16);
  const mix = (c: number) => Math.round(c + (255 - c) * 0.82);
  const r = mix((n >> 16) & 255), g = mix((n >> 8) & 255), b = mix(n & 255);
  return `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
}
