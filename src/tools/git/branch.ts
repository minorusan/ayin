/**
 * Creating a NEW branch — the one checkout that discards nothing — told apart from the rest, and given
 * the right upstream once it exists.
 *
 * WHY IT IS SEPARATE FROM THE GUARD. `permissions.ts` gates push/pull/checkout because those can lose
 * uncommitted work or publish it, and with prompts off it DENIES them. `git checkout -b <new>` and
 * `git switch -c <new>` do neither: the working tree and index come along untouched, and git refuses
 * outright when the name is taken. Denying them blocked the commonest first step of a ticket — measured:
 * a full-mode session asked to branch for a ticket was refused twice and ended unable to start.
 * Only the exact creation shapes pass; `-B` (reset an existing branch), `--`, `-f`, `--orphan` and a
 * plain `checkout <ref>` stay gated.
 *
 * WHY THE UPSTREAM IS SET HERE. `git checkout -b fix origin/dev` makes `origin/dev` the new branch's
 * upstream, so its status, `pull` and — with `push.default=upstream` — `push` all point at the BASE
 * branch. The upstream a new work branch should have is the same name on the remote it came from, so
 * the first `git push` creates `<remote>/<name>` instead of touching the base.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

export interface BranchCreation {
  name: string;
  start?: string;
  /** Directory the git command runs in, relative to the command's own cwd: `git -C` or a preceding `cd`. */
  dir?: string;
}

const SEGMENT = /&&|\|\||;|\||\n/;
const CREATE_FLAGS = new Set(['--no-track', '-q', '--quiet']);

function tokens(segment: string): string[] {
  return (segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((t) => t.replace(/^(["'])(.*)\1$/, '$2'));
}

/** Parse one segment as a pure new-branch creation, or null. */
function parseCreation(segment: string): BranchCreation | null {
  const t = tokens(segment);
  if (t[0] !== 'git') return null;
  let i = 1;
  let dir: string | undefined;
  while (i < t.length && t[i].startsWith('-')) {
    if (t[i] === '-C' && t[i + 1]) { dir = t[i + 1]; i += 2; continue; }
    if (t[i] === '--no-pager') { i++; continue; }
    return null;
  }
  const sub = t[i++];
  const createFlag = sub === 'checkout' ? new Set(['-b']) : sub === 'switch' ? new Set(['-c', '--create']) : null;
  if (!createFlag) return null;
  let sawCreate = false;
  const positional: string[] = [];
  for (; i < t.length; i++) {
    const a = t[i];
    if (createFlag.has(a)) { if (sawCreate) return null; sawCreate = true; continue; }
    if (CREATE_FLAGS.has(a)) continue;
    if (a.startsWith('-')) return null;               // -B, --, -f, --orphan, --track…: not ours
    positional.push(a);
  }
  if (!sawCreate || positional.length < 1 || positional.length > 2) return null;
  const [name, start] = positional;
  if (!/^[A-Za-z0-9._\/-]+$/.test(name) || name.startsWith('-') || name.includes('..')) return null;
  return { name, start, dir };
}

/**
 * Every new-branch creation in a command, when the command's ONLY gated git operations are creations.
 * Null when any other push/pull/checkout segment is present — that one still needs the guard.
 */
export function newBranchCreations(command: string): BranchCreation[] | null {
  const found: BranchCreation[] = [];
  let cd: string | undefined;
  for (const raw of command.split(SEGMENT)) {
    const segment = raw.trim();
    const cdMatch = /^cd\s+(.+)$/.exec(segment);
    if (cdMatch) { cd = tokens(cdMatch[1])[0]; continue; }
    if (!/(^|\s)git(\s|$)/.test(segment)) continue;
    const gated = /(^|\s)(push|pull|checkout)(\s|$)/.test(segment);
    const creation = parseCreation(segment);
    if (creation) {
      found.push({ ...creation, dir: creation.dir ?? cd });
      continue;
    }
    if (gated) return null;
  }
  return found.length ? found : null;
}

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd, timeout: 10_000, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/**
 * Point a freshly created branch at `<remote>/<name>`. The remote is the one the start point lives on
 * (`origin/dev` → origin), else the remote of the branch we left, else `origin`, else the only remote.
 * Returns one line for the tool result; never throws.
 */
export function setNewBranchUpstream(baseCwd: string, c: BranchCreation): string {
  const cwd = c.dir ? resolve(baseCwd, c.dir) : baseCwd;
  if (git(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${c.name}`]) === null) {
    return `upstream: not set — branch ${c.name} was not found after the command.`;
  }
  const remotes = (git(cwd, ['remote']) ?? '').split('\n').filter(Boolean);
  if (!remotes.length) return `upstream: none — this repository has no remote.`;
  const remoteOf = (ref: string | null): string | undefined =>
    ref ? remotes.find((r) => ref === r || ref.startsWith(`${r}/`)) : undefined;
  const remote = remoteOf(c.start ?? null)
    ?? (c.start ? remoteOf(git(cwd, ['rev-parse', '--abbrev-ref', `${c.start}@{upstream}`])) : undefined)
    ?? remoteOf(git(cwd, ['rev-parse', '--abbrev-ref', '@{-1}@{upstream}']))
    ?? (remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined);
  if (!remote) return `upstream: not set — several remotes (${remotes.join(', ')}) and none implied by the start point.`;
  const ok = git(cwd, ['config', `branch.${c.name}.remote`, remote]) !== null
    && git(cwd, ['config', `branch.${c.name}.merge`, `refs/heads/${c.name}`]) !== null;
  if (!ok) return `upstream: could not be written for ${c.name}.`;
  const exists = git(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${c.name}`]) !== null;
  return `upstream: ${remote}/${c.name}${exists ? '' : ` (not on ${remote} yet — the first \`git push\` creates it)`}`
    + (c.start ? `; based on ${c.start}, which is NOT tracked.` : '.');
}
