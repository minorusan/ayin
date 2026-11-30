/**
 * The working tree as ayin sees it: is there a repository, what THIS RUN changed (attributed against
 * a baseline taken once per run), and the handover diff.
 */

import { join, resolve } from 'node:path';
import { execSync, execFileSync } from 'node:child_process';
import { log } from '../log.js';

/**
 * WHAT IS ON DISK — not what THIS turn changed.
 *
 * A report describes the TREE, which survives a restart, and `qaChangedFiles()` is the per-turn QA
 * ledger, which `runAgentTurn` deliberately clears. Reading the ledger to describe the tree made a
 * restarted turn report "Nothing. The working tree is clean." over a correct one-line fix that was
 * sitting in the file, and then take the no-edit branch of the mandate: "Make the edit the task asks
 * for." Measured live — the agent was told to redo work it had already done, which is how a clean fix
 * acquires a second, conflicting one.
 *
 * `status --porcelain` rather than `diff --name-only` because a file the agent CREATED is a change
 * the report must name, and an untracked file is invisible to `diff`.
 */
/**
 * THE TREE AS A DIFF — everything this run will hand over, created files included.
 *
 * `git diff` alone reports tracked modifications, so a file the run CREATED is absent from it. Both
 * reports and the review at the door describe a handover, and a handover that omits what was created
 * is a description of a different change. `--intent-to-add` stages existence only, never content, and
 * touches nothing in the working tree.
 */
/**
 * Is there a repository here at all? The one question whose honest answer is a boolean.
 *
 * Everything below distinguishes "a repo, and nothing changed" from "no repo, so I cannot know".
 * Collapsing those two into one empty answer is what made a restarted turn report "Nothing. The
 * working tree is clean." over a file it had written, and then be ordered to write it again.
 */
export function inGitRepo(): boolean {
  try {
    return execSync('git rev-parse --is-inside-work-tree',
      { cwd: process.cwd(), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * THE HANDOVER AS A DIFF — THIS RUN'S FILES ONLY. NULL when there is no repository to ask.
 *
 * `git diff` with no pathspec is the whole dirty tree, which on a real checkout is mostly the
 * operator's. The door review says "everything you are about to hand over" and then showed the model
 * 28 uncommitted Unity assets it had never touched; the lost and unverified reports pasted the same
 * thing under "What it changed". Both are describing a different change than the one that happened,
 * and the second one is read by a fresh agent that is about to act on it.
 *
 * Scoped to `treeChangedFiles()`, which is already attributed — so the two halves of every report,
 * the file list and the diff, finally describe the same set.
 *
 * AN EMPTY LIST IS THE TRAP, and it is why this returns early rather than passing no paths: `git diff
 * --` with nothing after it is `git diff`, the whole tree again, in exactly the case where ayin
 * changed nothing at all.
 *
 * `execFileSync` rather than a shell string: these are the operator's filenames, with their spaces and
 * ampersands, and a shell has opinions about those. NO CATCH, as before — inside a repository a git
 * that fails is a real failure and must be seen, not smoothed into an empty diff that reads as
 * "nothing to hand over".
 */
export function treeDiff(): string | null {
  const changed = treeChangedFiles();
  if (changed === null) return null;
  if (changed.length === 0) return '';
  const root = treeRoot || process.cwd();
  // `--intent-to-add` stages existence only, never content, so a file the run CREATED appears in `git
  // diff` at all. Only for paths that exist: a deletion is already in the diff, and naming a vanished
  // path in a pathspec is an error rather than a no-op.
  const addable = changed.filter((f) => f.exists).map((f) => f.path);
  if (addable.length) execFileSync('git', ['add', '-AN', '--', ...addable], { cwd: root, stdio: 'ignore' });
  return execFileSync('git', ['diff', '--', ...changed.map((f) => f.path)],
    { cwd: root, encoding: 'utf-8', maxBuffer: 8 * 1024 * 1024 });
}

/** Every dirty path git reports, whoever made it dirty. NULL when there is no repository to ask. */
export function statusRows(): Array<{ path: string; exists: boolean }> | null {
  if (!inGitRepo()) return null;
  /**
   * `-z`, BECAUSE A PATH HAS TO SURVIVE THE ROUND TRIP.
   *
   * Line-based porcelain wraps any path with a space in quotes and octal-escapes non-ASCII bytes
   * (`core.quotePath=false` does not turn the quoting off — checked). Those rows are shown to the
   * operator, matched against this run's baseline, and handed back to git as pathspecs by `treeDiff`,
   * and a mangled path fails all three: the operator reads
   * `"Assets/TextMesh Pro/Fonts & Materials/…"` with the quotes in it, and git is asked to diff a file
   * of that literal name. `-z` is NUL-separated and never quotes or escapes anything.
   *
   * It also fixes renames, which the line parser read as one path called `old -> new`: with `-z` the
   * source arrives as its own field after the destination, and it is skipped rather than reported as a
   * second changed file.
   */
  const fields = execSync('git status --porcelain -z', { cwd: process.cwd(), encoding: 'utf-8', maxBuffer: 8 * 1024 * 1024 })
      .split('\0')
      .filter((f) => f.length > 0);
  const rows: Array<{ path: string; exists: boolean }> = [];
  for (let i = 0; i < fields.length; i++) {
    // "XY path" — the two status columns, then a space. 'D' in either column is a deletion, and a
    // report that calls a deleted file "changed" without saying so misdescribes the handover.
    const xy = fields[i].slice(0, 2);
    const path = fields[i].slice(3);
    if (path) rows.push({ path, exists: !xy.includes('D') });
    if (xy.includes('R') || xy.includes('C')) i++; // the source path, not a change of its own
  }
  return rows;
}

/**
 * WHAT WAS ALREADY DIRTY BEFORE AYIN STARTED — the operator's work, and never ayin's to claim.
 *
 * `git status --porcelain` answers "what is dirty", which is not the question any of these reports
 * asks. On a clean checkout the two coincide and nothing showed. On a real one they do not: a Unity
 * tree carrying 28 uncommitted asset, bundle and settings files was handed to a turn that made ZERO
 * edits, and every consumer of this list believed all 28 were its own. The operator got a
 * "Files changed (28)" roll-call of their own working tree; the empty-handed-exit gate never fired,
 * because the turn did not look empty-handed; `isDiagnosisOnly` was false on a pure diagnosis; and the
 * diff shown at the door was the operator's entire unrelated diff.
 *
 * RUN-SCOPED, WHICH IS THE WHOLE TRICK. This is why the QA ledger could not be used here: `qaBeginTurn`
 * re-snapshots per TURN, so a restart re-baselined over the previous attempt's own edit and the report
 * then said "Nothing. The working tree is clean." over a finished fix. A restart is a new turn inside
 * the same run, so a baseline taken once per run survives it and both failures stay fixed.
 *
 * `writtenThisRun` is the other half. Subtraction alone would HIDE a file that was already dirty and
 * that ayin then edited — which is the worse lie of the two, so any path a write or edit tool landed is
 * kept whatever the baseline says. Files written through `bash` are still caught by the subtraction,
 * which is why that half is not enough on its own either.
 */
let dirtyAtRunStart = new Set<string>();
export const writtenThisRun = new Set<string>();
/** The repository top level, so a tool's path and a porcelain row can be compared as one thing. */
let treeRoot = '';

/** Called once per RUN, before the first round — see `dirtyAtRunStart`. */
export function beginRunAttribution(): void {
  writtenThisRun.clear();
  dirtyAtRunStart = new Set((statusRows() ?? []).map((f) => f.path));
  try {
    treeRoot = inGitRepo()
      ? execSync('git rev-parse --show-toplevel', { cwd: process.cwd(), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      : '';
  } catch { treeRoot = ''; }
  log('INFO', 'tree_baseline', { alreadyDirty: String(dirtyAtRunStart.size), root: treeRoot });
}

/** A path a write or edit tool actually landed. Kept in the report even if it was dirty beforehand. */
export function noteTreeWrite(path: string): void {
  if (path && path.trim()) writtenThisRun.add(resolve(process.cwd(), path.trim()));
}

/** Did ayin write the file this porcelain row names? Rows are repo-root-relative and, with `-z`, raw. */
export function ayinWrote(row: string): boolean {
  return treeRoot !== '' && writtenThisRun.has(join(treeRoot, row));
}

/** What THIS RUN changed, or NULL when there is no repository to ask. Never [] for "unknown". */
export function treeChangedFiles(): Array<{ path: string; exists: boolean }> | null {
  const rows = statusRows();
  if (rows === null) return null;
  return rows.filter((f) => !dirtyAtRunStart.has(f.path) || ayinWrote(f.path));
}
