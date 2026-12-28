/**
 * The conversation window: what is kept, how a long tool result is clipped, and how history is
 * deduplicated, compressed and trimmed to the context the live model actually has.
 */

import { activeContextTokens, charsPerToken } from '../llm/manager.js';
import { log } from '../log.js';
import { getConfig } from '../prompts.js';
import { st, conversationWindow, type Message } from './state.js';

/**
 * An explicit message cap, or 0 for AUTO — fill whatever context the live model actually has.
 *
 * A fixed message count is the wrong unit. Twenty messages is a third of a 65k window and an overflow
 * of a 32k one, and the preset changes under a running session, so any constant is wrong for some
 * model the operator is about to load. `buildMessages` trims by TOKENS instead; this stays only as a
 * manual override for someone who wants a short leash.
 */
export function getWindowSize(): number { return getConfig('windowSize', 0); }

/** Memory backstop only — not a context bound. A session that ran for days must not grow forever. */
export const WINDOW_HARD_MAX = 600;
/** What the backstop keeps. One bite, like `trimToContext`: see `pushToWindow`. */
const WINDOW_KEEP = 0.7;

/**
 * Characters per token — MEASURED from the live model, not assumed.
 *
 * This was a flat 3, chosen pessimistically because guessing low overruns the model and an overrun is
 * not a degraded answer but a failed call or a silently truncated prompt. The reasoning was right and
 * the number was still wrong by 40%: the server reports `prompt_eval_count` on every reply and
 * `promptChars` is known before the call, so the true ratio was measurable all along and nothing
 * measured it. On this workload it is ~4.2, which means every budget below was quietly a third smaller
 * than the window it was spending.
 *
 * `charsPerToken()` falls back to the same pessimistic 3 until three main-loop calls have confirmed a
 * plausible ratio, so the first rounds of a session behave exactly as before. See llm/manager.ts.
 */

/** Room kept for the reply and for anything the caller appends after the window. */
export const RESPONSE_RESERVE_TOKENS = 2_000;

/** When the model has not resolved yet, assume the smallest window we realistically serve. */
export const CONSERVATIVE_CONTEXT = 16_384;

export function approxTokens(text: string): number {
  return Math.ceil(text.length / charsPerToken());
}

/**
 * Fit a tool result into the window WITHOUT lying about it.
 *
 * It used to be `result.substring(0, 16000)`: a silent head-clip. Two ways that misleads — the model is
 * never told anything was dropped, and for the results that actually overflow (a build log, a test run,
 * a long diff) the part it drops is the END, which is exactly where the compiler prints the error. The
 * head is kept for context, the tail because that is where the answer usually is, and the seam says how
 * much went missing and how to get it.
 */
/**
 * How much of ONE tool result the window keeps.
 *
 * MEASURED, not chosen by feel. The four verbatim tail messages dominate the prompt, so this number
 * decides how much HISTORY fits beside them. At 16k, a 32k-context model held 9 messages of history;
 * at 8k it holds 23. Halving the clip more than doubles the history on every preset:
 *
 *     clip    muse@32k   gemma@40k   gemma@65k
 *     16000          9          20          53
 *      8000         23          33          67
 *      4000         30          40          74
 *
 * The returns flatten below ~8k while the cost — a result too short to carry its own answer — keeps
 * rising, so this is the knee rather than the minimum. 8k is still ~200 lines of grep output, and the
 * clip keeps both ends (errors land at the end). Operators who want the old behaviour can raise
 * `toolResultChars`.
 */
export const WINDOW_RESULT_CHARS_DEFAULT = 8_000;

/**
 * …AND THE MEASUREMENT ABOVE WAS TAKEN AT 32k. It is the knee for a window that size and a fixed
 * ceiling everywhere else, which on a million-token model is two orders of magnitude too mean: every
 * tool result clipped to 8,000 characters, and both halves of the answer thrown away to protect a
 * window with 99% of itself unused. Reported as the single biggest productivity leak in the harness —
 * *"the truncation/continuation gap"* — with the reader forced to re-run narrower queries to see
 * output that had already been produced once.
 *
 * So the floor stays exactly where it was measured, and above it the clip follows the window. Roughly
 * 2% of the context per result: 8,000 characters at 32k as before, about 80,000 at 1M. An explicit
 * `toolResultChars` still wins over both — an operator who set a number meant it.
 *
 * AND IT IS A FRACTION OF THE TOTAL, NOT OF WHAT IS FREE — which was tried, and broke a live session
 * inside twenty rounds. Letting one result take half the measured headroom is generous exactly when
 * the window is empty, so 22,000-character reads and a 32,000-character grep went in whole while the
 * headroom was large, stayed there, and the prompt reached 43,996 estimated tokens against a 40,000
 * window. `history_compressed` then ran on 29 of 51 rounds and `window_trimmed` dropped 17-19 messages
 * to keep 2. A clip that can be recovered from costs one call; a window that no longer fits costs the
 * whole turn's memory, every round.
 *
 * The recoverable half of that trade is a separate fix and is done: an artifact is no longer re-read
 * as if it were a source file, so following the pointer this clip leaves is one honest call again.
 */
export function windowResultChars(): number {
  const set = getConfig('toolResultChars', 0);
  if (set > 0) return set;
  const ctx = activeContextTokens();
  if (!ctx || ctx <= 0) return WINDOW_RESULT_CHARS_DEFAULT;
  return Math.max(WINDOW_RESULT_CHARS_DEFAULT, Math.floor(ctx * 0.08));
}

/** Tools whose result is file text, cut to `fileResultChars` by the tool itself, on a line. */
const FILE_READERS = new Set(['read_file', 'read_files']);

/**
 * What one read may return. The reader and the clip ask this same function: the reader counted LINES (8,192 at
 * a 256k window) and the clip characters (21,000), so a read headed "every file COMPLETE, nothing withheld"
 * reached the model with its middle cut out, and the edit guard had recorded those lines as read.
 *
 * Roomier than other results, because file text is what the work is about; the floor is the same.
 */
export function fileResultChars(): number {
  if (getConfig('toolResultChars', 0) > 0) return windowResultChars();
  return Math.max(windowResultChars(), Math.floor(activeContextTokens() * 0.25));
}

export const resultLimit = (tool: string): number => (FILE_READERS.has(tool) ? fileResultChars() : windowResultChars());

/**
 * `where` names the artifact holding the WHOLE result, and it is the half that was missing.
 *
 * Every tool result is already written to `~/.ayin-cli/artifacts/<session>/tN-<tool>.txt` before it
 * reaches the window. The clip never said so, and told the reader to "re-run narrowed" instead —
 * asking a model to reproduce output that was sitting complete on disk. Reported twice in one
 * session: *"the artifact files exist but aren't referenced in the tool response"*, and a request for
 * a continuation token to fetch the omitted middle. The token is a path, and it already exists.
 */
export function clipForWindow(text: string, limit = windowResultChars(), where = ''): string {
  if (text.length <= limit) return text;
  const marker = (n: number): string =>
    `\n\n… [${n.toLocaleString()} characters omitted from the MIDDLE of this result — the end is kept because errors land there. ` +
    (where
      ? `THE WHOLE RESULT IS ON DISK: read_file ${where} — it is complete, and reading it costs one call instead of re-running this one.`
      : `Re-run narrowed, or redirect to a file and grep it, if you need the omitted part.`) +
    `] …\n\n`;
  const head = Math.floor(limit * 0.55);
  const tail = Math.max(0, limit - head - marker(0).length);
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}${marker(omitted)}${text.slice(text.length - tail)}`;
}

export function pushToWindow(role: string, content: string): void {
  const last = conversationWindow[conversationWindow.length - 1];
  if (last?.continues) {
    last.continues = false;
    if (role === 'assistant') {
      last.content = `${last.content}\n${content}`;
      return;
    }
  }
  conversationWindow.push({ role, content });
  // NO CONTEXT DECISION HERE. Evicting on push threw history away before anyone knew whether it fit —
  // on a 65k model, two thirds of the window sat unused while the original question was already gone.
  // What survives is decided at build time, against the model actually loaded. This bound is memory.
  const cap = getWindowSize() > 0 ? getWindowSize() : WINDOW_HARD_MAX;
  if (conversationWindow.length <= cap) return;
  // IN ONE BITE. Dropping the oldest message on every push changed the start of the prompt every round, so
  // a session that reached the cap re-read its whole prompt each round from then on: 5.2 minutes a round at
  // 195k tokens, six rounds in a row, with a quarter of the window still free.
  while (conversationWindow.length > Math.max(1, Math.floor(cap * WINDOW_KEEP))) {
    const i = conversationWindow.findIndex((m) => !m.pinned);
    conversationWindow.splice(i === -1 ? 0 : i, 1);
  }
}

/**
 * Record a turn the AGENT LOOP never ran — a tool invoked directly from its slash command.
 *
 * `conversationWindow` is what the model sees as "what we have been doing". A slash-invoked connector
 * answers on screen without ever entering the loop, so the next ordinary question ("which of those is
 * blocked?") reaches a model that never saw the tickets and answers about nothing. Appended as a normal
 * user/assistant pair, clipped like any tool result — a whole sprint dump is not worth the window.
 */
export function recordSlashTurn(userInput: string, answer: string, limit?: number): void {
  pushToWindow('user', userInput);
  pushToWindow('assistant', clipForWindow(answer, limit));
}

/**
 * Load prior turns into the agent's window — what makes `/resume` actually resume.
 *
 * `conversationWindow` is the ONLY source of history `buildMessages` reads, and it was
 * module-private with no way in: a resume restored the summary store (which nothing reads) and left
 * the model with an empty window, so it had no idea what the session had been about. The chat
 * transcript is repainted separately by the caller — this is the model's side.
 */
export function restoreConversation(turns: Array<{ role: string; content: string }>): number {
  conversationWindow.length = 0;
  st.evictionDigest = '';
  const max = getWindowSize() > 0 ? getWindowSize() : WINDOW_HARD_MAX;
  for (const t of turns.slice(-max)) {
    if (t.role !== 'user' && t.role !== 'assistant') continue; // tool traffic is not replayed
    conversationWindow.push({ role: t.role, content: t.content });
  }
  log('INFO', 'conversation_restored', { turns: String(conversationWindow.length) });
  return conversationWindow.length;
}

/**
 * Never compress the four most recent messages. A floor, not a policy — what actually decides how much
 * history stays verbatim is the budget below, which stops the moment the prompt fits.
 */
export const VERBATIM_TAIL = 4;

/** What one compressed tool result keeps. Only ever applied to a result the budget cannot afford. */
export const COMPRESS_TO_CHARS = 2_000;

/**
 * COMPRESS ONLY WHEN THE WINDOW IS ACTUALLY FULL — and it almost never is.
 *
 * This used to compress every `<tool_response>` older than the four most recent, down to 2,000
 * characters, permanently, on every round. It fired on MESSAGE AGE and asked nothing about the window,
 * which on a 65k model meant the agent was starved while the window sat empty. Measured on one real
 * session: the prompt climbed to 21.4k tokens by round 5, dropped to 15.7k at round 6 as the first
 * results aged out, and sat near 13.8k for ten more rounds — 36 tool calls' worth of evidence being
 * shredded with 42,000 tokens of headroom unused. The agent then re-ran greps whose answers it had
 * already been given and thrown away.
 *
 * So the trigger is the BUDGET. Nothing is compressed until the prompt passes `COMPRESS_ABOVE` of it,
 * and then only the oldest results, only until the prompt fits again. On a 65k window that threshold is
 * ~47k tokens — above every interactive round this machine has ever produced, so in practice full
 * history now reaches the model and this function does nothing.
 *
 * WRITTEN BACK, STILL. Compression stays one-way: a message compressed this round must arrive
 * compressed next round, or every token after it moves and the server re-prefills the whole prompt.
 * Demand-driven compression is strictly kinder to that cache than the old rule, which re-compressed a
 * newly-aged message every round or two and churned the prefix each time it did.
 *
 * The order is deliberate: compress, THEN let `trimToContext` evict. Losing the middle of an old result
 * is a smaller loss than losing the whole message, so eviction must be the last resort and not the
 * first thing the budget reaches for.
 */
export const COMPRESS_ABOVE = 0.75;
/**
 * ONE DEEP CUT, NOT FOUR SHALLOW ONES. Every pass rewrites old messages, so the server re-reads the whole
 * prompt once. At 0.6 a 262k window had 40k tokens of room left after a pass: one ticket compressed four
 * times and waited 4.4 minutes after each. At 0.35 the same work fits after one, and re-reads half as much.
 */
export const COMPRESS_UNTIL = 0.35;
/** What a result keeps when `COMPRESS_TO_CHARS` was not enough: the head that says what it was. */
export const COMPRESS_HARD_TO_CHARS = 400;

/** Below this a pointer saves less than it costs to read. */
export const DEDUPE_MIN_CHARS = 500;

/**
 * THE SAME ANSWER, ELEVEN TIMES, PAID FOR ELEVEN TIMES.
 *
 * Measured on real runs: 36–75% of a session's tool calls are byte-identical repeats — the same
 * `read_file` of the same span of an unchanged file. Each repeat returns the same bytes and each copy
 * sits in the window costing full price, so the window fills on redundancy, compression fires, and the
 * compressed stub invites the model to re-run the call, which produces another identical copy. That is
 * the loop that cost two real repositories a ZERO: rounds exhausted, no edit ever attempted.
 *
 * The model is NOT wrong to re-ask. Re-reading is what anything does when reality disagrees with what
 * it expected — in the measured case it was hunting a function that exists in a newer version of the
 * library and not at this commit. Refusing the read would only break its pace and teach it nothing. So
 * nothing here blocks a re-read: it removes the DUPLICATE COPIES from the window, which is pure waste.
 *
 * INFORMATION-PRESERVING, therefore unconditional. Compression is rationed behind a budget because it
 * destroys evidence; this destroys none — the bytes are still in the window, in the earlier copy the
 * stub points at — so waiting for the window to fill before reclaiming free space would be backwards.
 *
 * ONLY EVER REWRITES THE NEWER COPY, and that is load-bearing rather than tidy. The first occurrence is
 * left verbatim, so every token before it is untouched and the server's prefix cache still hits. Keeping
 * the NEWEST verbatim instead would rewrite a message that was already sent whole and move every token
 * after it, re-prefilling the prompt on the round that can least afford it.
 */
export function dedupeRepeatedResults(window: Message[]): { count: number; dropped: number; canonical: Set<number> } {
  const firstSeen = new Map<string, number>();
  const canonical = new Set<number>();
  let count = 0;
  let dropped = 0;
  const last = window.length - VERBATIM_TAIL;
  for (let i = 0; i < last; i++) {
    const msg = window[i];
    if (msg.role !== 'user' || !msg.content.startsWith('<tool_response>') || msg.pinned) continue;
    if (msg.content.length < DEDUPE_MIN_CHARS) continue;
    const at = firstSeen.get(msg.content);
    if (at === undefined) { firstSeen.set(msg.content, i); continue; }
    canonical.add(at);
    const was = msg.content.length;
    msg.content = '<tool_response>\n… [identical to the result of this same call earlier in this session '
      + '— the bytes are unchanged and are still above.]\n</tool_response>';
    dropped += was - msg.content.length;
    count++;
  }
  if (count) log('INFO', 'history_deduped', { results: String(count), droppedChars: String(dropped) });
  return { count, dropped, canonical };
}

export function compressOldest(window: Message[], fixedTokens: number, canonical: Set<number> = new Set()): { count: number; dropped: number } {
  const ctx = activeContextTokens() || CONSERVATIVE_CONTEXT;
  const budget = ctx - RESPONSE_RESERVE_TOKENS;
  let total = fixedTokens + window.reduce((n, m) => n + approxTokens(m.content), 0);
  if (budget <= 0 || total <= budget * COMPRESS_ABOVE) return { count: 0, dropped: 0 };

  const target = budget * COMPRESS_UNTIL;
  const last = window.length - VERBATIM_TAIL;
  // "Re-run narrowed if you need the rest" ASKED FOR THE SPIRAL. A model reading that re-runs the
  // call; the call returns the same bytes; the window fills further; this fires again. Say instead
  // what is true and what would actually help: repeating this call cannot produce anything new.
  const note = '\n\u2026 [truncated \u2014 the window was full. Repeating this exact call returns '
    + 'these same bytes. The whole result is in the call list with its id; the full_view tool, ids=<id>, shows it whole.]\n</tool_response>';
  const cutResults = new Set<number>();
  let dropped = 0;
  // The second size runs only when the first was not enough: in a long session the stubs of the first
  // are themselves most of the window (280 results x 2,000 characters = 140k tokens).
  for (const keep of [COMPRESS_TO_CHARS, COMPRESS_HARD_TO_CHARS]) {
    for (let i = 0; i < last && total > target; i++) {
      const msg = window[i];
      if (msg.role !== 'user' || !msg.content.startsWith('<tool_response>') || msg.pinned) continue;
      if (msg.content.length <= keep + note.length) continue;
      // The sole surviving copy of a result that later messages point AT. Truncating it would leave
      // those pointers aimed at a stub, which is the one way this pass could destroy more than it saves.
      if (canonical.has(i)) continue;
      const cut = msg.content.lastIndexOf('\n', keep);
      const was = msg.content.length;
      const before = approxTokens(msg.content);
      msg.content = msg.content.slice(0, cut > 100 ? cut : keep) + note;
      total -= before - approxTokens(msg.content);
      dropped += was - msg.content.length;
      cutResults.add(i);
    }
  }
  const count = cutResults.size;
  if (count) {
    log('INFO', 'history_compressed', {
      results: String(count), droppedChars: String(dropped),
      estTokens: String(Math.round(total)), ctxTokens: String(ctx),
      thresholdTokens: String(Math.round(budget * COMPRESS_ABOVE)),
    });
  }
  return { count, dropped };
}

/**
 * Drop the OLDEST history until the prompt fits the model actually loaded.
 *
 * This replaces a fixed message count, which was the wrong unit in both directions: twenty messages is
 * a third of a 65k window and an overflow of a 32k one, and the preset changes under a running session
 * — the operator swapped gemma@65k for muse@32k mid-work more than once today. A constant chosen for
 * either is wrong for the other, and being wrong upward is not a worse answer, it is a failed call.
 *
 * Two things are never dropped: the SYSTEM message, which carries the tools and the identity and must
 * stay byte-identical for the KV cache, and the volatile turn at the end, which is this round's actual
 * instruction. Everything between them is history, newest first in value, so eviction runs from the
 * front.
 */
/** How many messages the last `trimToContext` evicted (0 = it fit). */
let trimDropped = 0;
export function lastTrimDropped(): number { return trimDropped; }

export function trimToContext(messages: Message[], reservedTokens = 0): Message[] {
  trimDropped = 0;
  const ctx = activeContextTokens() || CONSERVATIVE_CONTEXT;
  // `reservedTokens` is what the request carries OUTSIDE `messages` — the native tool schemas, and the
  // eviction digest that `buildMessages` inserts after the trim.
  const budget = ctx - RESPONSE_RESERVE_TOKENS - reservedTokens;
  if (budget <= 0) return messages;

  const total = (ms: Message[]): number => ms.reduce((n, m) => n + approxTokens(m.content), 0);
  if (total(messages) <= budget) return messages;

  // EVICT IN ONE BITE, NOT ONE MESSAGE PER ROUND — the difference is a 27-SECOND ROUND vs a
  // half-second one, and it is the whole reason a long session felt like it had seized up.
  //
  // The server caches the KV state of the prompt PREFIX and reuses it when the next prompt starts
  // with the same tokens. Dropping the oldest message changes the sequence immediately after the
  // system message, so nothing past it matches and the ENTIRE prompt is processed again from
  // scratch. Trimming to exactly the budget guarantees the next round is over budget again — the
  // window only grows — so it evicts again, and again, and every single round pays a full reprocess.
  //
  // Measured through the gateway on this hardware: 920 prompt tokens → 0.56s, 17,594 → 26.9s. Once a
  // session filled the window (a ticket dump does it in one tool call), every round cost ~27s and the
  // operator saw an agent that "holds for more than a minute" while doing nothing visible.
  //
  // So overshoot deliberately: come down to EVICT_TO of the budget and leave headroom, and the next
  // several rounds append to an unchanged prefix and hit the cache. Same total work evicted, paid
  // once instead of every round. The cost is history dropped slightly earlier than strictly forced —
  // cheap, since it is the oldest history, and the alternative is paying for it in wall-clock forever.
  const EVICT_TO = 0.7;
  const target = Math.floor(budget * EVICT_TO);

  // Index 0 is the system message; the last entry may be the volatile turn. Evict BETWEEN them —
  // the volatile turn is never a candidate. It was, and on a 40k window one 18k-token full_view
  // outlived everything else: "dropped 8, kept 1", the one kept was a <tool_response>, and Qwen's chat
  // template refused the request outright ("no user query found in messages", HTTP 500).
  const head = messages[0];
  const lastMsg = messages[messages.length - 1];
  const tail = messages.length > 1 && lastMsg.role === 'user' && lastMsg.content.startsWith('<session-context>')
    ? [lastMsg] : [];
  const rest = messages.slice(1, messages.length - tail.length);
  const before = approxTokens(head.content) + total(rest);
  let dropped = 0;
  while (rest.length > 1 && approxTokens(head.content) + total(rest) + total(tail) > target) {
    const i = rest.findIndex((m) => !m.pinned);
    rest.splice(i === -1 ? 0 : i, 1);
    dropped++;
  }
  trimDropped = dropped;
  if (dropped) {
    log('INFO', 'window_trimmed', {
      dropped: String(dropped),
      kept: String(rest.length),
      ctxTokens: String(ctx),
      estTokens: String(approxTokens(head.content) + total(rest) + total(tail)),
      wasTokens: String(before),
      targetTokens: String(target),
    });
  }
  return [head, ...rest, ...tail];
}
