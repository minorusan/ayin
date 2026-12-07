#!/usr/bin/env node
/**
 * check-announced — "I'll rewrite that now." And then the turn ended.
 *
 * `node tool/check-announced.mjs` (needs a build first). No LLM, no network, nothing written.
 *
 * The detector's danger is the same as `deferral.ts`'s and the opposite of a missed catch: a false
 * positive nags a reply that was fine, and an operator who learns to ignore the nudge has lost all
 * three of them. So most of what is asserted here is what must NOT fire.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const { endsDangling, endsOnPromise, promisesTheReportItself, reportsRatherThanPromises, announcedWithoutActing, announcesNextAction, worthAsking, saysNotFinished } = await import(`file://${join(DIST, 'announced.js')}`);

let fails = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? '  ok  ' : '  FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) fails++;
};
/** No tool ran this turn — the condition every real case shares. */
const idle = (t) => announcedWithoutActing(t, false);

console.log('\n— the promises, in both languages the operator uses —');
for (const t of [
  'Сейчас перепишу.',
  'Понял задачу. Погоди секунду.',
  'Я создам файл в ~/shared/naamah-phone/README.md.',
  'Давай я сейчас попробую проверить логи.',
  'Хорошо. Зараз подивлюся.',
  "I'll rewrite that file now.",
  'Got it. Let me take a look at the scheduler.',
  "That makes sense — I am going to check the Dispose path.",
  'One moment.',
]) ok(idle(t), JSON.stringify(t.slice(0, 52)));

console.log('\n— and what must NEVER fire —');
ok(!announcedWithoutActing('Сейчас перепишу.', true),
  'a turn that actually ran a tool is never nudged, whatever it says about what comes next');
ok(!idle('Let me explain: the scheduler batches by priority, then drains oldest-first.'),
  'an intent that DELIVERS in the same sentence is an answer, not a promise');
ok(!idle('I checked three files. The leak is in Dispose() at src/pool.ts:88 — the handle is never released.'),
  'a real finding is not a promise, even though it is short');
ok(!idle('I looked at the scheduler and found the bug at src/queue.ts:31. I will write that up next.'),
  'a promise AFTER a delivered answer is a note about what comes next, not a substitute for the work');
ok(!idle(`The bug is a missing await. ${'Here is the reasoning in full. '.repeat(30)}Сейчас перепишу.`),
  'a long reply is not nothing-but-its-promise, whatever its last sentence says');
ok(!idle('You should rewrite that method — it mutates the argument.'),
  'advice in the second person is deferral territory, and deferral.ts owns it');
ok(!idle('The file will be rewritten by the build step.'),
  'a passive future in a description of the system is not a first-person promise');
ok(!idle(''), 'an empty reply is the empty-answer path, not this one');
ok(!idle('```\nnpm run build\n```'), 'a reply that is a code block delivers something');

console.log('\n— the cheap gate that decides when to spend a model call —');
ok(worthAsking('Сейчас перепишу.', false), 'a short anchorless reply is worth asking about');
ok(!worthAsking('Сейчас перепишу.', true), 'a turn that ran a tool is never asked');
ok(!worthAsking('The leak is at src/pool.ts:88 — the handle is never released.', false),
  'a reply with a file:line delivered something; no call is spent on it');
ok(!worthAsking('```\nnpm run build\n```', false), 'nor on one that returned code');
ok(!worthAsking(`x${'y'.repeat(700)}`, false), 'nor on a long one');
ok(!worthAsking('', false), 'nor on an empty reply — the empty-answer path owns that');

console.log('\n— reading the verdict, which must FAIL SAFE —');
ok(saysNotFinished('no'), '"no" means it stopped short');
ok(saysNotFinished('No.'), 'punctuation and case do not matter');
ok(saysNotFinished('нет'), 'and it answers in the language it was asked in');
ok(!saysNotFinished('yes'), '"yes" means finished');
ok(!saysNotFinished(''), 'AN EMPTY VERDICT MEANS FINISHED — a judge that cannot answer must never hold a turn open');
ok(!saysNotFinished('I think the reply is incomplete because…'),
  'and neither does a paragraph: a false "not done" LOOPS, a false "done" costs one round the operator can ask for');
ok(!saysNotFinished('nonsense'), 'only the whole word counts, not a prefix');

console.log('\n— on a turn whose deliverable is prose, a report is the answer and a promise is not —');
{
  // THE REGRESSION THIS EXISTS FOR, from a real session: asked to explore a Unity project and say how
  // the tooling felt, the model ran 38 tool calls, wrote its findings, and the round loop discarded
  // them three times as "no tool call while working". The feedback that had been asked for only
  // escaped twenty minutes later through finish(). `reportsRatherThanPromises` is what the loop now
  // consults before discarding, on a turn triage called `answer` or `investigate`.
  const realReport =
    'The explore tool is completely broken in this repo — it is searching for literal strings like '
    + '"ToasterOperation" instead of deriving the actual C# identifiers, and I am getting zero hits from '
    + 'definition probes even though the file exists. I had to fall back to grep and read_file instead. '
    + 'prefab_inspect is the gold standard: it resolves GUIDs to named assets and flags unresolved ones.';
  ok(reportsRatherThanPromises(realReport), 'the report that was thrown away three times is kept');
  ok(
    reportsRatherThanPromises('The icon is baked: GameOverView.cs has no runtime assignment, and GameOverLayer.prefab:219 holds a static sprite GUID.'),
    'and so is a findings answer with a path and a line',
  );

  // The rule being relaxed was EARNED — six of six empty-patch runs ended on a narrated intention —
  // so the relaxation must not reach any of them.
  ok(!reportsRatherThanPromises('Let me confirm the exact mechanism with a minimal reproduction before fixing.'),
    'a narrated intention is still discarded — the measured 6-of-6 failure');
  ok(!reportsRatherThanPromises('I have looked at the toaster code. I will rewrite that file now.'),
    'so is a promise as the last sentence');
  ok(!reportsRatherThanPromises('The fix is to locate the method that assigns the icon and change it there. You should investigate the scoring path before making any changes.'),
    'so is a direction with no concrete anchor');
  ok(!reportsRatherThanPromises('   '), 'and an empty reply is not an answer');

  // The escape hatch must NOT be taken here: both detectors return false for any text when told work
  // happened, and on this turn work always happened — that is the situation being classified.
  ok(!reportsRatherThanPromises('Let me go and check that file now.'),
    'the didWork hatch is not taken — it would make every reply an answer and decide nothing');

  /**
   * THE REGRESSION THIS RELAXATION CAUSED, in its own words.
   *
   * `announcedWithoutActing` reads a last sentence containing a colon as delivering its content
   * inline — right when it is deciding whether to spend a nudge, a hole when it is deciding whether
   * a reply may END THE TURN. Measured on the session after the relaxation shipped: six tool calls,
   * then this, then the turn was over and the operator typed "Go on". The colon made a LIST OF WHAT
   * IT WOULD DO look like delivered content.
   */
  const colonPromise =
    'Good — `prefab_inspect` worked well and resolved GUIDs to named assets. Now let me exercise the '
    + 'remaining tool categories: `explore` (semantic search), `entangle` (design binding), `rename`, '
    + '`chore`, and a real `perform_edit` to test the write path.';
  ok(!reportsRatherThanPromises(colonPromise), 'a promise whose colon introduces a TO-DO LIST is still a promise');
  ok(
    !reportsRatherThanPromises("Let me exercise the write path and the remaining tools. I'll test `perform_edit`, `prefab_edit`, `str_replace`, and `diagram` in parallel."),
    'and so is the one it then repeated three times until the clap fired',
  );
  // The escape hatch that has to survive: delivered first, promised second.
  ok(
    reportsRatherThanPromises('The icon is baked: GameOverView.cs has no runtime assignment and GameOverLayer.prefab:219 holds a static sprite GUID. I will write that up next.'),
    'a reply that DELIVERED before promising is still an answer — the anchor is outside the promise',
  );
}

console.log('\n— promising the REPORT is answered, not discarded: discarding it loops forever —');
{
  /**
   * The three real replies, from the session after the discard shipped. Twenty-two tool calls, the
   * work done, and then rounds 12, 13 and 14 were each a promise to write the report. Correctly
   * identified as promises and discarded; the discard leaves no trace, so identical history produced
   * the sentence again. The wording drifted just enough that the three-identical-refusals clap never
   * tripped, and the turn span until the operator typed "go on" seventy-five minutes later.
   *
   * "Let me check the prefab" promises a TOOL CALL and a discard gets the call. "Let me write the
   * report" promises TEXT — what the caller asked for — and a discard can only produce it again.
   */
  ok(promisesTheReportItself("I've now exercised the full tool surface. Let me confirm the tree is clean after my test edits, then write the report."),
    'round 12, verbatim');
  ok(promisesTheReportItself('I have a full picture of the tool surface now. Let me write the report.'),
    'round 13, verbatim');
  ok(promisesTheReportItself("I've exercised the full tool surface. Let me do two final checks — whether this tree has a README and confirm my test edits are fully reverted — then write the report."),
    'round 14, verbatim — the drift that stopped the clap firing');

  // A promise to ACT keeps the discard. That rule was earned by six of six empty-patch runs.
  ok(!promisesTheReportItself('Let me confirm the exact mechanism with a minimal reproduction before fixing.'),
    'a promise to run something is NOT a promise to report — it keeps the discard');
  ok(!promisesTheReportItself('I have looked at the toaster code. I will rewrite that file now.'),
    'and neither is a promise to edit a file');
  ok(!promisesTheReportItself('The explore probes returned zero hits even though the file exists, so I fell back to grep.'),
    'and a reply that IS the report needs no nudge');
}

console.log('\n— a plan full of paths is still a plan (session 3afb5f37, 2026-11-02) —');
{
  const planWithPaths = "I have all the evidence I need to build this tool. Let me now create it properly:\n\n1. Create `backend/src/tasks/dreamDiary.ts` - the dream diary tool\n2. Register it in `backend/src/tasks/registry.ts`\n3. Add a voice line in `backend/src/tasks/voiceLines.ts`\n4. Update `docs/TOOLS.md`\n\nLet me first check what icons are available and look at the diary store's search functionality:";
  ok(!reportsRatherThanPromises(planWithPaths), 'the reply that ended the turn three times is NOT an answer — its paths are objects of the first promise');
  ok(reportsRatherThanPromises('I found the leak at src/queue.ts:31. I will write that up next.'),
    'an anchor BEFORE the first promise still means it delivered');
  ok(reportsRatherThanPromises("Let me explain. The bug is at src/queue.ts:31. I'll fix it next."),
    'an anchor AFTER an opening promise, outside any promise, still means it delivered');
  ok(!reportsRatherThanPromises("I've read the store. I'll add the tool next:\n- backend/src/tasks/dreamDiary.ts\n- docs/TOOLS.md"),
    'a bulleted to-do list of paths after a promise is still the promise');
}

console.log('\n— the dense model says "I need", not "let me" (sessions 7db5c2e1, 40017efd) —');
{
  const stop1 = "I have the diary store and tool. Now I need: how `chatOnce` is called (signature), the registry, voiceLines, categories, and an example of a tool using the LLM (e.g. `diary/photo.ts` or `astro/writer.ts`).";
  const stop2 = "I need to see how `chatOnce` is called and find an example of a tool that uses the LLM for text generation (like a title).";
  ok(!reportsRatherThanPromises(stop1), 'verbatim stop #1 — "Now I need:" + an e.g. inside the list is a promise');
  ok(!reportsRatherThanPromises(stop2), 'verbatim stop #2 — "I need to see" is a promise');
  ok(!reportsRatherThanPromises('Мне нужно посмотреть store.ts.'), 'and in Russian');
  ok(reportsRatherThanPromises('I need you to restart the daemon before this takes effect.'), '"I need YOU to" asks the operator — it is an answer');
  ok(reportsRatherThanPromises('I needed to patch src/store.ts:31 to make the import resolve.'), 'past-tense "needed" is a report');
  ok(reportsRatherThanPromises('The fix is in src/queue.ts:31 (e.g. the retry loop). It is done.'), 'an e.g. no longer splits a finished report');
}

console.log("\n— a turn that already EDITED: the anchor before the promise is work in progress —");
{
  const stall = "The dream.ts file looks good. Now I need to register it in registry.ts — add the import and add dream to the CORE\n   array.";
  ok(endsOnPromise(stall), "the verbatim dense stall ends on a promise");
  ok(!endsOnPromise("Registered dream in registry.ts and documented it in TOOLS.md. Done."), "a completion report does not");
  ok(!endsOnPromise("Done: wrote dream.ts and registered it. Let me know if you want tests."), "\"let me know\" asks the operator — not a promise");
  ok(!endsOnPromise("Wrote dream.ts. Let me write up the summary."), "promising the report is promisesTheReportItself's, not this");
  ok(reportsRatherThanPromises("Done: wrote dream.ts. Let me know if anything is off."), "\"let me know\" no longer reads as a promise anywhere");
}

console.log("\n— unfinished endings, at any length —");
{
  const plan = "I now have a complete understanding of the architecture. Let me implement the dream-diary tool. Here's my plan:\n\n1. Create `backend/src/tasks/dreamDiary.ts` — the new Task\n2. Register it in `registry.ts`\n3. Add a voice line in `voiceLines.ts`\n4. Add it to `DEFAULT_TOOL_CATEGORY` in `tools/categories.ts`\n5. Add a section in `docs/TOOLS.md`\n\nThe tool logic:\n1. Parse the user's dream description\n2. Use LLM to extract: date (or default today), and determine if it matches an existing dream\n3. Search the diary for the relevant day's page, look for existing dreams\n4. Format as \"Dream N — Title\" with Location/Characters/User notes\n5. Either append a new entry or update the existing one\n\nLet me also check how `indexDay` works and look at the `searchDiary` function to understand the search mechanism better before writing the tool.";
  ok(plan.length > 600 && endsOnPromise(plan), "a 900-char plan ending on \"Let me also check…\" ends on a promise");
  ok(endsDangling("First, the tool file:"), "a bare \"First, the tool file:\" dangles");
  ok(!endsDangling("Done. The fix is in src/a.ts:31."), "a line number is not a dangling colon");
  // Verbatim, session d08c605d — accepted as the final answer; the operator had to type "go".
  ok(endsDangling("I have the full file. Now I'll make all four fixes. Let me do them in sequence.\n\n**Fix 1: `renderRecord` — drop the `###` line (fix 3)**"), "a reply ending on a bold section title dangles");
  ok(endsDangling("Plan below.\n\n## Step 1"), "a reply ending on a markdown heading dangles");
  ok(!endsDangling("Wrote dream.ts and wired it in.\n\n**Typecheck passes.**"), "a bold SENTENCE is a conclusion, not a title");
  ok(!endsDangling("**Fix 1: drop the heading**"), "a one-line reply is not judged by its shape");
}

console.log('\n— necessity is a promise too: "I need to …" and then the turn ended —');
{
  // The reported miss. On an answering turn (every unclassified turn) a reply after tool calls is kept
  // when `reportsRatherThanPromises` says so — and it said so for every one of these, ending the turn.
  for (const t of [
    'I read the router. I need to check how the guards are registered.',
    'Now I need to look at the migration before changing anything.',
    'Good, that compiles. I have to verify the caller as well.',
    'The test still fails. We need to update the fixture.',
    "OK. I’ll check the config next.",
    "That's the shape of it. Let's look at the handler.",
    'I should check whether the cache is invalidated.',
    "I'm about to run the suite.",
    'Понял. Мне нужно проверить конфиг.',
    'Надо сначала посмотреть на роутер.',
    // Verbatim from one real session, where each ended the turn and the operator had to type "Go on".
    'Now I need to fix the stale test file — it references `MyApp` which no longer exists.',
    'The test fails because `GoRouter` is async — the first frame renders nothing. I need to add a pump delay after `pumpWidget`.',
    'I need to see the top of `main.dart` to find the settings button text.',
    'I need to add the `flutter/material.dart` import to the test file since `Icons.settings` requires it.',
  ]) {
    ok(!reportsRatherThanPromises(t), `kept going, not accepted as the answer: ${JSON.stringify(t.slice(0, 50))}`);
    ok(idle(t), `  → and nudged when nothing ran: ${JSON.stringify(t.slice(0, 40))}`);
  }

  // What must NOT fire: questions to the operator, requests for input, and prose that merely uses the words.
  for (const t of [
    'Do I need to restart the server for this to apply?',
    'I need to know which environment you are deploying to.',
    'I should note that the second handler is never registered at boot.',
    'I must say the existing tests cover this well.',
    'The leak is at src/pool.ts:88 — the handle is never released. I need to stress that it only happens under load.',
    'The cache is invalidated on every write, so the stale read cannot come from there.',
  ]) ok(reportsRatherThanPromises(t), `still an answer: ${JSON.stringify(t.slice(0, 52))}`);

  // An anchor BEFORE the necessity means it delivered first, same rule as for "I will".
  ok(reportsRatherThanPromises('The bug is at src/queue.ts:31 — the lock is released twice. I need to write a test for it next.'),
    'a finding followed by "I need to …" is a finding with a note');
}

// ── an edit request is a build turn even when triage did not run (agent/turn-kind.ts) ──
// Measured on one bug-fix task: five of six turns ended on "… `Keys.cs` … Let me do the edits now."
// because the turn was judged a question and the anchor before the promise read as a finding.
{
  const K = await import(`file://${join(DIST, 'agent', 'turn-kind.js')}`);
  K.resetTurnKindForTests();
  for (const [input, want] of [
    ['Perform the analysis and update Parser.cs as the ticket suggests, if necessary.', 'build'],
    ['Okay. Perform the check and fix if needed.', 'build'],
    ['Go on', 'build'],
    ['Okay, please add those fixes', 'build'],
    ['Okay, do the edits', 'build'],
    ['How does the parser handle escapes?', null],
    ['Explain why the row is missing', null],
    ['What would you change to add a new case?', null],
    ['Go on', null],
    ['Read the ticket and summarise it', null],
  ]) ok(K.guessTurnKind(input) === want, `turn kind ${want ?? 'answer'}: ${JSON.stringify(input.slice(0, 50))}`);
  ok(announcesNextAction('I have all the context I need. Let me make the remaining edits now.'),
    'a bare "let me make the edits now" is a promise — on a build turn it is answered, even before any tool ran');
}

console.log(fails ? `\nannounced check: ${fails} FAILED` : '\nannounced check: all passed');
process.exit(fails ? 1 : 0);
