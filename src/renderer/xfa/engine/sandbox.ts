// SPDX-License-Identifier: GPL-3.0-or-later
// The engine's door to the outside, inside the script sandbox (QuickJS). The
// app calls these with JSON and gets JSON back; the only ways out are the two
// functions the app provides: asking the person something, and the log.

import { Engine, type EngineInput } from './engine';

declare const __inkleafAsk: (json: string) => string;
declare const __inkleafLog: (text: string) => void;

const engine = new Engine({
  ask: (json) => __inkleafAsk(json),
  log: (text) => __inkleafLog(text),
});

const reply = (value: unknown) => JSON.stringify(value);

(globalThis as Record<string, unknown>).__xfa = {
  load: (json: string) => reply(engine.load(JSON.parse(json) as EngineInput)),
  setPages: (json: string) => { const { pages, count } = JSON.parse(json); engine.setPages(pages, count); return '{}'; },
  ready: () => reply(engine.ready()),
  enter: (uid: number) => reply(engine.enter(uid)),
  change: (uid: number, newText: string, prevText: string) => reply(engine.change(uid, newText, prevText)),
  commit: (uid: number, value: string | null) => reply(engine.commit(uid, value)),
  click: (uid: number, value: string | null | undefined) => reply(engine.click(uid, value === '\u0000' ? undefined : value)),
  exit: (uid: number) => reply(engine.exit(uid)),
  before: (activity: 'preSave' | 'prePrint' | 'postSave' | 'postPrint') => reply(engine.before(activity)),
  validateAll: () => reply(engine.validateAll()),
  datasets: () => engine.datasets(),
  displayTemplate: () => engine.displayTemplate(),
};
