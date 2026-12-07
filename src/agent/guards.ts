/**
 * THE GUARD TABLE — every mechanism in the loop that pushes back on the model, by the log event it
 * already emits, with what it does to the turn.
 *
 * Registered with `trace.ts` as its log classifier: when one of these events is logged, the current
 * trace node and every open ancestor (the round, the turn, the session) count it three ways — `guard`
 * (any), its category (`nudge`, `refused`, …: what default evals read) and `guard.<event>` (which one).
 * The event itself, with the fields the call site logged, is filed under the round as usual.
 *
 * One table instead of a trace call at each site: the sites already log, and a guard added without a
 * row here still shows in the tree as a log line — it just is not counted until it gets one.
 *
 * Effects:
 *  nudge   the model is told something and the round is spent on it
 *  refused a tool call was not run
 *  rewrite a tool call was run as something else
 *  retry   the same reply was asked for again (format, truncation)
 *  noCall  a reply carried no tool call
 *  duplicate / cache  a call was not run because it already had been
 *  verify  the verify turn or its budget
 *  critic  the reviewer judged the direction
 *  lost    the loop detector ended or restarted the turn
 *  fallback a forced tool call fell back to ordinary generation
 */
import { setLogClassifier } from '../trace.js';

export type GuardCategory =
  | 'nudge' | 'refused' | 'rewrite' | 'retry' | 'noCall' | 'duplicate' | 'cache'
  | 'verify' | 'critic' | 'lost' | 'fallback' | 'qa';

export const GUARDS: Readonly<Record<string, GuardCategory>> = {
  // reply.ts — prose classifiers
  report_promise_nudged: 'nudge',
  deferral_nudge: 'nudge',
  announced_nudge: 'nudge',
  unwritten_claim: 'nudge',
  entangle_adoption_nudge: 'nudge',
  working_retry: 'retry',
  verify_turn: 'verify',
  // finalize.ts / no-call.ts
  cta_reminder_on_text: 'nudge',
  headless_text_continue: 'noCall',
  no_call_note: 'noCall',
  qa_fix_pass: 'qa',
  // admit.ts — before a call runs
  intrabatch_duplicate_skip: 'duplicate',
  tool_served_from_cache: 'cache',
  bash_rewritten_to_grep: 'rewrite',
  flutter_create_redirected: 'rewrite',
  slash_only_tool_refused: 'refused',
  withheld_tool_refused: 'refused',
  missing_required_params: 'refused',
  tool_denied_readonly: 'refused',
  tool_denied: 'refused',
  tool_denied_unattended_continue: 'refused',
  output_echo_refused: 'refused',
  server_request_refused: 'refused',
  plan_verify_refused: 'refused',
  // dispatch.ts — after a call
  tool_barren_nudge: 'nudge',
  edit_repeated_miss: 'nudge',
  critic_circling: 'critic',
  critic_new_direction: 'critic',
  // turn.ts — the verify turn and malformed replies
  verify_budget_spent: 'verify',
  verify_continued: 'verify',
  verify_continue: 'verify',
  verify_turn_declined: 'verify',
  call_of_truth: 'verify',
  reply_truncated_mid_tool_call: 'retry',
  unparsed_tool_call_in_answer: 'retry',
  // llm/manager.ts, providers
  tool_call_without_tools: 'retry',
  required_tool_call_missing: 'fallback',
  required_tool_call_failed: 'fallback',
  // lost.ts — the loop detector
  agent_nudged: 'nudge',
  agent_lost: 'lost',
  agent_lost_relaunch: 'lost',
  agent_lost_exit: 'lost',
  agent_lost_exhausted: 'lost',
};

setLogClassifier((_level, event) => {
  const category = GUARDS[event];
  return category ? ['guard', category, `guard.${event}`] : [];
});
