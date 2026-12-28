// SPDX-License-Identifier: MIT
// The review's and the judge's verdict read the deterministic way: PASS, FAIL
// or none, from the first `verdict:` line in the first ten. A call that
// narrates instead of answering ("Let me inspect the diff…") gave no verdict:
// none, which is not a FAIL.

export type Verdict = "PASS" | "FAIL" | "none";

export function parseVerdict(text: string): Verdict {
  if (!text) return "none";
  const lines = text.split(/\r?\n/).slice(0, 10);
  for (const raw of lines) {
    const cleaned = raw.replace(/[*`_]/g, "").trim();
    const m = /^verdict:\s*(PASS|FAIL)\b/i.exec(cleaned);
    if (m) return m[1].toUpperCase() as Verdict;
  }
  return "none";
}
