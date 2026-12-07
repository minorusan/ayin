/**
 * The running turn, written down every round so a killed process can be picked up where it stopped.
 * The file and its rules live in `session-store.ts`; this is the agent's side of it.
 */

import { log } from '../log.js';
import { clearTurnJournal, saveTurnJournal, type TurnJournal } from '../session-store.js';
import { st, conversationWindow, type Message } from './state.js';

let active: { goal: string; startedAt: string } | null = null;

export function beginTurnJournal(goal: string): void {
  active = { goal, startedAt: new Date().toISOString() };
  saveTurnProgress(0);
}

/** Called at the top of every round: what is on disk is always the state the next model call starts from. */
export function saveTurnProgress(round: number): void {
  if (!active) return;
  saveTurnJournal({
    cwd: process.cwd(),
    goal: active.goal,
    round,
    startedAt: active.startedAt,
    // `continues` is a mid-round flag about an unfinished reply; a restart begins a round, not half of one.
    window: conversationWindow.map(({ continues: _continues, ...m }) => m),
  });
}

/** The turn ended by a route the process survived — finished, refused, interrupted, errored. */
export function endTurnJournal(): void {
  if (!active) return;
  active = null;
  clearTurnJournal();
}

/**
 * Put an interrupted turn's window back, tool traffic and all, and remember its request so the turn
 * that continues it does not ask the question a second time. Returns how many messages came back.
 */
export function resumeInterruptedTurn(journal: TurnJournal): number {
  conversationWindow.length = 0;
  for (const m of journal.window) {
    if (typeof m.role !== 'string' || typeof m.content !== 'string') continue;
    conversationWindow.push(m as Message);
  }
  st.resumedGoal = journal.goal;
  // The journal belonged to the session that died. This one writes its own from the next round on.
  clearTurnJournal(journal.sessionId);
  log('INFO', 'turn_resumed', { from: journal.sessionId, round: String(journal.round), messages: String(conversationWindow.length) });
  return conversationWindow.length;
}
