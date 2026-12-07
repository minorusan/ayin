import { existsSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Tool } from '../base.js';
import { toolCallTrace, toolLog, toolOpenInEditor, toolReport, toolTrace, toolWorkDir } from '../runtime.js';
import { buildDepMap, DEFAULT_DEPTH } from '../../depmap/index.js';
import { writeDesign } from '../../depmap/design.js';
import { buildDesign, naamahAvailable } from '../../naama/index.js';

/** `RewardService.cs, IRewardService.cs` and `["a.cs","b.cs"]` are both what a model sends. */
function splitPaths(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map(String).map((s) => s.trim()).filter(Boolean);
    } catch { /* not JSON after all — fall through to the separator split */ }
  }
  return trimmed.split(/[,\n]/).map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}

export const tool: Tool = {
  name: 'map_dependencies',
  icon: '🕸',
  description: '',
  parameters: [
    { name: 'files', type: 'string', description: 'The start file(s) — one path, or several separated by commas. All must be the same language.', required: true },
    { name: 'depth', type: 'string', description: `How many hops OUT from the start files to follow, default ${DEFAULT_DEPTH}. Base classes and interfaces ignore this and are always followed to the end.`, required: false },
    { name: 'render', type: 'string', description: 'Set to 0 to write the design files without building the page.', required: false },
  ],
  async execute(params) {
    const c = toolCallTrace();
    c.addEval({ key: 'capped', value: 0, condition: 'more', label: 'graph capped (subset)' });
    c.addEval({ key: 'ambiguous', value: 0, condition: 'more', label: 'ambiguous types' });
    c.addEval({ key: 'failed', value: 0, condition: 'more', label: 'dependency walk failed' });
    if (!params.files) return 'Error: files required — the path(s) to start from';
    const seeds = splitPaths(params.files);
    if (!seeds.length) return 'Error: files required — the path(s) to start from';

    const askedDepth = parseInt(params.depth ?? '', 10);
    let result;
    const walk = toolTrace('depmap');
    try {
      result = await buildDepMap(seeds, { depth: Number.isFinite(askedDepth) ? askedDepth : undefined });
      walk.release({ types: result.doc.types.length, edges: result.doc.edges.length });
    } catch (e) {
      walk.fail(e instanceof Error ? e.message : String(e));
      walk.release({}, 'error');
      c.resource('failed', 1);
      return `Error: ${e instanceof Error ? e.message : String(e)}`;
    }
    c.set('language', result.language);
    c.resource('types', result.doc.types.length);
    c.resource('edges', result.doc.edges.length);
    c.resource('domains', result.doc.domains.length);
    c.resource('depth', result.depth);
    c.resource('capped', result.capped ? 1 : 0);
    c.resource('ambiguous', result.ambiguous.length);
    c.resource('boundary', result.boundary.length);
    toolReport(`map_dependencies · ${result.language} · ${result.doc.types.length} type(s) across ${result.doc.domains.length} assembly(ies)`);

    /**
     * A DESIGN DIRECTORY, NOT A .puml. `naamah build` reads the design files straight, so the graph
     * ayin already has never passes through PlantUML — which also keeps the assembly name intact:
     * PlantUML nests a package on its dots, and `…Rewards.SolitaireStreak` and `…GameModes
     * .SolitaireStreak` both came out as a leaf box labelled "SolitaireStreak".
     */
    const dir = join(toolWorkDir('diagrams'), `${
      seeds.map((s) => basename(s).replace(/\.[^.]+$/, '')).join('-').toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 48) || 'depmap'
    }-deps`);
    mkdirSync(dir, { recursive: true });
    const lang = result.language === 'csharp' ? 'cs' : 'ts';
    writeDesign(result.doc, dir, lang);

    let page = '';
    let built = '';
    if (params.render !== '0' && naamahAvailable()) {
      const render = toolTrace('render');
      try { built = await buildDesign(dir); } finally { render.release(); }
      const candidate = join(dir, `${basename(dir)}.html`);
      if (!/^Cannot build|^naamah failed/.test(built) && existsSync(candidate)) page = candidate;
    }
    c.resource('rendered', page ? 1 : 0);
    const opened = page ? await toolOpenInEditor(page) : false;
    toolLog().info('depmap_built', {
      language: result.language, types: String(result.doc.types.length),
      edges: String(result.doc.edges.length), domains: String(result.doc.domains.length),
      depth: String(result.depth),
    });

    const lines = [
      `${result.doc.title}`,
      `${result.doc.types.length} type(s) · ${result.doc.edges.length} edge(s) · ${result.doc.domains.length} assembly(ies) · from ${result.seeds.join(', ')}`,
      '',
    ];
    /**
     * NAME THE REFERENCES THAT ARE ON THE PAGE, COUNT THE REST.
     *
     * `Core` declares forty-six, and printing all of them buried the eight types the walk actually
     * found under a paragraph of assembly names — reported as "a wall". The references worth reading
     * here are the ones this graph also drew, because those are the edges the picture explains; the
     * others are true and irrelevant to this question. The remainder is COUNTED rather than dropped,
     * since "references these two" and "references these two of forty-six" are different facts and
     * the second one is the one about coupling.
     */
    const drawn = new Set(result.doc.domains.map((d) => d.name));
    for (const d of result.doc.domains) {
      const here = d.references.filter((r) => drawn.has(r));
      const rest = d.references.length - here.length;
      const refs = d.references.length === 0 ? 'references NOTHING'
        : here.length === 0 ? `references ${d.references.length}, none of them drawn here`
          : `references ${here.join(', ')}${rest ? ` (+${rest} not on this graph)` : ''}`;
      const held = result.doc.types.filter((t) => t.domain === d.name).map((t) => t.name);
      lines.push(`  ${d.name} — ${refs}${d.sealed ? ' · no engine references' : ''}`);
      lines.push(`      ${held.join(', ')}`);
    }
    if (result.boundary.length) {
      lines.push('', `drawn but NOT expanded — the walk stopped at depth ${result.depth}: ${result.boundary.join(', ')}`,
        'Raise depth, or start again from one of these, to open them.');
    }
    if (result.ambiguous.length) {
      lines.push('', `AMBIGUOUS — more than one file declares these and the assembly did not settle it, so no edge was drawn: ${result.ambiguous.join(', ')}`);
    }
    if (result.capped) {
      lines.push('', 'The node cap stopped the walk: this graph is a SUBSET, not the whole picture. Lower depth or pick a narrower start file.');
    }
    /**
     * NAME THE PAGE EVEN WHEN IT WAS NOT BUILT, and name it exactly.
     *
     * With `render=0` the reply said "not built" and stopped, so the caller went looking for the page
     * by guessing — `Toaster.html`, `page.html` — and `look` refused both, twice, after the same reply
     * had just confirmed the design directory exists with seven files in it. The path is known either
     * way: it is derived from the directory, not discovered by building. A tool that knows an address
     * and withholds it is asking the caller to guess at something it could have said.
     */
    const target = join(dir, `${basename(dir)}.html`);
    lines.push('', `design: ${dir}/  (${result.doc.types.length} file(s), one per type)`);
    lines.push(page
      ? `page:   ${page}${opened ? ' (opened)' : ''}`
      : `page:   ${target} — NOT built${built ? ` (${built})` : ' (render=0)'}. `
        + `Call again without render=0 to build it.`);
    lines.push('', 'Every type, member and assembly above was read from the files — nothing here was inferred.');
    return lines.join('\n');
  },
};
