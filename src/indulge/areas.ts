/**
 * indulge/areas.ts — cutting many files into areas a model reads whole, so that a path stays in one of them.
 *
 * `notes.ts` groups by counting mentions, which is enough for 40,000 characters. Over ten times that, what
 * everything mentions (a logger, a base class) pulls unrelated files together and splits a feature. So a
 * name counts for less the more files mention it, and a file goes where the largest SHARE of its own links
 * is. Measured against history, files changed in one commit then share an area in 64% of pairs instead of
 * 43% on one codebase, 36% instead of 28% on another; docs/INDULGE.md.
 *
 * AREAS OVERLAP A LITTLE. A service used by three features belongs to all three, and a cut can give it to
 * one. Each area therefore also borrows the files it is most tied to (`near`): 71% and 42%.
 */

import { basename, extname } from 'node:path';
import type { SourceFile } from './notes.js';

/** Part of an area kept for borrowed files. */
const NEAR_SHARE = 1 / 7;

export interface Cut { files: string[]; near: string[] }

export function cutAreas(files: SourceFile[], budget: number): Cut[] {
  const size = files.map((f) => f.text.length);
  const named = new Map<string, number[]>();
  files.forEach((f, i) => {
    const name = basename(f.path, extname(f.path)).split('.')[0];
    // An interface is usually declared beside its class and is what the callers name.
    for (const n of [name, `I${name}`]) named.set(n, [...(named.get(n) ?? []), i]);
  });
  const uses = files.map((f, i) => {
    const seen = new Set<number>();
    for (const word of new Set(f.text.match(/[A-Za-z_]\w*/g) ?? [])) for (const j of named.get(word) ?? []) if (j !== i) seen.add(j);
    return seen;
  });
  const usedBy = files.map(() => 0);
  for (const u of uses) for (const j of u) usedBy[j]++;
  const links = files.map(() => new Map<number, number>());
  uses.forEach((u, i) => {
    for (const j of u) {
      const w = 1 / Math.sqrt(usedBy[j]);
      links[i].set(j, (links[i].get(j) ?? 0) + w);
      links[j].set(i, (links[j].get(i) ?? 0) + w);
    }
  });
  const all = links.map((l) => [...l.values()].reduce((a, b) => a + b, 0));

  /** Add the best-tied of `from` to `group` until `room` is used; what was added is taken out of `from`. */
  const grow = (group: number[], from: Set<number>, room: number, fill: boolean): number[] => {
    const tie = new Map<number, number>();
    const add = (i: number): void => { for (const [j, w] of links[i]) tie.set(j, (tie.get(j) ?? 0) + w); };
    group.forEach(add);
    const added: number[] = [];
    let used = 0;
    for (;;) {
      let best = -1;
      let bestScore = -1;
      for (const i of from) {
        if (used + size[i] > room) continue;
        const score = tie.has(i) ? tie.get(i)! / Math.sqrt(all[i]) : 0;
        if (score > bestScore) { bestScore = score; best = i; }
      }
      // Unrelated files only fill an area that is under half full, so leftovers are not one area each.
      if (best < 0 || (bestScore === 0 && (!fill || used > room / 2))) return added;
      from.delete(best);
      added.push(best);
      add(best);
      used += size[best];
    }
  };

  const left = new Set([...files.keys()].sort((a, b) => size[b] - size[a] || files[a].path.localeCompare(files[b].path)));
  const home = Math.round(budget * (1 - NEAR_SHARE));
  const groups: number[][] = [];
  for (const first of left) {
    left.delete(first);
    groups.push([first, ...grow([first], left, home - size[first], true)]);
  }
  const path = (i: number): string => files[i].path;
  return groups.map((g) => {
    const own = new Set(g);
    const others = new Set([...files.keys()].filter((i) => !own.has(i)));
    return { files: g.map(path), near: grow(g, others, budget - home, false).map(path) };
  });
}
