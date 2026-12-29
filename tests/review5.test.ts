// SPDX-License-Identifier: MIT
// Regression tests for the fifth review: pre-wait persistence failure releases
// ownership, a failed manual step forces FAIL and cannot resume as a success,
// and path-only legacy snapshots keep their untracked-file exclusions.
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/team/git.js";
import { createRun, Ledger, openRun } from "../src/team/ledger.js";
import { isActiveRun, resumeRun, runStep, solveTask, type TeamEnv } from "../src/team/loop.js";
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
  const dir = mkdtempSync(join(tmpdir(), "ts-r5-"));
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
  rt.handlers["team-planner"] = planner("`bash check.sh`");
  rt.handlers["team-ideator-architecture"] = () => "Proposal A.";
  rt.handlers["team-ideator-implementation"] = () => "Proposal B.";
  rt.handlers["team-solver"] = writeOk;
  rt.handlers["team-reviewer-architecture"] = PASS_REVIEW;
  rt.handlers["team-reviewer-implementation"] = PASS_REVIEW;
}

async function passingRun(): Promise<{ cwd: string; rt: Rt; runId: string; dir: string }> {
  const cwd = repo();
  installCheckScript(cwd);
  const rt = new Rt(cwd);
  happyHandlers(rt);
  const res = await solveTask(makeEnv(cwd, rt), { task: "Create solution.txt containing ok", rounds: 0 });
  expect(res.verdict).toBe("PASS");
  return { cwd, rt, runId: res.run, dir: res.dir };
}

describe("pre-wait persistence failure", () => {
  it("releases active ownership when the first state write fails, and a retry is not 'already active'", async () => {
    const { cwd, rt, runId } = await passingRun();
    const spy = vi.spyOn(Ledger.prototype, "saveState").mockImplementationOnce(() => {
      throw new Error("synthetic disk failure");
    });
    const out = await runStep(makeEnv(cwd, rt), { run: runId, step: "review" });
    spy.mockRestore();
    expect(out.ok).toBe(false);
    expect(out.report).toContain("synthetic disk failure");
    expect(isActiveRun(cwd, runId)).toBe(false);
    const state = openRun(cwd, RUNS, runId).state;
    expect(state.status).toBe("failed");
    expect(state.verdict).toBe("FAIL");
    expect(state.error).toContain("synthetic disk failure");
    // a subsequent manual step runs: no leaked "already active" ownership
    const again = await runStep(makeEnv(cwd, rt), { run: runId, step: "verify" });
    expect(again.ok).toBe(true);
    expect(again.report).toContain("verdict: PASS");
    expect(openRun(cwd, RUNS, runId).state.status).toBe("done");
  });
});

describe("failed manual steps after a PASS", () => {
  it("forces FAIL, retires the old PASS, and resume reports nothing to resume", async () => {
    const { cwd, rt, runId } = await passingRun();
    const spy = vi.spyOn(Ledger.prototype, "append").mockImplementationOnce(() => {
      throw new Error("synthetic append failure");
    });
    const out = await runStep(makeEnv(cwd, rt), { run: runId, step: "review", feedback: "please look again" });
    spy.mockRestore();
    expect(out.ok).toBe(false);
    expect(out.report).toContain("synthetic append failure");
    const state = openRun(cwd, RUNS, runId).state;
    expect(state.status).toBe("failed");
    expect(state.verdict).toBe("FAIL");
    expect(state.phase).toBe("done");
    const resumed = await resumeRun(makeEnv(cwd, rt), runId);
    expect(resumed.ok).toBe(false);
    expect(resumed.report).toContain("nothing to resume");
    expect(resumed.report).not.toContain("is already done");
  });

  it("clears the old verdict as soon as manual work starts", async () => {
    const { cwd, rt, runId, dir } = await passingRun();
    // fail the first step of a manual review after state reload: inject on append so nothing advanced
    const spy = vi.spyOn(Ledger.prototype, "append").mockImplementationOnce(() => {
      throw new Error("boom");
    });
    await runStep(makeEnv(cwd, rt), { run: runId, step: "review", feedback: "x" });
    spy.mockRestore();
    // even if the failure happened before any phase advanced, the PASS is gone
    const after = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    expect(after.verdict).toBe("FAIL");
    expect(after.status).toBe("failed");
  });
});

describe("path-only legacy snapshots", () => {
  it("keeps a pre-existing untracked file excluded after migration", async () => {
    const cwd = repo();
    installCheckScript(cwd);
    const rt = new Rt(cwd);
    happyHandlers(rt);
    rt.handlers["team-judge"] = () => "verdict: PASS\nok";
    // pre-existing untracked file that existed when the legacy run started
    writeFileSync(join(cwd, "scratch.txt"), "pre-existing\n");
    const run = createRun({
      cwd,
      runsDirRel: RUNS,
      prompt: "task",
      options: { rounds: 1, directFirst: false, checkTimeoutMs: 15_000 },
      capture: false,
    });
    // path-only legacy snapshot: base/head + untracked-before.txt, no manifest, no completion marker
    const head = git(cwd, ["rev-parse", "HEAD"]).stdout.trim();
    writeFileSync(join(run.dir, "start"), String(Date.now()));
    writeFileSync(join(run.dir, "base.txt"), `${head}\n`);
    writeFileSync(join(run.dir, "head.txt"), "main\n");
    writeFileSync(join(run.dir, "untracked-before.txt"), "scratch.txt\n");
    // the run's edit is in the tree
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

    const out = await resumeRun(makeEnv(cwd, rt), run.id);
    expect(out.ok).toBe(true);
    expect(out.report).toContain("Files changed: solution.txt");
    expect(out.report).not.toContain("scratch.txt");
    // migrated manifest exists with the path recorded, without invented content
    const manifest = JSON.parse(readFileSync(join(run.dir, "untracked-base.json"), "utf8"));
    expect(manifest.files["scratch.txt"]).toMatchObject({ kind: "file", sha256: "" });
    expect(existsSync(join(run.dir, "untracked-base", "scratch.txt"))).toBe(false);
    // the pre-existing file is untouched and not part of the saved best patch
    expect(readFileSync(join(cwd, "scratch.txt"), "utf8")).toBe("pre-existing\n");
    const patch = readFileSync(join(run.dir, "best.patch"), "utf8");
    expect(patch).toContain("solution.txt");
    expect(patch).not.toContain("scratch.txt");
  });
});
