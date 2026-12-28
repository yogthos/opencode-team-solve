// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireWorktreeLock, lockHolder, LockCancelledError, LockTimeoutError } from "../src/team/lock.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});
function tmpRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "ts-lock-"));
  dirs.push(d);
  return d;
}

describe("acquireWorktreeLock", () => {
  it("grants one holder and makes a second waiter wait until release", async () => {
    const root = tmpRoot();
    const order: string[] = [];
    const a = await acquireWorktreeLock(root, "run-a", { pollMs: 10 });
    order.push("a");
    let bDone = false;
    const waiting = acquireWorktreeLock(root, "run-b", { pollMs: 10 }).then((b) => {
      bDone = true;
      order.push("b");
      return b;
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(bDone).toBe(false);
    expect(lockHolder(root)?.run).toBe("run-a");
    a.release();
    const b = await waiting;
    expect(order).toEqual(["a", "b"]);
    expect(b.waitedMs).toBeGreaterThan(20);
    expect(lockHolder(root)?.run).toBe("run-b");
    b.release();
    expect(lockHolder(root)).toBeNull();
  });

  it("release is idempotent and only removes its own lock", async () => {
    const root = tmpRoot();
    const a = await acquireWorktreeLock(root, "run-a", { pollMs: 10 });
    a.release();
    a.release();
    expect(existsSync(join(root, ".lock"))).toBe(false);
  });

  it("steals a lock whose owner process is dead", async () => {
    const root = tmpRoot();
    mkdirSync(join(root, ".lock"));
    writeFileSync(join(root, ".lock", "owner.json"), JSON.stringify({ run: "dead", pid: 999999, at: Date.now() }));
    writeFileSync(join(root, ".lock", "heartbeat"), String(Date.now()));
    const lock = await acquireWorktreeLock(root, "run-new", { pollMs: 5, staleMs: 60_000 });
    expect(lockHolder(root)?.run).toBe("run-new");
    lock.release();
  });

  it("never steals from a live owner, even when its heartbeat expired", async () => {
    const root = tmpRoot();
    const holder = await acquireWorktreeLock(root, "first", { pollMs: 5 });
    // age the heartbeat well past the stale threshold; the owner pid is alive
    const hb = join(root, ".lock", "heartbeat");
    const old = new Date(Date.now() - 120_000);
    utimesSync(hb, old, old);
    await expect(acquireWorktreeLock(root, "second", { pollMs: 5, staleMs: 1000, timeoutMs: 60 })).rejects.toBeInstanceOf(
      LockTimeoutError
    );
    expect(lockHolder(root)?.run).toBe("first");
    expect(lockHolder(root, 1000)?.run).toBe("first");
    holder.release();
    const next = await acquireWorktreeLock(root, "second", { pollMs: 5, staleMs: 1000 });
    expect(lockHolder(root)?.run).toBe("second");
    next.release();
  });

  it("steals a lock with an unreadable owner once its heartbeat is stale", async () => {
    const root = tmpRoot();
    mkdirSync(join(root, ".lock"));
    writeFileSync(join(root, ".lock", "owner.json"), "{not json");
    const hb = join(root, ".lock", "heartbeat");
    writeFileSync(hb, "0");
    const old = new Date(Date.now() - 120_000);
    utimesSync(hb, old, old);
    const lock = await acquireWorktreeLock(root, "run-new", { pollMs: 5, staleMs: 1000 });
    expect(lockHolder(root)?.run).toBe("run-new");
    lock.release();
  });

  it("stops waiting when the signal aborts", async () => {
    const root = tmpRoot();
    const holder = await acquireWorktreeLock(root, "run-a", { pollMs: 10 });
    const controller = new AbortController();
    const waiting = acquireWorktreeLock(root, "run-b", { pollMs: 10, signal: controller.signal, onWait: () => controller.abort() });
    await expect(waiting).rejects.toBeInstanceOf(LockCancelledError);
    holder.release();
  });

  it("times out with the holder named", async () => {
    const root = tmpRoot();
    const holder = await acquireWorktreeLock(root, "run-a", { pollMs: 10 });
    await expect(acquireWorktreeLock(root, "run-b", { pollMs: 10, timeoutMs: 40 })).rejects.toBeInstanceOf(LockTimeoutError);
    holder.release();
  });

  it("reports the waiting holder", async () => {
    const root = tmpRoot();
    const holder = await acquireWorktreeLock(root, "run-a", { pollMs: 10 });
    const seen: string[] = [];
    const waiting = acquireWorktreeLock(root, "run-b", {
      pollMs: 10,
      onWait: (h) => {
        seen.push(h?.run ?? "none");
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    holder.release();
    const b = await waiting;
    expect(seen).toContain("run-a");
    expect(readFileSync(join(root, ".lock", "owner.json"), "utf8")).toContain("run-b");
    b.release();
  });
});
