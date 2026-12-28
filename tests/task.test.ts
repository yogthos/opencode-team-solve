// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { parseCheck, parseTask, renderPromptBody, renderTask, settleTask, validateTask } from "../src/team/task.js";

const PROMPT = `Fix the failing test in pkg/auth.

## Acceptance

go test ./pkg/auth/... passes.`;

const SETTLED = `# Task

## Prompt

Fix the failing test in pkg/auth.

### Acceptance

go test ./pkg/auth/... passes.

## Deliverable

changes to this tree

## Check

\`go test ./pkg/auth/...\`

## Scope

\`pkg/auth/\`

## Done when

The auth test passes.
`;

describe("renderPromptBody / renderTask", () => {
  it("demotes the prompt's own ## headings so they do not read as task sections", () => {
    expect(renderPromptBody(PROMPT)).toBe(
      "Fix the failing test in pkg/auth.\n\n### Acceptance\n\ngo test ./pkg/auth/... passes."
    );
  });

  it("fills the template's Prompt section and leaves placeholders in the rest", () => {
    const task = renderTask(PROMPT);
    expect(task).toContain("## Prompt\n\nFix the failing test in pkg/auth.\n\n### Acceptance");
    expect(task).toContain("## Deliverable");
    expect(task).toContain("## Check");
    expect(task).toContain("## Scope");
    expect(task).toContain("## Done when");
  });
});

describe("parseTask", () => {
  it("reads every section of a settled task", () => {
    const t = parseTask(SETTLED);
    expect(t.deliverable).toBe("changes to this tree");
    expect(t.check).toBe("`go test ./pkg/auth/...`");
    expect(t.scope).toBe("`pkg/auth/`");
    expect(t.doneWhen).toBe("The auth test passes.");
    expect(t.prompt).toBe(renderPromptBody(PROMPT));
  });
});

describe("validateTask (the plan step's target)", () => {
  const ok = { taskMd: SETTLED, prompt: PROMPT, planMd: "# Plan\n\nsteps", notesExists: true };

  it("passes a settled task, a plan and a notes file", () => {
    expect(validateTask(ok)).toEqual([]);
  });

  it("names each unfilled section", () => {
    const raw = renderTask(PROMPT);
    const problems = validateTask({ ...ok, taskMd: raw });
    expect(problems.join("\n")).toContain("Deliverable");
    expect(problems.join("\n")).toContain("Check");
    expect(problems.join("\n")).toContain("Scope");
    expect(problems.join("\n")).toContain("Done when");
  });

  it("rejects a Check that names neither a command nor samples/judge/reproduce", () => {
    const bad = SETTLED.replace("`go test ./pkg/auth/...`", "looks fine to me");
    expect(validateTask({ ...ok, taskMd: bad }).join("\n")).toMatch(/Check names no command/);
  });

  it("accepts samples, judge and reproduce as Check kinds", () => {
    for (const kind of ["samples", "judge", "reproduce"]) {
      const md = SETTLED.replace("`go test ./pkg/auth/...`", kind);
      expect(validateTask({ ...ok, taskMd: md })).toEqual([]);
    }
  });

  it("rejects edits to the Prompt section", () => {
    const edited = SETTLED.replace("Fix the failing test in pkg/auth.", "Fix something else.");
    expect(validateTask({ ...ok, taskMd: edited }).join("\n")).toMatch(/Prompt section was changed/);
  });

  it("requires a non-empty plan.md and a notes.md", () => {
    expect(validateTask({ ...ok, planMd: "  \n" }).join("\n")).toMatch(/plan\.md/);
    expect(validateTask({ ...ok, notesExists: false }).join("\n")).toMatch(/notes\.md/);
  });
});

describe("settleTask", () => {
  it("fills a missing Deliverable, Check and Scope from the prompt and the tree", () => {
    const raw = `# Task

## Prompt

${renderPromptBody(PROMPT)}

## Deliverable

<!-- plan: what the run leaves -->

## Check

<!-- plan: one command in backticks -->

## Scope

<!-- plan: files -->

## Done when

<!-- plan: what is checked -->
`;
    const { taskMd, filled } = settleTask({
      taskMd: raw,
      prompt: "Make it pass. Check: `npm test` passes in pkg/auth/.",
      existingPaths: (p) => p === "pkg/auth",
    });
    expect(filled).toEqual(["Deliverable", "Check", "Scope", "Done when"]);
    const t = parseTask(taskMd);
    expect(t.deliverable).toBe("changes to this tree");
    expect(t.check).toBe("`npm test`");
    expect(t.scope).toBe("`pkg/auth`");
    expect(t.doneWhen).toBe("The Prompt is done as written.");
  });

  it("falls back to judge when the prompt names no check, and to . when it names no existing path", () => {
    const raw = renderTask("Rewrite the paragraph in answer.md");
    const { taskMd } = settleTask({ taskMd: raw, prompt: "Rewrite the paragraph in answer.md", existingPaths: () => false });
    expect(parseTask(taskMd).check).toBe("judge");
    expect(parseTask(taskMd).scope).toBe("`.`");
  });

  it("leaves a filled section alone", () => {
    const { taskMd, filled } = settleTask({ taskMd: SETTLED, prompt: PROMPT, existingPaths: () => false });
    expect(filled).toEqual([]);
    expect(parseTask(taskMd).check).toBe("`go test ./pkg/auth/...`");
    expect(parseTask(taskMd).scope).toBe("`pkg/auth/`");
  });
});

describe("parseCheck", () => {
  it("reads the first backticked command as the Check", () => {
    const md = SETTLED.replace("`go test ./pkg/auth/...`", "`go test ./...` (or `make check`)");
    expect(parseCheck(md, { hasSamples: false })).toEqual({ kind: "command", command: "go test ./...", wantsRepro: false });
  });

  it("reads samples and judge as words, whatever they quote after", () => {
    expect(parseCheck(SETTLED.replace("`go test ./pkg/auth/...`", "samples"), { hasSamples: true }).kind).toBe("samples");
    expect(parseCheck(SETTLED.replace("`go test ./pkg/auth/...`", "judge"), { hasSamples: true }).kind).toBe("judge");
    // samples named with no tests/N.in present has nothing to run: the judge decides
    expect(parseCheck(SETTLED.replace("`go test ./pkg/auth/...`", "samples"), { hasSamples: false }).kind).toBe("judge");
  });

  it("prefers samples when the task says so and tests/*.in exist", () => {
    expect(parseCheck(SETTLED.replace("`go test ./pkg/auth/...`", "samples"), { hasSamples: true })).toEqual({
      kind: "samples",
      command: undefined,
      wantsRepro: false,
    });
  });

  it("falls back to samples for an empty Check when tests/*.in exist", () => {
    expect(parseCheck(SETTLED.replace("`go test ./pkg/auth/...`", "run it"), { hasSamples: true }).kind).toBe("samples");
    expect(parseCheck(SETTLED.replace("`go test ./pkg/auth/...`", "run it"), { hasSamples: false }).kind).toBe("judge");
  });

  it("does not treat a leading samples/judge word as a command", () => {
    expect(parseCheck(SETTLED.replace("`go test ./pkg/auth/...`", "samples `./run-samples`"), { hasSamples: true }).kind).toBe("samples");
    expect(parseCheck(SETTLED.replace("`go test ./pkg/auth/...`", "judge `./whatever`"), { hasSamples: true }).kind).toBe("judge");
  });

  it("notes a reproduce keyword outside backticks", () => {
    const md = SETTLED.replace("`go test ./pkg/auth/...`", "`go test ./...` and the reproduce script");
    expect(parseCheck(md, { hasSamples: false }).wantsRepro).toBe(true);
  });
});
