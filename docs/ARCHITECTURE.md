# ayin — architecture

A terminal coding agent: a single agentic loop that turns a natural-language task into
read/search/edit/run tool calls against your filesystem, driven by an LLM you host. This
doc describes how the pieces fit.

## High-level shape

```
        you ──► ayin (TUI or headless -p)
                  │
                  │  LLM manager  ── picks the dialect for the active model
                  ▼
                provider  ── ollama · direct (HTTP contract) · resource · openai
                  ▼
        whatever serves the model
                  │
        agent loop ──► tools ──► your filesystem / shell
        (read_file, grep, find_files, write_file, str_replace, bash, explore, …)
```

Everything runs locally. There is **no service discovery, no remote orchestration** — ayin
needs only Node, a POSIX shell, and one HTTP LLM endpoint.

> **[`docs/LOOP.md`](LOOP.md) draws the loop as a state machine** — every state the turn can be in
> and every way out of it, including the clap, the restart chain and its bound, the verification
> budget and the gates on `finish()`. Read it before changing control flow in `agent.ts` / `src/agent/`,
> `lost.ts` or `skeptic-pass.ts`, and update it in the same change.

## LLM connection (`connection.ts`)

The transport under the two *contract-shaped* providers (`direct`, `resource`). A deliberately tiny
HTTP contract, so almost anything can serve it:

```
POST /api/generate   { messages, temperature?, think?, images? }  ->  { content, thinking? }
GET  /api/status     ->  { ok: true, model }
```

The endpoint is resolved by `llmBaseUrl()` in priority order: **`AYIN_MODEL_URL`** env → persisted
`llmUrl` in `~/.ayin-cli/prompts.json` (`/set llm-url …`) → `http://localhost:9100`.

> **One name each, no aliases.** An install still exporting an older spelling gets the localhost
> default, which fails loudly against a remote endpoint instead of quietly resolving to the wrong one.
> Anything that sets the endpoint out of this repo's reach — a shell profile, a launchd plist, a
> systemd unit, a CI file — has to name `AYIN_MODEL_URL`.

Transport details: retries on transient errors, a long timeout (coder models can think for minutes),
and image attach for vision turns. `look` says so when a picture was shrunk below 60 %: layout can be judged, text cannot. A `look` image rides exactly one call, on the NEWEST message: Ollama attaches it to the last message; the OpenAI-compatible provider (`openAiMessages`) appends a user message carrying it when the call ends in tool results, instead of the operator's request rounds back. The receipt tells the model to write down what it sees before its next tool call (`check:vision`).

**Thinking is decided per call, never globally.** `think: true` is sent only on a call whose caller
passed a reason (`LlmChatOptions.think`, a `ThinkReason`); everything else omits the field, which the
endpoint reads as off. `llm/manager.ts#thinkFor` is the one decision: the caller's reason, else the
operator overrides `--thinking` (every call) and `AYIN_OLLAMA_THINK=1` (native Ollama), else off. The
agent loop thinks on exactly three kinds of round (`turn.thinkNext`, consumed by the next call):
`user-prompt` — the first round of a turn, and the round after a queued operator message is drained;
`full-view` — the round that reads a `full_view` / call-of-truth sheet; `edit-failed` — the round that
reads a FAILED `str_replace` / `write_file` / `prefab_edit` (measured: thinking after a landed edit cost
114 s and 13k characters to decide to re-read files already grepped, so a success does not think). Greps, reads, tool follow-ups and every
sub-call (explore, QA, triage, summaries) do not think. A dialect can decide for every round that declares tools
(`toolRoundThinking`): qwen4 `always`, because with thinking off a third of its replies were prose with no call;
glimmer 1.5 `never`, because its template puts the level right after the tool list and switching it re-read the
whole conversation twice per message (36 s and 40 s at 36k tokens). "Never" is that model's lowest level, not
none. Always-high was tried first and made it announce its plan again on 9 of 38 rounds. `--thinking` still wins. A tool round whose reply was all thinking (the endpoint's reply cap is shared with
it) is followed by one round that does not think, whatever the reason. The forced-tool-call route
(`/v1/chat/completions`) cannot think, so a thinking round skips it.

The reply's `thinking` (or the older `reasoning`) is kept apart from `content` and never fed back as
history. An endpoint that cannot think on the active preset answers **400** naming the preset or
model; the transport re-sends the same request at once without `think` (not a retry attempt), and the
call is traced as refused, so a turn never dies over an upgrade and the trace never claims a thought
that did not happen.

**On the trace** every generation carries `ayin.think` (true/false) and `ayin.think_reason`
(`user-prompt` · `full-view` · `edit-failed` · `forced: …` · `off`), plus `ayin.thinking` (the text) and
`thinkingChars` when the model returned one, and `ayin.think_refused` when the endpoint said no. The
round node carries `think`. The summary counts `thinking` by reason and `thinkRefused`; the HTML viewer
shows a "thinking calls" stat, a "thought on" line, a 🧠 badge on each round and generation that
thought, and the thinking text in the node's detail.

**Readable bodies in the HTML trace** (`trace-html.ts#humanize`, at render time in Node, with the `yaml`
package). A JSON input or output is shown as YAML: no braces or quotes, a multi-line string as an indented
block instead of `
` escapes, and JSON nested inside a string (a tool's params) unpacked rather than
escaped twice. A model call's message list is a conversation with a header per role. Keys and role headers
are coloured in the page; event data reads `key=value · key=value`. The page still needs no library and
no network; the `.jsonl` stays the raw source. See [`SETUP.md`](../SETUP.md) for the ways to stand up an endpoint.

### Preflight — no model, no TUI (`src/preflight.ts`, `src/index.ts`)

`dist/index.js` is a GATE, not the app. It runs one check and only then `await import('./app.js')`.

The split is structural, not stylistic: `ui/screen.ts` builds the blessed screen at **module scope**, and
ESM evaluates every static import before any statement in the importing module — so a check written
inside the app cannot run before the terminal is taken, however early in the file it appears. A dynamic
import is the only ordering that holds. Keep `index.ts` free of features: code there runs with no log
sink and no UI, able to talk to the operator only through stdout.

- **Configured is not reachable, and the gate acts on REACHABLE.** `AYIN_MODEL_URL` exported in a shell
  profile passed a presence check on a laptop that was not on that LAN — so the TUI opened, took a
  prompt, and failed with a connection error: the same first-run failure, one step later. So a configured
  URL is *probed* (`/api/tags`, `/api/status`), because reachability is a property of now, not of when it
  was typed. An OpenAI **key** is accepted on presence alone — `/openai` verified it when it was stored,
  and re-verifying every launch spends a request to re-learn a known fact. Cheapest check first, every
  probe bounded by a short timeout, so a dead endpoint fails the gate rather than hanging it.
- **Unreachable but configured** offers **Retry** alongside the menu: a backend still booting must not
  force anyone to reconfigure anything.
- **Unconfigured + interactive**: a plain-terminal menu (readline, before blessed exists). A local Ollama
  is *detected and offered* rather than asked for; every option is **verified** before it is stored
  (`/api/tags` for Ollama, `/api/status` for an endpoint, `models.list` for OpenAI), because storing an
  unreachable URL only moves the original failure one step later. Invalid input re-asks rather than
  failing — the loop exits when ayin works, or when the operator quits.
- **Unconfigured + non-interactive** (`-p`, `watch`, `explain`, no TTY): exits 1 with the same
  instructions. Blocking a CI job on a prompt nobody will answer is worse than failing it.
- **`version` / `update` / `--help`** bypass the gate entirely.

### OpenAI — the default a fresh clone can actually run

**Ayin never escalates to OpenAI on its own.** The older idea — notice the local endpoint is
struggling, quietly ask the hosted model — is gone: a provider that bills per token is chosen, never
fallen into, and "which model am I paying for" must never be a guess.

What replaced it is a plain default. Provider resolution (`llm/select.ts`) ends at OpenAI when
**nothing is configured anywhere** — no `AYIN_LLM_PROVIDER`, no `llmUrl`, no `AYIN_MODEL_URL`, and no
resource surface at the localhost default. That is exactly the fresh-clone state, and it is the
difference between a repo someone can try and one that needs a GPU first: `direct` against a localhost
endpoint that isn't there fails on every prompt with a connection error, which reads as "ayin is
broken", while OpenAI needs only a key and says how to get one.

The dangerous neighbouring case is excluded deliberately: an endpoint that **is** configured but is
merely unreachable — a backend mid-reboot — still falls back to `direct`, provisionally, and re-probes.
Moving a session onto a billed provider because a local service was slow is a charge nobody agreed to.
Gated (`the paid provider is never reached by accident`).

- **`/openai sk-…`** stores the key. It is the `openai_auth` tool's slash command, so it is verified
  against OpenAI before anything is written, lands in `~/.ayin-cli/openai.env` at 0600, and — being
  `slash.secret` — never reaches the input history or the model's context. Bare `/openai` reports
  status. `/set openai-key` is refused and redirects here: it used to write an unverified secret into
  `prompts.json` beside prompt-tuning numbers.
- **The GitHub PAT** (`src/tools/credentials/github.ts`) — for reaching GitHub as the operator without
  a browser and without `gh auth login`, which is interactive and so useless headless. Read in a fixed
  order: `GITHUB_TOKEN` in the environment → `~/.ayin-cli/github.env` (0600, atomic, via the shared
  `envfile` helper) → `gh auth token` **last**. The CLI is a convenience for a workstation that already
  works, never a dependency: it is a subprocess that can hang (bounded to 4 s, probed once per process)
  and its answer belongs to whichever account someone logged in as, which need not be the one this run
  wants — a real case, since a stale `gh` login served an EXPIRED token while a good one sat in the
  file. Hence file-over-CLI. `verifyGithubToken()` checks a token against `/user` and reports the
  login, because a PAT that is merely PRESENT is worth nothing: the failure it prevents is a stored
  token that 401s later, mid-task, blamed on the code. `githubSummary()` reports source + a masked
  token, never bytes. One token, not several — ayin operates on the repo in front of it; point
  `GITHUB_TOKEN` at a different account if a run needs one. **No slash command** — setting it is a
  file or an env var, so nothing is owed to `src/help.ts`.
- **`/model openai`** switches who answers; **`/model local`** switches back. Setting a credential and
  deciding to spend money are two decisions, and the old `/openai` merged them into one keystroke.
  The switch is refused outright when no key is configured — entering a provider that then throws on
  every prompt is a worse failure than refusing, because by then the operator has moved on.
- **WHICH OpenAI model, for THIS agent** (`showOpenAiModelPicker`, `model-picker.ts`). Bare `/model` →
  OpenAI now opens a **second popup**: the chat models the key can actually reach
  (`openAiChatModels()`), ranked and annotated by `rankForAgentic` — the same list `/set-subagent-model`
  and `/set-background-model` already offered. Chosen from the account rather than a table here, so it
  cannot offer an id that 404s and it picks up a new tier with no ayin release.
  - **The main agent was the ONE caller that could not pick.** Subagents, backgrounded runs and corpus
    builds each had a ranked picker; the agent the operator talks to could be repointed only by
    re-pasting the key (`/openai sk-… <model>`), `AYIN_OPENAI_MODEL`, or `/set`. Switching tier is a
    several-times-a-day decision — a cheap tier for the ordinary loop, `gpt-5.5` for the one task that
    needs reasoning — and a syntax that puts your API key in the scrollback is one nobody uses twice.
  - **`/model openai <id>` pins one with no popup**, deliberately: `showDialog` reaches the blessed
    screen, so every TYPED form stays usable where there is no terminal to draw on. Only the already-
    interactive bare `/model` gains a step. Model ids keep their case — the command used to lowercase
    its whole argument, which would hand any mixed-case id to the API as a 404 nobody could read.
  - **`setOpenAiModel` clears `defaultIsGuess`**, and that is the load-bearing half. `resolveUnknownDefault`
    repairs the GUESSED default from the account listing on a 404 and picks the cheapest tier it
    recognises; left armed after a deliberate choice, the next 404 from any cause would silently move
    the operator off the model they picked, invisibly. A model somebody chose is never a guess.
  - **The choice persists** (`writeOpenAiModel`), because `ayin indulge`, `ayin watch` and the next TUI
    are separate processes — the same argument the provider switch already makes. It rewrites only the
    model line: the key is read back from the FILE, never from `readOpenAiKey()`, so a key supplied
    through `OPENAI_API_KEY` by a CI job or a container is never copied onto disk as a side effect of
    changing tier.
  - **The manager is reset afterwards** (`resetModelResolution` + `refreshActiveModel`). `manager.ts`
    caches the model id, the dialect and the context window; `contextTokensFor` differs per model and
    `readCap()` sizes every file read from it, so skipping the refresh leaves a session on a 1M-window
    model still budgeting reads against the old number.
  - **This agent only.** Subagents, `Ctrl+B` runs and corpus builds are untouched, and the confirmation
    line says so — three separate settings that look alike is exactly how one gets changed by accident.
- It runs on the **official `openai` SDK**, a runtime dependency, not hand-rolled HTTP — one definition
  of the base URL, auth header, retry policy and error shape. There used to be a second, hand-rolled
  path (an "emergency fallback" in `connection.ts` that fired when no local endpoint answered) and being
  a second definition is how it rotted: pinned `gpt-4.1`, honoured only the **first** tool call in a
  reply, and evaded the stale-model gate by living in another file. Removed 2026-08-14 along with the
  escalation it served; a gate now forbids any hand-rolled request to `api.openai.com`.
- The client is rebuilt when the key changes, keyed on the key itself — `/openai` can store a new one
  mid-session, and a client captured once would keep using the old key until restart.
- The key reaches the provider through the **provider runtime seam** (`providerCredential('openai')`),
  not by importing the credential module: `llm/providers/*` import nothing outside `llm/`, the same
  rule that keeps `tools/` self-contained. Core knows where secrets live; a provider only knows it
  needs one. The legacy `openAiKey` in `prompts.json` is still *read* there, so an existing install
  keeps working — an upgrade that silently forgets a stored key is indistinguishable from one that
  broke it.

## naamah — the renderer, and the one real submodule (`naamah/`)

`naama` authors a `.puml`; **naamah** turns it into one self-contained page you can pan, zoom and search.
It is a git submodule rather than vendored code or a dependency, and it is the only thing in the project
that earns that: a separate program with its own repo, which renders any `.puml` and for which ayin is
merely one caller. `tools/` and `providers/` were only ever directories of ayin, so splitting them into
repos would have bought nothing but a three-commit pointer dance; naamah was already separate before ayin
knew about it.

It is MIT, has **zero runtime dependencies**, and is declared over **HTTPS** — a stranger cloning the
public repo has no SSH key of yours, and an `ssh://` submodule URL would break every clone but the
author's.

**Rendering is optional, and both failure paths say which piece is missing.** A clone without
`--recursive` leaves `naamah/` empty; a machine without [plantuml](https://plantuml.com) cannot render a
`.puml` at all. In either case designs are still authored and still enforced — only the picture is absent,
and the message names the fix (`git submodule update --init`, or install plantuml) rather than reporting a
generic failure to go and diagnose. An agent that refused to work because a diagram could not be drawn
would be absurd.

**`/naamah` waits for the daemon and reports what it says.** The handler used to fire one `setTimeout`
at 900ms, print whatever `url` held at that instant, and never look again — so on a design where the
daemon takes ~2.1s (measured; a one-type design takes ~1.1s) the operator got *"waiting for the daemon
to report its URL"*, a line with no sequel, in front of a page that was already serving. It polls now.
And a daemon that dies before serving — no design directory, a port it cannot bind, no naamah on PATH —
reports **its own sentence** within ~200ms instead of the operator waiting out a timeout for something
vaguer: `NaamahSession.error` carries what it said, and `spawn`'s `error` event is handled rather than
left to throw, because a missing optional submodule is an ordinary state.

**A design file may be `.js`.** A browser project's source is `.js`, and a design directory whose files
cannot share the extension of the code they describe is one more thing to explain to everyone who opens
it. The CONTENT is unchanged — a design is `declare class X { … }` whatever it is called — so naamah
typechecks a `.js` design through a `.ts` **shadow** in a temp directory and maps the diagnostics back
to the real filename (`TS2304` reports as `Game.js:3:19`, not as the shadow's path). tsc picks its
parser from the extension, which is why a shadow is needed and `--allowJs` is not enough.

**The TypeScript scaffold ships a design that BUILDS.** `.naamah/README.md` described the format and
shipped nothing in it, so the first `naamah build` an agent ran was against an empty directory — the
design gate's first contact with a new project was a failure, on the one turn where nothing is wrong
yet. `.naamah/scaffold/HttpServer.ts` is one real annotated declaration of `src/server.ts`, the file it
sits beside: it typechecks and renders from the moment the project exists, and the next design is
written by copying a file that works rather than from a description of one. It says `unknown` where
node:http says `Server`, because a design directory has no `@types/node` on its own compile line and an
unresolvable name is the one thing that fails this build.

**The submodule pin is a version dependency, and a stale one cost a whole turn.** The `naamah` tool
resolves the binary from ayin's own build, not from `PATH` — one door, deliberately. So when the pin sat
two commits behind the `build` subcommand while the machine's global install had it, ayin ran a naamah
that answered `unknown command "build"`. The tool wrapped that in *"the design does NOT compile"*, which
is a claim about the design and was false; the model read it, concluded that this environment's naamah
has no `build`, and ended the turn with no implementation written — the design gate stopped the work it
exists to unblock. Two fixes, and the second is the one that generalises: the pin moved forward, and a
CLI-level refusal (`unknown command`, `ENOENT`) is now reported as a **toolchain** fault that says to
carry on ungated, never as a design failure. Same rule as `buildcheck.ts` — absent is not failed.

One thing worth knowing about the pipeline: naamah reads its entity metadata out of the **rendered SVG**,
where a package survives only as its label string. That is why the machine-readable half of a design rides
in `' naamah:` comments — plantuml strips comments before rendering, so naamah never sees them, while the
label stays whatever a human wants to read.

## The design workflow is OPT-IN (`/naamah on`)

**It was the default, and being the default is what was wrong with it.** *"DESIGN BEFORE CODE — the
default workflow for any task that adds or changes behaviour, not an option you offer"* sat in the
system prompt of every turn: 3,377 characters of vocabulary, format rules and a four-step procedure, on
a repo that may hold no design at all and an operator who never asked for one. That is not a
preference the prompt expresses, it is an INSTRUCTION — and it was obeyed, so a turn that should have
been one edit began by making a design directory.

**Two things are gated, and both are necessary.** The text now lives in `prompts/ayin/naamah.txt` and
is appended only when the mode is on, the same shape `brevity.txt` and `logCoverage.txt` use. And
`modelTools()` filters the `naamah` tool out of the catalogue when it is off — withholding the prompt
alone would leave a tool in the list with no instructions for it, which is how a model invents its own
workflow for one. `getAllTools()` keeps it, so `/help` and name resolution are unaffected.

**The plan grounding is gated with it.** `plan/node` restates the sketch step deliberately — measured,
the model followed the turn's volatile grounding over a 10k-token prefix and skipped the sketch twice,
so recency beats position. That cuts both ways: left in place with the mode off, the grounding would be
the one voice still ordering a design directory the operator had switched off.

**The page is not gated.** `/naamah <dir>` and bare `/naamah` still serve a design that exists —
looking at one is not the same as being told to make one. `/naamah on` and `/naamah off` are the flag;
anything else is the page.

Measured with the flag off: `modelTools()` offers 28 tools instead of 29, `naamah` is absent, the
system prompt drops from 12,127 to 8,718 characters, and a real turn asking for a one-line comment made
the edit and created no `.naamah/` directory.

## Entangle — the design is a constraint, not advice (`src/entangle/`)

Two loops. In the **design loop** the operator and the agent draw a diagram together and the agent is at
its best: reasoning, confirming, rejecting against real code. Nothing is enforced; nothing should be. The
operator then says the design is settled, the agent calls **`entangle(path)`** with the diagram it has
just been working on, and the **implementation loop** begins — where every write is checked against that
diagram mechanically, before it lands.

**Why a gate rather than an instruction.** Measured on a real Unity sprint (36 designed types → 38 built):
the model kept every stated PROHIBITION — not one forbidden assembly reference — and discarded the
PRESCRIPTIONS. Two specified integration points into existing code were never touched; a designed
five-type view layer vanished and six types in a different shape appeared; two interfaces were invented
purely to mediate calls the diagram had going direct, one turning a direct call into a two-way
dependency. The type *count* barely moved, which is why review caught none of it.

That asymmetry is not a competence gap. A prohibition on a named token is satisfied by not typing it —
free, local, verifiable without leaving the file. A prescription to USE WHAT EXISTS costs tool calls to
find, read and trust something else, and forbids solving the problem locally. Inventing an interface costs
one file and compiles first try. Cheap-and-wrong beats expensive-and-right every round, and no wording
changes that arithmetic. So entangle is **not** a prompt: it costs zero tokens, and a violating write
simply does not land.

### The rules

| Rule | Checks | When |
|---|---|---|
| `CLOSURE` | a type the design does not declare | every write |
| `MEMBER` | a **public** member the design does not list | every write |
| `DOMAIN` | a reference the file's own manifest forbids | every write |
| `ADOPTION` | a designed type nothing implemented | end of task |

**Private members are free.** That is the implementation freedom the operator explicitly wants — and
over-constraining it is counterproductive: a model that cannot declare anything hides structure in
tuples, dictionaries-as-objects and 200-line methods, which is worse and invisible to a surface diff.

**Identity, never cardinality.** 36 → 38 looks healthy and hid 15 surplus plus 9 missing.

**A stop, not a denial.** ayin's tool guard denies-and-continues, which is right for a loop guard and
exactly wrong here: tell a model "you cannot put that type there" and it renames it, relocates it, or
inlines it into a long method. The denial invites the workaround. A violation halts the turn and reports
**STOP · the gap · the options** — options being the *agent's* to propose, since it just did the work and
knows why it wanted the deviation, which no graph query can reconstruct. The determinism is in raising
the stop; the decision is the operator's.

**The design file is read-only while entangled.** Without that, the workaround moves up a level: the model
amends the diagram to legalise its own violation and the gate then certifies the drift.

**Bilateral, not frozen.** A first diagram is wrong, seams appear, and amending is a legitimate outcome —
the gate exists to make change *negotiated* rather than unilateral. Detection is per-write for a reason
beyond cost: at round 3 a gap has two honest resolutions, change the code or change the design, and both
are cheap because nothing depends on either yet. At round 40 twenty things consume the invention, the
design can no longer be moved to meet the code, and an adapter is the only move left. Late detection does
not merely cost more — it removes the design-change option, which is how an architecture becomes a
compatibility layer nobody chose.

### Dart is a language the corpus can SEE (`entangle/languages/dart.ts`)

`languageFor()` looks like entangle's business and is not only entangle's: the corpus walk
(`indulge/discover.ts#walkSources`) uses it to decide which files exist, `targetsFor()` to decide what a
file declares, and `importEdges` to follow the reference graph. A language it does not know is a language
the corpus cannot see at all — measured on a real Flutter app, every domain scoped to `client/lib`
discovered **zero** files, and the build reported "matched nothing", which reads as "there is no such
feature".

`dart` is the third implementation: `pubspec.yaml` is the dependency unit (name + `dependencies` +
`dev_dependencies`, read without a YAML parser), a leading underscore is the whole visibility system,
`mixin` declares a surface, generated `*.g.dart` / `*.freezed.dart` are excluded because a question about
generated code answers nothing, and the builtin list carries the Flutter furniture (`Widget`,
`BuildContext`, `Future`) — a false stop on `Widget` would make the tool unusable in the one ecosystem
this file exists for. Verified against the real app: `_ChatPaneState` with 57 members, `abstract
ChatTransport` with 4, package refs, and a `.dart` relative import resolving to the file it names.

### A SCOPED domain seeds inside its scope

Two bugs the Flutter run exposed, both of which made a scoped domain meaningless:

- **`explore` searched the whole repo.** Every candidate was then refused for being out of scope, so
  `chat` scoped to `client/lib` got zero seeds from the search that exists to find them — it had named the
  backend's chat files. A scope is the operator saying where to look; the search now starts there.
- **The path-word top-up required the domain name CONCATENATED in a path** (`joined.length < 6` returned
  nothing for `chat`), and it returned ABSOLUTE paths where every other seed is repo-relative — so when it
  did fire, later reads resolved nowhere. Inside a scope it now matches the domain's words, ranked (whole
  name in the path, then most words matched, then shortest path). Unscoped it keeps the narrow
  concatenation rule, which was measured: word matching across a 3454-file tree returned 67 loose seeds
  for "reward service", and sixty-seven bad seeds cost a night of questions each.

Together these turn four Flutter domains that discovered the same 18 shortest-path files into `chat` → 35
files, `diary` → 15, `updates` → 5. Gate: `npm run check:dart`.

### Language-agnostic by construction

The diagram is universal; enforcement is not. A C# dependency unit is an `.asmdef`, a JS one is a
`package.json`, Python's is something else again. So `check.ts` holds the rules and knows nothing about
any language, while a `SurfaceLanguage` answers two questions per language — what does this file declare,
and which domain does it belong to. Two implementations ship (`languages/csharp.ts`, `languages/typescript.ts`);
a third is one file plus one registry entry, with no change to the rules.

Declarations only — no bodies. Which is also the honest boundary of the guarantee: the skeleton is
enforced, the flesh is not. Semantics like *"the MAX of live multipliers, never the product"* live inside
method bodies and are invisible here; that is a separate judge-based pass, deliberately not part of this.

A file in a language with no implementation passes rather than being refused — the alternative is
blocking a `.md`. What must never happen is treating "cannot check" as "checked and fine" for a language
we *do* handle, which is why a malformed manifest yields no domain instead of an empty allow-list.

## One door to the model, and two hooks out (`src/tools/runtime.ts`, `src/tool-wiring.ts`)

**`llm/manager.ts` holds the only `provider.generate` call in ayin.** Everything that generates — the
agent loop, goal derivation, judges, summaries, plan mode, and every tool — passes through `llmChat`.
A gate asserts the count is exactly one outside `providers/`.

Tools used to be a second door: `explore` and `diagram` imported `llmChat` from the
manager, and seven tools imported the logger. Each import is a hard edge from a tool to ayin's source
layout, and the reason `tools/` cannot become a package of its own. Both now arrive as **delegates**:

```
core ── ensureToolRuntime() ──► tools/runtime.ts ──► toolLlm().ask(messages)
        (tool-wiring.ts:            (the seam)          toolLog().info(event, fields)
         the one implementation)
```

**`tools/` imports nothing outside `tools/`** — a gate asserts it, because the property is one `../`
away from being lost. A tool does not know what a provider is, that dialects exist, or that a GPU is
being arbitrated. `runtime.ts` itself has no imports at all: it *declares* what it needs and core
satisfies it, which is why `ToolProcess` is a structural shape rather than node's `ChildProcess`.

| Was imported | Arrives as |
|---|---|
| `llm/manager` (3 tools) | `toolLlm().ask(messages)` |
| `log` (7 tools) | `toolLog().info/warn/error/debug` |
| `ui.addMessage` (2) | `toolReport(message)` |
| `shell.spawnShell/killTree` | `toolShell().spawn/kill` |
| `editor.openInEditor` (2) | `toolOpenInEditor(path)` → `Promise<boolean>` |
| `prompts.getConfigString` | `toolConfig(key)` |
| `prompts-service` (3 + a type) | `toolPrompts(namespace)` — the tool names WHAT, never where |
| `connection.llmBaseUrl` | `toolBackendUrl()` |
| `entangle.languageFor` | `toolStructure().handles/of/facts` — per-language source structure |
| `qa/probes` | **moved out** — see below |

`ToolLlm` deliberately takes no sampling options: nothing sets any today, and an
accepted-then-ignored `temperature` looks honoured for a year.

Prompt bundles resolve **on call**, never at module scope. `const p = toolPrompts('ns')` at the top of
a tool file would throw at *import* time when the runtime is not yet wired, turning a wiring mistake
into an unloadable module.

**Two seams load lazily, and that is load-bearing.** `ui.js` creates the blessed screen at module
scope, and `editor.js` reads `HEADLESS` from it — so importing either takes over the terminal. Wired
eagerly, merely importing `tool-wiring.ts` painted escape codes into whatever was running, which is how
a stray one-line probe script once hung for fourteen hours. `report` and `openInEditor` import their
module on first use; importing the wiring, a tool, or an executor is now silent.

**An unwired runtime throws.** A tool that silently skipped its model call, or dropped its log lines,
would look like it worked — the same rule the prompt bundle follows.

**Wiring is idempotent and every entry point does it.** Built in `tool-wiring.ts` and called from the
registry, `plan/`, `explain/` and `index.ts`. This is not belt-and-braces:
wired only inside the registry, the delegates existed only because something else in the process
happened to import the registry first. `-p` and the TUI load `agent.ts`, which does — so it worked.
`ayin explain` and `ayin watch` do not, and would have thrown on the first tool that logs. A gate now
fails any module that imports a tool implementation without wiring the runtime; it caught four such
modules that a two-level grep had missed.

### The two hooks, for side software

Both are subscribe-and-forget, and ayin never learns who is listening.

| Hook | Where | Receives |
|---|---|---|
| `addLogSink(fn)` | `log.ts` | every log entry, from ayin and tools alike |
| `addLlmSink(fn)` | `llm/manager.ts` | every model call: `model`, `promptChars`, `replyChars`, `ms`, `toolMode`, `error?` |

`addLlmSink` lives on the single generate path on purpose — a hook anywhere else would be a hook with
holes. It fires on failure too, because a failed generation is what a monitor most wants. A throwing
sink can never fail a generation that already succeeded, and a throwing *log* sink is dropped after
three failures rather than being allowed to throw on every entry for the rest of the session.

`promptChars`, not tokens: the number available without a tokenizer, and named so it cannot be mistaken
for one.

## LLM providers (`src/llm/provider.ts`, `providers/`, `select.ts`)

The port between ayin and whatever serves its model. `generate()` and `status()` are required;
everything else — `models`, `setModel`, `acquire`, `authority`, `telemetry`, `events` — is an
optional capability, and **an absent capability renders as nothing**: no error, no dead spinner, the
feature simply is not part of that installation.

| Provider | Speaks | Declares tools | Chosen by |
|---|---|---|---|
| `direct` | the HTTP contract above | prompt | the default; anything with an endpoint |
| `resource` | a backend exposing an llm **resource** + authority layer | prompt | probe, or `AYIN_LLM_PROVIDER=resource` |
| `ollama` | Ollama's `/api/chat` directly | **native** | `AYIN_LLM_PROVIDER=ollama` — explicit only |
| `openai` | the OpenAI chat API | **native** | `/openai` at runtime — never automatically |

**Who declares the tools** (`LlmProvider.tools`) is the one property that changes the prompt. Over a
text-in/text-out contract there is nowhere to put tool schemas, so ayin describes all 14 tools and the
call format in the system prompt and parses calls out of the reply — `'prompt'`. A provider talking to
a runtime directly hands over the schemas instead, the runtime renders them in its own chat template
and returns parsed calls, and ayin renders those back into the canonical text form so the loop and
`parser.ts` never learn the difference — `'native'`. In native mode ayin **must not** also carry a
catalogue: the model would read the same tools twice, in two formats, with two sets of instructions.
Measured — declaring 2 tools added 331 prompt tokens (~2K for the full set), spent entirely on
duplication, and one run's judgement visibly degraded.

Native mode also removes a failure the text contract cannot avoid. Qwen3-Coder is trained to wrap
calls in `<tool_call>…</tool_call>`; over the text contract that wrapper is a generation boundary —
measured three separate times, the model emitted it and generation stopped there, leaving a run with
zero tool calls. Declaring tools makes the runtime parse the syntax the model was actually trained on.

**`select.ts`** resolves, in order: runtime override (`/openai`) → explicit config → probe → `direct`.
An **inconclusive** probe (endpoint not answering, e.g. a backend still booting) picks `direct`
*provisionally* and re-probes at most every 30s, so recovery needs no restart; the upgrade is one-way
(`direct → resource`) because a held authority must not have the ground moved under it. `ollama` is
never chosen by probe: on a shared GPU, two writers is the race the authority layer exists to prevent,
so a box with no backend gets it **by asking**. `openai` is never chosen by anything but the operator,
because it bills them.

## LLM manager & dialects (`src/llm/`) — model-agnostic core

ayin is **model-agnostic**. The only thing that genuinely differs between open coder models
is *how tool calls are formatted and parsed*. That difference is isolated behind one seam so
the agent loop, the tools, and the transport never need to know which model is in use.

```
agent loop / tools
   │  llmChat / llmCall            (transport: messages → text)
   ▼
manager (manager.ts)  ── reads GET /api/status → {model}, picks the matching ModelDialect
   ▼
dialect  ── toolCallInstructions (→ system prompt) · parse(raw) · renderToolCall · renderToolResult
```

- **`types.ts`** — the `ModelDialect` interface: `matches(modelId)`, `toolCallInstructions()`,
  `parse(raw)`, `renderToolCall(call)`, `renderToolResult(body)`, and the optional
  `stripReasoning(raw)` below.
- **`dialects/reasoning.ts`** — **the leaked reasoning channel.** A thinking model emits two channels
  and the runtime is supposed to separate them, so the reasoning arrives in a field of its own
  (Ollama's `message.thinking`) that ayin never reads. When that separation fails the monologue
  arrives inside `content` instead. Measured on a `qwen3.8` class model *with the runtime already told
  `think: false`* — the flag stops the runtime **splitting** the channel, not the model **thinking**,
  so the block lands in `content` behind the model's own `[thinking]` header, which carries no angle
  brackets and never closes. Three replies in 220; intermittent, which is why this is a strip and not
  a setting. `stripReasoning()` removes closed `<think>…</think>`/`<thinking>…</thinking>` blocks
  anywhere, and drops an unterminated opener (a `<think>` that never closes, or a line that is exactly
  `[thinking]`) to end of text. The `[thinking]` form is anchored to a line start so prose that merely
  mentions it survives; over-stripping would eat a real answer, which is the worse failure.
  It **may return empty**, on purpose — see below. Gated by `npm run check:qwen`.
- Why it costs more than an ugly reply: Qwen's guidance is that historical turns carry the final
  output only, never the thinking. Left in, the monologue is replayed into every later prompt, so the
  window grows and the model is primed to do it again — the same mechanism `agent.ts` documents for a
  neighbouring bug, where anything sitting in an assistant turn becomes a worked example the model
  imitates. It is also where "this model feels slow" comes from: the tokens are real and they are
  spent on text nobody wanted.
- **Applied in `manager.ts#llmChat`, once, to the reply every consumer shares — deliberately NOT in
  `parse()`.** `parse()` would clean the prose and still miss the three branches in `agent.ts`
  (continue-nudge, deferral, unwritten-claim) that push the **raw** response into the window, which is
  exactly where a monologue must not land. One place on the shared path serves agent, QA, plan,
  presenter, explore, indulge and every connector — the same argument the `tool_call_without_tools`
  guard beside it makes. It logs `reasoning_channel_stripped` when it fires, and never throws.
- **Empty is a legal result here, unlike Maradel's chat path.** An agent loop's correct answer to "the
  model produced only reasoning" is to notice there is no answer and re-ask, which `agent.ts` already
  does bounded by `MAX_CONTINUE_NUDGES`. Maradel makes the opposite choice for its chat UI (a bubble
  with a monologue beats an empty bubble, and there is no loop there to re-ask).
- **`dialects/xml.ts`** — a shared base for models that use ayin's XML tool-call convention
  (`<function=name><parameter=key>value</parameter></function>`, results framed in
  `<tool_response>…</tool_response>`).
- **`dialects/gemma.ts`**, **`dialects/qwen.ts`** — concrete dialects. They differ only in the
  exact wording that elicits the cleanest formatting; parsing is shared (the parser tolerates
  both the canonical Qwen form and Gemma's fused-tag variant).
- **`manager.ts`** — resolves the active model from `/api/status` (`refreshActiveModel()`,
  refreshed at startup in headless and lazily otherwise) and selects the first dialect whose
  `matches()` is true (default: gemma). Every LLM call in ayin routes through here.

- **`dialects/glimmer.ts`** — Muse Glimmer's **ATEM** format, which shares nothing with the XML base:
  `<atem:function_calls><atem:invoke name="x"><atem:parameter name="k">v</atem:parameter></atem:invoke></atem:function_calls>`,
  turns routed by ` to=<recipient><|message|>` and closed with `<|eot|>`/`<|eom|>`, results framed as
  `<tool_output>`. Every token is taken from Ollama 0.32's reference implementation
  (`model/parsers/glimmer.go`, `model/renderers/glimmer.go`) rather than from an observed reply, and
  the instruction text is near-verbatim from the renderer because that is what the model was trained
  against.

  It is needed **only on the prompt-declared path**. `providers/ollama.ts` sends a `tools` array, so
  Ollama's own parser extracts the calls (`toolMode: 'native'`) and ayin never sees ATEM. The resource
  gateway forwards no tools array — and `glimmer.go` bails out of tool extraction on
  `len(p.tools) == 0` — so the markup survives into the reply text and something must read it.

  **Glimmer 1.5 requires native tools** (`requiresNativeTools`, by model id). Its renderer tells the model
  which recipients exist; with no tools declared those are `self`, `commentary` and `user`, so a call asked
  for in prose is addressed to the user and its result returns as the user's words. Seen on one session: a
  tool name leaked into the reply ("…searchability.bash") and no reasoning came back. `runTurn` waits for
  the model to be known before the first prompt is built: a message that arrived while a session was starting
  got a prompt for the fallback model, and the reply was a mangled call printed as prose.
  The gateway in front must forward `role: "tool"`, `tool_name` and `tool_calls`: one that flattened them to
  `user` made the model re-run a call it had the answer to in 3 of 4 probes, against 0 of 5 with them kept.

- **`dialects/glm.ts`** — GLM 4.5/4.6/4.7: `<tool_call>NAME` on the opening line, then alternating
  `<arg_key>`/`<arg_value>` pairs, closed with `</tool_call>`. Taken from `zai-org/GLM-4.7-Flash`'s own
  `chat_template.jinja`, which also `tojson`s every argument — so the trained format carries
  `<arg_value>"src/thing.ts"</arg_value>`, quotes included. `decodeArgValue()` unwraps that, and the rule
  is deliberately per-parameter: non-string JSON always decodes, a quoted string decodes for structural
  parameters (`path`, `pattern`), and for VERBATIM parameters (`old_str`, `content`, `command`, …) only
  when it carries a JSON escape. Source text that legitimately begins and ends with a quote —
  `"use strict"` — must keep it: unquoting there does not fail loudly, it writes wrong bytes into a file.

  **`requiresNativeTools = true`, and for GLM it is not a preference.** `<tool_call>`/`<arg_key>`/
  `<arg_value>` are SPECIAL TOKENS in this family's vocabulary: the runtime strips them from the text it
  returns, and with no `tools` array there is no parser to collect them either, so a call is not mangled
  — it is DELETED. Measured through the gateway on `glm-4.7-flash:q4_K_M`: `evalTokens=13`,
  `thinkingChars=0`, `content=""` on three consecutive rounds, and the agent reported
  "Tool calls: 0 · nothing was read" for a task whose first step was to read one file. A fourth run
  leaked the *tail* of a call as text (`…</arg_value></tool_call>`) — the opening tokens consumed, the
  remainder not. Nothing in a prompt can fix a token removed before the text exists, so the schemas go
  to the runtime; the parse path above remains for the leaked-remnant and legacy cases.
  `truncated()` also excludes fenced code and requires a line-start opener, because `Dictionary<string,
  float>` in prose was being read as a cut-off call — a wasted retry round on every mention, in a C# repo.
  Gate: `npm run check:glm`.

**Adding a model family** = implement `ModelDialect` (or extend `XmlToolCallDialect`) and
register it in `manager.ts`'s `DIALECTS`. A few lines. Insert **before** `GemmaDialect`: `DEFAULT` is
derived from the last entry, so appending would silently change the fallback for every unmatched model.

#### Resolution is RETRIED until it lands

The dialect is how tool calls are formatted, so an unresolved model id is not a cosmetic default — it
is a model being taught another family's syntax on every round.

Resolution used to be attempted **once per process**, with the latch set *before* the attempt. One
missed `/api/status` — a backend still booting, an authority not yet held, a provider still
provisional — pinned `cachedModelId` to `''` and the dialect to the gemma DEFAULT for the whole
session, silently. Measured in a real bundle as `"model": "unknown", "dialect": "gemma"` against a
qwen3-coder endpoint; the operator's evidence was "the model emits `<function=`", which reads as a
model quirk and is not one — `<function=` is exactly what the qwen dialect expects, and gemma's
parser could not read it.

Now `ensureRefreshed()` stops when resolution **succeeds**, not when it is first attempted: it re-asks
on the LLM call path, every `MODEL_RETRY_MS` (5s), up to `MODEL_MAX_ATTEMPTS` (12) — and when it does
give up it logs `llm_model_unresolved` naming the fallback dialect, because a fallback that is silent
is the whole bug. `resetModelResolution()` clears the id whenever the **provider** changes, so the old
provider's dialect cannot survive a `/model` switch. `modelResolution()` exposes the state, and the
`/debug` manifest carries **`dialectSource`** — `matched the served model` / `chosen by the operator` /
`FALLBACK — model never resolved` — so a manifest can never again state "gemma" without saying why.

#### Native tools over the gateway (`resourceNativeTools`, OFF by default)

Ollama attaches a **parser** to each model, and they do not agree about what to do when the caller
declares no tools. `glimmer.go` and `qwen3-coder` bail out of tool extraction on `len(p.tools) == 0`,
leaving the markup in the text — which is what makes prompt-declared tools work. **`qwen3.5` (which
serves `qwen3.8`) has no such guard**: it consumes the opening `<function=NAME>` tag as it streams,
emits no call because it has nothing to match against, and returns orphaned `<parameter=…>` blocks
with the tool NAME already destroyed. Nothing downstream can recover a name deleted upstream, so no
dialect can fix it — measured as an agent that ran zero tools and then told the operator its "tool
calls are being discarded by the harness", which was true.

The cure is to stop pretending there are no tools. With the flag on, the resource provider declares
`tools: 'native'`, sends the schemas as `body.tools`, and the gateway (`POST /api/generate`) routes
them through `chatToolStep` so Ollama's own parser does the work and returns structured calls. Those
are rendered **back into the canonical `<function=…>` text** before leaving the provider — exactly as
`providers/openai.ts` does — because everything downstream reads text, and a second structured path
would be a second agent loop in all but name.

**Off by default on purpose.** Prompt-declared tools work today for every model whose parser has the
guard, and switching an install wholesale is a behaviour change rather than a bug fix. Turn it on with
`/set resource-native-tools true` or `AYIN_RESOURCE_NATIVE_TOOLS=1` — required for `qwen3.8`, optional
for the rest. The qwen dialect turns it on by itself for `qwen3.5`, `qwen3.8` and `qwen4`, glimmer for 1.5. Both halves are backwards compatible: a client that sends no `tools` gets `{content}`
byte for byte as before, and a gateway that ignores the field changes nothing.

#### The context window is REPORTED, never invented

Three numbers described one window and none of them agreed. The session meter said **65536** — a
hardcoded fallback in `tokens.ts`, reached whenever the endpoint does not serve `/api/estimate`,
which is almost always. The indulge budget said **16384** — `LOCAL_DEFAULT_TOKENS`, a default for the
*ollama* provider on a session using the *resource* provider. The active preset actually granted
**40000**, and the resource layer had been reporting it as `ctxSize` the whole time; nothing asked.

An operator therefore watched a bar promising four times the room they had, while the runtime
truncated the prompt in silence — and every budget derived from the window was sized for less than
half of it (27,033 chars of source where 66,000 fit; 4 answers batched per call where 12 fit, so
**3× the LLM calls** on a run measured in hours).

`ProviderStatus` now carries an optional `contextTokens`. The resource provider reads it from the
`llm status` op (one request, strictly more than the `{ok, model}` endpoint gave, falling back to that
endpoint so a backend without the op does not read as down); the ollama provider reports the `num_ctx`
it sets itself, where it is fact rather than estimate. `manager.ts` caches it from the same call that
learns the model — they change together, and reading them from two places is how they drift — and
exposes `activeContextTokens()`, which both `tokens.ts` and `indulge/budget.ts` now consume.

**Zero means unknown, and no consumer may substitute a number of its own.** The status bar renders an
unknown window as `12k/? tokens` rather than a percentage of an invented denominator: a meter that
invents its scale is worse than no meter, because it gets consulted.

#### Compression fires on the BUDGET, never on message age

The window was starved while it sat empty. Every `<tool_response>` older than the four most recent was
rewritten down to 2,000 characters, permanently, on every round — a rule that asked about MESSAGE AGE
and never about the window. Measured on one real session on a 65k model: the prompt climbed to 21.4k
tokens by round 5, dropped to 15.7k at round 6 as the first results aged out, and sat near 13.8k for ten
more rounds. Thirty-six tool calls' worth of evidence shredded with **42,000 tokens of headroom
unused**, after which the agent re-ran greps whose answers it had already been given and thrown away.

`compressOldest` now triggers on the budget: nothing is touched until the prompt passes 75% of it, and
then only the oldest results, only until the prompt is back under 35%. On a 65k window that threshold is
~47k tokens — above every interactive round this machine has produced, so in practice full history now
reaches the model and the function does nothing. The four most recent messages are a floor it never
touches; what actually decides how much history stays verbatim is the budget, which stops as soon as the
prompt fits.

Compression is still **written back** into the window, one-way. A message compressed this round must
arrive compressed next round or every token after it moves and the server re-prefills the whole prompt.
Demand-driven compression is *kinder* to that cache than the old rule, which re-compressed a
newly-aged message every round or two and churned the prefix each time.

**One deep cut, not four shallow ones.** Every pass costs one full re-read. It stopped at 60%, which on a
262k window left 40k tokens of room: one task compressed four times and waited 4.4 minutes after each. A
result is cut to 2,000 characters first; if that is not enough, to 400 — in a long session the stubs of
earlier passes are most of the window. The whole result stays available through `full_view`.

**Everything that drops history drops it in one bite.** The message backstop (`WINDOW_HARD_MAX`, 600) removed
one message per push. A session that reached it re-read its whole prompt on every round from then on, 5.2
minutes each at 195k tokens. It now cuts to 70%.

**A queued message does not abort a long round.** A message typed while the model works aborts the request so
the next round can use it, except when the last prompt was over 32k tokens (`rereadIsCostly`): cut off while
the server is still reading, the read starts from zero. The message is drained before the next round.

The order is deliberate — compress, then let `trimToContext` evict. Losing the middle of an old result
is a smaller loss than losing the whole message, so eviction is the last resort and not the first thing
the budget reaches for. Gate: `npm run check:window` asserts that a window which FITS is not touched at
all (the starvation bug), and that one which does not is cut oldest-first, stops early, and spares the
tail.

**Eviction is written back too.** `trimToContext` overshoots on purpose (down to 70% of the budget) so
the rounds after it append to an unchanged prefix. It is a pure function over the message list, and
`buildMessages` used to return its result without touching `conversationWindow` — so the next round
rebuilt from the whole window, was over budget again, and cut at a later message. Reproduced on a 16k
window growing one exchange per round: the first kept message moved in 11 of 11 rounds, a full
re-prefill each time. `buildMessages` now removes from the window exactly the messages the trim dropped — but only when the
window size is known: against the conservative fallback the trim still shapes that one prompt and
persists nothing, because a guess must not destroy history a larger model had room for.
The price is the one compression already pays: what is evicted is gone, so switching to a larger model
later does not bring it back. Gate: `npm run check:gates` fills a window past the budget and asserts the
next round only appends — when an endpoint reports the window. With none reachable that assertion is
skipped, since nothing is persisted against a guess.

#### The calls already made are in the prompt, always

Nothing carried them. `recordTool` and `transcribeTool` both write to disk — for the operator and the QA
gate — and are never read back to the model; `gatheredFacts` carries explore results only;
`guardDirective` carries the calls that were BLOCKED. The set of calls that ran and *worked* lived
nowhere but the history, and history is exactly what gets compressed and evicted. From the model's side
a result that scrolled out is indistinguishable from a call it never made.

So `buildMessages` rebuilds a ledger into the volatile block every round: one line per call — the call,
and enough of the outcome to know whether asking again could possibly help. It survives every
compression and eviction below it by not living in the history at all. The render is bounded to the 60
most recent with a seam naming what was omitted, because "what did I just try" is asked far more often
than "what did I try first", and a 300-call turn would otherwise put 13k tokens of its own bookkeeping
in front of the model — this fix in reverse.

**Since 2026-11-02 the ledger, the evidence block and the explore facts are NOT in the volatile block.**
They are a backup of history, and while nothing has been evicted or masked every one of them repeats a
tool result that is still in the window. In the tail they were ~19k tokens that changed every round,
and on a hybrid/recurrent model (qwen3.5/3.8) the server can resume only from checkpoints it saves
~512 tokens before a prompt's end — so with a tail longer than that, no checkpoint ever preceded the
point where the prompt changed, and every round re-read the whole prompt (Ollama logs it as *"forcing
full prompt re-processing … hybrid/recurrent memory"*; ~75 s per round at 50k tokens, session
6c36b7f6). Now `buildMessages` renders the three as one backup and sends it only once history has
actually been lost — as an `<earlier-findings>` message right after the system prompt, re-rendered when
`trimToContext` evicts or `compressOldest` masks (`eviction_digest` in the log) and frozen in between,
so it sits in the stable prefix. It also outlives the turn: reset with the other per-turn counters, it
vanished from the front of the prompt and the first round of the next turn re-read everything (4.6 and 5.4
minutes in one session). `trimToContext` reserves its size. The volatile tail keeps only what
genuinely changes between rounds: the round counter, blocked calls, plan progress, the CTA reminder.

**Per-turn context lives in the system message** (`<turn_context>`): the task line (dropped when the
verbatim spec already carries it), a restored summary, the plan, research and the corpus are set once
when a turn starts, so there they cost one cache invalidation per turn. In the tail they were ~1,000
tokens, and the tail is re-sent after the newest messages — the prompt diverges where the old tail
began, so on a hybrid model the WHOLE tail must fit inside the ~512 tokens before the checkpoint. Measured
on session 1d766269 after the fixes above: the common prefix grew to within ~1,030 tokens of the end and
still missed the checkpoint every round. `check-gates` now asserts the tail stays under 1,200 characters.

**…and then out of the system message too, into the turn's own prompt** (`placeTurnContext`). "One
invalidation per turn" was the whole bill at 90k tokens: a new prompt — even "go" — changed the system
message, so the first round of every turn re-read the entire conversation (session d08c605d: 152 s and
184 s before the first token). The task spec (earlier messages; this turn's own is not repeated), the
task line, a restored summary, the plan, research and the corpus are now rendered ONCE, at the first
build of the turn, as a `<turn_context>` block prepended to that turn's prompt message in
`conversationWindow` (framing line: `prompts/ayin/turnContext.txt`). That message has not been sent
yet, so nothing cached moves; afterwards it is ordinary append-only history, and the system message is
byte-identical for the whole session. `check:rules` asserts both.

**In chat (`inTask()` false) there is no task spec and no framing line.** The earlier messages are already in
the history; sent again on every message as "every step is a requirement", they made the model read the
conversation as a document and answer its first line again (a "morning" returned three messages later). A
message the window has lost goes in as `<earlier_messages>`; with nothing to add there is no block at all.

Every user message (the turn's prompt and any message queued into a running turn) starts with
`[sent Sun 2026-12-13 14:41 +02:00]` — and, after a gap of 10 minutes or more, `· 3 h 12 min after the previous
message` (`agent/clock.ts`). The model has no clock; without it a resumed session reads as one continuous
moment. It is history, so the cached prefix never moves; `placeTurnContext` strips it before matching the
prompt against the task spec.

Two bugs made this worse, both fixed with it. `windowSize` shipped as **20** in `prompts.ts` while
`agent.ts` documents 0 (AUTO, trim by tokens) as the default, so the window slid by one message every
round — no prefix reuse on any model, and the model forgot its own reads after ten calls. And
`trimToContext`'s one-bite eviction trimmed a COPY: the evicted messages stayed in the window, so the
next round recomputed the cut and slid by one again. The eviction now removes them from
`conversationWindow`.

#### The token estimate is MEASURED, not assumed

Every budget above divided characters by a flat `CHARS_PER_TOKEN = 3`, chosen pessimistically because
guessing low overruns the model and an overrun is a failed call rather than a worse answer. The
reasoning was right and the number was wrong by 40%: `promptChars` is known before a call and
`prompt_eval_count` comes back with the reply, so the true ratio was free all along. Measured here:
**4.27**. Every window the agent thought it had was a third smaller than the one it was spending.

`charsPerToken()` (llm/manager.ts) averages the last few accepted samples. Rejected, because each would
lie: sub-calls (a critic prompt is prose, a round is source), prompts under 2,000 characters (the chat
template dominates), and any ratio outside 2.5–5.5 — a vision call's image is not in `promptChars` at
all, so its ratio collapses toward zero and is thrown away rather than clamped. Three samples are
required before it is trusted, and it resets with the provider *and* the model, because a different
tokenizer is a different number.

**Native tool schemas are counted.** They travel beside `messages`, not in them, so they were in the
server's token count and in none of ayin's character counts. Two consequences: the ratio came out near
2.1 on every native call and was rejected as implausible (365 rejections against one calibrated session
in the local logs), leaving the budget on its fallback for good; and the window budget overspent by the
schemas' size. `tools.ts#modelToolSchemas` is now the one shape the request sends and
`declaredSchemaChars()` measures: the ratio divides messages + schemas by the server's count, and
`compressOldest` / `trimToContext` reserve the schemas' tokens. Zero in prompt mode, where the catalogue
is inside the system message already.

#### What the prompt is MADE of — `prompt_coverage`

`llm_usage` reports the prompt's exact size (`prompt_eval_count`) after the call, which answers "how
big" and nothing about "of what". Every context question worth debugging is a composition question,
and none of it was visible: one real session climbed to 21.4k tokens by round 5, fell to 13.8k, and
stayed there for ten more rounds with **42,000 tokens of the window unused** — and emitted no log line
at all, because nothing logged a subtraction.

So `buildMessages` emits one `prompt_coverage` per round: `prefixEst`, `historyEst`, `volatileEst`,
`schemaEst` (the native tool schemas, included in the total and the headroom),
the message count, how many were masked, `dropped` — characters destroyed in the window by the
masking, which writes its truncation back and is therefore permanent — and the headroom left. Joined
to the `llm_usage` for the same round, the exact total sits beside the breakdown; `round` is on both
for that reason.

Token figures here are `chars ÷ 3` and labelled `est`, the same pessimistic arithmetic
`trimToContext` spends its budget with. Measured against the exact count on this hardware they run
~40% high (21,209 chars = 7,054 est vs 5,037 actual), which is why the estimate is never presented as
the answer when an exact number exists. Headroom is blank when the window is unknown — the rule above
applies here too.

### The `native` dialect — for APIs that carry the schema themselves

`DIALECTS` held only qwen and gemma, gemma being the fallback, so **an OpenAI model resolved to the
gemma dialect** and had gemma's XML tool-call instructions injected into its system prompt — while
`providers/openai.ts` was declaring the same tools *natively*. The model was told two contradictory
contracts at once and, being a good instruction follower, used the one written in prose: it replied
`<function=grep><parameter=pattern>…` inside a loop that had declared no tools and merely wanted JSON
back. That reply parsed as nothing and the iteration — billed per token — was discarded.

`NativeToolDialect` matches `gpt-*`, `o3`/`o4`, `chatgpt-*` and is registered **first**, so nothing
falls through to a text-tool-calling fallback. Its `toolCallInstructions()` returns **empty on
purpose**: the schema travels in the request, and describing it again in prose is not redundancy, it
is a second contract the model has no way to rank against the first.

`parse()` stays the lenient text parser, because the provider renders native `tool_calls` back into
ayin's canonical text (`renderToolCalls`) so the rest of the loop remains model-agnostic — and it
still catches a model that emits the text form anyway.

### When a model REFUSES native tools — `rejectsNativeTools`

Rendering native calls back into canonical `<function=…>` text is model-agnostic for ayin, but not for
the server. A turn round-trips **twice**: the runtime parses the model's output into structured calls,
the provider renders them back to text, and that text returns as an assistant message in the NEXT
request — where the runtime re-renders the whole conversation *in the model's own format*. A model
whose wire format is ATEM cannot parse the XML it is handed back, and answers
`500 parse Glimmer call to <tool>: malformed ATEM parameter` on the second round.

Native declaration exists for models whose **parser destroys the tool name** (a renderer missing the
`len(tools) == 0` guard consumes the opening tag and emits no name). A dialect that parses its own
model correctly gains nothing and must not pay this cost, so it sets `rejectsNativeTools` (glimmer 1.0; 1.5
requires them, since history now goes out as structured calls and never as XML) and
`reconcileToolMode()` downgrades the session to prompt-declared tools.

**One source of truth, and it took three attempts to get right.** `provider.tools` is what the provider
is *willing* to do, decided before the resident model is known; `toolMode()` is that claim reconciled
against the model actually loaded, and it can only ever be downgraded. Two earlier fixes failed because
the decision was read from two places:

- reconciling only *after* the model-id guard — the provider re-asserts `native` on every refresh, and
  `ayin -p` refreshes twice, so the second call restored it and the degrade never reapplied;
- reading `provider.tools` raw at the declaration site while the system prompt read the reconciled
  value — the prompt omitted the tool catalogue *and* the request still declared schemas, so the model
  had no tools from either path and answered from nothing.

`check:gates` now pins both halves: the expression must read `toolMode()`, and `provider.tools` must
not appear near it.

### Tool calls and results go out in their own roles (`llm/tool-history.ts`)

On a runtime that takes tool schemas, the history used to contradict them. The loop is text: a call was
kept as `<function=…>` in an assistant turn — later removed from native mode altogether, because the
model imitated whatever described a call — and its result went back as a **`user`** message wrapped in
`<tool_response>`. So a native session's history was a run of user turns: the question, a result, a
result, a note, with no assistant turn between them and nothing saying which call a result answered
but a `name(params) →` label inside the text.

Probed on a live endpoint with one exchange sent both ways: the result as `role: "tool"` after a
structured call was read as the answer (315 prompt tokens, against 340 as text). The same result with
no call before it was ignored, and the model called the tool again.

So in native mode `dispatch.ts` records the call as **data** on the assistant turn (`Message.toolCall`)
and marks the result (`Message.toolResult`); the window text is otherwise what it was, so compression,
dedupe and eviction are unchanged. `structureToolHistory` runs once, in `llmChatInner`, and turns each
proven pair into an assistant message with `toolCalls` plus a `tool` message carrying the call id. The
three native providers map that to their wire shape — Ollama and the resource gateway `tool_calls` /
`tool_name`, OpenAI `tool_calls` / `tool_call_id`. The text contract never sees any of it.

**Only a proven pair is converted.** A result whose call was evicted stays user text with its label; a
call whose result is gone is not sent; a harness note written as a tool response stays a user message.
An unpaired `tool` message is an API error on one provider and silently ignored on another, so what
cannot be proven is sent exactly as before. `tool_history` logs `paired` and `unpaired` per request —
`unpaired` climbing is the number to watch. Call ids are a hash of the call plus its ordinal, so they
are the same bytes every round and the prefix cache still matches. Gate: `npm run check:parser`.

Not changed: harness nudges and the `<session-context>` block are still `user` turns, and a reply that
made three calls is still three assistant/tool pairs rather than one assistant turn with three calls.

### "Does this call have tools" and "did the schemas go to the runtime" are different questions

`llmChatInner` keeps them in separate variables, and the third failure of that decision was conflating
them:

| | Who answers | Meaning |
|---|---|---|
| `offersTools` | the **caller** — `opts.declareTools !== false` | this call has tools. The agent loop does; a sub-loop asking for JSON says `false` |
| `declared` | the **transport** — `toolMode() === 'native' && offersTools` | the schemas were handed to the runtime. In prompt mode always false, because the catalogue rides in the system prompt instead |

The guard that catches *"a tool-trained model answers with a tool call even when it has none"* read
`declared`. So against **any text-contract endpoint — the default, and how most installs run** — it
fired on every round of the agent loop: the model emitted a perfectly good `<function=read_file>`, the
dialect parsed it, ayin discarded it and replied *"this request declared no tools and there is nothing
to call"*. The model then apologised for having no task, and the turn ended with zero tool calls and a
confident summary of work it had not done.

Measured on `gemma4:26b` over the resource provider — three valid calls in three rounds, all destroyed,
including the fused-tag form (`<parameter=path</parameter>`) the parser handles on purpose:

```
tool_call_without_tools · model gemma4:26b · dialect gemma     ×3
Tool calls: 0 (explore: 0)
```

Nothing was wrong with the model, the dialect, or the parser — the guard only fires *after* a
successful parse, so every discarded call was one ayin had already understood. The guard now reads
`offersTools` and nothing else, and `llmCall` (one user message, no system prompt, therefore no
catalogue and no schemas) passes `declareTools: false` by construction so its five callers cannot
forget.

**The fix belongs here and nowhere else.** The first attempt put a `<function=…>` recovery inside
`explore.ts`, which would have left every other consumer — the agent loop, indulge, plan, QA — to
discover the same failure separately. One dialect serves all of them; that is what the abstraction is
for.

## Repo rules — `.ayin/ayin.md` (`rules.ts`)

A repository tells ayin its conventions, what is forbidden there, and how to build and redeploy it in
`<repo>/.ayin/ayin.md`, where `<repo>` is the git toplevel of the working directory (so launching from
`backend/` still finds it). `REPO_FILES` in `rules.ts` is the list of files read from `.ayin/`;
`ayin.md` is the first. `--rules "…"` is appended after them.

- **Where it goes.** In full, never summarised or trimmed, wrapped by `prompts/ayin/repoRules.txt`, as
  the FIRST thing in the system message of every round and every chat reply (`buildMessages`), and as
  the system message of the planner's draft and plan-document calls. It sits in the prefix, so it costs
  nothing per round once cached.
- **Committed, not ignored.** `.ayin/.gitignore` is `*` plus `!ayin.md`: plans, edits and reports stay
  out of git; the rules file is the repo owners' and goes in it. `ensureAyinDir` rewrites a
  `.gitignore` that is byte-equal to the pre-rules version; an edited one is left alone.
- **Seen.** Startup prints which rules file loaded (or that none did); the TUI says it once on connect.
- **Checked at the end of the turn, not only read.** When a reply would end a turn that wrote files
  (`write_file`/`str_replace`) and the repo has rules, the reply is held back and the model gets
  `prompts/ayin/rulesReview.txt` with the list of files it changed: re-read them against `<rules>`, fix
  a violation with a tool call, or give the report again naming the rules each file was checked
  against. It fires again only if new edits landed since the last review (a fix gets checked too), at
  most `RULES_REVIEW_MAX` (2) times a turn. Not per edit: mid-turn a file is half-written, and a
  reminder repeated every edit is skimmed. It only appends to the history, so the cached prefix
  holds. `npm run check:rules` drives the real loop against a scripted model to pin it.
- **At both doors.** A turn ends by a reply OR by `finish()`; the review runs at either (`rulesReviewDue`
  / `askRulesReview`). The reply-only version missed every edit made after its one firing when the
  turn then left through `finish` — measured: registry, voiceLines, categories and TOOLS.md, unchecked.
  A held `finish` is answered with the review, and the next one is honoured as usual. Since only
  `finish()` ends a turn that has run tools (a reply mid-work gets the verify turn), the finish door
  is where the review fires in practice, and always in headless (`src/agent/rules-review.ts`).
- **A review re-opens the narration nudge.** "I'll fix the blank-line bug…" right after a review is
  the answer to it, not a stall; with the per-tool nudge already spent it was discarded twice and the
  idle clap ended the turn lost (session d08c605d). Asking the review resets the nudge budget once.
- **Root `AYIN.md` is no longer read.** A repo that still has one gets a startup line naming where it
  goes, and a `rules_legacy_ignored` log event. There is no fallback read: two places for the rules is
  how one of them goes stale.

## Agent loop (`agent.ts`, `src/agent/`)

`agent.ts` is the entry (`runAgent`: timings, the trace root) and re-exports the public surface;
the loop is `src/agent/turn.ts#runAgentTurn`. State shared across the modules is one object, `st`
(`state.ts`) — an ES module `let` cannot be assigned from an importer — and per-turn flags live on a
`TurnState` made fresh by every `runAgentTurn` call, so a restart starts clean by construction. A piece
of the turn that used to `continue`/`break roundLoop`/`return` inside the loop now returns a `Flow`
(`'next' | 'continue' | 'break' | 'return'`) and the loop acts on it.

### Chat or task — which turns the guards apply to (`modes.ts#inTask`)

Every guard below was earned by a headless run that ended wrong: the `finish()` contract, the verify
turn, the narration, deferral, report-promise and announced nudges, the unwritten-claim check, the no-call
note, and the "files changed / not a git repository" footer. When they ran on every TUI message, ayin
could not hold a conversation. Measured on one session that restored Wi-Fi: 5 turns, 111 model calls,
16 narration nudges, 11 discarded replies, and "hey u alive?" answered with a third-person task report and a git
footer.

So a **TUI turn starts as chat**:

- A reply with no tool call ends the turn. It goes out through `finalizeAnswer` exactly as written, before
  `handleTextReply` runs a single prose classifier.
- **Every tool still works**, so a document edit or a quick command is a conversation too.
- **The system prompt and the tool list are the same bytes in chat and in a task.** `{{MODE}}` is always
  `modeChat.txt`, and `start_task` and `finish` are both declared (`finish` with `finishInteractive.txt`: its
  own description says a tool-less reply is unfinished work, which is false here). They used to change when a
  turn became a task and change back with the next message, at character 318 of the prompt, so the model
  re-read the whole conversation twice a turn: 1 to 1.4 min each time at 60k tokens.
- `finish` called with no task open is shown as an ordinary reply.
- A question asked before the work is answered before the work (`modeChat.txt`). Told "before you touch code, tell
  me…", the model opened a task and started.

The turn becomes a **task**, where all the guards apply and `modeTask.txt` (the finish contract) holds, in any
of the ways below. A conversation gets the contract where it is new text: as the result of `start_task`, or in
`<turn_context>` when the turn is a task from its first message. Headless, always a task, has it as `{{MODE}}`
and is not offered `start_task`. The reporting rules differ by
reader: headless gets `modeTaskReport.txt` (the report is all anybody will see), a conversation gets
`modeTaskReply.txt` (the summary is a reply to someone who watched), and there `finish` adds the list of
changed files only when there is one. Asked to write "for someone who was not watching", the model closed
interactive tasks with a 1,200-character paragraph of paths and flags. The ways in:

- the model calls `start_task(goal)` (`agent/dispatch.ts`, logged `task_started by=model`, shown as `▶ task: …`);
- the operator types `/task <message>` (`by=operator`);
- the turn runs a written plan (`by=plan`).

The mode lasts one turn: `beginTurnMode` resets it at the top of every `runAgentTurn`.
**Headless is always a task**: nobody is there to talk to, and subagents, phase workers and evals all run
`-p`. Lost-restart in headless re-enters the turn and stays a task for the same reason.

**The end-of-turn timing report** (`timing.ts#formatTurnTimings`) fires only for a turn worth
asking about (≥10s, a slow operation, or an unmeasured gap). In the TUI it is **one bleached line**
(`timing 3m 10s · llm 2m 26s · tool 32s · 1 slow — Ctrl+S for the breakdown`); the full table —
phases by total, the unmeasured residue, every `SLOW:` call — is kept as `lastTimingReport()` and
shown at the bottom of the Ctrl+S / `/summary` overlay. Headless prints the full table to stderr,
since it has no overlay. The first turn is measured from process start (boot and discovery belong to
it); every later turn from its own start, so time the operator spent reading and typing between turns
is never reported as an instrumentation gap.

Where each step lives: prompt assembly `prompt.ts` · window budget `window.ts` · a reply with no tool
call `reply.ts` → `finalize.ts` · a tool call `admit.ts` → `dispatch.ts` → `finish.ts` · after the loop
`endings.ts`.

**A refactor of the loop is checked by replay** (`tool/check-agent-replay.mjs`): a scripted fake model
serves the HTTP contract, ayin runs headless on fixed scenarios, and every request it sends is recorded
and normalized. `npm run replay:record` on the code you trust, change the loop, `npm run check:replay`
— identical requests for identical replies is the behaviour a pure refactor must keep. Recordings are
not committed: they carry the whole system prompt, which any prompt edit changes.

1. User input → added to the conversation window + rolling summary.
2. Build messages: **system prompt** (persona + **served-model identity** + tool list + the
   dialect's tool-call format) + **rolling summary** + the **last N messages** (small, stable
   context).
3. Call the LLM (via the manager).
4. **Parse** the response for tool calls (`parser.ts`). A response may contain several calls
   (coder models often chain read → edit → run); they execute in order, each result fed back.
5. For each call: dedupe/loop-guard → **permission check** → execute → feed the result back as
   a `<tool_response>` turn → continue.
6. Plain text (no tool calls) → display → done.

**A file view goes in once (`file-view.ts`).** A repeated read of the same view returns what changed,
or says nothing did. A view is keyed by path, the requested window (offset, limit, around, tail,
structure) and the line range the read actually returned — not the request alone, because two
parameter-free reads of a large file slide to different regions, and keyed on the request they were
diffed against each other as if they were the same text. That key widening came out of the Meta-Harness
loop: the proposer read the traces, found the mis-keyed views, and the candidate carrying the fix was
the one kept.

**Served-model identity (`buildMessages`).** The system prompt names the served model
(`activeModelId()`) and says explicitly that this is not Claude / ChatGPT / Gemini, and never to
guess a vendor. This is not cosmetic. The prompt used to say *who* ayin is and nothing about *what
it runs on*, and a distilled model primed by ~12k characters of agentic-harness prompt fills that
gap confidently and differently every time: the same build answered "I'm Claude, developed by
Anthropic" in one session and "Ayin, running on OpenAI's o3" in the next, while the **same model
with no system prompt correctly said "I am Qwen, by Alibaba"**. Isolated by escalating the prompt
one layer at a time — bare → one-line persona → full harness — the confabulation appears only with
the full harness. ayin knows the real answer, so it states it; verified end-to-end against the
backend's ownership log (it reported `gemma4:26b` on a run where ownership had gone to `guest`, so
gemma really was serving).

Headless mode adds guardrails for unattended runs: a **CTA tracker** (don't exit until the
asked-for deliverable exists), an internal **critic** (sanity-check substantial `write_file` output
against gathered facts), and a self-audit on hitting the round cap.

**The full view** (every mode). The system prompt tells the model its context window in tokens
(`{{CONTEXT_TOKENS}}`, from the endpoint's status), that every result it sees is a clipped excerpt, and that
the call ledger names each call with its id and its full size in tokens. The model investigates as it
likes; when the ledger holds what the task needs it calls `full_view(ids)`, a tool like any other
(`src/tools/defs/full_view.ts`), which returns those results whole — raw bytes, not the window clip — under
the task restated (`prompts/ayin/fullView.txt`), with the instruction to reason the task against them and
act. The tool holds 40% of the context window; a result that does not fit is named with its size so the
model narrows it (a read with offset/limit or around=, structure then expand_method, a tighter grep) and
asks again, which is how a 60k-token file becomes the three pieces that matter. The reply to a full view is
exempt from the diagnosis handover for that one round, because it is by construction a diagnosis followed
by the edit. The handover itself fires only on a finding stated with no tool call in the same reply; a
finding followed by calls is work in progress, and the calls run. The child is told to implement every
change the brief calls planned or pending, and to audit only a brief that names no change
(`prompts/ayin/handoverImplement.txt`) — measured, the older "it may be a verbatim solution answer" wording
made a child audit a brief listing four unwritten edits, write nothing for 251 s, and leave the parent to
re-read for 14 rounds. What the parent hears back is decided by git, not by the child's prose: the dirty
files are hashed before and after, and the parent gets either the files that changed
(`handoverResult.txt`) or "NOTHING was written — make the changes now, without re-reading"
(`handoverNothingWritten.txt`). Outside a git repository the change list says it cannot know. The newest full view is **pinned**: the
window's compression, dedupe, eviction and message cap all pass over it, and only the next full view
replaces it — measured, an unpinned view was compressed to a stub seven rounds after it was fetched and
the model spent the next eight rounds re-reading what it had asked for. An echo refusal (the same bytes
returned a third time) names the result's id and points at `full_view` instead of claiming the bytes are
still above, which after compression they were not. A full view's own output is not saved as an artifact,
so the ledger never offers a view of a view. Nothing forces the view and nothing in the loop ends an
investigation but the round cap.

**The verify turn and the call of truth.** A reply with no tool call, once calls have run this turn, is
read as "I have gathered enough" — measured on a 40k-context Qwen, 18 of 52 replies in one run ended
at "Let me check X:" with nothing eaten in transit; the model simply stopped. Discarding that reply and
re-asking the identical prompt bought 16 wasted rounds and three restarts; nudging it bought more prose.
So the reply is kept and answered with the **verify turn** (`prompts/ayin/verifyTurn.txt`): the task,
the turn's call list with each result's size in tokens, the window size and the sheet budget, and one
question — name the ids you decide from, or run the call that gets the precise piece. Ids in prose or a
`full_view` call are the selection; any other call is investigation and the ledger grows. On a selection
the window is cleared and the chosen results come back whole on one pinned sheet with the task and
nothing else (`fullView.txt`, 60% of the window), the **call of truth** the model reasons against and
acts from. The sheet accumulates: a later selection adds to it and nothing chosen is dropped, because a
sheet that forgot the last one sent the model back to re-investigate on the clock — measured, a second
sheet of one small result after ten rounds of probing. The verify prompt names what is on the sheet
already and says that only ids fetch, since "the full GroupQueryAttention class" in words fetched
nothing twice in a row. A verify reply with neither ids nor a call — "Let me check the CallSpec
class.", and silence — is **continued** rather than re-asked: it goes back as the model's own unfinished
assistant turn (`Message.continues`) with the `<session-context>` block placed before it, and the
endpoint resumes mid-sentence, in the measured probe straight into the tool call. Nothing is added to
the window. A continuation that brings a call is merged into that assistant message. Without a
call it is joined to the reply (empty means the reply was already whole), and that text is judged as
the round's reply with no second verify turn for it. At most 4 verify turns per turn;
past that the tool-less reply is answered with the no-call note (see "A reply with no call is answered,
never discarded").

It replaces the progress judge: a side call asking for a JSON verdict every 5 tool calls, which a
tool-calling model answered with a tool call. Measured on six SWE-rebench tasks with qwen3.8:27b, every
check came back unusable, each still spent one of four extensions, and the fifth forced a wrap-up on runs
that held a correct diagnosis and no edit.

**What counts as evidence.** Two records feed the critic. `explore` returns curated prose
and is kept whole in `gatheredFacts`, which is also injected into the prompt as "Facts gathered so far".
The direct tools — `read_file`, `grep`, `find_files` — land in `evidenceFacts`: one clipped line each
(400 chars, last 12), fed to the critic but **not** to the prompt, whose window already holds
the real output. Both exist because only `explore` used to count: a turn that searched and read for
itself was told `progress: insufficient — No facts gathered yet` after ten calls that had already found
the faulty method and its caller, and the critic (armed at ≥ 2 facts) never ran for such a turn at all.
A miss (`0 matches`, an error) is deliberately not evidence — otherwise the critic is lied to in the
other direction.

**A peer that answers with a tool call has not answered.** The peer-review call is prose-only, but a
tool-calling model sometimes replies `<function=bash><parameter=command>…` there. Such a reply (any
dialect's envelope — `<function=`, `<parameter=`, `<tool_call>`) or an empty one ends the critic
(`critic_peer_unusable` in the log): nothing is printed and nothing reaches the arbiter. A usable
conclusion is shown as one bleached `peer review: …` line, whitespace collapsed.
**A tool call is not a verdict (2026-11-02).** The critic's peer and arbiter calls declare no tools,
and a model trained to end every turn with a call (`qwen3.8:27b`) writes one out as text anyway:
the peer "conclusion" was `<function=finish><parameter=summary>…`, the arbiter's first-digit
`parseScore` read it as 8/10, and an invented root cause became the new direction of a build turn.
A peer or arbiter reply matching `TOOL_CALL_SHAPE` (`<function=`, `<tool_call>`) now makes the critic
stand down (`critic_unusable`), the same outcome as a failed call.

**The write critic is OFF by default (2026-11-02)** — `criticEnabled()` requires `AYIN_CRITIC=1`, and
`AYIN_UNCHAINED=1` still forces it off. On build tasks it audited each substantial `write_file` as a bug
hunt and injected invented root causes as new directions in every dream-diary run, on both qwen models.
Each turn logs `critic_off` with the reason. It stays in the code, opt-in, so its cost can be measured.

### A reply with no parsable call is not automatically an answer

Zero parsed tool calls is indistinguishable from a finished answer, so the loop carries two guards
against ending a turn on a call that never ran:

- **Truncated** (`replyTruncated`) — the model opened a call and the generation hit a length ceiling.
  Ask again, once per round, instructing it to make the call *smaller*.
- **Invented format** (`unexecutedCallText`) — the call arrived complete in a shape no dialect speaks.
  Observed live as `[str_replace(path=…, old_str=…, new_str=…)]` on the round after a refused edit: it
  was printed at the operator as prose, the turn ended saying "Done.", and the file was never touched.
  `parseToolCalls` already offers the text to every other dialect, so anything reaching this point is
  the model's own invention rather than a dialect mismatch. Ask again, naming the tool and stating
  plainly that nothing ran and the file is unchanged.

Both re-asks consume a round, which is what bounds them — the round budget already ends the turn. The
detector is deliberately narrow (a known tool name at the start of a line, opening a paren, with a
`name=` argument; fenced and inline code stripped first), because a false positive turns a correct
answer into a wasted round. `npm run check:readguard` pins the positive and the negative cases.

**"The model's own invention" was not always the model's.** `prompts/ayin/system.txt` and
`prompts/tools/finish.txt` both told it, in prose, to `finish(summary="what you did or found")` — the
one shape no dialect parses, in the prompt's first lines, where position is most load-bearing, and
ahead of the dialect's tool-call format block. gemma4:26b copied the literal it was shown: measured on
a repeat task, four consecutive rounds of unparsed `finish(summary=…)`, then one round of
`<parameter=summary="…")` blending the two instructions, then three of `<parameter name=summary>` — ten
rounds to end a four-round task. Naming the parameters instead of showing a call shape ended it: zero
unparsed calls over four runs. A prompt may not spell a call in a syntax the runtime cannot read.

### A reply with no call is answered, never discarded (`agent/no-call.ts`)

A text-only reply mid-work used to be **discarded**: nothing was pushed and the next round rebuilt from
the same history. The same input produces the same output, so it looped — one recorded run threw away
245 rounds in a row — and the restart in `lost.ts` existed largely to break the loop the discard made.

Now the reply is kept and answered with one fixed note (`prompts/ayin/noCallMade.txt`): nothing ran,
this is attempt N in a row, what the turn has changed so far, call a tool or `finish`. The model sees
its own words and a number that moves, so the next prompt is never the one that just failed. It does
not accumulate, which was the discard's one sound argument (narration in context predicts more
narration): a second attempt **replaces** the first while it is still the tail of the window, so at
most one failed reply is ever in view and only the tail moves. The idle-round detector still counts
these rounds and still ends a turn that will not act.

**Headless asks none of the prose questions.** Nobody reads a reply there and only `finish` ends the
turn, so whether the text promises, defers or claims an edit changed nothing about what happened next —
yet each classifier had its own nudge wording, and `stoppedShort` could spend a model call deciding.
In headless every no-call reply now goes straight to the note above (the verify turn and the design
adoption check, which read state rather than prose, are unchanged). Interactive sessions keep the
classifiers: there a prose reply is a legitimate answer, so something still has to tell an answer from
a promise. Headless rounds are additionally forced to be a call where the endpoint can enforce it — see
the next section.

### Headless, a round is a call (`connection.ts#llmChatRequired`)

`/api/generate` has nowhere to say "a tool call, not prose", and that gap is what the no-call machinery
exists to cover. The endpoint's OpenAI-compatible route can say it: `POST /v1/chat/completions` with
`tool_choice: "required"` decodes exactly one call to a listed tool, or fails the request saying why.

So a headless main round asks for one (`LlmChatOptions.requireToolCall` → `GenerateOptions.toolChoice`),
and the resource provider sends that round to the endpoint's OpenAI-compatible base, in the OpenAI
message shape (`tool-history.ts#toOpenAiMessage`). That base is resolved by `llmChatBaseUrl()`:
**`AYIN_LLM_CHAT_URL`** env → `llmChatUrl` (`/set llm-chat-url …`) → `<llmUrl>/v1`. It is its own
setting because a gateway may serve that surface on another port than `/api/generate`; ayin appends
`/chat/completions`, as an SDK would. Not on the rounds where the harness has just
asked for prose — the last word, the verification account, the diagnosis brief — nor on the verify turn
and its continuation, where ids in plain text are a valid reply. Interactive rounds are not forced: a
prose reply is a legitimate answer there.

**Forcing is an upgrade, never a new way for a turn to die.** The round falls back to ordinary
generation when the route is absent (a 404, remembered for the process so it is asked once), when an
image is waiting (only `/api/generate` carries images), or when the server could not form a call and
returned an error. A cancel is the exception: it is rethrown, not routed around. What comes back from
the fallback may be prose, and the no-call note handles it as before.

Known gaps: the `/v1` request carries none of `/api/generate`'s `priority`, `owner` or `requestId`, and
no `thinking` flag; and a turn that alternates between the two routes is rendered by two templates, so
the server's prefix cache may miss on the switch.

### One budget for what a read returns (`agent/window.ts#fileResultChars`)

`read_file` and `read_files` cut their reply to the characters the window will admit, on a line, and say what is
unread. They used to count lines only while the window clipped characters, so "every file COMPLETE, nothing
withheld" could arrive with its middle missing, and the edit guard had recorded the missing lines as read. File text
gets a quarter of the context size in characters, other results 8 %; both keep the same floor, and
`toolResultChars` overrides both.

### Leaked control tokens are not sent back (`llm/tool-history.ts`)

A reply that carries raw control tokens (`<|eom|><|start|>assistant to=…`) is a mangled call shown as prose. Kept
in history the model copied it, the server refused the reply and its retry, and the session was over. At the door
such a reply is cut to the words before the wreck. The transcript still shows what was said.

### The turn in flight is on disk (`agent/journal.ts`, `session-store.ts`)

The session checkpoint holds prompts and answers. A running turn is neither — it is tool calls and
results, and those lived only in memory, so a kill at round 30 lost thirty rounds of work.

Every round, before the model is called, the turn's window is written to
`~/.ayin-cli/sessions/<id>.turn.json` (temp + rename, so a kill mid-write leaves the previous round),
with the request, the round and the writer's pid. It is **removed on every exit the process
survives** — finished, refused, interrupted, errored — so a journal on disk means a turn that was cut
off.

- **Headless picks it up by itself.** A `-p` run finds a journal for the same directory and the same
  prompt verbatim, whose writer is dead, saved within the hour, restores that window and continues from
  its last round without re-asking the question. Measured: a three-read task killed during round 3
  resumed with five messages restored and made only the one remaining read. Top level only — a
  subagent's task text repeats across parents.
- **`/resume` restores it and says so.** The interrupted turn's window comes back whole, the operator
  is told which request was cut off and at which round, and nothing runs until they reply.

What is not restored: the call ledger, the evidence block and the per-turn counters start empty, and a
tool that was executing when the process died is not re-run — the model sees the window as of the last
completed round and decides.

## Driving a running session from outside (`remote.ts`, `session-cli.ts`, `prompt-server.ts`)

Another program can talk to a running TUI session the way the operator does. A test harness, or another
agent training or mentoring ayin, runs `ayin session list` and then `ayin session send <id> <message>`.

- **One door in.** A message enters through `handleInput`, exactly as if typed. It starts a turn when idle,
  is queued into the running turn when busy, and runs as a slash command when it is one. `remote.ts` adds
  no second path to the agent. The screen shows `message from ayin session send:` above it.
- **What comes back** is every chat line `addMessage` wrote between the post and the end of the job. Each
  line is clipped to 20k characters, and the log keeps the last 2000 lines. A job typed while idle ends when
  `handleInput` returns. A job queued into a running turn ends when that turn does (`noteIdle`).
- **Port**: 7773, else the next free one, up to 64 tries. A `--remote` session that gets none exits and says so, which `ayin serve` passes on; it used to wait out its start-up time and name no reason. Each bind attempt removes its own `listening` listener when it fails; a surviving one fired on the retry's success and made a second session link its pages to the first session's port (`check:cli` holds 7773 to exercise this).
- **Routes**, on the session's own server (port 7773 and up, recorded in `~/.ayin-cli/daemon-<pid>.json`):
  - `GET /api/session` returns the session id, busy flag and cwd.
  - `POST /api/session/message {sessionId, text}` returns 202 `{id, queued}`.
  - `GET /api/session/message/<id>?wait=<s>` is a long-poll of at most 120 s.
  The CLI loops 30 s polls and prints progress to stderr, so a turn of any length is followed.
- **Loopback only.** The rest of this port serves the LAN on purpose (the review page is read on a phone).
  These routes hand an agent with an unsandboxed `bash` a prompt, so a non-loopback caller gets 403.
- **The session id must match.** A port freed by an exited session is taken by the next one, and a record's
  pid can be reused after a reboot. So a POST must name the session it means (409 otherwise), and `list`
  treats a record whose server reports a different pid as stale.
- **In memory, by design.** A job belongs to one live process and its turn. A dead session refuses the
  connection, which tells the caller exactly that.
- **Prompts are answered by the sender too.** Every popup — permission, plan approval, a picker — is one
  `dialog.ts#showDialog`, and each registers itself in `remote.ts` for as long as it is open. The first
  answer wins, whether it is the operator's key or the remote reply, because the dialog resolves once.
  - GetPromptsForSession: `GET /api/session/prompts?sessionId=` returns its question, target and options.
    Option ids are the row index, plus `cancel` (Esc).
  - SendPromptReply: `POST /api/session/prompts/reply {sessionId, promptId, replyId}`. The reply id may also
    be the option's hotkey.
  - A chat message posted while a prompt is open is refused with 409. The refusal names the prompt, its
    options and SendPromptReply: text typed at a popup is not an answer to it.
  - A long-poll returns as soon as a prompt opens, carrying `prompts`. `send` prints them and exits 3, and
    `ayin session wait <session> <message-id>` follows the turn again after the reply; with no id it follows
    the newest message (`lastMessageId` in `GET /api/session`), so a lost id is not a lost turn.

## A session with no screen, and the daemon that starts them (`--remote`, `serve.ts`)

`ayin --remote` is an interactive session that paints nothing. `ui/headless.ts` splits two questions that
`HEADLESS` used to answer together: **is there a screen** (`NO_SCREEN = HEADLESS || REMOTE`, read by every
widget, the key router, the overlays and the status poll) and **is this one unattended task** (`HEADLESS`,
read by permissions, task mode and the agent). A remote session is attended, so it keeps the interactive
behaviour: chat and task turns, slash commands, popups. Only the painting goes.

- **A popup is its remote prompt.** With no screen, `showDialog` builds no box. It registers the prompt
  (`remote.ts#registerPrompt`) and resolves on SendPromptReply alone.
- **Overlays arrive as chat lines.** `/summary` and a slash tool's page (`showDocOverlay`) become messages,
  which is what a remote reader receives.
- **Chat lines reach the remote log as plain text.** `addMessage` strips the blessed markup before
  `noteChatLine`. A reader with no terminal cannot paint it.
- **SIGTERM ends it.** The interactive SIGTERM/SIGINT listener (release the model hold) replaces Node's
  default exit. The TUI quits through its keys, but a remote session has none, so there it then
  disconnects and exits.
- **The model choice stays in the session.** In a remote session `/model <provider> [id]` writes no config:
  neither `llmProvider` nor the vendor's model file. One session's choice must not become every later
  ayin's default on that machine. `/model <vendor> <id>` now pins the id for every vendor. Before, only
  `openai` did, and the others dropped it.

`ayin serve` (`serve.ts`) is one daemon per machine, bound on every interface (`AYIN_SERVE_PORT`, 7780).
It is the only door the network gets to a session's loopback-only routes: it checks a bearer token
(`AYIN_SERVE_TOKEN` in `~/.ayin-cli/serve.env`, generated on first start), then forwards over loopback.
It adds no path into the agent. A model change is the typed `/model`, a message goes through
`handleInput`, and a popup is answered with SendPromptReply. Routes are in `help/cli/serve.md`.

- **Starting one.** `POST /sessions {provider, model, cwd?}` spawns `--remote` in `cwd` (default
  `AYIN_SERVE_CWD`) and waits until the child's server reports a session id. It then types
  `/model <provider> <model>` and answers 201. The child's port comes from the `daemon-<pid>.json` record
  its server publishes. A record whose server reports another pid is not that child.
- **The client's brief.** `POST /sessions` may carry `context` (≤ 32,000 chars): standing facts the
  client wants every turn to see, such as the operator's machines. The daemon writes it to
  `serve/context/<id>.md` (0600), records the path, and spawns the child with `AYIN_REMOTE_CONTEXT`
  naming it; `rules.ts` reads it as a rules source, so it sits in the system message's kept prefix on
  every turn and comes back with every restart. A named file that is missing fails the child loudly. A
  file, not an argument: it can be large, and a restarted child must find it again. `DELETE` removes it.
- **A key from the client.** `POST /providers/openrouter/key {key}` runs what `/openrouter <key>` runs:
  check the key against OpenRouter's `/key`, then write `~/.ayin-cli/openrouter.env`. The model list is
  public and answers any bearer, so it proves nothing about a key: a random `sk-or-v1-…` passed it and was
  saved until `verify` checked `/key` first. The key is never echoed or logged.
- **Surviving the power cut.** Every session is a record in `~/.ayin-cli/serve/sessions.json`, written
  with temp + fsync + rename. A file that cannot be read anyway is moved aside to `.corrupt-<ms>`, and the
  daemon starts empty and says why on `/health` and `GET /sessions`. Exiting instead would crash-loop under
  the boot unit and serve nothing. One daemon per state file: a second is refused while the port recorded in
  `serve/daemon.pid` answers `/health` (never by pid alone — a reboot reuses them), since it would start every
  dead session twice. Session pids recorded before the last boot are forgotten for the same reason. The port is bound BEFORE the first supervise pass, so `/health`
  answers while sessions come back. Children are detached (`KillMode=process` in the systemd unit), so a daemon restart
  does not end them. After boot and every 15 s, one pass at a time and one session at a time, a live child
  is adopted. A child left `starting` by a daemon that died mid-start is finished (model, resume). A child
  that is alive but has not answered for 8 passes (~2 min) is stopped (SIGTERM, then SIGKILL) and only
  then replaced: a replacement never runs beside it. A dead one is spawned again in the
  same directory, gets its model typed again, and gets `/resume <ayin session id>` when that session has a
  record on disk (one that never ran a turn has none). Three deaths within a minute of starting mark the
  session `failed` with its log tail. Restarting a session that cannot start would only spin.
- **Ending one.** `DELETE` removes the record first, so the supervisor does not bring it back. Then it types
  `/quit`, which releases the model hold and removes the session's server record. On Windows a signal runs
  no handler at all. A child still alive 5 s later gets SIGTERM, then SIGKILL.
- **The door.** Every route but `/health` needs the token. Ten wrong tokens from one address within a
  minute get 429 for the rest of that minute. The transport is plain HTTP, and the token is equivalent to a
  shell on the machine: this is for a network you trust. A remote session never opens an editor on the
  host (`editor.ts#openPolicy`), because nobody is at that screen.
- **Models.** `GET /models` lists the local endpoint and each vendor, with whether a key is configured.
  `GET /models/<provider>` lists a vendor's catalogue (OpenAI ranked by `rankForAgentic`). Local lists
  nothing, because the endpoint decides what it serves.
- **Boot.** `ayin serve install` writes a systemd user unit (Linux), a launchd agent (macOS) or a hidden
  Startup-folder launcher (Windows). Each runs this node and this entry point with the installing
  shell's PATH, because a session's `bash` needs the operator's tools. Windows Startup has no
  supervisor: a daemon that dies there stays dead until the next logon.

Verified by driving it: a session on the local endpoint ran a turn. Its write_file permission popup
reached the long-poll and was approved by POST, and the file was written. The daemon was SIGKILLed and
its session adopted. The session was SIGKILLed, restarted within 15 s, and resumed its two turns.
`DELETE` ended a session on SIGTERM.

## sentinaile — a standing instruction, carried out on a schedule

    /sentinaile check the CI and tell me if anything broke, every 10 minutes
    /sentinaile                    what is armed
    /sentinaile stop               stop it

Three responsibilities, deliberately split, because collapsing any two of them produces a worse thing:

| | who | when |
|---|---|---|
| **plan** | one model call | once, at arming |
| **run** | a fresh `ayin -p` shell | each time it is due, then it exits |
| **supervise** | a detached poll loop owning no work | every 5s, from state on disk |

**Why a new shell per run rather than one long-lived agent.** A process that runs for days accumulates
context, holds a model authority nobody can see, and fails in ways that look like "the sentinel has
been quietly wrong since Tuesday". A process that lives for one task and exits fails as "that run
failed". It also keeps requestId attribution honest: each run is its own process with its own
correlation id, so the backend's GPU queue shows one entry per run and nothing shares a module-global
with the interactive session.

**The plan file is authoritative.** `sentinaile_plan.md` is written into the working directory and read
fresh by every run — edit step 3 and the next run does the new step 3, with no command re-issued and no
second planning call. A plan that were merely a rendering of state kept elsewhere would force an
operator who disagreed with one step to delete the sentinel and describe the whole thing again.

**Schedules are clamped, because they come from a model.** `every second` is a plausible reading of
"keep an eye on it", and a watch spawning an agent every second would take the GPU and the box with it.
`sanitizeSchedule` floors the interval, drops NaN and negatives, and treats `maxRuns: 0` as absent. A
plan with **zero steps is rejected outright** — "do nothing, forever" is precisely the runaway this
must not become.

**No catch-up.** A watch asleep six hours on a ten-minute schedule has "missed" 36 runs. It fires
**once** on waking and schedules the next from now: a six-hour-old check is stale, not 36 times more
valuable, and a stampede of 36 agent shells at boot helps nobody.

### Surviving the power cut

State is written to disk before the thing it describes happens, and the supervisor rebuilds itself from
that file — there is no in-memory schedule to lose. Two orderings matter and they pull in opposite
directions:

- against a **crash**, persist the counter BEFORE spawning: an interrupted launch costs one run that
  never happened, rather than replaying that run on every boot forever;
- against an ordinary **exception**, do everything fallible BEFORE the counter moves. Observed during
  development: `spawn` rejected a `createWriteStream` (its `fd` is null until the `open` event, and
  stdio is validated synchronously), the throw escaped, and `runsDone` climbed while nothing ran. The
  log descriptor is now opened with `openSync` first, and a failure there moves no counter.

A recorded pid is always verified with `kill(pid, 0)` rather than trusted: a pid file outliving its
process is the NORMAL state after a power cut, and a scheduler that reads a stale pid as "already
running" wedges itself permanently while looking perfectly healthy. The supervisor's poll timer is
**not** unref'd — it IS the program, and unref'ing it let node decide the loop was idle and `exit(0)`,
leaving a plan file and a state file describing a watch that would never fire.

Runs set `AYIN_ACQUIRE_LLM=0`: a scheduled run is background work and must queue behind a human at the
keyboard, not ahead of one. `check:sentinaile` asserts that, the persist-ordering, the pid verification
and the schedule arithmetic — all with an injected clock, so a six-hour outage is a number rather than
a six-hour test.

## explore — deterministic localization, no model

`grep` answers *"where does this string appear"*. `explore` answers *"what is connected to what"* —
and if it is not deriving a fact that is absent from the text, it is a slower duplicate of tools the
agent already has.

**The previous version was an LLM loop, and it was retired on measurement, not taste.** Six
invocations across a day of real use: **one** produced an answer, five gave up and dumped raw output
as a "digest". Twenty-seven of its twenty-eight shell commands returned real data — *the searching
worked; the judging failed*. In a three-model benchmark the two models that answered correctly both
scored `explore: 0` and used `grep`/`read_file` directly; the model that delegated to explore
returned nothing.

**There is no model in the tool now.** Not fewer calls — none. Three properties follow:

| property | how it is guaranteed |
|---|---|
| **Fast** | a full probe battery over a 462 MB repo measures ~0.4 s; one local 30B call is 15–20 s. A model call costs ~100 searches, so breadth is bought with more probes instead of more thinking. |
| **Deterministic** | same question, same repo, byte-identical answer. Asserted by `check:explore`. |
| **Cannot lie** | `format.ts` emits only: bytes re-read from a file at a stated line, a number the tool counted, or a label from the closed `Reason` set. There is no prose generator, so there is nothing to invent. The gate re-reads every quoted line and compares it to the file. |

Because it is sub-second and honest, it is meant to be called **repeatedly and narrowly** — the
answer points at the next question rather than trying to be exhaustive once. **"NOTHING FOUND" is a
real answer** and is reported as one, compactly, with the strategies that came back empty.

### The naamah design, read FIRST (`explore/design.ts`)

When the project has a naamah `.puml`, an explore result is led by it — above the findings, not under
them. Everything else explore produces is evidence about what the code IS; the design is the operator's
statement of what it is FOR: what each member MUST DO, and which domains may reference which. Read after
a list of file spans that is a footnote; read before them it is the frame the spans are read in. (The
loop bug in a real session was exactly this shape — the code said `Queue(IdleFilled, loop: true)` and
only the design said "plays Filling ONCE per newly lit slot, never looped".)

The document is found from `entangledTo()` first — a session that ran `/entangle` has already said which
document governs, and guessing past that answers a question the operator settled — then by a bounded,
shallow `find` for `*.puml` (depth 3, `Library`/`node_modules`/`Temp`/`.git` excluded). A candidate counts
as a design only if it declares **domains and types**, so an ordinary PlantUML sequence diagram someone
committed is never mistaken for a contract. Parsing goes through `naama`'s own `parsePuml` — a second
parser for that format would enforce something subtly different from what the operator drew. Results are
memoised per path by mtime.

**Retrieved, never dumped.** The block is FILTERED to the types the question is about (4 at most, with
their full members and intent — clipping that would throw away the only part worth having), because
interpolating a whole catalogue is the case `planGrounding` was measured on: 10,196 characters of 28
components for a project that used four, i.e. ~24 distractors in every prompt. When nothing matches, the
block shrinks to an INDEX — the domains plus the type names — since "there is a design and here is its
outline" is worth a few lines and the document is not. The **domains and their allowed references are
always included**, matched or not: they are short, and a reference out of a sealed domain compiles and is
still wrong.

### What the corpus already knows, appended (`explore/corpus.ts`)

A localization tells the agent WHERE; its very next question is what that code DOES — which an overnight
corpus has already answered, with citations. Making it fetch that separately costs a round, and the model
has to think of it, which mostly it did not. So an explore result carries a corpus block below it:

- **Semantic only.** A vector pass over the question, no keyword fallback — the localization above IS the
  keyword answer, and a second keyword match over the same terms is tokens without information. No vectors
  from the currently configured embedding model → no block, because "not embedded yet" is not "nothing
  known".
- **`functionality` only.** Of the five shipped categories the other four answer questions nobody asked at
  this moment: `git` is history, `dependencies` and `connections` restate the reference graph the walk just
  followed, `gotchas` warns about a change that has not been made. A `ticket` chunk (`indulge --jira`) is
  out too — a requirement is not a description of the code.
- **A similarity FLOOR (0.70; 0.55 for old-form vectors), which `corpus_search` deliberately lacks.** The difference is who asked:
  there the agent typed a query and top-K beats a threshold, because a weak match it can judge beats
  "nothing matched". Here nothing asked, so a weak match is not a hint — it is a distractor injected into
  every explore result, which is the measured way to degrade the rest of the prompt.
- **Labelled, and below the findings.** `format.ts` guarantees every character it emits is a file byte, a
  counted number or a closed-set label; a corpus answer is model prose from another run. It says so, names
  the model and date, carries its citations, and never mixes into the findings above it.
- **Never fatal, never silent.** A failed or slow embedding call returns one line naming the reason (a
  timeout is reported as "slow or busy" — a fact about the machine), because a silent fallback once cost
  four rounds of debugging: the wrong answer read as a bad corpus rather than as a pass that never ran.
  Measured live while the card was busy: the 8s query budget expired and the block said exactly that.
- Recomputed on a cache HIT as well, so an `indulge --embed` that finished mid-session shows up on the next
  call instead of after a restart.

Gate: `npm run check:explore-corpus` — hermetic (throwaway corpus root, hand-written vectors, stubbed
embedding endpoint): category and reject filtering against an identical vector, the floor, the absent-block
cases, and both failure messages.

### The term is usually a suffix, not the whole name

English asks for "the time bonus"; the code calls it `GetTimeBonus()`. A definition probe anchored as
`\bTimeBonus` cannot match inside `GetTimeBonus` — `t` and `T` are both word characters, so there is
no boundary there — and the declaration is unreachable however many probes run. Measured on a real
repository, explore returned the time bonus's *call sites* and never its declaration, stopping one hop
short of the defect, which was in the method body.

So the definition probe accepts a leading accessor or verb (`get/set/on/handle/try/compute/calculate/
apply/update/add/remove/is/has/…`, either case) as well as the `_private` convention it already
allowed. `check:explore` pins this: a fixture declaring only `GetTimeBonus()` must be found from the
question "where is the time bonus calculated".

### Read-only by construction

Probes are `argv` **arrays** executed with `spawn(file, args)` — no shell, so `;`, `&&`, `$(…)` and
redirects are bytes in a pattern, not syntax. The runner refuses any binary outside
`grep`/`find`/`git`, any writing `git` subcommand, and `find -exec`/`-delete`. The old tool passed
model-authored *strings* to `sh -lc` behind a prefix allow-list that `grep foo . ; echo INJECTED`
walked straight through.

### Searching through the git index, not the filesystem

Probes are written as `grep -rnI …` and translated to the equivalent `git grep` whenever the root is a
git work tree. Not a micro-optimisation: the SAME call measured **0.4 s on Linux and 22 SECONDS on a
macOS checkout of the same repository** — BSD grep, cold APFS, a 462 MB tree. A tool that promises
sub-second and delivers twenty-two is not the same tool, and the agent that called it three times in
one turn spent a minute waiting.

`git grep` walks the index rather than the filesystem and runs parallel. Correctness first: the
translation was verified to return byte-identical hits on the real repository, `--untracked` is
included so a file the operator has not committed is still searched, and an unrecognised argv shape
runs unchanged rather than being guessed at. On Linux with a warm cache plain grep is marginally
faster; the switch is worth it because it is enormous where the machine is slow and negligible where
it is fast.

### Container bindings — the wiring that leaves no asset behind

A C# class reaches the running game three ways: a **GUID reference** from an asset, an **animation
event** calling it by name, and a **DI container binding**. Only the third leaves no trace anywhere in
the project files, so a service wired entirely by `Container.Bind<Foo>()` reported *"no asset
references this — plain C#, no scene wiring"*. True, and indistinguishable from dead code, which is
the worst kind of true.

`bindingsOf` resolves it deterministically: the type name (taken from the filename, the convention
this ecosystem follows) must appear inside the angle brackets of a binding call on one line. Matching
only `Bind<` — the form that comes to mind first — would have missed **447 of 937 bindings** in a real
codebase, because `BindInterfacesTo` (284) and `BindInterfacesAndSelfTo` (163) dominate. A class
merely CONSTRUCTED in an installer is not injected; a looser rule would call everything injected, and
a fact that applies to everything is not a fact.

### Per-project subclasses, because the glue differs

**Unity** — a script is bound to the game by a **GUID in its `.meta`**, referenced from `.prefab`,
`.unity`, **`.asset`** (ScriptableObjects, where configuration lives) and **`.anim`** (clips call
methods *by name string*; rename the method and nothing fails to compile). "Which prefabs use
ScoreKeeper?" is not a text search for `ScoreKeeper` — it is meta → guid → asset search. The
enclosing `.asmdef` is reported too, since it bounds what can reference what.

**TypeScript** — the same shape in a different alphabet: **string keys**. One backend carries 116
socket event names, 92 tool names, 88 resource ops, 41 habit names, plus `getPrompt('id')` →
`prompts/<ns>/<id>.txt`. Each is a literal joining two distant files with **no import between them**,
and renaming it breaks nothing at compile time. Plus registry membership — a tool exists because it
is in a list.

### Ranking

Mechanical, weights stated in `rank.ts`. One correction worth keeping: **tests rank high**. On a real
question the clearest statement of the rule in the entire repository was a test assertion —
`TotalScore == base * (int)ScoreMultiplierType.Double` — and no production line said it as plainly.
Tests are executable specifications and carry their own `spec` label.

## Executors (`src/executors/`) — plan / QA / present, per project type

The three gates were written against one implicit project shape: a Node/web repo with a
`package.json`, an HTTP server and a logger module. On any other kind of project that assumption does
not merely go quiet — **it actively misleads**. A Unity project surveyed by the generic planner is
told *"bind the server to all interfaces or the page will be invisible"* (there is no page). The gate was steering the work wrong.

So each gate is now **one base implementation plus a per-project-type implementation that overrides
only what genuinely differs**.

```
src/executors/
  types.ts            the three contracts + ProjectType + Deliverable + ProbeFact
  detect.ts           which project this is — recomputed on EVERY call
  registry.ts         reads every config.json, selects by project type
  deliverables.ts     glob-ish pattern → "is this file actually on disk"
  plan/base/          index.ts + config.json     ← exactly the old behaviour
  plan/greenfield/    index.ts + config.json     ← an EMPTY directory: python / typescript / unity
  plan/flutter/       index.ts + config.json     ← flutter: greenfield's branch + the toolchain
  plan/node/          index.ts + config.json     ← node: greenfield's branch + the bootstrap install
  plan/unity/         index.ts + config.json     ← an EXISTING unity project: YAML assets, GUIDs, asmdefs
  qa/base/            index.ts + config.json
  qa/unity/           index.ts + config.json     ← factsOnly: does the C# compile
  qa/node/            index.ts + config.json     ← factsOnly: tsc, the suite, a real boot
  qa/flutter/         index.ts + config.json     ← factsOnly: analyze, the suite, separation, routing
  present/base/       index.ts + config.json
```

#### `plan/unity` — the project that already exists

`plan/greenfield` claims `unity`, and every one of its methods hands straight back to `base` unless
`ctx.greenfield` — so an established Unity repo was planned with the generic Node/web survey. Measured
on a real one: *"no HTTP server or dev server present"*, *"no bundler and no existing HTML"* and *"NO
logging facility found — the plan must add one"* about a C# game, a single REQUIRED root README as the
whole deliverable list, and a plan step instructing the agent to **"parse the JSON content of the
prefab"**. A Unity prefab is YAML. The plan was steering the work at a file format the project does not
contain.

`plan/unity` claims `unity` at priority **110** — not a tie, so the selection rule still reads straight
out of the configs — and delegates every surface back to `greenfield` when the context IS greenfield, so
there is still exactly one owner of project creation. It contributes three things and nothing else:

| | |
|---|---|
| **survey** | editor version, whether the Editor holds the lock right now (which decides if batch-mode compiling is even available), render pipeline, asmdef and test-assembly counts, whether anything has been compiled, the top of `Assets/`, third-party packages, Addressables |
| **grounding** | assets are YAML not JSON · `.meta` GUIDs are the identity of a reference · filename must match the MonoBehaviour class · serialized fields are stored by NAME · asmdef references decide what can `using` what · Editor-only code placement · Addressables serve stale content from an existing build |
| **observability** | `Debug.Log` with one bracketed tag, the Console, `Editor.log` / `Player.log`, `Application.logMessageReceived`, and the DLL-newer-than-source compile check |

**Nothing is required.** `base` demands a root README on pain of failing the gate; on a game repo that
is an invented requirement, and `qa/unity` already recorded the cost (a 56-byte README failing every
pass of every turn, whatever the work was). README stays on the list as optional. `scaffold()` is a
no-op — the Hub creates a Unity project and the Editor generates the rest.

The grounding matters more than the survey, because `runPlan` injects grounding on the **cheap
single-feature path** too: a Unity request that triage vetoes still gets the YAML/GUID/asmdef facts, for
zero extra LLM calls.

### Declaration lives in data

Every executor ships a `config.json` **beside its implementation**, because "which projects is this
handler for" is a property of the handler and a reviewer should find the answer in the same folder as
the code:

```json
{ "id": "flutter", "kind": "qa", "projectTypes": ["flutter"], "priority": 100, "factsOnly": true,
  "description": "Flutter QA — analyze, the suite, separation, routing …" }
```

**The selection rule, in full:** among configs of the requested kind, keep those whose `projectTypes`
contains the detected type or `"*"`, take the highest `priority`, break ties by id. The base executors
declare `["*"]` at priority 0 — they serve everything nobody else claims and lose to any specific
handler. There is no other dispatch logic and no implicit ordering.

Adding support for a project type is **a new directory**, never an edit to a central switch. The
registry cross-checks configs against the import map and **throws on any mismatch in either
direction** — a declared handler nobody imported would silently never run, which looks exactly like
support. `tool/copy-executor-configs.mjs` (postbuild) copies the configs into `dist`, since `tsc`
copies nothing but `.ts`.

### Detection is recomputed every time (`detect.ts`)

**No cache, deliberately.** A session is not pinned to one directory — the operator `cd`s from a
Flutter app into a Unity project and keeps talking to the same agent. A type decided once at boot would
apply Flutter deliverables and Flutter rules to C#, with nothing in the output saying so. Detection is a few `existsSync` calls plus one bounded walk.

Two sources, in strict order:

1. **The tree** — files on disk. Always wins when it says anything at all.
2. **The request** — consulted *only* when the tree is silent, i.e. the greenfield case: an empty
   directory and *"create a Flutter app that…"*.

That second source closes a real, reproduced hole. **On the one turn where project-type grounding
matters most — the turn that CREATES the project — nothing is on disk**, so a check that needs project
files withholds the grounding and the plan is written from recall. The request is never allowed to *override* the tree,
only to speak when the tree has nothing to say.

**A directory that HOLDS projects is not a project**, and the tree's answer about one is not merely
useless but confidently wrong. Measured, from a real session: `~/…/Projects` holds ten unrelated
things, the tree walk found a sibling's project file three levels down, and *"build a Python website
in testwebsite-2"* was planned as that sibling's type. So
`fromTree` returns null when the root carries no marker of its own and **two or more immediate children
each do** (`isProjectContainer`) — a test about the children, never about depth, so a monorepo whose
root has its own `package.json` answers before it is consulted. A container is also never treated as
greenfield on its own: without a folder to create the project in, `git init` there would run over
somebody's whole projects directory.

The request patterns are ordered most-specific first and cover `unity`, `flutter`, `python` and `node`
— the last two sit at the end because their vocabulary is the broadest, so *"a Python script for my
Unity project"* is claimed by the unity pattern above them. `python`, `node` and `unity`
are there so an empty directory plus *"set up a Python CLI"* reaches the **greenfield plan executor**
below. Without a match the type is `unknown`, `greenfield` stays false, and plan mode then spends two
full `explore` loops discovering that an empty directory is empty. `flutter` reaches **`plan/flutter`**,
which is greenfield's flutter branch plus the toolchain the branch cannot run itself.

### What each contract does

| Contract | Methods | What a specialisation adds (e.g. Flutter, Unity) |
|---|---|---|
| `PlanExecutor` | `survey` · `grounding` · `deliverables` · `observability` · `scaffold` | the project type's own survey instead of the webview/bundler one; its rules as grounding; its own observability (the in-app log view, not a logger module); its manifest and entry point as required deliverables |
| `QaExecutor` | `prepare` · `probe` · `criteria` | generates what the judge must see **before** judging (Flutter's routes); runs the real compiler/analyzer; asserts deliverables |
| `PresentExecutor` | `artifacts` | names the artifacts the project type produced; calls out any required deliverable still missing |

`scaffold()` is the deterministic half of "the project has a README". That has been a standing QA
criterion for a long time and was being enforced the expensive way — the agent finishes, the judge
notices the missing file, a whole fix pass is spent creating four lines of markdown. **A file that
must exist is a `writeFileSync`, not a criterion for a model to remember.** It never overwrites: an
existing README is the operator's, exactly as a materialized prompt is.

### An EMPTY directory is its own plan executor (`plan/greenfield/`)

Pointed at a directory with nothing in it, the base survey does not go quiet either — it reports *"no
HTTP server or dev server present"*, *"no bundler and no existing HTML"*, *"NO logging facility found"*,
and a planner writes steps for a project that does not exist yet. Meanwhile the one thing the turn
actually has to decide, **the layout**, is never stated, and the base deliverable list is a single
README — so the validator in `plan/plan.ts` accepts a plan for a new Python project that never mentions
`pyproject.toml`.

So `plan/greenfield` carries **four branches**, one per type, because the folder structure of a
typical project is exactly what differs:

| Branch | Layout the plan is grounded in | Required deliverables beyond the README |
|---|---|---|
| Python (`python`) | src layout, venv, editable install, pytest | `pyproject.toml` · `src/*/__init__.py` · `tests/test_*.py` · `.gitignore` |
| TypeScript (`node`) | `tsc` to `dist/`, ESM, `node --test` | `package.json` · `tsconfig.json` · `src/index.ts` · `test/*.test.ts` · `.gitignore` |
| Unity (`unity`) | `Assets/Scripts`, editor-owned scenes and `.meta` | `Assets/Scripts/*.cs` · `Packages/manifest.json` · `ProjectSettings/ProjectVersion.txt` · `.gitignore` |
| Flutter (`flutter`) | `lib/` with one class per file, auto_route routing, generated route classes | `pubspec.yaml` · `lib/main.dart` · `lib/router/app_router.dart` · `lib/views/*.dart` · `lib/widgets/*.dart` · `test/*_test.dart` · `analysis_options.yaml` · `.gitignore` |

**The `scaffold` tool's refusal names a way forward.** It still never writes into a directory that
holds a project, but the refusal now suggests a concrete free subdirectory (`new_app` for Flutter, whose
package names must be snake_case; `new-app` otherwise; `-2`, `-3`… if taken) and tells the agent to
offer it to the user, using the app's name if the user gave one. A `dir` that does not exist is created
(one level only: a missing parent is an error, being far likelier a typo), and removed again if the
call is then refused for lacking a type, so a refusal leaves no empty folder behind.

**`dir` is where it writes, inside a repository too.** Detection resolves its root through
`git rev-parse --show-toplevel`, so `dir=app` in a checkout used to come back as the checkout's root:
the emptiness check asked about `app/`, found it empty, and the executor then wrote the whole project
across the enclosing repo (measured: a Flutter tree at the repo root, `app/` left empty). The tool now
sets `ProjectContext.root` to `dir` itself, and detection's own greenfield verdict counts only when its
root IS `dir`. The git guards are unchanged: inside an enclosing repo nothing is `git init`ed or committed.

**And it is the door to a new app, not one option among several.** Measured on a real session: asked to
"start with scaffolding … an empty dashboard with a settings button", a model with `scaffold` in its
catalogue asked `ayin_help topic=scaffold`, got *"No help topic"*, ran `flutter create` through bash and
spent the session hand-building a weaker copy of what the tool writes in one call. Four fixes, each
closing one link of that chain:

- **The description says what each type DELIVERS** (`prompts/tools/scaffold.txt`) — for Flutter,
  auto_route with Home → Settings → Logs, the logger, the constants file, AYIN.md — and that a new
  project goes through it, never `flutter create` / `npm init` by hand. "A manifest and an entry
  point" made the template from memory look equivalent.
- **`ayin_help topic=<tool name>` answers with that tool's page** instead of "No help topic".
- **A hand-run `flutter create` of a new app is refused once per turn** (`new-project-guard.ts`, wired in
  `agent/admit.ts`), with the exact `scaffold` call to make (`prompts/ayin/scaffoldRedirect.txt`). Only an
  APP into a missing or empty directory: `flutter create .` in an existing project (adding platforms),
  `--template=package|plugin|module` and pipelines pass. Repeated, the command runs — the operator may
  really want the plain template, and an unoverridable guard is one the model has to lie around.
- **The tool WAITS for `pub get` and the route generator** (`ScaffoldOpts.deferToolchain` +
  `runFlutterCodegen`) and reports the outcome, then commits `pubspec.lock` and the generated routes on
  top of the scaffold commit (`commitToolchainOutput`, only directly after our own single commit). The
  agent's next call is `flutter analyze`; handing it a project whose routes do not exist yet invites it
  to hand-write them. Measured on Windows: 45s warm, two commits, clean tree, `flutter analyze` clean,
  5/5 tests. Plan mode keeps the background pass below — its `scaffold()` runs synchronously in a turn.

**Two Windows bugs had made the Flutter scaffold a file table there.** Node refuses to exec a `.bat`
without a shell (CVE-2024-27980, `spawn EINVAL`) and the SDK ships only `flutter.bat` / `dart.bat`, so
`sdkBin` never found the SDK: no platform folders, no `pub get`, no routes. SDK calls now go through
`sdkSync`/`sdkAsync`, which run a `.bat` as ONE pre-quoted command string (an argument array with
`shell: true` is DEP0190 and prints a warning across the TUI). And `repoState`/`ensureGitRepo` compared
`git rev-parse --show-toplevel` to the directory as raw strings — `C:/Users/<name>/x` against
`C:\Users\<SHORT~1>\x` — so every Windows scaffold read as "not our repository" and was never
committed. `samePath()` compares canonical paths (`realpathSync.native`, case folded on Windows/macOS).

#### The scaffold WRITES those layouts — `greenfield/files.ts`

The table above is what the plan is grounded in; `files.ts` is what lands on disk, deterministically,
with no model call. One table per branch, and every entry write-if-missing so a directory that was less
empty than detection thought is never overwritten. Nothing in it needs the network: the TypeScript
entry point is `node:http`, its test runner is `node:test`, the Python test is `unittest`.

| Branch | Written | Proven by |
|---|---|---|
| TypeScript | `package.json` · `tsconfig.json` · `.gitignore` · `README.md` · `src/server.ts` · `src/index.ts` · `public/index.html` · `test/server.test.ts` | `npm install` → `npm test` 4/4 → `npm run typecheck` → `npm run build` → `npm start` serves the page, `/api/health`, and 404s the rest; `npm run dev` restarts on an edit under `src/` (measured: a route added mid-run answered 200 where it had 404'd) |
| Python | `pyproject.toml` · `.gitignore` · `README.md` · `src/<mod>/__init__.py` · `src/<mod>/__main__.py` · `tests/test_smoke.py` | `python -m unittest discover -s tests` passes **with nothing installed** |
| Unity | `Packages/manifest.json` · `ProjectSettings/ProjectVersion.txt` · `.gitignore` · `README.md` · `Assets/Scripts/<Name>Bootstrap.cs` | manifest parses; `ProjectVersion.txt` is what makes the Hub list the folder at all |
| Flutter | `pubspec.yaml` · `analysis_options.yaml` · `.gitignore` · `README.md` · `AYIN.md` · `lib/main.dart` · `lib/app.dart` · `lib/constants/app_constants.dart` · `lib/theme/app_theme.dart` · `lib/router/{app_router,route_logger}.dart` · `lib/logging/*` (logger, file/memory stores) · `lib/views/{home,settings,logs,log_file}_view.dart` · `lib/widgets/*` (7 small widgets) · `test/{navigation,file_log_store}_test.dart` | measured on Flutter 3.47 / Dart 3.12 from the scaffold's own output: `flutter analyze` **clean**, `flutter test` **5/5** (home > settings > logs > a log, searched; the file store's write, prune, size cap and path refusal), `flutter build web --release`, `flutter build windows` and `flutter build apk` **through**, `qa/flutter/shape.ts` **no findings**, and on the Windows desktop an `integration_test` running the real `main()`: a log file on disk, listed, opened while still being written, searched, with navigation lines in the file. Not run on a phone or emulator; sharing not exercised |

**Every branch also gets `.naamah/README.md`.** The design step was described in the system prompt and
created by the naamah tool on first sketch, which means it existed on the turns that remembered it.
Shipping the directory with the scaffold makes it part of what a project IS: the folder is there, the
README states the `declare class` shape, the `naamah build` step that compiles and then ENFORCES it, and
the three rules a compiler cannot warn about kindly (documents not modules; no `import`/`export` or
`namespace`; every name copied, because from `build` onward a typo is the contract).

It must never reach the build — a sketch is bodyless declarations in one global scope, which compiled
alongside the project is a duplicate-symbol error at best. TypeScript's `include` names only the `src`
and `test` trees, Python packages only `src/<mod>`, and Unity compiles only under `Assets/` (a
dot-directory being invisible to the editor anyway). `check-plan.mjs` drops a real
`declare class NoteService { … }` into `.naamah/` and compiles, asserting **no diagnostic names the
design directory** — rather than asserting a clean build, which would require the gate to `npm install`.
It is deliberately **not** gitignored: the design is the most reviewable artefact the project has.

Three decisions worth keeping:

- **`createServer()` returns the server without listening.** `src/index.ts` listens; the test binds it
  to port 0 and asks it real questions over real HTTP. A bootstrap whose entry point calls `.listen()`
  at module scope cannot be tested without a port collision, and the first thing anyone does to it is
  take the logic back out — so it starts out already apart.
- **`npm run dev` is nodemon, not `node --watch`.** Both restart on an edit; only one of them survives
  the crash an edit introduces — `node --watch` exits on a syntax error and stops watching, so the next
  save fixes nothing and the operator restarts by hand. It is also the supervisor the QA boot check
  starts, waits on and kills as a group (`bootcheck.ts`). Scoped `--watch src --ext ts,json`, because a
  restart on every touched file in the tree is a server that never finishes starting. It is the one
  dependency the scaffold adds beyond `typescript` and `@types/node`; `npm test` and `npm run build`
  still need nothing from a registry.
- **The Python test is a `unittest.TestCase` that inserts `src/` on `sys.path`.** pytest collects both
  shapes; `python -m unittest` collects only the class. Writing the class means the suite runs on a
  machine with no virtualenv and nothing installed — which is the state a fresh scaffold is in.
- **Unity scenes and `.meta` files are the editor's.** Nothing here writes them: a hand-written `.meta`
  with an invented GUID is how a project gets broken references that only appear on another machine.

`plan/node` adds the one thing greenfield cannot do for a toolchain it does not own: it starts a
bounded, fire-and-forget `npm install`. Without it `qa/buildcheck.ts` finds no `node_modules/.bin/tsc`
and returns *ok, unverified* — which is how QA came to report a green "valid build and test pipeline"
for a project it had compiled zero files of, and whose `npm test` exited 1 for having no tests at all.

`check-plan.mjs` asserts the two lists against each other: for every branch, each literal required
deliverable must be a file the scaffold actually wrote. They had already drifted once — the old
TypeScript table shipped no test while the deliverables demanded `test/*.test.ts`, so a plan for the
project the scaffold had just built was rejectable.

#### Who is SELECTED for each of those types — one owner, never a tie

`plan/greenfield` is registered for `python` and `unity`. **TypeScript is `plan/node`'s**, and it is
the same three branches underneath: `plan/node` delegates `survey`, `grounding`, `deliverables` and
`observability` straight to `plan/greenfield`, whose `typescript` branch is keyed on `ctx.type ===
'node'` and so still answers. What it adds is the half greenfield does not have — a **deterministic
file bootstrap**: `package.json`, `tsconfig.json`, `.gitignore` and a `src/index.ts` that starts a
`node:http` server, written with no model call, plus grounding that tells the plan what the bootstrap
already decided. Without that, *"give me an empty TS endpoint for notes"* produced a plan naming a
manifest that nothing ever wrote, and the model reached for Express and imported a package that was
not installed.

**Flutter is `plan/flutter`'s**, and for a harder reason than node's. auto_route puts every route
class in a **generated** file: `HomeRoute` exists only once build_runner has read the `@RoutePage()`
annotations, and `app_router.gr.dart` does not exist for the `part` directive to find until then. A
file table alone therefore hands over a project that does not compile — so greenfield's flutter branch
keeps the layout, the deliverables, the survey and the prompts, and the owner adds two things:

- **the platform folders, synchronously.** `flutter create` is local and takes about five seconds, and
  its output is 130-odd files of `android/ ios/ web/ macos/ linux/ windows/` that must be inside the
  scaffold's baseline commit or the operator's first `git status` is a wall of untracked noise. It
  runs in a **temporary directory** and only the platform folders plus `.metadata` are copied in,
  because `flutter create` also templates `pubspec.yaml`, `lib/main.dart`, the README, the test and
  `.gitignore` — every one of which this scaffold has its own, deliberately different version of.
  Copying rather than generating in place means no ordering, no overwrite and nothing to undo.
- **the generated routes are imported, never a `part`.** auto_route's part mode cannot add imports, so
  the generated route classes borrow the router file's — and a view annotated `@RoutePage()` but not
  yet registered still gets a route class generated, naming a view the router never imported. Measured:
  a project that analyzed clean stopped compiling *inside generated code*, which is the most confusing
  state an agent can be handed. In auto_route's default mode the generated library imports every view
  itself; `app_router.dart` re-exports it, so a view still writes `import '../router/app_router.dart'`
  and the router file imports no views at all.
- **`flutter pub get` then the generator, fire and forget — in PLAN MODE.** (The `scaffold` tool awaits
  the same pass instead; see above.) `scaffold()` is synchronous and runs
  inside the turn; blocking it on pub.dev plus a cold build_runner (measured: 44s, and it AOT-compiles
  its builders first) would freeze a TUI with no spinner. The grounding states that the pass was
  started and gives the two commands verbatim, so a route class that is not there *yet* reads as an
  unfinished background pass rather than as a broken router — and the model is told, in the same
  breath, never to hand-write a `.gr.dart` file.

**What the Flutter scaffold IS.** An empty Home with a settings button → Settings → Logs → one log
file, searchable and shareable. Every colour, font, size and limit is in
`lib/constants/app_constants.dart` (the ayin palette, dark by default); `app_theme.dart` builds
both themes from it. One logger, `AppLogger`, behind a `LogStore` picked by conditional import: one
synchronously-written `.txt` per launch under the app-support directory (newest 10 kept, each capped
at 1 MB) where there is `dart:io`, memory on the web, where `path_provider` has no directory. Widget
tests never call `init`, so they log to memory. A store that cannot open falls back to memory rather
than stopping the app; navigation (`nav`) and uncaught errors (`crash`) are logged. Sharing sends a file
and falls back to text (Linux), anchored to the button (iPad). `AYIN.md` carries the working rules —
small stateful widgets, the logger for debugging, the one way to add a route — because ayin auto-loads
`AYIN.md` from its working directory; the bootstrapped-project grounding is
`prompts/greenfield/bootstrappedFlutter.txt`. The Dart in `files.ts` is a copy of a project that was
run: change it by changing a real project and copying it back.

No SDK on PATH is also an answer: every step is skipped, the file table still lands, and the project
README's caveat table carries the one command that adds the platform folders later. Verified: `flutter
create --platforms=… .` in a directory that already holds this scaffold leaves `lib/`, the test, the
pubspec and the README byte-identical.

The two were written independently for the same complaint and merged in 7200cee. Selection is
**highest priority, ties broken by id**, so both claiming `node` at priority 100 would have let an
alphabetical accident decide which one bootstraps a project — which is why the split is asserted in
`check-gates.mjs` from both directions (`plan/node` includes `node`; `plan/greenfield` does not) and
the owner is asserted per type in `check-plan.mjs`. The deliverable list stays greenfield's alone, so
the two cannot drift into disagreeing about what a TypeScript project must contain.

Those deliverables are what makes the difference reach the plan: they are handed to the validator as
`requiredPatterns`, so a plan that does not name the manifest **by exact path** in some step's `files`
is rejected and repaired before a single file is written. The layouts and the observability text are
`prompts/greenfield/*.txt` — content an operator will want bent to a house style, which is what a
prompt file is for. Stating a layout as `grounding()` also means `hasDomainGrounding` is true, so
triage's single-feature veto cannot make a new project skip its plan.

**`scaffold()` runs `git init`.** A project's first commit should be able to contain its first file,
and after *"create a Python CLI"* nobody remembers until something is already lost. Guarded on `.git`
being absent from the resolved root — which is also what stops it creating a nested repository inside
one that already exists, since `projectRoot()` returns the enclosing repo's top level when there is
one. It never throws: git may be missing and the directory may be read-only, and neither is a reason
to lose the plan.

**The request can name the folder to create.** People set a project up from one level above it —
*"build a Python website in testwebsite-2"*, typed in a container — so plan mode's triage call, which
already had to read the request, also returns `projectDir`. Nothing trusts that answer:
`resolveTargetDir` refuses anything that is not a single safe path segment (`..`, an absolute path and
a nested path are rejected rather than sanitised) naming a directory that is absent or empty, and a
name that resolves reaches `ProjectContext.targetDir`. When it is set, `scaffold()` creates the
directory, `git init`s **inside** it and puts the README there, and the deliverable patterns are
**prefixed** with it rather than resolved against it — `root` stays where the agent is standing,
because every path a plan states is relative to that. The plan then reads
`testwebsite-2/pyproject.toml`, which is what the agent has to write.

It rides on triage rather than a regex over the prose because the thing being extracted is a name in a
sentence, and plan mode has retired one natural-language regex already. It costs no extra call.

**A hard fact nobody can satisfy is worse than no fact.** `readmeSubstance()` is `qa/base`'s check and
`qa/base` serves `"*"` — yet it used to end with two demands specific to one other project type. So a
Python project plan mode had just created failed a **hard** QA fact it could not satisfy. Measured on a real run: the gate spent **all three** fix passes on it and the model
refused every time, correctly calling it a misconfiguration, so the turn ended `out of QA passes — the
issues above are NOT fixed` with nothing else looked at. The shared check now asks only what every project type
can answer — the file exists, it is not the stub, it is not trivially short.

**And the stub no longer fails its own check.** The banner `scaffold()` writes is an instruction *to the
agent*, not part of the document, so a model that filled in every section and left it alone was doing
what it was told — and shipped 570 characters of real documentation whose first line said it documented
nothing, because that line contained the word `TODO`. The banner now carries no marker word of its own
(only the section bodies do, so an untouched stub still fails), says to delete itself, and is caught by
the shared `README_STUB_BANNER` sentinel — one string, written by the stub and refused by the check, so
the two can never drift.

**It delegates wholesale once the project exists.** The registry selects on project *type* and has no
way to express "only when greenfield" — priority is the only lever — so this executor is also chosen
for every Python, Node and Unity project already on disk, and hands all five methods straight back to
`plan/base` unless `ctx.greenfield` is true. `grounding()` in particular returns the base's empty
string there, so triage keeps its veto on an established project. `npm run check:plan` asserts both
halves.

### Node/TypeScript QA is deterministic — no judge (`executors/qa/node/`)

A finished Node turn used to get criteria derivation and then the generic judge: two LLM calls before
the operator sees anything, a different answer each run, and — measured twice on freshly scaffolded
projects — **wrong**. It read an inline SVG's `xmlns="http://www.w3.org/2000/svg"` as an integration
with w3.org, failed the turn for not handling 429s, and the fix pass wrote an `/api/proxy` route into
the project.

A judge is the right instrument for a question with no machine answer. A TypeScript service has two
questions that *do* have machine answers, so `qa/node` asks those and stops:

| | |
|---|---|
| **does it compile** | `tsc --noEmit`, whole project, via `buildcheck.ts`. Errors, never style. |
| **does it still work** | the project's **own** test suite — for anything ayin scaffolds that is real requests against a real server: `/api/health` is 200, `/` is HTML, an unknown route is a 404 not a crash, `..` does not escape `public/`. |

`factsOnly: true` in its config is what turns the judge off; both facts are `hard`, so a failure goes
straight back to the agent as work instructions. Measured at **~1s** on a scaffolded project, and on a
deliberately broken one it returns `src/server.ts(69,7): error TS2322` and the name of the failing
endpoint — and nothing else.

**Running the project's own tests rather than a prober of our own** is the trick. A bespoke endpoint
prober would guess the port, the routes and the start command, go stale the moment the project grew a
second endpoint, and test something other than what the project says it is. The test file is already
there, already names the endpoints, and is already what a developer would run.

Absent is still not failed: no `tsconfig.json`, no `node_modules`, no test script, no test files —
each is reported unchecked. On the turn that *creates* a project, half of those are normal.

### Flutter QA: the analyzer, the suite, and two things neither can see (`executors/qa/flutter/`)

A Flutter project fell to `qa/base`, whose one contributed fact is `readme-substance` — `hard`, so it
fails without the judge, and worded for a different project type's scaffold. The generic judge was then handed code/docs criteria and **no analyzer result at all**, so
the gate could not tell a Flutter turn that compiles from one that does not, while reliably failing
both. `factsOnly: true`, four facts:

| | |
|---|---|
| **the linter, which is also the compiler** | `flutter analyze` reports type errors and violations of the project's own `analysis_options.yaml` in one pass, tagged by severity. |
| **does it still work** | `flutter test`, the project's own suite. For anything ayin scaffolds that suite pumps the real app and taps through the router, so it is the reachability check too. |
| **file and widget separation** | read from the Dart: one public widget per file, the file named after it, screens where this project keeps screens, and a reusable widget that does not push routes. |
| **routing** | every `@RoutePage()` screen the turn touched is registered in some router, the generated file is not hand-edited, and the route list has an entry point. |

**Severity is the line, and the analyzer draws it.** The exit code cannot: `flutter analyze` exits 1
for a single `info`, measured. So the output is parsed, and then split two ways — **errors are enforced
wherever they are**, because an error means the package does not compile (the same stance
`tsc --noEmit` and Unity's compile probe take), while **warnings and `info` are enforced only in the
files this turn wrote**, because a repo carrying four hundred pre-existing lints must not fail every
turn for them. That split is not theoretical: with the first version (*issues in changed files*), a new
screen made the generated router reference a type it could not see, the error landed in a file the turn
had not touched, and a project that did not build was reported as "clean, 2 more elsewhere".

**Separation and routing are scanners, not a judge**, because every one of those questions has a single
right answer visible in the text, and `flutter analyze` checks none of them. Two guards keep them from
becoming the Unity-README failure in a new costume:

- **the directories are discovered, never imposed.** `lib/views` | `lib/pages` | `lib/screens` and
  `lib/widgets` | `lib/components` are all ordinary Flutter; a feature-first app has none of them, and
  there the location checks report themselves *unchecked* rather than inventing a violation. Likewise a
  project with no `@AutoRouterConfig` (go_router, plain `Navigator`) has its routing checks stay silent.
- **a finding is `hard` only in a file the turn CREATED** — answered by `git status`, so a staged file
  still counts as new. A pre-existing file ayin edited one line of is *reported*: "you touched this
  legacy file, now split it into four widgets" is a gate inventing work nobody asked for. The single
  exception is a hand-edited `.gr.dart`, which is `hard` wherever it is — the turn wrote into generated
  code, and the next generator pass deletes that work.

**`prepare()` regenerates the routes, and only when the turn made them stale** — a changed file that
declares `@RoutePage()` or the router itself, plus a route class no `.gr.dart` carries yet. A route added without re-running the generator is an undefined name, so every
route-adding turn would otherwise burn a whole fix pass on a command with no decision in it.

`check-qa-flutter.mjs` pins all of it with no SDK — the Dart scanners, the analyzer's line format, the
convention discovery and the created-vs-touched rule against a real git repo. The three parts that
genuinely need Flutter (`analyze`, `test`, the codegen pass) were exercised on a real project instead:
clean and 1/1 on a fresh scaffold, both failure paths reproduced with a planted error, and
`route-unregistered` fired on a real unregistered screen.

### Does it compile? (`qa/buildcheck.ts`)

Unity has had this question since `qa/unity/compile.ts`: one measurable answer that outranks every
opinion, because code that does not compile is not worth reviewing. **Every other language had nobody
asking it.** Measured on a greenfield Python project ayin built end to end, `__main__.py` shipped as:

```python
if __name__ == "__main__':      # mismatched quote
```

The declared entry point was dead. The tests passed — they import the package's other module and never
touch `__main__`. QA passed — nothing asked a compiler. The plan's own verification for that step was
`ls -R src/csv2json`: the file existed, so the step was "proved". A syntax error survived every check
ayin had.

`buildCheck(ctx, files)` runs in `qa/base`, which serves `"*"`, and dispatches on the detected type:

| type | check | why this one |
|---|---|---|
| `python` | `py_compile` on the changed `.py` | syntax only — needs no venv, no install, no deps, so it works on the turn that CREATED the project, which is the turn that shipped the quote |
| `node` | `tsc --noEmit` | whole-project by nature: a file's types are a function of everything it imports |
| `go` | `go build ./...` | |
| `rust` | `cargo check` | |
| `unity` | **null** | it has a real compile probe; a generic one must not second-guess it |

**An absent toolchain is not a failure.** `tsc` with no `node_modules`, no `python3` on PATH, no
`tsconfig.json` — all come back `ok: true` and **not hard**, reported as *"build not checked: …"*. Only
a compiler that RAN and said no fails the gate. A hard fact nobody can satisfy does not enforce anything, it burns the fix budget that
would have fixed something real.

**Only what changed.** A whole-project build every turn is a minute the operator waits for an answer
they already have. TypeScript is the exception, because there is no per-file equivalent that means
anything.

### Hard facts are not submitted to the judge

A `ProbeFact` may be marked **`hard`**, and a hard fact that fails **fails the gate outright** —
`qaGate` short-circuits before `reviewArtifacts` is ever called (`qa/index.ts#hardFailingFacts`). The
judge still decides everything that is a judgement; it simply has no discretion over things that are
not.

The reason is a measured miss: a README failed its `readme-substance` probe, and the log still reads `QA FAIL 1/3` → agent fixes
something else → `QA PASS 2/3`. Handing a deterministic fact to a model and letting the model weigh it
is not enforcement — it is a request addressed to a different reader.

Reserved for facts that are **binary and unarguable**: a compiler's exit code, a required file's
existence, a README still carrying the scaffold's stub markers. Never for anything with a defensible
exception — a hard gate over a judgement call is how a QA loop becomes unfalsifiable. The distinction
the design turns on: a compile that **could not run** (no compiler on the machine) is `hard: false`,
because an unknown is not a defect; only a compiler that *ran and rejected* the code hard-fails.
`tool/check-gates.mjs` asserts all of this, including that case.

### `prepare()` runs before the judge, and that is the point

An artifact a criterion asks about, generated by a hook that runs **after** a QA pass succeeds, does
not exist on pass 1 — the judge cannot find it, the criterion fails, and a full fix pass (two LLM calls
plus another agent round) is spent arriving where the next line of code was going to arrive anyway.
`prepare()` produces it first (Flutter: the generated routes).

`prepare()` is bounded by **staleness, not a flag**: regenerate only when the inputs are newer than
the output. A flag would forget across a crash; the filesystem does not.

---

## Plan mode (`src/plan/`)

A 2000-character request is usually several features wearing one paragraph. Handed straight to the
round loop, the model starts on whichever sentence it read last, meets the coupling in round nine, and
spends the rest of its budget repairing its own first guess.

**Off by default for the session** — `/plan` (bare) toggles it on for the rest of the session;
`isPlanSessionEnabled()` reports the current state. Once the toggle is on, **two doors, both
deterministic**:

| Door | Condition | Triage's verdict |
|---|---|---|
| **Size** | `prompt.length ≥ planToggledMinChars` (60) | decides — "not cross-feature" means no plan |
| **Explicit** | `/planthis <text>` as its own slash command, stripped before the text reaches `runPlan` | **cannot veto** — you asked |

> The size floor used to be `planMinChars` (2000), and that was wrong once `/plan` became an opt-in
> session toggle. It made sense when plan mode was implicitly available every turn: a length proxy
> kept a triage call off ordinary conversation. But an operator who has typed `/plan` has already said
> "plan my work this session", and then watched a 150-character request — *"create a Flutter app
> with a timer screen and a settings toggle"* — sail past the gate with
> no plan and no explanation, purely for being short. **A request being short is not evidence that it
> is simple; it is evidence that it is well phrased.** With the toggle on, the floor is only high
> enough to keep "hi" and "yes" from spending a call, and triage makes the real decision.
> `planMinChars: 0` remains the operator's absolute off switch for the automatic door.

`/planthis` is the one door that works **even with the session toggle off** — a one-shot force for the
one time you want a plan without switching the feature on for good (see "Off by default: toggle +
one-shot force" above). It is consumed exactly once, whatever happens next.

Length alone would drag every long bug report into planning; triage alone would cost an LLM call on
every turn. Together: one extra cheap call, only for genuinely big prompts. The explicit door exists
because "plan the auth rewrite" is nine words — size is a *proxy* for "this needs thought", and a proxy
must never overrule the person who can simply say so. Triage still runs on an explicit ask (it is the
cheapest way to decompose the work and to name the APIs the research step needs); only its veto is
ignored. The plan's header records which door was used (`/planthis`, or size + triage), so a plan read
back a week later says why it exists. `AYIN_PLAN=0` is an absolute kill switch, beating the session
toggle *and* `/planthis`; `planMinChars: 0` disables just the size door once the toggle is on.

### Two outcomes, not one: a plan, or grounding alone

A triage veto is **not** honoured when the project type has domain reference material, because triage
answers "is this several features wearing one paragraph" and that is not the only reason to plan. A
single-feature request was vetoed with *"single-feature request (255 chars)"*, so its project type's
build-breaking rules never reached the model — and it shipped code that could not compile. Grounding withheld exactly where it was needed, the same shape as the greenfield bug.

But overriding the veto with a **full plan** was the wrong instrument. Measured: a one-line request went from
48s to 193s, ~145s of it generating a 5,185-character nine-section document for two calls of code. So `runPlan` has two outcomes:

| Trigger | Outcome | Cost |
|---|---|---|
| triage says complex, or `/planthis` | `kind: 'plan'` — the full document, written to disk | survey + research + explore + one long generation |
| triage says simple, project type has reference material | `kind: 'grounding'` — reference material only, no document, nothing written | **zero extra LLM calls** — the grounding block is a deterministic string |

`planContextBlock` switches on `kind`: a grounding result gets `plan/groundingContext.txt`, never the
`<plan>` wrapper, which would otherwise instruct the model to "follow the plan" and "work the steps in
order" for a file that does not exist.

There is a **third** outcome, `kind: 'awaiting'` — the plan is written and the operator has been asked.
See "The plan is shown and agreed to before anything acts on it" below. Scaffolding happens on the
grounding path immediately (no plan is written and no question is asked, so the turn goes straight to
the work and the scaffold IS its first act) and on the plan path only **after** approval.

#### A question's answer is not "no tool call while working"

Before any of this, a text-only reply after calls have run opens the verify turn (see "The verify turn
and the call of truth" above); what follows applies once its budget is spent. The round loop refuses a
text-only reply as an answer when a tool has already run this turn (it is kept and answered with the
no-call note — it used to be discarded), on the grounds that narrating is not working.
That rule was earned — six of six empty-patch runs ended on a narrated intention — and its proxy is
"did a tool run?".

The proxy is backwards for a question. Questions are precisely the turns that run tools first and
then have nothing left to do but answer. Measured: asked to explore this Unity project and say how
the tooling felt, the model made 38 tool calls, wrote its findings, and **the loop threw them away
three times** (`no tool call while working — round discarded, step retried`). The feedback that had
been asked for escaped twenty minutes later only because it eventually went through `finish()`.

So on a turn triage called `answer` or `investigate`, the discard consults
`reportsRatherThanPromises()` first. It asks the two detectors that already know the difference —
`announcedWithoutActing` and `looksLikeDeferral` — with `didWork: false` on purpose: their escape
hatch exists *because* this discard owned the tools-ran case, and here that case is what is being
classified, so the hatch would answer "not a promise" for everything and decide nothing.

| the reply | what happens |
|---|---|
| a promise as its last sentence | not an answer — the no-call note |
| a direction with no concrete anchor | not an answer — the no-call note |
| anything else | it is the answer — shown, not thrown away |

**The promise test here is STRICTER than the nudge's**, and that cost a session to learn.
`announcedWithoutActing` bails out when the last sentence contains a colon, reading it as content
delivered inline ("Here is the config: …"). That is right when the consequence is spending a nudge
and a hole when the consequence is ENDING THE TURN: *"Now let me exercise the remaining tool
categories: `explore`, `entangle`, `rename`, `chore`…"* is a promise whose colon introduces a to-do
list, and the turn ended on it after six tool calls. So `announcesNextAction` drops the colon hatch
and keeps only the one that means something — a concrete anchor BEFORE the promise, which is what
separates "I found the leak at Dispose.cs:31, I'll write it up next" from a reply whose every
concrete thing sits inside the promise.

"Before the promise" means OUTSIDE every promise (`announced.ts#outsidePromises`), not "before the
last sentence" (changed 2026-11-02). The old boundary let a plan through: "Let me now create it
properly: 1. Create `backend/src/tasks/dreamDiary.ts` … Let me first check …:" — the paths sat before
the LAST promise, so the reply read as a delivered report, the turn ended, and each "go on" reproduced
it verbatim (session 3afb5f37). Now promise sentences are dropped and so is the list a promise
ending in ":" introduces; only an anchor in what remains counts.

The promise vocabulary is per-MODEL, not just per-language (2026-11-02): the MoE qwen says "Let me…",
the dense `qwen3.8:27b` says "Now I need: …" / "I need to see …", which read as finished reports and
ended the turn twice. `PROMISE` now covers a first-person present NEED ("I need", "I have/want to
see|check|read…", «мне нужно», «мені треба») — but not "I need YOU to…" (asks the operator) and not
"needed" (a past report). Sentences split on `SENTENCE_SPLIT`, which does not break after "e.g." /
"i.e." / "etc." / "vs." / "cf." — "(e.g. `diary/photo.ts`)." had become the "last sentence" of a promise.
**"A promise" includes NECESSITY, not only the future tense** (`isPromise` in `announced.ts`). The phrase
list was written from *I'll / let me / I'm going to*, and the commonest way a model stops short is
*"I need to check how the guards are registered."* — which matched nothing, so it was accepted as the
finished answer after tool calls had run, and every later nudge skipped it because a tool had run.
`NECESSITY` adds *I/we need to · have to · must · should · about to · want to · let's · we'll* and the
Russian/Ukrainian *нужно / надо / треба + verb*. Its exclusions are each a measured false positive: a
question to the operator (*"Do I need to restart it?"*), a request for input (*"I need to know which
environment…"*), and prose that only uses the words (*"I should note…"*, *"I must say…"*). Typographic
apostrophes are normalised first — *I’ll* is what a model emits as often as *I'll*, and `i'?ll` never
matched it. Pinned by `npm run check:announced`, which asserts the misses and the must-not-fire set.

`turnRequestKind()` is null whenever triage did not run (the kill switch, the session toggle, a
request under `planToggledMinChars`) — and null counts as ANSWERING, not as build: reading it as build
discarded correct answers until the clap fired. So in practice nearly every turn goes through
`reportsRatherThanPromises`, and its promise test is what decides whether prose after tool calls ends
the turn.

**When triage is null, the operator's message decides** (`agent/turn-kind.ts`, logged as `turn_kind`).
`reportsRatherThanPromises` lets a promise through when something concrete precedes it, which is right
for a finding with a closing note and wrong for an edit request: measured on one bug-fix task, five of
six turns ended on "… `Keys.cs` … Let me do all three edits now." and the operator had to type "go on"
each time. So a message with an edit verb that is not a question counts as `build`; a bare continuation
("go on", "continue") inherits the previous turn's kind; anything else stays answering. On a build turn
a bare promise is also answered with the no-call note when NO tool has run yet — the one announced-nudge
per turn used to be the only thing standing there. The
turn that WORKS an approved investigation sets it from the pending record, since triage does not run
on that turn. **Headless is unchanged**: prose is never an exit there, and this only decides whether
the reply is seen on its way back round to `finish()`.

### Three kinds of request, because a question is not work

Plan mode had ONE output shape — a list of files to create or edit — and `validateSteps` enforced it:
*"no step names a file — a plan that writes nothing cannot be executed."* So a QUESTION could not be
planned, only converted into an implementation, and when there was nothing to implement the planner
invented something. Measured twice on real sessions:

- *"Is the game-over icon baked in or set at runtime? Trace from GameOverView.cs, check the guids."*
  → four steps, every one declaring `files:`, one instructing the agent to **"parse the JSON content
  of the prefab"**. A Unity prefab is YAML.
- *"What would you like me to improve in your harness for unity?"* → **three phases**, the middle one
  *"Implement harness improvements and integrate external services"*: create
  `Assets/Scripts/Utils/Logging/HarnessDebugSwitch.cs`, create `Assets/Editor/HarnessLoggerBridge.cs`
  shelling out to `python3 ./auto-qa/src/utils/logger.py`. The word "harness" meant ayin; the planner
  only knows "this project". The logger is real — an unrelated Python folder in the Unity tree — and
  `baseObservability.txt` says *"log through this, not console. If the survey found no facility, the
  plan's first step is to add one."* The model obeyed every instruction it was given.

**The planner was not hallucinating. It was filling the only shape it had.** Note the second-order
effect too: the file rule fires only when NO step names a file, so the way out was never to leave
`files` empty — it was to put the files being READ into a field the renderer prints as `files:` and
the executor reads as "files this step creates or edits".

So triage answers one more question, in the call it was already making:

| `kind` | what it means | what plan mode does |
|---|---|---|
| `build` | the repository ends up different | exactly what it always did |
| `investigate` | a question about this codebase, answered by reading it | an **investigation plan** — `investigationPlan.txt` |
| `answer` | a question reading the codebase cannot settle — an opinion, the tools, a design argument | **no plan at all** |

`kind` is decided on what was ASKED FOR, never on the size of the work implied: *"where does the score
come from"* is investigate even if answering takes an hour. An unparseable triage reply reads as
`build`, which is the answer that never refuses to plan real work. `/planthis` still wins over a
veto — an explicit ask gets a plan, as an investigation, because a proxy must not overrule the person
who can simply say so.

**What changes for an investigation.** One prompt, one graph — the parser, the salvage, the dependency
inference, the repair cycle, verification and progress are all shape-agnostic, so only what is ASKED
FOR differs:

- `validateSteps(steps, required, 'investigate')` drops both file rules — an investigation owes no
  file, so neither "name a file you write" nor "produce every required deliverable" applies.
- It gains the rule it actually needs: **the last step must conclude.** An investigation's real
  failure mode is reading everything and deciding nothing, and that is checkable.
- `requiredPatterns` is empty at both levels, so no phase is created to own a deliverable.
- `renderPlan` relabels: `read:` / `look for:` / `settles it when:`, under a heading that says the plan
  writes nothing.
- The scaffold does not run. Answering a question about a repository does not entitle us to write a
  README into it — guarded at both call sites, including the one behind approval.
- `investigationContext.txt` replaces `planContext.txt`, whose closing line is *"implement the
  logging/debug step too; it is part of the deliverable"* — handed to an agent answering a question,
  that is an instruction to start editing. The replacement says write nothing, and that the ANSWER is
  the deliverable.

Verified live against the same local 27B that produced the garbage plan: the harness question
classifies `answer`, the GameOverLayer question `investigate`, and *"add [MSR] Debug.Log
instrumentation around the MissionScoreIcon flow"* `build`.

### The plan is shown and agreed to before anything acts on it (`plan/approval.ts`)

Plan mode wrote a plan and handed it to the agent in the same turn. The one artifact whose entire value
is that it is cheap to correct before execution was never offered for correction: `actionablePlan.txt`
asks for "ordered steps a coding agent executes without asking a question", `gaps` was rendered and
blocked nothing, and by the time the operator read any of it the subagents were running. Every shipping
plan mode is the same shape for the same reason — plan, show, approve, then act.

So `runPlan` ends by writing `.ayin/plans/pending.json` and returning `kind: 'awaiting'`, and
`runAgentTurn` **returns**. There is no modal and no second input loop: the turn is over, and the next
message is the answer.

| The next message | What happens |
|---|---|
| `go`, `yes`, `ok`, `approve`, `run it`, `proceed`, … (exact, whole-input) | the plan runs |
| `no`, `cancel`, `stop`, `never mind`, … (exact, whole-input) | dropped; the document stays on disk |
| a sentence (12+ chars) | a **revision** — re-planned with those words as the requirement (`planRevision.txt`) |
| anything shorter that matched neither | **asked back**, and the plan STAYS pending |

Revision is the default for a SENTENCE because it is the safe wrong answer there: a request typed at
the wrong moment becomes a new plan to look at, never work nobody approved. The two lists are exact
and short — this repo retired a natural-language regex on plan mode once already, and a fuzzy match
here misfires into minutes of execution. `go and also rename the module` is a revision, not a yes.

**Below twelve characters it is neither.** Measured on the first real session this shipped into: the
operator answered in three characters, "anything else is a revision" took it as one, the pending plan
was dropped and 117 seconds of planning were spent again. Nobody revises a fourteen-step plan in
three characters — they say yes in a word the list does not happen to contain. So a short
unrecognised reply is asked back, the plan stays pending, and the wrong guess costs one line.

**A revision does not set `forced`**, and that was the second half of the same bug. `forced` means
`/planthis` — the operator explicitly demanded a plan — and it makes triage's verdict unable to veto.
Setting it on a revision synthesised a demand nobody made: on that session the re-planned request
came back from triage as `answer`, the verdict that means *do not plan this at all*, and the forced
flag overrode it and planned it anyway.

**Headless approves itself.** `-p` has nobody to ask, and a gate that blocks where there is no operator
hangs a cron job — the same argument that turned plan mode on by default in headless. `planApproval: 0`
restores the old behaviour in the TUI.

**It survives the power cut.** The pending record is written before the question is asked, so a machine
that dies between the plan and the answer comes back with the plan still offered. What cannot be
serialized is recomputed on approval: `detectProject` + `planExecutorFor` are a regex and a directory
read. The exploration findings and the API research are **not** carried across — a re-draft after a
restored approval is grounded in the project but not in the original exploration.

#### Planning is read-only, so the scaffold moved (`ScaffoldOpts.dryRun`)

A gate that has already created files and made a commit has answered "shall I run this?" on the
operator's behalf. `PlanExecutor.scaffold(ctx, opts?)` now takes `{ dryRun: true }`: it returns exactly
the paths a real call would create, writes nothing, and — the half that is easy to forget — spawns
nothing, so `plan/node`'s `npm install` and `plan/flutter`'s `flutter create` do not run either.
`applyPlanScaffold` does it for real once there is a yes.

Two things read the scaffold's output and had to keep reading the same list:

- `checkDeliverables(root, deliverables, pending)` counts the previewed paths as present. Asking the
  bare disk at plan time would report every scaffolded deliverable missing and put "initialise the
  project structure" back at the front of a project that was about to build — the measured bug, arriving
  from the other side.
- `greenfield/survey.txt`'s `SCAFFOLD_STATE` no longer asks whether the files are there. It names the
  branch's whole file set and says ayin writes it before the first round, so the honest answer to "what
  will be on disk when you start" is stated once and does not depend on when the survey is taken.

#### The proof each step carries is RUN (`plan/verify.ts`, `plan/progress.ts`)

Every step has always had a `verify` field — "the command to run or the file to read that proves this
step worked" — validated for being at least twelve characters and then executed by nothing. The plan's
strongest asset, a per-step success oracle written while the context was fresh, was decoration; the only
check that ran was QA's deliverable existence test, at the end of the turn, three steps after a wrong one.

`PlanStep.verifyCmd` carries the same proof as one shell command that exits 0 when the step landed.
Separate from `verify` rather than replacing it, because many steps' proof is genuinely "open this file
and read the constant"; empty is a valid answer and a step without one is still a valid step.

**A verification is an observation.** These commands are model-written and run without anyone being
asked, which is different from the `bash` tool the model calls deliberately — so `verifyCommandRefusal`
rejects deletion, `mv`, installs, `sudo`, git that writes, `curl | sh` and redirects into a file. It runs
at draft time inside `validateSteps`, where a refusal costs one repair pass, and again at execution time,
where a plan drafted by an older build or edited on disk arrives anyway.

**Where it runs.** ayin's phases are worked by the MODEL calling `subagent`, so there is no harness loop
around them — the return of that call is the only phase boundary there is. `notePhaseWorked` runs that
phase's checks and appends the result to the tool result, because that string is what the arbiter reads
before deciding what to do next. `finishPlanProgress`, after the round loop, checks anything still
unchecked: `planContext.txt` tells an agent without `subagent` to work the phases itself, and that path
would otherwise reach the end with every check unrun.

**The plan stops being a static document.** `planProgressBlock()` puts what was measured — phase state,
checks passed, failed, unverified — into the turn's volatile block beside the plan, and it is empty
until something has happened, so a turn that has not started a phase pays nothing for it.

#### A phase is done when its confirm commands passed (`plan/confirm.ts`)

Measured on a build-from-spec task: phase 1 handed to a subagent, then the parent called `finish()` with a
handoff saying analyze was clean, the tests passed and the APK built. None of those commands had run;
phases 2–5 had never been dispatched. Separately, all 19 of phase 1's `verifyCmd`s were written as
`cd app && …` / `test -f app/lib/…` while running inside `app/` — every one failed on the path.

- **The planner owes `confirm`** — the build and test commands that prove the phase. `validateConfirm`
  refuses a build plan that has neither commands nor a reason (`cannotRun`), a refused command, a `cd`
  into a directory that neither exists nor holds a file the plan creates, and a path prefixed with the
  project's own directory name — on `confirm` and on every step's `verifyCmd`. `confirmSpecFor` joins the
  steps' checks and `confirm` into ONE list, written beside the phase file as `<phase>.confirm.json`.
- **Looking for words proves nothing** (`plan/checks.ts`). Measured on a feature planned in four phases:
  30 of its 38 checks were `grep -q 'class X' file` or `test -f file`. The plan named the class, the
  worker wrote it, the check found it; every phase passed and no user could open the result. Two patterns
  were escaped so that they could never match, and the worker added comments and commits to satisfy them.
  `provingPart` drops such parts by program. A command that runs anything is left as written; of a
  text-only one what stays is what it observes: an absence (`! grep …`) or the state of git.
- **Where nothing can be compiled or run, the plan says why** in `cannotRun`. The phase is then held by
  its code review alone, which is told to read for compile errors (`reviewUnrun.txt`), and the parent is
  told to report it as not run.
- **A check can be wrong.** The plan is written before the code. `finish(wrong_check=…)` disputes the
  command that just failed: it still runs, no longer holds the phase, and the code review gets it with its
  output and the reason (`reviewDisputed.txt`). A rejection clears every dispute.
- **The subagent cannot finish until they pass.** It is started with `AYIN_PHASE_FILE`; at its `finish()`
  ayin runs the commands (`planConfirmTimeoutMs`, 15 min each, stop at the first failure), writes
  `<phase>.result.json`, and holds the finish with the failing output (`confirmFailed.txt`) every time
  one fails. They run LAST among the doors, so a door that sent the agent back to edit cannot leave a
  stale pass on record. **`finish(stuck=…)` is the way out**: honoured at once, skipping every other door,
  recorded as `stuck` with the reason and the last runs.
- **The parent counts a phase done only when that result says `passed`** and is newer than the dispatch.
  `notePhaseWorked` reports a stuck or failed phase, and re-drafts the next one after a pass (below).
  The steps' checks used to run here, after the worker had left: measured, a phase whose commands and
  review had passed was sent back over a check only the parent could see. `finish.ts` holds the parent's `finish()` while `unconfirmedPhases()` is non-empty
  (`planHold.txt`, naming each phase's state) EVERY time — measured: a hold that gave way on the second
  `finish()` let a replanned parent end with all six phases undispatched. The ways out are a confirmed
  plan, the round budget, or the parent's own `finish(stuck=…)`, which ends the turn as stuck (`plan_stuck`). A phase with no spec (an
  investigation, an older plan) is done once worked.

#### A gateway cooling pause is a schedule, not an error (`connection.ts`)

A gateway may pause its queue while its machine is too hot and answer `/api/generate` with `503
{code: "gpu_cooling", retryAfterS, error}`. The pause lifts at a temperature, not a time, so `llmChat`
waits `retryAfterS`, says so (with the gateway's `error` text) as a system message, and asks again — not
counted as a retry attempt, abortable like any call, bounded by total time: after `COOLING_MAX_MIN` (60)
minutes of cooling in one call it fails loud. A `gpu_cooling` without a usable `retryAfterS` fails loud.
Any other 503 keeps the ordinary retry.

#### A provider outage costs a wait, not the turn (`llm/transient.ts`)

Measured: a phase subagent 37 rounds in got `openrouter 502`; the SDK's two retries landed in the same
outage and the round loop ended the turn on the error, losing the phase. The OpenAI-compatible provider
now throws `LlmCallError` marked `transient` for 408, 429, 5xx and a connection that never answered (not
a user abort), and `turn.ts` wraps the round's model call in `withTransientRetry`: the SAME round asks
again after 30 s, 1, 2 and 4 min, narrating each wait, then fails loud. 401, 402 and a bad request
still fail at once, and so does OpenAI's 429 for an empty account (`isOutOfCredit`): waiting refills
nothing. A headless run whose model call failed for good exits 1 and prints `ayin: model error — …`; the
`subagent` tool gives the parent that reason and says not to send the task again. Before, the parent saw
only "0 tool calls" and dispatched the same phase three times.

#### Then a code review, for logic the commands cannot see (`plan/review.ts`)

The confirm commands run the agent's own tests, which share its misreadings of the request. Measured: a
run whose phases built and tested clean still had `Board.spawn` on a full board returning where the
request said it throws. So after the commands pass, the worker's `finish()` starts a **read-only review
subagent** (`AYIN_READONLY=1`; `AYIN_PHASE_FILE` cleared so it is not taken for a worker) with the
request (carried in the confirm spec), the phase plan and the files changed since the worker started
(by mtime — a project need not be a repository). It reports logic defects only, as file:line against
the request, and ends its `finish()` summary with `VERDICT: APPROVE|REJECT`. A review without a verdict is
run once more (measured: a free model dropped the line one review in two, with correct findings); a
second miss is a rejection. Read-only mode allows `finish`, `list_dir`, `find_references` and
`expand_method` beside the read whitelist — the first reviewer was refused `finish` and ended lost. A rejection holds the finish
with the findings (`reviewRejected.txt`); after `planReviewMax` (3) the phase ends **`rejected`** — not
done, findings in the result — and the parent decides. A read-only agent skips the action hold and the
no-edit account: both demand a change it may not make.

#### And one review of the whole feature (`reviewWhole`)

A phase review is told to leave alone what belongs to another phase, so what falls between phases was
nobody's to report. Measured: 16 phase reviews over one feature, several rounds of them about reopening its
popup, and none said that the popup could not be opened at all, because the registration every sibling
feature has was missing. So when every phase is confirmed, the PARENT's `finish()` starts one more read-only
reviewer (`wholeReview.txt`) with the request, the plans, everything changed since work began and the
parent's own summary. It checks in order: can each thing be reached from code that already runs; does it
have every registration its closest sibling has; is anything invented or mocked shown to real users; does
the report claim what the code contradicts. A rejection holds the finish with the findings
(`wholeRejected.txt`); after `planWholeReviewMax` (2) the turn ends with them printed under the answer as
"Still open". Not for an investigation. A reviewer never plans, whatever `AYIN_PLAN` says.
`check:planflow` drives all of this through the real loop with a scripted model.

#### While a phase is open, the parent does not edit (`agent/admit.ts` `planEditRefusal`)

The parent's `write_file` and `str_replace` are refused while any phase is unconfirmed
(`unconfirmedPhases()`), and the refusal (`planEditRefused.txt`) names the next open phase and its plan
file to dispatch. Reading, `bash` and `subagent` stay — the parent still reads, runs `flutter analyze`,
and decides what to tell the worker. Not applied in a subagent, nor when `subagent` is switched off
(then `planContext.txt` tells the parent to work the phases itself). `planContext.txt` states the rule
too, but the prompt alone did not hold: on a five-phase Flutter run the parent wrote and patched
`lib/main.dart` itself through the UI phase, spent its window on compile errors no phase worker or
review ever saw, and was declared lost. The edits belong to the worker, whose context is spent on
that phase alone.

Every text that tells the parent what to do about a phase that is not done goes through one helper,
`redoPhase` (`plan/progress.ts`), under the gate's own condition: while the gate would refuse, it says
dispatch the phase again (`phaseRedispatch.txt`, naming the plan file); otherwise, with no `subagent`
or a phase without confirm commands (done once worked), it says fix it (`phaseFixYourself.txt`). That
covers the failed-confirm result, the failed-verification result and the live progress block. Before
this, all three said "fix it" to a parent whose edits were refused: on a build-from-spec Flutter run,
phase 2's worker ran out of turns with 5 compile errors, the parent tried `str_replace` three times,
was refused three times, was declared lost, restarted twice and ended with the errors still on disk.
`check:plan` holds both cases.

#### A finished phase re-drafts the next one (`redraftNext`)

Every phase was drafted before any of them ran, and only a FAILED one changed what came after. Measured:
phase 1 was research, and wrote down every part such a feature needs in that project; phase 2, drafted
before that, missed three of them, and its worker built what the draft named. Now a phase that passed re-drafts the
NEXT one from its report and the documents it wrote (`phaseLearned.txt`), together with that phase's first
draft (`phaseDraft.txt`), which holds the exploration done for it. The file is rewritten in place — the
subagent reads the file, so the same path hands over the new version. One model call per phase, at most
`planPhaseRedrafts` (6); 0 turns it off. This replaces the re-plan of all later phases at a failure: the
next phase starts only after a pass, and that is when everything it stands on is known. The **breakdown**
is not re-decided: the operator approved it, and renumbering phases mid-run would orphan the files on disk.

#### Research at the same altitude as the plan (`planPhaseExploreCalls`)

Phases fixed the altitude of the plan and left the altitude of the research where it was: two global
`explore` calls, run once before the breakdown existed, against a question built from the whole request
— so every sub-plan was drafted from the same undifferentiated findings, and no phase got the part of
the codebase it was actually going to touch. `buildPhasedPlan` now takes an explorer and spends one call
per phase from a budget shared across the breakdown (3), in phase order: each call is a full agentic
loop, and if there is only enough for three, the early phases are the ones later ones are built on.
Skipped entirely on greenfield, for the same reason the global pair is.

### Plan mode is OFF by default, like QA

It was ON for a while, and the reason was real: headless (`-p`) has no TUI and therefore no way to type
`/plan`, so every scripted run — a harness, a cron job, an operator demonstrating the agent — silently
got **no plan, no phases, and no `executor.scaffold()`**. Measured on one greenfield request, the same
words both ways: without the toggle the agent improvised a project and never entered plan mode at all;
with it, the request produced a deterministic scaffold, a grounded plan and three validated phases.

It bought that reach at the price of every interactive turn. With the toggle on, the size door drops
from `planMinChars` (2000) to **`planToggledMinChars` (60)** — so practically any real sentence opens
the most expensive gate in the system. Measured: *"perform investigation and pin the root cause with
evidence"*, 95 characters, went through the floor, came back from triage as `investigate`, and spent
**201 seconds** writing a five-phase 24-step plan — running `explore` four times over the same four
terms for the same eight findings — before stopping at the approval gate with nothing investigated.
The operator asked for an investigation and got a document about one.

So `sessionEnabled` starts **false**. Nothing became unreachable: **`AYIN_PLAN=1`** is the explicit
force and a harness that sets it plans exactly as before — the env var now creates the behaviour rather
than agreeing with it — `/plan` toggles a session, and `/planthis <text>` still forces one turn
regardless. `AYIN_PLAN=0` remains the hard kill switch that beats `/planthis` too.

**QA stays opt-in** (`/qa`, `AYIN_QA=1`). The asymmetry is deliberate: planning costs one cheap triage
call on a request that might not need it, while QA costs a whole pass over finished work.

**The skeptic pass is opt-in too** (`/skeptic`, `AYIN_SKEPTIC=1`) and is a SEPARATE toggle, not a mode
of `/qa` — see "The skeptic pass" below. They ask different questions, and folding the cheap
non-blocking pre-mortem into the gate that can send work back for repair would have made the small
thing depend on the expensive one.

**A subagent may PLAN; it may not DELEGATE.** The parent used to spawn children with `AYIN_PLAN=0`,
which enforced the wrong limit — the recursion rule is about the `subagent` tool, and it is already
enforced where it belongs (`subagentsAllowed()` is false at depth ≥ 1, so the tool is never registered
for a child). Hard-disabling planning as well took away a child's ability to decompose its own stage,
while the parent, which is not doing the work, kept it. Now the only case that suppresses a child's
planning is the one where it is redundant: **a child handed a `plan` file already has one**, and
re-planning would spend the whole gate rediscovering the phase it was just given.

`AYIN_QA=1` exists for the same headless reason `AYIN_PLAN=1` did. Presenter has no such switch on purpose: it is a TUI-only feature
(`doPresenter = … && !HEADLESS`), and the artifact regeneration it performs is already done by the QA
executor's `prepare()`.

**`--full` turns on all three, and that is now asserted rather than described.** It composes
`--debug` + the QA toggle + `--dangerously-skip-permissions`, over a plan mode that is already on by
default. **The presenter is not one of them** — it is TUI-only by construction and `/present` is the
only way in, and the gate asserts it stays OFF under the flag. One of the three is TUI-only: the
boot-time debug bundle, fired from the TUI's session-init path — measured, `ayin --full -p` leaves the
bundle count unchanged, and `ayin debug` is the way to one from a script. So headless `--full` is the
QA toggle plus the skipped permission gate. `check-gates.mjs` spawns a fresh process with `--full` in
its argv and reads the getters back — the toggles initialise at module load, so a live process is the
only honest way to test the composite. `git push` / `pull` / `checkout` still refuse under it.

**The explicit door used to be a natural-language regex** (`plan it`, `make a plan`, `deep investigate`,
`deep dive`, …), anchored to verb phrases so it wouldn't fire on ordinary uses of a common word ("what's
the plan?", "the plan was to ship Friday"). Retired by operator decision: plan mode is the single most
expensive gate in the system, and a fuzzy phrase match on it is exactly the kind of thing that misfires
in ways nobody can predict from outside one specific conversation. It was replaced first by a bare
`/plan <text>` marker, then split again into the current toggle (`/plan`) + one-shot force
(`/planthis <text>`) pair once QA and Presenter needed the identical shape — one unambiguous command per
job, greppable, no regression suite needed to keep tracking how people phrase things in English.

**The plan, in order** — each step feeds the next:

1. **Survey** (`plan/survey.ts`, no LLM) — what this project is, what it can already serve, and how
   anything here can be *observed*. Bounded shell reads with vendor/build dirs excluded.
2. **Third-party API research — MANDATORY, not the model's choice** (`researchApis`). The triage call
   also returns `apis[]` (services, not libraries: "Stripe", not `stripe-node`), and every one of them
   is looked up on the web *before the plan is written*, `planApiSearches` (default 3) searches total.
   A third-party API is the one thing a model must never answer from memory: auth schemes get replaced,
   fields renamed, endpoints deprecated, versions sunset — all after training — and code written from
   recall looks entirely reasonable while failing against the live service. That is the most expensive
   kind of wrong, because it survives review and a read-through and breaks in production against a
   vendor you don't control. When a lookup fails, the plan says the details are **UNVERIFIED** and makes
   reading the vendor's current docs step one; it never fills the gap from recall.
3. **Explore** — `planExploreCalls` (default 2) fixed questions through the `explore` tool: what
   already exists around this subject, and which files would have to change. Questions are fixed
   rather than model-chosen because each call is its own agentic loop, i.e. real GPU time.
4. **Document** (`planDocument`) — written to `ayin-plan-<timestamp>.md` in the cwd (`AYIN_PLAN_DIR`
   overrides) with fixed sections: reasoning · context · **dependencies** · **third-party API research**
   (cited, omitted only when no API is involved) · **gaps** · files-to-change table · steps · **log coverage and
   debugging** · risks.
5. The plan is pre-prompted into the turn as a `<plan>` block, the same mechanism as auto-research and
   auto-diagram, with instructions not to re-plan or re-explore what it already establishes.

**An empty directory takes a different route through the same steps.** Detection reads the request when
the tree is silent, so *"set up a Python CLI"* in an empty folder is a greenfield `python` project and
`plan/greenfield` is the executor (see "An EMPTY directory is its own plan executor"): the survey says
what is being created rather than what a Node/web project is missing, the grounding is that type's
folder layout, the required deliverables are its manifest and entry point, and `scaffold()` runs
`git init` before the plan is written. Step 3 is **skipped entirely** — two `explore` loops over an
empty directory are two agentic loops that can only report "nothing found", and skipping them is most
of why a "create a new project" plan no longer takes minutes.

Two sections earn their place. **Dependencies** must state, for a new webview specifically, what serves
it, what builds it, *what interface it binds* and how it is reached from another machine — the survey
supplies those gaps, so "add a settings page" in a project with no HTTP server and no bundler is
identified as three tasks before anyone writes HTML. **Log coverage and debugging** names the project's
existing logger, env switch and introspection route by name, because a plan that ends at "implement the
feature" hands over a black box; if the survey found no facility, adding one becomes step 1.

The document is on disk **before** implementation starts, so a machine that dies mid-feature leaves the
thinking behind rather than only half the work.

## Postmortems (`postmortem.ts`) — a run that dies says where it got to

A headless run that is killed leaves nothing: an exit code and a scrollback that stops mid-sentence.
That matters more now that ayin spawns ayin — a parent cancelling a subagent kills a process nobody was
watching, and everything it had learned dies with it. `--postmortem` (or `AYIN_POSTMORTEM=1`) makes it
write down where it got to; a subagent **inherits** the flag from its parent.

**"Unexpected" is defined by its complement.** A clean run calls `markCleanExit()` on the way out, and
anything reaching an exit without having done so is unexpected — a signal, an uncaught throw, a bare
`process.exit`. The inversion is deliberate: a list of "bad" exits is a list you have to keep complete,
and the one you forget is the one that loses the work. `markCleanExit()` lives where `runHeadless`
*actually* exits, not in its caller — put in the caller it never ran, and every clean run wrote a note.

The section that earns the feature is **what was running**, read from `runs.ts`:

```
- **bash**(command=sleep 120) — 20s in, last said: sleep 120
```

No log reconstructs that. Plus why it died, the goal, the plan file, and the last 40 session events.

**Two copies**: `./ayin-postmortem-<stamp>-<pid>.md` and `~/.ayin-cli/postmortems/` (with an
`index.jsonl`). A note only in the cache is a note nobody finds; a note only in the work tree dies with
the tree. Every write is synchronous — this runs inside signal handlers, where a promise never settles.

## `ayin_help` answers a question, not only a topic name

**A tool name is a topic too.** `topic=scaffold` used to answer "No help topic", because topics were only
commands, flags and keys — and a model that asks about a tool by name and hears "no such thing" falls
back to recall. An unknown topic that names a model-callable tool now returns that tool's description
and parameters.

`topic` required already knowing the name of the thing — exactly what someone asking *"can you talk to
Jira?"* does not have. `question` scores every command, flag, key **and tool** against the words asked.
Tools are half the answer (nothing in `HELP` mentions `web_search`) and the operator's slash commands
are the other half, which the model cannot see at all.

**It answers "no" out loud.** A search that matches nothing returns `NOTHING IN AYIN MATCHES "…"` and
tells the model to say so rather than invent a command. That is the most useful answer this tool has.

No model call: it is term overlap over ~90 short entries, and the agent that called it is already the
one composing the answer.

**Two traps, both paid for.** The def may not `import … from '../../tools.js'` at module scope — that is
a cycle through discovery, so the import is lazy, inside `execute`. And one dropped `*/` swallowed the
whole `export const tool` into a doc comment: discovery reported **no failure** (the module imported
cleanly, it simply had nothing on it), the tool silently ceased to exist, and the model answered *"I
cannot call ayin_help as it is not a tool available to me"*. `check:gates` now asserts that **every
shipped def actually registers**.

## Runs (`runs.ts`) — management instead of timeouts

A tool that prints nothing is indistinguishable from a tool that has hung, and ayin's only answer to
that used to be a clock. There were four of them: `BACKGROUND_TIMEOUT` at 20 seconds,
`EXEC_TIMEOUT_MS` at two minutes, `subagentTimeoutMs` at fifteen, `pollMaxPerTurn` at six. **A timeout
is a guess about how long work should take, made by something that cannot see the work**, and every one
of those guesses was wrong here in a measured way — the subagent one cost a whole turn its result:
backgrounded at 20s, polled six times, `blocked (poll cap 6)`, turn over, report never read, while the
child had finished the job correctly.

The alternative is not a longer clock. It is knowing what is running. `runs.ts` is the **one door**
every tool call goes through:

| | |
|---|---|
| `currentRuns()` | what is running, for how long, and the last thing it said |
| `cancelRun(id)` | stop **one** call and let the turn continue |
| `cancelAllRuns()` | the operator pressed stop |
| `onRunsChanged(cb)` | a subscription the status line paints from, ticked once a second |

**A tool that narrates cannot look hung.** The contract widened to `execute(params, ctx?)` where
`ctx = { signal, onStatus }` — optional, so every existing tool compiles unchanged. Each `onStatus`
note is stamped with the seconds since the *previous* note, so two tools' timings are comparable and
the slow step of a long run is visible. The ticker re-publishes every live run once a second whether or
not it has spoken, turning "nothing is happening" into `bash 23s — npm run build`.

**Cancelled is not failed, and the signal decides.** A killed child usually returns its partial output
through the normal path rather than throwing, so a cancelled command comes back looking exactly like a
successful one — a green tick over a truncated result handed to the model as the answer. `aborted` is
consulted after the call returns, whatever the call chose to do. Taken from Maradel's
`tasks/service.ts`, which had it first and records that it was verified live before the fix.

**Per-call cancellation** is the half ayin never had. `interruptAgent()` now cancels *every* live run
rather than the one `activeToolCancel` happened to point at — with several runs live, which is exactly
what `--allow-parallel-subagents` produces, stopping the turn used to stop one and orphan the rest.

### What was removed

- **The backgrounding RACE is gone.** No clock ever detaches a run. Every tool call is awaited unless
  the *operator* presses `Ctrl+B`, and nothing is ever turned into a task the model has to poll — see
  [the background lane](#the-background-lane-ctrlb-backgroundts) below, which is the same decision
  moved from a timer to a person.
- **`execAsync` has no default timeout** — `timeoutMs` is honoured when a caller passes one explicitly,
  and `AYIN_EXEC_TIMEOUT_MS` is an operator backstop that is off unless set. The `bash` TOOL does pass
  one: `timeout_seconds` when the model sets it (max 900), else `BASH_DEFAULT_TIMEOUT_S` (300) — an
  unbounded call let a runaway loop take a whole 30-minute benchmark attempt, and a kill returns as a
  result marked PARTIAL, which the model can act on, where a hang cannot be. `bash` passes the run's
  signal, so a cancelled call kills its child rather than leaving it running with nobody waiting.
- **A command is done when its shell exits, not when its pipes close.** `server &` hands the tool's
  stdout/stderr to a process that never exits, so waiting for `close` (EOF) hung the run forever with
  the shell long gone. On `exit`, `execAsync` waits `EXEC_ORPHAN_GRACE_MS` (2 s) for buffered output,
  then answers with what it has plus a note naming the process group that still holds the pipes. The
  background process is left running (it was usually the point) and its pipes are unref'd, not
  destroyed — a closed read end would turn its next write into EPIPE.
- **The subagent kill-timer is gone.** A stage of the work takes as long as it takes; the signal stops
  it.

Verified live: `sleep 45 && echo awake` ran to completion in one call — `run_done … ok:true,
cancelled:false, ms:45031` — where before it would have been backgrounded at 20 seconds.

`tools/` still imports nothing outside `tools/`, so `RunContext` is declared in `tools/base.ts` and
`runs.ts` imports it; the contract belongs to the contract's file. `check:gates` learned that a
**type-only** import creates no runtime edge, so it no longer demands `ensureToolRuntime()` for one.

## The background lane (`Ctrl+B`, `background.ts`)

`Ctrl+B` moves every run currently holding the turn into the background. The runs keep going exactly
as they were, the turn continues without them, and the operator gets their prompt back. Nothing is
cancelled. `Ctrl+O` remains the tool-output browser, which is also where a finished background run
leaves its result.

**This is not the backgrounding that was removed above, and the difference is the whole design.** The
old one was a *clock* detaching work and handing the model a task id to poll; the poll cap then ended a
turn while a correct report sat unread. Here the operator decides, and the result is **pushed** — there
is nothing to poll, and the notice handed to the model says so in as many words and forbids re-running
the work. `check:background` asserts that the word never comes back.

### Backgrounding on one GPU is a UI trick — the lane is a PROVIDER

A self-hosted model is one **queue**, not a lock: two callers do not run in parallel, they take turns.
So detaching a task returns the prompt and not the card. The moment the operator types, their round is
behind the background task's next generation, and every round after it — the wait was moved, not
removed.

A lane is therefore a *provider*, not a thread. `/set-background-model` points backgrounded runs at an
endpoint with its own capacity, and only then is the foreground genuinely free.

**Unset is a working state.** With no lane configured `Ctrl+B` still detaches and says the run stayed
on this model. A key pressed to unblock yourself must never be what starts a bill, so the lane is never
inferred. `direct` and `resource` are refused as lane providers: both are the endpoint the foreground
already uses, so a lane on either would queue behind the very turn it exists to unblock.

### Mid-flight, and what that can reach

A lane is an `AsyncLocalStorage` box holding a **mutable** flag, entered when a run starts. Flipping it
redirects the *next* model call made inside that run, so an in-process tool already ten seconds into
its work — explore, a plan phase, QA, a connector — changes lane without being restarted.

A `subagent` is a child **process**: its provider was fixed by the environment it was spawned with, so
backgrounding one detaches it but cannot move the calls it has left. Arm the lane before it spawns and
the child is born in it (`backgroundEnv()` is applied last in the child's env, so a deliberate
background run beats the standing `/set-subagent-model` preference). The detach notice says which of
the two actually happened rather than implying the stronger one.

### The lane brings its own three globals

`manager.ts` caches one model id, one dialect and one tool mode — all true of the *foreground* endpoint
and wrong for a lane pointing elsewhere. `llmChatInner` therefore reads `effToolMode` / `effDialect` /
`effModelId`, which are the lane's when there is one and the module's otherwise. Without this a
background reply from a native-tool API would be parsed with whatever dialect the local card happens to
be running — the same class of bug as the `declared` / `offersTools` split.

The refresh probe is also skipped in a lane: it asks the foreground endpoint what is resident there, an
answer a background call does not use, and waiting on a busy local endpoint is the opposite of getting
out of the way.

### Delivery

`adoptBackgroundRun` owns a detached run. When it settles the output is saved as an **artifact** (so
`Ctrl+O` reads it) and enqueued as a message (so the model reads it). A run the operator *cancelled*
announces nothing — they stopped it, they know.

Mid-turn the message drains on the next round. If the turn has already ended it waits for the next one:
ayin does **not** start a turn by itself, because a background result arriving while the operator is
away must not begin spending on its own.

| | |
|---|---|
| `Ctrl+B` | detach every live run · works while the agent has the terminal |
| `/set-background-model` | dialog: provider, then tier · `openai`/`ollama`, or `off` |
| `backgroundRuns()` | detached runs still going |

## The arbitration tier (`--arbiter`) — what each level is allowed to hold

Measured on the first full five-phase build that worked end to end: the arbitrator delegated all five
phases correctly, and the children then made **103 tool calls of which zero were `explore`**. They
groped file by file — because `read_file` and `grep` were right there, and composing an exact
`str_replace` anchor is what an agent does when it has one.

The primitives are not wrong. Holding them at the ARBITRATION level is, because an agent carrying
twenty files' exact bytes has no room left to arbitrate. So `--arbiter` splits the tool surface by
level:

| level | withheld | given |
|---|---|---|
| arbitrator (depth 0, `--arbiter`) | `bash` `grep` `find_files` `list_dir` `write_file` | `read_file` `explore` **`perform_edit`** **`find_relevant_files`** `subagent` |
| subagent (depth ≥ 1) | `find_relevant_files` `subagent` | everything else — this is where the work happens |

A subagent is denied the arbitration tools for the same reason it is denied `subagent`: a child that
could delegate would delegate rather than work. One predicate, `toolWithheld(name)`, decides both, and
`loadTools` filters on it — **withheld, never registered-and-refusing**, because a tool the model can
see and cannot use costs a round to discover that.

**Off by default.** Ayin is not only a builder: *"read src/log.ts and tell me what it does"* is an
ordinary turn, and an arbiter that must spawn a child to run one shell command has made the common case
worse to improve the rare one.

### Three bugs found by driving the tools at a real project

Reading a model's report finds the frictions it noticed. Driving the tools at the repository finds
the ones it could only guess at, and all three of these were reproducible in one command each.

**`prefab_edit` refused every path on a variant, with an empty list.** A prefab variant can be a
single `!u!1001 PrefabInstance` document: it declares no GameObjects of its own, and every node the
tree shows belongs to the prefab it instances. `objectPaths` therefore returned nothing, and the
refusal ended `Known paths include:` with nothing after it — a dead end from which no next move
follows. Measured on `ToastTournamentCancelled.prefab` (one document, class 1001): three paths tried,
four calls burned, zero writes, and the report could only guess at the cause. It now names the cause,
the guid of the prefab it instances, and the override count — and that count is read from
`m_Modification.m_Modifications`, because read at the top level it is always absent and the first
version of this message confidently said "0 override(s)" about a file carrying 23.

**`find_files` searched `Library/`.** It pruned `node_modules` and `.git` and nothing else, which on
a Unity project means the answer is `Library/PackageCache`. Measured: `*.prefab` from the repo root
returned fifteen results, every one a vendored package sample, zero project prefabs — on a project
with hundreds. It now prunes what `grep`, `explore` and `find_references` already prune. The prune is
on the WALK, not the root, so an explicit path into `Library/` still works.

**`animator_inspect` returned names with the quotes still in them.** Unity writes `m_Name: Base Layer`
unquoted most of the time and `m_Name: "Base Layer"` when the value needs quoting, and the reader kept
the quote characters inside the value. The same concept came back as `Base Layer` from one file and
`"Base Layer"` from another, so a caller matching on the name matched one and missed the other. Only
NAMES are unquoted — a property value's quotes can be load-bearing, and `prefab_edit` round-trips
them, so this is not pushed down into the YAML layer where it would rewrite data.

### Promising the report is answered, not discarded

The discard is right about narrated intentions and was wrong about one of them. On a turn whose
deliverable is prose, *"let me write the report"* promises the **deliverable**, and a silent discard
rebuilds identical history and gets the identical sentence back.

Measured on the session after `announcesNextAction` shipped: twenty-two tool calls, the work done,
and then rounds 12, 13 and 14 were each a promise to write the report. Every one was correctly
identified as a promise and thrown away. The wording drifted just enough between them —
*"…then write the report"*, *"Let me write the report."*, *"…two final checks, then write the
report"* — that the three-identical-refusals clap never tripped, so nothing ended it. The turn span
until the operator gave up and typed "go on" seventy-five minutes later.

The distinction is checkable. *"Let me check the prefab"* promises a TOOL CALL, and a discard costs
one round and gets the call. *"Let me write the report"* promises TEXT, and a discard can only ever
produce the sentence again. `promisesTheReportItself` requires both a first-person future promise as
the last sentence AND an object that is prose — report, summary, findings, answer, write-up — none of
which names a tool.

It does not accept the reply: a preamble delivers nothing. It answers it, with one pushed message
saying to write it now, in full, with no sentence about being about to. **Pushing is the point** —
the next round is built from different history, which is the only thing that can change a
temperature-zero answer. Bounded at two, after which the ordinary discard resumes with the clap
behind it, because a nudge that can repeat is the loop it replaced.

### A narrated next step is answered too — once per tool call

The paragraph above assumed *"Let me check the prefab"* costs one discard and gets the call. A dense
model falsified it: three narrations in a row (*"Let me check the chatOnce signature…"*, *"Let me
check for an archcheck…"*, *"I need the addPhotoEntry implementation…"*) were discarded against a
byte-identical prompt, the idle clap tripped and the turn ended lost — and when the reply was pushed
back for its last word, the same model made the call at once.

So a working-turn reply with no call that `announcesNextAction` is now pushed with `announcedNudge`
instead of discarded (`narration_nudge` in the log). The bound is progress, not a count: one nudge per
tool call made. A second narration with no tool run since the last nudge falls through to the discard
and the clap, so a model that only narrates still ends as lost. Interactive only: headless asks none
of the prose questions and answers every no-call reply with the one no-call note.

**A stated need yields to a question.** `isPromise` checks `PROMISE` (future tense, "let me"), then
returns false for a question to the operator, then `NEED` ("I need…", "I have to see…", not "I need
you" or "I need to know/ask") and `NECESSITY`. "Do I need to restart the server?" ends the turn as a
question; "I need to see how X is called" is mid-work.

**After an edit, an anchor no longer proves delivery.** *"The dream.ts file looks good. Now I need to
register it in registry.ts — add the import…"* ended a turn: triage had not run, so the turn was not
strict, and `dream.ts` before the promise read as "delivered first". That exemption is for answers to
questions. Once a turn has a successful edit, a reply whose last sentence is a promise
(`endsOnPromise`, no anchor exemption, the report-promise excluded) is not the answer and takes the
narration nudge. *"Let me know…"* is no longer a promise anywhere — it asks the operator.

**A heading with nothing under it is unfinished too** (`endsDangling`). *"Now I'll make all four
fixes. Let me do them in sequence. **Fix 1: `renderRecord` — drop the `###` line (fix 3)**"* ended a
turn: the last line was a bold title, so neither the promise check nor the trailing-colon check saw
it, and the operator had to type "go". A multi-line reply whose last line is only a markdown heading,
or only a bold label that does not end in sentence punctuation, takes the nudge. A bold *sentence*
("**Typecheck passes.**") is a conclusion and passes.

### A widened explore says that it widened

`explore` searches the joined forms first — `ScoreChangeIndicator` — and only when those find
nothing does it re-run the battery on single words: `score`, `change`, `indicator`. That fallback is
why a concept is findable at all, and it was invisible. A test asserting the word "indicator" came
back shaped exactly like a class declaration, so an answer made entirely of coincidences read as
confidently as one made of evidence. Measured: a specific question returned eight hits, every one a
widened match inside test assertions, and the reader spent three further tool calls — grep,
find_references, corpus_search — discovering for itself what explore should have said.

Three changes, no re-ranking of what tests are worth (`spec: 0.9` stays; a test assertion is
routinely the clearest statement of a rule in a repository, which is why it was raised in the first
place):

- `Finding.widened` marks a hit from the single-word pass, and the line carries it:
  `(widened: matched "indicator" alone)`.
- The ranker demotes it by 0.3 — weaker evidence, not worthless, because when the precise pass found
  nothing these are the only leads there are.
- `ExploreResult.widenedSearch` leads the whole answer with it. On the RESULT rather than counted
  from the findings, because counting gets it wrong: `glue()` adds asset references and negative
  results that carry no term, so an answer entirely downstream of widening could still look
  part-precise.

### `diagram` writes to `.ayin/diagrams/`, and says when it guessed

Two side effects, both reported by a model that had just used it. It defaulted its output directory
to `process.cwd()`, so `<slug>.puml` and `<slug>.svg` landed in the repository ROOT among the source,
once per call — on a real Unity project the pair reached the operator's git index. `.ayin/diagrams/`
is where plan mode already puts its working notes, for the same reason and with the same escape
hatches: an explicit `dir`, then `AYIN_PUML_DIR`, then the default.

And a diagram drawn from the subject's NAME alone, with no `context`, came back indistinguishable
from one traced out of the code — a plausible, unverified `Idle → Preparing → Active → Idle` for a
class nobody had opened. The PlantUML validation is syntactic, correctly, so the file now opens with
a comment saying it is not grounded in code. It travels with the file and survives being reopened.

### The edit ledger, and an undo the agent can actually reach (`src/edits/`)

An agent that can write had no way to unwrite. Measured twice in a week: a model made a deliberate
test edit to exercise the write path, reached for `git checkout -- <file>` to put it back, and the
permission guard refused that automatically — correctly, since a blanket checkout discards every
other uncommitted thing in the file. The edit stayed in the operator's tree, and the model's own
report called it *"the single most annoying interaction this session"*. The guard was not the defect.
The only revert on offer was.

**Every write is recorded at the one door.** `agent/dispatch.ts` captures the bytes before the call and
compares them after, for any tool that can mutate — in one place rather than in each tool, because
the tool that forgot would be invisible and a tool added later would not know to. A call that
reported success without changing bytes records nothing.

| field | why |
|---|---|
| `beforeSha` / `blob` | the exact bytes replaced, content-addressed so ten edits reverting to the same text cost one copy |
| `afterSha` | **the fingerprint of what the edit produced** — what an undo checks the file against |
| `seq` | global order, which is the undo queue read backwards |

**The fingerprint is the whole design.** Between an edit and its reversal, anything may have written
the file: a later agent edit, the Unity editor rewriting an asset, the operator's own editor, a
rebase. Restoring blindly destroys all of it silently. So `stateOf` reports `current`, `superseded`
(a later *recorded* edit explains the difference), `undone`, `gone`, or **`changed-outside`** — and
only the last is a reason to stop. `undo_edit` refuses on it, prints both hashes, and leaves the
other change alone; `force=true` is there for after the operator has looked.

**Newest first, one at a time.** Undoing an older edit while a newer one stands would write over the
newer one, so that is refused too, naming what to do instead.

**On disk under `.ayin/edits/`**, append-only JSONL plus content-addressed blobs — a turn that dies
holding this in memory would leave the operator with edits and no record of them (CLAUDE.md §5). An
`undone` flag arrives as a second line for the same seq; the later line wins.

`edit_history` is the visible half, and it answers the other thing that session asked for: *"a diff
since my last tool call view would be far more useful than raw porcelain."* That tree opened with 29
files already dirty — Addressables, ServerData, bundles — and the model's own one-file change was a
needle in it. `git status` cannot tell those apart. This can.

### `perform_edit` was removed

It took a change in words, read the file with its own model call, and wrote back what came out. The
convenience was real and the properties were not: non-deterministic, one paid call per edit, a
truncation guard written after it returned 833 lines of an 8,164-line file and this function wrote
them (7,331 lines of a core module deleted, a plausible diff, QA green), and — until it was removed —
it dropped the trailing newline of every file it touched, because a model's reply does not end with
one and `stripFence` ate it when the reply was fenced. That last one cost a real session: an agent
reverted its own test edit correctly, the file stayed dirty on the missing byte, it reached for
`git checkout --` to clean up and the permission guard refused it.

`str_replace` does the same job deterministically and is what the model reported preferring when both
were offered with no guidance on which to pick. The arbiter, which withheld `str_replace` in favour of
this, gets it back — see `subagents.ts`: the argument was that `str_replace` needs the file's exact
bytes and an arbiter should not hold them, but the arbiter has `read_file`, so the cost is two cheap
calls instead of one model call hidden inside a tool. `write_file` stays withheld there: creating a
file is a stage, and a stage goes to a child.
### `find_relevant_files` — a search agent with a parsed contract

`explore` is deterministic localization and stays that way — it answers *"where is `ScoringId`
mentioned"* in ~400 ms. It is blind to *"which files would I change to add a retry to the uploader"*,
which needs someone to read what it finds and judge. So this delegates to a **subagent** (through the
runtime's `subagent` seam, since `tools/` imports nothing outside `tools/`) with a strict output shape:

```
FILE: <path> | <why this file matters>
```

Parsed here, and **every path verified against the filesystem**. A file the agent invented is dropped
and named as dropped — a confident list of paths that do not exist is worse than no list, because the
caller acts on it and the first failure looks like an unrelated bug three tools later. Prose instead of
the format yields nothing: the caller asked for files.

## Subagents (`subagents.ts`) — the arbitration level

### `/model local` covers everything the session starts (`llm/session-choice.ts`)

A child is a separate process and read the stored `subagentProvider`, so a session told to stay local sent
its phase to a hosted API. `/model local` now sets `AYIN_LOCAL_ONLY=1`, which every child inherits: a hosted
vendor in `llmProvider`, `subagentProvider` or `backgroundProvider` counts as unset, the no-endpoint
fallback to OpenAI is off, and plan mode does no API web research. Set it in the environment for the same
effect from the first call. Choosing a vendor with `/model` lifts it. With no `subagentProvider` stored, a
child runs on the vendor the session chose. `web_search` stays available: that is the model asking.

A plan whose steps are *create file a*, *create file b*, *edit d in c* is written at the wrong altitude,
and the agent following it spends its context remembering the plan instead of doing the work. Measured
on a real request: a five-phase plan totalling **27,138 characters** was inlined into every round's
prompt against a **12,000-character cap**, so phases 4 and 5 were cut off — and phase 5 was *"run the
server and give the user the link"*, which is what the request was for. The agent read its own plan file
repeatedly and produced a `pyproject.toml`. At round 20 the prompt was 2,222 tokens of system, **5,120 of
conversation and 13,972 of bookkeeping**.

The shape that works is one level up. A plan says what STAGES exist; each stage goes to a subagent with
its own context, its own tools and its own plan file, and comes back with a report. The `<plan>` block
now carries the **phase index only**, and the top-level agent calls `subagent` once per phase.

**A child process, not an in-process loop.** The agent's state — conversation window, call ledger, tool
guard counters, edit ledger — is module-level and per-turn. A second loop inside the first would share
every one of them: the child's reads would age the parent's repeat counters and the child's window would
evict the parent's question. A child process is the isolation the design already has — it is exactly
what `ayin -p` is.

### Two rules, both enforced in `subagents.ts`

**A subagent may not spawn subagents.** Depth travels in `AYIN_SUBAGENT_DEPTH`, and at depth ≥ 1
`loadTools` **withholds** the tool — it cannot be called because it does not exist. Withheld rather than
refused: a tool the model can see and cannot use costs a round to discover that. Without this the
arbitration level is not a level, only recursion. `--disallow-subagents` (or `AYIN_SUBAGENTS=0`) sets the
same state for an operator who wants a plain agent.

**Parallel is off until asked for.** Two agents editing one tree race on every file they share and the
loser's write vanishes with nothing in any output to say so. `--allow-parallel-subagents` (or
`AYIN_PARALLEL_SUBAGENTS=1`) turns it on. It is *prepared, not proven* — nothing here has yet measured
two agents on one tree, and the flag exists so that measurement needs no code change.

**How parallel works without touching the agent loop.** That loop does a great deal per call — the
guard, the ledger, the artifact cache, the on-screen card, the window pair — all in order, and
interleaving it would be a rewrite. So the loop **pre-warms**: every subagent call in a batch is started
at once before the loop begins, and the loop then consumes the already-running promises in its normal
sequential way. The bookkeeping stays ordered; only the waiting overlaps.

### A delegated task is waited for, never backgrounded BY A CLOCK

Backgrounding exists so a slow shell command does not freeze a turn. A subagent is slow *by design* and
the parent has nothing to do until it reports — so `BACKGROUND_TIMEOUT` does not apply to it. The
operator may still detach one with `Ctrl+B`; what is forbidden is a *timer* deciding it, and a model
being told to poll for the result. See [the background lane](#the-background-lane-ctrlb-backgroundts). Measured on
the first live delegation, backgrounded: the parent polled `status` six times, hit `pollMaxPerTurn`, was
told `blocked (poll cap 6)` and ended the turn **never having seen the report**, while the child had
finished the job correctly. Waiting instead: one tool call, no polling, and an accurate report.

The mechanism is a `WAIT_FOR_IT` branch that **skips the race** rather than passing it a large number —
`setTimeout(fn, Infinity)` fires on the next tick, because Node clamps a non-finite delay to 1 ms, which
would have backgrounded it instantly.

## Glyph width (`ui/width.ts`) — teaching blessed what a terminal paints

`blessed.unicode.strWidth('\u{1F527}')` returns **1**. Every terminal draws that wrench **2 cells**.
blessed's double-wide table was written before emoji: it covers CJK, Hangul, fullwidth forms and Yi,
and stops. So blessed lays out a row believing it is a cell narrower than it will be painted, the last
cell spills past the right edge, the terminal wraps onto a line blessed does not know exists, and
`smartCSR` redraws every following row one position off — on screen, the input bar swallowing the
thinking line, or text appearing twice.

That happened twice (U+1F512 in `/lock`, U+23F3 in the queue segment) and both times the answer was to
**ban the glyph**. Banning treats the symptom: the *measurement* is what is wrong, and it is wrong for
every consumer, not the two segments someone noticed.

`installWidthPatch()` replaces `unicode.charWidth` with one that knows `\p{Emoji_Presentation}` is two
cells, that VS16 promotes a text-default pictograph to two and VS15 forces it back to one, and that a
selector itself occupies none. Everything else falls through to the original — a width table is easy to
make worse, and CJK is the part with the most users. It reaches blessed's own wrapping, alignment and
cursor maths because `element.js` calls `unicode.strWidth(text)` as a property lookup at call time, not
a binding captured at load. Installed in `screen.ts` at module scope, above the `blessed.screen()` that
is the first thing to measure anything.

**So tool icons can be emoji now**, and are. What is still refused — by `toolGlyph()` at paint time and
`check-glyphs.mjs` at build time — is anything whose width no terminal agrees on: a ZWJ sequence, a flag
(two regional indicators), a skin-tone modifier. One code point, optionally plus a variation selector,
is the largest thing whose painted width is knowable. The **status bar keeps its ban** on wide glyphs
regardless: it is one row with no slack, and correctness there depends on the emulator honouring the
width too.

Three matchers had to learn the same lesson, all of them counting UTF-16 code units where a surrogate
pair is two: `startsToolCard` (blessed markup), `HEADLESS_TOOL_HEADER` (child stdout) and `wrapPre`,
which additionally sliced *through* pairs and painted two replacement characters on separate rows.
`check-tool-icons.mjs` asserts the widths in both directions — the emoji cases blessed got wrong, and
the CJK / halfwidth / combining / ASCII cases it already had right, which a careless patch would break.

### Reading a subagent's result

It opens with the child's own statistics — `subagent finished — 6 tool call(s), 56s`. **Zero tool calls
means it changed nothing**: it described the work rather than doing it, and a report of work never done
reads exactly like a report of work done. The result says so in as many words when that happens.

**That number was itself wrong for a while, in the direction that matters.** `extractReport` counted
`^[tool] ▸`, and per-tool glyphs replaced `▸` with the tool's own icon — so children that had built an
entire project reported `0 tool call(s)`, i.e. the one signal the operator is told to distrust, applied
to work that had actually happened. It now matches the shape (`[tool] <glyph> <name>`, body lines
excluded), and `check-tool-icons.mjs` asserts that matcher against every real icon: the TUI and the
headless stdout are two renderers, so they need two matchers and both must be pinned.

### A fabricated plan path costs 0ms, not a child run

The `plan` parameter is a path the MODEL copied out of a system notice, and models do not copy paths
reliably. Measured: plan mode wrote `/tmp/demo/ayin-plan-…-1-verify-….md` and the arbiter passed
`/tmp/demo-annex/…` — a directory that never existed, with the **filename perfectly correct**. The child
spawned, spent 107 seconds and six tool calls, and ended at *"the specified file does not exist"*; the
parent then invented a second phase with another fabricated path.

`spawnSubagent` now resolves before spawning: if the path is missing it looks for the same **basename**
among the `ayin-plan-*.md` files in the working directory — which fixes that whole class for free, since
the filename is the part the model gets right — and otherwise refuses immediately, listing the plan files
that do exist. Seen working on the next run: `subagent FAILED — 0 tool call(s), 0s`. Same shape as the
missing-`cwd` guard above it: a wrong path is answered by naming the right ones, never by a child that
discovers it slowly.

### Withheld is not unknown

A withheld tool is dropped by `loadTools`, so it reaches the agent loop as "no such tool" — and
answering that way is the same lie the `slashOnly` branch refuses to tell. It cost a whole run: the
generic not-found hint matched `bash` against its own shell-command regex and replied *"There is no bash
tool. To run shell commands use the bash tool."* The model complied **28 times** and created no files.

`withheldRedirect()` now names the replacement for each withheld primitive — `subagent` for anything
needing a shell, `str_replace` for a write, `find_relevant_files` for a search — and tells a child
refused `subagent` the real reason (its depth), not a flag nobody set. The shell hint additionally
refuses to suggest a tool that is not present.

The refusal stops the loop; **`prompts/ayin/arbiter.txt` stops the discovery**. `system.txt` carries a
"Tool selection order" block that says *use bash*, *use grep*, *use str_replace* — exactly the set
`--arbiter` removes — so the model was obeying its instructions and the arbiter had simply never said
otherwise. The block is injected at the head of the tools catalogue in arbiter mode and opens by saying
it REPLACES that selection order. Written in the same `Use X to …` prose as the block it replaces: the
first draft used an invented `subagent(task, plan)` call notation and gemma began emitting
`<function=subagent<task="…">` — arguments fused into the opening tag, unparseable, forever. Measured
across three builds: 7 wasted `bash` attempts → 0 (with the bad notation, and a hung run) → 1, task
completed.

### A plan has two levels: the stages of the job, then the steps of each stage

**A flat step list is written at ONE altitude, and the model picks the lowest one — files.** Measured on
a real request: *"create directory testsite, build a beautiful python website that fetches the weather,
run it on whatever empty port, send me the link as host:port, and research the Ukraine missile-alarm API
for Poltava"* produced **four steps, every one of them file creation**. "Run it on a free port" got no
step. "Send me the link" got no step at all — it survived only as a sentence inside a README that step 4
wrote. Two of the five things asked for were gone, and neither the plan nor the validator could see it,
because the validator checks the SHAPE of steps and the presence of deliverables, never whether the job
was understood.

#### What planning LOOKS LIKE while it runs (`plan/present.ts`)

Planning is the longest silent stretch in a turn, and it used to report itself as eight flat lines that
each opened with the same two words — `Plan mode: …` — carrying absolute paths that shared a long
identical head, and naming the phases only by filename. Everything was there; none of it was legible.

It renders as **cards** now: a headline message, then one card per stage rolling in as that stage
finishes, using the same `formatToolCallForChat` / `formatToolResultForChat` pair a tool call uses. Not
a new widget — plan stages inherit the indent, spacing, ✓ footer, elapsed time and `Ctrl+O` browsing for
free, and the transcript stops being two visual languages competing.

```
PLAN — 3 features in 101 chars, planning before executing
🧭 plan:triage · 3 features in 101 chars
🧩 plan:survey · node (greenfield) → node
🏗️ plan:scaffold · 10 files created · committed 6800c7e
     .git · package.json · tsconfig.json · .gitignore
     README.md · src/server.ts · src/index.ts · public/index.html
     test/server.test.ts · .naamah/README.md
📚 plan:grounding · node reference material, not recall
🗂️ plan:phases · 1 phase · 1 step · 3 model calls · validated
     1 ▸ Verify existing project setup and configuration  ·  1 step
         ✓ done when: the project is correctly initialised with a working build, test and serve
         · ayin-plan-20260902-114416-1-verify-existing-project-setup.md
📄 plan:write · ayin-plan-20260902-114416.md
```

Paths are relative to the project, because the absolute prefix is identical on every one. The phase
card shows each stage's TITLE and its **done when** — the line that lets someone stop a bad breakdown
before it runs for ten minutes — with the filename last and least. `PREVIEW_LINES` gives `plan:phases`
a 20-line budget for exactly that reason; the default of 2 is right for a tool result nobody reads
unless it failed, and wrong for the thing the operator is being asked to judge.

#### A new project is a repository with a baseline commit (`executors/plan/git.ts`)

`git init` lived in `greenfield`, so only python, node and unity got one; a project of any other type —
and `base` serves `*` — was scaffolded into a plain directory. It now lives in a module both can reach
(base cannot import greenfield, which imports base), and the scaffold **commits what it wrote**. Without
that, the operator's first `git diff` mixes the deterministic scaffold in with the agent's changes and
there is nothing to revert *to*.

The guards are the part that matters, because this runs unattended and `git` is not undoable by a tool:

| refuses when | because |
|---|---|
| `.git` belongs to an **enclosing** repository | scaffolding inside a checkout would commit that checkout's staged work under our message |
| the repository **has any history** | it is somebody's, and its index may hold work they staged deliberately |
| the directory is **not empty** and not `greenfield` | a directory with files in it is somebody's; an empty one is not yet anybody's |

`base` keys on **emptiness**, not on `ctx.greenfield` — greenfield additionally requires the request to
have NAMED a known type, so *"make me a brand new haskell thing here"* in an empty folder detects as
`unknown`, lands on base, and used to get no repository at all.

**And QA asks whether it worked.** `repoBaselineFact` is a probe in the base QA executor: no repo is
"nothing to check", an enclosing repo is not this project's to judge, and a repo with **zero commits**
is a failure — hard on a greenfield turn, because there the scaffold promised one and a `git init` that
succeeded while the commit silently failed (no identity configured, a read-only `.git`) is
indistinguishable from success unless something asks. `check-plan.mjs` asserts all four scaffold paths
land exactly one commit with nothing uncommitted behind them, and both guards: an unversioned directory
is not turned into a repo, and a repo with history keeps its commit AND its staged file.

#### The planner is told what the scaffold already did — worth 40 minutes

`executor.scaffold()` writes the whole working project in about two seconds — before the first round,
though no longer before the plan is drafted (see "Planning is read-only" above). Three separate places
told the planner none of it existed, and the planner believed all three:

- `greenfield/survey.txt` opened with *"NO SOURCE IS ON DISK YET. This plan CREATES a project"* and
  closed with *"the earliest steps create the directory layout and the manifest"* — both read **after**
  the scaffold. `SCAFFOLD_STATE` now names the branch's whole file set, from `branchFiles()`, i.e. the
  same table that writes it, and says those files are done.
- Every required deliverable had to be assigned to exactly one phase, including the six just written —
  so the planner had to invent a phase to produce each. `renderDeliverableList` takes the project root
  and marks what exists; `planPhases.txt` says an **ALREADY ON DISK** deliverable goes to the phase that
  VERIFIES it, and that a job whose deliverables all exist is one verification phase.
- `planContext.txt` said *"Every phase is part of the job: stopping after the first delivers a project
  nobody asked for"* — right for five phases, an instruction to **overrun** at one. On a one-phase plan
  the arbiter finished phase 1, announced *"I will proceed to the second phase"*, and invented both the
  phase and its plan file. `PHASE_RULE` (from `PlanResult.phaseCount`) states the exact number and, at
  one, says there is no second phase and that a `plan` path not printed above will be refused.

Same request, `--arbiter`, an empty directory: **4 phases / 17 steps, 2400s timeout, never finished** →
**1 phase / 1 step, 720s, exit 0**. And the artifact improved: the long run ended 5/5 green on
`/api/ssatus`, a typo it had invented, enforced through naamah and then written a passing test for; the
short one has `/api/health` consistent everywhere, 4/4 tests, clean typecheck and build.

So the two questions are asked separately. **What stages does this job have** is asked once, of the whole
request (`planPhases.txt` → `PlanPhase[]`). **What files does THIS stage touch** is asked per stage,
where a file-shaped answer is the right one. The same request now produces **5 phases, 18 steps**, and
the last phase is *"Deploy and notify user of access details — done when the application is running on an
available port and the user has received the connection string in host:port format"*.

| | Flat | Phased |
|---|---|---|
| "run it on an empty port" | no step | phase 5, step 1 — find a free port, save it, launch |
| "send me the link" | a string inside a README | phase 5, step 2 — construct and print `host:port` |
| "beautiful looking" | one clause inside a step | phase 3, its own stage |

**Deliverables are assigned, never broadcast.** Each phase owns the required patterns it produces, so the
existing per-plan validator runs unchanged against that phase's own list — and `validatePhases` refuses a
required deliverable owned by *no* phase (a file the job never plans to produce) or by *two* (two phases
racing to write it, which is how a later one silently overwrites an earlier one's work).

**One file per phase, plus an index.** `ayin-plan-<ts>.md` is the phase index; each phase gets
`ayin-plan-<ts>-<n>-<slug>.md` with its own steps. That is what makes a stage readable on its own and
re-readable after a crash. The model is sent the index **and** every phase inline — telling it to go and
open four files first would spend four tool calls to learn what the prompt could carry.

**Eager, not lazy.** Every sub-plan is drafted and written before any work starts, because that is the
invariant plan mode already promises: the thinking is on disk before the machine can die holding it.
Expanding a phase only when the previous one finishes would be cheaper and would adapt to what actually
happened — and would lose everything not yet expanded to a power cut. A single-phase answer is the
ordinary small request, and costs exactly one call more than a flat plan.

**A phase whose sub-plan fails says so.** The index writes `NOT PLANNED` and the session line names the
count, because a phase that quietly vanishes takes its deliverables with it — which is exactly what
happened the first time this ran, and is what the next two paragraphs are about.

### A truncated draft is salvaged, not thrown away

Phases made a pre-existing hole visible. An unparsable draft used to route straight to `render`, return
null, and drop the plan — harmless when there was one plan and a prose fallback behind it, and not
harmless once a plan is one phase of a job: phase 1 of four came back unparsable **three runs running**
and vanished carrying all of its required deliverables while the other phases planned cleanly around the
hole.

Two causes, both fixed. The model was **inlining whole file bodies** into `action` — entire heredocs of
`pyproject.toml` — so the reply ran past its length and was cut off mid-object; `actionablePlan.txt` now
says to name what a file must contain and never paste it. And the parser could not use what did arrive:
it sliced from the first `{` to the last `}`, which on a truncated reply is not valid JSON. It now falls
back to a **string-aware, brace-balancing scanner** that recovers every complete step object — borrowed
from Maradel's `llm/salvage.ts`, which learned the same lesson: a regex cannot do this, because a brace
inside a quoted value is not structure.

The scanner keeps a **stack** of open positions rather than a depth counter with one start index. The
first version used the counter, emitted only objects that closed back to depth 0, and found nothing —
because on the reply this exists for, the outer `{"steps":[…]}` is precisely the object that never
closes. `check:plan` pins both halves: a truncated reply yields its complete steps, and a whole reply
still parses exactly as before.

Finally, an unparsable draft is now **re-drafted** rather than sent to the repair prompt. Zero steps is
not a plan with problems; it is no plan, and `actionablePlanRepair` would be handed an empty list and
asked to correct it.

### The actionable plan (`plan/plan.ts`) — a LangGraph draft -> validate -> repair cycle

Plan mode produces an **actionable plan**: typed, ordered steps a program has already checked.
`AYIN_PLAN_GRAPH=0` goes back to the prose document, kept because an operator who wants nine sections of
narrative should not have to fork to get them. It shipped off by default for one release — the prose
document was what every existing install and benchmark measured, and the shape of a plan is
not a thing to change under an operator without asking; asked and answered. Nothing else about plan mode
moves — the same triage, the same mandatory API
research, the same exploration and grounding feed it, and it is written to the same
`ayin-plan-<timestamp>.md`.

**Why a shape.** Prose is where a plan hides its holes: a step with no verification reads exactly like a
step with one, and a required deliverable that no step produces is invisible until QA spends a fix pass
creating it. The research on plan-then-execute agents names the same two failures — a static plan nobody
can check, and *step drift*, where the executor reads a step and does something adjacent to it. So a step
is `{id, title, files, action, verify, dependsOn}`, and a **deterministic validator** — no model, so
there is nothing to argue with — rejects:

- ids that are not unique and positive, and dependencies that point forward or at themselves, so a plan
  **cannot contain a cycle**
- a step with no title, no action, or a `verify` too short to name a command and what it must show
- a plan where no step names a file at all
- a **required deliverable that no step produces**, matched by exact path against the executor's
  patterns (`patternMatchesPath` in `executors/deliverables.ts`, the same single-star, one-segment
  semantics as `resolvePattern`, run against a string because the files do not exist yet)

That last rule is the one that pays. The deliverable list already existed and was already checked on
disk by QA — at the end, after the work. Checking it against the *plan* moves the finding to before a
single file is written, where fixing it costs one model call. Measured, on a deliberately broken draft:
a deliverable written at the wrong depth, a forward dependency, `verify: "ok"`, and no README
anywhere — six errors, one repair call, 4.6s, a
three-step plan with every required deliverable named by exact path.

**Why LangGraph and not a `for` loop.** The straight line is not the interesting part; the CYCLE is —
`draft -> validate -> repair -> validate`, bounded by `planRepairPasses` (default 1). LangGraph gives
that a declarable topology, a state snapshot per super-step, and one place where the bound lives.
`actionablePlanGraph()` is separate from running it so the topology can be printed, which is where this
diagram comes from and why it cannot drift from the code:

```
__start__ --> gather        gather: deterministic, no model — survey, observability, deliverables
gather    --> draft         draft:  one llmChat, plan/actionablePlan.txt, JSON out
draft     --> validate      validate: the deterministic rules above
validate  -.-> repair       repair: one llmChat, plan/actionablePlanRepair.txt, errors + rejected plan
validate  -.-> render       render: markdown for the document and the turn's <plan> block
repair    --> validate
render    --> __end__
```

**The state is plain JSON on purpose.** `ProjectContext` and the executor are closed over by the nodes,
never put in a channel, so every checkpointed value is serializable. The checkpointer is `MemorySaver` —
in-process, so it survives a repair pass and **not** a power cut; swapping it for a durable saver needs
nothing from this file but the constructor argument. Note also that LangGraph replays a node whole on
resume, so a durable saver makes `draft` and `repair` re-issue their model call rather than continue
mid-node; the idempotency is the caller's problem, not the library's.

Failure returns `null` and `runPlan` falls through to the prose document — the same contract as the rest
of plan mode: a planner that cannot plan must never block the request. `renderDeliverableList` moved here
from `plan/index.ts` (which cannot be imported back without a cycle) so the prose document, the
grounding-only block and the actionable plan share one renderer rather than three that drift.

`@langchain/langgraph` is used as **orchestration only** — the nodes call ayin's own `llmChat`, and no
LangChain model class, prompt template or tool abstraction is imported. Model-agnosticism and "prompts
live in files" both survive: `plan/actionablePlan.txt` and `plan/actionablePlanRepair.txt` are editable
like every other prompt.

## `/explain` (`src/explain/`)

Broader than `explore`: `explore` finds and reads code; `/explain <feature>` additionally pulls in the
feature's real git history and authorship, correlates any Jira tickets referenced in commit messages,
and tells its STORY in plain prose — the way you'd explain it out loud to a teammate who just joined —
not a neutral changelog and not a structured report. Callable two ways, both running the exact same
`runExplain` pipeline (one implementation, not one per path): the interactive `/explain <feature>`
command, and the headless **`ayin explain "<question>"`** CLI subcommand (`index.ts`'s `main()` —
`'explain'` is in `ui/headless.ts`'s `NO_TUI_COMMANDS` set so blessed never grabs the terminal for it,
same mechanism `watch`/`update`/`version` already use). Not agent-callable either way: the agent already
has `explore` for self-orientation mid-task; this is a user-directed deep dive.

**Pipeline** (deterministic gathering feeds ONE synthesis call, same "evidence before opinion" shape
`qa/` already uses):

```
exploreExecute (reused verbatim — plan/index.ts's exact call shape, an agentic loop, real GPU time)
  → extractExistingPaths (pure: which of explore's mentioned paths are real files on disk)
  → gatherGitHistory + computeBugSignal (pure: git log --follow, deduped, churn/bugfix/authorship counted)
  → extractTicketCandidates → jiraTickets (self-validating — see below)
  → ONE llmChat call writes the narrative, in prose, no headings
```

One file, one `openInEditor` call. `runExplain` returns the narrative text itself (`ExplainOutcome.body`)
alongside the file path — the interactive command shows a short "Report: path" line in chat (the file,
opened in VS Code, is where the story actually lives), while the headless CLI prints `body` straight to
stdout, since there's no chat UI to open an editor into.

**NO DIAGRAM (for now).** An earlier version also drew an architecture diagram alongside the report,
reusing `tools/diagram.ts`'s validated PlantUML loop. Deliberately dropped per the operator: the report
now reads like a story, and a diagram is a separate concern to pick back up later — a scope decision,
not a regression. If it returns, it belongs back as an explicit opt-in, not bundled into every call.

- **Path resolution is root-relative, not cwd-relative — a real bug caught by testing against a
  subdirectory.** `exploreExecute` reads `process.cwd()` internally (same as `plan/index.ts`'s own
  usage — there is no per-call cwd override), so paths it mentions are naturally cwd-relative. But
  `git log` below runs with `cwd: projectRoot()` — a path resolved only against `cwd` (e.g.
  `src/resources/llm.ts` when ayin was launched from a `backend/` subdirectory) would silently mean
  the WRONG file the moment `cwd` and the repo root differ, and `git log` just reports no history
  instead of erroring — exactly the kind of wrong-but-quiet bug this codebase's own evidence-not-
  assumption discipline exists to catch. `runExplain` converts every path to be relative to the repo
  root (`relative(root, resolve(cwd, p))`) before it ever reaches `gatherGitHistory`. Caught by testing
  live against `the parent/backend/src/resources/llm.ts` from a launch directory of the backend
  (root is `the parent/`) — not by reading the code.
- **Ticket-key candidates are self-validated, never trusted by shape.** A generic `PROJECT-123` pattern
  is structurally identical to plenty of ordinary text a commit message might contain — hardware part
  numbers (`KY-040`) are the exact same shape, confirmed directly: `check-gates.mjs`'s fixture repo
  deliberately includes a `KY-040` mention alongside a real-looking `PP-101` key, and both are extracted
  as candidates by `extractTicketCandidates`. `jira.ts#jiraTickets` (a resource-client call, see the
  Tools section) batch-validates candidates against the real API and only what Jira actually resolves
  is treated as a real ticket — `buildJiraBlock` tells the writer explicitly never to attribute a
  feature to an unresolved candidate.
- **The synthesis prompt (`prompts/explain/synthesize.txt`) asks for flowing prose, NO markdown
  headings** — four beats covered in order, each flowing into the next: (1) what it is and who built it
  (the authorship evidence below, plus the earliest commit or a resolved ticket's date, or an honest
  "could not be recovered"), (2) lifecycle and bugs (churn/bugfix evidence, by name — never a
  manufactured "this had bugs" if the evidence shows none), (3) what it's made of (composition, grounded
  in explore's findings — real files/functions, not generic descriptions), (4) how it's wired up
  (initialization/registration, dependencies, config) — closing with the one thing worth knowing before
  touching it.
- **`gatherGitHistory`/`computeBugSignal` are deterministic, no LLM** (`src/explain/git-history.ts`) —
  `git log --follow` per path (survives renames), deduped by hash across paths, newest first; a
  separate per-path count feeds the churn signal (most-touched file first) independently of the
  merged/capped chronological list, so a real "how often was this touched" number is never distorted
  by the cap. Bugfix-looking commits are flagged by subject (`fix|bug|regression|crash|race|broken|
  revert|hotfix|workaround`) — evidence handed to the writer, not an opinion it has to invent.
  `computeBugSignal` also aggregates **`authorsByCommitCount`** — who actually committed to these files,
  most commits first — the deterministic fact behind "developed mainly by X" in the narrative; the
  writer is handed this instead of guessing authorship from skimming a raw commit list itself.
- **README/Jira absence never blocks the report** — a feature
  with no linkable ticket, or a repo with thin history, still gets a report; the gaps are stated
  honestly ("no original intent could be recovered") rather than papered over.
- **Verified against the real backend, not assumed**: run live against the parent backend's actual
  `llmResource` (`backend/src/resources/llm.ts`) from a `backend/` launch directory — correctly
  identified the real file (not a same-named decoy — a same-named module elsewhere was
  the wrong target the first attempt found, exactly the cwd bug above, before the root-relative fix
  landed), correctly reported no Jira ticket recoverable (Jira wasn't configured), and named real
  churn/bugfix evidence (a VRAM-reclamation regression, a model-warming latency fix) the reviewer could
  check against the actual commit history.
- A stale **materialized local prompt** trap bit verification here too, same as `diagram.ts`'s own
  documented history: editing `prompts/explain/synthesize.txt` AFTER its first live call does nothing
  until the already-materialized `~/.ayin-cli/prompts/explain/synthesize.txt` is removed (or `/reset`)
  — worth restating here since it is easy to mistake for "the prompt change didn't take" when it is
  actually "the edit never reached the model".

## Tool results are files, and the ledger names them (`artifacts.ts`)

Every tool result is written to `~/.ayin-cli/artifacts/<sessionId>/t<N>-<tool>.txt` as it is produced, and
the call ledger in the volatile block names the file next to the call — `grep(pattern=Widget) → 3 hits
[52140 tokens → t7]`, with the folder stated once above the list. The size is the full result's
length in the served model's own tokens, counted by `tokenizer.ts` from the tokenizer files in
`~/.ayin-cli/tokenizer/` (`tokenizer.json`, `tokenizer_config.json`, loaded on first use); without them
it is the chars-per-token estimate. The id is what `full_view` takes; every cached call carries one,
reads included.

**Why the file has to be NAMED and not merely written.** Results were already saved (that is what Ctrl+O
browses), but nothing told the model they existed. The window compresses and evicts old observations —
which is what keeps a long turn affordable — so a result the model was handed twenty rounds ago is, from
its side, indistinguishable from a call it never made; measured as a 36-call turn re-grepping identifiers
whose answers it had already been given. The ledger already said *what ran*. The only thing missing was
*where the answer is*, and that is one line per call instead of 200 KB in the window.

**One folder per session**, because a flat shared directory cannot be pruned safely — two sessions writing
`grep-1755764812345.txt` into the same place have no way to tell whose is whose — and ids are short and
sequential (`t7`, not a timestamp) because they are written into the prompt every round and `t7` is a name
a model can hold and repeat back. The cache is opened inside `initSession`/`setSessionId` rather than by
each entry point, so `-p`, the TUI and the watch daemon all have it. **Pruned on boot by session count**
(20 kept, oldest folders first): tool output is the largest thing ayin writes, and whole folders go rather
than some of each session's files, so a surviving session keeps everything it had.

**The map survives the turn boundary.** `resetCallLedger()` clears the turn's detail — a new question
legitimately searches again — but it now folds each call's FILE into a session tail (12 entries, newest per
call) rendered under the current turn's list. Dropping it at the boundary meant "read the controller I
inspected two questions ago" had nowhere to point, and a 6-second inspect was re-run for a file already on
disk. Only what is needed to fetch the result is carried: the call and its file, never the output, which
belonged to the turn that asked.

### The ledger carries what each call RETURNED, not that it ran

It used to keep one line per call: the first non-empty line of the output, clipped to 100 characters. That
is the entire memory of a tool call once the window's compression has eaten the result it is summarising,
and it is nearly useless — the first ten lines of a failing `pytest` are its banner.

Now every call this turn is listed with an **excerpt**: the first 10 lines, then up to 20 lines lifted out
of the middle that name an error, and then the last 10 lines. Short output (under head+tail) is shown
whole, with no sections and no elision marker — splitting fifteen lines into three parts invents structure
to describe a thing that fits.

**The middle filter is the part that earns its keep.** Head and tail alone miss the case that matters
most: a long run whose failure is neither at the start nor at the very end. A 90-line `npm run build` puts
`> tsc` in the head and `Build step finished` in the tail, and leaves `error TS2304: Cannot find name` in
the 65 lines nobody sees. `LEDGER_SIGNAL_RE` is deterministic — no model, no judgement — and deliberately
**generous rather than precise**, because this reads tool output, where a line containing the word "error"
almost always is one: a false positive costs one line of prompt, a false negative costs the model the
reason its build failed. It covers log levels (`ERROR`, `FATAL`, `CRITICAL`), Python (`Traceback`,
`E   assert`, `File "x.py", line 3`), Node/TS (`TypeError`, `at fn (file:1:2)`, `error TS2304`), test
runners (`FAILED`, `not ok`), and shells (`command not found`, `exit code`). It takes the **first** 20
matches, not the last: the first error is usually the cause and the rest are its cascade, and the end of
the output is already covered by the tail.

**One budget, spent newest first, degrading rather than stopping.** 14,000 characters buys a full excerpt
for the newest calls; when that no longer fits, older ones still get a **brief**; when even that does not
fit, the call line stands alone — it still names the call and the file holding the output. A failure's
brief is its matched error lines, or failing that the END of its output, never its first line: the first
line of a failed command is its banner, the least informative line it has.

A budget on the excerpts alone is not a budget. Measured on 300 long failing calls: 12k on excerpts and
then a further 44k on unbounded briefs — 16k tokens, a quarter of the window, which is this section's own
failure in reverse. With the ladder: **300 calls listed, 6.8k tokens**. A realistic 30-call turn costs
~4k characters.

## Tool guard (`tool-guard.ts`)

The previous duplicate detector answered every repeat with the same warning and let the model try
again. A stuck model does not learn from a transient `<tool_response>`: it re-emits the identical call,
gets the identical warning, and the transcript fills with `[Loop detected: status called again with
same params]` five times over while two background tasks sit there running. **The warning was advice,
and advice is not a rule.**

**A READ IS NEVER REFUSED.** That ladder was written for a model that is stuck and it was also stopping a
model that was working: the second identical read cost a whole round and came back with prose instead of
bytes, and the third was dead for the turn — so "read it again to check the fix", "re-grep after the build"
and "look at the file the ledger says I already read" all hit a wall whose suggested alternative ("use the
result already in your context") was the stale result. A repeated read costs milliseconds; a refused one
costs the fix. `REPEATABLE_READS` (`read_file`, `grep`, `find_files`, `list_dir`, `explore`,
`corpus_search`, `docs_search`, `prefab_inspect`, `animator_inspect`, `jira_ticket`, `ayin_help`) therefore
always run, with a note that counts the repeat and gets blunter at 6 and 9, and are never written into the
blocked list at all. `jira`, `sentry` and `web_search` are deliberately excluded despite reading: the first
two are agentic loops that can comment on a ticket, and all three cost money or quota per call.

Everything with a side effect keeps the ladder:

| Attempt | Read-only tool | Side-effecting tool | Pollable tool (`status`) |
|---|---|---|---|
| 1st | runs | runs | runs |
| 2nd identical | runs + "identical call 2, here is where the cached result is" | runs + `[REPEAT 2]`, pointed at the ledger | runs + `[POLLING NOTICE]`, throttled under `pollMinIntervalMs` |
| 3rd identical | runs + note | runs + `[REPEAT 3]` | runs, still throttled |
| 9th identical | runs + "answer or change approach" | runs + note | — |
| past `pollMaxPerTurn` | — | — | **BLOCKED for the turn** |
| after a user **deny** | **BLOCKED immediately, for the turn** | same | same |

### A repeat is a symptom, and refusing it treated the symptom

Nothing with a side effect is refused for repeating any more, and the reason is upstream of this file. A
model repeats a call when it **cannot see what the call returned**: the result went into the history, the
history was compressed to fit the window, and what survived in the ledger was the first non-empty line of
the output clipped to a hundred characters — so `bash(pytest …)` was remembered as
`============ test session starts ============`, which says pytest ran and nothing about what it found.
Refused the repeat, the model had no way to remember the answer *and* no way to fetch it, so it guessed,
gave up, or reported work it had not done.

The fix is the ledger carrying real output (below). What is left here is a **note** — you already have
this, here is where the rest of it lives — attached to a call that runs anyway. Two further reasons the
ban was the wrong instrument:

- **Some repeats are the point.** "Has the server come up", "does the test pass now", "did that write
  land" are the same call twice deliberately, and only the second answer is useful. A guard cannot tell
  those from a loop without knowing what changed, and it does not.
- **The loop it was closing is closed by the guard that owns it.** `requireRead` lives inside
  `write_file`/`str_replace` and refuses an edit to unread lines every time it is asked — verified
  directly, two identical attempts with no read between them both come back `refused — you have not
  read`. The repeat ladder was a second fence around the same hole, and per `check:readguard`'s own
  comment it was that second fence which broke a live run: `readGuard` prescribes "read it, then make the
  same call again", and the repeat guard blocked the prescribed retry, so the edit never landed while the
  turn reported *Done*.

A **denial** is still refused on sight for the whole turn, and the poll cap still applies. Those are
decisions about permission and cost, not about freshness.

The note is worded to send the model to the FILE, not to the cache: told the cache held the result, the
first live run of this policy read `t3-read_file.txt` — a snapshot of what that call returned — when what
it wanted was the current state. The cache is for a result that scrolled out of context; the call is for
what is true now.

A block is written into the **system prompt** every round (`guardDirective()` → `<blocked-calls>`),
where the model cannot scroll past it — that persistence is the actual fix. Two deliberate exemptions
keep it from being a straitjacket: **polling is a legitimate repeat** (checking a backgrounded task IS
the same call with the same parameters, on purpose), and a blocked `bash` call is told its escape
hatch — `sleep 5; <command>` is a *different* call and runs, which is what "wait for the server to come
up" actually needs. State is per-turn: a new user turn is a new intention.

**A repeat is judged against the world, not only against the transcript.** The escalation above is
written for a model that is stuck, and it was also blocking a model that was working: read a file, fix
it, read it again to check — the third read is identical, and it was refused with "the answer will not
change by asking again". The answer had changed, and the alternative the refusal offered ("use the
result already in your context") was the STALE result. So before the block is applied, two signals can
lift it:

- the **witness** — `mtime:size` of the file the call names. Exact, and it catches a change made by
  anything: another tool, a build, git, the operator in their editor.
- the **epoch** — a counter bumped after **any** tool that is not `TREE_SAFE` succeeds, `bash` included,
  because a shell command can write anything and pretending otherwise left a re-grep blocked after a
  build. This covers the calls whose target is not one file: a grep over a directory, a find.

Either one resets that call's ladder to the first attempt and **deletes a standing block**, so the next
round's system prompt no longer names it. Each bump is attributed to the CALL that caused it and lifts
blocks only on *other* calls — without that, `npm test` would excuse its own repeat and the
identical-command loop would reopen; with it, `npm test` after an edit runs and `npm test` twice in a row
still does not. A user **deny** is never lifted by either: that was a decision about permission, not about
freshness.

`TREE_SAFE` lives in `tool-guard.ts` and is imported by `explore/cache.ts`, which had its own copy — and
that copy was missing `prefab_inspect` and `animator_inspect`, so every Unity inspection wiped a cache it
could not have invalidated. Two lists answering "what is read-only" diverge, and the divergence shows up
as a stale cache pointing at line numbers that moved.

**Two other mechanisms fire on repeats** and are easy to mistake for this one. `agent/admit.ts` skips a call that
appears **twice in a single model response** (they cannot return different answers) — and now says so in
the window rather than dropping it silently, because a call that vanishes is indistinguishable next round
from a tool that hung. And the per-tool **loop nudge** fires every 12th use of one tool in a turn (was 8: a
wide search over a big tree legitimately runs eight times), stated as a count rather than as a verdict on
the model's intent.

### A read lifts an edit's repeat ladder

The repeat guard judges a repeat against the world: the **witness** (mtime+size of the file the call
names) and the **epoch** (bumped when ayin's edit tools write). `readGuard` added a third input it did
not know about — *what the agent has read* now decides whether an edit runs at all.

That gap broke a live run. `readGuard` refuses an edit to lines never returned by a read and prescribes
"read them, then make the same call again". The retry is byte-identical, the refusal wrote nothing so the
witness is unchanged, and a read is `TREE_SAFE` so no epoch bump — so the retry was `skipped (identical
repeat)`, then `blocked (3 identical calls)`, and the turn said "Done" with the file unchanged.

So `guardNoteRead` records a read epoch per path, and a read of the file a call targets lifts that call's
ladder exactly as a write does (`allowed (read since)`). This cannot be used to loop: after the retry
runs, a further identical call with no new read in between is blocked again — and the case the guard was
built for, a wrong `old_str` retried verbatim, has no read in between and is still caught. Asserted in
`npm run check:readguard`.

## Presenter pass (`src/presenter/`)

**Off by default for the session** — `/present` (bare) toggles it on for the rest of the session;
`/presentthis <text>` forces it for exactly one turn regardless of the toggle (see "Off by default:
toggle + one-shot force" above). `isPresenterSessionEnabled()` reports the current toggle state;
`shouldRunPresenterThisTurn()` is the pure per-turn check `agent/finalize.ts` calls — unconditionally, so a
`/presentthis` force is always consumed even on a turn Presenter ends up not running on.

Runs **before** the QA gate, on the identical deterministic shape check QA has always used
(`qaShouldRun`: files changed this turn + the reply reads like a completion report) — but that shape
check only decides *whether the turn has the right shape*; Presenter's own toggle/force decides whether
it actually runs *this session*. Where QA judges whether the work is *right*, Presenter decides how the
reply gets **shown**: is it itself the thing the user must read verbatim (a warning, a rejection, an
error, a question back to them), or does it report on completed work — in which case Presenter builds a
short, consistently-shaped answer instead of whatever prose shape the model happened to write this
time: a quoted line naming what was asked, one sentence of what this reply satisfies, and a bulleted
file-changed list.

**ONE quick LLM call does both the classification and the build** (`prompts/presenter/
classifyAndBuild.txt`) — no repair loop, no retry. A degraded or unparseable response just means "don't
present," which is always safe: the raw reply is still shown exactly as it was before Presenter existed.
`parsePresentation` is the same tolerant brace-scan shape as `qa/criteria.ts`'s intent parser — a model wraps JSON in prose/fences often enough that a
strict `JSON.parse` would reject good answers for a cosmetic reason.

- **Interactive-only.** Headless output is unchanged — scripts and the `ayin watch` daemon parse that
  output, and a TUI-shaped feature (a status-bar chip, a de-emphasized cursive aside) has no headless
  equivalent worth the behavior change there.
- **Visibility matches the QA gate's own contract**: `pushActivity('Presenting', …)` lights the same
  status-bar chip and wait-narrator line QA's `▣ QA 1/3` phases use (`activity.ts`), so the quick call
  never reads as a stall.
- **QA then reviews the PRESENTED text**, not the raw reply, whenever Presenter ran AND produced one —
  handed in as `qaGate`'s `answer` argument in place of `response`. A presentation is a denser, more
  complete "what changed" statement than the model's own closing line, so it is strictly better evidence
  for the reviewer to check claims against. If Presenter didn't run this turn (its own toggle/force said
  no) but QA did, QA reviews the raw reply exactly as it did before Presenter existed.
- **Testing-era behavior (temporary, per the operator):** the raw reply is still printed too, right
  below the presentation, de-emphasized in "cursive" — `toItalic()` (a Unicode Mathematical-Italic
  glyph transform; blessed has no real italic attribute) plus `escapeBlessedTags()`, the same pairing
  `chat.ts`'s own goal-line treatment uses. This lets the two be compared side by side while Presenter
  is new. Once trusted, this block is meant to come out in `agent/finalize.ts` and the presentation stands alone
  — a code change, not a design change, when that day comes.
- **Project-type artifacts.** What a presentation owes beyond the file list depends on the kind of
  project, so it is decided by the **present executor** for the detected type (`executors/present/`),
  not here — Presenter's own job is classify, then format. `formatPresentation` takes a **list** of
  artifact lines rather than one optional string, because a project type can owe more than one, and
  it names any required deliverable still missing rather than hiding it. The two gates trade skip sets
  in both directions — `qaPreparedUnits()` into Presenter, `regenerated` back out — so whichever runs
  first tells the second what it already covered and one turn never does the same work twice.
- **Print ordering.** Interactive mode prints the raw reply immediately, unconditionally — UNLESS the
  shape check passes AND at least one of Presenter/QA will actually run this turn (`doQa || doPresenter`
  in `agent/finalize.ts`), in which case the print is deferred: whichever pass runs decides the primary visible
  text. If Presenter runs and produces a presentation, it becomes that text, with the raw reply appended
  right after in cursive; if Presenter doesn't run this turn (toggle off, no `/presentthis`, headless) but
  QA does, the raw reply prints as normal and QA reviews it directly.
- **Config:** `AYIN_PRESENTER=0` is a hard kill switch, independent of and beating the session toggle —
  Presenter is skipped outright and QA falls back to reviewing the raw reply.

### What a presentation hands over (`presenter/handoff.ts`)

A presented turn does not just describe the work — it **stages it and opens it**. `/present` means "show
me the work", and the next thing an operator does with shown work is look at what changed and decide what
goes in the commit.

The policy is not new: it is `diff/stage.ts#autoStage`, the same one the `/diff` Stage button uses — C# staged line
by line with **live debug output held back**, `.meta` following the asset it belongs to, a `.asset` only
when it is a ScriptableObject of a script in this project, prefabs and animator files whole, nothing over
the size cap. A second copy of those rules would drift from the button's and the two would then disagree
about what a commit should contain. What was **held back is printed**: the operator is about to commit and
the part left behind is still in their tree, so silence there would be ayin quietly deciding what belongs
in a commit. Files staged are then opened in one editor invocation (`code a b c`, capped at 12 tabs —
three launches race for which window wins), and only if `editor.ts` allows it: headless, the daemon and
`AYIN_EDITOR_OPEN=never` open nothing, which is why that decision lives in the one file that knows how to
hand a file to an editor.

`isUnityRepo` was corrected in the same change and now requires **`Assets/` AND `ProjectSettings/`**.
`Assets/` alone matched this very repository — macOS and Windows filesystems are case-insensitive, so
`existsSync('Assets')` is true for a plain `assets/` folder, and a TypeScript project was being handed the
Unity staging policy. `watch.ts` had already worked that out in a private copy; there is now one
definition, which is the argument for there having been one all along.

## QA gate (`src/qa/`)

The agent's own last message is the least trustworthy thing it produces: written by the same model that
did the work, from the same context that made the mistakes, and rewarded for sounding complete.
"Done — I've implemented the panel and updated the docs" is a claim. This gate checks it before the
user has to.

**Off by default for the session** — `/qa` (bare) toggles it on for the rest of the session;
`/qathis <text>` forces it for exactly one reply regardless of the toggle (see "Off by default: toggle
+ one-shot force" above). `isQaSessionEnabled()` reports the current toggle state;
`shouldRunQaThisTurn()` is the pure per-turn check `agent/finalize.ts` calls unconditionally, so a `/qathis`
force is always consumed even on a turn QA ends up not running on. `qaShouldRun()` itself is untouched
by any of this — it stays a pure shape detector shared with Presenter (see above); the toggle/force
layer decides *whether the gate is even allowed to fire this session*, on top of the shape it fires on.

**Shape trigger** (`qaShouldRun`, no LLM, one `git status` at most): files changed this turn **and** one
of three things is true of the final message — it is big (≥ `qaMinAnswerChars`, default 400), it opens
with a completion verb, or it contains the literal phrase **"Ready for QA"**. "Files changed" always
matters — without it the gate would fire on ordinary questions and burn GPU for nothing — but a short,
honest closing message ("Done." / "Fixed the typo.") satisfies neither the length nor the wording
heuristic and was going unreviewed for no better reason than being terse. `modeTaskReview.txt` instructs the
model to end a completed turn with that exact phrase for precisely this case, and is in the prompt only while
QA or Presenter is on or forced for the turn (otherwise every report ended in a ritual nobody read); same shape as plan mode's
explicit `/planthis` marker — one unambiguous phrase instead of a heuristic — and matched
case-insensitively anywhere in the message, not just its head.

**The loop** (max `qaMaxPasses`, default 3):

```
intent → criteria (once per turn) → probes → review → pass? done
                                                 ↘ fail? issues back to the agent,
                                                   which fixes and reports again
```

- **Intent** comes from the user's OWN prompts this session, read off the session record on disk
  (`recentPrompts()`), not the agent's summary of them — the paraphrase is exactly what drifts, and
  reading from disk means it still works after a `/resume`.
- **Criteria** (`qa/criteria.ts`) are derived **before the artifacts are seen** — a judge shown the
  answer first writes criteria the answer happens to satisfy, the same anchoring trap the critic avoids
  with its unanchored peer. Baseline bars are deterministic per changed file-kind (UI is never an MVP ·
  a webview is reachable from another machine · one responsibility per module · README exists and is
  maintained · markdown uses the format's range · **a third-party integration matches the API the vendor
  documents today**), plus 3-6 intent criteria. Derived **once** per turn and reused, so the
  bar cannot move while the agent chases it.
- The **`api` bar** is the enforcement half of plan mode's research step. `probeThirdPartyApi` detects
  the integration from the code — external hosts, credential-shaped env vars, `Bearer`/OAuth/`/v1/`
  shapes, whether 429s are handled at all — and the criterion fails a change that shows no sign the
  current API was actually looked up. Recalled API knowledge is the failure that passes every review and
  breaks only against the live service.
- **Unity is a `factsOnly` project type: the gate is ONE compile check and nothing else**
  (`executors/qa/unity`). Before it existed a Unity project fell to `qa/base`, whose only contributed
  fact is `readme-substance` — marked `hard`, so it fails the gate without the judge. Measured on a real
  Unity repo: a 56-byte root README produced a *"README too short"* failure worded for a different
  project type's scaffold check, on all three passes of every
  qualifying turn, whatever the work was — while the judge was handed generic code/docs criteria and no
  compile result at all. So the executor declares `factsOnly: true` in its config and `runQaGate` stops
  after the facts: no criteria derived, no evidence gathered, no judge (two LLM calls per pass saved).
  Compilation is the floor — an answer about code that does not compile is not worth reviewing — and
  everything else the generic path asked was either wrong for the type or unmeasurable without launching
  the editor.

  **Five deterministic facts, and the compile is only one of them** (`executors/qa/unity/shape.ts`). Each
  is decidable from the repo's own files, which is why the agent is told a CONSEQUENCE rather than asked to
  consider a possibility. The four `certain` ones are `hard` — the gate fails on them without a judge:
  - **`unity-asmdef-reference`** — a file compiles into exactly one assembly (nearest ancestor `.asmdef`,
    else the predefined `Assembly-CSharp`) and a type it names is declared in exactly one assembly, found
    by scanning declarations. If the second is neither the first nor in the first's `references`, that is
    CS0246 by construction. Unity's wrinkle is honoured: `autoReferenced` makes an assembly visible to the
    PREDEFINED assemblies only, never to another asmdef, so the rule differs by which side the file is on.
  - **`unity-editor-api`** — `using UnityEditor` in a file whose assembly is not `includePlatforms:
    ["Editor"]`. It compiles in the editor and fails the PLAYER build, which is the expensive way to find
    out.
  - **`unity-root-namespace`** — the `.asmdef` declares `rootNamespace`; a file whose namespace is neither
    it nor a child of it contradicts the assembly's own statement. (Namespace-matches-folder is NOT
    asserted — Unity does not require it. It is compared against what the sibling files declare and
    reported as a soft fact.)
  - **`unity-serialize-field`** — `[SerializeField]`/public on a type Unity cannot store: `Dictionary<,>`,
    an interface without `[SerializeReference]`, `object`, `System.Type`, a delegate. Unity stores nothing
    and reports nothing; the field is empty at runtime. Closed set, so membership is a fact.
  - **`unity-serialized-layout`** (soft, PASSES) — a serialized field was ADDED to a MonoBehaviour or
    ScriptableObject, and N existing prefabs/scenes/assets carry that script (counted by the GUID in its
    `.meta`). Those store fields BY NAME, so each takes the default for the new one. What was added comes
    from `git diff -U0`, so "a field was added this turn" is measured rather than remembered. This is a
    consequence to state and often a migration to write — not a mistake to block.

  **Three compile paths, tried in this order** — the first one needs no editor launch at all, which is why it is
  first (`executors/qa/unity/compile.ts`):
  - **the GENERATED PROJECT** (`.sln`/`.csproj`). The editor has already written down everything a
    compiler needs — the source list, the reference DLLs with absolute paths, the defines, the language
    version — so compiling from those is reading its homework instead of making it redo the work: seconds,
    no project lock, and it works WHILE THE EDITOR IS OPEN. `dotnet`/`msbuild` builds the solution if
    either is installed; otherwise Roslyn **as shipped inside the Unity install** (`Tools/Roslyn/csc.dll`
    with the editor's own .NET runtime), which is what makes this work on a Mac that has Unity and no .NET
    SDK. Only the assemblies whose `<Compile Include>` list contains a changed file are built — a large
    Unity repo has dozens of generated projects and the turn touched two files in one of them. A response
    file is used because a Unity assembly is routinely a thousand sources and hundreds of references, far
    past any argv limit. What each missing piece produces: no generated files → this path is skipped;
    HintPaths that do not resolve here (they are absolute and belong to the machine that generated them)
    → NOT VERIFIED naming the paths and saying to open the project in Unity once; a `.csproj` whose shape
    was not understood → NOT VERIFIED, never "no sources, must be fine". `npm run unity:compile [path]`
    runs exactly this from a shell and prints which branch it took.
  - **the remaining two paths, because on a working machine the editor is usually open:**
  - **editor CLOSED** → `Unity -batchmode -quit -nographics -projectPath …`, then read the log.
    `error CS…` lines are the verdict, NOT the exit code: Unity exits non-zero for a licence problem or a
    missing module too, so a non-zero exit with no CS errors is reported as unverified *with* the exit
    code and the log tail. Editor discovery is `testrun/run.ts` `unityBinary` — on macOS
    `/Applications/Unity/Hub/Editor/<version>/Unity.app/Contents/MacOS/Unity`, version from
    `ProjectSettings/ProjectVersion.txt`, overridable with `/set unity-path`.
  - **editor OPEN** → read what it already built. Unity writes `Library/ScriptAssemblies/<Assembly>.dll`
    only on a SUCCESSFUL compile and leaves the previous DLL in place on a failure, so a DLL newer than
    every source under its asmdef is positive proof for that assembly. Batch mode here would be wrong
    twice over: it cannot take `Temp/UnityLockfile`, and killing the operator's editor to answer a QA
    question is not something a read-only probe may do.

  **Unverified is never a failure**: no install, a batch run past `unityCompileTimeoutMs` (default 20 min),
  or an assembly the editor has not rebuilt yet each yield a non-`hard` fact naming the case and what
  would make it answerable. A gate that blocks a finished answer on "I could not check" is a worse bug
  than the ones it catches. Gate: `npm run check:qa-unity` (synthetic Unity projects on disk; spawning a
  real editor and the macOS Hub path are named there as NOT covered rather than faked).

- **Project-type bars are chosen by the QA EXECUTOR, not by file shape.** An executor requests bars
  **by id** from its own deterministic facts — it knows whether an artifact was actually produced and
  whether a compiler actually ran, and `dimensionsOf` cannot. The criteria themselves live in
  `prompts/qa/*.txt`; `baselineFor()` **throws** if an executor names an id the table does not have,
  because a bar nobody can see is a bar the change cannot fail.
- **A missing code extension makes a language invisible.** An unclassified file gets `kind: 'other'`,
  and `qaChangedFiles()` **drops** anything of kind `'other'` from the review entirely.
- **Change detection has a non-git fallback, and it is load-bearing.** `qaChangedFiles()` is
  tool-tracked writes ∪ `git status`, and the git half is what catches files written through `bash`.
  Outside a repo it returns null — so a turn that wrote everything with a heredoc reports **zero changed
  files**, and `qaShouldRun` declines with "nothing changed this turn". **The gate does not fail; it
  silently does not run**, which is strictly worse and completely invisible. Measured on a
  benchmark whose projects live in fresh non-git directories: three of them shipped code that **could
  not compile**, past a compile probe that existed and never got to look.
  `filesModifiedSince()` closes it with a bounded mtime scan since the turn began.
- **Probes** (`qa/probes.ts`, no LLM, read-only) supply the facts a reviewer cannot get by reading: a
  real HTTP GET on loopback **and** on this machine's LAN address (so *up but loopback-only* is its own
  verdict — a dev server bound to localhost looks perfect on the machine that built it and is invisible
  from the phone in your hand); README presence and staleness against changed-code mtimes; markdown
  richness counts; per-file structural SRP signals. It never starts a server: when the webview is down
  it says so, and the *fix pass* — which has `bash` and the permission machinery — launches it.
- The reviewer sees the **whole final message** (16 k chars, more than any real report) and is told it is
  *both* a claim and a deliverable. Two bugs lived here: the answer was clipped to 4 000 chars while
  30 000 chars of file content were allowed — so a long report naming the URL to open at character 5 000
  was invisible, and the gate then correctly reported the URL as missing — and the prompt framed the
  message purely as an untrustworthy claim, so anything the user asked to be **told** (a URL, a command,
  a port, an answer) was discounted for not being in the files. Now: information owed to the user counts
  as delivered when it is in the message; claims about work owed to the repo are still checked against
  the evidence.
- **Review** (`qa/review.ts`) → `{verdict, summary, issues[]}`. **Long investigation, short answer**:
  ≤2-sentence summary, every issue naming a file and a fix, because the next reader is the agent doing
  the repair. Failing is expensive on a shared GPU, so it must be earned — no style preference, nothing
  invisible in the artifacts or evidence, no scope the user never asked for.
- **Fail** → issues pushed back as a system turn and the round budget rewound; the agent fixes and
  reports again, and pass 2 reviews the repair.

Bounded by construction: `qaMaxPasses` hard-caps the loop, and an LLM failure yields `unknown`, which
never blocks the user — a QA gate that can hold a finished answer hostage would be a worse bug than the
ones it catches. Every verdict is appended to the session record as it happens.

Two exclusions worth knowing: the git snapshot uses `-unormal` (on a tree with stale backup
directories, `-uall` enumerates thousands of files, twice per turn) and only real files reach the judge,
because a collapsed untracked *directory* described as a file would be reported as "MISSING (deleted?)"
— a fact that is simply false. `ayin-plan-*.md` is excluded too: the plan is an input to the change, not
an artifact of it. The port probe skips the port derived from `llmBaseUrl()`, so it can never poke the
model gateway.

**Config** (`prompts.json` → `config`): `qaMaxPasses`, `qaMinAnswerChars`, `pollMinIntervalMs`,
`pollMaxPerTurn`, `planMinChars`, `planExploreCalls`, `planRepairPasses`. **Prompts** (editable `.txt`
files, see the
Prompts section): `ayin/qaCriteria`, `ayin/qaReview`, `ayin/planTriage`, `ayin/planDocument`, the six
`qa/baseline*` criteria, and `plan/*`. **Env:** `AYIN_QA=0|1`, `AYIN_PLAN=0|1` (`0` kills, `1` forces
the session toggle on — the only way to exercise either gate headlessly),
`AYIN_PLAN_GRAPH=0` (the prose document instead of the default actionable plan), `AYIN_PLAN_DIR`,
`AYIN_PLAN_SCAFFOLD=0` (a new project is planned from the request alone: no type template, no template
deliverables — `planExecutorForPlan` in `plan/index.ts`; the `scaffold` tool is unaffected),
`AYIN_QA_PORT`, `AYIN_QA_PORT_DENY`.

### Every message carries its token cost — the server's count, never an estimate

Ollama returns `prompt_eval_count` and `eval_count` on every reply; OpenAI returns `usage`. ayin parsed
all of it away at four places, and the gateway it actually talks to (`POST /api/generate`) answered
`{content}` alone, so nothing downstream could say what a turn cost. It now flows: transport (`onUsage`,
a callback for the same reason `onToolCalls` is one — the contract stays messages → text) → provider
(`GenerateResult.usage`) → `manager.recordUsage` → a hook the UI subscribes to (nothing under `llm/` may
import the screen).

- **A reply is labelled with the call that produced it** — `8.9k in · 41 out`, the whole prompt the model
  read and what it generated.
- **A tool result is labelled with what it added to the prompt** — `+2.1k tok into the prompt`, measured
  one round later as `in(n) − in(n−1) − out(n−1)`. Between two rounds the prompt gains exactly the model's
  previous reply (known exactly) and what ayin appended, so subtracting the reply leaves the price of the
  tool result **in the tokenizer of the model that read it**, without shipping a tokenizer or spending a
  second call to count. A shrunk prompt (trimmed or compacted window) prints nothing: the subtraction no
  longer describes an addition, and a wrong number is worse than none.
- **The label waits for the message it belongs to.** Usage arrives when `generate` resolves, which is
  before the reply is parsed and printed — the first version walked backwards from the end, found the
  previous round's tool card, and left every answer unpriced. Visible the first time it was painted in a
  real terminal, which is why it is painted.
- **A sub-call prices nothing.** A connector's inner loop, the critic, explore, a QA pass — their prompts
  are their own, not this turn's plus a tool result, and they print no message for a label to land on.
  Only a round (`setLlmPurpose('round N · …')`) advances the baseline or shows a price; the rest is in the
  log.
- **Absent means absent.** A provider or endpoint that reports nothing produces no line — "not reported"
  has to stay distinguishable from zero, and characters ÷ 4 would be a guess wearing a precise costume.

Gate: `npm run check:cost` — the arithmetic as a pure function (`computeUsage`), plus the four providers
and the placement rules.

## `/code-review` (`src/codereview/`) — a stronger model reviews, ayin fixes

`/code-review [ref] [ticket, link or note]` collects the change and what was asked for, has Claude Code
review it headless, prints the review, and starts a turn in which ayin fixes what holds up.

**Only the operator starts it.** There is no tool for the model. It sends code to a hosted service, also
from a session set to `/model local`: typing the command is the consent, and what is sent is printed first.

| Part | What it does |
|---|---|
| `scope.ts` | The branch's own commits (those no OTHER branch has; a shared branch is compared with its remote copy; a merged main is left out) plus everything uncommitted. A ref replaces that base. Files that hold credentials by name (`SECRET_FILES`) are excluded, tracked or not. Rule files: `CLAUDE.md`, `AGENTS.md`, `AGENT.md`, `BUGBOT.md`, `.ayin/ayin.md`, at the root and in every directory above a changed file |
| `specs.ts` | Ticket keys from the command, the session's messages, the branch and the commits: the whole ticket, its parent, and the Confluence pages they link to, read with the `/jira-auth` login. Documents named by path (`.md .txt .pdf .png .jpg`). Whatever could not be read is named to Claude and to the operator |
| `claude.ts` | `claude -p --restricted --strict-mcp-config --tools Read,Grep,Glob`, prompt on stdin, answer held to a JSON schema. No shell, no writes, no web, no connectors, files limited to the repository |
| `index.ts` | The operator's messages (first and newest whole, up to 60k characters), ayin's last report marked as claims to check, the prompt, the printed review |

- **Ayin reads the ticket, not Claude.** With the account's connectors loaded, one small question was
  priced at $3.45; without them, $0.05.
- **The credential goes to the configured site only.** A page link comes out of a ticket or a chat, so
  its host is compared before anything is sent (`connectors/confluence/page.ts`).
- **The review enters the window whole** (60k characters, not a tool result's limit), and the fixing
  message names the saved file for a window that cannot hold it.
- **The fixing turn is an ordinary task**: every finding is checked against the code first, wrong ones are
  left with the evidence, questions go to the operator. No must-fix, should-fix or unmet requirement means
  no turn. Messages typed during the review join it.
- Everything is kept in `.ayin/reports/code-review-<time>/`: `request.md`, `diff.patch`, the tickets and
  pages, `review.md`, `review.json`.
- There is no time limit. The status line shows what Claude is reading; Esc stops it.
- `/set code-review-model <name>` picks the Claude model (default `opus`).

Gate: `npm run check:codereview`, with a stand-in `claude`.

## The skeptic pass (`src/qa/skeptic.ts`) — the other question

The QA gate above asks **did this do what was asked**. This asks **how does it break anyway**. They
are not degrees of the same check, and a change can pass the first cleanly while failing the second
badly: it satisfied every criterion, it compiled, its tests were green, and the failure was never in
the request — it was in the blast radius.

`/skeptic` toggles it for the session, `/skepticthis <msg>` for one reply, `AYIN_SKEPTIC=1` arms it
headlessly. It fires on the same deterministic shape as QA (files changed this turn + the reply reads
like a completion report) with its own toggle on top, so it is useful on a turn where the gate is off.

### What it is given, and why that is the whole feature

Not "the changed files" — the judge already reads those. It gets **the diff plus the caller list**:

- the turn's diff, from `diff/collect.ts` and filtered to *this turn's* files (a shared checkout is
  full of other people's work; reviewing that would report failure modes in code the turn never
  wrote, with no way to tell which was which);
- **every other place in the repo that names what changed**, from `git grep` — the module's own name
  plus the symbols that appear in the turn's added and removed lines. Deterministic: no model decides
  what counts as a caller.

That second half is the difference between a reviewer having opinions about a file and a reviewer
seeing that three call sites pass one argument to a function that now takes two. Needles come from
the CHANGED lines rather than from everything a file exports, so a comment-only edit costs nothing
and a forty-export module does not become forty greps. Every budget (files, needles, hits, diff
chars) announces itself in the rendered text when it bites — a silent clip would hand the model a
partial repo it cannot know is partial, and "nothing else calls this" is exactly the wrong conclusion
to reach from a truncated list. A directory that is not a git repo yields no evidence and says so.

### It never blocks, and it says which half is guesswork

Findings are a card and a line in the session record. There is no verdict, no fix loop, no failed
gate — these are HYPOTHESES, some of them wrong, and the operator reading the card in the same second
is a better filter than another model round. Each finding carries a `sure` flag the model is asked
for explicitly, and the card sorts certain ones first: a list that presents eight guesses with the
same weight as one measured fact is a list people learn to skim, and then the real finding goes past
with the rest.

`skepticPass` never throws — everything, including the deterministic half, is inside its try. That
placement is not incidental: the first live run of this pass, pointed at its own diff, reported that
`blastRadius()` sat *outside* the try and that a finished turn could therefore be taken down by its
own pre-mortem. A function whose contract is "never throws" cannot rest on an audit of what it
happens to call today.

### On the model

It runs on the session's own model, like the QA judge, because that is the one door this repo has.
The strongest version spends a **different and cheaper** model — a second opinion is worth most when
it does not share the context that made the mistake — and the seam exists already
(`background.ts`'s `LaneTarget`, `/set-subagent-model`). That is the next step, not a shipped claim.

`tool/check-skeptic.mjs` (`npm run check:skeptic`) pins the evidence half against a real temp git
repo with real callers: the judged half is a model and cannot be pinned, but a caller list that
silently comes back empty would leave the pass reviewing a file instead of a change with nothing in
the output to say so.

## The clap — a cycle ends the turn (`src/lost.ts`)

**No budget lives here.** Not rounds, not money, not a clock — `finish()` remains the only way out.
This never counts how much work has been done, only whether the last stretch of it was the *same*
work. A run that keeps learning things runs forever, by design.

A **window** of the last 20 calls, and three scenarios — the shape is taken from OpenHands'
`StuckDetector`, whose thresholds are 4 / 3 / 3 / 6:

| scenario | fires at |
|---|---|
| the same call returned the same result | **4** times in the window |
| calls refused in a row | **3** |
| two calls alternating A-B-A-B | **6** turns |

**Why a window and not a streak — measured, and it cost a live run.** The first version fired only on
three consecutive *refusals*. That caught matplotlib-13989's first loop (28 copies of one command, 25
refusals in a row) and the restart worked: clean window, report delivered, correct diff intact. Then
the sober agent looped again and the clap never fired, because the second loop was made of **accepted**
calls — `9× git diff && pytest`, `9× pytest -x -q`, `4× pytest unequal_bins`, `3× git status && git diff`.
Each differs by a few bytes, so each returns new output, so the echo guard correctly allows every one.
Longest refusal streak in that phase: **one**. A streak counter cannot see a cycle.

Replaying the shipped detector over the real logs:

| run | calls | streak rule | window rule |
|---|---|---|---|
| 13989, before the restart | 18 | fired | clap at 17 |
| 13989, after the restart | 74 | **never** | **clap at 15** |
| 14623, never edited at all | 96 | never | **clap at 32** |

**Two deliberate departures from OpenHands.** Their `_event_eq` includes the event's `thought`, so a
model that varies its narration while issuing the identical tool call escapes their repeat scenario
entirely; ayin keys on the call and its result, never on the model's prose. And their oscillation
scenario compares observations too, which any test that prints a duration defeats — ayin's alternation
test keys on the **call alone**, because two calls taking turns six times is a cycle whether or not
their output wobbles.

**One clap per TURN, and a restart is a new turn.** A chain of restarts is not a budget being spent; it
is the same rule applying again to a fresh context, and the report carries `attempt N` so the next
agent knows earlier restarts did not break the pattern. `resetLost()` runs in `runAgent`,
`beginLostTurn()` in `runAgentTurn`.

**What happens:**

- **Interactive** — exit the turn with the report as the reply. There is an operator here; a restart
  they did not ask for is worth less than being told what it did and what it could not prove.
- **Headless** — write `ayin-lost-report.md`, then **restart in place**: `runAgentTurn` already clears
  the window, ledger, file views, echo table, skeptic state and subagents at its top, which is what
  "sober" means. Same process, so nothing depends on how ayin was launched — which matters inside a
  benchmark container where the parent command is not ours to re-issue. The new prompt is the original
  **plus the report**, so the next agent starts with something instead of from nothing.
- **Headless with a plan running** — the restart **resumes the plan; it does not plan again.**
  `carryPlanIntoRestart()` hands the turn's plan to the next `runPlan`, which returns it as is: no
  triage, no new document, and `progress.ts` keeps every phase's state, so phases that passed their
  confirm commands and review stay passed and the plan hold still holds on the open ones. Before this,
  the composed input (request + report, 28k characters) was triaged and planned from scratch — a run
  lost after two approved phases spent its next minutes replanning them, with the survey calling the
  existing project "greenfield". An ordinary next turn still plans afresh; only the relaunch carries.

**Two mandates, because "verify the fix" is an instruction about nothing when there is no fix:**

| | the next agent is told |
|---|---|
| an edit is on disk | the diff, the calls that went nowhere — verify it with one test run, then finish; if you cannot verify it, say so and finish anyway; do not re-derive it |
| the tree is clean | the dead ends — take a different route, make the edit or finish and state why the cause resists one |

**One clap per turn** (`clapsUsed()`). A second lost state after a sober restart is a task the model
cannot do, and a third context is not what fixes it. `resetLost()` runs in `runAgent`, never in
`runAgentTurn` — the relaunch re-enters the latter, and resetting the count there would licence an
unbounded chain of restarts.

`npm run check:lost` pins every threshold, the regression it exists for (four identical *accepted*
calls), a three-command cycle, the A-B-A-B case, that 60 rounds of genuinely different work never clap,
that a repeat scrolling out of the window is forgotten, the per-turn clap with chaining, and both
mandates.

### The diff, once, at the door

Taken from SWE-agent's `review_on_submit`: the first `finish()` with changes on disk **does not
finish**. It returns the complete `git diff` with a fixed checklist — every hunk is one you meant,
no test file modified, no scratch script left — and the loop continues. The next `finish()` is
honoured whatever the model says.

Why this and not more skeptic pass: the skeptic grants a reserve of *rounds* and invites the model to
go make an observation. That is right when an edit has just landed. It is wrong at the door, because a
licence to act is exactly what the failure mode abuses — 13989 answered it by running one verification
command 28 times. This is one message, `diffReviewShown` only ever goes true, and it cannot recurse.
Skipped entirely when nothing changed; the empty-handed exit has its own account. **Also skipped when it
cannot find anything** (`diff_review_skipped`): every check is about a change the model has not seen as a
diff, so when every changed file was landed by `str_replace` / `write_file` this run (each already
returned to the model as its own diff, `tree.ts#ayinWrote`) and none is a test path, the review would
be a ~45 s round repeating what was shown — measured four of four runs answered it with an unchanged
second `finish`. A file written by `bash` (a scratch script), or any test file, still brings it back.
The text is `prompts/ayin/diffReview.txt`. It protects existing tests from being bent until they pass, and nothing
more: it used to say "no test file is modified, revert it", and a run undid the tests it had been asked
to write. A hunk the run did not make is the operator's and stays.

**Two full views between edits** (`admit.ts`, `FULL_VIEWS_PER_EDIT`). A third `full_view` with no landed
edit since the last two is refused with `prompts/ayin/fullViewLimit.txt` — edit from the pinned view, or
read the one missing piece narrowly. Measured: models answered a full view with another, each a ~50 s
thinking round over material already in hand. Any landed `str_replace` / `write_file` resets the count.

## Tool-call format & parser (`parser.ts`)

ayin uses **text** tool-calls (no native function-calling API required):

```xml
<function=bash>
<parameter=command>
ls -la
</parameter>
</function>
```

Results are fed back as:

```xml
<tool_response>
total 48
drwxr-xr-x ...
</tool_response>
```

`parseResponseAll()` is intentionally lenient — it handles the canonical form, the HTML-attr
form (`<parameter name="x">`), Gemma's fused-tag variant, and JSON-in-`<tool_call>` — and
returns every call in order. That tolerance is what lets one parser serve multiple model
families.

## Tools (`tools.ts`, `tools/`)

Each tool is `{ name, description, parameters, execute }`; the model calls it by its unique
name. **Core** (no external deps): `read_file`, `list_dir`, `grep` (ripgrep from `@vscode/ripgrep`, else `rg` on
PATH, else system grep), `find_files`, `write_file`,
`str_replace`, `rename`, `bash`, `explore`, `status`. **Optional integrations** (inert unless
configured): `diagram`, `web_search`, `jira`, `jira_ticket`, `jira_auth`. See the README table.

### The I/O surface is sized from the TRANSCRIPTS, not from taste

`bash` went from 5% of all tool calls to **20%** — measured across 483 recorded sessions and 5158 calls —
and **573 of its 826 recent calls (69%) were work a tool could have done**: `ls` 177, `grep -r` 149,
`cd X && …` 126, `find` 76, `mkdir -p` 58, `cat`/`head`/`tail` 65, `wc -l` 19. A second agent's transcript
said it louder: 55% of its shell commands contained `grep`, **97% of those piped** (1195 into another grep,
1081 into `head`), with a flag histogram of `-n` 910 · `-vE` 816 · `-c` 297 · `-o` 234 · `-l` 44.

The lesson is not "the model is lazy". **A tool that cannot express what a shell one-liner expresses does
not get used — it gets worked around, and the workaround is unbounded output through a general shell.** So
each of those numbers became a parameter:

- **`list_dir` is new** — there was no tool for the single most common shell command in the corpus. Names,
  dir/file, size and *how long ago each changed* (the mtime is what "which of these did the run touch"
  needs), directories first, bounded, and it says when it truncated. `recursive=true` goes one level in and
  never into `node_modules`/`Library`/`dist`.
- **`grep` gains `exclude` (the second grep of a pipe), `invert`, `count`, `only_matching` and
  `max_matches` (the `| head -N`)** — and its description now says RECURSIVE, which is why 149 calls went
  to the shell for something this tool already did. Counting drops the `path:0` lines grep prints, because
  a zero is not an answer.
- **`bash` gains `cwd`** — 126 calls were a `cd X && …` prefix, and a bare `cd X` accomplishes nothing at
  all because the shell exits. A missing `cwd` is REFUSED rather than falling back to the session root: a
  build run in the wrong tree looks like success.
- **`read_file` gains `tail`** and now reports the line count and size on EVERY read — a `wc -l` is never
  its own call, and "show me the end of the log" no longer costs a read to learn the length plus a second
  read from a computed offset.
- **`find_files` gains `max_depth`, `modified_since` ("2h", "3d") and `exclude`** — the three reasons a
  shell `find` was still needed.

Left in `bash` deliberately: `docker`, `dotnet`, `npm`, `which` — that is what a shell is
for. Gate: `npm run check:io`, which asserts each parameter against the number that produced it.

### `rename` — the language-split tool (`src/tools/rename/`)

A rename is not an edit, it is N edits that must all land: the declaration, every reference, and in some
languages the FILE NAME and a serialization annotation. `str_replace` renames what the agent has read and
misses the call in the file it never opened; `sed` matches inside `FooBar`, inside strings and inside
comments. So it is its own tool, with the same shape every language split in this repo uses — an abstract
`RenameLanguage` (base.ts) holding the scanning, and one subclass per language registered in a `LANGUAGES`
array, exactly like `entangle`'s `SurfaceLanguage`.

**The base owns what must not be got wrong twice.** Word boundaries (`Foo` must not touch `FooBar`), a
string/comment scanner (a `"` inside a comment is not a string), back-to-front application so earlier
edits cannot shift later offsets, and one write per file so a crash leaves whole files. Strings and
comments are left alone AND REPORTED: a name in a string is often a registry key or a reflection lookup,
and that is precisely the reference a rename breaks with no compiler error anywhere.

**Subclasses own the traps.** `csharp.ts`: a MonoBehaviour class is renamed WITH its file, because Unity
binds a component by file name and says nothing when they disagree — and its `.meta` moves with it,
contents untouched, since the GUID inside is what every prefab and scene points at. A renamed SERIALIZED
field gets `[UnityEngine.Serialization.FormerlySerializedAs("old")]`, because the old name is the key the
value is stored under in every asset; without it Unity finds nothing and silently substitutes the default,
losing whatever a designer set. Verbatim strings (`@"..."`) get their own scanner — treating `\` as an
escape there swallows the terminator and hides real references behind one giant "string".
`typescript.ts`: object shorthand `{ Foo }` is a KEY as well as a value, so it is expanded before the
generic pass (`beforeRewrite`) and restored after (`afterRewrite`) — the value follows the symbol, the key
does not. Import/export clauses are excluded from that expansion, because `import { Foo }` binds a name
and `import { Foo: To }` is not TypeScript at all.

**Refusals come first**, before anything is written: a keyword, an invalid identifier, renaming to itself,
or a new name already declared in that file (a merge, not a rename — and it compiles). `dry_run` produces
the whole plan and writes nothing. Gate: `npm run check:rename` — 39 assertions against real trees in the
temp dir, each one a way to corrupt a repo silently.

### A tool may own a slash command (`Tool.slash`)

A tool declaring `slash: { command, param, usage }` is invoked **directly** by that command, bypassing
the model's choice of tool: `/jira what is still open on me?` runs the `jira` tool with
`question=<the rest of the line>`.

The model choosing the tool is the right default and stays the default. But a **connector** (below) is
not a step in a plan — it *is* the answer, and letting the outer loop pick it costs two full rounds
whose only content is relaying text into a tool the operator already named by typing the command.

- The **tool** declares the command, not a central list — the registry is a directory, so a list would
  reintroduce the shared file discovery removed, and an installed third-party tool could never appear
  in it. `/help` lists tool-owned commands from the registry.
- Two tools claiming one command is **refused**, like a duplicate tool name: load order is not an
  answer an operator can reason about.
- A slash param that is **not required** may be invoked bare — that is how `/jira-auth` alone reports
  status instead of printing usage.
- The turn is written into the agent's conversation window (`recordSlashTurn`), so a follow-up like
  "which of those is blocked?" reaches a model that actually saw the tickets.

**`/grep <regex>`** is the same mechanism on a non-connector: the operator gets ayin's ranked search —
first-party code over vendored, the right file kind first per project type, `.git`/`node_modules`/
`dist`/`__pycache__` pruned — without spending a round asking the model to run it. The argument is the
**pattern**, taken as the whole rest of the line so a regex with spaces survives; `path` is pinned to
`.` by `defaults`, because "grep this project" is what typing it means. `overlay: true` — dozens of
`path:line:text` rows in the chat scroll the conversation away and cannot be paged back.

### Connectors (`src/tools/connectors/`)

A connector is a tool whose `execute` is **its own agentic loop** against a service API. The operator
asks in plain words; the connector decides how much of the service it must read. The outer agent spends
no rounds on the service's mechanics and never composes a query language.

**`jira`** — the operator's **current sprint** as context, plus **any ticket by key**:

- The sprint list is a property of the **query** (`assignee = currentUser() AND sprint IN openSprints()`),
  fetched **once, up front**: most questions about a sprint are answered by the list of tickets in it, so
  the common case is a single LLM call and every later round shares one frame of reference.
- **A ticket key in the question is an ADDRESS, and is read before the board is.** `PROJ-1234` anywhere in
  the question is fetched directly — one GET on the issue — whatever the sprint holds, and `open KEY` is
  never refused for being off the board. The sprint used to be the gate: keys were matched against what
  the board returned, an off-board key was refused with the board's contents, and an EMPTY board returned
  "nothing assigned to you" while holding a question that named a specific ticket. The tickets a coding
  agent needs are mostly closed, someone else's, or two releases old. Jira decides whether a key
  resolves; a 404 is the answer.
- **A bare number still needs the board**, and only for disambiguation: `13804` names a ticket but not a
  project, so it resolves only when exactly one sprint key ends in it. Inventing the prefix would fetch a
  different ticket that exists — a wrong answer shaped exactly like a right one.
- The sprint failing to load is **not fatal** once a named ticket is in hand; the board is context, never
  permission.
- The inner protocol is **one line** (`open KEY` / `answer <text>`). A small local model asked for JSON
  mid-reasoning produces malformed JSON far more often than a wrong verb. An unmarked reply is taken as
  the answer rather than spending a round correcting protocol.
- **Cloud and Data Center are detected, not configured** — the endpoint version and the body format (ADF
  document tree vs plain text) are both discoverable on the first call. ADF is flattened to text before
  any model sees it. **Search and issue-by-key learn their flavour SEPARATELY** (`/rest/api/3/search/jql`
  vs `/rest/api/2/search`; `/rest/api/{3,2}/issue/{key}`): one flag for both meant a by-key fetch read a
  value only a search could set — so the first call of a headless run guessed Cloud and, on Data Center,
  404'd with a message that read as "no such ticket". The search-learned flavour is now only a hint about
  which to try first, never written back.
- Descriptions and comments are **clipped head-and-tail** with the omission stated.

**`jira_ticket`** — the same ticket, with **no model and no loop**: one parameter (`key`), one GET,
description + comments + status. It exists because `jira` is `slashOnly` (its `execute` is an agentic
loop, which an agent must not pay for mid-turn) and nothing replaced it, so a headless run could not read
the ticket its own task named — it worked from the operator's paraphrase or shelled out to `curl`.
Reading a ticket whose key you already have needs no reasoning. A bare number is **refused**, naming the
missing prefix. Gate: `npm run check:jira`.

**`jira_auth`** — fills the credential file from whatever the operator pasted:

- **Deterministic first, model second.** A regex pass handles the ordinary paste; only a blob it cannot
  resolve reaches the LLM, so the common case cannot be hallucinated. The token has no reliable syntax,
  so it is found by **elimination** — the longest secret-shaped run that is not the email, the host, or
  a date.
- **Rotation is the common case.** A paste containing only a new token **merges** over the stored
  credential, because the token expires every few weeks and the site does not.
- **Never writes an unverified credential** — the file lands only after the token authenticates against
  the site. A stored-but-wrong credential fails later, elsewhere, as a 401 with no memory of where it
  came from.
- Credentials live in **`~/.ayin-cli/jira.env`** (`KEY=value`, chmod 0600, written atomically), not in
  `prompts.json`: this secret expires, so an operator edits it by hand, and a secret beside
  prompt-tuning numbers is one that gets pasted into a bug report by accident. **Env wins** over the
  file, for CI. `JIRA_EMAIL` present selects Basic (Cloud); absent selects Bearer (a Server/DC personal
  access token) — one question the operator's own credential already answers.
- `JIRA_TOKEN_EXPIRES` is the operator's own note, and is **advisory**: within 7 days every `jira`
  answer carries a warning line. The server remains the authority on whether a token works, so a wrong
  note never blocks a call that would have succeeded.

**`sentry`** — scoped to **unresolved issues in the operator's organization**, last 14 days, ranked by
frequency. Same loop shape as `jira`; three things are specific to it:

- **The org slug is part of the credential, not a setting.** Every read endpoint is
  `/organizations/{org}/…`, and a correctly-scoped token gets **403** from `/organizations/` — measured
  against a real token — so ayin cannot discover it. `/sentry-auth` parses it from the paste (a Sentry
  URL carries it as a subdomain or an `/organizations/<slug>/` path) and verification runs the **same
  issue query the connector uses**, so "verified" means "what you are about to do works". Verifying
  against `/organizations/` would reject exactly the narrowly-scoped tokens this is designed for.
- **A logged error is not a crash.** An SDK reporting logged errors (a Unity game's logger, say)
  produces events with no exception and no stacktrace at all — measured: 12 of the top issues in a real
  org had zero frames. For those the **breadcrumb trail** is the whole story, so `open` returns the last
  10 crumbs (the tail, nearest the failure) when there is no stack, and says which it is showing.
- **Events are reduced before any model sees them.** A single Sentry event can carry hundreds of frames
  plus every request header; `in_app` frames are kept ahead of library noise, and every omission is
  stated in the output rather than silently truncated.

**`slack`** — the operator's own Slack, read-only on a **user token**, over `search` / `read` /
`thread` / `channels` / `user` / `call` instead of jira/sentry's single `open`:

- **A user token (`xoxp-`) is required, and refused twice if it is not one.** A bot token (`xoxb-`)
  gets `not_allowed_token_type` from `search.messages` and only sees channels it was invited into, so
  it cannot answer the question this connector exists for. `/slack-auth` refuses it by prefix, before
  any network call; the client refuses it again at query time, in case one was set directly.
- **Six verbs, not one generic `slack_call({method, params})`.** The generic version works — Slack's
  surface is small enough to compose — but it pays for an API reference in the prompt on every
  question and makes the model learn Slack's vocabulary before it can ask anything. `search` needs no
  schema; `read <channel>` needs no explanation of what a "conversation" is. `call` still exists as
  the allowlisted escape hatch for a read method none of the five wrap (`reactions.get`, `team.info`).
- **`search` first, always.** It is the only verb that finds a topic without already knowing a
  channel. A hit carries a channel id and a `ts`; `read` (with `latest=<that ts>`) reads what
  surrounded it, `thread` (with the PARENT `ts`) reads the replies under it.
- **Slack answers HTTP 200 with `{ok:false, error}` for nearly every failure, a revoked token
  included.** Checking only the HTTP status reports a dead token as "no results" — indistinguishable
  from a true negative, the worst failure shape for a search tool. `missing_scope` names the scope and
  says the app must be reinstalled (a token never gains a scope on its own); `invalid_auth` /
  `token_revoked` / `account_inactive` say the token is dead; HTTP 429 reports the retry-after value.
- **Wire format is decoded before anything sees it.** `<@U…>` mentions (resolved from BOTH message
  authors and every id mentioned inside the text — authors alone leaves a ping reading as a raw id),
  `<!here>`/`<!channel>`/`<!subteam^…>`, `<#C…|name>` (ids can be `C`, `G` or `D`, not only `C`),
  `<url|label>`, and HTML entities.
- **`conversations.history` (newest-first) and `conversations.replies` (oldest-first) are both sorted
  ascending by numeric `ts`**, never `.reverse()`d — that fixes one endpoint and presents the other
  backwards. `ts` is the message id and travels verbatim beside its readable time.
- **A cursor or a next-page hint is on the FIRST line of a rendered block, never the last.** A block
  gets truncated for the prompt when it runs long, and truncation eats the end first — a trailing
  cursor is exactly what it would eat, ending pagination at page one silently.
- Gate: `npm run check:slack` — the allowlist, the failure mapping, the wire decoding, the ordering,
  and the cursor-in-header rule, all offline against a stubbed `fetch`.

### The connector loops end in a forced answer

Bounded evidence, then a mandatory answer — enforced by the loop, not requested in the prompt:

- The last round, a **repeated** command (the tool-guard rule: a second identical call is a stall, not
  thoroughness), or the connector's own action budget spent (**two** issues opened for jira/sentry,
  **five** verb calls for slack) → the gathering phase ends.
- The answer-only round uses a **different prompt containing no protocol at all**. Telling the model
  `open` was unavailable did not stop it: the word was in the operator's own question ("open the top
  issue and tell me…") and it was **mirroring, not choosing** — measured as three rounds of `open` with
  the answer already in context. A prompt that mentions no commands has nothing to mirror.
- If it still will not summarise, the connector returns **what it read** rather than "could not settle
  on an answer" — the data is what the operator wanted, and discarding it because the model went quiet
  is the worst of both.

`/explain`'s ticket validation (`src/jira.ts`) goes through this connector too, so a fresh clone can
validate a `PROJECT-123`-shaped string in a commit message. It is **not** sprint-scoped — those keys
come out of git history and are usually old — but it is capped and self-validating: only keys that
resolve to a real issue come back. Unconfigured is an honest gap in the evidence, never an error.

- **`str_replace`** is the preferred edit tool — a single-unique-match find/replace that
  touches only the targeted block. `write_file` is for new files / deliberate full rewrites
  (regenerating a large file from memory risks dropping content). A miss is **diagnosed**, not merely
  reported: CRLF-vs-LF, whitespace-only difference (with the line the text starts on), or first-line
  match plus what the file actually says there. "old_str not found" is almost never a wrong location.

### Read before you edit, read back after — enforced (`src/tools/readGuard.ts`)

`str_replace` and `write_file` **refuse** to change an existing file the process has not read, and both
**read the file back off the disk** before reporting success.

The failure this closes is invisible from the outside. "old_str not found" is indistinguishable from a
quoting mistake, so a model that has not actually read the file retries with looser context until
something matches — and returns a clean, plausible diff for an edit in the wrong place. `edit-truth.ts`
already diagnosed this ("repeated misses on ONE file mean the model is editing text it has not read");
this enforces the diagnosis instead of only reporting it.

**The check is on LINE RANGES, not paths.** `read_file` returns at most 800 lines, so "I read this file"
can be true of a 1000-line file while the edit lands at line 950 in the part that never came back. A
path-level guard passes that; this one refuses it and names the line. `str_replace` already locates its
match before writing, so the line number costs nothing.

| Case | Result |
|---|---|
| Edit an existing file never read | refused — names the file and the tool to use |
| Edit at a line outside what was returned | refused — "you have seen lines 1-800 (the file has 1000)" |
| Edit after the file changed on disk | refused as stale — size+mtime compared against the read |
| `write_file` over a file read only in part | refused — this is the `N lines GONE` banner, enforced instead of printed after the fact |
| **Create** a new file | allowed, no read required — there is nothing to have read |
| A second edit to the same file | allowed — the read-back already re-armed the guard |
| File seen whole in `bash` output (`cat f`) | counts as a whole-file read — only when the file is named in the command and its full text appears verbatim in the result the model received |
| Lines seen in `grep`/`bash` hits (`path:N:text`, `path-N-text`) | each line counts as read — only when `text` equals line N on disk |
| Any successful write | result carries `read back from disk: N B, byte-identical` |
| A `.cs` write in a Unity project | also names what the text proves will not compile (`syntax/csharp-notes.ts`, below) |

Both tools return the refusal as an `Error:` string rather than throwing, which is the contract
`edit-truth.ts` reads to count an attempt as not-landed. The holes in the rule are as deliberate as the
rule: a guard that fires on correct behaviour is one the next person deletes wholesale, taking the real
check with it. The single exemption is `waiveReadOnce`, used only by the headless CTA force-write in
`agent/endings.ts`, where a refusal would mean the run delivers nothing at all — one path, consumed on use, and
the read-back still applies.

**C# notes** (`syntax/csharp-notes.ts`). Without the editor installed nothing compiles a Unity project, and one
session handed over five compile errors as finished work. Four kinds need no compiler: a type of the project
that no `using` reaches, a MonoBehaviour or ScriptableObject in a file of another name, a field initializer in
a struct, and the remaining uses of a method whose parameters changed. They are appended to the result of
`write_file` and `str_replace`; the write has landed, since half a change is normally broken until the other
half exists. Only what the edit introduced is reported: a name the file already used compiled before, and the
regexes cannot tell a library type from a project type of the same name. Extension methods, overloads and
anything else that needs types resolved are not covered.

`npm run check:readguard` asserts every row above against the real tools in a temp directory.

### Read windows slide (`src/tools/readWindow.ts`)

`read_file` caps at `READ_MAX_LINES` (800), and for a big file the first 800 lines are almost never the
answer — they are imports. Four ways to pick a window, in priority order:

| | Window |
|---|---|
| `tail=N` | the last N lines, verbatim |
| `around=N` | a **focused** window centred on line N (default 100 lines, `limit=` widens it) — paste a `grep` hit straight in |
| `offset=N` | starts exactly at line N |
| *nothing* | the next part **not yet read**, sliding forward |

**The slide is the important one.** A second param-free read used to return the same top-of-file slice,
so it was a wasted round; it now moves to the first unread region (with `SLIDE_OVERLAP` lines of overlap
so a construct straddling the boundary survives) and says `— slid past what you already read (1-800)`.
Coverage comes from `readGuard`, which already records exactly which spans were returned, and is
discarded when the file changed underneath — stale spans would slide past lines that were never seen.

**The footer reports the complement**, not the tail: `(unread: 801-982 — 182 of 1004 lines …)`. The old
"N more lines" was simply wrong after one slide, telling a model that had read 1-800 and 801-1000 of a
2000-line file that 1000 lines remained, with no hint that 1-800 was behind it.

It is `readWindow.ts`, not `window.ts`: in this repo "the window" already means the CONTEXT window
(`trimToContext`, guarded by `tool/check-window.mjs` for KV-cache headroom). Two unrelated things with one
name is how the wrong file gets edited — which is exactly what happened while building this.

**Windows snap to a structural break** (`snapEnd`, `snapStart`) so a window does not end mid-function.
Language-agnostic on purpose: a blank line separates constructs everywhere, a bracket alone at column 0
closes one — no parser, no per-language table. The candidate is chosen by **distance**, with a blank line
preferred over a bracket only at comparable range; ranking by quality alone shrank a window seven lines
to reach a blank when a bracket sat one line ahead.

`around` defaults small deliberately. Sized at the full cap, `around=1003` of a 1004-line file returned
lines 205-1004 — correct arithmetic, 800 lines of context to show one constant, and on a live run the
model immediately followed it with a narrower read.

`npm run check:readwindow` pins the arithmetic at its edges (line 1, line `total`, a window wider than the
file) plus the slide, the no-slide-when-changed case, and the focused default.

### A file too big for the window is answered as STRUCTURE (`src/tools/skeleton.ts`, `expand_method`)

Every window above is a **byte** window. For a file past the cap they all say the same thing — here is
a slice, here is how much you did not get — and the only move left is to guess the next offset.
Measured on matplotlib-14623: **27 reads of one 2,300-line file in 42 minutes**, circling three
neighbourhoods (940-1046, 1876, 1990-2154), never editing. What it was hunting — which class declares
`set_view_interval`, and where — is one line of a skeleton.

So a **param-free first read of a file over the cap** returns structure instead of text:

```
axis.py — 2487 lines, too big for one window. Structure only, no bodies:

class Axis  line 679
  fields: major, minor, axes, isDefault_label, …
  def set_view_interval(self, vmin, vmax, ignore=False)   955-968
  def set_default_intervals(self)   1013-1025
      assigns _view_interval · calls martist.Artist.set_clip_path

For a body: expand_method(path=axis.py, method=Class.method).
```

305 lines standing in for 2,487, and the model picks a **body** rather than an offset.

- **Structure comes from `SurfaceLanguage`** through the `structure` delegate on the tool runtime — so
  it is per-repo-type by construction, and `tools/` still imports nothing outside `tools/`.
- **`assigns` is syntactic, and is not called `modifies`.** It sees `self.x = …` and, deliberately, the
  whole chain in `self.axes.dataLim.intervalx = …` — collapsing that to `axes` would say the opposite
  of what happened. It is blind to mutation through a call, which is why the `calls` line sits beside
  it: read the two together or not at all.
- **`calls` lists the edges that LEAVE the file.** `self._get_tick(...)` is two lines down in the same
  skeleton; `np.floor(...)` and `axes.transAxes.transform(...)` cannot be followed without another file.
- **Three tiers** — full, then signatures-only, then names — so a file whose skeleton itself overflows
  degrades instead of truncating, and the header says which tier came back.
- **No line numbers, no skeleton.** A language that records declarations but not their extent yields a
  map with no coordinates, and every `expand_method` against it would refuse. Python records ranges;
  the other three do not yet, and their files take the byte window exactly as before.

**`expand_method(path, method)` returns one body**, its line range, and its facts. Two rules:

- **Ambiguity is refused, never resolved by order.** `axis.py` declares `get_view_interval` on four
  classes. Returning the first hands over `Tick`'s when the model meant `XAxis`'s — a plausible-looking
  override, an edit in the wrong class, and nothing on screen to say why. A bare name matching several
  is refused with the list; `XAxis.get_view_interval` is accepted.
- **It registers the lines it showed** (`recordRead`). Without that, `readGuard` refuses the edit that
  follows — a skeleton returns line *numbers*, never lines — and its recovery advice is
  `read_file around=1876`, which is the byte-paging loop this replaces, restored by the tool meant to
  replace it. Verified end to end: the same `str_replace` is refused after a skeleton alone and lands
  after `expand_method`.

`expand_method` is in `WORK_TOOLS`: a headless turn holding a map, told to use a tool that is not in
its catalogue, has nothing to do but go back to guessing offsets.

### The base tools tell the truth about their own limits

A tool that quietly returns less than it was asked for is worse than one that fails: the model treats
the fragment as the whole and reasons confidently from it. So every bound is stated in the result.

| Tool | Bound | What the result says |
|---|---|---|
| `read_file` | 800 lines/call | `(lines A-B of N)` + `(K more lines — continue with offset=B+1)`. `offset` is a **1-based line number**, so a `grep` hit pastes straight in. A binary file is named, not decoded. |
| `bash` | 120 s, 256 KB (`timeout_seconds`, max 900) | `TIMED OUT … this output is PARTIAL` and how to background it; `output truncated at 256 KB`. Before this a foreground server hung the turn forever — nothing cancels a tool in headless, where no human is watching. |
| `grep` | 50 matches (scaled by `context`) | `(N matches)` / `(N files)` / `(N lines incl. context)`, or `showing the first N — there are MORE`. A miss says the **pattern** missed, not that the code is absent. |
| `find_files` | 30 files | `(N files)` or `showing the first N`; hits are **ranked** (exact basename, prefix, shallowest path) rather than left in traversal order. |
- **`jira`** (`jira.ts`) — a thin CONSUMER of a backend's `jira` resource
  (`backend/src/resources/jira.ts`), not a Jira API caller. **This is a deliberate architectural
  collapse**: ayin used to hold its own credentials in a config file and call the Jira REST API
  directly (a second, independent implementation from the backend's own `connectors/jira.ts`); both
  now go through the one `jira` resource, the same "one door" shape already used for the `llm` resource
  — `POST {backend}/resource/jira {op, params}` (`resourceOp`, mirroring `llm/providers/resource.ts`'s
  exact fetch shape). ayin holds NO Jira credential of any kind. Ops: `currentSprint` / `ticket` /
  `tickets` (batch, self-validating) / `comments` / `epics` / `search` (free text — the backend runs
  an agentic JQL-writing loop, never handed to ayin's own model to guess at). `jiraTickets(keys)` is
  the batch op `/explain` calls for ticket-candidate validation.
  - **Credential setup moved to the backend**: the backend's own credential setup
    (`backend/src/status/jiraAuthCli.ts`) validates a candidate token against the live API BEFORE
    writing it to the backend's own env file — same discipline the removed `ayin jira` command used,
    just relocated to where the credential actually lives and is actually used. A restart of the
    backend is required to pick up a change (`config.jira` is read from the env file once at process
    start, systemd's `EnvironmentFile`), which the command says plainly rather than pretending live.
  - **Forgot to add `jira` to `NO_TUI_COMMANDS` while it briefly existed as `ayin jira`** — a real bug
    caught by testing, not review: without it, a non-`-p` invocation still constructs a real blessed
    screen at module-load time (`ui/screen.ts`'s `HEADLESS ? noopScreen() : blessed.screen(...)`,
    decided once and memoized before `main()` even runs), leaking teardown escape codes into plain
    stdout. Diagnosed by comparing byte-for-byte against `ayin update`/`ayin version` (both already in
    the set, both clean). The command itself no longer exists in ayin (see above), but the fix stayed
    relevant enough to note: any future top-level ayin subcommand needs the same registration.
- **Auto-research grounding** (`agent/task.ts#runResearch`): near-deterministic — if the prompt contains
  `grounded`/`citing`/`citation`/`research`, ayin runs a `web_search` BEFORE the base LLM call and
  **pre-prompts the result into the turn** (a `<research-grounding>` block in the system context), so
  the answer is grounded + cited, **scientific methods first, then practical/household**, tailored to
  the user's stack. **Hosted sessions only**: on a local model nothing is searched before the model asks,
  because the query is built from the request. The search query is LLM-formulated from the prompt + the user's stack, read from
  the **`SYSTEM_INFO`** env var. That ships **empty** — a stack is environment-specific, and the baked
  default that used to be here published one operator's hardware inventory to every install (public-repo
  rule, `CLAUDE.md` §4). Unset → the prompts interpolate `unspecified` and the answer is simply not
  stack-tailored. Opt out entirely with `AYIN_RESEARCH=0`.
- **`diagram`** (`tools/diagram.ts`) — a **validated** PlantUML generator with its own repair loop,
  plus the **auto-diagram trigger** (`agent.ts#runDiagram`), the same shape as auto-research: the
  phrases `diagram`/`visualise`/`puml`/`flowchart`/`explain better`/`don't understand`/`unclear`/
  `confused`/`draw` run the diagram pass BEFORE the base call and pre-prompt a `<diagram>` block, so
  the answer is written around a picture that already exists instead of promising one. `AYIN_DIAGRAM=0`
  opts out. The user's words go to the tool **verbatim** as the subject — no paraphrasing LLM call,
  because every call queues on one shared GPU slot and the loop may already cost 1-4 rounds.
  - **Why a loop:** models get PlantUML syntax wrong often enough that one-shot generation mostly
    writes broken files. Each round is validated by the real renderer — `plantuml -syntax` on stdin,
    which answers `ERROR / <line> / <message>` or `<TYPE> / (<n> participants)` — and the error is fed
    back verbatim for repair (max 4 rounds). **The validator is the ground truth**, so success is
    never reported for a file that won't render; a diagram that won't converge is saved as
    `*.invalid.puml` with the error in a comment.
  - **The renderer's version is therefore part of the contract.** Ground truth that is six years old
    rejects valid modern source, and the loop cannot tell "you wrote it wrong" from "my parser is
    too old" — it just spends its four rounds. Ubuntu 24.04's package is 1.2020.2 and fails on
    `!theme plain` (measured: `ERROR / 1 / Syntax Error?` on the distro build, `SEQUENCE` on 1.2026.6),
    so a current release jar shadowing the distro binary on `PATH` — or `AYIN_PUML_BIN` pointed at one —
    is the supported setup. The `-syntax` contract this parser depends on is unchanged between those
    versions (`ERROR/line/message` vs `TYPE/summary`, rc 200 vs 0), and startup stays ~0.15 s for
    `-version`, ~0.26 s for `-syntax`, ~0.4 s for an SVG render, well inside the tool's 15/25/60 s
    budgets. Graphviz (`dot`) is needed for class/component diagrams; sequence and mindmap render
    without it.
  - Writes `<slug>.puml` + a rendered `.svg` beside the work (`AYIN_PUML_DIR`, default cwd), opens it
    in VS Code when the `code` CLI exists, else leaves it and reports the path.
  - **Local only by design.** The public plantuml.com server would render in one HTTP call; a diagram
    of your architecture is exactly what not to POST to a third party. `AYIN_PUML_SERVER` is the
    opt-in for a self-hosted renderer. No `plantuml` at all → the file is still written and checked
    structurally, labelled `unverified`.
  - **`!include`/`!includeurl`/`!includesub` are stripped** from generated source: PlantUML resolves
    them at render time (local file reads, URL fetches into the image), which is an exfiltration path
    for anything that can influence model output.
  - Verified end-to-end against the real model: a first-try `SEQUENCE (6 participants)` (re-validated
    independently, SVG free of embedded error text), and the repair path forced with a stub validator
    — two rejections fed back, success on round 3.
  - `diagram` is for architecture/concept diagrams (sequence/class/component/activity/state/**mindmap** —
    `mindmap` is the strongest pick for "explain this concept").
- **`web_search`** (`tools/web-search.ts`) — in-process, dependency-free, and **works on a fresh clone
  with no key and nothing to install**. Engines: **SearXNG** first *only when explicitly configured*
  (`AYIN_SEARXNG_URL` / `/set searxng-url`) → **DuckDuckGo** as the default, its `html` endpoint then
  `lite` → **DDG Instant Answer** last resort. Then rank + dedup → fetch top 4 pages → strip to readable
  text → merged markdown digest (the loop's model synthesizes). 15-min per-query cache.

  Two things are load-bearing. **A challenge is not an empty result.** DDG answers a scraper it dislikes
  with HTTP **202** and a challenge page, and 202 passes `res.ok` — read naively that is "no results",
  which tells the agent the web is empty and it moves on. Measured over 10 rapid requests: 7 real, 3
  challenged, clustering at the end as the limit engaged. So 202/429/403 is detected, retried on the
  other endpoint, reported as rate-limiting, and **never cached** — caching a blip would extend seconds
  of blocking into 15 minutes of the same non-answer with no request going out to notice it had lifted.
  Requests are paced 1.2s apart, which is what avoids the limit in the first place. **The two endpoints
  do not share markup**: `html` uses `class="result__a"` with double quotes, `lite` uses
  `class='result-link'` with the attributes in the opposite order and snippets closing `</td>`. One
  regex demanding class-then-href matches only the first, so the second endpoint parses to zero and
  looks like an outage. Both shapes are covered by `parseDdg`, with gate fixtures for each.

  SearXNG's base used to be **derived** from the LLM endpoint host on `:8888` when unset. That guessed
  one deployment's topology at every other user's expense: a clone dialling a port on its owner's model
  host on every search, and a full 12s timeout before the working engine when that host drops rather
  than refuses. It is explicit or absent now.
- **`explore`** is a sub-investigation with its own short LLM loop and clean context — good
  for "find/read X" questions; it translates depth into width. It is **language-agnostic**
  (identifier extraction + whole-tree grep with vendor/build dirs excluded — no assumed file
  extensions) and self-limiting in three independent ways: it bails after 3 consecutive empty search
  rounds; when the model keeps re-searching at low confidence despite having gathered real data, it
  returns that data verbatim instead of burning all iterations (callers can pass `thorough: 'true'` to
  let broad questions investigate longer before that guard may fire); and it never re-runs a command it
  has already tried this investigation.
  - **The command memory is FULL-HISTORY, not the capped one.** The per-step narrative log
    (reasoning + command + result) is capped at 4 entries to keep the prompt small, and up to
    `MAX_ITERATIONS` (12) rounds run — so from round 5 onward the model could no longer SEE what it ran
    in rounds 1-2 and duly suggested them again, a loop that was guaranteed BY CONSTRUCTION, not a
    quirk of any one model. `spent` (a `Map` keyed by normalised command text) remembers every command
    for the full investigation, separately from the capped narrative: an exact repeat is refused
    **before a shell is spawned** (`(already run at step N, … — refused, not re-run)`), and the prompt
    is told explicitly which commands are spent and what each one returned. Two consecutive rounds
    where every suggested command was already spent ends the investigation instead of running out the
    12-round budget on refusals. Verified against a real (fake) backend and a real shell in
    `tool/check-explore.mjs` — not a unit test of the memory in isolation, which would pass even if the
    wiring into the loop were wrong.
  - **This is a per-call investigation with no memory ACROSS calls** — it rediscovers the codebase
    every time it runs. A per-project retrieval layer (embed once, recall across sessions) is a
    separate, much larger project; it does not block this fix, since an investigation that stops
    looping within itself is worth having regardless of what it can remember between calls.

### A mistyped command never runs anything (`help.ts#suggestNames`)

A bare word that was not a subcommand used to be waved through as "not our business", so `ayin unty prefab
Assets/Widget.prefab` **started a session and discarded the rest of the line** — the operator watched the
TUI boot with no idea what had become of what they asked for. Now the first argument must be a known
subcommand or a flag: anything else exits 2, names itself, and suggests the nearest real command.

The suggestions come from the help list, which makes it the database of what was probably meant as well as
of what exists — a command that is not in it cannot be suggested, and one that is cannot be missed. Exact
match first (a name typed correctly is not a suggestion), then an edit distance that scales with the word
(one edit for a short name, three for a long one) plus a prefix rule, because `pref` means `prefab` however
far the tail is. The same helper answers an unknown slash command in the TUI (`/prefabb` → "did you mean
/prefab?") and the `unity` namespace's own subcommands. `help.ts` keeps its own small edit-distance
function on purpose: `tools/lib.ts` has one, and importing it would drag the tool registry into a module
that must load before anything is wired.

## Commands and tricks are ONE list (`help.ts`)

`src/help.ts` is the single source for every command, key binding, shell subcommand and trick, with
three consumers: `/help` (all of it, grouped), the typing hint panel (`ui/widgets/hints.ts`, the `/…`
entries by prefix) and the goal line (one random `tip` per launch).

It exists because there were already three lists — the `case '/…'` labels in `app.ts` that decide
what *runs*, the hint panel's own array that decides what is *offered*, and a hand-written run of
`addMessage` calls in `/help` — and nothing kept them in step. `/diff` shipped with no hint entry;
`!`, the shell passthrough, was in none of them. **A command the operator cannot discover may as well
not have been built.**

`check:help` asserts the drift in both directions: every `case` has an entry, and every entry is
actually handled (a documented no-op is worse than an undocumented feature). Aliases and tool-owned
commands are the two declared exceptions.

**The launch tip.** Before a goal is set, the goal line is dead space, so it carries one tip —
chosen once per process, in the row a goal will occupy the moment there is one. Stable for the life
of the run, because that line repaints on every render and a tip that re-rolled mid-sentence would be
unreadable. It appears on the default `both` view via a fallback: the OBJECTIVE card is empty with no
goal, and without that fallback the tip would be invisible to everyone who has not set
`AYIN_GOAL_VIEW`. It never enters the card itself — a tip in a bordered panel is shouting.

## `!<command>` — the passthrough, and the spell-check in front of it

`bang.ts` runs the line it is handed **verbatim**, in the platform shell, with nothing added to the
model's context and no agent round spent. That absence of interpretation is the whole feature: `!` was
built because typing `!git status -sb` as an ordinary prompt let the model decide what the operator
"meant" and call `bash` with its own rewrite. It owes the operator three things only — a timeout, an
output cap and a cancel — and all three announce themselves.

**One thing may change the line, and it is not the agent.** `bang-check.ts` runs before the shell is
spawned: one small call (`prompts/ayin/bangSyntax.txt`, no tools declared) that answers with the
corrected line or `OK`, so a typo costs a correction rather than a "command not found" and a retype.
`bang.ts` is untouched by this — it still receives one string and runs it — which is what keeps the
passthrough contract testable in one place.

The model's answer is **not trusted**. `vetRewrite` is model-free and rejects a rewrite that

- introduces a destructive token the operator did not type (`rm`, `sudo`, `dd`, `mkfs`, a redirection,
  `--force`, `--hard`, `kill`, …),
- introduces an always-gated git op (`dangerousShellOp` says yes for the rewrite and no for the line),
- changes what is inside a closed quote pair — measured, not feared: `grep -rn "wrold" src` came back
  as `grep -rn "world" src`, a search for a different string that finds nothing, when the typo *was*
  the search. The prompt forbids it and the model did it anyway, which is why the rule is code. A line
  with no closed pair is exempt: there the fix on offer is the missing quote itself,
- or is more than 3× the length of the line plus 40 characters — a correction, not a composition.

A rejected rewrite is not an error: the typed line runs. So does a timeout (`bangCheckMs`, default
3000ms, `0` disables), a malformed reply, a dead endpoint or a busy card — **the check can never block
the passthrough**, and its failures are announced once per session rather than once per command. A
change is announced every time, above the output, naming both lines.

Gate: `npm run check:bang` — the verbatim assertions and the refusal table, no model, no network.

## `/testrun` — see [`TESTRUN.md`](TESTRUN.md)

`/testrun <domains>` runs the C#/Unity tests covering a domain. Selection is fully deterministic —
the corpus already records a domain on every chunk, a file's assembly is its nearest ancestor
`.asmdef`, and a test assembly covers it for one of three reasons (`contains`, `references`,
`named`). Running uses `Library/ScriptAssemblies` when current and Unity batch mode when not.

Three things worth knowing here, argued in [`TESTRUN.md`](TESTRUN.md):

- **Transitive references are excluded.** The first real run selected 25 of 26 test assemblies for
  one file, because everything lives in one `Core` assembly every test references. An assembly
  referenced by ≥30% of tests is **ambient** and proves nothing — the same rule `indulge` applies to
  a type mentioned by 25+ files.
- **Staleness refuses.** A DLL older than its sources tests code that no longer exists; a green light
  over that is the one output worth refusing to produce.
- **`NOT RUN` is never a pass.** An engine-coupled assembly that cannot load is reported and counted
  separately, outside the totals.

New delegate: **`ToolServices.confirm`** — the operator counterpart to `llm.ask`, so a tool can ask
before touching something outside the repo. It returns `null` when there is nobody to ask (headless,
`watch`, a scheduled run), and **null is a refusal, never a default yes**.

Gate: `npm run check:testrun`.

## `/diff` — see [`DIFF.md`](DIFF.md)

`/diff` (and `ayin diff`) renders the working tree — staged, unstaged **and untracked** — as one
self-contained HTML page and opens it. Laid out in the order a diff is actually read: **triage**
(sidebar with per-file weight and status), **filter** (extension chips, defaulted to the project's
shape — the Unity set `.cs .asset .ts .js .py`, or the whole text surface for everything else —
with the rest one click away), **read** (unified hunks with the changed token marked).

**`ayin diff` and `ayin sprint` serve their own page and park on it** (`src/serve-page.ts`). Neither
needed a TUI for anything except the socket once a comment and a ticket question became their own
headless runs — so the shell commands start the server, open the page, and hold it until Ctrl+C. A
session already serving that tree is used instead of a second server: two servers on one repo publish
two daemon records and split the comment store's readers across two ports. `ayin diff --static` keeps
the old snapshot behaviour by name; the board has no static form and never will, because its cards
fetch their own detail. `initLlmProvider()` runs before the first request, since Draft, rephrase and the
`.cs` staging pass spend a model call **in this process** — the runs bring their own.

**The page is served on the LAN, and its URL is printed twice.** The bind is `0.0.0.0`, and every place
that prints a served page prints a `local` line (`127.0.0.1`) and a `network` line — the machine's own
LAN address, which is the one a phone on the same Wi-Fi can reach. This is `/diff`'s own version of the
failure the QA probes already test for in other people's dev servers: a page bound to loopback looks
perfect on the machine that built it and does not exist from the handset in your hand, and a diff is
read on a sofa at least as often as at the desk that produced it. The address is chosen, not listed —
RFC1918 ranges are preferred in the order a real network uses them, so a VPN's `utun` or docker's bridge
does not get handed to the operator as *the* address; a machine with no non-loopback IPv4 prints the
local line alone. It is computed per print rather than stored in the daemon record, so a laptop that
changed Wi-Fi mid-session hands out the address it has now.

**What that exposure costs is stated, not discovered.** There is no auth on this port. Anything on the
same network can `POST /api/prompts` — which rewrites the agent's own system prompt — and can write a
review comment, which spawns a headless ayin whose `bash` has no sandbox. The `Origin` and `Host` checks
survive the change and are what they always were: a defence against a *web page* driving this port
through the operator's browser, not against something that can talk to the port directly. Both lists are
now **computed from this machine's addresses** rather than constant, because the phone asks for the box
by its LAN address and its POSTs carry that as their `Origin` — a loopback-only allowlist rendered the
page fine and 403'd every comment written on it. `Host` is still matched against literal addresses only,
so a hostile DNS name resolving here is still refused. It is a trusted-network feature; `check:cli`
asserts all four halves against a real launch — the network URL is printed, the page is really served
over it, that origin's POSTs are accepted, and an unrelated origin and a name-shaped `Host` are not.

A FOURTH list decides whether a subcommand exists, and it bit immediately: `SUBCOMMANDS` in
`src/index.ts` is what the bare-launch flag validator lets through to the dispatch. `ayin sprint` was
dispatched, exempted from the TUI, exempted from the model gate and documented — and still answered
`unknown command "sprint"`, because the validator that runs first had never heard of it. `check:cli`
asserts all four lists against the dispatch now.

Two things that are load-bearing rather than cosmetic, both argued in [`DIFF.md`](DIFF.md):

- **The hidden-file count is always on screen.** Filters that default to off can make a large diff
  look small, and "my tree is fine" is the most expensive wrong conclusion this page could cause.
- **Tracked changes spend the page's line budget first.** The first run against a real tree produced
  a 48 MB page of generated `.js` from untracked build directories and none of the source; sorting by
  size and truncating kept the noise. A tracked file is a change made on purpose — when something has
  to be dropped, that decides which. Omitted files keep their row and their true counts.

- **The extension filter is remembered, in a cookie.** `ayin_diff_exts`, root path on the session's own
  loopback origin, written from `apply()` — the one funnel every change passes through. A saved set wins
  over the shipped defaults, but only when it parses to something: an empty or corrupt cookie falls back
  to the defaults rather than rendering a page with everything hidden, which would read as an empty
  diff. Values are shape-checked on write AND on read, so a hand-edited cookie cannot leave the page in
  a filter state no chip matches. An extension appearing later that is not in the saved set starts
  hidden — that is what remembering a filter means — and the always-on hidden-file count is what keeps
  that honest. The `defaults` button overwrites what was remembered, since the one control that exists
  to undo a filter must not be the only thing unable to.

  Two bugs here were invisible to every "is the code present" check and only fell out of EXECUTING the
  emitted helpers, which is now what the gate does. `[].slice.call(on)` returns `[]` for a Set — that
  idiom is used elsewhere in this file for NodeLists, which are array-like — so every apply wrote an
  empty cookie. And because the script is built from a template literal, a single backslash is eaten
  before any regex exists: the escaped parens collapsed into a capture group matching the bare word
  `none`, so the extensionless bucket silently failed to persist while every other extension worked.

- **File-type icons: shape is the type, colour is the status.** The row had one mark — a coloured
  square for added/modified/deleted — and left the type to be read out of the extension. On a Unity
  tree that is the wrong thing to make someone parse: measured on a real project the top extensions
  are 12,484 `.meta`, 3,101 `.cs`, 2,682 `.png`, 978 `.prefab`, 828 `.anim`, 695 `.asset`. Shape is
  the stronger channel so it goes to what is being scanned for; colour keeps the meaning it already
  had, so nothing is re-learned and no second mark is added to the row. Fourteen families grouped by
  what a file is FOR (`.anim` and `.controller` share a glyph; `.mat` and `.shader` share another),
  with a plain document as the honest fallback rather than a fifteenth invented shape.

  **One `<symbol>` sprite, every row a `<use>`** — a 500-file diff would otherwise carry 500 copies of
  the path data, and this page already has a hard line budget it spends on diff text.

  Three shapes were reworked after looking at them rendered rather than reasoning about them: the
  script family was braces that drew as `()` and collided with C#'s `<>` at 15px (now `>_`), the scene
  was a framed horizon in the same silhouette family as the image frame (now stacked layers), and the
  animation glyph was a motion arc whose arrowhead never rendered as one (now a keyframe on a track).

- **Staged and unstaged are TWO diffs, not one labelled diff.** `collectDiff` runs
  `git diff --cached <rev>` and a bare `git diff` and tags each `FileDiff` with `staged`. A change is
  not staged or unstaged — the individual hunks are, which is why `git status` reports two columns. So
  a partially-staged file yields **two entries**, one per side, each carrying only its own hunks. The
  cheap alternative (one `git diff HEAD` plus the file's index column) would show staged and unstaged
  hunks under one heading, a diff that exists in neither place. The sidebar splits at that boundary,
  with per-section counts **recomputed from the filter** — a header reading "Staged 2" above one
  visible row is the same lie the hidden-file count exists to prevent, and it happened: a
  `.controller` hidden by the default chips left count and list disagreeing.
- **Per-file `stage`/`unstage`, and a project-type `Stage` pass** (`src/diff/stage.ts`, served pages
  only — staging is a git write). One button per card, not two: a change is on exactly one side, so
  the only move that means anything is the one that crosses. `POST /api/diff/stage|unstage` run
  `git add` / `git restore --staged` on the session's own repo — the same loopback envelope as the
  comment route and a *smaller* authority than it, since a comment becomes an agent turn that can run
  shell commands while these move the index and nothing else. The path is still validated: traversal,
  absolute and flag-shaped (`--cached`) paths are refused before they reach git.

  `POST /api/diff/autostage` is the project-type pass — the only staging policy ayin has, since the
  watch daemon no longer stages anything. In a Unity repo it stages
  `.anim`/`.controller` and `.prefab` whole; an `.asset` only under `Assets/` **and** only when its
  `m_Script` guid resolves to a `.cs` in this project (that guid check is what excludes third-party
  and package assets; the `Assets/` test is what excludes `ProjectSettings`/`EditorSettings`, which are
  not third-party but the project's own base config); a `.meta` only when the asset it describes was
  staged. Everything else is skipped **with a reason on the card** — a file that silently failed to
  stage is the complaint the whole feature answers. A non-Unity repo returns `policy: 'none'` and
  stages nothing rather than inventing an allowlist.

  **`.cs` is staged LINE BY LINE.** A model classifies the added lines (`stageDebugLines.txt`,
  `declareTools: false` — it wants JSON, not work), then the clean lines are rebuilt into a patch and
  `git apply --cached` puts them in the index while the debug lines stay in the working tree as the
  file's remaining unstaged change. Hunk headers are **recomputed**, never copied: dropping a `+` line
  changes the new-side count, and a stale `@@` is a patch git refuses at best and misapplies at worst.
  A classification that fails holds nothing back and says so — the operator asked for their work to be
  staged, and a model that could not answer is not a reason to silently drop it. An **untracked** `.cs`
  is staged whole or not at all: partially staging a brand-new file would put a version in the index
  that never existed on disk.

  A one-character bug worth remembering: `git status --porcelain` puts the index status in column 1, so
  an unstaged change begins with a **space**. Trimming that output ate the space off the FIRST line
  only, which then read as already-staged with the path shifted by one — the animator controller
  vanished from the pass while its six siblings were judged correctly. Position-dependent and silent.
  `check:diff` pins it.
- **Discard: the only irreversible controls on the page.** A red trashcan FAB runs
  `git reset --hard && git clean -fd`, and every file card carries its own. Both are served-only and
  both confirm — but the confirmation is **informed**: a `GET /api/diff/discard` returns the files that
  would die and the dialog NAMES them, because "discard 4 files" is a number people click past while
  four filenames are a decision. Untracked files are called out separately, since those are *deleted*
  and git has no object and no reflog entry to recover them from.

  `-fd` and not `-fdx`: **ignored files survive**. `.claude/`, `reviews/` and ayin's own report files
  are untouched, which is both the git default and the behaviour that does not delete the operator's
  tooling along with their work.

  Per-file discard is **four commands, not one**, because firing one at every state silently fails on
  two: an untracked file is `clean -fd --`, a staged-added file is `rm -f --` (there is nothing in HEAD
  to restore it from), and a modified or deleted file is
  `restore --staged --worktree --source=HEAD --` (a bare `checkout --` would leave the staged half
  behind). An ignored path is refused — it is not in the diff, so a button here cannot mean it.

  **And each extension chip carries its own bin**, which discards every changed file of that type —
  the widest of the three blast radii here, so the same informed confirmation applies and names the
  files. It runs `discardOne` per file rather than one command with a pathspec, because the four states
  each need a different command and a pathspec spanning them would silently do nothing for two.
  `(none)` is a real bucket matching extensionless files and **not** a wildcard: a bucket that matched
  everything would make one click discard the tree. Containment is what `check:diff` asserts — discard
  `.cs` and `.ts`, `.prefab` and the extensionless file are all verified untouched.

  A chip is now a `<span role="button">` for the same reason a file card is: it holds a button, and a
  button inside a button is invalid HTML. Enter and Space are wired in the client, and the bin's click
  is stopped from bubbling so discarding a type does not also toggle the filter it is shown under.

  A clean tree is **refused** rather than presented as a scary dialog that does nothing. The red FAB
  sits a clear gap above the refresh FAB rather than beside it, so a mis-aimed click for refresh lands
  on empty space instead of the one control that cannot be undone.

  Worth noting against `permissions.ts`: its `ALWAYS_CONFIRM_GIT` list exists for operations that
  *"discard work that was never committed"* and is `push|pull|checkout` — `reset --hard` and `clean -fd`
  match that rationale and are absent from it. These routes do not pass through `checkPermission` at
  all (nor do stage/unstage): they are direct writes from a button an operator pressed on a page their
  own session served, and the confirmation is the gate.

- **The refresh FAB rides the property that already existed.** The served route re-collects the working
  tree on EVERY `GET /diff`, so "rebuild against fresh state" is `location.reload()` — no path to
  publish, no cache to invalidate, and the URL never moves. All the button has to do is keep the
  reader's place, which the post-fix reload already solved: `rememberViewport()` writes the topmost
  on-screen file to the SAME `sessionStorage` anchor `restore()` reads, with no line, so `restore()`
  misses the row and falls back to the file — the honest anchor when the tree just changed under it.
  One anchor, not a second mechanism to keep in step. Clicking disarms the button (`pointer-events:none`)
  because a re-collect on a large tree is not instant and a dead-looking button gets clicked twice.
  **A `file://` page gets no FAB at all** — a static snapshot has no server to rebuild from and cannot
  reach `git`, so the affordance is absent rather than present and broken, the same call the page makes
  about comments.

- **ONE COMMENT, ONE RUN** (`src/diff/runner.ts`). A line comment used to be handed to the session
  serving the page — idle it started a turn, busy it was FOLDED into the running one. Folding is what
  made the answers dishonest: one closing message was shown under three unrelated questions, each
  looking individually authoritative, and a comment on line 40 waited for work on line 12. A review with
  no TUI attached could not be answered at all. So `POST /api/diff/comment` now **spawns a headless
  ayin** (`node dist/index.js -p <prompt>`) in the repo the page was served from, one per comment, and
  two comments written a second apart are answered in parallel by two runs that never see each other's
  prompt. The prompt is `prompts/ayin/diffCommentRun.txt`, opening with the same
  `<comment-response …>` marker `prompts/ayin/system.txt` already teaches — the file adds only what is
  true of a RUN: its messages reach the thread as they arrive, its closing message is the reply, and
  where its log is.

  **The run talks while it works.** `onAssistantMessage` (`src/ui/index.ts`) is the hook — the funnel
  every message already went through — and a run carrying `AYIN_DIFF_COMMENT_ID` mirrors each message
  into the store as a `note` (`app.ts` `runHeadless`). The page renders notes small and quiet under the
  question and the closing message big as the reply, and the existing status poll carries them so there
  is no second route to keep in step. A five-minute edit that says nothing is indistinguishable from a
  dead one; this is the whole difference. Consecutive identical texts are dropped — a streamed message
  is rewritten in place, and each rewrite would otherwise land as a draft of one sentence.

  **The run settles its own thread.** `markDone` is called by the CHILD, not by the parent's exit
  handler, so closing the session mid-answer still leaves the answer on the page — now an ordinary thing
  to do rather than a crash. The parent touches the record only when the child left it unsettled, and
  then names the run's log (`~/.ayin-cli/diffs/comment-<id>.log`). Notes are their own record kind rather
  than a patch carrying an array, because two processes write that file at once and a patch would drop
  whichever writer read it first. The store also keeps the run's **pid**, so `reapAbandoned` at boot can
  fail the threads whose run is gone and leave alone the ones still editing — asked with `kill(pid, 0)`,
  never trusted, since a pid recorded before a reboot names something else.

  One trap worth keeping: the store is keyed by the **cwd string**, and `process.cwd()` in the child
  returns it with every symlink resolved. A session serving `/var/folders/…` spawned a run reporting
  `/private/var/folders/…` and settled the thread in a second file nobody was reading — the page waited
  forever while the answer existed one directory-name away. The cwd travels in
  `AYIN_DIFF_COMMENT_CWD`; the child never asks for its own. `check:comments` pins it.

- **A red X FAB clears every thread in the repo** (`DELETE /api/diff/comments`). Same shape language as
  the discard FAB, one clear gap above it, and a different glyph on purpose: the three bins on this page
  discard CODE and this one discards none. It confirms first, names the count, and says out loud what it
  does not touch — the working tree. The store FILE is removed rather than rewritten empty, because the
  point of an append-only log is that no writer ever holds the whole document.

- **The commit message is drafted from three sources and shown in the page** (`src/commit-draft.ts`).
  The expensive half is LAST: changed files come from git, ticket keys from one regex over the branch
  name, the local Claude Code transcript, the last few commit subjects and the diff's added lines — and
  every key is then CONFIRMED by `jiraTickets()`. Only if Jira resolves at least one does a model get
  asked to write anything, so an unconfigured Jira, a branch with no key, or a session that never
  mentioned one all cost nothing. A ticket SHAPE is not a ticket: the regex is the one
  `explain/git-history.ts` owns, reused rather than duplicated, and its doc already argues that
  `PROJECT-123` is structurally identical to a part number or a version string.

  **Measured on a real repo, and it changed the design.** Three of the four candidate sources found
  nothing — the branch was `feature/<name>/<area>`, the session turns never named a key, the diff
  carried none — and the commit subjects found everything, because the team's convention puts keys in
  the subject. Scoping subjects to the branch's own commits sounded right and was WORSE: 100 own
  commits yielded 14 keys, most of them finished work. A small RECENCY window yielded exactly the
  tickets the uncommitted change belonged to. What is in flight is near HEAD, not near the fork point.

  The local transcript (`~/.claude/projects/<slug>/*.jsonl`) is read for `type: 'user'` records only,
  filtered to this `gitBranch` and excluding `isSidechain`/`isMeta` — a subagent's prompts are ayin's
  own scaffolding, and another branch's session is another feature's reasoning. The diff says what
  changed; it cannot say why or what is still missing, and the operator already said both out loud
  while doing the work.

  **One slot, and it is git's.** The draft is written to `.git/COMMIT_EDITMSG`, which `git commit` and
  every git client already prefill from, so it arrives where the operator was going to type anyway. The
  page RE-READS that file per request — no cached copy to go stale — and an absent draft is stated
  ("No draft yet") rather than rendered as an empty panel. The daemon's worktree pass writes its plain
  message first and this overwrites it only when it has something better, so the plain one is the floor
  whenever the ticket gate declines. `POST /api/diff/draft` is the same pipeline on demand, and when it
  declines it answers with WHY plus the candidates it saw — an operator who pressed a button and got
  nothing needs the reason, not a shrug.

- **The panel is two editable fields, and Commit takes what is in them.** Subject and description are
  separated and labelled rather than inferred from a blob of text, split at the FIRST BLANK LINE — git's
  own boundary, because splitting on the first newline would swallow a wrapped subject into the body.
  The subject carries a `n/50` counter that turns the counter AND the field red past the limit; nothing
  is truncated, because cutting someone off mid-word is worse than showing them the overflow. `rephrase`
  asks the model to refit the SUBJECT ONLY against the staged diff — never the description, which is
  where the operator's own words accumulate. `Commit` posts the field contents, not the file: they are
  editable, and committing the file would silently discard an edit. It is offered only when a draft
  exists, and only on a served page.

  **The index buttons are a green plus and a quiet minus**, not the words they replaced: a file header
  carries three controls and they should read as one row of equal-weight actions. Opposite shapes AND
  opposite colours, because a staged and an unstaged card sit next to each other in the same list — the
  plus is the vibrant green because staging is what anyone actually reaches for, the minus is muted
  because it undoes rather than invites. Both keep an `aria-label`, since the label is no longer the
  button text.

  **Commit opens a READ-ONLY preview** rather than firing on a `confirm()`. A confirm shows a sentence
  and hides the thing being decided; the sheet shows the decision — exactly which files the index holds
  with their counts, the subject as it will be written with its `n/50`, and the description. Nothing in
  it is editable: the fields behind it are where text changes, and a second editable copy is a second
  place for them to disagree about what is about to be committed. It is built from the PAGE, not a
  route — the staged set is already rendered and the message is already in the fields, so asking the
  server would introduce a version of the truth that can differ from what the operator is looking at.
  Reasons a commit cannot happen are stated next to the button instead of discovered after pressing it.
  Escape and the backdrop close it; the sheet does not.

  **Everything is `--cached`.** `git commit` takes the index, so a message describing unstaged edits
  describes a commit that will not happen — and on a Unity tree the unstaged half is usually generated
  assets deliberately left out. Nothing staged is a decline, not an empty message.

  **A leftover message is not a draft**, and this was a real bug. `git commit -m` writes its message
  into `COMMIT_EDITMSG`, so "the file is non-empty" says nothing — the previous commit's message got
  committed a second time. Ayin now stamps `.git/ayin-commit-draft.head` with the HEAD its draft
  describes; when HEAD moves the draft is stale and the panel says "no draft yet". A HEAD stamp rather
  than a hash of the text, so an operator's own edit is never thrown away as "not a draft".

  **`check:diff` compiles the page's own JavaScript.** `tsc` checks the module that BUILDS the page,
  never the string it emits — and inside a template literal `\n` is an escape, so one under-escaped
  sequence put a raw line break inside a JS string literal and killed the entire script: filters,
  comments, Stage, the FAB, all of it, while the page still rendered and every other assertion passed.
  A `new Function` on the emitted script catches that class outright.

- **Agent replies render as markdown** (`src/web-markdown.ts`). The reply widget is the one place on
  these pages showing prose a MODEL wrote about a codebase, and it was escaped and shown raw — literal
  `###`, `**`, backticks. `markdown.ts` already converts markdown but to BLESSED TAGS for a terminal,
  which in a browser is literal text; two renderers for one syntax is the cost of two very different
  targets.

  **Escape first, format second, always.** That prose routinely carries `<`, `>`, `&` and whole HTML
  fragments quoted out of source. Formatting first would have its own tags escaped into text; escaping
  after would corrupt them with a stray `&`. So the input is escaped once at the top and every rule
  operates on already-safe text. One consequence worth knowing: the blockquote rule matches `&gt;`,
  because by the time it runs the marker is already an entity — it is the only block marker escaping
  touches, and it silently stopped matching until that was found.

  Code spans are parked as `<n>` placeholders before emphasis runs, so asterisks inside a span stay
  code. That form is safe rather than merely unlikely: `esc()` has already turned every `<` in the text
  into `&lt;`, so a placeholder cannot be forged by the input. The first version used a bare
  space-digit-space and **did** collide — a paragraph with one code span and the words "0 files" had the
  digit in the prose replaced by the span.

  No tables, no images, no HTML passthrough. Passthrough is the single feature that would turn a
  model's prose into a way to inject markup into a page the operator trusts.

Gate: `npm run check:diff` — checks every count against `git diff --numstat`, escaping against a
file containing `</script>`, and which of the two page modes carries the refresh FAB.

## `/sprint` — the board in a browser (`src/sprint/`)

Every card carries a **copy-link button** next to its key, and so does the open drawer: it writes
`https://<site>/browse/<KEY>` to the clipboard, which is the form a colleague can paste anywhere. The
base comes from `SprintBoard.browseBase`, filled from the CREDENTIAL at collect time — a renderer that
read credentials could not be handed a board collected elsewhere. **No configured site means no copy
buttons at all**, because one that copies `https://undefined/browse/KEY` is worse than none.

Two consequences worth stating. The card was a `<button>` and is now a **div with `role="button"`**:
it has to contain a button, and a button inside a button is invalid HTML — the parser hoists the inner
out of the outer and wrecks the layout silently rather than failing anywhere visible. The keyboard path
a real button gave for free is now explicit (Enter and Space open a card). And the copy click calls
`stopPropagation`, because the button sits inside the card's own click target: without it, copying a
link would also open the drawer and fire a detail fetch nobody asked for.

The button is **always visible, just quiet** (40% opacity, full on hover). Hover-reveal was the first
attempt and it is the wrong trade on a board that is scanned rather than explored: a button nobody can
see is a button nobody knows exists.

**Ask ayin about a ticket** (`src/sprint/chat.ts`). One markdown file per ticket at
`~/.ayin-cli/sprint/chat/<KEY>.md`, and **that file IS the thread**. Sending appends the operator's turn
and hands the agent the ticket, the earlier turns AS TEXT (`threadBefore`, tail-clipped to 4000 chars)
and the question. It searches the codebase and answers.

**ONE MESSAGE, ONE RUN** (`src/sprint/runner.ts`) — the same change `/diff` made, for the same reasons.
It used to be handed to the serving session and folded into whatever turn was running, which is worse
here than on the diff page: two questions about two different tickets absorbed into one turn produced one
closing message, appended verbatim to BOTH threads. Now every message spawns its own headless ayin in the
repo the board was served from, and a board with no TUI behind it can be asked things at all.

`chatRunPrompt` lives beside the spawn rather than in the route, so what a run is TOLD and how a run is
STARTED change together — and a gate can check the prompt without starting a process.

**THREE WHOS IN THE THREAD, not two.** `note` is something the run said on its way to the answer, `ayin`
is the answer. A run cannot know which of its messages is its last, and a markdown turn cannot be
relabelled once appended — so the mirror HOLDS each message until the next arrives and writes the held one
as a `note`; whatever is still held when the run ends is appended as the reply. Mirroring immediately and
appending the reply at the end would put the same sentence in the thread twice under two different
headings. The page renders notes small and quiet on a rail, and the answer as a `<details open>` — bigger
than everything around it and foldable with no javascript, because a long report otherwise buries the
question after it.

The progress row now reads **the newest thing the run SAID**, taken from the poll the thread already
makes. It used to read `/api/agent/state` — the serving session's own indicator — and that stopped being
the truth the moment a question became its own process: the session is idle while the run works, so the
row said "queued" for the entire answer.

**A red X FAB clears every ticket thread** (`DELETE /api/sprint/chat`), one clear gap above the refresh
FAB as on the diff page. Only `*.md` in the chat directory: the run LOGS live beside the threads and are
the only record of what a run did, so clearing the conversation must not take the evidence with it. The
dialog names what it does not touch, because the other delete on this page is a **public Jira comment**.

**BOTH TURNS ARE WRITTEN BY CODE**, and `chat.ts` is the only writer. The first design gave the agent
the PATH and asked it to append — its write was the reply. It failed exactly where a model fails: it
invented the timestamp, anchored a `str_replace` on the operator's turn and inserted its answer ABOVE
the message that asked for it, then re-pasted an earlier answer alongside it. So the path is no longer
in the prompt at all — a path the model never sees is a file it cannot corrupt — and `appendTurn` owns
the heading, the clock and the position, stripping a `## ayin · …` heading off a reply that arrives
wearing one.

The key travels in `AYIN_SPRINT_CHAT_KEY` and the run appends through `chat.ts` from its own process, so
there is no queue to keep and nothing to settle at the end of a turn. A run that dies appends the error
naming its log, so the thread never ends on an unanswered question — the child speaks for a run that
finished silently, the parent's exit handler only for one that died.

Still deliberately NOT the diff comment store: no status machine and no reply payload, because a diff
moves under the discussion and a ticket does not. The page polls a `size-mtime` version stamp and
re-renders when the file grew. Polling stops when the drawer closes, and gives up after three minutes of
a quiet file so a forgotten tab does not poll forever.

`src/agent-activity.ts` and `GET /api/agent/state` still exist and still report what THIS session is
doing — `setAgentState` records into a HOLDER (one current value, no history) before it paints, so a
headless `-p` run reports too, and `since` moves on a STATE change while holding across a label change
because a tool label updates several times inside one thinking phase. The sprint drawer no longer reads
it; nothing else about it changed.

The row stops on the signal the thread already has — the newest turn being `ayin` — and on the drawer
closing. No second completion mechanism, so there is nothing for the two to disagree about. A run that
has not spoken yet is reported as such, not as a confident spinner: the run is still starting, loading its
prompt and reaching the model, and saying that is worth more than a pulse. The refresh FAB is hidden while
the drawer is open — it is fixed to the same corner the elapsed clock lands in.

The thread lives **outside the repo**: a discussion about a ticket is not a change to the project, and
writing it into the working tree would put it in the next diff, the next commit, and eventually
someone's review. The key is validated before it becomes a filename — it arrives from a browser, and a
path built from an unchecked string is the one bug here that would matter.

Turns are split on the heading `appendTurn` writes (`## you · <ts>` / `## ayin · <ts>`) and rendered
server-side with the same `renderWebMarkdown` the diff replies use, so there is no second renderer in
the browser for the escaping to be wrong in. Prose with no heading is still shown as a turn — the parse
outlives the design that made it possible, and an answer that lost its heading must still be visible.

It sits beside the existing Jira `+` rather than replacing it — two destinations for two different
intents. Worth knowing that a read-only Jira credential makes the Jira half fail while this half works,
since this one never touches the API.

A **refresh FAB** sits bottom-right, deliberately the same shape and behaviour as `/diff`'s: the route
re-collects the sprint per request, so refresh is `location.reload()`, and the button disarms on click
because a Jira round-trip is not instant. The drawer is NOT reopened afterwards — a ticket's detail is
a separate fetch, and reviving it would fire one nobody asked for.

`/sprint` serves the operator's current Jira sprint as a simplified kanban page on the session's own
server — loopback and LAN, like every other page it serves: one column per status the SITE reports, one
card per ticket, one ticket open at a time.

- **Columns are the workflow's, not a list in the code.** Statuses are invented per project ("Ready For
  QA", "Ready For Merge"), so the columns are whatever the sprint returned, ordered by Jira's own
  three-bucket `statusCategory` (To Do → In Progress → Done, unknown last). A hardcoded column set drops
  the statuses it never heard of, and the ticket disappears from the board while still being in the sprint.
- **The card is a summary; the drawer is a fetch.** Cards carry only what the sprint search already
  returned. Clicking one fetches `/api/sprint/ticket/<KEY>` for the description and comments. Twenty
  detail fetches up front is a minute of waiting for the nineteen nobody opened.
- **`+` posts a comment to Jira**, as the operator, through `addComment()` — the connector's one write.
  The body format follows the site's learned flavour (ADF document on v3, plain string on v2); the wrong
  one is a 400, not a degraded comment. The page appends the comment only after the SERVER confirmed it
  exists on the ticket — an optimistic append is how an operator closes a tab believing their words were
  posted.
- **A comment is refused unless its key was ON THE SERVED BOARD.** The route keeps the keys the last
  `/sprint` render held, so a page cannot be talked into commenting on an arbitrary ticket. Loopback bind
  plus the cross-origin refusal that already guards the prompt editor are the other two limits.
- **No static form.** Unlike `/diff`, there is no `file://` fallback: the cards fetch and the comment box
  writes, both through routes only a listening session has. A page with two dead affordances is worse than
  one sentence saying why there is no page. The route re-reads the sprint per request, so a reload is how
  you see what changed.

Gate: `npm run check:sprint` — hermetic (stubbed `fetch`, env credential): column order and that no status
is dropped, escaping of a title containing `</script>`, the `+` affordance, both refusals, and the ADF vs
plain-string body per flavour.

## Unity assets as a map, not as YAML (`src/prefab/`)

`prefab_inspect` reads a `.prefab`, `.unity` scene or `.asset` and returns what the file DESCRIBES: the
GameObject hierarchy, each object's components under their real class names, every property, and every
asset reference resolved from its guid. `/prefab <path>` is the same reader with the tree rendering, shown
in a scrollable overlay. `prefab_edit` changes one property of it. Gate: `npm run check:prefab`, hermetic —
it builds a five-file Unity project in a temp directory, so a clone with no Unity project passes.

**Why a reader at all.** A prefab names nothing it depends on. Every edge in it is a 32-hex guid whose only
definition is a `.meta` file elsewhere in the project, and the hierarchy is not written down — it is implied
by `m_Father`/`m_Children` fileIDs across documents in arbitrary order. So an agent that reads the text gets
the numbers and not the wiring, which is the half a Unity bug usually lives in. A 16,000-line prefab becomes a tree in ~70 ms of parsing.

**A reference of the wrong type is named** (`types.ts`). Unity loads it as null and says nothing, and in the file
a Button and an Image are both `MonoBehaviour`. The field's type is read from the C# script and compared with the
target, only when both are Unity's own types; its UI scripts are known by guid, since their package is on disk only
where an editor unpacked it. `prefab_edit` with `to=Panel/CloseButton/Button` writes such a reference by path and
refuses the same mismatch.

**The parser (`yaml.ts`) exists to locate, not to model.** Every node carries its line span, because an edit
must replace those bytes and leave the rest alone. Two shapes in Unity's dialect fail SILENTLY and both were
bugs here first: a sequence's dashes sit at the PARENT key's indent (`m_Component:` then `- component:` in the
same column), so a single-mode parser reads the next sibling key as another list item; and a long flow map
WRAPS mid-value (`{fileID: 8074…, guid: b88e…,\n    type: 3}`), so a line-per-key reader gets a truncated
reference — which then resolves to nothing and reads as "this prefab has no dependencies".

**Resolution has no index, deliberately** (`refs.ts`). A cached guid→path map is faster on the second call
and wrong the first time someone moves an asset in Unity with a session open — the corpus retrieval in this
same repo is the cautionary case. Instead one grep resolves ALL of a prefab's guids at once
(`grep -E 'g1|g2|…' --include=*.meta`), chunked so no scan can hit the probe runner's line cap and return a
partial answer as if it were complete. A second batched scan answers "what IS it": a `.asset` is a
ScriptableObject whose class lives in its own `m_Script` guid, which is what turns `guid: 3d9f…` into
`SkeletonDataAsset named Hero_SkeletonData.asset at Assets/Art/Spine/`. Two scans, whatever the prefab size.

Three details that were each a wrong answer before they were a rule. `PRUNE` excludes `Library/`, so package
assets — TextMeshPro, uGUI — resolved to nothing: the leftovers get a second pass over
`Library/PackageCache` and `Packages`, run with that directory as cwd, because the probe runner translates
`grep` into `git grep` on a work tree and that translation drops path arguments. A TMP font serializes its
atlas first and puts its own `m_Script` two megabytes in, so the class is looked for in a bounded 4 MB prefix
rather than the first few kilobytes. And sub-assets share their file's guid — a font's material is a
different fileID in the same `.asset` — so the fileID is decoded too, arithmetically when Unity used
`classId * 100000` and by reading the target's document header when it used a hash.

**The edit is byte-level** (`edit.ts`). Parse to locate, replace exactly the lines the value occupied: a
prefab edited here differs by one line, which is also the proof nothing else moved. Re-serializing instead
would drop every key the parser does not model and hand Unity's merge tool a conflict on a file nobody
meaningfully changed. Assets are named, not hexed (`asset=OtherFont.asset`), and three things are REFUSED
rather than guessed: an ambiguous asset name or object name, a property that is a map rather than a leaf, and
a reference whose resolved CLASS does not match the field's current one — same extension is not the same
type, and `asset=GameConfig.asset` into `m_FontAsset` is a field Unity reads as null. That last
refusal names the way through (`value={fileID: …, guid: …, type: …}`) so a base-class field is not a dead end.
`m_Pivot.x` is rewritten inside its flow map, since a vector is one value and the most-edited thing in any
prefab. Properties only: nothing structural, no components or objects added or removed.

**`/prefab` is a document, so it opens in an overlay** rather than as a chat message that scrolls the
conversation away. Two optional fields on `ToolSlash` carry that: `overlay` (the answer is a page) and
`defaults` (parameters pinned for the slash path only — the operator gets `format=tree`, the agent calling
the same tool gets JSON). Both are declared BY THE TOOL, because the alternative is a name check in the
dispatcher, which is the shared list directory discovery exists to remove.

## `chore` — what you added last week and nobody calls (`src/chore/`)

`chore` (agent tool), `/chore [commits]` (also opens a page), `ayin chore [--commits N] [--all] [--html]`.
Gate: `npm run check:chore`, hermetic — it builds a real repository with real commits in a temp directory,
because every claim this makes is a claim about history.

**Why the scope is recent commits.** A dead-code scan over a whole repository returns hundreds of items,
most of them public API, test helpers or serialized fields, and nobody reads that list twice. The narrower
question has an owner: *of the members added in the last N commits, which are used by nothing?* That set is
small, fresh enough that the author still remembers why, and each item carries its introducing commit — so
it is a decision, not an archaeology assignment.

Three deterministic steps, no model. `git log -n N --name-only` gives the touched files; `git show
--unified=0` per commit gives the ADDED lines, filtered by narrow per-language declaration patterns (a
pattern that also matched calls would report every added call site as dead code, which teaches the reader
to distrust the report); then every candidate is **re-checked against HEAD**. That last step is what makes
it trustworthy: a member added in commit 7 and deleted in commit 9 is history, and is dropped with a count.

**"Unused" is not "dead", and it says so.** The declaration is read from HEAD *with the lines above it*,
because C# puts attributes on their own line — the first run against a real project reported four NUnit
tests as dead code. Reflection-invoked members (`[Test]`, `[MenuItem]`, `[RuntimeInitializeOnLoadMethod]`,
`[SerializeField]`, DI) are excluded and counted rather than listed; they have no callers by design.
Everything surviving carries its caveats (`override`, `virtual`, `public`, `partial`, a test path) and a
confidence: `likely` only when nothing at all excuses it. **Assets are searched too**, because a Unity
field is named from a prefab and a method can be named from an animation clip — invisible to a search of
C# alone.

**One pass, not one per candidate.** `git grep -nowI -E 'a|b|c'` prints `file:line:match`, so a single walk
attributes every hit to the name that produced it — the same trick the guid resolver uses. Measured on a
real Unity project: 204s of per-candidate plain grep → 96s batched → **17s** once `git grep` replaced it,
which also skips `Library/` for free because it is gitignored. The declaration is discounted by matching
its LINE, not by subtracting one from its file — which was wrong the moment a member was used in the file
that declares it.

The page (`~/.ayin-cli/chore/chore-<repo>.html`) is written outside the repository, like every other
artifact: a report about the tree is not a change to it. `--all` includes the used and the
reflection-invoked, for auditing the scan itself. Exit status is 0 whether or not anything was found — this
is a report, and a non-zero exit would break any pipeline that runs it routinely.

## `ayin unity …` — the Unity toolkit from a shell (`src/unity/cli.ts`)

    ayin unity prefab <file>              the hierarchy, its components, every guid resolved
    ayin unity animator <file.controller> states, transitions, exit time, clip overlap
    ayin unity prefab_edit <file> --property P (--value V | --asset NAME) [--object O] [--component C]
    ayin unity test <Asm1,Asm2>           run those test assemblies · -v for the full report
    ayin unity test --assemblies          what can be run, and which are PlayMode

`ayin --help unity` is the verbose page; `/unity-test A,B` is the same run inside a session. Gate:
`npm run check:unity`, hermetic — a small Unity project (asmdefs, a prefab, a controller) in a temp dir.

**One namespace, not three subcommands.** These answer one operator's question in one sitting — what is
this prefab wired to, change that wiring, did the tests still pass — and three top-level entries would put
Unity vocabulary in front of everyone who never opens Unity.

**Nothing new underneath.** `prefab`/`animator`/`prefab_edit` run the same modules the agent's tools do,
and `test` executes through `runSelection` — the same path `/testrun` takes, so a run from the shell and a
run from the TUI cannot disagree about what passed. The one thing this adds is **selection by assembly
name**: `/testrun` picks assemblies from a corpus domain, which is right when you know the feature and not
the assembly, and wrong when you know exactly which assembly you just touched. A name that does not match
is REFUSED with the near-misses listed — resolving it to "close enough" would run the wrong tests and pass.

**Curt by default**: `ok · 42 passed · 3 skipped · prebuilt DLLs`, or nothing but the failed tests and
their first message line. `-v` prints `formatReport`. Exit 1 on any failure or any assembly that did not
run — an assembly that could not run is never folded into a pass. `--assemblies` lists every test assembly
with **PlayMode or EditMode** (from `includePlatforms`) and whether its DLL is current, stale or missing.

Registering a subcommand means two lists besides the dispatch, and both were found the hard way here.
`SUBCOMMANDS` in `index.ts`, or the flag validator rejects the namespace's own flags on sight
(`ayin: unknown option --assemblies`). And `NO_TUI_COMMANDS` in `ui/headless.ts`, or it prints its answer
and THEN opens an alternate screen to tear it down — clearing the terminal it just wrote to.

## An AnimatorController as a graph (`src/animator/`)

`animator_inspect` reads a `.controller` and returns its states and transitions as JSON. Read-only — a
controller edit is a graph edit across three documents and Unity's own ids, and nothing here writes. Gate:
`npm run check:animator`, hermetic, with clip lengths chosen so every number can be checked by hand.

It exists for two questions the file cannot answer as written. **Does this transition wait for the clip?**
`m_HasExitTime: 0` means it fires the moment its conditions hold, cutting the clip mid-play — one digit,
thirty lines from the state it belongs to, and the usual cause of "the animation is skipping". **Do the
clips overlap?** A transition duration greater than zero is a cross-fade, both clips playing at once — and
the duration is in NORMALIZED time unless `m_HasFixedDuration` is set, so `0.25` means a quarter of the
source clip, whose length lives in the `.anim`. Both are reported in seconds with the arithmetic done, and
conditions are spelled rather than enumerated (`m_ConditionMode: 1` on a trigger is "is set").

`findings` is what only the assembled graph shows: a state nothing enters (it can never play), a state
nothing leaves and no Any-State transition to rescue it, a transition with neither conditions nor exit time
(it fires the frame the state is entered), a muted transition, a motion guid nothing defines, and a
cross-fade that runs past the end of its own clip. That last one is suppressed for a zero-length clip: a
single-frame pose has no timeline to run past, and reporting it turned an ordinary fade on a real controller
into a finding.

The parser, guid resolution and project-root walk are the prefab reader's — a `.controller` is the same
dialect, and a second copy of that parser is a second place for Unity's wrapped flow maps to be wrong.

## `ayin_help` — the agent reads its own manual

Everything the operator can type — `!cmd`, `/diff`, `/qa`, `/sprint`, `ayin indulge` — is a capability of
the system the agent works inside, and the agent had no way to learn any of it: asked how to review a
change it invented a command. `ayin_help` returns the same bytes `ayin --help` prints (`plainPage()`
in-process, no second node boot, no escape codes), or one command in full with `topic`. It is a tool rather
than prompt text because the catalogue is ~6 KB — as prompt text it would be paid on every turn to serve
the rare turn that needs it. Asserted in `npm run check:helppage`: byte-identical to the CLI page.

## `ayin launch` — see [`LAUNCH.md`](LAUNCH.md)

`ayin launch` opens a terminal window at the front file-manager directory and runs ayin in it. It is
not a mode and not something to type: running `ayin` in a terminal already uses that terminal's
directory. It exists for the hotkey case, where there is **no terminal** to inherit a cwd from.

Two decisions worth knowing here, both argued in full in [`LAUNCH.md`](LAUNCH.md):

- **ayin does not listen for the hotkey.** A global modifier double-tap needs an OS-level input tap
  that sees every keystroke on the machine. The machine already has a daemon with that permission —
  the trigger is theirs, the action is ours. It is kept out of `watch` for the same reason: that
  daemon is per-repo and poll-only, a hotkey listener is machine-scoped.
- **The shell is bash everywhere, the window is not portable.** The launch script has a bash shebang
  (Windows resolves it through Git Bash, as `shell.ts` already does), while the opener is the
  `terminalCommand` config template with `{{SCRIPT}}` — every platform default is a guess about
  someone else's terminal.

Gate: `npm run check:launch`.

## Repo watcher (`watch.ts`)

`ayin unwatch` is the inverse and the only way out: it removes the hooks from the repo (a CHAINED
block comes out of a host hook byte-for-byte; a hook that is entirely ours is deleted; anything
unrecognised is reported and left alone), removes the hound script and only our own entry from
`.claude/settings.json`, and **deregisters the repo** — which is the step that actually ends it, since
while a repo stays registered the daemon's self-heal reinstalls every hook within five minutes.
`--all` for every watched repo, `--stop` to stop the daemon without touching any hooks. When nothing
remains registered the daemon is stopped too. The queue and past reports are kept.
`tool/check-unwatch.mjs` guards the boundary — the risk here is removing too MUCH.

`ayin watch --repo <path>` installs a `post-commit` hook and runs a foreground daemon;
bare `ayin watch` is the boot/launchd resume path (hooks already installed); `--once`
processes the backlog and exits. `--weave` additionally keeps that repo's naamah design
matching its source — see *Weave* at the end of this section.

The moving parts, designed to survive interruption at any point:

- **Hook** (`.git/hooks/post-commit`, marker-tagged, idempotent reinstall; a foreign hook is
  never overwritten) appends `{ts, repo, commit}` as one JSON line to
  `~/.ayin-cli/watch/queue.jsonl`. It never blocks the commit and never needs the daemon up.
- **Daemon** polls the queue every 2s (poll-only — no fs.watch, no sockets). An entry absent
  from the processed ledger (`processed.jsonl`) is backlog: commits made while the daemon was
  down, or in flight when the machine died, are picked up on the next start with no human in
  the loop. Reviews are idempotent (report rewritten), so a crash mid-review just re-runs.
  Singleton via pidfile (stale pids are taken over). One daemon serves all watched repos.
- **One door to the GPU**: before a review batch the daemon enqueues on the backend's llm
  resource as the `ayin` authority (`POST {llmUrl}/resource/llm`) — the backend swaps to the
  coder model on `ownership.gained` and reverts when the batch drains (detach; also released
  on SIGINT/SIGTERM so a kill mid-batch doesn't strand the grant until TTL). Resource busy →
  the batch is **deferred** to a later poll, never run by side-door. No resource layer on the
  backend → best-effort on the served model.
- **Review**: commit metadata + capped diff (120 KB, truncated at a hunk boundary) → one
  `llmChat` call scoring the diff against the `SMELL_SIGNALS` catalog (~20 typical smells);
  each finding carries a **confidence 0.30–1.0**. Output: `reviews/<shortHash>/CodeReview.md`
  under the repo root (or under `AYIN_REVIEW_DIR` if set) — metadata table, changed files,
  findings, verdict. One folder per review — everything about that commit's review lives
  together in it, nothing loose in the repo root.
- **Unity repos** (`Assets/` + `ProjectSettings/`): each commit also gets
  `reviews/<shortHash>/AssetDiff.md` — the deterministic `unity_asset_diff` (`commit^ → commit`,
  `--md`) object-level change map — beside `CodeReview.md` in the same folder; the review links
  to it and the reviewer receives its content. Tool at `~/tools/unity_asset_diff.py` or
  `AYIN_UNITY_DIFF`; missing tool → one-line note.
- **Merges** get the same treatment: `reviews/<shortHash>/MergeReport.md`.
- **Agent-file pointer**: after a report is written, a fenced `<!-- ayin:reports:begin -->` block
  in the repo-root **`CLAUDE.md` *and* `GEMINI.md`** lists the pending reports — everything under
  `reviews/` plus any root-level periodic smell report (newest 12), so the next Claude Code /
  Gemini CLI session reads them. Managed region only — the rest of each file is untouched; a
  missing file is created.
- **No repo hygiene.** `ayin watch` writes nothing to `.gitignore` and maintains no cruft-list
  block in `CLAUDE.md`/`GEMINI.md`. What a repo ignores is its owner's call — the only files
  ayin ever writes to a watched repo, beyond its own reports (under `reviews/`, or a root-level
  `AYIN-REPORT-SMELLS-*.md`) and the agent-file pointer block above, are the Claude Code hound
  hook described next.
- **Claude Code hound hook** (installed alongside the git hooks, self-healed the same way):
  `.claude/hooks/ayin-hound.mjs` + a Stop-hook entry upserted into `.claude/settings.json`
  (`AYIN_WATCH_HOUND=0` to skip installing it — existing installs are left as-is). The script is the
  shipped `assets/ayin-hound.mjs` copied in verbatim under a two-constant header carrying the nudge
  text (`prompts/watch/houndUndesigned.txt`, never in the asset) and the kill-switch path.

  It asks **one question, with no model at all**: does every C# type ADDED in this working tree appear
  on the design?

  | | |
  |---|---|
  | **working tree** | `git status --porcelain --untracked-files=all`, *not* `git diff --cached`. An agent that just wrote six new files has staged none of them, so an index-only hound saw nothing at the moment it mattered. `--untracked-files=all` because the default collapses a new directory to its name and misses every file under it. |
  | **added** | untracked, or index status `A`. A rename or copy is **not** an add — the type already existed and was answered then. A file merely **edited** is never re-asked. |
  | **not authored** | paths under `obj/ bin/ Library/ Temp/ Build/ Builds/ node_modules/` and `*.designer.cs`/`*.g.cs`/`*.generated.cs` are skipped: generator output is not a design decision, and Unity's `Library/` alone holds thousands of `.cs`. |
  | **the design** | any `.puml` in the tree that **declares at least one type** — the format `naama` writes, `entangle` reads and `naamah weave` renders. Falls back to a rendered naamah page's `<script id="graph">` payload only when no `.puml` declared anything, which keeps the common case to a handful of small files instead of sniffing every HTML in the repo. Declaring a type is what makes a file a *design* rather than an extension match: a sequence diagram or a coverage report contributes no names and does not make the tree look designed. |
  | **the answer** | a set difference between two regex scans. The C# declaration regex is deliberately the same shape as `src/entangle/languages/csharp.ts`, and the puml one mirrors `parsePuml` in `src/naama/index.ts` — the only puml parser ayin ships. Nothing to hallucinate, nothing to time out, no round budget to spend. |

  **It never blocks.** A finding rides out as non-blocking `hookSpecificOutput.additionalContext`:
  "you added a type that is not on the diagram" is a thing to tell the agent, not a thing to cost it
  a turn for. Four independent early exits keep it silent — no added `.cs`, no design in the tree,
  every new type already on it, or a repeat of a finding already delivered. An atomic `mkdir` lock
  hashed over the *finding itself* (undesigned types + design sources) debounces repeats and is swept
  after a day; fixing the design changes the key, so the next turn is judged fresh. Caps: 80 added
  `.cs` scanned, 40 designs read, 12MB per design file, 12 types named in one nudge — anything
  dropped is reported in the nudge rather than silently omitted. `--facts` prints the whole
  deterministic verdict as JSON without emitting a hook response.

  **What this replaced, so it is not rebuilt.** The previous hound ran six mechanical git checks over
  the staged index (`staged-foreign`, `meta-guid-changed`, `serialized-field-removed`,
  `enum-ordinal-shift`, `interface-member-added`, `asmdef-reference-removed`) and then paid `ayin -p`
  up to 240s, read-only, to verify them — with the output contract (citation must resolve, `greps_run:
  0` forces `UNVERIFIED`) enforced in the script. The contract worked. The checks did not: five of the
  six were gated on Unity file extensions (`.cs`, `.meta`, `.asmdef`), and the sixth disabled itself
  whenever HEAD equalled its base ref, which is every commit-to-main workflow. Measured on ayin's own
  repo — 0 `.cs`, 222 `.ts`, 261 interfaces — the facts list was therefore *structurally always
  empty*, and the only reachable behaviour was one model call producing a commit-message suggestion.
  A premortem hound that could not premortem. The lesson kept: **a hook that fires at the end of every
  turn is judged entirely on its false positives**, which is why every branch of the silence above is
  a separate assertion in `check:watch`.

  Loop-safe: `stop_hook_active` on the hook payload is honoured, and reading fd 0 is skipped when it
  is a TTY so a manual `--facts` run cannot block forever. The JSON merge into `settings.json`
  only ever touches the one Stop-hook group whose command names `ayin-hound.mjs` **or** the
  pre-1.0.224 `ayin-hound.sh` — so an upgrade replaces the old bash hound (and deletes its script)
  instead of running two per stop; every other key, every other Stop entry, every other hook event
  is left exactly as it was, and an unparseable existing file is left alone rather than risking a
  hand-edited config. Both the hook script and `settings.json` are written via `writeAtomic()`
  (temp file + rename) — a power cut mid-write can never leave a truncated `settings.json` for the
  next Claude Code turn to choke on (an unparseable file would otherwise be presumed hand-edited
  and left alone forever, exactly the case a self-inflicted truncation must not fall into).
- **Unity Accelerator, kept pointed at** (`src/unity-accelerator.ts`): on install and on every
  self-heal, a watched Unity project's `ProjectSettings/EditorSettings.asset` has
  `m_CacheServerMode: 1` and `m_CacheServerEndpoint` asserted — a two-line edit, by line, never a YAML
  round-trip (Unity's `.asset` dialect carries tags and ordering it depends on; re-serializing it is
  how a settings file comes back subtly different and Unity rewrites half of it).

  Three properties are load-bearing. **The endpoint is CONFIG with an empty default** —
  `acceleratorEndpoint`, or `AYIN_ACCELERATOR` — and empty means disabled: no probe, no read, no write.
  A LAN address in source would be a fact about one machine compiled into a public repo (§4) and wrong
  for every other machine besides. **It is written only while the box ANSWERS**, checked by a TCP
  connect with a short timeout: Unity pointed at a dead cache server does not fail fast, it waits on
  every import, so asserting an unreachable endpoint is worse than leaving it unset. **And it never
  reverts** — when the box stops answering the setting is left alone, because this file is tracked and
  an automatic revert would mean a daemon adding and removing a line in version control as a laptop
  moves between networks.

  **Known cost, chosen deliberately.** `EditorSettings.asset` is tracked and shared, so once this
  writes, the file is dirty until committed — and if it IS committed, every teammate and every CI
  runner inherits an endpoint that does not resolve for them. The machine-local alternative is Unity's
  own user preference, which `m_CacheServerMode: 0` already defers to; that trade was raised and the
  project-settings slot was chosen. Note this argues with the `/diff` Stage policy, which deliberately
  skips `ProjectSettings/` as project base config — one writes the file, the other refuses to stage it.

- **The kill switch — `ayin kill dog`** (`src/kill-dog.ts`, `src/hound-off.ts`): `~/.ayin-cli/hound.off`.
  While that file exists the hook exits 0 on its FIRST line — before git, before any file is read —
  `ayin watch` installs no hound, and the daemon's self-heal stops re-adding one
  (`houndInstallAllowed()` is a function, not a constant: the daemon lives for days and the switch is
  thrown from another process). The command also removes ayin's own hound from every registered repo
  and from the repo it is standing in, using the SAME `HOUND_MARKERS` identity `unwatch` uses.
  Why a switch and not an uninstall: `unwatch` can only end a hound ayin installed and registered, so
  a Stop hook someone added by hand — the actual cause of "unwatch did not stop the dog" — is outside
  its reach. A foreign hound is REPORTED, never edited; the report prints the one line
  (`[ -f "$HOME/.ayin-cli/hound.off" ] && exit 0`) that makes any bash hound honour the same switch.
  A file rather than a config key because the deciding code is a standalone copy in another repo, run
  by another program, which can import nothing from ayin. `--off` revives, `--status` reports.
  `AYIN_WATCH_HOUND=0` remains the per-process opt-out.
- **Guards**: commits touching only `reviews/**` (or a root `AYIN-REPORT-*.md`) are skipped (no
  review-of-review loop); the agent files and everything under `reviews/` are excluded from the
  working-tree fingerprint and the review diff — so ayin writing its own reports
  or pointer block never re-triggers a pass;
  vanished commits (rebase/gc) are ledgered as `gone`; LLM/backend failures retry with
  linear backoff up to 5 attempts, then are ledgered as `failed`.
- **Working-tree pass** (every 10 min, only repos whose working tree changed): a review, and nothing
  but a review. A deterministic gate (`NEVER_STAGE_RE` — `ProjectSettings/`, `UserSettings/`,
  `Packages/`, `.vscode/`, `.idea/`, `.vs/`, `hooks/`, `*.csproj/.sln/.user/.vsconfig/.txt` — plus
  `SECRET_RE` for `.env*`/keys/`id_rsa`/`id_ed25519`/anything named `*secret*`/`*credential*`, and
  ayin's own output paths) drops files before the model ever sees them. What's left goes to the LLM
  (`worktreeReview.txt`), which returns a commit message, smells and logging suggestions. The pass
  drafts `.git/COMMIT_EDITMSG` and writes `AYIN-REPORT-SMELLS-<ts>.md`.
- **The daemon never touches the index.** It used to: the pass ran `git add` on what the model (or,
  in a Unity repo, an allowlist — `unityStageReason`) judged meaningful, and `git reset` on its own
  earlier picks, tracked in a `staged` ledger in `worktree-state.json`. A background process deciding
  what belongs in a commit while nobody watches put files in the index their owner did not put
  there, and that was removed outright rather than narrowed again — no `git add`, no `git reset`, no
  ledger. Staging is the operator's, or an explicit foreground act: the `/diff` Stage button and
  `/present`, both through `diff/stage.ts#autoStage`. A `staged` key left in `worktree-state.json` by
  an older build is ignored and dropped on the next pass; whatever that build left in the index stays
  there for its owner to judge. Because the message in `COMMIT_EDITMSG` is drafted from the whole
  uncommitted diff, it describes what is lying in the tree; the ticket-aware `draftCommit` that runs
  after it reads `--cached` only and overwrites it when something is staged.
- The status scan behind the model's file list uses `-uall`/`--untracked-files=all` — without it,
  git collapses a brand-new, never-before-seen directory to one summary line
  (`?? Assets/NewFeature/`) instead of the files inside it.
- `npm run check:watch` (`tool/check-watch.mjs`) is the offline gate for both halves of what
  `ayin watch` writes into a repo: the hound's deterministic facts, and the assertion that the built
  daemon contains no git write to the index. No model, no network — it builds a throwaway Unity-ish
  repo in the temp dir and asserts each decision.

### Weave — the design follows the source (`src/weave/`)

`ayin watch --weave` adds a second watch to a repo: the daemon keeps its naamah design diagram
matching its source, on the WORKING TREE, before anything is committed. Note the direction —
**`entangle` stops code that breaks the design; weave updates a design the code has outgrown.** They
are opposite arrows on the same edge, and pointing `--weave` at a design you are entangling to would
let the contract amend itself to match whatever was just written.

A diagram is written once, during the conversation where it is useful, and is wrong within a week.
Not through carelessness: updating it is a separate act with no immediate reward, performed by the one
person who already knows what changed and therefore needs the diagram least. Everyone downstream pays.
So it is a daemon's job.

**A set operation decides *whether*; a model decides *what*.** Every pass hashes the repo's source
files and compares the types and public members they declare (`entangle`'s `SurfaceLanguage` — C#,
TypeScript/JavaScript, Dart) against the ones the `.puml` declares (`naama`'s `parsePuml`, the only
puml parser ayin has). That is arithmetic: free, instant, identical every time. Most edits are method
bodies, and a body is not a surface, so most passes cost one `git ls-files` and nothing else. Only a
real surface delta spends a model — and the model is handed the delta rather than the diff, because
"which types are missing" is arithmetic and only "which domain does this belong in, and what is this
member FOR" is judgment.

- **`delta.ts`** — the arithmetic. `added` / `removed` / `drifted` / `moved`.
  - Member **names**, public only. Not signatures: a diagram writes `Feed(Telemetry)` where the code
    writes `public void Feed(Telemetry t)`, and comparing those reports drift on every member forever.
    Not private members: a private helper is implementation freedom, and putting it on an architecture
    diagram is noise.
  - **A type whose file disappeared is not automatically a removal.** A rename or a move is one file
    deleted and another added; dropping the type on the way through would delete it and its edges and
    re-add it bare, losing the intent prose only the diagram was carrying. A name that leaves one file
    and appears in another is `moved` — reported, nothing to do. The snapshot stores each file's
    declared type names, which is what makes this answerable without walking the whole repo.
  - **Zero parsed members means UNKNOWN, not empty.** `SurfaceLanguage` reads declarations line by
    line, so `interface IGauge { read(): number; }` on one line parses as having none — measured on the
    first real repo this ran against. Believing it would report every member as lost and send the
    weaver to delete design facts that are true. So a type with no parsed members claims no member
    drift. The trade is one-directional and deliberate: a genuinely emptied type is reported late, at
    the next real edit; a false removal destroys prose nothing else holds.
- **`index.ts`** — the pass. Registration lives in `repos.json` under a `weave` key (design path
  stored **repo-relative**, so a moved or re-cloned checkout keeps a registration that still means
  something); the source snapshot lives in `weave-state.json`; one line per weave lands in
  `weave-log.jsonl`; each run's log under `watch/weave/`.
  - **The quiet window.** A surface delta releases a run only after the tree has been **still for 45
    seconds**, and any movement restarts the clock. A refactor in progress emits a different delta on
    every save — a type half-renamed, a file that exists but declares nothing yet — and the cost of
    firing then is not a slow diagram, it is a design amended to describe a state the code was
    passing through.
  - **First sight is a baseline, not a job.** Registering a repo whose diagram is years behind would
    otherwise spawn one run holding every type in the tree, which is a prompt nothing can act on. The
    gap is reported and the snapshot taken; from then on it reacts to changes.
  - **The result is verified, never trusted.** After the run the design is re-parsed, re-validated
    (`naama validate`) and re-diffed. An agent saying it is done is not evidence that the file parses.
  - **Survives the power cut with no queue.** The snapshot advances **only** after a verified weave, so
    a machine that dies mid-run wakes with the old snapshot, recomputes the same delta and runs it
    again; the work is idempotent because the design either has the type or does not. A queue would be
    a second source of truth that could disagree with the snapshot. Attempts and backoff live in the
    same file, keyed to the delta's own fingerprint — a design the model cannot satisfy must not
    respawn a run every quiet period forever, and a delta that has moved on gets a fresh attempt.
  - **It never reads its own footprints.** `.claude/**`, `reviews/**` and the agent-pointer files are
    excluded from the source scan: `watch` installs a hound `.mjs` into every repo it watches, which
    the TypeScript surface language happily claims, so without that exclusion every hook self-heal
    would look like the tree had moved.
- **The run** is a whole headless ayin (`-p`), not a single LLM call, because reconciling a design is
  tool work: read it, apply authoring lines through `naama`, check, render. It edits that one `.puml`
  and nothing else, and it never commits. Its instruction is `prompts/watch/weaveRun.txt` — a file, so
  how the weaver behaves is tunable without a rebuild.
- **What it does NOT do:** infer relations. `implements`/`extends` are parsed but not turned into
  arrows, because only the author knows which of a codebase's types belong on *this* diagram.
- `npm run check:weave` (`tool/check-weave.mjs`) drives the whole decision tree offline: it injects
  both the prompt builder and the runner, so no agent is ever launched, and it moves `$HOME` to a
  throwaway dir first — a gate that cleared the real `weave-state.json` would silently delete the
  snapshot of every repo the operator weaves.

## Prompts (`prompts-service.ts`, `prompts.ts`, `prompts/`)

Prompt text never lives in source. Each package ships its prompts as `.txt` files beside its code —
ayin's own in `prompts/ayin/`, a tool's in `<tool-package>/prompts/` — and the operator's editable
copy lives at `~/.ayin-cli/prompts/<namespace>/<id>.txt`, which is the only thing read at call time.

`prompts.register(namespace, sourceDir)` copies any locally-missing id from SOURCE to LOCAL and
returns a `PromptBundle` bound to LOCAL. Copies are atomic (temp file + `rename`), so an interrupted
run leaves either the old prompt or the new one, never a truncated one. **Materialization never
overwrites** — a local file is the operator's; a newly shipped id appears on the next boot; an edited
one is untouched. `restoreDefaults()` is the only overwriting path and is explicit.

Tools receive their bundle by **injection**: the registry reads `tool.promptsSourceDir`, materializes,
then calls `tool.bindPrompts(bundle)`. `BaseTool#prompt(id, vars)` reads through it. A tool therefore
depends only on an interface ayin provides — not on the service singleton, not on `~/.ayin-cli` — which
is what allows tool packages to live in their own public or private repos. A tool with no bundle throws
a clear error rather than running on empty text.

Variables are `{{UPPER_SNAKE}}`. An unknown id throws. `config` (numeric knobs, the OpenAI key) stays
in `~/.ayin-cli/prompts.json` — settings are not prompts. Installs predating the file store are
migrated on first run: prompt entries move out of `prompts.json` into `.txt` files (operator edits
preserved), and the original is kept as `prompts.json.pre-filestore`. The `:7773` editor UI projects
the file store into one JSON document keyed `<namespace>/<id>` and fans saves back out to the files.

### Variable drift — the silent failure "never overwrite" creates

Materialization never overwriting is right for **wording**, which is the operator's. It is wrong for
`{{VAR}}` placeholders, which are the **interface between the code and the text**. When the code starts
passing `{{DELIVERABLES}}` and the local copy predates that variable, the code supplies the data, the
prompt never asks for it, and the model is simply never told. Nothing errors. Nothing logs. An entire
feature is silently absent.

That is not hypothetical — it was found by auditing, not by noticing. A local `planDocument.txt` several
versions behind meant a whole new plan section reached the model as nothing, and a local `system.txt`
was missing the **"Ready for QA"** line, so the QA gate's explicit trigger never fired at all.

So `register()` compares the variable SETS (never the text) and records a `PromptDrift`;
`promptDriftWarnings()` is printed at boot on every path, headless included. `restoreDefaults()`
remains the only overwriting path — the operator is told, loudly, and decides.

### Prompt economy — see CLAUDE.md §3a

Prompts here are read by a coding agent doing tool calls, on a turn the operator is waiting through.
A token you add costs a slice of the attention available to **every other token, including your hard
constraints** — 18 of 18 frontier models degrade as input grows, one distractor measurably hurts, and
mid-context material loses >30%. The rules (delete politeness, justification, non-format examples,
hedges; budget `MUST`/caps to ≤3 per prompt; constraints first or last) live in CLAUDE.md §3a.

**Measure the variables before tuning the wording.** `npm run audit:prompts` dumps every prompt with
its effective text, call sites, size and variable drift. The lesson that produced this section:
tightening the prose of `planGrounding.txt` saved ~800 characters; retrieving instead of dumping the
`{{CATALOG}}` it wrapped saved ~8,100.

## Retrieval — see [`INDULGE.md`](INDULGE.md)

> **[`docs/INDULGE.md`](INDULGE.md) is the source of truth for the corpus** — its guarantees, the
> retrieval order, staleness, portability, and the two project-type hooks. This
> section is a summary; that document is the argument for why ayin is not a harness around a model.

**Nothing is retrieved yet.** ayin still finds code the agentic way — `grep`, `find_files`,
`read_file` and `explore`. The earlier retrieval surfaces (a grounded Q&A corpus generator,
transcript-mined episodes, and a `docs_search` tool over a specific backend's documentation index)
were **removed**: each one was naive retrieval and each one hard-wired ayin to one operator's
private backend. No code path embeds, indexes or retrieves anything.

The replacement is being built in three phases. **Phase 1 — `indulge`, the corpus — is partially
landed and RUNNABLE.** `ayin indulge` builds a corpus end to end, gated by
`npm run check:indulge` (94 assertions). Phase 2 (embeddings) and Phase 3 (injection sites) are not
designed yet — Phase 1's chunks get read and judged by hand first, because a RAG is worth exactly
what its chunks are worth.

### `find_references` — who points AT this, and the third hook kind (`indulge/finders/`)

Every other read tool goes one way: `explore` finds a file from a description, `read_file` opens it,
`prefab_inspect` resolves what it references. The question an engineer asks before touching
anything — *what breaks if I change this* — had no tool at all, and the model working in a real Unity
project reported it as friction twice.

**The Unity half is the case no text search reaches.** A script is instantiated from a prefab by a
guid that appears nowhere in the script: the prefab carries `m_Script: {fileID: 11500000, guid: 7b1c…}`
and the only place that guid is written down is the `.meta` sidecar. Grep the class name and you find
the C# and miss the prefab. `finders/unity.ts` resolves the sidecar and searches the serialized
formats for the guid — for any asset with a `.meta`, not only scripts — and reports the YAML key that
owns each hit, because "this prefab contains the guid" is barely better than the grep while
"`m_Script` IS this class" answers whether it can be deleted. A bare 32-hex guid is a valid target
too, which folds the reverse lookup ("what IS this guid") into the same call.

**The source half is multilingual by reuse.** `languageFor()` already decides which of
csharp/typescript/dart/python/go/rust/ruby/java/cpp claims a path, and `surfaceOf()` already returns
what it declares. `finders/code.ts` asks that pair and greps the answers, so a tenth language arrives
here the moment it arrives there rather than needing a case. It is a TEXT search and says so in its
own `describe()` — no compiler here resolves imports, so a hit is a mention and a comment counts.

#### Why a third hook kind rather than a method on `SurfaceLanguage`

That contract is entangle's — declarations, domains, platform types, nine implementations that exist
to answer "what does this file DECLARE". Reference finding runs the other way and has a different
natural unit: a Unity script is referenced from YAML by a guid that parsing the C# can never produce.
Adding `referencesTo` there would make nine modules carry a method eight of them return `[]` from. So
`Finder` joins `Attributor` and `Indulger` in `indulge/hooks/`, with the same loader: built-ins ship,
a pack in `~/.ayin-cli/finders/` overrides one by id, and a broken pack degrades the tool instead of
breaking it. Order is the answer's order — Unity is asked first, so a script's prefabs come before
the code that merely names it.

#### Three ways it lied before the gate existed

All three were found the first time it ran against a real project, and all three return the same
shape of wrong answer — a short list or an empty one, from a tool whose whole job is to be trusted
before a delete.

- **`projectRoot` was handed a file.** It shells out to `git -C <path> rev-parse`, which fails on a
  file path; the fallback root was not the repository, so every finder searched the wrong tree and
  answered "no references" about a class with dozens.
- **The grep timed out.** Searching a whole Unity tree for a C# type name reads every `.bundle` and
  every serialized asset; at 25 seconds it was killed, and a killed search produces no output. The
  include set now comes from the language itself — `handles()` is by extension, so asking it about
  each candidate gives the file types for free.
- **macOS grep prints no `./`.** GNU grep prints `./Assets/x.cs:9:…` when told to search `.`; BSD
  grep prints `Assets/x.cs:9:…`. A parser anchored on the prefix dropped every hit.

And one way it was merely useless: falling back to the FILE NAME when the parser found no
declaration turned `unity.ts` into a search for "unity", which matched prose in three gate scripts
and labelled it as references. A stem is only searched for when it reads as a symbol — a capital, an
underscore or a digit — and when it is used, `describe()` says it was guessed.


### `indulge` — the per-repo corpus (`src/indulge/`)

    ayin indulge --repoPath <path> --domains "rendering,checkout-flow"

The eventual shape: a **domain** is an arbitrary string the operator types. It maps to nothing
structural and **may match nothing in the repo** — in which case indulge records `matched: 0` and
stops. It never invents a file list to have something to work with; a corpus containing invented
files is worse than no corpus, because it is confidently wrong at retrieval time.

**A build ends with notes that follow a path across files** (`flows.ts`; links between them in `related.ts`;
docs/INDULGE.md "Notes that follow a path").

**By default questions and answers are written together, from groups of related files** (`notes.ts`,
docs/INDULGE.md "Notes from related files together"). The stages below describe `--per-file`, which also
serves small windows and `--deep`.

Three stages, each writing its results to disk as it produces them: **discover** the files a domain
touches, **generate** the questions worth answering about them (model-generated, not templated),
and **answer** each one as a full explore-style investigation. Every answer carries citations that
are verified — path, line range and blob sha — **before** its chunk is written; a chunk whose proof
does not resolve is recorded `failed` and never stored.

**It is an overnight job, and that sets every design decision in the store.** The operator starts it
in the evening and closes the laptop, so a crash, a reboot or a `kill -9` at 02:00 must cost at most
the one question in flight — never the hours before it:

| Property | How |
|---|---|
| Nothing lives only in memory | JSONL, appended and flushed per record (`appendFileSync` opens, writes, closes) |
| A torn line never costs the corpus | Every reader skips a line that will not parse — the normal aftermath of a power cut mid-append |
| Status changes never rewrite a file | `pending → answered` is a second line with the same `id`; readers merge in order, last wins |
| Whole-file documents are atomic | `manifest.json` / `progress.json` go through `writeAtomic` (temp + rename) |
| A restart knows what was in flight | Runs left `running` are closed as `interrupted`; their data stays and is what the next run resumes from |
| A stale lock needs no human | A lock whose pid is dead (same host) or whose heartbeat stopped (any host) is **adopted**, not obeyed. A live one is refused by name |
| Re-runs expand, never restart | `questionId` and `chunkId` are content-derived and stable; a known id is skipped. `sourceSha` is the invalidation key — unchanged file, no re-answer |

Storage is **outside the work tree**, in `~/.ayin-cli/rag/<repo-key>/` (`AYIN_RAG_DIR` overrides it).
Chunks quote method bodies, and a work repo belongs to an employer: one `git add -A` in the wrong
directory would publish the corpus.

**The corpus is PORTABLE — build it overnight on a big box, use it on a laptop.** Every path inside a
chunk is repo-relative POSIX, and `<repo-key>` is derived from the repo's IDENTITY rather than its
location: the normalised `origin` remote (`github.com/owner/repo`), else the **root commit** (identical
in every clone, immune to renames and re-hosting — but it changes if history is rewritten, which is
why the remote comes first), else the absolute path for a directory that is not a git repo, which is
not portable and says so. The slug comes from the identity too, so a repo cloned into a
differently-named folder still resolves to the same corpus. `manifest.identity` records which was
used, so a directory name is explicable rather than a mystery hash.

    scp -r nuk:~/.ayin-cli/rag/<key> ~/.ayin-cli/rag/     # or:
    ayin indulge --import <dir>

`--import` refuses a corpus built for a *different* repo — dropping one project's answers onto another
fills retrieval with authoritative-looking chunks citing files this tree does not have — and reports
how many are already stale against this checkout. It refuses to merge into an existing corpus silently.

Keying on the path was the earlier design, chosen so two checkouts of one repo stayed separate.
That predated the staleness layer; now every chunk is labelled per-file against the tree in front of
it, so sharing is safe and immobility was pure cost. A corpus built before this is **adopted** on
first open (renamed to the identity key) rather than orphaned — it cost a night of GPU.
`chunk.repoPath` is deprecated and no longer written: it was an absolute path, unread by anything,
that put the building machine's home directory in every chunk.

```
~/.ayin-cli/rag/<repo-key>/
  manifest.json      repoPath + one row per run (domains, headSha, totals, status)
  files.jsonl        stage 1 — one line per discovered file
  questions.jsonl    stage 2 — one line per question, PLUS one line per status change
  chunks/<id>.json   stage 3 — one answered, citation-verified question
  progress.json      heartbeat — stage, done/total, current item
  run.lock           the running process, so two indulges cannot share one corpus
```

Duplicate-checking is O(1) per append against an in-process id cache seeded from disk. This is not a
micro-optimisation: re-parsing the JSONL per append is quadratic, and measured at 175ms for 500
questions but 51s for 8000 — a repo whose files × entities × 5 categories reach five figures would
have spent the night on bookkeeping instead of answers.

> Full rationale in [`INDULGE.md`](INDULGE.md).

#### Stage 1 — discovery (`discover.ts`)

The model picks the **seeds** (only something that reads code can answer "which files implement
checkout?"), and every path it names is resolved against the filesystem before it is kept: a path
that escapes the repo, does not exist, or is a directory is refused. Refused paths are counted as
`hallucinated` and reported, never stored. `exploreExecute` gained a `cwd` param for this — indulge
investigates the repo at `--repoPath`, and passing it per call is what keeps that from becoming a
`process.chdir()`.

From the seeds the walk is **deterministic**, because stage 3's citations have to be real. Three
edge kinds, strongest first:

| Edge | Built from | Why |
|---|---|---|
| import | relative `import`/`require` specifiers, resolved to files that exist | Names the file directly. `./x.js` → `x.ts` is handled — under NodeNext every TS file imports its sibling that way |
| imported-by | the same edges reversed | "who calls this" is half of what a corpus is asked |
| mention | identifiers intersected with the declared-type table (`surfaceOf`), **gated by reachability** | The only signal in C#. A mention counts only if the target's namespace is one the source `using`s, or its own |

Mention edges are filtered through the language's own `isBuiltinType`, and a name declared in more
than three files is dropped as ambiguous. Both guards are measured, not theoretical: `session-record.ts`
declares `type Event`, and without the filter every file mentioning the DOM/Node `Event` was linked
to it — a plausible edge that is simply false. `referencesOf` is deliberately *not* used for edges;
it answers entangle's question (which manifest unit does this cross), and a bare specifier names a
package rather than a file.

**`--max-files` bounds how DEEP the walk goes, not how much of a level it sees.** The cap is checked
at the depth boundary: the level in progress finishes, and the cap decides only whether to start the
next one. Cutting mid-depth returns an arbitrary subset of one hop chosen by iteration order —
measured on a real run as "depth 1" giving 27 of however many direct neighbours existed. Depth is a
claim about completeness; a half-walked level is not a depth, it is a coin flip. A single enormous
level is still bounded by `DEPTH_OVERRUN` (4× the cap), and that case says INCOMPLETE out loud.

**Popularity disqualifies a name.** A type mentioned by more than `MAX_MENTIONERS` (25) files is
*ambient* and stops being an edge in either direction — `ILogger` named by 300 files says nothing
about which of them belong to this feature; the popularity IS the proof that it does not
discriminate. And each file gets a `MAX_FANOUT_PER_FILE` (12) budget per depth, a structural bound so
one hub cannot decide the corpus. Measured: on a namespace-free Unity-shaped repo of 206 files where
201 name one ambient type, discovery returns 5 — the seed, the type it really uses, and the three
files that really use that.

The namespace gate below does nothing in a codebase with **no namespaces**, which is most Unity C#;
these two caps are what hold there.

**A shared name is not a dependency.** Measured on a real 3454-file Unity repo: C# has no relative
imports, so `0 import edge(s) resolved` and every hop fell through to mentions — with 5270 declared
types, depth 2 pulled in 337 files for a 40-type feature and hit the cap. A mention edge now requires
`reachable()`: the target's namespace must be one the source declares with `using`, or its own
(same-namespace types need none). On a fixture where 40 unrelated files name the same type from
another namespace, discovery returns 3 files instead of 43.

**A seed must be SOURCE.** A real run seeded on `Core.csproj`, a test `.csproj`, and — best of all —
ayin's own `AYIN-REPORT-*.md` output file, and the csprojs each produced four questions. Those exist,
so the path check passed them; a question about a generated project manifest is a spent
investigation. Seeds now require `languageFor()` to handle the file, and skipped paths are reported.
Citations stay unrestricted — a citation may point at anything that exists.

**Unity sidecars never enter the corpus.** A `.meta` exists beside every file, so a model asked for
"the files that implement X" lists `RewardService.cs.meta` and the path check passes — a question
about a GUID costs a real investigation and answers nothing. `NOISE_EXTENSIONS` refuses those plus
binary assets, even when a model names them explicitly.

`bin/` is **not** in the skip list. It is MSBuild output in .NET but the CLI entry point in a Node
package, and skipping it dropped a real source file that imported the seed. `obj/` stays skipped —
MSBuild generates `.cs` there, which would be indexed as if hand-written.

Verified on ayin's own source: seeded with `session-record.ts`, depth 1 returned exactly the four
files that import it plus the one it imports — the same set `grep -rl` returns, with no extras.

#### Stage 2 — question generation (`questions.ts`)

Questions are **model-generated, not templated**: a fixed list asked of every project produces a
corpus of answers nobody needed. One call per **(target, category)**, where a target is the file
itself or one entity in it (declared type, public method, public property — a private helper is not
what tomorrow asks about). Per category rather than one call for all five, because asking for five
kinds of thing at once returns five shallow examples of the easiest kind; each category's focus is
one tunable line in `prompts/indulge/category*.txt`, wrapped by `questionFrame.txt`.

**Depth decides priority, in both stages.** A seed IS the feature; a neighbour is context. Questions
are budgeted by depth (a seed gets the full per-target allowance, depth 1 half of it and fewer
entities, deeper still one), and answers are ordered **depth first, then file**. Both were measured
on a real repo: peripheral interfaces reached at depth 1 produced 40 questions each against the
seed's 12, and with `--max-questions 15` an alphabetical answer order spent every one of them on a
depth-1 neighbour while the seed got none. On a capped run the order IS the corpus.

`NONE` is a real answer that must survive as zero questions — a file with nothing worth asking
should produce nothing rather than four questions invented to fill a quota. The source shown to the
model is clipped at 12k characters and **the clip is announced in the prompt**, so it never writes
questions about code it was not given.

**Resume granularity is the (file, entity, category) triple.** If the store already holds a question
for one, the model is not asked again — a resumed run makes zero calls for work already done. A
generation that FAILS (model down) writes nothing and leaves its triple un-done, so the next run
retries it rather than recording it as complete. `shouldStop` is checked between calls, so a
shutdown lands between records. Caps per target and per file keep one verbose generation from
ballooning the night's work.

The `ask` seam is injectable, which is what lets the gate prove resume, caps, dedup and the
failure path — the parts that decide whether a night is lost or repeated — without a GPU.

#### Stage 3 — answering, and proving it (`answer.ts`)

**No proof, no chunk.** Every answer carries citations, and every citation is verified against the
filesystem *before* the chunk is written: the path resolves **inside** the repo, the line range is
within the file's real line count, and the blob sha is computed from the bytes on disk rather than
taken from the model. Unresolvable citations are dropped and counted (`rejectedCitations`); if none
survive, the question is recorded `failed` and stored nowhere.

That severity is the point. A plausible-but-wrong chunk is worse than a missing one, because at
retrieval time nothing distinguishes it from a correct one — it gets injected into a prompt,
believed, and acted on.

Two paths:

- **`git`** — the facts come from `git log` / `rev-list` / `shortlog`, never from a model, because an
  approximated commit sha is a lie with a plausible shape. The model only selects and phrases over
  that output **plus the current source**, and every sha it writes is re-checked with `rev-parse
  --verify`. Both refinements were measured: answering deterministically returned a commit listing to
  *"which commit explains **why** `noteShape` uses a bounding-box heuristic?"*, which is a non-answer;
  and given history alone the model correctly refused, noting it had not been shown the code. The
  reason a thing looks the way it does is usually in the file.
- **everything else** — the code itself, in **one call**. Stage 1 already walked the reference graph
  and recorded every neighbour and *why* it is one, so `files.jsonl` answers "which files matter"
  before the question is asked; running a 12-iteration explore loop to rediscover it cost 5–10 model
  calls per question. Measured on the same three questions: **131s each via explore, 17s direct** —
  7.7×, with 0 failed and 0 rejected citations either way. Citations get *better*, not worse: the
  model cites line numbers from the numbered file in front of it rather than from remembered grep
  output.

  Context is `q.file` plus its graph neighbours in both directions (files whose reason names it, and
  the file it was reached *from*), capped at `MAX_CONTEXT_CHARS` (50k ≈ 12–13k tokens, against the
  measured `AYIN_OLLAMA_CTX` default of 16384). Anything dropped is **announced** — a silently
  clipped file makes the model cite lines that were never shown.

  **Sources go first, question last**, and questions are answered grouped by file, so consecutive
  questions about one file share a byte-identical prefix and the server's KV cache pays prefill once
  per file instead of once per question.

  `--deep` restores the explore path when thoroughness matters more than the night.

#### The command

    ayin indulge --domains "rendering,checkout" [--repoPath <path>]
    ayin indulge --status      what it is doing now, how far along, and whether it is still alive
    ayin indulge --report      write the audit markdown and stop
    ayin indulge --dry-run     discover only — file list + question estimate, spends nothing
    ayin indulge --restart     discard the corpus and rebuild (the default is RESUME)

Every run writes a **session record** (`~/.ayin-cli/sessions/<id>.jsonl`) — the invocation, each
stage's counts, and a closing line naming chunks/unproven/pending and the report path. Without it the
command established no session id, so `session-record.ts` silently no-opped and an eight-hour
unattended run left no account anywhere a reader would think to look. That matters most when the run
happened on a different machine: the record is what comes back.

`indulge` is in `NO_TUI_COMMANDS`: it runs for hours under `nohup`, so blessed must never grab the
terminal. **Resume is the default** — every stage reads its remaining work from disk, so re-running
after a kill continues rather than restarts. SIGINT/SIGTERM are cooperative: the flag is set, the
record in flight finishes, the manifest closes honestly, and a second signal exits at once.
Generation is enqueued through the **llm authority** as a background consumer, so an overnight sweep
never starves a human at the keyboard; no resource layer simply means the provider is reached
directly. A domain matching nothing exits 0 having written only a manifest.

Verified through the CLI on naamah: a no-match domain wrote no file list; a real build produced 2
chunks with 0 rejected citations; a re-run generated **0** new questions, answered only what was
left, and reached 4 chunks with 0 pending.

Sequential for now — the GPU serialises generation anyway, so concurrency would only hide file and
git I/O while complicating progress and resume. Recorded in `TechDebt.md` as the knob to add if a
real night proves I/O-bound.

Verified against real code (naamah, gemma4): 3 answered, 0 failed, **0 rejected citations**, 110s.
Spot-checked by hand — a claim about recursive descent cited `extract.mjs:43-47`, whose line 46 is
exactly `else yield* groups(inner);`, and a git answer pointed at `115-121`, the comment that does
explain the heuristic.

#### Retrieval — how the corpus reaches the agent

Two halves, deliberately asymmetric.

**Push — `read_file`.** Reading a file appends what the corpus already answered *about that file*.
It is an exact path lookup (`entity.file`, `files[]`, every citation), **not** a similarity search:
no embedding, no threshold to tune, and it cannot surface a plausible-but-unrelated chunk, which is
the failure mode every score eventually produces. Ranked by **overlap with the lines actually on screen**, not by recency — measured wrong: reading
lines 115-118 surfaced a chunk about lines 277-287 first, while the chunk citing 115-136 came second.
The most recent answer about a file is not the one about the part you are looking at. A narrow read
(≤60 lines) carries ONE chunk, a whole-file read two: a four-line peek used to come back with 2.7 KB
of notes attached, eight times the size of the code it annotated.

Chunks carry `domains: string[]`, not one domain. A file discovered under two domains belongs to
both, and a single label made it invisible from the other — which matters because domains are the
coarse index retrieval searches first. Corpora written before this still read via their single
`domain`. It lands in
the tool RESULT, so it inherits the window's observation masking (it compresses to a stub on its own
after a few messages) and never churns the KV-cached prefix.

**Pull — `corpus_search`.** Everything else, on demand, so an open-ended lookup costs attention only
when the agent asks. Two passes, coarse to fine.

*Cheap pass first (`lexicon.ts`).* Most real questions carry a **handle** — a file, a class, a method.
An exact symbol match is not "probably relevant", it is the thing that was asked about, and it costs
no model. Chunks carrying a matched name become the candidate set; the rest are out of the race
rather than merely out-ranked. Three mechanics: **normalise for the index** (`noteShape`,
`NoteShape`, `note_shape` → one key — edit distance tolerates those differences, but only between
strings it is asked to compare, and bucketing decides which pairs ever meet); **all trigrams, not the
leading three** (`ntoeShape` buckets under `nto` and would never meet `not` — this is what pg_trgm
exists to solve); and **Levenshtein last, on candidates only**, since edit distance is a re-ranker,
never a scan.

Symbols come from `entity.name`, file paths, **and the question/answer text** — measured: on a real
corpus every chunk had `entity: null`, so the index held nothing but file paths and `noteShape`
matched nothing. Backticked spans are the strongest source (the model marks code that way
consistently); camelCase/PascalCase words are the second. Plain prose contributes nothing, because an
index of every word is the same as no index.

*Then the corpus pass* over that candidate set (question ×3, path ×2, answer ×1 today; cosine once
Phase 2 lands). A named hit adds a flat boost above any amount of word overlap — it is a different
KIND of evidence.

Both label staleness through `assessChunk` — a pulled chunk is exactly as dangerous as a pushed one —
and both end with a line saying how far to trust them: a note marked "cited files unchanged" is current,
any other is checked against the code first. `/corpus off`
disables injection (search still works), because *"does retrieval help?"* is answered by running the
same task with it off, not by intuition.

Not injected: **grep** (many hits per call, in tight loops, weak per-hit relevance) and **explore**
(its whole value is that it goes and checks — feeding it pre-baked conclusions is the one place a
stale chunk does the most damage; it can call `corpus_search` itself instead).

#### Phase 2 — vectors (`embed.ts`)

    ayin indulge --embed        # CPU, no GPU, no authority taken

An embedding model is **not** a chat model: `nomic-embed-text` is ~270 MB against gemma's 15+ GB,
generates nothing, streams nothing, and returns one 768-float array per input in milliseconds on CPU.
It does not compete for the card and evicts nothing, which is why this stage takes no LLM authority.

**Where embeddings are asked for is ONE DOOR by default.** `embedUrl()` resolves
`AYIN_EMBED_URL` → the `embedUrl` config key → `llmBaseUrl()`, and unset means the same endpoint
everything else uses. It used to fall back to `127.0.0.1:11434`, reaching around whatever serves the
model to poke Ollama's own port: on a machine talking to a remote endpoint there is nothing there, so
`--embed` failed with `fetch failed` while generation had worked all night — the failure was the
design working. The env var and the config key are the two EXPLICIT escape hatches, for the real case
of a small embedder on the local machine while generation goes to a bigger box; neither is a fallback
the code reaches for on its own. `embedProvider()` is inferred from the model name (`text-embedding-*`
→ OpenAI, else the endpoint) rather than configured separately, because one setting that can be wrong
beats two that can contradict — and the OpenAI path BILLS the operator, so which one is in play is
worth knowing. Batch size follows from the API, not the model: OpenAI's `input` takes an array (96),
a local `/api/embeddings` takes one prompt (1).

Two rules make vectors safe to keep. **A vector is only comparable to vectors from the same model** —
not "worse results", meaningless ones; mismatched dimensions crash (lucky), matching dimensions
produce confident garbage silently, so every record carries the model NAME and a foreign-model vector
is counted and ignored rather than reused. And **vectors are derived data; chunks are the asset** —
`chunks/` is portable and model-agnostic, `vectors.jsonl` is neither, so a corpus copied to another
machine is re-embedded there (minutes on a CPU) rather than shipping numbers that machine cannot read.

Search narrows by name, then ranks by cosine:

1. **names** (`lexicon.ts`) — only a *strong* match (≥0.9) restricts the candidate set. Measured: "how
   does it figure out where the speech bubble **points**" fuzzy-matched the symbol `pathPoints` and
   gated away the chunk that actually answered it. An exact name is evidence; a fuzzy hit on an
   English word is a coincidence, so weak hits boost instead of filtering.
2. **cosine** over what survived. No domain filter: it cost a third of the findable facts (`docs/INDULGE.md`).

Verified on a real corpus: *"why might the box come out the wrong size"* returns the `tailApex`
bounding-box chunk while sharing almost no words with it. If nothing is embedded or the endpoint is
down, `corpus_search` falls back to the keyword path alone (normally both rank, `keyword.ts`) — the header says `[semantic]` or
`[keyword]` so which one answered is never a guess.

**What a question must be** (`questionBatch.txt`, `questionBatchMulti.txt`). In a corpus of 2,870 recent chunks half
the questions named no identifier and 458 said "this method": nothing a search could match. A question now
names its class or feature and asks about behaviour, not about what a declaration already says. Same three
files, before and after: 2 of 57 questions named their class, then 52 of 52.

#### Phase 3 — the prompt sites

| | |
|---|---|
| **a prompt that states a task** | automatic — the first of a session, or any of 400 characters and more (a pasted ticket) (`promptStatesTask`) |
| `/embed` · `/embed off` | every prompt this session |
| `/embedthis <question>` | one prompt only |

A prompt is a much worse retrieval key than a file path: a large share of turns are `continue`,
`yes`, `now the other one`, and embedding those returns noise with a confident score. The operator
knows their intent; a cosine value guesses at it — so this is opt-in, with a prompt that states a task as the
exception. The query is not the prompt: one call (`corpusQuery.txt`) writes up to three questions, one per topic, and each is looked up on its own; a note is shown once. NONE means no lookup. Where a corpus exists the system prompt says so (`projectCorpus.txt`): how many notes, about what, and to ask before reading. Prompts under three words are skipped outright.

The block rides in the turn's `<turn_context>` (prepended to the turn's prompt message) inside `<corpus>` —
it changes every turn by definition, so there it is appended history and invalidates nothing, and in the per-round tail it would cost a
full re-read every round on a hybrid model (see "The calls already made are in the prompt"). Lifetime
is the TURN — set before the loop, cleared after — so it survives every round (where the plan forms)
without pinning one turn's lookup into the next, where the task has usually moved on.

Shape follows `/plan` and `/qa` (bare toggle, `…this` one-shot) rather than inventing a third
convention for the same idea. **Phase 3** injects retrieved
chunks at named prompt sites. Neither is designed yet — Phase 1's chunks get read and judged by hand
first, because a RAG is worth exactly what its chunks are worth.

## TUI (`src/ui/`)

The interface is a tree of decoupled widgets behind the `ui.ts` façade (the exported function
API — `addMessage`, `setAgentStatus`, `setStatus`, … — is unchanged, so nothing outside the
tree knows about the internals). Design rules:

- **One geometry authority.** Widgets never touch each other's `bottom`/`height`. The screen
  is a bottom-up stack (status bar → input → hints → chat gets the rest) managed by
  `layout.ts#relayout()`; a widget that changes height calls `relayout()` and everything
  restacks. Adding a new bottom-docked element = one entry in the stack registration.
- **One keypress router** (`keys.ts`) and **one theme** (`theme.ts`).
- **Markdown renders everywhere prose can appear, not just the chat transcript** (`markdown.ts`).
  `renderMarkdown` (one logical line in → one styled line out, no rewrapping) served the scrolling chat
  box fine, but fixed-width contexts — the permission dialog's `body` (the agent's own "why it wants
  this" reasoning, which routinely carries full markdown), a QA card's body lines — showed that same
  prose completely raw (literal `**`/`###`/`*`), because wrapping ALREADY-tagged text risks splitting a
  `{tag}` mid-sequence and corrupting the whole render — so those call sites just never attempted it.
  `renderMarkdownWrapped(text, width, wrap)` fixes this the safe way: strip line-START markers (heading
  `#`/`##`/`###`, bullet `-`/`*` — harmless to strip before wrapping, since they only ever affect where
  a paragraph begins) → wrap the STILL-PLAIN paragraph text (inline markers like `**`/`` ` `` are
  ordinary characters to the wrapper) → apply `inlineFormat` (now exported) to each ALREADY-WRAPPED
  line independently, then bold the whole paragraph if it was a heading. `dialog.ts`'s `body` and
  `chat.ts#formatGateCardForChat`'s body lines both use this now. Known, accepted degradation: a bold/
  code span itself longer than one wrapped line loses its styling on the split line rather than
  corrupting the tag stream — correct for a side dialog, wrong for the main transcript, which is why
  `renderMarkdown` itself is untouched for that path. Also fixed in the same pass: `renderMarkdown`
  never escaped a literal `{`/`}` the MODEL wrote in ordinary prose (only inside fenced code blocks) —
  a latent tag-corruption risk now closed the same way `chat.ts`'s own `escapeBlessedTags` already
  protects tool-output previews.
- **Copy-paste contract, as amended** (`screen.ts`). The old rule was absolute: never enable mouse
  tracking, because it hijacks terminal-native text selection and copying transcript text matters more
  than a wheel. It was right about the tradeoff and wrong that the tradeoff is total — every terminal
  worth using lets **Shift+drag** bypass an application's mouse reporting and select natively. So the
  wheel is enabled in exactly one place (`keys.ts#installMouseRouter`) under two conditions that keep
  the rule's spirit: **wheel events only** (nothing is `mouse: true`, clickable, focusable or
  draggable, so a click still does whatever your terminal does with it) and **switchable**
  (`AYIN_MOUSE=0` restores keyboard-only exactly, for a terminal without the bypass).
- **Scrolling, in one place.** Wheel (3 lines/notch) · `PgUp`/`PgDn` (half page) · `Shift+↑`/`Shift+↓`
  (one line). **The wheel works with tracking OFF too** (`keys.ts#wheelBurst`): terminals in alternate-
  scroll mode turn a notch into a burst of ↑/↓ in ONE input chunk, which ayin reads as scrolling — a
  real key press is one arrow per chunk and stays prompt history. Reported before: "I cannot scroll
  up by any means. Up arrow circles prompt." `npm run check:wheel` pins the classifier. Plain `↑`/`↓` are **prompt history** — but inside a multi-line buffer they move the
  cursor between lines first (`input.ts#moveCursorLine`), because pressing ↑ to fix the first line of a
  three-line prompt used to replace the whole thing with the previous prompt and lose what you wrote.
  History is reached only from the buffer's first or last line, exactly like a shell.
- **Nothing is truncated silently** (`widgets/chat.ts`). Every card obeys a line budget **and** a
  ~5k-char budget, because a line budget alone is not a budget: one minified JSON response is a single
  line of 400 KB and passes any `lines.length` check. The `write_file` diff card had no cap at all —
  rewriting a 3000-line file painted a 3000-line card and buried everything above it — and now shows
  head + tail with an honest middle marker, since a diff's end matters as often as its beginning. Every
  omission states how many lines and bytes were withheld, and that the full output is still an artifact
  (`Ctrl+O`) or can be handed to the background (`Ctrl+B`), so truncation never reads as data loss. The display budget is deliberately a *different*
  number from the model's own clip in `agent/window.ts`: "how much should a human read" and "how much should
  the model see" are different questions.
- **Folding, on by default** (`Ctrl+F`, `widgets/chat.ts`). A second, blunter cap on top of the per-tool
  budget: five body lines per card, whatever the tool. The budget answers "how much of this tool is worth
  reading"; the fold answers the question an operator asks with one key — "not now" — which is why a
  20-line plan card and a 34-line diff obey it too. It is computed **while painting, not while formatting**,
  so one keypress refolds the whole scrollback rather than only the cards built after it; the card's own
  furniture (the `▸` header, the `╰` footer, the omission note, and a `!command` card's `$`/✓ lines) is
  never folded, because hiding the note would take the `Ctrl+O` hint away with the output it points at.
  Unfolding restores each card's budget, not the full output — that is still `Ctrl+O`.
- **The edit card** (`renderDiffCard`, `widgets/chat.ts`; `write_file`, `str_replace`, `prefab_edit`). One
  header — `± <path>  added N lines, removed M lines` — then every line NUMBERED (the new file's number for
  context and additions, the old file's for deletions), additions and deletions on a solid green / red band
  padded to one width, and `⋮ <enclosing declaration>` between hunks. The `diff --git`, `---`/`+++` and
  `@@` lines are parsed, not painted. Measured on a real `str_replace`: the old card painted the long
  `diff --git a/… b/…` line on a coloured bar that `wrapPre` cut mid-tag, and the 5-line fold spent all five
  lines on that bar, the `@@` and the three leading context lines — it showed the context and hid the
  change. Now a diff card folds at 24 body lines, not 5, and is wrapped by `wrapTagged`, which counts only
  painted cells, reopens the open tags after a cut, and continues a code line under its own code column so a
  band stays a band. Above 60 rows the card keeps 44 from the head and 12 from the tail and says how many it
  cut; the producer (`buildUnifiedDiff`, 3 lines of context, 160-line cap) is unchanged.
- **Colour depth** (`ui/screen.ts`). A green / red band only survives if blessed emits it. Two defaults
  painted every diff line cyan on black: its hex→palette match cache is populated while the palette is
  still being built (241 of 249 entries wrong — `#005f00` came back as black), and on Windows it assumes
  the 8-colour `windows-ansi` terminal. The cache is emptied before the screen exists, and the screen runs
  at 256 colours on Windows, under `COLORTERM=truecolor|24bit`, or with a `*256color` TERM;
  `AYIN_COLORS=8|16|256` overrides. Diff colours are xterm-256 palette entries (22 / 52 bands, white text,
  grey context) that stay green / red / neutral at 256, 16 and 8 colours.
- **Gate cards** (`formatGateCardForChat`). A QA verdict and plan mode's notices use the same gutter and
  footer as a tool result, coloured by outcome. They were plain `system` lines, which gave a three-pass
  review of the user's work the same visual weight as `[Loop detected]` noise. The gate emits a
  structured `QaCard` (kind · title · body · footer) and the widget owns how it looks; headless flattens
  it to text, because blessed markup on stderr is noise.
- **One animation heartbeat** (`ticker.ts`): widgets subscribe for 80ms beats instead of
  owning intervals — every animation is phase-locked, one re-render per beat regardless of how
  many things move, and the clock stops itself when nothing is subscribed (idle = zero CPU).
  Per-animation speed is a tick divisor (`every`) in the widget's spec table.
- **Live LLM phase in the status bar** (`llm-events.ts` + `widgets/status.ts`): the TUI
  subscribes to the backend llm resource's SSE stream (`GET {llmUrl}/resource/llm/events`,
  auto-reconnect with backoff) and reduces its events to one **animated** segment, each phase
  with its own motion (a new phase = one `LLM_PHASE_LOOK` entry):
  `⇆/⇄ swapping <model>` (amber, arrows trading places) → `◔◑◕● preprocessing` (indigo,
  context filling) → `▸▹▹ responding <model>` (green, tokens flowing) → `◇◈◆ postprocessing`
  (violet, reply crystallizing). **Event blips** flash transiently and auto-clear:
  `✓ 1.8s` on request.finish, `✓ <model> ready` on swap.finish, blinking `⚠ context overflow
  risk` on oom.warning. Idle hides the segment; a dead stream blanks it rather than showing a
  stale phase. The ayin-layer postprocess (tool-call parsing in `agent/turn.ts`) reports through
  the same segment as `postprocessing ayin`.
- **Speaker anchors** (`widgets/chat.ts#redraw`): the transcript is parseable by the left
  gutter alone — `▌ bold` = the user (indigo bar, every line of a multi-line prompt),
  `◉ text` = ayin speaking (ayin = "eye"; accent glyph on the first line, markdown body),
  indented `<icon>/│/╰` amber frames = tool cards (a dedicated `tool` message role, not `system`) —
  the header glyph is **the tool's own** (`Tool.icon`: `⌕` grep, `❯` bash, `✎` write_file, `⚑` jira,
  `▤` read_file …), so the left column alone says which tool ran; `▸` is the fallback for a tool that
  declares none,
  `· dim` = system notices (the quietest thing on screen). The input prompt is the matching
  accent `❯`. User lines are tag-escaped like tool output (braces in prompts are literal).
- **Vertical rhythm + indent** (`widgets/chat.ts`: `GUTTER`, `TOOL_INDENT`, `startsToolCard`):
  spacing carries the structure, since everything one line apart read as one wall of text. A user
  prompt gets **two** blank lines (it starts a new exchange), an assistant turn and a system notice
  get one on a speaker change, and **each tool card gets one before its `▸` header**. The header —
  not the message boundary — is the separator because a card is *two* messages (call, then
  result+footer), so splitting on role would cut cards in half. **The boundary test is the header's
  markup, not its glyph** (`startsToolCard` → `TOOL_HEADER`): it was `startsWith('▸')` until per-tool
  icons arrived, and a detector keyed to one character would have silently stopped seeing cards —
  costing that blank line AND putting the token-cost label on the header instead of the result.
  `tool/check-tool-icons.mjs` holds the pairing together. Tool lines are indented
  `TOOL_INDENT` (4 cells, a tab step) vs the `GUTTER` (2) used for wrapped speaker text, so machine
  output reads as subordinate to the conversation instead of competing with it at the same margin.
- **Tool cards** (`widgets/chat.ts`): a call opens with a styled header
  (`formatToolCallForChat` → `▸ bash · cat package.json`), the result renders via
  `formatToolResultForChat` — `write_file` gets the diff card, every other tool a `│`-gutter
  preview block (6 lines for bash/grep, 4 for read_file, 2 default, 200-char line cap) with
  blessed tags **escaped via `{open}`/`{close}`** (raw `{`/`}` in bash/JSON output used to be
  parsed as markup and silently garbled) — and every card **closes with a timing footer**:
  `╰ ✓ 3.0s` (green) or `╰ ✗ 0.2s` (red) when the result is an error/timeout/non-zero exit.
  The bash tool appends `(exit code N)` to failing-with-output commands so both the model and
  the card can tell failure from success. Backgrounded completions get the same card + timing.
- **ThinkingIndicator** (`widgets/thinking.ts`) is a small state machine: each `AgentState`
  (`thinking` · `tool` · `explaining` · `summarizing`) owns its frames, speed and color in
  `STATE_SPECS` — a new animation state is one entry there, no plumbing. The line renders as
  `▍ ⠹ label··  12s` (state-colored gutter, spinner, pulsing label, breathing ellipsis,
  elapsed). Drive it explicitly with `setAgentState(state, label)`; the legacy
  `setAgentStatus(text)` still works and infers the state from the text.
- **Goal display — switchable** (`widgets/chat.ts`, `AYIN_GOAL_VIEW`): `both` (default) · `card` ·
  `watermark` · `line` · `off`. Treatments can be compared without a rebuild.
  - **`card`** — a bordered OBJECTIVE panel above the input. Width follows the longest wrapped row
    (so a short goal gets a short card), wraps to at most 3 rows, and the border arithmetic is
    asserted: body is `"│ " + w + " │"` = `w+4` cells, so the top fill is `w - TITLE.length - 1`.
    Verified aligned at 17/37/73 cells.
    ```
    ╭─ OBJECTIVE ───────────────────────╮
    │ Improve the status LLM window │
    ╰───────────────────────────────────╯
    ```
  - **`watermark`** — a faint `ᵍᵒᵃˡ …` line above **every assistant turn**, so the anchor is visible
    while *reading* the answer, not only while typing. One line, hard-truncated: it must never push
    the answer down the screen.
  - **The terminal tab** always carries it (`ayin · <goal>`, via `screen.title` → OSC), even when the
    view is `off` — with several sessions open the tab bar is the only way to tell them apart without
    switching. A shell that rewrites the title on every prompt will fight it.
- **Session goal** (`goal.ts` + `widgets/chat.ts`): a one-line, auto-determined **direction**
  for the session — the anti-wander anchor. After each user message's turn `refreshGoal()` makes one
  cheap LLM call (the `goal` prompt) that distils the user's intent into a stable one-liner;
  it is a **UI label only** — the agent does NOT see it (changed 2026-11-02). What the agent and every
  gate (plan, QA, skeptic, presenter) get instead is `getTaskSpec()`: the user's prompts **verbatim**
  (`recordRequest()` on every TUI prompt and on headless `-p`; first prompt always kept whole, newest
  follow-ups fill an 8k-char budget, omissions marked), injected as `<task_spec>` in the stable prefix.
  A goal the user types with `/goal <text>` is their own words and joins the spec. Why: the ≤16-word
  paraphrase dropped the user's numbered steps (session 40f33c6c turned "match the dream, format
  Dream N/Location/Characters, append or update" into "format diary entries for RAG"), the agent built
  the wrong tool, and the gates passed it because they judged against the same paraphrase. It is
  shown at the **bottom of the chat — just above the
  thinking indicator and the input** (in the user's eyeline while typing / watching ayin think),
  in **cursive** and dim. blessed has no italic attribute (its attr model has no italic bit; a raw
  `\x1b[3m` is dropped by `attrCode`), so "cursive" is a Unicode Mathematical-Italic transform
  (`chat.ts#toItalic`) — real slant, no terminal italic support needed (caveat: copy-paste
  yields math-italic codepoints). Set/override with `/goal <text>`, clear with `/goal clear`;
  cleared on `/resume`. It is derived AFTER the turn, never in front of it (it used to hold every reply for
  up to 3 s); until the first recap the label is the start of the operator's own message.
- **Git branch in the status bar** (`git.ts` + `widgets/status.ts`): when the cwd is inside a
  git repo, the path shows the current branch — `…/parent (main)`. Read straight from
  `.git/HEAD` (handles a `.git` *file* for submodules/worktrees; detached HEAD → short sha) and
  cached 2s so the per-tick status redraw doesn't hammer the fs.

- **No session lock.** ayin holds nothing. It generates through whatever endpoint it is pointed at and
  takes no authority, no priority band and no model booking — earlier versions had `/lock`, `/unlock`
  and an auto-lock on boot, and all of it is gone.

  It was removed because the cost landed on the operator rather than the machine: a held authority
  refused OTHER work on the same box — a corpus search could not embed its query while an interactive
  session held the grant, and degraded silently to keyword matching, which reads as a bad corpus
  rather than a blocked request. A priority band is only worth having if the thing it starves is
  someone else's; here it was the same person's.

- **Per-model context windows.** Every picker row is labelled with the window that model will
  ACTUALLY get (`27.8B · Q4_K_M · 16.2G · 24k ctx`), because one global `numCtx` is wrong on a 24 GB
  card: KV cost per token is architectural, not a function of size. Measured here — `gemma4:26b`
  (16.8G, 31 layers) fits 64k; `qwen3.6:27b` (16.2G, 64 layers) spills 14 layers to the CPU at 64k
  and fits at 24k. A MoE is not automatically safe either: its weights are all resident (30b-a3b is
  17.3G, the same class as dense), only its FLOPs per token are lower. The backend owns the presets
  (`config.ollama.modelCtx`, `AYIN_CTX_<MODEL>` override) and reports the resolved value per model.
- **Model picker + booking** (`/model` → `model-picker.ts`, catalog in `llm-status.ts`): the
  interactive counterpart to headless `AYIN_ACQUIRE_LLM=1`. Bare `/model` opens the **popup** —
  the same overlay the tool-permission prompt uses (`dialog.ts`) — listing chat models the backend
  has installed, polled live from the llm resource, each row annotated
  (`27.8B · Q4_K_M · 17.3G · shared/coder · ● active`) with the active one pre-selected;
  **Enter initiates the reload**, Esc changes nothing.
  - **Filtered by size** (`filterModelsForPicker`, `modelPickerMinSizeGiB`, default 15, `0` disables):
    the popup is for choosing a real coding model, not a domain-router sidecar or a 3B fallback — a
    picker dominated by utility models nobody would select from a TUI popup isn't a picker, it's
    noise. **The currently active model is NEVER hidden by this filter**, size or no size: a filter
    that could hide what is actually serving you would silently mis-highlight the popup (or highlight
    nothing) while claiming to show your options, and if a threshold this aggressive would leave
    NOTHING at all, it falls back to the unfiltered list rather than present an empty popup. A system
    line reports how many were hidden and how to see them (`modelPickerMinSizeGiB: 0`).
  `/model <name|qwen|gemma>` skips the popup
  (role words resolve to whatever the backend has in that role; anything else is a substring of an
  installed tag, longest match wins).
  Switching to a NON-shared model takes the llm resource as the `ayin` authority and calls the
  guarded `setModel` action with that token, **holding the booking for the whole session**;
  switching to the SHARED model is a **release**, not a set — the backend reverts to gemma when
  the stack empties. Released on `/quit` and SIGINT/SIGTERM (a hard kill lets the grant
  TTL-expire; the keepalive is unref'd). `busy` → another authority holds the GPU, try again.
  A swap costs 30-60s of VRAM churn, so the wait is explicit and bounded (poll `loadedModel`
  until resident, 180s budget) — it narrates progress and gives up with a message rather than
  hanging the TUI. The dialect re-resolves after the swap (`refreshActiveModel`). See "one door
  to every resource" — ayin never touches Ollama and never picks a model by itself.
- **The wait narrator** (`wait-narrator.ts`, wired into `llm/manager.ts` so EVERY call is covered —
  agent rounds, goal derivation, judges, summaries). The thinking line used to say a cheerful
  `Thinking··` for two minutes with no hint why. Now it reports the shared GPU's actual state,
  refreshed every 2s, with the elapsed clock intact (the state deliberately stays `thinking`,
  because the indicator restarts its clock on a state *change* and the number you want is how long
  you have really been waiting):
  ```
  ▍ ⠹ thinking · ⇆ loading qwen3.6:27b (gemma4:26b still resident)        1m04s
  ▍ ⠹ thinking · ⏳ GPU: chatOnce 47s · 5 waiting — ayin queues last       2m11s
  ▍ ⠹ thinking · ▸ GPU: chatOnce 12s                                        38s
  ```
  Facts only, never attribution — it reports what holds the card, not a guess about whose job it
  is, because from here that is unknowable and a confident wrong answer is worse than a plain one.
  The "ayin queues last (low priority)" clause appears only after 20s, when you've earned the
  explanation. Two cached read ops per 2s; skipped entirely in headless.
- **Swap announcement + honest model segment.** Launching ayin through the machine launcher *books
  the coder model*, so a ~17GB-out/~16GB-in swap is usually already in flight before the TUI paints
  — and the bar naming only the TARGET reads as "all good, qwen" while gemma is still the thing
  answering. The segment now says `⇆ gemma4:26b→qwen3.6:27b loading` during a swap, and the
  transition is announced once in the transcript when it starts and once when the model lands.
- **GPU queue in the status bar** — `⏳ chatOnce 6s +2` (amber past 1 waiter, red past 2): what
  holds the backend's shared LLM slot, for how long, and how many calls are behind it. This exists
  because a slow turn and a *queued* turn used to look identical. On that box **one slot serializes
  every model call** — chat, habits, embeddings, model swaps, Chatterbox TTS — ordered by priority
  then FIFO, and ayin's own calls are **LOW** priority (the backend's `/api/generate` is
  `withOllamaPriority("low")`), so a normal-priority habit call that arrives *later* still runs
  first. Measured on the live box: an ayin-class `chatOnce` that had waited 33s sat at **position
  120 of 120**, behind 119 normal-priority `embed` calls. A one-word answer took 4m27s with no model
  swap involved. Knowing this is the difference between "ayin is broken" and "ayin is last in line".
- **Model + GPU in the status bar** (`llm-status.ts` + `widgets/status.ts`): two always-on
  segments — `⬢ qwen3.6:27b` (accent = booked by us · `⬡` muted = the shared model · `⇆` amber =
  mid-swap) and `gpu 43% 19.2/24G 61°C` (colored by VRAM pressure: >75% amber, >90% red). Fed by
  a 5s poll of the llm resource's **read ops** (`{op:'models'}`, `{op:'gpu'}` — open, no authority
  needed), which is the only door to a loopback-only Ollama and to a GPU that may not even be on
  this machine. The poll is self-healing (any failure clears the segments and the next tick
  retries — never a stale value, never a thrown error into the TUI), never stacks overlapping
  requests, and its interval is unref'd. A backend that predates the `models` op degrades to the
  two role models via `{op:'status'}`. Under 100 columns the model tag and the GPU temperature
  are dropped so the bar still fits. **Tech debt** — see the local tech-debt notes.

## Update indicator (`updater.ts`)

The status bar carries `↑ vX available — ayin update` whenever the registry's `latest` is newer
than the running build: checked at boot and every 10 minutes. The registry is
`AYIN_UPDATE_REGISTRY`, else npm's own
configured registry **only when that is a private one** — a checkout pointed at public npmjs gets
no passive check, since `ayin` is a plausible public name and that would both phone home uninvited
and risk advertising a stranger's package as your update. `AYIN_UPDATE_CHECK=0` disables it.

#### `--update` — refresh the chunks whose code moved, not the whole corpus

A corpus is a set of claims about a tree, and the tree moves. The staleness was always exact —
`assessChunk` hashes every citation's current bytes against the blob sha recorded when the answer was
written, no model and no network, and it beats asking git because `git show HEAD:file` describes the
commit while the file in front of you may differ from both. What did not exist was the other half: a
stale chunk could only be labelled and still retrieved, or the whole corpus rebuilt overnight for the
handful of files that actually changed.

**The unit of refresh is the question.** "How does the bundle loader handle a 404" is still the right
question about a file that changed this morning; only the answer aged. Re-answering costs one model
call and keeps the questionId, the domains and the category — discovery and question generation, the
expensive stages, are untouched. It reuses `--fix`'s dance exactly: delete the chunk, flip its
question to `pending`, `answerQuestions({questionIds:[id]})`. Delete FIRST, because `answer.ts` skips
a question whose chunk already exists, so a re-queue alone is a no-op that looks like success.

**A missing file has usually MOVED.** This is the finding that shaped the feature. The first
`--update --dry-run` ever run, against a real 943-chunk corpus, reported **377 chunks missing and
offered to retire every one** — and they were a single refactor commit, *"Fold Games/Shared/Codebase
into Scripts/GameShared"*, which git records as `R100`: a hundred-percent identical rename. So
`renames.ts` asks git before anything is judged dead, caching the rename map per COMMIT — one
refactor moves hundreds of files, and 377 `git show` calls over the same commit is not a cache miss,
it is a design error. Following the rename repairs the chunk's paths, and because an R100 move leaves
the bytes identical the chunk re-assesses as FRESH: repaired for zero model calls. On that corpus,
254 moved and 123 were genuinely deleted.

**`gone` is not `changed`.** The same dry run named two files in its retire list that were sitting on
disk. `Staleness.changed` holds every citation that differs, which includes the absent ones AND the
merely-edited ones, and the two need opposite treatment. `Staleness.gone` is now the subset that
could not be READ, and the re-path guard keys on it — so a chunk citing one moved file and one edited
file is re-pathed for the first and re-answered for the second, where before it was reported deleted.

| state | what `--update` does | why |
|---|---|---|
| `stale` | re-answer the question | the answer aged, the question did not |
| moved (was `missing`) | repair the paths, then re-assess | git resolved the rename; an identical move needs no model call |
| still `missing` after that | retire via `qa: reject` | nothing to re-answer; reversible, and search/injection already skip rejects |
| `divergent` | leave it, count it | its files differ here, and it is from another line of history |
| uncommitted | skip, and name the files | a chunk written against a dirty tree describes a moment |

`--dry-run` composes with it and spends nothing, `--max-questions` caps a run, and an unconditional
snapshot is taken before anything is written, like `--fix`.


### `ayin update` on a linked checkout: the two ways it used to hurt

The registry path is not what runs on a machine whose `ayin` resolves to a git checkout, so
`updateFromCheckout()` pulls that tree, installs, builds and re-points the global bin. Two of its
steps were unbounded or out of order, and both were measured on this repo:

**The fetch has a ceiling and names its remote.** `git fetch --quiet` against an unreachable host does
not fail — it sits in the TCP connect for minutes, printing nothing, and the operator's only move is
Ctrl+C. It is now bounded at 45s, the line says which URL is being waited on, and a timeout is
reported as *the network or the host, not this checkout*, with the `ssh -T` command that settles it.
An update that looked broken for two days was a network outage wearing a silent command's clothes.

**Divergence is refused BEFORE anything is touched.** `--force` stashes the working tree and then
pulls. On a diverged branch `pull --ff-only` cannot succeed however clean the tree is, so the old
sequence was: move the operator's uncommitted work into a stash, fail, exit — maximum damage at the
first possible step, for an update that was never going to land. `updateFromCheckout` now counts both
directions and, when both are non-zero, refuses with the merge command and leaves the tree untouched.
It does not merge on its own: a merge can conflict, and a build from a half-merged tree matches no
commit. A checkout that is only AHEAD says so and stops rather than reporting "0 commits behind".

**A successful `ayin update` restarts a running `watch` daemon.** `ayin watch` is a long-lived
background process nobody sits and watches — left alone after an update it would keep reviewing
commits on the OLD build until someone happened to notice. So once `npm install -g` succeeds,
`updater.ts` checks for a live daemon pidfile (`watchDaemonPid()`, exported from `watch.ts`) and,
if one is running: SIGTERM (the daemon's own handler cleans up its pidfile and releases any held
LLM authority — graceful; its queue survives the interruption regardless, per the poll-only +
persistent-queue design), waits up to 10s for it to actually exit, then relaunches bare `ayin
watch` from PATH — which now resolves to the build just installed, and picks its repo set back up
from `repos.json` (the same boot/resume path described above). Best-effort: no daemon running is a
no-op, and a missing `ayin` on PATH prints a fallback note instead of failing the update.

## Popup overlay (`dialog.ts`)

One popup implementation, shared by the tool-permission prompt and the model picker, so both look
and behave identically: a question, an optional dim subtitle, selectable rows with an optional
right-hand note, and a footer legend. ↑/↓ (or k/j) move, Enter picks, Esc cancels (`-1`), a row's
hotkey picks it directly. The **input bar is blurred while the popup is up** and refocused on
close, so keystrokes can't leak into the prompt buffer. Lists longer than 12 rows **scroll a
window** rather than growing off-screen (a 40-model catalog must not outgrow the terminal), and
colors come from `theme.ts` like every other widget.

## Permissions (`permissions.ts`)

Decided by what a call DOES, not by the tool's name. First match wins:

1. `git push` / `pull` / `checkout`: asked every time, refused when nobody can be asked.
2. Read-only mode: reads run, the rest is refused.
3. Headless, or prompts skipped: runs.
4. A read runs: the read tools; a shell line made only of commands on a fixed list, with options that cannot write,
   run a program or hang (`shell-readonly.ts`); a plain `curl` GET to loopback. A redirect, method, body, header or
   output file asks, and so does the model server's port. Quotes are read as the shell reads them; anything the reader does not model
   (substitution, variables, comments, braces, heredocs, a redirect into a file) asks.
5. A command with no way back is asked every time, "Allow all bash" included (`irreversibleShellOp`): deleting, `kill`,
   `sudo`, `git reset --hard`, publishing, `bash -c`, `xargs`. It is a net, not a sandbox: a script can do anything.
6. Approved earlier in this session: runs. Approvals are not kept over a restart.
7. An edit git can undo runs (`edit-scope.ts`): inside the start folder, not ignored, no dot-file or dot-folder, no link out
   of it, and the file is new, committed as it stands, or exactly as this session left it. Uncommitted work of
   anybody else asks. `prefab_edit` is such an edit; `prefab_structure`, which deletes and moves objects, asks. A dry
   run of either writes nothing and runs.
8. Anything else asks: once / something wider / deny.

The wider yes covers an effect. For an edit it is one folder, for all edit tools. For a shell command it is a
prefix that says what runs: `node test.mjs`, never `node`, `python3 -c` or `curl -s`. Before, "Allow all
write_file" meant any path on the disk, "Allow all bash" included `rm -rf`, and one long session asked 137 times in
219 calls. Unasked calls are logged as `permission_auto` with the rule that let them through.

**A "no" is answered by the agent, in the conversation.** The refused call stays in the window with
`declined.txt` as its result, and one more round lets the model reply; that reply ends the turn
(`turn.declined`), is recorded like any other (`recordReply`, or `/resume` would bring back the operator's side
only), and a call beside it is not run. A reply that is a call and no words is answered with
`Stopped. Next it would have run: …`: the operator said no and used to get silence. It used to be a separate context-free model call filling
in a three-point form, and the refused call was in no history. **Headless mode auto-approves** so unattended runs
can finish — see the warning in `SETUP.md`.

A bash prefix approval approves *commands*, not strings that start with it (`shellPrefixApproves`): the
command is split on `&&` `||` `;` `|` and newlines, a bare `cd <dir>` part is skipped, and every other
part must start with an approved prefix at a word boundary — except a text filter after a `|`
(`sort`, `head`, `grep`, `wc`, … without `-o`), so "allow all du" covers `du … | sort -hr | head`; `$(…)`, backticks and a redirect into a file
never match. The offered prefixes are built from the first part that is not a `cd`. Before this,
"starting with arduino-cli" also approved `arduino-cli version && rm -rf ~`, and the only prefixes offered
for `cd <project> && arduino-cli compile …` were `cd <project>` and `cd` — either one approves anything.
`check:bang` holds the cases.

## Tracing (`trace.ts`) — one tree per session, on disk; OpenTelemetry out when asked

**The API.** A trace is a node with a start and a release:

    const t = trace('round', { round });   // opens under the CURRENT trace, else the session root
    t.count('nudge.deferral');             // counters; t.resource('promptTokens', n) for quantities
    t.release({ bytes: 1234 });            // closes it; `ms` is injected into the resources

`inSpan(kind, name, fn)` is the callback form: current for everything `fn` awaits, released when it
settles. `t.run(fn)` makes a node current for `fn`; `t.enter()` makes it current for the rest of the
calling async function (after its first `await`), for a region with many exits — the round loop uses it
because its body leaves by labeled `break`/`continue`/`return`. `release` is idempotent and hands
currency back to the parent. Tree: `session` → `agent-turn` → `round` → generation / tool → (a tool's
own model calls).

**Collection only.** `trace.ts` records data and renders nothing; presentation is a reader's job. The
options a node takes are data for that reader: `trace(name, { attrs, kind, emoji, color, evals })`.
An eval is `{ key, value, condition: ECondition.Less | Equal | More, label? }`, judged at release
against the node's resources, then counts, then numeric attrs. It describes the BAD case — flagged when
the condition holds — and its verdict (`actual`, `flagged`) is written with it; a key never measured is
`actual: null`, never a pass. Defaults per name or kind (`setDefaultEvals` replaces them): a turn over 30
rounds or with any nudge, refusal, loop-detector ending or logged error; a round with a no-call reply, a
nudge, a refusal, a skipped duplicate or a re-asked reply; a model call over 120 s, over 100k prompt
tokens, over 90% of the window, or empty; an embedding over 3 s; an explicit search that found nothing;
a tool over 60 s — plus each tool's own (`toolCallTrace().addEval`).
Counts feeding them: a parent counts its children (`round`, `generation`, `tool`), and log lines feed
`warn` / `error` and the guard categories below. Every node ends with a `status`: `ok`, `error`,
`canceled` (AbortError, or an immediate cancel), `interrupted` (the operator interrupted the turn),
`exited` (closed by a graceful exit while open — headless leaves through `process.exit`), and, decided
at export for a node with no close record, `running` (writer alive) or `killed` (writer gone). The exit
path finishes the write already in flight, appending only the bytes that did not land.

**What each node carries.**
- *Round* (`agent/turn.ts`, `agent/prompt.ts`): `estTokens`, `prefixEst`, `historyEst`, `volatileEst`,
  `schemaEst`, `windowMsgs`, `masked`, `usedPct`; after the reply `toolCalls`, `replyChars` and attr
  `reply` (the tools called, or `prose`).
- *Model call* (`llm/manager.ts`, kind `generation`): `promptTokens`, `completionTokens`, `ctxUsedPct`,
  `messages`, `promptChars`, `schemaChars`, `ctxTokens`, `replyChars`, attrs model / provider / purpose /
  tool mode / `ayin.forced_tool_call`. The `embeddings` option (`LlmChatOptions.embeddings`, fed from
  `indulge/inject.ts#pendingCorpusStats` on the main loop) adds what retrieval put into the prompt:
  `ragChunks`, `ragChars`, `embedCalls`, `embedMs`, `retrieveMs`, attr `ayin.embed_model` — zeros
  included.
- *Retrieval* (`indulge/inject.ts`, kind `retrieval`): `rag.prompt` (the operator's prompt), `rag.search`
  (`corpus_search`, explore), `rag.fileNotes` (read_file), `rag.searchNotes` (grep, whose paths may be absolute) — `chunks`, `chars`,
  attr `mode`. Each also adds `rag.calls` / `rag.chunks` / `rag.chars` to the node that was current, so a
  tool call says how much RAG it carried without code in the tool.
- *Embedding* (`indulge/embed.ts`, kind `embedding`): `embed.query` / `embed.batch` — `texts`, `chars`,
  `dims`, `cacheHit`, attrs model / provider; `embedStats()` is the cumulative tally callers diff.
- *Tool call*: opened by the dispatcher around `execute` (params in, output out, `outputChars`). Inside,
  a tool records its own outcome through the runtime delegate — `toolCallTrace()` for the call's
  resources and evals, `toolTrace(name)` for a phase (`BaseTool.trace()` / `traceCall()` in a class
  tool). Unset, the delegate is a no-op: a missing observer must not fail a tool.

**Guards are counted** (`agent/guards.ts`). One table maps every guard's existing log event to a
category — `nudge`, `refused`, `rewrite`, `retry`, `noCall`, `duplicate`, `cache`, `verify`, `critic`,
`lost`, `fallback`, `qa` — registered with `trace.ts` as its log classifier. When one is logged, the
current node and every open ancestor count `guard`, the category, and `guard.<event>`; the default evals
read the categories. A guard with no row still shows as a log line; it is just not counted.

**Log lines land in the tree.** `log()` stamps each entry with the current trace id at the moment it is
called (`log.ts#setLogStamp`; the fan-out runs later, off the caller's context), and the trace file
files the entry under that node. So a round carries the nudges, refusals and retries emitted during it.

**Local file — on by default** (`AYIN_TRACE_LOCAL=off` disables; nothing leaves the machine):
`~/.ayin-cli/traces/<log-file-stem>.jsonl`, append-only, records `open` / `close` / `attr` / `log` /
`mark`, the first carrying the format version (`TRACE_FORMAT`; adding a field is not a bump). Buffered
and flushed every 250 ms, drained synchronously on exit, so a hard kill loses at most that; a node never
closed exports as `"open": true` — where the run died. Inputs/outputs are capped at
`AYIN_TRACE_LOCAL_MAX_CHARS` (16 000), log fields at 2 000 chars. Kept: newest 300 files, 30 days.
`exportTrace()` / `ayin trace` folds the file into one nested document — every node with `at` (ms from
session start), `ms`, `resources`, `counts`, `attrs`, input/output and its `events` (`at` from the node's
start) — plus a `summary`: turns, model calls, tool calls by name, nudges (`*_nudge(d)`, `*reask*`),
refusals (`*_refused`, `*_blocked`), `agent_lost*`, warnings, errors, tokens, open nodes. This document is
the contract a viewer reads; the JSONL is its durable form. `trace-html.ts` is the first such viewer
(`ayin trace --html`): one offline page with the document embedded — summary, flagged evals that jump
to their node, the tree on a timeline, and per-node resources, counts, evals, input/output and log lines.
It reads only the exported document, so it can be replaced without touching collection.

**`/trace` in the TUI** renders the LIVE session and opens it (`open-external.ts`). It first awaits
`settleLocalTrace()`, which flushes and waits until no append is in flight, so the page holds every
record written so far; open nodes show as `running`. `drainLocalSync` is not used here: it is for exit,
and run beside an in-flight append it would write that batch twice. `/trace <n>` renders the n-th newest
session instead. The page is rewritten beside the trace each time, so it is never a stale export.

**Remote export.** Off unless `AYIN_TRACE=on`, or the launch flag `-t` / `--trace` (`index.ts` sets `AYIN_TRACE=on` in the
environment, so child processes inherit it, and exits 2 when no target is configured: an explicit ask
that would send nothing must not look like one that is slow to arrive). Keys alone are not consent: a trace carries whole prompts, file contents and
command output to a third party, and `LANGFUSE_*` / `OTEL_*` are often set machine-wide for something
else. Target, first match: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT` (+
`OTEL_EXPORTER_OTLP_HEADERS`) — any OTLP/HTTP receiver: Phoenix, LangSmith, Braintrust, a collector — else
`LANGFUSE_PUBLIC_KEY` + `LANGFUSE_SECRET_KEY` (+ `LANGFUSE_BASE_URL`, default `https://cloud.langfuse.com`, the EU region), sent to
`<base>/api/public/otel/v1/traces` with Basic auth.

**Shape.** One OTLP trace per turn (the session root is local-only; resources and counters go out as
`ayin.resource.*` / `ayin.count.*`):

    agent-turn            (agent)       input = the prompt, output = finish(summary), session.id,
                                        tags = every model id that answered, metadata model/provider
    ├─ <purpose>          (generation)  gen_ai.request.model, gen_ai.usage.*, messages in, reply out
    ├─ <tool name>        (tool)        params in, tool output out, ERROR status on throw
    │  └─ <purpose>       (generation)  a model call a tool made (subagent, explore) nests under it
    └─ …

Three call sites, each the existing funnel: `agent.ts#runAgent` (root), `llm/manager.ts#llmChat` (every
generation — the same reason it holds the only `provider.generate`), and the `startRun` exec in
`agent/dispatch.ts` (the span opens INSIDE the run so the tool's own model calls inherit it through
`AsyncLocalStorage`). Attribute names are mapped per receiver at export: Langfuse reads
`langfuse.observation.*` / `langfuse.trace.*`, everything else gets OpenInference `input.value` /
`output.value` / `openinference.span.kind`; `gen_ai.*` goes to both. The model tags — what makes "same
task, different models" a filter rather than a search — are `langfuse.trace.tags` (+
`langfuse.trace.metadata.model` / `.provider`) for Langfuse and `tag.tags` for OpenInference, set from
`llmChat` through `span.root().tag(model)`. No SDK: OTLP/HTTP takes JSON.

**Durability.** Ended spans buffer in memory and are flushed every 5s, at 50 spans or ~2 MB, and at the
end of every turn (awaited, capped at 3s). A flush writes the batch to `~/.ayin-cli/traces/spool/`
(temp + rename) BEFORE sending and deletes it only on a 2xx; a 408/429/5xx or unreachable backend keeps
it, and the next flush or the next boot re-sends it. Other 4xx drop the batch (it would fail identically
forever). The spool is capped at 500 files / 7 days. Lost on a hard kill: spans ended in the last <5s
and spans still open. Strings are capped at `AYIN_TRACE_MAX_CHARS` (100 000) per input/output.

**Never in the way.** Export errors are logged (`trace_send_failed`, `trace_batch_rejected`, …) and
swallowed; the only wait on the turn path is the capped turn-end flush. Not yet: subagents launched as
separate processes start their own trace rather than nesting (no `traceparent` propagation).

## Supporting modules

- **`summary.ts`** — a rolling session summary, updated each exchange via the LLM and injected
  into every call as compact context.
- **`prompts.ts`** — registers ayin's own prompt namespace and exposes `getPrompt(id, vars)`. Holds
  `config` (windowSize, maxToolRounds, …) in `~/.ayin-cli/prompts.json`, read on every access so live
  edits apply immediately. Prompt TEXT is in `.txt` files, not here — see the Prompts section. The
  tool-call format is supplied by the active dialect, not hardcoded.
- **`prompts-service.ts`** — the SOURCE→LOCAL materializer and `PromptBundle` provider.
- **`prompt-server.ts`** — optional local web UI for editing those prompts.
- **`artifacts.ts`** — every tool output is saved under `~/.ayin-cli/artifacts/` and browsable
  in the TUI (`Ctrl+O`); chat shows a 2-line preview.
- **`history.ts`** — persistent prompt history.
- **`/transcribe` — the FULL, unclipped record** (`transcript.ts`, 1.0.213). A *second* record with the
  opposite trade-off to the session log below: **nothing is ever clipped.** Prompts, every model
  response **verbatim and pre-parse** (the raw text, before tool-call markup is stripped), every tool
  call with its **full parameters and full result**, the final answer. Off by default; on for a session
  with `/transcribe` (`/transcribe off` stops it), or for an unattended run with **`AYIN_TRANSCRIBE=1`**
  / `--transcribe` — which is the mode it was built for, since an enqueued task has nobody watching and
  the only way to answer "why did it do that" afterwards is a complete record written while it ran.

  Why it exists: the operating record clips every field to 4000 chars, and the part it throws away is
  usually the 12 KB of tool output the model actually reasoned from. Measured on the first real run —
  a `read_file` result stored at **9166 chars** that the operating record would have cut at 4000.

  **Two files, on purpose.** `~/.ayin-cli/transcripts/<id>.transcript.jsonl` is append-only, flushed per
  event — the durable spine, so a `kill -9` costs at most the event being written.
  `<id>.transcript.json` is the formatted (2-space) document a human or another agent reads, rebuilt
  from that spine on a 1.5 s debounce (re-stringifying a multi-megabyte transcript on every tool result
  would make debugging the thing that needs debugging), and always flushed on an answer and on exit.
  The exit flush is a `process.once('exit')` hook, not a `finally` — both headless paths call
  `process.exit()`, which skips `finally`, so the last debounce window would have been lost on exactly
  the unattended runs this serves. `rebuildFromSpine(id)` reconstructs the JSON if a crash lands between
  debounces. **These files are expected to be large. That is the point.**
- **`/wipe` — delete saved state, deliberately** (`wipe.ts`, 1.0.214). Nothing under `~/.ayin-cli` has
  ever pruned itself, so it only grows — measured on one machine: **3418 artifacts / 36 MB**, **824 log
  files / 32 MB**, 99 sessions. Most of it predates the current build, and stale debugging data is worse
  than none because you trust it.

  `/wipe` opens a scope menu showing what each currently costs, then a second dialog stating the exact
  file count and byte total, defaulting to **Cancel**. `/wipe all` · `/wipe artifacts` · `/wipe logs` ·
  `/wipe transcripts` skip only the menu. Scopes: this directory's sessions (default), every
  directory's sessions, artifacts, logs, transcripts.

  Four safety rules, enforced in `wipe.ts` rather than trusted to the caller: **plan-then-execute**
  (`planWipe()` only reads — the operator approves a number, not a verb); **never the live files** (the
  session being recorded, the transcript being written, and this process's own log are excluded from
  every scope, because deleting a file mid-append turns "clear old data" into "corrupt today's run");
  **pattern-matched, never recursive** (no `rm -rf` anywhere in the file — a stray `.dat` someone parked
  in `artifacts/` is left alone); and **transcripts are never in the default** — they are opt-in to
  create and the one record with no clipped copy elsewhere, so they go only when named. `executeWipe`
  measures freed bytes **per file as it deletes**, not from the plan, so a partial failure cannot report
  space it did not free.
- **The alert row — the bottom line of the screen** (`ui/widgets/alert.ts`, 1.0.213). Warnings and
  errors, and nothing else, in red, at the very bottom of the stack (below the status bar). Everything
  used to land in the chat log as a grey `system` message, so a real error scrolled away behind the next
  tool result at the moment you needed it; this row does not scroll. Two layers: a **sticky** notice (a
  standing condition — "this session is being transcribed") and a **transient** alert (an LLM error, a
  blocked tool) that takes the row for a ttl and then falls back to the sticky one. Height 0 when there
  is nothing to say, because a permanently lit red bar teaches you to ignore red bars. Same GLYPH RULE
  as the status bar — `▲`/`■` are BMP, non-emoji-presentation, width 1; `npm run check:glyphs` enforces it.
- **Tool icons obey the same rule, and are gated twice.** `Tool.icon` is one BMP symbol with
  Emoji_Presentation=false — never an emoji. ayin wraps by CHARACTER COUNT (`wrapPlain`, `wrapPre`),
  so a two-cell glyph makes every line carrying it wrap a cell early and smartCSR re-emits the shifted
  rows: measured, `🔧 guarded · …` reports 51 characters and paints 52 cells. `check-glyphs.mjs` now
  scans `src/tools/defs/` for the icon value and fails the build on one. That gate cannot see a tool
  loaded from `AYIN_TOOL_DIRS`, so `formatToolCallForChat` re-checks at paint time and falls back to
  `▸` — a plain triangle is a cosmetic loss, a shifted transcript is not.
- **Sessions + `/resume`** (`session-store.ts` reads, `session-record.ts` writes). Every run appends
  one JSON line per prompt / tool call / answer to `~/.ayin-cli/sessions/<id>.jsonl`, each line
  carrying its `cwd`; `syncSession()` (called each turn by the agent) keeps a
  `<id>.checkpoint.json` sidecar with the rolling summary. `/resume` rebuilds context from both:
  summary from the sidecar, the last 20 turns replayed from the record.
  - **The model gets its whole window back, tool calls and results included.** When an interactive turn ends,
    `agent/journal.ts` writes the window to `<id>.window.json` (temp + rename; the 40 newest are kept) and
    `/resume` restores it. Replaying the record alone brought back 7k tokens of an 82k conversation: the session
    looked for the same browser seven times and tried a command it had been refused. The record is the
    fallback for a session without the file, and an interrupted turn's journal wins over both. What does not
    fit a smaller model is trimmed when the prompt is built, like any other history.
  - **Both exits record the answer.** A turn ends by a reply OR by `finish()`, and only the reply
    path called `recordAnswer` — so a finish-ended turn left prompts and tool calls and no answer,
    and the resume replayed the user asking twice and nothing the agent did (session ecd6b744: 2
    prompts, 55 tool calls, 0 answers). The finish summary plus its changed-files line is now
    recorded as the answer. `check:rules` asserts it.
  - **What a restore actually restores** (all three, since two were missing): the **agent's
    `conversationWindow`** via `restoreConversation()` — the ONLY history `buildMessages` reads, and
    previously module-private with no way in, so a resumed session gave the model *nothing*; the
    **chat transcript**, repainted between `── resumed <id> · N turns replayed below ──` and
    `── end of restored history ──`, because otherwise the screen still showed the session you left;
    and the summary store. Related finding: `buildMessages` read `getSummary()` into a variable it
    never used, so the rolling summary had never reached the model at all (and `updateSummary` is
    disabled — "was hallucinating"). It is now injected when non-empty, which is what makes a
    restored summary worth anything.
  - **A PICKER, not a printed list.** `/resume` opens the shared `dialog.ts` overlay — ↑/↓, Enter
    restores, Esc changes nothing. Each row is two lines: the **goal** as the label (falling back to
    the first prompt) and the detail you actually weigh underneath —
    `12m ago · 8 turns · 19 tools · read_file×12 bash×4 · 2 files written · 3 artifacts · ~1.3k ctx · 40m long · a1b2c3d4`.
    A row labelled by goal is marked `(goal)` when its first prompt differed.
  - **The goal is checkpointed** (`syncSession(..., goal)`): the append-only record logs prompts,
    tools and answers and has no place for session state, so without this the picker could only show
    a session's first prompt — often a throwaway ("Hey! What model are you?") rather than what the
    session became.
  - **Two-phase listing.** A cheap bounded scan of every record decides what matches and how to sort;
    the per-event stats (`SessionRich`) run **only for the rows about to be shown** (`limit`), so a
    store with several multi-megabyte sessions doesn't pay for detail nobody sees. `rich: false`
    skips it entirely.
  - **Scoped to the directory.** `/resume` lists the sessions recorded in the cwd; `/resume all`
    widens it and shows each session's directory. Restoring one from elsewhere says so.
  - **`/resume <n>`** takes the list number, `/resume <id-prefix>` an id; an **ambiguous prefix is
    refused** rather than resolved to the wrong session.
  - **Not version-scoped.** It used to be (`sessions/cli/<VERSION>`), which made every release hide
    all prior sessions — the UI literally said "No sessions found for this version".
  - **Bounded reads:** listing is one chunked pass per record (newline count + first/last complete
    line), so a multi-megabyte session costs the same memory as a small one. A torn final line (power
    cut mid-append) is counted and skipped, never fatal.
  - History note: this module was a **stub** — `listSessions()` returned `[]`, `loadSessionCheckpoint()`
    returned `null`, `syncSession()` was empty — so `/resume` could never restore anything while the
    records piled up on disk. Verified after the rewrite: 15 assertions incl. per-dir scoping across
    three directories, an ambiguous-prefix refusal, a torn tail, an empty file, and a 14.9 MB /
    60,002-event record listed in 30 ms.
- **`updater.ts` — self-update (`ayin update`)**. Registry resolution is explicit and never
  guessed: `--registry <url>` → `AYIN_UPDATE_REGISTRY` → npm's own configured registry. It compares
  the running version against the registry's `latest` (or `--tag`), then shells out to
  `npm install -g` — deliberately not clever, so an interrupted download leaves the working binary
  untouched (`--check` reports only, `--force` reinstalls the same version). It refuses early with
  a `sudo ayin update` hint when the global prefix isn't writable (often `/usr`), and
  warns when the running ayin is a **source checkout**, where a global install changes nothing and
  the real update is `git pull && npm run build`. `ayin version` prints the running version.
  Subcommands that print to stdout (`update`, `version`, `watch`) are listed in
  `ui/headless.ts#NO_TUI_COMMANDS` so blessed never grabs the terminal out from under them.
- **`tokens.ts`** — context-meter estimate: tries `${llmBaseUrl}/api/estimate`, falls back to
  a chars/4 heuristic.
- **`session-store.ts`** — the READ side of the session store plus the checkpoint sidecar, scoped to
  the working directory. (It was once a stub that answered "no sessions" unconditionally, which is why
  `/resume` used to find nothing; it is a real store now — see the module header.)
- **`ui.ts` / `markdown.ts` / `dialog.ts` / `log.ts`** — blessed TUI, markdown→tags, overlays,
  file logger.

## File structure

```
src/
├── index.ts            entry; interactive vs headless (-p) vs `watch`; overlays; input handling
├── watch.ts            repo watcher daemon: post-commit/post-merge → reviews/<hash>/{CodeReview,
│                       AssetDiff,MergeReport}.md; 10-min working-tree pass → review only (never
│                       stages, NO commit): .git/COMMIT_EDITMSG + AYIN-REPORT-SMELLS; upserts a
│                       CLAUDE.md + GEMINI.md report pointer only — no .gitignore, no cruft list;
│                       chains onto foreign hooks; 5-min hook self-heal
├── resource-client.ts  backend resource door (POST /resource/<name>) + shared llm-authority dance
├── agent.ts            the agent loop's entry: runAgent (timing, trace root) + the public surface
├── agent/              the loop itself (see "Agent loop" for which step lives where)
│   ├── state.ts        shared mutable state `st`, the conversation window, the input queue
│   ├── turn-state.ts   per-turn flags/counters (TurnState), Flow, the loop's policy constants
│   ├── turn.ts         runAgentTurn: setup, the round loop, the restart
│   ├── reply.ts        a reply with no tool call: answer or mid-work? (the nudges)
│   ├── finalize.ts     an accepted answer: print/Presenter, QA, skeptic, artifacts, handoff
│   ├── admit.ts        before a call runs: dedupe, rewrite, unknown/withheld, guard, cache, permission
│   ├── dispatch.ts     run one call through runs.ts, record it, shape its result
│   ├── finish.ts       finish(): the account, the skeptic hold, the rules review, the diff at the door
│   ├── rules-review.ts the end-of-turn review against .ayin/ayin.md, asked at both doors
│   ├── endings.ts      after the loop: lost/unverified reports, max rounds, handoff note
│   ├── prompt.ts       one round's prompt (stable system message + window + volatile block)
│   ├── window.ts       clip, dedupe, compress, trim the window to the live context
│   ├── ledger.ts       the call ledger rendered into every round
│   ├── facts.ts        explore results, direct evidence, rejected directions
│   ├── critic.ts       the write critic and circle detection
│   ├── tree.ts         what THIS RUN changed in the working tree; the handover diff
│   ├── task.ts         CTA, project kind, round cap, research grounding, session sync
│   └── control.ts      interrupts, queued operator messages, the live-run ticker
├── llm/
│   ├── manager.ts      active-model resolution + dialect selection; all LLM calls route here
│   ├── types.ts        ModelDialect interface
│   └── dialects/       xml.ts (shared base) · gemma.ts · qwen.ts · glimmer.ts (ATEM) · native.ts
├── connection.ts       transport: the configured endpoint + OpenAI fallback; AYIN_MODEL_URL resolver
├── parser.ts           lenient tool-call parser (multi-format)
├── shell.ts            cross-platform shell: /bin/bash (POSIX) · Git Bash/cmd (Windows) + killTree
├── tools.ts            tool registry (a static array — every tool ships inside this repo)
│                       + the system prompt assembler
├── tools/              explore.ts · status.ts · signals.ts · web-search.ts (DDG keyless; SearXNG if configured) ·
│                       diagram.ts (validated PlantUML) · send-push.ts
├── tool-guard.ts       per-turn deny/poll policy + repeat NOTES (a repeat is never refused; the
│                       ledger carries the earlier answer instead)
├── deferral.ts         "the fix is to locate X" is not an answer — one nudge, no LLM
├── edit-truth.ts       per-turn edit ledger: a REPORTED change with nothing written, and repeated
│                       misses on one file. Unconditional (QA is opt-in and declines here)
├── activity.ts         the current named phase (PLAN / QA n/m) → thinking line + status-bar chip;
│                       read by wait-narrator so a gate is never repainted as plain "thinking"
├── executors/          plan / QA / present, specialised PER PROJECT TYPE:
│   ├── types.ts        the three contracts + ProjectType + Deliverable + ProbeFact
│   ├── detect.ts       which project this is — tree first, request only when the tree is silent;
│   │                   RECOMPUTED on every call (the working directory changes mid-session)
│   ├── registry.ts     reads every config.json, selects by project type + priority; throws on
│   │                   any config↔import mismatch — a declared handler that never runs looks
│   │                   exactly like support
│   ├── deliverables.ts glob-ish pattern → "is this file actually on disk"
│   ├── plan/{base,greenfield,node,flutter,unity}/  index.ts + config.json — greenfield is an
│   │                   EMPTY directory: the python / typescript / unity / flutter layout, and git
│   │                   init; node and flutter own their type and add its toolchain (npm install,
│   │                   and `flutter create` + pub get + build_runner)
│   ├── qa/{base,unity,node,flutter}/  index.ts + config.json — the last three are
│   │                   factsOnly: a compiler / an analyzer and the project's own suite, no judge
│   └── present/base/   index.ts + config.json
├── plan/               plan mode for big cross-feature prompts:
│   ├── survey.ts       the GENERIC project survey (used by the base plan executor)
│   └── index.ts        size trigger + triage → detect → scaffold → survey → explore → grounding →
│                       ayin-plan-<ts>.md → pre-prompt
├── qa/                 post-completion QA gate:
│   ├── probes.ts       deterministic evidence: LAN reachability, README staleness, md richness, SRP
│   ├── criteria.ts     acceptance criteria from the user's own prompts, before artifacts are seen;
│   │                   baseline bars by file kind, plus the ids the QA executor asks for
│   ├── review.ts       one judged pass → {verdict, summary, issues[]}
│   ├── skeptic.ts      the PRE-MORTEM — a different question from the gate above: the turn's diff
│   │                   plus every call site in the repo that names what changed (git grep), read
│   │                   for how it breaks in production. One call, never blocks, never fixes
│   └── index.ts        the trigger, the turn state, executor prepare→probe→criteria, the ≤3-pass
│                       fix loop, the verdict card
├── indulge/            per-repo RAG corpus (Phase 1 — store + discovery so far, no command yet):
│   ├── store.ts        ~/.ayin-cli/rag/<repo-key>/ — append-only JSONL flushed per record, atomic
│   │                   manifest/progress, run lock that adopts a dead holder, stable content ids.
│   │                   Everything that makes an overnight run survive a power cut lives here
│   ├── discover.ts     stage 1: model-picked seeds, every path verified against the filesystem,
│   │                   then a deterministic import/imported-by/mention walk to depth 3
│   ├── questions.ts    stage 2: one call per (file|entity, category); resume keyed on that triple,
│   │                   caps per target and file, `ask` injectable so the gate needs no GPU
│   ├── answer.ts       stage 3: explore-style investigation → answer + CITE lines, every citation
│   │                   verified against disk before the chunk is written; no proof, no chunk
│   ├── report.ts       the audit deliverable: one markdown grouping chunks by file and category,
│   │                   RE-verifying every citation as it writes and marking stale ones
│   └── index.ts        `ayin indulge` — argv, the stage pipeline, progress heartbeat, cooperative
│                       SIGINT, and the llm authority held as a background consumer
├── modes.ts            /verbose (the DEFAULT — `/verbose off` opts out), /naamah on|off (OFF by
│                       default: no design prompt, no design tool) and /logcover, persisted
│                       in prompts.json and injected as prompt text
├── permissions.ts      approval dialogs + allow-lists
├── summary.ts          rolling session summary
├── goal.ts             session goal label (LLM-distilled, cursive, UI-only) + verbatim task spec (agent + gates)
├── git.ts              current-branch lookup for the status bar (reads .git/HEAD, 2s cache)
├── prompts.ts          ayin's prompt namespace + config in ~/.ayin-cli/prompts.json + /set values
├── prompts-service.ts  prompt file store: source→local materialization, PromptBundle injection
├── prompt-server.ts    optional web UI for prompts
├── prompts/ayin/*.txt  (repo root) ayin's own prompt texts — source of truth, copied to local
├── prompts/qa/*.txt    (repo root) the QA gate's baseline criteria — the operator's standing bar
├── prompts/plan/*.txt  (repo root) plan mode's exploration questions, API-gap notices, <plan> block
├── artifacts.ts        save/browse tool outputs
├── history.ts          prompt history
├── tokens.ts           context-meter estimate
├── session-store.ts    local session store: list / resume / checkpoint (cwd-scoped)
├── transcript.ts       /transcribe — the FULL unclipped record (jsonl spine + formatted json)
├── wipe.ts             /wipe — plan-then-execute deletion of saved state; never the live files
├── ui.ts               compatibility façade → src/ui/ (all './ui.js' imports keep working)
├── ui/                 the TUI, decoupled:
│   ├── headless.ts     HEADLESS/THINKING_MODE detection + noop element factories
│   ├── theme.ts        every color + glyph in one place (widgets never hardcode)
│   ├── screen.ts       the one blessed screen — copy-paste contract: NO mouse tracking, ever
│   ├── layout.ts       bottom-up stack (alert→status→input→hints→chat); the only geometry authority
│   ├── ticker.ts       the one animation heartbeat (80ms; runs only while something animates)
│   ├── keys.ts         the one keypress router (global keys → input → chat scroll)
│   └── widgets/        chat.ts (ChatLog + diff cards) · thinking.ts (ThinkingIndicator —
│                       stateful animation) · input.ts (InputBar) · hints.ts (CmdHints +
│                       slash registry) · status.ts (StatusBar) · alert.ts (AlertRow — the
│                       bottom-most row: warnings + errors, red, 0 rows when silent)
├── markdown.ts / dialog.ts / log.ts   render + overlay + logging helpers
├── image.ts            image downscale for vision turns
└── jira.ts / tg-auth*.ts   optional integrations

tool/
├── check-glyphs.mjs    `prebuild` — blessed lies about emoji width; this fails the build on it
│                       (UI sources AND every `Tool.icon` in src/tools/defs/)
├── check-tool-icons.mjs `postbuild` — every tool has a one-cell icon, and a card still reads as a card
├── check-gates.mjs     `npm run check:gates` — the deterministic halves of the three gates, against
│                       dist. Binds real sockets (that is the point: it caught a pooled-keep-alive
│                       socket making a live server look dead), so it is NOT in prebuild. Run it
│                       whenever you touch qa/, plan/ or tool-guard.ts.
└── check-watch.mjs     `npm run check:watch` — what `ayin watch` writes into a repo, against a
                        throwaway Unity-ish git repo in the temp dir: every branch of the hound's one
                        question — the four ways it must stay silent, the nudge it emits, the
                        rendered-page fallback — and that the daemon runs no git index write. No model, no network.
                        Run it whenever you touch watch.ts or assets/ayin-hound.mjs.
```

## Does it come up? (`src/executors/qa/bootcheck.ts`)

The Node QA gate asks three deterministic questions, not two. `tsc --noEmit` proves the code
type-checks and `npm test` proves the suite passes, and **a project can do both while being unable to
start** — a dependency only the entry point imports, a server that is constructed and never listened
on, a crash in the first line of config reading. The scaffold's own suite cannot catch it: it binds
port 0 *inside* the test process and never runs the command the operator runs. So the third fact
starts the project: `npm run dev` (then `start`, then `serve`), a `PORT` the gate chose, and a real
TCP connect. Hard, like the other two.

**The port is ours, not the project's default.** Taking 3000 would collide with the dev server the
operator already has open — and would then report *their* app as proof that the turn's project boots,
which is worse than failing. A free port is reserved by binding 0 and reading it back; `AYIN_QA_PORT`
pins one for anyone who needs it.

**A library is not a broken server.** Most Node projects are libraries, CLIs and build tools, and
plenty have a `dev` script that is a compiler — ayin's own is `tsc --watch`. So `serverEntry()` reads
the file the boot script actually executes and looks for `.listen(` or `process.env.PORT` in *that*
file; a search across `src/` would say yes for this repo, which serves a review page and a Jira board
from two subcommands. No proof, no check: reported unchecked in a millisecond, never failed. The cost
is a real boundary — an entry point that loses both its `listen` and its `PORT` reads as a library and
the check goes quiet — and quiet is the cheaper of the two mistakes.

**Under a supervisor, a crash is not an exit.** nodemon catches the failure, prints `app crashed —
waiting for file changes` and stays alive holding the watch, so waiting for the process to exit costs
the full timeout: measured at 32s per failed boot, on every round of a fix loop. The marker is read
instead — the same failure now reports in under three seconds.

**Nothing survives the probe.** The child is started in its own process GROUP and the group is killed
in a `finally`, TERM then KILL, because nodemon spawns the real server as a grandchild and killing the
pid alone would orphan a listening process that owns the port for the rest of the session. Measured
across boot, crash, never-listens and absent-toolchain runs: no leaked processes.

## Reading: the context is the cap, and reads come in batches (`read_files`)

**The 800-line cap was a constant that belonged to one context size.** It exists for a real reason —
without a cap the tool returned the whole file and the 16 KB window cut it silently, which is the one
failure mode that makes a model confidently wrong about code it "read". But it was also the wrong cap
in the other direction the moment the model had room: on a hosted million-token window it turned
`agent.ts` into four calls and a subtraction. Counted across this repo, 9 of 278 source files were over
it, and reading just those whole cost **22 `read_file` calls where it now costs 9**.

So `lib.ts#readCap()` is the one door. It asks `activeContextTokens()` per call — never cached, because
the answer changes with `/model` — and spends **a quarter of the window at eight tokens per line**. The
ratio is deliberately pessimistic (real source is nearer 12–15 tokens/line) and the quarter is because a
read is one message beside the system prompt, the plan and the ledger: a tool free to fill the context
leaves nothing to think with. `READ_MAX_LINES` survives as the FLOOR, applied when the provider
publishes no window — 0 means unknown, never a guess.

**Which meant the OpenAI provider had to publish one.** `/v1/models` returns no context length, so
`activeContextTokens()` was 0 for every hosted model and the token meter rendered unknown. Measured
against the live API rather than taken from documentation: a 4.5 MB prompt (~1.1M tokens) to
`gpt-5.6-luna` was accepted with no error, and `max_completion_tokens: 99999999` was refused with *"this
model supports at most 128000 completion tokens"*. The table records 1,000,000 as a **measured floor**,
not a guess at the ceiling — everything downstream is budgeting, and budgeting against a window known to
be at least that large is safe in the direction that matters.

    self-hosted 16k, or unknown        800 lines
    gpt-5.6-luna, 1,000,000         31,250 lines

**`read_files` is the batch door, and the system prompt names it first.** Orientation reads come in
sets — the module, the type it imports, the test that pins it — and one per call is one LLM round per
file, by the end of which the first file has been compressed out of the window it was read into. So the
tool takes up to 12 paths and the *set* shares one `readCap()` budget.

The split is **proportional to length with a floor**: every file is guaranteed 40 lines so nothing comes
back as a title and three lines, then the remainder is handed out in proportion to what each file still
NEEDS, repeatedly, so a satisfied file leaves the pool and the long file absorbs what the short ones did
not use. The first version re-split against total size and *assigned* the result, so round two replaced
a 333-line share with a 40-line floor and left 240 of 400 budgeted lines unspent — the biggest file came
back smaller than the smallest. Measured on four files of this repo, and the reason the allocator
accumulates rather than overwrites.

`snapEnd` may overshoot a share by up to `BOUNDARY_SLACK` to avoid ending mid-construct, so the
overshoot is **charged to what remains** and a later file gets less; otherwise the header read
"318 of 300", which is a contradiction the reader has to resolve.

It deliberately does not do three things `read_file` does, each of which would be a second copy to
drift: no image attachment (an image goes to the NEXT llm call — a bulk read would attach ten to one
request), no corpus injection (one block per file is the payload again, on a call whose purpose is to
fit several files in one budget), and no sliding window or `around` (a set read is orientation; the
window is the follow-up, and the follow-up tool already exists). The read guard is armed **per file with
the range actually returned** — a clipped file must not license an edit in the part that never came back.

## `--full`, and why a mistyped flag now fails (`src/full-mode.ts`)

`ayin --full` turns on the three switches an operator most often wants together — the boot debug
bundle (`--debug`), the QA session toggle (`AYIN_QA=1`) and the permission gate stepped around
(`--dangerously-skip-permissions`). Each is read by a DIFFERENT module at import time, so the flag has
to be resolvable from argv alone with no dependencies: otherwise `permissions.ts` would import a module
that imports it back. One definition, in one file, because three copies of `argv.includes('--full')`
are three places for the meaning to drift and the one that drifts is the permission gate.

**Session-scoped by construction.** Nothing is written to disk — the flag lives in the command line and
argv does not survive a restart. That property is the point for the permission gate: `permissions.ts`
argues that a gate which silently stayed off after a restart is one nobody remembers turning off, and
the first they learn of it is the thing it would have stopped. A flag typed per launch makes the
operator re-state the intent every time.

**It does not buy the push/pull/checkout guard.** That check runs above every permission rule and
returns `deny` under any skip flag rather than allowing, because those actions are unrecoverable and
public. Verified live: under `--full`, `git push origin main` and `git checkout main` are both denied
while `ls -la` is allowed. There is no flag that turns that off.

**One exception: creating a NEW branch.** `git checkout -b <name> [<start>]` and
`git switch -c <name> [<start>]` (also after `git -C <dir>` or `cd <dir> &&`) discard nothing and fail
when the name is taken, so with prompts off they are allowed (`permission_new_branch_allowed_unattended`);
interactively they are still asked. Measured: a full-mode session told to branch for a ticket was
refused twice and could not start. Only those exact shapes count (`tools/git/branch.ts`): `-B`, `--`,
`-f`, `--orphan`, plain `checkout <ref>`, and any command that also pushes, pulls or checks out stay
denied. After such a command succeeds, the bash tool sets the branch's upstream to `<remote>/<name>`
— the remote the start point lives on, else the one the previous branch tracked, else `origin` — and
never the base: `git checkout -b fix origin/dev` alone would track `origin/dev`. The result says which,
and that the first `git push` creates the remote branch. `git push` itself stays gated.

**The guard reads only `bash` commands.** It used to scan every tool's first parameter, so a `finish`
whose summary *reported* "git checkout was denied" was itself denied as a checkout.

**A mistyped flag now exits 2.** Nothing validated argv, so `ayin --ful` launched an ordinary session
with none of the switches on and said nothing — indistinguishable from a working flag until the thing
it was supposed to enable failed to happen. The check is scoped to a BARE LAUNCH and returns
immediately when `argv[2]` names a subcommand: every subcommand parses its own arguments
(`indulge --domains`, `diff --no-open`, `watch --repo`), so a whitelist applied to those would reject
flags that are valid one frame down. Flags that consume the next argument skip it, so `-p "--looks-like-a-flag"`
is a prompt and not an error.

Gate: `npm run check:cli` — the three call sites are asserted STATICALLY (importing them builds a
blessed screen at module scope, which made a spawned probe flaky for reasons unrelated to the flag),
and the rejection is asserted by launching the real binary, where the exit code is the whole answer.

## What ayin deliberately does NOT have

Each of these is an absence on purpose, not a gap waiting to be filled. They are listed because the
absence is load-bearing: adding any of them back would break a property the agent depends on.

- **No service discovery.** `connection.ts` talks to exactly ONE configured endpoint (`AYIN_MODEL_URL` →
  `/set llm-url` → loopback). Nothing is looked up, so a misconfigured endpoint fails loudly instead
  of quietly probing alternatives and adding a timeout to every refresh — which is also why
  `tokens.ts` only ever asks that same host for `/api/estimate` and otherwise estimates chars/4.
- **No remote session sync.** Sessions are local files under `~/.ayin-cli/sessions/` and nothing else.
  `sendRequest()` remains only as a throwing stub, so a caller that reaches for remote sync fails
  visibly rather than appearing to succeed.
- **No model of its own, and no implicit model selection.** ayin brings no weights and does not choose
  what is loaded: it reads the active model from `GET /api/status`, picks a matching dialect, and asks
  for a different model only when a human does (`/model`).
- **No hardcoded package registry.** The *passive* startup update check is **opt-in** via
  `AYIN_UPDATE_REGISTRY`; unset (the default) → it never contacts any registry. The explicit
  **`ayin update`** command may additionally fall through to npm's own configured registry (see
  "Self-update" below), and refuses a registry it did not resolve deliberately.
- **No network sandbox.** `bash` can do whatever your shell can. Headless mode auto-approves writes
  and commands, so run it on a tree you can diff and revert.

## The live mirror — a run that explains itself from outside

`/debug` writes a bundle, and it can only run in an ayin that still answers. The one moment the bundle
is needed is the one moment it cannot be produced: a wedged session takes the keystroke, queues it
behind the turn that is stuck, and writes nothing. A bundle collected from a SECOND terminal holds a
session seconds old and nothing about the hang.

`ayin --debug` narrows that gap from the other side: the flag runs the same `/debug` at BOOT, once
`initSession` has answered, so the bundle path exists and is on screen before there is anything to
diagnose (`app.ts`, `runInteractive`). It is the same stable directory, so `/debug` later refreshes it
rather than creating a second one to quote. What it cannot do is describe a hang that has not happened
yet — the model is usually still `unknown` and the dialect provisional in a boot bundle, which the
manifest states rather than guesses at. Hence, still:

So `live-mirror.ts` writes the evidence continuously, before anyone asks for it, to a path something
else can read — `/private/tmp/ayin-debug/live` on macOS, `$TMPDIR/ayin-debug/live` elsewhere
(`AYIN_LIVE_DIR` overrides). Two files:

- `status.json` — pid, session, cwd, version, the log file's path, and **`phase` with `phaseForMs`**:
  what the agent says it is doing and how long it has been saying it. Plus `llm` (`issued` /
  `returned` / `failed`, with the URL and elapsed) and `tool` (the tool in flight). An `issued` LLM
  state with an old timestamp is a stalled request; an old `tool` is a connector waiting on an API.
  From outside, those two look identical — and both look like a spinner.
- `log.ndjson` — every log entry, arriving through the logger's sink API so nothing touches the hot
  path, truncated at 4 MB keeping the tail.

Written atomically: the status file lands via temp + `rename`, and concurrent updates are coalesced
behind one writer. Without that, two updates in the same tick produced a JSON file with a fragment of
the previous version welded to its tail — unparseable, from a file whose only job is to be read by
something else at a moment nobody controls. Its own smoke test caught it.

Providers report `llm` through the provider runtime seam (`providerLlmState`), never by importing core
— the same rule that keeps `llm/providers/` extractable, enforced by `check:gates`.

## How a prompt FIX reaches an install that already exists

The rule that a local prompt is the operator's, full stop, is right for WORDING and was wrong for
everything else. Under it, a shipped prompt BUG was permanent: `~/.ayin-cli/prompts/<ns>/<id>.txt`
outranks the repo forever, so a fix landed in git, shipped in the package, and never ran on a single
machine that had used the feature before. Measured: a protocol line whose format and explanation
shared a line made the model echo the explanation back inside its command and cost an extra model call
per run — fixed in the repo, still running unfixed on the machine that reported it.

Three states now, decided per id at boot (`registerShippedPrompts()`, every shipped namespace, not
lazily on first use — boot is when it is worth knowing):

| Local copy | What happens |
|---|---|
| byte-equal to what we last shipped (`.shipped.json` sidecar) | **refreshed** to the new shipped text — the operator never touched it, so there is nothing to protect |
| edited, and its `{{VARS}}` still match the shipped contract | **kept**. Theirs. |
| edited, and its `{{VARS}}` no longer match | **repaired**: the shipped text is installed and their copy is kept beside it as `<id>.txt.bak-<stamp>`. The service's own words for this state are "broken, not customised" — the code cannot feed the text what it now sends, so running it is strictly worse. Their version is never deleted; the edits may be worth re-applying. |

`.shipped.json` in each local namespace dir maps id → sha256 of the bytes shipped at the time it was
written. No record means "unknown", which falls through to the drift check rather than overwriting.

**An install older than the sidecar has no record for anything, so the first row above could never
fire on it and a shipped fix could never land.** Measured: a field added to the triage prompt's JSON
contract stayed invisible on a machine whose copy was byte-identical to the previous release — the
code reading the field was simply dead there, and nothing in any log said so, because the parse
tolerates a missing field by design. So when there is no record AND the local text is **identical to
what we ship right now**, the record is seeded: there is nothing of the operator's to lose, and the
refresh works from the next change onward. A copy that DIFFERS is still never assumed to be ours —
that one may be theirs, and guessing would overwrite it.

Every refresh and repair is ANNOUNCED in the session. A prompt replaced silently is the same class of
problem as one never replaced: text the operator cannot reason about.
