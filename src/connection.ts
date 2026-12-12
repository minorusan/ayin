/**
 * Connection — the HTTP edge. ONE configured endpoint, no discovery.
 *
 * Every LLM call goes to `POST <endpoint>/api/generate`; the endpoint comes from the `AYIN_MODEL_URL`
 * env var, else `/set llm-url`, else loopback. There is no service mesh, no registry, nothing to look
 * up: if the endpoint is wrong the call fails loudly instead of silently probing alternatives.
 */

import { fetch as undiciFetch, Agent } from 'undici';
// gemma4 with thinking on long prompts can take 10+ min; lift undici's 300s default
// headersTimeout/bodyTimeout. /api/generate buffers the whole response and sends nothing —
// no headers, no bytes — until generation is done, so a long call sits as an idle connection
// the entire time; past 300s undici's own client-side default kills it with a
// HeadersTimeoutError, surfaced here as a bare "fetch failed".
//
// A prior version of this fix called `setGlobalDispatcher()` and used the bare global
// `fetch()` — verified (2026-07-27, isolated local repro) to do NOTHING: Node's built-in
// global `fetch` runs on its OWN internally bundled undici instance, a separate module
// singleton from whatever `undici` is installed in node_modules. `setGlobalDispatcher` from
// the npm package configures that package's singleton, which Node's global fetch never
// consults — every call silently kept undici's stock 300s default the whole time. Passing an
// `Agent` from the npm package as `{ dispatcher }` to the GLOBAL fetch fails outright (an
// immediate "invalid onError method" from the version/instance mismatch) rather than being
// ignored. The only combination that actually works: fetch AND Agent from the *same* undici
// import, with the agent passed explicitly per call — that guarantees one instance, no
// singleton to miss. TCP keepalive is layered on top in case a NAT/router along the way ever
// separately reaps a long-idle connection; it isn't what fixes the 300s failure itself.
const llmAgent = new Agent({
  headersTimeout: 30 * 60 * 1000,
  bodyTimeout: 30 * 60 * 1000,
  connect: { keepAlive: true, keepAliveInitialDelay: 15_000 },
});

/**
 * The id of the generation currently in flight, so the wait narrator can locate it in the backend's
 * GPU queue and report a real position. Module-level because the narrator watches from the side —
 * threading it through every call site would touch the whole agent loop for a status string.
 */
let inFlightRequestId = '';
function setInFlightRequestId(id: string): void { inFlightRequestId = id; }
export function currentRequestId(): string { return inFlightRequestId; }

/**
 * Is a model call of OURS out right now?
 *
 * The id used to be set and never cleared, so it answered "what did we last send" — useless for
 * deciding whether the shared card is busy on our behalf or somebody else's. It is cleared when the
 * call settles now, and that single fact is what stops the status bar reporting other people's work
 * as this session's. See llm-events.ts.
 */
export function llmCallInFlight(): boolean { return inFlightRequestId !== ''; }

import { hasPendingImages, takePendingImages } from './image.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { log as fileLog } from './log.js';
import { liveLlm } from './live-mirror.js';
import { addMessage } from './ui/index.js';
import { getConfigString } from './prompts.js';

/**
 * Resolve the LLM endpoint's base URL — the ONE place, so no two call sites can disagree.
 *
 * Priority order:
 *   1. `AYIN_MODEL_URL` env (set by a dispatcher, or by your shell)
 *   2. persisted per-machine config `llmUrl` in ~/.ayin-cli/prompts.json (`/set llm-url …`)
 *   3. http://localhost:9100 — ONLY correct when the endpoint runs on THIS machine.
 *
 * The env var and the config key are the whole story: one name each, no aliases. An install that
 * still exports an older spelling resolves to the localhost default, which fails loudly against a
 * remote endpoint rather than quietly serving the wrong one.
 */
export function llmBaseUrl(): string {
  if (process.env.AYIN_MODEL_URL) return process.env.AYIN_MODEL_URL;
  const configured = getConfigString('llmUrl');
  if (configured) return configured;
  return 'http://localhost:9100';
}

/**
 * Base of the endpoint's OpenAI-compatible surface, the part an SDK appends `/chat/completions` to.
 * env AYIN_LLM_CHAT_URL → `llmChatUrl` (`/set llm-chat-url …`) → `<llmUrl>/v1`. Separate from llmUrl
 * because a gateway may serve that surface on another port than its `/api/generate` contract.
 */
export function llmChatBaseUrl(): string {
  const set = (process.env.AYIN_LLM_CHAT_URL ?? '').trim() || getConfigString('llmChatUrl');
  return (set || `${llmBaseUrl()}/v1`).replace(/\/+$/, '');
}

// ── Config ──────────────────────────────────────────────────────────

const LOG_DIR = join(homedir(), '.ayin-cli', 'logs');

// ── State ───────────────────────────────────────────────────────────

let connected = false;
let activeLlmController: AbortController | null = null;

type ConnectionListener = (state: 'connected' | 'disconnected') => void;
let _onStateChange: ConnectionListener = () => {};

export function onConnectionChange(fn: ConnectionListener): void {
  _onStateChange = fn;
}

export function isConnected(): boolean {
  return connected;
}

export function cancelActiveThinking(): boolean {
  if (!activeLlmController) return false;
  activeLlmController.abort();
  activeLlmController = null;
  return true;
}

// ── Init (nothing to negotiate — just mark ready) ──────────────────────

export async function connect(): Promise<void> {
  mkdirSync(LOG_DIR, { recursive: true });
  connected = true;
  _onStateChange('connected');
}

export async function disconnect(): Promise<void> {
  connected = false;
}

// ── LLM call ────────────────────────────────────────────────────────

/**
 * Send structured messages to the configured endpoint (`POST /api/generate`).
 * Passes thinking=true when --thinking flag is active. Retries once on transient errors.
 * No endpoint means an error naming the fix — never a silent hosted-model call.
 */
/**
 * A tool schema on the wire, and a call coming back.
 *
 * Declared structurally here rather than imported from `llm/provider.ts`: connection.ts is the
 * TRANSPORT and sits below the provider abstraction — importing upward would make a cycle out of a
 * shape that is three fields wide.
 */
export interface NativeToolSchema {
  name: string;
  description: string;
  parameters: Array<{ name: string; type: string; description: string; required?: boolean }>;
}
export interface NativeToolCall {
  name?: string;
  arguments?: Record<string, unknown>;
}

export async function llmChat(
  messages: Array<{ role: string; content: string }>,
  opts: {
    temperature?: number;
    thinking?: boolean;
    /** Schemas to declare to the RUNTIME. Sent only when a provider asks; endpoints that predate the
     *  field ignore it, which is why this is safe to send at all. */
    tools?: NativeToolSchema[];
    /** Called with the endpoint's own parsed calls, when it returned any. */
    onToolCalls?: (calls: NativeToolCall[]) => void;
    /**
     * Called with what the call cost, when the endpoint reported it (`promptTokens`/`evalTokens`).
     *
     * A callback for the same reason `onToolCalls` is one: this function's contract is messages → text,
     * ten modules depend on it, and only the caller that DISPLAYS a price cares. An endpoint that predates
     * the fields simply never triggers it, and "not reported" stays distinguishable from zero.
     */
    onUsage?: (usage: { in: number; out: number }) => void;
    /** Called with the model's thinking (`thinking`, or the older `reasoning`), when it returned any. */
    onThinking?: (text: string) => void;
    /** Called when `thinking` was asked for and the endpoint refused it; the call is then made without. */
    onThinkRefused?: (message: string) => void;
  } = {},
): Promise<string> {
  const llmUrl = await getLlmUrl();

  if (!llmUrl) {
    // NO SILENT ESCALATION TO OPENAI. This used to notice a stored key and quietly bill the operator
    // for a call they thought was local — with a hardcoded two-generation-old model, and only the first
    // tool call of the reply honoured. Dropped deliberately (operator's call, 2026-08-14): a provider
    // that costs money is CHOSEN, via `/model openai`, never fallen into because a local service was
    // down. `llm/providers/openai.ts` is the one OpenAI path, and it is entered on purpose.
    throw new Error(
      `No reachable LLM endpoint at ${llmBaseUrl()}. Point ayin at yours: ` +
      `set env AYIN_MODEL_URL=http://<host>:9100 or run \`/set llm-url http://<host>:9100\`. ` +
      `Or switch to the hosted model with \`/model openai\` (needs a key: \`/openai sk-…\`).`,
    );
  }

  const MAX_ATTEMPTS = 2;
  const RETRY_DELAY_MS = 15_000;
  let lastErr: unknown;

  const images = takePendingImages();
  // Per call, never global: the caller decided. Dropped for the rest of this call if the endpoint refuses.
  let think = opts.thinking === true;

  let coolingWaitedMs = 0;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    activeLlmController = controller;
    // 20 min, not 10. The old ceiling fired while the request was still QUEUED — not stuck — and
    // undici surfaces an abort as `TypeError: fetch failed`, so a plain wait was reported as a
    // network error. The backend's own undici allows 30 min; this stays under it so a real hang is
    // still bounded.
    const timeout = setTimeout(() => controller.abort(), 20 * 60_000);

    try {
      // A correlation id per attempt, so the wait narrator can find THIS request in the backend's
      // GPU queue and report an actual position ("queued #4/6") instead of just the total depth.
      // Backends that don't know the field ignore it.
      const requestId = `${randomUUID().slice(0, 8)}`;
      setInFlightRequestId(requestId);

      // A PERSON IS WAITING ON THIS ONE — declared per request, expiring with it.
      //
      // The gateway queues by priority and, without a claim, ayin arrives at the bottom: every
      // background job that fires while a turn waits walks past it. On a box whose habits fire about
      // once a minute that is not "deprioritised", it is starved — a turn that generates in a second
      // took minutes and looked exactly like a hang.
      //
      // This is deliberately NOT a lock. Nothing is held between calls, so there is nothing to
      // release, nothing to keep alive with a timer, and nothing left behind when this process is
      // killed — the three ways the lock this replaced went wrong. It asks to be treated as work
      // someone is watching, which the gateway grants as normal priority; jumping AHEAD of a person's
      // own chat still requires a token ayin does not have and should not want.
      const body: Record<string, unknown> = {
        messages, temperature: opts.temperature ?? 0.7, requestId,
        priority: 'interactive',
        owner: 'ayin',
      };
      if (think) body.think = true;
      if (images.length) body.images = images;
      if (opts.tools?.length) body.tools = opts.tools;

      const reqStart = Date.now();
      const reqBytes = JSON.stringify(body).length;
      fileLog('INFO', 'llm_fetch_start', { url: `${llmUrl}/api/generate`, attempt: String(attempt), reqBytes: String(reqBytes), images: String(images.length) });
      liveLlm('issued', { url: `${llmUrl}/api/generate` });

      const res = await undiciFetch(`${llmUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
        dispatcher: llmAgent,
      });
      fileLog('INFO', 'llm_fetch_headers', { status: String(res.status), elapsedMs: String(Date.now() - reqStart) });

      if (!res.ok) {
        const errBody = await res.text();
        /**
         * THE GATEWAY IS COOLING — wait, do not fail. The gateway pauses its queue while the machine
         * it runs on is too hot, and answers `503 {code:"gpu_cooling", retryAfterS, error}` meanwhile.
         * That is a schedule, not an error: the request waits `retryAfterS`, asks again, and spends no
         * attempt. The pause has no known end (it lifts at a temperature, not a time), so the bound is
         * total time: COOLING_MAX_MIN per call, after which the call fails loud rather than wait for a
         * gateway that never cools. Interruptible — Ctrl+C aborts `activeLlmController`, this controller.
         */
        const cooling = res.status === 503 ? gpuCoolingOf(errBody) : null;
        if (cooling && coolingWaitedMs < COOLING_MAX_MIN * 60_000) {
          const waitS = cooling.retryAfterS;
          fileLog('WARN', 'llm_gpu_cooling', { waitS: String(waitS), why: cooling.why, waitedMin: String(Math.round(coolingWaitedMs / 60_000)) });
          addMessage('system', `Gateway cooling pause (${cooling.why}) — waiting, ${Math.round(coolingWaitedMs / 60_000)} min so far; asking again in ${waitS}s.`);
          coolingWaitedMs += waitS * 1000;
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, waitS * 1000);
            controller.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
          });
          if (controller.signal.aborted) {
            const e = new Error('aborted while waiting out the GPU cooling pause');
            e.name = 'AbortError';
            throw e;
          }
          attempt--;
          continue;
        }
        /**
         * THINKING REFUSED IS NOT A FAILED CALL. The endpoint answers 400 when the preset's think toggle
         * is off or the model cannot think — it never silently answers without. The turn should not
         * die over an upgrade, so the same request goes again without `think`, at once, and the
         * refusal is reported to the caller (which puts it on the trace). Not a retry attempt.
         */
        if (think && res.status === 400 && /think/i.test(errBody)) {
          think = false;
          fileLog('WARN', 'llm_think_refused', { error: errBody.slice(0, 300) });
          opts.onThinkRefused?.(errBody.slice(0, 300));
          attempt--;
          continue;
        }
        throw new Error(`endpoint ${res.status}: ${errBody}`);
      }

      const bodyText = await res.text();
      fileLog('INFO', 'llm_body_received', { bodyBytes: String(bodyText.length), elapsedMs: String(Date.now() - reqStart) });

      type Body = { content?: string; thinking?: string; reasoning?: string; toolCalls?: NativeToolCall[]; promptTokens?: number; evalTokens?: number };
      let data: Body;
      try {
        data = JSON.parse(bodyText) as Body;
      } catch {
        const preview = bodyText.substring(0, 500);
        fileLog('ERROR', 'llm_body_parse_failed', { preview, bodyBytes: String(bodyText.length) });
        throw new Error(`endpoint body parse failed (${bodyText.length}B): ${preview}`);
      }
      // Structured calls, when the endpoint parsed them for us. Handed to the caller rather than
      // returned, so this function's contract (messages → text) is unchanged for every existing
      // caller — only the provider that ASKED for tools looks at them.
      if (data.toolCalls?.length) opts.onToolCalls?.(data.toolCalls);
      const thought = data.thinking || data.reasoning;
      if (thought) opts.onThinking?.(thought);
      // The counts the runtime already sent. `promptTokens` alone is still worth reporting — a gateway
      // that streams cannot always know the output count, and half the price is not no price.
      if (typeof data.promptTokens === 'number' || typeof data.evalTokens === 'number') {
        opts.onUsage?.({ in: data.promptTokens ?? 0, out: data.evalTokens ?? 0 });
      }
      let text = data.content || '';
      text = text.replace(/^[\s\S]*<\/think>\s*/g, '').trim();
      fileLog('INFO', 'llm_done', { textBytes: String(text.length), elapsedMs: String(Date.now() - reqStart) });
      liveLlm('returned', { elapsedMs: Date.now() - reqStart });
      setInFlightRequestId('');
      return text;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      liveLlm('failed', { error: msg });
      const transient =
        msg.includes('fetch failed') ||
        msg.includes('ECONNRESET') ||
        msg.includes('ECONNREFUSED') ||
        msg.includes('endpoint 502') ||
        msg.includes('endpoint 503') ||
        msg.includes('endpoint 504') ||
        // 500 IS TRANSIENT FROM THIS ENDPOINT. Ollama answers 500 for "Did not receive done or success
        // response in stream" — the server is up, the stream broke mid-generation. Measured: 2 of 981
        // requests, and BOTH killed their instance outright — one died at round 28 of 90 after
        // 14 minutes of work, with the retry already written and one line away from being used. A 500
        // that is genuinely deterministic costs one extra attempt and then fails as before.
        msg.includes('endpoint 500');

      const aborted = controller.signal.aborted && !transient;
      if (controller.signal.aborted && transient) {
        // Our abort, dressed up as a network failure by undici. Say which it was.
        throw new Error('gave up after 20 min — the request was still waiting for the shared GPU, not stuck.');
      }
      if (!transient || aborted || attempt >= MAX_ATTEMPTS) { setInFlightRequestId(''); throw err; }

      fileLog('WARN', 'llm_transient_error_retrying', { attempt: String(attempt), error: msg.substring(0, 200), waitMs: String(RETRY_DELAY_MS) });
      await new Promise<void>(resolve => setTimeout(resolve, RETRY_DELAY_MS));
    } finally {
      clearTimeout(timeout);
      if (activeLlmController === controller) activeLlmController = null;
    }
  }

  setInFlightRequestId('');
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}


/** Longest a single call waits out cooling pauses before it fails loud. */
const COOLING_MAX_MIN = 60;

/** The gateway's cooling refusal (`503 {code:"gpu_cooling", retryAfterS, error}`), or null for any other 503. */
function gpuCoolingOf(body: string): { retryAfterS: number; why: string } | null {
  let j: { code?: string; retryAfterS?: number; error?: string };
  try { j = JSON.parse(body); } catch { return null; } // not JSON: an ordinary 503, handled below
  if (j.code !== 'gpu_cooling') return null;
  const s = Number(j.retryAfterS);
  if (!(Number.isFinite(s) && s > 0)) throw new Error(`gateway sent gpu_cooling without a usable retryAfterS: ${body.slice(0, 200)}`);
  return { retryAfterS: s, why: String(j.error ?? 'no reason given') };
}

/**
 * A ROUND THAT MUST END IN A TOOL CALL — the endpoint's OpenAI-compatible route, `tool_choice: required`.
 *
 * `/api/generate` has nowhere to say "a call, not prose", and that gap is what the whole family of
 * no-call guards in the loop exists to paper over. The same host serves `/v1/chat/completions`, where
 * the choice can be stated and the server decodes exactly one call to a listed tool or fails the
 * request saying why. Same door: the configured endpoint, nothing else.
 *
 * Returns NULL when this route cannot serve the call — the route is not there (404, remembered for the
 * process so it is asked once), or an image is waiting and only `/api/generate` carries images. The
 * caller then generates the ordinary way. Any other failure throws; the caller decides.
 *
 * One attempt, no retry loop: the fallback is a working transport that already retries.
 */
let chatCompletionsAbsent = false;

export interface ChatCompletionsResult { content: string; toolCalls: NativeToolCall[]; usage?: { in: number; out: number } }

export async function llmChatRequired(
  messages: Array<Record<string, unknown>>,
  opts: { tools: unknown[]; temperature?: number },
): Promise<ChatCompletionsResult | null> {
  if (chatCompletionsAbsent || hasPendingImages()) return null;
  const llmUrl = await getLlmUrl();
  if (!llmUrl) return null;
  const controller = new AbortController();
  activeLlmController = controller;
  const timeout = setTimeout(() => controller.abort(), 20 * 60_000);
  const url = `${llmChatBaseUrl()}/chat/completions`;
  const started = Date.now();
  try {
    liveLlm('issued', { url });
    fileLog('INFO', 'llm_fetch_start', { url, attempt: '1', toolChoice: 'required' });
    const res = await undiciFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages, tools: opts.tools, tool_choice: 'required', temperature: opts.temperature ?? 0.7 }),
      signal: controller.signal,
      dispatcher: llmAgent,
    });
    if (res.status === 404) {
      chatCompletionsAbsent = true;
      fileLog('INFO', 'llm_required_route_absent', { url });
      liveLlm('failed', { error: 'route absent' });
      return null;
    }
    const bodyText = await res.text();
    if (!res.ok) throw new Error(`endpoint ${res.status}: ${bodyText.slice(0, 500)}`);
    type Call = { function?: { name?: string; arguments?: unknown } };
    type Body = { choices?: Array<{ message?: { content?: string | null; tool_calls?: Call[] } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    const data = JSON.parse(bodyText) as Body;
    const msg = data.choices?.[0]?.message;
    const toolCalls: NativeToolCall[] = (msg?.tool_calls ?? []).map((c) => {
      const raw = c.function?.arguments;
      let args: Record<string, unknown> = {};
      // The OpenAI shape carries arguments as a JSON STRING; a lenient server may send the object.
      if (typeof raw === 'string') { try { args = JSON.parse(raw) as Record<string, unknown>; } catch { args = {}; } }
      else if (raw && typeof raw === 'object') args = raw as Record<string, unknown>;
      return { name: c.function?.name, arguments: args };
    });
    fileLog('INFO', 'llm_done', { textBytes: String((msg?.content ?? '').length), elapsedMs: String(Date.now() - started), toolChoice: 'required', calls: String(toolCalls.length) });
    liveLlm('returned', { elapsedMs: Date.now() - started });
    const usage = data.usage ? { in: data.usage.prompt_tokens ?? 0, out: data.usage.completion_tokens ?? 0 } : undefined;
    return { content: (msg?.content ?? '').replace(/^[\s\S]*<\/think>\s*/g, '').trim(), toolCalls, ...(usage ? { usage } : {}) };
  } catch (err) {
    liveLlm('failed', { error: err instanceof Error ? err.message : String(err) });
    throw err;
  } finally {
    clearTimeout(timeout);
    if (activeLlmController === controller) activeLlmController = null;
  }
}

/** Simple single-prompt call (for summarizer etc.) */
export async function llmCall(prompt: string): Promise<string> {
  return llmChat([{ role: 'user', content: prompt }]);
}

// ── Endpoint reachability (resolved by llmBaseUrl(); probed once per process) ─────

let _llmUrl: string | null = null;

async function getLlmUrl(): Promise<string | null> {
  if (_llmUrl) return _llmUrl;

  const override = llmBaseUrl();
  try {
    const check = await fetch(`${override}/api/status`, { signal: AbortSignal.timeout(2000) });
    if (check.ok) {
      _llmUrl = override;
      fileLog('INFO', 'llm_url_resolved', { url: override });
      return override;
    }
  } catch { /* no endpoint */ }
  return null;
}

// ── Removed surface, kept as a loud stub ─────────────────────────────────────
// Sessions are local files (see session-store.ts); there is no remote session sync in ayin. This
// throws rather than returning a plausible empty result, so any caller still reaching for it fails
// visibly instead of appearing to sync.

export async function sendRequest<TReq = unknown, TRes = unknown>(
  _request: unknown,
): Promise<TRes> {
  throw new Error('sendRequest: remote session sync is not part of ayin — sessions are local files');
}
