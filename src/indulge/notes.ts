/**
 * indulge/notes.ts — notes written from RELATED FILES TOGETHER, question and answer in one reply.
 *
 * The per-file path (`questions.ts`, then `answer.ts`) was built for a window that held one file. Its notes
 * are true and small: what one method returns, what one constructor stores. A developer asks how a thing
 * works, and that runs through several files, so the parts of one answer lay scattered over many notes.
 * docs/INDULGE.md has the measurement.
 *
 * ONE PROMPT PREFIX PER GROUP. The sources come first and are identical in every call of a group; what
 * follows them is shorter than the ~512 tokens a hybrid model can step back, so only the first call of a
 * group reads them.
 *
 * RESUME is per part of a group. Grouping depends only on the files, so a restarted run cuts the same
 * parts and skips those already in the asked log.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { activeModelId } from '../llm/manager.js';
import { ensureToolRuntime } from '../tool-wiring.js';
import { toolLlm, toolPrompts } from '../tools/runtime.js';
import { buildSources, citationsFromJson, repoProvenance } from './answer.js';
import { contextTokens } from './budget.js';
import { cleanQuestion } from './questions.js';
import { blobSha, chunkId, questionId, type IndulgeStore } from './store.js';

ensureToolRuntime();

/** What the notes are filed under: how the code behaves, which is also the category `explore` reads. */
const CATEGORY = 'functionality';
/** Source characters per group. Bigger did not find more; see docs/INDULGE.md. */
const GROUP_CHARS = 40_000;
/** Below this window a group and its reply do not fit, and the per-file path is used. */
const MIN_CONTEXT_TOKENS = 32_000;
/** Source characters one call is asked to cover, and how many notes it may write about them. */
const PART_CHARS = 22_000;
const NOTES_PER_PART = 25;
/** A part ends at a file's end unless at least this much of the file is in it. */
const MIN_PIECE_CHARS = 1_500;
const MAX_ANSWER_CHARS = 1_200;

export interface SourceFile { path: string; text: string }

/** Can notes be written from groups with the model that is loaded? */
export function canGroup(): boolean {
  return contextTokens() >= MIN_CONTEXT_TOKENS;
}

/**
 * Files that name each other, together, up to `budget` characters.
 *
 * Greedy from the largest file: add the file with the most mentions in either direction. A file nothing
 * mentions still joins a group that is under half full, so leftovers are not one call each.
 */
export function groupFiles(files: SourceFile[], budget = GROUP_CHARS): SourceFile[][] {
  const name = (f: SourceFile): string => basename(f.path, extname(f.path)).split('.')[0];
  const mentions = (a: SourceFile, b: SourceFile): number =>
    (a.text.includes(name(b)) ? 1 : 0) + (b.text.includes(name(a)) ? 1 : 0);
  const left = [...files].sort((a, b) => b.text.length - a.text.length || a.path.localeCompare(b.path));
  const groups: SourceFile[][] = [];
  while (left.length) {
    const group = [left.shift()!];
    let used = group[0].text.length;
    for (;;) {
      let best = -1;
      let bestScore = -1;
      for (let i = 0; i < left.length; i++) {
        if (used + left[i].text.length > budget) continue;
        // Per size, or one large file that everything mentions would always win.
        const score = group.reduce((n, g) => n + mentions(g, left[i]), 0) / Math.sqrt(left[i].text.length / 1000 + 1);
        if (score > bestScore) { bestScore = score; best = i; }
      }
      if (best < 0 || (bestScore === 0 && used > budget / 2)) break;
      const [next] = left.splice(best, 1);
      group.push(next);
      used += next.text.length;
    }
    groups.push(group);
  }
  return groups;
}

/** Cut a group into parts of about `partChars`, as `File.cs` or `File.cs lines 1-400`. */
export function partsOf(group: SourceFile[], partChars = PART_CHARS): string[][] {
  const total = group.reduce((n, f) => n + f.text.length, 0);
  const count = Math.max(1, Math.round(total / partChars));
  const size = total / count;
  const slot = (at: number): number => Math.min(count - 1, Math.floor(at / size));
  const parts: string[][] = Array.from({ length: count }, () => []);
  let at = 0;
  for (const f of group) {
    const lines = f.text.split('\n');
    let from = 1;
    let piece = 0;
    lines.forEach((line, i) => {
      const here = slot(at);
      at += line.length + 1;
      piece += line.length + 1;
      const last = i === lines.length - 1;
      if (!last && (slot(at) === here || piece < MIN_PIECE_CHARS)) return;
      parts[here].push(from === 1 && last ? basename(f.path) : `${basename(f.path)} lines ${from}-${i + 1}`);
      from = i + 2;
      piece = 0;
    });
  }
  return parts.filter((p) => p.length);
}

export interface RawNote { q: string; a: string; cite: string }

/** Entry by entry, so a reply that was cut off still yields what it finished. */
export function parseNotes(reply: string): RawNote[] {
  const out: RawNote[] = [];
  const entry = /"q"\s*:\s*("(?:[^"\\]|\\.)*")\s*,\s*"a"\s*:\s*("(?:[^"\\]|\\.)*")\s*,\s*"cite"\s*:\s*(\[[\s\S]*?\])/g;
  for (const m of reply.matchAll(entry)) {
    try { out.push({ q: JSON.parse(m[1]) as string, a: JSON.parse(m[2]) as string, cite: m[3] }); } catch { /* a torn string */ }
  }
  return out;
}

export interface NotesOptions {
  store: IndulgeStore;
  repoPath: string;
  /** Repo-relative paths. Every one is covered; the caller decides what belongs. */
  files: string[];
  limit?: number;
  onStatus?: (note: string) => void;
  onProgress?: (done: number, total: number, current: string) => void;
  shouldStop?: () => boolean;
  ask?: (prompt: string) => Promise<string>;
}

export interface NotesReport { calls: number; written: number; unproven: number; skipped: number; failedCalls: number; stopped: boolean }

export async function writeNotes(opts: NotesOptions): Promise<NotesReport> {
  const { store, onStatus, onProgress, shouldStop } = opts;
  const repoPath = resolve(opts.repoPath);
  const ask = opts.ask ?? ((prompt: string) => toolLlm().ask([{ role: 'user', content: prompt }]));
  const report: NotesReport = { calls: 0, written: 0, unproven: 0, skipped: 0, failedCalls: 0, stopped: false };

  const files: SourceFile[] = [];
  for (const path of [...new Set(opts.files)].sort()) {
    try { files.push({ path, text: readFileSync(join(repoPath, path), 'utf-8') }); } catch { report.skipped++; }
  }
  const domains = new Map<string, string[]>();
  for (const f of store.files()) domains.set(f.path, [...(domains.get(f.path) ?? []), f.domain]);
  const provenance = repoProvenance(repoPath);
  const groups = groupFiles(files);
  const work = groups.flatMap((group) => partsOf(group).map((part) => ({ group, part })));
  onStatus?.(`${files.length} file(s) in ${groups.length} group(s) → ${work.length} call(s)`);

  let sourcesOf: SourceFile[] | null = null;
  let sources = '';
  for (const [i, { group, part }] of work.entries()) {
    if (shouldStop?.()) { report.stopped = true; break; }
    if (report.written >= (opts.limit ?? Infinity)) break;
    // Changed source is a new part: what was written about the old text does not cover it.
    const key = `notes:${createHash('sha1').update(group.map((f) => f.text).join('\0') + part.join('|')).digest('hex').slice(0, 16)}`;
    if (store.askedKeys().has(`${group[0].path}||${key}`)) { report.skipped++; continue; }
    onProgress?.(i, work.length, part.join(', '));
    if (sourcesOf !== group) {
      sources = buildSources(repoPath, group.map((f) => f.path), Infinity);
      sourcesOf = group;
    }
    let reply: string;
    try {
      reply = await ask(toolPrompts('indulge').get('notes', { SOURCES: sources, MAX: String(NOTES_PER_PART), PART: part.join(', ') }));
    } catch (err) {
      // Not marked as asked: the next run asks again.
      report.failedCalls++;
      onStatus?.(`call failed on ${part[0]}: ${String(err).slice(0, 120)}`);
      continue;
    }
    report.calls++;
    let written = 0;
    for (const raw of parseNotes(reply)) {
      const text = cleanQuestion(raw.q);
      const { citations } = citationsFromJson(repoPath, raw.cite);
      // No proof, no note: the same gate as everywhere in the corpus.
      if (!text || !raw.a.trim() || !citations.length) { report.unproven++; continue; }
      const file = citations[0].path;
      const id = questionId(text, file, null);
      if (!store.addQuestion({ id, file, entity: null, category: CATEGORY, text, status: 'answered' })) continue;
      const cited = [...new Set(citations.map((c) => c.path))];
      store.saveChunk({
        chunkId: chunkId(store.key, file, null, CATEGORY, id), questionId: id, repoKey: store.key,
        domains: [...new Set(cited.flatMap((p) => domains.get(p) ?? []))],
        question: text, answer: raw.a.trim().slice(0, MAX_ANSWER_CHARS), files: cited, citations,
        entity: null, category: CATEGORY, model: activeModelId() || 'unknown',
        branch: provenance.branch || undefined, commit: provenance.commit || undefined,
        createdAt: new Date().toISOString(), sourceSha: blobSha(readFileSync(join(repoPath, file))),
      });
      written++;
    }
    report.written += written;
    store.markAsked(group[0].path, null, key);
    onStatus?.(`[${i + 1}/${work.length}] ${part.join(', ')} → ${written} note(s)`);
  }
  onProgress?.(work.length, work.length, '');
  return report;
}
