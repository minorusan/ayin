# Audit — the agentic turn flow

Scope: `src/agent/*`, `src/llm/*`, `src/tools.ts`, `src/indulge/inject.ts`, `prompts/ayin/*`,
`prompts/tools/*`. Read-only audit; no code was changed.

Evidence is of three kinds and each finding says which:

- **code** — read in the source at the cited location.
- **ran** — reproduced with a script against `dist/`.
- **logs** — aggregated from the local session logs (`llm_usage`, `prompt_coverage`, `tool_call`, …;
  536 logged rounds, 398 tool calls). One machine's sessions, part of them gate/test runs — a sample,
  not a benchmark.

The headline: most of the loop's weight is a stack of home-made compensations for three root causes
the industry already has standard answers for — **tool calls and results are flattened to text**,
**context is rebuilt and re-sent instead of appended**, and **a turn's end is inferred from prose**.
Each compensation is individually reasonable and carries its own measured justification; together they
are what the model has to read every round.

---

## A. Root causes with an industry-standard fix

### A1. Tool calls and results never reach the model as tool calls — `code` — FIXED (native providers)

> Fixed after this audit: native-mode calls and results now go out as `tool_calls` / `role: "tool"`
> (`llm/tool-history.ts`). Nudges and the session-context block are still `user` turns. The text below
> describes the state before the fix.

`LlmMessage` is `{ role, content }` and nothing else (`src/llm/types.ts:20`). On the native path the
runtime returns structured `tool_calls`; the provider renders them back into `<function=…>` text
(`providers/ollama.ts#renderToolCalls`, same in `openai.ts:516`), the loop stores that text as the
assistant message, and the result goes back as a **`user`** message wrapped in `<tool_response>`
(`dispatch.ts:522`). No provider ever sends `assistant.tool_calls` or `role: "tool"`.

Consequences:

- The chat template renders the tool *schemas* in the model's trained format, while every example in
  history shows calls as assistant prose in a different format. History is the strongest few-shot there
  is; it primes the text shape. `unexecutedCallText`, `replyTruncated`, the dialect fallback parse and
  the "invented format" re-ask all exist downstream of this.
- The model's results arrive as *user speech*. "You stopped without a call", nudges, the session
  context and real tool output are all the same role, so the model cannot tell an instruction from data.
- Two or three consecutive `user` turns per round (result → nudge → `<session-context>`), which strict
  alternating templates (Gemma-family) merge or mishandle.

**Industry answer:** round-trip the structured form — `assistant` with `tool_calls`, results as
`role: "tool"` with the call id. Ollama `/api/chat`, the OpenAI API and llama.cpp/vLLM all accept it;
the text contract is the only transport that needs the flattening. Keep the canonical text form as the
*fallback dialect*, not as the loop's native representation.

### A2. A turn's end is inferred from prose, then policed by ~12 detectors — `code`, `logs` — PARTLY FIXED

> After this audit: the discard is gone (a no-call reply is kept and answered, `agent/no-call.ts`), and
> headless skips the prose classifiers. Interactive still classifies prose; forcing a call was probed
> and the local endpoint ignores `tool_choice`. A killed turn is now resumable (`agent/journal.ts`).

A reply with no tool call passes through, in order: truncation re-ask → verify turn → call of truth →
continuation prefill → diagnosis ("picture") handover → invented-format re-ask → report-promise nudge →
discard-and-retry → the clap (`lost.ts`) → deferral nudge → announced nudge (phrase list **plus an LLM
yes/no call**) → unwritten-claim nudge → adoption nudge → `finish` gate → skeptic pass → verification
budget → `Ready for QA` phrase. (`turn.ts`, `reply.ts`, `finalize.ts`.)

- Discard-and-retry rebuilds the *same* context and expects a different reply. The code's own comment
  records 245 discarded rounds in one run. The clap then restarts the turn to break the determinism the
  discard created.
- In the logs: `agent_lost` 224 vs `agent_done` 95; of the losses, 136 are "same call returned the same
  result", 56 "calls in a row were refused" — the guards refusing, the model repeating, the clap firing.
- The verify turn / call of truth: 26 verify turns logged, 19 declined, 5 continued, **0** `call_of_truth`.

**Industry answer:** make "no tool call" unrepresentable instead of interpreting it. `finish` is already
a tool, so every round can be *required* to emit a call: `tool_choice: "required"` on OpenAI-compatible
endpoints, grammar/JSON-schema constrained decoding on llama.cpp/vLLM (and Ollama's `format` schema where
`tool_choice` is unavailable — check the runtime's current support before relying on it). With a call
guaranteed per round, the prose classifiers (`announced.ts`, `deferral.ts`, `clear-picture.ts`, the
report-promise and unwritten-claim checks) have nothing left to classify. Where forcing is impossible,
the standard fallback is one fixed, appended tool-role error ("no call was made; call a tool or
`finish`") — never a silent discard, because an identical prompt is an identical answer.

### A3. Context is rebuilt and re-sent, not appended — `code`, `logs`, `ran`

The prompt is `system` + window + a `<session-context>` block regenerated every round
(`prompt.ts#buildMessages`). The block is placed last to keep the KV prefix stable — correct — but it
means everything in it is **never cached**: it is re-prefilled on every round, and it is not small.

| logged rounds | prefix (est tok) | history | volatile block | volatile share |
|---|---|---|---|---|
| 1–5 | 6,495 | 1,405 | 508 | 5% |
| 11–15 | 3,988 | 17,219 | 5,705 | 23% |
| 26–30 | 4,336 | 34,761 | 10,201 | 22% |

(Figures predate the schema fix: `estTokens` in these logs excludes native tool schemas; newer logs
include them as `schemaEst`, so the two are not directly comparable.)

By round 20+ roughly 10k tokens are reprocessed per round to restate what the history above already
contains. The same tool output can be in the prompt up to **five times**:

1. the `<tool_response>` in the window (`clipForWindow`, 8% of ctx),
2. `evidenceBlock()` — the same result, whitespace-flattened (`dispatch.ts:555`; this destroys Python
   indentation and line structure), up to 10% of ctx,
3. `gatheredFacts` — every `explore` result **whole**, unbounded, every round (`prompt.ts:156`),
4. the call ledger — head 10 + signal 20 + tail 10 lines per call, 14k + 9k chars
   (`ledger.ts`; the budgets are constants, not scaled to the window: ~6k tokens ≈ 37% of a 16k window),
5. the pinned `full_view` sheet (40–60% of ctx).

The ledger, evidence block, facts list, blocked-calls list and rejected-directions list were each added
because compression/eviction had destroyed something the model then re-fetched. They are five separate
memories guarding against the window's own lossy passes.

**Industry answer:** an append-only transcript plus *one* lossy mechanism.
- Tool-result clearing: replace old results with a stub **once**, oldest first, when a threshold is
  crossed (what `compressOldest` already does) — and stop there. No parallel copies.
- Compaction: when clearing is not enough, summarise the transcript into one message and continue
  (`summary.ts#updateSummary` exists and is disabled as "hallucinating"; the fix is a structured
  compaction prompt over the transcript, not removing compaction).
- Durable notes the *model* writes (a scratch file / todo tool), instead of a harness-derived digest
  re-sent each round.
- Anything that must persist is appended once as a message, where the cache keeps it.

### A4. Eviction busts the prefix cache every round once it engages — `ran` — FIXED

`trimToContext` (`window.ts:321`) evicts from a **copy** and returns it; `conversationWindow` is never
shortened. Its comment promises "evict in one bite so the next several rounds hit the cache". Simulated
against `dist/` (20 seeded exchanges, +1 per round, 16k window): the first kept message moved in
**11 of 11** consecutive rounds — the full prompt is re-prefilled every round, the exact 27-second-round
failure the comment describes. Compression runs first and is written back, so this only bites when
compression cannot reach the target (large non-tool messages, pinned sheet, long sessions) — but that is
precisely the long session it was written for. **Fixed:** `buildMessages` writes the eviction back;
gated in `check:gates`.

### A5. Tool catalogue: paid for every request, mostly unused, and not counted — `code`, `logs`

- `tools.ts` documents 28 schemas = 27.5k chars ≈ 7.6k tokens, and that `prompt_coverage` never sees
  them. Interactive mode sends all of them; with the default `num_ctx` of 16,384 that is ~7.6k schema
  + ~3.6k system prompt ≈ **two thirds of the window before the task**.
- Usage over 398 logged calls: `finish` 114, `read_file` 96, `bash` 82, `write_file` 28,
  `str_replace` 21, `full_view` 12 — then `grep` 2, `find_files` 2, `explore` 2, `expand_method` 1,
  `corpus_search` 1. Thirty-odd tools account for under 10% of calls.
- Because schemas are outside `promptChars`, the chars-per-token calibration (`manager.ts#noteTokenRatio`)
  computes ~2.08 and rejects it as implausible: 365 rejections, measured successfully in 1 session. The
  budget therefore runs permanently on the fallback of 3 — the fix its own comment describes is dead on
  the native path. **Fixed:** schemas are counted in the ratio, the budget and `prompt_coverage`
  (`schemaEst`); a real headless run calibrated at 3.79 on round 3. The catalogue's size itself is not
  addressed.

**Industry answer:** a small always-on core (read, edit, write, shell, search, finish) and *deferred*
tools discovered on demand (a tool-search tool, or skill-style progressive disclosure: one line each,
schema loaded when chosen). `WORK_TOOLS` is this idea, applied only to headless. Count schema tokens in
the budget — the server's `prompt_eval_count` already includes them.

---

## B. RAG utilisation

- **It is barely exercised** — `logs`: 1 `corpus_search` and 2 `explore` calls in 398. Prompt-level
  injection is opt-in (`/embed`), so on a default session retrieval contributes nothing while its two
  tool schemas and three system-prompt bullets are paid every round.
- **The corpus is LLM-written Q&A about the code, not the code** (`inject.ts`) — every hit ends "Notes
  from an earlier pass, not the code. Verify anything you act on", so a hit costs a read anyway. Index
  staleness is handled by labelling ("history, never cite"), i.e. stale chunks still spend tokens.
- **Retrieval is name-gate → cosine → optional reranker**; there is no BM25 leg and no rank fusion. The
  code's own measurement (recall@10 20% raw, 55% with a model-rewritten query) is the classic symptom of
  dense-only retrieval over identifier-heavy text.
- **Injected once, re-sent every round** — the `<corpus>` block (up to 8 chunks) lives in the volatile
  tail for the whole turn (A3).
- `QUERY_PROMPT` in `inject.ts` is an inline prompt, against CLAUDE.md §3.

**Industry answer:** for a coding agent the settled default is *agentic search* (grep/glob/read, which is
what this model already does 96% of the time) with retrieval as a tool, not a pre-injected block. If the
corpus stays: hybrid BM25 + dense with reciprocal-rank fusion, AST-aware code chunks with a contextual
header (file, enclosing symbol) rather than generated Q&A, reranker on by default, and results appended
once as a tool result.

---

## C. Prompts

`system.txt` is 10.6k chars (~3.6k tokens) against the repo's own §3a ("every character costs").

- **Restatement.** "Do not re-read / re-run to see a result again" appears 2× in `system.txt`, again in
  `callLedger.txt`, `fullView.txt`, `full_view` tool text and every compression stub. `str_replace` vs
  `write_file` 3×. "Only `finish` ends a task / describing is not doing" in the opening, in `finish.txt`
  and in `verifyTurn.txt`.
- **Emphasis budget.** §3a allows three markers per prompt; `system.txt` has a dozen-plus capitalised emphasis words.
- **Instructions that contradict the tool set.** The headless work set (`WORK_TOOLS`) omits `full_view`,
  `grep`, `find_files`, `find_references` and `ayin_help`, yet the same `system.txt`, the ledger and the
  compression stubs instruct the model to call them. The call still executes if emitted, but on a native
  runtime an undeclared tool is the one the template never showed.
- **Contradictory exits.** "A task ends only when you call `finish`" vs "End your final message with the
  exact phrase *Ready for QA*" vs "NEVER end on silence while work remains" vs brevity's "State the
  result, then stop."
- **Pressure lines.** `[URGENT: … Write your final answer now.]` (`prompt.ts:206`) — the file's own
  comment says this nudge "bought rushed conclusions", and it is kept for capped runs.
- **Process narration as instruction.** The second paragraph explains the clip/ledger/`full_view`
  machinery to the model. It is there because of A3; with an append-only transcript it is deletable.
- **Guidance not followed.** The 12-bullet "Tool selection order" is not reflected in the logged tool
  mix (A5) — it is cost without measured effect.
- **Sampling.** `ollama.ts` defaults to temperature 0.7 for a tool-calling loop while several loop
  comments reason about "a temperature-zero model"; the two halves of the design assume different models.

---

## D. Smaller items

- `generate` uses `stream: false` (`ollama.ts`). The 20-minute undici timeout workaround, the wait
  narrator and "is it hung or thinking" instrumentation exist because nothing streams. Streaming also
  allows aborting a reply the moment it is recognisably off-format.
- 33 of 39 `llmCall`/`llmChat` call sites set no purpose; they all log as `sub-call`, so per-turn side
  cost (goal derivation, triage, query rewrite, critic, `stoppedShort`) cannot be separated in the logs.
- `prompt_coverage` logged `ctxTokens: 0` on 305 of 536 rounds — the window was unknown and budgets fell
  back to 16k while the system prompt asserted a size. (Part of these are gate runs; worth confirming on
  a real session.)
- `ollama.ts` DEFAULT_CTX comment still describes "a 12-message window, each tool result clipped to 16K
  chars" — neither is true any more.

---

## E. Order of work, by leverage

1. **A1** structured tool messages end to end. Removes the cause of most format guards.
2. **A2** require a tool call per round where the runtime can; one appended error where it cannot.
3. **A4** write the eviction back — a one-function bug fix.
4. **A5** defer non-core tools in interactive mode too; count schemas in the budget.
5. **A3** collapse evidence/facts/ledger into the transcript + clearing + compaction; then delete the
   corresponding prompt text (**C**).
6. **B** decide whether the corpus earns its place; if yes, hybrid retrieval over code chunks.

1–2 should be measured on the existing replay/benchmark harness before 5, because 5 removes machinery
whose need they are expected to eliminate — verify that expectation rather than assume it.
