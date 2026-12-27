// SPDX-License-Identifier: GPL-3.0-or-later
import { t } from '../shared/i18n';
import fontkit from '@pdf-lib/fontkit';
import {
  BlendMode,
  degrees,
  LineCapStyle,
  PDFContentStream,
  popGraphicsState,
  pushGraphicsState,
  setLineWidth,
  setStrokingRgbColor,
  setTextRenderingMode,
  TextRenderingMode,
  PDFName,
  PDFArray,
  PDFDict,
  PDFHexString,
  PDFString,
  PDFRef,
  PDFOperator,
  StandardFonts,
  PDFRawStream,
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFFont,
  PDFImage,
  PDFOptionList,
  PDFPage,
  PDFRadioGroup,
  PDFTextField,
  rgb,
  RGB,
} from 'pdf-lib';
import { needsRewrite, pdfText } from './pdf-text';
import { core, RedactJob } from './core';
import { clearOwnMarks, contentsNow, describeMarks, flagMarks, keptAsMark, newDrawing } from './own-marks';
import { namedDestinations, writeLinks } from './link-file';
import type { LinkSpots } from './link-file';
import { isLink } from './link-targets';
import { removeFromPage } from './other-marks';
import type { EditorDoc } from './document';
import { getFamily } from './custom-fonts';
import {
  activeFace, BASELINE, fitsStandardFont, LINE_HEIGHT, lineOffsets, lineRuns, lineWidth, loadFontMetrics, measureText,
  needsShaping, prepareFonts, runWidth, shape, standardFontName, boxLines, TextRun,
} from './fonts';
import type { Face } from './custom-fonts';
import { annotBounds, cloudPath, frameToUser, imageLocalSize, inkStrokes, markupPath, nearestCorner, Point, pressedWidth, rotateVec, spotOnPage, textBounds, tints } from './geometry';

import { picturesOnly, placementsOn } from './placement';
import { decorTexts } from './decor';
import { arrowHead, STAMP_BASELINE, stampLayout, TEXT_PAD, UNDERLINE_OFFSET, UNDERLINE_THICKNESS } from './render';
import type { Annot, Box, FieldAnnot, InkStroke, NoteAnnot, OutlineItem, PageRef, StampAnnot, TextStyle } from './types';
import { PDF_LIB_STEP } from './pdf';
import { saveXfa, xfaOf, xfaUnsaveable } from './xfa';

/** pdf-lib's string classes, for reading text it would get wrong (pdf-text.ts). */
const strings = { PDFString, PDFHexString };

export interface ExportResult {
  bytes: Uint8Array;
  warnings: string[];
}

function color(hex: string): RGB {
  const v = hex.replace('#', '');
  const full = v.length === 3 ? v.split('').map((c) => c + c).join('') : v.padEnd(6, '0');
  const n = parseInt(full.slice(0, 6), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

/**
 * A ready-made block of content-stream text that pdf-lib can place among its
 * own operators. pdf-lib only asks an operator for its size and bytes, so a
 * whole pen stroke can travel as one object instead of hundreds. It's built
 * on pdf-lib's operator prototype so pdf-lib's type checks accept it.
 */
function rawOperators(text: string): PDFOperator {
  const bytes = new TextEncoder().encode(text);
  const op = Object.create(PDFOperator.prototype) as PDFOperator & Record<string, unknown>;
  Object.assign(op, {
    name: 'raw',
    args: [],
    sizeInBytes: () => bytes.length,
    copyBytesInto: (buffer: Uint8Array, offset: number) => {
      buffer.set(bytes, offset);
      return bytes.length;
    },
    clone: () => op,
    toString: () => text,
  });
  return op;
}

/** Short number formatting: 0.1 pt is far finer than anyone can see. */
const n1 = (v: number) => {
  const r = Math.round(v * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
};
const n3 = (v: number) => String(Math.round(v * 1000) / 1000);

/**
 * A pen stroke as PDF drawing commands: the same midpoint-smoothed curve the
 * screen draws, with each quadratic segment written as the equivalent cubic.
 * Writing the commands directly is several times faster than handing pdf-lib
 * an SVG path to parse.
 */
function inkOperators(strokes: InkStroke[], c: RGB, width: number): PDFOperator {
  let out = `q ${n3(c.red)} ${n3(c.green)} ${n3(c.blue)} RG ${n3(width)} w 1 J 1 j`;
  // quadratic (p, q, e) as a cubic: control points 2/3 of the way to q
  const curve = ([px, py]: Point, [qx, qy]: Point, [ex, ey]: Point) =>
    `${n1(px + (2 / 3) * (qx - px))} ${n1(py + (2 / 3) * (qy - py))} ${n1(ex + (2 / 3) * (qx - ex))} ${n1(ey + (2 / 3) * (qy - ey))} ${n1(ex)} ${n1(ey)} c`;
  for (const { points, pressure } of strokes) {
    if (!points.length) continue;
    const start = `${n1(points[0][0])} ${n1(points[0][1])} m`;
    if (points.length === 1) {
      out += `\n${pressure ? `${n3(pressedWidth(width, pressure[0]))} w ` : ''}${start} ${n1(points[0][0] + 0.01)} ${n1(points[0][1])} l S`;
      continue;
    }
    const mid = (i: number): Point => [(points[i][0] + points[i + 1][0]) / 2, (points[i][1] + points[i + 1][1]) / 2];
    const last = points[points.length - 1];
    if (pressure) {
      // each piece stroked on its own, as wide as the pressure at its middle
      let from = points[0];
      for (let i = 1; i < points.length - 1; i++) {
        const to = mid(i);
        out += `\n${n3(pressedWidth(width, pressure[i]))} w ${n1(from[0])} ${n1(from[1])} m ${curve(from, points[i], to)} S`;
        from = to;
      }
      out += `\n${n3(pressedWidth(width, pressure[points.length - 1]))} w ${n1(from[0])} ${n1(from[1])} m ${n1(last[0])} ${n1(last[1])} l S`;
      continue;
    }
    out += `\n${start}`;
    let from = points[0];
    for (let i = 1; i < points.length - 1; i++) {
      const to = mid(i);
      out += `\n${curve(from, points[i], to)}`;
      from = to;
    }
    out += `\n${n1(last[0])} ${n1(last[1])} l S`;
  }
  return rawOperators(`${out} Q`);
}

/** Pen strokes as an SVG path in pdf-lib's flipped-y convention. */
function strokePath(points: [number, number][]): string {
  const p = (x: number, y: number) => `${x.toFixed(2)} ${(-y).toFixed(2)}`;
  if (points.length === 1) {
    const [x, y] = points[0];
    return `M ${p(x, y)} L ${p(x + 0.01, y)}`;
  }
  let d = `M ${p(...points[0])}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i];
    const [nx, ny] = points[i + 1];
    d += ` Q ${p(x, y)} ${p((x + nx) / 2, (y + ny) / 2)}`;
  }
  return d + ` L ${p(...points[points.length - 1])}`;
}

/** The parts of pdf-lib's font embedder that shaped text works with. */
type ShapedEmbedder = {
  font: Parameters<typeof shape>[0];
  used: Map<number, { id: number }>;
  glyphCache: { access(): unknown[]; invalidate(): void };
  serializeFont(): Promise<Uint8Array>;
};

/** Everything that needs per-file caching while one PDF is being written. */
class Writer {
  private fonts = new Map<string, PDFFont>();
  private custom = new Map<string, PDFFont>();
  private unicode: PDFFont | null = null;
  private images = new Map<string, PDFImage>();
  readonly warnings = new Set<string>();
  /** Pages given InkLeaf marks that can be read back (own-marks.ts). */
  markedPages = 0;

  constructor(private out: PDFDocument, private doc: EditorDoc) {}

  async unicodeFont(): Promise<PDFFont> {
    if (!this.unicode) {
      const bytes = await (await fetch('./assets/fonts/DejaVuSans.ttf')).arrayBuffer();
      this.unicode = await this.out.embedFont(bytes, { subset: true });
    }
    return this.unicode;
  }

  /**
   * The font to write `style` in, and whether bold or italic has to be
   * imitated because the chosen face doesn't come in that style.
   */
  async font(style: TextStyle): Promise<{ font: PDFFont; fakeBold: boolean; fakeItalic: boolean }> {
    const custom = activeFace(style);
    if (custom?.face.bytes) {
      let embedded = this.custom.get(custom.face.key);
      if (!embedded) {
        embedded = await this.out.embedFont(custom.face.bytes, { subset: true });
        this.custom.set(custom.face.key, embedded);
      }
      return { font: embedded, fakeBold: style.bold && !custom.face.bold, fakeItalic: style.italic && !custom.face.italic };
    }
    if (style.family) this.missingLetters(style);
    return { font: await this.standardFont(style), fakeBold: false, fakeItalic: false };
  }

  private missingLetters(style: TextStyle) {
    const family = getFamily(style.family);
    this.warnings.add(t('Some text couldn’t use {font} (it doesn’t have every letter typed), so it was saved in a standard font.', { font: family?.name ?? t('its chosen font') }));
  }

  private async standardFont(style: TextStyle): Promise<PDFFont> {
    if (!fitsStandardFont(style, style.text)) {
      if (style.bold || style.italic || style.font !== 'sans') {
        this.warnings.add(t('Some text uses characters the built-in PDF fonts can’t show, so it was saved in DejaVu Sans instead.'));
      }
      return this.unicodeFont();
    }
    const name = standardFontName(style);
    if (!this.fonts.has(name)) this.fonts.set(name, await this.out.embedFont(name));
    return this.fonts.get(name)!;
  }

  async standard(name: StandardFonts): Promise<PDFFont> {
    if (!this.fonts.has(name)) this.fonts.set(name, await this.out.embedFont(name));
    return this.fonts.get(name)!;
  }

  /**
   * Text that mixes fonts or directions (any script beyond Western European
   * letters): each line is drawn run by run, in visual order, with complex
   * scripts shaped glyph by glyph.
   */
  private async drawMixedText(page: PDFPage, a: Annot & TextStyle & { x: number; y: number; angle: number }) {
    const lines = boxLines(a);
    const { width, height } = measureText(a);
    const offsets = lineOffsets(a, width);
    const opacity = a.opacity ?? 1;
    const ink = color(a.color);
    if (a.background) {
      const pad = a.size * TEXT_PAD;
      const [x, y] = frameToUser(a, -pad, height + pad);
      page.drawRectangle({ x, y, width: width + pad * 2, height: height + pad * 2, color: color(a.background), opacity, rotate: degrees(a.angle) });
    }
    let missing = false;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]) continue;
      const baseline = i * a.size * LINE_HEIGHT + a.size * BASELINE;
      let cursor = offsets[i];
      for (const run of lineRuns(a, lines[i])) {
        const w = runWidth(a, run, a.size);
        const [x, y] = frameToUser(a, cursor, baseline);
        if (run.face?.bytes) {
          const fakeBold = a.bold && !run.face.bold;
          const fakeItalic = a.italic && !run.face.italic;
          await this.drawShapedRun(page, run, await this.faceFont(run.face), { x, y, size: a.size, angle: a.angle, ink, opacity, fakeBold, fakeItalic });
        } else if (run.text.trim()) {
          if (run.pending) missing = true;
          const font = await this.standardFont({ ...a, text: run.text });
          page.drawText(run.text, { x, y, size: a.size, font, color: ink, opacity, rotate: degrees(a.angle) });
        }
        cursor += w;
      }
      if (a.underline) {
        const under = i * a.size * LINE_HEIGHT + a.size * (BASELINE + UNDERLINE_OFFSET + UNDERLINE_THICKNESS / 2);
        const lw = lineWidth(a, lines[i], a.size);
        const [x1, y1] = frameToUser(a, offsets[i], under);
        const [x2, y2] = frameToUser(a, offsets[i] + lw, under);
        page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: Math.max(0.5, a.size * UNDERLINE_THICKNESS), color: ink, opacity });
      }
    }
    if (missing) this.needsLanguagePack();
  }

  /**
   * Draws one shaped run. Each glyph is placed exactly where the shaper put
   * it: advances that differ from the font's own widths (kerning, joined
   * Arabic letters) become TJ adjustments, and marks that sit above or
   * below a letter (Hindi vowel signs, Arabic vowels) use text rise.
   */
  private async drawShapedRun(page: PDFPage, run: TextRun, font: PDFFont, o: {
    x: number; y: number; size: number; angle: number; ink: RGB; opacity: number; fakeBold: boolean; fakeItalic: boolean;
  }) {
    const embedder = (font as unknown as { embedder: ShapedEmbedder }).embedder;
    const fk = embedder.font;
    const shaped = shape(fk, run.text, run.rtl);
    const k = 1000 / fk.unitsPerEm;
    const context = this.out.context;
    const items: (PDFHexString | number)[] = [];
    const ops: PDFOperator[] = [];
    const num = (n: number) => Math.round(n * 1000) / 1000;
    const flush = () => {
      if (items.length) ops.push(PDFOperator.of('TJ' as never, [context.obj(items.splice(0))]));
    };
    let rise = 0;
    shaped.glyphs.forEach((glyph, i) => {
      const p = shaped.positions[i];
      const id = glyph.id;
      if (!embedder.used.has(id)) embedder.used.set(id, glyph);
      const wantRise = p.yOffset * k * o.size / 1000;
      if (Math.abs(wantRise - rise) > 1e-4) {
        flush();
        ops.push(PDFOperator.of('Ts' as never, [context.obj(num(wantRise))]));
        rise = wantRise;
      }
      // TJ numbers move left by thousandths of the font size
      if (p.xOffset) items.push(num(-p.xOffset * k));
      items.push(PDFHexString.of(id.toString(16).padStart(4, '0')));
      const extra = p.xAdvance - p.xOffset - glyph.advanceWidth;
      if (Math.abs(extra) > 0.01) items.push(num(-extra * k));
    });
    flush();
    (font as unknown as { modified: boolean }).modified = true;

    const fontKey = (page as unknown as { node: { newFontDictionary(n: string, r: PDFRef): PDFName } }).node.newFontDictionary(font.name, font.ref);
    const gsKey = (page as unknown as { maybeEmbedGraphicsState(o: { opacity?: number; borderOpacity?: number }): string | undefined })
      .maybeEmbedGraphicsState({ opacity: o.opacity, borderOpacity: o.opacity });
    const r = (o.angle * Math.PI) / 180;
    const skew = o.fakeItalic ? Math.tan((12 * Math.PI) / 180) : 0;
    const [cos, sin] = [Math.cos(r), Math.sin(r)];
    page.pushOperators(
      pushGraphicsState(),
      ...(gsKey ? [PDFOperator.of('gs' as never, [gsKey])] : []),
      PDFOperator.of('BT' as never),
      PDFOperator.of('Tf' as never, [fontKey, context.obj(o.size)]),
      PDFOperator.of('rg' as never, [context.obj(o.ink.red), context.obj(o.ink.green), context.obj(o.ink.blue)]),
      ...(o.fakeBold ? [
        PDFOperator.of('Tr' as never, [context.obj(2)]),
        PDFOperator.of('RG' as never, [context.obj(o.ink.red), context.obj(o.ink.green), context.obj(o.ink.blue)]),
        PDFOperator.of('w' as never, [context.obj(num(o.size * 0.035))]),
      ] : []),
      // rotation, then the slant for imitated italic, then the position
      PDFOperator.of('Tm' as never, [cos, sin, num(-sin + skew * cos), num(cos + skew * sin), num(o.x), num(o.y)].map((v) => context.obj(num(v)))),
      ...ops,
      PDFOperator.of('ET' as never),
      popGraphicsState(),
    );
  }

  async drawStamp(page: PDFPage, a: StampAnnot) {
    // the words' fonts first: how wide they come out decides where they start
    const boldStyle = { font: 'sans' as const, bold: true, italic: false };
    const plainStyle = { font: 'sans' as const, bold: false, italic: false };
    await prepareFonts(boldStyle, a.label);
    if (a.date) await prepareFonts(plainStyle, a.date);
    const L = stampLayout(a);
    const c = color(a.color);
    const cx = a.x + a.w / 2, cy = a.y + a.h / 2;
    // a point in the stamp's own frame (y down from its centre) in user space
    const at = (lx: number, ly: number) => {
      const [dx, dy] = rotateVec(lx, -ly, a.angle);
      return { x: cx + dx, y: cy + dy };
    };
    const inset = L.border / 2;
    const w = L.lw - L.border, h = L.lh - L.border, r = Math.min(L.radius, w / 2, h / 2);
    const x0 = -L.lw / 2 + inset, y0 = -L.lh / 2 + inset;
    // rounded rectangle in pdf-lib's SVG convention (y down), around the centre
    const path = `M ${x0 + r} ${y0} H ${x0 + w - r} Q ${x0 + w} ${y0} ${x0 + w} ${y0 + r} V ${y0 + h - r} Q ${x0 + w} ${y0 + h} ${x0 + w - r} ${y0 + h} H ${x0 + r} Q ${x0} ${y0 + h} ${x0} ${y0 + h - r} V ${y0 + r} Q ${x0} ${y0} ${x0 + r} ${y0} Z`;
    page.drawSvgPath(path, { x: cx, y: cy, rotate: degrees(a.angle), color: c, opacity: 0.07, borderColor: c, borderWidth: L.border, borderOpacity: 0.92 });
    // Drawn run by run like any other text. A stamp's date is written the way
    // the computer writes dates, which can be in any alphabet, and the
    // standard fonts only have Western European letters.
    let missing = false;
    const line = async (text: string, style: typeof boldStyle | typeof plainStyle, size: number, mid: number, width: number) => {
      let cursor = -width / 2;
      for (const run of lineRuns(style, text)) {
        const { x, y } = at(cursor, mid + size * STAMP_BASELINE);
        if (run.face?.bytes) {
          await this.drawShapedRun(page, run, await this.faceFont(run.face), {
            x, y, size, angle: a.angle, ink: c, opacity: 0.92, fakeBold: style.bold && !run.face.bold, fakeItalic: false,
          });
        } else if (run.text.trim()) {
          if (run.pending) missing = true;
          const font = await this.standardFont({ ...style, color: a.color, size, text: run.text });
          page.drawText(run.text, { x, y, size, font, color: c, opacity: 0.92, rotate: degrees(a.angle) });
        }
        cursor += runWidth(style, run, size);
      }
    };
    await line(a.label, boldStyle, L.labelSize, L.labelMid, L.labelWidth);
    if (a.date) await line(a.date, plainStyle, L.dateSize, L.dateMid, L.dateWidth);
    if (missing) this.needsLanguagePack();
  }

  private needsLanguagePack() {
    this.warnings.add(t('Some text needs a language pack that couldn’t be downloaded, so it may not show correctly. Connect to the internet and save again.'));
  }

  async image(assetId: string): Promise<PDFImage | null> {
    if (this.images.has(assetId)) return this.images.get(assetId)!;
    const asset = this.doc.assets.get(assetId);
    if (!asset) return null;
    const bytes = await (await fetch(asset.dataUrl)).arrayBuffer();
    const image = asset.dataUrl.startsWith('data:image/jpeg')
      ? await this.out.embedJpg(bytes)
      : await this.out.embedPng(bytes);
    this.images.set(assetId, image);
    return image;
  }

  /**
   * The embedded copy of a face for shaped text (one per face per file).
   * pdf-lib writes the font dictionary, widths and text-extraction map for
   * just the glyphs used; HarfBuzz makes the font file itself (subset.ts).
   */
  private async faceFont(face: Face): Promise<PDFFont> {
    const key = `shaped:${face.key}`;
    let embedded = this.custom.get(key);
    if (!embedded) {
      embedded = await this.out.embedFont(face.bytes!, { subset: false });
      const used = new Map<number, { id: number }>();
      const embedder = (embedded as unknown as { embedder: ShapedEmbedder }).embedder;
      embedder.used = used;
      embedder.glyphCache = { access: () => [...used.values()].sort((a, b) => a.id - b.id), invalidate: () => {} };
      const bytes = face.bytes!;
      embedder.serializeFont = async () => (await import('./subset')).subsetFont(bytes, used.keys());
      this.custom.set(key, embedded);
    }
    return embedded;
  }

  async drawText(page: PDFPage, a: Annot & TextStyle & { x: number; y: number; angle: number }) {
    if (needsShaping(a.text)) {
      await prepareFonts(a, a.text);
      return this.drawMixedText(page, a);
    }
    const lines = boxLines(a);
    // the chosen font is missing some of the letters: drawn piece by piece
    if (lines.some((line) => lineRuns(a, line).length > 1)) {
      if (lines.some((line) => lineRuns(a, line).some((run) => !run.face && run.text.trim()))) this.missingLetters(a);
      return this.drawMixedText(page, a);
    }
    const { font, fakeBold, fakeItalic } = await this.font(a);
    const { width, height } = measureText(a);
    const offsets = lineOffsets(a, width);
    const opacity = a.opacity ?? 1;
    const ink = color(a.color);

    if (a.background) {
      const pad = a.size * TEXT_PAD;
      const [x, y] = frameToUser(a, -pad, height + pad);
      page.drawRectangle({ x, y, width: width + pad * 2, height: height + pad * 2, color: color(a.background), opacity, rotate: degrees(a.angle) });
    }

    // Bold a face doesn't have is imitated the usual way, by outlining the
    // letters as well as filling them; italic by slanting them 12°.
    if (fakeBold) {
      page.pushOperators(
        pushGraphicsState(),
        setTextRenderingMode(TextRenderingMode.FillAndOutline),
        setLineWidth(a.size * 0.035),
        setStrokingRgbColor(ink.red, ink.green, ink.blue),
      );
    }
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]) continue;
      const baseline = i * a.size * LINE_HEIGHT + a.size * BASELINE;
      const [x, y] = frameToUser(a, offsets[i], baseline);
      page.drawText(lines[i], {
        x, y, size: a.size, font, color: ink, opacity,
        rotate: degrees(a.angle),
        xSkew: degrees(fakeItalic ? 12 : 0),
      });
    }
    if (fakeBold) page.pushOperators(popGraphicsState());

    if (a.underline) {
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i]) continue;
        const under = i * a.size * LINE_HEIGHT + a.size * (BASELINE + UNDERLINE_OFFSET + UNDERLINE_THICKNESS / 2);
        const lw = lineWidth(a, lines[i], a.size);
        const [x1, y1] = frameToUser(a, offsets[i], under);
        const [x2, y2] = frameToUser(a, offsets[i] + lw, under);
        page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: Math.max(0.5, a.size * UNDERLINE_THICKNESS), color: ink, opacity });
      }
    }
  }

  async draw(page: PDFPage, a: Annot) {
    switch (a.type) {
      case 'ink':
        // all of a mark's strokes go in one run of drawing commands
        if (a.opacity >= 1) {
          page.pushOperators(inkOperators(inkStrokes(a), color(a.color), a.width));
          break;
        }
        // see-through ink needs a graphics state, which pdf-lib's path
        // drawing sets up for us (and keeps one width, as on screen)
        for (const stroke of inkStrokes(a)) {
          page.drawSvgPath(strokePath(stroke.points), {
            x: 0,
            y: 0,
            borderColor: color(a.color),
            borderWidth: a.width,
            borderOpacity: a.opacity,
            borderLineCap: LineCapStyle.Round,
          });
        }
        break;
      case 'line':
        page.drawLine({
          start: { x: a.x1, y: a.y1 },
          end: { x: a.x2, y: a.y2 },
          thickness: a.width,
          color: color(a.color),
          lineCap: LineCapStyle.Round,
        });
        break;
      case 'arrow': {
        const head = arrowHead(a);
        page.drawLine({
          start: { x: a.x1, y: a.y1 },
          end: { x: head.neck[0], y: head.neck[1] },
          thickness: a.width,
          color: color(a.color),
          lineCap: LineCapStyle.Round,
        });
        const [t, l, r] = [head.tip, head.left, head.right];
        page.drawSvgPath(`M ${t[0]} ${-t[1]} L ${l[0]} ${-l[1]} L ${r[0]} ${-r[1]} Z`, { x: 0, y: 0, color: color(a.color) });
        break;
      }
      case 'rect':
        page.drawRectangle({
          x: a.x, y: a.y, width: a.w, height: a.h,
          color: a.fill ? color(a.fill) : undefined,
          borderColor: a.width > 0 ? color(a.color) : undefined,
          borderWidth: a.width,
        });
        break;
      case 'ellipse':
        page.drawEllipse({
          x: a.x + a.w / 2, y: a.y + a.h / 2, xScale: a.w / 2, yScale: a.h / 2,
          color: a.fill ? color(a.fill) : undefined,
          borderColor: a.width > 0 ? color(a.color) : undefined,
          borderWidth: a.width,
        });
        break;
      case 'cloud': {
        const pts = cloudPath(a, a.bump);
        for (let i = 0; i < pts.length; i++) {
          const from = pts[i], to = pts[(i + 1) % pts.length];
          page.drawLine({ start: { x: from[0], y: from[1] }, end: { x: to[0], y: to[1] }, thickness: a.width, color: color(a.color) });
        }
        break;
      }
      case 'poly': {
        const pts = a.points;
        const last = a.closed ? pts.length : pts.length - 1;
        for (let i = 0; i < last; i++) {
          const from = pts[i], to = pts[(i + 1) % pts.length];
          page.drawLine({ start: { x: from[0], y: from[1] }, end: { x: to[0], y: to[1] }, thickness: a.width, color: color(a.color) });
        }
        break;
      }
      case 'callout': {
        const b = textBounds(a);
        const [ex, ey] = nearestCorner(b, a.tip);
        page.drawLine({ start: { x: ex, y: ey }, end: { x: a.tip[0], y: a.tip[1] }, thickness: 1, color: color(a.color) });
        await this.drawText(page, a);
        break;
      }
      case 'highlight':
        page.drawRectangle({ x: a.x, y: a.y, width: a.w, height: a.h, color: color(a.color), blendMode: BlendMode.Multiply });
        break;
      case 'markup':
        for (const l of a.lines) {
          if (a.kind === 'highlight') {
            page.drawRectangle({ x: l.x, y: l.y, width: l.w, height: l.h, color: color(a.color), blendMode: BlendMode.Multiply });
            continue;
          }
          const s = markupPath(l, a.kind, a.angle);
          for (let i = 1; i < s.points.length; i++) {
            page.drawLine({ start: { x: s.points[i - 1][0], y: s.points[i - 1][1] }, end: { x: s.points[i][0], y: s.points[i][1] }, thickness: s.width, color: color(a.color) });
          }
        }
        break;
      case 'whiteout':
      case 'redact':
        // the invisible box the Edit object tool adds for a deleted object:
        // the redaction pass removes it from the file; nothing is painted
        if (a.type === 'redact' && a.objectDelete) break;
        page.drawRectangle({
          x: a.x, y: a.y, width: a.w, height: a.h, color: color(a.color),
          ...(a.type === 'whiteout' && a.opacity !== undefined ? { opacity: a.opacity } : {}),
        });
        break;
      case 'replace':
        page.drawRectangle({ x: a.cover.x, y: a.cover.y, width: a.cover.w, height: a.cover.h, color: color(a.cover.color) });
        await this.drawText(page, a);
        break;
      case 'text':
        await this.drawText(page, a);
        break;
      case 'stamp':
        await this.drawStamp(page, a);
        break;
      case 'note':
      case 'field':
        // real PDF annotations and form fields, added separately
        break;
      case 'image': {
        // a picture the file itself drew is moved, not drawn again here
        if (a.native) break;
        const image = await this.image(a.asset);
        if (!image) break;
        const { lw, lh } = imageLocalSize(a);
        // pdf-lib rotates around the image's own bottom-left corner, so work
        // out where that corner lands once the picture is turned in its box
        const [dx, dy] = rotateVec(-lw / 2, -lh / 2, a.angle);
        page.drawImage(image, {
          x: a.x + a.w / 2 + dx,
          y: a.y + a.h / 2 + dy,
          width: lw,
          height: lh,
          rotate: degrees(a.angle),
        });
        break;
      }
    }
  }
}

/** A real redaction, not the box Edit object leaves over something it deleted. */
function redacts(a: Annot): boolean {
  return a.type === 'redact' && !a.objectDelete;
}

function redactionJobs(doc: EditorDoc, pages: readonly PageRef[]): Map<string, RedactJob[]> {
  const bySource = new Map<string, RedactJob[]>();
  for (const page of pages) {
    const annots = doc.annots(page.id);
    const box = (b: Box) => ({ x0: b.x, y0: b.y, x1: b.x + b.w, y1: b.y + b.h });
    // A redaction box takes out everything it touches, with the comments,
    // links and form fields over it.
    const rects = annots.filter(redacts).map((a) => box(a as Box));
    // Edited words, and words or a shape deleted with Edit object, leave the
    // page's drawing only. A link or a form field over them isn't part of what
    // was changed, so it stays (issue #68).
    const editRects = annots
      .flatMap((a) => (a.type === 'replace' ? [a.cover] : a.type === 'redact' && a.objectDelete && !picturesOnly(a) ? [a] : []))
      .map(box);
    // A box round a deleted or replaced picture takes the picture out and
    // nothing else: the words it was drawn over stay.
    const pictureRects = annots.filter(picturesOnly).map((a) => box(a as Box));
    // pictures the file drew, which the save moves instead of drawing again
    const placements = placementsOn(annots);
    if (!rects.length && !editRects.length && !pictureRects.length && !placements.length) continue;
    const jobs = bySource.get(page.src) ?? [];
    jobs.push({ page: page.index, rects, editRects, pictureRects, placements, dropOwnMarks: doc.hasAdoptedMarks(page.id) });
    bySource.set(page.src, jobs);
  }
  return bySource;
}

async function fillForms(out: PDFDocument, doc: EditorDoc, writer: Writer) {
  const entries = Object.entries(doc.forms);
  if (!entries.length) return;
  const form = out.getForm();
  // A "hybrid" form carries the same fields twice: as ordinary fields and as
  // an XFA copy. Readers that prefer XFA (Acrobat, government portals) would
  // show the XFA copy's old answers, not the ones typed here, so the XFA copy
  // goes and the ordinary fields, which hold the new answers, are what's read.
  form.acroForm.dict.delete(PDFName.of('XFA'));

  for (const [name, value] of entries) {
    let field;
    try {
      field = form.getField(name);
    } catch {
      writer.warnings.add(t('Couldn’t find form field “{name}” in the file, so its value wasn’t saved.', { name }));
      continue;
    }
    try {
      if (field instanceof PDFTextField) {
        const text = String(value);
        const max = field.getMaxLength();
        field.setText(max !== undefined ? text.slice(0, max) : text);
      } else if (field instanceof PDFCheckBox) {
        if (value) field.check();
        else field.uncheck();
      } else if (field instanceof PDFRadioGroup) {
        if (typeof value === 'string' && field.getOptions().includes(value)) field.select(value);
      } else if (field instanceof PDFDropdown || field instanceof PDFOptionList) {
        readableOptions(field);
        if (typeof value === 'string' && value) field.select(value);
        else field.clear();
      }
    } catch (err) {
      writer.warnings.add(t('Form field “{name}” couldn’t be filled: {message}', { name, message: (err as Error).message }));
    }
  }

  try {
    form.updateFieldAppearances();
  } catch {
    // Helvetica can't draw some characters; fall back to a Unicode font
    form.updateFieldAppearances(await writer.unicodeFont());
  }
}

/**
 * List choices pdf-lib would misread (UTF-8 ones from PDF 2.0, or hex with
 * spaces) are written again as UTF-16, just as valid and readable by older
 * apps, so pdf-lib sees the same words the person picked from, and the pick
 * is saved.
 */
function readableOptions(field: PDFDropdown | PDFOptionList) {
  const opt = field.acroField.dict.lookupMaybe(PDFName.of('Opt'), PDFArray);
  if (!opt) return;
  const fix = (list: PDFArray) => {
    for (let i = 0; i < list.size(); i++) {
      const item = list.lookup(i);
      if (item instanceof PDFArray) fix(item);
      else {
        if (needsRewrite(strings, item)) list.set(i, PDFHexString.fromText(pdfText(strings, item) ?? ''));
      }
    }
  };
  fix(opt);
}

/** Draws rotation, crop and marks onto one output page. */
async function decoratePage(page: PDFPage, ref: PageRef, doc: EditorDoc, writer: Writer) {
  page.setRotation(degrees(doc.displayRotation(ref)));
  if (ref.crop) {
    page.setCropBox(ref.crop.x, ref.crop.y, ref.crop.w, ref.crop.h);
    // trim boxes beyond the crop would make some viewers show the old edges
    for (const key of ['TrimBox', 'BleedBox', 'ArtBox']) page.node.delete(PDFName.of(key));
  }
  const annots = doc.annots(ref.id);
  // the marks drawn last time, read back in when the file was opened, make
  // way for the marks as they are now (own-marks.ts)
  clearOwnMarks(page, doc.hasAdoptedMarks(ref.id));
  newDrawing(page);

  // redaction boxes are part of the page for good
  for (const a of annots) if (a.type === 'redact') await writer.draw(page, a);
  newDrawing(page);

  // everything else is drawn in streams of its own and described, so it can be edited when the file is opened again
  const before = contentsNow(page);
  const kept = marksClearOfRedactions(annots).filter(keptAsMark);
  const decor = decorTexts(doc, ref);
  // highlights first so later marks sit on top of them, like on screen
  for (const a of kept) if (tints(a)) await writer.draw(page, a);
  // then watermark, page numbers, header and footer, under everything else
  for (const t of decor) await writer.draw(page, t);
  for (const a of kept) if (!tints(a)) await writer.draw(page, a);
  if (kept.length || decor.length) {
    const pictures = new Map<string, PDFRef>();
    for (const a of kept) {
      if (a.type !== 'image') continue;
      const image = await writer.image(a.asset);
      if (image) pictures.set(a.asset, image.ref);
    }
    describeMarks(page, before, kept, decor.length ? doc.decor : null, pictures);
    writer.markedPages++;
  }
  newDrawing(page);

  replaceNotes(page, notesClearOfRedactions(annots), doc.hasAdoptedNotes(ref.id));
  removeFromPage(page, doc.deletedOthersOn(ref.id));
}

/**
 * Marks with a redaction box over them are left out of the saved file: the
 * box hides them on screen, and whatever's under a redaction mustn't be in
 * the file at all (as text to copy, or in the marks kept for editing). Marks
 * placed on top of a box after it are drawn over it, as on screen.
 */
function marksClearOfRedactions(annots: readonly Annot[]): Annot[] {
  const boxes = annots.map((a, i) => (redacts(a) ? { i, b: a as Box } : null)).filter((x): x is { i: number; b: Box } => !!x);
  if (!boxes.length) return [...annots];
  const touches = (a: Box, b: Box) => a.x <= b.x + b.w && a.x + a.w >= b.x && a.y <= b.y + b.h && a.y + a.h >= b.y;
  return annots.filter((a, i) => a.type === 'redact' || !boxes.some((r) => r.i > i && touches(annotBounds(a), r.b)));
}

/**
 * Comments that touch a redaction box are left out of the saved file, with
 * any replies to them, since their text is usually about what's under the
 * box. The core does the same for the comments it finds in the file itself.
 */
function notesClearOfRedactions(annots: readonly Annot[]): NoteAnnot[] {
  const notes = annots.filter((a): a is NoteAnnot => a.type === 'note');
  const boxes = annots.flatMap((a) => (redacts(a) ? [a as Box] : []));
  if (!boxes.length) return notes;
  const touches = (n: NoteAnnot) => boxes.some((b) => n.x <= b.x + b.w && n.x + n.w >= b.x && n.y <= b.y + b.h && n.y + n.h >= b.y);
  const dropped = new Set(notes.filter(touches));
  // replies, and replies to those
  for (let grew = true; grew;) {
    grew = false;
    const gone = new Set([...dropped].map((n) => n.fileRef).filter(Boolean));
    for (const n of notes) {
      if (!dropped.has(n) && n.replyTo && gone.has(n.replyTo)) {
        dropped.add(n);
        grew = true;
      }
    }
  }
  return notes.filter((n) => !dropped.has(n));
}

const hexColour = (hex: string) => {
  const c = color(hex);
  return [c.red, c.green, c.blue];
};

/**
 * Sticky notes become standard PDF comments, which every reader shows. The
 * file's own comments were read in when it was opened (and may have been
 * edited or deleted since), so the old ones are taken out first, but only on
 * pages where that happened. If the scan hadn't finished before the first
 * edit, or couldn't read a page, the file's comments are the only copy.
 */
function replaceNotes(page: PDFPage, notes: NoteAnnot[], adopted: boolean) {
  const ctx = page.doc.context;
  const list = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  if (list && adopted) {
    const subtype = (d: PDFDict | undefined) => d?.lookupMaybe(PDFName.of('Subtype'), PDFName)?.asString();
    for (let i = list.size() - 1; i >= 0; i--) {
      const annot = list.lookupMaybe(i, PDFDict);
      const kind = subtype(annot);
      const parent = annot?.lookupMaybe(PDFName.of('Parent'), PDFDict);
      if (kind === '/Text' || (kind === '/Popup' && subtype(parent) === '/Text')) list.remove(i);
    }
  }
  for (const n of notes) {
    const when = PDFString.fromDate(new Date(n.created));
    const dict = ctx.obj({
      Type: 'Annot',
      Subtype: 'Text',
      Rect: [n.x, n.y, n.x + n.w, n.y + n.h],
      Contents: PDFHexString.fromText(n.text),
      T: PDFHexString.fromText(n.author || 'InkLeaf PDF'),
      C: hexColour(n.color),
      Name: 'Comment',
      F: 4 | 16 | 8, // print, no zoom, no rotate: an icon that stays icon-sized
      Open: false,
    });
    dict.set(PDFName.of('M'), when);
    dict.set(PDFName.of('CreationDate'), when);
    page.node.addAnnot(ctx.register(dict));
  }
}

/** Form fields designed in Inkleaf become real, fillable AcroForm fields. */
async function createFields(out: PDFDocument, pages: readonly PageRef[], doc: EditorDoc, writer: Writer) {
  const wanted = pages.map((ref, i) => ({ i, fields: doc.annots(ref.id).filter((a): a is FieldAnnot => a.type === 'field') }))
    .filter((p) => p.fields.length);
  if (!wanted.length) return;
  const form = out.getForm();
  const taken = new Set(form.getFields().map((f) => f.getName()));
  const font = await writer.standard(StandardFonts.Helvetica);
  for (const { i, fields } of wanted) {
    const page = out.getPage(i);
    for (const f of fields) {
      let name = (f.name.trim() || 'Field').replace(/\./g, ' ');
      if (taken.has(name)) {
        let n = 2;
        while (taken.has(`${name} ${n}`)) n++;
        writer.warnings.add(t('Two form fields were both called “{name}”, so one was saved as “{name} {n}”.', { name, n }));
        name = `${name} ${n}`;
      }
      taken.add(name);
      const place = {
        x: f.x, y: f.y, width: f.w, height: f.h, font,
        rotate: degrees(f.angle),
        borderColor: rgb(0.55, 0.6, 0.58), borderWidth: 1,
        backgroundColor: rgb(1, 1, 1),
      };
      try {
        if (f.kind === 'checkbox') {
          const box = form.createCheckBox(name);
          box.addToPage(page, { ...place, font: undefined } as never);
          if (f.required) box.enableRequired();
        } else if (f.kind === 'dropdown') {
          const drop = form.createDropdown(name);
          const options = f.options.map((o) => o.trim()).filter(Boolean);
          if (options.length) drop.addOptions(options);
          drop.addToPage(page, place);
          if (f.required) drop.enableRequired();
        } else {
          const text = form.createTextField(name);
          if (f.kind === 'multiline') text.enableMultiline();
          text.addToPage(page, place);
          if (f.required) text.enableRequired();
        }
      } catch (err) {
        writer.warnings.add(t('Form field “{name}” couldn’t be added: {message}', { name, message: (err as Error).message }));
      }
    }
  }
  form.updateFieldAppearances(font);
}

/** Writes Inkleaf-edited bookmarks, replacing the file's own; each opens at its page, as far down it as it did. */
function writeOutline(out: PDFDocument, items: readonly OutlineItem[], pageRefs: Map<string, PDFRef>, doc: EditorDoc) {
  const ctx = out.context;
  const usable = (list: readonly OutlineItem[]): OutlineItem[] =>
    list.map((it) => ({ ...it, children: usable(it.children) })).filter((it) => (it.pageId && pageRefs.has(it.pageId)) || it.children.length);
  const top = usable(items);
  if (!top.length) {
    out.catalog.delete(PDFName.of('Outlines'));
    return;
  }
  const rootRef = ctx.nextRef();
  /** Writes one level; returns the count of visible descendants. */
  const level = (list: OutlineItem[], parent: PDFRef): { first: PDFRef; last: PDFRef; count: number } => {
    const refs = list.map(() => ctx.nextRef());
    let count = list.length;
    list.forEach((it, i) => {
      const dict = ctx.obj({ Title: PDFHexString.fromText(it.title), Parent: parent });
      if (i > 0) dict.set(PDFName.of('Prev'), refs[i - 1]);
      if (i < list.length - 1) dict.set(PDFName.of('Next'), refs[i + 1]);
      const target = it.pageId ? pageRefs.get(it.pageId) : undefined;
      const page = it.pageId ? doc.page(it.pageId) : undefined;
      const spot = page && it.down ? spotOnPage(doc.viewBox(page), doc.displayRotation(page), it.down) : { left: null, top: null };
      if (target) dict.set(PDFName.of('Dest'), ctx.obj([target, 'XYZ', spot.left, spot.top, null]));
      if (it.children.length) {
        const kids = level(it.children, refs[i]);
        dict.set(PDFName.of('First'), kids.first);
        dict.set(PDFName.of('Last'), kids.last);
        dict.set(PDFName.of('Count'), ctx.obj(kids.count));
        count += kids.count;
      }
      ctx.assign(refs[i], dict);
    });
    return { first: refs[0], last: refs[refs.length - 1], count };
  };
  const { first, last, count } = level(top, rootRef);
  ctx.assign(rootRef, ctx.obj({ Type: 'Outlines', First: first, Last: last, Count: count }));
  out.catalog.set(PDFName.of('Outlines'), rootRef);
}

/** Fields, bookmarks and links: things that need the finished page list of an output. */
async function finishPages(out: PDFDocument, pages: readonly PageRef[], doc: EditorDoc, writer: Writer) {
  await createFields(out, pages, doc, writer);
  flagMarks(out, writer.markedPages > 0);
  const refs = new Map(pages.map((p, i) => [p.id, out.getPage(i).ref] as const));
  if (doc.outline) writeOutline(out, doc.outline, refs, doc);
  writePageLinks(out, pages, doc, refs, writer);
}

/**
 * Writes the links, per page, against this output's own page list. A link
 * whose page is not in this output (Extract, Split) is left out: a reference
 * to a page that was dropped would keep that page, and its text, in the file.
 */
function writePageLinks(out: PDFDocument, pages: readonly PageRef[], doc: EditorDoc, refs: Map<string, PDFRef>, writer: Writer) {
  // a link the file already has, untouched, is left exactly as the file has it;
  // one that changed is written again, so it goes in as ours (no fileRef)
  const links = pages.map((p) => doc.annots(p.id)
    .filter(isLink)
    .filter((a) => doc.linkNeedsWriting(p.id, a))
    .map((a) => ({ ...a, fileRef: undefined })));
  const gone = pages.map((p) => doc.deletedLinksOn(p.id));
  if (!links.some((list) => list.length) && !gone.some((list) => list.length)) return;

  const spots: LinkSpots = (target) => {
    if (target.kind === 'url' || target.kind === 'email') return null;
    const pageId = target.pageId;
    if (!pageId) return null;
    const ref = refs.get(pageId);
    const page = doc.page(pageId);
    if (!ref || !page) return null;
    const spot = spotOnPage(doc.viewBox(page), doc.displayRotation(page), target.down ?? 0);
    return { ref, left: spot.left, top: spot.top };
  };

  const result = writeLinks(out, pages.map((p, i) => ({
    page: out.getPage(i),
    links: links[i],
    present: doc.annots(p.id).filter(isLink).map((a) => a.id),
    adopted: doc.hasAdoptedLinks(p.id),
    gone: gone[i].map((a) => ({ x: a.x, y: a.y, w: a.w, h: a.h })),
  })), spots, namedDestinations(out));

  if (result.dropped.length) {
    writer.warnings.add(t('{count, plural, one {A link} other {# links}} pointed at a page that isn’t in this file, so {count, plural, one {it was} other {they were}} left out.', { count: result.dropped.length }));
  }
}

/** zlib-compresses bytes with the browser's native (C++) deflate. */
async function nativeDeflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * pdf-lib compresses the page content it creates with a JavaScript deflate,
 * which was the slowest part of saving. Swap those streams for natively
 * compressed copies first; the PDF ends up the same, just sooner.
 */
async function compressNewContent(out: PDFDocument) {
  const jobs = out.context
    .enumerateIndirectObjects()
    .filter(([, obj]) => obj instanceof PDFContentStream)
    .map(async ([ref, obj]) => {
      const stream = obj as PDFContentStream;
      const compressed = await nativeDeflate(stream.getUnencodedContents());
      const dict = stream.dict.clone(out.context);
      dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
      dict.delete(PDFName.of('Length'));
      out.context.assign(ref, PDFRawStream.of(dict, compressed));
    });
  await Promise.all(jobs);
}

/** The PDF version a file says it is, from its first line ("%PDF-2.0"). */
function versionOf(bytes: Uint8Array): [number, number] | null {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  const m = /%PDF-(\d)\.(\d)/.exec(head);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** The version each output file should say it is, when that's newer than 1.7. */
const versionFor = new WeakMap<PDFDocument, [number, number]>();

/**
 * pdf-lib writes every file as PDF 1.7. A PDF 2.0 file has to stay 2.0, or
 * readers stop trusting what's new in it, so the saved copy keeps the
 * newest version among the files its pages came from (never older than 1.7).
 */
function keepVersion(out: PDFDocument, sources: Uint8Array[]) {
  let best: [number, number] = [1, 7];
  for (const bytes of sources) {
    const v = versionOf(bytes);
    if (v && (v[0] > best[0] || (v[0] === best[0] && v[1] > best[1]))) best = v;
  }
  if (best[0] !== 1 || best[1] !== 7) versionFor.set(out, best);
}

/** Puts the version into the "%PDF-1.7" line pdf-lib wrote: same length, so nothing else moves. */
function stampVersion(bytes: Uint8Array, [major, minor]: [number, number]) {
  const line = new TextDecoder('latin1').decode(bytes.subarray(0, 8));
  if (line !== '%PDF-1.7' || major > 9 || minor > 9) return;
  bytes[5] = 0x30 + major;
  bytes[7] = 0x30 + minor;
}

export interface ExportOptions {
  /**
   * When pages were dropped, a final clean-up pass removes their content from
   * the file. If that pass fails, the default is to carry on with the
   * un-cleaned bytes, which still hold the deleted pages' text. Set this to
   * throw instead. Use it wherever the result becomes a file the user keeps or
   * sends to someone (save, share, protect); leave it off for output that is
   * only read or printed, or kept as a private recovery copy.
   * Known limit: tolerant exports (print, AI tools, recovery copies) can keep
   * orphaned content if clean-up fails, and a tolerant export later opened as
   * a document (e.g. the AI translated copy) won't be cleaned on its next save
   * because its page order is unchanged.
   */
  requireCleanUp?: boolean;
}

async function finish(out: PDFDocument, writer: Writer, warnings: string[], needsCleanUp: boolean, options: ExportOptions): Promise<ExportResult> {
  if (typeof CompressionStream !== 'undefined') await compressNewContent(out);
  out.setProducer('InkLeaf PDF');
  out.setModificationDate(new Date());
  const saved = await out.save({ useObjectStreams: true, updateFieldAppearances: false, objectsPerTick: PDF_LIB_STEP });
  const version = versionFor.get(out);
  if (version) stampVersion(saved, version);
  let bytes: Uint8Array = saved;
  // Only needed when pages were dropped: their content would otherwise linger
  // unreferenced in the file. It's a full re-parse, so skip it when we can.
  if (needsCleanUp) {
    try {
      bytes = await core.finalize(saved);
    } catch (err) {
      console.warn('finalize failed', err);
      // The un-cleaned file still holds the deleted pages' content, so a file
      // that's kept or sent on must not be made from it.
      if (options.requireCleanUp) throw new Error(t('Couldn’t remove the deleted pages’ content, so nothing was saved or sent. Try again.'));
    }
  }
  return { bytes, warnings: [...new Set([...warnings, ...writer.warnings])] };
}

/**
 * Builds a PDF from the current state of `doc`. Pass `pageIds` to export
 * only some pages (for Extract), in document order.
 */
export async function exportPdf(doc: EditorDoc, pageIds?: string[], options: ExportOptions = {}): Promise<ExportResult> {
  const [result] = await exportBatch(doc, [pageIds ?? null], options);
  return result;
}

/**
 * Builds several PDFs at once (for Split). The source files are read and
 * redacted once for the whole batch rather than once per output file.
 * A null group means the whole document.
 */
export async function exportBatch(doc: EditorDoc, groups: (string[] | null)[], options: ExportOptions = {}): Promise<ExportResult[]> {
  // An XFA form is saved by pdf.js, with what was typed into it written into
  // the form's own data, so it stays an XFA form (xfa.ts)
  const xfa = xfaOf(doc);
  if (xfa) {
    if (groups.some((g) => g)) throw new Error(t('Pages can’t be taken out of an XFA form. Use File › Save as a Regular PDF first, then work on that copy.'));
    if (xfaUnsaveable(doc)) throw new Error(t('Comments, drawings and page changes can’t be kept in an XFA form. Use File › Save as a Regular PDF to keep them.'));
    const bytes = await saveXfa(xfa, doc.xfaSaveBase ?? doc.sources.get(doc.mainSource)!.bytes);
    return groups.map(() => ({ bytes, warnings: [] }));
  }
  await loadFontMetrics();
  const groupPages = groups.map((ids) => {
    const wanted = ids ? new Set(ids) : null;
    const pages = doc.pages.filter((p) => !wanted || wanted.has(p.id));
    if (!pages.length) throw new Error(t('There are no pages to save.'));
    return pages;
  });

  // 1. Strip redacted and replaced text out of the source files first, while
  //    page numbers still refer to the originals.
  const warnings: string[] = [];
  const everyPage = [...new Set(groupPages.flat())];
  const sourceBytes = new Map<string, Uint8Array>();
  for (const [srcId, jobs] of redactionJobs(doc, everyPage)) {
    const { pdf, report } = await core.redact(doc.sources.get(srcId)!.bytes, jobs);
    sourceBytes.set(srcId, pdf);
    warnings.push(...report.warnings);
  }
  const bytesFor = (srcId: string) => sourceBytes.get(srcId) ?? doc.sources.get(srcId)!.bytes;

  const results: ExportResult[] = [];
  const parsed = new Map<string, Promise<PDFDocument>>();
  let formsWriter: Writer | null = null;

  /** Each source parsed once per batch; the main one gets its forms filled. */
  const source = (srcId: string) => {
    let pending = parsed.get(srcId);
    if (!pending) {
      pending = PDFDocument.load(bytesFor(srcId), { updateMetadata: false, parseSpeed: PDF_LIB_STEP }).then(async (pdf) => {
        if (srcId === doc.mainSource) {
          pdf.registerFontkit(fontkit);
          formsWriter = new Writer(pdf, doc);
          await fillForms(pdf, doc, formsWriter);
        }
        return pdf;
      });
      parsed.set(srcId, pending);
    }
    return pending;
  };

  for (const pages of groupPages) {
    const isWhole = pages.length === doc.pages.length;

    if (isWhole) {
      // 2a. The whole document: keep the main file as the base so its forms,
      //     bookmarks and metadata survive.
      const out = await PDFDocument.load(bytesFor(doc.mainSource), { updateMetadata: false, parseSpeed: PDF_LIB_STEP });
      out.registerFontkit(fontkit);
      const writer = new Writer(out, doc);
      await fillForms(out, doc, writer);

      const mainPages = out.getPages();
      const copied = new Map<string, Map<number, PDFPage>>();
      for (const srcId of new Set(pages.map((p) => p.src))) {
        if (srcId === doc.mainSource) continue;
        const indices = [...new Set(pages.filter((p) => p.src === srcId).map((p) => p.index))];
        const result = await out.copyPages(await source(srcId), indices);
        copied.set(srcId, new Map(indices.map((index, i) => [index, result[i]])));
      }
      const targets = pages.map((p) =>
        p.src === doc.mainSource ? mainPages[p.index] : copied.get(p.src)!.get(p.index)!,
      );

      const unchanged = targets.length === mainPages.length && targets.every((t, i) => t === mainPages[i]);
      if (!unchanged) {
        // Append everything in the new order, then drop the original run from
        // the front. Pages that weren't re-added fall out of the page tree,
        // and the clean-up pass removes their content from the file.
        const originalCount = out.getPageCount();
        for (const page of targets) out.addPage(page);
        for (let i = 0; i < originalCount; i++) out.removePage(0);
      }
      for (let i = 0; i < pages.length; i++) await decoratePage(out.getPage(i), pages[i], doc, writer);
      await finishPages(out, pages, doc, writer);
      keepVersion(out, [...new Set(pages.map((p) => p.src))].map(bytesFor));
      results.push(await finish(out, writer, warnings, !unchanged, options));
      continue;
    }

    // 2b. Some pages: start a fresh file and copy just those in. A copied page
    //     can still drag others along (a link, a comment or a form field
    //     pointing at them), so this gets the clean-up pass too.
    const out = await PDFDocument.create();
    out.registerFontkit(fontkit);
    const writer = new Writer(out, doc);
    const copiedPages: PDFPage[] = new Array(pages.length);
    for (const srcId of new Set(pages.map((p) => p.src))) {
      const positions = pages.map((p, i) => (p.src === srcId ? i : -1)).filter((i) => i >= 0);
      const result = await out.copyPages(await source(srcId), positions.map((i) => pages[i].index));
      positions.forEach((pos, k) => (copiedPages[pos] = result[k]));
    }
    for (const page of copiedPages) out.addPage(page);
    for (let i = 0; i < pages.length; i++) await decoratePage(out.getPage(i), pages[i], doc, writer);
    await finishPages(out, pages, doc, writer);
    keepVersion(out, [...new Set(pages.map((p) => p.src))].map(bytesFor));
    const result = await finish(out, writer, warnings, true, options);
    if (formsWriter) result.warnings = [...new Set([...result.warnings, ...(formsWriter as Writer).warnings])];
    results.push(result);
  }
  return results;
}
