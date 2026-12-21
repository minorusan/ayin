Sets the session goal, shown above the chat. A goal you type here is carried into every turn alongside your verbatim requests; the auto-derived one is a label only.

Without one you set, ayin keeps the goal itself — one LLM call per prompt that keeps a one-line recap of the direction, unchanged when a message doesn't move it. `/goal <text>` pins your own: ayin stops re-deriving it until you clear it, and your words join the task spec every gate judges against. Bare `/goal` shows the current one; `/goal clear` (or `/goal none`) removes it and hands it back to ayin from your next message.

## Examples

    /goal migrate the reward service off the legacy queue
    /goal
    /goal clear
