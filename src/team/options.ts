// SPDX-License-Identifier: MIT
// Plugin options, read from the object form in opencode.json(c), plus the
// per-call overrides team_solve accepts.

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

function normalizeRunsDir(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_OPTIONS.runsDir;
  const s = raw
    .trim()
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (!s || s.startsWith("/") || s.split("/").includes("..") || s === ".git" || s.startsWith(".git/")) {
    return DEFAULT_OPTIONS.runsDir;
  }
  return s;
}

function intIn(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function parseOptions(raw: unknown): TeamSolveOptions {
  const r = (raw ?? {}) as Record<string, unknown>;
  const out: TeamSolveOptions = {
    runsDir: normalizeRunsDir(r.runsDir),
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
