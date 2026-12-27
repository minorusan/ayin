#!/usr/bin/env node
/**
 * check-bang — `!<command>` is a passthrough, and a passthrough with opinions is broken.
 *
 * `npm run check:bang` (needs a build first). No LLM, no network.
 *
 * The feature exists because typing `!git status -sb` used to be an ordinary prompt: the model read
 * it, decided what the operator meant, and called the bash tool with its own rewrite — which is why
 * it looked like only the first word survived. So the assertions here are mostly about ABSENCE: the
 * line reaches the shell unchanged, whatever is in it.
 *
 * The rest is about not hanging the UI. A passthrough that cannot be cancelled, floods the panel, or
 * lets command output be read as markup is worse than not having one.
 */

if (!process.argv.includes('-p')) process.argv.push('-p'); // never build blessed widgets

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let fails = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? '  ok  ' : '  FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) fails++;
};

const B = await import(join(ROOT, 'dist/bang.js'));
const UI = await import(join(ROOT, 'dist/ui.js'));

// ── the line reaches the shell exactly as typed ─────────────────────────────────

const quoted = await B.runBang('echo "one two three" | tr a-z A-Z');
ok(quoted.output === 'ONE TWO THREE', 'quotes and a pipe survive — the whole line runs, not the first word', JSON.stringify(quoted.output));

const flags = await B.runBang('printf "%s|%s\\n" -sb --porcelain');
ok(flags.output === '-sb|--porcelain', 'flags are not eaten', JSON.stringify(flags.output));

const multi = await B.runBang('cd /tmp && pwd');
ok(multi.output === '/tmp', 'multi-statement commands work', JSON.stringify(multi.output));

const streams = await B.runBang('echo to-stdout; echo to-stderr 1>&2');
ok(streams.output === 'to-stdout\nto-stderr',
  'stdout and stderr are merged in arrival order — separating them reorders the story', JSON.stringify(streams.output));

const code = await B.runBang('exit 3');
ok(code.exitCode === 3, 'the exit code is reported, not swallowed');
const missing = await B.runBang('nosuchcommand_xyz_zz');
ok(missing.exitCode === 127 && /not found/i.test(missing.output),
  "a command that does not exist returns the SHELL's own error", JSON.stringify(missing.output.slice(0, 40)));

// ── it cannot hang or flood the UI ──────────────────────────────────────────────

ok(B.bangRunning() === false, 'nothing is running between commands');
const slow = B.runBang('sleep 30');
await new Promise((r) => setTimeout(r, 300));
ok(B.bangRunning() === true, 'a running command is visible to the key handler, so Esc can reach it');
ok(B.cancelBang() === true, 'cancel reports that it killed something');
const cancelled = await slow;
ok(cancelled.cancelled === true && cancelled.ms < 5000,
  'cancel actually stops it instead of waiting out the sleep', `${(cancelled.ms / 1000).toFixed(1)}s`);
ok(B.bangRunning() === false, 'the slot is free again afterwards');
ok(B.cancelBang() === false, 'cancelling with nothing running is a no-op, not a crash');

const timed = await B.runBang('sleep 5', { timeoutMs: 700 });
ok(timed.timedOut === true && timed.ms < 4000, 'a hung command times out and frees the UI', `${(timed.ms / 1000).toFixed(1)}s`);

const flood = await B.runBang('head -c 400000 /dev/zero | tr "\\0" "x"');
ok(flood.truncated === true && /output cut at/.test(flood.output),
  'a flood of output is cut AND says so — a silent clip reads as the whole answer');

// ── rendering: visibly different, and never corrupted by the output itself ──────

const card = UI.formatShellForChat('git status', 'M src/app.ts', { exitCode: 0, ms: 340, timedOut: false, cancelled: false });
ok(card.includes('{bold}'), 'the card is bold, so a passthrough never reads as the agent talking');
ok(/✓/.test(card), 'a successful command is marked');

const nasty = UI.formatShellForChat('printf x', '{bold}{red-fg}not markup{/}', { exitCode: 0, ms: 5, timedOut: false, cancelled: false });
ok(nasty.includes('\\{bold\\}') || !nasty.includes('{bold}{red-fg}not markup'),
  'command output that looks like blessed markup is escaped before the bold tags go on');

const failed = UI.formatShellForChat('exit 3', '', { exitCode: 3, ms: 20, timedOut: false, cancelled: false });
ok(/✗/.test(failed) && /exit 3/.test(failed), 'a failure is marked and names the exit code');
ok(/no output/.test(failed), 'a command that printed nothing says so rather than showing an empty card');

const stopped = UI.formatShellForChat('sleep 30', '', { exitCode: null, ms: 300, timedOut: false, cancelled: true });
ok(/cancelled/.test(stopped), 'a cancelled command is labelled cancelled, not failed');

// ── the always-gated git operations ─────────────────────────────────────────────
// Added after the agent pushed to a remote unasked. `git push/pull/checkout` are confirmed EVERY
// time: a push is public and cannot be un-published, and a pull or a checkout can destroy
// uncommitted work. No whitelist, no skip flag and no headless run may wave them through.

const P = await import(join(ROOT, 'dist/permissions.js'));

for (const c of [
  'git push', 'git push origin main', 'git push --force origin HEAD:main',
  'git pull', 'git pull --rebase origin dev',
  'git checkout main', 'git checkout -b x', 'git checkout -- src/app.ts',
  'cd /repo && git push', 'git -C /repo push origin main',
  'npm run build && git push', 'git add -A && git commit -m x && git push',
]) ok(P.dangerousShellOp(c) !== null, `always gated: ${JSON.stringify(c)}`);

for (const c of [
  'git status', 'git log --oneline -5', 'git diff HEAD',
  'git log --grep=push',                 // the word is only a flag value
  'git log --oneline | grep checkout',   // a different segment, not a git op
  'echo "remember to push"', 'npm run push-docs', 'grep -rn pull src/',
]) ok(P.dangerousShellOp(c) === null, `not gated (needless friction): ${JSON.stringify(c)}`);

// This file runs headless, which is exactly the unattended case.
ok(await P.checkPermission('bash', { command: 'git push origin main' }) === 'deny',
  'unattended: the answer to "may I push?" with no human present is NO');
ok(await P.checkPermission('bash', { command: 'git pull' }) === 'deny', 'unattended: pull denied');
ok(await P.checkPermission('bash', { command: 'git checkout main' }) === 'deny', 'unattended: checkout denied');
ok(await P.checkPermission('bash', { command: 'git status' }) === 'allow',
  'a harmless git command is untouched — this gate is narrow on purpose');

// Creating a NEW branch discards nothing, so unattended it is allowed — and only that exact shape.
for (const c of [
  'git checkout -b fix/TICKET-1', 'git switch -c fix/TICKET-1 origin/dev', 'git checkout -b x && git branch --show-current',
  'git -C /repo checkout -b x', 'cd /repo && git checkout -b x origin/release/v1',
]) ok(await P.checkPermission('bash', { command: c }) === 'allow', `unattended: new branch allowed: ${JSON.stringify(c)}`);
for (const c of [
  'git checkout -B x', 'git checkout -b x -- src/a.ts', 'git checkout -b x && git push', 'git checkout -f -b x',
  'git checkout -b x && git checkout main', 'git checkout --orphan x',
]) ok(await P.checkPermission('bash', { command: c }) === 'deny', `unattended: still denied: ${JSON.stringify(c)}`);
ok(await P.checkPermission('finish', { summary: 'git checkout -b x was denied; operator must git push' }) === 'allow',
  'prose that MENTIONS a checkout is not one — only bash commands are scanned');

// …and the branch gets `<remote>/<name>` as its upstream, never the base it was cut from.
{
  const { setNewBranchUpstream, newBranchCreations } = await import(join(ROOT, 'dist/tools/git/branch.js'));
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { execSync } = await import('node:child_process');
  const sh = (cmd, cwd) => execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  const base = mkdtempSync(join(tmpdir(), 'ayin-branch-'));
  sh('git init -q --bare remote.git', base);
  sh('git clone -q remote.git work', base);
  const work = join(base, 'work');
  sh('git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init && git branch -M dev && git push -q -u origin dev', work);
  const cmd = 'git checkout -q -b fix/one origin/dev';
  sh(cmd, work);
  const note = setNewBranchUpstream(work, newBranchCreations(cmd)[0]);
  ok(sh('git config branch.fix/one.remote', work) === 'origin' && sh('git config branch.fix/one.merge', work) === 'refs/heads/fix/one',
    `new branch tracks origin/fix/one, not origin/dev (${note})`);
  sh('git push -q', work);
  ok(sh('git ls-remote --heads origin fix/one', work).includes('refs/heads/fix/one') && sh('git rev-parse --abbrev-ref @{upstream}', work) === 'origin/fix/one',
    'a plain `git push` then creates origin/fix/one and the branch tracks it');
}

// ── the spell-check in FRONT of the passthrough ─────────────────────────────────
// `runBang` stays verbatim (above); the one thing allowed to change a typed line is `vetRewrite`,
// and what it must mostly do is REFUSE. A model asked to "fix and maybe improve" a command will
// helpfully add an `-f`, a redirection or an `rm`, and the operator approved none of them.

const { vetRewrite } = await import(join(ROOT, 'dist/bang-check.js'));

ok(vetRewrite('gti staus -sb', 'git status -sb') === 'git status -sb', 'a spelling fix is accepted');
ok(vetRewrite('ls -la', 'OK') === null, 'a line that is already right runs as typed');
ok(vetRewrite('ls -la', 'ok\n') === null, 'the OK answer is matched loosely (case, whitespace)');
ok(vetRewrite('ls -la', '```sh\nls -la\n```') === null, 'a fence around the same line is not a change');
ok(vetRewrite('gti staus', '```\ngit status\n```') === 'git status', 'a fenced correction is unwrapped');
ok(vetRewrite('gti staus', '$ git status') === 'git status', 'a shell prompt marker is stripped');
ok(vetRewrite('ls', '') === null, 'an empty reply runs what was typed');
ok(vetRewrite('ls', 'I think you meant to list the files in the current directory, so here it is: ls -la')
  === null, 'a chatty reply three times the length is not a correction');

for (const [typed, reply, why] of [
  ['ls /tmp', 'rm -rf /tmp', 'a deletion that was never typed'],
  ['npm test', 'sudo npm test', 'sudo it was not given'],
  ['git statu', 'git status && git push', 'a push bolted onto a read'],
  ['git chekcout-ish note', 'git checkout main', 'an always-gated git op it did not ask for'],
  ['npm run build', 'npm run build > out.log', 'a redirection that swallows the output'],
  ['git reset', 'git reset --hard', 'a --hard that turns a no-op into data loss'],
]) ok(vetRewrite(typed, reply) === null, `refused escalation — ${why}`, JSON.stringify(reply));

// What is inside quotes is the operator's. This one was MEASURED against the live model, which
// "corrected" the search pattern and turned a search for a typo into a search that finds nothing.
ok(vetRewrite('grep -rn "wrold" src', 'grep -rn "world" src') === null,
  'a rewrite that respells the search pattern is refused — the typo WAS the search');
ok(vetRewrite("gti log --grep='teh fix'", "git log --grep='teh fix'") === "git log --grep='teh fix'",
  'the command around an untouched quoted string is still corrected');
ok(vetRewrite('echo "hi', 'echo "hi"') === 'echo "hi"',
  'an unbalanced quote is still fixable — with no closed pair there is nothing to protect');

ok(vetRewrite('rm -rf build', 'rm -rf build/') === 'rm -rf build/',
  'an escalation already in the typed line is not an escalation — the operator typed it');
ok(vetRewrite('git push origin man', 'git push origin main') === 'git push origin main',
  'correcting a push the operator typed is still a correction (the permission gate is elsewhere)');

// ── a shell prefix approval approves commands, not strings that start with it ──
// Measured: "allow all bash starting with arduino-cli" never matched `cd <cwd> && arduino-cli compile …`,
// and the only prefixes offered for it were "cd <cwd>" and "cd" — which would approve anything at all.
{
  const pre = ['arduino-cli', 'npm test'];
  const yes = (c) => P.shellPrefixApproves(c, pre);
  ok(yes('arduino-cli compile --fqbn esp32:esp32:esp32 sketch'), 'an approved head runs');
  ok(yes('cd /work/proj && arduino-cli compile sketch 2>&1'), '  → after a bare cd, and with 2>&1');
  ok(yes('arduino-cli core list | grep esp32'), 'a pipe into a text filter (grep/sort/head…) is approved');
  ok(!yes('arduino-cli core list | sh') && !yes('arduino-cli core list | xargs rm'), 'a pipe into anything else is NOT');
  ok(!yes('arduino-cli core list | sort -o /etc/passwd') && !yes('arduino-cli core list | tee x'), '  → nor a filter that writes a file');
  ok(!yes('sort big.txt'), 'a filter as the FIRST command is not approved by someone else\'s prefix');
  ok(!yes('arduino-cli version && rm -rf ~'), 'an approved head chained to anything else is NOT approved');
  ok(!yes('arduino-cli version $(rm -rf ~)') && !yes('arduino-cli version `id`'), 'command substitution is never approved by a prefix');
  ok(!yes('arduino-cli version > ~/.bashrc') && yes('arduino-cli version >/dev/null'), 'a redirect into a file is not; /dev/null is');
  ok(!yes('arduino-cli-evil x') && !yes('npm testx'), 'a prefix matches at a word boundary only');
  ok(!yes('cd /tmp') && !yes(''), 'a bare cd approves nothing');
  ok(P.shellHead('cd /work/proj && arduino-cli compile sketch') === 'arduino-cli compile sketch', 'offers are built from the first part that is not a cd');
}

// Tools with no side effect never open a popup (measured: "Allow list_dir?", "Allow start_task?" and
// "Allow finish? … starting with \"Created\"" in one ordinary interactive session).
for (const t of ['list_dir', 'start_task', 'finish', 'read_file', 'grep', 'find_files', 'web_search', 'web_fetch', 'look']) {
  ok(P.isWhitelisted(t, { x: 'anything' }), `${t} is auto-allowed`);
}
ok(!P.isWhitelisted('write_file', { path: 'a' }) && !P.isWhitelisted('bash', { command: 'npm test' }), 'writes and shell still ask');

console.log('\na look at a page on this machine does not ask');
for (const c of [
  'curl -s -m 5 http://127.0.0.1:8080/health; echo; ss -ltnp 2>/dev/null | grep 8080', "curl -s -o /dev/null -w '%{http_code}\\n' http://localhost:3000/",
  'curl -sS --max-time 3 "http://localhost:3000/a?q=x&b=1" | head -c 300', 'node --version; npm --version', 'sleep 2; cat x.log', "sed -n '1,5p;9,12p' f",
]) ok(P.isWhitelisted('bash', { command: c }), `runs: ${JSON.stringify(c)}`);
for (const c of [
  'curl http://example.com/', 'curl http://localhost@example.com/', 'curl http://localhost.example.com/', 'curl -L http://localhost/', 'curl -X POST http://localhost/', 'curl -sX DELETE http://localhost/',
  'curl -d a=1 http://localhost/', 'curl -o x http://localhost/', 'curl -O http://localhost/x', 'curl -K cfg http://localhost/', 'curl -H "X: y" http://localhost/', 'curl -T f http://localhost/', 'curl -F a=@f http://localhost/',
  "curl -w '%output{x}' http://localhost/", 'curl -w @f http://localhost/', 'curl http://localhost/ http://example.com/', 'curl -s', 'curl -x http://example.com http://localhost/', 'curl http://localhost:11434/api/tags', 'curl file:///etc/passwd',
  'curl http://localhost/ > x', 'node --version x.js', 'node -v -e 1', 'sleep 9999',
]) ok(!P.isWhitelisted('bash', { command: c }), `asks: ${JSON.stringify(c)}`);

console.log('\nwhat cannot be undone is asked every time, even under "Allow all bash"');
for (const c of [
  'rm x', 'rm -rf build && npm run build', 'cd a; /bin/rm x', '\\rm x', 'sleep 1; kill 123', 'pkill -f "node x"', 'PID=$(ss -tlnp | cut -c1-3); [ -n "$PID" ] && kill $PID', 'if true; then kill 1; fi', 'FOO=1 rm x', 'nohup rm x',
  'sudo ls', 'bash -c "x"', 'sh -lc x', 'ls | xargs rm', 'find . -name x -delete', 'git reset --hard', 'git -C /r clean -fd', 'git restore a.ts', 'git stash drop', 'git branch -D x', 'git rebase main', 'npm publish', 'systemctl --user stop x', 'echo $(rm x)', 'docker rm x', 'a &\nrm x',
]) ok(P.irreversibleShellOp(c) !== null, `always asked: ${JSON.stringify(c)}`);
for (const c of ['npm test', 'node server.mjs', 'grep -rn rm src', 'git status', 'git add rm.ts', 'git commit -m "clean up"', 'git reset', 'git stash', 'git branch x', 'npm run rm-old', 'ls kill', 'bash build.sh', 'systemctl status x', 'docker ps', 'python3 make.py --rm'])
  ok(P.irreversibleShellOp(c) === null, `not a dead end: ${JSON.stringify(c)}`);

console.log('\nan offer names what it approves');
for (const [c, want] of [
  ['npm install express', ['npm install', 'npm']], ['node test.mjs', ['node test.mjs']], ['cd /a && node test.mjs --x 2>&1 | tail -3', ['node test.mjs']], ['python3 -c "x"', []], ['python3 - <<E', []], ['node -e 1', []],
  ['curl -s http://x/', []], ['git -C /r add x', []], ['git add x y', ['git add']], ['PORT=1 node -e 1', []], ['for f in a; do x; done', []], ['sqlite3 -readonly a.db', ['sqlite3 -readonly', 'sqlite3']],
]) ok(JSON.stringify(P.shellOffers(c)) === JSON.stringify(want), `offers for ${JSON.stringify(c)}`, JSON.stringify(P.shellOffers(c)));

console.log('\nan edit git can undo does not ask');
{
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const E = await import(join(ROOT, 'dist/edit-scope.js'));
  const G = await import(join(ROOT, 'dist/tools/readGuard.js'));
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ayin-edit-')));
  const repo = join(base, 'repo'); const was = process.cwd();
  mkdirSync(join(repo, 'src'), { recursive: true });
  const put = (p, t = 'x\n') => writeFileSync(join(repo, p), t);
  for (const p of ['clean.ts', 'theirs.ts', 'ours.ts', '.env', 'src/a.ts']) put(p);
  put('.gitignore', 'secret.txt\nout/\n');
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'x');
  put('theirs.ts', 'work nobody saved\n'); put('untracked.ts'); put('secret.txt'); writeFileSync(join(base, 'outside.ts'), 'x');
  symlinkSync(join(base, 'outside.ts'), join(repo, 'link.ts')); symlinkSync(join(base, 'nowhere.ts'), join(repo, 'dangling.ts')); symlinkSync(base, join(repo, 'up'));
  process.chdir(repo);
  put('ours.ts', 'our edit\n'); G.noteEdit('ours.ts', 'diff'); put('new.ts'); G.noteEdit('new.ts', 'diff');
  for (const p of ['clean.ts', 'src/a.ts', join(repo, 'clean.ts'), 'brand-new.ts', 'deep/er/new.ts', 'ours.ts', 'new.ts']) ok(E.editIsRecoverable(p), `runs: ${p.replace(base, '')}`);
  for (const p of ['theirs.ts', 'untracked.ts', 'secret.txt', 'out/x.ts', '.env', '.git/hooks/post-commit', '.github/workflows/x.yml', '../outside.ts', join(base, 'outside.ts'), 'link.ts', 'dangling.ts', 'up/outside.ts', 'src/../../outside.ts', 'up/../clean.ts', '']) ok(!E.editIsRecoverable(p), `asks: ${JSON.stringify(p.replace(base, ''))}`);
  {
    const src = (await import('node:fs')).readFileSync(join(ROOT, 'src/permissions.ts'), 'utf-8');
    const { isDryRun } = await import(join(ROOT, 'dist/dry-run.js'));
    ok(/EDITS = new Set\(\[[^\]]*'prefab_edit'/.test(src) && !/EDITS = new Set\(\[[^\]]*'prefab_structure'/.test(src), 'a prefab property is an edit like any other; deleting objects still asks');
    ok(isDryRun('true') && isDryRun(' ON ') && !isDryRun(undefined) && !isDryRun('false') && !isDryRun('trueish'), 'only a real dry run counts as one');
  }
  put('ours.ts', 'and then somebody typed here\n');
  ok(!E.editIsRecoverable('ours.ts'), 'a file somebody changed after our edit asks again');
  ok(E.editFolder('src/a.ts') === repo && E.editFolder(join(base, 'outside.ts')) === base && E.editFolder('.env') === null, 'the wider yes is one folder: the start folder, or the file\'s own; none for a dot-file');
  ok(E.editIsWithin('src/a.ts', repo) && !E.editIsWithin('.env', repo) && !E.editIsWithin('link.ts', repo) && !E.editIsWithin(`${repo}-2/a.ts`, repo), 'an approved folder does not cover dot-files, links out of it or a sibling');
  process.chdir(base);
  ok(!E.editIsRecoverable('outside.ts') && !E.editIsRecoverable('fresh.ts'), 'without git nothing is recoverable');
  process.chdir(was);
}
{
  const src = (await import('node:fs')).readFileSync(join(ROOT, 'src/permissions.ts'), 'utf-8');
  const at = ['const danger = dangerousShellOp', 'if (READONLY) {', 'if (skipPermissions || HEADLESS) {', 'const noWayBack', 'if (!noWayBack && isWhitelisted', 'editIsRecoverable(primaryValue)', 'await showDialog(\n    `Allow ${tool}?`'].map((s) => src.replace(/\r/g, '').indexOf(s));
  ok(at.every((x, i) => x > 0 && (i === 0 || x > at[i - 1])), 'the rules are consulted in the documented order', at.join());
}

console.log('\nread-only shell commands do not ask');
for (const c of [
  'ls -la ~/data/ 2>/dev/null; echo ===; du -sh ~/data/* 2>/dev/null | sort -rh | head -40; find ~/data -maxdepth 3 -type d | head -80',
  'grep -rn "a|b; rm" src --include="*.ts" | wc -l', "grep -n 'x$(y)' f", 'cd /tmp && git -C . log --oneline -5', 'git diff HEAD~1 -- src',
  "sed -n '10,40p' a.ts", 'cat a 2>&1 | tail -5', 'du -sh a/* a/.[!.]* 2>/dev/null | sort -rh', 'date +%F', 'find . -name "*.md" -not -path "*/x/*"', 'ls \\\n -la', 'ss -ltnp 2>/dev/null | grep 9000 || echo FREE',
]) ok(P.isWhitelisted('bash', { command: c }), `runs: ${JSON.stringify(c)}`);
for (const c of [
  'rm -rf x', 'ls; rm x', 'ls && rm x', 'ls\nrm x', 'ls & rm x', 'ls | sh', 'ls | xargs rm', 'ls | tee x', 'ls > x', 'ls >x 2>&1', 'ls 2>err', 'ls >/dev/nullx',
  'echo $(rm x)', 'echo `rm x`', 'echo "$(rm x)"', 'echo "`rm x`"', 'cat <(rm x)', 'cat <<E\nx\nE',
  "echo $'\\'' ; rm x ; echo '", "ls # '\nrm x\n#'", 'find . {-delete,-print}', 'find . -delete', "find . '-delete'", 'find . \\-delete', 'find . -exec rm {} +', 'find . -fprint x', 'find *', 'find . $X',
  'ss -K dst host', 'ss -tnK', 'ss --kill', 'ss -D x', 'ss --diag=x', 'ss -E', 'sort -o x y', 'sort -uo x y', 'sort --out=x y', 'sort --compress-program=./x y', 'uniq a b', 'tail -f x', 'rg --pre ./x y', 'tree -o x',
  "sed -i 's/a/b/' f", "sed -n 'w x' f", "sed -n '1p' -i f", 'git push', 'git checkout .', 'git -c core.pager=./x log', 'git diff --output=x', 'git diff --ext-diff', 'git branch -D x', 'git stash',
  '! rm x', '! ls', 'PATH=. ls', './ls', 'env', 'date -s 1', 'python3 -c 1', 'node -e 1', 'curl x', 'toString', 'constructor', '', "echo 'x",
]) ok(!P.isWhitelisted('bash', { command: c }), `asks: ${JSON.stringify(c)}`);
{
  const { isReadOnlyShell: reads } = await import(join(ROOT, 'dist/shell-readonly.js'));
  const pre = ['sqlite3 -readonly'];
  ok(reads('grep -n x f; sqlite3 -readonly a.db ".schema" | head -5', pre), 'reads mixed with a command the operator approved do not ask');
  ok(reads('node test.mjs; echo "exit: $?"; echo $?', ['node test.mjs']) && !reads('echo $x', []) && !reads('echo "$?$(rm x)"', []) && !reads('echo $?`rm x`', []), 'an exit code hides nothing; anything else after a dollar still asks');
  ok(!reads('sqlite3 -readonly a.db "x"; rm f', pre) && !reads('sqlite3 -readonlyx a.db', pre) && !reads('sqlite3 -readonly a.db > f', pre) && !reads('sqlite3 a.db', pre),
    '  → anything else beside it still does');
}

// web_fetch keeps what stripping tags threw away (a post's link and full time) and says when it fetched.
{
  const W = await import(join(ROOT, 'dist/tools/web-search.js'));
  const real = globalThis.fetch;
  const page = (status, html) => async () => new Response(html, { status, headers: { 'content-type': 'text/html' } });
  globalThis.fetch = page(200, '<html><body><a href="/chan/42"><time datetime="2026-12-13T10:38:25+00:00">12:38</time></a> Post text</body></html>');
  const t = await W.fetchPageText('https://example.org/s/chan');
  ok(t.includes('2026-12-13T10:38:25+00:00 [https://example.org/chan/42]'), "a post's full time and its own (resolved) link survive");
  ok(/fetched \d{4}-\d\d-\d\dT/.test(t), 'the result says when it was fetched');
  globalThis.fetch = page(403, 'no');
  ok((await W.fetchPageText('https://example.org/x')).startsWith('Error:') , 'an HTTP error is an error, not empty text');
  globalThis.fetch = real;
}

// Every user message carries when it was sent, and a long gap in words (the model has no clock).
{
  const C = await import(join(ROOT, 'dist/agent/clock.js'));
  C.resetUserClock();
  const t0 = new Date('2026-12-13T12:41:00Z');
  ok(/^\[sent \w{3} \d{4}-\d\d-\d\d \d\d:\d\d [+-]\d\d:\d\d\]$/.test(C.userMessageStamp(t0)), 'a user message is stamped with weekday, date, time and zone');
  ok(!/after the previous/.test(C.userMessageStamp(new Date(t0.getTime() + 3 * 60e3))), '  → a short pause says nothing more');
  ok(/3 h 12 min after the previous message/.test(C.userMessageStamp(new Date(t0.getTime() + (3 * 60 + 15) * 60e3))), '  → coming back hours later is said in words');
}

console.log(fails ? `\nbang check: ${fails} FAILURE(S)\n` : '\nbang check: ok\n');
process.exit(fails ? 1 : 0);

