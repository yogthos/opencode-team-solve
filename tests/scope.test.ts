// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { parseScopePaths, scopeReport } from "../src/team/scope.js";

describe("parseScopePaths", () => {
  it("reads backticked paths and normalizes ./ and trailing slashes", () => {
    expect(parseScopePaths("- `./src/auth/`\n- `package.json`\n- `src/auth/`")).toEqual(["src/auth", "package.json", "src/auth"]);
  });

  it("maps an empty backtick span to the whole tree", () => {
    expect(parseScopePaths("- ``\n- `./`")).toEqual([".", "."]);
  });

  it("ignores prose without backticks", () => {
    expect(parseScopePaths("only src/auth may change")).toEqual([]);
  });
});

describe("scopeReport", () => {
  const opts = { isTrackedAtBase: (p: string) => p === "src/app.ts" || p === "src/auth/login.ts" };

  it("reports the scope and counts each changed file inside it", () => {
    const r = scopeReport({
      changed: [
        { added: 3, removed: 1, path: "src/auth/login.ts" },
        { added: 10, removed: 0, path: "src/auth/new.ts" },
      ],
      scopeSection: "`src/auth/`",
      ...opts,
    });
    expect(r.outOfScope).toBe(0);
    expect(r.inScope).toBe(2);
    expect(r.report).toContain("scope: src/auth");
    expect(r.report).toContain("changed: src/auth/login.ts +3 -1");
    expect(r.report).toContain("changed: src/auth/new.ts +10 -0");
  });

  it("flags a change outside the scope with the undo hint", () => {
    const r = scopeReport({
      changed: [{ added: 2, removed: 0, path: "README.md" }],
      scopeSection: "`src/auth/`",
      ...opts,
    });
    expect(r.outOfScope).toBe(1);
    expect(r.report).toContain("OUTSIDE THE SCOPE: README.md +2 -0");
    expect(r.report).toContain("undo it");
  });

  it("treats a new file beside a scoped existing file as inside the scope", () => {
    const r = scopeReport({
      changed: [{ added: 5, removed: 0, path: "src/app.test.ts" }],
      scopeSection: "`src/app.ts`",
      exists: (p: string) => p === "src/app.ts",
      ...opts,
    });
    expect(r.outOfScope).toBe(0);
  });

  it("does not call an edit to an existing file outside the scope 'beside'", () => {
    const r = scopeReport({
      changed: [{ added: 1, removed: 1, path: "src/other.ts" }],
      scopeSection: "`src/app.ts`",
      isTrackedAtBase: () => true,
    });
    expect(r.outOfScope).toBe(1);
  });

  it("says so when no scope was named", () => {
    const r = scopeReport({ changed: [], scopeSection: "", ...opts });
    expect(r.report).toContain("scope: none named in backticks in task.md, so not checked");
  });

  it("accepts everything when the scope is .", () => {
    const r = scopeReport({ changed: [{ added: 1, removed: 1, path: "anything/at/all.txt" }], scopeSection: "`.`", ...opts });
    expect(r.outOfScope).toBe(0);
  });

  it("omits counts for files the tree cannot count against (not a git repo)", () => {
    const r = scopeReport({
      changed: [{ added: null, removed: null, path: "src/auth/login.ts" }],
      scopeSection: "`src/auth/`",
      ...opts,
    });
    expect(r.lines).toContain("changed: src/auth/login.ts");
  });
});
