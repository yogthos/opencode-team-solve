// SPDX-License-Identifier: MIT
// The tools the architect (or any agent) calls. team_solve runs the whole
// loop; team_run runs one step on an existing run; team_status reads; team_cancel
// stops active role sessions.

import { cancelRun, runStep, solveTask, statusReport, STEP_NAMES, type StepName, type TeamEnv } from "./loop.js";

export interface ToolExecContext {
  sessionID?: string;
  progress?: (update: { status?: string; message?: string }) => Promise<void>;
  signal?: AbortSignal;
}

export interface ToolResult {
  content: string;
  metadata?: Record<string, unknown>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  input: Record<string, unknown>;
  execute: (input: unknown, context: ToolExecContext) => Promise<ToolResult>;
}

export type EnvFactory = (context: ToolExecContext) => TeamEnv | Promise<TeamEnv>;

export const STEPS: StepName[] = STEP_NAMES;

export const TEAM_SOLVE_DESCRIPTION = `Run the team-solve loop on a task in this project and return the verdict.

The loop: a planner settles task.md (Deliverable, Check, Scope, Done when) and plan.md; two independent ideators (one on architecture and design, one on implementation details) propose approaches; a solver does the work; the Check (the project's own command, or samples, or judge) runs; two reviewers (architecture and design; implementation details) judge the diff and the Check output; a repairer fixes a failed round (up to rounds); a judge that saw none of the team's reasoning decides fit to the task; a final Check and keep-best give the verdict. Every role is a fresh subagent session; the ledger lives in the run folder and nothing in it is part of the change.

Pass the person's request as task, as close to their words as you can keep it, including any check they name. Pass check only when they named a check command the planner might miss; rounds only when they ask for more attempts (0 skips repair); directFirst true to try one solver turn before the team. Blocks until the verdict.`;

export const TEAM_RUN_DESCRIPTION = `Run one step of an existing team-solve run. step is one of: plan (planner fills task.md/plan.md/notes.md, then baseline), reproduce (fresh reproducer writes and proves the repro the Check asks for), ideate (context + architecture and implementation proposals), solve (solver turn + Check), review (architecture and implementation reviewer verdicts on the current change), repair (repairer turn + Check), finalize (one fresh definitive solver turn + Check), judge (judge verdict), verify (final Check + verdict), resume (continue a stalled/failed run from its recorded phase). feedback is recorded in the run's notes.md as ## Feedback and shown to the role.`;

export const TEAM_STATUS_DESCRIPTION = `Show a team-solve run's state (verdict, Check, review, judge, steps, costs) and its folder. Omit run to list the project's recent runs.`;

export const TEAM_CANCEL_DESCRIPTION = `Cancel a team-solve run, or every run in this project when run is omitted: an active run is aborted and its role sessions interrupted at once; a run held by another OpenCode process is asked to cancel through a cancel-request file in its run folder (its watcher aborts it); an inactive stalled run is marked cancelled.`;

function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" ? (input as Record<string, unknown>) : {};
}

function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !v.trim()) throw new Error(`${key} is required and must be a non-empty string`);
  return v;
}

export function teamTools(envFor: EnvFactory): ToolDefinition[] {
  const teamSolve: ToolDefinition = {
    name: "team_solve",
    description: TEAM_SOLVE_DESCRIPTION,
    input: {
      type: "object",
      properties: {
        task: { type: "string", description: "The person's request, in their own words" },
        check: { type: "string", description: "Optional Check command to use instead of what the planner settles, e.g. 'go test ./...'" },
        scope: { type: "array", items: { type: "string" }, description: "Optional Scope paths (files or directories) to use instead of what the planner settles" },
        rounds: { type: "integer", minimum: 0, maximum: 10, description: "Most repair rounds after the first solve (default from plugin options, 2)" },
        directFirst: { type: "boolean", description: "Try one solver turn on the raw task before ideation and the team loop" },
      },
      required: ["task"],
      additionalProperties: false,
    },
    async execute(input, context) {
      const args = asRecord(input);
      const task = requireString(args, "task");
      const check = typeof args.check === "string" && args.check.trim() ? args.check.trim() : undefined;
      const scope = Array.isArray(args.scope) ? args.scope.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : undefined;
      const rounds = typeof args.rounds === "number" ? args.rounds : undefined;
      const directFirst = typeof args.directFirst === "boolean" ? args.directFirst : undefined;
      const res = await solveTask(await envFor(context), { task, check, scope, rounds, directFirst });
      return {
        content: res.report,
        metadata: {
          run: res.run,
          runFolder: res.runRel,
          verdict: res.verdict,
          status: res.status,
          check: res.check,
          review: res.review ?? null,
          judge: res.judge ?? null,
          files: res.files,
          rounds: res.rounds,
          cancelled: res.cancelled,
        },
      };
    },
  };

  const teamRun: ToolDefinition = {
    name: "team_run",
    description: TEAM_RUN_DESCRIPTION,
    input: {
      type: "object",
      properties: {
        run: { type: "string", description: "The run id (see team_status)" },
        step: { type: "string", enum: STEPS, description: "The step to run" },
        feedback: { type: "string", description: "Optional note from the person, appended to notes.md and shown to the role" },
      },
      required: ["run", "step"],
      additionalProperties: false,
    },
    async execute(input, context) {
      const args = asRecord(input);
      const run = requireString(args, "run");
      const step = requireString(args, "step") as StepName;
      if (!STEPS.includes(step)) throw new Error(`step must be one of: ${STEPS.join(", ")}`);
      const feedback = typeof args.feedback === "string" && args.feedback.trim() ? args.feedback : undefined;
      const res = await runStep(await envFor(context), { run, step, feedback });
      return { content: res.report, metadata: { run, step, ok: res.ok } };
    },
  };

  const teamStatus: ToolDefinition = {
    name: "team_status",
    description: TEAM_STATUS_DESCRIPTION,
    input: {
      type: "object",
      properties: {
        run: { type: "string", description: "The run id; omit to list recent runs" },
      },
      additionalProperties: false,
    },
    async execute(input, context) {
      const args = asRecord(input);
      const env = await envFor(context);
      const run = typeof args.run === "string" && args.run.trim() ? args.run.trim() : undefined;
      return { content: statusReport(env.cwd, env.runsDirRel, run) };
    },
  };

  const teamCancel: ToolDefinition = {
    name: "team_cancel",
    description: TEAM_CANCEL_DESCRIPTION,
    input: {
      type: "object",
      properties: {
        run: { type: "string", description: "The run id; omit to interrupt every active run" },
      },
      additionalProperties: false,
    },
    async execute(input, context) {
      const args = asRecord(input);
      const env = await envFor(context);
      const run = typeof args.run === "string" && args.run.trim() ? args.run.trim() : undefined;
      return { content: await cancelRun(env, run) };
    },
  };

  return [teamSolve, teamRun, teamStatus, teamCancel];
}

export const TEAM_TOOL_NAMES = ["team_solve", "team_run", "team_status", "team_cancel"] as const;
