/**
 * The reviewer: Claude Code, headless, able to read this repository and nothing else.
 *
 * `--restricted` with three read tools: no shell, no writes, no web, and file access held to the
 * repository. It also ignores the operator's own settings, so a permission they gave their interactive
 * sessions is not inherited. `--strict-mcp-config` keeps connectors out (see specs.ts for what they cost).
 */

import { spawn } from 'node:child_process';
import { SECRET_FILES } from './scope.js';

export type Severity = 'must_fix' | 'should_fix' | 'note';
export interface Finding { severity: Severity; file: string; line: number; title: string; failure: string; fix: string }
export interface Requirement { what: string; state: 'done' | 'partly' | 'missing'; evidence: string }
export interface Review { wanted: string; summary: string; requirements: Requirement[]; findings: Finding[]; questions: string[] }
export interface ReviewRun { review: Review; ms: number; usd: number; model: string }

const text = { type: 'string' };
const list = (properties: Record<string, unknown>): unknown => ({
  type: 'array', items: { type: 'object', additionalProperties: false, properties, required: Object.keys(properties) },
});
const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['wanted', 'summary', 'requirements', 'findings', 'questions'],
  properties: {
    wanted: { ...text, description: 'What this change is meant to achieve, in two sentences at most.' },
    summary: { ...text, description: 'The verdict in plain words, three sentences at most.' },
    requirements: list({ what: text, state: { enum: ['done', 'partly', 'missing'] }, evidence: text }),
    findings: list({ severity: { enum: ['must_fix', 'should_fix', 'note'] }, file: text, line: { type: 'integer' }, title: text, failure: text, fix: text }),
    questions: { type: 'array', items: text },
  },
};

/** What Claude is doing right now, from one stream event. */
function progress(event: Record<string, any>, root: string): string {
  const uses = (event.message?.content ?? []).filter((c: any) => c.type === 'tool_use');
  const u = uses[uses.length - 1];
  if (!u) return '';
  const at = String(u.input?.file_path ?? u.input?.pattern ?? '').replace(`${root}/`, '');
  if (u.name === 'Read') return `Claude is reading ${at}`;
  if (u.name === 'Grep' || u.name === 'Glob') return `Claude is searching for ${at.slice(0, 60)}`;
  return u.name === 'StructuredOutput' ? 'Claude is writing the review' : '';
}

export function askClaude(prompt: string, o: { root: string; model: string; signal: AbortSignal; onStatus: (s: string) => void }): Promise<ReviewRun> {
  return new Promise((resolve, reject) => {
    // An ayin started from inside Claude Code must not hand its child that session's identity.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'CLAUDECODE' && !k.startsWith('CLAUDE_CODE_SESSION')));
    const child = spawn('claude', [
      '-p', '--restricted', '--strict-mcp-config', '--permission-mode', 'dontAsk',
      '--model', o.model, '--tools', 'Read,Grep,Glob', '--disallowedTools', SECRET_FILES.map((g) => `Read(**/${g})`).join(','),
      '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--json-schema', JSON.stringify(SCHEMA),
    ], { cwd: o.root, env, stdio: ['pipe', 'pipe', 'pipe'] });

    let pending = '';
    let err = '';
    let model = o.model;
    let result: Record<string, any> | null = null;
    const take = (line: string): void => {
      let event: Record<string, any>;
      try { event = JSON.parse(line); } catch { return; } // a plain-text notice between events
      if (event.type === 'system' && event.model) model = event.model;
      else if (event.type === 'result') result = event;
      else if (event.type === 'assistant') { const s = progress(event, o.root); if (s) o.onStatus(s); }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      const parts = (pending + d).split('\n');
      pending = parts.pop() ?? '';
      parts.forEach(take);
    });
    child.stderr.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-2000); });
    child.stdin.on('error', () => { /* it exited before reading; 'close' says why */ });
    child.stdin.end(prompt);

    const stop = (): void => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    };
    if (o.signal.aborted) stop(); else o.signal.addEventListener('abort', stop, { once: true });

    child.on('error', (e: NodeJS.ErrnoException) => reject(new Error(e.code === 'ENOENT'
      ? 'the `claude` command is not installed here. Install Claude Code and log in once, then try again.' : e.message)));
    child.on('close', (code) => {
      o.signal.removeEventListener('abort', stop);
      if (pending) take(pending);
      if (o.signal.aborted) return reject(new Error('stopped'));
      const review = result?.structured_output as Review | undefined;
      if (!result || result.is_error || !review) {
        const said = String(result?.result ?? '').trim() || err.trim() || `it exited with code ${code} and no review`;
        return reject(new Error(`Claude did not finish the review: ${said.slice(0, 600)}`));
      }
      resolve({ review, ms: Number(result.duration_ms ?? 0), usd: Number(result.total_cost_usd ?? 0), model });
    });
  });
}
