import { csharpNoteBlock } from '../../syntax/csharp-notes.js';
import type { Tool } from '../base.js';
import { buildUnifiedDiff } from '../lib.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { gateWrite } from '../../entangle/index.js';
import { noteEdit, readBackAfter, requireRead } from '../readGuard.js';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { toolCallTrace } from '../runtime.js';

const PROMPTS_FILE = join(homedir(), '.ayin-cli', 'prompts.json');

export const tool: Tool = {
    name: 'write_file',
    icon: '📝',
    description: 'Write content to a file. Creates parent directories if needed. Use for creating new files or completely rewriting existing ones.',
    parameters: [
      { name: 'path', type: 'string', description: 'Absolute file path', required: true },
      { name: 'content', type: 'string', description: 'Complete file content to write', required: true },
    ],
    async execute(params) {
      const trace = toolCallTrace();
      trace.addEval({ key: 'refused', value: 0, condition: 'more', label: 'write refused' });
      trace.addEval({ key: 'linesRemoved', value: 50, condition: 'more', label: 'large overwrite shrink' });
      if (!params.path || params.content === undefined) {
        trace.resource('refused', 1);
        trace.set('reason', 'missingParams');
        return 'Error: path and content required';
      }
      if (params.path === PROMPTS_FILE) {
        try {
          JSON.parse(params.content);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          trace.resource('refused', 1);
          trace.set('reason', 'invalidJson');
          return `Error: refusing to write invalid JSON to ${PROMPTS_FILE}: ${message}`;
        }
      }
      // ENTANGLED: check the surface this write would declare BEFORE it lands. A violation stops the
      // turn rather than being denied-and-retried — a denial invites the workaround (rename it, move it,
      // inline it into a 200-line method), which is the exact behaviour the gate exists to prevent.
      const stop = await gateWrite(params.path, params.content);
      if (stop) {
        trace.resource('refused', 1);
        trace.set('reason', 'entangleGate');
        return stop;
      }
      /**
       * READ BEFORE OVERWRITE. Creating a file needs no read — there is nothing to have read — but
       * replacing one does, and `whole: true` demands the WHOLE file was seen, because that is what is
       * being replaced. This is the enforcement of the warning the banner below only prints after the
       * fact: a file regenerated from a partial read silently loses whatever was never returned.
       */
      const guard = requireRead(params.path, 'write_file', { whole: true });
      if (guard) {
        trace.resource('refused', 1);
        trace.set('reason', 'readGuard');
        return guard;
      }
      const existed = existsSync(params.path);
      const before = existed ? readFileSync(params.path, 'utf-8') : '';
      mkdirSync(dirname(params.path), { recursive: true });
      /**
       * A FILE THAT ENDED WITH A NEWLINE STILL DOES.
       *
       * POSIX text files end with one, every tool in the ecosystem assumes it, and a model reproducing
       * a file from memory drops it roughly half the time — it is invisible in everything the model
       * sees. The diff is not: it gains a `\ No newline at end of file` marker and the last line
       * registers as changed when nothing about it changed. Measured over two long runs: roughly a sixth
       * of edits on one model and half on another, several of them touching nothing but that.
       *
       * This restores the file's OWN convention rather than imposing one: a file that had no trailing
       * newline keeps none, and a newly created file is written exactly as asked.
       */
      const content = existed && before.endsWith('\n') && params.content !== '' && !params.content.endsWith('\n')
        ? `${params.content}\n`
        : params.content;
      writeFileSync(params.path, content, 'utf-8');
      // READ BACK AFTER: the diff is built from in-memory strings and cannot see a write that did not
      // land as asked. Reported on both paths — a create that produced nothing is the failure mode that
      // matters most, since there is no previous content to notice missing.
      const back = readBackAfter(params.path, content);
      trace.resource('bytes', Buffer.byteLength(content));
      trace.resource('lines', content.split('\n').length);
      trace.resource('created', existed ? 0 : 1);
      if (!back.ok) {
        trace.resource('readBackFailed', 1);
        trace.addEval({ key: 'readBackFailed', value: 0, condition: 'more', label: 'write did not land' });
      }
      if (!back.ok) return `Error: write_file wrote ${params.path} but the ${back.note}`;
      const diff = buildUnifiedDiff(params.path, before, content);
      noteEdit(params.path, diff);
      const notes = csharpNoteBlock(params.path, before, content);
      if (!existed) return `Created ${params.path} (${content.split('\n').length} lines, ${back.note}).\n${diff}${notes}`;
      // An overwrite is visible in the diff — but a full-rewrite diff of a large file is precisely the
      // result that overflows the window, so the fact that content was REPLACED (and how much of it
      // disappeared) is stated up front where no clip can reach it. Regenerating a file from memory and
      // silently dropping half of it is the failure write_file is warned about in its own description.
      const oldLines = before.split('\n').length;
      const newLines = content.split('\n').length;
      const shrank = oldLines >= 20 && newLines < oldLines * 0.6;
      trace.resource('linesRemoved', Math.max(0, oldLines - newLines));
      trace.resource('linesAdded', Math.max(0, newLines - oldLines));
      const banner = shrank
        ? `OVERWROTE ${params.path}: ${oldLines} lines → ${newLines}. That is ${oldLines - newLines} lines GONE — ` +
          `if you regenerated this file from memory rather than editing it, restore the missing part or use str_replace instead.`
        : `Overwrote ${params.path} (${oldLines} lines → ${newLines}).`;
      return `${banner} ${back.note}\n${diff}${notes}`;
    },
  };
