/**
 * Keeping a pulled corpus fresh. The machine with the card builds; this one only reads.
 *
 * `ayin indulge --import --server <host:port>` leaves `synced.json` in the store: where the corpus came
 * from and which build it was. While that file is there, every ayin session in the repo asks the server
 * whether it has a newer build, at start and every half hour, and pulls it in a child process, so the
 * screen never waits on it. A server that does not answer is normal (a laptop away from home) and silent.
 *
 * A store WITHOUT the file was built here, and nothing automatic touches it. Neither is one that gained
 * notes since the pull: replacing those would throw away model time.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { log } from '../log.js';
import { openStore } from './store.js';

const SYNCED = 'synced.json';
const EVERY_MS = 30 * 60_000;
/** A pull that died leaves its lock; none takes this long. */
const LOCK_STALE_MS = 20 * 60_000;

export interface Synced { server: string; key: string; build: string; chunks: number; at: string }

/** One row of the server's `GET /corpus`. */
export interface ServedBuild { key: string; updated?: string; chunks?: number; bytes?: number; vectorBytes?: number }

/** What changes when the corpus does. `updated` alone misses a re-embed, which rewrites only the vectors. */
export function buildOf(c: ServedBuild): string {
  return [c.updated ?? '', c.chunks ?? 0, c.bytes ?? 0, c.vectorBytes ?? 0].join('|');
}

export function readSynced(dir: string): Synced | null {
  try {
    const s = JSON.parse(readFileSync(join(dir, SYNCED), 'utf-8')) as Synced;
    return s.server && s.key ? s : null;
  } catch { return null; }
}

export function writeSynced(dir: string, s: Synced): void {
  writeFileSync(join(dir, SYNCED), `${JSON.stringify(s, null, 2)}\n`, 'utf-8');
}

/** True when the store is exactly what was pulled, so the server still has everything in it. */
export function isPristine(dir: string): boolean {
  const s = readSynced(dir);
  if (!s) return false;
  try { return readdirSync(join(dir, 'chunks')).length === s.chunks; } catch { return false; }
}

export function serverBase(server: string): string {
  const s = server.replace(/\/+$/, '');
  return /^https?:\/\//.test(s) ? s : `http://${s}`;
}

/** One pull per store at a time: two sessions opened together would swap the same directory twice. */
export function lockSync(dir: string): (() => void) | null {
  const f = `${dir}.sync-lock`;
  try { if (Date.now() - statSync(f).mtimeMs > LOCK_STALE_MS) rmSync(f, { force: true }); } catch { /* none */ }
  mkdirSync(dirname(dir), { recursive: true });
  try { closeSync(openSync(f, 'wx')); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw e;
  }
  return () => rmSync(f, { force: true });
}

/** Does the server have a build this store does not? Null when there is nothing to do, or nobody to ask. */
export async function newerBuild(repoPath: string): Promise<{ synced: Synced; build: ServedBuild } | null> {
  const store = openStore(repoPath);
  const synced = readSynced(store.dir);
  if (!synced || !isPristine(store.dir) || store.lockHolder()) return null;
  try {
    const res = await fetch(`${serverBase(synced.server)}/corpus`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const build = ((await res.json()) as { corpora?: ServedBuild[] }).corpora?.find((c) => c.key === synced.key);
    return build && buildOf(build) !== synced.build ? { synced, build } : null;
  } catch (e) {
    log('INFO', 'corpus_sync_unreachable', { error: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

function pull(repoPath: string, entry: string): Promise<{ code: number; tail: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [entry, 'indulge', '--sync', '--repoPath', repoPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    const keep = (d: Buffer): void => { text = (text + d.toString()).slice(-2000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (e) => done({ code: 1, tail: e.message }));
    child.on('close', (code) => done({ code: code ?? 1, tail: text.trim().split('\n').slice(-3).join(' · ') }));
  });
}

/** Check now and every half hour. `say` gets one line when a pull lands or fails, never otherwise. */
export function startCorpusSync(repoPath: string, entry: string, say: (line: string) => void): () => void {
  let busy = false;
  const check = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      const n = await newerBuild(repoPath);
      if (!n) return;
      const r = await pull(repoPath, entry);
      log('INFO', 'corpus_sync', { code: r.code, build: buildOf(n.build), tail: r.tail });
      if (r.code === 0) say(`Corpus updated from ${n.synced.server}: ${n.build.chunks ?? '?'} notes (had ${n.synced.chunks}).`);
      else if (r.code !== 4) say(`The corpus server has a newer build, but pulling it failed: ${r.tail}`);
    } finally { busy = false; }
  };
  if (!existsSync(join(openStore(repoPath).dir, SYNCED))) return () => { /* nothing pulled here */ };
  void check();
  const timer = setInterval(() => { void check(); }, EVERY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
