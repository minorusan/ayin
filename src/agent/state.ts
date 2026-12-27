/**
 * The agent's shared mutable state — one object, so every module in `src/agent/` reads and writes the
 * same fields. An ES module `let` cannot be assigned from an importing module, which is why the former
 * module-level `let`s of agent.ts live here as properties of `st` rather than as exports.
 *
 * Per-SESSION: the window, the queue, the project expertise. Per-RUN and per-TURN fields are reset at
 * the top of `runAgent` / `runAgentTurn`, exactly where they were reset before the split.
 */

export interface Message {
  role: string;
  content: string;
  pinned?: boolean;
  continues?: boolean;
  /**
   * Native mode only, read at the door by `llm/tool-history.ts`: the call an assistant turn made, and
   * on the result the call it answers plus the `name(params) →` head the text form carries. Text
   * transports never look at these, and a restored session has none.
   */
  toolCall?: { name: string; params: Record<string, string> };
  toolResult?: { name: string; head: string };
  /** A reply with no tool call, or the note answering it — replaced by the next one. See `no-call.ts`. */
  noCall?: boolean;
}

export const conversationWindow: Message[] = [];
export const queuedUserInputs: string[] = [];

export const st = {
  /** Why the last turn's model call failed for good, or ''. A headless run exits 1 on it. */
  modelError: '',
  interrupted: false,
  immediateCancel: false,
  nudgeForQueuedMessage: false,
  currentGoal: '',
  /** The request of an interrupted turn whose window was just restored; consumed by the next turn. */
  resumedGoal: '',
  projectExpertise: '',
  ctaDelivered: false,
  ctaTarget: '',  // e.g., file path from write_file instruction
  exploreCallCount: 0,
  totalToolCalls: 0,
  researchContext: '', // pre-prompted into the base call for this turn; reset each runResearch
  turnAbort: new AbortController(),  // aborted on interrupt; every run is chained to it
  /** The frozen history backup sent after an eviction — see `buildMessages`. Reset per turn. */
  evictionDigest: '',
  planContext: '',    // a plan produced before the turn (plan/index.ts), pre-prompted the same way
  /**
   * PROOF ALREADY EXISTS when a command SUCCEEDED AFTER the last thing that changed a file.
   *
   * Deliberately coarse. It is not trying to recognise a test suite — "did anything you ran come back
   * clean since you last edited" is the question, and a model that edits then runs the failing case is
   * exactly the one that should not be stopped to prove itself again. Reset per turn with everything else.
   */
  noEditReportAsked: false,
  /** finish() was held once because the request asked for an action and nothing changed — see finish.ts. */
  actionHoldAsked: false,
  /** Code reviews this phase worker has had — see plan/review.ts. */
  phaseReviews: 0,
  /** The diff has been shown at the door this turn. Only ever goes true — see the review block. */
  diffReviewShown: false,
  /** The round the clap fired on, or -1. Read once after the loop — see the branch there. */
  lostAtRound: -1,
  /** Why the clap fired, for the log and the report. */
  lostWhy: '',
  /** The verification budget ran out — end the turn with an account. */
  verificationExhausted: false,
  /** The agent's own last word on what it could not prove. Captured once, kept verbatim. */
  verificationAccount: '',
  /** The task as the OPERATOR wrote it, captured once per run. See the relaunch branch. */
  originalGoal: '',
  /** The skeptic gate asks whether anything has come back clean since the last edit. */
  mutatedAtRound: -1,
  succeededAtRound: -1,
};
