Drives a **running** TUI session from a shell. Another program — a test harness, or another agent mentoring ayin — can talk to it the way the operator does.

`ayin session list` prints every interactive session on this machine: its id, whether it is busy, its pid, the port it serves and the directory it works in.

`ayin session send <id> <message>` delivers the message exactly as if it had been typed into that session. An idle session starts a turn. A busy one takes it into the running turn, just as when you type while it works. A slash command runs as a slash command. Then `send` waits for that turn to end and prints what the session said. The id may be any unique prefix. Pass `-` as the message to read it from stdin.

- `--all` prints every chat line of the turn (tool cards, system notes) with its role, not only the replies.
- `--json` prints the whole reply object.
- `--no-wait` prints the message id and returns at once.

While it waits, a progress line goes to stderr every 30 seconds. Ctrl+C stops the waiting only: the session keeps working. The session's screen shows `message from ayin session send:` above each delivered message, so the operator sees who typed it.

**Prompts.** When the turn opens a popup (a permission question, a plan approval, a picker), `send` prints it with its options and exits with code 3. Answer it, then follow the same turn again:

- `ayin session prompts <session>` lists the open prompts (GetPromptsForSession).
- `ayin session reply <session> <prompt-id> <option-id>` answers one (SendPromptReply). The option id is the number shown, `cancel`, or the option's hotkey. The operator can still answer at the keyboard; whichever answer comes first wins.
- `ayin session wait <session> <message-id>` resumes waiting on the turn.

A chat message sent while a prompt is open is refused, and the refusal names the prompt and its options.

The session server answers these routes only to callers on this machine. A LAN caller gets 403. The routes are `GET /api/session`, `POST /api/session/message {sessionId, text}`, `GET /api/session/message/<id>?wait=<seconds>`, `GET /api/session/prompts?sessionId=` and `POST /api/session/prompts/reply {sessionId, promptId, replyId}`, on the port `list` shows.

## Examples

    ayin session list
    ayin session send 3f2a "what does src/log.ts do?"
    ayin session send 3f2a --all "/task add a --dry-run flag and test it"
    echo "review the last diff" | ayin session send 3f2a -
    ayin session prompts 3f2a
    ayin session reply 3f2a d1d3e75b 0
    ayin session wait 3f2a 87175045-bf1f-482b-bfa4-f1d25538b1de
