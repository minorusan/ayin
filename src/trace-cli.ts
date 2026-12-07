/**
 * `ayin trace [last|<n>|<file>] [--out <file>] [--summary] [--list] [--html [<file>]]` — a session's
 * trace on disk (`trace.ts`, `~/.ayin-cli/traces/*.jsonl`) folded into one nested JSON document, or
 * rendered as an offline HTML viewer (`trace-html.ts`).
 *
 * `last` (the default) is the newest file, `<n>` the n-th newest (1 = last), anything else a path.
 * A session still running, or one that was killed, exports too: nodes it never closed say `"open": true`.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { exportTrace, listTraceFiles } from './trace.js';
import { renderTraceHtml } from './trace-html.js';

/** Render a trace file as its HTML viewer — beside the trace unless `out` is given. Returns the page's path. */
export function writeTraceHtml(file: string, out?: string): string {
  // Beside the trace by default: the page carries what the trace carries, and lives where it does.
  const target = out ?? file.replace(/\.jsonl$/, '.html');
  writeFileSync(target, renderTraceHtml(exportTrace(file)));
  return target;
}

export function runTraceCli(args: string[]): number {
  const files = listTraceFiles();
  if (args.includes('--list')) {
    files.slice(0, 30).forEach((f, i) => process.stdout.write(`${String(i + 1).padStart(3)}  ${basename(f)}\n`));
    if (!files.length) process.stdout.write('No session traces yet.\n');
    return 0;
  }
  const outAt = args.indexOf('--out');
  const out = outAt >= 0 ? args[outAt + 1] : undefined;
  if (outAt >= 0 && !out) { process.stderr.write('--out needs a file name.\n'); return 2; }
  // `--html` takes an optional file: a following word ending in .html is it, anything else is the pick.
  const htmlAt = args.indexOf('--html');
  const htmlOut = htmlAt >= 0 && /\.html?$/i.test(args[htmlAt + 1] ?? '') ? args[htmlAt + 1] : undefined;
  const taken = new Set([outAt >= 0 ? outAt + 1 : -1, htmlOut ? htmlAt + 1 : -1]);
  const pick = args.find((a, i) => !a.startsWith('--') && !taken.has(i)) ?? 'last';
  const file = pick === 'last' ? files[0]
    : /^\d+$/.test(pick) ? files[Number(pick) - 1]
    : pick;
  if (!file || !existsSync(file)) {
    process.stderr.write(files.length ? `No such trace: ${pick}. \`ayin trace --list\` shows them.\n` : 'No session traces yet.\n');
    return 1;
  }
  if (htmlAt >= 0) {
    process.stdout.write(`${writeTraceHtml(file, htmlOut)}\n`);
    return 0;
  }
  const doc = exportTrace(file);
  const json = JSON.stringify(args.includes('--summary') ? { file: doc.file, summary: doc.summary } : doc, null, 2);
  if (out) { writeFileSync(out, json + '\n'); process.stdout.write(`${out}\n`); }
  else process.stdout.write(json + '\n');
  return 0;
}
