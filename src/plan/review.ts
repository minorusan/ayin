/**
 * review.ts — a phase whose commands pass is reviewed for LOGIC before it counts as done.
 *
 * WHY. Confirm commands prove the project builds and its own tests pass; the tests are written by the
 * same agent that wrote the code, so they share its misreadings. Measured: a run whose every phase
 * built and tested clean still had `Board.spawn` on a full board returning instead of throwing — the
 * request said it throws. Only something that reads the request against the code catches that.
 *
 * WHO. A fresh subagent, READ-ONLY (`AYIN_READONLY=1`), started by ayin at the phase subagent's
 * finish() — not a tool the worker may decline to call. It gets the request, the phase plan and the
 * files changed since the worker started, and must end with `VERDICT: APPROVE` or `VERDICT: REJECT`.
 * A missing verdict is a rejection: a review that cannot say yes has not said yes.
 */

import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { log } from '../log.js';
import { prompts as promptsService, packagePath } from '../prompts-service.js';
import { runSubagent } from '../subagents.js';
import type { ConfirmResult, ConfirmSpec } from './confirm.js';

const reviewPrompts = promptsService.register('plan', packagePath('prompts', 'plan')).bundle;

/** Generated, fetched or built — never what the phase wrote. */
const SKIP_DIR = /^(\.git|\.dart_tool|\.ayin|build|node_modules|\.gradle|\.idea|Pods|\.symlinks|ephemeral)$/;
const MAX_FILES = 60;

/** Files under `root` modified at or after `sinceMs`, relative, newest first, capped. */
export function changedSince(root: string, sinceMs: number): string[] {
  const out: Array<{ path: string; at: number }> = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!SKIP_DIR.test(e.name)) walk(join(dir, e.name)); continue; }
      if (!e.isFile()) continue;
      const p = join(dir, e.name);
      const at = statSync(p).mtimeMs;
      if (at >= sinceMs) out.push({ path: relative(root, p), at });
    }
  };
  walk(root);
  return out.sort((a, b) => b.at - a.at).slice(0, MAX_FILES).map((f) => f.path);
}

export interface PhaseReview {
  verdict: 'approve' | 'reject';
  /** The reviewer's findings, verbatim — what the worker has to fix. */
  findings: string;
}

/** The verdict and what precedes it. The LAST verdict line wins: a reviewer may quote the format first. */
export function parseReview(report: string): PhaseReview {
  const all = [...report.matchAll(/VERDICT:\s*(APPROVE|REJECT)\b/gi)];
  if (all.length === 0) {
    return { verdict: 'reject', findings: `The reviewer gave no verdict. Its report:\n${report.trim().slice(0, 3000) || '(empty)'}` };
  }
  const last = all[all.length - 1];
  return {
    verdict: last[1].toUpperCase() === 'APPROVE' ? 'approve' : 'reject',
    findings: report.slice(0, last.index).trim().slice(-4000),
  };
}

const fileList = (files: string[], none: string): string => (files.length ? files.map((f) => `- ${f}`).join('\n') : none);

/** What running proved, what it could not, and what the reviewer therefore has to decide by reading. */
function checksBlock(spec: ConfirmSpec, result: ConfirmResult): string {
  const out: string[] = [];
  const passed = result.runs.filter((r) => r.code === 0).map((r) => `- \`${r.cmd}\``);
  if (passed.length) out.push(`COMMANDS THAT PASSED:\n${passed.join('\n')}`);
  if (spec.cannotRun) out.push(reviewPrompts.get('reviewUnrun', { WHY: spec.cannotRun }));
  for (const r of result.runs) {
    if (r.disputed) out.push(reviewPrompts.get('reviewDisputed', { CMD: r.cmd, OUTPUT: r.output || '(none)', WHY: r.disputed }));
  }
  return out.join('\n\n') || '(no command was run)';
}

export async function reviewPhase(phaseFile: string, spec: ConfirmSpec, result: ConfirmResult, sinceMs: number, signal?: AbortSignal): Promise<PhaseReview> {
  const files = changedSince(spec.cwd, sinceMs);
  const task = reviewPrompts.get('phaseReview', {
    REQUEST: (spec.request ?? '(not recorded)').slice(0, 12000),
    PHASE_FILE: phaseFile,
    FILES: fileList(files, '(no file changed since the phase started)'),
    CHECKS: checksBlock(spec, result),
  });
  log('INFO', 'phase_review_start', { phase: phaseFile, files: String(files.length) });
  return askReviewer(task, spec.cwd, phaseFile, signal);
}

/** One read-only reviewer and its verdict. */
async function askReviewer(task: string, cwd: string, phaseFile: string, signal?: AbortSignal): Promise<PhaseReview> {
  // A REVIEW WITHOUT A VERDICT IS ASKED ONCE MORE. Measured on a free model: the findings were right
  // and the VERDICT line was left off one review in two — counted as a rejection, a correct phase
  // would be bounced for a formatting slip. A second miss stands as a rejection.
  let review: PhaseReview = { verdict: 'reject', findings: '' };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await runSubagent(task, { cwd, readonly: true, signal });
    review = parseReview(r.report);
    const missing = !/VERDICT:\s*(APPROVE|REJECT)\b/i.test(r.report);
    log('INFO', 'phase_review', { phase: phaseFile, verdict: missing ? 'none' : review.verdict, attempt: String(attempt), toolCalls: String(r.toolCalls), ms: String(r.ms) });
    if (!missing || signal?.aborted) break;
  }
  return review;
}

export interface WholeReviewInput {
  request: string;
  cwd: string;
  planPath: string;
  phaseFiles: string[];
  /** When work on the plan began: what changed since then is what is reviewed. */
  startedAt: number;
  /** What the author is about to tell the operator. */
  summary: string;
  /** Per phase, why its work was never compiled or run. */
  unrun: string[];
}

/**
 * THE WHOLE FEATURE, ONCE, BEFORE THE PARENT'S finish(). Every phase review is told to leave alone what
 * belongs to another phase, so what falls BETWEEN phases was nobody's to report. Measured: 16 phase
 * reviews over one feature, several rounds of them about reopening its popup, and none said that the
 * popup could not be opened at all: the presenter and the factory binding every sibling feature has were
 * missing. So this one starts from the user's side: can the new thing be reached.
 */
export async function reviewWhole(input: WholeReviewInput, signal?: AbortSignal): Promise<PhaseReview> {
  const files = changedSince(input.cwd, input.startedAt);
  const task = reviewPrompts.get('wholeReview', {
    REQUEST: input.request.slice(0, 12000),
    PLANS: fileList([input.planPath, ...input.phaseFiles], '(none)'),
    FILES: fileList(files, '(no file changed)'),
    SUMMARY: input.summary.slice(0, 6000),
    CHECKS: input.unrun.length ? reviewPrompts.get('reviewUnrun', { WHY: [...new Set(input.unrun)].join(' ') }) : '',
  });
  log('INFO', 'whole_review_start', { plan: input.planPath, files: String(files.length) });
  return askReviewer(task, input.cwd, input.planPath, signal);
}
