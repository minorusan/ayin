/**
 * A session trace as one self-contained HTML page — the renderer half of `trace.ts`, which only
 * collects. Reads the exported document (`exportTrace`) and nothing else, so anything the page shows
 * is in the JSON, and a richer viewer can replace this file without touching collection.
 *
 * No network: the document is embedded as JSON and drawn by a small script, so the file can be opened
 * offline, mailed, or attached to a ticket. Bodies are made readable HERE, in Node, before embedding
 * (`humanize`) — so the page needs no library and the `.jsonl` stays the raw source of truth. It carries everything the trace does —
 * prompts, file contents, command output — and must be shared with the same care.
 */
import YAML from 'yaml';
import type { exportTrace } from './trace.js';

type TraceDoc = ReturnType<typeof exportTrace>;
type Node = NonNullable<TraceDoc['session']>;

const JSONISH = /^\s*[[{]/;

/** A string that holds JSON — a tool's params, a nested payload — becomes the value it holds. */
function unpack(v: unknown, depth = 0): unknown {
  if (depth > 8) return v;
  if (typeof v === 'string' && JSONISH.test(v)) {
    try { return unpack(JSON.parse(v), depth + 1); } catch { return v; }
  }
  if (Array.isArray(v)) return v.map((x) => unpack(x, depth + 1));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unpack(x, depth + 1)]));
  return v;
}

const asYaml = (v: unknown): string => YAML.stringify(v, { lineWidth: 0, blockQuote: 'literal' }).trimEnd();

/**
 * A body as a person reads it. JSON → YAML: no braces, no quotes, no `\n` escapes — a multi-line
 * string is an indented block, and JSON nested inside a string is unpacked rather than shown escaped twice. A
 * model call's message list becomes a conversation. Anything that is not JSON is returned unchanged.
 * Exported for the check; the page only ever sees the result.
 */
export function humanize(s: string): { text: string; kind: 'yaml' | 'chat' | 'text' } {
  if (!JSONISH.test(s)) return { text: s, kind: 'text' };
  let v: unknown;
  try { v = JSON.parse(s); } catch { return { text: s, kind: 'text' }; }
  if (Array.isArray(v) && v.length && v.every((m) => m && typeof m === 'object' && typeof (m as { role?: unknown }).role === 'string')) {
    const text = (v as Array<Record<string, unknown>>).map(({ role, content, ...rest }) => {
      const body = humanize(String(content ?? '')).text;
      const extra = Object.keys(rest).length ? '\n' + asYaml(unpack(rest)) : '';
      return `── ${String(role)} ──\n${body}${extra}`;
    }).join('\n\n');
    return { text, kind: 'chat' };
  }
  return { text: asYaml(unpack(v)), kind: 'yaml' };
}

/** Every node's input and output, made readable once, in place. */
function humanizeTree(n: Node | null | undefined): void {
  if (!n) return;
  const m = n as Node & { inputKind?: string; outputKind?: string };
  if (n.input) { const h = humanize(n.input); m.input = h.text; m.inputKind = h.kind; }
  if (n.output) { const h = humanize(n.output); m.output = h.text; m.outputKind = h.kind; }
  for (const c of n.children) humanizeTree(c as Node);
}

export function renderTraceHtml(doc: TraceDoc): string {
  humanizeTree(doc.session);
  // `</script` inside the data would end the script element early.
  const data = JSON.stringify(doc).replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ayin trace</title>
<style>${CSS}</style>
</head>
<body>
<header id="head"></header>
<section id="flags"></section>
<section id="controls">
  <label><input type="checkbox" id="onlyFlagged"> only flagged branches</label>
  <label><input type="checkbox" id="showEvents"> show log lines</label>
  <input type="search" id="q" placeholder="filter by name…">
</section>
<main id="tree"></main>
<script type="application/json" id="trace-data">${data}</script>
<script>${JS}</script>
</body>
</html>
`;
}

const CSS = `
:root { --bg:#fafafa; --fg:#1d1d1f; --muted:#6e6e73; --line:#e5e5ea; --card:#fff; --bar:#c7d2fe;
  --ok:#34a853; --error:#d93025; --canceled:#9aa0a6; --interrupted:#f29900; --exited:#8e63ce; --killed:#d93025; --running:#1a73e8;
  --flag:#d93025; --flagbg:#fdecea; }
@media (prefers-color-scheme: dark) { :root { --bg:#16161a; --fg:#e8e8ed; --muted:#9a9aa3; --line:#2c2c33; --card:#1e1e24; --bar:#3b4a8a; --flagbg:#3a1d1d; } }
* { box-sizing: border-box; }
body { margin:0; font:13px/1.45 -apple-system, "Segoe UI", system-ui, sans-serif; background:var(--bg); color:var(--fg); }
header, #flags, #controls, main { padding: 12px 20px; }
header h1 { font-size:16px; margin:0 0 4px; }
header .sub { color:var(--muted); font-size:12px; word-break:break-all; }
.stats { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
.stat { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:6px 10px; min-width:96px; }
.stat b { display:block; font-size:15px; font-variant-numeric: tabular-nums; }
.stat span { color:var(--muted); font-size:11px; }
#flags h2 { font-size:13px; margin:0 0 6px; color:var(--flag); }
#flags li { cursor:pointer; margin:2px 0; }
#flags li:hover { text-decoration:underline; }
#flags ul { margin:0; padding-left:18px; }
#controls { display:flex; gap:16px; align-items:center; border-top:1px solid var(--line); border-bottom:1px solid var(--line); position:sticky; top:0; background:var(--bg); z-index:2; }
#controls input[type=search] { margin-left:auto; padding:4px 8px; border:1px solid var(--line); border-radius:6px; background:var(--card); color:var(--fg); }
.row { display:grid; grid-template-columns: minmax(280px, 38%) 1fr 90px; align-items:center; gap:10px; padding:3px 6px; border-radius:6px; cursor:pointer; }
.row:hover { background:var(--card); }
.row.flagged .name { color:var(--flag); font-weight:600; }
.row.sel { outline: 2px solid var(--running); }
.name { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.twist { display:inline-block; width:14px; color:var(--muted); }
.kind { font-size:10px; color:var(--muted); border:1px solid var(--line); border-radius:4px; padding:0 4px; margin-left:6px; }
.status { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:6px; vertical-align:middle; }
.lane { position:relative; height:12px; background:transparent; }
.bar { position:absolute; top:2px; height:8px; border-radius:3px; background:var(--bar); min-width:2px; }
.bar.flagged { background:var(--flag); }
.ms { text-align:right; font-variant-numeric: tabular-nums; color:var(--muted); }
.brief { color:var(--muted); font-size:11px; margin-left:6px; }
.detail { margin:4px 0 10px 26px; background:var(--card); border:1px solid var(--line); border-radius:8px; padding:10px 12px; }
.detail h4 { margin:8px 0 4px; font-size:11px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); }
.detail h4:first-child { margin-top:0; }
table { border-collapse:collapse; font-variant-numeric: tabular-nums; }
td { padding:1px 12px 1px 0; vertical-align:top; }
td:first-child { color:var(--muted); }
tr.flag td { color:var(--flag); font-weight:600; background:var(--flagbg); }
pre { white-space:pre-wrap; word-break:break-word; max-height:340px; overflow:auto; background:var(--bg); border:1px solid var(--line); border-radius:6px; padding:8px; margin:0; font:12px/1.4 ui-monospace, Consolas, monospace; }
.k { color:#7aa2f7; } .role { color:#e0af68; font-weight:600; } .kv { color:var(--muted); } .kv b { color:var(--text, #c0caf5); font-weight:400; }
.events div { font:12px ui-monospace, Consolas, monospace; padding:1px 0; }
.events .at { color:var(--muted); display:inline-block; width:70px; }
.events .WARN { color:var(--interrupted); } .events .ERROR { color:var(--error); }
.evline { margin-left:26px; font:11px ui-monospace, Consolas, monospace; color:var(--muted); }
.evline.guard { color:var(--interrupted); }
`;

const JS = `
const doc = JSON.parse(document.getElementById('trace-data').textContent);
const S = doc.summary, root = doc.session;
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' })[c]);
const fmtMs = (ms) => ms >= 60000 ? (ms/60000).toFixed(1) + 'm' : ms >= 1000 ? (ms/1000).toFixed(1) + 's' : Math.round(ms) + 'ms';
const num = (n) => typeof n === 'number' ? n.toLocaleString() : n;
const total = Math.max(1, root ? root.ms : 1);
const byId = new Map();
(function index(n, parent) { if (!n) return; n._parent = parent; byId.set(n.id, n); n.children.forEach((c) => index(c, n)); })(root, null);
const isFlagged = (n) => (n.evals || []).some((e) => e.flagged) || n.status === 'error' || n.status === 'killed';
const subtreeFlagged = (n) => isFlagged(n) || n.children.some(subtreeFlagged);

// ── header ──
const sum = (o) => Object.values(o || {}).reduce((a, b) => a + b, 0);
const stats = [
  ['duration', fmtMs(S.ms)], ['turns', S.turns], ['model calls', S.llmCalls], ['thinking calls', sum(S.thinking) + (S.thinkRefused ? ' (' + S.thinkRefused + ' refused)' : '')], ['tool calls', sum(S.toolCalls)],
  ['prompt tokens', num(S.promptTokens)], ['completion tokens', num(S.completionTokens)],
  ['guards', S.counts.guard || 0], ['retrievals', S.retrievals], ['embeddings', S.embeddingCalls],
  ['warnings', S.warnings], ['errors', S.errors], ['flags', S.flags.length],
];
const ended = Object.entries(S.ended || {}).map(([k, v]) => k + ' ' + v).join(' · ');
$('#head').innerHTML = '<h1>ayin trace' + (root && root.attrs && root.attrs.argv ? ' — ' + esc(String(root.attrs.argv).slice(0, 160)) : '') + '</h1>'
  + '<div class="sub">' + esc(doc.file) + (root ? ' · started ' + esc(root.start) : '') + ' · format ' + doc.format + (ended ? ' · ended: ' + esc(ended) : '') + '</div>'
  + '<div class="stats">' + stats.map(([k, v]) => '<div class="stat"><b>' + esc(v) + '</b><span>' + k + '</span></div>').join('') + '</div>'
  + (Object.keys(S.thinking || {}).length ? '<div class="sub" style="margin-top:8px">🧠 thought on: ' + Object.entries(S.thinking).map(([k, v]) => esc(k) + ' ×' + v).join(' · ') + '</div>' : '')
  + (Object.keys(S.toolCalls).length ? '<div class="sub" style="margin-top:8px">tools: ' + Object.entries(S.toolCalls).map(([k, v]) => esc(k) + ' ×' + v).join(' · ') + '</div>' : '');

// ── flags ──
if (S.flags.length) {
  $('#flags').innerHTML = '<h2>⚑ ' + S.flags.length + ' flagged</h2><ul>' + S.flags.map((f) =>
    '<li data-id="' + f.id + '">' + esc(f.path) + ' — <b>' + esc(f.label || f.key) + '</b> (' + esc(f.key) + ' ' + f.condition + ' ' + f.value + ', actual ' + f.actual + ')</li>').join('') + '</ul>';
  $('#flags').addEventListener('click', (e) => { const li = e.target.closest('li'); if (li) reveal(li.dataset.id); });
}

// ── tree ──
const open = new Set();
let selected = null;
(function defaults(n, depth) { if (!n) return; if (depth < 2 || subtreeFlagged(n) && depth < 3) open.add(n.id); n.children.forEach((c) => defaults(c, depth + 1)); })(root, 0);

function brief(n) {
  const r = n.resources || {};
  const bits = [];
  if (n.attrs && n.attrs['ayin.think'] === true) bits.push('🧠 ' + n.attrs['ayin.think_reason']);
  if (n.attrs && n.attrs.think) bits.push('🧠 ' + n.attrs.think);
  if (n.attrs && n.attrs['ayin.think_refused']) bits.push('🧠✗ refused');
  if (n.attrs && n.attrs.reply) bits.push('→ ' + n.attrs.reply);
  for (const k of ['promptTokens', 'completionTokens', 'estTokens', 'matches', 'chunks', 'exitCode', 'lines', 'outputChars']) if (k in r) bits.push(k + ' ' + num(r[k]));
  const g = n.counts && n.counts.guard; if (g) bits.push('guards ' + g);
  return bits.slice(0, 4).join(' · ');
}

function render() {
  const onlyFlagged = $('#onlyFlagged').checked, showEvents = $('#showEvents').checked, q = $('#q').value.trim().toLowerCase();
  const out = [];
  const matches = (n) => !q || n.name.toLowerCase().includes(q) || n.children.some(matches);
  (function walk(n, depth) {
    if (!n) return;
    if (onlyFlagged && !subtreeFlagged(n)) return;
    if (!matches(n)) return;
    const flagged = isFlagged(n);
    const left = (100 * (n.at || 0) / total), width = Math.max(0.15, 100 * n.ms / total);
    const color = n.color ? ' style="color:' + esc(n.color) + '"' : '';
    out.push('<div class="row' + (flagged ? ' flagged' : '') + (selected === n.id ? ' sel' : '') + '" data-id="' + n.id + '">'
      + '<div class="name" style="padding-left:' + depth * 16 + 'px"' + color + '><span class="twist">' + (n.children.length ? (open.has(n.id) ? '▾' : '▸') : '') + '</span>'
      + '<span class="status" style="background:var(--' + n.status + ')" title="' + n.status + '"></span>'
      + (n.emoji ? esc(n.emoji) + ' ' : '') + esc(n.name) + '<span class="kind">' + esc(n.kind) + '</span><span class="brief">' + esc(brief(n)) + '</span></div>'
      + '<div class="lane"><div class="bar' + (flagged ? ' flagged' : '') + '" style="left:' + left + '%;width:' + width + '%"></div></div>'
      + '<div class="ms">' + fmtMs(n.ms) + (n.status !== 'ok' ? ' · ' + n.status : '') + '</div></div>');
    if (selected === n.id) out.push(detail(n));
    if (showEvents && open.has(n.id)) for (const e of n.events) out.push('<div class="evline' + (/nudge|refused|denied|rewritten|duplicate|no_call|text_continue|unparsed|lost|verify|report_requested/.test(e.event) ? ' guard' : '') + '" style="padding-left:' + depth * 16 + 'px">+' + fmtMs(e.at) + ' ' + esc(e.event) + '</div>');
    if (open.has(n.id)) n.children.forEach((c) => walk(c, depth + 1));
  })(root, 0);
  $('#tree').innerHTML = out.join('');
}

function table(o, flaggedKeys) {
  const rows = Object.entries(o || {});
  if (!rows.length) return '';
  return '<table>' + rows.map(([k, v]) => '<tr' + (flaggedKeys && flaggedKeys.has(k) ? ' class="flag"' : '') + '><td>' + esc(k) + '</td><td>' + esc(typeof v === 'number' ? num(v) : Array.isArray(v) ? v.join(', ') : v) + '</td></tr>').join('') + '</table>';
}

function detail(n) {
  const flaggedKeys = new Set((n.evals || []).filter((e) => e.flagged).map((e) => e.key));
  let h = '<div class="detail">';
  h += '<h4>node</h4>' + table({ name: n.name, kind: n.kind, status: n.status, start: n.start, 'at (from session start)': fmtMs(n.at || 0), duration: fmtMs(n.ms), id: n.id });
  if (n.resources) h += '<h4>resources</h4>' + table(n.resources, flaggedKeys);
  if (n.counts) h += '<h4>counts</h4>' + table(n.counts, flaggedKeys);
  if (n.attrs) h += '<h4>attributes</h4>' + table(Object.fromEntries(Object.entries(n.attrs).filter(([k]) => k !== 'ayin.thinking')));
  if (n.evals && n.evals.length) h += '<h4>evals</h4><table>' + n.evals.map((e) => '<tr' + (e.flagged ? ' class="flag"' : '') + '><td>' + (e.flagged ? '⚑ ' : '✓ ') + esc(e.label || e.key) + '</td><td>' + esc(e.key) + ' ' + e.condition + ' ' + e.value + '</td><td>actual ' + (e.actual === null ? 'not measured' : num(e.actual)) + '</td></tr>').join('') + '</table>';
  if (n.error) h += '<h4>error</h4><pre>' + esc(n.error) + '</pre>';
  if (n.input) h += '<h4>input</h4><pre>' + view(n.input, n.inputKind) + '</pre>';
  if (n.attrs && n.attrs['ayin.thinking']) h += '<h4>🧠 thinking (' + esc(n.attrs['ayin.think_reason']) + ')</h4><pre>' + esc(n.attrs['ayin.thinking']) + '</pre>';
  if (n.output) h += '<h4>output</h4><pre>' + view(n.output, n.outputKind) + '</pre>';
  if (n.events.length) h += '<h4>events (' + n.events.length + ')</h4><div class="events">' + n.events.map((e) => '<div class="' + (e.level || '') + '"><span class="at">+' + fmtMs(e.at) + '</span>' + esc(e.event) + (e.data ? ' <span class="kv">' + kv(e.data) + '</span>' : '') + '</div>').join('') + '</div>';
  return h + '</div>';
}

// Bodies arrive already readable (humanize, at render time); here they only get colour: YAML keys,
// and the role header of each message in a conversation.
function view(s, kind) {
  const lines = String(s).split('\\n');
  return lines.map((l) => {
    if (kind === 'chat' && /^── .+ ──$/.test(l)) return '<span class="role">' + esc(l) + '</span>';
    if (kind === 'yaml' || kind === 'chat') {
      const m = /^(\\s*(?:- )?)([A-Za-z_$][\\w.$-]{0,60}):(?= |$)/.exec(l);
      if (m) return esc(m[1]) + '<span class="k">' + esc(m[2]) + '</span>:' + esc(l.slice(m[0].length));
    }
    return esc(l);
  }).join('\\n');
}

// An event's data as one line a person scans: key=value · key=value.
function kv(d) {
  return Object.entries(d).map(([k, v]) => esc(k) + '=<b>' + esc(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 300) + '</b>').join(' · ');
}

function reveal(id) {
  let n = byId.get(id);
  selected = id;
  for (let p = n && n._parent; p; p = p._parent) open.add(p.id);
  render();
  const el = document.querySelector('.row[data-id="' + id + '"]');
  if (el) el.scrollIntoView({ block: 'center' });
}

$('#tree').addEventListener('click', (e) => {
  const row = e.target.closest('.row'); if (!row) return;
  const id = row.dataset.id, n = byId.get(id);
  if (e.target.classList.contains('twist')) { open.has(id) ? open.delete(id) : open.add(id); }
  else { selected = selected === id ? null : id; if (n.children.length) open.add(id); }
  render();
});
['onlyFlagged', 'showEvents'].forEach((id) => $('#' + id).addEventListener('change', render));
$('#q').addEventListener('input', render);
render();
`;
