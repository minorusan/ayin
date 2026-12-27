/**
 * indulge/flows.ts — one note per PATH through the code, from its trigger to its last effect.
 *
 * `notes.ts` writes about what a group of files holds. "What happens after the grand prize is claimed" runs
 * through more files than a group has, and no note held it: on blind questions a search found 31% of the
 * facts such an answer needs, 50% with these and 65% once search also went by words. docs/INDULGE.md has the measurement.
 *
 * TWO STEPS OVER ONE AREA. An area is as many related files as the model can hold. It is read once: first
 * for the list of its flows, then for their answers a few at a time. The sources open every prompt and are
 * identical, so only the first call of an area reads them.
 *
 * THE LIST IS KEPT (`flows.json` in the corpus). That is what makes this resumable, and what lets a changed
 * file cost only the flows that cite it: the questions stand, and the answers whose code moved are rewritten
 * in place.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { activeModelId } from '../llm/manager.js';
import { ensureToolRuntime } from '../tool-wiring.js';
import { toolLlm, toolPrompts } from '../tools/runtime.js';
import { cutAreas } from './areas.js';
import { buildSources, citationsFromJson, repoProvenance } from './answer.js';
import { contextTokens } from './budget.js';
import type { SourceFile } from './notes.js';
import { cleanQuestion } from './questions.js';
import { assessChunk } from './staleness.js';
import { blobSha, chunkId, questionId, type Chunk, type IndulgeStore } from './store.js';

ensureToolRuntime();

/** Filed with the other notes on how the code behaves; `ext.flow` is what marks a path. */
const CATEGORY = 'functionality';
/** Source characters per token of window: about half of it, which leaves room for the listing. */
const CHARS_PER_WINDOW_TOKEN = 1.6;
/** One flow for about this much source. */
const CHARS_PER_FLOW = 8_000;
const MIN_FLOWS = 4;
const MAX_FLOWS = 60;
const FLOWS_PER_CALL = 4;
const MAX_ANSWER_CHARS = 1_200;

export interface Flow { q: string; from: string; to: string; chunkId?: string }
/** `near`: files of other areas read along with these; their own area lists what starts in them. */
interface Area { files: string[]; near?: string[]; flows: Flow[] }

const fileOf = (store: IndulgeStore): string => join(store.dir, 'flows.json');

export function readAreas(store: IndulgeStore): Area[] {
  if (!existsSync(fileOf(store))) return [];
  return (JSON.parse(readFileSync(fileOf(store), 'utf-8')) as { areas: Area[] }).areas;
}

function saveAreas(store: IndulgeStore, areas: Area[]): void {
  mkdirSync(store.dir, { recursive: true });
  const tmp = `${fileOf(store)}.tmp`;
  writeFileSync(tmp, JSON.stringify({ areas }, null, 1));
  renameSync(tmp, fileOf(store));
}

export function parseFlows(reply: string): Flow[] {
  const out: Flow[] = [];
  for (const m of reply.matchAll(/\{[^{}]*"q"[^{}]*\}/g)) {
    try {
      const f = JSON.parse(m[0]) as Partial<Flow>;
      const q = cleanQuestion(String(f.q ?? ''));
      if (q && !out.some((o) => o.q === q)) out.push({ q, from: String(f.from ?? ''), to: String(f.to ?? '') });
    } catch { /* a torn entry */ }
  }
  return out;
}

/** Entry by entry, so a reply that was cut off still yields what it finished. */
export function parseAnswers(reply: string): Array<{ at: number; a: string; cite: string }> {
  const out: Array<{ at: number; a: string; cite: string }> = [];
  const entry = /"id"\s*:\s*"f(\d+)"\s*,\s*"a"\s*:\s*("(?:[^"\\]|\\.)*")\s*,\s*"cite"\s*:\s*(\[[\s\S]*?\])/g;
  for (const m of reply.matchAll(entry)) {
    try { out.push({ at: Number(m[1]), a: JSON.parse(m[2]) as string, cite: m[3] }); } catch { /* a torn string */ }
  }
  return out;
}

export interface FlowsOptions {
  store: IndulgeStore;
  repoPath: string;
  /** Files that must be in some area. Empty: only finish and refresh the areas there are. */
  files: string[];
  limit?: number;
  onStatus?: (note: string) => void;
  /** Flows, of all known so far; `current` names the area. */
  onProgress?: (done: number, total: number, current: string) => void;
  shouldStop?: () => boolean;
  ask?: (prompt: string) => Promise<string>;
  areaChars?: number;
}

export interface FlowsReport { areas: number; calls: number; written: number; unproven: number; failedCalls: number; stopped: boolean }

export async function writeFlows(opts: FlowsOptions): Promise<FlowsReport> {
  const { store, onStatus, onProgress, shouldStop } = opts;
  const repoPath = resolve(opts.repoPath);
  const ask = opts.ask ?? ((prompt: string) => toolLlm().ask([{ role: 'user', content: prompt }]));
  const report: FlowsReport = { areas: 0, calls: 0, written: 0, unproven: 0, failedCalls: 0, stopped: false };
  const prompts = toolPrompts('indulge');

  // Areas already cut keep their files: cutting again after an edit would list everything anew.
  const areas = readAreas(store);
  const placed = new Set(areas.flatMap((a) => a.files));
  const fresh: SourceFile[] = [];
  for (const path of [...new Set(opts.files)].sort()) {
    if (placed.has(path) || !existsSync(join(repoPath, path))) continue;
    fresh.push({ path, text: readFileSync(join(repoPath, path), 'utf-8') });
  }
  const size = opts.areaChars ?? Math.round(contextTokens() * CHARS_PER_WINDOW_TOKEN);
  for (const cut of cutAreas(fresh, size)) areas.push({ ...cut, flows: [] });
  if (fresh.length) saveAreas(store, areas);

  const domains = new Map<string, string[]>();
  for (const f of store.files()) domains.set(f.path, [...(domains.get(f.path) ?? []), f.domain]);
  const provenance = repoProvenance(repoPath);
  const chunks = new Map(store.chunks().map((c) => [c.chunkId, c]));

  /** What a flow is asked under: its question, and the code its present answer cites as it is now. */
  const keyOf = (f: Flow): string => {
    const old = f.chunkId ? chunks.get(f.chunkId) : undefined;
    const now = (old?.citations ?? []).map((c) => {
      const p = join(repoPath, c.path);
      return existsSync(p) ? blobSha(readFileSync(p)) : 'gone';
    });
    return `flow:${createHash('sha1').update([f.q, ...now].join('\0')).digest('hex').slice(0, 16)}`;
  };
  const due = (f: Flow, asked: ReadonlySet<string>, file: string): boolean => {
    const old = f.chunkId ? chunks.get(f.chunkId) : undefined;
    if (old) {
      const s = assessChunk(repoPath, old);
      // Uncommitted code is about to change again.
      if (s.state === 'fresh' || s.uncommitted) return false;
    }
    return !asked.has(`${file}||${keyOf(f)}`);
  };

  const askedAtStart = store.askedKeys();
  const total = (): number => areas.reduce((n, a) => n + (a.flows.length || flowsFor(a)), 0);
  const flowsFor = (a: Area): number => {
    const chars = a.files.reduce((n, p) => n + (existsSync(join(repoPath, p)) ? readFileSync(join(repoPath, p)).length : 0), 0);
    return Math.min(MAX_FLOWS, Math.max(MIN_FLOWS, Math.round(chars / CHARS_PER_FLOW)));
  };
  let done = 0;

  for (const [n, area] of areas.entries()) {
    if (shouldStop?.()) { report.stopped = true; break; }
    if (report.written >= (opts.limit ?? Infinity)) break;
    const label = `area ${n + 1}/${areas.length}`;
    const head = area.files[0];
    if (area.flows.length && !area.flows.some((f) => due(f, askedAtStart, head))) { done += area.flows.length; continue; }
    report.areas++;
    const sources = buildSources(repoPath, [...area.files, ...(area.near ?? [])].filter((p) => existsSync(join(repoPath, p))), Infinity);

    if (!area.flows.length) {
      onStatus?.(`${label}: reading ${area.files.length} file(s), listing their flows`);
      onProgress?.(done, total(), label);
      try {
        area.flows = parseFlows(await ask(prompts.get('flowList', { SOURCES: sources, MAX: String(flowsFor(area)) })));
      } catch (err) {
        report.failedCalls++;
        onStatus?.(`${label}: listing failed: ${String(err).slice(0, 120)}`);
        continue;
      }
      report.calls++;
      if (!area.flows.length) { report.failedCalls++; onStatus?.(`${label}: the reply held no flows`); continue; }
      saveAreas(store, areas);
      onStatus?.(`${label}: ${area.flows.length} flow(s)`);
    }

    const todo = area.flows.filter((f) => due(f, askedAtStart, head));
    done += area.flows.length - todo.length;
    for (let i = 0; i < todo.length; i += FLOWS_PER_CALL) {
      if (shouldStop?.()) { report.stopped = true; break; }
      if (report.written >= (opts.limit ?? Infinity)) break;
      onProgress?.(done, total(), label);
      const batch = todo.slice(i, i + FLOWS_PER_CALL);
      let reply: string;
      try {
        reply = await ask(prompts.get('flowNotes', {
          SOURCES: sources,
          FLOWS: batch.map((f, k) => `- f${k}: ${f.q}${f.from ? ` (from ${f.from} to ${f.to})` : ''}`).join('\n'),
        }));
      } catch (err) {
        // Not marked as asked: the next run asks again.
        report.failedCalls++;
        onStatus?.(`${label}: call failed: ${String(err).slice(0, 120)}`);
        continue;
      }
      report.calls++;
      const answers = parseAnswers(reply);
      let written = 0;
      for (const [k, flow] of batch.entries()) {
        const asked = keyOf(flow);
        const got = answers.find((a) => a.at === k);
        const citations = got ? citationsFromJson(repoPath, got.cite).citations : [];
        if (got?.a.trim() && citations.length) {
          const old = flow.chunkId ? chunks.get(flow.chunkId) : undefined;
          // Rewritten in place: the new first citation may be another file, and the note is still this flow.
          const qid = old?.questionId ?? questionId(flow.q, citations[0].path, null);
          const id = old?.chunkId ?? chunkId(store.key, citations[0].path, null, CATEGORY, qid);
          if (!old) store.addQuestion({ id: qid, file: citations[0].path, entity: null, category: CATEGORY, text: flow.q, status: 'answered' });
          const cited = [...new Set(citations.map((c) => c.path))];
          const chunk: Chunk = {
            chunkId: id, questionId: qid, repoKey: store.key,
            domains: [...new Set(cited.flatMap((p) => domains.get(p) ?? []))],
            question: flow.q, answer: got.a.trim().slice(0, MAX_ANSWER_CHARS), files: cited, citations,
            entity: null, category: CATEGORY, model: activeModelId() || 'unknown',
            branch: provenance.branch || undefined, commit: provenance.commit || undefined,
            createdAt: new Date().toISOString(), sourceSha: blobSha(readFileSync(join(repoPath, citations[0].path))),
            ext: { flow: { from: flow.from, to: flow.to } },
          };
          store.saveChunk(chunk);
          chunks.set(id, chunk);
          flow.chunkId = id;
          written++;
        } else {
          report.unproven++;
        }
        store.markAsked(head, null, asked);
      }
      saveAreas(store, areas);
      report.written += written;
      done += batch.length;
      onStatus?.(`${label}: ${written} of ${batch.length} written`);
    }
    if (report.stopped) break;
  }
  onProgress?.(done, total(), '');
  return report;
}
