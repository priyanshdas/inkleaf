// SPDX-License-Identifier: GPL-3.0-or-later
import type { CoreRequest, CoreResponse } from './core-worker';

export interface Inspection {
  encrypted: boolean;
  opensWithoutPassword: boolean;
  pageCount: number;
}

export interface RedactJob {
  page: number;
  rects: { x0: number; y0: number; x1: number; y1: number }[];
  /**
   * Boxes that take the file's own comments, links and form fields out with
   * them, along with the words under them: a redaction box, where what it
   * covers must not survive in the file at all. A text edit's cover is not one
   * of these, so the annotations it passes over stay (see redactionJobs in
   * exporter.ts).
   */
  eraseAnnots?: { x0: number; y0: number; x1: number; y1: number }[];
  /**
   * Boxes that take pictures out and leave the rest of the page alone: a
   * deleted or replaced picture. Words under such a box stay in the file.
   */
  pictureRects?: { x0: number; y0: number; x1: number; y1: number }[];
  /**
   * Pictures to draw somewhere else, with their own bytes left alone: `box` is
   * where one sits now and `matrix` where its unit square should land. Both are
   * in the page's own space (see exporter.ts imagePlacement).
   */
  placements?: { box: [number, number, number, number]; matrix: number[] }[];
  /** The page's InkLeaf marks were read back in and will be drawn again (own-marks.ts). */
  dropOwnMarks?: boolean;
}

export interface RedactReport {
  removedGlyphs: number;
  /** Pictures the save drew somewhere else. */
  placedImages: number;
  pagesChanged: number[];
  warnings: string[];
}

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: (r: CoreResponse) => void }>();

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker('./core-worker.js', { type: 'module' });
    worker.onmessage = (event: MessageEvent<CoreResponse>) => {
      pending.get(event.data.id)?.resolve(event.data);
      pending.delete(event.data.id);
    };
  }
  return worker;
}

function call(op: CoreRequest['op'], pdf: Uint8Array, arg?: string | Uint8Array): Promise<CoreResponse> {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, { resolve });
    // copy so the caller's bytes aren't detached by the transfer
    const copy = pdf.slice();
    const request: CoreRequest = typeof arg === 'string' || arg === undefined ? { id, op, pdf: copy, arg } : { id, op, pdf: copy, argBytes: arg };
    getWorker().postMessage(request, [copy.buffer]);
  });
}

async function expectPdf(response: CoreResponse): Promise<Uint8Array> {
  if (!response.ok || !response.pdf) throw new Error(response.error ?? 'The PDF core returned nothing');
  return response.pdf;
}

export interface SignRequest {
  /** The field's full name: an empty field in the file, or a new one. */
  field: string;
  /** Zero-based page and box (PDF points) for a new visible field; no rect makes it invisible. */
  page?: number;
  rect?: [number, number, number, number] | null;
  /** "D:20261202153000+05'30'" */
  date: string;
  name?: string;
  reason?: string;
  location?: string;
  contact?: string;
  /** Bytes kept for the CMS signature. */
  size: number;
}

export interface SignatureInfo {
  field: string;
  /** False for an empty signature field, waiting to be signed. */
  signed: boolean;
  kind: string;
  subFilter: string;
  byteRange: number[];
  contents: string;
  date: string;
  name: string;
  reason: string;
  location: string;
  page: number | null;
  rect: [number, number, number, number] | null;
  certifies: number | null;
}

export type CompressLevel = 'light' | 'balanced' | 'strong';

export interface CompressReport {
  before: number;
  after: number;
  imagesShrunk: number;
  duplicatesMerged: number;
  streamsDeflated: number;
}

export interface ProtectOptions {
  userPassword: string;
  ownerPassword: string;
  allowPrint: boolean;
  allowCopy: boolean;
  allowEdit: boolean;
}

export const core = {
  async inspect(pdf: Uint8Array): Promise<Inspection> {
    const r = await call('inspect', pdf);
    if (!r.ok) throw new Error(r.error);
    return r.info as Inspection;
  },

  async decrypt(pdf: Uint8Array, password: string): Promise<Uint8Array> {
    return expectPdf(await call('decrypt', pdf, password));
  },

  async redact(pdf: Uint8Array, jobs: RedactJob[]): Promise<{ pdf: Uint8Array; report: RedactReport }> {
    const r = await call('redact', pdf, JSON.stringify(jobs));
    return { pdf: await expectPdf(r), report: r.info as RedactReport };
  },

  async finalize(pdf: Uint8Array): Promise<Uint8Array> {
    return expectPdf(await call('finalize', pdf));
  },

  async compress(pdf: Uint8Array, level: CompressLevel): Promise<{ pdf: Uint8Array; report: CompressReport }> {
    const r = await call('compress', pdf, JSON.stringify(level));
    return { pdf: await expectPdf(r), report: r.info as CompressReport };
  },

  /** Rebuilds a damaged file from whatever objects can be found. */
  async repair(pdf: Uint8Array): Promise<{ pdf: Uint8Array; pages: number }> {
    const r = await call('repair', pdf);
    return { pdf: await expectPdf(r), pages: r.info.pages };
  },

  /** AES-256 encryption. The randomness comes from the browser's CSPRNG. */
  async protect(pdf: Uint8Array, options: ProtectOptions): Promise<Uint8Array> {
    const seed = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
    return expectPdf(await call('protect', pdf, JSON.stringify({ ...options, seed })));
  },

  /** An XFA form's XML parts (template, datasets, config…), in the file's order. */
  async xfaPackets(pdf: Uint8Array): Promise<{ name: string; xml: string }[]> {
    const r = await call('xfa-packets', pdf);
    if (!r.ok) throw new Error(r.error);
    return r.info as { name: string; xml: string }[];
  },

  /**
   * The form with `datasets` (a whole <xfa:datasets> element) as its data,
   * added after the original bytes, encrypted like the rest if the file is.
   */
  async xfaSetData(pdf: Uint8Array, datasets: string): Promise<Uint8Array> {
    return expectPdf(await call('xfa-set-data', pdf, datasets));
  },

  /** The form with some of its packets replaced (template, datasets…), added after the original bytes. */
  async xfaSetPackets(pdf: Uint8Array, packets: { name: string; xml: string }[]): Promise<Uint8Array> {
    return expectPdf(await call('xfa-set-packets', pdf, JSON.stringify(packets)));
  },

  /**
   * The file with a signature added after the original bytes, room left for
   * the CMS signature: it goes, as hex, inside the `<…>` between
   * byteRange[1] and byteRange[2]. `picture` is the box's look, RGBA.
   */
  async signPrepare(pdf: Uint8Array, request: SignRequest, picture?: { width: number; height: number; rgba: Uint8Array }): Promise<{ pdf: Uint8Array; byteRange: [number, number, number, number] }> {
    const json = new TextEncoder().encode(JSON.stringify({ ...request, picture: picture ? [picture.width, picture.height] : null }));
    const wire = new Uint8Array(4 + json.length + (picture?.rgba.length ?? 0));
    new DataView(wire.buffer).setUint32(0, json.length, true);
    wire.set(json, 4);
    if (picture) wire.set(picture.rgba, 4 + json.length);
    const r = await call('sign-prepare', pdf, wire);
    return { pdf: await expectPdf(r), byteRange: r.info.byteRange };
  },

  /** The signatures in a file, as written: what they cover, and the CMS signature itself (hex). */
  async signatures(pdf: Uint8Array): Promise<SignatureInfo[]> {
    const r = await call('signatures', pdf);
    if (!r.ok) throw new Error(r.error);
    return r.info as SignatureInfo[];
  },

  /** The font file embedded for `name` on a page (zero-based), if it's one we can reuse. */
  async fontFile(pdf: Uint8Array, page: number, name: string): Promise<{ data: Uint8Array; kind: string; baseFont: string }> {
    const r = await call('font', pdf, JSON.stringify({ page, name }));
    return { data: await expectPdf(r), kind: r.info.kind, baseFont: r.info.baseFont };
  },
};
