/**
 * `ayin session list` / `ayin session send` — the shell's half of `remote.ts`.
 *
 * Every TUI session runs its own server and records its port in `~/.ayin-cli/daemon-<pid>.json`
 * (`prompt-server.ts`). `list` asks each of them who it is; `send` posts a message to one, as if it had
 * been typed there, and waits for the turn it started (or was queued into) to end, printing what the
 * session said. Waiting is a loop of bounded long-polls, so a turn of any length is followed without
 * one request outliving a proxy or a timeout, and a progress line goes to stderr while it runs.
 *
 * Ctrl+C stops WAITING, not the turn: the session keeps working, and its screen still shows the result.
 */
import { readFileSync } from 'node:fs';
import { liveSessionServers, type DaemonRecord } from './prompt-server.js';
import type { RemotePrompt, RemoteReply, RemoteSessionInfo } from './remote.js';

const POLL_S = 30;

interface Live { rec: DaemonRecord; info: RemoteSessionInfo }

async function getJson<T>(url: string, init?: RequestInit, timeoutMs = 5_000): Promise<{ status: number; body: T }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body: T;
  try { body = JSON.parse(text) as T; } catch { throw new Error(`${url} answered ${res.status} with non-JSON: ${text.slice(0, 200)}`); }
  return { status: res.status, body };
}

/** Interactive sessions that answer. A record whose server does not answer is reported, not hidden. */
async function liveSessions(): Promise<{ live: Live[]; silent: DaemonRecord[] }> {
  const live: Live[] = [];
  const silent: DaemonRecord[] = [];
  for (const rec of liveSessionServers()) {
    if (!rec.port) { silent.push(rec); continue; }
    try {
      const { status, body } = await getJson<RemoteSessionInfo>(`http://127.0.0.1:${rec.port}/api/session`);
      // A record outlives a reboot, and its pid can then belong to anything: the port answers for
      // whichever session holds it NOW. The server names its own pid, so a mismatch is a stale record.
      if (status === 200 && body.pid !== rec.pid) { silent.push(rec); continue; }
      if (status === 200 && body.interactive) live.push({ rec, info: body });
    } catch { silent.push(rec); }
  }
  return { live, silent };
}

function usage(): number {
  process.stderr.write(
    'usage: ayin session list [--json]\n'
    + '       ayin session send <session> <message…|-> [--no-wait] [--all] [--json]\n'
    + '       ayin session wait <session> [<message-id>] [--all] [--json]   (no id: the newest message)\n'
    + '       ayin session prompts <session> [--json]\n'
    + '       ayin session reply <session> <prompt-id> <option-id>\n'
    + '<session> is a session id or any unique prefix of one. Exit 3: the turn waits on a prompt.\n');
  return 2;
}

export async function runSessionCli(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'list') return list(rest);
  if (sub === 'send') return send(rest);
  if (sub === 'wait') return waitCmd(rest);
  if (sub === 'prompts') return promptsCmd(rest);
  if (sub === 'reply') return replyCmd(rest);
  return usage();
}

async function list(args: string[]): Promise<number> {
  const unknown = args.filter((a) => a !== '--json');
  if (unknown.length) { process.stderr.write(`unknown argument: ${unknown[0]}\n`); return usage(); }
  const { live, silent } = await liveSessions();
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(live.map(({ rec, info }) => ({ ...info, port: rec.port, startedAt: rec.startedAt })), null, 2)}\n`);
    return 0;
  }
  if (!live.length) process.stdout.write('no interactive ayin session is running on this machine\n');
  for (const { rec, info } of live) {
    process.stdout.write(`${info.sessionId ?? '(no id yet)'}  ${info.busy ? 'busy' : 'idle'}  pid ${info.pid}  :${rec.port}  ${info.cwd}\n`);
  }
  for (const rec of silent) process.stderr.write(`stale record: pid ${rec.pid} :${rec.port} is not that session any more (${rec.cwd})\n`);
  return 0;
}

function resolve(live: Live[], idOrPrefix: string): Live {
  const hits = live.filter(({ info }) => info.sessionId && info.sessionId.startsWith(idOrPrefix));
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new Error(`no running session matches "${idOrPrefix}" — see ayin session list`);
  throw new Error(`"${idOrPrefix}" matches ${hits.length} sessions: ${hits.map((h) => h.info.sessionId).join(', ')}`);
}

async function send(args: string[]): Promise<number> {
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  for (const f of flags) if (!['--no-wait', '--all', '--json'].includes(f)) { process.stderr.write(`unknown flag: ${f}\n`); return usage(); }
  const words = args.filter((a) => !a.startsWith('--'));
  if (words.length < 2) return usage();
  const [target, ...msg] = words;
  const text = msg.length === 1 && msg[0] === '-' ? readFileSync(0, 'utf-8') : msg.join(' ');

  const { live } = await liveSessions();
  const s = resolve(live, target);
  const base = `http://127.0.0.1:${s.rec.port}`;
  const posted = await getJson<{ id?: string; queued?: boolean; error?: string }>(`${base}/api/session/message`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: s.info.sessionId, text }),
  });
  if (posted.status !== 202 || !posted.body.id) {
    process.stderr.write(`session refused the message (${posted.status}): ${posted.body.error ?? ''}\n`);
    return posted.status === 409 && /open prompt/.test(posted.body.error ?? '') ? 3 : 1;
  }
  const id = posted.body.id;
  process.stderr.write(`sent to ${s.info.sessionId}${posted.body.queued ? ' — queued into the running turn' : ''}\n`);
  if (flags.has('--no-wait')) { process.stdout.write(`${id}\n`); return 0; }

  return follow(base, id, flags);
}

/** Wait for message `id` to finish, printing progress to stderr; stop early when a prompt needs an answer. */
async function follow(base: string, id: string, flags: Set<string>): Promise<number> {
  const started = Date.now();
  let reply: RemoteReply;
  for (;;) {
    const r = await getJson<RemoteReply & { error?: string }>(`${base}/api/session/message/${id}?wait=${POLL_S}`, undefined, (POLL_S + 15) * 1000);
    if (r.status !== 200) throw new Error(`session answered ${r.status}: ${r.body.error ?? ''}`);
    reply = r.body;
    if (reply.done || reply.prompts.length) break;
    let doing = '';
    try {
      const a = (await getJson<{ state: string; label: string }>(`${base}/api/agent/state`)).body;
      doing = a.label ? `${a.state}: ${a.label.slice(0, 80)}` : a.state;
    } catch { doing = '(state unavailable)'; }
    process.stderr.write(`waiting · ${Math.round((Date.now() - started) / 60_000)} min · ${reply.lines.length} lines so far · ${doing}\n`);
  }

  if (flags.has('--json')) {
    process.stdout.write(`${JSON.stringify(reply, null, 2)}\n`);
    return reply.error ? 1 : reply.done ? 0 : 3;
  }
  const shown = flags.has('--all') ? reply.lines : reply.lines.filter((l) => l.role === 'assistant');
  for (const l of shown) process.stdout.write(flags.has('--all') ? `[${l.role}] ${l.text}\n` : `${l.text}\n`);
  if (!reply.done) {
    process.stdout.write(`\nThe turn is waiting on ${reply.prompts.length === 1 ? 'a prompt' : `${reply.prompts.length} prompts`}:\n`);
    for (const p of reply.prompts) process.stdout.write(`${renderPrompt(p)}\n`);
    process.stdout.write(`Answer with: ayin session reply <session> <prompt-id> <option-id>\nThen follow the turn again: ayin session wait <session> ${id}\n`);
    return 3;
  }
  if (reply.error) { process.stderr.write(`the turn failed: ${reply.error}\n`); return 1; }
  return 0;
}

function renderPrompt(p: RemotePrompt): string {
  const head = [p.question, p.subtitle, p.target, p.body].filter(Boolean).join('\n  ');
  return `prompt ${p.id}: ${head}\n${p.options.map((o) => `    ${o.id}  ${o.label}${o.note ? ` — ${o.note}` : ''}`).join('\n')}`;
}

function splitArgs(args: string[], allowed: string[]): { words: string[]; flags: Set<string> } | null {
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  for (const f of flags) if (!allowed.includes(f)) { process.stderr.write(`unknown flag: ${f}\n`); return null; }
  return { words: args.filter((a) => !a.startsWith('--')), flags };
}

async function target(idOrPrefix: string): Promise<{ base: string; sessionId: string }> {
  const s = resolve((await liveSessions()).live, idOrPrefix);
  return { base: `http://127.0.0.1:${s.rec.port}`, sessionId: s.info.sessionId as string };
}

async function waitCmd(args: string[]): Promise<number> {
  const a = splitArgs(args, ['--all', '--json']);
  if (!a || a.words.length < 1 || a.words.length > 2) return usage();
  const { base } = await target(a.words[0]);
  // No id: the newest message sent to this session. A lost id (a scrolled-away line, a piped `tail`)
  // otherwise left no way back to a turn that was still running.
  let id = a.words[1];
  if (!id) {
    const info = await getJson<RemoteSessionInfo>(`${base}/api/session`);
    if (!info.body.lastMessageId) throw new Error('no message has been sent to this session from outside yet');
    id = info.body.lastMessageId;
  }
  return follow(base, id, a.flags);
}

async function promptsCmd(args: string[]): Promise<number> {
  const a = splitArgs(args, ['--json']);
  if (!a || a.words.length !== 1) return usage();
  const { base, sessionId } = await target(a.words[0]);
  const r = await getJson<{ prompts?: RemotePrompt[]; error?: string }>(`${base}/api/session/prompts?sessionId=${encodeURIComponent(sessionId)}`);
  if (r.status !== 200 || !r.body.prompts) throw new Error(`session answered ${r.status}: ${r.body.error ?? ''}`);
  if (a.flags.has('--json')) { process.stdout.write(`${JSON.stringify(r.body.prompts, null, 2)}\n`); return 0; }
  if (!r.body.prompts.length) process.stdout.write('no prompt is open\n');
  for (const p of r.body.prompts) process.stdout.write(`${renderPrompt(p)}\n`);
  return 0;
}

async function replyCmd(args: string[]): Promise<number> {
  const a = splitArgs(args, []);
  if (!a || a.words.length !== 3) return usage();
  const { base, sessionId } = await target(a.words[0]);
  const r = await getJson<{ chose?: string; error?: string }>(`${base}/api/session/prompts/reply`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, promptId: a.words[1], replyId: a.words[2] }),
  });
  if (r.status !== 200) throw new Error(`session answered ${r.status}: ${r.body.error ?? ''}`);
  process.stdout.write(`answered ${a.words[1]}: ${r.body.chose}\n`);
  return 0;
}
