/**
 * Tools — definitions for the LLM system prompt + execution.
 *
 * Each tool has:
 *   - XML definition (for the system prompt, Qwen3 Coder format)
 *   - execute() function that runs it and returns string output
 */

import { log } from './log.js';
import { isNaamah } from './modes.js';
import { HEADLESS } from './ui/headless.js';
import { arbiterMode, toolWithheld } from './subagents.js';
import { isQaPending } from './qa/index.js';
import { isPresenterForcePending, isPresenterSessionEnabled } from './presenter/index.js';
import { getConfigString, getPrompt } from './prompts.js';
import { prompts, packagePath } from './prompts-service.js';
import type { Tool } from './tools/base.js';
import { ensureToolRuntime } from './tool-wiring.js';
import { discoverTools, extraToolDirs } from './tools/loader.js';
import { isUnityProject } from './indulge/attributors/unity.js';
import { corpusSummary } from './indulge/inject.js';
import { activeContextTokens, toolCallInstructions, toolMode } from './llm/manager.js';

export { cancelActiveToolExecution } from './tools/lib.js';

/**
 * The registry is DISCOVERED, not declared.
 *
 * Every tool used to be an object literal in this file. That made it the one place both the public repo
 * and any private copy had to edit to add anything — the merge conflict that makes a private fork
 * unworkable, and that a submodule would not have solved either, since a static registry still has to
 * name what it loads. Now a tool is a file in `tools/defs/`, and adding one touches nothing that exists.
 *
 * `AYIN_TOOL_DIRS` (or config `toolDirs`) adds directories, which is how a private or employer-specific
 * tool set is installed WITHOUT a fork, and the seam an MCP client needs: an MCP server's tools are known
 * at runtime and can never appear in a compiled array.
 */
const CWD = process.cwd();

let tools: Tool[] = [];
let ready: Promise<void> | null = null;


// ── Tool registry ───────────────────────────────────────────────────

/**
 * Tool names are GLOBALLY UNIQUE, and a collision is a HARD ERROR at boot.
 *
 * The model calls a tool by its bare name, so two entries sharing one would silently shadow in the
 * map — last registration wins — while the system prompt happily advertises both. The symptom is a
 * tool that "sometimes does the wrong thing", which is about the worst bug shape there is: it looks
 * like the model misbehaving. Failing at import is loud, immediate, and impossible to ship past.
 */
// Built by `loadTools`, not at module scope: the registry no longer exists until discovery has run.
// Left at module scope it stayed EMPTY while `getAllTools()` returned all sixteen — so name lookup
// silently found nothing and every tool call would have failed with "unknown tool" against a catalogue
// the prompt had just advertised. The duplicate check moved with it, into the loader.
const toolMap = new Map<string, Tool>();

// ── prompt provisioning ─────────────────────────────────────────────
// A tool ships its prompt texts next to its own code and declares that directory. Here — at
// registration, once, at boot — ayin copies anything missing into the operator's local store and
// hands the tool back a bundle bound to LOCAL. The tool then loads by id and never learns where
// the files actually are, which is what lets tools live in their own repo.
//
// Materialization NEVER overwrites a local file, so an operator's edit survives every upgrade;
// a newly shipped prompt id appears on the next boot. Failure to provision one tool must not take
// the agent down — the tool throws a clear error if it later asks for a prompt it never got.

/**
 * A TOOL'S DESCRIPTION IS PROMPT TEXT, so it lives in a file like every other prompt.
 *
 * It is the sentence the model reads to decide whether to call the tool — the highest-leverage text
 * in the whole system per character, and it was a string literal in the middle of a TypeScript file:
 * invisible to anyone tuning behaviour, undiffable as content, and unchangeable without a rebuild.
 * That is exactly the rule this repo already applies to every other prompt.
 *
 * `prompts/tools/<tool name>.txt`, materialized into the operator's store like the rest, so it can be
 * edited on a running install and survives upgrades. A tool with no file keeps the description in its
 * source, so nothing breaks and a third-party tool needs no file at all.
 */
function applyDescriptionOverrides(list: Tool[]): void {
  try {
    const { bundle } = prompts.register('tools', packagePath('prompts', 'tools'));
    for (const t of list) {
      if (!bundle.has(t.name)) continue;
      const text = bundle.get(t.name).trim();
      if (text) (t as { description: string }).description = text;
    }
  } catch (err) {
    // A missing or unreadable directory must never stop the agent starting: the inline descriptions
    // are a complete fallback, and a tool that cannot be described is still a tool that runs.
    log('WARN', 'tool_descriptions_unavailable', { error: err instanceof Error ? err.message : String(err) });
  }
}

function provisionToolPrompts(list: Tool[]): void {
  for (const t of list) {
    if (!t.promptsSourceDir || typeof t.bindPrompts !== 'function') continue;
    try {
      const { bundle, materialized } = prompts.register(t.name, t.promptsSourceDir);
      t.bindPrompts(bundle);
      if (materialized.length > 0) {
        log('INFO', 'prompts_materialized', { tool: t.name, ids: materialized.join(',') });
      }
    } catch (err) {
      log('WARN', 'prompts_provision_failed', {
        tool: t.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}



// Hand `tools/` the model and the log. Nothing under `tools/` imports `llm/manager` or `log` any more,
// so no tool can become a second door to the provider. See `tool-wiring.ts` for why the delegates are
// built there rather than inline here.
ensureToolRuntime();

/**
 * Load once. Duplicate names are FATAL: the model calls a tool by its bare name, so two tools answering
 * to one means the wrong one runs and the transcript cannot say which. Discovery makes that reachable in
 * a way a hand-written array did not — an installed package can collide with a built-in — so it is
 * refused rather than resolved by load order.
 */
export async function loadTools(): Promise<void> {
  if (ready) return ready;
  ready = (async () => {
    const report = await discoverTools(extraToolDirs(getConfigString));
    for (const f of report.failed) {
      // Reported, never silent: a tool that vanishes without explanation looks exactly like a model that
      // forgot it exists, and the operator has no way to tell the difference.
      log('ERROR', 'tool_module_failed', { module: f.module, error: f.error });
    }
    if (report.duplicates.length) {
      throw new Error(`duplicate tool name(s): ${report.duplicates.join('; ')}`);
    }
    assertSlashOnlyReachable(report.tools);
    // WITHHELD, NOT REFUSED. A subagent must not delegate further, and neither must a session the
    // operator started with `--disallow-subagents`. Dropping the tool here means the model never sees
    // it — where letting it exist and refuse would cost a round to discover that. See `subagents.ts`.
    tools = report.tools.filter((t) => !toolWithheld(t.name));
    toolMap.clear();
    for (const t of tools) toolMap.set(t.name, t);
    applyDescriptionOverrides(tools);
    provisionToolPrompts(tools);
    log('INFO', 'tools_loaded', {
      count: String(tools.length),
      modelCallable: String(tools.filter((x) => !x.slashOnly).length),
      failed: String(report.failed.length),
      extraDirs: String(extraToolDirs(getConfigString).length),
    });
  })();
  return ready;
}

export function getTool(name: string): Tool | undefined {
  assertLoaded();
  return toolMap.get(name);
}

/**
 * The tool a slash command runs directly, or undefined. `cmd` may carry the leading slash.
 *
 * Refused on collision for the same reason duplicate NAMES are: two tools answering to `/jira` means the
 * operator cannot tell which one ran, and load order is not an answer an operator can reason about. It
 * throws rather than picking, and names both tools.
 */
export function findToolBySlash(cmd: string): Tool | undefined {
  assertLoaded();
  const want = cmd.replace(/^\//, '').trim().toLowerCase();
  if (!want) return undefined;
  const hits = tools.filter((t) => t.slash?.command.toLowerCase() === want);
  if (hits.length > 1) {
    throw new Error(`slash command "/${want}" is claimed by ${hits.map((t) => t.name).join(' and ')}`);
  }
  return hits[0];
}

/** Every tool that declares a slash command, for `/help`. */
export function slashTools(): Tool[] {
  assertLoaded();
  return tools.filter((t) => t.slash);
}

function assertLoaded(): void {
  if (!ready) {
    throw new Error('tools were read before discovery — core must await loadTools() at boot');
  }
}

/**
 * A slash-only tool with no slash command is reachable by NOBODY — hidden from the model and typed by
 * no one. Caught at boot rather than discovered as a tool that silently never runs.
 */
function assertSlashOnlyReachable(list: Tool[]): void {
  const orphan = list.filter((t) => t.slashOnly && !t.slash).map((t) => t.name);
  if (orphan.length) {
    throw new Error(`tool(s) marked slashOnly with no slash command — unreachable: ${orphan.join(', ')}`);
  }
}

export function getAllTools(): Tool[] {
  assertLoaded();
  return tools;
}

/**
 * The tools the MODEL may choose from — everything except the slash-only ones.
 *
 * One list feeds the prompt catalogue, the native tool schemas and the unknown-tool hint, so a tool
 * hidden from one and offered by another cannot happen. `getAllTools()` stays the full set for name
 * resolution and `/help`: a slash-only tool still exists, it is just not the agent's to reach for.
 */
/**
 * THE WORK SET — what a non-interactive turn is allowed to choose from.
 *
 * Tool schemas are not free and they are not counted: measured, the 28 callable tools are 27,534 chars
 * of JSON = ~7,648 tokens, 19% of a 40,000 window, spent before the task is read. `prompt_coverage`
 * never saw them, so every context figure ayin logged was 19 points optimistic — round 349 of
 * one run reported 108% while actually sitting near 127%.
 *
 * What stays is what a turn that reads, edits and verifies actually reaches for, plus the two the
 * operator has called load-bearing: `subagent` (how ayin does anything at depth) and `corpus_search`
 * (ayin is built for RAG). What goes is the domain furniture — Unity prefabs, Jira, diagrams —
 * which on a Python bug is ~2,370 tokens of schema describing tools the turn will never call, and the
 * search tools `bash` already subsumes (`grep` alone is 635 tokens, three times `bash`).
 *
 * INTERACTIVE SESSIONS ARE UNTOUCHED. There the catalogue is the point — the operator asks for a
 * diagram and ayin must know it can draw one.
 */
const WORK_TOOLS = new Set([
  'read_file', 'read_files', 'write_file', 'str_replace',
  'bash', 'explore', 'corpus_search', 'subagent', 'finish',
  // EYES. Without this the skeptic pass can render a figure and still not look at it, which is the
  // exact gap it exists to close — rendered-output bugs got an edit 1/6 against 12/13 elsewhere.
  'look',
  /**
   * NOT OPTIONAL HERE. `read_file` on a file past the window cap returns STRUCTURE and tells the
   * model to fetch bodies with this — so withholding it leaves a turn holding a map, instructed to
   * use a tool that is not in its catalogue, with nothing to do but go back to guessing offsets.
   * Two parameters; the schema is among the smallest in the set.
   */
  'expand_method',
]);

let leanTools = false;
/** Turned on for a headless turn; see `WORK_TOOLS`. `AYIN_ALL_TOOLS=1` opts back out. */
export function setLeanTools(on: boolean): void { leanTools = on && process.env.AYIN_ALL_TOOLS !== '1'; }
export function isLeanTools(): boolean { return leanTools; }

/**
 * WHAT KIND OF PROJECT IS THIS, for `Tool.projects`. Cheap, cached, and silent about what it cannot
 * tell: an empty set means "no idea", and no idea means every tool is offered.
 *
 * Deliberately NOT the executor's project detection, which is about how to build and test a thing and
 * costs a directory walk. This answers a much smaller question — is there an `Assets/` beside a
 * `ProjectSettings/` — and it answers it once per process, because the working
 * directory of a session does not change under it.
 */
let kinds: Set<string> | null = null;
function projectKinds(): Set<string> {
  if (kinds) return kinds;
  kinds = new Set<string>();
  const root = process.cwd();
  try {
    if (isUnityProject(root)) kinds.add('unity');
  } catch { /* an unreadable cwd is "no idea", which offers everything */ }
  return kinds;
}

/** For the gate, and for a session that changes directory: forget what was detected. */
export function _resetProjectKinds(): void {
  kinds = null;
}

export function modelTools(): Tool[] {
  assertLoaded();
  // The design workflow is OFF by default (`modes.ts#isNaamah`), and off means the tool is not in the
  // catalogue either. Withholding the PROMPT alone would leave a tool in the list with no instructions
  // for it, which is how a model invents its own workflow for one. `getAllTools()` still has it, so
  // `/help` and name resolution are unaffected.
  const withoutDesign = isNaamah() ? tools : tools.filter((t) => t.name !== 'naamah');
  // Headless is always a task (`modes.ts#inTask`), so it has no door into one. A conversation is declared both
  // ends of a task ALL THE TIME: the list sits at the front of the prompt, and one that changed when a turn
  // became a task, and back with the next message, made the model re-read the whole conversation twice a turn.
  // `finish` gets its own description there: the shipped one says a plain reply is unfinished work.
  const offered = withoutDesign.filter((t) => !t.slashOnly && !(HEADLESS && t.name === 'start_task'))
    .map((t) => (!HEADLESS && t.name === 'finish' ? { ...t, description: getPrompt('finishInteractive') } : t));
  // A tool withheld here is withheld from the catalogue, the native schemas and the unknown-tool hint
  // alike — the same invariant the comment above states, applied to the work set.
  /**
   * SCOPED OUT, when this project is known to be a different kind. `projects` carries the reasoning;
   * the rule here is only that an UNKNOWN project keeps everything, because a tool hidden by a wrong
   * guess is worse than a tool nobody needed.
   */
  const here = projectKinds();
  const relevant = here.size === 0
    ? offered
    : offered.filter((t) => !t.projects?.length || t.projects.some((k) => here.has(k)));
  return leanTools ? relevant.filter((t) => WORK_TOOLS.has(t.name)) : relevant;
}

/**
 * THE SCHEMAS AS THEY ARE DECLARED TO THE RUNTIME — one shape, built in one place.
 *
 * `llm/manager.ts` sends this and the window budget measures it, so the two cannot drift: a schema the
 * request carries and the budget does not count is context spent with nobody having decided to spend it.
 */
export function modelToolSchemas(): Array<{ name: string; description: string; parameters: Array<{ name: string; type: string; description: string; required?: boolean }> }> {
  return modelTools().map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters.map((p) => ({ name: p.name, type: p.type, description: p.description, required: p.required })),
  }));
}

/**
 * What the declared schemas cost, in characters — 0 in prompt mode, where the catalogue is already
 * inside the system message and counted with it.
 *
 * Native schemas ride OUTSIDE `messages`, so every size computed from message content missed them:
 * the window budget overspent by their size, `prompt_coverage` reported headroom that was not there,
 * and the chars-per-token calibration divided message characters by a token count that included the
 * schemas, got ~2.1, and rejected it as implausible on every call — so the budget stayed on its
 * pessimistic fallback for good. Measured over the local logs: 365 rejections, one calibrated session.
 */
export function declaredSchemaChars(): number {
  if (toolMode() !== 'native') return 0;
  return JSON.stringify(modelToolSchemas()).length;
}

// ── System prompt XML ───────────────────────────────────────────────

/**
 * THE PART OF THE PROMPT THAT DEPENDS ON WHERE WE ARE.
 *
 * The selection guidance in `system.txt` names find_files, grep, read_file(s), bash, str_replace and
 * write_file — the set it was written for. It never grew when the Unity tools arrived, so a session
 * in a Unity repository was told how to choose between seven generic tools and nothing at all about
 * the eight that understand the assets in front of it. Measured against the shipped prompt: not one
 * of prefab_inspect, prefab_edit, animator_inspect, find_references, map_dependencies, explore,
 * corpus_search or expand_method appears in it. Reported from the other side as *"tool discovery is
 * manual — had to use ayin_help to learn the full toolset"*.
 *
 * In NATIVE mode the catalogue is deliberately absent (see below), which makes the guidance the only
 * steer there is — so stale guidance costs more there, not less.
 *
 * Scoped by the same detection that scopes the catalogue, so a TypeScript repository pays nothing for
 * Unity advice. Absent means absent: a project kind with no block contributes an empty string rather
 * than a paragraph of hedging about what might apply.
 */
function projectBlock(): string {
  const here = projectKinds();
  const blocks: string[] = [];
  if (here.has('unity')) blocks.push(getPrompt('projectUnity'));
  const corpus = corpusHere();
  if (corpus) blocks.push(getPrompt('projectCorpus', { NOTES: String(corpus.notes), DOMAINS: corpus.domains.join(', ') }));
  return blocks.length ? `\n${blocks.join('\n\n')}\n` : '';
}

/** Read once per process: the system prompt must keep the same bytes all session. */
let corpusFound: ReturnType<typeof corpusSummary> | undefined;
function corpusHere(): ReturnType<typeof corpusSummary> {
  return corpusFound === undefined ? (corpusFound = corpusSummary(CWD)) : corpusFound;
}

/** What a task holds the turn to. Headless reads it in the system prompt; a conversation when it starts one. */
export function taskContract(): string {
  const reviewed = isQaPending() || isPresenterSessionEnabled() || isPresenterForcePending();
  return getPrompt('modeTask', {
    REVIEW: reviewed ? getPrompt('modeTaskReview') : '',
    // Unattended, the report is all anybody will see. In a conversation it is a reply to someone who watched.
    REPORT: getPrompt(HEADLESS ? 'modeTaskReport' : 'modeTaskReply'),
  });
}

/** The same bytes for the whole session, whatever mode the turn is in: a changed prefix is re-read in full. */
function modePrompt(): string {
  return HEADLESS ? taskContract() : getPrompt('modeChat');
}

export function toolsSystemPrompt(): string {
  assertLoaded();
  // NATIVE tool declaration: the provider hands the schemas to the runtime, which renders them in its
  // own template. Listing them here as well would give the model the same tools twice in two formats,
  // and an instruction to use ours while the template primes its own (measured: ~2K wasted tokens per
  // round for a full tool set, and a visibly worse investigation). One line replaces the catalogue —
  // enough to tell the model tools exist, none of the duplication.
  if (toolMode() === 'native') {
    return getPrompt('system', {
      MODE: modePrompt(),
      WORKING_DIR: CWD,
      CONTEXT_TOKENS: String(activeContextTokens() || 16384),
      TOOLS: 'Your tools are declared to the runtime; call them directly.',
      TOOL_CALL_FORMAT: '',
      PROJECT: projectBlock(),
    });
  }
  const toolDefs = modelTools().map(t => {
    const params = t.parameters
      .map(p => `  - ${p.name} (${p.type}${p.required === false ? ', optional' : ''}): ${p.description}`)
      .join('\n');
    return `${t.name}: ${t.description}\n  Parameters:\n${params}`;
  }).join('\n\n');

  /**
   * TELL THE ARBITER IT HAS NO SHELL, BEFORE IT FINDS OUT ONE ROUND AT A TIME.
   *
   * The withheld-tool refusal names the replacement, which stops the loop — but it is still discovered
   * the expensive way. Measured on a four-phase build: SEVEN `bash` attempts before the first phase was
   * delegated, and again at the top of each phase, every one a full generation the operator waits
   * through. Withholding a tool without saying so is the same mistake as the "unknown tool" reply, one
   * layer earlier: the model cannot see the absence of something, only the failure of it.
   *
   * First in the tools block, because that is what it is about, and because position is load-bearing —
   * the middle of a prompt is skimmed.
   */
  const arbiterNote = arbiterMode() ? `${getPrompt('arbiter', {})}\n\n` : '';

  return getPrompt('system', {
      MODE: modePrompt(),
    WORKING_DIR: CWD,
    CONTEXT_TOKENS: String(activeContextTokens() || 16384),
    TOOLS: `${arbiterNote}${toolDefs}`,
    // The tool-call format is OWNED BY THE ACTIVE DIALECT (gemma/qwen), injected
    // here via the LLM manager. New prompts use {{TOOL_CALL_FORMAT}}; an older
    // persisted prompts.json that hardcodes the format simply ignores this var.
    TOOL_CALL_FORMAT: toolCallInstructions(),
    PROJECT: projectBlock(),
  });
}
