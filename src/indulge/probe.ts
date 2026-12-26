/**
 * indulge/probe.ts — what the vector store actually holds, with nothing in front of it.
 *
 * `corpus_search` is a PIPELINE: names gate, domain centroids gate again, cosine ranks, a reranker
 * re-ranks and a floor can throw the whole shortlist away. Every one of those stages is there for a
 * measured reason, and every one of them can also be the reason a chunk you know is in the corpus
 * never appears. When that happens the pipeline cannot tell you which stage ate it — it reports its
 * verdict, not its reasoning.
 *
 * This is the other view: embed the query, cosine against every live vector, return the top N in
 * order. No gate, no rerank, no floor, no staleness pass. It answers one question only — *what is
 * nearest to these words* — and it is the answer the other stages are all arguing about.
 *
 * It is an OPERATOR surface (`#<query>` in the chat), never an agent tool. Raw neighbours with no
 * staleness label are exactly what an agent must not be handed: the stages this skips are the ones
 * that keep a confident-looking chunk from being cited as fact.
 *
 * Everything that can go wrong throws, named. A probe that returned an empty list for "no corpus",
 * "no vectors", "wrong embedding model" and "the endpoint is down" would make all four look like
 * "nothing is near your query", which is the one thing it must never say by accident.
 */

import { cosine, embedModel, embedQueryFor, liveVectors } from './embed.js';
import { openStore, type Chunk } from './store.js';

export interface ProbeHit {
  chunk: Chunk;
  /** Cosine against the query vector. 1 = same direction, 0 = unrelated. */
  score: number;
}

export interface ProbeResult {
  query: string;
  /** Which embedding model produced both sides of every comparison below. */
  model: string;
  /** Live vectors under that model — the population the hits were ranked out of. */
  searched: number;
  /** Chunks in this repo's corpus, including ones with no vector yet. */
  chunks: number;
  hits: ProbeHit[];
  ms: number;
}

/**
 * Top-`limit` nearest chunks to `query`, by cosine, in this repo's corpus.
 *
 * Throws — with the reason — when there is nothing to rank rather than returning an empty list.
 */
export async function probeEmbeddings(repoPath: string, query: string, limit = 5): Promise<ProbeResult> {
  const started = Date.now();
  const store = openStore(repoPath);
  if (!store.exists()) {
    throw new Error('no corpus for this repo — build one with: ayin indulge --domains "<what you are working on>"');
  }

  const model = embedModel();
  const chunks = store.chunks();
  // liveVectors already drops vectors whose chunk is gone (a rebuilt corpus keeps the old rows, and
  // they rank normally right up until they resolve to nothing). The model filter is the other half:
  // cosine between two models' vectors is noise that looks like a score.
  const vectors = liveVectors(store).filter((v) => v.model === model);
  if (vectors.length === 0) {
    throw new Error(`no vectors under "${model}" for this corpus (${chunks.length} chunk(s)) — run: ayin indulge --embed`);
  }

  const qv = await embedQueryFor(vectors, query, model);

  const byId = new Map(chunks.map((c) => [c.chunkId, c]));
  const hits = vectors
    .map((v) => ({ chunk: byId.get(v.chunkId), score: cosine(qv, v.vector) }))
    .filter((h): h is ProbeHit => Boolean(h.chunk))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  return { query, model, searched: vectors.length, chunks: chunks.length, hits, ms: Date.now() - started };
}
