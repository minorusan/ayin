/**
 * syntax/csharp-notes.ts — compile errors a C# edit in a Unity project makes that the TEXT already proves.
 *
 * `check.ts` answers "is the file well-formed". A file can be, and still not compile; where the editor is
 * not installed nobody finds out until a person opens the project. One session handed over five such
 * errors as finished work. Four of them need no compiler:
 *
 *   1. a type of this repo is used and no `using` reaches its namespace (CS0246)
 *   2. a MonoBehaviour or ScriptableObject whose file has another name (Unity cannot attach it)
 *   3. a field initializer in a struct (C# 10; Unity compiles C# 9 at most)
 *   4. a method's parameters changed and other places still call it
 *
 * NOTES, NOT A GATE. The write has landed; half of a change is normally broken until the other half is
 * written. A shape this does not understand yields nothing: a false alarm costs more than a miss, because
 * the model goes and "fixes" working code. So only what THIS edit introduced is reported: a name the file
 * already used compiled before, whatever library it comes from.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { log } from '../log.js';

const SHOWN = 6;

/** Comments and string contents blanked, newlines and length kept, so offsets and lines still match. */
function blank(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|\$?@\$?"(?:[^"]|"")*"|\$?"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])'/g,
    (m) => m.replace(/[^\n]/g, ' '));
}

const lineOf = (code: string, at: number): number => code.slice(0, at).split('\n').length;

interface Decl { name: string; kind: string; base: string; at: number; namespace: string; nested: boolean; generic: boolean }

/** Every type declared, with the namespace it sits in and whether it is inside another type. */
function declarations(code: string): Decl[] {
  const out: Decl[] = [];
  const open: Array<{ type: boolean; namespace: string }> = [];
  const token = /\bnamespace\s+([\w.]+)\s*(?=\{)|\b(class|struct|interface|enum|record)\s+([A-Za-z_]\w*)([^{;()]*)(?=\{)|[{}]/g;
  let pending: { type: boolean; namespace: string } | null = null;
  for (let m = token.exec(code); m; m = token.exec(code)) {
    const namespace = open.map((o) => o.namespace).filter(Boolean).join('.');
    if (m[0] === '{') { open.push(pending ?? { type: false, namespace: '' }); pending = null; }
    else if (m[0] === '}') open.pop();
    else if (m[1]) pending = { type: false, namespace: m[1] };
    else {
      const base = /(?:^|[^:]):([^:][\s\S]*)$/.exec(m[4])?.[1] ?? '';
      out.push({ name: m[3], kind: m[2], base: base.split(/\bwhere\b/)[0].trim(), at: m.index, namespace, nested: open.some((o) => o.type), generic: /^\s*</.test(m[4]) });
      pending = { type: true, namespace: '' };
    }
  }
  return out;
}

interface FileTypes { mtimeMs: number; top: Array<[string, string]>; nested: string[] }
let index: { root: string; files: Map<string, FileTypes> } | null = null;

/** Type name → the namespaces that declare it; a name that is nested anywhere is left out. */
function namespacesOf(root: string): Map<string, Set<string>> {
  const prev = index?.root === root ? index.files : new Map<string, FileTypes>();
  const files = new Map<string, FileTypes>();
  const walk = (dir: string): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.endsWith('~')) continue;
      const path = join(dir, e.name);
      if (e.isDirectory()) { walk(path); continue; }
      if (extname(e.name) !== '.cs') continue;
      try {
        const { mtimeMs } = statSync(path);
        const known = prev.get(path);
        if (known?.mtimeMs === mtimeMs) { files.set(path, known); continue; }
        const found = declarations(blank(readFileSync(path, 'utf-8')));
        files.set(path, {
          mtimeMs,
          top: found.filter((d) => !d.nested).map((d) => [d.name, d.namespace]),
          nested: found.filter((d) => d.nested).map((d) => d.name),
        });
      } catch { /* deleted while walking: not a type anyone can use */ }
    }
  };
  walk(join(root, 'Assets'));
  walk(join(root, 'Packages'));
  index = { root, files };
  const out = new Map<string, Set<string>>();
  for (const f of files.values()) for (const [name, ns] of f.top) out.set(name, (out.get(name) ?? new Set()).add(ns));
  for (const f of files.values()) for (const name of f.nested) out.delete(name);
  return out;
}

/** Names standing where only a type can stand, with their first position. */
function typesUsed(code: string, own: Decl[]): Map<string, number> {
  const used = new Map<string, number>();
  const note = (name: string, at: number): void => { if (!used.has(name)) used.set(name, at); };
  for (const m of code.matchAll(/\bnew\s+([A-Z]\w*)\s*[({<]/g)) note(m[1], m.index ?? 0);
  for (const d of own) for (const m of d.base.matchAll(/(?<![\w.])([A-Z]\w*)(?![\w.])/g)) note(m[1], d.at);
  for (const m of code.matchAll(/\b(?:public|private|protected|internal|readonly|static)\s+([A-Z]\w*)\??\s+[A-Za-z_]\w*\s*[;={(]/g)) note(m[1], m.index ?? 0);
  return used;
}

function missingUsings(root: string, code: string, own: Decl[], was: string): string[] {
  const usings = new Set([...code.matchAll(/^\s*using\s+(?:static\s+)?([\w.]+)\s*;/gm)].map((m) => m[1]));
  const known = new Set([...code.matchAll(/^\s*using\s+(\w+)\s*=/gm)].map((m) => m[1]));
  for (const d of own) known.add(d.name);
  // `A.B.C` sees A.B.C, A.B, A and the global namespace.
  const reach = new Set<string>(['', ...usings]);
  for (const { namespace } of own) {
    const parts = namespace.split('.');
    for (let i = parts.length; i > 0; i--) reach.add(parts.slice(0, i).join('.'));
  }
  const used = typesUsed(code, own);
  for (const name of [...known, ...typesUsed(was, declarations(was)).keys()]) used.delete(name);
  if (!used.size) return [];
  const where = namespacesOf(root);
  const out: string[] = [];
  for (const [name, at] of used) {
    const spaces = where.get(name);
    if (!spaces || [...spaces].some((ns) => reach.has(ns))) continue;
    out.push(`line ${lineOf(code, at)}: ${name} is declared in ${[...spaces].slice(0, 2).join(' and ')}, and no using here reaches it (CS0246).`);
  }
  return out;
}

function misnamedScript(file: string, own: Decl[]): string[] {
  const stem = basename(file, '.cs');
  const scripts = own.filter((d) => !d.nested && d.kind === 'class' && !d.generic && /^(MonoBehaviour|ScriptableObject)\b/.test(d.base));
  if (scripts.length !== 1 || own.some((d) => d.name === stem) || stem.startsWith(`${scripts[0].name}.`)) return [];
  return [`class ${scripts[0].name} is a ${scripts[0].base.split(/\W/)[0]} in ${basename(file)}: Unity attaches a script only when the file has the name of its class.`];
}

function structInitializers(code: string, own: Decl[]): string[] {
  const out: string[] = [];
  for (const d of own.filter((o) => o.kind === 'struct')) {
    const from = code.indexOf('{', d.at);
    let depth = 0;
    let to = from;
    for (; to < code.length; to++) { if (code[to] === '{') depth++; else if (code[to] === '}' && --depth === 0) break; }
    // Members only: what sits deeper is a method body or an accessor.
    let members = '';
    depth = 0;
    for (const c of code.slice(from + 1, to)) {
      if (c === '}') depth--;
      members += depth > 0 && c !== '\n' ? ' ' : c;
      if (c === '{') depth++;
    }
    for (const m of members.matchAll(/^[ \t]*(?:\[[^\]\n]*\]\s*)*((?:(?:public|private|internal|readonly|static|const)\s+)+)[\w.<>,?[\] ]+?\s+(\w+)\s*(?:\{\s*\})?\s*=(?![=>])/gm)) {
      if (/\b(static|const)\b/.test(m[1])) continue;
      out.push(`line ${lineOf(code, from + 1 + (m.index ?? 0))}: ${d.name}.${m[2]} has an initializer, which a struct may not have in Unity's C# (CS8773).`);
    }
  }
  return out;
}

/** Method name → its parameter list, for names declared once (an overload set is not a changed signature). */
function signatures(code: string): Map<string, string> {
  const out = new Map<string, string>();
  const twice = new Set<string>();
  for (const m of code.matchAll(/\b(?:public|private|protected|internal|static|async|override|virtual|abstract)\s+[\w.<>,?[\] ]*?[\w>\]?]\s+([A-Z]\w*)\s*(?:<[^>()]*>)?\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s*(?=\{|=>|;|where)/g)) {
    if (out.has(m[1])) twice.add(m[1]);
    out.set(m[1], m[2].replace(/\s+/g, ' ').trim());
  }
  for (const name of twice) out.delete(name);
  return out;
}

function callersOfChanged(root: string, before: string, after: string): string[] {
  const was = signatures(before);
  const out: string[] = [];
  for (const [name, params] of signatures(after)) {
    const old = was.get(name);
    if (old === undefined || old === params) continue;
    let hits = '';
    try {
      hits = execFileSync('git', ['grep', '-nE', '--untracked', `\\b${name}\\(`, '--', '*.cs'], { cwd: root, encoding: 'utf-8', maxBuffer: 1 << 22, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { continue; } // no match, or not a git tree
    const decl = new RegExp(`(?:public|private|protected|internal|static|async|override|virtual|abstract)\\s[^=;(]*\\b${name}\\(`);
    const at = new Map<string, string[]>();
    let calls = 0;
    for (const hit of hits.split('\n')) {
      const [path, line, ...text] = hit.split(':');
      if (!line || decl.test(hit) || /^\s*\/\//.test(text.join(':'))) continue;
      if (++calls <= SHOWN) at.set(path, [...(at.get(path) ?? []), line]);
    }
    if (!calls) continue;
    const places = [...at].map(([path, lines]) => `${path}:${lines.join(',')}`).join(' ');
    out.push(`the parameters of ${name} changed; the name is used in ${calls} other place(s): ${places}${calls > SHOWN ? ' …' : ''}`);
  }
  return out;
}

/** The Unity project a file belongs to, or null. */
function unityRoot(file: string): string | null {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, 'ProjectSettings', 'ProjectVersion.txt'))) return dir;
  }
  return null;
}

/** What this edit broke that the text alone proves, one line each. `file` is absolute. */
export function csharpNotes(file: string, before: string, after: string): string[] {
  if (extname(file) !== '.cs') return [];
  const root = unityRoot(file);
  if (!root || relative(root, file).split(/[\\/]/).some((p) => p.endsWith('~'))) return [];
  const code = blank(after);
  const own = declarations(code);
  const was = blank(before);
  const wasOwn = declarations(was);
  const old = new Set([...misnamedScript(file, wasOwn), ...structInitializers(was, wasOwn)].map(unplaced));
  return [
    ...missingUsings(root, code, own, was),
    ...[...misnamedScript(file, own), ...structInitializers(code, own)].filter((n) => !old.has(unplaced(n))),
    ...(before ? callersOfChanged(root, was, code) : []),
  ];
}

/** A note without its line number, which moves with every edit above it. */
const unplaced = (note: string): string => note.replace(/^line \d+: /, '');

/** The notes as the tail of a write's result, or nothing. A failure here never costs the write its report. */
export function csharpNoteBlock(path: string, before: string, after: string): string {
  try {
    const notes = csharpNotes(resolve(path), before, after);
    return notes.length ? `\nWILL NOT COMPILE or needs a look:\n${notes.map((n) => `- ${n}`).join('\n')}` : '';
  } catch (e) {
    log('WARN', 'csharp_notes_failed', { path, error: e instanceof Error ? e.message : String(e) });
    return '';
  }
}
