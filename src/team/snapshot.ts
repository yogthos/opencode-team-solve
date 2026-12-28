// SPDX-License-Identifier: MIT
// The tree's state: a snapshot taken when the run starts (base commit, HEAD,
// and the content of files already untracked), what the run changed since
// (changes.diff), the per-file counts, and patches to keep or put back. The
// run's own folder never counts as a change.

import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { git } from "./git.js";
import type { ChangedFile } from "./scope.js";

export interface BaseInfo {
  isGit: boolean;
  base?: string;
  head?: string;
  untrackedBefore: string[];
}

interface UntrackedBaseInfo {
  kind: "file" | "symlink";
  mode?: number;
  symlink?: string;
  sha256: string;
  lines: number | null;
  binary: boolean;
}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

// existsSync is false for a broken symlink; lstat tells whether a path is there at all.
function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function kindOf(p: string): "file" | "symlink" | "missing" {
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return "symlink";
    if (st.isFile()) return "file";
    return "missing";
  } catch {
    return "missing";
  }
}

function excludes(excludeRel: string): string[] {
  const out: string[] = [];
  if (excludeRel) out.push(`:(exclude)${excludeRel}`);
  out.push(":(exclude,glob)**/__pycache__/**");
  return out;
}

export function isGitRepo(cwd: string): boolean {
  return git(cwd, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() === "true";
}

export function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export function countLines(buf: Buffer): number | null {
  if (isBinary(buf)) return null;
  const text = buf.toString("utf8");
  if (text.length === 0) return 0;
  const parts = text.split("\n");
  return text.endsWith("\n") ? parts.length - 1 : parts.length;
}

function hashFile(abs: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(abs)).digest("hex");
  } catch {
    return null;
  }
}

function untrackedBasePath(runDir: string, rel: string): string {
  return join(runDir, "untracked-base", rel);
}

// Paths a legacy (path-only) snapshot recorded as already untracked: they are
// pre-existing, never new work, even though their original content was not kept.
export function readLegacyUntrackedBefore(runDir: string): string[] {
  const p = join(runDir, "untracked-before.txt");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.length > 0);
}

export function readUntrackedBase(runDir: string): Record<string, UntrackedBaseInfo> {
  try {
    const raw = JSON.parse(readFileSync(join(runDir, "untracked-base.json"), "utf8")) as {
      files?: Record<string, UntrackedBaseInfo>;
    };
    return raw.files ?? {};
  } catch {
    return {};
  }
}

// The snapshot is complete when `snapshot-complete` exists; it is written
// last, so a crash mid-initialization never leaves a partial snapshot that
// resume would trust. `start` is the run's begin marker and is never moved.
//
// Runs from before the completion marker existed (legacy) are migrated: when
// their complete artifact set is present (base + untracked manifest for a git
// run, or start + untracked manifest outside git) the marker is written and
// the snapshot is accepted as it is — never recaptured from the modified tree.
export function snapshotReady(runDir: string): boolean {
  if (existsSync(join(runDir, "snapshot-complete"))) return true;
  const hasBase = existsSync(join(runDir, "base.txt"));
  const hasUntrackedJson = existsSync(join(runDir, "untracked-base.json"));
  const hasLegacyUntracked = existsSync(join(runDir, "untracked-before.txt"));
  const hasStart = existsSync(join(runDir, "start"));
  const legacy = hasBase ? hasUntrackedJson || hasLegacyUntracked : hasStart && hasUntrackedJson;
  if (!legacy) return false;
  try {
    // Path-only legacy runs: migrate their exclusions into the manifest shape
    // (unknown content: no copy, empty hash) so pre-existing files stay
    // excluded without inventing original content.
    if (!hasUntrackedJson && hasLegacyUntracked) {
      const files: Record<string, { kind: "file"; sha256: string; lines: null; binary: false }> = {};
      for (const rel of readLegacyUntrackedBefore(runDir)) {
        files[rel] = { kind: "file", sha256: "", lines: null, binary: false };
      }
      writeFileSync(join(runDir, "untracked-base.json"), JSON.stringify({ files }, null, 2));
    }
    writeFileSync(join(runDir, "snapshot-complete"), `${Date.now()}\n`);
  } catch {}
  return true;
}

export function captureBase(cwd: string, runDir: string, excludeRel: string): BaseInfo {
  const startPath = join(runDir, "start");
  if (!existsSync(startPath)) writeFileSync(startPath, String(Date.now()));
  mkdirSync(join(runDir, "untracked-base"), { recursive: true });
  rmSync(join(runDir, "snapshot-complete"), { force: true });
  if (!isGitRepo(cwd)) {
    writeFileSync(join(runDir, "untracked-base.json"), JSON.stringify({ files: {} }));
    writeFileSync(join(runDir, "snapshot-complete"), `${Date.now()}\n`);
    return { isGit: false, untrackedBefore: [] };
  }
  const stashed = git(cwd, ["stash", "create"]).stdout.trim();
  const base = stashed || git(cwd, ["rev-parse", "-q", "--verify", "HEAD"]).stdout.trim();
  if (base) writeFileSync(join(runDir, "base.txt"), `${base}\n`);
  const head =
    git(cwd, ["symbolic-ref", "-q", "--short", "HEAD"]).stdout.trim() ||
    git(cwd, ["rev-parse", "-q", "--verify", "HEAD"]).stdout.trim();
  if (head) writeFileSync(join(runDir, "head.txt"), `${head}\n`);
  const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard", "--", ".", ...excludes(excludeRel)]);
  const before = untracked.stdout.split(/\r?\n/).filter((l) => l.length > 0);
  // Snapshot pre-existing untracked content (and mode / symlink target) so
  // later edits and deletions can be reported without claiming the original
  // content as newly created work.
  const files: Record<string, UntrackedBaseInfo> = {};
  for (const rel of before) {
    const abs = join(cwd, rel);
    const copy = untrackedBasePath(runDir, rel);
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        const target = readlinkSync(abs);
        mkdirSync(dirname(copy), { recursive: true });
        rmSync(copy, { force: true });
        symlinkSync(target, copy);
        files[rel] = { kind: "symlink", symlink: target, sha256: sha256(target), lines: 1, binary: false };
      } else if (st.isFile()) {
        const buf = readFileSync(abs);
        const mode = st.mode & 0o777;
        mkdirSync(dirname(copy), { recursive: true });
        rmSync(copy, { force: true });
        writeFileSync(copy, buf);
        chmodSync(copy, mode);
        files[rel] = { kind: "file", mode, sha256: sha256(buf), lines: countLines(buf), binary: isBinary(buf) };
      }
    } catch {
      continue;
    }
  }
  writeFileSync(join(runDir, "untracked-base.json"), JSON.stringify({ files }, null, 2));
  writeFileSync(join(runDir, "snapshot-complete"), `${Date.now()}\n`);
  return { isGit: true, base: base || undefined, head: head || undefined, untrackedBefore: before };
}

function baseOf(runDir: string): string | undefined {
  if (!existsSync(join(runDir, "base.txt"))) return undefined;
  return readFileSync(join(runDir, "base.txt"), "utf8").trim() || undefined;
}

function newFiles(cwd: string, runDir: string, excludeRel: string): string[] {
  // Pre-existing untracked paths are excluded whether they were snapshotted
  // with content (untracked-base.json) or only by path (legacy untracked-before.txt).
  const before = new Set([...Object.keys(readUntrackedBase(runDir)), ...readLegacyUntrackedBefore(runDir)]);
  const r = git(cwd, ["ls-files", "--others", "--exclude-standard", "--", ".", ...excludes(excludeRel)]);
  return r.stdout
    .split(/\r?\n/)
    .filter((f) => f.length > 0 && !before.has(f));
}

function countHunks(diff: string): { added: number | null; removed: number | null } {
  if (/^Binary files /m.test(diff)) return { added: null, removed: null };
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  return { added, removed };
}

function newFileEntry(cwd: string, runDir: string, file: string): { diff: string; entry: ChangedFile } {
  const diff = git(cwd, ["diff", "--no-ext-diff", "--no-color", "--no-index", "--binary", "--", "/dev/null", file]).stdout;
  let added: number | null = null;
  try {
    added = countLines(readFileSync(join(cwd, file)));
  } catch {}
  return { diff, entry: { path: file, added, removed: added === null ? null : 0 } };
}

// A pre-existing untracked file the run modified: diff the snapshot copy
// against the current file and rewrite the headers to a/<rel> b/<rel> so the
// result is a patch git apply understands.
function modifiedUntrackedEntry(
  cwd: string,
  runDir: string,
  rel: string,
  copyAbs: string
): { diff: string; entry: ChangedFile } {
  const copyRel = relative(cwd, copyAbs);
  const raw = git(cwd, ["diff", "--no-ext-diff", "--no-color", "--binary", "--no-index", "--", copyRel, rel]).stdout;
  const diff = raw
    .split("\n")
    .map((line) => {
      if (line.startsWith("diff --git ")) return `diff --git a/${rel} b/${rel}`;
      if (line.startsWith("--- a/")) return `--- a/${rel}`;
      if (line.startsWith("+++ b/")) return `+++ b/${rel}`;
      return line;
    })
    .join("\n");
  const { added, removed } = countHunks(diff);
  return { diff, entry: { path: rel, added, removed } };
}

// A pre-existing untracked file the run deleted: build the deletion diff from
// the snapshot copy (a new-file diff reversed: headers swapped, hunks negated).
function deletedUntrackedEntry(
  cwd: string,
  runDir: string,
  rel: string,
  copyAbs: string
): { diff: string; entry: ChangedFile } {
  const copyRel = relative(cwd, copyAbs);
  const raw = git(cwd, ["diff", "--no-ext-diff", "--no-color", "--binary", "--no-index", "--", "/dev/null", copyRel]).stdout;
  if (/^Binary files /m.test(raw)) {
    const diff = `diff --git a/${rel} b/${rel}\ndeleted file mode 100644\nBinary files a/${rel} and /dev/null differ\n`;
    return { diff, entry: { path: rel, added: null, removed: null } };
  }
  const out: string[] = [];
  let inHunk = false;
  for (const line of raw.split("\n")) {
    if (line.startsWith("diff --git ")) {
      out.push(`diff --git a/${rel} b/${rel}`);
      continue;
    }
    if (line.startsWith("new file mode")) {
      out.push(`deleted file mode${line.slice("new file mode".length)}`);
      continue;
    }
    if (line.startsWith("index ")) {
      const parts = line.split(" ");
      const h = parts[1].split("..")[1] ?? "0000000";
      out.push(`index ${h}..0000000${parts[2] ? ` ${parts[2]}` : ""}`);
      continue;
    }
    if (line === "--- /dev/null") {
      out.push(`--- a/${rel}`);
      continue;
    }
    if (line.startsWith("+++ ")) {
      out.push("+++ /dev/null");
      continue;
    }
    const hunk = /^@@ -0,0 \+1(?:,(\d+))? @@(.*)$/.exec(line);
    if (hunk) {
      out.push(`@@ -1,${hunk[1] ?? "1"} +0,0 @@${hunk[2] ?? ""}`);
      inHunk = true;
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      out.push(line);
      continue;
    }
    if (inHunk && line.startsWith("+")) {
      out.push(`-${line.slice(1)}`);
      continue;
    }
    out.push(line);
  }
  const diff = out.join("\n");
  const { added, removed } = countHunks(diff);
  return { diff, entry: { path: rel, added, removed } };
}

function parseNumstat(out: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [a, r, ...rest] = parts;
    const path = rest.join("\t");
    files.push({
      path,
      added: a === "-" ? null : Number(a),
      removed: r === "-" ? null : Number(r),
    });
  }
  return files;
}

function walkNonGit(root: string, excludeRel: string, startMs: number): string[] {
  const out: string[] = [];
  const skip = new Set([".git", "node_modules"]);
  const visit = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      const rel = relative(root, full);
      if (skip.has(name) || rel === excludeRel || rel.startsWith(`${excludeRel}/`)) continue;
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) visit(full);
      else if (st.isFile() && st.mtimeMs >= startMs) out.push(rel);
    }
  };
  visit(root);
  return out.sort();
}

export interface Changes {
  changed: ChangedFile[];
  diff: string;
}

export function computeChanges(cwd: string, runDir: string, excludeRel: string): Changes {
  const base = baseOf(runDir);
  const outPath = join(runDir, "changes.diff");
  if (isGitRepo(cwd) && base) {
    const ex = excludes(excludeRel);
    const modified = git(cwd, ["diff", "--no-ext-diff", "--no-color", "--binary", base, "--", ".", ...ex]).stdout;
    const stat = parseNumstat(git(cwd, ["diff", "--no-ext-diff", "--no-color", "--numstat", base, "--", ".", ...ex]).stdout);
    let diff = modified;
    const changed: ChangedFile[] = [...stat];
    for (const f of newFiles(cwd, runDir, excludeRel)) {
      const { diff: d, entry } = newFileEntry(cwd, runDir, f);
      diff += d;
      changed.push(entry);
    }
    const pre = readUntrackedBase(runDir);
    for (const rel of Object.keys(pre).sort()) {
      const entry = pre[rel];
      const copyAbs = untrackedBasePath(runDir, rel);
      if (!lexists(copyAbs)) continue;
      const abs = join(cwd, rel);
      const nowKind = kindOf(abs);
      if (nowKind === "missing") {
        const d = deletedUntrackedEntry(cwd, runDir, rel, copyAbs);
        diff += d.diff;
        changed.push(d.entry);
        continue;
      }
      if (nowKind !== entry.kind) {
        const d = modifiedUntrackedEntry(cwd, runDir, rel, copyAbs);
        diff += d.diff;
        changed.push(d.entry);
        continue;
      }
      if (entry.kind === "symlink") {
        const target = readlinkSync(abs);
        if (target === entry.symlink) continue;
        const d = modifiedUntrackedEntry(cwd, runDir, rel, copyAbs);
        diff += d.diff;
        changed.push(d.entry);
        continue;
      }
      const nowMode = lstatSync(abs).mode & 0o777;
      const nowHash = hashFile(abs);
      if (nowHash === entry.sha256 && nowMode === entry.mode) continue;
      const d = modifiedUntrackedEntry(cwd, runDir, rel, copyAbs);
      diff += d.diff;
      changed.push(d.entry);
    }
    writeFileSync(outPath, diff);
    return { changed, diff };
  }
  const startPath = join(runDir, "start");
  const startMs = existsSync(startPath) ? Number(readFileSync(startPath, "utf8")) || 0 : 0;
  const files = walkNonGit(cwd, excludeRel, startMs);
  let diff = "";
  const changed: ChangedFile[] = [];
  for (const f of files) {
    changed.push({ path: f, added: null, removed: null });
    let body = "";
    try {
      body = readFileSync(join(cwd, f), "utf8").slice(0, 20000);
    } catch {}
    diff += `=== ${f}\n${body}\n`;
  }
  writeFileSync(outPath, diff);
  return { changed, diff };
}

export function changedFiles(cwd: string, runDir: string, excludeRel: string): string[] {
  return computeChanges(cwd, runDir, excludeRel).changed.map((c) => c.path);
}

export function savePatch(cwd: string, runDir: string, name: string, excludeRel: string): { files: number; path: string } {
  if (!isGitRepo(cwd) || !baseOf(runDir)) return { files: 0, path: "" };
  const { changed, diff } = computeChanges(cwd, runDir, excludeRel);
  const path = join(runDir, `${name}.patch`);
  writeFileSync(path, diff);
  return { files: changed.length, path };
}

export function resetToBase(cwd: string, runDir: string, excludeRel: string): boolean {
  const base = baseOf(runDir);
  if (!isGitRepo(cwd) || !base) return false;
  const ex = excludes(excludeRel);
  const modified = git(cwd, ["diff", "--name-only", base, "--", ".", ...ex]).stdout.split(/\r?\n/).filter(Boolean);
  for (const f of modified) {
    if (git(cwd, ["cat-file", "-e", `${base}:${f}`]).ok) git(cwd, ["checkout", "-q", base, "--", f]);
    else rmSync(join(cwd, f), { force: true });
  }
  for (const f of newFiles(cwd, runDir, excludeRel)) {
    const abs = join(cwd, f);
    // lstat-based existence: a broken symlink is still created work and must go
    if (lexists(abs)) rmSync(abs, { force: true });
  }
  const pre = readUntrackedBase(runDir);
  for (const rel of Object.keys(pre)) {
    const entry = pre[rel];
    const copyAbs = untrackedBasePath(runDir, rel);
    if (!lexists(copyAbs)) continue;
    const abs = join(cwd, rel);
    mkdirSync(dirname(abs), { recursive: true });
    if (lexists(abs)) rmSync(abs, { force: true });
    if (entry.kind === "symlink") {
      symlinkSync(entry.symlink ?? readlinkSync(copyAbs), abs);
    } else {
      copyFileSync(copyAbs, abs);
      if (typeof entry.mode === "number") chmodSync(abs, entry.mode);
    }
  }
  return true;
}

// Put the tree at a diff (relative to the base). The current tree is saved to
// memory first: if the diff does not apply, the tree is rolled back to exactly
// what it was and the call throws if even that fails.
export function restoreWorkFromDiff(cwd: string, runDir: string, excludeRel: string, patch: string): boolean {
  if (!isGitRepo(cwd) || !baseOf(runDir)) return false;
  const current = computeChanges(cwd, runDir, excludeRel).diff;
  if (!resetToBase(cwd, runDir, excludeRel)) return false;
  if (!patch.trim()) return true;
  if (git(cwd, ["apply", "--binary", "-"], { input: patch }).ok) return true;
  const reset = resetToBase(cwd, runDir, excludeRel);
  const rolledBack = reset && (!current.trim() || git(cwd, ["apply", "--binary", "-"], { input: current }).ok);
  if (!rolledBack) {
    throw new Error("could not restore the tree to the requested change, and the rollback of the current tree did not apply");
  }
  return false;
}

// Put the tree at the saved patch. The current tree is saved to memory first:
// if the patch does not apply, the tree is rolled back to exactly what it was.
export function restorePatch(cwd: string, runDir: string, name: string, excludeRel: string): boolean {
  const patchPath = join(runDir, `${name}.patch`);
  if (!existsSync(patchPath)) return false;
  const patch = readFileSync(patchPath, "utf8");
  return restoreWorkFromDiff(cwd, runDir, excludeRel, patch);
}

export function cleanTree(cwd: string, runDir: string, base: string): string | null {
  const target = join(runDir, "baseline-tree");
  if (existsSync(target)) removeCleanTree(cwd, runDir);
  const r = git(cwd, ["worktree", "add", "-q", "--detach", target, base]);
  return r.ok ? target : null;
}

export function removeCleanTree(cwd: string, runDir: string): void {
  const target = join(runDir, "baseline-tree");
  if (!existsSync(target)) return;
  git(cwd, ["worktree", "remove", "--force", target]);
  rmSync(target, { recursive: true, force: true });
}

export function trackedAtBase(cwd: string, runDir: string, path: string): boolean {
  const base = baseOf(runDir);
  if (!base) return false;
  return git(cwd, ["cat-file", "-e", `${base}:${path}`]).ok;
}

// A role that runs `git checkout HEAD~1` must not leave the tree on the code
// before the run's start: put HEAD back where the run found it.
export function ensureHead(cwd: string, runDir: string): string | null {
  if (!isGitRepo(cwd) || !existsSync(join(runDir, "head.txt"))) return null;
  const want = readFileSync(join(runDir, "head.txt"), "utf8").trim();
  if (!want) return null;
  const sym = git(cwd, ["symbolic-ref", "-q", "--short", "HEAD"]).stdout.trim();
  const now = sym || git(cwd, ["rev-parse", "-q", "--verify", "HEAD"]).stdout.trim();
  if (now === want) return null;
  const a = git(cwd, ["rev-parse", "-q", "--verify", now]).stdout.trim();
  const b = git(cwd, ["rev-parse", "-q", "--verify", want]).stdout.trim();
  if (a && a === b) return null;
  if (git(cwd, ["checkout", "-q", want]).ok) return `HEAD had moved to ${now}; put back on ${want}`;
  return `HEAD MOVED to ${now} and could not be put back on ${want}`;
}
