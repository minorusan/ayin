/**
 * A reply with no tool call, while the turn still owes one: answered, once, in one way.
 *
 * It used to be DISCARDED — nothing pushed, the next round rebuilt from the same history. The same
 * input produces the same output, so that loops: one recorded run threw away 245 rounds in a row, and
 * the restart machinery in `lost.ts` exists largely to break the loop the discard made. Arguing with
 * the model in prose was the earlier failure, which is why this is one fixed sentence and a counter,
 * not a conversation.
 *
 * WHAT CHANGES BETWEEN ROUNDS is the point: the model sees its own reply, is told that nothing ran,
 * and the attempt number moves — so the next prompt is never the one that just failed.
 *
 * AND IT DOES NOT ACCUMULATE. A context thick with the model's own narration predicts more narration
 * (the reason the discard existed). So a second attempt REPLACES the first while it is still the tail
 * of the window: at most one failed reply is ever in view, and only the tail moves, which the prefix
 * cache does not care about.
 */

import { renderToolResult } from '../llm/manager.js';
import { log } from '../log.js';
import { getPrompt } from '../prompts.js';
import { HEADLESS } from '../ui.js';
import { conversationWindow } from './state.js';
import type { TurnState } from './turn-state.js';
import { pushToWindow } from './window.js';

/** The model's own words are kept, but a monologue is not worth the window. */
const REPLY_CHARS = 1_500;

export function answerNoCall(turn: TurnState, reply: string): void {
  const n = conversationWindow.length;
  if (n >= 2 && conversationWindow[n - 1].noCall && conversationWindow[n - 2].noCall) conversationWindow.length = n - 2;
  turn.noCallReplies++;
  log('INFO', 'no_call_note', { attempt: String(turn.noCallReplies), replyChars: String(reply.length), mutations: String(turn.mutations) });
  const said = reply.trim() || '(empty reply)';
  const before = conversationWindow.length;
  pushToWindow('assistant', said.length > REPLY_CHARS ? `${said.slice(0, REPLY_CHARS)} …` : said);
  // Merged into an unfinished turn instead of pushed: then it is not ours to remove next time.
  if (conversationWindow.length === before + 1) conversationWindow[before].noCall = true;
  pushToWindow('user', renderToolResult(getPrompt('noCallMade', {
    ATTEMPT: String(turn.noCallReplies),
    // Headless says so: a model that believes someone is reading keeps explaining to them.
    STATE: (HEADLESS ? 'This session is headless: nobody reads prose. ' : '')
      + (turn.mutations === 0
        ? 'Nothing has been changed this turn.'
        : `${turn.mutations} edit(s) have landed this turn.`),
  })));
  conversationWindow[conversationWindow.length - 1].noCall = true;
}
