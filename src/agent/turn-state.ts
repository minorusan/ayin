/**
 * Per-TURN state of the agent loop — the flags and counters `runAgentTurn` used to hold as ~25 local
 * `let`s. One object, created fresh by every `runAgentTurn` call (a restart is a new call, so it gets a
 * new one), passed to the modules that the turn was split into.
 */

import type { RequestKind } from '../plan/index.js';
import { renderToolResult, type ThinkReason } from '../llm/manager.js';
import { HEADLESS } from '../ui.js';
import { log } from '../log.js';
import { LOST_ACCOUNT_REQUEST, restartExhausted } from '../lost.js';
import type { ParseAllResult } from '../parser.js';
import { pushToWindow } from './window.js';

/**
 * How a piece of the turn tells the round loop what to do next — the loop's own `continue` /
 * `break roundLoop` / `return`, which an extracted function cannot execute itself.
 *
 *   next      the next tool call in this batch (the batch loop's bare `continue`, or falling through)
 *   continue  the next ROUND (`continue roundLoop`)
 *   break     leave the round loop and run what follows it (`break roundLoop`)
 *   return    the turn is over (`return` from `runAgentTurn`)
 */
export type Flow = 'next' | 'continue' | 'break' | 'return';

/** What one round hands to the code that handles its reply. */
export interface RoundCtx {
  userInput: string;
  maxRounds: number;
  /** The raw model reply. */
  response: string;
  parsed: ParseAllResult;
}

export function newTurnState() {
  return {
    /** The round being run. The loop variable; QA and the critic may wind it back to grant a runway. */
    round: 0,
    // Per TURN, not per session: a second question legitimately searches again from scratch.
    toolUseCounts: new Map<string, number>(),
    /** Calls of a tool that returned NOTHING NEW this turn — an error, or bytes already seen. */
    toolBarrenCounts: new Map<string, number>(),
    /** Edits that actually landed this turn. A text-only reply means different things with and without one. */
    mutations: 0,
    /**
     * Replies in a row that carried no tool call.
     *
     * COUNTED, not inferred from the window, and that distinction cost a 10-instance run. The exit used
     * to ask whether conversationWindow[length-2] was an assistant text. Then the retry below started
     * pushing a USER message between the two assistant replies — so the entry at that offset was never
     * an assistant text again, the condition was permanently false, and the loop could not end. Every
     * instance ran to its 40-minute ceiling and was killed. A counter cannot be shifted by anything
     * written to the window.
     */
    consecutiveText: 0,
    /** The last prose printed this turn — QA's shape check reads it when the final round said nothing new. */
    lastPrintedText: '',

    /** How many times a text-only turn may be refused because the entangled design is unsatisfied. */
    adoptionNudges: 0,
    /** Rounds discarded in a row for running no tool while working. Reset by any tool call. */
    workingRetries: 0,
    /** Replies in a row with no tool call; the number the no-call note states. Reset by any call. */
    noCallReplies: 0,
    /**
     * The last reply thrown away for carrying no tool call — kept because on a question it is the answer.
     *
     * The discard is right: narrating is not working, and `finish()` is the only exit. But the clap that
     * three of them trigger then ends the turn, and the agent's own words were the one thing the operator
     * wanted. See `lostReport`.
     */
    lastDiscardedReply: '',
    /** The clap's last word was asked for (see `askForLastWord` below), and what came back. */
    lostAccountAsked: false,
    lostAccount: '',
    /** The operator refused a call: the next reply answers them and ends the turn. */
    declined: false,
    /** The diagnosis handover happens ONCE per turn — see the block that uses it. */
    pictureAsked: false,
    /** Set between asking for the picture and receiving it, so the next reply is read as the brief. */
    awaitingPicture: false,
    fullViewServed: false,
    /**
     * The NEXT model call thinks, and why — set by what just happened, consumed by that one call. A turn
     * opens with the operator's prompt, so the first round thinks; after that only a round that reads a
     * full view or a FAILED edit's result does. Every other round (grep, read, tool follow-ups) does not.
     */
    thinkNext: 'user-prompt' as ThinkReason | null,
    /** `full_view` calls served since the last landed edit — capped at FULL_VIEWS_PER_EDIT (admit.ts). */
    fullViewsSinceEdit: 0,
    verifyAsked: false,
    verifyTurns: 0,
    sheetIds: [] as string[],
    continuingReply: false,
    /** This round's reply was continued and made no call: it is judged as it is, not verified again. */
    replyStands: false,
    deferralNudges: 0,
    unwrittenClaimNudges: 0,
    /** "I'll rewrite that now." — announced, never acted. One nudge; see src/announced.ts. */
    announcedNudges: 0,
    /** `toolsRunThisTurn` at the last narration nudge; another is available only after a tool ran. */
    toolsAtNarrationNudge: -1,
    /** Files written this turn, and how many edits the last rules review saw — see rules-review.ts. */
    rulesEditedPaths: new Set<string>(),
    rulesEdits: 0,
    rulesEditsReviewed: 0,
    rulesReviews: 0,
    /** What the operator's message asks for when triage did not say — see `turn-kind.ts`. */
    kindGuess: null as RequestKind | null,
    /** A hand-run `flutter create` for a new app, redirected to `scaffold` once. See src/new-project-guard.ts. */
    scaffoldRedirects: 0,
    /** "Let me write the report." — answered once, then let through. See the discard branch below. */
    reportNudges: 0,
    // Did this turn actually DO anything? A turn that ran a tool has produced something the operator
    // did not have; its closing "you should also check X" is a caveat, not a dodge.
    toolsRunThisTurn: 0,

    /** How much the design had absorbed at the last nudge, so progress can clear the stall counter. */
    lastImplemented: -1,
  };
}

export type TurnState = ReturnType<typeof newTurnState>;

/**
 * THE CLAP'S LAST WORD — one round, asked once. See `LOST_ACCOUNT_REQUEST`.
 *
 * Only when the turn is about to END with a report a PERSON reads: interactive always exits, and
 * headless exits only once the restarts are spent. A headless clap that is going to relaunch spends
 * the round on the restart instead, and the successor is handed a mandate rather than the previous
 * agent's narration — which is how a restart re-derives the loop it was restarted to escape.
 */
export function askForLastWord(turn: TurnState, at: number): boolean {
  if (turn.lostAccountAsked || (HEADLESS && !restartExhausted())) return false;
  turn.lostAccountAsked = true;
  log('INFO', 'lost_account_requested', { round: String(at) });
  pushToWindow('user', renderToolResult(LOST_ACCOUNT_REQUEST));
  return true;
}

/**
 * CONSECUTIVE nudges without progress, not nudges in total.
 *
 * The cap exists so a model that cannot advance does not spin. A model that IS advancing — a file landed
 * since the last nudge — is not spinning, and capping it by total count is what stopped a nine-type task
 * at two files and round 81 with every nudge spent. Progress resets the counter; genuine stalling still
 * ends the turn after three.
 */
export const MAX_STALLED_NUDGES = 3;

/**
 * How often the loop-breaker fires for one tool within a turn.
 *
 * Twelve, not eight. A wide search over a big tree legitimately runs eight times — the measured failure
 * was 30 `find_files` calls ending with no answer, which twelve still catches — and firing at eight put an
 * interrupt in front of ordinary work. It is stated as a count now rather than as a reprimand: the number
 * is the information, and "changing approach" was ayin asserting something about the model's intent.
 */
/** Shorter than this and the tool found nothing — "0 matches", "not found", an empty listing. */
export const EMPTY_RESULT_CHARS = 90;

/** Tools whose success means the working tree changed. */
export const MUTATING_TOOLS = new Set(['write_file', 'str_replace']);

/**
 * How many times a turn may be told to write the report instead of promising it.
 *
 * Two, not one: the first correction lands mid-turn and the model sometimes spends a round finishing
 * a check it had already started. Past two it is not a misunderstanding, and the ordinary discard —
 * with its clap behind it — is the honest remedy.
 */
export const REPORT_NUDGE_MAX = 2;

/**
 * Barren calls of ONE tool before saying so. Eight, not twelve: a barren call is a much stronger
 * signal than a call, so the bar to speak is lower while the thing being counted is rarer. On the
 * measured runs no instance reached eight barren calls of any tool; the 30-empty-glob
 * session it exists for reaches it before the model has spent a third of its turn.
 */
export const BARREN_NUDGE_EVERY = 8;

/** With no round cap there is no "rounds left" to offer the skeptic pass; give it a turn's worth. */
export const PASS_ROUNDS_WHEN_UNBOUNDED = 12;

/** Enough to read a real fix; past this it is the re-send the review exists to avoid. */
export const DIFF_REVIEW_MAX_CHARS = 6000;

/** Rules reviews per turn — see rules-review.ts. */
export const RULES_REVIEW_MAX = 2;

/** `full_view` calls allowed between two landed edits; the next is refused (admit.ts). */
export const FULL_VIEWS_PER_EDIT = 2;
