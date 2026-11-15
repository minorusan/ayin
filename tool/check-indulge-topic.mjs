#!/usr/bin/env node
/**
 * check-indulge-topic — "indulge on <topic>": the plan is checked against the tree, and the job it
 * becomes resumes itself after the runner dies.
 *
 * `npm run check:indulge-topic` (needs a build). Hermetic: a throwaway HOME (so jobs, plans and trees
 * land nowhere real), a throwaway git repo with a base and a feature branch, and a fake model. No
 * network, no GPU.
 *
 * WHAT IT PINS:
 *   · the base is the branch's NEAREST ancestor, found by count, not assumed to be "main"
 *   · a proposed domain that seeds nothing is DROPPED and reported, never passed on to the build
 *   · a whole-directory domain the branch barely touched is dropped — its changed files already seed
 *     the diff domain
 *   · focus angles are sanitised and never duplicate the tuned base set
 *   · the job for a branch that is not checked out builds in its own sparse worktree, binaries excluded
 *   · a job left `running` with a DEAD pid (the state a power cut leaves) is respawned by
 *     `resumeIndulgeJobs()` and runs to `finished` with nobody involved
 *   · a live runner's lock is obeyed; a second runner exits rather than racing it
 */

import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
if (!process.argv.includes('-p')) process.argv.push('-p');

let fails = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? '  ok  ' : '  FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) fails++;
};

// HOME first: jobs.ts and topic.ts resolve ~/.ayin-cli at import time.
const home = mkdtempSync(join(tmpdir(), 'ayin-topic-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const repo = mkdtempSync(join(tmpdir(), 'ayin-topic-repo-'));
const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=gate', '-c', 'user.email=gate@example.net', ...a], { encoding: 'utf-8' }).trim();
const put = (rel, text) => { mkdirSync(dirname(join(repo, rel)), { recursive: true }); writeFileSync(join(repo, rel), text); };

git('init', '-q', '-b', 'dev');
for (let i = 0; i < 8; i++) put(`src/Events/Event${i}.cs`, `class Event${i} {}\n`);
put('src/Disco/DiscoOffer.cs', 'class DiscoOffer {}\n');
put('assets/logo.png', 'not really a png\n');
git('add', '-A'); git('commit', '-q', '-m', 'base');
git('checkout', '-q', '-b', 'feature/x');
put('src/Disco/DiscoOffer.cs', 'class DiscoOffer { int price; }\n');
put('src/Disco/DiscoView.cs', 'class DiscoView {}\n');
put('src/Events/Event3.cs', 'class Event3 { string liveop; }\n');
git('add', '-A'); git('commit', '-q', '-m', 'feature(x): offer view');
git('commit', '-q', '--allow-empty', '-m', 'feature(x): second');
const featSha = git('rev-parse', 'HEAD');
git('checkout', '-q', 'dev');

const { planTopic, loadPlan } = await import(join(ROOT, 'dist/indulge/topic.js'));
const jobs = await import(join(ROOT, 'dist/indulge/jobs.js'));

console.log('\nthe plan is checked against the tree');
let prompt = '';
const plan = await planTopic({
  repoPath: repo, topic: 'the disco offer', branch: 'feature/x', fetch: false,
  ask: async (p) => {
    prompt = p;
    return 'Sure! ```json\n' + JSON.stringify({
      domains: [
        { name: 'Disco', scope: 'src/Disco', why: 'the feature' },
        { name: 'Events', scope: 'src/Events', why: 'bi' },
        { name: 'Nope', scope: 'src/Nope', why: 'invented' },
        { name: 'GhostSystem', why: 'invented' },
      ],
      focus: ['purchaseFlow', 'bad name!', 'functionality'],
    }) + '\n```';
  },
});
ok(plan.base === 'dev' && plan.ahead === 2, 'the base is the nearest ancestor branch, by commit count', `${plan.base} +${plan.ahead}`);
ok(plan.refSha === featSha, 'the plan is pinned to the branch commit');
ok(plan.changed.length === 3, 'the changed source files are the diff', plan.changed.join(','));
ok(prompt.includes('feature(x): offer view'), 'the model sees the branch\'s commit subjects');
ok(plan.domains.map((d) => d.name).join() === 'Disco', 'only the domain that seeds survives', plan.domains.map((d) => d.name).join());
ok(plan.dropped.some((d) => d.spec.startsWith('Events') && /changed 1/.test(d.reason)), 'a whole directory the branch barely touched is dropped, with the reason');
ok(plan.dropped.some((d) => d.spec.startsWith('Nope')), 'a scope that does not exist is reported');
ok(plan.dropped.some((d) => d.spec === 'GhostSystem'), 'a name that matches no path is dropped');
ok(plan.focus.join() === 'purchaseFlow', 'focus angles are sanitised and never repeat the base set', plan.focus.join());
ok(plan.categories.includes('functionality') && plan.categories.includes('purchaseFlow'), 'categories = base set + focus');
ok(loadPlan(plan.id.slice(0, 15))?.id === plan.id, 'the plan is saved and loads by unique prefix');

console.log('\nthe plan becomes steps');
const steps = jobs.stepsFor(plan);
const build = steps.find((s) => s.kind === 'indulge' && s.label === 'build');
ok(steps[0].kind === 'tree', 'a branch that is not checked out gets its own worktree step');
ok(build && build.argv.includes('--from-diff') && build.argv.includes(plan.baseSha), 'the build seeds from the diff against the base');
ok(build && build.argv.join(' ').includes('"Disco@src/Disco"'), 'the build gets the planned domain@scope');
ok(steps.at(-1).label === 'embed', 'embedding runs after the build');

console.log('\nthe job resumes itself');
// The real build would spend a model; the gate swaps it for a step that exits 0 at once.
const job = jobs.createJob(plan);
job.steps = [steps[0], { kind: 'indulge', label: 'build', argv: ['--help'] }];
job.state = 'running';
job.pid = 2 ** 22 + 12345;                 // a pid that is not running — what a power cut leaves behind
jobs.saveJob(job);
ok(!jobs.isAlive(job.pid), 'precondition: the recorded runner is dead');
const resumed = jobs.resumeIndulgeJobs();
ok(resumed.includes(job.id), 'resumeIndulgeJobs respawns the dead job');
let final = null;
for (let i = 0; i < 120; i++) {
  final = jobs.loadJob(job.id);
  if (final.state === 'finished' || final.state === 'failed') break;
  await new Promise((r) => setTimeout(r, 500));
}
ok(final.state === 'finished', 'the respawned runner finishes every step', `${final.state}${final.lastError ? ` · ${final.lastError}` : ''}`);
const tree = steps[0].tree;
ok(existsSync(join(tree, 'src/Disco/DiscoView.cs')), 'the worktree holds the branch\'s source');
ok(!existsSync(join(tree, 'assets/logo.png')), 'binaries are excluded from the worktree');
ok(git('rev-parse', 'HEAD') === git('rev-parse', 'dev'), 'the operator\'s own checkout was never switched');
ok(jobs.resumeIndulgeJobs().length === 0, 'a finished job is not respawned');

console.log('\none runner per job');
const job2 = jobs.createJob({ ...plan, id: `${plan.id}-2` });
job2.steps = [{ kind: 'indulge', label: 'build', argv: ['--help'] }];
jobs.saveJob(job2);
writeFileSync(join(jobs.JOBS_DIR, `${job2.id}.lock`), String(process.pid));   // a LIVE holder
const code = await jobs.runJob(job2.id);
ok(code === 4, 'a second runner exits while a live one holds the lock', `exit ${code}`);
writeFileSync(join(jobs.JOBS_DIR, `${job2.id}.lock`), String(2 ** 22 + 54321)); // a DEAD holder
const silence = process.stdout.write.bind(process.stdout);
const code2 = await jobs.runJob(job2.id);
ok(code2 === 0 && jobs.loadJob(job2.id).state === 'finished', 'a dead holder\'s lock is adopted', `exit ${code2}`);
void silence; void readFileSync;

console.log(fails ? `\nindulge-topic check: ${fails} FAILED` : '\nindulge-topic check: ok');
process.exit(fails ? 1 : 0);
