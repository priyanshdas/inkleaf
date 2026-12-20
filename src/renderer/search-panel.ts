// SPDX-License-Identifier: GPL-3.0-or-later
// The folder search in the sidebar: choose a folder, type a word, watch the
// files come back with their counts. It never blocks the window: the reading
// happens in the PDF worker and every row lands on its own.

import { t } from '../shared/i18n';
import { FolderSearch, type FolderFile, type FileResult, type IndexStore, type Reason } from './folder-search';
import { h, liveStatus, toast } from './ui';

/** A file's hit pages, as the panel writes them: “p. 1, p. 4”. Six, then a count. */
function pageList(pages: { page: number }[]): string {
  const shown = pages.slice(0, 6).map((p) => t('p. {n}', { n: p.page + 1 }));
  const more = pages.length - shown.length;
  return more > 0 ? `${shown.join(', ')}, +${more}` : shown.join(', ');
}

/** The words for why a file could not be read. */
function reasonText(reason: Reason | undefined): string {
  switch (reason) {
    case 'password': return t('Needs a password');
    case 'empty': return t('The file is empty');
    case 'damaged': return t('Damaged');
    case 'locked': return t('Open in another program');
    case 'moved': return t('Moved or deleted');
    case 'form': return t('Form');
    default: return t('Could not be read');
  }
}

type PanelState = 'no-folder' | 'listing' | 'ready' | 'searching' | 'results' | 'empty' | 'stopped' | 'error';

export class SearchPanel {
  readonly el: HTMLDivElement;
  private folderLabel: HTMLSpanElement;
  private choose: HTMLButtonElement;
  private input: HTMLInputElement;
  private progressLine: HTMLDivElement;
  private bar: HTMLDivElement;
  private list: HTMLDivElement;
  private footer: HTMLDivElement;
  private stopButton: HTMLButtonElement;
  private folder: string | null = null;
  private files: FolderFile[] = [];
  private state: PanelState = 'no-folder';
  private search: FolderSearch;
  private timer = 0;

  constructor(
    read: (file: FolderFile) => Promise<Uint8Array>,
    private pickFolder: () => Promise<{ folder: string; files: FolderFile[] } | null>,
    private openHit: (file: FolderFile, page: number) => void,
    store?: IndexStore,
    /** Lists the folder again, for a later search. */
    private relist?: (folder: string) => Promise<{ files: FolderFile[]; exists?: boolean }>,
  ) {
    this.search = new FolderSearch(read, store);
    this.search.addEventListener('change', () => this.render());

    this.folderLabel = h('span', { class: 'search-folder' }, t('No folder chosen'));
    this.choose = h('button', { class: 'search-choose', type: 'button' }, t('Choose a folder…'));
    this.input = h('input', {
      class: 'search-input',
      type: 'search',
      placeholder: t('Find in this folder'),
      'aria-label': t('Find in this folder'),
      spellcheck: 'false',
    });
    this.progressLine = h('div', { class: 'search-progress-line', 'aria-live': 'polite' });
    this.bar = h('div', { class: 'search-bar-fill' });
    this.list = h('div', { class: 'search-results', role: 'list' });
    this.footer = h('div', { class: 'search-footer' });
    this.stopButton = h('button', { class: 'search-stop', type: 'button', hidden: true }, t('Stop'));
    // the words of searched folders are kept so a second search is quick; this
    // is how they're thrown away
    const forget = h('button', { class: 'search-forget', type: 'button' }, t('Forget searched folders'));
    forget.addEventListener('click', () => {
      void this.search.forget().then(() => toast(t('The words kept from searched folders are deleted.'), 'success'));
    });

    this.el = h('div', { class: 'search-panel' },
      h('div', { class: 'search-head' }, this.folderLabel, this.choose),
      this.input,
      h('div', { class: 'search-bar' }, this.bar),
      this.progressLine,
      this.list,
      this.footer,
      this.stopButton,
      forget,
    );

    this.choose.addEventListener('click', () => void this.pick());
    this.stopButton.addEventListener('click', () => this.search.cancel());
    this.input.addEventListener('input', () => {
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => void this.startSearch(), 220);
    });
    this.input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        if (this.search.isRunning) this.search.cancel();
        else this.input.value = '';
        this.render();
      }
    });
    this.render();
  }

  /** Points the panel at a folder it has already listed (the command, and tests). */
  openFolder(folder: string, files: FolderFile[], exists = true) {
    this.folder = folder;
    this.files = files;
    this.folderLabel.textContent = folder;
    this.state = exists ? 'ready' : 'error';
    this.render();
    if (exists) this.input.focus();
  }

  /** Runs a search for these words over the files it has. */
  searchFor(words: string) {
    this.input.value = words;
    void this.startSearch();
  }

  /** The words in the search box. */
  get words() {
    return this.input.value.trim();
  }

  /** Called when the pane is opened: puts the cursor where the work starts. */
  focus() {
    (this.files.length ? this.input : this.choose).focus();
  }

  private async pick() {
    this.state = 'listing';
    this.render();
    const picked = await this.pickFolder().catch(() => null);
    if (!picked) {
      this.state = this.files.length ? 'ready' : 'no-folder';
      this.render();
      return;
    }
    this.folder = picked.folder;
    this.files = picked.files;
    this.folderLabel.textContent = picked.folder;
    this.state = 'ready';
    this.render();
    if (this.input.value.trim()) void this.startSearch();
    else this.input.focus();
  }

  private async startSearch() {
    const needle = this.input.value.trim();
    // files added, changed or deleted since the folder was listed are picked up
    if (needle && this.folder && this.relist) {
      const listed = await this.relist(this.folder).catch(() => null);
      if (needle !== this.input.value.trim()) return; // typed on while it listed: that search takes over
      if (listed) {
        this.files = listed.files;
        if (listed.exists === false) {
          this.search.reset();
          this.state = 'error';
          this.render();
          liveStatus(t('That folder is not there any more.'));
          return;
        }
        if (this.state === 'error') this.state = 'ready';
      }
    }
    if (!needle || !this.files.length) {
      // a folder that is gone keeps saying so; an empty search box just waits
      if (this.state !== 'error') this.state = this.files.length ? 'ready' : 'no-folder';
      this.render();
      return;
    }
    this.search.reset();
    this.state = 'searching';
    this.render();
    liveStatus(t('Searching {count} files…', { count: this.files.length }));
    void this.search.run(this.files, needle, this.folder ?? '').then(() => this.finished(needle));
  }

  /**
   * Where a run leaves the panel. A stopped run says so rather than looking
   * finished, and a folder that has gone away says that rather than showing a
   * list of files it could not read.
   */
  private finished(needle: string) {
    const s = this.search.state(needle);
    const rows = this.search.list;
    const gone = rows.length > 0 && rows.every((r) => r.state === 'failed' && r.reason === 'moved');
    this.state = s.stopped ? 'stopped' : gone ? 'error' : s.hits ? 'results' : 'empty';
    this.render();
    if (this.state === 'error') liveStatus(t('That folder is not there any more.'));
    else liveStatus(s.hits ? t('{count} matches in {files} files.', { count: s.hits, files: s.done }) : t('No matches in {count} files.', { count: s.done }));
  }

  private render() {
    const needle = this.input.value.trim();
    const rows = this.search.list;
    const s = this.search.state(needle);
    this.stopButton.hidden = !this.search.isRunning;
    const pct = s.total ? Math.round((100 * s.done) / s.total) : 0;
    this.bar.style.width = `${pct}%`;
    this.progressLine.textContent = this.state === 'error'
      ? t('That folder is not there any more.')
      : !s.total
      ? ''
      : this.search.isRunning
        ? t('Searching {done} of {total} files · {hits} matches', { done: s.done, total: s.total, hits: s.hits })
        : s.stopped
          ? t('Stopped after {done} of {total} files', { done: s.done, total: s.total })
          : t('{done} files searched · {hits} matches in {pages} pages', { done: s.done, hits: s.hits, pages: s.pages });

    // rows: found first, then the rest, so what he wants is at the top
    const shown = [...rows].sort((a, b) => b.hits - a.hits || a.file.name.localeCompare(b.file.name));
    this.list.replaceChildren(...shown.map((r) => this.row(r)));
    this.footer.replaceChildren(...this.footers(rows, s.stopped));
    this.el.dataset.state = this.state;
  }

  private row(r: FileResult): HTMLElement {
    const count = r.state === 'found' ? t('{count, plural, one {# match} other {# matches}}', { count: r.hits }) : '';
    // which pages of this file hold the word, so a hit can be judged before it is opened
    const pages = r.state === 'found' ? pageList(r.pages) : '';
    const note =
      r.state === 'found' ? pages
      : r.state === 'reading' ? t('Reading…')
      : r.state === 'waiting' ? ''
      : r.state === 'none' ? t('No matches')
      : r.state === 'notext' ? (r.reason === 'form' ? t('Form: open it to search inside') : t('No text to search (scan)'))
      : r.state === 'failed' ? reasonText(r.reason)
      : '';
    const row = h('div', { class: `search-row ${r.state}`, role: 'listitem' },
      h('div', { class: 'search-row-main' },
        h('span', { class: 'search-row-name', dir: 'auto' }, r.file.name),
        h('span', { class: 'search-row-count' }, count)),
      h('div', { class: 'search-row-note' }, note),
    );
    if (r.state === 'found') {
      row.tabIndex = 0;
      row.addEventListener('click', () => this.openHit(r.file, r.pages[0]?.page ?? 0));
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this.openHit(r.file, r.pages[0]?.page ?? 0);
        }
      });
    }
    return row;
  }

  private footers(rows: FileResult[], stopped: boolean): HTMLElement[] {
    const out: HTMLElement[] = [];
    const scans = rows.filter((r) => r.state === 'notext').length;
    const failed = rows.filter((r) => r.state === 'failed');
    if (scans) out.push(h('p', { class: 'search-note' }, t('{count, plural, one {# file has} other {# files have}} no text to search (scans).', { count: scans })));
    if (failed.length) {
      out.push(h('p', { class: 'search-note' },
        h('strong', {}, t('{count, plural, one {# file} other {# files}} could not be read', { count: failed.length })),
        ' — ',
        failed.map((f) => `${f.file.name}: ${reasonText(f.reason)}`).join(' · '),
      ));
    }
    if (stopped) {
      // no half-working "carry on": a stopped run offers a fresh search of the
      // same folder, which is the path that is known to work
      const again = h('button', { class: 'search-resume', type: 'button' }, t('Search again'));
      again.addEventListener('click', () => void this.startSearch());
      out.push(again);
    }
    return out;
  }

  /** The panel's own words for what it is showing, for tests and for the screen reader. */
  get description() {
    return {
      state: this.state,
      folder: this.folder,
      files: this.files.length,
      progress: this.progressLine.textContent ?? '',
      rows: this.search.list.map((r) => ({ name: r.file.name, state: r.state, hits: r.hits, pages: r.pages.map((p) => p.page + 1) })),
    };
  }
}
