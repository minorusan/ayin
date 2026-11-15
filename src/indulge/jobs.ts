/**
 * indulge/jobs.ts — a topic build as a JOB: persisted, detached, and resumed without a human.
 *
 * A corpus build runs for hours. Started from a chat it must outlive the chat, and started at all it
 * must outlive a power cut — so it is never a child of the session that asked for it. The job is a
 * JSON file under `~/.ayin-cli/indulge/jobs/`, and the work is a separate detached process
 * (`ayin indulge --job <id>`) that reads that file, does the next unfinished step, and writes the file
 * back after every step.
 *
 * WHAT MAKES IT RESUME. Every `ayin` start — the TUI, `ayin watch`'s poll loop, `ayin indulge --jobs`,
 * `ayin indulge --resume` (for an `@reboot` cron line) — calls `resumeIndulgeJobs()`, which finds jobs
 * whose state says `running` but whose pid is dead (the normal state after a power cut), or `queued`
 * and due, and respawns their runner. The steps themselves are idempotent: `indulge` resumes from its
 * own append-only store, the tree step checks out by identity, embed skips what has a vector. So a
 * respawn costs at most the question that was in flight.
 *
 * PERSIST BEFORE ACTING, like sentinaile: a step's index only advances after the step succeeded, and
 * the attempt counter moves before the spawn, so a crash loop is bounded rather than eternal.
 */

import { spawn } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import type { TopicPlan } from './topic.js';
// domain specs inlined: importing topic.js would wire the tool runtime at TUI boot, for a resume check.
const domainSpecs = (plan: TopicPlan): string[] => plan.domains.map((d) => (d.scope ? `${d.name}@${d.scope}` : d.name));

export const JOBS_DIR = join(homedir(), '.ayin-cli', 'indulge', 'jobs');
const TREES_DIR = join(homedir(), '.ayin-cli', 'indulge', 'trees');

/** A step that failed this many times stops the job — a broken build must not retry forever. */
const MAX_ATTEMPTS = 5;
/** Backoff per attempt. `indulge` exits 3 when another run holds the corpus: wait, not fail. */
const BACKOFF_MS = 10 * 60_000;

export type JobState = 'queued' | 'running' | 'finished' | 'failed' | 'stopped';

export type JobStep =
  | { kind: 'tree'; root: string; tree: string; sha: string }
  | { kind: 'indulge'; label: string; argv: string[] };

export interface IndulgeJob {
  id: string;
  createdAt: string;
  updatedAt: string;
  state: JobState;
  pid?: number;
  attempts: number;
  nextAttemptAt?: string;
  lastError?: string;
  plan: TopicPlan;
  steps: JobStep[];
  /** Index of the first step NOT yet done. */
  stepIndex: number;
  log: string;
}

const jobFile = (id: string): string => join(JOBS_DIR, `${id}.json`);
const lockFile = (id: string): string => join(JOBS_DIR, `${id}.lock`);

/**
 * One runner per job. Two `ayin` processes starting at the same moment both see a dead runner and both
 * respawn it; the loser of this `wx` create exits. A lock whose pid is dead is ADOPTED — after a power
 * cut that is the normal state, and obeying it would wedge the job forever.
 */
function acquireLock(id: string): boolean {
  mkdirSync(JOBS_DIR, { recursive: true });
  for (let i = 0; i < 2; i++) {
    try { const fd = openSync(lockFile(id), 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd); return true; } catch { /* exists */ }
    const holder = parseInt((() => { try { return readFileSync(lockFile(id), 'utf-8'); } catch { return ''; } })(), 10);
    if (isAlive(holder)) return false;
    try { unlinkSync(lockFile(id)); } catch { /* raced with another adopter — the next wx decides */ }
  }
  return false;
}
function releaseLock(id: string): void { try { unlinkSync(lockFile(id)); } catch { /* already gone */ } }

export function saveJob(job: IndulgeJob): void {
  mkdirSync(JOBS_DIR, { recursive: true });
  job.updatedAt = new Date().toISOString();
  const p = jobFile(job.id);
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(job, null, 2)}\n`, 'utf-8');
  renameSync(tmp, p);                    // atomic: a power cut leaves the old file or the new one
}

export function loadJob(id: string): IndulgeJob | null {
  try { return JSON.parse(readFileSync(jobFile(id), 'utf-8')) as IndulgeJob; } catch { return null; }
}

export function listJobs(): IndulgeJob[] {
  if (!existsSync(JOBS_DIR)) return [];
  return readdirSync(JOBS_DIR).filter((f) => f.endsWith('.json'))
    .map((f) => loadJob(f.slice(0, -5))).filter((j): j is IndulgeJob => j !== null)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** `kill(pid, 0)` — a pid file that outlived its process is the normal state after a power cut. */
export function isAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * Where a branch that is not checked out gets built.
 *
 * Its own detached worktree under `~/.ayin-cli`, never a checkout of the operator's tree: switching
 * someone's working copy to build a corpus would be the most expensive "helpful" thing ayin could do.
 * The corpus is keyed by the repo's remote identity, so chunks built here serve every clone.
 */
function treeFor(plan: TopicPlan): string {
  const branch = (plan.branch ?? 'head').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60);
  return join(TREES_DIR, plan.repoKey, branch);
}

/** The steps a plan becomes. Pure, so the gate can assert the argv without spawning anything. */
export function stepsFor(plan: TopicPlan, caps: { maxDepth?: number; maxFiles?: number; embed?: boolean } = {}): JobStep[] {
  const steps: JobStep[] = [];
  let repo = plan.repoPath;
  const head = (() => {
    try { return execFileSync('git', ['-C', plan.repoPath, 'rev-parse', 'HEAD'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
  })();
  if (plan.branch && head !== plan.refSha) {
    repo = treeFor(plan);
    steps.push({ kind: 'tree', root: plan.repoPath, tree: repo, sha: plan.refSha });
  }
  const argv = ['--repoPath', repo,
    '--depth', String(caps.maxDepth ?? 2), '--max-files', String(caps.maxFiles ?? 60),
    '--categories', JSON.stringify(plan.categories)];
  const specs = domainSpecs(plan);
  if (specs.length) argv.push('--domains', JSON.stringify(specs));
  if (plan.baseSha && plan.changed.length) argv.push('--from-diff', plan.baseSha);
  steps.push({ kind: 'indulge', label: 'build', argv });
  if (caps.embed !== false) steps.push({ kind: 'indulge', label: 'embed', argv: ['--repoPath', repo, '--embed'] });
  return steps;
}

export function createJob(plan: TopicPlan, caps: Parameters<typeof stepsFor>[1] = {}): IndulgeJob {
  const job: IndulgeJob = {
    id: plan.id, createdAt: new Date().toISOString(), updatedAt: '', state: 'queued', attempts: 0,
    plan, steps: stepsFor(plan, caps), stepIndex: 0,
    log: join(JOBS_DIR, `${plan.id}.log`),
  };
  saveJob(job);
  return job;
}

/** ayin's own entry point: …/dist/indulge/jobs.js → …/dist/index.js */
function ayinEntry(): string {
  return join(dirname(dirname(fileURLToPath(import.meta.url))), 'index.js');
}

/** Start the job's runner as a detached process that outlives whoever called this. */
export function spawnRunner(job: IndulgeJob): number | undefined {
  mkdirSync(JOBS_DIR, { recursive: true });
  const fd = openSync(job.log, 'a');
  try {
    const child = spawn(process.execPath, [ayinEntry(), 'indulge', '--job', job.id], {
      detached: true, stdio: ['ignore', fd, fd], cwd: job.plan.repoPath, env: process.env,
    });
    // An unhandled 'error' (the repo dir was deleted, so the cwd is gone) THROWS — and this runs at TUI
    // boot. A job that cannot start is retried next time; it must never take ayin down with it.
    child.on('error', () => {});
    child.unref();
    return child.pid;
  } finally { closeSync(fd); }
}

/**
 * Respawn every job that should be running and is not. Cheap — one small directory read — so it is
 * safe to call on every `ayin` start and every daemon tick. Never throws: a resume problem must not
 * stop the TUI from starting.
 */
export function resumeIndulgeJobs(now = Date.now()): string[] {
  const resumed: string[] = [];
  try {
    for (const job of listJobs()) {
      const dead = job.state === 'running' && !isAlive(job.pid);
      const due = job.state === 'queued' && (!job.nextAttemptAt || Date.parse(job.nextAttemptAt) <= now) && !isAlive(job.pid);
      if (!dead && !due) continue;
      if (!existsSync(job.plan.repoPath)) {
        job.state = 'failed'; job.pid = undefined; job.lastError = `repository ${job.plan.repoPath} no longer exists`;
        saveJob(job);
        continue;
      }
      spawnRunner(job);
      resumed.push(job.id);
    }
  } catch { /* the jobs dir is unreadable — the next start tries again */ }
  return resumed;
}

/** Bring the branch's tree to `sha`, creating it on first use. Sparse: source and text assets only. */
function prepareTree(step: Extract<JobStep, { kind: 'tree' }>, say: (s: string) => void): void {
  const run = (cwd: string, args: string[]): void => {
    execFileSync('git', ['-C', cwd, ...args], {
      stdio: ['ignore', 'inherit', 'inherit'], timeout: 6 * 3600_000,
      // LFS objects are binaries the corpus cannot read; downloading them would cost the most and buy nothing.
      env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1', GIT_TERMINAL_PROMPT: '0' },
    });
  };
  if (!existsSync(join(step.tree, '.git'))) {
    say(`creating a sparse worktree for ${step.sha.slice(0, 10)} at ${step.tree}`);
    mkdirSync(dirname(step.tree), { recursive: true });
    run(step.root, ['worktree', 'add', '--detach', '--no-checkout', step.tree, step.sha]);
    run(step.tree, ['sparse-checkout', 'set', '--no-cone', ...SPARSE_PATTERNS]);
  }
  say(`checking out ${step.sha.slice(0, 10)} (binaries excluded — a blobless clone downloads what it reads)`);
  run(step.tree, ['checkout', '--detach', '--force', step.sha]);
}

/** Everything, minus the binary asset types no corpus question can be answered from. */
const BINARY_EXT = ['png', 'jpg', 'jpeg', 'psd', 'psb', 'tga', 'tif', 'tiff', 'exr', 'hdr', 'gif', 'bmp', 'webp',
  'fbx', 'obj', 'blend', 'max', 'wav', 'mp3', 'ogg', 'aif', 'aiff', 'flac', 'mp4', 'mov', 'webm', 'ttf', 'otf',
  'dll', 'so', 'a', 'aar', 'jar', 'bundle', 'zip', 'gz', 'unitypackage', 'bytes', 'apk', 'ipa', 'pdf'];
const SPARSE_PATTERNS = ['/*', ...BINARY_EXT.flatMap((e) => [`!*.${e}`, `!*.${e.toUpperCase()}`])];

/** One `ayin indulge` child; its output is ours (and so the job log's). Resolves with the exit code. */
function runIndulgeChild(argv: string[], onChild: (stop: () => void) => void): Promise<number> {
  return new Promise((res) => {
    const child = spawn(process.execPath, [ayinEntry(), 'indulge', ...argv], { stdio: ['ignore', 'inherit', 'inherit'] });
    onChild(() => child.kill('SIGINT'));
    child.on('error', () => res(1));
    child.on('exit', (code) => res(code ?? 1));
  });
}

/**
 * The runner: `ayin indulge --job <id>`. Does the remaining steps in order, persisting after each.
 * Exit codes: 0 finished · 1 failed · 3 deferred (queued for a later attempt) · 4 already running.
 */
export async function runJob(id: string): Promise<number> {
  const out = (s: string): void => { process.stdout.write(`[${new Date().toISOString().slice(0, 19)}] ${s}\n`); };
  let job = loadJob(id);
  if (!job) { out(`no indulge job ${id}`); return 1; }
  if (job.state === 'finished' || job.state === 'stopped' || job.state === 'failed') { out(`job ${id} is ${job.state} — nothing to do`); return 0; }
  if (!acquireLock(id)) { out(`job ${id} is already being run by another process`); return 4; }
  try { return await runLocked(id, job, out); } finally { releaseLock(id); }
}

async function runLocked(id: string, initial: IndulgeJob, out: (s: string) => void): Promise<number> {
  let job = initial;

  job.state = 'running'; job.pid = process.pid; job.nextAttemptAt = undefined;
  saveJob(job);
  out(`job ${id} — ${job.plan.topic} · step ${job.stepIndex + 1}/${job.steps.length}`);

  let stopping = false;
  let stopChild: (() => void) | null = null;
  const onSignal = (): void => {
    if (stopping) process.exit(130);
    stopping = true; out('stop requested — finishing the record in flight');
    stopChild?.();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const defer = (why: string, failed: boolean): number => {
    job = loadJob(id) ?? job!;
    job.pid = undefined;
    job.lastError = why;
    if (failed) job.attempts += 1;
    if (job.attempts >= MAX_ATTEMPTS) {
      job.state = 'failed';
      out(`job ${id} FAILED after ${job.attempts} attempt(s): ${why}`);
      saveJob(job);
      return 1;
    }
    job.state = 'queued';
    job.nextAttemptAt = new Date(Date.now() + BACKOFF_MS * Math.max(1, job.attempts)).toISOString();
    out(`job ${id} deferred until ${job.nextAttemptAt}: ${why}`);
    saveJob(job);
    return 3;
  };

  while (job.stepIndex < job.steps.length) {
    if (stopping) break;
    const step = job.steps[job.stepIndex];
    try {
      if (step.kind === 'tree') {
        prepareTree(step, out);
      } else {
        out(`ayin indulge ${step.argv.join(' ')}`);
        const code = await runIndulgeChild(step.argv, (s) => { stopChild = s; });
        stopChild = null;
        if (stopping) break;
        if (code === 3) return defer(`${step.label}: the corpus is locked by another indulge run`, false);
        if (code !== 0) return defer(`${step.label}: ayin indulge exited ${code}`, true);
      }
    } catch (e) {
      return defer(`${step.kind}: ${e instanceof Error ? e.message : String(e)}`, true);
    }
    job.stepIndex += 1;
    job.attempts = 0;
    saveJob(job);
  }

  job = loadJob(id) ?? job;
  job.pid = undefined;
  job.state = stopping ? 'stopped' : 'finished';
  saveJob(job);
  out(`job ${id} ${job.state}`);
  return 0;
}

/** Ask a running job to stop. It finishes the record in flight and is marked `stopped`. */
export function stopJob(id: string): string {
  const job = loadJob(id);
  if (!job) return `no indulge job ${id}`;
  if (job.state === 'running' && isAlive(job.pid)) { process.kill(job.pid!, 'SIGTERM'); return `asked job ${id} (pid ${job.pid}) to stop`; }
  job.state = 'stopped'; job.pid = undefined; saveJob(job);
  return `job ${id} marked stopped`;
}

/** One line per job, newest last — for `--jobs` and the tool. */
export function renderJobs(jobs: IndulgeJob[]): string {
  if (!jobs.length) return 'no indulge jobs';
  return jobs.map((j) => {
    const step = j.steps[Math.min(j.stepIndex, j.steps.length - 1)];
    const where = j.state === 'finished' ? 'all steps done'
      : `step ${j.stepIndex + 1}/${j.steps.length} (${step.kind === 'tree' ? 'worktree' : step.label})`;
    const alive = j.state === 'running' ? (isAlive(j.pid) ? ` · pid ${j.pid}` : ' · runner DEAD — resumes on next ayin start') : '';
    return `${j.id}  ${j.state}  ${where}${alive}${j.nextAttemptAt && j.state === 'queued' ? ` · next try ${j.nextAttemptAt}` : ''}`
      + `${j.lastError && j.state !== 'finished' ? `\n    last error: ${j.lastError}` : ''}\n    log ${j.log}`;
  }).join('\n');
}

