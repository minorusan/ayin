Export one session's trace as a nested JSON document: the session, its turns, each turn's rounds, the model and tool calls in each round, and every log line filed under the call that was running when it was written.

Every session records a trace on disk, in `~/.ayin-cli/traces/`, named like its log file. Nothing leaves the machine; sending traces to a backend is `ayin --trace`. Set `AYIN_TRACE_LOCAL=off` to stop recording.

Each node carries `ms`, its `resources` (tokens, output size), `counts`, `attrs`, its input and output, and its `events`. A node the process never closed says `"open": true`: that is where a killed or crashed run was. The `summary` totals turns, model calls, tool calls by name, nudges, refused calls, loop-detector endings, warnings, errors and tokens.

`--html` renders the same document as one offline page: the summary, the flagged evals (click one to jump to its node), and the tree on a timeline. Click a node for its resources, counts, evals, input, output and log lines. It carries everything the trace does, prompts and file contents included, so share it with the same care.

`last` is the default. A number picks the n-th newest (`1` is the last); anything else is a file path.

## Options

    --list           list the newest session traces, numbered
    --out <file>     write the document to a file instead of stdout
    --summary        print only the summary
    --html [<file>]  write a self-contained HTML viewer instead (default: beside the trace file)

## Examples

    ayin trace
    ayin trace --summary
    ayin trace 3 --out run.json
    ayin trace --list
    ayin trace --html
