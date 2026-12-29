// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { createHostRuntime, summarizeTurn, type HostMessage, type HostSessionApi } from "../src/team/runtime.js";

type Script = (sessionID: string, text: string, push: (m: HostMessage) => void) => void;

function fakeHost(script: Script) {
  const messages = new Map<string, HostMessage[]>();
  const created: Array<Record<string, unknown>> = [];
  const prompted: Array<{ sessionID: string; text: string }> = [];
  const interrupted: string[] = [];
  let n = 0;
  const api: HostSessionApi = {
    async create(input) {
      created.push(input as Record<string, unknown>);
      const id = `ses_${++n}`;
      messages.set(id, []);
      return { id };
    },
    async prompt({ sessionID, text }) {
      prompted.push({ sessionID, text });
      const list = messages.get(sessionID)!;
      list.push({ type: "user", text });
      setTimeout(() => {
        script(sessionID, text, (m) => list.push(m));
      }, 5);
      return {};
    },
    async wait() {
      return undefined;
    },
    async context({ sessionID }) {
      return [...(messages.get(sessionID) ?? [])];
    },
    async interrupt({ sessionID }) {
      interrupted.push(sessionID);
      return {};
    },
  };
  return { api, created, prompted, interrupted, messages };
}

describe("createHostRuntime", () => {
  it("starts a child session with the agent, title, parent, metadata and model", async () => {
    const host = fakeHost(() => {});
    const rt = createHostRuntime(host.api, { timeoutMs: 1000 });
    const { sessionID } = await rt.start({
      agent: "team-solver",
      title: "team-solve r1: Solver r1",
      parentID: "parent-1",
      metadata: { teamSolve: { run: "r1", role: "solver" } },
      model: { providerID: "anthropic", id: "claude-sonnet-5-5", variant: "high" },
    });
    expect(sessionID).toBe("ses_1");
    expect(host.created[0]).toEqual({
      parentID: "parent-1",
      title: "team-solve r1: Solver r1",
      agent: "team-solver",
      metadata: { teamSolve: { run: "r1", role: "solver" } },
      model: { providerID: "anthropic", id: "claude-sonnet-5-5", variant: "high" },
    });
  });

  it("sends a prompt, waits for the turn, and reads the assistant text", async () => {
    const host = fakeHost((_sid, _text, push) => {
      push({
        type: "assistant",
        finish: "stop",
        cost: 0.02,
        tokens: { input: 100, output: 20 },
        content: [
          { type: "reasoning", text: "thinking..." },
          { type: "text", text: "verdict: PASS" },
          { type: "text", text: "all lines hold" },
        ],
      });
      push({ type: "idle", outcome: "succeeded" });
    });
    const rt = createHostRuntime(host.api, { timeoutMs: 2000, pollMs: 5 });
    const { sessionID } = await rt.start({ agent: "team-reviewer-architecture", title: "t" });
    const r = await rt.send(sessionID, "review this");
    expect(host.prompted).toEqual([{ sessionID, text: "review this" }]);
    expect(r.text).toBe("verdict: PASS\nall lines hold");
    expect(r.outcome).toBe("succeeded");
    expect(r.finish).toBe("stop");
    expect(r.cost).toBe(0.02);
    expect(r.tokens).toEqual({ input: 100, output: 20 });
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("keeps waiting through a tool-call step and returns the final text", async () => {
    const host = fakeHost((_sid, _text, push) => {
      push({
        type: "assistant",
        finish: "tool-calls",
        content: [{ type: "tool", text: "" }],
      });
      setTimeout(() => {
        push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] });
        push({ type: "idle", outcome: "succeeded" });
      }, 10);
    });
    const rt = createHostRuntime(host.api, { timeoutMs: 2000, pollMs: 5 });
    const { sessionID } = await rt.start({ agent: "team-solver", title: "t" });
    const r = await rt.send(sessionID, "solve");
    expect(r.text).toBe("done");
    expect(r.outcome).toBe("succeeded");
  });

  it("reports a failed turn with its error", async () => {
    const host = fakeHost((_sid, _text, push) => {
      push({ type: "assistant", finish: "error", error: { message: "provider down" }, content: [] });
      push({ type: "idle", outcome: "failed", error: { message: "provider down" } });
    });
    const rt = createHostRuntime(host.api, { timeoutMs: 2000, pollMs: 5 });
    const { sessionID } = await rt.start({ agent: "team-judge", title: "t" });
    const r = await rt.send(sessionID, "judge");
    expect(r.outcome).toBe("failed");
    expect(r.error).toContain("provider down");
    expect(r.text).toBe("");
  });

  it("interrupts the session and returns interrupted when the signal aborts", async () => {
    const controller = new AbortController();
    const host = fakeHost(() => {
      // never replies
    });
    const rt = createHostRuntime(host.api, { timeoutMs: 5000, pollMs: 5, signal: controller.signal });
    const { sessionID } = await rt.start({ agent: "team-solver", title: "t" });
    setTimeout(() => controller.abort(), 20);
    const r = await rt.send(sessionID, "solve");
    expect(r.outcome).toBe("interrupted");
    expect(r.error).toBe("cancelled");
    expect(host.interrupted).toContain(sessionID);
  });

  it("times out, interrupts the session and returns failed", async () => {
    const host = fakeHost(() => {});
    const rt = createHostRuntime(host.api, { timeoutMs: 60, pollMs: 5 });
    const { sessionID } = await rt.start({ agent: "team-solver", title: "t" });
    const r = await rt.send(sessionID, "solve");
    expect(r.outcome).toBe("failed");
    expect(r.error).toContain("timed out");
    expect(host.interrupted).toContain(sessionID);
  });

  it("interrupt() asks the host to stop the session", async () => {
    const host = fakeHost(() => {});
    const rt = createHostRuntime(host.api, { timeoutMs: 1000 });
    await rt.start({ agent: "team-solver", title: "t" });
    await rt.interrupt("ses_1");
    expect(host.interrupted).toEqual(["ses_1"]);
  });
});

describe("summarizeTurn", () => {
  it("infers success from a finish=stop assistant message when no idle message is stored", () => {
    const r = summarizeTurn("s", [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "ok" }] }], 12);
    expect(r.outcome).toBe("succeeded");
    expect(r.text).toBe("ok");
    expect(r.durationMs).toBe(12);
  });

  it("treats a length-cut reply as succeeded with finish length", () => {
    const r = summarizeTurn("s", [{ type: "assistant", finish: "length", content: [{ type: "text", text: "partial" }] }], 1);
    expect(r.outcome).toBe("succeeded");
    expect(r.finish).toBe("length");
  });

  it("returns unknown and empty text with no assistant messages", () => {
    const r = summarizeTurn("s", [{ type: "user", text: "hi" }], 1);
    expect(r.outcome).toBe("unknown");
    expect(r.text).toBe("");
    expect(r.cost).toBeUndefined();
    expect(r.tokens).toBeUndefined();
  });
});
