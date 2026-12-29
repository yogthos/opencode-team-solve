// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/team/git.js";
import type { HostMessage } from "../src/team/runtime.js";
import plugin from "../plugin/team-solve.js";

const RUNS = ".opencode/team-solve";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ts-plugin-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, "README.md"), "# demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

type Script = Record<string, (prompt: string, c: { runDir: string; cwd: string }) => string>;

function fakeCtx(cwd: string, script: Script) {
  const agents = new Map<string, Record<string, unknown>>();
  const tools = new Map<string, { name: string; execute: (input: unknown, ctx: unknown) => Promise<{ content: string; metadata?: Record<string, unknown> }> }>();
  const commands = new Map<string, { name: string; description?: string; execute: (input: { sessionID: string }) => Promise<void> }>();
  const skills = new Map<string, Record<string, unknown>>();
  const hooks: Record<string, Array<(e: Record<string, unknown>) => void>> = {};
  const created: Array<Record<string, unknown>> = [];
  const sessions = new Map<string, { agent: string; messages: HostMessage[] }>();
  const selectedAgents = new Map<string, string | undefined>();
  const agentSwitches: Array<{ sessionID: string; agent: string }> = [];
  let n = 0;

  const session = {
    async create(input: Record<string, unknown>) {
      created.push(input);
      const id = `ses_${++n}`;
      sessions.set(id, { agent: String(input.agent), messages: [] });
      return { id };
    },
    async prompt({ sessionID, text }: { sessionID: string; text: string }) {
      const s = sessions.get(sessionID)!;
      s.messages.push({ type: "user", text });
      const root = join(cwd, RUNS);
      const runDir = join(root, readdirSync(root).sort().pop()!);
      const reply = script[s.agent] ? script[s.agent](text, { runDir, cwd }) : "";
      s.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: reply }], cost: 0.01, tokens: { input: 5, output: 5 } });
      s.messages.push({ type: "idle", outcome: "succeeded" });
      return {};
    },
    async wait() {
      return undefined;
    },
    async context({ sessionID }: { sessionID: string }) {
      return [...sessions.get(sessionID)!.messages];
    },
    async interrupt() {
      return {};
    },
    async get({ sessionID }: { sessionID: string }) {
      const agent = selectedAgents.has(sessionID) ? selectedAgents.get(sessionID) : "build";
      return { id: sessionID, agent, model: { providerID: "anthropic", id: "claude-sonnet-5-5" } };
    },
    async switchAgent({ sessionID, agent }: { sessionID: string; agent: string }) {
      agentSwitches.push({ sessionID, agent });
      selectedAgents.set(sessionID, agent);
    },
  };

  const ctx = {
    options: {},
    location: { directory: cwd },
    agent: {
      async transform(cb: (editor: { update: (id: string, fn: (a: Record<string, unknown>) => void) => void }) => void) {
        cb({
          update(id, fn) {
            const a = agents.get(id) ?? { id };
            fn(a);
            agents.set(id, a);
          },
        });
      },
    },
    command: {
      async transform(cb: (editor: { add: (command: { name: string; description?: string; execute: (input: { sessionID: string }) => Promise<void> }) => void }) => void) {
        cb({
          add(command) {
            commands.set(command.name, command);
          },
        });
      },
    },
    tool: {
      async transform(cb: (editor: { add: (t: { name: string; execute: (input: unknown, ctx: unknown) => Promise<{ content: string; metadata?: Record<string, unknown> }> }) => void }) => void) {
        cb({
          add(t) {
            tools.set(t.name, t);
          },
        });
      },
    },
    skill: {
      async transform(cb: (editor: { add: (s: Record<string, unknown>) => void }) => void) {
        cb({
          add(s) {
            skills.set(String(s.id), s);
          },
        });
      },
    },
    session: {
      hook: async (name: string, cb: (e: Record<string, unknown>) => void) => {
        (hooks[name] ??= []).push(cb);
      },
      get: session.get,
      switchAgent: session.switchAgent,
      create: session.create,
      prompt: session.prompt,
      wait: session.wait,
      context: session.context,
      interrupt: session.interrupt,
    },
  };
  return { ctx, agents, commands, tools, skills, hooks, created, selectedAgents, agentSwitches };
}

function plannerScript(check: string) {
  return (_prompt: string, c: { runDir: string }) => {
    const prompt = readFileSync(join(c.runDir, "prompt.md"), "utf8").replace(/^## /gm, "### ");
    writeFileSync(
      join(c.runDir, "task.md"),
      `# Task\n\n## Prompt\n\n${prompt}\n\n## Deliverable\n\nchanges to this tree\n\n## Check\n\n${check}\n\n## Scope\n\n\`.\`\n\n## Done when\n\nsolution.txt exists.\n`
    );
    writeFileSync(join(c.runDir, "plan.md"), "# Plan\n\nWrite solution.txt.\n");
    writeFileSync(join(c.runDir, "notes.md"), "# Notes\n\n## Solver decision\n\n## Review\n\n## Repair\n");
    return "planned";
  };
}

describe("opencode-team-solve plugin", () => {
  it("registers the architect, the hidden role subagents, the tools, the skill and the temperatures", async () => {
    const cwd = repo();
    const { ctx, agents, commands, tools, skills, hooks } = fakeCtx(cwd, {});
    await plugin.setup(ctx as never);

    expect([...agents.keys()].sort()).toEqual([
      "architect",
      "team-ideator-architecture",
      "team-ideator-implementation",
      "team-judge",
      "team-planner",
      "team-repairer",
      "team-reproducer",
      "team-reviewer-architecture",
      "team-reviewer-implementation",
      "team-solver",
    ]);
    const arch = agents.get("architect")!;
    expect(arch.mode).toBe("all");
    expect(arch.hidden).toBe(false);
    expect(String(arch.instructions)).toContain("You are the architect");
    expect(arch.permissions).toEqual([
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*.env", effect: "ask" },
      { action: "read", resource: "*.env.*", effect: "ask" },
      { action: "read", resource: "*.env.example", effect: "allow" },
      { action: "edit", resource: "*", effect: "deny" },
      { action: "write", resource: "*", effect: "deny" },
      { action: "subagent", resource: "*", effect: "deny" },
    ]);
    expect(arch.model).toBeUndefined();

    const solver = agents.get("team-solver")!;
    expect(solver.mode).toBe("subagent");
    expect(solver.hidden).toBe(true);
    expect(String(solver.instructions)).toContain("You are the solver in a fresh context");
    expect((solver.permissions as Array<Record<string, unknown>>)[0]).toEqual({ action: "*", resource: "*", effect: "allow" });
    expect(solver.permissions).toContainEqual({ action: "subagent", resource: "*", effect: "deny" });

    const reviewer = agents.get("team-reviewer-architecture")!;
    expect(reviewer.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
    expect(String(reviewer.instructions)).toContain("verdict: PASS");
    expect(String(reviewer.instructions)).toContain("architecture and design reviewer");
    const implReviewer = agents.get("team-reviewer-implementation")!;
    expect(implReviewer.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
    expect(String(implReviewer.instructions)).toContain("implementation reviewer");
    expect(String(implReviewer.instructions)).toContain("verdict: PASS");
    const archIdeator = agents.get("team-ideator-architecture")!;
    expect(archIdeator.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
    expect(String(archIdeator.instructions)).toContain("architecture and design ideator");
    const implIdeator = agents.get("team-ideator-implementation")!;
    expect(implIdeator.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
    expect(String(implIdeator.instructions)).toContain("implementation-details ideator");

    const planner = agents.get("team-planner")!;
    expect(String(planner.instructions)).toContain("You are the planner");
    expect(planner.permissions).toContainEqual({ action: "edit", resource: ".opencode/team-solve/**", effect: "allow" });

    expect([...tools.keys()].sort()).toEqual(["team_cancel", "team_run", "team_solve", "team_status"]);
    expect(commands.get("teamsolve")?.description).toBe("Toggle team-solve architect for this session");
    expect(skills.has("team-solve")).toBe(true);
    expect(String(skills.get("team-solve")!.content)).toContain("team_solve");

    expect(hooks["context"]).toHaveLength(1);
    const event = { agent: "team-planner", options: {} as Record<string, unknown> };
    hooks["context"][0](event);
    expect(event.options.temperature).toBe(0.3);
    const archEvent = { agent: "architect", options: {} as Record<string, unknown> };
    hooks["context"][0](archEvent);
    expect(archEvent.options.temperature).toBeUndefined();
  });

  it("registers /teamsolve without activating the architect", async () => {
    const cwd = repo();
    const { ctx, commands, selectedAgents, agentSwitches } = fakeCtx(cwd, {});
    selectedAgents.set("one", "build");
    await plugin.setup(ctx as never);
    const toggle = commands.get("teamsolve")!;

    expect(toggle).toBeDefined();
    expect(agentSwitches).toEqual([]);
    await toggle.execute({ sessionID: "one" });
    expect(selectedAgents.get("one")).toBe("architect");
    await toggle.execute({ sessionID: "one" });
    expect(selectedAgents.get("one")).toBe("build");
  });

  it("keeps /teamsolve restore state independent per session", async () => {
    const cwd = repo();
    const { ctx, commands, selectedAgents } = fakeCtx(cwd, {});
    selectedAgents.set("one", "build");
    selectedAgents.set("two", "plan");
    await plugin.setup(ctx as never);
    const toggle = commands.get("teamsolve")!;

    await toggle.execute({ sessionID: "one" });
    await toggle.execute({ sessionID: "two" });
    expect(selectedAgents.get("one")).toBe("architect");
    expect(selectedAgents.get("two")).toBe("architect");
    await toggle.execute({ sessionID: "one" });
    await toggle.execute({ sessionID: "two" });
    expect(selectedAgents.get("one")).toBe("build");
    expect(selectedAgents.get("two")).toBe("plan");
  });

  it("falls back to build when architect was selected manually", async () => {
    const cwd = repo();
    const { ctx, commands, selectedAgents } = fakeCtx(cwd, {});
    selectedAgents.set("one", "architect");
    await plugin.setup(ctx as never);

    await commands.get("teamsolve")!.execute({ sessionID: "one" });
    expect(selectedAgents.get("one")).toBe("build");
  });

  it("restores build when the original session has no agent", async () => {
    const cwd = repo();
    const { ctx, commands, selectedAgents } = fakeCtx(cwd, {});
    selectedAgents.set("one", undefined);
    await plugin.setup(ctx as never);
    const toggle = commands.get("teamsolve")!;

    await toggle.execute({ sessionID: "one" });
    expect(selectedAgents.get("one")).toBe("architect");
    await toggle.execute({ sessionID: "one" });
    expect(selectedAgents.get("one")).toBe("build");
  });

  it("team_solve runs end to end through the host session API with the architect's session as parent", async () => {
    const cwd = repo();
    const { ctx, tools, created } = fakeCtx(cwd, {
      "team-planner": plannerScript("`test -f solution.txt`"),
      "team-ideator-architecture": () => "Proposal A: create the file.",
      "team-ideator-implementation": () => "Proposal B: use touch.",
      "team-solver": (_p, c) => {
        writeFileSync(join(c.cwd, "solution.txt"), "ok");
        return "done";
      },
      "team-reviewer-architecture": () => "verdict: PASS\nall good",
      "team-reviewer-implementation": () => "verdict: PASS\nall good",
    });
    await plugin.setup(ctx as never);
    const solve = tools.get("team_solve")!;
    const res = await solve.execute({ task: "Create solution.txt" }, { sessionID: "arch-session" });

    expect(res.metadata).toMatchObject({ verdict: "PASS", status: "done", files: ["solution.txt"] });
    expect(res.content).toContain("team-solve PASS");
    const agentsUsed = created.map((c) => c.agent);
    expect(agentsUsed).toEqual([
      "team-planner",
      "team-ideator-architecture",
      "team-ideator-implementation",
      "team-solver",
      "team-reviewer-architecture",
      "team-reviewer-implementation",
    ]);
    expect(created.every((c) => c.parentID === "arch-session")).toBe(true);
    // children inherit the parent session's model explicitly
    expect(created.every((c) => JSON.stringify(c.model) === JSON.stringify({ providerID: "anthropic", id: "claude-sonnet-5-5" }))).toBe(true);

    const status = tools.get("team_status")!;
    const st = await status.execute({ run: res.metadata!.run }, { sessionID: "arch-session" });
    expect(st.content).toContain("Run ");
    expect(st.content).toContain("— PASS");
  });
});
