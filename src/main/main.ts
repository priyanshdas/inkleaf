// SPDX-License-Identifier: GPL-3.0-or-later
import { t } from '../shared/i18n';
import { app, clipboard, nativeImage, safeStorage, BrowserWindow, dialog, ipcMain, nativeTheme, protocol, screen, session, shell } from 'electron';
import os from 'node:os';
import tls from 'node:tls';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { safeLink } from './safe-link';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CombineRequest, DesktopSettings, OpenedFile, RecentFile, SessionState, ThemeSetting } from '../shared/api';
import type { WindowCommand } from '../shared/commands';
import { buildMenu } from './menu';
import { catalog, loadLocale } from './locale';
import { CONVERTIBLE } from '../shared/api';
import { findOffice, htmlToPdf, officeToPdf, urlToPdf } from './convert';
import { ensurePacks, packPath, packStatus, removePacks } from './packs';
import { aiStatus, ask, listModels, removeKey, saveConfig } from './ai';
import { cancelDownload, downloadModel, removeModel, shutdownLocalAi } from './local-ai';
import { forget as forgetDevice, linkStatus, sendToDevice, startLink, startPairing } from './link';
import { checkForUpdates, installUpdate, startUpdates } from './updates';
import { defaultAppState, keepPdfPreviews, makeDefaultApp } from './default-app';
import { listScanners, scanningSupported, scanPages, type ScanOptions } from './scanner';
import { openForThisDevice, receiveCode } from './device-key';
import {
  announceTray, applyDesktopSettings, Batcher, byName, desktopSettings, desktopState, isImage, markOwnWrite,
  parseLaunch, refreshJumpList, refreshTray, startDesktop, startedAtLogin, type Launch,
} from './desktop';
import { fetchPickup, forgetPickup, startSending, stopSending } from './pickup';

// Lets tests run with a clean profile. Ignored in packaged builds.
if (!app.isPackaged && process.env.INKLEAF_USER_DATA) app.setPath('userData', process.env.INKLEAF_USER_DATA);

/** The Microsoft Store version. Tests of a development build can pretend to be it; a packaged app can't. */
const storeVersion = () => !!process.windowsStore || (!app.isPackaged && process.env.INKLEAF_TEST_STORE === '1');

// The renderer is served from app://inkleaf/ rather than file://, which gives
// it a proper origin (so CSP 'self' means something) and keeps it from
// reading arbitrary files off disk.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
]);

const rendererDir = path.join(__dirname, 'renderer');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.pfb': 'application/octet-stream',
  '.bcmap': 'application/octet-stream',
  '.icc': 'application/octet-stream',
  '.gz': 'application/gzip',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data: blob:",
  "connect-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

async function serveAppFile(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.host !== 'inkleaf') return new Response('Not found', { status: 404 });

  const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
  let file = path.normalize(path.join(rendererDir, relative));
  if (relative.startsWith('packs/')) {
    // language packs: the text-recognition models that ship with the app,
    // then whatever has been downloaded
    const name = relative.slice('packs/'.length);
    const bundled = name.startsWith('ocr/') ? path.join(rendererDir, 'vendor', 'tesseract', 'lang', path.basename(name)) : null;
    const found = bundled && existsSync(bundled) ? bundled : packPath(name);
    if (!found) return new Response('Not found', { status: 404 });
    file = found;
  } else if (!file.startsWith(rendererDir + path.sep)) {
    return new Response('Forbidden', { status: 403 });
  }

  try {
    const body = await fs.readFile(file);
    const headers: Record<string, string> = {
      'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    };
    if (file.endsWith('.html')) headers['Content-Security-Policy'] = CSP;
    return new Response(body, { headers });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

// --- windows ---------------------------------------------------------------

interface WindowContext {
  win: BrowserWindow;
  /** Paths this window may overwrite: ones the user opened or picked in Save As. */
  allowedPaths: Set<string>;
  /** Folders picked for a folder search, and the PDFs found in them: the only ones it may list and read. */
  searchFolders: Set<string>;
  searchFiles: Set<string>;
  /** The batch run in progress: the files it may read and the folder it writes into. */
  batch: { files: Set<string>; folder: string; out: string | null } | null;
  hasDocument: boolean;
  dirty: boolean;
  dirtyCount: number;
  dirtyName: string;
  title: string;
  closeConfirmed: boolean;
  ready: boolean;
  pendingFiles: OpenedFile[];
  /** Files to combine, held like pendingFiles until the page is listening. */
  pendingCombines: CombineRequest[];
  /** Menu commands to run once the page is listening ("Open a PDF…" from the taskbar). */
  pendingMenu: string[];
}

const windows = new Map<number, WindowContext>();

function contextFor(sender: Electron.WebContents): WindowContext {
  const ctx = windows.get(sender.id);
  if (!ctx) throw new Error(t('Unknown window'));
  return ctx;
}

const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');

// --- small settings & recent files --------------------------------------------

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const recentFile = () => path.join(app.getPath('userData'), 'recent.json');

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file: string, value: unknown) {
  try {
    writeFileSync(file, JSON.stringify(value));
  } catch {
    // losing a setting isn't worth an error dialog
  }
}

// The window frame is the same deep green in both themes, so the native
// window buttons drawn over it need light symbols either way.
const FRAME = { light: '#123b2f', dark: '#0d241d' };
const FRAME_SYMBOLS = '#d9e8e1';
const TITLEBAR_HEIGHT = 40;

function frameColour() {
  return nativeTheme.shouldUseDarkColors ? FRAME.dark : FRAME.light;
}

function applyTheme(setting: ThemeSetting) {
  nativeTheme.themeSource = setting;
  for (const ctx of windows.values()) {
    if (process.platform !== 'darwin' && !ctx.win.isDestroyed()) {
      ctx.win.setTitleBarOverlay({ color: frameColour(), symbolColor: FRAME_SYMBOLS, height: TITLEBAR_HEIGHT });
    }
  }
}

const MAX_RECENT = 12;

/**
 * Where the Open dialog starts: the folder the last file was picked from in
 * it, or else the folder of the last file opened any way, if it's still there.
 */
function openFolder(): string | undefined {
  const saved = readJson<{ openFolder?: unknown }>(settingsFile(), {}).openFolder;
  const recent = recentList()[0]?.path;
  for (const folder of [saved, recent && path.dirname(recent)]) {
    if (typeof folder === 'string' && folder && existsSync(folder)) return folder;
  }
  return undefined;
}

function recentList(): RecentFile[] {
  return readJson<RecentFile[]>(recentFile(), []).filter((r) => r && typeof r.path === 'string');
}

function rememberRecent(filePath: string) {
  const previous = recentList();
  const old = previous.find((r) => r.path === filePath);
  const entry: RecentFile = { path: filePath, name: path.basename(filePath), openedAt: Date.now(), thumb: old?.thumb ?? null };
  writeJson(recentFile(), [entry, ...previous.filter((r) => r.path !== filePath)].slice(0, MAX_RECENT));
  app.addRecentDocument(filePath);
  // the taskbar button's list and the tray menu show recent files too
  refreshJumpList();
  refreshTray();
}

function loadBounds(): Electron.Rectangle | null {
  try {
    const saved = JSON.parse(readFileSync(stateFile(), 'utf8'));
    // only reuse it if it still fits on a connected display
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return saved.x >= a.x - 50 && saved.y >= a.y - 50 && saved.x < a.x + a.width && saved.y < a.y + a.height;
    });
    return visible ? saved : null;
  } catch {
    return null;
  }
}

function saveBounds(win: BrowserWindow) {
  if (win.isMinimized() || win.isFullScreen()) return;
  try {
    writeFileSync(stateFile(), JSON.stringify(win.getNormalBounds()));
  } catch {
    // not worth bothering anyone about
  }
}

function createWindow(fileToOpen?: OpenedFile): BrowserWindow {
  const saved = loadBounds();
  // cascade new windows slightly so they don't stack perfectly
  const offset = windows.size * 28;
  const win = new BrowserWindow({
    width: saved?.width ?? 1280,
    height: saved?.height ?? 840,
    x: saved ? saved.x + offset : undefined,
    y: saved ? saved.y + offset : undefined,
    minWidth: 760,
    minHeight: 520,
    title: 'InkLeaf PDF',
    backgroundColor: frameColour(),
    show: false,
    // our own title bar: the app draws the tabs, the OS draws the window buttons
    titleBarStyle: 'hidden',
    ...(process.platform === 'darwin'
      ? { trafficLightPosition: { x: 14, y: 13 } }
      : { titleBarOverlay: { color: frameColour(), symbolColor: FRAME_SYMBOLS, height: TITLEBAR_HEIGHT } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  });

  const ctx: WindowContext = {
    win,
    allowedPaths: new Set(),
    searchFolders: new Set(),
    searchFiles: new Set(),
    batch: null,
    hasDocument: false,
    dirty: false,
    dirtyCount: 0,
    dirtyName: '',
    title: 'InkLeaf PDF',
    closeConfirmed: false,
    ready: false,
    pendingFiles: fileToOpen ? [fileToOpen] : [],
    pendingCombines: [],
    pendingMenu: [],
  };
  const id = win.webContents.id;
  windows.set(id, ctx);
  if (fileToOpen?.path) ctx.allowedPaths.add(fileToOpen.path);

  win.once('ready-to-show', () => win.show());
  win.loadURL('app://inkleaf/index.html');

  // Links inside PDFs open in the real browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('app://inkleaf/')) event.preventDefault();
  });

  win.on('close', (event) => {
    saveBounds(win);
    if (!ctx.dirty || ctx.closeConfirmed) return;
    event.preventDefault();

    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: [t('Save'), t('Don’t save'), t('Cancel')],
      defaultId: 0,
      cancelId: 2,
      message: ctx.dirtyCount > 1
        ? t('You have unsaved changes in {count} documents. Save them?', { count: ctx.dirtyCount })
        : t('Do you want to save the changes you made to “{name}”?', { name: ctx.dirtyName || ctx.title }),
      detail: t('Your changes will be lost if you don’t save them.'),
    });
    if (choice === 1) {
      ctx.closeConfirmed = true;
      win.close();
    } else if (choice === 0) {
      win.webContents.send('save-before-close');
    }
  });

  win.on('closed', () => {
    windows.delete(id);
    // a window closed on its own: its files no longer count as open. The
    // last one's are kept, so they come back next time.
    if (sessions.has(id) && windows.size > 0 && !quitting) {
      sessions.delete(id);
      saveSession();
    } else {
      sessions.delete(id);
    }
    if (windows.size === 0 && !quitting && keepsRunning()) {
      refreshTray(true);
      announceTray();
    }
  });
  return win;
}

// --- last session --------------------------------------------------------------------------

const sessionFile = () => path.join(app.getPath('userData'), 'session.json');
/** Each open window's files, by window. */
const sessions = new Map<number, SessionState>();
let quitting = false;

function saveSession() {
  const open = [...windows.keys()].map((id) => sessions.get(id)).filter((s): s is SessionState => !!s && s.tabs.length > 0);
  writeJson(sessionFile(), { windows: open, savedAt: Date.now() });
}

/** A place in a file: a page from 0 plus how far down it (2.4 is 40% down the third page). */
const placeIn = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) / 1000 : 0;
};

/** Opens last session's files, a window for each window there was. False if there was nothing to bring back. */
async function restoreSession(): Promise<boolean> {
  const saved = readJson<{ windows?: SessionState[] }>(sessionFile(), {}).windows ?? [];
  let restored = false;
  for (const state of saved) {
    const paths = (state.tabs ?? []).filter((tab) => typeof tab?.path === 'string' && /\.pdf$/i.test(tab.path) && existsSync(tab.path));
    if (!paths.length) continue;
    // the window starts up while the files are read, rather than after
    const win = createWindow();
    const ctx = windows.get(win.webContents.id)!;
    const files: OpenedFile[] = [];
    for (const tab of paths) {
      try {
        const data = await readBytes(tab.path);
        files.push({ path: tab.path, name: path.basename(tab.path), data, page: placeIn(tab.page) });
      } catch {
        // moved or unreadable since: skip it
      }
    }
    restored = true;
    // couldn't read any of them after all: the empty window stays, as it would have anyway
    if (!files.length) continue;
    for (const file of files) {
      ctx.allowedPaths.add(file.path!);
      deliver(ctx, file);
    }
    // the tab that was in front comes to the front again (opening a file that's already open just switches to it)
    const active = files.find((f) => f.path === state.active);
    if (active && active !== files[files.length - 1]) deliver(ctx, { path: active.path, name: active.name, data: new Uint8Array(0) });
  }
  return restored;
}

/** Inkleaf stays running without a window: in the tray. */
const keepsRunning = () => process.platform !== 'darwin' && (desktopSettings().keepInTray || startedHidden);
let startedHidden = false;

/** Brings a window forward: the last one used, or a new one (with last session's files, if that's on). */
async function showSomeWindow() {
  const ctx = [...windows.values()].find((c) => !c.win.isDestroyed());
  if (ctx) {
    if (ctx.win.isMinimized()) ctx.win.restore();
    ctx.win.show();
    ctx.win.focus();
    return;
  }
  if (desktopSettings().reopenSession && (await restoreSession())) return;
  createWindow();
}

/**
 * A file's bytes. `new Uint8Array(buffer)` would copy them, which for a big
 * scan is hundreds of megabytes for nothing; this just looks at the same memory.
 */
const PICTURE_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
};

/** Files copied in the system's file manager, as paths. */
async function copiedFiles(items: Electron.ClipboardItem[]): Promise<string[]> {
  const found: string[] = [];
  const fromText = (text: string) => {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      try {
        if (line.startsWith('file://')) found.push(fileURLToPath(line));
        else if (path.isAbsolute(line) && !line.includes('\0')) found.push(line);
      } catch { /* not a local file */ }
    }
  };
  const read = async (item: Electron.ClipboardItem, type: string) => {
    try {
      const blob = await item.getType(type) as Blob;
      return type.includes('FileNameW')
        ? Buffer.from(await blob.arrayBuffer()).toString('utf16le').replace(/\0[\s\S]*$/, '')
        : await blob.text();
    } catch {
      return '';
    }
  };
  for (const item of items) {
    for (const type of item.types) {
      // Linux file managers (text/uri-list, GNOME's own list), macOS Finder
      // (public.file-url) and Windows Explorer (FileNameW)
      if (/uri-list|copied-files|file-url|FileNameW/i.test(type)) fromText(await read(item, type));
    }
  }
  return [...new Set(found)];
}

async function readBytes(file: string): Promise<Uint8Array> {
  const buf = await fs.readFile(file);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

async function readPdf(filePath: string): Promise<OpenedFile> {
  const resolved = path.resolve(filePath);
  const ext = path.extname(resolved).toLowerCase().slice(1);
  if (ext !== 'pdf' && !CONVERTIBLE.includes(ext)) {
    throw new Error(t('InkLeaf PDF opens PDFs, and documents, spreadsheets, slides, text and pictures it can turn into PDFs.'));
  }
  const data = await readBytes(resolved);
  if (ext !== 'pdf') {
    // converted files open as new, unsaved PDFs: the original is never
    // written to, so it doesn't get a path or a place in recent files
    return { path: null, name: path.basename(resolved), data };
  }
  rememberRecent(resolved);
  return { path: resolved, name: path.basename(resolved), data };
}

/** A file sent from a paired phone: opens as a new, unsaved tab in the last window used. */
function openFromPhone(file: OpenedFile) {
  const focused = BrowserWindow.getFocusedWindow();
  const target = (focused && windows.get(focused.webContents.id)) ?? [...windows.values()].find((c) => !c.win.isDestroyed());
  if (target) {
    deliver(target, file);
    target.win.flashFrame(!target.win.isFocused());
  } else {
    createWindow(file);
  }
}

/** Opens a file from the OS (double-click, command line, dock, a download), then prints or compresses it if asked. */
async function openFromSystem(filePath: string, then?: 'print' | 'compress') {
  // Open it as a new tab in the window you were last using. That window
  // comes first, so a new one starts up while the file is being read.
  const target = targetWindow();
  let file: OpenedFile;
  try {
    file = await readPdf(filePath);
  } catch (err) {
    dialog.showErrorBox(t('Couldn’t open file'), `${filePath}\n\n${(err as Error).message}`);
    return;
  }
  if (then) file.then = then;
  if (file.path) target.allowedPaths.add(file.path);
  deliver(target, file);
  if (!target.win.isFocused()) target.win.flashFrame(true);
}

function deliver(ctx: WindowContext, file: OpenedFile) {
  if (ctx.ready) ctx.win.webContents.send('open-file', file);
  else ctx.pendingFiles.push(file);
}

/** The window to open something in: the one in use, or a new one. */
function targetWindow(): WindowContext {
  const focused = BrowserWindow.getFocusedWindow();
  const found = (focused && windows.get(focused.webContents.id)) ?? [...windows.values()].find((c) => !c.win.isDestroyed());
  if (found) {
    if (found.win.isMinimized()) found.win.restore();
    found.win.show();
    found.win.focus();
    return found;
  }
  return windows.get(createWindow().webContents.id)!;
}

/** Makes one new PDF out of several files (PDFs, pictures, documents), in name order. */
async function combine(paths: string[]) {
  const files: OpenedFile[] = [];
  for (const p of byName(paths)) {
    try {
      files.push({ path: null, name: path.basename(p), data: await readBytes(p) });
    } catch (err) {
      dialog.showErrorBox(t('Couldn’t open file'), `${p}\n\n${(err as Error).message}`);
    }
  }
  if (!files.length) return;
  const allPictures = paths.every(isImage);
  const request: CombineRequest = { name: allPictures ? t('Pictures.pdf') : t('Combined.pdf'), files };
  const ctx = targetWindow();
  if (ctx.ready) ctx.win.webContents.send('combine-files', request);
  else ctx.pendingCombines.push(request);
}

// File Explorer starts Inkleaf once per selected file; these gather each lot back up
const combining = new Batcher(900, (files) => void combine(files));
const pictures = new Batcher(600, (files) => (files.length > 1 ? void combine(files) : files.forEach((f) => void openFromSystem(f))));

/** Does what Inkleaf was started (or started again) with. */
async function handleLaunch(launch: Launch, firstStart: boolean) {
  if (launch.newWindow) createWindow();
  if (launch.openDialog) {
    const ctx = targetWindow();
    if (ctx.ready) ctx.win.webContents.send('menu', 'open');
    else ctx.pendingMenu.push('open');
  }
  const { intent, files } = launch;
  if (intent === 'merge' || intent === 'combine') {
    if (files.length) combining.add(files);
    return;
  }
  if (intent === 'print' || intent === 'compress') {
    for (const f of files) void openFromSystem(f, intent);
    return;
  }
  // several pictures at once (dropped on Inkleaf's icon, say) become one PDF
  const images = files.filter(isImage);
  if (images.length) pictures.add(images);
  for (const f of files.filter((f) => !isImage(f))) await openFromSystem(f);
  if (firstStart && !files.length && !launch.newWindow && !launch.openDialog) {
    if (startedAtLogin(launch)) {
      // signed in: wait quietly in the tray
      startedHidden = true;
      refreshTray(true);
      return;
    }
    await showSomeWindow();
  } else if (!firstStart && !files.length && !launch.newWindow && !launch.openDialog) {
    // started again with nothing to open (clicking its shortcut): show it
    await showSomeWindow();
  }
}

/** Inkleaf's own arguments start after the program (and, from source, after the app's folder). */
const argStart = () => (app.isPackaged ? 1 : 2);

/** What a save into a folder InkLeaf can only read fails with. */
const READ_ONLY_FOLDER = 'inkleaf:read-only-folder';

async function writeFileSafely(target: string, data: Uint8Array) {
  // Write next to the target first so a crash or full disk never leaves the
  // user with half a PDF where their document used to be.
  const temp = `${target}.inkleaf-${process.pid}.tmp`;
  // so a PDF saved into Downloads isn't taken for a new download
  markOwnWrite(target);
  try {
    await fs.writeFile(temp, data);
  } catch {
    // Some places let us change the file but not add one beside it: a file
    // handed over by the Flatpak file chooser, or a folder the sandbox can
    // only read. Write straight into the file instead.
    await fs.rm(temp, { force: true }).catch(() => {});
    try {
      await fs.writeFile(target, data);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') {
        // the window turns this into Save As, with its own message
        throw new Error(READ_ONLY_FOLDER);
      }
      throw err;
    }
    return;
  }
  try {
    await fs.rename(temp, target);
  } catch {
    await fs.writeFile(target, data);
    await fs.rm(temp, { force: true });
  }
}

const backupsDir = () => path.join(app.getPath('userData'), 'Backups');
const recoveryDir = () => path.join(app.getPath('userData'), 'Recovery');
const backedUp = new Set<string>();
let recoveryListed = false;
const MAX_BACKUPS = 40;

/** Recovery ids come from the renderer: keep them to safe file names. */
function recoveryId(id: string): string | null {
  const s = String(id);
  return /^[A-Za-z0-9_-]{1,64}$/.test(s) ? s : null;
}

/** Keeps the newest backups only, so the folder can't grow forever. */
async function pruneBackups(dir: string) {
  const files = await Promise.all((await fs.readdir(dir)).filter((n) => n.endsWith('.pdf')).map(async (n) => ({ n, t: (await fs.stat(path.join(dir, n))).mtimeMs })));
  files.sort((a, b) => b.t - a.t);
  for (const f of files.slice(MAX_BACKUPS)) await fs.rm(path.join(dir, f.n), { force: true });
}

function safeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').trim().slice(0, 180);
  return cleaned || 'document.pdf';
}

function runWindowCommand(command: WindowCommand, win: BrowserWindow | null) {
  if (command === 'new-window') createWindow();
  else if (command === 'quit') app.quit();
  else if (!win) return;
  else if (command === 'fullscreen') win.setFullScreen(!win.isFullScreen());
  else if (command === 'devtools' && !app.isPackaged) win.webContents.toggleDevTools();
}

// --- IPC -------------------------------------------------------------------

// --- terms ------------------------------------------------------------------
// The Windows installer and the macOS disk image show the terms before
// installing. The portable and Linux builds have no such page, so the app
// asks once on first start instead. Bump this when the terms change.
const TERMS_VERSION = '2026-11-13';
const legalFile = () => path.join(app.getPath('userData'), 'legal.json');

function needsAgreement(): boolean {
  if (!app.isPackaged) return false;
  const installed = (process.platform === 'win32' && !process.env.PORTABLE_EXECUTABLE_FILE) || process.platform === 'darwin';
  if (installed) return false;
  try {
    return JSON.parse(readFileSync(legalFile(), 'utf8')).agreed !== TERMS_VERSION;
  } catch {
    return true;
  }
}

function registerIpc() {
  ipcMain.handle('packs:status', () => packStatus());
  ipcMain.handle('packs:ensure', (event, names: unknown) => {
    if (!Array.isArray(names) || !names.every((n) => typeof n === 'string')) throw new Error(t('Bad request.'));
    return ensurePacks(names, event.sender);
  });
  ipcMain.handle('packs:remove', (_event, prefix: unknown) => removePacks(typeof prefix === 'string' ? prefix : ''));
  ipcMain.handle('app:agree-terms', async () => {
    await fs.writeFile(legalFile(), JSON.stringify({ agreed: TERMS_VERSION, at: new Date().toISOString() }));
  });
  ipcMain.handle('app:info', () => ({
    needsAgreement: needsAgreement(),
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron,
    packaged: app.isPackaged,
    store: storeVersion(),
    userName: (() => {
      try {
        return os.userInfo().username;
      } catch {
        return '';
      }
    })(),
  }));

  ipcMain.handle('file:open-dialog', async (event) => {
    const ctx = contextFor(event.sender);
    const result = await dialog.showOpenDialog(ctx.win, {
      title: t('Open'),
      // Ctrl-click or Shift-click picks several, and each opens in its own tab
      properties: ['openFile', 'multiSelections'],
      defaultPath: openFolder(),
      filters: [
        { name: t('PDFs and files InkLeaf PDF can convert'), extensions: ['pdf', ...CONVERTIBLE] },
        { name: t('PDF documents'), extensions: ['pdf'] },
      ],
    });
    const files: OpenedFile[] = [];
    const failed: { name: string; message: string }[] = [];
    if (result.canceled || !result.filePaths.length) return { files, failed };
    // next time, the dialog starts here (even after a restart)
    writeJson(settingsFile(), { ...readJson(settingsFile(), {}), openFolder: path.dirname(result.filePaths[0]) });
    for (const filePath of result.filePaths) {
      try {
        const file = await readPdf(filePath);
        if (file.path) ctx.allowedPaths.add(file.path);
        files.push(file);
      } catch (err) {
        failed.push({ name: path.basename(filePath), message: err instanceof Error ? err.message : String(err) });
      }
    }
    return { files, failed };
  });

  // --- searching a folder of PDFs (brought over from ASDW22A's fork) ---------------------------

  /** The PDFs in a folder, subfolders included, up to 5000 of them. */
  const listFolder = async (ctx: WindowContext, folder: string) => {
    const files: { path: string; name: string; size: number; mtime: number }[] = [];
    const walk = async (dir: string, depth: number) => {
      if (depth > 12 || files.length >= 5000) return;
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return; // a folder it may not read is skipped, not fatal
      }
      for (const entry of entries) {
        if (files.length >= 5000) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name.startsWith('.') || /^(node_modules|\$RECYCLE\.BIN|System Volume Information)$/i.test(entry.name)) continue;
          await walk(full, depth + 1);
        } else if (entry.isFile() && /\.pdf$/i.test(entry.name)) {
          try {
            const stat = await fs.stat(full);
            ctx.searchFiles.add(full);
            files.push({ path: full, name: entry.name, size: stat.size, mtime: Math.round(stat.mtimeMs) });
          } catch {
            // gone between the listing and the stat
          }
        }
      }
    };
    const exists = await fs.stat(folder).then((s) => s.isDirectory()).catch(() => false);
    if (exists) await walk(folder, 0);
    return { folder, files, exists };
  };

  ipcMain.handle('folder:list', async (event) => {
    const ctx = contextFor(event.sender);
    const picked = await dialog.showOpenDialog(ctx.win, {
      title: t('Choose a folder to search'),
      properties: ['openDirectory'],
      defaultPath: openFolder(),
    });
    if (picked.canceled || !picked.filePaths[0]) return null;
    const folder = path.resolve(picked.filePaths[0]);
    ctx.searchFolders.add(folder);
    return listFolder(ctx, folder);
  });

  // listing it again for a later search: only a folder the person picked in this window
  ipcMain.handle('folder:scan', async (event, folder: unknown) => {
    const ctx = contextFor(event.sender);
    const wanted = path.resolve(String(folder));
    if (!ctx.searchFolders.has(wanted)) throw new Error('Not a folder picked for searching');
    return listFolder(ctx, wanted);
  });

  // reading one of the files a listing found, and nothing else
  ipcMain.handle('folder:read', async (event, file: unknown) => {
    const ctx = contextFor(event.sender);
    const wanted = path.resolve(String(file));
    if (!ctx.searchFiles.has(wanted)) throw new Error('Not a file from the folder being searched');
    return new Uint8Array(await fs.readFile(wanted));
  });

  /**
   * The text of a folder's pages, so a second search of it doesn't read every
   * file again. One file per folder in the app's own data folder, newest 20 kept.
   */
  const searchIndexDir = () => path.join(app.getPath('userData'), 'Folder Index');
  const searchIndexFile = (folder: string) => path.join(searchIndexDir(), `${createHash('sha1').update(folder).digest('hex').slice(0, 16)}.json`);
  const pruneSearchIndex = async () => {
    try {
      const names = (await fs.readdir(searchIndexDir())).filter((n) => n.endsWith('.json'));
      if (names.length <= 20) return;
      const stats = await Promise.all(names.map(async (n) => ({ n, t: (await fs.stat(path.join(searchIndexDir(), n))).mtimeMs })));
      stats.sort((a, b) => b.t - a.t);
      for (const old of stats.slice(20)) await fs.rm(path.join(searchIndexDir(), old.n), { force: true });
    } catch {
      // a cache it can't prune is still a cache it can read
    }
  };
  ipcMain.handle('search:index-read', async (event, folder: unknown) => {
    const wanted = path.resolve(String(folder));
    if (!contextFor(event.sender).searchFolders.has(wanted)) return null;
    try {
      return await fs.readFile(searchIndexFile(wanted), 'utf8');
    } catch {
      return null;
    }
  });
  ipcMain.handle('search:index-write', async (event, folder: unknown, json: unknown) => {
    const wanted = path.resolve(String(folder));
    if (!contextFor(event.sender).searchFolders.has(wanted)) return;
    const text = String(json);
    if (text.length > 40 * 1024 * 1024) return; // a folder too big to keep, not an error
    try {
      await fs.mkdir(searchIndexDir(), { recursive: true });
      await fs.writeFile(searchIndexFile(wanted), text);
      await pruneSearchIndex();
    } catch {
      // the index only saves time; losing it loses no answers
    }
  });
  ipcMain.handle('search:index-clear', async () => {
    await fs.rm(searchIndexDir(), { recursive: true, force: true }).catch(() => undefined);
  });

  // --- batch steps (brought over from ASDW22A's fork) ----------------------------------------
  //
  // A list of steps is one small JSON file in the app's own data folder. A run
  // reads only the PDFs in the folder the person picked, and writes only into a
  // new folder beside it, named after both: the inputs are never written to.

  const macrosDir = () => path.join(app.getPath('userData'), 'Batch Steps');
  const macroFile = (id: unknown) => path.join(macrosDir(), `${String(id).replace(/[^\w-]+/g, '_').slice(0, 80) || 'steps'}.json`);
  ipcMain.handle('macros:list', async () => {
    let names: string[] = [];
    try {
      names = (await fs.readdir(macrosDir())).filter((n) => n.endsWith('.json')).sort();
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const name of names) {
      // a file that can't be read is left where it is, not deleted
      const text = await fs.readFile(path.join(macrosDir(), name), 'utf8').catch(() => null);
      if (text && text.length < 1024 * 1024) out.push(text);
    }
    return out;
  });
  ipcMain.handle('macros:write', async (_event, id: unknown, json: unknown) => {
    const text = String(json);
    if (text.length > 1024 * 1024) throw new Error(t('That list of steps is too large to keep.'));
    await fs.mkdir(macrosDir(), { recursive: true });
    await writeFileSafely(macroFile(id), Buffer.from(text, 'utf8'));
  });
  ipcMain.handle('macros:delete', async (_event, id: unknown) => {
    await fs.rm(macroFile(id), { force: true });
  });

  ipcMain.handle('batch:pick-folder', async (event) => {
    const ctx = contextFor(event.sender);
    const picked = await dialog.showOpenDialog(ctx.win, {
      title: t('Choose the folder of PDFs to run the steps on'),
      properties: ['openDirectory'],
      defaultPath: openFolder(),
    });
    if (picked.canceled || !picked.filePaths[0]) return null;
    const folder = path.resolve(picked.filePaths[0]);
    const listed = await listFolder(ctx, folder);
    ctx.batch = { files: new Set(listed.files.map((f) => f.path)), folder, out: null };
    return listed;
  });
  ipcMain.handle('batch:read', async (event, file: unknown) => {
    const batch = contextFor(event.sender).batch;
    const wanted = path.resolve(String(file));
    if (!batch?.files.has(wanted)) throw new Error('Not a file from the folder being run');
    return new Uint8Array(await fs.readFile(wanted));
  });
  // the output folder: "<folder> (<name of the steps>)" beside the folder, or "(2)", "(3)"… if that's taken
  ipcMain.handle('batch:start', async (event, name: unknown) => {
    const batch = contextFor(event.sender).batch;
    if (!batch) throw new Error('Choose a folder first');
    const label = safeFileName(String(name)).replace(/\.pdf$/i, '').slice(0, 60) || 'Batch';
    const base = path.join(path.dirname(batch.folder), `${path.basename(batch.folder)} (${label})`);
    let out = base;
    for (let n = 2; existsSync(out); n++) out = `${base} (${n})`;
    await fs.mkdir(out, { recursive: true });
    batch.out = out;
    return out;
  });
  ipcMain.handle('batch:write', async (event, name: unknown, data: unknown) => {
    const batch = contextFor(event.sender).batch;
    if (!batch?.out) throw new Error('No batch run is under way');
    const target = path.join(batch.out, safeFileName(path.basename(String(name))));
    if (path.dirname(target) !== batch.out || batch.files.has(target)) throw new Error(t('A batch run never writes over the files it was given.'));
    await writeFileSafely(target, data as Uint8Array);
  });

  ipcMain.handle('file:open-path', async (event, filePath: string) => {
    const ctx = contextFor(event.sender);
    const file = await readPdf(String(filePath));
    if (file.path) ctx.allowedPaths.add(file.path);
    return file;
  });

  ipcMain.handle('file:pick-convertible', async (event) => {
    const ctx = contextFor(event.sender);
    const result = await dialog.showOpenDialog(ctx.win, {
      title: t('Choose files to convert to PDF'),
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: t('Documents, spreadsheets, slides, text and pictures'), extensions: CONVERTIBLE },
        { name: 'Word', extensions: ['docx', 'doc', 'odt', 'rtf'] },
        { name: 'Excel', extensions: ['xlsx', 'xls', 'ods', 'csv'] },
        { name: 'PowerPoint', extensions: ['pptx', 'ppt', 'odp'] },
        { name: t('Text and web pages'), extensions: ['txt', 'md', 'markdown', 'html', 'htm'] },
        { name: t('Pictures'), extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'] },
      ],
    });
    if (result.canceled) return [];
    return Promise.all(result.filePaths.map(async (p) => ({ name: path.basename(p), data: await readBytes(p) })));
  });

  ipcMain.handle('file:pick-form-data', async (event) => {
    const ctx = contextFor(event.sender);
    const result = await dialog.showOpenDialog(ctx.win, {
      title: t('Choose a file with form data'),
      properties: ['openFile'],
      filters: [{ name: t('Form data (XML, XDP)'), extensions: ['xml', 'xdp'] }],
    });
    if (result.canceled || !result.filePaths[0]) return [];
    const p = result.filePaths[0];
    return [{ name: path.basename(p), data: await readBytes(p) }];
  });

  ipcMain.handle('file:pick-certificate', async (event) => {
    const ctx = contextFor(event.sender);
    const result = await dialog.showOpenDialog(ctx.win, {
      title: t('Choose your certificate file'),
      properties: ['openFile'],
      filters: [{ name: t('Certificate with private key (PFX, P12)'), extensions: ['pfx', 'p12'] }],
    });
    if (result.canceled || !result.filePaths[0]) return [];
    const p = result.filePaths[0];
    return [{ name: path.basename(p), data: await readBytes(p) }];
  });

  // the roots InkLeaf trusts when checking who signed a PDF: Node's list
  // (Mozilla's), and the system's own where Node can read it
  ipcMain.handle('sign:trusted-roots', () => {
    const system = (tls as unknown as { getCACertificates?: (kind: string) => string[] }).getCACertificates;
    let own: string[] = [];
    try {
      own = system?.('system') ?? [];
    } catch {
      own = [];
    }
    return [...new Set([...tls.rootCertificates, ...own])];
  });

  ipcMain.handle('convert:office-available', () => !!findOffice());
  ipcMain.handle('convert:office', (_event, name: string, data: Uint8Array) => officeToPdf(String(name), data));
  ipcMain.handle('convert:html', (_event, html: string, page) => htmlToPdf(String(html), page ?? {}));
  ipcMain.handle('convert:url', (_event, address: string) => urlToPdf(String(address)));

  ipcMain.handle('link:status', () => linkStatus());
  ipcMain.handle('link:pair', () => startPairing());
  ipcMain.handle('link:send', (_event, id: unknown, name: unknown, data: unknown) => {
    if (typeof id !== 'string' || typeof name !== 'string' || !(data instanceof Uint8Array)) throw new Error(t('Bad request.'));
    sendToDevice(id, name, data);
  });
  ipcMain.handle('link:forget', (_event, id: unknown) => forgetDevice(String(id)));
  ipcMain.handle('ai:status', () => aiStatus());
  ipcMain.handle('ai:save', (_event, config) => saveConfig(config ?? {}));
  ipcMain.handle('ai:models', (_event, config) => listModels(config ?? {}));
  ipcMain.handle('ai:remove-key', (_event, provider) => removeKey(provider));
  // answers being written, by window, so Stop can end the right one
  const answering = new Map<number, AbortController>();
  ipcMain.handle('ai:ask', async (event, request, streamId?: string) => {
    const sender = event.sender;
    const stop = new AbortController();
    answering.get(sender.id)?.abort();
    answering.set(sender.id, stop);
    const chunk = streamId ? (text: string) => { if (!sender.isDestroyed()) sender.send('ai:chunk', streamId, text); } : undefined;
    try {
      return await ask(request, chunk, stop.signal);
    } finally {
      if (answering.get(sender.id) === stop) answering.delete(sender.id);
    }
  });
  ipcMain.handle('ai:stop', (event) => answering.get(event.sender.id)?.abort());
  ipcMain.handle('local-ai:download', (_event, id: string) => {
    // the download carries on in the background; progress and the result arrive as events
    void downloadModel(String(id), (e) => {
      for (const win of BrowserWindow.getAllWindows()) if (!win.webContents.isDestroyed()) win.webContents.send('local-ai:event', e);
    }).catch(() => { /* reported through the 'failed' event */ });
  });
  ipcMain.handle('local-ai:cancel-download', () => cancelDownload());
  ipcMain.handle('local-ai:remove', (_event, id: string) => removeModel(String(id)));

  // scanners: errors come back as a sentence to show, not as a failed call
  ipcMain.handle('scan:list', async () => {
    if (!scanningSupported()) return { ok: false, unsupported: true };
    try {
      return { ok: true, scanners: await listScanners(t) };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  });
  ipcMain.handle('scan:pages', async (_event, id: unknown, options: Partial<ScanOptions> | undefined) => {
    try {
      return { ok: true, ...(await scanPages(String(id), options ?? {}, t)) };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  });

  ipcMain.handle('file:pick-pdfs', async (event, title?: unknown) => {
    const ctx = contextFor(event.sender);
    const result = await dialog.showOpenDialog(ctx.win, {
      title: typeof title === 'string' && title.length < 120 ? title : t('Choose PDFs to insert'),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: t('PDF documents'), extensions: ['pdf'] }],
    });
    if (result.canceled) return [];
    return Promise.all(
      result.filePaths.map(async (p) => ({ name: path.basename(p), data: await readBytes(p) })),
    );
  });

  ipcMain.handle('file:save', async (event, target: string, data: Uint8Array) => {
    const ctx = contextFor(event.sender);
    const resolved = path.resolve(String(target));
    if (!ctx.allowedPaths.has(resolved)) {
      throw new Error(t('This window isn’t allowed to write to that location. Use Save As instead.'));
    }
    await writeFileSafely(resolved, data);
    rememberRecent(resolved);
  });

  ipcMain.handle('file:save-as', async (event, data: Uint8Array, suggestedName: string) => {
    const ctx = contextFor(event.sender);
    const result = await dialog.showSaveDialog(ctx.win, {
      title: t('Save PDF'),
      defaultPath: safeFileName(suggestedName),
      filters: [{ name: t('PDF document'), extensions: ['pdf'] }],
    });
    if (result.canceled || !result.filePath) return null;
    let target = result.filePath;
    if (!target.toLowerCase().endsWith('.pdf')) target += '.pdf';
    await writeFileSafely(target, data);
    ctx.allowedPaths.add(target);
    rememberRecent(target);
    return target;
  });

  ipcMain.handle('file:save-many', async (event, files: { name: string; data: Uint8Array }[]) => {
    const ctx = contextFor(event.sender);
    const result = await dialog.showOpenDialog(ctx.win, {
      title: t('Choose a folder for the new files'),
      buttonLabel: 'Save Here',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const folder = result.filePaths[0];

    for (const file of files) {
      // pictures from "PDF to images" keep their type; anything else is a PDF
      const ext = /\.(png|jpe?g)$/i.exec(file.name)?.[0].toLowerCase() ?? '.pdf';
      const base = safeFileName(file.name).replace(/\.(pdf|png|jpe?g)$/i, '');
      let target = path.join(folder, `${base}${ext}`);
      for (let n = 2; existsSync(target); n++) target = path.join(folder, `${base} (${n})${ext}`);
      await writeFileSafely(target, file.data);
    }
    return folder;
  });

  ipcMain.handle('file:save-copy', async (event, data: Uint8Array, suggestedName: string, kind: string) => {
    const ctx = contextFor(event.sender);
    const kinds: Record<string, [string, string, string]> = {
      pdf: [t('PDF document'), 'pdf', t('Save a copy')], docx: [t('Word document'), 'docx', t('Save Word document')],
      xlsx: [t('Excel workbook'), 'xlsx', t('Save Excel workbook')], pptx: [t('PowerPoint presentation'), 'pptx', t('Save PowerPoint presentation')],
      txt: [t('Plain text'), 'txt', t('Save text file')], png: [t('PNG picture'), 'png', t('Save picture')], md: [t('Markdown'), 'md', t('Save Markdown file')], html: [t('Web page'), 'html', t('Save web page')],
      xml: [t('Form data (XML)'), 'xml', t('Save form data')],
    };
    const [label, ext, title] = kinds[kind] ?? kinds.pdf;
    const result = await dialog.showSaveDialog(ctx.win, {
      title,
      defaultPath: safeFileName(suggestedName),
      filters: [{ name: label, extensions: [ext] }],
    });
    if (result.canceled || !result.filePath) return null;
    let target = result.filePath;
    if (!target.toLowerCase().endsWith(`.${ext}`)) target += `.${ext}`;
    // refuse to overwrite the document that's open in this window: a copy
    // should never silently replace the original
    if (ctx.allowedPaths.has(path.resolve(target)) && ext === 'pdf') {
      throw new Error(t('That’s the file you’re editing. Choose a different name for the copy.'));
    }
    await writeFileSafely(target, data);
    if (ext === 'pdf') rememberRecent(target);
    return target;
  });

  ipcMain.handle('file:pick-images', async (event) => {
    const ctx = contextFor(event.sender);
    const result = await dialog.showOpenDialog(ctx.win, {
      title: t('Choose pictures'),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: t('Pictures'), extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'] }],
    });
    if (result.canceled) return [];
    return Promise.all(
      result.filePaths.map(async (p) => ({ name: path.basename(p), data: await readBytes(p) })),
    );
  });

  // `paper` is the sheet size InkLeaf laid the pages out on (several pages
  // per sheet, booklets, a chosen paper), so the dialog starts on that paper
  ipcMain.handle('window:print', (event, paper?: { widthMm: number; heightMm: number }) => new Promise((resolve) => {
    const mm = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 50 && v <= 1500 ? Math.round(v * 1000) : 0);
    const width = mm(paper?.widthMm);
    const height = mm(paper?.heightMm);
    event.sender.print({
      printBackground: true,
      margins: { marginType: 'none' },
      // a wide sheet is given as upright paper turned sideways, as printers expect
      ...(width && height ? { pageSize: { width: Math.min(width, height), height: Math.max(width, height) }, landscape: width > height } : {}),
    }, (ok, reason) => resolve({ ok, reason }));
  }));

  // --- auto-save safety nets ---------------------------------------------------
  // Backups: the first time a file is auto-saved over in a session, the
  // original is copied here, so trying something out never costs the file.
  ipcMain.handle('backup:original', async (event, target: string) => {
    const ctx = contextFor(event.sender);
    const resolved = path.resolve(String(target));
    if (!ctx.allowedPaths.has(resolved) || backedUp.has(resolved) || !existsSync(resolved)) return;
    backedUp.add(resolved);
    const dir = backupsDir();
    await fs.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    await fs.copyFile(resolved, path.join(dir, `${path.basename(resolved, '.pdf')} (${stamp}).pdf`));
    await pruneBackups(dir);
  });
  ipcMain.on('backup:open', async () => {
    await fs.mkdir(backupsDir(), { recursive: true });
    shell.openPath(backupsDir());
  });

  // Recovery: copies of unsaved work, written every minute or so, deleted
  // once the work is saved or the tab is closed. Anything left at start-up
  // means the app didn't close normally.
  ipcMain.handle('recovery:write', async (_event, id: string, name: string, filePath: string | null, data: Uint8Array) => {
    const safe = recoveryId(id);
    if (!safe) return;
    const dir = recoveryDir();
    await fs.mkdir(dir, { recursive: true });
    await writeFileSafely(path.join(dir, `${safe}.pdf`), data);
    await fs.writeFile(path.join(dir, `${safe}.json`), JSON.stringify({ id: safe, name: String(name), path: filePath ? String(filePath) : null, savedAt: Date.now() }));
  });
  ipcMain.on('recovery:clear', (_event, id: string) => {
    const safe = recoveryId(id);
    if (!safe) return;
    for (const ext of ['.pdf', '.json']) fs.rm(path.join(recoveryDir(), `${safe}${ext}`), { force: true }).catch(() => {});
  });
  ipcMain.handle('recovery:list', async () => {
    // only once per run: files written by this session aren't "left behind"
    if (recoveryListed) return [];
    recoveryListed = true;
    try {
      const names = (await fs.readdir(recoveryDir())).filter((n) => n.endsWith('.json'));
      const list = await Promise.all(names.map(async (n) => {
        try {
          return JSON.parse(await fs.readFile(path.join(recoveryDir(), n), 'utf8'));
        } catch {
          return null;
        }
      }));
      return list.filter((r) => r && existsSync(path.join(recoveryDir(), `${r.id}.pdf`)));
    } catch {
      return [];
    }
  });
  ipcMain.handle('recovery:read', async (_event, id: string) => {
    const safe = recoveryId(id);
    if (!safe) throw new Error(t('Unknown recovered file'));
    const data = await readBytes(path.join(recoveryDir(), `${safe}.pdf`));
    return data;
  });

  ipcMain.on('update:check', () => checkForUpdates(true));
  ipcMain.on('update:install', () => installUpdate());

  ipcMain.on('file:show-in-folder', (event, target: string) => {
    const ctx = contextFor(event.sender);
    const resolved = path.resolve(String(target));
    if (ctx.allowedPaths.has(resolved) || existsSync(resolved)) shell.showItemInFolder(resolved);
  });

  ipcMain.on('window:document-state', (event, state: { title: string; dirty: boolean; path: string | null; dirtyCount?: number; dirtyName?: string }) => {
    const ctx = contextFor(event.sender);
    ctx.dirtyCount = state.dirtyCount ?? (state.dirty ? 1 : 0);
    ctx.dirtyName = state.dirtyName ?? '';
    ctx.dirty = ctx.dirtyCount > 0;
    ctx.hasDocument = !!state.title;
    ctx.title = state.title || 'InkLeaf PDF';
    ctx.win.setTitle(state.title ? `${state.title}${state.dirty ? ' •' : ''} — InkLeaf PDF` : 'InkLeaf PDF');
    ctx.win.setDocumentEdited(!!state.dirty);
    if (process.platform === 'darwin') ctx.win.setRepresentedFilename(state.path ?? '');
  });

  ipcMain.handle('recent:list', () => recentList().filter((r) => existsSync(r.path)));
  ipcMain.handle('recent:open', async (event, filePath: string) => {
    const ctx = contextFor(event.sender);
    const known = recentList().some((r) => r.path === filePath);
    if (!known) throw new Error(t('That file isn’t in your recent list.'));
    const file = await readPdf(filePath);
    ctx.allowedPaths.add(file.path!);
    return file;
  });
  ipcMain.on('recent:thumb', (_event, filePath: string, thumb: string) => {
    if (typeof thumb !== 'string' || !thumb.startsWith('data:image/') || thumb.length > 200_000) return;
    const list = recentList();
    const entry = list.find((r) => r.path === filePath);
    if (!entry) return;
    entry.thumb = thumb;
    writeJson(recentFile(), list);
  });
  ipcMain.handle('recent:forget', (_event, filePath: string) => {
    writeJson(recentFile(), recentList().filter((r) => r.path !== filePath));
  });

  // the renderer needs its words before any of its code runs, hence sync
  ipcMain.on('i18n:catalog', (event) => {
    event.returnValue = catalog();
  });
  ipcMain.handle('i18n:choice', () => readJson<{ language?: string }>(settingsFile(), {}).language ?? 'system');
  ipcMain.handle('i18n:set', (_event, choice: unknown) => {
    if (typeof choice !== 'string' || !/^(system|[a-z]{2}(-[A-Z]{2})?)$/.test(choice)) return false;
    writeJson(settingsFile(), { ...readJson(settingsFile(), {}), language: choice });
    // a clean restart, so every window and the menu switch together; the
    // usual "save your changes?" questions still come first
    app.relaunch();
    app.quit();
    return true;
  });
  // "Make Inkleaf my default PDF app": whether it is, and whether the start
  // screen should still offer it (not once someone has said "Not now")
  ipcMain.handle('default-app:state', async () => {
    const state = await defaultAppState();
    // just made the default: make sure File Explorer can still preview PDFs, without waiting for a restart
    if (state === 'default') void keepPdfPreviews().catch(() => {});
    return { state, dismissed: !!readJson<{ defaultAppDismissed?: boolean }>(settingsFile(), {}).defaultAppDismissed };
  });
  ipcMain.handle('default-app:make', () => makeDefaultApp());
  // PDFs locked to this computer (shared/lock.ts)
  ipcMain.handle('lock:receive-code', () => receiveCode());
  // files sent with a pickup code (already encrypted by the window)
  ipcMain.handle('pickup:send', (event, id: unknown, check: unknown, data: unknown) => {
    if (typeof id !== 'string' || typeof check !== 'string' || !(data instanceof Uint8Array)) throw new Error(t('Nothing to send.'));
    const sender = event.sender;
    return startSending(id, check, data, (e) => { if (!sender.isDestroyed()) sender.send('pickup:event', e); });
  });
  ipcMain.on('pickup:stop', (_event, id: unknown) => stopSending(String(id)));
  ipcMain.handle('pickup:fetch', (_event, id: unknown, check: unknown, nearby: unknown) =>
    fetchPickup(String(id), String(check), Array.isArray(nearby) ? nearby.map(String) : []));
  ipcMain.handle('pickup:forget', (_event, id: unknown, token: unknown) => forgetPickup(String(id), String(token)));
  ipcMain.handle('lock:open', (_event, data: unknown) => {
    if (!(data instanceof Uint8Array)) throw new Error(t('That isn’t a locked PDF.'));
    return openForThisDevice(data);
  });
  ipcMain.on('default-app:dismiss', () => {
    writeJson(settingsFile(), { ...readJson(settingsFile(), {}), defaultAppDismissed: true });
  });
  ipcMain.handle('theme:get', () => readJson<{ theme?: ThemeSetting }>(settingsFile(), {}).theme ?? 'system');
  ipcMain.on('theme:set', (_event, theme: ThemeSetting) => {
    if (!['system', 'light', 'dark'].includes(theme)) return;
    writeJson(settingsFile(), { ...readJson(settingsFile(), {}), theme });
    applyTheme(theme);
  });
  ipcMain.on('window:command', (event, command: WindowCommand) => {
    runWindowCommand(command, contextFor(event.sender).win);
  });

  ipcMain.on('app:open-external', (_event, url: string) => {
    const link = String(url);
    // InkLeaf's own review page in the Store app (Store version), and a new
    // email in the person's email app (a share, or a form's "email this form"
    // button they agreed to): only ever a draft, which they send themselves
    const review = storeVersion() && /^ms-windows-store:\/\/review\/\?ProductId=[A-Z0-9]{12}$/.test(link);
    const email = link.length < 2000 && /^mailto:[A-Za-z0-9._%+@,-]*\?subject=[^&\s"<>]*&body=[^&\s"<>]*$/i.test(link);
    if (review || email) {
      shell.openExternal(link);
      return;
    }
    // anything else is a link in a PDF: a web page or a new email, nothing
    // else, however the document phrases it (safe-link.ts)
    const safe = safeLink(link);
    if (safe) shell.openExternal(safe);
  });

  // A picture on the system clipboard, for pasting onto a page: a copied
  // picture or screenshot, or a picture file copied in File Explorer, Finder
  // or a Linux file manager. Only picture files are read, and only on paste.
  ipcMain.handle('clipboard:picture', async () => {
    const items = await clipboard.read().catch(() => []);
    // a copied picture or screenshot
    for (const item of items) {
      const type = item.types.find((ty) => /^image\/(png|jpeg|webp|gif|bmp)$/.test(ty));
      if (!type) continue;
      try {
        const blob = await item.getType(type) as Blob;
        return { name: 'pasted', type, data: new Uint8Array(await blob.arrayBuffer()) };
      } catch {
        // not readable after all: try the next
      }
    }
    // a picture file copied in the file manager
    for (const file of await copiedFiles(items)) {
      const type = PICTURE_TYPES[path.extname(file).toLowerCase()];
      if (!type) continue;
      try {
        const stat = await fs.stat(file);
        if (!stat.isFile() || stat.size > 60 * 1024 * 1024) continue;
        if (type === 'image/bmp') {
          // not every part of Chromium draws BMP: Electron turns it into a PNG
          const bmp = nativeImage.createFromPath(file);
          if (!bmp.isEmpty()) return { name: path.basename(file), type: 'image/png', data: new Uint8Array(bmp.toPNG()) };
          continue;
        }
        return { name: path.basename(file), type, data: await readBytes(file) };
      } catch {
        // gone or unreadable: try the next one
      }
    }
    return null;
  });
  // copying a mark inside InkLeaf: an older picture on the clipboard
  // shouldn't be what Ctrl+V pastes next
  ipcMain.on('clipboard:forget-picture', async () => {
    const items = await clipboard.read().catch(() => []);
    const picture = items.some((item) => item.types.some((ty) => ty.startsWith('image/')));
    if (picture || (await copiedFiles(items)).some((f) => PICTURE_TYPES[path.extname(f).toLowerCase()])) clipboard.clear();
  });

  ipcMain.on('edit:native', (event, command: string) => {
    const wc = event.sender;
    if (command === 'undo') wc.undo();
    else if (command === 'redo') wc.redo();
    else if (command === 'copy') wc.copy();
    else if (command === 'cut') wc.cut();
    else if (command === 'paste') wc.paste();
    else if (command === 'selectAll') wc.selectAll();
  });

  // keys you've changed, for the Mac's menu bar (elsewhere there's no menu bar)
  ipcMain.on('menu:shortcuts', (_event, keys: unknown) => {
    if (process.platform !== 'darwin' || !keys || typeof keys !== 'object') return;
    const clean: Record<string, string | null> = {};
    for (const [command, key] of Object.entries(keys as Record<string, unknown>)) {
      if (typeof command !== 'string' || command.length > 40) continue;
      if (key === null || (typeof key === 'string' && key.length < 40 && /^[\w+=\-,./\\;'`[\]]+$/.test(key))) clean[command] = key as string | null;
    }
    buildMenu((command, win) => runWindowCommand(command, win), clean);
  });

  ipcMain.on('window:ready', (event) => {
    const ctx = contextFor(event.sender);
    ctx.ready = true;
    for (const file of ctx.pendingFiles.splice(0)) ctx.win.webContents.send('open-file', file);
    for (const request of ctx.pendingCombines.splice(0)) ctx.win.webContents.send('combine-files', request);
    for (const command of ctx.pendingMenu.splice(0)) ctx.win.webContents.send('menu', command);
  });

  // which files each window has open, so they can come back next time
  ipcMain.on('session:report', (event, state: unknown) => {
    const ctx = windows.get(event.sender.id);
    if (!ctx || !state || typeof state !== 'object') return;
    const s = state as SessionState;
    const tabs = Array.isArray(s.tabs)
      ? s.tabs.filter((tab) => typeof tab?.path === 'string' && ctx.allowedPaths.has(tab.path)).map((tab) => ({ path: tab.path, page: placeIn(tab.page) }))
      : [];
    sessions.set(event.sender.id, { tabs, active: typeof s.active === 'string' ? s.active : null });
    saveSession();
  });

  ipcMain.handle('desktop:get', () => desktopState());
  ipcMain.handle('desktop:set', (_event, change: Partial<DesktopSettings>) => applyDesktopSettings(change ?? {}));

  ipcMain.on('window:save-before-close-done', (event, saved: boolean) => {
    const ctx = contextFor(event.sender);
    if (saved) {
      ctx.closeConfirmed = true;
      ctx.win.close();
    }
  });
}

// --- app lifecycle ---------------------------------------------------------

const openQueue: string[] = [];

// macOS delivers double-clicked files through this event, possibly before ready
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (app.isReady()) openFromSystem(filePath);
  else openQueue.push(filePath);
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    void handleLaunch(parseLaunch(argv, argStart()), false);
  });

  app.whenReady().then(async () => {
    // tests on a Linux box without a keychain still need to store AI keys
    if (!app.isPackaged && process.env.INKLEAF_TEST_PLAIN_KEYS && process.platform === 'linux') safeStorage.setUsePlainTextEncryption(true);
    protocol.handle('app', serveAppFile);
    // the installer's shortcuts carry this id; Windows needs it to show Inkleaf's notifications
    if (process.platform === 'win32' && !process.windowsStore) app.setAppUserModelId('io.github.priyanshdas.inkleaf');
    // File Explorer's preview pane for PDFs, which needs a nudge once Inkleaf is the default.
    // It runs a handful of small programs, so it waits until the window is up.
    setTimeout(() => void keepPdfPreviews().catch(() => {}), 8000);
    // Our own pages may list the fonts installed on this computer (for the
    // font picker); nothing else gets a browser permission.
    // camera only, for Scan to PDF; it asks the system the first time
    const allowed = new Set(['local-fonts', 'clipboard-sanitized-write', 'media']);
    const ours = (url: string) => url.startsWith('app://');
    session.defaultSession.setPermissionRequestHandler((wc, permission, done, details) => {
      const audio = permission === 'media' && (details as { mediaTypes?: string[] }).mediaTypes?.includes('audio');
      done(allowed.has(permission) && !audio && ours(wc.getURL()));
    });
    session.defaultSession.setPermissionCheckHandler((wc, permission, origin) => allowed.has(permission) && ours(origin || wc?.getURL() || ''));
    applyTheme(readJson<{ theme?: ThemeSetting }>(settingsFile(), {}).theme ?? 'system');
    loadLocale(readJson<{ language?: string }>(settingsFile(), {}).language);
    nativeTheme.on('updated', () => applyTheme(nativeTheme.themeSource as ThemeSetting));
    registerIpc();
    buildMenu((command, win) => runWindowCommand(command, win));

    startLink({
      onEvent: (event) => {
        for (const ctx of windows.values()) if (!ctx.win.isDestroyed()) ctx.win.webContents.send('link:event', event);
      },
      onFile: (file) => openFromPhone({ path: null, name: file.name, data: file.data }),
    });

    startUpdates((state) => {
      for (const ctx of windows.values()) if (!ctx.win.isDestroyed()) ctx.win.webContents.send('update', state);
    });

    startDesktop({
      read: () => readJson<Record<string, unknown>>(settingsFile(), {}),
      write: (values) => writeJson(settingsFile(), { ...readJson(settingsFile(), {}), ...values }),
      show: () => void showSomeWindow(),
      openDialog: () => void handleLaunch({ hidden: false, newWindow: false, openDialog: true, intent: 'open', files: [] }, false),
      newWindow: () => createWindow(),
      openFiles: (paths) => paths.forEach((p) => void openFromSystem(p)),
      recent: () => recentList().filter((r) => existsSync(r.path)),
      windowCount: () => windows.size,
    });

    const launch = parseLaunch(process.argv, argStart());
    launch.files.unshift(...openQueue.splice(0));
    await handleLaunch(launch, true);
    if (desktopSettings().keepInTray) refreshTray();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) void showSomeWindow();
    });
  });

  app.on('before-quit', () => {
    quitting = true;
  });

  app.on('window-all-closed', () => {
    // in the tray: PDFs opened later open straight away
    if (process.platform !== 'darwin' && !keepsRunning()) app.quit();
  });
  // let llama.cpp release the model before the process ends
  app.on('will-quit', () => void shutdownLocalAi());
}
