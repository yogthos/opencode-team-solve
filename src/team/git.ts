// SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";

export interface GitResult {
  ok: boolean;
  status: number;
  stdout: string;
  stderr: string;
}

// Never throws: git's exit code is data here (git diff --no-index exits 1 when
// files differ). Callers read `.ok` or `.stdout`.
export function git(cwd: string, args: string[], opts?: { input?: string; maxBuffer?: number }): GitResult {
  const r = spawnSync("git", args, {
    cwd,
    input: opts?.input,
    encoding: "utf8",
    maxBuffer: opts?.maxBuffer ?? 64 * 1024 * 1024,
  });
  return {
    ok: r.status === 0,
    status: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}
