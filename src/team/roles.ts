// SPDX-License-Identifier: MIT
// The team's roles. Each role is an OpenCode subagent: its own hidden agent
// with its own permissions, run in a fresh child session per turn. Tool-less
// roles have every tool denied so they can only read what the harness puts in
// their prompt and answer — an agent ideator with tools did the task itself
// instead of proposing.

export type RoleId =
  | "planner"
  | "ideator-architecture"
  | "ideator-implementation"
  | "solver"
  | "reviewer-architecture"
  | "reviewer-implementation"
  | "repairer"
  | "judge"
  | "reproducer";

export const ARCHITECT_AGENT_ID = "architect";

export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

export interface AgentSpec {
  id: string;
  mode: "primary" | "subagent" | "all";
  hidden: boolean;
  color: string;
  description: string;
  permissions: PermissionRule[];
}

export interface RoleSpec {
  id: RoleId;
  agentId: string;
  title: string;
  color: string;
  /** GVS5H: generative roles run warmer than executive ones. */
  temperature: number;
  tools: "none" | "read-only" | "run-only" | "full";
}

export const ROLES: Record<RoleId, RoleSpec> = {
  planner: { id: "planner", agentId: "team-planner", title: "Planner", color: "#7aa2f7", temperature: 0.3, tools: "read-only" },
  "ideator-architecture": {
    id: "ideator-architecture",
    agentId: "team-ideator-architecture",
    title: "Architecture & Design Ideator",
    color: "#9ece6a",
    temperature: 0.4,
    tools: "none",
  },
  "ideator-implementation": {
    id: "ideator-implementation",
    agentId: "team-ideator-implementation",
    title: "Implementation Ideator",
    color: "#73daca",
    temperature: 0.4,
    tools: "none",
  },
  solver: { id: "solver", agentId: "team-solver", title: "Solver", color: "#e0af68", temperature: 0.2, tools: "full" },
  "reviewer-architecture": {
    id: "reviewer-architecture",
    agentId: "team-reviewer-architecture",
    title: "Architecture & Design Reviewer",
    color: "#bb9af7",
    temperature: 0.2,
    tools: "none",
  },
  "reviewer-implementation": {
    id: "reviewer-implementation",
    agentId: "team-reviewer-implementation",
    title: "Implementation Reviewer",
    color: "#7dcfff",
    temperature: 0.2,
    tools: "none",
  },
  repairer: { id: "repairer", agentId: "team-repairer", title: "Repairer", color: "#f7768e", temperature: 0.2, tools: "full" },
  judge: { id: "judge", agentId: "team-judge", title: "Judge", color: "#c0caf5", temperature: 0.2, tools: "none" },
  reproducer: { id: "reproducer", agentId: "team-reproducer", title: "Reproducer", color: "#ff9e64", temperature: 0.2, tools: "run-only" },
};

export const ROLE_IDS = Object.keys(ROLES) as RoleId[];

// OpenCode resolves permission rules last-match-wins, and an action no rule
// matches falls through to ask. A role that replaces the agent's default rules
// must therefore start with a broad allow, or every action it does not name
// (shell, webfetch, …) stops the run with a permission prompt.
const ALLOW_ALL: PermissionRule = { action: "*", resource: "*", effect: "allow" };
const ENV_READ_PERMISSIONS: PermissionRule[] = [
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
];

// Keep OpenCode's default guard on secret files after the broad allow.
function basePermissions(extra: PermissionRule[]): PermissionRule[] {
  return [ALLOW_ALL, ...ENV_READ_PERMISSIONS, ...extra];
}

export function rolePermissions(role: RoleId, runsDirRel: string, cwd: string): PermissionRule[] {
  const spec = ROLES[role];
  const runGlob = `${runsDirRel}/**`;
  const runAbs = `${cwd.replace(/\/+$/, "")}/${runsDirRel}/**`;
  if (spec.tools === "none") return [{ action: "*", resource: "*", effect: "deny" }];
  if (spec.tools === "read-only" || spec.tools === "run-only") {
    const perms: PermissionRule[] = [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "glob", resource: "*", effect: "allow" },
      { action: "grep", resource: "*", effect: "allow" },
      ...ENV_READ_PERMISSIONS,
      { action: "edit", resource: runGlob, effect: "allow" },
      { action: "edit", resource: runAbs, effect: "allow" },
      { action: "write", resource: runGlob, effect: "allow" },
      { action: "write", resource: runAbs, effect: "allow" },
    ];
    // The reproducer also needs a shell to run its reproduction (and chmod it);
    // it still cannot edit project files with the edit/write tools.
    if (spec.tools === "run-only") perms.push({ action: "shell", resource: "*", effect: "allow" });
    return perms;
  }
  // Full-tool roles change the tree; they may not launch agents or start runs.
  return basePermissions([
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "team_*", resource: "*", effect: "deny" },
  ]);
}

// The architect is the person's agent: it reads and runs the team (including
// routine shell commands), it does not edit the project itself (mechanism, not
// just policy: edit/write are denied).
export function architectPermissions(): PermissionRule[] {
  return basePermissions([
    { action: "edit", resource: "*", effect: "deny" },
    { action: "write", resource: "*", effect: "deny" },
    { action: "subagent", resource: "*", effect: "deny" },
  ]);
}

export function temperatures(enabled: boolean): Record<string, number> {
  if (!enabled) return {};
  const out: Record<string, number> = {};
  for (const id of ROLE_IDS) out[ROLES[id].agentId] = ROLES[id].temperature;
  return out;
}

export function agentSpecs(opts: { runsDirRel: string; cwd: string }): AgentSpec[] {
  const specs: AgentSpec[] = [
    {
      id: ARCHITECT_AGENT_ID,
      mode: "all",
      hidden: false,
      color: "#ff9e64",
      description:
        "Architect: talks with you and runs the team-solve roles (planner, architecture & design and implementation ideators, solver, architecture & design and implementation reviewers, repairer, judge) through team_solve",
      permissions: architectPermissions(),
    },
  ];
  for (const id of ROLE_IDS) {
    const r = ROLES[id];
    specs.push({
      id: r.agentId,
      mode: "subagent",
      hidden: true,
      color: r.color,
      description: `team-solve role: ${r.title} (${r.tools === "none" ? "no tools" : r.tools === "read-only" ? "read-only" : r.tools === "run-only" ? "read tools, run-folder writes, shell" : "full tools"})`,
      permissions: rolePermissions(id, opts.runsDirRel, opts.cwd),
    });
  }
  return specs;
}

// Role agent ids a run may use; team_* tools are denied to roles, so only the
// architect (or a person) starts a run.
export const ROLE_AGENT_IDS = ROLE_IDS.map((id) => ROLES[id].agentId);
