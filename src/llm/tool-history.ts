/**
 * Tool calls and their results, sent in the roles a tool-trained model expects.
 *
 * The loop keeps history as TEXT — the call as `<function=…>` in an assistant message, its result as a
 * `user` message wrapped in `<tool_response>` — because one text loop serves every transport. On a
 * runtime that takes tool schemas that text is the wrong shape: the template renders the schemas in
 * the model's trained format while every example in history shows a call as prose and a result as
 * something the USER said. Probed on a live endpoint with the same exchange both ways: a result sent
 * as `role: "tool"` after a structured call was read as the answer (and cost 315 prompt tokens against
 * 340 as text); the same result with no call before it was ignored and the tool was called again.
 *
 * So this runs at the door, once, for a request that declares tools. The window is untouched — what is
 * compressed, deduped and evicted is still text — and a text-contract provider never sees any of it.
 *
 * ONLY A PROVEN PAIR IS CONVERTED: an assistant turn on which the loop recorded a call to a declared
 * tool, and the result the loop recorded for it within the next few messages (a harness note can land
 * between the two; the result is moved up beside its call). Everything else goes through as it was —
 * a harness note written as a tool response, a result whose call was evicted. A `tool` message with
 * no call before it is rejected by one API and ignored by another, so what cannot be proven stays the
 * text that was sent before. A call whose result is gone is not sent at all.
 */

import { createHash } from 'node:crypto';
import type { LlmMessage } from './types.js';
import type { ToolSchema } from './provider.js';

const OPEN = '<tool_response>';
const CLOSE = '</tool_response>';

function unwrap(content: string): string {
  let body = content.slice(OPEN.length);
  const end = body.lastIndexOf(CLOSE);
  if (end !== -1 && body.slice(end + CLOSE.length).trim() === '') body = body.slice(0, end);
  return body.replace(/^\n/, '').replace(/\n$/, '');
}

/** The text form is untyped; the schema says which strings were numbers and booleans. */
function typed(params: Record<string, string>, schema: ToolSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    const type = schema.parameters.find((p) => p.name === k)?.type;
    const s = String(v).trim();
    if (type === 'number' && s !== '' && Number.isFinite(Number(s))) out[k] = Number(s);
    else if (type === 'boolean' && (s === 'true' || s === 'false')) out[k] = s === 'true';
    else out[k] = v;
  }
  return out;
}

/**
 * A REPLY THAT LEAKED CONTROL TOKENS IS NOT SHOWN TO THE MODEL AGAIN. It copies them: one mangled call kept as
 * prose ("… to=list_dir> <parameter …> <|eom|><|start|>assistant …") made the server refuse the next reply and
 * its retry, and the session was over. The words before the wreck stay. Quoted in backticks they are a topic.
 */
const LEAKED = /(?<!`)<\|(?:start|eom|eot|im_start|im_end)\|>/;
const WRECK = /\s*(?:\bto=[\w.]+\s*>|<parameter[ =]|<function[ =]|<atem:|<\|(?:start|eom|eot|im_start|im_end)\|>)[\s\S]*$/;
const withoutLeak = (m: LlmMessage): string =>
  (m.role === 'assistant' && LEAKED.test(m.content) ? m.content.replace(WRECK, '') || '…' : m.content);

/** How far past a call its result may sit. One harness note can be pushed between them. */
const RESULT_WITHIN = 3;

export function structureToolHistory(messages: LlmMessage[], tools: ToolSchema[] | undefined): LlmMessage[] {
  if (!messages.some((m) => m.toolCall || (m.role === 'assistant' && LEAKED.test(m.content)))) return messages;
  const byName = new Map((tools ?? []).map((t) => [t.name, t]));
  // An id is a hash of the call plus how many times that exact call came before it: unique within
  // the request, and the same bytes on every round, so the server's prefix cache still matches.
  const seen = new Map<string, number>();
  const moved = new Set<number>();
  const out: LlmMessage[] = [];
  const plain = (m: LlmMessage): LlmMessage => ({ role: m.role, content: withoutLeak(m) });
  for (let i = 0; i < messages.length; i++) {
    if (moved.has(i)) continue;
    const m = messages[i];
    const call = m.role === 'assistant' ? m.toolCall : undefined;
    if (!call) { out.push(plain(m)); continue; }
    const schema = byName.get(call.name);
    let at = -1;
    for (let j = i + 1; j < messages.length && j <= i + RESULT_WITHIN; j++) {
      if (messages[j].role === 'assistant') break;
      if (messages[j].toolResult?.name === call.name && messages[j].content.startsWith(OPEN)) { at = j; break; }
    }
    if (!schema || at === -1) {
      // Not provable as a pair. The prose, if any, still goes; an empty turn is nothing to send.
      if (m.content.trim()) out.push(plain(m));
      continue;
    }
    const args = typed(call.params, schema);
    const key = createHash('sha1').update(`${call.name}
${JSON.stringify(args)}`).digest('hex').slice(0, 16);
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    const id = `call_${key}${nth ? `_${nth}` : ''}`;
    const result = messages[at];
    let body = unwrap(result.content);
    // The text form names its call on the result; a paired result needs no label.
    const head = result.toolResult?.head ?? '';
    if (head && body.startsWith(head)) body = body.slice(head.length);
    out.push({ role: 'assistant', content: m.content.trim(), toolCalls: [{ id, name: call.name, arguments: args }] });
    out.push({ role: 'tool', content: body, toolCallId: id, toolName: call.name });
    moved.add(at);
  }
  return out;
}

/** The shape Ollama's `/api/chat` takes — and what a gateway in front of it forwards. */
export function toOllamaMessage(m: LlmMessage): Record<string, unknown> {
  if (m.toolCalls?.length) {
    return {
      role: 'assistant',
      content: m.content,
      tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.arguments } })),
    };
  }
  if (m.role === 'tool') return { role: 'tool', content: m.content, ...(m.toolName ? { tool_name: m.toolName } : {}) };
  return { role: m.role, content: m.content };
}

/** The OpenAI chat-completions shape, for an endpoint that speaks it. */
export function toOpenAiMessage(m: LlmMessage): Record<string, unknown> {
  if (m.toolCalls?.length) {
    return {
      role: 'assistant',
      content: m.content || null,
      tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })),
    };
  }
  if (m.role === 'tool' && m.toolCallId) return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
  return { role: m.role === 'tool' ? 'user' : m.role, content: m.content };
}

export function toOpenAiTools(tools: ToolSchema[]): unknown[] {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: {
        type: 'object',
        properties: Object.fromEntries(t.parameters.map((p) => [p.name, {
          type: p.type === 'number' ? 'number' : p.type === 'boolean' ? 'boolean' : 'string',
          description: p.description,
        }])),
        required: t.parameters.filter((p) => p.required).map((p) => p.name),
      },
    },
  }));
}
