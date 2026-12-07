/**
 * The call ledger: every call this turn, with enough of its outcome to know whether asking again
 * could help — rebuilt into the prompt each round so compression can never erase it.
 */

import { tokenCount } from '../tokenizer.js';
import { artifactFor, artifactSessionDir, hasArtifacts } from '../artifacts.js';
import { getPrompt } from '../prompts.js';

/**
 * WHAT HAS ALREADY BEEN RUN THIS TURN — in the prompt, every round, from the first call to the last.
 *
 * Nothing carried this. `recordTool` and `transcribeTool` both write to disk, for the operator and the
 * QA gate, and are never read back to the model. `gatheredFacts` carries explore results only;
 * `guardDirective` carries the calls that were BLOCKED. The set of calls that ran and worked was
 * nowhere, so a turn's own history was the only record — and history is exactly what gets compressed
 * and evicted. Measured: a 36-call turn re-grepping identifiers whose results it had already been
 * given, because the message carrying them had been cut to 2,000 characters eleven rounds earlier.
 *
 * A LEDGER IS NOT A TRANSCRIPT. One line per call — the call, and enough of the outcome to know
 * whether asking again could possibly help. It survives every compression and eviction below because
 * it is rebuilt into the volatile block each round rather than living in the history at all, which is
 * the whole point: the cheapest thing in this file, and the only one that cannot be thrown away.
 */
export interface RanCall {
  tool: string; params: string; ok: boolean; file: string; tokens: number;
  /** First lines of the output. */
  head: string[];
  /** Lines from the MIDDLE that name an error, an assertion or an exception. Empty when none matched. */
  signal: string[];
  /** Last lines of the output — where a failing command puts its summary. */
  tail: string[];
  /** How many lines the excerpt does not show, so the model knows it is reading a sample. */
  omitted: number;
}
export const callLedger: RanCall[] = [];

/**
 * WHAT EARLIER TURNS FOUND, kept when the turn ledger is cleared.
 *
 * A turn boundary resets the detail — a new question legitimately searches again — but it must not erase
 * the fact that the answers EXIST. The results are files on disk for the whole session; dropping the map
 * to them at the boundary meant "read the controller I inspected two questions ago" had nowhere to point,
 * and the model re-ran a 6-second inspect for a file it already had. Only what is needed to fetch it is
 * kept: the call and its file, never the gist, which belongs to the turn that asked.
 */
export interface EarlierCall { tool: string; params: string; file: string; tokens: number }
export const earlierCalls: EarlierCall[] = [];
/** Enough to reach back over a few questions; short enough to stay a footnote in the prompt. */
export const EARLIER_LINES = 12;

/** Cleared at the start of every turn — into the session tail. Exported for `check:window`. */
export function resetCallLedger(): void {
  for (const c of callLedger) {
    if (!c.file) continue;
    // Newest wins for a repeated call: the older file is still on disk, and naming both would spend two
    // lines saying one thing.
    const already = earlierCalls.findIndex((e) => e.tool === c.tool && e.params === c.params);
    if (already !== -1) earlierCalls.splice(already, 1);
    earlierCalls.push({ tool: c.tool, params: c.params, file: c.file, tokens: c.tokens });
  }
  if (earlierCalls.length > EARLIER_LINES) earlierCalls.splice(0, earlierCalls.length - EARLIER_LINES);
  callLedger.length = 0;
}

/** For `check:window`: forget the session tail as well, so cases do not leak into each other. */
export function resetSessionLedger(): void {
  earlierCalls.length = 0;
  callLedger.length = 0;
}

/**
 * EVERY call this turn is listed. Only how much of each OUTCOME is shown is bounded.
 *
 * It used to keep one line — the first non-empty line of the output, clipped to 100 characters — and
 * that is the whole memory of a tool call once the window's compression has eaten the result it is
 * summarising. So the ledger said `bash(pytest …) → ============ test session starts ===========`,
 * which tells the model that pytest ran and nothing whatever about what it found. A model that cannot
 * see what a call returned has one way to find out, and it is to run the call again — which the guard
 * then refused, so it could neither remember the answer nor fetch it.
 */
export const LEDGER_HEAD_LINES = 10;
/** The END is where a failing command puts its summary — pytest, tsc, a stack trace, a shell exit. */
export const LEDGER_TAIL_LINES = 10;

export const LEDGER_SIGNAL_LINES = 20;
/** Per line, so one enormous line cannot eat the whole budget. */
export const LEDGER_HEAD_CHARS = 160;

/**
 * THE LINES WORTH LIFTING OUT OF THE MIDDLE — deterministic, no model, no judgement.
 *
 * The head and the tail between them miss the one case that matters most: a long run whose failure is
 * neither at the start nor at the very end. A 200-line pytest puts its banner in the head and its short
 * summary in the tail, and leaves the actual assertion — the line naming what was expected and what
 * arrived — in the 180 lines nobody sees.
 *
 * Deliberately generous rather than precise. This reads TOOL OUTPUT, not prose, so a line containing the
 * word "error" almost always is one; a false positive costs one line of prompt, a false negative costs
 * the model the reason its build failed. Covers the shapes that recur across languages: log levels
 * (`ERROR`, `FATAL`, `CRITICAL`, `E/`), Python (`Traceback`, `E   assert`, `File "x.py", line 3`),
 * Node/TS (`TypeError`, `at fn (file:1:2)`, `error TS2304`), test runners (`FAILED`, `✗`, `not ok`),
 * shells (`command not found`, `exit code 1`, `No such file`), and bare assertions.
 */
export const LEDGER_SIGNAL_RE = new RegExp([
  '\\b(error|errors|fatal|panic|critical|severe|exception|traceback|assert|assertion|failed|failure|refused|denied)\\b',
  '\\b(SyntaxError|TypeError|ReferenceError|ValueError|KeyError|IndexError|RuntimeError|OSError|IOError)\\b',
  '^\\s*(E|ERR|FAIL)\\s',              // pytest's `E   assert 4 == 5`, tap's `not ok`
  '^\\s+at\\s+\\S+.*:\\d+',              // a JS/Java stack frame
  '^\\s*File\\s+".*",\\s*line\\s*\\d+',   // a Python stack frame
  '\\b(command not found|No such file or directory|permission denied|exit code|exited with)\\b',
  '\\bnot ok\\b',
].join('|'), 'i');
/**
 * The TOTAL the heads may spend, newest first. A 30-call turn at ten lines each is ~10k tokens of
 * bookkeeping, which is the opposite failure — so the newest calls carry their heads, and once the
 * budget is gone the older ones degrade to their first line. Every call still appears either way.
 */
export const LEDGER_DETAIL_BUDGET_CHARS = 14_000;

/**
 * THE PARAMETERS OF A CALL ARE NOT A DETAIL — they were the whole bill.
 *
 * `LEDGER_HEAD_CHARS` clipped every line of OUTPUT and nothing clipped the call's own parameters, so a
 * `bash` whose command is a multi-line Python heredoc put all of it in the ledger, once per call, on
 * every round. Measured on a real run: 379 calls averaging 142 parameter chars = 69,105 chars of bare
 * call lines, ~19,200 tokens of a 40,000 window, re-sent 348 times. The detail budget above was doing
 * its job perfectly while the line it prefixes was unbounded.
 */
export const LEDGER_PARAM_CHARS = 100;

/**
 * What the CALL LINES together may spend, newest first.
 *
 * "Every call still gets its line" was affordable at the 12-char parameters the gate tested with and
 * nowhere else. The invariant that actually matters is that a call the model made is DISCOVERABLE — so
 * the newest calls keep their own line and their file, and older ones fold into a deduped tally that
 * still names them. A turn that runs the same command ninety times then says so in one line.
 */
export const LEDGER_LINES_BUDGET_CHARS = 9_000;
/** How many distinct calls the folded tally may name before it, too, degrades to a count. */
export const LEDGER_TALLY_MAX = 25;

export function noteRanCall(tool: string, params: string, ok: boolean, outcome: string): void {
  const clip = (l: string) => (l.length > LEDGER_HEAD_CHARS ? `${l.slice(0, LEDGER_HEAD_CHARS - 1)}\u2026` : l);
  const all = outcome.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);

  // Short output is shown WHOLE. Splitting fifteen lines into a head, a middle and a tail invents three
  // sections and an elision marker to describe a thing that fits.
  const head = all.slice(0, LEDGER_HEAD_LINES).map(clip);
  const tail = all.length > LEDGER_HEAD_LINES + LEDGER_TAIL_LINES
    ? all.slice(-LEDGER_TAIL_LINES).map(clip)
    : [];
  const middle = all.length > LEDGER_HEAD_LINES + LEDGER_TAIL_LINES
    ? all.slice(LEDGER_HEAD_LINES, all.length - LEDGER_TAIL_LINES)
    : all.slice(LEDGER_HEAD_LINES);
  // FIRST matches, not last: the first error is usually the cause and the rest are its cascade, and the
  // end of the output is already covered by the tail.
  const signal = middle.filter((l) => LEDGER_SIGNAL_RE.test(l)).slice(0, LEDGER_SIGNAL_LINES).map(clip);
  const omitted = Math.max(0, middle.length - signal.length);
  // The FULL result is on disk. Naming the file here is what turns the ledger from "this ran" into "this
  // ran and here is the answer" — the difference between the model knowing a call happened and being
  // able to use what it returned after the history carrying it was compressed away.
  const cached = artifactFor(tool, params);
  callLedger.push({
    tool, params, ok, head, signal, tail, omitted,
    file: cached ? `${cached.id}-${cached.tool}.txt` : '',
    tokens: cached ? tokenCount(outcome) : 0,
  });
}

export const SHEET_SHARE = 0.6;
export const VERIFY_TURNS_MAX = 4;
export const MENU_PARAM_CHARS = 120;

export function renderLedgerMenu(): string {
  const clip = (p: string): string => {
    const flat = p.replace(/\s+/g, ' ').trim();
    return flat.length > MENU_PARAM_CHARS ? `${flat.slice(0, MENU_PARAM_CHARS - 1)}…` : flat;
  };
  return callLedger.filter((c) => c.file).map((c) =>
    `${c.file.slice(0, c.file.indexOf('-'))}  ${c.tool}(${clip(c.params)})  ${c.tokens} tokens${c.ok ? '' : '  FAILED'}`,
  ).join('\n');
}

/** The ledger as prompt text, or '' when nothing has run yet. Exported for `check:window`. */
export function renderCallLedger(): string {
  if (callLedger.length === 0 && earlierCalls.length === 0) return '';
  // EVERY call this turn, and the newest ones carry what they returned. The head budget is spent from
  // the newest backwards because "what did the thing I just ran say" is the question being answered;
  // a call whose head no longer fits still gets its line, its first line and its file.
  const excerptOf = (c: RanCall): string[] => {
    const out = [...c.head];
    if (c.signal.length) {
      out.push(`... ${c.omitted} line(s) omitted, ${c.signal.length} naming an error/assert/exception:`);
      out.push(...c.signal);
    } else if (c.omitted > 0) {
      out.push(`... ${c.omitted} line(s) omitted, none naming an error`);
    }
    if (c.tail.length) {
      out.push('... last lines:');
      out.push(...c.tail);
    }
    return out;
  };

  /**
   * OUT OF BUDGET, AND A FAILURE STILL HAS TO SAY WHY. The first line of a failed command is its banner
   * — `> tsc`, `=== test session starts ===` — the least informative line it has. So a failure degrades
   * to its matched error lines, or failing that to the END of its output, where a command that failed
   * puts the reason. Only a SUCCESS degrades to its first line.
   */
  const briefOf = (c: RanCall): string[] => (c.ok
    ? [c.head[0] ?? 'ok']
    : c.signal.length ? c.signal.slice(0, 3)
      : c.tail.length ? c.tail.slice(-2)
        : [c.head[0] ?? 'no detail']);

  /**
   * ONE BUDGET, SPENT NEWEST FIRST, DEGRADING RATHER THAN STOPPING. The newest calls get their full
   * excerpt; when that no longer fits, older ones still get their brief; when even that does not fit,
   * the call line stands alone — it still names the call and the file holding its output.
   *
   * A budget on the excerpts alone is not a budget. Measured: 300 long failing calls spent 12k on
   * excerpts and then a further 44k on unbounded briefs — 16k tokens of bookkeeping, a quarter of the
   * window, which is the failure this whole block exists to prevent, in reverse.
   */
  const cost = (ls: string[]) => ls.reduce((n, l) => n + l.length + 4, 0);
  const detail = new Map<number, string[]>();
  let spent = 0;
  for (let i = callLedger.length - 1; i >= 0; i--) {
    const c = callLedger[i];
    if (!c.head.length) continue;
    const full = excerptOf(c);
    if (spent + cost(full) <= LEDGER_DETAIL_BUDGET_CHARS) { detail.set(i, full); spent += cost(full); continue; }
    const brief = briefOf(c);
    if (spent + cost(brief) <= LEDGER_DETAIL_BUDGET_CHARS) { detail.set(i, brief); spent += cost(brief); }
  }

  // Newest first, under a budget: what a call line costs is now bounded the same way its excerpt is.
  const clipParams = (p: string): string => {
    const flat = p.replace(/\s+/g, ' ').trim();
    return flat.length > LEDGER_PARAM_CHARS ? `${flat.slice(0, LEDGER_PARAM_CHARS - 1)}…` : flat;
  };
  const listed = new Set<number>();
  let lineSpend = 0;
  for (let i = callLedger.length - 1; i >= 0; i--) {
    const c = callLedger[i];
    const approx = c.tool.length + clipParams(c.params).length + (c.file ? c.file.length + 14 : 0) + 8;
    if (lineSpend + approx > LEDGER_LINES_BUDGET_CHARS) break;
    lineSpend += approx;
    listed.add(i);
  }
  // Nothing is lost, it is COUNTED: an unlisted call folds into a tally keyed by what it was, so a turn
  // that ran the same read ninety times says that in one line instead of ninety.
  const tally = new Map<string, number>();
  for (let i = 0; i < callLedger.length; i++) {
    if (listed.has(i)) continue;
    const c = callLedger[i];
    const key = `${c.tool}(${clipParams(c.params)})`;
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }

  const lines = callLedger.map((c, i) => {
    if (!listed.has(i)) return '';
    const where = c.file ? `  [${c.tokens} tokens → ${c.file.slice(0, c.file.indexOf('-'))}]` : '';
    const status = c.ok ? '' : 'FAILED: ';
    const call = `${i + 1}. ${c.tool}(${clipParams(c.params)})${where}`;
    const shown = detail.get(i);
    // No detail left in the budget: the call line ALONE. It already names the call and the file holding
    // the output, and a "(not shown)" line repeated two hundred times says that same nothing two hundred
    // times — 15k characters of it, measured.
    if (!shown) return `${call}${c.ok ? '' : '  FAILED'}`;
    // Indented under the call, so a reader — and a model — can tell the output from the next call.
    const more = c.tokens && c.file && shown.length > 3
      ? `\n     ... whole: full_view(ids=${c.file.slice(0, c.file.indexOf('-'))})`
      : '';
    return `${call}\n   ${status}${shown.join('\n   ')}${more}`;
  });
  const folded = [...tally.entries()].sort((a, b) => b[1] - a[1]);
  const foldedLines = folded.length
    ? ['', `Earlier in this turn (${folded.reduce((n, [, k]) => n + k, 0)} call(s), output still on disk):`]
      .concat(folded.slice(0, LEDGER_TALLY_MAX).map(([k, n]) => `  ${k}${n > 1 ? `  ×${n}` : ''}`))
      .concat(folded.length > LEDGER_TALLY_MAX ? [`  … and ${folded.length - LEDGER_TALLY_MAX} other distinct call(s)`] : [])
    : [];
  const head = lines.filter((l) => l !== '').concat(foldedLines);
  const earlier = earlierCalls.length
    ? `\nFrom earlier turns this session — the answers are still kept; full_view with the id shows one whole rather than re-running:\n`
      + earlierCalls.map((c) => `  ${c.file.slice(0, c.file.indexOf('-'))}  ${c.tool}(${c.params})  ${c.tokens} tokens`).join('\n')
      + '\n'
    : '';
  return getPrompt('callLedger', {
    CALLS: head.length ? head.join('\n') : '(nothing yet in this turn)',
    EARLIER: earlier,
    // Stated ONCE, because the same 80-character path on sixty lines is sixty times the cost for the
    // same fact. Empty when nothing has been cached, so the instruction never points at nothing.
    CACHE: hasArtifacts()
      ? `\nEvery result is kept whole as a file in ${artifactSessionDir()} (t<id>-<tool>.txt): grep one to narrow`
        + ` it; full_view with ids shows results whole. Do not read_file a saved result — it comes back clipped.\n`
      : '',
  });
}
