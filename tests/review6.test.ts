// SPDX-License-Identifier: MIT
// Regression tests for the sixth review: cancellation arriving after a manual
// (or driven) step has already committed its final state must still yield
// cancelled/FAIL everywhere — ok flag, report, persisted state, phase, verdict.
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/team/git.js";
import { Ledger, listRuns, openRun } from "../src/team/ledger.js";
import { cancelRun, runStep, solveTask, type TeamEnv } from "../src/team/loop.js";
import { DEFAULT_OPTIONS, type TeamSolveOptions } from "../src/team/options.js";
import type { RoleRuntime, RoleStartRequest, RoleTurnResult } from "../src/team/runtime.js";

const RUNS = ".opencode/team-solve";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ts-r6-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, "README.md"), "# demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

function installCheckScript(cwd: string): void {
  writeFileSync(
    join(cwd, "check.sh"),
    `#!/usr/bin/env bash
if [ -f solution.txt ] && ! grep -qx ok solution.txt; then
  echo "FAILED tests/test_solution.py::test_ok - solution.txt is not ok"
  echo "1 failed in 0.1s"
  exit 1
fi
echo "1 passed in 0.1s"
exit 0
`
  );
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", "check script"]);
}

type Handler = (prompt: string, c: { cwd: string; runDir: string; runId: string; turn: number }) => string | Promise<string>;

class Rt implements RoleRuntime {
  handlers: Record<string, Handler> = {};
  private sessions = new Map<string, { agent: string; turns: number; runId: string }>();
  private n = 0;
  constructor(private cwd: string) {}

  private runIdOf(prompt: string): string {
    const m = /\.opencode\/team-solve\/([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(prompt);
    return m ? m[1] : "";
  }

  async start(req: RoleStartRequest): Promise<{ sessionID: string }> {
    const id = `ses_${++this.n}`;
    this.sessions.set(id, { agent: req.agent, turns: 0, runId: "" });
    return { sessionID: id };
  }

  async send(sessionID: string, text: string): Promise<RoleTurnResult> {
    const s = this.sessions.get(sessionID);
    if (!s) throw new Error(`unknown session ${sessionID}`);
    s.turns++;
    const runId = this.runIdOf(text) || s.runId;
    if (!s.runId && runId) s.runId = runId;
    const h = this.handlers[s.agent];
    const r = h ? await h(text, { cwd: this.cwd, runDir: join(this.cwd, RUNS, runId), runId, turn: s.turns }) : "";
    return { sessionID, text: r, outcome: "succeeded", durationMs: 1, cost: 0.01 };
  }

  async interrupt() {}
}

function makeEnv(cwd: string, runtime: RoleRuntime, overrides: Partial<TeamSolveOptions> = {}): TeamEnv {
  return {
    cwd,
    runsDirRel: RUNS,
    options: { ...DEFAULT_OPTIONS, rounds: 2, checkTimeoutMs: 15_000, roleTimeoutMs: 30_000, ...overrides },
    runtime,
    parentSessionID: "parent",
  };
}

function planner(check = "`test -f solution.txt`"): Handler {
  return (_prompt, { runDir }) => {
    const prompt = readFileSync(join(runDir, "prompt.md"), "utf8").replace(/^## /gm, "### ");
    writeFileSync(
      join(runDir, "task.md"),
      `# Task\n\n## Prompt\n\n${prompt}\n\n## Deliverable\n\nchanges to this tree\n\n## Check\n\n${check}\n\n## Scope\n\n\`.\`\n\n## Done when\n\nsolution.txt exists with ok.\n`
    );
    writeFileSync(join(runDir, "plan.md"), "# Plan\n\nWrite solution.txt.\n");
    writeFileSync(join(runDir, "notes.md"), "# Notes\n\n## Proposal (architecture & design)\n\n## Proposal (implementation)\n\n## Solver decision\n\n## Review\n\n## Repair\n\n## Judge\n");
    return "filled task.md, plan.md, notes.md";
  };
}

function happy(rt: Rt): void {
  rt.handlers["team-planner"] = planner("`bash check.sh`");
  rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
  rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
  rt.handlers["team-solver"] = (_p, c) => {
    writeFileSync(join(c.cwd, "solution.txt"), "ok");
    return "done";
  };
  rt.handlers["team-reviewer-architecture"] = () => "verdict: PASS\nall lines hold";
  rt.handlers["team-reviewer-implementation"] = () => "verdict: PASS\nall lines hold";
}

// Fires `onMatch` right after the first saveState whose state matches `pred`.
function armSaveStateSpy(pred: (s: Record<string, unknown>) => boolean, onMatch: () => void): () => boolean {
  const orig = Ledger.prototype.saveState;
  let fired = false;
  vi.spyOn(Ledger.prototype, "saveState").mockImplementation(function (this: Ledger, state: never) {
    orig.call(this, state);
    if (pred(state as unknown as Record<string, unknown>)) {
      fired = true;
      onMatch();
    }
  } as never);
  return () => fired;
}

async function passingRun() {
  const cwd = repo();
  installCheckScript(cwd);
  const rt = new Rt(cwd);
  happy(rt);
  const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
  expect(res.verdict).toBe("PASS");
  return { cwd, rt, runId: res.run, dir: res.dir };
}

describe("late cancellation after a successful manual step", () => {
  it("manual verify that commits PASS then is cancelled: ok, report, status, phase and verdict all agree", async () => {
    const { cwd, rt, runId, dir } = await passingRun();
    const fired = armSaveStateSpy(
      (s) => s.status === "done" && s.phase === "done" && s.verdict === "PASS",
      () => {
        void cancelRun(makeEnv(cwd, rt), runId);
      }
    );
    const out = await runStep(makeEnv(cwd, rt), { run: runId, step: "verify" });
    vi.restoreAllMocks();
    expect(fired()).toBe(true);
    expect(out.ok).toBe(false);
    expect(out.report).toContain("team-solve CANCELLED");
    expect(out.report).not.toContain("verdict: PASS");
    const state = openRun(cwd, RUNS, runId).state;
    expect(state.status).toBe("cancelled");
    expect(state.verdict).toBe("FAIL");
    expect(state.phase).toBe("verify");
    expect(state.phase).not.toBe("done");
    expect(existsSync(join(dir, "cancel-request"))).toBe(false);
  });

  it("a durable cancel-request written as the step finishes is honoured even before a watcher poll", async () => {
    const { cwd, rt, runId, dir } = await passingRun();
    const fired = armSaveStateSpy(
      (s) => s.status === "done" && s.phase === "done" && s.verdict === "PASS",
      () => {
        writeFileSync(join(dir, "cancel-request"), "remote\n");
      }
    );
    const out = await runStep(makeEnv(cwd, rt), { run: runId, step: "verify" });
    vi.restoreAllMocks();
    expect(fired()).toBe(true);
    expect(out.ok).toBe(false);
    expect(out.report).toContain("team-solve CANCELLED");
    const state = openRun(cwd, RUNS, runId).state;
    expect(state.status).toBe("cancelled");
    expect(state.verdict).toBe("FAIL");
    expect(state.phase).toBe("verify");
    expect(existsSync(join(dir, "cancel-request"))).toBe(false);
  });

  it("a nonterminal manual step cancelled as it finishes does not stay stalled", async () => {
    const { cwd, rt, runId } = await passingRun();
    const fired = armSaveStateSpy(
      (s) => s.status === "stalled",
      () => {
        void cancelRun(makeEnv(cwd, rt), runId);
      }
    );
    const out = await runStep(makeEnv(cwd, rt), { run: runId, step: "review" });
    vi.restoreAllMocks();
    expect(fired()).toBe(true);
    expect(out.ok).toBe(false);
    expect(out.report).toContain("team-solve CANCELLED");
    const state = openRun(cwd, RUNS, runId).state;
    expect(state.status).toBe("cancelled");
    expect(state.verdict).toBe("FAIL");
    expect(state.phase).not.toBe("done");
  });

  it("a driven solve cancelled right as finish persists PASS ends cancelled/FAIL", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    happy(rt);
    // first matching save is drive's done-branch status flip; the second is
    // finish() committing done/PASS — cancel exactly then
    let matches = 0;
    const fired = armSaveStateSpy(
      (s) => s.status === "done" && s.phase === "done" && s.verdict === "PASS",
      () => {
        matches++;
        if (matches === 2) {
          const id = listRuns(cwd, RUNS)[0];
          void cancelRun(makeEnv(cwd, rt), id);
        }
      }
    );
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    vi.restoreAllMocks();
    expect(fired()).toBe(true);
    expect(matches).toBe(2);
    expect(res.status).toBe("cancelled");
    expect(res.verdict).toBe("FAIL");
    expect(res.cancelled).toBe(true);
    expect(res.report).toContain("team-solve CANCELLED");
    expect(res.report).not.toContain("team-solve PASS");
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.status).toBe("cancelled");
    expect(state.verdict).toBe("FAIL");
    expect(state.phase).toBe("verify");
  });
});
