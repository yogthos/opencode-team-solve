// SPDX-License-Identifier: MIT
// Markdown section helpers for the task ledger: a section is the body under
// `## <name>` up to the next `## ` heading. HTML comment lines (the template's
// placeholders) and blank edges are dropped; `### ` subheadings stay inside.

const HEADING = /^##[ \t]+(.*?)[ \t]*$/;
const COMMENT = /^[ \t]*<!--.*-->[ \t]*$/;

function isBlank(line: string): boolean {
  return /^[ \t\r]*$/.test(line);
}

function trimEdges(lines: string[]): string[] {
  let s = 0;
  let e = lines.length;
  while (s < e && (isBlank(lines[s]) || COMMENT.test(lines[s]))) s++;
  while (e > s && isBlank(lines[e - 1])) e--;
  return lines.slice(s, e);
}

export function sectionLines(text: string, name: string): string[] {
  const out: string[] = [];
  let inside = false;
  let found = false;
  for (const line of text.split(/\r?\n/)) {
    const m = HEADING.exec(line);
    if (m) {
      const heading = m[1].trim();
      if (inside) break;
      if (heading === name) {
        inside = true;
        found = true;
      }
      continue;
    }
    if (inside && !COMMENT.test(line)) out.push(line);
  }
  return found ? trimEdges(out) : [];
}

export function section(text: string, name: string): string {
  return sectionLines(text, name).join("\n").trim();
}

export function sections(text: string): Record<string, string> {
  const names = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = HEADING.exec(line);
    if (m) names.add(m[1].trim());
  }
  const out: Record<string, string> = {};
  for (const name of names) out[name] = section(text, name);
  return out;
}

export function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    if (!isBlank(line)) return line.trim();
  }
  return null;
}

// Replaces the body of each named section, keeping every other line of the
// document untouched. A name with no heading in the document is appended.
export function replaceSections(text: string, updates: Record<string, string>): string {
  const out: string[] = [];
  let skipping = false;
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = HEADING.exec(line);
    if (m) {
      const name = m[1].trim();
      skipping = false;
      seen.add(name);
      out.push(line);
      if (Object.prototype.hasOwnProperty.call(updates, name)) {
        out.push("", ...updates[name].split(/\r?\n/), "");
        skipping = true;
      }
      continue;
    }
    if (skipping) continue;
    out.push(line);
  }
  let result = out.join("\n").replace(/\s+$/, "") + "\n";
  for (const name of Object.keys(updates)) {
    if (!seen.has(name)) result += `\n## ${name}\n\n${updates[name]}\n`;
  }
  return result;
}
