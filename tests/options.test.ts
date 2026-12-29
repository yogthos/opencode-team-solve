// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_OPTIONS, parseModelRef, parseOptions } from "../src/team/options.js";
import { agentSpecs, architectPermissions, ROLES, ROLE_IDS, rolePermissions, temperatures, type PermissionRule } from "../src/team/roles.js";

function resolvePermission(perms: PermissionRule[], action: string, resource: string): "allow" | "deny" | "ask" {
  const matches = (pattern: string, value: string) => {
    const regex = pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    return new RegExp(`^${regex}$`).test(value);
  };
  let effect: "allow" | "deny" | "ask" = "ask";
  for (const rule of perms) {
    if (matches(rule.action, action) && matches(rule.resource, resource)) effect = rule.effect;
  }
  return effect;
}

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
    for (const id of ["ideator-architecture", "ideator-implementation", "reviewer-architecture", "reviewer-implementation", "judge"] as const) {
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

  it("lets the solver and repairer use tools without prompting, but not spawn agents or runs", () => {
    for (const id of ["solver", "repairer"] as const) {
      const perms = rolePermissions(id, ".runs", "/proj");
      expect(perms[0]).toEqual({ action: "*", resource: "*", effect: "allow" });
      expect(perms).toContainEqual({ action: "subagent", resource: "*", effect: "deny" });
      expect(perms).toContainEqual({ action: "team_*", resource: "*", effect: "deny" });
    }
  });

  it("allows the architect's routine tools without prompting but denies edit, write and subagent", () => {
    const perms = architectPermissions();
    expect(perms[0]).toEqual({ action: "*", resource: "*", effect: "allow" });
    expect(perms).toContainEqual({ action: "edit", resource: "*", effect: "deny" });
    expect(perms).toContainEqual({ action: "write", resource: "*", effect: "deny" });
    expect(perms).toContainEqual({ action: "subagent", resource: "*", effect: "deny" });
  });

  it("resolves routine actions to allow or deny, never to ask (OpenCode's unmatched default)", () => {
    const shell = "strings /opt/homebrew/Cellar/opencode-v2/2.6.7/bin/opencode | grep -E '^/session|abort' | head -40";
    const architect = architectPermissions();
    expect(resolvePermission(architect, "shell", shell)).toBe("allow");
    expect(resolvePermission(architect, "read", "README.md")).toBe("allow");
    expect(resolvePermission(architect, "edit", "src/app.ts")).toBe("deny");
    expect(resolvePermission(architect, "write", "src/app.ts")).toBe("deny");
    expect(resolvePermission(architect, "subagent", "*")).toBe("deny");

    for (const id of ["solver", "repairer"] as const) {
      const perms = rolePermissions(id, ".runs", "/proj");
      expect(resolvePermission(perms, "shell", shell)).toBe("allow");
      expect(resolvePermission(perms, "edit", "src/app.ts")).toBe("allow");
      expect(resolvePermission(perms, "write", "src/app.ts")).toBe("allow");
      expect(resolvePermission(perms, "subagent", "*")).toBe("deny");
      expect(resolvePermission(perms, "team_solve", "*")).toBe("deny");
    }

    const planner = rolePermissions("planner", ".runs", "/proj");
    expect(resolvePermission(planner, "read", "README.md")).toBe("allow");
    expect(resolvePermission(planner, "edit", ".runs/r1/task.md")).toBe("allow");
    expect(resolvePermission(planner, "edit", "src/app.ts")).toBe("deny");
    expect(resolvePermission(planner, "shell", shell)).toBe("deny");

    const reproducer = rolePermissions("reproducer", ".runs", "/proj");
    expect(resolvePermission(reproducer, "shell", "./repro")).toBe("allow");
    expect(resolvePermission(reproducer, "edit", "src/app.ts")).toBe("deny");

    for (const id of ["ideator-architecture", "ideator-implementation", "reviewer-architecture", "reviewer-implementation", "judge"] as const) {
      expect(resolvePermission(rolePermissions(id, ".runs", "/proj"), "shell", shell)).toBe("deny");
    }
  });

  it("keeps secret-file reads at ask while allowing env examples", () => {
    const roleRules = [architectPermissions(), ...(["planner", "solver", "repairer", "reproducer"] as const).map((id) => rolePermissions(id, ".runs", "/proj"))];
    for (const perms of roleRules) {
      expect(resolvePermission(perms, "read", ".env")).toBe("ask");
      expect(resolvePermission(perms, "read", "config/.env.local")).toBe("ask");
      expect(resolvePermission(perms, "read", ".env.example")).toBe("allow");
    }
  });

  it("sets GVS5H temperatures per role, and none when disabled", () => {
    const t = temperatures(true);
    expect(t["team-planner"]).toBe(0.3);
    expect(t["team-ideator-architecture"]).toBe(0.4);
    expect(t["team-ideator-implementation"]).toBe(0.4);
    expect(t["team-solver"]).toBe(0.2);
    expect(t["team-reviewer-architecture"]).toBe(0.2);
    expect(t["team-reviewer-implementation"]).toBe(0.2);
    expect(t["architect"]).toBeUndefined();
    expect(temperatures(false)).toEqual({});
  });
});
