import { looksLikeDeferral } from './deferral.js';

/**
 * announced.ts — "I'll rewrite that file now." And then the turn ended.
 *
 * The third failure in this family, after `deferral.ts` ("the fix is to locate X") and `edit-truth.ts`
 * ("Fixed by reordering the Dispose calls" — with nothing written). Those two catch a reply that hands
 * the work back, and one that claims work already done. This catches the one in between: a reply that
 * PROMISES the work, in the future tense, and stops.
 *
 * MEASURED IN MARADEL, 2026-08-21, and named there as *the single biggest source of "why do I have to
 * nudge him"*: «Сейчас перепишу.» · «Погоди секунду.» · «Я создам файл в ~/shared/naamah-phone/README.md.»
 * · «Давай я сейчас попробую проверить…» — every one ended the turn, and every one was followed by the
 * operator typing "Ну?" or "Але" or "Где ты создал".
 *
 * WHY AYIN'S EXISTING NUDGES DO NOT CATCH IT. The continue-nudge fires on a MISSING `$` marker — a reply
 * the harness could not classify. A promise arrives *with* the marker: `$Сейчас перепишу файл.` is a
 * well-formed final answer by every mechanical test, and the model means it as one. The marker says "I
 * am done"; the sentence says "I am about to". The convention cannot see the contradiction, because the
 * contradiction is in the prose.
 *
 * THE INTENT MUST BE IN THE LAST SENTENCE, which is the whole precision of this check.
 * "Let me explain how the scheduler works: <300 words>" opens with an intent and DELIVERS it. "I looked
 * at three files and found the leak in Dispose(); I'll write that up next." delivers and then promises.
 * Only a reply whose FINAL sentence is the promise has substituted the promise for the work.
 *
 * SHORT, TOO. A promise buried at the end of a real answer is a note about what comes next; a promise
 * that IS the answer is short, because there is nothing else in it. Maradel's threshold was 600
 * characters and is kept.
 *
 * AND ONLY WHEN NOTHING RAN. A turn that edited a file has done something, whatever it says about what
 * comes next — the same escape hatch `looksLikeDeferral` takes, and for the same reason: nagging a
 * reply that did the work trains the operator to ignore the nudge.
 */

/** How long a reply can be and still be nothing but its promise. Measured in Maradel. */
const MAX_CHARS = 600;

/**
 * A sentence that announces work rather than reporting it.
 *
 * Both languages, because the operator writes in both and the model answers in the one it was asked in.
 * Deliberately anchored on FIRST PERSON + FUTURE: "the file will be rewritten" in a summary of what
 * happened is not a promise, and "you should rewrite it" is advice, which `deferral.ts` already owns.
 */
const PROMISE = new RegExp([
  // English: I'll / let me / I am going to / one moment …
  String.raw`\b(?:i(?:'m| am)\s+going\s+to|i'?ll|i\s+will|let\s+me(?!\s+know\b)|allow\s+me\s+to|give\s+me\s+a\s+(?:second|moment|minute))\b`,
  String.raw`\b(?:one\s+(?:second|moment)|hold\s+on|stand\s+by|coming\s+right\s+up)\b`,
  // Russian / Ukrainian. NO `\b` HERE, deliberately: JavaScript's word boundary is ASCII-only, so
  // `\bсейчас\b` never matches — there is no boundary between the start of a string and a Cyrillic
  // letter as far as `\b` is concerned. Every Cyrillic case in the gate failed on exactly that.
  // `(?<![\p{L}])` with the `u` flag is the boundary that actually works for these alphabets.
  String.raw`(?<!\p{L})(?:сейчас|щас|зараз)(?!\p{L})`,
  String.raw`(?<!\p{L})давай(?:те)?\s+я(?!\p{L})`,
  String.raw`(?<!\p{L})я\s+(?:сейчас\s+|зараз\s+)?(?:созда|напиш|перепиш|сдела|провер|запущ|добав|исправ|поищ|гляну|подивл|перевір)`,
  String.raw`(?<!\p{L})(?:погоди|подожди|зачекай|секунд|хвилин)`,
  String.raw`(?<!\p{L})(?:попробую|спробую|подивлюся|посмотрю)`,
  String.raw`(?<!\p{L})(?:мне\s+(?:ещё\s+|еще\s+)?(?:нужно|надо)|мені\s+(?:ще\s+)?(?:треба|потрібно))(?!\p{L})`,
].join('|'), 'iu');

/**
 * A stated NEED is the same promise in other words — the dense qwen3.8 phrasing: "Now I need: how
 * `chatOnce` is called…", "I need to see how…". NOT "I need you…" (that asks the operator, and asking
 * must end the turn), not "I need to know / ask" (a request for input), and not "needed" (\b fails
 * mid-word: a past report). Like `NECESSITY` it yields to the question exclusion in `isPromise`.
 */
const NEED = new RegExp([
  String.raw`\bi\s+(?:still\s+|now\s+|also\s+|first\s+)?need(?!\s+(?:you|your)\b)(?!\s+to\s+(?:know|ask)\b)\b`,
  String.raw`\bi\s+(?:have|want)\s+to\s+(?:see|check|read|look|find|inspect|verify|confirm|understand|review)\b`,
].join('|'), 'iu');

/** A sentence to strip before looking for a delivered anchor — a promise, or a stated need. */
const promiseOrNeed = (s: string): boolean => PROMISE.test(s) || NEED.test(s);

/**
 * NECESSITY IS A PROMISE TOO — "I need to check the config." And then the turn ended.
 *
 * `PROMISE` was written from future-tense phrasings, and the commonest way a model stops short is not
 * future tense at all: "I need to look at how the router registers these", "I have to verify the
 * migration first", "We need to update the caller as well". Same substitution of the sentence for the
 * call, and on an answering turn `reportsRatherThanPromises` waved every one of them through as the
 * finished answer, because nothing here recognised them.
 *
 * Kept apart from `PROMISE` because it has its own false positives, and each exclusion is one:
 *   · a QUESTION ("Do I need to restart the server?") asks the operator — a legitimate stop;
 *   · "I need to KNOW which environment you mean" / "I need to ASK" is a request for input, not work;
 *   · "I should NOTE / MENTION / have …" and "I must SAY / ADMIT" are prose, not intent.
 */
const NECESSITY = new RegExp([
  String.raw`\b(?:i|we)\s+(?:still\s+|now\s+|first\s+|also\s+|just\s+|really\s+)?(?:need|have|got)\s+to\s+(?!(?:know|ask|admit|say)\b)`,
  String.raw`\b(?:i|we)\s+(?:must|should)\s+(?!(?:note|mention|add|say|point|clarify|stress|emphasi[sz]e|admit|have|be)\b)`,
  String.raw`\b(?:i'?m|i\s+am|we'?re|we\s+are)\s+(?:about|gonna|going)\s+to\b|\b(?:i'?m|we'?re)\s+gonna\b`,
  String.raw`\b(?:i|we)\s+(?:want|would\s+like)\s+to\s+(?!(?:know|ask|say|note|mention|clarify)\b)|\b(?:i|we)'d\s+like\s+to\s+(?!(?:know|ask|say|note|mention|clarify)\b)`,
  String.raw`\b(?:let's|let\s+us|we'll|we\s+will)\b`,
  // Russian / Ukrainian: «Мне нужно проверить…», «Надо сначала посмотреть…», «Треба перевірити…».
  String.raw`(?<!\p{L})(?:мне\s+|мені\s+)?(?:нужно|надо|треба|потрібно)\s+(?:ещё\s+|еще\s+|сначала\s+|спочатку\s+|ще\s+)?(?:провер|посмотр|глян|найти|найд|запуст|исправ|перепис|созда|добав|прочит|изуч|перевір|подивит|знайти|виправ|додати)`,
].join('|'), 'iu');

/**
 * Typographic apostrophes are what a model actually emits as often as not — "I’ll check" — and
 * `i'?ll` does not match `’`. Normalised here once rather than spelled into every alternative.
 */
const normalizeQuotes = (s: string): string => s.replace(/[‘’ʼ`]/g, "'");

/** Is this (last) sentence an announcement of work rather than a report of it? */
export function isPromise(sentence: string): boolean {
  const s = normalizeQuotes(sentence.trim());
  if (PROMISE.test(s)) return true;
  if (/\?\s*$/.test(s)) return false;     // a question to the operator is a legitimate stop
  return NEED.test(s) || NECESSITY.test(s);
}

/**
 * A promise that is really a completed statement of intent, delivered in the same reply.
 *
 * "Let me explain: …" and "I'll summarise what I found: …" are answers whose first words happen to be
 * future tense. The colon (or a dash, or a newline into a list) is the tell that the delivery follows,
 * and it is why the LAST-SENTENCE rule below is stated as "the promise is the last thing said".
 */
function deliversInline(sentence: string): boolean {
  // A COLON or a code fence, and nothing else. This was `[:—-]` and it was wrong twice over: an em-dash
  // is ordinary mid-sentence punctuation ("That makes sense — I am going to check the Dispose path"
  // reads as a promise and was being waved through), and a hyphen appears inside half the identifiers
  // a coding agent types.
  return /:\s*\S/.test(sentence) || /```/.test(sentence);
}

/**
 * What the reply said OUTSIDE its promises — the only place an anchor proves delivery.
 *
 * "Before the last sentence" was the old boundary, and a plan walks straight through it. Measured
 * 2026-11-02 (session 3afb5f37): "I have all the evidence I need. Let me now create it properly:
 * 1. Create `backend/src/tasks/dreamDiary.ts` … 4. Update `docs/TOOLS.md`. Let me first check …:"
 * The paths are the OBJECTS of a promise, but they sat before the LAST one, so the reply counted as a
 * delivered report, the turn ended, and every "go on" reproduced it verbatim — three times.
 *
 * So: a list introduced by a promise ending in ":" belongs to that promise, and promise sentences
 * themselves are dropped. Whatever is left is what was actually said — "Let me explain. The bug is
 * at foo.ts:31. I'll fix it next." keeps its anchor, a to-do list of paths does not.
 */
const LIST_ITEM = /^\s*(?:\d+[.)]|[-*•])\s+/;
function outsidePromises(text: string): string {
  const kept: string[] = [];
  let inPromisedList = false;
  for (const line of text.split('\n')) {
    if (inPromisedList && (!line.trim() || LIST_ITEM.test(line))) continue;
    inPromisedList = false;
    kept.push(line);
    const t = line.trim();
    if (t.endsWith(":") && promiseOrNeed(lastSentence(t))) inPromisedList = true;
  }
  return kept.join('\n').split(SENTENCE_SPLIT).filter((p) => !promiseOrNeed(p)).join(' ');
}

/**
 * Sentence boundary — NOT after "e.g." / "i.e." / "etc." / "vs." / "cf.". A model listing what it will
 * read writes "(e.g. `diary/photo.ts`)" and the old split made THAT the last sentence, so a promise
 * whose tail held an example read as a report and ended the turn (session 40017efd).
 */
const SENTENCE_SPLIT = /(?<=[.!?…])(?<!\b(?:e\.g|i\.e|etc|vs|cf)\.)\s+/i;

/** The last non-empty sentence, which is the only one this check looks at. */
function lastSentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  // Split on sentence enders followed by whitespace, keeping it crude on purpose: a model's punctuation
  // is not reliable enough to justify a parser, and the fallback (the whole reply) is the safe one.
  const parts = trimmed.split(SENTENCE_SPLIT).map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : trimmed;
}

/**
 * True when this reply LOOKS like an announcement rather than an answer.
 *
 * THE CHEAP HALF. This is a pre-filter, not the verdict — see `reallyFinished`. A regex knows the
 * phrasings it was given and nothing else, and the ways a model can say "hold on" are not enumerable
 * across two languages. What it is good for is deciding when NOT to spend a model call, which is
 * almost every turn.
 *
 * @param text     the final answer, marker already stripped
 * @param didWork  whether ANY tool ran this turn — the escape hatch
 */
export function announcedWithoutActing(text: string, didWork: boolean): boolean {
  if (didWork) return false;
  const trimmed = (text ?? '').trim();
  if (!trimmed || trimmed.length > MAX_CHARS) return false;
  const last = lastSentence(trimmed);
  if (!last || deliversInline(last)) return false;
  if (!isPromise(last)) return false;

  /**
   * AN ANCHOR OUTSIDE THE PROMISE MEANS IT DELIVERED FIRST.
   *
   * "I found the bug at src/queue.ts:31. I will write that up next." is a real answer with a note
   * about what comes after — nudging it teaches the operator to ignore the nudge. But the anchor has
   * to be somewhere OTHER than the promise itself: in «Я создам файл в …/README.md.» the path is the
   * OBJECT of the promise, not evidence that anything was done. Testing the reply as a whole gets that
   * backwards, which is what the gate caught.
   */
  return !hasConcreteAnchor(outsidePromises(trimmed));
}

/**
 * ASK THE MODEL WHETHER THAT WAS REALLY THE END.
 *
 * The operator's design, and it is the right one: a phrase list catches the promises it was written
 * for, and the interesting failures are the ones nobody thought to add. So a turn that ends with no
 * tool call gets one small question — "is that it?" — and a `no` becomes a nudge.
 *
 * THE PROMPTS ARE FILES — `prompts/ayin/finishedCheck.txt` and `prompts/ayin/announcedNudge.txt`.
 * Repo rule, and the right one here: the wording of a nudge is exactly what an operator wants to tune
 * when it fires too often or not enough, and a template literal is invisible and needs a rebuild.
 *
 * IT IS PRE-FILTERED, HARD, and that is not an optimisation. Every turn in ayin ends without a tool
 * call eventually; asking on all of them would put a model call between the answer and the operator
 * seeing it, on the most latency-sensitive moment there is. So `worthAsking` throws out everything
 * that obviously delivered — a file:line, a code block, real length — and only the short, anchorless,
 * suspicious replies cost anything.
 *
 * A FAILED OR UNREADABLE ANSWER MEANS FINISHED. The check exists to catch a model that stopped early;
 * a judge that cannot answer must never be able to hold a finished turn open, because the cost of a
 * false "not done" is an infinite loop and the cost of a false "done" is one round the operator can
 * ask for themselves. Measured in Maradel: the same yes/no came back differently on two runs at
 * temperature 0, so this is asked once and never retried.
 */
export function worthAsking(text: string, didWork: boolean): boolean {
  if (didWork) return false;
  const trimmed = (text ?? '').trim();
  if (!trimmed) return false;                       // the empty-answer path owns this
  if (trimmed.length > MAX_CHARS) return false;     // long enough to be an answer
  if (/```/.test(trimmed)) return false;            // delivered code
  return !hasConcreteAnchor(trimmed);               // a path, a line, an identifier → it delivered
}

/** Anything that makes a reply a RESULT rather than an announcement. Mirrors `deferral.ts`. */
function hasConcreteAnchor(text: string): boolean {
  if (/\b[\w./-]+\.(?:ts|js|tsx|jsx|cs|py|go|rs|java|kt|rb|php|c|cpp|h|hpp|swift|sql|json|ya?ml|md)\b/i.test(text)) return true;
  if (/:\d+(?:-\d+)?\b/.test(text)) return true;
  if (/\bline\s+\d+/i.test(text)) return true;
  return false;
}

/**
 * Read the verdict. Anything that is not a clear "no" is a yes.
 *
 * Deliberately asymmetric: see `worthAsking`. A model that answers with a paragraph, an empty string,
 * or a refusal must not be able to hold the turn open.
 */
export function saysNotFinished(raw: string): boolean {
  const first = (raw ?? '').trim().toLowerCase().replace(/^[^\p{L}]+/u, '').split(/[^\p{L}]/u)[0] ?? '';
  return first === 'no' || first === 'нет' || first === 'ні';
}

/**
 * Did it stop short? The cheap gate, then — only if that is inconclusive — one small question.
 *
 * THE WHOLE DECISION LIVES HERE, not in the agent loop, for two reasons. The module that owns the
 * question should own asking it; and `agent.ts` must contain no `declareTools: false` — the loop is
 * the one caller that genuinely needs tools, and `check-gates.mjs` asserts exactly that. A yes/no
 * question wants prose back, so it declares none, and it does not belong in that file.
 *
 * `llmChat` is imported DYNAMICALLY so the pure half of this module stays importable without pulling
 * the provider stack in behind it — which is what lets `check-announced.mjs` test the detector with no
 * model, no network and no config.
 *
 * @param text     the final answer, marker already stripped
 * @param didWork  whether any tool ran this turn
 * @param request  what the operator actually asked — "is that it" is unanswerable without it
 */
export async function stoppedShort(text: string, didWork: boolean, request: string): Promise<boolean> {
  if (announcedWithoutActing(text, didWork)) return true;
  if (!worthAsking(text, didWork)) return false;

  try {
    const [{ llmChat }, { getPrompt }, { setLlmPurpose }] = await Promise.all([
      import('./llm/manager.js'),
      import('./prompts.js'),
      import('./timing.js'),
    ]);
    setLlmPurpose('finished-check');
    const verdict = await llmChat(
      [{ role: 'user', content: getPrompt('finishedCheck', { REQUEST: request.slice(0, 1200), REPLY: text.slice(0, 1200) }) }],
      { declareTools: false },
    );
    return saysNotFinished(verdict);
  } catch {
    // The check improves an answer that already exists; it never blocks one. See `saysNotFinished`.
    return false;
  }
}

/**
 * IS THIS PROSE A REPORT, OR A PROMISE WEARING ONE?
 *
 * Asked on a turn whose deliverable IS prose — a question about the codebase, or about the tools —
 * where the round loop's usual test cannot help. That test asks "did a tool run?" and reads yes as
 * "you are mid-work, narrating is not working", which is right for a build and exactly backwards for
 * a question: the questions are the turns that run tools first and then have nothing left to do but
 * answer. Measured — asked to explore a Unity project and say how the tooling felt, a model spent 38
 * tool calls, wrote its findings, and had them discarded three times as "no tool call while working".
 *
 * BOTH DETECTORS ARE ASKED WITH `didWork: false`, deliberately. Their escape hatch exists because the
 * discard already owned the tools-ran case; here that case is the one being classified, so the hatch
 * would answer "not a promise" for every reply and decide nothing.
 *
 * What still fails: a promise as the last sentence, and a direction with no concrete anchor. What
 * passes is everything else — which is the point. This decides whether a reply is SEEN, never whether
 * the turn is over: `finish()` still owns that, and headless still exits no other way.
 */
/**
 * A PROMISE TO WRITE THE REPORT IS NOT A PROMISE TO ACT — and on an answering turn the report IS the
 * act, so discarding it silently is how a turn goes round in a circle.
 *
 * Measured, on the session after `announcesNextAction` shipped: twenty-two tool calls, the work done,
 * and then rounds 12, 13 and 14 were *"Let me write the report"*, *"Let me do two final checks, then
 * write the report"*, *"I have a full picture now. Let me write the report."* Every one was correctly
 * identified as a promise and discarded; the discard leaves no trace, so the next round rebuilt from
 * identical history and the model said it again. The wording drifted just enough that the
 * three-identical-refusals clap never tripped, and the turn span until the operator gave up and typed
 * "go on" seventy-five minutes later.
 *
 * The distinction is real and checkable: "let me check the prefab" promises a TOOL CALL, and
 * discarding it costs one round and gets the call. "Let me write the report" promises TEXT — the
 * thing the caller asked for — and discarding it can only ever produce the same sentence again.
 *
 * So this is not used to accept the reply (a reply that is only a preamble delivers nothing). It is
 * used to answer it: see `agent.ts`, which pushes one corrective saying to write it NOW, in this
 * reply. That changes the context, which is the only thing that can break a deterministic loop.
 */
export function promisesTheReportItself(text: string): boolean {
  const trimmed = (text ?? '').trim();
  if (!trimmed || trimmed.length > MAX_CHARS) return false;
  const last = lastSentence(trimmed);
  if (!last || !isPromise(last)) return false;
  // The OBJECT of the promise is prose, not an inspection. Deliberately narrow: these are the words
  // for handing over an answer, and none of them names a tool.
  return /\b(report|write\s+(?:it|this|that|them)?\s*up|summar(?:y|ise|ize)|findings|answer|conclusion|verdict|assessment|feedback|write-?up)\b/i.test(last);
}

/**
 * Does the LAST sentence promise something? No anchor exemption — the caller decides when "it
 * delivered first" cannot apply: on a turn that has already EDITED, an anchor before the promise is
 * work in progress, not a delivered answer. Measured (dense qwen3.8): "The dream.ts file looks good.
 * Now I need to register it in registry.ts — add the import…" ended the turn, because `dream.ts` read
 * as delivery and nothing had classified the turn as a build.
 */
export function endsOnPromise(text: string): boolean {
  const last = lastSentence(text ?? '');
  return !!last && isPromise(last) && !promisesTheReportItself(text);
}

/**
 * A reply whose last character is a colon introduced something it never wrote. Never an answer, on any
 * turn. Measured (dense qwen3.8, session 6c36b7f6): "First, the tool file:" — 7 tokens, then end of
 * turn, accepted as the final answer because it carried no promise word.
 */
export function endsDangling(text: string): boolean {
  const t = (text ?? '').trim();
  if (/:\s*$/.test(t)) return true;
  // A HEADING WITH NOTHING UNDER IT. Measured (dense qwen3.8, session d08c605d): "Now I'll make all four
  // fixes. Let me do them in sequence.\n\n**Fix 1: `renderRecord` — drop the `###` line (fix 3)**" — the
  // last line titles a section that was never written. A final line that is only a markdown heading or
  // only a bold label opens content; it cannot close it. One line of the reply alone is not judged.
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return false;
  const last = lines[lines.length - 1];
  // A bold SENTENCE ("**Typecheck passes.**") is a conclusion, not a title — punctuation tells them apart.
  return /^#{1,6}\s+\S/.test(last) || /^\*\*[^*].*[^.!?]\*\*:?$/.test(last) || /^__[^_].*[^.!?]__:?$/.test(last);
}

export function reportsRatherThanPromises(text: string): boolean {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return false;
  return !announcesNextAction(trimmed) && !looksLikeDeferral(trimmed, false);
}

/**
 * Does this reply END BY SAYING WHAT IT WILL DO NEXT? Stricter than `announcedWithoutActing`, and
 * deliberately so — the two have different costs of being wrong.
 *
 * `announcedWithoutActing` decides whether to spend a NUDGE, so it bails out generously: a last
 * sentence containing a colon is read as delivering its content inline ("Here is the config: …"),
 * which is right for the thing it guards. This decides whether a reply may END THE TURN, and there
 * the same generosity is a hole. Measured — *"Good, prefab_inspect worked well and resolved GUIDs to
 * named assets. Now let me exercise the remaining tool categories: `explore`, `entangle`, `rename`,
 * `chore`, and a real `perform_edit`."* That is a promise with a LIST OF WHAT IT WILL DO, the colon
 * made it look like delivered content, and the turn ended on it. The operator typed "Go on".
 *
 * So the colon escape hatch is dropped here and only the one that means something is kept: a
 * concrete anchor BEFORE the promise. "I found the leak at Dispose.cs:31. I'll write it up next."
 * delivered, and its closing note is a note. A reply whose every concrete thing is inside the
 * promise has delivered nothing.
 */
export function announcesNextAction(text: string): boolean {
  const trimmed = (text ?? '').trim();
  if (!trimmed || trimmed.length > MAX_CHARS) return false;
  const last = lastSentence(trimmed);
  if (!last || !isPromise(last)) return false;
  return !hasConcreteAnchor(outsidePromises(trimmed));
}
