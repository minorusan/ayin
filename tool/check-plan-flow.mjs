#!/usr/bin/env node
/**
 * check-plan-flow — a two-phase plan worked end to end through the REAL loop: parent, workers, reviewers.
 *
 * `npm run check:planflow` (needs a build first). A scripted model on loopback speaks the plain HTTP
 * contract; ayin runs headless in a throwaway git repo and home. What this pins:
 *
 *   1. Checks that only look for words are dropped before anything has to pass them.
 *   2. Phase 2 is re-drafted from phase 1's report, the documents it wrote, and its own first draft.
 *   3. A worker can say a check is wrong; the code review is shown the command and the reason.
 *   4. Where nothing can run, the reviewer is told so, and so is the parent.
 *   5. The whole feature is reviewed at the parent's finish(). A rejection holds it; when the rounds are
 *      spent, the findings reach the operator.
 */
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let fails = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? '  ok  ' : '  FAIL'} ${label}${!cond && extra ? ` — ${extra}` : ''}`);
  if (!cond) fails++;
};
const call = (name, params) => `<function=${name}>\n${Object.entries(params).map(([k, v]) => `<parameter=${k}>${v}</parameter>`).join('\n')}\n</function>`;
const REQUEST = 'Add a coupon popup to the shop: first write down how popups are registered here, then build the coupon popup and register it.';

/** `endings`: what the whole-feature reviewer answers, in order. */
async function run(endings) {
  const repo = mkdtempSync(join(tmpdir(), 'ayin-flow-'));
  const home = mkdtempSync(join(tmpdir(), 'ayin-flow-home-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  writeFileSync(join(repo, 'README.md'), '# shop\n');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'shop.txt'), 'register(gift)\n');
  execFileSync('git', ['add', 'README.md', 'src/shop.txt'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'shop'], { cwd: repo });
  mkdirSync(join(home, '.ayin-cli'), { recursive: true });

  const seen = { drafts: [], phaseReviews: [], wholeReviews: [], parent: [], workers: [] };
  const plansDir = join(repo, '.ayin', 'plans');
  const phaseFile = (n) => join(plansDir, readdirSync(plansDir).find((f) => new RegExp(`-${n}-.*\\.md$`).test(f)));
  const step = (o) => ({ id: 1, title: 'do it', files: ['docs/notes.md'], action: 'write it', verify: 'read the file and see it', verifyCmd: '', dependsOn: [], ...o });

  const answer = (all, main, tools) => {
    if (all.includes('Decide what KIND of request')) return JSON.stringify({ kind: 'build', complex: true, features: ['notes', 'popup'], apis: [], projectDir: '', reason: 'two' });
    if (all.includes('Break the request below into PHASES')) {
      return JSON.stringify({ phases: [
        { id: 1, title: 'write down the pattern', goal: 'the notes say how popups are registered', deliverables: [], dependsOn: [] },
        { id: 2, title: 'build the coupon popup', goal: 'the coupon popup opens', deliverables: [], dependsOn: [1] }] });
    }
    if (all.includes('Turn the request below into an ACTIONABLE plan')) {
      seen.drafts.push(all);
      if (all.includes('ONE PHASE OF THE JOB — phase 1,')) {
        return JSON.stringify({ steps: [step({ verifyCmd: "test -f docs/notes.md && grep -q 'popup' docs/notes.md" })], confirm: ["grep -q 'register' docs/notes.md"], cannotRun: 'There is no compiler for this project here.', gaps: [] });
      }
      const again = all.includes('found and built');
      return JSON.stringify({ steps: [step({ files: ['src/coupon.txt'], title: again ? 'SECOND DRAFT with the binding' : 'FIRST DRAFT', verifyCmd: 'node -e "process.exit(3)"' })], confirm: ['node -e "process.exit(0)"'], cannotRun: '', gaps: [] });
    }
    if (!main) return 'ok';
    if (all.includes('AS A WHOLE')) {
      seen.wholeReviews.push(all);
      return call('finish', { summary: endings[Math.min(seen.wholeReviews.length, endings.length) - 1] });
    }
    if (all.includes('You are reviewing one phase')) {
      seen.phaseReviews.push(all);
      return call('finish', { summary: 'read it\nVERDICT: APPROVE' });
    }
    if (all.includes('WORK-PHASE-1') && !all.includes('<plan-progress>') && !all.includes('YOU ARE THE ARBITRATION LEVEL')) {
      seen.workers.push(all);
      if (!tools) return call('write_file', { path: 'docs/notes.md', content: 'DOC-MARKER: a popup needs register() and a binding\n' });
      return call('finish', { summary: 'REPORT-MARKER: popups need a binding too.' });
    }
    if (all.includes('WORK-PHASE-2') && !all.includes('<plan-progress>') && !all.includes('YOU ARE THE ARBITRATION LEVEL')) {
      seen.workers.push(all);
      if (!tools) return call('write_file', { path: 'src/coupon.txt', content: 'coupon\n' });
      return call('finish', { summary: 'Built the coupon popup.', ...(all.includes('confirm commands and one failed') ? { wrong_check: 'REASON-MARKER: it exits 3 whatever the code is' } : {}) });
    }
    seen.parent.push(all);
    if (!all.includes('Phase 1 is done')) return call('subagent', { task: 'WORK-PHASE-1 write the notes', plan: phaseFile(1) });
    if (!all.includes('Phase 2 is done')) return call('subagent', { task: 'WORK-PHASE-2 build the popup', plan: phaseFile(2) });
    return call('finish', { summary: 'PARENT-REPORT: the coupon popup is built.' });
  };

  const server = createServer((req, res) => {
    if (req.url === '/api/status') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ ok: true, model: 'qwen3.8:27b-text' })); }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { messages = [] } = JSON.parse(body || '{}');
      const all = messages.map((m) => (typeof m.content === 'string' ? m.content : '') + JSON.stringify(m.tool_calls ?? '')).join('\n');
      const main = String(messages.at(-1)?.content ?? '').includes('<session-context>');
      const tools = all.includes('<tool_response>') || messages.some((m) => m.role === 'tool');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ content: answer(all, main, tools) }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AYIN_|OPENAI_|LLM_)/.test(k)));
  const child = spawn(process.execPath, [join(ROOT, 'dist', 'index.js'), '-p', REQUEST], {
    cwd: repo, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...base, HOME: home, AYIN_MODEL_URL: `http://127.0.0.1:${server.address().port}`, AYIN_LLM_PROVIDER: 'direct', AYIN_MAX_ROUNDS: '30', AYIN_PLAN: '1' },
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const code = await new Promise((r) => {
    const t = setTimeout(() => { child.kill('SIGTERM'); r('timeout'); }, 100_000);
    child.on('exit', (c) => { clearTimeout(t); r(c); });
  });
  server.close();
  if (process.env.DEBUG_FLOW) console.error(out);
  const specs = existsSync(plansDir) ? [1, 2].map((n) => { try { return JSON.parse(readFileSync(phaseFile(n).replace(/\.md$/, '.confirm.json'), 'utf8')); } catch { return null; } }) : [];
  const second = specs.length ? readFileSync(phaseFile(2), 'utf8') : '';
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  return { seen, code, out, specs, second };
}

const HOLE = 'src/shop.txt:1 — HOLE-MARKER coupon is never registered\nVERDICT: REJECT';
const [fixed, open] = await Promise.all([run([HOLE, 'all reachable\nVERDICT: APPROVE']), run([HOLE])]);

console.log('\na plan whose hole is found and then closed');
{
  const { seen, code, out, specs, second } = fixed;
  ok(code === 0, 'the run ends by itself', `exit ${code}\n${out.slice(-1500)}`);
  ok(specs[0]?.commands.length === 0 && /no compiler/.test(specs[0]?.cannotRun ?? ''), 'word searches are gone from phase 1, and the spec says why nothing runs', JSON.stringify(specs[0]));
  ok(/NOT COMPILED OR RUN: There is no compiler/.test(seen.phaseReviews[0] ?? ''), 'its reviewer is told that nothing was compiled');
  ok(seen.parent.some((p) => /NOT compiled or run: There is no compiler/.test(p)), '  → and so is the parent');
  ok(seen.drafts.length === 3, 'phase 2 is drafted again once phase 1 is done, and nothing else is', String(seen.drafts.length));
  const last = seen.drafts.at(-1) ?? '';
  ok(last.includes('REPORT-MARKER') && last.includes('DOC-MARKER') && last.includes('FIRST DRAFT'), '  → from its report, the document it wrote and the first draft');
  ok(second.includes('SECOND DRAFT') && second.includes('RE-DRAFTED after phase 1'), '  → and the file on disk is the new one');
  const disputed = seen.phaseReviews.find((r) => r.includes('REASON-MARKER')) ?? '';
  ok(/THE AUTHOR SAYS THIS CHECK IS WRONG: `node -e "process\.exit\(3\)"`/.test(disputed), 'a disputed check reaches the code review with its command and reason');
  ok(seen.parent.some((p) => /The review agreed that these checks were wrong/.test(p)), '  → and the parent hears that the review agreed');
  ok(seen.wholeReviews.length === 2, 'the whole feature is reviewed again after a rejection', String(seen.wholeReviews.length));
  ok((seen.wholeReviews[0] ?? '').includes('PARENT-REPORT') && /src\/coupon\.txt/.test(seen.wholeReviews[0] ?? ''), '  → its reviewer sees the report and the files of every phase');
  ok(seen.parent.some((p) => p.includes('HOLE-MARKER')), '  → and the parent gets the findings');
  ok(!/Still open, from the last review/.test(out), '  → an approved feature ends without them');
}
console.log('\na plan whose hole stays open');
{
  const { seen, code, out } = open;
  ok(code === 0 && seen.wholeReviews.length === 2, 'the review rounds are bounded', `exit ${code}, ${seen.wholeReviews.length} review(s)`);
  ok(/Still open, from the last review of the whole feature/.test(out) && out.includes('HOLE-MARKER'), 'and the operator is told what is still open');
}
console.log(fails ? `\nplan flow check: ${fails} FAILED` : '\nplan flow check: all passed');
process.exit(fails ? 1 : 0);
