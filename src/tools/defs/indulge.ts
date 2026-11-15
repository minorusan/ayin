/**
 * `indulge` — "indulge on <topic>" from a chat: plan the corpus, then start it as a detached job.
 *
 * A THIN DOOR onto `ayin indulge --about`, not a second implementation. The planner, the job store and
 * the resume-on-boot all live in `indulge/` and are reached here only as a child process — `tools/`
 * imports nothing outside `tools/` (the gate enforces it), and a CLI child is also exactly the boundary
 * a long build needs: the job it detaches belongs to no session, so quitting the TUI costs nothing.
 *
 * The tool call itself is short — one planning call to the model — and returns the plan. The build
 * is hours on the shared card; this never waits for it.
 */

import { spawn } from 'node:child_process';
import type { RunContext, Tool } from '../base.js';

/** Run `ayin indulge <argv>` and collect its output, narrating each line. */
function indulgeCli(argv: string[], ctx?: RunContext): Promise<{ code: number; text: string }> {
  return new Promise((res) => {
    const child = spawn(process.execPath, [process.argv[1], 'indulge', ...argv], {
      cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], env: process.env,
    });
    let text = '';
    let partial = '';
    const take = (chunk: Buffer): void => {
      const s = chunk.toString('utf-8');
      text += s;
      partial += s;
      const lines = partial.split('\n');
      partial = lines.pop() ?? '';
      for (const l of lines) if (/^\s{2}\S/.test(l)) ctx?.onStatus(l.trim());
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    ctx?.signal.addEventListener('abort', () => child.kill('SIGINT'), { once: true });
    child.on('error', (e) => res({ code: 1, text: `${text}\n${e.message}` }));
    child.on('close', (code) => res({ code: code ?? 1, text }));
  });
}

export const tool: Tool = {
  name: 'indulge',
  icon: '🌙',
  description:
    'Build a knowledge corpus (RAG) about a TOPIC in this repo, as a long-running background job. '
    + 'You give the topic (and the branch it lives on, if any); it works out the domains and focus angles itself, '
    + 'checks each against the real file tree, then starts a detached build that survives restarts. '
    + 'action=plan returns the plan without building (use it when the operator wants to review first, or the GPU is busy). '
    + 'action=start plans and starts (or starts a saved plan_id). action=jobs lists running/finished builds. '
    + 'The build takes hours; never wait for it — report the job id and how to check it.',
  parameters: [
    { name: 'action', type: 'string', description: 'plan | start | jobs | stop. Default start.', required: false },
    { name: 'topic', type: 'string', description: 'What the corpus should be about, in the operator\'s words', required: false },
    { name: 'branch', type: 'string', description: 'Branch the topic lives on, e.g. feature/x/main — fetched and diffed against its nearest base', required: false },
    { name: 'base', type: 'string', description: 'Override the base branch the diff is taken against', required: false },
    { name: 'plan_id', type: 'string', description: 'A plan id from an earlier action=plan, to start it unchanged (or the job id for action=stop)', required: false },
  ],
  async execute(params, ctx) {
    const action = String(params.action ?? 'start').trim().toLowerCase() || 'start';
    const topic = String(params.topic ?? '').trim();
    const planId = String(params.plan_id ?? '').trim();
    let argv: string[];
    switch (action) {
      case 'jobs': argv = ['--jobs']; break;
      case 'stop':
        if (!planId) return 'Error: plan_id (the job id) required for action=stop';
        argv = ['--stop', planId]; break;
      case 'plan': case 'start': {
        if (!topic && !planId) return 'Error: topic required (or plan_id to start a saved plan)';
        argv = planId ? ['--plan', planId] : ['--about', topic];
        if (!planId && params.branch?.trim()) argv.push('--branch', params.branch.trim());
        if (!planId && params.base?.trim()) argv.push('--base', params.base.trim());
        argv.push(action === 'plan' ? '--plan-only' : '--detach');
        break;
      }
      default: return `Error: unknown action "${action}" — plan, start, jobs or stop`;
    }
    const r = await indulgeCli(argv, ctx);
    const body = r.text.trim() || '(no output)';
    return r.code === 0 ? body : `Error (exit ${r.code}):\n${body}`;
  },
};
