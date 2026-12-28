// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFailures, proveReproduction, runBaseline, runCheck } from "../src/team/check.js";
import { captureBase } from "../src/team/snapshot.js";
import { git } from "../src/team/git.js";
import { parseTask } from "../src/team/task.js";

const RUNS = ".opencode/team-solve";

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ts-check-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

const dirs: string[] = [];
function tmpRepo(): string {
  const d = makeRepo();
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function taskMd(check: string, scope = "`.`"): string {
  return `# Task\n\n## Prompt\n\nDo it.\n\n## Deliverable\n\nchanges\n\n## Check\n\n${check}\n\n## Scope\n\n${scope}\n\n## Done when\n\nIt works.\n`;
}

function setup(check: string, opts?: { hasSamples?: boolean; scope?: string }) {
  const cwd = tmpRepo();
  const runDir = join(cwd, RUNS, "r1");
  mkdirSync(runDir, { recursive: true });
  captureBase(cwd, runDir, RUNS);
  const md = taskMd(check, opts?.scope);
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
  return { cwd, runDir, md, run };
}

describe("parseFailures", () => {
  it("reads pytest's FAILED/ERROR lines and closing summary", async () => {
    const log = `collected 3 items\n
FAILED tests/test_a.py::test_one - assert 1 == 2
ERROR tests/test_b.py::test_setup - boom
2 failed, 1 passed in 0.42s
`;
    expect(parseFailures(log)).toEqual(["tests/test_a.py::test_one", "tests/test_b.py::test_setup"]);
  });

  it("returns null when pytest's count does not match its listed failures", async () => {
    const log = `FAILED tests/test_a.py::test_one - assert\n3 failed, 1 passed in 0.4s\n`;
    expect(parseFailures(log)).toBeNull();
  });

  it("reads unittest/Django failures and their summary", async () => {
    const log = `test_x (mod.Class) ... FAIL
FAIL: test_x (mod.Class)
Ran 2 tests in 0.3s

FAILED (failures=1)
`;
    expect(parseFailures(log)).toEqual(["test_x (mod.Class)"]);
    expect(parseFailures(`Ran 2 tests in 0.3s\n\nOK\n`)).toBeNull(); // a finished run that lists none
  });

  it("reads go test --- FAIL lines and failed packages", async () => {
    const log = `=== RUN   TestAdd
--- FAIL: TestAdd (0.00s)
--- FAIL: TestSub (0.00s)
FAIL\texample.com/pkg\t0.03s
`;
    expect(parseFailures(log)).toEqual(["TestAdd", "TestSub", "package example.com/pkg"]);
  });

  it("returns null for a log that lists no tests at all", async () => {
    expect(parseFailures("ok\n")).toBeNull();
    expect(parseFailures("command not found")).toBeNull();
  });
});

describe("runCheck", () => {
  it("runs a command Check and records the status", async () => {
    const { runDir, run, cwd } = setup("`test -f a.txt`");
    writeFileSync(join(cwd, "a.txt"), "one\nchanged\n");
    const r = await run();
    expect(r.kind).toBe("command");
    expect(r.status).toBe(0);
    expect(r.log).toContain("check: test -f a.txt");
    expect(readFileSync(join(runDir, "test-status.txt"), "utf8").trim()).toBe("0");
    expect(readFileSync(join(runDir, "check-kind.txt"), "utf8").trim()).toBe("command");
  });

  it("fails a command Check that exits non-zero", async () => {
    const { run } = setup("`test -f missing.txt`");
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.kind).toBe("command");
  });

  it("passes when the change fixes a pre-existing failure and adds none", async () => {
    const { runDir, run, cwd } = setup("`cat failing.log; exit 1`");
    writeFileSync(
      join(runDir, "baseline-status.txt"),
      "1\n"
    );
    writeFileSync(
      join(runDir, "baseline-check.log"),
      "check: x\nFAILED tests/test_a.py::test_one - x\nFAILED tests/test_env.py::test_env - machine\n2 failed in 0.1s\n"
    );
    writeFileSync(join(cwd, "failing.log"), "FAILED tests/test_env.py::test_env - machine\n1 failed in 0.1s\n");
    const r = await run();
    expect(r.status).toBe(0);
    expect(r.log).toContain("this change fixes");
    expect(r.log).toContain("tests/test_a.py::test_one");
  });

  it("fails when the same test fails and no file of the Scope changed", async () => {
    const { runDir, run, cwd } = setup("`cat failing.log; exit 1`");
    writeFileSync(join(runDir, "baseline-status.txt"), "1\n");
    writeFileSync(join(runDir, "baseline-check.log"), "check: x\nFAILED tests/test_a.py::test_one - x\n1 failed in 0.1s\n");
    writeFileSync(join(cwd, "failing.log"), "FAILED tests/test_a.py::test_one - x\n1 failed in 0.1s\n");
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.log).toContain("did nothing it can see");
  });

  it("leaves the decision to the judge when the same test fails but the change touched files in scope", async () => {
    const { runDir, run, cwd } = setup("`cat failing.log; exit 1`");
    writeFileSync(join(runDir, "baseline-status.txt"), "1\n");
    writeFileSync(join(runDir, "baseline-check.log"), "check: x\nFAILED tests/test_a.py::test_one - x\n1 failed in 0.1s\n");
    writeFileSync(join(cwd, "failing.log"), "FAILED tests/test_a.py::test_one - x\n1 failed in 0.1s\n");
    const r = await run({ changed: [{ added: 2, removed: 0, path: "a.txt" }], isTrackedAtBase: () => true });
    expect(r.status).toBe(3);
    expect(r.kind).toBe("judge");
    expect(r.log).toContain("fixes none of its failures");
  });

  it("fails when the change adds a new failing test to a failing baseline", async () => {
    const { runDir, run, cwd } = setup("`cat failing.log; exit 1`");
    writeFileSync(join(runDir, "baseline-status.txt"), "1\n");
    writeFileSync(join(runDir, "baseline-check.log"), "check: x\nFAILED tests/test_a.py::test_one - x\n1 failed in 0.1s\n");
    writeFileSync(
      join(cwd, "failing.log"),
      "FAILED tests/test_a.py::test_one - x\nFAILED tests/test_a.py::test_two - y\n2 failed in 0.1s\n"
    );
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.log).toContain("tests/test_a.py::test_two");
  });

  it("leaves the decision to the judge when the baseline fails and the log names no tests", async () => {
    const { runDir, run, cwd } = setup("`echo broken; exit 1`");
    writeFileSync(join(runDir, "baseline-status.txt"), "1\n");
    writeFileSync(join(runDir, "baseline-check.log"), "check: x\nsomething else broke\n");
    writeFileSync(join(cwd, "a.txt"), "changed\n");
    const r = await run({ changed: [{ added: 1, removed: 0, path: "a.txt" }], isTrackedAtBase: () => true });
    expect(r.status).toBe(3);
    expect(r.kind).toBe("judge");
  });

  it("runs nothing for a judge Check", async () => {
    const { run } = setup("judge");
    const r = await run();
    expect(r.kind).toBe("judge");
    expect(r.status).toBe(3);
  });

  it("runs the samples when tests/N.in exist and the Check says samples", async () => {
    const { cwd, run } = setup("samples");
    mkdirSync(join(cwd, "tests"));
    writeFileSync(join(cwd, "tests", "1.in"), "2\n");
    writeFileSync(join(cwd, "tests", "1.out"), "4\n");
    writeFileSync(join(cwd, "solution.py"), "import sys\nprint(int(sys.stdin.read()) * 2)\n");
    const r = await run();
    expect(r.kind).toBe("samples");
    expect(r.status).toBe(0);
    expect(r.log).toContain("PASS tests/1.in");

    writeFileSync(join(cwd, "solution.py"), "print(0)\n");
    const bad = await run();
    expect(bad.status).toBe(1);
    expect(bad.log).toContain("FAIL tests/1.in: output differs");
  });

  it("runs the reproduction beside the command when one was proven to fail at baseline", async () => {
    const { cwd, runDir, run } = setup("`test -f a.txt` and the reproduce script");
    const repro = join(runDir, "repro");
    writeFileSync(repro, "#!/usr/bin/env bash\ntest -f fixed.txt\n");
    chmodSync(repro, 0o755);
    writeFileSync(join(runDir, "repro-baseline-status.txt"), "1\n");
    const r = await run();
    expect(r.kind).toBe("command+repro");
    expect(r.status).toBe(1);
    expect(r.parts.find((p) => p[0] === "repro")?.[1]).toBe(1);

    writeFileSync(join(cwd, "fixed.txt"), "yes\n");
    const fixed = await run();
    expect(fixed.status).toBe(0);
  });

  it("ignores a reproduction that was not proven to fail on the tree as found", async () => {
    const { runDir, run } = setup("`test -f a.txt` and the reproduce script");
    writeFileSync(join(runDir, "repro"), "#!/usr/bin/env bash\nexit 1\n");
    writeFileSync(join(runDir, "repro-baseline-status.txt"), "0\n");
    const r = await run();
    expect(r.kind).toBe("command");
    expect(r.status).toBe(0);
  });
});

describe("runCheck — processes, cancellation and scope", () => {
  it("aborts an in-flight Check, kills its process group, and returns quickly", async () => {
    const { run } = setup("`sleep 5`");
    const controller = new AbortController();
    const started = Date.now();
    const pending = run({ signal: controller.signal });
    setTimeout(() => controller.abort(), 80);
    const r = await pending;
    expect(Date.now() - started).toBeLessThan(2500);
    expect(r.cancelled).toBe(true);
    expect(r.status).toBe(1);
    expect(r.log).toContain("<cancelled>");
  });

  it("times out a Check by killing its process group, not just the shell", async () => {
    const { run } = setup("`sleep 5`");
    const started = Date.now();
    const r = await run({ timeoutMs: 120 });
    expect(Date.now() - started).toBeLessThan(2500);
    expect(r.status).toBe(1);
    expect(r.log).toContain("timed out");
  });

  it("counts a new file beside a scoped existing file as in scope when classifying a failing baseline", async () => {
    const { runDir, run, cwd } = setup("`cat failing.log; exit 1`", { scope: "`src/app.ts`" });
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", "app.ts"), "x\n");
    writeFileSync(join(runDir, "baseline-status.txt"), "1\n");
    writeFileSync(join(runDir, "baseline-check.log"), "check: x\nFAILED tests/test_a.py::test_one - x\n1 failed in 0.1s\n");
    writeFileSync(join(cwd, "failing.log"), "FAILED tests/test_a.py::test_one - x\n1 failed in 0.1s\n");
    const r = await run({
      changed: [{ added: 3, removed: 0, path: "src/app.test.ts" }],
      isTrackedAtBase: (p: string) => p === "src/app.ts",
      exists: (p: string) => p === "src/app.ts",
    });
    expect(r.status).toBe(3);
    expect(r.kind).toBe("judge");
    expect(r.log).toContain("fixes none of its failures");
  });
});

describe("proveReproduction", () => {
  it("proves a genuine nonzero exit, and records it", async () => {
    const cwd = tmpRepo();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    const repro = join(runDir, "repro");
    writeFileSync(repro, "#!/usr/bin/env bash\nexit 3\n");
    chmodSync(repro, 0o755);
    const r = await proveReproduction({ runDir, cleanTree: cwd, timeoutMs: 5000 });
    expect(r.proven).toBe(true);
    expect(r.status).toBe(3);
    expect(readFileSync(join(runDir, "repro-baseline-status.txt"), "utf8").trim()).toBe("3");
  });

  it("does not accept a reproduction that only times out as proof", async () => {
    const cwd = tmpRepo();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    const repro = join(runDir, "repro");
    writeFileSync(repro, "#!/usr/bin/env bash\nsleep 5\n");
    chmodSync(repro, 0o755);
    const started = Date.now();
    const r = await proveReproduction({ runDir, cleanTree: cwd, timeoutMs: 100 });
    expect(Date.now() - started).toBeLessThan(2500);
    expect(r.proven).toBe(false);
    expect(r.error).toContain("timed out");
    expect(readFileSync(join(runDir, "repro-baseline-status.txt"), "utf8").trim()).toBe("none");
  });

  it("does not accept a spawn failure (missing interpreter) as proof", async () => {
    const cwd = tmpRepo();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    const repro = join(runDir, "repro");
    writeFileSync(repro, "#!/nonexistent/interpreter\nexit 1\n");
    chmodSync(repro, 0o755);
    const r = await proveReproduction({ runDir, cleanTree: cwd, timeoutMs: 5000 });
    expect(r.proven).toBe(false);
    expect(r.error).toContain("could not run");
    expect(readFileSync(join(runDir, "repro-baseline-status.txt"), "utf8").trim()).toBe("none");
  });
});

describe("reproduction proof is consumed only when valid", () => {
  it("does not run a reproduction marked none (timeout/spawn failure) even if it exits 0", async () => {
    const { runDir, run } = setup("`test -f a.txt` and the reproduce script");
    const repro = join(runDir, "repro");
    writeFileSync(repro, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(repro, 0o755);
    writeFileSync(join(runDir, "repro-baseline-status.txt"), "none\n");
    const r = await run();
    expect(r.kind).toBe("command");
    expect(r.status).toBe(0);
    expect(r.parts.some(([k]) => k === "repro")).toBe(false);
    expect(r.log).toContain("no reproduction");
  });

  it("proveReproduction then runCheck: a genuine failing repro is used and passes once fixed", async () => {
    const { cwd, runDir, run } = setup("`test -f a.txt` and the reproduce script");
    const repro = join(runDir, "repro");
    writeFileSync(repro, "#!/usr/bin/env bash\n[ -f fixed.txt ]\n");
    chmodSync(repro, 0o755);
    const proof = await proveReproduction({ runDir, cleanTree: cwd, timeoutMs: 5000 });
    expect(proof.proven).toBe(true);
    expect(proof.status).toBe(1);
    const failing = await run();
    expect(failing.kind).toBe("command+repro");
    expect(failing.status).toBe(1);
    expect(failing.parts).toContainEqual(["repro", 1]);
    writeFileSync(join(cwd, "fixed.txt"), "now fixed\n");
    const fixed = await run();
    expect(fixed.kind).toBe("command+repro");
    expect(fixed.status).toBe(0);
    expect(fixed.parts).toContainEqual(["repro", 0]);
    expect(fixed.log).toContain("reproduction: passes (exit 0)");
  });
});

describe("runCheck — timeouts are terminal", () => {
  it("a timed-out Check that also failed at baseline stays a failure, never a judge decision", async () => {
    const { runDir, run } = setup("`sleep 5`");
    writeFileSync(join(runDir, "baseline-status.txt"), "1\n");
    writeFileSync(join(runDir, "baseline-check.log"), "check: x\nFAILED tests/test_a.py::test_one - x\n1 failed in 0.1s\n");
    const r = await run({ timeoutMs: 120 });
    expect(r.status).toBe(1);
    expect(r.kind).toBe("command");
    expect(r.log).toContain("timed out");
  });
});

describe("runBaseline", () => {
  it("runs the Check on a clean copy of the base commit", async () => {
    const cwd = tmpRepo();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    const base = captureBase(cwd, runDir, RUNS);
    expect(base.base).toBeTruthy();
    writeFileSync(join(cwd, "new-only.txt"), "x\n");
    writeFileSync(join(cwd, "a.txt"), "one\ntwo\n");
    const md = taskMd("`test -f new-only.txt`");
    const r = await runBaseline({ cwd, runDir, taskMd: md, timeoutMs: 20_000 });
    expect(r?.status).toBe(1); // new-only.txt is not in the base commit
    expect(readFileSync(join(runDir, "baseline-status.txt"), "utf8").trim()).toBe("1");
    const md2 = taskMd("`test -f a.txt`");
    expect((await runBaseline({ cwd, runDir, taskMd: md2, timeoutMs: 20_000 }))?.status).toBe(0);
  });

  it("returns null outside git", async () => {
    const plain = mkdtempSync(join(tmpdir(), "ts-plain-"));
    dirs.push(plain);
    const runDir = join(plain, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    expect(await runBaseline({ cwd: plain, runDir, taskMd: taskMd("judge"), timeoutMs: 1000 })).toBeNull();
  });
});
