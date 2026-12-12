/**
 * How a turn ends without a normal answer: the headless handoff note, the max-rounds self-audit,
 * and where diagnostic reports are written.
 */

import { waiveReadOnce } from '../tools/readGuard.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { llmChat, parseToolCalls } from '../llm/manager.js';
import { getTool } from '../tools.js';
import { addMessage, HEADLESS } from '../ui.js';
import { log } from '../log.js';
import { verifyAttempts } from '../skeptic-pass.js';
import { lostReport, restartDepth, restartExhausted, unverifiedReport } from '../lost.js';
import { carryPlanIntoRestart } from '../plan/index.js';
import { getPrompt } from '../prompts.js';
import { finishPlanProgress } from '../plan/progress.js';
import { st, conversationWindow } from './state.js';
import { handleInterrupt } from './control.js';
import { gatheredFacts, evidenceFacts, directions } from './facts.js';
import { buildMessages } from './prompt.js';
import { treeDiff, treeChangedFiles } from './tree.js';
import { TurnState } from './turn-state.js';
import { pushToWindow } from './window.js';

/**
 * WHERE A REPORT GOES — and it is NEVER the working tree.
 *
 * ayin's own diagnostics are not the user's work. Written to `process.cwd()` they land in the
 * repository being edited, where they show up in `git status`, get swept into `git add -A`, and appear
 * in any diff cut from the tree — an agent quietly adding untracked files to someone's project and
 * then handing back a change that contains them. Measured on a real run: a submitted diff of **32,762
 * bytes over three files**, of which the actual fix was two lines and the rest was two report files
 * this loop had written. The model could not have removed them; it never knew they existed.
 *
 * `~/.ayin-cli` is where every other durable thing already lives — artifacts, logs, history — so the
 * report still outlives the process, which was the whole point of writing it down. Failing to write
 * one is never a reason to skip the restart: the report is evidence, not the mechanism.
 */
export function reportPath(name: string): string {
  const dir = join(homedir(), '.ayin-cli', 'reports');
  mkdirSync(dir, { recursive: true });
  return join(dir, name);
}

/** Handoff note — ALWAYS written in headless mode on exit, regardless of reason. */
export async function writeHandoff(reason: string, userInput: string, round: number, maxRounds: number): Promise<void> {
  if (!HEADLESS) return;

  // The handoff is what a human or the NEXT agent reads to learn what this run established. It used to
  // count `gatheredFacts` alone — explore results — and so printed "No facts gathered." after a run
  // that had made 19 successful searches and reads and written a correct diagnosis. A self-audit that
  // understates the work is the same defect as a tool that understates its output.
  const evidence = [...gatheredFacts, ...evidenceFacts];
  const factsPreview = evidence.length > 0
    ? `\nEvidence gathered (${evidence.length}: ${gatheredFacts.length} explore, ${evidenceFacts.length} direct read/search):\n` +
      evidence.map((f, i) => `  ${i + 1}. ${f.substring(0, 100)}`).join('\n')
    // "nothing was read" after four git commands understates the work, the defect named above: bash is
    // an action and is not recorded as evidence (see EVIDENCE_TOOLS), so say exactly that.
    : st.totalToolCalls > 0
      ? `\nNo read/search evidence recorded — the ${st.totalToolCalls} tool call(s) were actions (bash, edits), whose output is not kept as evidence.`
      : '\nNo evidence gathered — no tool was called.';

  const directionsPreview = directions.length > 0
    ? `\nDirections tried: ${directions.map(d => d.substring(0, 80)).join('; ')}`
    : '';

  // `round 3/Infinity` is what an uncapped budget prints if the denominator is not guarded.
  const budget = Number.isFinite(maxRounds) ? `round ${round}/${maxRounds}` : `round ${round}`;
  process.stdout.write(`\n--- HANDOFF (${reason}, ${budget}) ---\n`);
  process.stdout.write(`Original prompt: ${userInput.substring(0, 200)}\n`);
  process.stdout.write(`CTA: ${st.ctaTarget || '(none detected)'} — ${st.ctaDelivered ? 'DELIVERED' : 'NOT DELIVERED'}\n`);
  process.stdout.write(`Tool calls: ${st.totalToolCalls} (explore: ${st.exploreCallCount})\n`);
  process.stdout.write(factsPreview + '\n');
  process.stdout.write(directionsPreview + '\n');
  process.stdout.write('--- END HANDOFF ---\n');
}

export async function handleMaxRounds(userInput: string, maxRounds: number): Promise<void> {
  log('INFO', 'agent_interrupted', { round: String(maxRounds), reason: 'max_rounds' });

  await writeHandoff('max_rounds', userInput, maxRounds, maxRounds);

  if (HEADLESS) {
    try {
      const recentWork = conversationWindow
        .slice(-10)
        .map(m => `${m.role}: ${m.content.substring(0, 400)}`)
        .join('\n');

      const reflection = await llmChat([{
        role: 'user',
        content: getPrompt('selfAudit', {
          TASK: userInput,
          MAX_ROUNDS: String(maxRounds),
          RECENT_WORK: recentWork,
        }),
      }]);

      process.stdout.write('\n--- SELF-AUDIT ---\n');
      process.stdout.write(reflection + '\n');
      process.stdout.write('--- END AUDIT ---\n');
    } catch {
      process.stdout.write(`\n[max rounds (${maxRounds}) reached — task incomplete]\n`);
    }
    return;
  }

  await handleInterrupt(userInput, maxRounds);
}

/**
 * Everything after the round loop: an unchecked plan phase, a headless deliverable never written, and
 * the reports for a turn that ran out of verification budget or got lost. Returns the prompt to
 * RELAUNCH the turn with (a headless restart after a clap), or null when the turn is over.
 */
export async function afterLoop(turn: TurnState, userInput: string, maxRounds: number): Promise<string | null> {
  /**
   * ANY PHASE THE TURN NEVER CHECKED, CHECKED NOW.
   *
   * The primary seam is the return of a `subagent` call, which is where a phase actually ends — but
   * `planContext.txt` tells an agent without that tool to work the phases itself, and a turn that
   * took that path would reach here with every check unrun. So the last thing before the turn wraps
   * up is the one honest question the plan can still answer: did the commands it said would prove
   * this work, work. After the loop, so nothing here can extend it; before the answer is presented,
   * so a failure is reported rather than discovered tomorrow.
   */
  const unchecked = await finishPlanProgress(st.turnAbort?.signal);
  if (unchecked) addMessage('system', unchecked);

  // CTA last chance — if we hit max rounds without delivering, force one final write
  if (HEADLESS && st.ctaTarget && !st.ctaDelivered && gatheredFacts.length > 0) {
    log('WARN', 'cta_force_write', { target: st.ctaTarget, factCount: String(gatheredFacts.length) });
    addMessage('system', `[max rounds — forcing final write to ${st.ctaTarget}]`);

    // Ask the model to write whatever it has
    pushToWindow('user', getPrompt('ctaForceWrite', { TARGET: st.ctaTarget }));
    try {
      const finalResponse = await llmChat(buildMessages(maxRounds - 1, maxRounds));
      const finalCall = parseToolCalls(finalResponse).toolCalls[0] ?? null;
      if (finalCall && finalCall.name === 'write_file') {
        const tool = getTool('write_file');
        if (tool) {
          /**
           * The read-before-overwrite guard is WAIVED for this one write, and the result is CHECKED.
           *
           * Waived because this write is forced by the system, not chosen by the model: if the target
           * already exists and was never read, a refusal here means the headless run ends having
           * delivered nothing — worse than the overwrite the guard is protecting against.
           *
           * Checked because this branch used to set `ctaDelivered = true` on a call whose result it
           * discarded, so any failure to write was reported in the log as a delivery. That was latent
           * before (a full disk, a bad path) and the guard would have made it reachable on a normal run.
           */
          waiveReadOnce(String(finalCall.params.path ?? st.ctaTarget));
          const wrote = await tool.execute(finalCall.params);
          if (wrote.trimStart().startsWith('Error:')) {
            log('WARN', 'cta_force_write_failed', { target: st.ctaTarget, error: wrote.split('\n')[0].slice(0, 200) });
          } else {
            st.ctaDelivered = true;
            log('INFO', 'cta_force_delivered', { target: st.ctaTarget });
          }
        }
      }
    } catch {}
  }

  /**
   * THE CLAP LANDED — the loop was broken because the agent had stopped doing anything.
   *
   * Interactive is an EXIT WITH A REPLY: there is an operator here, and handing them what it did and
   * what it could not prove is worth more than a restart they did not ask for.
   *
   * Headless is a RESTART IN PLACE. `runAgentTurn` already clears the window, the ledger, the file
   * views, the echo table, the skeptic state and the subagents at its top — that IS sober. Same
   * process, so nothing depends on how ayin was launched, which matters wherever the parent
   * command is not ours to re-issue. The new prompt is the original plus the report:
   * the next agent starts with something rather than from nothing, which was the whole point.
   *
   * THE CHAIN IS BOUNDED — see `RESTART_MAX`. This comment used to claim `clapsUsed()` capped it at
   * one; `clapsUsed` was never imported, and `claps` is zeroed by `beginLostTurn` at the top of the
   * relaunched turn, so nothing bounded anything. Measured consequence: a chain of twelve restarts, four
   * hours of wall clock, not one edit. A restart is a whole attempt, so an unbounded chain is an
   * unbounded run wearing the costume of a recovery.
   */
  /**
   * THE VERIFICATION BUDGET RAN OUT. Report and stop — no restart.
   *
   * Deliberately NOT a clap. A clap says "you are going in circles, here is a clean context, try
   * again"; this says "you changed something, you could not establish whether it works, and a fourth
   * attempt is not going to differ from the third". The work is kept — the patch is collected from the
   * tree regardless — and what is handed back is the state of the evidence rather than a verdict.
   */
  if (st.verificationExhausted) {
    const changedRows = treeChangedFiles();
    const changed = changedRows === null ? null : changedRows.map((f) => f.path);
    let diff = treeDiff() ?? '';
    const report = unverifiedReport(st.originalGoal || userInput, changed, diff, verifyAttempts(), st.verificationAccount);
    try { writeFileSync(reportPath('ayin-unverified-report.md'), report); } catch { /* the report is evidence, not the mechanism */ }
    log('WARN', 'verify_exhausted_exit', { attempts: String(verifyAttempts()), changed: changed === null ? 'unreadable' : String(changed.length) });
    addMessage('assistant', report);
    if (HEADLESS) pushToWindow('assistant', report);
    return null;
  }

  if (st.lostAtRound >= 0) {
    const lostRows = treeChangedFiles();
    const changed = lostRows === null ? null : lostRows.map((f) => f.path);
    let diff = treeDiff() ?? '';
    /**
     * THE ORIGINAL TASK, NEVER THE COMPOSED ONE — or the report eats itself.
     *
     * A restart runs `runAgentTurn(originalTask + report)`, so on the NEXT clap `userInput` already
     * contains the previous report. Writing that under "## The task" nests each report inside the one
     * before it and the prompt doubles every restart. Measured: after eight restarts the report file
     * was 493,324 bytes against a 40,000-token window — the relaunched agent was handed a recursive
     * nesting doll, the window trimmed it to rubble, and it fell back to the only thing still legible.
     * Every "the mandate does not convince the model" reading of that run was wrong: the mandate was
     * never intact by the time the model saw it.
     */
    // AUDIENCE, NOT DECORATION — see `lostReport`. Headless restarts, so this document IS the next
    // turn's prompt and carries the mandate. Interactive exits with a reply and starts no successor, so
    // the operator gets the facts and no "your job" paragraph written for a machine. Composed once:
    // `lostReport` folds this attempt's dead ends into the run's ledger as a side effect.
    const report = lostReport(st.originalGoal || userInput, changed, diff, st.lostWhy, HEADLESS ? 'agent' : 'operator', turn.lostAccount || turn.lastDiscardedReply);
    if (!HEADLESS) {
      addMessage('assistant', report);
      log('INFO', 'agent_lost_exit', { round: String(st.lostAtRound), changed: changed === null ? 'unreadable' : String(changed.length) });
      return null;
    }
    try { writeFileSync(reportPath('ayin-lost-report.md'), report); } catch { /* a report that cannot be written is not a reason to skip the restart */ }
    /**
     * OUT OF RESTARTS. Report and stop — do not relaunch into a thirteenth identical attempt.
     *
     * Nothing is thrown away: the report is on disk and the tree is whatever the run left in it, which
     * is where a patch is collected from. What ends is the treadmill.
     */
    if (restartExhausted()) {
      log('WARN', 'agent_lost_exhausted', { round: String(st.lostAtRound), depth: String(restartDepth()), changed: changed === null ? 'unreadable' : String(changed.length) });
      /**
       * NO SUCCESSOR HERE EITHER, so the same correction as the interactive exit above. This branch
       * exists precisely because the treadmill is over: nothing is relaunched, and the "## Your job —
       * take a different route" paragraph is then addressed to nobody while being emitted as the run's
       * final answer. The facts stand; the mandate goes.
       *
       * `report` above keeps its mandate on purpose — that is the copy on disk, and a later attempt,
       * by a person or by another run, is exactly who reads `ayin-lost-report.md`.
       */
      const final = lostReport(st.originalGoal || userInput, changed, diff, st.lostWhy, 'operator', turn.lostAccount || turn.lastDiscardedReply);
      addMessage('assistant', final);
      if (HEADLESS) pushToWindow('assistant', final);
      return null;
    }
    log('WARN', 'agent_lost_relaunch', { round: String(st.lostAtRound), changed: changed === null ? 'unreadable' : String(changed.length), depth: String(restartDepth()) });
    addMessage('system', `lost at round ${st.lostAtRound} (${st.lostWhy}) — restart ${restartDepth()} with a report and a narrowed mandate`);
    carryPlanIntoRestart();
    st.lostAtRound = -1;
    return `${userInput}\n\n---\n\n${report}`;
  }

  log('WARN', 'max_rounds_reached', { maxRounds: String(maxRounds), ctaDelivered: String(st.ctaDelivered) });
  await handleMaxRounds(userInput, maxRounds);
  return null;
}
