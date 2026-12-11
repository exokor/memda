#!/bin/bash
# Tiny, WORKTREE-AGNOSTIC shim installed as the
# shared `.git/hooks/commit-msg` (see tools/install-hooks.sh). Same pattern as
# tools/pre-commit-shim.sh -- resolves the CURRENT worktree at RUN TIME (never
# $0-relative), and degrades to a no-op for a sibling worktree/branch that predates
# this gate (no tools/commit-msg-hook.sh yet) rather than blocking it.
set -uo pipefail

WT_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
REAL_HOOK="$WT_ROOT/tools/commit-msg-hook.sh"

if [ ! -f "$REAL_HOOK" ]; then
  echo "[commit-msg-shim] $WT_ROOT has no tools/commit-msg-hook.sh yet (pre-gate branch) -- skipping" >&2
  exit 0
fi

exec bash "$REAL_HOOK" "$@"
