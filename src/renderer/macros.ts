// SPDX-License-Identifier: GPL-3.0-or-later
// Batch steps: a named list of steps with their settings fixed, run over a
// folder of PDFs, one output per input, into a new folder beside it, with a
// report that names every file that didn't come out and why.
//
// This file has no window and no pdf.js in it: what a list of steps looks like,
// what may be added to one, how a taken name becomes the next free one, and
// what the report says. The window is in macros-dialog.ts and the run in
// macros-run.ts. Brought over from ASDW22A's fork of InkLeaf and fitted to
// InkLeaf's own tools.
//
// The rules: one output per input, so Split, Merge and Print aren't steps; the
// steps that change the document come before the file is written, the ones
// that finish the file after it; nothing can follow a conversion.

/** The steps a list may hold, in the groups the window shows. */
import { msg } from '../shared/i18n';

export type StepKind =
  // change the document
  | 'ocr' | 'decor' | 'rotate' | 'crop'
  // finish the file, once it's written
  | 'compress' | 'prepare'
  // change the file's type, and so always the last step
  | 'word' | 'html' | 'markdown';

export const DOCUMENT_STEPS: StepKind[] = ['ocr', 'decor', 'rotate', 'crop'];
export const FINISH_STEPS: StepKind[] = ['compress', 'prepare'];
export const OUTPUT_STEPS: StepKind[] = ['word', 'html', 'markdown'];

export const isDocumentStep = (kind: StepKind): boolean => DOCUMENT_STEPS.includes(kind);
export const isOutputStep = (kind: StepKind): boolean => OUTPUT_STEPS.includes(kind);

/** One step: which command it is, its settings, and which pages it applies to. */
export interface MacroStep {
  kind: StepKind;
  /** What the single-file window would have applied, kept as it was returned. */
  settings: Record<string, unknown>;
}

export interface Macro {
  /** A stable id, so a rename doesn't lose its place. */
  id: string;
  name: string;
  steps: MacroStep[];
}

export interface Refusal {
  ok: false;
  why: string;
}

export type Allowed = { ok: true };

/**
 * Whether a step may be added to a macro as it stands. A conversion is last, so
 * nothing follows it; a second conversion is refused because a `.docx` has no
 * pages to number; Split, Merge and Print are not steps at all.
 */
export function canAddStep(macro: Macro, step: MacroStep): Allowed | Refusal {
  if (macro.steps.some((s) => isOutputStep(s.kind))) {
    return { ok: false, why: msg('A conversion is the last step, so nothing can come after it.') };
  }
  if (isOutputStep(step.kind) && macro.steps.some((s) => isOutputStep(s.kind))) {
    return { ok: false, why: msg('Only one conversion can be in the list.') };
  }
  if (!isOutputStep(step.kind) && macro.steps.some((s) => s.kind === step.kind)) {
    return { ok: false, why: msg('That step is already in the list.') };
  }
  return { ok: true };
}

/** Adds a step if it may be added, and leaves the macro alone when it may not. */
export function addStep(macro: Macro, step: MacroStep): { macro: Macro; refused: Refusal | null } {
  const allowed = canAddStep(macro, step);
  if (!allowed.ok) return { macro, refused: allowed };
  return { macro: { ...macro, steps: [...macro.steps, step] }, refused: null };
}

/** Moves a step within its own group: a document step cannot cross the export. */
export function moveStep(macro: Macro, from: number, to: number): Macro {
  const steps = [...macro.steps];
  if (from < 0 || from >= steps.length || to < 0 || to >= steps.length) return macro;
  const moving = steps[from];
  const target = steps[to];
  if (isDocumentStep(moving.kind) !== isDocumentStep(target.kind)) return macro;
  if (isOutputStep(moving.kind) || isOutputStep(target.kind)) return macro;
  steps.splice(from, 1);
  steps.splice(to, 0, moving);
  return { ...macro, steps };
}

/** A macro's steps in the order the run applies them: document, finish, output. */
export function orderedSteps(macro: Macro): MacroStep[] {
  return [
    ...macro.steps.filter((s) => isDocumentStep(s.kind)),
    ...macro.steps.filter((s) => FINISH_STEPS.includes(s.kind)),
    ...macro.steps.filter((s) => isOutputStep(s.kind)),
  ];
}

/** The folder the results go in: beside the source, named after both. */
export function outputFolderName(sourceName: string, macroName: string): string {
  const base = sourceName.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || sourceName;
  return `${base} (${macroName})`;
}

/**
 * A name that is free: `a.pdf`, then `a (2).pdf`, counting up while it is
 * taken. The same rule the app already uses for a saved copy.
 */
export function freeName(taken: ReadonlySet<string>, wanted: string): string {
  if (!taken.has(wanted)) return wanted;
  const dot = wanted.lastIndexOf('.');
  const stem = dot > 0 ? wanted.slice(0, dot) : wanted;
  const ext = dot > 0 ? wanted.slice(dot) : '';
  for (let n = 2; ; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Why a file did not come out. Skipped is nobody's fault; Failed is a step throwing. */
export type Outcome = 'done' | 'skipped' | 'failed';

export interface FileResult {
  /** The path as the person knows it, relative to the folder they picked. */
  input: string;
  outcome: Outcome;
  /** What it was written as, when it was. */
  output?: string;
  sizeBefore?: number;
  sizeAfter?: number;
  /** The step that failed, or the reason a file was skipped. */
  note?: string;
}

const SKIP_NOTES: Record<string, string> = {
  password: msg('Needs a password'),
  'no-pages': msg('No pages'),
};

/** The words a row is shown with, in the app's own phrasing. */
export function rowNote(result: FileResult): string {
  if (result.outcome === 'done') return result.note ?? msg('Done');
  if (result.outcome === 'skipped') return SKIP_NOTES[result.note ?? ''] ?? result.note ?? msg('Skipped');
  return result.note ?? msg('Didn’t work');
}

export interface Report {
  done: number;
  skipped: number;
  failed: number;
  rows: { input: string; outcome: Outcome; output: string; note: string }[];
}

/** The report the person reads, and the same thing written beside the files. */
export function buildReport(results: readonly FileResult[]): Report {
  const rows = results.map((r) => ({
    input: r.input,
    outcome: r.outcome,
    output: r.output ?? '',
    note: rowNote(r),
  }));
  return {
    done: results.filter((r) => r.outcome === 'done').length,
    skipped: results.filter((r) => r.outcome === 'skipped').length,
    failed: results.filter((r) => r.outcome === 'failed').length,
    rows,
  };
}

/** The report as the text file that stays in the output folder. */
export function reportText(report: Report, macroName: string): string {
  const lines = [
    `Batch steps: ${macroName}`,
    `Done: ${report.done}   Skipped: ${report.skipped}   Failed: ${report.failed}`,
    '',
  ];
  for (const row of report.rows) {
    const wrote = row.output ? ` -> ${row.output}` : '';
    lines.push(`${row.input}${wrote}   ${row.note}`);
  }
  return lines.join('\n') + '\n';
}

// --- the macro as a file ----------------------------------------------------

/** A macro read back from disk, or why it could not be read. */
export function parseMacro(json: string): { macro: Macro } | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { error: 'That macro file is not readable JSON.' };
  }
  const m = raw as Partial<Macro>;
  if (!m || typeof m !== 'object') return { error: 'That macro file is empty.' };
  if (typeof m.name !== 'string' || !m.name.trim()) return { error: 'That macro has no name.' };
  if (!Array.isArray(m.steps)) return { error: 'That macro has no steps.' };
  const steps: MacroStep[] = [];
  for (const s of m.steps) {
    const step = s as Partial<MacroStep>;
    if (!step || typeof step.kind !== 'string') return { error: 'A step in that macro has no kind.' };
    const known = [...DOCUMENT_STEPS, ...FINISH_STEPS, ...OUTPUT_STEPS] as string[];
    if (!known.includes(step.kind)) return { error: `That list uses a step this version doesn’t know: ${step.kind}.` };
    steps.push({ kind: step.kind as StepKind, settings: (step.settings ?? {}) as Record<string, unknown> });
  }
  return {
    macro: {
      id: typeof m.id === 'string' && m.id ? m.id : `macro-${Math.random().toString(36).slice(2, 10)}`,
      name: m.name,
      steps,
    },
  };
}

/** The macro as it is written to disk: one readable JSON file per macro. */
export function serialiseMacro(macro: Macro): string {
  return JSON.stringify({ id: macro.id, name: macro.name, steps: macro.steps }, null, 2) + '\n';
}
