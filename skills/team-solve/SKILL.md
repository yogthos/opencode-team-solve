---
name: team-solve
description: Run a task through the team-solve team — an architect, a planner, two independent ideators (architecture & design, implementation details), a solver, two reviewers (architecture & design, implementation details), a repairer and a judge — each in a fresh context, coordinated through a run ledger, with the work checked before it passes.
---

# team-solve

Run `/teamsolve` to opt the current session in and switch to the `architect`
agent. Run `/teamsolve` again to restore the previous agent, or `build` when no
previous agent was recorded. Selecting `architect` manually also opts in.

The plugin registers the `architect` agent (chat with it; it runs the team for
you), the hidden role subagents the plugin starts itself (`team-planner`,
`team-ideator-architecture`, `team-ideator-implementation`, `team-solver`,
`team-reviewer-architecture`, `team-reviewer-implementation`,
`team-repairer`, `team-judge`), and four tools:

| tool | what it does |
|---|---|
| `team_solve({ task, check?, scope?, rounds?, directFirst? })` | Runs the whole loop and returns the verdict, Check result, files changed, findings and the run folder. Blocks until the verdict. |
| `team_run({ run, step, feedback? })` | Runs one step of an existing run: `plan`, `reproduce`, `ideate`, `solve`, `review`, `repair`, `finalize`, `judge`, `verify`, `resume` (continue a stalled/failed run from its recorded phase). `feedback` is appended to `notes.md` and shown to the role. |
| `team_status({ run? })` | Shows one run's state (verdict, Check, review, judge, steps, cost), or lists recent runs. |
| `team_cancel({ run? })` | Interrupts active role sessions. |

## The loop

plan → baseline → [reproduce] → [direct solve → Check] → ideate (architecture ‖
implementation) → solve → Check → (review (architecture ‖ implementation) →
repair → Check)×rounds → [finalize → Check → review] → judge → verify. The run
is a resumable phase machine; `state.json` records the next phase before each
action, and `team_run step resume` continues a stalled run.

- **task.md** is the run's contract: Prompt (untouched), Deliverable, Check
  (one command that exits 0 when the work is right; `samples`;
  `judge`; add `reproduce` when the request describes wrong behaviour), Scope
  (backticked paths), Done when.
- **The Check is ground truth.** When it already fails on the tree as found,
  only failing tests the change makes fail count against it; fixing pre-existing
  failures counts for it; the same failure with no in-scope change is "did
  nothing"; the same failure with a real change in scope goes to the judge. A
  failed final Check is never reported as done.
- **A verdict needs affirmative evidence**: the judge's PASS, or a passing
  Check + review PASS + a deliverable on disk. A no-change run passes only when
  the judge says no change was needed. `none` (narration, failure, token cutoff)
  is never PASS.
- **One run mutates a working tree at a time** (worktree lock; a live owner is
  never displaced; the runs root must be physically inside the project): a
  second run waits for the tree and reloads state after acquiring it.
  `team_cancel` aborts a local run at once and writes a `cancel-request` file
  for every nonterminal run owned elsewhere (its watcher aborts it, whether it
  holds the lock, waits behind another run, or is running a manual step);
  cancelled runs stay cancelled, `resume` continues a stalled one from its
  recorded phase. A cancelled verify never restores files or marks done.
- **A timeout fails the Check** (never a judge decision), and a reproduction is
  proven only by a genuine executed non-zero exit (not a timeout, abort, signal
  or spawn failure). A token-cutoff (`finish: length`) turn is never accepted
  for any role.
- **Reviewers and judge** are separate fresh calls that see evidence, not the
  team's chat. The reviewers focus on architecture & design and on
  implementation details; either failing fails the review. The judge has seen
  none of the team's reasoning.
- **Keep-best:** every tree that passed the Check is saved as `best.patch`; if
  a later round breaks it, verify puts the last passing tree back.

## Rules for whoever calls the tools

- Pass the person's request as `task` in their own words, with any check they
  named. Do not invent requirements.
- Report the verdict the tool returned. A `FAIL` is reported as a failure, with
  the findings and the Check tail; never describe it as done.
- The roles never see the chat. Put what the person adds into `team_run`'s
  `feedback` or a new `team_solve`.
- A run folder lives in `.opencode/team-solve/<run>/` and is never part of the
  change: `task.md`, `plan.md`, `notes.md`, `proposal-architecture.md`,
  `proposal-implementation.md`, `repro`, `changes.diff`,
  `round-N-check.log`, `review.md`, `review-architecture.md`,
  `review-implementation.md`, `repair.md`, `verdict.md`, `state.json`.
