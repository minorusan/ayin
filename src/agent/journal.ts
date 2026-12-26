/**
 * The running turn, written down every round so a killed process can be picked up where it stopped.
 * The file and its rules live in `session-store.ts`; this is the agent's side of it.
 */

import { log } from '../log.js';
import { clearTurnJournal, saveSessionWindow, saveTurnJournal, type TurnJournal } from '../session-store.js';
import { HEADLESS } from '../ui/headless.js';
import { st, conversationWindow, type Message } from './state.js';

// `continues` is a mid-round flag about an unfinished reply; a restart begins a round, not half of one.
const snapshot = (): TurnJournal['window'] => conversationWindow.map(({ continues: _continues, ...m }) => m);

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
    window: snapshot(),
  });
}

/** The turn ended by a route the process survived — finished, refused, interrupted, errored. */
export function endTurnJournal(): void {
  if (!active) return;
  active = null;
  // The window first: a kill between the two leaves both, and the journal wins on resume.
  if (!HEADLESS) saveSessionWindow(snapshot());
  clearTurnJournal();
}

function putBack(window: TurnJournal['window']): number {
  conversationWindow.length = 0;
  for (const m of window) {
    if (typeof m.role !== 'string' || typeof m.content !== 'string') continue;
    conversationWindow.push(m as Message);
  }
  return conversationWindow.length;
}

/** The session as its last finished turn left it. Returns how many messages came back. */
export function restoreSessionWindow(window: TurnJournal['window']): number {
  const n = putBack(window);
  log('INFO', 'session_window_restored', { messages: String(n) });
  return n;
}

/**
 * Put an interrupted turn's window back, tool traffic and all, and remember its request so the turn
 * that continues it does not ask the question a second time. Returns how many messages came back.
 */
export function resumeInterruptedTurn(journal: TurnJournal): number {
  putBack(journal.window);
  st.resumedGoal = journal.goal;
  // Kept before its journal goes: a second restart, before the next turn, must find this work too.
  if (!HEADLESS) saveSessionWindow(snapshot());
  // The journal belonged to the session that died. This one writes its own from the next round on.
  clearTurnJournal(journal.sessionId);
  log('INFO', 'turn_resumed', { from: journal.sessionId, round: String(journal.round), messages: String(conversationWindow.length) });
  return conversationWindow.length;
}
