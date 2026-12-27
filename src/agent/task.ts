/**
 * Per-task setup the loop reads but does not own: the deliverable (CTA), the detected project kind,
 * the round cap, the unchained switch, auto-research grounding, and the session-store checkpoint.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { llmCall } from '../llm.js';
import { llmProvider } from '../llm/select.js';
import { isVendorId } from '../llm/vendors.js';
import { webSearch } from '../tools/web-search.js';
import { getSummary } from '../summary.js';
import { getGoal } from '../goal.js';
import { setAgentStatus } from '../ui.js';
import { log } from '../log.js';
import { getSessionArtifacts, readArtifact } from '../artifacts.js';
import { getConfigIfSet, getPrompt } from '../prompts.js';
import { syncSession, getSessionId } from '../session-store.js';
import { st } from './state.js';
import { ensureToolRuntime } from '../tool-wiring.js';

// This module imports a tool implementation directly, so it wires the runtime itself rather than
// trusting that some other module loaded the registry first (see check-gates: import order).
ensureToolRuntime();

/** Extract the call-to-action from the user prompt — what deliverable is expected? */
export function extractCTA(prompt: string): string {
  // Path char class allows dots (so multi-extension like .ayin.md works); strip trailing punctuation post-match.
  const strip = (p: string) => p.replace(/[.,;:!?)]+$/, '');
  const writeMatch = prompt.match(/write.*?(?:to|path[=:])\s*([^\s,"']+\.\w+(?:\.\w+)*)/i);
  if (writeMatch) return strip(writeMatch[1]);
  const reportMatch = prompt.match(/report.*?(?:to|at|path[=:])\s*([^\s,"']+\.\w+(?:\.\w+)*)/i);
  if (reportMatch) return strip(reportMatch[1]);
  const outputMatch = prompt.match(/(?:output|save|create)\s+(?:to|at|file)?\s*([^\s,"']+\.\w+(?:\.\w+)*)/i);
  if (outputMatch) return strip(outputMatch[1]);
  return '';
}

/** Detect project type from filesystem — no LLM, runs once on first task. */
export function detectProjectExpertise(cwd: string): string {
  const exists = (p: string) => { try { return existsSync(join(cwd, p)); } catch { return false; } };
  // Single-quoted: `cwd` is whatever directory the operator launched from, and an unquoted `$(...)`
  // or quote in a path name would execute here. The `| head -1` short-circuit is what keeps this
  // cheap on a large repo (measured 0.11s over 3k C# files) — keep it.
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const hasFileWith = (dir: string, pattern: string, ext: string) => {
    try {
      const result = execSync(`grep -rl ${q(pattern)} ${q(join(cwd, dir))} --include=${q('*' + ext)} 2>/dev/null | head -1`, { timeout: 5000 }).toString().trim();
      return result.length > 0;
    } catch { return false; }
  };

  // Only widely-published frameworks are named here. A specific project's own systems and class names
  // belong in that project's `.ayin/ayin.md` (loaded as rules, see rules.ts) — never compiled
  // into this package, which is public and installed by strangers.
  if (exists('Assets') && exists('ProjectSettings')) {
    const parts = ['Unity C# mobile game'];
    if (hasFileWith('Assets', 'UniTask', '.cs')) parts.push('async via UniTask (CancellationTokenSource lifecycle, async state machines, MoveNext patterns)');
    if (hasFileWith('Assets', 'Zenject', '.cs')) parts.push('Zenject dependency injection');
    return parts.join('. ');
  }
  if (exists('tsconfig.json')) return 'TypeScript project';
  if (exists('package.json')) return 'Node.js project';
  if (exists('Cargo.toml')) return 'Rust project';
  if (exists('go.mod')) return 'Go project';
  if (exists('requirements.txt') || exists('pyproject.toml')) return 'Python project';
  return '';
}

/**
 * How many rounds the loop may run. **Unlimited by default** — it works until it is done or the
 * operator cancels.
 *
 * The cap used to be 15 interactive, and a cap is a guess about how long a task takes made before
 * anyone knows what the task is. It cut real work mid-investigation and taught the model to rush:
 * the round counter is in the prompt, so an agent told it has three rounds left writes a conclusion
 * it has not earned. Removing the number removes both.
 *
 * This is not an infinite loop. A turn ends when the model stops calling tools and answers — the
 * cap was never what ended a normal turn, only what truncated a long one. `Ctrl+C` (`interruptAgent`)
 * remains the stop.
 *
 * Two ways to put a cap back, both deliberate:
 *   - `AYIN_MAX_ROUNDS` — what the hound uses to force a short, grep-and-answer run.
 *   - `config.maxToolRounds` in prompts.json, but ONLY if the operator actually set it. Read through
 *     `getConfigIfSet` so the shipped default cannot silently reinstate the cap this removed.
 */
export function getMaxRounds(): number {
  const capped = parseInt(process.env.AYIN_MAX_ROUNDS || '', 10);
  if (Number.isFinite(capped) && capped >= 1) return capped;
  const configured = getConfigIfSet('maxToolRounds');
  if (configured !== undefined && configured >= 1) return configured;
  return Infinity;
}

/**
 * `AYIN_UNCHAINED=1` runs the loop WITHOUT the machinery added to compensate for a weaker setup: the
 * periodic judge and the write critic. It exists to MEASURE those, not to hide them — each was built
 * against a real failure, and several of those failures were in the tools rather than the model, so
 * whether they still earn their cost is an experiment, not an opinion.
 *
 * Read lazily rather than captured at import: a harness that flips it between runs must not need a
 * fresh process, and a test cannot set an env var before its own module graph loads.
 */
export function isUnchained(): boolean {
  const v = (process.env.AYIN_UNCHAINED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true';
}
/**
 * The write critic is OFF unless `AYIN_CRITIC=1` (2026-11-02). On a build task it audited every
 * substantial write_file as a bug hunt and injected invented root causes as new directions — in all four
 * dream-diary runs, on both the MoE and the dense qwen (which also answered its tool-less calls with
 * tool calls). Opt-in so its cost can still be measured; `AYIN_UNCHAINED` still forces it off.
 */
export function criticEnabled(): boolean {
  const v = (process.env.AYIN_CRITIC ?? '').trim().toLowerCase();
  return (v === '1' || v === 'true') && !isUnchained();
}

/** Fire-and-forget checkpoint write to the local session store — only when a session is active */
export function triggerSync(): void {
  if (!getSessionId()) return;
  const s = getSummary();
  syncSession(
    s.summary,
    s.recent,
    getSessionArtifacts(),
    readArtifact,
    process.cwd(),
    getGoal(), // the record has no place for session state; the picker needs it to label a session
  ).catch(() => {});
}

// ── auto-research grounding ───────────────────────────────────────────
// Near-deterministic: if the prompt contains grounded/citing/citation/research, run a web search
// BEFORE the base call and pre-prompt its result into the turn — so gemma answers grounded, with
// citations, scientific-methods-first. Query is formulated from the prompt + the user's stack
// (the operator's stack, if they configured one). Opt out with AYIN_RESEARCH=0.
export const RESEARCH_TRIGGER = /(grounded|citing|citation|research)/i;
/**
 * The operator's stack + hardware, used to tailor grounded answers. Ships EMPTY: it is
 * environment-specific, so it comes from the `SYSTEM_INFO` env var (or the repo's `.ayin/ayin.md` rules file for
 * anything longer). A baked default published one person's lab inventory to every installer of this
 * package — and was wrong for all of them, which made the feature quietly worse rather than better.
 */
export function systemInfo(): string {
  return (process.env.SYSTEM_INFO ?? '').trim();
}
/** What the prompts interpolate — never an empty label, never someone else's hardware. */
export function stackVar(): string {
  return systemInfo() || 'unspecified';
}


export async function runResearch(userInput: string): Promise<void> {
  st.researchContext = '';
  if (process.env.AYIN_RESEARCH === '0' || !RESEARCH_TRIGGER.test(userInput)) return;
  // A local model is often chosen so the request stays on this machine; the query is made from it.
  if (!isVendorId((await llmProvider()).name)) return;
  try {
    setAgentStatus('Researching (grounding)...');
    // 1) formulate ONE focused, scientific-leaning search query from the request + the user's stack.
    let query = userInput;
    try {
      const q = (await llmCall(
        getPrompt('researchQuery', { REQUEST: userInput, STACK: stackVar() }),
      )).trim().split('\n')[0].replace(/^["']|["']$/g, '').slice(0, 200);
      if (q.length > 3) query = q;
    } catch { /* formulation failed — fall back to the raw prompt as the query */ }
    // 2) web search (SearXNG → DuckDuckGo) → real hits + sources.
    const results = await webSearch(query);
    // 3) pre-prompt the base call: grounded, scientific→household, tailored to the user's stack.
    st.researchContext = getPrompt('researchGrounding', {
      QUERY: query,
      RESULTS: results,
      STACK: stackVar(),
    });
    log('INFO', 'research_grounding', { query: query.slice(0, 120) });
  } catch (err) {
    log('WARN', 'research_failed', { error: err instanceof Error ? err.message : String(err) });
    st.researchContext = '';
  } finally {
    setAgentStatus('');
  }
}
