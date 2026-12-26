import { isAbsolute, resolve } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import type { Tool } from '../base.js';
import { toolCallTrace } from '../runtime.js';
import { isImagePath, preprocessImage, addPendingImage } from '../../image.js';

/**
 * EYES. The agent renders something and then actually looks at it.
 *
 * Measured across 20 real runs: bugs whose symptom is computational got an edit 12/13 times;
 * bugs whose symptom is a rendered artefact — a plot, a PDF, a UML diagram — got one 1/6, and the
 * misses were spread evenly across plotting and documentation tooling. One of them had the correct
 * root cause and the correct one-line fix
 * written out, and refused to apply it: "Unconfirmed: I did not run the LaTeX build to verify the exact
 * rendered output."
 *
 * It was right to refuse. It had no way to check. The transports already ship a pending image queue —
 * nothing in an agent turn ever put anything in that queue. This does.
 *
 * The image is not returned as text; it rides on the NEXT model call, which is how the runtime's image
 * channel works on every provider. So the reply here is a receipt and the picture arrives with it.
 */
const MAX_BYTES = 12 * 1024 * 1024;

/**
 * Below this scale the text of an ordinary page cannot be read. Measured: a full-page screenshot went from
 * 1280x3575 to 321x896, was judged "renders well", and had raw `**` markers in its largest paragraph.
 */
const READABLE_SCALE = 0.6;

/** What a shrunk picture can and cannot show, or '' when it arrived close to its own size. */
export function shrunkNote(origDims: string, outDims: string): string {
  const [from, to] = [origDims, outDims].map((d) => Number(/^\d+/.exec(d)?.[0]));
  if (!from || !to || to / from >= READABLE_SCALE) return '';
  return `It was shrunk to ${Math.round((100 * to) / from)}%: you can judge the layout, not the text or the details. `
    + 'For those, capture one screen at a time (or crop) and look at that. ';
}

export const tool: Tool = {
  name: 'look',
  icon: '👁',
  description:
    'Look at an image file — a rendered plot, a screenshot, a page converted to PNG. The image is shown to you on your NEXT turn, and you judge it yourself. '
    + 'Use it to verify work whose result is visual: render the figure or convert the PDF page to PNG first, then look at it. '
    + 'PNG/JPEG/WebP/GIF only — convert a PDF page with something like `pdftoppm -png -r 100 -f 1 -l 1 in.pdf out`.',
  parameters: [
    { name: 'path', type: 'string', description: 'Path to an image file to look at', required: true },
  ],
  async execute(params) {
    const c = toolCallTrace();
    c.addEval({ key: 'refused', value: 0, condition: 'more', label: 'image not attached' });
    const raw = (params.path ?? '').trim();
    if (!raw) return 'Error: path required';
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(process.cwd(), raw);
    if (!existsSync(abs)) { c.resource('refused', 1); c.set('reason', 'notFound'); return `Error: no such file: ${raw}. Render it first, then look at it.`; }
    if (!statSync(abs).isFile()) return `Error: not a file: ${raw}`;
    // A PDF or SVG named here is the commonest miss — say what to do about it rather than just refusing.
    if (!isImagePath(abs)) {
      c.resource('refused', 1); c.set('reason', 'notImage');
      return `Error: ${raw} is not a raster image. Convert it first — a PDF page with `
        + `\`pdftoppm -png -r 100 -f 1 -l 1 ${raw} /tmp/page\`, an SVG with a renderer — then look at the PNG.`;
    }
    const bytes = statSync(abs).size;
    c.resource('bytes', bytes);
    if (bytes > MAX_BYTES) { c.resource('refused', 1); c.set('reason', 'tooBig'); return `Error: ${raw} is ${(bytes / 1048576).toFixed(1)} MB, over the ${MAX_BYTES / 1048576} MB limit. Render it smaller.`; }
    /**
     * ASK BEFORE ATTACHING, for the reason `read_file` documents: a model with no vision encoder does
     * not answer an image badly, it refuses the whole request — Ollama with HTTP 400 "Multimodal data
     * provided, but model does not support multimodal requests" — so the queued picture kills the NEXT
     * call and the operator reads a transport error instead of "this model cannot see".
     *
     * Lazy import: `llm/select` reaches the tool registry back through the provider runtime, and a
     * module-scope edge half-initializes whichever side the loader reaches first.
     */
    try {
      const { llmProvider } = await import('../../llm/select.js');
      const provider = await llmProvider();
      const sees = provider.vision ? await provider.vision() : null;
      if (sees === false) {
        c.resource('refused', 1); c.set('reason', 'noVision');
        const status = await provider.status();
        return `Error: the served model (${status.model ?? 'unknown'}) has no vision capability, so `
          + `${raw} cannot be shown to you — attaching it would fail the next call outright rather than `
          + `degrade it. Switch with \`/model <name>\` to a model that can see, then look again.`;
      }
      // `null` means the provider publishes no capabilities. Attach and let it refuse: vision must not
      // be disabled on behalf of a provider that cannot answer the question.
    } catch {
      // The CHECK failing is not the look failing. Carry on to the attach.
    }
    try {
      const img = await preprocessImage(abs);
      addPendingImage(img.base64);
      c.resource('outBytes', img.outBytes);
      c.set('format', img.format);
      return `Attached ${raw} (${img.origDims} → ${img.outDims}, ${img.format}, ${(img.outBytes / 1024).toFixed(0)} KB). `
        + shrunkNote(img.origDims, img.outDims)
        + `It travels with your next message only — later calls will not have it — so say what you expected, `
        + `then write down what it shows before you call anything else.`;
    } catch (err) {
      return `Error: could not read ${raw} as an image — ${err instanceof Error ? err.message : String(err)}`;
    }
  },
};
