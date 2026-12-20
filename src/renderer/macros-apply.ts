// SPDX-License-Identifier: GPL-3.0-or-later
// Applying one batch step to an open document. A step sets the same things
// the tool sets when you use it on one file (the watermark and page numbers
// drawn when it's saved, a rotation, a crop), so a step behaves the same in a
// batch as it does by hand. Brought over from ASDW22A's fork of InkLeaf.

import type { EditorDoc } from './document';
import type { MacroStep } from './macros';
import type { Decor } from './types';

/** Applies one step that changes the document. The finishing steps come after the file is written. */
export async function applyDocumentStep(doc: EditorDoc, step: MacroStep): Promise<void> {
  const settings = step.settings;
  switch (step.kind) {
    case 'ocr': {
      const { recogniseQuietly } = await import('./ocr');
      const langs = Array.isArray(settings.langs) ? settings.langs.map(String) : ['eng'];
      await recogniseQuietly(doc, langs, settings.which === 'all' ? 'all' : 'scans');
      return;
    }
    case 'decor': {
      // the whole watermark, page numbers, header and footer, as the window left them
      doc.setDecor(settings.decor as Decor);
      return;
    }
    case 'rotate': {
      const angle = Number(settings.angle);
      doc.rotatePages(doc.pages.map((p) => p.id), [90, 180, 270].includes(angle) ? angle : 90);
      return;
    }
    case 'crop': {
      // the same margin off every edge of every page, in points
      const margin = Math.max(0, Number(settings.margin) || 0);
      if (!margin) return;
      for (const ref of doc.pages) {
        const [x0, y0, x1, y1] = doc.sources.get(ref.src)!.pages[ref.index].view;
        const width = x1 - x0 - margin * 2;
        const height = y1 - y0 - margin * 2;
        // a margin bigger than the page leaves it as it is
        if (width < 36 || height < 36) continue;
        doc.setCrop([ref.id], { x: x0 + margin, y: y0 + margin, w: width, h: height });
      }
      return;
    }
    default:
      return;
  }
}
