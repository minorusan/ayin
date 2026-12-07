#!/usr/bin/env node
/**
 * check-parser — the tool-call shapes models ACTUALLY emit, not the one they were told to.
 *
 * `npm run check:parser` (needs a build first). No LLM, no network.
 *
 * WHY IT EXISTS. On 2026-08-18 the first request of a fresh session on the nuk ended with this printed
 * into the chat as prose, having done nothing:
 *
 *     I'll search for the family dashboard project…
 *     <function>bash>
 *     <parameter=command>
 *     find /home/… -type d -name "*family*"
 *     </parameter>
 *     </function>
 *
 * The model dropped the `=` from `<function=bash>`. The scanner looks for the literal string
 * `<function=`, matched nothing, and the round was recorded `"why": "no tool call and no final marker"`.
 * Eleven calls earlier in that same session parsed perfectly — the drift arrives mid-conversation, so no
 * amount of prompt wording prevents it and only the parser can.
 *
 * (Paths redacted — this repo is public. Everything else is byte-for-byte the session record.)
 *
 * Counted before fixing, across 505 session files: 274 canonical openers and three mangled families,
 * each of which is a case below. Every string here is verbatim from a real session record.
 *
 * RECOGNISE GENEROUSLY, VERIFY STRICTLY. The last two cases are the ones that matter most: prose that
 * merely contains a tag must never become an executable call, and a name that does not look like a tool
 * name is not one. A parser that guesses runs `bash` on a sentence.
 */

const DIST = new URL('../dist/', import.meta.url).pathname;
const { GlmDialect } = await import(`${DIST}llm/dialects/glm.js`);
const { QwenDialect } = await import(`${DIST}llm/dialects/qwen.js`);
const { GemmaDialect } = await import(`${DIST}llm/dialects/gemma.js`).catch(() => ({ GemmaDialect: null }));

let failures = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) failures++; };

/** Verbatim from session bdf1463c, round 12 — the reply that started all of this. */
const SESSION_BDF1463C = "I'll search for the family dashboard project with missile alarm map, walled display, and Tapo connection.\n\n<function>bash>\n<parameter=command>\nfind /home/you -type d -name \"*family*\" 2>/dev/null\n</parameter>\n</function>";

const CALLS = [
  ['canonical <function=name>', '<function=bash>\n<parameter=command>\nls\n</parameter>\n</function>', 'bash', { command: 'ls' }],
  ['the = became > (session bdf1463c)', SESSION_BDF1463C, 'bash', { command: 'find /home/you -type d -name "*family*" 2>/dev/null' }],
  ['the = became > with bare child tags', '<function>read_file>\n<path>/tmp/x.cs</path>\n</function>', 'read_file', { path: '/tmp/x.cs' }],
  ['the = became /', '<function/read_file>\n<parameter=path>\n/tmp/x.cs\n</parameter>\n</function>', 'read_file', { path: '/tmp/x.cs' }],
  ['a closed empty tag, parameters after it', '<function>explore</function>\n<question>popup rules</question>', 'explore', { question: 'popup rules' }],
];

const NOT_CALLS = [
  ['prose containing an opener but never closing', 'the <function>bash> idea is bad and there is no closing tag here'],
  ['a name that is not a tool name shape', '<function>B</function>\n<x>1</x>'],
  ['a tag in prose with words around it inside the block', '<function>bash>\nI think we should run something here\n</function>'],
];

for (const D of [GlmDialect, QwenDialect, GemmaDialect].filter(Boolean)) {
  const d = new D();
  console.log(`\n${d.id}: every shape a model has actually emitted`);
  for (const [label, text, name, params] of CALLS) {
    const r = d.parse(text);
    const got = r.toolCalls[0];
    ok(r.toolCalls.length === 1 && got.name === name && JSON.stringify(got.params) === JSON.stringify(params),
      `${label} → ${name}(${Object.keys(params).join(',')})${got ? '' : ' — GOT NOTHING'}`);
  }
  console.log(`${d.id}: and nothing a model merely wrote about`);
  for (const [label, text] of NOT_CALLS) {
    ok(d.parse(text).toolCalls.length === 0, label);
  }
  // The prose half of a repaired reply must survive: the operator still reads what the model said.
  const r = d.parse(SESSION_BDF1463C);
  ok(r.text.startsWith("I'll search for the family dashboard"), `${d.id}: the sentence before the call is still shown to the operator`);
}


/**
 * THE ONE THAT CAUGHT A REGRESSION IN THIS VERY FIX.
 *
 * The first attempt at recognising mangled openers REWROTE the reply before scanning it. A write_file
 * whose content documents the mangled shape — ayin's own docs and this gate both do — then had its
 * content rewritten too: the documented example became a second, real tool call and the write lost its
 * body. Recognition must never mutate what the model wrote.
 */
console.log('\na documented call inside a parameter value is text, not a call');
{
  const { parseResponseAll } = await import(`${DIST}parser.js`);
  const documented = '<function>read_file>\n<parameter=path>\n/tmp/x.cs\n</parameter>\n</function>';
  const reply = '<function=write_file>\n<parameter=path>\n/tmp/doc.md\n</parameter>\n<parameter=content>\n'
    + documented + '\n</parameter>\n</function>';
  const r = parseResponseAll(reply);
  ok(r.toolCalls.length === 1, `exactly one call, not one per documented example (got ${r.toolCalls.length})`);
  ok(r.toolCalls[0]?.name === 'write_file', 'and it is the call the model actually made');
  ok(!r.toolCalls.some((c) => c.name === 'read_file'), 'the example in the content did NOT become a call');
  const content = r.toolCalls[0]?.params?.content ?? '';
  ok(content.startsWith('<function>read_file>'),
    'and the value reaches the tool with its mangled text intact — never normalised on the way through');
}


/**
 * THE CAUSE, not the symptom. In native mode the runtime parses a structured call and this loop used to
 * write it back into the conversation window as ayin XML — so a model that never emitted a tag read its
 * own turns written in one, eleven times, and then imitated it badly. Everything above is the backstop
 * for when a model emits text anyway; this is the assertion that stops ayin TEACHING it to.
 */
console.log("\nnative mode does not write tool-call syntax into the transcript");
{
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath: f2p } = await import("node:url");
  const { readdirSync: rd } = await import("node:fs");
  const agentDir = f2p(new URL("../src/agent/", import.meta.url));
  const agent = [f2p(new URL("../src/agent.ts", import.meta.url)), ...((await import("node:fs")).existsSync(agentDir) ? rd(agentDir) : []).filter((f) => f.endsWith(".ts")).sort().map((f) => agentDir + f)]
    .map((p) => readFileSync(p, "utf-8")).join("\n");
  ok(/const nativeMode = toolMode\(\) === .native.;/.test(agent), "the loop asks which mode it is in");
  // The assistant turn must carry ONLY what the model said. Two shapes were tried in one evening and
  // both were imitated back: ayin XML (<function>bash>) and a neutral [called read_file(...)] line,
  // the latter copied verbatim including its truncation. Anything describing a call is a worked example.
  // …and the call itself rides as DATA on that turn, sent structured at the door (llm/tool-history.ts):
  // the model's trained shape, so there is still no text in its own voice describing a call.
  ok(/pushToWindow\(.assistant., textPrefix \?\? ..\);\s*\n\s*conversationWindow\[conversationWindow\.length - 1\]\.toolCall = /.test(agent),
    "and in native mode the assistant turn holds only the model's own prose — the call is recorded as data, never text");
  ok(!/nativeMode[\s\S]{0,120}\[called /.test(agent), "no call description in the assistant turn, in any shape");
  ok(/const resultHead = nativeMode/.test(agent), "the RESULT names the call instead — user-role text is read, not imitated");
  ok(/const callXml = renderToolCall\(\{ name, params \}\)/.test(agent), "while prompt mode still sees its own transcript verbatim");
}

// ── tool calls and results go out in their own roles (llm/tool-history.ts) ──────────────────────
{
  console.log('\ntool history at the door');
  const { structureToolHistory, toOllamaMessage } = await import(`${DIST}llm/tool-history.js`);
  const tools = [
    { name: 'read_file', description: '', parameters: [{ name: 'path', type: 'string', description: '' }, { name: 'limit', type: 'number', description: '' }] },
  ];
  const call = (params) => ({ role: 'assistant', content: '', toolCall: { name: 'read_file', params } });
  const res = (body) => ({ role: 'user', content: `<tool_response>\nread_file(a.ts) →\n${body}\n</tool_response>`, toolResult: { name: 'read_file', head: 'read_file(a.ts) →\n' } });
  const sys = { role: 'system', content: 's' };
  const ask = { role: 'user', content: 'q' };

  const a = structureToolHistory([sys, ask, call({ path: 'a.ts', limit: '10' }), res('line 1')], tools);
  ok(a.length === 4 && a[2].toolCalls?.[0].name === 'read_file' && a[3].role === 'tool',
    'a recorded call and its result become an assistant tool call and a tool-role result');
  ok(a[2].toolCalls[0].arguments.limit === 10 && a[2].toolCalls[0].arguments.path === 'a.ts',
    'arguments are typed from the schema — the text form had made the number a string');
  ok(a[3].content === 'line 1' && a[3].toolCallId === a[2].toolCalls[0].id,
    'the result carries its call id and only the output — the text label is gone');

  const note = { role: 'user', content: 'a harness note' };
  const b = structureToolHistory([sys, ask, call({ path: 'a.ts' }), note, res('x')], tools);
  ok(b[2].toolCalls && b[3].role === 'tool' && b[4].content === 'a harness note',
    'a note pushed between a call and its result does not break the pair — the result moves up beside its call');

  const orphan = structureToolHistory([sys, ask, res('x'), call({ path: 'b.ts' })], tools);
  ok(orphan.length === 3 && orphan[2].role === 'user' && orphan[2].content.includes('read_file(a.ts) →'),
    'a result whose call was evicted stays user text with its label, and a call with no result is not sent');

  const pairTwice = () => structureToolHistory([sys, ask, call({ path: 'a.ts' }), res('x'), call({ path: 'a.ts' }), res('x')], tools);
  const twice = pairTwice();
  ok(twice[2].toolCalls[0].id !== twice[4].toolCalls[0].id, 'the same call made twice gets two distinct ids');
  ok(pairTwice()[2].toolCalls[0].id === twice[2].toolCalls[0].id, 'ids are the same bytes on every round — the prefix cache still matches');

  const none = structureToolHistory([sys, ask, call({ path: 'a.ts' }), res('x')], undefined);
  ok(none.every((m) => !m.toolCalls && m.role !== 'tool') && none.length === 3,
    'with no tools declared nothing is structured: the result stays text and the empty call turn is dropped');
  const undeclared = structureToolHistory([sys, ask, { role: 'assistant', content: 'thinking', toolCall: { name: 'gone', params: {} } }, res('x')], tools);
  ok(undeclared[2].content === 'thinking' && !undeclared[2].toolCalls, 'a call to a tool that is not declared keeps only its prose');
  const text = [sys, ask, { role: 'assistant', content: 'hi' }];
  ok(structureToolHistory(text, tools) === text, 'a history with no recorded calls is returned untouched');

  const o = a.map(toOllamaMessage);
  ok(o[2].tool_calls[0].function.arguments.limit === 10 && o[3].role === 'tool' && o[3].tool_name === 'read_file' && !('toolCallId' in o[3]),
    "the runtime shape carries tool_calls and tool_name, and none of ayin's own field names");
}

// ── the OpenAI-compatible shape, for the route that can require a call ──────────────────────────
{
  const { structureToolHistory, toOpenAiMessage, toOpenAiTools } = await import(`${DIST}llm/tool-history.js`);
  const tools = [{ name: 'read_file', description: 'Read', parameters: [{ name: 'path', type: 'string', description: 'p', required: true }, { name: 'limit', type: 'number', description: 'n', required: false }] }];
  const wire = structureToolHistory([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: '', toolCall: { name: 'read_file', params: { path: 'a.ts', limit: '5' } } },
    { role: 'user', content: '<tool_response>\nx\n</tool_response>', toolResult: { name: 'read_file', head: '' } },
  ], tools).map(toOpenAiMessage);
  ok(wire[1].content === null && wire[1].tool_calls[0].type === 'function' && wire[1].tool_calls[0].function.arguments === '{"path":"a.ts","limit":5}',
    'an assistant call goes out with null content and its arguments as a JSON string', JSON.stringify(wire[1]));
  ok(wire[2].role === 'tool' && wire[2].tool_call_id === wire[1].tool_calls[0].id && wire[2].content === 'x',
    'and its result answers that call id in the tool role');
  ok(toOpenAiMessage({ role: 'tool', content: 'orphan' }).role === 'user',
    'a tool message with no call id is never sent as one — that request would be rejected');
  const t = toOpenAiTools(tools)[0];
  ok(t.type === 'function' && t.function.parameters.required.join() === 'path' && t.function.parameters.properties.limit.type === 'number',
    'schemas carry JSON-schema types and only the required names');
  const { readFileSync } = await import('node:fs');
  const conn = readFileSync(new URL('../src/connection.ts', import.meta.url), 'utf-8');
  const res = readFileSync(new URL('../src/llm/providers/resource.ts', import.meta.url), 'utf-8');
  ok(/tool_choice: 'required'/.test(conn) && /if \(res\.status === 404\) \{\s*\n\s*chatCompletionsAbsent = true;/.test(conn),
    'a required call is stated to the endpoint, and an endpoint without the route is asked once');
  ok(/AbortError[\s\S]{0,80}throw err;/.test(res) && /required_tool_call_failed/.test(res),
    'a failed forced round falls back to ordinary generation — but a cancel is never routed around');
}

console.log(failures ? `\nparser check: ${failures} FAILED` : '\nparser check: ok');
process.exit(failures ? 1 : 0);
