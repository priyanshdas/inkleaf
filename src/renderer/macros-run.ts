// SPDX-License-Identifier: GPL-3.0-or-later
// Running batch steps over a folder: one output per input, into a new folder
// beside it, with a report that names every file that didn't come out and why.
//
// The inputs are only ever read, and an output is only written once every step
// for that file has worked. One file failing is a row in the report, never the
// end of the run. Brought over from ASDW22A's fork of InkLeaf.

import type { EditorDoc } from './document';
import type { FileResult, Macro, MacroStep } from './macros';
import { buildReport, freeName, isDocumentStep, isOutputStep, orderedSteps, reportText } from './macros';

/** What a run needs from the app, so the run itself can be read on its own. */
export interface RunDeps {
  /** The bytes of an input file. */
  read(path: string): Promise<Uint8Array>;
  /** Whether a file needs a password to open. */
  inspect(bytes: Uint8Array): Promise<{ encrypted: boolean; opensWithoutPassword: boolean }>;
  /** Opens a document the way the app does, without showing it. */
  open(bytes: Uint8Array, name: string): Promise<EditorDoc>;
  /** Applies a step that changes the document. */
  apply(doc: EditorDoc, step: MacroStep): Promise<void>;
  /** Writes the document out as PDF bytes, with everything drawn in. */
  export(doc: EditorDoc): Promise<Uint8Array>;
  /** A finishing step: bytes in, bytes out. */
  finish(step: MacroStep, bytes: Uint8Array): Promise<{ bytes: Uint8Array; note?: string }>;
  /** A conversion: a different kind of file. */
  convert(kind: 'word' | 'html' | 'markdown', bytes: Uint8Array, name: string): Promise<{ bytes: Uint8Array; name: string }>;
  /** Writes one output into the run's folder. */
  write(name: string, bytes: Uint8Array): Promise<void>;
  /** Lets go of a document once its file is done. */
  close(doc: EditorDoc): void;
}

export interface RunHooks {
  /** The file being worked on, and how far along the run is. */
  progress?(info: { file: string; index: number; total: number }): void;
  /** One file's row, as soon as it's decided. */
  row?(result: FileResult): void;
  /** Whether Stop was pressed; the file in hand then writes nothing. */
  stopped?(): boolean;
}

export interface RunResult {
  report: ReturnType<typeof buildReport>;
  reportText: string;
  /** True when Stop ended it before the last file. */
  stopped: boolean;
}

/** The name an output gets before a clash is sorted out: the input's, with the right ending. */
function outputName(inputName: string, macro: Macro): string {
  const last = orderedSteps(macro).at(-1);
  const ending = last?.kind === 'word' ? '.docx' : last?.kind === 'html' ? '.html' : last?.kind === 'markdown' ? '.md' : '.pdf';
  return inputName.replace(/\.pdf$/i, '') + ending;
}

/** Runs the steps over the files, one at a time. */
export async function runMacro(macro: Macro, files: readonly { path: string; name: string }[], deps: RunDeps, hooks: RunHooks = {}): Promise<RunResult> {
  const taken = new Set<string>(['report.txt']);
  const results: FileResult[] = [];
  const steps = orderedSteps(macro);
  const documentSteps = steps.filter((s) => isDocumentStep(s.kind));
  const finishSteps = steps.filter((s) => !isDocumentStep(s.kind) && !isOutputStep(s.kind));
  const conversion = steps.find((s) => isOutputStep(s.kind));
  let stopped = false;

  for (const [index, file] of files.entries()) {
    if (hooks.stopped?.()) {
      stopped = true;
      break;
    }
    hooks.progress?.({ file: file.name, index, total: files.length });
    let doc: EditorDoc | null = null;
    let row: FileResult;
    try {
      const bytes = await deps.read(file.path);
      const info = await deps.inspect(bytes);
      if (info.encrypted && !info.opensWithoutPassword) {
        row = { input: file.name, outcome: 'skipped', note: 'password' };
      } else {
        doc = await deps.open(bytes, file.name);
        for (const step of documentSteps) await deps.apply(doc, step);
        let out = await deps.export(doc);
        const notes: string[] = [];
        for (const step of finishSteps) {
          const done = await deps.finish(step, out);
          out = done.bytes;
          if (done.note) notes.push(done.note);
        }
        let name = outputName(file.name, macro);
        if (conversion) {
          const converted = await deps.convert(conversion.kind as 'word' | 'html' | 'markdown', out, file.name);
          out = converted.bytes;
          name = converted.name;
        }
        if (hooks.stopped?.()) {
          // Stop came while this file was being worked on: it isn't written
          stopped = true;
          break;
        }
        // two inputs with the same name (from different subfolders) get "name (2)"
        name = freeName(taken, name);
        taken.add(name);
        await deps.write(name, out);
        row = { input: file.name, outcome: 'done', output: name, sizeBefore: bytes.length, sizeAfter: out.length, note: notes.join(', ') || undefined };
      }
    } catch (err) {
      row = { input: file.name, outcome: 'failed', note: String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') };
    } finally {
      if (doc) deps.close(doc);
    }
    results.push(row);
    hooks.row?.(row);
  }

  const report = buildReport(results);
  const text = reportText(report, macro.name);
  // the report stays in the folder next to the files; a report that can't be written is still on screen
  await deps.write('report.txt', new TextEncoder().encode(text)).catch(() => undefined);
  return { report, reportText: text, stopped };
}
