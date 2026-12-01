// SPDX-License-Identifier: GPL-3.0-or-later
// Saving toner when printing. Coloured bands, shaded boxes and tinted
// backgrounds use far more toner than the words on them. Each printed page
// is a picture (print.ts), and this goes over its pixels:
//
//   light  "Lighter colours": anything that isn't dark is printed much
//          lighter; dark text and lines stay as they are, so they still read
//          crisply. Colours are kept, just paler.
//   text   "Text and lines only": black and white. Dark text and lines are
//          kept (a touch darker), everything lighter becomes paper white,
//          so coloured areas disappear.
//
// Either way it's only the printout: the PDF isn't changed.

export type TonerMode = 'off' | 'light' | 'text';

const KEY = 'inkleaf.print-toner';

export function rememberedToner(): TonerMode {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'text' ? v : 'off';
  } catch {
    return 'off';
  }
}

export function rememberToner(mode: TonerMode) {
  try {
    localStorage.setItem(KEY, mode);
  } catch { /* fine: it's just not remembered */ }
}

/** Below this brightness (0-255) a pixel counts as text or a line. */
const DARK = 80;
/** Above this, it's background: printed at LIGHT_SHARE of its toner. */
const PALE = 150;
const LIGHT_SHARE = 0.2;

/** Changes RGBA pixels in place for the mode. */
export function saveToner(px: Uint8ClampedArray, mode: TonerMode) {
  if (mode === 'off') return;
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i], g = px[i + 1], b = px[i + 2];
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    if (mode === 'light') {
      if (luma <= DARK) continue;
      // how much of its toner a pixel keeps: all of it when dark, a fifth when pale, in between for the edges of letters
      const keep = luma >= PALE ? LIGHT_SHARE : 1 - ((luma - DARK) / (PALE - DARK)) * (1 - LIGHT_SHARE);
      px[i] = 255 - (255 - r) * keep;
      px[i + 1] = 255 - (255 - g) * keep;
      px[i + 2] = 255 - (255 - b) * keep;
    } else {
      // grey levels: dark stays dark (a little darker), the edges of letters
      // fade smoothly into white, and anything pale goes
      const v = luma <= 60 ? luma * 0.6 : luma >= 150 ? 255 : 36 + ((luma - 60) / 90) * 219;
      px[i] = px[i + 1] = px[i + 2] = v;
    }
  }
}

/** A page picture with toner saved, as a new JPEG blob. */
export async function tonerPicture(url: string, mode: TonerMode): Promise<Blob> {
  const bitmap = await createImageBitmap(await (await fetch(url)).blob());
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  saveToner(image.data, mode);
  ctx.putImageData(image, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
  canvas.width = canvas.height = 0;
  if (!blob) throw new Error('page picture');
  return blob;
}
