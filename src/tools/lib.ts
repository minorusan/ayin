/**
 * Shared machinery for the built-in tools: bounded shell execution, path suggestions, and unified diffs.
 *
 * It reaches the shell through the same runtime seam every tool uses, not through core: extracting these
 * helpers must not smuggle back the one import the directory was cleared of.
 *
 * Extracted so each tool can live in its own file under `defs/` and be DISCOVERED rather than listed. A
 * static array meant every new tool — including a private or MCP-backed one — was an edit to the one file
 * both the public repo and any private copy always touch, which is the merge conflict that makes a fork
 * unworkable. Nothing here is tool-specific; it is the platform the file primitives share.
 */

import { toolShell } from './runtime.js';
import { readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, basename, resolve, join, isAbsolute, relative } from 'node:path';

// ── Async exec ──────────────────────────────────────────────────────

let activeToolCancel: (() => void) | null = null;

export function cancelActiveToolExecution(): boolean {
  if (!activeToolCancel) return false;
  activeToolCancel();
  activeToolCancel = null;
  return true;
}

/**
 * Single-quote a value for the shell. A pattern or path is DATA: unquoted, a `$`, a backtick or a `"`
 * in it either expands to nothing (silently changing the search) or executes. `'` is closed, escaped
 * and reopened — the only safe form inside single quotes.
 */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Result caps. Exceeding one is REPORTED, never silently cut — a truncated list the model believes is
 *  complete is how it concludes "that is everything" and stops looking. */
export const GREP_LIMIT = 50;
export const FIND_LIMIT = 30;

/**
 * Directories a code search must never WANDER INTO. Shared by `grep` and `find_files`, because two
 * search tools disagreeing about what the repo contains is its own bug.
 *
 * WATCHED IT HAPPEN. On a Unity repo, `grep pattern .` returned `.git/COMMIT_EDITMSG`,
 * `.git/packed-refs` and `.git/info/refs` among its first six hits — three of the model's opening
 * facts were git plumbing. Not merely noise: `COMMIT_EDITMSG` and the `*_MSG` files are PROSE ABOUT
 * CODE, frequently code that has since changed or been deleted, and it arrives looking exactly like a
 * source match. Same class of evidence as a stale corpus note, and just as hard to argue with later.
 *
 * The rest is flat waste: the result cap gets spent on plumbing, and Unity's `Library/` is gigabytes
 * of imported artifacts no question is ever about.
 *
 * An EXPLICIT path still wins. These prune what a search recurses INTO, never the directory it was
 * pointed at, so `path=Library` searches Library exactly as before — "do not wander in", not "you may
 * not look here".
 */
export const NEVER_RECURSE = [
  '.git', 'node_modules',
  'Library', 'Temp', 'obj', 'Logs', // Unity: imported artifacts and build scratch
  'dist', 'build', 'out', '.next', 'coverage', '__pycache__', '.venv', 'vendor',
];
/**
 * Lines per read call, when the served model's context is unknown. The FLOOR, not the rule.
 *
 * Without a cap the tool returned the whole file and the 16 KB window cut it silently — the one
 * failure mode that makes a model confidently wrong about code it 'read'. But a fixed 800 is the wrong
 * cap the other way round the moment the model has room: on a hosted million-token window it turned
 * every real file into three calls and two rounds of arithmetic, to protect a window that was never
 * close to full. See `readCap()`.
 */
export const READ_MAX_LINES = 800;

/**
 * THE CONTEXT IS THE CAP. What a read may return, in lines, from what the served model actually has.
 *
 * ONE DOOR, ASKED AT CALL TIME. The window changes with `/model`, with an `AYIN_OLLAMA_CTX`, with a
 * provider swap — so nothing here is cached and no tool keeps its own copy of the number. Every reader
 * (`read_file`, `read_files`) asks this, which is what makes them agree.
 *
 * TOKENS TO LINES AT 8:1, deliberately pessimistic. Real source runs nearer 12–15 tokens per line, so
 * this over-estimates what a read costs and lands the budget comfortably inside the window rather than
 * on its edge — the failure being protected against is a prompt that no longer fits, and being wrong
 * in that direction costs an extra call while being wrong in the other costs the turn.
 *
 * A QUARTER OF THE WINDOW, because a read is one message in a conversation that also holds the system
 * prompt, the plan, the ledger and everything read before it. A tool free to fill the whole context
 * would leave nothing to think with.
 *
 * `activeContextTokens()` returns 0 when the provider does not publish one, and 0 means UNKNOWN — the
 * floor applies rather than a guess, the same rule `tokens.ts` states about the meter.
 */
export async function readCap(): Promise<number> {
  try {
    // Lazy for the reason `read_file` states about `llm/select`: the provider runtime reaches the tool
    // registry back, and a module-scope edge half-initializes whichever side loads first.
    const { activeContextTokens } = await import('../llm/manager.js');
    const ctx = activeContextTokens();
    if (!ctx || ctx <= 0) return READ_MAX_LINES;
    return Math.max(READ_MAX_LINES, Math.floor(ctx / 4 / 8));
  } catch {
    return READ_MAX_LINES;
  }
}

/** Share kept for the header, the footer and the notes a reader puts around the lines. */
const READ_FRAME_SHARE = 0.12;

/** The characters of file text one read may return: the budget the window will hold it to. */
export async function readChars(): Promise<number> {
  const { fileResultChars } = await import('../agent/window.js');
  return Math.floor(fileResultChars() * (1 - READ_FRAME_SHARE));
}

/** What a numbered line costs in the reply. */
export const lineCost = (line: string, n: number): number => line.length + String(n).length + 2;

/**
 * The part of `span` (1-based, inclusive) that fits in `chars`, grown outward from `keep`: the first line for a
 * window read downward, the last for a tail, the centre for `around`. Never empty.
 */
export function fitSpan(lines: string[], span: [number, number], chars: number, keep = span[0]): [number, number] {
  let from = Math.min(Math.max(keep, span[0]), span[1]);
  let to = from;
  let left = chars - lineCost(lines[from - 1] ?? '', from);
  for (let grew = true; grew;) {
    grew = false;
    if (to < span[1] && lineCost(lines[to], to + 1) <= left) { left -= lineCost(lines[to], to + 1); to++; grew = true; }
    if (from > span[0] && lineCost(lines[from - 2], from - 1) <= left) { left -= lineCost(lines[from - 2], from - 1); from--; grew = true; }
  }
  return [from, to];
}

/**
 * Tool arguments arrive from the model as STRINGS, so `ignore_case="false"` is a non-empty string and
 * a plain truthiness test turns the flag ON — the opposite of what the model asked for. A model that
 * writes false must get false.
 */
export function boolParam(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes' || s === 'on';
}

/**
 * Bounds on any shell-out. Neither existed: a command that never returns hung the turn forever (nothing
 * cancels it in headless, where no human is watching), and a command that printed without end was
 * buffered whole into memory and then silently cut to 16 KB by the window — the model reading a
 * fraction of a build log with no sign that it was a fraction.
 */
export const EXEC_TIMEOUT_MS = 120_000;
export const EXEC_MAX_BYTES = 256 * 1024;
// How long after the shell exits to wait for its output pipes to close before answering without them.
export const EXEC_ORPHAN_GRACE_MS = 2_000;

/**
 * NO EXECUTION TIMEOUT BY DEFAULT. A command runs as long as it needs; `signal` is how it stops.
 *
 * `timeoutMs` used to default to two minutes, which is a guess about how long work should take made by
 * something that cannot see the work — and it lied about the result: a killed command came back through
 * the normal path with `(TIMED OUT …)` appended to PARTIAL output, which the model then reasoned about
 * as though it were the answer. Cancellation is the honest stop, and `runs.ts` reports it as a
 * cancellation rather than as a result. Pass `timeoutMs` explicitly where a bound is genuinely part of
 * the tool's contract; `AYIN_EXEC_TIMEOUT_MS` is the operator's backstop and is off unless set.
 */
export function execAsync(command: string, opts: { cwd?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = toolShell().spawn(command, { cwd: opts.cwd });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let cancelled = false;
    let timedOut = false;
    let truncated = false;

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (activeToolCancel === cancel) activeToolCancel = null;
      fn();
    };

    const cancel = (): void => {
      cancelled = true;
      toolShell().kill(child, 'SIGTERM');
      setTimeout(() => toolShell().kill(child, 'SIGKILL'), 1500);
    };
    activeToolCancel = cancel;

    // Only when someone asked for one — see the note above.
    const limit = opts.timeoutMs ?? Number(process.env.AYIN_EXEC_TIMEOUT_MS ?? '0');
    const timer = limit > 0
      ? setTimeout(() => {
        timedOut = true;
        toolShell().kill(child, 'SIGTERM');
        setTimeout(() => toolShell().kill(child, 'SIGKILL'), 1500);
      }, limit)
      : null;

    // The run's signal is the real stop. Chained here so a cancelled call kills its child rather than
    // leaving it running with nobody waiting for it.
    if (opts.signal) {
      if (opts.signal.aborted) queueMicrotask(cancel);
      else opts.signal.addEventListener('abort', cancel, { once: true });
    }

    // Stop ACCUMULATING at the cap but let the process run to its own end: killing a build half way
    // through would leave the tree in a state the model then reasons about wrongly.
    const take = (buf: string, chunk: Buffer | string): string => {
      if (buf.length >= EXEC_MAX_BYTES) { truncated = true; return buf; }
      const next = buf + chunk.toString();
      if (next.length > EXEC_MAX_BYTES) { truncated = true; return next.slice(0, EXEC_MAX_BYTES); }
      return next;
    };
    child.stdout?.on('data', (chunk: Buffer | string) => { stdout = take(stdout, chunk); });
    child.stderr?.on('data', (chunk: Buffer | string) => { stderr = take(stderr, chunk); });

    child.on('error', (error) => {
      finish(() => reject(error));
    });

    // 'close' waits for EOF on stdout/stderr, and `server &` hands those pipes to a process that never
    // exits — the call hung forever with the shell long gone. The SHELL exiting is the command being
    // done: give buffered output a grace period, then answer without waiting for the pipes.
    let orphaned = false;
    child.on('exit', (code) => {
      if (cancelled || timedOut) return;
      setTimeout(() => {
        if (settled) return;
        orphaned = true;
        // Unref, never destroy: a closed read end turns the background process's next write into EPIPE.
        child.stdout?.unref?.();
        child.stderr?.unref?.();
        complete(code);
      }, EXEC_ORPHAN_GRACE_MS).unref?.();
    });

    child.on('close', (code) => complete(code));

    const complete = (code: number | null): void => {
      const out = [stdout, stderr].filter(Boolean).join('\n').trim();

      if (cancelled) {
        finish(() => reject(new Error('Command cancelled.')));
        return;
      }

      finish(() => {
        const notes = [
          truncated ? `(output truncated at ${Math.round(EXEC_MAX_BYTES / 1024)} KB — redirect to a file and grep it if you need the rest)` : '',
          timedOut
            ? `(TIMED OUT after ${Math.round(limit / 1000)}s and was killed — the command did not finish, so this output is PARTIAL. ` +
              `If it is long-running or interactive, start it in the background instead: \`cmd >/tmp/out.log 2>&1 &\` then read the log.)`
            : '',
          orphaned
            ? `(the shell exited, but a process it started in the background still holds this command's output (process group ${child.pid}) and is still running. ` +
              `Its later output is not captured — start background processes as \`cmd >/tmp/out.log 2>&1 &\` and read the log.)`
            : '',
        ].filter(Boolean).join('\n');
        const withNotes = (body: string): string => (notes ? `${body}\n${notes}` : body);

        // A failing command WITH output must still say it failed — both the model and the
        // chat card otherwise read stderr text as success.
        if (out) resolve(withNotes(code && code !== 0 && !timedOut ? `${out}\n(exit code ${code})` : out));
        else if (timedOut) resolve(withNotes('Command produced no output before it was killed.'));
        else if (code && code !== 0) resolve(withNotes(`Command exited with code ${code}`));
        else resolve(withNotes('(no output)'));
      });
    };
  });
}

// ── Path suggestions (for "file not found" hints) ──────────────────
//
// When a path-taking tool (read_file, grep, find_files) can't find its
// target, suggest the closest existing sibling so the model can
// self-correct on the next round instead of spinning on typo variants.
// Triggered primarily by gemma4, which mistypes proper nouns in paths
// (e.g. `WidgetPanel` ↔ `WidgetPanle`).

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  const curr = new Array(n + 1);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    prev = [...curr];
  }
  return prev[n];
}

/** Resolve `path` against CWD if it isn't already absolute. */
export function resolveAgainstCwd(p: string): string {
  return isAbsolute(p) ? p : resolve(process.cwd(), p);
}

/** For a missing path, suggest up to 3 closest existing entries at the
 *  deepest existing ancestor — comparing against the *first missing*
 *  path segment (e.g. for `Assets/Scripts/WidgetPanle/Foo.cs` when only
 *  `Assets/Scripts` exists, the first missing segment is `WidgetPanle`).
 *  This catches both pure-filename typos and directory-name typos.
 *  Returns "" when no good matches. */
export function suggestSimilarPaths(missing: string, maxSuggestions = 3): string {
  const target = resolveAgainstCwd(missing);

  // Walk up to the deepest existing ancestor; remember the first missing segment.
  let ancestor = target;
  let firstMissing = basename(target);
  let depth = 0;
  while (depth < 20 && ancestor !== '/' && ancestor !== '.' && !existsSync(ancestor)) {
    firstMissing = basename(ancestor);
    ancestor = dirname(ancestor);
    depth++;
  }
  if (!existsSync(ancestor) || !firstMissing) return '';

  const wanted = firstMissing.toLowerCase();

  let entries: string[];
  try {
    entries = readdirSync(ancestor, { withFileTypes: true })
      .filter(e => e.isFile() || e.isDirectory())
      .map(e => e.name);
  } catch {
    return '';
  }
  if (entries.length === 0) return '';

  // Accept matches within ~1/3 of the wanted length — catches common
  // single-character typos (WidgetPanel ↔ WidgetPanle) without flooding.
  const threshold = Math.max(2, Math.floor(wanted.length / 3));

  const ranked = entries
    .map(name => ({ name, d: levenshtein(name.toLowerCase(), wanted) }))
    .filter(x => x.d <= threshold && x.d > 0)
    .sort((a, b) => a.d - b.d)
    .slice(0, maxSuggestions);

  /**
   * NOTHING NEAR-NAMED — SO SAY WHAT IS ACTUALLY THERE, rather than nothing at all.
   *
   * The edit-distance filter answers "did you typo it" and stays silent on the other, commoner miss:
   * a path assembled from the right pieces in the wrong shape, where no sibling resembles the segment
   * at all. Reported verbatim — a grep at `…/GameModes/Rewards` returned "path not found" with no
   * hint, and the reader had to go and list the directory by hand to find `Rewards/Tests/` and
   * `Rewards/Handlers/`. The deepest EXISTING ancestor is already computed above; printing its
   * contents costs one readdir that has already happened.
   *
   * Bounded hard, because a listing is only a hint while it is short — a directory of four hundred
   * entries pasted into an error is the distraction it was meant to prevent.
   */
  if (ranked.length === 0) {
    const shown = entries.slice(0, LISTED_ON_MISS);
    const more = entries.length > shown.length ? ` … and ${entries.length - shown.length} more` : '';
    return ` Nothing named like "${firstMissing}" in ${ancestor}, which holds: ${shown.join(', ')}${more}.`;
  }

  const suggestions = ranked.map(r => join(ancestor, r.name)).join(', ');
  return ` Did you mean: ${suggestions}?`;
}

/** How many real entries an error may list when nothing resembles what was asked for. */
const LISTED_ON_MISS = 8;

/**
 * Why an exact-match edit missed. "old_str not found" is almost never a wrong location — it is CRLF, or
 * indentation the model retyped instead of copied. Telling it *which*, and where the text actually sits,
 * turns a dead end into a next move; the bare error just invites the same call again with a guess.
 */
export function diagnoseMiss(fileText: string, oldStr: string): string {
  const norm = (s: string): string => s.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/[ \t]*\n[ \t]*/g, '\n').trim();
  if (fileText.includes('\r\n') && !oldStr.includes('\r\n')) {
    return ' The file has CRLF line endings and old_str has LF — copy the text from read_file, or edit a single line only.';
  }
  const firstLine = oldStr.split('\n').map((l) => l.trim()).find((l) => l.length > 3);
  const lines = fileText.split('\n');
  const at = firstLine ? lines.findIndex((l) => l.trim() === firstLine) : -1;
  if (norm(fileText).includes(norm(oldStr))) {
    const where = at >= 0 ? ` It starts at line ${at + 1}.` : '';
    return ` The text IS present but its whitespace differs (indentation or blank lines).${where} Read those lines and copy them verbatim — do not retype them.`;
  }
  if (at >= 0) {
    const excerpt = lines.slice(at, at + Math.min(6, oldStr.split('\n').length + 1)).map((l, i) => `${at + i + 1}\t${l}`).join('\n');
    return ` Its first line matches at line ${at + 1}, but what follows differs. The file currently reads:\n${excerpt}`;
  }
  return ' No part of it matched. read_file the region first and copy the exact text (including indentation).';
}

// ── Tool interface ──────────────────────────────────────────────────
// Defined in tools/base.ts alongside BaseTool, so a tool package can implement the contract
// without importing this module (which pulls in the whole registry). Re-exported here because
// every existing call site imports `Tool` from './tools.js'.

export type { Tool, ToolParameter } from './base.js';
export { BaseTool } from './base.js';

type DiffOp =
  | { type: 'equal'; line: string }
  | { type: 'delete'; line: string }
  | { type: 'insert'; line: string };

/**
 * Cells the LCS table may hold before the diff stops being worth its own cost.
 *
 * 16M cells is 64 MB as Int32Array and about a tenth of a second. Past that the honest thing is a
 * coarser diff, not a slower one — see the fallback below.
 *
 * 4M was tried and was too tight for an ordinary edit: six scattered changes in a 3,000-line file
 * leave a 2,501-square middle after trimming, which tripped the fallback and collapsed six hunks
 * into one — a diff that said "the whole file was replaced" about six one-line edits. The budget
 * exists to stop a QUADRATIC blowup on a whole-file rewrite, not to second-guess normal work.
 */
const LCS_AREA_BUDGET = 16_000_000;

/**
 * Line diff, with the common head and tail removed FIRST.
 *
 * This was a full O(rows x cols) LCS over the whole file, as a `number[][]`, rebuilt on every edit —
 * and every edit tool shares it: `str_replace`, `write_file`, and `prefab_edit` on Unity scenes that
 * run to tens of thousands of lines. Measured, for ONE changed line:
 *
 *     500 lines     15ms      4 MB
 *   2,000 lines    114ms     60 MB
 *   5,000 lines    815ms    241 MB
 *  10,000 lines  4,159ms    843 MB
 *
 * Quadratic, on a result that was already known: a surgical replacement changes a handful of lines
 * and the rest of the file is identical by construction. Trimming the shared prefix and suffix
 * reduces the table to the region that actually differs, which for a one-line edit is 1x1 whatever
 * the file's size. Nothing about the output changes — the trimmed lines are emitted as the `equal`
 * ops they always were, so hunk offsets and context are identical.
 *
 * The table is a flat Int32Array rather than an array of arrays: same arithmetic, one allocation, and
 * 4 bytes a cell instead of a boxed number plus a row object.
 */
function buildLineDiff(oldLines: string[], newLines: string[]): DiffOp[] {
  let head = 0;
  while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) head++;
  let tail = 0;
  while (tail < oldLines.length - head && tail < newLines.length - head
    && oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]) tail++;

  const ops: DiffOp[] = [];
  for (let i = 0; i < head; i++) ops.push({ type: 'equal', line: oldLines[i] });
  ops.push(...diffMiddle(
    oldLines.slice(head, oldLines.length - tail),
    newLines.slice(head, newLines.length - tail),
  ));
  for (let i = oldLines.length - tail; i < oldLines.length; i++) ops.push({ type: 'equal', line: oldLines[i] });
  return ops;
}

/** The differing region, by LCS — or coarsely when even that region is too large to be worth it. */
function diffMiddle(oldLines: string[], newLines: string[]): DiffOp[] {
  const rows = oldLines.length;
  const cols = newLines.length;
  if (rows === 0 && cols === 0) return [];
  if (rows === 0) return newLines.map((line) => ({ type: 'insert' as const, line }));
  if (cols === 0) return oldLines.map((line) => ({ type: 'delete' as const, line }));

  // A whole-file rewrite has no shared head or tail to trim, so the budget is what stops it. Reported
  // as one replaced block, which is what a rewrite IS — a diff nobody can read is not more truthful
  // for having cost four seconds.
  if ((rows + 1) * (cols + 1) > LCS_AREA_BUDGET) {
    return [
      ...oldLines.map((line) => ({ type: 'delete' as const, line })),
      ...newLines.map((line) => ({ type: 'insert' as const, line })),
    ];
  }

  const w = cols + 1;
  const dp = new Int32Array((rows + 1) * w);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      dp[i * w + j] = oldLines[i] === newLines[j]
        ? dp[(i + 1) * w + (j + 1)] + 1
        : Math.max(dp[(i + 1) * w + j], dp[i * w + (j + 1)]);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (oldLines[i] === newLines[j]) { ops.push({ type: 'equal', line: oldLines[i] }); i++; j++; }
    else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) { ops.push({ type: 'delete', line: oldLines[i] }); i++; }
    else { ops.push({ type: 'insert', line: newLines[j] }); j++; }
  }
  while (i < rows) ops.push({ type: 'delete', line: oldLines[i++] });
  while (j < cols) ops.push({ type: 'insert', line: newLines[j++] });
  return ops;
}

/**
 * The path as `git diff` would name it: relative to the working tree.
 *
 * `a/` + an absolute path yields `a//tmp/x`, which is not a path any diff reader or `git apply` will
 * take. Files outside the tree keep their absolute path minus the leading slash, because a wrong
 * relative path (`../../..`) would be worse than a long true one.
 */
function diffPathOf(path: string): string {
  const abs = isAbsolute(path) ? path : join(process.cwd(), path);
  const rel = relative(process.cwd(), abs);
  return rel && !rel.startsWith('..') ? rel : abs.replace(/^\/+/, '');
}

export function buildUnifiedDiff(path: string, before: string, after: string, contextLines = 3): string {
  if (before === after) return `File: ${path}\n(no changes)`;

  const oldLines = before.split('\n');
  const newLines = after.split('\n');
  const ops = buildLineDiff(oldLines, newLines);

  const changeIndexes: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type !== 'equal') changeIndexes.push(idx);
  }

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndexes) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length, idx + contextLines + 1);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else hunks.push({ start, end });
  }

  // THE STAT IS COMPUTED OVER THE WHOLE DIFF, not the part that survives the cap. "3 insertions"
  // when thirty were written is the one number a reader would act on being wrong.
  const added = ops.filter((o) => o.type === 'insert').length;
  const removed = ops.filter((o) => o.type === 'delete').length;

  // The git header, and only it. `File: x` / `--- x` / `+++ x` said the same path three times and in
  // a shape no diff reader knows; `a/` and `b/` are what every one of them expects.
  const gitPath = diffPathOf(path);
  const out: string[] = [
    `diff --git a/${gitPath} b/${gitPath}`,
    `--- a/${gitPath}`,
    `+++ b/${gitPath}`,
  ];

  const body: string[] = [];
  for (const hunk of hunks) {
    let oldLineNo = 1;
    let newLineNo = 1;
    for (let idx = 0; idx < hunk.start; idx++) {
      const op = ops[idx];
      if (op.type !== 'insert') oldLineNo++;
      if (op.type !== 'delete') newLineNo++;
    }

    const hunkOps = ops.slice(hunk.start, hunk.end);
    const oldCount = hunkOps.filter((op) => op.type !== 'insert').length;
    const newCount = hunkOps.filter((op) => op.type !== 'delete').length;
    // The SECTION HEADING, as `git diff` puts there: the nearest enclosing declaration above the
    // hunk. Three lines of context tell you what changed and not what it belongs to, and a reader
    // scanning several edits needs the second more than the first.
    const section = sectionHeadingFor(oldLines, oldLineNo - 1);
    body.push(`@@ -${oldLineNo},${oldCount} +${newLineNo},${newCount} @@${section ? ` ${section}` : ''}`);

    for (const op of hunkOps) {
      const sigil = op.type === 'equal' ? ' ' : op.type === 'delete' ? '-' : '+';
      body.push(`${sigil}${clipDiffLine(op.line)}`);
    }
  }

  // ANNOUNCE THE CUT. A diff long enough to bury its own summary is a diff nobody reads to the end,
  // and it costs the same context whether or not anyone does.
  const shown = body.length > MAX_DIFF_LINES ? body.slice(0, MAX_DIFF_LINES) : body;
  const cut = body.length - shown.length;
  out.push(...shown);
  if (cut > 0) out.push(`… ${cut} more diff line(s) not shown (the counts below cover the whole change)`);

  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  out.push(`1 file changed, ${plural(added, 'insertion')}(+), ${plural(removed, 'deletion')}(-)`);

  // WHITESPACE-ONLY CHANGES ARE INVISIBLE IN A DIFF, and that is exactly when a reader most needs
  // telling: the two lines look identical, so the edit reads as a no-op that somehow reported a
  // change. Only said when EVERY change is whitespace — otherwise the real edit is the story.
  if (onlyWhitespaceChanged(ops)) {
    out.push('(whitespace only — the visible text is unchanged on every line above)');
  }
  return out.join('\n');
}

/** Diff body lines shown before the cut. Past this, a reader has stopped reading and a model has not. */
const MAX_DIFF_LINES = 160;
/** One line of a diff. A minified bundle has single lines longer than this whole budget. */
const MAX_DIFF_LINE_CHARS = 500;

function clipDiffLine(line: string): string {
  return line.length > MAX_DIFF_LINE_CHARS
    ? `${line.slice(0, MAX_DIFF_LINE_CHARS)}… (line clipped at ${MAX_DIFF_LINE_CHARS} of ${line.length} chars)`
    : line;
}

/**
 * The nearest declaration at or above `fromIndex`, as `git diff` shows after `@@`.
 *
 * Deliberately shallow: a line that starts at column 0, is not a brace or a comment, and reads like a
 * declaration. Language-agnostic by construction, so it is right about C#, TypeScript and Python and
 * merely unhelpful about anything it cannot recognise — which is the correct failure for a label.
 */
function sectionHeadingFor(lines: string[], fromIndex: number): string {
  for (let i = Math.min(fromIndex, lines.length - 1); i >= 0; i--) {
    const line = lines[i];
    if (!line || /^\s/.test(line)) continue;                 // indented: not the enclosing scope
    if (/^[)}\]]/.test(line)) continue;                       // a closing brace is not a heading
    if (/^\s*(\/\/|\/\*|\*|#|--)/.test(line)) continue;      // comments name nothing
    if (!/[A-Za-z_$@[]/.test(line[0])) continue;
    return line.trim().slice(0, 100);
  }
  return '';
}

/** True when every changed line differs from its counterpart only in whitespace. */
function onlyWhitespaceChanged(ops: Array<{ type: string; line: string }>): boolean {
  const dels = ops.filter((o) => o.type === 'delete').map((o) => o.line.replace(/\s+/g, ''));
  const adds = ops.filter((o) => o.type === 'insert').map((o) => o.line.replace(/\s+/g, ''));
  if (!dels.length || dels.length !== adds.length) return false;
  return dels.every((d, i) => d === adds[i]);
}

// ── Tool implementations ────────────────────────────────────────────
