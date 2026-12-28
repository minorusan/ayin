/**
 * What is under review: this branch's own commits plus everything uncommitted.
 *
 * An agent asked to commit leaves a clean tree, so `git diff HEAD` alone would review nothing. The
 * branch's own commits are the ones no OTHER branch has, which needs no guess about which branch it was
 * cut from. A ref given by the operator replaces that.
 */

import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
/** Files that hold credentials by convention. Never sent anywhere, tracked or not. */
export const SECRET_FILES = ['.env*', '*.pem', '*.key', '*.p8', '*.p12', '*.pfx', '*.jks', '*.keystore', 'id_rsa*', 'id_ed25519*', '.npmrc', '.netrc',
  '*credential*.json', '*credential*.txt', '*secret*.json', '*secret*.txt', '*secret*.y*ml', '*password*.txt', '*service-account*.json'];
const NOT_SECRETS = ['--', '.', ...SECRET_FILES.map((g) => `:(exclude,glob,icase)**/${g}`)];
const SHARED_BRANCH = /^(main|master|dev|develop|trunk)$/;
const GUIDE = /^(claude|claude\.local|agents?|bugbot|ayin)\.md$/i;
const GUIDE_DIRS = ['', '.claude', '.cursor', '.github', '.ayin'];

export interface ReviewScope {
  root: string;
  branch: string;
  base: string;
  commits: string[];
  files: string[];
  untracked: string[];
  /** One line for people and for the prompt. */
  label: string;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}
function tryGit(cwd: string, args: string[]): string | null {
  try { return git(cwd, args).trim(); } catch { return null; }
}
const lines = (s: string): string[] => s.split('\n').filter(Boolean);

/** The commit `ref` names, or null. Lets the caller tell `/code-review main` from `/code-review check the popup`. */
export function commitOf(cwd: string, ref: string): string | null {
  return ref.startsWith('-') ? null : tryGit(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
}

function branchBase(root: string, branch: string): string {
  const remotes = lines(tryGit(root, ['remote']) ?? '');
  const shared = SHARED_BRANCH.test(branch);
  // A shared branch is compared with its own remote copy; any other with everybody else's branches and
  // with this clone's shared ones, which can be ahead of the remote.
  const own = shared ? [] : remotes.map((r) => `--exclude=${r}/${branch}`);
  const local = shared ? [] : ['main', 'master', 'dev', 'develop', 'trunk'].filter((b) => tryGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]));
  if (!remotes.length && !local.length) return 'HEAD';
  const mine = lines(git(root, ['rev-list', '--boundary', '--topo-order', 'HEAD', '--not', ...own, '--remotes', ...local]));
  const ours = mine.filter((l) => !l.startsWith('-'));
  if (!ours.length) return 'HEAD';
  // Where our commits meet everybody else's. After merging main there are two such points, and only the
  // newer one leaves main's own work out of the diff.
  const edges = mine.filter((l) => l.startsWith('-')).map((l) => l.slice(1));
  if (edges.length) return lines(git(root, ['merge-base', '--independent', ...edges]))[0];
  // No meeting point: the whole history is ours, unless a shallow clone cut it off.
  return tryGit(root, ['rev-parse', '--is-shallow-repository']) === 'true' ? ours[ours.length - 1] : EMPTY_TREE;
}

export function reviewScope(cwd: string, ref = ''): ReviewScope {
  const root = tryGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!root) throw new Error('this is not a git repository, so there is no change to review');
  if (!commitOf(root, 'HEAD')) throw new Error('this repository has no commit yet, so there is nothing to compare with');
  const branch = tryGit(root, ['branch', '--show-current']) || 'detached HEAD';
  const base = ref ? git(root, ['merge-base', ref, 'HEAD']).trim() : branchBase(root, branch);
  const commits = base === 'HEAD' ? []
    : lines(git(root, ['log', '--format=%h %s', ...(base === EMPTY_TREE ? ['HEAD'] : [`${base}..HEAD`])]));
  const files = lines(git(root, ['diff', '--name-only', '--no-ext-diff', '--ignore-submodules=none', base, ...NOT_SECRETS]));
  const untracked = lines(git(root, ['ls-files', '--others', '--exclude-standard', ...NOT_SECRETS]));
  const parts = [commits.length ? `${commits.length} commit(s) on ${branch}` : '', 'uncommitted changes'].filter(Boolean);
  return { root, branch, base, commits, files, untracked, label: `${parts.join(' and ')}${ref ? `, compared with ${ref}` : ''}: ${files.length} changed file(s), ${untracked.length} new and untracked` };
}

/** The whole diff, streamed to a file: a Unity change can be larger than any buffer worth holding. */
export function writeDiff(scope: ReviewScope, path: string): number {
  const fd = openSync(path, 'w');
  try {
    execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--no-color', '--submodule=diff', '-M', scope.base, ...NOT_SECRETS],
      { cwd: scope.root, stdio: ['ignore', fd, 'pipe'] });
  } finally { closeSync(fd); }
  return statSync(path).size;
}

/** Rule files that apply to the change: at the root and in every directory above a changed file. */
export function findGuides(scope: ReviewScope): string[] {
  const dirs = new Set<string>([scope.root]);
  for (const f of [...scope.files, ...scope.untracked]) {
    const full = join(scope.root, f);
    let d = existsSync(full) && statSync(full).isDirectory() ? full : dirname(full);
    while (d.length > scope.root.length) { dirs.add(d); d = dirname(d); }
  }
  const found = new Set<string>();
  for (const d of dirs) {
    for (const sub of GUIDE_DIRS) {
      const at = join(d, sub);
      if (!existsSync(at)) continue;
      for (const name of readdirSync(at)) if (GUIDE.test(name)) found.add(relative(scope.root, join(at, name)));
    }
  }
  return [...found].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
}
