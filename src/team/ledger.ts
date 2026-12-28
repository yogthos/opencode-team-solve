// SPDX-License-Identifier: MIT
// The run folder and its state. Every role reads the ledger from disk; the
// state file is the machine-readable record of what the harness did, written
// atomically (temp file + rename) so a crash never leaves half a JSON file.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { captureBase } from "./snapshot.js";
import { renderTask } from "./task.js";
import { VERSION } from "../version.js";

export type RunStatus = "running" | "done" | "cancelled" | "failed" | "stalled";

export type Phase =
  | "plan"
  | "baseline"
  | "reproduce"
  | "ideate"
  | "solve"
  | "test"
  | "review"
  | "repair"
  | "finalize"
  | "judge"
  | "verify"
  | "done";

export const PHASES: Phase[] = [
  "plan",
  "baseline",
  "reproduce",
  "ideate",
  "solve",
  "test",
  "review",
  "repair",
  "finalize",
  "judge",
  "verify",
  "done",
];

export interface RunOptions {
  rounds: number;
  directFirst: boolean;
  checkTimeoutMs: number;
  model?: string;
}

export interface StepRecord {
  step: string;
  round?: number;
  role?: string;
  status: "ok" | "failed" | "skipped" | "cancelled";
  at: string;
  note?: string;
  durationMs?: number;
  cost?: number;
  tokens?: { input?: number; output?: number };
  sessionID?: string;
}

export interface RunState {
  version: 1;
  plugin: string;
  id: string;
  createdAt: string;
  updatedAt: string;
  prompt: string;
  status: RunStatus;
  options: RunOptions;
  /** The next phase the driver runs; set before each action so a crashed run can resume. */
  phase?: Phase;
  /** The round of the current tree (0 = the direct attempt, 1 = first solve, +1 per repair/finalize). */
  round?: number;
  /** Repair rounds run so far (budget: options.rounds). */
  repairs?: number;
  /** The one fresh finalize turn already ran. */
  finalized?: boolean;
  /** Check / Scope overrides the person gave, kept so a later plan rerun honors them. */
  overrides?: { check?: string; scope?: string[] };
  /** Feedback from chat for the next repair/solve turn. */
  feedback?: string;
  steps: StepRecord[];
  verdict?: "PASS" | "FAIL";
  check?: { kind: string; status: 0 | 1 | 3; round: number };
  best?: { round: number; files: number; review?: "PASS" | "FAIL" | "none" };
  review?: "PASS" | "FAIL" | "none";
  judge?: "PASS" | "FAIL" | "none";
  keptBest?: boolean;
  error?: string;
  totalCost?: number;
}

export function slugify(text: string): string {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4)
    .join("-")
    .slice(0, 24)
    .replace(/-+$/g, "");
  return words || "run";
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

export function newRunId(task: string, now: Date = new Date()): string {
  return `${stamp(now)}-${slugify(task)}`;
}

// Run ids are opaque directory names: no separators, no dots-only, no escapes.
export function isValidRunId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes("..");
}

// Resolve a path through whatever part of it already exists: symlinks in any
// existing ancestor (and the leaf itself) are followed, so containment can be
// checked before the leaf is created.
export function canonicalPath(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

// The runs root must physically live inside the project: a symlinked runs dir
// pointing elsewhere is refused before any ledger, lock or request is written.
export function assertRunsRootInsideProject(cwd: string, runsDirRel: string): string {
  const projectReal = canonicalPath(cwd);
  const rootReal = canonicalPath(resolve(cwd, runsDirRel));
  if (rootReal === projectReal || !rootReal.startsWith(`${projectReal}${sep}`)) {
    throw new Error(`the runs dir ${runsDirRel} resolves outside the project (${rootReal})`);
  }
  return rootReal;
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, content);
  try {
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export class Ledger {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = resolve(dir);
  }

  path(name: string): string {
    const p = resolve(this.dir, name);
    if (p !== this.dir && !p.startsWith(`${this.dir}/`)) throw new Error(`path escapes the run folder: ${name}`);
    return p;
  }

  read(name: string): string | undefined {
    const p = this.path(name);
    return existsSync(p) ? readFileSync(p, "utf8") : undefined;
  }

  exists(name: string): boolean {
    return existsSync(this.path(name));
  }

  write(name: string, content: string): void {
    const p = this.path(name);
    mkdirSync(resolve(p, ".."), { recursive: true });
    atomicWrite(p, content);
  }

  append(name: string, content: string): void {
    appendFileSync(this.path(name), content);
  }

  remove(name: string): void {
    rmSync(this.path(name), { force: true });
  }

  readJson<T>(name: string): T | undefined {
    const raw = this.read(name);
    if (raw === undefined) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  writeJson(name: string, value: unknown): void {
    this.write(name, `${JSON.stringify(value, null, 2)}\n`);
  }

  state(): RunState {
    const s = this.readJson<RunState>("state.json");
    if (!s) throw new Error(`no run state in ${this.dir}`);
    return s;
  }

  saveState(state: RunState): void {
    state.updatedAt = new Date().toISOString();
    this.writeJson("state.json", state);
  }

  record(state: RunState, step: Omit<StepRecord, "at">): void {
    state.steps.push({ ...step, at: new Date().toISOString() });
    if (step.cost) state.totalCost = (state.totalCost ?? 0) + step.cost;
    this.saveState(state);
  }
}

export interface Run {
  id: string;
  dir: string;
  ledger: Ledger;
  state: RunState;
}

export function createRun(opts: {
  cwd: string;
  runsDirRel: string;
  prompt: string;
  options: RunOptions;
  now?: Date;
  /** Snapshot the tree now (default). solveTask takes the snapshot under the working-tree lock instead. */
  capture?: boolean;
}): Run {
  const now = opts.now ?? new Date();
  const root = resolve(opts.cwd, opts.runsDirRel);
  // The runs root must physically live inside the project. Validated on the
  // prospective path (symlinked ancestors resolved) BEFORE anything is
  // created, so a misconfigured root never creates a directory outside.
  assertRunsRootInsideProject(opts.cwd, opts.runsDirRel);
  mkdirSync(root, { recursive: true });
  // The run ledger is never part of the change: the runs root ignores itself.
  const ignore = join(root, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  // Atomic allocation: two runs started in the same second never share a folder.
  const baseId = newRunId(opts.prompt, now);
  let id = baseId;
  let dir = resolve(root, id);
  let made = false;
  for (let attempt = 0; attempt < 8 && !made; attempt++) {
    if (attempt > 0) {
      id = `${baseId}-${randomBytes(2).toString("hex")}`;
      dir = resolve(root, id);
    }
    try {
      mkdirSync(dir);
      made = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  if (!made) throw new Error(`could not allocate a run folder under ${root}`);
  const ledger = new Ledger(dir);
  ledger.write("prompt.md", opts.prompt);
  ledger.write("task.md", renderTask(opts.prompt));
  const state: RunState = {
    version: 1,
    plugin: `opencode-team-solve ${VERSION}`,
    id,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    prompt: opts.prompt,
    status: "running",
    options: opts.options,
    phase: "plan",
    steps: [],
  };
  ledger.saveState(state);
  if (opts.capture !== false) captureBase(opts.cwd, dir, opts.runsDirRel);
  return { id, dir, ledger, state };
}

export function listRuns(cwd: string, runsDirRel: string): string[] {
  const root = resolve(cwd, runsDirRel);
  if (!existsSync(root)) return [];
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && isValidRunId(e.name) && existsSync(join(root, e.name, "state.json")))
      .map((e) => e.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

export function openRun(cwd: string, runsDirRel: string, id: string): Run {
  if (!isValidRunId(id)) throw new Error(`invalid run id: ${id}`);
  const root = resolve(cwd, runsDirRel);
  const dir = resolve(root, id);
  if (!dir.startsWith(`${root}${sep}`)) throw new Error(`invalid run id: ${id}`);
  // Physical containment: the runs root must be inside the project, and a
  // symlinked run folder pointing outside the runs root is refused, whatever
  // its lexical path looks like.
  let realRoot: string;
  let real: string;
  try {
    realRoot = assertRunsRootInsideProject(cwd, runsDirRel);
    real = realpathSync(dir);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("the runs dir")) throw e;
    throw new Error(`no such run: ${id}`);
  }
  if (real !== realRoot && !real.startsWith(`${realRoot}${sep}`)) throw new Error(`invalid run id: ${id}`);
  const ledger = new Ledger(real);
  if (!existsSync(join(real, "state.json"))) throw new Error(`no such run: ${id}`);
  return { id, dir: real, ledger, state: ledger.state() };
}
