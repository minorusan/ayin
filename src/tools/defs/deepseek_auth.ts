import OpenAI from 'openai';
import type { Tool } from '../base.js';
import { toolCallTrace, toolLog, toolReport, toolTrace, type ToolTrace } from '../runtime.js';
import { readVendorKey, readVendorModel, vendorEnvFile, writeVendorCredentials } from '../credentials/compat.js';
import { vendor } from '../../llm/vendors.js';

/**
 * `/deepseek <key>` — store the DeepSeek key, after proving it works.
 *
 * The sibling of `/openai`, and deliberately its twin rather than something cleverer: same regex for
 * the key, same verify-before-save, same refusal to switch providers as a side effect. DeepSeek issues
 * keys with OpenAI's `sk-` prefix and speaks the same protocol, so the one thing that differs is where
 * the request goes.
 *
 * VERIFIED BEFORE SAVING. A stored-but-wrong key fails later, mid-task, as a 401 nobody attributes to
 * the moment it was typed.
 *
 * IT DOES NOT SWITCH AYIN TO DEEPSEEK. Storing a credential and choosing which brain answers are two
 * decisions; merging them is how an operator ends up billed for saving a key. `/model deepseek` is the
 * switch.
 */

const DS = vendor('deepseek')!;

/** DeepSeek issues `sk-…` keys, same shape as OpenAI's — so the same regex finds one in any paste. */
const KEY_RE = /\bsk-[A-Za-z0-9_-]{16,}\b/;

/** A model name in the same paste, e.g. `/deepseek sk-… deepseek-v4-pro`. */
const MODEL_RE = /\bdeepseek[A-Za-z0-9.-]*\b/i;

/**
 * `models.list()` — the cheapest call that proves a key is live, and it is free.
 *
 * Through the official SDK with DeepSeek's base URL, same as the provider: one HTTP client, one
 * definition of the endpoint and the auth header.
 */
async function verify(key: string): Promise<{ ok: true; models: string[] } | { ok: false; reason: string }> {
  try {
    const client = new OpenAI({ apiKey: key, baseURL: DS.baseURL, timeout: 15_000, maxRetries: 1 });
    const page = await client.models.list();
    return { ok: true, models: page.data.map((m) => m.id).slice(0, 12) };
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 401) return { ok: false, reason: 'that key was rejected (401). Check for a stray character.' };
    return { ok: false, reason: `cannot reach ${DS.baseURL}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * THE BALANCE, BECAUSE AUTHENTICATED IS NOT THE SAME AS USABLE.
 *
 * `/openai` carries a caveat it cannot resolve — `models.list` proves a key is live and says nothing
 * about credit, so a freshly-issued key verifies here and then every completion returns 402. That
 * caveat was written after it happened on OpenAI; it happened again on the first real DeepSeek key,
 * whose `granted_balance` was 0.00, and the operator had been told by three different write-ups that
 * new accounts get a free grant.
 *
 * DeepSeek publishes `/user/balance` and it is free to call, so the caveat does not have to stay a
 * caveat here. Best-effort: an endpoint that is missing or slow must not fail the setup, because the
 * key is still worth saving.
 */
async function balance(key: string): Promise<string> {
  try {
    const res = await fetch(`${DS.baseURL}/user/balance`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return '';
    const body = await res.json() as {
      is_available?: boolean;
      balance_infos?: Array<{ currency?: string; total_balance?: string; granted_balance?: string; topped_up_balance?: string }>;
    };
    const info = body.balance_infos?.[0];
    if (!info) return '';
    const total = `${info.total_balance ?? '?'} ${info.currency ?? ''}`.trim();
    if (body.is_available === false || info.total_balance === '0.00') {
      return `Balance: ${total} — granted ${info.granted_balance ?? '?'}, topped up ${info.topped_up_balance ?? '?'}.\n`
        + `THE KEY WORKS AND THE ACCOUNT IS EMPTY: every completion will return 402 until you add credit. `
        + `There is no signup grant on this account, whatever the guides say.`;
    }
    return `Balance: ${total} (granted ${info.granted_balance ?? '?'}, topped up ${info.topped_up_balance ?? '?'}).`;
  } catch {
    return ''; // the balance endpoint is a courtesy; its silence is not a failure to save the key
  }
}

function summary(): string {
  const key = readVendorKey(DS.id, DS.envKey);
  if (!key) return `${DS.label}: no key configured.`;
  const model = readVendorModel(DS.id, DS.envModel) || `${DS.defaultModel} (provider default)`;
  return `${DS.label}: key configured (…${key.slice(-4)}), model ${model}.`;
}

function setupMessage(): string {
  return `No ${DS.label} key configured.\n`
    + `  1. Sign up at https://platform.deepseek.com — no card required.\n`
    + `  2. Create a key at ${DS.signup}.\n`
    + `  3. Run /deepseek <key> here, or export ${DS.envKey}.\n`
    + `ayin stores it in ${vendorEnvFile(DS.id)} (0600). Then switch with /model ${DS.id}.`;
}

/** Tracing never throws into the tool. `ok` is 0/1; the reason is a fixed phrase, never provider text or the key. */
const rec = (f: (t: ToolTrace) => void): void => { try { f(toolCallTrace()); } catch { /* ignore */ } };
const outcome = (ok: boolean, reason?: string): void => rec((t) => {
  t.resource('ok', ok ? 1 : 0);
  if (!ok && reason) t.set('reason', reason);
  t.addEval({ key: 'ok', value: 0, condition: 'equal', label: 'auth not ok' });
});

export const tool: Tool = {
  name: 'deepseek_auth',
  icon: '🔑',
  description: '',
  parameters: [
    { name: 'text', type: 'string', description: 'The key (sk-…), optionally with a model name; omit to report status', required: false },
  ],
  // SLASH-ONLY, and here it is about the ARGUMENT, not the cost. This tool's parameter is a
  // credential. A tool the model can call is a tool the model can be talked into calling, and its
  // catalogue entry would sit in the prompt every turn teaching it that a place to put tokens exists.
  slashOnly: true,
  slash: {
    command: 'deepseek',
    param: 'text',
    usage: '/deepseek <sk-…> — store your DeepSeek key (verified, then saved); bare /deepseek reports status. Switch with /model deepseek',
    secret: true,
  },
  async execute(params) {
    const text = (params.text ?? '').trim();
    if (!text) {
      const configured = Boolean(readVendorKey(DS.id, DS.envKey));
      outcome(configured, 'no key configured');
      return configured
        ? `${summary()}\nSwitch to it with /model ${DS.id}.`
        : setupMessage();
    }

    const key = KEY_RE.exec(text)?.[0];
    if (!key) {
      outcome(false, 'no key in text');
      return `No ${DS.label} key in that text — one looks like \`sk-…\`. Paste the key itself.\n\n${setupMessage()}`;
    }
    const model = MODEL_RE.exec(text.replace(key, ''))?.[0] ?? readVendorModel(DS.id, DS.envModel);

    toolReport(`deepseek: verifying the key against ${DS.baseURL}`);
    const phase = toolTrace('verify key');
    let check: Awaited<ReturnType<typeof verify>>;
    try {
      check = await verify(key);
    } finally {
      phase.release();
    }
    if (!check.ok) {
      outcome(false, 'key rejected or unreachable');
      toolLog().warn('deepseek_auth_rejected', { reason: check.reason });
      return `deepseek: ${check.reason}\nNothing was saved.`;
    }

    const path = writeVendorCredentials(DS.id, DS.label, DS.envKey, DS.envModel, { key, model });
    const credit = await balance(key);
    outcome(true);
    toolLog().info('deepseek_auth_saved', { model: model || '(provider default)', file: path });
    // Precise about what was proven, the same caveat `/openai` learned: `models.list` authenticates
    // the key and costs nothing, but it succeeds on an account with no balance. Claiming more than was
    // tested sends the operator hunting through ayin for a billing problem.
    return `deepseek: key authenticated ✓\n`
      + (credit ? `${credit}\n` : '(could not read the balance — that call is a courtesy, the key is saved anyway)\n')
      + `${summary()}\n`
      + (check.models.length ? `Models it offers: ${check.models.join(', ')}\n` : '')
      + `Saved to ${path} (0600).\n`
      + `Switch to it with /model ${DS.id}${model ? '' : ` — it will use ${DS.defaultModel} unless you pass a model name here`}.`;
  },
};
