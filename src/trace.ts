/**
 * Tracing — one tree per session, on disk; the same tree out to Langfuse / any OTLP receiver when asked.
 *
 * THE ONE DOOR. Every timed region ayin records is a node made here:
 *
 *     const t = trace('round', { round: 3 });   // opens under whatever trace is current
 *     ...
 *     t.count('nudge.deferral');                // counters, summed per node
 *     t.release({ promptTokens: 9700 });        // closes it; `ms` is injected
 *
 * A node nests under the CURRENT trace — the one whose `run(fn)` (or `inSpan`) is on the async stack —
 * or under the session root when none is. `t.child(name)` nests explicitly. `release` is idempotent;
 * a node never released is written as open, which is itself the finding (the process died inside it).
 *
 * LOG EVENTS LAND IN THE TREE. `log()` stamps each entry with the current trace id (`log.ts#setLogStamp`)
 * and the entry is recorded under that node, so a node carries every log line emitted while it was
 * current — the nudges, refusals and retries that explain why a turn wandered.
 *
 * TWO OUTPUTS, ONE TREE:
 *  - LOCAL, on by default (`AYIN_TRACE_LOCAL=off` disables): append-only JSONL beside the process's log,
 *    `~/.ayin-cli/traces/session-<stamp>.jsonl`. Buffered, flushed every 250 ms, drained synchronously
 *    on exit — a hard kill loses at most the last flush interval. `exportTrace()` / `ayin trace` folds
 *    it into one nested JSON document with a summary.
 *  - REMOTE, off unless `AYIN_TRACE=on` (`-t`): OTLP/HTTP JSON, one OTLP trace per top-level node
 *    under the session root (a turn). Keys alone are NOT consent: a remote trace carries whole prompts,
 *    file contents and command output to a third party. Target, first match wins:
 *      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / OTEL_EXPORTER_OTLP_ENDPOINT (+ OTEL_EXPORTER_OTLP_HEADERS)
 *      LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY (+ LANGFUSE_BASE_URL, default the EU cloud)
 *    Batches are spooled before sending and deleted only on 2xx; the next boot re-sends leftovers.
 *
 * NEVER IN THE WAY. No tracing failure fails, slows or reorders a turn: every write and export error
 * is logged and swallowed; the only await on the turn path is a capped remote flush at turn end.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  appendFile, appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { addLogSink, currentLogFile, log, setLogStamp, type LogEntry } from './log.js';

type Flavor = 'langfuse' | 'otlp';
interface Target { url: string; headers: Record<string, string>; flavor: Flavor }
export type AttrValue = string | number | boolean | string[];

const TRACE_DIR = join(homedir(), '.ayin-cli', 'traces');
const SPOOL_DIR = join(TRACE_DIR, 'spool');
const FLUSH_EVERY_MS = 5_000;
const FLUSH_AT_SPANS = 50;
/** Flush before a batch grows past this, so one POST stays well under receivers' body limits. */
const FLUSH_AT_BYTES = 2_000_000;
const SEND_TIMEOUT_MS = 10_000;
const SPOOL_MAX_FILES = 500;
const SPOOL_MAX_AGE_MS = 7 * 24 * 3600_000;
/** Local session files kept; older ones are removed at the first trace of a process. */
const LOCAL_KEEP_FILES = 300;
const LOCAL_MAX_AGE_MS = 30 * 24 * 3600_000;
const LOCAL_FLUSH_MS = 250;
/**
 * The file format, written on the session's first record and echoed by `exportTrace`. Readers (the
 * HTML view, scripts) branch on it. Bump it when a record changes meaning; ADDING a field is not a bump.
 */
export const TRACE_FORMAT = 1;
/** One string field of a log entry, recorded locally. The log file keeps the whole line. */
const LOCAL_FIELD_CHARS = 2_000;

function remoteMaxChars(): number {
  const n = Number(process.env.AYIN_TRACE_MAX_CHARS);
  return Number.isFinite(n) && n > 0 ? n : 100_000;
}
function localMaxChars(): number {
  const n = Number(process.env.AYIN_TRACE_LOCAL_MAX_CHARS);
  return Number.isFinite(n) && n > 0 ? n : 16_000;
}

// ── configuration ────────────────────────────────────────────────────

let resolved: Target | null | undefined;
let localResolved: boolean | undefined;

function parseHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (raw ?? '').split(',')) {
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    out[decodeURIComponent(pair.slice(0, i).trim())] = decodeURIComponent(pair.slice(i + 1).trim());
  }
  return out;
}

function resolveTarget(): Target | null {
  const want = (process.env.AYIN_TRACE ?? '').trim().toLowerCase();
  if (!['on', '1', 'true', 'yes'].includes(want)) return null;
  const tracesUrl = (process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? '').trim();
  const baseUrl = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '').trim();
  if (tracesUrl || baseUrl) {
    // The spec: the signal-specific variable is used as-is; the base one gets `/v1/traces` appended.
    const url = tracesUrl || `${baseUrl.replace(/\/+$/, '')}/v1/traces`;
    return { url, headers: parseHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS), flavor: 'otlp' };
  }
  const pk = process.env.LANGFUSE_PUBLIC_KEY ?? '';
  const sk = process.env.LANGFUSE_SECRET_KEY ?? '';
  if (pk && sk) {
    const base = (process.env.LANGFUSE_BASE_URL || process.env.LANGFUSE_HOST || 'https://cloud.langfuse.com').replace(/\/+$/, '');
    return {
      url: `${base}/api/public/otel/v1/traces`,
      headers: { Authorization: `Basic ${Buffer.from(`${pk}:${sk}`).toString('base64')}` },
      flavor: 'langfuse',
    };
  }
  log('WARN', 'trace_unconfigured', { hint: 'AYIN_TRACE=on but no OTEL_EXPORTER_OTLP_* endpoint and no LANGFUSE_* keys' });
  return null;
}

function target(): Target | null {
  if (resolved !== undefined) return resolved;
  resolved = resolveTarget();
  if (resolved) {
    // Host only: the URL may carry a path a reader does not need, and headers carry credentials.
    log('INFO', 'trace_enabled', { flavor: resolved.flavor, host: safeHost(resolved.url) });
    // Leftovers from a session that died before its spool was sent. Delayed and unref'd so boot
    // never waits on a tracing backend.
    setTimeout(() => { void sendPending(); }, 2_000).unref();
    setInterval(() => { void flushTraces(); }, FLUSH_EVERY_MS).unref();
    process.once('beforeExit', () => { void flushTraces(); });
  }
  return resolved;
}

function localEnabled(): boolean {
  if (localResolved !== undefined) return localResolved;
  const v = (process.env.AYIN_TRACE_LOCAL ?? '').trim().toLowerCase();
  localResolved = !['off', '0', 'false', 'no'].includes(v);
  return localResolved;
}

function safeHost(url: string): string {
  try { return new URL(url).host; } catch { return '?'; }
}

/** Remote export is on. */
export function traceEnabled(): boolean { return target() !== null; }

/** For tests: forget the resolved configuration so env changes take effect. */
export function resetTraceConfigForTests(): void { resolved = undefined; localResolved = undefined; }

// ── nodes ────────────────────────────────────────────────────────────

/** When an eval FLAGS: the measured value is less than, equal to, or more than the threshold. */
export enum ECondition { Less = 'less', Equal = 'equal', More = 'more' }

/**
 * A check run on a node when it is released: `key` is looked up in the node's resources, then its
 * counts, then its numeric attrs. It describes the BAD case — flagged when the condition holds — so a
 * renderer can paint it red. A key the node never measured is recorded as not evaluated, never as a pass.
 */
export interface TraceEval { key: string; value: number; condition: ECondition; label?: string }

/** An eval's verdict, as written to the file. `actual` is null when the key was never measured. */
export interface TraceEvalResult extends TraceEval { actual: number | null; flagged: boolean }

/** Presentation hints and checks. Collected as data; trace.ts never renders anything. */
export interface TraceOptions {
  attrs?: Record<string, AttrValue>;
  kind?: SpanKind;
  emoji?: string;
  /** Any CSS colour. */
  color?: string;
  /** Run in addition to the defaults for this node's name and kind (`setDefaultEvals`). */
  evals?: TraceEval[];
}

/**
 * How a node ended. Written on its close record; a node with no close record is decided when the file
 * is read: `running` while the writing process is alive, `killed` once it is gone.
 *  ok          released normally
 *  error       threw, or `fail()` was called
 *  canceled    aborted — an AbortError, or released as canceled
 *  interrupted the operator interrupted the turn
 *  exited      the process exited cleanly while this node was still open
 */
export type TraceStatus = 'ok' | 'error' | 'canceled' | 'interrupted' | 'exited' | 'killed' | 'running';

/** How a receiver should render a node. Local files keep it as `kind`. */
export type SpanKind = 'session' | 'agent' | 'generation' | 'tool' | 'embedding' | 'retrieval' | 'span';

interface Node {
  id: string;
  name: string;
  kind: SpanKind;
  parent?: Node;
  /** OTLP: the trace this node exports into, and the top-level node that owns it (a turn). */
  traceId: string;
  otlpRoot: Node;
  startNs: bigint;
  attrs: Record<string, AttrValue>;
  counts: Record<string, number>;
  resources: Record<string, number>;
  input?: string;
  output?: string;
  error?: string;
  tags?: string[];
  emoji?: string;
  color?: string;
  evals?: TraceEval[];
  status?: TraceStatus;
  released: boolean;
}

export interface Trace {
  readonly id: string;
  readonly name: string;
  /** Open a node under this one, regardless of what is current. */
  child(name: string, opts?: TraceOptions): Trace;
  /**
   * Make this the current trace for the REST OF THE CALLING ASYNC FUNCTION and what it awaits — for a
   * region with many exits (a loop body with labeled break/continue) where `run(fn)` cannot wrap it.
   * Call it after the function's first `await`: before that, the caller's context is the same one and
   * would change too. `release()` hands currency back to the parent when this node is still current.
   */
  enter(): void;
  /** Make this the current trace for `fn` and everything it awaits; `trace()` calls inside nest here. */
  run<T>(fn: () => T): T;
  set(key: string, value: AttrValue | undefined | null): void;
  /** Record a measured quantity (tokens, bytes); merged into `release`'s resources, which win on a clash. */
  resource(key: string, value: number): void;
  /** Add a check judged at release, beside the ones given at open and the defaults. */
  addEval(e: TraceEval): void;
  /** Add to a counter on this node (`nudge.deferral`, `refused`, …). Recorded at release. */
  count(key: string, n?: number): void;
  /** A point-in-time mark on this node, beside the log lines. */
  event(name: string, data?: Record<string, unknown>): void;
  input(value: unknown): void;
  output(value: unknown): void;
  fail(message: string): void;
  /** A filterable label (deduplicated). Remote receivers show it on the top-level node only. */
  tag(value: string): void;
  /** The top-level node this one belongs to (the turn). */
  root(): Trace;
  /** How this node ended, if not `ok` — applied at release. `release(…, status)` sets it too. */
  status(status: TraceStatus): void;
  /** Close the node. `ms` is injected into `resources`. Idempotent: a second call is ignored. */
  release(resources?: Record<string, number>, status?: TraceStatus): void;
}

/** The legacy name for a handle, kept for `inSpan` callers. */
export type SpanHandle = Trace;

const NOOP: Trace = {
  id: '', name: '',
  child: () => NOOP, enter() {}, run: (fn) => fn(), set() {}, resource() {}, addEval() {}, count() {}, event() {}, input() {}, output() {},
  fail() {}, tag() {}, root: () => NOOP, status() {}, release() {},
};

const als = new AsyncLocalStorage<Node>();

// Wall clock anchors the epoch once; hrtime advances it. Monotonic, so a node never ends before it starts.
const EPOCH_NS = BigInt(Date.now()) * 1_000_000n;
const HR_AT_EPOCH = process.hrtime.bigint();
function nowNs(): bigint {
  return EPOCH_NS + (process.hrtime.bigint() - HR_AT_EPOCH);
}
function nsToMs(ns: bigint): number { return Number(ns / 1_000_000n); }

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}
function clip(s: string, cap: number): string {
  return s.length > cap ? `${s.slice(0, cap)}\n…[truncated ${s.length - cap} chars]` : s;
}
function asText(value: unknown): string {
  // Kept at the larger cap; each output clips to its own.
  return clip(typeof value === 'string' ? value : safeJson(value), Math.max(remoteMaxChars(), localMaxChars()));
}

function anyOutput(): boolean { return localEnabled() || target() !== null; }

let sessionNode: Node | null = null;
/** Nodes opened and not yet released, so a graceful exit can close them (innermost first). */
const openNodes = new Set<Node>();

/** The session root: created on the first trace of the process, closed at exit. */
function session(): Node {
  if (sessionNode) return sessionNode;
  const id = randomBytes(8).toString('hex');
  const node: Node = {
    id, name: 'session', kind: 'session', traceId: '', startNs: nowNs(),
    attrs: { pid: process.pid, cwd: process.cwd(), argv: process.argv.slice(2).join(' ').slice(0, 500) } as Record<string, AttrValue>,
    counts: {}, resources: {}, released: false,
  } as unknown as Node;
  node.otlpRoot = node;
  sessionNode = node;
  if (process.env.AYIN_SUBAGENT_DEPTH) node.attrs.subagentDepth = process.env.AYIN_SUBAGENT_DEPTH;
  if (localEnabled()) startLocal(node);
  /**
   * A graceful exit closes what is still open, marked `endedBy: exit` — headless leaves through
   * `process.exit` from inside the turn. A node with no close record then means the process was killed
   * (no exit event), which the export reports as `killed`.
   */
  process.once('exit', () => {
    for (const n of [...openNodes].reverse()) { n.status ??= 'exited'; closeNode(n, {}); }
    closeNode(node, {});
    drainLocalSync();
  });
  return node;
}

function open(name: string, kind: SpanKind, parent: Node, opts?: TraceOptions): Node {
  const top = parent.kind === 'session';
  const attrs = opts?.attrs;
  const node = {
    id: randomBytes(8).toString('hex'),
    name, kind, parent,
    traceId: top ? randomBytes(16).toString('hex') : parent.traceId,
    startNs: nowNs(),
    attrs: { ...(attrs ?? {}) },
    counts: {},
    resources: {},
    released: false,
  } as Node;
  node.otlpRoot = top ? node : parent.otlpRoot;
  openNodes.add(node);
  if (opts?.emoji) node.emoji = opts.emoji;
  if (opts?.color) node.color = opts.color;
  const evals = [...(defaultEvals.get(name) ?? []), ...(defaultEvals.get(kind) ?? []), ...(opts?.evals ?? [])];
  if (evals.length) node.evals = evals;
  // A parent counts its children: a turn's `round`, a round's `generation` and `tool`.
  const childKey = kind === 'span' ? name : kind;
  parent.counts[childKey] = (parent.counts[childKey] ?? 0) + 1;
  writeLocal({
    k: 'open', id: node.id, parent: parent.id, name, kind, t: nsToMs(node.startNs),
    ...(attrs && Object.keys(attrs).length ? { attrs } : {}),
    ...(node.emoji ? { emoji: node.emoji } : {}),
    ...(node.color ? { color: node.color } : {}),
  });
  return node;
}

function closeNode(node: Node, resources: Record<string, number>): void {
  if (node.released) return;
  node.released = true;
  openNodes.delete(node);
  const endNs = nowNs();
  const ms = Number(endNs - node.startNs) / 1e6;
  const res = { ...node.resources, ...resources, ms: Math.round(ms * 10) / 10 };
  const status: TraceStatus = node.status ?? (node.error ? 'error' : 'ok');
  const lc = localMaxChars();
  const verdicts = node.evals?.map((e) => judge(e, node, res));
  writeLocal({
    k: 'close', id: node.id, t: nsToMs(endNs), status, resources: res,
    ...(verdicts?.length ? { evals: verdicts } : {}),
    ...(Object.keys(node.counts).length ? { counts: node.counts } : {}),
    ...(Object.keys(node.attrs).length ? { attrs: node.attrs } : {}),
    ...(node.input !== undefined ? { input: clip(node.input, lc) } : {}),
    ...(node.output !== undefined ? { output: clip(node.output, lc) } : {}),
    ...(node.error ? { error: node.error } : {}),
    ...(node.tags?.length ? { tags: node.tags } : {}),
  });
  if (node.kind !== 'session') {
    try { finishRemote(node, endNs, res); } catch (err) { log('WARN', 'trace_span_dropped', { error: String(err) }); }
  }
}

function judge(e: TraceEval, node: Node, res: Record<string, number>): TraceEvalResult {
  const attr = node.attrs[e.key];
  const actual = e.key in res ? res[e.key]
    : e.key in node.counts ? node.counts[e.key]
    : typeof attr === 'number' ? attr : null;
  const flagged = actual !== null && (
    e.condition === ECondition.Less ? actual < e.value
    : e.condition === ECondition.More ? actual > e.value
    : actual === e.value);
  return { ...e, actual, flagged };
}

// ── default evals ────────────────────────────────────────────────────

/**
 * Checks every node of a name or kind gets without asking. Counts come from `open` (children by kind)
 * and from log lines (`logCategory`), which bubble to every open ancestor — so a turn's `nudge` is
 * the turn's total.
 */
const defaultEvals = new Map<string, TraceEval[]>([
  ['agent', [
    { key: 'round', value: 30, condition: ECondition.More, label: 'long turn' },
    { key: 'noCall', value: 2, condition: ECondition.More, label: 'replies without a tool call' },
    { key: 'nudge', value: 0, condition: ECondition.More, label: 'nudged' },
    { key: 'refused', value: 0, condition: ECondition.More, label: 'calls refused' },
    { key: 'lost', value: 0, condition: ECondition.More, label: 'loop detector fired' },
    { key: 'error', value: 0, condition: ECondition.More, label: 'errors logged' },
  ]],
  ['round', [
    { key: 'noCall', value: 0, condition: ECondition.More, label: 'no tool call' },
    { key: 'nudge', value: 0, condition: ECondition.More, label: 'nudged' },
    { key: 'refused', value: 0, condition: ECondition.More, label: 'call refused' },
    { key: 'duplicate', value: 0, condition: ECondition.More, label: 'repeated call skipped' },
    { key: 'retry', value: 0, condition: ECondition.More, label: 'reply re-asked' },
  ]],
  ['generation', [
    { key: 'ms', value: 120_000, condition: ECondition.More, label: 'slow model call' },
    { key: 'promptTokens', value: 100_000, condition: ECondition.More, label: 'huge prompt' },
    { key: 'ctxUsedPct', value: 90, condition: ECondition.More, label: 'context window nearly full' },
    { key: 'replyChars', value: 0, condition: ECondition.Equal, label: 'empty reply' },
  ]],
  ['embedding', [
    { key: 'ms', value: 3_000, condition: ECondition.More, label: 'slow embedding (cold model?)' },
  ]],
  // Explicit searches only: the passive notes a read or grep attaches find nothing on most files,
  // and a flag on every one of them is noise, not a finding.
  ['rag.search', [
    { key: 'chunks', value: 0, condition: ECondition.Equal, label: 'search retrieved nothing' },
  ]],
  ['rag.prompt', [
    { key: 'chunks', value: 0, condition: ECondition.Equal, label: 'prompt retrieval found nothing' },
  ]],
  ['tool', [
    { key: 'ms', value: 60_000, condition: ECondition.More, label: 'slow tool' },
  ]],
]);

/** Replace the default evals for a node name or kind (`round`, `agent`, `generation`, `tool`, …). */
export function setDefaultEvals(nameOrKind: string, evals: TraceEval[]): void {
  defaultEvals.set(nameOrKind, evals);
}

/**
 * Which counters a log event feeds. `warn` / `error` by level here; everything else is the host's
 * vocabulary (`agent/guards.ts` registers ayin's guard table), so trace.ts knows no event names.
 */
export type LogClassifier = (level: string, event: string) => string[];
let classifier: LogClassifier | null = null;
export function setLogClassifier(fn: LogClassifier | null): void { classifier = fn; }

function logCategory(level: string, event: string): string[] {
  const out: string[] = [];
  if (level === 'WARN') out.push('warn');
  if (level === 'ERROR') out.push('error');
  if (classifier) { try { out.push(...classifier(level, event)); } catch { /* a classifier never breaks logging */ } }
  return out;
}

function handle(node: Node): Trace {
  return {
    id: node.id,
    name: node.name,
    child: (name, opts) => handle(open(name, opts?.kind ?? 'span', node, opts)),
    enter() { als.enterWith(node); },
    run: (fn) => als.run(node, fn),
    set(key, value) { if (value !== undefined && value !== null) node.attrs[key] = value; },
    resource(key, value) { if (Number.isFinite(value)) node.resources[key] = value; },
    addEval(e) { (node.evals ??= []).push(e); },
    count(key, n = 1) { node.counts[key] = (node.counts[key] ?? 0) + n; },
    event(name, data) { writeLocal({ k: 'mark', id: node.id, t: Date.now(), name, ...(data ? { data: shrink(data) } : {}) }); },
    input(value) { node.input = asText(value); },
    output(value) { node.output = asText(value); },
    fail(message) { node.error = message; },
    tag(value) { if (value && !(node.tags ??= []).includes(value)) node.tags.push(value); },
    root: () => (node.otlpRoot === node ? handle(node) : handle(node.otlpRoot)),
    status(st) { node.status = st; },
    release(resources, st) {
      if (st) node.status = st;
      closeNode(node, resources ?? {});
      if (als.getStore() === node && node.parent) als.enterWith(node.parent);
    },
  };
}

/**
 * Open a trace under the current one (or the session root). Close it with `release()`.
 * With every output off this returns a no-op handle and costs nothing.
 */
export function trace(name: string): Trace;
export function trace(name: string, opts: TraceOptions): Trace;
export function trace(name: string, opts?: TraceOptions): Trace {
  if (!anyOutput()) return NOOP;
  const parent = als.getStore() ?? session();
  return handle(open(name, opts?.kind ?? 'span', parent, opts));
}

/** The current trace, or a no-op handle. For a call site that wants to count or mark without opening one. */
export function currentTrace(): Trace {
  const n = als.getStore();
  return n ? handle(n) : (sessionNode ? handle(sessionNode) : NOOP);
}

/** Set an attribute on the session root (`sessionId` once it is known, the model, …). */
export function setSessionAttr(key: string, value: AttrValue | undefined | null): void {
  if (!anyOutput() || value === undefined || value === null) return;
  const s = session();
  s.attrs[key] = value;
  writeLocal({ k: 'attr', id: s.id, key, value });
}

/**
 * Run `fn` inside a trace that is current for everything it awaits, and released when it settles.
 * A throw is recorded and rethrown unchanged.
 */
export async function inSpan<T>(
  kind: SpanKind, name: string, fn: (span: Trace) => Promise<T>, opts?: Omit<TraceOptions, 'kind'>,
): Promise<T> {
  if (!anyOutput()) return fn(NOOP);
  const node = open(name, kind, als.getStore() ?? session(), opts);
  const h = handle(node);
  try {
    return await als.run(node, () => fn(h));
  } catch (err) {
    node.error ??= err instanceof Error ? err.message : String(err);
    if (!node.status && err instanceof Error && err.name === 'AbortError') node.status = 'canceled';
    throw err;
  } finally {
    closeNode(node, {});
  }
}

// ── local: append-only JSONL, one file per process ──────────────────

let localFile = '';
let localPending: string[] = [];
let localTimer: NodeJS.Timeout | null = null;
let localWriting = false;
let localBroken = false;
/**
 * The batch an async append is writing, and the file size it started at. `process.exit` does not wait
 * for that write, so the exit drain finishes it — appending only the bytes that did not land, so a
 * write that completed in the thread pool is not duplicated. Without this a headless run, which exits
 * from inside its turn, lost its last closes and exported a finished turn as still open.
 */
let inflight: Buffer | null = null;
let inflightStart = 0;
let localOffset = 0;

/** The file this process traces into, or '' before the first trace / with local tracing off. */
export function currentTraceFile(): string { return localFile; }

function startLocal(root: Node): void {
  try {
    mkdirSync(TRACE_DIR, { recursive: true });
    // Named after the log file, so a trace and its log are found together.
    const stem = basename(currentLogFile()).replace(/\.log$/, '');
    localFile = join(TRACE_DIR, `${stem}.jsonl`);
    try { localOffset = statSync(localFile).size; } catch { localOffset = 0; }
    pruneLocal();
  } catch (err) {
    localBroken = true;
    log('WARN', 'trace_local_failed', { error: err instanceof Error ? err.message : String(err) });
    return;
  }
  writeLocal({ k: 'open', v: TRACE_FORMAT, id: root.id, name: 'session', kind: 'session', t: nsToMs(root.startNs), attrs: root.attrs, log: currentLogFile() });
  // Every log line, stamped with the trace that was current when it was emitted.
  setLogStamp((level, event) => {
    const cur = als.getStore();
    if (!cur) return undefined;
    for (const key of logCategory(level, event)) {
      for (let n: Node | undefined = cur; n; n = n.parent) if (!n.released) n.counts[key] = (n.counts[key] ?? 0) + 1;
    }
    return cur.id;
  });
  addLogSink(recordLog);
}

const LOG_SKIP = new Set(['t', 'ts', 'level', 'event', 'span']);
function recordLog(e: LogEntry): void {
  if (!sessionNode) return;
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e)) if (!LOG_SKIP.has(k)) fields[k] = v;
  writeLocal({
    k: 'log', id: typeof e.span === 'string' ? e.span : sessionNode.id, t: Date.parse(e.ts) || Date.now(),
    level: e.level, event: e.event, ...(Object.keys(fields).length ? { data: shrink(fields) } : {}),
  });
}

function shrink(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    out[k] = typeof v === 'string' ? clip(v, LOCAL_FIELD_CHARS)
      : (v && typeof v === 'object') ? clip(safeJson(v), LOCAL_FIELD_CHARS) : v;
  }
  return out;
}

function writeLocal(rec: Record<string, unknown>): void {
  if (!localFile || localBroken) return;
  localPending.push(safeJson(rec));
  if (localTimer) return;
  localTimer = setTimeout(() => { localTimer = null; flushLocal(); }, LOCAL_FLUSH_MS);
  localTimer.unref?.();
}

function flushLocal(): void {
  if (localWriting || !localPending.length) return;
  const batch = Buffer.from(localPending.join('\n') + '\n');
  localPending = [];
  localWriting = true;
  inflight = batch;
  inflightStart = localOffset;
  appendFile(localFile, batch, (err) => {
    localWriting = false;
    inflight = null;
    if (err) log('WARN', 'trace_local_write_failed', { error: err.message });
    else localOffset += batch.length;
    if (localPending.length) flushLocal();
  });
}

/**
 * Everything recorded so far is ON DISK when this resolves (or after `capMs`) — for a reader in the
 * SAME process, `/trace`, which exports the live session. `drainLocalSync` is for exit only: run
 * while an append is in flight it would write that batch a second time.
 */
export async function settleLocalTrace(capMs = 2000): Promise<void> {
  if (!localFile) return;
  const until = Date.now() + capMs;
  flushLocal();
  while ((localWriting || localPending.length) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 15));
    flushLocal();
  }
}

function drainLocalSync(): void {
  if (!localFile) return;
  try {
    if (inflight) {
      const landed = Math.max(0, statSync(localFile).size - inflightStart);
      if (landed < inflight.length) appendFileSync(localFile, inflight.subarray(landed));
      inflight = null;
    }
    if (localPending.length) {
      appendFileSync(localFile, localPending.join('\n') + '\n');
      localPending = [];
    }
  } catch { /* exiting; nothing to fall back to */ }
}

function pruneLocal(): void {
  const now = Date.now();
  const files = readdirSync(TRACE_DIR).filter((f) => f.endsWith('.jsonl'))
    .map((f) => ({ f, m: statSync(join(TRACE_DIR, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  files.forEach(({ f, m }, i) => {
    if (i >= LOCAL_KEEP_FILES || now - m > LOCAL_MAX_AGE_MS) { try { unlinkSync(join(TRACE_DIR, f)); } catch { /* gone */ } }
  });
}

// ── export: JSONL → one nested document ─────────────────────────────

export interface ExportedNode {
  name: string;
  kind: string;
  id: string;
  start: string;
  /** ms from the session's start: where a timeline draws this node. */
  at: number;
  ms: number;
  /** How it ended (see TraceStatus). */
  status: TraceStatus;
  /** No close record: still running, or the process was killed inside it. */
  open?: true;
  attrs?: Record<string, unknown>;
  resources?: Record<string, number>;
  counts?: Record<string, number>;
  input?: string;
  output?: string;
  error?: string;
  tags?: string[];
  emoji?: string;
  color?: string;
  evals?: TraceEvalResult[];
  /** True when any of this node's evals flagged. */
  flagged?: true;
  /** Log lines and marks emitted while this node was current. `at` is ms from the node's start. */
  events: Array<{ at: number; event: string; level?: string; data?: Record<string, unknown> }>;
  children: ExportedNode[];
}

export interface TraceSummary {
  ms: number;
  turns: number;
  llmCalls: number;
  /** Model calls that thought, by `ayin.think_reason` (`user-prompt`, `full-view`, `edit-failed`, `forced: …`). */
  thinking: Record<string, number>;
  /** Calls that asked to think and were refused by the endpoint (answered without). */
  thinkRefused: number;
  embeddingCalls: number;
  retrievals: number;
  toolCalls: Record<string, number>;
  /** Log events whose name says the harness pushed the model (`*_nudge`, `*_nudged`, `*reask*`). */
  nudges: Record<string, number>;
  /** Calls the harness refused (`*_refused`, `*_blocked`). */
  refusals: Record<string, number>;
  /** Loop-detector endings and restarts (`agent_lost*`). */
  lost: Record<string, number>;
  warnings: number;
  errors: number;
  /** Nodes never released. */
  openNodes: number;
  /** Nodes by how they ended, `ok` excluded. */
  ended: Partial<Record<TraceStatus, number>>;
  /** Every flagged eval, with the path to its node — what a viewer lists first. */
  flags: Array<{ id: string; path: string; key: string; label?: string; actual: number | null; value: number; condition: ECondition }>;
  counts: Record<string, number>;
  promptTokens: number;
  completionTokens: number;
}

/** Fold a session trace file into one nested document with a summary. Tolerates a torn last line. */
export function exportTrace(file: string): { format: number; file: string; summary: TraceSummary; session: ExportedNode | null } {
  const nodes = new Map<string, ExportedNode & { _t: number; _parent?: string }>();
  let lastT = 0;
  let rootId = '';
  let format = 0;
  let t0 = 0;
  let pid = 0;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let r: Record<string, any>;
    try { r = JSON.parse(line); } catch { continue; }
    if (typeof r.t === 'number') lastT = Math.max(lastT, r.t);
    if (r.k === 'open') {
      nodes.set(r.id, {
        name: r.name, kind: r.kind ?? 'span', id: r.id, start: new Date(r.t).toISOString(), at: 0, ms: 0, status: 'running', open: true,
        ...(r.attrs ? { attrs: { ...r.attrs } } : {}), ...(r.emoji ? { emoji: r.emoji } : {}), ...(r.color ? { color: r.color } : {}),
        events: [], children: [], _t: r.t, _parent: r.parent,
      });
      if (r.kind === 'session' && !rootId) { rootId = r.id; format = Number(r.v) || 0; t0 = r.t; pid = Number(r.attrs?.pid) || 0; }
      continue;
    }
    const n = nodes.get(r.id);
    if (!n) continue;
    if (r.k === 'close') {
      delete n.open;
      n.status = r.status ?? (r.error ? 'error' : 'ok');
      n.ms = r.resources?.ms ?? (r.t - n._t);
      const { ms: _ms, ...rest } = r.resources ?? {};
      if (Object.keys(rest).length) n.resources = rest;
      if (r.counts) n.counts = r.counts;
      if (r.evals) { n.evals = r.evals; if (r.evals.some((e: TraceEvalResult) => e.flagged)) n.flagged = true; }
      if (r.attrs) n.attrs = { ...(n.attrs ?? {}), ...r.attrs };
      for (const key of ['input', 'output', 'error', 'tags'] as const) if (r[key] !== undefined) (n as any)[key] = r[key];
    } else if (r.k === 'attr') {
      (n.attrs ??= {})[r.key] = r.value;
    } else if (r.k === 'log') {
      n.events.push({ at: r.t - n._t, event: r.event, level: r.level, ...(r.data ? { data: r.data } : {}) });
    } else if (r.k === 'mark') {
      n.events.push({ at: r.t - n._t, event: r.name, ...(r.data ? { data: r.data } : {}) });
    }
  }
  // A node with no close record: the writer is still running it, or was killed inside it. Decided once,
  // for the whole file — a pid can be reused, so a very old file reports `killed` regardless.
  const writerAlive = pid > 0 && Date.now() - lastT < 24 * 3600_000 && pidAlive(pid);
  for (const n of nodes.values()) {
    n.at = n._t - t0;
    if (n.open) { n.ms = lastT - n._t; n.status = writerAlive ? 'running' : 'killed'; }
    const p = n._parent ? nodes.get(n._parent) : undefined;
    if (p) p.children.push(n);
  }
  const summary: TraceSummary = {
    ms: 0, turns: 0, llmCalls: 0, thinking: {}, thinkRefused: 0, embeddingCalls: 0, retrievals: 0, toolCalls: {}, nudges: {}, refusals: {}, lost: {}, warnings: 0, errors: 0,
    openNodes: 0, ended: {}, flags: [], counts: {}, promptTokens: 0, completionTokens: 0,
  };
  const bump = (m: Record<string, number>, k: string, by = 1): void => { m[k] = (m[k] ?? 0) + by; };
  for (const n of nodes.values()) {
    if (n.kind === 'agent') summary.turns++;
    if (n.kind === 'generation') {
      summary.llmCalls++;
      if (n.attrs?.['ayin.think'] === true) bump(summary.thinking, String(n.attrs['ayin.think_reason'] ?? '?'));
      if (n.attrs?.['ayin.think_refused']) summary.thinkRefused++;
    }
    if (n.kind === 'embedding') summary.embeddingCalls++;
    if (n.kind === 'retrieval') summary.retrievals++;
    if (n.kind === 'tool') bump(summary.toolCalls, n.name);
    if (n.open && n.kind !== 'session') summary.openNodes++;
    if (n.status !== 'ok') bump(summary.ended as Record<string, number>, n.status);
    summary.promptTokens += Number(n.resources?.promptTokens ?? 0);
    summary.completionTokens += Number(n.resources?.completionTokens ?? 0);
    for (const e of n.events) {
      if (e.level === 'WARN') summary.warnings++;
      if (e.level === 'ERROR') summary.errors++;
      if (/_nudged?$|nudge_|reask/.test(e.event)) bump(summary.nudges, e.event);
      else if (/_refused$|_blocked$/.test(e.event)) bump(summary.refusals, e.event);
      else if (/^agent_lost/.test(e.event)) bump(summary.lost, e.event);
    }
  }
  const pathOf = (n: ExportedNode & { _parent?: string }): string => {
    const names: string[] = [];
    for (let c: (ExportedNode & { _parent?: string }) | undefined = n; c; c = c._parent ? nodes.get(c._parent) : undefined) names.unshift(c.name);
    return names.join(' / ');
  };
  for (const n of nodes.values()) {
    for (const e of n.evals ?? []) {
      if (e.flagged) summary.flags.push({ id: n.id, path: pathOf(n), key: e.key, ...(e.label ? { label: e.label } : {}), actual: e.actual, value: e.value, condition: e.condition });
    }
  }
  for (const n of nodes.values()) { delete (n as any)._t; delete (n as any)._parent; }
  const root = rootId ? nodes.get(rootId) ?? null : null;
  summary.ms = root?.ms ?? 0;
  // Log-derived counts bubble to every ancestor, so the root already holds the session's totals; summing
  // every node would count a nudge once per level. A root never closed (killed) sums its top level.
  if (root?.counts) summary.counts = { ...root.counts };
  else for (const c of root?.children ?? []) for (const [k, v] of Object.entries(c.counts ?? {})) bump(summary.counts, k, v);
  return { format, file, summary, session: root };
}

function pidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Local trace files, newest first. */
export function listTraceFiles(): string[] {
  if (!existsSync(TRACE_DIR)) return [];
  return readdirSync(TRACE_DIR).filter((f) => f.endsWith('.jsonl'))
    .map((f) => join(TRACE_DIR, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

// ── remote: OTLP encoding ────────────────────────────────────────────

interface OtlpAttr { key: string; value: Record<string, unknown> }

function otlpValue(v: AttrValue): Record<string, unknown> {
  if (Array.isArray(v)) return { arrayValue: { values: v.map((s) => ({ stringValue: s })) } };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  return { stringValue: v };
}

/**
 * Neutral node → the attribute names the receiver reads. Langfuse and the OpenInference family
 * (Phoenix and most others) disagree about where input/output and the span type go; the GenAI
 * semantic-convention keys (`gen_ai.*`) are set by the call sites and pass through for both.
 * Resources and counters go out as `ayin.resource.*` / `ayin.count.*`.
 */
function encodeAttrs(node: Node, flavor: Flavor, resources: Record<string, number>): OtlpAttr[] {
  const a: Record<string, AttrValue> = { ...node.attrs };
  for (const [k, v] of Object.entries(resources)) a[`ayin.resource.${k}`] = v;
  for (const [k, v] of Object.entries(node.counts)) a[`ayin.count.${k}`] = v;
  const cap = remoteMaxChars();
  const input = node.input !== undefined ? clip(node.input, cap) : undefined;
  const output = node.output !== undefined ? clip(node.output, cap) : undefined;
  const isRoot = node.otlpRoot === node;
  if (flavor === 'langfuse') {
    a['langfuse.observation.type'] = node.kind === 'retrieval' ? 'retriever' : node.kind;
    if (input !== undefined) a['langfuse.observation.input'] = input;
    if (output !== undefined) a['langfuse.observation.output'] = output;
    if (isRoot) {
      if (input !== undefined) a['langfuse.trace.input'] = input;
      if (output !== undefined) a['langfuse.trace.output'] = output;
      a['langfuse.trace.name'] = node.name;
      if (typeof a['session.id'] === 'string') a['langfuse.session.id'] = a['session.id'];
      if (node.tags?.length) a['langfuse.trace.tags'] = node.tags;
      // Metadata keys are filterable too, and a tag list cannot say WHICH label is the model.
      if (typeof a['ayin.model'] === 'string') a['langfuse.trace.metadata.model'] = a['ayin.model'];
      if (typeof a['ayin.provider'] === 'string') a['langfuse.trace.metadata.provider'] = a['ayin.provider'];
    }
    if (node.error) a['langfuse.observation.level'] = 'ERROR';
  } else {
    a['openinference.span.kind'] = ({ generation: 'LLM', tool: 'TOOL', agent: 'AGENT', embedding: 'EMBEDDING', retrieval: 'RETRIEVER' } as Record<string, string>)[node.kind] ?? 'CHAIN';
    if (input !== undefined) a['input.value'] = input;
    if (output !== undefined) a['output.value'] = output;
    if (node.tags?.length) a['tag.tags'] = node.tags;
  }
  return Object.entries(a).map(([key, v]) => ({ key, value: otlpValue(v) }));
}

let buffer: Record<string, unknown>[] = [];
let bufferedBytes = 0;

function finishRemote(node: Node, endNs: bigint, resources: Record<string, number>): void {
  const t = target();
  if (!t) return;
  const parent = node.parent && node.parent.kind !== 'session' ? node.parent : undefined;
  buffer.push({
    traceId: node.traceId,
    spanId: node.id,
    ...(parent ? { parentSpanId: parent.id } : {}),
    name: node.name,
    kind: node.kind === 'generation' ? 3 : 1, // CLIENT for a call out to a model, INTERNAL otherwise
    startTimeUnixNano: String(node.startNs),
    endTimeUnixNano: String(endNs),
    attributes: encodeAttrs(node, t.flavor, resources),
    status: node.error ? { code: 2, message: node.error.slice(0, 2_000) } : { code: 1 },
  });
  bufferedBytes += Math.min(node.input?.length ?? 0, remoteMaxChars()) + Math.min(node.output?.length ?? 0, remoteMaxChars()) + 1_000;
  if (buffer.length >= FLUSH_AT_SPANS || bufferedBytes >= FLUSH_AT_BYTES) void flushTraces();
}

// ── remote: spool first, then send ───────────────────────────────────

function spoolBatch(spans: Record<string, unknown>[]): void {
  const body = {
    resourceSpans: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'ayin' } }] },
      scopeSpans: [{ scope: { name: 'ayin' }, spans }],
    }],
  };
  mkdirSync(SPOOL_DIR, { recursive: true });
  const name = `${Date.now()}-${randomBytes(4).toString('hex')}.json`;
  const tmp = join(SPOOL_DIR, `${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(body));
  renameSync(tmp, join(SPOOL_DIR, name));
}

let sending: Promise<void> | null = null;

/** Send every spooled batch, oldest first. One sender at a time; a second caller joins the first. */
function sendPending(): Promise<void> {
  if (sending) return sending;
  sending = (async () => {
    const t = target();
    if (!t) return;
    let files: string[];
    try { files = readdirSync(SPOOL_DIR).filter((f) => f.endsWith('.json')).sort(); } catch { return; }
    // Bound the spool: a backend that rejects forever (revoked key) must not fill the disk.
    const now = Date.now();
    while (files.length > SPOOL_MAX_FILES) dropSpool(files.shift()!, 'spool full');
    for (const f of files) {
      const path = join(SPOOL_DIR, f);
      try { if (now - statSync(path).mtimeMs > SPOOL_MAX_AGE_MS) { dropSpool(f, 'too old'); continue; } } catch { continue; }
      let status = 0;
      try {
        const res = await fetch(t.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...t.headers },
          body: readFileSync(path, 'utf8'),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        status = res.status;
        await res.arrayBuffer().catch(() => undefined);
      } catch (err) {
        log('WARN', 'trace_send_failed', { error: err instanceof Error ? err.message : String(err), pending: String(files.length) });
        return; // unreachable — keep everything for the next attempt
      }
      if (status >= 200 && status < 300) { try { unlinkSync(path); } catch { /* already gone */ } continue; }
      if (status === 408 || status === 429 || status >= 500) {
        log('WARN', 'trace_send_retry_later', { status: String(status) });
        return;
      }
      // Any other 4xx will fail identically forever — a bad key, a body the receiver refuses.
      log('WARN', 'trace_batch_rejected', { status: String(status), file: f });
      dropSpool(f, `rejected ${status}`);
    }
  })().finally(() => { sending = null; });
  return sending;
}

function dropSpool(file: string, why: string): void {
  try { unlinkSync(join(SPOOL_DIR, file)); log('WARN', 'trace_batch_dropped', { file, why }); } catch { /* gone */ }
}

/**
 * Write what is buffered locally, spool what is buffered for remote, then send. With `capMs`, waits at
 * most that long for the send — the turn calls it that way so a slow backend costs a turn at most
 * `capMs`, and the spool keeps the rest.
 */
export async function flushTraces(capMs?: number): Promise<void> {
  flushLocal();
  if (!target()) return;
  if (buffer.length) {
    const batch = buffer;
    buffer = [];
    bufferedBytes = 0;
    try { spoolBatch(batch); } catch (err) {
      log('WARN', 'trace_spool_failed', { error: err instanceof Error ? err.message : String(err), spans: String(batch.length) });
      return;
    }
  }
  // A send already in flight listed the spool before this batch landed — queue one more pass behind it.
  const send = sending ? sending.then(() => sendPending()) : sendPending();
  if (capMs === undefined) return send;
  await Promise.race([send, new Promise<void>((r) => setTimeout(r, capMs).unref())]);
}
