import type { Tool } from '../base.js';
import { fetchPageText } from '../web-search.js';

/**
 * `web_fetch` — read ONE page the agent already has the URL of.
 *
 * Measured in a mentoring session: asked to quote a vendor's own help page, the agent had `web_search`
 * (top results, ~1.8k chars each, not the page it chose) and nothing else, so it reached for
 * `curl -sL <url> | head -200` — a permission popup per page, and raw HTML into the context.
 *
 * Fails loud: an HTTP error, a non-text body or an empty page is said, never returned as ''.
 */
export const tool: Tool = {
  name: 'web_fetch',
  icon: '📄',
  description: 'Read one web page by URL and return its readable text (scripts, styles and navigation stripped). Use it to open a page you found with web_search or were given; prefer it over curl in bash.',
  parameters: [
    { name: 'url', type: 'string', description: 'http(s) URL of the page', required: true },
  ],
  async execute(params) {
    if (!params.url || !/^https?:\/\//i.test(params.url)) return 'Error: url must be an http(s) URL';
    return fetchPageText(params.url);
  },
};
