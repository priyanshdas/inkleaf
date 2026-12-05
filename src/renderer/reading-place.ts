// SPDX-License-Identifier: GPL-3.0-or-later
// Where you were in each PDF, so it opens there again: after closing its
// tab, opening it from Recent Files, double-clicking it next week, or
// opening it from another app (calibre's "View", say). It's kept as the page
// plus how far down it you were (2.4 is 40% of the way down the third page),
// so the file comes back to the same spot, not just the top of the page.
//
// Each file is remembered by where it is and by its PDF fingerprint, the ID
// every PDF carries, so a copy that another app hands over from a temporary
// folder still finds its page. Kept on this device only, for the last 200 files.

const KEY = 'inkleaf.readingPlace';
const KEEP = 200;

type Places = Record<string, { page: number; at: number }>;

function load(): Places {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Places;
  } catch {
    return {};
  }
}

const keysFor = (path: string | null, fingerprint: string | null) =>
  [path ? `path:${path}` : null, fingerprint ? `id:${fingerprint}` : null].filter((k): k is string => !!k);

/** Remembers where a file was left (see viewer.readingPlace). The very start just forgets it. */
export function rememberPage(path: string | null, fingerprint: string | null, page: number) {
  const keys = keysFor(path, fingerprint);
  if (!keys.length) return;
  const places = load();
  for (const key of keys) {
    if (page > 0) places[key] = { page, at: Date.now() };
    else delete places[key];
  }
  // only the most recent ones, so this never grows without end
  const kept = Object.entries(places).sort((a, b) => b[1].at - a[1].at).slice(0, KEEP * 2);
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // storage full or switched off: it just won't be remembered
  }
}

/** Where to open a file (page from 0, plus how far down it), or 0 for the very start. */
export function lastPage(path: string | null, fingerprint: string | null): number {
  const places = load();
  // the newest of what's known about it, by place or by fingerprint
  const found = keysFor(path, fingerprint).map((k) => places[k]).filter(Boolean).sort((a, b) => b.at - a.at)[0];
  return found && Number.isFinite(found.page) && found.page > 0 ? found.page : 0;
}
