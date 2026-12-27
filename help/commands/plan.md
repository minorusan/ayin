Toggles plan mode for the rest of the session: a big request first gets a survey, API research, and an explore pass, written out as `ayin-plan-*.md`, before the agent touches anything.

It exists because a 2000-character request is usually several features wearing one paragraph — handed straight to the agent, it starts on whichever sentence it read last and spends its budget repairing its own first guess in round nine. `/plan` is a bare toggle with no argument; once on, a long enough prompt triggers one cheap triage call that decides whether the request is genuinely multi-feature before paying for the full plan pass. For a single prompt you want planned right now, without flipping the session toggle, use `/planthis <text>` instead — it forces the pass once, even while the toggle is off.

In an EMPTY directory the plan is a setup plan: a request naming Python, TypeScript or Unity is detected from the request itself, `git init` and the layout are written the moment you approve the plan, and the plan is validated against that type's real layout — the manifest, the entry point, the test directory and a `.gitignore` — instead of against a lone README. Naming the folder works too — "a Python website in testwebsite-2" creates `testwebsite-2/` on approval, inits the repo inside it, and writes every path in the plan prefixed with it, so you can plan a new project from the folder that holds all your others.

Triage also decides what KIND of request it is. A **question about the codebase** ("is this icon baked
in or set at runtime?") gets an investigation plan — ordered reads, no file is written, and the last
step has to state the answer. A **question the codebase cannot answer** ("what do you think of these
tools?") gets no plan at all, because plan mode's only other shape is a list of files to create, and
asked to fill that for a question it will invent files to create. Work still gets the plan it always
got. `/planthis` overrides the veto: you asked, so you get one.

The plan is a **proposal**: it is written to `.ayin/plans/`, nothing else on disk is touched — no
scaffold, no `git init`, no commit — and the turn stops there. Reply `go` to run it, `cancel` to drop
it, or say what to change and it is re-planned with your words as the requirement. A sentence that is
not `go` or `cancel` is read as a change, so `go and also rename the module` revises rather than runs;
something too short to be a change ("yep", "k") is asked about instead, and the plan keeps waiting. Headless (`-p`) approves itself; `planApproval: 0` under `config` in `~/.ayin-cli/prompts.json` turns
the gate off in the TUI.

Once it runs, ayin checks each phase itself. It runs the plan's build and test commands; searching files
for words does not count, and where nothing can be compiled or run the plan says so. Then a read-only
reviewer looks for logic errors. A finished phase re-drafts the next one from what it found, so the steps
in a phase's file can differ from the ones you approved; its goal does not. At the end one more reviewer
checks the whole feature, starting with whether a user can reach it. What it still finds after two rounds
is printed under the answer as "Still open".

## Examples

    /plan
    /planthis rewrite the auth flow to use refresh tokens
    /planthis set up an empty python project for a CLI that renames files
