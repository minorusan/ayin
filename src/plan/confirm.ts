/**
 * confirm.ts — a phase is DONE when its confirm commands passed, as run by a program.
 *
 * WHAT WAS WRONG. A phase ended when the subagent said it had. Measured on a build-from-spec task: the
 * subagent for phase 1 returned, the parent read five files and called finish() with a handoff saying
 * analyze was clean, the tests passed and the APK built — none of those commands had been run by
 * anyone. 20 of 44 hidden tests passed.
 *
 * SO EACH PHASE CARRIES `confirm`: the build and test commands that prove it, written by the planner.
 *
 *   - The planner writes them beside the phase file as `<phase>.confirm.json` (the SPEC).
 *   - The SUBAGENT working that phase cannot finish until ayin has run every one of them and each
 *     exited 0. ayin runs them, not the model: a command the model says it ran is a claim. The outcome
 *     goes to `<phase>.result.json` (the RESULT), written here and nowhere else.
 *   - The subagent MAY give up: `finish(stuck=…)` is honoured, and recorded as `stuck` with its reason
 *     and the last outputs — an honest "I cannot" beats a round budget spent proving it.
 *   - The PARENT counts a phase done only when the result says `passed` and is newer than the dispatch.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { log } from '../log.js';
import { getConfig } from '../prompts.js';
import { runProof } from './verify.js';

export interface ConfirmSpec {
  /** Where the commands run — the project root the plan was written against. */
  cwd: string;
  commands: string[];
  /** The operator's request, for the phase's code review (`review.ts`). */
  request?: string;
}

export interface ConfirmRun {
  cmd: string;
  /** Exit code, or null when there was none (timeout, spawn failure, cancel). */
  code: number | null;
  /** Tail of the output; empty on a pass. */
  output: string;
}

export interface ConfirmResult {
  /** `rejected`: the commands passed and the code review did not — see `review.ts`. */
  state: 'passed' | 'failed' | 'stuck' | 'rejected';
  /** ISO time the result was written. The parent compares it to the dispatch. */
  at: string;
  runs: ConfirmRun[];
  /** The subagent's own words when it gave up. */
  reason?: string;
  /** The code review's last word, and how many reviews this phase has had. */
  review?: { verdict: 'approve' | 'reject'; findings: string; reviews: number };
}

export const specPath = (phaseFile: string): string => phaseFile.replace(/\.md$/, '') + '.confirm.json';
export const resultPath = (phaseFile: string): string => phaseFile.replace(/\.md$/, '') + '.result.json';

/** Temp + rename: a power cut mid-write must not leave a torn JSON that every later finish() trips on. */
function writeAtomic(path: string, body: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, body);
  renameSync(tmp, path);
}

export function writeConfirmSpec(phaseFile: string, spec: ConfirmSpec): void {
  writeAtomic(specPath(phaseFile), JSON.stringify(spec, null, 1));
}

/** The spec, or null when this phase has none (an investigation, or a plan drafted before `confirm`). */
export function readConfirmSpec(phaseFile: string): ConfirmSpec | null {
  const p = specPath(phaseFile);
  if (!existsSync(p)) return null;
  const spec = JSON.parse(readFileSync(p, 'utf8')) as ConfirmSpec;
  return spec.commands.length ? spec : null;
}

export function readConfirmResult(phaseFile: string): ConfirmResult | null {
  const p = resultPath(phaseFile);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8')) as ConfirmResult;
}

export function writeResult(phaseFile: string, r: ConfirmResult): void {
  writeAtomic(resultPath(phaseFile), JSON.stringify(r, null, 1));
  log('INFO', 'phase_confirm', { phase: phaseFile, state: r.state, runs: String(r.runs.length) });
}

/**
 * Run the spec's commands in order, stopping at the first that does not exit 0 — a test run after a
 * failed build only repeats the build's error. Writes the result and returns it.
 */
export async function runConfirm(phaseFile: string, spec: ConfirmSpec, signal?: AbortSignal): Promise<ConfirmResult> {
  const runs: ConfirmRun[] = [];
  // A MISSING CWD IS THE PLAN'S FAULT, and `spawn` reports it as "bash ENOENT" — which reads like a
  // missing shell and sends the agent after the wrong thing. Say what is actually missing.
  if (!existsSync(spec.cwd)) {
    const result: ConfirmResult = { state: 'failed', at: new Date().toISOString(),
      runs: [{ cmd: spec.commands[0], code: null, output: `not run: the plan's working directory ${spec.cwd} does not exist` }] };
    writeResult(phaseFile, result);
    return result;
  }
  for (const cmd of spec.commands) {
    const { code, output, timedOut, error } = await runProof(cmd, spec.cwd, getConfig('planConfirmTimeoutMs', 900_000), signal);
    const note = timedOut ? `[no answer within ${Math.round(getConfig('planConfirmTimeoutMs', 900_000) / 60_000)} min]` : error ? `[${error}]` : '';
    runs.push({ cmd, code, output: code === 0 ? '' : [output, note].filter(Boolean).join('\n') });
    if (code !== 0) break;
  }
  const passed = runs.length === spec.commands.length && runs.every((r) => r.code === 0);
  const result: ConfirmResult = { state: passed ? 'passed' : 'failed', at: new Date().toISOString(), runs };
  writeResult(phaseFile, result);
  return result;
}

/** The subagent gave up. Its last confirm runs ride along, so the parent sees what it was up against. */
export function recordStuck(phaseFile: string, reason: string): ConfirmResult {
  const last = readConfirmResult(phaseFile);
  const result: ConfirmResult = { state: 'stuck', at: new Date().toISOString(), runs: last?.runs ?? [], reason };
  writeResult(phaseFile, result);
  return result;
}

/** The failing run — or the review's findings — rendered for whoever has to act on it. */
export function renderFailure(r: ConfirmResult): string {
  if (r.state === 'rejected' && r.review) return `code review rejected it:\n${r.review.findings}`;
  const bad = r.runs.find((x) => x.code !== 0);
  if (!bad) return r.runs.length ? '' : '(no confirm command was run)';
  return `\`${bad.cmd}\` exited ${bad.code ?? 'without a code'}\n${bad.output}`.trim();
}
