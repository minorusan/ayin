import type { Tool } from '../base.js';
import { toolCallTrace, type ToolTrace } from '../runtime.js';
import { configureSlack } from '../connectors/slack/auth.js';
import { slackStatus } from '../connectors/slack/loop.js';

/** Tracing never throws into the tool. The reason is a fixed phrase: a result may name an account, never a secret. */
const rec = (f: (t: ToolTrace) => void): void => { try { f(toolCallTrace()); } catch { /* ignore */ } };
const outcome = (result: string): string => {
  rec((t) => {
    const ok = result.includes('✓');
    t.resource('ok', ok ? 1 : 0);
    if (!ok) t.set('reason', /FAILED/.test(result) ? 'verification failed' : /no token|not configured/i.test(result) ? 'no token or not configured' : 'refused');
    t.addEval({ key: 'ok', value: 0, condition: 'equal', label: 'auth not ok' });
  });
  return result;
};

/**
 * Fills ayin's Slack credential file from a pasted User OAuth Token.
 *
 * Called with no text it REPORTS instead of configuring — including the case that catches people
 * out: a bot token, which authenticates fine and then cannot search at all.
 */
export const tool: Tool = {
  name: 'slack_auth',
  icon: '🔑',
  description:
    'Set up or refresh the Slack credential from a pasted User OAuth Token (xoxp-…). Call with no '
    + 'arguments to report what is configured and whether it works.',
  parameters: [
    { name: 'text', type: 'string', description: 'Pasted token; omit to report status', required: false },
  ],
  // SLASH-ONLY, and here it is about the ARGUMENT, not the cost — same reasoning as jira_auth /
  // sentry_auth: the parameter is a credential, and a tool the model can call is a tool the model can
  // be talked into calling.
  slashOnly: true,
  slash: {
    command: 'slack-auth',
    param: 'text',
    usage: '/slack-auth <paste your Slack User OAuth Token> — store it (verified before saving); bare /slack-auth reports status',
    secret: true,
  },
  async execute(params) {
    const text = (params.text ?? '').trim();
    if (!text) return outcome(await slackStatus());
    return outcome(await configureSlack(text));
  },
};
