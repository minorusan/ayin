/**
 * Deliverable resolution — turning "this project must end up with `*\/pubspec.yaml`" into "here are the
 * files that actually exist, or here is the fact that none do".
 *
 * A deliberately tiny matcher rather than a glob dependency: `*` matches within one path segment and
 * nothing else. That covers every pattern the executors declare, and it means a pattern can never
 * accidentally walk into `node_modules` or take a second to run. When a pattern needs more than this,
 * that is a signal the deliverable is described too loosely, not that the matcher is too weak.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Deliverable } from './types.js';

const SKIP_DIR_RE = /^(node_modules|\.git|dist|build|out|\.pio|\.vscode|\.build|Library|Temp|target|__pycache__|\.venv)$/;

function segmentRe(segment: string): RegExp {
  const escaped = segment.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === '*' ? '\u0000' : `\\${c}`));
  return new RegExp(`^${escaped.split('\u0000').join('[^/]*')}$`);
}

/** Every existing path under `root` matching `pattern`. Absolute paths, sorted, capped. */
export function resolvePattern(root: string, pattern: string, limit = 20): string[] {
  const segments = pattern.split('/').filter(Boolean);
  if (segments.length === 0) return [];

  let current: string[] = [root];
  for (let i = 0; i < segments.length; i++) {
    const re = segmentRe(segments[i]);
    const last = i === segments.length - 1;
    const next: string[] = [];
    for (const dir of current) {
      let entries: string[];
      try { entries = readdirSync(dir); } catch { continue; }
      for (const entry of entries) {
        if (SKIP_DIR_RE.test(entry)) continue;
        if (!re.test(entry)) continue;
        const full = join(dir, entry);
        let st: ReturnType<typeof statSync>;
        try { st = statSync(full); } catch { continue; }
        if (last ? st.isFile() : st.isDirectory()) next.push(full);
      }
    }
    current = next;
    if (current.length === 0) break;
  }
  return current.sort().slice(0, limit);
}

/**
 * Does a path a plan CLAIMS it will write match a deliverable pattern? Same single-star, one-segment
 * semantics as `resolvePattern`, against a string instead of the filesystem — because a plan is
 * validated before any of its files exist. Segment counts must match, so `*\/pubspec.yaml` rejects a
 * bare `pubspec.yaml`: a pattern that names a depth means that depth.
 */
export function patternMatchesPath(path: string, pattern: string): boolean {
  const parts = path.trim().replace(/^\.\//, '').split('/').filter(Boolean);
  const segments = pattern.split('/').filter(Boolean);
  if (parts.length !== segments.length || segments.length === 0) return false;
  return segments.every((seg, i) => segmentRe(seg).test(parts[i]));
}

export interface DeliverableStatus {
  deliverable: Deliverable;
  matches: string[];
  satisfied: boolean;
}

/**
 * The sentence the scaffold stub opens with, and the ONE place its wording is decided.
 *
 * `readmeStub()` writes it and the check below refuses any README that still contains it, so a banner
 * left in a finished file is caught rather than shipped. Two copies of this string would eventually
 * disagree, and the failure would be a check that silently stopped checking.
 */
export const README_STUB_BANNER = 'an empty stub created by ayin at project start';

/**
 * Is the README real documentation, or the scaffold stub with its markers still in it?
 *
 * A DELIBERATELY DETERMINISTIC CHECK, because the alternative is hoping. `scaffold()` writes a stub so
 * the file exists and has structure — but an untouched stub is in one respect WORSE than no README at
 * all: it satisfies every check that only asks whether the file is there, while saying nothing.
 * Measured: on the grounding-only path the stub shipped untouched, because the plan
 * document had been the only thing telling the agent to fill it in.
 *
 * GENERIC ON PURPOSE. This is `qa/base`'s check, and `qa/base` serves `"*"` — every project type
 * without a handler of its own. A requirement that only one project type can satisfy does not belong
 * here: on every other type it is unsatisfiable, and a hard fact nobody can satisfy eats the whole fix
 * budget (measured: three fix passes spent, the model rightly refusing each one).
 */
export function readmeSubstance(root: string): { ok: boolean; detail: string } {
  const path = join(root, 'README.md');
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch {
    return { ok: false, detail: 'README.md is MISSING at the project root' };
  }
  const todos = (text.match(/\bTODO\b/g) ?? []).length;
  if (todos > 0) {
    return {
      ok: false,
      detail: `README.md still carries ${todos} TODO marker(s) from the scaffold stub — it exists but documents nothing. Replace every TODO with what this is, how to run it, and how to check it works.`,
    };
  }
  // The banner is an instruction TO the agent, so a model that fills the sections in and leaves it
  // alone is doing what it was told — and ships a documented README whose first line says it documents
  // nothing. Measured on a real run: 570 chars of genuine content under a surviving banner.
  if (text.includes(README_STUB_BANNER)) {
    return {
      ok: false,
      detail: 'README.md still opens with the scaffold\'s stub banner — delete that block; it is an instruction to you, not part of the document.',
    };
  }
  if (text.trim().length < 200) {
    return { ok: false, detail: `README.md is only ${text.trim().length} chars — too short to say what this is, how to run it and how to check it works` };
  }
  return { ok: true, detail: `README.md is present and filled in (${text.length} chars, no stub markers left)` };
}

export function checkDeliverables(root: string, deliverables: Deliverable[], pending: string[] = []): DeliverableStatus[] {
  return deliverables.map((d) => {
    const matches = [...new Set(d.patterns.flatMap((p) => resolvePattern(root, p)))].sort();
    /**
     * `pending` IS WHAT THE SCAFFOLD IS ABOUT TO WRITE, and it counts.
     *
     * Planning is read-only now — the scaffold runs once the plan is approved, not before it — so at
     * plan time every file the scaffold provides is legitimately absent from disk. Asking the disk
     * alone would reintroduce, from the other side, the measured bug that put "initialise the project
     * structure" first in a project that already built: a required deliverable reported missing, a
     * phase created to produce it, and the scaffold then writing it anyway seconds later.
     *
     * Empty everywhere else, so QA — which asks this question AFTER the work, about what is really
     * there — is unchanged. A promise is only evidence before the moment it comes due.
     */
    const promised = pending.filter((p) => d.patterns.some((pattern) => patternMatchesPath(relativeTo(root, p), pattern)));
    const all = [...new Set([...matches, ...promised])].sort();
    return { deliverable: d, matches: all, satisfied: all.length > 0 };
  });
}

/** An absolute path as the deliverable patterns state it — relative to the project root. */
function relativeTo(root: string, path: string): string {
  if (!path.startsWith(root)) return path;
  return path.slice(root.length).replace(/^[/\\]/, '');
}

/**
 * The deliverable set as ONE fact line for the judge. Missing REQUIRED deliverables are named with
 * the reason they exist, because "the README is missing" without why the project needs one
 * reads as bureaucracy and gets argued with.
 */
export function renderDeliverables(root: string, statuses: DeliverableStatus[]): { ok: boolean; detail: string } {
  const rel = (p: string) => p.startsWith(root) ? p.slice(root.length).replace(/^\//, '') : p;
  const missing = statuses.filter((s) => !s.satisfied && s.deliverable.required);
  const lines = statuses.map((s) => s.satisfied
    ? `  OK      ${s.deliverable.label}: ${s.matches.map(rel).join(', ')}`
    : `  ${s.deliverable.required ? 'MISSING' : 'absent '} ${s.deliverable.label} (${s.deliverable.patterns.join(' or ')}) — ${s.deliverable.why}`);
  return {
    ok: missing.length === 0,
    detail: [
      missing.length
        ? `${missing.length} REQUIRED deliverable(s) missing from ${root}:`
        : 'every required deliverable is present:',
      ...lines,
    ].join('\n'),
  };
}
