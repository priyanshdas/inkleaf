// SPDX-License-Identifier: GPL-3.0-or-later
// Searching a whole folder of PDFs: point at a folder, type a word, get the
// files that contain it. The reading itself is the same pageText the Find bar
// uses, so a hit found here is found again when the file opens.
//
// The work runs in the PDF worker and yields between files, so the page on
// screen keeps scrolling and typing while a folder is being read.

import { loadPdf, type PDFDocumentProxy, type PDFPageProxy } from './pdf';
import { pageText } from './text-finder';
import { fold, findRanges } from './text-search';

export interface FolderFile {
  path: string;
  name: string;
  size: number;
  mtime: number;
}

export type FileState = 'waiting' | 'reading' | 'found' | 'none' | 'notext' | 'failed';

export interface FileResult {
  file: FolderFile;
  state: FileState;
  /** Hits on each page that has any, in page order. */
  pages: { page: number; hits: number }[];
  hits: number;
  pagesRead: number;
  /** Why it could not be read: a code the panel turns into words (see REASONS). */
  reason?: Reason;
}

/** Why a file could not be read. Kept as codes so the panel can translate them. */
export type Reason = 'password' | 'empty' | 'damaged' | 'locked' | 'moved' | 'unreadable' | 'form';

export interface RunState {
  needle: string;
  done: number;
  total: number;
  hits: number;
  pages: number;
  stopped: boolean;
  finished: boolean;
}

/** What one file's text is kept as, so a second search of the folder is instant. */
interface CachedText {
  pages: string[];
  notext: boolean;
}

/** The stored text of one folder, as it is written to disk (main keeps the file). */
interface StoredIndex {
  version: number;
  folder: string;
  files: Record<string, { size: number; mtime: number; pages: string[] }>;
}

const INDEX_VERSION = 1;

/** Where the index lives: read and written by the main process, per folder. */
export interface IndexStore {
  read(folder: string): Promise<string | null>;
  write(folder: string, json: string): Promise<void>;
  /** Deletes every folder's saved words. */
  clear?(): Promise<void>;
}

const CONCURRENCY = 2;

export class FolderSearch extends EventTarget {
  readonly results = new Map<string, FileResult>();
  private cache = new Map<string, CachedText>();
  /** The stored text of the folder being searched, by file path. */
  private index = new Map<string, { size: number; mtime: number; pages: string[] }>();
  private folder = '';
  private gen = 0;
  private running = false;

  constructor(private read: (file: FolderFile) => Promise<Uint8Array>, private store?: IndexStore) {
    super();
  }

  get isRunning() {
    return this.running;
  }

  /** The files as they stand, in the order the folder listed them. */
  get list(): FileResult[] {
    return [...this.results.values()];
  }

  state(needle: string): RunState {
    const rows = this.list;
    return {
      needle,
      done: rows.filter((r) => r.state !== 'waiting' && r.state !== 'reading').length,
      total: rows.length,
      hits: rows.reduce((n, r) => n + r.hits, 0),
      pages: rows.reduce((n, r) => n + r.pagesRead, 0),
      stopped: this.stoppedFlag,
      finished: !this.running && rows.every((r) => r.state !== 'waiting' && r.state !== 'reading'),
    };
  }

  private stoppedFlag = false;

  /** Forgets everything, for a new search of the same folder. */
  reset() {
    this.cancel();
    this.results.clear();
    this.dispatchEvent(new Event('change'));
  }

  /** Forgets every folder's words, here and on disk, so nothing of them is left behind. */
  async forget() {
    this.reset();
    this.cache.clear();
    this.index.clear();
    await this.store?.clear?.();
  }

  /** Starts a run over these files for this needle, cancelling any run in flight. */
  async run(files: FolderFile[], needle: string, folder = ''): Promise<void> {
    const gen = ++this.gen;
    this.folder = folder;
    await this.loadIndex(folder);
    this.running = true;
    this.stoppedFlag = false;
    for (const file of files) this.results.set(file.path, { file, state: 'waiting', pages: [], hits: 0, pagesRead: 0 });
    this.announce();

    const needleFold = fold(needle);
    const queue = [...files];
    const worker = async () => {
      for (;;) {
        if (gen !== this.gen) return;
        const file = queue.shift();
        if (!file) return;
        const row = this.results.get(file.path)!;
        row.state = 'reading';
        this.announce();
        try {
          const pages = await this.textOf(file);
          if (gen !== this.gen) return;
          const found: { page: number; hits: number }[] = [];
          pages.forEach((text, page) => {
            const hits = findRanges(text, needleFold).length;
            if (hits) found.push({ page, hits });
          });
          row.pages = found;
          row.hits = found.reduce((n, p) => n + p.hits, 0);
          row.pagesRead = pages.length;
          row.state = found.length ? 'found' : pages.every((t) => t.trim().length < 16) ? 'notext' : 'none';
        } catch (err) {
          if (gen !== this.gen) return;
          if ((err as { xfa?: boolean })?.xfa) {
            // an XFA form lays its pages out as HTML, so there is nothing to read
            // here; it opens and searches inside like any other file
            row.state = 'notext';
            row.reason = 'form';
          } else {
            row.state = 'failed';
            row.reason = reasonFor(err);
          }
        }
        this.announce();
        // let the window draw the row that just landed before starting the next
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, worker));
    if (gen === this.gen) {
      this.running = false;
      this.announce();
      await this.saveIndex(files);
    }
  }

  /** Stops the run. What was found stays; the file being read is abandoned. */
  cancel() {
    if (!this.running) return;
    this.gen++;
    this.running = false;
    this.stoppedFlag = true;
    // a file it was in the middle of is not being read any more: it goes back to
    // unread rather than sitting on "Reading…" for good
    for (const row of this.results.values()) if (row.state === 'reading') row.state = 'waiting';
    this.announce();
  }

  /** Reads the folder's stored text, if there is one from an earlier search. */
  private async loadIndex(folder: string) {
    this.index.clear();
    if (!folder || !this.store) return;
    const json = await this.store.read(folder).catch(() => null);
    if (!json) return;
    try {
      const parsed = JSON.parse(json) as StoredIndex;
      if (parsed.version !== INDEX_VERSION || parsed.folder !== folder) return;
      for (const [path, entry] of Object.entries(parsed.files ?? {})) {
        if (Array.isArray(entry?.pages)) this.index.set(path, { size: entry.size, mtime: entry.mtime, pages: entry.pages });
      }
    } catch {
      // a damaged index is the same as no index
    }
  }

  /** Writes back the text of the files just searched, and only those. */
  private async saveIndex(files: FolderFile[]) {
    if (!this.folder || !this.store) return;
    const kept: StoredIndex['files'] = {};
    for (const file of files) {
      const entry = this.index.get(file.path);
      if (entry) kept[file.path] = entry;
    }
    const json = JSON.stringify({ version: INDEX_VERSION, folder: this.folder, files: kept } satisfies StoredIndex);
    await this.store.write(this.folder, json).catch(() => undefined);
  }

  private announce() {
    this.dispatchEvent(new Event('change'));
  }

  /** A file's folded page texts, from this session's cache when it has not changed. */
  private async textOf(file: FolderFile): Promise<string[]> {
    const key = `${file.path}|${file.size}|${file.mtime}`;
    const hit = this.cache.get(key);
    if (hit) return hit.pages;
    const stored = this.index.get(file.path);
    if (stored && stored.size === file.size && stored.mtime === file.mtime) {
      // the file has not changed since it was read: its text is already here
      this.cache.set(key, { pages: stored.pages, notext: stored.pages.every((t) => t.trim().length < 16) });
      return stored.pages;
    }
    let pdf: PDFDocumentProxy | null = null;
    let task: { destroy(): Promise<void> } | null = null;
    try {
      const bytes = await this.read(file);
      pdf = await loadPdf(bytes);
      task = pdf.loadingTask as unknown as { destroy(): Promise<void> };
      const meta = await pdf.getMetadata().catch(() => null);
      const xfa = !!(meta?.info as { IsXFAPresent?: boolean } | undefined)?.IsXFAPresent;
      if (xfa) throw Object.assign(new Error('XFA form'), { xfa: true });
      const pages: string[] = [];
      for (let i = 1; i <= pdf.numPages; i++) {
        const page: PDFPageProxy = await pdf.getPage(i);
        const pt = await pageText(page);
        pages.push(fold(pt.text));
        page.cleanup();
      }
      this.cache.set(key, { pages, notext: pages.every((t) => t.trim().length < 16) });
      this.index.set(file.path, { size: file.size, mtime: file.mtime, pages });
      return pages;
    } finally {
      // the document, and the memory it holds, goes as soon as its text is out
      await task?.destroy().catch(() => undefined);
    }
  }
}

/** Which reason a failure is, from what pdf.js or the read threw. */
function reasonFor(err: unknown): Reason {
  const name = (err as { name?: string })?.name ?? '';
  const message = (err as { message?: string })?.message ?? '';
  if (name === 'PasswordException') return 'password';
  if (name === 'InvalidPDFException') return /empty/i.test(message) ? 'empty' : 'damaged';
  if (/EBUSY|EPERM|EACCES/.test(message)) return 'locked';
  if (/ENOENT/.test(message)) return 'moved';
  return 'unreadable';
}
