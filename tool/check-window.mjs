/**
 * check-window.mjs — the context window must be evicted in ONE BITE, not one message per round.
 *
 * This is a PERFORMANCE contract, and it is invisible in any output: an agent that trims to exactly
 * the budget is correct in every answer it gives and takes 27 seconds per round to give it, because
 * the server's KV cache matches nothing after the first evicted message and reprocesses the whole
 * prompt. Measured through the gateway: 920 prompt tokens -> 0.56s, 17,594 -> 26.9s.
 *
 * So the gate asserts the property that keeps the cache alive: after a trim, there is HEADROOM — the
 * next rounds can append without evicting again.
 */
import { readFileSync } from 'node:fs';
import { trimToContext, compressOldest, noteRanCall, renderCallLedger, resetCallLedger, resetSessionLedger } from '../dist/agent.js';

const fail = (m) => { console.error(`FAIL: ${m}`); process.exit(1); };
const msg = (role, chars) => ({ role, content: 'x'.repeat(chars) });

// CONSERVATIVE_CONTEXT is 16384 when no model has resolved; reserve is 2000; 3 chars per token.
const CTX = 16384, RESERVE = 2000, CPT = 3;
const budget = CTX - RESERVE;
const tokens = (ms) => ms.reduce((n, m) => n + Math.ceil(m.content.length / CPT), 0);

// A window well over budget: system + 60 history messages + the volatile turn.
const history = Array.from({ length: 60 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', 1500));
const messages = [msg('system', 3000), ...history, msg('user', 600)];
if (tokens(messages) <= budget) fail('fixture is not over budget — the gate would prove nothing');

const trimmed = trimToContext(messages);
const after = tokens(trimmed);
if (after > budget) fail(`trim left ${after} tokens, over the ${budget} budget`);

// THE POINT: headroom. Trimming to exactly the budget re-evicts every round and kills the cache.
const headroom = budget - after;
if (headroom < budget * 0.15) {
  fail(`trimmed to ${after}/${budget} — only ${headroom} tokens of headroom, so the next round evicts again `
     + 'and the KV cache is invalidated every round (this is the 27s-per-round bug)');
}

// The system message must survive untouched — it is the cached prefix.
if (trimmed[0].content !== messages[0].content) fail('the system message was altered or dropped');
// The volatile turn (this round's instruction) must survive.
if (trimmed[trimmed.length - 1].content !== messages[messages.length - 1].content) {
  fail('the last message (this round\'s instruction) was dropped');
}

// Under budget: nothing may be touched at all.
const small = [msg('system', 300), msg('user', 300)];
if (trimToContext(small).length !== 2) fail('a window under budget was trimmed');

// A reserve for what rides OUTSIDE the messages (native tool schemas) shrinks the budget by its size:
// a window that fits on its own must be cut once the schemas are counted.
const snug = [msg('system', 3000), ...Array.from({ length: 20 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', 1500)), msg('user', 600)];
if (trimToContext(snug).length !== snug.length) fail('fixture: the snug window should fit with no reserve');
const reserved = trimToContext(snug, 4000);
if (reserved.length >= snug.length) fail('a schema reserve did not shrink the budget — native schemas would go uncounted');
if (tokens(reserved) > budget - 4000) fail('the trim ignored the reserve when choosing how far to cut');

// ── compression fires on the BUDGET, never on message age ────────────────────────────────
//
// The old rule compressed every tool result older than the four most recent, permanently, whatever the
// window looked like. Measured cost: a session climbed to 21.4k tokens, fell to 15.7k as the first
// results aged out, and sat near 13.8k for ten more rounds with 42,000 tokens unused. There is no
// output in which that is visible — the answers just get worse — so it is asserted here.

const tr = (chars) => ({ role: 'user', content: `<tool_response>\n${'y'.repeat(chars)}\n</tool_response>` });

// A window that FITS: not one character may be touched, however old the results are. Every result here
// is over the 2,000-char compression size, so they are all ELIGIBLE — the only reason to leave them
// alone is that the budget does not need them, which is the property under test.
const roomy = Array.from({ length: 8 }, () => tr(2500));
const roomyBefore = roomy.map((m) => m.content.length);
if (tokens(roomy) + 3000 > budget * 0.75) fail('fixture does not fit the compression threshold — the gate would prove nothing');
const quiet = compressOldest(roomy, 3000);
if (quiet.count !== 0 || quiet.dropped !== 0) {
  fail(`compressed ${quiet.count} result(s) in a window that fits — this is the starvation bug: `
     + `${tokens(roomy)} tokens against a ${budget} budget and it still cut history`);
}
if (roomy.some((m, i) => m.content.length !== roomyBefore[i])) fail('a result was mutated while the window fit');

// A window that does NOT fit: compress, oldest first, and STOP once it fits.
//
// Sized so compression CAN reach the target with results to spare — that is the only fixture in which
// "it stopped early" and "it ran out of things to cut" are distinguishable. Two very large old results,
// then two eligible smaller ones, then the recent tail: cutting the large pair is enough.
const tight = [...Array.from({ length: 2 }, () => tr(18_000)), ...Array.from({ length: 2 }, () => tr(2600)), ...Array.from({ length: 4 }, () => tr(500))];
const tightBefore = tight.map((m) => m.content.length);
if (tokens(tight) + 500 <= budget * 0.75) fail('fixture is under the compression threshold — the gate would prove nothing');
const cut = compressOldest(tight, 500);
if (cut.count === 0) fail('a window well over budget was not compressed at all');
if (cut.dropped <= 0) fail('compression reported no characters dropped');

// Oldest first: the compressed ones must be a PREFIX of the window.
const shrunk = tight.map((m, i) => m.content.length < tightBefore[i]);
const lastShrunk = shrunk.lastIndexOf(true);
if (shrunk.slice(0, lastShrunk + 1).some((v) => !v)) {
  fail('compression skipped an older result and took a newer one — eviction order must be oldest-first');
}
// The four most recent are never touched, whatever the pressure.
if (shrunk.slice(-4).some(Boolean)) fail('one of the four most recent results was compressed');
// And it must STOP, not flatten everything it is allowed to touch.
if (shrunk.slice(0, -4).every(Boolean)) {
  fail('every eligible result was compressed — it must stop as soon as the prompt fits, or this is the '
     + 'old behaviour with a budget check bolted on the front');
}
// Written back into the caller's array: compression is one-way, or the KV prefix moves every round.
if (tight[0].content.length >= tightBefore[0]) fail('compression was not written back — next round re-does it');

// ONE DEEP CUT. After a pass there must be room for as much work again, or the next pass comes a few
// rounds later and the server re-reads everything each time (four passes in one ticket, 4.4 min each).
if (tokens(tight) + 500 > budget * 0.4) fail(`a pass left ${tokens(tight) + 500} of ${budget} tokens — the next one is a few rounds away`);
// And stubs count as window too: a long session's first-size stubs alone are over the target, so they are cut again.
const stubs = Array.from({ length: 40 }, () => tr(2000));
compressOldest(stubs, 500);
if (tokens(stubs) + 500 > budget * 0.75) fail('old stubs were left at their first size — nothing can bring a long session back under the trigger');
const cutOnce = stubs.map((m) => m.content);
compressOldest(stubs, 500);
if (stubs.some((m, i) => m.content !== cutOnce[i])) fail('a second pass rewrote an already cut result — the prefix moves for nothing');

// ── the start of the prompt stands still between rounds, and between turns ──────────────
//
// Whatever moves it makes the server read everything again. A session at the message backstop lost its
// oldest message on every push, so every round re-read 195k tokens: 5.2 minutes a round, for good.
{
  const W = await import('../dist/agent/window.js');
  const { st, conversationWindow } = await import('../dist/agent/state.js');
  conversationWindow.length = 0;
  for (let i = 0; i <= W.WINDOW_HARD_MAX; i++) W.pushToWindow(i % 2 ? 'assistant' : 'user', `message ${i}`);
  let moved = 0;
  for (let i = 0; i < 100; i++) {
    const first = conversationWindow[0];
    W.pushToWindow(i % 2 ? 'assistant' : 'user', `later ${i}`);
    if (conversationWindow[0] !== first) moved++;
  }
  if (moved) fail(`the oldest message changed in ${moved} of 100 pushes past the backstop — each one is a full re-read`);
  conversationWindow.length = 0;
  // The digest of trimmed history stands right after the system prompt, so a new turn may not drop it.
  const { resetCounters } = await import('../dist/agent/facts.js');
  st.evictionDigest = 'what was read';
  resetCounters();
  if (st.evictionDigest !== 'what was read') fail('a new turn dropped the digest from the front of the prompt — its first round re-reads everything');
  st.evictionDigest = '';
}

// ── the ledger: what already ran, always in the prompt ─────────────────────────────
//
// It exists because a result that was compressed or evicted is, from the model's side, a call it never
// made — measured as a 36-call turn re-running greps it had already been given.

resetCallLedger();
if (renderCallLedger() !== '') fail('an empty ledger rendered something');

noteRanCall('grep', 'pattern=ScoringId', true, 'Assets/Scripts/Fact.cs:12: ScoringId;\nmore lines');
noteRanCall('read_file', 'path=Fact.cs', false, 'ENOENT: no such file');
const led = renderCallLedger();
if (!led.includes('grep(pattern=ScoringId)')) fail('the ledger does not name the call it recorded');
if (!led.includes('Assets/Scripts/Fact.cs:12')) fail('the ledger dropped what the call returned');
// IT KEEPS WHAT THE CALL RETURNED, not merely that it ran. This used to assert the opposite — one line
// only, "it is a ledger, not a transcript" — and one line is the entire memory of a call once the
// window's compression has eaten the result. `bash(pytest …)` was remembered as its banner.
if (!led.includes('more lines')) fail('the ledger kept only one line — that is not enough to use the answer');
if (!/FAILED/.test(led)) fail('a failed call is not marked failed — the model cannot tell it may retry');

/**
 * HEAD, THE ERRORS FROM THE MIDDLE, AND THE TAIL.
 *
 * Head and tail alone miss the case that matters most: a long run whose failure is neither at the start
 * nor at the very end. A 200-line pytest puts its banner in the head and its summary in the tail and
 * leaves the assertion — the line naming what was expected and what arrived — in the 180 nobody sees.
 * The filter is deterministic: no model, no judgement, generous rather than precise, because this reads
 * tool output where a line containing "error" almost always is one.
 */
resetCallLedger();
const buildLog = [
  '> ayin@1.0.0 build', '> tsc',
  ...Array.from({ length: 40 }, (_, i) => `[info] compiling src/module_${i}.ts`),
  "src/plan/plan.ts(412,17): error TS2304: Cannot find name 'artifactHint'.",
  ...Array.from({ length: 40 }, (_, i) => `[info] compiling src/other_${i}.ts`),
  'Build step finished.', 'npm ERR! code 2',
].join('\n');
noteRanCall('bash', 'command=npm run build', false, buildLog);
const excerpt = renderCallLedger();
if (!/> tsc/.test(excerpt)) fail('the head of the output is missing');
if (!/npm ERR! code 2/.test(excerpt)) fail('the TAIL is missing — a failing command puts its summary at the end');
if (!/error TS2304/.test(excerpt)) fail('the error buried in the middle was not lifted out — the whole point of the filter');
if (!/line\(s\) omitted/.test(excerpt)) fail('the elision is not stated, so the model reads a sample as the whole');
if (/module_2[0-9]\.ts/.test(excerpt)) fail('the uninteresting middle was kept — the excerpt is not an excerpt');

// SHORT OUTPUT IS SHOWN WHOLE. Splitting fifteen lines into three sections invents structure to
// describe a thing that fits.
resetCallLedger();
noteRanCall('bash', 'command=ls', true, 'calc.py\ntest_calc.py\nvenv');
const short = renderCallLedger();
if (/omitted|last lines/.test(short)) fail('a short output was chopped into sections it does not need');
if (!/venv/.test(short)) fail('a short output lost its last line');

// THE BUDGET IS BOUNDED, AND EVERY CALL IS STILL LISTED.
resetCallLedger();
const long = [...Array.from({ length: 60 }, (_, i) => `line ${i} of a fairly long tool output here`), 'ERROR: broke', 'done'].join('\n');
for (let i = 0; i < 30; i++) noteRanCall('bash', `command=step-${i}`, false, long);
const budgeted = renderCallLedger();
if ((budgeted.match(/^\d+\. /gm) || []).length !== 30) fail('a call went unlisted — every call this turn must appear');
if (budgeted.length > 20000) fail(`the ledger blew its budget at ${budgeted.length} chars — bookkeeping must not crowd out the work`);
// A failure that could not afford its excerpt still has to say WHY it failed: degrading to the first
// line of a failed command shows its banner, which is the least informative line it has.
if ((budgeted.match(/ERROR: broke/g) || []).length < 20) {
  fail('out-of-budget failures lost their error line');
}
resetSessionLedger();
resetCallLedger();

/**
 * THE LEDGER MUST SAY WHERE THE ANSWER IS, not only that a call happened.
 *
 * The window compresses old observations, so a result given twenty rounds ago is — from the model's side
 * — indistinguishable from a call it never made. Every result is also a file in the session's cache, and
 * naming it is what makes the ledger usable rather than merely informative: one line instead of 200 KB.
 */
const { saveArtifact, startArtifactSession, artifactSessionDir } = await import('../dist/artifacts.js');
startArtifactSession(`check-window-${process.pid}`);
saveArtifact('grep', 'pattern=Widget', 'x'.repeat(4096));
noteRanCall('grep', 'pattern=Widget', true, 'Assets/Widget.cs:12: Widget;');
const withFile = renderCallLedger();
if (!/→ t\d+\b/.test(withFile)) fail('the ledger does not name the id holding the full result');
if (!/\d+ tokens → t\d+\b/.test(withFile)) fail('the ledger does not say how big that result is in tokens — the reader cannot decide what fits');
if (!withFile.includes(artifactSessionDir())) fail('the cache folder is not stated anywhere in the ledger');
if ((withFile.match(new RegExp(artifactSessionDir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length !== 1) {
  fail('the folder is repeated per line — it must be stated once, not sixty times');
}
noteRanCall('read_file', 'path=NeverRan.cs', false, 'ENOENT');
if (/NeverRan\.cs\)[^\n]*\[\d+ tokens/.test(renderCallLedger())) fail('a call with no cached result was given a file anyway');

/**
 * THE MAP MUST SURVIVE THE TURN BOUNDARY.
 *
 * The turn's detail is cleared — a new question searches again — but the files stay on disk for the whole
 * session, and dropping the pointer to them meant "read the controller I inspected two questions ago" had
 * nowhere to point. Only what is needed to fetch it is carried: the call and its file, never the gist.
 */
resetCallLedger();
const nextTurn = renderCallLedger();
if (!/From earlier turns this session/.test(nextTurn)) fail('the cache map did not survive the turn boundary');
if (!/\bt\d+\s+grep\(/.test(nextTurn)) fail('the carried entry does not name its id');
if (/Assets\/Widget\.cs:12/.test(nextTurn)) fail('the gist was carried too — that belonged to the turn that asked');
if (!/nothing yet in this turn/.test(nextTurn)) fail('the empty current turn is not stated, so the list reads as this turn\'s work');
resetSessionLedger();
if (renderCallLedger() !== '') fail('a session with no calls at all still rendered a ledger');
// A gate that leaves a session folder behind every run is a gate that fills the cache it is testing.
(await import('node:fs')).rmSync(artifactSessionDir(), { recursive: true, force: true });

/**
 * EVERY CALL IS LISTED; the CHARACTERS are what is bounded.
 *
 * This used to render only the last 60 calls, so on a long turn the model was told about its own recent
 * work and nothing about the rest — which is the same hole the ledger exists to close, moved further
 * down the turn. What must stay bounded is the cost: the detail budget is spent newest-first and
 * DEGRADES (full excerpt, then the errors alone, then the call line by itself) rather than stopping, so
 * a 300-call turn still names all 300 without putting a quarter of the window in front of the work.
 */
resetCallLedger();
for (let i = 0; i < 300; i++) noteRanCall('bash', `cmd=echo ${i}`, true, `line ${i}`);
const big = renderCallLedger();
const lines = big.split('\n').filter((l) => /^\d+\. /.test(l));
// ACCOUNTED FOR, not necessarily LISTED. "Every call gets its own line" was affordable only at the
// 12-char parameters this case uses; see the long-parameter case below for what it cost in the field.
// The invariant that survives is that no call vanishes silently: it is listed, or it is in the tally.
const tallied = /Earlier in this turn \((\d+) call\(s\)/.exec(big);
const accounted = lines.length + (tallied ? Number(tallied[1]) : 0);
if (accounted !== 300) fail(`${accounted} of 300 calls accounted for — a call vanished from the ledger`);
if (big.length > 14000) fail(`300 short calls rendered ${big.length} chars — the render must stay bounded`);

/**
 * LONG PARAMETERS — the case this gate did not have, and the one that actually happened.
 *
 * Every case above used a 12-character parameter, so the unbounded `${c.params}` in the call line never
 * showed up. In the field a `bash` command is a multi-line Python heredoc: measured on a real run, 379
 * calls averaging 142 parameter chars put ~19,200 tokens of bare call lines into a 40,000 window, on
 * every one of 348 rounds. The detail budget was holding perfectly; the line it prefixes was not bounded
 * at all.
 */
resetCallLedger();
const fatParam = 'command=cd /testbed && python -c "' + 'import astroid; code = ' + "'''".repeat(3)
  + Array.from({ length: 12 }, (_, i) => `class C${i}(object):    def __init__(self, a: str = None): self.a = a`).join(' ')
  + '"';
for (let i = 0; i < 380; i++) noteRanCall('bash', `${fatParam} # ${i}`, true, `line ${i}`);
const fat = renderCallLedger();
if (fat.length > 20000) fail(`380 long-parameter calls rendered ${fat.length} chars — parameters are not clipped`);
const fatTally = /Earlier in this turn \((\d+) call\(s\)/.exec(fat);
const fatListed = fat.split('\n').filter((l) => /^\d+\. /.test(l)).length;
if (fatListed + (fatTally ? Number(fatTally[1]) : 0) !== 380) fail('a long-parameter call vanished from the ledger');
if (!fat.includes('…')) fail('long parameters were not clipped');

resetCallLedger();
const longOut = Array.from({ length: 60 }, (_, i) => `output line ${i} which is reasonably long for a tool result`).join('\n');
for (let i = 0; i < 300; i++) noteRanCall('bash', `cmd=step ${i}`, false, longOut);
const huge = renderCallLedger();
if ((huge.split('\n').filter((l) => /^\d+\. /.test(l))).length !== 300) fail('a call went unlisted on a long turn');
if (huge.length > 30000) fail(`300 LONG failing calls rendered ${huge.length} chars — the degradation ladder is not holding`);
// The old render dropped calls past 60 and printed a "[N earlier call(s) not listed]" seam to admit it.
// Nothing is dropped now, so the seam must NOT appear — it would be describing an elision that no
// longer happens, which is worse than no seam at all.
if (/earlier call\(s\) not listed/.test(big)) fail('the render still prints a drop seam, but nothing is dropped any more');
if (!big.includes('cmd=echo 299')) fail('the render kept the oldest calls instead of the most recent');
resetCallLedger();

/**
 * FILE VIEWS — materialize once, then say what changed.
 *
 * The case these exist for: one run read the same files for 348 rounds and every copy landed in
 * full, because the guard appended an INCREMENTING "[REPEAT n:" to exactly the messages that were
 * repeats, so no two were byte-equal and the dedupe never fired. 101 warnings, 18 dedupes.
 */
const fv = await import('../dist/file-view.js');
// A REALISTIC SIZE. The first draft used a 60-char file and asserted the pointer was shorter than it —
// which it is not, and cannot be: a pointer that explains itself costs ~200 chars. The claim worth
// testing is that the CONTENTS are not re-sent, not that the reply is short in absolute terms.
const FILE = Array.from({ length: 80 }, (_, i) => `    def method_${i}(self, a: str = None):  # line ${i}`).join('\n')
  + '\n    def __init__(self, a: str = None):\n        self.a = a\n';
const win = [];
const push = (body) => { win.push({ role: 'user', content: '<tool_response>' + body + '</tool_response>' }); return body; };

fv.resetFileViews();
const first = fv.shapeFileResult('read_file', { path: 'f.py' }, FILE, FILE, win);
if (first.body !== FILE) fail('a first read must materialize the file in full');
push(first.body);

const again = fv.shapeFileResult('read_file', { path: 'f.py' }, FILE, FILE, win);
if (again.body.includes('method_40')) fail('an unchanged re-read re-sent the file contents');
if (again.body.length > 400) fail(`an unchanged re-read cost ${again.body.length} chars — it must be a pointer`);
if (!/unchanged/.test(again.body)) fail('an unchanged re-read must say so');
if (!again.suppressRepeatNote) fail('the REPEAT note must be suppressed — it is what broke dedupe');

const EDITED = FILE.replace('    def __init__(self, a: str = None):', '    def __init__(self, a: int = 0):');
const diffed = fv.shapeFileResult('read_file', { path: 'f.py' }, EDITED, EDITED, win);
if (!/CHANGED/.test(diffed.body)) fail('a changed re-read must report the change');
if (!/^\+.*a: int/m.test(diffed.body)) fail('the diff must show the new line');
if (diffed.body.includes('method_40')) fail('a small edit re-sent the whole file instead of a diff');

// A DIFFERENT REGION IS A DIFFERENT QUESTION — never answered with a diff of bytes never seen.
const region = fv.shapeFileResult('read_file', { path: 'f.py', offset: 40, limit: 10 }, FILE, FILE, win);
if (region.body !== FILE) fail('a new region must materialize, not diff against another region');

// EVICTION: if the copy is gone from the window, there is no copy — materialize again.
win.length = 0;
const afterEvict = fv.shapeFileResult('read_file', { path: 'f.py' }, EDITED, EDITED, win);
if (afterEvict.body !== EDITED) fail('after eviction the file must be materialized again, not diffed');
fv.resetFileViews();
console.log('             file views: materialize / unchanged / diff / region / eviction all hold');

/**
 * ECHO REFUSAL — the same BYTES, not the same parameters.
 *
 * a run with a healthy context: 573 rounds, zero edits, 372 `git status && git diff` calls all
 * returning "(no output)". The parameters varied (`&&` vs `;`, a trailing `ls`) so a parameter key saw
 * four calls; `git status` names no path so the content witness had nothing to hash. The output was
 * identical every time.
 */
const tg = await import('../dist/tool-guard.js');
tg.resetOutputEchoes();
if (tg.refuseIfEcho('bash', '') !== null) fail('a first result must pass through');
if (tg.refuseIfEcho('bash', '') !== null) fail('a second identical result is a confirmation, not a loop');
const third = tg.refuseIfEcho('bash', '');
if (third === null) fail('a third identical result must be refused');
if (!/REFUSED/.test(third)) fail('the refusal must say so');
// NEW BYTES ARE THEIR OWN QUESTION — "does the test pass now" keeps working because a different
// answer has its own count, not because it clears anybody else's.
if (tg.refuseIfEcho('bash', 'now it fails differently') !== null) fail('a changed result must pass through');
if (tg.refuseIfEcho('bash', 'now it fails differently') !== null) fail('a second new-byte result is a confirmation');

/**
 * INTERLEAVED — the case the first implementation got wrong, and the only case that mattered.
 *
 * Keying on the tool and comparing against the PREVIOUS result alone gave 25 refusals on a real run
 * and ZERO on another run, the one with 372 identical `git status` calls: one `pytest` between any two
 * of them reset the counter. Consecutiveness was never the property; recurrence is.
 */
tg.resetOutputEchoes();
let refusedInterleaved = 0;
for (let i = 0; i < 6; i++) {
  if (tg.refuseIfEcho('bash', 'ON BRANCH MAIN\nnothing to commit') !== null) refusedInterleaved++;
  tg.refuseIfEcho('bash', `pytest run ${i} — different every time`);   // the interleaving call
}
if (refusedInterleaved === 0) fail('an interleaved identical result was never refused — the loop is still invisible');
if (refusedInterleaved < 3) fail(`only ${refusedInterleaved} of 6 interleaved repeats refused`);
// The exit and the mutators are never refused.
tg.resetOutputEchoes();
for (let i = 0; i < 5; i++) {
  if (tg.refuseIfEcho('finish', 'done') !== null) fail('finish must never be refused');
  if (tg.refuseIfEcho('str_replace', 'ok') !== null) fail('an edit must never be refused');
}
tg.resetOutputEchoes();
console.log('             echo refusal: 3rd identical refused, new bytes reset, finish/edit exempt');

/**
 * SKEPTIC PASS — the exit is gated on a proof attempt, once per turn.
 *
 * Measured across 20 instances: computational bugs got an edit 12/13; bugs whose symptom is a rendered
 * artefact got one 1/6 (three rendering repositories, 0/5 between them). one of them wrote the correct fix and
 * refused to apply it — "I did not run the LaTeX build to verify the exact rendered output".
 */
const sk = await import('../dist/skeptic-pass.js');
const base = { changedFiles: ['a.py'], provenSinceEdit: false, isDiagnosisOnly: false, roundsLeft: 40 };

sk.resetSkepticPass();
const skFirst = sk.skepticInjection(base);
if (!skFirst) fail('an edit with no proof must be held for verification');
if (!/observation/i.test(skFirst)) fail('the injection must ask for an observation');
if (!skFirst.includes('look(')) fail('the injection must offer the visual path');
if (!sk.inSkepticPass()) fail('the pass must be open after it fires');

// ONCE PER TURN — a gate that re-triggers on its own answer is a loop.
if (sk.skepticInjection(base) !== null) fail('the pass fired twice in one turn');
sk.closeSkepticPass();
if (sk.inSkepticPass()) fail('closing the pass left it open');

// every skip is a case where it would spend rounds and learn nothing
sk.resetSkepticPass();
if (sk.skepticInjection({ ...base, changedFiles: [] }) !== null) fail('nothing changed — nothing to falsify');
sk.resetSkepticPass();
if (sk.skepticInjection({ ...base, provenSinceEdit: true }) !== null) fail('a clean run after the edit is already proof');
sk.resetSkepticPass();
if (sk.skepticInjection({ ...base, isDiagnosisOnly: true }) !== null) fail('a diagnosis-only finish makes no claim to test');
// IT MUST FIRE EVEN WITH THE TURN BUDGET SPENT — that is the case that actually happens. Measured:
// one run called finish once, at round 89 of 90, because the convergence ladder tells the
// model to finish at the end. A pass funded from the same budget is always broke when it is needed.
sk.resetSkepticPass();
if (sk.skepticInjection({ ...base, roundsLeft: 0 }) === null) fail('the pass must fire on its own reserve even with the turn budget spent');

// the budget expires on its own so a silent model cannot hold the exit open forever
sk.resetSkepticPass();
sk.skepticInjection({ ...base, roundsLeft: 5 });
for (let i = 0; i < 10; i++) sk.tickSkepticPass();
if (sk.inSkepticPass()) fail('the pass never expired — finish could be held indefinitely');
sk.resetSkepticPass();
console.log('             skeptic pass: fires once, skips when proven, expires on budget');

/**
 * FINISH IS THE ONLY HEADLESS EXIT — asserted against the SOURCE, because this is a control-flow
 * property and there is nothing to import that reveals it.
 *
 * The `double_text` exit ended six of six empty-patch runs, each with an intention as its last words.
 * Interactive keeps its text exit: there a reply IS the answer and someone reads it.
 */
const { readdirSync: rdAgent, existsSync } = await import('node:fs');
const agentDirUrl = new URL('../src/agent/', import.meta.url);
const agentSrc = [new URL('../src/agent.ts', import.meta.url), ...(existsSync(agentDirUrl) ? rdAgent(agentDirUrl) : []).filter((f) => f.endsWith('.ts')).sort().map((f) => new URL(f, agentDirUrl))]
  .map((u) => readFileSync(u, 'utf8')).join('\n');
// The headless branch is the `if (HEADLESS) {` NEAREST before the double_text exit — not the first in the file.
const doubleTextAt = agentSrc.indexOf("reason: 'double_text'");
const headlessBlock = agentSrc.slice(agentSrc.lastIndexOf('if (HEADLESS) {', doubleTextAt), doubleTextAt);
if (/if \(consecutiveText < 2\)/.test(headlessBlock)) {
  fail('the headless text branch still exits after N prose replies — finish() must be the only way out');
}
// The nudge is the one no-call note now (`agent/no-call.ts` + `prompts/ayin/noCallMade.txt`).
const noCallSrc = readFileSync(new URL('../src/agent/no-call.ts', import.meta.url), 'utf8');
const noCallPrompt = readFileSync(new URL('../prompts/ayin/noCallMade.txt', import.meta.url), 'utf8');
if (!/answerNoCall\(/.test(headlessBlock) || !/HEADLESS \? 'This session is headless/.test(noCallSrc) || !/finish/.test(noCallPrompt)) {
  fail('the headless nudge must say the session is headless and name finish as the exit');
}
if (/finish\(/.test(noCallPrompt)) fail('the note spells a call in a syntax no dialect parses — name the tool, never show a call shape');
console.log('             exits: finish() is the only headless exit; prose always continues');

console.log(`check-window: OK — trimmed to ${after}/${budget} tokens, ${headroom} of headroom, prefix intact`);
console.log(`             compression: ${quiet.count} cuts when it fits, ${cut.count} when it does not (${cut.dropped} chars)`);
console.log(`             ledger: ${lines.length} lines rendered from 300 calls, newest kept`);

// The volatile turn survives eviction (session 7db5c2e1): one huge tool_response must not be the
// only message left — Qwen's template rejects a prompt with no user query (HTTP 500).
{
  const vol = { role: 'user', content: '<session-context>\n[Round 14.]\n</session-context>' };
  const ms = [msg('system', 3000), msg('user', 900), msg('assistant', 300), tr(budget * CPT * 0.65), vol];
  const out = trimToContext(ms);
  if (out[out.length - 1] !== vol) fail('the volatile turn was evicted — the prompt can end up with no user query');
  if (!out.some((m) => m.role === 'user' && !m.content.startsWith('<tool_response>'))) fail('no user query left after trim');
  console.log(`             volatile turn kept through a ${out.length}-message trim`);
}

// ── a reply with no tool call is ANSWERED, and a second one replaces the first ───────────────────
{
  const { answerNoCall } = await import('../dist/agent/no-call.js');
  const { conversationWindow: win } = await import('../dist/agent/state.js');
  win.length = 0;
  win.push({ role: 'user', content: 'the task' });
  const turn = { noCallReplies: 0, mutations: 0 };
  answerNoCall(turn, 'Let me check the parser next.');
  if (win.length !== 3) fail(`a no-call reply was not kept with its note (${win.length} messages)`);
  if (win[1].role !== 'assistant' || !win[1].content.includes('check the parser')) fail('the model does not see its own reply — the next prompt would be the one that just failed');
  if (!/attempt 1\b/.test(win[2].content) || !/Nothing has been changed/.test(win[2].content)) fail('the note does not state the attempt and what the turn has changed');
  const first = win[2].content;
  turn.mutations = 2;
  answerNoCall(turn, 'Now I will fix it.');
  if (win.length !== 3) fail(`a second no-call reply stacked instead of replacing the first (${win.length} messages)`);
  if (win[2].content === first || !/attempt 2\b/.test(win[2].content) || !/2 edit\(s\)/.test(win[2].content)) fail('the second note is the same text as the first — identical context, identical reply');
  if (!win[1].content.includes('fix it')) fail('the replaced pair kept the old reply');
  // Real work in between: the earlier attempt is history now and must not be removed.
  win.push({ role: 'user', content: '<tool_response>\nok\n</tool_response>' });
  answerNoCall(turn, 'Done, I think.');
  if (win.length !== 6) fail('a no-call reply after real work removed something it did not own');
  win.length = 0;
}

// ── the turn in flight is on disk every round, and only a kill leaves it there ───────────────────
{
  const ss = await import('../dist/session-store.js');
  const before = ss.getSessionId();
  const id = `gate-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  ss.setSessionId(id);
  const cwd = `/gate/${id}`;
  const window = [{ role: 'user', content: 'q' }, { role: 'assistant', content: '', toolCall: { name: 'read_file', params: { path: 'a' } } }];
  ss.saveTurnJournal({ cwd, goal: 'the request', round: 4, startedAt: new Date().toISOString(), window });
  const loaded = ss.loadTurnJournal(id);
  if (!loaded || loaded.round !== 4 || loaded.window[1].toolCall?.name !== 'read_file') fail('a saved turn did not come back with its round and its recorded calls');
  if (ss.findInterruptedTurn(cwd, 'the request')) fail('a turn whose writer is ALIVE was offered for resume — that is a turn in progress');
  // The same journal from a writer that is gone.
  const { writeFileSync, readdirSync: rd, rmSync: rm } = await import('node:fs');
  const { join } = await import('node:path');
  const { homedir } = await import('node:os');
  const dir = join(homedir(), '.ayin-cli', 'sessions');
  const path = join(dir, `${id}.turn.json`);
  const dead = { ...loaded, pid: 2 ** 22 + 12345 };
  writeFileSync(path, JSON.stringify(dead));
  if (!ss.findInterruptedTurn(cwd, 'the request')) fail('an interrupted turn for this directory and request was not found');
  if (ss.findInterruptedTurn(cwd, 'another request')) fail('a turn for a DIFFERENT request was offered for resume');
  if (ss.findInterruptedTurn('/elsewhere', 'the request')) fail('a turn from another directory was offered for resume');
  writeFileSync(path, JSON.stringify({ ...dead, savedAt: new Date(Date.now() - 2 * ss.TURN_RESUME_MAX_AGE_MS).toISOString() }));
  if (ss.findInterruptedTurn(cwd, 'the request')) fail('a stale turn was offered for resume');
  writeFileSync(path, '{ half a file');
  if (ss.findInterruptedTurn(cwd, 'the request') !== null) fail('a corrupt journal was not treated as nothing to resume');
  ss.clearTurnJournal(id);
  if (rd(dir).some((n) => n.startsWith(id))) { rm(path, { force: true }); fail('clearing the journal left a file behind'); }
  if (before) ss.setSessionId(before);
}

// Exit explicitly: importing the agent drags in modules that hold the event loop open (the blessed
// screen, a keep-alive HTTP pool). A gate that hangs is a gate that gets deleted.
process.exit(0);
