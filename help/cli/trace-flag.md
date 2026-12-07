Trace this launch: every turn, every model call and every tool call goes to Langfuse or to any OpenTelemetry receiver.

`ayin -t` is `AYIN_TRACE=on` for one launch. It is set in the environment, so subagents and other child processes of the session trace too. It combines with every other launch flag: `ayin --full -t`, `ayin -t -p "…"`. It applies to a session launch only; subcommands own their flags, so trace one (`ayin indulge …`) with `AYIN_TRACE=on`.

The target comes from the environment, first match wins:

    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / OTEL_EXPORTER_OTLP_ENDPOINT   (+ OTEL_EXPORTER_OTLP_HEADERS)
    LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY                          (+ LANGFUSE_BASE_URL, default the EU cloud)

With neither set, `-t` refuses to start rather than run a session that silently sends nothing. On Windows, keys saved with `setx` reach only terminals opened after it ran.

Each trace is tagged with the id of every model that answered in that turn, and carries `model` and `provider` in its metadata. In Langfuse, filter the Traces table by Tags or by Metadata `model` to compare runs of the same task across models.

A trace carries your prompts, file contents and command output to that backend. Keys alone never turn tracing on; the flag or `AYIN_TRACE=on` does.

## Options

    -t, --trace   trace this launch

## Examples

    ayin -t
    ayin --full -t
    ayin -t -p "build a todo app in index.html"
