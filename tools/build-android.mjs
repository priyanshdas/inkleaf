// SPDX-License-Identifier: GPL-3.0-or-later
// Builds the engine for Android: libinkleaf.so (the engine with its JNI
// layer) for each kind of phone, next to the matching libpdfium.so, in
// android/jniLibs/<abi>/, ready for the app's jniLibs folder.
//
//   node tools/build-android.mjs
//
// Needs the Android NDK r29 (ANDROID_NDK_HOME, the same version 3.x builds
// with), cargo-ndk (cargo install cargo-ndk), and Rust's Android targets:
//   rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android i686-linux-android

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Android's name for each kind of phone, and PDFium's
const ABIS = {
  'arm64-v8a': 'android-arm64',
  'armeabi-v7a': 'android-arm',
  'x86_64': 'android-x64',
  'x86': 'android-x86',
};
// the oldest Android the app supports: 7.0, as 3.x
const MIN_SDK = '24';

const ndk = process.env.ANDROID_NDK_HOME;
if (!ndk) {
  console.error('Set ANDROID_NDK_HOME to the Android NDK r29 folder first.');
  process.exit(1);
}
// a half-finished install leaves the folder without this file (and cargo-ndk with an unclear error)
if (!fs.existsSync(path.join(ndk, 'source.properties'))) {
  const parent = path.dirname(ndk);
  const have = fs.existsSync(parent) ? fs.readdirSync(parent).filter((d) => fs.existsSync(path.join(parent, d, 'source.properties'))) : [];
  console.error(`There's no complete Android NDK in ${ndk}.`);
  console.error(have.length ? `Complete NDKs beside it: ${have.join(', ')}` : 'Install NDK 29.0.14206865 from Android Studio (SDK Tools, with "Show package details" ticked).');
  process.exit(1);
}
// no shell: arguments with spaces (like "InkLeaf Native") reach each program whole
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });

for (const platform of Object.values(ABIS)) run('node', ['tools/fetch-pdfium.mjs', platform]);

const out = path.join(root, 'android', 'jniLibs');
run('cargo', ['ndk', ...Object.keys(ABIS).flatMap((abi) => ['-t', abi]), '-P', MIN_SDK, '-o', out, 'build', '--release', '-p', 'inkleaf-android']);

for (const [abi, platform] of Object.entries(ABIS)) {
  fs.copyFileSync(path.join(root, 'third_party', 'pdfium', platform, 'lib', 'libpdfium.so'), path.join(out, abi, 'libpdfium.so'));
  const files = fs.readdirSync(path.join(out, abi)).map((f) => `${f} (${(fs.statSync(path.join(out, abi, f)).size / 1048576).toFixed(1)} MB)`);
  console.log(`${abi}: ${files.join(', ')}`);
}
console.log(`\nReady in ${path.relative(root, out)}: copy each folder into the app's src/main/jniLibs.`);
