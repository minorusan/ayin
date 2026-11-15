/**
 * indulge/topic.ts — "indulge on <topic>": the operator names a SUBJECT, ayin works out the domains.
 *
 * Writing domain phrases by hand is the step every good corpus so far depended on and every bad one got
 * wrong: "flutter chat ui" matched nothing, "chat@client/lib" matched five files. The difference is
 * knowing how the tree is laid out — which is exactly what a model with a directory listing can do and
 * a person typing from memory cannot. So a topic (plus, optionally, the branch the work lives on)
 * becomes a PLAN: `domain@scope` phrases and the focus angles worth asking about.
 *
 * The model proposes; the tree disposes. Every proposed domain is checked against the real file list of
 * the ref being indulged (`git ls-tree`, so a branch that is not checked out can be planned) with the
 * same matcher discovery seeds from. A domain that would seed nothing is DROPPED and reported, never
 * passed on to cost a night discovering nothing. A branch contributes its diff as seeds directly — the
 * diff cannot hallucinate.
 *
 * Planning is ONE model call. It is the only GPU this module spends; the build is a job (`jobs.ts`).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { languageFor } from '../entangle/index.js';
import { toolLlm, toolPrompts } from '../tools/runtime.js';
import { ensureToolRuntime } from '../tool-wiring.js';
import { isTestFile, rankByPathWords } from './discover.js';
import { repoKey } from './store.js';
import { isUnderVendorRoot, knownVendorRoots, type VendorCandidate } from './vendor.js';

ensureToolRuntime();

/** At most this many domains per plan. Each one is a discovery walk and a share of the night. */
const MAX_DOMAINS = 6;
/** Focus angles the model may add on top of the tuned base set. Each one multiplies questions. */
const MAX_FOCUS = 3;
/** The tuned angles every topic build asks. Focus angles are added to these, never replace them. */
const BASE_CATEGORIES = ['functionality', 'connections', 'gotchas'];
const CATEGORY_RE = /^[A-Za-z][A-Za-z0-9_-]{1,39}$/;
/** A domain that is a whole directory survives a branch plan only if the branch changed this share of it. */
const WHOLE_DIR_SHARE = 0.25;

export const PLANS_DIR = join(homedir(), '.ayin-cli', 'indulge', 'plans');

export interface PlannedDomain {
  name: string;
  /** Repo-relative directory the domain is confined to; empty = unscoped. */
  scope: string;
  why: string;
  /** Files the path matcher seeds from at plan time — the proof the domain exists. */
  seeds: number;
  sample: string[];
}

export interface TopicPlan {
  id: string;
  createdAt: string;
  topic: string;
  /** The repository root the operator asked from. */
  repoPath: string;
  repoKey: string;
  branch?: string;
  /** The commit being indulged. With no branch, the checkout's HEAD. */
  refSha: string;
  base?: string;
  baseSha?: string;
  /** Commits on the branch that are not on base. */
  ahead?: number;
  /** Changed source files (base...ref) — they become the diff domain's seeds. */
  changed: string[];
  domains: PlannedDomain[];
  dropped: Array<{ spec: string; reason: string }>;
  focus: string[];
  categories: string[];
}

function git(cwd: string, args: string[], timeout = 30_000, maxBuffer = 64 * 1024 * 1024): string | null {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout, maxBuffer,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  } catch { return null; }
}

/** `<topic>` → `disco-payment-flow`, for file names only. */
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'topic';

/**
 * Resolve the branch to a commit, FETCHING first so the plan is about what the remote has now.
 *
 * A failed fetch (offline, auth) falls back to whatever the clone already holds and says so — a stale
 * plan announced is usable; a refusal to plan because wifi blinked is not.
 */
function resolveBranch(root: string, branch: string, fetch: boolean, say: (s: string) => void): string {
  if (fetch) {
    say(`fetching ${branch} from origin`);
    const ok = git(root, ['fetch', '--quiet', 'origin', branch], 300_000);
    if (ok !== null) {
      const sha = git(root, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
      if (sha) return sha;
    } else {
      say(`fetch failed — planning against the clone's existing copy of ${branch}`);
    }
  }
  for (const cand of [branch, `origin/${branch}`, `refs/remotes/origin/${branch}`]) {
    const sha = git(root, ['rev-parse', '--verify', '--quiet', `${cand}^{commit}`]);
    if (sha) return sha;
  }
  throw new Error(`branch "${branch}" is neither in this clone nor fetchable from origin`
    + ' — check the name with `git ls-remote --heads origin`');
}

/**
 * The base a branch is measured against: the candidate it is FEWEST commits ahead of.
 *
 * Asking for "main" is wrong as often as right — measured on a game repo, the feature branch was 10
 * commits ahead of `dev` and shared no history at all with `main`. The nearest ancestor branch is the
 * one the work forked from, and the count is a fact, so it decides.
 */
function pickBase(root: string, refSha: string, explicit: string | undefined): { base: string; sha: string; ahead: number } | null {
  const cands = explicit
    ? [explicit, `origin/${explicit}`]
    : (() => {
      const head = git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
      return [...new Set([head, 'origin/dev', 'origin/develop', 'origin/main', 'origin/master', 'dev', 'main', 'master']
        .filter((x): x is string => Boolean(x)))];
    })();
  let best: { base: string; sha: string; ahead: number } | null = null;
  for (const c of cands) {
    const tip = git(root, ['rev-parse', '--verify', '--quiet', `${c}^{commit}`]);
    if (!tip || tip === refSha) continue;
    const mb = git(root, ['merge-base', tip, refSha]);
    if (!mb) continue;                                   // unrelated history — not a base at all
    const ahead = parseInt(git(root, ['rev-list', '--count', `${mb}..${refSha}`]) ?? '', 10);
    if (!Number.isFinite(ahead)) continue;
    if (!best || ahead < best.ahead) best = { base: c, sha: mb, ahead };
    if (explicit) break;
  }
  return best;
}

/** Source files at `sha`, minus tests and the third-party roots known by name. */
function sourceFilesAt(root: string, sha: string): string[] {
  const raw = git(root, ['ls-tree', '-r', '--name-only', sha], 60_000) ?? '';
  const all = raw.split('\n').filter(Boolean);
  const dirs = new Map<string, VendorCandidate>();
  for (const f of all) {
    const parts = f.split('/');
    for (let d = 1; d <= Math.min(2, parts.length - 1); d++) {
      const p = parts.slice(0, d).join('/');
      if (!dirs.has(p)) dirs.set(p, { path: p, name: parts[d - 1] });
    }
  }
  const vendor = knownVendorRoots([...dirs.values()]);
  return all.filter((f) => languageFor(f) && !isTestFile(f) && !isUnderVendorRoot(f, vendor));
}

/** Directory → file count, at most `depth` segments deep. */
function histogram(files: string[], depth: number): Map<string, number> {
  const h = new Map<string, number>();
  for (const f of files) {
    const parts = f.split('/');
    const d = parts.slice(0, Math.min(depth, parts.length - 1)).join('/') || '.';
    h.set(d, (h.get(d) ?? 0) + 1);
  }
  return h;
}

/**
 * The slice of the tree worth showing the model — RETRIEVED, never dumped.
 *
 * A Unity tree is thousands of directories. Shown all of them the model picks plausible names from
 * noise; shown the ones the topic's words or the branch's diff point at, it picks from the right
 * neighbourhood. Directories that hold changed files rank first, then word overlap with the topic,
 * then size.
 */
function relevantDirs(files: string[], topic: string, changed: string[], limit: number): string[] {
  const words = topic.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  const changedDirs = new Set<string>();
  for (const c of changed) {
    const parts = c.split('/');
    for (let d = 1; d < parts.length; d++) changedDirs.add(parts.slice(0, d).join('/'));
  }
  const scored = [...histogram(files, 5).entries()].map(([dir, n]) => {
    const flat = dir.toLowerCase();
    const wordHits = words.filter((w) => flat.includes(w)).length;
    return { dir, n, score: (changedDirs.has(dir) ? 10 : 0) + wordHits * 3 + Math.log10(n + 1) };
  });
  scored.sort((a, b) => b.score - a.score || b.n - a.n);
  return scored.slice(0, limit).map((s) => `${s.dir}/  (${s.n})`);
}

/** The first JSON object in a reply — models wrap JSON in prose and fences however they are asked. */
function parseReply(reply: string): { domains: Array<{ name?: unknown; scope?: unknown; why?: unknown }>; focus: unknown[] } {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error(`planner reply carried no JSON object: ${reply.slice(0, 200)}`);
  const v = JSON.parse(reply.slice(start, end + 1)) as { domains?: unknown; focus?: unknown };
  if (!Array.isArray(v.domains)) throw new Error('planner reply has no "domains" array');
  return { domains: v.domains as Array<{ name?: unknown }>, focus: Array.isArray(v.focus) ? v.focus : [] };
}

export interface PlanOptions {
  repoPath: string;
  topic: string;
  branch?: string;
  base?: string;
  /** Default true — plan against what origin has now. */
  fetch?: boolean;
  onStatus?: (note: string) => void;
  /** Injected for the gate; defaults to the indulge provider through the tool runtime. */
  ask?: (prompt: string) => Promise<string>;
}

export async function planTopic(opts: PlanOptions): Promise<TopicPlan> {
  const say = opts.onStatus ?? ((): void => {});
  const topic = opts.topic.trim();
  if (!topic) throw new Error('a topic is required — what should the corpus be about?');
  const root = git(opts.repoPath, ['rev-parse', '--show-toplevel']);
  if (!root) throw new Error(`${opts.repoPath} is not inside a git repository`);

  const refSha = opts.branch
    ? resolveBranch(root, opts.branch, opts.fetch !== false, say)
    : (git(root, ['rev-parse', 'HEAD']) ?? (() => { throw new Error('repository has no HEAD commit'); })());

  let base: ReturnType<typeof pickBase> = null;
  let changed: string[] = [];
  let commits = '';
  if (opts.branch) {
    base = pickBase(root, refSha, opts.base);
    if (!base) {
      say(opts.base ? `base "${opts.base}" shares no history with ${opts.branch} — planning without a diff`
        : 'no base branch shares history with it — planning without a diff');
    } else {
      changed = (git(root, ['diff', '--name-only', `${base.sha}...${refSha}`], 60_000) ?? '')
        .split('\n').filter((f) => f && languageFor(f) && !isTestFile(f));
      commits = git(root, ['log', '--format=%s', '-n', '20', `${base.sha}..${refSha}`]) ?? '';
      say(`${opts.branch}: ${base.ahead} commit(s) ahead of ${base.base} · ${changed.length} changed source file(s)`);
    }
  }

  const files = sourceFilesAt(root, refSha);
  if (!files.length) throw new Error('no source files at that commit in any language the corpus can read');
  say(`${files.length} source file(s) at ${refSha.slice(0, 10)}`);

  const changedHist = [...histogram(changed, 6).entries()].sort((a, b) => b[1] - a[1]).slice(0, 25)
    .map(([d, n]) => `${d}/  (${n})`).join('\n');
  const prompt = toolPrompts('indulge').get('topicPlan', {
    TOPIC: topic.slice(0, 600),
    BRANCH: opts.branch && base ? `${opts.branch} — ${base.ahead} commit(s) ahead of ${base.base}` : (opts.branch ?? '(current checkout)'),
    COMMITS: commits ? commits.split('\n').slice(0, 20).join('\n') : '(none)',
    CHANGED: changedHist || '(none)',
    TREE: relevantDirs(files, topic, changed, 40).join('\n'),
    MAX_DOMAINS: String(MAX_DOMAINS),
    MAX_FOCUS: String(MAX_FOCUS),
  });
  say('asking the model which domains and focus angles this topic needs');
  const ask = opts.ask ?? (async (p: string): Promise<string> => toolLlm().ask([{ role: 'user', content: p }]));
  const reply = parseReply(await ask(prompt));

  // ── the tree disposes ────────────────────────────────────────────────────────
  const domains: PlannedDomain[] = [];
  const dropped: TopicPlan['dropped'] = [];
  const isDir = (d: string): boolean => files.some((f) => f.startsWith(`${d}/`));
  for (const d of reply.domains) {
    const name = String(d.name ?? '').trim().slice(0, 80);
    let scope = String(d.scope ?? '').trim().replace(/^\.?\/+|\/+$/g, '');
    const spec = scope ? `${name}@${scope}` : name;
    if (!name) continue;
    if (domains.length >= MAX_DOMAINS) { dropped.push({ spec, reason: `over the ${MAX_DOMAINS}-domain cap` }); continue; }
    if (domains.some((x) => x.name.toLowerCase() === name.toLowerCase())) continue;
    if (scope && !isDir(scope)) {
      dropped.push({ spec, reason: `scope ${scope}/ holds no source files — retried unscoped` });
      scope = '';
    }
    // A WHOLE SHARED DIRECTORY is not a domain of this topic. `Popups@…/Popups` seeds every file under
    // it — the name is the folder — and with a branch in hand we can see that the work touched none of
    // them. The reference walk reaches the parts the topic actually calls; seeding the rest buys a night
    // of questions about code nobody asked about. Measured on the first real plan: four of six domains,
    // and the second plan's three survivors each held exactly ONE changed file (1/56, 1/118, 1/10) —
    // which the diff domain already seeds. So: kept only when the branch rewrote a real share of it.
    const flatName = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const leaf = (scope.split('/').pop() ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (scope && changed.length && flatName === leaf) {
      const inDir = files.filter((f) => f.startsWith(`${scope}/`)).length;
      const touched = changed.filter((c) => c.startsWith(`${scope}/`)).length;
      if (touched < Math.max(1, inDir * WHOLE_DIR_SHARE)) {
        dropped.push({ spec, reason: `the whole directory (${inDir} files) and the branch changed ${touched} — `
          + (touched ? 'those already seed the diff domain' : 'discovery reaches what the topic calls') });
        continue;
      }
    }
    const seeds = rankByPathWords(files, name, 40, scope);
    if (!seeds.length) {
      dropped.push({ spec: scope ? `${name}@${scope}` : name, reason: 'its words match no file path — discovery would find nothing' });
      continue;
    }
    domains.push({ name, scope, why: String(d.why ?? '').trim().slice(0, 200), seeds: seeds.length, sample: seeds.slice(0, 3) });
  }

  const focus = [...new Set(reply.focus.map((f) => String(f).trim()).filter((f) => CATEGORY_RE.test(f)))]
    .filter((f) => !BASE_CATEGORIES.includes(f)).slice(0, MAX_FOCUS);

  if (!domains.length && !changed.length) {
    throw new Error(`no proposed domain matches this tree${dropped.length ? ` (${dropped.map((x) => x.spec).join(', ')})` : ''}`
      + ' — name the topic the way the code is laid out, or pass a branch so its diff can seed the corpus');
  }

  const plan: TopicPlan = {
    id: `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${slug(topic)}`,
    createdAt: new Date().toISOString(),
    topic, repoPath: root, repoKey: repoKey(root),
    branch: opts.branch, refSha,
    base: base?.base, baseSha: base?.sha, ahead: base?.ahead,
    changed, domains, dropped, focus,
    categories: [...BASE_CATEGORIES, ...focus],
  };
  savePlan(plan);
  return plan;
}

/** Atomic, so a power cut never leaves a half-written plan that a later `--plan <id>` would trust. */
export function savePlan(plan: TopicPlan): string {
  mkdirSync(PLANS_DIR, { recursive: true });
  const p = join(PLANS_DIR, `${plan.id}.json`);
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(plan, null, 2)}\n`, 'utf-8');
  renameSync(tmp, p);
  return p;
}

/** A plan by exact id, or by unique prefix — ids are long and typed by hand. */
export function loadPlan(id: string): TopicPlan | null {
  if (!existsSync(PLANS_DIR)) return null;
  const hits = readdirSync(PLANS_DIR).filter((f) => f.endsWith('.json') && f.startsWith(id));
  if (hits.length !== 1) return null;
  try { return JSON.parse(readFileSync(join(PLANS_DIR, hits[0]), 'utf-8')) as TopicPlan; } catch { return null; }
}

/** `domain@scope` specs, the shape `--domains` takes. */
export function domainSpecs(plan: TopicPlan): string[] {
  return plan.domains.map((d) => (d.scope ? `${d.name}@${d.scope}` : d.name));
}

/** The plan, as the operator (or the agent relaying it) reads it. */
export function renderPlan(plan: TopicPlan): string {
  const lines = [
    `plan ${plan.id}`,
    `topic   ${plan.topic}`,
    `repo    ${plan.repoPath}`,
    plan.branch ? `branch  ${plan.branch} @ ${plan.refSha.slice(0, 10)}`
      + (plan.base ? ` · ${plan.ahead} ahead of ${plan.base} · ${plan.changed.length} changed source file(s) seed the diff domain` : '') : `commit  ${plan.refSha.slice(0, 10)} (current checkout)`,
    '',
    'domains',
    ...plan.domains.map((d) => `  ${d.scope ? `${d.name}@${d.scope}` : d.name}  — ${d.seeds} seed(s), e.g. ${d.sample[0]}${d.why ? `\n      ${d.why}` : ''}`),
    ...(plan.domains.length ? [] : ['  (none named — the diff domain carries the build)']),
    ...(plan.dropped.length ? ['', 'dropped', ...plan.dropped.map((d) => `  ${d.spec} — ${d.reason}`)] : []),
    '',
    `focus   ${plan.categories.join(', ')}${plan.focus.length ? '' : '  (no extra angles proposed)'}`,
  ];
  return lines.join('\n');
}
