// SPDX-License-Identifier: GPL-3.0-or-later
// Tests the JNI layer in an ordinary Java VM, on Windows or Linux: builds it
// for this computer, makes the Java stand-in for Native.kt, and runs
// EngineCheck. Needs a JDK (Android Studio's own works: point JAVA_HOME at
// its jbr folder), Python 3, and PDFium (node tools/fetch-pdfium.mjs).
//
//   node android/tests/run.mjs

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const windows = process.platform === 'win32';
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });
const tool = (name) => (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', name) : name);

run('cargo', ['build', '-p', 'inkleaf-android']);
const work = path.join(root, 'target', 'jni-check');
fs.rmSync(work, { recursive: true, force: true });
run(windows ? 'python' : 'python3', [path.join('android', 'tests', 'stand_in.py'), path.join(work, 'src')]);

const sources = [];
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : sources.push(path.join(dir, e.name))));
walk(path.join(work, 'src'));
run(tool('javac'), ['-d', path.join(work, 'classes'), ...sources, path.join('android', 'tests', 'EngineCheck.java')]);

const pdfium = process.env.INKLEAF_PDFIUM
  ?? path.join(root, 'third_party', 'pdfium', windows ? 'win-x64/bin/pdfium.dll' : 'linux-x64/lib/libpdfium.so');
run(tool('java'), [`-Djava.library.path=${path.join(root, 'target', 'debug')}`, '-cp', path.join(work, 'classes'), 'EngineCheck', pdfium, path.join(root, 'tests', 'fixtures')]);
