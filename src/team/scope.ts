// SPDX-License-Identifier: MIT
// The Scope report: each file the run changed, with the lines it added and
// removed, against task.md's Scope. A file outside the Scope is the review's
// to judge, never a hard failure: a correct patch touched three middleware
// files the planner had not named and was failed for it. An edit to a file
// outside the Scope is flagged; a NEW file beside a scoped existing file is
// inside (a test needs its fixture next to it).

export interface ChangedFile {
  added: number | null;
  removed: number | null;
  path: string;
}

export interface ScopeResult {
  lines: string[];
  report: string;
  inScope: number;
  outOfScope: number;
}

export function parseScopePaths(scopeSection: string): string[] {
  return [...scopeSection.matchAll(/`([^`]*)`/g)].map((m) => m[1].trim()).map((p) => {
    let s = p.replace(/^\.\//, "").replace(/\/+$/, "");
    if (s === "" || s === ".") s = ".";
    return s;
  });
}

export function isInside(file: string, scope: string[]): boolean {
  if (scope.length === 0) return true;
  for (const s of scope) {
    if (s === ".") return true;
    if (file === s) return true;
    if (file.startsWith(`${s}/`)) return true;
  }
  return false;
}

function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "." : p.slice(0, i);
}

export function scopeReport(opts: {
  changed: ChangedFile[];
  scopeSection: string;
  isTrackedAtBase?: (p: string) => boolean;
  exists?: (p: string) => boolean;
}): ScopeResult {
  const scope = parseScopePaths(opts.scopeSection);
  const tracked = opts.isTrackedAtBase ?? (() => false);
  const exists = opts.exists ?? (() => false);
  const lines: string[] = [];
  if (scope.length === 0) {
    lines.push("scope: none named in backticks in task.md, so not checked");
  } else {
    lines.push(`scope: ${scope.join(" ")}`);
  }

  const beside = (file: string): boolean => {
    if (tracked(file)) return false;
    for (const s of scope) {
      if (s === "." || !exists(s)) continue;
      const d = dirname(s);
      if (d !== "." && file.startsWith(`${d}/`)) return true;
    }
    return false;
  };

  let inScope = 0;
  let outOfScope = 0;
  for (const f of opts.changed) {
    const counts = f.added === null || f.removed === null ? "" : ` +${f.added} -${f.removed}`;
    if (isInside(f.path, scope) || beside(f.path)) {
      lines.push(`changed: ${f.path}${counts}`);
      inScope++;
    } else {
      lines.push(`OUTSIDE THE SCOPE: ${f.path}${counts} (undo it: git checkout the file, or delete it when the run made it)`);
      outOfScope++;
    }
  }
  return { lines, report: lines.join("\n"), inScope, outOfScope };
}
