// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/team/git.js";
import { DEFAULT_OPTIONS } from "../src/team/options.js";
import type { RoleRuntime, RoleStartRequest, RoleTurnResult } from "../src/team/runtime.js";
import { TEAM_TOOL_NAMES, teamTools, type ToolExecContext } from "../src/team/tools.js";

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
  const dir = mkdtempSync(join(tmpdir(), "ts-tools-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, "README.md"), "# demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

class Runtime implements RoleRuntime {
  started: RoleStartRequest[] = [];
  private n = 0;
  constructor(private cwd: string) {}
  private runDir(): string {
    const root = join(this.cwd, RUNS);
    return join(root, readdirSync(root).sort().pop()!);
  }
  async start(req: RoleStartRequest) {
    this.started.push(req);
    return { sessionID: `ses_${++this.n}` };
  }
  async send(sessionID: string, _text: string): Promise<RoleTurnResult> {
    const agent = this.started.find((_, i) => `ses_${i + 1}` === sessionID)?.agent;
    if (agent === "team-planner") {
      const runDir = this.runDir();
      writeFileSync(
        join(runDir, "task.md"),
        `# Task\n\n## Prompt\n\n${readFileSync(join(runDir, "prompt.md"), "utf8")}\n\n## Deliverable\n\nchanges to this tree\n\n## Check\n\n\`test -f solution.txt\`\n\n## Scope\n\n\`.\`\n\n## Done when\n\nsolution.txt exists.\n`
      );
      writeFileSync(join(runDir, "plan.md"), "# Plan\n");
      writeFileSync(join(runDir, "notes.md"), "# Notes\n");
      return { sessionID, text: "planned", outcome: "succeeded", durationMs: 1 };
    }
    if (agent === "team-ideator-architecture" || agent === "team-ideator-implementation") {
      return { sessionID, text: "a proposal", outcome: "succeeded", durationMs: 1 };
    }
    if (agent === "team-solver") {
      writeFileSync(join(this.cwd, "solution.txt"), "ok");
      return { sessionID, text: "done", outcome: "succeeded", durationMs: 1 };
    }
    if (agent === "team-reviewer-architecture" || agent === "team-reviewer-implementation")
      return { sessionID, text: "verdict: PASS\nfine", outcome: "succeeded", durationMs: 1 };
    return { sessionID, text: "", outcome: "succeeded", durationMs: 1 };
  }
  async interrupt() {}
}

describe("teamTools", () => {
  it("defines the four team tools with schemas", () => {
    const tools = teamTools(() => {
      throw new Error("not called");
    });
    expect(tools.map((t) => t.name)).toEqual([...TEAM_TOOL_NAMES]);
    const solve = tools.find((t) => t.name === "team_solve")!;
    expect((solve.input as { required: string[] }).required).toEqual(["task"]);
    const run = tools.find((t) => t.name === "team_run")!;
    expect((run.input as { properties: { step: { enum: string[] } } }).properties.step.enum).toEqual([
      "plan",
      "reproduce",
      "ideate",
      "solve",
      "review",
      "repair",
      "finalize",
      "judge",
      "verify",
      "resume",
    ]);
    for (const t of tools) expect(t.description.length).toBeGreaterThan(40);
  });

  it("team_solve runs the loop with the caller's session as parent and returns a report", async () => {
    const cwd = repo();
    const rt = new Runtime(cwd);
    const progress: Array<{ status?: string }> = [];
    const tools = teamTools(() => ({
      cwd,
      runsDirRel: RUNS,
      options: { ...DEFAULT_OPTIONS, checkTimeoutMs: 15_000, roleTimeoutMs: 30_000 },
      runtime: rt,
      parentSessionID: "arch-session",
      progress: (u) => {
        progress.push(u);
      },
    }));
    const solve = tools.find((t) => t.name === "team_solve")!;
    const ctx: ToolExecContext = { sessionID: "arch-session" };
    const res = await solve.execute({ task: "Create solution.txt" }, ctx);
    expect(res.metadata).toMatchObject({ verdict: "PASS", status: "done", files: ["solution.txt"], review: "PASS" });
    expect(res.content).toContain("team-solve PASS");
    expect(rt.started.every((s) => s.parentID === "arch-session")).toBe(true);
    expect(progress.some((p) => p.status?.includes("Solver"))).toBe(true);

    const status = tools.find((t) => t.name === "team_status")!;
    const st = await status.execute({ run: res.metadata!.run }, ctx);
    expect(st.content).toContain("— PASS");
  });

  it("rejects a missing task and an unknown step", async () => {
    const cwd = repo();
    const tools = teamTools(() => ({
      cwd,
      runsDirRel: RUNS,
      options: DEFAULT_OPTIONS,
      runtime: new Runtime(cwd),
    }));
    await expect(tools[0].execute({}, {})).rejects.toThrow(/task is required/);
    await expect(tools[1].execute({ run: "x", step: "dance" }, {})).rejects.toThrow(/step must be one of/);
    await expect(tools[1].execute({ run: "x", step: "plan" }, {})).rejects.toThrow(/no such run/);
  });

  it("team_status lists no runs in a fresh project", async () => {
    const cwd = repo();
    const tools = teamTools(() => ({ cwd, runsDirRel: RUNS, options: DEFAULT_OPTIONS, runtime: new Runtime(cwd) }));
    const res = await tools.find((t) => t.name === "team_status")!.execute({}, {});
    expect(res.content).toContain("No team-solve runs");
  });
});
