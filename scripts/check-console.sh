#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Console census: shipped source and plugin code must not print to the host's
# screen (a plugin's stdout is not the user's chat).
set -euo pipefail
ROOT="${1:-${CHECK_ROOT:-.}}"
hits=$(rg -n "console\.(log|warn|error|info|debug)" "$ROOT/src" "$ROOT/plugin" 2>/dev/null || true)
if [ -n "$hits" ]; then
  echo "CONSOLE_FAIL: screen output in shipped code:" >&2
  printf '%s\n' "$hits" >&2
  exit 1
fi
echo "CONSOLE_OK zero sites"
