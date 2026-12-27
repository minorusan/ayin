/**
 * Permissions: does this tool call run, or does the operator decide first?
 *
 * DECIDED BY WHAT THE CALL DOES, not by the tool's name. In order, first match wins:
 *   1. git push / pull / checkout          asked every time; refused when nobody can be asked
 *   2. read-only mode                      reads run, everything else is refused
 *   3. headless, or prompts skipped        runs
 *   4. a read                              runs: read tools, a shell line of known reads, a GET to this machine
 *   5. a command that cannot be undone     asked every time, whatever was approved before (`irreversibleShellOp`)
 *   6. approved earlier in this session    runs
 *   7. an edit git can undo                runs (`edit-scope.ts`)
 *   8. anything else                       asked
 *
 * An approval covers an EFFECT: edits in one folder, or shell commands that start a certain way. It used to
 * cover a tool: "Allow all write_file" meant any path on the disk and still asked for `str_replace`, and
 * "starting with python3 -c" meant any code. Counted over one long session: 137 questions in 219 calls, nearly
 * all about harmless things, which is how an operator learns to press "Allow all bash".
 */

import { isDryRun } from './dry-run.js';
import { showDialog, type DialogOption } from './dialog.js';
import { log } from './log.js';
import { HEADLESS } from './ui.js';
import { isFullMode } from './full-mode.js';
import { newBranchCreations } from './tools/git/branch.js';
import { isReadOnlyShell } from './shell-readonly.js';
import { editFolder, editIsRecoverable, editIsWithin } from './edit-scope.js';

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

/** Tools that only look. Not in the list above because read-only mode has its own, narrower one. */
const READERS = new Set(['explore', 'status', 'find_references', 'expand_method', 'corpus_search', 'edit_history',
  'full_view', 'animator_inspect', 'prefab_inspect', 'unity_tests_which']);

/** One approval covers both: the operator says yes to edits in a folder, not to a tool. */
const EDITS = new Set(['write_file', 'str_replace', 'prefab_edit']);
/** Tools whose dry run writes nothing, so asking about it asks about a look. */
const DRY_RUNNERS = new Set(['prefab_edit', 'prefab_structure']);
const editFolders = new Set<string>();

/** The model server's ports. Looking at pages on this machine must not become a way around its endpoint. */
const modelPorts = (): string[] => ['11434', /:(\d+)/.exec((process.env.AYIN_OLLAMA_URL ?? '').replace(/^\w+:\/\//, ''))?.[1] ?? '11434'];
const readsOnly = (command: string): boolean => isReadOnlyShell(command, [], { closedPorts: modelPorts() });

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
 * Commands with no way back: they delete, stop something, publish, throw work away, or run a command this
 * reader cannot see. Only what is asked depends on this, never what an unattended run may do.
 *
 * Asked even under "Allow all bash": that answer is given to stop questions about builds and tests, and it
 * used to cover `rm -rf` too. A quoted `;` or a heredoc line can look like one; that costs a question. It is a
 * net for commands, not a sandbox: a script can still do anything.
 */
const NO_WAY_BACK = /^(rm|rmdir|unlink|shred|truncate|dd|mkfs\S*|kill|pkill|killall|shutdown|reboot|poweroff|halt|sudo|doas|eval|xargs)$/;
const GIT_LOSES = /^(reset\b.*--(hard|merge)|clean\b|restore\b|stash\s+(drop|clear)|branch\b.*\s(-\w*[dD]|--delete)|tag\b.*\s(-d|--delete)|rebase\b|filter-|update-ref\b|reflog\s+(expire|delete)|switch\b.*(-f|--discard|--force))/;
const ACTS: [RegExp, RegExp][] = [
  [/^(bash|sh|zsh|dash)$/, /^-\w*c\b/],
  [/^find$/, /(^|\s)-(delete|exec|execdir|ok|okdir)\b/],
  [/^(npm|pnpm|yarn|cargo|gem)$/, /^(publish|unpublish|yank)\b/],
  [/^systemctl$/, /(^|\s)(stop|restart|disable|mask|kill|poweroff|reboot)\b/],
  [/^docker$/, /(^|\s)(rm|rmi|prune|kill|stop|down)\b/],
];
const LEADS = /^(?:[({!\s]+|(?:then|do|else|time|nohup|command|exec|env)\s+|\w+=(?:"[^"]*"|'[^']*'|[^\s"'$]*)\s+)+/;

/** What cannot be undone in this command, as the operator would say it, or null. */
export function irreversibleShellOp(command: string): string | null {
  for (const part of command.split(/&&|\|\||[;|&\n]|\$\(|`/)) {
    const [head = '', ...rest] = part.replace(LEADS, '').trim().split(/\s+/);
    const name = head.replace(/^.*\//, '').replace(/^\\/, '');
    const args = rest.join(' ');
    if (NO_WAY_BACK.test(name)) return name;
    if (name === 'git') {
      const verb = GIT_LOSES.exec(args.replace(/^(?:(?:-C|-c)\s+\S+\s+|--?\S+\s+)+/, ''));
      if (verb) return `git ${verb[0].split(/\s/)[0]}`;
    }
    if (ACTS.some(([who, what]) => who.test(name) && what.test(args))) return `${name} ${args.split(' ')[0]}`;
  }
  return null;
}

/**
 * The prefixes worth offering for a command, widest last. None when a prefix would say nothing about what
 * runs: `python3 -c`, `curl -s`, `ssh`. A script is offered by its name, and its interpreter alone never.
 */
const RUNS_ANYTHING = /^(python[\d.]*|node|deno|bun|ruby|perl|php|bash|sh|zsh|dash)$/;
const SAYS_NOTHING = /^(curl|wget|ssh|scp|rsync|npx|env|time|nohup|for|while|if|test|\[+)$/;
export function shellOffers(command: string): string[] {
  if (hidesWork(command)) return [];
  const words = shellHead(command).split(/\s+/).filter(Boolean);
  const [head = '', second = ''] = words;
  if (words.length < 2 || SAYS_NOTHING.test(head) || /[='"$(){}]/.test(head)) return [];
  const two = `${head} ${second}`;
  if (RUNS_ANYTHING.test(head) || head === 'git') return second.startsWith('-') ? [] : [two];
  return words.length >= 3 ? [two, head] : [two];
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
    const prefixes = whitelist.filter((e) => e.tool === 'bash' && e.prefix).map((e) => e.prefix!);
    return isReadOnlyShell(params.command || '', prefixes, READONLY ? undefined : { closedPorts: modelPorts() }) || shellPrefixApproves(params.command || '', prefixes);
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
    case 'write_file':
    case 'str_replace':
    case 'prefab_edit':
    case 'prefab_structure': return (params.path || '').trim();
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
  const auto = (rule: string): PermissionResult => { log('INFO', 'permission_auto', { tool, rule, param: primaryValue.slice(0, 200) }); return 'allow'; };
  if (READERS.has(tool) || (tool === 'bash' && readsOnly(primaryValue))) return auto('read');
  if (DRY_RUNNERS.has(tool) && isDryRun(params.dry_run)) return auto('dry-run');

  const noWayBack = tool === 'bash' ? irreversibleShellOp(primaryValue) : null;
  if (!noWayBack && isWhitelisted(tool, params)) return 'allow';
  if (EDITS.has(tool)) {
    if ([...editFolders].some((folder) => editIsWithin(primaryValue, folder))) return auto('approved-folder');
    if (editIsRecoverable(primaryValue)) return auto('git-can-undo');
  }

  // What a broader yes may cover, if anything: a folder for an edit, a tool or a prefix for the rest.
  const wider: { label: string; note?: string; grant: () => void }[] = [];
  const folder = EDITS.has(tool) ? editFolder(primaryValue) : null;
  if (folder) {
    wider.push({ label: `Allow all edits in ${folder}`, grant: () => { editFolders.add(folder); log('INFO', 'permission_folder_add', { folder }); } });
  } else if (!noWayBack && !EDITS.has(tool)) {
    wider.push({ label: tool === 'bash' ? 'Allow all bash (deleting and stopping still asks)' : `Allow all ${tool}`, grant: () => addToWhitelist(tool) });
    for (const prefix of tool === 'bash' ? shellOffers(primaryValue) : []) {
      wider.push({ label: `Allow all ${tool} starting with "${prefix}"`, note: 'prefix', grant: () => addToWhitelist(tool, prefix) });
    }
  }
  const options: DialogOption[] = [
    { label: 'Allow once', key: 'y' },
    ...wider.map(({ label, note }, i) => ({ label, note, ...(i === 0 ? { key: 'a' } : {}) })),
    { label: 'Deny (stop agent)', key: 'n', danger: true },
  ];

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
      subtitle: noWayBack ? `${noWayBack}: asked every time` : size ? `writing ${size}` : undefined,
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

  wider[choice - 1].grant();
  return 'allow';
}
