// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { firstNonEmptyLine, replaceSections, section, sections } from "../src/team/texts.js";

const DOC = `# Task

## Prompt

Fix the thing.

### Notes inside prompt

Do not split me.

## Deliverable

<!-- plan: what the run leaves -->

changes to this tree

## Check

\`npm test\`

## Done when

It works.
`;

describe("section", () => {
  it("reads the body under a ## heading up to the next ## heading", () => {
    expect(section(DOC, "Prompt")).toBe("Fix the thing.\n\n### Notes inside prompt\n\nDo not split me.");
    expect(section(DOC, "Done when")).toBe("It works.");
  });

  it("drops HTML comment lines and trims blank edges", () => {
    expect(section(DOC, "Deliverable")).toBe("changes to this tree");
  });

  it("returns empty for a missing or unfilled section", () => {
    expect(section(DOC, "Nope")).toBe("");
    expect(section("## Check\n\n<!-- only a comment -->\n", "Check")).toBe("");
  });

  it("does not treat ### subheadings as section ends", () => {
    expect(section(DOC, "Prompt")).toContain("Do not split me.");
  });
});

describe("sections", () => {
  it("lists every ## section by name", () => {
    expect(Object.keys(sections(DOC))).toEqual(["Prompt", "Deliverable", "Check", "Done when"]);
  });
});

describe("firstNonEmptyLine", () => {
  it("skips blank lines", () => {
    expect(firstNonEmptyLine("\n \nhello\nworld")).toBe("hello");
    expect(firstNonEmptyLine("   ")).toBeNull();
  });
});

describe("replaceSections", () => {
  it("replaces only the named sections and keeps the rest verbatim", () => {
    const out = replaceSections(DOC, { Check: "`go test ./...`", Deliverable: "the fix" });
    expect(section(out, "Check")).toBe("`go test ./...`");
    expect(section(out, "Deliverable")).toBe("the fix");
    expect(section(out, "Prompt")).toBe("Fix the thing.\n\n### Notes inside prompt\n\nDo not split me.");
    expect(out.startsWith("# Task\n\n## Prompt\n")).toBe(true);
  });
});
