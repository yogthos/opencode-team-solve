#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Version parity: src/version.ts VERSION equals package.json version and the
# build script owns the generation.
set -euo pipefail
ROOT="${1:-${CHECK_ROOT:-.}}"
cd "$ROOT"
pkg_ver=$(node -e "console.log(JSON.parse(require('fs').readFileSync('package.json','utf8')).version)")
ver_src=$(cat src/version.ts 2>/dev/null || echo "")
printf '%s\n' "$ver_src" | grep -q "VERSION = \"$pkg_ver\"" || { echo "VERSION_PARITY_FAIL: src/version.ts lacks VERSION \"$pkg_ver\"" >&2; exit 1; }
node -e "const p=JSON.parse(require('fs').readFileSync('package.json','utf8')); if(!/gen-version/.test(p.scripts.build||''))process.exit(1)" || { echo "VERSION_PARITY_FAIL: build script does not own generation" >&2; exit 1; }
echo "VERSION_PARITY_OK $pkg_ver"
