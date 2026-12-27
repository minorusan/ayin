/**
 * indulge/related.ts — which notes follow a path (`flows.ts`), and which paths run through the same code.
 * Apart from the writer, because every search needs this and no search needs a model.
 */

import type { Chunk } from './store.js';

/** Related paths named under a search result. */
const MAX_RELATED = 3;

export const isFlow = (c: Chunk): boolean => !!c.ext?.flow;

/**
 * The paths that run through the same code as these notes, closest first.
 *
 * Worked out from the cited lines when asked, not stored: a link kept on a note would name a neighbour
 * that has since been rewritten.
 */
export function relatedFlows(all: Chunk[], shown: Chunk[], limit = MAX_RELATED): Chunk[] {
  const have = new Set(shown.map((c) => c.chunkId));
  const score = (f: Chunk): number => {
    let best = 0;
    for (const s of shown) for (const x of s.citations) for (const y of f.citations) {
      if (x.path !== y.path) continue;
      const both = Math.min(x.endLine, y.endLine) - Math.max(x.startLine, y.startLine) + 1;
      if (both > 0) best = Math.max(best, both / (Math.max(x.endLine, y.endLine) - Math.min(x.startLine, y.startLine) + 1));
    }
    return best;
  };
  return all.filter((c) => isFlow(c) && !have.has(c.chunkId))
    .map((c) => ({ c, s: score(c) })).filter((r) => r.s > 0)
    .sort((a, b) => b.s - a.s).slice(0, limit).map((r) => r.c);
}
