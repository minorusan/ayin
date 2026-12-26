/**
 * `ayin serve` — one daemon per machine that starts ayin sessions for a client on the network (a phone
 * app) and carries its messages to them.
 *
 * A session is an ordinary interactive ayin started with `--remote` (no screen; see ui/headless.ts). It
 * runs its own server, and that server's `/api/session/*` routes (remote.ts) are loopback-only: they hand
 * a caller an agent with an unsandboxed shell. This daemon is the ONE door the network gets to them. It
 * checks a bearer token, then forwards to the session over loopback. Nothing here talks to the agent any
 * other way: a message goes in through `handleInput` exactly as if typed, a model change is the typed
 * `/model <provider> <id>`, and a popup is answered with SendPromptReply.
 *
 * SURVIVES THE POWER CUT. Every session the daemon owns is a record in `~/.ayin-cli/serve/sessions.json`
 * (written atomically). Sessions are detached children, so restarting the daemon does not kill them. On
 * boot, and every SUPERVISE_MS after, each record is checked: a live session is adopted, a dead one is
 * started again in the same directory on the same model and `/resume`d to its conversation. A session
 * that dies within QUICK_DEATH_MS of starting, CRASH_LIMIT times running, is marked failed and left for
 * the operator — restarting a session that cannot start would only spin.
 *
 * Config: `~/.ayin-cli/serve.env` (KEY=VALUE lines), overridden by the environment:
 *   AYIN_SERVE_CWD    directory a session starts in when the request names none (default: home)
 *   AYIN_SERVE_PORT   port (default 7780), bound on every interface
 *   AYIN_SERVE_TOKEN  bearer token; generated and written to serve.env on first start when absent
 *   AYIN_SERVE_NAME   the name `/health` reports (default: the hostname)
 */
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync, chmodSync } from 'node:fs';
import { homedir, hostname, platform, uptime } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { log } from './log.js';
import type { DaemonRecord } from './prompt-server.js';

const AYIN_DIR = join(homedir(), '.ayin-cli');
const SERVE_DIR = join(AYIN_DIR, 'serve');
const ENV_FILE = join(AYIN_DIR, 'serve.env');
const STATE_FILE = join(SERVE_DIR, 'sessions.json');
const LOG_DIR = join(SERVE_DIR, 'logs');
/** Per-session context the client sent with POST /sessions (`<id>.md`); the child reads it as rules. */
const CONTEXT_DIR = join(SERVE_DIR, 'context');
const CONTEXT_MAX_CHARS = 32_000;

const DEFAULT_PORT = 7780;
const READY_TIMEOUT_MS = 120_000;
const SUPERVISE_MS = 15_000;
const QUICK_DEATH_MS = 60_000;
const CRASH_LIMIT = 3;
const WAIT_MAX_S = 120;

// ── config ────────────────────────────────────────────────────────────────────

interface ServeConfig { cwd: string; port: number; token: string; name: string }

function readEnvFile(): Record<string, string> {
  if (!existsSync(ENV_FILE)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(ENV_FILE, 'utf-8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trimStart().startsWith('#')) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

function loadConfig(): ServeConfig {
  const file = readEnvFile();
  const get = (k: string): string => (process.env[k] ?? file[k] ?? '').trim();
  let token = get('AYIN_SERVE_TOKEN');
  if (!token) {
    token = randomBytes(24).toString('hex');
    mkdirSync(AYIN_DIR, { recursive: true });
    const prev = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf-8') : '';
    writeFileSync(ENV_FILE, `${prev}${prev && !prev.endsWith('\n') ? '\n' : ''}AYIN_SERVE_TOKEN=${token}\n`, 'utf-8');
    process.stdout.write(`ayin serve: generated a token in ${ENV_FILE} — give it to the app once.\n`);
  }
  try { chmodSync(ENV_FILE, 0o600); } catch { /* not every filesystem has modes */ }
  const cwd = resolvePath(get('AYIN_SERVE_CWD') || homedir());
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`AYIN_SERVE_CWD is not a directory: ${cwd}`);
  const port = Number(get('AYIN_SERVE_PORT') || DEFAULT_PORT);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`AYIN_SERVE_PORT is not a port: ${get('AYIN_SERVE_PORT')}`);
  return { cwd, port, token, name: get('AYIN_SERVE_NAME') || hostname() };
}

// ── session records ───────────────────────────────────────────────────────────

interface ServeSession {
  id: string;
  cwd: string;
  /** What `/model` was told: 'local', 'openai', 'openrouter', … ('' = whatever the install defaults to). */
  provider: string;
  model: string;
  pid: number;
  createdAt: string;
  startedAt: string;
  /** ayin's own session id once the child has one — what `/resume` restores after a restart. */
  ayinSessionId: string | null;
  crashes: number;
  state: 'starting' | 'running' | 'failed';
  error: string | null;
  /**
   * The client's context for this session (the phone app sends the operator's machine/lab brief), or
   * null. On disk, not in the record: a restarted child must get it again, and it can be 32k chars.
   */
  contextFile?: string | null;
}

let sessions: ServeSession[] = [];

/** Set when the state file could not be read. Reported by `/health` and `GET /sessions` until fixed. */
let stateError: string | null = null;

function loadState(): void {
  if (!existsSync(STATE_FILE)) { sessions = []; return; }
  try {
    sessions = JSON.parse(readFileSync(STATE_FILE, 'utf-8')) as ServeSession[];
  } catch (e) {
    // Exiting here would crash-loop under the boot unit and serve nothing, so the file is moved aside and
    // the daemon starts empty, saying so on every read. The sessions it named keep running, unmanaged.
    const aside = `${STATE_FILE}.corrupt-${Date.now()}`;
    renameSync(STATE_FILE, aside);
    sessions = [];
    stateError = `sessions.json could not be read (${e instanceof Error ? e.message : String(e)}); moved to ${aside}. Sessions it named are no longer managed.`;
    log('ERROR', 'serve_state_corrupt', { aside });
  }
}

function saveState(): void {
  mkdirSync(SERVE_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  // fsync before the rename: without it a power cut can leave the renamed file empty.
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, `${JSON.stringify(sessions, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, STATE_FILE);
}

/**
 * A pid on record from before the last boot names nothing of ours, and may name anyone's: left in place,
 * the supervisor reads it as a hung session and kills whatever holds the number now.
 */
function forgetPreBootPids(): void {
  const bootedAt = Date.now() - uptime() * 1000;
  for (const s of sessions) if (Date.parse(s.startedAt) < bootedAt) s.pid = 0;
}

/**
 * One daemon per state file: a second one would start every dead session a second time.
 *
 * The holder is proven by its port answering `/health`, never by its pid. A pid outlives nothing: after a
 * reboot the recorded one was a thread of an unrelated service, `kill(pid, 0)` accepted it, and the daemon
 * refused to start 69,000 times in a row.
 */
async function takeLock(port: number): Promise<void> {
  mkdirSync(SERVE_DIR, { recursive: true });
  const lock = join(SERVE_DIR, 'daemon.pid');
  if (existsSync(lock)) {
    const [pid, held] = readFileSync(lock, 'utf-8').trim().split(/\s+/).map(Number);
    // A lock written before the port was recorded names none: the configured one is where it would be.
    const at = held || port;
    if (await daemonAnswers(at)) throw new Error(`another ayin serve is running (pid ${pid}, port ${at})`);
  }
  writeFileSync(lock, `${process.pid} ${port}\n`, 'utf-8');
}

async function daemonAnswers(port: number): Promise<boolean> {
  try {
    const r = await childCall(port, 'GET', '/health', undefined, 3000);
    const body = r.body as { ok?: unknown; sessions?: unknown } | null;
    return r.status === 200 && body?.ok === true && typeof body.sessions === 'number';
  } catch {
    return false; // nothing listening, or nothing that speaks HTTP — `listen` still refuses a taken port
  }
}

function alive(pid: number): boolean {
  if (pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** The child's own server, from the record it publishes (prompt-server.ts). Null until it has bound. */
function childPort(pid: number): number | null {
  const p = join(AYIN_DIR, `daemon-${pid}.json`);
  if (!existsSync(p)) return null;
  try {
    const rec = JSON.parse(readFileSync(p, 'utf-8')) as DaemonRecord;
    return rec.pid === pid && rec.port > 0 ? rec.port : null;
  } catch { return null; }
}

// ── talking to a child over loopback ─────────────────────────────────────────

interface ChildReply { status: number; body: unknown }

function childCall(port: number, method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<ChildReply> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({
      host: '127.0.0.1', port, method, path,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
      timeout: timeoutMs,
    }, (res) => {
      let text = '';
      res.setEncoding('utf-8');
      res.on('data', (c: string) => { text += c; });
      res.on('end', () => {
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* a non-JSON body is passed on as text */ }
        resolve({ status: res.statusCode ?? 502, body: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`session server did not answer ${method} ${path} within ${timeoutMs} ms`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

interface ChildInfo { sessionId: string | null; pid: number; busy: boolean; lastMessageId: string | null }

async function childInfo(s: ServeSession): Promise<ChildInfo | null> {
  const port = childPort(s.pid);
  if (!port) return null;
  try {
    const r = await childCall(port, 'GET', '/api/session', undefined, 3_000);
    const info = r.body as ChildInfo;
    // A port freed by a dead session can be taken by another: the pid must be the one we started.
    return r.status === 200 && info.pid === s.pid ? info : null;
  } catch { return null; }
}

function logTail(id: string, lines = 30): string {
  const p = join(LOG_DIR, `${id}.log`);
  if (!existsSync(p)) return '(no log)';
  return readFileSync(p, 'utf-8').split('\n').slice(-lines).join('\n');
}

/** Wait until the child has a session id — connected to its model, ready for a message. */
async function waitReady(s: ServeSession): Promise<ChildInfo> {
  const until = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < until) {
    if (!alive(s.pid)) throw new Error(`the session exited while starting:\n${logTail(s.id)}`);
    const info = await childInfo(s);
    if (info?.sessionId) return info;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`the session did not become ready within ${READY_TIMEOUT_MS / 60_000} min:\n${logTail(s.id)}`);
}

/** Post a typed line and wait for its job to end. Returns the lines the session said. */
async function typeAndWait(s: ServeSession, text: string): Promise<unknown> {
  const port = childPort(s.pid);
  const info = await childInfo(s);
  if (!port || !info?.sessionId) throw new Error(`session ${s.id} is not running`);
  const posted = await childCall(port, 'POST', '/api/session/message', { sessionId: info.sessionId, text });
  if (posted.status !== 202) throw new HttpError(posted.status, `the session refused "${text}"`, posted.body);
  const id = (posted.body as { id: string }).id;
  for (;;) {
    const r = await childCall(port, 'GET', `/api/session/message/${id}?wait=60`, undefined, 70_000);
    const job = r.body as { done: boolean; prompts?: unknown[] };
    if (r.status !== 200 || job.done || job.prompts?.length) return r.body;
  }
}

// ── lifecycle ─────────────────────────────────────────────────────────────────

let entry = '';

function spawnChild(s: ServeSession): void {
  mkdirSync(LOG_DIR, { recursive: true });
  const fd = openSync(join(LOG_DIR, `${s.id}.log`), 'a');
  const child = spawn(process.execPath, [entry, '--remote'], {
    cwd: s.cwd,
    // A record from before contextFile existed has none; a set path is passed whether or not it still
    // exists — rules.ts fails loud on a named file that is gone.
    env: s.contextFile ? { ...process.env, AYIN_REMOTE_CONTEXT: s.contextFile } : process.env,
    stdio: ['ignore', fd, fd],
    // Detached: restarting the daemon (an update, a crash) must not take the sessions with it. They are
    // adopted again on boot.
    detached: true,
    windowsHide: true,
  });
  child.unref();
  if (!child.pid) throw new Error('spawn returned no pid');
  s.pid = child.pid;
  s.startedAt = new Date().toISOString();
  s.state = 'starting';
  saveState();
  log('INFO', 'serve_session_spawned', { id: s.id, pid: child.pid, cwd: s.cwd });
}

/** Model first, then the conversation: a `/resume` replays onto whatever model is answering. */
async function bringUp(s: ServeSession, resume: boolean): Promise<unknown[]> {
  const said: unknown[] = [];
  try {
    const info = await waitReady(s);
    if (s.provider) said.push(await typeAndWait(s, `/model ${s.provider}${s.model ? ` ${s.model}` : ''}`));
    // A session that never ran a turn has no record to restore (session-store.ts writes it after one).
    if (resume && s.ayinSessionId && existsSync(join(AYIN_DIR, 'sessions', `${s.ayinSessionId}.jsonl`))) {
      said.push(await typeAndWait(s, `/resume ${s.ayinSessionId}`));
    }
    const after = await childInfo(s);
    s.ayinSessionId = after?.sessionId ?? info.sessionId;
    s.state = 'running';
    s.error = null;
  } catch (e) {
    s.state = 'failed';
    s.error = e instanceof Error ? e.message : String(e);
    if (alive(s.pid)) { try { process.kill(s.pid, 'SIGTERM'); } catch { /* already gone */ } }
  }
  saveState();
  return said;
}

/** Sessions a request or a supervise pass is starting right now: nobody else touches them meanwhile. */
const restarting = new Set<string>();
/** Consecutive supervise passes a live child did not answer. In memory: a new daemon starts counting afresh. */
const unanswered = new Map<string, number>();
const UNANSWERED_LIMIT = 8;   // ~2 min of 15 s passes

async function waitExit(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return !alive(pid);
}

/** SIGTERM, then SIGKILL. Returns once the pid is gone: a replacement must never run beside it. */
async function stopChild(pid: number): Promise<void> {
  if (!alive(pid)) return;
  try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
  if (await waitExit(pid, 10_000)) return;
  try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  await waitExit(pid, 5_000);
}

let supervising = false;

/** Adopt what is alive, restart what died. Runs after boot and on a timer, never two passes at once. */
async function supervise(): Promise<void> {
  if (supervising) return;
  supervising = true;
  try {
    for (const s of [...sessions]) await superviseOne(s);
  } finally {
    supervising = false;
  }
}

async function superviseOne(s: ServeSession): Promise<void> {
  if (s.state === 'failed' || restarting.has(s.id)) return;
  restarting.add(s.id);
  try {
    if (alive(s.pid)) {
      // A daemon that died mid-start left this one without its model or its conversation: finish the start.
      if (s.state === 'starting') { await bringUp(s, true); return; }
      if (await childInfo(s)) { unanswered.delete(s.id); return; }
      // Alive but not answering: busy, or hung. Only a child that stays silent for a minute is replaced,
      // and only after it is gone.
      const n = (unanswered.get(s.id) ?? 0) + 1;
      unanswered.set(s.id, n);
      if (n < UNANSWERED_LIMIT) return;
      log('WARN', 'serve_session_unresponsive', { id: s.id, pid: s.pid });
      await stopChild(s.pid);
      unanswered.delete(s.id);
    }
    // DELETE may have removed it while this pass was waiting.
    if (!sessions.includes(s)) return;
    const quick = Date.now() - Date.parse(s.startedAt) < QUICK_DEATH_MS;
    s.crashes = quick ? s.crashes + 1 : 0;
    if (s.crashes >= CRASH_LIMIT) {
      s.state = 'failed';
      s.error = `died ${CRASH_LIMIT} times within ${QUICK_DEATH_MS / 60_000} min of starting:\n${logTail(s.id)}`;
      saveState();
      log('WARN', 'serve_session_failed', { id: s.id });
      return;
    }
    log('INFO', 'serve_session_restart', { id: s.id, crashes: s.crashes });
    spawnChild(s);
    await bringUp(s, true);
  } catch (e) {
    s.state = 'failed';
    s.error = e instanceof Error ? e.message : String(e);
    saveState();
  } finally {
    restarting.delete(s.id);
  }
}

// ── models ────────────────────────────────────────────────────────────────────

interface ModelRow { id: string; note?: string; ctx?: number }

async function listProviders(): Promise<Array<{ id: string; label: string; configured: boolean }>> {
  const { VENDORS } = await import('./llm/vendors.js');
  const { providerCredential } = await import('./llm/providers/runtime.js');
  return [
    { id: 'local', label: 'Local endpoint', configured: true },
    ...VENDORS.map((v) => ({ id: v.id, label: v.label, configured: providerCredential(v.id).key.trim() !== '' })),
  ];
}

async function listModels(provider: string): Promise<ModelRow[]> {
  // The local endpoint serves what its operator chose; ayin does not pick it (model-picker.ts).
  if (provider === 'local') return [];
  const { vendor } = await import('./llm/vendors.js');
  const v = vendor(provider);
  if (!v) throw new HttpError(404, `no provider ${provider}`);
  if (v.id === 'openai') {
    const { openAiChatModels, rankForAgentic } = await import('./model-picker.js');
    return rankForAgentic(await openAiChatModels()).map((m) => ({ id: m.id, note: m.tag }));
  }
  const { createOpenAiProvider } = await import('./llm/providers/openai.js');
  const cat = await createOpenAiProvider(v.id).models?.();
  if (!cat) throw new HttpError(502, `${v.label} returned no catalogue — check its key`);
  return cat.models.map((m) => ({ id: m.name, note: m.parameterSize || undefined, ctx: m.ctx || undefined }));
}

// ── HTTP ──────────────────────────────────────────────────────────────────────

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly detail?: unknown) { super(message); }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1_000_000) throw new HttpError(413, 'body over 1 MB');
  }
  if (!body.trim()) return {};
  try { return JSON.parse(body) as Record<string, unknown>; } catch { throw new HttpError(400, 'body is not JSON'); }
}

function str(v: unknown): string { return typeof v === 'string' ? v.trim() : ''; }

/** Wrong-token attempts per address: past AUTH_FAILS_MAX within AUTH_WINDOW_MS the address is refused. */
const authFails = new Map<string, number[]>();
const AUTH_FAILS_MAX = 10;
const AUTH_WINDOW_MS = 60_000;

function authLocked(addr: string): boolean {
  const recent = (authFails.get(addr) ?? []).filter((t) => Date.now() - t < AUTH_WINDOW_MS);
  authFails.set(addr, recent);
  return recent.length >= AUTH_FAILS_MAX;
}

function tokenOk(req: IncomingMessage, token: string): boolean {
  const got = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]?.trim() ?? '';
  const a = Buffer.from(got);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function publicSession(s: ServeSession, info: ChildInfo | null): Record<string, unknown> {
  return {
    id: s.id, cwd: s.cwd, provider: s.provider, model: s.model, createdAt: s.createdAt,
    state: s.state, error: s.error, alive: alive(s.pid), busy: info?.busy ?? false,
    lastMessageId: info?.lastMessageId ?? null,
  };
}

function find(id: string): ServeSession {
  const s = sessions.find((x) => x.id === id);
  if (!s) throw new HttpError(404, `no session ${id}`);
  return s;
}

/** Forward to the child's own route, naming the child's session id for it. */
async function forward(s: ServeSession, method: string, path: string, body?: Record<string, unknown>): Promise<ChildReply> {
  const port = childPort(s.pid);
  const info = await childInfo(s);
  if (!port || !info?.sessionId) throw new HttpError(503, `session ${s.id} is ${s.state === 'failed' ? `failed: ${s.error}` : 'not running yet'}`);
  const p = path.replace('{sid}', encodeURIComponent(info.sessionId));
  return childCall(port, method, p, body ? { ...body, sessionId: info.sessionId } : undefined, 130_000);
}

async function route(cfg: ServeConfig, version: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, body: unknown): void => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const url = new URL(req.url ?? '/', 'http://local');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method ?? 'GET';

  // Liveness carries nothing a stranger can use: the app lists machines by it before it has a token.
  if (method === 'GET' && path === '/health') {
    send(200, { ok: true, name: cfg.name, platform: platform(), version, sessions: sessions.filter((s) => s.state !== 'failed').length, stateError });
    return;
  }
  const addr = req.socket.remoteAddress ?? '';
  if (authLocked(addr)) { send(429, { error: 'too many wrong tokens — wait a minute' }); return; }
  if (!tokenOk(req, cfg.token)) {
    authFails.get(addr)?.push(Date.now());
    log('WARN', 'serve_refused', { from: addr, path });
    send(401, { error: 'missing or wrong bearer token' });
    return;
  }

  if (method === 'GET' && path === '/models') { send(200, { defaultCwd: cfg.cwd, providers: await listProviders() }); return; }
  // The key is verified against OpenRouter before it is written, and never echoed or logged.
  if (method === 'POST' && path === '/providers/openrouter/key') {
    const body = await readJson(req);
    const { saveOpenRouterKey } = await import('./tools/defs/openrouter_auth.js');
    const r = await saveOpenRouterKey(str(body.key));
    if (!r.ok) throw new HttpError(400, r.reason);
    log('INFO', 'serve_openrouter_key_saved', { from: addr });
    send(200, { ok: true, account: r.account, models: r.models, free: r.free, tools: r.tools });
    return;
  }
  let m = /^\/models\/([\w-]+)$/.exec(path);
  if (method === 'GET' && m) { send(200, { provider: m[1], models: await listModels(m[1]) }); return; }

  if (method === 'GET' && path === '/sessions') {
    send(200, { stateError, sessions: await Promise.all(sessions.map(async (s) => publicSession(s, await childInfo(s)))) });
    return;
  }
  if (method === 'POST' && path === '/sessions') {
    const body = await readJson(req);
    const cwd = resolvePath(str(body.cwd) || cfg.cwd);
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new HttpError(400, `not a directory: ${cwd}`);
    const provider = str(body.provider);
    const model = str(body.model);
    if (!provider) throw new HttpError(400, 'provider is required: GET /models lists them ("local" for the endpoint\'s own model)');
    if (provider !== 'local' && !model) throw new HttpError(400, `model is required for ${provider}: GET /models/${provider}`);
    if (body.context !== undefined && typeof body.context !== 'string') throw new HttpError(400, 'context must be a string');
    const context = str(body.context);
    if (context.length > CONTEXT_MAX_CHARS) throw new HttpError(413, `context is ${context.length} chars; the limit is ${CONTEXT_MAX_CHARS}`);
    const now = new Date().toISOString();
    const s: ServeSession = {
      id: randomUUID().slice(0, 8), cwd, provider, model, pid: 0, createdAt: now, startedAt: now,
      ayinSessionId: null, crashes: 0, state: 'starting', error: null, contextFile: null,
    };
    if (context) {
      mkdirSync(CONTEXT_DIR, { recursive: true });
      s.contextFile = join(CONTEXT_DIR, `${s.id}.md`);
      writeFileSync(s.contextFile, `${context}\n`, { mode: 0o600 });
    }
    sessions.push(s);
    restarting.add(s.id);
    try {
      spawnChild(s);
      const said = await bringUp(s, false);
      send(s.state === 'running' ? 201 : 502, { session: publicSession(s, await childInfo(s)), said });
    } finally {
      restarting.delete(s.id);
    }
    return;
  }

  m = /^\/sessions\/([\w-]+)(\/.*)?$/.exec(path);
  if (!m) throw new HttpError(404, 'routes: GET /health · GET /models · GET /models/<provider> · POST /providers/openrouter/key · GET|POST /sessions · /sessions/<id>/…');
  const s = find(m[1]);
  const sub = m[2] ?? '';

  if (sub === '' && method === 'GET') { send(200, publicSession(s, await childInfo(s))); return; }
  if (sub === '' && method === 'DELETE') {
    sessions = sessions.filter((x) => x.id !== s.id);
    saveState();
    if (s.contextFile) rmSync(s.contextFile, { force: true });
    // `/quit` first: it releases the model hold and removes the session's server record. A signal is the
    // fallback — on Windows SIGTERM is TerminateProcess, and no handler runs at all.
    const pid = s.pid;
    void forward(s, 'POST', '/api/session/message', { text: '/quit' }).catch(() => null)
      .then(() => waitExit(pid, 5_000))
      .then((gone) => (gone ? undefined : stopChild(pid)))
      .catch((e: unknown) => log('WARN', 'serve_end_failed', { id: s.id, error: String(e) }));
    send(200, { ended: s.id });
    return;
  }
  if (sub === '/model' && method === 'POST') {
    const body = await readJson(req);
    const provider = str(body.provider);
    const model = str(body.model);
    if (!provider) throw new HttpError(400, 'provider is required');
    const said = await typeAndWait(s, `/model ${provider}${model ? ` ${model}` : ''}`);
    s.provider = provider;
    s.model = model;
    saveState();
    send(200, { said });
    return;
  }
  if (sub === '/message' && method === 'POST') {
    const body = await readJson(req);
    const r = await forward(s, 'POST', '/api/session/message', { text: str(body.text) });
    send(r.status, r.body);
    return;
  }
  const mm = /^\/message\/([\w-]+)$/.exec(sub);
  if (mm && method === 'GET') {
    const waitS = Number(url.searchParams.get('wait') ?? '0');
    if (!Number.isFinite(waitS) || waitS < 0 || waitS > WAIT_MAX_S) throw new HttpError(400, `wait is seconds, 0..${WAIT_MAX_S}`);
    const r = await forward(s, 'GET', `/api/session/message/${mm[1]}?wait=${waitS}`);
    send(r.status, r.body);
    return;
  }
  if (sub === '/prompts' && method === 'GET') {
    const r = await forward(s, 'GET', '/api/session/prompts?sessionId={sid}');
    send(r.status, r.body);
    return;
  }
  if (sub === '/prompts/reply' && method === 'POST') {
    const body = await readJson(req);
    const r = await forward(s, 'POST', '/api/session/prompts/reply', { promptId: str(body.promptId), replyId: str(body.replyId) });
    send(r.status, r.body);
    return;
  }
  throw new HttpError(404, `/sessions/${s.id}: GET · DELETE · POST /model · POST /message · GET /message/<id>?wait= · GET /prompts · POST /prompts/reply`);
}

export async function runServe(args: string[], version: string): Promise<number> {
  if (args[0] === 'install') {
    const { installServeService } = await import('./serve-install.js');
    return installServeService();
  }
  if (args.length) {
    process.stderr.write('usage: ayin serve            run the daemon\n       ayin serve install    start it at boot (systemd user unit · launchd agent · Windows Startup)\n');
    return 2;
  }
  entry = process.argv[1];
  const cfg = loadConfig();
  await takeLock(cfg.port);
  loadState();
  forgetPreBootPids();

  const server = createServer((req, res) => {
    route(cfg, version, req, res).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) log('ERROR', 'serve_route_failed', { error: e instanceof Error ? e.message : String(e) });
      if (!res.headersSent) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e), ...(e instanceof HttpError && e.detail ? { detail: e.detail } : {}) }));
      }
    });
  });
  // Long-polls hold a request for up to WAIT_MAX_S; the default request timeout must not cut them.
  server.requestTimeout = 0;
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, '0.0.0.0', () => resolveListen());
  });
  process.stdout.write(`ayin serve: ${cfg.name} on port ${cfg.port} · sessions start in ${cfg.cwd} · ${sessions.length} session(s) on record\n`);
  if (stateError) process.stdout.write(`ayin serve: ${stateError}\n`);
  // AFTER the port is bound: `/health` answers while dead sessions come back, which can take minutes.
  // Records left `starting` by a daemon that died mid-start are finished there too.
  const tick = (): void => { void supervise().catch((e) => log('WARN', 'serve_supervise_failed', { error: String(e) })); };
  tick();
  setInterval(tick, SUPERVISE_MS).unref();
  await new Promise<never>(() => { /* serve until killed */ });
  return 0;
}
