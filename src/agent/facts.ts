/**
 * What the turn has FOUND: explore results, direct reads/searches, and the critic's rejected
 * directions — kept outside the conversation window so compression cannot erase them.
 */

import { activeContextTokens } from '../llm/manager.js';
import { log } from '../log.js';
import { guardBeginTurn } from '../tool-guard.js';
import { st } from './state.js';
import { criticEnabled, isUnchained } from './task.js';

export const gatheredFacts: string[] = [];
/**
 * Evidence from the DIRECT search/read tools, kept apart from `gatheredFacts` (which holds `explore`'s
 * curated prose, injected into the prompt whole).
 *
 * Reading code IS gathering evidence. Only `explore` results were ever recorded, so a turn that greps
 * and reads for itself was told `progress: insufficient — No facts gathered yet` after ten successful
 * calls that had already found the method, its caller and the branch at fault; the write critic, which
 * arms at >= 2 facts, never ran at all; and the judge stayed pessimistic for the whole turn. Observed on
 * a real bug-diagnosis run. These entries are short and capped — the judge needs to know WHAT was found,
 * not to re-read the files, and the accumulated-facts block in the prompt stays explore-only so this
 * costs no prompt budget.
 */
export const evidenceFacts: string[] = [];
/**
 * EVERY TOOL THAT RETURNS A FINDING, not the four that happened to be listed.
 *
 * `expand_method` was the loudest omission: a method body IS the fact a diagnosis turns on, and on one
 * measured session fifteen of them were fetched and none recorded anywhere — of 80 tool calls, two
 * (explore) reached the prompt durably, forty became 400-character judge-only snippets of which the
 * last twelve survived, and thirty-eight left no trace at all. Everything else lived in history, and
 * history was compressed on 29 of 51 rounds and trimmed to two messages three times. The model read
 * the method, reasoned about it, and four rounds later the bytes were gone.
 *
 * Actions are deliberately NOT here. `str_replace` and `bash` change the tree; what they did belongs
 * to the call ledger and the diff, and their output is the noisiest in the set.
 */
export const EVIDENCE_TOOLS = new Set([
  'read_file', 'read_files', 'grep', 'find_files',
  'expand_method', 'find_references', 'corpus_search', 'map_dependencies',
  'prefab_inspect', 'animator_inspect', 'jira_ticket',
  /**
   * THE MOST EXPENSIVE RESULT IN THE SYSTEM, and it was the least durable.
   *
   * A subagent is minutes of a whole separate agent's work returned as a paragraph — the best
   * evidence-per-token anything here produces, and the entire reason delegation helps a small window.
   * It was not recorded, so it lived in history and was compressed away like any tool output, and the
   * parent could lose the answer it had just paid the most for.
   */
  'subagent',
]);
/** Entries are held long and trimmed at RENDER time against the budget — see `evidenceBlock`. */
export const EVIDENCE_MAX = 60;
/**
 * What one finding may occupy, and what the whole block may.
 *
 * A FRACTION OF THE TOTAL WINDOW, never of what is free: a budget measured against headroom is most
 * generous when the window is emptiest, which is how a 22,000-character read ended up resident for a
 * whole turn and pushed a 40,000-token prompt to 43,996. 2.5% of the context is the same share at
 * every size — about 4,000 characters at 40k, about 100,000 at 1M — and one entry may take a quarter
 * of it, so no single body can crowd out the rest.
 */
export function evidenceBudgetChars(): number {
  const ctx = activeContextTokens();
  return Math.max(3_000, Math.floor((ctx || 32_000) * 0.1));
}

/** Reset per-turn counters on new user turn */
export function resetCounters(): void {
  st.exploreCallCount = 0;
  if (!criticEnabled()) log('INFO', 'critic_off', { why: isUnchained() ? 'AYIN_UNCHAINED' : 'default (AYIN_CRITIC unset)' });
  guardBeginTurn(); // repeat/deny/poll budget is per turn — see tool-guard.ts
  gatheredFacts.length = 0;
  evidenceFacts.length = 0;
  // NOT `st.evictionDigest`: it stands right after the system prompt, and dropping it moved every token after
  // it, so the first round of the next turn re-read the whole conversation. The next eviction replaces it.
  st.totalToolCalls = 0;
  directions.length = 0;
}


/** Direction tracking — the model is a pendulum. Each critic rejection adds a direction
 *  (what to avoid / what to try). Circle detection prevents oscillation.
 *  Max 5 direction changes in headless, 1 in interactive (then ask user). */
export const directions: string[] = [];
export const MAX_DIRECTIONS = 5;

/**
 * FACTS FOR A REVIEWER, NOT FOR RE-READING — the critic wants to know WHAT was found.
 *
 * `evidenceFacts` stores results uncut, because the prompt block decides at render time what fits and
 * a fact cut before anyone asked cannot be restored. Joining the whole store into a sub-call prompt was
 * harmless while every entry was clipped to 400 characters and is not now: sixty full file reads would
 * make a cheap check the most expensive call of the round.
 *
 * So it gets the head of each. A reviewer deciding "is this enough evidence" reads the shape of what
 * was gathered; it does not need the bodies, and it never did.
 */
export const REVIEW_FACT_CHARS = 400;
export const REVIEW_FACTS_MAX = 20;
export function factsForReview(): string[] {
  const all = [...gatheredFacts, ...evidenceFacts];
  return all.slice(-REVIEW_FACTS_MAX).map((f) => (
    f.length > REVIEW_FACT_CHARS ? `${f.slice(0, REVIEW_FACT_CHARS)} \u2026[head only]` : f
  ));
}

/**
 * WHAT THIS TURN HAS LEARNED, newest first, inside one budget.
 *
 * Newest first because a turn's most recent readings are what its next step is about, and because a
 * budget filled from the front would pin round one's findings and starve round twenty's. Each entry
 * is capped at a quarter of the block so one long method body cannot take the whole thing, and the
 * count of what did not fit is stated rather than hidden — a model that knows it is missing five
 * earlier findings can go and re-read them; one that does not, cannot.
 */
export function evidenceBlock(): string {
  if (evidenceFacts.length === 0) return '';
  const budget = evidenceBudgetChars();
  const perEntry = Math.max(400, Math.floor(budget / 4));
  const kept: string[] = [];
  let spent = 0;
  for (let i = evidenceFacts.length - 1; i >= 0; i--) {
    const raw = evidenceFacts[i];
    const entry = raw.length > perEntry ? `${raw.slice(0, perEntry)} \u2026[cut]` : raw;
    if (spent + entry.length > budget) break;
    kept.unshift(entry);
    spent += entry.length;
  }
  if (kept.length === 0) return '';
  const missing = evidenceFacts.length - kept.length;
  const head = `\n\nWhat you have READ this turn (${kept.length} of ${evidenceFacts.length} finding(s), `
    + `oldest first; these survive even after the messages carrying them are compressed away`
    + `${missing ? `; ${missing} earlier one(s) did not fit \u2014 re-read them if you need them` : ''}):\n`;
  return head + kept.map((e, i) => `${i + 1}. ${e}`).join('\n');
}
