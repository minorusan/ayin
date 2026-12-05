/**
 * Agent tracing — OpenTelemetry spans over OTLP/HTTP JSON, to Langfuse or any OTLP receiver.
 *
 * THE ONE DOOR. Every span ayin emits is made here, and every byte that leaves for a tracing backend
 * leaves from `sendPending()` here. Three call sites feed it — the turn (`agent.ts#runAgent`), every
 * model call (`llm/manager.ts#llmChat`, the funnel all generation passes through) and every tool run
 * (`agent.ts`, inside the `startRun` exec so a subagent's model calls nest under its tool span).
 *
 * OFF UNLESS ASKED, and when off every entry point is a pass-through: no span objects, no timer, no
 * files. Asked means `AYIN_TRACE=on` — keys alone are NOT consent: a trace carries whole prompts, file
 * contents and command output to a third party, and LANGFUSE_* / OTEL_* are often set machine-wide for
 * some other program. With `AYIN_TRACE=on`, the target is the first of:
 *   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / OTEL_EXPORTER_OTLP_ENDPOINT (+ OTEL_EXPORTER_OTLP_HEADERS)
 *       — any OTLP receiver: Phoenix, LangSmith, Braintrust, a collector. Wins when set.
 *   LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY (+ LANGFUSE_BASE_URL, default https://cloud.langfuse.com, the EU region)
 * `AYIN_TRACE=on` with neither configured logs `trace_unconfigured` once and stays off.
 *
 * NO DEPENDENCIES. OTLP/HTTP accepts JSON; the SDK would be four packages to POST a document.
 *
 * SURVIVES THE POWER CUT. A finished batch is written to a spool file (temp + rename) BEFORE it is
 * sent, and deleted only on a 2xx. Whatever is left — the backend was down, the process was killed
 * mid-POST — is re-sent on the next boot. What can still be lost: spans finished in the last few
 * seconds before a hard kill (buffered, not yet spooled) and spans still open at the kill.
 *
 * NEVER IN THE WAY. A tracing failure must not fail, slow or reorder a turn: every export error is
 * logged and swallowed, the only await on the turn path is a capped flush at turn end.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { log } from './log.js';

type Flavor = 'langfuse' | 'otlp';
interface Target { url: string; headers: Record<string, string>; flavor: Flavor }
type AttrValue = string | number | boolean | string[];

const SPOOL_DIR = join(homedir(), '.ayin-cli', 'traces', 'spool');
const FLUSH_EVERY_MS = 5_000;
const FLUSH_AT_SPANS = 50;
/** Flush before a batch grows past this, so one POST stays well under receivers' body limits. */
const FLUSH_AT_BYTES = 2_000_000;
const SEND_TIMEOUT_MS = 10_000;
const SPOOL_MAX_FILES = 500;
const SPOOL_MAX_AGE_MS = 7 * 24 * 3600_000;

function maxChars(): number {
  const n = Number(process.env.AYIN_TRACE_MAX_CHARS);
  return Number.isFinite(n) && n > 0 ? n : 100_000;
}

// ── configuration ────────────────────────────────────────────────────

let resolved: Target | null | undefined;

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

function safeHost(url: string): string {
  try { return new URL(url).host; } catch { return '?'; }
}

export function traceEnabled(): boolean { return target() !== null; }

/** For tests: forget the resolved target so env changes take effect. */
export function resetTraceConfigForTests(): void { resolved = undefined; }

// ── spans ────────────────────────────────────────────────────────────

export type SpanKind = 'agent' | 'generation' | 'tool' | 'span';

interface SpanRec {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  root: SpanRec;
  kind: SpanKind;
  name: string;
  startNs: bigint;
  attrs: Record<string, AttrValue>;
  input?: string;
  output?: string;
  error?: string;
  /** Labels a receiver can FILTER traces by — the model ids that answered this turn, in order. */
  tags?: string[];
}

export interface SpanHandle {
  set(key: string, value: AttrValue | undefined | null): void;
  input(value: unknown): void;
  output(value: unknown): void;
  fail(message: string): void;
  /** Add a filterable label (deduplicated). Meaningful on the root: Langfuse shows trace tags only. */
  tag(value: string): void;
  /** The turn this span belongs to — a model or tool span uses it to label the whole trace. */
  root(): SpanHandle;
}

const NOOP: SpanHandle = { set() {}, input() {}, output() {}, fail() {}, tag() {}, root: () => NOOP };

const als = new AsyncLocalStorage<SpanRec>();

// Wall clock anchors the epoch once; hrtime advances it. Monotonic, so a span never ends before it starts.
const EPOCH_NS = BigInt(Date.now()) * 1_000_000n;
const HR_AT_EPOCH = process.hrtime.bigint();
function nowNs(): bigint {
  return EPOCH_NS + (process.hrtime.bigint() - HR_AT_EPOCH);
}

function text(value: unknown): string {
  const s = typeof value === 'string' ? value : safeJson(value);
  const cap = maxChars();
  return s.length > cap ? `${s.slice(0, cap)}\n…[truncated ${s.length - cap} chars]` : s;
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}

function handle(rec: SpanRec): SpanHandle {
  return {
    set(key, value) { if (value !== undefined && value !== null) rec.attrs[key] = value; },
    input(value) { rec.input = text(value); },
    output(value) { rec.output = text(value); },
    fail(message) { rec.error = message; },
    tag(value) { if (value && !(rec.tags ??= []).includes(value)) rec.tags.push(value); },
    root: () => (rec.root === rec ? handle(rec) : handle(rec.root)),
  };
}

/**
 * Run `fn` inside a span. Nests under whatever span is current; with none, starts a new trace.
 * The span ends when `fn` settles; a throw is recorded and rethrown unchanged.
 */
export async function inSpan<T>(
  kind: SpanKind, name: string, fn: (span: SpanHandle) => Promise<T>,
): Promise<T> {
  if (!target()) return fn(NOOP);
  const parent = als.getStore();
  const rec = {
    traceId: parent?.traceId ?? randomBytes(16).toString('hex'),
    spanId: randomBytes(8).toString('hex'),
    parentSpanId: parent?.spanId,
    kind, name, startNs: nowNs(), attrs: {},
  } as SpanRec;
  rec.root = parent?.root ?? rec;
  try {
    return await als.run(rec, () => fn(handle(rec)));
  } catch (err) {
    rec.error ??= err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    try { finish(rec, nowNs()); } catch (err) { log('WARN', 'trace_span_dropped', { error: String(err) }); }
  }
}

// ── OTLP encoding ────────────────────────────────────────────────────

interface OtlpAttr { key: string; value: Record<string, unknown> }

function otlpValue(v: AttrValue): Record<string, unknown> {
  if (Array.isArray(v)) return { arrayValue: { values: v.map((s) => ({ stringValue: s })) } };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  return { stringValue: v };
}

/**
 * Neutral span → the attribute names the receiver reads. Langfuse and the OpenInference family
 * (Phoenix and most others) disagree about where input/output and the span type go; the GenAI
 * semantic-convention keys (`gen_ai.*`) are set by the call sites and pass through for both.
 */
function encodeAttrs(rec: SpanRec, flavor: Flavor): OtlpAttr[] {
  const a: Record<string, AttrValue> = { ...rec.attrs };
  if (flavor === 'langfuse') {
    a['langfuse.observation.type'] = rec.kind === 'agent' ? 'agent' : rec.kind;
    if (rec.input !== undefined) a['langfuse.observation.input'] = rec.input;
    if (rec.output !== undefined) a['langfuse.observation.output'] = rec.output;
    if (rec.root === rec) {
      if (rec.input !== undefined) a['langfuse.trace.input'] = rec.input;
      if (rec.output !== undefined) a['langfuse.trace.output'] = rec.output;
      a['langfuse.trace.name'] = rec.name;
      if (typeof a['session.id'] === 'string') a['langfuse.session.id'] = a['session.id'];
      if (rec.tags?.length) a['langfuse.trace.tags'] = rec.tags;
      // Metadata keys are filterable too, and a tag list cannot say WHICH label is the model.
      if (typeof a['ayin.model'] === 'string') a['langfuse.trace.metadata.model'] = a['ayin.model'];
      if (typeof a['ayin.provider'] === 'string') a['langfuse.trace.metadata.provider'] = a['ayin.provider'];
    }
    if (rec.error) a['langfuse.observation.level'] = 'ERROR';
  } else {
    a['openinference.span.kind'] = rec.kind === 'generation' ? 'LLM' : rec.kind === 'tool' ? 'TOOL' : rec.kind === 'agent' ? 'AGENT' : 'CHAIN';
    if (rec.input !== undefined) a['input.value'] = rec.input;
    if (rec.output !== undefined) a['output.value'] = rec.output;
    if (rec.tags?.length) a['tag.tags'] = rec.tags;
  }
  return Object.entries(a).map(([key, v]) => ({ key, value: otlpValue(v) }));
}

let buffer: Record<string, unknown>[] = [];
let bufferedBytes = 0;

function finish(rec: SpanRec, endNs: bigint): void {
  const t = target();
  if (!t) return;
  buffer.push({
    traceId: rec.traceId,
    spanId: rec.spanId,
    ...(rec.parentSpanId ? { parentSpanId: rec.parentSpanId } : {}),
    name: rec.name,
    kind: rec.kind === 'generation' ? 3 : 1, // CLIENT for a call out to a model, INTERNAL otherwise
    startTimeUnixNano: String(rec.startNs),
    endTimeUnixNano: String(endNs),
    attributes: encodeAttrs(rec, t.flavor),
    status: rec.error ? { code: 2, message: rec.error.slice(0, 2_000) } : { code: 1 },
  });
  bufferedBytes += (rec.input?.length ?? 0) + (rec.output?.length ?? 0) + 1_000;
  if (buffer.length >= FLUSH_AT_SPANS || bufferedBytes >= FLUSH_AT_BYTES) void flushTraces();
}

// ── export: spool first, then send ───────────────────────────────────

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
 * Spool what is buffered, then send. With `capMs`, waits at most that long for the send — the turn
 * calls it that way so a slow backend costs a turn at most `capMs`, and the spool keeps the rest.
 */
export async function flushTraces(capMs?: number): Promise<void> {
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
