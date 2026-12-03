// SPDX-License-Identifier: GPL-3.0-or-later
// Reading text strings from a PDF with pdf-lib, for the few places InkLeaf
// reads one back and writes it again. pdf-lib misses two things the PDF
// format allows: UTF-8 strings (added in PDF 2.0) and spaces between the
// digits of a hex string (<EF BB BF 41>). Either comes out as nonsense.

import type { PDFHexString as PDFHexStringType, PDFString as PDFStringType } from 'pdf-lib';

/** The two pdf-lib classes needed, passed in so pdf-lib can stay a lazy load. */
export interface StringClasses {
  PDFString: typeof PDFStringType;
  PDFHexString: typeof PDFHexStringType;
}

/** The string's bytes, read the way the PDF format means them. */
function bytesOf(lib: StringClasses, value: PDFStringType | PDFHexStringType): Uint8Array {
  if (value instanceof lib.PDFHexString) {
    let hex = value.asString().replace(/[^0-9a-fA-F]/g, '');
    if (hex.length % 2) hex += '0';
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  return value.asBytes();
}

const isUtf8 = (b: Uint8Array) => b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;

/**
 * A text string as words, whichever way the file wrote it (UTF-8, UTF-16 or
 * PDFDocEncoding); undefined if `value` isn't a string.
 */
export function pdfText(lib: StringClasses, value: unknown): string | undefined {
  if (!(value instanceof lib.PDFString || value instanceof lib.PDFHexString)) return undefined;
  const bytes = bytesOf(lib, value);
  if (isUtf8(bytes)) return new TextDecoder('utf-8').decode(bytes.subarray(3));
  if (value instanceof lib.PDFHexString) {
    // pdf-lib decodes UTF-16 and PDFDocEncoding well, given clean hex
    const clean = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    return lib.PDFHexString.of(clean).decodeText();
  }
  return value.decodeText();
}

/**
 * True when pdf-lib would read this string wrongly, so it should be written
 * again (as UTF-16, which every PDF app reads) before pdf-lib relies on it.
 */
export function needsRewrite(lib: StringClasses, value: unknown): boolean {
  if (!(value instanceof lib.PDFString || value instanceof lib.PDFHexString)) return false;
  return isUtf8(bytesOf(lib, value)) || (value instanceof lib.PDFHexString && /[^0-9a-fA-F]/.test(value.asString()));
}
