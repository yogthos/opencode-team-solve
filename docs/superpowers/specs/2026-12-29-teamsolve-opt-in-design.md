# Opt-in `/teamsolve` design

## Intent

Make team-solve an explicit, per-session workflow. Loading the plugin must leave the session's current agent unchanged; `/teamsolve` switches that session to `architect`, and invoking it again restores the agent used before opting in.

## Goals

- Register a native `/teamsolve` slash command with a description that identifies it as a toggle.
- Track the previous agent independently for each session in memory.
- Restore the remembered agent on the second invocation, defaulting to `build` when no remembered agent exists.
- Keep the existing architect, role agents, tools, skill, and team loop behavior intact after opt-in.
- Document `/teamsolve` as the normal entry point and stop recommending `default_agent: "architect"`.

## Non-goals

- Persisting restore state across OpenCode restarts.
- Starting a team run from command arguments.
- Changing the team loop, tool schemas, permissions, or run storage.
- Preventing explicit `team_*` tool calls outside the architect session.

## Constraints

- Use OpenCode's existing `ctx.command.transform` and `ctx.session.switchAgent` APIs from `@opencode/plugin` 2.6.7.
- Setup itself must never switch agents.
- Restore state belongs to one plugin setup instance and is keyed by session ID.
- Manual selection of `architect` remains a valid explicit opt-in. If `/teamsolve` is invoked while `architect` is active without restore state, it switches to `build`.

## Approaches

1. **Native command with in-memory history — selected.** It provides the requested two-way session toggle with a small map and no persisted state.
2. **Session metadata persistence.** It would survive restarts but adds metadata writes and stale-state handling for little benefit.
3. **One-way command.** It would be smaller but would require the regular agent selector to switch back, so it would not be a toggle.

## Implementation

In `plugin/team-solve.ts`, add a `Map<string, string>` for previous agents and register `teamsolve`. On invocation, read the session. If its agent is `architect`, restore and remove the remembered agent, or switch to `build` when none exists. Otherwise, remember the current agent (using `build` when absent) and switch to `architect`.

Extend the plugin test context with command registration and agent switching. Cover initial registration without activation, opt-in, opt-out restoration, independent session state, and the fallback. Keep the existing end-to-end plugin test. Update `README.md` and `skills/team-solve/SKILL.md` to describe the toggle.

## Verification

Run `npm test`, `npm run typecheck`, `npm run build`, and the repository's SPDX, console, and publish-check scripts. Confirm the command tests exercise real registered command callbacks and that setup alone performs no agent switch.
