Runs one message as a **task**. Without it, a turn in the TUI is a **conversation**.

In a conversation, a reply ends the turn and is shown as it is. Every tool still works there, so "fix the typo in notes.md" or "is the wifi up?" gets read, edited or run, followed by a plain answer. No finish() report, no "what changed" footer, no verify turn, and no nudges that push a reply back as unfinished work.

A task is where the guards apply. The turn ends only when the model calls `finish(summary)`; a prose reply in the middle counts as work in progress. Verification, QA, the diff review and plan holds all run. The model enters a task itself, with the `start_task` tool, when a request needs several verified steps. A written plan is always a task. `/task` forces one for a message the model would otherwise treat as conversation. The mode lasts one turn: the next message starts as conversation again.

Headless (`-p`) is always a task, because nobody is there to talk to.

## Examples

    /task add a --dry-run flag to the export command and test it
    /task migrate config loading to the new schema
