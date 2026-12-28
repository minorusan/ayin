/**
 * One Confluence page as text, read with the Jira credential: Atlassian serves both from one site and
 * one token.
 *
 * THE CREDENTIAL GOES TO THE CONFIGURED SITE ONLY. The URL comes out of a ticket or a chat message, so
 * its host is compared before anything is sent.
 */

import { adfToText } from '../jira/client.js';
import { apiTarget, readCredentials } from '../jira/credentials.js';

const TIMEOUT_MS = 20_000;

export interface ConfluencePage { title: string; text: string }

/** The page id in a Confluence URL, or null when it is not one (a short `/wiki/x/…` link has none). */
export function pageIdOf(url: string): string | null {
  try {
    const u = new URL(url);
    if (!u.pathname.startsWith('/wiki/')) return null;
    return /\/pages\/(?:[a-z-]+\/)?(\d+)/.exec(u.pathname)?.[1] ?? u.searchParams.get('pageId');
  } catch { return null; }
}

export async function confluencePage(url: string): Promise<ConfluencePage> {
  const id = pageIdOf(url);
  if (!id) throw new Error('not a full Confluence page link');
  const c = readCredentials();
  if (!c) throw new Error('no Atlassian login; run /jira-auth');
  const host = new URL(url).host.toLowerCase();
  if (c.site ? host !== c.site.toLowerCase() : !host.endsWith('.atlassian.net')) throw new Error(`${host} is not the site ayin is logged in to`);

  const base = c.cloudId ? `https://api.atlassian.com/ex/confluence/${c.cloudId}` : `https://${c.site}`;
  const res = await fetch(`${base}/wiki/api/v2/pages/${id}?body-format=atlas_doc_format`, {
    headers: { Authorization: apiTarget(c).auth, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Confluence answered HTTP ${res.status}`);
  const page = (await res.json()) as { title?: string; body?: { atlas_doc_format?: { value?: string } } };
  const raw = page.body?.atlas_doc_format?.value;
  if (!raw) throw new Error('the page came back empty');
  return { title: page.title ?? '(untitled)', text: adfToText(JSON.parse(raw), true).replace(/\n{3,}/g, '\n\n').trim() };
}
