/**
 * May this edit run without a question? Only when git can give the old file back.
 *
 * Asking about every edit in the folder the operator started the agent in taught them to press Allow without
 * reading. An edit is unasked when ALL of this holds; anything uncertain, git being slow included, asks:
 *   - the real path (links resolved) is inside the start folder, and that folder is not the home directory;
 *   - nothing on the way down starts with a dot: `.git`, `.env`, `.github`, editor and hook folders act on
 *     their own or hold secrets;
 *   - git tracks the folder and does not ignore the file, so it cannot be a file git never saved;
 *   - the file is new, or committed as it stands, or exactly as this session's last edit left it. Somebody
 *     else's uncommitted work has no second copy.
 */

import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { ensureToolRuntime } from './tool-wiring.js';
import { isAsWeLeftIt } from './tools/readGuard.js';

ensureToolRuntime();

/** Where a write to `path` really lands, or null when that cannot be told: a dangling link, or a `..`, which
 *  the system follows through links and this would not. */
export function realTarget(path: string): string | null {
  if (path.split(/[\\/]/).includes('..')) return null;
  const missing: string[] = [];
  for (let at = resolve(path); ; at = dirname(at)) {
    try {
      lstatSync(at);
    } catch {
      if (dirname(at) === at) return null;
      missing.unshift(basename(at));
      continue;
    }
    try { return join(realpathSync(at), ...missing); } catch { return null; }
  }
}

const inside = (target: string, folder: string): string | null => {
  const rel = relative(folder, target);
  return rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep) ? rel : null;
};

/** Is the file under `folder`, with no dot-file or dot-folder on the way? */
export function editIsWithin(path: string, folder: string): boolean {
  const target = realTarget(path);
  const rel = target && inside(target, folder);
  return !!rel && !rel.split(sep).some((part) => part.startsWith('.'));
}

/** The folder an "allow all edits" would cover, or null when that would be too much to offer. */
export function editFolder(path: string): string | null {
  const start = realpathSync(process.cwd());
  const target = realTarget(path);
  if (!target) return null;
  const folder = inside(target, start) ? start : dirname(target);
  return isTooWide(folder) || !editIsWithin(path, folder) ? null : folder;
}

const isTooWide = (folder: string): boolean => folder === dirname(folder) || folder === realpathSync(homedir());

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args],
    { encoding: 'utf-8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] });
}

export function editIsRecoverable(path: string): boolean {
  const start = realpathSync(process.cwd());
  const target = realTarget(path);
  if (!target || isTooWide(start) || !editIsWithin(path, start)) return false;
  let folder = dirname(target);
  for (;;) { try { lstatSync(folder); break; } catch { folder = dirname(folder); } }
  try {
    // `!!` ignored, `??` untracked, ` M` changed; nothing at all for a committed file, or for a new one.
    const state = git(folder, ['status', '--porcelain', '--ignored', '--', target]);
    if (state) return !state.startsWith('!!') && isAsWeLeftIt(target);
    let exists = true;
    try { lstatSync(target); } catch { exists = false; }
    if (exists) return git(folder, ['ls-files', '--', target]).trim() !== '';
    try { git(folder, ['check-ignore', '-q', '--', target]); return false; } catch (e) { return (e as { status?: number }).status === 1; }
  } catch {
    return false;
  }
}
