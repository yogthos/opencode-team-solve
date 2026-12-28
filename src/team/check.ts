// SPDX-License-Identifier: MIT
// The task's Check, as task.md names it: a command (exit 0 = the work is
// right), samples (tests/N.in against tests/N.out), or nothing to run (the
// judge decides). Status 0 passed, 1 failed, 3 nothing it says counts.
//
// Baseline rule: when the Check already fails on the tree as the run found it,
// it counts only the failing tests the change ADDS; a change that adds none
// passes. A check that fails the same way with nothing in scope changed means
// the change did nothing the Check can see.

import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseCheck } from "./task.js";
import { isInside, parseScopePaths, type ChangedFile } from "./scope.js";
import { cleanTree, isGitRepo, removeCleanTree } from "./snapshot.js";

export type CheckStatus = 0 | 1 | 3;
export type Part = [string, CheckStatus];

export interface CheckRun {
  kind: string;
  status: CheckStatus;
  log: string;
  parts: Part[];
  command?: string;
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

interface ShellResult {
  status: number;
  output: string;
  timedOut: boolean;
}

function shell(cwd: string, command: string, timeoutMs: number): ShellResult {
  const r = spawnSync("bash", ["-c", command], {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  let output = (r.stdout ?? "") + (r.stderr ?? "");
  let status = r.status ?? 1;
  const errCode = (r.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errCode === "ETIMEDOUT" || (r.signal === "SIGTERM" && r.status === null);
  if (timedOut) {
    output += `\n<check timed out after ${Math.round(timeoutMs / 1000)}s>\n`;
    status = 1;
  }
  return { status, output, timedOut };
}

function runDirect(cwd: string, exe: string, args: string[], timeoutMs: number): ShellResult {
  const r = spawnSync(exe, args, { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  const output = (r.stdout ?? "") + (r.stderr ?? "");
  const errCode = (r.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errCode === "ETIMEDOUT" || (r.signal === "SIGTERM" && r.status === null);
  return { status: timedOut ? 1 : (r.status ?? 1), output, timedOut };
}

function runSamples(cwd: string, timeoutMs: number): { status: 0 | 1; log: string } {
  const dir = join(cwd, "tests");
  let inputs: string[] = [];
  try {
    inputs = readdirSync(dir)
      .filter((f) => f.endsWith(".in"))
      .sort();
  } catch {}
  if (inputs.length === 0) return { status: 1, log: "FAIL: no sample inputs found\n" };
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
    const r = spawnSync("python3", ["solution.py"], {
      cwd,
      input: readFileSync(input),
      encoding: "utf8",
      timeout: Math.min(timeoutMs, 10_000),
      maxBuffer: 16 * 1024 * 1024,
    });
    const expected = readFileSync(expectedPath, "utf8");
    const got = r.stdout ?? "";
    if (r.status === 0 && got === expected) {
      log += `PASS tests/${name}\n`;
    } else if (r.status !== 0) {
      log += `FAIL tests/${name}: solution exited unsuccessfully\n`;
      failures++;
    } else {
      log += `FAIL tests/${name}: output differs\n--- expected\n${expected.slice(0, 2000)}\n--- got\n${got.slice(0, 2000)}\n`;
      failures++;
    }
  }
  log += `Samples: ${inputs.length}; failures: ${failures}\n`;
  return { status: failures === 0 ? 0 : 1, log };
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
}

export function runCheck(opts: RunCheckOpts): CheckRun {
  const { cwd, runDir } = opts;
  const spec = parseCheck(opts.taskMd, { hasSamples: hasSampleTests(cwd) });
  let kind: string = spec.kind;
  let status: CheckStatus = 3;
  let log = "";
  const parts: Part[] = [];

  if (spec.kind === "command" && spec.command) {
    log += `check: ${spec.command}\n`;
    const r = shell(cwd, spec.command, opts.timeoutMs);
    log += r.output;
    if (r.status === 0 && !r.timedOut) {
      status = 0;
    } else if (readTrim(join(runDir, "baseline-status.txt")) === "1") {
      const baselineLog = readTrim(join(runDir, "baseline-check.log"));
      const before = parseFailures(baselineLog);
      const after = parseFailures(log);
      const scopePaths = parseScopePaths(opts.scopeSection);
      const inScope =
        scopePaths.length === 0 ? 0 : opts.changed.filter((c) => isInside(c.path, scopePaths)).length;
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
      status = 1;
    }
    parts.push(["command", status]);
  } else if (spec.kind === "samples") {
    log += "check: samples\n";
    const s = runSamples(cwd, opts.timeoutMs);
    log += s.log;
    status = s.status;
    parts.push(["samples", status]);
  } else {
    log += "check: nothing to run, the judge decides\n";
  }

  const repro = join(runDir, "repro");
  let reproProven = false;
  try {
    accessSync(repro, constants.X_OK);
    const base = readTrim(join(runDir, "repro-baseline-status.txt"));
    reproProven = base !== "" && base !== "0";
  } catch {}
  if (spec.wantsRepro && reproProven) {
    log += `\nreproduction: ${repro} (it fails on the tree as the run found it)\n`;
    const rr = runDirect(cwd, repro, [], opts.timeoutMs);
    log += rr.output;
    let rs: CheckStatus;
    if (rr.status === 0) {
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
  return { kind, status, log, parts, command: spec.command };
}

// The Check on the tree as the run found it, in a clean copy of the base
// commit: when it already fails there, the work is not blamed for it.
export function runBaseline(opts: {
  cwd: string;
  runDir: string;
  taskMd: string;
  timeoutMs: number;
}): { status: CheckStatus } | null {
  const { cwd, runDir } = opts;
  if (!isGitRepo(cwd)) return null;
  const base = readTrim(join(runDir, "base.txt"));
  if (!base) return null;
  const tree = cleanTree(cwd, runDir, base);
  if (!tree) return null;
  try {
    const spec = parseCheck(opts.taskMd, { hasSamples: hasSampleTests(cwd) });
    let status: CheckStatus = 3;
    let log = "";
    if (spec.kind === "command" && spec.command) {
      log = `check: ${spec.command}\n`;
      const r = shell(tree, spec.command, opts.timeoutMs);
      log += r.output;
      status = r.status === 0 && !r.timedOut ? 0 : 1;
    } else if (spec.kind === "samples") {
      log = "check: samples\n";
      const s = runSamples(tree, opts.timeoutMs);
      log += s.log;
      status = s.status;
    } else {
      log = "check: nothing to run, the judge decides\n";
    }
    writeFileSync(join(runDir, "baseline-check.log"), log);
    writeFileSync(join(runDir, "baseline-status.txt"), status === 3 ? "none\n" : `${status}\n`);
    return { status };
  } finally {
    removeCleanTree(cwd, runDir);
  }
}
