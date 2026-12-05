/**
 * Greenfield plan executor — plan mode for an EMPTY directory that is about to become a project.
 *
 * WHY IT IS SEPARATE FROM `base`. The base executor's survey is the generic Node/web one, and pointed
 * at an empty directory it does not go quiet, it lies with confidence: "no HTTP server or dev server
 * present", "no bundler and no existing HTML", "NO logging facility found — the plan must add one".
 * A planner reading that about `mkdir newthing && cd newthing` writes steps for a project that does
 * not exist yet, while the one thing it actually has to decide — the layout — is never stated. And the
 * base deliverable list is a single README, so the validator in `plan/plan.ts` will happily accept a
 * plan for a new Python project that never mentions `pyproject.toml`.
 *
 * THREE BRANCHES, ONE PER TYPE, because "the folder structure of a typical project" is exactly what
 * differs: `src/<pkg>/__init__.py` and a venv, `src/index.ts` and a tsconfig, `Assets/Scripts` and a
 * package manifest. Each branch names its layout, its manifest, its test convention and how work in it
 * is watched running. The layouts live in `prompts/greenfield/*.txt` — they are content an operator
 * will want to bend to a house style, which is precisely what a prompt file is for.
 *
 * IT DELEGATES WHOLESALE WHEN THE PROJECT ALREADY EXISTS. The registry selects on project TYPE and has
 * no way to say "only when greenfield" — priority is the only lever — so this executor is chosen for
 * every `python` / `node` / `unity` project and hands all five methods straight back to `base` unless
 * `ctx.greenfield` is true. That keeps established projects on exactly the behaviour they had, and
 * keeps the selection rule in `registry.ts` the readable one-liner it is.
 *
 * IT CREATES THE DIRECTORY WHEN THE REQUEST NAMED ONE. People set a project up from one level above
 * it — *"build a Python website in testwebsite-2"*, typed in a folder holding ten other projects — so
 * `ctx.targetDir` carries that folder and everything here is written into it. The deliverable patterns
 * are PREFIXED rather than resolved against it, because every path a plan states is relative to where
 * the agent actually is, and the agent is still standing one level up.
 *
 * `scaffold()` INITIALISES THE GIT REPO. A project's first commit should be able to contain its first
 * file, and after "create a Python CLI" nobody remembers to run `git init` until something is already
 * lost. `projectRoot()` answers `git rev-parse --show-toplevel`, so asking it about the directory we
 * are about to use is what refuses to nest a repository inside one that already exists — whether that
 * directory is the repo root itself or a new folder made inside it.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { log } from '../../../log.js';
import { prompts, packagePath } from '../../../prompts-service.js';
import { projectRoot } from '../../../qa/probes.js';
import type { Deliverable, ExecutorConfig, PlanExecutor, ProjectContext, ProjectType, ScaffoldOpts } from '../../types.js';
import { basePlanExecutor, ensureReadme } from '../base/index.js';
import { branchFiles, writeBranchFiles } from './files.js';
import { commitScaffold, ensureGitRepo } from '../git.js';

/** Exported for `plan/flutter`, whose bootstrapped-project grounding lives in the same namespace. */
export const greenfieldPrompts = prompts.register('greenfield', packagePath('prompts', 'greenfield')).bundle;

/**
 * `node` IS DELIBERATELY ABSENT, and `config.json` says the same thing.
 *
 * `plan/node` was written for this identical complaint on the other machine and goes further for
 * TypeScript: it writes the package.json, the tsconfig and an entry point that actually starts,
 * deterministically, where this executor's scaffold stops at mkdir + `git init` + README. Selection
 * is "highest priority, ties broken by id", so leaving both claiming `node` at priority 100 would
 * have let an alphabetical accident decide which one bootstraps a project. One owner per type.
 *
 * The `typescript` branch below is KEPT: its layout and observability facts are still the right
 * answer if node ever comes back here, and deleting a prompt-backed branch to express a routing
 * decision would put the two in different places.
 *
 * `flutter` IS ABSENT FOR THE SAME REASON. `plan/flutter` owns it and delegates every surface here,
 * adding the half this executor cannot do for a toolchain it does not own: the platform folders
 * `flutter create` generates, and the `pub get` + build_runner pass that writes the routes. auto_route
 * puts every route class in a GENERATED file, so a Flutter app that has never run the generator does
 * not compile — a bootstrap that stops at the file table would hand over a project that cannot build.
 */
const config: ExecutorConfig = {
  id: 'greenfield', kind: 'plan', projectTypes: ['python', 'unity'], priority: 100,
  description: 'Empty-project planning — the target folder structure, manifest and test convention for a new Python or Unity project, plus git init.',
};

/** Which set of layout facts this project gets. `node` means TypeScript — the layout says so. */
type Branch = 'python' | 'typescript' | 'unity' | 'flutter';

const BRANCH_OF: Partial<Record<ProjectType, Branch>> = {
  python: 'python',
  node: 'typescript',
  unity: 'unity',
  flutter: 'flutter',
};

interface BranchFacts {
  label: string;
  /** One line naming the commands the plan is allowed to assume. */
  toolchain: string;
  layoutPrompt: string;
  observabilityPrompt: string;
  /** What must exist on disk beyond the README the base executor already demands. */
  deliverables: Deliverable[];
}

const FACTS: Record<Branch, BranchFacts> = {
  python: {
    label: 'Python',
    toolchain: 'python3 · python -m venv · pip install -e . · pytest',
    layoutPrompt: 'layoutPython',
    observabilityPrompt: 'observabilityPython',
    deliverables: [
      {
        label: 'the package manifest',
        patterns: ['pyproject.toml'],
        why: 'PEP 621 metadata, dependencies and the entry point — without it the package cannot be installed and `python -m` finds nothing',
        required: true,
      },
      {
        label: 'the package',
        patterns: ['src/*/__init__.py'],
        why: 'the importable package under a src layout, so tests exercise the installed package rather than the working directory',
        required: true,
      },
      {
        label: 'the test',
        patterns: ['tests/test_*.py'],
        why: 'one pytest that imports the package and asserts real behaviour — a project with no test has nothing that proves it still works tomorrow',
        required: true,
      },
      {
        label: 'the ignore file',
        patterns: ['.gitignore'],
        why: '`__pycache__/`, `.venv/`, `dist/`, `*.egg-info/` — the repository is initialised empty, and the first commit is where build output gets in',
        required: true,
      },
    ],
  },

  typescript: {
    label: 'TypeScript',
    toolchain: 'node · npm · npx tsc (typescript as a devDependency, never global) · node --test',
    layoutPrompt: 'layoutTypescript',
    observabilityPrompt: 'observabilityTypescript',
    deliverables: [
      {
        label: 'the package manifest',
        patterns: ['package.json'],
        why: '`"type": "module"`, the entry point and the build / test / start scripts — the file every other tool reads first',
        required: true,
      },
      {
        label: 'the compiler configuration',
        patterns: ['tsconfig.json'],
        why: 'strict mode, rootDir `src`, outDir `dist` — without it `tsc` guesses, and it guesses differently from the plan',
        required: true,
      },
      {
        label: 'the entry point',
        patterns: ['src/index.ts'],
        why: 'the module `package.json` points at — a project whose entry point is missing compiles to nothing runnable',
        required: true,
      },
      {
        label: 'the test',
        patterns: ['test/*.test.ts'],
        why: 'one `node --test` case using node:test and node:assert — no test framework to choose, and something that proves the build still works',
        required: true,
      },
      {
        label: 'the ignore file',
        patterns: ['.gitignore'],
        why: '`node_modules/`, `dist/`, `*.tsbuildinfo` — the repository is initialised empty, and the first commit is where build output gets in',
        required: true,
      },
    ],
  },

  flutter: {
    label: 'Flutter',
    toolchain: 'flutter · dart · flutter pub get · dart run build_runner build · flutter analyze · flutter test · flutter run -d <device>',
    layoutPrompt: 'layoutFlutter',
    observabilityPrompt: 'observabilityFlutter',
    deliverables: [
      {
        label: 'the package manifest',
        patterns: ['pubspec.yaml'],
        why: 'the app name, the SDK constraint and the dependency set — `flutter pub get` reads nothing else, and no Dart file resolves an import without it',
        required: true,
      },
      {
        label: 'the entry point',
        patterns: ['lib/main.dart'],
        why: '`flutter run` and `flutter build` look for lib/main.dart by name — a Flutter app whose entry point is anywhere else does not start',
        required: true,
      },
      {
        label: 'the router',
        patterns: ['lib/router/app_router.dart'],
        why: 'the one AutoRoute list. A screen is reachable only by having a line in it, and this file is what re-exports the generated route classes the rest of the app navigates with',
        required: true,
      },
      {
        label: 'the views',
        patterns: ['lib/views/*.dart'],
        why: 'one screen per file, one class per file, each annotated @RoutePage() — the annotation is what makes a route class exist at all',
        required: true,
      },
      {
        label: 'the widgets',
        patterns: ['lib/widgets/*.dart'],
        why: 'one widget per file in its own class, with no routing inside — the split that keeps a view composable and a widget testable',
        required: true,
      },
      {
        label: 'the widget test',
        patterns: ['test/*_test.dart'],
        why: 'one flutter_test that pumps the real app and drives the router — the only check that a route is actually reachable',
        required: true,
      },
      {
        label: 'the lint configuration',
        patterns: ['analysis_options.yaml'],
        why: '`flutter analyze` reads it; without it the analyzer runs with no lint set and the project has no definition of clean',
        required: true,
      },
      {
        label: 'the ignore file',
        patterns: ['.gitignore'],
        why: '`.dart_tool/`, `/build/`, `.idea/`, `*.iml` — the repository is initialised empty, and the first commit is where build output gets in',
        required: true,
      },
    ],
  },

  unity: {
    label: 'Unity',
    toolchain: 'the Unity Editor (Unity Hub) · .NET / C# — the editor generates Library/, the .csproj files and every .meta on first open',
    layoutPrompt: 'layoutUnity',
    observabilityPrompt: 'observabilityUnity',
    deliverables: [
      {
        label: 'the first script',
        patterns: ['Assets/Scripts/*.cs'],
        why: 'C# under `Assets/Scripts`, one MonoBehaviour per file with the filename matching the class name — Unity refuses to attach a component whose class it cannot find by filename',
        required: true,
      },
      {
        label: 'the package manifest',
        patterns: ['Packages/manifest.json'],
        why: 'the registry packages the project depends on — Unity rebuilds the package set from this file, and a project without one is not a project the editor will open the same way twice',
        required: true,
      },
      {
        label: 'the editor version',
        patterns: ['ProjectSettings/ProjectVersion.txt'],
        why: '`m_EditorVersion:` pins which Unity opens this — opening a project in the wrong version rewrites its assets irreversibly',
        required: true,
      },
      {
        label: 'the ignore file',
        patterns: ['.gitignore'],
        why: '`Library/`, `Temp/`, `Obj/`, `Build/`, `Logs/`, `UserSettings/` — a Unity repository without one commits gigabytes of regenerable cache on the first commit',
        required: true,
      },
    ],
  },
};

/** Non-hidden entries at the root, so the survey can say plainly that it is starting from nothing. */
function rootEntries(root: string): string[] {
  try {
    return readdirSync(root).filter((e) => !e.startsWith('.')).slice(0, 20);
  } catch {
    return [];
  }
}

function branchFor(ctx: ProjectContext): BranchFacts | null {
  if (!ctx.greenfield) return null;
  const branch = BRANCH_OF[ctx.type];
  return branch ? FACTS[branch] : null;
}

/** Where the files actually go — `root` itself, or the new folder the request named inside it. */
function targetRoot(ctx: ProjectContext): string {
  return ctx.targetDir ? join(ctx.root, ctx.targetDir) : ctx.root;
}

/** A deliverable path as the PLAN must state it: relative to where the agent is, which is `root`. */
function prefixed(ctx: ProjectContext, deliverables: Deliverable[]): Deliverable[] {
  if (!ctx.targetDir) return deliverables;
  return deliverables.map((d) => ({ ...d, patterns: d.patterns.map((p) => `${ctx.targetDir}/${p}`) }));
}

export const greenfieldPlanExecutor: PlanExecutor = {
  config,

  survey(ctx: ProjectContext): string {
    const facts = branchFor(ctx);
    if (!facts) return basePlanExecutor.survey(ctx);
    const dir = targetRoot(ctx);
    const entries = rootEntries(dir);
    /**
     * THE SURVEY MUST NOT SAY THE DISK IS EMPTY, EVEN WHILE IT IS.
     *
     * It used to open with "NO SOURCE IS ON DISK YET. This plan CREATES a project" and close with "the
     * earliest steps create the directory layout and the manifest", read AFTER the scaffold had written
     * the whole working project. The planner did as it was told: four phases to initialise, implement,
     * test and document a project that already installed, tested 4/4, typechecked, built and served a
     * page. Forty minutes of subagents re-doing two seconds of deterministic work, and the run never
     * finished.
     *
     * NOW THE PLAN IS WRITTEN BEFORE THE SCAFFOLD RUNS — planning is read-only, and the scaffold is the
     * first act after the operator approves. So "is it there yet" is the wrong question and asking it
     * would reintroduce the same bug from the other side. The right one is WHAT WILL BE THERE when the
     * agent starts, and that is knowable exactly: the branch's file set is deterministic, and
     * `applyPlanScaffold` writes all of it between approval and the first round.
     */
    const provided = Object.keys(branchFiles(BRANCH_OF[ctx.type]!, dir));
    return greenfieldPrompts.get('survey', {
      ROOT: dir,
      LABEL: facts.label,
      DETECTED_FROM: ctx.evidence,
      SCAFFOLD_STATE: `THE ${facts.label.toUpperCase()} PROJECT IS SCAFFOLDED FOR YOU. ayin writes these `
        + `${facts.label} files deterministically before the first round, and the result is known good: `
        + `it installs, builds and its test suite passes as it stands. They are DONE — do not plan to `
        + `create, rewrite or "initialise" any of them:\n${provided.map((f: string) => `  ${f}`).join('\n')}\n\n`
        + `Plan only what the request asks for BEYOND this. If the request is fully satisfied by what `
        + `is listed above, say so in a single phase that verifies it rather than inventing work.`,
      // The one instruction the model cannot derive: the agent's cwd is NOT the project directory, so
      // every path it writes has to carry the prefix. Stated as the paths themselves, not as a rule.
      PATH_RULE: ctx.targetDir
        ? `EVERY path in this plan is relative to ${ctx.root}, where the agent is standing — so the project's own files are \`${ctx.targetDir}/…\`, never bare.`
        : 'Paths in this plan are relative to the project root above, which is where the agent is standing.',
      ROOT_ENTRIES: entries.length ? entries.join(', ') : 'nothing',
      GIT_STATE: existsSync(join(dir, '.git'))
        ? 'a git repository is already initialised here'
        : 'none — ayin runs `git init` at project start',
      README_STATE: existsSync(join(dir, 'README.md'))
        ? 'present'
        : 'MISSING — ayin creates a stub at project start; fill it in',
      TOOLCHAIN: facts.toolchain,
    });
  },

  grounding(ctx: ProjectContext): string {
    const facts = branchFor(ctx);
    if (!facts) return basePlanExecutor.grounding(ctx);
    return greenfieldPrompts.get(facts.layoutPrompt);
  },

  // The base list is spread rather than restated: README is the same deliverable with the same wording
  // for every project type, and a second copy is how the two would eventually disagree.
  deliverables(ctx: ProjectContext): Deliverable[] {
    const facts = branchFor(ctx);
    if (!facts) return basePlanExecutor.deliverables(ctx);
    return prefixed(ctx, [...facts.deliverables, ...basePlanExecutor.deliverables(ctx)]);
  },

  observability(ctx: ProjectContext): string {
    const facts = branchFor(ctx);
    if (!facts) return basePlanExecutor.observability(ctx);
    return greenfieldPrompts.get(facts.observabilityPrompt);
  },

  /**
   * THE DIRECTORY, THE REPOSITORY, THEN THE PROJECT — in that order, for a reason each.
   *
   * The directory has to exist before anything is written into it. `git init` comes next so the first
   * commit can contain the first file. Only then the branch's own files, so a fresh clone of what this
   * produced already builds, already runs and already has a test that passes.
   *
   * ONLY ON GREENFIELD. `branchFor` is null for a type this executor does not serve, and `ctx.greenfield`
   * is false the moment the directory holds a project — so this cannot write a `pyproject.toml` into
   * somebody's existing repository. Every writer under it is additionally write-if-missing, because the
   * cost of being wrong here is editing a stranger's work.
   */
  scaffold(ctx: ProjectContext, opts?: ScaffoldOpts): string[] {
    const dry = opts?.dryRun === true;
    const branch = BRANCH_OF[ctx.type];
    if (!branch) return basePlanExecutor.scaffold(ctx, opts);
    const dir = targetRoot(ctx);
    const made: string[] = [];
    if (ctx.targetDir && !existsSync(dir)) {
      if (dry) made.push(dir);
      else {
        try {
          mkdirSync(dir, { recursive: true });
          log('INFO', 'scaffold_project_dir', { dir });
          made.push(dir);
        } catch (err) {
          // Nothing below can work without it, and a plan is still worth writing — so report and stop.
          log('WARN', 'scaffold_project_dir_failed', { dir, error: err instanceof Error ? err.message : String(err) });
          return made;
        }
      }
    }
    made.push(...ensureGitRepo(dir, dry));
    // The branch's README is the real one — it names this project's own commands. `ensureReadme` only
    // fills in when the branch shipped none, and both are write-if-missing, so whichever lands first
    // stands and the generic stub can never overwrite a specific page.
    made.push(...(ctx.greenfield ? writeBranchFiles(branch, dir, dry) : []));
    made.push(...ensureReadme(dir, dry));
    // LAST, so the commit contains everything above it. Only ever into a repo we just created with no
    // history of its own — see `git.ts` for the guards.
    if (ctx.greenfield) made.push(...commitScaffold(dir, FACTS[branch].label, dry));
    /**
     * DEDUPED, BECAUSE A DRY RUN CAN NAME A PATH TWICE AND A REAL ONE CANNOT.
     *
     * Two writers here can produce README.md: the branch's own (which names this project's commands)
     * and `ensureReadme`'s generic stub. Really running them, whichever lands first makes the second
     * a no-op — so the real list has one entry. Previewing them, neither writes, so both report it.
     * Measured on a live headless run: the card promised 12 paths and the scaffold created 11, which
     * is a preview that lies about the one thing it exists to state.
     */
    return [...new Set(made)];
  },
};
