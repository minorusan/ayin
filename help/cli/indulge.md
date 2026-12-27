Build or query an overnight, per-repo corpus of verified answers about the codebase.

`ayin indulge --domains "<what you work on>"` runs a long, unattended job: it discovers the files touching each named domain, generates questions about them, and answers each one with a citation-verified pass over the real code, writing everything to `~/.ayin-cli/rag/<repo-key>/` outside the work tree so a corpus is never accidentally committed. Every stage flushes its result to disk as it goes and resumes from the last record on restart, so killing the process costs at most the one item in flight. `Ctrl+C` once asks it to finish the current record and stop cleanly; twice exits immediately. With no corpus yet, `ayin testrun` and `/corpus` fall back to weaker name matching and say so.

Building spends real model time against whichever provider `--provider` names or the interactive agent's default. Once built, `--status`, `--report`, `--search` and `--ask` are pure disk reads needing no reachable model. `--qa` audits existing answers (a free rules pass, then a paid model pass); `--fix` re-answers what the audit rejected and re-embeds only what changed, never deleting unproven work.

A corpus is a night of GPU, so it is normally built on the one machine with a card and USED everywhere
else. `ayin indulge --import --server <host:port>` fetches this repo's corpus from a machine serving
`GET /corpus` + `GET /corpus/<key>.tgz` and installs it through the same identity check a local
`--import` runs — a corpus built for another project is refused, not merged. The corpus key is derived
from the repo's identity, so no negotiation is needed: if the server has one for this repo, it is under
the same name. Vectors come along and are used when both machines have the same embedding model. From then
on each ayin session in the repo checks the server at start and every half hour and pulls a newer build,
unless notes were added here since.

Half of what an engineer needs tomorrow is not in the repository. `ayin indulge --jira PROJ-42` takes an
EPIC, reads it and every ticket under it, writes each as a document **inside the corpus** (never into your
work tree), asks what each ticket answers that the code cannot, and stores the answers under the `jira`
domain of this repo's corpus — retrievable beside the code they are about. Each citation names the ticket
and the date those words were written (`PROJ-43 (2026-08-14):19-19`): ticket text is edited in place by
other people, so a line number alone is a claim about a moving target. Run `--embed` afterwards to make
them searchable.

You do not have to name the domains yourself. `ayin indulge --about "<topic>" [--branch <ref>]` — or,
from an interactive session, just "indulge on <topic>", which calls the `indulge` tool — plans them:
the branch is fetched and diffed against its nearest base (the ancestor branch it is fewest commits
ahead of, so a feature cut from `dev` is measured against `dev`), one model call proposes
`domain@scope` phrases and up to three focus angles from the topic, the commit subjects and the
directories involved, and every proposal is checked against the branch's real file list. A domain that
would seed nothing is dropped and reported; so is a whole shared directory the branch barely touched,
whose changed files already seed the diff domain. `--plan-only` prints and saves that plan and stops;
`--plan <id> --detach` starts it later, unchanged.

A started plan is a JOB under `~/.ayin-cli/indulge/jobs/`: a detached runner that does its steps in
order — a sparse worktree for a branch that is not checked out (under `~/.ayin-cli`, binaries
excluded; your checkout is never switched), the build, then `--embed` — persisting after each. A job
whose runner died (power cut, kill) is respawned on the next `ayin` start, by `ayin watch` within a
minute, or by `ayin indulge --resume`; a failing step backs off and stops after five attempts.

## Options

    --domains "<a>,<b>"      comma-separated domains to build (required for a build)
    --repoPath <path>        repo to build against (default: cwd)
    --status                 what the running build is doing now, and how far along
    --report                 write the audit markdown and stop
    --dry-run                discover only — file list and question estimate, spends nothing
    --embed                  vectorise the corpus for semantic search (CPU only)
    --search "<q>"           ask the corpus what it knows, exactly as the agent would see it
    --provider <name>        build on a different LLM provider than the interactive agent
    --retry-failed           re-queue failed questions and answer them again
    --qa                     audit the corpus (rules pass, then a model pass)
    --qa-rules               the free rules pass only, no model
    --fix                    re-answer what the audit rejected, then re-embed what changed
    --import <dir>           install a corpus built elsewhere
    --server <host:port>     pull this repo's corpus from a corpus server and install it (with or
                             without --import). The key is identity-derived, so the corpus this repo
                             needs has the same name on the server. After that, ayin pulls newer
                             builds by itself whenever it runs in this repo
    --sync                   pull a newer build now, from the same server
    --deep                   full investigation per question, slower and more thorough
    --flows                  only write notes that follow a path across files, for the files the corpus
                             already covers (backs the corpus up first; run it again to continue)
    --per-file               ask about one file at a time, by --categories; the default writes notes
                             from groups of related files
    --restart                discard the existing corpus and rebuild (default resumes)
    --depth <n>              reference-walk depth (default 3)
    --max-files <n>          cap discovered files per domain
    --max-questions <n>      cap answers processed this run
    --categories '["a","b"]' angles for --per-file; five ship tuned, any other name still works
    --jira <EPIC-KEY>        read that epic and its tickets into the corpus's "jira" domain
    --per-ticket <n>         questions asked of each ticket (default 4)
    --about "<topic>"        plan the domains + focus from a topic, then build (as a job)
    --branch <ref>           the topic lives on this branch: fetched, diffed against its nearest base
    --base <ref>             diff against this instead of the nearest base
    --plan-only              print and save the plan, build nothing
    --plan <id>              start a saved plan (unique id prefix is enough)
    --detach                 start the job in the background and return
    --no-fetch / --no-embed  plan from the clone as it is / stop after the build
    --jobs                   list topic jobs, resuming any a restart interrupted
    --stop <id>              stop a job after the record in flight
    --resume                 respawn interrupted jobs and exit (for an @reboot cron line)

`ayin indulge --update` refreshes a corpus that has gone out of date instead of rebuilding it. It is
deterministic first: every chunk records the git blob sha of each file it cited, so comparing those
against the bytes on disk says exactly which answers describe code that has changed — no model, no
network. Then only those questions are re-asked. `--update --dry-run` prints the plan and spends
nothing; `--max-questions N` caps a run.

A file that is not where the corpus left it has usually MOVED, so git is asked before anything is
judged dead: a rename is followed and the chunk's paths are repaired, which for an identical move
costs no model call at all. Measured on a real corpus — 943 chunks, of which 254 had moved and 123
were genuinely deleted. A chunk whose file is really gone is retired (`qa: reject`, which search and
injection already skip, and `--fix` can reverse), never deleted. Chunks answered on a commit that is
not in your history are left alone, and so are files with uncommitted changes — a note written
against a dirty tree describes a moment, not the code.

## Examples

    ayin indulge --domains "rendering,checkout" --depth 2
    ayin indulge --status
    ayin indulge --search "how does the reward service pick a winner"
    ayin indulge --import --server <host>:<port>
    ayin indulge --jira PROJ-42 --per-ticket 6
    ayin indulge --about "the checkout popup and its analytics" --branch feature/checkout/main --plan-only
    ayin indulge --plan 20261115T1039 --detach
    ayin indulge --jobs
