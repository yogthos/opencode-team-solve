// SPDX-License-Identifier: MIT
// How a role runs: a fresh child session with the role's agent, one prompt,
// wait for the turn to finish, read the reply. The host's session API is
// narrowed to what is used here so tests can script it.

import type { ModelRef } from "./options.js";

export interface RoleStartRequest {
  agent: string;
  title: string;
  parentID?: string;
  metadata?: Record<string, unknown>;
  model?: ModelRef;
}

export interface RoleTurnResult {
  sessionID: string;
  text: string;
  outcome: "succeeded" | "failed" | "interrupted" | "unknown";
  finish?: string;
  error?: string;
  cost?: number;
  tokens?: { input?: number; output?: number };
  durationMs: number;
}

export interface RoleRuntime {
  start(req: RoleStartRequest): Promise<{ sessionID: string }>;
  send(sessionID: string, text: string): Promise<RoleTurnResult>;
  interrupt(sessionID: string): Promise<void>;
}

// Narrow view of the OpenCode V2 context types the runtime touches.
export interface HostMessage {
  type: string;
  text?: string;
  content?: ReadonlyArray<{ type: string; text?: string }>;
  finish?: string;
  outcome?: string;
  error?: unknown;
  cost?: number;
  tokens?: { input?: number; output?: number };
}

export interface HostSessionApi {
  create(input: {
    parentID?: string;
    title?: string;
    agent?: string;
    model?: ModelRef;
    metadata?: Record<string, unknown>;
  }): Promise<{ id: string }>;
  prompt(input: { sessionID: string; text: string }): Promise<unknown>;
  wait(input: { sessionID: string }): Promise<unknown>;
  context(input: { sessionID: string }): Promise<ReadonlyArray<HostMessage>>;
  interrupt(input: { sessionID: string }): Promise<unknown>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function textOf(msg: HostMessage): string {
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n")
    .trim();
}

export function summarizeTurn(sessionID: string, after: ReadonlyArray<HostMessage>, durationMs: number): RoleTurnResult {
  const assistants = after.filter((m) => m.type === "assistant");
  const idles = after.filter((m) => m.type === "idle");
  const idle = idles[idles.length - 1];
  const last = assistants[assistants.length - 1];
  const text = assistants
    .map(textOf)
    .filter(Boolean)
    .join("\n\n")
    .trim();
  let outcome: RoleTurnResult["outcome"] = "unknown";
  if (idle?.outcome === "succeeded" || idle?.outcome === "failed" || idle?.outcome === "interrupted") outcome = idle.outcome;
  else if (last?.finish === "error" || last?.error) outcome = "failed";
  else if (last?.finish === "stop" || last?.finish === "length") outcome = "succeeded";
  let cost = 0;
  const tokens = { input: 0, output: 0 };
  for (const a of assistants) {
    if (typeof a.cost === "number") cost += a.cost;
    if (a.tokens) {
      tokens.input += a.tokens.input ?? 0;
      tokens.output += a.tokens.output ?? 0;
    }
  }
  const errRaw = idle?.error ?? last?.error;
  return {
    sessionID,
    text,
    outcome,
    finish: last?.finish,
    error: errRaw === undefined ? undefined : typeof errRaw === "string" ? errRaw : JSON.stringify(errRaw).slice(0, 500),
    cost: cost > 0 ? cost : undefined,
    tokens: tokens.input || tokens.output ? tokens : undefined,
    durationMs,
  };
}

export interface HostRuntimeOpts {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Poll floor between waits, for wait implementations that return early. */
  pollMs?: number;
}

export function createHostRuntime(session: HostSessionApi, opts: HostRuntimeOpts): RoleRuntime {
  const pollMs = opts.pollMs ?? 100;
  const active = new Set<string>();

  async function interrupt(sessionID: string): Promise<void> {
    try {
      await session.interrupt({ sessionID });
    } catch {}
  }

  async function send(sessionID: string, text: string): Promise<RoleTurnResult> {
    const started = Date.now();
    const deadline = started + opts.timeoutMs;
    let before = 0;
    try {
      before = (await session.context({ sessionID })).length;
    } catch {}
    await session.prompt({ sessionID, text });
    active.add(sessionID);
    try {
      for (;;) {
        if (opts.signal?.aborted) {
          await interrupt(sessionID);
          return { sessionID, text: "", outcome: "interrupted", error: "cancelled", durationMs: Date.now() - started };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          await interrupt(sessionID);
          return { sessionID, text: "", outcome: "failed", error: "timed out waiting for the role", durationMs: Date.now() - started };
        }
        const waitP = Promise.resolve(session.wait({ sessionID })).catch(() => {});
        const abortP = new Promise<void>((resolve) => {
          if (!opts.signal) return;
          if (opts.signal.aborted) return resolve();
          const onAbort = () => resolve();
          opts.signal.addEventListener("abort", onAbort, { once: true });
          setTimeout(() => opts.signal?.removeEventListener("abort", onAbort), Math.min(remaining, 2000));
        });
        const timerP = new Promise<void>((resolve) => setTimeout(resolve, Math.min(remaining, 2000)));
        await Promise.race([waitP, abortP, timerP]);

        let msgs: ReadonlyArray<HostMessage> = [];
        try {
          msgs = await session.context({ sessionID });
        } catch {
          continue;
        }
        const after = msgs.slice(before);
        const hasUser = after.some((m) => m.type === "user");
        const idle = after.some((m) => m.type === "idle");
        const last = [...after].reverse().find((m) => m.type === "assistant");
        const settled = hasUser && (idle || (last?.finish !== undefined && last.finish !== "tool-calls"));
        if (settled) return summarizeTurn(sessionID, after, Date.now() - started);
        await sleep(pollMs);
      }
    } finally {
      active.delete(sessionID);
    }
  }

  return {
    async start(req) {
      const created = await session.create({
        parentID: req.parentID,
        title: req.title,
        agent: req.agent,
        metadata: req.metadata,
        ...(req.model ? { model: req.model } : {}),
      });
      return { sessionID: created.id };
    },
    send,
    interrupt,
  };
}
