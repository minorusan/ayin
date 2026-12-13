/**
 * PREFLIGHT — ayin refuses to open the TUI with no model configured.
 *
 * THE FIRST-RUN FAILURE THIS REPLACES. A fresh clone with nothing configured used to start the full TUI,
 * accept a prompt, and fail on the first generation with a connection error or a missing-key throw. To a
 * newcomer that reads as "ayin is broken", not "ayin needs to be told where its model is" — and the fix
 * was a `/set` command they had no reason to know existed. The check is now a gate: no model, no TUI.
 *
 * WHY IT IS A SEPARATE ENTRY POINT. `ui/screen.ts` creates the blessed screen at MODULE SCOPE, and ESM
 * evaluates every static import before any statement in the importing module — so a check written inside
 * the app can never run before blessed has taken the terminal. `dist/index.js` is therefore this file,
 * which gates and only then `await import()`s the app. Every existing invocation path (`ayin`, the bin
 * symlink, `node dist/index.js`, the vendored launcher) goes through it without changing.
 *
 * CONFIGURED IS NOT REACHABLE. The gate acts on whether a model ANSWERS, so a configured URL is probed
 * (bounded, a few ms on a LAN) — an `AYIN_MODEL_URL` in a shell profile passed a presence check on a laptop
 * that was not on that network, which put the original failure back one step. A stored OpenAI key is
 * taken at face value: `/openai` verified it when it was written.
 *
 * NON-INTERACTIVE NEVER PROMPTS. A `-p` run, a `watch` daemon or a CI job has nobody to answer, so an
 * unconfigured one exits with the same instructions instead of blocking forever on a read that will never
 * come. Commands that need no model at all (`version`, `update`, `--help`) skip the gate entirely —
 * refusing to tell someone their version because they have no API key would be absurd.
 */

import { createInterface } from 'node:readline/promises';
import { existsSync, readdirSync, statSync, type Dirent } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfigString, setConfigValue } from './prompts.js';
import { readOpenAiKey, writeOpenAiCredentials } from './tools/credentials/openai.js';

/** Ollama's own default. Duplicated from providers/ollama.ts deliberately: this file imports no provider. */
const OLLAMA_DEFAULT = 'http://127.0.0.1:11434';

/** Commands that work with no model at all. */
const NO_MODEL_NEEDED = new Set([
  'version', '--version', '-v', 'update', 'help', '--help', '-h',
  // `launch` opens a terminal and exits — the ayin that starts INSIDE that window runs the gate
  // itself. Gating the launcher too would fire the first-run onboarding into a window that is about
  // to be replaced by `exec`, where nobody can answer it.
  'launch',
  // `diff` renders a page from git and opens it — git is the only dependency it has.
  'diff',
  // `sprint` renders a board from JIRA. The runs it spawns bring their own model; the BOARD needs none,
  // and refusing to show the operator their tickets because an endpoint is away would be the gate doing
  // harm — the one moment you want the board is often the moment the machine is otherwise broken.
  'sprint',
  // `serve` starts sessions; each `--remote` session runs this gate itself. A daemon that refused to
  // boot while the endpoint was away would leave the phone nothing to report that to.
  'serve',
  // `debug` copies files that already exist — it must work when nothing else does.
  'debug',
  // `session` talks to sessions that are already running over loopback HTTP; the model is theirs.
  'session',
  // `unity` reads and edits Unity assets and runs Unity's own test runner. Every part of it is a parser,
  // a grep or a subprocess — there is nothing for a model to do, and demanding one would make the toolkit
  // unusable on exactly the machine where the endpoint has gone away.
  'unity',
  // `chore` is git plus grep. Same reasoning.
  'chore',
  // `testrun` drives NUnit/Unity; the model is only consulted through the corpus, which is on disk.
  'testrun',
  // `kill dog` throws a switch and deletes hook files. Same reasoning as `unwatch`, only sharper: the
  // hound is most likely to be in the way on a machine whose model has gone away — that is when it
  // blocks every stop waiting for a skeptic nothing can answer — so "configure a model first" would
  // gate the one command that makes the machine usable again.
  'kill',
  // `unwatch` removes git hooks and deregisters a repo. It reads no model and writes no prompt, so
  // gating it behind "configure a model first" stopped an operator from UNDOING a thing on a machine
  // where the model had gone away — which is exactly when they want it undone.
  'unwatch',
  // The detached scheduler owns no terminal and nobody types it. An interactive gate in front of it
  // is a gate nobody can answer: it would block forever, or fail a reboot's worth of scheduled work.
  'sentinaile-supervisor',
]);

/**
 * ONBOARDING IS A DECISION THE OPERATOR MAKES ONCE — not a config value that happens to exist.
 *
 * The first version of this gate skipped itself whenever *something* was configured, and an
 * `AYIN_MODEL_URL` inherited from a shell profile qualified. So on a machine that had never been set up,
 * ayin went straight into the TUI: the operator had chosen nothing, been asked nothing, and the one
 * moment where the tool could explain itself was skipped because of a line in `.zshrc` written months
 * earlier for something else.
 *
 * The flag is what makes "ask once" different from both "never ask" and "nag forever": until it is
 * written, the menu runs even when a model is reachable — with the reachable option offered as the
 * default, so accepting takes one keypress. After it is written, ayin is silent and only checks that a
 * model still answers.
 */
const ONBOARDED_KEY = 'onboardedAt';

function isOnboarded(): boolean {
  return Boolean(getConfigString(ONBOARDED_KEY));
}

function markOnboarded(how: string): void {
  // The timestamp is the flag AND the record of what was chosen — worth reading in a bug report.
  setConfigValue(ONBOARDED_KEY, `${new Date().toISOString()} ${how}`.trim());
}

/**
 * IS THE RUNNING BUILD OLDER THAN THE SOURCE? Say so, loudly, before anything else.
 *
 * `git pull` without `npm run build` leaves a checkout whose source is new and whose `dist/` is not — and
 * every signal an operator would check says the new version is running: `ayin version` reads
 * package.json, git log shows the new commit, the files on disk are right. Measured twice in one session:
 * a fix was reported as "nothing changed", and both of us believed the version number over the build.
 *
 * A warning rather than a refusal. Running a deliberately older `dist/` is legitimate (bisecting, a
 * broken build you are mid-way through fixing), and a gate that will not let you start your editor
 * because of a timestamp is worse than the confusion it prevents. But it is impossible to miss.
 */
function staleBuildWarning(): string {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  if (!existsSync(join(root, '.git'))) return ''; // a packaged install has no source to be behind
  const newest = (dir: string, ext: string): number => {
    let latest = 0;
    const walk = (d: string): void => {
      let entries: Dirent[];
      try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(ext)) {
          try { latest = Math.max(latest, statSync(p).mtimeMs); } catch { /* raced */ }
        }
      }
    };
    walk(dir);
    return latest;
  };
  const src = newest(join(root, 'src'), '.ts');
  const dist = newest(join(root, 'dist'), '.js');
  if (!src || !dist || src <= dist) return '';
  const secs = Math.round((src - dist) / 1000);
  const age = secs < 90 ? `${secs}s` : secs < 5400 ? `${Math.round(secs / 60)} min` : `${Math.round(secs / 3600)} h`;
  return `\n  ⚠ Your build is STALE: src/ is ${age} newer than dist/.\n`
    + `    ayin is running the OLD compiled code — \`ayin version\` reads package.json, not the build.\n`
    + `    Fix: npm run build   (or: ayin update)\n`;
}

/** True when ayin has been TOLD where a model is. Says nothing about whether one answers. */
export function hasModelConfigured(): boolean {
  const env = process.env;
  return Boolean(
    readOpenAiKey()
    || (env.AYIN_MODEL_URL ?? '').trim() || getConfigString('llmUrl')
    || (env.AYIN_OLLAMA_URL ?? '').trim() || getConfigString('ollamaUrl')
    || (env.AYIN_LLM_PROVIDER ?? '').trim() || getConfigString('llmProvider'),
  );
}

export interface ModelState {
  /** Something is configured — an endpoint, an Ollama, or a key. */
  configured: boolean;
  /** A model will actually answer. This is the one the gate acts on. */
  ok: boolean;
  /** What was tried, for the operator: `AYIN_MODEL_URL http://…`, `OpenAI key`, … */
  how: string;
  /** Why it failed, when it did. */
  detail: string;
}

/**
 * CONFIGURED IS NOT REACHABLE, and the gate must act on reachable.
 *
 * `AYIN_MODEL_URL` exported in a shell profile made the presence check pass on a laptop whose endpoint was
 * on a LAN it was not currently on — so the TUI opened, took a prompt, and failed with a connection
 * error. That is the same first-run failure the gate exists to prevent, moved one step later. "You told
 * me where the model is" is not the guarantee worth making; "a model is there" is.
 *
 * An OpenAI key is accepted on PRESENCE alone: it was verified when `/openai` stored it, and re-verifying
 * on every launch would spend a network round trip to re-learn what is already known. A URL is probed,
 * because a URL's reachability is a property of right now, not of when it was typed.
 */
export async function checkModel(): Promise<ModelState> {
  const env = process.env;

  const key = readOpenAiKey();
  if (key) return { configured: true, ok: true, how: 'OpenAI key', detail: '' };

  const ollamaUrl = (env.AYIN_OLLAMA_URL ?? '').trim() || getConfigString('ollamaUrl') || '';
  const provider = ((env.AYIN_LLM_PROVIDER ?? '').trim() || getConfigString('llmProvider') || '').toLowerCase();
  if (ollamaUrl || provider === 'ollama') {
    const url = ollamaUrl || OLLAMA_DEFAULT;
    const p = await probeOllama(url);
    return { configured: true, ok: p.ok && p.models > 0, how: `Ollama ${url}`, detail: p.ok ? (p.models === 0 ? 'reachable, but it has no models' : '') : p.detail };
  }

  const endpoint = (env.AYIN_MODEL_URL ?? '').trim() || getConfigString('llmUrl') || '';
  if (endpoint) {
    const p = await probeEndpoint(endpoint);
    const src = (env.AYIN_MODEL_URL ?? '').trim() ? 'AYIN_MODEL_URL' : 'llm-url';
    return { configured: true, ok: p.ok, how: `${src} ${endpoint}`, detail: p.detail };
  }

  // A provider was named but is not one that can be probed here (`direct`, `resource`) — take the
  // operator's word for it rather than blocking on a shape this file does not understand.
  if (provider) return { configured: true, ok: true, how: `llm-provider ${provider}`, detail: '' };

  return { configured: false, ok: false, how: '', detail: '' };
}

function out(s: string): void {
  process.stdout.write(s);
}

/** The whole story, in one place, so the interactive and non-interactive paths cannot drift. */
function instructions(): string {
  return [
    'ayin has no model configured, so there is nothing to answer you.',
    '',
    'Pick one:',
    '  OpenAI          ayin  →  /openai sk-…            (hosted; needs no GPU)',
    '  Local Ollama    export AYIN_LLM_PROVIDER=ollama  (or: ayin → /set llm-provider ollama)',
    '  An endpoint     export AYIN_MODEL_URL=http://host:9100',
    '',
    'See SETUP.md for the full list.',
    '',
  ].join('\n');
}

/** Is this a run with nobody at the keyboard? */
function nonInteractive(): boolean {
  const argv = process.argv;
  return argv.some((a) => a === '-p' || a === '--prompt' || a === '--non-interactive')
    || argv[2] === 'watch'
    || argv[2] === 'explain'
    || !process.stdin.isTTY;
}

/** `GET {url}/api/tags` — proves an Ollama is really there, and says how many models it has. */
async function probeOllama(url: string): Promise<{ ok: boolean; models: number; detail: string }> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { ok: false, models: 0, detail: `HTTP ${res.status}` };
    const body = (await res.json()) as { models?: unknown[] };
    return { ok: true, models: body.models?.length ?? 0, detail: '' };
  } catch (err) {
    return { ok: false, models: 0, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** `GET {url}/api/status` — the HTTP contract's own health check. */
async function probeEndpoint(url: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/api/status`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
    const body = (await res.json()) as { model?: string };
    return { ok: true, detail: body.model ? `serving ${body.model}` : '' };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** Verify an OpenAI key the same way `/openai` does — a free call that proves authentication. */
async function probeOpenAi(key: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const { default: OpenAI } = await import('openai');
    await new OpenAI({ apiKey: key, timeout: 20_000, maxRetries: 0 }).models.list();
    return { ok: true, detail: '' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, detail: /401/.test(msg) ? 'the key was rejected (401)' : msg.slice(0, 160) };
  }
}

/**
 * Ask until something works, or the operator quits.
 *
 * Every option is VERIFIED before it is accepted — the point of the gate is that ayin starts in a state
 * that works, and storing an unreachable URL would just move the original failure one step later.
 */
async function setupLoop(state: ModelState, onboarded: boolean): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (state.ok && !onboarded) {
      // Something already works, but nobody chose it — an inherited env var, or config from another tool.
      // Ask once, with that option as the default, so confirming costs one keypress.
      out('\n  ayin — first run\n');
      out(`  A model already answers here: ${state.how}\n`);
      out('  Confirm it, or pick something else. Asked once, then never again.\n');
    } else if (state.configured) {
      // Configured but not answering. Name what was tried and why it failed — the operator usually knows
      // instantly ("I'm not on that network"), and a bare menu would hide the one useful fact.
      out('\n  ayin — no model is answering\n');
      out(`  Tried: ${state.how}\n`);
      if (state.detail) out(`  ${state.detail}\n`);
    } else {
      out('\n  ayin — first run\n');
      out('  No model is configured yet. This is the only thing standing between you and a working agent.\n');
    }

    // A local Ollama is the one option that can be OFFERED rather than asked for, so look once.
    const found = await probeOllama(OLLAMA_DEFAULT);
    if (found.ok) {
      out(`\n  Found an Ollama on this machine (${OLLAMA_DEFAULT}, ${found.models} model(s)).\n`);
    }

    for (;;) {
      out('\n');
      if (found.ok) out(`  1) Use that local Ollama                 [recommended — nothing leaves this machine]\n`);
      else out('  1) Local Ollama at another URL\n');
      out('  2) OpenAI API key                        [hosted; needs no GPU]\n');
      out('  3) An endpoint serving ayin\'s HTTP contract\n');
      if (state.ok) out(`  k) Keep ${state.how}                  [it answers now — press Enter]\n`);
      else if (state.configured) out(`  r) Retry ${state.how}\n`);
      out('  q) Quit\n');
      const hint = state.ok ? 'k/' : state.configured ? 'r/' : '';
      const raw = (await rl.question(`\n  Choose 1/2/3/${hint}q [${state.ok ? 'k' : ''}]: `)).trim().toLowerCase();
      // Enter accepts the working default when there is one; otherwise it just re-asks.
      const choice = raw === '' && state.ok ? 'k' : raw;

      if (choice === 'k' && state.ok) {
        markOnboarded(state.how);
        out(`  keeping ${state.how}.\n`);
        return true;
      }

      if (choice === 'q' || choice === 'quit') {
        out('\n' + instructions());
        return false;
      }

      // A backend that is merely still booting must not force the operator to reconfigure anything.
      if ((choice === 'r' || choice === 'retry') && state.configured) {
        out(`  re-checking ${state.how} … `);
        const again = await checkModel();
        if (again.ok) { out('ok.\n'); markOnboarded(again.how); return true; }
        out(`still no.\n  ${again.detail || 'no answer'}\n`);
        continue;
      }

      if (choice === '1') {
        const url = found.ok
          ? OLLAMA_DEFAULT
          : (await rl.question(`  Ollama URL [${OLLAMA_DEFAULT}]: `)).trim() || OLLAMA_DEFAULT;
        out(`  checking ${url} … `);
        const p = await probeOllama(url);
        if (!p.ok) { out(`no.\n  ${p.detail}\n  Is Ollama running? \`ollama serve\`\n`); continue; }
        if (p.models === 0) {
          out(`reachable, but it has no models.\n  Pull one first, e.g. \`ollama pull qwen3-coder:30b\`\n`);
          continue;
        }
        setConfigValue('llmProvider', 'ollama');
        if (url !== OLLAMA_DEFAULT) setConfigValue('ollamaUrl', url);
        markOnboarded(`Ollama ${url}`);
        out(`ok (${p.models} model(s)). Saved.\n`);
        return true;
      }

      if (choice === '2') {
        const key = (await rl.question('  OpenAI key (sk-…): ')).trim();
        if (!/^sk-[A-Za-z0-9_-]{16,}$/.test(key)) { out('  That does not look like an OpenAI key (sk-…).\n'); continue; }
        out('  verifying with OpenAI … ');
        const p = await probeOpenAi(key);
        if (!p.ok) { out(`no.\n  ${p.detail}\n`); continue; }
        writeOpenAiCredentials({ key, model: '' });
        markOnboarded('OpenAI key');
        out('ok. Saved to ~/.ayin-cli/openai.env (0600).\n');
        out('  Note: that call is free, so it proves the key — not that the account has credit.\n');
        return true;
      }

      if (choice === '3') {
        const url = (await rl.question('  Endpoint URL (e.g. http://localhost:9100): ')).trim();
        if (!/^https?:\/\//.test(url)) { out('  Needs to be a URL starting http:// or https://\n'); continue; }
        out(`  checking ${url}/api/status … `);
        const p = await probeEndpoint(url);
        if (!p.ok) { out(`no.\n  ${p.detail}\n`); continue; }
        setConfigValue('llmUrl', url);
        markOnboarded(`endpoint ${url}`);
        out(`ok${p.detail ? ` (${p.detail})` : ''}. Saved.\n`);
        return true;
      }

      out('  Pick 1, 2, 3 or q.\n');
    }
  } finally {
    rl.close();
  }
}

/**
 * Run before anything imports the UI. Returns when ayin has a model; exits the process when it does not
 * and cannot ask. Never throws — a broken preflight must not be how someone meets this program.
 */
export async function preflight(): Promise<void> {
  try {
    // Before any decision about models: if the compiled build is older than the source, everything else
    // the operator is about to read may be describing code that is not running.
    const stale = staleBuildWarning();
    if (stale) process.stderr.write(stale);

    if (NO_MODEL_NEEDED.has(process.argv[2] ?? '')) return;
    // `indulge` needs a model to BUILD a corpus, not to read one back. `--status`, `--report` and
    // `--search` are pure reads of what is already on disk, and gating them behind a reachable model
    // means the one moment you most want to interrogate a corpus — is it any good? does it answer
    // today's question? — is the moment the tool refuses to speak to you.
    //
    // `--search` degrades on purpose when there is no embedding endpoint: the name and lexical passes
    // still run, so it answers with what it can rather than nothing.
    if (process.argv[2] === 'indulge'
      && process.argv.some((a) => a === '--status' || a === '--report' || a === '--search' || a === '--ask')) return;
    // The job runner and the job listing coordinate, they never generate: the runner's BUILD child
    // passes this gate itself, and its failure is counted and backed off (indulge/jobs.ts). Gating the
    // runner here instead killed it before it could record anything when the backend was still down at
    // boot — leaving the job `running` with a dead pid, respawned forever with no attempt counted.
    if (process.argv[2] === 'indulge'
      && process.argv.some((a) => a === '--job' || a === '--jobs' || a === '--resume' || a === '--stop' || a === '--help')) return;

    const state = await checkModel();
    const onboarded = isOnboarded();
    // Silent only once the operator has actually been through this and a model still answers.
    if (onboarded && state.ok) return;

    if (nonInteractive()) {
      // A script cannot be onboarded, and blocking one forever over a ceremony it cannot perform would
      // be worse than the ceremony being skipped. A reachable model is enough here.
      if (state.ok) return;
      process.stderr.write(
        state.configured
          ? `\n  ayin: no model is answering.\n  Tried: ${state.how}\n${state.detail ? `  ${state.detail}\n` : ''}\n`
          : '\n' + instructions(),
      );
      process.exit(1);
    }

    const ok = await setupLoop(state, onboarded);
    if (!ok) process.exit(1);
    // Re-checked rather than trusted: the loop returns true only after a verified write, and this proves
    // the write is visible to the config reader the app will use.
    if (!hasModelConfigured()) {
      process.stderr.write('\n  Saved, but ayin still cannot see a model. Report this — it is a bug.\n');
      process.exit(1);
    }
    process.stdout.write('\n  Starting ayin…\n');
  } catch (err) {
    process.stderr.write(`\n  preflight failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.stderr.write(instructions());
    process.exit(1);
  }
}
