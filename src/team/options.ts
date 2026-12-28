// SPDX-License-Identifier: MIT
// Plugin options, read from the object form in opencode.json(c), plus the
// per-call overrides team_solve accepts.

import { existsSync, readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { canonicalPath } from "./ledger.js";

export interface TeamSolveOptions {
  /** Where run folders live, relative to the project root. Self-gitignored. */
  runsDir: string;
  /** Most repair rounds after the first solve (0 = one solve and no repair). */
  rounds: number;
  /** Wall clock for one Check command. */
  checkTimeoutMs: number;
  /** Wall clock for one role turn. */
  roleTimeoutMs: number;
  /** Try one solver turn before the ideation and the team loop. */
  directFirst: boolean;
  /** GVS5H per-role temperatures (plan 0.3, ideate 0.4, work 0.2). */
  temperatures: boolean;
  /** provider/model[#variant] for every role; unset inherits the architect's model. */
  model?: string;
}

export const DEFAULT_OPTIONS: TeamSolveOptions = {
  runsDir: ".opencode/team-solve",
  rounds: 2,
  checkTimeoutMs: 10 * 60 * 1000,
  roleTimeoutMs: 60 * 60 * 1000,
  directFirst: false,
  temperatures: true,
};

export const MAX_ROUNDS = 10;

// A runs root must be a dedicated folder: relative, inside the project, not
// the project itself and not a source folder that already holds other files.
const RUNS_ROOT_ENTRIES = new Set([".gitignore", ".lock", "untracked-base"]);

function looksLikeRunsRoot(cwd: string, rel: string): boolean {
  const abs = resolve(cwd, rel);
  if (abs === resolve(cwd)) return false;
  // physical containment: the runs root (through any symlink) must stay in the project
  const projectReal = canonicalPath(cwd);
  const rootReal = canonicalPath(abs);
  if (rootReal === projectReal || !rootReal.startsWith(`${projectReal}${sep}`)) return false;
  if (!existsSync(abs)) return true;
  try {
    for (const entry of readdirSync(abs)) {
      if (RUNS_ROOT_ENTRIES.has(entry)) continue;
      // a previous run folder or one of the lock/tmp entries
      if (entry.startsWith(".")) continue;
      if (existsSync(join(abs, entry, "state.json"))) continue;
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

function normalizeRunsDir(raw: unknown, cwd?: string): string {
  if (typeof raw !== "string") return DEFAULT_OPTIONS.runsDir;
  const s = raw
    .trim()
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (!s || s === "." || s.startsWith("/") || s.split("/").includes("..") || s === ".git" || s.startsWith(".git/")) {
    return DEFAULT_OPTIONS.runsDir;
  }
  if (cwd && !looksLikeRunsRoot(cwd, s)) return DEFAULT_OPTIONS.runsDir;
  return s;
}

function intIn(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function parseOptions(raw: unknown, cwd?: string): TeamSolveOptions {
  const r = (raw ?? {}) as Record<string, unknown>;
  const out: TeamSolveOptions = {
    runsDir: normalizeRunsDir(r.runsDir, cwd),
    rounds: intIn(r.rounds, DEFAULT_OPTIONS.rounds, 0, MAX_ROUNDS),
    checkTimeoutMs: intIn(r.checkTimeoutMs, DEFAULT_OPTIONS.checkTimeoutMs, 5_000, 2 * 60 * 60 * 1000),
    roleTimeoutMs: intIn(r.roleTimeoutMs, DEFAULT_OPTIONS.roleTimeoutMs, 60_000, 4 * 60 * 60 * 1000),
    directFirst: r.directFirst === true,
    temperatures: r.temperatures !== false,
  };
  if (typeof r.model === "string" && r.model.trim()) out.model = r.model.trim();
  return out;
}

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export function parseModelRef(model: string): ModelRef | null {
  const [main, variant] = model.split("#", 2);
  const slash = main.indexOf("/");
  if (slash <= 0 || slash === main.length - 1) return null;
  const ref: ModelRef = { providerID: main.slice(0, slash), id: main.slice(slash + 1) };
  if (variant) ref.variant = variant;
  return ref;
}
