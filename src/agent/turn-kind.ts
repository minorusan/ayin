/**
 * Is this turn asking for CHANGES, when plan-mode triage did not say?
 *
 * The round loop accepts a prose reply as the turn's answer unless the turn is a `build`, and only
 * triage ever said `build` — triage that plan mode skips on nearly every turn. So an edit request was
 * judged as a question, and a closing promise that named a file earlier in the reply ("The constant is
 * confirmed in `Keys.cs`. … Let me do all three edits now.") passed as a delivered answer: the anchor
 * before the promise reads as a finding. Measured on one bug-fix task: five of six turns ended on such a
 * promise, and the operator typed "Go on", "please add those fixes", "do the edits" to get four edits made.
 *
 * Lexical on purpose: it runs every turn and must cost nothing. A false `build` costs rounds — a report
 * is answered with the no-call note until `finish` — so a question never counts, whatever verbs it holds.
 * A bare continuation inherits the previous turn's verdict: "Go on" asks for more of the same.
 */
import type { RequestKind } from '../plan/index.js';

const EDIT_VERB = /\b(fix|fixes|add|mutate|modify|edit|edits|change|implement|create|apply|write|refactor|rename|remove|delete|update|patch|insert|replace|move|wire|hook up|port|migrate|bump)\b/i;
const QUESTION = /\?\s*$|^\s*(what|how|why|where|which|who|when|explain|describe|tell me|show me|can you explain|does|do you|is|are|should)\b/i;
const CONTINUATION = /^\s*(ok(ay)?[,.!\s]*)?(go on|go ahead|continue|proceed|carry on|keep going|do it|yes|yep|sure|please do)\b[\s.!]*$/i;

let previous: RequestKind | null = null;

/** The kind for this turn when triage gave none. Remembers it, so a following "go on" inherits it. */
export function guessTurnKind(userInput: string): RequestKind | null {
  const text = (userInput ?? '').trim();
  let kind: RequestKind | null;
  if (CONTINUATION.test(text)) kind = previous;
  else if (QUESTION.test(text)) kind = null;
  else kind = EDIT_VERB.test(text) ? 'build' : null;
  previous = kind;
  return kind;
}

export function resetTurnKindForTests(): void { previous = null; }
