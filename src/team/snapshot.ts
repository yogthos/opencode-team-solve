// SPDX-License-Identifier: MIT
// The tree's state: a snapshot taken when the run starts (base commit, files
// already untracked, HEAD), what the run changed since (changes.diff), the
// per-file counts, and patches to keep or put back. The run's own folder never
// counts as a change.

import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { git } from "./git.js";
import type { ChangedFile } from "./scope.js";

export interface BaseInfo {
  isGit: boolean;
  base?: string;
  head?: string;
  untrackedBefore: string[];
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

function readLines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.length > 0);
}

export function captureBase(cwd: string, runDir: string, excludeRel: string): BaseInfo {
  writeFileSync(join(runDir, "start"), String(Date.now()));
  if (!isGitRepo(cwd)) {
    writeFileSync(join(runDir, "untracked-before.txt"), "");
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
  writeFileSync(join(runDir, "untracked-before.txt"), before.length > 0 ? `${before.join("\n")}\n` : "");
  return { isGit: true, base: base || undefined, head: head || undefined, untrackedBefore: before };
}

function baseOf(runDir: string): string | undefined {
  if (!existsSync(join(runDir, "base.txt"))) return undefined;
  return readFileSync(join(runDir, "base.txt"), "utf8").trim() || undefined;
}

function newFiles(cwd: string, runDir: string, excludeRel: string): string[] {
  const before = new Set(readLines(join(runDir, "untracked-before.txt")));
  const r = git(cwd, ["ls-files", "--others", "--exclude-standard", "--", ".", ...excludes(excludeRel)]);
  return r.stdout
    .split(/\r?\n/)
    .filter((f) => f.length > 0 && !before.has(f));
}

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function newFileEntry(cwd: string, runDir: string, file: string): { diff: string; entry: ChangedFile } {
  const diff = git(cwd, ["diff", "--no-ext-diff", "--no-color", "--no-index", "--binary", "--", "/dev/null", file]).stdout;
  let added: number | null = null;
  try {
    const buf = readFileSync(join(cwd, file));
    if (!isBinary(buf)) added = buf.toString("utf8").split("\n").length - 1;
  } catch {}
  return { diff, entry: { path: file, added, removed: added === null ? null : 0 } };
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
    try {
      if (statSync(join(cwd, f)).isFile()) rmSync(join(cwd, f), { force: true });
    } catch {}
  }
  return true;
}

export function restorePatch(cwd: string, runDir: string, name: string, excludeRel: string): boolean {
  const patchPath = join(runDir, `${name}.patch`);
  if (!existsSync(patchPath)) return false;
  if (!resetToBase(cwd, runDir, excludeRel)) return false;
  const patch = readFileSync(patchPath, "utf8");
  if (!patch.trim()) return true;
  return git(cwd, ["apply", "--binary", "-"], { input: patch }).ok;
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
