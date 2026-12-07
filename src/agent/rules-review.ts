/**
 * THE RULES REVIEW — once per batch of edits, at the moment the turn would end.
 *
 * The repo's rules (`.ayin/ayin.md`, rules.ts) are first in every prompt and still lose to the work:
 * measured, a dense model wrote a tool with a stand-in fallback, a doubled heading and a `matchAll` that
 * throws — all three named or implied by rules it had in context the whole time. Reading them is not
 * checking against them. So before the report goes out, the model is handed the list of files it
 * changed and told to re-read them against the rules.
 *
 * Not per edit: mid-turn the file is half-written, and a reminder repeated every edit is skimmed.
 * Bounded by PROGRESS — it fires again only if new edits landed since the last review (a fix), and at
 * most RULES_REVIEW_MAX times a turn, so a model that keeps touching files cannot loop it. Asked at
 * BOTH exits: a reply (reply.ts) and `finish()` (finish.ts).
 */

import { resolve } from 'node:path';
import { addMessage } from '../ui.js';
import { log } from '../log.js';
import { getPrompt } from '../prompts.js';
import { getRules } from '../rules.js';
import { recordRaw } from '../session-record.js';
import { stopAwaitingOperator } from '../entangle/index.js';
import { displayPath } from '../edits/ledger.js';
import { TurnState, RULES_REVIEW_MAX } from './turn-state.js';
import { pushToWindow } from './window.js';

/** A landed edit — called from dispatch for every successful write_file / str_replace. */
export function noteRulesEdit(turn: TurnState, path: string): void {
  turn.rulesEditedPaths.add(resolve(path));
  turn.rulesEdits++;
}

/** New edits since the last review, rules present, budget left. */
export function rulesReviewDue(turn: TurnState): boolean {
  return !!getRules() && turn.rulesEdits > turn.rulesEditsReviewed
    && turn.rulesReviews < RULES_REVIEW_MAX && !stopAwaitingOperator();
}

/** Ask for it. The review is a new instruction, so it also re-opens the narration nudge. */
export function askRulesReview(turn: TurnState, round: number, via: 'reply' | 'finish', text: string): void {
  turn.rulesEditsReviewed = turn.rulesEdits;
  turn.rulesReviews++;
  // "I'll fix it" after a review is the answer to the review, not a stall: give it its nudge.
  turn.toolsAtNarrationNudge = -1;
  const files = [...turn.rulesEditedPaths].map((p) => `- ${displayPath(p, process.cwd())}`).join('\n');
  recordRaw(round, `${via} after edits — rules review asked`, text);
  log('INFO', 'rules_review', { round: String(round), via, files: String(turn.rulesEditedPaths.size), nth: String(turn.rulesReviews) });
  addMessage('system', `[rules review: checking ${turn.rulesEditedPaths.size} changed file(s) against the repo rules]`);
  pushToWindow('user', getPrompt('rulesReview', { FILES: files }));
}
