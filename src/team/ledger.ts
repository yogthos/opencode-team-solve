// SPDX-License-Identifier: MIT
// The run folder and its state. Every role reads the ledger from disk; the
// state file is the machine-readable record of what the harness did.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { captureBase } from "./snapshot.js";
import { renderTask } from "./task.js";
import { VERSION } from "../version.js";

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
  status: "running" | "done" | "cancelled" | "failed";
  options: RunOptions;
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
    writeFileSync(this.path(name), content);
  }

  append(name: string, content: string): void {
    appendFileSync(this.path(name), content);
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

export interface Run { id: string; dir: string; ledger: Ledger; state: RunState }

export function createRun(opts: {
  cwd: string;
  runsDirRel: string;
  prompt: string;
  options: RunOptions;
  now?: Date;
}): Run {
  const now = opts.now ?? new Date();
  const id = newRunId(opts.prompt, now);
  const root = resolve(opts.cwd, opts.runsDirRel);
  const dir = resolve(root, id);
  mkdirSync(dir, { recursive: true });
  // The run ledger is never part of the change: the runs root ignores itself.
  const ignore = join(root, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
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
    steps: [],
  };
  ledger.saveState(state);
  captureBase(opts.cwd, dir, opts.runsDirRel);
  return { id, dir, ledger, state };
}

export function listRuns(cwd: string, runsDirRel: string): string[] {
  const root = resolve(cwd, runsDirRel);
  if (!existsSync(root)) return [];
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(root, e.name, "state.json")))
      .map((e) => e.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

export function openRun(cwd: string, runsDirRel: string, id: string): Run {
  const dir = resolve(cwd, runsDirRel, id);
  const ledger = new Ledger(dir);
  if (!existsSync(join(dir, "state.json"))) throw new Error(`no such run: ${id}`);
  return { id, dir, ledger, state: ledger.state() };
}
