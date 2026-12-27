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
 *   - A command can be WRONG. `finish(wrong_check=…)` disputes it and the code review rules on it.
 *   - Where nothing can be compiled or run, the spec says why (`cannotRun`) and the review alone decides.
 *   - The PARENT counts a phase done only when the result says `passed` and is newer than the dispatch.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { log } from '../log.js';
import { getConfig } from '../prompts.js';
import type { ActionablePlan, PlanMode } from './plan.js';
import { runProof, verifyCommandRefusal } from './verify.js';

export interface ConfirmSpec {
  /** Where the commands run — the project root the plan was written against. */
  cwd: string;
  commands: string[];
  /** Why nothing proves this phase by running it. With no commands, the code review alone decides. */
  cannotRun?: string;
  /** The operator's request, for the phase's code review (`review.ts`). */
  request?: string;
}

export interface ConfirmRun {
  cmd: string;
  /** Exit code, or null when there was none (timeout, spawn failure, cancel). */
  code: number | null;
  /** Tail of the output; empty on a pass. */
  output: string;
  /** The worker's reason why this command cannot pass on correct work. The code review rules on it. */
  disputed?: string;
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
  return spec.commands.length || spec.cannotRun ? spec : null;
}

/**
 * What a phase has to pass: its steps' own checks, then its `confirm` commands. ONE LIST, run at the
 * worker's door. The steps' checks used to run after the worker had left: measured, a phase whose
 * commands and review had both passed was sent back three times over a check only the parent could see.
 */
export function confirmSpecFor(plan: Pick<ActionablePlan, 'steps' | 'confirm' | 'cannotRun'>, cwd: string, request: string, mode: PlanMode = 'build'): ConfirmSpec {
  if (mode === 'investigate') return { cwd, commands: [], request };
  const commands = [...new Set([...plan.steps.map((s) => (s.verifyCmd ?? '').trim()), ...plan.confirm])]
    .filter((c) => c && !verifyCommandRefusal(c));
  const cannotRun = plan.cannotRun || (commands.length ? '' : 'The plan named no command that compiles or runs this work.');
  return { cwd, commands, request, ...(cannotRun ? { cannotRun } : {}) };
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
 *
 * `wrongCheck` is the worker's reason why the command that failed LAST TIME is itself wrong. A plan is
 * written before the code, so a check can be impossible to pass; without this the only ways out were
 * `stuck` and bending the work to fit it. The command still runs; its failure no longer holds the phase,
 * and the code review decides whether the reason is true. A rejected review clears every dispute.
 */
export async function runConfirm(phaseFile: string, spec: ConfirmSpec, signal?: AbortSignal, wrongCheck = ''): Promise<ConfirmResult> {
  const runs: ConfirmRun[] = [];
  const last = readConfirmResult(phaseFile);
  const disputed = new Map<string, string>();
  if (last && last.state !== 'rejected') for (const r of last.runs) if (r.disputed) disputed.set(r.cmd, r.disputed);
  const blocking = last?.runs.find((r) => r.code !== 0 && !r.disputed);
  if (wrongCheck && blocking) {
    disputed.set(blocking.cmd, wrongCheck);
    log('INFO', 'phase_check_disputed', { cmd: blocking.cmd.slice(0, 160), why: wrongCheck.slice(0, 200) });
  }
  // A MISSING CWD IS THE PLAN'S FAULT, and `spawn` reports it as "bash ENOENT" — which reads like a
  // missing shell and sends the agent after the wrong thing. Say what is actually missing.
  if (!existsSync(spec.cwd)) {
    const result: ConfirmResult = { state: 'failed', at: new Date().toISOString(),
      runs: [{ cmd: spec.commands[0] ?? '(no command)', code: null, output: `not run: the plan's working directory ${spec.cwd} does not exist` }] };
    writeResult(phaseFile, result);
    return result;
  }
  for (const cmd of spec.commands) {
    const { code, output, timedOut, error } = await runProof(cmd, spec.cwd, getConfig('planConfirmTimeoutMs', 900_000), signal);
    const note = timedOut ? `[no answer within ${Math.round(getConfig('planConfirmTimeoutMs', 900_000) / 60_000)} min]` : error ? `[${error}]` : '';
    const why = code === 0 ? undefined : disputed.get(cmd);
    runs.push({ cmd, code, output: code === 0 ? '' : [output, note].filter(Boolean).join('\n'), ...(why ? { disputed: why } : {}) });
    if (code !== 0 && !why) break;
  }
  const passed = runs.length === spec.commands.length && runs.every((r) => r.code === 0 || r.disputed);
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
  const bad = r.runs.find((x) => x.code !== 0 && !x.disputed);
  if (!bad) return r.runs.length ? '' : '(no confirm command was run)';
  return `\`${bad.cmd}\` exited ${bad.code ?? 'without a code'}\n${bad.output}`.trim();
}
