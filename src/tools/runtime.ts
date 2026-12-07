/**
 * The tool runtime — everything a tool is GIVEN, and the only module in `tools/` that ayin's core
 * talks to.
 *
 * THE RULE THIS EXISTS TO ENFORCE
 *
 * A tool never reaches for the model. There is exactly ONE place in ayin that touches the provider
 * abstraction to generate — `llm/manager.ts` — and a tool must not be a second one. It used to be
 * several: `explore` and `diagram` each imported `llmChat` from the manager, and each
 * import is a hard edge from a tool to ayin's source layout. Now the model arrives as a DELEGATE:
 * core hands this module one function at boot, tools call it, and nothing in `tools/` knows what a
 * provider is, that dialects exist, or that a GPU is being arbitrated somewhere.
 *
 * Logging is the same shape and was worse — seven tools imported the logger directly.
 *
 * WHY A RUNTIME AND NOT CONSTRUCTOR INJECTION
 *
 * The tools here are function modules, not classes (`BaseTool` covers the ones that are, and gets the
 * same services). Threading a services object through every function signature would touch every call
 * site to deliver something none of them vary. One initialization point, set once by core at boot, is
 * the smaller change and the same decoupling: when `tools/` becomes its own package, this file travels
 * with it and `initToolRuntime` is the seam ayin calls.
 *
 * UNSET IS A THROW, NEVER A NO-OP. A tool that silently skipped its model call, or dropped its log
 * lines, would look like it worked. That is the same rule the prompt bundle follows (`base.ts`).
 */

/**
 * One model call. Core owns transport, retries, timeouts, dialect and which provider serves it.
 *
 * Deliberately no sampling options: nothing in `tools/` sets any today, and an accepted-then-ignored
 * `temperature` is the kind of parameter that looks honoured for a year. Add it here and thread it to
 * the provider in the same change, when a tool actually needs it.
 */
export interface ToolLlm {
  ask(messages: Array<{ role: string; content: string }>): Promise<string>;
}

/** Structured logging, fields flattened into the entry. Core decides where it goes and who observes. */
export interface ToolLogger {
  info(event: string, fields?: Record<string, string>): void;
  warn(event: string, fields?: Record<string, string>): void;
  error(event: string, fields?: Record<string, string>): void;
  debug(event: string, fields?: Record<string, string>): void;
}

/**
 * A child process, narrowed to what a tool actually uses. Typed structurally rather than as node's
 * `ChildProcess` so this file stays free of imports — the seam describes what it needs, and core
 * happens to satisfy it with a real spawn.
 */
export interface ToolProcess {
  stdout: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown; unref?(): void } | null;
  stderr: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown; unref?(): void } | null;
  pid?: number;
  on(event: 'error', cb: (err: Error) => void): unknown;
  /** The shell itself exited — its stdio may still be held open by a process it backgrounded. */
  on(event: 'exit', cb: (code: number | null) => void): unknown;
  /** Exited AND every holder of its stdio closed it. */
  on(event: 'close', cb: (code: number | null) => void): unknown;
}

export interface ToolShell {
  /** Spawn through whatever shell the host resolved — Git Bash on Windows, /bin/bash elsewhere. */
  spawn(command: string, opts?: { cwd?: string }): ToolProcess;
  /** Kill the whole process group. A tool must not have to know how the host does that. */
  kill(child: ToolProcess, signal?: string): void;
}

/**
 * One of this tool's own prompt files, already materialized into the operator's editable copy.
 * Structurally the `PromptBundle` core hands over; declared here so `tools/` imports no core types.
 */
export interface ToolPrompts {
  get(id: string, vars?: Record<string, string>): string;
  has(id: string): boolean;
  ids(): string[];
}

/** One choice in a `confirm`. `destructive` is what the host may style, or refuse, differently. */
export interface ToolChoice {
  id: string;
  label: string;
  /** The cost of picking this, in the operator's terms — shown under the label. */
  sub?: string;
  destructive?: boolean;
}

/**
 * A declaration found in a source file. Typed structurally, like `ToolProcess` above, so this file
 * keeps its no-imports property — core happens to satisfy it with entangle's `DeclaredType`.
 */
export interface ToolMember {
  name: string;
  kind: string;
  sig?: string;
  /** 1-based, inclusive. Absent when the language cannot say honestly. */
  line?: number;
  endLine?: number;
}

export interface ToolType {
  name: string;
  kind: string;
  line?: number;
  members: ToolMember[];
}

/**
 * WHAT IS IN A SOURCE FILE, without a tool knowing that entangle exists.
 *
 * A file too big for the window is answered as structure rather than bytes (`tools/skeleton.ts`), and
 * the structure has to come from a per-language parser. Importing that parser directly is the hard
 * edge from `tools/` to ayin's source layout the whole runtime exists to remove — and the gate says
 * so out loud. So it arrives as a delegate, exactly like `llm.ask` and `subagent`.
 *
 * `facts` returns null where a language has not implemented body analysis. Null is "this language
 * does not say", never "the body touches nothing" — the caller prints signatures alone rather than
 * asserting an emptiness nobody measured.
 */
export interface ToolStructure {
  /** Whether any parser here claims this path, by extension. */
  handles(path: string): boolean;
  /** Types and members declared in this source, with line ranges where the language records them. */
  of(path: string, source: string): ToolType[];
  /** What one member's body assigns and calls, given that member's lines. */
  facts(path: string, bodyLines: string[]): { assigns: string[]; calls: string[] } | null;
}

/**
 * TRACING, as a delegate like the logger: a tool records what happened inside its call, core decides
 * where it goes (`trace.ts` — the session trace file, and Langfuse/OTLP when asked). Data only.
 *
 * An eval describes the BAD case: flagged when `condition` holds for the node's resource, count or
 * numeric attr named `key`, judged at release. `less` / `equal` / `more` are `trace.ts#ECondition`.
 */
export type ToolEvalCondition = 'less' | 'equal' | 'more';
export interface ToolEval { key: string; value: number; condition: ToolEvalCondition; label?: string }
export type ToolTraceAttr = string | number | boolean | string[];
export interface ToolTraceOptions {
  attrs?: Record<string, ToolTraceAttr>;
  emoji?: string;
  /** Any CSS colour. */
  color?: string;
  evals?: ToolEval[];
}
export interface ToolTrace {
  set(key: string, value: ToolTraceAttr | undefined | null): void;
  /** A measured quantity — bytes, lines, matches. Merged into the node's resources at release. */
  resource(key: string, value: number): void;
  count(key: string, n?: number): void;
  /** A point-in-time mark with a few fields. */
  event(name: string, data?: Record<string, unknown>): void;
  /** Add a check judged when this node is released. */
  addEval(e: ToolEval): void;
  fail(message: string): void;
  /** Close a node opened with `open`. `ms` is added. Never call it on `call()` — the host closes that. */
  release(resources?: Record<string, number>, status?: 'ok' | 'error' | 'canceled'): void;
}
export interface ToolTracer {
  /** A phase inside the call (a search, a parse, a model call's preparation), nested under it. */
  open(name: string, opts?: ToolTraceOptions): ToolTrace;
  /** The node of the tool call in progress — opened and closed by the host around `execute`. */
  call(): ToolTrace;
}

export interface ToolServices {
  /** See `ToolTracer`. */
  trace: ToolTracer;
  llm: ToolLlm;
  /** Per-language source structure. See `ToolStructure`. */
  structure: ToolStructure;
  log: ToolLogger;
  /** Show the user something as the tool works. A host with no UI can drop it. */
  report(message: string): void;
  /**
   * ASK THE OPERATOR. The counterpart to `llm.ask`: same delegate shape, other party.
   *
   * A tool that reaches outside the repo — quitting an editor, deleting a build, restarting a
   * service — must be able to ask before it does, without importing the host's UI. Returns the
   * chosen `id`, or **null when there is nobody to ask**.
   *
   * NULL IS A REFUSAL, NEVER A DEFAULT YES. Headless (`-p`), `ayin watch` and any scheduled run have
   * no answerer, and a tool that quits the operator's editor because a cron job could not be asked
   * is the exact bug this signature exists to prevent. The host returns null; the tool reports why
   * it stopped. Same rule the git gate follows.
   */
  confirm(question: string, choices: ToolChoice[], opts?: { subtitle?: string }): Promise<string | null>;
  shell: ToolShell;
  /** Open a produced artifact for the user. Resolves false when the host has no editor, or
   *  declined — tools report that as `opened: false`, so it must not be swallowed. */
  openInEditor(path: string): Promise<boolean>;
  /** One config value by key. Tools read config; they do not own where it lives. */
  config(key: string): string | undefined;
  /**
   * The directory ayin keeps its own working notes in, for a tool that PRODUCES one — a rendered
   * diagram, a report. Core decides where that is and that it is git-ignored; a tool names the kind
   * and never the path, the same bargain as `prompts`.
   *
   * A seam rather than an import because `tools/` imports nothing outside `tools/` — and the first
   * version of the diagram fix reached straight into `../ayin-dir.js`, which the gate caught only
   * after the fact because that assertion was already failing for an unrelated reason.
   */
  workDir(kind: 'diagrams'): string;
  /**
   * This tool's prompts, by namespace. Core resolves the shipped directory from the namespace and
   * materializes it — so a tool names WHAT it wants, never where the files are, which is the whole
   * reason a tool package can live in its own repo.
   */
  prompts(namespace: string): ToolPrompts;
  /**
   * The host application's base URL, for the few tools that ask it to do something on their behalf
   * (`send_push`). '' when there is no such host, which those tools report as being unconfigured.
   */
  backendUrl(): string;
  /**
   * DELEGATE A WHOLE TASK to a fresh agent, and get back what it did.
   *
   * A seam rather than a direct import for the usual reason — `tools/` imports nothing outside
   * `tools/`, and `subagents.ts` reaches deep into core to spawn a process. Tools that need an agent
   * rather than an answer (`find_relevant_files`) come through here.
   *
   * The host is responsible for refusing to recurse: at depth ≥ 1 there is no subagent to give, and
   * this throws rather than quietly spawning one. See `subagents.ts`.
   *
   * `signal` AND `onStatus` ARE NOT OPTIONAL EXTRAS HERE — they are the only two things that make a
   * child survivable, and this port omitted both.
   *
   * A subagent is a PROCESS that runs for minutes, and `subagents.ts` deliberately gives it no
   * timeout: "a clock cannot tell a subagent that is thinking from one that is stuck — only the signal
   * can". That decision is correct, and it makes passing the signal the CALLER'S obligation. A caller
   * that omits it has not built a slow tool, it has built an unkillable one — no timeout, no
   * cancellation, and a blank card while it runs.
   *
   * Both fields existed on `SubagentOpts` and were forwarded by the `subagent` TOOL, which narrates
   * and cancels correctly. They were simply absent from this interface, so `find_relevant_files` — the
   * one tool that comes through here — had nowhere to put them and was silent and uncancellable for
   * its whole multi-minute run. The port was the reason, not the tool.
   */
  subagent(task: string, opts?: {
    cwd?: string;
    plan?: string;
    /** Aborted when the caller's run is cancelled. Without it the child cannot be stopped AT ALL. */
    signal?: AbortSignal;
    /** The child's own narration, line by line, as it arrives. See `RunContext.onStatus`. */
    onStatus?: (note: string) => void;
  }): Promise<{ ok: boolean; report: string; toolCalls: number; ms: number }>;
}

let services: ToolServices | null = null;

/**
 * Called ONCE by ayin's core before any tool runs. Calling it again replaces the services, which is
 * what a test needs and what nothing else should do.
 */
export function initToolRuntime(next: ToolServices): void {
  services = next;
}

function require_(): ToolServices {
  if (!services) {
    throw new Error(
      'tool runtime not initialized — a tool asked for the model or the log before ayin wired them. ' +
        'Core must call initToolRuntime() at boot.',
    );
  }
  return services;
}

/** The model, for a tool that needs one. The only route from `tools/` to an LLM. */
export function toolLlm(): ToolLlm {
  return require_().llm;
}

/** The log, for a tool that has something worth recording. */
export function toolSubagent(): ToolServices['subagent'] {
  return require_().subagent;
}

/** Open a phase inside the current tool call. Release it when the phase ends. */
export function toolTrace(name: string, opts?: ToolTraceOptions): ToolTrace {
  return services ? services.trace.open(name, opts) : NOOP_TRACE;
}

/** The current tool call's own node: put the call's resources, counts and evals here. */
export function toolCallTrace(): ToolTrace {
  return services ? services.trace.call() : NOOP_TRACE;
}

/**
 * UNSET TRACING IS A NO-OP — the one delegate that does not throw. A missing model or log would make a
 * tool look like it worked; a missing trace only means nothing was recorded, and a gate or a script
 * that calls `execute` without the host must not fail for want of an observer.
 */
const NOOP_TRACE: ToolTrace = { set() {}, resource() {}, count() {}, event() {}, addEval() {}, fail() {}, release() {} };

export function toolLog(): ToolLogger {
  return require_().log;
}

/** Progress for the user. */
export function toolReport(message: string): void {
  require_().report(message);
}

export function toolShell(): ToolShell {
  return require_().shell;
}

/** Where a tool PUTS what it produces. Core owns the path; the tool names only the kind. */
export function toolWorkDir(kind: 'diagrams'): string {
  return require_().workDir(kind);
}

export function toolStructure(): ToolStructure {
  return require_().structure;
}

/** Ask the operator. Resolves null when there is nobody to ask — treat that as "no". */
export function toolConfirm(
  question: string, choices: ToolChoice[], opts?: { subtitle?: string },
): Promise<string | null> {
  return require_().confirm(question, choices, opts);
}

export function toolOpenInEditor(path: string): Promise<boolean> {
  return require_().openInEditor(path);
}

export function toolConfig(key: string): string | undefined {
  return require_().config(key);
}

/**
 * This tool's prompt bundle. Resolved on CALL, never cached at module scope: a tool module can be
 * imported before core wires the runtime, and `const x = toolPrompts('ns')` at module scope would
 * throw at import time instead of at use — turning a wiring mistake into an unloadable module.
 */
export function toolPrompts(namespace: string): ToolPrompts {
  return require_().prompts(namespace);
}

export function toolBackendUrl(): string {
  return require_().backendUrl();
}

/** True once core has wired the runtime. For diagnostics and gates, not for branching in a tool. */
export function toolRuntimeReady(): boolean {
  return services !== null;
}
