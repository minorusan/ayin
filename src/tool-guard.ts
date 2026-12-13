/**
 * Tool guard — repeat, refusal and polling policy for one turn.
 *
 * THE BUG THIS EXISTS FOR. The old duplicate detector answered every repeat with the same warning
 * and let the model try again. A model that is stuck does not learn from a transient
 * `<tool_response>`: it re-emits the identical call, gets the identical warning, and the transcript
 * fills with `[Loop detected: status called again with same params]` five times in a row while two
 * background tasks sit there running. The warning was advice, and advice is not a rule.
 *
 * READS ARE NOT REFUSED. A repeat of a read-only tool always runs — it costs milliseconds, and refusing it
 * cost real fixes: "read it again to check the change" was answered with "use the result already in your
 * context", which was the result from before the change. Those calls get a note that counts the repeat and
 * names the cached file, and never a block. Everything with a side effect keeps the ladder below.
 *
 * SO REFUSALS ESCALATE, AND THEY PERSIST. A second identical call is not warned — it is BLOCKED for
 * the rest of the turn, and the block is written into the SYSTEM PROMPT every round
 * (`guardDirective()`), where the model cannot scroll past it. Same for a call the user denied: once
 * denied, that exact call is dead for the turn. Nothing is forgotten between rounds.
 *
 * POLLING IS THE ONE LEGITIMATE REPEAT. Checking on a backgrounded task IS calling the same tool
 * with the same parameters, on purpose — blocking it would be wrong. So pollable tools keep working,
 * but rate-limited: identical polls closer together than `pollMinIntervalMs` still run (a local
 * status read is free) and come back with an explicit "do not poll again for N s — do other work or
 * say you are waiting", and past `pollMaxPerTurn` they stop entirely. The model is told which
 * regime it is in, in words, every time.
 *
 * IN-TURN STATE ONLY. This is a per-turn budget, not durable state: a new user turn is a new
 * intention and starts clean (`guardBeginTurn`). Nothing here needs to survive a restart, so nothing
 * here pretends to persist.
 */

import { statSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { getConfig } from './prompts.js';
import { log } from './log.js';

/** Tools whose whole job is to be called again — repeats are the feature, not the failure. */
const POLLABLE = new Set(['status']);

/**
 * Tools that cannot change the working tree. INVERTED on purpose: anything absent from this list may
 * have written something, including `bash`, which can do anything.
 *
 * Lives here rather than in `explore/cache.ts` because two lists of "what is read-only" diverge, and the
 * divergence shows up as a stale cache pointing at line numbers that moved. The explore cache imports it.
 */
export const TREE_SAFE = new Set([
  'read_file', 'read_files', 'grep', 'find_files', 'list_dir', 'explore', 'corpus_search', 'docs_search',
  'prefab_inspect', 'animator_inspect', 'ayin_help', 'status', 'jira', 'jira_ticket', 'sentry',
  'slack', 'web_search', 'web_fetch', 'look', 'load_tools', 'test_connectors',
]);

/**
 * Tools whose identical repeat is NEVER refused — only annotated.
 *
 * THE LADDER BELOW WAS CASTRATING WORKING RUNS. A second identical read cost a whole LLM round and came
 * back with prose instead of bytes, and a third was dead for the turn — so "read it again to check the
 * fix", "re-grep after the build", "look at the file the ledger says I already read" all hit a wall whose
 * suggested alternative ("use the result already in your context") was the stale result. The cost of a
 * repeated read is milliseconds; the cost of a refused one is a fix that does not happen. That asymmetry
 * is the whole argument.
 *
 * So these run every time, with a note that gets progressively blunter, and nothing here is ever written
 * into the blocked list. A genuine loop stays VISIBLE (the note counts it, and the loop nudge in agent.ts
 * still fires) without any data being withheld.
 *
 * `jira`, `sentry`, `slack` and `web_search` are deliberately NOT here even though they read: the first
 * three are agentic loops (jira can comment on a ticket), and all four cost money or quota per call.
 * Repeating those is not free, so they keep the ladder.
 */
const REPEATABLE_READS = new Set([
  'read_file', 'read_files', 'grep', 'find_files', 'list_dir', 'explore', 'corpus_search', 'docs_search',
  'prefab_inspect', 'animator_inspect', 'jira_ticket', 'ayin_help',
]);

/** Where the note changes tone. Blunter, never a refusal. */
const READ_NOTE_FIRM = 6;
const READ_NOTE_BLUNT = 9;

/**
 * Calls whose REPEAT IS THE POINT, and which must never be rate-limited either.
 *
 * `entangle op=next` drives the implementation loop: the same call returns a DIFFERENT type each time,
 * because the answer is a function of what has landed since. The repeat guard read it as a loop and
 * blocked it — measured, and it destroyed a run: the model spun hunting for a call the guard would accept,
 * burned every round, and finally emitted malformed XML. Polling a task is rate-limited because a poll
 * costs a task nothing; this costs a step, so it is exempt outright.
 */
const IDEMPOTENT_DRIVERS: Array<{ tool: string; when: (p: Record<string, string>) => boolean }> = [
  { tool: 'entangle', when: (p) => (p.op ?? '').trim().toLowerCase() === 'next' },
];

function isDriver(name: string, params: Record<string, string>): boolean {
  return IDEMPOTENT_DRIVERS.some((d) => d.tool === name && d.when(params));
}

export interface GuardDecision {
  /** Whether the call should actually execute. */
  allow: boolean;
  /** Text to append to the result (when allowed) or to feed back as the result (when not). */
  note?: string;
  /** Short label for the transcript, e.g. "blocked (3rd identical call)". */
  label?: string;
  /**
   * SERVE THE EARLIER RESULT INSTEAD OF RUNNING THIS.
   *
   * Set only where the guard has already PROVEN the answer cannot have changed: the call's witness
   * (`mtime:size`) is identical, no mutation epoch has been bumped since, and the target has not been
   * read since. Those are the same three conditions the staleness branch above tests for — this is
   * simply what to do when all three say "nothing moved".
   *
   * Until now that case re-ran the tool and appended "nothing it reads has changed since the first
   * one, so this is the same answer". Which is true, and is a sentence that costs a 200 KB grep.
   */
  serveCached?: boolean;
}

interface CallState {
  count: number;
  lastAt: number;
  /** What the call's target looked like when it last ran — see `witnessOf`. */
  witness: string;
  /** The mutation epoch at that moment, for calls whose target is not one file. */
  epoch: number;
  /** The read epoch at that moment — see `guardNoteRead`. */
  readEpoch: number;
}

const calls = new Map<string, CallState>();

/**
 * WHY A REPEAT IS SOMETIMES THE RIGHT CALL.
 *
 * The escalation above is written for a model that is stuck, and it was blocking a model that was
 * WORKING: read a file, fix it, read it again to check the fix — the third read is the same call with the
 * same parameters, and it was refused with "the answer will not change by asking again". The answer had
 * changed. That refusal cost real fixes, because the alternative offered ("use the result already in your
 * context") is the STALE result.
 *
 * So a repeat is judged against the world, not only against the transcript, by two signals:
 *
 *   · the WITNESS — mtime and size of the file the call names. Exact, and it catches a change made by
 *     anything at all: another tool, a build, the operator in their editor, git.
 *   · the EPOCH — a counter bumped whenever ayin's own edit tools write a file. This is what covers the
 *     calls whose target is not a single file (a grep over a directory, a find).
 *
 * `bash` deliberately does NOT bump the epoch. A build or a test run mutates plenty, but letting it lift
 * the block would re-open the loop this guard exists to close — `npm test` five times in a row, each run
 * excusing the next. A bash repeat still lifts when the FILE it names changed, which is the honest signal.
 *
 * A user DENIAL is never lifted by either. That was a decision about permission, not about freshness.
 */
let mutationEpoch = 0;

/** Who caused each bump, so a call cannot lift its own block. Bounded — a turn does not make 200 writes. */
const bumps: Array<{ epoch: number; key: string }> = [];
const BUMPS_KEPT = 200;

/**
 * Bumped by the agent loop after any tool that is not `TREE_SAFE` succeeds — `bash` included, because a
 * shell command can write anything and pretending otherwise is what left a re-grep blocked after a build.
 *
 * `key` is the call that caused it. A bump only lifts blocks on OTHER calls: without that, `npm test`
 * would excuse its own repeat and the identical-command loop this guard exists to close would reopen.
 */
export function guardNoteMutation(tool: string, paths: string[], key = ''): void {
  mutationEpoch++;
  bumps.push({ epoch: mutationEpoch, key });
  if (bumps.length > BUMPS_KEPT) bumps.splice(0, bumps.length - BUMPS_KEPT);

  /**
   * A WRITE MUST NOT LIFT ITS OWN REPEAT BY CHANGING THE FILE IT WRITES.
   *
   * `filesWritten` below already excludes the call's own bump — `b.key !== key` — but `fileChanged`
   * did not, and `write_file` mutates its own target by definition. So after every write the witness
   * differed from the one recorded before it, the guard read that as "the world moved", reset the
   * counter to 1, and the ladder could never advance. The escalation was unreachable for exactly the
   * calls it exists for.
   *
   * MEASURED, and it is why this is here: a subagent wrote the same `index.html` twelve times running —
   * byte-identical, `md5` unchanged across the whole stretch — with 21 `guard_repeat_allowed_stale`
   * events all giving the reason "the file it reads has changed since". It had reached 89 rounds and
   * was not going to stop on its own.
   *
   * So the stored witness is refreshed to what the call itself just produced. A LATER change by anything
   * else still differs from it and still counts as the world moving; the call's own effect no longer
   * does.
   */
  if (key) {
    const prior = calls.get(key);
    if (prior) prior.witness = witnessOfKeyTargets(paths);
  }
  log('INFO', 'guard_mutation_noted', { tool, epoch: String(mutationEpoch), paths: paths.slice(0, 3).join(',') });
}

/** The witness of the first real path this call touched — the same shape `witnessOf` produces. */
function witnessOfKeyTargets(paths: string[]): string {
  for (const p of paths) {
    if (!p?.trim()) continue;
    const w = witnessOf({ path: p });
    if (w) return w;
  }
  return '';
}

/**
 * What the call's target looks like right now: `mtime:size`, or `missing`, or '' when the call names no
 * path at all. Two calls with the same witness are asking the same question of the same bytes.
 */
/** Above this a file is not window material; mtime:size stays the honest answer rather than a slow lie. */
const WITNESS_HASH_MAX_BYTES = 2 * 1024 * 1024;

function witnessOf(params: Record<string, string>): string {
  const raw = params.path ?? params.file ?? '';
  if (!raw.trim()) return '';
  const abs = isAbsolute(raw) ? raw : resolve(process.cwd(), raw);
  try {
    const st = statSync(abs);
    // A directory's own mtime moves when entries are added or removed — weaker than a file's, and still
    // the difference between "the folder I searched is the folder I searched" and a guess.
    if (st.isDirectory()) return `dir:${Math.floor(st.mtimeMs)}`;
    // ── CONTENT, NOT mtime ──────────────────────────────────────────────────────────────────────
    //
    // `mtime:size` answers "was this file touched", and the question is "did these bytes change". The
    // two part company constantly and in both directions:
    //
    //   FALSE MOVE — the comment above `guardNoteMutation` records a subagent writing the same
    //   `index.html` twelve times, byte-identical, md5 unchanged, and the guard reporting the world had
    //   moved 21 times. Measured again on another run: 152 `guard_repeat_allowed_stale`, on a run whose
    //   281 bash calls were `python -c` probes churning __pycache__ mtimes across the tree. Every one of
    //   those excused a repeat the guard existed to stop.
    //
    //   FALSE STILLNESS — the dangerous one. A one-character `sed -i` preserves size, and within one
    //   millisecond preserves the floored mtime too. The guard then swears nothing changed while the
    //   file underneath has, which is exactly the third-party edit a re-read is FOR.
    //
    // Source files are kilobytes; hashing one costs microseconds and no context at all. Above the cap a
    // file is not something an agent reads into a window anyway, and mtime:size remains the honest
    // fallback rather than a lie about having hashed it.
    if (st.size > WITNESS_HASH_MAX_BYTES) return `big:${Math.floor(st.mtimeMs)}:${st.size}`;
    return `h:${createHash('sha1').update(readFileSync(abs)).digest('hex').slice(0, 16)}`;
  } catch {
    return 'missing';
  }
}
/**
 * A READ IS ALSO THE WORLD MOVING — because what the agent has read now decides whether an edit runs.
 *
 * `readGuard` refuses an edit to a region that was never returned by a read, and the prescribed recovery
 * is: read the right lines, then make THE SAME CALL again. To this guard that retry looked byte-identical
 * to the refused attempt, with no witness change (the refusal wrote nothing) and no epoch bump (a read is
 * TREE_SAFE) — so it was skipped as a repeat and then blocked, and the edit never landed. Observed on a
 * live run: read → grep → str_replace refused → read the right window → `skipped (identical repeat)` →
 * `blocked (3 identical calls)` → "Done", file unchanged.
 *
 * So a read of the file a call targets lifts that call's ladder, exactly as a write does. This cannot be
 * used to loop: after the retry runs, another identical call with no further read in between is blocked
 * again, and the "wrong old_str retried verbatim" loop — the case this guard was built for — has no read
 * in between and is still caught.
 */
const readsAt = new Map<string, number>();
let readEpoch = 0;

/** The absolute form of the path a call names, matching `witnessOf` so the two agree on identity. */
function absPath(raw: string): string {
  if (!raw.trim()) return '';
  return isAbsolute(raw) ? raw : resolve(process.cwd(), raw);
}

/** Called by the agent loop after a read-only tool that names a path succeeds. */
export function guardNoteRead(paths: string[]): void {
  const abs = paths.map(absPath).filter(Boolean);
  if (!abs.length) return;
  readEpoch++;
  for (const p of abs) readsAt.set(p, readEpoch);
  log('INFO', 'guard_read_noted', { epoch: String(readEpoch), paths: abs.slice(0, 3).join(',') });
}

/** Every path a call targets, for the read-lift check. Mirrors the mutation hook's list. */
function targetsOf(params: Record<string, string>): string[] {
  return [params.path, params.file, params.to].filter((p): p is string => Boolean(p)).map(absPath).filter(Boolean);
}

const blocked = new Map<string, string>(); // key → why
let denied = new Map<string, string>();    // key → what the user refused

export function callKey(name: string, params: Record<string, string>): string {
  const p = Object.entries(params)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('|');
  return `${name}|${p}`;
}

/** Reset for a new user turn. */
export function guardBeginTurn(): void {
  calls.clear();
  blocked.clear();
  readsAt.clear();
  denied = new Map();
  // The epoch is NOT reset: it counts writes, and a turn boundary does not un-write them. Resetting it
  // would only matter if a stale CallState survived the turn, and none does.

}

/** Remember that the user refused this exact call — it must not be attempted again this turn. */
export function guardNoteDenied(name: string, params: Record<string, string>): void {
  const key = callKey(name, params);
  denied.set(key, name);
  log('INFO', 'guard_denied_recorded', { tool: name });
}

const preview = (params: Record<string, string>): string =>
  Object.entries(params).map(([k, v]) => `${k}=${v.length > 40 ? `${v.slice(0, 37)}…` : v}`).join(', ');

/**
 * Decide what happens to this call. Call it once per tool call, before execution.
 *
 * The returned `note` is written for the MODEL, not the user: it says what happened, why, and what
 * to do instead — a refusal with no alternative is what produces the next identical attempt.
 */
export function guardCheck(name: string, params: Record<string, string>): GuardDecision {
  const key = callKey(name, params);

  // Before anything else: a driver's repeat is its purpose, and no policy below applies to it.
  if (isDriver(name, params)) return { allow: true, label: 'next step' };

  if (denied.has(key)) {
    return {
      allow: false,
      label: 'blocked (already denied by the user)',
      note: `BLOCKED. You already called ${name}(${preview(params)}) this turn and the user DENIED it. `
        + `A denial is final for this turn — do not call it again in any form. Either achieve the goal a `
        + `different way with the tools you have, or stop and tell the user what you need from them.`,
    };
  }

  const now = Date.now();
  const witness = witnessOf(params);
  const prior = calls.get(key);

  /**
   * THE WORLD MOVED, so this is a new question rather than a repeat.
   *
   * Checked BEFORE the block above on purpose: a block set three rounds ago was about a file that has
   * since been edited, and keeping it would be the guard insisting on a stale answer. The counter resets
   * too — the escalation should start over for the new state of the file, not resume mid-ladder.
   */
  if (prior) {
    const fileChanged = witness !== '' && prior.witness !== '' && witness !== prior.witness;
    const filesWritten = bumps.some((b) => b.epoch > prior.epoch && b.key !== key);
    /**
     * A READ NEVER LIFTS A READ.
     *
     * The lift exists so an EDIT can retry after re-reading the lines it was refused for. But
     * `guardNoteRead` fires after every TREE_SAFE call that names a path — including the read itself —
     * so for a read of the same file the condition is SELF-SATISFYING: call 1 bumps the epoch, call 2
     * sees "you have READ the file since", restarts the ladder at 1, and bumps the epoch again for
     * call 3. The read ladder below could therefore never reach even its first note.
     *
     * Measured on a real run: 27 reads of one 2,300-line file across 42 minutes, returning to
     * the same three neighbourhoods, with 29 `guard_repeat_allowed_stale` and not one read note. The
     * edit case this was built for is untouched — an edit is not a repeatable read.
     */
    const readSince = !REPEATABLE_READS.has(name)
      && targetsOf(params).some((p) => (readsAt.get(p) ?? 0) > prior.readEpoch);
    if (fileChanged || filesWritten || readSince) {
      calls.set(key, { count: 1, lastAt: now, witness, epoch: mutationEpoch, readEpoch });
      const wasBlocked = blocked.delete(key);
      const why = fileChanged ? 'the file it reads has changed since'
        : filesWritten ? 'files have been written since'
        : 'you have READ the file since, which is what an edit needs and is why the earlier attempt was refused';
      log('INFO', 'guard_repeat_allowed_stale', { tool: name, reason: why, unblocked: String(wasBlocked) });
      return {
        allow: true,
        label: fileChanged ? 'allowed (target changed)' : filesWritten ? 'allowed (files written since)' : 'allowed (read since)',
        note: `\n\n[This repeats an earlier call, and it ran because ${why} — the earlier result is stale. `
          + `Nothing else about the repeat policy has changed: an identical call with nothing changed in between is still blocked.]`,
      };
    }
  }

  const why = blocked.get(key);
  if (why) {
    return {
      allow: false,
      label: 'blocked (repeat)',
      note: `BLOCKED. ${why} This exact call is disabled for the rest of this turn — nothing it reads has changed since. `
        + `Use what is already in your context, take a materially different approach, or answer with what you have. `
        + `If you CHANGE the file first, reading it again is allowed.`,
    };
  }

  const state = prior ?? { count: 0, lastAt: 0, witness, epoch: mutationEpoch, readEpoch };
  const sinceMs = state.lastAt ? now - state.lastAt : Infinity;
  state.count++;
  state.lastAt = now;
  state.witness = witness;
  state.epoch = mutationEpoch;
  state.readEpoch = readEpoch;
  calls.set(key, state);

  // First time — nothing to police.
  if (state.count === 1) return { allow: true };

  // ── a read repeats: annotated, never refused ────────────────────────
  if (REPEATABLE_READS.has(name)) {
    log('INFO', 'guard_read_repeat', { tool: name, count: String(state.count) });

    /**
     * IF NOTHING MOVED, THE ANSWER IS ALREADY ON DISK — hand it over rather than earning it again.
     *
     * Reaching here means every staleness test above came back false: the witness is unchanged, no
     * mutation has been noted since, and nothing has read the target since. The guard has therefore
     * already proven this call returns what the last one returned. Re-running it buys nothing and
     * costs whatever the tool costs — a re-grep of a large tree, a second `explore`, a web search.
     *
     * AND IT RESOLVES THE CACHE-VERSUS-FILE PROBLEM the note below was written around. The note has to
     * warn the model off the cached snapshot because a snapshot can be stale and the file is what is
     * true NOW. Here they are the same thing, provably, so there is nothing to choose between: the
     * agent gets the answer, and it is current.
     *
     * Only for `TREE_SAFE` reads. A `POLLABLE` repeat is asking whether the world changed, which is
     * the one question a cache must never answer.
     */
    if (TREE_SAFE.has(name)) {
      return {
        allow: true,
        serveCached: true,
        label: `repeat ${state.count} — served from cache`,
        note: `\n\n[Identical call ${state.count} of ${name}(${preview(params)}) in this turn. Nothing it reads `
          + `has changed since the last one — witness unchanged, no writes since — so this IS that result, `
          + `returned without running the tool again. If you need the state AFTER an edit, edit first: a `
          + `write makes the next call run for real.]`,
      };
    }
    /**
     * The note must not send it to the CACHE instead of the file. Measured on the first live run of this
     * policy: told the cache held the result, the model read `t3-read_file.txt` — a snapshot of what that
     * call returned — when what it wanted was the file's current state. The cache is for a result that has
     * scrolled out of context; the file is for what is true now, and the wording has to separate them.
     */
    const tail = state.count >= READ_NOTE_BLUNT
      ? `Nothing it reads has changed. Answer with what you have, or take a genuinely different approach — `
        + `a tenth identical call returns this same thing again.`
      : state.count >= READ_NOTE_FIRM
        ? `Nothing it reads has changed since the first one, so this is the same answer. If an earlier result `
          + `scrolled out of your context, the call list above names its cached file.`
        : `Its result is already in your context. This call is how you get the CURRENT state, which is the `
          + `right move after an edit; for a result that scrolled away, the call list names its cached file.`;
    return {
      allow: true,
      label: `repeat ${state.count}`,
      note: `\n\n[This is identical call ${state.count} of ${name}(${preview(params)}) in this turn. ${tail}]`,
    };
  }

  // ── polling: allowed, rate-limited, capped ──────────────────────────
  if (POLLABLE.has(name)) {
    const maxPolls = getConfig('pollMaxPerTurn', 6);
    const minInterval = getConfig('pollMinIntervalMs', 15_000);
    if (state.count > maxPolls) {
      blocked.set(key, `You polled ${name} ${state.count - 1} times in this turn (the cap is ${maxPolls}).`);
      log('WARN', 'guard_poll_capped', { tool: name, count: String(state.count) });
      return {
        allow: false,
        label: `blocked (poll cap ${maxPolls})`,
        note: `BLOCKED. You have polled ${name} ${state.count - 1} times this turn — that is the cap. `
          + `Stop polling. Either continue with other work while the task runs, or tell the user plainly that `
          + `it is still running and what you will do when it finishes. Its result will arrive on its own.`,
      };
    }
    if (sinceMs < minInterval) {
      const waitS = Math.ceil((minInterval - sinceMs) / 1000);
      log('INFO', 'guard_poll_throttled', { tool: name, count: String(state.count), sinceMs: String(Math.round(sinceMs)) });
      return {
        allow: true,
        label: `poll ${state.count} (too soon)`,
        note: `\n\n[POLLING NOTICE: this is poll ${state.count} of ${maxPolls}, ${Math.round(sinceMs / 1000)}s after the last one. `
          + `Do NOT poll ${name} again for at least ${waitS}s. If the task is still running, either do other useful `
          + `work now or tell the user you are waiting — a completed background task reports itself automatically.]`,
      };
    }
    return { allow: true, label: `poll ${state.count}`, note: `\n\n[POLLING NOTICE: poll ${state.count} of ${maxPolls}.]` };
  }

  // ── everything else: ANNOTATED, NEVER REFUSED ───────────────────────
  //
  // A REPEAT IS A SYMPTOM, AND REFUSING IT TREATS THE SYMPTOM. The reason a model runs the same call
  // twice is almost always that it cannot see what the call returned the first time: the result went
  // into the history, the history was compressed to fit the window, and what survived in the ledger was
  // the first line of the output clipped to a hundred characters. Refusing the repeat left it with no
  // way to remember the answer AND no way to fetch it — so it guessed, or gave up, or said it had done
  // something it had not.
  //
  // The ledger now carries the first ten lines of every call's output for the whole turn
  // (`agent.ts#renderCallLedger`), which is the actual fix: a model that can see the answer has no
  // reason to ask again. What is left here is a NOTE — the answer it already has, and where the rest of
  // it lives — attached to a call that runs anyway.
  //
  // AND SOMETIMES IT GENUINELY NEEDS THE REPEAT. "Has the server come up yet", "does the test pass now",
  // "did that write land" are the same call twice on purpose, and only the second answer is the useful
  // one. A guard cannot tell those from a loop without knowing what changed, and it does not.
  log('WARN', 'guard_repeat_warned', { tool: name, count: String(state.count) });

  return {
    allow: true,
    label: `repeat ${state.count}`,
    note: `\n\n[REPEAT ${state.count}: you have already run ${name}(${preview(params)}) with these exact parameters `
      + `this turn, and nothing it reads has changed since. Its answer, and the file holding its full output, are in `
      + `the call ledger below. `
      + `Running it again is allowed and has just been done — but if the answer was not what you needed, the same `
      + `parameters will not produce a different one; change them, or change the approach.]`,
  };
}

/**
 * The blocked-call list for the system prompt — this is what makes a refusal STICK.
 *
 * A tool result is one message in a window that scrolls; a system-prompt line is present in every
 * single round. Anything the guard has killed is named here for as long as the turn lasts.
 */
const DIRECTIVE_MAX = 8; // the list is a reminder, not a transcript — it must not crowd out the prompt

export function guardDirective(): string {
  if (blocked.size === 0 && denied.size === 0) return '';
  const lines: string[] = [];
  if (denied.size > 0) {
    lines.push('The user DENIED these calls. They are final — never attempt them again in this turn:');
    for (const [key] of [...denied].slice(0, DIRECTIVE_MAX)) {
      lines.push(`  - ${key.split('|')[0]}(${key.split('|').slice(1).join(', ').slice(0, 120)})`);
    }
  }
  if (blocked.size > 0) {
    lines.push('These calls are BLOCKED for the rest of this turn (repeated identically, or polled past the cap).');
    lines.push('Calling any of them again is wasted and will be refused — change approach or answer with what you have:');
    for (const [key, why] of [...blocked].slice(0, DIRECTIVE_MAX)) lines.push(`  - ${key.split('|')[0]}: ${why}`);
  }
  const shown = Math.min(denied.size, DIRECTIVE_MAX) + Math.min(blocked.size, DIRECTIVE_MAX);
  const total = denied.size + blocked.size;
  if (total > shown) lines.push(`  (+${total - shown} more blocked call(s) not listed)`);
  return lines.join('\n');
}

/** How many distinct calls are currently blocked — for logging and the status line. */
export function guardBlockedCount(): number {
  return blocked.size + denied.size;
}

// ── identical OUTPUT, not identical parameters ───────────────────────────────────────────────────

/**
 * Refuse a call that has returned THE SAME BYTES too many times running.
 *
 * Everything above this line keys on the call: same tool, same parameters, and a witness of the file it
 * names. That is blind in exactly the case that burned four hours. Measured on a real run with a
 * healthy context (48.6% used, no window trimmed, half the budget free): 573 rounds, 561 bash calls,
 * ZERO edits, and 372 of those calls were `git status --short && git diff --stat` returning "(no
 * output)" every single time. 196 repeat warnings, 196 allowed. The guard could not object because
 *
 *   - the parameters DID vary — `git status && git diff`, `git status; git diff`, plus an `ls` tacked
 *     on — so a parameter key saw four different calls, not one loop;
 *   - `git status` names no path, so `witnessOf` returns '' and the content witness has nothing to
 *     hash. Step 2's fix covers file calls and cannot see a pathless command at all.
 *
 * The output does not have that problem. A call that returns the same bytes it returned last time has
 * told the agent nothing, whatever its parameters said, whatever it names.
 *
 * AND IT PERMITS THE LEGITIMATE REPEAT FOR FREE — which is the reason the guard above allows rather
 * than blocks. "Has the server come up", "does the test pass now", "did that write land" are the same
 * call twice on purpose, and the second answer is the useful one BECAUSE IT DIFFERS. Different bytes
 * reset the counter. Only a call that is genuinely telling the agent nothing new is refused.
 */
/**
 * Keyed by tool AND the output's own hash, counting every occurrence in the turn.
 *
 * The first cut keyed on the tool alone and compared only against the PREVIOUS result, which made it
 * blind to the exact shape it was built for. Measured: 25 refusals on a real run, ZERO on
 * the other run — the one with 372 identical `git status` calls — because it interleaves. One
 * `pytest` between two `git status` calls reset the counter, forever. Consecutiveness was never the
 * property that mattered; RECURRENCE is.
 */
const outputSeen = new Map<string, { run: number; epoch: number }>();

/** Two identical answers are a confirmation. The third is a loop. */
const IDENTICAL_OUTPUT_MAX = 2;

/** Never refused: the exit, and anything whose whole job is to change the world. */
const NEVER_STALE = new Set(['finish', 'write_file', 'str_replace', 'subagent']);

/**
 * A STATE QUERY IS NEVER AN ECHO — "unchanged" is the answer, not a wasted call.
 *
 * Measured on a real run: it edited at round 107 and then asked
 * `git diff HEAD -- <the file it had just edited>` for the next EIGHT HUNDRED rounds, 443 of which were
 * refused because the bytes were identical. They were identical because the edit was still there,
 * which is exactly what it was asking. The rule punished the model for checking its own work and then
 * left it unable to finish, because it would not finish without confirming.
 *
 * The loop this guard exists for looks different: a real run ran 372 identical `git status` calls
 * having made NO edit at all. So the pathology is asking about state that nothing has changed — not
 * asking about state. `mutatedSince` is what separates them, and the caller supplies it.
 */
const STATE_QUERY = /\bgit\s+(diff|status|stash\s+list|log)\b|^\s*(ls|pwd|stat)\b/;

export function resetOutputEchoes(): void { outputSeen.clear(); }

/** Exported so the caller can ask "is this command about state?" without duplicating the pattern. */
export function isStateQuery(command: string): boolean { return STATE_QUERY.test(command); }

/**
 * `null` to pass the result through; a refusal body to send instead of it.
 *
 * Keyed on tool + output only. The parameters are deliberately NOT in the key: the loop above wrote its
 * command four different ways and meant one thing every time.
 */
export function refuseIfEcho(tool: string, result: string, stateQuery = false, edits = 0, artifactId = ''): string | null {
  if (NEVER_STALE.has(tool)) return null;
  const key = `${tool}|${createHash('sha1').update(result).digest('hex').slice(0, 16)}`;
  const prior = outputSeen.get(key);
  const run = (prior?.run ?? 0) + 1;

  /**
   * THE EXEMPTION IS PER QUERY, NOT PER TURN — the first cut got this wrong and it cost a run.
   *
   * "A state check after an edit is confirmation" is right. "An edit happened at some point, so every
   * state check forever is confirmation" is what I actually wrote, and a real run edited at round
   * 5 and then ran 564 bash calls of which 18 were distinct, with the guard silent for all of them.
   * Removing a wall is not the same as opening a door.
   *
   * What earns a repeat is the world having MOVED since this exact question was last asked. An edit
   * between two `git diff`s makes the second one a different question; no edit between them makes it
   * the same question twice.
   */
  const moved = stateQuery && prior !== undefined && edits > prior.epoch;
  outputSeen.set(key, { run: moved ? 1 : run, epoch: edits });
  if (moved) return null;
  if (run <= IDENTICAL_OUTPUT_MAX) return null;

  log('WARN', 'output_echo_refused', { tool, run: String(run), stateQuery: String(stateQuery) });
  const ord = run === 3 ? '3rd' : `${run}th`;
  return stateQuery
    ? `[REFUSED — ${tool} has returned these exact bytes ${ord} time, and nothing has changed since you `
      + `last asked. The state is what it was; asking again cannot tell you otherwise. Change something, `
      + `or act on what it already says.]`
    : `[REFUSED — this is the ${ord} time ${tool} has returned these exact bytes this turn. `
      + `The answer has not changed and will not change by asking again; nothing new can come from repeating it. `
      + (artifactId ? `The result is in the call list as ${artifactId}; the full_view tool, ids=${artifactId}, shows it whole. ` : '')
      + `If you are checking whether your work landed, you have not done the work yet — make the edit. `
      + `If you are waiting on something, do something else first so there is something to see.]`;
}
