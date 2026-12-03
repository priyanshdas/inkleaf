// SPDX-License-Identifier: GPL-3.0-or-later
// Forms made with Adobe Designer often carry their pictures (a company logo,
// say) as TIFF. Acrobat shows TIFF, but browsers don't, so pdf.js's layout of
// the form came out with a broken picture. Each TIFF is turned into a PNG
// once, with UTIF.js (loaded only when a form has one), before the form is
// drawn, on screen, in thumbnails, in print and in regular PDF copies.

/** A piece of pdf.js's description of a form page, as far as pictures go. */
interface HtmlNode {
  name?: string;
  attributes?: Record<string, unknown>;
  children?: unknown[];
}

/** Picture address → address to show instead (the same one when it isn't a TIFF). */
const shown = new Map<string, Promise<string>>();

/** Swaps every TIFF picture in a form page's description for a PNG; returns the description. */
export async function showablePictures<T>(html: T): Promise<T> {
  const jobs: Promise<void>[] = [];
  const walk = (node: HtmlNode) => {
    const attrs = node.attributes;
    if (node.name === 'img' && attrs && typeof attrs.src === 'string' && attrs.src.startsWith('blob:')) {
      const src = attrs.src;
      jobs.push(showable(src).then((url) => { attrs.src = url; }));
    }
    for (const child of node.children ?? []) if (child && typeof child === 'object') walk(child as HtmlNode);
  };
  if (html && typeof html === 'object') walk(html as HtmlNode);
  await Promise.all(jobs);
  return html;
}

function showable(src: string): Promise<string> {
  let url = shown.get(src);
  if (!url) {
    url = (async () => {
      try {
        const bytes = new Uint8Array(await (await fetch(src)).arrayBuffer());
        const tiff = (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0)
          || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 0x2a);
        if (!tiff) return src;
        const png = await tiffToPng(bytes);
        return png ? URL.createObjectURL(png) : src;
      } catch {
        return src;
      }
    })();
    shown.set(src, url);
  }
  return url;
}

interface UtifPage { width: number; height: number }
interface Utif {
  decode(buffer: ArrayBuffer): UtifPage[];
  decodeImage(buffer: ArrayBuffer, page: UtifPage): void;
  toRGBA8(page: UtifPage): Uint8Array;
}

async function tiffToPng(bytes: Uint8Array): Promise<Blob | null> {
  // @ts-expect-error UTIF.js ships no type definitions; Utif above has what's used
  const UTIF = ((await import('utif')) as unknown as { default: Utif }).default;
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const [page] = UTIF.decode(buffer);
  if (!page) return null;
  UTIF.decodeImage(buffer, page);
  const { width, height } = page;
  if (!width || !height || width * height > 40_000_000) return null;
  const rgba = UTIF.toRGBA8(page);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const pixels = new Uint8ClampedArray(width * height * 4);
  pixels.set(rgba.subarray(0, pixels.length));
  canvas.getContext('2d')!.putImageData(new ImageData(pixels, width, height), 0, 0);
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  canvas.width = canvas.height = 0;
  return png;
}
