// SPDX-License-Identifier: MIT
// task.md, the run's contract: the Prompt untouched, plus what the planner
// settled — Deliverable, Check, Scope, Done when. Every later role works from
// this file. A section the planner left out or got wrong is filled safely so a
// run never stops on its plan.

import { firstNonEmptyLine, replaceSections, section } from "./texts.js";

export const TASK_TEMPLATE = `# Task

## Prompt

@@PROMPT@@

## Deliverable

<!-- plan: what the run leaves. "changes to this tree", or the new files by name (solution.py, answer.md, …) -->

## Check

<!-- plan: one command in backticks that exits 0 when the work is right (\`go test ./...\`, \`npm test\`, \`make check\`); the word samples when tests/N.in and tests/N.out are here; the word judge when nothing can be run -->

## Scope

<!-- plan: the files and directories the work may touch; everything else stays as it is -->

## Done when

<!-- plan: what the reviewers and the judge check, one line each -->
`;

export interface ParsedTask {
  prompt: string;
  deliverable: string;
  check: string;
  scope: string;
  doneWhen: string;
}

export interface CheckSpec {
  kind: "command" | "samples" | "judge";
  command?: string;
  wantsRepro: boolean;
}

export function renderPromptBody(prompt: string): string {
  return prompt
    .split(/\r?\n/)
    .map((line) => (/^## /.test(line) ? `#${line}` : line))
    .join("\n")
    .replace(/^\s+|\s+$/g, "");
}

export function renderTask(prompt: string): string {
  return TASK_TEMPLATE.replace("@@PROMPT@@", renderPromptBody(prompt));
}

export function parseTask(taskMd: string): ParsedTask {
  return {
    prompt: section(taskMd, "Prompt"),
    deliverable: section(taskMd, "Deliverable"),
    check: section(taskMd, "Check"),
    scope: section(taskMd, "Scope"),
    doneWhen: section(taskMd, "Done when"),
  };
}

const backticked = /`([^`]*)`/g;

export function tickedSpans(text: string): string[] {
  return [...text.matchAll(backticked)].map((m) => m[1].trim()).filter(Boolean);
}

export function parseCheck(taskMd: string, opts: { hasSamples: boolean }): CheckSpec {
  const body = section(taskMd, "Check");
  const noTicks = body.replace(/`[^`]*`/g, "");
  const wantsRepro = /\breproduce\b/.test(noTicks);
  const firstWord =
    firstNonEmptyLine(body)
      ?.replace(/[^A-Za-z]+/g, " ")
      .trim()
      .toLowerCase()
      .split(/\s+/)[0] ?? "";
  const firstTick = tickedSpans(body)[0] ?? "";
  let command = ["samples", "judge", "reproduce"].includes(firstTick) ? "" : firstTick;
  if (firstWord === "samples" || firstWord === "judge") command = "";
  if (command) return { kind: "command", command, wantsRepro };
  if (firstWord !== "judge" && opts.hasSamples && !/\bjudge\b/.test(noTicks)) {
    return { kind: "samples", command: undefined, wantsRepro };
  }
  return { kind: "judge", command: undefined, wantsRepro };
}

// The plan step's target (done.sh plan): the sections filled in, a Check and a
// Scope the harness can read, the Prompt as given, plan.md and notes.md there.
export function validateTask(opts: {
  taskMd: string;
  prompt: string;
  planMd: string;
  notesExists: boolean;
}): string[] {
  const problems: string[] = [];
  const t = parseTask(opts.taskMd);
  for (const name of ["Deliverable", "Check", "Scope", "Done when"] as const) {
    const key = name === "Done when" ? "doneWhen" : (name.toLowerCase() as "deliverable" | "check" | "scope");
    if (!t[key]) problems.push(`task.md: the ${name} section is not filled in`);
  }
  const checkTicked = tickedSpans(t.check).length > 0;
  const checkKind = /\b(samples|judge|reproduce)\b/.test(t.check);
  if (t.check && !checkTicked && !checkKind) {
    problems.push("task.md: Check names no command in backticks, nor samples, nor judge, nor reproduce");
  }
  if (t.scope && tickedSpans(t.scope).length === 0) {
    problems.push("task.md: Scope names no file or directory in backticks");
  }
  if (t.prompt !== renderPromptBody(opts.prompt)) {
    problems.push("task.md: the Prompt section was changed; put it back as prompt.md has it");
  }
  if (!opts.planMd.trim()) problems.push("plan.md is missing or empty");
  if (!opts.notesExists) problems.push("notes.md is missing");
  return problems;
}

function commandFromPrompt(prompt: string): string {
  for (const line of prompt.split(/\r?\n/)) {
    const at = line.indexOf("Check:");
    if (at < 0) continue;
    let s = line.slice(at + 6).replace(/^[ \t]+/, "");
    if (s.startsWith("`")) s = s.slice(1);
    const m = /`?[ \t]+(passes|exits 0)([^A-Za-z0-9_]|$)/.exec(s);
    if (!m) continue;
    const c = s.slice(0, m.index).replace(/^[ \t]+/, "");
    if (c && !c.includes("`")) return c;
  }
  return "";
}

function scopeFromPrompt(prompt: string, existingPaths: (p: string) => boolean): string[] {
  const tokens = prompt.match(/[A-Za-z0-9_./-]+\/[A-Za-z0-9_./-]+|[A-Za-z0-9_-]+\.[A-Za-z0-9_]{1,5}/g) ?? [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    const p = raw.replace(/[.,:;)]+$/, "").replace(/\/+$/, "");
    if (p && existingPaths(p)) seen.add(p);
  }
  return [...seen];
}

export function settleTask(opts: {
  taskMd: string;
  prompt: string;
  existingPaths: (p: string) => boolean;
}): { taskMd: string; filled: string[] } {
  const t = parseTask(opts.taskMd);
  const updates: Record<string, string> = {};
  const filled: string[] = [];

  if (!t.deliverable) {
    updates["Deliverable"] = "changes to this tree";
    filled.push("Deliverable");
  }
  const firstWord = (firstNonEmptyLine(t.check) ?? "")
    .replace(/[`*]/g, "")
    .trim()
    .toLowerCase()
    .split(/\s+/)[0];
  if (
    tickedSpans(t.check).length === 0 &&
    !["samples", "judge", "reproduce"].includes(firstWord ?? "")
  ) {
    const cmd = commandFromPrompt(opts.prompt);
    updates["Check"] = cmd ? `\`${cmd}\`` : "judge";
    filled.push("Check");
  }
  if (tickedSpans(t.scope).length === 0) {
    const paths = scopeFromPrompt(opts.prompt, opts.existingPaths);
    updates["Scope"] = paths.length > 0 ? paths.map((p) => `\`${p}\``).join("\n") : "`.`";
    filled.push("Scope");
  }
  if (!t.doneWhen) {
    updates["Done when"] = "The Prompt is done as written.";
    filled.push("Done when");
  }
  if (filled.length === 0) return { taskMd: opts.taskMd, filled };
  return { taskMd: replaceSections(opts.taskMd, updates), filled };
}
