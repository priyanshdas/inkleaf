// SPDX-License-Identifier: GPL-3.0-or-later
// Keeps Inkleaf up to date. New versions are published as GitHub releases
// (see "Publishing an update" in docs/DEVELOPING.md); the installed app checks for
// one a little after start-up, downloads it quietly, and offers a restart.
//
// Only the installed Windows/macOS/Linux builds can update themselves. The
// portable .exe and runs from source just report that updates aren't
// available, so "Check for updates" can say something useful; the Microsoft
// Store and Flatpak versions are updated by the Store and by Flatpak, and the
// Arch Linux (AUR) package by the system's package manager.

import { t } from '../shared/i18n';
import { app } from 'electron';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { UpdateState } from '../shared/api';

type Updater = typeof import('electron-updater').autoUpdater;

let updater: Updater | null = null;
let report: (state: UpdateState) => void = () => {};
let manual = false;
let ready = false;

/**
 * Linux packages say what they are in resources/package-type. The AUR package
 * writes "aur" there: pacman keeps that copy up to date, so the app mustn't
 * try to install a .deb over it.
 */
function packageType(): string {
  try {
    return readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim();
  } catch {
    return '';
  }
}

function why(): string | null {
  if (!app.isPackaged) return t('Updates only work in the installed app.');
  if (process.windowsStore) return t('Updates for the Microsoft Store version are handled by Microsoft Store.');
  if (process.env.FLATPAK_ID) return t('Updates for the Flatpak version are handled by Flatpak.');
  if (process.platform === 'linux' && packageType() === 'aur') return t('Updates for this version come through your system’s package manager.');
  if (process.env.PORTABLE_EXECUTABLE_DIR) return t('The portable version can’t update itself. Download the new version from the releases page instead.');
  return null;
}

export function startUpdates(onState: (state: UpdateState) => void) {
  report = onState;
  if (why()) return;
  // the updater is a fair bit of code: it's loaded with the first check,
  // well after the window is up, rather than while the app is starting
  setTimeout(() => checkForUpdates(false), 15_000);
  setInterval(() => checkForUpdates(false), 6 * 60 * 60 * 1000);
}

/** The updater, set up the first time it's needed. Null if it can't load. */
function loadUpdater(): Updater | null {
  if (updater) return updater;
  // loaded lazily so a missing or broken updater can never stop the app starting
  try {
    updater = (require('electron-updater') as typeof import('electron-updater')).autoUpdater;
  } catch (err) {
    console.warn('updater unavailable', err);
    return null;
  }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.on('checking-for-update', () => manual && report({ state: 'checking' }));
  updater.on('update-not-available', () => {
    if (manual) report({ state: 'none' });
    manual = false;
  });
  updater.on('update-available', (info) => report({ state: 'downloading', version: info.version, percent: 0 }));
  updater.on('download-progress', (p) => report({ state: 'downloading', version: '', percent: Math.round(p.percent) }));
  updater.on('update-downloaded', (info) => {
    ready = true;
    report({ state: 'ready', version: info.version });
  });
  updater.on('error', (err) => {
    // an offline computer is normal: only mention it when asked
    if (manual) report({ state: 'error', message: String(err?.message ?? err).split('\n')[0] });
    manual = false;
  });
  return updater;
}

export function checkForUpdates(byUser: boolean) {
  const reason = why();
  if (reason) {
    if (byUser) report({ state: 'unavailable', reason });
    return;
  }
  const u = loadUpdater();
  if (!u) return;
  if (ready) {
    if (byUser) report({ state: 'ready', version: '' });
    return;
  }
  manual = byUser;
  u.checkForUpdates().catch(() => {});
}

export function installUpdate() {
  if (ready && updater) updater.quitAndInstall();
}
