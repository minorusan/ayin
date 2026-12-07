/**
 * new-project-guard.ts — `flutter create` by hand, when ayin has a scaffold for exactly that.
 *
 * MEASURED: asked to "start with scaffolding … an empty dashboard screen with a settings button", a
 * model with the `scaffold` tool in its catalogue ran `cd … && flutter create app` through bash and got
 * Flutter's counter template — no auto_route, no logger, no constants file, no AYIN.md — and then spent
 * the session hand-building a weaker version of what the tool would have written in one call.
 *
 * REFUSED ONCE PER TURN, NOT FOREVER. The redirect names the tool call to make; a second identical
 * command goes through, because the operator may genuinely want the plain template, and a guard that
 * cannot be overridden is a guard the model has to lie its way around.
 *
 * NARROW BY CONSTRUCTION. Only a `flutter create` of an APP into a directory that does not exist yet or
 * is empty. `flutter create .` inside an existing project (how platform folders are added),
 * `--template=package|plugin|module`, and anything inside a pipeline are left alone.
 */
import { existsSync, readdirSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

export interface NewProjectCommand {
  /** Absolute directory the command would create the project in. */
  dir: string;
  type: 'flutter';
}

/** `flutter create` flags that take a separate value — their value is not the target directory. */
const VALUE_FLAGS = new Set([
  '--org', '--project-name', '--platforms', '-t', '--template', '--description', '-a', '--android-language',
  '-i', '--ios-language', '-s', '--sample', '-e', '--list-samples',
]);

const unquote = (s: string): string => s.replace(/^(['"])(.*)\1$/, '$2');

/** Shell-ish split that keeps quoted segments together. Good enough for one command line. */
function tokens(s: string): string[] {
  return (s.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(unquote);
}

export function newProjectCommand(command: string, cwd: string): NewProjectCommand | null {
  let cmd = command.trim();
  let base = cwd;
  const cd = /^cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*/.exec(cmd);
  if (cd) {
    const p = unquote(cd[1]);
    base = isAbsolute(p) ? p : resolve(cwd, p);
    cmd = cmd.slice(cd[0].length);
  }
  const m = /^flutter(?:\.bat)?\s+create\b(.*)$/i.exec(cmd);
  if (!m) return null;
  if (/[|;&><`]|\$\(/.test(m[1])) return null;          // a pipeline or a second command: not ours to judge

  const args = tokens(m[1]);
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-')) {
      const [flag, inline] = a.split('=', 2);
      const value = inline ?? (VALUE_FLAGS.has(flag) ? args[++i] : undefined);
      if ((flag === '-t' || flag === '--template') && value && value !== 'app') return null;
      continue;
    }
    positionals.push(a);
  }
  if (positionals.length !== 1) return null;
  const dir = isAbsolute(positionals[0]) ? positionals[0] : resolve(base, positionals[0]);
  if (existsSync(dir)) {
    try {
      if (readdirSync(dir).some((e) => e !== '.git')) return null;
    } catch { return null; }
  }
  return { dir, type: 'flutter' };
}

// What the agent is told instead lives in prompts/ayin/scaffoldRedirect.txt ({{COMMAND}}, {{DIR}}).
