/**
 * Does this shell command only READ? Then a conversation does not stop on a popup for it.
 *
 * `read_file`, `grep` and `list_dir` never ask, and the same look written as `ls -la x; du -sh x/* | sort -rh`
 * did. Measured in one mentoring session: "which corpora exist?" opened a popup every second round, and an
 * operator who is asked about every `ls` ends up choosing "Allow all bash", which approves everything.
 *
 * RECOGNISED, NOT GUESSED. Every command must be on the list below with options that cannot write, run
 * another program or hang. Whatever this reader does not fully understand is not a read: it asks, as before.
 * That covers every construct where a harmless head can hide a body — substitution, `$'…'`, a comment (its
 * quote would swallow the next line), a brace expansion, a variable, a heredoc, a redirect into a file.
 */

interface Word { text: string; glob: boolean }

/** Commands (each a list of words), or null when the line holds anything this reader does not model. */
function readCommands(line: string): Word[][] | null {
  const commands: Word[][] = [];
  let words: Word[] = [];
  let text = '';
  let open = false;
  let glob = false;
  const endWord = (): void => { if (open) words.push({ text, glob }); text = ''; open = false; glob = false; };
  const endCommand = (): void => { endWord(); if (words.length) commands.push(words); words = []; };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end === -1) return null;
      text += line.slice(i + 1, end); open = true; i = end;
    } else if (c === '"') {
      open = true;
      for (i++; line[i] !== '"'; i++) {
        if (line.startsWith('$?', i)) { text += '0'; i++; continue; }
        if (i >= line.length || line[i] === '`' || line[i] === '$') return null;
        if (line[i] === '\\') i++;
        text += line[i] ?? '';
      }
    } else if (c === '\\') {
      if (i + 1 >= line.length) return null;
      i++;
      if (line[i] !== '\n') { text += line[i]; open = true; }
    } else if (/\s/.test(c) && c !== '\n') {
      endWord();
    } else if (c === '\n' || c === ';') {
      endCommand();
    } else if (c === '|') {
      if (line[i + 1] === '|') i++;
      else if (line[i + 1] === '&') return null;
      endCommand();
    } else if (c === '&') {
      if (line[i + 1] !== '&') return null;
      i++;
      endCommand();
    } else if (c === '>') {
      const quiet = /^>(?:&[12]|>?[ \t]*\/dev\/null)(?=[\s;|&]|$)/.exec(line.slice(i));
      if (!quiet || (open && !/^[12]$/.test(text))) return null;
      text = ''; open = false; glob = false;
      i += quiet[0].length - 1;
    } else if (line.startsWith('$?', i)) {
      // The exit code: always a number, so it hides nothing.
      text += '0'; open = true; i++;
    } else if ('$`<(){}#'.includes(c) || (c === '!' && !open)) {
      return null;
    } else {
      if ('*?['.includes(c)) glob = true;
      text += c; open = true;
    }
  }
  endCommand();
  return commands;
}

const shortFlag = (args: string[], letters: string): boolean => args.some((a) => new RegExp(`^-[a-zA-Z]*[${letters}]`).test(a));
const longFlag = (args: string[], ...names: string[]): boolean =>
  // GNU accepts any unambiguous abbreviation: `--out=x` is `--output=x`.
  args.some((a) => /^--[a-z]/.test(a) && names.some((n) => `--${n}`.startsWith(a.split('=')[0]) || a.split('=')[0] === `--${n}`));
const any = (): boolean => true;

const GIT_READS = new Set(['status', 'log', 'diff', 'show', 'blame', 'ls-files', 'rev-parse', 'describe', 'shortlog']);

function gitReads(args: string[]): boolean {
  let i = 0;
  while (args[i] === '-C' || args[i] === '--no-pager') i += args[i] === '-C' ? 2 : 1;
  const rest = args.slice(i + 1);
  return GIT_READS.has(args[i] ?? '') && !longFlag(rest, 'output', 'ext-diff', 'textconv');
}

/** `sed` writes with `-i`, `w` and `e`; the one form that is plainly a read is printing a line range. */
function sedPrints(args: string[]): boolean {
  return args[0] === '-n' && /^\d+(,(\d+|\$))?p(;\d+(,(\d+|\$))?p)*$/.test(args[1] ?? '') && args.slice(2).every((a) => !a.startsWith('-'));
}

/** `node --version` runs nothing; any other argument could. */
const onlyVersion = (args: string[]): boolean => args.length === 1 && /^(--version|-v|-V)$/.test(args[0]);

/**
 * `curl` as a look at a page on THIS machine: a GET, to loopback, printed or thrown away. Every option is on
 * the list or it asks: a method, a body, a header, a file, a redirect (it may leave the machine) or a config
 * can act. The model server's own port is never a page: the model is reached through its endpoint.
 */
const CURL_QUIET = /^-[sSfiIv]+$|^--(silent|show-error|fail|include|head|compressed)$/;
const LOOPBACK = /^(?:http:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?(?:[/?][^\s@{}[\]]*)?$/;
function localGet(args: string[], closedPorts: string[]): boolean {
  let pages = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const page = LOOPBACK.exec(a);
    if (page) {
      if (closedPorts.includes(page[1] ?? '80')) return false;
      pages++;
    } else if (/^(-m|--max-time|--connect-timeout)$/.test(a)) {
      if (!/^\d+(\.\d+)?$/.test(args[++i] ?? '')) return false;
    } else if (/^-(s?o)$/.test(a) || a === '--output') {
      if (args[++i] !== '/dev/null') return false;
    } else if (a === '-w' || a === '--write-out') {
      // `@file` reads a format from disk; `%output{file}` writes one.
      if (/^@|%output/.test(args[++i] ?? '@')) return false;
    } else if (!CURL_QUIET.test(a)) return false;
  }
  return pages > 0;
}

const FIND_ACTS = /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;

const READS: Record<string, (args: string[]) => boolean> = {
  cd: any, pwd: any, ls: any, cat: any, head: any, wc: any, stat: any, du: any, df: any, echo: any,
  which: any, basename: any, dirname: any, realpath: any, readlink: any, cut: any, tr: any, nl: any,
  grep: any, egrep: any, fgrep: any, diff: any, cmp: any, md5sum: any, sha256sum: any, uname: any,
  printf: any, node: onlyVersion, npm: onlyVersion, python3: onlyVersion, git: gitReads,
  // A pause between two looks; longer than this is a wait worth a question.
  sleep: (a) => a.length === 1 && /^\d+(\.\d+)?s?$/.test(a[0]) && parseFloat(a[0]) <= 30,
  whoami: any, id: any, free: any, uptime: any, ps: any, jq: any, true: any,
  // `-K` closes sockets, `-D` writes a file, `-E` never ends.
  ss: (a) => !shortFlag(a, 'KDE') && !longFlag(a, 'kill', 'diag', 'events'),
  tail: (a) => !shortFlag(a, 'fF') && !longFlag(a, 'follow', 'retry'),
  sort: (a) => !shortFlag(a, 'o') && !longFlag(a, 'output', 'compress-program'),
  uniq: (a) => a.filter((x) => !x.startsWith('-')).length <= 1,
  date: (a) => a.every((x) => x.startsWith('+') || x === '-u' || x === '-Is' || x === '-R'),
  file: (a) => !shortFlag(a, 'C') && !longFlag(a, 'compile'),
  tree: (a) => !shortFlag(a, 'oR'),
  rg: (a) => !longFlag(a, 'pre', 'hostname-bin') && !shortFlag(a, 'z') && !longFlag(a, 'search-zip'),
  find: (a) => !a.some((x) => FIND_ACTS.test(x)),
  sed: sedPrints,
};

/** Commands whose options can act: a glob that starts a word could expand into one of them. */
const OPTIONS_ACT = new Set(['find', 'ss', 'sort', 'tail', 'file', 'tree', 'rg', 'git', 'uniq', 'sed']);

/**
 * `approved` are the operator's own bash prefixes: a line may mix reads with commands they allowed.
 * `localPages` also admits a plain GET to loopback, except on these ports; absent, `curl` asks.
 */
export function isReadOnlyShell(line: string, approved: string[] = [], localPages?: { closedPorts: string[] }): boolean {
  const commands = readCommands(line);
  if (!commands?.length) return false;
  return commands.every(([head, ...args]) => {
    const typed = [head, ...args].map((w) => w.text).join(' ');
    if (approved.some((p) => typed === p || typed.startsWith(`${p} `))) return true;
    if (head.text === 'curl' && localPages) return localGet(args.map((a) => a.text), localPages.closedPorts);
    if (head.glob || !Object.hasOwn(READS, head.text)) return false;
    if (OPTIONS_ACT.has(head.text) && args.some((a) => a.glob && /^[*?[]/.test(a.text))) return false;
    return READS[head.text](args.map((a) => a.text));
  });
}
