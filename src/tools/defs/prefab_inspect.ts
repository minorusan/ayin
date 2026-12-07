import type { Tool } from '../base.js';
import { existsSync, statSync } from 'node:fs';
import { toolCallTrace, toolTrace, type ToolTrace } from '../runtime.js';
import { resolveAgainstCwd } from '../lib.js';
import { buildPrefabMap, isInspectable } from '../../prefab/map.js';
import { renderPrefabTree, renderPrefabAt } from '../../prefab/render.js';
import { projectRootFor } from '../../prefab/edit.js';
import type { ObjectMap } from '../../prefab/map.js';
import { resolveProject } from '../explore/index.js';

/** Tracing never throws into the tool. */
const rec = (f: (t: ToolTrace) => void): void => { try { f(toolCallTrace()); } catch { /* ignore */ } };

const countNodes = (os: ObjectMap[]): { nodes: number; components: number } =>
  os.reduce((a, o) => {
    const c = countNodes(o.children);
    return { nodes: a.nodes + 1 + c.nodes, components: a.components + o.components.length + c.components };
  }, { nodes: 0, components: 0 });

export const tool: Tool = {
    name: 'prefab_inspect',
    projects: ['unity'],
    icon: '🔬',
    description:
      'READ a Unity .prefab, .unity scene or .asset as a STRUCTURED MAP instead of raw YAML. Called with just '
      + 'a path it returns the HIERARCHY: every GameObject, the components on each with their real class names, '
      + 'and every asset reference RESOLVED from its guid to what it points at ("TMP_FontAsset named '
      + 'Montserrat-SemiBold SDF.asset at Assets/TextMesh Pro/…"). Nested prefab instances are expanded with their '
      + 'overrides. THEN PASS `at` to open ONE node in full: at="GameOverLayer/Panel/RectTransform" prints every '
      + 'property of that RectTransform, at="GameOverLayer/Panel" prints that subtree. Read the hierarchy first, '
      + 'then ask for the node you want — do NOT dump the whole file with scalars=true to reach one component. '
      + 'Use this instead of read_file for any Unity asset: a prefab names nothing it depends on — every edge in '
      + 'it is a 32-hex guid — so reading the file text tells you the numbers and not the wiring. Read-only.',
    parameters: [
      { name: 'path', type: 'string', description: 'The .prefab, .unity or .asset file. Absolute, or relative to the cwd.', required: true },
      { name: 'at', type: 'string', description: 'A node inside the file, as a path of GameObject names ending in an optional component: "GameOverLayer/Panel/RectTransform" for that component\'s every property, "GameOverLayer/Panel" for that subtree. Omit it for the whole hierarchy.', required: false },
      { name: 'depth', type: 'string', description: 'How many nested-prefab levels to expand. Default 3, 0 keeps it to this file.', required: false },
      { name: 'format', type: 'string', description: 'tree (default — the hierarchy) or json (the full map, every property of every component; large).', required: false },
      { name: 'scalars', type: 'string', description: 'tree only: true also prints plain scalars on EVERY component. Prefer `at` — this is the whole file.', required: false },
      { name: 'properties', type: 'string', description: 'With `at` on a component: only these properties, comma-separated. Matched as substrings, so "fontSize" finds m_fontSize and m_fontSizeBase. Omit for all of them.', required: false },
    ],
    slash: {
      command: 'prefab',
      param: 'path',
      usage: '/prefab <path to .prefab|.unity|.asset> — the hierarchy, its components and what each reference points at',
      defaults: { format: 'tree' },
      overlay: true,
    },
    async execute(params) {
      if (!params.path) return 'Error: path required';
      const abs = resolveAgainstCwd(params.path.trim());
      if (!existsSync(abs)) return `Error: file not found: ${abs}`;
      if (!isInspectable(abs)) {
        /**
         * A .controller IS INSPECTABLE, just not by this reader — so hand it over rather than refuse.
         *
         * Reported as a pair of misses in one session: prefab_inspect turned a `.controller` away by
         * extension, the caller went to animator_inspect, and that failed too (the CRLF parse bug, now
         * fixed). Two tools that between them read every Unity asset, and neither passed the file to
         * the other. Refusing by extension is right; ending there is not, when the tool that does read
         * it is one call away and the caller has no way to know that from the error.
         */
        if (abs.toLowerCase().endsWith('.controller')) {
          const { tool: animator } = await import('./animator_inspect.js');
          return `${params.path} is an AnimatorController — animator_inspect reads it, and this is that:\n\n`
            + `${await animator.execute({ path: abs })}`;
        }
        return `Error: ${abs} is not a .prefab, .unity or .asset. Those three share Unity's YAML dialect; anything else is a different format.`;
      }
      // The project root decides where guids are looked up, so a wrong root means every reference reads as
      // missing. Unity's own markers first, then explore's walk-up as the fallback.
      const root = projectRootFor(abs) || resolveProject(abs).root;
      const depth = params.depth === undefined ? 3 : Math.max(0, Math.min(8, Number(params.depth) || 0));
      const phase = toolTrace('parse', { attrs: { depth } });
      let map: Awaited<ReturnType<typeof buildPrefabMap>>;
      try {
        map = await buildPrefabMap(abs, { root, depth });
      } finally {
        phase.release();
      }
      rec((t) => {
        const n = countNodes(map.roots);
        t.resource('nodes', n.nodes);
        t.resource('components', n.components + map.loose.length);
        t.resource('bytes', statSync(abs, { throwIfNoEntry: false })?.size ?? 0);
        t.resource('documents', map.documents);
        t.resource('unresolved', map.unresolved.length); // guids no file in the project answers to
        t.addEval({ key: 'unresolved', value: 0, condition: 'more', label: 'unresolved guids' });
      });

      // `at` ANSWERS A QUESTION; the default answers "what is in here". It wins over `format` because
      // asking for one node and being handed the file is the behaviour this parameter exists to remove.
      if (params.at && params.at.trim()) {
        const only = String(params.properties ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        return renderPrefabAt(map, params.at.trim(), only);
      }

      /**
       * THE HIERARCHY IS THE DEFAULT, and JSON is what you ask for.
       *
       * It was the other way round: the agent got `JSON.stringify(map)` unless it said otherwise. On a
       * 45-object popup that is 2,586,026 characters over 45,310 lines — every property of every
       * component, most of them Unity bookkeeping, none of it readable and all of it clipped long before
       * it reached the model. The same file as a tree is 332 lines. A model that cannot see the shape
       * cannot ask for a part, so it reached for `scalars=true` and got 69,141 characters instead of
       * the four numbers it wanted. Shape first, then `at`.
       */
      if ((params.format ?? 'tree').toLowerCase() === 'json') return JSON.stringify(map, null, 2);
      return renderPrefabTree(map, { everything: params.scalars === 'true' });
    },
  };
