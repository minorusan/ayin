/**
 * check-syntax.mjs — the write gate refuses an edit that breaks the file, and ONLY that.
 *
 * The three properties worth asserting, because each one failing is a different disaster: a gate that
 * misses the break is the bug it was built for; a gate that fires on a valid edit teaches the model to
 * route around it; and a gate that fires on a file that was ALREADY unparseable is a wall nobody can
 * get past by doing anything right.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = new URL('..', import.meta.url).pathname;
const { syntaxBroken, _resetSyntax } = await import(join(REPO, 'dist/syntax/check.js'));

const failures = [];
const ok = (cond, m, detail = '') => {
  if (cond) console.log(`  ok   ${m}`);
  else { failures.push(m); console.log(`  FAIL ${m}${detail ? ` — ${detail}` : ''}`); }
};

const dir = mkdtempSync(join(tmpdir(), 'ayin-syntax-'));
const GOOD = 'public class Foo\n{\n    private int _n;\n    public void Bar() { _n = 1; }\n}\n';
const BROKEN = 'public class Foo\n{\n    private int _n;\n    public void Bar() { { _n = 1; }\n}\n';

console.log('syntax gate: a break is refused, a valid edit is not');
const cs = join(dir, 'Foo.cs');
writeFileSync(cs, GOOD);

const broke = await syntaxBroken(cs, GOOD, BROKEN);
ok(typeof broke === 'string' && /new syntax error/i.test(broke), 'an edit that unbalances a brace is refused', String(broke).slice(0, 80));
ok(typeof broke === 'string' && /line \d+, column \d+/.test(broke), 'the refusal names a line and column, so the model can fix it without hunting');
ok(typeof broke === 'string' && /NOTHING WAS WRITTEN/.test(broke), 'and says the file is untouched, so nothing is undone by hand');

const fine = await syntaxBroken(cs, GOOD, `// a comment\n${GOOD}`);
ok(fine === null, 'a valid edit passes', String(fine).slice(0, 80));

/**
 * THE DIFFERENTIAL RULE. tree-sitter reports ERROR nodes in files nobody is about to touch, so the
 * measure is before-vs-after. Editing a file that is already unparseable must stay possible — that is
 * usually the edit that FIXES it.
 */
const stillBroken = await syntaxBroken(cs, BROKEN, `${BROKEN}// another line\n`);
ok(stillBroken === null, 'a file that was already broken stays editable — the count did not increase');
const repaired = await syntaxBroken(cs, BROKEN, GOOD);
ok(repaired === null, 'and the edit that REPAIRS it is never refused');

console.log('\nsyntax gate: absent is not failed');
ok((await syntaxBroken(join(dir, 'notes.txt'), 'a', '} } } {')) === null, 'a file type no grammar claims is not checked');
ok((await syntaxBroken(join(dir, 'x.sql'), 'select 1', 'select ((')) === null, 'nor is one ayin does not declare');

console.log('\nsyntax gate: every declared language has a grammar shipped');
const { existsSync, readdirSync } = await import('node:fs');
const grammars = readdirSync(join(REPO, 'assets/grammars')).filter((f) => f.endsWith('.wasm'));
ok(grammars.length >= 9, `the grammars are in the package — ${grammars.length} found`, grammars.join(' '));
const src = await import('node:fs').then((m) => m.readFileSync(join(REPO, 'src/syntax/check.ts'), 'utf8'));
const wanted = [...src.matchAll(/wasm: '([^']+)'/g)].map((m) => m[1]);
const missing = wanted.filter((w) => !existsSync(join(REPO, 'assets/grammars', w)));
ok(missing.length === 0, 'every grammar the code names is actually shipped', missing.join(', '));

console.log('\nC# notes: what the text of an edit already proves');
const { csharpNotes } = await import(join(REPO, 'dist/syntax/csharp-notes.js'));
const { mkdirSync: mk, writeFileSync: wr } = await import('node:fs');
const { execFileSync } = await import('node:child_process');
const proj = join(dir, 'proj');
mk(join(proj, 'ProjectSettings'), { recursive: true });
mk(join(proj, 'Assets'), { recursive: true });
wr(join(proj, 'ProjectSettings/ProjectVersion.txt'), 'm_EditorVersion: 2021.3.1f1\n');
const put = (name, text) => { wr(join(proj, 'Assets', name), text); return join(proj, 'Assets', name); };
put('Data.cs', 'namespace Shop.Data\n{\n  public struct Offer { public int Price; }\n  public class Box { public class Lid {} }\n}\n');
const cart = (usings, body) => `${usings}namespace Shop.Cart\n{\n  public class Basket\n  {\n${body}  }\n}\n`;
const basket = put('Basket.cs', cart('', '    public void Add(int id) { }\n'));
put('Caller.cs', cart('', '    void Go(Basket b) { b.Add(1); }\n').replace('class Basket', 'class Caller'));
execFileSync('git', ['-C', proj, 'init', '-q']);
const uses = cart('', '    public void Add(int id) { var o = new Offer { Price = 1 }; }\n');
const bare = cart('', '    public void Add(int id) { }\n');
const noted = csharpNotes(basket, bare, uses);
ok(noted.length === 1 && /Offer is declared in Shop\.Data/.test(noted[0]), 'a type whose namespace no using reaches is named', noted.join(' | '));
ok(csharpNotes(basket, bare, `using Shop.Data;\n${uses}`).length === 0, 'with the using it is quiet');
ok(csharpNotes(basket, uses, uses.replace('= 1', '= 2')).length === 0, 'a name the file already used is not this edit\'s doing');
ok(csharpNotes(basket, bare, bare.replace('{ }', '{ /* new Offer() */ var s = "new Offer()"; }')).length === 0, 'comments and strings are not code');
ok(csharpNotes(basket, bare, bare.replace('{ }', '{ var l = new Lid(); }')).length === 0, 'a nested type is not judged');
const wider = csharpNotes(basket, bare, bare.replace('int id', 'int id, int count'));
ok(wider.length === 1 && /parameters of Add changed.*Caller\.cs:5/.test(wider[0]), 'a changed parameter list names the calls', wider.join(' | '));
const view = 'using UnityEngine;\npublic class ShopView : MonoBehaviour { }\n';
ok(/attaches a script only/.test(csharpNotes(join(proj, 'Assets/View.cs'), '', view).join()), 'a MonoBehaviour in a file of another name is named');
ok(csharpNotes(join(proj, 'Assets/ShopView.cs'), '', view).length === 0, 'and in its own file it is quiet');
const st = 'public struct Args\n{\n  public bool Now = true;\n  public const int Max = 3;\n  public int Sum() { int a = 1; return a; }\n}\n';
const inits = csharpNotes(join(proj, 'Assets/Args.cs'), '', st);
ok(inits.length === 1 && /line 3: Args\.Now has an initializer/.test(inits[0]), 'an instance initializer in a struct is named, a const and a local are not', inits.join(' | '));
ok(csharpNotes(join(proj, 'Assets/Args.cs'), '', st.replace('struct', 'class')).length === 0, 'in a class it is fine');
ok(csharpNotes(join(dir, 'Loose.cs'), '', st).length === 0, 'a .cs outside a Unity project is not judged');

console.log(`\nsyntax check: ${failures.length ? `${failures.length} FAILED` : 'ok'}`);
process.exit(failures.length ? 1 : 0);
