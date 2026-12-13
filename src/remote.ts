/**
 * TALKING TO A RUNNING SESSION FROM OUTSIDE IT — the session's half of `ayin session send`.
 *
 * A running ayin can be driven by another program (a test harness, another agent mentoring it) the
 * same way the operator drives it: a message goes in exactly as if it had been typed, and what the
 * session then says comes back. Typed means typed: `handleInput` decides whether it starts a turn, is
 * queued into the running one, or is a slash command — this module adds no second path into the agent.
 *
 * The server (`prompt-server.ts`) and the TUI (`app.ts`) both talk to this module so neither imports the
 * other. `app.ts` registers its input function and busy flag; `ui/index.ts#addMessage` feeds every chat
 * line into the log below; the server exposes `submitRemote` / `waitRemote` / `remoteSession`.
 *
 * A JOB IS DONE when the input it started has finished. Typed while idle, that is the turn `handleInput`
 * runs, which it awaits. Typed while busy, the message is queued INTO the running turn (it reaches the
 * model at its next round), so the job is done when that turn ends (`noteIdle`). Either way the reply is
 * every chat line written between the post and the end, which is what the operator would have read.
 *
 * In memory on purpose: a job belongs to one live process and its turn, and a session that died has no
 * turn to finish. The caller sees the connection refused and knows the session is gone.
 */
import { randomUUID } from 'node:crypto';

export interface RemoteLine { seq: number; role: string; text: string; at: string }

const LINES_KEPT = 2000;
const JOBS_KEPT = 64;
const LINE_CHARS = 20_000;

let seq = 0;
const lines: RemoteLine[] = [];

/** Every chat line, from `addMessage`. Interim notes are kept: a mentor wants to see the work, too. */
export function noteChatLine(role: string, text: string): void {
  // Clipped: a tool card can be a whole file, and two thousand of those is memory the session needs.
  const clipped = text.length > LINE_CHARS ? `${text.slice(0, LINE_CHARS)}\n… (${text.length - LINE_CHARS} more chars on the session's screen)` : text;
  lines.push({ seq: ++seq, role, text: clipped, at: new Date().toISOString() });
  if (lines.length > LINES_KEPT) lines.splice(0, lines.length - LINES_KEPT);
}

type InputFn = (text: string) => Promise<void>;
let input: InputFn | null = null;
let isBusy: () => boolean = () => false;
let sessionIdOf: () => string | null = () => null;

/** Called once by the TUI. A process that never calls it (a bare `ayin diff` page server) takes no messages. */
export function serveRemoteInput(fn: InputFn, busy: () => boolean, sessionId: () => string | null): void {
  input = fn;
  isBusy = busy;
  sessionIdOf = sessionId;
}

interface Job {
  id: string;
  text: string;
  postedAt: string;
  fromSeq: number;
  queued: boolean;
  done: boolean;
  endedAt: string | null;
  error: string | null;
  waiters: Array<() => void>;
}
const jobs = new Map<string, Job>();
let queuedJobs: Job[] = [];

function finish(job: Job, error: string | null = null): void {
  if (job.done) return;
  job.done = true;
  job.error = error;
  job.endedAt = new Date().toISOString();
  for (const w of job.waiters.splice(0)) w();
}

/** From `app.ts` wherever the session goes idle: every message queued into the turn that just ended is answered. */
export function noteIdle(): void {
  const ended = queuedJobs;
  queuedJobs = [];
  for (const job of ended) finish(job);
}

export class RemoteError extends Error {
  constructor(readonly status: number, message: string, readonly detail?: unknown) { super(message); }
}

/**
 * PROMPTS — every popup the session is waiting on (`dialog.ts#showDialog` registers each one).
 *
 * A permission question, a plan approval, a model picker: whatever would wait for a keypress waits for
 * this too. Whoever answers first wins — the operator's key or `SendPromptReply` — and the other is
 * ignored, because the dialog resolves once. Option ids are the row index; `cancel` is Esc.
 */
export interface PromptOption { id: string; label: string; key?: string; note?: string }
export interface RemotePrompt {
  id: string;
  question: string;
  subtitle?: string;
  target?: string;
  body?: string;
  options: PromptOption[];
  openedAt: string;
}
const prompts = new Map<string, { info: RemotePrompt; answer: (index: number) => void }>();

export function registerPrompt(
  p: Omit<RemotePrompt, 'id' | 'openedAt' | 'options'> & { options: Array<{ label: string; key?: string; note?: string }> },
  answer: (index: number) => void,
): () => void {
  const info: RemotePrompt = {
    ...p, id: randomUUID().slice(0, 8), openedAt: new Date().toISOString(),
    options: [...p.options.map((o, i) => ({ id: String(i), label: o.label, key: o.key, note: o.note })), { id: 'cancel', label: 'Cancel (Esc)' }],
  };
  prompts.set(info.id, { info, answer });
  // A sender waiting on its turn learns at once that the turn is waiting on IT.
  for (const job of jobs.values()) if (!job.done) for (const w of job.waiters.splice(0)) w();
  return () => { prompts.delete(info.id); };
}

export function activePrompts(): RemotePrompt[] {
  return [...prompts.values()].map((p) => p.info);
}

function promptText(p: RemotePrompt): string {
  const head = [p.question, p.subtitle, p.target, p.body].filter(Boolean).join('\n');
  return `prompt ${p.id}: ${head}\n${p.options.map((o) => `  ${o.id}  ${o.label}${o.note ? ` — ${o.note}` : ''}`).join('\n')}`;
}

/** The refusal a chat message gets while a prompt is open: what to answer, and with what. */
function promptsPending(): RemoteError {
  const open = activePrompts();
  return new RemoteError(409,
    `please answer the open prompt first, with SendPromptReply (POST /api/session/prompts/reply {sessionId, promptId, replyId}`
    + ` · ayin session reply <session> <promptId> <replyId>):\n${open.map(promptText).join('\n')}`,
    { prompts: open });
}

function checkSession(sessionId: string): void {
  const mine = sessionIdOf();
  if (!mine) throw new RemoteError(503, 'this session has no id yet — retry once it has started');
  if (!sessionId || sessionId !== mine) throw new RemoteError(409, `session id mismatch: this is ${mine}`);
}

/** GetPromptsForSession. */
export function promptsForSession(sessionId: string): RemotePrompt[] {
  checkSession(sessionId);
  return activePrompts();
}

/** SendPromptReply. */
export function replyToPrompt(sessionId: string, promptId: string, replyId: string): { promptId: string; chose: string } {
  checkSession(sessionId);
  const p = prompts.get(promptId);
  if (!p) throw new RemoteError(404, `no open prompt ${promptId}${prompts.size ? ` — open: ${[...prompts.keys()].join(', ')}` : ' — nothing is waiting'}`);
  const opt = p.info.options.find((o) => o.id === replyId || (o.key !== undefined && o.key === replyId));
  if (!opt) throw new RemoteError(400, `prompt ${promptId} has no option ${replyId}:\n${promptText(p.info)}`);
  p.answer(opt.id === 'cancel' ? -1 : Number(opt.id));
  return { promptId, chose: opt.label };
}

export interface RemoteSessionInfo {
  sessionId: string | null;
  pid: number;
  cwd: string;
  busy: boolean;
  interactive: boolean;
  lastSeq: number;
  /** The newest message posted from outside — what `ayin session wait <session>` follows when no id is given. */
  lastMessageId: string | null;
}

export function remoteSession(): RemoteSessionInfo {
  return { sessionId: sessionIdOf(), pid: process.pid, cwd: process.cwd(), busy: isBusy(), interactive: input !== null, lastSeq: seq, lastMessageId: [...jobs.keys()].pop() ?? null };
}

/**
 * Post a message as if typed. `sessionId` must name THIS session: the port of a session that exited can
 * be taken by the next one, and a message meant for one tree must not land in another.
 */
export function submitRemote(sessionId: string, text: string): Job {
  if (!input) throw new RemoteError(503, 'this process takes no messages — it is not an interactive session');
  checkSession(sessionId);
  if (!text.trim()) throw new RemoteError(400, 'text is empty');
  // A message typed at an open popup goes to the popup, not to the agent — so it is refused, naming it.
  if (prompts.size) throw promptsPending();
  const job: Job = {
    id: randomUUID(), text, postedAt: new Date().toISOString(), fromSeq: seq, queued: isBusy(),
    done: false, endedAt: null, error: null, waiters: [],
  };
  jobs.set(job.id, job);
  if (jobs.size > JOBS_KEPT) jobs.delete(jobs.keys().next().value as string);
  if (job.queued) queuedJobs.push(job);
  // `queued` was read in the same tick `handleInput` reads its own busy flag, so the two agree.
  input(text).then(
    () => { if (!job.queued) finish(job); },
    (e: unknown) => finish(job, e instanceof Error ? e.message : String(e)),
  );
  return job;
}

export interface RemoteReply {
  id: string;
  done: boolean;
  queued: boolean;
  error: string | null;
  postedAt: string;
  endedAt: string | null;
  lines: RemoteLine[];
  /** Popups the session is waiting on. Non-empty while not done: the turn waits for a SendPromptReply. */
  prompts: RemotePrompt[];
}

/** The job's state, after waiting up to `waitMs` for it to finish. Lines are everything said since the post. */
export async function waitRemote(id: string, waitMs: number): Promise<RemoteReply> {
  const job = jobs.get(id);
  if (!job) throw new RemoteError(404, `no message ${id} in this session (only the last ${JOBS_KEPT} are kept)`);
  if (!job.done && waitMs > 0 && prompts.size === 0) {
    await new Promise<void>((resolve) => {
      const wake = (): void => { clearTimeout(t); resolve(); };
      // A poll that times out leaves; the next one waits afresh. Left attached, every poll of a long turn would add one.
      const t = setTimeout(() => { job.waiters.splice(job.waiters.indexOf(wake), 1); resolve(); }, waitMs);
      job.waiters.push(wake);
    });
  }
  return {
    id: job.id, done: job.done, queued: job.queued, error: job.error, postedAt: job.postedAt, endedAt: job.endedAt,
    lines: lines.filter((l) => l.seq > job.fromSeq),
    prompts: activePrompts(),
  };
}
