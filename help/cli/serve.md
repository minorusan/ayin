One daemon per machine that a client on the network (a phone app) uses to start ayin sessions and talk to them.

`ayin serve` binds every interface on `AYIN_SERVE_PORT` (7780). Each session it starts is an ordinary interactive ayin run with `--remote`: no screen, everything else the same. The session's own routes stay loopback-only; the daemon is the one door the network gets, and every route but `/health` needs `Authorization: Bearer <token>`.

`ayin serve install` starts it at boot: a systemd user unit on Linux, a launchd agent on macOS, a hidden Startup-folder launcher on Windows (runs at logon, not restarted if it dies). On Linux, starting before anyone logs in also needs `sudo loginctl enable-linger <user>`; the command prints it.

## Config

`~/.ayin-cli/serve.env`, `KEY=VALUE` per line; the environment overrides it.

    AYIN_SERVE_CWD     directory a session starts in when the request names none (default: home)
    AYIN_SERVE_PORT    7780
    AYIN_SERVE_TOKEN   generated on first start when absent, and written here
    AYIN_SERVE_NAME    the name /health reports (default: the hostname)

## Routes

    GET    /health                          {ok, name, platform, version, sessions}   no token
    GET    /models                          {defaultCwd, providers: [{id, label, configured}]}
    GET    /models/<provider>               {models: [{id, note?, ctx?}]}   local: [] (the endpoint decides)
    GET    /sessions                        every session: id, cwd, provider, model, state, busy, lastMessageId
    POST   /providers/openrouter/key {key}  verify the key with OpenRouter, then save it to ~/.ayin-cli/openrouter.env
    POST   /sessions {provider, model, cwd?, context?}   start one on that model; 201 when it is ready
    GET    /sessions/<id>
    DELETE /sessions/<id>                   end it
    POST   /sessions/<id>/model {provider, model}   the typed `/model <provider> <model>`
    POST   /sessions/<id>/message {text}    as if typed → 202 {id, queued}; 409 while a prompt is open
    GET    /sessions/<id>/message/<mid>?wait=<s>   lines said since, long-poll ≤ 120 s; carries open prompts
    GET    /sessions/<id>/prompts           popups waiting for an answer
    POST   /sessions/<id>/prompts/reply {promptId, replyId}

Ten wrong tokens from one address within a minute get 429. Plain HTTP: the token is equivalent to a shell on the machine, so use it on a network you trust. A second `ayin serve` on the same machine refuses to start.

`context` (≤ 32,000 chars) is the client's standing brief for the session: the daemon writes it to `~/.ayin-cli/serve/context/<id>.md` and the session reads it as rules, in its system prompt on every turn, through restarts and `/resume`. Ending the session deletes the file.

A session that ended is gone from `GET /sessions` and its routes answer 404. One whose process died shows `alive: false` until the daemon brings it back (within about 15 s).

A session that dies is started again in the same directory on the same model and `/resume`d to its conversation. One that dies within a minute of starting three times running is marked `failed` with its log tail, and left alone. Sessions are detached: restarting the daemon does not end them. Session logs: `~/.ayin-cli/serve/logs/<id>.log`.

## Examples

    ayin serve
    ayin serve install
    curl -s http://<machine>:7780/health
    curl -s -H "Authorization: Bearer $TOKEN" -d '{"provider":"openrouter","model":"<id>"}' http://<machine>:7780/sessions
