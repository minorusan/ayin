# `indulge` — the corpus, and why ayin is not a harness

A harness around a model is a weekend project. The loop is the easy part: parse a tool call, run it,
feed the result back. What separates one agent from another is not the loop — it is **what the model
knows when the loop starts.**

A frontier model working on your repo holds the whole session in context: every file it read at 10:00
is still there at 18:00, so it can notice that the thing failing now explains the thing that looked
odd this morning. A 16k-token local model cannot. It wakes up empty on every turn, re-derives what a
file is for by grepping from scratch, and forgets it again.

`indulge` is the answer to that asymmetry. It spends a night building **what a big-context model
would still be holding**, and hands it back one fact at a time, exactly when it is needed.

Everything below follows from three commitments.

---

## 1. A chunk is a proof, not a note

**Every answer carries citations, and every citation is verified before the chunk is stored** — the
path resolves inside the repo, the line range is within the file's real line count, and the blob sha
is computed from the bytes on disk at that moment. An answer whose proof does not resolve is recorded
`failed` and stored nowhere.

That severity is the whole design. A plausible-but-wrong chunk is worse than a missing one: at
retrieval time nothing distinguishes it from a correct one, so it gets injected into a prompt,
believed, and acted on. **A corpus you cannot trust is worse than no corpus**, because it launders
guesses into citations.

The same rule runs everywhere:

| Instead of | ayin does |
|---|---|
| trusting a model's file list | resolving every path against disk; refusing what does not exist |
| assuming a chunk is current | re-verifying the sha at read time and **labelling** what moved |
| storing an unproven answer | recording it `failed`, with the reason |
| silently truncating | announcing the cut, always |

Measured on a real repo: the model named 21 files, **7 existed**. Discovery kept the 7 and reported
the rest. That ratio is why the deterministic walk carries the work and the model only seeds it.

## 2. Depth is a claim about completeness

Discovery finds seeds with a model — "which files implement checkout?" is a question only something
that reads code can answer — then walks the reference graph **deterministically**. A model asked
"what else is related?" returns something plausible; a reference graph returns something checkable,
and stage 3's citations have to be real.

`--max-files` bounds how **deep** the walk goes, never how much of a level it sees. The cap is
checked at the depth boundary: the level in progress finishes, and the cap decides only whether to
start the next one. A half-walked level is not a depth, it is a coin flip.

Three bounds keep a real repo from swallowing itself, each one found by running it:

- **ambient names** — a type mentioned by more than 25 files stops being an edge in either
  direction. `ILogger` named by 300 files says nothing about which of them are *this* feature; the
  popularity is the proof that it does not discriminate.
- **fan-out** — one file may contribute at most 12 files per depth, so a hub cannot decide the corpus.
- **reachability** — in a namespaced language, a mention counts only if the target's namespace is one
  the source `using`s, or its own.

Before those: depth 2 pulled **393 files** for a 40-type feature. After: the feature and its
neighbourhood.

## 3. Retrieval: names narrow, cosine ranks

```
names  →  cosine
```

**Names first** (`lexicon.ts`). Most real questions carry a handle — a file, a class, a method. An
exact symbol match is not "probably relevant", it is the thing that was asked about, and it costs no
model. Normalise for the index (`noteShape` / `NoteShape` / `note_shape` → one key), index **all**
trigrams so a typo in the first three characters still resolves, and use Levenshtein as a re-ranker
on candidates the trigrams already nominated — never as a scan.

Only a **strong** name match may restrict the field. Measured: *"how does it figure out where the
speech bubble **points**"* fuzzy-matched the symbol `pathPoints` and gated away the chunk that
actually answered it. An exact name is evidence; a fuzzy hit on an English word is a coincidence.

**Then cosine**, over every note the names left. There used to be a stage between the two that kept only the
two domains nearest the query. It dropped right answers before they were ranked: over 29 blind questions the
top 8 notes held 36% of the needed facts with it and 54% without, seven questions better and none worse. The
same questions set the tool's default of 8 results: 3 held 40%.

**One question per topic.** A message to the agent is turned into up to three questions before the lookup. It
used to become one list of guessed identifiers: a real message on five topics got eight notes, four of them on
the same unrelated popup. The system prompt also says that a corpus exists and what it covers; before that the
agent never called `corpus_search` in a session of 142 tool calls.

The embedding model is not a chat model — `nomic-embed-text` is ~270 MB against gemma's 15+ GB, runs
on CPU in milliseconds, and takes no GPU authority. **A vector is only comparable to vectors from the
same model**: mismatched dimensions crash (lucky), matching dimensions produce confident garbage
silently. So every vector records its model, and vectors never travel — chunks do.

**What a vector is made of.** The names of the files a note is about, then its question and answer, with
the task prefix `nomic-embed-text` was trained on. Vectors record their form; the two forms are never
ranked together, so after an upgrade the old vectors serve until `--embed` has replaced half of them.

**Notes on deleted files are not ranked** while any other note exists. They used to be marked and shown
last, after they had already taken a place among the results.

### `#<query>` — the same store with every stage taken off (`indulge/probe.ts`)

The pipeline above cannot be debugged from its own output. Names gate, cosine ranks, a
reranker re-ranks and a floor can discard the whole shortlist — so *"the corpus has nothing on this"*
and *"three stages agreed to drop the one chunk that answers it"* arrive looking identical, and the
pipeline has no way to say which happened.

So the operator gets the other view. `#<query>` in the chat embeds the line, cosines it against every
live vector under the configured model, and prints the top 5 with their scores — no gate, no rerank,
no floor, no staleness pass, no model round, nothing into the agent's context. It is the one
measurement the stages are all arguing about.

**The score is printed because the ranking is not the information.** A top-5 list always has five
rows, and cosine's relevant and irrelevant bands sit close together: measured on this repo's own
corpus, a query about a file the corpus does not cover returned five rows scored 0.671–0.698, which
is the noise floor wearing a ranking. The gap between the first row and the second is the signal.

It is an **operator surface, never a tool.** The stages it skips are the ones that stop a
confident-looking chunk being cited as fact — raw neighbours with no staleness label are exactly what
an agent must not be handed.

Everything that can go wrong throws, named: no corpus, no vectors under the model configured right
now, an embedding endpoint that is slow or down. An empty list would make all three read as *nothing
is near your query*, which is the one answer it must never give by accident.

Cost is the whole `vectors.jsonl`, parsed and scanned per probe — the same cost `corpus_search`
already pays per call. Measured on a 59 MB / 6,390-vector corpus: **1.4 s** end to end including the
embed, ~236 MB transient. Fine for a key the operator presses; not a loop to put anything inside.

---

## Staleness: the corpus assists an agent that EDITS CODE

It goes stale during the very session it is helping. An unlabelled stale chunk is a confident lie
with a citation attached, and the citation makes it *more* believable.

Chunks are never dropped for being stale — one written on `dev` describing a file you have since
edited is usually still broadly true. They are **labelled**, and the label leads with the **branch**,
because `dev` and `release` carry meaning a sha never will:

```
[corpus] answered 2026-08-14 on dev — cited files unchanged
[corpus · STALE] answered 2026-08-14 on dev · src/Match.cs +12 −3 since · line refs as of then
[corpus · STALE] answered 2026-08-14 on dev · src/Match.cs has uncommitted changes
[corpus · DIVERGENT] answered 2026-08-14 on other-branch · src/Match.cs +12 −3 · not in your current history
```

The bytes decide first: a note written on another branch about files that are identical in this checkout is
`cited files unchanged`. It used to be DIVERGENT, and sessions re-read all the code it had already described.
The line under the notes follows the label: unchanged means build on it and open the file only for what it
leaves out or before an edit; any other label means check the code first.

Staleness is **chunk-level**, not per-citation: chunks describe interconnected things, so one moved
file undermines the claim, not part of it. The label still names which file moved.

---

## The two hooks — where project types plug in

ayin is language-agnostic by construction, which is right for the loop and wrong for knowledge. A
Unity repo and a Flutter app know things about themselves that no generic parser will derive, and
baking either into the core would make the core a liar about the other.

So there are exactly two extension points, and the split between them is a **cost decision**:

### `Indulger.onChunkCreated` — the expensive half, paid overnight

Runs during `ayin indulge`, where the operator has already accepted the cost. Anything expensive
belongs here. The Unity indulger scans every prefab, scene and asset for **GUID references** — the
only *exact* edge a Unity project has, because every reference between assets is by GUID and nothing
is inferred. It beats every heuristic in `discover.ts` precisely because it cannot be a coincidence.

Results land in `chunk.ext.<id>`, a namespaced bag beside a required core. Namespaced because two
packs will both want `references` and neither will know the other took it.

What lands there is a **snapshot**. `sourceSha` guards the `.cs`, not the prefabs referencing it — so
a count taken tonight says nothing about one added tomorrow, and it is stamped `asOf` so a reader
discounts rather than trusts it.

### `Attributor.attribute` — the cheap half, inside a tool call

Runs on a turn the operator is waiting through, so it must be a **lookup**, never a scan: read what
the chunk already carries, or derive something cheap from bytes already in hand.

**It states facts. It does not give advice.** That distinction is the entire reason it exists rather
than a longer system prompt. The agent once decided `DynamicInAppOperation.cs` was a ScriptableObject
— not an instruction failure, since every model knows what `.cs` means. It pattern-matched a *name*
that reads like a data asset and never checked the declaration. A sentence in a preamble 40k tokens
earlier does not reach that moment. This does:

```
[unity] C# source · class DynamicInAppOperation · plain class, no Unity base type
        — not a ScriptableObject, not a MonoBehaviour
[corpus] 0 chunk(s) about this file
```

Fifteen words, always true because they are derived from the bytes being read, sitting in the middle
of the thing being looked at rather than filed under general guidance.

The **session preamble** ("this is a Unity project…") is emitted **once per session and never
again**. Repeating it on every tool result is the preamble this mechanism replaces, injected more
often.

The **corpus count is always shown, including zero.** `corpus: 0` is the actionable signal — that
file has never been indulged, and the operator can decide to feed it rather than wonder why the
agent was dumb about it.

### Writing one

```
src/indulge/attributors/*.ts     built in, ships with ayin
src/indulge/indulgers/*.ts
~/.ayin-cli/attributors/*.mjs    yours; same id REPLACES the built-in
~/.ayin-cli/indulgers/*.mjs
```

Same relationship prompts have: built-ins ship, local files override by id. Drop a file in, no
rebuild. A local pack is code you wrote running inside a tool call, so the contract is blunt: **a
broken hook degrades the tool, it never breaks it.** Load errors are logged once and the pack is
skipped; a throwing hook is caught and its output dropped. `read_file` keeps reading files.

---

## Surviving the night

`indulge` runs for hours unattended, so every stage writes results the moment it has them and reads
its remaining work back from disk. A crash, a reboot or a `kill -9` costs at most the question in
flight.

- **append-only JSONL, flushed per record** — a power cut leaves a truthful partial whose last line
  may be torn, and every reader skips a line it cannot parse
- **status changes are appends** that merge last-wins, never in-place rewrites
- **a stale lock is adopted, not obeyed** — a dead holder's lock never needs a human to delete it
- **runs left `running` are closed `interrupted`**, and their data is what the next run resumes from
- `--status` for the morning check; `Ctrl+C` finishes the record in flight and stops

Verified by killing it: 1478 records survived a `kill -9`, read back in 7ms, zero duplicates.

## Portability

The corpus is keyed by the repo's **identity** — its normalised `origin` remote, else its root commit
— never its path, and every path inside a chunk is repo-relative. So a corpus built overnight on a
workstation is directly usable on a laptop:

```bash
scp -r bigbox:~/.ayin-cli/rag/<key> ~/.ayin-cli/rag/
ayin indulge --import <dir>     # verifies it is for THIS repo, reports what is already stale
ayin indulge --import --server <host>:<port>   # the same, fetched from the machine that built it
```

Vectors do not travel — they are model-bound. Re-embed on the other machine; it costs minutes on CPU.

---

## The commands

```bash
ayin indulge --domains "reward service,streak"   # build (overnight)
ayin indulge --embed                             # vectorise (CPU, minutes)
ayin indulge --status                            # how far, still alive?
ayin indulge --report                            # the audit markdown
ayin indulge --import <dir>                      # a corpus built elsewhere
ayin indulge --import --server <host>:<port>      # ...or pulled from a corpus SERVER
ayin indulge --dry-run                           # what it WOULD do; spends nothing
ayin indulge --about "<topic>" --branch <ref>    # ayin plans the domains + focus, then builds as a job
ayin indulge --jobs                              # topic jobs; resumes any a restart interrupted
ayin indulge --deep                              # full explore per question (~8x slower)
```

And in the TUI: `/embed` for every prompt this session, `/embedthis <q>` for one, `/corpus off` to
disable injection entirely — because *"does retrieval help?"* is answered by running the same task
with it off, not by intuition. `#<query>` is the inspection surface under all of them: the 5 nearest
chunks by raw cosine, scores shown, no model round.

---

## `--about <topic>` — the operator names a subject, ayin names the domains

Every good corpus so far depended on domain phrases written the way the tree is laid out, and every bad
one on phrases that were not. Knowing the layout is exactly what a model holding a directory listing can
do and a person typing from memory cannot. So:

```bash
ayin indulge --about "<topic>" [--branch <ref>] [--plan-only | --detach]
```

or, in a chat, *"indulge on the checkout popup, it's on feature/checkout/main"* — the `indulge` tool
(`src/tools/defs/indulge.ts`) is a thin door onto the same command (`action` plan · start · jobs · stop).

**Planning (`topic.ts`) is one model call; the tree has the last word.**

- A branch is FETCHED, then diffed against its **nearest base** — of `origin/HEAD`, `dev`, `develop`,
  `main`, `master`, the one it is fewest commits ahead of. Measured: a feature branch 10 commits ahead
  of `dev` shared no history at all with `main`; "diff against main" would have been nonsense.
- The model sees the topic, the branch's commit subjects, a histogram of the directories the diff
  touched and the ~40 directories most related to the topic — **retrieved, not the tree dumped**.
- Every proposed `domain@scope` is matched against the branch's file list (`git ls-tree`, so nothing
  needs checking out) with the same matcher discovery seeds from (`rankByPathWords`). Seeds nothing →
  **dropped, and the plan says so.** A whole directory named as itself (`Events@…/Events`) that the
  branch changed less than a quarter of is dropped too — measured on the first real plan, four of six
  proposed domains were whole shared systems holding one changed file each, and that file already
  seeds the diff domain. The reference walk reaches what the topic calls without seeding the rest.
- Up to three **focus angles** (camelCase categories such as `purchaseFlow`) are added to the tuned
  `functionality, connections, gotchas`; they reach the question generator as ordinary categories.
- Topic builds are capped by default (`--depth 2 --max-files 60`, overridable) — the doc's own lesson
  that an uncapped walk on a cross-imported tree pulls in everything.

The plan is saved (`~/.ayin-cli/indulge/plans/<id>.json`) so a reviewed plan starts unchanged with
`--plan <id>` instead of being re-planned into something slightly different.

**A started plan is a job (`jobs.ts`), and a job survives the night.** `~/.ayin-cli/indulge/jobs/<id>.json`
holds the steps — a sparse worktree for a branch that is not checked out, the build, `--embed` — and
the index of the first one not yet done. The runner (`ayin indulge --job <id>`, detached, logging to
`<id>.log`) persists after every step; the steps are idempotent (the store resumes, the worktree is
checked out by sha, embed skips what has a vector).

- **Resume needs no human.** A job `running` with a dead pid — the state a power cut leaves — or
  `queued` and due is respawned by every interactive `ayin` start, by `ayin watch`'s poll loop once a
  minute, and by `ayin indulge --resume` (meant for an `@reboot` cron line on a box where neither of
  the first two is guaranteed to run).
- **One runner per job**: an exclusive `<id>.lock`; a dead holder's lock is adopted.
- **Bounded failure**: a failing step backs off 10 min × attempt and the job stops at five. A corpus
  locked by another indulge run (exit 3) is a wait, not a failure.
- **The worktree is ours, never the operator's checkout**: `~/.ayin-cli/indulge/trees/<key>/<branch>`,
  sparse with binary asset types excluded and `GIT_LFS_SKIP_SMUDGE=1` — a blobless clone then fetches
  only what the corpus can read. The corpus is keyed by repo identity, so it serves every clone.
- The runner and `--jobs/--resume/--stop` skip the model preflight: they coordinate, never generate.
  Gated, the runner died before recording anything whenever the backend was still down at boot.

Gate: `npm run check:indulge-topic` — hermetic (temp HOME, temp repo with a base and a feature branch,
fake model): nearest-base selection, every drop rule, focus sanitising, the step argv, a dead-pid job
respawned to `finished` with its sparse worktree and the operator's checkout untouched, and the lock.

## What this is not

It is not a search feature. It is the substitute for the context a small model does not have, built
with one rule running through every layer: **state the fact, never the guess** — verify the citation,
label the staleness, announce the cut, show the count even when it is zero.

That is the part nobody gets for free by wrapping a model in a loop.

---

## Auditing what is already stored — `--qa` and `--fix`

Every chunk was verified at WRITE time: citations resolve, lines in range, blob sha matched. That
proves the answer points at real code. It does not prove the answer is worth reading, and a corpus is
retrieved from for months.

```
ayin indulge --qa          rules first (free), then the model in batches
ayin indulge --qa-rules    the free half only — no model, instant
ayin indulge --fix         act on the verdicts, then re-embed what changed
```

### Two passes, and the split is the design

**Deterministic first, and free.** A question that is a JSON blob, an answer shorter than its own
question, an entry with no citations — decidable without a model. Spending a model call on those is
spending the audit's budget on the easy half. Measured on a real corpus: **2% of stored questions
were raw JSON replies**, every one caught here for nothing.

**The model second**, on what survives, in batches of **question + answer only — no source**. The
audit asks whether an answer is worth keeping, not whether it is true; truth was settled by the
citation gate. Sending the file again would multiply the audit's cost by the size of the code for a
judgement that does not need it.

### Rules the audit enforces

| | |
|---|---|
| rule | JSON-blob question · empty question or answer · essay-length question (>320 chars) · answer under 40 chars · no citations · answer restates the question |
| model | answer restates the question in other words · hedged rather than factual · describes something that will not be true next month · asks for an opinion or a refactor · generic enough to be true of any codebase |

The prompt says explicitly that **a short answer is not a bad answer** and rejecting a good entry
costs more than keeping a mediocre one, because a reject is re-answered at full price.

### Three properties worth knowing

**Nothing is deleted.** A verdict is written onto the chunk and is reversible. An audit that destroys
its evidence cannot be re-run with better criteria.

**The audit fails OPEN.** An unparseable reply rejects nothing. Failing closed would delete a batch of
good chunks because one reply came back malformed — and malformed replies are exactly what this
codebase keeps meeting.

**Only ids that were in the batch may be condemned.** A model that invents an id cannot reach a chunk
nobody showed it.

### `--fix` treats the two failures differently

A bad **question** cannot be answered better: the chunk is dropped and its question marked `failed`,
so nothing re-answers it at full price. A bad **answer** to a good question is re-queued — the
question returns to `pending` and the normal answer path redoes it, citation gate and all.

Embedding runs last and only over what is missing a vector, so a fix costs one embed per repaired
chunk rather than a re-embed of the corpus.

**Rejected chunks never reach a prompt** — filtered out of both `corpus_search` and the read-file
injection. Marking a chunk while still serving it would be theatre.

### A corpus is a night on a shared card

Every destructive path snapshots first, automatically, in the same code path — `--restart` before it
discards, `--fix` before its first delete. Not a flag and not a reminder: a backup the operator has
to remember is a backup that does not exist at 3am.

```
--restart: the previous corpus was copied to <dir>.bak-20260816T0639-restart
```

The last three are kept and older ones pruned; the point is surviving a mistake, not archiving every
one. **If the snapshot fails, `--fix` refuses to delete** and says so — an unrecoverable delete of
something that cost a night is not done on the assumption that the copy probably worked.

This exists because it was learned the expensive way. The first `--fix` read every reject, deleted
all 196 of their chunks and rewrote all their question statuses **before answering one** — and the
audit's verdicts lived on the chunks it had just deleted, so the next run reported "nothing
rejected". An interruption one answer in cost 195 chunks and the entire audit.

---

## Speed: the provider, and the window

### Embeddings

```
/set embed-model text-embedding-3-small     # → OpenAI, batched
/set embed-model nomic-embed-text           # → the configured endpoint (default)
```

The service is **inferred from the model name** rather than configured separately: asking OpenAI for
`nomic-embed-text` is an error and asking a local endpoint for `text-embedding-3-small` is a
different one, so one setting that can be wrong beats two that can contradict.

**Batching is the whole speed story, and it belongs to the API rather than the model.** OpenAI's
`input` takes an array, so 847 chunks are nine requests instead of 847 round trips. A single-prompt
endpoint gets a batch size of 1 — raising it there would silently embed only the first of each batch.

Vectors are model-bound: switching means re-embedding, and the report tells you how many exist from
another model rather than mixing them.

### The context window

The source budget is **derived from the model that will read the prompt**, not a constant:

| provider | window | source budget |
|---|---|---|
| local @16k | 16,384 | 27,033 chars |
| local @64k | 65,536 | 108,134 chars |
| OpenAI | 128,000 | 211,200 chars |

It used to be a flat **50,000 characters**, which is wrong in both directions at once. Against a
16k-context model that is ~14k tokens *before* the instructions and with nothing left for the reply —
and a runtime does not error on that, it **truncates silently**, so the model answers about sources
it was never shown and the citation gate then rejects it for claims it could not prove. Against
OpenAI the same number fills 11% of the window, so a question whose answer lives two files away gets
neither file.

Capped at 300k regardless. Past that the limit stops being the model and becomes the reader: a prompt
nobody can audit, and a retrieval step that has stopped retrieving and started dumping the repo.

**Running the whole build on OpenAI** is `AYIN_LLM_PROVIDER=openai ayin indulge …` — the budget
follows automatically, so a corpus built by a larger reasoning model also gets the window to reason
in.

### Building the corpus on OpenAI

```
AYIN_LLM_PROVIDER=openai ayin indulge --domains "…" --categories gotchas,connections
```

Everything scales off the window automatically:

| | 16k local | 64k local | OpenAI 128k |
|---|---|---|---|
| source per answer | 27k chars | 108k chars | 211k chars |
| one file for generation | 12k chars | 48k chars | 95k chars |
| **questions per answer call** | **4** | **19** | **24** |

**Answering is batched by file, and that is where an overnight run's time went.** It was one call per
question, each re-sending the same source — 847 answers at 17–45s apiece. The sources are identical
for every question about one file, so they are sent once and the questions asked together. The model
does the same work either way; it was being spoon-fed one bite at a time.

Batch size follows the window because the binding limit is the **reply**: every answer shares one
output budget, and a batch large enough to truncate its last answers is worse than no batching. At
16k that is four questions, so a small local model keeps close to today's behaviour rather than
silently degrading.

Three properties the batch keeps:

- **A question the model omits FAILS** and stays pending. It is never stored as an empty answer.
- **`NOTHING KNOWN` stores nothing.** A plausible answer with no proof is the one outcome worth
  avoiding, because later nobody can tell it from a true one.
- **Citations are verified per answer**, exactly as in the single path. Batching changed how many
  questions ride in a prompt, not what it takes for a chunk to exist.

`--deep` and `--investigate` are excluded: those run an explore loop per question and do not share a
prompt.

### The build's provider is separate from the agent's

```
/set indulge-provider openai      # once
ayin indulge --provider openai    # or per run
```

A build is hours of a model reading source; a chat turn is seconds. Those are different jobs, and an
operator legitimately wants the corpus on a hosted model — for the window and the reasoning — while
the interactive agent keeps answering on the card in the room at no cost per token. One global choice
means picking which of the two to make worse.

The override is applied by setting the environment variable **this process** reads, before any
command path runs. `indulge` is its own process, and both `llm/select.ts` and `indulge/budget.ts`
consult the env first — so the same setting picks the provider *and* widens the source window, with
nothing to keep in sync.

It says so when it takes effect:

```
provider: openai (this build only — the interactive agent is unchanged)
```

---

## Notes from related files together (`notes.ts`), the default

With a window of 32k tokens or more, a build does not ask about one file at a time. Files that name each
other are put in groups of about 40,000 characters. Each call covers part of one group (about 22,000
characters, given as files and line ranges) and writes question, answer and citations in one reply.

**Why.** The per-file path produced true, small notes: what a method returns, what a constructor stores.
Measured with 30 developer questions, written from the code by an agent that had seen no corpus, and
scored by how many of the facts a right answer needs are in the first 3,500 characters of notes found:

| notes | written by | facts found | questions fully covered |
|---|---|---|---|
| one file at a time | an earlier 27B model | 25-27% | 2-3 of 30 |
| groups of 40,000 characters | a newer 30B model | 67% | 13 of 30 |
| groups of 120,000 characters | the same 30B model | 59% | 12 of 30 |

The first row also had a different model and the older question prompts, so not all of the gain is the
grouping. Between the two sizes only the size differs, and bigger did not find more: the window decides
whether a group fits, not how large it should be.

**Cost.** The sources come first and are the same in every call of a group, so only its first call reads
them. 64 files took 12 minutes.

**Which files.** Those of the domains named in this run, not everything the store has ever held. A part
is asked once; changed source makes it a new part. Older notes stay: with them left in, the result was
about the same (60% against 62%, on an unfinished build).

`--per-file` is the old path, and the only one that uses `--categories`. Smaller windows and `--deep` take
it too.

## Notes that follow a path (`flows.ts`)

"What happens after the user claims a prize" runs through more files than a group holds, and no note
answered it. After the group notes, a build cuts the same files into areas as large as the window allows,
asks for a list of the paths in each (trigger to last effect), then for their answers four at a time. The
sources open every prompt, so an area is read once.

```
ayin indulge --flows                        # add them to a corpus that exists; backs it up first
ayin indulge --embed                        # then make them searchable by meaning
```

**Areas** (`areas.ts`). A path is only seen whole if its files are read together. Grouping by plain mentions,
as `notes.ts` does, lets what everything mentions pull unrelated files in: a reward path ended up in three
areas, and no note described it. So a name counts for less the more files mention it, a file goes where the
largest share of its links is, and a seventh of each area is files borrowed from others. How often two files
changed in one commit are read together:

| | plain mentions | by share of links | and borrowing |
|---|---|---|---|
| a 488-file C# game | 43% | 64% | 71% |
| a 384-file TypeScript server | 28% | 36% | 42% |

**Result.** The same 30 blind questions, on the same code, 8 notes each:

| | facts found | questions about a path | fully covered |
|---|---|---|---|
| no path notes | 52% | 31% | 8 of 30 |
| path notes | 63% | 50% | 12 of 30 |
| path notes, search by meaning and words (below) | 66% | 65% | 14 of 30 |

390 paths over 488 files took about 55 minutes. All 30 questions are about one feature, so read this as a
direction, not a rate. An area of loosely related helpers has few real paths: there many of these notes stay
inside one file. Test code is left out unless `--keep-tests` is given.

**Stopping and changed code.** The lists are kept in `flows.json`, so a stopped run goes on where it was.
`--update` rewrites, in place, the paths whose cited code changed, and reads only the areas that hold them.
A path without a valid citation is not stored and not asked again until its question or code changes.

**Related paths** (`related.ts`). Under its notes a search names up to three paths that cite the same lines.
They are worked out at search time, so they cannot point at a note that has since changed.

## Search is by meaning and by words (`keyword.ts`)

The embedding model is small, and for some questions its first thirty notes miss the one that answers, which
shares plain words with the question. Notes are therefore ranked twice, by vector and by BM25 over question,
answer and file names (identifiers split into words), and the two orders are merged by place, words at half
weight. Facts found in 8 notes, on three versions of one corpus: 52 to 59%, 65 to 66%, 63 to 66%.

A message's lookup returns 8 notes per question; with 3 it held 49% of the facts instead of 67%.

A vector stores a fingerprint of the text it was made of. A note rewritten in place keeps its id, and by id
alone `--embed` skipped it: it was still found by the words it used to have.

## Categories are angles, and you invent them

```
--categories gotchas,connections            the tuned ones
--categories threadSafety,migrationRisk     anything you want
```

They were a closed set of five. That made the useful ones tunable and every other one impossible —
an operator wanting questions about thread safety had no way to ask — and a typo (`states`) parsed
as a category, ran the whole discovery stage, then died on a missing prompt file.

Now they are free-form, exactly like domains. The five that ship
(`git dependencies connections functionality gotchas`) keep their own FOCUS prompt files, which are
the main surface for changing what a corpus asks about. **Anything else gets a generic frame naming
the angle** and leaving the model to work out what it means — the same bargain discovery already
makes with a domain name.

The name is humanised before the model sees it: `whyIsDevGae` becomes *"why is dev gae"*, because an
identifier is something to decode before it can be used. The chunk records the angle **exactly as you
wrote it**, so retrieval finds it again under that name.

Two things are still refused, and both fail at the argument rather than mid-run: a name that cannot be
a prompt id or a corpus field (letters, digits, `-`, `_`, starting with a letter, ≤40 chars).

`git` remains special in the **answer** stage, where it is grounded in git output rather than source.
That is a property of how it is answered, not a restriction on what may be asked.


## The corpus server — build on the machine with the card, use it everywhere

A corpus is a night of GPU. Only one machine here has a card, so only one machine can afford to build
one, and every other machine wants the result — which used to mean copying tens of megabytes by hand,
per repo, per rebuild. That is how a corpus goes stale and stops being trusted.

So the builder SERVES what it has, over two read-only routes:

    GET /corpus              -> {ok, corpora:[{key, identity, chunks, files, bytes, vectorBytes, updated}]}
    GET /corpus/<key>.tgz    -> the store as a gzipped tar (add ?vectors=1 to include vectors)

and any other machine installs from it:

    ayin indulge --import --server <host>:<port>

**No negotiation is needed, because the key is identity-derived** (`repoKey()`): the corpus this repo
needs carries the same name on the server as it would here. When the server does not have it, its own
inventory is printed — "which corpora exist" is the next question anyone would ask.

**The client asks for the vectors.** They are only comparable to vectors from the SAME embedding model,
and each record names its model, so foreign ones are ignored; then `ayin indulge --embed` makes local ones.

**It stays fresh by itself** (`sync.ts`). A pull leaves `synced.json` in the store: the server, the key and
which build it was. While it is there, each ayin session in the repo asks the server at start and every
half hour, and pulls a newer build in a child process. `--sync` does the same by hand. A build is identified
by time, counts and sizes together, because a re-embed changes only the vectors.

- A corpus built on this machine has no `synced.json`: nothing automatic touches it.
- Notes added here since the pull stop the automatic replacement; `--import --server` replaces them on
  request and keeps them aside.
- The new corpus is complete before the old one moves, so an interruption leaves one or the other whole.
  One earlier pulled copy is kept.
- A server that does not answer is silent: a laptop is often away from it.

**Nothing about the server is trusted.** The download goes through the same `importCorpus` a local
`--import` uses, so the identity check that refuses another project's corpus still runs, and the
staleness pass still labels every chunk describing code this checkout has since changed. The address
lives on the command line or in the operator's config — never in this repo, which is public.

## Retrieval rides along with `explore`

The corpus is not only a tool the agent may call. An `explore` result — a deterministic localization —
carries the `functionality` chunks nearest the same question below it, semantic pass only, above a 0.70
similarity floor, labelled as corpus prose rather than file bytes. The reasoning for each of those
choices is in ARCHITECTURE.md under "What the corpus already knows, appended"; the short version is that
the agent's next question after "where is it" is "what does it do", and that answer already exists.

## Domains, scopes, and the languages a corpus can see

A domain is a phrase; a **scope** (`domain@path`) is where to look for it. Both matter more than they
look. `languageFor()` decides which files the walk can see at all — C#, TypeScript and **Dart** (see
ARCHITECTURE.md, "Dart is a language the corpus can SEE") — and inside a scope the seed search matches the
domain's WORDS against paths, ranked, while unscoped it stays deliberately narrow.

Practical shape, learned on this repo:

- **Name a domain the way the tree is laid out** — `chat`, `diary`, `tasks`, `habits` — not as a sentence.
  "flutter chat ui" matched nothing; `chat` matched five files.
- **Scope it to the subtree that owns it.** `chat@client/lib`, `tasks@backend/src/tasks`.
- **Cap the walk on a densely cross-imported tree** (`--depth 1 --max-files 30`). A Flutter `lib/` has one
  file importing forty screens, so an uncapped depth-2 walk pulls the whole app into every domain — four
  domains, one identical 121-file set.
- **`--dry-run` first.** It discovers, prints the file count per domain and a question estimate, and writes
  nothing. That is how you find out what a night would cost before spending it.

## `--jira <EPIC>` — the half of the answer that is not in the repository

The corpus above is built from code, and code cannot say what the code was supposed to do. The required
value and its unit, the acceptance criterion, the decision someone made in a comment three weeks ago and
the reason they gave — that lives in the tracker, and an agent could only reach it by being told. So the
same three stages run over an epic:

    ayin indulge --jira PROJ-42 [--per-ticket 6] [--max-questions N]

**The tickets become documents INSIDE the corpus.** `<corpus>/jira/<KEY>.md`, one per ticket, rendered by
a hand-written deterministic renderer — not into the work tree, which would dirty the repo the corpus is
about, and not into a temp directory, because a corpus travels between machines as one directory
(`--import`) and the documents its answers cite have to travel with it. Written by identity, so a re-run
replaces rather than accumulates and an interrupted run leaves nothing to clean up.

**A citation names the ticket and the date.** `jira/PROJ-43.md:19-19` is a claim about a moving target:
ticket text is edited in place by other people, and a reader cannot tell whether it still says that. Every
citation from here carries `ticket` and `at` — **the comment's own date** when the cited range is inside a
comment, the ticket's `updated` when it is in the description — and `citeLabel()` renders both everywhere a
citation is shown:

    PROJ-43 (2026-08-14):19-19

The date is stamped by the code from the line→date map built while rendering the ticket, never asked of the
model: a citation whose date the model chose is not evidence.

**Staleness means something different here, so it says something different.** A ticket is not in your git
history; a commit comparison says nothing about it, and "is this still what the ticket says?" is answerable
only by Jira. So a chunk citing only tickets reports `[corpus] from PROJ-43 as of 2026-08-14 · read
2026-08-19 — Jira may have moved since` instead of being called STALE, and re-verification resolves its
citations against the corpus rather than the repo (`citationBase()`).

**An epic's children are found however this site expresses them.** `parent`, the `Epic Link` custom field,
and `childIssuesOf()` are each tried, and the one that returned issues is reported — a site holds
team-managed and company-managed projects at once, so this cannot be configured per site. **"No query
worked" is not "no children":** if every form is refused the run FAILS with Jira's own status, because
reporting an empty epic there sends the operator looking for tickets that are in fact present.

Resume is the store's, as everywhere else: questions and chunks are appended under stable ids, so the
second run of the same command asks the model nothing it already answered. Chunks land under the domain
`jira` — `--search` and retrieval can ask for that domain by name, and `--embed` vectorises them with
everything else.

Gate: `npm run check:jira-indulge` — hermetic (stubbed `fetch`, fake model, throwaway corpus root): the
three child forms, renderer stability, comment-date stamping, corpus-not-repo placement, the two empty
cases, and that a second run costs zero model calls.
