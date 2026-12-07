import type { Tool } from '../base.js';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { toolCallTrace, toolTrace, type ToolTrace } from '../runtime.js';
import { join } from 'node:path';
import { resolveAgainstCwd } from '../lib.js';
import { buildAnimatorMap, isAnimatorController, isAnimatorOverride } from '../../animator/map.js';
import { projectRootFor } from '../../prefab/edit.js';
import { resolveProject } from '../explore/index.js';

/** Tracing never throws into the tool. */
const rec = (f: (t: ToolTrace) => void): void => { try { f(toolCallTrace()); } catch { /* ignore */ } };

export const tool: Tool = {
    name: 'animator_inspect',
    projects: ['unity'],
    icon: '🎬',
    description:
      'READ a Unity .controller as a map of states and transitions instead of raw YAML. Per transition: '
      + 'whether it has an EXIT TIME (without one it fires the moment its conditions hold, cutting the clip '
      + 'mid-play), whether the CLIPS OVERLAP and for how many seconds (a transition duration is normalized '
      + 'to the source clip unless it is fixed, so the arithmetic needs the clip length from another file), '
      + 'and its conditions spelled out ("isWinning is set"). Per state: its clip, that clip\'s length '
      + 'and loop flag, speed and whether it is the default. Read-only.',
    parameters: [
      { name: 'path', type: 'string', description: 'The .controller file, or an .overrideController — an override is resolved to the base controller it points at and the graph is printed with its clip swaps already applied. Absolute, or relative to the cwd.', required: true },
    ],
    async execute(params) {
      if (!params.path) return 'Error: path required';
      const abs = resolveAgainstCwd(params.path.trim());
      if (!existsSync(abs)) return `Error: file not found: ${abs}`;
      if (!isAnimatorController(abs) && !isAnimatorOverride(abs)) {
        /**
         * A DIRECTORY IS A REASONABLE THING TO POINT AT and a useless thing to be refused over.
         * Reported: *"errors on directories — the message could suggest how to find controllers in a
         * folder"*, after which the caller ran find_files and came back. The controllers are one
         * `readdirSync` away, so the refusal can carry them instead of the search instruction.
         */
        if (statSync(abs, { throwIfNoEntry: false })?.isDirectory()) {
          let found: string[] = [];
          try {
            found = readdirSync(abs)
              .filter((f) => /\.(controller|overrideController)$/i.test(f))
              .slice(0, 20);
          } catch { /* unreadable — fall through to the plain refusal */ }
          return found.length
            ? `${params.path} is a directory. The controllers directly inside it:\n`
              + `${found.map((f) => `  ${join(params.path.trim(), f)}`).join('\n')}\n`
              + `Pass one of those. For controllers deeper down: find_files path=${params.path.trim()} pattern=*.controller`
            : `${params.path} is a directory and holds no .controller or .overrideController directly. `
              + `Search below it with find_files path=${params.path.trim()} pattern=*.controller`;
        }
        return `Error: ${abs} is not a .controller or .overrideController. Use prefab_inspect for `
          + `.prefab, .unity, .asset and the other serialized assets.`;
      }
      const root = projectRootFor(abs) || resolveProject(abs).root;
      const phase = toolTrace('parse');
      let map: { layers?: unknown[]; parameters?: unknown[]; findings?: unknown[] };
      try {
        map = await buildAnimatorMap(abs, { root }) as typeof map;
      } finally {
        phase.release();
      }
      rec((t) => {
        const layers = (map.layers ?? []) as { states?: unknown[] }[];
        t.resource('layers', layers.length);
        t.resource('states', layers.reduce((n, l) => n + (l.states?.length ?? 0), 0));
        t.resource('parameters', map.parameters?.length ?? 0);
        t.resource('findings', map.findings?.length ?? 0);
        t.resource('bytes', statSync(abs, { throwIfNoEntry: false })?.size ?? 0);
        t.resource('parseErrors', layers.length === 0 ? 1 : 0); // no layers: empty or unreadable
        t.addEval({ key: 'parseErrors', value: 0, condition: 'more', label: 'no layers parsed' });
      });
      /**
       * AN EMPTY ANSWER MUST SAY WHICH EMPTY IT IS.
       *
       * `{"parameters": [], "layers": [], "findings": []}` is 115 bytes that mean either "this
       * controller genuinely has no states" or "the parser did not understand this file", and the
       * reader cannot tell them apart without going to the raw YAML — which is the round trip this
       * tool exists to remove. Reported verbatim on PointingHand.controller.
       *
       * The distinction is not decidable from the parse (that is the whole problem), so the note does
       * not claim one: it names both readings and the one command that settles it.
       */
      if ((map.layers?.length ?? 0) === 0) {
        return JSON.stringify({
          ...map,
          note: 'No layers parsed. Either this controller really is empty — a fresh asset, or an override '
            + 'controller whose states live in its parent — or its layout is one this reader does not '
            + 'handle. The raw file settles it — `read_file <path> offset=1`, which is the one form '
            + 'that is not routed back here: a real state machine has `AnimatorStateMachine:` '
            + 'documents in the YAML, each under its own `--- !u!1107` header.',
        }, null, 2);
      }
      return JSON.stringify(map, null, 2);
    },
  };
