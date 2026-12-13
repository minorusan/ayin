import { existsSync, mkdirSync, readdirSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseTool } from '../base.js';
import { resolveAgainstCwd } from '../lib.js';
import { toolLlm, toolLog } from '../runtime.js';
import { detectProject } from '../../executors/detect.js';
import { planExecutorFor } from '../../executors/registry.js';
import { commitToolchainOutput, repoState, samePath } from '../../executors/plan/git.js';
import { runFlutterCodegen } from '../../executors/plan/flutter/index.js';
import type { ProjectContext, ProjectType } from '../../executors/types.js';

/**
 * `scaffold` — turn an empty directory into a project. ~35 milliseconds, and one model call at most.
 *
 * WHY IT IS A TOOL. Scaffolding was a hook inside plan mode, so the only door to it was a planning
 * pass. Measured on a real "set up an empty typescript web ui project": the scaffold itself took
 * **35ms** and the turn took **8m51s** — 30s of triage, 121s writing a plan whose single phase was
 * "verify the project", 239s of a subagent running `npm install`/`tsc`/`npm test` through model
 * round-trips, and 106s of QA. Six minutes of a model confirming what is deterministic by
 * construction.
 *
 * EXACTLY ONE THING HERE IS AGENTIC, AND IT IS THE ONLY THING THAT COULD BE: deciding which KIND of
 * project the request describes. Everything after that is a file table
 * (`executors/plan/greenfield/files.ts`) — a manifest, a layout, an entry point that runs, a test that
 * passes, a .gitignore, a README, the `.naamah/` design directory, `git init` and a first commit —
 * written identically every time, with no model anywhere near it.
 *
 * And even the type is asked of a model only as a LAST resort: an explicit `type` wins, then the
 * detector's regexes over the request and the directory, and only a genuine `unknown` costs one short
 * call. A tool that always spent a model call to answer a question a regex already answered would be
 * the same mistake one level down.
 *
 * IT NEVER SCAFFOLDS OVER SOMEBODY'S WORK. The refusal is explicit rather than left to the
 * write-if-missing guards underneath, because "I created a project" about a directory that already
 * held one is a lie the caller acts on.
 */
class Scaffold extends BaseTool {
  readonly name = 'scaffold';
  readonly icon = '🏗️';
  // The live text is prompts/tools/scaffold.txt (applyDescriptionOverrides); this is the fallback.
  readonly description =
    'Create a NEW python, node, unity or flutter app — use this, never `flutter create`, `npm init` or a '
    + 'hand-written manifest, when the user asks to start, scaffold or set up one of those. Anything else '
    + '(firmware, Arduino/ESP32 sketches, documents, scripts in other languages) is written directly, not '
    + 'scaffolded. Deterministic, no '
    + 'model writes any of it; it ends with `git init` and a first commit. What each `type` gets: '
    + 'flutter — auto_route (Home → Settings → Logs), a logger whose sessions are searchable, '
    + 'shareable log files, every colour/font/size in lib/constants/app_constants.dart, a theme '
    + 'built from it, tests, all platform folders, routes already generated, and AYIN.md with the '
    + 'project\'s working rules. node — TypeScript, an entry point that runs, a test. python — '
    + 'package, entry point, unittest. unity — the project layout. Omit `type` and it is worked out '
    + 'from `about`. Needs an EMPTY or not-yet-existing `dir` (it is created); a directory that '
    + 'already holds a project is refused with a free subdirectory to use instead. Build the '
    + 'requested features ON TOP of what it creates.';

  readonly parameters = [
    { name: 'dir', type: 'string', description: 'The directory to make into a project. Defaults to the current one.', required: false },
    { name: 'type', type: 'string', description: 'python | node | unity | flutter. Omit to work it out.', required: false },
    { name: 'about', type: 'string', description: 'What the project is for, in the requester\'s own words. Used to decide the type when `type` is omitted.', required: false },
  ];

  /** `prompts/scaffold/` beside the build — the one prompt this tool has, for the one model call. */
  readonly promptsSourceDir = fileURLToPath(new URL('../../../prompts/scaffold', import.meta.url));

  async execute(params: Record<string, string>, ctx?: { onStatus(note: string): void }): Promise<string> {
    const trace = this.traceCall();
    trace.addEval({ key: 'refused', value: 0, condition: 'more', label: 'scaffold refused' });
    trace.addEval({ key: 'toolchainFailed', value: 0, condition: 'more', label: 'flutter codegen failed or missing' });
    const deny = (reason: string, msg: string): string => { trace.resource('refused', 1); trace.set('reason', reason); return msg; };
    const dir = params.dir ? resolveAgainstCwd(String(params.dir)) : process.cwd();
    // A NEW project directory is created — that is what the refusal below tells the caller to ask for.
    // Only one level: a missing PARENT is far more likely a mistyped path than a wish for a tree.
    const fresh = !existsSync(dir);
    if (fresh && !existsSync(dirname(dir))) {
      return deny('parentMissing', `Error: ${dirname(dir)} does not exist. Pass a directory whose parent exists.`);
    }

    const about = String(params.about ?? '').trim();
    const asked = String(params.type ?? '').trim().toLowerCase();
    if (asked && !KNOWN.includes(asked as ProjectType)) {
      return deny('unknownType', `Error: type "${asked}" is not one of ${KNOWN.join(', ')}. Omit it to have it worked out.`);
    }
    /**
     * FIRMWARE IS NOT ONE OF THE FOUR, WHATEVER `type` SAYS. Measured: "make an ESP32 humidity gadget
     * here" was scaffolded with `type: node` — package.json, node_modules, a TypeScript entry point and a
     * git repo around an Arduino sketch — and the agent's next move was `rm -rf` of the folder to undo it.
     * An explicit type normally wins because the caller knows best; here the caller picked the nearest
     * entry on a list that has no right answer, so the request is checked first.
     */
    // Only when nothing in the request names an app platform: "a flutter app that talks to an ESP32" is a
    // flutter project, and refusing it would be the opposite mistake.
    const embedded = APP_PLATFORM.test(about) ? null : EMBEDDED.exec(about);
    if (embedded) {
      return deny('notApp', `Refused: "${embedded[0]}" is microcontroller firmware, not a ${KNOWN.join(' / ')} app — `
        + 'there is no template for it. Write the sketch and its notes directly (e.g. a <name>/<name>.ino folder for '
        + 'arduino-cli); do not scaffold.');
    }
    // Created before detection (which reads the directory); a refusal below removes it again, so a
    // refused call leaves no empty folder behind.
    if (fresh) mkdirSync(dir);
    const refuse = (msg: string): string => {
      deny('refused', '');
      if (fresh && isEmptyDir(dir)) { try { rmdirSync(dir); } catch { /* left empty; harmless */ } }
      return msg;
    };

    // Detection reads the directory AND the request, which is what makes it work on the one turn that
    // creates the project — there is nothing on disk to read yet.
    const detected = detectProject(dir, about);
    let type: ProjectType = asked ? (asked as ProjectType) : detected.type;
    let how = asked ? 'you said so' : detected.evidence;

    // THE ONE MODEL CALL, and only when nothing cheaper answered.
    if (!asked && !KNOWN.includes(type)) {
      if (!about) {
        return refuse('Refused: nothing says what kind of project this should be. Pass `type` (python, node, '
          + 'unity, flutter) or `about` describing what it is for. Guessing would produce the wrong '
          + 'project, silently.');
      }
      ctx?.onStatus('deciding the project type');
      const classify = this.trace('classify');
      let answer: string;
      try {
        answer = (await toolLlm().ask([{ role: 'user', content: this.prompt('classify', { REQUEST: about.slice(0, 2000) }) }]))
          .trim().toLowerCase();
      } finally {
        classify.release();
      }
      const picked = KNOWN.find((k) => answer.includes(k));
      if (!picked) {
        return refuse(`Refused: "${about}" does not describe a python, node, unity or flutter project (the `
          + `classifier answered "${answer.slice(0, 60)}"). Pass \`type\` explicitly if it is one of those.`);
      }
      type = picked;
      how = 'worked out from what you asked for';
    }

    // `root` IS `dir`. Detection resolves its root through `git rev-parse --show-toplevel`, so a `dir`
    // inside a checkout came back as the checkout's root — while `greenfield` below asks about `dir`.
    // An empty `app/` licensed the scaffold and the executor then wrote across the enclosing repo. The
    // directory that was checked for emptiness and the directory written to must be the same one.
    const project: ProjectContext = {
      ...detected,
      root: dir,
      targetDir: '',
      type,
      evidence: how,
      // Detection's verdict is about ITS root; it only speaks for `dir` when they are the same folder.
      greenfield: (samePath(detected.root, dir) && detected.greenfield) || isEmptyDir(dir),
    };

    if (!project.greenfield) {
      // Refusing is right; refusing with NO WAY FORWARD left the agent to improvise one — plan steps that
      // hand-write a manifest, the exact thing this tool exists to prevent. A fresh subdirectory is the
      // reasonable alternative, so it is named concretely and the caller only has to ask the user.
      const sub = freeSubdir(dir, type);
      deny('notEmpty', '');
      return `Refused: ${dir} already holds a project. Scaffolding is for an empty directory — anything `
        + 'else would be writing into somebody\'s work. Nothing was created.\n\n'
        + `Suggest to the user: create the app in a new subdirectory instead, e.g. ${sub} — call scaffold `
        + `again with dir="${sub}"${asked ? '' : ` and type="${type}"`} (the directory is created). If the `
        + 'user named the app, use that name for the subdirectory. Ask before doing it.';
    }

    ctx?.onStatus(`scaffolding a ${type} project in ${dir}`);
    const started = Date.now();
    // Flutter's route classes come out of a generator. Plan mode runs it in the background; a TOOL
    // waits for it, because the agent's very next call is `flutter analyze`, and a project whose
    // routes are not generated yet fails that with an undefined name the agent then "fixes" by hand.
    const flutterType = type === 'flutter';
    const made = planExecutorFor(project).scaffold(project, { deferToolchain: flutterType });
    let toolchain = '';
    if (flutterType && made.length) {
      ctx?.onStatus('flutter pub get + generating routes (a minute or two on a cold cache)');
      const codegen = this.trace('flutterCodegen');
      let outcome: Awaited<ReturnType<typeof runFlutterCodegen>>;
      try {
        outcome = await runFlutterCodegen(dir);
      } finally {
        codegen.release();
      }
      trace.resource('toolchainFailed', outcome === null || !outcome.ok ? 1 : 0);
      toolchain = outcome === null
        ? 'No Flutter SDK on PATH: platform folders and generated routes are MISSING. Install Flutter, then run '
          + '`flutter create --platforms=android,ios,web,windows,macos,linux .`, `flutter pub get` and '
          + '`dart run build_runner build` in the project.'
        : outcome.ok
          ? 'Dependencies fetched and routes generated (lib/router/app_router.gr.dart) — it compiles as is'
            + (commitToolchainOutput(dir, 'pubspec.lock and generated routes') ? ', and both are committed.' : '.')
          : `\`${outcome.step}\` FAILED: ${outcome.error}\nFix that and run \`flutter pub get\` then `
            + '`dart run build_runner build` before anything else — the routes do not exist until it succeeds.';
    }
    const ms = Date.now() - started;
    trace.set('type', type);
    trace.resource('paths', made.length);

    if (!made.length) return `Nothing to do: ${dir} already has everything a ${type} scaffold would create.`;

    const repo = repoState(dir);
    const committed = repo.own && repo.commits > 0 ? `, committed ${repo.head}` : '';
    const rel = made.map((p) => (p.startsWith(dir) ? p.slice(dir.length + 1) || '.' : p));
    ctx?.onStatus(`${made.length} path(s) in ${ms}ms${committed}`);
    toolLog().info('scaffold_tool', { dir, type, files: String(made.length), ms: String(ms), how });

    return [
      `Created a ${type} project in ${dir} — ${made.length} path(s) in ${ms}ms${committed}. Type: ${how}.`,
      '',
      rel.map((p) => `  ${p}`).join('\n'),
      '',
      ...(toolchain ? [toolchain, ''] : []),
      NEXT[type] ?? 'The project is ready.',
      '',
      'None of this was written by a model, and it is identical every time. Do NOT re-create these '
      + 'files, and do not plan steps that produce them — they exist, and they already work. Build on '
      + 'top of them.',
    ].join('\n');
  }
}

const KNOWN: ProjectType[] = ['python', 'node', 'unity', 'flutter'];
/** Words that only describe microcontroller firmware — the class of project no template here fits. */
const APP_PLATFORM = /\b(flutter|unity|python|node(\.?js)?|typescript|android|ios|mobile app|web ?app|website|server|backend)\b/i;
const EMBEDDED = /\b(arduino|esp32|esp8266|esp-idf|platformio|micropython|circuitpython|raspberry pi pico|rp2040|stm32|attiny|atmega|\.ino)\b/i;

/** What comes next, per type — stated so neither the agent nor the operator has to re-derive it. */
const NEXT: Partial<Record<ProjectType, string>> = {
  node: 'Verify it with: npm install && npm test && npm run build. `npm run dev` serves the page on :3000.',
  python: 'Verify it with: python -m unittest discover -s tests — it passes with nothing installed.',
  unity: 'Open the folder in Unity Hub. Point ProjectSettings/ProjectVersion.txt at the editor you have first.',
  // The background pass is stated because a route class that is not there YET reads as a broken
  // scaffold rather than as an unfinished generator run.
  flutter: 'Read AYIN.md before changing it: small stateful widgets, AppLogger for debugging, the one way to add '
    + 'a route (and re-run `dart run build_runner build` after adding one). Verify with: flutter analyze && flutter test.',
};

/**
 * A subdirectory of `dir` that does not exist yet, spelled the way the type spells names: a Dart
 * package must be snake_case (pub refuses anything else); the others take kebab-case.
 */
function freeSubdir(dir: string, type: ProjectType): string {
  const sep = type === 'flutter' ? '_' : '-';
  const base = `new${sep}app`;
  for (let i = 1; ; i++) {
    const candidate = join(dir, i === 1 ? base : `${base}${sep}${i}`);
    if (!existsSync(candidate)) return candidate;
  }
}

/** Nothing but a repository, if that. Mirrors `executors/plan/git.ts#isEmptyProjectDir`. */
function isEmptyDir(dir: string): boolean {
  try {
    return readdirSync(dir).filter((e) => e !== '.git').length === 0;
  } catch {
    return false;
  }
}

export const tool = new Scaffold();
