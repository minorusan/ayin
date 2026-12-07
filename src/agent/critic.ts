/**
 * The write critic: an unanchored peer review plus a blind arbiter, and circle detection over the
 * directions it has already rejected.
 */

import { llmChat } from '../llm/manager.js';
import { addMessage } from '../ui.js';
import { log } from '../log.js';
import { getPrompt } from '../prompts.js';
import { extractSignals } from '../tools/signals.js';
import { setLlmPurpose } from '../timing.js';
import { st } from './state.js';
import { directions } from './facts.js';
import { ensureToolRuntime } from '../tool-wiring.js';

/** Any dialect's tool-call envelope: qwen/gemma `<function=…>`/`<parameter=…>`, glm/hermes `<tool_call>`. */
const TOOL_MARKUP = /<function\s*=|<parameter\s*=|<\/?tool_call>|<\|tool_call/i;

// This module imports a tool implementation directly, so it wires the runtime itself rather than
// trusting that some other module loaded the registry first (see check-gates: import order).
ensureToolRuntime();

/**
 * Three-stage critic system. Each stage is a shallow LLM call (MoE sweet spot).
 *
 * Stage 1 — Unanchored peer: sees facts ONLY (no proposed answer), forms independent conclusion.
 *           This avoids anchoring bias.
 * Stage 2 — Arbiter: sees both the agent's answer AND the peer's conclusion, picks which is
 *           more consistent with the evidence. Pure ranking task.
 * Stage 3 — If arbiter picks the peer's conclusion, that becomes the new direction.
 *
 * Returns null if agent's answer wins (or on error), or the better direction if peer wins.
 */
export async function runCritic(proposedAnswer: string, facts: string[]): Promise<string | null> {
  const factsText = facts.map((f, i) => `Fact ${i + 1}: ${f}`).join('\n\n');

  // Generic signal extractor — for every action found, check if its counterpart exists.
  // Pure pattern matching, no LLM. Works across any OOP codebase.
  const signalsText = extractSignals(facts, st.currentGoal);
  if (signalsText) log('INFO', 'critic_signals', { signals: signalsText.substring(0, 500) });

  // Stage 1: Unanchored peer — different persona activates different MoE experts
  let peerConclusion: string;
  try {
    const peerPrompt = getPrompt('criticPeerAnalysis', {
      SIGNALS: signalsText,
      FACTS: factsText.substring(0, 5000),
    });

    setLlmPurpose('critic · peer review');
    const peerResponse = await llmChat([{ role: 'user', content: peerPrompt }]);
    peerConclusion = peerResponse.trim();
    log('INFO', 'critic_peer', { conclusion: peerConclusion.substring(0, 300) });
    // A peer that answered with a TOOL CALL did not answer. Measured: qwen replied
    // `<function=bash><parameter=command>echo "thinking"…` here, which was printed raw into the chat and
    // then handed to the arbiter as a competing "direction". It has no conclusion to rate — skip the critic.
    if (!peerConclusion || TOOL_MARKUP.test(peerConclusion)) {
      log('WARN', 'critic_peer_unusable', { reason: peerConclusion ? 'tool-call markup' : 'empty' });
      return null;
    }
    addMessage('system', `peer review: ${peerConclusion.replace(/\s+/g, ' ').substring(0, 100)}…`, { interim: true });
  } catch {
    return null;
  }

  // Stage 2: Arbiter — rate each explanation independently (no position bias)
  // Two separate calls, each sees only ONE explanation + facts.
  // Code compares scores. Like a blind evaluation.
  try {
    const ratePrompt = (persona: string, explanation: string) =>
      getPrompt('criticArbiterRating', {
        PERSONA: persona,
        EVIDENCE: factsText.substring(0, 3000),
        SIGNALS: signalsText,
        EXPLANATION: explanation.substring(0, 1500),
      });

    const [originalResponse, peerResponse] = await Promise.all([
      llmChat([{ role: 'user', content: ratePrompt(
        getPrompt('criticArbiterPersona'),
        proposedAnswer
      ) }]),
      llmChat([{ role: 'user', content: ratePrompt(
        getPrompt('criticArbiterPersona'),
        peerConclusion
      ) }]),
    ]);

    const parseScore = (r: string): number => {
      const m = r.match(/\b(\d+)\b/);
      return m ? parseInt(m[1], 10) : 5;
    };

    // An arbiter that answered with a tool call carries no score — `parseScore` would grab the first
    // digit it found (measured: a `<function=finish>` peer scored 8/10). Stand down, as on a failed call.
    if (TOOL_MARKUP.test(originalResponse) || TOOL_MARKUP.test(peerResponse)) {
      log('INFO', 'critic_unusable', { stage: 'arbiter', why: 'replied with a tool call, not a score' });
      return null;
    }
    const originalScore = parseScore(originalResponse);
    const peerScore = parseScore(peerResponse);

    log('INFO', 'critic_arbiter', {
      originalScore: String(originalScore),
      peerScore: String(peerScore),
      originalReason: originalResponse.trim().substring(0, 150),
      peerReason: peerResponse.trim().substring(0, 150),
    });

    addMessage('system', `[arbiter: original=${originalScore}/10, peer=${peerScore}/10]`);

    if (peerScore > originalScore) {
      return `Independent analysis (scored ${peerScore}/10 vs ${originalScore}/10) suggests a different root cause: ${peerConclusion}`;
    }

    // Original wins or tie — pass
    return null;
  } catch {
    return null;
  }
}

/** Circle detection — check if a new direction is essentially the same as a previous one. */
export async function isCircling(newDirection: string): Promise<boolean> {
  if (directions.length === 0) return false;

  const prompt = getPrompt('criticCircleCheck', {
    PREVIOUS_DIRECTIONS: directions.map((d, i) => `${i + 1}. ${d.substring(0, 150)}`).join('\n'),
    NEW_DIRECTION: newDirection.substring(0, 150),
  });

  try {
    const response = await llmChat([{ role: 'user', content: prompt }]);
    return response.trim().toUpperCase().startsWith('YES');
  } catch {
    return false;
  }
}
