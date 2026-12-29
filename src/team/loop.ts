// SPDX-License-Identifier: MIT
// The loop, as a resumable phase machine:
//   plan → baseline → [reproduce] → [direct solve → test] → ideate → solve →
//   test → (review → repair → test)* → [finalize → test → review] → judge → verify
// The decisions and the Check are harness logic; the roles are fresh model
// contexts. Guards: one run mutates a working tree at a time (lock), every
// active run owns an abort controller (team_cancel aborts it), the repair
// budget counts repairs separately from rounds, a repair that changes nothing
// stops the loop, the best tree that passed the Check is kept, a verdict needs
// affirmative evidence, and a failed final Check is never reported as done.

import { accessSync, constants, copyFileSync, existsSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  hasSampleTests,
  proveReproduction,
  runBaseline,
  runCheck,
  type CheckRun,
  type CheckStatus,
} from "./check.js";
import { gatherContext } from "./context.js";
import { createRun, isValidRunId, listRuns, openRun, type Phase, type Run, type RunState } from "./ledger.js";
import { acquireWorktreeLock, lockHolder, LockCancelledError, type WorktreeLock } from "./lock.js";
import { MAX_ROUNDS, parseModelRef, type ModelRef, type TeamSolveOptions } from "./options.js";
import {
  ARCHITECT_INSTRUCTIONS,
  IDEATOR_ARCHITECTURE_INSTRUCTIONS,
  IDEATOR_IMPLEMENTATION_INSTRUCTIONS,
  JUDGE_INSTRUCTIONS,
  PLANNER_INSTRUCTIONS,
  REPAIRER_INSTRUCTIONS,
  REPRODUCER_INSTRUCTIONS,
  REVIEWER_ARCHITECTURE_INSTRUCTIONS,
  REVIEWER_IMPLEMENTATION_INSTRUCTIONS,
  SOLVER_INSTRUCTIONS,
  finalizeUserMessage,
  judgeUserMessage,
  ideateUserMessage,
  planUserMessage,
  repairUserMessage,
  reproduceUserMessage,
  reviewUserMessage,
  solveUserMessage,
} from "./prompts.js";
import { ROLES, type RoleId } from "./roles.js";
import type { RoleTurnResult } from "./runtime.js";
import type { RoleRuntime } from "./runtime.js";
import { scopeReport } from "./scope.js";
import {
  captureBase,
  cleanTree as createCleanTree,
  computeChanges,
  ensureHead,
  removeCleanTree,
  restorePatch,
  restoreWorkFromDiff,
  savePatch,
  snapshotReady,
  trackedAtBase,
} from "./snapshot.js";
import { parseCheck, parseTask, renderPromptBody, renderTask, settleTask, validateTask } from "./task.js";
import { replaceSections } from "./texts.js";
import { parseVerdict, type Verdict } from "./verdict.js";

export interface TeamEnv {
  cwd: string;
  runsDirRel: string;
  options: TeamSolveOptions;
  runtime: RoleRuntime;
  parentSessionID?: string;
  signal?: AbortSignal;
  progress?: (update: { status?: string; message?: string }) => Promise<void> | void;
  now?: () => Date;
  /** How long to wait for another run to release the working tree (0 = until it does). */
  lockTimeoutMs?: number;
}

interface ActiveRun {
  controller: AbortController;
  sessions: Set<string>;
}

interface RunCtx {
  env: TeamEnv;
  options: TeamSolveOptions;
  run: Run;
  state: RunState;
  runDir: string;
  runRel: string;
  model?: ModelRef;
  active?: ActiveRun;
}

// One entry per execution currently running in this process, keyed by the
// canonical project root plus the run id: identical run ids under two project
// roots never share or remove each other's ownership. team_cancel aborts the
// controller, which stops the driver at the next boundary and kills any Check
// process through the combined signal.
const activeRuns = new Map<string, ActiveRun>();

function projectRoot(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return resolve(cwd);
  }
}

function runKey(cwd: string, runId: string): string {
  return `${projectRoot(cwd)}\u0000${runId}`;
}

export function activeSessionIds(cwd: string, runId: string): string[] {
  return [...(activeRuns.get(runKey(cwd, runId))?.sessions ?? [])];
}

export function isActiveRun(cwd: string, runId: string): boolean {
  return activeRuns.has(runKey(cwd, runId));
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function say(ctx: RunCtx, status: string, message?: string): Promise<void> {
  try {
    await ctx.env.progress?.({ status, message });
  } catch {}
}

function makeCtx(env: TeamEnv, options: TeamSolveOptions, run: Run): RunCtx {
  const model = options.model ? parseModelRef(options.model) ?? undefined : undefined;
  return {
    env,
    options,
    run,
    state: run.state,
    runDir: run.dir,
    runRel: `${env.runsDirRel}/${run.id}`,
    model,
  };
}

// A cancel request persisted in the run folder is how another process (or a
// user) asks the owning process to stop: the watcher below aborts the run's
// controller, and every boundary check reads it too.
function cancelRequested(ctx: RunCtx): boolean {
  try {
    return ctx.run.ledger.exists("cancel-request");
  } catch {
    return false;
  }
}

function isCancelled(ctx: RunCtx): boolean {
  return Boolean(ctx.active?.controller.signal.aborted) || Boolean(ctx.env.signal?.aborted) || cancelRequested(ctx);
}

function signalFor(ctx: RunCtx): AbortSignal {
  const signals: AbortSignal[] = [];
  if (ctx.active) signals.push(ctx.active.controller.signal);
  if (ctx.env.signal) signals.push(ctx.env.signal);
  if (signals.length === 0) return new AbortController().signal;
  if (signals.length === 1) return signals[0];
  return AbortSignal.any(signals);
}

// Another process may have advanced the run while this one waited for the
// lock: reload the persisted state before touching it.
function reloadState(ctx: RunCtx): void {
  try {
    const fresh = ctx.run.ledger.state();
    Object.assign(ctx.state, fresh);
  } catch {}
}

function setPhase(ctx: RunCtx, phase: Phase): void {
  ctx.state.phase = phase;
  ctx.run.ledger.saveState(ctx.state);
}

function markCancelled(ctx: RunCtx, note = "cancelled before verify"): void {
  // Commit the terminal state first, then clear the request: a crash between
  // the two leaves either a handled request or a cancelled run, never neither.
  if (ctx.state.status !== "cancelled") {
    // A cancelled run is not finished: if its phase was done (a manual verify
    // that completed just as cancellation arrived), put it back to verify so
    // a resume re-checks instead of treating it as done.
    if (ctx.state.phase === "done") ctx.state.phase = "verify";
    ctx.state.status = "cancelled";
    ctx.state.verdict = "FAIL";
    ctx.run.ledger.record(ctx.state, { step: "cancel", status: "cancelled", note });
  }
  try {
    ctx.run.ledger.remove("cancel-request");
  } catch {}
}

// Check cancellation after an awaited step: on cancel, commit the cancelled
// state and leave the phase where it was, so a resume repeats that phase.
function stopIfCancelled(ctx: RunCtx, note?: string): boolean {
  if (!isCancelled(ctx)) return false;
  markCancelled(ctx, note);
  return true;
}

function ensureHeadNote(ctx: RunCtx): void {
  const note = ensureHead(ctx.env.cwd, ctx.runDir);
  if (note) ctx.run.ledger.record(ctx.state, { step: "scope", status: "ok", note });
}

function statusOf(raw: string | undefined): CheckStatus {
  const s = (raw ?? "").trim();
  return s === "0" ? 0 : s === "1" ? 1 : 3;
}

function safeChanged(ctx: RunCtx): string[] {
  if (!snapshotReady(ctx.runDir)) return [];
  try {
    return computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel).changed.map((c) => c.path);
  } catch {
    return [];
  }
}

// ---- agent steps -----------------------------------------------------------

interface AgentOutcome {
  ok: boolean;
  cancelled: boolean;
  completed: boolean;
  cutoff: boolean;
  sessionID?: string;
  text: string;
  problems: string[];
  durationMs: number;
  cost?: number;
  tokens?: { input?: number; output?: number };
}

// Send a prompt to a role session and wait for its turn; when the run's
// signal aborts (cancel, cancel-request, caller abort) the session is
// interrupted and the turn ends as interrupted at once.
async function sendAbortable(ctx: RunCtx, sessionID: string, text: string): Promise<RoleTurnResult> {
  const signal = signalFor(ctx);
  const promise = ctx.env.runtime.send(sessionID, text);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<null>((resolve) => {
    onAbort = () => {
      void Promise.resolve(ctx.env.runtime.interrupt(sessionID)).catch(() => {});
      resolve(null);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const r = await Promise.race([promise.then((x) => x), aborted]);
    if (r === null) {
      void promise.catch(() => {});
      return { sessionID, text: "", outcome: "interrupted", error: "cancelled", durationMs: 0 };
    }
    return r;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function runAgent(
  ctx: RunCtx,
  roleId: RoleId,
  step: string,
  round: number | undefined,
  prompt: string,
  target: (reply: string) => string[] | Promise<string[]>,
  opts?: { maxNudges?: number }
): Promise<AgentOutcome> {
  const role = ROLES[roleId];
  const where = round !== undefined ? ` (round ${round})` : "";
  const title = `team-solve ${ctx.run.id}: ${role.title}${round !== undefined ? ` r${round}` : ""}`;
  await say(ctx, `team-solve: ${role.title}${where}`, `run ${ctx.run.id}`);
  const empty = (problems: string[], note?: string): AgentOutcome => ({
    ok: false,
    cancelled: false,
    completed: false,
    cutoff: false,
    text: "",
    problems,
    durationMs: 0,
    cost: undefined,
    tokens: undefined,
  });
  if (isCancelled(ctx)) return { ...empty([]), cancelled: true };

  let sessionID: string | undefined;
  try {
    const started = await ctx.env.runtime.start({
      agent: role.agentId,
      title,
      parentID: ctx.env.parentSessionID,
      metadata: { teamSolve: { run: ctx.run.id, role: roleId, step, round } },
      model: ctx.model,
    });
    sessionID = started.sessionID;
  } catch (e) {
    const note = `could not start the ${role.agentId} session: ${errMsg(e)}`;
    ctx.run.ledger.record(ctx.state, { step, round, role: role.agentId, status: "failed", note });
    return empty([note]);
  }
  ctx.active?.sessions.add(sessionID);
  let totalDuration = 0;
  let totalCost = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  try {
    if (isCancelled(ctx)) {
      // cancelled while the session was starting: stop it before it is prompted
      try {
        await ctx.env.runtime.interrupt(sessionID);
      } catch {}
      ctx.run.ledger.record(ctx.state, {
        step,
        round,
        role: role.agentId,
        status: "cancelled",
        sessionID,
        note: "cancelled before the role was prompted",
      });
      return { ...empty([]), sessionID, cancelled: true };
    }
    let reply: RoleTurnResult;
    let problems: string[] = [];
    let nudges = 0;
    const maxNudges = opts?.maxNudges ?? 2;
    let message = prompt;
    for (;;) {
      try {
        reply = await sendAbortable(ctx, sessionID, message);
      } catch (e) {
        const note = `the ${role.agentId} session failed: ${errMsg(e)}`;
        ctx.run.ledger.record(ctx.state, {
          step,
          round,
          role: role.agentId,
          status: "failed",
          sessionID,
          durationMs: totalDuration,
          cost: totalCost || undefined,
          tokens: tokensIn || tokensOut ? { input: tokensIn, output: tokensOut } : undefined,
          note,
        });
        return {
          ...empty([note]),
          sessionID,
          durationMs: totalDuration,
          cost: totalCost || undefined,
          tokens: tokensIn || tokensOut ? { input: tokensIn, output: tokensOut } : undefined,
        };
      }
      totalDuration += reply.durationMs;
      if (typeof reply.cost === "number") totalCost += reply.cost;
      if (reply.tokens) {
        tokensIn += reply.tokens.input ?? 0;
        tokensOut += reply.tokens.output ?? 0;
      }
      const cancelled = reply.outcome === "interrupted" || isCancelled(ctx);
      if (cancelled) {
        ctx.run.ledger.record(ctx.state, {
          step,
          round,
          role: role.agentId,
          status: "cancelled",
          sessionID,
          durationMs: totalDuration,
          cost: totalCost || undefined,
          note: "interrupted",
        });
        return {
          ok: false,
          cancelled: true,
          completed: false,
          cutoff: false,
          sessionID,
          text: reply.text,
          problems: [],
          durationMs: totalDuration,
          cost: totalCost || undefined,
          tokens: tokensIn || tokensOut ? { input: tokensIn, output: tokensOut } : undefined,
        };
      }
      problems = await target(reply.text);
      const terminalFailure = reply.outcome === "failed" || reply.outcome === "unknown";
      const cutoff = reply.finish === "length";
      // A cut-off turn is never accepted as complete completion evidence, for
      // any role: the role is told and gets a chance to finish.
      const needsMore = problems.length > 0 || terminalFailure || cutoff;
      if (!needsMore || nudges >= maxNudges) break;
      nudges++;
      const parts: string[] = [];
      if (problems.length > 0) parts.push(`not done: ${problems.join("; ")}.`);
      if (terminalFailure) parts.push(`the previous turn did not complete (${reply.error ?? reply.outcome}).`);
      if (cutoff) parts.push("your reply was cut off at the token limit before it finished.");
      message = `${parts.join(" ")} Continue and finish your part now.`;
      await say(ctx, `team-solve: ${role.title}${where} — not done yet`, parts.join(" "));
    }
    const terminalFailure = reply.outcome === "failed" || reply.outcome === "unknown";
    const cutoff = reply.finish === "length";
    const completed = reply.outcome === "succeeded" && !cutoff;
    const ok = !terminalFailure && problems.length === 0 && !cutoff;
    const notes: string[] = [];
    if (problems.length > 0) notes.push(problems.join("; "));
    else if (terminalFailure) notes.push(reply.error ?? `the turn ended ${reply.outcome}`);
    else if (cutoff) notes.push("the response was cut off at the token limit before it finished");
    else if (reply.error) notes.push(reply.error);
    ctx.run.ledger.record(ctx.state, {
      step,
      round,
      role: role.agentId,
      status: ok ? "ok" : "failed",
      durationMs: totalDuration,
      cost: totalCost || undefined,
      tokens: tokensIn || tokensOut ? { input: tokensIn, output: tokensOut } : undefined,
      sessionID,
      note: notes.length > 0 ? notes.join("; ") : undefined,
    });
    return {
      ok,
      cancelled: false,
      completed,
      cutoff,
      sessionID,
      text: reply.text,
      problems,
      durationMs: totalDuration,
      cost: totalCost || undefined,
      tokens: tokensIn || tokensOut ? { input: tokensIn, output: tokensOut } : undefined,
    };
  } finally {
    ctx.active?.sessions.delete(sessionID);
  }
}

function plannerProblems(ctx: RunCtx): string[] {
  return validateTask({
    taskMd: ctx.run.ledger.read("task.md") ?? "",
    prompt: ctx.run.ledger.read("prompt.md") ?? ctx.state.prompt,
    planMd: ctx.run.ledger.read("plan.md") ?? "",
    notesExists: ctx.run.ledger.exists("notes.md"),
  });
}

async function stepPlan(ctx: RunCtx): Promise<boolean> {
  const prompt = ctx.run.ledger.read("prompt.md") ?? ctx.state.prompt;
  const r = await runAgent(ctx, "planner", "plan", undefined, planUserMessage(ctx.runRel, prompt), () =>
    plannerProblems(ctx)
  );
  return r.ok;
}

// Fill a section the planner left out or got wrong, keep the Prompt as given,
// and apply the person's explicit check/scope when they gave one.
function stepSettle(ctx: RunCtx): void {
  const prompt = ctx.run.ledger.read("prompt.md") ?? ctx.state.prompt;
  let taskMd = ctx.run.ledger.read("task.md") ?? renderTask(prompt);
  const overrides = ctx.state.overrides;
  const updates: Record<string, string> = {};
  if (overrides?.check?.trim()) updates["Check"] = `\`${overrides.check.trim()}\``;
  if (overrides?.scope && overrides.scope.length > 0) {
    updates["Scope"] = overrides.scope.map((s) => `\`${s}\``).join("\n");
  }
  if (Object.keys(updates).length > 0) taskMd = replaceSections(taskMd, updates);
  const settled = settleTask({
    taskMd,
    prompt,
    existingPaths: (p) => existsSync(join(ctx.env.cwd, p)),
  });
  let final = settled.taskMd;
  if (parseTask(final).prompt !== renderPromptBody(prompt)) {
    final = replaceSections(final, { Prompt: renderPromptBody(prompt) });
    ctx.run.ledger.record(ctx.state, {
      step: "settle",
      status: "ok",
      note: "the Prompt section was changed; put back as prompt.md has it",
    });
  }
  ctx.run.ledger.write("task.md", final);
  if (settled.filled.length > 0) {
    ctx.run.ledger.record(ctx.state, { step: "settle", status: "ok", note: `filled safely: ${settled.filled.join(", ")}` });
  }
}

function stepContext(ctx: RunCtx): void {
  const taskMd = ctx.run.ledger.read("task.md") ?? "";
  const planMd = ctx.run.ledger.read("plan.md") ?? "";
  gatherContext({ cwd: ctx.env.cwd, runDir: ctx.runDir, taskMd, planMd, excludeRel: ctx.env.runsDirRel });
}

async function stepIdeate(ctx: RunCtx): Promise<{ architecture: boolean; implementation: boolean }> {
  for (const file of ["proposal-architecture.md", "proposal-implementation.md", "proposal-a.md", "proposal-b.md"]) {
    ctx.run.ledger.remove(file);
  }
  const context = ctx.run.ledger.read("context.md") ?? "";
  const ask = () => (text: string) =>
    text.trim().length > 0 ? [] : ["your reply was empty: answer with the proposal alone, in markdown, five lines at least"];
  const [architecture, implementation] = await Promise.all([
    runAgent(
      ctx,
      "ideator-architecture",
      "ideate-architecture",
      undefined,
      ideateUserMessage(context, "architecture"),
      ask(),
      { maxNudges: 1 }
    ),
    runAgent(
      ctx,
      "ideator-implementation",
      "ideate-implementation",
      undefined,
      ideateUserMessage(context, "implementation"),
      ask(),
      { maxNudges: 1 }
    ),
  ]);
  if (architecture.ok && architecture.text.trim()) ctx.run.ledger.write("proposal-architecture.md", `${architecture.text.trim()}\n`);
  if (implementation.ok && implementation.text.trim()) ctx.run.ledger.write("proposal-implementation.md", `${implementation.text.trim()}\n`);
  return { architecture: architecture.ok, implementation: implementation.ok };
}

function solveProblems(ctx: RunCtx): string[] {
  const ch = computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel);
  if (ch.diff.trim().length > 0) return [];
  return ["nothing in the project changed yet: do the task as task.md's Deliverable says, then run the Check"];
}

async function stepSolve(
  ctx: RunCtx,
  opts: { direct: boolean; afterFailedDirect: boolean; round: number; feedback?: string }
): Promise<boolean> {
  const currentProposals = ["proposal-architecture.md", "proposal-implementation.md"].filter((file) => ctx.run.ledger.exists(file));
  const proposals = currentProposals.length > 0 ? currentProposals : ["proposal-a.md", "proposal-b.md"].filter((file) => ctx.run.ledger.exists(file));
  let msg = solveUserMessage(ctx.runRel, { direct: opts.direct, afterFailedDirect: opts.afterFailedDirect, proposals });
  if (opts.feedback) msg += `\n\nThe person added this to the chat:\n${opts.feedback}`;
  const r = await runAgent(ctx, "solver", "solve", opts.round, msg, () => solveProblems(ctx));
  return r.ok;
}

async function stepFinalize(ctx: RunCtx, round: number): Promise<boolean> {
  const checkLog = ctx.run.ledger.read("test-output.log") ?? "";
  const msg = finalizeUserMessage(ctx.runRel, tail(checkLog.trim(), 1500));
  const r = await runAgent(ctx, "solver", "finalize", round, msg, () => [], { maxNudges: 1 });
  return r.ok;
}

function repairProblems(ctx: RunCtx): string[] {
  if (parseVerdict(ctx.run.ledger.read("review.md") ?? "") === "PASS") return [];
  const problems: string[] = [];
  if (!(ctx.run.ledger.read("repair.md") ?? "").trim()) {
    problems.push("repair.md is missing: write what you changed and what the Check printed");
  }
  const ch = computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel);
  if (ch.diff.trim().length === 0) {
    problems.push("nothing in the project changed: repair the work as the review says");
  }
  return problems;
}

async function stepRepair(ctx: RunCtx, repairIndex: number, feedback?: string): Promise<boolean> {
  const msg = repairUserMessage(ctx.runRel, repairIndex, ctx.options.rounds, feedback);
  const r = await runAgent(ctx, "repairer", "repair", repairIndex, msg, () => repairProblems(ctx));
  return r.ok;
}

async function stepReproduce(ctx: RunCtx): Promise<boolean> {
  const taskMd = ctx.run.ledger.read("task.md") ?? "";
  const spec = parseCheck(taskMd, { hasSamples: hasSampleTests(ctx.env.cwd) });
  if (!spec.wantsRepro) {
    ctx.run.ledger.record(ctx.state, { step: "reproduce", status: "skipped", note: "the Check does not ask for a reproduction" });
    return false;
  }
  const reproPath = join(ctx.runDir, "repro");
  const treePath = join(ctx.runDir, "baseline-tree");
  const base = (ctx.run.ledger.read("base.txt") ?? "").trim();
  let clean: string | null = existsSync(treePath) ? treePath : null;
  if (!clean && base) clean = createCleanTree(ctx.env.cwd, ctx.runDir, base);
  // The project diff as it stands before the reproducer runs: a manual
  // reproduce step happens after the solver's changes, so "changed nothing"
  // means the diff did not move, not that the tree is clean.
  const initialDiff = computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel).diff;
  let proof: { proven: boolean; status: number; output: string; error?: string } = { proven: false, status: 0, output: "" };
  const target = async (): Promise<string[]> => {
    const problems: string[] = [];
    try {
      accessSync(reproPath, constants.X_OK);
    } catch {
      problems.push(
        `${ctx.runRel}/repro is missing or not executable: one executable (chmod +x) that exits non-zero while the behaviour the Prompt describes is present, and 0 once the project behaves as the Prompt expects`
      );
      return problems;
    }
    if (computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel).diff !== initialDiff) {
      problems.push("the reproduction must live in the run folder only: the project's files are unchanged");
    }
    if (!clean) return problems; // no clean copy to prove it on: leave it unproven, the Check ignores it
    proof = await proveReproduction({
      runDir: ctx.runDir,
      cleanTree: clean,
      timeoutMs: ctx.options.checkTimeoutMs,
      signal: signalFor(ctx),
    });
    if (!proof.proven) {
      const why = proof.error ? ` (${proof.error})` : "";
      problems.push(
        `repro is not a valid reproduction${why}: on the tree as the run found it it must exit non-zero on its own (${ctx.runRel}/repro-baseline.log); an exit that never happened (timeout, spawn failure, signal) proves nothing, and exit 0 reproduces nothing. Exit status: ${proof.status}.`
      );
    }
    return problems;
  };
  const r = await runAgent(ctx, "reproducer", "reproduce", undefined, reproduceUserMessage(ctx.runRel), target);
  // The reproducer has a shell but no project edit rights: anything it wrote
  // into the project (or any other change since the baseline) is put back.
  const afterDiff = computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel).diff;
  if (afterDiff !== initialDiff) {
    let restored = false;
    try {
      restored = restoreWorkFromDiff(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel, initialDiff);
    } catch {
      restored = false;
    }
    ctx.run.ledger.record(ctx.state, {
      step: "reproduce-cleanup",
      status: restored ? "ok" : "failed",
      note: restored
        ? "the reproducer changed the project; those changes were put back"
        : "the reproducer changed the project and the changes could not be put back",
    });
    if (!restored) {
      // Contaminated state must never reach the next roles: stop the run here.
      throw new Error(
        "the reproducer changed the project and those changes could not be put back: stopping before any other role runs"
      );
    }
  }
  ctx.run.ledger.record(ctx.state, {
    step: "reproduce-proof",
    status: proof.proven ? "ok" : "skipped",
    note: proof.proven
      ? `repro fails (exit ${proof.status}) on a clean copy of the tree as the run found it`
      : clean
        ? "no proven reproduction: the Check runs without it"
        : "no clean copy of the tree (not in git): the reproduction stays unproven",
  });
  return r.ok && proof.proven;
}

// ---- harness steps ---------------------------------------------------------

async function runCheckStep(ctx: RunCtx, round: number, stepName: string): Promise<CheckRun> {
  await say(ctx, `team-solve: Check${stepName === "test" ? ` (round ${round})` : ` (${stepName})`}`);
  ensureHeadNote(ctx);
  const taskMd = ctx.run.ledger.read("task.md") ?? "";
  const changed = computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel).changed;
  const task = parseTask(taskMd);
  const r = await runCheck({
    cwd: ctx.env.cwd,
    runDir: ctx.runDir,
    taskMd,
    timeoutMs: ctx.options.checkTimeoutMs,
    changed,
    scopeSection: task.scope,
    isTrackedAtBase: (p) => trackedAtBase(ctx.env.cwd, ctx.runDir, p),
    exists: (p) => existsSync(join(ctx.env.cwd, p)),
    signal: signalFor(ctx),
  });
  const scope = scopeReport({
    changed,
    scopeSection: task.scope,
    isTrackedAtBase: (p) => trackedAtBase(ctx.env.cwd, ctx.runDir, p),
    exists: (p) => existsSync(join(ctx.env.cwd, p)),
  });
  const log = `${r.log}\n${scope.report}\n`;
  writeFileSync(join(ctx.runDir, "test-output.log"), log);
  r.log = log;
  copyFileSync(join(ctx.runDir, "test-output.log"), join(ctx.runDir, `round-${round}-check.log`));
  writeFileSync(join(ctx.runDir, `round-${round}-status.txt`), r.status === 3 ? "none\n" : `${r.status}\n`);
  ctx.state.check = { kind: r.kind, status: r.status, round };
  const outcome = r.cancelled ? "cancelled" : r.status === 0 ? "passed" : r.status === 1 ? "FAILED" : "nothing to run";
  ctx.run.ledger.record(ctx.state, {
    step: stepName,
    round,
    status: r.cancelled ? "cancelled" : r.status === 1 ? "failed" : "ok",
    note: `${r.kind}: ${outcome}`,
  });
  return r;
}

async function stepTest(ctx: RunCtx, round: number): Promise<CheckRun> {
  return runCheckStep(ctx, round, "test");
}

// A review passes only when both focused reviewers pass; either failing fails
// it, and a reviewer that gave no valid verdict leaves the review as none.
function combineReviewVerdicts(verdicts: Verdict[]): Verdict {
  if (verdicts.includes("FAIL")) return "FAIL";
  return verdicts.every((v) => v === "PASS") ? "PASS" : "none";
}

async function stepReview(ctx: RunCtx, round: number, feedback?: string): Promise<Verdict> {
  const taskMd = ctx.run.ledger.read("task.md") ?? "";
  const ch = computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel);
  let msg = reviewUserMessage({
    taskMd,
    diff: ch.diff,
    checkLog: ctx.run.ledger.read("test-output.log") ?? "",
    checkStatus: statusOf(ctx.run.ledger.read("test-status.txt")),
    round,
  });
  if (feedback) msg += `\n\nThe person added this to the chat:\n${feedback}`;
  const target = (text: string) =>
    parseVerdict(text) === "none"
      ? ["your reply must start with the line `verdict: PASS` or `verdict: FAIL`, then the findings"]
      : [];
  const [arch, impl] = await Promise.all([
    runAgent(ctx, "reviewer-architecture", "review-architecture", round, msg, target),
    runAgent(ctx, "reviewer-implementation", "review-implementation", round, msg, target),
  ]);
  const archVerdict: Verdict = arch.ok && arch.completed ? parseVerdict(arch.text) : "none";
  const implVerdict: Verdict = impl.ok && impl.completed ? parseVerdict(impl.text) : "none";
  const verdict = combineReviewVerdicts([archVerdict, implVerdict]);
  const archBody = arch.text.trim() || "(no verdict: the architecture and design reviewer's turn did not complete)";
  const implBody = impl.text.trim() || "(no verdict: the implementation reviewer's turn did not complete)";
  ctx.run.ledger.write("review-architecture.md", arch.text);
  ctx.run.ledger.write("review-implementation.md", impl.text);
  const combined = `verdict: ${verdict}\n\n# Architecture & design review\n\n${archBody}\n\n# Implementation review\n\n${implBody}\n`;
  ctx.run.ledger.write("review.md", combined);
  ctx.run.ledger.append("notes.md", `\n## Review (round ${round})\n\n${combined}\n`);
  ctx.state.review = verdict;
  ctx.run.ledger.saveState(ctx.state);
  return verdict;
}

async function stepJudge(ctx: RunCtx): Promise<Verdict> {
  const taskMd = ctx.run.ledger.read("task.md") ?? "";
  const ch = computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel);
  const kind = (ctx.run.ledger.read("check-kind.txt") ?? "judge").trim();
  const msg = judgeUserMessage({
    taskMd,
    diff: ch.diff,
    checkLog: ctx.run.ledger.read("test-output.log") ?? "",
    checkStatus: statusOf(ctx.run.ledger.read("test-status.txt")),
    checkKind: kind,
    repro: ctx.run.ledger.exists("repro.md") ? ctx.run.ledger.read("repro.md") : undefined,
  });
  const r = await runAgent(ctx, "judge", "judge", undefined, msg, (text) =>
    parseVerdict(text) === "none"
      ? ["your reply must start with the line `verdict: PASS` or `verdict: FAIL`, then the reasons"]
      : []
  );
  const verdict: Verdict = r.ok && r.completed ? parseVerdict(r.text) : "none";
  const body = r.text.trim() || "(no verdict: the judge's turn did not complete)\n";
  ctx.run.ledger.write("verdict.md", r.text);
  ctx.run.ledger.append("notes.md", `\n## Judge\n\n${body}\n`);
  ctx.state.judge = verdict;
  ctx.run.ledger.saveState(ctx.state);
  return verdict;
}

function saveBest(ctx: RunCtx, round: number): void {
  const saved = savePatch(ctx.env.cwd, ctx.runDir, "best", ctx.env.runsDirRel);
  if (!saved.path) return;
  ctx.state.best = { round, files: saved.files, review: ctx.state.review };
  ctx.run.ledger.saveState(ctx.state);
  ctx.run.ledger.record(ctx.state, {
    step: "keep",
    round,
    status: "ok",
    note: `saved best.patch (${saved.files} files; the Check passed)`,
  });
}

function shouldRunJudge(
  ctx: RunCtx,
  check: { kind: string; status: CheckStatus },
  repaired: boolean,
  hasDeliverable: boolean
): boolean {
  const kind = (ctx.run.ledger.read("check-kind.txt") ?? check.kind).trim();
  if (kind === "samples") return false;
  // A clean pass with a deliverable and an affirmative review needs no judge;
  // with no deliverable the judge must affirm that no change was needed.
  if (check.status === 0 && !repaired && ctx.state.review === "PASS" && hasDeliverable) return false;
  return true;
}

async function stepVerify(
  ctx: RunCtx,
  round: number
): Promise<{ verdict: "PASS" | "FAIL"; check: CheckRun; keptBest: boolean; cancelled: boolean }> {
  const cancelledCheck = (final: CheckRun): { verdict: "PASS" | "FAIL"; check: CheckRun; keptBest: boolean; cancelled: boolean } => {
    ctx.state.phase = "verify"; // resume re-runs verify, never trusts a cancelled Check
    markCancelled(ctx, "cancelled during verify");
    ctx.state.keptBest = false;
    ctx.run.ledger.saveState(ctx.state);
    return { verdict: "FAIL", check: final, keptBest: false, cancelled: true };
  };
  if (isCancelled(ctx)) {
    return cancelledCheck({ kind: "judge", status: 3, log: "", parts: [], cancelled: true });
  }
  await say(ctx, "team-solve: verify");
  let final = await runCheckStep(ctx, round, "verify");
  // Never restore, judge or finalise off a cancelled Check.
  if (final.cancelled || isCancelled(ctx)) return cancelledCheck(final);
  let review: Verdict = ctx.state.review ?? "none";
  let judge: Verdict = ctx.state.judge ?? "none";
  let keptBest = false;
  const best = ctx.state.best;
  if (final.status === 1 && best && best.round !== round && !isCancelled(ctx)) {
    if (restorePatch(ctx.env.cwd, ctx.runDir, "best", ctx.env.runsDirRel)) {
      keptBest = true;
      ctx.run.ledger.record(ctx.state, {
        step: "keep",
        status: "ok",
        note: `the final tree failed the Check; put back the round ${best.round} work that passed it (best.patch)`,
      });
      if (isCancelled(ctx)) return cancelledCheck(final);
      final = await runCheckStep(ctx, best.round, "recheck");
      if (final.cancelled || isCancelled(ctx)) return cancelledCheck(final);
      review = best.review ?? "none";
      if (judge !== "none" && !isCancelled(ctx)) judge = await stepJudge(ctx);
      if (isCancelled(ctx)) return cancelledCheck(final);
    }
  }
  const deliverable = computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel).changed.length > 0;
  let verdict: "PASS" | "FAIL";
  if (final.status === 1) verdict = "FAIL";
  else if (judge === "FAIL") verdict = "FAIL";
  else if (judge === "PASS") verdict = "PASS";
  else if (final.status === 0 && review === "PASS" && deliverable) verdict = "PASS";
  else verdict = "FAIL";
  ctx.state.verdict = verdict;
  ctx.state.keptBest = keptBest;
  ctx.run.ledger.saveState(ctx.state);
  ctx.run.ledger.write("verdict-line.txt", `verdict: ${verdict}\n`);
  ctx.run.ledger.record(ctx.state, { step: "verify", status: verdict === "PASS" ? "ok" : "failed", note: `verdict: ${verdict}` });
  return { verdict, check: final, keptBest, cancelled: false };
}

// ---- phase handlers --------------------------------------------------------

function afterBaselinePhase(ctx: RunCtx): void {
  if (ctx.options.directFirst) {
    ctx.state.round = 0;
    setPhase(ctx, "solve");
  } else {
    setPhase(ctx, "ideate");
  }
}

async function phasePlan(ctx: RunCtx): Promise<void> {
  await stepPlan(ctx);
  if (stopIfCancelled(ctx)) return;
  stepSettle(ctx);
  setPhase(ctx, "baseline");
}

async function phaseBaseline(ctx: RunCtx): Promise<void> {
  const taskMd = ctx.run.ledger.read("task.md") ?? "";
  const wantsRepro = parseCheck(taskMd, { hasSamples: hasSampleTests(ctx.env.cwd) }).wantsRepro;
  const r = await runBaseline({
    cwd: ctx.env.cwd,
    runDir: ctx.runDir,
    taskMd,
    timeoutMs: ctx.options.checkTimeoutMs,
    signal: signalFor(ctx),
    keepTree: wantsRepro,
  });
  if (stopIfCancelled(ctx)) {
    removeCleanTree(ctx.env.cwd, ctx.runDir);
    return;
  }
  if (!r) {
    ctx.run.ledger.record(ctx.state, { step: "baseline", status: "skipped", note: "not in git: no clean copy to run the Check on" });
  } else {
    if (r.cleanTree) writeFileSync(join(ctx.runDir, "baseline-note.txt"), "clean copy kept at baseline-tree for the reproduction\n");
    const note =
      r.status === 0
        ? "the Check passes on the tree as found"
        : r.status === 3
          ? "nothing to run"
          : "the Check FAILS before any change: the judge decides";
    ctx.run.ledger.record(ctx.state, { step: "baseline", status: "ok", note });
    writeFileSync(join(ctx.runDir, "baseline-note.txt"), `${note}\n`);
  }
  if (r?.cleanTree && wantsRepro) {
    setPhase(ctx, "reproduce");
    return;
  }
  removeCleanTree(ctx.env.cwd, ctx.runDir);
  afterBaselinePhase(ctx);
}

async function phaseReproduce(ctx: RunCtx): Promise<void> {
  try {
    await stepReproduce(ctx);
  } finally {
    removeCleanTree(ctx.env.cwd, ctx.runDir);
  }
  if (stopIfCancelled(ctx)) return;
  afterBaselinePhase(ctx);
}

async function phaseIdeate(ctx: RunCtx): Promise<void> {
  stepContext(ctx);
  await stepIdeate(ctx);
  if (stopIfCancelled(ctx)) return;
  ctx.state.round = 1;
  setPhase(ctx, "solve");
}

async function phaseSolve(ctx: RunCtx): Promise<void> {
  const round = ctx.state.round ?? 1;
  const direct = round === 0;
  const afterFailedDirect = !direct && Boolean(ctx.options.directFirst) && round === 1;
  const feedback = ctx.state.feedback;
  if (feedback) ctx.state.feedback = undefined;
  await stepSolve(ctx, { direct, afterFailedDirect, round, feedback });
  if (stopIfCancelled(ctx)) return;
  setPhase(ctx, "test");
}

function nextPhaseAfterTest(ctx: RunCtx, round: number, check: CheckRun): void {
  if (round === 0 && check.status === 1) {
    // the direct attempt did not pass: the team takes over
    setPhase(ctx, "ideate");
    return;
  }
  setPhase(ctx, "review");
}

async function phaseTest(ctx: RunCtx): Promise<void> {
  const round = ctx.state.round ?? 1;
  const check = await stepTest(ctx, round);
  if (stopIfCancelled(ctx)) return;
  nextPhaseAfterTest(ctx, round, check);
}

function nextPhaseAfterReview(ctx: RunCtx, check: { status: CheckStatus } | undefined, review: Verdict): void {
  const status = check?.status ?? 3;
  const passed = status === 0 || status === 3;
  if (passed && review !== "FAIL") {
    setPhase(ctx, "judge");
    return;
  }
  if (ctx.state.finalized) {
    setPhase(ctx, "judge");
    return;
  }
  if ((ctx.state.repairs ?? 0) >= ctx.options.rounds) {
    setPhase(ctx, "finalize");
    return;
  }
  setPhase(ctx, "repair");
}

async function phaseReview(ctx: RunCtx): Promise<void> {
  const round = ctx.state.round ?? 1;
  const check = ctx.state.check;
  const review = await stepReview(ctx, round);
  if (stopIfCancelled(ctx)) return;
  // Keep the last tree that passed the Check (the published fix for a correct
  // solution overwritten by a later round).
  if (check && check.status === 0) saveBest(ctx, round);
  nextPhaseAfterReview(ctx, check, review);
}

async function phaseRepair(ctx: RunCtx): Promise<void> {
  const repairs = ctx.state.repairs ?? 0;
  const repairIndex = repairs + 1;
  const before = ctx.run.ledger.read("changes.diff") ?? "";
  const feedback = ctx.state.feedback;
  if (feedback) {
    ctx.state.feedback = undefined;
    ctx.run.ledger.saveState(ctx.state);
  }
  await stepRepair(ctx, repairIndex, feedback);
  ensureHeadNote(ctx);
  if (stopIfCancelled(ctx)) return;
  const after = computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel).diff;
  // The counters, the step record and the next phase are persisted in one
  // atomic state write: a crash replays the repair turn at worst, it never
  // double-counts a repair or skips its Check.
  ctx.state.repairs = repairIndex;
  ctx.state.round = (ctx.state.round ?? 1) + 1;
  if (after === before) {
    ctx.state.phase = "finalize";
    ctx.run.ledger.record(ctx.state, {
      step: "repair",
      round: ctx.state.round,
      status: "skipped",
      note: "no progress: the repair changed nothing; stopping the loop",
    });
    return;
  }
  setPhase(ctx, "test");
}

async function phaseFinalize(ctx: RunCtx): Promise<void> {
  if (ctx.state.finalized) {
    // Never observed from this code path (finalized is persisted together
    // with phase "test"); if a state says otherwise, run the Check and review
    // rather than skipping to the judge.
    setPhase(ctx, "test");
    return;
  }
  await stepFinalize(ctx, ctx.state.round ?? 1);
  ensureHeadNote(ctx);
  if (stopIfCancelled(ctx)) return;
  // `finalized` and the round are persisted together with phase "test" in one
  // write: a crash replays the finalize turn at worst; it cannot skip the
  // Check and review that follow.
  ctx.state.finalized = true;
  ctx.state.round = (ctx.state.round ?? 1) + 1;
  setPhase(ctx, "test");
}

async function phaseJudge(ctx: RunCtx): Promise<void> {
  const check = ctx.state.check ?? { kind: "judge", status: 3 as CheckStatus, round: ctx.state.round ?? 1 };
  const repaired = (ctx.state.repairs ?? 0) > 0 || Boolean(ctx.state.finalized);
  const deliverable = computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel).changed.length > 0;
  if (shouldRunJudge(ctx, check, repaired, deliverable)) await stepJudge(ctx);
  if (stopIfCancelled(ctx)) return;
  setPhase(ctx, "verify");
}

async function phaseVerify(ctx: RunCtx): Promise<void> {
  const r = await stepVerify(ctx, ctx.state.round ?? 1);
  if (r.cancelled || isCancelled(ctx)) return; // cancelled, not done: never mark the phase done
  setPhase(ctx, "done");
}

const PHASE_HANDLERS: Record<Phase, (ctx: RunCtx) => Promise<void>> = {
  plan: phasePlan,
  baseline: phaseBaseline,
  reproduce: phaseReproduce,
  ideate: phaseIdeate,
  solve: phaseSolve,
  test: phaseTest,
  review: phaseReview,
  repair: phaseRepair,
  finalize: phaseFinalize,
  judge: phaseJudge,
  verify: phaseVerify,
  done: async () => {},
};

async function drive(ctx: RunCtx): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const phase = ctx.state.phase ?? "plan";
    if (phase === "done") {
      if (ctx.state.status === "running" || ctx.state.status === "stalled") {
        ctx.state.status = "done";
        ctx.run.ledger.saveState(ctx.state);
      }
      return;
    }
    if (isCancelled(ctx)) {
      markCancelled(ctx);
      return;
    }
    const handler = PHASE_HANDLERS[phase];
    if (!handler) throw new Error(`unknown phase: ${phase}`);
    await handler(ctx);
  }
  throw new Error("the run did not settle: too many phase transitions");
}

// ---- ownership: one run mutates the working tree at a time -----------------

type ExecOutcome = "ok" | "cancelled" | "failed";

// Own a run's execution: register its abort controller (so team_cancel can
// abort it even while it waits for the tree), persist the running marker,
// acquire the working-tree lock, wire the caller's signal, run fn, and release
// everything. Registration happens inside one try/finally, so any failure —
// including the very first state write — releases ownership. The result fn
// computes is returned while the lock is still held, so a concurrent run
// cannot change the tree between the last step and the reported file list.
async function runOwned<T>(
  ctx: RunCtx,
  fn: () => Promise<T>,
  settle?: (outcome: ExecOutcome, value: T | undefined) => T
): Promise<{ outcome: ExecOutcome; value?: T }> {
  const root = resolve(ctx.env.cwd, ctx.env.runsDirRel);
  const key = runKey(ctx.env.cwd, ctx.run.id);
  const active: ActiveRun = { controller: new AbortController(), sessions: new Set() };
  ctx.active = active;
  activeRuns.set(key, active);
  const onEnvAbort = (): void => active.controller.abort();
  if (ctx.env.signal) {
    if (ctx.env.signal.aborted) active.controller.abort();
    else ctx.env.signal.addEventListener("abort", onEnvAbort, { once: true });
  }
  // Another process cannot abort this controller directly: it writes a cancel
  // request into the run folder, and this watcher notices it.
  const cancelWatch = setInterval(() => {
    try {
      if (ctx.run.ledger.exists("cancel-request")) active.controller.abort();
    } catch {}
  }, 100);
  if (typeof (cancelWatch as { unref?: () => void }).unref === "function") (cancelWatch as unknown as { unref: () => void }).unref();
  const cleanupActive = (): void => {
    clearInterval(cancelWatch);
    if (activeRuns.get(key) === active) activeRuns.delete(key);
    if (ctx.env.signal) ctx.env.signal.removeEventListener("abort", onEnvAbort);
    ctx.active = undefined;
  };
  // Late terminal correction and final change capture run HERE, while the
  // working-tree lock is still held: the settle callback is evaluated before
  // the finally below releases the lock, so a waiting run cannot change the
  // tree before the cancelled/failed result is built.
  const finishWith = (outcome: ExecOutcome, value?: T): { outcome: ExecOutcome; value?: T } => {
    if (outcome !== "ok" && settle) value = settle(outcome, value);
    return { outcome, value };
  };
  let lock: WorktreeLock | undefined;
  try {
    // Mark the run as executing before it waits for the tree: a run waiting on
    // the lock (even a manual step on a previously finished run) is nonterminal,
    // so a remote cancel writes its request instead of skipping a "done" run.
    if (!isCancelled(ctx)) {
      ctx.state.status = "running";
      ctx.state.error = undefined;
      ctx.run.ledger.saveState(ctx.state);
    }
    try {
      await say(ctx, "team-solve: waiting for the working tree", `run ${ctx.run.id}`);
      lock = await acquireWorktreeLock(root, ctx.run.id, {
        signal: signalFor(ctx),
        timeoutMs: ctx.env.lockTimeoutMs ?? 0,
        onWait: (h) => say(ctx, "team-solve: waiting for the working tree", h ? `held by run ${h.run} (pid ${h.pid})` : undefined),
      });
    } catch (e) {
      if (e instanceof LockCancelledError || active.controller.signal.aborted) {
        ctx.state.phase = ctx.state.phase ?? "plan";
        markCancelled(ctx, "cancelled while waiting for the working tree lock");
        return finishWith("cancelled", undefined);
      }
      const msg = errMsg(e);
      ctx.state.status = "failed";
      ctx.state.verdict = "FAIL";
      ctx.state.error = msg;
      ctx.run.ledger.record(ctx.state, { step: "lock", status: "failed", note: msg });
      return finishWith("failed", undefined);
    }
    // Another process may have advanced (or cancelled) the run while this one
    // waited for the tree: reload, then honour a cancellation that arrived
    // during the wait instead of overwriting it with "running".
    reloadState(ctx);
    if (active.controller.signal.aborted || ctx.env.signal?.aborted || cancelRequested(ctx) || ctx.state.status === "cancelled") {
      markCancelled(ctx, "cancelled while waiting for the working tree");
      return finishWith("cancelled", undefined);
    }
    if (ctx.state.status !== "running" || ctx.state.error !== undefined) {
      ctx.state.status = "running";
      ctx.state.error = undefined;
      ctx.run.ledger.saveState(ctx.state);
    }
    let outcome: ExecOutcome = "ok";
    let value: T | undefined;
    try {
      value = await fn();
    } catch (e) {
      const msg = errMsg(e);
      ctx.state.status = "failed";
      ctx.state.verdict = "FAIL";
      ctx.state.error = msg;
      ctx.run.ledger.record(ctx.state, { step: "error", status: "failed", note: msg });
      outcome = "failed";
      value = undefined;
    }
    // A cancellation that arrives after the body finished (even after it
    // committed done/PASS) wins; the durable request is checked too.
    if (outcome === "ok" && (active.controller.signal.aborted || ctx.env.signal?.aborted || cancelRequested(ctx))) {
      outcome = "cancelled";
    }
    return finishWith(outcome, value);
  } catch (e) {
    // A failure before/around the guarded block (e.g. the pre-wait state write):
    // still release ownership in the finally below and report the run failed.
    const msg = errMsg(e);
    try {
      ctx.state.status = "failed";
      ctx.state.verdict = "FAIL";
      ctx.state.error = msg;
      ctx.run.ledger.record(ctx.state, { step: "error", status: "failed", note: msg });
    } catch {}
    return finishWith("failed", undefined);
  } finally {
    cleanupActive();
    if (lock) lock.release();
  }
}

// ---- public entry points ---------------------------------------------------

export interface SolveInput {
  task: string;
  check?: string;
  scope?: string[];
  rounds?: number;
  directFirst?: boolean;
}

export interface SolveResult {
  run: string;
  runRel: string;
  dir: string;
  verdict: "PASS" | "FAIL";
  status: RunState["status"];
  rounds: number;
  check?: { kind: string; status: CheckStatus; round: number };
  review?: Verdict;
  judge?: Verdict;
  files: string[];
  cost?: number;
  cancelled: boolean;
  report: string;
}

function clampRounds(n: number): number {
  return Math.min(MAX_ROUNDS, Math.max(0, Math.round(n)));
}

function tail(text: string, chars: number): string {
  return text.length <= chars ? text : `...${text.slice(-chars)}`;
}

function head(text: string, chars: number): string {
  return text.length <= chars ? text : `${text.slice(0, chars)}\n[... truncated ...]`;
}

export function buildReport(ctx: RunCtx, files: string[], cancelled: boolean): string {
  const s = ctx.state;
  const lines: string[] = [];
  const verdict = s.verdict ?? "FAIL";
  lines.push(`team-solve ${cancelled ? "CANCELLED" : verdict} — run ${s.id}`);
  lines.push(`Run folder: ${ctx.runRel}/`);
  if (s.phase && s.phase !== "done") lines.push(`Stopped at: ${s.phase} (steps: ${s.repairs ?? 0}/${ctx.options.rounds} repairs, round ${s.round ?? 0})`);
  if (s.check) {
    const cs = s.check.status === 0 ? "passed" : s.check.status === 1 ? "FAILED" : "nothing to run (judge decides)";
    lines.push(`Check: ${s.check.kind}, ${cs} (round ${s.check.round})`);
  }
  lines.push(`Review: ${s.review ?? "not run"}${s.judge && s.judge !== "none" ? `; Judge: ${s.judge}` : ""}`);
  if (s.keptBest) lines.push("Kept: the last tree that passed the Check was put back at the end.");
  lines.push(files.length > 0 ? `Files changed: ${files.join(", ")}` : "Files changed: none");
  const sessions = new Set(s.steps.map((x) => x.sessionID).filter((x): x is string => Boolean(x))).size;
  const cost = s.totalCost ? `; cost $${s.totalCost.toFixed(4)}` : "";
  lines.push(`Role sessions: ${sessions}${cost}`);
  if (cancelled) return lines.join("\n");

  const review = ctx.run.ledger.read("review.md") ?? "";
  const judge = ctx.run.ledger.read("verdict.md") ?? "";
  const checkLog = ctx.run.ledger.read(`round-${s.check?.round ?? 0}-check.log`) ?? ctx.run.ledger.read("test-output.log") ?? "";
  if (verdict === "FAIL" || s.review === "FAIL") {
    if (review) lines.push("", "Review:", head(review.trim(), 1500));
    if (judge) lines.push("", "Judge:", head(judge.trim(), 1000));
    if (s.check?.status === 1) lines.push("", "Check (tail):", tail(checkLog.trim(), 1200));
  } else if (s.review && s.review !== "PASS") {
    if (judge) lines.push("", "Judge:", head(judge.trim(), 1000));
  }
  if (s.error) lines.push("", `Error: ${s.error}`);
  return lines.join("\n");
}

// Terminal status rule: a cancelled run is cancelled and FAIL, whatever
// verdict it had committed before the cancellation arrived; a failed run keeps
// failed; otherwise the run is done. Every finished run has a verdict.
export function terminalStatus(state: RunState, cancelled: boolean): void {
  if (cancelled) {
    state.status = "cancelled";
    state.verdict = "FAIL";
    // a cancelled run is never left at phase done: resume re-verifies
    if (state.phase === "done") state.phase = "verify";
  } else if (state.status !== "failed" && state.status !== "cancelled") {
    state.status = "done";
  }
  if (state.status === "failed" || state.status === "cancelled" || state.verdict === undefined) {
    state.verdict = "FAIL";
  }
}

function finish(ctx: RunCtx, cancelled: boolean): SolveResult {
  const s = ctx.state;
  const changed = safeChanged(ctx);
  terminalStatus(s, cancelled);
  ctx.run.ledger.saveState(s);
  return {
    run: s.id,
    runRel: ctx.runRel,
    dir: ctx.runDir,
    verdict: s.verdict ?? "FAIL",
    status: s.status,
    rounds: s.check?.round ?? 0,
    check: s.check,
    review: s.review,
    judge: s.judge,
    files: changed,
    cost: s.totalCost,
    cancelled: s.status === "cancelled",
    report: buildReport(ctx, changed, s.status === "cancelled"),
  };
}

export async function solveTask(env: TeamEnv, input: SolveInput): Promise<SolveResult> {
  const options: TeamSolveOptions = {
    ...env.options,
    ...(input.rounds !== undefined ? { rounds: clampRounds(input.rounds) } : {}),
    ...(input.directFirst !== undefined ? { directFirst: input.directFirst } : {}),
  };
  const run = createRun({
    cwd: env.cwd,
    runsDirRel: env.runsDirRel,
    prompt: input.task,
    options,
    now: env.now?.(),
    capture: false,
  });
  const ctx = makeCtx(env, options, run);
  if (input.check?.trim() || input.scope?.length) {
    ctx.state.overrides = {
      ...(input.check?.trim() ? { check: input.check.trim() } : {}),
      ...(input.scope && input.scope.length > 0 ? { scope: input.scope } : {}),
    };
    ctx.run.ledger.saveState(ctx.state);
  }
  const settleSolve = (outcome: ExecOutcome, value?: SolveResult): SolveResult => {
    if (outcome === "cancelled") {
      if (value && value.cancelled) return value;
      if (ctx.state.status !== "cancelled") markCancelled(ctx, "cancelled as the run finished");
      return finish(ctx, true);
    }
    return value ?? finish(ctx, false);
  };
  const owned = await runOwned(
    ctx,
    async () => {
      captureBase(env.cwd, ctx.runDir, env.runsDirRel);
      await drive(ctx);
      return finish(ctx, isCancelled(ctx));
    },
    settleSolve
  );
  return owned.value ?? finish(ctx, false);
}

// ---- single steps on an existing run --------------------------------------

export type StepName =
  | "plan"
  | "reproduce"
  | "ideate"
  | "solve"
  | "review"
  | "repair"
  | "finalize"
  | "judge"
  | "verify"
  | "resume";

export const STEP_NAMES: StepName[] = [
  "plan",
  "reproduce",
  "ideate",
  "solve",
  "review",
  "repair",
  "finalize",
  "judge",
  "verify",
  "resume",
];

// A run that is not active here but says "running" is stale (the process that
// owned it crashed or was restarted): mark it so status tells the truth and
// resume can pick it up.
export function reconcileStale(cwd: string, runsDirRel: string): void {
  const root = resolve(cwd, runsDirRel);
  const holder = lockHolder(root);
  for (const id of listRuns(cwd, runsDirRel)) {
    if (activeRuns.has(runKey(cwd, id))) continue;
    try {
      const run = openRun(cwd, runsDirRel, id);
      if (run.state.status !== "running") continue;
      if (holder && holder.run === id) continue;
      run.state.status = "stalled";
      run.ledger.record(run.state, {
        step: "reconcile",
        status: "skipped",
        note: "no active execution found for a running run; resume with team_run step resume",
      });
    } catch {}
  }
}

export async function resumeRun(env: TeamEnv, runId: string): Promise<{ ok: boolean; report: string }> {
  if (!isValidRunId(runId)) throw new Error(`invalid run id: ${runId}`);
  reconcileStale(env.cwd, env.runsDirRel);
  const run = openRun(env.cwd, env.runsDirRel, runId);
  if (activeRuns.has(runKey(env.cwd, runId))) {
    return { ok: false, report: `Run ${runId} is already active in this process.` };
  }
  if (run.state.phase === "done") {
    // "done" is successful only when the status and verdict agree; a run
    // whose phase is done but which failed or was cancelled has nothing to
    // resume and must not report the stale verdict as a success.
    const consistent = run.state.status === "done" && run.state.verdict === "PASS";
    const report =
      run.state.status === "done"
        ? `Run ${runId} is already done.\n${statusReport(env.cwd, env.runsDirRel, runId)}`
        : `Run ${runId} is at phase done but ${run.state.status} (verdict ${run.state.verdict ?? "none"}): nothing to resume. Run a manual step (for example verify) to re-check it.\n${statusReport(env.cwd, env.runsDirRel, runId)}`;
    return { ok: consistent, report };
  }
  const ctx = makeCtx(env, { ...env.options, ...run.state.options }, run);
  // Starting a new execution retires the old verdict until verify commits a new one.
  ctx.state.verdict = undefined;
  // Resuming is an explicit new execution: a cancel request from before does
  // not apply, and a cancelled status becomes resumable again.
  run.ledger.remove("cancel-request");
  if (run.state.status === "cancelled") {
    run.state.status = "stalled";
    run.ledger.saveState(run.state);
  }
  const settleResume = (outcome: ExecOutcome, value?: SolveResult): SolveResult => {
    if (outcome === "cancelled") {
      if (value && value.cancelled) return value;
      if (ctx.state.status !== "cancelled") markCancelled(ctx, "cancelled as the run finished");
      return finish(ctx, true);
    }
    return value ?? finish(ctx, false);
  };
  const owned = await runOwned(
    ctx,
    async () => {
      if (!snapshotReady(ctx.runDir)) captureBase(env.cwd, ctx.runDir, env.runsDirRel);
      ctx.run.ledger.record(ctx.state, {
        step: "resume",
        status: "ok",
        note: `resuming from phase ${ctx.state.phase ?? "plan"}`,
      });
      await drive(ctx);
      return finish(ctx, isCancelled(ctx));
    },
    settleResume
  );
  const finished = owned.value ?? finish(ctx, false);
  return { ok: finished.verdict === "PASS" && !finished.cancelled, report: finished.report };
}

export async function runStep(
  env: TeamEnv,
  input: { run: string; step: StepName; feedback?: string }
): Promise<{ ok: boolean; report: string }> {
  if (!STEP_NAMES.includes(input.step)) throw new Error(`unknown step: ${String(input.step)}`);
  if (input.step === "resume") return resumeRun(env, input.run);
  const run = openRun(env.cwd, env.runsDirRel, input.run);
  if (activeRuns.has(runKey(env.cwd, run.id))) throw new Error(`run ${run.id} is already active in this process`);
  const ctx = makeCtx(env, { ...env.options, ...run.state.options }, run);
  const feedback = input.feedback?.trim() || undefined;
  // Manual work retires the old verdict until verify commits a new one.
  ctx.state.verdict = undefined;
  let ok = false;
  let note = "";
  // An explicit manual step is a new execution: a previous cancel request
  // does not apply to it.
  run.ledger.remove("cancel-request");
  if (run.state.status === "cancelled") {
    run.state.status = "stalled";
    run.ledger.saveState(run.state);
  }
  type StepValue = { ok: boolean; note: string; report: string };
  const settleStep = (outcome: ExecOutcome, value: StepValue | undefined): StepValue => {
    if (outcome === "cancelled") {
      // body-handled cancellation keeps its own report
      if (value && ctx.state.status === "cancelled") return { ...value, ok: false };
      // the body may have committed its final state before cancellation arrived:
      // apply and persist cancelled/FAIL and rebuild from that state (under lock)
      if (ctx.state.status !== "cancelled") markCancelled(ctx, "cancelled as the step finished");
      const files = safeChanged(ctx);
      return { ok: false, note: value?.note ?? note, report: `cancelled as the step finished\n${buildReport(ctx, files, true)}` };
    }
    const files = safeChanged(ctx);
    return { ok: false, note, report: `${note}\n${buildReport(ctx, files, ctx.state.status === "cancelled")}` };
  };
  const owned = await runOwned(ctx, async () => {
    reloadState(ctx);
    if (feedback) {
      ctx.run.ledger.append("notes.md", `\n## Feedback\n\n${feedback}\n`);
      ctx.state.feedback = feedback;
      ctx.run.ledger.saveState(ctx.state);
    }
    const round = ctx.state.round ?? 0;
    switch (input.step) {
      case "plan": {
        const planned = await stepPlan(ctx);
        if (stopIfCancelled(ctx)) {
          note = "cancelled after the planner turn";
          ok = false;
          break;
        }
        stepSettle(ctx);
        if (run.state.overrides) ctx.run.ledger.saveState(ctx.state);
        const taskMd = ctx.run.ledger.read("task.md") ?? "";
        const wantsRepro = parseCheck(taskMd, { hasSamples: hasSampleTests(ctx.env.cwd) }).wantsRepro;
        const base = await runBaseline({
          cwd: ctx.env.cwd,
          runDir: ctx.runDir,
          taskMd,
          timeoutMs: ctx.options.checkTimeoutMs,
          signal: signalFor(ctx),
          keepTree: wantsRepro,
        });
        removeCleanTree(ctx.env.cwd, ctx.runDir);
        ctx.run.ledger.record(ctx.state, {
          step: "plan",
          status: planned ? "ok" : "failed",
          note: planned
            ? "the planner filled task.md, plan.md and notes.md"
            : "the planner's files did not meet the targets; settle filled what it could",
        });
        ok = planned;
        note = planned
          ? "the planner filled task.md, plan.md and notes.md"
          : "the planner's files did not meet the targets; settle filled what it could";
        afterBaselinePhase(ctx);
        break;
      }
      case "reproduce": {
        const treePath = join(ctx.runDir, "baseline-tree");
        const base = (ctx.run.ledger.read("base.txt") ?? "").trim();
        let clean: string | null = existsSync(treePath) ? treePath : null;
        if (!clean && base) clean = createCleanTree(ctx.env.cwd, ctx.runDir, base);
        let reproduced = false;
        try {
          reproduced = await stepReproduce(ctx);
        } finally {
          removeCleanTree(ctx.env.cwd, ctx.runDir);
        }
        if (stopIfCancelled(ctx)) {
          note = "cancelled after the reproducer turn";
          ok = false;
          break;
        }
        ok = reproduced;
        note = reproduced ? "the reproduction was written and proven on the clean tree" : "no proven reproduction was produced";
        break;
      }
      case "ideate": {
        stepContext(ctx);
        const r = await stepIdeate(ctx);
        if (stopIfCancelled(ctx)) {
          note = "cancelled after the ideation turns";
          ok = false;
          break;
        }
        ctx.state.round = Math.max(1, round);
        ok = r.architecture || r.implementation;
        note = `architecture ideator: ${r.architecture ? "ok" : "failed"}; implementation ideator: ${r.implementation ? "ok" : "failed"} (proposal-architecture.md, proposal-implementation.md)`;
        setPhase(ctx, "solve");
        break;
      }
      case "solve": {
        const r = Math.max(1, round);
        ctx.state.round = r;
        const solved = await stepSolve(ctx, { direct: false, afterFailedDirect: false, round: r, feedback });
        if (isCancelled(ctx)) {
          markCancelled(ctx, "cancelled after the solver turn, before the Check");
          note = "cancelled: the Check did not run";
          ok = false;
          break;
        }
        const chk = await stepTest(ctx, r);
        note = `solver: ${solved ? "targets met" : "did not meet its targets"}; Check: ${chk.kind} ${chk.status === 0 ? "passed" : chk.status === 1 ? "FAILED" : "nothing to run"}`;
        ok = solved;
        nextPhaseAfterTest(ctx, r, chk);
        break;
      }
      case "review": {
        const r = Math.max(1, round);
        const v = await stepReview(ctx, r, feedback);
        if (stopIfCancelled(ctx)) {
          note = "cancelled during the review turn";
          ok = false;
          break;
        }
        note = `review verdict: ${v}`;
        const check = ctx.state.check;
        if (v !== "FAIL" && check?.status === 0) saveBest(ctx, r);
        ok = v === "PASS";
        nextPhaseAfterReview(ctx, check, v);
        break;
      }
      case "repair": {
        const repairs = ctx.state.repairs ?? 0;
        const repaired = await stepRepair(ctx, repairs + 1, feedback);
        ensureHeadNote(ctx);
        if (isCancelled(ctx)) {
          markCancelled(ctx, "cancelled after the repairer turn, before the Check");
          note = "cancelled: the Check did not run";
          ok = false;
          break;
        }
        ctx.state.repairs = repairs + 1;
        const r = Math.max(1, round) + 1;
        ctx.state.round = r;
        const chk = await stepTest(ctx, r);
        note = `repairer: ${repaired ? "targets met" : "did not meet its targets"}; Check: ${chk.kind} ${chk.status === 0 ? "passed" : chk.status === 1 ? "FAILED" : "nothing to run"}`;
        ok = repaired;
        setPhase(ctx, "review");
        break;
      }
      case "finalize": {
        if (!ctx.state.finalized) {
          const finalOk = await stepFinalize(ctx, Math.max(1, round));
          ensureHeadNote(ctx);
          if (isCancelled(ctx)) {
            markCancelled(ctx, "cancelled after the finalize turn, before the Check");
            note = "cancelled: the Check did not run";
            ok = false;
            break;
          }
          ctx.state.finalized = true;
          if (!finalOk) note = "finalize turn did not complete cleanly; ";
        }
        const r = Math.max(1, round) + 1;
        ctx.state.round = r;
        const chk = await stepTest(ctx, r);
        note = `${note}finalize turn done; Check: ${chk.kind} ${chk.status === 0 ? "passed" : chk.status === 1 ? "FAILED" : "nothing to run"}`;
        ok = chk.status === 0;
        setPhase(ctx, "review");
        break;
      }
      case "judge": {
        const v = await stepJudge(ctx);
        if (stopIfCancelled(ctx)) {
          note = "cancelled during the judge turn";
          ok = false;
          break;
        }
        note = `judge verdict: ${v}`;
        ok = v === "PASS";
        setPhase(ctx, "verify");
        break;
      }
      case "verify": {
        const r = await stepVerify(ctx, Math.max(1, round));
        if (r.cancelled || isCancelled(ctx)) {
          note = "cancelled during verify: no verdict, no restore";
          ok = false;
          break;
        }
        note = `verdict: ${r.verdict}${r.keptBest ? " (best passing tree put back)" : ""}`;
        ok = r.verdict === "PASS";
        setPhase(ctx, "done");
        break;
      }
      default:
        throw new Error(`unknown step: ${String((input as { step?: unknown }).step)}`);
    }
    // A manual step that did not reach the verdict leaves the run resumable,
    // not done: its old verdict no longer applies. A cancelled or failed
    // execution keeps its terminal status and verdict.
    if (ctx.state.status === "cancelled" || ctx.state.status === "failed") {
      // keep terminal state as persisted by markCancelled / the error path
    } else if (ctx.state.phase === "done") {
      ctx.state.status = "done";
      ctx.run.ledger.saveState(ctx.state);
    } else {
      ctx.state.verdict = undefined;
      ctx.state.status = "stalled";
      ctx.run.ledger.saveState(ctx.state);
    }
    const files = safeChanged(ctx);
    return { ok, note, report: `${note}\n${buildReport(ctx, files, ctx.state.status === "cancelled")}` };
  }, settleStep);
  if (owned.value) return { ok: owned.outcome === "ok" ? owned.value.ok : false, report: owned.value.report };
  const files = safeChanged(ctx);
  return { ok: false, report: `${note}\n${buildReport(ctx, files, ctx.state.status === "cancelled")}` };
}

export function statusReport(cwd: string, runsDirRel: string, runId?: string): string {
  reconcileStale(cwd, runsDirRel);
  if (!runId) {
    const runs = listRuns(cwd, runsDirRel);
    if (runs.length === 0) return "No team-solve runs in this project yet.";
    const lines = [`team-solve runs (newest first):`];
    for (const id of runs.slice(0, 10)) {
      try {
        const s = openRun(cwd, runsDirRel, id).state;
        const c = s.check ? `Check ${s.check.kind} ${s.check.status === 0 ? "passed" : s.check.status === 1 ? "FAILED" : "none"}` : "no Check yet";
        const tail = s.status === "stalled" ? `; stalled at ${s.phase ?? "?"} — resume with team_run step resume` : "";
        lines.push(`- ${id}: ${s.verdict ?? s.status} (${c}; review ${s.review ?? "n/a"}; judge ${s.judge ?? "n/a"})${s.status === "stalled" ? " [stalled]" : ""}${tail}`);
      } catch {
        lines.push(`- ${id}: (unreadable state)`);
      }
    }
    return lines.join("\n");
  }
  const run = openRun(cwd, runsDirRel, runId);
  const s = run.state;
  const lines: string[] = [];
  lines.push(`Run ${s.id} — ${s.verdict ?? s.status}`);
  lines.push(`Status: ${s.status}${s.phase ? `; next phase: ${s.phase}` : ""}`);
  if (s.status === "stalled") lines.push("Resume with team_run({ step: \"resume\" }).");
  lines.push(`Task: ${s.prompt.split(/\r?\n/)[0].slice(0, 200)}`);
  lines.push(`Folder: ${runsDirRel}/${s.id}/`);
  if (s.check) lines.push(`Last Check: ${s.check.kind}, status ${s.check.status === 3 ? "none" : s.check.status} (round ${s.check.round})`);
  lines.push(`Review: ${s.review ?? "not run"}; Judge: ${s.judge ?? "not run"}`);
  if (s.best) lines.push(`Best passing tree: round ${s.best.round} (${s.best.files} files)`);
  if (s.keptBest) lines.push("Kept: the best passing tree was put back at verify.");
  lines.push(`Options: rounds=${s.options.rounds}, directFirst=${s.options.directFirst}; repairs ${s.repairs ?? 0}/${s.options.rounds}, round ${s.round ?? 0}`);
  if (s.totalCost) lines.push(`Cost so far: $${s.totalCost.toFixed(4)}`);
  lines.push("Steps:");
  for (const st of s.steps) {
    const r = st.round !== undefined ? ` r${st.round}` : "";
    const cost = st.cost ? ` $${st.cost.toFixed(4)}` : "";
    lines.push(`- ${st.step}${r}: ${st.status}${st.note ? ` — ${st.note}` : ""}${cost}`);
  }
  return lines.join("\n");
}

export async function cancelRun(env: TeamEnv, runId?: string): Promise<string> {
  if (runId && !isValidRunId(runId)) throw new Error(`invalid run id: ${runId}`);
  const ids = runId ? [runId] : listRuns(env.cwd, env.runsDirRel);
  const root = resolve(env.cwd, env.runsDirRel);
  const holder = lockHolder(root);
  let aborted = 0;
  let interrupted = 0;
  let requested = 0;
  let marked = 0;
  for (const id of ids) {
    let run: Run | undefined;
    try {
      run = openRun(env.cwd, env.runsDirRel, id);
    } catch {}
    const a = activeRuns.get(runKey(env.cwd, id));
    if (a) {
      // Active in this process (even a manual step whose persisted status has
      // not flipped to running yet): write the durable request, abort, interrupt.
      if (run) {
        try {
          run.ledger.write("cancel-request", `${new Date().toISOString()} local\n`);
          requested++;
        } catch {}
      }
      if (!a.controller.signal.aborted) {
        a.controller.abort();
        aborted++;
      }
      for (const sid of [...a.sessions]) {
        await env.runtime.interrupt(sid);
        interrupted++;
      }
      continue;
    }
    if (!run) continue;
    if (run.state.status === "done" || run.state.status === "cancelled") continue;
    // Every nonterminal target gets a durable request, whether it holds the
    // lock, waits behind another run, or is stalled: the process that owns it
    // (if any) watches this file and aborts.
    try {
      run.ledger.write("cancel-request", `${new Date().toISOString()} ${holder?.run === id ? "remote" : "detached"}\n`);
      requested++;
    } catch {}
    if (holder?.run === id) continue; // a live process owns it; its watcher handles it
    // No live lock holder for this run: mark it cancelled now too; the request
    // stays until a resume/manual step consumes it.
    run.state.status = "cancelled";
    run.state.verdict = "FAIL";
    run.ledger.record(run.state, {
      step: "cancel",
      status: "cancelled",
      note: "cancelled from chat (request written; no live lock holder)",
    });
    marked++;
  }
  const parts: string[] = [];
  if (aborted > 0) parts.push(`aborted ${aborted} active run(s)`);
  if (interrupted > 0) parts.push(`interrupted ${interrupted} active role session(s)`);
  if (requested > 0) parts.push(`left a cancel request for ${requested} run(s)`);
  if (marked > 0) parts.push(`marked ${marked} inactive run(s) cancelled`);
  return parts.length > 0 ? `${parts.join("; ")}${runId ? ` of run ${runId}` : ""}.` : "No active role sessions to interrupt.";
}

export function roleInstructions(roleId: RoleId | "architect"): string {
  if (roleId === "architect") return ARCHITECT_INSTRUCTIONS;
  switch (roleId) {
    case "planner":
      return PLANNER_INSTRUCTIONS;
    case "ideator-architecture":
      return IDEATOR_ARCHITECTURE_INSTRUCTIONS;
    case "ideator-implementation":
      return IDEATOR_IMPLEMENTATION_INSTRUCTIONS;
    case "solver":
      return SOLVER_INSTRUCTIONS;
    case "reviewer-architecture":
      return REVIEWER_ARCHITECTURE_INSTRUCTIONS;
    case "reviewer-implementation":
      return REVIEWER_IMPLEMENTATION_INSTRUCTIONS;
    case "repairer":
      return REPAIRER_INSTRUCTIONS;
    case "judge":
      return JUDGE_INSTRUCTIONS;
    case "reproducer":
      return REPRODUCER_INSTRUCTIONS;
  }
}
