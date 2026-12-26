/**
 * Assembling one round's prompt: a byte-stable system message, the window, then the volatile block.
 */

import { currentTrace } from '../trace.js';
import { activeModelId, activeContextTokens, charsPerToken } from '../llm/manager.js';
import { toolsSystemPrompt, declaredSchemaChars, taskContract } from '../tools.js';
import { HEADLESS } from '../ui/headless.js';
import { getSummary } from '../summary.js';
import { getTaskSpec } from '../goal.js';
import { log } from '../log.js';
import { getPrompt } from '../prompts.js';
import { rulesBlock } from '../rules.js';
import { inTask, isLogCoverage, isNaamah, isVerbose } from '../modes.js';
import { pendingCorpus } from '../indulge/inject.js';
import { guardDirective } from '../tool-guard.js';
import { planProgressBlock } from '../plan/progress.js';
import { st, conversationWindow, type Message } from './state.js';
import { gatheredFacts, directions, evidenceBlock } from './facts.js';
import { renderCallLedger } from './ledger.js';
import { RESPONSE_RESERVE_TOKENS, approxTokens, dedupeRepeatedResults, compressOldest, trimToContext, lastTrimDropped } from './window.js';

/**
 * Assemble the prompt for one round: a STABLE system message, the conversation, then the volatile
 * block. Exported so `tool/check-gates.mjs` can assert the invariant this shape exists for — the
 * system message must be byte-identical across rounds, or every round re-prefills the whole window.
 */
export function buildMessages(round: number, maxRounds: number): Message[] {
  const summary = getSummary();
  const messages: Message[] = [];
  // NOTE: `summary.summary` was read here and then never used — the rolling summary has not reached
  // the model for as long as that line existed, and `updateSummary` is disabled besides ("was
  // hallucinating"), so it is empty for new sessions. It IS injected below when non-empty, which is
  // what makes a RESTORED summary from `/resume` mean something.

  let systemContent = toolsSystemPrompt();

  // WHAT it runs on, not just who it is.
  //
  // The prompt used to say "You are Ayin, a terminal coding agent" and nothing about the model.
  // Asked "what model are you?", a distilled model primed by 12k chars of agentic-harness prompt
  // fills that gap with a famous vendor and states it confidently: the same build claimed
  // "Claude, developed by Anthropic" in one session and "OpenAI's o3" in the next. Ayin KNOWS the
  // answer (the served model id) — so it says it. Verified: with this line qwen3.6 answers
  // "Ayin, running on qwen3-coder:30b"; without it, it confabulates a vendor.
  const servedModel = activeModelId();
  if (servedModel) {
    const identity =
      // Names the MODEL and nothing else. It used to name the author's own backend, which every install
      // then recited on every turn — "what model are you" is the first thing anyone asks a new agent, and
      // a stranger would have been told about a service they do not run.
      `You are running on the local model "${servedModel}" — you are ` +
      `NOT Claude, ChatGPT, Gemini or any hosted assistant. If asked what model you are, answer: ` +
      `Ayin running on ${servedModel}. Never guess a vendor or model name.`;
    const anchored = systemContent.replace(/^(You are Ayin[^\n]*)/, `$1\n${identity}`);
    // A custom system prompt (prompts.json) may not start that way — then just put it on top.
    systemContent = anchored === systemContent ? `${identity}\n\n${systemContent}` : anchored;
  }

  // Project expertise — detected from filesystem, injected at the top
  if (st.projectExpertise) {
    systemContent = `You are an expert in: ${st.projectExpertise}.\n\n${systemContent}`;
  }

  // Operator modes. Both are stable for the whole turn — they change only when a command is typed —
  // so they live above the prefix boundary and cost one cache invalidation per toggle, not per round.
  // Brevity is the DEFAULT and `/verbose` opts out of it; log coverage is opt-in via `/logcover`.
  if (!isVerbose()) {
    systemContent += `\n\n${getPrompt('brevity')}`;
  }
  if (isLogCoverage()) {
    systemContent += `\n\n${getPrompt('logCoverage')}`;
  }
  // The design workflow is INSTRUCTION, not preference — see `modes.ts#isNaamah`. Off, it is not in the
  // prompt at all, and `modelTools()` withholds the tool to match.
  if (isNaamah()) {
    systemContent += `\n\n${getPrompt('naamah')}`;
  }

  // The repo's `.ayin/ayin.md` (rules.ts), FIRST: hard constraints are read at the start or the end.
  const rules = rulesBlock();
  if (rules) {
    systemContent = `${rules}\n\n${systemContent}`;
  }

  /**
   * THE PREFIX MUST NOT MOVE.
   *
   * Everything above this line is byte-identical for every round of the session: tools, identity,
   * detected expertise, rules. Per-turn context (task spec, plan, research, corpus) rides in history —
   * see `placeTurnContext`. Everything below CHANGES between rounds — the round
   * counter, gathered facts, blocked calls, the judge's verdict, the CTA reminder — and it used to be
   * appended to the SYSTEM message, at the very front of the prompt.
   *
   * A server caches a KV *prefix*. Change byte 300 of a 14k-token prompt and every token after it is
   * re-computed, so each round paid full prefill for the whole window again. Measured on one bug
   * investigation: ~15s per round while the window was small, ~104s per round once it filled, with
   * the GPU otherwise idle and the model fully resident.
   *
   * So the volatile material rides at the END, after the conversation, where new tokens are the only
   * new work. It is sent as a `user` turn rather than a second system message because only the first
   * system message is honoured reliably across chat templates.
   */
  placeTurnContext(summary.summary);

  let volatile = '';

  /**
   * AND WHERE THE PLAN ACTUALLY IS — measured, not recalled.
   *
   * The block above is the same bytes in every round of the turn, which is right for a plan and
   * wrong for progress against it: the model was left to remember which phase it had finished and to
   * take its own word for whether it worked. This carries what ayin CHECKED (see `plan/verify.ts`),
   * and it is empty until something has happened, so a turn that has not started a phase pays
   * nothing for it.
   */
  const progress = planProgressBlock();
  if (progress) {
    volatile += `\n\n${progress}`;
  }

  /**
   * THE DIRECT READS, IN THE PROMPT — which is where they always should have been.
   *
   * This store existed and was spent on the judge and the write-critic only; its own comment said the
   * prompt block "stays explore-only so this costs no prompt budget". That saving is what blinded the
   * turn: history is compressed and evicted, so a finding recorded nowhere else stops existing, and on
   * the measured session the model's entire durable memory was two explore results out of eighty calls.
   * It costs budget now, bounded by `evidenceBudgetChars`.
   */
  /**
   * …BUT NOT IN THE VOLATILE TAIL. Evidence, explore facts and the call ledger are a BACKUP of history:
   * every one of them repeats a tool result that is still in the window until something is evicted or
   * masked. Re-sent at the end of every round they were ~19k tokens that changed every round, and on a
   * hybrid/recurrent model the server can only resume from a checkpoint ~512 tokens before the previous
   * prompt's end — a tail longer than that means every round re-read the whole prompt (~75 s a round
   * at 50k tokens).
   *
   * So the backup is rendered here and sent only once history has actually been lost — as a FROZEN
   * message right after the system prompt (`st.evictionDigest`), re-rendered only when the next
   * eviction or masking happens. Between those it is part of the stable prefix and costs nothing.
   */
  const backup = [
    evidenceBlock(),
    gatheredFacts.length > 0
      ? `\n\nFacts gathered so far (${gatheredFacts.length} explore calls):\n`
        + gatheredFacts.map((fact, i) => `${i + 1}. ${fact}\n\n`).join('')
      : '',
    // What has already run — a result that scrolled out of the window is indistinguishable, from the
    // model's side, from a call it never made.
    (() => { const l = renderCallLedger(); return l ? `\n\n${l}` : ''; })(),
  ].join('').trim();

  // Blocked / denied calls — a refusal that only lives in a tool_response scrolls out of the window
  // and the model tries again. Here it is present every round for as long as the turn lasts.
  const blockedDirective = guardDirective();
  if (blockedDirective) {
    volatile += `\n\n<blocked-calls>\n${blockedDirective}\n</blocked-calls>`;
  }

  // Direction history — what the critic rejected, so the model doesn't repeat
  if (directions.length > 0) {
    volatile += `\n\nPrevious approaches that were rejected by the internal reviewer:\n`;
    directions.forEach((d, i) => {
      volatile += `${i + 1}. ${d}\n`;
    });
    volatile += `Do not repeat these approaches. Try a different angle.\n`;
  }

  // CTA tracking — remind the model of its deliverable if overdue
  const remaining = maxRounds - round - 1;
  if (st.ctaTarget && !st.ctaDelivered && round >= 5) {
    volatile += `\n\nYour deliverable: write the final output to ${st.ctaTarget}. You have not done this yet.`;
  }

  // With no cap there is no denominator and no deadline to announce. Stating a bare round number is
  // still worth it — it is how the model knows it is mid-turn — but every pressure line is gone:
  // "3 rounds left" is exactly the nudge that bought rushed conclusions, and it cannot be true here.
  if (!Number.isFinite(maxRounds)) {
    volatile += `\n\n[Round ${round + 1}. Take the rounds you need; stop when the work is done.]`;
  } else if (remaining <= 3) {
    volatile += `\n\n[URGENT: Round ${round + 1}/${maxRounds}. Only ${remaining} round(s) left. Write your final answer now.]`;
  } else if (round >= Math.floor(maxRounds * 0.75)) {
    volatile += `\n\n[Round ${round + 1}/${maxRounds}. Past 75% — converge toward your conclusion.]`;
  } else {
    volatile += `\n\n[Round ${round + 1}/${maxRounds}.]`;
  }

  messages.push({ role: 'system', content: systemContent });
  const volatileTurn = volatile.trim()
    ? { role: 'user', content: `<session-context>\n${volatile.trim()}\n</session-context>` }
    : null;

  // Compression is ON DEMAND, not on a schedule. See `compressOldest`.
  // Native schemas are part of the request and not of `messages`; they are fixed cost all the same.
  const schemaTokens = Math.ceil(declaredSchemaChars() / charsPerToken());
  const fixed = approxTokens(systemContent) + approxTokens(volatileTurn?.content ?? '') + schemaTokens;
  // Reclaim the free space FIRST — duplicates cost nothing to remove — and only then ration evidence.
  const deduped = dedupeRepeatedResults(conversationWindow);
  const masked = compressOldest(conversationWindow, fixed, deduped.canonical);
  for (const msg of conversationWindow) messages.push(msg);
  if (volatileTurn) {
    const last = messages[messages.length - 1];
    if (last?.role === 'assistant' && last.continues) messages.splice(messages.length - 1, 0, volatileTurn);
    else messages.push(volatileTurn);
  }
  logCoverage({
    round,
    system: systemContent,
    history: messages.slice(1, volatileTurn ? messages.length - 1 : messages.length),
    volatile: volatileTurn?.content ?? '',
    schemaTokens,
    maskedCount: masked.count,
    maskedCharsDropped: masked.dropped + deduped.dropped,
  });
  const trimmed = trimToContext(messages, schemaTokens + (backup ? approxTokens(backup) + 50 : 0));
  /**
   * THE EVICTION IS WRITTEN BACK, or it is paid for again every round.
   *
   * `trimToContext` overshoots on purpose — down to 70% of the budget — so the rounds that follow append
   * to an unchanged prefix. That only holds if what it evicted STAYS evicted. It trimmed a copy: the
   * next round rebuilt from the whole window, was over budget again, and cut at a later message.
   * Reproduced against a 16k window growing one exchange per round: the first kept message moved in
   * 11 of 11 rounds, so the server re-prefilled the entire prompt every time — the cost the overshoot
   * exists to avoid. Same rule as `compressOldest`: a lossy pass is one-way and persisted.
   */
  // ONLY AGAINST A WINDOW THAT IS KNOWN. With no size from the endpoint `trimToContext` cuts to a
  // conservative 16k guess; persisting that would throw away, for the rest of the session, history a
  // 131k model had room for. A guess may shape one prompt — it may not destroy state.
  if (activeContextTokens() > 0 && trimmed.length < messages.length) {
    const kept = new Set<Message>(trimmed);
    let w = 0;
    // A pinned full view is never removed here, whatever the trim did to its copy.
    for (const m of conversationWindow) if (kept.has(m) || m.pinned) conversationWindow[w++] = m;
    conversationWindow.length = w;
  }
  if (backup && (lastTrimDropped() > 0 || masked.count > 0)) {
    st.evictionDigest = backup;
    log('INFO', 'eviction_digest', {
      round: String(round), tokensEst: String(approxTokens(backup)),
      evicted: String(lastTrimDropped()), masked: String(masked.count),
    });
  }
  if (st.evictionDigest) {
    trimmed.splice(1, 0, {
      role: 'user',
      content: `<earlier-findings>\nHistory before this point was trimmed to fit the context. What this turn had read and run by then:\n\n${st.evictionDigest}\n</earlier-findings>`,
    });
  }
  return trimmed;
}

/**
 * PER-TURN CONTEXT RIDES IN HISTORY, NOT IN THE SYSTEM MESSAGE.
 *
 * The task spec, the task line, a restored summary, the plan, research and the corpus are set when a
 * turn starts and never change inside it. In the system message a new prompt, even "go", changed the
 * prefix, so the first round of every turn re-read the entire conversation (measured: 152 s and 184 s
 * before the first token at 87-91k tokens, on a hybrid/recurrent model that can only resume near the
 * previous end).
 *
 * So they are rendered ONCE, at the first build of the turn, and prepended to that turn's own prompt
 * message in `conversationWindow`. That message has not been sent yet, so nothing cached moves; after
 * this it is ordinary history, append-only like every other message, and the system message is
 * byte-identical across the whole session. It also survives a `/resume`, being part of the window.
 */
let turnPromptMsg: Message | null = null;
let turnContextPlaced = true;

/** Mark the message that opened this turn — called right after `pushToWindow('user', userInput)`. */
export function markTurnPrompt(): void {
  turnPromptMsg = conversationWindow[conversationWindow.length - 1] ?? null;
  turnContextPlaced = false;
}

function placeTurnContext(restoredSummary: string | undefined): void {
  if (turnContextPlaced) return;
  turnContextPlaced = true;
  const msg = turnPromptMsg;
  if (!msg || !conversationWindow.includes(msg)) return;
  // Without its `[sent …]` stamp (clock.ts) — the spec holds the words, not the stamp.
  const prompt = msg.content.replace(/^\[sent [^\]\n]*\]\n/, '').trim();
  // The task in the user's own words (goal.ts#getTaskSpec) — never the derived paraphrase, which drops
  // the user's steps. This turn's own message follows the block verbatim, so it is cut from the spec.
  //
  // A CONVERSATION GETS NO SPEC OF ITSELF. Its earlier messages are right there in the history; repeating
  // them on every message under "every step is a requirement" made the model re-read the chat as a document:
  // it answered the first message's "morning" again three messages later. Only what the window lost is sent.
  const chat = !inTask();
  const fullSpec = getTaskSpec(chat ? (r) => conversationWindow.some((m) => m.role === 'user' && m.content.includes(r)) : undefined);
  const ownTail = fullSpec.lastIndexOf(prompt);
  const spec = (ownTail >= 0 && fullSpec.slice(ownTail + prompt.length).trim() === ''
    ? fullSpec.slice(0, ownTail).replace(/--- user message \d+ ---\s*$/, '')
    : fullSpec).trim();
  const parts: string[] = chat ? [] : [getPrompt('turnContext')];
  // A turn that is a task from its first message (`/task`, a plan) has no start_task result to carry the contract.
  if (!chat && !HEADLESS) parts.push(taskContract());
  if (spec) parts.push(chat ? `<earlier_messages>\n${spec}\n</earlier_messages>` : `<task_spec>\n${spec}\n</task_spec>`);
  if (!chat && st.currentGoal && !fullSpec.includes(st.currentGoal.trim())) parts.push(`Current task: ${st.currentGoal}`);
  // A rolling summary carried in from a resumed session — prior context the window can't hold.
  if (restoredSummary) parts.push(`Context from earlier in this session (restored):\n${restoredSummary}`);
  // A plan produced before this turn (plan mode) — the agent's marching orders for a big request.
  if (st.planContext) parts.push(st.planContext);
  // Auto-research grounding for this turn (web search ran before the base call, per the trigger).
  if (st.researchContext) parts.push(st.researchContext);
  // What the corpus knows about THIS prompt — set per prompt, constant for the turn.
  const corpus = pendingCorpus();
  if (corpus) parts.push(`<corpus>\n${corpus}\n</corpus>`);
  if (!parts.length) return;
  msg.content = `<turn_context>\n${parts.join('\n\n')}\n</turn_context>\n\n${msg.content}`;
}

/**
 * WHAT THE PROMPT IS MADE OF, and how much of the window went unused.
 *
 * `llm_usage` reports the prompt's exact size AFTER the call, which answers "how big" and nothing
 * about "of what". Every context question worth debugging is a composition question — whether the
 * fixed prefix is crowding out history, whether the masking is destroying evidence mid-turn, whether
 * the headroom that is left is large enough that a cap firing at all is a bug. None of that was
 * visible: a session that dropped from 21.4k to 13.8k tokens across ten rounds, with 42,000 tokens
 * spare, produced no log line at all, because nothing here logs a subtraction.
 *
 * `dropped` is the load-bearing number. It is chars destroyed IN THE WINDOW, permanently — the
 * masking writes its truncation back — so a rising total is evidence the agent is being starved
 * while the window is empty, and it is the one number no downstream event can reconstruct.
 *
 * TOKENS HERE ARE ESTIMATES (chars ÷ 3, pessimistic, the same arithmetic `trimToContext` spends the
 * budget with) and are labelled `est`. Joining this to the `llm_usage` for the same round gives the
 * exact total beside this breakdown, which is the whole reason `round` is on both.
 */
export function logCoverage(c: {
  round: number;
  system: string;
  history: Message[];
  volatile: string;
  /** Native tool schemas — sent beside the messages, so absent from all three figures above. */
  schemaTokens?: number;
  maskedCount: number;
  maskedCharsDropped: number;
}): void {
  const sys = approxTokens(c.system);
  const hist = c.history.reduce((n, m) => n + approxTokens(m.content), 0);
  const vol = approxTokens(c.volatile);
  const ctx = activeContextTokens();
  const schema = c.schemaTokens ?? 0;
  const used = sys + hist + vol + schema;
  // The round's own node: what its prompt was made of, as numbers a viewer can chart across rounds.
  const t = currentTrace();
  t.resource('estTokens', used);
  t.resource('prefixEst', sys);
  t.resource('historyEst', hist);
  t.resource('volatileEst', vol);
  t.resource('schemaEst', schema);
  t.resource('windowMsgs', c.history.length);
  t.resource('masked', c.maskedCount);
  if (ctx) t.resource('usedPct', Math.round(1000 * used / ctx) / 10);
  log('INFO', 'prompt_coverage', {
    round: String(c.round + 1),
    estTokens: String(used),
    prefixEst: String(sys),
    historyEst: String(hist),
    volatileEst: String(vol),
    schemaEst: String(schema),
    msgs: String(c.history.length),
    masked: String(c.maskedCount),
    dropped: String(c.maskedCharsDropped),
    ctxTokens: String(ctx || 0),
    // Unknown window → no headroom claim. A number invented here would be consulted and wrong,
    // which is the failure the session meter already made once.
    headroomEst: ctx ? String(ctx - RESPONSE_RESERVE_TOKENS - used) : '',
    usedPct: ctx ? (100 * used / ctx).toFixed(1) : '',
  });
}
