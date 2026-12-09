import type { Tool } from '../base.js';
import { execAsync, resolveAgainstCwd, suggestSimilarPaths } from '../lib.js';
import { existsSync } from 'node:fs';
import { toolCallTrace, toolTrace } from '../runtime.js';
import { newBranchCreations, setNewBranchUpstream } from '../git/branch.js';

// Facts the shell wrapper already put in its output text; recorded on the call node.
async function traced(command: string, run: () => Promise<string>): Promise<string> {
  const call = toolCallTrace();
  call.set('commandHead', command.replace(/\s+/g, ' ').slice(0, 80));
  call.addEval({ key: 'exitCode', value: 0, condition: 'more', label: 'command failed' });
  call.addEval({ key: 'timedOut', value: 0, condition: 'more', label: 'timed out and killed' });
  const phase = toolTrace('spawn');
  let out = '';
  try {
    out = await run();
  } catch (e) {
    call.resource('killed', 1);
    phase.release({}, 'error');
    throw e;
  }
  const exit = /\(exit code (-?\d+)\)\s*$|^Command exited with code (-?\d+)/m.exec(out);
  const timedOut = out.includes('(TIMED OUT after') ? 1 : 0;
  const exitCode = exit ? Number(exit[1] ?? exit[2]) : 0;
  call.resource('exitCode', exitCode);
  call.resource('timedOut', timedOut);
  call.resource('killed', timedOut);
  call.resource('backgrounded', out.includes('still holds this command') ? 1 : 0);
  call.resource('outputBytes', Buffer.byteLength(out));
  call.resource('truncated', out.includes('(output truncated at') ? 1 : 0);
  phase.release({ exitCode, timedOut });
  return out;
}

const CWD = process.cwd();

/**
 * A command that created a new branch gets that branch's upstream set to `<remote>/<name>` — never the
 * base it was cut from — and the result says so. See `tools/git/branch.ts`.
 */
function withUpstream(command: string, cwd: string, out: string): string {
  const created = newBranchCreations(command);
  if (!created || /\(exit code -?\d+\)\s*$|^Command exited with code /m.test(out)) return out;
  const notes = created.map((c) => setNewBranchUpstream(cwd, c));
  toolCallTrace().set('upstream', notes.join(' | ').slice(0, 300));
  return `${out}\n${notes.join('\n')}`;
}

/** Seconds a bash call may run when the model passes no timeout_seconds. */
export const BASH_DEFAULT_TIMEOUT_S = 300;

export const tool: Tool = {
    name: 'bash',
    icon: '💻',
    description: `Execute a shell command and return its output. Use for: running scripts, builds, installs, git, docker, checking system state. For LISTING a directory use list_dir, for searching use grep/find_files, for reading use read_file — they are bounded and cheaper. Pass cwd instead of \`cd X && …\`. A command is killed after ${BASH_DEFAULT_TIMEOUT_S}s unless you pass timeout_seconds (max 900) — pass it for long builds and installs, and start anything open-ended (a server, a watcher, a script that blocks) in the background yourself: \`cmd >/tmp/out.log 2>&1 &\` then read the log.`,
    parameters: [
      { name: 'command', type: 'string', description: 'The shell command to execute', required: true },
      { name: 'timeout_seconds', type: 'number', description: `Kill the command after N seconds (max 900). Default ${BASH_DEFAULT_TIMEOUT_S}.`, required: false },
      { name: 'cwd', type: 'string', description: 'Run in this directory instead of the session root — use this rather than prefixing `cd X && …`', required: false },
    ],
    async execute(params, ctx) {
      if (!params.command) return 'Error: command required';
      // The command itself is the narration: a card reading `bash 40s — npm run build` is a tool
      // working, where `bash 40s` alone is a tool that might have hung. See `runs.ts`.
      ctx?.onStatus(params.command.replace(/\s+/g, ' ').slice(0, 80));
      // A model-settable budget with a ceiling, and a default when it sets none. 120 s kills a Unity
      // compile or a cold npm install; NO default let one runaway call take a whole run — measured on a
      // benchmark task: a `while True` whose index never moved ran 29 of the attempt's 30 minutes, after
      // the model had already found every answer. A kill comes back as a result marked PARTIAL (see
      // execAsync), which the model can act on; a hang cannot be acted on at all.
      const secs = Number(params.timeout_seconds);
      const timeoutMs = (Number.isFinite(secs) && secs > 0 ? Math.min(secs, 900) : BASH_DEFAULT_TIMEOUT_S) * 1000;
      /**
       * A DIRECTORY PARAMETER, because every call is a fresh shell.
       *
       * `cd X && …` was the single most common shape in the transcripts — 126 of one project's 826 shell
       * calls, and 1129 of another agent's 2569 — and a bare `cd X` is worse than useless: the shell exits,
       * nothing persists, and the model spends a whole round learning nothing. Measured, not assumed.
       *
       * A missing directory is REFUSED rather than silently falling back to the session root: running a
       * build in the wrong tree looks like success and is the harder failure to notice.
       */
      const dir = String(params.cwd ?? '').trim();
      if (dir) {
        const resolved = resolveAgainstCwd(dir);
        if (!existsSync(resolved)) {
          const t = toolCallTrace();
          t.resource('refused', 1);
          t.set('reason', 'cwdNotFound');
          t.addEval({ key: 'refused', value: 0, condition: 'more', label: 'cwd not found' });
          return `Error: cwd not found: ${dir}.${suggestSimilarPaths(dir)}`;
        }
        return withUpstream(params.command, resolved, await traced(params.command, () => execAsync(params.command, { cwd: resolved, timeoutMs, signal: ctx?.signal })));
      }
      return withUpstream(params.command, CWD, await traced(params.command, () => execAsync(params.command, { cwd: CWD, timeoutMs, signal: ctx?.signal })));
    },
  };
