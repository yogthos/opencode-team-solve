// SPDX-License-Identifier: MIT
// Regression tests for the fourth review: waiting manual work is nonterminal
// for remote cancellation, cancelled finish always yields FAIL, reproducer
// cleanup failure stops the run, runs-root validation happens before any
// directory is created, and legacy snapshots migrate instead of recapturing.
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/team/git.js";
import { createRun, listRuns, openRun } from "../src/team/ledger.js";
import { cancelRun, runStep, solveTask, terminalStatus, type TeamEnv } from "../src/team/loop.js";
import { DEFAULT_OPTIONS, type TeamSolveOptions } from "../src/team/options.js";
import type { RoleRuntime, RoleStartRequest, RoleTurnResult } from "../src/team/runtime.js";
import { captureBase } from "../src/team/snapshot.js";

const RUNS = ".opencode/team-solve";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ts-r4-"));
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

const PASS_REVIEW: Handler = () => "verdict: PASS\nall lines of Done when hold";

function writeOk(_p: string, c: { cwd: string; runDir: string }): string {
  writeFileSync(join(c.cwd, "solution.txt"), "ok");
  writeFileSync(join(c.runDir, "repair.md"), "wrote solution.txt\n");
  return "done";
}

function happyHandlers(rt: Rt): void {
  rt.handlers["team-planner"] = planner();
  rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
  rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
  rt.handlers["team-solver"] = writeOk;
  rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
  rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}

function holdLockWithForeignOwner(cwd: string, runId: string): void {
  mkdirSync(join(cwd, RUNS, ".lock"), { recursive: true });
  writeFileSync(join(cwd, RUNS, ".lock", "owner.json"), JSON.stringify({ run: runId, pid: 1, at: Date.now() }));
  writeFileSync(join(cwd, RUNS, ".lock", "heartbeat"), String(Date.now()));
}

describe("waiting manual work is cancellable from another process", () => {
  it("a manual step on a completed run persists status running while it waits for the tree", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    happyHandlers(rt);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(openRun(cwd, RUNS, res.run).state.status).toBe("done");

    holdLockWithForeignOwner(cwd, "holder-elsewhere");
    try {
      const pending = runStep(makeEnv(cwd, rt), { run: res.run, step: "review" });
      await waitFor(() => openRun(cwd, RUNS, res.run).state.status === "running");
      // a remote canceller sees a nonterminal run: the request is written and the run is marked
      const msg = await cancelRun(makeEnv(cwd, rt), res.run);
      expect(msg).not.toBe("No active role sessions to interrupt.");
      expect(existsSync(join(cwd, RUNS, res.run, "cancel-request"))).toBe(true);
      const out = await pending;
      expect(out.ok).toBe(false);
      expect(out.report).toContain("team-solve CANCELLED");
      const state = openRun(cwd, RUNS, res.run).state;
      expect(state.status).toBe("cancelled");
      expect(state.verdict).toBe("FAIL");
    } finally {
      rmSync(join(cwd, RUNS, ".lock"), { recursive: true, force: true });
    }
  });

  it("cancelRun writes a request for a running-while-waiting run even if its state once said done", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    const res = await (async () => {
      installCheckScript(cwd);
      happyHandlers(rt);
      rt.handlers["team-planner"] = planner("`bash check.sh`");
      return solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    })();
    // simulate another process' waiting manual execution: status running, lock held elsewhere
    const statePath = join(res.dir, "state.json");
    const st = JSON.parse(readFileSync(statePath, "utf8"));
    st.status = "running";
    st.phase = "review";
    writeFileSync(statePath, JSON.stringify(st, null, 2));
    holdLockWithForeignOwner(cwd, "holder-elsewhere");
    try {
      const msg = await cancelRun(makeEnv(cwd, rt), res.run);
      expect(msg).toContain("left a cancel request for 1 run(s)");
      expect(existsSync(join(cwd, RUNS, res.run, "cancel-request"))).toBe(true);
      expect(openRun(cwd, RUNS, res.run).state.status).toBe("cancelled");
    } finally {
      rmSync(join(cwd, RUNS, ".lock"), { recursive: true, force: true });
    }
  });
});

describe("terminal status", () => {
  it("a cancelled finish is always FAIL, even if a PASS verdict was committed before cancellation", () => {
    const base = { version: 1, plugin: "x", id: "r", createdAt: "", updatedAt: "", prompt: "", status: "done", options: DEFAULT_OPTIONS, steps: [] };
    const state = { ...base, verdict: "PASS" as const };
    terminalStatus(state as never, true);
    expect(state.status).toBe("cancelled");
    expect(state.verdict).toBe("FAIL");
    // and an uncancelled finish keeps the committed PASS
    const kept = { ...base, verdict: "PASS" as const };
    terminalStatus(kept as never, false);
    expect(kept.status).toBe("done");
    expect(kept.verdict).toBe("PASS");
    // failure is preserved and still gets a verdict
    const failed = { ...base, status: "failed", verdict: undefined };
    terminalStatus(failed as never, false);
    expect(failed.status).toBe("failed");
    expect(failed.verdict).toBe("FAIL");
  });
});

describe("reproducer cleanup failure stops the run", () => {
  it("fatal when the project cannot be restored: no other role runs", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh` and reproduce");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-reproducer"] = (_p, { runDir, cwd: project }) => {
      writeFileSync(join(project, "junk.txt"), "contamination\n");
      // destroy the repository so the harness cannot restore the project
      rmSync(join(project, ".git"), { recursive: true, force: true });
      const repro = join(runDir, "repro");
      writeFileSync(repro, "#!/usr/bin/env bash\nexit 1\n");
      chmodSync(repro, 0o755);
      return "wrote repro";
    };
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(res.status).toBe("failed");
    expect(res.verdict).toBe("FAIL");
    expect(res.report).toContain("could not be put back");
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.status).toBe("failed");
    expect(state.phase).toBe("reproduce");
    expect(state.steps.some((s) => s.step === "reproduce-cleanup" && s.status === "failed")).toBe(true);
    // the loop stopped: no ideation, no solver, no review
    expect(rt.callsTo("team-ideator-architecture")).toHaveLength(0);
    expect(rt.callsTo("team-solver")).toHaveLength(0);
    expect(rt.callsTo("team-reviewer-architecture")).toHaveLength(0);
  });
});

describe("runs root validation happens before creation", () => {
  it("rejects a symlinked parent with a nonexistent leaf without creating anything outside", () => {
    const cwd = repo();
    const outside = mkdtempSync(join(tmpdir(), "ts-outside-"));
    dirs.push(outside);
    symlinkSync(outside, join(cwd, "ext"));
    expect(() =>
      createRun({ cwd, runsDirRel: "ext/newleaf", prompt: "escape", options: { rounds: 0, directFirst: false, checkTimeoutMs: 5000 } })
    ).toThrow(/resolves outside the project/);
    expect(existsSync(join(outside, "newleaf"))).toBe(false);
  });
});

describe("legacy snapshot migration", () => {
  it("treats a complete legacy snapshot (no marker) as ready instead of recapturing the modified tree", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    happyHandlers(rt);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    rt.handlers["team-judge"] = () => "verdict: PASS\nok";
    const run = createRun({
      cwd,
      runsDirRel: RUNS,
      prompt: "task",
      options: { rounds: 1, directFirst: false, checkTimeoutMs: 15_000 },
      capture: false,
    });
    captureBase(cwd, run.dir, RUNS);
    const legacyBase = readFileSync(join(run.dir, "base.txt"), "utf8");
    // make it look like a run from before the completion marker existed
    rmSync(join(run.dir, "snapshot-complete"));
    // the run's edit is already in the tree (as after a solver turn)
    writeFileSync(join(cwd, "solution.txt"), "ok");
    writeFileSync(
      join(run.dir, "task.md"),
      `# Task\n\n## Prompt\n\ntask\n\n## Deliverable\n\nchanges\n\n## Check\n\n\`bash check.sh\`\n\n## Scope\n\n\`.\`\n\n## Done when\n\nsolution.txt is ok.\n`
    );
    writeFileSync(join(run.dir, "plan.md"), "# Plan\n");
    writeFileSync(join(run.dir, "notes.md"), "# Notes\n");
    run.state.phase = "review";
    run.state.round = 1;
    run.state.check = { kind: "command", status: 0, round: 1 };
    run.state.status = "stalled";
    run.ledger.saveState(run.state);
    const out = await (await import("../src/team/loop.js")).resumeRun(makeEnv(cwd, rt), run.id);
    expect(out.ok).toBe(true);
    // the original base is untouched and the run's edit is still reported as its change
    expect(readFileSync(join(run.dir, "base.txt"), "utf8")).toBe(legacyBase);
    expect(out.report).toContain("Files changed: solution.txt");
    expect(existsSync(join(run.dir, "snapshot-complete"))).toBe(true);
  });
});
