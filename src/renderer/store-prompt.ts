// SPDX-License-Identifier: GPL-3.0-or-later
// A one-time thank-you in the Microsoft Store version: after the fifth PDF
// saved, it asks for a rating on the Store, and offers a coffee, a link to
// share and the Android app. It never comes back after a rating or "Don't
// ask again"; "Later" waits for ten more saves.
//
// Nothing here goes online by itself: every button opens a link in the
// person's own browser (or the Store app), only when they click it.

import { t } from '../shared/i18n';
import { ANDROID_APK_URL, DONATE_URL, STORE_PRODUCT_ID, WEBSITE_URL } from '../shared/config';
import { h, icon, modal, toast } from './ui';

const KEY = 'inkleaf.storePrompt';
const FIRST_AFTER = 5;
const LATER_AFTER = 10;

interface PromptState {
  saves: number;
  /** Ask once `saves` reaches this; null once rated or turned off. */
  askAt: number | null;
}

function read(): PromptState {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as PromptState | null;
    if (s && typeof s.saves === 'number') return s;
  } catch {
    // unreadable: start over
  }
  return { saves: 0, askAt: FIRST_AFTER };
}

function write(s: PromptState) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // storage refused: it just asks again another time
  }
}

/** The Store's own review page for InkLeaf, in the Store app. */
export const storeReviewUrl = () => `ms-windows-store://review/?ProductId=${STORE_PRODUCT_ID}`;

/**
 * Counts a successful save, and asks once enough have been made. `store`
 * is whether this is the Microsoft Store version; elsewhere nothing happens.
 */
export function countSave(store: boolean, open: (url: string) => void) {
  if (!store || !STORE_PRODUCT_ID) return;
  const s = read();
  s.saves++;
  write(s);
  if (s.askAt === null || s.saves < s.askAt) return;
  // after the "Saved" note has had its moment
  setTimeout(() => void ask(open), 1200);
}

/** Ways to share the website, for systems without a share sheet. */
function shareLinks(open: (url: string) => void): HTMLElement {
  const text = t('InkLeaf: a free PDF editor that works offline');
  const url = WEBSITE_URL;
  const e = encodeURIComponent;
  const targets: [string, string][] = [
    ['WhatsApp', `https://wa.me/?text=${e(`${text} ${url}`)}`],
    ['X', `https://x.com/intent/post?text=${e(text)}&url=${e(url)}`],
    ['Reddit', `https://www.reddit.com/submit?url=${e(url)}&title=${e(text)}`],
    ['Facebook', `https://www.facebook.com/sharer/sharer.php?u=${e(url)}`],
    ['LinkedIn', `https://www.linkedin.com/sharing/share-offsite/?url=${e(url)}`],
  ];
  const copy = h('button', { class: 'btn', type: 'button' }, icon('copy'), t('Copy link'));
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast(t('Link copied'), 'success', 2000);
    } catch {
      toast(url, 'info', 6000);
    }
  });
  const email = h('button', { class: 'btn', type: 'button' }, icon('mail'), t('Email'));
  email.addEventListener('click', () => open(`mailto:?subject=${e(text)}&body=${e(url)}`));
  return h('div', { class: 'store-share' },
    h('p', { class: 'field-hint' }, url),
    h('div', { class: 'store-share-row' }, copy, email,
      ...targets.map(([name, link]) => {
        const b = h('button', { class: 'btn', type: 'button' }, name);
        b.addEventListener('click', () => open(link));
        return b;
      })));
}

/** A QR code of the Android download, to scan with a phone. */
async function androidPanel(open: (url: string) => void): Promise<HTMLElement> {
  const qr = h('div', { class: 'store-qr', 'aria-hidden': 'true' });
  try {
    const bwip = (await import('bwip-js/browser')).default as unknown as { toSVG(o: Record<string, unknown>): string };
    const svg = bwip.toSVG({ bcid: 'qrcode', text: ANDROID_APK_URL, eclevel: 'M', scale: 3 });
    const img = h('img', { src: `data:image/svg+xml;base64,${btoa(svg)}`, alt: '' });
    qr.append(img);
  } catch {
    qr.remove();
  }
  const link = h('a', { href: ANDROID_APK_URL, class: 'store-link' }, ANDROID_APK_URL);
  link.addEventListener('click', (ev) => {
    ev.preventDefault();
    open(ANDROID_APK_URL);
  });
  return h('div', { class: 'store-android' }, qr,
    h('div', {},
      h('p', {}, t('Scan this with your phone’s camera to download InkLeaf for Android. It’s free too, and works offline.')),
      h('p', { class: 'field-hint' }, link)));
}

async function ask(open: (url: string) => void) {
  const s = read();
  const extra = h('div', { class: 'store-extra' });
  const action = (iconName: string, label: string, primary = false) =>
    h('button', { class: primary ? 'btn btn-primary' : 'btn', type: 'button' }, icon(iconName), label);

  const rate = action('star', t('Rate on Microsoft Store'), true);
  const coffee = action('coffee', t('Buy me a coffee'));
  const share = action('share-2', t('Share'));
  const android = action('smartphone', t('Get it on Android'));
  rate.addEventListener('click', () => {
    open(storeReviewUrl());
    // asked and answered: never again
    write({ ...read(), askAt: null });
    rate.replaceChildren(icon('check'), t('Thank you!'));
  });
  coffee.addEventListener('click', () => open(DONATE_URL));
  share.addEventListener('click', async () => {
    const shareApi = navigator as Navigator & { share?: (d: ShareData) => Promise<void> };
    if (shareApi.share) {
      try {
        await shareApi.share({ title: 'InkLeaf PDF', text: t('InkLeaf: a free PDF editor that works offline'), url: WEBSITE_URL });
        return;
      } catch {
        // no share sheet after all: the links below
      }
    }
    extra.replaceChildren(shareLinks(open));
  });
  android.addEventListener('click', async () => extra.replaceChildren(await androidPanel(open)));

  const answer = await modal({
    title: t('Enjoying InkLeaf?'),
    body: h('div', { class: 'store-prompt' },
      h('p', {}, t('InkLeaf is free, with no ads or tracking, and made by one person. A rating on the Microsoft Store helps other people find it, and takes a moment.')),
      h('div', { class: 'store-actions' }, rate, coffee, share, android),
      extra),
    buttons: [
      { label: t('Don’t Ask Again'), value: 'never' },
      { label: t('Later'), value: 'later' },
    ],
  });
  const now = read();
  if (now.askAt === null) return;
  if (answer === 'never') write({ ...now, askAt: null });
  else write({ ...now, askAt: s.saves + LATER_AFTER });
}
