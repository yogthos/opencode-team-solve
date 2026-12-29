# opencode-team-solve

An OpenCode (V2) plugin: you chat with an **architect**, and the architect runs a
team of fresh-context roles on the work — a planner, two independent ideators
(architecture & design, implementation details), a solver, two reviewers
(architecture & design, implementation details), a repairer and a judge —
coordinated through an on-disk ledger, with the work checked before the run
passes.

The method is [GVS5H](https://github.com/slee-persis/GVS5H) (Lee, 2026):
ledger-based zero-shot self-orchestration — every role is the same model in a
fresh context, state lives in `plan.md` / `notes.md` / the diff, never in a
chat transcript. The engineering is [memdoor's team-solve
workflow](https://github.com/guregodevo/memdoor): a `task.md` the planner
settles (Prompt / Deliverable / **Check** / Scope / Done when), the Check as
ground truth, tool-less reviewers, a judge that saw none of the team's
reasoning, and "a step is done when its file is".

## Install

From a local checkout (what this repo is):

```bash
npm install
npm run build
```

Load it by adding the checkout directory to `plugins` in
`opencode.json(c)` (global or per project):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-team-solve"]
}
```

(or publish the package and use `opencode plugin opencode-team-solve`).
Load the plugin one way per location: a project-local shim (for example
`.opencode/plugins/team-solve.ts` re-exporting the built entry) combined with
a `plugins` entry for the same package registers the same plugin ID twice and
the second entry fails with "Duplicate plugin ID".

Then run `/teamsolve` to opt the current session in. The command switches that
session to the **architect** agent; run it again to restore your previous agent
(or `build` when there is no previous agent to restore). You can also select the
architect manually. Needs OpenCode >= 2.6.7 / `@opencode/plugin` 2.6.7 and Node >= 22.

## Using it

Once opted in, talk to the architect in plain language:

> architect, fix the failing test in pkg/auth; `go test ./pkg/auth/...` must pass

The architect calls `team_solve` with your request and reports the verdict: what
changed, what the Check showed, the findings on a failure, and the run folder.
It does not edit files itself (its `edit` and `subagent` tools are denied): the
work always goes through the team.

| tool | what it does |
|---|---|
| `team_solve({ task, check?, scope?, rounds?, directFirst? })` | Runs the whole loop and returns the verdict, Check result, files changed, findings and the run folder. Blocks until the verdict. |
| `team_run({ run, step, feedback? })` | One step of an existing run: `plan`, `reproduce`, `ideate`, `solve`, `review`, `repair`, `finalize`, `judge`, `verify`, `resume` (continue a stalled/failed run from its recorded phase). `feedback` is appended to `notes.md` and shown to the role. |
| `team_status({ run? })` | One run's state (verdict, Check, review, judge, steps, cost) or the recent runs. |
| `team_cancel({ run? })` | Interrupts active role sessions. |

### Headless automation

An external agent can opt in explicitly with `--agent architect`:

```bash
opencode run \
  --agent architect \
  --auto \
  --format json \
  'Fix the failing tests in pkg/auth. Check: go test ./pkg/auth/...'
```

`--auto` approves permissions that are not explicitly denied, which is generally
needed for unattended execution. The JSON event stream includes the architect's
final verdict.

An external agent using the OpenCode HTTP or client API can invoke the native
`/teamsolve` command before submitting its task:

```ts
await client.session.command({
  sessionID,
  name: "teamsolve",
  text: "",
});

await client.session.prompt({
  sessionID,
  text: task,
});
```

`opencode run` has no `--command` flag, so passing `/teamsolve` as its message
text does not invoke the command. Use `--agent architect` with the CLI, or
`session.command` through the API.

## The loop

```
plan → baseline → [reproduce] → [direct solve → check] → ideate (architecture ‖ implementation) → solve → check
     → (review (architecture ‖ implementation) → repair → check)* → [finalize → check → review] → judge → verify
```

The run is a resumable phase machine: `state.json` records the next phase before
each action, so a crashed or cancelled run resumes from where it stopped
(`team_run({ run, step: "resume" })`).

| role | tools | session | what it does |
|---|---|---|---|
| **architect** | read + shell, no edit, no subagent | you chat with it | turns your request into `team_solve`; reports the verdict honestly |
| **planner** | read/glob/grep + edit *inside the run folder only* | fresh child | fills `task.md`, writes `plan.md` (decomposition, 2–3 approaches) and `notes.md` (the ledger headings) |
| **architecture & design ideator** | none | fresh child, parallel with implementation ideator | one concrete proposal for the architecture and design: where the change belongs, structure, boundaries, interfaces, invariants, tradeoffs |
| **implementation ideator** | none | fresh child, parallel with architecture & design ideator | one concrete proposal for the implementation details: exact files and edits in order, algorithms, edge cases, failure modes, how the Check shows it |
| **solver** | full, minus `subagent` | fresh child | picks and records an approach in `notes.md`, does the work within Scope, runs the Check |
| **architecture & design reviewer** | none | fresh child, parallel with implementation reviewer | reads `task.md` + the diff + the Check log + the Scope report → focus on architecture and design → `verdict: PASS\|FAIL` + repair instructions |
| **implementation reviewer** | none | fresh child, parallel with architecture & design reviewer | reads the same evidence → focus on implementation details → `verdict: PASS\|FAIL` + repair instructions; either reviewer failing fails the review |
| **repairer** | full, minus `subagent` | fresh child per round | fixes what the review failed; round ≥ 2 says to switch approach if the Check keeps failing |
| **judge** | none | fresh child, saw none of the reasoning | decides fit to the Prompt: `verdict: PASS\|FAIL` |
| **reproducer** | full, minus `subagent` | fresh child (only when the Check says `reproduce`) | writes `<run>/repro`; the harness proves it fails on a clean copy of the tree as found |

Everything else is harness code, not model calls: the Check, the Scope report,
the baseline, the round budget, the no-progress guard, keep-best, the verdict.

### `task.md`: the contract

`plan` settles the template into:

- **Prompt** — your request, untouched (edits are put back);
- **Deliverable** — what the run leaves;
- **Check** — one command in backticks that exits 0 when the work is right, or
  `samples` (`tests/N.in` vs `.out`), or `judge` (nothing to run), plus
  `reproduce` when the request describes wrong behaviour;
- **Scope** — the files/directories the work may touch, in backticks;
- **Done when** — what the reviewers and the judge check, in the prompt's terms.

A section the planner left out or got wrong is filled safely (the Check from
the command your prompt names, else `judge`; the Scope from the paths your
prompt names, else `.`), so a run never stalls on its plan.

### The Check is ground truth

- The Check runs in the project root with a timeout (default 10 min).
- **Baseline**: the Check is first run on a clean copy of the base commit.
  When it already fails there, the run counts only what the change does to the
  failing tests (pytest, unittest/Django, go test logs):
  - tests the change makes fail → **FAIL**;
  - pre-existing failures the change fixes → **PASS**;
  - the same failures with no in-scope file changed → **FAIL** ("did nothing it
    can see");
  - the same failures but the change touched files in scope → **the judge
    decides**.
- **Scope report**: each changed file against Scope. A file outside it is
  flagged for the reviewer, never a hard failure; a new file beside a scoped
  existing file counts as inside.
- The final `verify` runs the Check again on the final tree. A failed final
  Check is never reported as done.

### Guards

- **Repair budget**: `rounds` repair rounds after the first solve (default 2,
  max 10); `0` means one solve and no repair. The count is tracked separately
  from the tree's round number.
- **No-progress**: a repair round that changes nothing stops the loop.
- **Finalize** (GVS5H): when the loop ends without a clean pass (budget spent,
  no progress, or a failed review), one fresh solver turn tries to produce the
  definitive deliverable; its tree is checked and reviewed once, then the judge
  decides.
- **Keep-best**: every tree that passed the Check is saved as `best.patch`; if a
  later round breaks it, `verify` puts the last passing tree back (rolling back
  to the pre-restore tree if the patch does not apply) and re-judges.
- **Verdict needs affirmative evidence**: a run passes only when the final
  Check did not fail and either the judge says PASS, or the Check passed with a
  review PASS and a deliverable on disk. A no-change run passes only on the
  judge's PASS ("no change was needed"). A review or judge that gave no valid
  verdict (narrated, failed, or was cut off at the token limit) counts as
  `none`, never as PASS.
- **Role outcomes**: a turn that ends `failed`/`unknown`, or any role cut off
  at the token limit (`finish: length`) — full-tool roles and the finalize turn
  included — is not accepted; the role is told what is missing and gets up to
  two more tries in the same session.
- **Targets**: a role is done when its file/target is. A role that cannot start
  is recorded and the loop carries on without it. Cost, tokens and duration are
  summed across all nudged turns.
- **One run mutates the working tree at a time**: `team_solve`, `team_run` and
  `resume` take a worktree lock under the runs root (owner file + heartbeat).
  A lock is stolen only when its owner process is known dead (or its owner
  file is unreadable and the heartbeat is stale) — a live owner is never
  displaced, even if its heartbeat expired, so two live owners cannot exist.
  A second run waits for the tree (cancellable), reloads persisted state after
  acquiring the lock, and so never attributes, mixes, resets or deletes another
  run's work. Run folders are allocated atomically, run ids cannot escape the
  runs root (lexically or through a symlink), and the runs root itself must
  physically live inside the project (a symlinked runs dir pointing elsewhere
  is refused before any ledger, lock or request is written).
- **Cancellation**: every active run owns an abort controller (keyed by the
  canonical project root plus the run id, so identical run ids under two
  project roots never share ownership), a watcher on `<run>/cancel-request`,
  and a combined signal that kills any Check process group. `team_cancel`
  aborts local runs at once (including a run waiting for the lock, a run
  starting a role session, and a manual step on a previously finished run —
  any execution persists status `running` until it ends) and interrupts their
  role sessions. Every nonterminal target gets a durable cancel-request — the
  run holding the lock, a run waiting behind another run, a manual step, or a
  stalled run — and the process that owns it watches that file and aborts; a
  run with no live lock holder is also marked cancelled directly. Cancellation
  commits `cancelled`/`FAIL` before clearing the request (a crash leaves one or
  the other, never neither). Every phase checks cancellation after its awaited
  turn and leaves the phase where it was, so a resume repeats that phase;
  `verify` checks cancellation before its Check, right after it, and before any
  keep-best restore — a cancelled verify never restores files or finishes
  `done`. A run persists status `running` *before* it waits for the tree, so a
  manual step waiting behind another run is nonterminal and cancellable from
  another process; a cancelled finish is always `cancelled`/`FAIL`, whatever
  verdict it had committed. Starting a manual step or resume retires the old
  verdict until verify commits a new one; a failed execution is always `FAIL`,
  and `resume` treats `phase: done` as success only when status is `done` and
  the verdict is `PASS` (otherwise there is nothing to resume). A cancellation
  that arrives after a manual step or driven run has already committed its
  final state (even `done`/`PASS`) still wins: the owned outcome check honors
  the abort signal and any durable cancel-request, sets and persists
  `cancelled`/`FAIL`, moves a `done` phase back to `verify`, and rebuilds the
  returned report from that final state — all inside the owned execution,
  before the working-tree lock is released, so a waiting run can never change
  the tree before the final change capture. The phase normalization lives in
  `terminalStatus` (the common finish path), so a cancellation landing between
  driver completion and `finish` never leaves a cancelled run at phase `done`. Ownership is registered inside one
  `try/finally`, so even a failure in the first state write releases it. An
  explicit `resume` or manual step clears a stale request.
- **Judged only when needed**: the judge is skipped when the Check passed, no
  repair ran, the review passed and a deliverable exists (or when `samples` are
  the Check). With no deliverable the judge must affirm that no change was
  needed.
- **Verdict parsing** is deterministic: `verdict: PASS|FAIL` in the first ten
  lines; a reply that narrates instead counts as `none`, not `FAIL`.
- **directFirst**: `team_solve` with `directFirst: true` (or plugin option)
  tries one solver turn before ideation; if the Check passes, the ideators are
  skipped.
- **GVS5H temperatures** by role: planner 0.3, ideators 0.4, solver/repairer/
  reviewers/judge 0.2 (disable with `temperatures: false`).

### Processes and the Check

- Check commands, samples and the reproduction run **asynchronously** in their
  own process group: a timeout or a cancellation kills the whole group (shell
  and children), not only the shell, and the event loop stays free to process
  cancellation. Samples compare stdout only and share one overall Check
  deadline (at most 10 s each).
- **Timeout is terminal**: a Check that times out fails the Check — it never
  enters the baseline comparison and never hands the decision to the judge.
- **Reproduction**: when the Check names `reproduce`, a fresh
  `team-reproducer` (read tools, writes only inside the run folder, plus a
  shell to run its script) writes `<run>/repro`; the harness runs it from the
  root of a clean copy of the base commit and requires a **genuine executed
  non-zero exit**, recorded as a positive integer. A timeout, abort, signal,
  missing interpreter or spawn failure proves nothing (`repro-baseline-status`
  is `none`, and the Check ignores anything that is not a positive integer),
  and exit 0 reproduces nothing; the reproducer is told and nudged, and if
  still unproven the Check runs without it. The reproducer's "did it touch the
  project" check compares the diff with the diff as it stood before it ran, so
  a manual `reproduce` step after solver changes is not rejected for those
  changes; any project change it did make through its shell is put back from
  the pre-reproducer diff before the loop continues — and if that restore
  fails the run stops `failed` right there, before any other role runs.
- **Baseline and Scope**: the Check first runs on a clean copy of the base
  commit. When it already fails there, only the failing tests the change makes
  fail count against it; pre-existing failures it fixes count for it; the same
  failures with no in-scope file changed mean the change did nothing; the same
  failures with a real change in scope leave the decision to the judge.
  "In scope" uses the same rule as the Scope report (a new file beside a scoped
  existing file counts as inside).

### What a run leaves

`.opencode/team-solve/<run-id>/` (the runs root writes a `*` `.gitignore`, and
the folder is excluded from every diff — it is never part of the change):

```
task.md plan.md notes.md context.md prompt.md
proposal-architecture.md proposal-implementation.md
repro (executable, when the Check says reproduce)  repro-baseline.log  repro-baseline-status.txt
changes.diff round-N-check.log round-N-status.txt round-0-check.log
review.md review-architecture.md review-implementation.md repair.md verdict.md verdict-line.txt
baseline-check.log test-output.log test-status.txt check-kind.txt
best.patch untracked-base.json untracked-base/<path>
state.json
```

`state.json` is the machine-readable record: status, next phase, round, repairs
run, every step with role/round/session id/status/duration/tokens/cost, the
Check, review, judge, best tree, verdict. It is written atomically (temp file +
rename), and phase transitions that move counters (`repair`, `finalize`) persist
the counters, the step record and the next phase in one write, so a crash
replays a turn at worst — it never double-counts a repair or skips a Check and
review. The base snapshot is complete only when `snapshot-complete` exists (it
is written last, after `base.txt` and `untracked-base.json`); a resume after a
half-initialized snapshot re-captures it, while a complete legacy snapshot
from before the marker existed is migrated (marked ready) and never recaptured
from the modified tree; a path-only legacy snapshot's `untracked-before.txt`
paths are migrated into the manifest as unknown-content exclusions, so
pre-existing untracked files are never reported as new work. Files that were already untracked
before the run are snapshotted (`untracked-base/`) with their content, mode
and symlink target, so edits, mode-only changes, retargeted symlinks and
deletions are reported as changes without claiming their original content as
new work; a broken symlink the run created is removed on reset. A
`cancel-request` file marks a cancellation not yet consumed by its owning
process.

Each role session is a child of the session that called the tool, visible in
the session tree; roles get their own agent ids (`team-solver`, …) and colors.
Cancelled or stalled runs show that state in `team_status`, which marks a
`running` run with no live execution as `stalled` and offers `resume`; resume
initializes the base snapshot if it is missing or incomplete.
The report's `Role sessions` count is the number of role sessions spawned, and
cost/tokens are summed across every nudged turn (including turns before a send
error).

## Configuration

Plugin options go in the object form in `opencode.json(c)`:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-team-solve",
      "options": {
        "runsDir": ".opencode/team-solve",
        "rounds": 2,
        "checkTimeoutMs": 600000,
        "roleTimeoutMs": 3600000,
        "directFirst": false,
        "temperatures": true,
        "model": "anthropic/claude-sonnet-5-5"
      }
    }
  ]
}
```

- `runsDir` — where run folders live, relative to the project (must stay inside it).
- `rounds` — repair rounds after the first solve (0–10).
- `checkTimeoutMs`, `roleTimeoutMs` — wall clocks for one Check / one role turn.
- `directFirst` — default for the `directFirst` tool argument.
- `temperatures` — set the per-role temperatures on model requests.
- `model` — `provider/model[#variant]` for every role. Unset: each role
  session uses the architect session's model (one model, many fresh contexts).

## What came from where

- **GVS5H** (the paper and `escalation/multiagent.py`): same model in fresh
  contexts, the ledger (`plan.md`, `notes.md`), the manager/worker control flow
  turned into harness logic, per-role temperatures, the round budget and
  no-progress guard, the Check overriding "done", the review-instructions →
  single fresh repair worker hand-off, and the paper's two named fixes:
  switch-approach instructions after repeated failure and verification instead
  of trust.
- **memdoor team-solve**: the prompt-based `task.md` contract (Prompt /
  Deliverable / Check / Scope / Done when), baseline-aware Check,
  tool-less ideators/reviewers/judge, the judge that saw none of the reasoning,
  `verdict:` parsing, the Scope report, targets ("a step is done when its file
  is"), the single-repair-round shape (made configurable here), keeping the last
  passing tree, and single-call-first (`directFirst`).
- **Plugged in here**: roles as hidden OpenCode subagents with permission-level
  guarantees (tool-less roles literally have no tools), the loop and verdict as
  plugin code (no cross-session mesh), child sessions under the architect,
  model inheritance from the calling session, self-gitignored run folders, and
  a baseline rule that counts fixed pre-existing failures as progress instead
  of passing "same failures" silently.

## Development

```bash
npm install
npm test            # vitest: pure modules + real temp git repos + scripted session runtime
npm run coverage    # 90% floor on lines, functions, statements; 80% on branches
npm run typecheck
npm run build       # dist/plugin/team-solve.js + dist/team/*.js
bash scripts/check-spdx.sh && bash scripts/check-console.sh && bash scripts/check-todo-publish.sh
```

Layout: `src/team/` — `loop.ts` (the steps and the loop), `runtime.ts` (role →
child session), `check.ts` (Check, baseline, failure-log parsing), `snapshot.ts`
(git base, diff, patches, clean tree), `scope.ts`, `context.ts`, `task.ts`,
`verdict.ts`, `texts.ts`, `ledger.ts`, `prompts.ts`, `roles.ts`, `options.ts`,
`tools.ts`; `plugin/team-solve.ts` wires agents, tools, skill and temperatures
into OpenCode; `tests/` covers each module and the loop end to end against a
scripted runtime.

## License

MIT. The method is GVS5H (Lee, 2026); the workflow engineering is memdoor's
team-solve (MIT). This plugin is an independent implementation for OpenCode.
