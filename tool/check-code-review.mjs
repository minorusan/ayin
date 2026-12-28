#!/usr/bin/env node
/**
 * check-code-review — `/code-review`, with a stand-in `claude` on PATH.
 *
 * `npm run check:codereview` (needs a build first). No model, no network. What it pins:
 *
 *   1. SCOPE. Committed work on a branch is reviewed, not only the dirty tree; a shared branch is
 *      compared with its remote; dotenv files never leave.
 *   2. CONTEXT. The operator's messages, named documents and the nearest rule files reach the reviewer;
 *      ayin's own fixing message does not come back as the operator's words; unread tickets are named.
 *   3. THE REVIEWER CANNOT WRITE, run commands, or load connectors, and is not given the prompt in argv.
 *   4. FAILURES SAY WHY: not installed, not logged in, no change, stopped.
 *   5. THE LOOP. In a real session the findings come back as the next turn's work.
 */
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let fails = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? '  ok  ' : '  FAIL'} ${label}${!cond && extra ? ` — ${extra}` : ''}`);
  if (!cond) fails++;
};

const box = mkdtempSync(join(tmpdir(), 'ayin-review-'));
const home = join(box, 'home');
const bin = join(box, 'bin');
const repo = join(box, 'repo');
for (const d of [home, bin, repo, join(home, '.ayin-cli')]) mkdirSync(d, { recursive: true });
process.env.HOME = home;
for (const k of Object.keys(process.env)) if (/^(JIRA_|AYIN_)/.test(k)) delete process.env[k];
const realPath = process.env.PATH;
process.env.PATH = `${bin}:${realPath}`;
if (!process.argv.includes('-p')) process.argv.push('-p');

const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const put = (path, body) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), body); };

git('init', '-q', '-b', 'dev');
put('CLAUDE.md', 'rule\n'); put('src/shop/BUGBOT.md', 'rule\n'); put('src/other/AGENTS.md', 'rule\n'); put('src/shop/cart.js', 'one\n');
git('add', '.'); git('commit', '-qm', 'start');
execFileSync('git', ['init', '-q', '--bare', join(box, 'remote.git')]);
git('remote', 'add', 'origin', join(box, 'remote.git')); git('push', '-q', 'origin', 'dev');

const { reviewScope, findGuides, writeDiff, commitOf } = await import(join(ROOT, 'dist/codereview/scope.js'));
const { ticketKeys } = await import(join(ROOT, 'dist/codereview/specs.js'));

// ── 1. scope ─────────────────────────────────────────────────────────────────────
ok(reviewScope(repo).files.length === 0, 'an unchanged shared branch has nothing to review');
git('checkout', '-qb', 'feature/coupon');
put('src/shop/cart.js', 'two COMMITTED-MARKER\n'); git('commit', '-qam', 'SHOP-12 coupon'); git('push', '-q', 'origin', 'feature/coupon');
put('src/shop/new.js', 'untracked\n'); put('.env', 'SECRET-MARKER\n'); put('gcp-credentials.json', 'SECRET-MARKER\n'); put('certs/Prod.PEM', 'SECRET-MARKER\n'); put('src/.env.local', 'SECRET-MARKER\n');
const scope = reviewScope(repo);
ok(scope.commits.length === 1 && scope.files.includes('src/shop/cart.js'), 'a commit already pushed to its own branch is still under review');
ok(scope.untracked.length === 1 && scope.untracked[0] === 'src/shop/new.js', 'new files are listed; dotenv, key and credential files are not', scope.untracked.join(' '));
git('add', '-f', '.env'); writeDiff(reviewScope(repo), join(box, 'd.patch'));
const patch = readFileSync(join(box, 'd.patch'), 'utf8');
ok(patch.includes('COMMITTED-MARKER') && !patch.includes('SECRET-MARKER'), 'the diff has the committed work and never a dotenv file, even a tracked one');
git('rm', '-q', '--cached', '.env');
ok(findGuides(scope).join() === 'CLAUDE.md,src/shop/BUGBOT.md', 'rule files: the root and the folders above the change, not a neighbour', findGuides(scope).join());
ok(commitOf(repo, 'dev') !== null && commitOf(repo, 'check') === null && commitOf(repo, '--all') === null, 'a ref is told from a sentence, and an option is never a ref');
ok(ticketKeys(['SHOP-12 in UTF-8 with SHA-256']).join() === 'SHOP-12', 'UTF-8 and SHA-256 are not tickets');

// main moves on, here and not on the remote, and is merged into the branch: its work is not ours to review.
git('stash', '-uq'); git('checkout', '-q', 'dev'); put('theirs.js', 'x\n'); git('add', 'theirs.js'); git('commit', '-qm', 'theirs');
git('checkout', '-q', 'feature/coupon'); git('merge', '-q', '--no-edit', 'dev'); git('stash', 'pop', '-q');
const merged = reviewScope(repo);
ok(merged.files.join() === 'src/shop/cart.js', 'a merged main is not reviewed as this branch\'s work', merged.files.join());
const shallow = join(box, 'shallow');
execFileSync('git', ['clone', '-q', '--depth', '1', '-b', 'feature/coupon', `file://${join(box, 'remote.git')}`, shallow], { stdio: 'ignore' });
execFileSync('git', ['update-ref', '-d', 'refs/remotes/origin/feature/coupon'], { cwd: shallow });
ok(reviewScope(shallow).files.length === 0, 'a shallow clone does not put the whole repository under review');

// ── 2–4. one review, driven directly ─────────────────────────────────────────────
const review = {
  wanted: 'A coupon.', summary: 'Close.', requirements: [{ what: 'opens', state: 'missing', evidence: 'nothing calls it' }, { what: 'saves', state: 'done', evidence: 'cart.js:1' }],
  findings: [{ severity: 'note', file: 'a.js', line: 0, title: 'NOTE-T', failure: 'x', fix: 'y' }, { severity: 'must_fix', file: 'src/shop/cart.js', line: 1, title: 'FINDING-MARKER', failure: 'it throws', fix: 'guard it' }],
  questions: ['Which price?'],
};
const fake = (body) => { writeFileSync(join(bin, 'claude'), `#!${process.execPath}\nconst fs=require('fs');const input=fs.readFileSync(0,'utf8');fs.writeFileSync(${JSON.stringify(join(box, 'call.json'))},JSON.stringify({args:process.argv.slice(2),input}));\n${body}\n`); chmodSync(join(bin, 'claude'), 0o755); };
const answer = `console.log('a notice that is not JSON');for(const e of [{type:'system',subtype:'init',model:'opus-test'},{type:'assistant',message:{content:[{type:'tool_use',name:'Read',input:{file_path:process.cwd()+'/src/shop/cart.js'}}]}},{type:'result',is_error:false,duration_ms:60000,total_cost_usd:0.5,structured_output:${JSON.stringify(review)}}])console.log(JSON.stringify(e));`;
const seenCall = () => JSON.parse(readFileSync(join(box, 'call.json'), 'utf8'));

const { runCodeReview, fixRequest } = await import(join(ROOT, 'dist/codereview/index.js'));
const store = await import(join(ROOT, 'dist/session-store.js'));
const rec = await import(join(ROOT, 'dist/session-record.js'));
store.setSessionId('review-check');
writeFileSync(join(box, 'prd.md'), 'PRD-MARKER\n');
rec.recordPrompt(`FIRST-REQUEST build the coupon, spec in ${join(box, 'prd.md')}`);
rec.recordPrompt(`${fixRequest('some/review.md')}\n\nTYPED-MEANWHILE`);
rec.recordAnswer('AGENT-CLAIM all done');
const said = []; const status = [];
const go = (arg = '', signal = new AbortController().signal) => runCodeReview(repo, arg, { signal, onStatus: (s) => status.push(s), say: (s) => said.push(s) });

fake(answer);
const r = await go('SHOP-99 mind the price');
const { args, input } = seenCall();
const flag = (n) => args[args.indexOf(n) + 1];
ok(flag('--tools') === 'Read,Grep,Glob' && args.includes('--restricted') && args.includes('--strict-mcp-config') && flag('--permission-mode') === 'dontAsk', 'the reviewer can only read, and loads no connectors');
ok(flag('--model') === 'opus' && !args.some((a) => a.includes('FIRST-REQUEST')), 'it runs on opus, and the prompt goes through stdin');
ok(['FIRST-REQUEST', 'TYPED-MEANWHILE', 'AGENT-CLAIM', 'mind the price', 'src/shop/BUGBOT.md', 'src/shop/new.js', 'doc-1-prd.md'].every((m) => input.includes(m)), 'messages, report, note, rules, new files and the document all reach it');
ok(!input.includes('Work through the code review above'), "ayin's own fixing message is not shown as the operator's");
ok(!/\{\{[A-Z_]+\}\}/.test(input), 'no placeholder is left in the prompt');
ok(/SHOP-99[^\n]*SHOP-12[^\n]*jira-auth/.test(input) && r.report.includes('**Not read:**') && said[0].includes('Could not read'), 'tickets nobody could read are named to the reviewer and to the operator');
const dir = join(repo, dirname(r.path));
ok(readFileSync(join(dir, readdirSync(dir).find((f) => f.startsWith('doc-1'))), 'utf8') === 'PRD-MARKER\n' && existsSync(join(dir, 'review.json')), 'the document and the review are saved together');
ok(git('status', '--short').indexOf('.ayin') < 0, 'and git does not see them');
ok(r.toFix === 2 && r.report.indexOf('FINDING-MARKER') < r.report.indexOf('NOTE-T') && r.report.includes('src/shop/cart.js:1') && r.report.includes('Which price?'), 'must-fix comes before notes, with its place in the code; notes are not counted as work');
ok(status.includes('Claude is reading src/shop/cart.js'), 'the operator sees what it is reading', status.join(' | '));

const failure = (p) => p.then(() => 'no error', (e) => e.message);
fake(`console.log(JSON.stringify({type:'result',is_error:true,result:'Not logged in'}));process.exit(1)`);
ok((await failure(go())).includes('Not logged in'), 'a login problem is reported in its own words');
fake('setInterval(()=>{},1000)');
const ctl = new AbortController(); setTimeout(() => ctl.abort(), 1200);
ok(await failure(go('', ctl.signal)) === 'stopped', 'Esc stops the reviewer');
const gitOnly = join(box, 'git-only'); mkdirSync(gitOnly);
symlinkSync(execFileSync('sh', ['-c', 'command -v git']).toString().trim(), join(gitOnly, 'git'));
process.env.PATH = gitOnly;
ok((await failure(go())).includes('not installed'), 'a machine without Claude Code is told so');
process.env.PATH = `${bin}:${realPath}`;
ok((await failure(runCodeReview(box, '', { signal: new AbortController().signal, onStatus() {}, say() {} }))).includes('not a git repository'), 'outside a repository it says so');

// ── 5. the whole loop, in a session ──────────────────────────────────────────────
fake(answer);
const turns = [];
const server = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/api/status') return res.end(JSON.stringify({ ok: true, model: 'qwen3.8:27b-text' }));
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const { messages = [] } = JSON.parse(body || '{}');
    const all = messages.map((m) => String(m.content ?? '')).join('\n');
    if (all.includes('Work through the code review above') && String(messages.at(-1)?.content ?? '').includes('<session-context>')) turns.push(all);
    res.end(JSON.stringify({ content: '<function=finish>\n<parameter=summary>FIXED-REPORT: guarded it.</parameter>\n</function>' }));
  });
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const cli = [join(ROOT, 'dist', 'index.js')];
const env = { ...process.env, AYIN_MODEL_URL: `http://127.0.0.1:${server.address().port}`, AYIN_LLM_PROVIDER: 'direct' };
const session = spawn(process.execPath, [...cli, '--remote'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; session.stdout.on('data', (d) => { log += d; }); session.stderr.on('data', (d) => { log += d; });
const until = async (test, ms) => { for (const end = Date.now() + ms; !test() && Date.now() < end;) await new Promise((d) => setTimeout(d, 200)); };
await until(() => /Session: \S+/.test(log), 20_000);
const id = /Session: ([\w-]+)/.exec(log)?.[1] ?? '';
const reply = await new Promise((done) => {
  const c = spawn(process.execPath, [...cli, 'session', 'send', id, '/code-review', '--all'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let o = ''; c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { o += d; });
  const t = setTimeout(() => c.kill(), 40_000); c.on('close', () => { clearTimeout(t); done(o); });
});
if (process.env.DEBUG_REVIEW) console.error(reply);
// This stand-in endpoint reports no window, so ayin assumes the smallest and may drop the review itself.
const saved = /saved in (\S+review\.md)/.exec(turns[0] ?? '')?.[1];
ok(saved !== undefined && readFileSync(join(repo, saved), 'utf8').includes('FINDING-MARKER'), 'the fixing turn names the file that holds the whole review', `${reply.slice(-400)} ${log.slice(-400)}`);
const { recordSlashTurn } = await import(join(ROOT, 'dist/agent/window.js'));
const { conversationWindow } = await import(join(ROOT, 'dist/agent/state.js'));
const { REVIEW_WINDOW_CHARS } = await import(join(ROOT, 'dist/codereview/index.js'));
recordSlashTurn('/code-review', `${'x'.repeat(15_000)}MIDDLE-FINDING${'y'.repeat(15_000)}`, REVIEW_WINDOW_CHARS);
ok(conversationWindow.at(-1).content.includes('MIDDLE-FINDING'), 'and a long review enters the conversation whole');
ok(/FINDING-MARKER/.test(reply) && /FIXED-REPORT/.test(reply), 'the operator sees the review and then what ayin did about it', reply.slice(-600));
session.kill('SIGTERM'); server.close();
setTimeout(() => { rmSync(box, { recursive: true, force: true }); console.log(fails ? `\ncode review check: ${fails} FAILED` : '\ncode review check: ok'); process.exit(fails ? 1 : 0); }, 500);
