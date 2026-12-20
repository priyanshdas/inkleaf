// Writes tests/fixtures/objects.pdf: one page with a line of text, an
// embedded picture, a filled rectangle and a shading fill. Same geometry as
// objects() in tests/make_fixtures.py; this writer needs no dependencies.
import fs from 'node:fs';
import path from 'node:path';

const out = path.resolve('tests/fixtures/objects.pdf');
const content = [
  '0.2 0.45 0.75 rg',
  '72 640 200 90 re f',
  'BT /F1 16 Tf 1 0 0 1 72 780 Tm (Native objects to pick) Tj ET',
  'q 180 0 0 120 310 640 cm /Im1 Do Q',
  'q 72 420 300 140 re W n /Sh1 sh Q',
].join('\n');

const pixels = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]);
const head = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1');

const objects = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> /XObject << /Im1 6 0 R >> /Shading << /Sh1 7 0 R >> >> /Contents 4 0 R >>',
  null, // content stream, built below
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  null, // image
  '<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [72 420 372 560] /Function 8 0 R /Extend [true true] >>',
  '<< /FunctionType 2 /Domain [0 1] /C0 [0.91 0.94 1] /C1 [0.6 0.74 1] /N 1 >>',
];

const chunks = [];
let offset = head.length;
chunks.push(head);
const offsets = [];
objects.forEach((body, i) => {
  let bytes;
  if (i === 3) {
    bytes = Buffer.concat([
      Buffer.from(`4 0 obj\n<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n`, 'latin1'),
      Buffer.from(content, 'latin1'),
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);
  } else if (i === 5) {
    bytes = Buffer.concat([
      Buffer.from(`6 0 obj\n<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n`, 'latin1'),
      pixels,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);
  } else {
    bytes = Buffer.from(`${i + 1} 0 obj\n${body}\nendobj\n`, 'latin1');
  }
  offsets[i] = offset;
  offset += bytes.length;
  chunks.push(bytes);
});

const xref = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
for (const o of offsets) xref.push(`${String(o).padStart(10, '0')} 00000 n \n`);
const tail = Buffer.from(`${xref.join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`, 'latin1');
chunks.push(tail);

fs.writeFileSync(out, Buffer.concat(chunks));
console.log('wrote', out, fs.statSync(out).size, 'bytes');
