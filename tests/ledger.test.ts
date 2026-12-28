// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { slugify, newRunId, createRun, listRuns, openRun, Ledger } from "../src/team/ledger.js";
import { parseTask } from "../src/team/task.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "ts-ledger-"));
  dirs.push(d);
  return d;
}

describe("slugify / newRunId", () => {
  it("makes a short readable slug", () => {
    expect(slugify("Fix the failing test in pkg/auth; go test ./... must pass")).toBe("fix-the-failing-test");
    expect(slugify("!!!")).toBe("run");
  });

  it("timestamps the run id", () => {
    const id = newRunId("Rename ReadGGUFMetadata", new Date("2026-12-28T09:15:00Z"));
    expect(id).toMatch(/^\d{8}-\d{6}-rename-readggufmetadata$/);
  });
});

describe("createRun / listRuns", () => {
  it("creates the run folder with prompt, task template, state and base snapshot", () => {
    const cwd = tmp();
    const run = createRun({
      cwd,
      runsDirRel: ".opencode/team-solve",
      prompt: "Fix the thing",
      options: { rounds: 2, directFirst: false, checkTimeoutMs: 1000 },
      now: new Date("2026-12-28T09:15:00Z"),
    });
    expect(run.id).toMatch(/^20261228-091500-fix-the-thing$/);
    expect(run.state.status).toBe("running");
    expect(parseTask(run.ledger.read("task.md")!).prompt).toBe("Fix the thing");
    expect(run.ledger.read("prompt.md")).toBe("Fix the thing");
    expect(run.ledger.exists("untracked-base.json")).toBe(true);
    expect(run.ledger.exists("start")).toBe(true);
    expect(run.ledger.state().options.rounds).toBe(2);
    expect(readFileSync(join(cwd, ".opencode/team-solve/.gitignore"), "utf8")).toBe("*\n");
  });

  it("lists runs newest first", () => {
    const cwd = tmp();
    const opts = { rounds: 1, directFirst: false, checkTimeoutMs: 1000 };
    createRun({ cwd, runsDirRel: ".runs", prompt: "one", options: opts, now: new Date("2026-12-28T09:00:00Z") });
    createRun({ cwd, runsDirRel: ".runs", prompt: "two", options: opts, now: new Date("2026-12-28T10:00:00Z") });
    expect(listRuns(cwd, ".runs")).toEqual(["20261228-100000-two", "20261228-090000-one"]);
  });

  it("returns an empty list when no run folder exists", () => {
    expect(listRuns(tmp(), ".runs")).toEqual([]);
  });
});

describe("run ids and folders", () => {
  it("allocates distinct folders for runs started in the same second with the same prompt", () => {
    const cwd = tmp();
    const opts = { rounds: 1, directFirst: false, checkTimeoutMs: 1000 };
    const now = new Date("2026-12-28T09:00:00Z");
    const a = createRun({ cwd, runsDirRel: ".runs", prompt: "same task", options: opts, now });
    const b = createRun({ cwd, runsDirRel: ".runs", prompt: "same task", options: opts, now });
    expect(a.id).not.toBe(b.id);
    expect(a.dir).not.toBe(b.dir);
    expect(listRuns(cwd, ".runs")).toHaveLength(2);
    expect(openRun(cwd, ".runs", b.id).id).toBe(b.id);
  });

  it("rejects run ids that are not plain folder names or that escape the runs root", () => {
    const cwd = tmp();
    createRun({ cwd, runsDirRel: ".runs", prompt: "one", options: { rounds: 0, directFirst: false, checkTimeoutMs: 1000 } });
    for (const bad of ["../x", "a/b", "..", ".", "", "/etc/passwd", "x\u0000y"]) {
      expect(() => openRun(cwd, ".runs", bad)).toThrow(/invalid run id/);
    }
    expect(() => openRun(cwd, ".runs", "missing-run")).toThrow(/no such run/);
  });

  it("writes state atomically: no temp files are left behind", () => {
    const dir = tmp();
    const l = new Ledger(dir);
    l.write("state.json", "{}");
    l.write("state.json", '{"a":1}');
    expect(readFileSync(join(dir, "state.json"), "utf8")).toBe('{"a":1}');
    expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]);
  });
});

describe("Ledger", () => {
  it("reads, writes, appends and stores JSON state", () => {
    const dir = tmp();
    const l = new Ledger(dir);
    l.write("notes.md", "# Notes\n");
    l.append("notes.md", "more\n");
    expect(l.read("notes.md")).toBe("# Notes\nmore\n");
    expect(l.read("missing.md")).toBeUndefined();
    l.writeJson("state.json", { a: 1 });
    expect(l.readJson<{ a: number }>("state.json")).toEqual({ a: 1 });
    expect(l.readJson("nope.json")).toBeUndefined();
  });

  it("refuses path escapes out of the run folder", () => {
    const dir = tmp();
    mkdirSync(join(dir, "run"));
    const l = new Ledger(join(dir, "run"));
    expect(() => l.write("../escape.md", "x")).toThrow();
  });
});
