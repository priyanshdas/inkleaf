// SPDX-License-Identifier: GPL-3.0-or-later
// The display copy of a page whose own picture has been moved.
//
// Moving a picture the file drew is a mark (types.ts ImageAnnot.native), and
// the file only changes on save (exporter.ts). On screen that would leave the
// picture where the file has it, with a cut-out copy of it following the
// pointer. While the drag is live the page is simply drawn again without the
// picture (viewer.setHidden), which costs a raster. Once the drag ends, the
// same core pass the save runs is applied to the page's source and the result
// is shown in place of the original: the picture is then really drawn where it
// was dropped, at full quality.
//
// Nothing here is undoable or needs to be: undo only ever puts marks back, and
// the display catches up with them like it catches up with any other change.
// The file is never touched.
//
// Marks InkLeaf saved earlier need the same thing. They are drawn in the file
// and drawn again live once they've been read back in, so the copy leaves the
// file's drawing of them out. Without that a see-through mark shows darker
// than it is, and a mark that's moved leaves its old self behind (issue #68).

import { core } from './core';
import type { EditorDoc } from './document';
import { loadPdf } from './pdf';
import { placementSignature, sourcePlacements } from './placement';

/** Quiet time after the last change before a display copy is made. */
const DELAY = 180;

export interface ProjectionHost {
  doc(): EditorDoc | null;
  /** A gesture is under way; its display copy waits for it to finish. */
  busy(): boolean;
  /** A source's display copy was installed or dropped, so its pages have to be drawn again. */
  changed(srcId: string): void;
}

export class Projections {
  private timer = 0;
  private running = false;
  private again = false;

  constructor(private host: ProjectionHost) {}

  /**
   * Called after every change to the document in front: brings its copies up to
   * date. `now` skips the quiet time, for a change that the user is waiting on.
   */
  schedule(now = false) {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.run(), now ? 0 : DELAY);
  }

  /** The document in front is gone: drop what was queued for it. */
  forget() {
    clearTimeout(this.timer);
    this.timer = 0;
  }

  private async run() {
    const doc = this.host.doc();
    if (!doc) return;
    if (this.host.busy()) {
      this.schedule();
      return;
    }
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      // An XFA form is saved through pdf.js and its pages are laid out as HTML
      // over the page; there is no content stream here to draw a picture from.
      const xfa = doc.xfaSaveBase !== null;
      for (const srcId of [...doc.sources.keys()]) {
        const key = xfa ? '' : placementSignature(doc, srcId);
        if (key === doc.projectionKey(srcId)) continue;
        if (!key) {
          if (doc.clearProjection(srcId)) this.host.changed(srcId);
          continue;
        }
        const source = doc.sources.get(srcId);
        if (!source) continue;
        const jobs = sourcePlacements(doc, srcId);
        let bytes: Uint8Array;
        try {
          ({ pdf: bytes } = await core.redact(source.bytes, jobs));
        } catch {
          // the save is where a refusal belongs; on screen the page stays as
          // it is, with the cut-out copy over it
          continue;
        }
        if (this.host.doc() !== doc || this.host.busy()) {
          this.again = true;
          return;
        }
        const pdf = await loadPdf(bytes);
        if (this.host.doc() !== doc) {
          pdf.loadingTask.destroy();
          return;
        }
        if (doc.setProjection(srcId, key, pdf)) this.host.changed(srcId);
        else pdf.loadingTask.destroy();
      }
    } finally {
      this.running = false;
      if (this.again) {
        this.again = false;
        this.schedule();
      }
    }
  }
}
