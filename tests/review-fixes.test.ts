// SPDX-License-Identifier: MIT
// Regression tests for the review findings: run ownership (cancellation, the
// worktree lock), verdict and status correctness, the repair budget, role
// outcomes and cutoffs, the production reproduction path, and recovery.
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/team/git.js";
import { listRuns, openRun } from "../src/team/ledger.js";
import { cancelRun, resumeRun, runStep, solveTask, statusReport, type TeamEnv } from "../src/team/loop.js";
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
  const dir = mkdtempSync(join(tmpdir(), "ts-rv-"));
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

type Reply = { text: string; outcome?: RoleTurnResult["outcome"]; finish?: string; cost?: number };
type Handler = (prompt: string, c: { cwd: string; runDir: string; runId: string; turn: number }) => Reply | string | Promise<Reply | string>;

class Rt implements RoleRuntime {
  calls: Array<{ agent: string; prompt: string; sessionID: string; runId: string; title: string }> = [];
  handlers: Record<string, Handler> = {};
  hang = new Set<string>();
  interrupted: string[] = [];
  private sessions = new Map<string, { agent: string; turns: number; runId: string; title: string }>();
  private pending = new Map<string, (r: RoleTurnResult) => void>();
  private n = 0;
  constructor(private cwd: string) {}

  private runIdOf(prompt: string): string {
    const m = /\.opencode\/team-solve\/([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(prompt);
    if (m) return m[1];
    return "";
  }

  async start(req: RoleStartRequest): Promise<{ sessionID: string }> {
    const id = `ses_${++this.n}`;
    this.sessions.set(id, { agent: req.agent, turns: 0, runId: "", title: req.title ?? "" });
    return { sessionID: id };
  }

  async send(sessionID: string, text: string): Promise<RoleTurnResult> {
    const s = this.sessions.get(sessionID);
    if (!s) throw new Error(`unknown session ${sessionID}`);
    s.turns++;
    const runId = this.runIdOf(text) || s.runId;
    if (!s.runId && runId) s.runId = runId;
    this.calls.push({ agent: s.agent, prompt: text, sessionID, runId, title: s.title });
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

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("run ownership", () => {
  it("team_cancel aborts an active run: interrupted solver, no review/judge/verify, status cancelled", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.hang.add("team-solver");
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    rt.handlers["team-judge"] = () => "verdict: PASS\nok";

    const pending = solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    await waitFor(() => rt.callsTo("team-solver").length === 1);
    const runId = listRuns(cwd, RUNS)[0];
    const msg = await cancelRun(makeEnv(cwd, rt), runId);
    expect(msg).toContain("aborted 1 active run");
    expect(msg).toContain("interrupted 1 active role session");

    const res = await pending;
    expect(res.cancelled).toBe(true);
    expect(res.status).toBe("cancelled");
    expect(res.verdict).toBe("FAIL");
    expect(rt.callsTo("team-reviewer-architecture")).toHaveLength(0);
    expect(rt.callsTo("team-judge")).toHaveLength(0);
    expect(rt.callsTo("team-solver")).toHaveLength(1);
    expect(res.report).toContain("team-solve CANCELLED");
    const state = openRun(cwd, RUNS, runId).state;
    expect(state.status).toBe("cancelled");
    expect(state.phase).not.toBe("done");
    expect(state.steps.some((s) => s.step === "cancel")).toBe(true);
    // a second cancel has nothing left to interrupt
    expect(await cancelRun(makeEnv(cwd, rt), runId)).toContain("No active role sessions");
  });

  it("team_cancel without a run id aborts an active run and a run still waiting for the tree", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.hang.add("team-solver");
    const env = makeEnv(cwd, rt);
    const a = solveTask(env, { task: "first task" });
    await waitFor(() => rt.callsTo("team-solver").length === 1);
    const b = solveTask(env, { task: "second task" });
    await waitFor(() => listRuns(cwd, RUNS).length === 2);
    await new Promise((r) => setTimeout(r, 60));
    const msg = await cancelRun(env);
    expect(msg).toContain("aborted 2 active run");
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.status).toBe("cancelled");
    expect(rb.status).toBe("cancelled");
    expect(rb.cancelled).toBe(true);
    // the waiting run never got the tree and recorded why
    const waited = openRun(cwd, RUNS, rb.run).state;
    expect(waited.status).toBe("cancelled");
    expect(waited.steps.some((s) => s.step === "cancel" && s.status === "cancelled" && s.note?.includes("waiting for the working tree lock"))).toBe(true);
  });

  it("serializes concurrent runs on one working tree: no cross-attributed files, no interleaving", async () => {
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
      await new Promise((r) => setTimeout(r, 30));
      writeFileSync(join(c.cwd, file), "ok\n");
      return "done";
    };
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;

    const env = makeEnv(cwd, rt);
    const [a, b] = await Promise.all([
      solveTask(env, { task: "alpha task: create alpha.txt" }),
      solveTask(env, { task: "beta task: create beta.txt" }),
    ]);
    expect(a.verdict).toBe("PASS");
    expect(b.verdict).toBe("PASS");
    expect(a.files).toEqual(["alpha.txt"]);
    expect(b.files).toEqual(["beta.txt"]);
    // every call of the first run finished before the second run started
    const idx = (runId: string) => rt.calls.map((c, i) => (c.runId === runId ? i : -1)).filter((i) => i >= 0);
    const first = idx(a.run);
    const second = idx(b.run);
    expect(first.length).toBeGreaterThan(0);
    expect(second.length).toBeGreaterThan(0);
    expect(Math.max(...first)).toBeLessThan(Math.min(...second));
  });
});

describe("verdict, status and outcomes", () => {
  it("counts the repair budget as repairs after the first solve (rounds 1 → 1 repair, 2 → 2)", async () => {
    for (const rounds of [1, 2]) {
      const cwd = repo();
      installCheckScript(cwd);
      const rt = new Rt(cwd);
      rt.handlers["team-planner"] = planner("`bash check.sh`");
      rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
      rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
      let solverN = 0;
      rt.handlers["team-solver"] = (_p, c) => {
        solverN++;
        writeFileSync(join(c.cwd, "solution.txt"), `wrong-${solverN}`);
        return "done";
      };
      let repairN = 0;
      rt.handlers["team-repairer"] = (_p, c) => {
        repairN++;
        writeFileSync(join(c.cwd, "solution.txt"), `wrong-r${repairN}`);
        writeFileSync(join(c.runDir, "repair.md"), `wrote wrong-r${repairN}\n`);
        return "repaired";
      };
      rt.handlers["team-reviewer-architecture"] = FAIL_REVIEW;
      rt.handlers["team-reviewer-implementation"] = FAIL_REVIEW;
      const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds });
      expect(rt.callsTo("team-repairer")).toHaveLength(rounds);
      const state = openRun(cwd, RUNS, res.run).state;
      expect(state.repairs).toBe(rounds);
      // the one finalize turn ran after the budget was spent
      expect(state.finalized).toBe(true);
      expect(rt.callsTo("team-solver").length).toBeGreaterThanOrEqual(2);
      expect(res.verdict).toBe("FAIL");
    }
  });

  it("does not pass a run with no deliverable and no affirmative judge", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`test -f README.md`"); // passes on the tree as found
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = () => "nothing to change"; // silent: no target met
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    // judge unset: its empty reply is no verdict
    const res = await solveTask(makeEnv(cwd, rt), { task: "Check README", rounds: 0 });
    expect(res.verdict).toBe("FAIL");
    // the judge was asked for a verdict and nudged twice when it gave none
    expect(rt.callsTo("team-judge")).toHaveLength(3);
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.steps.some((s) => s.step === "solve" && s.status === "failed")).toBe(true);
  });

  it("passes a no-change run only when the judge affirms that no change was needed", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`test -f README.md`");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = () => "nothing to change";
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    rt.handlers["team-judge"] = () => "verdict: PASS\nREADME.md already satisfies the request; no change needed";
    const res = await solveTask(makeEnv(cwd, rt), { task: "Check README", rounds: 0 });
    expect(res.verdict).toBe("PASS");
    expect(res.judge).toBe("PASS");
  });

  it("does not pass on a passing Check when both review and judge gave no verdict", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = () => "Let me think about this diff.";
    rt.handlers["team-reviewer-implementation"] = () => "Let me think about this diff.";
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(res.review).toBe("none");
    expect(res.judge).toBe("none");
    expect(res.verdict).toBe("FAIL");
  });

  it("keeps status failed and the error when the driver throws", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner();
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    expect(res.verdict).toBe("PASS");
    // corrupt the phase so the driver throws on resume
    const statePath = join(res.dir, "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.phase = "bogus";
    state.status = "stalled";
    state.verdict = undefined;
    writeFileSync(statePath, JSON.stringify(state, null, 2));
    const out = await resumeRun(makeEnv(cwd, rt), res.run);
    expect(out.ok).toBe(false);
    expect(out.report).toContain("Error: unknown phase: bogus");
    const after = JSON.parse(readFileSync(statePath, "utf8"));
    expect(after.status).toBe("failed");
    expect(after.verdict).toBe("FAIL");
    expect(after.error).toContain("unknown phase: bogus");
  });

  it("nudges a failed solver turn and accepts the completed retry", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    let n = 0;
    rt.handlers["team-solver"] = (_p, c) => {
      n++;
      if (n === 1) return { text: "", outcome: "failed" };
      return writeOk(_p, c);
    };
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(res.verdict).toBe("PASS");
    expect(rt.callsTo("team-solver")).toHaveLength(2);
    expect(rt.callsTo("team-solver")[1].prompt).toContain("did not complete");
  });

  it("does not accept a truncated (token-cutoff) reviewer reply as a verdict", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = () => ({ text: "verdict: PASS\nok", finish: "length" });
    rt.handlers["team-reviewer-implementation"] = () => ({ text: "verdict: PASS\nok", finish: "length" });
    rt.handlers["team-judge"] = () => "verdict: PASS\nok";
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(rt.callsTo("team-reviewer-architecture")).toHaveLength(3);
    expect(rt.callsTo("team-reviewer-architecture")[1].prompt).toContain("cut off at the token limit");
    expect(res.review).toBe("none");
    // the judge (a complete reply) decides instead
    expect(res.judge).toBe("PASS");
    expect(res.verdict).toBe("PASS");
  });

  it("eventually feeds a reviewer that never answers into the judge, not into a PASS", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = () => ({ text: "verdict: PASS\nok", outcome: "failed" });
    rt.handlers["team-reviewer-implementation"] = () => ({ text: "verdict: PASS\nok", outcome: "failed" });
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(rt.callsTo("team-reviewer-architecture")).toHaveLength(3);
    expect(res.review).toBe("none");
    expect(res.verdict).toBe("FAIL");
    expect(rt.callsTo("team-reviewer-architecture")[1].prompt).toContain("did not complete");
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.steps.some((s) => s.step === "review-architecture" && s.status === "failed" && s.note?.includes("failed"))).toBe(true);
  });

  it("accumulates cost, tokens and duration across nudges", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    const fill = planner("`test -f solution.txt`");
    rt.handlers["team-planner"] = (p, c) => {
      if (c.turn === 1) return { text: "one moment", cost: 0.01 };
      return { text: String(fill(p, c)), cost: 0.02 };
    };
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    const state = openRun(cwd, RUNS, res.run).state;
    const planStep = state.steps.find((s) => s.step === "plan")!;
    expect(planStep.cost).toBeCloseTo(0.03, 5);
    expect(state.totalCost!).toBeGreaterThanOrEqual(0.03);
  });

  it("appends the review and the judge to notes.md", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("judge");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    rt.handlers["team-judge"] = () => "verdict: PASS\nlooks right";
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    const notes = readFileSync(join(res.dir, "notes.md"), "utf8");
    expect(notes).toContain("## Review (round 1)");
    expect(notes).toContain("verdict: PASS");
    expect(notes).toContain("## Judge");
    expect(notes).toContain("looks right");
  });
});

describe("reproduction production path", () => {
  function reproducerScript(content: string): Handler {
    return (_p, { runDir }) => {
      const repro = join(runDir, "repro");
      writeFileSync(repro, content);
      chmodSync(repro, 0o755);
      return "wrote repro";
    };
  }

  it("a reproducer writes the script and the harness proves it fails on the clean tree", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh` and the reproduce script");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-reproducer"] = reproducerScript("#!/usr/bin/env bash\ngrep -qx ok solution.txt 2>/dev/null\n");
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(res.verdict).toBe("PASS");
    expect(res.check?.kind).toBe("command+repro");
    expect(res.check?.status).toBe(0);
    expect(readFileSync(join(res.dir, "repro-baseline-status.txt"), "utf8").trim()).toBe("2");
    expect(readFileSync(join(res.dir, "repro-baseline.log"), "utf8").length).toBeGreaterThanOrEqual(0);
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.steps.some((s) => s.step === "reproduce-proof" && s.status === "ok")).toBe(true);
    const log = readFileSync(join(res.dir, "round-1-check.log"), "utf8");
    expect(log).toContain("reproduction: passes (exit 0)");
  });

  it("a reproducer that writes a reproduction passing on the clean tree is told, and the Check runs without it", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh` and the reproduce script");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-reproducer"] = reproducerScript("#!/usr/bin/env bash\nexit 0\n");
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
    expect(rt.callsTo("team-reproducer")).toHaveLength(3);
    expect(rt.callsTo("team-reproducer")[1].prompt).toContain("reproduces nothing");
    expect(readFileSync(join(res.dir, "repro-baseline-status.txt"), "utf8").trim()).toBe("0");
    const log = readFileSync(join(res.dir, "round-1-check.log"), "utf8");
    expect(log).toContain("no reproduction: none was written that fails");
    const state = openRun(cwd, RUNS, res.run).state;
    expect(state.steps.some((s) => s.step === "reproduce-proof" && s.status === "skipped")).toBe(true);
    // the Check still passed on its command alone; review said PASS
    expect(res.check?.status).toBe(0);
  });
});

describe("recovery and manual steps", () => {
  it("reconciles a stale running run, reports it stalled, and resumes it from its recorded phase", async () => {
    const cwd = repo();
    const rt = new Rt(cwd);
    installCheckScript(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
    rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok" });
    expect(res.verdict).toBe("PASS");

    // Simulate a crash after solve+test: the state says running at phase "review".
    const statePath = join(res.dir, "state.json");
    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    saved.phase = "review";
    saved.status = "running";
    saved.verdict = undefined;
    writeFileSync(statePath, JSON.stringify(saved, null, 2));

    expect(statusReport(cwd, RUNS)).toContain("[stalled]");
    const one = statusReport(cwd, RUNS, res.run);
    expect(one).toContain("Status: stalled");
    expect(one).toContain("Resume with team_run");
    expect(openRun(cwd, RUNS, res.run).state.status).toBe("stalled");

    const before = rt.callsTo("team-reviewer-architecture").length;
    const out = await resumeRun(makeEnv(cwd, rt), res.run);
    expect(out.ok).toBe(true);
    expect(out.report).toContain("team-solve PASS");
    expect(rt.callsTo("team-reviewer-architecture").length).toBe(before + 1);
    expect(rt.callsTo("team-solver")).toHaveLength(1); // the solve phase was not repeated
    const after = openRun(cwd, RUNS, res.run).state;
    expect(after.status).toBe("done");
    expect(after.verdict).toBe("PASS");
    expect(after.steps.some((s) => s.step === "resume")).toBe(true);
  });

  it("a manual plan rerun keeps the Check and Scope overrides the person gave", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    rt.handlers["team-planner"] = planner("`bash check.sh`");
    rt.handlers["team-solver"] = writeOk;
    rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
    rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
    const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", check: "test -f solution.txt" });
    expect(parseTask(readFileSync(join(res.dir, "task.md"), "utf8")).check).toBe("`test -f solution.txt`");
    await runStep(makeEnv(cwd, rt), { run: res.run, step: "plan" });
    expect(parseTask(readFileSync(join(res.dir, "task.md"), "utf8")).check).toBe("`test -f solution.txt`");
  });
});
