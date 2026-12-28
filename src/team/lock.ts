// SPDX-License-Identifier: MIT
// One run mutates the working tree at a time. The lock is a directory created
// atomically under the runs root holding the owner (run id, pid); a heartbeat
// file keeps it fresh while held. A lock whose owner process is gone or whose
// heartbeat is stale is stolen. Waiters poll (and can be cancelled).

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export interface LockOwner {
  run: string;
  pid: number;
  at: number;
}

export interface WorktreeLock {
  owner: string;
  waitedMs: number;
  release(): void;
}

export class LockCancelledError extends Error {
  constructor() {
    super("cancelled while waiting for the working tree lock");
    this.name = "LockCancelledError";
  }
}

export class LockTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockTimeoutError";
  }
}

export interface LockOpts {
  signal?: AbortSignal;
  onWait?: (holder: LockOwner | null) => void | Promise<void>;
  pollMs?: number;
  heartbeatMs?: number;
  staleMs?: number;
  /** 0 or unset waits indefinitely. */
  timeoutMs?: number;
  pid?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readOwner(lockDir: string): LockOwner | null {
  try {
    const raw = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as Partial<LockOwner>;
    if (typeof raw.run === "string" && typeof raw.pid === "number" && typeof raw.at === "number") {
      return { run: raw.run, pid: raw.pid, at: raw.at };
    }
  } catch {}
  return null;
}

function heartbeatAge(lockDir: string): number {
  try {
    return Date.now() - statSync(join(lockDir, "heartbeat")).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// A lock is stale only when its owner is known dead. An alive owner is never
// displaced, even if its heartbeat expired: two live owners of one working
// tree is worse than a stuck lock (which the owner itself releases, and a
// user can remove). Only a lock whose owner cannot be read falls back to the
// heartbeat age.
function isStale(lockDir: string, staleMs: number): boolean {
  const owner = readOwner(lockDir);
  if (owner) {
    if (owner.pid === process.pid) return false;
    return !pidAlive(owner.pid);
  }
  return heartbeatAge(lockDir) > staleMs;
}

// Rename the stale lock out of the way; only delete the grave when it is the
// same lock instance we judged stale (its owner.json is unchanged).
function trySteal(lockDir: string, staleMs: number): boolean {
  const before = readOwner(lockDir);
  const grave = `${lockDir}.stale-${process.pid}-${randomBytes(3).toString("hex")}`;
  try {
    renameSync(lockDir, grave);
  } catch {
    return false;
  }
  const after = readOwner(grave);
  const same = (before === null && after === null) || (before !== null && after !== null && before.at === after.at && before.pid === after.pid);
  if (!same || !isStale(grave, staleMs)) {
    // Someone else acquired a fresh lock between our check and the rename: put it back.
    try {
      renameSync(grave, lockDir);
    } catch {
      rmSync(grave, { recursive: true, force: true });
    }
    return false;
  }
  rmSync(grave, { recursive: true, force: true });
  return true;
}

export function lockHolder(runsRoot: string, staleMs = 60_000): LockOwner | null {
  const lockDir = join(runsRoot, ".lock");
  if (!existsSync(lockDir)) return null;
  if (isStale(lockDir, staleMs)) return null;
  return readOwner(lockDir);
}

export async function acquireWorktreeLock(runsRoot: string, runId: string, opts: LockOpts = {}): Promise<WorktreeLock> {
  const lockDir = join(runsRoot, ".lock");
  const pollMs = opts.pollMs ?? 150;
  const heartbeatMs = opts.heartbeatMs ?? 5_000;
  const staleMs = opts.staleMs ?? 60_000;
  const pid = opts.pid ?? process.pid;
  const start = Date.now();
  mkdirSync(runsRoot, { recursive: true });

  for (;;) {
    if (opts.signal?.aborted) throw new LockCancelledError();
    // Atomic acquisition: build the lock in a private directory, then rename it
    // into place. rename() onto a non-empty directory fails, so only one wins.
    const candidate = join(runsRoot, `.lock-candidate-${pid}-${randomBytes(4).toString("hex")}`);
    try {
      mkdirSync(candidate);
      writeFileSync(join(candidate, "owner.json"), JSON.stringify({ run: runId, pid, at: Date.now() } satisfies LockOwner));
      writeFileSync(join(candidate, "heartbeat"), String(Date.now()));
      try {
        renameSync(candidate, lockDir);
      } catch (e) {
        rmSync(candidate, { recursive: true, force: true });
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EISDIR" && code !== "EPERM") throw e;
        // busy: fall through to the wait path
        if (isStale(lockDir, staleMs)) {
          trySteal(lockDir, staleMs);
          continue;
        }
        await opts.onWait?.(readOwner(lockDir));
        if (opts.timeoutMs && Date.now() - start > opts.timeoutMs) {
          const h = readOwner(lockDir);
          throw new LockTimeoutError(
            `another team-solve run holds the working tree: ${h ? `${h.run} (pid ${h.pid})` : "unknown holder"}`
          );
        }
        await sleep(pollMs);
        continue;
      }
      const timer = setInterval(() => {
        try {
          writeFileSync(join(lockDir, "heartbeat"), String(Date.now()));
        } catch {}
      }, heartbeatMs);
      if (typeof (timer as { unref?: () => void }).unref === "function") (timer as unknown as { unref: () => void }).unref();
      let released = false;
      return {
        owner: runId,
        waitedMs: Date.now() - start,
        release() {
          if (released) return;
          released = true;
          clearInterval(timer);
          const holder = readOwner(lockDir);
          if (!holder || (holder.run === runId && holder.pid === pid)) {
            rmSync(lockDir, { recursive: true, force: true });
          }
        },
      };
    } catch (e) {
      rmSync(candidate, { recursive: true, force: true });
      throw e;
    }
  }
}
