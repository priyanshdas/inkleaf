// SPDX-License-Identifier: GPL-3.0-or-later
import { cropWindow } from './crop-window';
import { currentLocale, isRtl, msg, t } from '../shared/i18n';
import { TextToolbar } from './text-toolbar';
import { onFontsChanged } from './custom-fonts';
import { CONVERTIBLE, type CombineRequest, type MenuCommand, type OpenedFile, type RecentFile, type UpdateState } from '../shared/api';
import { FindBar } from './find';
import { SearchPanel } from './search-panel';
import { CommentsPanel, NotePopup } from './notes';
import { OutlinePanel } from './outline';
import { printDocument } from './print';
import { compressDialog, decorDialog, imagesToPdf, pdfToImages, protectDialog, ToolHost } from './tools';
import { NO_DECOR } from './document';
import { DISCORD_URL, DONATE_URL, ISSUES_URL, REDDIT_URL, REPO_URL } from '../shared/config';
import { isMobile, supports } from '../shared/platform';
import { AutoSave, SaveState } from './autosave';
import { Projections } from './projections';
import type { Box } from './types';
import type { ReadingMode } from './viewer';
import { AppCommand, displayShortcut, MENU, MenuEntry } from '../shared/commands';
import { ChangeDetail, EditorDoc } from './document';
import { Editor } from './editor';
import { copySelectedText, onWholePageText, onWordsWanted, pageTextSelection, selectAllText } from './text-select';
import { actionFor, commandKey, keyOf, menuOverrides, onShortcutsChanged, showKey, StyleShortcut, toolKey } from './shortcuts';
import { SHAPES, SHAPE_TOOLS, paintShapeButton, rememberShape } from './shape-menu';
import type { ExportOptions, ExportResult } from './exporter';
import { boxLines, loadFontMetrics } from './fonts';
import { FormLayer, SignFieldRequest } from './forms';
import { sidebarResizer } from './side-resize';
import { XfaBar, XfaPages, xfaOf, xfaToRegularPdf } from './xfa';
import { core } from './core';
import { scriptsOf } from './xfa/scripting';
import { countSave } from './store-prompt';
import { askToSign, newFieldName, paintSignatureField, placeBox, recheckSignatures, SignatureBar, signatureLines, signaturePicture, signatureState, signBytes, signedFileBytes, showSignatureDetails } from './signatures-ui';
import { handlesFor, newId } from './geometry';
import { Inspector } from './inspector';
import {
  blankPdf, extractPages, insertBlankPage, insertPdfFiles, showWarnings, splitDocument, withUnlocked,
} from './page-tools';
import { chooseSignature, SIGN_WIDTH, signMenu } from './signature';
import { setWatermark } from './watermark';
import { Thumbnails } from './thumbnails';
import { linkDialog as createLinkDialog } from './link-dialog';
import { mailtoUri, namedDestinationsIn } from './link-targets';
import type { ImageAnnot, LinkAnnot, TextAnnot, Tool } from './types';
import { LockedError, receiveCodeDialog, receiveFileDialog, secureShareDialog } from './secure-share';
import { setupRail } from './rail';
import { createRibbon, type Ribbon } from './ribbon';
import { confirmDialog, h, hydrateIcons, icon, imageFileToDataUrl, localizeStatic, isModalOpen, liveStatus, modal, pickImage, richText, toast, toastHook } from './ui';
import { EnhancedView, NEUTRAL, enhancePanel, enhancedCopy, isNeutral, type Enhance } from './enhance';
import { Viewer } from './viewer';
import { lastPage, rememberPage } from './reading-place';
import { rotateWindow } from './rotate-window';

const api = window.inkleaf;
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const isMac = navigator.platform.toLowerCase().startsWith('mac');
document.documentElement.classList.add(isMac ? 'is-mac' : 'is-win');
let packaged = true;

/** Loads the PDF writer on first use, so it isn't part of start-up. */
async function exportPdf(target: EditorDoc, pageIds?: string[], options?: ExportOptions): Promise<ExportResult> {
  const { exportPdf } = await import('./exporter');
  return exportPdf(target, pageIds, options);
}

// --- tabs -------------------------------------------------------------------
// Each tab is one open document. Only the active one is on screen; the others
// keep their edits, undo history and scroll position until you come back.

interface Tab {
  id: string;
  doc: EditorDoc;
  scale: number | null;
  scrollTop: number;
  scrollLeft: number;
  /** Where it was (page from 0, plus how far down it: see viewer.readingPlace), for reopening it next time. */
  page: number;
  /** A place to go to the first time it's shown (last session's, or where the file was left). */
  pendingPage?: number;
  /** Two-page view read right to left; null until worked out (see readingDirection). */
  rtl: boolean | null;
}

const tabs: Tab[] = [];
let activeTab: Tab | null = null;
let doc: EditorDoc | null = null;
const getDoc = () => doc;

// --- core objects -----------------------------------------------------------

const viewer: Viewer = new Viewer($('#viewport'), $('#pages'), {
  hidden: () => editor.hidden(),
  coverOnly: () => editor.coverOnly(),
  selected: () => editor.selectedId(),
  objectSelection: () => editor.objectSelection,
  afterRender: (view) => {
    forms.layout(view);
    findBar.layout(view);
    // an XFA page's words arrive a moment later; mark Find's hits once they're there
    if (xfaOf(doc)) void xfaPages.layout(view).then(() => findBar.layout(view));
    if (editor.text.active) editor.text.layout();
  },
});
const editor = new Editor(viewer, getDoc);
const forms = new FormLayer(viewer, getDoc);
// XFA forms: laid out over their pages to be filled in (xfa.ts)
const xfaPages = new XfaPages(getDoc, (d) => d.markUnsaved(), (d) => void regrowForm(d), (d, el, field) => paintSignatureField(el, field, signatureState(d, trustedRoots),
  () => void tool(t('Couldn’t sign'), () => signWithCertificate(d, field)),
  () => void showSignatureDetails(d, trustedRoots, () => void sigBar.update(doc))),
  (d, submit) => void sendForm(d, submit));
const xfaBar = new XfaBar($('#workspace'), () => void run('save-regular'));
/** The system's trusted roots, for checking who signed a PDF (read once, when a signed PDF is first checked). */
const trustedRoots = () => api.trustedRoots();
const sigBar = new SignatureBar($('#workspace'), trustedRoots, (d) => void showSignatureDetails(d, trustedRoots, () => void sigBar.update(doc)));
// an XFA form can only keep what's typed into it: the other tools work on a regular copy
editor.canUseTool = (tool) => !xfaOf(doc) || tool === 'select' || tool === 'hand';
editor.addEventListener('locked', () => {
  if (xfaOf(doc)) toast(t('That tool can’t be used on an XFA form. Use File › Save as a Regular PDF to make a copy you can comment on, sign and edit.'), 'info', 7000);
});
const thumbs = new Thumbnails($('#thumbs'), viewer, getDoc);
const inspector = new Inspector($('#inspector'), editor, getDoc, (command) => run(command as Command));
const textToolbar = new TextToolbar(editor, viewer, getDoc);
const findBar = new FindBar(viewer, getDoc);

/**
 * Searching a whole folder of PDFs from the sidebar (search-panel.ts). The main
 * process lists the folder and reads only the files that listing found.
 */
const searchPanel = new SearchPanel(
  (file) => api.readFolderFile(file.path),
  () => api.pickFolder(),
  (file, page) => void openFromSearch(file.path, page),
  // the text of a searched folder, kept in the app's own data folder
  { read: (folder) => api.readSearchIndex(folder), write: (folder, json) => api.writeSearchIndex(folder, json), clear: () => api.clearSearchIndex() },
  (folder) => api.scanFolder(folder),
);

/** Opens a file the folder search found, on the page the first hit is on, with Find showing the words. */
async function openFromSearch(filePath: string, page: number) {
  const opened = await api.openPath(filePath).catch(() => null);
  if (!opened) {
    toast(t('That file couldn’t be opened.'), 'error');
    return;
  }
  await openFileNow(opened);
  const ref = getDoc()?.pages[page];
  if (ref) viewer.scrollToPage(ref.id);
  const words = searchPanel.words;
  if (words) findBar.open(words);
}

onWordsWanted((pageId) => void viewer.layOutTextNow(pageId));
// copying words from pages that aren't laid out (picked by Ctrl+A, or in the middle of a long drag)
onWholePageText(async (pageId) => {
  const ref = doc?.page(pageId);
  const pdf = ref && doc!.sources.get(ref.src)?.pdf;
  if (!ref || !pdf) return '';
  const content = await (await pdf.getPage(ref.index + 1)).getTextContent();
  return content.items.map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : '')).join('');
});
let userName = '';
const comments = new CommentsPanel($('#comments'), editor, viewer, getDoc, () => userName);
const bookmarks = new OutlinePanel($('#bookmarks'), viewer, getDoc, { busy: (m, w) => withBusy(m, w), progress: (m) => progress(m) });
new NotePopup(editor, viewer, getDoc);

// a font finishing loading changes how text measures and looks
onFontsChanged(() => {
  viewer.redraw();
  if (editor.text.active) editor.text.layout();
});

// --- busy indicator -------------------------------------------------------------

/** Engine mode (Android): told about changes so the native screens can follow. */
let engine: typeof import('./engine') | null = null;

let busyTimer = 0;
function busy(message: string | false) {
  clearTimeout(busyTimer);
  engine?.setBusy(message || null);
  const el = $('#busy');
  if (message === false) {
    el.hidden = true;
    return;
  }
  $('#busy-text').textContent = message;
  // only show it if the work takes long enough to notice
  busyTimer = window.setTimeout(() => (el.hidden = false), 250);
}

async function withBusy<T>(message: string, work: () => Promise<T>): Promise<T> {
  busy(message);
  try {
    return await work();
  } finally {
    busy(false);
  }
}

/** Updates the busy indicator's message while long work runs. */
function progress(message: string) {
  $('#busy-text').textContent = message;
  engine?.setBusy(message);
}

// --- auto-save ------------------------------------------------------------------

const autosave = new AutoSave({
  docs: () => tabs.map((t) => t.doc),
  busy: () => editor.text.active || editor.gesturing || isModalOpen(),
  write: async (target) => {
    const at = target.version();
    const { exportPdf } = await import('./exporter');
    const { bytes } = await exportPdf(target, undefined, { requireCleanUp: true });
    await api.save(target.path!, bytes);
    target.markSaved(target.name, target.path, at);
  },
  changed: () => updateSaveState(),
});

/**
 * Display copies of pages whose own pictures have been moved: a move shows on
 * the page itself rather than as a copy laid over it (projections.ts). The file
 * is untouched, and the save re-applies the same placements to its bytes.
 */
const projections = new Projections({
  doc: () => doc,
  busy: () => editor.gesturing || isModalOpen(),
  changed: (srcId) => {
    // the page draws the picture itself again, in its new place
    viewer.clearHidden(srcId);
    editor.forgetPictures(srcId);
    viewer.invalidateSource(srcId);
    thumbs.schedule();
  },
});

const SAVE_LABELS: Record<SaveState, [string, string]> = {
  saved: ['check', msg('Saved')],
  saving: ['refresh-cw', msg('Saving…')],
  unsaved: ['circle', msg('Not saved')],
  off: ['circle', msg('Not saved')],
  new: ['circle', msg('Not saved yet')],
  error: ['info', msg('Couldn’t auto-save')],
};

function updateSaveState() {
  const el = $('#save-state');
  if (!doc) {
    el.replaceChildren();
    return;
  }
  const state = autosave.state(doc);
  const [iconName, label] = SAVE_LABELS[state];
  el.dataset.state = state;
  el.title = state === 'error' ? t('Auto-save failed: {message}', { message: autosave.error(doc) ?? '' })
    : state === 'new' ? (isMobile() ? t('Save this document once and InkLeaf PDF will keep saving it for you') : t('Save this document once (Ctrl+S) and InkLeaf PDF will keep saving it for you'))
      : doc.wasProtected && autosave.enabled ? t('Auto-save is paused for protected PDFs: saving would remove the protection')
        : autosave.enabled ? t('Changes are saved automatically') : t('Auto-save is off');
  el.replaceChildren(icon(iconName), h('span', {}, t(label)));
}

/** Offers back unsaved work from a session that didn't close normally. */
async function offerRecovery() {
  const found = await api.recoveries().catch(() => []);
  if (!found.length) return;
  const when = (ms: number) => new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  const choice = await modal({
    title: t('Restore unsaved work?'),
    body: h('div', {},
      h('p', { class: 'modal-text' }, t('InkLeaf PDF didn’t close properly last time. These documents had changes that weren’t saved:')),
      h('ul', { class: 'recover-list' }, ...found.map((r) => h('li', {}, h('strong', {}, r.name), h('span', { class: 'recover-when' }, when(r.savedAt))))),
    ),
    buttons: [{ label: t('Discard'), value: 'discard', danger: true }, { label: t('Restore'), value: 'restore', primary: true }],
    dismissValue: 'later',
  });
  if (choice === 'later') return;
  for (const r of found) {
    if (choice === 'restore') {
      try {
        const bytes = await api.readRecovery(r.id);
        // reopened as a new document, so nothing overwrites the original
        // until you choose where to save it
        const restored = await EditorDoc.open(bytes, r.name.replace(/(\.pdf)?$/i, ' (recovered).pdf'), null);
        // it only exists in memory: keep it unsaved, and keep its recovery
        // copy until it's saved or closed
        restored.markUnsaved();
        autosave.adopt(restored, r.id);
        addTab(restored);
        continue;
      } catch (err) {
        toast(t('Couldn’t restore “{name}”: {message}', { name: r.name, message: (err as Error).message }), 'error', 7000);
        continue;
      }
    }
    api.clearRecovery(r.id);
  }
}

const toolHost: ToolHost = {
  withBusy,
  progress,
  openBytes: async (bytes, name) => {
    addTab(await EditorDoc.open(bytes, name, null));
  },
  currentPageId: () => viewer.currentPageId,
};

function showError(title: string, err: unknown) {
  console.error(err);
  // the main process's errors arrive wrapped in Electron's own wording
  const message = isReadOnlyFolder(err) ? READ_ONLY_MESSAGE() : String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  modal({ title, body: message });
}

// --- reacting to edits -------------------------------------------------------------

let redrawQueued = new Set<string>();
let redrawFrame = 0;

/** Other apps' marks deleted so far, to notice when the pages need drawing again without them. */
const othersDeleted = new WeakMap<EditorDoc, string>();

function onDocChange(event: Event) {
  if (!doc || event.target !== doc) return; // a background tab
  const { kind, pageIds } = (event as CustomEvent<ChangeDetail>).detail;
  // the file draws other apps' marks into the page itself, so deleting one
  // (or undoing that) means drawing the page again
  const deleted = [...doc.deletedOthers()].sort().join();
  if (deleted !== (othersDeleted.get(doc) ?? '')) {
    othersDeleted.set(doc, deleted);
    viewer.invalidate();
  }
  if (kind === 'pages' || kind === 'all') {
    viewer.syncPages();
    thumbs.sync();
    viewer.redraw();
    inspector.render();
    findBar.refresh();
    projections.schedule();
  }
  if (kind === 'annots' || kind === 'all') {
    for (const id of pageIds ?? []) redrawQueued.add(id);
    cancelAnimationFrame(redrawFrame);
    redrawFrame = requestAnimationFrame(() => {
      viewer.redraw([...redrawQueued]);
      redrawQueued = new Set();
    });
    thumbs.schedule();
    // a picture the page drew, moved or undone: the page has to be drawn again
    editor.forgetPictures();
    projections.schedule();
  }
  if (kind === 'forms' || kind === 'all') forms.sync();
  if (kind === 'decor' || kind === 'all') {
    viewer.redraw();
    thumbs.schedule();
  }
  if (kind === 'outline' || kind === 'pages' || kind === 'all') {
    if (sidePane === 'bookmarks') bookmarks.render();
  }
  if (kind === 'annots' || kind === 'pages' || kind === 'all') sideBadges();

  // undo can remove the thing that was selected
  if (editor.selection && !editor.selectedAnnot()) editor.select(null);
}

function updateChrome() {
  $('#app').classList.toggle('no-doc', !doc);
  document.querySelectorAll<HTMLButtonElement>('[data-command="undo"]').forEach((b) => (b.disabled = !doc?.canUndo));
  document.querySelectorAll<HTMLButtonElement>('[data-command="redo"]').forEach((b) => (b.disabled = !doc?.canRedo));
  $('#zoom-label').textContent = `${Math.round(viewer.scale * 100)}%`;
  $('#sidebar-count').textContent = doc ? String(doc.pages.length) : '';
  updateSaveState();
  updatePager();
  renderTabs();
  updateRibbon();
  const dirtyTabs = tabs.filter((t) => t.doc.dirty);
  api.setDocumentState({
    title: doc?.name ?? '',
    dirty: !!doc?.dirty,
    path: doc?.path ?? null,
    dirtyCount: dirtyTabs.length,
    dirtyName: dirtyTabs[0]?.doc.name ?? '',
  });
  engine?.notify();
}

function updatePager() {
  const input = $<HTMLInputElement>('#page-input');
  const total = doc?.pages.length ?? 0;
  const index = doc && viewer.currentPageId ? doc.pageIndex(viewer.currentPageId) : -1;
  if (document.activeElement !== input) input.value = index >= 0 ? String(index + 1) : '';
  $('#page-count').textContent = t('of {total}', { total });
}

// --- tab management -------------------------------------------------------------

function renderTabs() {
  const strip = $('#tabs');
  strip.replaceChildren(...tabs.map((tab) => {
    const close = h('button', { class: 'tab-close', title: t('Close tab'), 'aria-label': t('Close {name}', { name: tab.doc.name }) }, icon('x'));
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      closeTab(tab);
    });
    const el = h('div', {
      class: `tab${tab === activeTab ? ' active' : ''}${tab.doc.dirty ? ' dirty' : ''}`,
      role: 'tab',
      tabindex: '0',
      title: tab.doc.path ?? tab.doc.name,
      'aria-selected': String(tab === activeTab),
    },
    icon('file-text'),
    h('span', { class: 'tab-name' }, tab.doc.name.replace(/\.pdf$/i, '')),
    h('span', { class: 'tab-dot', 'aria-hidden': 'true' }),
    close);
    el.addEventListener('mousedown', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        closeTab(tab);
      }
    });
    el.addEventListener('pointerdown', (e) => dragTab(e, tab, el));
    el.addEventListener('click', () => activate(tab));
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') activate(tab);
      // Ctrl+Shift+Left/Right moves the tab along, for anyone not using a mouse
      const step = e.ctrlKey && e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
        ? (e.key === 'ArrowRight') !== (getComputedStyle(strip).direction === 'rtl') ? 1 : -1 : 0;
      if (step) {
        e.preventDefault();
        moveTab(tab, tabs.indexOf(tab) + step);
        strip.querySelectorAll<HTMLElement>('.tab')[tabs.indexOf(tab)]?.focus();
      }
    });
    return el;
  }));
}

/** Puts a tab at another place in the row (the order is kept for next session too). */
function moveTab(tab: Tab, to: number) {
  const from = tabs.indexOf(tab);
  to = Math.max(0, Math.min(tabs.length - 1, to));
  if (from < 0 || from === to) return;
  tabs.splice(from, 1);
  tabs.splice(to, 0, tab);
  renderTabs();
  reportSession();
}

/**
 * Dragging a tab along the row moves it, like in a browser: it follows the
 * pointer, and the others make room where it would go.
 */
function dragTab(e: PointerEvent, tab: Tab, el: HTMLElement) {
  if (e.button !== 0 || tabs.length < 2 || (e.target as HTMLElement).closest('.tab-close')) return;
  const strip = el.parentElement!;
  const rtl = getComputedStyle(strip).direction === 'rtl';
  const startX = e.clientX;
  let dragging = false;
  let target = tabs.indexOf(tab);
  const others = [...strip.querySelectorAll<HTMLElement>('.tab')].filter((x) => x !== el);
  // where the other tabs' middles are before any of them moves aside
  let centres: number[] = [];
  const move = (m: PointerEvent) => {
    const dx = m.clientX - startX;
    if (!dragging) {
      if (Math.abs(dx) < 6) return;
      dragging = true;
      el.setPointerCapture(e.pointerId);
      el.classList.add('dragging');
      centres = others.map((other) => { const r = other.getBoundingClientRect(); return r.left + r.width / 2; });
    }
    el.style.transform = `translateX(${dx}px)`;
    // where it would land: after every tab whose middle it has passed
    const middle = el.getBoundingClientRect().left + el.offsetWidth / 2;
    const width = el.offsetWidth + 2;
    target = centres.filter((centre) => (rtl ? centre > middle : centre < middle)).length;
    // the tabs it has passed slide over to make room
    const from = tabs.indexOf(tab);
    others.forEach((other, i) => {
      const shift = from <= i && i < target ? -1 : target <= i && i < from ? 1 : 0;
      other.style.translate = shift ? `${(rtl ? -shift : shift) * width}px 0` : '';
    });
  };
  const done = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', done);
    window.removeEventListener('pointercancel', done);
    if (!dragging) return;
    for (const x of strip.querySelectorAll<HTMLElement>('.tab')) x.style.translate = '';
    el.style.transform = '';
    el.classList.remove('dragging');
    // (the strip is drawn afresh after this, so the tab is brought to the front last)
    if (target !== tabs.indexOf(tab)) moveTab(tab, target);
    activate(tab);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', done);
  window.addEventListener('pointercancel', done);
}

function activate(tab: Tab | null) {
  if (tab === activeTab && tab) return;
  if (editor.text.active) editor.text.finish();
  editor.select(null);
  editor.cancelPlacement();

  // remember where we were in the tab we're leaving (if it was ever laid out:
  // one left straight after opening still gets its first fit next time)
  if (activeTab && activeTab.scale === null) {
    activeTab.page = activeTab.pendingPage ?? activeTab.page;
  } else if (activeTab) {
    activeTab.page = activeTab.pendingPage ?? viewer.readingPlace() ?? activeTab.page;
    activeTab.scale = viewer.scale;
    activeTab.scrollTop = viewer.container.scrollTop;
    activeTab.scrollLeft = viewer.container.scrollLeft;
  }

  activeTab = tab;
  doc = tab?.doc ?? null;
  // once the page has settled, note what's open for next time
  setTimeout(reportSession, 800);
  // the Ask panel shows the conversation about this document
  if (askLoaded) void askLoaded.then((m) => m.refreshAsk());
  // each document has its own enhancement (or none)
  closeEnhance();
  enhanced.reset((doc && enhanceFor.get(doc)) ?? NEUTRAL);
  updateEnhanceButton();
  // show the viewer before laying pages out, so positions can be measured
  $('#app').classList.toggle('no-doc', !doc);
  forms.reset();
  thumbs.selected.clear();
  viewer.setRtl(tab?.rtl ?? false);
  viewer.setDoc(doc);
  thumbs.sync();
  if (tab && tab.rtl === null) {
    void readingDirection(tab.doc).then((rtl) => {
      tab.rtl ??= rtl;
      if (tab === activeTab) {
        viewer.setRtl(tab.rtl);
        updateChrome();
      }
    });
  }

  if (tab) {
    editor.setTool('select');
    if (tab.scale === null) {
      // first visit: fit the width, but don't blow small pages up to poster size
      requestAnimationFrame(() => {
        // already switched to another tab: this one is fitted when it's shown again
        if (tab !== activeTab || tab.scale !== null) return;
        viewer.fitWidth();
        if (viewer.scale > 1.25) viewer.setScale(1.25);
        viewer.container.scrollTop = 0;
        tab.scale = viewer.scale;
        goToPendingPage(tab);
        viewer.updateCurrentPage();
        updateChrome();
      });
    } else {
      viewer.scale = tab.scale;
      viewer.layout();
      viewer.container.scrollTop = tab.scrollTop;
      viewer.container.scrollLeft = tab.scrollLeft;
      goToPendingPage(tab);
      viewer.updateCurrentPage();
    }
  } else {
    renderWelcome();
  }
  inspector.render();
  textToolbar.update();
  findBar.reset();
  xfaBar.update(doc);
  void sigBar.update(doc);
  renderSide();
  // the tab in front may already have pictures moved in it
  projections.schedule();
  updateChrome();
}

// --- last session ---------------------------------------------------------------------------
// The files open in this window, and the page each is on, so they can come
// back next time Inkleaf starts (desktop only; a setting).

let lastSession = '';
function reportSession() {
  if (!api.reportSession) return;
  if (activeTab && activeTab.pendingPage === undefined) activeTab.page = viewer.readingPlace() ?? 0;
  const state = {
    tabs: tabs.filter((tab) => tab.doc.path).map((tab) => ({ path: tab.doc.path!, page: tab.page })),
    active: activeTab?.doc.path ?? null,
  };
  const json = JSON.stringify(state);
  if (json === lastSession) return;
  lastSession = json;
  api.reportSession(state);
}

/** Where the file was left (last session's place, or last time's), the first time its tab is in front. */
function goToPendingPage(tab: Tab) {
  if (tab.pendingPage === undefined || tab !== activeTab) return;
  const place = tab.pendingPage;
  const last = tab.doc.pages.length - 1;
  const index = Math.min(Math.floor(place), last);
  const page = tab.doc.pages[index];
  tab.page = place;
  tab.pendingPage = undefined;
  // a file that has lost pages since goes to the top of its last page
  if (page) viewer.scrollToPage(page.id, false, index === Math.floor(place) ? place - index : 0);
}

/** Listens to a document the way every tab's document is listened to. */
function watchDoc(next: EditorDoc) {
  next.addEventListener('change', onDocChange);
  next.addEventListener('history', () => {
    autosave.schedule(next);
    updateChrome();
    if (next === doc) {
      inspector.render();
      textToolbar.update(); // undo can bring back or take away a text box
    }
  });
}

function addTab(next: EditorDoc) {
  watchDoc(next);
  const tab: Tab = { id: newId('t'), doc: next, scale: null, scrollTop: 0, scrollLeft: 0, page: 0, rtl: null };
  const at = activeTab ? tabs.indexOf(activeTab) + 1 : tabs.length;
  tabs.splice(at, 0, tab);
  activate(tab);
  return tab;
}

/**
 * Puts a new copy of a tab's document in its place: the same name and file,
 * and the same page on screen. Used when a form is opened again with new data.
 */
function replaceTabDoc(old: EditorDoc, next: EditorDoc) {
  const tab = tabs.find((x) => x.doc === old);
  if (!tab) return;
  if (tab === activeTab) {
    tab.page = viewer.readingPlace() ?? tab.page;
    tab.pendingPage = tab.page;
    tab.scale = viewer.scale;
    tab.scrollTop = viewer.container.scrollTop;
    tab.scrollLeft = viewer.container.scrollLeft;
  }
  watchDoc(next);
  autosave.forget(old);
  projections.forget();
  tab.doc = next;
  if (tab === activeTab) {
    activeTab = null;
    activate(tab);
  } else {
    updateChrome();
  }
  old.destroy();
}

async function closeTab(tab: Tab): Promise<boolean> {
  if (tab.doc.dirty) {
    if (tab !== activeTab) activate(tab);
    const choice = await modal({
      title: t('Save changes to “{name}”?', { name: tab.doc.name }),
      body: t('Your changes will be lost if you don’t save them.'),
      buttons: [
        { label: t('Cancel'), value: 'cancel' },
        { label: t('Don’t save'), value: 'discard' },
        { label: t('Save'), value: 'save', primary: true },
      ],
    });
    if (choice === 'cancel') return false;
    if (choice === 'save' && !(await save())) return false;
  }
  rememberReadingPlace(tab);
  const index = tabs.indexOf(tab);
  if (index < 0) return true;
  tabs.splice(index, 1);
  autosave.forget(tab.doc);
  projections.forget();
  if (tab === activeTab) {
    activeTab = null;
    activate(tabs[Math.min(index, tabs.length - 1)] ?? null);
  } else {
    updateChrome();
  }
  tab.doc.destroy();
  return true;
}

/** Where a tab is, kept so the file opens there again next time. */
function rememberReadingPlace(tab: Tab) {
  const page = tab === activeTab && tab.scale !== null && tab.pendingPage === undefined
    ? viewer.readingPlace() ?? tab.page
    : tab.pendingPage ?? tab.page;
  rememberPage(tab.doc.path, fingerprintOf(tab.doc), page);
}

/** The ID a PDF carries inside it, the same for every copy of the file. */
function fingerprintOf(d: EditorDoc): string | null {
  return d.sources.get(d.mainSource)?.pdf.fingerprints?.[0] ?? null;
}

function cycleTab(step: 1 | -1) {
  if (tabs.length < 2 || !activeTab) return;
  const i = tabs.indexOf(activeTab);
  activate(tabs[(i + step + tabs.length) % tabs.length]);
}

// --- opening & saving ------------------------------------------------------------

/** Stores a small picture of page one for the welcome screen. */
async function rememberThumbnail(opened: EditorDoc) {
  // an XFA form's pages are HTML, and pdf.js would only draw a blank page
  if (!opened.path || xfaOf(opened)) return;
  try {
    const page = await opened.sources.get(opened.mainSource)!.pdf.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 220 / base.width });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    await page.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport }).promise;
    api.setRecentThumb(opened.path, canvas.toDataURL('image/jpeg', 0.72));
  } catch {
    // a missing thumbnail just shows a plain card
  }
}

/** Files being opened right now, so the same one arriving twice (a download, say) opens once. */
const opening = new Map<string, Promise<void>>();

async function openFile(file: OpenedFile) {
  const busy = file.path ? opening.get(file.path) : undefined;
  if (busy) await busy;
  const existing = file.path ? tabs.find((t) => t.doc.path === file.path) : null;
  if (existing) {
    activate(existing);
    if (file.then) await run(file.then);
    return;
  }
  if (!file.path) return openFileNow(file);
  const done = openFileNow(file).finally(() => opening.delete(file.path!));
  opening.set(file.path, done);
  return done;
}

async function openFileNow(file: OpenedFile) {
  if (!/\.pdf$/i.test(file.name)) {
    // a Word file, spreadsheet, picture…: turn it into a PDF first
    await convertFiles([file]);
    return;
  }
  try {
    const opened = await withBusy(t('Opening…'), async () => {
      return withUnlocked(file.data, file.name, async (bytes, wasProtected) => {
        const next = await EditorDoc.open(bytes, file.name, file.path);
        next.wasProtected = wasProtected;
        return next;
      });
    });
    if (!opened) return;
    const tab = addTab(opened);
    // back where it was: last session's place, or wherever it was left last time
    const page = file.page || lastPage(file.path, fingerprintOf(opened));
    if (page) tab.pendingPage = page;
    rememberThumbnail(opened);
    // marks already in the file (InkLeaf's own from an earlier save, and
    // other apps') can be edited or deleted, and its comments become notes
    opened.adoptExistingMarks().catch(() => {})
      .then(() => opened.adoptExistingNotes())
      .then(() => opened.adoptExistingLinks())
      .then(() => {
        if (opened === doc) renderSide();
      }).catch(() => {});
    if (opened.wasProtected) {
      toast(t('This PDF was protected. InkLeaf PDF will save it without the protection.'), 'info', 8000);
    }
    // an XFA form gets its own note over the pages (XfaBar)
    if (!xfaOf(opened) && await forms.hasFields()) {
      toast(t('This PDF has form fields. Click a field to fill it in.'), 'info');
    }
    // "Print with Inkleaf" or "Compress with Inkleaf" from File Explorer, once the pages are in place
    if (file.then) {
      const then = file.then;
      requestAnimationFrame(() => setTimeout(() => void run(then), 200));
    }
  } catch (err) {
    console.error(err);
    if (err instanceof LockedError) {
      await modal({ title: t('Couldn’t open this PDF'), body: err.message });
      return;
    }
    const choice = await modal({
      title: t('Couldn’t open this PDF'),
      body: t('“{name}” looks damaged. InkLeaf PDF can try to repair it into a new copy; the original isn’t touched.', { name: file.name }),
      buttons: [{ label: t('Close'), value: 'cancel' }, { label: t('Try to repair'), value: 'repair', primary: true }],
    });
    if (choice === 'repair') await tool(t('Couldn’t repair the PDF'), () => repairFile(file));
  }
}

/**
 * An XFA form as an ordinary PDF, in a new tab: the pages as filled in, which
 * every InkLeaf tool can then work on. The form itself is left as it is.
 */
async function saveRegular(form: EditorDoc) {
  const pdf = xfaOf(form);
  if (!pdf) {
    toast(t('This is already a regular PDF.'), 'info');
    return;
  }
  const bytes = await withBusy(t('Making a regular PDF…'), () => xfaToRegularPdf(pdf, (html) => api.htmlToPdf(html, { margin: 0 })));
  const copy = await EditorDoc.open(bytes, form.name.replace(/(\.pdf)?$/i, ' (regular).pdf'), null);
  copy.markUnsaved();
  addTab(copy);
  toast(t('Here’s a regular PDF copy of the form. Every tool works on it; save it to keep it.'), 'success', 7000);
}

/**
 * A form whose own scripts added or took away rows ("Add another child"):
 * its data goes into the file and the form is laid out again from it, so
 * the new rows appear (pdf.js lays a form out once, from its data).
 */
let regrowing: Promise<void> = Promise.resolve();
function regrowForm(form: EditorDoc) {
  regrowing = regrowing.then(async () => {
    const pdf = xfaOf(form);
    const scripts = scriptsOf(pdf);
    const source = form.sources.get(form.mainSource);
    if (!pdf || !scripts || !source || !tabs.some((x) => x.doc === form)) return;
    const packets = await scripts.layoutPackets();
    if (!packets) return;
    const focused = focusedFormField();
    const bytes = await core.xfaSetPackets(source.bytes, [{ name: 'template', xml: packets.template }, { name: 'datasets', xml: packets.datasets }]);
    const next = await EditorDoc.open(bytes, form.name, form.path);
    next.xfaSaveBase = form.xfaSaveBase ?? source.bytes;
    // it follows something the person did (a row added, a box ticked)
    next.markUnsaved();
    refocusRun++;
    replaceTabDoc(form, next);
    if (focused) void refocusFormField(focused);
  }).catch((err) => showError(t('Couldn’t lay the form out again'), err));
}

interface FocusedField { name: string; index: number; start: number | null; was: Element }

/** The form field being typed in, by name and which of that name it is, to find it again after a new layout. */
function focusedFormField(): FocusedField | null {
  const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
  const box = active?.closest<HTMLElement>('.xfaLayer [xfaname]');
  const name = box?.getAttribute('xfaname');
  if (!active || !box || !name) return null;
  const index = [...document.querySelectorAll(`.xfaLayer [xfaname="${CSS.escape(name)}"]`)].indexOf(box);
  return { name, index, start: 'selectionStart' in active ? active.selectionStart : null, was: active };
}

/** Counts refocuses, so only the latest new layout's one runs. */
let refocusRun = 0;

/**
 * Puts the cursor back in that field once the new layout is drawn (Tab out
 * of a box that grew, say). It gives up if the person has put the cursor
 * somewhere else meanwhile, or another new layout has started.
 */
async function refocusFormField(at: FocusedField) {
  const run = ++refocusRun;
  for (let waited = 0; waited < 4000; waited += 100) {
    if (run !== refocusRun) return;
    const active = document.activeElement;
    // moved on by the person: still on the page, and not the old field
    if (active && active !== document.body && active !== at.was && active.isConnected) return;
    const box = [...document.querySelectorAll(`.xfaLayer [xfaname="${CSS.escape(at.name)}"]`)][at.index];
    const input = box?.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select');
    if (input && input !== at.was) {
      input.focus({ preventScroll: true });
      if (at.start !== null && !(input instanceof HTMLSelectElement)) {
        try { input.setSelectionRange(at.start, at.start); } catch { /* not a text box */ }
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The text of an XML file, read as the encoding its first bytes say. */
function xmlText(data: Uint8Array): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data);
  return new TextDecoder().decode(data);
}

const NOT_XFA = () => t('Form data files work with XFA forms, the kind many government and tax forms are. This PDF isn’t one.');

/** Fills the form from an XML data file, then opens it again so the new answers are laid out. */
async function importFormData(form: EditorDoc) {
  if (!xfaOf(form)) {
    toast(NOT_XFA(), 'info', 7000);
    return;
  }
  const [file] = await api.pickFormData();
  if (!file) return;
  const { importXfaData } = await import('./xfa-data');
  const { bytes, otherForm } = await withBusy(t('Reading the form data…'), () => importXfaData(form, xmlText(file.data)));
  if (otherForm && !(await confirmDialog(t('Import this data?'),
    t('“{name}” seems to be data for a different form, so some or all of it may not show up. Import it anyway?', { name: file.name }), t('Import')))) return;
  if (form.dirty && !(await confirmDialog(t('Replace your answers?'),
    t('The answers in the form will be replaced with the ones in “{name}”. This can’t be undone, but nothing is saved until you save.', { name: file.name }), t('Replace')))) return;
  const next = await withBusy(t('Filling in the form…'), () => EditorDoc.open(bytes, form.name, form.path));
  next.markUnsaved();
  replaceTabDoc(form, next);
  toast(t('The answers from “{name}” are in the form. Save to keep them.', { name: file.name }), 'success', 6000);
}

/** The form's answers as an XML data file, the kind Acrobat's Export Data makes. */
async function exportFormData(form: EditorDoc) {
  if (!xfaOf(form)) {
    toast(NOT_XFA(), 'info', 7000);
    return;
  }
  const { exportXfaData } = await import('./xfa-data');
  const data = await withBusy(t('Exporting the form data…'), () => exportXfaData(form, false));
  const saved = await api.saveCopy(data, `${form.name.replace(/\.pdf$/i, '')}.xml`, 'xml');
  if (saved) toast(t('Form data saved.'), 'success');
}

async function newBlank() {
  const bytes = await blankPdf(595.28, 841.89);
  const untitled = tabs.filter((t) => /^Untitled( \d+)?\.pdf$/.test(t.doc.name)).length;
  addTab(await EditorDoc.open(bytes, untitled ? `Untitled ${untitled + 1}.pdf` : 'Untitled.pdf', null));
}

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

const READ_ONLY_MESSAGE = () => t('InkLeaf PDF isn’t allowed to save in that folder, so nothing was saved. Use Save As and pick another folder, such as Documents.');
const isReadOnlyFolder = (err: unknown) => String((err as Error)?.message ?? err).includes('inkleaf:read-only-folder');

/** Saves the active document. Resolves true if it ended up on disk. */
/**
 * A form's "send this form" button. By email: once the person agrees, the
 * form is saved and their email app opens with a new email to the form's
 * address, and the saved file is shown to attach (a link can't carry a file).
 * To a web address: InkLeaf never sends forms online, so it says how instead.
 */
async function sendForm(form: EditorDoc, submit: { target: string; format: string }) {
  if (form !== doc) return;
  const mail = /^mailto:/i.test(submit.target);
  if (!mail) {
    await modal({
      title: t('Send the Form'),
      body: h('p', {}, submit.target
        ? t('This button sends the form to {address}. InkLeaf doesn’t send anything online: save the form and send it the way its instructions say.', { address: submit.target })
        : t('This button sends the form somewhere. InkLeaf doesn’t send anything online: save the form and send it the way its instructions say.')),
      buttons: [{ label: t('OK'), value: 'ok', primary: true }],
    });
    return;
  }
  const [address = '', query = ''] = submit.target.slice('mailto:'.length).split('?');
  const to = decodeURIComponent(address).replace(/[^A-Za-z0-9._%+@,-]/g, '');
  const answer = await modal({
    title: t('Email the Form'),
    body: h('p', {}, to
      ? t('This button emails the filled form to {address}. InkLeaf saves it first, then opens your email app with a new email; attach the saved form to it.', { address: to })
      : t('This button emails the filled form. InkLeaf saves it first, then opens your email app with a new email; attach the saved form to it.')),
    buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Save and Email'), value: 'email', primary: true }],
  });
  if (answer !== 'email' || !(await save())) return;
  const subject = new URLSearchParams(query).get('subject') || form.name.replace(/\.pdf$/i, '');
  const name = form.path ? form.path.split(/[\\/]/).pop() ?? form.name : form.name;
  const e = encodeURIComponent;
  api.openExternal(`mailto:${e(to).replace(/%40/g, '@').replace(/%2C/g, ',')}?subject=${e(subject)}&body=${e(t('The filled form is attached: {name}', { name }))}`);
  if (form.path) api.showInFolder(form.path);
  toast(t('Attach {name} to the email.', { name }), 'info', 8000);
}

async function save(saveAs = false): Promise<boolean> {
  if (!doc) return false;
  if (editor.text.active) editor.text.finish();
  const current = doc;
  const at = current.version();
  try {
    const kept = await keepSignatures(current);
    if (kept === false) return false;
    const { bytes, warnings } = kept
      ? { bytes: kept, warnings: [] as string[] }
      : await withBusy(t('Saving…'), () => exportPdf(current, undefined, { requireCleanUp: true }));
    let path = current.path;
    if (!saveAs && path) {
      try {
        await withBusy(t('Saving…'), () => api.save(path!, bytes));
      } catch (err) {
        // a folder InkLeaf may only read, such as Downloads in the Flatpak:
        // say so and offer Save As straight away instead of just failing
        if (!isReadOnlyFolder(err)) throw err;
        toast(READ_ONLY_MESSAGE(), 'info', 9000);
        path = await api.saveAs(bytes, current.name);
        if (!path) return false;
      }
    } else {
      path = await api.saveAs(bytes, current.name);
      if (!path) return false;
    }
    current.markSaved(fileName(path), path, at);
    autosave.forget(current);
    rememberThumbnail(current);
    toast(t('Saved “{name}”', { name: current.name }), 'success', 2600);
    void api.info().then((info) => countSave(!!info.store, (url) => api.openExternal(url)));
    suggestCompressing(current, bytes.length);
    await showWarnings(warnings);
    return true;
  } catch (err) {
    showError(t('Couldn’t save'), err);
    return false;
  }
}

/**
 * A digitally signed PDF saved as it was opened keeps its own bytes, and so
 * its signatures. Saved with changes, it's rewritten and they no longer hold:
 * that's asked first. Returns the bytes to save, null to save as usual, or
 * false when the person would rather not. XFA forms are left alone: their
 * answers are added after the original bytes, which keeps signatures.
 */
async function keepSignatures(target: EditorDoc): Promise<Uint8Array | null | false> {
  if (xfaOf(target)) return null;
  const state = await signatureState(target, trustedRoots);
  if (!state.checks.length) return null;
  if (target.untouched) return signedFileBytes(target);
  const ok = await confirmDialog(t('Save without the signatures?'),
    t('This PDF is digitally signed. Saved with your changes, it’s written out again, so its {count, plural, one {signature} other {# signatures}} will no longer be valid. The signed original stays as it is if you use Save As and give the copy a new name.', { count: state.checks.length }),
    t('Save Anyway'));
  return ok ? null : false;
}

/** The signatures in the document, or a note that there are none. */
async function signatureDetails(target: EditorDoc) {
  const state = await withBusy(t('Checking the signatures…'), () => signatureState(target, trustedRoots));
  if (!state.checks.length) {
    toast(t('This PDF has no digital signatures.'), 'info');
    return;
  }
  await showSignatureDetails(target, trustedRoots, () => void sigBar.update(doc));
}

/**
 * Signs the document with a certificate and saves the signed copy, which
 * then takes the document's place in its tab. `fixedField` is an XFA form's
 * signature field (the form draws the box; the signature itself is
 * invisible in the PDF).
 */
async function signWithCertificate(target: EditorDoc, fixedField?: string) {
  if (editor.text.active) editor.text.finish();
  const state = await withBusy(t('Checking the signatures…'), () => signatureState(target, trustedRoots));
  if (fixedField && state.checks.some((c) => c.info.field === fixedField)) {
    await showSignatureDetails(target, trustedRoots, () => void sigBar.update(doc));
    return;
  }
  const form = !!xfaOf(target);
  if (state.checks.length && !target.untouched && !form && !(await confirmDialog(t('Sign a changed copy?'),
    t('This PDF is already signed, and it’s been changed since it was opened. Signing saves those changes too, so the earlier signatures will no longer be valid.'),
    t('Sign Anyway')))) return;
  const choice = await askToSign(state, () => api.pickCertificate(), fixedField ?? (form ? newFieldName(state) : undefined));
  if (!choice) return;

  let place: { field: string; page: number; rect: [number, number, number, number] | null };
  if (choice.where.kind === 'field') {
    place = { field: choice.where.field.field, page: choice.where.field.page ?? 0, rect: choice.where.field.rect };
  } else if (choice.where.kind === 'draw') {
    const spot = await placeBox(viewer);
    if (!spot) return;
    place = { field: newFieldName(state), page: Math.max(0, target.pageIndex(spot.pageId)), rect: spot.rect };
  } else {
    const current = viewer.currentPageId ? target.pageIndex(viewer.currentPageId) : 0;
    place = { field: fixedField ?? newFieldName(state), page: Math.max(0, current), rect: null };
  }

  const at = new Date();
  const signed = await withBusy(t('Signing…'), async () => {
    const r = place.rect;
    const picture = r ? await signaturePicture(r[2] - r[0], r[3] - r[1], signatureLines(choice.identity.details.name, at, choice.reason, choice.location), choice.picture) : undefined;
    // the file's own bytes when nothing's been changed, so earlier signatures stay valid
    const base = target.untouched ? signedFileBytes(target) : (await exportPdf(target)).bytes;
    return signBytes(base, choice, place, picture, at);
  });
  const name = `${target.name.replace(/\.pdf$/i, '')} (signed).pdf`;
  const path = await api.saveAs(signed, name);
  if (!path) {
    toast(t('Not signed: nothing was saved.'), 'info');
    return;
  }
  const next = await EditorDoc.open(signed, fileName(path), path);
  if (!form) {
    await next.adoptExistingNotes();
    await next.adoptExistingMarks();
    await next.adoptExistingLinks();
  }
  recheckSignatures(next);
  replaceTabDoc(target, next);
  toast(t('Signed and saved as “{name}”.', { name: fileName(path) }), 'success', 5000);
}

const suggestedCompressing = new WeakSet<EditorDoc>();

/**
 * Scans saved at full scanner resolution make huge files (tens of megabytes
 * a page). Saving keeps what's in the file; Compress is what shrinks it, so
 * say so once per document when a file comes out that big.
 */
function suggestCompressing(target: EditorDoc, size: number) {
  const mb = size / 1048576;
  if (mb < 25 || mb / Math.max(1, target.pages.length) < 2 || suggestedCompressing.has(target)) return;
  suggestedCompressing.add(target);
  toast(t('“{name}” is {size} MB, mostly from pictures or scans stored at full size. Compress can make it much smaller.', { name: target.name, size: Math.round(mb) }), 'info', 9000);
}

/** Closing the window: save every tab with changes, one by one. */
async function saveAllBeforeClose(): Promise<boolean> {
  await autosave.flush();
  for (const tab of tabs.filter((t) => t.doc.dirty)) {
    activate(tab);
    if (!(await save())) return false;
  }
  return true;
}

// --- signatures & images ---------------------------------------------------------

// --- enhancing pages ---------------------------------------------------------------------------

const enhanced = new EnhancedView(viewer);
/** Each open document keeps its own enhancement. */
const enhanceFor = new WeakMap<EditorDoc, Enhance>();
let enhanceOpen: HTMLElement | null = null;

function updateEnhanceButton() {
  const button = document.getElementById('enhance-toggle');
  button?.setAttribute('aria-pressed', String(enhanced.active || !!enhanceOpen));
}

function closeEnhance() {
  // on a phone the panel sits in its own sheet
  (enhanceOpen?.closest('.enhance-sheet') ?? enhanceOpen)?.remove();
  enhanceOpen = null;
  updateEnhanceButton();
}

function toggleEnhance() {
  if (enhanceOpen) return closeEnhance();
  const target = doc!;
  enhanceOpen = enhancePanel({
    view: enhanced,
    remember: (s) => {
      if (isNeutral(s)) enhanceFor.delete(target);
      else enhanceFor.set(target, s);
      updateEnhanceButton();
    },
    saveCopy: (s) => void saveEnhancedCopy(target, s),
    close: closeEnhance,
  });
  if (isMobile()) {
    // a sheet along the bottom; the pages stay in view above it, and can
    // still be scrolled and zoomed while the sliders move
    $('#modal-root').append(h('div', { class: 'modal-backdrop show enhance-sheet' }, enhanceOpen));
  } else {
    $('#workspace').append(enhanceOpen);
  }
  updateEnhanceButton();
  enhanceOpen.querySelector<HTMLElement>('.chip')?.focus();
}

/** Bakes the enhancement into a new PDF, in a new tab; the original stays as it was. */
async function saveEnhancedCopy(source: EditorDoc, s: Enhance) {
  await tool(t('Couldn’t enhance this PDF'), async () => {
    const bytes = await withBusy(t('Enhancing pages…'), async () => {
      const { bytes: current } = await exportPdf(source);
      return enhancedCopy(current, s, (done, total) => progress(t('Enhancing page {page} of {total}…', { page: Math.min(done + 1, total), total })));
    });
    const name = `${source.name.replace(/\.pdf$/i, '')} (enhanced).pdf`;
    const opened = await EditorDoc.open(bytes, name, null);
    opened.markUnsaved();
    closeEnhance();
    addTab(opened);
    const ocr = await confirmDialog(
      t('Enhanced copy ready'),
      t('Its pages are now pictures, so their text can’t be searched or copied yet. Recognise the text now?'),
      t('Recognise text'),
    );
    if (ocr) await tool(t('Text recognition didn’t work'), () => runOcr(opened));
  });
}

async function startSign() {
  editor.setTool('select');
  const picked = await signMenu(api.engine ? engineAnchor() : $('#rail [data-tool="sign"]'));
  if (!picked || !doc) return;
  const asset = await doc.addAsset(picked.dataUrl);
  editor.startPlacement({ assetId: asset.id, width: SIGN_WIDTH[picked.kind], then: 'sign', watermark: picked.watermark });
}

/** A picture from the system clipboard, read the way this platform allows. */
async function clipboardPicture(): Promise<Blob | null> {
  if (api.clipboardPicture) {
    const found = await api.clipboardPicture().catch(() => null);
    return found ? new Blob([found.data as BlobPart], { type: found.type }) : null;
  }
  try {
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find((ty) => ty.startsWith('image/'));
      if (type) return await item.getType(type);
    }
  } catch {
    // no permission, or nothing readable
  }
  return null;
}

/**
 * Pastes a copied picture or screenshot onto the page being read, in the
 * middle of what's on screen, ready to move, resize and turn. False if the
 * clipboard holds no picture.
 */
async function pastePicture(): Promise<boolean> {
  if (!doc || xfaOf(doc)) return false;
  const blob = await clipboardPicture();
  if (!blob || !doc) return false;
  let dataUrl: string;
  try {
    dataUrl = await imageFileToDataUrl(blob);
  } catch {
    toast(t('That picture couldn’t be read.'), 'error');
    return true;
  }
  const target = doc;
  const asset = await target.addAsset(dataUrl);
  const pageId = viewer.currentPageId ?? target.pages[0]?.id;
  const page = pageId ? target.page(pageId) : null;
  if (!page || target !== doc) return true;
  const angle = target.displayRotation(page);
  const box = target.viewBox(page);
  const shown = target.displaySize(page);
  // 96 dots per inch, like a screenshot shown at its real size, but never more than half the page
  let lw = (asset.width * 72) / 96, lh = (asset.height * 72) / 96;
  const fit = Math.min(1, (shown.width * 0.5) / lw, (shown.height * 0.5) / lh);
  lw *= fit;
  lh *= fit;
  const sideways = angle % 180 !== 0;
  const w = sideways ? lh : lw, h = sideways ? lw : lh;
  const centre = viewer.visibleCentre(page.id) ?? { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  const x = Math.min(Math.max(centre.x - w / 2, box.x), box.x + box.w - w);
  const y = Math.min(Math.max(centre.y - h / 2, box.y), box.y + box.h - h);
  const annot: ImageAnnot = { id: newId('img'), type: 'image', angle, asset: asset.id, x, y, w, h };
  target.addAnnot(page.id, annot);
  target.commit();
  editor.setTool('select');
  editor.select({ pageId: page.id, id: annot.id });
  return true;
}

async function startImage() {
  editor.setTool('select');
  const dataUrl = await pickImage();
  if (!dataUrl || !doc) return;
  const asset = await doc.addAsset(dataUrl);
  const page = viewer.currentPageId ? doc.page(viewer.currentPageId) : doc.pages[0];
  const pageWidth = page ? doc.displaySize(page).width : 595;
  // treat the image as 96 dpi, but never wider than half the page
  const width = Math.min((asset.width * 72) / 96, pageWidth * 0.5);
  editor.startPlacement({ assetId: asset.id, width, then: 'image' });
}

forms.addEventListener('sign-field', async (event) => {
  const { pageId, rect } = (event as CustomEvent<SignFieldRequest>).detail;
  const signed = await chooseSignature();
  if (!signed || !doc) return;
  const target = doc;
  const asset = await target.addAsset(signed.dataUrl);
  const page = target.page(pageId)!;
  const angle = doc.displayRotation(page);
  const sideways = angle % 180 !== 0;
  // fit the signature inside the field, keeping its proportions
  const ratio = asset.width / asset.height;
  const fieldW = sideways ? rect.h : rect.w, fieldH = sideways ? rect.w : rect.h;
  let lw = fieldW * 0.95, lh = lw / ratio;
  if (lh > fieldH * 0.9) {
    lh = fieldH * 0.9;
    lw = lh * ratio;
  }
  const w = sideways ? lh : lw, h = sideways ? lw : lh;
  const annot: ImageAnnot = {
    id: newId('img'), type: 'image', angle, asset: asset.id,
    x: rect.x + (rect.w - w) / 2, y: rect.y + (rect.h - h) / 2, w, h,
  };
  target.addAnnot(pageId, annot);
  // signed and watermarked in one step, so one undo takes both away
  if (signed.watermark) await setWatermark(target, pageId, annot, signed.watermark);
  target.commit();
  if (target !== doc) return;
  editor.setTool('select');
  editor.select({ pageId, id: annot.id });
});

// --- page commands -----------------------------------------------------------------

async function deletePages(ids: string[]) {
  if (!doc || !ids.length) return;
  if (ids.length >= doc.pages.length) {
    toast(t('A PDF needs at least one page.'), 'error');
    return;
  }
  if (ids.length > 1 && !(await confirmDialog(t('{count, plural, one {Delete # page?} other {Delete # pages?}}', { count: ids.length }), isMobile() ? t('You can undo this.') : t('You can undo this with Ctrl+Z.'), t('Delete'), true))) return;
  const first = doc.pageIndex(ids[0]) + 1;
  doc.deletePages(ids);
  thumbs.selected.clear();
  toast(ids.length === 1 ? (isMobile() ? t('Deleted page {page}. Tap Undo to bring it back.', { page: first }) : t('Deleted page {page}. Press Ctrl+Z to undo.', { page: first })) : t('{count, plural, one {Deleted # page.} other {Deleted # pages.}}', { count: ids.length }));
}

thumbs.addEventListener('delete', (e) => deletePages((e as CustomEvent<string[]>).detail));
thumbs.addEventListener('insert-files', async (e) => {
  const { files, index } = (e as CustomEvent<{ files: File[]; index: number }>).detail;
  if (!doc) return;
  const picked = await Promise.all(files.map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })));
  await withBusy(t('Inserting pages…'), () => insertPdfFiles(doc!, picked, index));
});
thumbs.addEventListener('move', async (e) => {
  const { ids, index } = (e as CustomEvent<{ ids: string[]; index: number }>).detail;
  doc?.movePages(ids, index);
});

function afterCurrentIndex() {
  if (!doc) return 0;
  const id = viewer.currentPageId;
  return id ? doc.pageIndex(id) + 1 : doc.pages.length;
}

// --- commands ------------------------------------------------------------------------

function isTyping() {
  const el = document.activeElement;
  return !!el?.closest('input, textarea, select, [contenteditable="true"]');
}

type Command = AppCommand | 'prev-page' | 'next-page';

// --- reading direction ----------------------------------------------------------------
//
// Books bound on the right (Chinese, Japanese and Korean vertical text,
// Arabic, Hebrew…) read right to left, so their two-page view puts the first
// page of each pair on the right. Each document remembers its own choice;
// one never chosen follows what the PDF itself asks for, if anything.

const DIRECTIONS_KEY = 'inkleaf.rtl';

/** The documents someone chose a direction for, by file (or name), oldest first. */
function chosenDirections(): Record<string, boolean> {
  try {
    const saved = JSON.parse(localStorage.getItem(DIRECTIONS_KEY) ?? '{}');
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

const directionKey = (d: EditorDoc) => d.path ?? `name:${d.name}`;

function rememberDirection(d: EditorDoc, rtl: boolean) {
  const all = chosenDirections();
  delete all[directionKey(d)];
  all[directionKey(d)] = rtl;
  // only the most recent few hundred are worth keeping
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete all[k];
  try { localStorage.setItem(DIRECTIONS_KEY, JSON.stringify(all)); } catch { /* fine: it's just not remembered */ }
}

/** Whether a document reads right to left: as chosen before, or as the PDF says (its /Direction /R2L). */
async function readingDirection(d: EditorDoc): Promise<boolean> {
  const chosen = chosenDirections()[directionKey(d)];
  if (typeof chosen === 'boolean') return chosen;
  try {
    const prefs: unknown = await d.sources.get(d.mainSource)?.pdf.getViewerPreferences();
    const direction = prefs instanceof Map ? prefs.get('Direction') : (prefs as { Direction?: string } | null)?.Direction;
    return direction === 'R2L';
  } catch {
    return false;
  }
}

/** Only for XFA forms (xfa-data.ts). */
const FORM_DATA = new Set<Command>(['form-data-import', 'form-data-export']);

const NO_DOC_NEEDED = new Set<Command>([
  'new', 'open', 'about', 'shortcuts', 'close', 'close-tab', 'new-window', 'quit', 'fullscreen', 'devtools',
  'theme-system', 'theme-light', 'theme-dark', 'images-to-pdf', 'convert-to-pdf', 'check-updates', 'default-app', 'receive-code', 'receive-file', 'toggle-autosave', 'open-backups', 'open-github', 'open-discord', 'open-reddit', 'report-problem', 'donate', 'get-started',
  'web-to-pdf', 'scan-to-pdf', 'repair', 'unlock', 'ai-settings', 'all-tools', 'language', 'terms', 'privacy', 'link-pair',
  'app-settings', 'combine-files', 'toggle-ribbon', 'select-all',
  // a folder can be searched, or run through batch steps, before any file is open
  'search-folder', 'batch-steps',
]);

/** Runs one of the bigger tools, turning failures into a readable dialog. */
async function tool(title: string, work: () => Promise<unknown>) {
  if (editor.text.active) editor.text.finish();
  try {
    await work();
  } catch (err) {
    showError(title, err);
  }
}

async function run(command: Command) {
  closeMenu();
  if (!supports(command)) return;
  if (isModalOpen() && !['undo', 'redo', 'copy', 'cut', 'paste', 'select-all'].includes(command)) return;
  if (!NO_DOC_NEEDED.has(command) && !doc) return;

  switch (command) {
    case 'new': return newBlank();
    case 'open': {
      const picked = await api.openDialog().catch((err) => (showError(t('Couldn’t open this file'), err), null));
      if (!picked) return;
      // each in its own tab, in the order picked; the last one ends up in front
      for (const file of picked.files) await openFile(file);
      if (picked.failed.length === 1) showError(t('Couldn’t open this file'), new Error(`${picked.failed[0].name}: ${picked.failed[0].message}`));
      else if (picked.failed.length) showError(t('Couldn’t open some of these files'), new Error(picked.failed.map((f) => `${f.name}: ${f.message}`).join('\n')));
      return;
    }
    case 'save': return void save();
    case 'save-as': return void save(true);
    case 'save-regular': return tool(t('Couldn’t make a regular PDF'), () => saveRegular(doc!));
    case 'form-data-import': return tool(t('Couldn’t import the form data'), () => importFormData(doc!));
    case 'form-data-export': return tool(t('Couldn’t export the form data'), () => exportFormData(doc!));
    case 'sign-certificate': return tool(t('Couldn’t sign'), () => signWithCertificate(doc!));
    case 'signatures': return tool(t('Couldn’t check the signatures'), () => signatureDetails(doc!));
    case 'close':
    case 'close-tab':
      if (activeTab) await closeTab(activeTab);
      else window.close();
      return;
    case 'next-tab': return cycleTab(1);
    case 'prev-tab': return cycleTab(-1);

    case 'new-window':
    case 'quit':
    case 'fullscreen':
    case 'devtools':
      return api.windowCommand(command);
    case 'theme-system':
    case 'theme-light':
    case 'theme-dark':
      currentTheme = command.slice(6) as 'system' | 'light' | 'dark';
      api.setTheme(currentTheme);
      return;

    case 'undo':
    case 'redo':
      if (isTyping()) return api.nativeEdit(command);
      if (editor.text.active) editor.text.finish();
      return command === 'undo' ? doc!.undo() : doc!.redo();
    case 'copy':
    case 'cut':
    case 'paste':
      if (isTyping() || isModalOpen()) return api.nativeEdit(command);
      // words selected on the pages copy as plain text, every picked page's
      if (command === 'copy' && pageTextSelection()) {
        if (!(await copySelectedText())) api.nativeEdit('copy');
        return;
      }
      if (command === 'paste') return void pastePicture().then((done) => done || editor.paste());
      if (editor.copySelected(command === 'cut')) api.forgetClipboardPicture?.();
      return;
    case 'delete':
      if (isTyping()) return;
      if (!editor.deleteSelected() && thumbs.selected.size) deletePages(thumbs.chosenPages());
      return;
    case 'duplicate': return void editor.duplicateSelected();
    case 'select-all-pages': return thumbs.selectAll();
    case 'select-all':
      // in a box being typed into, its own text; in the page list, every page; otherwise every page's words
      if (isTyping() || isModalOpen()) return api.nativeEdit('selectAll');
      if (!doc) return;
      if (document.activeElement?.closest('#thumbs, .thumbs')) return thumbs.selectAll();
      if (editor.tool !== 'select' && editor.tool !== 'highlight') editor.setTool('select');
      return selectAllText(viewer.pagesEl);

    case 'zoom-in': return viewer.setScale(nextZoom(1));
    case 'zoom-out': return viewer.setScale(nextZoom(-1));
    case 'zoom-reset': return viewer.setScale(1);
    case 'zoom-fit-width': return viewer.fitWidth();
    case 'zoom-fit-page': return viewer.fitPage();
    case 'toggle-sidebar':
    case 'toggle-inspector': {
      if (command === 'toggle-inspector' && narrowWindow()) {
        // a narrow window: the panel slides in over the page, and isn't remembered
        setPanelOver(!$('#app').classList.contains('inspector-over'));
        panelOpenedForSelection = false;
        return;
      }
      const cls = command === 'toggle-sidebar' ? 'sidebar-hidden' : 'inspector-hidden';
      const hidden = $('#app').classList.toggle(cls);
      if (isMobile()) {
        // on a phone the panels are drawers over the page: one at a time
        if (!hidden) $('#app').classList.add(cls === 'sidebar-hidden' ? 'inspector-hidden' : 'sidebar-hidden');
      } else {
        try { localStorage.setItem(`inkleaf.${cls}`, hidden ? '1' : ''); } catch { /* fine */ }
      }
      updatePanelButtons();
      viewer.layout();
      return;
    }

    case 'insert-pdf': {
      const files = await api.pickPdfs();
      if (files.length) await withBusy(t('Inserting pages…'), () => insertPdfFiles(doc!, files, afterCurrentIndex()));
      return;
    }
    case 'insert-scan': {
      // scanned pages go in after the page on screen
      const target = doc!;
      const at = afterCurrentIndex();
      const { scanDialog } = await import('./scan');
      const scanned = await scanDialog({ insert: true });
      if (!scanned) return;
      const had = target.pages.length;
      try {
        const bytes = await withBusy(t('Making the pages…'), () => scanned.make(progress));
        await withBusy(t('Inserting pages…'), () => insertPdfFiles(target, [{ name: 'Scan.pdf', data: bytes }], at));
      } catch (err) {
        return showError(t('Couldn’t add the scanned pages'), err);
      }
      // insertPdfFiles reports a file it can't use and carries on, so nothing may have come in
      if (target.pages.length <= had) return;
      if (target === doc) viewer.scrollToPage(target.pages[at].id);
      if (scanned.ocr) await tool(t('Text recognition didn’t work'), () => runOcr(target));
      return;
    }
    case 'insert-blank': {
      const page = await insertBlankPage(doc!, viewer.currentPageId);
      viewer.scrollToPage(page.id);
      return;
    }
    case 'extract':
      return extractPages(doc!, thumbs.chosenPages()).catch((err) => showError(t('Couldn’t extract pages'), err));
    case 'split':
      return splitDocument(doc!).catch((err) => showError(t('Couldn’t split the document'), err));
    case 'rotate-left': return doc!.rotatePages(thumbs.chosenPages(), -90);
    case 'rotate-right': return doc!.rotatePages(thumbs.chosenPages(), 90);
    case 'rotate-pages': {
      const pageId = viewer.currentPageId ?? doc!.pages[0]?.id;
      if (pageId) void rotateWindow(doc!, pageId, thumbs.chosenPages());
      return;
    }
    case 'delete-pages': return deletePages(thumbs.chosenPages());

    case 'prev-page':
    case 'next-page': {
      const index = viewer.currentPageId ? doc!.pageIndex(viewer.currentPageId) : 0;
      const target = doc!.pages[index + (command === 'next-page' ? 1 : -1)];
      if (target) viewer.scrollToPage(target.id);
      return;
    }

    case 'search-folder': {
      // with no file open, the sidebar gets its own column just for this (styles.css)
      $('#app').classList.add('folder-search');
      showSide('search');
      return searchPanel.focus();
    }
    case 'find': {
      // text picked on the page becomes the search; text in a box being typed into doesn't
      const picked = isTyping() ? '' : window.getSelection()?.toString().trim();
      return findBar.open(picked && !picked.includes('\n') ? picked : undefined);
    }
    case 'print': {
      if (editor.text.active) editor.text.finish();
      try {
        const target = doc!;
        const current = Math.max(0, target.pages.findIndex((p) => p.id === viewer.currentPageId));
        await withBusy(t('Preparing to print…'), () => printDocument(target,
          (done, total) => progress(t('Preparing page {page} of {total} for printing…', { page: Math.min(done + 1, total), total })),
          current,
          // the preview is a dialog of its own, so the busy cover steps aside for it
          () => busy(false)));
      } catch (err) {
        showError(t('Couldn’t print'), err);
      }
      return;
    }
    case 'enhance': return toggleEnhance();
    case 'compress': return tool(t('Couldn’t compress this PDF'), () => compressDialog(doc!, toolHost));
    case 'batch-steps': return tool(t('Batch steps didn’t work'), async () => {
      const { batchStepsDialog } = await import('./macros-dialog');
      const { blankPdf } = await import('./page-tools');
      // the documents a run opens are never shown: each is opened, changed, written out and let go
      await batchStepsDialog(toolHost, {
        scratch: async () => EditorDoc.open(await blankPdf(595, 842), 'blank.pdf', null),
        open: (bytes, name) => EditorDoc.open(bytes, name, null),
        export: async (d) => (await exportPdf(d, undefined, { requireCleanUp: true })).bytes,
      });
    });
    case 'prepare-to-send': return tool(t('Couldn’t prepare the copy'), async () => (await import('./prepare-to-send')).prepareToSendDialog(doc!, toolHost));
    case 'protect': return tool(t('Couldn’t protect this PDF'), () => protectDialog(doc!, toolHost));
    case 'secure-share': return tool(t('Couldn’t lock this PDF'), () => secureShareDialog(doc!, toolHost));
    case 'receive-code': return receiveCodeDialog();
    case 'receive-file': return receiveFileDialog((data, name) => openFile({ name: /\.pdf$/i.test(name) ? name : `${name}.pdf`, path: null, data }), withBusy);
    case 'decor': return tool(t('Couldn’t add that'), () => decorDialog(doc!));
    case 'repeated-parts': return tool(t('Couldn’t look for repeated parts'), async () => {
      const { repeatedPartsDialog } = await import('./repeated-parts');
      const added = await repeatedPartsDialog(doc!, withBusy, progress);
      if (added) toast(t('{count, plural, one {Added # box. Undo takes it away.} other {Added # boxes. Undo takes them all away.}}', { count: added }), 'success');
    });
    case 'remove-decor': return doc!.setDecor(NO_DECOR);
    case 'images-to-pdf': return tool(t('Couldn’t make a PDF from those pictures'), () => imagesToPdf(toolHost));
    case 'toggle-ribbon': return setLayout(!usingRibbon(), true);
    case 'object-filter-all':
    case 'object-filter-text':
    case 'object-filter-image':
    case 'object-filter-shape':
    case 'object-filter-shading': {
      const filter = command.slice('object-filter-'.length) as 'all' | 'text' | 'image' | 'shape' | 'shading';
      if (editor.tool !== 'object') editor.setTool('object');
      editor.setObjectFilter(filter);
      return;
    }
    case 'combine-files': {
      const files = await api.pickPdfs(t('Choose the PDFs to combine'));
      if (files.length) await combineFiles({ name: files.length > 1 ? t('Combined.pdf') : files[0].name, files: files.map((f) => ({ ...f, path: null })) });
      return;
    }
    case 'convert-to-pdf': {
      const files = await api.pickConvertible();
      if (files.length) await convertFiles(files);
      return;
    }
    case 'convert-from-pdf': return tool(t('Couldn’t convert this PDF'), () => convertFromPdf(doc!));
    case 'web-to-pdf': return tool(t('Couldn’t make a PDF of that page'), webToPdf);
    case 'scan-to-pdf': return tool(t('Couldn’t make the scan'), scanToPdf);
    case 'repair': return tool(t('Couldn’t repair the PDF'), () => repairFile());
    case 'unlock': return tool(t('Couldn’t unlock the PDF'), unlockFile);
    case 'pdf-to-pdfa': return tool(t('Couldn’t make a PDF/A'), () => saveAsPdfA(doc!));
    case 'ai-settings': return tool(t('Couldn’t change the AI settings'), async () => void (await aiTools()).aiSettings());
    case 'ai-summarize': return tool(t('Couldn’t summarize this PDF'), async () => (await aiTools()).summarize(doc!, aiHost));
    case 'ai-translate': return tool(t('Couldn’t translate this PDF'), async () => (await aiTools()).translate(doc!, aiHost));
    case 'ai-ask': return tool(t('Couldn’t open Ask this PDF'), async () => (await askModule()).openAsk(askHost));
    case 'all-tools': return tool(t('Something went wrong'), openAllTools);
    case 'link-pair': return tool(t('Couldn’t connect'), async () => (await import('./link-ui')).linkDialog());
    case 'link-send': {
      const current = doc!;
      if (editor.text.active) editor.text.finish();
      return tool(isMobile() ? t('Couldn’t send it to the computer') : t('Couldn’t send it to the phone'), async () =>
        (await import('./link-ui')).sendToDevice(current.name, async () => (await withBusy(t('Making PDF…'), () => exportPdf(current, undefined, { requireCleanUp: true }))).bytes));
    }
    case 'share': {
      const current = doc!;
      if (editor.text.active) editor.text.finish();
      return tool(t('Couldn’t share it'), async () => {
        const { bytes } = await withBusy(t('Making PDF…'), () => exportPdf(current, undefined, { requireCleanUp: true }));
        await api.shareFile?.(bytes, current.name);
      });
    }
    case 'language': return tool(t('Couldn’t change the language'), chooseLanguage);
    case 'app-settings': return tool(t('Couldn’t open Settings'), async () => (await import('./desktop-settings')).desktopSettingsDialog());
    case 'terms': return tool(t('Couldn’t show the terms'), () => showLegal('terms'));
    case 'privacy': return tool(t('Couldn’t show the privacy policy'), () => showLegal('privacy'));
    case 'pdf-to-images': return tool(t('Couldn’t export the pages'), () => pdfToImages(doc!, toolHost));
    case 'pdf-to-word': return tool(t('Couldn’t export to Word'), () => exportWord(doc!));
    case 'ocr': return tool(t('Text recognition didn’t work'), () => runOcr(doc!));
    case 'compare': return tool(t('Couldn’t compare'), () => compareWith(doc!));
    case 'form-builder': return editor.setTool('field');
    case 'link': return editor.setTool('link');
    case 'crop': return editor.setTool('crop');
    case 'uncrop-page':
      if (viewer.currentPageId) doc!.setCrop([viewer.currentPageId], null);
      return;
    case 'uncrop-all': return doc!.setCrop(doc!.pages.map((p) => p.id), null);
    case 'crop-exact': {
      const pageId = viewer.currentPageId ?? doc!.pages[0]?.id;
      if (pageId) void cropWindow(doc!, pageId);
      return;
    }
    case 'mode-continuous':
    case 'mode-spread':
    case 'mode-single': {
      const mode = command.slice(5) as ReadingMode;
      viewer.setMode(mode);
      try { localStorage.setItem('inkleaf.mode', mode); } catch { /* fine */ }
      return;
    }
    case 'reading-rtl': {
      const rtl = !viewer.rtl;
      if (activeTab) activeTab.rtl = rtl;
      rememberDirection(doc!, rtl);
      viewer.setRtl(rtl);
      // it only shows in the two-page view, so turning it on goes there
      if (rtl && viewer.mode !== 'spread') run('mode-spread');
      updateChrome();
      return;
    }
    case 'toggle-autosave':
      autosave.setEnabled(!autosave.enabled);
      toast(autosave.enabled ? t('Auto-save is on. Documents you’ve saved before are kept saved as you work.') : (isMobile() ? t('Auto-save is off. Save with the save button.') : t('Auto-save is off. Save with Ctrl+S.')), 'info', 4500);
      return;
    case 'open-backups': return api.listBackups ? backupsDialog() : api.openBackups();
    case 'open-github': return api.openExternal(REPO_URL);
    case 'open-discord': return api.openExternal(DISCORD_URL);
    case 'open-reddit': return api.openExternal(REDDIT_URL);
    case 'get-started': return tool(t('Couldn’t open Get Started'), async () => {
      const [{ getStarted }, info] = await Promise.all([import('./get-started'), api.info()]);
      await getStarted(api, !!info.store);
    });
    case 'report-problem': return api.openExternal(ISSUES_URL);
    case 'donate': return api.openExternal(DONATE_URL || REPO_URL);
    case 'show-comments': return showSide('comments');
    case 'show-bookmarks': return showSide('bookmarks');
    case 'check-updates': return api.checkForUpdates();
    case 'default-app': return makeDefaultFromMenu();

    case 'shortcuts': return showShortcuts();
    case 'about': return showAbout();
  }
}

// --- the bigger tools --------------------------------------------------------------------

/** Converts files to PDF and opens each as a new tab. */
/**
 * Several files made into one new PDF, in the order given: PDFs as they
 * are, pictures and documents converted first (File Explorer's "Combine"
 * and "Make a PDF", or several pictures dropped on Inkleaf's icon).
 */
async function combineFiles(request: CombineRequest) {
  const { convertToPdf } = await import('./to-pdf');
  const pdfs: { name: string; data: Uint8Array }[] = [];
  const notes = new Set<string>();
  for (const file of request.files) {
    if (/\.pdf$/i.test(file.name)) {
      pdfs.push(file);
      continue;
    }
    try {
      const result = await withBusy(t('Converting “{name}”…', { name: file.name }), () => convertToPdf(file, progress));
      result.notes.forEach((n) => notes.add(n));
      pdfs.push({ name: file.name.replace(/\.[^.]+$/, '.pdf'), data: result.bytes });
    } catch (err) {
      showError(t('Couldn’t convert “{name}”', { name: file.name }), err);
    }
  }
  if (!pdfs.length) return;
  try {
    const combined = await withBusy(t('Combining {count, plural, one {# file} other {# files}}…', { count: pdfs.length }), async () => {
      const first = await withUnlocked(pdfs[0].data, pdfs[0].name, async (bytes) => EditorDoc.open(bytes, request.name, null));
      if (!first) return null;
      if (pdfs.length > 1) await insertPdfFiles(first, pdfs.slice(1), first.pages.length);
      return first;
    });
    if (!combined) return;
    // it only exists in Inkleaf so far: closing should offer to save it
    combined.markUnsaved();
    addTab(combined);
    toast(t('{count, plural, one {# file} other {# files}} combined into “{name}”. Save it to keep it.', { count: pdfs.length, name: request.name }), 'info', 7000);
  } catch (err) {
    showError(t('Couldn’t combine the files'), err);
  }
  if (notes.size) toast([...notes].join(' '), 'info', 9000);
}

async function convertFiles(files: { name: string; data: Uint8Array }[]) {
  const { convertToPdf } = await import('./to-pdf');
  const notes = new Set<string>();
  for (const file of files) {
    try {
      const result = await withBusy(t('Converting “{name}”…', { name: file.name }), () => convertToPdf(file, progress));
      result.notes.forEach((n) => notes.add(n));
      const opened = await EditorDoc.open(result.bytes, file.name.replace(/\.[^.]+$/, '.pdf'), null);
      // it only exists in Inkleaf so far: closing should offer to save it
      opened.markUnsaved();
      addTab(opened);
    } catch (err) {
      showError(t('Couldn’t convert “{name}”', { name: file.name }), err);
    }
  }
  if (notes.size) toast([...notes].join(' '), 'info', 9000);
}

type ExportFormat = 'docx' | 'xlsx' | 'pptx' | 'images' | 'pdfa' | 'txt' | 'md' | 'html';

/** "Convert PDF to…": pick a format, then convert the open document (with its edits). */
async function convertFromPdf(target: EditorDoc, initial: ExportFormat = 'docx') {
  const formats: { value: ExportFormat; title: string; detail: string; icon: string }[] = [
    { value: 'docx', title: t('Word'), detail: t('Editable text with headings, paragraphs and pictures.'), icon: 'file-text' },
    { value: 'xlsx', title: t('Excel'), detail: t('Tables become rows and columns, one sheet per page. Numbers stay numbers.'), icon: 'table' },
    { value: 'pptx', title: t('PowerPoint'), detail: t('One slide per page, exactly as it looks. Page text goes in the notes.'), icon: 'presentation' },
    { value: 'images', title: t('Pictures'), detail: t('Each page as a PNG or JPEG.'), icon: 'file-image' },
    { value: 'pdfa', title: t('PDF/A'), detail: t('The archiving standard: fonts built in, nothing that can stop it opening in years to come.'), icon: 'archive' },
    { value: 'txt', title: t('Plain text'), detail: t('Just the words, for pasting anywhere.'), icon: 'type' },
    { value: 'md', title: t('Markdown'), detail: t('Text with headings, bold and italic, for notes apps and websites.'), icon: 'hash' },
    { value: 'html', title: t('Web page'), detail: t('A single HTML file that opens in any browser.'), icon: 'globe' },
  ];
  let chosen = initial;
  const list = h('div', { class: 'format-grid', role: 'radiogroup' }, ...formats.map((f) => {
    const input = h('input', { type: 'radio', name: 'format', value: f.value, checked: f.value === chosen });
    input.addEventListener('change', () => (chosen = f.value));
    return h('label', { class: 'format-card' }, input, icon(f.icon), h('span', {}, h('strong', {}, f.title), h('span', {}, f.detail)));
  }));
  const go = await modal({
    title: t('Convert PDF to…'),
    wide: true,
    body: h('div', {}, h('p', { class: 'modal-text' }, t('Makes a new file from this document, including your edits. The PDF itself isn’t changed.')), list),
    buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Convert…'), value: 'ok', primary: true }],
  });
  if (go !== 'ok') return;
  if (chosen === 'images') return pdfToImages(target, toolHost);
  if (chosen === 'docx') return exportWord(target);
  if (chosen === 'pdfa') return saveAsPdfA(target);

  const base = target.name.replace(/\.pdf$/i, '');
  const saved: Record<string, string> = {
    xlsx: t('Saved the Excel workbook.'), pptx: t('Saved the PowerPoint presentation.'), txt: t('Saved the text file.'),
    md: t('Saved the Markdown file.'), html: t('Saved the web page.'),
  };
  const bytes = await withBusy(t('Reading the document…'), async () => {
    const [formats, { exportPdf }, { loadPdf }] = await Promise.all([import('./export-formats'), import('./exporter'), import('./pdf')]);
    const pdf = await loadPdf((await exportPdf(target)).bytes);
    const step = (n: number, total: number) => progress(t('Converting page {n} of {total}…', { n, total }));
    try {
      const text = (s: string) => new TextEncoder().encode(s);
      switch (chosen) {
        // awaited here, so the PDF isn't closed (below) while still being read
        case 'xlsx': return await formats.pdfToExcel(pdf, step);
        case 'pptx': return await formats.pdfToPowerPoint(pdf, base, step);
        case 'txt': return text(await formats.pdfToText(pdf, step));
        case 'md': return text(await formats.pdfToMarkdown(pdf, step));
        default: return text(await formats.pdfToHtml(pdf, base, step));
      }
    } finally {
      pdf.loadingTask.destroy();
    }
  });
  const path = await api.saveCopy(bytes, `${base}.${chosen}`, chosen as Exclude<ExportFormat, 'images' | 'pdfa'>);
  if (path) toast(saved[chosen], 'success');
}

/** The PDF/A-2b archiving format. */
async function saveAsPdfA(target: EditorDoc) {
  const result = await withBusy(t('Making a PDF/A…'), async () => {
    const [{ toPdfA }] = await Promise.all([import('./pdfa')]);
    const { bytes } = await exportPdf(target, undefined, { requireCleanUp: true });
    return toPdfA(bytes, target.name.replace(/\.pdf$/i, ''));
  });
  const path = await api.saveCopy(result.bytes, `${target.name.replace(/\.pdf$/i, '')} (PDF-A).pdf`, 'pdf');
  if (!path) return;
  if (result.warnings.length) {
    await modal({
      title: t('Saved as PDF/A, with notes'),
      body: h('div', {}, h('p', { class: 'modal-text' }, t('The file was saved. A few things in it may not meet the standard strictly:')),
        h('ul', { class: 'modal-list' }, ...result.warnings.map((w) => h('li', {}, w)))),
    });
  } else {
    toast(result.fontsEmbedded
      ? t('{count, plural, one {Saved as PDF/A, with # font built in.} other {Saved as PDF/A, with # fonts built in.}}', { count: result.fontsEmbedded })
      : t('Saved as PDF/A.'), 'success');
  }
}

async function webToPdf() {
  const address = h('input', { class: 'field-input', type: 'url', placeholder: 'https://example.com/page', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement;
  const error = h('p', { class: 'field-error' });
  const choice = await modal({
    title: t('Web page to PDF'),
    body: h('div', {},
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, t('Web address')), address,
        h('span', { class: 'field-hint' }, t('The page loads privately, without your logins or cookies, and is printed onto A4 pages.'))),
      error,
      h('p', { class: 'field-hint' }, t('Have an .html file instead? Use Convert to PDF.'))),
    buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Make PDF'), value: 'ok', primary: true }],
    validate: (value) => {
      if (value !== 'ok') return true;
      if (!address.value.trim()) {
        error.textContent = t('Type or paste a web address.');
        return false;
      }
      return true;
    },
  });
  if (choice !== 'ok') return;
  const { pdf, title } = await withBusy(t('Loading the page…'), () => api.urlToPdf(address.value.trim()));
  const safe = title.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || t('Web page');
  const opened = await EditorDoc.open(pdf, `${safe}.pdf`, null);
  opened.markUnsaved();
  addTab(opened);
}

async function scanToPdf() {
  const { scanDialog } = await import('./scan');
  const scanned = await scanDialog();
  if (!scanned) return;
  const bytes = await withBusy(t('Making the PDF…'), () => scanned.make(progress));
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '.');
  const opened = await EditorDoc.open(bytes, `Scan ${stamp}.pdf`, null);
  opened.markUnsaved();
  addTab(opened);
  if (scanned.ocr) await tool(t('Text recognition didn’t work'), () => runOcr(opened));
}

const REPAIR_NOTES: Record<'rebuilt' | 'reread' | 'redrawn', string> = {
  rebuilt: msg('Repaired. The file’s index was rebuilt, and everything in it was kept.'),
  reread: msg('Repaired. InkLeaf PDF read back everything it could; give the pages a quick check.'),
  redrawn: msg('Repaired by redrawing each page. The text can’t be selected any more: run Recognise Text (OCR) to bring that back.'),
};

/** Repairs a damaged PDF (picked now, or one that just failed to open) into a new tab. */
async function repairFile(file?: { name: string; data: Uint8Array }) {
  if (!file) {
    [file] = await api.pickPdfs(t('Choose a damaged PDF to repair'));
    if (!file) return;
  }
  const { repairPdf } = await import('./repair');
  const result = await withBusy(t('Repairing…'), () => repairPdf(file!.data, progress));
  const opened = await EditorDoc.open(result.bytes, file.name.replace(/(\.pdf)?$/i, ' (repaired).pdf'), null);
  opened.markUnsaved();
  addTab(opened);
  toast(`${t(REPAIR_NOTES[result.method])} ${t('{count, plural, one {# page recovered.} other {# pages recovered.}}', { count: result.pages })}`, 'success', 9000);
}

/** Saves a copy of a password-protected PDF without its password. */
async function unlockFile() {
  const [file] = await api.pickPdfs(t('Choose a protected PDF to unlock'));
  if (!file) return;
  const done = await withUnlocked(file.data, file.name, async (bytes, wasProtected) => {
    if (!wasProtected) {
      await modal({ title: t('Nothing to unlock'), body: t('“{name}” doesn’t have a password or any restrictions.', { name: file.name }) });
      return 'none' as const;
    }
    const opened = await EditorDoc.open(bytes, file.name, null);
    const { bytes: plain } = await withBusy(t('Unlocking…'), () => exportPdf(opened));
    opened.destroy();
    const path = await api.saveCopy(plain, file.name.replace(/(\.pdf)?$/i, ' (unlocked).pdf'), 'pdf');
    return path ? ('saved' as const) : ('none' as const);
  });
  if (done === 'saved') toast(t('Saved an unlocked copy. The original still has its password.'), 'success');
}

let aiModule: Promise<typeof import('./ai-tools')> | null = null;
const aiTools = () => (aiModule ??= import('./ai-tools'));
const aiHost = {
  withBusy,
  progress,
  openDoc: (opened: EditorDoc) => addTab(opened),
  currentPageId: () => viewer.currentPageId,
};

let askLoaded: Promise<typeof import('./ask')> | null = null;
const askModule = () => (askLoaded ??= import('./ask'));
const askHost = {
  doc: () => doc,
  goToPage: (target: EditorDoc, index: number) => {
    const page = target.pages[index];
    if (target === doc && page) viewer.scrollToPage(page.id);
  },
  aiSettings: async () => (await aiTools()).aiSettings(),
};

// --- terms and privacy ---------------------------------------------------------------------

/** The interface language: the computer's, or one picked from the list. */
async function chooseLanguage() {
  const [{ UI_LANGUAGES }, { LANGUAGES }] = await Promise.all([import('../shared/i18n'), import('../shared/languages')]);
  const current = await api.languageChoice();
  let chosen = current;
  const option = (value: string, title: string, sub?: string, lang?: string) => {
    const input = h('input', { type: 'radio', name: 'ui-language', value, checked: value === current });
    input.addEventListener('change', () => (chosen = value));
    return h('label', { class: 'lang-option' }, input,
      h('span', {}, h('strong', { lang: lang ?? '' }, title), sub ? h('span', {}, sub) : ''));
  };
  const english = (code: string) => {
    try {
      return new Intl.DisplayNames([currentLocale()], { type: 'language' }).of(code) ?? code;
    } catch {
      return code;
    }
  };
  const list = h('div', { class: 'lang-grid', role: 'radiogroup' },
    option('system', t('Match my computer'), t('Uses your system’s language when InkLeaf PDF has it')),
    ...UI_LANGUAGES.map((code) => {
      const lang = LANGUAGES.find((l) => l.code === code);
      const native = lang?.native ?? code;
      const local = english(code);
      return option(code, native, local !== native ? local : undefined, code);
    }));
  const go = await modal({
    title: t('Language'),
    wide: true,
    body: h('div', {}, h('p', { class: 'modal-text' }, t('The language for InkLeaf PDF’s menus and messages. InkLeaf PDF restarts to switch; you’ll be asked to save any changes first.')), list),
    buttons: [{ label: t('Cancel'), value: 'cancel' }, { label: t('Restart in this language'), value: 'ok', primary: true }],
  });
  if (go !== 'ok' || chosen === current) return;
  await api.setLanguage(chosen);
}

async function legalHtml(kind: 'terms' | 'privacy') {
  const [{ marked }, text] = await Promise.all([import('marked'), fetch(`./legal/${kind}.md`).then((r) => r.text())]);
  const body = h('div', { class: 'legal-doc' });
  // our own file, but treated like any Markdown: no raw HTML
  body.innerHTML = await marked.parse(text.replace(/</g, '&lt;'), { gfm: true });
  body.querySelectorAll('a').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      if (/^https:\/\//.test(a.href)) api.openExternal(a.href);
    });
  });
  // the document's own heading becomes the dialog title
  const title = body.querySelector('h1');
  title?.remove();
  return { body, title: title?.textContent ?? '' };
}

async function showLegal(kind: 'terms' | 'privacy') {
  const { body, title } = await legalHtml(kind);
  await modal({ title, wide: true, body, buttons: [{ label: t('Close'), value: 'ok', primary: true }] });
}

/** First start of a build without an installer page: agree to the terms or quit. */
async function askForAgreement() {
  const read = (kind: 'terms' | 'privacy', label: string) => {
    const link = h('button', { class: 'link-button' }, label);
    link.addEventListener('click', () => void showLegal(kind));
    return link;
  };
  const choice = await modal({
    title: t('Welcome to InkLeaf PDF'),
    body: h('div', {},
      h('p', { class: 'modal-text' }, t('InkLeaf PDF is free and open source, and it never collects your files or anything about you.')),
      h('p', { class: 'modal-text' }, ...richText(t('Before you start, please read and agree to the {terms} and {privacy}. InkLeaf PDF is provided as is, without any warranty, and you use it at your own risk.'), {
        terms: read('terms', t('Terms of Use')), privacy: read('privacy', t('Privacy Policy')),
      }))),
    buttons: [{ label: t('Quit'), value: 'quit' }, { label: t('I agree'), value: 'agree', primary: true }],
    dismissValue: 'quit',
  });
  if (choice === 'agree') return api.agreeToTerms();
  api.windowCommand('quit');
}

async function openAllTools() {
  const { allTools } = await import('./all-tools');
  const picked = await allTools(!!doc);
  if (!picked) return;
  if (!picked.standalone && !doc) {
    await run('open');
    if (!doc) return;
  }
  return runHubTool(picked.command);
}

/** Runs one tool from the All tools list (also used by the phone app's Tools tab). */
async function runHubTool(command: string) {
  switch (command) {
    case 'organize':
      showSide('pages');
      thumbs.selectAll();
      return toast(t('Drag the pages in the sidebar to put them in a new order.'), 'info');
    case 'pdf-to-pptx': return tool(t('Couldn’t convert this PDF'), () => convertFromPdf(doc!, 'pptx'));
    case 'pdf-to-xlsx': return tool(t('Couldn’t convert this PDF'), () => convertFromPdf(doc!, 'xlsx'));
    case 'pdf-to-md': return tool(t('Couldn’t convert this PDF'), () => convertFromPdf(doc!, 'md'));
    case 'edit-text':
      editor.setTool('edit-text');
      return toast(t('Click any text on the page to change it.'), 'info');
    case 'redact':
      editor.setTool('redact');
      return toast(t('Drag over anything private. It’s removed for good when you save.'), 'info');
    case 'sign': return startSign();
    default: return run(command as Command);
  }
}

async function exportWord(target: EditorDoc) {
  const bytes = await withBusy(t('Reading the document…'), async () => {
    const [{ pdfToWord }, { exportPdf }, { loadPdf }] = await Promise.all([import('./word'), import('./exporter'), import('./pdf')]);
    const pdf = await loadPdf((await exportPdf(target)).bytes);
    try {
      return await pdfToWord(pdf, (n, total) => progress(t('Converting page {n} of {total}…', { n, total })));
    } finally {
      pdf.loadingTask.destroy();
    }
  });
  const path = await api.saveCopy(bytes, `${target.name.replace(/\.pdf$/i, '')}.docx`, 'docx');
  if (path) toast(t('Saved the Word document.'), 'success');
}

async function runOcr(target: EditorDoc) {
  const { recognise } = await import('./ocr');
  const result = await recognise(target, viewer.currentPageId, progress, withBusy);
  if (!result) return;
  viewer.invalidate();
  thumbs.sync();
  findBar.reset();
  if (!result.pages) {
    await modal({ title: t('No text found'), body: t('InkLeaf PDF couldn’t find any words on those pages. Check the language, or try a clearer scan.') });
    return;
  }
  toast(t('Found {words, plural, one {# word} other {# words}} on {pages, plural, one {# page} other {# pages}}. You can now search, copy and edit them.', { words: result.words, pages: result.pages }), 'success', 7000);
}

async function compareWith(target: EditorDoc) {
  const files = await api.pickPdfs();
  const other = files[0];
  if (!other) return;
  const { showComparison } = await import('./compare');
  const { exportPdf } = await import('./exporter');
  let comparison: Promise<void> | null = null;
  let settled = false;
  await withBusy(t('Comparing…'), async () => {
    const mine = (await exportPdf(target)).bytes;
    const unlocked = await withUnlocked(other.data, other.name, async (bytes) => bytes);
    if (!unlocked) return;
    comparison = showComparison({ name: other.name, bytes: unlocked }, { name: target.name, bytes: mine }, progress);
    comparison.then(() => (settled = true), () => (settled = true));
    // the busy indicator stays until the comparison is on screen
    await waitFor(() => settled || !!document.querySelector('.compare-view .cmp-page'), 120_000);
  });
  if (comparison) await comparison;
}

function waitFor(test: () => boolean, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const started = performance.now();
    const tick = () => (test() || performance.now() - started > ms ? resolve() : setTimeout(tick, 50));
    tick();
  });
}

// --- crop ------------------------------------------------------------------------------------

editor.addEventListener('crop', async (event) => {
  const { pageId, box, el } = (event as CustomEvent<{ pageId: string; box: Box; el: HTMLElement }>).detail;
  // the drawn box fills the margins in; the window takes exact numbers and pages
  const done = doc ? await cropWindow(doc, pageId, box) : false;
  el.remove();
  if (!done) return;
  editor.setTool('select');
  requestAnimationFrame(() => viewer.scrollToPage(pageId, false));
});

// --- links: made, and followed -----------------------------------------------------------------

editor.addEventListener('link-created', async (event) => {
  const { pageId, box } = (event as CustomEvent<{ pageId: string; box: Box }>).detail;
  if (!doc) return;
  const choice = await createLinkDialog({
    title: t('Add Link'),
    target: null,
    border: { color: '#1a73e8', width: 1, style: 'solid', highlight: 'invert' },
    pages: doc.pages.map((p, i) => ({ id: p.id, label: String(i + 1) })),
    named: await namedDestinationsIn(doc.sources.get(doc.mainSource)!.pdf),
    where: { pageId, down: 0 },
    onPageId: pageId,
  });
  if (!choice) return;
  const link: LinkAnnot = { id: newId('link'), type: 'link', ...box, target: choice.target, border: choice.border, fileRef: undefined };
  doc.addAnnot(pageId, link);
  editor.select({ pageId, id: link.id });
});

editor.addEventListener('link-open', (event) => {
  const { pageId, id } = (event as CustomEvent<{ pageId: string; id: string }>).detail;
  const current = doc;
  const link = current?.annots(pageId).find((a) => a.id === id);
  if (!current || link?.type !== 'link') return;
  const target = link.target;
  if (target.kind === 'url') {
    api.openExternal(target.url);
    return;
  }
  if (target.kind === 'email') {
    api.openExternal(mailtoUri(target));
    return;
  }
  const page = target.pageId;
  if (!page || current.pageIndex(page) < 0) {
    toast(t('That page is no longer here.'), 'error');
    return;
  }
  viewer.scrollToPage(page, true, target.down ?? 0);
});

// --- sidebar: pages, bookmarks, comments ---------------------------------------------------------

type SidePane = 'pages' | 'bookmarks' | 'comments' | 'search';
let sidePane: SidePane = 'pages';

function showSide(pane: SidePane) {
  sidePane = pane;
  const app = $('#app');
  if (app.classList.contains('sidebar-hidden')) {
    app.classList.remove('sidebar-hidden');
    if (isMobile()) app.classList.add('inspector-hidden');
    updatePanelButtons();
    viewer.layout();
  }
  renderSide();
}

function renderSide() {
  $('#sidebar').dataset.pane = sidePane;
  document.querySelectorAll<HTMLElement>('.side-tab').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.side === sidePane)));
  if (sidePane === 'bookmarks') bookmarks.render();
  if (sidePane === 'comments') comments.render();
  sideBadges();
}

function sideBadges() {
  const n = comments.count();
  $('#comment-count').textContent = n ? String(n) : '';
  if (sidePane === 'comments') comments.render();
  if (sidePane === 'search') {
    const host = $('#search-pane');
    if (searchPanel.el.parentElement !== host) host.replaceChildren(searchPanel.el);
  }
}

document.querySelectorAll<HTMLElement>('.side-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    sidePane = tab.dataset.side as SidePane;
    renderSide();
  });
});
editor.addEventListener('selectionchange', () => sidePane === 'comments' && comments.render());

// --- updates -----------------------------------------------------------------------------------

let updateVersion = '';
function onUpdate(state: UpdateState) {
  switch (state.state) {
    case 'checking':
      toast(t('Checking for updates…'), 'info', 2500);
      break;
    case 'none':
      toast(t('InkLeaf PDF is up to date.'), 'success');
      break;
    case 'downloading':
      if (state.version) {
        updateVersion = state.version;
        toast(t('Downloading InkLeaf PDF {version}…', { version: state.version }), 'info', 4000);
      }
      break;
    case 'ready':
      modal({
        title: t('Update ready'),
        body: t('InkLeaf PDF {version} has been downloaded. Restart now to use it, or it’ll be installed next time you quit.', { version: state.version || updateVersion }),
        buttons: [{ label: t('Later'), value: 'later' }, { label: t('Restart now'), value: 'restart', primary: true }],
      }).then(async (choice) => {
        if (choice !== 'restart') return;
        if (await saveAllBeforeClose()) api.installUpdate();
      });
      break;
    case 'error':
      modal({ title: t('Couldn’t check for updates'), body: t('{message} Check your internet connection and try again.', { message: state.message }) });
      break;
    case 'unavailable':
      modal({ title: t('Updates'), body: state.reason });
      break;
    case 'available':
      // phones: download the new APK, and Android installs it over this one
      modal({
        title: t('InkLeaf PDF {version} is out', { version: state.version }),
        body: t('Download it and open the file to install it. Your documents and settings stay as they are.'),
        buttons: [{ label: t('What’s new'), value: 'notes' }, { label: t('Later'), value: 'later' }, { label: t('Download'), value: 'get', primary: true }],
      }).then((choice) => {
        if (choice === 'get') api.openExternal(state.url);
        if (choice === 'notes') api.openExternal(state.page);
      });
      break;
  }
}

/** Phones keep backups inside the app: a list to open them from. */
async function backupsDialog() {
  const list = await api.listBackups!();
  const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let picked: string | null = null;
  const body = list.length
    ? h('div', { class: 'backup-list' }, ...list.map((b) => {
      const row = h('button', { class: 'backup-row', type: 'button' },
        icon('file-text'),
        h('span', {}, h('strong', {}, b.name), h('span', {}, `${when.format(b.savedAt)} · ${Math.max(1, Math.round(b.size / 1024)).toLocaleString()} KB`)));
      row.addEventListener('click', () => {
        picked = b.id;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      return row;
    }))
    : h('p', { class: 'modal-text' }, t('No backups yet. Before a document is first saved over, InkLeaf PDF keeps a copy of how it was, here.'));
  await modal({
    title: t('Backups'),
    body: h('div', {}, list.length ? h('p', { class: 'modal-text' }, t('Copies of documents from before they were saved over. Opening one makes a new document; nothing is changed.')) : '', body),
    buttons: [{ label: t('Close'), value: 'close', primary: true }],
  });
  if (!picked) return;
  try {
    await openFile(await api.openBackup!(picked));
  } catch (err) {
    toast(String((err as Error)?.message ?? err), 'error');
  }
}

let currentTheme: 'system' | 'light' | 'dark' = 'system';

function updatePanelButtons() {
  const app = $('#app');
  const inspectorShown = narrowWindow() ? app.classList.contains('inspector-over') : !app.classList.contains('inspector-hidden');
  document.querySelectorAll('[data-command="toggle-sidebar"]').forEach((b) => b.setAttribute('aria-pressed', String(!app.classList.contains('sidebar-hidden'))));
  document.querySelectorAll('[data-command="toggle-inspector"]').forEach((b) => b.setAttribute('aria-pressed', String(inspectorShown)));
}

// --- the properties panel in a narrow window ----------------------------------------------------
//
// Under 1100px wide there's no room for the panel beside the page (styles.css),
// so it slides in over it. Without this, a shape's colour, outline and fill
// had no way to be changed at all in a smaller window. It opens from its
// button, and by itself when something with styles is selected or a text box
// is being typed in; if it opened by itself, it goes again when that's done.

const NARROW = matchMedia('(max-width: 1100px)');
let panelOpenedForSelection = false;

function narrowWindow(): boolean {
  return NARROW.matches && !isMobile() && !api.engine;
}

function setPanelOver(open: boolean) {
  $('#app').classList.toggle('inspector-over', open);
  updatePanelButtons();
}

/** Types that have something to set in the panel (a comment has its own pop-up). */
const STYLED = new Set<string>(['text', 'replace', 'rect', 'ellipse', 'line', 'arrow', 'ink', 'highlight', 'whiteout', 'stamp', 'field', 'cloud', 'poly', 'callout']);

editor.addEventListener('selectionchange', () => {
  if (!narrowWindow()) return;
  const active = editor.activeAnnot();
  const open = $('#app').classList.contains('inspector-over');
  if (active && STYLED.has(active.annot.type)) {
    if (!open) {
      setPanelOver(true);
      panelOpenedForSelection = true;
    }
  } else if (!active && open && panelOpenedForSelection) {
    setPanelOver(false);
    panelOpenedForSelection = false;
  }
});

NARROW.addEventListener('change', () => {
  // back to a wide window: the panel goes back to its own column (or stays hidden, as chosen)
  if (!NARROW.matches) {
    $('#app').classList.remove('inspector-over');
    panelOpenedForSelection = false;
  }
  updatePanelButtons();
});

// --- the ribbon ---------------------------------------------------------------------------------
//
// Two layouts: the ribbon (tabs of labelled groups, Word-style, with page
// and zoom in a status bar at the bottom) and the classic one (the tool rail
// on the left and the command bar). Switching moves the shared controls
// (pager, zoom, panel toggles) between the command bar and the status bar,
// so each keeps its one set of event handlers.

const LAYOUT_KEY = 'inkleaf.layout';
let ribbon: Ribbon | null = null;
let statusBar: HTMLElement | null = null;
/** Where each moved control came from, to put it back for the classic layout. */
const moved: { el: HTMLElement; parent: HTMLElement; next: Node | null }[] = [];

const usingRibbon = () => $('#app').classList.contains('ribbon');

/** The layout to start with: what was chosen, or the ribbon for people new to Inkleaf. */
function savedLayout(): { ribbon: boolean; chosen: boolean } {
  try {
    const saved = localStorage.getItem(LAYOUT_KEY);
    if (saved) return { ribbon: saved === 'ribbon', chosen: true };
    // anything else of Inkleaf's in storage means it's been used before this version
    const returning = Object.keys(localStorage).some((k) => k.startsWith('inkleaf.'));
    return { ribbon: !returning, chosen: false };
  } catch {
    return { ribbon: true, chosen: false };
  }
}

function setLayout(useRibbon: boolean, remember: boolean) {
  if (isMobile()) return;
  const app = $('#app');
  if (useRibbon && !ribbon) {
    ribbon = createRibbon(supports, () => {
      updateRibbon();
      viewer.layout();
    });
    ribbon.el.addEventListener('click', (e) => {
      const button = (e.target as HTMLElement).closest<HTMLElement>('[data-tool]');
      if (button && !(button as HTMLButtonElement).disabled) chooseTool(button.dataset.tool as Tool);
    });
  }
  // only the layout in use is in the page, so each control exists once
  if (useRibbon && ribbon && !ribbon.el.isConnected) $('#titlebar').after(ribbon.el);
  if (!useRibbon) ribbon?.el.remove();
  statusBar ??= h('footer', { id: 'statusbar', class: 'statusbar needs-doc' },
    h('div', { class: 'sb-start' }), h('div', { class: 'sb-middle' }), h('div', { class: 'sb-end' }));
  const status = statusBar;
  if (useRibbon && !status.isConnected) $('#workspace').after(status);
  if (useRibbon && !moved.length) {
    const take = (el: HTMLElement | null, into: Element) => {
      if (!el) return;
      moved.push({ el, parent: el.parentElement!, next: el.nextSibling });
      into.append(el);
    };
    const [start, middle, end] = [...status.children];
    take(document.querySelector('#commandbar .pager'), start);
    take($('#save-state'), middle);
    take($('#send-to-device'), end);
    take($('#enhance-toggle'), end);
    take($('#toggle-pages'), end);
    take($('#toggle-inspector'), end);
    take(document.querySelector('#commandbar .zoom'), end);
  } else if (!useRibbon && moved.length) {
    for (const { el, parent, next } of moved.reverse()) parent.insertBefore(el, next && next.parentNode === parent ? next : null);
    moved.length = 0;
  }
  if (!useRibbon) status.remove();
  app.classList.toggle('ribbon', useRibbon);
  textToolbar.dock(useRibbon && ribbon ? ribbon.fontSlot : null);
  if (remember) {
    try { localStorage.setItem(LAYOUT_KEY, useRibbon ? 'ribbon' : 'classic'); } catch { /* fine: chosen again next time */ }
  }
  updatePanelButtons();
  updateChrome();
  updateToolButtons();
  if (doc) requestAnimationFrame(() => viewer.layout());
}

/** Greys out what needs a document, and shows which tool, mode and theme are on. */
function updateRibbon() {
  if (!ribbon) return;
  const root = ribbon.el;
  root.querySelectorAll<HTMLButtonElement>('[data-command]').forEach((b) => {
    const command = b.dataset.command as Command;
    let disabled = !doc && !NO_DOC_NEEDED.has(command);
    if (command === 'undo') disabled = !doc?.canUndo;
    if (command === 'redo') disabled = !doc?.canRedo;
    if (command === 'uncrop-all') disabled = !doc?.pages.some((p) => p.crop);
    if (FORM_DATA.has(command)) disabled = !xfaOf(doc);
    b.disabled = disabled;
    const on = command === `mode-${viewer.mode}` || (command === 'reading-rtl' && viewer.rtl) || command === `theme-${currentTheme}`
      || (command === 'toggle-sidebar' && !$('#app').classList.contains('sidebar-hidden'))
      || (command === 'toggle-inspector' && !$('#app').classList.contains('inspector-hidden'))
      || (command.startsWith('object-filter-') && !!doc && editor.tool === 'object' && command === `object-filter-${editor.objectFilter}`);
    if (on) b.setAttribute('aria-pressed', 'true');
    else b.removeAttribute('aria-pressed');
  });
  root.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => {
    b.disabled = !doc;
    b.setAttribute('aria-pressed', String(!!doc && b.dataset.tool === editor.tool));
  });
}

const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

function nextZoom(direction: 1 | -1) {
  const s = viewer.scale;
  if (direction > 0) return ZOOM_STEPS.find((z) => z > s + 0.001) ?? 5;
  return [...ZOOM_STEPS].reverse().find((z) => z < s - 0.001) ?? 0.25;
}

// --- popover menus ----------------------------------------------------------------------

interface MenuItem {
  label: string;
  /** The command it runs, so menus can leave out what this device can't do. */
  command?: string;
  icon?: string;
  hint?: string;
  action?: () => void;
  checked?: boolean;
  disabled?: boolean;
  submenu?: () => (MenuItem | 'separator')[];
}

const openMenus: HTMLElement[] = [];

function closeMenu(level = 0) {
  while (openMenus.length > level) openMenus.pop()!.remove();
  if (level === 0) {
    // the buttons a menu hangs off: the menus themselves, and the rail's Shapes
    // gallery, which is one button with seven tools behind it
    document.querySelectorAll('[data-menu][aria-expanded="true"], [data-shapes][aria-expanded="true"]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
  }
}

/** Leaves out what this device can't do, and the separators that leaves dangling. */
function available(items: (MenuItem | 'separator')[]): (MenuItem | 'separator')[] {
  const kept = items.filter((item) => item === 'separator' || !item.command || supports(item.command));
  return kept.filter((item, i) => item !== 'separator' || (i > 0 && i < kept.length - 1 && kept[i - 1] !== 'separator'));
}

function buildMenu(items: (MenuItem | 'separator')[], level: number): HTMLElement {
  const menu = h('div', { class: 'menu', role: 'menu' });
  for (const item of available(items)) {
    if (item === 'separator') {
      menu.append(h('div', { class: 'menu-separator' }));
      continue;
    }
    const trailing = item.submenu ? icon('chevron-right')
      : item.checked ? icon('check')
          : item.hint ? h('span', { class: 'menu-hint' }, item.hint) : null;
    const b = h('button', { class: `menu-item${item.submenu ? ' has-sub' : ''}`, role: 'menuitem', disabled: !!item.disabled },
      item.icon ? icon(item.icon) : h('span', { class: 'icon' }),
      h('span', { class: 'menu-label' }, item.label),
      trailing,
    );
    const openSub = () => {
      closeMenu(level + 1);
      menu.querySelectorAll('.menu-item.open').forEach((x) => x.classList.remove('open'));
      if (!item.submenu) return;
      b.classList.add('open');
      const sub = buildMenu(item.submenu(), level + 1);
      $('#menus').append(sub);
      openMenus.push(sub);
      const r = b.getBoundingClientRect();
      // submenus open towards the end of the line: right, or left in Arabic and Hebrew
      const towardsLeft = isRtl() ? r.left - sub.offsetWidth - 4 >= 8 : r.right + 4 + sub.offsetWidth > window.innerWidth;
      const left = towardsLeft ? r.left - sub.offsetWidth - 4 : r.right + 4;
      sub.style.left = `${Math.max(8, left)}px`;
      // a long submenu scrolls rather than running off the bottom (or top) of the window
      sub.style.maxHeight = `${window.innerHeight - 16}px`;
      sub.style.top = `${Math.max(8, Math.min(r.top - 5, window.innerHeight - sub.offsetHeight - 8))}px`;
    };
    b.addEventListener('pointerenter', openSub);
    b.addEventListener('click', () => {
      if (item.submenu) return openSub();
      closeMenu();
      item.action?.();
    });
    menu.append(b);
  }
  return menu;
}

/** `at` opens the menu at a point on screen instead of under a button (a right-click). */
function showMenu(anchor: HTMLElement | null, items: (MenuItem | 'separator')[], at?: { x: number; y: number }) {
  const wasOpen = !!anchor && anchor.getAttribute('aria-expanded') === 'true';
  closeMenu();
  if (wasOpen) return;
  const menu = buildMenu(items, 0);
  $('#menus').append(menu);
  openMenus.push(menu);
  const r = at
    ? { left: at.x, right: at.x, top: at.y, bottom: at.y }
    : anchor!.getBoundingClientRect();
  // lines up with the button's starting edge
  const left = isRtl() ? r.right - menu.offsetWidth : Math.min(r.left, window.innerWidth - menu.offsetWidth - 8);
  menu.style.left = `${Math.max(8, left)}px`;
  // open below the button, or above it when there's more room there; scroll if it still doesn't fit
  const below = window.innerHeight - r.bottom - 14, above = r.top - 14;
  const upwards = menu.offsetHeight > below && above > below;
  menu.style.maxHeight = `${Math.max(120, upwards ? above : below)}px`;
  menu.style.top = upwards ? `${Math.max(8, r.top - 6 - menu.offsetHeight)}px` : `${r.bottom + 6}px`;
  anchor?.setAttribute('aria-expanded', 'true');
  menu.querySelector<HTMLElement>('.menu-item')?.focus();
}

document.addEventListener('pointerdown', (e) => {
  const target = e.target as HTMLElement;
  if (openMenus.length && !target.closest('.menu') && !target.closest('[data-menu]')) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && openMenus.length) {
    e.stopPropagation();
    closeMenu();
  }
}, true);

const THEME_ICONS: Record<string, string> = { 'theme-system': 'monitor', 'theme-light': 'sun', 'theme-dark': 'moon' };

function menuFromTable(entries: MenuEntry[]): (MenuItem | 'separator')[] {
  return entries
    .filter((entry) => entry === 'separator' || !(entry.devOnly && packaged))
    .map((entry) => {
      if (entry === 'separator') return 'separator' as const;
      const key = commandKey(entry.command);
      return {
        label: t(isMobile() && entry.mobileLabel ? entry.mobileLabel : entry.label),
        icon: THEME_ICONS[entry.command],
        hint: key ? displayShortcut(key, isMac) : undefined,
        checked: entry.command.startsWith('theme-') ? entry.command === `theme-${currentTheme}`
          : entry.command === 'toggle-autosave' ? autosave.enabled
            : entry.command === 'toggle-ribbon' ? usingRibbon() : undefined,
        disabled: (!doc && !NO_DOC_NEEDED.has(entry.command)) || (FORM_DATA.has(entry.command) && !xfaOf(doc)),
        command: entry.command,
        action: () => run(entry.command),
      };
    });
}

type MenuItems = (MenuItem | 'separator')[];

/** The open button's menu: opening, recent files, and the ways of making a new PDF. */
async function openMenu(): Promise<MenuItems> {
  const recent: RecentFile[] = await api.recentFiles().catch(() => []);
  const recentItems = (): MenuItems => recent.slice(0, 12).map((r) => ({
    label: r.name.replace(/\.pdf$/i, ''),
    icon: 'file-text',
    hint: folderOf(r.path),
    action: () => void api.openRecent(r.path).then(openFile).catch((err) => showError(t('Couldn’t open this file'), err)),
  }));
  return [
    { label: t('Open…'), icon: 'folder-open', hint: displayShortcut('Mod+O', isMac), command: 'open', action: () => run('open') },
    { label: t('Recent files'), icon: 'clock', disabled: !recent.length, submenu: recent.length ? recentItems : undefined },
    'separator',
    { label: t('New blank PDF'), icon: 'file-plus-2', hint: displayShortcut('Mod+N', isMac), command: 'new', action: () => run('new') },
    { label: t('New window'), icon: 'panel-left-open', hint: displayShortcut('Mod+Shift+N', isMac), command: 'new-window', action: () => run('new-window') },
    'separator',
    { label: t('Combine files into one PDF…'), icon: 'files', command: 'combine-files', action: () => run('combine-files') },
    { label: t('Convert to PDF…'), icon: 'file-input', hint: t('Word, Excel, PowerPoint…'), command: 'convert-to-pdf', action: () => run('convert-to-pdf') },
    { label: t('Combine pictures into one PDF…'), icon: 'images', command: 'images-to-pdf', action: () => run('images-to-pdf') },
    { label: t('Scan to PDF…'), icon: 'scan-line', command: 'scan-to-pdf', action: () => run('scan-to-pdf') },
    { label: t('Web page to PDF…'), icon: 'globe', command: 'web-to-pdf', action: () => run('web-to-pdf') },
  ];
}

const menus: Record<string, () => MenuItems | Promise<MenuItems>> = {
  open: openMenu,
  autosave: () => [
    { label: t('Auto-save'), icon: 'refresh-cw', checked: autosave.enabled, command: 'toggle-autosave', action: () => run('toggle-autosave') },
    { label: t('Save now'), icon: 'save', hint: displayShortcut('Mod+S', isMac), command: 'save', action: () => run('save') },
    'separator',
    { label: t('Open backups folder'), icon: 'folder-open', command: 'open-backups', action: () => run('open-backups') },
  ],
  app: () => MENU.map((section) => ({ label: t(section.label), submenu: () => menuFromTable(section.items) })),
  tools: () => [
    { label: t('Recognise text (OCR)…'), icon: 'scan-text', command: 'ocr', action: () => run('ocr') },
    { label: t('Compress…'), icon: 'file-archive', command: 'compress', action: () => run('compress') },
    { label: t('Prepare to send…'), icon: 'send', command: 'prepare-to-send', action: () => run('prepare-to-send') },
    { label: t('Batch steps…'), icon: 'list-ordered', command: 'batch-steps', action: () => run('batch-steps') },
    { label: t('Password protect…'), icon: 'shield-check', command: 'protect', action: () => run('protect') },
    { label: t('Share securely…'), icon: 'qr-code', command: 'secure-share', action: () => run('secure-share') },
    { label: t('Watermark, page numbers & headers…'), icon: 'droplets', command: 'decor', action: () => run('decor') },
    { label: t('Add form fields'), icon: 'text-cursor', command: 'form-builder', action: () => run('form-builder') },
    { label: t('Compare with another PDF…'), icon: 'git-compare', command: 'compare', action: () => run('compare') },
    'separator',
    { label: t('Convert to PDF…'), icon: 'file-input', hint: t('Word, Excel, PowerPoint…'), command: 'convert-to-pdf', action: () => run('convert-to-pdf') },
    { label: t('Convert PDF to…'), icon: 'file-output', hint: t('Word, Excel, PowerPoint…'), command: 'convert-from-pdf', action: () => run('convert-from-pdf') },
    { label: t('Web page to PDF…'), icon: 'globe', command: 'web-to-pdf', action: () => run('web-to-pdf') },
    { label: t('Scan to PDF…'), icon: 'scan-line', command: 'scan-to-pdf', action: () => run('scan-to-pdf') },
    { label: t('Combine pictures into one PDF…'), icon: 'images', command: 'images-to-pdf', action: () => run('images-to-pdf') },
    { label: t('Save as PDF/A…'), icon: 'archive', hint: t('For archiving'), command: 'pdf-to-pdfa', action: () => run('pdf-to-pdfa') },
    { label: t('Repair a damaged PDF…'), icon: 'wrench', command: 'repair', action: () => run('repair') },
    'separator',
    { label: t('AI Summarizer…'), icon: 'sparkles', command: 'ai-summarize', action: () => run('ai-summarize') },
    { label: t('Translate PDF…'), icon: 'languages', command: 'ai-translate', action: () => run('ai-translate') },
    { label: t('Ask this PDF…'), icon: 'message-circle-question', command: 'ai-ask', action: () => run('ai-ask') },
    { label: t('AI settings…'), icon: 'wrench', command: 'ai-settings', action: () => run('ai-settings') },
    'separator',
    { label: isMobile() ? t('Send to Computer…') : t('Send to Phone…'), icon: isMobile() ? 'monitor' : 'smartphone', command: 'link-send', action: () => run('link-send') },
    { label: isMobile() ? t('Connect to a Computer…') : t('Connect a Phone…'), icon: 'qr-code', command: 'link-pair', action: () => run('link-pair') },
    'separator',
    { label: t('All tools'), icon: 'layout-grid', hint: displayShortcut('Mod+K', isMac), command: 'all-tools', action: () => run('all-tools') },
  ],
  pages: () => {
    const count = thumbs.chosenPages().length;
    const several = thumbs.selected.size > 1;
    return [
      { label: t('Merge another PDF…'), icon: 'file-plus', command: 'insert-pdf', action: () => run('insert-pdf') },
      { label: t('Insert blank page'), icon: 'file-plus-2', command: 'insert-blank', action: () => run('insert-blank') },
      ...(supports('insert-scan') ? [{ label: t('Insert from scanner…'), icon: 'printer', command: 'insert-scan', action: () => run('insert-scan') }] : []),
      'separator',
      { label: several ? t('Rotate {count} selected pages left', { count }) : t('Rotate current page left'), icon: 'rotate-ccw', command: 'rotate-left', action: () => run('rotate-left') },
      { label: several ? t('Rotate {count} selected pages right', { count }) : t('Rotate current page right'), icon: 'rotate-cw', command: 'rotate-right', action: () => run('rotate-right') },
      { label: several ? t('Delete {count} selected pages', { count }) : t('Delete current page'), icon: 'trash-2', command: 'delete-pages', action: () => run('delete-pages') },
      'separator',
      { label: t('Extract pages…'), icon: 'file-output', command: 'extract', action: () => run('extract') },
      { label: t('Split document…'), icon: 'scissors', command: 'split', action: () => run('split') },
      'separator',
      { label: t('Crop pages'), icon: 'crop', command: 'crop', action: () => run('crop') },
      { label: t('Crop by measurements…'), icon: 'ruler', command: 'crop-exact', action: () => run('crop-exact') },
      { label: t('Remove crop from all pages'), icon: 'maximize-2', disabled: !doc?.pages.some((p) => p.crop), command: 'uncrop-all', action: () => run('uncrop-all') },
    ];
  },
  zoom: () => [
    ...[0.5, 0.75, 1, 1.25, 1.5, 2, 3].map((z) => ({
      label: `${z * 100}%`, checked: Math.abs(viewer.scale - z) < 0.005, action: () => viewer.setScale(z),
    })),
    'separator' as const,
    { label: t('Fit width'), icon: 'maximize-2', hint: displayShortcut('Mod+1', isMac), action: () => viewer.fitWidth() },
    { label: t('Fit page'), icon: 'file-text', hint: displayShortcut('Mod+2', isMac), action: () => viewer.fitPage() },
    'separator' as const,
    { label: t('Continuous scroll'), icon: 'rectangle-vertical', checked: viewer.mode === 'continuous', command: 'mode-continuous', action: () => run('mode-continuous') },
    { label: t('Two pages side by side'), icon: 'columns-2', checked: viewer.mode === 'spread', command: 'mode-spread', action: () => run('mode-spread') },
    { label: t('One page at a time'), icon: 'book-open', checked: viewer.mode === 'single', command: 'mode-single', action: () => run('mode-single') },
    'separator' as const,
    { label: t('Read right to left'), icon: 'arrow-right-left', checked: viewer.rtl, disabled: !doc, command: 'reading-rtl', action: () => run('reading-rtl') },
  ],
};

// --- toolbar wiring -------------------------------------------------------------------------

/** The rail's Shapes button keeps the last shape you drew with on it (shape-menu.ts). */
function updateToolButtons() {
  const tool = editor.tool;
  if (SHAPE_TOOLS.has(tool)) rememberShape(tool);
  paintShapeButton($('[data-shapes]'));
  document.querySelectorAll<HTMLElement>('#rail [data-tool]').forEach((b) => {
    const pressed = b.hasAttribute('data-shapes') ? SHAPE_TOOLS.has(tool) : b.dataset.tool === tool;
    b.setAttribute('aria-pressed', String(pressed));
  });
  updateRibbon();
}

/** A tool button, from the rail or the ribbon. */
function chooseTool(tool: Tool) {
  if (tool === 'sign') startSign();
  else if (tool === 'image') startImage();
  else editor.setTool(tool);
}

// --- a right-click on a mark -------------------------------------------------------------
// Foxit's object menu, with only what this app can actually do: the four
// clipboard commands and Delete are the same ones the keys run, the two
// stacking commands move the mark in the page's own drawing order, and
// Properties points at the panel where a mark's colour, width and text live.

/** Puts the selected mark at the front or the back of its page, as one undo step. */
function stackMark(where: 'front' | 'back') {
  const d = doc;
  const at = editor.selection;
  if (!d || !at) return;
  if (where === 'front') d.bringToFront(at.pageId, at.id);
  else d.sendToBack(at.pageId, at.id);
  d.commit();
}

/** Opens the properties panel, where the selected mark's own settings are, and shows the eye where it is. */
function showMarkProperties() {
  const panel = $('#inspector');
  if (getComputedStyle(panel).visibility === 'hidden') void run('toggle-inspector');
  requestAnimationFrame(() => {
    panel.classList.remove('props-flash');
    void panel.offsetWidth;
    panel.classList.add('props-flash');
    window.setTimeout(() => panel.classList.remove('props-flash'), 1400);
  });
}

editor.addEventListener('mark-menu', (event) => {
  const { clientX, clientY } = (event as CustomEvent<{ pageId: string; id: string; clientX: number; clientY: number }>).detail;
  const mark = editor.selection && doc ? doc.findAnnot(editor.selection.id)?.annot ?? null : null;
  // another app's mark is drawn by the file: it can be deleted, not copied
  const foreign = !mark || mark.type === 'other';
  const hint = (command: AppCommand) => {
    const key = commandKey(command);
    return key ? displayShortcut(key, isMac) : undefined;
  };
  showMenu(null, [
    { label: t('Cut'), icon: 'scissors', hint: hint('cut'), action: () => run('cut'), disabled: foreign },
    { label: t('Copy'), icon: 'copy', hint: hint('copy'), action: () => run('copy'), disabled: foreign },
    { label: t('Paste'), icon: 'clipboard-paste', hint: hint('paste'), action: () => run('paste'), disabled: !editor.canPaste },
    { label: t('Duplicate'), icon: 'layers', hint: hint('duplicate'), action: () => run('duplicate'), disabled: foreign },
    { label: t('Delete'), icon: 'trash-2', hint: t('Del'), action: () => run('delete') },
    'separator',
    { label: t('Bring to front'), icon: 'arrow-up', action: () => stackMark('front') },
    { label: t('Send to back'), icon: 'arrow-down', action: () => stackMark('back') },
    'separator',
    { label: t('Properties…'), icon: 'sliders-horizontal', action: () => showMarkProperties() },
  ], { x: clientX, y: clientY });
});

editor.addEventListener('toolchange', updateToolButtons);
// the ribbon's object-filter chips follow the filter the inspector shows
editor.addEventListener('objectfilter', updateRibbon);

/** The gallery behind the rail's Shapes button: every shape, with its own letter. */
function shapeMenuItems(button: HTMLElement): MenuItems {
  const now = editor.tool;
  const showing = SHAPE_TOOLS.has(now) ? now : button.dataset.tool;
  return SHAPES.map((shape) => {
    const key = toolKey(shape.tool);
    return {
      label: t(shape.label),
      icon: shape.icon,
      hint: key ? showKey(key) : undefined,
      checked: shape.tool === showing,
      action: () => chooseTool(shape.tool),
    };
  });
}

$('#rail').addEventListener('click', (e) => {
  const button = (e.target as HTMLElement).closest<HTMLElement>('[data-tool]');
  if (!button) return;
  // one button, a gallery behind it (the ribbon and the letters still pick one
  // shape directly, and the button keeps showing the last one you used). The
  // first click picks the shape it's showing, so a click and a drag draws it;
  // clicking again, once that shape is in hand, opens the gallery.
  if (button.hasAttribute('data-shapes')) {
    const shape = (button.dataset.tool || 'rect') as Tool;
    if (editor.tool !== shape) return chooseTool(shape);
    return showMenu(button, shapeMenuItems(button));
  }
  chooseTool(button.dataset.tool as Tool);
});

document.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  if (target.closest('.menu')) return;
  const menuButton = target.closest<HTMLElement>('[data-menu]');
  if (menuButton) {
    const items = menus[menuButton.dataset.menu!]();
    if (items instanceof Promise) void items.then((list) => showMenu(menuButton, list));
    else showMenu(menuButton, items);
    return;
  }
  const button = target.closest<HTMLElement>('[data-command]');
  if (button && !(button as HTMLButtonElement).disabled) run(button.dataset.command as Command);
});

const pageInput = $<HTMLInputElement>('#page-input');
pageInput.addEventListener('change', () => {
  const n = Number(pageInput.value);
  const target = doc?.pages[n - 1];
  if (target) viewer.scrollToPage(target.id);
  else updatePager();
  pageInput.blur();
});
pageInput.addEventListener('keydown', (e) => e.key === 'Enter' && pageInput.blur());

viewer.addEventListener('pagechange', updatePager);
viewer.addEventListener('zoom', () => {
  $('#zoom-label').textContent = `${Math.round(viewer.scale * 100)}%`;
  if (editor.text.active) editor.text.layout();
});

// --- keyboard shortcuts ---------------------------------------------------------------------
// The keys come from shortcuts.ts, which knows the usual ones and any you've
// changed. On Windows and Linux there's no menu bar, so every key is matched
// here. On a Mac the menu bar matches the menu commands' keys (it's told
// about changed ones), and the keys for tools and style shortcuts are matched
// here.

const TEXT_COMMANDS = new Set<Command>(['undo', 'redo', 'cut', 'copy', 'paste', 'duplicate', 'delete', 'select-all']);

window.addEventListener('keydown', (e) => {
  if (e.defaultPrevented) return;
  const action = actionFor(keyOf(e));
  if (!action) return;
  if (action.kind === 'command') {
    if (isMac || isModalOpen()) return;
    // a key without Ctrl or Alt types a letter in a box, so it's left for the box
    const plain = !/(^|\+)(Mod|Ctrl|Alt)\+/.test(keyOf(e)) && !/^(Shift\+)?F\d+$/.test(keyOf(e));
    if ((TEXT_COMMANDS.has(action.command) || plain) && isTyping()) return;
    e.preventDefault();
    run(action.command);
    return;
  }
  // tools and style shortcuts are for the page, not for a box being typed into
  if (isModalOpen() || isTyping() || !doc) return;
  e.preventDefault();
  if (action.kind === 'tool') chooseTool(action.tool);
  else markWithStyle(action.style);
});

/** A style shortcut: marks the selected words in its own colour, leaving the tools and their colours as they were. */
function markWithStyle(style: StyleShortcut) {
  if (!pageTextSelection()) {
    toast(t('Select some words on the page first, then press the shortcut.'), 'info');
    return;
  }
  if (!editor.markSelectedText(style.mark, style.color)) toast(t('Those words can’t be marked here.'), 'info');
}

// the Mac's menu bar shows (and answers to) the keys you've chosen
const tellMenuBar = () => api.setMenuShortcuts?.(menuOverrides());
if (isMac) tellMenuBar();
onShortcutsChanged(() => {
  if (isMac) tellMenuBar();
});

// Keys that aren't menu items.
window.addEventListener('keydown', (e) => {
  if (isModalOpen() || isTyping() || !doc) return;
  if (e.key === 'PageDown' || e.key === 'PageUp') {
    e.preventDefault();
    run(e.key === 'PageDown' ? 'next-page' : 'prev-page');
  }
});

// --- welcome screen -----------------------------------------------------------------------------

function timeAgo(ms: number) {
  const minutes = Math.round((Date.now() - ms) / 60000);
  if (minutes < 1) return t('Just now');
  // the browser knows how to say "5 minutes ago" in every language
  const rtf = new Intl.RelativeTimeFormat(currentLocale(), { numeric: 'auto', style: 'short' });
  if (minutes < 60) return rtf.format(-minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (hours < 24) return rtf.format(-hours, 'hour');
  const days = Math.round(hours / 24);
  if (days < 7) return rtf.format(-days, 'day');
  return new Date(ms).toLocaleDateString(currentLocale(), { day: 'numeric', month: 'short', year: 'numeric' });
}

function folderOf(path: string) {
  const sep = path.includes('\\') ? '\\' : '/';
  const parts = path.split(sep);
  parts.pop();
  return parts.slice(-2).join(sep) || path;
}

// --- "Make Inkleaf my default PDF app" -----------------------------------------------------------

/** Set while Windows Settings is open for this, so coming back to the window checks again. */
let defaultPending = false;

async function offerDefaultApp(slot: HTMLElement) {
  const { state, dismissed } = await api.defaultAppState().catch(() => ({ state: 'unsupported' as const, dismissed: true }));
  if (state !== 'not-default' || (dismissed && !defaultPending)) return;

  const text = h('p', {}, defaultPending
    ? t('In Settings, choose InkLeaf PDF for .pdf files. This message goes away once it’s set.')
    : t('Make InkLeaf PDF the app that opens PDFs when you double-click them.'));
  const make = h('button', { class: 'btn btn-primary' }, t('Make it the default'));
  const later = h('button', { class: 'btn' }, t('Not now'));
  make.addEventListener('click', () => void makeDefault(slot));
  later.addEventListener('click', () => {
    api.dismissDefaultApp();
    defaultPending = false;
    slot.replaceChildren();
  });
  slot.replaceChildren(
    h('div', { class: 'default-offer' },
      h('span', { class: 'default-offer-icon' }, icon('file-text')),
      h('div', { class: 'default-offer-text' }, h('strong', {}, t('Open PDFs with InkLeaf PDF?')), text),
      h('div', { class: 'default-offer-actions' }, make, later),
    ),
  );
}

async function makeDefault(slot: HTMLElement | null) {
  const result = await api.makeDefaultApp().catch(() => 'failed' as const);
  if (result === 'done') {
    toast(t('InkLeaf PDF now opens your PDFs.'), 'success');
    slot?.replaceChildren();
  } else if (result === 'settings') {
    defaultPending = true;
    if (slot) void offerDefaultApp(slot);
    else toast(t('Windows Settings is open. Choose InkLeaf PDF for .pdf files there.'));
  } else if (result === 'unsupported') {
    toast(t('This copy of InkLeaf PDF isn’t installed, so it can’t be your default PDF app. Install it from the website or the Microsoft Store first.'), 'info', 7000);
  } else {
    toast(t('Couldn’t change the default app. You can set it in your system settings instead.'), 'error');
  }
}

async function makeDefaultFromMenu() {
  const { state } = await api.defaultAppState().catch(() => ({ state: 'unsupported' as const }));
  if (state === 'default') return toast(t('InkLeaf PDF is already your default PDF app.'), 'success');
  return makeDefault(doc ? null : document.querySelector<HTMLElement>('#welcome .default-slot'));
}

// back from Windows Settings (or anywhere the default was changed): see
// whether Inkleaf opens PDFs now, and if so put the offer away
window.addEventListener('focus', async () => {
  const offer = document.querySelector('#welcome .default-offer');
  if (!defaultPending && !offer) return;
  const { state } = await api.defaultAppState().catch(() => ({ state: 'unsupported' as const }));
  if (state !== 'default') return;
  if (defaultPending) toast(t('InkLeaf PDF now opens your PDFs.'), 'success');
  defaultPending = false;
  document.querySelector('#welcome .default-slot')?.replaceChildren();
});

async function renderWelcome() {
  if (doc) return;
  const recent: RecentFile[] = await api.recentFiles().catch(() => []);
  const root = $('#welcome');

  const card = (r: RecentFile) => {
    const remove = h('span', { class: 'recent-remove', role: 'button', title: t('Remove from this list') }, icon('x'));
    remove.addEventListener('click', async (e) => {
      e.stopPropagation();
      await api.forgetRecent(r.path);
      renderWelcome();
    });
    const el = h('button', { class: 'recent-card', title: r.path },
      h('div', { class: 'recent-thumb' }, r.thumb ? h('img', { src: r.thumb, alt: '' }) : icon('file-text')),
      h('div', { class: 'recent-meta' },
        h('span', { class: 'recent-name' }, r.name.replace(/\.pdf$/i, '')),
        h('span', { class: 'recent-sub' }, timeAgo(r.openedAt)),
        h('span', { class: 'recent-sub' }, folderOf(r.path)),
      ),
      remove,
    );
    el.addEventListener('click', async () => {
      try {
        await openFile(await api.openRecent(r.path));
      } catch (err) {
        showError(t('Couldn’t open this file'), err);
        renderWelcome();
      }
    });
    return el;
  };

  const action = (iconName: string, title: string, sub: string, command: Command, primary = false) =>
    h('button', { class: `start-action${primary ? ' primary' : ''}`, 'data-command': command },
      h('span', { class: 'start-icon' }, icon(iconName)),
      h('span', { class: 'start-text' }, h('strong', {}, title), h('span', {}, sub)),
    );

  const phone = isMobile();
  const defaultSlot = h('div', { class: 'default-slot' });
  void offerDefaultApp(defaultSlot);
  root.replaceChildren(
    h('div', { class: 'home' },
      h('div', { class: 'home-intro' },
        h('h1', {}, t('Open a PDF to get started')),
        h('p', {}, phone
          ? t('Edit, sign, fill and organise PDFs. Everything stays on this phone.')
          : t('Edit, sign, fill and organise PDFs. Everything stays on this computer.')),
      ),
      h('div', { class: 'start-actions' },
        action('folder-open', t('Open file'), phone ? t('From your phone or cloud storage') : displayShortcut('Mod+O', isMac), 'open', true),
        action('file-text', t('New blank PDF'), phone ? t('Start from an empty page') : displayShortcut('Mod+N', isMac), 'new'),
        action('file-input', t('Convert to PDF'), t('Word, Excel, PowerPoint, pictures…'), 'convert-to-pdf'),
        action('layout-grid', t('All tools'), t('Merge, scan, compress, translate…'), 'all-tools'),
        phone ? action('monitor', t('Connect to a computer'), t('Send PDFs back and forth over your Wi-Fi'), 'link-pair') : null,
      ),
      defaultSlot,
      h('section', { class: 'recent' },
        h('h2', {}, t('Recent files')),
        recent.length
          ? h('div', { class: 'recent-grid' }, ...recent.map(card))
          : h('div', { class: 'recent-empty' },
              icon('clock'),
              h('p', {}, phone
                ? t('Files you open will show up here, along with PDFs you share to InkLeaf PDF from other apps or send from your computer.')
                : t('Files you open will show up here. You can also drop a PDF (or a Word file, spreadsheet, slides or picture to convert) anywhere in this window.'))),
      ),
      h('footer', { class: 'home-foot' },
        h('span', {}, ...richText(t('Built by {name}, free and open source'), { name: h('strong', {}, 'EPD') })),
        h('button', { class: 'coffee-link', 'data-command': 'donate' }, icon('coffee'), t('Buy me a coffee')),
      ),
    ),
  );
}

// --- drag and drop files onto the window -------------------------------------------------------

let dragDepth = 0;
const overlay = $('#drop-overlay');

function hasFiles(e: DragEvent) {
  return e.dataTransfer?.types.includes('Files') && !e.dataTransfer.types.includes('application/x-inkleaf-pages');
}

window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  dragDepth++;
  $('#drop-overlay-text').textContent = doc ? t('Drop to open or insert') : t('Drop to open');
  if (!(e.target as HTMLElement).closest('#sidebar')) overlay.hidden = false;
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) overlay.hidden = true;
});
window.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  overlay.hidden = !!(e.target as HTMLElement).closest('#sidebar');
});
window.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  overlay.hidden = true;

  const files = [...(e.dataTransfer?.files ?? [])].filter((f) => {
    const ext = f.name.toLowerCase().split('.').pop() ?? '';
    return ext === 'pdf' || CONVERTIBLE.includes(ext);
  });
  if (!files.length) {
    toast(t('InkLeaf PDF can’t open that kind of file.'), 'error');
    return;
  }

  const readDropped = async (file: File): Promise<OpenedFile> => {
    const path = api.pathForFile(file);
    if (path) {
      try {
        return await api.openPath(path);
      } catch {
        // fall through and read it ourselves
      }
    }
    return { path: null, name: file.name, data: new Uint8Array(await file.arrayBuffer()) };
  };

  if (doc) {
    const choice = await modal({
      title: files.length === 1 ? t('What should happen with “{name}”?', { name: files[0].name }) : t('What should happen with these {count} files?', { count: files.length }),
      buttons: [
        { label: t('Cancel'), value: 'cancel' },
        { label: files.length === 1 ? t('Open in a new tab') : t('Open each in a tab'), value: 'open' },
        { label: t('Insert pages here'), value: 'insert', primary: true },
      ],
    });
    if (choice === 'insert') {
      const target = doc!;
      const { convertToPdf } = await import('./to-pdf');
      const picked: { name: string; data: Uint8Array }[] = [];
      for (const f of files) {
        const data = new Uint8Array(await f.arrayBuffer());
        try {
          // other kinds of file are turned into PDF pages first
          picked.push(/\.pdf$/i.test(f.name) ? { name: f.name, data } : { name: f.name, data: (await withBusy(t('Converting “{name}”…', { name: f.name }), () => convertToPdf({ name: f.name, data }, progress))).bytes });
        } catch (err) {
          showError(t('Couldn’t convert “{name}”', { name: f.name }), err);
        }
      }
      if (picked.length) await withBusy(t('Inserting pages…'), () => insertPdfFiles(target, picked, afterCurrentIndex()));
      return;
    }
    if (choice !== 'open') return;
  }

  for (const file of files) await openFile(await readDropped(file));
});

// --- about & shortcuts -----------------------------------------------------------------------------

async function showAbout() {
  const info = await api.info();
  modal({
    title: 'InkLeaf PDF',
    body: h('div', { class: 'about' },
      h('p', {}, t('Version {version}', { version: info.version })),
      h('p', {}, isMobile()
        ? t('A free, open-source PDF editor. Everything happens on this phone; no files are uploaded anywhere.')
        : t('A free, open-source PDF editor. Everything happens on this computer; no files are uploaded anywhere.')),
      h('p', { class: 'muted' }, t('Built by EPD (Priyansh Das). Licensed under the GNU GPL, version 3 or later: you’re free to use, study, share and change it.')),
      communityLinks(),
      h('p', { class: 'muted small' },
        t('Built with pdf.js (Apache 2.0), pdf-lib (MIT), lopdf (MIT), Tesseract OCR (Apache 2.0), docx (MIT), Instrument Sans and DejaVu fonts (OFL / Bitstream Vera), Lucide icons (ISC). '),
        t('Electron {electron}.', { electron: info.electron })),
    ),
    buttons: [
      { label: t('Source code'), value: 'code' },
      { label: DONATE_URL ? t('Buy me a coffee') : t('Star on GitHub'), value: 'support' },
      { label: t('Close'), value: 'close', primary: true },
    ],
  }).then((choice) => {
    if (choice === 'code') api.openExternal(REPO_URL);
    if (choice === 'support') api.openExternal(DONATE_URL || REPO_URL);
  });
}

/** GitHub, Discord and Reddit, for the About box. Brand names, so not translated. */
function communityLinks() {
  const link = (label: string, iconName: string, url: string) => {
    const a = h('a', { href: url, class: 'about-link' }, icon(iconName), label);
    a.addEventListener('click', (e) => {
      e.preventDefault();
      api.openExternal(url);
    });
    return a;
  };
  return h('p', { class: 'about-links' },
    link('GitHub', 'git-branch', REPO_URL),
    link('Discord', 'message-circle', DISCORD_URL),
    link('Reddit', 'messages-square', REDDIT_URL),
  );
}

function showShortcuts() {
  void import('./shortcuts-dialog').then(({ shortcutsDialog }) => shortcutsDialog());
}
// from Settings
window.addEventListener('inkleaf-shortcuts', showShortcuts);

// --- start up ------------------------------------------------------------------------------------

/** On a phone the page list and properties are drawers that start closed. */
function setUpPhoneLayout() {
  document.documentElement.classList.add('mobile');
  const app = $('#app');
  app.classList.add('sidebar-hidden', 'inspector-hidden');
  const closeDrawers = () => {
    if (app.classList.contains('sidebar-hidden') && app.classList.contains('inspector-hidden')) return;
    app.classList.add('sidebar-hidden', 'inspector-hidden');
    updatePanelButtons();
  };
  const scrim = h('div', { class: 'scrim', 'aria-hidden': 'true' });
  scrim.addEventListener('click', closeDrawers);
  $('#workspace').append(scrim);
  // picking a page, bookmark or comment takes you there, so get the drawer out of the way
  $('#sidebar').addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    if (target.closest('.thumb, .bm-title, .comment-item')) {
      setTimeout(closeDrawers, 120);
    }
  });
  // the phone's back button closes a drawer before anything else
  window.addEventListener('inkleaf-back', (e) => {
    if (!app.classList.contains('sidebar-hidden') || !app.classList.contains('inspector-hidden')) {
      closeDrawers();
      e.preventDefault();
    }
  });
}

async function start() {
  localizeStatic();
  // buttons for things this device can't do (on a phone: new windows, updates…)
  document.querySelectorAll<HTMLElement>('[data-command]').forEach((el) => {
    if (!supports(el.dataset.command!)) el.hidden = true;
  });
  if (isMobile()) setUpPhoneLayout();
  if (isMobile()) {
    // on a phone, the paired device is a computer
    const send = $('#send-to-device');
    send.title = t('Send to computer');
    send.querySelector('[data-icon]')?.setAttribute('data-icon', 'monitor');
  }
  hydrateIcons();
  setupRail();
  if (!isMobile() && !api.engine) {
    const layout = savedLayout();
    setLayout(layout.ribbon, false);
    // someone who knows the classic layout hears about the ribbon once
    if (!layout.chosen && !layout.ribbon) {
      try { localStorage.setItem(LAYOUT_KEY, 'classic'); } catch { /* fine */ }
      setTimeout(() => toast(t('New: a ribbon toolbar, like Word’s. Try it from the menu: {path}.', { path: `${t('View')} › ${t('Ribbon Toolbar')}` }), 'info', 9000), 2500);
    }
  }
  // Settings (or another window's choice) can switch layouts
  window.addEventListener('inkleaf-layout', (e) => setLayout((e as CustomEvent<boolean>).detail, true));
  if (!isMobile()) sidebarResizer($('#app'), $('#sidebar'), $('#workspace'));
  try {
    if (!isMobile() && localStorage.getItem('inkleaf.sidebar-hidden')) $('#app').classList.add('sidebar-hidden');
    if (!isMobile() && localStorage.getItem('inkleaf.inspector-hidden')) $('#app').classList.add('inspector-hidden');
  } catch {
    // ignore
  }
  const [theme, info] = await Promise.all([api.theme(), api.info()]);
  currentTheme = theme;
  packaged = info.packaged;
  userName = info.userName;
  try {
    // comments are signed with the computer's account name until you change it
    if (localStorage.getItem('inkleaf.author') === null && userName) localStorage.setItem('inkleaf.author', userName);
    const mode = localStorage.getItem('inkleaf.mode') as ReadingMode | null;
    if (mode === 'spread' || mode === 'single') viewer.setMode(mode);
  } catch {
    // storage unavailable: defaults are fine
  }
  api.onUpdate(onUpdate);
  void import('./link-ui').then((m) => m.watchLink());
  // language packs download in the background the first time they're needed
  api.onPackProgress(({ received, total }) => {
    if (!total) return;
    const mb = (n: number) => (n / 1048576).toFixed(n < 10485760 ? 1 : 0);
    liveStatus(received >= total ? null : t('Downloading a language pack… {done} of {total} MB', { done: mb(received), total: mb(total) }));
    if (received >= total) toast(t('Language pack downloaded. It works offline from now on.'), 'success');
  });
  updateToolButtons();
  updatePanelButtons();
  updateChrome();
  renderWelcome();
  // in engine mode the phone app asks itself, on its own welcome screen
  if (info.needsAgreement && !api.engine) await askForAgreement();
  // the first time, offer the built-in AI (installed builds only: the
  // Windows installer may already have asked, and then this stays away)
  if (info.packaged && !isMobile() && !api.engine) {
    setTimeout(() => void import('./get-started').then((m) => m.maybeGetStarted(api, !!info.store)).catch(() => {}), 1500);
  }

  // exact font widths and the PDF writer aren't needed until you edit, so
  // fetch them once the window is showing
  const warmUp = () => {
    loadFontMetrics().then(() => viewer.redraw());
    import('./exporter').catch(() => {}); // so the first save doesn't wait for it
  };
  if ('requestIdleCallback' in window) requestIdleCallback(warmUp, { timeout: 1500 });
  else setTimeout(warmUp, 300);

  api.onMenu((command: MenuCommand) => run(command));
  api.onSaveBeforeClose(() => saveAllBeforeClose());
  api.onCombine?.((request) => void combineFiles(request));
  // one after another, so several files (last session's, say) keep their order
  let opened = Promise.resolve();
  api.onOpenFile((file) => {
    opened = opened.then(() => openFile(file)).catch(() => {});
  });
  // which files are open here, for next time: on every change, and now and then for the page
  if (api.reportSession) setInterval(reportSession, 3000);
  // closing the window (or the app) keeps each file's page too
  addEventListener('pagehide', () => tabs.forEach(rememberReadingPlace));
  offerRecovery();

  if (api.engine) await startEngineMode();

  // for automated tests only: exposes internals without touching the UI
  (window as unknown as { __inkleaf: unknown }).__inkleaf = {
    getDoc, viewer, editor, exportPdf, autosave, t, tabCount: () => tabs.length, run: (c: Command) => run(c),
    /** What the folder search shows, for tests. */
    searchState: () => searchPanel.description,
    allDocs: () => tabs.map((t) => t.doc),
    openFile: (file: OpenedFile) => openFile(file),
    exportBatch: async (d: EditorDoc, groups: string[][]) => (await import('./exporter')).exportBatch(d, groups),
    core: async () => (await import('./core')).core,
    xfaScripts: () => scriptsOf(xfaOf(doc)),
    debug: {
      boxLines: (a: TextAnnot) => boxLines(a),
      /** Where a text box's middle and its two ends are on the screen. */
      textEnds: (a: TextAnnot) => {
        const page = doc!.pages.find((p) => doc!.annots(p.id).some((x) => x.id === a.id))!;
        const view = viewer.viewAt(document.querySelector(`.page[data-page-id="${page.id}"]`))!;
        const r = view.el.getBoundingClientRect();
        const screen = ([x, y]: [number, number]) => { const [lx, ly] = viewer.toLocal(view, x, y); return [r.left + lx, r.top + ly]; };
        const [start, end] = handlesFor(a);
        return { start: screen(start), end: screen(end), middle: screen([(start[0] + end[0]) / 2, (start[1] + end[1]) / 2]) };
      },
    },
  };
}

/** In engine mode there's no rail button to open menus from: they open from the bottom middle. */
function engineAnchor(): HTMLElement {
  let el = document.getElementById('engine-anchor');
  if (!el) {
    el = h('div', { id: 'engine-anchor', style: 'position:fixed;left:50%;bottom:12px;width:1px;height:1px' });
    document.body.append(el);
  }
  return el;
}

/** Hands the editor to the native Android screens (see engine.ts). */
async function startEngineMode() {
  engine = await import('./engine');
  toastHook.send = engine.sendToast;
  engine.startEngine({
    docs: () => tabs.map((tab) => ({ id: tab.id, doc: tab.doc })),
    active: () => (activeTab ? { id: activeTab.id, doc: activeTab.doc } : null),
    activate: (id) => {
      const tab = tabs.find((t) => t.id === id);
      if (tab) activate(tab);
    },
    close: async (id, discard) => {
      const tab = tabs.find((t) => t.id === id);
      if (!tab) return true;
      // the app has already asked about unsaved changes
      if (discard) tab.doc.markSaved(tab.doc.name, tab.doc.path);
      return closeTab(tab);
    },
    openPath: async (path) => openFile(await api.openRecent(path)),
    run: (command) => run(command as Command),
    startSign: () => startSign(),
    hubTool: (command) => runHubTool(command),
    startImage: () => startImage(),
    save: () => save(),
    autosave,
    editor,
    viewer,
  });
}

start();
