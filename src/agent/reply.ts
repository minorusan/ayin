/**
 * The model replied WITHOUT a tool call. Is that the answer, or did it stop mid-work? The nudges that
 * decide it live here; an accepted answer goes on to `finalize.ts`.
 */

import { renderToolResult, activeContextTokens } from '../llm/manager.js';
import { pushMessage } from '../summary.js';
import { addMessage, HEADLESS } from '../ui.js';
import { inTask } from '../modes.js';
import { log } from '../log.js';
import { IDLE_CALL, noteCall } from '../lost.js';
import { looksLikeDeferral } from '../deferral.js';
import { announcesNextAction, endsDangling, endsOnPromise, promisesTheReportItself, reportsRatherThanPromises, stoppedShort } from '../announced.js';
import { attemptsSummary, claimsAnEditThatDoesNotExist, editAttempts } from '../edit-truth.js';
import { recordRaw, recordAnswer } from '../session-record.js';
// The FULL record (opt-in, unclipped) runs alongside the clipped operating record above — see
// transcript.ts for why both exist. Every call here is a no-op unless /transcribe is on.
import { transcribeAnswer } from '../transcript.js';
import { getPrompt } from '../prompts.js';
import { gateAdoption, nextBrief, implementedCount, stopAwaitingOperator } from '../entangle/index.js';
import { turnRequestKind } from '../plan/index.js';
import { st } from './state.js';
import { finalizeAnswer } from './finalize.js';
import { answerNoCall } from './no-call.js';
import { callLedger, SHEET_SHARE, VERIFY_TURNS_MAX, renderLedgerMenu } from './ledger.js';
import { treeChangedFiles } from './tree.js';
import { Flow, RoundCtx, TurnState, askForLastWord, MAX_STALLED_NUDGES, REPORT_NUDGE_MAX } from './turn-state.js';
import { CONSERVATIVE_CONTEXT, pushToWindow } from './window.js';
import { rulesReviewDue, askRulesReview } from './rules-review.js';

/** A reply that stands as the answer, in every record of the session: `/resume` rebuilds from these. */
export function recordReply(text: string): void {
  recordAnswer(text);
  transcribeAnswer(text);
  pushToWindow('assistant', text);
  pushMessage('assistant', text);
}

export async function handleTextReply(turn: TurnState, c: RoundCtx): Promise<Flow> {
  const { userInput, maxRounds, response, parsed } = c;
  const round = turn.round;
  /**
   * IN CHAT A REPLY IS THE ANSWER (`modes.ts#inTask`). Every classifier below asks "is this prose a
   * dodge?" — right for a task, wrong for a conversation, where "yes, reboot" is the whole answer and
   * pushing it back is what made ayin impossible to talk to. Shown as is; the turn ends.
   */
  if (!inTask()) {
    recordReply(response);
    log('INFO', 'chat_reply', { round: String(round), toolsRun: String(turn.toolsRunThisTurn) });
    return finalizeAnswer(turn, c);
  }
  // Did this turn actually DO anything? A turn that ran a tool has produced something the operator
  // did not have; its closing "you should also check X" is a caveat, not a dodge.
  const touchedAnythingThisTurn = (): boolean => turn.toolsRunThisTurn > 0;

  /**
   * ON A TURN WHOSE DELIVERABLE IS PROSE, PROSE IS NOT A FAILURE TO ACT.
   *
   * The discard below asks "did a tool run?" and reads yes as "you are mid-work, narrating is not
   * working". That proxy is right for a build and wrong for a question — and the questions are
   * exactly the turns that run tools first and then have nothing left to do but answer. Measured on a
   * real session: asked to explore this project and say how the tooling felt, the model spent 38 tool
   * calls, wrote its report, and the loop threw it away THREE TIMES with "no tool call while working
   * — round discarded". The feedback that had been asked for only escaped twenty minutes later,
   * through `finish()`.
   *
   * THE RELAXATION IS NOT "ACCEPT ANY PROSE". The rule it loosens was earned: six of six empty-patch
   * runs ended on a narrated intention, and that failure mode does not disappear because the request
   * was a question — an investigation can just as easily stop at "let me now check the prefab". So
   * the two detectors that already know the difference decide it, and they are asked about the TEXT
   * with `didWork: false` on purpose: their `didWork` escape hatch exists because this discard used
   * to own the tools-ran case, and here that case is precisely what is being classified.
   *
   *   a promise as the last sentence  → `announcedWithoutActing` → still discarded
   *   a direction with no anchor      → `looksLikeDeferral`      → still discarded
   *   anything else                   → a report. It is the answer, and it is shown.
   *
   * NULL IS "NOBODY CLASSIFIED THIS", NOT "THIS IS A BUILD".
   *
   * `turnRequestKind()` is null whenever triage did not run — which is every turn plan mode skips, and
   * since plan mode went back to opt-in that is very nearly every turn there is. Reading null as
   * not-answering made `replyIsTheAnswer` permanently false, so a model that ran its tools and then
   * wrote the answer had that answer DISCARDED, rebuilt from identical history, and discarded again
   * until `agent_lost` fired on three refusals.
   *
   * Measured on one session, twice in half an hour: two reads, three replies thrown away in under
   * twenty seconds (rounds 1-3, outputs of 44, 41 and 87 characters), `agent_lost: "3 calls in a row
   * were refused", tool: "reply"`, and the turn abandoned with the answer never shown. The model had
   * done the work correctly both times.
   *
   * Only `build` is strict now. That is the turn the discard was written for — where prose after tool
   * calls really is a narrated intention instead of an edit — and the protection there is unchanged.
   * Everywhere else the reply still has to be a REPORT rather than a promise: `reportsRatherThanPromises`
   * is unchanged and still discards "now let me check X".
   *
   * Headless is unchanged either way: prose is never an exit there, and this only decides whether the
   * reply is SEEN on its way back round to `finish()`.
   */
  // Triage when it ran; otherwise what the message asked for (`turn-kind.ts`). Null still means answer.
  const answeringTurn = (): boolean => (turnRequestKind() ?? turn.kindGuess) !== 'build';
  /**
   * A reply that ENDS on a promise ("…Let me also check indexDay before writing the tool.") or on a
   * dangling colon is mid-work, whatever triage said. Measured three ways on one task (dense qwen): an
   * anchor before the promise ("The dream.ts file looks good. Now I need to register it…"), a bare
   * "First, the tool file:", and a 600-character plan ending "Let me also check how indexDay works…" —
   * each ended the turn.
   *
   * Not the answer WHILE A NUDGE IS AVAILABLE (a tool has run since the last one). Once it is spent
   * with no progress the reply is accepted as before, so a false positive costs one round, never a
   * discard loop — and the nudge itself says "if you already have the answer, give it now".
   */
  const nudgeAvailable = (): boolean => turn.toolsRunThisTurn > turn.toolsAtNarrationNudge;
  const looksUnfinished = (text: string): boolean => endsDangling(text) || endsOnPromise(text);
  const replyIsTheAnswer = (text: string): boolean =>
    answeringTurn() && reportsRatherThanPromises(text) && !(nudgeAvailable() && looksUnfinished(text));

  // ── IS THIS AN ANSWER, OR IS IT MID-WORK? ──────────────────────────
  //
  // The loop used to answer that by asking whether a tool was called, which cannot tell "here is my
  // finished report" from "here is my plan for the remaining six types". Measured: a 9-type assembly
  // returned 3 types and a to-do list at round 16 of 1000, and the operator got a to-do list where a
  // result should have been. No amount of asking the model to keep going fixes it — the model's turn
  // WAS useful, it just was not final.
  //
  // So the model declares its own intent with one character: a finished reply starts with `$`. A
  // mid-work turn carries tool calls and no marker. Neither → it is mid-thought, and it is asked to
  // continue. The marker is stripped before anyone sees it.
  //
  // Why this works where "please continue" does not: compliance is MECHANICALLY CHECKABLE. The
  // harness does not hope the convention is followed, it detects the absence and reacts — and the
  // reaction re-states the rule, so drifting out of the convention is self-correcting. The default is
  // also the safe one: forgetting the marker costs one round, while the failure it replaces cost six
  // unwritten files.
  /**
   * A MID-WORK REPLY DOES NOT END THE TURN, AND IT DOES NOT GET ANSWERED EITHER.
   *
   * Termination used to be inferred from the ABSENCE of a tool call, patched by a convention: a
   * finished reply starts with `$`. Both failed the same way. Absence cannot tell "I am done" from
   * "I was describing what I am about to do", and the marker asked a model to obey a formatting rule
   * it is free to ignore — enforcement then gave up after two unmarked replies BY DESIGN, withdrawing
   * the protection from exactly the models too weak to follow it, with a cap of ONE nudge per turn.
   *
   * Measured across a suite of real repository issues: every empty-patch run, six of six, ended on a narrated
   * intention. "Let me confirm the exact mechanism with a minimal reproduction before fixing."
   *
   * WHY NOT ARGUE WITH IT. The first attempt at this replied to the model — a two-branch message
   * explaining finish() and asking whether it was done. That is a prompt, it costs context every
   * time it fires, it invites the model to answer IN PROSE (the exact failure), and it teaches the
   * turn that narrating produces a conversation. The turn is not a conversation.
   *
   * So the round is DISCARDED. The reply is recorded for the transcript and nothing is pushed to the
   * window: no assistant message, no reminder. The next round therefore rebuilds from the same
   * history that produced the failed step, and the model simply takes that step again. A failed
   * round leaves no trace to reason about, which is the point — there is nothing to negotiate with.
   *
   * UNCAPPED ON PURPOSE: the turn ends when finish() is called, and nothing else ends it. A cap here
   * would be the old bug wearing a new number — a ceiling on how stubborn a model may be is exactly
   * what let a narrating one stop, and any value chosen for it is a guess. The wall clock is the real
   * backstop and it is honest about being one.
   *
   * A deterministic model handed identical context may well produce the identical reply. The prompt
   * is not byte-identical between rounds — the session block carries the round number — so a retry
   * CAN diverge, but it is not guaranteed to. That is why every discard is logged with its running
   * count, and the count rides to the end of the turn: how often this fires, and whether retrying
   * ever breaks the loop, is a measurement rather than an assumption.
   */
  /**
   * A PROMISE TO WRITE THE REPORT IS ANSWERED, NOT DISCARDED.
   *
   * The discard below is right about narrated intentions and wrong about this one: on a turn whose
   * deliverable is prose, "let me write the report" promises the DELIVERABLE, and a silent discard
   * rebuilds identical context and gets the identical sentence. Measured — twenty-two tool calls,
   * then rounds 12, 13 and 14 were all "let me write the report", each worded slightly differently
   * so the identical-refusal clap never tripped, and the turn span until the operator typed
   * "go on" seventy-five minutes later.
   *
   * Pushing a message is what breaks it: the next round is built from different history, which is
   * the only thing that can change a temperature-zero answer. Bounded hard, and after the bound the
   * ordinary discard resumes — a nudge that can repeat is the loop it replaced.
   */
  /**
   * HEADLESS ASKS NONE OF THE PROSE QUESTIONS BELOW. Nobody reads a reply there and only `finish`
   * ends the turn, so whether the text promises, defers or claims makes no difference to what happens
   * next: it is answered by the one no-call note either way. Classifying it first cost a nudge with
   * its own wording per classifier, and for one of them a model call.
   */
  if (!HEADLESS && answeringTurn() && turn.reportNudges < REPORT_NUDGE_MAX && promisesTheReportItself(parsed.text ?? response)) {
    turn.reportNudges++;
    recordRaw(round, 'promised the report instead of writing it', response);
    log('INFO', 'report_promise_nudged', { round: String(round), attempt: String(turn.reportNudges) });
    pushToWindow('assistant', parsed.text ?? response);
    pushToWindow('user', renderToolResult(getPrompt('reportPromiseNudge')));
    return 'continue';
  }

  if (!turn.verifyAsked && !turn.replyStands && turn.verifyTurns < VERIFY_TURNS_MAX && callLedger.some((c) => c.file)
      && touchedAnythingThisTurn() && !stopAwaitingOperator() && !replyIsTheAnswer(parsed.text ?? response)) {
    turn.verifyAsked = true;
    turn.verifyTurns++;
    recordRaw(round, 'no tool call while working — verify turn: pick results or keep investigating', response);
    log('INFO', 'verify_turn', { round: String(round), toolsRun: String(turn.toolsRunThisTurn), nth: String(turn.verifyTurns) });
    addMessage('system', '[verify: pick the results to decide from, or keep investigating]');
    pushToWindow('assistant', parsed.text ?? response);
    pushMessage('assistant', parsed.text ?? response);
    pushToWindow('user', getPrompt('verifyTurn', {
      TASK: st.currentGoal,
      CONTEXT_TOKENS: String(activeContextTokens() || CONSERVATIVE_CONTEXT),
      BUDGET: String(Math.floor((activeContextTokens() || CONSERVATIVE_CONTEXT) * SHEET_SHARE)),
      SHEET: turn.sheetIds.length ? turn.sheetIds.join(', ') : '(nothing yet)',
      CALLS: renderLedgerMenu(),
    }));
    return 'continue';
  }

  /**
   * ON AN EDIT TURN A BARE PROMISE IS MID-WORK EVEN BEFORE ANY TOOL HAS RUN. Gated on tools alone, the
   * second "Let me make the remaining edits now." of a turn whose one announced-nudge was already spent
   * ended it — measured, the operator then typed "do the edits".
   */
  const promisedEditUnstarted = !answeringTurn() && announcesNextAction(parsed.text ?? response);

  /**
   * A NARRATED NEXT STEP IS ANSWERED, NOT DISCARDED — once per tool call made.
   *
   * The discard below rebuilds identical history, and a model whose habit is "say the step, then stop"
   * says it again. Measured (dense qwen): "Let me check the chatOnce signature…", "Let me check for an
   * archcheck…", "I need the addPhotoEntry implementation…" — three discards on a byte-identical prompt,
   * the idle clap tripped, the turn ended lost. With that reply pushed and asked again, the same model
   * made the call at once. Bounded by PROGRESS, not a count: a second narration with no tool run since
   * the last nudge falls through to the discard and the clap. Headless keeps its one no-call note.
   */
  if (!HEADLESS && touchedAnythingThisTurn() && !stopAwaitingOperator() && !replyIsTheAnswer(parsed.text ?? response)
      && nudgeAvailable()
      && (announcesNextAction(parsed.text ?? response) || looksUnfinished(parsed.text ?? response))) {
    turn.toolsAtNarrationNudge = turn.toolsRunThisTurn;
    recordRaw(round, 'narrated the next step without the call — nudged', response);
    log('INFO', 'narration_nudge', { round: String(round), toolsRun: String(turn.toolsRunThisTurn) });
    pushToWindow('assistant', parsed.text ?? response);
    pushToWindow('user', getPrompt('announcedNudge'));
    return 'continue';
  }
  if ((touchedAnythingThisTurn() || promisedEditUnstarted) && !stopAwaitingOperator() && !replyIsTheAnswer(parsed.text ?? response)) {
    turn.workingRetries++;
    // The transcript keeps it; the model's context does not. "Why did it stop there" stays
    // answerable tomorrow without the failed round shaping the next one.
    recordRaw(round, 'no tool call while working — answered with the no-call note', response);
    log('INFO', 'working_retry', {
      attempt: String(turn.workingRetries), round: String(round), toolsRun: String(turn.toolsRunThisTurn),
    });
    /**
     * A ROUND THAT MADE NO CALL IS STILL A ROUND THAT DID NOTHING — and the clap could not see it.
     *
     * `noteCall` runs where a tool runs, so a reply with no tool call never reached the detector:
     * the window froze, the refusal streak stayed at zero, and an agent that had stopped ACTING
     * entirely registered as idle rather than stuck. Measured: 300 model calls, 90 tool calls,
     * **245 discarded rounds**, `toolsRun` pinned at 4 for the last 245 of them. Roughly nineteen
     * full-context generations a minute, producing nothing, with no mechanism able to notice.
     *
     * NOT A CAP. The comment above is right that a ceiling on stubbornness is the old bug with a
     * new number. This is the same rule already applied to every other round — did it change
     * anything — and the same remedy: a sober restart. That remedy is also the only one that can
     * break this particular loop, because the loop is DETERMINISM. The round is discarded, so the
     * next prompt rebuilds from identical history and a temperature-zero model answers identically
     * forever. Retrying cannot diverge; replacing the context can.
     *
     * Keyed on the reply text, so three identical refusals-to-act trip the streak rule and prose
     * that merely cycles trips the window rule.
     */
    /**
     * THE ACCOUNT ARRIVES HERE, as prose with no tool call — which is exactly what was asked for.
     *
     * This branch discards a reply that carries no tool call, on the grounds that narrating is not
     * working. When the verification budget has just been spent that reasoning inverts: prose IS
     * the deliverable, and discarding it would throw away the one sentence only the agent can
     * write. Captured before the discard, and the loop ends on the next pass.
     */
    /**
     * An idle round is always a CLAP, never a nudge. A nudge is a note appended to a tool result
     * — and this branch has no tool result, because that is the whole defect. There is nothing to
     * append it to, and the round is discarded, so a note would vanish with it.
     */
    turn.lastDiscardedReply = (parsed.text ?? response ?? '').trim();
    const idleWhy = noteCall(round, IDLE_CALL, '', response.slice(0, 2000), true);
    if (idleWhy) {
      st.lostAtRound = round;
      st.lostWhy = `${idleWhy.why} (no tool call made)`;
      if (askForLastWord(turn, round)) return 'continue';
      return 'break';
    }
    // KEPT AND ANSWERED, not discarded — see `no-call.ts` for why the discard looped.
    answerNoCall(turn, parsed.text ?? response);
    return 'continue';
  }
  // A final answer that only says WHAT TO LOOK FOR is not an answer. One nudge, then accepted
  // regardless — an answer that is genuinely uncertain must be able to say so, and a guard that
  // can loop is worse than the behaviour it corrects. See src/deferral.ts.
  if (!HEADLESS && turn.deferralNudges < 1 && looksLikeDeferral(parsed.text ?? response, touchedAnythingThisTurn())) {
    turn.deferralNudges++;
    recordRaw(round, 'deferral — named what to look for, not what was found', response);
    log('INFO', 'deferral_nudge', { round: String(round) });
    pushToWindow('assistant', response);
    pushMessage('assistant', response);
    pushToWindow('user', getPrompt('deferralNudge'));
    return 'continue';
  }

  /**
   * A final answer that PROMISES the work and ends the turn. The third in this family, between the
   * deferral above (hands the work back) and the unwritten claim below (says it is already done).
   *
   * The continue-nudge cannot catch it: that fires on a MISSING `$` marker, and a promise arrives
   * WITH one — `$Сейчас перепишу файл.` is a well-formed final answer by every mechanical test. The
   * marker says "I am done" and the sentence says "I am about to", and only the prose knows.
   *
   * ONE nudge, and the tools stay attached — the missing thing is a CALL, so a tool-less recovery
   * cannot supply it. See src/announced.ts.
   */
  /**
   * A final answer that PROMISES the work and ends the turn. The third in this family, between the
   * deferral above (hands the work back) and the unwritten claim below (says it is already done).
   *
   * The continue-nudge cannot catch it: that fires on a MISSING `$` marker, and a promise arrives
   * WITH one — `$Сейчас перепишу файл.` is a well-formed final answer by every mechanical test.
   * The marker says "I am done" and the sentence says "I am about to"; only the prose knows.
   *
   * `stoppedShort` is a phrase list first and, when that is inconclusive, ONE yes/no to the model —
   * the ways a model can stop early are not enumerable, so the judgement is asked for rather than
   * enumerated. It fails safe: anything but a clear "no" means finished. See src/announced.ts.
   *
   * ONE nudge, and the tools stay attached — the missing thing is a CALL, so the tool-less recovery
   * that fixes an empty answer cannot supply it.
   */
  if (!HEADLESS && turn.announcedNudges < 1 && await stoppedShort(parsed.text ?? response, touchedAnythingThisTurn(), userInput)) {
    turn.announcedNudges++;
    recordRaw(round, 'announced an action and ended the turn', response);
    log('INFO', 'announced_nudge', { round: String(round) });
    addMessage('system', 'said it was about to act, and did not — asking for the call');
    pushToWindow('assistant', response);
    pushMessage('assistant', response);
    pushToWindow('user', getPrompt('announcedNudge'));
    return 'continue';
  }

  // A final answer that REPORTS A CHANGE nobody made. The mirror of the deferral check above and
  // the more dangerous of the two: a deferral is visibly unhelpful, while "Fixed by reordering
  // the operations in Dispose()" reads exactly like a result and is acted on. Unconditional — the
  // QA gate that would otherwise catch this is session-off by default AND declines on "nothing
  // changed this turn", which is the very condition here. See edit-truth.ts.
  // AGAINST THE TREE. The ledger is per-turn, so after a restart a real edit made by the previous
  // incarnation reads as zero — and this guard would tell a model that correctly reported its own
  // change to "apply or retract" a fix already sitting in the file.
  const writtenNow = !HEADLESS && turn.unwrittenClaimNudges < 1 ? treeChangedFiles() : null;
  // NEVER WITHOUT A TREE TO READ. Outside a repository "nothing was written" is unknowable, and
  // accusing a model of an imaginary edit is the more expensive of the two mistakes.
  if (writtenNow !== null
      && claimsAnEditThatDoesNotExist(parsed.text ?? response, writtenNow.length, turn.toolsRunThisTurn)) {
    turn.unwrittenClaimNudges++;
    recordRaw(round, 'claimed an edit with nothing written', response);
    log('WARN', 'unwritten_claim', { round: String(round), attempts: String(editAttempts().length) });
    addMessage('system', 'reported a change with nothing written — asking it to apply or retract');
    pushToWindow('assistant', response);
    pushMessage('assistant', response);
    pushToWindow('user', getPrompt('unwrittenClaim', { ATTEMPTS: attemptsSummary() }));
    return 'continue';
  }

  const response_ = response;

  // ENTANGLED: a text-only turn is not an ANSWER while the design still has unimplemented types.
  //
  // Measured on the first trial: a 9-type assembly returned 3 types and a to-do list at round 16 of
  // 1000. The model wrote what it would do next, emitted no tool call, and the loop read that as the
  // final answer — "here is my plan" is indistinguishable from "here is my result" to a check that
  // only asks whether a tool was called. This is the behaviour that makes an operator micromanage a
  // multi-file task like a junior, and it is not fixable by asking the model to keep going.
  //
  // A bound design supplies the completion criterion the loop never had: done is not "it stopped
  // talking", it is "every designed type exists". So the adoption gap is fed back and the turn
  // continues. Capped, because a model that cannot make progress must not spin: after
  // MAX_ADOPTION_NUDGES the turn ends honestly with the gap named in the handoff.
  {
    // A GATE STOP OUTRANKS THE COMPLETION CRITERION. The stop told the model to report the gap and
    // wait; nudging it to "take a step now" on the same turn destroys the report — measured, three
    // nudges in a row after one stop and no report ever delivered.
    const gaps = stopAwaitingOperator() ? [] : gateAdoption();
    const done = implementedCount();
    // A file landed since the last nudge, so the loop is advancing rather than spinning: the stall
    // budget is spent only on turns that achieved nothing.
    if (done > turn.lastImplemented) { turn.adoptionNudges = 0; turn.lastImplemented = done; }
    if (gaps.length > 0 && turn.adoptionNudges < MAX_STALLED_NUDGES) {
      turn.adoptionNudges++;
      addMessage('system', `entangled: ${gaps.length} designed type(s) still unimplemented — continuing`);
      log('INFO', 'entangle_adoption_nudge', { remaining: String(gaps.length), nudge: String(turn.adoptionNudges) });
      pushToWindow('assistant', response_);
      pushMessage('assistant', response_);
      // ONE type, with its intent, inline. Listing all of them was measured to be worse than useless:
      // a nine-type task was handed 23 names, most from assemblies it had never been asked to touch,
      // and it responded by trying to switch the gate off. A wall is not a next step.
      pushToWindow('user',
        `NOT DONE. ${gaps.length} designed type(s) do not exist yet. That is the definition of finished `
        + `here — not your own judgement of it. Take exactly one step now, on this:\n\n${nextBrief() ?? ''}`);
      return 'continue';
    }
  }
  // THE RULES REVIEW, before the report goes out — see rules-review.ts.
  if (rulesReviewDue(turn)) {
    pushToWindow('assistant', response_);
    askRulesReview(turn, round, 'reply', response_);
    return 'continue';
  }
  recordAnswer(response_);
  transcribeAnswer(response_);
  // Headless: the reply is not an answer, and `finalizeAnswer` puts it in the window with its note.
  if (!HEADLESS) pushToWindow('assistant', response_);
  pushMessage('assistant', response_);


  return finalizeAnswer(turn, c);
}
