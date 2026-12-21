/**
 * ChatLog — the scrollable message area + the thinking indicator line.
 *
 * Owns the message list and how each role renders. Content is bottom-anchored (padded to
 * the box height) so the newest message sits just above the input, chat-app style.
 * No mouse tracking (see screen.ts copy-paste contract); scrolling is PgUp/PgDn.
 */

import blessed from 'blessed';
import { inlineFormat, renderMarkdown, renderMarkdownWrapped } from '../../markdown.js';
import { wrapPlain } from '../../dialog.js';
import { NO_SCREEN, noopBox } from '../headless.js';
import { screen, render } from '../screen.js';
import { bleachTags, bleached, blend, theme } from '../theme.js';
import { ThinkingIndicator, type AgentState } from './thinking.js';
import { getGoal, onGoalChange } from '../../goal.js';
import { launchTip } from '../../help.js';

/**
 * Indentation, in one place so the transcript has a consistent left rhythm.
 * `GUTTER` aligns wrapped speaker text under its glyph; `TOOL_INDENT` is a tab-width step further in
 * for machine output (tool cards), which reads as subordinate instead of competing with the
 * conversation at the same margin.
 */
const GUTTER = '  ';
const TOOL_INDENT = '    ';

/**
 * THE TRANSCRIPT WRAPS ITSELF. Blessed cannot, because blessed does not know about the gutter.
 *
 * A box with `tags` wraps at its own edge, and every wrapped continuation line starts at column 0 —
 * while the line it continues started two to six columns in, behind the speaker glyph or TOOL_INDENT.
 * On a wide terminal a paragraph rarely reaches the edge and nobody notices. On a phone every
 * paragraph does, and the left margin alternates down the whole screen.
 *
 * So the width is computed here and every line type is wrapped to what is actually available before
 * its gutter goes on. `renderMarkdownWrapped` already existed for exactly this and was used only by
 * the dialog; the transcript was calling the unwrapped `renderMarkdown`.
 *
 * `screen.width - 3` is the box's usable width — the same figure the OBJECTIVE card computes: one
 * column of padding each side plus the scrollbar. Read at DRAW time, so a resize reflows (the screen's
 * `resize` handler already calls `redraw`).
 */
function usableCols(): number {
  return Math.max(12, Number(screen.width ?? 80) - 3);
}

/**
 * Hard-wrap PREFORMATTED text — tool output, code, JSON, diffs — continuation marked with a arrow.
 *
 * Deliberately not `wrapPlain`: that reflows on whitespace, which is right for prose and destroys an
 * aligned table or a diff. This only breaks a line genuinely too long to fit, and marks the break so a
 * continuation is not misread as a new record.
 */
/**
 * Hard-wrap a preformatted line, NEVER through the middle of a character.
 *
 * `slice()` cuts code UNITS, so an emoji \u2014 a surrogate pair \u2014 landing on the boundary was split in
 * half, and the two halves paint as replacement characters on separate rows. Cutting on code points
 * fixes that; a `[...line]` array is also the only honest thing to index when the line may contain
 * astral characters at all.
 *
 * THE BUDGET IS STILL CODE-UNIT LENGTH, on purpose, and it is not an oversight. The line arrives
 * carrying blessed tags (`{green-fg}\u2026{/}`) which occupy no cells, so the count already over-estimates
 * and this wraps earlier than it strictly must. Erring toward a shorter line is the safe direction \u2014
 * a line that stops before the edge cannot spill past it \u2014 and a surrogate pair counting 2 happens to
 * be exactly what a terminal paints for an emoji. Making the budget "accurate" would have to strip
 * tags first, which lengthens every line in the transcript: a layout change for every message, to
 * gain nothing this function needs.
 */
function wrapPre(line: string, width: number): string[] {
  const w = Math.max(8, Math.floor(width) || 8);
  if (line.length <= w) return [line];
  const cps = [...line];
  /** Take code points until their combined code-unit length would exceed `budget`. */
  const take = (from: number, budget: number): { text: string; next: number } => {
    let used = 0;
    let i = from;
    for (; i < cps.length; i++) {
      const size = cps[i].length;               // 2 for a surrogate pair, 1 otherwise
      if (used + size > budget) break;
      used += size;
    }
    return { text: cps.slice(from, i).join(''), next: i };
  };
  const first = take(0, w);
  const out: string[] = [first.text];
  for (let i = first.next; i < cps.length;) {
    const chunk = take(i, w - 2);
    // A budget too small for even one character would loop forever; take one and move on.
    if (chunk.next === i) {
      out.push('\u21B3 ' + cps[i]);
      i++;
      continue;
    }
    out.push('\u21B3 ' + chunk.text);
    i = chunk.next;
  }
  return out;
}
/**
 * How far mid-turn prose is washed toward `subtle`. Read on a real terminal against the answer above it:
 * enough that the eye goes to the answer first, not so much that the words have to be looked for.
 */
const INTERIM_BLEACH = 0.6;

/**
 * Does this tool message OPEN a card (the `⌕ tool · params` header) rather than continue one?
 *
 * Exported for `tool/check-tool-icons.mjs`. Nothing else calls it from outside — but the pairing it
 * guards (header format ↔ detector) is invisible when it breaks, so a gate has to be able to see it.
 */
export function startsToolCard(content: string): boolean {
  return TOOL_HEADER.test(content);
}

/**
 * A call header, by its SHAPE rather than by its glyph.
 *
 * This used to be `startsWith('▸')`, which was exact while every card opened with the same character.
 * Per-tool icons ended that: a `\u2315 grep …` header is still a header, and a detector keyed to one
 * glyph would have quietly stopped seeing them — costing the blank line before each card AND
 * misattributing the token-cost label, which skips a header and lands on the result (see `takeCost`).
 * Neither failure throws; both just look like the layout got worse.
 *
 * So the test is the markup only a header has: the tool colour, exactly one character, closed, then
 * the bold tool name. `formatToolCallForChat` is the sole producer, three lines below.
 */
// `u` AND `{1,2}`: `[^{}]` matches one UTF-16 code UNIT, so an emoji icon — a surrogate pair — stopped
// being recognised as a header the moment icons could be emoji. Two code points also covers a
// pictograph carrying a variation selector. Same fix, same reason, as `HEADLESS_TOOL_HEADER`.
const TOOL_HEADER = new RegExp(`^\\{${theme.tool.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-fg\\}[^{}]{1,2}\\{/\\} \\{bold\\}`, 'u');

/** OBJECTIVE card: label + how many wrapped rows of goal text it may grow to. */
const TITLE = 'OBJECTIVE';
const MAX_CARD_ROWS = 3;

/**
 * Put the goal in the TERMINAL TAB. With several ayin sessions open, the tab bar is the only place
 * you can tell them apart without switching — so the tab carries what this session is for, and
 * falls back to the bare name when there's no goal yet.
 *
 * blessed emits the OSC title sequence when `screen.title` is assigned. Some terminals only honour
 * it if the shell isn't rewriting the title on every prompt.
 */
function syncTerminalTitle(): void {
  if (NO_SCREEN) return;
  const goal = getGoal();
  try {
    screen.title = goal ? `ayin · ${goal.length > 60 ? `${goal.slice(0, 59)}…` : goal}` : 'ayin';
  } catch { /* a terminal that refuses the title is not worth an exception */ }
}

export type MessageRole = 'user' | 'assistant' | 'system' | 'tool';

export interface Message {
  role: MessageRole;
  content: string;
  /**
   * MID-TURN prose: what the model says on its way somewhere, not its answer.
   *
   * The pre-tool sentence ("let me check the mapper first") and the answer used to render identically —
   * same glyph, same margin, same white — so a turn with six tool calls put seven things on screen that
   * all looked like conclusions, and the actual conclusion was the one that happened to be last. This
   * is the same text, set one tab further in and paler: still readable, visibly on the way.
   */
  interim?: boolean;
  /**
   * What this message cost, in tokens, as the SERVER counted them — never an estimate.
   *
   * On a reply it is the call that produced it: the whole prompt the model read, and what it generated.
   * On a tool result it is what that result added to the next prompt, measured when the next call comes
   * back (see `TurnUsage.growth`). Absent means "not reported", which a reader must be able to tell from
   * zero — so nothing is printed rather than a 0.
   */
  cost?: string;
}

export class ChatLog {
  readonly box: blessed.Widgets.BoxElement;
  readonly indicator: ThinkingIndicator;
  private messages: Message[] = [];
  // Follow the live bottom until the user scrolls up. Once they do, NOTHING moves the view until
  // they scroll back to the bottom, press End, or type a character — every redraw (new message, goal
  // change, thinking-indicator tick) leaves it exactly where it was. See atBottom() for the rounding
  // bug that used to defeat this.
  private stick = true;

  constructor() {
    this.box = NO_SCREEN
      ? noopBox
      : blessed.box({
        parent: screen,
        top: 0, left: 0, right: 0, bottom: 4,
        scrollable: true, alwaysScroll: true,
        scrollbar: { style: { bg: 'grey' } },
        // NO mouse:true — keeps terminal-native text selection/copy working.
        tags: true,
        padding: { left: 1, right: 1, top: 0, bottom: 0 },
        style: { fg: theme.text, bg: theme.bg },
      });
    this.indicator = new ThinkingIndicator(() => this.redraw());
    onGoalChange(() => {
      this.redraw(); // the goal display lives in this box
      syncTerminalTitle(); // …and in the terminal tab, so the goal is readable from the tab bar
    });
    syncTerminalTitle();
  }

  /**
   * How the session goal is displayed. Switchable at runtime (`AYIN_GOAL_VIEW`) so the treatments
   * can be compared without a rebuild:
   *
   *   card       a bordered OBJECTIVE panel above the input        (default)
   *   watermark  a faint ᵍᵒᵃˡ line above every assistant turn
   *   both       card + watermark  ← what's on now
   *   line       the original one-line Unicode math-italic cursive
   *   off        no goal display (the terminal tab still carries it)
   */
  private goalView(): 'card' | 'watermark' | 'both' | 'line' | 'off' {
    const v = (process.env.AYIN_GOAL_VIEW ?? 'both').toLowerCase();
    return v === 'card' || v === 'watermark' || v === 'line' || v === 'off' ? v : 'both';
  }

  /** The original treatment: one cursive+dim line. blessed has no italic attribute (its attr model
   *  has no italic bit), so "cursive" is a Unicode Mathematical-Italic transform — a real slant with
   *  no terminal support needed. Truncated by RAW length (pre-transform) because each italic glyph
   *  is a surrogate pair, so String#length would over-count. */
  private goalLine(): string | null {
    const goal = getGoal();
    // Before a goal is set the line is dead space, so it carries one tip instead — chosen once per
    // launch, in the row the goal will occupy the moment there is one. This is the only place a
    // feature nobody has typed a slash for can introduce itself. Only the LINE does this: a tip in
    // the objective card or the per-turn watermark would be shouting, not offering.
    const raw0 = goal ? `Goal: ${goal}` : (() => { const t = launchTip(); return t ? `Tip: ${t}` : ''; })();
    if (!raw0) return null;
    const maxCols = Math.max(12, Number(screen.width ?? 80) - 3);
    let raw = raw0;
    if (raw.length > maxCols) raw = raw.slice(0, maxCols - 1) + '…';
    return ` {${theme.muted}-fg}${escapeBlessedTags(toItalic(raw))}{/}`;
  }

  /**
   * The OBJECTIVE card — a bordered panel just above the input. Sized to the goal (wrapped, up to
   * MAX_CARD_ROWS lines) and never wider than the chat, so a long goal grows the box instead of
   * being clipped mid-word.
   */
  private goalCard(): string[] {
    const goal = getGoal();
    if (!goal) return [];
    const avail = Math.max(24, Number(screen.width ?? 80) - 6);
    const inner = Math.min(avail, 76);
    const words = goal.split(/\s+/);
    const rows: string[] = [];
    let line = '';
    for (const w of words) {
      const word = w.length > inner ? w.slice(0, inner) : w;
      if (!line) line = word;
      else if (line.length + 1 + word.length <= inner) line += ` ${word}`;
      else { rows.push(line); line = word; }
      if (rows.length >= MAX_CARD_ROWS) break;
    }
    if (line && rows.length < MAX_CARD_ROWS) rows.push(line);
    if (!rows.length) return [];
    // Width is driven by the longest wrapped row, so a short goal gets a short card.
    const w = Math.max(...rows.map((r) => r.length), TITLE.length + 4);
    const frame = (s: string) => ` {${theme.accentDim}-fg}${s}{/}`;
    // Border arithmetic, spelled out because an off-by-one here is visible as a ragged card:
    // body is "│ " + w + " │" = w+4 cells, so the top must be "╭─ TITLE " (TITLE+3+1) + fill + "╮".
    const out = [frame(`╭─ ${TITLE} ${'─'.repeat(Math.max(0, w - TITLE.length - 1))}╮`)];
    for (const r of rows) {
      const pad = ' '.repeat(Math.max(0, w - r.length));
      out.push(`${frame('│')} {${theme.subtle}-fg}${escapeBlessedTags(r)}{/}${pad} ${frame('│').trim()}`);
    }
    out.push(frame(`╰${'─'.repeat(w + 2)}╯`));
    return out;
  }

  /** The watermark — a faint `ᵍᵒᵃˡ …` line above an assistant turn, so the anchor is visible at the
   *  moment of READING, not only while typing. One line, hard-truncated: it must never push the
   *  answer down the screen. */
  private goalWatermark(): string | null {
    const goal = getGoal();
    if (!goal) return null;
    const maxCols = Math.max(20, Math.min(Number(screen.width ?? 80) - 8, 72));
    const text = goal.length > maxCols ? `${goal.slice(0, maxCols - 1)}…` : goal;
    return `  {${theme.faint}-fg}ᵍᵒᵃˡ ${escapeBlessedTags(text)}{/}`;
  }

  add(role: MessageRole, content: string, interim = false): void {
    if (NO_SCREEN) {
      // Strip TUI markup here, at the one place headless output is written, rather than asking every
      // call site to know which mode it is in. The widget owns how a message looks; in headless, how
      // it looks is plain text.
      const plain = stripBlessedTags(content);
      if (role === 'assistant') process.stdout.write(plain + '\n');
      else process.stderr.write(`[${role}] ${plain}\n`);
      return;
    }
    const cost = this.takePendingCost(role, content);
    this.messages.push({ role, content, ...(interim ? { interim: true } : {}), ...(cost ? { cost } : {}) });
    this.redraw();
  }

  /**
   * The price of the call that just returned, waiting for the message it produced.
   *
   * PENDING, not retroactive: the usage is known when `generate` resolves, which is BEFORE the round's
   * reply is parsed and printed. The first version walked backwards from the end and found the previous
   * round's tool card, so every answer went unpriced — visible the first time it was painted in a real
   * terminal. Whatever this round prints next takes the label: an interim sentence, the answer, or the
   * tool-call card of a round that said nothing else.
   */
  private pendingCost: string | null = null;

  noteCost(label: string): void {
    this.pendingCost = label;
  }

  /**
   * Price the tool results of the PREVIOUS round, now that the next call has reported its prompt size.
   * Every unpriced result since the last call shares one measurement, so the label goes on the last of
   * them and says what it covers.
   */
  setLastToolCost(label: string): void {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role !== 'tool') { if (m.role === 'user') return; continue; }
      if (m.cost?.includes('into the prompt')) return;   // already priced
      // The round's own cost may already be here (the call that produced this result). Both facts belong
      // on one line: what the round cost, and what its result will cost every round after it.
      m.cost = m.cost ? `${m.cost} · ${label}` : label;
      this.redraw();
      return;
    }
  }

  /**
   * Who gets the pending price: the prose a round produced, or — when it produced none — the tool CALL
   * card, which is the round's only visible output. A tool RESULT never takes it: a result is priced by
   * what it adds to the next prompt (`setLastToolCost`), and the same round would otherwise be counted
   * twice on two adjacent lines.
   */
  private takePendingCost(role: MessageRole, content: string): string | null {
    if (!this.pendingCost) return null;
    // A tool card is TWO messages: the `▸ call` header and the result. The price goes on the RESULT, so
    // it prints under the card's footer with the growth measured next round — putting it on the header
    // wedged a line between a card's title and its body, which is where it first landed and read wrong.
    const takes = role === 'assistant' || (role === 'tool' && !startsToolCard(content));
    if (!takes) return null;
    const label = this.pendingCost;
    this.pendingCost = null;
    return label;
  }

  /**
   * Replace the last TOOL message in place — how a card shows progress while its tool is still running.
   *
   * Returns false when the last tool message is a card HEADER rather than a body, so the caller knows
   * it has to add one first. Without that distinction a live update would overwrite the
   * `<glyph> subagent · task=…` header line the reader needs to know which card they are looking at.
   * (Named, not pasted: `check-glyphs.mjs` scans this file and cannot tell a comment from a literal.)
   */
  updateLastTool(content: string): boolean {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i].role !== 'tool') continue;
      if (startsToolCard(this.messages[i].content)) return false;
      this.messages[i].content = content;
      this.redraw();
      return true;
    }
    return false;
  }

  updateLastAssistant(content: string): void {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i].role === 'assistant') {
        this.messages[i].content = content;
        this.redraw();
        return;
      }
    }
    this.add('assistant', content);
  }

  clear(): void {
    this.messages.length = 0;
    this.indicator.stop();
    this.redraw();
  }

  setAgentStatus(text: string): void {
    if (NO_SCREEN) return;
    this.indicator.setFromText(text);
  }

  setAgentState(state: AgentState, label?: string): void {
    if (NO_SCREEN) return;
    this.indicator.set(state, label);
  }

  setBottom(row: number): void {
    this.box.bottom = row;
  }

  /**
   * True when the view is at the live bottom — measured in LINES, never in percent.
   *
   * `getScrollPerc()` was the bug that made the transcript feel unscrollable. blessed computes it as
   * `childBase / (total - height)`, so on a long transcript one wheel notch is a fraction of a
   * percent: scrolling up three lines out of a thousand still reported 99.7, the `>= 99` test read
   * that as "at the bottom", follow stayed engaged, and the very next redraw — a thinking-indicator
   * tick, which happens several times a second — snapped the view back. The user could not out-scroll
   * the rounding. A line comparison has no threshold to be wrong about.
   *
   * Content that FITS counts as at-bottom: there is nothing to scroll, so follow should stay on.
   */
  private atBottom(): boolean {
    const b = this.box as unknown as { getScrollHeight?: () => number; childBase?: number; height?: number; iheight?: number };
    const viewH = Number(b.height ?? 0) - Number(b.iheight ?? 0);
    const total = b.getScrollHeight?.() ?? 0;
    if (total <= viewH) return true;
    return Number(b.childBase ?? 0) >= total - viewH;
  }

  /**
   * Scrolling UP disengages follow unconditionally and the view then STAYS put — no redraw may move
   * it again. Only arriving back at the true bottom re-engages, so live output resumes exactly when
   * the user has asked to see it and never a moment before.
   */
  private moveBy(delta: number, dir: 1 | -1): void {
    this.box.scroll(delta);
    this.stick = dir > 0 ? this.atBottom() : false;
    render();
  }

  scrollHalfPage(dir: 1 | -1): void {
    this.moveBy(dir * Math.floor((this.box.height as number) / 2), dir);
  }

  /** Line-granular scroll: Shift+↑/↓ moves one line, a wheel notch moves `lines`. */
  scrollLine(dir: 1 | -1, lines = 1): void {
    this.moveBy(dir * Math.max(1, lines), dir);
  }

  /** Is the view currently parked away from the bottom? The key router asks before snapping back,
   *  so an ordinary keystroke in an already-followed transcript costs no scroll work at all. */
  isScrolledUp(): boolean {
    return !this.stick;
  }

  /** Jump to the newest message and resume following live output. */
  scrollToBottom(): void {
    this.box.setScrollPerc(100);
    this.stick = true;
    render();
  }

  redraw(): void {
    if (NO_SCREEN) return;
    const chatHeight = Number(this.box.height ?? 20) - 1;
    const lines: string[] = [];

    // Every speaker gets a distinct left-edge anchor, so the eye can parse the transcript
    // by the gutter alone:
    //   ▌ bold        — the user (indigo bar)
    //   ◉ text        — ayin speaking (ayin = "eye"; accent glyph on the first line)
    //   ▸ │ ╰ cards   — tool calls (indented one step under the flow, amber frame)
    //   · subtle      — system notices (quiet, but still readable — see the note at the branch)
    // VERTICAL RHYTHM. A turn is prompt → tool cards → answer, and with everything one line apart it
    // read as one wall of text. A SPEAKER CHANGE earns a blank line (two before a user prompt, which
    // starts a new exchange); consecutive tool messages do NOT, because a call and its result are
    // separate messages that must stay one visually contiguous card.
    let prevRole: MessageRole | null = null;
    for (const msg of this.messages) {
      const speakerChanged = prevRole !== msg.role;
      prevRole = msg.role;

      if (msg.role === 'user') {
        lines.push('', ''); // a new exchange starts — the widest gap in the transcript
        // Wrapped like everything else: a pasted paragraph is the commonest long line on a phone,
        // and its continuation used to start at column 0 while the glyph sat two columns in.
        for (const line of wrapPlain(msg.content, usableCols() - 2)) {
          lines.push(`{${theme.accent}-fg}▌{/} {bold}${escapeBlessedTags(line)}{/bold}`);
        }
      } else if (msg.role === 'assistant' && msg.interim) {
        /**
         * ON THE WAY, NOT THE ANSWER: a tab in from the answer's margin (level with the tool cards it
         * introduces, because that is what it is about) and BLEACHED.
         *
         * Bleached, not flattened. The first version replaced every colour with one grey and rendered no
         * markdown, which threw away what the renderer had just worked out — a code fence, a heading and
         * an inline literal all came out identical, in the place a reader most needs a hint of structure.
         * Now the markdown IS rendered and every foreground colour is mixed toward the panel background
         * (`bleachTags`): the code blue stays recognisably the code blue, three-fifths of the way to the
         * paper. Hues survive, contrast does not — which is what bleach does to a printed page.
         */
        lines.push('');
        const rendered = renderMarkdownWrapped(msg.content, usableCols() - TOOL_INDENT.length - 2, wrapPlain);
        rendered.forEach((line, i2) => {
          const glyph = i2 === 0 ? `{${bleached(theme.accent, 0.5)}-fg}\u25E6{/} ` : '  ';
          lines.push(`${TOOL_INDENT}${glyph}{${bleached(theme.text, INTERIM_BLEACH)}-fg}${bleachTags(line, INTERIM_BLEACH)}{/}`);
        });
        if (msg.cost) lines.push(`${TOOL_INDENT}  {${bleached(theme.subtle, INTERIM_BLEACH)}-fg}${msg.cost}{/}`);
      } else if (msg.role === 'assistant') {
        lines.push('');
        // The goal watermark rides above the answer, so the anchor is in view while READING it.
        const view = this.goalView();
        if (view === 'watermark' || view === 'both') {
          const wm = this.goalWatermark();
          if (wm) lines.push(wm);
        }
        const rendered = renderMarkdownWrapped(msg.content, usableCols() - GUTTER.length, wrapPlain);
        rendered.forEach((line, i2) => {
          lines.push(i2 === 0 ? `{${theme.accent}-fg}◉{/} ${line}` : `${GUTTER}${line}`);
        });
        // The price, under the answer and quiet: the number is worth having on every message and worth
        // nobody's attention while reading one.
        if (msg.cost) lines.push(`${GUTTER}{${theme.subtle}-fg}${msg.cost}{/}`);
      } else if (msg.role === 'tool') {
        // Tool cards sit a tab in from the edge, so machine output is visibly subordinate to the
        // conversation rather than competing with it at the same margin.
        //
        // A card is TWO messages (the ▸ call, then the result+footer), so role alone can't tell a new
        // card from the tail of the current one — separating on every tool message would split cards
        // down the middle. The ▸ header is the card boundary: blank before it, nothing before a result.
        if (startsToolCard(msg.content)) lines.push('');
        // A diff card is wrapped by PAINTED width: its bands carry tags, and `wrapPre` would cut them.
        const wrap = isDiffCard(msg.content) ? wrapDiffLine : wrapPre;
        for (const raw of foldToolCard(msg.content).split('\n')) {
          for (const line of wrap(raw, usableCols() - TOOL_INDENT.length)) {
            lines.push(`${TOOL_INDENT}${line}`);
          }
        }
        if (msg.cost) lines.push(`${TOOL_INDENT}{${theme.subtle}-fg}${msg.cost}{/}`);
      } else {
        if (speakerChanged) lines.push(''); // system notices shouldn't crowd the answer above them
        // `subtle`, not `dim`. These were the quietest thing on screen by design, and it went too far:
        // dim is #59685f against a #0d1411 panel, which reads as black on a real terminal — the version
        // line, every `/set` confirmation and every "not configured, run X" instruction were all but
        // invisible. A notice nobody can read is not quiet, it is missing. Quietness comes from the `·`
        // gutter and the lack of a speaker glyph; it does not need to come from contrast too.
        // An `interim` notice (the end-of-turn timing line) is bleached like an interim reply: there to
        // be found, not to be read — every turn's chatter must not compete with the answer above it.
        const fg = msg.interim ? bleached(theme.subtle, INTERIM_BLEACH) : theme.subtle;
        wrapPlain(msg.content, usableCols() - GUTTER.length - 2).forEach((line, i) => {
          lines.push(`${GUTTER}{${fg}-fg}${i === 0 ? '· ' : '  '}${line}{/}`);
        });
      }
    }

    // The goal and the thinking indicator live at the very BOTTOM of the chat, just above the
    // input — goal first, indicator under it — so both stay in the user's eyeline.
    const view = this.goalView();
    const indicatorLine = this.indicator.line();
    const tail: string[] = [];
    // With no goal yet, the card renders nothing — so the tip line stands in for it under every
    // view that would have shown a goal. Without this the tip is invisible on the default view,
    // which is the only view almost anyone runs.
    if (view === 'card' || view === 'both') {
      const card = this.goalCard();
      if (card.length) tail.push(...card);
      else { const l = this.goalLine(); if (l) tail.push(l); }
    } else if (view === 'line') { const l = this.goalLine(); if (l) tail.push(l); }
    if (indicatorLine) tail.push(` ${indicatorLine}`);
    if (tail.length) lines.push('', ...tail);

    const padLines = Math.max(0, chatHeight - lines.length);
    const b = this.box as unknown as { childBase?: number; scroll?: (n: number) => void };
    const prevBase = b.childBase ?? 0; // the top visible line BEFORE content changes
    this.box.setContent([...Array(padLines).fill(''), ...lines].join('\n'));
    if (this.stick) {
      this.box.setScrollPerc(100); // following live → snap to newest
    } else {
      // Scrolled up: keep the user exactly where they were. Restore childBase DIRECTLY (not via
      // scrollTo, whose alwaysScroll math fought the user under frequent redraws) then clamp.
      b.childBase = prevBase;
      b.scroll?.(0);
    }
    render();
  }

  destroy(): void {
    this.indicator.destroy();
  }
}

// ── tool-result decoration ────────────────────────────────────────────

export function escapeBlessedTags(text: string): string {
  // blessed's escape syntax is {open}/{close} — NOT backslashes (those render literally).
  // Single pass so the '}' of an inserted '{open}' is never re-escaped.
  return text.replace(/[{}]/g, m => (m === '{' ? '{open}' : '{close}'));
}

/**
 * The inverse, for output that is NOT going to a blessed screen.
 *
 * Headless (`-p`) writes straight to stdout/stderr, but the strings it is handed were already
 * formatted for the TUI by `formatToolResultForChat` and friends at the call site. The result was raw
 * markup in a script's output — `{#eafff1-fg}{#173d2d-bg} + const int RED_PIN = 9; {/#173d2d-bg}{/}`
 * — and worse, every literal brace in the source code being written showed up as `{open}`/`{close}`,
 * so a C++ function body read as `void setup() {open} … {close}`. Anything parsing that output (a
 * script, `ayin watch`, a benchmark log) sees garbage. Found while reading a benchmark run's log.
 *
 * ORDER MATTERS. `{open}`/`{close}` are themselves tag-shaped, so they are lifted out to sentinels
 * before tags are stripped and restored afterwards — otherwise the brace-strip eats them and the code
 * loses its braces entirely, which is worse than the markup.
 */
export function stripBlessedTags(text: string): string {
  const OPEN = '\u0000AYIN_OPEN\u0000';
  const CLOSE = '\u0000AYIN_CLOSE\u0000';
  return text
    .replace(/\{open\}/g, OPEN)
    .replace(/\{close\}/g, CLOSE)
    // A style tag: `{bold}`, `{/}`, `{#aabbcc-fg}`, `{red-bg}`, `{/#aabbcc-bg}`. Never a bare `{`.
    .replace(/\{\/?[a-zA-Z#][\w#-]*\}|\{\/\}/g, '')
    .replace(new RegExp(OPEN, 'g'), '{')
    .replace(new RegExp(CLOSE, 'g'), '}');
}

/** Fake italic for a blessed TUI (which has no italic attribute — see docs): map ASCII letters
 *  to their Unicode Mathematical-Italic glyphs. Digits, spaces, and punctuation stay upright
 *  (Unicode has no italic digit block). Small 'h' is the one hole in the block — it lives at
 *  U+210E (ℎ, PLANCK CONSTANT) rather than the contiguous slot. Non-letters pass through, so
 *  the result is still safe to feed through escapeBlessedTags afterwards. */
/**
 * A `!<command>` passthrough, rendered so it cannot be mistaken for the agent talking.
 *
 * Everything here is BOLD on purpose: the operator asked for a visible difference, and the whole
 * point of the feature is that no model was involved — the output is the machine's own words, not
 * something an agent decided to tell you. Bold is the cheapest signal that carries across every
 * terminal (blessed has no italic bit, and colour alone is what every other card already uses).
 *
 * Output is escaped BEFORE the bold tags go on: a command that prints `{bold}` or a JSON blob full
 * of braces would otherwise be interpreted as markup and corrupt the panel.
 */
export function formatShellForChat(
  command: string,
  output: string,
  meta: { exitCode: number | null; ms: number; timedOut: boolean; cancelled: boolean },
): string {
  const lines: string[] = [];
  lines.push(`{${theme.tool}-fg}${'$'}{/} {bold}{${theme.text}-fg}${escapeBlessedTags(command)}{/${theme.text}-fg}{/bold}`);
  if (output) {
    for (const line of output.split('\n')) {
      lines.push(`{bold}{${theme.text}-fg}${escapeBlessedTags(line)}{/${theme.text}-fg}{/bold}`);
    }
  }
  const secs = (meta.ms / 1000).toFixed(1);
  const ok = meta.exitCode === 0 && !meta.timedOut && !meta.cancelled;
  const why = meta.cancelled ? 'cancelled' : meta.timedOut ? 'timed out' : `exit ${meta.exitCode ?? '?'}`;
  const colour = ok ? theme.ok : theme.err;
  const mark = ok ? '\u2713' : '\u2717';
  const tail = ok ? `${secs}s` : `${secs}s \u00b7 ${why}`;
  lines.push(`{${colour}-fg}${mark}{/} {${theme.muted}-fg}${tail}${output ? '' : ' \u00b7 no output'}{/}`);
  return lines.join('\n');
}

/**
 * The glyph a `#<query>` probe card opens with, and the reason the fold leaves it alone.
 *
 * Every other tool card is output the operator did not ask to read — a fold to five lines is exactly
 * right for a `read_file` nobody looks at unless it failed. A probe card is the opposite: its lines
 * ARE the answer to the only thing that was asked, there is no second message carrying the result,
 * and a fold would hide ranks 3–5 of a top-5 list. `foldToolCard` checks for this glyph first.
 */
const PROBE_GLYPH = '◈';   // ◈

/**
 * `#<query>` — the corpus's nearest chunks by cosine, as a card.
 *
 * Two lines per hit, and the SCORE IS PRINTED. This surface exists to be read as measurement rather
 * than as an answer: `0.81` and `0.52` look identical once rendered as a ranked list, and the gap
 * between them is the whole reason one of them is worth acting on. Cosine's relevant and irrelevant
 * bands sit close together, so the number is the only thing that distinguishes "found it" from
 * "these are the five least-unrelated things in the corpus".
 *
 * Header carries the population: five hits out of 40 vectors and five out of 4,000 are different
 * facts about the same list, and the one on screen is the one that was ranked.
 */
export function formatEmbedProbeForChat(probe: {
  query: string; model: string; searched: number; chunks: number; ms: number;
  hits: { score: number; chunk: { question: string; answer: string; domains: string[]; files: string[]; entity: { file: string } | null } }[];
}): string {
  const lines: string[] = [];
  lines.push(`{${theme.tool}-fg}${PROBE_GLYPH}{/} {bold}#${escapeBlessedTags(probe.query)}{/bold}`);
  lines.push(`{${theme.muted}-fg}${probe.model} · ${probe.hits.length} of ${probe.searched} vector(s)`
    + ` · ${probe.chunks} chunk(s) · ${(probe.ms / 1000).toFixed(1)}s{/}`);

  if (probe.hits.length === 0) {
    lines.push(`{${theme.err}-fg}✗{/} {${theme.muted}-fg}nothing ranked — every vector resolved to a chunk that is gone{/}`);
    return lines.join('\n');
  }

  probe.hits.forEach((hit, i) => {
    const where = hit.chunk.entity?.file || hit.chunk.files[0] || '';
    const domains = hit.chunk.domains.join(', ');
    // `score` first and fixed-width, so the column reads as a column and the eye can find the cliff.
    const head = `{${theme.accent}-fg}${String(i + 1).padStart(2)}{/} {bold}{${theme.text}-fg}${hit.score.toFixed(3)}{/${theme.text}-fg}{/bold}`;
    const tail = [where, domains].filter(Boolean).map((s) => escapeBlessedTags(s)).join(` {${theme.faint}-fg}·{/} `);
    lines.push(`${head}  {${theme.subtle}-fg}${tail}{/}`);
    lines.push(`    {${theme.text}-fg}${escapeBlessedTags(oneLine(hit.chunk.question, 160))}{/}`);
    lines.push(`    {${theme.muted}-fg}${escapeBlessedTags(oneLine(hit.chunk.answer, 200))}{/}`);
  });
  return lines.join('\n');
}

/** Collapse whitespace and clip — a probe row is a handle to a chunk, not the chunk. */
function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function toItalic(text: string): string {
  let out = '';
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (ch === 'h') out += String.fromCodePoint(0x210e);
    else if (c >= 0x61 && c <= 0x7a) out += String.fromCodePoint(0x1d44e + (c - 0x61)); // a–z
    else if (c >= 0x41 && c <= 0x5a) out += String.fromCodePoint(0x1d434 + (c - 0x41)); // A–Z
    else out += ch;
  }
  return out;
}

/** How many output lines each tool's chat card shows before truncating. */
/**
 * How many body lines a card may show before it is summarised. Two by default, which is right for a
 * tool result nobody reads unless it failed.
 *
 * THE PLAN STAGES ARE THE EXCEPTION, and they are here rather than defaulted because the whole point
 * of showing them as cards is that the operator can READ them while the turn runs. `plan:phases` gets
 * the most: the phase breakdown, with each stage's "done when", is what lets someone stop a bad plan
 * before it spends ten minutes proving itself — three lines per phase, up to six phases, and the
 * phase count is capped at six by `planPhases.txt` itself.
 */
const PREVIEW_LINES: Record<string, number> = {
  bash: 6, grep: 6, read_file: 4,
  'plan:triage': 3, 'plan:survey': 2, 'plan:scaffold': 6, 'plan:research': 4,
  'plan:grounding': 2, 'plan:phases': 20, 'plan:steps': 20, 'plan:write': 2,
};
const DEFAULT_PREVIEW_LINES = 2;

/**
 * Tools whose output is PROSE FOR A PERSON, so its markdown is rendered rather than painted raw.
 *
 * A subagent's report, an explore answer, a finish summary: these are written in markdown because a
 * model writes in markdown, and the card showed them as literal `**`, `###` and `-`. The operator
 * reading a harness report in a card was reading the source of a document, not the document.
 *
 * MOST TOOL OUTPUT IS NOT PROSE, and rendering it would be worse than leaving it alone: a shell
 * script's `#` comments become headings, a diff's `*` become italics, YAML stays YAML. So this is a
 * list of the ones that are, not a default — the same shape and the same reasoning as PREVIEW_LINES
 * above, which is also a per-tool DISPLAY decision living with the renderer rather than a capability
 * the tool declares.
 *
 * Brace escaping happens either way: `renderMarkdown` escapes `{`/`}` itself, so a prose tool that
 * prints JSON cannot inject a blessed tag any more than `escapeBlessedTags` would have let it.
 */
const PROSE_TOOLS = new Set([
  'subagent', 'explore', 'finish', 'corpus_search', 'web_search', 'web_fetch', 'ayin_help',
]);

/** Shared with the Ctrl+O browser, so a card and its full output never disagree about what they are. */
export function toolOutputIsProse(tool: string): boolean {
  return PROSE_TOOLS.has(tool);
}
/** Lines of a write_file diff worth showing before the card starts drowning the transcript. */
const DIFF_PREVIEW_LINES = 34;
/** Lines kept from the END of a truncated diff — a diff's tail is where the interesting part often is. */
const DIFF_TAIL_LINES = 8;
/**
 * Chars any single card may paint, whatever its line count says.
 *
 * A line budget alone is not a budget: one minified JSON response or a base64 blob is a *single* line
 * of 400 KB, passes any `lines.length` check, and turns the transcript into a wall. This is the
 * display budget only — the model's own view of a tool result has its own, larger clip in `agent.ts`,
 * because "how much should a human read" and "how much should the model see" are different questions.
 */
const PREVIEW_CHAR_BUDGET = 5000;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Nothing is truncated silently: the marker says how much was withheld, in lines AND bytes, and where
 * the whole thing still is. The full output is always saved as an artifact (`artifacts.ts`), so this
 * is a display choice, not data loss — and the marker has to say so, or it reads as one.
 */
function omissionNote(hiddenLines: number, hiddenChars: number): string {
  const what = hiddenLines > 0
    ? `… ${hiddenLines} more line${hiddenLines === 1 ? '' : 's'} (${formatBytes(hiddenChars)})`
    : `… ${formatBytes(hiddenChars)} more`;
  return `{${theme.faint}-fg}│{/} {${theme.dim}-fg}${what} — full output kept, Ctrl+O to browse · Ctrl+B to background{/}`;
}

/**
 * FOLDING — the cap every tool card obeys until someone asks otherwise.
 *
 * A card's per-tool budget (`PREVIEW_LINES`) answers "how much of THIS tool is worth reading"; the fold
 * answers a different question the operator asks with one key: "not now". So it is a second, blunter
 * limit applied on top, and five lines is enough to see what a tool did without a card owning the
 * screen — a 20-line plan card and a 34-line diff are what the transcript actually drowns in.
 *
 * IT FOLDS AT PAINT TIME, NOT AT FORMAT TIME. Cards are stored formatted, so a fold computed when the
 * card was built could only ever apply to cards built AFTER the keypress — a toggle that leaves the
 * transcript you are looking at untouched is the one thing it must not do. Folding here re-reads the
 * card on every redraw, so Ctrl+F changes the whole scrollback at once, including cards from tools
 * this file knows nothing about.
 */
const FOLD_LINES = 5;
/** An edit card's fold: a typical change with its context, still well short of a screen. */
const DIFF_FOLD_LINES = 24;
let toolFolded = true;

/** Flip the fold. Returns the new state so the caller can say which way it went. */
export function toggleToolFold(): boolean {
  toolFolded = !toolFolded;
  return toolFolded;
}

export function toolFoldEnabled(): boolean {
  return toolFolded;
}

/**
 * A card's own furniture, which the fold never counts and never hides: the call header, the ✓/✗
 * footer, the omission note. Hiding the note would take the Ctrl+O hint with it — the fold would then
 * be concealing output while removing the way to read it.
 */
function isCardFurniture(line: string): boolean {
  if (startsToolCard(line)) return true;
  const bare = stripBlessedTags(line).trim();
  if (bare === '' || bare.startsWith('╰') || /^│?\s*…/.test(bare)) return true;
  // A `!command` card is the other card shape in the transcript (`formatShellForChat`): its header is
  // `$ cmd` and its footer a bare ✓/✗ with no `╰`. Folding those away would hide the exit status —
  // the one line of a shell card nobody can do without.
  return bare.startsWith('$ ') || bare.startsWith('✓') || bare.startsWith('✗');
}

function foldMarker(hidden: number): string {
  const n = `${hidden} line${hidden === 1 ? '' : 's'}`;
  return `{${theme.faint}-fg}│{/} {${theme.dim}-fg}… ${n} folded — Ctrl+F to unfold{/}`;
}

/** One card, capped. Returns it unchanged when folding is off or it already fits. */
export function foldToolCard(content: string): string {
  if (!toolFolded) return content;
  // A `#<query>` probe is the one card the operator typed in order to read. Folding it to five lines
  // hides ranks 3–5 of a top-5 list — the fold's "not now" has no meaning for a card that IS the
  // answer, and there is no second message behind it to unfold into.
  if (content.startsWith(`{${theme.tool}-fg}${PROBE_GLYPH}{/}`)) return content;
  // An edit folds at DIFF_FOLD_LINES, not 5: five lines of a diff were its header, its hunk marker and
  // three lines of context — the fold hid the change and showed everything around it.
  const limit = isDiffCard(content) ? DIFF_FOLD_LINES : FOLD_LINES;
  const out: string[] = [];
  let shown = 0;
  let hidden = 0;
  let markerAt = -1;
  for (const line of content.split('\n')) {
    if (isCardFurniture(line)) { out.push(line); continue; }
    if (shown < limit) { out.push(line); shown++; continue; }
    if (markerAt < 0) markerAt = out.length;
    hidden++;
  }
  if (hidden > 0) out.splice(markerAt, 0, foldMarker(hidden));
  return out.join('\n');
}

/**
 * Take lines until either budget runs out. Returns what to show plus exactly what was left behind, so
 * the caller can be honest about it.
 */
function budgeted(lines: string[], maxLines: number, maxChars = PREVIEW_CHAR_BUDGET): {
  shown: string[]; hiddenLines: number; hiddenChars: number;
} {
  const shown: string[] = [];
  let spent = 0;
  for (const line of lines) {
    if (shown.length >= maxLines || spent >= maxChars) break;
    shown.push(line);
    spent += line.length + 1;
  }
  const hiddenChars = lines.slice(shown.length).reduce((a, l) => a + l.length + 1, 0);
  return { shown, hiddenLines: lines.length - shown.length, hiddenChars };
}

/** When a tool declares no `icon` of its own. What every card used to show, unconditionally. */
const DEFAULT_TOOL_GLYPH = '▸';

/**
 * Styled tool-call header shown when a tool starts: `⌕ grep · pattern=foo path=src`.
 *
 * THE GLYPH COMES FROM THE TOOL (`Tool.icon`), passed in by the caller rather than looked up here: the
 * UI does not import the tool registry, and it should not start now — `tools.ts` reaches into the UI
 * for permission prompts, so the edge would be a cycle.
 *
 * IT MUST BE ONE CELL, and that is not a style preference. ayin wraps by character count
 * (`wrapPlain`, `wrapPre`), so a two-cell emoji here makes every line carrying it wrap a cell early and
 * smartCSR re-emits the shifted rows — measured: `\u{1F527} guarded · …` reports 51 characters and
 * paints 52 cells. `tool/check-glyphs.mjs` fails the build on one in `src/tools/defs/`.
 *
 * THE GATE CANNOT SEE EVERY TOOL, which is why the same rule is enforced again here. `AYIN_TOOL_DIRS`
 * loads tools from directories outside this repo — the whole point of it — and nothing builds those
 * with our prebuild. A third-party icon is checked at paint time and falls back to the default rather
 * than being drawn: a tool with a plain triangle is a cosmetic loss, a shifted transcript is not.
 */
export function formatToolCallForChat(tool: string, params: string, icon?: string): string {
  const p = params ? ` {${theme.muted}-fg}· ${escapeBlessedTags(params)}{/}` : '';
  return `{${theme.tool}-fg}${toolGlyph(icon)}{/} {bold}{${theme.accent}-fg}${tool}{/${theme.accent}-fg}{/bold}${p}`;
}

/**
 * ONE GLYPH THE TERMINAL CAN MEASURE — which now includes emoji.
 *
 * This used to reject anything with `Emoji_Presentation`, for the reason the whole width problem
 * exists: blessed measured such a glyph as one cell and the terminal painted two, so a card header
 * could spill past the edge and shift the rows after it. `width.ts` fixes the measurement itself, so
 * the ban is no longer what is protecting the layout — an emoji is now simply a two-cell character,
 * and blessed lays it out as one.
 *
 * WHAT IS STILL REFUSED, and why it is a different question. A ZWJ sequence (family), a flag (two
 * regional indicators) and a skin-tone modifier are SEVERAL code points that a terminal may or may not
 * combine into one cluster — the same string is one glyph in one emulator and three in another, so no
 * width is correct everywhere. One code point, optionally followed by a variation selector, is the
 * largest thing whose painted width is knowable, and that is the line.
 *
 * (Named rather than pasted: this file is scanned by `tool/check-glyphs.mjs`, which cannot tell a
 * glyph in a comment from one in a template literal — and it is right not to try.)
 */
function toolGlyph(icon?: string): string {
  if (!icon) return DEFAULT_TOOL_GLYPH;
  const cps = [...icon];
  // One code point, or one plus a variation selector (⚙️ = U+2699 U+FE0F) — nothing wider.
  const bare = cps.length === 1;
  const withSelector = cps.length === 2 && (cps[1] === '️' || cps[1] === '︎');
  if (!bare && !withSelector) return DEFAULT_TOOL_GLYPH; // a flag, a skin tone, a ZWJ sequence
  return icon;
}

function formatToolMs(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

/**
 * Card footer: `╰ ✓ 0.4s` (green) or `╰ ✗ 12.0s` (red) when the result smells like an error.
 *
 * THE UNANCHORED MARKERS ARE A SHELL'S, AND ONLY A SHELL'S. `(exit code `, `(timeout after` and
 * `(command failed` are appended by the run wrapper, which is why they were matched ANYWHERE in the
 * output rather than at the start. Applied to every tool that means a read of a file CONTAINING one of
 * those strings paints a red ✗ on a read that worked — measured: `read_files` on `src/tools/lib.ts`,
 * whose own error text has `(exit code ` in it, reported ✗ against a `run_done ok:true, ms:2`. The
 * anchored two are safe for anyone, because a reply that BEGINS "Error:" is one.
 */
const SHELL_TOOLS = new Set(['bash', 'testrun', 'chore']);

function toolFooter(tool: string, content: string, elapsedMs?: number): string {
  if (elapsedMs === undefined) return '';
  const failed = /^error[:\s]/i.test(content.trim())
    || /^command exited with code/i.test(content.trim())
    || (SHELL_TOOLS.has(tool) && (content.includes('(exit code ')
      || content.includes('(timeout after')
      || content.includes('(command failed')));
  const mark = failed ? `{${theme.err}-fg}✗{/}` : `{${theme.ok}-fg}✓{/}`;
  return `\n{${theme.faint}-fg}╰{/} ${mark} {${theme.dim}-fg}${formatToolMs(elapsedMs)}{/}`;
}

/**
 * Render a tool result for the chat. write_file gets the diff card; every other tool gets a
 * gutter-block preview with blessed tags ESCAPED — raw output full of `{`/`}` (JSON, code)
 * used to be fed to blessed as markup, which silently ate or garbled it. When elapsedMs is
 * given, the card closes with a ✓/✗ + duration footer.
 */
/**
 * Tools whose result IS a unified diff, and which therefore get the diff renderer.
 *
 * `str_replace` was not here, so the single most-used edit tool in the loop fell to the generic path:
 * TWO lines, clipped at 200 chars, painted in the context colour. An edit is the one tool result an
 * operator most needs to actually see — it is the agent changing their code — and it was the least
 * legible thing on screen. `prefab_edit` shares `buildUnifiedDiff` too; without it, a git diff would
 * render as two grey lines of `diff --git`.
 */
const DIFF_TOOLS = new Set(['write_file', 'str_replace', 'prefab_edit']);

export function formatToolResultForChat(tool: string, content: string, elapsedMs?: number): string {
  if (!DIFF_TOOLS.has(tool)) {
    const lines = content.split('\n').filter(l => l.trim());
    if (lines.length === 0) {
      return elapsedMs === undefined
        ? `{${theme.dim}-fg}(no output){/}`
        : `{${theme.faint}-fg}╰{/} {${theme.ok}-fg}✓{/} {${theme.dim}-fg}${formatToolMs(elapsedMs)} · no output{/}`;
    }
    const max = PREVIEW_LINES[tool] ?? DEFAULT_PREVIEW_LINES;
    const { shown, hiddenLines, hiddenChars } = budgeted(lines, max);
    const clipped = shown.map(l => (l.length > 200 ? `${l.slice(0, 200)}…` : l));
    /**
     * CUT FIRST, THEN STYLE. The 200-char clip is applied to the raw line, so it can never land in the
     * middle of a `{tag}` this function is about to add — which would corrupt every line after it.
     *
     * Rendered as ONE block rather than line by line, because a fenced code block is state that spans
     * lines: markdown asked about a single line cannot know it is inside one.
     */
    const rendered = toolOutputIsProse(tool)
      ? renderMarkdown(clipped.join('\n')).split('\n').map(l => `{${theme.faint}-fg}│{/} ${l}`)
      : clipped.map(l => `{${theme.faint}-fg}│{/} {${theme.diffCtx}-fg}${escapeBlessedTags(l)}{/}`);
    const more = hiddenLines > 0 || hiddenChars > 0 ? `\n${omissionNote(hiddenLines, hiddenChars)}` : '';
    return rendered.join('\n') + more + toolFooter(tool, content, elapsedMs);
  }

  // A write_file diff had NO cap at all: rewriting a 3000-line file painted a 3000-line card and
  // buried everything before it, including the answer you were reading. Head + tail with an honest
  // middle marker — a diff's end matters as often as its beginning, so a plain head cut is the wrong
  // shape here. The `File:` header line is always kept.
  // SHOWN WHOLE — no second cap here.
  //
  // There were two: `buildUnifiedDiff` bounds the diff to its own line budget and SAYS how much it
  // cut, and then this re-cut the result to a head and a tail with a marker in the middle. Two caps
  // at two layers meant a diff could lose lines twice, and the operator could not tell which cut had
  // eaten what. One bound, at the producer, announced in the text — and the renderer paints all of
  // what it is given. An edit is the thing you most need to read in full.
  //
  // …UP TO A POINT, set by what fits a screen: a diff that did not come from `buildUnifiedDiff` (a tool
  // writing its own) has no producer cap, and 3000 painted lines bury the answer above them. Past
  // DIFF_CARD_MAX_BODY the card keeps its head and tail and says what it cut; the full text stays in the
  // artifact behind Ctrl+O.
  return renderDiffCard(content) + toolFooter(tool, content, elapsedMs);
}

/**
 * A gate card — the QA verdict and plan-mode's notices, in the same visual language as a tool result.
 *
 * These used to be plain `system` lines, which gave a three-pass review of the user's work exactly the
 * weight of `[Loop detected]` noise: a verdict on whether the change is actually done was the dimmest
 * thing on the screen. Same gutter and footer as a tool card, coloured by outcome, so it reads as a
 * result of work rather than as chatter.
 *
 * `kind` picks the colour and mark; `title` is the headline; `body` lines get the gutter.
 */
export function formatGateCardForChat(
  kind: 'pass' | 'fail' | 'stopped' | 'info',
  title: string,
  body: string[] = [],
  footer?: string,
): string {
  const look = {
    pass: { color: theme.ok, glyph: '▣', mark: '✓' },
    fail: { color: theme.warn, glyph: '▣', mark: '✗' },
    stopped: { color: theme.err, glyph: '▣', mark: '✗' },
    info: { color: theme.accent, glyph: '▣', mark: '·' },
  }[kind];

  const head = `{${look.color}-fg}${look.glyph}{/} {bold}{${look.color}-fg}${escapeBlessedTags(title)}{/${look.color}-fg}{/bold}`;
  // Body lines are QA's own prose (a reviewer's summary, an issue description) and can carry inline
  // markdown (bold, `code`) — escape raw {}/ FIRST, then style, so the reviewer's own braces/asterisks
  // never get mistaken for blessed tags or left as literal, unrendered markdown syntax.
  const lines = body.map((l) => `{${theme.faint}-fg}│{/} {${theme.diffCtx}-fg}${inlineFormat(escapeBlessedTags(l))}{/}`);
  const foot = footer
    ? `{${theme.faint}-fg}╰{/} {${look.color}-fg}${look.mark}{/} {${theme.dim}-fg}${escapeBlessedTags(footer)}{/}`
    : '';
  return [head, ...lines, foot].filter(Boolean).join('\n');
}

/**
 * THE EDIT CARD — what a diff looks like in the transcript.
 *
 * It was the raw unified diff, line-styled: a `diff --git a/<long path> b/<long path>` bar, an `@@`
 * line, then lines with no numbers. Measured on a real `str_replace`: the bar wrapped and lost its
 * colour mid-tag, and the 5-line fold counted the header, the `@@` and the three leading context lines —
 * so the card showed context and HID THE CHANGE, the one line anybody wanted to see.
 *
 * Now: one header naming the file and the counts, then every line with its number — the NEW file's for
 * context and additions, the OLD file's for deletions — additions and deletions on a solid band padded
 * to one width so a block reads as a block, and `⋮` between hunks (with the enclosing declaration, as
 * git puts it after `@@`). Context is whatever the producer kept (`buildUnifiedDiff`: 3 lines).
 */
const DIFF_CARD_MAX_BODY = 60;
const DIFF_CARD_HEAD = 44;
const DIFF_CARD_TAIL = 12;
/** The header glyph — also how the paint path recognises a diff card (`isDiffCard`). */
const DIFF_CARD_GLYPH = '±';

interface DiffRow { kind: 'add' | 'del' | 'ctx' | 'sep'; n?: number; text: string }

export function isDiffCard(content: string): boolean {
  return stripBlessedTags(content.split('\n', 1)[0] ?? '').startsWith(`${DIFF_CARD_GLYPH} `);
}

function renderDiffCard(content: string): string {
  let path = '';
  const notes: string[] = [];
  const rows: DiffRow[] = [];
  let added = -1;
  let removed = -1;
  let oldNo = 0;
  let newNo = 0;
  let hunks = 0;
  for (const line of content.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*) b\/\1$/.exec(line);
      path = m ? m[1] : line.slice('diff --git '.length);
      continue;
    }
    if (line.startsWith('File: ') && !path) { path = line.slice('File: '.length); continue; }
    if (line.startsWith('--- ') || line.startsWith('+++ ')) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/.exec(line);
    if (hunk || line.startsWith('@@')) {
      oldNo = hunk ? Number(hunk[1]) : oldNo;
      newNo = hunk ? Number(hunk[2]) : newNo;
      if (hunks++ > 0) rows.push({ kind: 'sep', text: hunk?.[3] ?? '' });
      continue;
    }
    const stat = /^\d+ files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(line);
    if (stat) { added = Number(stat[1] ?? 0); removed = Number(stat[2] ?? 0); continue; }
    if (hunks > 0 && line.startsWith('+')) { rows.push({ kind: 'add', n: newNo++, text: line.slice(1) }); continue; }
    if (hunks > 0 && line.startsWith('-')) { rows.push({ kind: 'del', n: oldNo++, text: line.slice(1) }); continue; }
    if (hunks > 0 && line.startsWith(' ')) { rows.push({ kind: 'ctx', n: newNo++, text: line.slice(1) }); oldNo++; continue; }
    if (line.trim()) notes.push(line);
  }
  if (added < 0) added = rows.filter((r) => r.kind === 'add').length;
  if (removed < 0) removed = rows.filter((r) => r.kind === 'del').length;

  const lines = (n: number, what: string): string => `${what} ${n} line${n === 1 ? '' : 's'}`;
  const counts = [added ? lines(added, 'added') : '', removed ? lines(removed, 'removed') : '']
    .filter(Boolean).join(', ') || (rows.length ? 'no line changes' : '');
  const head = `{${theme.ok}-fg}${DIFF_CARD_GLYPH}{/} {bold}${escapeBlessedTags(path || '(file)')}{/bold}`
    + (counts ? `  {${theme.dim}-fg}${counts}{/}` : '');

  // One cut, head + tail, announced — a diff's end matters as often as its beginning.
  let shown: Array<DiffRow | null> = rows;
  let cut = 0;
  if (rows.length > DIFF_CARD_MAX_BODY) {
    cut = rows.length - DIFF_CARD_HEAD - DIFF_CARD_TAIL;
    shown = [...rows.slice(0, DIFF_CARD_HEAD), null, ...rows.slice(-DIFF_CARD_TAIL)];
  }
  const numW = String(Math.max(1, ...rows.map((r) => r.n ?? 0))).length;
  const avail = Math.max(20, usableCols() - TOOL_INDENT.length - 1);
  const bandW = Math.min(avail, Math.max(0, ...rows.map((r) => numW + 2 + r.text.length)));
  const body = shown.map((r) => {
    if (!r) return `{${theme.dim}-fg}${' '.repeat(numW)} … ${cut} more line${cut === 1 ? '' : 's'} of this diff — full output kept, Ctrl+O to browse{/}`;
    if (r.kind === 'sep') return `{${theme.dim}-fg}${' '.repeat(numW)} ⋮ ${escapeBlessedTags(r.text.slice(0, 100))}{/}`;
    const num = String(r.n).padStart(numW);
    const sigil = r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' ';
    const raw = `${num} ${sigil}${r.text}`;
    if (r.kind === 'ctx') return `{${theme.dim}-fg}${num}{/} {${theme.diffCtx}-fg} ${escapeBlessedTags(r.text)}{/}`;
    const fg = r.kind === 'add' ? theme.diffAddFg : theme.diffDelFg;
    const bg = r.kind === 'add' ? theme.diffAddBg : theme.diffDelBg;
    const pad = ' '.repeat(Math.max(0, bandW - raw.length));
    return `{${fg}-fg}{${bg}-bg}${escapeBlessedTags(raw)}${pad}{/${bg}-bg}{/}`;
  });
  const tail = notes.map((n) => `{${theme.dim}-fg}${escapeBlessedTags(n)}{/}`);
  return [head, ...body, ...tail].join('\n');
}

/**
 * Wrap a line that carries blessed tags, counting only what is PAINTED.
 *
 * `wrapPre` counts tag characters as cells and can cut a tag in half; on a diff band that drops the
 * colour for the rest of the line and leaks `{#173d2d-bg}` as text. Here tags cost nothing, `{open}` /
 * `{close}` cost one cell, and a cut closes the open tags and reopens them after the `↳`.
 */
/** A diff line wraps under its CODE column — past `  292 + ` — not back at the left edge. */
export function wrapDiffLine(line: string, width: number): string[] {
  const gutter = /^(\s*\d+ [+\- ])/.exec(stripBlessedTags(line));
  return wrapTagged(line, width, gutter ? ' '.repeat(gutter[1].length) : '↳ ');
}

export function wrapTagged(line: string, width: number, indent = '↳ '): string[] {
  const w = Math.max(8, Math.floor(width) || 8);
  const tokens = line.match(/\{(?:open|close)\}|\{\/?[^{}\s]*\}|[^{]+|\{/g) ?? [];
  const out: string[] = [];
  let cur = '';
  let used = 0;
  let open: string[] = [];
  const limit = (): number => (out.length ? w - indent.length : w);
  for (const tok of tokens) {
    const isEscape = tok === '{open}' || tok === '{close}';
    const isTag = !isEscape && tok.length > 1 && tok.startsWith('{') && tok.endsWith('}');
    if (isTag) {
      cur += tok;
      if (tok === '{/}') open = [];
      else if (tok.startsWith('{/')) { const name = tok.slice(2); const at = open.lastIndexOf(`{${name}`); if (at >= 0) open.splice(at, 1); }
      else open.push(tok);
      continue;
    }
    for (const ch of isEscape ? [tok] : [...tok]) {
      if (used + 1 > limit()) {
        out.push(`${cur}{/}`);
        // Tags reopen BEFORE the indent, so a band continues as a band under its own gutter.
        cur = `${open.join('')}${indent}`;
        used = 0;
      }
      cur += ch;
      used++;
    }
  }
  out.push(cur);
  return out;
}
