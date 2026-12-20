// SPDX-License-Identifier: GPL-3.0-or-later
// What a link is allowed to open. A PDF can carry any address it likes, and a
// link's words can say one thing while the address says another, so the rule
// is a short list and nothing else: a web page, or a new email.
//
// No `file:`, no `javascript:`, no `data:`, no app handlers. A document must
// never be able to launch something on the computer just by being opened.
//
// Kept free of Electron so the rule can be checked on its own
// (tests/link-guard.mjs).

/** The only schemes a link in a PDF may open. */
const ALLOWED = new Set(['http:', 'https:', 'mailto:']);

/** The longest address worth opening; anything past this is not a real link. */
const MAX_LENGTH = 2000;

/**
 * The address to open, or null when it is not one a link may open. Control
 * characters are stripped first, because a browser would ignore them and
 * `java\nscript:` must not slip through as `javascript:`; what is left is
 * read as an address, so a space in a path is encoded rather than dropped.
 */
export function safeLink(raw: unknown): string | null {
  const text = String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  if (!text || text.length > MAX_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!ALLOWED.has(url.protocol)) return null;
  if (url.protocol === 'mailto:') {
    // an email address has to be there, or there is nothing to write to
    return /^[^@\s]+@[^@\s]+$/.test(url.pathname) ? url.href : null;
  }
  // a bare name is not a place on the web; "localhost" is not one a document
  // has any business opening
  if (!url.hostname || !url.hostname.includes('.')) return null;
  return url.href;
}
