/**
 * Before a tool call may run: an intra-batch duplicate, a shell grep rewritten to the grep tool, a
 * slash-only, withheld or unknown tool, missing parameters, the repeat guard (which may serve the
 * answer from the artifact instead), and the operator's permission. Each refusal says so in the window.
 */

import { renderToolCall, renderToolResult, toolMode } from '../llm/manager.js';
import { getTool, modelTools } from '../tools.js';
import { addMessage, setAgentStatus, formatToolResultForChat, formatToolCallForChat } from '../ui.js';
import { log } from '../log.js';
import { grepRewrite } from '../bash-to-grep.js';
import { newProjectCommand } from '../new-project-guard.js';
import { lostNudge, noteCall } from '../lost.js';
import { deniedWithoutAsking, checkPermission } from '../permissions.js';
import { artifactFor, readArtifact } from '../artifacts.js';
import { getPrompt } from '../prompts.js';
import { arbiterMode, isSubagent, subagentsAllowed, withheldRedirect } from '../subagents.js';
import { unconfirmedPhases } from '../plan/progress.js';
import { guardCheck, guardNoteDenied } from '../tool-guard.js';
import { conversationWindow, st } from './state.js';
import { paramPreviewOf } from './dispatch.js';
import { noteRanCall } from './ledger.js';
import { Flow, RoundCtx, TurnState, askForLastWord, FULL_VIEWS_PER_EDIT } from './turn-state.js';
import { pushToWindow } from './window.js';

/** A call that was refused, kept in the window as a call and its answer, in the shape dispatch.ts uses. */
function recordUnrun(name: string, params: Record<string, string>, textPrefix: string, answer: string): void {
  const last = (): (typeof conversationWindow)[number] => conversationWindow[conversationWindow.length - 1];
  if (toolMode() === 'native') {
    pushToWindow('assistant', textPrefix);
    last().toolCall = { name, params };
    pushToWindow('user', renderToolResult(answer));
    last().toolResult = { name, head: '' };
    return;
  }
  const call = renderToolCall({ name, params });
  pushToWindow('assistant', textPrefix ? `${textPrefix}\n\n${call}` : call);
  pushToWindow('user', renderToolResult(answer));
}

/** A call that passed every check, with what the rest of dispatch needs to run it. */
export interface Admitted {
  name: string;
  params: Record<string, string>;
  tool: NonNullable<ReturnType<typeof getTool>>;
  guard: ReturnType<typeof guardCheck>;
  /** The model's prose before the first call of the batch; '' for the others. */
  textPrefix: string;
  paramPreview: string;
}

/** Admit the call, or refuse it and say what the round loop does next. */
export async function admitToolCall(turn: TurnState, c: RoundCtx, tcIdx: number, seenInBatch: Set<string>): Promise<Flow | Admitted> {
  const { parsed } = c;
  const round = turn.round;
  // `let`, because a bare shell grep is rewritten into the grep tool below before dispatch.
  let { name, params } = parsed.toolCalls[tcIdx];
  const firstInBatch = tcIdx === 0;
  const textPrefix = firstInBatch ? parsed.text : '';

  // Intra-batch dedup — occasionally a model emits the same call twice
  // in one response ("write … then write the same file again to confirm").
  const batchKey = `${name}|${Object.entries(params).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('|')}`;
  if (seenInBatch.has(batchKey)) {
    addMessage('system', `${name}: skipped (same call already in this response)`);
    log('INFO', 'intrabatch_duplicate_skip', { tool: name });
    // SAY SO IN THE WINDOW, not only on screen. Dropping it silently means the model emitted a call
    // and got nothing back for it — indistinguishable, next round, from a tool that hung. One line
    // costs nothing and closes the pair.
    pushToWindow('user', renderToolResult(
      `${name}(${paramPreviewOf(params)}) appeared twice in that one response. It ran once; the result `
      + `above is that run. Two identical calls in a single response cannot return different answers.`));
    return 'next';
  }
  seenInBatch.add(batchKey);

  /**
   * TWO FULL VIEWS BETWEEN EDITS. A full view exists to be acted on; measured, models answered one with
   * another (and another) — each a ~50 s thinking round re-reading what they had. The newest view stays
   * pinned, so the third ask is refused with what to do instead, and any landed edit resets the count.
   */
  if (name === 'full_view' && turn.fullViewsSinceEdit >= FULL_VIEWS_PER_EDIT) {
    log('INFO', 'full_view_refused', { round: String(round), since_edit: String(turn.fullViewsSinceEdit) });
    pushToWindow('user', renderToolResult(getPrompt('fullViewLimit', { COUNT: String(turn.fullViewsSinceEdit) })));
    return 'next';
  }

  /**
   * A SHELL GREP BECOMES THE GREP TOOL — deterministically, before anything runs.
   *
   * Measured: 863 bash calls to 37 read_file over one 900-round instance. A shell grep returns a
   * blob, so the corpus cannot attach what it knows about the files it names, file views cannot
   * dedupe it by region, and the ledger records a command instead of a search. The tool returns the
   * same answer addressed by path. Only a BARE grep is rewritten (see `grepRewrite`); a pipeline is
   * left alone, because half a pipeline is worse than none.
   *
   * `grep` is deliberately absent from the headless tool set — 635 tokens of schema, three times
   * `bash`. The agent keeps asking in shell and gets the structured answer regardless.
   */
  if (name === 'bash' && typeof params.command === 'string') {
    const rw = grepRewrite(params.command);
    if (rw && getTool('grep')) {
      log('INFO', 'bash_rewritten_to_grep', { from: params.command.slice(0, 120), pattern: rw.params.pattern });
      name = 'grep';
      params = rw.params;
    }
  }
  /**
   * A NEW FLUTTER APP GOES THROUGH `scaffold`, once. Measured: `flutter create` by hand produced the
   * counter template while the tool that writes the routed, logged app sat in the catalogue unused.
   * Refused once per turn with the exact call to make; repeated, it runs. See src/new-project-guard.ts.
   */
  if (name === 'bash' && typeof params.command === 'string' && turn.scaffoldRedirects < 1 && getTool('scaffold')) {
    const hit = newProjectCommand(params.command, typeof params.cwd === 'string' && params.cwd ? params.cwd : process.cwd());
    if (hit) {
      turn.scaffoldRedirects++;
      setAgentStatus('');
      const msg = getPrompt('scaffoldRedirect', { COMMAND: params.command.slice(0, 160), DIR: hit.dir });
      addMessage('system', 'flutter create → use the scaffold tool (asked once)');
      log('INFO', 'flutter_create_redirected', { dir: hit.dir });
      pushToWindow('assistant', textPrefix ? `${textPrefix}\n[Called bash]` : '[Called bash]');
      noteRanCall('bash', params.command.slice(0, 80), false, msg);
      pushToWindow('user', renderToolResult(msg));
      return 'next';
    }
  }
  const tool = getTool(name);
  // A slash-only tool EXISTS but is not the agent's to call. Saying "unknown tool" would be a lie
  // the model would then try to route around; saying who can run it is actionable.
  if (tool?.slashOnly) {
    setAgentStatus('');
    const msg = `${name} is not available to you — it is an operator command (/${tool.slash?.command ?? name}). `
      + 'Ask for its output in the reply, or work from what is already in the conversation.';
    addMessage('system', `${name}: operator-only, not called`);
    log('INFO', 'slash_only_tool_refused', { tool: name });
    pushToWindow('assistant', textPrefix ? `${textPrefix}\n[Called ${name}]` : `[Called ${name}]`);
    noteRanCall(name, JSON.stringify(params).slice(0, 80), false, msg);
    pushToWindow('user', renderToolResult(`Error: ${msg}`));
    return 'next';
  }
  /**
   * WITHHELD IS NOT UNKNOWN — and the difference is the whole run.
   *
   * `loadTools` drops a withheld tool, so it arrives here as "not found". Answering "unknown
   * tool" is the same lie the `slashOnly` branch above refuses to tell, and the model routes
   * around it the only way it can: by calling the same tool again. Worse, the shell-command hint
   * below matches `bash` itself and told it to *use the bash tool* — advice to repeat exactly
   * what had just been refused. Measured: 28 identical `bash` calls, zero files written.
   */
  const redirect = !tool ? withheldRedirect(name) : null;
  if (redirect) {
    setAgentStatus('');
    addMessage('system', `${name}: withheld at this level`);
    log('INFO', 'withheld_tool_refused', { tool: name, arbiter: String(arbiterMode()) });
    pushToWindow('assistant', textPrefix ? `${textPrefix}\n[Called ${name}]` : `[Called ${name}]`);
    noteRanCall(name, JSON.stringify(params).slice(0, 80), false, redirect);
    pushToWindow('user', renderToolResult(`Error: ${redirect}`));
    return 'next';
  }
  /**
   * WHILE PLAN PHASES ARE OPEN, THE PARENT DOES NOT EDIT.
   *
   * `planContext.txt` already said "do not work the phases yourself", and the parent did anyway: on a
   * five-phase Flutter run it wrote and patched `lib/main.dart` itself through the UI phase, spent its
   * window on compile errors no phase worker ever saw, and was declared lost. A sentence in a long
   * prompt loses to a full context; a refused call arrives at the moment the rule is broken. Only the
   * two editing primitives are refused — reading, `bash` (analyze, test) and `subagent` stay — and only
   * while a phase is unconfirmed and `subagent` exists to hand it to.
   */
  const planRefusal = planEditRefusal(name);
  if (planRefusal) {
    setAgentStatus('');
    addMessage('system', `${name}: refused — a plan phase is open, dispatch it`);
    log('INFO', 'plan_edit_refused', { tool: name });
    pushToWindow('assistant', textPrefix ? `${textPrefix}\n[Called ${name}]` : `[Called ${name}]`);
    noteRanCall(name, JSON.stringify(params).slice(0, 80), false, 'refused: plan phase open');
    pushToWindow('user', renderToolResult(`Error: ${planRefusal}`));
    return 'next';
  }
  if (!tool) {
    setAgentStatus('');
    const shellLike = /^(git|npm|node|python|bash|sh|curl|grep|find|ls|cat|cd|mv|cp|rm|mkdir|echo|sed|awk|jq)$/.test(name);
    const availableNames = modelTools().map(t => t.name).join(', ');
    // …and never advise the tool that is not there. `bash` matches `shellLike` itself, so on any
    // run without a bash tool this said "there is no bash tool, use the bash tool".
    const canSuggestBash = shellLike && name !== 'bash' && name !== 'sh' && !!getTool('bash');
    const hint = canSuggestBash
      ? ` There is no "${name}" tool. To run shell commands use the bash tool: bash(command="${name} ...")`
      : ` Available tools: ${availableNames}.`;
    const errMsg = `Unknown tool: ${name}.${hint}`;
    addMessage('system', `Unknown tool: ${name}`);
    pushToWindow('assistant', textPrefix ? `${textPrefix}\n[Called unknown tool: ${name}]` : `[Called unknown tool: ${name}]`);
    pushToWindow('user', renderToolResult(`Error: ${errMsg}`));
    return 'next';
  }

  // Missing required params → the model's tool call didn't parse cleanly.
  // Tell it explicitly what's missing instead of silently running a broken call
  // and then blocking its retry as a "duplicate".
  const missingRequired = (tool.parameters || [])
    .filter(p => p.required && !(params[p.name] && String(params[p.name]).length > 0))
    .map(p => p.name);
  if (missingRequired.length > 0) {
    setAgentStatus('');
    const missingNames = missingRequired.join(', ');
    const errMsg = `Missing required parameter(s) for ${name}: ${missingNames}. Use: <function=${name}>\n<parameter=${missingRequired[0]}>\nvalue\n</parameter>\n...\n</function>`;
    addMessage('system', `${name}: missing ${missingNames}`);
    pushToWindow('assistant', textPrefix ? `${textPrefix}\n[${name}: missing ${missingNames}]` : `[${name}: missing ${missingNames}]`);
    noteRanCall(name, `missing ${missingNames}`, false, 'required parameter(s) not supplied');
    pushToWindow('user', renderToolResult(errMsg));
    log('WARN', 'missing_required_params', { tool: name, missing: missingNames });
    return 'next';
  }

  // Repeat / refusal / polling policy (tool-guard.ts). A repeat is warned once, then BLOCKED for
  // the turn and named in the system prompt — the old warn-every-time behaviour is what let the
  // model re-emit the same call five times in a row. Polling a backgrounded task is exempt.
  const guard = guardCheck(name, params);
  if (!guard.allow) {
    setAgentStatus('');
    addMessage('system', `${name}: ${guard.label ?? 'blocked'}`);
    pushToWindow('assistant', textPrefix ? `${textPrefix}\n[${name}: ${guard.label ?? 'blocked'}]` : `[${name}: ${guard.label ?? 'blocked'}]`);
    noteRanCall(name, JSON.stringify(params).slice(0, 80), false, guard.label ?? 'blocked');
    pushToWindow('user', renderToolResult(guard.note ?? 'This call was blocked.'));
    const blockWhy = noteCall(round, name, JSON.stringify(params), guard.label ?? 'blocked', true);
    if (blockWhy?.kind === 'clap') {
      st.lostAtRound = round;
      st.lostWhy = blockWhy.why;
      // `continue roundLoop`, not `continue`: this sits inside the tool-dispatch loop, and a bare
      // one would step to the next call in the batch instead of taking the extra round.
      if (askForLastWord(turn, round)) return 'continue';
      return 'break';
    }
    if (blockWhy) pushToWindow('user', renderToolResult(lostNudge(blockWhy.why)));
    return 'next';
  }

  /**
   * SERVED FROM THE ARTIFACT — the guard proved the answer cannot have moved.
   *
   * `serveCached` is set only when the call's witness (`mtime:size`) is unchanged, no mutation has
   * been noted since, and nothing has read the target since. So this returns exactly what running
   * the tool would return, for nothing, and the round proceeds as though it had run.
   *
   * IT STILL LOOKS LIKE A CALL from every side that matters: the ledger records it, the transcript
   * shows it with its label, the chat shows a tool card. A saving the operator cannot see is
   * indistinguishable from a tool that silently did not run.
   *
   * Falls through to a real execution when there is no artifact — an early session, a pruned
   * folder, a result that was never saved. The cache is an optimisation and must never be the only
   * way to get an answer.
   */
  if (guard.serveCached) {
    const held = artifactFor(name, paramPreviewOf(params));
    if (held) {
      const body = readArtifact(held);
      if (body && body !== '(artifact file not found)') {
        const served = `${body}${guard.note ?? ''}`;
        log('INFO', 'tool_served_from_cache', { tool: name, params: paramPreviewOf(params), id: held.id, bytes: String(held.bytes) });
        setAgentStatus('');
        // THE CALL CARD, which this branch was not printing: the header above promises the chat
        // "shows a tool card", and it showed the RESULT card only — the card carrying the arguments
        // is past this `continue`. A repeat therefore arrived as a bare body with no path on it.
        // Observed: a model looped on read_file(IconWithTextView.cs) for five rounds while narrating
        // that it wanted other files. The cache served the right artifact every time, but with no
        // header the operator saw the same 21 lines under four different stated intentions and read
        // it as ayin handing back the wrong file. See the log field added above.
        addMessage('tool', formatToolCallForChat(name, paramPreviewOf(params), getTool(name)?.icon));
        addMessage('tool', formatToolResultForChat(name, served, 0));
        noteRanCall(name, paramPreviewOf(params), true, body);
        pushToWindow('assistant', textPrefix ? `${textPrefix}\n[${name}: ${guard.label}]` : `[${name}: ${guard.label}]`);
        pushToWindow('user', renderToolResult(served));
        turn.toolsRunThisTurn++;
        return 'next';
      }
    }
    log('INFO', 'tool_cache_miss_running', { tool: name });
  }

  if (name === 'explore') {
    st.exploreCallCount++;
    log('INFO', 'explore_call_count', { count: String(st.exploreCallCount) });
  }

  const paramPreview = Object.entries(params)
    .map(([k, v]) => `${k}=${v.length > 60 ? `${v.substring(0, 57)}...` : v}`)
    .join(', ');

  setAgentStatus('');
  const permission = await checkPermission(name, params, textPrefix);
  if (permission === 'deny') {
    // A refusal is remembered for the whole turn: this exact call is now dead, and the guard says
    // so in the system prompt every round. Re-asking a denied call is the other half of the loop
    // the warn-only detector used to allow.
    guardNoteDenied(name, params);
    // Read-only mode (AYIN_READONLY=1): soft-deny — the tool is unavailable, but DON'T abort
    // the run the way an interactive user-deny does. Feed a denial result back and continue so
    // the model reports with read tools. Without this the doggo dies on its first bash/explore.
    if (process.env.AYIN_READONLY === '1') {
      log('INFO', 'tool_denied_readonly', { tool: name });
      addMessage('system', `Denied (read-only): ${name}`);
      noteRanCall(name, JSON.stringify(params).slice(0, 80), false, 'denied: read-only session');
      recordUnrun(name, params, textPrefix, getPrompt('readonlyDenied', { TOOL: name }));
      return 'continue';
    }
    addMessage('system', `Denied: ${name}(${paramPreview})`);
    log('INFO', 'tool_denied', { tool: name });

    /**
     * A DENIAL IS INFORMATION, NOT THE END, WHEN NOBODY CAN ANSWER.
     *
     * Below this, an interactive deny explains itself to the operator and RETURNS — correct, because
     * the operator said no and the next move is theirs. Headless has no operator, so that return
     * abandons the turn: no agent_done, no finish, and whatever was in flight is lost.
     *
     * Measured: a 130-round, 64-minute turn ended at the moment the model tried
     * `git checkout -- <file>` to revert its own edits. The refusal was right; ending the turn
     * on it was not. The patch survived only because the revert was blocked.
     *
     * The read-only path immediately above already does the right thing here, with a comment saying
     * 'without this the doggo dies on its first bash' — the same bug, found once, fixed for one mode.
     * A refusal the model can read is a refusal it can work around, which is the whole point of
     * `withheldRedirect` and of the denial explanation itself.
     */
    /**
     * …AND "NOBODY CAN ANSWER" IS NOT THE SAME AS "HEADLESS". That was the third time.
     *
     * `checkPermission` refuses a dangerous op without asking in THREE modes — headless,
     * read-only, and `--dangerously-skip-permissions` — and this recovery checked one of them.
     * Bypass mode is interactive, so a refusal fell through to the branch below, which explains
     * itself to the operator and RETURNS because an operator's "no" means the next move is
     * theirs. Nobody had said no. Nobody had been asked.
     *
     * Measured, on the session that prompted this: 21 tool calls in, the model tried
     * `git checkout -- <prefab>` to revert its own test edit, the guard refused automatically,
     * and the turn ended right there — no finish, no report, and the operator left with a
     * modified asset and nothing to read. `deniedWithoutAsking()` is now the single expression
     * both sides consult, so the guard and its recovery cannot drift apart a fourth time.
     */
    if (deniedWithoutAsking()) {
      noteRanCall(name, JSON.stringify(params).slice(0, 80), false, 'denied');
      recordUnrun(name, params, textPrefix,
        `${name} was DENIED and did not run — automatically, by a guard that asks nobody. No one `
        + `was consulted, so nothing is waiting on an answer and repeating the call will be refused `
        + `the same way. Work around it with what you are allowed to do, or call finish() stating `
        + `what you could not do and why.`);
      log('INFO', 'tool_denied_unattended_continue', { tool: name });
      return 'continue';
    }

    // THE AGENT ANSWERS A "NO" ITSELF, WITH THE CONVERSATION IN FRONT OF IT. A separate, context-free
    // call used to fill in a three-point form ("Alternatives you could approve: …"), and the refused call
    // never entered the window at all, so the next turn did not know what had been refused. One round,
    // prose only: the turn still stops here (see `turn.declined` in turn.ts).
    recordUnrun(name, params, textPrefix, getPrompt('declined', { TOOL: name }));
    turn.declined = true;
    return 'continue';
  }

  return { name, params, tool, guard, textPrefix, paramPreview };
}

const PLAN_HELD_TOOLS = new Set(['write_file', 'str_replace']);

/** The refusal for a parent editing while a plan phase is open, or null when the edit may run. */
export function planEditRefusal(name: string): string | null {
  if (!PLAN_HELD_TOOLS.has(name) || isSubagent() || !subagentsAllowed()) return null;
  const open = unconfirmedPhases();
  if (!open.length) return null;
  const next = open[0];
  return getPrompt('planEditRefused', { TOOL: name, PHASE: `${next.phase.id} ${next.phase.title}`, FILE: next.file });
}
