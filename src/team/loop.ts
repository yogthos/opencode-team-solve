// SPDX-License-Identifier: MIT
// The loop: plan → settle → baseline → ideate (A ‖ B) → solve → check →
// (review → repair → check)* → judge → verify. The decisions and the Check
// are harness logic; the roles are fresh model contexts. Guards: the round
// budget, a repair that changes nothing stops the loop, the best passing tree
// is kept, and a failed final Check is never reported as done.

import { copyFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runBaseline, runCheck, type CheckRun, type CheckStatus } from "./check.js";
import { gatherContext } from "./context.js";
import { createRun, listRuns, openRun, type Run, type RunState } from "./ledger.js";
import { MAX_ROUNDS, parseModelRef, type ModelRef, type TeamSolveOptions } from "./options.js";
import {
  ARCHITECT_INSTRUCTIONS,
  IDEATOR_A_INSTRUCTIONS,
  IDEATOR_B_INSTRUCTIONS,
  JUDGE_INSTRUCTIONS,
  PLANNER_INSTRUCTIONS,
  REPAIRER_INSTRUCTIONS,
  REVIEWER_INSTRUCTIONS,
  SOLVER_INSTRUCTIONS,
  judgeUserMessage,
  ideateUserMessage,
  planUserMessage,
  repairUserMessage,
  reviewUserMessage,
  solveUserMessage,
} from "./prompts.js";
import { ROLES, type RoleId } from "./roles.js";
import type { RoleRuntime } from "./runtime.js";
import { scopeReport } from "./scope.js";
import { computeChanges, ensureHead, restorePatch, savePatch, trackedAtBase } from "./snapshot.js";
import { parseTask, renderPromptBody, renderTask, settleTask, validateTask } from "./task.js";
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
}

interface RunCtx {
  env: TeamEnv;
  options: TeamSolveOptions;
  run: Run;
  state: RunState;
  runDir: string;
  runRel: string;
  model?: ModelRef;
}

const activeSessions = new Map<string, Set<string>>();

function track(runId: string, sessionID: string, on: boolean): void {
  let set = activeSessions.get(runId);
  if (!set) {
    set = new Set();
    activeSessions.set(runId, set);
  }
  if (on) set.add(sessionID);
  else set.delete(sessionID);
}

export function activeSessionIds(runId: string): string[] {
  return [...(activeSessions.get(runId) ?? [])];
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

function ensureHeadNote(ctx: RunCtx): void {
  const note = ensureHead(ctx.env.cwd, ctx.runDir);
  if (note) ctx.run.ledger.record(ctx.state, { step: "scope", status: "ok", note });
}

function statusOf(raw: string | undefined): CheckStatus {
  const s = (raw ?? "").trim();
  return s === "0" ? 0 : s === "1" ? 1 : 3;
}

// ---- agent steps -----------------------------------------------------------

async function runAgent(
  ctx: RunCtx,
  roleId: RoleId,
  step: string,
  round: number | undefined,
  prompt: string,
  target: (reply: string) => string[],
  opts?: { maxNudges?: number }
): Promise<{ ok: boolean; sessionID?: string; text: string; problems: string[] }> {
  const role = ROLES[roleId];
  const where = round !== undefined ? ` (round ${round})` : "";
  const title = `team-solve ${ctx.run.id}: ${role.title}${round !== undefined ? ` r${round}` : ""}`;
  await say(ctx, `team-solve: ${role.title}${where}`, `run ${ctx.run.id}`);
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
    return { ok: false, text: "", problems: [note] };
  }
  track(ctx.run.id, sessionID, true);
  try {
    let reply;
    try {
      reply = await ctx.env.runtime.send(sessionID, prompt);
    } catch (e) {
      const note = `the ${role.agentId} session failed: ${errMsg(e)}`;
      ctx.run.ledger.record(ctx.state, { step, round, role: role.agentId, status: "failed", sessionID, note });
      return { ok: false, sessionID, text: "", problems: [note] };
    }
    let problems = target(reply.text);
    let nudges = 0;
    const maxNudges = opts?.maxNudges ?? 2;
    while (problems.length > 0 && nudges < maxNudges && reply.outcome !== "interrupted") {
      nudges++;
      await say(ctx, `team-solve: ${role.title}${where} — not done yet`, problems.join("; "));
      reply = await ctx.env.runtime.send(
        sessionID,
        `not done: ${problems.join("; ")}.\nFix what is missing and finish now.`
      );
      problems = target(reply.text);
    }
    const ok = problems.length === 0 && reply.outcome !== "interrupted";
    ctx.run.ledger.record(ctx.state, {
      step,
      round,
      role: role.agentId,
      status: ok ? "ok" : "failed",
      durationMs: reply.durationMs,
      cost: reply.cost,
      tokens: reply.tokens,
      sessionID,
      note: problems.length > 0 ? problems.join("; ") : reply.error,
    });
    return { ok, sessionID, text: reply.text, problems };
  } finally {
    track(ctx.run.id, sessionID, false);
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
function stepSettle(ctx: RunCtx, overrides?: { check?: string; scope?: string[] }): void {
  const prompt = ctx.run.ledger.read("prompt.md") ?? ctx.state.prompt;
  let taskMd = ctx.run.ledger.read("task.md") ?? renderTask(prompt);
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

function stepBaseline(ctx: RunCtx): void {
  const taskMd = ctx.run.ledger.read("task.md") ?? "";
  const r = runBaseline({
    cwd: ctx.env.cwd,
    runDir: ctx.runDir,
    taskMd,
    timeoutMs: ctx.options.checkTimeoutMs,
  });
  if (!r) {
    ctx.run.ledger.record(ctx.state, { step: "baseline", status: "skipped", note: "not in git: no clean copy to run the Check on" });
    return;
  }
  const note =
    r.status === 0
      ? "the Check passes on the tree as found"
      : r.status === 3
        ? "nothing to run"
        : "the Check FAILS before any change: the judge decides";
  ctx.run.ledger.record(ctx.state, { step: "baseline", status: "ok", note });
  ctx.run.ledger.write("baseline-note.txt", `${note}\n`);
}

function stepContext(ctx: RunCtx): void {
  const taskMd = ctx.run.ledger.read("task.md") ?? "";
  const planMd = ctx.run.ledger.read("plan.md") ?? "";
  gatherContext({ cwd: ctx.env.cwd, runDir: ctx.runDir, taskMd, planMd, excludeRel: ctx.env.runsDirRel });
}

async function stepIdeate(ctx: RunCtx): Promise<{ a: boolean; b: boolean }> {
  const context = ctx.run.ledger.read("context.md") ?? "";
  const ask = (which: "a" | "b") => (text: string) =>
    text.trim().length > 0 ? [] : ["your reply was empty: answer with the proposal alone, in markdown, five lines at least"];
  const [a, b] = await Promise.all([
    runAgent(ctx, "ideator-a", "ideate-a", undefined, ideateUserMessage(context, "a"), ask("a"), { maxNudges: 1 }),
    runAgent(ctx, "ideator-b", "ideate-b", undefined, ideateUserMessage(context, "b"), ask("b"), { maxNudges: 1 }),
  ]);
  if (a.text.trim()) ctx.run.ledger.write("proposal-a.md", `${a.text.trim()}\n`);
  if (b.text.trim()) ctx.run.ledger.write("proposal-b.md", `${b.text.trim()}\n`);
  return { a: a.ok, b: b.ok };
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
  let msg = solveUserMessage(ctx.runRel, { direct: opts.direct, afterFailedDirect: opts.afterFailedDirect });
  if (opts.feedback) msg += `\n\nThe person added this to the chat:\n${opts.feedback}`;
  const r = await runAgent(ctx, "solver", "solve", opts.round, msg, () => solveProblems(ctx));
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

// ---- harness steps ---------------------------------------------------------

function runCheckStep(ctx: RunCtx, round: number, stepName: string): CheckRun {
  ensureHeadNote(ctx);
  const taskMd = ctx.run.ledger.read("task.md") ?? "";
  const changed = computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel).changed;
  const task = parseTask(taskMd);
  const r = runCheck({
    cwd: ctx.env.cwd,
    runDir: ctx.runDir,
    taskMd,
    timeoutMs: ctx.options.checkTimeoutMs,
    changed,
    scopeSection: task.scope,
    isTrackedAtBase: (p) => trackedAtBase(ctx.env.cwd, ctx.runDir, p),
    exists: (p) => existsSync(join(ctx.env.cwd, p)),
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
  const outcome = r.status === 0 ? "passed" : r.status === 1 ? "FAILED" : "nothing to run";
  ctx.run.ledger.record(ctx.state, {
    step: stepName,
    round,
    status: r.status === 1 ? "failed" : "ok",
    note: `${r.kind}: ${outcome}`,
  });
  return r;
}

async function stepTest(ctx: RunCtx, round: number, stepName = "test"): Promise<CheckRun> {
  await say(ctx, `team-solve: Check${stepName === "test" ? ` (round ${round})` : ` (${stepName})`}`);
  return runCheckStep(ctx, round, stepName);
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
  const r = await runAgent(ctx, "reviewer", "review", round, msg, (text) =>
    parseVerdict(text) === "none"
      ? ["your reply must start with the line `verdict: PASS` or `verdict: FAIL`, then the findings"]
      : []
  );
  const verdict = parseVerdict(r.text);
  ctx.run.ledger.write("review.md", r.text);
  ctx.state.review = verdict;
  ctx.run.ledger.saveState(ctx.state);
  return verdict;
}

async function stepJudge(ctx: RunCtx): Promise<Verdict> {
  const taskMd = ctx.run.ledger.read("task.md") ?? "";
  const ch = computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel);
  const kind = (ctx.run.ledger.read("check-kind.txt") ?? "judge").trim();
  let msg = judgeUserMessage({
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
  const verdict = parseVerdict(r.text);
  ctx.run.ledger.write("verdict.md", r.text);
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

function shouldRunJudge(ctx: RunCtx, check: CheckRun, repaired: boolean): boolean {
  const kind = (ctx.run.ledger.read("check-kind.txt") ?? check.kind).trim();
  if (kind === "samples") return false;
  if (check.status === 0 && !repaired && (ctx.state.review ?? "none") === "PASS") return false;
  return true;
}

async function stepVerify(ctx: RunCtx, round: number): Promise<{ verdict: "PASS" | "FAIL"; check: CheckRun; keptBest: boolean }> {
  await say(ctx, "team-solve: verify");
  let final = runCheckStep(ctx, round, "verify");
  let review: Verdict = ctx.state.review ?? "none";
  let judge: Verdict = ctx.state.judge ?? "none";
  let keptBest = false;
  const best = ctx.state.best;
  if (final.status === 1 && best && best.round !== round) {
    if (restorePatch(ctx.env.cwd, ctx.runDir, "best", ctx.env.runsDirRel)) {
      keptBest = true;
      ctx.run.ledger.record(ctx.state, {
        step: "keep",
        status: "ok",
        note: `the final tree failed the Check; put back the round ${best.round} work that passed it (best.patch)`,
      });
      final = runCheckStep(ctx, best.round, "recheck");
      review = best.review ?? "none";
      if (judge !== "none") judge = await stepJudge(ctx);
    }
  }
  let verdict: "PASS" | "FAIL";
  if (final.status === 1) verdict = "FAIL";
  else if (judge === "FAIL") verdict = "FAIL";
  else if (judge === "PASS") verdict = "PASS";
  else verdict = final.status === 0 && review !== "FAIL" ? "PASS" : "FAIL";
  ctx.state.verdict = verdict;
  ctx.state.keptBest = keptBest;
  ctx.run.ledger.saveState(ctx.state);
  ctx.run.ledger.write("verdict-line.txt", `verdict: ${verdict}\n`);
  ctx.run.ledger.record(ctx.state, { step: "verify", status: verdict === "PASS" ? "ok" : "failed", note: `verdict: ${verdict}` });
  return { verdict, check: final, keptBest };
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
  if (s.check) {
    const cs = s.check.status === 0 ? "passed" : s.check.status === 1 ? "FAILED" : "nothing to run (judge decides)";
    lines.push(`Check: ${s.check.kind}, ${cs} (round ${s.check.round})`);
  }
  lines.push(`Review: ${s.review ?? "not run"}${s.judge && s.judge !== "none" ? `; Judge: ${s.judge}` : ""}`);
  if (s.keptBest) lines.push("Kept: the last tree that passed the Check was put back at the end.");
  lines.push(files.length > 0 ? `Files changed: ${files.join(", ")}` : "Files changed: none");
  const turns = s.steps.filter((x) => x.role).length;
  const cost = s.totalCost ? `; cost $${s.totalCost.toFixed(4)}` : "";
  lines.push(`Role turns: ${turns}${cost}`);
  if (cancelled) return lines.join("\n");

  const review = ctx.run.ledger.read("review.md") ?? "";
  const judge = ctx.run.ledger.read("verdict.md") ?? "";
  const checkLog = ctx.run.ledger.read(`round-${s.check?.round ?? 0}-check.log`) ?? ctx.run.ledger.read("test-output.log") ?? "";
  if (verdict === "FAIL" || s.review === "FAIL") {
    if (review) lines.push("", "Reviewer:", head(review.trim(), 1500));
    if (judge) lines.push("", "Judge:", head(judge.trim(), 1000));
    if (s.check?.status === 1) lines.push("", "Check (tail):", tail(checkLog.trim(), 1200));
  } else if (s.review && s.review !== "PASS") {
    if (judge) lines.push("", "Judge:", head(judge.trim(), 1000));
  }
  if (s.error) lines.push("", `Error: ${s.error}`);
  return lines.join("\n");
}

function finish(ctx: RunCtx, cancelled: boolean): SolveResult {
  const changed = computeChanges(ctx.env.cwd, ctx.runDir, ctx.env.runsDirRel).changed.map((c) => c.path);
  ctx.state.status = cancelled ? "cancelled" : "done";
  ctx.run.ledger.saveState(ctx.state);
  return {
    run: ctx.state.id,
    runRel: ctx.runRel,
    dir: ctx.runDir,
    verdict: ctx.state.verdict ?? "FAIL",
    status: ctx.state.status,
    rounds: ctx.state.check?.round ?? 0,
    check: ctx.state.check,
    review: ctx.state.review,
    judge: ctx.state.judge,
    files: changed,
    cost: ctx.state.totalCost,
    cancelled,
    report: buildReport(ctx, changed, cancelled),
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
  });
  const ctx = makeCtx(env, options, run);
  let cancelled = false;
  try {
    await stepPlan(ctx);
    stepSettle(ctx, { check: input.check, scope: input.scope });
    stepBaseline(ctx);

    let round = 0;
    let check: CheckRun | undefined;
    let repaired = false;
    if (options.directFirst) {
      await stepSolve(ctx, { direct: true, afterFailedDirect: false, round: 0 });
      check = await stepTest(ctx, 0);
    }
    const teamPath = !check || (check.status !== 0 && check.status !== 3);
    if (teamPath) {
      stepContext(ctx);
      await stepIdeate(ctx);
      await stepSolve(ctx, {
        direct: false,
        afterFailedDirect: Boolean(options.directFirst),
        round: 1,
      });
      round = 1;
      check = await stepTest(ctx, round);
    }
    if (!check) throw new Error("internal: no Check ran");

    for (;;) {
      if (env.signal?.aborted) {
        cancelled = true;
        break;
      }
      await stepReview(ctx, round);
      // Keep the last tree that passed the Check (the published fix for a
      // correct solution overwritten by a later round).
      if (check.status === 0) saveBest(ctx, round);
      const passed = check.status === 0 || check.status === 3;
      if (passed && ctx.state.review !== "FAIL") break;
      if (round >= options.rounds) break;
      const before = ctx.run.ledger.read("changes.diff") ?? "";
      await stepRepair(ctx, round);
      ensureHeadNote(ctx);
      const after = computeChanges(env.cwd, ctx.runDir, env.runsDirRel).diff;
      round += 1;
      repaired = true;
      if (after === before) {
        ctx.run.ledger.record(ctx.state, {
          step: "repair",
          round,
          status: "skipped",
          note: "no progress: the repair changed nothing; stopping the loop",
        });
        break;
      }
      check = await stepTest(ctx, round);
    }

    if (!cancelled) {
      if (env.signal?.aborted) cancelled = true;
    }
    if (!cancelled) {
      if (shouldRunJudge(ctx, check, repaired)) await stepJudge(ctx);
      await stepVerify(ctx, round);
    }
    ctx.state.check = ctx.state.check ?? { kind: check.kind, status: check.status, round };
    if (cancelled) {
      ctx.state.verdict = "FAIL";
      ctx.state.status = "cancelled";
      ctx.run.ledger.record(ctx.state, { step: "cancel", status: "cancelled", note: "cancelled before verify" });
    }
    return finish(ctx, cancelled);
  } catch (e) {
    ctx.state.status = "failed";
    ctx.state.verdict = ctx.state.verdict ?? "FAIL";
    ctx.state.error = errMsg(e);
    ctx.run.ledger.record(ctx.state, { step: "error", status: "failed", note: errMsg(e) });
    ctx.run.ledger.saveState(ctx.state);
    return finish(ctx, false);
  }
}

// ---- single steps on an existing run --------------------------------------

export type StepName = "plan" | "ideate" | "solve" | "review" | "repair" | "judge" | "verify";

export async function runStep(
  env: TeamEnv,
  input: { run: string; step: StepName; feedback?: string }
): Promise<{ ok: boolean; report: string }> {
  const run = openRun(env.cwd, env.runsDirRel, input.run);
  const ctx = makeCtx(env, { ...env.options, ...run.state.options }, run);
  const round = ctx.state.check?.round ?? 0;
  const feedback = input.feedback?.trim() || undefined;
  if (feedback) {
    ctx.run.ledger.append("notes.md", `\n## Feedback\n\n${feedback}\n`);
  }
  let note = "";
  switch (input.step) {
    case "plan": {
      const ok = await stepPlan(ctx);
      stepSettle(ctx);
      stepBaseline(ctx);
      note = ok ? "the planner filled task.md, plan.md and notes.md" : "the planner's files did not meet the targets; settle filled what it could";
      break;
    }
    case "ideate": {
      stepContext(ctx);
      const r = await stepIdeate(ctx);
      note = `ideator A: ${r.a ? "ok" : "failed"}; ideator B: ${r.b ? "ok" : "failed"} (proposal-a.md, proposal-b.md)`;
      break;
    }
    case "solve": {
      const ok = await stepSolve(ctx, { direct: false, afterFailedDirect: false, round: round + 1, feedback });
      const chk = await stepTest(ctx, round + 1);
      note = `solver: ${ok ? "targets met" : "did not change the tree"}; Check: ${chk.kind} ${chk.status === 0 ? "passed" : chk.status === 1 ? "FAILED" : "nothing to run"}`;
      break;
    }
    case "review": {
      const v = await stepReview(ctx, Math.max(1, round), feedback);
      note = `reviewer verdict: ${v}`;
      if (v !== "FAIL" && ctx.state.check?.status === 0) saveBest(ctx, Math.max(1, round));
      break;
    }
    case "repair": {
      const ok = await stepRepair(ctx, Math.max(1, round), feedback);
      const chk = await stepTest(ctx, round + 1);
      note = `repairer: ${ok ? "targets met" : "did not meet its targets"}; Check: ${chk.kind} ${chk.status === 0 ? "passed" : chk.status === 1 ? "FAILED" : "nothing to run"}`;
      break;
    }
    case "judge": {
      const v = await stepJudge(ctx);
      note = `judge verdict: ${v}`;
      break;
    }
    case "verify": {
      const r = await stepVerify(ctx, round);
      ctx.state.status = "done";
      ctx.run.ledger.saveState(ctx.state);
      note = `verdict: ${r.verdict}${r.keptBest ? " (best passing tree put back)" : ""}`;
      break;
    }
    default:
      throw new Error(`unknown step: ${String((input as { step?: unknown }).step)}`);
  }
  const files = computeChanges(env.cwd, ctx.runDir, env.runsDirRel).changed.map((c) => c.path);
  return { ok: ctx.state.status !== "failed", report: `${note}\n${buildReport(ctx, files, false)}` };
}

export function statusReport(cwd: string, runsDirRel: string, runId?: string): string {
  if (!runId) {
    const runs = listRuns(cwd, runsDirRel);
    if (runs.length === 0) return "No team-solve runs in this project yet.";
    const lines = [`team-solve runs (newest first):`];
    for (const id of runs.slice(0, 10)) {
      try {
        const s = openRun(cwd, runsDirRel, id).state;
        const c = s.check ? `Check ${s.check.kind} ${s.check.status === 0 ? "passed" : s.check.status === 1 ? "FAILED" : "none"}` : "no Check yet";
        lines.push(`- ${id}: ${s.verdict ?? s.status} (${c}; review ${s.review ?? "n/a"}; judge ${s.judge ?? "n/a"})`);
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
  lines.push(`Task: ${s.prompt.split(/\r?\n/)[0].slice(0, 200)}`);
  lines.push(`Folder: ${runsDirRel}/${s.id}/`);
  if (s.check) lines.push(`Last Check: ${s.check.kind}, status ${s.check.status === 3 ? "none" : s.check.status} (round ${s.check.round})`);
  lines.push(`Review: ${s.review ?? "not run"}; Judge: ${s.judge ?? "not run"}`);
  if (s.best) lines.push(`Best passing tree: round ${s.best.round} (${s.best.files} files)`);
  if (s.keptBest) lines.push("Kept: the best passing tree was put back at verify.");
  lines.push(`Options: rounds=${s.options.rounds}, directFirst=${s.options.directFirst}`);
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
  const ids = runId ? [runId] : [...activeSessions.keys()];
  let n = 0;
  for (const id of ids) {
    for (const sid of activeSessionIds(id)) {
      await env.runtime.interrupt(sid);
      n++;
    }
  }
  if (runId) {
    try {
      const run = openRun(env.cwd, env.runsDirRel, runId);
      if (run.state.status === "running") {
        run.state.status = "cancelled";
        run.ledger.record(run.state, { step: "cancel", status: "cancelled", note: `cancelled from chat (${n} active role session(s) interrupted)` });
      }
    } catch {}
  }
  return n > 0 ? `Interrupted ${n} active role session(s)${runId ? ` of run ${runId}` : ""}.` : "No active role sessions to interrupt.";
}

export function roleInstructions(roleId: RoleId | "architect"): string {
  if (roleId === "architect") return ARCHITECT_INSTRUCTIONS;
  switch (roleId) {
    case "planner":
      return PLANNER_INSTRUCTIONS;
    case "ideator-a":
      return IDEATOR_A_INSTRUCTIONS;
    case "ideator-b":
      return IDEATOR_B_INSTRUCTIONS;
    case "solver":
      return SOLVER_INSTRUCTIONS;
    case "reviewer":
      return REVIEWER_INSTRUCTIONS;
    case "repairer":
      return REPAIRER_INSTRUCTIONS;
    case "judge":
      return JUDGE_INSTRUCTIONS;
  }
}
