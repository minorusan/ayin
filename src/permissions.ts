/**
 * Permissions — controls which tool calls the agent can make.
 *
 * Whitelist rules:
 *   - Exact match: "read_file" → all read_file calls allowed
 *   - Prefix match: "bash npm" → allows "npm install", "npm run build", etc.
 *   - Param match: "bash npm install" → allows only "npm install ..."
 *
 * Default whitelist: read_file, grep, find_files (read-only, safe)
 * Everything else requires permission dialog.
 *
 * Dialog options:
 *   - Allow once: this specific call only
 *   - Allow all <tool>: whitelist the tool name
 *   - Allow all <tool> <prefix>: whitelist tool + arg prefix
 *   - Deny: stop the agent loop
 */

import { showDialog, type DialogOption } from './dialog.js';
import { log } from './log.js';
import { HEADLESS } from './ui.js';
import { isFullMode } from './full-mode.js';
import { newBranchCreations } from './tools/git/branch.js';

/**
 * Skip the confirmation prompts for this SESSION.
 *
 * Starts from `--dangerously-skip-permissions` and can be toggled at runtime with `/skip-permissions`
 * — the benchmark case: running the same prompt against several agents and wanting none of them to
 * stop on a dialog.
 *
 * DELIBERATELY NOT PERSISTED. `modes.ts` persists its toggles because a mode you must re-enable every
 * session is a mode you stop using; the opposite reasoning applies here. A permission gate that
 * silently stayed off after a restart is one nobody remembers turning off, and the first they learn
 * of it is the thing it would have stopped.
 *
 * It also does NOT reach the push/pull/checkout guard — that check runs first, above every rule here,
 * and under a skip flag it DENIES rather than allows. Those are unrecoverable and public; the only
 * safe answer with nobody watching is no.
 */
let skipPermissions = process.argv.includes('--dangerously-skip-permissions') || isFullMode();

export function isSkippingPermissions(): boolean { return skipPermissions; }

/** Returns the new state. Session-scoped: nothing is written to disk. */
export function setSkipPermissions(on: boolean): boolean {
  skipPermissions = on;
  log(on ? 'WARN' : 'INFO', on ? 'permissions_skipped_on' : 'permissions_skipped_off', {});
  return skipPermissions;
}
// Read-only mode (env AYIN_READONLY=1): hard-deny anything outside the safe read whitelist,
// even in headless. For callers that must NUDGE, never edit (e.g. the premortem-hound doggo).
const READONLY = process.env.AYIN_READONLY === '1';

interface WhitelistEntry {
  tool: string;
  prefix?: string;  // optional param prefix (e.g. "npm install")
}

/**
 * Also allowed read-only, though never auto-approved elsewhere. `finish` above all: a read-only agent
 * that cannot finish cannot report. Measured: the first phase reviewer (plan/review.ts) read every
 * file, was refused finish three times, and was ended as lost with its verdict unsaid.
 */
const READONLY_EXTRA = new Set(['finish', 'list_dir', 'find_references', 'expand_method']);

// Default safe tools — read-only, no side effects. `list_dir` belongs here with `find_files`: asking
// "Allow list_dir?" before the very first look at a folder the operator just pointed at made an ordinary
// "read the files in inputs/" request open with a permission popup, while the reads after it did not.
const whitelist: WhitelistEntry[] = [
  { tool: 'read_file' },
  { tool: 'read_files' },
  { tool: 'grep' },
  { tool: 'find_files' },
  { tool: 'list_dir' },
  { tool: 'web_search' },
  { tool: 'web_fetch' },
  // Reads an image file into the next model call — the image twin of read_file.
  { tool: 'look' },
  // Not a side effect at all: it only switches this turn from chat to task. Every edit after it still
  // asks. Prompting for it read "Allow start_task? … Allow all start_task starting with \"Create\"".
  { tool: 'start_task' },
  // The end of a task: a report, nothing on disk. Asking read "Allow finish? … starting with \"Created\"".
  { tool: 'finish' },
];

/**
 * Operations that are confirmed EVERY time, whatever the whitelist says.
 *
 * Added after the agent pushed to a remote without being asked. Three separate holes let it:
 * `HEADLESS` auto-approved every tool call; "Allow all bash" whitelists the *whole tool* for the
 * session; and the prefix option offers `git` as a one-word prefix, so approving a single
 * `git status` silently approves every `git push` after it. Each is reasonable on its own and
 * together they mean one careless Enter authorises rewriting a remote.
 *
 * These are the operations whose blast radius leaves the machine or discards work that was never
 * committed — a push is public and cannot be un-published, a pull and a checkout can both destroy
 * uncommitted changes. They are never whitelisted, never prefix-matched, and never auto-approved.
 *
 * Over-triggering is deliberate: a needless confirmation costs one keystroke, a missed one cost the
 * incident this exists to prevent.
 */
const ALWAYS_CONFIRM_GIT = /(^|\s)(push|pull|checkout)(\s|$)/;

/** The dangerous git operation in this command, or null. Checks each shell segment separately so
 *  `git log | grep checkout` is not mistaken for a checkout. */
export function dangerousShellOp(command: string): string | null {
  for (const segment of command.split(/&&|\|\||;|\||\n/)) {
    if (!/(^|\s)git(\s|$)/.test(segment)) continue;
    const m = segment.match(ALWAYS_CONFIRM_GIT);
    if (m) return `git ${m[2]}`;
  }
  return null;
}

/**
 * A SHELL PREFIX APPROVES COMMANDS, NOT STRINGS THAT START WITH THEM.
 *
 * Matching `command.startsWith(prefix)` meant "Allow all bash starting with arduino-cli" also approved
 * `arduino-cli version && rm -rf ~`, and the offer built from `cd <project> && arduino-cli compile …` was
 * "starting with cd <project>" — one keystroke from approving anything run from that folder. Measured in a
 * mentoring session: the agent prefixed every command with `cd <cwd> &&`, so the approval the operator had
 * given (`arduino-cli`) never matched and the only prefixes offered were the dangerous ones.
 *
 * So: split on && || ; | and newlines; a bare `cd <dir>` part is navigation and is skipped; EVERY other
 * part must start with an approved prefix at a word boundary; a command substitution, a backtick or a
 * redirect into a file matches nothing (those are where a harmless head hides a harmful body).
 */
function shellParts(command: string): string[] {
  return command.split(/&&|\|\||;|\||\n/).map((p) => p.trim()).filter(Boolean);
}
const CD_ONLY = /^cd(\s+\S+)?$/;
function hidesWork(command: string): boolean {
  const scrubbed = command.replace(/\d?>&\d/g, '').replace(/\d?>>?\s*\/dev\/null\b/g, '');
  return /\$\(|`|<\(|>/.test(scrubbed);
}
/** The part of a shell command an approval is about: its first part that is not a `cd`. */
export function shellHead(command: string): string {
  return shellParts(command).find((p) => !CD_ONLY.test(p)) ?? '';
}
/**
 * A pipe stage that only reshapes the text it is given. "Allow all du" approving `du … | sort -hr | head`
 * is what the operator meant; refusing it made every prefix useless for the commonest shape of a read.
 * Only after a `|` (as a first command they would be approvals nobody gave), and never with an
 * option that writes (`sort -o`, `uniq in out` is excluded by refusing a second operand-free form).
 */
const PIPE_FILTER = /^(sort|head|tail|wc|grep|cut|uniq|tr|column|numfmt)(\s|$)/;
function isPipeFilter(part: string): boolean {
  return PIPE_FILTER.test(part) && !/(^|\s)(-o|--output)(\s|=|$)/.test(part) && !/^uniq\s+(\S+\s+){0,}[^-\s]\S*\s+[^-\s]\S*$/.test(part);
}

export function shellPrefixApproves(command: string, prefixes: string[]): boolean {
  if (!prefixes.length || hidesWork(command)) return false;
  // Each `&&`/`||`/`;`/newline segment is a command; within one, stages after the first `|` may be filters.
  const work = command.split(/&&|\|\||;|\n/).flatMap((seg) => {
    const [first, ...rest] = seg.split('|').map((p) => p.trim()).filter(Boolean);
    if (first === undefined) return [];
    return [first, ...rest.filter((p) => !isPipeFilter(p))];
  }).filter((p) => !CD_ONLY.test(p));
  return work.length > 0 && work.every((part) => prefixes.some((pre) => part === pre || part.startsWith(`${pre} `)));
}

export function isWhitelisted(tool: string, params: Record<string, string>): boolean {
  if (tool === 'bash') {
    if (whitelist.some((e) => e.tool === 'bash' && !e.prefix)) return true;
    return shellPrefixApproves(params.command || '', whitelist.filter((e) => e.tool === 'bash' && e.prefix).map((e) => e.prefix!));
  }
  for (const entry of whitelist) {
    if (entry.tool !== tool) continue;
    if (!entry.prefix) return true; // tool-level whitelist
    // Check if the primary param starts with the prefix
    const primaryValue = getPrimaryParam(tool, params);
    if (primaryValue && primaryValue.startsWith(entry.prefix)) return true;
  }
  return false;
}

function getPrimaryParam(tool: string, params: Record<string, string>): string {
  // The "main" param for each tool, used for prefix matching
  switch (tool) {
    case 'bash': return params.command || '';
    case 'write_file': return params.path || '';
    case 'plan': return params.goal || '';
    case 'build': return params.plan_file || '';
    default: return Object.values(params)[0] || '';
  }
}

function addToWhitelist(tool: string, prefix?: string): void {
  // Don't duplicate
  const exists = whitelist.some(e =>
    e.tool === tool && e.prefix === prefix
  );
  if (!exists) {
    whitelist.push({ tool, prefix });
    log('INFO', 'permission_whitelist_add', { tool, prefix: prefix || '(all)' });
  }
}

export type PermissionResult = 'allow' | 'deny';

/**
 * Was there anybody to ASK? The one expression the guard and the recovery must agree on.
 *
 * `checkPermission` refuses a dangerous op outright in exactly these modes, because there is no
 * dialog to show — and the caller then has to know that the refusal was AUTOMATIC rather than a
 * person saying no. Those are different events with opposite correct responses: an operator's "no"
 * ends the turn because the next move is theirs, and a refusal nobody was asked for must not, or the
 * turn dies on a question that was never put to anyone.
 *
 * Exported as a function rather than duplicated at the call site, because it was duplicated: the
 * denial listed all three modes and the recovery in `agent.ts` checked only `HEADLESS`. Measured
 * twice — the same bug, found and fixed for headless, then for read-only, and still live in bypass
 * mode. A 21-tool-call session ended silently the moment the model tried `git checkout --` to revert
 * its own edit, with no report and nothing for the operator to read.
 */
export function deniedWithoutAsking(): boolean {
  return HEADLESS || skipPermissions || READONLY;
}

/**
 * Check permission for a tool call. Shows dialog if not whitelisted.
 * Returns 'allow' or 'deny'.
 */
export async function checkPermission(
  tool: string,
  params: Record<string, string>,
  reason?: string,
): Promise<PermissionResult> {
  const primaryValue = getPrimaryParam(tool, params);

  // FIRST, before every other rule — a whitelist, a skip flag or headless mode must not be able to
  // wave these through. This is the one check that no configuration can turn off.
  //
  // ONLY A SHELL COMMAND IS A GIT OPERATION. Every other tool's first parameter is prose or a path, and
  // scanning it denied a `finish` whose summary REPORTED that a checkout had been refused.
  const danger = dangerousShellOp(tool === 'bash' ? primaryValue : '');
  if (danger) {
    // Creating a NEW branch discards nothing and fails if the name is taken, so with nobody watching it
    // is allowed; the bash tool then points it at `<remote>/<name>`, not at its base. Interactively it
    // is still asked. Only the exact creation shapes count — see `tools/git/branch.ts`.
    if (deniedWithoutAsking() && newBranchCreations(primaryValue)) {
      log('INFO', 'permission_new_branch_allowed_unattended', { tool, param: primaryValue.slice(0, 200) });
      return 'allow';
    }
    // Nobody is watching a headless run, and there is no popup to show. The only safe answer to
    // "may I push?" with no human present is no.
    if (deniedWithoutAsking()) {
      log('WARN', 'permission_dangerous_denied_unattended', { tool, op: danger, param: primaryValue.slice(0, 200) });
      return 'deny';
    }
    const choice = await showDialog(
      `Allow ${danger}?`,
      // Deliberately NO "allow all" and no prefix option: those are exactly what let one approval
      // authorise every later push. This asks every single time, by design.
      [{ label: 'Allow once', key: 'y' }, { label: 'Deny (stop agent)', key: 'n', danger: true }],
      {
        target: primaryValue,
        subtitle: 'always confirmed — this cannot be whitelisted',
        body: reason || undefined,
        footer: '↑↓ select · Enter confirm · Esc = deny',
      },
    );
    const allowed = choice === 0;
    log(allowed ? 'INFO' : 'WARN', allowed ? 'permission_dangerous_allowed' : 'permission_dangerous_denied',
      { tool, op: danger, param: primaryValue.slice(0, 200) });
    return allowed ? 'allow' : 'deny';
  }

  if (READONLY) {
    const ok = READONLY_EXTRA.has(tool) || isWhitelisted(tool, params);
    log('INFO', ok ? 'permission_readonly_allow' : 'permission_readonly_deny', { tool });
    return ok ? 'allow' : 'deny';
  }
  if (skipPermissions || HEADLESS) {
    log('INFO', 'permission_skip', { tool });
    return 'allow';
  }
  if (isWhitelisted(tool, params)) return 'allow';

  // Build prefix options for "allow all starting with..." — for a shell command, from the part the
  // approval is about (never a leading `cd`), and none at all when it hides work a prefix cannot see.
  const prefixBase = tool === 'bash' ? (hidesWork(primaryValue) ? '' : shellHead(primaryValue)) : primaryValue;
  const prefixParts = prefixBase.split(/\s+/).filter(Boolean);
  const prefixOptions: string[] = [];
  if (prefixParts.length >= 2) {
    // e.g. "npm install express" → offer "npm install" and "npm"
    prefixOptions.push(prefixParts.slice(0, 2).join(' '));
    if (prefixParts.length >= 3) {
      prefixOptions.push(prefixParts.slice(0, 1).join(' '));
    }
  }

  const options: DialogOption[] = [
    { label: 'Allow once', key: 'y' },
    { label: `Allow all ${tool}`, key: 'a' },
  ];

  for (const prefix of prefixOptions) {
    options.push({ label: `Allow all ${tool} starting with "${prefix}"`, note: 'prefix' });
  }

  options.push({ label: 'Deny (stop agent)', key: 'n', danger: true });

  // Structured, not concatenated: the tool is the question, the path/command is the TARGET (shown in
  // full and wrapped — a truncated "/Users/…/clea…" tells you nothing about what you're approving),
  // and the agent's reason is the body. The dialog wraps each part and sizes itself to fit.
  const size = tool === 'write_file' && params.content !== undefined
    ? `${(params.content.length / 1024).toFixed(1)} KB`
    : '';
  const choice = await showDialog(
    `Allow ${tool}?`,
    options,
    {
      target: primaryValue || '(no argument)',
      subtitle: size ? `writing ${size}` : undefined,
      body: reason || undefined,
      footer: '↑↓ select · Enter confirm · Esc = deny',
    },
  );

  if (choice === -1 || choice === options.length - 1) {
    log('INFO', 'permission_denied', { tool, param: primaryValue.slice(0, 200) });
    return 'deny';
  }

  if (choice === 0) {
    // Allow once — no whitelist change
    log('INFO', 'permission_allow_once', { tool, param: primaryValue.slice(0, 200) });
    return 'allow';
  }

  if (choice === 1) {
    // Allow all <tool>
    addToWhitelist(tool);
    return 'allow';
  }

  // Allow with prefix
  const prefixIdx = choice - 2;
  if (prefixIdx >= 0 && prefixIdx < prefixOptions.length) {
    addToWhitelist(tool, prefixOptions[prefixIdx]);
    return 'allow';
  }

  return 'allow';
}

/** A denied call as the explanation prompt sees it: every parameter whole, a write's body cut to its
 *  size (the explanation is about what the call would do, not about the content it would write). */
export function deniedCallText(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([k, v]) => (k === 'content' && v.length > 400 ? `${k}=<${v.length} chars>` : `${k}=${v.length > 4000 ? `${v.slice(0, 4000)}…` : v}`))
    .join(', ');
}
