// SPDX-License-Identifier: MIT
// The task's Check, as task.md names it: a command (exit 0 = the work is
// right), samples (tests/N.in against tests/N.out), or nothing to run (the
// judge decides). Status 0 passed, 1 failed, 3 nothing it says counts.
//
// Baseline rule: when the Check already fails on the tree as the run found it,
// it counts only what the change does to the failing tests: tests the change
// makes fail fail it; pre-existing failures it fixes pass it; the same failures
// with no file of the Scope changed mean the change did nothing the Check can
// see; the same failures with a real change in scope leave the decision to the
// judge.
//
// Processes run asynchronously, in their own process group, so a timeout or a
// cancellation kills the whole tree (shell and its children) and the event
// loop stays free to process the cancellation.

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseCheck } from "./task.js";
import { scopeReport, type ChangedFile } from "./scope.js";
import { cleanTree, isGitRepo, removeCleanTree } from "./snapshot.js";

export type CheckStatus = 0 | 1 | 3;
export type Part = [string, CheckStatus];

export interface CheckRun {
  kind: string;
  status: CheckStatus;
  log: string;
  parts: Part[];
  command?: string;
  cancelled: boolean;
}

export function hasSampleTests(cwd: string): boolean {
  try {
    return readdirSync(join(cwd, "tests")).some((f) => f.endsWith(".in"));
  } catch {
    return false;
  }
}

function readTrim(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

// The failing tests a runner's log lists, one per line, sorted. Null when the
// log is not a finished run of a known runner, or its count of failures does
// not match the list it printed, or it names none: then nothing is known about
// which tests failed.
export function parseFailures(log: string): string[] | null {
  const py = new Set<string>();
  const ut = new Set<string>();
  const go = new Set<string>();
  let pyn = 0;
  let pydone = false;
  let pyexp = 0;
  let utn = 0;
  let utran = false;
  let utdone = false;
  let utexp = 0;
  let godone = false;

  const num = (line: string, word: string): number => {
    const m = new RegExp(`(\\d+) ${word}\\b`).exec(line);
    return m ? Number(m[1]) : 0;
  };

  for (const line of log.split(/\r?\n/)) {
    if (/^(FAILED|ERROR) [^ (]/.test(line)) {
      py.add(line.slice(line.indexOf(" ") + 1).replace(/ - .*$/, ""));
      pyn++;
    }
    if (
      /\d+ (passed|failed|errors?|skipped|deselected|xfailed|xpassed)[ ,].* in [0-9.]+s|\d+ (passed|failed|errors?|skipped) in [0-9.]+s|no tests ran in [0-9.]+s/.test(line)
    ) {
      pydone = true;
      pyexp = num(line, "failed") + num(line, "errors?");
    }
    if (/^(FAIL|ERROR): /.test(line)) {
      ut.add(line.slice(line.indexOf(": ") + 2));
      utn++;
    }
    if (/^Ran \d+ tests? in /.test(line)) utran = true;
    if (utran && /^OK( |$)/.test(line)) {
      utdone = true;
      utexp = 0;
    }
    if (utran && /^FAILED \(/.test(line)) {
      utdone = true;
      const f = /failures=(\d+)/.exec(line);
      const e = /errors=(\d+)/.exec(line);
      utexp = (f ? Number(f[1]) : 0) + (e ? Number(e[1]) : 0);
    }
    const goFail = /^[ \t]*--- FAIL: (.*)$/.exec(line);
    if (goFail) go.add(goFail[1].replace(/ \([0-9.]+s\)$/, ""));
    if (/^(ok|FAIL|\?)[ \t]+[^ \t:]+([ \t]|$)/.test(line)) godone = true;
    const goPkg = /^FAIL[ \t]+(.*)$/.exec(line);
    if (goPkg && /^FAIL[ \t]+[^ \t:]+([ \t]|$)/.test(line)) {
      go.add(`package ${goPkg[1].replace(/[ \t]+[0-9.]+s$/, "")}`);
    }
  }

  const out: string[] = [];
  if (pydone) {
    if (pyn !== pyexp) return null;
    out.push(...py);
  }
  if (utran) {
    if (!(utdone && utn === utexp)) return null;
    out.push(...ut);
  }
  if (godone) out.push(...go);
  if (out.length === 0) return null;
  return [...new Set(out)].sort();
}

export interface ProcResult {
  status: number;
  output: string;
  timedOut: boolean;
  aborted: boolean;
  /** The process's own exit code, or null when it never exited on its own (spawn error, signal, timeout). */
  exitCode: number | null;
  /** Spawn/exec failure (missing interpreter, EACCES, ...). */
  error?: string;
  signal?: string | null;
  /** stdout only (the merged log is `output`). */
  stdout: string;
}

const OUTPUT_CAP = 8 * 1024 * 1024;

// Run a program in its own process group. On timeout or abort the whole group
// is signalled (SIGTERM, then SIGKILL after a short grace).
export function runProcess(
  exe: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; input?: string | Buffer }
): Promise<ProcResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, {
        cwd: opts.cwd,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      resolve({ status: 1, output: `\n<cannot run ${exe}: ${msg}>\n`, timedOut: false, aborted: false, exitCode: null, error: msg, stdout: "" });
      return;
    }
    let output = "";
    let stdout = "";
    const append = (chunk: Buffer): void => {
      if (output.length < OUTPUT_CAP) output += chunk.toString("utf8");
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      append(chunk);
      if (stdout.length < OUTPUT_CAP) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", append);
    try {
      if (opts.input !== undefined) child.stdin?.end(opts.input);
      else child.stdin?.end();
    } catch {}

    let done = false;
    let timedOut = false;
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const killTree = (sig: NodeJS.Signals): void => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {}
      }
    };
    const terminate = (): void => {
      killTree("SIGTERM");
      if (killTimer) return;
      killTimer = setTimeout(() => {
        if (!done) killTree("SIGKILL");
      }, 2000);
      if (typeof (killTimer as { unref?: () => void }).unref === "function") (killTimer as unknown as { unref: () => void }).unref();
    };
    const onAbort = (): void => {
      aborted = true;
      terminate();
    };
    let exitCode: number | null = null;
    let signal: string | null = null;
    let spawnError: string | undefined;
    const finish = (status: number): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      // A process cut by timeout/abort or that never spawned has no genuine exit code.
      const genuine = !timedOut && !aborted && spawnError === undefined && exitCode !== null && signal === null;
      resolve({
        status,
        output,
        stdout,
        timedOut,
        aborted,
        exitCode: genuine ? exitCode : null,
        ...(spawnError !== undefined ? { error: spawnError } : {}),
        signal,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, Math.max(1, opts.timeoutMs));
    if (opts.signal) {
      opts.signal.addEventListener("abort", onAbort, { once: true });
      if (opts.signal.aborted) onAbort();
    }
    child.on("error", (e: Error) => {
      spawnError = e.message;
      output += `\n<cannot run ${exe}: ${e.message}>\n`;
      finish(1);
    });
    child.on("close", (code, sig) => {
      exitCode = code;
      signal = sig;
      finish(code ?? 1);
    });
  });
}

async function runShell(cwd: string, command: string, timeoutMs: number, signal?: AbortSignal): Promise<ProcResult> {
  return runProcess("bash", ["-c", command], { cwd, timeoutMs, signal });
}

function describeResult(r: ProcResult, timeoutMs: number): string {
  if (r.aborted) return "\n<cancelled>\n";
  if (r.timedOut) return `\n<check timed out after ${Math.round(timeoutMs / 1000)}s>\n`;
  return "";
}

async function runSamples(
  cwd: string,
  deadline: number,
  signal?: AbortSignal
): Promise<{ status: 0 | 1; log: string; aborted: boolean }> {
  const dir = join(cwd, "tests");
  let inputs: string[] = [];
  try {
    inputs = readdirSync(dir)
      .filter((f) => f.endsWith(".in"))
      .sort();
  } catch {}
  if (inputs.length === 0) return { status: 1, log: "FAIL: no sample inputs found\n", aborted: false };
  let log = "";
  let failures = 0;
  for (const name of inputs) {
    const input = join(dir, name);
    const expectedPath = join(dir, name.replace(/\.in$/, ".out"));
    if (!existsSync(expectedPath)) {
      log += `FAIL tests/${name}: missing tests/${name.replace(/\.in$/, ".out")}\n`;
      failures++;
      continue;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      log += `FAIL tests/${name}: the Check ran out of time\n`;
      failures++;
      continue;
    }
    const r = await runProcess("python3", ["solution.py"], {
      cwd,
      input: readFileSync(input),
      timeoutMs: Math.min(remaining, 10_000),
      signal,
    });
    if (r.aborted) {
      log += `FAIL tests/${name}: cancelled\n`;
      return { status: 1, log, aborted: true };
    }
    const expected = readFileSync(expectedPath, "utf8");
    const got = r.stdout;
    if (r.status === 0 && got === expected) {
      log += `PASS tests/${name}\n`;
    } else if (r.timedOut) {
      log += `FAIL tests/${name}: solution timed out\n`;
      failures++;
    } else if (r.status !== 0) {
      log += `FAIL tests/${name}: solution exited unsuccessfully\n`;
      failures++;
    } else {
      log += `FAIL tests/${name}: output differs\n--- expected\n${expected.slice(0, 2000)}\n--- got\n${got.slice(0, 2000)}\n`;
      failures++;
    }
  }
  log += `Samples: ${inputs.length}; failures: ${failures}\n`;
  return { status: failures === 0 ? 0 : 1, log, aborted: false };
}

function normalizeLog(log: string): string {
  return log.split(/\r?\n/).slice(1).join("\n").replace(/\d+/g, "#").trim();
}

export interface RunCheckOpts {
  cwd: string;
  runDir: string;
  taskMd: string;
  timeoutMs: number;
  changed: ChangedFile[];
  scopeSection: string;
  isTrackedAtBase: (p: string) => boolean;
  exists: (p: string) => boolean;
  signal?: AbortSignal;
}

export async function runCheck(opts: RunCheckOpts): Promise<CheckRun> {
  const { cwd, runDir, signal } = opts;
  const spec = parseCheck(opts.taskMd, { hasSamples: hasSampleTests(cwd) });
  let kind: string = spec.kind;
  let status: CheckStatus = 3;
  let log = "";
  const parts: Part[] = [];
  let cancelled = signal?.aborted ?? false;
  const deadline = Date.now() + opts.timeoutMs;

  if (spec.kind === "command" && spec.command) {
    log += `check: ${spec.command}\n`;
    const r = await runShell(cwd, spec.command, opts.timeoutMs, signal);
    log += r.output;
    if (r.aborted) {
      cancelled = true;
      log += describeResult(r, opts.timeoutMs);
      status = 1;
    } else if (r.status === 0 && !r.timedOut) {
      status = 0;
    } else if (r.timedOut) {
      // A timeout is the Check failing, full stop: it never enters the
      // baseline comparison and never hands the decision to the judge.
      log += describeResult(r, opts.timeoutMs);
      status = 1;
    } else if (readTrim(join(runDir, "baseline-status.txt")) === "1") {
      log += describeResult(r, opts.timeoutMs);
      const baselineLog = readTrim(join(runDir, "baseline-check.log"));
      const before = parseFailures(baselineLog);
      const after = parseFailures(log);
      const scope = scopeReport({
        changed: opts.changed,
        scopeSection: opts.scopeSection,
        isTrackedAtBase: opts.isTrackedAtBase,
        exists: opts.exists,
      });
      const inScope = scope.inScope;
      if (before && after) {
        const added = after.filter((t) => !before.includes(t));
        const fixed = before.filter((t) => !after.includes(t));
        if (added.length > 0) {
          log +=
            "\nthe tests this change makes fail (they pass on the tree as the run found it, baseline-check.log):\n" +
            added.join("\n") +
            "\n";
          status = 1;
        } else if (fixed.length > 0) {
          log +=
            "\nthe Check fails on the tree as the run found it too (baseline-check.log); this change fixes:\n" +
            fixed.join("\n") +
            "\n";
          status = 0;
        } else if (inScope === 0) {
          log +=
            "\nthe Check fails as it did on the tree as the run found it (baseline-check.log), and no file of the Scope changed: the change did nothing it can see\n";
          status = 1;
        } else {
          log +=
            "\nthe Check fails as it did on the tree as the run found it (baseline-check.log) and the change fixes none of its failures: nothing it says counts, the judge decides\n";
          kind = "judge";
          status = 3;
        }
      } else if (normalizeLog(log) === normalizeLog(baselineLog)) {
        if (inScope === 0) {
          log +=
            "\nthe Check fails as it did on the tree as the run found it (baseline-check.log), and no file of the Scope changed: the change did nothing it can see\n";
          status = 1;
        } else {
          log +=
            "\nthe Check fails as it did on the tree as the run found it (baseline-check.log): nothing it says counts, the judge decides\n";
          kind = "judge";
          status = 3;
        }
      } else {
        log +=
          "\nthe Check also fails on the tree as the run found it (baseline-check.log): nothing it says counts, the judge decides\n";
        kind = "judge";
        status = 3;
      }
    } else {
      log += describeResult(r, opts.timeoutMs);
      status = 1;
    }
    parts.push(["command", status]);
  } else if (spec.kind === "samples") {
    log += "check: samples\n";
    const s = await runSamples(cwd, deadline, signal);
    log += s.log;
    status = s.status;
    cancelled = cancelled || s.aborted;
    parts.push(["samples", status]);
  } else {
    log += "check: nothing to run, the judge decides\n";
  }

  const repro = join(runDir, "repro");
  let reproProven = false;
  try {
    accessSync(repro, constants.X_OK);
    // Only a positive integer exit code is a proof; "none" (timeout, spawn
    // failure, abort) and "0" are not.
    const base = readTrim(join(runDir, "repro-baseline-status.txt"));
    reproProven = /^[1-9][0-9]*$/.test(base);
  } catch {}
  if (spec.wantsRepro && reproProven && !cancelled) {
    log += `\nreproduction: ${repro} (it fails on the tree as the run found it)\n`;
    const remaining = Math.max(1, deadline - Date.now());
    const rr = await runProcess(repro, [], { cwd, timeoutMs: remaining, signal });
    log += rr.output;
    let rs: CheckStatus;
    if (rr.aborted) {
      cancelled = true;
      rs = 1;
      log += "\n<cancelled>\n";
    } else if (rr.status === 0) {
      log += "reproduction: passes (exit 0): the behaviour the Prompt describes is gone\n";
      rs = 0;
    } else {
      log += `reproduction: FAILS (exit ${rr.status}): the behaviour the Prompt describes is still there\n`;
      rs = 1;
    }
    parts.push(["repro", rs]);
    kind = kind === "judge" ? "repro" : `${kind}+repro`;
    if (rs !== 0) status = 1;
    else if (status === 3) status = 0;
  } else if (spec.wantsRepro) {
    log += `\nno reproduction: none was written that fails on the tree as the run found it; the Check is ${kind}\n`;
  }

  writeFileSync(join(runDir, "test-output.log"), log);
  writeFileSync(join(runDir, "test-status.txt"), status === 3 ? "none\n" : `${status}\n`);
  writeFileSync(join(runDir, "check-kind.txt"), `${kind}\n`);
  writeFileSync(join(runDir, "check-parts.txt"), parts.map(([k, v]) => `${k} ${v}`).join("\n") + (parts.length ? "\n" : ""));
  return { kind, status, log, parts, command: spec.command, cancelled };
}

// The Check on the tree as the run found it, in a clean copy of the base
// commit. With keepTree the clean copy is left at <runDir>/baseline-tree for
// the reproduction step; the caller removes it.
export async function runBaseline(opts: {
  cwd: string;
  runDir: string;
  taskMd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  keepTree?: boolean;
}): Promise<{ status: CheckStatus; cleanTree: string | null; cancelled: boolean } | null> {
  const { cwd, runDir } = opts;
  if (!isGitRepo(cwd)) return null;
  const base = readTrim(join(runDir, "base.txt"));
  if (!base) return null;
  const tree = cleanTree(cwd, runDir, base);
  if (!tree) return null;
  let keep = false;
  try {
    const spec = parseCheck(opts.taskMd, { hasSamples: hasSampleTests(cwd) });
    let status: CheckStatus = 3;
    let log = "";
    let cancelled = false;
    if (spec.kind === "command" && spec.command) {
      log = `check: ${spec.command}\n`;
      const r = await runShell(tree, spec.command, opts.timeoutMs, opts.signal);
      log += r.output + (r.aborted ? "\n<cancelled>\n" : describeResult(r, opts.timeoutMs));
      cancelled = r.aborted;
      status = r.status === 0 && !r.timedOut && !r.aborted ? 0 : 1;
    } else if (spec.kind === "samples") {
      log = "check: samples\n";
      const s = await runSamples(tree, Date.now() + opts.timeoutMs, opts.signal);
      log += s.log;
      cancelled = s.aborted;
      status = s.status;
    } else {
      log = "check: nothing to run, the judge decides\n";
    }
    writeFileSync(join(runDir, "baseline-check.log"), log);
    writeFileSync(join(runDir, "baseline-status.txt"), status === 3 ? "none\n" : `${status}\n`);
    keep = Boolean(opts.keepTree) && !cancelled;
    return { status, cleanTree: keep ? tree : null, cancelled };
  } finally {
    if (!keep) removeCleanTree(cwd, runDir);
  }
}

// Prove a reproduction: run <runDir>/repro from the root of the clean copy of
// the tree as the run found it. It must exit non-zero there; a reproduction
// that passes on the untouched tree reproduces nothing. Only the exit code is
// read: the language and tooling are the project's.
export async function proveReproduction(opts: {
  runDir: string;
  cleanTree: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ proven: boolean; status: number; output: string; error?: string }> {
  const repro = join(opts.runDir, "repro");
  if (!existsSync(repro)) return { proven: false, status: 0, output: "no repro file" };
  const r = await runProcess(repro, [], { cwd: opts.cleanTree, timeoutMs: opts.timeoutMs, signal: opts.signal });
  const output = `${r.output}${describeResult(r, opts.timeoutMs)}`;
  writeFileSync(join(opts.runDir, "repro-baseline.log"), output);
  // A valid proof is a genuine executed non-zero exit: not a timeout, not an
  // abort, not a missing interpreter or spawn failure, not a signal.
  const genuine = r.exitCode !== null;
  const proven = genuine && r.exitCode !== 0;
  const status = r.exitCode ?? 1;
  if (genuine) writeFileSync(join(opts.runDir, "repro-baseline-status.txt"), `${status}\n`);
  else writeFileSync(join(opts.runDir, "repro-baseline-status.txt"), "none\n");
  const reason = r.timedOut
    ? "timed out"
    : r.aborted
      ? "cancelled"
      : r.error
        ? `could not run: ${r.error}`
        : r.signal
          ? `killed by ${r.signal}`
          : undefined;
  return { proven, status, output, ...(reason ? { error: reason } : {}) };
}
