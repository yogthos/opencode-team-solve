#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Publish gate: TODO(PUBLISH) markers block a release.
set -euo pipefail
command -v rg >/dev/null 2>&1 || { echo "TODO gate: rg not found" >&2; exit 1; }
paths=(src plugin package.json README.md CHANGELOG.md skills/team-solve/SKILL.md docs)
existing=()
for p in "${paths[@]}"; do [ -e "$p" ] && existing+=("$p"); done
if rg -q -n "TODO\(PUBLISH" "${existing[@]}" 2>/dev/null; then
  echo "TODO(PUBLISH) blocks publish" >&2
  rg -n "TODO\(PUBLISH" "${existing[@]}"
  exit 1
fi
echo "TODO(PUBLISH) gate OK"
