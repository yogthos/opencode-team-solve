# opencode-team-solve

An OpenCode (V2) plugin: you chat with an **architect**, and the architect runs a
team of fresh-context roles on the work — a planner, two independent ideators, a
solver, a reviewer, a repairer and a judge — coordinated through an on-disk
ledger, with the work checked before the run passes.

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

Load it in one of two ways:

- **Project-local**: the shim in `.opencode/plugins/team-solve.ts` loads the
  built plugin automatically for this project.
- **Global or any project**: add the directory to `plugins` in
  `opencode.json(c)`:

  ```jsonc
  {
    "$schema": "https://opencode.ai/config.json",
    "plugins": ["/absolute/path/to/opencode-team-solve"],
    "default_agent": "architect"
  }
  ```

  (or publish the package and use `opencode plugin opencode-team-solve`).

Then pick the **architect** agent (or set `default_agent` as above) and talk to
it. Needs OpenCode >= 2.6.7 / `@opencode/plugin` 2.6.7 and Node >= 22.

## Using it

Talk to the architect in plain language:

> architect, fix the failing test in pkg/auth; `go test ./pkg/auth/...` must pass

The architect calls `team_solve` with your request and reports the verdict: what
changed, what the Check showed, the findings on a failure, and the run folder.
It does not edit files itself (its `edit` and `subagent` tools are denied): the
work always goes through the team.

| tool | what it does |
|---|---|
| `team_solve({ task, check?, scope?, rounds?, directFirst? })` | Runs the whole loop and returns the verdict, Check result, files changed, findings and the run folder. Blocks until the verdict. |
| `team_run({ run, step, feedback? })` | One step of an existing run: `plan`, `ideate`, `solve`, `review`, `repair`, `judge`, `verify`. `feedback` is appended to `notes.md` and shown to the role. |
| `team_status({ run? })` | One run's state (verdict, Check, review, judge, steps, cost) or the recent runs. |
| `team_cancel({ run? })` | Interrupts active role sessions. |

## The loop

```
plan → settle → baseline → ideate A ‖ B → solve → check → (review → repair → check)* → judge → verify
```

| role | tools | session | what it does |
|---|---|---|---|
| **architect** | read + shell, no edit, no subagent | you chat with it | turns your request into `team_solve`; reports the verdict honestly |
| **planner** | read/glob/grep + edit *inside the run folder only* | fresh child | fills `task.md`, writes `plan.md` (decomposition, 2–3 approaches) and `notes.md` (the ledger headings) |
| **ideator A** | none | fresh child, parallel with B | one concrete proposal: the most direct approach that meets every line of Done when |
| **ideator B** | none | fresh child, parallel with A | an alternative from a different family, with tradeoffs |
| **solver** | full, minus `subagent` | fresh child | picks and records an approach in `notes.md`, does the work within Scope, runs the Check |
| **reviewer** | none | fresh child | reads `task.md` + the diff + the Check log + the Scope report → `verdict: PASS\|FAIL` + repair instructions |
| **repairer** | full, minus `subagent` | fresh child per round | fixes what the review failed; round ≥ 2 says to switch approach if the Check keeps failing |
| **judge** | none | fresh child, saw none of the reasoning | decides fit to the Prompt: `verdict: PASS\|FAIL` |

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
- **Done when** — what the reviewer and the judge check, in the prompt's terms.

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

- **Round budget**: `rounds` repair rounds (default 2, max 10); `0` means one
  solve and no repair.
- **No-progress**: a repair round that changes nothing stops the loop.
- **Keep-best**: every tree that passed the Check is saved as `best.patch`; if a
  later round breaks it, `verify` puts the last passing tree back and re-judges.
- **Targets**: a role is done when its file/target is. A turn that ends without
  it is told what is missing ("not done: …") and gets up to two more tries in
  the same session. A role that cannot start is recorded and the loop carries
  on without it.
- **Judged only when needed**: the judge is skipped when the Check passed, no
  repair ran and the review passed (or when `samples` are the Check).
- **Verdict parsing** is deterministic: `verdict: PASS|FAIL` in the first ten
  lines; a reply that narrates instead counts as `none`, not `FAIL`.
- **directFirst**: `team_solve` with `directFirst: true` (or plugin option)
  tries one solver turn before ideation; if the Check passes, the ideators and
  the judge are skipped.
- **GVS5H temperatures** by role: planner 0.3, ideators 0.4, solver/repairer/
  reviewer/judge 0.2 (disable with `temperatures: false`).

### What a run leaves

`.opencode/team-solve/<run-id>/` (the runs root writes a `*` `.gitignore`, and
the folder is excluded from every diff — it is never part of the change):

```
task.md plan.md notes.md context.md
proposal-a.md proposal-b.md
changes.diff round-N-check.log round-N-status.txt
review.md repair.md verdict.md verdict-line.txt
baseline-check.log test-output.log test-status.txt check-kind.txt
best.patch state.json
```

`state.json` is the machine-readable record: every step with role, round,
session id, status, duration, tokens and cost; the Check; review; judge; best
tree; verdict. Each role session is a child of the session that called the
tool, visible in the session tree; roles get their own agent ids (`team-solver`,
…) and colors.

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
  tool-less ideators/reviewer/judge, the judge that saw none of the reasoning,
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
