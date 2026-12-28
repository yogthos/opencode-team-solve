// SPDX-License-Identifier: MIT
// Dist-only rewrite of emitted plugin imports: `../src/` becomes `../` after
// dist/src is removed (the plugin file sits in dist/plugin, the compiled
// modules in dist/team). Never touches sources.
import { readFileSync, writeFileSync } from "node:fs";

const files = ["dist/plugin/team-solve.js", "dist/plugin/team-solve.d.ts"];
let total = 0;
let failed = false;
for (const file of files) {
  const raw = readFileSync(file, "utf8");
  const count = raw.split("../src/").length - 1;
  console.log(`${file}: ${count} rewrites`);
  total += count;
  if (count > 0) writeFileSync(file, raw.split("../src/").join("../"));
  if (file.endsWith(".js") && count < 1) {
    console.error(`fix-plugin-imports: ${file} has ${count} rewrites, need >=1`);
    failed = true;
  }
}
if (total === 0) {
  console.error("fix-plugin-imports: zero replacements, expected ../src/ literals");
  process.exit(1);
}
if (failed) process.exit(1);
