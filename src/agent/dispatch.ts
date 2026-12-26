/**
 * One tool call from the model's reply: rewritten, refused or admitted, run through the one door
 * (`runs.ts`), recorded, and its result shaped into the window.
 */

import { timed } from '../timing.js';
import { recordSeen } from '../tools/readGuard.js';
import { statSync } from 'node:fs';
import { renderToolCall, renderToolResult, toolMode } from '../llm/manager.js';
import { getTool, taskContract } from '../tools.js';
import { currentTaskGoal, inTask, startTask } from '../modes.js';
import { pushMessage } from '../summary.js';
import { addMessage, setAgentStatus, setAgentState, HEADLESS, formatToolResultForChat, formatToolCallForChat } from '../ui.js';
import { log } from '../log.js';
import { shapeFileResult } from '../file-view.js';
import { skepticInjection, inSkepticPass } from '../skeptic-pass.js';
import { refuseIfEcho, isStateQuery } from '../tool-guard.js';
import { lostNudge, noteCall } from '../lost.js';
import { consecutiveMissesOn, noteEditAttempt } from '../edit-truth.js';
import { getArtifactsDir, saveArtifact } from '../artifacts.js';
import { recordTool } from '../session-record.js';
// The FULL record (opt-in, unclipped) runs alongside the clipped operating record above — see
// transcript.ts for why both exist. Every call here is a no-op unless /transcribe is on.
import { transcribeTool } from '../transcript.js';
import { getPrompt } from '../prompts.js';
import { startRun, type RunContext } from '../runs.js';
import { adoptBackgroundRun, backgroundHandoffLine, detachNotice, laneConfigured } from '../background.js';
import { qaNoteTouched } from '../qa/index.js';
import { callKey, guardNoteMutation, guardNoteRead, TREE_SAFE } from '../tool-guard.js';
import { readIfPresent, recordEdit } from '../edits/ledger.js';
import { resolveAgainstCwd } from '../tools/lib.js';
import { liveTool } from '../live-mirror.js';
import { exploreCacheNoteTool } from '../tools/explore/cache.js';
import { inSpan } from '../trace.js';
import { st, conversationWindow } from './state.js';
import { admitToolCall } from './admit.js';
import { drainQueuedMessages } from './control.js';
import { runCritic, isCircling } from './critic.js';
import { gatheredFacts, evidenceFacts, EVIDENCE_TOOLS, EVIDENCE_MAX, directions, MAX_DIRECTIONS, factsForReview } from './facts.js';
import { finishTurn } from './finish.js';
import { noteRanCall } from './ledger.js';
import { criticEnabled } from './task.js';
import { noteRulesEdit } from './rules-review.js';
import { noteTreeWrite, treeChangedFiles } from './tree.js';
import { Flow, RoundCtx, TurnState, askForLastWord, EMPTY_RESULT_CHARS, MUTATING_TOOLS, BARREN_NUDGE_EVERY, PASS_ROUNDS_WHEN_UNBOUNDED } from './turn-state.js';
import { clipForWindow, pushToWindow, resultLimit } from './window.js';

/** Same clipping the transcript uses — a preview, not the params. */
export const paramPreviewOf = (p: Record<string, string>): string =>
  Object.entries(p).map(([k, v]) => `${k}=${v.length > 60 ? `${v.substring(0, 57)}...` : v}`).join(', ');

export async function dispatchToolCall(turn: TurnState, c: RoundCtx, tcIdx: number, seenInBatch: Set<string>): Promise<Flow> {
  const admitted = await admitToolCall(turn, c, tcIdx, seenInBatch);
  if (typeof admitted === 'string') return admitted;
  const { name, params, tool, guard, textPrefix, paramPreview } = admitted;
  const { maxRounds } = c;
  const round = turn.round;

  setAgentState('tool', `Running ${name}(${paramPreview})`);
  addMessage('tool', formatToolCallForChat(name, paramPreview, getTool(name)?.icon));
  log('INFO', 'tool_call', { tool: name, params: JSON.stringify(params).substring(0, 200) });

  // Internal critic — when model writes substantial output and has gathered facts,
  // verify the answer against the evidence before proceeding.
  if (name === 'write_file' && criticEnabled() && gatheredFacts.length + evidenceFacts.length >= 2) {
    const content = params.content || '';
    if (content.length > 200 && directions.length < MAX_DIRECTIONS) {
      const criticResult = await runCritic(content, factsForReview());
      if (criticResult) {
        // Extract a direction from the critique
        const newDirection = criticResult.substring(0, 300);

        // Check if we're going in circles
        const circling = await isCircling(newDirection);
        if (circling) {
          // We've been here before — stop oscillating, let it through
          log('INFO', 'critic_circling', { direction: newDirection });
          addMessage('system', '[critic: similar direction already tried — accepting current answer]');
        } else {
          // New direction — track it, grant extra rounds to explore the new direction
          directions.push(newDirection);
          // Reset round budget — give the model a fresh runway for the new direction
          turn.round = Math.min(round, Math.floor(maxRounds * 0.5));
          st.totalToolCalls = 0;
          log('INFO', 'critic_new_direction', { direction: newDirection, attempt: String(directions.length), roundReset: String(turn.round) });

          if (HEADLESS) {
            // Headless: auto-retry with new direction. Abort rest of batch —
            // subsequent calls (e.g. `bash` to verify the rejected write) are stale.
            addMessage('system', `[critic direction ${directions.length}/${MAX_DIRECTIONS}: ${newDirection.substring(0, 80)}]`);
            pushToWindow('assistant', `[write_file reviewed — revision needed]`);
            pushToWindow('user', renderToolResult(getPrompt('criticRejectionHeadless', {
              CRITIQUE: criticResult,
              PREVIOUS_DIRECTIONS: directions.map((d, i) => `${i + 1}. ${d.substring(0, 100)}`).join('\n'),
            })));
            return 'continue';
          } else {
            // Interactive: report to user
            addMessage('system', `[critic found issues — reporting to user]`);
            pushToWindow('assistant', `[write_file reviewed — issues found]`);
            pushToWindow('user', renderToolResult(getPrompt('criticRejectionInteractive', { CRITIQUE: criticResult })));
            return 'continue';
          }
        }
      }
      log('INFO', 'critic_passed', { directions: String(directions.length) });
    }
  }

  // explore is a sub-investigation that may take 1-3 minutes — never background it.
  // Other tools may go background after 20s.
  // explore and web_search need long timeouts — they do real work
  /**
   * A DELEGATED TASK IS WAITED FOR, NOT POLLED. Backgrounding exists so a slow shell command does
   * not freeze a turn; a `subagent` is slow BY DESIGN — it is a whole stage of the work — and the
   * parent has nothing else to do until it reports. Backgrounded, it went the other way: the parent
   * polled `status` six times, hit `pollMaxPerTurn`, was told "blocked (poll cap 6)" and ended the
   * turn having never seen the report, while the child had in fact finished the job correctly.
   * Measured on the first live delegation; the files were right and the parent did not know.
   */

  const toolStarted = Date.now();
  // Tools are timed too: a ten-minute turn is as often one shell command that never returned as
  // it is a slow model, and the status line cannot tell them apart.
  // Named in the live mirror for the whole run: a connector waiting on an external API is
  // indistinguishable, from outside, from a model that will not answer — and both look like a
  // spinner. `tool` with an old timestamp says which it is without asking anyone to type anything.
  liveTool(name);
  // A tool that could have changed the tree invalidates the explore cache — the list is inverted
  // in cache.ts, so anything not known to be read-only clears it. A stale hit would send the agent
  // to line numbers that no longer exist, which is worse than the seconds it saves.
  exploreCacheNoteTool(name);

  // A TOOL THAT HAS NOT WORKED THIRTEEN TIMES WILL NOT WORK ON THE FOURTEENTH.
  //
  // Measured on one real session: 30 `find_files` calls across 26 rounds, each with a slightly
  // different glob, ending with no answer at all. Nothing was repeated exactly, so no cache could
  // catch it — the model was not stuck on one query, it was stuck on one STRATEGY. Left alone it
  // spends the whole turn there, and the operator watches a spinner for two and a half minutes.
  //
  // The nudge is deterministic and it names the alternatives, because "try something else" is
  // advice a model cannot act on. Fired on a schedule rather than once: a loop that survives the
  // first nudge is exactly the one that needs the second.
  turn.toolUseCounts.set(name, (turn.toolUseCounts.get(name) ?? 0) + 1);
  // The nudge moved AFTER the call — see `nudgeIfBarren`. Counting uses cannot tell working from stuck.
  /**
   * THROUGH THE ONE DOOR. `runs.ts` owns what is running, its narration, and how it stops — see
   * that file for why a clock was the wrong instrument for all three.
   *
   * The call is AWAITED. It used to race a 20-second timer and, on losing, be "backgrounded" into
   * a task the model was told to poll with `status` — which is a timeout wearing a helpful face,
   * and it cost a turn its whole result an hour before this was written: a subagent backgrounded
   * at 20s, polled six times, `blocked (poll cap 6)`, turn over, report never read, while the
   * child had done the job. A tool that narrates does not need to be taken away from the model to
   * stop looking hung.
   */
  /**
   * THE BYTES BEFORE, CAPTURED AT THE ONE DOOR EVERY TOOL GOES THROUGH.
   *
   * Recorded here rather than inside each edit tool for two reasons. Every mutating tool would
   * otherwise need the same six lines, and the one that forgot them would be invisible — and a
   * tool added later would not know to. This place already knows the tool's name and its params,
   * and it is the only place that runs before AND after the call.
   *
   * `path` covers every edit tool there is now. Read only for tools that can write, so an
   * ordinary read or a grep costs nothing.
   */
  const editTarget = MUTATING_TOOLS.has(name) || name === 'prefab_edit'
    ? (typeof params.path === 'string' ? params.path : '')
    : '';
  const bytesBefore = editTarget ? readIfPresent(resolveAgainstCwd(editTarget)) : null;

  const run = startRun(
    name,
    paramPreview,
    // The span opens INSIDE the run, so model calls the tool makes (a subagent, explore) nest under it.
    (ctx: RunContext) => inSpan('tool', name, async (span) => {
      span.input(params);
      const out = await tool.execute(params, ctx);
      span.output(out);
      span.resource('outputChars', typeof out === 'string' ? out.length : JSON.stringify(out ?? '').length);
      if (name === 'finish' && typeof params.summary === 'string') span.root().output(params.summary);
      return out;
    }),
    { signal: st.turnAbort.signal },
  );
  const started = timed('tool', name, () => run.done, (line) => { addMessage('system', line); });

  /**
   * THE TURN WAITS FOR THE WORK, OR FOR THE OPERATOR TO SAY IT NEED NOT.
   *
   * `Ctrl+O` on a live run resolves `detached`, and the turn stops waiting — the run itself is
   * untouched and keeps going. This is NOT the backgrounding this loop threw out: there is no
   * timer deciding on the model's behalf, nothing to poll, and no cap to hit. The operator
   * decides, and the result is PUSHED into the session when it lands (see `background.ts`),
   * which is precisely the half the old mechanism was missing when it lost a finished report to
   * `blocked (poll cap 6)`.
   */
  const settled = await Promise.race([
    started.then((o) => ({ detached: false as const, o })),
    run.detached.then(() => ({ detached: true as const, o: null })),
  ]);
  liveTool(null);

  const detached = settled.detached;
  let result: string | null;
  if (detached) {
    // `started` is still pending; whoever adopts the run owns it from here.
    adoptBackgroundRun(run.id, name, paramPreview, started);
    result = detachNotice(run.id, name, laneConfigured());
    addMessage('system', backgroundHandoffLine(run.id, name, laneConfigured()));
  } else {
    const outcome = settled.o;
    result = outcome.output;
    if (outcome.cancelled) log('INFO', 'tool_cancelled', { tool: name, ms: String(outcome.ms) });
  }

  /**
   * AND THE BYTES AFTER — the pair is one edit in the ledger (`edits/ledger.ts`).
   *
   * Compared rather than trusted: a tool that reported success without changing anything is not an
   * edit, and `recordEdit` drops it. Never for a detached run, whose write lands after this line
   * and whose before-bytes would therefore be a lie.
   */
  if (editTarget && !detached) {
    const abs = resolveAgainstCwd(editTarget);
    recordEdit({
      path: abs,
      tool: name,
      before: bytesBefore,
      after: readIfPresent(abs),
      summary: (result ?? '').split('\n')[0] ?? '',
    });
  }

  /**
   * NUDGE ON BARREN WORK, NOT ON WORK.
   *
   * This used to fire every 12 calls of a tool, counted before the call, and it told the model its
   * tool was unlikely to help and it should say what is missing. Measured on real runs: it
   * fired on 13 of 13 instances, almost all at `read_file` x12 — twelve file reads while fixing a
   * bug in a repository the model has never seen is not a loop, it is the job. ayin was
   * interrupting ordinary work to talk the model out of its primary tool.
   *
   * The case it was written for is real: 30 `find_files` calls with slightly different globs and no
   * answer. What made that pathological was not the COUNT, it was that none of the calls returned
   * anything new. That is measurable here and the raw count is not: a call is BARREN when it
   * errored, or when its bytes are ones this tool already produced this turn. Thirty empty globs
   * trip it; twelve reads that each return a different part of a file never do.
   */
  if (result !== null) {
    // A REPEAT IS NOT BARREN. The first version of this counted a result the tool had already
    // returned, and measured against the recorded sessions it fired as often as the rule it
    // replaced (12 vs 12) — because re-reading a file is common, useful, and returns real bytes.
    // Redundant is not empty. What the 30-glob session had was thirty DIFFERENT queries that each
    // came back with nothing, and that is what is counted here: replayed over 21 real sessions this
    // fires zero times, while thirty empty globs trip it a third of the way through the turn.
    if (MUTATING_TOOLS.has(name) && !result.startsWith('Error:') && !result.startsWith('REFUSED')) {
      turn.mutations++;
      turn.fullViewsSinceEdit = 0;
      if (typeof params.path === 'string') noteRulesEdit(turn, params.path);
    }
    // A FAILED edit is the one worth thinking about: the model's picture of the file was wrong. A
    // successful one is not — measured, thinking after a landed edit took 114 s and 13k characters to
    // decide to read files it had already grepped.
    if ((MUTATING_TOOLS.has(name) || name === 'prefab_edit') && result.startsWith('Error:')) {
      turn.thinkNext = turn.thinkNext ?? 'edit-failed';
    }
    const barren = result.startsWith('Error:') || result.trim().length < EMPTY_RESULT_CHARS;
    if (barren) {
      const n = (turn.toolBarrenCounts.get(name) ?? 0) + 1;
      turn.toolBarrenCounts.set(name, n);
      if (n % BARREN_NUDGE_EVERY === 0) {
        const alt = name === 'find_files' || name === 'grep'
          ? 'explore (it derives identifiers and searches for you), or list the directory to see what is actually there'
          : 'a different tool, or state what you have and what is missing';
        addMessage('system', `[${name}: ${n} barren calls this turn]`);
        // States the FACT and leaves the conclusion to the model. The old wording asserted the tool
        // would not work, which is advice, and wrong whenever the tool was working.
        pushToWindow('user', renderToolResult(
          `${n} of your ${name} calls this turn came back empty or errored. `
          + `If what you need is not reachable this way, try ${alt}. `
          + `If it may not exist under that name, say so and work from what you have.`));
        log('INFO', 'tool_barren_nudge', { tool: name, barren: String(n), uses: String(turn.toolUseCounts.get(name) ?? 0) });
      }
    }
  }

  if (st.interrupted && st.immediateCancel) {
    setAgentStatus('');
    addMessage('system', 'Cancelled.');
    st.immediateCancel = false;
    return 'return';
  }

  if (drainQueuedMessages() > 0) turn.thinkNext = 'user-prompt';

  /**
   * IN NATIVE MODE THE ASSISTANT TURN CARRIES NOTHING TO COPY.
   *
   * A model imitates its own previous turns — that is the whole mechanism behind this bug, and it
   * does not care what the text is. Rendering the call back as ayin XML taught glm-4.7-flash to
   * write `<function>bash>` (session bdf1463c, round 12). Replacing that with a neutral
   * `[called read_file(path=…)]` taught it to write THAT instead — verbatim, truncation and all,
   * as its round-2 reply (session 60316a08). Two shapes, same lesson: any description of a call,
   * sitting in an assistant turn, is a worked example the model will follow.
   *
   * So in native mode the assistant turn holds only what the model actually SAID in prose, and the
   * call is identified on the RESULT instead — a user-role message, which is not the model's own
   * voice and is not imitated as output. In prompt mode the XML stays: the model really did write
   * it, and its transcript must be its own.
   */
  const nativeMode = toolMode() === 'native';
  if (nativeMode) {
    // The call itself rides as DATA on the turn, never as text: `llm/tool-history.ts` sends it as a
    // structured `tool_calls` entry, which is the model's trained shape and so teaches nothing wrong.
    // A turn with no prose is still pushed — the call needs a turn to belong to — and is dropped at
    // the door if its result is no longer beside it.
    pushToWindow('assistant', textPrefix ?? '');
    conversationWindow[conversationWindow.length - 1].toolCall = { name, params: params as Record<string, string> };
  } else {
    const callXml = renderToolCall({ name, params });
    pushToWindow('assistant', textPrefix ? `${textPrefix}\n\n${callXml}` : callXml);
  }

  // (a tool is never backgrounded any more — see the note above)
  //
  // Ours only differed by passing `getTool(name)?.icon` into the card header of the completion
  // message, and that whole branch is gone: `runs` replaced backgrounding. The glyph change from
  // e8376ad survives everywhere the cards are still rendered.

  result = result!;
  /**
   * A WRITE MAKES EVERY EARLIER READ STALE, and the repeat guard has to know that.
   *
   * Without this, "read the file, fix it, read it again to check" is three calls of which the guard
   * refuses the third — telling the model to use a result that describes the file as it was BEFORE
   * the fix. The epoch is what lifts that block; the tools are named here rather than in the guard
   * because this loop is the one place that knows a call actually succeeded.
   */
  if (!detached && !TREE_SAFE.has(name) && !/^(Error|Refused)\b/.test(result)) {
    // Keyed by the CALL, not the tool: a bump lifts blocks on other calls and never on itself, which
    // is what lets `npm test` after an edit run while `npm test` twice in a row still does not.
    guardNoteMutation(name, [params.path, params.file, params.to].filter((p): p is string => Boolean(p)),
      callKey(name, params));
  }
  /**
   * A READ LIFTS AN EDIT'S REPEAT LADDER, and the guard has to be told here for the same reason the
   * mutation bump is: this loop is the one place that knows the call actually succeeded.
   *
   * `readGuard` refuses an edit to lines that were never read and prescribes "read them, then make the
   * same call again". That retry is byte-identical to the refused attempt, and a read is TREE_SAFE so
   * it bumps no epoch — so the repeat guard skipped it and then blocked it, and the edit never landed.
   */
  if (!detached && TREE_SAFE.has(name) && !/^(Error|Refused)\b/.test(result)) {
    guardNoteRead([params.path, params.file].filter((p): p is string => Boolean(p)));
  }
  /**
   * READING AN ARTIFACT MUST NOT MAKE ANOTHER ONE — that is a chain, and it formed.
   *
   * The result is saved so a clip can point at it. When the result IS an artifact, the copy is
   * the same bytes under a new name, its clip points at the copy, and re-reading that makes a
   * third. Measured: `t48-read_file.txt` opened with TWO nested "saved output of read_file"
   * banners, three levels deep, in a session that spent 14 of 60 calls inside this loop.
   *
   * The original is already on disk and already named, so there is nothing here worth writing.
   */
  const readsAnArtifact = name === 'read_file'
    && typeof params.path === 'string'
    && params.path.startsWith(`${getArtifactsDir()}/`);
  // The path comes back so the clip can NAME it — see `clipForWindow`. Saving and then telling the
  // reader to re-run is the gap both of this session's reports called the biggest one.
  const savedArtifact = readsAnArtifact || name === 'full_view' ? null : saveArtifact(name, paramPreview, result);
  // No copy means nothing new to name. Empty `where` makes the clip say "re-run narrowed" rather
  // than point the reader back at the very file it is already reading, which is the loop itself.
  const artifactPath = savedArtifact?.filepath ?? '';
  recordTool(name, paramPreview, result);
  // FULL params (not the 60-char-per-value preview) and the FULL result — the operating record
  // clips both at 4000 chars, which is exactly the part that explains the next model turn.
  transcribeTool({ round, tool: name, params, result, ms: Date.now() - toolStarted });

  let ctaJustDelivered = false;
  // One formatter for every tool: write_file gets the diff card, the rest a tag-escaped
  // gutter-block preview (raw braces in bash/grep output used to break blessed markup),
  // both closed by a ✓/✗ + duration footer.
  addMessage('tool', formatToolResultForChat(name, result, Date.now() - toolStarted));
  // Artifact tracking for the QA gate. `bash`-driven changes are caught separately by the
  // gate's git snapshot — this covers the tools whose target is known from the call itself.
  turn.toolsRunThisTurn++;

  /**
   * THE ONE EXIT. Everything above this line is work; this is the model saying it is done.
   *
   * Composed HERE rather than in the tool because tools may not import the turn's state (see
   * check-gates: "tools/ imports nothing outside tools/"), and because that split is what makes
   * this cheap. The Presenter it replaces spent an entire extra model call reshaping the closing
   * prose into a fixed form; the model now hands its summary over as an argument it was going to
   * write anyway, and the harness supplies the facts it already has for nothing.
   */
  // CHAT BECOMES A TASK (`modes.ts#inTask`): from the next round the guards apply.
  if (name === 'start_task' && !result.startsWith('Error:')) {
    if (inTask()) {
      result = `Already a task${currentTaskGoal() ? `: ${currentTaskGoal()}` : ''}. Go on with it.`;
    } else {
      startTask(String(params.goal ?? ''));
      // The contract arrives as this call's result: new text at the end of the history, not a changed prefix.
      result = `${result}\n\n${taskContract()}`;
      addMessage('system', `▶ task: ${currentTaskGoal()}`);
      log('INFO', 'task_started', { round: String(turn.round), by: 'model', goal: (currentTaskGoal() ?? '').slice(0, 200) });
    }
  }
  if (name === 'finish' && !result.startsWith('Error:')) {
    /**
     * WHAT IS ON DISK, not what THIS turn changed — the same distinction as `treeChangedFiles`.
     *
     * `qaChangedFiles()` is the per-turn ledger and a restart clears it. Every gate below keys off
     * this list: whether an empty-handed exit owes an account, whether the verification pass opens,
     * and whether the diff is shown at the door at all. On a restarted turn the ledger is empty, so
     * a turn holding a finished edit was treated as having changed nothing — the diff review never
     * ran, and the scratch files it exists to catch went out unseen. Measured: the review fired
     * zero times on a run that restarted once and shipped a reproduction script.
     *
     * Shaped as `{ path }` because that is all any consumer here reads.
     */
    const finishFlow = await finishTurn(turn, c, params, result);
    // A held `finish` is answered with a tool response (the diff to confirm, the account to leave).
    // That IS the result of this call, so it is recorded as one and goes out in the tool role beside it.
    const answer = conversationWindow[conversationWindow.length - 1];
    if (nativeMode && answer?.role === 'user' && !answer.toolResult && answer.content.startsWith('<tool_response>')) {
      answer.toolResult = { name, head: '' };
    }
    return finishFlow;
  }

  // ONLY ON SUCCESS. A failed `str_replace` used to be recorded as a file this turn changed, so a
  // turn whose every edit bounced still reported one changed file — which is both a lie to the QA
  // gate and the exact signal the fabrication guard reads. The ledger keeps the failures instead,
  // where they are evidence rather than a phantom write. See edit-truth.ts.
  let editMissNote = '';
  if (!detached && (name === 'write_file' || name === 'str_replace') && params.path) {
    if (noteEditAttempt(name, params.path, result)) { qaNoteTouched(params.path); noteTreeWrite(params.path); }
    else if (consecutiveMissesOn(params.path) >= 2) {
      // Two misses on ONE file means the model is editing text it has not read, and a third guess
      // costs another round to learn the same thing. Said at the tool result, where it can still
      // act on it — by the final answer it has nothing left to fix.
      editMissNote = `\n\n${consecutiveMissesOn(params.path)} edits in a row have missed in this file. `
        + `Stop guessing old_str: read the exact lines first (read_file ${params.path} with offset), `
        + `copy old_str from what comes back, then edit.`;
      log('WARN', 'edit_repeated_miss', { tool: name, path: params.path, misses: String(consecutiveMissesOn(params.path)) });
    }
  }
  if (!detached && name === 'write_file') {
    // Track CTA delivery — if the write target matches the CTA, mark as delivered
    if (st.ctaTarget && !st.ctaDelivered && (params.path || '').includes(st.ctaTarget) && (params.content || '').length > 200) {
      st.ctaDelivered = true;
      ctaJustDelivered = true;
      log('INFO', 'cta_delivered', { target: st.ctaTarget, contentLength: String((params.content || '').length) });
    }
  }

  // Fallback CTA detection: model may write the target via bash/edit_file/etc.
  // After ANY tool call, stat the target — if it exists with substantial content, mark delivered.
  if (!detached && st.ctaTarget && !st.ctaDelivered) {
    try {
      const stat = statSync(st.ctaTarget);
      if (stat.isFile() && stat.size > 50) {
        st.ctaDelivered = true;
        ctaJustDelivered = true;
        log('INFO', 'cta_delivered', { target: st.ctaTarget, source: name, fileSize: String(stat.size) });
      }
    } catch { /* not yet present */ }
  }

  log('INFO', 'tool_result', { tool: name, resultLength: String(result.length) });

  // The guard's note (a polling notice) rides along with the real result — the model gets the
  // information it asked for AND the rule about asking again, in the same message.
  /**
   * The result SAYS WHICH CALL IT ANSWERS, because in native mode the assistant turn no longer does
   * (see above). This is a user-role message: the model reads it as input, not as an example of its
   * own output, so naming the call here does not teach a shape to copy.
   */
  const resultHead = nativeMode ? `${name}(${paramPreview}) →\n` : '';
  noteRanCall(name, paramPreview, true, result);
  /**
   * A FILE GOES IN ONCE. A re-read returns what changed, or says nothing did — see `file-view.ts`.
   *
   * The guard's REPEAT paragraph is suppressed when the shaped body already carries that news, and
   * that suppression is not cosmetic: the incrementing `[REPEAT n:` counter was appended to exactly
   * the messages that were repeats, which made every copy a unique string and defeated
   * `dedupeRepeatedResults` entirely. 101 warnings, 18 dedupes, measured.
   */
  // A call that returned these exact bytes already has nothing left to say — see `refuseIfEcho`.
  // Checked BEFORE the file view, so a refusal is never mistaken for new file contents.
  // See `mutatedAtRound` — the skeptic gate asks whether anything has come back clean since the edit.
  if (MUTATING_TOOLS.has(name)) st.mutatedAtRound = round;
  /**
   * THE PASS OPENS WHEN A CHANGE LANDS — not only when the model says it is done.
   *
   * Hanging verification off `finish()` alone meant it never ran: measured, one run edited
   * at round 107 and never called finish at all, and the two before it hit their
   * round cap with finish_calls = 0. An edit is the moment a claim about the world exists and the
   * moment it is cheapest to check — 800 rounds later the model is defending a conclusion instead
   * of testing one.
   */
  if (MUTATING_TOOLS.has(name) && !result.startsWith('Error:') && !inSkepticPass()) {
    const changedNow = (treeChangedFiles() ?? []).map((f) => f.path);
    const editInj = skepticInjection({
      at: 'edit',
      changedFiles: changedNow,
      provenSinceEdit: false,
      isDiagnosisOnly: false,
      roundsLeft: Number.isFinite(maxRounds) ? maxRounds - round : PASS_ROUNDS_WHEN_UNBOUNDED,
    });
    if (editInj) pushToWindow('user', editInj);
  }
  else if (!result.startsWith('Error:') && !/^(Command exited|Error)/.test(result)) st.succeededAtRound = round;

  // A `git diff` repeating after an edit is confirmation, not an echo — see `refuseIfEcho`.
  const stateCheck = name === 'bash' && typeof params.command === 'string' && isStateQuery(params.command);
  const echo = refuseIfEcho(name, result, stateCheck, turn.mutations, savedArtifact?.id);
  /**
   * EVERY EXECUTED CALL IS RECORDED HERE, refused or not — that is the change that matters.
   *
   * The first version only counted refusals, and so was blind to the loop that actually burns the
   * GPU: calls the guard correctly ACCEPTS, each differing from the last by a few bytes, cycling
   * forever. `noteCall` sees the call AND what it returned, so a repeat is visible whether or not
   * anything refused it. See `lost.ts` for the measurement.
   */
  const lostWhyNow = noteCall(round, name, JSON.stringify(params), echo ?? result, echo !== null);
  if (lostWhyNow?.kind === 'clap') {
    st.lostAtRound = round;
    st.lostWhy = lostWhyNow.why;
    pushToWindow('user', renderToolResult(echo ?? clipForWindow(result, resultLimit(name), artifactPath)));
    if (nativeMode) conversationWindow[conversationWindow.length - 1].toolResult = { name, head: '' };
    // `continue roundLoop` for the same reason as the blocked-call clap above: this is the tool
    // loop, and the last word has to come from the model, not from the next call in the batch.
    if (askForLastWord(turn, round)) return 'continue';
    return 'break';
  }
  /**
   * A NUDGE KEEPS THE TURN. The result still goes to the window below; the note rides after it,
   * so the model sees what the call returned AND that it has now seen it several times.
   */
  const nudgeNote = lostWhyNow ? lostNudge(lostWhyNow.why) : '';
  if (name === 'full_view' && echo === null && !result.startsWith('Error:')) { turn.fullViewServed = true; turn.thinkNext = 'full-view'; turn.fullViewsSinceEdit++; }
  const shaped = echo !== null
    ? { body: echo, suppressRepeatNote: true }
    : name === 'full_view'
      ? { body: getPrompt('fullView', { TASK: st.currentGoal, RESULTS: result }), suppressRepeatNote: true }
      : shapeFileResult(name, params as Record<string, unknown>, result, clipForWindow(result, resultLimit(name), artifactPath), conversationWindow);
  if ((name === 'bash' || name === 'grep') && echo === null && !result.startsWith('Error:')) {
    const base = name === 'bash' && params.cwd ? resolveAgainstCwd(String(params.cwd)) : process.cwd();
    const named = name === 'bash'
      ? String(params.command ?? '').split(/[\s;|&<>()]+/).map((t) => t.replace(/^['"]|['"]$/g, '')).filter((t) => t && !t.startsWith('-'))
      : [];
    recordSeen(shaped.body, named, base);
  }
  const repeatNote = shaped.suppressRepeatNote ? '' : (guard.note ?? '');
  pushToWindow('user', renderToolResult(resultHead + shaped.body + repeatNote + editMissNote + nudgeNote));
  if (nativeMode) conversationWindow[conversationWindow.length - 1].toolResult = { name, head: resultHead };
  if (name === 'full_view' && echo === null) {
    for (const m of conversationWindow) m.pinned = false;
    conversationWindow[conversationWindow.length - 1].pinned = true;
  }
  pushMessage('assistant', `[tool: ${name}(${paramPreview})]`);

  // CTA just delivered — tell the model it's done. This prevents the
  // "write then re-write to confirm" loop Gemma4 falls into.
  if (ctaJustDelivered) {
    pushToWindow('user', getPrompt('ctaDeliveredStop', { TARGET: st.ctaTarget }));
    log('INFO', 'cta_exit_hint', { target: st.ctaTarget });
  }

  // Capture facts from explore results — full result, no truncation
  if (name === 'explore' && result.length > 20) {
    // Split primary answer from auto-discovered related code
    const relatedIdx = result.indexOf('RELATED (auto-discovered');
    if (relatedIdx > 0) {
      gatheredFacts.push(result.substring(0, relatedIdx).trim());
      gatheredFacts.push('[Auto-discovered related code] ' + result.substring(relatedIdx));
    } else {
      gatheredFacts.push(result);
    }
  } else if (
    EVIDENCE_TOOLS.has(name) &&
    result.length > 20 &&
    !/^(0 matches|0 files match|Error:|Command exited)/.test(result)
  ) {
    // A miss is not evidence: "0 matches" must not count as progress, or the critic is lied to in
    // the other direction.
    // Whitespace is collapsed but the text is NOT cut here — `evidenceBlock` decides what fits,
    // and a fact cut to 400 characters before anyone asked is a fact that cannot be restored.
    evidenceFacts.push(`[${name} ${paramPreview}] ${result.replace(/\s+/g, ' ').trim()}`);
    if (evidenceFacts.length > EVIDENCE_MAX) evidenceFacts.shift();
  }

  st.totalToolCalls++;
  return 'next';
}
