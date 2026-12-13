import type { Tool } from '../base.js';

/**
 * `start_task` — the model's door from CHAT into TASK (see `modes.ts#inTask`).
 *
 * In the TUI a turn is a conversation until this is called: a plain reply ends it and nothing holds
 * it. Calling this says "the operator wants real multi-step work done, and I will verify it and report
 * with finish()". The agent loop switches the turn's mode when it sees the call (`agent/dispatch.ts`);
 * this tool only validates and echoes, because tools may not import the turn's state.
 */
export const tool: Tool = {
  name: 'start_task',
  icon: '▶️',
  description:
    'Switch this turn from conversation to a TASK. Call it before starting work the operator wants done '
    + 'and verified end to end — building or changing a project, a fix across files, a multi-step job. '
    + 'Do NOT call it to answer a question, look something up, or make a small edit you can do and report '
    + 'in one reply: those stay conversation. After it, the turn ends only when you call finish(summary).',
  parameters: [
    {
      name: 'goal',
      type: 'string',
      description: 'The task in one sentence: what will be true when it is done.',
      required: true,
    },
  ],
  async execute(params) {
    const goal = String(params.goal ?? '').trim();
    if (!goal) return 'Error: goal required — say in one sentence what will be true when the task is done.';
    return `Task started: ${goal}\nThis turn now ends only when you call finish(summary). Work it, verify it, then finish.`;
  },
};
