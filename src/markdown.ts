/**
 * Markdown → blessed tags converter.
 *
 * Converts common markdown to blessed's tag format:
 *   **bold**     → {bold}bold{/bold}
 *   *italic*     → {underline}italic{/underline}  (terminals fake italic with underline)
 *   `code`       → {#61AFEF-fg}code{/}
 *   ```blocks``` → indented, colored
 *   # headings   → bold + colored
 *   - lists      → preserved with indent
 *
 * All colors come from the active theme (src/ui/theme.ts) — nothing hardcoded here.
 *
 * Two entry points: `renderMarkdown` for the main chat transcript (one logical line in → one styled
 * line out, no rewrapping — the chat box's own scroll handles overflow). `renderMarkdownWrapped` for
 * FIXED-WIDTH contexts (the permission dialog's `body`, a QA card's body lines) that must word-wrap —
 * a model's own prose routinely carries full markdown (headings, bold, bullets), and before this
 * existed those contexts only ever showed it raw (literal `**`/`###`/`*`), because wrapping already-
 * tagged text risks splitting a `{tag}` across the wrap boundary and corrupting the whole render.
 */

import { theme } from './ui/theme.js';

/** blessed's escape syntax is {open}/{close} — NOT backslashes (those render literally). Applied to
 *  every ordinary prose line before any markdown-generated tag is added, so a `{`/`}` the MODEL wrote
 *  (JSON in an unfenced example, a stray brace) can never be mistaken for one of ours. */
function escapeTags(text: string): string {
  return text.replace(/[{}]/g, (m) => (m === '{' ? '{open}' : '{close}'));
}

export function renderMarkdown(text: string): string {
  const lines = text.split('\n');
  const result: string[] = [];
  let inCodeBlock = false;
  let codeBlockLang = '';

  for (const rawLine of lines) {
    // Code block toggle
    if (rawLine.trimStart().startsWith('```')) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        codeBlockLang = rawLine.trimStart().slice(3).trim();
        result.push(`{${theme.mdCodeFrame}-fg}  ┌─${codeBlockLang ? ' ' + codeBlockLang + ' ' : ''}──{/}`);
        continue;
      } else {
        inCodeBlock = false;
        result.push(`{${theme.mdCodeFrame}-fg}  └────{/}`);
        continue;
      }
    }

    // Inside code block — no markdown processing, just color
    if (inCodeBlock) {
      result.push(`{${theme.mdCode}-fg}  │ ${escapeTags(rawLine)}{/}`);
      continue;
    }

    // Every OTHER branch below inserts its own legitimate tags, so raw `{`/`}` in the model's own
    // text is escaped once, up front — never after, which would mangle tags this function just added.
    const line = escapeTags(rawLine);

    // Headings
    const h1 = line.match(/^#\s+(.+)/);
    if (h1) {
      result.push(`{bold}{${theme.mdH1}-fg}${h1[1]}{/}`);
      continue;
    }
    const h2 = line.match(/^##\s+(.+)/);
    if (h2) {
      result.push(`{bold}{${theme.mdH2}-fg}${h2[1]}{/}`);
      continue;
    }
    const h3 = line.match(/^###\s+(.+)/);
    if (h3) {
      result.push(`{bold}{${theme.mdH3}-fg}${h3[1]}{/}`);
      continue;
    }

    // Horizontal rules
    if (/^---+$/.test(line.trim())) {
      result.push(`{${theme.mdRule}-fg}────────────────────────────────{/}`);
      continue;
    }

    // Apply inline formatting
    result.push(inlineFormat(line));
  }

  // Close unclosed code block
  if (inCodeBlock) {
    result.push(`{${theme.mdCodeFrame}-fg}  └────{/}`);
  }

  return result.join('\n');
}

/** Inline-only formatting (bold/italic/inline-code/bullet-prefix) — no heading/code-block handling,
 *  no `{}`-escaping (the caller is expected to have already escaped raw text — see `escapeTags`).
 *  Exported so other fixed-line contexts (a QA card's body lines, already one-per-line) can apply the
 *  same styling without going through the line-splitting/code-block machinery above. */
export function inlineFormat(line: string): string {
  let out = line;

  // Inline code: `code` → colored (must be done before bold/italic to avoid conflicts)
  out = out.replace(/`([^`]+)`/g, `{${theme.mdInlineCode}-fg}$1{/}`);

  // Bold: **text** → {bold}text{/bold}
  out = out.replace(/\*\*(.+?)\*\*/g, '{bold}$1{/bold}');

  // Italic: *text* → {underline}text{/underline} (but not inside already-processed bold)
  out = out.replace(/(?<!\*)\*([^*]+?)\*(?!\*)/g, '{underline}$1{/underline}');

  // List items: - or * at start
  out = out.replace(/^(\s*)[*-]\s/, '$1• ');

  // Numbered lists: preserve as-is

  return out;
}

/**
 * A fenced code block, held as RAW lines until output. Distinct from a prose line (a `string`) so the
 * output loop frames it instead of word-wrapping it: `wrapPlain` splits on whitespace, which collapsed
 * every indent and reflowed the code like a paragraph — the "code blocks render wrong in ayin's answers"
 * bug, live since the transcript moved onto this renderer. Raw, not pre-escaped, because a long line is
 * hard-split here, and splitting an escaped line could cut `{open}` in half and corrupt the tag stream.
 */
interface CodeBlock {
  code: true;
  lang: string;
  /** The fence that opened it — three backticks or three tildes — so only the same kind closes it. */
  fence: string;
  lines: string[];
}

/** `  │ ` — the frame's left edge plus gutter; a code line gets the rest of the width. */
const CODE_GUTTER = 4;

/**
 * A code line cut to fit, never word-wrapped: indentation is meaning in code. Continuations carry a
 * `↪` so a wrapped line reads as one line, not two statements.
 */
function splitCode(line: string, width: number): string[] {
  const room = Math.max(8, width - CODE_GUTTER);
  const expanded = line.replace(/\t/g, '    ');
  if (expanded.length <= room) return [expanded];
  const parts = [expanded.slice(0, room)];
  for (let i = room; i < expanded.length; i += room - 2) parts.push(`↪ ${expanded.slice(i, i + room - 2)}`);
  return parts;
}

/**
 * Markdown, word-wrapped to a fixed `width` — the chat transcript, the permission dialog's `body` and
 * other fixed-column contexts. `wrapPlain` (word-wrapping) runs BEFORE any blessed tag is added —
 * wrapping already-tagged text risks splitting a `{tag}` mid-sequence, corrupting the entire render
 * (this is `wrapPlain`'s own documented reason for existing). So the pipeline is: strip line-START
 * markers (`#`/`##`/`###` heading, `-`/`*` bullet — safe, since they only ever affect where a
 * paragraph begins, never mid-line wrapping) → wrap the still-plain paragraph text (inline markers like
 * `**`/`` ` `` are ordinary characters to the wrapper, so they travel with their surrounding words
 * intact in the overwhelmingly common case of a span shorter than one wrapped line) → apply
 * `inlineFormat` to each ALREADY-WRAPPED line independently, then bold the whole paragraph if it was a
 * heading. Fenced code bypasses all of that: framed, indentation kept, long lines hard-split.
 *
 * KNOWN, ACCEPTED DEGRADATION: a bold/code span itself longer than one wrapped line loses its styling
 * on the line where it's split (the closing marker isn't there yet) rather than corrupting the tag
 * stream.
 */
export function renderMarkdownWrapped(text: string, width: number, wrap: (s: string, w: number) => string[]): string[] {
  const headingParagraphs = new Set<number>();
  const prepared: Array<string | CodeBlock> = [];
  let block: CodeBlock | null = null;

  for (const rawLine of text.split('\n')) {
    const fence = rawLine.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (!block) {
        block = { code: true, fence: fence[1][0].repeat(3), lang: fence[2].trim(), lines: [] };
        prepared.push(block);
        continue;
      }
      // Only the same kind of fence closes, with nothing after it — `~~~` inside a backtick block is
      // content, and so is a fence carrying a language (an opener, not a closer) written inside one.
      if (fence[1].startsWith(block.fence) && !fence[2].trim()) { block = null; continue; }
    }
    if (block) {
      block.lines.push(rawLine);
      continue;
    }
    const line = escapeTags(rawLine);
    const heading = line.match(/^(#{1,3})\s+(.+)/);
    if (heading) {
      headingParagraphs.add(prepared.length);
      prepared.push(heading[2]);
      continue;
    }
    const bullet = line.match(/^(\s*)[*-]\s+(.+)/);
    if (bullet) {
      prepared.push(`${bullet[1]}• ${bullet[2]}`);
      continue;
    }
    if (/^---+$/.test(line.trim())) {
      prepared.push('────────');
      continue;
    }
    prepared.push(line);
  }
  // An unclosed fence — the normal state of a reply still STREAMING — renders as the block it will be,
  // rather than flashing the code as prose until the closing fence arrives.

  const out: string[] = [];
  prepared.forEach((para, i) => {
    if (typeof para !== 'string') {
      const label = para.lang ? ` ${escapeTags(para.lang)} ` : '';
      out.push(`{${theme.mdCodeFrame}-fg}  ┌─${label}──{/}`);
      for (const raw of para.lines) {
        for (const piece of splitCode(raw, width)) out.push(`{${theme.mdCodeFrame}-fg}  │{/} {${theme.mdCode}-fg}${escapeTags(piece)}{/}`);
      }
      out.push(`{${theme.mdCodeFrame}-fg}  └────{/}`);
      return;
    }
    const wrapped = wrap(para, width).map(inlineFormat);
    if (headingParagraphs.has(i)) out.push(...wrapped.map((l) => `{bold}${l}{/bold}`));
    else out.push(...wrapped);
  });
  return out;
}
