// SPDX-License-Identifier: MIT
// Regression tests for the re-review findings: cross-process cancellation and
// lock rules, resume crash windows, timeout/proof validity, symlink
// containment, reproducer capabilities and smaller accounting fixes.
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/team/git.js";
import { createRun, listRuns, openRun } from "../src/team/ledger.js";
import { cancelRun, resumeRun, runStep, solveTask, type TeamEnv } from "../src/team/loop.js";
import { DEFAULT_OPTIONS, type TeamSolveOptions } from "../src/team/options.js";
import type { RoleRuntime, RoleStartRequest, RoleTurnResult } from "../src/team/runtime.js";
import { parseTask } from "../src/team/task.js";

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
  const dir = mkdtempSync(join(tmpdir(), "ts-r2-"));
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

type Reply = { text: string; outcome?: RoleTurnResult["outcome"]; finish?: string; cost?: number; tokens?: { input?: number; output?: number } };
type Handler = (prompt: string, c: { cwd: string; runDir: string; runId: string; turn: number }) => Reply | string | Promise<Reply | string>;

class Rt implements RoleRuntime {
  calls: Array<{ agent: string; prompt: string; sessionID: string; runId: string }> = [];
  handlers: Record<string, Handler> = {};
  hang = new Set<string>();
  gates: Record<string, Array<() => void>> = {};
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
    const gate = this.gates[req.agent]?.shift();
    if (gate) await new Promise<void>((resolve) => this.gateResolvers.push(resolve));
    const id = `ses_${++this.n}`;
    this.sessions.set(id, { agent: req.agent, turns: 0, runId: "" });
    return { sessionID: id };
  }

  gateResolvers: Array<() => void> = [];
  release(agent: string): void {
    const r = this.gateResolvers.shift();
    if (r) r();
    void agent;
  }

  async send(sessionID: string, text: string): Promise<RoleTurnResult> {
    const s = this.sessions.get(sessionID);
    if (!s) throw new Error(`unknown session ${sessionID}`);
    s.turns++;
    const runId = this.runIdOf(text) || s.runId;
    if (!s.runId && runId) s.runId = runId;
    this.calls.push({ agent: s.agent, prompt: text, sessionID, runId });
    if (this.hang.has(s.agent)) {
      return new Promise<RoleTurnResult>((resolve) => {
        this.pending.set(sessionID, resolve);
      });
    }
    const h = this.handlers[s.agent];
    const r = h ? await h(text, { cwd: this.cwd, runDir: join(this.cwd, RUNS, runId), runId, turn: s.turns }) : "";
    if (typeof r === "string") {
      return { sessionID, text: r, outcome: "succeeded", durationMs: 1, cost: 0.01 };
    }
    return {
      sessionID,
      text: r.text,
      outcome: r.outcome ?? "succeeded",
      finish: r.finish,
      durationMs: 1,
      cost: r.cost ?? 0.01,
      tokens: r.tokens,
    };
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
const FAIL_REVIEW: Handler = () => "verdict: FAIL\nsolution.txt has the wrong content. Repair: write `ok` into solution.txt.";

function writeOk(_p: string, c: { cwd: string; runDir: string }): string {
  writeFileSync(join(c.cwd, "solution.txt"), "ok");
  writeFileSync(join(c.runDir, "repair.md"), "wrote solution.txt\n");
  return "done";
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}

function happyHandlers(rt: Rt): void {
  rt.handlers["team-planner"] = planner();
  rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
  rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
  rt.handlers["team-solver"] = writeOk;
  rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
  rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
}

describe("cancellation across processes and startup", () => {
  it("a cancel-request written by another process aborts the active run", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.hang.add("team-solver");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const pending = solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    await waitFor(() => rt.callsTo("team-solver").length === 1);
    const runId = listRuns(cwd, RUNS)[0];
    // another process cannot touch our memory; it leaves a request in the run folder
    writeFileSync(join(cwd, RUNS, runId, "cancel-request"), "remote\n");
    const res = await pending;
    expect(res.cancelled).toBe(true);
    expect(res.status).toBe("cancelled");
    expect(res.verdict).toBe("FAIL");
    expect(rt.callsTo("team-reviewer-architecture")).toHaveLength(0);
    // the request file is cleaned up once handled
    expect(existsSync(join(cwd, RUNS, runId, "cancel-request"))).toBe(false);
  });

  it("cancelRun on a run held by a live process writes a request instead of skipping it", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    happyHandlers(rt);
    const env = makeEnv(cwd, rt);
    // create a run that looks held by another process: lock owned by a dead pid → not live; simulate live by writing a fake running run with no local execution
    const run = createRun({ cwd, runsDirRel: RUNS, prompt: "held elsewhere", options: { rounds: 1, directFirst: false, checkTimeoutMs: 5000 } });
    // make the lock look held by a live foreign process (pid 1, fresh heartbeat)
    mkdirSync(join(cwd, RUNS, ".lock"), { recursive: true });
    writeFileSync(join(cwd, RUNS, ".lock", "owner.json"), JSON.stringify({ run: run.id, pid: 1, at: Date.now() }));
    writeFileSync(join(cwd, RUNS, ".lock", "heartbeat"), String(Date.now()));
    try {
      const msg = await cancelRun(env, run.id);
      expect(msg).toContain("left a cancel request for 1 run(s)");
      expect(existsSync(join(cwd, RUNS, run.id, "cancel-request"))).toBe(true);
      expect(openRun(cwd, RUNS, run.id).state.status).not.toBe("cancelled");
      // once the holder observes and handles it, the request is consumed
      const owned = openRun(cwd, RUNS, run.id);
      owned.ledger.remove("cancel-request");
    } finally {
      rmSync(join(cwd, RUNS, ".lock"), { recursive: true, force: true });
    }
  });

  it("cancellation during runtime.start interrupts the late session without prompting it", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner();
    rt.gates["team-planner"] = [() => {}];
    const pending = solveTask(makeEnv(cwd, rt), { task: "cancelled during start" });
    await waitFor(() => listRuns(cwd, RUNS).length === 1);
    const runId = listRuns(cwd, RUNS)[0];
    await new Promise((r) => setTimeout(r, 30));
    await cancelRun(makeEnv(cwd, rt), runId);
    rt.release("team-planner");
    const res = await pending;
    expect(res.cancelled).toBe(true);
    expect(res.status).toBe("cancelled");
    // the session was started and interrupted, and never prompted
    expect(rt.callsTo("team-planner")).toHaveLength(0);
    expect(rt.interrupted).toHaveLength(1);
    const state = openRun(cwd, RUNS, runId).state;
    expect(state.steps.some((s) => s.step === "plan" && s.status === "cancelled" && s.note?.includes("before the role was prompted"))).toBe(true);
  });

  it("a run cancelled externally while waiting for the lock does not become running", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.hang.add("team-solver");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const env = makeEnv(cwd, rt);
    const a = solveTask(env, { task: "first task" });
    await waitFor(() => rt.callsTo("team-solver").length === 1);
    const b = solveTask(env, { task: "second task" });
    await waitFor(() => listRuns(cwd, RUNS).length === 2);
    await new Promise((r) => setTimeout(r, 50));
    const ids = listRuns(cwd, RUNS);
    const bId = ids.find((id) => id.includes("second"))!;
    // simulate another process marking the waiting run cancelled directly
    const statePath = join(cwd, RUNS, bId, "state.json");
    const st = JSON.parse(readFileSync(statePath, "utf8"));
    st.status = "cancelled";
    st.verdict = "FAIL";
    writeFileSync(statePath, JSON.stringify(st, null, 2));
    await cancelRun(env, ids.find((id) => id.includes("first"))!);
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.status).toBe("cancelled");
    expect(rb.cancelled).toBe(true);
    expect(rb.status).toBe("cancelled");
    expect(rt.callsTo("team-planner").filter((c) => c.runId === bId)).toHaveLength(0);
    expect(openRun(cwd, RUNS, bId).state.status).toBe("cancelled");
  });

  it("a cancel-request while waiting for the lock aborts the wait", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    happyHandlers(rt);
    const env = makeEnv(cwd, rt);
    // hold the lock with a live foreign owner (pid 1) that never releases
    mkdirSync(join(cwd, RUNS, ".lock"), { recursive: true });
    writeFileSync(join(cwd, RUNS, ".lock", "owner.json"), JSON.stringify({ run: "other-process-run", pid: 1, at: Date.now() }));
    writeFileSync(join(cwd, RUNS, ".lock", "heartbeat"), String(Date.now()));
    try {
      const pending = solveTask(env, { task: "waits forever" });
      await waitFor(() => listRuns(cwd, RUNS).length === 1);
      const runId = listRuns(cwd, RUNS)[0];
      await new Promise((r) => setTimeout(r, 40));
      writeFileSync(join(cwd, RUNS, runId, "cancel-request"), "remote\n");
      const res = await pending;
      expect(res.cancelled).toBe(true);
      expect(res.status).toBe("cancelled");
      const state = openRun(cwd, RUNS, runId).state;
      expect(state.steps.some((s) => s.step === "cancel" && s.status === "cancelled" && s.note?.includes("waiting for the working tree lock"))).toBe(true);
      expect(rt.callsTo("team-planner")).toHaveLength(0);
      expect(existsSync(join(cwd, RUNS, runId, "cancel-request"))).toBe(false);
    } finally {
      rmSync(join(cwd, RUNS, ".lock"), { recursive: true, force: true });
    }
  });

  it("manual solve cancelled mid-turn does not proceed to the Check", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    happyHandlers(rt);
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(res.verdict).toBe("PASS");
    // re-solve manually, but hang and cancel during the solver turn
    rt.hang.add("team-solver");
    const pending = runStep(makeEnv(cwd, rt), { run: res.run, step: "solve" });
    await waitFor(() => rt.callsTo("team-solver").length === 2);
    await cancelRun(makeEnv(cwd, rt), res.run);
    const out = await pending;
    expect(out.ok).toBe(false);
    expect(out.report).toContain("team-solve CANCELLED");
    expect(out.report).toContain("cancelled: the Check did not run");
    // no new Check step was recorded after the cancelled solve
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.status).toBe("cancelled");
    const lastCheck = state.steps.filter((s) => s.step === "test" || s.step === "verify").pop();
    expect(lastCheck?.at).toBeDefined();
    expect(state.steps.filter((s) => s.step === "test")).toHaveLength(1);
  });
});

describe("resume crash windows", () => {
  it("resume initializes a missing base snapshot", async () => {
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
    expect(existsSync(join(run.dir, "start"))).toBe(false);
    const out = await resumeRun(makeEnv(cwd, rt), run.id);
    expect(out.ok).toBe(true);
    expect(out.report).toContain("team-solve PASS");
    expect(existsSync(join(run.dir, "start"))).toBe(true);
    expect(existsSync(join(run.dir, "base.txt"))).toBe(true);
    expect(existsSync(join(run.dir, "untracked-base.json"))).toBe(true);
  });

  it("a crash at phase repair replays the repair turn without double-counting it", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    happyHandlers(rt);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    const run = createRun({ cwd, runsDirRel: RUNS, prompt: "task", options: { rounds: 2, directFirst: false, checkTimeoutMs: 15_000 } });
    // hand-build a state as a crash during the repair step would leave it:
    // the solve wrote the wrong file, the check failed, the review asks for a repair
    writeFileSync(join(cwd, "solution.txt"), "wrong");
    const prompt = "task";
    writeFileSync(
      join(run.dir, "task.md"),
      `# Task\n\n## Prompt\n\n${prompt}\n\n## Deliverable\n\nchanges\n\n## Check\n\n\`bash check.sh\`\n\n## Scope\n\n\`.\`\n\n## Done when\n\nsolution.txt is ok.\n`
    );
    writeFileSync(join(run.dir, "plan.md"), "# Plan\n");
    writeFileSync(join(run.dir, "notes.md"), "# Notes\n");
    writeFileSync(join(run.dir, "review.md"), FAIL_REVIEW(prompt, { cwd, runDir: run.dir, runId: run.id, turn: 1 }) as string);
    run.state.phase = "repair";
    run.state.round = 1;
    run.state.repairs = 0;
    run.state.check = { kind: "command", status: 1, round: 1 };
    run.state.review = "FAIL";
    run.state.status = "stalled";
    run.ledger.saveState(run.state);
    let repairs = 0;
    rt.handlers["team-repairer"] = (_p, c) => {
      repairs++;
      writeFileSync(join(c.cwd, "solution.txt"), "ok");
      writeFileSync(join(c.runDir, "repair.md"), "fixed\n");
      return "repaired";
    };
    rt.handlers["team-judge"] = () => "verdict: PASS\nok";
    const out = await resumeRun(makeEnv(cwd, rt), run.id);
    expect(out.ok).toBe(true);
    expect(repairs).toBe(1);
    const after = openRun(cwd, RUNS, run.id).state;
    expect(after.repairs).toBe(1);
    expect(after.round).toBe(2);
    expect(after.verdict).toBe("PASS");
  });

  it("a crash at phase finalize runs the finalize turn and its Check/review, not a jump to the judge", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    happyHandlers(rt);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    const run = createRun({ cwd, runsDirRel: RUNS, prompt: "task", options: { rounds: 0, directFirst: false, checkTimeoutMs: 15_000 } });
    writeFileSync(join(cwd, "solution.txt"), "wrong");
    writeFileSync(
      join(run.dir, "task.md"),
      `# Task\n\n## Prompt\n\ntask\n\n## Deliverable\n\nchanges\n\n## Check\n\n\`bash check.sh\`\n\n## Scope\n\n\`.\`\n\n## Done when\n\nsolution.txt is ok.\n`
    );
    writeFileSync(join(run.dir, "plan.md"), "# Plan\n");
    writeFileSync(join(run.dir, "notes.md"), "# Notes\n");
    writeFileSync(join(run.dir, "review.md"), "verdict: FAIL\nnot ok\n");
    run.state.phase = "finalize";
    run.state.round = 1;
    run.state.repairs = 0;
    run.state.finalized = undefined;
    run.state.check = { kind: "command", status: 1, round: 1 };
    run.state.review = "FAIL";
    run.state.status = "stalled";
    run.ledger.saveState(run.state);
    rt.handlers["team-judge"] = () => "verdict: PASS\nok";
    const reviewsBefore = rt.callsTo("team-reviewer-architecture").length;
    const out = await resumeRun(makeEnv(cwd, rt), run.id);
    expect(out.ok).toBe(true);
    // the finalize turn ran, then a fresh review of its tree
    const solverCalls = rt.callsTo("team-solver");
    expect(solverCalls).toHaveLength(1);
    expect(solverCalls[0].prompt).toContain("FINALIZE");
    expect(rt.callsTo("team-reviewer-architecture").length).toBe(reviewsBefore + 1);
    const after = openRun(cwd, RUNS, run.id).state;
    expect(after.finalized).toBe(true);
    expect(after.check?.round).toBe(2);
  });

  it("a state marked finalized but still at phase finalize runs the Check and review first", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    happyHandlers(rt);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    const run = createRun({ cwd, runsDirRel: RUNS, prompt: "task", options: { rounds: 0, directFirst: false, checkTimeoutMs: 15_000 } });
    writeFileSync(join(cwd, "solution.txt"), "ok");
    writeFileSync(
      join(run.dir, "task.md"),
      `# Task\n\n## Prompt\n\ntask\n\n## Deliverable\n\nchanges\n\n## Check\n\n\`bash check.sh\`\n\n## Scope\n\n\`.\`\n\n## Done when\n\nsolution.txt is ok.\n`
    );
    writeFileSync(join(run.dir, "plan.md"), "# Plan\n");
    writeFileSync(join(run.dir, "notes.md"), "# Notes\n");
    run.state.phase = "finalize";
    run.state.round = 2;
    run.state.repairs = 0;
    run.state.finalized = true;
    run.state.check = { kind: "command", status: 1, round: 1 };
    run.state.review = "FAIL";
    run.state.status = "stalled";
    run.ledger.saveState(run.state);
    const reviewsBefore = rt.callsTo("team-reviewer-architecture").length;
    const out = await resumeRun(makeEnv(cwd, rt), run.id);
    expect(out.ok).toBe(true);
    expect(rt.callsTo("team-reviewer-architecture").length).toBe(reviewsBefore + 1);
    expect(rt.callsTo("team-solver")).toHaveLength(0);
  });
});

describe("role outcomes, accounting and reproducer capabilities", () => {
  it("does not accept a full-tool solver reply cut off at the token limit", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = (_p, c) => {
      writeFileSync(join(c.cwd, "solution.txt"), "ok");
      return { text: "done", finish: "length" };
    };
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(rt.callsTo("team-solver")).toHaveLength(3);
    expect(rt.callsTo("team-solver")[1].prompt).toContain("cut off at the token limit");
    const state = openRun(cwd, RUNS, res.run).state;
    const solveStep = state.steps.find((s) => s.step === "solve")!;
    expect(solveStep.status).toBe("failed");
    expect(solveStep.note).toContain("cut off");
    // the deliverable on disk still passes the Check and review
    expect(res.check?.status).toBe(0);
    expect(res.review).toBe("PASS");
  });

  it("keeps cost and token totals when a later send throws", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    let calls = 0;
    rt.handlers["team-planner"] = (p, c) => {
      calls++;
      if (calls === 1) return { text: "one moment", cost: 0.01, tokens: { input: 10, output: 5 } };
      throw new Error("transport down");
    };
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    const state = openRun(cwd, RUNS, res.run).state;
    const planStep = state.steps.find((s) => s.step === "plan" && s.status === "failed")!;
    expect(planStep.note).toContain("the team-planner session failed");
    expect(planStep.cost).toBeCloseTo(0.01, 5);
    expect(planStep.tokens).toEqual({ input: 10, output: 5 });
  });

  it("reports role sessions (not step records) and their cost", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    const fill = planner();
    rt.handlers["team-planner"] = (p, c) => (c.turn === 1 ? "one moment" : String(fill(p, c)));
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    // planner (nudged once), two ideators, solver, two reviewers = 6 sessions
    expect(res.report).toContain("Role sessions: 6");
  });

  it("reproducer permissions: read tools, run-folder writes and a shell, never project edit/write", async () => {
    const { rolePermissions } = await import("../src/team/roles.js");
    const perms = rolePermissions("reproducer", ".runs", "/proj");
    expect(perms[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    expect(perms).toContainEqual({ action: "read", resource: "*", effect: "allow" });
    expect(perms).toContainEqual({ action: "shell", resource: "*", effect: "allow" });
    expect(perms).toContainEqual({ action: "write", resource: ".runs/**", effect: "allow" });
    expect(perms).toContainEqual({ action: "edit", resource: "/proj/.runs/**", effect: "allow" });
    expect(perms.some((p) => p.action === "write" && p.resource === "*" && p.effect === "allow")).toBe(false);
    expect(perms.some((p) => p.action === "edit" && p.resource === "*" && p.effect === "allow")).toBe(false);
  });

  it("a manual reproduce step after solver changes is not rejected for the existing diff", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh` and reproduce");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-reproducer"] = (_p, { runDir }) => {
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
    const again = await runStep(makeEnv(cwd, rt), { run: res.run, step: "reproduce" });
    expect(again.ok).toBe(true);
    expect(again.report).toContain("the reproduction was written and proven");
  });
});

describe("run folder containment", () => {
  it("openRun refuses a symlinked run folder that points outside the runs root", async () => {
    const cwd = repo();
    const outside = mkdtempSync(join(tmpdir(), "ts-out-"));
    dirs.push(outside);
    writeFileSync(join(outside, "state.json"), JSON.stringify({ version: 1, id: "evil", status: "done", steps: [] }));
    mkdirSync(join(cwd, RUNS), { recursive: true });
    symlinkSync(outside, join(cwd, RUNS, "evil"));
    expect(listRuns(cwd, RUNS)).toEqual([]);
    expect(() => openRun(cwd, RUNS, "evil")).toThrow(/invalid run id|no such run/);
  });

  it("a run created normally still opens and parses its task", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    happyHandlers(rt);
    rt.handlers["team-planner"] = planner();
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    expect(parseTask(readFileSync(join(res.dir, "task.md"), "utf8")).scope).toBe("`.`");
  });
});
