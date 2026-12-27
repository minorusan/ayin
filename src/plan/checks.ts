/**
 * checks.ts — does this command PROVE anything, or does it only look for words?
 *
 * WHAT WAS WRONG. Measured on a feature planned in four phases: 30 of its 38 checks were only
 * `grep -q 'class X' file` or `test -f file`. The plan named the class, the worker wrote the class, the
 * check found the class. Every phase passed, and nothing could be opened by a user: the registration the
 * project needs was never written, one line did not compile, and no check could notice either. Two
 * patterns were escaped wrongly and could never match, so the worker added comments containing the words
 * and commits touching the file they were looked for in.
 *
 * So a command made only of text tools counts for what it OBSERVES. Absence is an observation ("no use
 * of the old name is left"), and so is git's own state. The presence of a word, or of a file the plan
 * asked for, is not: it is the plan reading itself back. Those parts are dropped by a program instead of
 * argued about with a model. A command that runs anything else is left exactly as written.
 */

/** Programs that read text or list files. Anything not named here is taken to run something real. */
const TEXT_TOOLS = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'awk', 'sed', 'test', '[', '[[', 'ls', 'cat', 'head', 'tail',
  'wc', 'find', 'stat', 'file', 'echo', 'printf', 'true', ':', 'sort', 'uniq', 'cut', 'tr', 'cd', 'git',
]);

/** Split on the top-level `separators`, leaving quotes and parentheses alone. */
function splitTop(cmd: string, separators: string[]): string[] {
  const parts: string[] = [];
  let quote = '';
  let depth = 0;
  let from = 0;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === '\\' && quote !== "'") { i++; continue; }
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '(') { depth++; continue; }
    if (c === ')') { depth--; continue; }
    if (depth > 0) continue;
    const sep = separators.find((s) => cmd.startsWith(s, i));
    if (!sep) continue;
    parts.push(cmd.slice(from, i).trim());
    i += sep.length - 1;
    from = i + 1;
  }
  parts.push(cmd.slice(from).trim());
  return parts.filter(Boolean);
}

/** The program one command starts with, without its path. */
const program = (cmd: string): string => (cmd.split(/\s+/)[0] ?? '').replace(/^.*\//, '');

const isText = (pipeline: string): boolean =>
  splitTop(pipeline.replace(/^!\s*/, ''), ['|']).every((c) => TEXT_TOOLS.has(program(c)));

/** A text-only pipeline that still says something about the work: an absence, or the state git reports. */
function observes(pipeline: string): boolean {
  if (/^!\s/.test(pipeline)) return true;
  if (/^git\s+diff\b.*\s--(quiet|exit-code)\b/.test(pipeline)) return true;
  return /^(test|\[|\[\[)\s+(-z\s|!\s)/.test(pipeline);
}

/**
 * The part of `cmd` that proves something: all of it when it runs anything, otherwise its observations.
 * '' when it only confirms that words or files are present.
 */
export function provingPart(cmd: string): string {
  const c = cmd.trim();
  const pipelines = splitTop(c, ['&&', '||', ';']);
  if (!pipelines.every(isText)) return c;
  // With an alternative in it, what is left after dropping one side would be a different claim.
  if (splitTop(c, ['||']).length > 1) return '';
  const kept = pipelines.filter((p) => program(p) === 'cd' || observes(p));
  return kept.some((p) => program(p) !== 'cd') ? kept.join(' && ') : '';
}
