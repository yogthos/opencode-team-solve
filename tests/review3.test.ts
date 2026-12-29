// SPDX-License-Identifier: MIT
// Regression tests for the third review: cancellation during verify, remote
// cancellation of waiting/manual runs, project-scoped ownership, snapshot
// readiness, symlinked runs roots, reproducer contamination cleanup, and
// persistence-boundary invariants.
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/team/git.js";
import { createRun, listRuns, openRun } from "../src/team/ledger.js";
import { cancelRun, isActiveRun, resumeRun, runStep, solveTask, type TeamEnv } from "../src/team/loop.js";
import { DEFAULT_OPTIONS, parseOptions, type TeamSolveOptions } from "../src/team/options.js";
import type { RoleRuntime, RoleStartRequest, RoleTurnResult } from "../src/team/runtime.js";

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
  const dir = mkdtempSync(join(tmpdir(), "ts-r3-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, "README.md"), "# demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

function installCheckScript(cwd: string, body?: string): void {
  writeFileSync(
    join(cwd, "check.sh"),
    body ??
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

type Reply = { text: string; outcome?: RoleTurnResult["outcome"]; finish?: string; cost?: number };
type Handler = (prompt: string, c: { cwd: string; runDir: string; runId: string; turn: number }) => Reply | string | Promise<Reply | string>;

class Rt implements RoleRuntime {
  calls: Array<{ agent: string; prompt: string; sessionID: string; runId: string }> = [];
  handlers: Record<string, Handler> = {};
  hang = new Set<string>();
  interrupted: string[] = [];
  private sessions = new Map<string, { agent: string; turns: number; runId: string }>();
  private pending = new Map<string, (r: RoleTurnResult) => void>();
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
    if (this.hang.has(s.agent)) {
      return new Promise<RoleTurnResult>((resolve) => this.pending.set(sessionID, resolve));
    }
    const h = this.handlers[s.agent];
    const r = h ? await h(text, { cwd: this.cwd, runDir: join(this.cwd, RUNS, runId), runId, turn: s.turns }) : "";
    if (typeof r === "string") {
      return { sessionID, text: r, outcome: "succeeded", durationMs: 1, cost: 0.01 };
    }
    return { sessionID, text: r.text, outcome: r.outcome ?? "succeeded", finish: r.finish, durationMs: 1, cost: r.cost ?? 0.01 };
  }

  async interrupt(sessionID: string): Promise<void> {
    this.interrupted.push(sessionID);
    const p = this.pending.get(sessionID);
    if (p) {
      this.pending.delete(sessionID);
      p({ sessionID, text: "", outcome: "interrupted", durationMs: 1 });
    }
  }

  callsTo(agent: string) {
    return this.calls.filter((c) => c.agent === agent);
  }
}

function makeEnv(cwd: string, runtime: RoleRuntime, overrides: Partial<TeamSolveOptions> = {}, now?: () => Date): TeamEnv {
  return {
    cwd,
    runsDirRel: RUNS,
    options: { ...DEFAULT_OPTIONS, rounds: 2, checkTimeoutMs: 15_000, roleTimeoutMs: 30_000, ...overrides },
    runtime,
    parentSessionID: "parent",
    ...(now ? { now } : {}),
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
const FAIL_REVIEW: Handler = () => "verdict: FAIL\nsolution.txt has the wrong content. Repair: write `ok` into solution.txt.";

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

describe("cancellation during verify", () => {
  it("a manual verify cancelled mid-Check does not restore best.patch or finish done", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(res.verdict).toBe("PASS");
    expect(existsSync(join(res.dir, "best.patch"))).toBe(true);

    // Break the tree and make the Check hang, so verify would try to restore best.patch.
    writeFileSync(join(cwd, "solution.txt"), "broken");
    writeFileSync(join(cwd, "check.sh"), "#!/usr/bin/env bash\nsleep 5\n");
    const pending = runStep(makeEnv(cwd, rt), { run: res.run, step: "verify" });
    await waitFor(() => {
      try {
        return JSON.parse(readFileSync(join(res.dir, "state.json"), "utf8")).status === "running";
      } catch {
        return false;
      }
    });
    await new Promise((r) => setTimeout(r, 120));
    await cancelRun(makeEnv(cwd, rt), res.run);
    const out = await pending;
    expect(out.ok).toBe(false);
    expect(out.report).toContain("team-solve CANCELLED");
    expect(out.report).toContain("cancelled during verify");
    // the project was not modified by a restore after cancellation
    expect(readFileSync(join(cwd, "solution.txt"), "utf8")).toBe("broken");
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.status).toBe("cancelled");
    expect(state.verdict).toBe("FAIL");
    expect(state.phase).not.toBe("done");
    expect(state.keptBest).toBeFalsy();
  });
});

describe("remote cancellation coverage", () => {
  it("a nonterminal run waiting behind another run gets a durable request and is marked cancelled", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    // a run in this project that is not executing anywhere locally, looks like it waits behind run "holder"
    const waiter = createRun({
      cwd,
      runsDirRel: RUNS,
      prompt: "waiting behind holder",
      options: { rounds: 1, directFirst: false, checkTimeoutMs: 5000 },
    });
    // lock held by a live foreign process for a different run
    mkdirSync(join(cwd, RUNS, ".lock"), { recursive: true });
    writeFileSync(join(cwd, RUNS, ".lock", "owner.json"), JSON.stringify({ run: "holder-elsewhere", pid: 1, at: Date.now() }));
    writeFileSync(join(cwd, RUNS, ".lock", "heartbeat"), String(Date.now()));
    try {
      const msg = await cancelRun(makeEnv(cwd, rt), waiter.id);
      expect(msg).toContain("left a cancel request for 1 run(s)");
      expect(existsSync(join(cwd, RUNS, waiter.id, "cancel-request"))).toBe(true);
      const after = openRun(cwd, RUNS, waiter.id).state;
      expect(after.status).toBe("cancelled");
      expect(after.verdict).toBe("FAIL");
    } finally {
      rmSync(join(cwd, RUNS, ".lock"), { recursive: true, force: true });
    }
  });

  it("a manual step running on a previously done run is aborted by team_cancel", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    happyHandlers(rt);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(openRun(cwd, RUNS, res.run).state.status).toBe("done");
    // a manual review that hangs: the persisted status moves to running while it executes
    rt.hang.add("team-reviewer-architecture");
    const pending = runStep(makeEnv(cwd, rt), { run: res.run, step: "review" });
    await waitFor(() => rt.callsTo("team-reviewer-architecture").length === 2);
    await waitFor(() => {
      try {
        return JSON.parse(readFileSync(join(res.dir, "state.json"), "utf8")).status === "running";
      } catch {
        return false;
      }
    });
    const msg = await cancelRun(makeEnv(cwd, rt), res.run);
    expect(msg).toContain("aborted 1 active run");
    const out = await pending;
    expect(out.ok).toBe(false);
    expect(out.report).toContain("team-solve CANCELLED");
    expect(openRun(cwd, RUNS, res.run).state.status).toBe("cancelled");
  });

  it("active ownership is scoped by project root: identical run ids do not interfere", async () => {
    const a = repo();
    const b = repo();
    const fixed = new Date("2026-12-28T12:00:00Z");
    const now = () => fixed;
    const rta = new Rt(a);
    rta.handlers["team-planner"] = planner();
    rta.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rta.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rta.hang.add("team-solver");
    rta.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rta.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const rtb = new Rt(b);
    const envA = makeEnv(a, rta, {}, now);
    const envB = makeEnv(b, rtb, {}, now);
    const pendingA = solveTask(envA, { task: "same task" });
    await waitFor(() => rta.callsTo("team-solver").length === 1);
    const idA = listRuns(a, RUNS)[0];
    // same id under project B
    const runB = createRun({ cwd: b, runsDirRel: RUNS, prompt: "same task", options: { rounds: 1, directFirst: false, checkTimeoutMs: 5000 }, now: fixed });
    expect(runB.id).toBe(idA);
    expect(isActiveRun(a, idA)).toBe(true);
    expect(isActiveRun(b, idA)).toBe(false);
    // cancelling in B must not abort A's run
    const msgB = await cancelRun(envB, idA);
    expect(msgB).toContain(`of run ${idA}`);
    expect(existsSync(join(b, RUNS, idA, "cancel-request"))).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    expect(isActiveRun(a, idA)).toBe(true);
    expect(openRun(a, RUNS, idA).state.status).toBe("running");
    expect(existsSync(join(a, RUNS, idA, "cancel-request"))).toBe(false);
    expect(openRun(b, RUNS, idA).state.status).toBe("cancelled");
    // cancelling in A aborts A's run only
    await cancelRun(envA, idA);
    const resA = await pendingA;
    expect(resA.cancelled).toBe(true);
    expect(resA.status).toBe("cancelled");
  });
});

describe("snapshot readiness and recovery", () => {
  it("resume initializes a snapshot that crashed half-way (start present, snapshot incomplete)", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    installCheckScript(cwd);
    happyHandlers(rt);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    const run = createRun({
      cwd,
      runsDirRel: RUNS,
      prompt: "Create solution.txt containing ok",
      options: { rounds: 1, directFirst: false, checkTimeoutMs: 15_000 },
      capture: false,
    });
    // simulate a crash after writing the begin marker but before the snapshot finished
    writeFileSync(join(run.dir, "start"), String(Date.now()));
    expect(existsSync(join(run.dir, "base.txt"))).toBe(false);
    const out = await resumeRun(makeEnv(cwd, rt), run.id);
    expect(out.ok).toBe(true);
    expect(existsSync(join(run.dir, "base.txt"))).toBe(true);
    expect(existsSync(join(run.dir, "untracked-base.json"))).toBe(true);
    expect(existsSync(join(run.dir, "snapshot-complete"))).toBe(true);
  });
});

describe("reproducer contamination", () => {
  it("project files the reproducer wrote through its shell are put back before the loop continues", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh` and reproduce");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-reproducer"] = (_p, { runDir, cwd: project }) => {
      // unauthorised shell write into the project alongside the real artifact
      writeFileSync(join(project, "junk.txt"), "contamination\n");
      const repro = join(runDir, "repro");
      writeFileSync(repro, "#!/usr/bin/env bash\ngrep -qx ok solution.txt 2>/dev/null\n");
      chmodSync(repro, 0o755);
      return "wrote repro";
    };
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(res.verdict).toBe("PASS");
    expect(existsSync(join(cwd, "junk.txt"))).toBe(false);
    expect(res.files).toEqual(["solution.txt"]);
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.steps.some((s) => s.step === "reproduce-cleanup" && s.status === "ok" && s.note?.includes("put back"))).toBe(true);
  });
});

describe("runs root containment", () => {
  it("refuses a runs root that is a symlink outside the project", async () => {
    const cwd = repo();
    const outside = mkdtempSync(join(tmpdir(), "ts-outside-"));
    dirs.push(outside);
    symlinkSync(outside, join(cwd, ".runs"));
    expect(() =>
      createRun({ cwd, runsDirRel: ".runs", prompt: "escape", options: { rounds: 0, directFirst: false, checkTimeoutMs: 5000 } })
    ).toThrow(/resolves outside the project/);
    expect(existsSync(join(outside, "state.json"))).toBe(false);
    expect(parseOptions({ runsDir: ".runs" }, cwd).runsDir).toBe(DEFAULT_OPTIONS.runsDir);
    // and opening a run through a symlinked root is refused too
    expect(() => openRun(cwd, ".runs", "anything")).toThrow(/resolves outside the project|no such run/);
  });
});

describe("persistence-boundary invariants", () => {
  it("never persists finalized at phase finalize or incremented repairs at phase repair", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    let solverN = 0;
    rt.handlers["team-solver"] = async (_p, c) => {
      solverN++;
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(join(c.cwd, "solution.txt"), `wrong-${solverN}`);
      return "done";
    };
    let repairN = 0;
    rt.handlers["team-repairer"] = async (_p, c) => {
      repairN++;
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(join(c.cwd, "solution.txt"), `wrong-r${repairN}`);
      writeFileSync(join(c.runDir, "repair.md"), `wrote wrong-r${repairN}\n`);
      return "repaired";
    };
    rt.handlers["team-reviewer-architecture"] = FAIL_REVIEW;
    rt.handlers["team-reviewer-implementation"] = FAIL_REVIEW;
    rt.handlers["team-judge"] = () => "verdict: FAIL\nno";
    const snapshots: Array<Record<string, unknown>> = [];
    const poll = setInterval(() => {
      try {
        const root = join(cwd, RUNS);
        const runs = listRuns(cwd, RUNS);
        if (runs.length === 0) return;
        const raw = readFileSync(join(root, runs[0], "state.json"), "utf8");
        snapshots.push(JSON.parse(raw));
      } catch {}
    }, 2);
    try {
      await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 1 });
    } finally {
      clearInterval(poll);
    }
    expect(snapshots.length).toBeGreaterThan(5);
    for (const s of snapshots) {
      // finalized is only ever persisted together with phase "test" (or later)
      if (s.finalized === true) expect(s.phase).not.toBe("finalize");
    }
    for (let i = 1; i < snapshots.length; i++) {
      const prev = snapshots[i - 1];
      const cur = snapshots[i];
      const pr = Number(prev.repairs ?? 0);
      const cr = Number(cur.repairs ?? 0);
      // repairs only increments together with a phase change away from "repair"
      if (cr > pr) expect(cur.phase).not.toBe("repair");
    }
  });
});
