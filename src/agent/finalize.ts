/**
 * An accepted answer, on its way out: printed (or handed to Presenter), checked by QA and the skeptic,
 * required project artifacts regenerated, and the headless handoff written.
 */

import { renderToolResult } from '../llm/manager.js';
import { getGoal } from '../goal.js';
import { addMessage, setAgentStatus, HEADLESS } from '../ui.js';
import { log } from '../log.js';
import { getPrompt } from '../prompts.js';
import { qaShouldRun, qaGate, qaShowCard, shouldRunQaThisTurn, qaPreparedUnits } from '../qa/index.js';
import { shouldRunSkepticThisTurn, skepticCard, skepticPass } from '../qa/skeptic.js';
import { regenerateTouchedDiagrams } from '../arduino-diagram-regen.js';
import { presenterPass, shouldRunPresenterThisTurn } from '../presenter/index.js';
import { renderHandoff, stageAndOpenForPresentation } from '../presenter/handoff.js';
import { st } from './state.js';
import { writeHandoff } from './endings.js';
import { triggerSync } from './task.js';
import { Flow, RoundCtx, TurnState } from './turn-state.js';
import { pushToWindow } from './window.js';

/** Returns true if two strings are substantially the same (duplicate detection). */
export function isSimilarText(a: string, b: string): boolean {
  if (!a || !b) return false;
  // Fast path: same first 80 chars = same response
  const head = Math.min(80, Math.min(a.length, b.length));
  if (a.substring(0, head) === b.substring(0, head)) return true;
  // Word overlap: >70% of shorter text's words appear in longer text
  const wordsA = new Set(a.toLowerCase().split(/\W+/).filter(w => w.length > 3));
  const wordsB = new Set(b.toLowerCase().split(/\W+/).filter(w => w.length > 3));
  const [smaller, larger] = wordsA.size < wordsB.size ? [wordsA, wordsB] : [wordsB, wordsA];
  if (smaller.size === 0) return false;
  let overlap = 0;
  for (const w of smaller) { if (larger.has(w)) overlap++; }
  return overlap / smaller.size > 0.7;
}

export async function finalizeAnswer(turn: TurnState, c: RoundCtx): Promise<Flow> {
  const { maxRounds, response, parsed } = c;
  const round = turn.round;
  // Computed once, before either print path, so the interactive branch below knows WHETHER to
  // defer its immediate print to the Presenter/QA section — same deterministic shape check QA has
  // always used (files changed this turn + the reply reads like a completion report). Each
  // feature's OWN enable check (a session toggle, or a one-shot `/qathis`/`/presentthis` force) is
  // layered independently on top of that shared shape — see qa/index.ts#shouldRunQaThisTurn and
  // presenter/index.ts#shouldRunPresenterThisTurn. Both are called UNCONDITIONALLY (never
  // short-circuited behind `gate.run`) because a one-shot force must be consumed exactly once per
  // turn regardless of whether this particular turn even has the shape to act on — otherwise an
  // unspent force flag would silently fire on a LATER, unrelated turn instead.
  // THE SHAPE CHECK MUST SEE THE SUBSTANTIVE MESSAGE, not whatever the last round happened to
  // emit. In headless, the loop exits on DOUBLE TEXT: round N prints the real completion report,
  // round N+1 repeats or says nothing, and the loop ends there. `response` is then round N+1 —
  // frequently empty — so `qaShouldRun` saw no completion report and declined. Measured: blink
  // logged `run:false, why:"final message is not a completion report", files:2, hasText:false`
  // while the text it had just printed ended with the literal words "Ready for QA". The gate was
  // reading the wrong message, and the fix for the OTHER change-detection bug (files:2, correctly
  // found) had already done its job — this was a second, independent reason QA never ran.
  const finalText = parsed.text?.trim() ? parsed.text : (turn.lastPrintedText || response);
  const gate = qaShouldRun(finalText);
  const qaWantsToRun = shouldRunQaThisTurn();
  const presenterWantsToRun = shouldRunPresenterThisTurn();
  // Called UNCONDITIONALLY for the same reason the two above are: it consumes a one-shot
  // `/skepticthis`, and a force left unspent would fire on a later, unrelated turn.
  const skepticWantsToRun = shouldRunSkepticThisTurn();
  const doQa = gate.run && qaWantsToRun;
  const doPresenter = gate.run && presenterWantsToRun && !HEADLESS;

  if (HEADLESS) {
    // CTA gate — if there's a deliverable the model hasn't produced, don't exit
    if (st.ctaTarget && !st.ctaDelivered && round < maxRounds - 2) {
      pushToWindow('user', getPrompt('ctaReminder', { TARGET: st.ctaTarget }));
      log('INFO', 'cta_reminder_on_text', { round: String(round), target: st.ctaTarget });
      return 'continue';
    }

    /**
     * IN HEADLESS, PROSE IS NEVER AN EXIT. `finish()` is the only way out.
     *
     * Interactive is different and stays different: there, a reply with no tool call IS the answer,
     * the operator reads it, and the turn is over. Headless has no reader. A model that narrates
     * "let me check X" and stops has not answered anybody — it has been switched off mid-sentence,
     * and from outside that is indistinguishable from deciding it was done.
     *
     * This used to forgive ONE such reply and exit on the second (`reason: double_text`). Measured
     * over many runs: every empty-handed run in every mode ended exactly that way, six of six, each
     * with an intention as its last words. The cap made it worse rather than better — with rounds
     * bounded the model finished at round 89 of 90, and with the hook on `finish` two further runs
     * reached the cap having never called it at all.
     *
     * So the count is gone. Every text-only reply is answered with the same fact — nothing was
     * performed, nobody is reading this, say `finish()` if you are done — and the loop goes round.
     * The operator owns the stop button; the model owns `finish()`; nothing else ends a headless turn.
     */
    turn.consecutiveText++;
    {
      // First text response after a tool call — print and continue
      if (parsed.text) { addMessage('assistant', parsed.text); turn.lastPrintedText = parsed.text; }

      /**
       * THE SECOND CHANCE HAS TO SAY SOMETHING.
       *
       * This branch already existed and already worked: one text-only reply is forgiven and the loop
       * goes round again. But it went round SILENTLY — the model saw no new information, so it
       * produced the same kind of reply, hit the double-text exit, and the turn ended.
       *
       * Measured on real runs: every empty-patch run in every mode ended exactly this way, six of
       * six, and the last thing each model said was an intention. "Let me confirm the exact
       * mechanism with a minimal reproduction before fixing." Then nothing. It had found the bug and
       * was switched off mid-sentence, which from outside is indistinguishable from deciding to stop.
       *
       * So the extra round now carries the one fact the model is missing: that its reply performed
       * nothing. Two acceptable answers, named, because "try again" is not something a model can act
       * on — make the call, or stop ON PURPOSE and say why. The second is a real answer here: an
       * agent that reports a cause and declines to guess at the fix has done the job it was given.
       *
       * Split on whether anything has actually changed this turn. With edits behind it, prose is
       * plausibly a conclusion and the reminder stays neutral; with none, it is almost certainly a
       * narrated intention, and saying so is the whole point.
       */
      pushToWindow('user', renderToolResult(
        'This session is headless — there is no one reading your replies, so prose reaches nobody and '
        + 'changes nothing. '
        + (turn.mutations === 0
          ? 'Nothing has been changed this turn either; describing an action does not perform it. '
          : `${turn.mutations} edit(s) have landed this turn. `)
        + 'If the work is done, call finish() with a summary — that is the only way this turn ends. '
        + 'If you are stopping without a fix, call finish() and give the cause. Otherwise make the next '
        + 'tool call now.'));
      log('INFO', 'headless_text_continue', { round: String(round), mutations: String(turn.mutations), run: String(turn.consecutiveText) });
      return 'continue';
    }

    // Exit round: only print if content is new (not a duplicate of the previous text)
    if (parsed.text && !isSimilarText(parsed.text, turn.lastPrintedText)) {
      addMessage('assistant', parsed.text);
    } else if (parsed.text) {
      log('INFO', 'agent_skip_duplicate_print', { round: String(round) });
    }
    turn.lastPrintedText = '';
    // Unreachable in headless by design — see above. Kept so the shape of the branch stays honest
    // if the guard above is ever loosened again.
    log('INFO', 'agent_done', { round: String(round), reason: 'double_text', textRun: String(turn.consecutiveText), ctaDelivered: String(st.ctaDelivered) });
  } else if (!(doQa || doPresenter)) {
    // Ordinary turn — neither feature is enabled/forced for it — print immediately, as always.
    if (parsed.text) addMessage('assistant', parsed.text);
  }
  // else (interactive AND at least one of Presenter/QA will run this turn): the print is DEFERRED
  // to the section below — whichever of the two runs decides the primary visible text, not the
  // raw model output.

  setAgentStatus('');
  triggerSync();

  // ── Presenter pass, then the QA gate ──────────────────────────────
  // Presenter runs FIRST, on the same deterministic condition QA uses (files changed + reply reads
  // like a completion report): one quick LLM call decides whether this reply IS the thing the user
  // must read literally (a warning/rejection/error/question — never rewritten) or reports on
  // completed work, in which case Presenter builds a short, consistent answer (what was asked, one
  // line of what this satisfies, a bulleted file-changed list) and QA reviews THAT text instead of
  // the raw reply — a denser, more complete "what changed" statement is strictly better evidence
  // for the reviewer to check claims against. Interactive-only: headless output stays exactly as it
  // was (scripts/`ayin watch` parse that output; a TUI-shaped feature — status chip, cursive aside —
  // has no headless equivalent to be worth the behavior change there).
  let textForQa = response;
  if (!st.interrupted) {
    log('INFO', 'qa_gate_condition', { run: String(gate.run), why: gate.why, files: String(gate.files.length), qa: String(doQa), presenter: String(doPresenter) });
    if (doQa || doPresenter) {
      if (doPresenter) {
        // Presenter's project-type executor regenerates artifacts too, so it is handed whatever
        // the QA executor's `prepare()` already covered in an earlier pass of this same turn —
        // one grounding call per unit per turn, never two, whichever gate ran first.
        const presenterOutcome = await presenterPass(getGoal() || st.currentGoal, response, gate.files, qaPreparedUnits());
        if (presenterOutcome.presented && presenterOutcome.text) {
          addMessage('assistant', presenterOutcome.text);
          /**
           * TESTING-ERA ONLY, per the operator: the raw reply is shown BELOW the presentation so
           * the two can be compared while Presenter is new. Once trusted, this block goes away and
           * the presentation stands alone — that is the only change needed here.
           *
           * RENDERED AS MARKDOWN, NOT TRANSLITERATED. It used to run through `toItalic`, which
           * substitutes a Unicode mathematical-italic codepoint for every ASCII letter — blessed
           * has no italic attribute, so that was the only way to slant it. The cost was the whole
           * content: a reply is the one message most likely to be a numbered list of bold headings
           * with `code` spans and paths in it, and every one of those became unstyled 𝑖𝑡𝑎𝑙𝑖𝑐
           * 𝑙𝑜𝑜𝑘𝑖𝑛𝑔 text — no headings, no fences, no bullets, and not selectable or greppable as
           * the words it is supposed to be.
           *
           * `interim` is the mechanism that already exists for exactly this: markdown IS rendered,
           * and then every foreground colour is bleached toward the panel background, so structure
           * survives while emphasis does not. De-emphasis belongs in the COLOUR, not in the
           * characters.
           */
          if (parsed.text) {
            const preview = parsed.text.length > 2000 ? `${parsed.text.slice(0, 2000)}\n… (truncated, ${parsed.text.length} chars total)` : parsed.text;
            addMessage('assistant',
              `(original reply, shown for testing while Presenter is new)\n\n${preview}`,
              { interim: true });
          }
          textForQa = presenterOutcome.text;

          /**
           * A PRESENTATION HANDS THE WORK OVER, not just a description of it.
           *
           * "Show me the work" ends with the operator looking at what changed and deciding what goes
           * in the commit — so the presented turn stages per this project's policy (the daemon's own
           * `autoStage`, C# line by line with live debug output held back) and opens what it staged.
           * What was held back is printed: the operator is about to commit, and the part left behind
           * is still sitting in their tree.
           */
          const handoff = await stageAndOpenForPresentation(process.cwd());
          const handoffText = renderHandoff(handoff);
          if (handoffText) addMessage('system', handoffText);
        } else if (parsed.text) {
          // Presenter declined (literal/warning/error/question/not-a-presentation, or disabled) —
          // show the raw reply exactly as interactive mode always has.
          addMessage('assistant', parsed.text);
        }
      } else if (parsed.text) {
        // Presenter not running this turn (toggle off, no `/presentthis`, or headless) — QA alone
        // is running, so the raw reply still needs to be shown; QA never replaces the visible text.
        addMessage('assistant', parsed.text);
      }

      if (doQa) {
        const outcome = await qaGate(getGoal() || st.currentGoal, textForQa, gate.files, () => st.interrupted);
        qaShowCard(outcome.card);
        if (outcome.action === 'fix' && outcome.feedback && !st.interrupted) {
          pushToWindow('user', outcome.feedback);
          // Give the repair a real runway: without this a gate that fires on the last round has
          // no rounds left to fix anything. Bounded by qaMaxPasses, not by rounds.
          turn.round = Math.min(round, Math.max(0, maxRounds - 5));
          log('INFO', 'qa_fix_pass', { pass: String(outcome.pass), issues: String(outcome.verdict?.issues.length ?? 0), roundReset: String(turn.round) });
          return 'continue';
        }

        // The wiring diagram used to be regenerated HERE, after a passing verdict. That ordering
        // was the bug: the `arduino-wiring-diagram` criterion asks whether a rendered `.wiring.puml`
        // exists, so on pass 1 the judge was shown a project whose diagram had not been written
        // yet, failed it, and spent an entire fix pass — two LLM calls plus another agent round —
        // producing what this line was about to produce anyway. Artifact generation now happens in
        // the QA executor's `prepare()`, BEFORE the judge reads anything (see
        // executors/qa/arduino/index.ts), so the criterion is answerable on the first pass and the
        // common case costs one pass instead of two.
      }
    }
  }

  /**
   * ── the skeptic pass — the OTHER question ──────────────────────────
   *
   * QA asked whether the change does what was asked. This asks how it breaks anyway, over the
   * diff plus every call site in the repo that names what changed (`qa/skeptic.ts`). It runs on
   * the same deterministic shape as QA (files changed + the reply reads like a completion
   * report) with its own toggle on top, so `/skeptic` is useful on a turn where `/qa` is off —
   * they are different questions and an operator may want either.
   *
   * AFTER the QA block on purpose: a turn QA sent back for repair `continue`s above and never
   * reaches here, so the pre-mortem is spent on the FINAL state of the change rather than on a
   * draft that is about to be rewritten.
   *
   * It never blocks, never fixes and never fails the turn — the card is a list of hypotheses for
   * the human already reading the screen.
   */
  if (!st.interrupted && gate.run && skepticWantsToRun) {
    const result = await skepticPass(getGoal() || st.currentGoal, textForQa, gate.files, process.cwd(), () => st.interrupted);
    qaShowCard(skepticCard(result));
  }

  // ── required project-type artifacts, UNCONDITIONALLY ──────────────
  // A REQUIRED DELIVERABLE MUST NOT DEPEND ON A CONDITIONAL GATE. The Arduino wiring diagram was
  // produced in two places, both optional: the agent calling `arduino_diagram` itself, and the QA
  // executor's `prepare()`. Measured: the same task scored 13/13 in one run and 10/13 in
  // the next with no diagram at all, because the first run's PLAN listed "run arduino_diagram" as a
  // step and the second run had no plan, while QA — the backstop — declined for an unrelated
  // reason. Two conditional producers, both off, and a required file simply absent.
  //
  // Cheap and idempotent: `regenerateTouchedDiagrams` returns null unless a sketch is among this
  // turn's changed files, and `isDiagramCurrent` skips any sketch whose diagram is already newer
  // AND carries the tool's provenance stamp. So a question-answering turn costs nothing, a second
  // pass over unchanged code costs nothing, and the one case that does spend a grounding call is
  // the case where the deliverable is genuinely stale.
  if (!st.interrupted && gate.files.length > 0) {
    try {
      const regen = await regenerateTouchedDiagrams(process.cwd(), gate.files, qaPreparedUnits());
      if (regen && regen.results.length > 0) {
        addMessage('system', `Wiring diagram: ${regen.results.map((r) => r.svgPath ?? r.pumlPath).join(', ')}`);
      }
    } catch (err) {
      log('WARN', 'arduino_diagram_deliverable_failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  await writeHandoff('text_output', st.currentGoal, round, maxRounds);
  log('INFO', 'agent_done', { round: String(round), hasText: String(!!parsed.text), ctaDelivered: String(st.ctaDelivered) });
  return 'return';
}
