---
name: team-solve
description: Run a task through the team-solve team — an architect, a planner, two independent ideators, a solver, a reviewer, a repairer and a judge — each in a fresh context, coordinated through a run ledger, with the work checked before it passes.
---

# team-solve

The plugin registers the `architect` agent (chat with it; it runs the team for
you), the hidden role subagents the plugin starts itself (`team-planner`,
`team-ideator-a`, `team-ideator-b`, `team-solver`, `team-reviewer`,
`team-repairer`, `team-judge`), and four tools:

| tool | what it does |
|---|---|
| `team_solve({ task, check?, scope?, rounds?, directFirst? })` | Runs the whole loop and returns the verdict, Check result, files changed, findings and the run folder. Blocks until the verdict. |
| `team_run({ run, step, feedback? })` | Runs one step of an existing run: `plan`, `ideate`, `solve`, `review`, `repair`, `judge`, `verify`. `feedback` is appended to `notes.md` and shown to the role. |
| `team_status({ run? })` | Shows one run's state (verdict, Check, review, judge, steps, cost), or lists recent runs. |
| `team_cancel({ run? })` | Interrupts active role sessions. |

## The loop

plan → settle → baseline → ideate A ‖ B → solve → Check → (review → repair →
Check)×rounds → judge → verify.

- **task.md** is the run's contract: Prompt (untouched), Deliverable, Check
  (one command that exits 0 when the work is right; `samples`;
  `judge`; add `reproduce` when the request describes wrong behaviour), Scope
  (backticked paths), Done when.
- **The Check is ground truth.** When it already fails on the tree as found,
  only failing tests the change adds count against it; fixing pre-existing
  failures counts for it; the same failure with a real change in scope goes to
  the judge. A failed final Check is never reported as done.
- **Reviewer and judge** are separate fresh calls that see evidence, not the
  team's chat. The judge has seen none of the team's reasoning.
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
  change: `task.md`, `plan.md`, `notes.md`, `proposal-a.md`, `proposal-b.md`,
  `changes.diff`, `round-N-check.log`, `review.md`, `repair.md`, `verdict.md`,
  `state.json`.
