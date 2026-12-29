// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCheck } from "../src/team/check.js";
import { gatherContext } from "../src/team/context.js";
import { git } from "../src/team/git.js";
import { judgeUserMessage, repairUserMessage, reviewUserMessage } from "../src/team/prompts.js";
import { restorePatch, savePatch, trackedAtBase, ensureHead, computeChanges, captureBase } from "../src/team/snapshot.js";
import { parseTask } from "../src/team/task.js";
import { teamTools } from "../src/team/tools.js";
import { DEFAULT_OPTIONS } from "../src/team/options.js";
import type { RoleRuntime } from "../src/team/runtime.js";

const RUNS = ".runs";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function tmpRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ts-edge-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

function plainDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ts-edge-plain-"));
  dirs.push(dir);
  return dir;
}

function task(check: string, scope = "`.`"): string {
  return `# Task\n\n## Prompt\n\nDo it.\n\n## Deliverable\n\nchanges\n\n## Check\n\n${check}\n\n## Scope\n\n${scope}\n\n## Done when\n\nIt works.\n`;
}

describe("context edges", () => {
  it("walks a non-git tree for scope . (nested dirs, README, runs dir excluded)", async () => {
    const cwd = plainDir();
    mkdirSync(join(cwd, "src", "deep"), { recursive: true });
    writeFileSync(join(cwd, "src", "deep", "x.ts"), "x\n");
    writeFileSync(join(cwd, "README.md"), "# Plain\n");
    mkdirSync(join(cwd, ".runs", "r1"), { recursive: true });
    writeFileSync(join(cwd, ".runs", "r1", "secret.md"), "internal\n");
    const runDir = join(cwd, ".runs", "r1");
    const out = gatherContext({ cwd, runDir, taskMd: task("judge"), planMd: "p", excludeRel: ".runs" });
    expect(out).toContain("src/deep/x.ts");
    expect(out).toContain("# README.md");
    expect(out).not.toContain("secret.md");
  });

  it("notes a scoped path that does not exist yet", async () => {
    const cwd = plainDir();
    const runDir = join(cwd, ".runs", "r1");
    mkdirSync(runDir, { recursive: true });
    const out = gatherContext({ cwd, runDir, taskMd: task("judge", "`made/up.ts`"), planMd: "", excludeRel: ".runs" });
    expect(out).toContain("made/up.ts: not there yet");
  });
});

describe("prompt caps", () => {
  it("truncates a huge diff and check log in the review message", async () => {
    const msg = reviewUserMessage({
      taskMd: "t",
      diff: "d".repeat(70_000),
      checkLog: "c".repeat(25_000),
      checkStatus: 1,
      round: 1,
    });
    expect(msg).toContain("diff truncated");
    expect(msg).toContain("Check output truncated");
    expect(msg).toContain("1 (the Check FAILED)");
  });

  it("includes the reproduction and the none status in the judge message", async () => {
    const msg = judgeUserMessage({
      taskMd: "t",
      diff: "",
      checkLog: "c",
      checkStatus: 3,
      checkKind: "repro",
      repro: "repro exits 0 now",
    });
    expect(msg).toContain("# The reproduction");
    expect(msg).toContain("Check: repro, status none");
    expect(msg).toContain("(nothing changed)");
  });

  it("adds the switch-approach warning only from repair round 2 and passes feedback", async () => {
    const first = repairUserMessage(".runs/r", 1, 3);
    expect(first).toContain("repair round 1 of 3");
    expect(first).not.toContain("switch to a DIFFERENT approach");
    const second = repairUserMessage(".runs/r", 2, 3, "keep it small");
    expect(second).toContain("switch to a DIFFERENT approach");
    expect(second).toContain("proposal files in the run folder and the alternatives in plan.md");
    expect(second).not.toContain("proposals in notes.md");
    expect(second).toContain("keep it small");
  });
});

describe("check edges", () => {
  function setup(check: string) {
    const cwd = tmpRepo();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    const md = task(check);
    writeFileSync(join(runDir, "task.md"), md);
    const run = (extra = {}) =>
      runCheck({
        cwd,
        runDir,
        taskMd: md,
        timeoutMs: 20_000,
        changed: [],
        scopeSection: parseTask(md).scope,
        isTrackedAtBase: () => false,
        exists: () => false,
        ...extra,
      });
    return { cwd, runDir, run };
  }

  it("times out a Check command and fails it", async () => {
    const { run } = setup("`sleep 2`");
    const r = await run({ timeoutMs: 80 });
    expect(r.status).toBe(1);
    expect(r.log).toContain("timed out");
  });

  it("fails samples when expected output is missing or no inputs exist", async () => {
    const { cwd, run } = setup("samples");
    mkdirSync(join(cwd, "tests"));
    writeFileSync(join(cwd, "tests", "1.in"), "x\n");
    writeFileSync(join(cwd, "solution.py"), "print('x')\n");
    let r = await run();
    expect(r.status).toBe(1);
    expect(r.log).toContain("missing tests/1.out");
    // with no tests/*.in left, samples has nothing to run and the judge decides
    rmSync(join(cwd, "tests"), { recursive: true, force: true });
    mkdirSync(join(cwd, "tests"));
    r = await run();
    expect(r.status).toBe(3);
    expect(r.kind).toBe("judge");
  });

  it("says a reproduction was not proven when no baseline status exists", async () => {
    const { runDir, run } = setup("`test -f a.txt` and reproduce");
    const repro = join(runDir, "repro");
    writeFileSync(repro, "#!/usr/bin/env bash\nexit 1\n");
    chmodSync(repro, 0o755);
    const r = await run();
    expect(r.kind).toBe("command");
    expect(r.log).toContain("no reproduction: none was written");
  });

  it("turns a judge Check with a proven reproduction into kind repro", async () => {
    const { runDir, run, cwd } = setup("judge and reproduce");
    const repro = join(runDir, "repro");
    writeFileSync(repro, "#!/usr/bin/env bash\ntest -f fixed.txt\n");
    chmodSync(repro, 0o755);
    writeFileSync(join(runDir, "repro-baseline-status.txt"), "1\n");
    writeFileSync(join(cwd, "fixed.txt"), "ok\n");
    const r = await run();
    expect(r.kind).toBe("repro");
    expect(r.status).toBe(0);
  });

  it("says the change did nothing when an unparseable baseline log repeats with nothing in scope changed", async () => {
    const { runDir, run, cwd } = setup("`echo broken; exit 1`");
    writeFileSync(join(runDir, "baseline-status.txt"), "1\n");
    writeFileSync(join(runDir, "baseline-check.log"), "check: x\nbroken\n");
    writeFileSync(join(cwd, "a.txt"), "changed\n");
    const r = await run({ changed: [{ added: 1, removed: 0, path: "out-of-scope.txt" }], scopeSection: "`src/`" });
    expect(r.status).toBe(1);
    expect(r.log).toContain("did nothing it can see");
  });
});

describe("snapshot edges", () => {
  it("reports binary new files and deleted files", async () => {
    const cwd = tmpRepo();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    writeFileSync(join(cwd, "bin.dat"), Buffer.from([0, 1, 2, 3]));
    rmSync(join(cwd, "a.txt"));
    const { changed } = computeChanges(cwd, runDir, RUNS);
    const by = Object.fromEntries(changed.map((c) => [c.path, c]));
    expect(by["bin.dat"].added).toBeNull();
    expect(by["a.txt"].removed).toBe(1);
    expect(trackedAtBase(cwd, runDir, "a.txt")).toBe(true);
    expect(trackedAtBase(cwd, runDir, "nope.txt")).toBe(false);
    expect(ensureHead(cwd, runDir)).toBeNull();
  });

  it("does nothing outside git: no patches, no reset, no head", async () => {
    const cwd = plainDir();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    expect(savePatch(cwd, runDir, "best", RUNS)).toEqual({ files: 0, path: "" });
    expect(restorePatch(cwd, runDir, "best", RUNS)).toBe(false);
    expect(ensureHead(cwd, runDir)).toBeNull();
    expect(trackedAtBase(cwd, runDir, "a.txt")).toBe(false);
  });
});

describe("tools edges", () => {
  class SilentRuntime implements RoleRuntime {
    calls: Array<{ agent: string; prompt: string }> = [];
    private n = 0;
    constructor(private cwd: string) {}
    async start() {
      return { sessionID: `s${++this.n}` };
    }
    async send(sessionID: string, text: string) {
      this.calls.push({ agent: "", prompt: text });
      return { sessionID, text: "", outcome: "succeeded" as const, durationMs: 1 };
    }
    async interrupt() {}
  }

  it("team_solve passes check, scope, rounds and directFirst through", async () => {
    const cwd = tmpRepo();
    const rt = new SilentRuntime(cwd);
    let seen: Record<string, unknown> | undefined;
    const tools = teamTools(async () => ({
      cwd,
      runsDirRel: RUNS,
      options: DEFAULT_OPTIONS,
      runtime: rt,
      progress: (u) => {
        seen = { ...u };
      },
    }));
    const solve = tools.find((t) => t.name === "team_solve")!;
    const res = await solve.execute(
      { task: "do it", check: "test -f a.txt", scope: [".", 42], rounds: 0, directFirst: false },
      {}
    );
    // the check override (`test -f a.txt`) passes on the existing file, but the
    // silent roles produced no deliverable and no affirmative verdict: FAIL
    expect(res.metadata!.verdict).toBe("FAIL");
    const runs = await tools.find((t) => t.name === "team_run")!;
    const status = await tools.find((t) => t.name === "team_status")!;
    const cancel = await tools.find((t) => t.name === "team_cancel")!;
    const run = String(res.metadata!.run);
    expect((await cancel.execute({ run }, {})).content).toContain("No active role sessions");
    await expect(status.execute({ run: "nope" }, {})).rejects.toThrow(/no such run/);
    await expect(runs.execute({ run, step: "dance" }, {})).rejects.toThrow(/step must be one of/);
    expect(seen).toBeDefined();
  });

  it("team_solve applies a check override to task.md before the check runs", async () => {
    const { solveTask } = await import("../src/team/loop.js");
    const cwd = tmpRepo();
    const rt = new SilentRuntime(cwd);
    const res = await solveTask(
      { cwd, runsDirRel: RUNS, options: { ...DEFAULT_OPTIONS, rounds: 0, checkTimeoutMs: 5000 }, runtime: rt },
      { task: "do it", check: "test -f a.txt", scope: ["."] }
    );
    const md = readFileSync(join(res.dir, "task.md"), "utf8");
    expect(parseTask(md).check).toBe("`test -f a.txt`");
    expect(parseTask(md).scope).toBe("`.`");
  });
});
