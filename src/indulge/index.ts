/**
 * indulge/index.ts — `ayin indulge`, the overnight corpus builder.
 *
 *     ayin indulge --repoPath <path> --domains "rendering,checkout"
 *     ayin indulge --status          what it is doing right now, for the morning check
 *     ayin indulge --report          write the audit markdown and stop
 *     ayin indulge --dry-run         discover only: the file list and a question estimate
 *
 * It runs unattended for hours, so the shape is dictated by that: no interactive prompt ever, one
 * lock per corpus, `progress.json` written at every step, and every stage resuming from disk. Kill
 * it at any point and the next run continues from the last record written.
 *
 * SIGINT/SIGTERM are cooperative: the flag is set, the stage in flight finishes its current record,
 * and the run closes its manifest honestly. A second signal exits immediately — an operator who
 * presses Ctrl+C twice means it.
 */

import { getConfigString } from '../prompts.js';
import { parseList } from './args.js';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { answerQuestions } from './answer.js';
import { languageFor } from '../entangle/index.js';
import { discoverDomain, isTestFile } from './discover.js';
import { embedCorpus } from './embed.js';
import { writeFlows, type FlowsReport } from './flows.js';
import { isFlow } from './related.js';
import { canGroup, writeNotes } from './notes.js';
import { generateQuestions } from './questions.js';
import { refreshActiveModel } from '../llm/manager.js';
import { writeReport } from './report.js';
import { recordAnswer, recordPrompt, recordTool } from '../session-record.js';
import { initSession } from '../session-store.js';
import { assessChunk, countChanged } from './staleness.js';
import { followRename } from './renames.js';
import { JIRA_DOMAIN, runJiraIndulge } from './jira.js';
import { MAX_EPIC_CHILDREN } from '../tools/connectors/jira/client.js';
import { detectVendorRoots } from './vendor.js';
import { buildOf, isPristine, lockSync, newerBuild, readSynced, serverBase, writeSynced, type ServedBuild } from './sync.js';
import { CATEGORIES, openStore, StoreLockedError, type Category, type Chunk, type Manifest, type Stage, sameProject, repoKey, repoIdentity } from './store.js';

const out = (line = ''): void => { process.stdout.write(`${line}\n`); };

export interface IndulgeArgs {
  repoPath: string;
  domains: string[];
  status: boolean;
  report: boolean;
  dryRun: boolean;
  restart: boolean;
  /** `--search "<question>"` — query the corpus and print what it would hand the model. */
  search?: string;
  /** Run THIS build on a different provider than the interactive agent. */
  provider?: string;
  /** Flip `failed` questions back to `pending` so a fixed answer path can retry them. */
  retryFailed?: boolean;
  qa?: boolean;
  qaRules?: boolean;
  fix?: boolean;
  /**
   * `--update` — re-answer the chunks whose code has changed since they were written.
   *
   * A corpus is a set of claims about a tree, and the tree moves. Until this existed the only
   * remedies were to keep the stale chunks (labelled, and still retrieved) or rebuild from scratch,
   * which is the whole overnight job for the handful of files that actually moved. The staleness
   * itself was already computed and already exact — `assessChunk` hashes every citation's bytes
   * against the blob sha recorded when the answer was written — so the missing half was only the
   * refresh. Composes with `--dry-run`, which costs nothing and changes nothing.
   */
  update?: boolean;
  embedOnly: boolean;
  /** `--flows`: only the whole-path notes, for the files the corpus already covers. */
  flows?: boolean;
  deep: boolean;
  /** `--per-file`: one file at a time, by angle, instead of notes from groups of related files. */
  perFile?: boolean;
  importFrom?: string;
  /** `host:port` of a corpus server (`GET /corpus`, `GET /corpus/<key>.tgz`). No default: this repo is
   *  public and an address belongs in the operator's config or on their command line, never in source. */
  server?: string;
  /** `--sync`: pull again from the server this corpus came from. */
  sync?: boolean;
  /** `--corpus <key>`: take THIS corpus from the server, whatever the identity match says. */
  corpusKey?: string;
  maxDepth?: number;
  maxFiles?: number;
  keepVendor?: boolean;
  classifyVendor?: boolean;
  scope?: string;
  rescanVendor?: boolean;
  maxQuestions?: number;
  categories?: Category[];
  /** `--jira <EPIC-KEY>`: turn that epic's tickets into corpus under the `jira` domain. */
  jiraEpic?: string;
  /** `--per-ticket N` — questions asked of each ticket. */
  perTicket?: number;
  /** `--from-diff <base>`: seed a domain from the files this branch changed against <base>. */
  fromDiff?: string;
  /** Index test code too. Off by default — see discover.ts isTestFile. */
  keepTests?: boolean;
  /** `--about "<topic>"`: plan the domains and focus from a topic (topic.ts) instead of naming them. */
  about?: string;
  /** `--branch <ref>`: the topic lives on this branch — fetched, diffed against its nearest base. */
  branch?: string;
  /** `--base <ref>`: override the base the branch is diffed against. */
  base?: string;
  /** Plan, print, save — build nothing. The plan id can be started later with `--plan <id>`. */
  planOnly?: boolean;
  /** Start the build as a detached, resumable job and return immediately. */
  detach?: boolean;
  /** `--plan <id>`: start a saved plan rather than planning again. */
  planId?: string;
  /** `--no-fetch`: plan against what the clone already holds. */
  noFetch?: boolean;
  /** `--no-embed`: a topic job stops after the build. */
  noEmbed?: boolean;
  jobs?: boolean;
  /** Internal: `--job <id>` is the detached runner (jobs.ts). */
  job?: string;
  resume?: boolean;
  stopJob?: string;
}

/** The domain a `--from-diff` build files its work under. Retrievable by name like any other. */
const DIFF_DOMAIN = 'changed on this branch';

/**
 * Source files this branch has changed against `base`, repo-relative.
 *
 * `base...HEAD` — three dots, the symmetric difference from the merge base — so this is what the
 * BRANCH did, not everything that has happened on `base` since. Non-source paths are dropped here
 * rather than in discovery: a corpus about a feature has nothing to say about its `.meta` sidecars,
 * its `.asset` files or a changed `.png`, and 621 of the diff's files are exactly those.
 */
export function changedSourceFiles(repoPath: string, base: string, keepTests = false): string[] {
  let raw: string;
  try {
    raw = execFileSync('git', ['-C', repoPath, 'diff', '--name-only', `${base}...HEAD`], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
    });
  } catch { return []; }
  return raw.split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((f) => Boolean(languageFor(f)))
    .filter((f) => keepTests || !isTestFile(f))
    .filter((f) => existsSync(join(repoPath, f)));      // a DELETED file has nothing to answer about
}

/** `--flag value` and `--flag=value`, both. Unknown flags are reported, never guessed at. */
export function parseArgs(argv: string[]): { args: IndulgeArgs; errors: string[] } {
  const errors: string[] = [];
  const args: IndulgeArgs = {
    repoPath: process.cwd(), domains: [], status: false, report: false, dryRun: false, restart: false, embedOnly: false, deep: false,
  };
  const num = (v: string, name: string): number | undefined => {
    const n = parseInt(v, 10);
    if (!Number.isFinite(n) || n < 0) { errors.push(`--${name} needs a non-negative number, got "${v}"`); return undefined; }
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inlineValue] = argv[i].includes('=') ? argv[i].split(/=(.*)/s) : [argv[i], undefined];
    const value = (): string => inlineValue ?? argv[++i] ?? '';
    /**
     * A value that is OPTIONAL, for a flag that can stand alone.
     *
     * `--import --server host:port` is what the operator types: `--import` carries no path there, the
     * server does. Read with the greedy `value()` above it swallowed `--server`, the address became a
     * stray positional, and the whole command printed usage instead of importing anything — measured on
     * the first real run. A flag is never a value, so the next argv is only consumed when it is not one.
     */
    const optionalValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) return '';
      i++;
      return next;
    };
    switch (flag) {
      case '--repoPath': case '--repo': args.repoPath = value(); break;
      case '--domains': case '--domain':
        args.domains = parseList(value()); break;
      case '--scope': args.scope = value(); break;
      case '--status': args.status = true; break;
      case '--report': args.report = true; break;
      case '--search': case '--ask': args.search = value(); break;
      case '--provider': args.provider = value(); break;
      case '--retry-failed': args.retryFailed = true; break;
      case '--qa': args.qa = true; break;
      case '--qa-rules': args.qa = true; args.qaRules = true; break;
      case '--fix': case '--fixembed': args.fix = true; break;
      case '--update': case '--refresh': args.update = true; break;
      case '--dry-run': args.dryRun = true; break;
      case '--restart': args.restart = true; break;
      case '--import': args.importFrom = optionalValue(); break;
      case '--server': case '--from-server': args.server = value(); break;
      case '--sync': args.sync = true; break;
      case '--corpus': args.corpusKey = value(); break;
      case '--embed': args.embedOnly = true; break;
      case '--flows': args.flows = true; break;
      case '--deep': args.deep = true; break;
      case '--per-file': args.perFile = true; break;
      case '--depth': args.maxDepth = num(value(), 'depth'); break;
      case '--max-files': args.maxFiles = num(value(), 'max-files'); break;
      case '--keep-vendor': case '--include-vendor': args.keepVendor = true; break;
      case '--rescan-vendor': args.rescanVendor = true; break;
      case '--classify-vendor': args.classifyVendor = true; break;
      case '--max-questions': args.maxQuestions = num(value(), 'max-questions'); break;
      case '--from-diff': args.fromDiff = value(); break;
      case '--keep-tests': args.keepTests = true; break;
      case '--about': case '--topic': args.about = value(); break;
      case '--branch': args.branch = value(); break;
      case '--base': args.base = value(); break;
      case '--plan-only': args.planOnly = true; break;
      case '--detach': args.detach = true; break;
      case '--plan': args.planId = value(); break;
      case '--no-fetch': args.noFetch = true; break;
      case '--no-embed': args.noEmbed = true; break;
      case '--jobs': args.jobs = true; break;
      case '--job': args.job = value(); break;
      case '--resume': args.resume = true; break;
      case '--stop': args.stopJob = value(); break;
      case '--jira': case '--epic': {
        const v = value().trim().toUpperCase();
        if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(v)) {
          errors.push(`--jira needs an epic KEY like PROJ-1234, got "${v || '(nothing)'}"`
            + ' — a bare number names no project');
        }
        args.jiraEpic = v;
        break;
      }
      case '--per-ticket': args.perTicket = num(value(), 'per-ticket'); break;
      case '--categories': {
        // ANY angle, like domains. The five that ship carry tuned prompts; anything else gets a
        // generic frame naming it. What is still refused is a name that cannot be a prompt id or a
        // corpus field — that fails later, in a place with no useful error.
        const want = parseList(value());
        const bad = want.filter((c) => !/^[A-Za-z][A-Za-z0-9_-]{1,39}$/.test(c));
        if (bad.length) {
          errors.push(`unusable categor${bad.length > 1 ? 'ies' : 'y'}: ${bad.join(', ')}`
            + ' — letters, digits, - and _ only, starting with a letter, up to 40 characters');
        }
        args.categories = want as Category[];
        break;
      }
      default: errors.push(`unknown flag: ${flag}`);
    }
  }
  return { args, errors };
}

const USAGE = [
  'ayin indulge — build a per-repo corpus of answered questions (overnight job)',
  '',
  '  ayin indulge --domains "rendering,checkout" [--repoPath <path>]',
  '  ayin indulge --about "<topic>" [--branch <ref>]   plan the domains + focus from a topic, then build',
  '       --plan-only             print and save the plan; build nothing',
  '       --detach                build as a detached job that resumes itself after a restart',
  '       --plan <id>             start a saved plan instead of planning again',
  '       --base <ref>            diff the branch against this (default: the nearest of origin/HEAD, dev, main…)',
  '       --no-fetch · --no-embed',
  '  ayin indulge --jobs          topic jobs and where each one is',
  '  ayin indulge --stop <id>     stop a job after the record in flight',
  '  ayin indulge --resume        respawn jobs a restart interrupted (for an @reboot cron line)',
  '  ayin indulge --status        what it is doing now, and how far along',
  '  ayin indulge --report        write the audit markdown and stop',
  '  ayin indulge --dry-run       discover only — file list + question estimate, spends nothing',
  '  ayin indulge --update        re-answer the chunks whose code has changed (--dry-run to see the plan)',
  '',
  '  ayin indulge --embed         vectorise the corpus for semantic search (CPU, no GPU needed)',
  '  ayin indulge --search "<q>"  ask the corpus what it knows — exactly what the agent would be handed',
  '  ayin indulge --provider openai   build on OpenAI while the interactive agent stays local',
  '  ayin indulge --retry-failed  re-queue questions that failed, then answer them',
  '  ayin indulge --qa            audit the corpus: rules first (free), then the model in batches',
  '  ayin indulge --qa-rules      the free half only — no model, instant',
  '  ayin indulge --fix           re-answer what the audit rejected, then re-embed what changed',
  '',
  '  ayin indulge --jira PROJ-42  an EPIC' + "'" + `s tickets become corpus under the "jira" domain`,
  '       --per-ticket N          questions per ticket (default 4)',
  '',
  '  --sync                       pull a newer build from the server this corpus came from',
  '  --import <dir>               install a corpus built elsewhere (an overnight box -> laptop)',
  '  --deep                       full explore investigation per question (~8x slower, more thorough)',
  '  --flows                      only write notes that follow a path across files, for the files already covered',
  '  --per-file                   ask about one file at a time, by --categories (default: related files together)',
  '  --restart                    discard the corpus and rebuild (default is RESUME)',
  '  --depth N                    reference-walk depth (default 3)',
  '  --max-files N                cap discovered files per domain',
  '  --max-questions N            cap answers this run',
  '  --from-diff <base>           seed from the files this branch changed against <base>',
  '  --keep-tests                 index test code too (default: tests are skipped)',
  '  --categories \'["a","b"]\'     ANY angle. Tuned: git,dependencies,connections,functionality,gotchas',
  '                               anything else works too — "threadSafety" — the angle is named to the model',
].join('\n');

const hhmm = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

/** The morning check: one command that says whether it is alive and how far it got. */
/**
 * `--retry-failed` — put failed questions back in the queue and answer them.
 *
 * A question fails for two very different reasons, and only one of them is about the question. On a
 * real run 285 failed and **273 of them were "answer carried no citation"** — the answer path was
 * asking for citations in a shape the model would not emit. That is a bug in the asking, and every
 * one of those questions is still good.
 *
 * Recovering them by rebuilding the corpus would have meant re-answering fifteen hundred questions
 * to save two hundred and seventy-three, on a metered API. The questions are already on disk; only
 * their status says otherwise.
 *
 * Nothing is destroyed: a status change is an append, the existing chunks are untouched, and a
 * question that fails again simply fails again.
 */
async function runRetryFailed(repoPath: string, args: IndulgeArgs): Promise<number> {
  const store = openStore(repoPath);
  if (!store.exists()) { out(`No corpus for ${resolve(repoPath)} yet.`); return 2; }
  const failed = store.questions().filter((q) => q.status === 'failed');
  if (!failed.length) { out('Nothing failed — nothing to retry.'); return 0; }

  const why = new Map<string, number>();
  for (const q of failed) why.set(q.note ?? '(no reason recorded)', (why.get(q.note ?? '(no reason recorded)') ?? 0) + 1);
  out(`${failed.length} failed question(s):`);
  for (const [note, n] of [...why.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)) {
    out(`  ${String(n).padStart(5)}  ${note}`);
  }

  for (const q of failed) store.setQuestionStatus(q.id, 'pending', 're-queued by --retry-failed');

  let stopping = false;
  process.on('SIGINT', () => { stopping = true; out('\nstopping after the current batch — the rest stay pending'); });
  await initSession();
  recordPrompt(`ayin indulge --retry-failed --repoPath ${repoPath}`);
  const started = Date.now();
  let lastLine = 0;
  const a = await answerQuestions({
    store, repoPath: resolve(repoPath), limit: args.maxQuestions, shouldStop: () => stopping,
    onStatus: (n) => out(`  ${n}`),
    onProgress: (done, total, current) => {
      store.setProgress({ runId: 'retry', stage: 'answer', done, total, current, startedAt: new Date(started).toISOString() });
      const nowMs = Date.now();
      if (nowMs - lastLine < 3000 && done < total) return;
      lastLine = nowMs;
      const el = (nowMs - started) / 1000;
      const rate = done > 0 ? done / el : 0;
      out(`  ${done}/${total} · ${Math.round(el)}s elapsed${rate > 0 && done < total ? ` · ~${Math.round((total - done) / rate)}s left` : ''}`);
    },
  });
  out();
  out(`${a.answered} answered · ${a.failed} still unproven · ${a.rejectedCitations} citation(s) rejected`);
  recordAnswer(`indulge --retry-failed · ${a.answered} answered · ${a.failed} still unproven`);

  const { embedCorpus } = await import('./embed.js');
  const e = await embedCorpus({ store, onStatus: (n) => out(`  ${n}`) });
  out(`  ${e.embedded} newly embedded · ${e.skipped} already had vectors`);
  return 0;
}

/**
 * `--qa` — audit what is already stored. See indulge/qa.ts for why it is two passes.
 */
async function runQaPass(repoPath: string, args: IndulgeArgs): Promise<number> {
  const store = openStore(repoPath);
  if (!store.exists()) { out(`No corpus for ${resolve(repoPath)} yet.`); return 2; }
  let stopping = false;
  process.on('SIGINT', () => { stopping = true; out('\nstopping — verdicts already written are kept'); });
  const { runQa, formatQaReport } = await import('./qa.js');
  const started = Date.now();
  let lastLine = 0;
  const r = await runQa({
    store, rulesOnly: args.qaRules, limit: args.maxQuestions, shouldStop: () => stopping,
    onStatus: (n) => out(`  ${n}`),
    onProgress: (done, total) => {
      const nowMs = Date.now();
      if (nowMs - lastLine < 3000 && done < total) return;
      lastLine = nowMs;
      const el = (nowMs - started) / 1000;
      const rate = done > 0 ? done / el : 0;
      out(`  ${done}/${total} audited · ${Math.round(el)}s elapsed`
        + `${rate > 0 ? ` · ~${Math.round((total - done) / rate)}s left` : ''}`);
    },
  });
  out();
  out(formatQaReport(r));
  return 0;
}

/**
 * `--fix` — act on the audit, then re-embed what changed.
 *
 * A reject is repaired according to WHAT was wrong, because the two failures need opposite
 * treatment. A bad QUESTION cannot be answered better — it is dropped and its question marked
 * failed, so nothing re-answers it at full price. A bad ANSWER to a good question is re-queued: the
 * question returns to `pending` and the normal answer path redoes it, with the same citation gate.
 *
 * Embedding runs last and only over what is missing a vector, so a fix costs one embed per repaired
 * chunk rather than a re-embed of the corpus.
 */
/**
 * `--update` — the corpus is a set of claims about a tree, and the tree moved.
 *
 * WHAT WAS MISSING, AND WHAT WAS NOT. The staleness itself has always been exact and deterministic:
 * `assessChunk` hashes every citation's current bytes against the blob sha recorded when the answer
 * was written, with no model and no network. That is strictly better than asking git — `git show
 * HEAD:file` describes the commit, and the file in front of you may differ from both. What did not
 * exist was the other half: until now a stale chunk could only be labelled (and still retrieved), or
 * the whole corpus rebuilt, which is an overnight job for the handful of files that actually changed.
 *
 * THE UNIT OF REFRESH IS THE QUESTION. "How does the bundle loader handle a 404" is still the right
 * question about a file that changed this morning; only the answer aged. Re-answering it costs one
 * model call, keeps the questionId, the domains and the category, and leaves discovery and question
 * generation — the expensive stages — untouched. Re-discovering would be the whole job again to
 * arrive at almost the same questions.
 *
 * FOUR STATES, THREE OF THEM LEFT ALONE:
 *
 *   stale      the citations' bytes changed → re-answer. This is the feature.
 *   missing    the file is GONE → nothing to re-answer, so the chunk is RETIRED rather than deleted:
 *              `qa: reject`, which search and injection already skip, and which `--fix` can reverse.
 *              Deleting would destroy the only record that the question was ever asked.
 *   divergent  answered on a commit that is not in your history → left, and counted. It is not wrong,
 *              it is from somewhere else, and re-answering it here would silently rebind somebody
 *              else's note to your branch.
 *   fresh      nothing to do.
 *
 * AND A FILE WITH UNCOMMITTED CHANGES IS SKIPPED. A chunk written against a dirty tree describes a
 * moment rather than the code: it carries a commit it does not match, and it goes stale again the
 * instant the edit is committed or reverted. Named in the report, so the skip is a fact rather than
 * a silence.
 */
/** The flows stage, with its position on the terminal. */
async function runFlows(
  store: ReturnType<typeof openStore>, repoPath: string, files: string[], shouldStop: () => boolean, limit?: number,
): Promise<FlowsReport> {
  const started = Date.now();
  let first = -1;
  out();
  out(files.length ? `[paths]  through ${files.length} file(s), each area read once` : '[paths]  rewriting those whose code changed');
  const r = await writeFlows({
    store, repoPath, files, limit, shouldStop, onStatus: (n) => out(`  ${n}`),
    onProgress: (done, total, current) => {
      store.setProgress({ runId: 'flows', stage: 'answer', done, total, current, startedAt: new Date(started).toISOString() });
      if (first < 0) first = done;
      const min = (Date.now() - started) / 60_000;
      const left = done > first ? ` · ~${((min / (done - first)) * (total - done)).toFixed(1)} min left` : '';
      out(`  ${done}/${total} paths · ${min.toFixed(1)} min elapsed${left}`);
    },
  });
  recordTool('indulge:flows', `files=${files.length}`, JSON.stringify(r));
  out(`  ${r.written} path(s) written · ${r.unproven} without proof (not stored)`
    + `${r.failedCalls ? ` · ${r.failedCalls} call(s) FAILED — run again to retry them` : ''}${r.stopped ? ' · stopped, run again to continue' : ''}`);
  return r;
}

async function runUpdatePass(repoPath: string, args: IndulgeArgs): Promise<number> {
  const store = openStore(repoPath);
  if (!store.exists()) { out(`No corpus for ${resolve(repoPath)} yet.`); return 2; }
  const root = resolve(repoPath);

  const assessed = store.chunks()
    .filter((c) => c.qa?.verdict !== 'reject')      // already retired; an audit's verdict stands
    .map((chunk) => ({ chunk, state: assessChunk(root, chunk) }));

  /**
   * A MISSING FILE HAS USUALLY MOVED. Resolved before anything is judged stale or dead.
   *
   * See `renames.ts` for the measurement that forced this: on the first real run, 377 of 943 chunks
   * came back `missing` and every one was a single `R100` refactor commit. Following the rename
   * repairs the chunk's paths; whether it then needs a model call is decided by re-assessing it,
   * exactly as if it had never moved — an R100 move leaves the bytes identical, so it comes back
   * FRESH and costs nothing.
   */
  const moved: Array<{ chunk: Chunk; from: string; to: string }> = [];
  for (const row of assessed) {
    if (row.state.state !== 'missing') continue;
    const map = new Map<string, string>();
    for (const absent of row.state.gone) {
      const to = followRename(root, absent);
      if (to && existsSync(join(root, to))) map.set(absent, to);
    }
    /**
     * EVERY ABSENT PATH OR NONE — and absent is not the same as changed.
     *
     * Keyed on `gone`, which is only the citations that could not be READ. Keying it on `changed`
     * (which also holds the ones that merely differ) meant a chunk citing one moved file and one
     * edited file could never be re-pathed, and was then reported as deleted — with the edited file,
     * sitting on disk, named in the retire list. A chunk half re-pointed would cite two versions of
     * the same code, so it is still all-or-nothing; it is just the right set now. Anything that
     * merely CHANGED is handled by the re-assess below, as stale, like every other edit.
     */
    if (map.size === 0 || map.size !== row.state.gone.length) continue;
    const repathed: Chunk = {
      ...row.chunk,
      files: row.chunk.files.map((f) => map.get(f) ?? f),
      citations: row.chunk.citations.map((c) => (map.has(c.path) ? { ...c, path: map.get(c.path) as string } : c)),
      entity: row.chunk.entity && map.has(row.chunk.entity.file)
        ? { ...row.chunk.entity, file: map.get(row.chunk.entity.file) as string }
        : row.chunk.entity,
    };
    const [from, to] = [...map.entries()][0];
    moved.push({ chunk: repathed, from, to });
    // Re-assessed at the NEW path, so an identical move lands in `fresh` and a move-plus-edit lands
    // in `stale` and is re-answered with everything else.
    row.chunk = repathed;
    row.state = assessChunk(root, repathed);
  }

  // A path through the code is re-answered as a path (flows.ts), whichever of its files changed or went.
  const oldFlows = assessed.filter((a) => isFlow(a.chunk) && a.state.state !== 'fresh' && !a.state.uncommitted).length;
  const single = assessed.filter((a) => !isFlow(a.chunk) || a.state.state === 'fresh' || a.state.uncommitted);
  const missing = single.filter((a) => a.state.state === 'missing');
  const divergent = single.filter((a) => a.state.state === 'divergent');
  const staleAll = single.filter((a) => a.state.state === 'stale');
  const dirty = staleAll.filter((a) => a.state.uncommitted);
  const stale = staleAll.filter((a) => !a.state.uncommitted);
  const fresh = single.length - missing.length - divergent.length - staleAll.length;

  /** Every file behind a set of chunks, deduplicated — what the operator recognises. */
  const filesOf = (rows: typeof assessed): string[] =>
    [...new Set(rows.flatMap((a) => a.state.changed.length ? a.state.changed : a.chunk.files))].sort();
  /** Only the ones that are actually ABSENT — what a retire is really about. */
  const goneIn = (rows: typeof assessed): string[] =>
    [...new Set(rows.flatMap((a) => a.state.gone))].sort();

  out(`${assessed.length} live chunk(s) in ${root}`);
  out(`  fresh      ${fresh}`);
  out(`  stale      ${stale.length}${stale.length ? ` — ${filesOf(stale).length} file(s) changed` : ''}`);
  out(`  uncommitted ${dirty.length}${dirty.length ? ' — skipped, their files have working-tree changes' : ''}`);
  out(`  divergent  ${divergent.length}${divergent.length ? ' — answered off your history, left alone' : ''}`);
  out(`  paths      ${oldFlows}${oldFlows ? ' — notes that follow a path through changed code, rewritten together' : ''}`);
  out(`  moved      ${moved.length}${moved.length ? ' — git found the rename; paths repaired' : ''}`);
  out(`  deleted    ${missing.length}${missing.length ? ' — the cited file is gone, and git knows of no rename' : ''}`);

  const budget = args.maxQuestions ?? Infinity;
  const todo = stale.slice(0, budget === Infinity ? undefined : budget);

  if (args.dryRun) {
    out('');
    out('--dry-run: nothing was changed and nothing was spent.');
    if (todo.length) {
      out(`would re-answer ${todo.length} question(s) across:`);
      for (const f of filesOf(todo).slice(0, 40)) out(`  ${f}`);
      const rest = filesOf(todo).length - 40;
      if (rest > 0) out(`  … and ${rest} more file(s)`);
    }
    if (moved.length) {
      out(`would re-path ${moved.length} chunk(s) whose file moved, for no model calls:`);
      for (const m of moved.slice(0, 6)) out(`  ${m.from}  ->  ${m.to}`);
      if (moved.length > 6) out(`  … and ${moved.length - 6} more`);
    }
    if (missing.length) {
      out(`would retire ${missing.length} chunk(s), citing ${goneIn(missing).length} file(s) git cannot follow:`);
      for (const f of goneIn(missing).slice(0, 10)) out(`  ${f}`);
    }
    if (dirty.length) out(`would SKIP ${dirty.length} chunk(s): ${filesOf(dirty).slice(0, 10).join(', ')} — commit or revert first`);
    return 0;
  }

  if (!todo.length && !missing.length && !moved.length && !oldFlows) { out(''); out('Nothing to update.'); return 0; }

  // The same unconditional snapshot `--fix` takes, for the same reason: a corpus is a night on a
  // shared card, and this pass rewrites chunks in place.
  const backup = store.snapshot('update');
  out(backup ? `backup: ${backup}` : 'WARNING: could not write a backup — nothing will be retired this run');

  let stopping = false;
  process.on('SIGINT', () => { stopping = true; out('\nstopping after the current chunk — everything refreshed so far is kept'); });
  await initSession();
  recordPrompt(`ayin indulge --update --repoPath ${repoPath}`);

  /**
   * THE MOVES LAND FIRST, because they are deterministic, free, and they shrink everything after
   * them: a chunk re-pathed out of `missing` is one fewer chunk to retire, and a chunk whose bytes
   * did not change with the move needs no answer at all.
   */
  let repathed = 0;
  for (const m of moved) {
    store.saveChunk(m.chunk);
    store.setQuestionFile(m.chunk.questionId, m.to, `moved: ${m.from} -> ${m.to}`);
    repathed++;
  }
  if (repathed) out(`re-pathed ${repathed} chunk(s) to where git says their file moved`);

  // RETIRED next, because it is deterministic and free: a chunk about a deleted file is wrong in a
  // way no model call can fix, and leaving it retrievable while the slow half runs is the one outcome
  // this pass exists to prevent. Refused without a backup, like `--fix`.
  let retired = 0;
  if (backup) {
    for (const { chunk, state } of missing) {
      store.setChunkQa(chunk.chunkId, {
        verdict: 'reject',
        why: `cited file gone: ${state.gone.join(', ')}`,
        by: 'rule',
      });
      retired++;
    }
    if (retired) out(`retired ${retired} chunk(s) whose file no longer exists`);
  }

  let refreshed = 0, failed = 0, done = 0;
  const started = Date.now();
  let lastLine = 0;
  for (const { chunk } of todo) {
    if (stopping) break;
    done++;
    // DELETE THEN RE-QUEUE, in that order: `answerQuestions` skips a question whose chunk already
    // exists (answer.ts), so a re-queue alone would be a no-op that looked like success.
    store.deleteChunk(chunk.chunkId);
    store.setQuestionStatus(chunk.questionId, 'pending', 'stale — re-queued by --update');
    const a = await answerQuestions({
      store, repoPath: root, questionIds: [chunk.questionId], limit: 1, shouldStop: () => stopping,
    });
    if (a.answered > 0) refreshed++; else failed++;

    const nowMs = Date.now();
    if (nowMs - lastLine > 3000 || done === todo.length) {
      lastLine = nowMs;
      const el = (nowMs - started) / 1000;
      const left = todo.length - done;
      const eta = done > 0 ? Math.round((el / done) * left) : 0;
      out(`  ${done}/${todo.length} · ${refreshed} refreshed · ${failed} unanswered · ${Math.round(el)}s elapsed`
        + (left > 0 ? ` · ~${eta}s left` : ''));
    }
  }

  out('');
  if (oldFlows && !stopping) {
    const f = await runFlows(store, root, [], () => stopping, budget - done);
    refreshed += f.written;
    failed += f.unproven;
  }

  out(`${repathed} re-pathed · ${refreshed} refreshed · ${retired} retired · ${failed} unanswered${stopping ? ' · stopped early' : ''}`);
  if (refreshed > 0) out('Vectors for the new answers: ayin indulge --embed');
  return 0;
}

async function runFixPass(repoPath: string, args: IndulgeArgs): Promise<number> {
  const store = openStore(repoPath);
  if (!store.exists()) { out(`No corpus for ${resolve(repoPath)} yet.`); return 2; }
  const rejects = store.chunks().filter((c) => c.qa?.verdict === 'reject');
  if (!rejects.length) { out('Nothing rejected — run `ayin indulge --qa` first.'); return 0; }

  // One snapshot before the loop, not per item: `--fix` deletes chunks whose questions cannot be
  // repaired, and a corpus is a night on a shared card. Automatic and unconditional — a backup the
  // operator has to ask for is a backup that does not exist when it is needed.
  const backup = store.snapshot('fix');
  out(backup ? `backup: ${backup}` : 'WARNING: could not write a backup — nothing will be deleted this run');

  let stopping = false;
  process.on('SIGINT', () => { stopping = true; out('\nstopping after the current chunk — everything repaired so far is kept'); });
  await initSession();
  recordPrompt(`ayin indulge --fix --repoPath ${repoPath}`);

  // ONE CHUNK AT A TIME, AND NOTHING IS DESTROYED BEFORE ITS REPLACEMENT EXISTS.
  //
  // The first version read every reject, then deleted all their chunks and rewrote all their
  // question statuses BEFORE answering anything. Interrupted after one answer, that left 195 chunks
  // gone, their questions pending, and — because the verdicts lived on the deleted chunks — no
  // record that an audit had ever run. `--fix` then reported "nothing rejected". Maximum damage from
  // the earliest possible interruption, which is the exact inverse of what an interruptible job
  // should do.
  //
  // The deletion was never needed. `chunkId` is derived from (repo, file, entity, category,
  // questionId), so re-answering the SAME question writes the SAME id — the new chunk replaces the
  // old atomically, and the stale verdict goes with it. A bad answer therefore costs no deletion at
  // all: set the question pending, answer it, and either it improved or the old chunk is still
  // there. Only a bad QUESTION is deleted, because there is nothing to replace it with.
  const QUESTION_FAULTS = new Set(['question is a JSON blob', 'no question', 'question is an essay']);
  const budget = args.maxQuestions ?? Infinity;
  let dropped = 0, repaired = 0, unchanged = 0, done = 0;
  const started = Date.now();
  let lastLine = 0;

  for (const c of rejects) {
    if (stopping || repaired >= budget) break;
    done++;

    if (QUESTION_FAULTS.has(c.qa?.why ?? '')) {
      // Nothing can replace it, so this one really is a delete. Per item, so an interrupt costs one.
      // Refused outright when the backup failed: an unrecoverable delete of an expensive artifact is
      // not something to do on the assumption that the copy probably worked.
      if (!backup) { unchanged++; continue; }
      store.setQuestionStatus(c.questionId, 'failed', `dropped by audit: ${c.qa?.why}`);
      store.deleteChunk(c.chunkId);
      dropped++;
    } else {
      store.setQuestionStatus(c.questionId, 'pending', `re-queued by audit: ${c.qa?.why}`);
      const a = await answerQuestions({
        store, repoPath: resolve(repoPath), questionIds: [c.questionId], limit: 1,
        shouldStop: () => stopping,
      });
      if (a.answered > 0) repaired++;
      else unchanged++;   // the old chunk is untouched and still retrievable
    }

    const nowMs = Date.now();
    if (nowMs - lastLine > 3000 || done === rejects.length) {
      lastLine = nowMs;
      const el = (nowMs - started) / 1000;
      const rate = done / Math.max(el, 0.001);
      out(`  ${done}/${rejects.length} · ${repaired} repaired · ${dropped} dropped · ${unchanged} unchanged`
        + ` · ${Math.round(el)}s elapsed`
        + `${rate > 0 && done < rejects.length ? ` · ~${Math.round((rejects.length - done) / rate)}s left` : ''}`);
    }
  }

  out();
  out(`${done} of ${rejects.length} handled · ${repaired} re-answered · ${dropped} dropped (bad question)`
    + `${unchanged ? ` · ${unchanged} left as they were (the new answer proved nothing)` : ''}`
    + `${stopping ? ' · stopped early — re-run to continue' : ''}`);
  recordAnswer(`indulge --fix · ${repaired} repaired · ${dropped} dropped · ${unchanged} unchanged`);

  const { embedCorpus } = await import('./embed.js');
  const e = await embedCorpus({ store, onStatus: (n) => out(`  ${n}`) });
  out(`  ${e.embedded} newly embedded · ${e.skipped} already had vectors`);
  return 0;
}

/**
 * `--search "<question>"` — what the corpus would hand the agent, printed verbatim.
 *
 * The one thing a corpus cannot tell you from its totals is whether it ANSWERS anything. 847 chunks
 * across 31 files is a number; whether the two that matter for today's ticket are among them is a
 * different question, and the only honest way to settle it is to ask and read the reply.
 *
 * Prints the same block `corpus_search` returns — same ranking, same staleness labels, same
 * citations — so what is on screen is exactly what the model would see, not a summary of it.
 */
async function searchCorpus(repoPath: string, query: string): Promise<number> {
  if (!query.trim()) {
    out('ayin indulge --search "<question>" — ask the corpus what it knows.');
    return 2;
  }
  const store = openStore(repoPath);
  if (!store.exists()) { out(`No corpus for ${resolve(repoPath)} yet.`); return 2; }
  const { corpusSearch } = await import('./inject.js');
  out(await corpusSearch(resolve(repoPath), query, 5));
  return 0;
}

function printStatus(repoPath: string): number {
  const store = openStore(repoPath);
  if (!store.exists()) { out(`No corpus for ${resolve(repoPath)} yet.`); return 0; }
  const t = store.totals();
  const p = store.progress();
  const holder = store.lockHolder();
  const last = store.lastWriteAt();

  out(`corpus  ${store.dir}`);
  out(`files ${t.files} · questions ${t.questions} (${t.answered} answered, ${t.failed} failed, ${t.pending} pending) · chunks ${t.chunks}`);
  if (p) {
    // ETA against whichever limit BINDS FIRST, and say which — the same rule the in-run batch line
    // follows. Projecting against the FILE list alone reported ~49h for a run with about half an
    // hour of answer budget left, which is worse than printing nothing: it is a number that invites
    // a decision, and the decision it invites is wrong.
    const elapsed = Date.now() - Date.parse(p.startedAt);
    const answered = t.answered + t.failed;
    const run = store.manifest().runs.find((r) => r.status === 'running');
    const budgetLeft = run?.answerBudget !== undefined ? Math.max(0, run.answerBudget - answered) : Infinity;

    const perFile = p.done > 0 ? elapsed / p.done : 0;
    const perAnswer = answered > 0 ? elapsed / answered : 0;
    const byFiles = perFile && p.total > p.done ? perFile * (p.total - p.done) : Infinity;
    const byBudget = perAnswer && Number.isFinite(budgetLeft) ? perAnswer * budgetLeft : Infinity;
    const eta = Math.min(byFiles, byBudget);
    const bound = byBudget <= byFiles ? 'budget' : 'files';

    out(`stage   ${p.stage} ${p.done}/${p.total}`
      + `${Number.isFinite(eta) ? ` · eta ~${hhmm(eta)} (${bound})` : ''}`
      + `${Number.isFinite(budgetLeft) ? ` · ${budgetLeft} of budget left` : ''}`);
    out(`current ${p.current}`);
  }
  if (holder) {
    const beat = Date.parse(holder.heartbeatAt);
    const age = Date.now() - beat;
    out(age < 10 * 60_000
      ? `RUNNING  pid ${holder.pid} on ${holder.host} · last heartbeat ${hhmm(age)} ago`
      : `STALLED  pid ${holder.pid} on ${holder.host} · last heartbeat ${hhmm(age)} ago — the next run will adopt this lock`);
  } else {
    out(`idle${last ? ` · last write ${hhmm(Date.now() - last.getTime())} ago` : ''}`);
  }
  const runs = store.manifest().runs;
  const interrupted = runs.filter((r) => r.status === 'interrupted').length;
  if (interrupted) out(`${interrupted} earlier run(s) were interrupted; their work was kept and resumed.`);
  return 0;
}

/**
 * Install a corpus built on another machine.
 *
 * This is the point of identity keying: chunks hold only repo-relative paths, so a corpus copied
 * from the box that spent the night is directly usable here. Nothing is rewritten on import.
 *
 * It refuses a corpus belonging to a DIFFERENT repo — dropping one project's answers onto another
 * would poison retrieval with chunks that cite files this tree does not have, and every one would
 * look authoritative. It also reports how much of it is already stale against this checkout, because
 * "142 chunks" and "142 chunks, 9 of them describing code you have since changed" are different
 * things to be handed.
 */
/**
 * A corpus travels as an ARCHIVE, so import has to accept one.
 *
 * The build happens on the box with the GPU and the corpus is carried to the laptop as a `.tgz` —
 * that is the whole point of import. Taking only an unpacked directory made the documented workflow
 * fail at its last step: the operator was handed a tarball, passed it to the flag named for exactly
 * this, and was told it was "not a corpus".
 *
 * The archive's own root directory is the store directory (`<repoKey>/manifest.json`), so after
 * extraction the manifest is one level down. Accept either shape rather than dictating how the
 * tarball was rolled: look at the root, then at a lone subdirectory.
 */
function unpacked(from: string): { dir: string; temp?: string } | null {
  const src = resolve(from);
  if (existsSync(join(src, 'manifest.json'))) return { dir: src };
  if (!existsSync(src) || statSync(src).isDirectory()) return null;

  const temp = mkdtempSync(join(tmpdir(), 'ayin-corpus-'));
  try {
    execFileSync('tar', ['xzf', src, '-C', temp], { stdio: 'pipe' });
  } catch {
    try { execFileSync('tar', ['xf', src, '-C', temp], { stdio: 'pipe' }); }
    catch { rmSync(temp, { recursive: true, force: true }); return null; }
  }
  if (existsSync(join(temp, 'manifest.json'))) return { dir: temp, temp };
  const entries = readdirSync(temp).filter((e) => statSync(join(temp, e)).isDirectory());
  for (const e of entries) {
    if (existsSync(join(temp, e, 'manifest.json'))) return { dir: join(temp, e), temp };
  }
  rmSync(temp, { recursive: true, force: true });
  return null;
}

export interface ServedCorpus {
  key: string;
  identity?: { kind?: string; value?: string } | null;
  bytes?: number;
  chunks?: number;
  updated?: string;
}

/**
 * WHICH of the server's corpora is THIS repo's — and why the key alone is the wrong question.
 *
 * The key is `slug-hash8(normalized remote)`, and the normalized remote KEEPS THE HOST. An SSH host
 * alias is a local convenience — a `~/.ssh/config` entry for a second GitHub account rewrites
 * `github.com:owner/repo` to `alias:owner/repo` — so the same project hashes differently on two
 * machines. Measured: the builder reached a repo as
 * `<ssh-alias>/<owner>/<repo>` and the importing machine as `github.com/<owner>/<repo>`, so the two
 * keys differed in their hash and a key-equality lookup reported "the server has no corpus for this
 * repo" while printing that very corpus in the list two lines below.
 *
 * `importCorpus` already answers this correctly for a local archive, with `sameProject()` — owner/repo
 * tail, host ignored, and `acme/utils` still distinct from `other/utils`. This is the same rule applied
 * one step earlier, at selection, so the two halves of the same feature cannot disagree about what
 * "this repo" means.
 *
 * `wanted` (`--corpus <key>`) is the manual override, and the answer when the tail is ambiguous: two
 * corpora for one project must be chosen between by a human, never by "the first one".
 */
export function pickCorpus(
  mine: { kind: string; value: string; key: string },
  corpora: ServedCorpus[],
  wanted?: string,
): { pick?: ServedCorpus; candidates: ServedCorpus[]; viaAlias: boolean } {
  if (wanted) {
    const forced = corpora.find((c) => c.key === wanted);
    return { pick: forced, candidates: forced ? [forced] : [], viaAlias: false };
  }
  const exact = corpora.find((c) => c.key === mine.key);
  if (exact) return { pick: exact, candidates: [exact], viaAlias: false };
  const candidates = corpora.filter((c) => c.identity?.kind && c.identity?.value
    && sameProject(mine, { kind: c.identity.kind, value: c.identity.value }));
  if (candidates.length === 1) return { pick: candidates[0], candidates, viaAlias: true };
  return { candidates, viaAlias: false };
}

/**
 * Pull this repo's corpus from a corpus SERVER and import it.
 *
 * WHY A SERVER AT ALL. A corpus is a night of GPU — discovery, question generation, a citation-verified
 * answer per question. One machine here has a card, so one machine can build; every other machine wants
 * the result. Copying tens of megabytes by hand, per repo, per rebuild, is how a corpus goes stale and
 * stops being trusted.
 *
 * The KEY IS IDENTITY-DERIVED (`repoKey()`), so the corpus this repo needs has the same name on the
 * server as it does here — no negotiation, no guessing which of the server's corpora is ours. When the
 * server does not have it, its own list is printed rather than a 404, because "which corpora exist" is
 * the next question the operator would ask.
 *
 * Vectors are asked for: every one names its model, so foreign ones are ignored rather than compared, and
 * with the same model on both machines the corpus works the moment it lands.
 *
 * The archive lands in a temp file and goes through the SAME `importCorpus` a local `--import` uses, so
 * the identity check that refuses another project's corpus still runs. Nothing here trusts the server.
 */
async function importFromServer(repoPath: string, server: string, wanted?: string): Promise<number> {
  const base = serverBase(server);
  const mine = repoIdentity(repoPath);
  out(`corpus server ${base}`);
  out(`  this repo: ${mine.kind} ${mine.value}`);
  out(`  corpus key here: ${mine.key}`);

  interface Listing { corpora?: Array<ServedBuild & { identity?: { value?: string } }> }
  let listing: Listing | null = null;
  try {
    const res = await fetch(`${base}/corpus`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) { out(`  the server answered ${res.status} for /corpus — is that a corpus server?`); return 2; }
    listing = await res.json() as Listing;
  } catch (e) {
    out(`  cannot reach ${base}/corpus — ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const { pick, candidates, viaAlias } = pickCorpus(mine, listing?.corpora ?? [], wanted);
  if (!pick) {
    if (candidates.length > 1) {
      out(`  the server has ${candidates.length} corpora for this project — pick one with --corpus <key>:`);
      for (const c of candidates) out(`    ${c.key}  ${c.chunks ?? '?'} chunk(s)  ${c.identity?.value ?? ''}`);
      return 3;
    }
    out(`  the server has no corpus for this repo.`);
    out(`  it offers:`);
    for (const c of listing?.corpora ?? []) {
      out(`    ${c.key}  ${c.chunks ?? '?'} chunk(s)  ${Math.round((c.bytes ?? 0) / 1048576)} MB  ${c.identity?.value ?? ''}`);
    }
    if (!listing?.corpora?.length) out('    (nothing)');
    return 3;
  }
  const key = pick.key;
  if (viaAlias) {
    // Said out loud: the keys differ because the two machines reach the same project through different
    // remote hosts. Silently importing under a name that does not match the local key would leave the
    // operator unable to explain their own store.
    out(`  matched by project, not by key — the builder reaches this repo as ${pick.identity?.value}`);
  }
  out(`  found: ${key} · ${pick.chunks ?? '?'} chunk(s), built ${pick.updated ?? 'at an unknown time'}`);

  const tmp = join(tmpdir(), `ayin-corpus-${key}-${process.pid}.tgz`);
  try {
    const res = await fetch(`${base}/corpus/${encodeURIComponent(key)}.tgz?vectors=1`, { signal: AbortSignal.timeout(15 * 60_000) });
    if (!res.ok || !res.body) { out(`  download failed: HTTP ${res.status}`); return 2; }
    // PROGRESS ON THE TERMINAL. A silent multi-megabyte download over a LAN is indistinguishable from a
    // hung one, and the only move a watching operator has then is Ctrl+C on a job that was working.
    let got = 0;
    let lastAt = 0;
    const started = Date.now();
    const chunks: Uint8Array[] = [];
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      chunks.push(part);
      got += part.byteLength;
      if (Date.now() - lastAt > 1500) {
        lastAt = Date.now();
        const mb = (got / 1048576).toFixed(1);
        const rate = (got / 1048576) / Math.max(0.001, (Date.now() - started) / 1000);
        out(`  downloading… ${mb} MB at ${rate.toFixed(1)} MB/s`);
      }
    }
    writeFileSync(tmp, Buffer.concat(chunks));
    out(`  downloaded ${(got / 1048576).toFixed(1)} MB in ${Math.round((Date.now() - started) / 1000)}s`);
  } catch (e) {
    out(`  download failed — ${e instanceof Error ? e.message : String(e)}`);
    try { rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
    return 2;
  }

  const release = lockSync(openStore(repoPath).dir);
  if (!release) { out('  another session is installing it already.'); rmSync(tmp, { force: true }); return 4; }
  try {
    const code = importCorpus(repoPath, tmp, { server, key, build: buildOf(pick) });
    if (code !== 0) return code;
    const { embedModel, liveVectors } = await import('./embed.js');
    const usable = liveVectors(openStore(repoPath)).filter((v) => v.model === embedModel()).length;
    out(usable
      ? `${usable} vector(s) came with it. New builds are pulled by themselves from now on, whenever ayin runs here.`
      : `Its vectors are not from ${embedModel()}, the embedding model here: run \`ayin indulge --embed\`.`);
    return 0;
  } finally { release(); rmSync(tmp, { force: true }); }
}

/** `--sync`: pull again from the server this corpus came from, if it has a newer build. */
async function syncCorpus(repoPath: string): Promise<number> {
  const synced = readSynced(openStore(repoPath).dir);
  if (!synced) { out('This corpus did not come from a server. Pull one first: ayin indulge --import --server <host:port>'); return 2; }
  const n = await newerBuild(repoPath);
  if (!n) {
    out(isPristine(openStore(repoPath).dir)
      ? `Nothing newer on ${synced.server} (or it did not answer).`
      : `Notes were added here since the pull, so it is not replaced. To replace it: ayin indulge --import --server ${synced.server}`);
    return 0;
  }
  return importFromServer(repoPath, synced.server, synced.key);
}

function importCorpus(repoPath: string, from: string, pulled?: { server: string; key: string; build: string }): number {
  const found = unpacked(from);
  if (!found) {
    out(`Not a corpus: ${resolve(from)} (no manifest.json)`);
    out('Expected a corpus directory, or a .tgz/.tar archive of one.');
    return 2;
  }
  const src = found.dir;
  const cleanup = (): void => { if (found.temp) rmSync(found.temp, { recursive: true, force: true }); };
  const store = openStore(repoPath);
  const incoming = JSON.parse(readFileSync(join(src, 'manifest.json'), 'utf-8')) as Manifest;
  const mine = store.identity;
  const theirs = incoming.identity;

  if (theirs && theirs.value !== mine.value) {
    // SAME PROJECT, DIFFERENT HOST is not a different repo. An SSH host alias — the usual way to hold
    // two GitHub accounts on one machine — rewrites the remote locally, so a corpus built on the box
    // with the alias was refused by the box without it. The owner/repo tail is what identifies the
    // project; the host is how this machine happens to reach it.
    if (!sameProject(mine, theirs)) {
      out(`That corpus belongs to a different repo.`);
      out(`  it was built for : ${theirs.kind} ${theirs.value}`);
      out(`  this repo is     : ${mine.kind} ${mine.value}`);
      out('Importing it would fill retrieval with answers about code this tree does not have.');
      cleanup();
      return 3;
    }
    out(`note: built against a different remote host for the same project — importing anyway.`);
    out(`  built for : ${theirs.value}`);
    out(`  this repo : ${mine.value}`);
  }
  if (!theirs) out('note: that corpus predates identity tracking — cannot verify it is for this repo.');

  if (resolve(store.dir) === src) { out('That corpus is already installed here.'); cleanup(); return 0; }

  // AN EXISTING CORPUS IS MOVED ASIDE, NEVER DELETED AND NEVER LEFT IN THE WAY.
  //
  // Import is how a corpus built on the machine with the card reaches the laptop, and that happens
  // again every time the corpus grows — so "move or delete it first" was an instruction to hand-run
  // `rm -rf` on hours of paid model time, repeatedly, at the exact moment the operator is trying to
  // get on with something else. Refusing to merge is still right; refusing to proceed is not.
  //
  // The old corpus keeps its content under a timestamped name, so a bad import costs one `mv` back.
  //
  // The new one is complete BEFORE the old one moves: a session searching meanwhile, or a power cut,
  // finds one whole corpus or the other.
  mkdirSync(dirname(store.dir), { recursive: true });
  const incomingDir = `${store.dir}.incoming`;
  rmSync(incomingDir, { recursive: true, force: true });
  cpSync(src, incomingDir, { recursive: true });

  // RE-KEY to this machine's identity. The copied manifest still carries the building machine's key
  // and remote; leaving them would make every later run compare against a repo this tree is not, and
  // the next import would refuse the corpus it just installed.
  const mf = join(incomingDir, 'manifest.json');
  const m = JSON.parse(readFileSync(mf, 'utf-8')) as Manifest;
  m.identity = mine;
  m.repoKey = mine.key;
  writeFileSync(mf, `${JSON.stringify(m, null, 2)}\n`, 'utf-8');
  rmSync(join(incomingDir, 'synced.json'), { force: true });
  if (pulled) {
    writeSynced(incomingDir, { ...pulled, chunks: readdirSync(join(incomingDir, 'chunks')).length, at: new Date().toISOString() });
  }

  if (existsSync(store.dir)) {
    // A pulled copy nobody added to still exists on its server, so one spare is enough. Anything else is
    // somebody's model time and is never removed.
    const spare = pulled !== undefined && isPristine(store.dir);
    const aside = `${store.dir}.bak-${new Date().toISOString().replace(/[:.]/g, '').replace(/-/g, '').slice(0, 18)}-${spare ? 'pulled' : 'import'}`;
    renameSync(store.dir, aside);
    out(`the corpus already here was moved aside → ${aside}`);
    out('nothing was merged; restore it with mv if this import was a mistake.');
    if (spare) {
      const root = dirname(store.dir);
      const old = readdirSync(root).filter((n) => n.startsWith(`${basename(store.dir)}.bak-`) && n.endsWith('-pulled') && join(root, n) !== aside);
      for (const n of old) rmSync(join(root, n), { recursive: true, force: true });
    }
  }
  renameSync(incomingDir, store.dir);

  const after = openStore(repoPath);
  const chunks = after.chunks();
  const stale = countChanged(repoPath, chunks);
  out(`installed ${chunks.length} chunk(s) → ${after.dir}`);
  out(stale
    ? `${stale} of them describe code that has changed in this checkout — those are labelled STALE when used.`
    : 'every chunk still matches the code in this checkout.');
  cleanup();
  return 0;
}

/**
 * Which provider builds the corpus — separately from the one the agent talks to.
 *
 * A build is hours of a model reading source; a chat turn is seconds. Those are different jobs and
 * an operator legitimately wants them on different machines: the corpus on a hosted model for the
 * window and the reasoning, the interactive agent on the card in the room, at no cost per token.
 * Forcing one global choice means picking which of the two to make worse.
 *
 * Applied by setting the env var this process will read, rather than by threading a provider through
 * every call site: `indulge` IS its own process, `llm/select.ts` and `indulge/budget.ts` both consult
 * the env first, and a variable set before either is imported reaches both — including the context
 * budget, so choosing OpenAI here also widens the window without a second setting.
 */
function applyProviderOverride(explicit?: string): string | null {
  const want = (explicit || getConfigString('indulgeProvider') || '').trim().toLowerCase();
  if (!want) return null;
  process.env.AYIN_LLM_PROVIDER = want;

  // THE MODEL TOO, not only the vendor. A build is hours of paid tokens and the tier is the whole
  // cost: the same corpus on the flagship and on the cheap tier differ by an order of magnitude in
  // price, and picking the vendor while inheriting whatever model the interactive agent happens to
  // use is how a build gets billed at a rate nobody chose. Set per VENDOR, because the two providers
  // read different variables and a model name means nothing outside its vendor.
  const model = (getConfigString('indulgeModel') ?? '').trim();
  if (model) {
    if (want === 'openai') process.env.AYIN_OPENAI_MODEL = model;
    else process.env.AYIN_OLLAMA_MODEL = model;
  }
  return want;
}

/** What a build WOULD run on right now — provider and model, as `/indulge-model` reports them. */
export function indulgeBackend(): { provider: string; model: string } {
  return {
    provider: (getConfigString('indulgeProvider') ?? '').trim(),
    model: (getConfigString('indulgeModel') ?? '').trim(),
  };
}

/**
 * `--jira <EPIC>` — the epic's tickets become corpus under the `jira` domain.
 *
 * Its own pass rather than a stage inside the code build: the input is Jira, not the working tree, so
 * discovery has nothing to do and the domains the operator gave do not apply. It shares everything that
 * makes the build survivable — one lock, a run record, progress on disk AND on the terminal, cooperative
 * SIGINT — because it is the same kind of job: minutes to hours of model time, unattended.
 */
async function runJiraPass(repoPath: string, args: IndulgeArgs): Promise<number> {
  const epic = args.jiraEpic as string;
  const store = openStore(repoPath);
  const runId = `jira-${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}`;

  let stopping = false;
  const onSignal = (): void => {
    if (stopping) process.exit(130);
    stopping = true;
    out('\nstopping after the current ticket…  (again to exit now)');
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    store.beginRun({ runId, domains: [JIRA_DOMAIN], headSha: '', answerBudget: args.maxQuestions });
  } catch (err) {
    if (err instanceof StoreLockedError) { out(err.message); return 3; }
    throw err;
  }

  const session = await initSession();
  recordPrompt(`ayin indulge --jira ${epic} --repoPath ${repoPath}`);
  out(`corpus  ${store.dir}`);
  out(`epic    ${epic}`);

  const started = Date.now();
  let lastLine = 0;
  try {
    const r = await runJiraIndulge({
      store,
      epic,
      perTicket: args.perTicket,
      maxQuestions: args.maxQuestions,
      shouldStop: () => stopping,
      onStatus: (n) => out(`  ${n}`),
      // POSITION · ELAPSED · RATE · ETA, on the terminal, throttled. A ticket is several model calls, so
      // an epic is minutes at best and a silent process is indistinguishable from a hung one.
      onProgress: (done, total, current) => {
        store.setProgress({ runId, stage: 'answer', done, total, current, startedAt: new Date(started).toISOString() });
        const now = Date.now();
        if (now - lastLine < 3000 && done < total) return;
        lastLine = now;
        const elapsed = (now - started) / 1000;
        const rate = done > 0 ? done / elapsed : 0;
        const left = rate > 0 ? (total - done) / rate : 0;
        out(`  ${done}/${total} ticket(s) · ${Math.round(elapsed)}s elapsed`
          + `${rate > 0 ? ` · ${(rate * 60).toFixed(1)} tickets/min` : ''}`
          + `${left > 0 && done < total ? ` · ~${hhmm(left * 1000)} left` : ''}`);
      },
    });

    out();
    out(`${r.tickets} ticket(s) via ${r.via || 'no child query worked'} · ${r.questions} question(s) asked`
      + `${r.duplicates ? ` (${r.duplicates} already known)` : ''}`
      + ` · ${r.answered} answered · ${r.failed} unproven`
      + `${r.rejectedCitations ? ` · ${r.rejectedCitations} citation(s) rejected` : ''}`);
    if (r.capped) out(`  the epic hit the ${MAX_EPIC_CHILDREN}-child cap — some tickets were NOT read`);
    if (r.tickets === 1 && r.via) out('  the epic itself was read, but it has no children by any of the queries tried');
    if (r.stopped) out('  stopped early — re-run the same command to continue where it left off');
    out(`  vectors: run \`ayin indulge --embed\` to make these searchable`);
    recordAnswer(`indulge --jira ${epic} · ${r.tickets} ticket(s) · ${r.answered} answered · ${r.failed} unproven`);
    store.endRun(runId, r.stopped ? 'interrupted' : 'finished');
    out(`session ${session}`);
    return r.answered === 0 && r.questions > 0 ? 1 : 0;
  } catch (err) {
    store.endRun(runId, 'interrupted');
    out(`indulge --jira failed — ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    store.releaseLock();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

/**
 * `--about <topic>` / `--plan <id>` — the topic path. Plans (one model call) unless a saved plan is
 * named, then either stops (`--plan-only`), detaches a job, or runs that job in the foreground. The
 * foreground and detached paths are the SAME runner, so whatever survives one survives the other.
 */
async function runTopic(repoPath: string, args: IndulgeArgs): Promise<number> {
  const { planTopic, loadPlan, renderPlan, PLANS_DIR } = await import('./topic.js');
  const { createJob, loadJob, runJob, spawnRunner, saveJob } = await import('./jobs.js');
  let plan;
  if (args.planId) {
    plan = loadPlan(args.planId);
    if (!plan) { out(`no saved plan "${args.planId}" (or the prefix is ambiguous) in ${PLANS_DIR}`); return 2; }
  } else {
    try {
      plan = await planTopic({
        repoPath, topic: args.about ?? '', branch: args.branch, base: args.base,
        fetch: args.noFetch !== true, onStatus: (n) => out(`  ${n}`),
      });
    } catch (e) {
      out(`plan failed: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  }
  out(renderPlan(plan));
  out();
  if (args.planOnly) {
    out(`saved — start it with: ayin indulge --plan ${plan.id} --detach`);
    return 0;
  }
  const existing = loadJob(plan.id);
  const job = existing ?? createJob(plan, { maxDepth: args.maxDepth, maxFiles: args.maxFiles, embed: args.noEmbed !== true });
  if (existing && (existing.state === 'failed' || existing.state === 'stopped')) {
    existing.state = 'queued'; existing.attempts = 0; existing.nextAttemptAt = undefined; saveJob(existing);
  }
  if (args.detach) {
    const pid = spawnRunner(job);
    out(`job ${job.id} started (pid ${pid ?? '?'}) — it resumes itself after a restart`);
    out(`  progress: ayin indulge --jobs   ·   log: ${job.log}   ·   stop: ayin indulge --stop ${job.id}`);
    return 0;
  }
  return runJob(job.id);
}

export async function runIndulge(argv: string[]): Promise<number> {
  // Help first: asking for help must never be answered with "unknown flag: --help".
  if (argv.includes('--help') || argv.includes('-h')) { out(USAGE); return 0; }
  const { args, errors } = parseArgs(argv);
  if (errors.length) { out(errors.join('\n')); out(); out(USAGE); return 2; }

  const repoPath = resolve(args.repoPath);
  if (!existsSync(repoPath)) { out(`No such directory: ${repoPath}`); return 2; }

  // Before ANY provider is resolved or budget computed — both read the env first.
  const forced = applyProviderOverride(args.provider);

  if (args.job) { const { runJob } = await import('./jobs.js'); return runJob(args.job); }
  if (args.jobs || args.resume || args.stopJob) {
    const { listJobs, renderJobs, resumeIndulgeJobs, stopJob } = await import('./jobs.js');
    if (args.stopJob) { out(stopJob(args.stopJob)); return 0; }
    const resumed = resumeIndulgeJobs();
    if (resumed.length) out(`resumed ${resumed.length} job(s): ${resumed.join(', ')}`);
    else if (args.resume) out('nothing to resume');
    if (args.jobs) out(renderJobs(listJobs()));
    return 0;
  }
  if (args.about !== undefined || args.planId) return runTopic(repoPath, args);
  if (args.status) return printStatus(repoPath);
  if (args.search !== undefined) return searchCorpus(repoPath, args.search);
  if (forced) {
    const m = (getConfigString('indulgeModel') ?? '').trim();
    out(`provider: ${forced}${m ? ` · model ${m}` : ''} (this build only — the interactive agent is unchanged)`);
  }
  if (args.retryFailed) return runRetryFailed(repoPath, args);
  if (args.qa) return runQaPass(repoPath, args);
  if (args.fix) return runFixPass(repoPath, args);
  if (args.update) return runUpdatePass(repoPath, args);
  // `--server` IMPLIES an import: `ayin indulge --import --server host:port` is what the operator types,
  // and `--import` there carries no path. Checked first so a bare `--import` with no value cannot be
  // read as a directory called "--server".
  if (args.sync) return await syncCorpus(repoPath);
  if (args.server) return await importFromServer(repoPath, args.server, args.corpusKey);
  if (args.importFrom) return importCorpus(repoPath, args.importFrom);

  if (args.jiraEpic) return runJiraPass(repoPath, args);

  if (args.embedOnly) {
    const store = openStore(repoPath);
    if (!store.exists()) { out(`No corpus for ${repoPath} yet — run indulge first.`); return 2; }
    let stopping = false;
    process.on('SIGINT', () => { stopping = true; out('\nstopping after the current chunk…'); });
    const embedSession = await initSession();
    recordPrompt(`ayin indulge --embed --repoPath ${repoPath}`);
    // Progress on the TERMINAL, not only in the status file. This sat silent for minutes: the
    // progress callback wrote where `--status` reads and nowhere the operator was looking, so a
    // working process was indistinguishable from a hung one. Throttled to a line every few seconds —
    // per-chunk would scroll 847 lines past faster than anyone can read them.
    const embedStart = Date.now();
    let lastLine = 0;
    const r = await embedCorpus({
      store, onStatus: (n) => out(`  ${n}`), shouldStop: () => stopping,
      onProgress: (done, total, current) => {
        store.setProgress({
          runId: 'embed', stage: 'answer', done, total, current,
          startedAt: new Date(embedStart).toISOString(),
        });
        const nowMs = Date.now();
        if (nowMs - lastLine < 3000 && done < total) return;
        lastLine = nowMs;
        const elapsed = nowMs - embedStart;
        const rate = done > 0 ? done / (elapsed / 1000) : 0;
        const left = rate > 0 ? (total - done) / rate : 0;
        out(`  ${done}/${total} embedded · ${Math.round(elapsed / 1000)}s elapsed`
          + `${rate > 0 ? ` · ${rate.toFixed(1)}/s` : ''}`
          + `${left > 0 && done < total ? ` · ~${Math.round(left)}s left` : ''}`);
      },
    });
    out(`${r.embedded} embedded · ${r.skipped} already done · ${r.failed} failed` + (r.foreign ? ` · ${r.foreign} from another model` : ''));
    recordAnswer(`indulge --embed · ${r.embedded} embedded · ${r.skipped} already done · ${r.failed} failed · model ${r.model}`);
    out(`model: ${r.model} — vectors are only comparable to others from this same model.`);
    out(`session ${embedSession}`);
    // Any failure fails the step, so a job retries it. What did embed is kept.
    if (r.failed) out('some notes have no vector yet — run --embed again; it continues from here.');
    return r.failed ? 1 : 0;
  }

  const store = openStore(repoPath);

  if (args.flows) {
    if (!store.exists()) { out(`No corpus for ${repoPath} yet — run indulge first.`); return 2; }
    await refreshActiveModel();
    if (!canGroup()) { out('The loaded model\'s window is too small to follow a path across files.'); return 2; }
    const backup = store.snapshot('flows');
    if (!backup) { out('could not write a backup of the corpus — nothing was changed'); return 1; }
    out(`backup: ${backup}`);
    let stopping = false;
    process.on('SIGINT', () => { stopping = true; out('\nstopping after the current call — everything written so far is kept'); });
    await initSession();
    recordPrompt(`ayin indulge --flows --repoPath ${repoPath}`);
    const r = await runFlows(store, repoPath, store.files().map((f) => f.path).filter((f) => args.keepTests || !isTestFile(f)), () => stopping, args.maxQuestions);
    if (r.written) out('Vectors for the new notes: ayin indulge --embed');
    return r.failedCalls ? 1 : 0;
  }

  if (args.report) {
    if (!store.exists()) { out(`No corpus for ${repoPath} yet — run indulge first.`); return 2; }
    const r = writeReport({ store, repoPath });
    out(`${r.path}`);
    out(`${r.chunks} chunk(s) across ${r.files} file(s)${r.stale ? ` · ${r.stale} STALE` : ''}${r.failedQuestions ? ` · ${r.failedQuestions} unproven` : ''}`);
    return 0;
  }

  // ── --from-diff: the branch's own diff is the feature definition ────────────────
  //
  // A feature corpus was built by hand-writing nine domain phrases, and it still reached only 91 of
  // the 182 files the branch had touched — one of them reached by no phrase at all. `git diff` knows
  // the answer exactly and cannot hallucinate it: these are the files the work is IN. So they become
  // the seeds of a domain, and the reference walk expands from there as it would from any seed.
  //
  // It ADDS a domain rather than replacing --domains: a diff says what changed, and a phrase says
  // what it is called. Both are worth having, and only one of them survives a rebase.
  let diffSeeds: string[] = [];
  if (args.fromDiff) {
    diffSeeds = changedSourceFiles(repoPath, args.fromDiff, args.keepTests === true);
    if (!diffSeeds.length) {
      out(`--from-diff ${args.fromDiff}: no changed source files (is "${args.fromDiff}" a ref this clone has?)`);
      return 2;
    }
    out(`--from-diff ${args.fromDiff}: ${diffSeeds.length} changed source file(s) become seeds`);
  }
  if (args.domains.length === 0 && !diffSeeds.length) { out('--domains is required (comma-separated).'); out(); out(USAGE); return 2; }

  // Cooperative stop. The stages check this between records, so a signal costs at most the one
  // question in flight; a second signal is an operator who means it.
  let stopping = false;
  const onSignal = (): void => {
    if (stopping) { out('\nsecond signal — exiting now.'); process.exit(130); }
    stopping = true;
    out('\nstopping after the current step… (again to force)');
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const shouldStop = (): boolean => stopping;

  // A session record, so an overnight run on another machine leaves a readable trail. Without one
  // `session-record.ts` no-ops on a null session id and indulge is invisible: eight hours of work
  // whose only account is a manifest the operator would have to know to look for.
  const sessionId = await initSession();
  recordPrompt(`ayin indulge --domains "${args.domains.join(',')}" --repoPath ${repoPath}`);

  const runId = `run-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const headSha = '';
  try {
    store.beginRun({ runId, domains: args.domains, headSha, restart: args.restart, answerBudget: args.maxQuestions });
    if (args.restart) {
      out(store.lastSnapshot
        ? `--restart: the previous corpus was copied to ${store.lastSnapshot}`
        : '--restart: WARNING — the previous corpus could not be backed up, and has been discarded');
    }
  } catch (err) {
    if (err instanceof StoreLockedError) {
      out(String(err.message));
      out(`If that process is gone, its lock is adopted automatically once its heartbeat stops.`);
      return 3;
    }
    throw err;
  }

  const startedAt = new Date().toISOString();
  const progress = (stage: Stage, done: number, total: number, current: string): void =>
    store.setProgress({ runId, stage, done, total, current, startedAt });
  const status = (note: string): void => out(`  ${note}`);

  try {
    out(`indulge ${repoPath}`);
    out(`corpus  ${store.dir}`);
    out(`domains ${args.domains.join(', ')}`);
    out();

    // ── stage 1 ────────────────────────────────────────────────────────────────
    progress('discover', 0, args.domains.length, '');
    let matched = 0;
  // ── which directories are NOT this team's code ────────────────────────────────
  //
  // Decided ONCE, before any domain is discovered, because every later stage pays for it: the walk,
  // the reference index, and — most expensively — the questions generated and answered about files
  // the team merely consumes. A real run produced a "bingo gameplay" corpus rooted in
  // `Plugins/Zenject/Source/Main/IInstantiator.cs`, questions billed and all.
  //
  // Cheap pass first (names we already know), one model call for the remainder, cached in the corpus.
  let vendorRoots: string[] = [];
  if (!args.keepVendor) {
    const v = await detectVendorRoots({
      repoPath,
      corpusDir: store.dir,
      refresh: args.rescanVendor === true,
      classify: args.classifyVendor === true,
      onStatus: (s) => out(`  ${s}`),
    });
    vendorRoots = v.roots;
  } else {
    out('  --keep-vendor: third-party code will be indexed too');
  }

    for (const [i, spec] of args.domains.entries()) {
      // `name@path` scopes ONE domain to a subtree — different domains need different places, so a
      // single global scope would not do. The name stored on every file and chunk is the bare name;
      // the path is a discovery constraint, not part of the operator's vocabulary.
      const at = spec.lastIndexOf('@');
      const domain = at > 0 ? spec.slice(0, at).trim() : spec;
      const scope = at > 0 ? spec.slice(at + 1).trim() : (args.scope ?? '');
      if (scope) out(`  scoped to ${scope}`);
      if (shouldStop()) break;
      out(`[discover] ${domain}`);
      const r = await discoverDomain({
        store, repoPath, domain, maxDepth: args.maxDepth, maxFiles: args.maxFiles, onStatus: status,
        vendorRoots, scope, countOnly: args.dryRun, keepTests: args.keepTests === true,
      });
      matched += r.added;
      progress('discover', i + 1, args.domains.length, domain);
      recordTool('indulge:discover', domain, JSON.stringify({
        seeds: r.seeds, added: r.added, hallucinated: r.hallucinated.length, truncated: r.truncated, indexed: r.indexed,
      }));
      if (r.seeds === 0) out(`  "${domain}" matched nothing in this repo — no files written.`);
      else out(`  ${r.added} file(s)${r.truncated ? ' (capped — the walk stopped early)' : ''}` +
        `${r.hallucinated.length ? ` · ${r.hallucinated.length} named path(s) did not exist and were dropped` : ''}`);
    }

    // The diff domain runs LAST so its files arrive at depth 0 even where a named domain already
    // reached them at depth 1. A changed file is the feature, not its neighbourhood, and the
    // question budget is smaller at depth — a seed that arrived as somebody else's neighbour would
    // be asked two questions about the thing the branch is actually about.
    if (diffSeeds.length && !shouldStop()) {
      out(`[discover] ${DIFF_DOMAIN}`);
      const r = await discoverDomain({
        store, repoPath, domain: DIFF_DOMAIN, maxDepth: args.maxDepth, maxFiles: args.maxFiles,
        onStatus: status, vendorRoots, seedsOverride: diffSeeds, countOnly: args.dryRun,
        keepTests: args.keepTests === true,
      });
      matched += r.added;
      recordTool('indulge:discover', DIFF_DOMAIN, JSON.stringify({ seeds: r.seeds, added: r.added }));
      out(`  ${r.added} file(s)${r.truncated ? ' (capped — the walk stopped early)' : ''}`);
    }

    if (matched === 0) {
      out();
      out('Nothing matched. No questions, no chunks — a corpus is not invented to have one.');
      store.endRun(runId, 'finished');
      return 0;
    }

    if (args.dryRun) {
      // THIS RUN's files, not the store's. Reporting `store.files().length` counted every file every
      // previous run had discovered, so a rehearsal of three small domains on top of an existing
      // corpus estimated 18,000 questions for work that was actually a hundred files.
      const files = matched;
      out();
      out(`dry run: ${files} file(s) discovered. A full run would ask roughly ${files * 5 * 2}–${files * 5 * 5} question(s).`);
      out('Nothing was spent, and nothing was written to the corpus.');
      store.endRun(runId, 'finished');
      return 0;
    }

    // ── stages 2 + 3, INTERLEAVED ──────────────────────────────────────────────
    //
    // These used to be two barriers: generate every question for every file, THEN answer. Measured
    // on a real run — 1139 files, 5802 generation calls — that meant TEN HOURS holding the GPU with
    // ZERO chunks written, because not one answer had been reached. Stopping produced nothing usable
    // and `--max-questions` bounded only the tail, so the cap did not shorten the run at all.
    //
    // Resumability was never the problem: every question was on disk. INCREMENTAL VALUE was. A run
    // that cannot be stopped for a usable half is a run that has to be babysat to the end.
    //
    // So: files in DEPTH ORDER (seeds first — that ordering is why a capped run describes the thing
    // asked about rather than its neighbours), a batch at a time, generate then answer then move on.
    // Chunks land from the first batch, an interrupted run leaves a corpus that already retrieves,
    // and the answer budget stops the whole loop instead of only its last stage.
    const BATCH = 12;
    const runStart = Date.now();

    /** `4h 12m` / `38m` / `45s` — the shortest form that is still unambiguous. */
    const dur = (ms: number): string => {
      const sec = Math.max(0, Math.round(ms / 1000));
      if (sec < 90) return `${sec}s`;
      const min = Math.round(sec / 60);
      return min < 90 ? `${min}m` : `${Math.floor(min / 60)}h ${min % 60}m`;
    };
    const depthByPath = new Map<string, number>();
    for (const f of store.files()) {
      const prev = depthByPath.get(f.path);
      if (prev === undefined || f.depth < prev) depthByPath.set(f.path, f.depth);
    }
    const ordered = [...depthByPath.keys()].sort((a, b) =>
      (depthByPath.get(a) ?? 99) - (depthByPath.get(b) ?? 99) || a.localeCompare(b));

    const finish = (made: string): number => {
      // ── the deliverable ────────────────────────────────────────────────────────
      // Close the run BEFORE writing the report: `endRun` stamps the run's totals from disk, and the
      // report renders the manifest. Writing it first published a run row reading `running · 0 chunks`
      // in a document whose whole job is to be an accurate account of the night.
      progress('report', 0, 1, 'writing');
      store.endRun(runId, stopping ? 'interrupted' : 'finished');
      const r = writeReport({ store, repoPath });
      const totals = store.totals();
      out();
      out(`report  ${r.path}`);
      out(`corpus  ${totals.chunks} chunk(s) · ${totals.answered} answered · ${totals.failed} unproven · ${totals.pending} still pending`);
      if (stopping) out('Stopped early — re-run to continue where this left off.');
      // The one line worth finding later: what this night actually produced.
      recordAnswer(`indulge ${stopping ? 'INTERRUPTED' : 'finished'} · domains ${args.domains.join(',')}`
        + ` · ${made} · ${totals.chunks} chunk(s) · ${totals.answered} answered · ${totals.failed} unproven`
        + ` · ${totals.pending} pending · report ${r.path}`);
      out(`session ${sessionId} — the run is logged in ~/.ayin-cli/sessions/${sessionId}.jsonl`);
      return 0;
    };

    // ── related files together, when the model has room for them ─────────────────
    await refreshActiveModel();
    if (!args.perFile && !args.deep && canGroup()) {
      // The files of THIS run's domains. The store also holds every earlier domain's, and those runs are done.
      const names = new Set([...args.domains.map((d) => (d.lastIndexOf('@') > 0 ? d.slice(0, d.lastIndexOf('@')).trim() : d)), ...(diffSeeds.length ? [DIFF_DOMAIN] : [])]);
      const mine = [...new Set(store.files().filter((f) => names.has(f.domain)).map((f) => f.path))];
      out();
      out(`[notes]  ${mine.length} file(s), related ones together`);
      if (args.categories?.length) out('  --categories is for --per-file; these notes are not split by angle');
      const n = await writeNotes({
        store, repoPath, files: mine, limit: args.maxQuestions, onStatus: status, shouldStop,
        onProgress: (done, total, current) => {
          progress('answer', done, total, current);
          const elapsed = Date.now() - runStart;
          if (done > 0 && done < total) out(`  ${dur(elapsed)} elapsed · ~${dur((elapsed / done) * (total - done))} left`);
        },
      });
      recordTool('indulge:notes', `limit=${args.maxQuestions ?? 'none'}`, JSON.stringify(n));
      out();
      out(`  ${n.written} note(s) from ${n.calls} call(s) · ${n.unproven} without proof (not stored)`
        + `${n.skipped ? ` · ${n.skipped} already done` : ''}${n.failedCalls ? ` · ${n.failedCalls} call(s) FAILED — run again to retry them` : ''}`);
      let paths = 0;
      if (!shouldStop() && args.maxQuestions === undefined) {
        paths = (await runFlows(store, repoPath, mine, shouldStop)).written;
      }
      return finish(`${n.written} note(s) · ${paths} path(s)`);
    }

    out();
    out(`[questions + answers]  ${ordered.length} file(s), ${BATCH} at a time, seeds first`);
    const q = { generated: 0, duplicates: 0, skipped: 0, calls: 0, targets: 0, files: 0, stopped: false };
    const a = { attempted: 0, answered: 0, failed: 0, skipped: 0, rejectedCitations: 0, stopped: false };
    let budget = args.maxQuestions ?? Infinity;

    for (let i = 0; i < ordered.length && budget > 0 && !shouldStop(); i += BATCH) {
      const batch = ordered.slice(i, i + BATCH);
      const qr = await generateQuestions({
        store, repoPath, categories: args.categories, only: batch, onStatus: status, shouldStop,
        // File position, NOT the inner step: `--status` renders done/total as files and derives its
        // ETA from them, so mixing units there reported nonsense like 405/351.
        onProgress: (_done, _total, current) => progress('questions', i, ordered.length, current),
      });
      q.generated += qr.generated; q.duplicates += qr.duplicates; q.skipped += qr.skipped;
      q.calls += qr.calls; q.targets += qr.targets; q.files += qr.files;
      if (qr.stopped) { q.stopped = true; break; }

      const ar = await answerQuestions({
        store, repoPath, only: batch, limit: Number.isFinite(budget) ? budget : undefined,
        deep: args.deep, onStatus: status, shouldStop,
        onProgress: (done, total, current) => progress('answer', i, ordered.length, `${current} · ${done}/${total} in batch`),
      });
      a.attempted += ar.attempted; a.answered += ar.answered; a.failed += ar.failed;
      a.skipped += ar.skipped; a.rejectedCitations += ar.rejectedCitations;
      budget -= ar.answered + ar.failed;
      if (ar.stopped) { a.stopped = true; break; }

      // One line per batch, so a long run is legible while it runs rather than only at the end.
      // ETA against whichever limit BINDS FIRST — the answer budget or the file list. Reporting only
      // one of them is how a run that was about to stop at file 35 of 351 looked like it had hours
      // to go, and a progress line nobody can act on is the same as no progress line.
      const filesDone = Math.min(i + BATCH, ordered.length);
      const elapsed = Date.now() - runStart;
      const perAnswer = a.answered > 0 ? elapsed / a.answered : 0;
      const perFile = filesDone > 0 ? elapsed / filesDone : 0;
      const byBudget = Number.isFinite(budget) && perAnswer > 0 ? budget * perAnswer : Infinity;
      const byFiles = perFile > 0 ? (ordered.length - filesDone) * perFile : Infinity;
      const eta = Math.min(byBudget, byFiles);
      const bound = byBudget <= byFiles ? 'budget' : 'files';

      out(`  [${filesDone}/${ordered.length}] depth ${depthByPath.get(batch[0]) ?? '?'}`
        + ` · +${qr.generated} question(s) · +${ar.answered} answered`
        + `${ar.failed ? ` · ${ar.failed} unproven` : ''}`
        + `${Number.isFinite(budget) ? ` · ${Math.max(0, budget)} budget left` : ''}`
        + ` · ${dur(elapsed)} elapsed`
        + `${Number.isFinite(eta) ? ` · ~${dur(eta)} left (${bound})` : ''}`
        + `${a.answered > 0 ? ` · ${(a.answered / (elapsed / 60000)).toFixed(1)}/min` : ''}`);
    }

    recordTool('indulge:questions', args.categories?.join(',') ?? 'all', JSON.stringify(q));
    recordTool('indulge:answer', `limit=${args.maxQuestions ?? 'none'}`, JSON.stringify(a));
    out();
    out(`  ${q.generated} new question(s)`
      + `${q.duplicates ? `, ${q.duplicates} already known` : ''}${q.skipped ? `, ${q.skipped} skipped (already generated)` : ''}`);
    out(`  ${a.answered} answered · ${a.failed} unproven (not stored) · ${a.rejectedCitations} citation(s) rejected`);

    return finish(`${a.answered} answered`);
  } catch (err) {
    // The run stays `running` in the manifest only until the next run adopts it, which is what makes
    // a crash indistinguishable from a kill: both resume.
    store.endRun(runId, 'interrupted');
    const msg = err instanceof Error ? err.message : String(err);
    recordAnswer(`indulge FAILED: ${msg}`);
    out(`indulge failed: ${msg}`);
    return 1;
  }
}
