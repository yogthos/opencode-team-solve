// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatherContext } from "../src/team/context.js";
import { git } from "../src/team/git.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function repo(): string {
  const d = mkdtempSync(join(tmpdir(), "ts-ctx-"));
  dirs.push(d);
  git(d, ["init", "-q", "-b", "main"]);
  git(d, ["config", "user.email", "t@example.com"]);
  git(d, ["config", "user.name", "t"]);
  mkdirSync(join(d, "src"));
  writeFileSync(join(d, "src", "app.ts"), "export const x = 1;\n");
  writeFileSync(join(d, "README.md"), "# Demo\n");
  git(d, ["add", "-A"]);
  git(d, ["commit", "-q", "-m", "initial commit"]);
  return d;
}

const TASK = `# Task\n\n## Prompt\n\nFix it.\n\n## Deliverable\n\nchanges\n\n## Check\n\njudge\n\n## Scope\n\n\`src/\`\n\`new-file.ts\`\n\n## Done when\n\nFixed.\n`;
const PLAN = "# Plan\n\n1. read src/app.ts\n";

describe("gatherContext", () => {
  it("puts task.md, plan.md, the scope's files and the last commit in one file", () => {
    const cwd = repo();
    const runDir = join(cwd, ".runs", "r1");
    mkdirSync(runDir, { recursive: true });
    const out = gatherContext({ cwd, runDir, taskMd: TASK, planMd: PLAN, excludeRel: ".runs" });
    expect(out).toContain("# task.md");
    expect(out).toContain("## Done when");
    expect(out).toContain("# plan.md");
    expect(out).toContain("1. read src/app.ts");
    expect(out).toContain("# src (the files in it)");
    expect(out).toContain("src/app.ts");
    // directory-scoped contents are included, not only the file names
    expect(out).toContain("# src/app.ts");
    expect(out).toContain("export const x = 1;");
    expect(out).toContain("new-file.ts: not there yet");
    expect(out).toContain("# The last commit");
    expect(out).toContain("initial commit");
    expect(out).not.toContain("# README.md");
  });

  it("lists README when the scope is the whole tree and caps huge files", () => {
    const cwd = repo();
    writeFileSync(join(cwd, "src", "huge.ts"), "x".repeat(50_000));
    const runDir = join(cwd, ".runs", "r1");
    mkdirSync(runDir, { recursive: true });
    const task = TASK.replace("`src/`\n`new-file.ts`", "`.`");
    const out = gatherContext({ cwd, runDir, taskMd: task, planMd: PLAN, excludeRel: ".runs" });
    expect(out).toContain("# README.md");
    expect(out).toContain("# . (the files in it)");
    const at = out.indexOf("# src/huge.ts");
    const next = out.indexOf("# The last commit");
    expect(at).toBeGreaterThan(-1);
    expect(next - at).toBeLessThan(41_000);
  });

  it("caps the whole document with a note", () => {
    const cwd = repo();
    writeFileSync(join(cwd, "src", "a.ts"), "a".repeat(40_000));
    writeFileSync(join(cwd, "src", "b.ts"), "b".repeat(40_000));
    writeFileSync(join(cwd, "src", "c.ts"), "c".repeat(40_000));
    writeFileSync(join(cwd, "src", "d.ts"), "d".repeat(40_000));
    const runDir = join(cwd, ".runs", "r1");
    mkdirSync(runDir, { recursive: true });
    const task = TASK.replace("`src/`\n`new-file.ts`", "`src/a.ts`\n`src/b.ts`\n`src/c.ts`\n`src/d.ts`");
    const out = gatherContext({ cwd, runDir, taskMd: task, planMd: PLAN, excludeRel: ".runs", maxChars: 100_000 });
    expect(out.length).toBeLessThanOrEqual(100_100);
    expect(out).toContain("context truncated");
  });

  it("works outside git, without a last-commit section", () => {
    const plain = mkdtempSync(join(tmpdir(), "ts-ctx-plain-"));
    dirs.push(plain);
    mkdirSync(join(plain, "src"));
    writeFileSync(join(plain, "src", "app.ts"), "plain content\n");
    const runDir = join(plain, ".runs", "r1");
    mkdirSync(runDir, { recursive: true });
    const task = TASK.replace("`src/`\n`new-file.ts`", "`src/app.ts`");
    const out = gatherContext({ cwd: plain, runDir, taskMd: task, planMd: PLAN, excludeRel: ".runs" });
    expect(out).toContain("plain content");
    expect(out).toContain("src/app.ts");
    expect(out).not.toContain("# The last commit");
  });
});
