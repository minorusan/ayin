#!/usr/bin/env node
/**
 * Agent-loop replay — a characterization harness for `src/agent.ts` and `src/agent/`.
 *
 * A scripted fake model serves the tiny HTTP contract; ayin runs headless against it on fixed
 * scenarios; every request ayin sends to the model is recorded and normalized. Two builds that send
 * the same requests for the same replies behave the same, as far as the model can see — which is
 * the behaviour a refactor of the loop must keep.
 *
 *   node tool/check-agent-replay.mjs record <label>   run every scenario, save as <label>
 *   node tool/check-agent-replay.mjs check  <label>   run again, diff against <label>; exit 1 on drift
 *
 * Recordings live in <tmp>/ayin-replay/<label>/ and are deliberately NOT committed: they carry the
 * whole system prompt, so any prompt edit changes them. The workflow is before/after — `npm run
 * replay:record` on the code you trust, change the loop, `npm run check:replay`. Build first.
 */

import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'dist', 'index.js');
const BASE = join(tmpdir(), 'ayin-replay');
const MODEL = 'qwen3-coder:30b';
const RUN_TIMEOUT_MS = 240_000;

const call = (name, params) =>
  `<function=${name}>\n${Object.entries(params).map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>`).join('\n')}\n</function>`;

const FIXTURE = {
  'hello.js': "function greet(name) {\n  return 'hi ' + name;\n}\nconsole.log(greet('ayin'));\n",
  'README.md': '# demo\n\nA tiny project for the replay harness.\n',
};

/** Each scenario: a prompt and the agent-loop replies, in order. Exhausted → a finish call. */
const SCENARIOS = [
  {
    name: 'read-edit-run-finish',
    prompt: "Change the greeting in hello.js from 'hi' to 'hello', then run it with node.",
    script: [
      call('read_file', { path: 'hello.js' }),
      call('str_replace', { path: 'hello.js', old_str: "return 'hi ' + name;", new_str: "return 'hello ' + name;" }),
      call('bash', { command: 'node hello.js' }),
      call('finish', { summary: "VERIFIED: hello.js now prints 'hello ayin' (ran node hello.js)." }),
    ],
  },
  {
    name: 'answer-question',
    prompt: 'What does hello.js print? Read it first.',
    script: [
      call('read_file', { path: 'hello.js' }),
      "It prints `hi ayin` — greet('ayin') returns 'hi ' + 'ayin' and console.log prints it.",
      call('finish', { summary: "hello.js prints 'hi ayin'." }),
    ],
  },
  {
    name: 'rejections',
    prompt: 'Add a farewell function to hello.js.',
    script: [
      // duplicate call in one batch, an unknown tool, a missing required parameter
      `${call('read_file', { path: 'hello.js' })}\n${call('read_file', { path: 'hello.js' })}`,
      call('teleport', { where: 'mars' }),
      call('write_file', { path: 'farewell.js' }),
      "I'll now add the farewell function to hello.js.",
      call('write_file', { path: 'hello.js', content: `${FIXTURE['hello.js']}function bye(n) { return 'bye ' + n; }\n` }),
      call('finish', { summary: 'Added bye() to hello.js.' }),
    ],
  },
  {
    name: 'text-only-build',
    prompt: 'Create notes.txt containing the word done.',
    script: [
      'Sure — the file should contain the word done.',
      'Done.',
      call('write_file', { path: 'notes.txt', content: 'done\n' }),
      call('finish', { summary: 'Created notes.txt with "done".' }),
    ],
  },
];

// ── the fake model ───────────────────────────────────────────────────

let active = null; // { scenario, step, log }

function isAgentLoop(messages) {
  const sys = messages.find((m) => m.role === 'system')?.content ?? '';
  return sys.includes('<function=') && sys.includes('finish');
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (process.env.REPLAY_DEBUG) console.error(`  [mock] ${new Date().toISOString().slice(11, 23)} ${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/status') return res.end(JSON.stringify({ ok: true, model: MODEL }));
    if (req.url !== '/api/generate' || !active) { res.statusCode = 404; return res.end('{}'); }
    const { messages = [] } = JSON.parse(body || '{}');
    let content;
    if (isAgentLoop(messages)) {
      content = active.scenario.script[active.step++] ?? call('finish', { summary: 'script exhausted' });
    } else {
      content = 'OK.';
    }
    active.log.push({ agentLoop: isAgentLoop(messages), messages, reply: content });
    res.end(JSON.stringify({ content, promptTokens: 100, evalTokens: 10 }));
  });
});

// ── normalization ────────────────────────────────────────────────────

/** The operator's home (artifact paths) is a machine fact, not behaviour — and never worth recording. */
function maskHome(s) {
  const home = homedir();
  for (const v of [home, home.replace(/\\/g, '/'), home.replace(/\\/g, '\\\\')]) s = s.split(v).join('<HOME>');
  return s;
}

function normalize(text, dir) {
  const variants = [dir, dir.replace(/\\/g, '/'), dir.replace(/\\/g, '\\\\'), dir.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`)];
  let s = text;
  for (const v of variants) s = s.split(v).join('<DIR>');
  return maskHome(s)
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, '<TS>')
    .replace(/\[sent [^\]]*\]/g, '[sent <TS>]')
    .replace(/\b\d+(\.\d+)?\s?(ms|s|m)\b/g, '<DUR>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<UUID>')
    .replace(/\b[0-9a-f]{7,40}\b/g, '<HEX>');
}

// ── running ──────────────────────────────────────────────────────────

function prepare(name) {
  const dir = join(BASE, 'work', name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [f, c] of Object.entries(FIXTURE)) writeFileSync(join(dir, f), c);
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('-c', 'user.email=replay@example.invalid', '-c', 'user.name=replay', 'add', '-A');
  git('-c', 'user.email=replay@example.invalid', '-c', 'user.name=replay', 'commit', '-qm', 'fixture');
  return dir;
}

function runOne(scenario, port) {
  const dir = prepare(scenario.name);
  active = { scenario, step: 0, log: [] };
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      AYIN_LLM_PROVIDER: 'direct',
      AYIN_MODEL_URL: `http://127.0.0.1:${port}`,
      AYIN_TRACE: 'off',
      AYIN_UPDATE_CHECK: '0',
    };
    const child = spawn(process.execPath, [ENTRY, '-p', scenario.prompt], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    const timer = setTimeout(() => child.kill(), RUN_TIMEOUT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      const record = {
        steps: active.step,
        calls: active.log.map((e) => ({
          agentLoop: e.agentLoop,
          messages: e.messages.map((m) => ({ role: m.role, content: normalize(m.content, dir) })),
          reply: e.reply,
        })),
      };
      active = null;
      resolve({ record, out: normalize(out, dir), exit: code });
    });
  });
}

function firstDiff(a, b, path = '') {
  if (typeof a !== typeof b || Array.isArray(a) !== Array.isArray(b)) return `${path}: type differs`;
  if (a && typeof a === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
      if (!(k in a)) return `${path}.${k}: only in current`;
      if (!(k in b)) return `${path}.${k}: only in baseline`;
      const d = firstDiff(a[k], b[k], `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  // Both sides masked, so a recording made before the mask existed still compares.
  const sa = maskHome(String(a)), sb = maskHome(String(b));
  if (sa === sb) return null;
  let i = 0;
  while (i < sa.length && sa[i] === sb[i]) i++;
  return `${path}: differs at char ${i}\n    baseline: …${JSON.stringify(sb.slice(Math.max(0, i - 80), i + 120))}\n    current : …${JSON.stringify(sa.slice(Math.max(0, i - 80), i + 120))}`;
}

const [mode, label] = process.argv.slice(2);
if (!['record', 'check'].includes(mode) || !label) {
  console.error('usage: check-agent-replay.mjs record|check <label>');
  process.exit(2);
}
if (!existsSync(ENTRY)) { console.error('dist/index.js missing — npm run build first'); process.exit(2); }

// Node closes an idle keep-alive socket after 5s; ayin's client reuses it and the request dies with a
// reset. Real model servers keep sockets far longer — match them, or the harness tests its own mock.
server.keepAliveTimeout = 10 * 60_000;
server.headersTimeout = 10 * 60_000 + 1_000;
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const only = process.env.REPLAY_ONLY;
let failed = 0;
for (const sc of SCENARIOS) {
  if (only && sc.name !== only) continue;
  const { record, out, exit } = await runOne(sc, port);
  if (out.includes('No reachable LLM endpoint')) console.log(`  !!   ${sc.name}: ayin could not reach the mock`);
  const dirOut = join(BASE, mode === 'record' ? label : `${label}.current`);
  mkdirSync(dirOut, { recursive: true });
  writeFileSync(join(dirOut, `${sc.name}.json`), JSON.stringify(record, null, 1));
  writeFileSync(join(dirOut, `${sc.name}.out.txt`), out);
  const summary = `${record.calls.length} model calls (${record.calls.filter((c) => c.agentLoop).length} agent-loop), ${record.steps}/${sc.script.length} scripted, exit ${exit}`;
  if (mode === 'record') { console.log(`  rec  ${sc.name} — ${summary}`); continue; }
  const basePath = join(BASE, label, `${sc.name}.json`);
  if (!existsSync(basePath)) { console.log(`  FAIL ${sc.name} — no baseline at ${basePath}`); failed++; continue; }
  const d = firstDiff(record, JSON.parse(readFileSync(basePath, 'utf8')));
  if (d) { console.log(`  FAIL ${sc.name} — ${summary}\n    ${d}`); failed++; } else console.log(`  ok   ${sc.name} — ${summary}`);
}
server.close();
if (mode === 'check') {
  console.log(failed ? `\nagent replay: ${failed} FAILED` : '\nagent replay: ok');
  process.exit(failed ? 1 : 0);
}
