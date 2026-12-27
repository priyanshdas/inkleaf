// SPDX-License-Identifier: GPL-3.0-or-later
// The phone app's web half (mobile/www), with a stand-in for Android underneath: opening a PDF
// that's on the phone, saving it in place, and keeping the version from before.
//
//   npm run test:phone
//
// The native half (listing, permissions, what may be opened) is tested in
// mobile/android/app/src/test/.../PhoneFilesTest.kt.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const www = path.join(root, 'mobile', 'www');
let failed = 0;
const check = (what, ok, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${what}${ok ? '' : `  ${detail}`}`);
  if (!ok) failed++;
};

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
  const file = path.join(www, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!file.startsWith(www) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const url = `http://127.0.0.1:${server.address().port}/index.html`;

const MENU = 'phone:/storage/emulated/0/Download/Menu.pdf';
const original = fs.readFileSync(path.join(root, 'tests', 'fixtures', 'sample.pdf'));

// Electron is the browser here, as in the other tests: a bare window on the phone's page
const shell = fs.mkdtempSync('/tmp/inkleaf-phone-');
fs.writeFileSync(path.join(shell, 'main.js'), `const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => new BrowserWindow({ width: 412, height: 892 }).loadURL('about:blank'));`);
fs.writeFileSync(path.join(shell, 'package.json'), '{"main":"main.js"}');
const app = await _electron.launch({ args: ['--no-sandbox', shell] });
const page = await app.firstWindow();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
if (process.env.DEBUG) page.on('console', (m) => console.log('  |', m.text().slice(0, 300)));

await page.addInitScript(({ menu, bytes }) => {
  // what Capacitor puts on the page on a real phone, with plugins that work in memory
  const files = new Map(); // the app's private storage
  const phone = new Map([[menu, bytes]]); // the phone's own files
  const pieces = new Map();
  const calls = [];
  const states = [];
  const replies = new Map();
  window.fake = { files, phone, calls, states, replies };
  const gone = () => { throw Object.assign(new Error('gone'), { code: 'gone' }); };
  const plugins = {
    Filesystem: {
      readFile: ({ path }) => (files.has(path) ? { data: files.get(path) } : gone()),
      writeFile: ({ path, data }) => { files.set(path, data); return { uri: path }; },
      deleteFile: ({ path }) => { files.delete(path); },
      stat: ({ path }) => (files.has(path) ? { size: atob(files.get(path)).length } : gone()),
      getUri: ({ path }) => ({ uri: path }), rename: () => {}, addListener: () => {}, removeListener: () => {},
    },
    InkleafPhone: {
      exists: ({ id }) => ({ exists: phone.has(id) }),
      read: ({ id, offset, length }) => {
        if (!phone.has(id)) gone();
        const all = atob(phone.get(id));
        return { data: btoa(all.slice(offset, offset + Math.min(length, 4 * 1024 * 1024))), size: all.length };
      },
      writePiece: ({ id, data, first, last }) => {
        if (!phone.has(id)) gone();
        pieces.set(id, (first ? '' : pieces.get(id)) + atob(data));
        if (last) phone.set(id, btoa(pieces.get(id)));
      },
    },
    InkleafEngine: {
      state: ({ state }) => { states.push(state); },
      event: (e) => { calls.push(['event', e]); },
      reply: (r) => { replies.set(r.id, r); },
    },
    App: { getInfo: () => ({ version: '0.0.0', build: '1', name: 'InkLeaf PDF', id: 'test' }), addListener: () => {}, removeListener: () => {} },
    SecureStorage: { internalGetItem: () => ({ data: null }), internalSetItem: () => {}, internalRemoveItem: () => ({ success: true }), setSynchronizeKeychain: () => {} },
    InkleafAi: { status: () => ({}), addListener: () => {}, removeListener: () => {} },
    InkleafFiles: { takeIncoming: () => ({ files: [] }), installSource: () => ({ store: true }), addListener: () => {}, removeListener: () => {} },
  };
  const header = (name) => ({ name, methods: Object.keys(plugins[name]).map((m) => ({ name: m, rtype: m === 'addListener' ? 'callback' : 'promise' })) });
  window.androidBridge = { postMessage() {} };
  window.Capacitor = {
    PluginHeaders: Object.keys(plugins).map(header),
    nativePromise: async (plugin, method, options) => { calls.push([`${plugin}.${method}`, options?.id ?? options?.path]); return plugins[plugin][method](options ?? {}); },
    nativeCallback: () => 'cb',
  };
}, { menu: MENU, bytes: original.toString('base64') });

await page.goto(url);
await page.waitForFunction(() => window.inkleafEngine && window.fake.calls.some(([w, e]) => w === 'event' && e.type === 'ready'), null, { timeout: 30000 }).catch(async (e) => {
  throw new Error(`The editor didn’t start: ${errors.join('; ')} ${JSON.stringify(await page.evaluate(() => [!!window.inkleafEngine, window.fake?.calls.slice(0, 20)]))}`, { cause: e });
});

let next = 1;
/** Sends the editor a command the way the native app does, and waits for its answer. */
async function call(cmd, args = {}) {
  const id = next++;
  await page.evaluate((m) => window.inkleafEngine.call(m), { id, cmd, args });
  await page.waitForFunction((n) => window.fake.replies.has(n), id, { timeout: 30000 });
  return page.evaluate((n) => window.fake.replies.get(n), id);
}
const state = () => page.evaluate(() => window.fake.states.at(-1));
const onPhone = () => page.evaluate((m) => window.fake.phone.get(m), MENU);
const backups = () => page.evaluate(() => JSON.parse(localStorage.getItem('inkleaf.backups') ?? '[]'));

console.log('\nPDFs on the phone');
await call('agree');
const opened = await call('openPath', { path: MENU });
check('a PDF on the phone opens', opened.ok, JSON.stringify(opened));
await page.waitForFunction(() => window.fake.states.at(-1)?.pages > 0);
let s = await state();
check('under its own name and path', s.docs[0]?.name === 'Menu.pdf' && s.docs[0]?.path === MENU, JSON.stringify(s.docs));
check('without a copy in the app’s own library', await page.evaluate(() => ![...window.fake.files.keys()].some((k) => k.startsWith('library/'))));

await call('run', { command: 'rotate-right' });
const saved = await call('save');
check('it saves', saved.ok, JSON.stringify(saved));
const after = Buffer.from(await onPhone(), 'base64');
check('into the same file', !after.equals(original) && after.subarray(0, 5).toString() === '%PDF-', after.subarray(0, 20).toString());
let kept = await backups();
check('and the version from before is in Backups', kept.length === 1 && kept[0].name === 'Menu.pdf', JSON.stringify(kept));
const copy = await page.evaluate((id) => window.fake.files.get(`backups/${id}.pdf`), kept[0]?.id);
check('exactly as it was', Buffer.from(copy ?? '', 'base64').equals(original));

await call('run', { command: 'rotate-right' });
await call('save');
kept = await backups();
check('saving again doesn’t fill Backups', kept.length === 1, String(kept.length));

const recent = (await call('recents')).result;
check('it’s in the recent files', recent?.[0]?.path === MENU, JSON.stringify(recent?.map((r) => r.path)));

// a file bigger than one piece crosses whole
const big = Buffer.concat([original, Buffer.from('\n%' + 'x'.repeat(7 * 1024 * 1024) + '\n')]);
const BIG = MENU.replace('Menu', 'Big');
await page.evaluate(([id, b]) => window.fake.phone.set(id, b), [BIG, big.toString('base64')]);
const reads = () => page.evaluate((id) => window.fake.calls.filter(([w, i]) => w === 'InkleafPhone.read' && i === id).length, BIG);
await call('openPath', { path: BIG });
await page.waitForFunction((id) => window.fake.states.at(-1)?.docs.some((d) => d.path === id), BIG, { timeout: 30000 });
check('a 7 MB file arrives in pieces', (await reads()) >= 3, String(await reads()));

// moved or deleted since it was listed
const lost = await call('openPath', { path: MENU.replace('Menu', 'Gone') });
check('a file that’s gone says so', !lost.ok && /isn’t there any more/.test(lost.error ?? ''), JSON.stringify(lost));

await call('setContrast', { high: true });
check('high contrast reaches the editor’s dialogs', await page.evaluate(() => document.documentElement.classList.contains('more-contrast')));
check('no errors', errors.length === 0, errors.join('\n'));

await app.evaluate(({ app: a }) => a.exit(0)).catch(() => {});
server.close();
fs.rmSync(shell, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nAll good.');
process.exit(failed ? 1 : 0);
