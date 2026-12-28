// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureBase,
  changedFiles,
  cleanTree,
  computeChanges,
  ensureHead,
  isGitRepo,
  removeCleanTree,
  resetToBase,
  restorePatch,
  savePatch,
} from "../src/team/snapshot.js";
import { git } from "../src/team/git.js";

const RUNS = ".runs";

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ts-snap-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, "a.txt"), "one\n");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "b.txt"), "two\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

const dirs: string[] = [];
function tmpRepo(): string {
  const d = repo();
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

describe("isGitRepo", () => {
  it("is true in a repo and false in a plain folder", () => {
    expect(isGitRepo(tmpRepo())).toBe(true);
    const plain = mkdtempSync(join(tmpdir(), "ts-plain-"));
    dirs.push(plain);
    expect(isGitRepo(plain)).toBe(false);
  });
});

describe("captureBase + computeChanges", () => {
  it("diffs against the base, includes new files, excludes the runs dir", () => {
    const cwd = tmpRepo();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    const base = captureBase(cwd, runDir, RUNS);
    expect(base.isGit).toBe(true);
    expect(base.base).toMatch(/^[0-9a-f]{40}$/);

    writeFileSync(join(cwd, "a.txt"), "one\ntwo\n");
    writeFileSync(join(cwd, "new.txt"), "hello\nworld\n");
    writeFileSync(join(runDir, "notes.md"), "never part of the change\n");

    const { changed, diff } = computeChanges(cwd, runDir, RUNS);
    const byPath = Object.fromEntries(changed.map((c) => [c.path, c]));
    expect(Object.keys(byPath).sort()).toEqual(["a.txt", "new.txt"]);
    expect(byPath["a.txt"]).toEqual({ path: "a.txt", added: 1, removed: 0 });
    expect(byPath["new.txt"]).toEqual({ path: "new.txt", added: 2, removed: 0 });
    expect(diff).toContain("+two");
    expect(diff).toContain("+hello");
    expect(diff).not.toContain("never part of the change");
    expect(readFileSync(join(runDir, "changes.diff"), "utf8")).toBe(diff);
  });

  it("reports an edit to a file that was already untracked as a change, without claiming its original content", () => {
    const cwd = tmpRepo();
    writeFileSync(join(cwd, "scratch.txt"), "pre-existing\n");
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    // the snapshot copy and manifest exist
    expect(readFileSync(join(runDir, "untracked-base", "scratch.txt"), "utf8")).toBe("pre-existing\n");
    expect(JSON.parse(readFileSync(join(runDir, "untracked-base.json"), "utf8")).files["scratch.txt"].lines).toBe(1);

    writeFileSync(join(cwd, "scratch.txt"), "pre-existing\nedited\n");
    const { changed, diff } = computeChanges(cwd, runDir, RUNS);
    const byPath = Object.fromEntries(changed.map((c) => [c.path, c]));
    expect(Object.keys(byPath)).toEqual(["scratch.txt"]);
    expect(byPath["scratch.txt"]).toEqual({ path: "scratch.txt", added: 1, removed: 0 });
    expect(diff).toContain("--- a/scratch.txt");
    expect(diff).toContain("+++ b/scratch.txt");
    expect(diff).toContain("+edited");
    expect(diff).not.toContain("+pre-existing");
  });

  it("reports the deletion of a file that was already untracked, and restores it on reset", () => {
    const cwd = tmpRepo();
    writeFileSync(join(cwd, "scratch.txt"), "one\ntwo\n");
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    rmSync(join(cwd, "scratch.txt"));
    const { changed, diff } = computeChanges(cwd, runDir, RUNS);
    expect(changed).toEqual([{ path: "scratch.txt", added: 0, removed: 2 }]);
    expect(diff).toContain("deleted file mode");
    expect(diff).toContain("--- a/scratch.txt");
    expect(diff).toContain("+++ /dev/null");
    expect(diff).toContain("-one");
    resetToBase(cwd, runDir, RUNS);
    expect(readFileSync(join(cwd, "scratch.txt"), "utf8")).toBe("one\ntwo\n");
  });

  it("saves and restores a patch over a modified pre-existing untracked file and a deletion", () => {
    const cwd = tmpRepo();
    writeFileSync(join(cwd, "scratch.txt"), "one\ntwo\n");
    writeFileSync(join(cwd, "gone.txt"), "bye\n");
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    writeFileSync(join(cwd, "scratch.txt"), "one\ntwo\nthree\n");
    rmSync(join(cwd, "gone.txt"));
    const saved = savePatch(cwd, runDir, "best", RUNS);
    expect(saved.files).toBe(2);
    resetToBase(cwd, runDir, RUNS);
    expect(readFileSync(join(cwd, "scratch.txt"), "utf8")).toBe("one\ntwo\n");
    expect(readFileSync(join(cwd, "gone.txt"), "utf8")).toBe("bye\n");
    expect(restorePatch(cwd, runDir, "best", RUNS)).toBe(true);
    expect(readFileSync(join(cwd, "scratch.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(existsSync(join(cwd, "gone.txt"))).toBe(false);
  });

  it("reports a mode-only change on a pre-existing untracked file and restores the mode", () => {
    const cwd = tmpRepo();
    writeFileSync(join(cwd, "tool.sh"), "#!/bin/sh\n");
    chmodSync(join(cwd, "tool.sh"), 0o644);
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    chmodSync(join(cwd, "tool.sh"), 0o755);
    const { changed, diff } = computeChanges(cwd, runDir, RUNS);
    expect(changed).toEqual([{ path: "tool.sh", added: 0, removed: 0 }]);
    expect(diff).toContain("old mode 100644");
    expect(diff).toContain("new mode 100755");
    resetToBase(cwd, runDir, RUNS);
    expect(lstatSync(join(cwd, "tool.sh")).mode & 0o777).toBe(0o644);
    // and a saved patch re-applies the mode change
    chmodSync(join(cwd, "tool.sh"), 0o755);
    savePatch(cwd, runDir, "mode", RUNS);
    resetToBase(cwd, runDir, RUNS);
    expect(restorePatch(cwd, runDir, "mode", RUNS)).toBe(true);
    // git apply masks modes with the umask; the executable bit is what carries over
    expect(lstatSync(join(cwd, "tool.sh")).mode & 0o111).not.toBe(0);
  });

  it("tracks a pre-existing untracked symlink by target: retargeted, deleted, restored", () => {
    const cwd = tmpRepo();
    writeFileSync(join(cwd, "real-a"), "a\n");
    writeFileSync(join(cwd, "real-b"), "b\n");
    symlinkSync("real-a", join(cwd, "current"));
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    // unchanged symlink: not a change
    expect(computeChanges(cwd, runDir, RUNS).changed).toEqual([]);
    // retargeted: reported with a 120000 diff
    rmSync(join(cwd, "current"));
    symlinkSync("real-b", join(cwd, "current"));
    const r1 = computeChanges(cwd, runDir, RUNS);
    expect(r1.changed.map((c) => c.path)).toEqual(["current"]);
    expect(r1.diff).toContain("120000");
    expect(r1.diff).toContain("-real-a");
    expect(r1.diff).toContain("+real-b");
    savePatch(cwd, runDir, "sym", RUNS);
    resetToBase(cwd, runDir, RUNS);
    expect(readlinkSync(join(cwd, "current"))).toBe("real-a");
    expect(restorePatch(cwd, runDir, "sym", RUNS)).toBe(true);
    expect(readlinkSync(join(cwd, "current"))).toBe("real-b");
    // deleted symlink: reported, reset recreates it
    rmSync(join(cwd, "current"));
    const r2 = computeChanges(cwd, runDir, RUNS);
    expect(r2.changed).toEqual([{ path: "current", added: 0, removed: 1 }]);
    expect(r2.diff).toContain("deleted file mode 120000");
    resetToBase(cwd, runDir, RUNS);
    expect(readlinkSync(join(cwd, "current"))).toBe("real-a");
  });

  it("reports a pre-existing untracked file replaced by a symlink", () => {
    const cwd = tmpRepo();
    writeFileSync(join(cwd, "thing"), "content\n");
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    rmSync(join(cwd, "thing"));
    symlinkSync("a.txt", join(cwd, "thing"));
    const { changed } = computeChanges(cwd, runDir, RUNS);
    expect(changed.map((c) => c.path)).toEqual(["thing"]);
  });

  it("leaves the current work in place when the patch to restore does not apply", () => {
    const cwd = tmpRepo();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    writeFileSync(join(cwd, "a.txt"), "one\ncurrent work\n");
    writeFileSync(join(cwd, "best.patch"), "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-this line is not there\n+whatever\n");
    expect(restorePatch(cwd, runDir, "best", RUNS)).toBe(false);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("one\ncurrent work\n");
  });

  it("works outside git: changed files are those newer than the start marker, without counts", () => {
    const plain = mkdtempSync(join(tmpdir(), "ts-plain-"));
    dirs.push(plain);
    const runDir = join(plain, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    const base = captureBase(plain, runDir, RUNS);
    expect(base.isGit).toBe(false);
    // a file older than the start marker
    writeFileSync(join(plain, "old.txt"), "old\n");
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(plain, "old.txt"), past, past);
    writeFileSync(join(plain, "fresh.txt"), "fresh\n");
    writeFileSync(join(runDir, "internal.md"), "not part of the change\n");
    const { changed, diff } = computeChanges(plain, runDir, RUNS);
    expect(changed.map((c) => c.path)).toEqual(["fresh.txt"]);
    expect(changed[0].added).toBeNull();
    expect(diff).toContain("=== fresh.txt");
    expect(diff).toContain("fresh");
    expect(diff).not.toContain("internal.md");
  });
});

  it("writes snapshot-complete last and removes a broken symlink it created", () => {
    const cwd = tmpRepo();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    expect(existsSync(join(runDir, "snapshot-complete"))).toBe(true);
    symlinkSync("missing-target", join(cwd, "broken-link"));
    expect(computeChanges(cwd, runDir, RUNS).changed.map((c) => c.path)).toContain("broken-link");
    resetToBase(cwd, runDir, RUNS);
    expect(() => lstatSync(join(cwd, "broken-link"))).toThrow();
  });

describe("savePatch / resetToBase / restorePatch", () => {
  it("saves the change as a patch, resets the tree, and puts it back", () => {
    const cwd = tmpRepo();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    writeFileSync(join(cwd, "a.txt"), "one\nthree\n");
    writeFileSync(join(cwd, "fresh.txt"), "fresh\n");
    const saved = savePatch(cwd, runDir, "best", RUNS);
    expect(saved.files).toBe(2);

    resetToBase(cwd, runDir, RUNS);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("one\n");
    expect(existsSync(join(cwd, "fresh.txt"))).toBe(false);

    expect(restorePatch(cwd, runDir, "best", RUNS)).toBe(true);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("one\nthree\n");
    expect(readFileSync(join(cwd, "fresh.txt"), "utf8")).toBe("fresh\n");
  });

  it("returns false when no patch was saved", () => {
    const cwd = tmpRepo();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    expect(restorePatch(cwd, runDir, "missing", RUNS)).toBe(false);
  });
});

describe("cleanTree", () => {
  it("checks out the base commit in a worktree and removes it", () => {
    const cwd = tmpRepo();
    writeFileSync(join(cwd, "wip.txt"), "uncommitted\n");
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    const base = captureBase(cwd, runDir, RUNS);
    const tree = cleanTree(cwd, runDir, base.base!);
    expect(tree).toBeTruthy();
    expect(existsSync(join(tree!, "wip.txt"))).toBe(false);
    expect(readFileSync(join(tree!, "a.txt"), "utf8")).toBe("one\n");
    removeCleanTree(cwd, runDir);
    expect(existsSync(tree!)).toBe(false);
  });
});

describe("ensureHead", () => {
  it("puts HEAD back when a role moved it", () => {
    const cwd = tmpRepo();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    writeFileSync(join(cwd, "a.txt"), "one\nchanged\n");
    git(cwd, ["commit", "-q", "-am", "second"]);
    git(cwd, ["checkout", "-q", "HEAD~1"]);
    const note = ensureHead(cwd, runDir);
    expect(note).toContain("put back");
    expect(git(cwd, ["symbolic-ref", "-q", "--short", "HEAD"]).stdout.trim()).toBe("main");
  });
});

describe("changedFiles", () => {
  it("lists tracked modifications and new files but not the runs dir", () => {
    const cwd = tmpRepo();
    const runDir = join(cwd, RUNS, "r1");
    mkdirSync(runDir, { recursive: true });
    captureBase(cwd, runDir, RUNS);
    writeFileSync(join(cwd, "a.txt"), "changed\n");
    writeFileSync(join(cwd, "n.txt"), "n\n");
    writeFileSync(join(runDir, "x.txt"), "x\n");
    expect(changedFiles(cwd, runDir, RUNS).sort()).toEqual(["a.txt", "n.txt"]);
  });
});
