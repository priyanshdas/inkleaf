// SPDX-License-Identifier: GPL-3.0-or-later
// The bridge between the sandboxed renderer and the main process.
// preload.ts implements it; the renderer sees it as `window.inkleaf`.

import type { AiProviderId } from './ai-providers';
import type { LinkEvent, LinkStatus } from './link-protocol';
import type { LocalAiEvent, LocalAiStatus } from './local-models';

export interface AiStatus {
  ready: boolean;
  provider: AiProviderId;
  model: string;
  url: string;
  hasKey: Partial<Record<AiProviderId, boolean>>;
  models: Partial<Record<AiProviderId, string>>;
  urls: Partial<Record<AiProviderId, string>>;
  canEncrypt: boolean;
  /** About how many characters of a document fit in one request to the chosen AI. */
  budget: number;
  /** The built-in AI on this computer; absent on phones. */
  local?: LocalAiStatus;
}

export interface AiConfig {
  provider: AiProviderId;
  /** leave empty to keep the key already saved */
  key?: string;
  model: string;
  url?: string;
}

export interface OpenedFile {
  path: string | null;
  name: string;
  data: Uint8Array;
  /** Go here once it's open (page from 0, plus how far down it): reopening last session's files. */
  page?: number;
  /** Then run this: "Print with Inkleaf" or "Compress with Inkleaf" in File Explorer. */
  then?: 'print' | 'compress';
}

/** Several files to make into one new PDF (File Explorer's "Combine" and "Make a PDF"). */
export interface CombineRequest {
  name: string;
  files: OpenedFile[];
}

/** One window's open files, so they can come back next time. */
export interface SessionState {
  /** `page` is the page from 0 plus how far down it, so 2.4 is 40% down the third page. */
  tabs: { path: string; page: number }[];
  active: string | null;
}

/** How Inkleaf fits in with the computer (desktop.ts). */
export interface DesktopSettings {
  /** Start, hidden in the tray, when signing in. */
  startAtLogin: boolean;
  /** Stay in the tray when the last window closes. */
  keepInTray: boolean;
  /** Open PDFs as soon as a browser finishes downloading them. */
  openDownloads: boolean;
  /** Start with the files that were open last time. */
  reopenSession: boolean;
  /** Combine, Print, Compress and Make a PDF in File Explorer's right-click menu. */
  explorerMenu: boolean;
}

export interface DesktopSettingsState extends DesktopSettings {
  /** Starting at sign-in was switched off in the system's own settings. */
  startupBlocked: boolean;
  supports: { startAtLogin: boolean; tray: boolean; explorerMenu: boolean };
  platform: string;
  downloads: string;
}

/** One PDF found in a folder the person pointed at. */
export interface FolderFile {
  path: string;
  name: string;
  size: number;
  mtime: number;
}

export interface FolderPick {
  folder: string;
  files: FolderFile[];
  /** False when the folder itself isn't there any more. */
  exists?: boolean;
}

export interface PickedFile {
  name: string;
  data: Uint8Array;
}

export type MenuCommand =
  | 'new' | 'open' | 'save' | 'save-as' | 'save-regular' | 'close' | 'repeated-parts' | 'form-data-import' | 'form-data-export'
  | 'undo' | 'redo' | 'copy' | 'cut' | 'paste' | 'delete' | 'duplicate' | 'select-all' | 'select-all-pages'
  | 'zoom-in' | 'zoom-out' | 'zoom-reset' | 'zoom-fit-width' | 'zoom-fit-page' | 'toggle-sidebar'
  | 'insert-pdf' | 'insert-blank' | 'insert-scan' | 'extract' | 'split' | 'rotate-left' | 'rotate-right' | 'rotate-pages' | 'delete-pages'
  | 'shortcuts' | 'about' | 'next-tab' | 'prev-tab' | 'close-tab'
  | 'theme-system' | 'theme-light' | 'theme-dark' | 'toggle-inspector'
  | 'find' | 'search-folder' | 'print' | 'enhance' | 'compress' | 'prepare-to-send' | 'batch-steps' | 'protect' | 'ocr' | 'compare' | 'decor' | 'remove-decor'
  | 'images-to-pdf' | 'pdf-to-images' | 'pdf-to-word' | 'crop' | 'crop-exact' | 'uncrop-page' | 'uncrop-all' | 'form-builder' | 'link'
  | 'combine-files' | 'object-filter-all' | 'object-filter-text' | 'object-filter-image' | 'object-filter-shape' | 'object-filter-shading'
  | 'toggle-ribbon' | 'mode-continuous' | 'mode-spread' | 'mode-single' | 'reading-rtl' | 'check-updates' | 'default-app' | 'secure-share' | 'receive-code' | 'receive-file' | 'show-comments' | 'show-bookmarks'
  | 'toggle-autosave' | 'open-backups' | 'open-github' | 'open-discord' | 'open-reddit' | 'report-problem' | 'donate' | 'get-started'
  | 'convert-to-pdf' | 'convert-from-pdf' | 'web-to-pdf' | 'scan-to-pdf' | 'repair' | 'pdf-to-pdfa'
  | 'ai-summarize' | 'ai-translate' | 'ai-ask' | 'ai-settings' | 'all-tools' | 'unlock' | 'language' | 'terms' | 'privacy'
  | 'link-pair' | 'link-send' | 'share' | 'app-settings' | 'sign-certificate' | 'signatures';

export type ThemeSetting = 'system' | 'light' | 'dark';

export interface RecentFile {
  path: string;
  name: string;
  openedAt: number;
  /** Small PNG of the first page, as a data URL. */
  thumb: string | null;
}

export interface AppInfo {
  version: string;
  platform: NodeJS.Platform;
  electron: string;
  /** False when running from source. */
  packaged: boolean;
  /** The computer's account name, the default author for comments. */
  userName: string;
  /** True when the person hasn't agreed to the current terms yet (builds with no installer page). */
  needsAgreement: boolean;
  /** Installed from the Microsoft Store. */
  store?: boolean;
}

export type UpdateState =
  | { state: 'checking' }
  | { state: 'none' }
  | { state: 'downloading'; version: string; percent: number }
  | { state: 'ready'; version: string }
  | { state: 'error'; message: string }
  | { state: 'unavailable'; reason: string }
  /** Phones: a newer version is out; `url` downloads the APK, `page` shows the release. */
  | { state: 'available'; version: string; url: string; page: string };

export type PickupEvent =
  | { id: string; state: 'uploading'; percent: number }
  | { id: string; state: 'uploaded' }
  | { id: string; state: 'upload-failed'; message: string }
  | { id: string; state: 'taken' };

export type CopyKind = 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'txt' | 'md' | 'html' | 'png' | 'xml';

/** Files Inkleaf can turn into a PDF (besides PDFs themselves). */
export const CONVERTIBLE = ['docx', 'doc', 'odt', 'rtf', 'xlsx', 'xls', 'ods', 'csv', 'pptx', 'ppt', 'odp', 'txt', 'md', 'markdown', 'html', 'htm', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'];

export interface HtmlPage {
  width?: number;
  height?: number;
  landscape?: boolean;
  margin?: number;
}

/** Unsaved work kept safe in case the app closes unexpectedly. */
export interface RecoveredFile {
  id: string;
  name: string;
  /** Where the document lives on disk, if it had been saved before. */
  path: string | null;
  savedAt: number;
}

export interface InkleafApi {
  /** Set by the phone apps' bridge; the desktop app leaves these out. */
  mobile?: boolean;
  /** Android: native screens drive the editor, which only shows the page (src/renderer/engine.ts). */
  engine?: boolean;
  /** Commands this device can't do, hidden from menus and tool lists. */
  unsupported?: string[];
  /** Where downloaded language packs are served from, when not ./packs/. */
  packBase?: string;

  info(): Promise<AppInfo>;
  /** Records that the person agreed to the terms and privacy policy. */
  agreeToTerms(): Promise<void>;

  /** Which language pack files exist, and whether each is downloaded. */
  packStatus(): Promise<Record<string, { size: number; installed: boolean }>>;
  /** Downloads any of these pack files that aren't on disk yet. */
  ensurePacks(names: string[]): Promise<void>;
  /** Deletes downloaded packs whose names start with the prefix ('' for all). */
  removePacks(prefix: string): Promise<void>;
  onPackProgress(fn: (progress: { received: number; total: number }) => void): void;

  /**
   * Shows the system Open dialog, where several files can be picked at once.
   * It starts in the folder the last file was opened from. Resolves to the
   * files read (none if the user cancels) and the ones that couldn't be.
   */
  openDialog(): Promise<{ files: OpenedFile[]; failed: { name: string; message: string }[] }>;
  /** Opens a file the user dropped onto the window. */
  openPath(path: string): Promise<OpenedFile>;
  /** Absolute path of a dropped File, or '' when it has none. */
  pathForFile(file: File): string;

  /** Picks PDFs to merge in. Their paths stay private to the main process. */
  pickPdfs(title?: string): Promise<PickedFile[]>;
  /** Asks for a folder and lists the PDFs in it, subfolders included. */
  pickFolder(): Promise<FolderPick | null>;
  /** The saved lists of batch steps, as the JSON each was saved as. */
  listMacros(): Promise<string[]>;
  writeMacro(id: string, json: string): Promise<void>;
  deleteMacro(id: string): Promise<void>;
  /** Asks for the folder a batch run works on, and lists the PDFs in it. */
  pickBatchFolder(): Promise<FolderPick | null>;
  /** Reads one of the PDFs in that folder. */
  readBatchFile(file: string): Promise<Uint8Array>;
  /** Makes the folder the results go in, beside the picked one, and says where it is. */
  startBatch(name: string): Promise<string>;
  /** Writes one result into that folder. */
  writeBatchFile(name: string, data: Uint8Array): Promise<void>;
  /** Lists a folder picked earlier in this window again, for a later search. */
  scanFolder(folder: string): Promise<FolderPick>;
  /** Reads one of the PDFs a folder listing found. */
  readFolderFile(file: string): Promise<Uint8Array>;
  /** The stored text of a searched folder's pages, or null when there is none yet. */
  readSearchIndex(folder: string): Promise<string | null>;
  writeSearchIndex(folder: string, json: string): Promise<void>;
  /** Forgets the stored text of every searched folder. */
  clearSearchIndex(): Promise<void>;

  /** Overwrites a file this window opened or saved earlier. */
  save(path: string, data: Uint8Array): Promise<void>;
  /** Shows Save As; resolves to the chosen path, or null if cancelled. */
  saveAs(data: Uint8Array, suggestedName: string): Promise<string | null>;
  /** Asks for a folder and writes several files into it. Resolves to the folder or null. */
  saveMany(files: { name: string; data: Uint8Array }[]): Promise<string | null>;
  /** Save As for a derived file (compressed, protected, Word) that isn't the open document. */
  saveCopy(data: Uint8Array, suggestedName: string, kind: CopyKind): Promise<string | null>;
  /** Picks pictures to turn into a PDF. */
  pickImages(): Promise<PickedFile[]>;
  /** Picks documents, spreadsheets, slides, text or pictures to turn into PDFs. */
  pickConvertible(): Promise<PickedFile[]>;
  /** Picks an XML or XDP file with a form's data (XFA forms). */
  pickFormData(): Promise<PickedFile[]>;
  /** Picks a certificate file (.pfx / .p12) to sign with. */
  pickCertificate(): Promise<PickedFile[]>;
  /** The trusted root certificates (PEM) of the system, for checking who signed a PDF. */
  trustedRoots(): Promise<string[]>;
  /** Whether LibreOffice is installed (for exact Word, Excel and PowerPoint conversion). */
  officeAvailable(): Promise<boolean>;
  /** Converts an office file to PDF with LibreOffice. */
  officeToPdf(name: string, data: Uint8Array): Promise<Uint8Array>;
  /** Prints self-contained HTML to a PDF. */
  htmlToPdf(html: string, page?: HtmlPage): Promise<Uint8Array>;
  /** Prints a web page (by address) to a PDF. */
  urlToPdf(address: string): Promise<{ pdf: Uint8Array; title: string }>;
  /** Optional AI tools, with the provider and key the person chose. */
  aiStatus(): Promise<AiStatus>;
  aiSave(config: AiConfig): Promise<void>;
  /** The models a provider offers right now. */
  aiModels(config: Partial<AiConfig>): Promise<string[]>;
  aiRemoveKey(provider: AiProviderId): Promise<void>;
  /** Asks the chosen AI. With onChunk, the answer also arrives in pieces as it's written (built-in AI). */
  aiAsk(request: { system: string; prompt: string; maxTokens: number }, onChunk?: (text: string) => void): Promise<string>;
  /** Stops the answer being written for this window, if there is one. */
  aiStop?(): Promise<void>;
  /** The built-in AI's model files (computer app only). */
  localAiDownload?(id: string): Promise<void>;
  localAiCancelDownload?(): Promise<void>;
  localAiRemove?(id: string): Promise<void>;
  /** Scanners connected to this computer (Windows and Linux). */
  listScanners?(): Promise<{ ok: true; scanners: { id: string; name: string }[] } | { ok: false; unsupported?: boolean; message?: string }>;
  /**
   * Scans from a scanner: one page from the glass, or every page in the
   * document feeder. The pages as image files, and the resolution they came at.
   */
  scanPages?(id: string, options: { dpi: number; color: 'color' | 'gray' | 'bw'; source: 'glass' | 'feeder' | 'duplex' }): Promise<{ ok: true; pages: Uint8Array[]; dpi: number } | { ok: false; message: string }>;
  onLocalAiEvent?(listener: (event: LocalAiEvent) => void): () => void;
  /**
   * Shows the system print dialog for the current page contents. `paper` is
   * the sheet size the pages were laid out on, when not each page on its own.
   */
  print(paper?: { widthMm: number; heightMm: number }): Promise<{ ok: boolean; reason?: string }>;
  /** Phones: hands the finished PDF straight to the system's print service. */
  printPdf?(name: string, data: Uint8Array): Promise<void>;
  /** Copies a file into the backups folder before it's first auto-saved over. */
  backupOriginal(path: string): Promise<void>;
  openBackups(): void;
  /** Phones keep backups inside the app, so they're listed and opened from there. */
  listBackups?(): Promise<{ id: string; name: string; savedAt: number; size: number }[]>;
  openBackup?(id: string): Promise<OpenedFile>;
  /** Keeps a copy of unsaved work; cleared once it's saved or closed. */
  writeRecovery(id: string, name: string, path: string | null, data: Uint8Array): Promise<void>;
  clearRecovery(id: string): void;
  /** Work left behind by a session that didn't close normally. */
  recoveries(): Promise<RecoveredFile[]>;
  readRecovery(id: string): Promise<Uint8Array>;
  /** Looks for a newer version now (also happens on its own at start-up). */
  checkForUpdates(): void;
  /**
   * Whether Inkleaf opens PDFs on this computer, and whether the start screen
   * should still offer to make it ("unsupported" for the portable version,
   * the AppImage, phones and runs from source).
   */
  defaultAppState(): Promise<{ state: 'default' | 'not-default' | 'unsupported'; dismissed: boolean }>;
  /** On Windows this opens Settings ('settings'); on Linux it's set straight away ('done'). */
  makeDefaultApp(): Promise<'done' | 'settings' | 'unsupported' | 'failed'>;
  dismissDefaultApp(): void;
  /** This computer's receive code, for PDFs locked to one device (shared/lock.ts). */
  receiveCode(): Promise<string>;
  /** Opens a PDF locked to a device; it only works on the device it was locked for. */
  openLocked(data: Uint8Array): Promise<{ ok: true; name: string; pdf: Uint8Array } | { ok: false; reason: 'other-device' | 'damaged' }>;
  /**
   * Pickup codes (shared/pickup.ts): offers an already-encrypted file on this
   * network and uploads it to the relay; resolves to this computer's Wi-Fi addresses.
   */
  sendPickup(id: string, check: string, data: Uint8Array): Promise<string[]>;
  stopPickup(id: string): void;
  /** Upload progress, and when someone on the same Wi-Fi has taken it. Returns a way to stop listening. */
  onPickupEvent(handler: (event: PickupEvent) => void): () => void;
  fetchPickup(id: string, check: string, nearby: string[]): Promise<{ ok: true; data: Uint8Array; via: 'wifi' | 'internet' } | { ok: false; reason: 'gone' | 'offline' }>;
  forgetPickup(id: string, token: string): Promise<void>;
  /** Restarts into a downloaded update. */
  installUpdate(): void;
  onUpdate(handler: (state: UpdateState) => void): void;
  showInFolder(path: string): void;

  /** Opens a web page in the user's browser. */
  openExternal(url: string): void;

  /** Runs a native edit command in the focused text field. */
  nativeEdit(command: 'undo' | 'redo' | 'copy' | 'cut' | 'paste' | 'selectAll'): void;
  /** The Mac's menu bar: the menu commands whose keys you've changed (null for none). */
  setMenuShortcuts?(keys: Record<string, string | null>): void;
  /** A picture on the system clipboard (or a copied picture file), for pasting onto a page. */
  clipboardPicture?(): Promise<{ name: string; type: string; data: Uint8Array } | null>;
  /** Copying a mark in InkLeaf: drops an older picture from the clipboard, so Ctrl+V pastes the mark. */
  forgetClipboardPicture?(): void;

  /** Title and unsaved state for the window; dirtyCount covers every tab. */
  setDocumentState(state: { title: string; dirty: boolean; path: string | null; dirtyCount: number; dirtyName: string }): void;

  recentFiles(): Promise<RecentFile[]>;
  openRecent(path: string): Promise<OpenedFile>;
  setRecentThumb(path: string, thumb: string): void;
  forgetRecent(path: string): Promise<void>;

  /** The interface language and its translations, loaded before the page runs. */
  i18n: { locale: string; strings: Record<string, string> };
  /** "system" or a language code. */
  languageChoice(): Promise<string>;
  /** Saves the choice and restarts Inkleaf in that language. */
  setLanguage(choice: string): Promise<boolean>;
  theme(): Promise<ThemeSetting>;
  setTheme(theme: ThemeSetting): void;
  /** Window-level actions for the in-app menu on Windows and Linux. */
  windowCommand(command: 'new-window' | 'devtools' | 'fullscreen' | 'quit'): void;

  /**
   * Phone ↔ computer link. On a computer, linkPair shows a QR code for a
   * phone to scan; on a phone, linkJoin takes what was scanned.
   */
  linkStatus(): Promise<LinkStatus>;
  linkPair(): Promise<{ code: string; addresses: string[]; port: number }>;
  linkJoin(code: string): Promise<{ name: string }>;
  linkSend(deviceId: string, name: string, data: Uint8Array): Promise<void>;
  linkForget(deviceId: string): Promise<void>;
  onLinkEvent(handler: (event: LinkEvent) => void): void;
  /** Phones only: hands a file to other apps through the system share sheet. */
  shareFile?(data: Uint8Array, name: string): Promise<void>;

  onMenu(handler: (command: MenuCommand) => void): void;
  onOpenFile(handler: (file: OpenedFile) => void): void;
  /** Files to combine into one new PDF. */
  onCombine?(handler: (request: CombineRequest) => void): void;
  /** Tells the app which files this window has open, for next time. */
  reportSession?(state: SessionState): void;
  getDesktopSettings?(): Promise<DesktopSettingsState>;
  setDesktopSettings?(change: Partial<DesktopSettings>): Promise<DesktopSettingsState>;
  /** Main asks us to save before the window closes. Resolve true once saved. */
  onSaveBeforeClose(handler: () => Promise<boolean>): void;
}

declare global {
  interface Window {
    inkleaf: InkleafApi;
  }
}
