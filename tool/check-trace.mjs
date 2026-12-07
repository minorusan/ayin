#!/usr/bin/env node
/**
 * check:trace — the session trace (src/trace.ts) is data a viewer can trust.
 *
 * Asserts, against a real trace file written by this process: nesting follows the current trace
 * (run, enter, inSpan) and `enter()` does not leak into its caller; log lines land under the node that
 * was current; `release` injects `ms`, merges resources and is idempotent; default and custom evals
 * judge resources/counts and flag only when their condition holds, an unmeasured key never flags;
 * emoji/colour survive; a node never released exports as open; the summary lists every flag once and
 * does not multiply bubbled counts; every end status is recorded — ok, error, canceled, interrupted,
 * exited (process.exit inside a node, the headless path), killed (hard kill), running (writer alive).
 */
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const dist = (p) => pathToFileURL(resolve('dist', p)).href;
const T = await import(dist('trace.js'));
// ayin's guard table, registered as the trace's log classifier (what turns log lines into counts).
await import(dist('agent/guards.js'));
const { log, flushLogs } = await import(dist('log.js'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (cond, what) => { console.log(`  ${cond ? 'ok  ' : 'FAIL'}  ${what}`); if (!cond) failed++; };

async function roundBody() {
  await sleep(1);
  const r = T.trace('round', { attrs: { round: 0 }, emoji: '🔁', color: '#c33' });
  r.enter();
  log('INFO', 'deferral_nudge', { why: 'test' });
  log('INFO', 'headless_text_continue', {});
  await T.inSpan('generation', 'gen', async (s) => { s.resource('promptTokens', 120_000); log('INFO', 'inside_gen'); });
  return r;
}

await T.inSpan('agent', 'agent-turn', async () => {
  const r = await roundBody();
  log('INFO', 'after_round_body');
  const c = T.trace('custom', { evals: [
    { key: 'bytes', value: 10, condition: T.ECondition.Less, label: 'too small' },
    { key: 'bytes', value: 5, condition: T.ECondition.Equal },
    { key: 'never', value: 0, condition: T.ECondition.More },
  ] });
  c.resource('bytes', 1);
  c.release({ bytes: 5 });
  c.release({ bytes: 999 });
  r.release();
});
log('INFO', 'outside_any_turn');
T.trace('left_open');
flushLogs();
await sleep(400);
await T.flushTraces();
await sleep(300);

const doc = T.exportTrace(T.currentTraceFile());
const s = doc.session;
const find = (n, name) => n.name === name ? n : n.children.map((c) => find(c, name)).find(Boolean);
const turn = find(s, 'agent-turn'), round = find(s, 'round'), gen = find(s, 'gen'), custom = find(s, 'custom');

ok(doc.format === T.TRACE_FORMAT, 'format version is exported');
ok(turn && round && gen && custom, 'every node is in the tree');
ok(turn.children.includes(round) && round.children.includes(gen), 'session > turn > round > generation');
ok(turn.children.includes(custom), 'enter() is contained: a trace after the awaited function nests under the turn, not the round');
ok(turn.events.some((e) => e.event === 'after_round_body'), 'log after enter()ing function lands on the turn');
ok(round.events.some((e) => e.event === 'deferral_nudge') && gen.events.some((e) => e.event === 'inside_gen'), 'log lines land under the current node');
ok(s.events.some((e) => e.event === 'outside_any_turn'), 'a log outside any trace lands on the session');
ok(round.emoji === '🔁' && round.color === '#c33', 'emoji and colour survive');
ok(typeof custom.ms === 'number' && custom.resources?.bytes === 5, 'release injects ms and its resources win over resource()');
ok(round.counts?.nudge === 1 && turn.counts?.nudge === 1 && turn.counts?.round === 1, 'log categories bubble; parents count children');
const ev = (n, key, cond) => n.evals?.find((e) => e.key === key && (!cond || e.condition === cond));
ok(ev(custom, 'bytes', 'less')?.flagged === true && ev(custom, 'bytes', 'equal')?.flagged === true, 'Less and Equal flag when they hold');
ok(ev(custom, 'never')?.actual === null && ev(custom, 'never')?.flagged === false, 'an unmeasured key is not evaluated and never flags');
ok(ev(gen, 'promptTokens')?.flagged === true, 'default generation eval flags a huge prompt');
ok(ev(round, 'noCall')?.flagged === true && ev(round, 'refused')?.flagged === false, 'default round evals judge the bubbled counts');
ok(find(s, 'left_open')?.open === true, 'a node never released exports as open');
const flagKeys = doc.summary.flags.map((f) => `${f.path}:${f.key}:${f.condition}:${f.value}`);
ok(flagKeys.includes("session / agent-turn / round:noCall:more:0") && new Set(flagKeys).size === flagKeys.length, 'summary lists each flag once, with its path');
ok(doc.summary.counts.nudge === 1 || doc.summary.counts.nudge === undefined, 'summary does not multiply bubbled counts');

// ── the guard table (agent/guards.ts) counts guards by category and by event ──
await T.inSpan('agent', 'guarded', async () => {
  const r = T.trace('round'); r.enter();
  log('INFO', 'tool_denied', { tool: 'bash' });
  log('INFO', 'announced_nudge', {});
  r.release();
});
flushLogs(); await sleep(400); await T.flushTraces(); await sleep(300);
const dg = T.exportTrace(T.currentTraceFile());
const gTurn = find(dg.session, 'guarded');
ok(gTurn?.counts?.guard === 2 && gTurn.counts.refused === 1 && gTurn.counts.nudge === 1 && gTurn.counts['guard.tool_denied'] === 1,
  'guards are counted on the turn by category and by event');

// ── end statuses ──
ok(find(s, 'left_open')?.status === 'running', 'an open node of a live writer is running');
ok(custom.status === 'ok', 'a normal release is ok');

// In-process: error, canceled, interrupted.
await T.inSpan('agent', 'statuses', async () => {
  await T.inSpan('span', 'throws', async () => { throw new Error('boom'); }).catch(() => {});
  await T.inSpan('span', 'aborts', async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }).catch(() => {});
  const i = T.trace('interrupted_round'); i.status('interrupted'); i.release();
});
await T.flushTraces(); await sleep(400);
const d2 = T.exportTrace(T.currentTraceFile());
ok(find(d2.session, 'throws')?.status === 'error', 'a throw is error');
ok(find(d2.session, 'aborts')?.status === 'canceled', 'an AbortError is canceled');
ok(find(d2.session, 'interrupted_round')?.status === 'interrupted', 'status(interrupted) is recorded');

// Child processes: process.exit inside a node (headless), and a hard kill.
const child = (mode) => new Promise((done) => {
  const code = `const T = await import(${JSON.stringify(dist('trace.js'))});
    await T.inSpan('agent', 'child-turn', async () => {
      const r = T.trace('child-round'); r.enter();
      await new Promise((r) => setTimeout(r, 300));
      process.stdout.write(T.currentTraceFile() + String.fromCharCode(10));
      // ~40 MB of closed nodes, an async write of it started, and the exit before it can land.
      for (let i = 0; i < 2000; i++) T.trace('filler', { attrs: { pad: 'x'.repeat(10000) } }).release();
      void T.flushTraces();
      if (${JSON.stringify(mode)} === 'exit') process.exit(0);
      setInterval(() => {}, 1000); await new Promise(() => {});
    });`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  p.stdout.on('data', (b) => {
    out += b;
    if (mode === 'kill' && out.includes(String.fromCharCode(10))) setTimeout(() => p.kill('SIGKILL'), 50);
  });
  p.on('exit', () => done(out.trim()));
});
const exitedFile = await child('exit');
const ex = T.exportTrace(exitedFile);
ok(find(ex.session, 'child-turn')?.status === 'exited' && find(ex.session, 'child-round')?.status === 'exited',
  'process.exit inside a node: the node is closed as exited, not lost');
ok(ex.summary.openNodes === 0, 'nothing written before process.exit is lost (the in-flight batch is finished)');
const killedFile = await child('kill');
await sleep(300);
const kd = T.exportTrace(killedFile);
ok(find(kd.session, 'child-turn')?.status === 'killed' && kd.summary.ended.killed >= 2, 'a hard-killed writer leaves its open nodes as killed');

console.log(failed ? `trace check: ${failed} FAILED` : 'trace check: ok');
process.exit(failed ? 1 : 0);
