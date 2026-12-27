/**
 * What the operator chose for THIS session, in a form its child processes can read.
 *
 * `/model local` used to move the session alone: a subagent is a separate process and took the stored
 * `subagentProvider`, so a session told to stay local sent its task to a hosted API. The pin is an
 * environment variable because every child is spawned with `process.env`.
 *
 * Imports nothing but the vendor table: `select.ts`, `background.ts` and `subagents.ts` all need it, and
 * any of them importing another closes a cycle through `tool-wiring.ts`.
 */

import { isVendorId } from './vendors.js';

const PIN = 'AYIN_LOCAL_ONLY';

/** True when no hosted vendor may answer for this process or anything it starts. */
export function localOnly(): boolean { return process.env[PIN] === '1'; }

export function setLocalOnly(on: boolean): void {
  if (on) process.env[PIN] = '1';
  else delete process.env[PIN];
}

/** A stored preference as this session may use it: a hosted vendor counts as unset while pinned. */
export function allowedHere(provider: string): string {
  return localOnly() && isVendorId(provider) ? '' : provider;
}

let override = '';

/** The hosted vendor chosen at runtime (`/model openai`), or ''. Recorded by `setProviderOverride`. */
export function sessionVendor(): string { return override; }
export function noteSessionVendor(name: string): void { override = name; }
