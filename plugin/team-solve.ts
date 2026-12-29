// SPDX-License-Identifier: MIT
// OpenCode V2 plugin entry: registers the /teamsolve toggle, the architect,
// the team role subagents, the team_* tools, the skill and the per-role temperatures. Every role runs
// in a fresh child session; the loop itself lives in src/team/loop.ts.

import { Plugin } from "@opencode/plugin";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { roleInstructions, type TeamEnv } from "../src/team/loop.js";
import { parseOptions, type TeamSolveOptions } from "../src/team/options.js";
import { ARCHITECT_AGENT_ID, ROLES, ROLE_IDS, agentSpecs, temperatures } from "../src/team/roles.js";
import { createHostRuntime, type HostSessionApi } from "../src/team/runtime.js";
import { teamTools, type ToolExecContext } from "../src/team/tools.js";

const PLUGIN_ID = "opencode-team-solve";

function resolveSkillPath(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const root of [resolve(here, "..", "skills"), resolve(here, "..", "..", "skills")]) {
    const p = resolve(root, "team-solve", "SKILL.md");
    if (existsSync(p)) return p;
  }
  return null;
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const cwd = ctx.location.directory;
    const options = parseOptions(ctx.options, cwd);
    const previousAgents = new Map<string, string>();

    // Agents: the architect (visible, primary-capable) and one hidden subagent
    // per role with its own permissions. `instructions` is added to the default
    // prompt rather than replacing it, so tool-using roles keep OpenCode's own
    // guidance. No model is set: subagents inherit the parent session's model.
    const instructions = new Map<string, string>();
    instructions.set(ARCHITECT_AGENT_ID, roleInstructions("architect"));
    for (const id of ROLE_IDS) instructions.set(ROLES[id].agentId, roleInstructions(id));
    const specs = agentSpecs({ runsDirRel: options.runsDir, cwd });
    await ctx.agent.transform((editor) => {
      for (const spec of specs) {
        const text = instructions.get(spec.id) ?? "";
        editor.update(spec.id, (agent) => {
          agent.mode = spec.mode;
          agent.hidden = spec.hidden;
          agent.color = spec.color;
          agent.description = spec.description;
          agent.instructions = text;
          agent.permissions = spec.permissions;
        });
      }
    });

    await ctx.command.transform((editor) => {
      editor.add({
        name: "teamsolve",
        description: "Toggle team-solve architect for this session",
        async execute({ sessionID }) {
          const session = await ctx.session.get({ sessionID });
          if (session.agent === ARCHITECT_AGENT_ID) {
            const previous = previousAgents.get(sessionID) ?? "build";
            previousAgents.delete(sessionID);
            await ctx.session.switchAgent({ sessionID, agent: previous });
            return;
          }
          previousAgents.set(sessionID, session.agent ?? "build");
          await ctx.session.switchAgent({ sessionID, agent: ARCHITECT_AGENT_ID });
        },
      });
    });

    // Tools: the env is built per call so the role sessions are children of
    // the calling session and the tool's abort signal reaches the runtime.
    const envFor = async (context: ToolExecContext): Promise<TeamEnv> => {
      let opts: TeamSolveOptions = options;
      if (!opts.model && context.sessionID) {
        try {
          const parent = (await ctx.session.get({ sessionID: context.sessionID })) as unknown as {
            model?: { providerID?: string; id?: string; variant?: string };
          };
          const m = parent?.model;
          if (m?.providerID && m.id) {
            opts = { ...opts, model: `${m.providerID}/${m.id}${m.variant ? `#${m.variant}` : ""}` };
          }
        } catch {}
      }
      return {
        cwd,
        runsDirRel: opts.runsDir,
        options: opts,
        runtime: createHostRuntime(ctx.session as unknown as HostSessionApi, {
          timeoutMs: opts.roleTimeoutMs,
          signal: context.signal,
        }),
        parentSessionID: context.sessionID,
        signal: context.signal,
        progress: context.progress,
      };
    };
    const tools = teamTools(envFor);
    await ctx.tool.transform((editor) => {
      for (const t of tools) editor.add(t as never);
    });

    // Skill: how another agent (e.g. build) or the architect can drive the tools.
    try {
      const skillPath = resolveSkillPath();
      if (skillPath) {
        const content = readFileSync(skillPath, "utf8");
        await ctx.skill.transform((editor) => {
          editor.add({
            id: "team-solve" as never,
            name: "team-solve" as never,
            description: "Run the team-solve team (architect + fresh-context roles) with the team_* tools",
            path: skillPath as never,
            content,
          });
        });
      }
    } catch {}

    // GVS5H temperatures: plan 0.3, ideate 0.4, worker/manager 0.2.
    const temps = temperatures(options.temperatures);
    if (Object.keys(temps).length > 0) {
      await ctx.session.hook("context", (event) => {
        const t = temps[String(event.agent)];
        if (t !== undefined) event.options.temperature = t;
      });
    }
  },
});
