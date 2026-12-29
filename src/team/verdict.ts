// SPDX-License-Identifier: MIT
// The review's and the judge's verdict read the deterministic way: PASS, FAIL
// or none, from the first `verdict:` line in the first ten. A call that
// narrates instead of answering ("Let me inspect the diff…") gave no verdict:
// none, which is not a FAIL. An explicit `verdict: none` stops the scan there,
// so a combined review file can hold both reviewers' replies.

export type Verdict = "PASS" | "FAIL" | "none";

export function parseVerdict(text: string): Verdict {
  if (!text) return "none";
  const lines = text.split(/\r?\n/).slice(0, 10);
  for (const raw of lines) {
    const cleaned = raw.replace(/[*`_]/g, "").trim();
    const m = /^verdict:\s*(PASS|FAIL|NONE)\b/i.exec(cleaned);
    if (m) {
      const word = m[1].toUpperCase();
      return word === "NONE" ? "none" : (word as Verdict);
    }
  }
  return "none";
}
