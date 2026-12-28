Has Claude review what was done on this branch, then ayin fixes what holds up and reports back. It needs Claude Code installed and logged in on this machine.

Claude gets the change (this branch's commits plus everything uncommitted), your messages from this session, the ticket and the pages it links to, any document you named by path, and the repository's rule files (`CLAUDE.md`, `AGENTS.md`, `BUGBOT.md`, `.ayin/ayin.md`). It can read the repository and cannot change it. Tickets and Confluence pages are read with your `/jira-auth` login; anything that could not be read is listed.

This sends code to Claude, also from a session set to `/model local`. Ayin never starts it by itself. Files that hold credentials by name (`.env*`, `*.pem`, `*.key`, `credentials.json` and the like) are not sent.

Ayin checks each finding against the code before fixing it, leaves the wrong ones alone and says why, and brings you the questions only you can answer. It does not commit unless you asked for commits. Esc stops the review. Each review is saved under `.ayin/reports/`.

Everything after the command is optional: a branch or commit to compare with (first), then a ticket, a link, a file or a note. `/set code-review-model sonnet` changes the model; the default is `opus`.

## Examples

    /code-review
    /code-review SHOP-123
    /code-review main
    /code-review the popup must also open on login
    /code-review docs/prd.md
