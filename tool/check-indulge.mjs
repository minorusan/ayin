#!/usr/bin/env node
/**
 * check-indulge — the corpus store's survival properties, against a real filesystem.
 *
 * `npm run check:indulge` (needs a build first). No LLM, no network: it builds a throwaway store in
 * the OS temp dir, drives it through a run, tears a line off the end of a JSONL the way a power cut
 * does, leaves a dead process's lock behind, and asserts the corpus comes back on its own.
 *
 * It exists because `indulge` is an OVERNIGHT job. The operator starts it and closes the laptop, so
 * the only thing standing between eight hours of GPU time and a reboot at 02:00 is that every
 * record is on disk the moment it exists and that a restart can tell what was in flight. None of
 * that is visible to a typecheck: a store that batches writes in memory, or one that needs a human
 * to delete a stale lock, compiles perfectly and loses the night.
 *
 * Kept honest by a second property: the ids must be STABLE. A re-run that recomputes a different id
 * for the same question re-answers work it already has, which turns "ask indulge again" from an
 * expansion into a restart that also doubles the corpus.
 */

// Declare ourselves headless BEFORE importing anything from dist: `answer.js` wires the tool
// runtime, and `ui/index.ts` builds real blessed widgets at module load unless HEADLESS is set —
// which grabs the terminal and leaves escape codes behind when the process exits.
if (!process.argv.includes('-p')) process.argv.push('-p');

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TMP = mkdtempSync(join(tmpdir(), 'ayin-indulge-'));
const REPO = join(TMP, 'repo');
process.env.AYIN_RAG_DIR = join(TMP, 'rag');

let fails = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? '  ok  ' : '  FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) fails++;
};

const S = await import(join(ROOT, 'dist/indulge/store.js'));
const prompts = await import(join(ROOT, 'dist/prompts.js'));

mkdirSync(join(REPO, 'src'), { recursive: true });
writeFileSync(join(REPO, 'src/A.cs'), 'class A {\n  void Ingest() {}\n}\n');
execFileSync('git', ['-C', REPO, 'init', '-q'], { stdio: 'ignore' });
const gitSha = execFileSync('git', ['-C', REPO, 'hash-object', 'src/A.cs'], { encoding: 'utf-8' }).trim();

// ── identity: a chunk's proof is checkable by hand, and ids never drift ──────────

ok(S.blobSha(readFileSync(join(REPO, 'src/A.cs'))) === gitSha,
  'blobSha is git\'s blob sha, so sourceSha can be checked with git hash-object');
ok(S.repoKey(REPO) === S.repoKey(REPO + '/'), 'repoKey ignores a trailing slash');
// REVERSED in 1.0.268, deliberately. This used to assert that two checkouts of one repo were
// separate corpora, reasoning that they sit on different commits. That predated the staleness
// layer: every chunk is now labelled per-file against the tree in front of it, so sharing one
// corpus across checkouts is safe — and keying on the absolute path made a corpus unmovable
// between machines, which is the whole point of building one overnight on a bigger box.
{
  const clone = join(TMP, 'clone-elsewhere');
  mkdirSync(clone, { recursive: true });
  execFileSync('bash', ['-c', `git init -q . && git remote add origin https://example.invalid/o/r.git`], { cwd: clone, stdio: 'ignore' });
  execFileSync('bash', ['-c', `git remote add origin https://example.invalid/o/r.git 2>/dev/null; true`], { cwd: REPO, stdio: 'ignore' });
  ok(S.repoKey(REPO) === S.repoKey(clone),
    'two checkouts of the SAME repo share one corpus — that is what makes it portable', `${S.repoKey(REPO)} vs ${S.repoKey(clone)}`);
  ok(S.repoIdentity(REPO).kind === 'remote', 'identity prefers the remote — stable across clones and machines');
  ok(S.normalizeRemote('git@github.com:o/r.git') === S.normalizeRemote('https://github.com/o/r/'),
    'ssh and https forms of one remote normalise to the same identity');
  execFileSync('bash', ['-c', 'git remote remove origin'], { cwd: REPO, stdio: 'ignore' });
  // A root commit only exists once something has been committed — until then there is nothing
  // stable to key on, which is itself the correct answer.
  ok(S.repoIdentity(REPO).kind === 'path', 'a git repo with NO commits has no stable identity yet — path, honestly');
  execFileSync('bash', ['-c', 'git add -A && git -c user.email=t@t -c user.name=t commit -qm first'], { cwd: REPO, stdio: 'ignore' });
  ok(S.repoIdentity(REPO).kind === 'root', 'once committed and with no remote, it keys on the ROOT COMMIT — identical in every clone');
  ok(S.repoIdentity(join(TMP, 'not-a-repo-at-all')).kind === 'path',
    'a plain directory falls back to its path, and says so rather than pretending to be portable');
}

const ent = { kind: 'method', name: 'Ingest', file: 'src/A.cs' };
const qA = S.questionId('What breaks if I change this?', 'src/A.cs', ent);
ok(qA === S.questionId('  what breaks if i change this  ', 'src/A.cs', ent),
  'questionId collides on case, spacing and punctuation — a re-run does not re-answer');
ok(qA !== S.questionId('What breaks if I change this?', 'src/A.cs', null),
  'the same words about the file and about a method are different questions');
const cA = S.chunkId('k', 'src/A.cs', ent, 'gotchas', qA);
ok(cA === S.chunkId('k', 'src/A.cs', ent, 'gotchas', qA), 'chunkId is stable across runs');
ok(cA !== S.chunkId('k', 'src/A.cs', ent, 'functionality', qA), 'chunkId separates categories');

// ── a run, written record by record ─────────────────────────────────────────────

const store = S.openStore(REPO);
store.beginRun({ runId: 'run-1', domains: ['rendering'], headSha: 'deadbeef' });
store.addFile({ domain: 'rendering', path: 'src/A.cs', depth: 0, why: 'explore seed', sha: gitSha });
store.addQuestion({ id: qA, file: 'src/A.cs', entity: ent, category: 'gotchas', text: 'What breaks if I change this?' });
const qB = S.questionId('What does Ingest return?', 'src/A.cs', ent);
store.addQuestion({ id: qB, file: 'src/A.cs', entity: ent, category: 'functionality', text: 'What does Ingest return?' });
ok(store.addQuestion({ id: qA, file: 'src/A.cs', entity: ent, category: 'gotchas', text: 'dupe' }) === false,
  'a known question id is refused, not appended twice');

store.saveChunk({
  chunkId: cA, questionId: qA, repoKey: store.key, repoPath: REPO, domain: 'rendering',
  question: 'What breaks if I change this?', answer: 'Ingest runs before Configure.',
  files: ['src/A.cs'], citations: [{ path: 'src/A.cs', startLine: 2, endLine: 2, sha: gitSha }],
  entity: ent, category: 'gotchas', model: 'test', createdAt: new Date().toISOString(), sourceSha: gitSha,
});
store.setQuestionStatus(qB, 'failed', 'citation did not resolve');

const merged = store.questions().find((q) => q.id === qB);
ok(merged.status === 'failed' && merged.note === 'citation did not resolve' && merged.text === 'What does Ingest return?',
  'a status change is an APPEND that merges over the original record, never a rewrite');
ok(JSON.stringify(store.totals()) === JSON.stringify({ files: 1, questions: 2, pending: 0, answered: 1, failed: 1, chunks: 1 }),
  'totals are counted from disk', JSON.stringify(store.totals()));

// ── the power cut: a torn trailing line must not take the corpus with it ─────────

appendFileSync(join(process.env.AYIN_RAG_DIR, store.key, 'questions.jsonl'), '{"id":"torn","file":"src/B.cs","cat');
const torn = S.openStore(REPO);
ok(torn.questions().length === 2, 'a torn last line is skipped and the earlier records survive');
ok(torn.readChunk(cA).answer.startsWith('Ingest'), 'chunks are readable after the tear');

// ── the crash: a dead holder's lock is adopted with NO human in the loop ─────────

const lockPath = join(process.env.AYIN_RAG_DIR, store.key, 'run.lock');
const deadLock = { pid: 0x7ffffff, host: hostname(), runId: 'run-1', startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() };
writeFileSync(lockPath, JSON.stringify(deadLock));
const resumed = S.openStore(REPO);
let adopted = true, why = '';
try { resumed.beginRun({ runId: 'run-2', domains: ['rendering'], headSha: 'deadbeef' }); } catch (e) { adopted = false; why = e.message; }
ok(adopted, 'a lock held by a dead pid is adopted — a stale lock never needs a human to delete it', why);
ok(resumed.manifest().runs.find((r) => r.runId === 'run-1').status === 'interrupted',
  'the run that died is recorded as interrupted, so the manifest tells the truth about the night');
const rt = resumed.totals();
ok(rt.questions === 2 && rt.chunks === 1 && rt.answered === 1,
  'resume reads prior work back and does not redo it', JSON.stringify(rt));

// ── but a LIVE holder is refused, so two indulges cannot share one corpus ────────

let refused = false, msg = '';
try { S.openStore(REPO).beginRun({ runId: 'run-3', domains: ['x'], headSha: 'y' }); } catch (e) { refused = e.name === 'StoreLockedError'; msg = e.message; }
ok(refused && /pid \d+ on /.test(msg), 'a live holder is refused, and the refusal names it', msg);

// A foreign host cannot be pid-checked, so liveness falls back to the heartbeat.
writeFileSync(lockPath, JSON.stringify({ pid: 1, host: 'another-box', runId: 'r', startedAt: '2020-01-01T00:00:00.000Z', heartbeatAt: '2020-01-01T00:00:00.000Z' }));
let staleForeign = true;
try { S.openStore(REPO).beginRun({ runId: 'run-4', domains: ['x'], headSha: 'y' }); } catch { staleForeign = false; }
ok(staleForeign, 'a foreign lock whose heartbeat stopped is adopted (laptop that never came back)');
writeFileSync(lockPath, JSON.stringify({ pid: 1, host: 'another-box', runId: 'r', startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }));
let liveForeign = false;
try { S.openStore(REPO).beginRun({ runId: 'run-5', domains: ['x'], headSha: 'y' }); } catch (e) { liveForeign = e.name === 'StoreLockedError'; }
ok(liveForeign, 'a foreign lock that is still beating is obeyed');
rmSync(lockPath, { force: true });

// ── endRun stamps what is on disk, not what a counter in memory believed ─────────

const closer = S.openStore(REPO);
closer.beginRun({ runId: 'run-6', domains: ['rendering'], headSha: 'cafe' });
const rec = closer.endRun('run-6');
ok(rec.chunks === 1 && rec.questions === 2 && rec.failed === 1, 'endRun stamps totals from disk', JSON.stringify(rec));
ok(!existsSync(lockPath), 'endRun releases the lock');

// ── a domain that matches nothing writes a manifest and NOTHING else ────────────

const EMPTY = join(TMP, 'empty-repo');
mkdirSync(EMPTY, { recursive: true });
const es = S.openStore(EMPTY);
es.beginRun({ runId: 'r1', domains: ['does-not-exist-xyz'], headSha: 'h' });
const er = es.endRun('r1');
ok(er.matched === 0 && er.questions === 0 && er.chunks === 0, 'a no-match domain records matched: 0');
ok(!existsSync(join(process.env.AYIN_RAG_DIR, es.key, 'files.jsonl')),
  'a no-match domain writes no file list — inventing one would poison the corpus silently');

// ── restart discards the corpus but keeps the audit trail ───────────────────────

const rs = S.openStore(REPO);
rs.beginRun({ runId: 'run-7', domains: ['rendering'], headSha: 'cafe', restart: true });
ok(rs.questions().length === 0 && rs.chunks().length === 0, 'restart clears questions and chunks');
ok(rs.manifest().runs.some((r) => r.runId === 'run-1'), 'restart keeps the run history');
ok(rs.addQuestion({ id: qA, file: 'src/A.cs', entity: ent, category: 'gotchas', text: 'What breaks if I change this?' }),
  'after restart the same id is accepted again (the id cache followed the file it was built from)');
rs.endRun('run-7');

// ── scale: duplicate-checking must not be quadratic in the number of questions ──
// Measured before the id cache: 500 questions cost 175ms and 8000 cost 51s. A repo whose
// files x entities x 5 categories reach five figures would spend the night on bookkeeping.

const BIG = join(TMP, 'big-repo');
mkdirSync(BIG, { recursive: true });
const big = S.openStore(BIG);
big.beginRun({ runId: 'scale', domains: ['x'], headSha: 'h' });
const t0 = Date.now();
for (let i = 0; i < 8000; i++) {
  const text = `question ${i} about the ingest path`;
  big.addQuestion({ id: S.questionId(text, 'src/A.cs', null), file: 'src/A.cs', entity: null, category: 'gotchas', text });
}
const elapsed = Date.now() - t0;
ok(elapsed < 5000, `8000 questions append in linear time (${elapsed}ms, was ~51s when this was quadratic)`);
big.endRun('scale');

// ── stage 1: discovery never invents a file, and the graph it walks is checkable ─

const D = await import(join(ROOT, 'dist/indulge/discover.js'));

// A path the model named is untrusted input until the filesystem agrees.
ok(D.resolveInRepo(REPO, 'src/A.cs') === 'src/A.cs', 'a real file resolves to a repo-relative path');
ok(D.resolveInRepo(REPO, '`src/A.cs`,') === 'src/A.cs', 'markdown punctuation around a path is stripped');
ok(D.resolveInRepo(REPO, 'src/Invented.cs') === null, 'a path that does not exist is refused — this is the hallucination guard');
ok(D.resolveInRepo(REPO, '../../etc/passwd') === null, 'a path escaping the repo is refused');
ok(D.resolveInRepo(REPO, '/etc/passwd') === null, 'an absolute path outside the repo is refused');
ok(D.resolveInRepo(REPO, 'src') === null, 'a directory is not a file');

const extracted = D.extractPaths('I looked around and read things.\n\nFILES:\nsrc/A.cs\nsrc/B.cs\n');
ok(extracted.includes('src/A.cs') && extracted.includes('src/B.cs'), 'paths are read out of the FILES: block', JSON.stringify(extracted));

// A fixture whose import graph is known by construction, including the two cases that were bugs:
// a `.js` specifier that resolves to a `.ts` file, and a `bin/` directory holding real source.
const G = join(TMP, 'graph-repo');
const w = (rel, body) => { mkdirSync(join(G, dirname(rel)), { recursive: true }); writeFileSync(join(G, rel), body); };
w('src/seed.ts', "import { helper } from './helper.js';\nexport class SeedThing { run() { return helper(); } }\n");
w('src/helper.ts', "export function helper() { return 1; }\n");
w('src/caller.ts', "import { SeedThing } from './seed.js';\nexport const c = new SeedThing();\n");
w('src/far.ts', "import { c } from './caller.js';\nexport const f = c;\n");
w('bin/cli.mjs', "import { SeedThing } from '../src/seed.js';\nconsole.log(SeedThing);\n");
w('src/unrelated.ts', "export const nothing = 1;\n");

const gs = S.openStore(G);
gs.beginRun({ runId: 'g1', domains: ['seed'], headSha: 'h' });
const gr = await D.discoverDomain({ store: gs, repoPath: G, domain: 'seed', maxDepth: 1, seedsOverride: ['src/seed.ts'] });
const at = (d) => gs.files().filter((f) => f.depth === d).map((f) => f.path).sort();
ok(JSON.stringify(at(1)) === JSON.stringify(['bin/cli.mjs', 'src/caller.ts', 'src/helper.ts']),
  'depth 1 is exactly what the seed imports and what imports the seed', JSON.stringify(at(1)));
ok(!gs.files().some((f) => f.path === 'src/unrelated.ts'), 'an unrelated file is not swept in');
ok(!gs.files().some((f) => f.path === 'src/far.ts'), 'maxDepth is respected — depth 2 is not walked');
ok(gs.files().every((f) => f.sha && f.why), 'every discovered file carries a blob sha and a reason');
gs.endRun('g1');

// `.js` → `.ts` is load-bearing: under NodeNext every TS file imports its sibling as `.js`.
ok(D.importEdges(G, 'src/seed.ts', readFileSync(join(G, 'src/seed.ts'), 'utf-8'))[0] === 'src/helper.ts',
  "a './helper.js' specifier resolves to helper.ts");
ok(D.importEdges(G, 'src/seed.ts', "import fs from 'node:fs';\nimport x from 'react';\n").length === 0,
  'bare specifiers are not files in this repo and produce no edge');

// A domain that matches nothing writes nothing — the failure this module exists to prevent.
const gs2 = S.openStore(join(TMP, 'nomatch-repo'));
mkdirSync(join(TMP, 'nomatch-repo'), { recursive: true });
gs2.beginRun({ runId: 'g2', domains: ['ghost'], headSha: 'h' });
const gr2 = await D.discoverDomain({ store: gs2, repoPath: join(TMP, 'nomatch-repo'), domain: 'ghost', seedsOverride: [] });
ok(gr2.seeds === 0 && gr2.added === 0 && gs2.files().length === 0,
  'a domain with no seeds writes no files at all', JSON.stringify(gr2));
gs2.endRun('g2');

// The file cap must be REPORTED, never silent — a truncated walk that reads as complete is a lie.
const gs3 = S.openStore(G);
gs3.beginRun({ runId: 'g3', domains: ['seed'], headSha: 'h', restart: true });
const gr3 = await D.discoverDomain({ store: gs3, repoPath: G, domain: 'seed', maxDepth: 3, maxFiles: 2, seedsOverride: ['src/seed.ts'] });
// The cap decides how DEEP to go, never how much of a level is seen. Cutting mid-depth returns an
// arbitrary subset of one hop chosen by iteration order — measured on a real run as "depth 1" giving
// 27 of however many direct neighbours existed.
ok(gr3.truncated === true, 'hitting the file cap sets truncated', JSON.stringify(gr3));
ok(gr3.added >= 2, 'the depth in progress is FINISHED rather than cut mid-level', String(gr3.added));
ok((gr3.byDepth[1] ?? 0) === 0 || gr3.added > 2,
  'a completed depth is complete: the cap stops the NEXT one', JSON.stringify(gr3.byDepth));
gs3.endRun('g3');

// ── C#: a shared name is not a dependency ───────────────────────────────────────
// Measured on a real 3454-file Unity repo: "0 import edge(s) resolved" (C# has no relative
// imports), so every hop fell through to mention edges and depth 2 pulled 337 files for a
// 40-type feature. A mention now has to be REACHABLE — the target's namespace must be one the
// source `using`s, or its own.
{
  const CS = join(TMP, 'cs-repo');
  const w = (rel2, body) => { mkdirSync(join(CS, dirname(rel2)), { recursive: true }); writeFileSync(join(CS, rel2), body); };
  w('Rewards/RewardService.cs', 'namespace Game.Rewards {\nusing Game.Shared;\npublic class RewardService { RewardConfig c; Logger l; }\n}\n');
  w('Rewards/RewardConfig.cs', 'namespace Game.Rewards {\npublic class RewardConfig { public int A; }\n}\n');
  w('Shared/Logger.cs', 'namespace Game.Shared {\npublic class Logger { }\n}\n');
  for (let i = 0; i < 12; i++) {
    w(`Other/Screen${i}.cs`, `namespace Game.Unrelated {\npublic class Screen${i} { void X() { RewardConfig c; } }\n}\n`);
  }
  w('Rewards/RewardService.cs.meta', 'guid: abc\n');

  const cstore = S.openStore(CS);
  cstore.beginRun({ runId: 'cs', domains: ['reward'], headSha: 'h' });
  const cr = await D.discoverDomain({ store: cstore, repoPath: CS, domain: 'reward', seedsOverride: ['Rewards/RewardService.cs'] });
  const paths = cstore.files().map((f) => f.path);
  ok(paths.includes('Rewards/RewardConfig.cs'), 'a type in the SAME namespace is reached without any using');
  ok(paths.includes('Shared/Logger.cs'), 'a type in a namespace the file `using`s is reached');
  ok(!paths.some((p2) => p2.startsWith('Other/')),
    'files that merely NAME the type from an unreachable namespace are excluded — a shared word is not a dependency',
    JSON.stringify(paths));
  ok(cr.added === 3, 'three files, not fifteen', String(cr.added));
  ok(!paths.some((p2) => p2.endsWith('.meta')), 'Unity .meta sidecars never enter the corpus');
  // A real run seeded on Core.csproj AND on ayin's own AYIN-REPORT-*.md, and both produced
  // questions. Seeds must be SOURCE; citations stay unrestricted, since a citation may point at
  // anything that exists.
  writeFileSync(join(CS, 'Core.csproj'), '<Project />\n');
  const sfRepo = join(TMP, 'seed-filter-repo');
  mkdirSync(sfRepo, { recursive: true });
  writeFileSync(join(sfRepo, 'Core.csproj'), '<Project />\n');
  writeFileSync(join(sfRepo, 'NOTES.md'), '# notes\n');
  writeFileSync(join(sfRepo, 'a.ts'), 'export const a = 1;\n');
  const sfStore = S.openStore(sfRepo);
  sfStore.beginRun({ runId: 'sf', domains: ['x'], headSha: 'h' });
  const sf = await D.discoverDomain({
    store: sfStore, repoPath: sfRepo, domain: 'x', maxDepth: 0,
    seedsOverride: ['Core.csproj', 'NOTES.md', 'a.ts'],
  });
  ok(sf.seeds === 1 && sfStore.files().every((f) => f.path === 'a.ts'),
    'a .csproj/.md that EXISTS is still not a seed — a corpus answers questions about code',
    JSON.stringify(sfStore.files().map((f) => f.path)));
  ok(sf.skippedNonSource.length === 2, 'and the skip is reported, not silent', JSON.stringify(sf.skippedNonSource));
  sfStore.endRun('sf');
  ok(D.resolveInRepo(CS, 'Core.csproj') !== null, 'a .csproj still RESOLVES — a citation may point anywhere that exists');
  ok(D.resolveInRepo(CS, 'Rewards/RewardService.cs.meta') === null,
    'a .meta a model names is refused even though it exists — a GUID answers no question');
  cstore.endRun('cs');
}

// ── Unity shape: no namespaces at all, and one ambient type ─────────────────────
// The namespace gate does nothing in a codebase that has no namespaces — which is most Unity C#.
// Measured on a real 3454-file project: depth 1 added 4 files and depth 2 added 393, because a
// widely-used type drags in every file that names it. Popularity is proof a name does NOT
// discriminate, so an over-mentioned name stops being an edge, and each file gets a fan-out budget.
{
  const U = join(TMP, 'unity-repo');
  const wu = (n, body) => { mkdirSync(join(U, 'Assets'), { recursive: true }); writeFileSync(join(U, 'Assets', n), body); };
  wu('RewardService.cs', 'public class RewardService { RewardConfig cfg; ILogger log; }\n');
  wu('RewardConfig.cs', 'public class RewardConfig { public int Amount; }\n');
  wu('ILogger.cs', 'public class ILogger { }\n');
  for (let i = 0; i < 60; i++) wu(`Screen${i}.cs`, `public class Screen${i} { ILogger log; }\n`);
  for (let i = 0; i < 3; i++) wu(`RewardUser${i}.cs`, `public class RewardUser${i} { RewardConfig c; }\n`);

  const ustore = S.openStore(U);
  ustore.beginRun({ runId: 'u', domains: ['reward'], headSha: 'h' });
  const ur = await D.discoverDomain({ store: ustore, repoPath: U, domain: 'reward', maxDepth: 2, seedsOverride: ['Assets/RewardService.cs'] });
  const up = ustore.files().map((f) => f.path);
  ok(up.includes('Assets/RewardConfig.cs'), 'a genuinely used type is still reached with no namespaces present');
  ok(!up.some((x) => x.includes('Screen')),
    'the 60 files naming an AMBIENT type are excluded — popularity proves the name does not discriminate',
    JSON.stringify(up.length));
  ok(!up.includes('Assets/ILogger.cs'), 'the ambient type itself is not pulled in either');
  ok(ur.added < 10, 'a namespace-free repo does not explode', String(ur.added));
  ustore.endRun('u');
}

// ── depth decides priority: a seed IS the feature, a neighbour is context ───────
// Measured on a real repo: with --max-questions 15, an alphabetical order spent every answer on a
// depth-1 neighbour and the seed got none. And peripheral interfaces produced 40 questions each
// against the seed's 12, so the corpus described the surroundings better than the thing asked for.
{
  const AN3 = await import(join(ROOT, 'dist/indulge/answer.js'));
  const P2 = join(TMP, 'priority-repo');
  mkdirSync(join(P2, 'src'), { recursive: true });
  writeFileSync(join(P2, 'src/aaa-neighbour.ts'), 'export const n = 1;\n');
  writeFileSync(join(P2, 'src/zzz-seed.ts'), 'export const s = 1;\n');
  const ps = S.openStore(P2);
  ps.beginRun({ runId: 'p', domains: ['d'], headSha: 'h' });
  ps.addFile({ domain: 'd', path: 'src/zzz-seed.ts', depth: 0, why: 'explore seed', sha: 'a' });
  ps.addFile({ domain: 'd', path: 'src/aaa-neighbour.ts', depth: 1, why: 'references src/zzz-seed.ts', sha: 'b' });
  for (const [file, text] of [['src/aaa-neighbour.ts', 'q about the neighbour'], ['src/zzz-seed.ts', 'q about the seed']]) {
    ps.addQuestion({ id: S.questionId(text, file, null), file, entity: null, category: 'gotchas', text });
  }
  const order = [];
  await AN3.answerQuestions({
    store: ps, repoPath: P2, limit: 1,
    ask: async () => { order.push('called'); return 'x\nCITE: src/zzz-seed.ts:1-1'; },
  });
  ok(ps.chunks()[0]?.question === 'q about the seed',
    'a capped run answers the SEED first, though it sorts last alphabetically',
    ps.chunks()[0]?.question);
  ps.endRun('p');
}

// ── the direct answer path: the code, one call, no rediscovery ──────────────────
{
  const AN = await import(join(ROOT, 'dist/indulge/answer.js'));
  const DA = join(TMP, 'direct-repo');
  mkdirSync(join(DA, 'src'), { recursive: true });
  writeFileSync(join(DA, 'src/svc.ts'), 'export class Svc { run() {} }\n');
  writeFileSync(join(DA, 'src/user.ts'), 'import { Svc } from "./svc.js";\nnew Svc().run();\n');
  const ds = S.openStore(DA);
  ds.beginRun({ runId: 'd', domains: ['x'], headSha: 'h' });
  ds.addFile({ domain: 'x', path: 'src/svc.ts', depth: 0, why: 'explore seed', sha: 'a' });
  ds.addFile({ domain: 'x', path: 'src/user.ts', depth: 1, why: 'imports src/svc.ts', sha: 'b' });

  const ctx = AN.contextFilesFor(ds, 'src/svc.ts');
  ok(ctx[0] === 'src/svc.ts', 'the file the question is about comes first');
  ok(ctx.includes('src/user.ts'), 'a file whose reason names it is a neighbour — the graph already knew');
  ok(AN.contextFilesFor(ds, 'src/user.ts').includes('src/svc.ts'),
    'the INBOUND edge counts too: the file this one was reached from');

  const src = AN.buildSources(DA, ctx);
  ok(/^1 export class Svc/m.test(src), 'sources carry 1-based line numbers — what a CITE must refer to');
  ok(src.indexOf('src/svc.ts') < src.indexOf('src/user.ts'),
    'the question\'s own file leads, so questions about it share a cached prefix');
  const tiny = AN.buildSources(DA, ctx, 60);
  ok(/CLIPPED|not shown/.test(tiny), 'exceeding the context budget is ANNOUNCED, never silent');

  // one call, no explore
  let calls = 0;
  const dq = S.questionId('what does run do?', 'src/svc.ts', null);
  ds.addQuestion({ id: dq, file: 'src/svc.ts', entity: null, category: 'functionality', text: 'what does run do?' });
  const dr = await AN.answerQuestions({
    store: ds, repoPath: DA,
    ask: async (prompt) => { calls++; return `It does nothing.\nCITE: src/svc.ts:1-1`; },
  });
  ok(calls === 1 && dr.answered === 1, 'one model call per question, not an investigation', `${calls} call(s)`);
  ds.endRun('d');
}

// ── attribution + indulge hooks: project-type knowledge ─────────────────────────
// Built after the agent decided a .cs file was a ScriptableObject. Not an instruction failure — it
// pattern-matched a NAME that reads like a data asset and never checked the declaration. A sentence
// in a preamble 40k tokens earlier does not reach that moment; a fact in the middle of the read does.
{
  const AT = await import(join(ROOT, 'dist/indulge/attribution.js'));
  const UA = await import(join(ROOT, 'dist/indulge/attributors/unity.js'));
  const UI = await import(join(ROOT, 'dist/indulge/indulgers/unity.js'));

  const UP = join(TMP, 'unity-proj');
  const wp = (rel2, body) => { mkdirSync(join(UP, dirname(rel2)), { recursive: true }); writeFileSync(join(UP, rel2), body); };
  wp('ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 2022.3.0f1\n');
  wp('Assets/Scripts/DynamicInAppOperation.cs', 'public class DynamicInAppOperation\n{\n  public string Sku;\n}\n');
  wp('Assets/Scripts/DynamicInAppOperation.cs.meta', 'guid: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n');
  wp('Assets/Scripts/RewardConfig.cs', 'using UnityEngine;\npublic class RewardConfig : ScriptableObject { }\n');
  wp('Assets/Scripts/RewardConfig.cs.meta', 'guid: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n');
  wp('Assets/Prefabs/R1.asset', 'm_Script: {guid: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb}\n');
  wp('Assets/Prefabs/R2.asset', 'm_Script: {guid: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb}\n');

  ok(UA.isUnityProject(UP) === true, 'a Unity project is detected by its own marker file');
  ok(UA.isUnityProject(join(TMP, 'repo')) === false, 'a non-Unity repo gets no Unity attribution');

  AT.resetAttributionSession();
  const plain = AT.attributeFile({
    tool: 'read_file', repoPath: UP, file: 'Assets/Scripts/DynamicInAppOperation.cs',
    source: readFileSync(join(UP, 'Assets/Scripts/DynamicInAppOperation.cs'), 'utf-8'), chunks: [],
  });
  ok(/not a ScriptableObject/.test(plain),
    'THE failure: a plain class with a data-sounding name is stated as not a ScriptableObject');
  ok(/Unity project:/.test(plain), 'the session preamble rides along the first time');

  const second = AT.attributeFile({
    tool: 'read_file', repoPath: UP, file: 'Assets/Scripts/RewardConfig.cs',
    source: readFileSync(join(UP, 'Assets/Scripts/RewardConfig.cs'), 'utf-8'), chunks: [],
  });
  ok(!/Unity project:/.test(second),
    'and NEVER again — a preamble repeated per tool result is the thing this replaces');
  ok(/a ScriptableObject/.test(second), 'a real ScriptableObject is named as one');

  ok(/\[corpus\] 0 chunk/.test(second),
    'the corpus count is shown even at zero — silence and "not covered" must not look the same');

  ok(UA.baseTypesOf('public class A : B, IC { }', 'A').join(',') === 'B,IC', 'base types parse');
  ok(UA.primaryTypeOf('class Other {}\nclass RewardConfig {}', 'x/RewardConfig.cs').name === 'RewardConfig',
    'the type matching the FILE NAME wins — Unity requires them to match');

  // the overnight half: GUID references are exact, never inferred
  UI.clearAssetCache(); UI.clearIndulgerMemo();
  const facts = UI.unityIndulger.onChunkCreated({}, { repoPath: UP, file: 'Assets/Scripts/RewardConfig.cs', source: '' });
  ok(facts.referencedByTotal === 2 && facts.referencedBy.length === 2,
    'GUID references are found exactly — a guid is present or it is not', JSON.stringify(facts.referencedBy));
  ok(typeof facts.asOf === 'string',
    'and stamped: a count taken tonight says nothing about a prefab added tomorrow');
  ok(UI.unityIndulger.onChunkCreated({}, { repoPath: UP, file: 'x.ts', source: '' }) === null,
    'a non-C# file gets no Unity facts');

  // a broken pack costs its own output and nothing else
  const R = await import(join(ROOT, 'dist/indulge/hooks/registry.js'));
  R.setHooksForTest([{ id: 'boom', applies: () => true, attribute: () => { throw new Error('x'); } }], []);
  const survived = AT.attributeFile({ tool: 'read_file', repoPath: UP, file: 'a.cs', source: '', chunks: [] });
  ok(/\[corpus\]/.test(survived), 'a throwing attributor does not break the tool it annotates');
  R.setHooksForTest([UA.unityAttributor], [UI.unityIndulger]);
}

// ── stage 2: generation bookkeeping — resume, caps and dedup, without a GPU ──────
// These are the parts that decide whether a night's work is lost or repeated, and none of them
// should need a model to prove. The `ask` seam exists for exactly this.

const Q = await import(join(ROOT, 'dist/indulge/questions.js'));

const parsed = Q.parseQuestions('Here are the questions:\n- What runs first?\n2. Why is it ordered that way?\nNONE\ntiny\n* What breaks if it is reordered?\n', 10);
ok(parsed.length === 3, 'preamble, NONE and too-short lines are dropped', JSON.stringify(parsed));
ok(parsed[0] === 'What runs first?' && parsed[1] === 'Why is it ordered that way?' && parsed[2] === 'What breaks if it is reordered?',
  'bullets, numbering and quoting are stripped', JSON.stringify(parsed));
ok(Q.parseQuestions('- a question that is long enough\n- another question long enough\n', 1).length === 1, 'the per-target cap is enforced');
ok(Q.parseQuestions('NONE\n', 4).length === 0, 'NONE means zero questions, not a filled quota');

const ENT = join(TMP, 'ent-repo');
mkdirSync(join(ENT, 'src'), { recursive: true });
const tsSource = 'export class Widget {\n  public run(): void {}\n  private hidden(): void {}\n  public get size(): number { return 1; }\n}\n';
writeFileSync(join(ENT, 'src/widget.ts'), tsSource);
const targets = Q.targetsFor('src/widget.ts', tsSource, 12);
ok(targets[0] === null, 'the first target is the file as a whole');
const names = targets.filter(Boolean).map((e) => `${e.kind} ${e.name}`);
ok(names.includes('class Widget'), 'the declared type is a target', JSON.stringify(names));
ok(names.some((n) => n.includes('Widget.run')), 'a public method is a target', JSON.stringify(names));
ok(!names.some((n) => n.includes('hidden')), 'a private member is not a target — nobody asks about a private helper');
ok(Q.targetsFor('src/widget.ts', tsSource, 1).length <= 2, 'maxEntities caps the target list');

const qs = S.openStore(ENT);
qs.beginRun({ runId: 'q1', domains: ['w'], headSha: 'h' });
qs.addFile({ domain: 'w', path: 'src/widget.ts', depth: 0, why: 'seed', sha: S.blobSha(tsSource) });

let calls = 0;
const ask = async () => { calls++; return '- What does run() guarantee about ordering?\n- What happens if size is read first?\n'; };
const q1 = await Q.generateQuestions({ store: qs, repoPath: ENT, categories: ['gotchas'], ask });
ok(q1.calls > 0 && q1.generated > 0, 'generation writes questions', JSON.stringify(q1));

const before = calls;
const q2 = await Q.generateQuestions({ store: qs, repoPath: ENT, categories: ['gotchas'], ask });
ok(calls === before && q2.calls === 0 && q2.generated === 0 && q2.skipped > 0,
  'a resumed run re-asks the model NOTHING — the (file, entity, category) triple is the resume key', JSON.stringify(q2));
ok(qs.totals().questions === q1.generated, 'resume adds no duplicate questions', String(qs.totals().questions));

// The same text about a different entity is a different question; about the SAME entity it is one.
const e1 = { kind: 'method', name: 'Widget.run', file: 'src/widget.ts' };
ok(S.questionId('same words', 'src/widget.ts', e1) !== S.questionId('same words', 'src/widget.ts', null),
  'identical wording about a method and about the file are separate questions');
qs.endRun('q1'); // release before another store opens the same corpus below

// A model that is down must not lose what is already written, and must leave the triple retryable.
const qf = S.openStore(join(TMP, 'fail-repo'));
mkdirSync(join(TMP, 'fail-repo', 'src'), { recursive: true });
writeFileSync(join(TMP, 'fail-repo/src/widget.ts'), tsSource);
qf.beginRun({ runId: 'qf', domains: ['w'], headSha: 'h' });
qf.addFile({ domain: 'w', path: 'src/widget.ts', depth: 0, why: 'seed', sha: S.blobSha(tsSource) });
const qfr = await Q.generateQuestions({ store: qf, repoPath: join(TMP, 'fail-repo'), categories: ['gotchas'], maxEntities: 0, ask: async () => { throw new Error('model down'); } });
ok(qfr.generated === 0 && qf.totals().questions === 0, 'a failed generation writes nothing');
let retried = 0;
await Q.generateQuestions({ store: qf, repoPath: join(TMP, 'fail-repo'), categories: ['gotchas'], maxEntities: 0, ask: async () => { retried++; return '- A question long enough to keep\n'; } });
ok(retried === 1 && qf.totals().questions === 1, 'the failed triple is retried on the next run, not marked done');
qf.endRun('qf');

// A cooperative stop lands BETWEEN records — an overnight job must be killable without corruption.
const qstop = S.openStore(ENT);
qstop.beginRun({ runId: 'q2', domains: ['w'], headSha: 'h', restart: true });
qstop.addFile({ domain: 'w', path: 'src/widget.ts', depth: 0, why: 'seed', sha: S.blobSha(tsSource) });
const stopped = await Q.generateQuestions({ store: qstop, repoPath: ENT, ask, shouldStop: () => true });
ok(stopped.stopped === true && stopped.calls === 0, 'shouldStop halts before spending a call', JSON.stringify(stopped));
qstop.endRun('q2');

// ── stage 3: NO PROOF, NO CHUNK ─────────────────────────────────────────────────
// The corpus's whole value is that a retrieved chunk is true. A plausible-but-wrong chunk is worse
// than a missing one, because at retrieval time nothing distinguishes it from a correct one — it
// gets injected into a prompt, believed, and acted on. So verification is adversarial here.

const AN = await import(join(ROOT, 'dist/indulge/answer.js'));

const V = join(TMP, 'verify-repo');
mkdirSync(join(V, 'src'), { recursive: true });
const tenLines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n');
writeFileSync(join(V, 'src/a.ts'), tenLines);

const keep = AN.verifyCitations(V, 'CITE: src/a.ts:2-4');
ok(keep.citations.length === 1 && keep.rejected === 0, 'a resolvable citation is kept');
ok(keep.citations[0].sha === S.blobSha(tenLines), 'the sha is computed from disk, not taken from the model');
ok(keep.citations[0].startLine === 2 && keep.citations[0].endLine === 4, 'the line range is preserved');

const reject = (text, label) => {
  const r = AN.verifyCitations(V, text);
  ok(r.citations.length === 0 && r.rejected === 1, label, JSON.stringify(r.citations));
};
reject('CITE: src/a.ts:0-3', 'line 0 is refused — citations are 1-indexed');
reject('CITE: src/a.ts:4-2', 'an inverted range is refused');
reject('CITE: src/a.ts:1-11', 'a range past the end of the file is refused');
reject('CITE: src/nope.ts:1-2', 'a citation to a file that does not exist is refused');
reject('CITE: ../../../etc/passwd:1-2', 'a citation escaping the repo is refused');
reject('CITE: /etc/passwd:1-2', 'an absolute path outside the repo is refused');

// THE SHAPES A MODEL ACTUALLY WRITES.
//
// The matcher once demanded `CITE:` at line start and the range at line END. Every ordinary way a
// model decorates a list therefore discarded the WHOLE answer, and a real build failed 906 of 1,420
// answered questions with "answer carried no citation" — 64% of the GPU time, on answers that were
// probably fine. Recognising more shapes is safe precisely because it changes nothing about what is
// ACCEPTED: the rejections asserted above still reject.
const accepts = (text, label) => {
  const r = AN.verifyCitations(V, text);
  ok(r.citations.length === 1 && r.rejected === 0, label, JSON.stringify(r));
};
accepts('answer\n**CITE:** src/a.ts:2-4', 'markdown bold around CITE is not a malformed citation');
accepts('answer\n- CITE: src/a.ts:2-4', 'a bulleted citation is a citation');
accepts('answer\n> CITE: src/a.ts:2-4', 'a blockquoted one too');
accepts('answer\nCITE: src/a.ts:3', 'a single line is a one-line range, not a syntax error');
accepts('answer\nCITE: src/a.ts:L2-L4', 'an L-prefixed line number is understood');
accepts('answer\nCITE: src/a.ts:2-4 (the constructor)', 'trailing prose after the range does not void it');
{
  const r = AN.verifyCitations(V, 'answer\n**CITE:** src/nope.ts:1-2');
  ok(r.citations.length === 0 && r.rejected === 1,
    'a decorated citation to a missing file is still REJECTED — parsing widened, verification did not');
}

// A CITATION ONE FIELD OVER IS STILL A CITATION.
//
// Observed on a real build: the model blended the two conventions and wrote the CITE line as a bare
// JSON key beside `a` — {"id":"q1","a":"…","CITE: src/a.ts:2-4"} — so there was no `cite` array to
// capture and scanning the answer TEXT found nothing. 70% of answers were discarded as "answer
// carried no citation" while carrying one. The prompt now names the single field, and the parser
// looks across the whole entry rather than only the answer string.
{
  const blended = '{"id":"q1","a":"It defines a deck.","CITE: src/a.ts:2-4"}';
  const r = AN.verifyCitations(V, blended);
  ok(r.citations.length === 1 && r.rejected === 0,
    'a CITE written as a stray key is still found', JSON.stringify(r.citations));
}

const none = AN.verifyCitations(V, 'The answer is obviously 42, no proof needed.');
ok(none.citations.length === 0 && none.rejected === 0, 'an answer with no citation yields none');
ok(AN.verifyCitations(V, 'CITE: src/a.ts:2-4\nCITE: src/a.ts:2-4').citations.length === 1,
  'a repeated citation is counted once');
ok(AN.stripCitations('Answer.\n\nCITE: src/a.ts:1-2\n') === 'Answer.', 'CITE lines are stripped from the prose');

// The end-to-end guarantee: a model that cites nothing resolvable must produce NO chunk.
const av = S.openStore(V);
av.beginRun({ runId: 'a1', domains: ['d'], headSha: 'h' });
av.addFile({ domain: 'd', path: 'src/a.ts', depth: 0, why: 'seed', sha: S.blobSha(tenLines) });
const mkQ = (text, category = 'functionality') => {
  const id = S.questionId(text, 'src/a.ts', null);
  av.addQuestion({ id, file: 'src/a.ts', entity: null, category, text });
  return id;
};
const badId = mkQ('What does this do when the input is empty?');
const bad = await AN.answerQuestions({
  store: av, repoPath: V,
  investigate: async () => 'I looked at the file and formed a strong opinion about it.',
  ask: async () => 'It handles the empty case by returning early.\nCITE: src/imaginary.ts:1-5',
});
ok(bad.answered === 0 && bad.failed === 1 && bad.rejectedCitations === 1,
  'an answer whose only citation is unresolvable is FAILED, never stored', JSON.stringify(bad));
ok(av.chunks().length === 0, 'no chunk reached disk');
ok(av.questions().find((q) => q.id === badId).status === 'failed', 'the question is marked failed');
ok(/citation/i.test(av.questions().find((q) => q.id === badId).note || ''), 'the failure note says why');

const goodId = mkQ('Which line carries the boundary condition?');
const good = await AN.answerQuestions({
  store: av, repoPath: V,
  investigate: async () => 'Read src/a.ts, lines 1-10.',
  ask: async () => 'Line 3 carries it.\nCITE: src/a.ts:3-3\nCITE: src/gone.ts:1-2',
});
ok(good.answered === 1 && good.rejectedCitations === 1,
  'a partly-verifiable answer keeps the proof that resolves and drops the rest', JSON.stringify(good));
const chunk = av.chunks()[0];
ok(chunk.citations.length === 1 && chunk.citations[0].path === 'src/a.ts', 'only the verified citation is stored');
ok(chunk.files.length === 1 && chunk.sourceSha === S.blobSha(tenLines), 'sourceSha is the invalidation key');
ok(chunk.chunkId === S.chunkId(av.key, 'src/a.ts', null, 'functionality', goodId), 'the chunk id is the derived one');
ok(av.questions().find((q) => q.id === goodId).status === 'answered', 'the question is marked answered');

// Resume: an already-chunked question costs nothing and is not re-asked.
let asked = 0;
const again = await AN.answerQuestions({
  store: av, repoPath: V,
  investigate: async () => { asked++; return 'x'; }, ask: async () => { asked++; return 'y'; },
});
ok(asked === 0 && again.attempted === 0, 'a resumed run re-answers nothing', JSON.stringify(again));

// A stop lands between questions, and a vanished file fails rather than throwing.
const stopId = mkQ('Anything at all?');
const halted = await AN.answerQuestions({ store: av, repoPath: V, shouldStop: () => true, ask: async () => 'x' });
ok(halted.stopped === true && halted.attempted === 0, 'shouldStop halts before spending a call');
rmSync(join(V, 'src/a.ts'));
const gone = await AN.answerQuestions({ store: av, repoPath: V, ask: async () => 'x' });
ok(gone.failed >= 1 && av.questions().find((q) => q.id === stopId).status === 'failed',
  'a file that vanished between stages fails the question instead of throwing');
av.endRun('a1');

// git-category facts come from git, and an invented sha is caught.
ok(AN.gitShasResolve(ROOT, 'see commit deadbeefdeadbeef for details') === false, 'an invented commit sha is refused');
ok(AN.answerFromGit(join(TMP, 'not-a-repo'), 'x.ts') === null, 'a non-repo yields no git answer');

// ── the command surface, and the audit deliverable ──────────────────────────────

const IX = await import(join(ROOT, 'dist/indulge/index.js'));
const RP = await import(join(ROOT, 'dist/indulge/report.js'));

const p1 = IX.parseArgs(['--domains', 'a, b ,,c', '--depth', '2', '--max-questions', '5']);
ok(JSON.stringify(p1.args.domains) === '["a","b","c"]', 'domains split and trim, empties dropped', JSON.stringify(p1.args.domains));
ok(p1.args.maxDepth === 2 && p1.args.maxQuestions === 5 && p1.errors.length === 0, 'numeric flags parse');
ok(IX.parseArgs(['--domains=x', '--depth=3']).args.maxDepth === 3, '--flag=value form works too');
ok(IX.parseArgs(['--frobnicate']).errors.length === 1, 'an unknown flag is an error, never guessed at');
ok(IX.parseArgs(['--depth', 'lots']).errors.length === 1, 'a non-numeric count is refused');
ok(IX.parseArgs([]).args.domains.length === 0, 'no domains parses to none (the caller refuses it)');

// ── the corpus SERVER flags ──────────────────────────────────────────────────────
//
// `ayin indulge --import --server host:port` is the form the operator types, and it broke on the first
// real run: the greedy value reader swallowed `--server` as `--import`'s path, the address became a
// stray positional, and the command printed usage instead of importing. A flag is never a value.

const srv = IX.parseArgs(['--import', '--server', 'host:9100']);
ok(srv.args.server === 'host:9100', '--server after a bare --import keeps its own value', JSON.stringify(srv.args.server));
ok(!srv.args.importFrom, '--import consumes NO value when the next argv is a flag', JSON.stringify(srv.args.importFrom));
ok(srv.errors.length === 0, 'and the pair parses with no errors', srv.errors.join(' '));
ok(IX.parseArgs(['--import', './corpus-dir']).args.importFrom === './corpus-dir',
  '--import still takes a path when one is actually given');
ok(IX.parseArgs(['--server=host:9100']).args.server === 'host:9100', '--server=value form works too');

// ── a pulled corpus stays fresh by itself, and never eats local work ───────────────
{
  const fsx = await import('node:fs'); const px = await import('node:path'); const osx = await import('node:os');
  const { createServer } = await import('node:http'); const { execFileSync } = await import('node:child_process');
  const SY = await import('../dist/indulge/sync.js'); const { openStore } = await import('../dist/indulge/store.js');
  const root = fsx.mkdtempSync(px.join(osx.tmpdir(), 'ayin-sync-')); const was = process.env.AYIN_RAG_DIR;
  process.env.AYIN_RAG_DIR = px.join(root, 'rag');
  const repo = px.join(root, 'repo'); fsx.mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]); execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@example.com:acme/widgets.git']);
  const dir = openStore(repo).dir; const key = px.basename(dir); const src = px.join(root, 'served');
  const put = (n) => { fsx.mkdirSync(px.join(src, 'chunks'), { recursive: true });
    fsx.writeFileSync(px.join(src, 'manifest.json'), JSON.stringify({ identity: { kind: 'remote', value: 'example.com/acme/widgets' }, runs: [] }));
    for (let i = 0; i < n; i++) fsx.writeFileSync(px.join(src, 'chunks', `c${i}.json`), JSON.stringify({ id: `c${i}`, question: 'q', answer: 'a', citations: [], sourceHashes: {} })); };
  put(2); let broken = false; let row = { key, updated: 't1', chunks: 2, bytes: 1, vectorBytes: 0 };
  const server = createServer((q, r) => {
    if (q.url === '/corpus') { r.end(JSON.stringify({ corpora: [{ ...row, identity: { kind: 'remote', value: 'example.com/acme/widgets' } }] })); return; }
    const t = execFileSync('tar', ['-czf', '-', '-C', src, '.']); r.end(broken ? t.subarray(0, 40) : t); });
  await new Promise((d) => server.listen(0, '127.0.0.1', d)); const at = `127.0.0.1:${server.address().port}`;
  const count = () => fsx.readdirSync(px.join(dir, 'chunks')).length;
  const run = (...a) => IX.runIndulge([...a, '--repoPath', repo]);
  ok(await SY.newerBuild(repo) === null, 'a repo that never pulled is never synced');
  ok(await run('--import', '--server', at) === 0 && count() === 2 && SY.readSynced(dir)?.server === at, 'a pull remembers where it came from');
  ok(await SY.newerBuild(repo) === null, 'the same build is not pulled twice');
  put(3); row = { ...row, vectorBytes: 9 };
  ok((await SY.newerBuild(repo)) !== null, 'a re-embed alone counts as a newer build');
  broken = true;
  ok(await run('--sync') !== 0 && count() === 2 && SY.readSynced(dir) !== null, 'a torn download leaves the old corpus in place');
  broken = false;
  ok(await run('--sync') === 0 && count() === 3, 'and the next try installs it');
  row = { ...row, updated: 't2' }; await run('--sync'); row = { ...row, updated: 't3' }; await run('--sync');
  ok(fsx.readdirSync(process.env.AYIN_RAG_DIR).filter((n) => n.endsWith('-pulled')).length === 1, 'one earlier pulled copy is kept, not a pile');
  fsx.writeFileSync(px.join(dir, 'chunks', 'mine.json'), '{}'); row = { ...row, updated: 't4' };
  ok(await SY.newerBuild(repo) === null, 'notes added here stop the automatic replacement');
  await run('--import', '--server', at);
  ok(fsx.readdirSync(process.env.AYIN_RAG_DIR).some((n) => n.endsWith('-import') && fsx.existsSync(px.join(process.env.AYIN_RAG_DIR, n, 'chunks', 'mine.json'))), 'and asking for it keeps them aside');
  row = { ...row, updated: 't5' }; server.close(); server.closeAllConnections?.();
  ok(await SY.newerBuild(repo) === null, 'a server that is away is silence, not an error');
  if (was === undefined) delete process.env.AYIN_RAG_DIR; else process.env.AYIN_RAG_DIR = was;
  fsx.rmSync(root, { recursive: true, force: true });
}

// ── choosing the server's corpus: the KEY is host-sensitive, the PROJECT is not ───
//
// The key is slug-hash8(normalized remote) and the normalized remote keeps the HOST, so an SSH host
// alias (a `~/.ssh/config` entry for a second account) makes the same project hash differently on two
// machines. Measured on a real pair: the builder reached the repo through an alias, the importer through
// github.com, the hashes differed — and a key-equality lookup said "no corpus for this repo" while
// printing that corpus in the list two lines below.

const remote = (value, key) => ({ kind: 'remote', value, key });
const served = (key, value) => ({ key, identity: { kind: 'remote', value }, chunks: 1 });

const aliasCase = IX.pickCorpus(
  remote('github.com/acme/widget', 'widget-e53eb0e8'),
  [served('widget-92f43114', 'ssh-alias/acme/widget')],
);
ok(aliasCase.pick?.key === 'widget-92f43114',
  'a corpus built through an SSH host ALIAS is still this repo\'s', JSON.stringify(aliasCase.pick?.key));
ok(aliasCase.viaAlias === true, 'and the mismatch is reported rather than hidden');

const exact = IX.pickCorpus(
  remote('github.com/a/b', 'b-1234abcd'),
  [served('b-1234abcd', 'github.com/a/b'), served('b-9999ffff', 'alias/a/b')],
);
ok(exact.pick?.key === 'b-1234abcd' && exact.viaAlias === false, 'an exact key match wins outright');

const other = IX.pickCorpus(remote('github.com/acme/utils', 'utils-aaaaaaaa'), [served('utils-bbbbbbbb', 'github.com/other/utils')]);
ok(!other.pick, 'a DIFFERENT owner with the same repo name is not this project');

const ambiguous = IX.pickCorpus(
  remote('github.com/a/b', 'b-1234abcd'),
  [served('b-9999ffff', 'alias1/a/b'), served('b-8888eeee', 'alias2/a/b')],
);
ok(!ambiguous.pick && ambiguous.candidates.length === 2,
  'two corpora for one project is a human decision (--corpus <key>), never "the first one"');
ok(IX.pickCorpus(remote('github.com/a/b', 'b-1234abcd'), [served('b-9999ffff', 'alias/a/b')], 'b-9999ffff').pick?.key === 'b-9999ffff',
  '--corpus <key> forces a specific corpus');

// The report re-verifies rather than trusting the flag set when the chunk was stored: "the proof
// resolved once" and "the proof resolves now" are different claims, and a stale chunk presented as
// current defeats the document's purpose.
const R = join(TMP, 'report-repo');
mkdirSync(join(R, 'src'), { recursive: true });
const src = 'a\nb\nc\nd\n';
writeFileSync(join(R, 'src/f.ts'), src);
const repStore = S.openStore(R);
repStore.beginRun({ runId: 'r1', domains: ['d'], headSha: 'h' });
repStore.addFile({ domain: 'd', path: 'src/f.ts', depth: 0, why: 'seed', sha: S.blobSha(src) });
const rq = S.questionId('what is b?', 'src/f.ts', null);
repStore.addQuestion({ id: rq, file: 'src/f.ts', entity: null, category: 'functionality', text: 'what is b?' });
const rc = {
  chunkId: S.chunkId(repStore.key, 'src/f.ts', null, 'functionality', rq), questionId: rq, repoKey: repStore.key,
  repoPath: R, domain: 'd', question: 'what is b?', answer: 'It is the second line.',
  files: ['src/f.ts'], citations: [{ path: 'src/f.ts', startLine: 2, endLine: 2, sha: S.blobSha(src) }],
  entity: null, category: 'functionality', model: 'test', createdAt: new Date().toISOString(), sourceSha: S.blobSha(src),
};
repStore.saveChunk(rc);
ok(RP.chunkStillResolves(R, rc) === true, 'a chunk whose bytes are unchanged still resolves');
const rep1 = RP.writeReport({ store: repStore, repoPath: R });
ok(existsSync(rep1.path) && rep1.chunks === 1 && rep1.stale === 0, 'the report is written and counts its chunks', JSON.stringify(rep1));
ok(readFileSync(rep1.path, 'utf-8').includes('src/f.ts:2-2'), 'a citation is rendered as path:start-end so a reader can jump to it');

writeFileSync(join(R, 'src/f.ts'), 'a\nCHANGED\nc\nd\n');
ok(RP.chunkStillResolves(R, rc) === false, 'editing the cited file makes the chunk stale');
const rep2 = RP.writeReport({ store: repStore, repoPath: R });
ok(rep2.stale === 1 && readFileSync(rep2.path, 'utf-8').includes('STALE'),
  'the report marks stale chunks instead of presenting them as current', JSON.stringify(rep2));
repStore.endRun('r1');

// ── staleness: the corpus assists an agent that EDITS CODE ──────────────────────
// A chunk that went stale during the session is the dangerous case — it is a confident claim with a
// citation attached, and the citation makes it MORE believable. Chunks are never silently dropped
// (a chunk written on dev is usually still broadly true) and never silently trusted either.

const RN = await import(join(ROOT, 'dist/indulge/renames.js'));
const ST = await import(join(ROOT, 'dist/indulge/staleness.js'));
const AN2 = await import(join(ROOT, 'dist/indulge/answer.js'));

const G2 = join(TMP, 'stale-repo');
mkdirSync(join(G2, 'src'), { recursive: true });
const gsh = (cmd) => execFileSync('bash', ['-c', cmd], { cwd: G2, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
writeFileSync(join(G2, 'src/a.ts'), 'one\ntwo\nthree\nfour\n');
gsh('git init -q . && git config user.email t@t && git config user.name t && git add -A && git commit -qm first && git branch -M dev');

const prov = AN2.repoProvenance(G2);
ok(prov.branch === 'dev' && /^[0-9a-f]{40}$/.test(prov.commit), 'provenance records the branch NAME and the exact commit', JSON.stringify(prov));

const mkChunk = () => ({
  chunkId: 'c', questionId: 'q', repoKey: 'k', repoPath: G2, domain: 'd', question: 'what?', answer: 'a',
  files: ['src/a.ts'],
  citations: [{ path: 'src/a.ts', startLine: 2, endLine: 3, sha: S.blobSha(readFileSync(join(G2, 'src/a.ts'))) }],
  entity: null, category: 'functionality', model: 'm', createdAt: '2026-08-14T10:00:00Z', sourceSha: 'x',
  branch: prov.branch, commit: prov.commit,
});
const base = mkChunk();

const fresh = ST.assessChunk(G2, base);
ok(fresh.state === 'fresh' && !/STALE/.test(fresh.label), 'unchanged cited files are fresh', fresh.label);
ok(fresh.label.includes('on dev'), 'the label leads with the BRANCH — a sha means nothing to an agent', fresh.label);
ok(!fresh.label.includes(prov.commit), 'the sha stays out of the agent-facing line', fresh.label);

writeFileSync(join(G2, 'src/a.ts'), 'one\nTWO CHANGED\nthree\nfour\nfive\n');
const dirty = ST.assessChunk(G2, base);
ok(dirty.state === 'stale' && dirty.uncommitted === true, 'an uncommitted edit — the agent\'s own, usually — is stale', dirty.label);
ok(/uncommitted changes/.test(dirty.label), 'and is named as uncommitted rather than as a branch difference', dirty.label);
ok(/\+2/.test(dirty.label), 'the label carries the size of the change so the model can calibrate', dirty.label);

gsh('git add -A && git commit -qm second && git checkout -q -b feat/x');
writeFileSync(join(G2, 'src/a.ts'), 'one\nTWO\nthree\nfour\nfive\nsix\nseven\n');
gsh('git add -A && git commit -qm third');
const onFeature = ST.assessChunk(G2, base);
ok(onFeature.state === 'stale' && onFeature.label.includes('on dev'),
  'a chunk written on dev, read from a feature branch, says so', onFeature.label);
ok(onFeature.changed.includes('src/a.ts'), 'the label names WHICH file moved, though the whole chunk is stale');

// Chunk-level, not per-citation: one moved file marks the whole chunk, because chunks are built
// around interconnected things and the claim is about how they fit together.
const twoFiles = { ...base, citations: [
  { path: 'src/a.ts', startLine: 1, endLine: 2, sha: 'deadbeef' },
  { path: 'src/a.ts', startLine: 3, endLine: 4, sha: S.blobSha(readFileSync(join(G2, 'src/a.ts'))) },
] };
ok(ST.assessChunk(G2, twoFiles).state === 'stale', 'one stale citation makes the whole chunk stale');

gsh('git checkout -q dev && git checkout -q -b other && git commit -q --allow-empty -m other');
const otherSha = gsh('git rev-parse HEAD');
gsh('git checkout -q dev');
const same = { ...mkChunk(), branch: 'other', commit: otherSha };
ok(ST.assessChunk(G2, same).state === 'fresh',
  'a note from another branch about files identical here is current', ST.assessChunk(G2, same).label);
const divergent = ST.assessChunk(G2, { ...same, citations: same.citations.map((c) => ({ ...c, sha: 'deadbeef' })) });
ok(divergent.state === 'divergent' && /not in your current history/.test(divergent.label),
  'a chunk from a branch you are not standing on is DIVERGENT, not merely stale', divergent.label);

rmSync(join(G2, 'src/a.ts'));
ok(ST.assessChunk(G2, base).state === 'missing', 'a cited file that no longer exists is its own state');

console.log('\n— absent is not the same as merely changed, and a moved file is not a dead one —');
{
  /**
   * BOTH HALVES OF THE FIRST REAL `--update` RUN. On a live corpus it reported 377 of 943 chunks as
   * `missing` and offered to retire every one. They were a single `R100` refactor commit — the files
   * still existed, one directory over — and the retire list even named two files that were sitting on
   * disk, because `changed` holds the absent paths AND the merely-edited ones and nothing told them
   * apart. 377 answers were one keystroke from being thrown away.
   */
  const G3 = join(TMP, 'rename-repo');
  mkdirSync(join(G3, 'old'), { recursive: true });
  const rsh = (cmd) => execFileSync('bash', ['-c', cmd], { cwd: G3, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  writeFileSync(join(G3, 'old/Service.cs'), 'class Service { void Go() {} }\n');
  writeFileSync(join(G3, 'old/Edited.cs'), 'class Edited { int n = 1; }\n');
  rsh('git init -q . && git config user.email t@t && git config user.name t && git add -A && git commit -qm first');
  const shaService = S.blobSha(readFileSync(join(G3, 'old/Service.cs')));
  const shaEdited = S.blobSha(readFileSync(join(G3, 'old/Edited.cs')));

  // One file MOVES untouched; the other stays put and is edited. The chunk cites both.
  mkdirSync(join(G3, 'new'), { recursive: true });
  rsh('git mv old/Service.cs new/Service.cs');
  writeFileSync(join(G3, 'old/Edited.cs'), 'class Edited { int n = 2; }\n');
  rsh('git add -A && git commit -qm "fold old into new"');

  const chunk = {
    chunkId: 'c2', questionId: 'q2', repoKey: 'k', domain: 'd', question: 'what?', answer: 'a',
    files: ['old/Service.cs', 'old/Edited.cs'],
    citations: [
      { path: 'old/Service.cs', startLine: 1, endLine: 1, sha: shaService },
      { path: 'old/Edited.cs', startLine: 1, endLine: 1, sha: shaEdited },
    ],
    entity: null, category: 'functionality', model: 'm', createdAt: '2026-08-14T10:00:00Z', sourceSha: 'x',
  };
  const st = ST.assessChunk(G3, chunk);
  ok(st.state === 'missing', 'a chunk citing one absent file is missing overall', st.state);
  ok(st.gone.join(',') === 'old/Service.cs', 'but only the UNREADABLE path is `gone`', JSON.stringify(st.gone));
  ok(
    st.changed.includes('old/Edited.cs') && !st.gone.includes('old/Edited.cs'),
    'the edited file is changed and NOT gone — retiring on `changed` named a file that exists',
    JSON.stringify(st.changed),
  );

  ok(RN.followRename(G3, 'old/Service.cs') === 'new/Service.cs', 'git resolves the rename, so the chunk is re-pathed rather than retired');
  ok(RN.followRename(G3, 'old/Edited.cs') === null, 'a file that never moved follows nowhere');
  ok(RN.followRename(G3, 'old/NeverExisted.cs') === null, 'and neither does one git has never heard of');

  // A real delete has to stay a real delete, or --update never retires anything.
  rsh('git rm -q new/Service.cs && git commit -qm "really delete it"');
  RN.clearRenameCache();
  ok(RN.followRename(G3, 'new/Service.cs') === null, 'a genuine deletion follows nowhere — this is what may be retired');
}

const noProv = ST.assessChunk(G2, { ...base, branch: undefined, commit: undefined });
ok(/branch unknown/.test(noProv.label), 'a chunk predating provenance says so instead of claiming a branch', noProv.label);

// ── retrieval: the corpus finally pays back ─────────────────────────────────────
// `read_file` PUSHES what is known about the file just read (an exact path lookup — no embedding, no
// threshold, so it cannot surface a plausible-but-unrelated chunk). `corpus_search` is the PULL half.
// Both label staleness, because a retrieved chunk is exactly as dangerous as an injected one.

const INJ = await import(join(ROOT, 'dist/indulge/inject.js'));
const MODES = await import(join(ROOT, 'dist/modes.js'));

const IR = join(TMP, 'inject-repo');
mkdirSync(join(IR, 'src'), { recursive: true });
const rsrc = 'alpha\nbeta\ngamma\n';
writeFileSync(join(IR, 'src/x.ts'), rsrc);
const istore = S.openStore(IR);
istore.beginRun({ runId: 'i1', domains: ['d'], headSha: 'h' });
const iq = S.questionId('what is beta?', 'src/x.ts', null);
istore.addQuestion({ id: iq, file: 'src/x.ts', entity: null, category: 'functionality', text: 'what is beta?' });
istore.saveChunk({
  chunkId: S.chunkId(istore.key, 'src/x.ts', null, 'functionality', iq), questionId: iq, repoKey: istore.key,
  repoPath: IR, domain: 'd', question: 'what is beta?', answer: 'Beta is the second line and nothing depends on it.',
  files: ['src/x.ts'], citations: [{ path: 'src/x.ts', startLine: 2, endLine: 2, sha: S.blobSha(rsrc) }],
  entity: null, category: 'functionality', model: 'm', createdAt: '2026-08-14T10:00:00Z', sourceSha: S.blobSha(rsrc),
  branch: 'dev', commit: 'abc123', domains: ['d'],
});
istore.endRun('i1');

const block = INJ.corpusBlockFor(IR, 'src/x.ts');
ok(block && /what is beta/.test(block), 'reading a file surfaces what the corpus answered about it');
ok(block.includes('on dev'), 'the injected chunk carries its provenance label', (block.match(/\[corpus[^\]]*\]/) || [''])[0]);
ok(/src\/x.ts:2-2/.test(block), 'the citation is shown so the agent can go and check');

// Ranking: the chunk about the lines ON SCREEN wins, not the most recent one. Measured wrong
// before this — reading lines 115-118 of a file surfaced a chunk about lines 277-287 first.
{
  const far = S.questionId('what is far away?', 'src/x.ts', null);
  istore.addQuestion({ id: far, file: 'src/x.ts', entity: null, category: 'gotchas', text: 'what is far away?' });
  istore.saveChunk({
    chunkId: S.chunkId(istore.key, 'src/x.ts', null, 'gotchas', far), questionId: far, repoKey: istore.key,
    domains: ['d'], question: 'what is far away?', answer: 'About the end of the file.',
    files: ['src/x.ts'], citations: [{ path: 'src/x.ts', startLine: 3, endLine: 3, sha: S.blobSha(rsrc) }],
    entity: null, category: 'gotchas', model: 'm', createdAt: '2027-01-01T00:00:00Z',  // NEWER
    sourceSha: S.blobSha(rsrc), branch: 'dev', commit: 'abc123',
  });
  const near = INJ.corpusBlockFor(IR, 'src/x.ts', { startLine: 2, endLine: 2 });
  ok(/what is beta/.test(near) && !/far away/.test(near),
    'the chunk citing the lines being read wins over a NEWER chunk about elsewhere in the file');
  const wide = INJ.corpusBlockFor(IR, 'src/x.ts', { startLine: 1, endLine: 300 });
  ok((wide.match(/^Q\. /gm) || []).length === 2, 'a whole-file read may carry two chunks; a narrow peek only one');
  ok((near.match(/^Q\. /gm) || []).length === 1, 'a four-line peek does not come back with a briefing attached');
}

ok(INJ.domainsOf({ domains: ['a', 'b'] }).length === 2, 'a chunk can belong to several domains');
ok(INJ.domainsOf({ domain: 'legacy' })[0] === 'legacy',
  'a chunk written before domains[] still reports its single domain');
ok(/build on it/.test(block) && /against the code first/.test(block), 'the block says which notes to build on and which to check');
ok(INJ.corpusBlockFor(IR, 'src/never-mentioned.ts') === null, 'a file with no chunks injects nothing');
ok(/src\/x\.ts — \d+ answered/.test(INJ.corpusNotesForFiles(IR, ['src/x.ts'])), 'a search that found the file carries its note');
ok(INJ.corpusNotesForFiles(IR, [join(IR, 'src/x.ts')]) === INJ.corpusNotesForFiles(IR, ['src/x.ts']),
  'an absolute path finds the same note as a relative one');

ok(INJ.promptStatesTask('fix it', 1) && !INJ.promptStatesTask('yes, go on', 2) && INJ.promptStatesTask('ticket '.repeat(80), 7),
  'the first prompt and a pasted ticket are looked up, a short follow-up is not');

writeFileSync(join(IR, 'src/x.ts'), 'alpha\nBETA CHANGED\ngamma\n');
ok(/STALE/.test(INJ.corpusBlockFor(IR, 'src/x.ts')), 'editing the file flips the injected label to STALE');
writeFileSync(join(IR, 'src/x.ts'), rsrc);

MODES.setCorpusInjection(false);
ok(INJ.corpusBlockFor(IR, 'src/x.ts') === null, '/corpus off injects nothing — the switch is what makes "does it help?" measurable');
MODES.setCorpusInjection(true);
ok(INJ.corpusBlockFor(IR, 'src/x.ts') !== null, '/corpus on restores it');

ok(/what is beta/.test(await INJ.corpusSearch(IR, 'beta', 3)), 'corpus_search finds a chunk by keyword');
ok(/Nothing in the corpus matches/.test(await INJ.corpusSearch(IR, 'quantum blockchain', 3)),
  'a query that matches nothing says so instead of returning the nearest thing');
ok(/ayin indulge/.test(await INJ.corpusSearch(join(TMP, 'no-corpus-repo'), 'anything')),
  'searching a repo with no corpus names the command that would build one');

// ── the cheap pass: find chunks by NAME before anything semantic ────────────────

const LX = await import(join(ROOT, 'dist/indulge/lexicon.js'));

ok(LX.normalizeName('noteShape') === LX.normalizeName('NoteShape')
  && LX.normalizeName('note_shape') === LX.normalizeName('noteShape'),
  'case, camelCase and underscores collapse to one index key — otherwise they never become candidates');
ok(LX.normalizeName('HTTPServer') === 'http server', 'an acronym boundary splits too');
ok([...LX.trigrams('noteshape')].includes('not') && [...LX.trigrams('noteshape')].includes('ape'),
  'ALL trigrams are indexed, not just the leading three');
ok(LX.levenshtein('noteshape', 'ntoeshape') === 2, 'edit distance measures a transposed typo');
ok(LX.levenshtein('noteshape', 'somethingelse', 3) > 3, 'a far-off name bails out instead of computing a full matrix');

ok(LX.symbolsIn('why does `noteShape` use `tailApex`?').includes('noteShape'),
  'backticked identifiers are pulled out of question text');
ok(LX.symbolsIn('the `groups(inner)` generator').includes('groups'), 'a call is indexed by its name, without the args');
ok(!LX.symbolsIn('the quick brown fox jumped').length, 'plain prose contributes no symbols — an index of everything is no index');

{
  const lchunks = [{
    chunkId: 'L1', question: 'In `noteShape`, why is the `tailApex` found by shrinking the box?',
    answer: 'It removes each vertex.', files: ['src/extract.mjs'],
    citations: [{ path: 'src/extract.mjs', startLine: 1, endLine: 9, sha: 'x' }],
    entity: null, category: 'gotchas', domains: ['render'],
  }];
  const lex = LX.buildLexicon(lchunks);
  const top = (q) => LX.lookupNames(lex, q)[0];
  ok(top('noteShape')?.score === 1, 'an exact symbol match scores 1');
  ok(top('noteshape')?.handle.raw === 'noteShape', 'case-only difference still resolves');
  ok(top('ntoeShape')?.handle.raw === 'noteShape',
    'a typo in the FIRST THREE characters still finds it — the reason for all-trigrams over leading-3');
  ok(top('tail apex')?.handle.raw === 'tailApex', 'a two-word query finds the camelCase symbol');
  ok(top('extract.mjs')?.handle.kind === 'file', 'file names are handles too');
  ok(LX.lookupNames(lex, 'RewardService').length === 0, 'a name that is not in the corpus matches nothing');
  ok(LX.lookupNames(lex, 'the and for with').length === 0, 'stopwords match nothing');
}

// ── vectors: the expensive pass, and the rules that keep it honest ──────────────

const EM = await import(join(ROOT, 'dist/indulge/embed.js'));

ok(EM.cosine([1, 0, 0], [1, 0, 0]) === 1, 'identical vectors score 1');
ok(Math.abs(EM.cosine([1, 0, 0], [0, 1, 0])) < 1e-9, 'orthogonal vectors score 0');
ok(EM.cosine([2, 0], [8, 0]) === 1, 'magnitude is divided out — only DIRECTION matters');

{
  // no domain filter: it dropped right answers before they were ranked
  const vs = [
    { chunkId: 'x', domains: ['a'], model: 'm', dim: 2, vector: [1, 0] },
    { chunkId: 'y', domains: ['a'], model: 'm', dim: 2, vector: [0, 1] },
    { chunkId: 'z', domains: ['b'], model: 'm', dim: 2, vector: [-1, 0] },
  ];
  const hits = EM.vectorSearch(vs, [-1, 0.1], { limit: 5 });
  ok(hits.length === 3 && hits[0].chunkId === 'z', 'the closest chunk wins whatever its domain is');
  ok(EM.vectorSearch(vs, [1, 0], { limit: 5, within: new Set(['y']) }).every((h) => h.chunkId === 'y'),
    'a name-restricted candidate set is respected');
}

{
  // vectors from another model must never be treated as usable
  const vstore = S.openStore(join(TMP, 'vec-repo'));
  mkdirSync(join(TMP, 'vec-repo'), { recursive: true });
  vstore.beginRun({ runId: 'v', domains: ['d'], headSha: 'h' });
  const vq = S.questionId('q?', 'f.ts', null);
  vstore.addQuestion({ id: vq, file: 'f.ts', entity: null, category: 'functionality', text: 'q?' });
  vstore.saveChunk({
    chunkId: S.chunkId(vstore.key, 'f.ts', null, 'functionality', vq), questionId: vq, repoKey: vstore.key,
    domains: ['d'], question: 'q?', answer: 'a', files: ['f.ts'],
    citations: [{ path: 'f.ts', startLine: 1, endLine: 1, sha: 'x' }], entity: null,
    category: 'functionality', model: 'm', createdAt: '2026-08-14T00:00:00Z', sourceSha: 'x',
  });
  let calls = 0;
  const r1 = await EM.embedCorpus({ store: vstore, embed: async () => { calls++; return [1, 2, 3]; } });
  ok(r1.embedded === 1 && calls === 1, 'each chunk is embedded once');
  const r2 = await EM.embedCorpus({ store: vstore, embed: async () => { calls++; return [1, 2, 3]; } });
  ok(r2.embedded === 0 && r2.skipped === 1 && calls === 1,
    're-running embeds nothing — resumable, like every other stage');
  ok(EM.loadVectors(vstore)[0].model === EM.embedModel(),
    'every vector records the model that produced it — a vector is only comparable to its own kind');
  const [kept] = vstore.chunks();
  vstore.saveChunk({ ...kept, answer: `${kept.answer} And now more.` });
  const r3 = await EM.embedCorpus({ store: vstore, embed: async () => [4, 5, 6] });
  ok(r3.embedded === 1 && EM.loadVectors(vstore).find((v) => v.chunkId === kept.chunkId).vector[0] === 4 && (await EM.embedCorpus({ store: vstore, embed: async () => [7] })).embedded === 0,
    'a note rewritten under the same id gets a new vector, once', JSON.stringify(r3));
  // A stop only means something when there is work left, so give it one.
  vstore.saveChunk({
    chunkId: 'v2', questionId: 'q2', repoKey: vstore.key, domains: ['d'], question: 'Q2', answer: 'A2',
    files: ['f.ts'], citations: [{ path: 'f.ts', startLine: 1, endLine: 1, sha: 'x' }], entity: null,
    category: 'functionality', model: 'm', createdAt: '2026-08-14T00:00:00Z', sourceSha: 'x',
  });
  const stopped = await EM.embedCorpus({ store: vstore, shouldStop: () => true, embed: async () => [1] });
  ok(stopped.stopped === true, 'a kill lands between batches, leaving the rest unembedded');
  vstore.endRun('v');
}

// ── vectors carry the names of the files a note is about, and two forms never rank together ──
{
  const note = { question: 'Q', answer: 'A', files: ['src/PackOpener.cs'], entity: null };
  ok(/PackOpener/.test(EM.noteText(note)) && !/\.cs/.test(EM.noteText(note)), 'the name of the file is part of what is embedded');
  ok(EM.noteText(note, 'nomic-embed-text').startsWith('search_document: ') && !EM.noteText(note, 'other').includes('search_document'),
    'the task prefix goes to the model that was trained with it, and to no other');
  const row = (chunkId, form) => ({ chunkId, domains: ['d'], model: EM.embedModel(), dim: 1, vector: [1], ...(form ? { form } : {}) });
  const dir = join(TMP, 'forms'); mkdirSync(dir, { recursive: true });
  const mixed = (rows) => { writeFileSync(join(dir, 'vectors.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n')); return EM.liveVectors({ dir, chunks: () => rows }); };
  ok(mixed([row('a'), row('b'), row('c', 2)]).map((v) => v.chunkId).join() === 'a,b', 'while a corpus is re-embedded, the older vectors serve');
  ok(mixed([row('a'), row('b', 2), row('c', 2)]).map((v) => v.chunkId).join() === 'b,c', 'and the new ones take over once they are the majority');
}

// ── notes from related files together ──────────────────────────────────────────
{
  const N = await import(`file://${join(ROOT, 'dist', 'indulge', 'notes.js')}`);
  const f = (path, text) => ({ path, text });
  const pad = (n) => '\n'.repeat(n);
  const groups = N.groupFiles([f('a/Pack.cs', `Opener o;${pad(500)}`), f('b/Weather.cs', `sun${pad(490)}`), f('c/Opener.cs', `Pack p;${pad(400)}`)], 1000);
  ok(groups.some((g) => g.map((x) => x.path).sort().join() === 'a/Pack.cs,c/Opener.cs'), 'files that name each other share a group', JSON.stringify(groups.map((g) => g.map((x) => x.path))));
  ok(N.groupFiles([f('Big.cs', 'x'.repeat(5000))], 1000).length === 1, 'a file larger than a group is a group, not lost');
  const parts = N.partsOf([f('Big.cs', `${'x'.repeat(99)}\n`.repeat(100)), f('Small.cs', 'y')], 5000);
  const spans = parts.flat().filter((p) => p.startsWith('Big.cs')).map((p) => /lines (\d+)-(\d+)/.exec(p).slice(1).map(Number));
  ok(parts.length === 2 && spans[0][0] === 1 && spans[1][0] === spans[0][1] + 1 && spans[1][1] === 101 && parts.flat().includes('Small.cs'),
    'the parts of a group cover every line once, and every file', JSON.stringify(parts));
  ok(N.parseNotes('{"notes":[{"q":"how a?","a":"it \\"b\\"","cite":[{"path":"p","from":1,"to":2}]},{"q":"cut o').length === 1, 'a reply cut off mid-note yields the finished ones');

  const repo = join(TMP, 'notes-repo'); mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'Pack.cs'), 'class Pack {\n  Opener o;\n}\n'); writeFileSync(join(repo, 'Opener.cs'), 'class Opener {\n  Pack p;\n}\n');
  const store = S.openStore(repo); store.beginRun({ runId: 'n', domains: ['d'], headSha: '' });
  for (const p of ['Pack.cs', 'Opener.cs']) store.addFile({ domain: 'd', path: p, why: 't', depth: 0 });
  const prompts = [];
  const reply = JSON.stringify({ notes: [
    { q: 'how does a pack get opened?', a: 'Pack holds Opener.', cite: [{ path: 'Pack.cs', from: 1, to: 2 }, { path: 'Opener.cs', from: 2, to: 2 }] },
    { q: 'how does a pack get closed?', a: 'Invented.', cite: [{ path: 'Nowhere.cs', from: 1, to: 2 }] }] });
  const run = (ask) => N.writeNotes({ store, repoPath: repo, files: ['Pack.cs', 'Opener.cs'], ask });
  const failed = await run(async () => { throw new Error('down'); });
  ok(failed.failedCalls === 1 && failed.written === 0, 'a failed call is counted');
  const first = await run(async (p) => { prompts.push(p); return reply; });
  ok(first.written === 1 && first.unproven === 1, 'and asked again by the next run; a note without real lines is not stored', JSON.stringify(first));
  ok(store.chunks()[0].files.join() === 'Pack.cs,Opener.cs', 'one note cites every file it rests on');
  ok(prompts[0].indexOf('class Pack') < prompts[0].indexOf('Pack.cs, Opener.cs') || prompts[0].indexOf('class Pack') < prompts[0].lastIndexOf('Opener.cs'), 'the sources come first, so calls of one group share them');
  const again = await run(async () => reply);
  ok(again.calls === 0 && again.skipped === 1, 'a finished part is not paid for twice');
  writeFileSync(join(repo, 'Pack.cs'), 'class Pack {\n  Opener other;\n}\n');
  ok((await run(async () => reply)).calls === 1, 'changed source is asked about again');
  store.endRun('n');
}

// ── notes that follow a path across files ────────────────────────────────────────
{
  const F = await import(`file://${join(ROOT, 'dist', 'indulge', 'flows.js')}`);
  const RL = await import(`file://${join(ROOT, 'dist', 'indulge', 'related.js')}`);
  const repo = join(TMP, 'flows-repo'); mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'Tap.cs'), 'class Tap {\n  void OnTap() { server.Claim(); }\n}\n'); writeFileSync(join(repo, 'Server.cs'), 'class Server {\n  void Claim() { save(); }\n}\n');
  const store = S.openStore(repo); store.beginRun({ runId: 'f', domains: ['d'], headSha: '' });
  const files = ['Tap.cs', 'Server.cs']; for (const p of files) store.addFile({ domain: 'd', path: p, why: 't', depth: 0 });
  const list = JSON.stringify({ flows: ['what happens when the player taps claim?', 'what happens when the claim fails?', 'what happens at start?'].map((q) => ({ q, from: 'Tap.OnTap', to: 'Server.Claim' })) });
  const note = (id, a, path) => ({ id, a, cite: [{ path, from: 1, to: 2 }, { path: 'Server.cs', from: 2, to: 2 }] });
  const calls = []; let answer = 'Tap.OnTap → Server.Claim';
  const model = async (p) => { calls.push(p); if (/List the flows/.test(p)) return list;
    const n = (p.match(/^- f\d+:/gm) || []).length; return JSON.stringify({ notes: Array.from({ length: n }, (_, i) => note(`f${i}`, answer, i === 1 ? 'Server.cs' : 'Tap.cs')).slice(0, 2) }); };
  const run = (ask = model, extra = {}) => F.writeFlows({ store, repoPath: repo, files, ask, areaChars: 10_000, ...extra });

  const down = await run(async () => { throw new Error('down'); });
  ok(down.failedCalls === 1 && down.written === 0 && store.chunks().length === 0, 'a failed listing leaves nothing behind');
  const half = await run(async (p) => { if (/List the flows/.test(p)) return list; throw new Error('killed'); });
  ok(half.failedCalls === 1 && F.readAreas(store)[0].flows.length === 3, 'the list of paths survives a run killed right after it');
  const first = await run();
  ok(first.written === 2 && first.unproven === 1 && calls.length === 1 && !/List the flows/.test(calls[0]), 'the next run answers them without listing again', JSON.stringify(first));
  ok(store.chunks().every((c) => RL.isFlow(c) && c.files.length >= 1), 'they are marked as paths');
  ok((await run()).calls === 0, 'nothing is asked twice, the unproven one included');

  const ids = store.chunks().map((c) => c.chunkId).sort().join(); answer = 'Tap.OnTap → Server.Claim → Server.Log';
  writeFileSync(join(repo, 'Server.cs'), 'class Server {\n  void Claim() { save(); Log(); }\n}\n');
  const again = await run(model, { files: [] });
  ok(again.written === 2 && store.chunks().map((c) => c.chunkId).sort().join() === ids && store.chunks().every((c) => /Log/.test(c.answer)),
    'a changed file rewrites the paths through it, in place', JSON.stringify(again));
  const [a, b] = store.chunks();
  ok(RL.relatedFlows(store.chunks(), [a]).map((c) => c.chunkId).join() === b.chunkId && RL.relatedFlows([a, b], [a, b]).length === 0,
    'a path through the same lines is related; one already shown is not named again');
  ok((await INJ.corpusSearch(repo, 'player taps claim', 1)).includes(`Paths through the same code`), 'a search names the related paths');
  store.endRun('f');
}

{
  const K = await import(`file://${join(ROOT, 'dist', 'indulge', 'keyword.js')}`);
  const note = (chunkId, question, answer, file) => ({ chunkId, question, answer, files: [file] });
  const notes = [note('a', 'How is the badge updated?', 'Menu.UpdateNewItems sets the red dot when a card arrives', 'src/Menu.cs'),
    note('b', 'What does this constant mean?', 'It is the size of the draw pile', 'src/Pile.cs'),
    note('c', 'How is a card moved?', 'Card.Move animates it', 'src/Card.cs')];
  ok(K.byWords(notes, 'what turns the red dot on when new cards arrive?', 5)[0] === 'a' && !K.byWords(notes, 'red dot', 5).includes('b'), 'words find the note that holds them, inside identifiers too');
  ok(K.byWords(notes, 'the of and', 5).length === 0, 'a question of filler words matches nothing');
  ok(K.combine(['b', 'c'], ['a', 'c']).join() === 'c,b,a', 'what both rankings hold comes first, then meaning, then words');
}
{
  const { cutAreas } = await import(`file://${join(ROOT, 'dist', 'indulge', 'areas.js')}`);
  const pad = '\n//' + 'x'.repeat(900);
  const file = (name, uses) => ({ path: `src/${name}.cs`, text: `class ${name} { ${uses.map((u) => `${u} _${u.toLowerCase()};`).join(' ')} }${pad}` });
  // Two features; every file uses Logger, and Bank serves both.
  const files = [file('Logger', []), file('Bank', ['Logger']),
    file('ShopView', ['ShopLogic', 'Logger']), file('ShopLogic', ['ShopView', 'IBank', 'Logger']), file('ShopItem', ['ShopLogic', 'Logger']),
    file('ClubView', ['ClubLogic', 'Logger']), file('ClubLogic', ['ClubView', 'IBank', 'Logger']), file('ClubItem', ['ClubLogic', 'Logger'])];
  const cuts = cutAreas(files, 5_600);
  const all = cuts.flatMap((c) => c.files).sort();
  ok(all.length === files.length && new Set(all).size === files.length, 'every file belongs to exactly one area');
  const home = (n) => cuts.findIndex((c) => c.files.includes(`src/${n}.cs`));
  ok(home('ShopView') === home('ShopLogic') && home('ShopItem') === home('ShopLogic') && home('ClubView') === home('ClubLogic') && home('ShopLogic') !== home('ClubLogic'),
    'a feature stays whole though everything mentions the logger', JSON.stringify(cuts.map((c) => c.files.map((f) => f.slice(4, -3)))));
  const lent = cutAreas(files, 7_000);
  ok(lent.length > 1 ? lent.some((c) => c.near.length > 0) && lent.every((c) => c.near.every((f) => !c.files.includes(f))) : false,
    'an area borrows files of another, never its own', JSON.stringify(lent.map((c) => c.near)));
  ok(JSON.stringify(cutAreas(files, 5_600)) === JSON.stringify(cuts), 'the same files are cut the same way');
}

// ── prompt-level lookup: /embed, /embedthis, and the automatic first prompt ──────
// A prompt is a far worse retrieval key than a file path — a large share of turns are `continue`
// and `yes`, and embedding those returns noise with a confident score. Hence opt-in, with the
// first prompt of a session as the one reliable exception.

ok(await INJ.corpusForPrompt(IR, 'continue') === null, '"continue" carries no query — no lookup');
ok(await INJ.corpusForPrompt(IR, 'yes') === null, '"yes" likewise');
ok(await INJ.corpusForPrompt(IR, 'ok do it') === null, 'a two-word acknowledgement is not a question');
ok(await INJ.corpusForPrompt(join(TMP, 'no-corpus-repo'), 'what does the widget do') === null,
  'no corpus means no block, not an apology injected into the prompt');
ok((await INJ.corpusForPrompt(IR, 'what is beta in this file')) !== null,
  'a real question does retrieve');

ok(INJ.readQuestions('1. How does A load?\n- Where is B decided?\nok\n\nWhat calls C at start?\nWhat about a fourth one?').join('|')
  === 'How does A load?|Where is B decided?|What calls C at start?', 'a message is looked up as up to three questions, one per topic');
ok(INJ.readQuestions(' NONE.\n') === null, 'and as nothing at all when it asks nothing of the code');
{
  const shown = new Set();
  const one = await INJ.corpusSearch(IR, 'beta', 3, shown), two = await INJ.corpusSearch(IR, 'beta', 3, shown);
  ok(shown.size > 0 && /^\d+ of/.test(one) && !/^\d+ of/.test(two), 'a note shown for one question is not shown again for the next');
  ok(INJ.corpusSummary(IR).notes > 0 && INJ.corpusSummary(join(TMP, 'no-corpus-repo')) === null, 'the system prompt hears of a corpus only where there is one');
}

INJ.setPendingCorpus('BLOCK');
ok(INJ.pendingCorpus() === 'BLOCK', 'the block survives being read — a turn spans many rounds');
ok(INJ.pendingCorpus() === 'BLOCK', 'and reading it twice does not consume it');
INJ.clearPendingCorpus();
ok(INJ.pendingCorpus() === null, 'clearing at turn end keeps one turn\'s lookup out of the next');

rmSync(TMP, { recursive: true, force: true });
// ── C# surface: the brace style that silently emptied every member list ──────────
//
// Allman braces are the Microsoft/Unity standard and what real C# looks like. `surfaceOf` recorded
// `typeDepth` at the DECLARATION line — before the body's brace, which sits on the NEXT line — so the
// end-of-type check fired on the declaration itself and cleared the current type immediately. Every
// member was dropped, with no error and a perfectly plausible result: the type still reported, just
// with an empty member list. Measured on a real project: a 700-line manager yielded the file and the
// class and nothing else; a struct with eight public fields produced two targets; every enum produced
// none, including the one whose values decide a live ticket.
{
  const cs = (await import(join(ROOT, 'dist/entangle/languages/csharp.js'))).default
    ?? (await import(join(ROOT, 'dist/entangle/languages/csharp.js'))).csharp;
  const allman = [
    'namespace Ninja.Managers',
    '{',
    '    public class FlowManager : IFlowManager',
    '    {',
    '        private readonly int _hidden;',
    '        public int Score { get; set; }',
    '        public void Start(int seed) { }',
    '        public readonly string RoomId;',
    '    }',
    '',
    '    public enum DeckKind',
    '    {',
    '        Bottom,',
    '        Ace = 3,',
    '    }',
    '}',
  ].join('\n');
  const types = cs.surfaceOf(allman);
  const flow = types.find((t) => t.name === 'FlowManager');
  ok(!!flow, 'the Allman-braced type is found');
  const names = (flow?.members ?? []).map((m) => m.name);
  ok(names.includes('Start'), 'a METHOD inside an Allman-braced type is extracted', names.join(','));
  ok(names.includes('Score'), 'a PROPERTY is extracted');
  ok(names.includes('RoomId'), 'a public FIELD is extracted');
  // surfaceOf reports every member WITH its visibility; filtering to public is the consumer's job
  // (targetsFor does it). entangle needs the private ones, so dropping them here would break it.
  ok((flow?.members ?? []).find((m) => m.name === '_hidden')?.visibility === 'private',
    'a private field is reported as private rather than omitted — the consumer filters, not the parser');

  const deck = types.find((t) => t.name === 'DeckKind');
  ok((deck?.members ?? []).map((m) => m.name).join(',') === 'Bottom,Ace',
    'ENUM members are extracted — the enum rule must be checked BEFORE the general member rule, which cannot match a bare identifier',
    (deck?.members ?? []).map((m) => m.name).join(','));

  // K&R must keep working — it is the style that accidentally worked before.
  const knr = 'public class Foo {\n    public void Bar() { }\n}';
  ok((cs.surfaceOf(knr)[0]?.members ?? []).some((m) => m.name === 'Bar'),
    'K&R braces still extract members');
}

// ── targetsFor: behaviour before data, and fields are surface ────────────────────
{
  const { targetsFor } = await import(join(ROOT, 'dist/indulge/questions.js'));
  const src = [
    'public class Thing',
    '{',
    '    public string Name;',
    '    public int Id;',
    '    public void Act() { }',
    '    public bool Ready { get; }',
    '}',
  ].join('\n');
  const t = targetsFor('Thing.cs', src, 12).filter(Boolean);
  const kinds = t.map((e) => e.kind);
  ok(kinds.includes('field'),
    'public FIELDS are asked about — a readonly struct IS its fields, and an enum is nothing else');
  ok(kinds.indexOf('method') < kinds.indexOf('field'),
    'behaviour outranks data: with a small entity budget, whatever sorts first is all that gets asked',
    kinds.join(','));
  const tight = targetsFor('Thing.cs', src, 2).filter(Boolean);
  ok(tight.length <= 3 && tight.some((e) => e.kind === 'method'),
    'a tight budget spends itself on the method, not on the first field in source order',
    tight.map((e) => e.kind).join(','));
}

// ── generation is ONE call per (file, category), not per (entity, category) ──────
//
// The old shape asked once per TARGET per category and carried the whole source file in every one.
// A real run printed `1139 file(s) -> up to 5802 generation calls`: the same file re-sent up to
// twenty-six times for twenty-six short questions, ten hours of GPU, and — because generation was a
// hard barrier before answering — ZERO chunks to show for it. It also scaled on target count, which
// the C# extractor fix had just multiplied sixfold.
{
  const dir = mkdtempSync(join(tmpdir(), 'ayin-batch-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'Thing.cs'), [
    'public class Thing', '{', '    public void A() { }', '    public void B() { }',
    '    public int C { get; }', '}',
  ].join('\n'));
  const st = S.openStore(dir);
  st.addFile({ path: 'src/Thing.cs', domain: 'd', depth: 0, why: 'seed' });

  let calls = 0;
  const seen = [];
  const ask = async (p) => {
    calls++; seen.push(p);
    return JSON.stringify({ questions: [
      { target: 'class Thing', q: ['What invariant does Thing hold across A and B?'] },
      { target: 'method Thing.A', q: ['What must be true before A() may run twice?'] },
    ] });
  };
  const r = await Q.generateQuestions({ store: st, repoPath: dir, categories: ['gotchas', 'connections'], ask });
  ok(calls === 2,
    'two categories over a multi-target file cost TWO calls, not one per target per category',
    `${calls} call(s) for ${r.targets} target-slots`);
  ok(r.generated >= 2, 'the batched JSON reply yields questions for several targets', String(r.generated));
  ok(seen[0].includes('- class Thing') && seen[0].includes('- method Thing.A'),
    'every target is listed in ONE prompt, so the source is sent once per category');

  // Empty answers must be remembered, or they are re-asked at full file cost forever.
  const before = calls;
  const r2 = await Q.generateQuestions({ store: st, repoPath: dir, categories: ['gotchas', 'connections'], ask });
  ok(calls === before && r2.calls === 0,
    'a resumed batch asks NOTHING — including targets the model had nothing to say about',
    `${calls - before} extra call(s)`);
  ok(st.askedKeys().size >= 3,
    'the asked-set is persisted, so "considered and produced nothing" survives a restart',
    String(st.askedKeys().size));

  // A model that ignores the JSON contract must not cost a file's questions.
  const st2 = S.openStore(mkdtempSync(join(tmpdir(), 'ayin-batch2-')));
  writeFileSync(join(dir, 'src', 'Thing.cs'), 'public class Thing\n{\n    public void A() { }\n}');
  st2.addFile({ path: 'src/Thing.cs', domain: 'd', depth: 0, why: 'seed' });
  const loose = await Q.generateQuestions({
    store: st2, repoPath: dir, categories: ['gotchas'],
    ask: async () => '- What ordering does A() assume?\n- What breaks if A() runs twice?\n',
  });
  ok(loose.generated > 0,
    'a plain-text reply still yields questions — a JSON contract with a local model is a hint, not a guarantee',
    String(loose.generated));

  rmSync(dir, { recursive: true, force: true });
}

// ── reading a corpus must not require a model ────────────────────────────────────
//
// `indulge` needs a model to BUILD a corpus, not to read one back. Gating `--status`, `--report` and
// `--search` behind a reachable model meant the one moment you most want to interrogate a corpus —
// is it any good, does it answer today's question — was the moment the tool refused to speak.
{
  const pf = readFileSync(join(ROOT, 'src/preflight.ts'), 'utf-8');
  ok(/argv\[2\] === 'indulge'/.test(pf) && /'--search'/.test(pf) && /'--status'/.test(pf) && /'--report'/.test(pf),
    'indulge --status/--report/--search skip the model gate — they are pure reads of what is on disk');
  const ix = readFileSync(join(ROOT, 'src/indulge/index.ts'), 'utf-8');
  ok(/case '--search': case '--ask':/.test(ix), '--search is parsed');
  ok(/corpusSearch\(resolve\(repoPath\), query, 5\)/.test(ix),
    'it prints what corpus_search returns verbatim — the same block the model would be handed, not a summary of it');
}

// ── the batch parser, against shapes a REAL corpus produced ──────────────────────
//
// Found by reading a live corpus over the beacon rather than by reasoning: 2% of stored "questions"
// were the raw JSON reply, each one then costing a full answer call to produce a chunk whose
// question is unreadable — and one entry showed the quieter failure, duplicate keys in a single
// object, where JSON.parse keeps the last and every earlier target's questions vanish silently.
{
  const T = [null, { kind: 'class', name: 'Hook', file: 'f.cs' }, { kind: 'method', name: 'Hook.Release', file: 'f.cs' }];
  const names = (m) => [...m.keys()].map((e) => (e ? e.name : '(file)')).sort().join(',');

  const dup = '{"questions":[{"target":"the file as a whole","q":["What invariant does this file hold across releases?"]'
    + ',"target":"class Hook","q":["Why is this sealed and what forces direct construction?"]}]}';
  ok(names(Q.parseQuestionBatch(dup, T, 4)) === '(file),Hook',
    'duplicate keys in ONE object keep BOTH targets — JSON.parse keeps only the last, losing the rest silently',
    names(Q.parseQuestionBatch(dup, T, 4)));

  const cut = '{"questions":[{"target":"class Hook","q":["Why is this class sealed rather than open?"]}'
    + ',{"target":"method Hook.Release","q":["What happens if Release is call';
  ok(Q.parseQuestionBatch(cut, T, 4).size === 1,
    'a reply truncated mid-array keeps the complete pairs instead of losing the whole file');

  ok(Q.parseQuestionBatch('{"questions": [ garbage ', T, 4).size === 0,
    'a malformed JSON reply stores NOTHING — filing the raw blob as a question is what poisoned 2% of a real corpus');
  ok(Q.parseQuestionBatch('[ {"nope": 1} ]', T, 4).size === 0,
    'and the same for a JSON array with no pairs in it');

  ok(Q.parseQuestionBatch('- What ordering does Release assume?\n- What breaks if it runs twice?', T, 4).size === 1,
    'a plain line-format reply still works — the JSON contract is a hint, not a guarantee');

  const essay = JSON.stringify({ questions: [{ target: 'the file as a whole', q: ['x'.repeat(400)] }] });
  ok(Q.parseQuestionBatch(essay, T, 4).size === 0,
    'an essay-length question is dropped — it costs a full answer call and nobody reads it back');
}

// ── the audit: rules are free, the model judges the rest, nothing is deleted ─────
{
  const QA = await import(join(ROOT, 'dist/indulge/qa.js'));
  const dir = mkdtempSync(join(tmpdir(), 'ayin-qa-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'A.cs'), 'class A { }');
  const st = S.openStore(dir);
  st.beginRun({ runId: 'r', domains: ['d'], headSha: 'h' });
  const mk = (id, question, answer, extra = {}) => st.saveChunk({
    chunkId: id, questionId: `q-${id}`, file: 'src/A.cs',
    entity: { kind: 'class', name: 'A', file: 'src/A.cs' }, category: 'gotchas', domains: ['d'],
    question, answer, citations: [{ path: 'src/A.cs', startLine: 1, endLine: 1, blobSha: 'x' }],
    files: ['src/A.cs'], createdAt: new Date(0).toISOString(), ...extra,
  });

  mk('json', '{"questions":[{"target":"x","q":["…"]}]}', 'Some answer that is long enough to pass the length rule.');
  mk('short', 'What does A guarantee about ordering?', 'Yes.');
  mk('nocite', 'What does A guarantee about ordering?', 'A long enough answer to survive the length rule.', { citations: [] });
  mk('good1', 'What does A guarantee about ordering across restarts?', 'It replays the journal before serving, so order survives a restart.');
  mk('good2', 'Why is A sealed rather than open for extension?', 'Because two subclasses raced on the shared cache and it was cheaper to seal it.');

  // Rules only: free, no model, and it must catch exactly the three decidable ones.
  const rules = await QA.runQa({ store: st, rulesOnly: true });
  ok(rules.byRule === 3 && rules.byModel === 0 && rules.calls === 0,
    'the rule pass catches the decidable rejects and spends NO model call on them',
    JSON.stringify({ byRule: rules.byRule, calls: rules.calls }));
  ok(rules.reasons.some((r) => r.why === 'question is a JSON blob'),
    'the JSON-blob question — 2% of a real corpus — is caught for free');

  // Nothing is deleted by an audit: a condemned chunk keeps its evidence.
  ok(st.readChunk('json') !== null && st.readChunk('json').qa.verdict === 'reject',
    'a rejected chunk is MARKED, not deleted — an audit that destroys evidence cannot be re-run');

  // The model pass sees only survivors, and only ids it was shown may be condemned.
  let sawIds = [];
  const withModel = await QA.runQa({
    store: st, again: true,
    ask: async (p) => {
      sawIds = [...p.matchAll(/^id: (\S+)$/gm)].map((m) => m[1]);
      return JSON.stringify({ reject: [{ id: 'good1', why: 'hedged' }, { id: 'not-in-batch', why: 'invented' }] });
    },
  });
  ok(!sawIds.includes('json') && sawIds.includes('good1'),
    'the model is shown only what the rules could not decide');
  ok(withModel.byModel === 1,
    'an id the model invented cannot condemn a chunk nobody showed it', String(withModel.byModel));

  // An unparseable audit reply must reject NOTHING — failing closed would delete good chunks.
  const openFail = await QA.runQa({ store: st, again: true, ask: async () => 'sorry, I cannot help with that' });
  ok(openFail.byModel === 0, 'an unparseable audit reply rejects nothing — an audit fails OPEN');

  // Retrieval must not hand out what the audit condemned.
  const inject = await import(join(ROOT, 'dist/indulge/inject.js'));
  st.setChunkQa('good2', { verdict: 'reject', why: 'test', by: 'model' });
  const shown = inject.chunksForFile(dir, 'src/A.cs').map((c) => c.chunkId);
  ok(!shown.includes('good2'),
    'a rejected chunk never reaches a prompt — marking it while still serving it would be theatre');

  rmSync(dir, { recursive: true, force: true });
}

// ── --fix must never destroy before its replacement exists ───────────────────────
//
// The first version read every reject, deleted ALL their chunks and rewrote ALL their question
// statuses BEFORE answering anything. Interrupted after one answer it left 195 chunks gone, their
// questions pending, and no record an audit had run — because the verdicts lived on the chunks it
// had just deleted. Maximum damage from the earliest possible interruption.
{
  const src = readFileSync(join(ROOT, 'src/indulge/index.ts'), 'utf-8');
  const fix = src.slice(src.indexOf('async function runFixPass'), src.indexOf('function printStatus'));
  ok(/for \(const c of rejects\) \{/.test(fix), '--fix walks rejects ONE AT A TIME');
  ok(/if \(stopping \|\| repaired >= budget\) break;/.test(fix),
    'and checks for a stop between items, so an interrupt costs at most the current one');
  // The delete must be reachable only inside the question-fault branch.
  const deleteIdx = fix.indexOf('store.deleteChunk');
  const faultIdx = fix.indexOf('QUESTION_FAULTS.has');
  ok(faultIdx >= 0 && deleteIdx > faultIdx && deleteIdx < fix.indexOf('} else {'),
    'the ONLY delete is for a bad QUESTION — a bad answer is overwritten in place, never deleted');
  ok(/questionIds: \[c\.questionId\], limit: 1/.test(fix),
    'each repair answers exactly its own question, so a failure cannot strand a batch');

  // chunkId determinism is what makes the no-delete repair correct.
  const k = S.chunkId('repo', 'f.cs', { kind: 'class', name: 'A', file: 'f.cs' }, 'gotchas', 'q1');
  const k2 = S.chunkId('repo', 'f.cs', { kind: 'class', name: 'A', file: 'f.cs' }, 'gotchas', 'q1');
  ok(k === k2,
    're-answering the same question writes the SAME chunk id — the replacement overwrites atomically, which is why no delete is needed');
}

// ── a corpus is a NIGHT ON A SHARED CARD: never destroyed without a copy ─────────
{
  const dir = mkdtempSync(join(tmpdir(), 'ayin-snap-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'A.cs'), 'class A { }');
  const st = S.openStore(dir);
  st.beginRun({ runId: 'r1', domains: ['d'], headSha: 'h' });
  st.addFile({ path: 'src/A.cs', domain: 'd', depth: 0, why: 'seed' });
  st.saveChunk({
    chunkId: 'keepme', questionId: 'q', file: 'src/A.cs', entity: null, category: 'gotchas',
    domains: ['d'], question: 'What does A guarantee?', answer: 'It guarantees ordering across restarts.',
    citations: [{ path: 'src/A.cs', startLine: 1, endLine: 1, blobSha: 'x' }], files: ['src/A.cs'],
    createdAt: new Date(0).toISOString(),
  });
  ok(st.chunks().length === 1, 'a corpus exists before the restart');
  st.endRun('r1', 'finished');   // release the run lock before starting another in-process

  // --restart discards everything. It must copy first, unasked.
  st.beginRun({ runId: 'r2', domains: ['d'], headSha: 'h', restart: true });
  ok(st.chunks().length === 0, '--restart really does discard the corpus');
  ok(typeof st.lastSnapshot === 'string' && st.lastSnapshot.length > 0,
    '--restart snapshots FIRST, automatically — a backup the operator must remember does not exist at 3am',
    String(st.lastSnapshot));
  const saved = JSON.parse(readFileSync(join(st.lastSnapshot, 'chunks', 'keepme.json'), 'utf-8'));
  ok(saved.chunkId === 'keepme', 'and the discarded chunk is readable in the snapshot');

  // Snapshots are pruned, because the point is surviving a mistake, not archiving every one.
  for (let i = 0; i < 5; i++) st.snapshot(`t${i}`);
  const parent = dirname(st.dir);
  const backups = readdirSync(parent).filter((n) => n.startsWith(`${basename(st.dir)}.bak-`));
  ok(backups.length <= 4, 'old snapshots are pruned rather than accumulating forever', String(backups.length));

  // --fix must refuse to delete when the copy failed.
  const fixSrc = readFileSync(join(ROOT, 'src/indulge/index.ts'), 'utf-8');
  const fix = fixSrc.slice(fixSrc.indexOf('async function runFixPass'), fixSrc.indexOf('function printStatus'));
  ok(/const backup = store\.snapshot\('fix'\);/.test(fix), '--fix snapshots before the loop');
  ok(/if \(!backup\) \{ unchanged\+\+; continue; \}/.test(fix),
    'and REFUSES to delete when the snapshot failed — an unrecoverable delete is not done on the assumption the copy worked');

  rmSync(dir, { recursive: true, force: true });
}

// ── embedding: the provider is inferred, and batching is where the speed is ──────
{
  const EM = await import(join(ROOT, 'dist/indulge/embed.js'));
  const prev = process.env.AYIN_EMBED_MODEL;

  process.env.AYIN_EMBED_MODEL = 'nomic-embed-text';
  ok(EM.embedProvider() === 'endpoint', 'a local model name routes to the configured endpoint');
  ok(EM.embedBatchSize() === 1,
    'and asks for ONE text per request — /api/embeddings takes a single prompt, so a larger batch would silently embed only the first');

  process.env.AYIN_EMBED_MODEL = 'text-embedding-3-small';
  ok(EM.embedProvider() === 'openai', 'a text-embedding-* name routes to OpenAI without a second setting to contradict it');
  ok(EM.embedBatchSize() > 1,
    'and batches — 847 chunks become a handful of requests instead of 847 round trips', String(EM.embedBatchSize()));

  process.env.AYIN_EMBED_PROVIDER = 'endpoint';
  ok(EM.embedProvider() === 'endpoint', 'an explicit provider overrides the inference');
  delete process.env.AYIN_EMBED_PROVIDER;

  if (prev === undefined) delete process.env.AYIN_EMBED_MODEL; else process.env.AYIN_EMBED_MODEL = prev;
}

// ── the context budget follows the MODEL, not a constant ────────────────────────
//
// It was a flat 50,000 characters of sources per answer. Against a 16k-context model that is ~14k
// tokens BEFORE the instructions and with nothing left for the reply — the runtime does not error,
// it truncates silently, so the model answers about sources it never saw and the citation gate then
// rejects it for claims it could not prove. Against OpenAI the same number fills 11% of the window.
{
  const B = await import(join(ROOT, 'dist/indulge/budget.js'));
  const save = { p: process.env.AYIN_LLM_PROVIDER, c: process.env.AYIN_OLLAMA_CTX };

  process.env.AYIN_LLM_PROVIDER = 'ollama';
  process.env.AYIN_OLLAMA_CTX = '16384';
  const small = B.sourceBudgetChars();
  ok(small < 16384 * 3.0,
    'a 16k window budgets FEWER chars than the window can hold — the old flat 50k was nearly double it',
    `${small} chars for 16384 tokens`);
  ok(small > 10_000, 'but still enough to carry a real file', String(small));

  process.env.AYIN_OLLAMA_CTX = '65536';
  ok(B.sourceBudgetChars() > small * 3,
    'a bigger local window is actually used, instead of leaving it idle');

  process.env.AYIN_LLM_PROVIDER = 'openai';
  ok(B.generatingOnOpenAi(), 'the provider is read from where the agent already reads it');
  const big = B.sourceBudgetChars();
  ok(big > 150_000, 'OpenAI gets a budget its window can hold', String(big));
  ok(big <= 300_000,
    'and is capped anyway — past that the limit is the READER, and retrieval has become a repo dump');

  ok(B.singleFileBudgetChars() < B.sourceBudgetChars(),
    'one file for question-generation is budgeted below the whole answer context');

  if (save.p === undefined) delete process.env.AYIN_LLM_PROVIDER; else process.env.AYIN_LLM_PROVIDER = save.p;
  if (save.c === undefined) delete process.env.AYIN_OLLAMA_CTX; else process.env.AYIN_OLLAMA_CTX = save.c;
}

// ── answering is BATCHED by file — where an overnight run's time actually went ───
{
  const dir = mkdtempSync(join(tmpdir(), 'ayin-abatch-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'R.cs'), 'class R\n{\n    public void Apply() { }\n    public int Score;\n}\n');
  const st = S.openStore(dir);
  st.beginRun({ runId: 'r', domains: ['d'], headSha: 'h' });
  st.addFile({ path: 'src/R.cs', domain: 'd', depth: 0, why: 'seed' });
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const id = `q${i}`;
    ids.push(id);
    st.addQuestion({ id, file: 'src/R.cs', entity: null, category: 'gotchas', text: `Question number ${i} about how R applies score?` });
  }

  const saveEnv = process.env.AYIN_LLM_PROVIDER;
  process.env.AYIN_LLM_PROVIDER = 'openai';   // a window big enough to batch

  let calls = 0;
  const seen = [];
  const r = await AN.answerQuestions({
    store: st, repoPath: dir,
    ask: async (p) => {
      calls++; seen.push(p);
      const asked = [...p.matchAll(/id: (q\d)/g)].map((m) => m[1]);
      return JSON.stringify({ answers: asked.map((id) => ({
        id, a: `R applies score through Apply, which mutates the public field.\nCITE: src/R.cs:3-3`,
      })) });
    },
  });

  ok(calls === 1, 'four questions about one file cost ONE call, not four', `${calls} call(s)`);
  ok(r.answered === 4, 'and every one of them is answered', JSON.stringify({ answered: r.answered, failed: r.failed }));
  ok(seen[0].split('src/R.cs').length > 1, 'the source appears once in that prompt, not once per question');
  ok(st.chunks().length === 4, 'four chunks land, each with its own verified citation');

  // A question the model omits must fail, never store an empty answer.
  for (const id of ids) st.setQuestionStatus(id, 'pending');
  for (const c of st.chunks()) st.deleteChunk(c.chunkId);
  const partial = await AN.answerQuestions({
    store: st, repoPath: dir,
    ask: async () => JSON.stringify({ answers: [{ id: 'q0', a: 'Only this one.\nCITE: src/R.cs:3-3' }] }),
  });
  ok(partial.answered === 1 && partial.failed === 3,
    'a question the batch omitted FAILS and stays pending — it is never stored as an empty answer',
    JSON.stringify({ answered: partial.answered, failed: partial.failed }));

  // NOTHING KNOWN is a real answer that stores nothing.
  for (const id of ids) st.setQuestionStatus(id, 'pending');
  for (const c of st.chunks()) st.deleteChunk(c.chunkId);
  const nk = await AN.answerQuestions({
    store: st, repoPath: dir,
    ask: async (p) => JSON.stringify({ answers: [...p.matchAll(/id: (q\d)/g)].map((m) => ({ id: m[1], a: 'NOTHING KNOWN' })) }),
  });
  ok(nk.answered === 0 && st.chunks().length === 0,
    'NOTHING KNOWN stores nothing — a plausible answer with no proof is the one outcome worth avoiding');

  if (saveEnv === undefined) delete process.env.AYIN_LLM_PROVIDER; else process.env.AYIN_LLM_PROVIDER = saveEnv;
  rmSync(dir, { recursive: true, force: true });
}

// ── indulge's provider is separable from the agent's ────────────────────────────
//
// A build is hours of a model reading source; a chat turn is seconds. Those are different jobs, and
// an operator legitimately wants the corpus on a hosted model for the window and the reasoning while
// the interactive agent stays on the card in the room at no cost per token. One global choice means
// picking which of the two to make worse.
{
  const ix = readFileSync(join(ROOT, 'src/indulge/index.ts'), 'utf-8');
  ok(/case '--provider': args\.provider = value\(\); break;/.test(ix), '--provider is a flag on the build');
  ok(/getConfigString\('indulgeProvider'\)/.test(ix), 'and indulgeProvider persists it');
  ok(/process\.env\.AYIN_LLM_PROVIDER = want;/.test(ix),
    'applied via the env this process reads, so select.ts AND budget.ts both see it');

  // Order matters: it must land before anything resolves a provider or computes a budget.
  const applyAt = ix.indexOf('const forced = applyProviderOverride');
  const statusAt = ix.indexOf('if (args.status) return printStatus');
  ok(applyAt > 0 && applyAt < statusAt,
    'the override is applied before any command path runs, not after one has already resolved');

  ok(prompts.KNOWN_CONFIG_KEYS.includes('indulgeProvider'), 'indulgeProvider is a known config key');
}

// ── generation batches CATEGORIES on a big window — 30x the rest of the run ──────
{
  const B = await import(join(ROOT, 'dist/indulge/budget.js'));
  const save = process.env.AYIN_LLM_PROVIDER;

  process.env.AYIN_LLM_PROVIDER = 'ollama';
  process.env.AYIN_OLLAMA_CTX = '16384';
  ok(B.categoryBatchSize() === 1,
    'a small window keeps one category per call — stacking framings beside the source there yields questions belonging to no category');

  process.env.AYIN_LLM_PROVIDER = 'openai';
  ok(B.categoryBatchSize() > 1, 'a big window asks every angle at once', String(B.categoryBatchSize()));

  const dir = mkdtempSync(join(tmpdir(), 'ayin-catb-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'T.cs'), 'public class T\n{\n    public void Go() { }\n}\n');
  const st = S.openStore(dir);
  st.beginRun({ runId: 'r', domains: ['d'], headSha: 'h' });
  st.addFile({ path: 'src/T.cs', domain: 'd', depth: 0, why: 'seed' });

  let calls = 0;
  let prompt = '';
  const r = await Q.generateQuestions({
    store: st, repoPath: dir, categories: ['gotchas', 'connections'],
    ask: async (p) => {
      calls++; prompt = p;
      return JSON.stringify({ questions: [
        { angle: 'gotchas', target: 'class T', q: ['What breaks if Go runs twice in one frame?'] },
        { angle: 'connections', target: 'class T', q: ['Who calls Go, and what do they assume about it?'] },
        { angle: 'invented', target: 'class T', q: ['Should this be refactored into a service?'] },
      ] });
    },
  });
  ok(calls === 1, 'two categories over one file cost ONE call, not two', `${calls} call(s)`);
  ok(prompt.split('public class T').length === 2, 'and the source appears once, not once per angle');
  const cats = st.questions().map((q) => q.category).sort();
  ok(cats.join(',') === 'connections,gotchas',
    'each question lands under the angle it was written for', cats.join(','));
  ok(!cats.includes('invented'),
    'an angle nobody asked for is DROPPED — filing it would build a corpus slice the operator never chose');

  // Resume still works per (file, entity, category), not per batch.
  const before = calls;
  await Q.generateQuestions({ store: st, repoPath: dir, categories: ['gotchas', 'connections'], ask: async () => { calls++; return '{}'; } });
  ok(calls === before, 'a resumed multi-angle batch asks nothing', `${calls - before} extra call(s)`);

  if (save === undefined) delete process.env.AYIN_LLM_PROVIDER; else process.env.AYIN_LLM_PROVIDER = save;
  delete process.env.AYIN_OLLAMA_CTX;
  rmSync(dir, { recursive: true, force: true });
}

// ── seeds: a deterministic top-up when explore comes back thin ──────────────────
//
// On a real run explore named 22 candidate paths for one domain of which 14 DID NOT EXIST, leaving
// two seeds. A path match cannot hallucinate — the file is on disk or it is not.
//
// The first version required each word separately with common ones dropped as noise, and matched 67
// files for "reward service" because it had quietly reduced to "anything with reward in the path".
// Sixty-seven loose seeds are worse than two good ones: every seed is a night of questions about it.
{
  const ix = readFileSync(join(ROOT, 'src/indulge/discover.ts'), 'utf-8');
  ok(/const joined = domain\.toLowerCase\(\)\.replace/.test(ix),
    'the top-up matches the domain words RUN TOGETHER, not each word separately');
  ok(!/STOP\s*=/.test(ix),
    'and drops no words as noise — dropping "service" is what turned it into "anything with reward in it"');
  ok(/if \(joined\.length < 6\) return \[\];/.test(ix),
    'a very short domain matches nothing rather than half the tree');
  ok(/seeds\.length < MIN_SEEDS/.test(ix),
    'it runs only when explore came back THIN — reading the code is the stronger signal and goes first');

  // The real shape, on real paths.
  const match = (domain, paths) => {
    const j = domain.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (j.length < 6) return [];
    return paths.filter((p) => p.toLowerCase().replace(/[^a-z0-9]/g, '').includes(j));
  };
  const tree = [
    'Assets/Games/Shared/Codebase/GameModes/SolitaireStreak/SolitaireStreakBrain.cs',
    'Assets/Games/Shared/Codebase/GameModes/Rewards/RewardService.cs',
    'Assets/Games/Shared/Codebase/GameModes/Rewards/IRewardService.cs',
    'Assets/Scripts/Managers/AppsflyerRewardService.cs',
    'Assets/Games/SolitaireGame/Scripts/Model/Enum/RewardAdsState.cs',
    'Assets/Games/SolitaireGame/Scripts/GameModes/Widgets/ProgressWidgetController.cs',
  ];
  ok(match('solitaire streak', tree).length === 1, 'solitaire streak reaches SolitaireStreak/');
  ok(match('reward service', tree).length === 3,
    'reward service reaches the three RewardService files and NOT RewardAdsState',
    String(match('reward service', tree).length));
  ok(match('mission widgets', tree).length === 0,
    'a domain named after a ticket rather than a folder gets no help — honest, because nothing is called that');
}

// ── categories are ANY string, like domains ─────────────────────────────────────
//
// They were a closed union of five. That made the useful ones tunable and every other one
// impossible — an operator wanting questions about thread safety had no way to ask — and a typo
// (`states`) parsed as a category and then died deep in generation on a missing prompt file, after
// discovery had already spent minutes and model calls.
{
  ok(Q.humanise('whyIsDevGae') === 'why is dev gae',
    'a camelCase angle is humanised before the model sees it, not handed over as an identifier',
    Q.humanise('whyIsDevGae'));
  ok(Q.humanise('thread-safety') === 'thread safety', 'and kebab-case too');

  const dir = mkdtempSync(join(tmpdir(), 'ayin-freecat-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'W.cs'), 'public class W\n{\n    public void Run() { }\n}\n');
  const st = S.openStore(dir);
  st.beginRun({ runId: 'r', domains: ['d'], headSha: 'h' });
  st.addFile({ path: 'src/W.cs', domain: 'd', depth: 0, why: 'seed' });

  let prompt = '';
  const r = await Q.generateQuestions({
    store: st, repoPath: dir, categories: ['whyIsDevGae'],
    ask: async (p) => {
      prompt = p;
      return JSON.stringify({ questions: [{ target: 'class W', q: ['What did Run assume that no longer holds?'] }] });
    },
  });
  ok(r.generated === 1, 'an invented category generates questions like any other', JSON.stringify({ generated: r.generated }));
  ok(/why is dev gae/i.test(prompt),
    'and the angle reaches the prompt in words — the model is told what to ask from, not given an identifier');
  ok(st.questions()[0].category === 'whyIsDevGae',
    'the chunk records the angle EXACTLY as the operator wrote it, so retrieval can find it again');

  // A shipped category still uses its own tuned prompt, not the generic frame.
  let tuned = '';
  await Q.generateQuestions({
    store: st, repoPath: dir, categories: ['gotchas'],
    ask: async (p) => { tuned = p; return '{"questions":[]}'; },
  });
  ok(!/Ask from ONE angle only/.test(tuned),
    'a shipped category keeps its tuned FOCUS prompt rather than falling back to the generic frame');

  rmSync(dir, { recursive: true, force: true });
}

// ── --domains and --categories take the SAME shape ─────────────────────────────
//
// They did not: domains took a quoted comma string and categories an unquoted one, so one idea had
// two spellings and neither was the array shape they were specced as.
{
  const { parseList } = await import(join(ROOT, 'dist/indulge/args.js'));
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  ok(eq(parseList('["reward service","game modes"]'), ['reward service', 'game modes']),
    'a JSON array parses, spaces and all — the shape a caller reasonably writes');
  ok(eq(parseList('["gotchas","connections"]'), ['gotchas', 'connections']),
    'and categories take exactly the same shape as domains');
  ok(eq(parseList('reward service,game modes'), ['reward service', 'game modes']),
    'the comma form still works — it is in shell histories and every example written so far');
  ok(eq(parseList("['a','b']"), ['a', 'b']), 'single quotes survive the shell and still parse');
  ok(eq(parseList('[ "a" , "b" ]'), ['a', 'b']), 'whitespace inside the array is ignored');
  ok(eq(parseList('single'), ['single']), 'one bare value is a one-item list');
  ok(eq(parseList('["broken", '), ['broken']),
    'a MALFORMED array strips its brackets rather than yielding an item called `["broken`, which would become a domain matching nothing');

  const ix = readFileSync(join(ROOT, 'src/indulge/index.ts'), 'utf-8');
  ok((ix.match(/parseList\(value\(\)\)/g) ?? []).length >= 2,
    'both flags go through the one parser, so they cannot drift apart again');
}

// ── citations are a STRUCTURED field, verified by the same gate ─────────────────
//
// The batch prompt first asked for `CITE: path:1-5` lines embedded in a JSON string value — escaped
// newlines inside a value, an awkward shape for a model emitting JSON, and it simply dropped them.
// Unproven answers went from 3% of a run to 19%: three hundred answers thrown away for want of a
// format, each one paid for.
{
  const dir = mkdtempSync(join(tmpdir(), 'ayin-cite-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'C.cs'), 'class C\n{\n    public int Score;\n    public void Add() { }\n}\n');
  const st = S.openStore(dir);
  st.beginRun({ runId: 'r', domains: ['d'], headSha: 'h' });
  st.addFile({ path: 'src/C.cs', domain: 'd', depth: 0, why: 'seed' });
  const mkq = (id) => st.addQuestion({ id, file: 'src/C.cs', entity: null, category: 'gotchas', text: `What does ${id} guarantee about Score?` });

  const saveEnv = process.env.AYIN_LLM_PROVIDER;
  process.env.AYIN_LLM_PROVIDER = 'openai';

  mkq('s1'); mkq('s2');
  const structured = await AN.answerQuestions({
    store: st, repoPath: dir,
    ask: async (p) => JSON.stringify({ answers: [...p.matchAll(/id: (s\d)/g)].map((m) => ({
      id: m[1], a: 'Score is mutated only through Add, never assigned directly.',
      cite: [{ path: 'src/C.cs', from: 3, to: 4 }],
    })) }),
  });
  ok(structured.answered === 2,
    'a structured cite array proves an answer — the shape a JSON-emitting model writes naturally',
    JSON.stringify({ answered: structured.answered, failed: structured.failed }));

  // The older CITE-line form still counts: a model giving a correct answer in the previous shape
  // should not lose it to pedantry.
  for (const c of st.chunks()) st.deleteChunk(c.chunkId);
  st.setQuestionStatus('s1', 'pending'); st.setQuestionStatus('s2', 'pending');
  const lines = await AN.answerQuestions({
    store: st, repoPath: dir,
    ask: async (p) => JSON.stringify({ answers: [...p.matchAll(/id: (s\d)/g)].map((m) => ({
      id: m[1], a: 'Score is mutated only through Add.\nCITE: src/C.cs:3-4',
    })) }),
  });
  ok(lines.answered === 2, 'CITE lines still parse when a model writes them anyway');

  // A fabricated range is still refused — same gate, different notation.
  for (const c of st.chunks()) st.deleteChunk(c.chunkId);
  st.setQuestionStatus('s1', 'pending'); st.setQuestionStatus('s2', 'pending');
  const bogus = await AN.answerQuestions({
    store: st, repoPath: dir,
    ask: async (p) => JSON.stringify({ answers: [...p.matchAll(/id: (s\d)/g)].map((m) => ({
      id: m[1], a: 'Claims something.', cite: [{ path: 'src/C.cs', from: 900, to: 999 }],
    })) }),
  });
  ok(bogus.answered === 0 && bogus.failed === 2,
    'a structured citation past the end of the file is REFUSED — easier to emit is not easier to get away with',
    JSON.stringify({ answered: bogus.answered, failed: bogus.failed }));

  if (saveEnv === undefined) delete process.env.AYIN_LLM_PROVIDER; else process.env.AYIN_LLM_PROVIDER = saveEnv;
  rmSync(dir, { recursive: true, force: true });
}

// ── --retry-failed: a question that failed for a BUG is still a good question ────
//
// On a real run 285 questions failed and 273 of them were "answer carried no citation" — the answer
// path was asking for citations in a shape the model would not emit. That is a bug in the asking,
// and every one of those questions was still good. Recovering them by rebuilding would have meant
// re-answering fifteen hundred to save two hundred and seventy-three, on a metered API.
{
  const ix = readFileSync(join(ROOT, 'src/indulge/index.ts'), 'utf-8');
  ok(/case '--retry-failed': args\.retryFailed = true; break;/.test(ix), '--retry-failed is a flag');
  const fn = ix.slice(ix.indexOf('async function runRetryFailed'), ix.indexOf('async function runQaPass'));
  ok(/q\.status === 'failed'/.test(fn), 'it selects the failed questions');
  ok(/setQuestionStatus\(q\.id, 'pending'/.test(fn),
    'and re-queues them rather than deleting or rewriting anything — a status change is an append');
  ok(!/deleteChunk/.test(fn),
    'existing chunks are untouched: a retry can only add, never take away what already proved itself');
  ok(/failed question\(s\)/.test(fn) && /note/.test(fn),
    'and it PRINTS why they failed before retrying — a retry that hides the reason invites retrying a real failure forever');

  const st = S.openStore(mkdtempSync(join(tmpdir(), 'ayin-retry-')));
  st.beginRun({ runId: 'r', domains: ['d'], headSha: 'h' });
  st.addQuestion({ id: 'f1', file: 'a.cs', entity: null, category: 'gotchas', text: 'Why does a.cs guard on null there?' });
  st.setQuestionStatus('f1', 'failed', 'answer carried no citation');
  ok(st.questions().find((q) => q.id === 'f1').status === 'failed', 'a failed question stays failed on its own');
  ok(st.pendingQuestions().length === 0,
    'and a normal run will NOT pick it up — which is why recovering it needed its own path');
}

// ── a scoped domain stays in its subtree, and is never empty because of it ──────
//
// A domain name is a CONCEPT; a repository is organised by PLACE. Measured on a real build: "trail
// mini game" derived `MiniGame`, matched a generic popup and a mock-data file, and admitted 26 files
// of which ZERO were the trail — which lives under the Bingo tree. Both readings of the words are
// honest, so no amount of term extraction fixes it. The operator knows the place.
console.log('\nscoped domains');
{
  const src = readFileSync(new URL('../src/indulge/discover.ts', import.meta.url), 'utf-8');
  ok(/if \(!inScope\(file\)\) return false;/.test(src),
    'the scope binds inside write() — so it holds at EVERY depth, not only on seeds');
  ok(/if \(!inScope\(r\)\) continue;/.test(src),
    'an out-of-scope seed is discarded QUIETLY — it is a real file elsewhere, not a hallucination');
  ok(!/inScope\(r\)\) \{ [^}]*hallucinated/.test(src),
    '…and is never counted against explore, which answered the question it was asked');
  ok(/seeding from \$\{scope\} itself/.test(src),
    'a scoped domain that matches nothing by name seeds from the scope rather than producing nothing');
  const idx = readFileSync(new URL('../src/indulge/index.ts', import.meta.url), 'utf-8');
  ok(/const at = spec\.lastIndexOf\('@'\);/.test(idx),
    'name@path scopes ONE domain — different domains need different places');
  ok(/domain = at > 0 \? spec\.slice\(0, at\)\.trim\(\) : spec/.test(idx),
    'the stored domain is the BARE name — the path is a discovery constraint, not vocabulary');
}

// ── a citation is recognised in the shapes models actually write ────────────────
//
// The old pattern demanded `CITE:` at line start and the range at line END, so every ordinary way a
// model decorates a list threw the WHOLE answer away. Measured on a real build: 906 of 1,420 answered
// questions failed as "answer carried no citation" — 64% of the GPU time spent, discarded, on answers
// that were probably fine.
//
// Loosening the PARSE is safe precisely because it changes nothing about what is accepted as TRUE.
console.log('\ncitation shapes');
{
  const R = new URL('..', import.meta.url).pathname;
  const A = await import(join(ROOT, 'dist/indulge/answer.js'));
  const shapes = [
    ['plain',         'CITE: src/log.ts:1-5'],
    ['bold',          '**CITE:** src/log.ts:1-5'],
    ['bulleted',      '- CITE: src/log.ts:1-5'],
    ['single line',   'CITE: src/log.ts:42'],
    ['L-prefixed',    'CITE: src/log.ts:L1-L5'],
    ['trailing text', 'CITE: src/log.ts:1-5 (the header)'],
    // The blended shape: the model writes the citation as a bare JSON key beside `a`, so there is no
    // `cite` array to capture and scanning only the answer text finds nothing.
    ['json key',      '{"a":"answer","CITE: src/log.ts:1-5"}'],
  ];
  for (const [name, txt] of shapes) {
    ok(A.verifyCitations(R, txt).citations.length === 1, `a citation written ${name} is recognised`);
  }
  // The whole point: recognising more shapes must not accept more UNTRUE things.
  const bogus = A.verifyCitations(R, 'CITE: src/does-not-exist-anywhere.ts:1-5');
  ok(bogus.citations.length === 0 && bogus.rejected === 1,
    'a citation to a file that does not exist is still REJECTED — the parse widened, the proof did not');
}

console.log(fails ? `\nindulge check: ${fails} FAILURE(S)\n` : '\nindulge check: ok\n');
process.exit(fails ? 1 : 0);

