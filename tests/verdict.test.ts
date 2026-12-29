// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { parseVerdict } from "../src/team/verdict.js";

describe("parseVerdict", () => {
  it("reads a plain verdict on the first line", () => {
    expect(parseVerdict("verdict: PASS\nfindings: none")).toBe("PASS");
    expect(parseVerdict("verdict: FAIL\nmissing the rule")).toBe("FAIL");
  });

  it("ignores markdown emphasis and case", () => {
    expect(parseVerdict("**verdict: PASS**")).toBe("PASS");
    expect(parseVerdict("Verdict: fail")).toBe("FAIL");
    expect(parseVerdict("`verdict: PASS`")).toBe("PASS");
    expect(parseVerdict("_verdict: FAIL_")).toBe("FAIL");
  });

  it("accepts leading blank lines before the verdict", () => {
    expect(parseVerdict("\n\n  verdict: PASS\nok")).toBe("PASS");
  });

  it("stops at an explicit verdict: none, even when a later line says PASS", () => {
    expect(parseVerdict("verdict: none\n# Architecture review\nverdict: PASS")).toBe("none");
    expect(parseVerdict("Verdict: NONE")).toBe("none");
  });

  it("returns none when the call narrates instead of answering", () => {
    expect(parseVerdict("Let me inspect the diff first.")).toBe("none");
    expect(parseVerdict("Looking at the change:\n- seems fine\n- tests pass")).toBe("none");
  });

  it("tolerates narration before a verdict line within the first ten lines", () => {
    expect(parseVerdict("Let me inspect the diff first.\nverdict: PASS")).toBe("PASS");
  });

  it("returns none when the verdict is past the first ten lines", () => {
    const late = Array.from({ length: 10 }, () => "reason").join("\n") + "\nverdict: PASS";
    expect(parseVerdict(late)).toBe("none");
  });

  it("returns none for empty or missing text", () => {
    expect(parseVerdict("")).toBe("none");
    expect(parseVerdict("   \n")).toBe("none");
  });

  it("requires a colon and one of the two words", () => {
    expect(parseVerdict("verdict PASS")).toBe("none");
    expect(parseVerdict("verdict: MAYBE")).toBe("none");
    expect(parseVerdict("the verdict: PASS is mine")).toBe("none");
  });
});
