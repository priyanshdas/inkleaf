// SPDX-License-Identifier: GPL-3.0-or-later
// A background worker that holds the script sandbox for one XFA form.
//
// The form's own scripts run inside QuickJS, a small JavaScript engine
// compiled to WebAssembly, together with InkLeaf's form engine. Nothing in
// there can reach the network, files, the app or this worker: the sandbox
// only has what's put into it, which is the form and two functions, one to
// ask the person something (a form's message box) and one for the log. That
// keeps a form from a stranger as harmless as a picture.
//
// Running in a worker keeps the app responsive while a big form's scripts
// run; a message box waits for the answer from the app.

import { newQuickJSAsyncWASMModuleFromVariant, newVariant, type QuickJSAsyncContext } from 'quickjs-emscripten-core';
import base from '@jitl/quickjs-wasmfile-release-asyncify';

export interface ScriptRequest {
  id: number;
  /** "start" sets the sandbox up; the rest are the engine's own calls (sandbox.ts). */
  op: 'start' | 'call';
  method?: string;
  args?: (string | number | null)[];
}

export type ScriptMessage =
  | { id: number; ok: true; result: string }
  | { id: number; ok: false; error: string }
  | { ask: number; json: string }
  | { log: string };

/** How long one call may run before it's stopped (time spent waiting for the person doesn't count). */
const TIME_LIMIT = 15_000;
const MEMORY_LIMIT = 768 * 1024 * 1024;

let vm: QuickJSAsyncContext | null = null;
let deadline = 0;
let nextAsk = 1;
const answers = new Map<number, (answer: string) => void>();
/** One call at a time: the sandbox can't take a second while the first waits for an answer. */
let queue: Promise<unknown> = Promise.resolve();

const post = (m: ScriptMessage) => (self as unknown as Worker).postMessage(m);

async function start(): Promise<void> {
  const variant = newVariant(base, { wasmLocation: new URL('./vendor/quickjs/quickjs.wasm', self.location.href).href });
  const quickjs = await newQuickJSAsyncWASMModuleFromVariant(variant);
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(MEMORY_LIMIT);
  // within the WebAssembly build's own stack: a larger limit makes QuickJS fail silently
  runtime.setMaxStackSize(2 * 1024 * 1024);
  runtime.setInterruptHandler(() => Date.now() > deadline);
  vm = runtime.newContext();

  const ask = vm.newAsyncifiedFunction('__inkleafAsk', async (json) => {
    const text = vm!.getString(json);
    const id = nextAsk++;
    const answer = await new Promise<string>((resolve) => {
      answers.set(id, resolve);
      post({ ask: id, json: text });
    });
    // waiting for the person isn't the script's time
    deadline = Date.now() + TIME_LIMIT;
    return vm!.newString(answer);
  });
  vm.setProp(vm.global, '__inkleafAsk', ask);
  ask.dispose();
  const log = vm.newFunction('__inkleafLog', (text) => { post({ log: vm!.getString(text).slice(0, 2000) }); });
  vm.setProp(vm.global, '__inkleafLog', log);
  log.dispose();

  const code = await (await fetch(new URL('./xfa-engine.js', self.location.href))).text();
  await run(code);
}

/** Runs code in the sandbox and gives back its string result. */
async function run(code: string): Promise<string> {
  deadline = Date.now() + TIME_LIMIT;
  const result = await vm!.evalCodeAsync(code);
  if (result.error) {
    const error = vm!.dump(result.error) as { message?: string } | string;
    result.error.dispose();
    throw new Error((typeof error === 'string' ? error : error?.message) || 'The form’s scripts stopped');
  }
  const value = vm!.dump(result.value);
  result.value.dispose();
  return typeof value === 'string' ? value : JSON.stringify(value ?? null);
}

/** A call into the engine, with its arguments handed over as values, never as code. */
async function call(method: string, args: (string | number | null)[]): Promise<string> {
  if (!/^[A-Za-z]+$/.test(method)) throw new Error('Unknown call');
  const names = args.map((_, i) => `__inkleafArg${i}`);
  args.forEach((a, i) => {
    const handle = a === null ? vm!.null : typeof a === 'number' ? vm!.newNumber(a) : vm!.newString(a);
    vm!.setProp(vm!.global, names[i], handle);
    if (a !== null) handle.dispose();
  });
  return run(`__xfa.${method}(${names.join(', ')})`);
}

self.onmessage = (event: MessageEvent<ScriptRequest | { answer: number; text: string }>) => {
  const data = event.data;
  if ('answer' in data) {
    answers.get(data.answer)?.(data.text);
    answers.delete(data.answer);
    return;
  }
  const request = data;
  queue = queue.then(async () => {
    try {
      const result = request.op === 'start' ? (await start(), '{}') : await call(request.method!, request.args ?? []);
      post({ id: request.id, ok: true, result });
    } catch (err) {
      post({ id: request.id, ok: false, error: String((err as Error)?.message ?? err) });
    }
  });
};
