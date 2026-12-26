/**
 * Interrupts, queued operator messages and the live-run ticker — how the outside world reaches a
 * running turn.
 */

import { userMessageStamp } from './clock.js';
import { currentTrace } from '../trace.js';
import { cancelActiveThinking } from '../connection.js';
import { llmChat, rereadIsCostly } from '../llm/manager.js';
import { cancelActiveToolExecution } from '../tools.js';
import { pushMessage } from '../summary.js';
import { addMessage, setAgentStatus, escapeBlessedTags, updateToolProgress } from '../ui.js';
import { theme } from '../ui/theme.js';
import { log } from '../log.js';
import { getPrompt } from '../prompts.js';
import { cancelAllRuns, currentRuns, onRunsChanged } from '../runs.js';
import { st, conversationWindow, queuedUserInputs } from './state.js';
import { pushToWindow } from './window.js';

/**
 * The status line, painted from what is actually running.
 *
 * A tool that prints nothing is indistinguishable from one that has hung, and the operator's only move
 * then is to kill it. `runs.ts` re-publishes every live run once a second with its elapsed time and the
 * last thing it said, so "nothing is happening" becomes "bash 23s — still running" at worst and the
 * real work at best.
 *
 * SUBSCRIBED ONCE, not per turn: a subscription taken at the top of `runAgentTurn` would have to be
 * released at every one of its returns, and the one that gets missed leaks a listener per turn.
 */
/**
 * A running tool's notes as a card body: the gutter rule the finished card uses, then the elapsed
 * clock on its own line so the reader can see it is still moving between notes.
 *
 * The tail, not the head — the last thing a tool said is the thing worth reading, and a 40-note run
 * would otherwise push its own present off the top of the card.
 */
export const PROGRESS_LINES = 8;
export function renderRunProgress(notes: string, secs: number): string {
  const all = notes.split('\n').filter(Boolean);
  const shown = all.slice(-PROGRESS_LINES);
  const hidden = all.length - shown.length;
  const body = shown.map((l) => `{${theme.faint}-fg}│{/} {${theme.diffCtx}-fg}${escapeBlessedTags(l)}{/}`);
  if (hidden > 0) {
    body.unshift(`{${theme.faint}-fg}│{/} {${theme.dim}-fg}… ${hidden} earlier note(s){/}`);
  }
  body.push(`{${theme.faint}-fg}╰{/} {${theme.dim}-fg}${secs}s · still running{/}`);
  return body.join('\n');
}

let runTickerInstalled = false;
export function installRunTicker(): void {
  if (runTickerInstalled) return;
  runTickerInstalled = true;
  onRunsChanged((runs) => {
    if (runs.length === 0) return;
    setAgentStatus(runs.map((r) => {
      const secs = Math.round(r.ms / 1000);
      return `${r.tool} ${secs}s${r.note ? ` — ${r.note.slice(0, 60)}` : ' — still running'}`;
    }).join(' · '));

    /**
     * AND INTO THE CARD, WHOLE.
     *
     * The status bar is one line that the next tick overwrites, clipped at 60 characters — on a
     * subagent that ran 133 seconds the operator saw `subagent 133s — The previous str_replace failed
     * due to content mismatch. I h…` and nothing else: half a sentence, and the four minutes before it
     * gone. A long tool needs its history somewhere that keeps it, which is its own card.
     *
     * ONE RUN ONLY. `updateLastTool` replaces the last tool body, so with several live at once their
     * progress would overwrite each other under whichever header came last. Parallel subagents are off
     * by default; when they are on, the status line above still shows all of them and the cards stay
     * quiet rather than lying about which tool is speaking.
     */
    if (runs.length !== 1) return;
    const only = runs[0];
    if (!only.notes) return;
    const secs = Math.round(only.ms / 1000);
    updateToolProgress(renderRunProgress(only.notes, secs));
  });
}

export function interruptAgent(): void {
  st.interrupted = true;
  // EVERY LIVE RUN, NOT JUST THE ONE `activeToolCancel` HAPPENS TO POINT AT. That single handle was set
  // by the last `execAsync` to start, so with several runs live — which is what parallel subagents are
  // for — stopping the turn stopped one of them and orphaned the rest. `runs.ts` knows all of them.
  const stopped = cancelAllRuns('the operator interrupted the turn');
  st.turnAbort.abort('the operator interrupted the turn');
  st.immediateCancel = cancelActiveThinking() || cancelActiveToolExecution() || stopped > 0 || st.immediateCancel;
}

/** What is running right now — for `/status`, and for anything that wants to look in mid-turn. */
export function runningTools(): ReturnType<typeof currentRuns> {
  return currentRuns();
}

/** Queued messages a PERSON sent (typed, or `ayin session send`), as opposed to a background run's notice. */
const fromOperator = new Set<string>();

export function enqueueAgentMessage(message: string, opts: { operator?: boolean } = {}): void {
  queuedUserInputs.push(message);
  if (opts.operator) fromOperator.add(message);
  log('INFO', 'agent_message_queued', { length: String(message.length) });

  // If the model is currently thinking, abort that request so the next round
  // can incorporate the new user guidance immediately. Not on a long conversation: aborted while the
  // server is still reading it, the read starts over (2.8 minutes lost, then 6.2 more), and the round
  // in flight ends sooner than that. The message is drained before the next round either way.
  if (!rereadIsCostly() && cancelActiveThinking()) {
    st.nudgeForQueuedMessage = true;
  }
}

export function drainQueuedMessages(): number {
  const taken: string[] = [];
  while (queuedUserInputs.length > 0) {
    const message = queuedUserInputs.shift()!;
    const fromOperatorNow = fromOperator.delete(message);
    st.currentGoal = message;
    pushToWindow('user', fromOperatorNow ? `${userMessageStamp()}\n${message}` : message);
    pushMessage('user', message);
    taken.push(message);
  }
  // The listener this used to notify is gone with the mechanism that needed it: a review comment or a
  // ticket question folded into a running turn had to flip from `pending` to `working` when the turn
  // absorbed it, and neither is a turn in this session any more (diff/runner.ts, sprint/runner.ts). A
  // typed message still drains exactly as before; nothing was left listening for the fact.
  if (taken.length > 0) log('INFO', 'agent_messages_drained', { count: String(taken.length) });
  return taken.length;
}

/**
 * A MESSAGE QUEUED INTO A TURN THAT THEN ENDED WAS NEVER READ.
 *
 * The queue drains at the top of a round, so a turn that ends before its next round — a denial, a
 * cancelled prompt, a finish — leaves the message queued with nothing to start another turn. Measured:
 * "Stop — don't delete the backups again" sent mid-turn, the turn ended on the cancelled `rm`, the
 * session went idle and the instruction sat unread. The operator's messages are taken out here and run
 * as the next turn; a background run's notice stays queued for whichever turn comes next, as before.
 */
export function takeStrandedOperatorMessages(): string[] {
  const taken = queuedUserInputs.filter((m) => fromOperator.has(m));
  if (!taken.length) return [];
  const rest = queuedUserInputs.filter((m) => !fromOperator.has(m));
  queuedUserInputs.splice(0, queuedUserInputs.length, ...rest);
  for (const m of taken) fromOperator.delete(m);
  log('INFO', 'agent_messages_stranded_run', { count: String(taken.length) });
  return taken;
}

export async function handleInterrupt(userInput: string, roundsSoFar: number): Promise<void> {
  // The round and its turn say how they ended (`trace.ts` TraceStatus); the flags are cleared below.
  const t = currentTrace();
  const how = st.immediateCancel ? 'canceled' : 'interrupted';
  t.status(how);
  t.root().status(how);
  if (st.immediateCancel) {
    setAgentStatus('');
    addMessage('system', 'Cancelled.');
    st.immediateCancel = false;
    st.interrupted = false;
    return;
  }

  log('INFO', 'agent_interrupted', { round: String(roundsSoFar) });
  addMessage('system', 'Interrupted. Summarizing...');
  setAgentStatus('Summarizing interrupted work...');

  st.interrupted = false;

  try {
    const recentWork = conversationWindow
      .slice(-6)
      .map(m => `${m.role}: ${m.content.substring(0, 300)}`)
      .join('\n');

    const summary = await llmChat([{
      role: 'user',
      content: getPrompt('interruptReport', {
        TASK: userInput,
        ROUNDS: String(roundsSoFar),
        RECENT_WORK: recentWork,
      }),
    }]);

    if (st.interrupted) {
      setAgentStatus('');
      addMessage('system', 'Cancelled.');
      return;
    }

    setAgentStatus('');
    addMessage('assistant', summary);
    pushToWindow('assistant', summary);
    pushMessage('assistant', summary);
    // updateSummary disabled — was hallucinating
  } catch {
    setAgentStatus('');
    addMessage('system', `Interrupted after ${roundsSoFar} rounds.`);
  }
}
