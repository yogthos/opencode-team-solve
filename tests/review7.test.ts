// SPDX-License-Identifier: MIT
// Regression tests for the seventh review: a cancelled run's phase is
// normalized out of "done" in the common terminal path, and late terminal
// correction + final change capture happen while the working-tree lock is
// still held (a waiting run cannot leak its changes into the cancelled result).
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/team/git.js";
import { Ledger, listRuns, openRun } from "../src/team/ledger.js";
import { cancelRun, solveTask, terminalStatus, type TeamEnv } from "../src/team/loop.js";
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
  const dir = mkdtempSync(join(tmpdir(), "ts-r7-"));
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
  calls: Array<{ agent: string; prompt: string; sessionID: string; runId: string }> = [];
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
    this.calls.push({ agent: s.agent, prompt: text, sessionID, runId });
    const h = this.handlers[s.agent];
    const r = h ? await h(text, { cwd: this.cwd, runDir: join(this.cwd, RUNS, runId), runId, turn: s.turns }) : "";
    return { sessionID, text: r, outcome: "succeeded", durationMs: 1, cost: 0.01 };
  }

  async interrupt() {}

  callsTo(agent: string) {
    return this.calls.filter((c) => c.agent === agent);
  }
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

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("cancelled done-phase normalization", () => {
  it("terminalStatus moves a cancelled done phase back to verify", () => {
    const base = {
      version: 1,
      plugin: "x",
      id: "r",
      createdAt: "",
      updatedAt: "",
      prompt: "",
      status: "done",
      phase: "done",
      verdict: "PASS",
      options: DEFAULT_OPTIONS,
      steps: [],
    };
    terminalStatus(base as never, true);
    expect(base.status).toBe("cancelled");
    expect(base.verdict).toBe("FAIL");
    expect(base.phase).toBe("verify");
  });

  it("cancellation on the driver's first done/PASS write (before finish) leaves phase verify, not done", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    happy(rt);
    const orig = Ledger.prototype.saveState;
    let doneWrites = 0;
    let cancelled = false;
    vi.spyOn(Ledger.prototype, "saveState").mockImplementation(function (this: Ledger, state: never) {
      orig.call(this, state);
      const s = state as unknown as Record<string, unknown>;
      if (s.status === "done" && s.phase === "done" && s.verdict === "PASS") {
        doneWrites++;
        if (!cancelled) {
          cancelled = true;
          const id = listRuns(cwd, RUNS)[0];
          void cancelRun(makeEnv(cwd, rt), id);
        }
      }
    } as never);
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    vi.restoreAllMocks();
    expect(cancelled).toBe(true);
    expect(doneWrites).toBe(1); // cancelled on the driver's write, before finish's own write
    expect(res.status).toBe("cancelled");
    expect(res.verdict).toBe("FAIL");
    expect(res.cancelled).toBe(true);
    expect(res.report).toContain("team-solve CANCELLED");
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.status).toBe("cancelled");
    expect(state.verdict).toBe("FAIL");
    expect(state.phase).toBe("verify");
    expect(state.phase).not.toBe("done");
  });
});

describe("late correction and change capture happen under the lock", () => {
  it("a waiting run's tree changes never leak into the cancelled run's result", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    const plannerFor: Handler = (_prompt, { runDir }) => {
      const prompt = readFileSync(join(runDir, "prompt.md"), "utf8");
      const file = prompt.includes("alpha") ? "alpha.txt" : "beta.txt";
      const body = prompt.replace(/^## /gm, "### ");
      writeFileSync(
        join(runDir, "task.md"),
        `# Task\n\n## Prompt\n\n${body}\n\n## Deliverable\n\nchanges to this tree\n\n## Check\n\n\`test -f ${file}\`\n\n## Scope\n\n\`${file}\`\n\n## Done when\n\n${file} exists.\n`
      );
      writeFileSync(join(runDir, "plan.md"), "# Plan\n");
      writeFileSync(join(runDir, "notes.md"), "# Notes\n");
      return "planned";
    };
    rt.handlers["team-planner"] = plannerFor;
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = async (_p, c) => {
      const prompt = readFileSync(join(c.runDir, "prompt.md"), "utf8");
      const file = prompt.includes("alpha") ? "alpha.txt" : "beta.txt";
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(join(c.cwd, file), "ok\n");
      return "done";
    };
    rt.handlers["team-reviewer-architecture"] = () => "verdict: PASS\nok";
    rt.handlers["team-reviewer-implementation"] = () => "verdict: PASS\nok";

    const envA = makeEnv(cwd, rt);
    const envB = makeEnv(cwd, rt);
    let lockHeldAtCancelWrite: boolean | null = null;
    let betaAtCancelWrite: boolean | null = null;
    let cancelFired = false;
    const orig = Ledger.prototype.saveState;
    vi.spyOn(Ledger.prototype, "saveState").mockImplementation(function (this: Ledger, state: never) {
      orig.call(this, state);
      const s = state as unknown as Record<string, unknown>;
      const id = String(s.id ?? "");
      if (!cancelFired && id.includes("alpha") && s.status === "done" && s.phase === "done" && s.verdict === "PASS") {
        cancelFired = true;
        void cancelRun(envA, id);
      }
      if (id.includes("alpha") && s.status === "cancelled" && s.verdict === "FAIL" && s.phase === "verify" && lockHeldAtCancelWrite === null) {
        // the cancelled state is written inside the owned settle, before the lock is released
        lockHeldAtCancelWrite = existsSync(join(cwd, RUNS, ".lock"));
        betaAtCancelWrite = existsSync(join(cwd, "beta.txt"));
      }
    } as never);

    const pendingA = solveTask(envA, { task: "alpha task: create alpha.txt", rounds: 0 });
    await waitFor(() => rt.callsTo("team-solver").some((c) => c.prompt.includes("alpha")));
    const pendingB = solveTask(envB, { task: "beta task: create beta.txt", rounds: 0 });
    await waitFor(() => listRuns(cwd, RUNS).length === 2);
    const [a, b] = await Promise.all([pendingA, pendingB]);
    vi.restoreAllMocks();

    expect(cancelFired).toBe(true);
    expect(lockHeldAtCancelWrite).toBe(true);
    expect(betaAtCancelWrite).toBe(false);
    expect(a.status).toBe("cancelled");
    expect(a.verdict).toBe("FAIL");
    expect(a.files).toEqual(["alpha.txt"]);
    expect(a.report).toContain("team-solve CANCELLED");
    expect(a.report).not.toContain("beta.txt");
    const stateA = openRun(cwd, RUNS, a.run).state;
    expect(stateA.phase).toBe("verify");
    // the waiting run ran after the lock was released, untouched by the cancellation
    expect(b.verdict).toBe("PASS");
    expect(b.files).toEqual(["beta.txt"]);
  });
});
