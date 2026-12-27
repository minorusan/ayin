import type { Tool } from '../base.js';
import { runSubagent } from '../../subagents.js';
import { notePhaseWorked } from '../../plan/progress.js';
import { toolCallTrace, toolTrace } from '../runtime.js';

/**
 * Hand a WHOLE stage of the work to a fresh agent.
 *
 * The description is written for the model that has to choose between this and doing the work itself,
 * so it names the ONE distinction that matters: a subagent is for a task with a boundary and a result,
 * not for a step. "Research the alarm API and write the client" is a subagent; "create pyproject.toml"
 * is a step the caller should just take.
 *
 * Withheld entirely at depth ≥ 1 — see `subagents.ts`. A subagent never sees this tool, so the
 * arbitration level stays one level deep.
 */
export const tool: Tool = {
  name: 'subagent',
  icon: '🤖',
  description:
    'Hand one whole task to a fresh agent that has its own context, its own tools and its own budget, '
    + 'and report back what it did. Use it for a STAGE of the work — "research the public alarm API and '
    + 'write a client for it", "build the web server and its template", "write the tests and make them '
    + 'pass" — never for a single file or a single command, which you should simply do yourself. When a '
    + 'plan file exists for the stage, pass its path as `plan` and the subagent will read and follow it. '
    + 'The subagent cannot spawn subagents of its own, so give it everything it needs in one task.',
  parameters: [
    {
      name: 'task',
      type: 'string',
      description: 'The whole task, stated so someone who has not read this conversation could do it: what to build, where, and what "done" means',
      required: true,
    },
    {
      name: 'plan',
      type: 'string',
      description: 'Path to a plan file the subagent must read and follow — the phase file plan mode wrote for this stage',
      required: false,
    },
    {
      name: 'cwd',
      type: 'string',
      description: 'Directory to run in. Defaults to the current one',
      required: false,
    },
  ],
  async execute(params, ctx) {
    const task = String(params.task ?? '').trim();
    if (!task) {
      try { const t = toolCallTrace(); t.resource('refused', 1); t.set('reason', 'task required'); } catch { /* */ }
      return 'Error: task required';
    }

    // NARRATION, because a stage of the work is minutes long and a silent one looks hung — and the
    // child's own progress turned out to be exactly what to narrate. It was already being printed to
    // stdout and thrown away until the run finished; `onStatus` forwards it line by line instead, so
    // the card shows what the child is doing while it does it rather than 5m30s of nothing.
    ctx?.onStatus('delegating…');
    const phase = toolTrace('subagentProcess', { attrs: { hasPlan: Boolean(params.plan) } });
    // Before the child starts: a confirm result older than this belongs to an earlier attempt.
    const dispatchedAt = Date.now();
    let result: Awaited<ReturnType<typeof runSubagent>>;
    try {
      result = await runSubagent(task, {
        cwd: params.cwd ? String(params.cwd) : undefined,
        plan: params.plan ? String(params.plan) : undefined,
        signal: ctx?.signal,
        onStatus: ctx?.onStatus,
      });
      phase.release({ toolCalls: result.toolCalls, ms: result.ms }, result.ok ? 'ok' : 'error');
    } catch (e) {
      phase.release({}, ctx?.signal?.aborted ? 'canceled' : 'error');
      throw e;
    }
    try {
      const t = toolCallTrace();
      t.set('hasPlan', Boolean(params.plan));
      t.resource('taskChars', task.length);
      t.resource('toolCalls', result.toolCalls);
      t.resource('ok', result.ok ? 1 : 0);
      t.resource('reportChars', result.report?.length ?? 0);
      t.resource('childMs', result.ms);
      t.addEval({ key: 'ok', value: 0, condition: 'equal', label: 'subagent failed' });
      // A "successful" child with zero tool calls described the work rather than doing it.
      t.addEval({ key: 'toolCalls', value: 0, condition: 'equal', label: 'child made no tool calls' });
    } catch { /* tracing never throws into the tool */ }
    ctx?.onStatus(result.ok ? `done — ${result.toolCalls} tool call(s)` : 'failed');

    // THE STATS LINE IS NOT DECORATION. A subagent that reports success having made zero tool calls did
    // not do the work — it described it — and that is the one failure the parent cannot see from the
    // report alone, because a report of work never done reads exactly like a report of work done.
    const secs = Math.round(result.ms / 1000);
    const head = `subagent ${result.ok ? 'finished' : 'FAILED'} — ${result.toolCalls} tool call(s), ${secs}s`;
    const warn = result.ok && result.toolCalls === 0
      ? '\n\nWARNING: it made NO tool calls, so it changed nothing. Treat its report as a proposal, not as work done, and verify before moving on.'
      : '';

    // The model never answered, so there is no work to check and nothing for a better-worded task to fix.
    // Without the reason the parent read "0 tool calls" and sent the same task three times.
    if (result.modelError) {
      return `${head}\n\nIts model could not be reached: ${result.modelError}\nThe task was not the cause. Do not send it again; tell the user this reason.`;
    }

    /**
     * THE PHASE BOUNDARY, AND THE ONLY ONE THERE IS.
     *
     * ayin's phases are worked by the MODEL calling this tool, so there is no harness loop around
     * them to hang a check on — the return of this call is where a phase ends. `notePhaseWorked`
     * reads what ayin recorded at the child's finish() and, when it passed, re-drafts the next phase; the result
     * is appended HERE rather than only logged, because this string is what the arbiter reads before
     * deciding what to do next. Empty for any subagent that was not handed a tracked phase, which is
     * every subagent spawned outside plan mode.
     */
    const checked = await notePhaseWorked(result.plan, dispatchedAt, ctx?.signal, result.report);
    return `${head}\n\n${result.report || '(it said nothing)'}${warn}${checked ? `\n\n${checked}` : ''}`;
  },
};
