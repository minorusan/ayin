/**
 * `/code-review` — a stronger model reviews what ayin did; ayin fixes what holds up.
 *
 * Ayin collects (the change, the operator's own messages, the ticket, the PRD, the repo's rule files),
 * Claude reads and judges, and the findings return to the conversation as the next task.
 *
 * ONLY THE OPERATOR STARTS IT. There is no tool for the model: this sends code to a hosted service, also
 * from a session set to `/model local`, and typing the command is the consent. What is sent is printed
 * before it goes.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ensureAyinDir } from '../ayin-dir.js';
import { log } from '../log.js';
import { getConfigString, getPrompt } from '../prompts.js';
import { lastAnswer, recentPrompts } from '../session-record.js';
import { askClaude, type Finding, type ReviewRun, type Severity } from './claude.js';
import { commitOf, findGuides, reviewScope, writeDiff, type ReviewScope } from './scope.js';
import { gatherSpecs, type Specs } from './specs.js';

const MAX_REQUEST_CHARS = 60_000;
const MAX_LISTED = 200;

/** `path` is relative to the directory ayin runs in. */
export interface CodeReview { report: string; toFix: number; path: string }

/** How much of a review the window keeps. A tool result's limit would cut findings out of the middle. */
export const REVIEW_WINDOW_CHARS = 60_000;

/** The message that starts the fixing turn. */
export const fixRequest = (review: string): string => getPrompt('codeReviewFix', { REVIEW: review }).trim();

/** What the operator typed. A fixing turn starts with ayin's words, with theirs after them if they typed meanwhile. */
function operatorMessages(): string[] {
  const [before, after] = fixRequest('\0').split('\0');
  return recentPrompts(200).map((p) => {
    const end = p.startsWith(before) ? p.indexOf(after) : -1;
    return end < 0 ? p : p.slice(end + after.length).trim();
  }).filter(Boolean);
}

/** The operator's messages, the first and the newest kept whole when there are too many. */
function requests(): string {
  const all = operatorMessages();
  if (!all.length) return '(none in this session)';
  const [opening, ...rest] = all;
  const first = opening.length > MAX_REQUEST_CHARS / 2 ? `${opening.slice(0, MAX_REQUEST_CHARS / 2)}\n[cut here]` : opening;
  let room = MAX_REQUEST_CHARS - first.length;
  const kept: string[] = [];
  while (rest.length && rest[rest.length - 1].length <= room) { const p = rest.pop() as string; room -= p.length; kept.unshift(p); }
  return [first, ...(rest.length ? [`[${rest.length} message(s) left out]`] : []), ...kept].map((p, i) => `${i + 1}. ${p}`).join('\n\n');
}

const bullets = (items: string[], none: string): string => {
  if (!items.length) return none;
  const more = items.length - MAX_LISTED;
  return [...items.slice(0, MAX_LISTED).map((i) => `- ${i}`), ...(more > 0 ? [`- … and ${more} more`] : [])].join('\n');
};

function buildPrompt(scope: ReviewScope, guides: string[], specs: Specs, diff: string, note: string): string {
  const rel = (p: string): string => relative(scope.root, p);
  return getPrompt('codeReview', {
    GUIDES: bullets(guides, '- This repository has none.'),
    REQUESTS: requests(),
    SPECS: bullets(specs.files.map((f) => `${rel(f.path)} (${f.what})`), '- No ticket or document was found.'),
    UNREAD: specs.unread.length ? `Could not be read, so say what you could not check:\n${bullets(specs.unread, '')}` : '',
    SCOPE: scope.label,
    COMMITS: scope.commits.length ? `Commits, newest first:\n${bullets(scope.commits, '')}` : '',
    FILES: bullets(scope.files, '- none tracked'),
    DIFF: diff,
    UNTRACKED: scope.untracked.length ? `New files that are not in the diff; read them whole:\n${bullets(scope.untracked, '')}` : '',
    REPORT: lastAnswer() || '(nothing)',
    NOTE: note ? `The operator adds for this review: ${note}` : '',
  });
}

const HEADS: Record<Severity, string> = { must_fix: 'Must fix', should_fix: 'Should fix', note: 'Notes' };

/** The review as the operator and ayin both read it. */
export function formatReview(run: ReviewRun, specs: Specs, scopeLabel: string, savedAt: string): string {
  const r = run.review;
  const out = [`**Code review by Claude** (${run.model}, ${(run.ms / 60_000).toFixed(1)} min, $${run.usd.toFixed(2)} at list price)`,
    `Reviewed: ${scopeLabel}`, `Saved: ${savedAt}`, '', r.summary, '', `**What was wanted:** ${r.wanted}`];
  if (specs.unread.length) out.push('', '**Not read:**', ...specs.unread.map((u) => `- ${u}`));
  const open = r.requirements.filter((q) => q.state !== 'done');
  out.push('', `**Requirements:** ${r.requirements.length - open.length} of ${r.requirements.length} done`, ...open.map((q) => `- ${q.state}: ${q.what} (${q.evidence})`));
  let n = 0;
  for (const sev of ['must_fix', 'should_fix', 'note'] as const) {
    const these = r.findings.filter((f: Finding) => f.severity === sev);
    if (!these.length) continue;
    out.push('', `**${HEADS[sev]}**`);
    for (const f of these) {
      const at = f.file ? ` \`${f.file}${f.line > 0 ? `:${f.line}` : ''}\`` : '';
      out.push(`${++n}. **${f.title}**${at}`, `   ${f.failure}`, `   Fix: ${f.fix}`);
    }
  }
  if (r.questions.length) out.push('', '**Needs your decision**', ...r.questions.map((q) => `- ${q}`));
  return out.join('\n');
}

/**
 * `arg`: an optional git ref to compare with (first word), then anything the reviewer should know, such as
 * a ticket key, a PRD link, a file path or a sentence.
 */
export async function runCodeReview(cwd: string, arg: string, o: { signal: AbortSignal; onStatus: (s: string) => void; say: (s: string) => void }): Promise<CodeReview> {
  const [first = '', ...others] = arg.trim().split(/\s+/);
  const ref = first && commitOf(cwd, first) ? first : '';
  const note = ref ? others.join(' ') : arg.trim();

  const scope = reviewScope(cwd, ref);
  if (!scope.files.length && !scope.untracked.length) {
    throw new Error('nothing has changed on this branch. To review work that is already committed or pushed, name the point to compare with, such as /code-review HEAD~1');
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = join(ensureAyinDir(scope.root, 'reports'), `code-review-${stamp}`);
  mkdirSync(dir, { recursive: true });

  const specs = await gatherSpecs([note, ...operatorMessages().reverse(), scope.branch, ...scope.commits], cwd, dir, o.signal, o.onStatus);
  if (o.signal.aborted) throw new Error('stopped');
  const patch = join(dir, 'diff.patch');
  const bytes = writeDiff(scope, patch);
  const guides = findGuides(scope);
  const prompt = buildPrompt(scope, guides, specs, `${relative(scope.root, patch)} (${Math.ceil(bytes / 1024)} KB)`, note);
  writeFileSync(join(dir, 'request.md'), prompt);

  o.say(`Sending to Claude: ${scope.label}, your messages from this session`
    + `${specs.files.length ? `, ${specs.files.map((f) => f.what).join(', ')}` : ', no ticket or document found'}. Rules: ${guides.join(', ') || 'none in this repo'}.`
    + `${specs.unread.length ? `\nCould not read: ${specs.unread.join(' · ')}` : ''}\nIt can read this repository, not change it. Esc stops it.`);
  o.onStatus('Claude is starting');
  const model = getConfigString('codeReviewModel') ?? 'opus';
  const run = await askClaude(prompt, { root: scope.root, model, signal: o.signal, onStatus: o.onStatus });

  const path = join(dir, 'review.md');
  const report = formatReview(run, specs, scope.label, relative(scope.root, path));
  writeFileSync(path, `${report}\n`);
  writeFileSync(join(dir, 'review.json'), `${JSON.stringify(run, null, 2)}\n`);
  const toFix = run.review.findings.filter((f) => f.severity !== 'note').length + run.review.requirements.filter((q) => q.state !== 'done').length;
  log('INFO', 'code_review_done', { model: run.model, ms: String(run.ms), findings: String(run.review.findings.length), toFix: String(toFix), specs: String(specs.files.length), unread: String(specs.unread.length) });
  return { report, toFix, path: relative(cwd, path) };
}
