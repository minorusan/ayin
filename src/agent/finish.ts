/**
 * THE ONE EXIT — `finish()` called and run. Before it is honoured: an empty-handed exit owes an account,
 * the skeptic pass may hold it for a proof attempt, and the diff is shown once at the door.
 */

import { writeFileSync } from 'node:fs';
import { renderToolResult } from '../llm/manager.js';
import { pushMessage } from '../summary.js';
import { addMessage, HEADLESS } from '../ui.js';
import { log } from '../log.js';
import { skepticInjection, inSkepticPass, closeSkepticPass } from '../skeptic-pass.js';
import { st } from './state.js';
import { reportPath, writeHandoff } from './endings.js';
import { treeDiff, treeChangedFiles, ayinWrote } from './tree.js';
import { getPrompt } from '../prompts.js';
import { noteWholeReview, unconfirmedPhases, wholeReviewDue } from '../plan/progress.js';
import { readConfirmSpec, recordStuck, renderFailure, runConfirm, writeResult } from '../plan/confirm.js';
import { reviewPhase, reviewWhole } from '../plan/review.js';
import { getConfig } from '../prompts.js';
import { Flow, RoundCtx, TurnState, PASS_ROUNDS_WHEN_UNBOUNDED, DIFF_REVIEW_MAX_CHARS } from './turn-state.js';
import { pushToWindow } from './window.js';
import { recordReply } from './reply.js';
import { inTask } from '../modes.js';
import { rulesReviewDue, askRulesReview } from './rules-review.js';
import { recordAnswer } from '../session-record.js';
import { transcribeAnswer } from '../transcript.js';

/** A path that names a test — a change the diff review exists to catch. */
const TEST_PATH = /(^|[\\/])(tests?|specs?|__tests__)[\\/]|[._-](test|spec)s?\.[a-z]+$/i;
/** `StatementLogicTests.cs` — case-sensitive, so `latest.ts` is not a test. */
const TEST_CLASS = /[a-z0-9]Tests?\.[A-Za-z]+$/;
const isTestPath = (p: string): boolean => TEST_PATH.test(p) || TEST_CLASS.test(p);

/**
 * The clause of the request that asks for a change, or '' when it asks for none ("why does X fail?").
 * An imperative verb, as a word: coarse on purpose — a false hit costs one round answered in one
 * sentence; a miss is the failure the hold exists for.
 */
const ACTION_VERB = /\b(fix|merge|add|create|implement|write|change|update|remove|delete|rename|make|build|install|configure|set up|recover|restore|commit|refactor|move|replace|convert|generate|migrate|patch|resolve)\b/i;
export function requestedAction(request: string): string {
  for (const clause of request.split(/(?<=[.!?\n])\s+/)) {
    if (/\?\s*$/.test(clause)) continue; // a question asks; it does not tell
    if (ACTION_VERB.test(clause)) return clause.trim().replace(/\s+/g, ' ').slice(0, 160);
  }
  return '';
}

/** Honour `finish()`, or hold it for one more round and say why. */
export async function finishTurn(turn: TurnState, c: RoundCtx, params: Record<string, string>, result: string): Promise<Flow> {
  const { maxRounds } = c;
  const round = turn.round;
  // `finish` with no task open is a reply that took the long way: shown as one, with nothing held against it.
  if (!inTask()) {
    addMessage('assistant', result);
    recordReply(result);
    log('INFO', 'agent_done', { round: String(round), reason: 'finish_in_chat' });
    return 'return';
  }
  const changedOrNull = treeChangedFiles();
  /**
   * NULL MEANS UNREADABLE, AND UNREADABLE IS NOT EMPTY.
   *
   * Every branch below asks "did this turn change anything". With no repository the honest answer
   * is "cannot say", and each branch says so in its own way rather than taking the empty one.
   */
  const treeUnreadable = changedOrNull === null;
  const changed = changedOrNull ?? [];
  /**
   * A SUBAGENT WORKING A PLAN PHASE — see `plan/confirm.ts`. It finishes when ayin has run the phase's
   * confirm commands and every one passed, or when it says it is stuck. Stuck is honoured at once and
   * skips every other door: an agent that has said "I cannot" is not asked to prove itself again.
   */
  const phaseFile = process.env.AYIN_PHASE_FILE ?? '';
  const confirmSpec = phaseFile ? readConfirmSpec(phaseFile) : null;
  const stuck = confirmSpec ? String(params.stuck ?? '').trim() : '';
  if (stuck) {
    recordStuck(phaseFile, stuck);
    log('INFO', 'phase_stuck', { round: String(round), reason: stuck.slice(0, 200) });
  }
  /**
   * THE EXIT IS GATED ON A PROOF ATTEMPT — once per turn. See `skeptic-pass.ts`.
   *
   * The judge already asks "are you done?" every few calls and it does not work: that question
   * invites yes. This asks for an observation, which is an action and either happens or does not.
   * When it opens, `finish` is NOT honoured — the loop continues with the injection in the window
   * and full tools, so the model can build, render, run, and `look` at the result.
   */
  /**
   * A TURN THAT CHANGED NOTHING STILL OWES AN ACCOUNT.
   *
   * Zero edits is a legitimate outcome — the operator's bar is "find the cause reliably", and an
   * agent that reports a cause and declines to guess has done the job. What is NOT acceptable is
   * leaving without saying anything, which is what happened six of six times: the last words were
   * an intention and the patch was empty.
   *
   * So the empty-handed exit is allowed but not silent. If `finish()` arrives with no files
   * changed and no `cause`, it is held ONCE for the account, then honoured whatever comes back —
   * this asks a question, it does not gate the door. The report is written beside the run so it
   * survives the container.
   */
  /**
   * A REQUEST TO ACT IS NOT ANSWERED BY A DIAGNOSIS.
   *
   * The no-edit account below accepts "I found it and am not fixing it" — right when the operator asked
   * what is wrong, wrong when they asked for the change. Measured on a benchmark task: "find them and
   * merge them into master" → the model found the dangling commit, wrote the exact `git merge` it would
   * run into `cause`, and finished at round 4 with nothing merged; a `cause` skipped even the account.
   * So when the request names an action and nothing changed, finish() is held ONCE with the action
   * quoted back. The next finish() is honoured whatever it says, so a request that truly cannot be
   * carried out still ends — with what blocks it.
   *
   * "Nothing changed" also covers a git operation that leaves a clean tree (a merge, a commit); the hold
   * costs that case one round, answered in one sentence.
   */
  /**
   * A PLAN IS A CHECKLIST, NOT A STORY. Measured: six phases planned, phase 1 dispatched, then finish()
   * with a handoff narrating phases 2–5 as built and verified — none was started, 20 of 44 hidden tests
   * passed. Asked of plan state, not of git: that run's /app had no repository, so every tree-based
   * door above and below was blind.
   *
   * Held EVERY time phases remain unconfirmed. It used to be honoured on the second finish() with
   * nothing dispatched between — measured: a replanned run held at round 74 with all six phases
   * pending, finished at round 79 having dispatched none. The ways out are a confirmed plan, the round
   * budget, or `finish(stuck=…)`: the parent names what it cannot do, and that ends the turn as stuck.
   */
  const open = unconfirmedPhases();
  const parentStuck = confirmSpec ? '' : String(params.stuck ?? '').trim();
  if (parentStuck && open.length > 0) {
    log('INFO', 'plan_stuck', { round: String(round), open: String(open.length), reason: parentStuck.slice(0, 200) });
  }
  if (open.length > 0 && !parentStuck) {
    log('INFO', 'plan_hold', { round: String(round), open: open.map((p) => `${p.phase.id}:${p.state}`).join(',') });
    const status = (p: (typeof open)[number]): string => p.state === 'pending'
      ? 'not started'
      : p.confirm?.state === 'stuck'
        ? `stuck — ${p.confirm.reason ?? ''}`
        : p.confirm ? 'a confirm command failed' : 'its confirm commands never ran';
    pushToWindow('user', renderToolResult(getPrompt('planHold', {
      PHASES: open.map((p) => `- phase ${p.phase.id} ${p.phase.title} (${status(p)}): ${p.file}`).join('\n'),
    })));
    pushMessage('assistant', '[tool: finish(...) — held: plan phases not confirmed]');
    return 'continue';
  }
  // A READ-ONLY AGENT (a phase reviewer, plan/review.ts) can change nothing, so the two doors that
  // demand a change or an account of why none was made would hold it for what it may not do.
  const readOnly = process.env.AYIN_READONLY === '1';
  const action = readOnly ? '' : requestedAction(st.currentGoal);
  if (!stuck && !st.actionHoldAsked && action && !treeUnreadable && changed.length === 0) {
    st.actionHoldAsked = true;
    st.noEditReportAsked = true; // one question at this door, not two
    log('INFO', 'action_hold', { round: String(round), action });
    pushToWindow('user', renderToolResult(getPrompt('actionHold', { ACTION: action })));
    return 'continue';
  }
  if (!stuck && !readOnly && !st.noEditReportAsked && !treeUnreadable && changed.length === 0 && !/\S/.test(String(params.cause ?? ''))) {
    st.noEditReportAsked = true;
    log('INFO', 'no_edit_report_requested', { round: String(round) });
    pushToWindow('user', renderToolResult(getPrompt('noEditAccount')));
    return 'continue';
  }

  if (stuck) {
    // leaving: no proof attempt is asked of an agent that has said it cannot
  } else if (!inSkepticPass()) {
    const inj = skepticInjection({
      changedFiles: changed.filter((f) => f.path).map((f) => f.path),
      provenSinceEdit: st.succeededAtRound > st.mutatedAtRound,
      isDiagnosisOnly: !treeUnreadable && changed.length === 0,
      roundsLeft: Number.isFinite(maxRounds) ? maxRounds - round : PASS_ROUNDS_WHEN_UNBOUNDED,
    });
    if (inj) {
      pushToWindow('user', inj);
      pushMessage('assistant', '[tool: finish(...) — held for verification]');
      return 'continue';
    }
  } else {
    closeSkepticPass();
  }
  /**
   * THE RULES REVIEW, AT THE OTHER DOOR. A turn can end by `finish()` as well as by a reply, and a
   * reply-only review missed every edit made after its one firing: measured, a run edited four files
   * after the review, then left through `finish` with none of them checked. Same bound, same prompt;
   * the finish is held, not refused. See rules-review.ts.
   */
  if (!stuck && rulesReviewDue(turn)) {
    pushMessage('assistant', '[tool: finish(...) — held for the rules review]');
    askRulesReview(turn, round, 'finish', String(params.summary ?? ''));
    return 'continue';
  }
  /**
   * THE DIFF, ONCE, AT THE DOOR — the last thing before the turn ends.
   *
   * A CONFIRMATION, NOT A LICENCE TO ACT. The first finish does not finish: it prints the
   * accumulated diff with a fixed checklist and increments a stage counter. The model sees the
   * complete set of changes it is about to hand over exactly once, at the only moment it is
   * certain to be paying attention — the moment it is trying to leave.
   *
   * WHY THIS AND NOT MORE SKEPTIC. The skeptic pass grants a reserve of ROUNDS and invites the
   * model to go make an observation. That is right when an edit has just landed and the question
   * is whether it works. It is wrong here, because a licence to act is what the failure mode
   * abuses: one run answered it by running one verification command 28 times. This is
   * not a licence. It is one message, it recurses never — `diffReviewShown` only ever goes true —
   * and the next `finish()` is honoured whatever the model says.
   *
   * Only when something changed. An empty-handed exit has its own account above, and showing an
   * empty diff would be a round spent proving there is nothing to look at.
   */
  /**
   * SKIPPED WHEN IT CANNOT FIND ANYTHING. Every check on the list is about a file the model has NOT
   * seen as a diff: a hunk it did not mean, a test it touched, a scratch script. When every changed
   * file was landed by `str_replace` / `write_file` this run — each one already returned to the model as
   * its own diff — and none is a test, the review is a full round (≈45 s, measured: four of four runs
   * answered it with an unchanged second finish) that can only repeat what it was shown.
   */
  const unseen = changed.filter((f) => !ayinWrote(f.path) || isTestPath(f.path));
  if (!st.diffReviewShown && changed.length > 0 && unseen.length === 0) {
    st.diffReviewShown = true;
    log('INFO', 'diff_review_skipped', { round: String(round), files: String(changed.length), why: 'every change was an edit-tool diff the model saw' });
  }
  if (!stuck && !st.diffReviewShown && changed.length > 0) {
    st.diffReviewShown = true;
    /**
     * THE DIFF MUST BE WHAT SHIPS, AND `git diff` IS NOT.
     *
     * `git diff` shows tracked modifications only. Anything the turn CREATED — a reproduction
     * script, a rendered figure, a scratch .rst — is untracked and therefore invisible to it. So
     * the model was handed a checklist saying "no scratch or reproduction script is left in the
     * tree" beside a diff in which its scratch files did not appear, and confirmed honestly
     * against what it had been shown.
     *
     * Measured over one long sweep: half the handovers carried files the author never saw —
     * most of them named like tests, which the receiving project then collects and runs, and
     * some of them images, which make a patch impossible to apply at all.
     *
     * `--intent-to-add` stages the existence of untracked files without their content, so one
     * ordinary diff covers both kinds. It touches the index only; the working tree is untouched.
     */
    const full = treeDiff() ?? '';
    const clipped = full.length > DIFF_REVIEW_MAX_CHARS
      ? `${full.slice(0, DIFF_REVIEW_MAX_CHARS)}\n… [diff clipped; ${full.length - DIFF_REVIEW_MAX_CHARS} more characters]`
      : full;
    log('INFO', 'diff_review_shown', { round: String(round), files: String(changed.length), chars: String(full.length) });
    pushToWindow('user', renderToolResult(getPrompt('diffReview', { DIFF: clipped || '(git reports no diff)' })));
    pushMessage('assistant', '[tool: finish(...) — diff shown for confirmation]');
    return 'continue';
  }
  /**
   * `.path`, BECAUSE THESE ARE RECORDS AND NOT STRINGS — and the bug was not cosmetic.
   *
   * `qaChangedFiles()` returns `ChangedFile[]`; interpolating one yields "[object Object]".
   * Measured on a real run: the model was handed "Files changed (1): - [object Object]" and
   * signed off saying "the working fix is the one currently on disk", while the produced patch was
   * ZERO BYTES. It had reverted its own edit, and the evidence line — the one thing here whose job
   * is to tell it what actually landed — confirmed a change it could not name.
   *
   * So the count alone is not evidence either: a file can be touched and end up byte-identical.
   * Say which files, and say when nothing survived in them.
   */
  /**
   * THE CONFIRM COMMANDS RUN LAST, at the door, so what they prove is the tree being handed over — a
   * door above that sent the agent back to edit would otherwise leave a stale pass on record.
   * Held every time they fail: the way out is a pass, `stuck`, or the round budget.
   */
  if (confirmSpec && !stuck) {
    const r = await runConfirm(phaseFile, confirmSpec, st.turnAbort?.signal, String(params.wrong_check ?? '').trim());
    if (r.state !== 'passed') {
      log('INFO', 'phase_confirm_hold', { round: String(round) });
      pushToWindow('user', renderToolResult(getPrompt('confirmFailed', { FAILURE: renderFailure(r) })));
      pushMessage('assistant', '[tool: finish(...) — held: a confirm command failed]');
      return 'continue';
    }
    /**
     * THEN THE CODE REVIEW — mandatory, run by ayin, for logic the commands cannot see. See
     * `plan/review.ts`. A rejection holds the finish with the findings; after `planReviewMax` of them
     * the phase ends `rejected` — not done — and the parent decides, so a reviewer that will never say
     * yes cannot hold a worker forever. Files changed since this process started are what is reviewed.
     */
    const startedAt = Date.now() - process.uptime() * 1000;
    const review = await reviewPhase(phaseFile, confirmSpec, r, startedAt, st.turnAbort?.signal);
    st.phaseReviews++;
    const max = getConfig('planReviewMax', 3);
    if (review.verdict === 'reject') {
      writeResult(phaseFile, { ...r, state: 'rejected', review: { ...review, reviews: st.phaseReviews } });
      if (st.phaseReviews < max) {
        log('INFO', 'phase_review_hold', { round: String(round), review: String(st.phaseReviews), of: String(max) });
        pushToWindow('user', renderToolResult(getPrompt('reviewRejected', {
          FINDINGS: review.findings, LEFT: String(max - st.phaseReviews),
        })));
        pushMessage('assistant', '[tool: finish(...) — held: code review rejected the phase]');
        return 'continue';
      }
      log('INFO', 'phase_review_final_reject', { round: String(round), reviews: String(st.phaseReviews) });
    } else {
      writeResult(phaseFile, { ...r, review: { ...review, reviews: st.phaseReviews } });
    }
  }
  /**
   * THE WHOLE FEATURE, AT THE PARENT'S DOOR, once every phase is done — see `reviewWhole`. A rejection
   * holds the finish; when the rounds are spent the turn ends and the operator reads what is still open,
   * because a report that leaves it out is the failure this exists for.
   */
  let stillOpen = '';
  const whole = parentStuck || stuck ? null : wholeReviewDue(result);
  if (whole) {
    const review = await reviewWhole(whole, st.turnAbort?.signal);
    const left = noteWholeReview(review.verdict === 'approve');
    if (review.verdict === 'reject') {
      log('INFO', 'whole_review_reject', { round: String(round), left: String(left) });
      if (left > 0) {
        pushToWindow('user', renderToolResult(getPrompt('wholeRejected', { FINDINGS: review.findings, LEFT: String(left) })));
        pushMessage('assistant', '[tool: finish(...) — held: the review of the whole feature rejected it]');
        return 'continue';
      }
      stillOpen = `\n\nStill open, from the last review of the whole feature:\n${review.findings}`;
    }
  }
  // Written beside the run, because the container is thrown away and the transcript is not indexed.
  if (!treeUnreadable && changed.length === 0) {
    try {
      const body = `# ayin — no edits made\n\nround ${round}\n\n## What the model reported\n\n${result}\n\n`
        + `## Cause given\n\n${String(params.cause ?? '(none)')}\n`;
      writeFileSync(reportPath('ayin-no-edit-report.md'), body);
      log('INFO', 'no_edit_report_written', { round: String(round) });
    } catch (err) {
      log('WARN', 'no_edit_report_failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }
  const named = changed.filter((f) => f.path);
  // A person who watched needs the list when there is one, not a note that there is none.
  const evidence = !named.length && !HEADLESS ? '' : named.length
    ? `\n\nFiles changed (${named.length}):\n${named.map((f) => `  - ${f.path}${f.exists ? '' : ' (deleted)'}`).join('\n')}`
    : treeUnreadable
      // Saying "no files were changed" here, with no repository to read, is the lie this whole
      // distinction exists to prevent.
      ? '\n\n(This directory is not a git repository, so what changed could not be read.)'
      : '\n\nNo files were changed.';
  const composed = `${result}${stillOpen}${evidence}`;
  addMessage('assistant', composed);
  /**
   * THE ANSWER IS RECORDED AT THIS DOOR TOO. Only the reply exit called `recordAnswer`, so a turn that
   * ended in `finish()` left a session record of prompts and tool calls with no answer — and `/resume`
   * rebuilds the conversation from prompts + answers. Measured: two prompts, 55 tool calls, zero
   * answers; after a reboot the resumed model saw the user ask twice and nothing it had done.
   */
  recordAnswer(composed);
  transcribeAnswer(composed);
  pushMessage('assistant', composed);
  await writeHandoff('finish', st.currentGoal, round, maxRounds);
  log('INFO', 'agent_done', { round: String(round), reason: 'finish',
    files: String(changed.length), toolsRun: String(turn.toolsRunThisTurn), discards: String(turn.workingRetries) });
  return 'return';
}
