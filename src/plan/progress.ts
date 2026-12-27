/**
 * progress.ts — the plan as LIVE STATE for the turn that is working it, not a document read once.
 *
 * WHAT WAS WRONG. `planContextBlock` rendered the plan into the turn's volatile block and nothing ever
 * touched it again: the same static index rode along in every round, with no record of which phase had
 * landed, no check that any of it had, and no way for what happened during execution to change what
 * was still planned. Plan-then-execute, with the back-edge missing. The document even told the model
 * "if a step turns out to be wrong, say which one and why, then adapt" — delegating adaptation to
 * prose that nothing reads, verifies or writes down.
 *
 * SO THREE THINGS LIVE HERE, and they are one mechanism:
 *
 *   1. STATE. Which phase is done, which is current, what its checks said. Rendered into the turn's
 *      context each round by `planProgressBlock`, so the model is told where the job actually is
 *      rather than re-deriving it from its own transcript.
 *   2. VERIFICATION at the phase boundary — `verifySteps` over that phase's steps. The boundary is the
 *      only seam available: ayin's phases are worked by the MODEL calling `subagent`, so the return of
 *      that call is where a harness can insert a check that is not itself a request.
 *   3. THE RE-DRAFT. A finished phase knows things the plan did not, so the NEXT one is drafted again
 *      from its report and the documents it wrote, and its file is rewritten in place. See `redraftNext`.
 *   4. THE LAST REVIEW — of the whole feature, before the parent's finish(). See `wholeReviewDue`.
 *
 * NOTHING HERE FAILS THE TURN. A verification that cannot run, a re-draft that will not parse, a phase
 * file that cannot be rewritten: each is reported and the work continues. The gate this belongs to is
 * QA, and a planner that can fail a turn is a planner nobody leaves switched on.
 *
 * ONE THING HERE HOLDS IT: `unconfirmedPhases`, read by finish.ts. Measured on a build-from-spec
 * task: six phases planned, phase 1 handed to a subagent, then finish() at round 14 with a handoff
 * describing phases 2–5 as built and tested — none had been started. A phase now counts as done only
 * when the subagent's confirm commands passed, as recorded by ayin (see `confirm.ts`). A hold is not
 * a failure: it is one more round, and finish.ts honours the next finish() unless a phase was
 * confirmed in between.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { log } from '../log.js';
import { isSubagent, subagentsAllowed } from '../subagents.js';
import { getConfig } from '../prompts.js';
import { prompts as promptsService, packagePath } from '../prompts-service.js';
import { buildActionablePlan, type ActionablePlanInput, type PlanPhase, type PlanStep } from './plan.js';
import { renderVerification, verifySteps, type PhaseVerification } from './verify.js';
import { changedSince, type WholeReviewInput } from './review.js';
import { confirmSpecFor, readConfirmResult, readConfirmSpec, renderFailure, writeConfirmSpec, type ConfirmResult } from './confirm.js';

const progressPrompts = promptsService.register('plan', packagePath('prompts', 'plan')).bundle;

/**
 * WHAT TO DO ABOUT A PHASE THAT IS NOT DONE — ONE ANSWER, THE SAME ONE THE EDIT GATE GIVES.
 *
 * `planEditRefusal` (agent/admit.ts) refuses the parent's write_file / str_replace while a phase is
 * open and it can dispatch. Three texts here used to say "fix it" to that same parent. Eval run on a
 * build-from-spec Flutter task: phase 2's worker ran out of turns with 5 compile errors, the parent read
 * "Fix what the failing check names", tried str_replace three times, was refused three times, was
 * declared lost, restarted twice and gave up with the errors still on disk. Whenever the gate would
 * refuse, the only true instruction is "dispatch it again"; without `subagent` the parent is the worker.
 */
function redoPhase(rt: PhaseRuntime): string {
  // Exactly the gate's condition: a phase without confirm commands is done once worked, and then the
  // parent's edits are not refused — telling it they are would be the same lie the other way round.
  const dispatch = subagentsAllowed() && !isSubagent() && unconfirmedPhases().includes(rt);
  return progressPrompts.get(dispatch ? 'phaseRedispatch' : 'phaseFixYourself', {
    PHASE: `${rt.phase.id} ${rt.phase.title}`,
    FILE: rt.file,
  });
}

/** One phase as the turn works it: what was planned, where it lives, and what has happened to it. */
export interface PhaseRuntime {
  phase: PlanPhase;
  steps: PlanStep[];
  /** Absolute path of the phase's own plan file — the key the `subagent` tool is called with. */
  file: string;
  state: 'pending' | 'worked' | 'verified' | 'failed' | 'stuck';
  verification: PhaseVerification | null;
  /** What the subagent's confirm commands answered, read from the result file ayin wrote. */
  confirm: ConfirmResult | null;
  /** True once this phase's file was re-drafted from what an earlier phase found and built. */
  replanned: boolean;
}

interface ProgressState {
  /** The index document's path, for the operator-facing lines. */
  planPath: string;
  phases: PhaseRuntime[];
  /** Everything `buildActionablePlan` needs to draft a phase again. */
  input: ActionablePlanInput;
  /** Where the verification commands run. */
  cwd: string;
  redraftsSpent: number;
  /** What each finished phase found and built, oldest first — the ground the next draft stands on. */
  learned: string[];
  /** When work on the approved plan began. */
  startedAt: number;
  wholeReviews: number;
  /** The whole-feature review approved, or spent its rounds. */
  wholeReviewClosed: boolean;
}

let state: ProgressState | null = null;

/**
 * Start tracking a phased plan for this turn. Called once the plan is APPROVED, never before — an
 * unapproved plan may still be revised, and progress against a document that is about to change is
 * noise.
 */
export function beginPlanProgress(init: Pick<ProgressState, 'planPath' | 'phases' | 'input' | 'cwd'>): void {
  state = { ...init, redraftsSpent: 0, learned: [], startedAt: Date.now(), wholeReviews: 0, wholeReviewClosed: false };
  log('INFO', 'plan_progress_begin', { phases: String(init.phases.length), plan: init.planPath });
}

/** Forget the plan. Every turn starts with no progress, including one that was never planned. */
export function endPlanProgress(): void {
  state = null;
}

export function planProgressActive(): boolean {
  return state !== null && state.phases.length > 0;
}

/** The phase whose plan file is `file`, or null — the arbiter may pass a path that is not one. */
function phaseByFile(file: string): PhaseRuntime | null {
  if (!state) return null;
  // RESOLVED BOTH SIDES. The child is handed the path `subagents.ts` resolved (and may have recovered
  // from a mistyped one); an exact string match against that lost the phase and its confirmation.
  const want = resolve(file.trim());
  return state.phases.find((p) => resolve(p.file) === want) ?? null;
}

/**
 * A phase was worked: check it, and when it is done, re-draft the next one from what it learned.
 *
 * Returns the text to append to the `subagent` tool result — the arbiter decides what to do next from
 * that result, so a check whose answer went only to a log would change nothing about the next round.
 * Returns '' when this call had nothing to do with a tracked phase, which is the ordinary case for a
 * subagent spawned outside plan mode.
 */
export async function notePhaseWorked(planFile: string | undefined, dispatchedAt: number, signal?: AbortSignal, report = ''): Promise<string> {
  if (!state || !planFile) return '';
  const rt = phaseByFile(planFile);
  if (!rt) return '';
  rt.state = 'worked';

  /**
   * THE SUBAGENT'S CONFIRMATION FIRST. A result older than this dispatch belongs to an earlier attempt
   * at the phase, and counting it would confirm work this subagent did not do.
   */
  if (readConfirmSpec(rt.file)) {
    const result = readConfirmResult(rt.file);
    rt.confirm = result && Date.parse(result.at) >= dispatchedAt ? result : null;
    if (rt.confirm?.state !== 'passed') {
      rt.state = rt.confirm?.state === 'stuck' ? 'stuck' : 'failed';
      log('INFO', 'plan_phase_unconfirmed', { phase: String(rt.phase.id), state: rt.confirm?.state ?? 'never run' });
      const why = !rt.confirm
        ? 'the subagent ended without its confirm commands being run'
        : rt.confirm.state === 'stuck'
          ? `the subagent reported it is stuck: ${rt.confirm.reason}\n${renderFailure(rt.confirm)}`
          : rt.confirm.state === 'rejected'
            ? renderFailure(rt.confirm)
            : `a confirm command failed:\n${renderFailure(rt.confirm)}`;
      return [
        `Phase ${rt.phase.id} is NOT done — ${why}`.trim(),
        redoPhase(rt),
      ].filter(Boolean).join('\n\n');
    }
    // Its steps' checks were among the commands that just passed at the worker's door (`confirmSpecFor`).
    rt.state = 'verified';
    log('INFO', 'plan_phase_confirmed', { phase: String(rt.phase.id) });
    const wrong = rt.confirm.runs.filter((r) => r.disputed).map((r) => `\`${r.cmd}\`: ${r.disputed}`);
    const unrun = readConfirmSpec(rt.file)?.cannotRun;
    return [
      `Phase ${rt.phase.id} is done: ${rt.confirm.runs.length ? 'its commands and its code review passed' : 'its code review approved it'}.`,
      unrun ? `NOT compiled or run: ${unrun} Say so when you report.` : '',
      wrong.length ? `The review agreed that these checks were wrong:\n${wrong.join('\n')}` : '',
      await redraftNext(rt, report, dispatchedAt),
    ].filter(Boolean).join('\n\n');
  }

  const verification = await verifySteps(rt.steps, state.cwd, signal);
  rt.verification = verification;
  rt.state = verification.failed > 0 ? 'failed' : 'verified';
  log('INFO', 'plan_phase_verified', {
    phase: String(rt.phase.id), state: rt.state,
    passed: String(verification.passed), failed: String(verification.failed),
    unverified: String(verification.unverified), unchecked: String(verification.unchecked),
  });

  const lines = [renderVerification(verification)];
  if (rt.state === 'failed') {
    lines.push(`Phase ${rt.phase.id} is NOT done: "${rt.phase.goal.trim()}" is not true yet.\n${redoPhase(rt)}`);
  }
  else lines.push(await redraftNext(rt, report, dispatchedAt));
  return lines.filter(Boolean).join('\n\n');
}

/** Documents a phase wrote, read back for the next one: research that stays in a file informs nobody. */
const DOC = /\.(md|txt|rst|adoc)$/i;
const DOC_CHARS = 10_000;
const REPORT_CHARS = 6000;

function docsWritten(cwd: string, since: number): string {
  let left = DOC_CHARS;
  const out: string[] = [];
  for (const f of changedSince(cwd, since).filter((p) => DOC.test(p))) {
    if (left <= 0) break;
    const body = readFileSync(join(cwd, f), 'utf8').slice(0, left);
    left -= body.length;
    out.push(`--- ${f}\n${body.trim()}`);
  }
  return out.join('\n\n');
}

/**
 * RE-DRAFT THE NEXT PHASE FROM WHAT THIS ONE LEARNED — its steps, never its title or goal.
 *
 * WHAT WAS WRONG. Every phase was drafted before any of them ran, and only a FAILED one changed what
 * came after. Measured: phase 1 was research and did it well. It wrote down every part a feature of
 * that kind needs in that project. Phase 2 had been drafted before that, missed three of them, and its
 * worker built what the draft named.
 *
 * ONE PHASE, WHEN ITS TURN COMES. Re-drafting all later phases at a failure, as this used to, drafts
 * them against ground that is still moving. The next phase only starts once this one passed, so this is
 * the one moment where everything it will stand on is known. One model call per phase, bounded by
 * `planPhaseRedrafts`. The breakdown is not re-decided: the operator approved it, and renumbering would
 * orphan the files on disk. A draft that fails keeps the plan the phase had.
 */
async function redraftNext(done: PhaseRuntime, report: string, since: number): Promise<string> {
  if (!state || state.input.mode === 'investigate') return '';
  const docs = docsWritten(state.cwd, since);
  // The END of a report is its conclusion; a headless child prints its narration first.
  state.learned.push(progressPrompts.get('phaseLearned', {
    PHASE: `${done.phase.id} — ${done.phase.title}`,
    REPORT: report.trim().slice(-REPORT_CHARS) || '(it reported nothing)',
    DOCS: docs || '(none)',
  }));
  const next = state.phases.find((p) => p.phase.id > done.phase.id && p.state === 'pending' && p.steps.length > 0);
  if (!next || state.redraftsSpent >= getConfig('planPhaseRedrafts', 6)) return '';
  state.redraftsSpent++;

  let drafted;
  try {
    drafted = await buildActionablePlan({
      ...state.input,
      phase: next.phase,
      findings: [...state.input.findings, ...state.learned, progressPrompts.get('phaseDraft', {
        // THE OLD DRAFT CARRIES THIS PHASE'S OWN EXPLORATION, which is kept nowhere else.
        DRAFT: readFileSync(next.file, 'utf8').trim(),
      })],
    });
  } catch (err) {
    log('WARN', 'plan_redraft_failed', { phase: String(next.phase.id), error: err instanceof Error ? err.message : String(err) });
    return '';
  }
  if (!drafted) return '';
  try {
    writeFileSync(next.file, [
      `<!-- Phase ${next.phase.id}: ${next.phase.title} -->`,
      `<!-- Index: ${state.planPath} -->`,
      `<!-- RE-DRAFTED after phase ${done.phase.id}, from what it found and built. -->`,
      '',
      `# Phase ${next.phase.id} — ${next.phase.title}`,
      '',
      `**Done when:** ${next.phase.goal.trim()}`,
      '',
      drafted.markdown.trim(),
      '',
    ].join('\n'));
    writeConfirmSpec(next.file, confirmSpecFor(drafted, state.cwd, state.input.request));
  } catch (err) {
    log('WARN', 'plan_redraft_write_failed', { file: next.file, error: err instanceof Error ? err.message : String(err) });
    return '';
  }
  next.steps = drafted.steps;
  next.replanned = true;
  log('INFO', 'plan_redraft', { after: String(done.phase.id), phase: String(next.phase.id), steps: String(drafted.steps.length) });
  return `Phase ${next.phase.id} was re-drafted from what phase ${done.phase.id} found and built. Its file is the same path: `
    + `${next.file}`;
}

/**
 * What the review of the whole feature needs, or null when none is due: no plan, a question, a phase
 * still open, or a review that already approved this work or spent its rounds. See `reviewWhole`.
 */
export function wholeReviewDue(summary: string): WholeReviewInput | null {
  if (!state || state.phases.length === 0 || state.wholeReviewClosed) return null;
  if (state.input.mode === 'investigate' || unconfirmedPhases().length > 0) return null;
  return {
    request: state.input.request,
    cwd: state.cwd,
    planPath: state.planPath,
    phaseFiles: state.phases.map((p) => p.file).filter((f) => f !== state!.planPath),
    startedAt: state.startedAt,
    summary,
    unrun: state.phases.map((p) => readConfirmSpec(p.file)?.cannotRun ?? '').filter(Boolean),
  };
}

/** Count one whole-feature review. Returns how many may still follow; 0 closes the door. */
export function noteWholeReview(approved: boolean): number {
  if (!state) return 0;
  state.wholeReviews++;
  const left = approved ? 0 : Math.max(0, getConfig('planWholeReviewMax', 2) - state.wholeReviews);
  state.wholeReviewClosed = left === 0;
  return left;
}

/**
 * Phases that may not be called done: never dispatched, or dispatched without a passing confirmation.
 * A phase with no confirm spec (an investigation, a plan drafted before `confirm`) is done once worked.
 */
export function unconfirmedPhases(): PhaseRuntime[] {
  if (!state) return [];
  return state.phases.filter((p) => p.steps.length > 0 && (
    p.state === 'pending' || (readConfirmSpec(p.file) !== null && p.confirm?.state !== 'passed')));
}

/** Anything still unverified, checked once before the turn ends. Returns '' when there is nothing to say. */
export async function finishPlanProgress(signal?: AbortSignal): Promise<string> {
  if (!state) return '';
  // THE ARBITER MAY NEVER HAVE USED `subagent`. `planContext.txt` tells it to work the phases itself
  // when the tool is not among its own, and a turn that took that path would otherwise end with every
  // check unrun — the exact hole this module exists to close, left open by its own primary seam.
  const unchecked = state.phases.filter((p) => p.verification === null && p.confirm?.state !== 'passed' && p.steps.length > 0);
  if (unchecked.length === 0) return '';
  const lines: string[] = [];
  for (const rt of unchecked) {
    const verification = await verifySteps(rt.steps, state.cwd, signal);
    rt.verification = verification;
    rt.state = verification.failed > 0 ? 'failed' : 'verified';
    if (verification.results.length === 0) continue;
    lines.push(`Phase ${rt.phase.id} — ${rt.phase.title}\n${renderVerification(verification)}`);
  }
  if (lines.length) log('INFO', 'plan_progress_final', { phases: String(lines.length) });
  return lines.join('\n\n');
}

/**
 * The live block for the turn's volatile context — where the job IS, as facts rather than as the
 * model's recollection of its own rounds.
 *
 * Empty until something has actually happened, because a block that says "3 phases, all pending" is
 * the index the plan block already carries, restated one screen lower. Position is load-bearing and
 * the budget is attention: this earns its characters only once it can report something the plan
 * document cannot.
 */
export function planProgressBlock(): string {
  if (!state || state.phases.length === 0) return '';
  if (state.phases.every((p) => p.state === 'pending')) return '';
  const glyph = { pending: '·', worked: '▸', verified: '✓', failed: '✗', stuck: '⊘' } as const;
  const rows = state.phases.map((p) => {
    const v = p.verification;
    const checks = v && v.results.length
      ? ` — checks: ${v.passed} passed, ${v.failed} failed, ${v.unverified} unverified`
      : '';
    return `${glyph[p.state]} phase ${p.phase.id} ${p.phase.title} — ${p.state}${checks}${p.replanned ? ' (re-drafted)' : ''}`;
  });
  const next = state.phases.find((p) => p.state === 'pending' || p.state === 'failed' || p.state === 'stuck');
  return progressPrompts.get('progressContext', {
    ROWS: rows.join('\n'),
    NEXT: next
      ? next.state === 'failed' || next.state === 'stuck'
        ? `Phase ${next.phase.id} ${next.state === 'stuck' ? 'is STUCK' : 'FAILED its checks'} and is not done. ${redoPhase(next)}`
        : `Next: phase ${next.phase.id} — ${next.phase.title}. Its plan is ${next.file}.`
      : 'Every phase has been worked and checked.',
  });
}
