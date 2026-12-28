#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# SPDX banner gate: every source, plugin, test and script file carries the MIT
# SPDX line in its first three lines.
set -euo pipefail
ROOT="${1:-${CHECK_ROOT:-.}}"
cd "$ROOT"
missing=0
files=$(find src plugin tests -name '*.ts' 2>/dev/null; find scripts -type f \( -name '*.sh' -o -name '*.js' \) 2>/dev/null)
for f in $files; do
  [ -f "$f" ] || continue
  head -3 "$f" | grep -q "SPDX-License-Identifier: MIT" || { echo "missing banner: $f" >&2; missing=1; }
done
if [ "$missing" -eq 0 ]; then echo "SPDX_OK"; else exit 1; fi
