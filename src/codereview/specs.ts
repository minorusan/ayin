/**
 * The ticket and the PRD, saved beside the diff so the reviewer reads what was wanted.
 *
 * AYIN FETCHES THEM; THE REVIEWER HAS NO CONNECTORS. Measured: the same small question to Opus was
 * priced at $3.45 with the account's connectors loaded and $0.05 without them.
 *
 * Whatever could not be read is returned by name. A review that never saw the ticket must say so.
 */

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join } from 'node:path';
import { SECRET_FILES } from './scope.js';
import { issueDetail, issueLinks } from '../tools/connectors/jira/client.js';
import { fmtDetail } from '../tools/connectors/jira/format.js';
import { readCredentials } from '../tools/connectors/jira/credentials.js';
import { confluencePage, pageIdOf } from '../tools/connectors/confluence/page.js';

const MAX_TICKETS = 6;
const MAX_PAGES = 6;
const MAX_FILES = 6;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const DOC = new Set(['.md', '.txt', '.pdf', '.png', '.jpg', '.jpeg']);
/** Shaped like a ticket key, never one. */
const NOT_A_PROJECT = /^(UTF|SHA|ISO|RFC|AES|RSA|MD|GPT|CVE|HTTP|TLS|SSL|IEEE|BASE|MVP|RC)-/;

export interface Specs { files: Array<{ path: string; what: string }>; unread: string[] }

export function ticketKeys(texts: string[]): string[] {
  const keys = texts.flatMap((t) => t.match(/\b[A-Z][A-Z0-9]{1,9}-\d+\b/g) ?? []);
  return [...new Set(keys)].filter((k) => !NOT_A_PROJECT.test(k));
}
function urlsIn(text: string): string[] {
  return (text.match(/https?:\/\/[^\s<>"'`)\]|]+/g) ?? []).map((u) => u.replace(/[.,;:!?]+$/, ''));
}

const SECRET = new RegExp(`^(${SECRET_FILES.map((g) => g.replace(/\./g, '\\.').replace(/\*/g, '.*')).join('|')})$`, 'i');

/** Documents the operator named by path. Only document types: a path to a source file is not a spec. */
function docPaths(text: string, cwd: string): string[] {
  const words = text.match(/"[^"\n]+"|'[^'\n]+'|\S+/g) ?? [];
  return words.map((w) => w.replace(/^["'(<@]+|["')>.,;:!?]+$/g, ''))
    .filter((w) => DOC.has(extname(w).toLowerCase()) && !w.includes('://') && !SECRET.test(basename(w)))
    .map((w) => (w.startsWith('~/') ? join(homedir(), w.slice(2)) : isAbsolute(w) ? w : join(cwd, w)))
    .filter((p) => existsSync(p) && statSync(p).isFile() && statSync(p).size <= MAX_FILE_BYTES);
}

/** `texts` are in order of weight: what the operator just typed, their messages, the branch, the commits. */
export async function gatherSpecs(texts: string[], cwd: string, dir: string, signal: AbortSignal, onStatus: (s: string) => void): Promise<Specs> {
  const out: Specs = { files: [], unread: [] };
  const add = (name: string, body: string, what: string): void => {
    const path = join(dir, name);
    writeFileSync(path, body);
    out.files.push({ path, what });
  };
  const why = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split('\n')[0];

  const links = (key: string): Promise<string[]> => issueLinks(key).catch((e) => { out.unread.push(`the links attached to ${key}: ${why(e)}`); return []; });

  const all = ticketKeys(texts);
  const keys = all.slice(0, MAX_TICKETS);
  if (all.length > keys.length) out.unread.push(`${all.slice(MAX_TICKETS).join(', ')}: more tickets than one review reads`);
  const urls = new Set(texts.flatMap(urlsIn).filter((u) => pageIdOf(u) || u.includes('/wiki/x/')));

  if (keys.length && !readCredentials()) out.unread.push(`${keys.join(', ')}: no Jira login; run /jira-auth`);
  else {
    const seen = new Set(keys);
    for (const key of keys) {
      if (signal.aborted) return out;
      onStatus(`reading ${key}`);
      try {
        const issue = await issueDetail(key, { full: true });
        const text = fmtDetail(issue);
        add(`${key}.md`, text, `ticket ${key}: ${issue.title}`);
        for (const u of [...urlsIn(text), ...(await links(key))]) if (pageIdOf(u)) urls.add(u);
        // The PRD usually hangs off the epic, one level up.
        if (issue.parent && !seen.has(issue.parent)) {
          seen.add(issue.parent);
          const parent = await issueDetail(issue.parent, { full: true }).catch((e) => { out.unread.push(`${issue.parent}, the parent of ${key}: ${why(e)}`); return null; });
          if (!parent) continue;
          const parentText = fmtDetail(parent);
          add(`${issue.parent}.md`, parentText, `parent of ${key}: ${parent.title}`);
          for (const u of [...urlsIn(parentText), ...(await links(issue.parent))]) if (pageIdOf(u)) urls.add(u);
        }
      } catch (e) { out.unread.push(`${key}: ${why(e)}`); }
    }
  }

  const pages = [...new Map([...urls].map((u) => [pageIdOf(u) ?? u, u])).entries()];
  if (pages.length > MAX_PAGES) out.unread.push(`${pages.length - MAX_PAGES} more linked Confluence page(s)`);
  for (const [id, url] of pages.slice(0, MAX_PAGES)) {
    if (signal.aborted) return out;
    onStatus('reading a linked page');
    try {
      const page = await confluencePage(url);
      add(`page-${id}.md`, `# ${page.title}\n${url}\n\n${page.text}\n`, `page "${page.title}"`);
    } catch (e) { out.unread.push(`${url}: ${why(e)}`); }
  }

  // By content: a PRD named by its full path and by its copy in the repository is one document.
  const docs = [...new Map([...new Set(texts.flatMap((t) => docPaths(t, cwd)))].map((p) => [createHash('sha1').update(readFileSync(p)).digest('hex'), p])).values()].slice(0, MAX_FILES);
  docs.forEach((p, i) => {
    const path = join(dir, `doc-${i + 1}-${basename(p)}`);
    copyFileSync(p, path);
    out.files.push({ path, what: `document ${basename(p)}` });
  });
  return out;
}
