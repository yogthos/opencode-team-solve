# Opt-in `/teamsolve` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a native per-session `/teamsolve` command that switches to `architect` and toggles back to the previously selected agent.

**Architecture:** Register the command in the existing plugin setup and keep previous agents in a `Map<string, string>` scoped to that setup. Use `ctx.session.get` to determine the current state and `ctx.session.switchAgent` to change it; setup itself performs no switching.

**Tech Stack:** TypeScript, OpenCode Promise Plugin API 2.6.7, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-29-teamsolve-opt-in-design.md`

## Global Constraints

- Use `ctx.command.transform` and `ctx.session.switchAgent`; add no dependencies.
- Preserve the existing team loop, tools, role agents, permissions, and explicit tool-call behavior.
- Use `build` when the current agent is absent or when no restore target exists.
- Update user-facing activation instructions in both the README and bundled skill.
- Do not commit unless the user explicitly asks.

## Review Focus

- Loading the plugin must not change the active agent; pinned by the registration test.
- Sessions must not overwrite one another's restore targets; pinned by the independent-session test.
- Manual entry into `architect` has no saved restore target and must fall back to `build`; pinned by the fallback test.
- A session with no agent ID must opt in and later restore to `build`; pinned by the absent-agent test.
- The existing host-session team run must continue working after command registration; pinned by the existing end-to-end test.

---

### Task 1: Native session toggle

**Files:**
- Modify: `plugin/team-solve.ts`
- Modify: `tests/plugin.test.ts`
- Modify: `README.md`
- Modify: `skills/team-solve/SKILL.md`

**Interfaces:**
- Consumes: `ctx.command.transform`, `ctx.session.get({ sessionID })`, and `ctx.session.switchAgent({ sessionID, agent })` from the existing plugin context.
- Produces: a command definition named `teamsolve` with description `Toggle team-solve architect for this session` and an async `execute(input)` callback.

- [ ] **Step 1: Extend the fake OpenCode context and write failing command tests**

In `tests/plugin.test.ts`, add a command map, per-session selected-agent map, and agent-switch call log to `fakeCtx`. Implement `ctx.command.transform` using the same editor pattern as tools. Implement `session.switchAgent` so it records calls and updates the selected agent; make `session.get` return the selected agent, defaulting to `build`, alongside the existing model.

Add tests that invoke the registered callback with a session ID and a cast invocation object:

1. `registers /teamsolve without activating the architect`: after setup, expect the command to exist and the switch log to be empty; invoke it for a `build` session and expect `architect`, then invoke again and expect `build`.
2. `keeps /teamsolve restore state independent per session`: set two sessions to `build` and `plan`; opt both in, then opt both out and expect their respective agents.
3. `falls back to build when architect was selected manually`: start a session as `architect`, invoke once, and expect `build`.
4. `restores build when the original session has no agent`: start with an absent agent ID, opt in, opt out, and expect the recorded restore target to be `build`.

Extend the existing registration test to expect the native command alongside the current agents, tools, skill, and temperature hook.

- [ ] **Step 2: Run the plugin tests to verify the new tests fail**

Run: `npx vitest run tests/plugin.test.ts`

Expected: the new tests fail because no `teamsolve` command is registered; existing tests still run.

- [ ] **Step 3: Implement the command in `plugin/team-solve.ts`**

Create one `previousAgents = new Map<string, string>()` in `setup` and register the command through `ctx.command.transform`.

In `execute`, read the session. When `session.agent === ARCHITECT_AGENT_ID`, switch to `previousAgents.get(sessionID) ?? "build"`, delete that entry, and return. Otherwise, save `session.agent ?? "build"` and switch to `ARCHITECT_AGENT_ID`. Registering the command must not call `switchAgent`.

- [ ] **Step 4: Run the plugin tests to verify they pass**

Run: `npx vitest run tests/plugin.test.ts`

Expected: all plugin tests pass, including the existing end-to-end host-session run.

- [ ] **Step 5: Update activation documentation**

In `README.md`, remove `default_agent: "architect"` from the install example and replace the instruction to pick the architect with `/teamsolve`. Explain that the command opts the current session in and a second invocation restores the previous agent, with `build` as the fallback. Retain manual architect selection as an alternative explicit opt-in.

In `skills/team-solve/SKILL.md`, describe `/teamsolve` as the normal entry point and its toggle behavior. Update the plugin entry's opening registration comment to include the command.

- [ ] **Step 6: Run the complete project verification**

Run:

```bash
npm test
npm run typecheck
npm run build
bash scripts/check-spdx.sh && bash scripts/check-console.sh && bash scripts/check-todo-publish.sh
```

Expected: every command exits 0. Inspect `git status --short` and remove only generated files created by these checks that are not part of the deliverable.
