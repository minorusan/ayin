/**
 * The OPENAI provider — the one ayin can run on with nothing but a key.
 *
 * Everything else about ayin assumes a model you host: the whole point of the port is that the agent
 * does not care what serves it. This provider is the exception that makes the repo testable — a clone
 * with no GPU, no runtime and no model download works as soon as `/openai sk-…` succeeds, which is why
 * it is the default when nothing else is configured (`select.ts`).
 *
 * ON THE OFFICIAL SDK (`openai`, a runtime dependency), not hand-rolled HTTP. One client means one
 * definition of the base URL, the auth header, retry policy and error shape. There WAS a second,
 * hand-rolled path — an "emergency fallback" in `connection.ts` that fired when no local endpoint
 * answered — and being a second definition is exactly how it rotted: it pinned `gpt-4.1`, honoured only
 * the FIRST tool call in a reply, and sidestepped the gate forbidding a stale model default by living
 * in another file. It is gone, and a gate now forbids any hand-rolled request to the API.
 *
 * THREE THINGS THAT MAKE IT DIFFERENT FROM THE LOCAL PROVIDERS
 *
 * 1. It costs money per token, so it is never ESCALATED to. It may be the default when nothing is
 *    configured, and it may be chosen with `/model openai` — but a configured endpoint that is merely
 *    unreachable falls back to `direct`, never here. A slow local service must not become a bill.
 *
 * 2. `tools: 'native'` — the API takes function schemas and returns structured `tool_calls`, so the
 *    model never has to be taught ayin's text format, and ayin's prompt drops its tool catalogue
 *    entirely. Tool-call arguments come back as a JSON STRING here (unlike Ollama, which returns an
 *    object), which is the one shape difference worth knowing when reading `renderToolCalls`.
 *
 * 3. The key arrives through the provider runtime (`providerCredential`), so this file does not know
 *    where credentials live — the same seam that keeps `config` and `log` out of here.
 *
 * WHAT IT DOES NOT IMPLEMENT: acquire / authority / telemetry / events. There is no GPU to arbitrate
 * and no queue to narrate — those segments vanish, which is honest.
 */

import OpenAI from 'openai';
import { LlmCallError } from '../transient.js';
import type {
  GenerateOptions, GenerateResult, LlmMessage, LlmProvider, ModelCatalog, ModelEntry, ProviderStatus, TokenUsage,
} from '../provider.js';
import { providerLog, providerCredential, providerPendingImages } from './runtime.js';
import { type CatalogRow, type CompatVendor, vendor } from '../vendors.js';

/**
 * WHICH ENDPOINT THIS CALL IS FOR. Everything below was written for OpenAI and holds for every
 * OpenAI-COMPATIBLE vendor — see `llm/vendors.ts`. What differs is the base URL, the default model
 * and the name of the key, so those arrive as a vendor rather than as constants, and the per-session
 * state they imply is keyed by vendor id instead of living in a single `let`.
 *
 * `openai` remains the one this file is named for and the one every existing caller means, so the
 * unparameterised exports below still resolve to it.
 */
const OPENAI = vendor('openai')!;

const GENERATE_TIMEOUT_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 8_000;

/**
 * Retries, by the SDK. Two, because ayin's own callers already retry the AGENT round: a transient 429
 * retried at both layers multiplies into a wait the operator reads as a hang.
 */
const MAX_RETRIES = 2;

/**
 * The client, rebuilt when the key changes.
 *
 * `/openai` can store a new key mid-session, so a client captured once would keep authenticating with
 * the old one until restart — a "the key I just set does nothing" bug with no visible cause. Keyed on
 * the key itself rather than invalidated by a callback: there is then no state to forget to update.
 */
const cached = new Map<string, OpenAI>();

function client(key: string, v: CompatVendor = OPENAI): OpenAI {
  // Keyed on VENDOR AND KEY. One cache entry per endpoint, so pointing ayin at DeepSeek mid-session
  // cannot be served by the client still holding OpenAI's base URL — the same bug the key-keyed cache
  // was built to avoid, one level up.
  const id = `${v.id}\u0000${key}`;
  const hit = cached.get(id);
  if (hit) return hit;
  const made = new OpenAI({
    apiKey: key, timeout: GENERATE_TIMEOUT_MS, maxRetries: MAX_RETRIES,
    ...(v.baseURL ? { baseURL: v.baseURL } : {}),
  });
  cached.set(id, made);
  return made;
}

/**
 * Embeddings, through the SAME client as generation.
 *
 * Here rather than in `indulge/embed.ts` because this module is the ONE place that holds the key,
 * constructs the client, and renders SDK errors safely — a hand-rolled `fetch` to api.openai.com
 * elsewhere re-implements all three, and the gate rejects one on sight for exactly that reason.
 *
 * ORDER IS THE CONTRACT. The API returns `data[]` carrying an `index`; it is sorted by it here
 * rather than trusted, because a vector attached to the wrong chunk is undetectable afterwards —
 * every distance in the corpus would be subtly wrong, nothing would error, and retrieval would
 * quietly return the wrong neighbours forever.
 */
export async function openAiEmbed(texts: string[], embedModel: string): Promise<number[][]> {
  if (!texts.length) return [];
  const key = openAiKey();
  if (!key) throw new Error(openAiSetupHint());
  try {
    const res = await client(key).embeddings.create({ model: embedModel, input: texts });
    const rows = res.data.slice().sort((a, b) => a.index - b.index);
    if (rows.length !== texts.length) {
      throw new Error(`OpenAI returned ${rows.length} vector(s) for ${texts.length} input(s)`);
    }
    return rows.map((r) => {
      if (!Array.isArray(r.embedding) || !r.embedding.length) throw new Error('OpenAI returned an empty vector');
      return r.embedding as number[];
    });
  } catch (err) {
    throw new Error(describe(err));
  }
}

/**
 * An SDK error, made safe to show. `APIError` carries the status and the API's own message, which is
 * what an operator needs ("insufficient_quota", "model not found") — but it is rendered here rather
 * than thrown raw so nothing in it can carry the request headers, and therefore the key.
 */
/**
 * NAME THE VENDOR THAT REFUSED, not the file this code lives in.
 *
 * Every message here said "openai", which was true while this provider could only reach one endpoint.
 * The first real DeepSeek call came back as `openai 402: Insufficient Balance` — an error naming the
 * wrong company, pointing at the wrong command, about the wrong account. An error that misidentifies
 * who said no is worse than a bare status code, because the reader acts on it.
 *
 * 402 gets a line of its own because it is the one failure that looks like a bug and is not: the key
 * is valid, the endpoint is up, and the account simply has no money in it.
 */
/** OpenAI answers an empty account with 429, the rate-limit status. Waiting does not refill it. */
export function isOutOfCredit(err: { status?: number; code?: string | null; message?: string }): boolean {
  return err.status === 429 && (err.code === 'insufficient_quota' || /no credits remaining|exceeded your current quota/i.test(err.message ?? ''));
}

/** A failure about the moment, not the request — see `llm/transient.ts`. A user abort is not one. */
function isTransient(err: unknown): boolean {
  if (!(err instanceof OpenAI.APIError) || err instanceof OpenAI.APIUserAbortError) return false;
  const s = err.status;
  if (isOutOfCredit(err)) return false;
  return s === undefined || s === 408 || s === 429 || s >= 500;
}

/** The provider's error as ayin throws it: the rendered message, plus whether waiting would help. */
function callError(err: unknown, v: CompatVendor = OPENAI): LlmCallError {
  return new LlmCallError(describe(err, v), err instanceof OpenAI.APIError ? err.status : undefined, isTransient(err));
}

function describe(err: unknown, v: CompatVendor = OPENAI): string {
  if (err instanceof OpenAI.APIError) {
    const detail = (err.message || 'request failed').slice(0, 300);
    if (err.status === 401) {
      return `${v.id} 401: the key was rejected — it is wrong, revoked, or from another account. `
        + `Re-set it with /${v.id}.`;
    }
    /**
     * 429 SHOULD SAY WHEN, because "rate limit exceeded" answers the wrong half of the question.
     *
     * The operator already knows they hit a limit — the run just stopped. What they cannot see is
     * whether to wait one minute or fourteen hours, and the answer is in a header the SDK hands us
     * and the message threw away. Measured against a real capped account: `x-ratelimit-reset` held
     * 1790467200000, which is 03:00 tomorrow, which is the difference between "make coffee" and
     * "use the local model today".
     *
     * The vendor's own text is kept, because OpenRouter's names the remedy better than a generic
     * sentence could ("Add 10 credits to unlock 1000 free model requests per day"). What is added is
     * the clock, and the status prefix is dropped when the body already leads with it.
     */
    if (err.status === 429) {
      // `err.headers` is a fetch `Headers`, not a plain object — indexing it returns undefined and
      // silently drops the one fact this branch exists to add. Read with `.get`, fall back to the
      // copy the body carries, and take neither on faith.
      const h = err.headers as unknown as { get?(n: string): string | null } | undefined;
      const meta = (err.error as { metadata?: { headers?: Record<string, string> } } | undefined)?.metadata;
      const raw = (typeof h?.get === 'function' ? h.get('x-ratelimit-reset') : null)
        ?? meta?.headers?.['X-RateLimit-Reset'];
      const at = Number(raw);
      const when = Number.isFinite(at) && at > 0
        ? new Date(at > 1e12 ? at : at * 1000).toLocaleString()
        : '';
      const body = detail.replace(/^429\s*/, '');
      return `${v.id} 429: ${body}${when ? ` Resets ${when}.` : ''}`;
    }
    if (err.status === 402) {
      return `${v.id} 402: the key is valid but the account has no credit — nothing is wrong with `
        + `ayin or with your key. Top up at ${v.signup.replace(/\/[^/]*$/, '')}, then try again.`;
    }
    return `${v.id} ${err.status ?? '?'}: ${detail}`;
  }
  return `${v.id}: ${err instanceof Error ? err.message : String(err)}`;
}

/**
 * Default model, and it is a JUDGEMENT not a constant: this file will rot the moment the lineup moves.
 *
 * As of 2026-09 the lineup is GPT-5.6 — Sol $4/$20 (the agentic flagship: terminal workflows,
 * multi-step tool use), Terra $2/$12 balanced, Luna $0.20/$1.20 after an 80% cut on 30 July — beside
 * GPT-5.5 ($5/$30, the previous flagship) and GPT-5.3 Codex, the cheaper coding-specialised line.
 *
 * LUNA, NOT THE FLAGSHIP, and that is a reversal of what this comment said before. The old argument
 * was that a hosted provider is for the hard cases, so it should default to the expensive tier. What
 * actually happens is that the default is what runs when nobody chose — a background lane, a
 * subagent, a one-line question — and twenty-five times the price for those is a bill nobody decided
 * to accept. The hard case is the one an operator is present for, and they can name a tier: `/model`,
 * `/set-subagent-model` and `/set-background-model` all open a picker that says what each costs.
 *
 * THE ID IS UNCONFIRMED. The tier names and prices are from research; the literal API id string was
 * not verifiable, so `resolveUnknownDefault` below repairs it from the account's own listing the
 * first time the API says this model does not exist. A guessed constant that self-corrects beats
 * both a guessed constant that 404s forever and a stale one nobody notices.
 *
 * Override per session with `/openai <model>` or `AYIN_OPENAI_MODEL`; a stored credential model wins
 * over this. Check the lineup before trusting this comment.
 */
const DEFAULT_MODEL = OPENAI.defaultModel;

/** True while `model()` is returning the guessed default rather than something anyone chose. */
let defaultIsGuess = true;

/**
 * MODELS THAT REFUSE FUNCTION TOOLS UNLESS REASONING IS OFF — measured against the live API, 2026-09-02.
 *
 * Every GPT-5.6 model answers a plain question happily and returns
 *
 *   400 · Function tools with reasoning_effort are not supported for gpt-5.6-luna in
 *         /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.
 *
 * the moment a tool schema is attached. For a coding agent that is EVERY round of the loop, so the
 * model would pass a smoke test and fail all real work — which is exactly what would have happened
 * when the default moved to Luna.
 *
 * Seeded with the family rather than only learned, so the first call of a demo is right instead of
 * costing a failed round-trip; `noteEffortRefusal` still adds anything else the API objects to, so a
 * model released next month is handled without a release here.
 *
 * The cost is real and worth stating: with `reasoning_effort: 'none'` these tiers do no reasoning
 * before answering. `gpt-5.5` is the tier that takes tools WITH reasoning intact on this endpoint.
 */
/**
 * THE CONTEXT WINDOW, MEASURED — because the API does not publish one and everything downstream needs it.
 *
 * `/v1/models` returns no context length, so this was the one fact about a hosted model that nothing
 * could answer: `activeContextTokens()` returned 0, the token meter rendered unknown, and every reader
 * fell back to a cap sized for a 16k self-hosted window. On a lineup this large that is not caution, it
 * is three calls to read one file.
 *
 * MEASURED AGAINST THE LIVE API, 2026-09-02, not taken from documentation: a 4.5 MB prompt (~1.1M
 * tokens) to `gpt-5.6-luna` was accepted with no error, and `max_completion_tokens: 99999999` was
 * refused with *"This model supports at most 128000 completion tokens"*. So the input window is at
 * least ~1M and the output cap is 128k.
 *
 * THE NUMBER HERE IS THE MEASURED FLOOR, not a guess at the ceiling. Everything that reads it is
 * budgeting, and budgeting against a window known to be at least this large is safe in the direction
 * that matters; claiming a ceiling nobody verified is not.
 *
 * ZERO FOR ANYTHING UNRECOGNISED, and zero means UNKNOWN — never a default. `tokens.ts` argues this at
 * length: a meter that reported a window belonging to no model was consulted and wrong, which is worse
 * than a meter that says it does not know.
 */
const CONTEXT_TOKENS: Array<[RegExp, number]> = [
  [/^gpt-5\.6(-|$)/i, 1_000_000],
];

function contextTokensFor(m: string): number {
  for (const [re, n] of CONTEXT_TOKENS) if (re.test(m)) return n;
  return 0;
}

const EFFORT_NONE_SEED = /^gpt-5\.6(-|$)/i;
const effortNone = new Set<string>();

function needsEffortNone(m: string): boolean {
  return effortNone.has(m) || EFFORT_NONE_SEED.test(m);
}

/** Did this failure say "tools need reasoning off"? Records it so the retry — and every later call — carries the flag. */
function noteEffortRefusal(m: string, err: unknown): boolean {
  if (!(err instanceof OpenAI.APIError)) return false;
  if (!/function tools/i.test(err.message) || !/reasoning_effort/i.test(err.message)) return false;
  if (effortNone.has(m)) return false; // already flagged and it still failed — not this problem
  effortNone.add(m);
  providerLog().warn('openai_effort_none', { model: m, why: 'the API refuses function tools with reasoning on' });
  return true;
}

/**
 * The default id was wrong — find the real one in the account's own listing, once.
 *
 * Returns the id to retry with, or null to let the original error stand. Null for everything that is
 * not a missing model (a 401 must never look like a model problem), for a model somebody actually
 * chose, and after one attempt: a repair that can run on every call is a retry loop wearing a
 * helpful face, and this provider is metered.
 *
 * Picks the CHEAPEST tier it recognises, matching the intent of the default rather than its spelling
 * — `luna` first, then the small variants, and only then whatever the listing leads with. A fallback
 * that quietly lands on the flagship would be the one outcome nobody asked for.
 */
async function resolveUnknownDefault(key: string, err: unknown): Promise<string | null> {
  if (!defaultIsGuess) return null;
  const missing = err instanceof OpenAI.APIError
    && (err.status === 404 || /model/i.test(err.message) && /not (exist|found)|does not have access/i.test(err.message));
  if (!missing) return null;
  defaultIsGuess = false; // once, whatever happens below
  try {
    const list = await client(key).models.list({ timeout: PROBE_TIMEOUT_MS, maxRetries: 0 });
    const ids = list.data.map((m) => m.id).filter(Boolean);
    const pick = ids.find((i) => /luna/i.test(i))
      ?? ids.find((i) => /mini/i.test(i))
      ?? ids.find((i) => /nano/i.test(i))
      ?? ids.find((i) => /^gpt-/i.test(i));
    if (!pick) return null;
    chosenModel.set(OPENAI.id, pick);
    providerLog().warn('openai_default_repaired', { guessed: DEFAULT_MODEL, using: pick });
    return pick;
  } catch {
    return null; // the listing failed too — the caller's original error is the honest one
  }
}

// Env ONLY at module scope — see the same note in `ollama.ts`. `model()` resolves config on first use.
// An env-named model is a decision too — never repaired underneath the operator.
const chosenModel = new Map<string, string>();
{
  const fromEnv = process.env.AYIN_OPENAI_MODEL || '';
  if (fromEnv) { chosenModel.set(OPENAI.id, fromEnv); defaultIsGuess = false; }
}

/** The model this session pays for, resolving stored state the first time anyone asks. */
function model(v: CompatVendor = OPENAI): string {
  const known = chosenModel.get(v.id);
  if (known) return known;
  const chosen = providerCredential(v.id).model;
  const picked = chosen || v.defaultModel;
  chosenModel.set(v.id, picked);
  // A stored model is a decision; the constant is a guess. Only the guess may be repaired.
  if (v.id === OPENAI.id) defaultIsGuess = !chosen;
  return picked;
}

/** The key, from wherever core keeps it. This file does not know, and must not. */
export function openAiKey(): string {
  return vendorKey(OPENAI);
}

/** The key for one vendor, from wherever core keeps it. This file does not know, and must not. */
function vendorKey(v: CompatVendor): string {
  return providerCredential(v.id).key.trim();
}

function vendorSetupHint(v: CompatVendor): string {
  return providerCredential(v.id).setupHint;
}

/** What to tell the operator when there is no key — core owns the wording, since core owns the store. */
export function openAiSetupHint(): string {
  return providerCredential('openai').setupHint;
}

export function openAiModel(): string {
  return model();
}

/**
 * Pin the model this session pays for — the one door, so `setModel` and `/model` cannot diverge.
 *
 * IT CLEARS `defaultIsGuess`, and that is the load-bearing half. `resolveUnknownDefault` exists to
 * repair the GUESSED constant from the account's listing when the API says it does not exist — and it
 * picks the cheapest tier it recognises. Left armed after an operator deliberately chose a model, the
 * first 404 from any cause would silently move them off it and onto Luna, which reads as "ayin ignored
 * my choice" and is invisible in the transcript. A model somebody chose is never a guess, whatever
 * happens to it next.
 */
/** Pin the model for ANY compatible vendor. `setOpenAiModel` is this for `openai`, and its doc. */
export function setVendorModel(vendorId: string, id: string): boolean {
  const wanted = id.trim();
  const v = vendor(vendorId);
  if (!wanted || !v) return false;
  if (v.id === OPENAI.id) return setOpenAiModel(wanted);
  chosenModel.set(v.id, wanted);
  providerLog().info('vendor_set_model', { vendor: v.id, model: wanted });
  return true;
}

export function setOpenAiModel(id: string): boolean {
  const wanted = id.trim();
  if (!wanted) return false;
  chosenModel.set(OPENAI.id, wanted);
  defaultIsGuess = false;
  providerLog().info('openai_set_model', { model: wanted });
  return true;
}

/**
 * Read structurally rather than as the SDK's tool-call union: newer API versions add call kinds
 * (custom tools, and whatever comes next) and a narrow type would make an unknown kind a COMPILE
 * error in a file that should simply skip it. Only `function` calls mean anything to ayin.
 */
interface OpenAiToolCall {
  function?: { name?: string; arguments?: string };
}

/**
 * Structured calls → ayin's canonical text form, so the loop and parser never learn who parsed them.
 * `arguments` is a JSON STRING here; a model occasionally emits invalid JSON in it, and that must not
 * take the turn down — a malformed call is reported as text the model can see and correct.
 */
function renderToolCalls(calls: OpenAiToolCall[] | undefined): string {
  if (!calls?.length) return '';
  return calls
    .map((c) => {
      const name = c.function?.name ?? 'unknown';
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(c.function?.arguments || '{}') as Record<string, unknown>;
      } catch {
        return `<function=${name}>\n<parameter=_malformed>\n${c.function?.arguments ?? ''}\n</parameter>\n</function>`;
      }
      const params = Object.entries(args)
        .map(([k, v]) => `<parameter=${k}>\n${typeof v === 'string' ? v : JSON.stringify(v)}\n</parameter>`)
        .join('\n');
      return `<function=${name}>\n${params}\n</function>`;
    })
    .join('\n');
}

function toOpenAiTools(tools: GenerateOptions['tools']): OpenAI.Chat.Completions.ChatCompletionTool[] | undefined {
  if (!tools?.length) return undefined;
  return tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: {
        type: 'object',
        properties: Object.fromEntries(
          t.parameters.map((p) => [
            p.name,
            { type: p.type === 'number' ? 'number' : p.type === 'boolean' ? 'boolean' : 'string', description: p.description },
          ]),
        ),
        required: t.parameters.filter((p) => p.required).map((p) => p.name),
      },
    },
  }));
}

/**
 * WHAT `look` QUEUES HAS TO LEAVE THE PROCESS HERE TOO.
 *
 * `look` and `read_file` push a preprocessed image onto the pending queue and tell the model it will
 * see it next turn. Only the two LOCAL paths — `connection.ts` and the Ollama provider — ever drained
 * that queue, so on OpenAI, DeepSeek or OpenRouter the tool reported success, the picture was never
 * sent, and the model answered about an image it had not been shown. Reported as `look` being broken;
 * it was this file being text-only.
 *
 * The queue carries bytes with no media type, and the OpenAI wire format needs one inside the URL.
 * `preprocessImage` emits PNG or JPEG and nothing else, so the leading base64 characters — the encoded
 * magic bytes — decide it.
 */
function dataUrl(b64: string): string {
  return `data:${b64.startsWith('iVBORw0KGgo') ? 'image/png' : 'image/jpeg'};base64,${b64}`;
}

/**
 * The chat messages for one call, with any `look` images on the NEWEST point of the conversation.
 *
 * Mid-task the conversation ends in tool results, and the last USER message is the operator's request
 * from many rounds back. Attaching the picture there put it behind dozens of messages, on the one call
 * it rides on, and a model that answered with a tool call never wrote down what it saw: it then
 * described a reference it had looked at from the docs it read next ("pale watercolor blue sky" for a
 * pink one). The API allows a user message after tool results, so the images get one, at the end.
 * (ollama.ts already attaches to the last message.)
 */
export function openAiMessages(
  messages: LlmMessage[],
  images: string[],
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const out: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = messages.map((mm) => {
    if (mm.toolCalls?.length) {
      return {
        role: 'assistant' as const,
        content: mm.content || null,
        tool_calls: mm.toolCalls.map((c) => ({
          id: c.id, type: 'function' as const,
          function: { name: c.name, arguments: JSON.stringify(c.arguments) },
        })),
      };
    }
    if (mm.role === 'tool' && mm.toolCallId) {
      return { role: 'tool' as const, tool_call_id: mm.toolCallId, content: mm.content };
    }
    return { role: mm.role as 'system' | 'user' | 'assistant', content: mm.content };
  });
  if (!images.length) return out;
  const parts = images.map((b64) => ({ type: 'image_url' as const, image_url: { url: dataUrl(b64) } }));
  const last = messages[messages.length - 1];
  if (last && last.role === 'user' && !last.toolCalls?.length && !last.toolCallId) {
    out[out.length - 1] = { role: 'user', content: [{ type: 'text', text: last.content }, ...parts] };
  } else {
    out.push({ role: 'user', content: [{ type: 'text', text: 'The image from your look call:' }, ...parts] });
  }
  return out;
}

/**
 * One factory, one vendor. `createOpenAiProvider()` is OpenAI, as every existing caller means; passing
 * a vendor id points the same implementation at another OpenAI-compatible endpoint.
 */
export function createOpenAiProvider(vendorId: string = 'openai'): LlmProvider {
  const v = vendor(vendorId) ?? OPENAI;
  return {
    name: v.id,
    // The API declares the tools, so ayin's prompt must not also carry a catalogue and a format.
    tools: 'native',

    async generate(messages: LlmMessage[], opts?: GenerateOptions): Promise<GenerateResult> {
      const key = vendorKey(v);
      if (!key) {
        // The full setup instructions, not a hint: this throw is what a fresh clone hits on its very
        // first prompt, and it is the one error where the reader has no context to fall back on.
        throw new Error(vendorSetupHint(v));
      }
      const tools = toOpenAiTools(opts?.tools);
      // Drained ONCE, outside `req` — the self-repairs below rebuild the request, and a second drain
      // would hand the retry an empty queue and silently lose the image.
      const images = providerPendingImages();
      const req = (m: string): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming => ({
        model: m,
        messages: openAiMessages(messages, images),
        ...(opts?.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(tools ? { tools } : {}),
        // See NEEDS_EFFORT_NONE. Only ever sent alongside tools, because that is the only combination
        // the API refuses; a plain question keeps whatever reasoning the model does by default.
        ...(tools && needsEffortNone(m) ? { reasoning_effort: 'none' as const } : {}),
      });
      let completion: OpenAI.Chat.Completions.ChatCompletion;
      try {
        completion = await client(key, v).chat.completions.create(req(model(v)));
      } catch (err) {
        /**
         * TWO SELF-REPAIRS, TRIED IN ORDER, EACH ONCE.
         *
         * 1. The model id was a guess and does not exist → find the real one in the account's listing.
         * 2. The model exists but refuses function tools with reasoning on → resend with it off.
         *
         * Both exist because the alternative is a agent that looks broken for a reason the operator
         * cannot see. The second was measured, not imagined: every GPT-5.6 model answers a plain
         * question fine and 400s the moment ayin declares a tool, which is every round of the agent
         * loop — so the default model would have worked in a smoke test and failed in real use.
         */
        const effortFixed = noteEffortRefusal(model(v), err);
        const repaired = effortFixed ? null : await resolveUnknownDefault(key, err);
        if (!effortFixed && !repaired) throw callError(err, v);
        try {
          completion = await client(key, v).chat.completions.create(req(repaired ?? model(v)));
        } catch (err2) {
          throw callError(err2, v);
        }
      }

      const msg = completion.choices?.[0]?.message;
      const text = msg?.content ?? '';
      const rendered = renderToolCalls(msg?.tool_calls as OpenAiToolCall[] | undefined);
      if (completion.usage) {
        providerLog().info('openai_usage', {
          model: model(v),
          in: String(completion.usage.prompt_tokens ?? 0),
          out: String(completion.usage.completion_tokens ?? 0),
        });
      }
      // The same numbers that were already being LOGGED, now returned: the operator paying per token is
      // the one who most needs them on screen, and they were one line away from the display all along.
      const usage: TokenUsage | undefined = completion.usage
        ? { in: completion.usage.prompt_tokens ?? 0, out: completion.usage.completion_tokens ?? 0 }
        : undefined;
      const body = rendered ? (text ? `${text}\n${rendered}` : rendered) : text;
      return usage ? { content: body, usage } : { content: body };
    },

    /** Never throws. No key is a normal state, not an error: the provider is simply unavailable. */
    async status(): Promise<ProviderStatus> {
      const key = vendorKey(v);
      if (!key) return { ok: false, model: null };
      try {
        // A status poll must never wait the generate timeout, so the probe overrides it per request.
        const list = await client(key, v).models.list({ timeout: PROBE_TIMEOUT_MS, maxRetries: 0 });
        const m = model(v);
        /**
         * THE WINDOW, FROM THE LISTING THIS CALL ALREADY MADE.
         *
         * `contextTokensFor` is a regex table that knows `gpt-5.6` and nothing else, so every other
         * endpoint reported NO window — and "unknown" is not free. `readCap` falls back to its
         * 800-line floor, `read_files` splits those 800 across up to twelve files, and a model with
         * 977,000 tokens of context was being handed sixty-six lines per file. Measured exactly that
         * way on OpenRouter before this: `activeContextTokens() → 0`.
         *
         * The number was in the response all along. This poll already fetches the catalogue to prove
         * the key works, and OpenRouter publishes `context_length` on every row; reading it costs
         * nothing and no extra request. The table stays as the fallback for endpoints that publish
         * no such field.
         */
        const row = (list.data as unknown as Array<Record<string, unknown>>)
          .find((x) => String(x.id ?? '') === m);
        const published = Number(row?.context_length);
        const ctx = Number.isFinite(published) && published > 0 ? published : contextTokensFor(m);
        return { ok: true, model: m, ...(ctx ? { contextTokens: ctx } : {}) };
      } catch {
        return { ok: false, model: null };
      }
    },

    /**
     * CAN THE SERVED MODEL SEE — answered from the catalogue, not guessed.
     *
     * Attaching an image to a text-only model does not degrade the answer, it kills the call.
     * Measured here, against this account: the free Nemotron returns
     * `404 No endpoints found that support image input`, so `look` reported success and the NEXT
     * round of the agent loop died on a 404 the operator had no way to connect to a picture.
     *
     * OpenRouter publishes `architecture.input_modalities` on every row of the listing — 458 of 458,
     * 288 of them image-capable — so the question has a real answer for the price of the poll that
     * `status` already makes. An endpoint that publishes no such field returns `null`, which the
     * contract defines as "unknown, attach anyway": vision must not be switched off on behalf of a
     * provider that merely stays silent.
     */
    async vision(which?: string): Promise<boolean | null> {
      const key = vendorKey(v);
      if (!key) return null;
      try {
        const list = await client(key, v).models.list({ timeout: PROBE_TIMEOUT_MS, maxRetries: 0 });
        const want = which ?? model(v);
        const row = (list.data as unknown as Array<Record<string, unknown>>)
          .find((x) => String(x.id ?? '') === want);
        const arch = row?.architecture as { input_modalities?: unknown } | undefined;
        const modes = arch?.input_modalities;
        if (!Array.isArray(modes)) return null;
        return modes.some((mm) => String(mm) === 'image');
      } catch {
        return null;
      }
    },

    /**
     * The chat-capable models on this account. `sizeBytes` is 0 — a hosted model has no size, and the
     * picker treats 0 as "unknown, always show" rather than filtering it out as a tiny sidecar.
     */
    async models(): Promise<ModelCatalog | null> {
      const key = vendorKey(v);
      if (!key) return null;
      try {
        const list = await client(key, v).models.list({ timeout: PROBE_TIMEOUT_MS, maxRetries: 0 });
        /**
         * THE VENDOR DECIDES WHAT IS IN ITS OWN CATALOGUE. This used to be one filter, `/^(gpt|o\d)/`,
         * written when this provider could only reach OpenAI — correct there and empty everywhere
         * else, which would have shown `/model deepseek` a picker with nothing in it.
         *
         * The SDK types `Model` as id/created/object/owned_by, but the endpoint returns whatever the
         * vendor publishes beside that — OpenRouter sends pricing, context length and the parameters
         * each model accepts. Casting to a plain record is how the extra fields survive, and the
         * vendor's own `pickModels` is the only thing that reads them.
         */
        const raw = list.data as unknown as Array<Record<string, unknown>>;
        const rows: CatalogRow[] = v.pickModels
          ? v.pickModels(raw)
          : raw.map((m) => ({ id: String(m.id ?? '') })).filter((r) => r.id).sort((a, b) => a.id.localeCompare(b.id));
        const models: ModelEntry[] = rows.map((r) => ({
          name: r.id,
          parameterSize: r.parameterSize ?? 'hosted',
          quantization: '',
          sizeBytes: 0,
          active: r.id === model(v),
          ...(r.ctx ? { ctx: r.ctx } : {}),
        }));
        return { activeModel: model(v), loadedModel: model(v), sharedModel: '', coderModel: '', models };
      } catch {
        return null;
      }
    },

    /** Switch which hosted model this session pays for. Accepts any id the account can list. */
    async setModel(model: string): Promise<boolean> {
      return setOpenAiModel(model);
    },
  };
}
