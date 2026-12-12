/**
 * transient.ts — a provider outage costs a wait, not the turn.
 *
 * Measured: a phase subagent 8 minutes and 37 rounds into its work got `openrouter 502: Provider
 * returned error`; the SDK's own two retries landed inside the same outage, and the round loop ended
 * the turn on the error. The phase was lost to a minute of somebody else's downtime.
 *
 * So a provider marks what it throws: `transient` for 408, 429, any 5xx, and a connection that never
 * answered — failures that are about the moment, not the request. The round loop waits and asks again
 * (30 s, 1, 2, 4 min — about 8 minutes in all) before it gives up loudly. A wrong key, no credit, or a
 * malformed request is not transient and still fails at once.
 */

import { log } from '../log.js';

export class LlmCallError extends Error {
  constructor(message: string, readonly status: number | undefined, readonly transient: boolean) {
    super(message);
    this.name = 'LlmCallError';
  }
}

const WAITS_S = [30, 60, 120, 240];

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done(): void { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
  });
}

export async function withTransientRetry<T>(fn: () => Promise<T>, signal?: AbortSignal, onWait?: (note: string) => void): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof LlmCallError && err.transient) || attempt >= WAITS_S.length || signal?.aborted) throw err;
      const wait = WAITS_S[attempt];
      log('WARN', 'llm_transient_retry', { attempt: String(attempt + 1), of: String(WAITS_S.length), waitS: String(wait), error: err.message.slice(0, 200) });
      onWait?.(`model call failed (${err.message.slice(0, 80)}) — retrying in ${wait} s (${attempt + 1}/${WAITS_S.length})`);
      await sleep(wait * 1000, signal);
      if (signal?.aborted) throw err;
    }
  }
}
