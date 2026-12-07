/**
 * What a NEW project of each type actually contains, as bytes — the deterministic half of greenfield.
 *
 * WHY THIS IS A TABLE AND NOT A PROMPT. Everything else in `greenfield/` tells the model what the
 * layout SHOULD be and then hopes; this writes it. A bootstrap is the least creative part of any task
 * and the most annoying to get wrong, so no model call is involved and the result is byte-identical
 * every time. The plan that follows describes the FEATURE, because the project already exists.
 *
 * WHY IT LIVES BESIDE THE DELIVERABLES. `index.ts` declares what QA will demand of a finished project
 * — `package.json`, `tsconfig.json`, `src/index.ts`, `test/*.test.ts`, `.gitignore` for TypeScript.
 * If the scaffold wrote a different set, the validator would reject a plan for the project the
 * scaffold had just built. One file per branch, one list, checked against each other by
 * `check-plan.mjs`.
 *
 * EVERY FILE IS WRITE-IF-MISSING. Scaffolding runs before the plan and may run on a directory that is
 * not as empty as detection thought. Overwriting someone's `package.json` to bootstrap a project they
 * already have is the worst thing in this file's reach, so nothing here can do it.
 *
 * NOTHING HERE NEEDS THE NETWORK. The TypeScript entry point is `node:http`, the test runner is
 * `node:test`, the Python test is `unittest` — all standard library. A scaffold that only works when
 * a registry is reachable is a scaffold that fails in the room where you are demonstrating it.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { log } from '../../../log.js';

export type Branch = 'python' | 'typescript' | 'unity' | 'flutter';

/** A safe project/package name from a directory name. `My Notes!` → `my-notes`. */
export function safeName(root: string, sep = '-'): string {
  const n = (basename(root) || 'app').toLowerCase().replace(/[^a-z0-9._-]+/g, sep).replace(/^[-_]+|[-_]+$/g, '');
  return n || 'app';
}

/** A python-identifier-safe module name: `my-notes` → `my_notes`, never leading with a digit. */
export function pyName(root: string): string {
  const n = safeName(root, '_').replace(/[.-]+/g, '_');
  return /^[0-9]/.test(n) ? `p_${n}` : n;
}

/**
 * A Dart package name: lowercase with underscores, never leading with a digit. `My Notes!` →
 * `my_notes`. Pub REFUSES anything else, and it refuses it at `flutter pub get` — after the
 * scaffold has reported success.
 */
export function dartName(root: string): string {
  const n = safeName(root, '_').replace(/[.-]+/g, '_');
  return /^[0-9]/.test(n) ? `app_${n}` : n;
}

/** Write a file only if absent. Returns the path when it wrote, so the caller can report it. */
export function writeIfMissing(path: string, body: string): string[] {
  if (existsSync(path)) return [];
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    log('INFO', 'scaffold_file', { path });
    return [path];
  } catch (err) {
    // A read-only directory is worth reporting, never worth aborting the plan for.
    log('WARN', 'scaffold_file_failed', { path, error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

// ── TypeScript: a web application that serves a page, and a test that proves it ──────────────

const TS_PKG = (name: string): string => `${JSON.stringify({
  name,
  version: '0.1.0',
  private: true,
  type: 'module',
  scripts: {
    // NODEMON, NOT `node --watch`. Both restart on an edit; only one of them is a supervisor the QA
    // boot check can start, wait for and kill as a group, and only one survives the crash an edit
    // introduces — `node --watch` exits on a syntax error and stops watching, so the next save fixes
    // nothing and the operator restarts by hand. `--watch src --ext ts,json` because a restart on
    // every touched file in the tree (dist/, node_modules/) is a server that never finishes starting.
    dev: 'nodemon --watch src --ext ts,json --exec "node --experimental-strip-types src/index.ts"',
    build: 'tsc',
    // `dist/src/index.js`, not `dist/index.js`. `rootDir` is the project root so that `tsc --noEmit`
    // covers the tests too, which means the emitted tree keeps the `src/` segment. A `start` script
    // pointing at a path the build does not produce is the first thing anyone runs.
    start: 'node dist/src/index.js',
    typecheck: 'tsc --noEmit',
    // `node:test` with type stripping — no test framework to install, and therefore a `npm test`
    // that passes on a machine that has never seen a registry.
    //
    // THE PATTERN IS QUOTED AND NODE EXPANDS IT. `test/` alone is read as a FILE and dies with
    // `Cannot find module …/test`; an unquoted `test/*.test.ts` works only because the shell expands
    // it first, which npm does not do the same way on Windows. Node's own glob is the portable form.
    test: 'node --test --experimental-strip-types "test/**/*.test.ts"',
  },
  devDependencies: { typescript: '^5.9.0', '@types/node': '^22.0.0', nodemon: '^3.1.0' },
}, null, 2)}\n`;

/**
 * `allowImportingTsExtensions` + `rewriteRelativeImportExtensions` ARE LOAD-BEARING, not tidiness.
 *
 * Without them the two ways to run this project disagree. TS/ESM convention is to import the COMPILED
 * name — `from './server.js'` — which is right for `npm run build` and which a model correctly writes;
 * but `dev` and `test` execute the .ts directly through Node's type stripping, where `./server.js`
 * resolves literally and there is no such file. Measured: a bootstrapped project with one route added
 * died on `Cannot find module .../src/notes.js`, and neither the scaffold nor the model was wrong —
 * the scripts were. With these two, imports carry `.ts`, Node runs them as written, and tsc rewrites
 * them to `.js` on the way into `dist`.
 */
const TS_TSCONFIG = `${JSON.stringify({
  compilerOptions: {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'bundler',
    outDir: 'dist',
    rootDir: '.',
    strict: true,
    skipLibCheck: true,
    esModuleInterop: true,
    declaration: false,
    sourceMap: true,
    allowImportingTsExtensions: true,
    rewriteRelativeImportExtensions: true,
  },
  include: ['src/**/*.ts', 'test/**/*.ts'],
}, null, 2)}\n`;

/**
 * THE SERVER IS A FUNCTION, AND THAT IS WHAT MAKES IT TESTABLE.
 *
 * `createServer()` here returns the server without listening. `src/index.ts` listens; the test binds
 * it to port 0 and asks it real questions over real HTTP. A bootstrap whose entry point calls
 * `.listen()` at module scope cannot be tested without a port collision, and the first thing anyone
 * does to it is take the logic back out — so it starts out already apart.
 */
const TS_SERVER = `import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * FOUND BY WALKING UP, because this file runs from two different depths.
 *
 * In dev it is \`src/server.ts\` and \`public/\` is one level up. After \`tsc\` it is
 * \`dist/src/server.js\` and \`public/\` is two. A hard-coded \`'..'\` is correct in dev and silently
 * serves 404s for every page in the built artifact — which is the copy you deploy.
 */
function findPublicDir(): string {
  let dir = HERE;
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, 'public');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return join(HERE, '..', 'public');
}

const PUBLIC_DIR = findPublicDir();

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

async function serveStatic(urlPath: string, res: ServerResponse): Promise<boolean> {
  // NORMALISE, THEN REFUSE TO LEAVE. Without this, \`GET /../../etc/passwd\` is served happily.
  const rel = normalize(urlPath === '/' ? '/index.html' : urlPath).replace(/^(\\.\\.[/\\\\])+/, '');
  const file = join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) return false;
  try {
    const body = await readFile(file);
    const ext = (file.match(/\\.[a-z]+$/) ?? ['.html'])[0];
    res.writeHead(200, { 'content-type': TYPES[ext] ?? 'application/octet-stream' });
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

export async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');

  if (url.pathname === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, uptime: process.uptime() }));
    return;
  }

  if (await serveStatic(url.pathname, res)) return;

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: \`no route \${req.method} \${url.pathname}\` }));
}

/** The server, not listening. The caller decides the port — which is what lets a test use 0. */
export function createServer() {
  return createHttpServer((req, res) => {
    void handle(req, res).catch(() => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal error' }));
    });
  });
}
`;

const TS_INDEX = `import { createServer } from './server.ts';

const PORT = Number(process.env.PORT ?? 3000);

createServer().listen(PORT, () => {
  console.log(\`listening on http://localhost:\${PORT}\`);
});
`;

const TS_PAGE = (name: string): string => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${name}</title>
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; display: grid; place-items: center; min-height: 100vh;
           font: 16px/1.5 system-ui, sans-serif; }
    main { text-align: center; }
    code { padding: .15em .4em; border-radius: 4px; background: color-mix(in srgb, currentColor 12%, transparent); }
  </style>
</head>
<body>
  <main>
    <h1>${name}</h1>
    <p>The server is up. <span id="health">checking…</span></p>
    <p><code>src/server.ts</code> is where routes go.</p>
  </main>
  <script type="module">
    const el = document.getElementById('health');
    try {
      const r = await fetch('/api/health');
      el.textContent = r.ok ? '/api/health is OK' : \`/api/health returned \${r.status}\`;
    } catch {
      el.textContent = '/api/health is unreachable';
    }
  </script>
</body>
</html>
`;

/**
 * A TEST THAT PASSES ON A FRESH SCAFFOLD, over real HTTP.
 *
 * `npm test` on a project with a declared test script and no tests exits 1 — and QA has passed such a
 * project while calling its pipeline valid. Port 0 lets the OS pick, so this never collides with a dev
 * server or with a second copy of itself running in CI.
 */
const TS_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.ts';

/** Start on port 0, run one request, always close — even when the assertion throws. */
async function withServer<T>(fn: (base: string) => Promise<T>): Promise<T> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    return await fn(\`http://127.0.0.1:\${port}\`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('GET /api/health reports ok', async () => {
  await withServer(async (base) => {
    const res = await fetch(\`\${base}/api/health\`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
  });
});

test('GET / serves the page', async () => {
  await withServer(async (base) => {
    const res = await fetch(\`\${base}/\`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\\/html/);
    assert.match(await res.text(), /<h1>/);
  });
});

test('an unknown route is a 404, not a crash', async () => {
  await withServer(async (base) => {
    const res = await fetch(\`\${base}/nope\`);
    assert.equal(res.status, 404);
  });
});

test('a traversal attempt does not escape public/', async () => {
  await withServer(async (base) => {
    const res = await fetch(\`\${base}/../package.json\`);
    assert.notEqual(res.status, 200);
  });
});
`;

const TS_GITIGNORE = `node_modules/
dist/
*.tsbuildinfo
*.log
.env
`;

const TS_README = (name: string): string => `# ${name}

## Run it

\`\`\`bash
npm install        # required first — the type definitions come from here
npm run dev        # nodemon on http://localhost:3000 — restarts on every edit under src/
npm test           # node:test, no framework to install
npm run build      # tsc → dist/
npm run typecheck  # fails until npm install has run
\`\`\`

## Layout

- \`src/server.ts\` — the routes. \`createServer()\` returns the server **without** listening, which is
  what lets the test bind it to port 0.
- \`src/index.ts\` — the entry point. Reads \`PORT\`, listens. \`PORT=4000 npm run dev\` to move it.
- \`public/index.html\` — the page. Anything in \`public/\` is served as-is.
- \`test/server.test.ts\` — real HTTP against a real server.

Import local files with the \`.ts\` extension (\`./server.ts\`) — this tsconfig rewrites it to \`.js\` on
build, and Node runs it as written in dev and test.

## Notes

This project was bootstrapped deterministically — the manifest, the TypeScript configuration, the
server, the page and the test were written without a model, so they are the same every time.
`;

// ── Python: a package that imports and a test that runs, with nothing installed ───────────────

const PY_PYPROJECT = (name: string, mod: string): string => `[build-system]
requires = ["hatchling"]
build-backend = "hatchling.build"

[project]
name = "${name}"
version = "0.1.0"
description = "${name}"
requires-python = ">=3.10"
dependencies = []

[project.scripts]
${name} = "${mod}.__main__:main"

[tool.hatch.build.targets.wheel]
packages = ["src/${mod}"]
`;

const PY_INIT = (mod: string): string => `"""${mod} — the package root."""

__all__ = ["greet"]


def greet(who: str = "world") -> str:
    """The one function the smoke test proves is importable."""
    return f"hello, {who}"
`;

const PY_MAIN = (mod: string): string => `"""Entry point: \`python -m ${mod}\`."""

import sys

from . import greet


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    print(greet(args[0] if args else "world"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;

/**
 * `unittest.TestCase`, NOT a bare `def test_…`, and the path insert is deliberate.
 *
 * pytest collects both; `python -m unittest` collects only the class. Writing the class means the
 * suite runs under either, including on a machine with nothing installed and no virtualenv — which is
 * the state a freshly scaffolded project is in. The `sys.path` insert is what makes `src/` importable
 * before an editable install has happened, for the same reason.
 */
const PY_TEST = (mod: string): string => `import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from ${mod} import greet  # noqa: E402


class TestGreet(unittest.TestCase):
    def test_default(self) -> None:
        self.assertEqual(greet(), "hello, world")

    def test_named(self) -> None:
        self.assertEqual(greet("ayin"), "hello, ayin")


if __name__ == "__main__":
    unittest.main()
`;

const PY_GITIGNORE = `__pycache__/
*.py[cod]
.venv/
venv/
dist/
build/
*.egg-info/
.pytest_cache/
.mypy_cache/
.env
`;

const PY_README = (name: string, mod: string): string => `# ${name}

## Run it

\`\`\`bash
python -m unittest discover -s tests        # passes with nothing installed
PYTHONPATH=src python -m ${mod}   # prints: hello, world
\`\`\`

\`PYTHONPATH=src\` is needed until the package is installed — this is a src layout, so \`src/\` is not
on the path by default. The test file inserts it itself, which is why the suite needs no such prefix.

Once you want an environment:

\`\`\`bash
python -m venv .venv && . .venv/bin/activate
pip install -e .        # then \`${name}\` is on PATH
\`\`\`

## Layout

- \`src/${mod}/__init__.py\` — the package. \`greet()\` is what the smoke test imports.
- \`src/${mod}/__main__.py\` — \`python -m ${mod}\`.
- \`tests/test_smoke.py\` — \`unittest.TestCase\`, so pytest and \`python -m unittest\` both collect it.

## Notes

Bootstrapped deterministically — src layout, manifest and smoke test written without a model.
`;

// ── Unity: the three files that make a folder a project Unity will open ───────────────────────

const UNITY_MANIFEST = `{
  "dependencies": {
    "com.unity.ugui": "1.0.0",
    "com.unity.modules.ui": "1.0.0",
    "com.unity.modules.uielements": "1.0.0"
  }
}
`;

/**
 * `ProjectVersion.txt` IS WHAT MAKES THE FOLDER A PROJECT. Without it the Hub does not list the
 * directory at all, and the operator's first experience of the scaffold is Unity not seeing it. The
 * version is a recent LTS and is meant to be edited to whatever is installed — which the README says.
 */
const UNITY_VERSION = `m_EditorVersion: 2022.3.62f1
m_EditorVersionWithRevision: 2022.3.62f1 (4a4e2f7b0b6a)
`;

const UNITY_SCRIPT = (cls: string): string => `using UnityEngine;

/// <summary>
/// The one behaviour the scaffold ships: proof the assembly compiles and the scene runs.
/// Attach it to an empty GameObject, press Play, and the message is in the Console.
/// </summary>
public class ${cls} : MonoBehaviour
{
    [SerializeField] private string message = "${cls} is running";

    private void Awake()
    {
        Debug.Log(message);
    }
}
`;

const UNITY_GITIGNORE = `[Ll]ibrary/
[Tt]emp/
[Oo]bj/
[Bb]uild/
[Bb]uilds/
[Ll]ogs/
[Uu]ser[Ss]ettings/
*.csproj
*.sln
*.userprefs
.vscode/
.idea/
`;

const UNITY_README = (name: string, cls: string): string => `# ${name}

## Open it

Unity Hub → Add → this folder. \`ProjectSettings/ProjectVersion.txt\` says **2022.3.62f1**; change that
line to the version you actually have installed before opening, or the Hub will offer to upgrade.

## Layout

- \`Assets/Scripts/${cls}.cs\` — a MonoBehaviour that logs on \`Awake\`. Attach it to an empty
  GameObject to confirm the project builds and runs.
- \`Packages/manifest.json\` — UGUI and the UI modules; add packages here, not through the filesystem.
- \`ProjectSettings/ProjectVersion.txt\` — what the Hub reads to decide the editor version.

Scenes and \`.meta\` files are the EDITOR's to create. Nothing here writes them: a hand-written
\`.meta\` with an invented GUID is how a project ends up with broken references that only appear on
another machine.

## Notes

Bootstrapped deterministically — written without a model, so it is the same every time.
`;

// ── Flutter: a routed app with a logger, a settings page and searchable log files ─────────────

/**
 * EVERY BYTE BELOW WAS RUN BEFORE IT WAS WRITTEN DOWN — Flutter 3.47 / Dart 3.12: `flutter analyze`
 * clean, `flutter test` 5/5, `flutter build web --release`, `flutter build windows` and `flutter build
 * apk` through, and ayin's own Flutter shape QA (`qa/flutter/shape.ts`) with no findings. Change the
 * Dart here only by changing a real project, running those, and copying it back: an escaping slip in a template literal is a project that does
 * not compile.
 *
 * WHAT IT IS: an empty Home with a settings button → Settings → Logs → one log, searchable and
 * shareable. That is the whole app, on purpose: the first feature goes on Home, and every pattern it
 * needs is already shown once — a stateless view, a small stateful widget that owns its own state
 * (`LogViewer`'s query), a widget that takes a callback instead of navigating, a path parameter, a
 * future created once rather than in `build()`.
 *
 * Decisions that are measured, not taste:
 *   · `AppRouter extends RootStackRouter`, never `_$AppRouter`; the generated routes are IMPORTED and
 *     re-exported, never a `part`; a route with arguments has no const constructor. Each was a compile
 *     error in the first version (auto_route ≥ 9); the README's caveat table keeps them.
 *   · Every colour, font, size and limit is in `lib/constants/app_constants.dart`, the one file with
 *     several classes. `app_theme.dart` builds the themes from it and holds no literal of its own.
 *   · ONE logger (`AppLogger`) behind a `LogStore` picked by conditional import: files where there is
 *     `dart:io`, memory on the web — `path_provider` has no web directory, and `flutter run -d chrome` is
 *     the README's default launch. Widget tests never call `init`, so they log to memory and touch no
 *     disk or platform channel. Lines are written synchronously (a crash still leaves them), each file
 *     is capped and the oldest are pruned, and a store that cannot open falls back to memory instead of
 *     stopping the app. `close()` exists because Windows cannot delete a file that is still open.
 *   · Sharing sends a .txt file and falls back to text (Linux rejects files), anchored to the button
 *     because an iPad share sheet without an origin crashes.
 *   · `AYIN.md` carries the working rules (small stateful widgets, the logger for debugging, the one way
 *     to add a route) because ayin auto-loads `AYIN.md` from its working directory. The README is for
 *     people and points at it.
 *
 * THE ONE THING THIS SCAFFOLD CANNOT DO ALONE is generate `app_router.gr.dart`: auto_route's routes
 * come out of build_runner, so the project needs `flutter pub get` and one generator pass before it
 * compiles. `plan/flutter` starts both; the README states them for every case where it could not.
 */
const FLUTTER_SOURCES = (name: string): Record<string, string> => ({
  'pubspec.yaml': `name: ${name}
description: "${name} — a Flutter app routed with auto_route, logging to searchable files."
publish_to: 'none'
version: 0.1.0+1

environment:
  # ^3.8.0 IS THE FLOOR THE DEPENDENCIES SET, not a preference: build_runner 2.15 and flutter_lints 6
  # both declare it. An older SDK cannot resolve this file at all: run \`flutter upgrade\`.
  sdk: ^3.8.0

dependencies:
  flutter:
    sdk: flutter
  auto_route: ^11.1.0
  # Where log files live, and sharing them. Both have a web fallback in lib/logging.
  path_provider: ^2.1.6
  share_plus: ^13.3.1

dev_dependencies:
  flutter_test:
    sdk: flutter
  flutter_lints: ^6.0.0
  # The generator's major trails auto_route's on purpose: this is the pair pub actually resolves.
  auto_route_generator: ^10.6.0
  build_runner: ^2.15.1

flutter:
  uses-material-design: true
`,
  'AYIN.md': `# How to work in this app

This project's conventions. Follow them; do not invent a second way.

## Widgets: small, with state as low as it goes
- One widget class per file. A view (\`lib/views/*_view.dart\`) composes widgets from \`lib/widgets/\`.
- State lives in the smallest widget that needs it: \`LogViewer\` owns the search query, the view around it is stateless. Never \`setState\` in a view to change one field deep inside it.
- A \`build()\` past ~60 lines, or a widget doing two jobs, is split into new widget files.
- A widget in \`lib/widgets/\` never navigates. It takes a callback (\`onOpen\`, \`onTap\`); its view decides where a tap goes.
- Futures are created once, in a \`late final\` field or \`initState\`, never inside \`build()\`.
- No colour, font, size or limit literal outside \`lib/constants/app_constants.dart\`. Read \`Theme.of(context)\` or the constants.

## Debugging: the built-in logger only
- \`AppLogger.instance.debug/info/warning/error(message, tag: '<feature>')\`. Never \`print\`, \`debugPrint\` or another logging package.
- Every line goes to the console and to this launch's log file (Settings > Logs: searchable, shareable). Navigation is logged as tag \`nav\`, uncaught errors as tag \`crash\`.
- In every \`catch\`, call \`error(message, error: e, stack: stack, tag: …)\`.
- To find a bug: add log lines with a feature tag, run, reproduce, read the log, then fix. Do not guess first.

## Routing: auto_route, one way
1. \`lib/views/<name>_view.dart\`: class \`<Name>View\`, annotated \`@RoutePage()\`.
2. One line in \`lib/router/app_router.dart\`: \`AutoRoute(page: <Name>Route.page, path: '/<name>')\`.
3. \`dart run build_runner build\`. \`<Name>Route\` does not exist until this has run.
4. Navigate with \`context.router.push(const <Name>Route())\`, go back with \`context.router.maybePop()\`.

- Never \`Navigator.push\` or \`MaterialPageRoute\`.
- Arguments are path parameters: \`@PathParam('id') required this.id\` with \`path: '/x/:id'\`. A route with arguments has no \`const\` constructor.
- Never edit \`app_router.gr.dart\`. Never import views into \`app_router.dart\`; keep its \`export 'app_router.gr.dart';\`.

## Done means
\`flutter analyze\` prints "No issues found!", \`flutter test\` passes, and every new screen can be reached by tapping from Home, with a widget test that drives that path.
`,
  'README.md': `# ${name}

A Flutter app routed with [auto_route](https://pub.dev/packages/auto_route), with a built-in logger
that writes searchable, shareable log files. Bootstrapped deterministically by ayin.

It starts on an empty Home screen with a settings button. Settings > Logs lists one log file per
launch; open one to search it or share it.

**Working on it with ayin (or any agent)? [AYIN.md](AYIN.md) holds the rules:** small stateful widgets,
the built-in logger for debugging, and the one way to add a route. ayin loads it automatically when
started in this directory.

## Launch it

\`\`\`bash
flutter pub get                 # 1. resolve dependencies
dart run build_runner build     # 2. generate lib/router/app_router.gr.dart
flutter run -d chrome           # 3. run — or -d macos, or -d <id> from \`flutter devices\`
\`\`\`

**Steps 1 and 2 are not optional, and they are in that order.** The route classes (\`HomeRoute\`,
\`SettingsRoute\`, …) are written by the generator into \`lib/router/app_router.gr.dart\`, and nothing
compiles until it has run.

Then, in any order:

\`\`\`bash
flutter analyze     # must print "No issues found!"
flutter test        # navigation (home > settings > logs > search) and the log files
flutter build web   # or: apk · appbundle · ios · macos · linux · windows
\`\`\`

## Change the look

Every colour, font, size and limit is in **\`lib/constants/app_constants.dart\`**: the ayin palette
(emerald on a deep green-black), light and dark variants, the theme mode, fonts, spacing, and how many
log files are kept. \`lib/theme/app_theme.dart\` builds the themes from those values and holds no colour
of its own.

## Layout

| Path | What it is |
|---|---|
| \`lib/main.dart\` | starts the logger, routes uncaught errors into it, runs the app. |
| \`lib/app.dart\` | \`MaterialApp.router\`, the themes, and the ONE \`AppRouter\` instance. |
| \`lib/constants/app_constants.dart\` | every tunable value. The only file with several classes. |
| \`lib/theme/app_theme.dart\` | the light and dark \`ThemeData\`, built from the constants. |
| \`lib/router/app_router.dart\` | every route, in one list. |
| \`lib/router/app_router.gr.dart\` | **generated**, re-exported by \`app_router.dart\`. Never edit it. |
| \`lib/router/route_logger.dart\` | logs every navigation (tag \`nav\`). |
| \`lib/logging/app_logger.dart\` | the logger. Use it instead of \`print\`. |
| \`lib/logging/*\` | where lines are kept: files on native platforms, memory on the web. |
| \`lib/views/*_view.dart\` | one screen per file, each \`@RoutePage()\`. |
| \`lib/widgets/*.dart\` | one widget per file; no navigation inside. |
| \`test/\` | the navigation test and the log-file test. |

## Logs

\`AppLogger.instance.info('message', tag: 'feature')\`, plus \`debug\`, \`warning\` and \`error\` (which takes
\`error:\` and \`stack:\`). Each line goes to the debug console and to this launch's file:

- **Android / iOS / desktop**: \`<app support dir>/logs/log-<timestamp>.txt\`, one per launch, the newest
  10 kept, each capped at 1 MB. Lines are written synchronously, so a crash still leaves them on disk.
- **Web**: there is no file system, so the log is kept in memory for the tab (\`this-session.txt\`)
  and shared as a generated file.

\`debug\` lines are dropped from release builds. Uncaught Flutter and platform errors are logged with
their stack traces (tag \`crash\`).

## Why it will not launch

| What you see | Why | Fix |
|---|---|---|
| \`Target of URI hasn't been generated: 'app_router.gr.dart'\`, or \`Undefined name 'HomeRoute'\` | the generator has not run since the last route change | \`dart run build_runner build\` |
| \`Undefined name 'HomeRoute'\` **although app_router.gr.dart exists** | the route classes live in \`app_router.gr.dart\`; the router file re-exports them | keep \`export 'app_router.gr.dart';\` in \`app_router.dart\` |
| \`extends_non_class\` on \`_$AppRouter\`, then \`config()\` undefined | auto_route ≥ 9 generates routes, NOT a router base class | \`class AppRouter extends RootStackRouter\` |
| \`const_with_non_const\` on a route you navigate to | a route WITH arguments generates a non-const constructor | drop the \`const\` |
| \`MissingPluginException\` for \`path_provider\` or \`share_plus\` | the app was hot-restarted after a plugin was added | stop it and \`flutter run\` again |
| Sharing a log does nothing on Linux | Linux cannot share files | it falls back to sharing the text; a desktop without a share target still shows nothing |
| \`Because ${name} requires SDK version ^3.8.0\` | the Dart SDK is older than the dependencies | \`flutter upgrade\` |
| \`No supported devices connected\` | nothing to run on | \`flutter devices\`. \`-d chrome\` needs Chrome; \`-d macos\` needs Xcode; a phone needs USB debugging |
| \`android/\`, \`ios/\` or \`web/\` is missing | Flutter was not on PATH when the project was scaffolded | \`flutter create --platforms=android,ios,web,macos .\` in this directory |
| CocoaPods errors on an iOS/macOS build | pods not installed for the platform folder | \`sudo gem install cocoapods\`, then \`cd macos && pod install\` |
| \`pub get\` hangs or fails | no route to pub.dev, or a proxy | \`flutter pub get -v\`; set \`PUB_HOSTED_URL\` / \`FLUTTER_STORAGE_BASE_URL\` for a mirror |
| something else entirely | | \`flutter doctor -v\` first: it names the broken piece |

## Dependencies

- [Flutter SDK](https://docs.flutter.dev/get-started/install) · [auto_route](https://pub.dev/packages/auto_route) · [auto_route_generator](https://pub.dev/packages/auto_route_generator) · [build_runner](https://pub.dev/packages/build_runner)
- [path_provider](https://pub.dev/packages/path_provider) (where log files live) · [share_plus](https://pub.dev/packages/share_plus) (sharing them) · [flutter_lints](https://pub.dev/packages/flutter_lints)

The generated route file is deliberately **not** gitignored: commit it, and a fresh clone builds after
\`flutter pub get\` alone while a new route still shows up in review as a diff.
`,
  'lib/app.dart': `import 'package:flutter/material.dart';

import 'constants/app_constants.dart';
import 'router/app_router.dart';
import 'router/route_logger.dart';
import 'theme/app_theme.dart';

/// The root widget. The router is built ONCE, as a field: a router constructed inside \`build()\` is a
/// new router on every rebuild, which drops the navigation stack.
class App extends StatefulWidget {
  const App({super.key});

  @override
  State<App> createState() => _AppState();
}

class _AppState extends State<App> {
  final AppRouter _router = AppRouter();

  @override
  Widget build(BuildContext context) {
    return MaterialApp.router(
      title: AppConfig.appName,
      debugShowCheckedModeBanner: false,
      theme: AppTheme.light,
      darkTheme: AppTheme.dark,
      themeMode: AppConfig.themeMode,
      routerConfig: _router.config(navigatorObservers: () => <NavigatorObserver>[RouteLogger()]),
    );
  }
}
`,
  'lib/constants/app_constants.dart': `import 'package:flutter/material.dart';

// EVERY tunable value of the app lives in this file: colours, fonts, sizes, limits, config.
// Change a value here and the whole app follows. A Color(...), a font name or a magic number
// anywhere else is a bug. (The one file allowed several classes: they are namespaces, not behaviour.)

/// The ayin palette: emerald on a deep green-black.
abstract final class AppColors {
  static const Color accent = Color(0xFF35C08A);
  static const Color accentBright = Color(0xFF7BE9B4);
  static const Color accentDim = Color(0xFF2C6E50);
  static const Color info = Color(0xFF5CC8C2);
  static const Color warning = Color(0xFFE0AF68);
  static const Color error = Color(0xFFE06C75);

  // Dark, the default.
  static const Color background = Color(0xFF0D1411);
  static const Color surface = Color(0xFF111A15);
  static const Color surfaceHigh = Color(0xFF18241E);
  static const Color border = Color(0xFF31473C);
  static const Color text = Color(0xFFE6F2EA);
  static const Color textMuted = Color(0xFF9DB0A3);

  // Light.
  static const Color lightAccent = Color(0xFF1F8F63);
  static const Color lightBackground = Color(0xFFF3F8F5);
  static const Color lightSurface = Color(0xFFFFFFFF);
  static const Color lightSurfaceHigh = Color(0xFFE6F0EA);
  static const Color lightBorder = Color(0xFFC5D6CC);
  static const Color lightText = Color(0xFF0D1411);
  static const Color lightTextMuted = Color(0xFF4F6357);
}

abstract final class AppFonts {
  /// null is the platform's own UI font. To use another: add it under assets/fonts, declare it in
  /// pubspec.yaml, and name its family here.
  static const String? body = null;
  /// Resolved from the system's fonts on Android, iOS and desktop. The web renderer cannot use system
  /// fonts, so there it falls back to the default font; bundle a monospace font to get one on web.
  static const String mono = 'monospace';
  static const List<String> monoFallback = ['Menlo', 'Consolas', 'Roboto Mono', 'Courier New'];
  static const double monoSize = 12.5;
  static const double monoLineHeight = 1.4;
}

abstract final class AppSizes {
  static const double xs = 4;
  static const double sm = 8;
  static const double md = 16;
  static const double lg = 24;
  static const double radius = 12;
  static const double emptyStateIcon = 40;
}

abstract final class AppConfig {
  static const String appName = '${name}';
  static const ThemeMode themeMode = ThemeMode.dark;
}

abstract final class AppLimits {
  /// Log files kept on disk; the oldest beyond this are deleted at launch.
  static const int maxLogFiles = 10;

  /// One launch's log stops growing here (approximate: counted in characters).
  static const int maxLogFileBytes = 1024 * 1024;

  /// Lines kept where there is no file system (web, widget tests).
  static const int maxMemoryLogLines = 5000;
}
`,
  'lib/logging/app_logger.dart': `import 'package:flutter/foundation.dart';

import 'log_file.dart';
import 'log_level.dart';
import 'log_store.dart';
import 'memory_log_store.dart';
import 'platform_log_store.dart';

/// THE logger: the one door every log line goes through. Never \`print\`, never a second logger.
///
///     final AppLogger log = AppLogger.instance;
///     log.info('loaded 3 items', tag: 'inbox');
///     log.error('save failed', error: e, stack: s, tag: 'inbox');
///
/// Every line goes to the debug console AND to this launch's log file (Settings > Logs), so what you
/// saw while debugging is still there to search and share afterwards.
class AppLogger {
  AppLogger._();

  static final AppLogger instance = AppLogger._();

  LogStore _store = MemoryLogStore();

  /// Moves logging onto this platform's store. Until it completes (and in widget tests, which never
  /// call it) lines are kept in memory, and they are carried over, so nothing logged early is lost.
  Future<void> init({LogStore? store}) async {
    final LogStore early = _store;
    try {
      final LogStore next = store ?? await createPlatformLogStore();
      await next.open();
      if (early is MemoryLogStore) {
        for (final String line in early.lines) {
          next.write(line);
        }
      }
      _store = next;
    } catch (e) {
      // A logger that cannot open its file must not stop the app from starting.
      warning('log file unavailable, keeping logs in memory: $e', tag: 'log');
    }
  }

  void debug(String message, {String tag = 'app'}) => _write(LogLevel.debug, tag, message);

  void info(String message, {String tag = 'app'}) => _write(LogLevel.info, tag, message);

  void warning(String message, {String tag = 'app'}) => _write(LogLevel.warning, tag, message);

  void error(String message, {Object? error, StackTrace? stack, String tag = 'app'}) {
    final StringBuffer text = StringBuffer(message);
    if (error != null) text.write(' | $error');
    if (stack != null) text.write('\\n$stack');
    _write(LogLevel.error, tag, text.toString());
  }

  /// Every log file, newest first.
  Future<List<LogFile>> files() => _store.list();

  /// The whole text of one log file.
  Future<String> read(String name) => _store.read(name);

  void _write(LogLevel level, String tag, String message) {
    if (level == LogLevel.debug && !kDebugMode) return;
    final String line =
        '\${DateTime.now().toIso8601String()} \${level.name.toUpperCase().padRight(7)} [$tag] $message';
    debugPrint(line);
    _store.write(line);
  }
}
`,
  'lib/logging/file_log_store.dart': `import 'dart:convert';
import 'dart:io';

import '../constants/app_constants.dart';
import 'log_file.dart';
import 'log_store.dart';

/// One plain-text file per launch in [directory]; files beyond [AppLimits.maxLogFiles] are deleted,
/// oldest first. Every line is written synchronously, so a crash a moment later still finds it on disk.
class FileLogStore implements LogStore {
  FileLogStore(this.directory);

  final Directory directory;
  RandomAccessFile? _file;
  int _bytes = 0;
  bool _stopped = false;

  @override
  Future<void> open() async {
    await directory.create(recursive: true);
    // log-2026-12-05T14-03-22.txt: sorts by name in time order, and is safe on every file system.
    final String stamp = DateTime.now().toIso8601String().split('.').first.replaceAll(':', '-');
    final File file = File(_pathOf('log-$stamp.txt'));
    _file = await file.open(mode: FileMode.append);
    _bytes = await file.length();
    await _prune();
  }

  @override
  void write(String line) {
    final RandomAccessFile? file = _file;
    if (file == null || _stopped) return;
    final String text = '$line\\n';
    try {
      if (_bytes + text.length > AppLimits.maxLogFileBytes) {
        _stopped = true;
        file.writeStringSync('[log limit of \${AppLimits.maxLogFileBytes} bytes reached; later lines are not kept]\\n');
        return;
      }
      file.writeStringSync(text);
      _bytes += text.length;
    } on FileSystemException {
      _stopped = true; // disk full or file gone: stop logging, never take the app down with it
    }
  }

  @override
  Future<List<LogFile>> list() async {
    if (!await directory.exists()) return const <LogFile>[];
    final List<LogFile> files = <LogFile>[];
    await for (final FileSystemEntity entry in directory.list()) {
      if (entry is! File || !entry.path.endsWith('.txt')) continue;
      final FileStat stat = await entry.stat();
      files.add(LogFile(
        name: entry.path.split(Platform.pathSeparator).last,
        modified: stat.modified,
        bytes: stat.size,
      ));
    }
    files.sort((LogFile a, LogFile b) => b.name.compareTo(a.name));
    return files;
  }

  @override
  Future<String> read(String name) {
    if (name.contains('/') || name.contains(r'\\') || name.contains('..')) {
      throw ArgumentError('not a log name: $name');
    }
    // Malformed bytes allowed: a crash can cut a line mid-character, and the rest is still worth reading.
    return File(_pathOf(name)).readAsString(encoding: const Utf8Codec(allowMalformed: true));
  }

  @override
  Future<void> close() async {
    final RandomAccessFile? file = _file;
    _file = null;
    await file?.close();
  }

  String _pathOf(String name) => '\${directory.path}\${Platform.pathSeparator}$name';

  Future<void> _prune() async {
    final List<LogFile> files = await list();
    for (final LogFile old in files.skip(AppLimits.maxLogFiles)) {
      try {
        await File(_pathOf(old.name)).delete();
      } on FileSystemException {
        // In use or already gone; the next launch tries again.
      }
    }
  }
}
`,
  'lib/logging/log_file.dart': `/// One log file, as the logs page lists it. [name] is also the route parameter that opens it.
class LogFile {
  const LogFile({required this.name, required this.modified, required this.bytes});

  final String name;
  final DateTime modified;
  final int bytes;
}
`,
  'lib/logging/log_level.dart': `/// How much a log line matters. \`debug\` lines are dropped from release builds.
enum LogLevel { debug, info, warning, error }
`,
  'lib/logging/log_sharer.dart': `import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:share_plus/share_plus.dart';

import 'app_logger.dart';

/// Shares a log as a .txt FILE where the platform can, and as plain text where it cannot (Linux
/// rejects files). [origin] anchors the share sheet; an iPad crashes without it.
Future<void> shareLog(String name, String text, {Rect? origin}) async {
  final XFile file = XFile.fromData(utf8.encode(text), mimeType: 'text/plain', name: name);
  try {
    await SharePlus.instance.share(ShareParams(
      files: <XFile>[file],
      fileNameOverrides: <String>[name],
      subject: name,
      sharePositionOrigin: origin,
    ));
  } catch (e) {
    AppLogger.instance.warning('sharing $name as a file failed ($e); sharing it as text', tag: 'share');
    await SharePlus.instance.share(ShareParams(text: text, subject: name, sharePositionOrigin: origin));
  }
}
`,
  'lib/logging/log_store.dart': `import 'log_file.dart';

/// Where log lines are kept. One implementation per platform family; \`AppLogger\` is its only caller.
abstract class LogStore {
  /// Opens this launch's log. Called once, before the first [write].
  Future<void> open();

  /// Appends one line. Must never throw: a logger that crashes the app is worse than no logger.
  void write(String line);

  /// Every log, newest first.
  Future<List<LogFile>> list();

  /// The whole text of the log called [name].
  Future<String> read(String name);

  /// Releases the open log. Later writes are dropped. (Windows cannot delete a file still held open.)
  Future<void> close();
}
`,
  'lib/logging/memory_log_store.dart': `import '../constants/app_constants.dart';
import 'log_file.dart';
import 'log_store.dart';

/// The log where there is no file system (web), and until \`AppLogger.init\` has opened a file
/// (startup, widget tests). One "file" for this session, capped at [AppLimits.maxMemoryLogLines].
class MemoryLogStore implements LogStore {
  static const String fileName = 'this-session.txt';

  final List<String> _lines = <String>[];
  DateTime _modified = DateTime.now();

  /// What was written so far, so \`AppLogger.init\` can carry it into the real store.
  List<String> get lines => List<String>.unmodifiable(_lines);

  @override
  Future<void> open() async {}

  @override
  void write(String line) {
    _lines.add(line);
    if (_lines.length > AppLimits.maxMemoryLogLines) _lines.removeAt(0);
    _modified = DateTime.now();
  }

  @override
  Future<List<LogFile>> list() async {
    if (_lines.isEmpty) return const <LogFile>[];
    final int bytes = _lines.fold<int>(0, (int n, String l) => n + l.length + 1);
    return <LogFile>[LogFile(name: fileName, modified: _modified, bytes: bytes)];
  }

  @override
  Future<void> close() async {}

  @override
  Future<String> read(String name) async {
    if (name != fileName) throw ArgumentError('no log named $name');
    return _lines.join('\\n');
  }
}
`,
  'lib/logging/platform_log_store.dart': `// The log store this platform can have: files where there is \`dart:io\`, memory on the web.
export 'platform_log_store_memory.dart' if (dart.library.io) 'platform_log_store_io.dart';
`,
  'lib/logging/platform_log_store_io.dart': `import 'dart:io';

import 'package:path_provider/path_provider.dart';

import 'file_log_store.dart';
import 'log_store.dart';

/// Native: files under the app-support directory, which the OS keeps and the user does not browse.
Future<LogStore> createPlatformLogStore() async {
  final Directory support = await getApplicationSupportDirectory();
  return FileLogStore(Directory('\${support.path}\${Platform.pathSeparator}logs'));
}
`,
  'lib/logging/platform_log_store_memory.dart': `import 'log_store.dart';
import 'memory_log_store.dart';

/// Web: no file system, so the log lives in memory for this tab and is shared as a generated file.
Future<LogStore> createPlatformLogStore() async => MemoryLogStore();
`,
  'lib/main.dart': `import 'package:flutter/material.dart';

import 'app.dart';
import 'logging/app_logger.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final AppLogger log = AppLogger.instance;
  await log.init();

  // Uncaught errors go into the log (tag \`crash\`), so a failure is still readable after the fact.
  FlutterError.onError = (FlutterErrorDetails details) {
    FlutterError.presentError(details);
    log.error('flutter error', error: details.exception, stack: details.stack, tag: 'crash');
  };
  WidgetsBinding.instance.platformDispatcher.onError = (Object error, StackTrace stack) {
    log.error('uncaught error', error: error, stack: stack, tag: 'crash');
    return true;
  };

  log.info('app started', tag: 'app');
  runApp(const App());
}
`,
  'lib/router/app_router.dart': `import 'package:auto_route/auto_route.dart';

import 'app_router.gr.dart';

export 'app_router.gr.dart';

/// Every route in the app, in one list.
///
/// \`replaceInRouteName: 'View,Route'\` turns \`SettingsView\` into the \`SettingsRoute\` you navigate
/// with. To add a screen: one \`@RoutePage()\` view file, one \`AutoRoute\` line here, then
///
///     dart run build_runner build
///
/// \`RootStackRouter\` is the base class: auto_route generates the route classes, not the router.
@AutoRouterConfig(replaceInRouteName: 'View,Route')
class AppRouter extends RootStackRouter {
  @override
  List<AutoRoute> get routes => [
        AutoRoute(page: HomeRoute.page, path: '/', initial: true),
        AutoRoute(page: SettingsRoute.page, path: '/settings'),
        AutoRoute(page: LogsRoute.page, path: '/settings/logs'),
        AutoRoute(page: LogFileRoute.page, path: '/settings/logs/:name'),
      ];
}
`,
  'lib/router/route_logger.dart': `import 'package:auto_route/auto_route.dart';
import 'package:flutter/widgets.dart';

import '../logging/app_logger.dart';

/// Every navigation goes into the log (tag \`nav\`): the first thing to read when the app ends up
/// somewhere unexpected.
class RouteLogger extends AutoRouterObserver {
  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) {
    AppLogger.instance.info('push \${route.settings.name}', tag: 'nav');
  }

  @override
  void didPop(Route<dynamic> route, Route<dynamic>? previousRoute) {
    AppLogger.instance.info('pop \${route.settings.name}', tag: 'nav');
  }
}
`,
  'lib/theme/app_theme.dart': `import 'package:flutter/material.dart';

import '../constants/app_constants.dart';

/// Builds the themes from \`app_constants.dart\` ONLY. There is no colour in this file: change the
/// palette there, never here.
abstract final class AppTheme {
  static ThemeData get dark => _build(
        brightness: Brightness.dark,
        accent: AppColors.accent,
        onAccent: AppColors.background,
        background: AppColors.background,
        surface: AppColors.surface,
        surfaceHigh: AppColors.surfaceHigh,
        border: AppColors.border,
        text: AppColors.text,
        textMuted: AppColors.textMuted,
      );

  static ThemeData get light => _build(
        brightness: Brightness.light,
        accent: AppColors.lightAccent,
        onAccent: AppColors.lightSurface,
        background: AppColors.lightBackground,
        surface: AppColors.lightSurface,
        surfaceHigh: AppColors.lightSurfaceHigh,
        border: AppColors.lightBorder,
        text: AppColors.lightText,
        textMuted: AppColors.lightTextMuted,
      );

  /// Monospace, for log lines and file names.
  static const TextStyle mono = TextStyle(
    fontFamily: AppFonts.mono,
    fontFamilyFallback: AppFonts.monoFallback,
    fontSize: AppFonts.monoSize,
    height: AppFonts.monoLineHeight,
  );

  static ThemeData _build({
    required Brightness brightness,
    required Color accent,
    required Color onAccent,
    required Color background,
    required Color surface,
    required Color surfaceHigh,
    required Color border,
    required Color text,
    required Color textMuted,
  }) {
    final ColorScheme scheme = ColorScheme.fromSeed(seedColor: accent, brightness: brightness).copyWith(
      primary: accent,
      onPrimary: onAccent,
      secondary: AppColors.info,
      tertiary: AppColors.warning,
      error: AppColors.error,
      surface: surface,
      onSurface: text,
      onSurfaceVariant: textMuted,
      outline: border,
      outlineVariant: border,
      surfaceContainer: surface,
      surfaceContainerHigh: surfaceHigh,
      surfaceContainerHighest: surfaceHigh,
    );
    final OutlineInputBorder field = OutlineInputBorder(
      borderRadius: BorderRadius.circular(AppSizes.radius),
      borderSide: BorderSide(color: border),
    );
    return ThemeData(
      useMaterial3: true,
      colorScheme: scheme,
      fontFamily: AppFonts.body,
      scaffoldBackgroundColor: background,
      dividerColor: border,
      appBarTheme: AppBarTheme(
        backgroundColor: background,
        foregroundColor: text,
        elevation: 0,
        scrolledUnderElevation: 0,
        centerTitle: false,
      ),
      cardTheme: CardThemeData(
        color: surface,
        elevation: 0,
        margin: EdgeInsets.zero,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(AppSizes.radius),
          side: BorderSide(color: border),
        ),
      ),
      listTileTheme: ListTileThemeData(iconColor: accent, textColor: text),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: surfaceHigh,
        border: field,
        enabledBorder: field,
        focusedBorder: field.copyWith(borderSide: BorderSide(color: accent, width: 1.5)),
      ),
      progressIndicatorTheme: ProgressIndicatorThemeData(color: accent),
    );
  }
}
`,
  'lib/views/home_view.dart': `import 'package:auto_route/auto_route.dart';
import 'package:flutter/material.dart';

import '../constants/app_constants.dart';
import '../router/app_router.dart';

/// Where the app starts: empty, with the way to Settings. Build the app's first screen here.
@RoutePage()
class HomeView extends StatelessWidget {
  const HomeView({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text(AppConfig.appName),
        actions: <Widget>[
          IconButton(
            tooltip: 'Settings',
            icon: const Icon(Icons.settings_outlined),
            onPressed: () => context.router.push(const SettingsRoute()),
          ),
        ],
      ),
      body: const SizedBox.expand(),
    );
  }
}
`,
  'lib/views/log_file_view.dart': `import 'package:auto_route/auto_route.dart';
import 'package:flutter/material.dart';

import '../logging/app_logger.dart';
import '../widgets/empty_state.dart';
import '../widgets/log_viewer.dart';
import '../widgets/share_log_button.dart';

/// One log file. \`@PathParam\` binds \`/settings/logs/:name\`, so a deep link and
/// \`LogFileRoute(name: …)\` reach this view with the same value.
@RoutePage()
class LogFileView extends StatefulWidget {
  const LogFileView({@PathParam('name') required this.name, super.key});

  final String name;

  @override
  State<LogFileView> createState() => _LogFileViewState();
}

class _LogFileViewState extends State<LogFileView> {
  // Created once, never in build(): build can run many times.
  late final Future<String> _text = AppLogger.instance.read(widget.name);

  @override
  Widget build(BuildContext context) {
    return FutureBuilder<String>(
      future: _text,
      builder: (BuildContext context, AsyncSnapshot<String> snapshot) {
        final String? text = snapshot.data;
        return Scaffold(
          appBar: AppBar(
            title: Text(widget.name, overflow: TextOverflow.ellipsis),
            actions: <Widget>[ShareLogButton(name: widget.name, text: text)],
          ),
          body: snapshot.hasError
              ? EmptyState(icon: Icons.error_outline, message: 'Could not read \${widget.name}: \${snapshot.error}')
              : text == null
                  ? const Center(child: CircularProgressIndicator())
                  : LogViewer(text: text),
        );
      },
    );
  }
}
`,
  'lib/views/logs_view.dart': `import 'package:auto_route/auto_route.dart';
import 'package:flutter/material.dart';

import '../logging/log_file.dart';
import '../router/app_router.dart';
import '../widgets/log_file_list.dart';

/// Stateless: the loading state lives in \`LogFileList\`, the smallest widget that needs it.
@RoutePage()
class LogsView extends StatelessWidget {
  const LogsView({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Logs')),
      body: LogFileList(
        onOpen: (LogFile file) => context.router.push(LogFileRoute(name: file.name)),
      ),
    );
  }
}
`,
  'lib/views/settings_view.dart': `import 'package:auto_route/auto_route.dart';
import 'package:flutter/material.dart';

import '../constants/app_constants.dart';
import '../router/app_router.dart';

@RoutePage()
class SettingsView extends StatelessWidget {
  const SettingsView({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Settings')),
      body: ListView(
        padding: const EdgeInsets.symmetric(vertical: AppSizes.sm),
        children: <Widget>[
          ListTile(
            leading: const Icon(Icons.article_outlined),
            title: const Text('Logs'),
            subtitle: const Text('Search and share what the app recorded'),
            trailing: const Icon(Icons.chevron_right),
            onTap: () => context.router.push(const LogsRoute()),
          ),
        ],
      ),
    );
  }
}
`,
  'lib/widgets/empty_state.dart': `import 'package:flutter/material.dart';

import '../constants/app_constants.dart';

/// A centred icon and one line of text: for nothing to show, and for errors.
class EmptyState extends StatelessWidget {
  const EmptyState({required this.icon, required this.message, super.key});

  final IconData icon;
  final String message;

  @override
  Widget build(BuildContext context) {
    final Color muted = Theme.of(context).colorScheme.onSurfaceVariant;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(AppSizes.lg),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(icon, size: AppSizes.emptyStateIcon, color: muted),
            const SizedBox(height: AppSizes.sm),
            Text(
              message,
              textAlign: TextAlign.center,
              style: Theme.of(context).textTheme.bodyMedium?.copyWith(color: muted),
            ),
          ],
        ),
      ),
    );
  }
}
`,
  'lib/widgets/log_file_list.dart': `import 'package:flutter/material.dart';

import '../logging/app_logger.dart';
import '../logging/log_file.dart';
import 'empty_state.dart';
import 'log_file_tile.dart';

/// Every log file, newest first. Pull down to refresh. Tapping one calls [onOpen]: a widget in
/// lib/widgets never navigates itself, its view decides where a tap goes.
class LogFileList extends StatefulWidget {
  const LogFileList({required this.onOpen, super.key});

  final ValueChanged<LogFile> onOpen;

  @override
  State<LogFileList> createState() => _LogFileListState();
}

class _LogFileListState extends State<LogFileList> {
  late Future<List<LogFile>> _files = AppLogger.instance.files();

  Future<void> _refresh() async {
    final Future<List<LogFile>> next = AppLogger.instance.files();
    setState(() => _files = next);
    await next;
  }

  @override
  Widget build(BuildContext context) {
    return FutureBuilder<List<LogFile>>(
      future: _files,
      builder: (BuildContext context, AsyncSnapshot<List<LogFile>> snapshot) {
        if (snapshot.hasError) {
          return EmptyState(icon: Icons.error_outline, message: 'Could not list logs: \${snapshot.error}');
        }
        final List<LogFile>? files = snapshot.data;
        if (files == null) return const Center(child: CircularProgressIndicator());
        if (files.isEmpty) return const EmptyState(icon: Icons.inbox_outlined, message: 'No logs yet');
        return RefreshIndicator(
          onRefresh: _refresh,
          child: ListView.separated(
            itemCount: files.length,
            separatorBuilder: (BuildContext context, int index) => const Divider(height: 1),
            itemBuilder: (BuildContext context, int index) => LogFileTile(
              file: files[index],
              onTap: () => widget.onOpen(files[index]),
            ),
          ),
        );
      },
    );
  }
}
`,
  'lib/widgets/log_file_tile.dart': `import 'package:flutter/material.dart';

import '../logging/log_file.dart';
import '../theme/app_theme.dart';

class LogFileTile extends StatelessWidget {
  const LogFileTile({required this.file, required this.onTap, super.key});

  final LogFile file;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return ListTile(
      leading: const Icon(Icons.description_outlined),
      title: Text(file.name, style: AppTheme.mono),
      subtitle: Text('\${_size(file.bytes)} · \${_when(file.modified)}'),
      trailing: const Icon(Icons.chevron_right),
      onTap: onTap,
    );
  }

  static String _size(int bytes) {
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1024 * 1024) return '\${(bytes / 1024).toStringAsFixed(1)} KB';
    return '\${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
  }

  static String _when(DateTime time) {
    final DateTime t = time.toLocal();
    String two(int n) => n.toString().padLeft(2, '0');
    return '\${t.year}-\${two(t.month)}-\${two(t.day)} \${two(t.hour)}:\${two(t.minute)}';
  }
}
`,
  'lib/widgets/log_line.dart': `import 'package:flutter/material.dart';

import '../constants/app_constants.dart';
import '../theme/app_theme.dart';

/// One log line, selectable, coloured by its level.
class LogLine extends StatelessWidget {
  const LogLine({required this.text, super.key});

  final String text;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 1),
      child: SelectableText(text, style: AppTheme.mono.copyWith(color: _color(context))),
    );
  }

  Color _color(BuildContext context) {
    final ColorScheme scheme = Theme.of(context).colorScheme;
    if (text.contains(' ERROR ')) return AppColors.error;
    if (text.contains(' WARNING ')) return AppColors.warning;
    if (text.contains(' DEBUG ')) return scheme.onSurfaceVariant;
    return scheme.onSurface;
  }
}
`,
  'lib/widgets/log_search_field.dart': `import 'package:flutter/material.dart';

import '../constants/app_constants.dart';

/// The search box over a log, showing how many lines match.
class LogSearchField extends StatelessWidget {
  const LogSearchField({required this.matches, required this.total, required this.onChanged, super.key});

  final int matches;
  final int total;
  final ValueChanged<String> onChanged;

  @override
  Widget build(BuildContext context) {
    // The count is a suffixIcon, not suffixText: Material shows suffixText only while the field is
    // focused or filled, which hid the count until the first keystroke.
    return TextField(
      onChanged: onChanged,
      decoration: InputDecoration(
        hintText: 'Search this log',
        prefixIcon: const Icon(Icons.search),
        suffixIcon: Padding(
          padding: const EdgeInsets.only(right: AppSizes.md),
          child: Center(
            widthFactor: 1,
            child: Text(
              '$matches / $total',
              style: TextStyle(color: Theme.of(context).colorScheme.onSurfaceVariant),
            ),
          ),
        ),
      ),
    );
  }
}
`,
  'lib/widgets/log_viewer.dart': `import 'package:flutter/material.dart';

import '../constants/app_constants.dart';
import 'empty_state.dart';
import 'log_line.dart';
import 'log_search_field.dart';

/// A log's lines with a search box. The query is the only state, and it lives here, not in the view.
class LogViewer extends StatefulWidget {
  const LogViewer({required this.text, super.key});

  final String text;

  @override
  State<LogViewer> createState() => _LogViewerState();
}

class _LogViewerState extends State<LogViewer> {
  late List<String> _lines = _split(widget.text);
  String _query = '';

  @override
  void didUpdateWidget(LogViewer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.text != widget.text) _lines = _split(widget.text);
  }

  static List<String> _split(String text) {
    final String trimmed = text.trimRight();
    return trimmed.isEmpty ? const <String>[] : trimmed.split('\\n');
  }

  @override
  Widget build(BuildContext context) {
    final String query = _query.toLowerCase();
    final List<String> shown =
        query.isEmpty ? _lines : _lines.where((String l) => l.toLowerCase().contains(query)).toList();
    return Column(
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.all(AppSizes.md),
          child: LogSearchField(
            matches: shown.length,
            total: _lines.length,
            onChanged: (String value) => setState(() => _query = value.trim()),
          ),
        ),
        Expanded(
          child: shown.isEmpty
              ? EmptyState(
                  icon: Icons.search_off,
                  message: _lines.isEmpty ? 'This log is empty' : 'No lines match "$_query"',
                )
              : ListView.builder(
                  padding: const EdgeInsets.fromLTRB(AppSizes.md, 0, AppSizes.md, AppSizes.md),
                  itemCount: shown.length,
                  itemBuilder: (BuildContext context, int index) => LogLine(text: shown[index]),
                ),
        ),
      ],
    );
  }
}
`,
  'lib/widgets/share_log_button.dart': `import 'package:flutter/material.dart';

import '../logging/app_logger.dart';
import '../logging/log_sharer.dart';

/// Shares a log. Disabled until its text has loaded.
class ShareLogButton extends StatelessWidget {
  const ShareLogButton({required this.name, required this.text, super.key});

  final String name;
  final String? text;

  @override
  Widget build(BuildContext context) {
    final String? loaded = text;
    return IconButton(
      tooltip: 'Share',
      icon: const Icon(Icons.share_outlined),
      onPressed: loaded == null ? null : () => _share(context, loaded),
    );
  }

  Future<void> _share(BuildContext context, String loaded) async {
    final RenderBox? box = context.findRenderObject() as RenderBox?;
    final Rect? origin = box == null ? null : box.localToGlobal(Offset.zero) & box.size;
    final ScaffoldMessengerState messenger = ScaffoldMessenger.of(context);
    try {
      await shareLog(name, loaded, origin: origin);
    } catch (e, stack) {
      AppLogger.instance.error('could not share $name', error: e, stack: stack, tag: 'share');
      messenger.showSnackBar(SnackBar(content: Text('Could not share: $e')));
    }
  }
}
`,
  'test/file_log_store_test.dart': `import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:${name}/constants/app_constants.dart';
import 'package:${name}/logging/file_log_store.dart';

void main() {
  late Directory dir;

  setUp(() async => dir = await Directory.systemTemp.createTemp('logs_test'));
  tearDown(() async => dir.delete(recursive: true));

  test('a line written is a line on disk, readable by name', () async {
    final FileLogStore store = FileLogStore(dir);
    await store.open();
    store.write('first line');
    final String name = (await store.list()).single.name;
    expect(await store.read(name), contains('first line'));
    await store.close();
  });

  test('only the newest maxLogFiles are kept', () async {
    for (int i = 0; i < AppLimits.maxLogFiles + 3; i++) {
      await File('\${dir.path}\${Platform.pathSeparator}log-2000-01-\${(i + 1).toString().padLeft(2, '0')}.txt')
          .writeAsString('old');
    }
    final FileLogStore store = FileLogStore(dir);
    await store.open();
    expect((await store.list()).length, AppLimits.maxLogFiles);
    await store.close();
  });

  test('a log stops growing at its limit instead of filling the disk', () async {
    final FileLogStore store = FileLogStore(dir);
    await store.open();
    final String line = 'x' * 1000;
    for (int i = 0; i < AppLimits.maxLogFileBytes ~/ 1000 + 50; i++) {
      store.write(line);
    }
    await store.close();
    final File file = File('\${dir.path}\${Platform.pathSeparator}\${(await store.list()).single.name}');
    expect(await file.length(), lessThan(AppLimits.maxLogFileBytes + 2000));
  });

  test('a name that leaves the log directory is refused', () async {
    expect(() => FileLogStore(dir).read('../secrets.txt'), throwsArgumentError);
  });
}
`,
  'test/navigation_test.dart': `import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:${name}/app.dart';
import 'package:${name}/logging/app_logger.dart';

void main() {
  testWidgets('home > settings > logs > one log, searched', (WidgetTester tester) async {
    // Widget tests never call AppLogger.init, so this goes to the in-memory log.
    AppLogger.instance.info('hello from the test', tag: 'test');

    await tester.pumpWidget(const App());
    await tester.pumpAndSettle();

    // The app starts empty, with only the way to Settings.
    await tester.tap(find.byTooltip('Settings'));
    await tester.pumpAndSettle();
    expect(find.text('Settings'), findsOneWidget);

    await tester.tap(find.text('Logs'));
    await tester.pumpAndSettle();

    await tester.tap(find.text('this-session.txt'));
    await tester.pumpAndSettle();
    expect(find.textContaining('hello from the test'), findsOneWidget);
    expect(find.byTooltip('Share'), findsOneWidget);
    // The match count is visible before anything is typed.
    expect(find.textContaining(RegExp(r'^\\d+ / \\d+$')), findsOneWidget);

    // Search is case-insensitive and filters lines.
    await tester.enterText(find.byType(TextField), 'HELLO');
    await tester.pump();
    expect(find.textContaining('hello from the test'), findsOneWidget);

    await tester.enterText(find.byType(TextField), 'no such line');
    await tester.pump();
    expect(find.textContaining('hello from the test'), findsNothing);
    expect(find.textContaining('No lines match'), findsOneWidget);
  });
}
`,
});

/**
 * The generated `.gr.dart` is deliberately NOT excluded from the analyzer. It carries its own
 * `ignore_for_file: type=lint`, so lints are already quiet in it — but a real error there is almost
 * always a missing import in the file that re-exports it, and that is the one diagnostic worth seeing.
 */
const FLUTTER_ANALYSIS = `include: package:flutter_lints/flutter.yaml
`;

/**
 * Flutter's own template, plus one deliberate omission: `*.gr.dart` is NOT ignored.
 *
 * The generated routes are committed, so a fresh clone builds after `flutter pub get` alone and a
 * reviewer can see a new route arrive in the diff. Ignoring them makes "clone and run" fail on a
 * missing file that no error message tells you to generate.
 */
const FLUTTER_GITIGNORE = `# Miscellaneous
*.class
*.log
*.swp
.DS_Store
.atom/
.build/
.buildlog/
.history
.svn/
.swiftpm/
migrate_working_dir/

# IntelliJ related
*.iml
*.ipr
*.iws
.idea/

# Flutter/Dart/Pub related
**/doc/api/
**/ios/Flutter/.last_build_id
.dart_tool/
.flutter-plugins-dependencies
.pub-cache/
.pub/
/build/
/coverage/

# Symbolication and obfuscation
app.*.symbols
app.*.map.json

# Android Studio build artifacts
/android/app/debug
/android/app/profile
/android/app/release
`;

// ── the design directory, in every branch ─────────────────────────────────────────────────────

/**
 * `.naamah/` EXISTS FROM THE START, because a convention nobody can see is a convention that gets
 * skipped.
 *
 * The system prompt tells the agent to make `.naamah/<task-slug>/` itself and the naamah tool creates
 * it on first sketch — so the directory did appear, eventually, on a turn that remembered. Shipping it
 * with the scaffold makes the design step part of what a project IS rather than something the model has
 * to recall: the folder is there, the README says what goes in it, and `naamah show` has somewhere to
 * point before any sketch exists.
 *
 * IT MUST NOT REACH THE BUILD. A design file is `declare class X { … }` — signatures with no bodies,
 * one global scope, deliberately not a module. Compiled as part of the project it is a duplicate-symbol
 * error at best. The TypeScript scaffold's `include` names only the `src` and `test` trees, so
 * `.naamah/` is outside it; Python packages only `src/<mod>`; Unity compiles only under `Assets/`, and
 * a dot-directory is invisible to the editor anyway. Asserted by `check-plan.mjs`, which drops a real
 * design file in and compiles.
 *
 * (The glob is described rather than quoted: a `*` followed by a `/` inside a block comment ends the
 * comment, and the rest of this file becomes syntax errors. It did.)
 *
 * NOT GITIGNORED, ON PURPOSE. The design is the most reviewable artefact the project has — it is the
 * thing `/naamah` puts on a page and comments on — and a reviewer who cannot see it in the diff cannot
 * review it.
 */
const NAAMAH_README = (kind: 'TypeScript' | 'Python' | 'C#'): string => {
  const ext = kind === 'C#' ? 'cs' : kind === 'Python' ? 'ts' : 'ts';
  const decl = kind === 'C#'
    ? 'public class NoteService { public Note Get(string id); }'
    : 'declare class NoteService { get(id: string): Note; }';
  return `# .naamah — the design, before the code

One directory per task: \`.naamah/<task-slug>/\`. Inside it, one file per type, written as
declarations with no bodies:

\`\`\`${ext === 'cs' ? 'csharp' : 'typescript'}
${decl}
\`\`\`

Then \`naamah build .naamah/<task-slug>/\` compiles the whole design with a real compiler and
**enforces** it: from that point every write is checked against the sketch and you are handed one type
at a time to implement.

Three rules, because the compiler cannot warn you kindly about any of them:

- **These files are documents, not modules.** Never import from \`.naamah/\` in real source — nothing
  here exports anything, so the import cannot resolve. Declare the type again where you implement it;
  the sketch is what you transcribe FROM.
- **No \`import\`/\`export\`** in a ${kind} design file${kind === 'C#' ? ' and no `namespace`' : ''}. They share one
  global scope, which is what lets one file refer to a type another file declares.
- **Every name is copied**, from the request or from code that already exists. From \`build\` onward a
  mistyped name is not a typo, it is the contract.

Nothing here is compiled into the project — it is outside the build's \`include\` — and it is **not**
gitignored, because the design is the part most worth reviewing.
`;
};

// ── the table ─────────────────────────────────────────────────────────────────────────────────

/**
 * The scaffold's OWN design, and it must BUILD — not a placeholder.
 *
 * `.naamah/README.md` described the format and shipped nothing in it, so the first `naamah build` an
 * agent ran was against an empty directory: the design gate's first contact with a new project was a
 * failure, on the one turn where nothing is wrong yet. This is one real annotated declaration of the
 * server the scaffold just wrote, which means `naamah build .naamah/scaffold` typechecks and renders
 * from the moment the project exists, and the next design is written by copying a file that works
 * rather than by reading a description of one.
 *
 * IT DESCRIBES `src/server.ts`, the file it sits beside — a design of something else would be a lie
 * that compiles. `createServer` returns Server from node:http; the design says `unknown` because a
 * design directory has no `@types/node` on its own compile line and a name it cannot resolve is the
 * one thing that fails this build.
 */
const TS_DESIGN = `@Domain('HTTP')
@Remark('The server the scaffold wrote. Replace this file with the design of YOUR feature.')
declare class HttpServer {
  // MUST return the server WITHOUT listening — that is what lets a test bind port 0.
  createServer(): unknown;

  // MUST read process.env.PORT and listen on it. The QA gate boots the project and checks that port.
  listen(port: number): void;
}
`;

/** One branch's files, as `relative path → contents`, given the project directory. */
export function branchFiles(branch: Branch, dir: string): Record<string, string> {
  if (branch === 'typescript') {
    const name = safeName(dir);
    return {
      'package.json': TS_PKG(name),
      'tsconfig.json': TS_TSCONFIG,
      '.gitignore': TS_GITIGNORE,
      'README.md': TS_README(name),
      'src/server.ts': TS_SERVER,
      'src/index.ts': TS_INDEX,
      'public/index.html': TS_PAGE(name),
      'test/server.test.ts': TS_TEST,
      '.naamah/README.md': NAAMAH_README('TypeScript'),
      '.naamah/scaffold/HttpServer.ts': TS_DESIGN,
    };
  }
  if (branch === 'python') {
    const name = safeName(dir);
    const mod = pyName(dir);
    return {
      'pyproject.toml': PY_PYPROJECT(name, mod),
      '.gitignore': PY_GITIGNORE,
      'README.md': PY_README(name, mod),
      [`src/${mod}/__init__.py`]: PY_INIT(mod),
      [`src/${mod}/__main__.py`]: PY_MAIN(mod),
      'tests/test_smoke.py': PY_TEST(mod),
      '.naamah/README.md': NAAMAH_README('Python'),
    };
  }
  if (branch === 'flutter') {
    const name = dartName(dir);
    return {
      ...FLUTTER_SOURCES(name),
      'analysis_options.yaml': FLUTTER_ANALYSIS,
      '.gitignore': FLUTTER_GITIGNORE,
      // Naamah compiles TypeScript or C# sketches, so a Dart project's design is written in
      // TypeScript — the same choice the python branch makes, for the same reason.
      '.naamah/README.md': NAAMAH_README('TypeScript'),
    };
  }
  // unity
  const name = safeName(dir);
  const cls = `${name.replace(/(^|[-_.])(\w)/g, (_m, _s, c: string) => c.toUpperCase()).replace(/[^A-Za-z0-9]/g, '') || 'Bootstrap'}Bootstrap`;
  return {
    'Packages/manifest.json': UNITY_MANIFEST,
    'ProjectSettings/ProjectVersion.txt': UNITY_VERSION,
    '.gitignore': UNITY_GITIGNORE,
    'README.md': UNITY_README(name, cls),
    [`Assets/Scripts/${cls}.cs`]: UNITY_SCRIPT(cls),
    '.naamah/README.md': NAAMAH_README('C#'),
  };
}

/**
 * Which of a branch's files are already on disk — what the survey must report as DONE.
 *
 * Answered from the same table that writes them, so the survey cannot describe a project the scaffold
 * did not produce, and cannot miss one it did.
 */
export function existingBranchFiles(branch: Branch, dir: string): string[] {
  return Object.keys(branchFiles(branch, dir)).filter((rel) => existsSync(join(dir, rel)));
}

/**
 * Write a branch's whole file set into `dir`, skipping anything already there.
 *
 * `dryRun` returns the same list without writing — the paths a real call WOULD create, which is what
 * a plan awaiting approval has to be able to state.
 */
export function writeBranchFiles(branch: Branch, dir: string, dryRun = false): string[] {
  const made: string[] = [];
  for (const [rel, body] of Object.entries(branchFiles(branch, dir))) {
    const path = join(dir, rel);
    if (dryRun) { if (!existsSync(path)) made.push(path); continue; }
    made.push(...writeIfMissing(path, body));
  }
  if (made.length) log('INFO', 'scaffold_branch', { branch, dir, files: String(made.length) });
  return made;
}
