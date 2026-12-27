/**
 * indulge/keyword.ts — notes ranked by the WORDS they share with a question, and that ranking combined with
 * the one by meaning.
 *
 * The embedding model is small. Asked what turns on "the new-card red dot on the bottom menu", its first
 * eight of 9,500 notes were about draw piles, and the note that answers it was not in the first thirty; by
 * words it came up at once. Each ranking misses what the other finds. docs/INDULGE.md has the measurement.
 */

import type { Chunk } from './store.js';

const STOP = new Set(('the a an of to in is are and or for on at by it its how what when does do did which who where why with '
  + 'from that this be as if into they their there after before each every any all not no has have was were').split(' '));

/** Words of prose and of identifiers alike: `UpdateNewItems` holds "update", "new" and "item". */
export function words(text: string): string[] {
  return (text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map((w) => (w.length > 4 ? w.replace(/(ings?|ed|es|s)$/, '') : w));
}

interface Doc { text: string; count: Map<string, number>; length: number }
/** Counted once per note: a session searches the same thousands of notes many times. */
const docs = new Map<string, Doc>();

function docOf(c: Chunk): Doc {
  // The question twice: what a note is about outweighs what it happens to mention.
  const text = `${c.question} ${c.question} ${c.answer} ${c.files.map((f) => f.split('/').pop()).join(' ')}`;
  const old = docs.get(c.chunkId);
  if (old?.text === text) return old;
  const count = new Map<string, number>();
  const all = words(text);
  for (const w of all) count.set(w, (count.get(w) ?? 0) + 1);
  const doc = { text, count, length: all.length };
  docs.set(c.chunkId, doc);
  return doc;
}

/** BM25: a rare word counts for more, a repeated one for less each time, a long note for less per word. */
export function byWords(chunks: Chunk[], query: string, limit: number): string[] {
  const asked = [...new Set(words(query))];
  const all = chunks.map(docOf);
  const mean = all.reduce((n, d) => n + d.length, 0) / (all.length || 1);
  const weight = asked.map((w) => {
    const having = all.reduce((n, d) => n + (d.count.has(w) ? 1 : 0), 0);
    return Math.log(1 + (all.length - having + 0.5) / (having + 0.5));
  });
  return all
    .map((d, i) => {
      let score = 0;
      asked.forEach((w, k) => {
        const n = d.count.get(w);
        if (n) score += weight[k] * n * 2.2 / (n + 1.2 * (0.25 + 0.75 * d.length / mean));
      });
      return { id: chunks[i].chunkId, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.id);
}

/** Two rankings as one, by place and not by score: the scores are not on one scale. Meaning leads. */
export function combine(meaning: string[], keyword: string[]): string[] {
  const score = new Map<string, number>();
  meaning.forEach((id, i) => score.set(id, 1 / (60 + i)));
  keyword.forEach((id, i) => score.set(id, (score.get(id) ?? 0) + 0.5 / (60 + i)));
  return [...score].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}
