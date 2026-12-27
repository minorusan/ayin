/**
 * subagents.ts — handing a WHOLE task to a fresh agent, and the two rules that keep that safe.
 *
 * WHY THIS EXISTS. A plan whose steps are `create file a`, `create file b`, `edit d in c` is written at
 * the wrong altitude, and the agent following it spends its context remembering the plan instead of
 * doing the work. Measured on a real request: a five-phase plan totalling 27,138 characters was inlined
 * into every round's prompt, capped at 12,000 — so phases 4 and 5 were CUT OFF, the last of them being
 * "run the server and give the user the link", which is the thing the request was actually for. The
 * agent then read its own plan file over and over and produced a `pyproject.toml`.
 *
 * The shape that works is one level up. A plan says WHAT STAGES exist; each stage goes to a subagent
 * with its own context, its own tools and its own plan file to follow, and comes back with a report.
 * The top-level agent arbitrates and never holds twenty-four steps in its head.
 *
 * A CHILD PROCESS, NOT AN IN-PROCESS LOOP. The agent's state — the conversation window, the call
 * ledger, the tool guard's per-turn counters, the edit ledger — is module-level and per-turn. Running a
 * second loop inside the first would have them share every one of those, so the child's reads would
 * age the parent's repeat counters and the child's window would evict the parent's question. A child
 * process is the isolation the design already has: it is exactly what `ayin -p` is.
 *
 * TWO RULES, BOTH ENFORCED HERE:
 *
 *   1. A SUBAGENT MAY NOT SPAWN SUBAGENTS. Depth is carried in the environment, and at depth ≥ 1 the
 *      tool is not registered at all — it cannot be called because it does not exist. Without this the
 *      arbitration level is not a level: every child could re-plan and re-delegate, and a request would
 *      fan out until something ran out. `--disallow-subagents` sets the same state for a human who
 *      wants a plain agent.
 *   2. PARALLEL IS OFF UNTIL ASKED FOR. Two agents editing one tree race on every file they share, and
 *      the loser's write is silently lost. `--allow-parallel-subagents` turns it on for an operator who
 *      knows their phases are independent; by default several subagent calls in one response run one
 *      after another, which is what the plan's own phase ordering already describes.
 */

import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './log.js';
import { postmortemEnabled } from './postmortem.js';
import { getConfigString, getPrompt } from './prompts.js';
import { allowedHere, sessionVendor } from './llm/session-choice.js';
import { backgroundEnv, inBackground, providerUsable } from './background.js';

/** How deep we already are. `0` is the operator's own session; `1` is a subagent it spawned. */
export function subagentDepth(): number {
  const n = Number(process.env.AYIN_SUBAGENT_DEPTH ?? '0');
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/** True when this process is itself a subagent — it must not delegate further. */
export function isSubagent(): boolean {
  return subagentDepth() > 0;
}

/**
 * May this process delegate? No at depth ≥ 1, and no when the operator said so.
 *
 * Read by `loadTools`, which WITHHOLDS the tool rather than letting it exist and refuse: a tool the
 * model can see and cannot use is a round spent discovering that.
 */
export function subagentsAllowed(): boolean {
  if (isSubagent()) return false;
  if (process.env.AYIN_SUBAGENTS === '0') return false;
  return !process.argv.includes('--disallow-subagents');
}

/**
 * May several subagents run at once? OFF by default — see rule 2 above.
 *
 * Prepared rather than proven: nothing in this repo has yet measured two agents editing one tree, and
 * the failure it would produce (a lost write) is invisible in any output. The flag exists so that
 * measurement can happen without a code change; the default exists because it has not happened yet.
 */
export function parallelSubagentsAllowed(): boolean {
  return process.env.AYIN_PARALLEL_SUBAGENTS === '1'
    || process.argv.includes('--allow-parallel-subagents');
}

/**
 * ARBITER MODE — the top level delegates instead of typing.
 *
 * The observation this comes from, measured on a real five-phase build: the arbitrator delegated all
 * five phases correctly, and the CHILDREN then made 103 tool calls of which **zero** were `explore`.
 * They groped file by file, because `read_file` and `grep` were right there and composing an exact
 * `str_replace` anchor is what an agent does when it has one. The primitives are not wrong; having them
 * at the ARBITRATION level is, because an agent holding twenty files' exact bytes has no room left to
 * arbitrate.
 *
 * So in arbiter mode the top level keeps only what it needs to decide and verify — `read_file`,
 * `str_replace`, `explore`, `subagent` — and the primitives that invite it to
 * do the work itself are withheld. Subagents are unaffected: at depth ≥ 1 the full set is present,
 * which is where the work actually happens.
 *
 * `str_replace` IS THE ARBITER'S EDIT NOW, and it used to be withheld in favour of `perform_edit`.
 * The argument was that `str_replace` demands the file's exact current bytes, so an arbiter using it
 * must hold them — and holding twenty files' bytes is the thing this mode exists to prevent. That
 * argument was thinner than it looked: the arbiter has `read_file`, so the cost is two cheap calls
 * rather than one model call hidden inside a tool, and `perform_edit` paid for the convenience by
 * being non-deterministic, by needing a truncation guard written after it silently deleted 7,331
 * lines of a core module, and by dropping the trailing newline of every file it touched. Those are
 * bad properties anywhere and worst at the level whose job is verifying rather than typing.
 *
 * `write_file` STAYS WITHHELD. Creating a file is a stage, not a correction, and a stage goes to a
 * child — which is the distinction the mode is built on.
 *
 * OFF BY DEFAULT, because ayin is not only a builder. "Read src/log.ts and tell me what it does" is an
 * ordinary turn, and an arbiter that must spawn a child to run one shell command has made the common
 * case worse to improve the rare one. `--arbiter` opts in; measurement decides whether it becomes the
 * default.
 */
const ARBITER_WITHHELD = new Set(['write_file', 'bash', 'grep', 'find_files', 'list_dir']);

export function arbiterMode(): boolean {
  if (isSubagent()) return false;              // a child does the work; it keeps its hands
  return process.env.AYIN_ARBITER === '1' || process.argv.includes('--arbiter');
}

/** True when this tool is hidden from THIS process. Consulted by `loadTools`. */
export function toolWithheld(name: string): boolean {
  if (name === 'subagent' && !subagentsAllowed()) return true;
  // `find_relevant_files` was the arbiter's replacement for the search primitives it gives up, and it
  // has been withdrawn — see its def. `explore` is what the arbitration level searches with now, and
  // a subagent keeps it too: it is a search, not a delegation, so there is no recursion to prevent.
  return arbiterMode() && ARBITER_WITHHELD.has(name);
}

/**
 * WHAT TO DO INSTEAD — because "unknown tool" is a lie the model routes around, and it routes around
 * it by trying the same call again.
 *
 * A withheld tool is not absent, it is refused, and the two need different sentences. Measured on the
 * first real arbiter build: the model wanted a shell, `bash` had been withheld, `loadTools` had
 * therefore dropped it, and the generic not-found branch matched `bash` against its own shell-command
 * regex and answered *"There is no bash tool. To run shell commands use the bash tool"*. It complied,
 * 28 times, and created no files at all. The refusal has to name the replacement or it is a loop.
 *
 * Returns null when the tool is genuinely not withheld here, so the caller can fall through to the
 * ordinary unknown-tool path.
 */
export function withheldRedirect(name: string): string | null {
  if (!toolWithheld(name)) return null;
  if (name === 'subagent') {
    // TWO REASONS, TWO SENTENCES. A child told "--disallow-subagents" would look for a flag nobody
    // set; the real limit is its depth, and it is permanent for this process.
    return isSubagent()
      ? 'you ARE a subagent, and a subagent cannot spawn subagents — that is what keeps arbitration one '
        + 'level deep instead of recursing. Do this stage yourself with the primitives you have; you may '
        + 'still plan it.'
      : 'subagent is switched off for this run (--disallow-subagents). Work every phase yourself.';
  }

  // Arbiter mode. Name the one replacement that actually covers this primitive — a list of five
  // alternatives is another way of saying "guess".
  const instead: Record<string, string> = {
    bash: 'you have no shell at this level. Anything that runs a command — npm, git, a build, a test — '
      + 'goes to a child: subagent(task="…"), which has the full primitive set including bash.',
    write_file: 'creating a file is a STAGE, not a correction — hand it to subagent(task="…"). To '
      + 'change a file that already exists, read it and use str_replace.',
    grep: 'use explore(question="…") — it searches semantically and quotes what it finds, verbatim, '
      + 'with the file and line. For an exact symbol you already know, hand the stage to subagent(task="…").',
    find_files: 'use explore(question="…"), or find_references(target="…") when you have one file and '
      + 'want what points at it.',
    list_dir: 'use explore(question="…") — a directory listing is not a question, and the arbitration '
      + 'level does not need one.',
  };
  const how = instead[name] ?? 'hand the work to subagent(task="…").';
  return `${name} is withheld at the arbitration level — you decide and verify, you do not type. ${how}`;
}

export interface SubagentResult {
  /** Why the child's model could not be reached, or ''. The task was never judged, so repeating it is no fix. */
  modelError?: string;
  ok: boolean;
  /** What the subagent said when it finished — its answer, not its transcript. */
  report: string;
  /** Tool calls it made, counted from its own output. */
  toolCalls: number;
  ms: number;
  /** The plan file the child was actually given — absolute, after any recovery of a mistyped path. */
  plan?: string;
}

/** `dist/index.js` — this module's own sibling, so a subagent runs the build that spawned it. */
function entryPoint(): string {
  return fileURLToPath(new URL('./index.js', import.meta.url));
}

/**
 * The child's ANSWER, out of its headless transcript.
 *
 * Headless prints tool cards, system notices and a HANDOFF block around the answer. Returning all of it
 * would put the child's entire working transcript into the parent's window — the parent delegated
 * precisely so it would not have to hold that. So: the prose lines, up to the handoff.
 */
/**
 * A CALL HEADER IN HEADLESS STDOUT, BY SHAPE — never by one glyph.
 *
 * `[tool] ▸ name · args` was exact while every card opened with the same character, and per-tool icons
 * ended that: `[tool] ◍ subagent · task=…` stopped matching, so `toolCalls` came back 0 for children
 * that had built an entire project. That number is not decoration — the subagent help tells the
 * operator that **zero tool calls means the child changed nothing**, so a stale regex turned the one
 * signal they are told to trust into a lie in the safe direction's opposite.
 *
 * The shape is: the prefix, one glyph that is not a body-line rule, then the tool name. Body lines
 * (`[tool] │ …`, `[tool] ╰ …`) are excluded explicitly. The TUI has the same problem and solves it the
 * same way in `chat.ts#startsToolCard`, against blessed markup instead of plaintext — two renderers,
 * so two matchers, and `check-tool-icons.mjs` asserts this one so it cannot rot again silently.
 *
 * `u` AND `{1,2}` ARE BOTH LOAD-BEARING, now that an icon may be an emoji. Without the `u` flag `\S`
 * matches one UTF-16 code UNIT, so a surrogate pair is two of them and the header stops matching —
 * which is this same counter breaking a second time, for a second reason. `{1,2}` covers a pictograph
 * carrying a variation selector, which is two code points and one glyph.
 */
export const HEADLESS_TOOL_HEADER = /^\[tool\] (?![│╰])\S{1,2} \S/gmu;

/**
 * Which of a child's stdout lines are worth showing on the parent's card, as it runs.
 *
 * WHAT IS FORWARDED: the child's own prose — *"I will read the plan file to understand the
 * verification steps"* — and the tool calls it makes, rendered as the action they are (`bash · npm
 * test`). That is what turns five silent minutes into something a person can follow.
 *
 * WHAT IS NOT: the BODY of those tool cards, their footers, the handoff block, and ayin's own
 * `[system]` chatter. Those are the child's transcript, and the entire point of delegating was that the
 * parent does not have to hold it — replaying it here would be the 27,138-character inlining this
 * mechanism exists to avoid, one layer down.
 *
 * NOTHING IS TRUNCATED. The reasoning is the useful part: *"I will read the plan file, then check
 * package.json for the test script"* says what is happening, where the same line cut at 160 characters
 * says only that something is. The card wraps and `runs.ts` keeps the whole note, so length costs
 * screen and never meaning.
 *
 * Pure and exported so `check-gates.mjs` can assert it — the alternative is a five-minute live run per
 * assertion, which is how a behaviour ends up untested.
 */
export interface ProgressState {
  /** Set once the child's HANDOFF block starts. Everything after it is the report, not progress. */
  finished: boolean;
}

/** A tool call's params, capped — the CALL is the progress; its arguments can be a whole file. */
const PARAMS_CAP = 100;

export function subagentProgressLines(lines: string[], state: ProgressState = { finished: false }): string[] {
  const out: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    /**
     * THE HANDOFF BLOCK ENDS THE PROGRESS, and everything after it is silence.
     *
     * A child's stdout closes with `--- HANDOFF … ---`, then `Original prompt:`, `CTA:`,
     * `Tool calls: 2`, an `Evidence gathered` list and a timing table. None of that is narration —
     * it is the epilogue, and the parent already receives the report through `extractReport`. Worse,
     * the evidence list quotes TOOL OUTPUT (`[read_file path=note.txt] … 1 token FALCON-42`), which
     * is exactly what must never be replayed into the parent's card. Skipping the `---` delimiters
     * alone was not enough: the lines between them carry no prefix and read as prose.
     */
    if (/^---\s*HANDOFF/i.test(line)) { state.finished = true; continue; }
    if (state.finished) continue;

    if (/^[│╰]/.test(line) || /^\[system\]/.test(line) || /^---/.test(line)) continue;

    const header = new RegExp(HEADLESS_TOOL_HEADER.source, 'u').test(line);
    if (header) {
      // NAME AND PARAMS, AND THE PARAMS ARE CAPPED. `write_file · path=src/server.ts, content=<the
      // entire file>` is a call worth reporting and a body worth never printing; the cap is what keeps
      // the first without the second. The child's own PROSE stays whole — that is the reasoning, and
      // it is the useful part.
      const text = line.replace(/^\[tool\]\s*/, '');
      const at = text.indexOf(' · ');
      if (at >= 0 && text.length > at + 3 + PARAMS_CAP) {
        out.push(`${text.slice(0, at + 3 + PARAMS_CAP)}…`);
      } else {
        out.push(text);
      }
      continue;
    }
    if (/^\[tool\]/.test(line)) continue;   // a card body that did not open with a rule character
    out.push(line);
  }
  return out;
}

/** How a headless run says its model call failed — written by `app.ts`, read back by the parent. */
export const MODEL_ERROR_PREFIX = 'ayin: model error — ';

export function modelErrorIn(output: string): string {
  const line = output.split('\n').find((l) => l.startsWith(MODEL_ERROR_PREFIX));
  return line ? line.slice(MODEL_ERROR_PREFIX.length).trim() : '';
}

export function extractReport(stdout: string): { report: string; toolCalls: number } {
  const upToHandoff = stdout.split('--- HANDOFF')[0];
  const toolCalls = (stdout.match(HEADLESS_TOOL_HEADER) ?? []).length;
  const prose = upToHandoff
    .split('\n')
    .filter((l) => l.trim() && !/^\[(tool|system)\]/.test(l) && !/^[│╰]/.test(l) && !/^\s{2,}…/.test(l))
    .join('\n')
    .trim();
  return { report: prose, toolCalls };
}

/**
 * Children already running, keyed by the call that asked for them. Cleared at every turn boundary.
 *
 * HOW PARALLEL IS IMPLEMENTED WITHOUT TOUCHING THE AGENT LOOP. That loop does a great deal per call —
 * the guard, the ledger, the artifact cache, the on-screen card, the window pair — all of it in order,
 * and interleaving it would be a rewrite. So when parallelism is allowed the loop PRE-WARMS: every
 * subagent call in the batch is started at once, before the loop begins, and the loop then consumes the
 * already-running promises in its normal sequential way. The bookkeeping stays ordered and legible; only
 * the waiting overlaps.
 */
const inFlight = new Map<string, Promise<SubagentResult>>();

const keyOf = (task: string, opts: { cwd?: string; plan?: string }): string =>
  `${opts.cwd ?? ''}|${opts.plan ?? ''}|${task}`;

/** Turn boundary — a new question does not inherit the last one's children. */
export function resetSubagents(): void {
  inFlight.clear();
}

/**
 * Start these tasks now, all of them, and let the loop collect them later. No-op unless the operator
 * turned parallelism on: see `parallelSubagentsAllowed`.
 */
export function prewarmSubagents(calls: Array<{ task: string; cwd?: string; plan?: string }>): number {
  if (!parallelSubagentsAllowed() || calls.length < 2) return 0;
  let started = 0;
  for (const c of calls) {
    const key = keyOf(c.task, c);
    if (inFlight.has(key)) continue;
    inFlight.set(key, spawnSubagent(c.task, c));
    started++;
  }
  log('INFO', 'subagents_prewarmed', { count: String(started) });
  return started;
}

/**
 * Run one task to completion in a fresh agent, or collect one already running. Never throws — a
 * subagent that dies is a report the parent has to act on, not an exception that ends the parent's turn.
 */
export async function runSubagent(task: string, opts: SubagentOpts = {}): Promise<SubagentResult> {
  const running = inFlight.get(keyOf(task, opts));
  if (running) return running;
  return spawnSubagent(task, opts);
}

/**
 * `onStatus` IS WHAT MAKES A FIVE-MINUTE CHILD VISIBLE.
 *
 * A subagent runs for minutes and said nothing until it finished — the parent's card showed
 * `delegating…` and then, eventually, a result. Measured on a real build: 5m30s of a blank card, which
 * is indistinguishable from a hang, and the operator's only move on a hang is to kill it.
 *
 * The child is a headless ayin printing to stdout, so its narration is already there; it was being
 * accumulated for `extractReport` and thrown away in the meantime. Forwarding it line by line as it
 * arrives costs nothing and turns the card into a window.
 */
/**
 * WHAT A CHILD RUNS ON — `/set-subagent-model`, and why it is a separate decision from `/model`.
 *
 * A child inherited `process.env` wholesale, so it ran on whatever the parent ran on. That is one
 * choice for two different jobs: the arbiter reads reports and picks the next phase, which the local
 * card does perfectly well and for free; a child writes the code, which is the part that is worth
 * paying a hosted model for. Tying them together means either paying flagship rates to arbitrate or
 * implementing on whatever happens to be resident.
 *
 * Empty by default: with nothing set, a child runs on what the SESSION runs on, a hosted vendor chosen
 * with `/model` included. And `/model local` outranks this setting: a session told to stay local starts
 * no hosted child (`llm/session-choice.ts`).
 *
 * STORED, NOT PER-SESSION, for the same reason `/indulge-model` is: a subagent runs unattended, often
 * from a headless parent in another terminal, and a setting that died with the session would silently
 * not apply to the run it was set for.
 */
export function subagentModelEnv(): Record<string, string> {
  const provider = allowedHere((getConfigString('subagentProvider') ?? '').trim().toLowerCase());
  if (!provider) return sessionVendor() ? { AYIN_LLM_PROVIDER: sessionVendor() } : {};
  if (!providerUsable(provider, 'subagentProvider')) return {};
  const model = (getConfigString('subagentModel') ?? '').trim();
  const env: Record<string, string> = { AYIN_LLM_PROVIDER: provider };
  // The model env is PER PROVIDER, because each provider reads its own. `direct` and `resource` have
  // none — their model is the endpoint's or the preset's to decide, and inventing one here would be
  // this process telling the resource layer what should be on a card it does not own.
  if (model && provider === 'openai') env.AYIN_OPENAI_MODEL = model;
  if (model && provider === 'ollama') env.AYIN_OLLAMA_MODEL = model;
  return env;
}

export interface SubagentOpts {
  cwd?: string;
  plan?: string;
  signal?: AbortSignal;
  /** Called with the child's own narration as it arrives. See `RunContext.onStatus`. */
  onStatus?: (note: string) => void;
  /** AYIN_READONLY=1 for the child — a reviewer, which reads and must not change anything. */
  readonly?: boolean;
}

async function spawnSubagent(task: string, opts: SubagentOpts = {}): Promise<SubagentResult> {
  const started = Date.now();
  const cwd = opts.cwd || process.cwd();

  // A CWD THAT DOES NOT EXIST IS REPORTED AS A MISSING NODE. `spawn` raises ENOENT for a missing
  // working directory exactly as it does for a missing executable, so the message names the
  // interpreter — "spawn /usr/local/Cellar/node/26.5.0/bin/node ENOENT" — and sends the reader after a
  // broken install. Measured: a model mistyped its own cwd by one character (`arb-l0qlD` for
  // `arb-lqlD`), and that is what came back.
  if (!existsSync(cwd)) {
    log('WARN', 'subagent_bad_cwd', { cwd });
    return {
      ok: false,
      report: `Cannot start a subagent: the directory ${cwd} does not exist. Check the path — this is a `
        + 'cwd you passed, not a problem with ayin or node.',
      toolCalls: 0,
      ms: Date.now() - started,
    };
  }
  /**
   * A PLAN PATH IS CHECKED BEFORE A CHILD IS SPAWNED TO DISCOVER IT IS WRONG.
   *
   * The path is copied by a model out of a system notice, and models do not copy paths reliably.
   * Measured: plan mode wrote `/tmp/ayin-demo-fast/ayin-plan-…-1-verify-….md` and the arbiter passed
   * `/tmp/ayin-demo-annex-fast/…` — a directory that never existed, with the FILENAME perfectly
   * correct. That cost a full child run: 107 seconds and six tool calls to end at "the specified file
   * does not exist", after which the parent invented a second phase with another fabricated path.
   *
   * So: recover, then refuse. The basename was right, so looking for it in the working directory
   * fixes the whole class for free. Only a name that matches nothing is refused — and that refusal is
   * immediate and lists the plan files that DO exist, which is the one thing the model needs and
   * cannot see.
   */
  let planFile = opts.plan;
  if (planFile && !existsSync(planFile)) {
    // BOTH PLACES. Plans live in `.ayin/plans/` now; they used to sit at the working-directory root,
    // and a repo planned in before the move still has them there. Searching both means a path the
    // model half-remembered resolves either way, and an old plan file does not become unreadable.
    const searched = [join(cwd, '.ayin', 'plans'), cwd].filter((d) => existsSync(d));
    const candidates: Array<{ dir: string; file: string }> = [];
    for (const dir of searched) {
      for (const f of readdirSync(dir)) if (/^ayin-plan-.*\.md$/.test(f)) candidates.push({ dir, file: f });
    }
    const byName = candidates.find((c) => c.file === basename(planFile as string));
    if (byName) {
      log('INFO', 'subagent_plan_recovered', { given: planFile, used: join(byName.dir, byName.file) });
      planFile = join(byName.dir, byName.file);
    } else {
      log('WARN', 'subagent_bad_plan', { plan: planFile, candidates: String(candidates.length) });
      return {
        ok: false,
        report: `No plan file at ${planFile}. `
          + (candidates.length
            ? `The plan files here are:\n${candidates.map((c) => `  ${join(c.dir, c.file)}`).join('\n')}\n`
              + 'Pass one of those exactly as written, or omit `plan` and put the work in `task`.'
            : `There are no plan files under ${cwd}. Omit \`plan\` and put the work in \`task\`.`),
        toolCalls: 0,
        ms: Date.now() - started,
      };
    }
  }

  // The plan file is named, never inlined: reading it is the child's first act and costs one tool call,
  // where inlining it would put the whole phase into the PARENT's tool result as well.
  /**
   * THE REPORT CONTRACT RIDES WITH EVERY TASK — it is not the caller's job to remember it.
   *
   * `brevity` already reaches the child and already says "state the result, then stop", which is the
   * rule for answering a PERSON. A subagent answers an agent: one that cannot see the child's tools,
   * files or reasoning, and that will re-investigate anything the report leaves vague — which is the
   * expensive failure delegation exists to avoid. So the child is told who is reading and what that
   * reader needs, deterministically, rather than depending on how the parent happened to phrase the
   * task.
   */
  const brief = getPrompt('subagentBrief');
  const prompt = [
    task,
    planFile ? `A plan for this task has already been written to ${planFile}. Read that file first and follow it.` : '',
    brief,
  ].filter(Boolean).join('\n\n');

  // Named by the PARENT so the correlation is a fact rather than a timestamp guess, and so the
  // filename itself says depth - a directory listing now distinguishes parent from child.
  const childDepth = subagentDepth() + 1;
  const childLog = join(homedir(), '.ayin-cli', 'logs',
    `subagent-d${childDepth}-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}.log`);
  log('INFO', 'subagent_start', { cwd, plan: opts.plan ?? '', chars: String(prompt.length),
    depth: String(childDepth), log: childLog });

  return new Promise<SubagentResult>((resolve) => {
    let out = '';
    let settled = false;
    const child = spawn(process.execPath, [entryPoint(), '-p', prompt], {
      cwd,
      env: {
        ...process.env,
        AYIN_SUBAGENT_DEPTH: String(childDepth),
        AYIN_LOG_FILE: childLog,
        // A CHILD THIS PROCESS MAY LATER KILL MUST LEAVE A NOTE. Cancelling a subagent kills a process
        // nobody was watching, and everything it had learned dies with it unless it wrote it down.
        // Inherited rather than always-on: the operator asked for postmortems, or did not.
        ...(postmortemEnabled() ? { AYIN_POSTMORTEM: '1' } : {}),
        /**
         * A CHILD MAY PLAN. It may not DELEGATE — those are different limits, and this line used to
         * enforce the wrong one.
         *
         * The recursion rule is about `subagent`, and it is already enforced where it belongs:
         * `subagentsAllowed()` is false at depth ≥ 1, so the tool is not registered for a child at
         * all. Hard-disabling plan mode as well took away a child's ability to decompose its own
         * stage — a phase like "implement the entry point and the server" is often several steps that
         * benefit from being written down first, and the child was forbidden from doing that while
         * the parent, which is not doing the work, was allowed.
         *
         * So: only suppress planning when the child was HANDED a plan. Then it already has one, and
         * re-planning would spend the whole gate again to rediscover the phase it was given.
         * And never for a reviewer: it reads and rules. Under AYIN_PLAN=1 it planned its own review.
         */
        ...(opts.plan || opts.readonly ? { AYIN_PLAN: '0' } : {}),
        // The phase this child works: its finish() runs that phase's confirm commands (plan/confirm.ts).
        // Always set, so a child of a phase worker (its reviewer) does not inherit the worker's phase.
        AYIN_PHASE_FILE: planFile ? resolvePath(planFile) : '',
        ...(opts.readonly ? { AYIN_READONLY: '1' } : {}),
        // What this child runs on, when the operator has said it differs from the parent. Applied last
        // so it wins over anything inherited — that is the whole point of having said it.
        ...subagentModelEnv(),
        /**
         * BORN IN THE LANE. A child is a separate process, so its provider is decided once, here, by
         * the environment it is handed. Backgrounding it AFTERWARDS detaches it from the turn but
         * cannot re-point the calls it has left — `background.ts` explains why, and the detach notice
         * says which of the two actually happened rather than implying the stronger one.
         *
         * Last, so it beats `subagentModelEnv` when both are set: a run the operator deliberately put
         * in the background is a more specific instruction than a standing preference about children.
         */
        ...(inBackground() ? backgroundEnv() : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finish = (ok: boolean, note = ''): void => {
      if (settled) return;
      settled = true;
      const { report, toolCalls } = extractReport(out);
      const modelError = modelErrorIn(out);
      const ms = Date.now() - started;
      log('INFO', 'subagent_done', { ok: String(ok), toolCalls: String(toolCalls), ms: String(ms), modelError });
      resolve({ ok, modelError, report: note ? `${note}\n${report}`.trim() : report, toolCalls, ms, plan: planFile ? resolvePath(planFile) : undefined });
    };

    /**
     * FORWARD WHAT THE CHILD SAYS, AS IT SAYS IT.
     *
     * stdout arrives in arbitrary chunks, so a partial line is held back until its newline shows up —
     * otherwise a note is emitted mid-word and the next one starts with its tail.
     *
     * WHAT IS WORTH FORWARDING is the child's own prose and the tool calls it makes; what is not is the
     * body of those tool cards (`│ …`), their footers (`╰ ✓`), the handoff block, and ayin's own
     * `[system]` chatter. Those are the child's transcript, and the point of delegating was that the
     * parent does not hold it — a card that replayed all of it would be the 27,138-character inlining
     * this whole mechanism exists to avoid, one layer down.
     */
    let pending = '';
    // Carried across chunks: once the child's HANDOFF block starts, nothing after it is progress.
    const progress: ProgressState = { finished: false };
    const forward = (chunk: string): void => {
      if (!opts.onStatus) return;
      pending += chunk;
      const lines = pending.split('\n');
      // A partial line is held back until its newline arrives — otherwise a note is emitted mid-word
      // and the next one opens with its tail.
      pending = lines.pop() ?? '';
      for (const note of subagentProgressLines(lines, progress)) opts.onStatus(note);
    };

    child.stdout.on('data', (d: Buffer) => { const s = d.toString(); out += s; forward(s); });
    child.stderr.on('data', (d: Buffer) => { out += d.toString(); });
    child.on('error', (err) => finish(false, `subagent failed to start: ${err.message}`));
    child.on('close', (code) => finish(code === 0, code === 0 ? '' : `subagent exited ${code}`));

    // NO TIMEOUT. A stage of the work takes as long as it takes, and a clock cannot tell a subagent
    // that is thinking from one that is stuck — only the signal can, and the signal comes from the
    // operator or from the turn. See `runs.ts`.
    if (opts.signal) {
      const stop = (): void => {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 2000).unref?.();
      };
      if (opts.signal.aborted) stop();
      else opts.signal.addEventListener('abort', stop, { once: true });
    }
  });
}
