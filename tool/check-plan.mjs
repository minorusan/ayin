#!/usr/bin/env node
/**
 * check-plan — the actionable plan's deterministic half, against the built `dist`.
 *
 * `npm run check:plan` (needs a build first). No LLM, no network, nothing written anywhere.
 *
 * The plan graph's value is that a PROGRAM rejects a plan a model cannot be trusted to get right, so the
 * program is the part worth a gate. Two things are checked here:
 *
 *   - the VALIDATOR still refuses what it exists to refuse — cycles, forward dependencies, a step with
 *     no proof, a required deliverable no step produces;
 *   - the INFERENCE derives what is already written in the data, and derives nothing else. A step that
 *     touches a file an earlier step touches depends on it; the model routinely leaves that off, and
 *     `dependsOn` is RENDERED into the plan a coding agent then follows, so a missing edge is a plan
 *     that does not state its own ordering;
 *   - the GREENFIELD path routes an EMPTY directory to the executor that knows what a new project of
 *     that type looks like, and hands back exactly what `base` does once the project exists. Both
 *     halves matter: the first is the feature, and the second is every Python, Node and Unity project
 *     already on disk, which that executor is now also selected for.
 *
 * The inference is borrowed from Maradel, where the identical omission was a hard validation error that
 * cost a 9.4-second repair pass on most plans — a second model call to be told a fact the arguments
 * already contained. The shapes differ; the lesson does not.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const DIST = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
/** This repo's own tsc, so the gate compiles a scaffolded project without needing one installed in it. */
const TSC = join(REPO, 'node_modules', 'typescript', 'bin', 'tsc');
const { inferDependencies, validateSteps, validateConfirm, renderPlan, validatePhases, parsePlan, renderPhaseIndex } = await import(`file://${join(DIST, 'plan', 'plan.js')}`);
const { detectProject } = await import(`file://${join(DIST, 'executors', 'detect.js')}`);
const { verifyCommandRefusal } = await import(`file://${join(DIST, 'plan', 'verify.js')}`);
const confirmMod = await import(`file://${join(DIST, 'plan', 'confirm.js')}`);
const { readAnswer } = await import(`file://${join(DIST, 'plan', 'approval.js')}`);
const { planExecutorFor } = await import(`file://${join(DIST, 'executors', 'registry.js')}`);
const { basePlanExecutor } = await import(`file://${join(DIST, 'executors', 'plan', 'base', 'index.js')}`);
const { ensureAyinDir } = await import(`file://${join(DIST, 'ayin-dir.js')}`);
const { checkDeliverables } = await import(`file://${join(DIST, 'executors', 'deliverables.js')}`);
// Loaded here rather than where it is used: `loadTools()` is async, and the assertions below sit inside
// a plain block where a top-level await is not reliably accepted.
process.argv.push('-p');
const registeredTools = await import(`file://${join(DIST, 'tools.js')}`);
await registeredTools.loadTools();

let fails = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? '  ok  ' : '  FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) fails++;
};

/** A step with everything the validator demands, so a test can vary one thing at a time. */
const step = (over) => ({
  id: 1,
  title: 'do the thing',
  files: ['src/a.ts'],
  action: 'edit the thing so it does the other thing',
  verify: 'npm run build prints no errors',
  verifyCmd: 'npm run build',
  dependsOn: [],
  ...over,
});

console.log('\n— the validator still refuses what it is for —');
ok(validateSteps([step({})], []).length === 0, 'a clean one-step plan validates');
ok(/depends on itself/.test(validateSteps([step({ dependsOn: [1] })], []).join(' ')), 'a self-dependency is refused');
ok(
  /comes later/.test(validateSteps([step({ id: 1, dependsOn: [2] }), step({ id: 2 })], []).join(' ')),
  'a forward dependency is refused — a plan cannot contain a cycle',
);
ok(/no title/.test(validateSteps([step({ title: '  ' })], []).join(' ')), 'a step with no title is refused');
ok(
  /verify is/.test(validateSteps([step({ verify: 'ok' })], []).join(' ')),
  'a step whose proof is three characters is refused — that is where a plan hides its holes',
);
ok(
  /writes nothing/.test(validateSteps([step({ files: [] })], []).join(' ')),
  'a plan that names no file at all is refused',
);
ok(
  /produced by no step/.test(validateSteps([step({ files: ['src/a.ts'] })], ['docs/REPORT.md']).join(' ')),
  'a REQUIRED deliverable no step produces is refused — before a single file is written',
);

console.log('\n— the inference derives what is already in the data —');
{
  // The model's habit: step 2 edits the very file step 1 creates, and declares no dependency.
  const drafted = [
    step({ id: 1, title: 'create the module', files: ['src/thing.ts'] }),
    step({ id: 2, title: 'wire it up', files: ['src/thing.ts', 'src/index.ts'], dependsOn: [] }),
  ];
  const fixed = inferDependencies(drafted);
  ok(fixed[1].dependsOn.join(',') === '1', 'a step touching an earlier step\'s file depends on it', `got [${fixed[1].dependsOn}]`);
  ok(fixed[0].dependsOn.length === 0, 'and the first step gains nothing — there is nothing before it');
}
{
  const declared = [
    step({ id: 1, files: ['src/a.ts'] }),
    step({ id: 2, files: ['src/b.ts'] }),
    step({ id: 3, files: ['src/b.ts'], dependsOn: [1] }),
  ];
  const fixed = inferDependencies(declared);
  ok(
    fixed[2].dependsOn.join(',') === '1,2',
    'what the model DECLARED survives — a build legitimately follows code it shares no file with',
    `got [${fixed[2].dependsOn}]`,
  );
}
{
  const commandOnly = [step({ id: 1, files: ['src/a.ts'] }), step({ id: 2, files: [], dependsOn: [] })];
  ok(inferDependencies(commandOnly)[1].dependsOn.length === 0, 'a step that names no file gains no dependency');
}
{
  // Only BACKWARDS edges, so the inference can never manufacture the cycle the validator forbids.
  const reversed = [step({ id: 1, files: ['src/a.ts'] }), step({ id: 2, files: ['src/a.ts'] })];
  const fixed = inferDependencies(reversed);
  ok(fixed[0].dependsOn.length === 0 && fixed[1].dependsOn.join(',') === '1', 'edges point backwards only');
  ok(validateSteps(fixed, []).length === 0, 'so an inferred plan still validates — no cycle can be introduced');
}
{
  const untouched = [step({ id: 1, files: ['src/a.ts'] }), step({ id: 2, files: ['src/b.ts'] })];
  const fixed = inferDependencies(untouched);
  ok(fixed[0] === untouched[0] && fixed[1] === untouched[1], 'a plan needing nothing is returned unchanged, not rebuilt');
}

console.log('\n— and the ordering reaches the agent that follows the plan —');
{
  const fixed = inferDependencies([
    step({ id: 1, title: 'create', files: ['src/thing.ts'] }),
    step({ id: 2, title: 'wire', files: ['src/thing.ts'], dependsOn: [] }),
  ]);
  const md = renderPlan(fixed, [], []);
  ok(/after step 1/.test(md), 'the rendered plan says "after step 1" — which is the only way the executor learns it');
}

console.log('\n— a plan is two levels: the stages of the job, then the steps of each stage —');
{
  const phase = (over) => ({ id: 1, title: 'scaffold it', goal: 'the project installs', deliverables: [], dependsOn: [], ...over });

  ok(validatePhases([phase({})], []).length === 0, 'a clean single-phase breakdown validates');
  ok(/comes later/.test(validatePhases([phase({ id: 1, dependsOn: [2] }), phase({ id: 2 })], []).join(' ')),
    'a forward phase dependency is refused — phases run in order');
  ok(/no goal/.test(validatePhases([phase({ goal: '  ' })], []).join(' ')),
    'a phase with no "done when" is refused — a stage nobody can check is not a stage');

  // THE RULE THAT PAYS. A required deliverable assigned to no phase is a file the job never plans to
  // produce, caught before a single sub-plan is drafted; assigned to two, it is two phases racing to
  // write the same file, which is how a later phase silently overwrites an earlier one's work.
  ok(/assigned to no phase/.test(validatePhases([phase({})], ['pyproject.toml']).join(' ')),
    'a required deliverable owned by NO phase is refused');
  ok(
    /assigned to phases 1, 2/.test(validatePhases(
      [phase({ id: 1, deliverables: ['pyproject.toml'] }), phase({ id: 2, deliverables: ['pyproject.toml'] })],
      ['pyproject.toml'],
    ).join(' ')),
    'and one owned by TWO phases is refused just as loudly',
  );
  ok(validatePhases([phase({ deliverables: ['pyproject.toml'] })], ['pyproject.toml']).length === 0,
    'exactly one owner validates');
  ok(/not one of the required deliverables/.test(validatePhases([phase({ deliverables: ['invented.txt'] })], []).join(' ')),
    'a phase cannot invent a deliverable that was never required');

  const md = renderPhaseIndex(
    [{ phase: phase({ id: 1, title: 'scaffold it' }), plan: { steps: [1, 2], gaps: [], markdown: '', attempts: 1, unresolved: [] } },
     { phase: phase({ id: 2, title: 'ship it', dependsOn: [1] }), plan: null }],
    ['/tmp/p-1.md', ''], [],
  );
  ok(/after phase 1/.test(md), 'the index states the phase ordering');
  ok(/NOT PLANNED/.test(md), 'and a phase whose sub-plan failed says so in writing rather than vanishing');
}

console.log('\n— a truncated draft is salvaged, not thrown away —');
{
  // The real failure, reproduced: the model inlines whole file bodies into `action`, runs past the
  // reply length and is cut off mid-object. The OUTER {"steps":[…]} is exactly the object that never
  // closes, which is why a depth-0-only scanner found nothing inside it.
  const truncated = [
    '```json',
    '{',
    ' "steps": [',
    '  {"id":1,"title":"a","files":["x.ts"],"action":"write { a brace } here","verify":"npm run build passes","dependsOn":[]},',
    '  {"id":2,"title":"b","files":["y.ts"],"action":"do b","verify":"pytest -q shows green","dependsOn":[1]},',
    '  {"id":3,"title":"Install package in editable mode and v',
  ].join('\n');
  const got = parsePlan(truncated);
  ok(got !== null, 'a truncated reply still yields a plan');
  ok(got && got.steps.length === 2, '  → the complete steps survive; the half-written one is dropped', `got ${got ? got.steps.length : 0}`);
  ok(got && got.steps[0].action.includes('{ a brace }'), '  → a brace INSIDE a string value is not treated as structure');
  ok(got && got.steps[1].dependsOn.join(',') === '1', '  → and the salvaged steps keep their dependencies');

  // Whole, valid JSON must still take the fast path unchanged.
  const whole = JSON.stringify({ steps: [{ id: 1, title: 't', files: ['a.ts'], action: 'do', verify: 'run the build', dependsOn: [] }], gaps: ['g'] });
  const w = parsePlan(whole);
  ok(w && w.steps.length === 1 && w.gaps.join() === 'g', 'a complete reply parses exactly as before, gaps included');
  ok(parsePlan('there is no json here at all') === null, 'and prose with no plan in it is still null, never an empty plan');
}

console.log('\n— an empty directory reaches the executor that knows what a new project looks like —');

/** A throwaway empty directory, so detection sees no project marker of any kind. */
const inEmptyDir = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'ayin-plan-gate-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

// ONE OWNER PER TYPE, AND IT IS NOT ALWAYS `greenfield`.
//
// `plan/node` owns node: it delegates every planning surface below to greenfield's `typescript`
// branch — which is why the layout, the deliverables and the survey assertions are unchanged — and
// adds a deterministic file bootstrap greenfield does not have. Both executors were written for the
// same complaint independently; leaving both claiming `node` at priority 100 would have made an
// alphabetical tiebreak decide which one bootstraps a project. So the OWNER is asserted per type.
for (const [request, type, label, manifest, owner] of [
  ['set up an empty python project for a CLI that renames files', 'python', 'Python', 'pyproject.toml', 'greenfield'],
  ['create a new typescript project, a small library with tests', 'node', 'TypeScript', 'package.json', 'node'],
  ['start a unity project for a 2d platformer prototype', 'unity', 'Unity', 'Packages/manifest.json', 'unity'],
  ['create a flutter app with a couple of screens', 'flutter', 'Flutter', 'pubspec.yaml', 'flutter'],
]) {
  inEmptyDir((dir) => {
    const ctx = detectProject(dir, request);
    ok(ctx.type === type && ctx.greenfield, `"${request.slice(0, 34)}…" is a greenfield ${type} project`, `got ${ctx.type}, greenfield=${ctx.greenfield}`);
    if (ctx.type !== type) return;

    const ex = planExecutorFor(ctx);
    ok(ex.config.id === owner, `  → the ${owner} plan executor owns ${type}`, `got "${ex.config.id}"`);

    const patterns = ex.deliverables(ctx).map((d) => d.patterns[0]);
    ok(patterns.includes(manifest), `  → \`${manifest}\` is a required deliverable, so a plan omitting it is rejected`, patterns.join(' '));
    ok(patterns.includes('.gitignore'), '  → so is .gitignore — the repository is initialised empty and the first commit is where build output gets in');
    ok(patterns.includes('README.md'), '  → and the README the base executor demands of every project');

    // The whole point of the branch: the plan is validated against a layout, not against one README.
    const errors = validateSteps([step({ files: ['README.md'] })], ex.deliverables(ctx).filter((d) => d.required).map((d) => d.patterns[0]));
    ok(errors.length >= 2, '  → a plan that writes only a README is refused before a file is written', `${errors.length} error(s)`);

    ok(ex.survey(ctx).includes(label), `  → the survey says ${label} instead of the generic Node/web one`);
    // THE SURVEY PROMISES, IT NO LONGER REPORTS. Planning is read-only — the scaffold runs after the
    // operator approves — so "nothing is on disk yet" is true and useless: a planner told that plans
    // to create the manifest the scaffold writes seconds later, which is the measured bug ("initialise
    // the project structure" as phase 1 of a project that already built) arriving from the other side.
    ok(/SCAFFOLDED FOR YOU/.test(ex.survey(ctx)), '  → and states that the scaffold provides the layout, rather than that the disk is empty');
    ok(ex.survey(ctx).includes(manifest), `  → naming \`${manifest}\` among the files no step may plan to create`);
    ok(ex.grounding(ctx, request).includes('TARGET LAYOUT'), '  → the layout is stated as grounding, so triage cannot veto the plan away');
  });
}

console.log('\n— a directory that HOLDS projects is not a project —');
{
  // The reproduced failure: standing in a folder of ten projects, "build a Python website in
  // testwebsite-2" found a sibling's project file three levels down and planned the whole container
  // as that sibling's type.
  const container = mkdtempSync(join(tmpdir(), 'ayin-container-'));
  mkdirSync(join(container, 'apps', '2', 'mobile'), { recursive: true });
  writeFileSync(join(container, 'apps', '2', 'mobile', 'pubspec.yaml'), 'name: mobile\n');
  mkdirSync(join(container, 'webthing'), { recursive: true });
  writeFileSync(join(container, 'webthing', 'package.json'), '{"name":"webthing"}\n');
  mkdirSync(join(container, 'pything'), { recursive: true });
  writeFileSync(join(container, 'pything', 'pyproject.toml'), '[project]\nname="pything"\n');

  const request = 'Build a Python website in testwebsite-2 displaying weather for a city';
  const bare = detectProject(container, request);
  ok(bare.type !== 'flutter', 'a sibling project\'s manifest no longer decides the container\'s type', `got ${bare.type}`);
  ok(!bare.greenfield, 'and the container is not itself scaffolded — nothing git-inits a folder of projects', `greenfield=${bare.greenfield}`);

  const ctx = detectProject(container, request, 'testwebsite-2');
  ok(ctx.type === 'python' && ctx.greenfield, 'with the folder the request named, it is a greenfield python project', `${ctx.type}, greenfield=${ctx.greenfield}`);
  ok(ctx.targetDir === 'testwebsite-2', '  → and the project is created in that folder', `targetDir=${JSON.stringify(ctx.targetDir)}`);
  ok(ctx.root === container, '  → while root stays where the AGENT is, because plan paths are relative to it');

  const ex = planExecutorFor(ctx);
  const patterns = ex.deliverables(ctx).map((d) => d.patterns[0]);
  ok(
    patterns.every((p) => p.startsWith('testwebsite-2/')),
    '  → every deliverable is stated as the agent must write it, prefixed with the folder',
    patterns.join(' '),
  );
  ok(ex.survey(ctx).includes('testwebsite-2/…'), '  → and the survey says paths are never bare');

  const made = ex.scaffold(ctx);
  ok(existsSync(join(container, 'testwebsite-2')), 'the project directory is created');
  ok(existsSync(join(container, 'testwebsite-2', '.git')), 'the git repository is initialised INSIDE it, not over the container');
  ok(!existsSync(join(container, '.git')), 'the container itself is left alone');
  ok(existsSync(join(container, 'testwebsite-2', 'README.md')), 'and the README stub lands in the project, not beside it');
  // Every path is reported, never done silently — the directory, the repo, and each project file.
  // Asserted as a floor plus membership rather than an exact count: the branch file tables are meant
  // to grow, and a gate that has to be edited every time one does is a gate people edit without
  // reading. What must hold is that nothing happens off the record.
  ok(made.length >= 3, 'the directory, the repo and the project files are all reported', `reported ${made.length}`);
  ok(made.every((p) => existsSync(p)), 'and every reported path actually exists on disk');
  ok(made.some((p) => p.endsWith('pyproject.toml')), '  → including the manifest the deliverables demand');

  rmSync(container, { recursive: true, force: true });
}

console.log('\n— a name derived from prose is never trusted —');
{
  const dir = mkdtempSync(join(tmpdir(), 'ayin-target-'));
  mkdirSync(join(dir, 'existing'), { recursive: true });
  writeFileSync(join(dir, 'existing', 'main.py'), 'x\n');
  writeFileSync(join(dir, 'afile'), 'x\n');
  const req = 'set up a python project';
  for (const [name, why] of [
    ['../escape', 'a parent traversal is refused'],
    ['/etc', 'an absolute path is refused'],
    ['a/b', 'a nested path is refused'],
    ['existing', 'a directory that already holds someone\'s work is refused'],
    ['afile', 'a name that is a file is refused'],
    ['', 'an empty name is refused'],
  ]) {
    ok(detectProject(dir, req, name).targetDir === '', why, `targetDir=${JSON.stringify(detectProject(dir, req, name).targetDir)}`);
  }
  ok(detectProject(dir, req, 'brand-new_2').targetDir === 'brand-new_2', 'a plain new folder name is accepted');
  rmSync(dir, { recursive: true, force: true });
}

console.log('\n— and `git init` happens once, at project start —');
inEmptyDir((dir) => {
  const ctx = detectProject(dir, 'set up an empty python project for a CLI');
  const ex = planExecutorFor(ctx);
  const made = ex.scaffold(ctx);
  ok(existsSync(join(dir, '.git')), 'an empty git repository is initialised in the new project');
  ok(existsSync(join(dir, 'README.md')), 'and the README stub is the first file it has ever seen');
  ok(made.length >= 2, 'the repo and the project files are reported to the operator, never done silently', `reported ${made.length}`);

  // THE SCAFFOLD MUST SATISFY THE DELIVERABLES IT WILL BE JUDGED AGAINST.
  //
  // These are two lists written in two places — `branchFiles()` says what is written, the branch's
  // `deliverables` says what QA and the plan validator will demand — and they disagreed already: the
  // old TypeScript table wrote no test while the deliverables required `test/*.test.ts`. A plan for
  // the project the scaffold had just built was therefore rejectable. Asserted for every literal
  // (non-glob) required pattern, in every branch.
  // FLUTTER IS HERE AND NOT IN THE GIT LOOP BELOW. Its scaffold starts `flutter pub get` and the
  // generator in the background, which write `pubspec.lock` and `app_router.gr.dart` AFTER the
  // baseline commit — so a "nothing uncommitted behind it" assertion on this type would pass or fail
  // on a race with pub.dev. What must hold here is that the file table satisfies the deliverables,
  // and that is what this loop asks.
  for (const [request, label] of [
    ['set up an empty python project for a CLI', 'python'],
    ['create a new typescript project, a small library with tests', 'typescript'],
    ['start a unity project for a 2d platformer prototype', 'unity'],
    ['create a flutter app with a couple of screens', 'flutter'],
  ]) {
    inEmptyDir((d) => {
      const c = detectProject(d, request);
      const e = planExecutorFor(c);
      // No background pub get: it would still hold the temp dir when it is deleted (EPERM on Windows),
      // and the file table is all this loop asks about.
      e.scaffold(c, { deferToolchain: true });
      const required = e.deliverables(c).filter((x) => x.required).map((x) => x.patterns[0]);
      const literal = required.filter((p) => !p.includes('*'));
      const absent = literal.filter((p) => !existsSync(join(d, p)));
      ok(absent.length === 0,
        `${label}: the scaffold writes every literal required deliverable`,
        absent.length ? `missing: ${absent.join(' ')}` : `${literal.length} checked`);
      // THE DESIGN DIRECTORY SHIPS WITH THE PROJECT. A convention nobody can see is one that gets
      // skipped — the agent used to have to remember it from the system prompt.
      ok(existsSync(join(d, '.naamah', 'README.md')), `${label}: .naamah/ exists and says what goes in it`);
    });
  }

  /**
   * SCAFFOLDING IS A TOOL, AND A SCAFFOLDED PROJECT IS NOT PLANNED AGAIN.
   *
   * Measured before this: the scaffold ran in 35ms and the turn took 8m51s — 121s writing a plan whose
   * single phase was "verify the project", then 239s of a subagent running npm install / tsc / npm test
   * through model round-trips. Three commands that take three seconds when run.
   */
  console.log('\n— scaffolding is a tool, and a finished project is not planned again —');
  {
    const scaffold = registeredTools.getTool('scaffold');
    ok(!!scaffold, 'the `scaffold` tool is registered');
    ok(scaffold?.icon === '🏗️', '  → with its own glyph', scaffold?.icon);
    const names = (scaffold?.parameters ?? []).map((p) => p.name).join(',');
    ok(names === 'dir,type,about', '  → dir, type, about — type optional, worked out from `about`', names);
  }
  inEmptyDir((d) => {
    // The whole claim: everything a project needs, with no model, fast enough not to matter.
    const c = detectProject(d, 'create a new typescript project, a small library with tests');
    const started = Date.now();
    const made = planExecutorFor(c).scaffold(c);
    const ms = Date.now() - started;
    ok(made.length >= 8, 'a scaffold produces a whole project in one deterministic pass', `${made.length} paths in ${ms}ms`);
    ok(ms < 5000, '  → and it is fast — this is the 35ms half of a turn that used to take 8m51s', `${ms}ms`);
    // …and every REQUIRED deliverable is already satisfied, which is what lets planning be skipped.
    const ex = planExecutorFor(c);
    const statuses = checkDeliverables(d, ex.deliverables(c)).filter((s) => s.deliverable.required);
    const missing = statuses.filter((s) => !s.satisfied).map((s) => s.deliverable.patterns[0]);
    ok(statuses.length > 0 && missing.length === 0,
      '  → and satisfies every required deliverable, so there is nothing left to plan',
      missing.length ? `missing: ${missing.join(' ')}` : `${statuses.length} satisfied`);
  });

  /**
   * AYIN'S ARTEFACTS LIVE IN `.ayin/`, AND THE DIRECTORY IGNORES ITSELF.
   *
   * Plan documents were written to the working directory as `ayin-plan-<ts>.md`, one per planned turn
   * plus one per phase, so a repo planned in a few times carried a dozen timestamped files at its root
   * among its own source — and every completed run left the tree dirty with them. The directory
   * carries its own `.gitignore`, so adopting ayin does not require editing a file the operator owns.
   */
  console.log('\n— ayin keeps its artefacts in .ayin/, ignored by git —');
  inEmptyDir((d) => {
    const dir = ensureAyinDir(d, 'plans');
    ok(dir === join(d, '.ayin', 'plans'), 'plans resolve under .ayin/', dir);
    ok(existsSync(join(d, '.ayin', '.gitignore')), 'and the directory carries its own .gitignore');
    // `*` ignores everything; `!ayin.md` keeps the repo's rules file committable (rules.ts).
    ok(readFileSync(join(d, '.ayin', '.gitignore'), 'utf-8').split(/\r?\n/).some((l) => l.trim() === '*'),
      'which ignores everything under it, so the operator\'s own .gitignore is untouched');
    ok(ensureAyinDir(d, 'reports') === join(d, '.ayin', 'reports'), 'reports resolve there too');
    // The proof that matters: a repo with .ayin/ full of artefacts still reads as clean.
    execFileSync('git', ['init', '-q'], { cwd: d });
    writeFileSync(join(d, '.ayin', 'plans', 'ayin-plan-20260101-000000.md'), '# plan\n');
    writeFileSync(join(d, '.ayin', 'reports', 'AYIN-REPORT-SMELLS-x.md'), '# report\n');
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: d, encoding: 'utf-8' }).trim();
    ok(dirty === '', 'a tree full of ayin artefacts is still clean to git', dirty || '(clean)');
  });
  inEmptyDir((d) => {
    // And an empty directory is still EMPTY once ayin has written into it — otherwise re-planning in a
    // folder ayin has already touched would stop detecting it as greenfield.
    ensureAyinDir(d, 'plans');
    const c = detectProject(d, 'set up an empty python project for a CLI');
    ok(c.greenfield === true, '.ayin/ does not make a directory look "used" to detection', `greenfield=${c.greenfield}`);
  });

  /**
   * A NEW PROJECT IS A REPOSITORY WITH A BASELINE COMMIT — and, far more importantly, an OLD one is
   * left alone.
   *
   * The happy path is one line to check. The two guards are the whole reason this is gated: `git` is
   * not undoable by a tool, and this runs unattended. Committing somebody's deliberately-staged work
   * under our message, or turning their unversioned working directory into a repository they did not
   * ask for, are the two ways this feature could do real harm.
   */
  console.log('\n— a new project gets a repository and a first commit; an old one is untouched —');
  const gitIn = (dir, args) => {
    try {
      return execFileSync('git', args, { cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch { return null; }
  };
  for (const [request, label] of [
    ['set up an empty python project for a CLI', 'python'],
    ['create a new typescript project, a small library with tests', 'node'],
    ['start a unity project for a 2d platformer prototype', 'unity'],
    // The one `base` serves: an empty directory whose type the request never named.
    ['make me a brand new haskell thing here', 'unknown → base'],
  ]) {
    inEmptyDir((d) => {
      const c = detectProject(d, request);
      planExecutorFor(c).scaffold(c);
      const commits = Number(gitIn(d, ['rev-list', '--count', 'HEAD']) ?? 0);
      const dirty = (gitIn(d, ['status', '--porcelain']) ?? 'x').split('\n').filter(Boolean).length;
      ok(commits === 1, `${label}: the scaffold leaves exactly one commit`, `got ${commits}`);
      ok(dirty === 0, `${label}: and nothing uncommitted behind it`, `${dirty} dirty path(s)`);
    });
  }
  inEmptyDir((d) => {
    // GUARD: an existing, unversioned working directory is somebody's. Not ours to `git init`.
    writeFileSync(join(d, 'mine.txt'), 'my work, not in git on purpose\n');
    const c = detectProject(d, 'add a feature to this');
    planExecutorFor(c).scaffold(c);
    ok(!existsSync(join(d, '.git')), 'an existing unversioned directory is NOT turned into a repository');
  });
  inEmptyDir((d) => {
    // GUARD: a repository with history keeps it, and keeps whatever the operator staged.
    gitIn(d, ['init', '-q']);
    writeFileSync(join(d, 'keep.txt'), 'theirs\n');
    gitIn(d, ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'their first commit']);
    writeFileSync(join(d, 'staged.txt'), 'staged deliberately\n');
    gitIn(d, ['add', 'staged.txt']);
    const c = detectProject(d, 'set up an empty python project for a CLI');
    planExecutorFor(c).scaffold(c);
    ok(Number(gitIn(d, ['rev-list', '--count', 'HEAD']) ?? 0) === 1,
      'a repository with history gains NO commit from the scaffold');
    ok(gitIn(d, ['log', '-1', '--pretty=%s']) === 'their first commit', 'and the commit it has is still theirs');
    ok((gitIn(d, ['diff', '--cached', '--name-only']) ?? '').split('\n').includes('staged.txt'),
      'and what the operator staged is still staged, not swept into a commit');
  });

  /**
   * AND A DESIGN FILE CANNOT BREAK THE BUILD.
   *
   * A sketch is `declare class X { … }` in one global scope, deliberately not a module. Compiled as
   * part of the project it is a duplicate-symbol error at best — so `.naamah/` has to sit outside the
   * TypeScript `include`, and the only honest way to assert that is to drop a real one in and compile.
   */
  inEmptyDir((d) => {
    const c = detectProject(d, 'create a new typescript project, a small library with tests');
    planExecutorFor(c).scaffold(c);
    mkdirSync(join(d, '.naamah', 'add-notes'), { recursive: true });
    writeFileSync(join(d, '.naamah', 'add-notes', 'NoteService.ts'),
      'declare class NoteService {\n  get(id: string): string;\n}\n');
    const tsconfig = JSON.parse(readFileSync(join(d, 'tsconfig.json'), 'utf-8'));
    ok(!JSON.stringify(tsconfig.include).includes('.naamah'),
      'typescript: the design directory is outside the build\'s include', JSON.stringify(tsconfig.include));
    /**
     * THE CLAIM IS "the sketch never reaches tsc", not "the scratch project compiles".
     *
     * A gate must not hit the network, so nothing is installed here and tsc rightly complains that
     * `@types/node` is absent. Asserting a clean compile would therefore be asserting that this gate
     * ran `npm install`, which it must not. What matters — and what a broken `include` would show
     * instantly — is whether any diagnostic names the design directory at all.
     */
    let diagnostics = '';
    try {
      execFileSync(process.execPath, [TSC, '--noEmit', '-p', d], { encoding: 'utf-8', timeout: 120_000 });
    } catch (err) {
      diagnostics = String(err.stdout ?? err.message);
    }
    ok(!/\.naamah/.test(diagnostics),
      'typescript: a real sketch in .naamah/ is never seen by tsc',
      diagnostics ? `${diagnostics.split('\n').filter((l) => /error TS/.test(l)).length} unrelated diagnostic(s), none naming .naamah` : 'compiled clean');
  });
  ok(ex.scaffold(ctx).length === 0, 'a second pass creates nothing — scaffolding never overwrites');
});

console.log('\n— a project that ALREADY exists is handed straight back to the base executor —');
{
  // The registry selects on TYPE, not on greenfield-ness, so the type's owner is also chosen for every
  // Python, Node and Unity project already on disk. This is the half that must not have changed for
  // them: for node that owner is `plan/node`, which delegates to greenfield, which delegates to base.
  const ctx = detectProject(REPO, 'add a typescript module for X');
  ok(ctx.type === 'node' && !ctx.greenfield, 'this repo is an existing node project', `${ctx.type}, greenfield=${ctx.greenfield}`);
  const ex = planExecutorFor(ctx);
  ok(ex.config.id === 'node', 'which node\'s owner is still selected for', `got "${ex.config.id}"`);
  ok(ex.grounding(ctx, 'x') === basePlanExecutor.grounding(ctx, 'x'), '  → grounding is the base\'s (empty), so triage keeps its veto');
  ok(
    JSON.stringify(ex.deliverables(ctx)) === JSON.stringify(basePlanExecutor.deliverables(ctx)),
    '  → deliverables are the base\'s, not a layout for a project that already has one',
  );
  ok(ex.observability(ctx) === basePlanExecutor.observability(ctx), '  → observability is the base\'s');
  ok(ex.scaffold(ctx).length === 0, '  → and nothing is scaffolded into a repo that already has a README and a .git');
}

console.log('\n— planning is READ-ONLY: the scaffold is previewed, and written only once approved —');
inEmptyDir((dir) => {
  const ctx = detectProject(dir, 'set up an empty python project for a CLI that renames files');
  const ex = planExecutorFor(ctx);
  const preview = ex.scaffold(ctx, { dryRun: true });
  ok(preview.length > 0, 'a dry run names the paths a real one would create', `${preview.length} path(s)`);
  ok(
    preview.every((p) => !existsSync(p)),
    'and NONE of them exists — the tree the operator has not approved anything for is untouched',
    preview.filter((p) => existsSync(p)).join(' '),
  );
  ok(!existsSync(join(dir, '.git')), '  → including the repository: planning does not git init, and does not commit');

  // The invariant the dry run exists to protect: "already provided" arithmetic must not change just
  // because the writing moved later. This is the measured bug ("initialise the project structure" as
  // phase 1 of a finished project) arriving from the other side.
  const required = ex.deliverables(ctx).filter((d) => d.required);
  const blind = checkDeliverables(dir, required).filter((s) => s.satisfied).length;
  const withPreview = checkDeliverables(dir, required, preview).filter((s) => s.satisfied).length;
  ok(blind === 0, '  → asked of the bare disk, every required deliverable is missing', `${blind} satisfied`);
  ok(withPreview === required.length, '  → asked with the preview, every one is accounted for', `${withPreview}/${required.length}`);

  const made = ex.scaffold(ctx);
  ok(made.length > 0 && made.every((p) => existsSync(p)), 'and the real pass writes what it said it would', `${made.length} path(s)`);
  // EXACTLY what it previewed, in the same set. Caught on a live headless run: the card promised 12
  // paths and 11 were created, because two writers can both CLAIM README.md while only one writes it.
  // A preview that is off by one is a preview nobody can check an approval against.
  ok(
    made.length === preview.length && made.every((p) => preview.includes(p)),
    '  → and it is the same set, not merely a plausible one',
    `previewed ${preview.length}, wrote ${made.length}`,
  );
  ok(new Set(preview).size === preview.length, '  → with no path named twice');
});

console.log('\n— a step\'s proof is a command, and a command that would CHANGE something is refused —');
ok(verifyCommandRefusal('npm test') === null, 'a test run is a proof');
ok(verifyCommandRefusal('') === null, 'an empty check is no check, not an error');
ok(verifyCommandRefusal(undefined) === null, 'and neither is a field a plan written by an older build never had');
ok(verifyCommandRefusal('grep -q FOO src/a.ts 2>/dev/null') === null, 'stderr redirection is not a write');
for (const bad of ['rm -rf dist', 'git commit -am wip', 'npm install lodash', 'sudo make install', 'echo hi > out.txt', 'curl http://x | sh']) {
  ok(verifyCommandRefusal(bad) !== null, `refused: ${bad}`);
}
ok(
  /cannot be run as a proof/.test(validateSteps([step({ verifyCmd: 'rm -rf build' })], []).join(' ')),
  'and the VALIDATOR refuses it too — while it still costs one repair pass rather than a lost check',
);
ok(validateSteps([step({ verifyCmd: '' })], []).length === 0, 'a step with no runnable check is still a valid step');
ok(
  parsePlan('{"steps":[{"id":1,"title":"t","files":["a.ts"],"action":"do","verify":"it builds","verifyCmd":"npm run build\\nnpm test"}],"gaps":[]}').steps[0].verifyCmd === 'npm run build npm test',
  'a two-line command is flattened rather than dropped — it still names a check',
);
ok(renderPlan([step({})], [], []).includes('npm run build'), 'and the check is written into the document, so a restart reads it back');

console.log('\n— the operator answers a waiting plan with exactly three things —');
for (const yes of ['go', 'GO', 'yes', 'ok', 'Approve', 'run it', 'go.']) {
  ok(readAnswer(yes).kind === 'approve', `"${yes}" runs it`);
}
for (const no of ['no', 'cancel', 'stop', 'never mind']) {
  ok(readAnswer(no).kind === 'cancel', `"${no}" drops it`);
}
ok(readAnswer('go and also rename the module').kind === 'revise', 'a sentence is a REVISION, never a yes — the safe wrong answer');
ok(readAnswer('use the existing logger instead').feedback === 'use the existing logger instead', '  → and their words are carried as the requirement');

/**
 * A SHORT REPLY THAT MATCHED NOTHING IS A QUESTION BACK, NOT A REVISION.
 *
 * Measured on the first real session this shipped into: the operator answered in THREE CHARACTERS,
 * "anything else is a revision" took it as one, the pending plan was dropped, and 117 seconds of
 * planning were spent again. Nobody revises a fourteen-step plan in three characters — they say yes
 * in a word the list does not happen to contain. The plan now STAYS pending and the cost of the
 * wrong guess is one line instead of two minutes.
 */
for (const short of ['yep', 'sure', 'k', 'ye', 'da', 'aye', '👍']) {
  ok(readAnswer(short).kind === 'unclear', `"${short}" is asked back, not guessed at`, readAnswer(short).kind);
}
ok(readAnswer('yep').said === 'yep', '  → and it quotes what was actually typed');
ok(readAnswer('go?').kind === 'approve', 'a question mark does not stop "go" being yes');
ok(readAnswer('make it two phases').kind === 'revise', 'while a real instruction is long enough to be one');

console.log('\n— an EXISTING unity project is planned as Unity, not as a Node/web repo —');
inEmptyDir((dir) => {
  mkdirSync(join(dir, 'Assets', 'Scripts'), { recursive: true });
  mkdirSync(join(dir, 'ProjectSettings'), { recursive: true });
  mkdirSync(join(dir, 'Packages'), { recursive: true });
  writeFileSync(join(dir, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 2022.3.20f1\n');
  writeFileSync(join(dir, 'Packages', 'manifest.json'), '{"dependencies":{"com.unity.render-pipelines.universal":"14.0.0","com.example.thing":"1.0.0"}}');
  const ctx = detectProject(dir, 'check whether the game over icon is set dynamically');
  ok(ctx.type === 'unity' && !ctx.greenfield, 'Assets/ + ProjectSettings/ is an existing unity project', `${ctx.type}, greenfield=${ctx.greenfield}`);
  const ex = planExecutorFor(ctx);
  ok(ex.config.id === 'unity', '  → and plan/unity owns it, where it used to fall through to base', `got "${ex.config.id}"`);

  const survey = ex.survey(ctx);
  ok(survey.includes('2022.3.20f1'), '  → the survey reads the editor version off the tree');
  ok(survey.includes('URP'), '  → and the render pipeline out of the manifest');
  // Not "the word bundler never appears" — this survey names those things precisely to say the
  // project has none. What must be gone is the base survey's INSTRUCTION to go and add them.
  ok(
    !/the plan must add one|bind the server|a webview needs something to serve it/.test(survey),
    '  → and none of the base survey\'s instructions to build things a game does not have',
  );
  ok(survey !== basePlanExecutor.survey(ctx), '  → it is genuinely a different survey, not the generic one with a header');

  const grounding = ex.grounding(ctx, 'the prefab');
  ok(/YAML, NEVER JSON/.test(grounding), '  → grounding says prefabs are YAML — the fact a plan step got wrong in the field');
  ok(/\.meta/.test(grounding) && /GUID/.test(grounding), '  → and that references are GUIDs in .meta files');
  ok(ex.observability(ctx).includes('Debug.Log'), '  → observability is Debug.Log and the Console, not a logger module');
  ok(
    ex.deliverables(ctx).every((d) => !d.required),
    '  → nothing is REQUIRED: a change inside somebody\'s game owes no new file, and base demanded a README',
  );
  ok(ex.scaffold(ctx).length === 0, '  → and nothing is scaffolded into it — the Hub makes a Unity project, not us');
});

console.log('\n— a QUESTION is planned as a question, not converted into an implementation —');
{
  // The failure this mode exists for, measured twice: "is the game-over icon baked in or set at
  // runtime?" became four steps each declaring `files:`, one instructing the agent to parse a Unity
  // prefab as JSON; and "what would you like me to improve in your harness?" became three phases, the
  // middle one creating HarnessDebugSwitch.cs and an Editor bridge to an unrelated Python logger.
  // Both came from ONE rule — a plan must name a file it writes — applied to something that writes
  // nothing. The planner did not hallucinate; it filled the only shape it was given.
  const reads = [
    step({ id: 1, title: 'read the view', files: ['src/View.cs'], action: 'find the icon assignment', dependsOn: [] }),
    step({ id: 2, title: 'state the conclusion', files: [], action: 'conclude whether the icon is baked or dynamic, with the evidence', dependsOn: [1] }),
  ];
  ok(validateSteps(reads, [], 'investigate').length === 0, 'a plan that only READS validates', validateSteps(reads, [], 'investigate').join(' '));
  // THE PRESSURE, PRECISELY. The build rule fires only when NO step names any file, so the model's
  // way out was never to leave `files` empty — it was to put the files it READS into a field the
  // renderer prints as "files:" and the executor reads as "files this step creates or edits". That is
  // how "read GameOverView.cs" became a step that then instructed parsing a prefab as JSON.
  const searchOnly = [
    step({ id: 1, title: 'search for the assignment', files: [], action: 'grep the view for an icon setter', dependsOn: [] }),
    step({ id: 2, title: 'conclude', files: [], action: 'state whether it is baked, with evidence', dependsOn: [1] }),
  ];
  ok(
    /writes nothing/.test(validateSteps(searchOnly, [], 'build').join(' ')),
    '  → and a plan that names no file is refused as a BUILD — the pressure that turned reads into "files"',
  );
  ok(validateSteps(searchOnly, [], 'investigate').length === 0, '  → while the investigation accepts it as it stands');
  ok(
    validateSteps([step({ id: 1, files: [], action: 'work out the answer and state it', dependsOn: [] })], [], 'investigate').length === 0,
    '  → a step naming no file at all is fine here: a search is not a file',
  );

  // The deliverable rule is the same mistake one level up — an investigation owes no file, so a
  // required pattern must not become a demand to write something in order to answer something.
  ok(
    validateSteps(reads, ['README.md'], 'investigate').length === 0,
    '  → and a required deliverable is not demanded of it',
  );
  ok(
    /produced by no step/.test(validateSteps(reads, ['README.md'], 'build').join(' ')),
    '  → where a build still owes every one of them',
  );

  // An investigation's own failure mode is the opposite one: read everything, decide nothing.
  const noConclusion = [
    step({ id: 1, title: 'read the view', files: ['src/View.cs'], action: 'find the icon assignment', dependsOn: [] }),
    step({ id: 2, title: 'read the prefab', files: ['a.prefab'], action: 'open it and look at the sprite field', dependsOn: [1] }),
  ];
  ok(
    /does not conclude/.test(validateSteps(noConclusion, [], 'investigate').join(' ')),
    '  → a plan that gathers evidence and never concludes is refused',
  );

  ok(renderPlan(reads, [], [], 'investigate').includes('READS, it does not write'), 'the document says out loud that it writes nothing');
  ok(renderPlan(reads, [], [], 'investigate').includes('- read:'), '  → and its fields are read / look for / settles it when');
  ok(renderPlan(reads, [], [], 'build').includes('- files:'), '  → while a build plan reads exactly as it always did');
}

// ── confirm: the phase's required build/test commands (plan/confirm.ts) ───────────────────────────────
{
  console.log('\nconfirm — a phase is done when ayin ran its confirm commands and every one passed');
  const root = mkdtempSync(join(tmpdir(), 'ayin-confirm-'));
  mkdirSync(join(root, 'lib'));
  const steps = [step({ id: 1, files: ['lib/a.dart', 'tool/gen/x.dart'] })];

  ok(/confirm is empty/.test(validateConfirm([], steps, root).join(' ')), 'a build plan with no confirm commands is refused');
  ok(validateConfirm([], steps, root, 'investigate').length === 0, '  → an investigation owes none');
  ok(validateConfirm([], steps, root, 'build', 'no compiler on this machine').length === 0, '  → and so does a build that says why nothing can run here');
  {
    const { provingPart } = await import(`file://${join(DIST, 'plan', 'checks.js')}`);
    const { dropWordChecks } = await import(`file://${join(DIST, 'plan', 'plan.js')}`);
    const gone = [
      "grep -q 'class Card' src/Card.cs",
      "grep -q 'class Card' a.cs && grep -q '\\[Tag\\]' a.cs && test -f b.cs",
      'git log -1 --oneline | grep -qi card && test -s README.md',
      "test -f out.xml && grep -q 'Card' out.xml || grep -q 'unverified' README.md",
      '[ $(grep -c "a && b" x.md) -ge 3 ]', 'cd src && ls',
    ];
    ok(gone.every((c) => provingPart(c) === ''), 'finding a word or a file proves nothing', gone.filter((c) => provingPart(c)).join(' | '));
    const kept = [
      'npm test', 'npm run build && test -f dist/a.js', "flutter analyze | grep -q 'No issues'", "! grep -rn 'oldName' src",
      'git diff --quiet -- SPEC.md', 'test -z "$(git status --porcelain)"', 'node -e "process.exit(0)"', 'cd app && make', '(cd a && make)',
    ];
    ok(kept.every((c) => provingPart(c) === c), '  → running something, an absence and the state of git do', kept.filter((c) => provingPart(c) !== c).join(' | '));
    ok(provingPart("grep -q 'new' a.ts && ! grep -q 'old' a.ts") === "! grep -q 'old' a.ts", '  → and a mix keeps only what observes');
    const d = dropWordChecks([step({ verifyCmd: 'test -f a.ts' })], ['grep -q x y', 'npm test']);
    ok(d.steps[0].verifyCmd === '' && d.confirm.join() === 'npm test' && d.dropped === 2, 'both kinds of check go through it', JSON.stringify(d));
    const spec = confirmMod.confirmSpecFor({ steps: [step({ verifyCmd: 'npm run build' }), step({ id: 2, verifyCmd: 'rm -rf x' })], confirm: ['npm run build', 'npm test'], cannotRun: '' }, root, 'r');
    ok(spec.commands.join() === 'npm run build,npm test' && !spec.cannotRun, "a phase's checks are one list, each once, none that changes anything", JSON.stringify(spec));
    ok(/named no command/.test(confirmMod.confirmSpecFor({ steps: [], confirm: [], cannotRun: '' }, root, 'r').cannotRun), '  → a build with nothing to run is still gated, by the review');
    ok(confirmMod.confirmSpecFor({ steps: [], confirm: [], cannotRun: 'x' }, root, 'r', 'investigate').cannotRun === undefined, '  → a question is not');
  }
  // The measured bug: commands written as if run from the parent of the project they already run in.
  ok(/changes into app/.test(validateConfirm(['cd app && flutter test'], steps, root).join(' ')),
    '`cd app && …` inside the project, where app/ does not exist and no step creates it, is refused');
  ok(validateConfirm(['cd lib && ls', 'flutter analyze'], steps, root).length === 0, '  → a cd into a directory that exists passes');
  ok(validateConfirm(['cd tool/gen && dart run x.dart'], steps, root).length === 0, '  → and into one a step creates a file in');
  {
    const app = join(root, 'app'); mkdirSync(join(app, 'lib'), { recursive: true });
    const measured = [step({ id: 1, files: ['lib/game/board.dart'], verifyCmd: 'test -f app/lib/game/board.dart' })];
    ok(/drop the app\/ prefix/.test(validateConfirm(['flutter test'], measured, app).join(' ')),
      'the measured verifyCmd — `test -f app/lib/…` run inside app/ — is refused too');
    ok(validateConfirm(['flutter test'], [step({ id: 1, files: ['lib/a.dart'], verifyCmd: 'test -f lib/a.dart' })], app).length === 0,
      '  → while the same check without the prefix passes');
  }
  ok(/cannot be run/.test(validateConfirm(['rm -rf build && flutter build apk'], steps, root).join(' ')), 'a confirm that deletes is refused');
  ok(JSON.stringify(parsePlan('{"steps":[{"id":1,"title":"t","files":["a"],"action":"a","verify":"v"}],"confirm":["flutter analyze","flutter\\ntest"]}').confirm) === '["flutter analyze","flutter test"]',
    'parsePlan reads confirm, one line per command');
  ok(renderPlan(steps, [], [], 'build', ['flutter test']).includes('`flutter test`'), 'the phase file shows the confirm commands');

  const phase = join(root, 'plan-1-x.md');
  writeFileSync(phase, '# phase');
  ok(confirmMod.readConfirmSpec(phase) === null, 'no spec beside the phase file → no confirmation demanded');
  confirmMod.writeConfirmSpec(phase, { cwd: root, commands: ['test -d lib', 'exit 3', 'echo never'] });
  const failed = await confirmMod.runConfirm(phase, confirmMod.readConfirmSpec(phase));
  ok(failed.state === 'failed' && failed.runs.length === 2 && failed.runs[1].code === 3,
    'commands run in order in the spec cwd, and stop at the first failure', JSON.stringify(failed.runs));
  ok(confirmMod.readConfirmResult(phase)?.state === 'failed', '  → the result is on disk for the parent to read');
  const stuck = confirmMod.recordStuck(phase, 'the SDK is missing');
  ok(stuck.state === 'stuck' && stuck.reason === 'the SDK is missing' && stuck.runs.length === 2,
    'stuck is recorded with its reason and the last runs');
  confirmMod.writeConfirmSpec(phase, { cwd: root, commands: ['test -d lib'] });
  ok((await confirmMod.runConfirm(phase, confirmMod.readConfirmSpec(phase))).state === 'passed', 'all exit 0 → passed');
  {
    const f = join(root, 'plan-3-z.md');
    confirmMod.writeConfirmSpec(f, { cwd: root, commands: ['exit 3', 'exit 4'] });
    const go = (why) => confirmMod.runConfirm(f, confirmMod.readConfirmSpec(f), undefined, why);
    ok((await go('it is wrong')).state === 'failed', 'a check can only be disputed after it failed');
    const once = await go('it is wrong');
    ok(once.state === 'failed' && once.runs[0].disputed === 'it is wrong' && !once.runs[1].disputed, '  → one reason answers one command, not the next one');
    const both = await go('so is this');
    ok(both.state === 'passed' && both.runs.every((r) => r.disputed), '  → earlier disputes stand, and then the review decides', JSON.stringify(both.runs));
    confirmMod.writeResult(f, { ...both, state: 'rejected' });
    ok((await go('')).state === 'failed', '  → a rejected review clears them');
  }
  {
    const gone = join(root, 'plan-2-y.md');
    confirmMod.writeConfirmSpec(gone, { cwd: join(root, 'nope'), commands: ['true'] });
    const r = await confirmMod.runConfirm(gone, confirmMod.readConfirmSpec(gone));
    ok(r.state === 'failed' && /does not exist/.test(r.runs[0].output), 'a spec whose cwd is missing fails saying so, not "bash ENOENT"');
  }
  {
    const { resolveTargetDir } = await import(`file://${join(DIST, 'executors', 'detect.js')}`);
    const app = mkdtempSync(join(tmpdir(), 'ayin-here-'));
    const named = join(app, 'app'); mkdirSync(named);
    ok(resolveTargetDir(named, 'app') === '', 'the measured case: "the empty directory /app", run from /app, is HERE, not /app/app');
    ok(resolveTargetDir(app, 'game') === 'game', '  → while a different name is still a new folder to create');
    rmSync(app, { recursive: true, force: true });
  }
  {
    const { parseReview, changedSince } = await import(`file://${join(DIST, 'plan', 'review.js')}`);
    ok(parseReview('lib/a.dart:3 — spawn must throw\nVERDICT: REJECT').verdict === 'reject', 'review: REJECT is a rejection, with its findings');
    ok(parseReview('format: VERDICT: REJECT ...\nall good\nVERDICT: APPROVE').verdict === 'approve', '  → the LAST verdict wins, so quoting the format first is harmless');
    ok(/no verdict/.test(parseReview('looks fine to me').findings) && parseReview('looks fine to me').verdict === 'reject', '  → no verdict is a rejection that says so');
    const since = Date.now() - 1000;
    mkdirSync(join(root, 'build'), { recursive: true }); writeFileSync(join(root, 'build', 'out.bin'), 'x');
    writeFileSync(join(root, 'lib', 'new.dart'), 'x');
    const ch = changedSince(root, since);
    ok(ch.includes(join('lib', 'new.dart')) && !ch.some((p) => p.startsWith('build')), 'changedSince lists what the phase wrote and skips build output', JSON.stringify(ch));
  }
  rmSync(root, { recursive: true, force: true });
}

// ── a provider outage costs a wait, not the turn (llm/transient.ts) ──────────────────────────────────
{
  const { LlmCallError, withTransientRetry } = await import(`file://${join(DIST, 'llm', 'transient.js')}`);
  let calls = 0;
  const hard = new LlmCallError('openrouter 401: rejected', 401, false);
  let threw = null;
  try { await withTransientRetry(async () => { calls++; throw hard; }); } catch (e) { threw = e; }
  ok(threw === hard && calls === 1, 'a non-transient failure (401) is thrown at once, never retried');
  const ac = new AbortController();
  calls = 0;
  const t0 = Date.now();
  setTimeout(() => ac.abort(), 50);
  threw = null;
  try { await withTransientRetry(async () => { calls++; throw new LlmCallError('openrouter 502', 502, true); }, ac.signal); } catch (e) { threw = e; }
  ok(calls === 1 && threw?.status === 502 && Date.now() - t0 < 5000, 'a transient failure (502) waits to retry, and an abort ends the wait with the error');
  ok((await withTransientRetry(async () => 'ok')) === 'ok', '  → and a call that works is returned as is');
}

// ── a headless lost-restart resumes the plan instead of planning again (plan/index.ts) ───────────────
{
  const planMod = await import(`file://${join(DIST, 'plan', 'index.js')}`);
  const progress = await import(`file://${join(DIST, 'plan', 'progress.js')}`);
  const approval = await import(`file://${join(DIST, 'plan', 'approval.js')}`);
  const root = mkdtempSync(join(tmpdir(), 'ayin-carry-'));
  const home = process.cwd();
  process.chdir(root);
  try {
    ok(planMod.carryPlanIntoRestart() === false, 'nothing planned yet → a restart has nothing to carry');
    const phaseFile = join(root, '.ayin', 'plans', 'p-1-x.md');
    approval.storePending({
      request: 'investigate how x works across the repo', goal: '', projectDir: '', planPath: join(root, '.ayin', 'plans', 'p.md'),
      mode: 'investigate', contextBody: 'BODY', cwd: process.cwd(), createdAt: new Date().toISOString(),
      phases: [{ phase: { title: 'one', goal: 'g', doneWhen: 'd' }, steps: [], file: phaseFile }],
    });
    ok(planMod.resolvePlanApproval('go').input.startsWith('investigate'), 'the approval path sets up a plan to run');
    const first = await planMod.runPlan('investigate how x works across the repo', '');
    ok(first?.kind === 'plan' && progress.planProgressActive(), 'the approved plan runs with progress tracked');
    ok(planMod.carryPlanIntoRestart() === true, 'a restart with an active plan carries it');
    const again = await planMod.runPlan('investigate how x works across the repo\n\n---\n\nREPORT', '');
    ok(again === first && progress.planProgressActive(), 'the restarted turn gets the SAME plan and its progress, no new plan');
    // The parent may not edit while a phase is open (agent/admit.ts) — the phase above has no steps,
    // so it counts as done; a phase with a step is what holds.
    const { planEditRefusal } = await import(`file://${join(DIST, 'agent', 'admit.js')}`);
    ok(planEditRefusal('write_file') === null, 'a plan whose phases are all done does not refuse edits');
    approval.storePending({
      request: 'investigate how x works across the repo', goal: '', projectDir: '', planPath: join(root, '.ayin', 'plans', 'q.md'),
      mode: 'investigate', contextBody: 'BODY', cwd: process.cwd(), createdAt: new Date().toISOString(),
      phases: [{ phase: { id: 1, title: 'ui', goal: 'g', doneWhen: 'd' }, steps: [step({ verifyCmd: 'exit 1' })], file: phaseFile }],
    });
    planMod.resolvePlanApproval('go');
    await planMod.runPlan('investigate how x works across the repo', '');
    const refusal = planEditRefusal('write_file');
    ok(/phase 1 ui/.test(refusal ?? '') && refusal.includes(phaseFile), 'while a phase is open, write_file is refused and the refusal names the phase to dispatch', refusal ?? 'null');
    ok(planEditRefusal('str_replace') !== null, '  → str_replace too');
    ok(planEditRefusal('read_file') === null && planEditRefusal('bash') === null && planEditRefusal('subagent') === null, '  → reading, bash and subagent stay allowed');
    // A failed phase must be answered with what the edit gate allows (eval run: the parent read "Fix what
    // the failing check names", was refused three times and was declared lost). Without confirm commands
    // a worked phase is done and the gate opens, so there "fix it" is the true answer.
    const noSpec = await progress.notePhaseWorked(phaseFile, Date.now());
    ok(planEditRefusal('str_replace') === null && /Fix what failed/.test(noSpec) && !/refused/.test(noSpec),
      'a failed phase with no confirm commands: the gate opens and the parent is told to fix it', noSpec.slice(-200));
    const confirmMod = await import(`file://${join(DIST, 'plan', 'confirm.js')}`);
    confirmMod.writeConfirmSpec(phaseFile, { cwd: root, commands: ['exit 1'] });
    const held = await progress.notePhaseWorked(phaseFile, Date.now());
    ok(planEditRefusal('str_replace') !== null && held.includes(`subagent(plan="${phaseFile}")`) && !/Fix what/.test(held),
      'a phase whose confirm did not pass: the gate holds and the parent is told to dispatch it again', held.slice(0, 300));
    const block = progress.planProgressBlock();
    ok(block.includes(`subagent(plan="${phaseFile}")`) && !/Fix it before/.test(block), '  → the live progress block says the same', block.slice(-300));
    process.env.AYIN_PLAN = '0';
    const fresh = await planMod.runPlan('an unrelated request', '');
    ok(fresh === null && !progress.planProgressActive() && planMod.carryPlanIntoRestart() === false, 'an ordinary next turn plans afresh and leaves nothing to carry');
    ok(planEditRefusal('write_file') === null, 'with no plan running, edits are not refused');
  } finally {
    delete process.env.AYIN_PLAN;
    process.chdir(home);
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(fails ? `\nplan check: ${fails} FAILED` : '\nplan check: all passed');
process.exit(fails ? 1 : 0);
