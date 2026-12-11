#!/bin/bash
set -uo pipefail
WT_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
GIT_COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null || true)"
case "$GIT_COMMON_DIR" in /*) : ;; *) GIT_COMMON_DIR="$WT_ROOT/$GIT_COMMON_DIR" ;; esac
BOOTSTRAP_DIR="$GIT_COMMON_DIR/ctm-test-broker-bootstrap"
[ -f "$BOOTSTRAP_DIR/test-broker-hook-bootstrap.sh" ] || BOOTSTRAP_DIR="$(cd "$(dirname "$0")" && pwd)"
exec bash "$BOOTSTRAP_DIR/test-broker-hook-bootstrap.sh" "$WT_ROOT" "pre-commit" "$@"
