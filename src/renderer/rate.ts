// SPDX-License-Identifier: GPL-3.0-or-later
// Asking for a rating in the Microsoft Store. Only the Store version asks,
// and only someone who has been using the app for a while: a week after it
// was first opened, on at least three different days, after at least five
// saves. It asks right after a save has worked, never while something else
// is on screen. "Not now" waits a month; after the third "Not now", or
// "Don't ask again", or once the Store has been opened, it never asks again.

import { t } from '../shared/i18n';
import type { InkleafApi } from '../shared/api';
import { h, isModalOpen, modal } from './ui';

const KEY = 'inkleaf.rating';
const DAY = 24 * 60 * 60 * 1000;

export interface RatingState {
  /** When the app was first seen, in ms. */
  first: number;
  saves: number;
  /** Days the app saved something, as YYYY-MM-DD (the last few are enough). */
  days: string[];
  /** Asked already and answered "Not now" this many times. */
  later: number;
  /** Don't ask before this time, in ms. */
  after: number;
  /** Rated, or asked not to be asked again. */
  done: boolean;
}

function load(now: number): RatingState {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<RatingState> | null;
    if (saved && typeof saved.first === 'number') {
      return { first: saved.first, saves: saved.saves ?? 0, days: saved.days ?? [], later: saved.later ?? 0, after: saved.after ?? 0, done: !!saved.done };
    }
  } catch { /* start again */ }
  return { first: now, saves: 0, days: [], later: 0, after: 0, done: false };
}

function keep(state: RatingState) {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch { /* fine: it just asks a little later */ }
}

/** True when it's a good time to ask. */
export function timeToAsk(s: RatingState, now: number): boolean {
  return !s.done && now >= s.after && now - s.first >= 7 * DAY && s.saves >= 5 && s.days.length >= 3;
}

/** Counts a save that worked; afterwards, maybe asks for a rating. */
export function savedOnce(api: InkleafApi, store: boolean) {
  if (!store || !api.openStoreReview) return;
  const now = Date.now();
  const s = load(now);
  if (s.done) return;
  s.saves++;
  const today = new Date(now).toISOString().slice(0, 10);
  if (!s.days.includes(today)) s.days = [...s.days, today].slice(-5);
  keep(s);
  if (!timeToAsk(s, now)) return;
  // let the "Saved" message show first, and never pile onto another dialog
  setTimeout(() => {
    if (!isModalOpen()) void ask(api, s);
  }, 1800);
}

async function ask(api: InkleafApi, s: RatingState) {
  const answer = await modal({
    title: t('Enjoying InkLeaf PDF?'),
    body: h('p', {}, t('If it’s been useful, a rating or a few words in the Microsoft Store helps other people find it. It takes a minute, and it means a lot for a free app.')),
    buttons: [
      { label: t('Don’t ask again'), value: 'never' },
      { label: t('Not now'), value: 'later' },
      { label: t('Rate InkLeaf PDF'), value: 'rate', primary: true },
    ],
    dismissValue: 'later',
  });
  if (answer === 'rate') {
    api.openStoreReview?.();
    s.done = true;
  } else if (answer === 'never') {
    s.done = true;
  } else {
    s.later++;
    s.after = Date.now() + 30 * DAY;
    if (s.later >= 3) s.done = true;
  }
  keep(s);
}
