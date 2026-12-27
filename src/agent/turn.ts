/**
 * One turn of the agent loop.
 */

import { userMessageStamp } from './clock.js';
import { trace, type Trace } from '../trace.js';
import { withTransientRetry } from '../llm/transient.js';
import { pendingCorpusStats } from '../indulge/inject.js';
import { execSync, execFileSync } from 'node:child_process';
import { llmChat, parseToolCalls, replyTruncated, unexecutedCallText, renderToolResult, activeModelId, modelResolution, refreshActiveModel } from '../llm/manager.js';
import { getAllTools } from '../tools.js';
import { pushMessage } from '../summary.js';
import { getTaskSpec } from '../goal.js';
import { hasClearPicture, PICTURE_REQUEST, briefIsUsable } from '../clear-picture.js';
// A CHILD MUST NOT HAND OVER. It is already the fresh context this mechanism creates, and at depth
// >= 1 `subagent` is not registered at all — so a handover there would ask for a process that cannot
// exist, and the recursion rule would be enforced by a failure instead of by a check.
import { subagentsAllowed } from '../subagents.js';
import { addMessage, setAgentStatus, setStatus, showAlert, HEADLESS } from '../ui.js';
import { log } from '../log.js';
import { parseIds, renderFullView } from '../tools/defs/full_view.js';
import { resetFileViews } from '../file-view.js';
import { skepticInjection, inSkepticPass, resetSkepticPass, beginVerifyTurn, tickSkepticPass, verifyAttempts, verifyBudgetSpent } from '../skeptic-pass.js';
import { resetOutputEchoes } from '../tool-guard.js';
import { ACCOUNT_REQUEST, IDLE_CALL, beginLostTurn, noteCall } from '../lost.js';
import { beginEditTurn } from '../edit-truth.js';
import { recordPrompt } from '../session-record.js';
// The FULL record (opt-in, unclipped) runs alongside the clipped operating record above — see
// transcript.ts for why both exist. Every call here is a no-op unless /transcribe is on.
import { transcribePrompt, transcribeResponse } from '../transcript.js';
import { getPrompt } from '../prompts.js';
import { beginTurnJournal, endTurnJournal, saveTurnProgress } from './journal.js';
import { prewarmSubagents, resetSubagents } from '../subagents.js';
import { resetRuns } from '../runs.js';
import { notePostmortemContext } from '../postmortem.js';
import { qaBeginTurn } from '../qa/index.js';
import { loadTools } from '../tools.js';
import { clearActivity } from '../activity.js';
import { planContextBlock, resolvePlanApproval, runPlan, turnRequestKind } from '../plan/index.js';
import { beginTurnMode, currentTaskGoal, startTask } from '../modes.js';
import { setLlmPurpose } from '../timing.js';
import { st, conversationWindow } from './state.js';
import { installRunTicker, drainQueuedMessages, handleInterrupt } from './control.js';
import { dispatchToolCall, paramPreviewOf } from './dispatch.js';
import { afterLoop } from './endings.js';
import { resetCounters } from './facts.js';
import { resetCallLedger, SHEET_SHARE } from './ledger.js';
import { buildMessages, markTurnPrompt } from './prompt.js';
import { handleTextReply, recordReply } from './reply.js';
import { extractCTA, detectProjectExpertise, getMaxRounds, triggerSync, runResearch } from './task.js';
import { treeChangedFiles } from './tree.js';
import { newTurnState, askForLastWord } from './turn-state.js';
import { guessTurnKind } from './turn-kind.js';
import { pushToWindow } from './window.js';




export async function runAgentTurn(rawInput: string): Promise<void> {
  // The journal is removed on EVERY exit the process survives; only a kill leaves it behind, and that
  // is exactly the turn a restart should pick up. See `journal.ts`.
  try {
    await runTurn(rawInput);
  } finally {
    // A round left by return/break is closed here; the loop closes the ones it moves past.
    openRound?.release();
    openRound = null;
    endTurnJournal();
  }
}

/** The round in progress, as a trace node (`trace.ts`): model and tool calls of the round nest under it. */
let openRound: Trace | null = null;

async function runTurn(rawInput: string): Promise<void> {
  /**
   * A PLAN WAITING FOR AN ANSWER IS ANSWERED FIRST, BEFORE THE TURN EXISTS.
   *
   * `go` does not mean "work on the word go" — it means "work the request the plan was written for",
   * so the input is substituted here, ahead of `currentGoal`, the CTA extraction, the transcript and
   * the conversation window. Doing it later would leave every one of those describing the
   * acknowledgement instead of the job. `resolvePlanApproval` is a no-op (and costs a file check)
   * when nothing is pending, which is every ordinary turn.
   */
  const gate = resolvePlanApproval(rawInput);
  const userInput = gate.input;
  if (gate.notice) addMessage('system', gate.notice);
  // The answer did not parse and the plan is still waiting. Nothing to run, nothing to plan — the
  // question has been asked back and the next message answers it.
  if (gate.stop) return;
  const turn = newTurnState();
  // CHAT OR TASK (`modes.ts#inTask`): every TUI turn starts as chat unless `/task` forced it.
  if (beginTurnMode(userInput)) {
    addMessage('system', `▶ task: ${currentTaskGoal()}`);
    log('INFO', 'task_started', { round: '0', by: 'operator', goal: userInput.slice(0, 200) });
  }
  turn.kindGuess = guessTurnKind(userInput);
  log('INFO', 'turn_kind', { triage: turnRequestKind() ?? 'none', guess: turn.kindGuess ?? 'none' });

  resetCallLedger();
  resetFileViews();
  resetOutputEchoes();
  beginLostTurn();
  resetSkepticPass();
  st.noEditReportAsked = false;
  st.actionHoldAsked = false;
  st.phaseReviews = 0;
  st.diffReviewShown = false;
  st.verificationExhausted = false;
  st.verificationAccount = '';
  /**
   * A turn that STARTS with a change already in the tree is a turn spent confirming, not finding.
   *
   * ASKED OF GIT, NOT OF THE QA LAYER. `qaChangedFiles()` is tool-tracked writes ∪ git-dirty, and its
   * baseline is established by `qaBeginTurn()` — which runs LATER in this same function. Called from
   * here it answered "nothing changed" on a tree that plainly had a modified file, so the budget never
   * counted a single turn and could not fire. Measured: three restarts with a modified file plainly
   * listed by `git status` and the counter still at zero.
   *
   * `git diff --quiet` exits 1 when the tree is dirty. It depends on no harness state and cannot be
   * read before it is ready.
   */
  let treeDirty = false;
  try {
    execSync('git diff --quiet', { cwd: process.cwd(), stdio: 'ignore' });
  } catch {
    treeDirty = true;   // non-zero exit — there are unstaged changes
  }
  beginVerifyTurn(treeDirty);
  st.mutatedAtRound = -1;
  st.succeededAtRound = -1;
  resetSubagents();
  /**
   * THE TURN'S SIGNAL. Every run is chained to it, so cancelling the turn cancels its tools — and
   * cancelling ONE tool leaves the turn alone, which is the half ayin never had.
   */
  st.turnAbort = new AbortController();
  resetRuns();
  installRunTicker();
  // THE PROMPT IS SHAPED BY THE MODEL — its dialect, its window, who declares the tools — so the model is
  // known before the first prompt is built. A message that arrived while a session was still starting got a
  // prompt for the fallback model: tools as text to a model that takes them natively, answered with a
  // mangled call printed as prose.
  if (!modelResolution().resolved) await refreshActiveModel();
  // Discovery, once. Idempotent, so every entry point can insist rather than assume.
  await loadTools();
  st.currentGoal = userInput;
  // So a note left by a kill says what this run was for, not only where it stopped.
  notePostmortemContext({ goal: userInput.replace(/\s+/g, ' ').slice(0, 300) });
  recordPrompt(userInput); // consolidated per-session record (prompts + tools + answers)
  transcribePrompt(userInput); // full transcript (no-op unless /transcribe)
  // A turn restored from its journal already holds this request and everything done for it: asking
  // again would put the question after its own answers.
  const continuing = st.resumedGoal !== '' && st.resumedGoal === userInput && conversationWindow.length > 0;
  st.resumedGoal = '';
  if (!continuing) { pushToWindow('user', `${userMessageStamp()}\n${userInput}`); markTurnPrompt(); }
  beginTurnJournal(userInput);
  pushMessage('user', userInput);
  st.interrupted = false;
  st.immediateCancel = false;
  st.nudgeForQueuedMessage = false;
  resetCounters();
  // QA gate: snapshot what was already dirty BEFORE this turn touches anything, so pre-existing
  // uncommitted work is never reviewed as if this turn produced it.
  qaBeginTurn();
  // The edit ledger shares the QA gate's turn boundary but NOT its enable check: the fabrication
  // guard it feeds is unconditional, and QA is session-off by default. See edit-truth.ts.
  beginEditTurn();
  // No gate label may outlive the turn it described — a status bar still claiming `▣ QA 2/3` after
  // the answer landed is worse than no indicator at all.
  clearActivity();

  // Detect project expertise once
  if (!st.projectExpertise) {
    st.projectExpertise = detectProjectExpertise(process.cwd());
    if (st.projectExpertise) {
      log('INFO', 'project_detected', { expertise: st.projectExpertise });
    }
  }

  // Extract CTA — what deliverable does the user expect?
  st.ctaDelivered = false;
  st.ctaTarget = extractCTA(userInput);
  if (st.ctaTarget) log('INFO', 'cta_extracted', { target: st.ctaTarget });

  // Plan mode (deterministic size trigger + one triage call) — a big cross-feature request gets a
  // written plan BEFORE any work starts, and the plan goes into this turn's context.
  st.planContext = '';
  const plan = await runPlan(userInput, getTaskSpec());
  /**
   * THE PLAN IS WAITING ON THE OPERATOR, SO THE TURN IS OVER.
   *
   * Nothing outside `.ayin/` has been touched — the scaffold is deferred and no round has run — and
   * the document is on disk with the question printed above. Their next message is the answer, and
   * `resolvePlanApproval` at the top of this function reads it. Returning is the whole mechanism:
   * there is no modal, no second input loop, and nothing to restore if the process dies here.
   */
  if (plan?.kind === 'awaiting') return;
  if (plan) {
    st.planContext = planContextBlock(plan);
    // A written plan is a task: its phases end in confirm commands, review and finish().
    if (currentTaskGoal() === null) {
      startTask(userInput);
      log('INFO', 'task_started', { round: '0', by: 'plan', goal: userInput.slice(0, 200) });
    }
  }

  // Auto-research grounding (deterministic trigger) — web search BEFORE the base call, pre-prompted.
  await runResearch(userInput);

  const maxRounds = getMaxRounds();
  // THE SKEPTIC PASS RUNS PAST THE ROUND CAP, on purpose and only while it is open.
  //
  // The cap bounds INVESTIGATION. The pass is verification of work already done, it is granted once per
  // turn, and it expires on its own budget (`tickSkepticPass`), so this cannot become an escape hatch
  // from the cap — it is a fixed, bounded extension that exists only after the model has said it is done.
  roundLoop: for (turn.round = 0; turn.round < maxRounds || inSkepticPass(); turn.round++) {
    const round = turn.round;
    openRound?.release();
    openRound = trace('round', { attrs: { round } });
    openRound.enter();
    if (drainQueuedMessages() > 0) turn.thinkNext = 'user-prompt';

    if (st.interrupted) {
      await handleInterrupt(userInput, round);
      return;
    }

    // Judge-based progression — replaces self-reflection checkpoints

    saveTurnProgress(round);
    const messages = buildMessages(round, maxRounds);
    setAgentStatus(round === 0 ? 'Thinking...' : `Thinking... (round ${round + 1})`);
    /**
     * THE ROUND CAP IS ALSO AN EXIT, and it is the one that most needs proving.
     *
     * The gate was hung on `finish()` alone. Measured on two runs: both ran to round 90
     * of 90 with finish_calls = 0 — they never claimed to be done, they were simply cut off. -13989 had
     * made 12 edits and produced a patch by then. So the work that ships LEAST examined is exactly the
     * work nobody ever declared finished, and hanging verification off the declaration missed all of it.
     *
     * One round before the cap, offer the pass on the same terms as finish. Its reserve lets the loop
     * continue past `maxRounds` (see the loop condition) and it expires on its own budget.
     */
    if (Number.isFinite(maxRounds) && round === maxRounds - 1 && !inSkepticPass()) {
      // The TREE, not the turn's ledger: a restarted turn carrying a finished edit would otherwise
      // report itself as diagnosis-only and be offered the wrong pass, or none.
      const atCap = treeChangedFiles();
      const changedAtCap = (atCap ?? []).map((f) => f.path);
      const capInj = skepticInjection({
        changedFiles: changedAtCap,
        provenSinceEdit: st.succeededAtRound > st.mutatedAtRound,
        // UNREADABLE IS NOT EMPTY. With no repository to ask, "it only diagnosed" is a guess, and the
        // wrong one costs the agent the pass that would have checked a real edit.
        isDiagnosisOnly: atCap !== null && changedAtCap.length === 0,
        roundsLeft: 0,
      });
      if (capInj) pushToWindow('user', capInj);
    }

    // Spends one round of the skeptic pass's budget; it closes itself when that runs out.
    tickSkepticPass();
    /**
     * THE VERIFICATION BUDGET IS SPENT — end the turn and say what happened.
     *
     * An expiring pass used to change nothing: the reserve ran out and the loop carried on as though it
     * had never opened. So a model that would not conclude simply verified forever — measured, with the
     * correct one-line fix on disk since round 24 and four test commands cycling indefinitely after it.
     *
     * Three attempts, then this. Not a round cap: an agent that PROVES its change closes the pass and
     * never reaches here, and an agent still finding new things never opens a third. What this bounds
     * is failing to verify, which is the one activity with no end state of its own.
     */
    if (verifyBudgetSpent() && !st.verificationExhausted) {
      /**
       * ONE ROUND TO SAY WHAT IS MISSING, then the turn ends whatever comes back.
       *
       * The harness can derive the diff, the commands and the count. It cannot derive WHICH observation
       * was missing or what prevented it — no network for a dependency, a suite that will not run in
       * this container, an artefact nobody can see. That sentence is the entire value of the handoff to
       * whoever picks this up, and only the agent can write it.
       *
       * `verificationExhausted` is set BEFORE the reply arrives, so the next pass through this branch
       * cannot ask twice: the request is made once and the following reply is the last word.
       */
      st.verificationExhausted = true;
      log('WARN', 'verify_budget_spent', { round: String(round), attempts: String(verifyAttempts()) });
      pushToWindow('user', ACCOUNT_REQUEST);
      continue roundLoop;
    }
    if (st.verificationExhausted && st.verificationAccount) break roundLoop;
    log('INFO', 'llm_call', { round: String(round), windowSize: String(conversationWindow.length) });

    let response: string;
    try {
      // Timed, and loudly. A ten-minute round used to be indistinguishable from a hung one: the
      // status line says "Thinking…" for a model call, a tool run and a QA pass alike, so the only
      // evidence was that ayin was slow — and "the model is slow" was the wrong answer three times in
      // one day. Measured live during one of them: the GPU sat at 0% and the gateway queue was EMPTY
      // while ayin had been "generating" for 10m38s. Nothing was slow. Nothing was running.
      // Named, not wrapped: llmChat times itself now, so wrapping here would count the round twice.
      setLlmPurpose(`round ${round + 1} · ${activeModelId() || 'model'}`);
      /**
       * HEADLESS, A ROUND IS A CALL. Nobody reads prose there and only `finish` ends the turn, so the
       * runtime is asked to decode a tool call and nothing else — which makes "is this prose an
       * answer?" a question that cannot come up. Not on the rounds where the harness has just ASKED for
       * prose (the last word, the verification account, the diagnosis brief), nor on the verify turn
       * and its continuation, where ids in plain text are a valid reply. A provider that cannot
       * enforce it ignores the request, and the no-call note still covers what comes back.
       */
      const wantsProse = turn.lostAccountAsked || st.verificationExhausted || turn.awaitingPicture
        || turn.verifyAsked || turn.continuingReply || turn.declined;
      // Thinks only when this round earned it (`turn.thinkNext`); consumed here, so the next round is
      // routine again unless something sets it.
      const think = turn.thinkNext ?? undefined;
      turn.thinkNext = null;
      if (think) openRound?.set('think', think);
      // A provider outage waits and asks again inside the SAME round — see llm/transient.ts.
      response = await withTransientRetry(
        () => llmChat(messages, { requireToolCall: HEADLESS && !wantsProse, embeddings: pendingCorpusStats(), ...(think ? { think } : {}) }),
        st.turnAbort?.signal,
        (note) => addMessage('system', note),
      );
    } catch (err) {
      setAgentStatus('');
      if (st.nudgeForQueuedMessage) {
        st.nudgeForQueuedMessage = false;
        continue;
      }
      if (st.interrupted) {
        addMessage('system', st.immediateCancel ? 'Cancelled.' : 'Interrupted.');
        st.immediateCancel = false;
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      addMessage('system', `LLM error: ${msg}`);
      // Also the bottom row: a failed model call used to scroll away behind the next thing printed,
      // which is when you most need it still on screen.
      showAlert('error', `LLM call failed — ${msg}`);
      log('ERROR', 'llm_error', { error: msg });
      st.modelError = msg;
      return;
    }

    // Postprocessing (ayin layer): parsing tool calls out of the raw model text. Usually
    // instant, but a malformed/huge response makes this visible — surface it honestly.
    setStatus({ llm: { phase: 'postprocessing', detail: 'ayin' } });
    const parsed = parseToolCalls(response);
    setStatus({ llm: null });
    /**
     * THE CLAP'S ACCOUNT ARRIVES HERE, AND ENDING ON IT IS UNCONDITIONAL.
     *
     * `askForLastWord` has already told the model "this turn is ending now", so the turn ends now,
     * whatever comes back. That is why this sits directly on the parse rather than beside the
     * verification account further down: every guard between the two can swallow a reply — the
     * truncation re-ask, the unparsed-call re-ask, the diagnosis handover, the discard — and any one of
     * them leaves the account uncaptured and the loop still running, having announced that it was over.
     *
     * Whatever shape the reply has is the last word, prose or tool calls, kept verbatim including
     * nothing. A model that answers a direct question with silence has told us something, and asking
     * twice is the loop the clap just fired to stop.
     */
    if (turn.lostAccountAsked && !turn.lostAccount) {
      turn.lostAccount = (parsed.text ?? response ?? '').trim() || '(the agent answered with no text)';
      log('INFO', 'lost_account_captured', {
        chars: String(turn.lostAccount.length), hadToolCall: String(parsed.toolCalls.length > 0),
      });
      break roundLoop;
    }
    // The operator said no and this is the answer to them. Any call beside it is not run: the next move is theirs.
    if (turn.declined) {
      const said = (parsed.text ?? '').trim();
      if (said) { addMessage('assistant', said); recordReply(said); }
      // A call and no words: the operator said no and would otherwise get silence. Say what it was about to do.
      else if (parsed.toolCalls.length) {
        const next = parsed.toolCalls[0];
        addMessage('system', `Stopped. Next it would have run: ${next.name}(${paramPreviewOf(next.params)})`);
      }
      log('INFO', 'declined_answered', { chars: String(said.length), hadToolCall: String(parsed.toolCalls.length > 0) });
      setAgentStatus('');
      return;
    }
    /**
     * THE MARKER IS A SIGNAL TO THE HARNESS, NEVER TEXT FOR THE OPERATOR — so it is removed HERE, once,
     * before anything can print it.
     *
     * It used to be stripped much further down, from `response_`, which is the copy that goes into the
     * record and the window. But the reply is PRINTED from `parsed.text` in six places, the earliest of
     * them (pre-tool reasoning, just below) long before that point — so the `$` was shown to the operator
     * every time. Invisible while models put it first, where it reads as a prompt character; obvious the
     * moment gemma4 started appending it and it turned up at the end of finished answers.
     *
     * `response` is deliberately left untouched: the marker test below reads the RAW reply, and the
     * transcript above has already recorded the raw text, which is the point of the transcript.
     */

    let hasToolCalls = parsed.toolCalls.length > 0;

    /**
     * A CUT-OFF TOOL CALL IS NOT AN ANSWER.
     *
     * A reply that opens a call and never closes it parses to zero calls, which is exactly what a
     * final answer parses to — so ayin printed half a `str_replace` at the operator as if it were
     * prose, edited nothing, and ended the turn. Reported by the operator, and the worst kind of
     * failure: it looks like the agent decided to stop.
     *
     * Ask for it again, once per round, saying what happened. The generation hit a ceiling, so the
     * instruction is to make the call SMALLER rather than to repeat it verbatim.
     */
    if (!hasToolCalls && replyTruncated(response)) {
      log('WARN', 'reply_truncated_mid_tool_call', { chars: String(response.length) });
      addMessage('system', `[the model's reply was cut off mid tool call (${response.length} chars) — asking again]`);
      pushToWindow('assistant', '[reply cut off]');
      pushToWindow('user', renderToolResult(
        'Your last reply ended in the middle of a tool call, so nothing ran and the closing tag never '
        + 'arrived. The generation hit a length limit. Send the call again, smaller: edit one region at '
        + 'a time, or write the file in parts.'));
      continue;
    }
    hasToolCalls = parsed.toolCalls.length > 0;
    turn.replyStands = false;
    if (turn.continuingReply) {
      turn.continuingReply = false;
      log('INFO', 'verify_continued', { round: String(round), hadToolCalls: String(hasToolCalls) });
      const last = conversationWindow[conversationWindow.length - 1];
      if (last?.continues && !hasToolCalls) {
        conversationWindow.pop();
        // The continuation is only the remainder: empty means the reply was already whole.
        parsed.text = [last.content, (parsed.text ?? '').trim()].filter(Boolean).join('\n');
        response = parsed.text;
        turn.replyStands = true;
      }
    }
    if (turn.verifyAsked) {
      turn.verifyAsked = false;
      const viewCalls = hasToolCalls && parsed.toolCalls.every((c) => c.name === 'full_view');
      const ids = viewCalls
        ? parseIds(parsed.toolCalls.map((c) => String(c.params.ids ?? '')).join(' '))
        : hasToolCalls ? [] : parseIds(parsed.text ?? response, false);
      if (ids.length) {
        turn.sheetIds = [...new Set([...turn.sheetIds, ...ids])];
        const sheet = renderFullView(turn.sheetIds, SHEET_SHARE);
        log('INFO', 'call_of_truth', { ids: turn.sheetIds.join(','), added: ids.join(','), chars: String(sheet.length), round: String(round) });
        addMessage('system', `[call of truth: ${turn.sheetIds.join(', ')} on a clean sheet]`);
        conversationWindow.length = 0;
        pushToWindow('user', getPrompt('fullView', { TASK: st.currentGoal, RESULTS: sheet }));
        conversationWindow[conversationWindow.length - 1].pinned = true;
        turn.fullViewServed = true;
        turn.thinkNext = 'full-view';
        continue;
      }
      if (!hasToolCalls && (parsed.text ?? '').trim()) {
        turn.continuingReply = true;
        log('INFO', 'verify_continue', { round: String(round) });
        addMessage('system', '[verify: continuing the unfinished reply]');
        transcribeResponse(round, activeModelId(), response, 0);
        pushToWindow('assistant', (parsed.text ?? response).trim());
        conversationWindow[conversationWindow.length - 1].continues = true;
        continue;
      }
      log('INFO', 'verify_turn_declined', { round: String(round), hadToolCalls: String(hasToolCalls) });
    }
    if (hasToolCalls) { turn.consecutiveText = 0; turn.workingRetries = 0; turn.noCallReplies = 0; }

    const repliesToPicture = turn.fullViewServed;
    turn.fullViewServed = false;

    /**
     * THE DIAGNOSIS HANDOVER — cut the round at the moment of insight and start the work clean.
     *
     * MEASURED over 100 finding-statements in three recorded runs: a stated diagnosis was
     * followed by an edit SIX times. The rest of the time the model re-derived the same conclusion —
     * verbatim, 16 times in one session — each restatement followed by re-reading the file it had just
     * read. It is not lost and it is not wrong: on one run it named the cause correctly and then
     * spent 80 rounds and 62 shell calls never attempting an edit.
     *
     * The loop is FED BY ITS OWN HISTORY. A context thick with the model's narration is one where the
     * highest-probability next token is more narration, so asking it to try harder cannot work — the
     * thing to remove is the history. So: stop, ask for the finding as a FORM rather than prose, and
     * hand that form to a subagent, which is a fresh process with an empty context and the full
     * primitive set. It reads as an implementation brief because that is all it is; there is no
     * investigation to restate because the child never saw one.
     *
     * ONCE PER TURN. A second handover would be the loop again, one level down.
     */
    if (turn.awaitingPicture) {
      turn.awaitingPicture = false;
      const brief = (parsed.text ?? '').trim();
      if (briefIsUsable(brief)) {
        log('INFO', 'picture_dispatch', { chars: String(brief.length) });
        addMessage('system', '[diagnosis handed to a fresh implementer]');
        const { runSubagent } = await import('../subagents.js');
        // THE CHILD DECIDES WHAT IT WAS HANDED, and that is what makes one mechanism do two jobs. A
        // picture is not always an edit: it can be a finished answer — wrong branch, works as designed,
        // the caller's own bug. Told it may be either, a fresh process implements the first and audits
        // the second, and neither case needs the parent to have classified it correctly first.
        //
        // MEASURED: told a brief "may be a verbatim solution answer", a child handed "the four edits have
        // not been written yet" called it a finished answer, audited it, wrote nothing (251 s), and the
        // parent then spent 14 rounds re-reading before editing. Planned changes are now the task, said
        // so first; and the parent is told what the child actually WROTE, from git, not from its prose.
        const before = workingTreeState();
        const res = await runSubagent(getPrompt('handoverImplement', { BRIEF: brief }), { cwd: process.cwd() });
        const changed = changedSince(before);
        log('INFO', 'picture_handover_done', { changed: String(changed.length), ok: String(res.ok), ms: String(res.ms) });
        pushToWindow('user', renderToolResult(changed.length
          ? getPrompt('handoverResult', { CHANGED: changed.join('\n'), REPORT: res.report })
          : getPrompt('handoverNothingWritten', { REPORT: res.report })));
        continue;
      }
      // Nothing worth passing on. Let the turn carry on rather than spend a child on two words.
      log('INFO', 'picture_unusable', { chars: String(brief.length) });
    } else if (!turn.pictureAsked && !repliesToPicture && !hasToolCalls && subagentsAllowed() && hasClearPicture(parsed.text ?? response)) {
      turn.pictureAsked = true;
      turn.awaitingPicture = true;
      log('INFO', 'picture_detected', { round: String(round), hadToolCalls: String(hasToolCalls) });
      addMessage('system', '[diagnosis detected — asking for it in full]');
      // The finding itself stays; the question is about it. Any tool calls in this round are DROPPED —
      // that is the cut, and it is the point: the next thing that happens is the handover, not more
      // of whatever the model was about to re-read.
      pushToWindow('assistant', response);
      pushMessage('assistant', response);
      pushToWindow('user', PICTURE_REQUEST);
      continue;
    }

    /**
     * A CALL IN A SHAPE WE DO NOT SPEAK IS ALSO NOT AN ANSWER.
     *
     * The sibling of the truncation guard above. `parseToolCalls` has already offered the reply to every
     * dialect, so a call-shaped line surviving to here is one the model invented — seen live as
     * `[str_replace(path=…, old_str=…, new_str=…)]` after a refused edit. Zero parsed calls reads as a
     * finished answer, so the loop printed it as prose, said "Done.", and edited nothing.
     *
     * THE RE-ASK IS NOT SELF-LIMITING, AND THE ROUND BUDGET IS NOT A BOUND.
     *
     * "Each re-ask costs a round, which is what bounds this" was the original claim, and it is wrong for
     * the same reason the idle-round branch further down is wrong without `noteCall`: the round is
     * DISCARDED, so the next prompt rebuilds from identical history and the model answers identically.
     * The shape it cannot spell is the shape its weights produce; being told so does not change them.
     *
     * Measured, session 25b32f64 on gemma4:26b: the work was done — a PDF converted at round 8 — and the
     * model wrote its `finish` call in a shape no dialect parses. Rounds 9 through 14 are the same
     * unparsed `finish`, the same re-ask, ~6s apart, and the only thing that stopped it was the operator.
     *
     * So the round joins the clap's window, exactly as an idle round does. Keyed on the reply text, so
     * three identical unparsed calls trip the refusal streak and a restart replaces the context that
     * cannot spell the call — the one remedy that can diverge where re-asking cannot.
     */
    if (!hasToolCalls) {
      const invented = unexecutedCallText(parsed.text ?? response, getAllTools().map((t) => t.name));
      if (invented) {
        log('WARN', 'unparsed_tool_call_in_answer', { tool: invented, chars: String(response.length) });
        addMessage('system', `[the model wrote a ${invented} call in a format ayin cannot parse — nothing ran; asking again]`);
        pushToWindow('assistant', '[unparsed tool call]');
        pushToWindow('user', renderToolResult(
          `You wrote a ${invented} call in a format this runtime does not parse, so NOTHING RAN and the file `
          + `is unchanged — do not assume the edit landed. Make the call again using the exact tool-call `
          + `format described in your instructions, not a bracketed function-call line.`));
        const unparsedWhy = noteCall(round, IDLE_CALL, '', response.slice(0, 2000), true);
        if (unparsedWhy) {
          st.lostAtRound = round;
          st.lostWhy = `${unparsedWhy.why} (unparsed ${invented} call)`;
          if (askForLastWord(turn, round)) continue;
          break roundLoop;
        }
        continue;
      }
    }
    // The RAW model text, before any parsing strips the tool-call markup — this is the thing you need
    // when the question is "why did it call that", and it is the first thing every other record drops.
    transcribeResponse(round, activeModelId(), response, parsed.toolCalls.length);
    // What the reply turned into, on the round: calls parsed, and whether it was one at all.
    openRound?.resource('toolCalls', parsed.toolCalls.length);
    openRound?.resource('replyChars', response.length);
    openRound?.set('reply', parsed.toolCalls.length ? parsed.toolCalls.map((c) => c.name).join(',') : 'prose');
    /**
     * THE ACCOUNT IS WHATEVER COMES BACK NEXT — prose or not.
     *
     * The first version captured it only in the working-retry branch, which requires a reply with NO
     * tool call. Asked for its last word, the model answered with a tool call instead, that branch
     * never ran, and the report shipped saying "(the agent gave no account)" — the one section only
     * the agent could fill, empty, on the first live firing.
     *
     * So it is taken here, before anything dispatches: one round after the request, whatever shape the
     * reply has, and the turn ends. An empty capture still ends it — a model that answers a direct
     * question with nothing has told us something, and asking twice is the loop this file exists to
     * prevent.
     */
    if (st.verificationExhausted && !st.verificationAccount) {
      st.verificationAccount = (parsed.text ?? response ?? '').trim() || '(the agent answered with no text)';
      log('INFO', 'verify_account_captured', {
        chars: String(st.verificationAccount.length), hadToolCall: String(parsed.toolCalls.length > 0),
      });
      break roundLoop;
    }

    // For tool-call rounds: print pre-tool reasoning immediately (both modes).
    // Marked INTERIM: this is prose on the way to a tool call, and the TUI sets it a tab in and paler so
    // a turn with six calls does not put seven answer-looking paragraphs on screen (ui/widgets/chat.ts).
    if (hasToolCalls && parsed.text) {
      addMessage('assistant', parsed.text, { interim: true });
      turn.lastPrintedText = parsed.text;
    }

    // Sync immediately after every assistant message so bad replies are captured
    // before any tool runs. The syncing flag prevents stacking.
    triggerSync();

    if (!hasToolCalls) {
      const flow = await handleTextReply(turn, { userInput, maxRounds, response, parsed });
      if (flow === 'continue') continue roundLoop;
      if (flow === 'break') break roundLoop;
      return;
    }

    // Multi-tool batch: a single LLM response may contain N tool calls
    // (Gemma4 regularly chains read → write → bash). Execute sequentially,
    // feed each result back as its own assistant/user turn pair.
    const seenInBatch = new Set<string>();
    // PARALLEL SUBAGENTS, when the operator has asked for them. Off by default, because two agents
    // editing one tree race on every file they share and the loser's write is lost with nothing in any
    // output to say so. The loop below is untouched either way — this only starts the children early,
    // and the loop collects them in its normal order. See `subagents.ts#prewarmSubagents`.
    const subagentCalls = parsed.toolCalls
      .filter((c) => c.name === 'subagent' && (c.params.task ?? '').trim())
      .map((c) => ({ task: c.params.task, cwd: c.params.cwd, plan: c.params.plan }));
    const prewarmed = prewarmSubagents(subagentCalls);
    if (prewarmed > 1) addMessage('system', `Running ${prewarmed} subagents in parallel.`);

    for (let tcIdx = 0; tcIdx < parsed.toolCalls.length; tcIdx++) {
      const flow = await dispatchToolCall(turn, { userInput, maxRounds, response, parsed }, tcIdx, seenInBatch);
      if (flow === 'next') continue;
      if (flow === 'continue') continue roundLoop;
      if (flow === 'break') break roundLoop;
      return;
    }

    triggerSync();

    if (st.interrupted) {
      await handleInterrupt(userInput, round + 1);
      return;
    }
  }

  const relaunch = await afterLoop(turn, userInput, maxRounds);
  // A headless clap restarts IN PLACE: same process, a fresh turn, the report as its prompt.
  if (relaunch !== null) await runAgentTurn(relaunch);
}

/**
 * What the working tree holds, file → content hash, for the dirty and untracked files only — so a
 * handover can say what the child WROTE rather than trust what it says it wrote. Null outside git.
 */
function workingTreeState(): Map<string, string> | null {
  const git = (...a: string[]): string => execFileSync('git', a, { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });
  try {
    const files = git('status', '--porcelain', '-z').split(String.fromCharCode(0)).filter(Boolean).map((l) => l.slice(3)).filter((f) => !f.endsWith('/'));
    const state = new Map<string, string>();
    for (const f of files) { try { state.set(f, git('hash-object', '--', f).trim()); } catch { state.set(f, 'gone'); } }
    return state;
  } catch { return null; }
}

/** Files whose content differs from `before`. Outside git the answer is unknown — say so, never "none". */
function changedSince(before: Map<string, string> | null): string[] {
  const after = workingTreeState();
  if (!before || !after) return ['(not a git repository: check the files on disk)'];
  return [...after].filter(([f, h]) => before.get(f) !== h).map(([f]) => f);
}
