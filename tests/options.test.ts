// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_OPTIONS, parseModelRef, parseOptions } from "../src/team/options.js";
import { agentSpecs, architectPermissions, ROLES, ROLE_IDS, rolePermissions, temperatures } from "../src/team/roles.js";

describe("parseOptions", () => {
  it("returns defaults for nothing or junk", () => {
    expect(parseOptions(undefined)).toEqual(DEFAULT_OPTIONS);
    expect(parseOptions({ rounds: "lots", runsDir: 42, directFirst: "yes" })).toEqual(DEFAULT_OPTIONS);
  });

  it("reads the documented options", () => {
    const o = parseOptions({ runsDir: "./.team/", rounds: 4, checkTimeoutMs: 60_000, directFirst: true, temperatures: false, model: " anthropic/claude-sonnet-5-5#high " });
    expect(o.runsDir).toBe(".team");
    expect(o.rounds).toBe(4);
    expect(o.checkTimeoutMs).toBe(60_000);
    expect(o.directFirst).toBe(true);
    expect(o.temperatures).toBe(false);
    expect(o.model).toBe("anthropic/claude-sonnet-5-5#high");
  });

  it("requires a dedicated runs root inside the project when cwd is known", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ts-opt-"));
    try {
      mkdirSync(join(cwd, "src"));
      writeFileSync(join(cwd, "src", "app.ts"), "x\n");
      expect(parseOptions({ runsDir: "." }, cwd).runsDir).toBe(DEFAULT_OPTIONS.runsDir);
      expect(parseOptions({ runsDir: "src" }, cwd).runsDir).toBe(DEFAULT_OPTIONS.runsDir);
      expect(parseOptions({ runsDir: "fresh-runs" }, cwd).runsDir).toBe("fresh-runs");
      // an existing runs root with a run folder in it is accepted
      mkdirSync(join(cwd, ".runs", "r1"), { recursive: true });
      writeFileSync(join(cwd, ".runs", "r1", "state.json"), "{}");
      expect(parseOptions({ runsDir: ".runs" }, cwd).runsDir).toBe(".runs");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("clamps rounds and refuses a runs dir outside the project", () => {
    expect(parseOptions({ rounds: 99 }).rounds).toBe(10);
    expect(parseOptions({ rounds: -1 }).rounds).toBe(0);
    expect(parseOptions({ runsDir: "../outside" }).runsDir).toBe(DEFAULT_OPTIONS.runsDir);
    expect(parseOptions({ runsDir: "/tmp/runs" }).runsDir).toBe(DEFAULT_OPTIONS.runsDir);
    expect(parseOptions({ runsDir: ".git/hooks" }).runsDir).toBe(DEFAULT_OPTIONS.runsDir);
  });
});

describe("parseModelRef", () => {
  it("splits provider/model and an optional #variant", () => {
    expect(parseModelRef("anthropic/claude-sonnet-5-5")).toEqual({ providerID: "anthropic", id: "claude-sonnet-5-5" });
    expect(parseModelRef("openrouter/qwen/qwen3-27b#high")).toEqual({ providerID: "openrouter", id: "qwen/qwen3-27b", variant: "high" });
    expect(parseModelRef("nonsense")).toBeNull();
    expect(parseModelRef("/x")).toBeNull();
    expect(parseModelRef("x/")).toBeNull();
  });
});

describe("roles", () => {
  it("registers the architect plus one hidden subagent per role", () => {
    const specs = agentSpecs({ runsDirRel: ".opencode/team-solve", cwd: "/proj" });
    const ids = specs.map((s) => s.id);
    expect(ids[0]).toBe("architect");
    expect(ids).toEqual(["architect", ...ROLE_IDS.map((r) => ROLES[r].agentId)]);
    const arch = specs[0];
    expect(arch.mode).toBe("all");
    expect(arch.hidden).toBe(false);
    for (const s of specs.slice(1)) {
      expect(s.mode).toBe("subagent");
      expect(s.hidden).toBe(true);
    }
    const repro = specs.find((s) => s.id === "team-reproducer")!;
    expect(repro.description).toContain("shell");
    expect(repro.description).not.toContain("full tools");
  });

  it("denies every tool to the tool-less roles", () => {
    for (const id of ["ideator-a", "ideator-b", "reviewer", "judge"] as const) {
      expect(ROLES[id].tools).toBe("none");
      expect(rolePermissions(id, ".runs", "/proj")).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
    }
  });

  it("gives the planner read tools and write/edit only inside the run folder", () => {
    const perms = rolePermissions("planner", ".runs", "/proj");
    expect(perms[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    expect(perms).toContainEqual({ action: "read", resource: "*", effect: "allow" });
    expect(perms).toContainEqual({ action: "edit", resource: ".runs/**", effect: "allow" });
    expect(perms).toContainEqual({ action: "edit", resource: "/proj/.runs/**", effect: "allow" });
    expect(perms.some((p) => p.action === "shell" && p.effect === "allow")).toBe(false);
  });

  it("lets the solver and repairer use tools but not spawn agents or runs", () => {
    for (const id of ["solver", "repairer"] as const) {
      const perms = rolePermissions(id, ".runs", "/proj");
      expect(perms).toContainEqual({ action: "subagent", resource: "*", effect: "deny" });
      expect(perms).toContainEqual({ action: "team_*", resource: "*", effect: "deny" });
    }
  });

  it("denies edit and subagent to the architect", () => {
    expect(architectPermissions()).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
      { action: "subagent", resource: "*", effect: "deny" },
    ]);
  });

  it("sets GVS5H temperatures per role, and none when disabled", () => {
    const t = temperatures(true);
    expect(t["team-planner"]).toBe(0.3);
    expect(t["team-ideator-a"]).toBe(0.4);
    expect(t["team-ideator-b"]).toBe(0.4);
    expect(t["team-solver"]).toBe(0.2);
    expect(t["team-reviewer"]).toBe(0.2);
    expect(t["architect"]).toBeUndefined();
    expect(temperatures(false)).toEqual({});
  });
});
