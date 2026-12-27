/**
 * indulge/inject.ts — handing the agent what the corpus already knows about a file.
 *
 * The first retrieval site, and deliberately the narrowest one: when the agent reads a file, it gets
 * the answered questions about **that file**. No embedding, no vector search, no relevance threshold
 * to tune — chunks are already keyed by path (`entity.file`, `files[]`, every citation), so this is
 * an exact lookup. A lookup cannot return a plausible-but-unrelated chunk, which is the failure mode
 * every similarity score eventually produces.
 *
 * Three rules, each one load-bearing:
 *
 *   1. **Staleness is stated, never hidden.** Every chunk goes through `assessChunk` and carries its
 *      label. The corpus assists an agent that EDITS CODE, so it goes stale during the very session
 *      it is helping — an unlabelled stale chunk is a confident lie with a citation attached, and
 *      the citation makes it more believable, not less.
 *   2. **A small budget.** Two chunks. Every injected token costs a slice of the attention available
 *      to every other token in the prompt, including the hard constraints; this is a nudge toward
 *      what is already known, not a briefing.
 *   3. **It can be turned off.** Whether retrieval helps is a question to be measured by running the
 *      same task with it off, not settled by intuition. `/corpus off` is that switch.
 *
 * Injected into the tool RESULT rather than the system prompt, which means it also inherits the
 * window's observation masking: after a few messages it compresses to a stub on its own. Timely
 * rather than permanent, and it never churns the KV-cached prefix.
 */

import { byWords, combine } from './keyword.js';
import { isFlow, relatedFlows } from './related.js';
import { relative, resolve } from 'node:path';
import { log } from '../log.js';
import { currentTrace, trace } from '../trace.js';
import { isCorpusInjection } from '../modes.js';
import { chunksByIds, embedQueryFor, embedStats, hasUsableVectors, loadVectors, vectorSearch, liveVectors, QUERY_TIMEOUT_MS } from './embed.js';
import { buildLexicon, canGate, lookupNames, type NameHit } from './lexicon.js';
import { rerank, rerankCandidates, rerankEnabled, rerankFloor } from './rerank.js';
import { assessChunk, changedSince, onDisk } from './staleness.js';
import { citeLabel, openStore, type Chunk } from './store.js';

/** How many notes this repository's corpus holds and what about, for the system prompt. Null without a corpus. */
export function corpusSummary(repoPath: string): { notes: number; domains: string[] } | null {
  const store = openStore(repoPath);
  if (!store.exists()) return null;
  const chunks = store.chunks();
  if (!chunks.length) return null;
  const counts = new Map<string, number>();
  for (const d of chunks.flatMap(domainsOf)) counts.set(d, (counts.get(d) ?? 0) + 1);
  return { notes: chunks.length, domains: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([d]) => d) };
}

/** Two is a nudge; five is a briefing nobody asked for. */
const MAX_CHUNKS = 2;
/** Below this many lines, a read is a targeted peek — one chunk, or the note dwarfs the code. */
const NARROW_READ_LINES = 60;
/** An answer longer than this is clipped — the citation is there for the full story. */
const MAX_ANSWER_CHARS = 700;

/** A chunk's domains, whichever schema wrote it. Old corpora carry a single `domain`. */
export function domainsOf(chunk: Chunk): string[] {
  if (Array.isArray(chunk.domains) && chunk.domains.length) return chunk.domains;
  return chunk.domain ? [chunk.domain] : [];
}

/**
 * "Verify anything you act on" stood under every note, including ones just compared with the code and found
 * unchanged, so a session given the answer opened the same files to find it again.
 */
const HOW_FAR_TO_TRUST = 'A note marked "cited files unchanged" describes the code as it is now: build on it, and open '
  + 'the file for what the note leaves out or before editing it. Check any other note against the code first.';

/** How many of a chunk's cited lines fall inside the range actually being read. */
function overlapWith(chunk: Chunk, file: string, range?: LineRange): number {
  if (!range) return 0;
  let best = 0;
  for (const c of chunk.citations) {
    if (c.path !== file) continue;
    const lo = Math.max(c.startLine, range.startLine);
    const hi = Math.min(c.endLine, range.endLine);
    if (hi >= lo) best = Math.max(best, hi - lo + 1);
  }
  return best;
}

export interface LineRange { startLine: number; endLine: number }

/**
 * Chunks about this file, best first.
 *
 * Ordered by OVERLAP with the lines actually on screen, not by age. Ranking by recency was
 * measured wrong: reading lines 115-118 of a file surfaced a chunk about lines 277-287 first,
 * while the chunk citing 115-136 — the exact code being read — came second. The most recent
 * answer about a file is not the one about the part you are looking at.
 */
export function chunksForFile(repoPath: string, file: string, range?: LineRange): Chunk[] {
  // Same rule as corpusSearch: an audited-out chunk is not shown when a file is read either.
  const store = openStore(repoPath);
  if (!store.exists()) return [];
  const hits = store.chunks().filter((c) => c.qa?.verdict !== 'reject').filter((c) =>
    c.entity?.file === file || c.files.includes(file) || c.citations.some((x) => x.path === file));
  return hits.sort((a, b) => {
    const ov = overlapWith(b, file, range) - overlapWith(a, file, range);
    if (ov !== 0) return ov;
    return (b.createdAt || '').localeCompare(a.createdAt || '');   // tie-break: newer answer wins
  });
}

/**
 * The block appended to a `read_file` result, or null when there is nothing worth saying.
 *
 * Fresh chunks are preferred over stale ones — but a stale chunk is still offered when nothing
 * fresher exists, because "this was true on dev last week" is worth more than silence, provided it
 * says so.
 */
/**
 * WHAT INDULGE ALREADY ANSWERED ABOUT THE FILES A SEARCH FOUND.
 *
 * `corpusBlockFor` hangs off `read_file`, and measured over a full night the agent barely reads files:
 * One run made 900 rounds with 863 `bash` calls against 37 `read_file`. The knowledge we spent a
 * day building was invisible for 95% of everything it looked at, and it grepped past its own answers
 * for six hours.
 *
 * Takes the RANKED FILE LIST rather than the raw output, because the tool already knows which files it
 * matched and in what order — re-parsing its own text was how the first attempt missed single-file
 * searches entirely (`grep(pattern, path=x.py)` prints bare `43: def …` lines with no path prefix,
 * since there is no ambiguity to resolve).
 *
 * DELIBERATELY THINNER THAN A READ. A read is "show me this file" and earns several answers; a search
 * scans many, and full blocks for five files would put kilobytes behind every query.
 */
const SEARCH_NOTE_FILES = 5;

export function corpusNotesForFiles(repoPath: string, files: string[]): string {
  return traced('rag.searchNotes', { files: files.length }, () => corpusNotesForFilesInner(repoPath, files), (out) => ({ chunks: out ? (out.match(/^Q\. /gm) ?? []).length : 0, chars: out.length }));
}

function corpusNotesForFilesInner(repoPath: string, files: string[]): string {
  if (!isCorpusInjection() || files.length === 0) return '';
  const out: string[] = [];
  const present = onDisk(repoPath);
  for (const found of files.slice(0, SEARCH_NOTE_FILES)) {
    // Chunks are keyed by repo-relative path; grep reports whatever form its `path` was given in, and the
    // agent is told to use absolute ones — so every note was looked up by a key that cannot exist.
    const file = relative(repoPath, resolve(repoPath, found));
    const all = chunksForFile(repoPath, file);
    if (all.length === 0) continue;
    const usable = all.filter(present);
    if (usable.length === 0) continue;
    const chunk = usable[0];
    const answer = chunk.answer.length > MAX_ANSWER_CHARS
      ? `${chunk.answer.slice(0, MAX_ANSWER_CHARS)}…`
      : chunk.answer;
    out.push('');
    out.push(`${file} — ${usable.length} answered question(s) already`);
    out.push(`Q. ${chunk.question}`);
    out.push(answer);
  }
  if (out.length === 0) return '';
  log('INFO', 'corpus_notes_on_search', { files: String(out.length / 4) });
  return ['', '--- indulge already answered questions about these files ---']
    .concat(out)
    .concat(['', 'Ask corpus_search for more. Notes from an earlier pass, not the code.'])
    .join('\n');
}

export function corpusBlockFor(repoPath: string, file: string, range?: LineRange): string | null {
  return traced('rag.fileNotes', { file }, () => corpusBlockForInner(repoPath, file, range), (out) => ({ chunks: out ? (out.match(/^Q\. /gm) ?? []).length : 0, chars: out?.length ?? 0 }));
}

function corpusBlockForInner(repoPath: string, file: string, range?: LineRange): string | null {
  if (!isCorpusInjection()) return null;
  const all = chunksForFile(repoPath, file, range);
  if (all.length === 0) return null;

  // A chunk whose cited file is gone entirely tells the agent nothing it cannot see for itself.
  const usable = all.filter(onDisk(repoPath));
  if (usable.length === 0) return null;

  // Freshness breaks ties only — it must not drag an unrelated fresh chunk above the one that
  // cites the lines on screen. Bytes decide it here; the full label asks git, so only the notes shown get one
  // (95 notes on one file took 3 seconds).
  const moved = changedSince(repoPath);
  const rank = new Map(usable.map((c) => [c, { overlap: overlapWith(c, file, range), moved: Number(moved(c)) }]));
  usable.sort((a, b) => rank.get(b)!.overlap - rank.get(a)!.overlap || rank.get(a)!.moved - rank.get(b)!.moved);

  // A four-line peek should not come back with 2.7 KB of notes attached.
  const budget = range && (range.endLine - range.startLine + 1) <= NARROW_READ_LINES ? 1 : MAX_CHUNKS;

  const lines: string[] = ['', `--- what indulge already knows about ${file} (${usable.length} answered) ---`];
  for (const chunk of usable.slice(0, budget)) {
    const state = assessChunk(repoPath, chunk);
    const answer = chunk.answer.length > MAX_ANSWER_CHARS
      ? `${chunk.answer.slice(0, MAX_ANSWER_CHARS)}…`
      : chunk.answer;
    lines.push('');
    lines.push(state.label);
    lines.push(`Q. ${chunk.question}`);
    lines.push(answer);
    lines.push(`cited: ${chunk.citations.map((c) => `${citeLabel(c)}`).join(' · ')}`);
  }
  if (usable.length > budget) {
    lines.push('');
    lines.push(`(${usable.length - budget} more answered question(s) about this file — ask corpus_search for them.)`);
  }
  lines.push('');
  lines.push(HOW_FAR_TO_TRUST);
  return lines.join('\n');
}

/**
 * The PULL half: what the corpus has on a free-text query.
 *
 * Lexical, and openly so — question text, file path and answer body, scored by how many query terms
 * hit and weighted toward the question (that is what was actually asked). Phase 2's embeddings will
 * replace the scoring; the shape of the answer will not change.
 *
 * Staleness is labelled here too. A pulled chunk is exactly as dangerous as a pushed one.
 */
/**
 * WHAT THIS CORPUS ACTUALLY COVERS — the half a miss was never reporting.
 *
 * A corpus is built by pointing `indulge` at named DOMAINS, and it holds those and nothing else.
 * Nothing in a miss said so, so "nothing answers this" read as a fact about the subject rather than
 * about what was indexed — and a model acted on it exactly that way, asking a game repository's
 * corpus *"what tools does ayin have for unity projects"* and taking the empty answer as evidence.
 * Two different mistakes at once: the corpus is about the repo, never about ayin, and its silence
 * only ever means "not baked", never "not so".
 *
 * Counted from the chunks rather than from the run manifest: a domain that was asked for and yielded
 * nothing is not coverage, and re-runs accumulate manifests that no longer describe what is stored.
 */
function coverageNote(chunks: Array<{ domains?: string[]; domain?: string }>): string {
  const counts = new Map<string, number>();
  for (const c of chunks) {
    for (const d of (c.domains?.length ? c.domains : [c.domain ?? ''])) {
      if (d) counts.set(d, (counts.get(d) ?? 0) + 1);
    }
  }
  if (!counts.size) return '';
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const shown = top.slice(0, 10).map(([d, n]) => `${d} (${n})`).join(' · ');
  return `\nThis corpus was built for THIS REPOSITORY, over these domains and nothing else`
    + `${top.length > 10 ? ` (${top.length} in all, commonest first)` : ''}:\n  ${shown}\n`
    + `A question outside them is unanswered here because it was never indexed — that is not evidence `
    + `about the answer. Ask ayin_help about ayin's own tools; this holds only what indulge read in `
    + `this repository.`;
}

/** How deep each ranking is read before the two are combined. */
const RANK_DEPTH = 100;

/** `shown` holds the notes earlier lookups of the same turn returned: they are skipped, and these are added. */
export async function corpusSearch(repoPath: string, query: string, limit = PROMPT_INJECT_LIMIT, shown = new Set<string>()): Promise<string> {
  return tracedAsync('rag.search', { query: query.slice(0, 200), limit }, () => corpusSearchInner(repoPath, query, limit, shown), searchMeasure);
}

async function corpusSearchInner(repoPath: string, query: string, limit: number, shown: Set<string>): Promise<string> {
  const store = openStore(repoPath);
  if (!store.exists()) {
    return 'No corpus for this repo yet — nothing has been indexed, which says nothing about the '
      + 'subject you asked about. This tool only ever answers from what a previous `ayin indulge` run '
      + 'read IN THIS REPOSITORY; it is not documentation about ayin or its tools (ask ayin_help for '
      + 'that).\nBuild one with: ayin indulge --domains "<what you are working on>"';
  }
  const terms = query.toLowerCase().split(/[^\p{L}\p{N}_.]+/u).filter((t) => t.length > 2);
  if (terms.length === 0) return 'Query too short to search on.';

  // ── cheap pass first: does the query NAME something? ──
  // An exact symbol or file match is not "probably relevant" — it is the thing that was asked
  // about, and it costs no model. Chunks carrying a matched name become the candidate set;
  // everything else is out of the race rather than merely out-ranked.
  // Rejected chunks never reach a prompt. The audit's whole purpose is that a chunk it condemned
  // stops being retrieved — leaving them in and merely marking them would mean the corpus still
  // hands the agent something already judged not worth reading.
  // A note on a deleted file is history. Ranked with the rest it took slots from notes on code that exists
  // (a third of one corpus, built on other branches), so it is searched only when nothing else is left.
  const kept = store.chunks().filter((c) => c.qa?.verdict !== 'reject' && !shown.has(c.chunkId));
  const here = kept.filter(onDisk(repoPath));
  const all = here.length ? here : kept;
  const named = lookupNames(buildLexicon(all), query);

  // Only a STRONG name match may restrict the field. Measured: "how does it figure out where the
  // speech bubble points" fuzzy-matched the symbol `pathPoints` on the word "points", which then
  // gated the candidate set — so the chunk that actually answers it (the tail apex) was never
  // considered. An exact name is evidence; a fuzzy hit on an English word is a coincidence.
  const STRONG = 0.9;
  // …and a name that is a single common word may BOOST but never GATE, however exact the match.
  // `canGate` carries the reasoning and the four words that retired the denylist that used to live
  // here. Restriction is now decided by the SHAPE of the name rather than by a list of the English
  // words someone has been bitten by so far.
  const gating = named.filter((n) => n.score >= STRONG && canGate(n.handle));
  const strongIds = new Set(gating.flatMap((n) => [...n.handle.chunkIds]));
  const namedIds = new Set(named.flatMap((n) => [...n.handle.chunkIds]));   // weak hits still BOOST
  const pool = strongIds.size ? all.filter((c) => strongIds.has(c.chunkId)) : all;

  // ── vector pass, when the corpus has vectors from the model configured right now ──
  // Names narrowed the field; cosine ranks what survived. If the
  // endpoint is down or nothing is embedded, fall through to lexical rather than failing the tool.
  let vectorNote: string | undefined;
  /**
   * WHAT THE SEMANTIC PASS SAID WHEN IT SAID NO — carried down to the literal pass below rather than
   * returned on the spot. See the below-floor branch.
   */
  let belowFloor = '';
  if (hasUsableVectors(store)) {
    try {
      const live = new Set(all.map((c) => c.chunkId));
      const vectors = liveVectors(store).filter((v) => live.has(v.chunkId));
      const qv = await embedQueryFor(vectors, query);
      // A WIDER NET WHEN A RERANKER WILL NARROW IT. The cheap stages only have to get the answer
      // into the shortlist; measured, the right chunk for an assembly question sat at cosine #25, so
      // asking cosine for `limit` and stopping there is what buried it.
      const wide = rerankEnabled() ? Math.max(limit, rerankCandidates()) : limit;
      const hits = vectorSearch(vectors, qv, {
        limit: Math.max(wide, RANK_DEPTH),
        within: strongIds.size ? strongIds : undefined,
      });
      if (hits.length) {
        const ordered = chunksByIds(all, combine(hits.map((h) => h.chunkId), byWords(pool, query, RANK_DEPTH)).slice(0, wide));
        if (!rerankEnabled()) {
          return render(repoPath, store, all, shown, ordered.slice(0, limit), query, named, 'semantic');
        }
        const scored = await rerank(query, ordered.map((c) => `${c.question}\n\n${c.answer}`));
        // Fails open: no reranker, no reordering, and cosine's order stands.
        if (!scored.length) {
          return render(repoPath, store, all, shown, ordered.slice(0, limit), query, named, 'semantic');
        }
        const floor = rerankFloor();
        const kept = scored.filter((h) => h.score >= floor).slice(0, limit);
        // NOTHING CLEARED THE FLOOR IS AN ANSWER. Cosine cannot say this — its relevant and
        // irrelevant bands are 0.017 apart — and returning the best of a bad shortlist is how a
        // corpus launders a guess into a citation. Saying so is the whole reason this stage exists.
        if (!kept.length) {
          /**
           * AND NAME WHAT IT DOES HOLD NEARBY. A refusal that reports only a number leaves the caller
           * guessing whether a different phrasing would land — reported verbatim: *"honest but leaves
           * me guessing whether a slightly different phrasing would have hit. A hint of what the
           * corpus covers would help me phrase the query."* So the closest few are listed as
           * QUESTIONS, never as answers: they did not clear the floor, and printing their answers
           * here would be the laundering this branch exists to prevent.
           */
          /**
           * A CANDIDATE THAT SCORED ZERO IS NOT A NEAR MISS. Listing the three "closest" questions
           * helps when the query nearly landed; on a query the corpus has no purchase on at all they
           * are arbitrary, and reported as such — *"so far off they add nothing"*. Under this the
           * coverage note is the honest answer on its own: not what is nearby, but what is here.
           */
          /**
           * ENOUGH PRECISION TO TELL THE TWO CASES APART. `toFixed(2)` prints 0.00 for a candidate
           * scored 0.004 and for one scored 0.0000, and those are not the same situation: on "Toast
           * fade timer how long does a toast stay on screen" the three listed at "0.00" were
           * *"Under what condition does the timer callback trigger a FadeOut call"* and two more
           * about exactly that — plainly relevant, and printed with a number that says worthless.
           * The filter below tests the raw score while the display rounded it, so a real near miss
           * and arbitrary noise came out looking identical.
           */
          const near = scored.slice(0, 3).filter((h) => h.score > 0)
            .map((h) => `    ${h.score < 0.01 ? h.score.toExponential(1) : h.score.toFixed(2)}  ${ordered[h.index].question}`)
            .join('\n');
          belowFloor = `Nothing in the corpus answers "${query}" by MEANING.`
            + ` ${scored.length} candidate(s) were considered and the closest scored`
            + ` ${scored[0].score < 0.01 ? scored[0].score.toExponential(1) : scored[0].score.toFixed(2)}`
            + ` against a floor of ${floor} — the floor is what separates an answer that may be cited`
            + ` from one that may not.`
            + ` The corpus holds ${store.totals().chunks} answered question(s) for this repo.\n`
            + (near
              // NOT "none of these answers you" — THE RERANKER SAID THAT, and on the measured case it
              // was wrong: three questions about a toast's fade timer, for a question about a toast's
              // fade timer, all under the floor. Their answers stay hidden, because a score below the
              // floor cannot be presented as a citation; what the message must not also do is assert
              // they are irrelevant, which is a claim the floor does not support either.
              ? `The nearest it holds, none of which cleared the floor — their answers are withheld for `
                + `that reason alone, not because they are known to be wrong. Ask again naming one of `
                + `these if it is what you meant:\n${near}\n`
              : 'Nothing scored above zero, so there is no near miss to point at.\n');
          /**
           * AND THEN ASK THE LITERAL QUESTION, because the two passes fail differently.
           *
           * The lexical scorer below — question text, file paths, answer body, plus a strong bonus for
           * a name the query actually spells — has been in this function all along, reachable only
           * when the semantic pass THREW. A pass that RAN and rejected everything is the far commoner
           * case, and it returned on the spot: so a query naming a type outright got nothing back.
           * Measured on "RewardHandlerBase Dispose contract" — 0.03 against a floor of 0.1, in a
           * corpus that plainly holds RewardHandlerBase facts. The reranker scores prose against prose
           * and has no special regard for an identifier; substring matching has nothing else.
           *
           * The floor still stands — nothing under it is ever cited as a semantic answer. The query is
           * simply asked a second way. A hit is labelled `keyword` and says why it fell through, so it
           * cannot be read as the corpus agreeing about meaning.
           */
        }
        // Only when something actually cleared the floor. Below it, control falls past this to the
        // literal pass — rendering an EMPTY `kept` here printed "0 of 921 chunk(s) match [semantic]",
        // which is the shape of an answer wrapped around nothing.
        if (kept.length) {
          return render(repoPath, store, all, shown, kept.map((h) => ordered[h.index]), query, named, 'semantic');
        }
      }
    } catch (e) {
      // SAY WHY, ON SCREEN. This catch hid a real failure for four rounds of debugging: the search
      // printed `[keyword]` with no hint that the semantic pass had been attempted and failed, so a
      // wrong answer read as a bad corpus. Lexical is still a fine fallback — a silent one is not.
      // A timeout is the case the operator most needs named: it means the embedding endpoint is slow
      // or busy, which is a fact about the machine, not about this corpus.
      const msg = e instanceof Error ? e.message : String(e);
      const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      log('WARN', 'corpus_vector_pass_failed', { error: msg, timedOut });
      vectorNote = timedOut
        ? `semantic pass gave up after ${Math.round(QUERY_TIMEOUT_MS / 1000)}s (embedding endpoint slow or busy)`
        : `semantic pass failed: ${msg}`;
    }
  }

  const scored = pool.map((c) => {
    const q = c.question.toLowerCase();
    const body = c.answer.toLowerCase();
    const paths = [c.entity?.file ?? '', ...c.files].join(' ').toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (q.includes(t)) score += 3;        // it is a question — matching the question matters most
      if (paths.includes(t)) score += 2;    // a path is a precise handle
      if (body.includes(t)) score += 1;
    }
    // A named hit outranks any amount of word overlap: it is a different KIND of evidence.
    if (namedIds.has(c.chunkId)) score += 10;
    return { chunk: c, score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);

  if (scored.length === 0) {
    return belowFloor
      ? `${belowFloor}Nor does any chunk contain those words literally.\n${coverageNote(all)}`
      : `Nothing in the corpus matches "${query}". It holds ${store.totals().chunks} answered `
        + `question(s) for this repo.\n${coverageNote(all)}`;
  }

  const why = belowFloor
    ? 'nothing cleared the semantic floor, so these are LITERAL matches on the words you used'
    : vectorNote;
  const body = render(repoPath, store, all, shown, scored.map((s2) => s2.chunk), query, named, 'keyword', why);
  return belowFloor ? `${belowFloor}\n${body}` : body;
}

/** One rendering for both passes — the agent should not be able to tell which found the chunk. */
function render(
  repoPath: string, store: ReturnType<typeof openStore>, all: Chunk[], shown: Set<string>, chunks: Chunk[],
  query: string, named: NameHit[], how: 'semantic' | 'keyword', why?: string,
): string {
  // Only names that actually decided the result are named. Reporting a weak fuzzy hit as "matched
  // on: pathPoints" when the answer came from semantics tells the agent something untrue about why
  // it is looking at this chunk.
  for (const c of chunks) shown.add(c.chunkId);
  const matchedNames = named.filter((n) => n.score >= 0.9).slice(0, 3).map((n) => n.handle.raw).join(', ');
  const out: string[] = [
    `${chunks.length} of ${store.totals().chunks} chunk(s) match "${query}" [${how}]`
    + (why ? ` — ${why}` : '') + (matchedNames ? ` (matched on: ${matchedNames})` : '') + ':',
  ];
  /**
   * A CHUNK ABOUT A DELETED FILE GOES LAST AND SAYS SO FIRST.
   *
   * The injection path above already refuses these outright — `state !== 'missing'`, twice — because
   * an answer describing code that no longer exists is not evidence. The TOOL never applied the same
   * judgement, so a search could open with a confident answer citing a file that has been gone for
   * weeks. Reported verbatim: *"The first hit cited ScoreEdit.cs which no longer exists."*
   *
   * Not filtered, because this tool is driven by someone who asked, and silently dropping the only
   * hit makes "why does it find nothing" unanswerable. Demoted and marked instead: it cannot lead,
   * and the reason arrives before the answer rather than inside a label that reads like the other
   * four staleness labels.
   */
  const assessed = chunks.map((chunk) => ({ chunk, state: assessChunk(repoPath, chunk) }));
  const gone = assessed.filter((a) => a.state.state === 'missing');
  for (const { chunk, state } of [...assessed.filter((a) => a.state.state !== 'missing'), ...gone]) {
    out.push('');
    if (state.state === 'missing') {
      out.push(`!! THE CODE THIS DESCRIBES IS GONE — ${state.gone.join(', ')} `
        + 'no longer exist(s) in this checkout. Read it as history, never as a description of the '
        + 'current code, and do not cite it.');
    }
    out.push(state.label);
    out.push(`Q. ${chunk.question}`);
    // A path cut in the middle has lost its end, which is what was asked about.
    out.push(chunk.answer.length > MAX_ANSWER_CHARS && !isFlow(chunk) ? `${chunk.answer.slice(0, MAX_ANSWER_CHARS)}\u2026` : chunk.answer);
    out.push(`cited: ${chunk.citations.map((c) => `${citeLabel(c)}`).join(' \u00b7 ')}`);
  }
  const next = relatedFlows(all.filter((c) => !shown.has(c.chunkId)), chunks);
  if (next.length) {
    out.push('');
    out.push('Paths through the same code; corpus_search with one of these questions shows it:');
    for (const c of next) out.push(`- ${c.question}`);
  }
  out.push('');
  out.push(gone.length
    ? `${gone.length} of these notes describe files that are gone. ${HOW_FAR_TO_TRUST}`
    : HOW_FAR_TO_TRUST);
  return out.join('\n');
}


// ── the prompt-level sites: what the operator asked for with /embed ──────────────
//
// Retrieval on a USER PROMPT is opt-in, because a prompt is a much worse retrieval key than a file
// path: a large share of turns are `continue`, `yes`, `now the other one`, and embedding those
// returns noise with a confident score. The operator knows their intent; a cosine value guesses at
// it. The FIRST prompt of a session is the exception — it states the task, which is the one moment
// the query is reliably worth embedding.
//
// Lifetime is the TURN, not the session. The block is set before the loop and cleared after, so it
// survives every round of that turn (where the plan forms) without pinning itself into the prefix
// of every later turn, where the task has usually moved on.

let pending: string | null = null;

/** Hold a retrieved block for the turn about to run. */
export function setPendingCorpus(block: string | null): void { pending = block; }

/** Read it without consuming — the same turn spans many rounds. */
export function pendingCorpus(): string | null { return pending; }

export function clearPendingCorpus(): void { pending = null; }

/**
 * Retrieve for a user prompt, or return null when there is nothing useful to add.
 *
 * Short and anaphoric prompts are skipped outright: "continue" and "yes" carry no query, and a
 * retrieval keyed on them is noise dressed as evidence.
 */
/** Enough to carry the repro snippet, which is where the identifiers usually are. */
const QUERY_SOURCE_CHARS = 1800;
/** Per question: 3 notes held 49% of the facts an answer needs, 8 held 67%, for about 1,000 more tokens. */
const PROMPT_INJECT_LIMIT = 8;

/** A prompt this long states a task (a pasted ticket, a spec), wherever in the session it comes. */
const TASK_PROMPT_CHARS = 400;

/** Is this prompt worth a lookup nobody asked for? The first of a session, or one that states a task. */
export function promptStatesTask(prompt: string, nth: number): boolean {
  return nth === 1 || prompt.trim().length >= TASK_PROMPT_CHARS;
}

/** A message asks about several things; more lookups than this is a briefing. */
const MAX_QUESTIONS = 3;

/** The questions in a reply, one per line. Null when it says NONE. */
export function readQuestions(said: string): string[] | null {
  if (/^\W*NONE\W*$/.test(said)) return null;
  return said.split('\n').map((l) => l.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim())
    .filter((l) => l.split(/\s+/).length > 2 && l.length <= 300).slice(0, MAX_QUESTIONS);
}

/**
 * ASK THE MODEL WHAT TO LOOK UP, THEN LOOK UP EACH THING ON ITS OWN.
 *
 * It used to be one query: a list of identifiers guessed from the message. Seen in a real session: a message
 * on five topics got one lookup, four of the eight notes were about the same unrelated popup, and the guess
 * contained class names that do not exist. Notes are stored as questions, so questions find them.
 *
 * NONE means there is nothing to look up. Fail-soft: if the call errors or returns nothing usable, the message
 * itself is the query.
 */
async function lookupQuestions(prompt: string): Promise<string[]> {
  try {
    // IMPORTED LAZILY, ON PURPOSE. A top-level import of '../llm/manager.js' pulls its module
    // initialisation into every consumer of inject.ts, and `budget.ts` sizes its char budget from that
    // module's `activeContextTokens()` — check:indulge went from green to three failures about window
    // budgeting the moment the import was added, with no behavioural change to retrieval at all.
    const { llmCall } = await import('../llm/manager.js');
    const { getPrompt } = await import('../prompts.js');
    const said = await llmCall(getPrompt('corpusQuery', { TASK: prompt.slice(0, QUERY_SOURCE_CHARS) }));
    const asked = readQuestions(said);
    if (!asked) return [];
    if (!asked.length) return [prompt];
    log('INFO', 'corpus_questions', { questions: asked.join(' | ').slice(0, 400) });
    return asked;
  } catch (err) {
    log('WARN', 'corpus_questions_failed', { error: err instanceof Error ? err.message : String(err) });
    return [prompt];
  }
}

/**
 * What retrieval for the operator's prompt cost and returned — handed to the turn's model calls as their
 * `embeddings` option, so every generation in the trace says what RAG put into its prompt.
 */
export interface PromptRagStats { chunks: number; chars: number; retrieveMs: number; embedCalls: number; embedMs: number; embedModel: string }
let pendingStats: PromptRagStats | null = null;
/** Stats for the block `setPendingCorpus` holds; zeros when nothing was injected. */
export function pendingCorpusStats(): PromptRagStats {
  return pending && pendingStats ? pendingStats : { chunks: 0, chars: 0, retrieveMs: 0, embedCalls: 0, embedMs: 0, embedModel: '' };
}

export async function corpusForPrompt(repoPath: string, prompt: string): Promise<string | null> {
  const before = embedStats();
  const started = Date.now();
  const out = await tracedAsync('rag.prompt', { words: prompt.trim().split(/\s+/).length }, () => corpusForPromptInner(repoPath, prompt), (o) => ({ chunks: o ? searchMeasure(o).chunks : 0, chars: o?.length ?? 0 }));
  const after = embedStats();
  pendingStats = {
    chunks: out ? searchMeasure(out).chunks : 0, chars: out?.length ?? 0, retrieveMs: Date.now() - started,
    embedCalls: after.calls - before.calls, embedMs: after.ms - before.ms, embedModel: after.model,
  };
  return out;
}

/** `corpusSearch` returns text; each header in it says `N of M chunk(s) match "q" [mode]`. */
function searchMeasure(out: string): { chunks: number; chars: number; mode?: string } {
  const chunks = [...out.matchAll(/^(\d+) of \d+ chunk/gm)].reduce((n, m) => n + Number(m[1]), 0);
  const mode = /\[([a-z+ -]+)\]/.exec(out)?.[1];
  return { chunks, chars: out.length, ...(mode ? { mode } : {}) };
}

/**
 * A retrieval as a trace node (`trace.ts`, kind `retrieval`) — nested under whatever is current, so a
 * lookup made inside grep or read_file sits under that tool call — and its yield added to the current
 * node as `rag.calls` / `rag.chunks` / `rag.chars`, so the CALL says how much RAG it carried.
 */
function traced<T>(name: string, attrs: Record<string, string | number>, fn: () => T, measure: (out: T) => { chunks: number; chars: number; mode?: string }): T {
  const caller = currentTrace();
  const t = trace(name, { kind: 'retrieval', attrs });
  try {
    const out = fn();
    note(t, caller, measure(out));
    return out;
  } catch (err) {
    t.fail(err instanceof Error ? err.message : String(err));
    t.release(undefined, 'error');
    throw err;
  }
}

async function tracedAsync<T>(name: string, attrs: Record<string, string | number>, fn: () => Promise<T>, measure: (out: T) => { chunks: number; chars: number; mode?: string }): Promise<T> {
  const caller = currentTrace();
  const t = trace(name, { kind: 'retrieval', attrs });
  try {
    const out = await t.run(fn);
    note(t, caller, measure(out));
    return out;
  } catch (err) {
    t.fail(err instanceof Error ? err.message : String(err));
    t.release(undefined, 'error');
    throw err;
  }
}

function note(t: ReturnType<typeof trace>, caller: ReturnType<typeof currentTrace>, m: { chunks: number; chars: number; mode?: string }): void {
  if (m.mode) t.set('mode', m.mode);
  t.release({ chunks: m.chunks, chars: m.chars });
  caller.count('rag.calls');
  caller.count('rag.chunks', m.chunks);
  caller.count('rag.chars', m.chars);
}

async function corpusForPromptInner(repoPath: string, prompt: string): Promise<string | null> {
  const words = prompt.trim().split(/\s+/).filter(Boolean);
  if (words.length < 3) return null;
  const store = openStore(repoPath);
  if (!store.exists() || store.totals().chunks === 0) return null;
  const questions = await lookupQuestions(prompt);
  const shown = new Set<string>();
  const found: string[] = [];
  for (const q of questions) {
    const out = await corpusSearch(repoPath, q, PROMPT_INJECT_LIMIT, shown);
    if (!/^No corpus|^Nothing in the corpus|^Query too short/.test(out)) found.push(out);
  }
  return found.length ? found.join('\n\n') : null;
}
