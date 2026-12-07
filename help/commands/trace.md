Renders this session's trace as an HTML page and opens it in your browser. The page is rebuilt from the trace file every time you run it, so it shows the session up to now — nodes still running say so.

The page shows the session as a tree on a timeline: turns, rounds, every model call (tokens, context use, retrieval), every tool call with its own measurements, the guards that fired (nudges, refusals, retries), and flags — evals that tripped, such as a slow tool or a round that made no call. Click a flag to jump to its node.

It is written beside the trace, `~/.ayin-cli/traces/<session>.html`, and is fully offline. An argument picks another session: `1` is the newest (normally this one), `2` the one before. Nothing is written when `AYIN_TRACE_LOCAL=off`.

`ayin trace` from a shell does the same without a running session, and can export JSON as well.

## Examples

    /trace
    /trace 2
