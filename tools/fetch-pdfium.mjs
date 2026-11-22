// SPDX-License-Identifier: GPL-3.0-or-later
// Downloads PDFium, the PDF engine InkLeaf draws pages with, from the
// pdfium-binaries project, at a fixed version, and checks each download
// against its known hash before using it.
//
//   node tools/fetch-pdfium.mjs                 the platform you're on
//   node tools/fetch-pdfium.mjs android-arm64   any of the platforms below
//   node tools/fetch-pdfium.mjs all
//
// Each lands in third_party/pdfium/<platform>/ with its headers, library
// and licences. Running it again does nothing if that version is there.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** PDFium 155.0.8057.0, the same build InkLeaf 3.x ships. Change the version and every hash together. */
const VERSION = '8057';
const HASHES = {
  'linux-x64': '7788fa57a2996ebd21afc4090eb0a42b9f95ef3a72e7ef4c0756f1ea703c0415',
  'linux-arm64': '172094db7a92e0449339cb3a753668bcb26280dd484ea07fe98f61508f1409fa',
  'win-x64': 'e307d519e42f2e69b1b531f0c2a32dffcdf3891ec0eba60328ba51a57cec01ed',
  'win-arm64': '30070ce592b86da476601d07ca2742b26c4761095d4068121465088fe8979996',
  'android-arm64': '78e93fe31a7f77f73e4339ae878a9b0a19a0ed5e9a3b6a4b61c0c595cbebcebc',
  'android-arm': 'a8e53a24e190d87735ded9b5d6e5bb91bd25a1191a64a38131c5839eab1e4355',
  'android-x64': '3d031045e48d392877c12d4805f1f63132107fcb739059bc6018f1cc0d81eb5a',
  'android-x86': 'eaae9fc143960c76381b6c9c5fa8b89bd52f3cb61858a8176418b9261ece159f',
};

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function thisPlatform() {
  const arch = { x64: 'x64', arm64: 'arm64' }[process.arch];
  const system = { win32: 'win', linux: 'linux' }[process.platform];
  if (!arch || !system) throw new Error(`No PDFium build is set up for ${process.platform} ${process.arch} yet.`);
  return `${system}-${arch}`;
}

async function fetchOne(platform) {
  const hash = HASHES[platform];
  if (!hash) throw new Error(`Unknown platform "${platform}". Try one of: ${Object.keys(HASHES).join(', ')}`);
  const out = path.join(root, 'third_party', 'pdfium', platform);
  const stamp = path.join(out, 'inkleaf-version.txt');
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8').trim() === VERSION) {
    console.log(`PDFium ${VERSION} for ${platform} is already in place.`);
    return;
  }

  console.log(`Downloading PDFium ${VERSION} for ${platform}…`);
  const url = `https://github.com/bblanchon/pdfium-binaries/releases/download/chromium%2F${VERSION}/pdfium-${platform}.tgz`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Couldn't download PDFium: ${res.status} ${res.statusText}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = createHash('sha256').update(bytes).digest('hex');
  if (got !== hash) throw new Error(`PDFium for ${platform} didn't match its expected hash (got ${got}). Not using it.`);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'inkleaf-pdfium-'));
  try {
    fs.writeFileSync(path.join(temp, 'pdfium.tgz'), bytes);
    execFileSync('tar', ['-xzf', 'pdfium.tgz'], { cwd: temp, stdio: 'inherit' });
    fs.rmSync(path.join(temp, 'pdfium.tgz'));
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.cpSync(temp, out, { recursive: true });
    fs.writeFileSync(stamp, `${VERSION}\n`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  console.log(`PDFium is in ${path.relative(root, out)}`);
}

const wanted = process.argv[2] ?? thisPlatform();
const platforms = wanted === 'all' ? Object.keys(HASHES) : [wanted];
for (const p of platforms) await fetchOne(p);
