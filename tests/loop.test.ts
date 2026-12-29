// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/team/git.js";
import { listRuns, openRun } from "../src/team/ledger.js";
import { cancelRun, roleInstructions, runStep, solveTask, statusReport, type TeamEnv } from "../src/team/loop.js";
import { DEFAULT_OPTIONS, type TeamSolveOptions } from "../src/team/options.js";
import type { RoleRuntime, RoleStartRequest, RoleTurnResult } from "../src/team/runtime.js";

const RUNS = ".opencode/team-solve";
const CONTENT_CHECK = "`bash check.sh`";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ts-loop-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, "README.md"), "# demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

// A project Check that passes at baseline (solution.txt absent or ok) and
// fails when solution.txt is there with the wrong content. With alwaysFail a
// pre-existing, unrelated test keeps failing (broken machine case).
function installCheckScript(cwd: string, opts: { alwaysFail?: boolean } = {}): void {
  const body = opts.alwaysFail
    ? `echo "FAILED tests/test_env.py::test_env - broken machine"
if ! grep -qx ok solution.txt 2>/dev/null; then
  echo "FAILED tests/test_solution.py::test_ok - solution.txt is not ok"
  echo "2 failed in 0.1s"
  exit 1
fi
echo "1 failed in 0.1s"
exit 1
`
    : `if [ -f solution.txt ] && ! grep -qx ok solution.txt; then
  echo "FAILED tests/test_solution.py::test_ok - solution.txt is not ok"
  echo "1 failed in 0.1s"
  exit 1
fi
echo "1 passed in 0.1s"
exit 0
`;
  writeFileSync(join(cwd, "check.sh"), `#!/usr/bin/env bash\n${body}`);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", "check script"]);
}

type Handler = (prompt: string, c: { cwd: string; runDir: string; turn: number }) => string;

class FakeRuntime implements RoleRuntime {
  calls: Array<{ agent: string; prompt: string; sessionID: string }> = [];
  started: Array<{ agent: string; title?: string; parentID?: string; metadata?: Record<string, unknown> }> = [];
  handlers: Record<string, Handler> = {};
  interrupted: string[] = [];
  private sessions = new Map<string, { agent: string; turns: number }>();
  private n = 0;
  constructor(private cwd: string) {}

  runDir(): string {
    const root = join(this.cwd, RUNS);
    const runs = readdirSync(root).sort();
    return join(root, runs[runs.length - 1]);
  }

  async start(req: RoleStartRequest): Promise<{ sessionID: string }> {
    const id = `ses_${++this.n}`;
    this.sessions.set(id, { agent: req.agent, turns: 0 });
    this.started.push({ agent: req.agent, title: req.title, parentID: req.parentID, metadata: req.metadata });
    return { sessionID: id };
  }

  async send(sessionID: string, text: string): Promise<RoleTurnResult> {
    const s = this.sessions.get(sessionID);
    if (!s) throw new Error(`unknown session ${sessionID}`);
    s.turns++;
    this.calls.push({ agent: s.agent, prompt: text, sessionID });
    const h = this.handlers[s.agent];
    const reply = h ? h(text, { cwd: this.cwd, runDir: this.runDir(), turn: s.turns }) : "";
    return { sessionID, text: reply, outcome: "succeeded", durationMs: 1, cost: 0.01, tokens: { input: 10, output: 5 } };
  }

  async interrupt(sessionID: string): Promise<void> {
    this.interrupted.push(sessionID);
  }

  callsTo(agent: string): string[] {
    return this.calls.filter((c) => c.agent === agent).map((c) => c.prompt);
  }
}

function makeEnv(cwd: string, runtime: RoleRuntime, overrides: Partial<TeamSolveOptions> = {}): TeamEnv {
  return {
    cwd,
    runsDirRel: RUNS,
    options: { ...DEFAULT_OPTIONS, rounds: 2, checkTimeoutMs: 15_000, roleTimeoutMs: 30_000, ...overrides },
    runtime,
    parentSessionID: "parent-architect",
  };
}

// Planner handler that fills task.md/plan.md/notes.md like the real planner.
function planner(check = "`test -f solution.txt`"): Handler {
  return (_prompt, { runDir }) => {
    const prompt = readFileSync(join(runDir, "prompt.md"), "utf8").replace(/^## /gm, "### ");
    writeFileSync(
      join(runDir, "task.md"),
      `# Task\n\n## Prompt\n\n${prompt}\n\n## Deliverable\n\nchanges to this tree\n\n## Check\n\n${check}\n\n## Scope\n\n\`.\`\n\n## Done when\n\nsolution.txt exists with ok.\n`
    );
    writeFileSync(join(runDir, "plan.md"), "# Plan\n\nWrite solution.txt.\n");
    writeFileSync(
      join(runDir, "notes.md"),
      "# Notes\n\n## Proposal (architecture & design)\n\n## Proposal (implementation)\n\n## Solver decision\n\n## Review\n\n## Repair\n\n## Judge\n"
    );
    return "filled task.md, plan.md, notes.md";
  };
}

const PASS_REVIEW: Handler = () => "verdict: PASS\nall lines of Done when hold";
const FAIL_REVIEW: Handler = () =>
  "verdict: FAIL\nsolution.txt has the wrong content. Repair: write `ok` into solution.txt.";

function solverWrites(content: string): Handler {
  return (_prompt, { cwd, runDir }) => {
    writeFileSync(join(cwd, "solution.txt"), content);
    writeFileSync(join(runDir, "repair.md"), "wrote solution.txt\n");
    return "done";
  };
}

function repairerWrites(content: string): Handler {
  return (_prompt, { cwd, runDir }) => {
    writeFileSync(join(cwd, "solution.txt"), content);
    writeFileSync(join(runDir, "repair.md"), `wrote ${content}\n`);
    return "repaired";
  };
}

describe("solveTask — the team loop", () => {
  it("runs plan → ideate architecture‖implementation → solve → check → review → verify and passes", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A: write the file directly.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B: create it with a shell redirect.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });

    expect(res.verdict).toBe("PASS");
    expect(res.status).toBe("done");
    expect(res.review).toBe("PASS");
    expect(res.judge).toBeUndefined();
    expect(res.files).toEqual(["solution.txt"]);
    expect(res.runRel).toBe(`${RUNS}/${res.run}`);
    expect(rt.callsTo("team-planner")).toHaveLength(1);
    expect(rt.callsTo("team-ideator-architecture")).toHaveLength(1);
    expect(rt.callsTo("team-ideator-implementation")).toHaveLength(1);
    expect(rt.callsTo("team-solver")).toHaveLength(1);
    expect(rt.callsTo("team-reviewer-architecture")).toHaveLength(1);
    expect(rt.callsTo("team-reviewer-implementation")).toHaveLength(1);
    expect(rt.callsTo("team-judge")).toHaveLength(0);

    // all role sessions are children of the architect's session
    expect(rt.started.every((s) => s.parentID === "parent-architect")).toBe(true);
    // both ideators ran before the solver, and the ideator prompts carry the context
    const ideator = rt.callsTo("team-ideator-architecture")[0];
    expect(ideator).toContain("# task.md");
    expect(ideator).toContain("# plan.md");
    expect(ideator).toContain("README.md");
    expect(ideator).toContain("Write your proposal for this task now.");

    // ledger files
    const runDir = res.dir;
    for (const f of [
      "task.md",
      "plan.md",
      "notes.md",
      "context.md",
      "proposal-architecture.md",
      "proposal-implementation.md",
      "review.md",
      "review-architecture.md",
      "review-implementation.md",
      "changes.diff",
      "test-status.txt",
      "state.json",
      "round-1-check.log",
      "best.patch",
    ]) {
      expect(existsSync(join(runDir, f)), f).toBe(true);
    }
    expect(readFileSync(join(runDir, "test-status.txt"), "utf8").trim()).toBe("0");
    expect(readFileSync(join(runDir, "review.md"), "utf8")).toMatch(/^verdict: PASS/);
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.verdict).toBe("PASS");
    expect(state.check).toEqual({ kind: "command", status: 0, round: 1 });
    expect(state.best).toMatchObject({ round: 1, review: "PASS" });
    expect(state.totalCost).toBeGreaterThan(0);
    expect(res.report).toContain("team-solve PASS");
    expect(res.report).toContain("Check: command, passed");
  });

  it("uses focused ideators and reviewers and keeps their individual reviews on disk", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Architecture proposal: keep the write in one helper.";
    rt.handlers["team-ideator-implementation"] = () => "Implementation proposal: write ok with writeFileSync.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = () => "verdict: PASS\narchitecture fits";
    rt.handlers["team-reviewer-implementation"] = () => "verdict: PASS\nimplementation is correct";
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });

    expect(res.verdict).toBe("PASS");
    expect(rt.callsTo("team-ideator-architecture")[0]).toContain("the architecture and design ideator");
    expect(rt.callsTo("team-ideator-implementation")[0]).toContain("the implementation-details ideator");
    expect(rt.callsTo("team-solver")[0]).toContain("proposal-architecture.md and");
    expect(rt.callsTo("team-solver")[0]).toContain("proposal-implementation.md");
    expect(readFileSync(join(res.dir, "proposal-architecture.md"), "utf8")).toContain("Architecture proposal");
    expect(readFileSync(join(res.dir, "proposal-implementation.md"), "utf8")).toContain("Implementation proposal");
    expect(readFileSync(join(res.dir, "review-architecture.md"), "utf8")).toMatch(/^verdict: PASS/);
    expect(readFileSync(join(res.dir, "review-implementation.md"), "utf8")).toMatch(/^verdict: PASS/);
    const combined = readFileSync(join(res.dir, "review.md"), "utf8");
    expect(combined).toMatch(/^verdict: PASS/);
    expect(combined).toContain("# Architecture & design review");
    expect(combined).toContain("architecture fits");
    expect(combined).toContain("# Implementation review");
    expect(combined).toContain("implementation is correct");
  });

  it("fails the review when either focused reviewer fails, and repairs on that verdict", async () => {
    for (const failing of ["team-reviewer-architecture", "team-reviewer-implementation"] as const) {
      const cwd = repo();
      installCheckScript(cwd);
      const rt = new FakeRuntime(cwd);
      rt.handlers["team-planner"] = planner(CONTENT_CHECK);
      rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
      rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
      rt.handlers["team-solver"] = solverWrites("wrong");
      let failingReviews = 0;
      const failOnce: Handler = (p, c) => (++failingReviews === 1 ? FAIL_REVIEW(p, c) : PASS_REVIEW(p, c));
      rt.handlers["team-reviewer-architecture"] = failing === "team-reviewer-architecture" ? failOnce : PASS_REVIEW;
      rt.handlers["team-reviewer-implementation"] = failing === "team-reviewer-implementation" ? failOnce : PASS_REVIEW;
      rt.handlers["team-repairer"] = repairerWrites("ok");
      rt.handlers["team-judge"] = () => "verdict: PASS\nok";
      const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });

      expect(res.verdict).toBe("PASS");
      expect(res.review).toBe("PASS");
      expect(rt.callsTo("team-repairer")).toHaveLength(1);
      expect(rt.callsTo("team-reviewer-architecture")).toHaveLength(2);
      expect(rt.callsTo("team-reviewer-implementation")).toHaveLength(2);
      const notes = readFileSync(join(res.dir, "notes.md"), "utf8");
      expect(notes).toContain("verdict: FAIL");
      expect(notes).toContain("solution.txt has the wrong content");
      expect(readFileSync(join(res.dir, "review.md"), "utf8")).toMatch(/^verdict: PASS/);
    }
  });

  it("leaves the review as none when one focused reviewer gives no verdict, so the judge decides", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = () => "Let me look at this diff carefully.";
    rt.handlers["team-judge"] = () => "verdict: PASS\nlooks right";
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });

    expect(res.review).toBe("none");
    expect(rt.callsTo("team-judge")).toHaveLength(1);
    expect(res.verdict).toBe("PASS");
    expect(readFileSync(join(res.dir, "review.md"), "utf8")).toMatch(/^verdict: none/);
  });

  it("gives the focused roles their own instructions", () => {
    expect(roleInstructions("ideator-architecture")).toContain("architecture and design ideator");
    expect(roleInstructions("ideator-implementation")).toContain("implementation-details ideator");
    expect(roleInstructions("reviewer-architecture")).toContain("architecture and design reviewer");
    expect(roleInstructions("reviewer-implementation")).toContain("implementation reviewer");
    expect(roleInstructions("reviewer-architecture")).toContain("verdict: PASS");
    expect(roleInstructions("reviewer-implementation")).toContain("verdict: PASS");
  });

  it("nudges a role whose target is unmet, in the same session", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    const fill = planner();
    rt.handlers["team-planner"] = (prompt, c) => {
      if (c.turn === 1) return "I will get to it.";
      expect(prompt).toContain("not done:");
      return fill(prompt, c);
    };
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    expect(res.verdict).toBe("PASS");
    const plannerCalls = rt.calls.filter((c) => c.agent === "team-planner");
    expect(plannerCalls).toHaveLength(2);
    expect(plannerCalls[0].sessionID).toBe(plannerCalls[1].sessionID);
    expect(plannerCalls[1].prompt).toContain("task.md");
  });

  it("repairs a failed review, re-checks, then lets the judge decide (repaired ⇒ judge runs)", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner(CONTENT_CHECK);
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("wrong");
    let reviews = 0;
    rt.handlers["team-reviewer-architecture"] = (p, c) => (++reviews === 1 ? FAIL_REVIEW(p, c) : PASS_REVIEW(p, c));
    rt.handlers["team-reviewer-implementation"] = (p, c) => (++reviews === 1 ? FAIL_REVIEW(p, c) : PASS_REVIEW(p, c));
    rt.handlers["team-repairer"] = repairerWrites("ok");
    rt.handlers["team-judge"] = () => "verdict: PASS\nthe change does what the prompt asks";
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });

    expect(res.verdict).toBe("PASS");
    expect(res.check).toEqual({ kind: "command", status: 0, round: 2 });
    expect(res.review).toBe("PASS");
    expect(res.judge).toBe("PASS");
    expect(rt.callsTo("team-repairer")).toHaveLength(1);
    expect(rt.callsTo("team-repairer")[0]).toContain("repair round 1 of 2");
    expect(rt.callsTo("team-reviewer-architecture")).toHaveLength(2);
    expect(rt.callsTo("team-judge")).toHaveLength(1);
    expect(readFileSync(join(cwd, "solution.txt"), "utf8")).toBe("ok");
    const reviewCall = rt.callsTo("team-reviewer-architecture")[0];
    expect(reviewCall).toContain("verdict: PASS` or `verdict: FAIL");
    expect(reviewCall).toContain("wrong");
    expect(rt.callsTo("team-reviewer-architecture")[1]).toContain("Check status: 0 (the Check passed)");
  });

  it("stops the loop when a repair changed nothing, and reports FAIL", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner(CONTENT_CHECK);
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("wrong");
    rt.handlers["team-reviewer-architecture"] = FAIL_REVIEW;
    rt.handlers["team-reviewer-implementation"] = FAIL_REVIEW;
    rt.handlers["team-repairer"] = (_p, { runDir }) => {
      writeFileSync(join(runDir, "repair.md"), "nothing to change\n");
      return "nothing";
    };
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 3 });
    expect(res.verdict).toBe("FAIL");
    expect(rt.callsTo("team-repairer")).toHaveLength(1);
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.steps.some((s) => s.note?.includes("no progress"))).toBe(true);
    expect(res.report).toContain("team-solve FAIL");
    expect(res.report).toContain("Review:");
    expect(res.report).toContain("Repair: write");
  });

  it("puts back the last tree that passed the Check when a later round breaks it", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner(CONTENT_CHECK);
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    let solves = 0;
    rt.handlers["team-solver"] = (p, c) => {
      solves++;
      // the solve writes the right file; the finalize turn fails to fix the broken repair
      return solves === 1 ? solverWrites("ok")(p, c) : solverWrites("broken")(p, c);
    };
    let reviews = 0;
    rt.handlers["team-reviewer-architecture"] = (p, c) => (++reviews === 1 ? FAIL_REVIEW(p, c) : PASS_REVIEW(p, c));
    rt.handlers["team-reviewer-implementation"] = (p, c) => (++reviews === 1 ? FAIL_REVIEW(p, c) : PASS_REVIEW(p, c));
    rt.handlers["team-repairer"] = repairerWrites("broken");
    rt.handlers["team-judge"] = () => "verdict: PASS\nok";
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 1 });
    expect(res.verdict).toBe("PASS");
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.keptBest).toBe(true);
    expect(readFileSync(join(cwd, "solution.txt"), "utf8")).toBe("ok");
    expect(res.report).toContain("Kept: the last tree that passed the Check was put back");
  });

  it("directFirst: one solver turn that passes skips ideation and the judge", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", directFirst: true });
    expect(res.verdict).toBe("PASS");
    expect(rt.callsTo("team-ideator-architecture")).toHaveLength(0);
    expect(rt.callsTo("team-ideator-implementation")).toHaveLength(0);
    expect(rt.callsTo("team-solver")).toHaveLength(1);
    expect(rt.callsTo("team-solver")[0]).toContain("Write a first version of the deliverable early");
    expect(rt.callsTo("team-solver")[0]).not.toContain("proposal-architecture.md");
    expect(rt.callsTo("team-judge")).toHaveLength(0);
  });

  it("directFirst: a failing first attempt hands over to ideation and a correcting solver", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner(CONTENT_CHECK);
    let solves = 0;
    rt.handlers["team-solver"] = (p, c) => {
      solves++;
      return solves === 1 ? solverWrites("wrong")(p, c) : solverWrites("ok")(p, c);
    };
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", directFirst: true });
    expect(res.verdict).toBe("PASS");
    expect(rt.callsTo("team-solver")).toHaveLength(2);
    expect(rt.callsTo("team-solver")[1]).toContain("A first attempt at the task is already in the tree and did not pass");
    expect(rt.callsTo("team-ideator-architecture")).toHaveLength(1);
    expect(res.check?.round).toBe(1);
  });

  it("passes the Check when the change fixes a pre-existing failure and breaks nothing", async () => {
    const cwd = repo();
    installCheckScript(cwd, { alwaysFail: true });
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner(CONTENT_CHECK);
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    expect(res.verdict).toBe("PASS");
    expect(res.check?.status).toBe(0);
    const log = readFileSync(join(res.dir, "round-1-check.log"), "utf8");
    expect(log).toContain("this change fixes");
    expect(log).toContain("tests/test_solution.py::test_ok");
    expect(log).toContain("tests/test_env.py::test_env");
  });

  it("a judge Check runs the judge and follows its verdict", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner("judge");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    rt.handlers["team-judge"] = () => "verdict: FAIL\nsolution.txt should not exist";
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    expect(res.verdict).toBe("FAIL");
    expect(res.judge).toBe("FAIL");
    expect(res.check?.kind).toBe("judge");
    expect(rt.callsTo("team-judge")[0]).toContain("Check: judge, status none");
    expect(res.report).toContain("Judge:");
  });

  it("a reviewer that narrates instead of answering gets two nudges, then counts as none (not a FAIL)", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = () => "Let me look at this diff carefully.";
    rt.handlers["team-reviewer-implementation"] = () => "Let me look at this diff carefully.";
    rt.handlers["team-judge"] = () => "verdict: PASS\nok";
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(rt.callsTo("team-reviewer-architecture")).toHaveLength(3);
    expect(rt.callsTo("team-reviewer-architecture")[1]).toContain("not done:");
    expect(res.review).toBe("none");
    expect(rt.callsTo("team-judge")).toHaveLength(1);
    expect(res.verdict).toBe("PASS");
  });

  it("records a role that cannot start and carries on without it", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const origStart = rt.start.bind(rt);
    rt.start = async (req) => {
      if (req.agent === "team-ideator-implementation") throw new Error("boom");
      return origStart(req);
    };
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    expect(res.verdict).toBe("PASS");
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.steps.some((s) => s.step === "ideate-implementation" && s.status === "failed" && s.note?.includes("boom"))).toBe(true);
    expect(existsSync(join(res.dir, "proposal-implementation.md"))).toBe(false);
    expect(rt.callsTo("team-solver")[0]).toContain("proposal-architecture.md");
    expect(rt.callsTo("team-solver")[0]).not.toContain("proposal-implementation.md");
  });

  it("a cancelled signal stops before verify and marks the run cancelled", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    const controller = new AbortController();
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = (_p, { cwd: c }) => {
      writeFileSync(join(c, "solution.txt"), "ok");
      controller.abort();
      return "done";
    };
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const env = makeEnv(cwd, rt);
    env.signal = controller.signal;
    const res = await solveTask(env, { task: "Create solution.txt containing ok" });
    expect(res.cancelled).toBe(true);
    expect(res.status).toBe("cancelled");
    expect(res.verdict).toBe("FAIL");
    expect(rt.callsTo("team-reviewer-architecture")).toHaveLength(0);
  });
});

describe("runStep / statusReport / cancelRun", () => {
  it("statusReport lists runs and describes one", async () => {
    const cwd = repo();
    expect(statusReport(cwd, RUNS)).toContain("No team-solve runs");
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    expect(listRuns(cwd, RUNS)).toEqual([res.run]);
    const list = statusReport(cwd, RUNS);
    expect(list).toContain(res.run);
    expect(list).toContain("PASS");
    const one = statusReport(cwd, RUNS, res.run);
    expect(one).toContain(`Run ${res.run} — PASS`);
    expect(one).toContain("Folder: .opencode/team-solve/");
    expect(one).toContain("- plan: ok");
    expect(one).toContain("- test r1: ok — command: passed");
  });

  it("team_run reruns a step on the existing run with feedback recorded in the ledger", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    const again = await runStep(makeEnv(cwd, rt), {
      run: res.run,
      step: "review",
      feedback: "the person prefers terse code",
    });
    expect(again.ok).toBe(true);
    expect(again.report).toContain("review verdict: PASS");
    expect(readFileSync(join(res.dir, "notes.md"), "utf8")).toContain("## Feedback\n\nthe person prefers terse code");
    expect(rt.callsTo("team-reviewer-architecture")[1]).toContain("the person prefers terse code");
  });

  it("team_run solve reruns the solver and the Check on the existing run", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    const again = await runStep(makeEnv(cwd, rt), { run: res.run, step: "solve" });
    expect(again.report).toContain("solver: targets met; Check: command passed");
    expect(rt.callsTo("team-solver")).toHaveLength(2);
  });

  it("team_run solve includes legacy A/B proposals when resuming an older run", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Architecture proposal.";
    rt.handlers["team-ideator-implementation"] = () => "Implementation proposal.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    rmSync(join(res.dir, "proposal-architecture.md"));
    rmSync(join(res.dir, "proposal-implementation.md"));
    writeFileSync(join(res.dir, "proposal-a.md"), "The direct legacy approach.\n");
    writeFileSync(join(res.dir, "proposal-b.md"), "The alternative legacy approach.\n");

    await runStep(makeEnv(cwd, rt), { run: res.run, step: "solve" });

    const prompt = rt.callsTo("team-solver").at(-1)!;
    expect(prompt).toContain("proposal-a.md");
    expect(prompt).toContain("proposal-b.md");
    expect(prompt).not.toContain("proposal-architecture.md");
    expect(prompt).not.toContain("proposal-implementation.md");
  });

  it("team_run ideate removes a stale proposal when its replacement fails", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Old architecture proposal.";
    rt.handlers["team-ideator-implementation"] = () => "Old implementation proposal.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    rt.handlers["team-ideator-implementation"] = () => "Fresh implementation proposal.";
    const origStart = rt.start.bind(rt);
    rt.start = async (req) => {
      if (req.agent === "team-ideator-architecture") throw new Error("architecture ideator unavailable");
      return origStart(req);
    };

    await runStep(makeEnv(cwd, rt), { run: res.run, step: "ideate" });

    expect(existsSync(join(res.dir, "proposal-architecture.md"))).toBe(false);
    expect(readFileSync(join(res.dir, "proposal-implementation.md"), "utf8")).toContain("Fresh implementation proposal");
  });

  it("fills task.md safely when the planner never delivers, using the Check the prompt names", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = () => "sorry, I did nothing";
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), {
      task: "Create solution.txt. Check: `test -f solution.txt` passes.",
    });
    expect(res.verdict).toBe("PASS");
    expect(rt.callsTo("team-planner")).toHaveLength(3);
    const md = readFileSync(join(res.dir, "task.md"), "utf8");
    expect(md).toContain("`test -f solution.txt`");
    expect(md).toContain("The Prompt is done as written.");
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.steps.some((st) => st.note?.includes("filled safely"))).toBe(true);
  });

  it("skips the judge when samples are the Check", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner("samples");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    // make tests/ part of the repo so the Check can be samples
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(cwd, "tests"));
    writeFileSync(join(cwd, "tests", "1.in"), "");
    writeFileSync(join(cwd, "tests", "1.out"), "");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-q", "-m", "samples"]);
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    // solution.py does not exist, so the sample run fails; the judge is skipped anyway (samples decide)
    expect(res.check?.kind).toBe("samples");
    expect(rt.callsTo("team-judge")).toHaveLength(0);
  });

  it("team_run drives plan, ideate, repair, judge and verify on an existing run", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner(CONTENT_CHECK);
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("wrong");
    rt.handlers["team-reviewer-architecture"] = FAIL_REVIEW;
    rt.handlers["team-reviewer-implementation"] = FAIL_REVIEW;
    rt.handlers["team-repairer"] = repairerWrites("ok");
    rt.handlers["team-judge"] = () => "verdict: PASS\nok";
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(res.verdict).toBe("FAIL");

    const plan = await runStep(makeEnv(cwd, rt), { run: res.run, step: "plan" });
    expect(plan.report).toContain("the planner filled task.md, plan.md and notes.md");
    const ideate = await runStep(makeEnv(cwd, rt), { run: res.run, step: "ideate" });
    expect(ideate.report).toContain("architecture ideator: ok; implementation ideator: ok");
    const repair = await runStep(makeEnv(cwd, rt), { run: res.run, step: "repair" });
    expect(repair.report).toContain("repairer: targets met; Check: command passed");
    const judge = await runStep(makeEnv(cwd, rt), { run: res.run, step: "judge" });
    expect(judge.report).toContain("judge verdict: PASS");
    const verify = await runStep(makeEnv(cwd, rt), { run: res.run, step: "verify" });
    expect(verify.report).toContain("verdict: PASS");
    expect(openRun(cwd, RUNS, res.run).state.status).toBe("done");
    await expect(runStep(makeEnv(cwd, rt), { run: res.run, step: "dance" as never })).rejects.toThrow(/unknown step/);
  });

  it("cancelRun interrupts active sessions and marks the run cancelled", async () => {
    const cwd = repo();
    const rt = new FakeRuntime(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = solverWrites("ok");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    expect(await cancelRun(makeEnv(cwd, rt), res.run)).toContain("No active role sessions");
    expect(await cancelRun(makeEnv(cwd, rt))).toContain("No active role sessions");
  });
});
