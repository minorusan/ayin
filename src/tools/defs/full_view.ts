import type { Tool } from '../base.js';
import { getSessionArtifacts, readArtifact } from '../../artifacts.js';
import { tokenCount } from '../../tokenizer.js';
import { activeContextTokens } from '../../llm/manager.js';
import { toolCallTrace } from '../runtime.js';

const BUDGET_SHARE = 0.4;
const CONTEXT_FALLBACK = 16384;

export const tool: Tool = {
  name: 'full_view',
  icon: '▦',
  description: 'Return results from the call list whole, by id, with the task restated. Use when the list holds what the task needs and you are ready to decide or edit. Holds about 40% of your context window; a result that does not fit is named with its size so you can narrow it and ask again.',
  parameters: [
    { name: 'ids', type: 'string', description: 'Result ids from the call list, space or comma separated, e.g. "t3 t7"', required: true },
  ],
  async execute(params) {
    const c = toolCallTrace();
    c.addEval({ key: 'missing', value: 0, condition: 'more', label: 'unknown result ids' });
    c.addEval({ key: 'overBudget', value: 0, condition: 'more', label: 'results did not fit' });
    const ids = parseIds(params.ids ?? '');
    if (!ids.length) return 'Error: ids required, e.g. t3 t7';
    const out = renderFullView(ids);
    c.resource('requested', ids.length);
    c.resource('missing', /Unknown ids: ([^.]*)\./.exec(out)?.[1].split(',').length ?? 0);
    c.resource('overBudget', /^Did not fit/m.test(out) || out.includes('Did not fit —') ? 1 : 0);
    return out;
  },
};

export function parseIds(raw: string, bareNumbers = true): string[] {
  const re = bareNumbers ? /\bt?\d{1,4}\b/g : /\bt\d{1,4}\b/g;
  return [...new Set((raw.match(re) ?? []).map((x) => (x.startsWith('t') ? x : `t${x}`)))];
}

export function renderFullView(ids: string[], share = BUDGET_SHARE): string {
  {
    const all = getSessionArtifacts();
    const budget = Math.floor((activeContextTokens() || CONTEXT_FALLBACK) * share);
    let spent = 0;
    const shown: string[] = [];
    const missing: string[] = [];
    const over: string[] = [];
    for (const id of ids) {
      const a = all.find((x) => x.id === id);
      if (!a) { missing.push(id); continue; }
      const text = readArtifact(a);
      const n = tokenCount(text);
      if (spent + n > budget) { over.push(`${id}  ${a.tool}(${a.params})  ${n} tokens`); continue; }
      spent += n;
      shown.push(`### ${id} — ${a.tool}(${a.params})  [${n} tokens]\n${text}`);
    }
    const notes: string[] = [];
    if (missing.length) notes.push(`Unknown ids: ${missing.join(', ')}.`);
    if (over.length) {
      notes.push(`Did not fit — the full view holds ${budget} tokens and ${spent} are used:\n${over.join('\n')}\n`
        + 'Narrow these (read_file offset/limit or around=, structure=true then expand_method, a tighter grep) and ask again.');
    }
    const out = [...shown, ...notes].join('\n\n');
    return out || 'Error: nothing to show';
  }
}
