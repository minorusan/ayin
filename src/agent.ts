/**
 * Agent loop — the core execution cycle. Entry point; the loop itself lives in `src/agent/`.
 *
 * Flow:
 *   1. User input arrives
 *   2. LLM gets: system prompt + window + the volatile session block
 *   3. Parse response for tool calls
 *   4. If tool call: execute, feed result back, goto 2
 *   5. If plain text: the answer (interactive) or a nudge towards finish() (headless)
 *
 * Module map (`src/agent/`):
 *   state.ts    shared mutable state (`st`), the conversation window, the input queue
 *   turn.ts     `runAgentTurn` — one turn: setup, the round loop, what happens after it
 *   control.ts  interrupts, queued operator messages, the live-run ticker
 *   task.ts     per-task setup: CTA, project kind, round cap, research grounding, session sync
 *   prompt.ts   one round's prompt: stable system message + window + volatile block
 *   window.ts   the window: clip, dedupe, compress, trim to the live context
 *   ledger.ts   the call ledger rendered into every round
 *   facts.ts    explore results, direct evidence, rejected directions
 *   critic.ts   the write critic and circle detection
 *   tree.ts     the working tree: what THIS RUN changed, and the handover diff
 *   endings.ts  headless handoff note, max-rounds self-audit, report paths
 */

import { formatTurnTimings, resetTurnTimings } from './timing.js';
import { HEADLESS } from './ui/headless.js';
import { resetUsageBaseline } from './llm/manager.js';
import { addMessage, setAgentState } from './ui.js';
import { resetSkepticRun } from './skeptic-pass.js';
import { resetLost } from './lost.js';
import { getSessionId } from './session-store.js';
import { flushTraces, inSpan, setSessionAttr } from './trace.js';
import { st } from './agent/state.js';
// Registers the guard table with the trace (side effect): see agent/guards.ts.
import './agent/guards.js';
import { beginRunAttribution } from './agent/tree.js';
import { runAgentTurn } from './agent/turn.js';

// The public surface, unchanged by the split: app.ts, background.ts and the check:* gates import these.
export { interruptAgent, runningTools, enqueueAgentMessage, takeStrandedOperatorMessages } from './agent/control.js';
export { getMaxRounds, isUnchained, criticEnabled } from './agent/task.js';
export { clipForWindow, recordSlashTurn, restoreConversation, dedupeRepeatedResults, compressOldest, trimToContext } from './agent/window.js';
export { buildMessages } from './agent/prompt.js';
export { resetCallLedger, resetSessionLedger, noteRanCall, renderCallLedger } from './agent/ledger.js';

/**
 * One turn, with its phases measured.
 *
 * The tally is printed from a `finally` so an INTERRUPTED or FAILED turn still says where its time
 * went — those are the turns most worth measuring, and the ones a wrapper around the happy path
 * loses. It stays silent unless the turn as a whole crossed the long-operation threshold: a marker
 * that fires every turn is a marker nobody reads.
 */
export async function runAgent(userInput: string): Promise<void> {
  resetTurnTimings();
  resetLost();
  resetSkepticRun();
  beginRunAttribution();
  st.originalGoal = userInput;
  // A new turn is not "the last prompt plus a tool result", so the growth arithmetic starts over —
  // otherwise the first call of turn two would price the whole new prompt as something a tool added.
  resetUsageBaseline();
  try {
    // The turn is the trace root (`trace.ts`): every model call and tool run below nests under it.
    await inSpan('agent', 'agent-turn', async (span) => {
      span.input(userInput);
      span.set('session.id', getSessionId() ?? undefined);
      setSessionAttr('sessionId', getSessionId());
      await runAgentTurn(userInput);
    });
  } finally {
    /**
     * THE TURN IS OVER, SO SAY SO — the indicator had no way to learn that.
     *
     * `setAgentState` is only ever called to start something: `Running <tool>(…)` before each call,
     * `Thinking…` by the wait narrator. Nothing set it back, and `handleInput` clears it only on the
     * ERROR path — so a turn that ended the way turns are supposed to end left the last state painted
     * and its clock running. `finish` is the last tool of every successful turn, so what the operator
     * was left looking at was `◀ Running finish(summary=VERIFIED: …) 4m19s`, ticking, minutes after the
     * answer had been printed above it. Reported as "he was working on something hard after finish()".
     *
     * Here rather than at the call site because this `finally` is the one funnel every ending goes
     * through — finished, failed, interrupted — which is the same argument that already put the timing
     * tally in it.
     */
    setAgentState('idle');
    // The TUI shows one faint line (full table in Ctrl+S); headless has no Ctrl+S, so it gets the table.
    const tally = formatTurnTimings();
    if (tally) {
      if (HEADLESS) addMessage('system', tally.full);
      else addMessage('system', tally.brief, { interim: true });
    }
    // Capped: a slow tracing backend costs the turn at most this, and the spool keeps what is unsent.
    await flushTraces(3_000).catch(() => {});
  }
}
export { restoreSessionWindow, resumeInterruptedTurn } from './agent/journal.js';
