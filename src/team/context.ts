// SPDX-License-Identifier: MIT
// What the tool-less ideators read: task.md, plan.md, the files the Scope
// names, and the last commit — gathered into one file, since they have no
// tools to open a file themselves.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./git.js";
import { isBinary, isGitRepo } from "./snapshot.js";
import { parseScopePaths } from "./scope.js";
import { section } from "./texts.js";

const TRUNCATED = "\n[... context truncated: the limit was reached ...]\n";

function listDir(root: string, rel: string, excludeRel: string): string[] {
  const base = rel === "." ? root : join(root, rel);
  const skip = new Set([".git", "node_modules"]);
  const out: string[] = [];
  if (isGitRepo(root)) {
    const r = git(root, ["ls-files", "--", rel]);
    for (const f of r.stdout.split(/\r?\n/).filter(Boolean)) out.push(f);
    const u = git(root, ["ls-files", "--others", "--exclude-standard", "--", rel]);
    for (const f of u.stdout.split(/\r?\n/).filter(Boolean)) {
      if (f === excludeRel || f.startsWith(`${excludeRel}/`)) continue;
      out.push(f);
    }
    return [...new Set(out)].sort();
  }
  const visit = (dir: string, prefix: string): void => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (skip.has(name)) continue;
      const relPath = prefix ? `${prefix}/${name}` : name;
      if (relPath === excludeRel || relPath.startsWith(`${excludeRel}/`)) continue;
      let st;
      try {
        st = statSync(join(dir, name));
      } catch {
        continue;
      }
      if (st.isDirectory()) visit(join(dir, name), relPath);
      else out.push(relPath);
    }
  };
  visit(base, base === root ? "" : rel);
  return out.sort();
}

export interface GatherContextOpts {
  cwd: string;
  runDir: string;
  taskMd: string;
  planMd: string;
  excludeRel: string;
  maxChars?: number;
}

export function gatherContext(opts: GatherContextOpts): string {
  const { cwd, excludeRel } = opts;
  const maxChars = opts.maxChars ?? 200_000;
  let body = "";
  const add = (s: string): void => {
    if (body.length >= maxChars) return;
    body += s;
  };

  add(`# task.md\n\n${opts.taskMd}\n\n# plan.md\n\n${opts.planMd}\n\n`);

  for (const p of parseScopePaths(section(opts.taskMd, "Scope"))) {
    const full = p === "." ? cwd : join(cwd, p);
    if (!existsSync(full)) {
      add(`# ${p}: not there yet (a file the work makes)\n\n`);
    } else if (statSync(full).isDirectory()) {
      add(`# ${p} (the files in it)\n\n`);
      const files = listDir(cwd, p, excludeRel);
      for (const f of files.slice(0, 300)) add(`${f}\n`);
      add("\n");
      if (p === "." && existsSync(join(cwd, "README.md"))) {
        add(`# README.md\n\n\`\`\`\n${readFileSync(join(cwd, "README.md"), "utf8").slice(0, 20000)}\n\`\`\`\n\n`);
      }
      // The ideators have no tools: a directory Scope includes bounded
      // contents of its files, not only their names.
      for (const f of files.filter((x) => x !== "README.md").slice(0, 200)) {
        const abs = join(cwd, f);
        let buf: Buffer;
        try {
          const st = statSync(abs);
          if (st.size > 200_000) {
            add(`# ${f}: (too large to include: ${st.size} bytes)\n\n`);
            continue;
          }
          buf = readFileSync(abs);
        } catch {
          continue;
        }
        if (isBinary(buf)) {
          add(`# ${f}: (binary)\n\n`);
          continue;
        }
        add(`# ${f}\n\n\`\`\`\n${buf.toString("utf8").slice(0, 20000)}\n\`\`\`\n\n`);
      }
    } else {
      add(`# ${p}\n\n\`\`\`\n${readFileSync(full, "utf8").slice(0, 40000)}\n\`\`\`\n\n`);
    }
  }

  if (isGitRepo(cwd) && git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]).ok) {
    const log = git(cwd, ["log", "-1", "--stat", "--format=%h %s%n%n%b"]).stdout.split(/\r?\n/).slice(0, 60).join("\n");
    const show = git(cwd, [
      "show",
      "--no-ext-diff",
      "--no-color",
      "--format=",
      "HEAD",
    ]).stdout.slice(0, 15000);
    add(`# The last commit\n\n\`\`\`\n${log}\n\`\`\`\n\n\`\`\`diff\n${show}\n\`\`\`\n`);
  }

  if (body.length >= maxChars) {
    body = body.slice(0, maxChars) + TRUNCATED;
  }
  writeFileSync(join(opts.runDir, "context.md"), body);
  return body;
}
