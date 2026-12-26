/**
 * indulge/staleness.ts — how old is what we know, and can the agent still trust it.
 *
 * A corpus assists an agent that EDITS CODE, so it goes stale during the very session it is helping.
 * That makes staleness the difference between a useful corpus and a dangerous one: a chunk saying
 * "Ingest runs before Configure" injected right after that ordering changed is a confident lie with
 * a citation attached, and the citation makes it *more* believable, not less.
 *
 * The answer is not to drop stale chunks — a chunk written on `dev` describing a file you have since
 * edited is usually still broadly true, and dropping it throws away real knowledge. It is to say
 * exactly what is known and how old it is, and let the agent reason about the gap:
 *
 *     [corpus] answered 2026-08-14 on dev — cited files unchanged
 *     [corpus · STALE] answered 2026-08-14 on dev · src/Match.cs +12 −3 since · line refs as of then
 *     [corpus · STALE] answered 2026-08-14 on dev · src/Match.cs has uncommitted changes
 *     [corpus · DIVERGENT] answered 2026-08-14 on other-branch, not in your current history
 *
 * **The label leads with the BRANCH, not the sha.** `dev` and `release` carry meaning a hash never
 * will; making an agent resolve a sha to a branch name is a tool call spent learning nothing. The
 * commit is kept for the machinery — it is what the diff is taken against and what decides whether
 * the chunk is in your history — and it stays out of the agent's line.
 *
 * **Staleness is a property of the whole CHUNK, not of one citation.** Chunks are built around
 * interconnected things; if one cited file has moved, the claim the chunk makes about how those
 * things fit together is in doubt, not merely the part touching that file. The label still names
 * which file moved, because that is where the agent should look.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { blobSha, citationBase, type Chunk } from './store.js';

export type Freshness = 'fresh' | 'stale' | 'divergent' | 'missing';

export interface Staleness {
  state: Freshness;
  /** The one line an agent reads. Branch-led, short, no sha. */
  label: string;
  /** Cited files whose bytes have moved since the chunk was written — INCLUDING the ones that are gone. */
  changed: string[];
  /**
   * The subset of `changed` that could not be READ at all — absent, not merely different.
   *
   * Separated because the two need opposite treatment and `changed` alone cannot tell them apart: an
   * edited file is re-answered, an absent one is followed to wherever git says it moved and only
   * retired if it went nowhere. Measured on the first `--update` run: a chunk citing one moved file
   * and one edited file was reported wholly `missing`, and every path in `changed` read as deleted —
   * two of which were sitting on disk.
   */
  gone: string[];
  /** True when the change is only in the working tree — very often the agent's own edit. */
  uncommitted: boolean;
}

const git = (repoPath: string, args: string[]): string => {
  try {
    return execFileSync('git', ['-C', repoPath, ...args], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000, maxBuffer: 2 * 1024 * 1024,
    }).trim();
  } catch { return ''; }
};

const day = (iso: string): string => (iso || '').slice(0, 10);

/** `+12 −3` for one file since a commit, or '' when it cannot be computed. */
function deltaSince(repoPath: string, commit: string, file: string): string {
  if (!commit) return '';
  // Against the WORKING TREE, not HEAD: an uncommitted edit is the most common staleness in a live
  // session, and diffing commit..HEAD would miss exactly that.
  const out = git(repoPath, ['diff', '--numstat', commit, '--', file]);
  const row = out.split('\n').find(Boolean);
  if (!row) return '';
  const [added, deleted] = row.split('\t');
  if (added === '-' || deleted === '-') return 'binary';
  return `+${added} −${deleted}`;
}

/** True when the file differs from HEAD in the working tree (staged or not). */
function hasUncommittedChange(repoPath: string, file: string): boolean {
  return git(repoPath, ['status', '--porcelain', '--', file]).trim().length > 0;
}

/**
 * Is the chunk's commit part of the history you are standing on?
 *
 * `null` means CANNOT TELL — no commit recorded, not a git repo, or a commit this clone has never
 * seen. That is a third answer, not a synonym for "no": `merge-base` also fails when the object is
 * simply absent, and reporting DIVERGENT on that basis tells the agent a branch is unrelated when
 * the truth is that nothing was checked. Verified here first, so the claim is only made on evidence.
 */
function isAncestor(repoPath: string, commit: string): boolean | null {
  if (!commit) return null;
  if (!git(repoPath, ['rev-parse', '--verify', `${commit}^{commit}`])) return null; // unknown object
  try {
    execFileSync('git', ['-C', repoPath, 'merge-base', '--is-ancestor', commit, 'HEAD'],
      { stdio: 'ignore', timeout: 10000 });
    return true;
  } catch { return false; }
}

/** Every file a note cites is still in this checkout. One stat per file, however many notes cite it. */
export function onDisk(repoPath: string): (c: Chunk) => boolean {
  const seen = new Map<string, boolean>();
  return (c) => c.citations.every((x) => {
    const path = join(citationBase(repoPath, x), x.path);
    if (!seen.has(path)) seen.set(path, existsSync(path));
    return seen.get(path)!;
  });
}

/**
 * How many chunks cite a file whose bytes are different here, or gone. Each file is hashed once and git is
 * never asked: assessing 5,500 chunks one by one took two minutes, nearly all of it starting git.
 */
export function countChanged(repoPath: string, chunks: Chunk[]): number {
  const shas = new Map<string, string>();
  const shaOf = (file: string): string => {
    let sha = shas.get(file);
    if (sha === undefined) {
      try { sha = blobSha(readFileSync(file)); } catch { sha = ''; }
      shas.set(file, sha);
    }
    return sha;
  };
  return chunks.filter((k) => k.citations.some((c) => shaOf(join(citationBase(repoPath, c), c.path)) !== c.sha)).length;
}

/**
 * Assess one chunk against the repo as it is right now.
 *
 * Cheap enough to run per injected chunk: one hash per cited file, and at most three short git calls
 * when something has actually moved.
 */
export function assessChunk(repoPath: string, chunk: Chunk): Staleness {
  const where = chunk.branch ? ` on ${chunk.branch}` : ' (branch unknown — chunk predates provenance)';
  const when = `answered ${day(chunk.createdAt)}${where}`;

  const changed: string[] = [];
  const gone: string[] = [];
  let missing = false;
  for (const c of chunk.citations) {
    let body: Buffer;
    // `changed` holds PATHS: everything below asks git about them (uncommitted?, how big a delta?), and
    // a label with line numbers in it is not a path git can be asked about.
    try { body = readFileSync(join(citationBase(repoPath, c), c.path)); } catch {
      missing = true;
      if (!gone.includes(c.path)) gone.push(c.path);
      if (!changed.includes(c.path)) changed.push(c.path);
      continue;
    }
    if (blobSha(body) !== c.sha && !changed.includes(c.path)) changed.push(c.path);
  }

  // A TICKET CANNOT BE STALE AGAINST YOUR CHECKOUT. Its words are not in your history, so a commit
  // comparison says nothing about them, and the freshness question a reader actually has — "is this
  // still what the ticket says?" — is answerable only by Jira. What this can state is exactly what it
  // knows: which ticket, and the date the cited words carried when they were read.
  const tickets = chunk.citations.filter((c) => c.ticket);
  if (tickets.length && tickets.length === chunk.citations.length) {
    const named = [...new Set(tickets.map((c) => `${c.ticket}${c.at ? ` as of ${c.at}` : ''}`))].join(', ');
    return missing
      ? {
        state: 'missing', changed, gone, uncommitted: false,
        label: `[corpus · STALE] ${when} · the corpus copy of ${named} is gone — re-run indulge --jira`,
      }
      : {
        state: 'fresh', changed: [], gone: [], uncommitted: false,
        label: `[corpus] from ${named} · read ${day(chunk.createdAt)} — Jira may have moved since`,
      };
  }

  if (missing) {
    return {
      state: 'missing', changed, gone, uncommitted: false,
      label: `[corpus · STALE] ${when} · ${changed.join(', ')} no longer exists · line refs as of then`,
    };
  }

  if (changed.length === 0) {
    // Fresh bytes, but the chunk may still come from a line of development you are not on.
    if (chunk.commit && isAncestor(repoPath, chunk.commit) === false) {
      return {
        state: 'divergent', changed: [], gone: [], uncommitted: false,
        label: `[corpus · DIVERGENT] ${when}, which is not in your current history`,
      };
    }
    return { state: 'fresh', changed: [], gone: [], uncommitted: false, label: `[corpus] ${when} — cited files unchanged` };
  }

  const uncommitted = changed.some((f) => hasUncommittedChange(repoPath, f));
  const deltas = changed
    .map((f) => { const d = deltaSince(repoPath, chunk.commit ?? '', f); return d ? `${f} ${d}` : f; })
    .join(', ');
  const divergent = chunk.commit ? isAncestor(repoPath, chunk.commit) === false : false;

  const parts = [`[corpus · ${divergent ? 'DIVERGENT' : 'STALE'}] ${when}`, deltas];
  if (uncommitted) parts.push('uncommitted changes in your working tree');
  if (divergent) parts.push('not in your current history');
  parts.push('line refs as of then');

  return { state: divergent ? 'divergent' : 'stale', changed, gone, uncommitted, label: parts.join(' · ') };
}
