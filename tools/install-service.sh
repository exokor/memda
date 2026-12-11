#!/bin/bash
# Install CTM + Memda as a macOS Launch Agent so it starts automatically on login
# and auto-restarts on crash (but NOT on clean exit).
# Usage: bash tools/install-service.sh [--uninstall]
#
# Thin wrapper: the service definition itself (plist + launcher on darwin, the systemd user unit on
# linux, the no-respawn sentinel, the byte-for-byte uninstall) is rendered and written by the
# installer's service kit through `create-memda service`, for THIS checkout. The wrapper deliberately
# reads no environment file: the legacy form inlined every key and value of <repo>/.env into the
# plist's EnvironmentVariables, so provider API keys sat in ~/Library/LaunchAgents at the umask
# default. The process loads its own environment file (the kit says where).
set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$SCRIPT_DIR")"
LABEL="com.memda.server"
PORT="${CTM_PORT:-3456}"

# The installer entry, for BOTH layouts: the tools checkout carries it under packages/installer/, and the
# open-source export under packages/installer/ (the export routing registry pathMap `packages/installer/` ->
# `packages/installer/`, which the export transform applies to this line).
INSTALLER="$ROOT/packages/installer/bin/create-memda.js"
if [[ ! -f "$INSTALLER" ]]; then
  INSTALLER="$ROOT/packages/installer/bin/create-memda.js"
fi
if [[ ! -f "$INSTALLER" ]]; then
  echo "install-service.sh: no create-memda entry under $ROOT (looked for packages/installer/bin/create-memda.js)" >&2
  exit 1
fi

UNINSTALL=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --uninstall) UNINSTALL=1 ;;
    --dry-run) DRY_RUN=1 ;;
  esac
done

node "$INSTALLER" service --checkout "$ROOT" --home "$HOME" --port "$PORT" "$@"

if [[ "$DRY_RUN" == "1" ]]; then
  exit 0
fi

if [[ "$UNINSTALL" == "1" ]]; then
  echo "CTM service uninstalled."
  exit 0
fi

echo "CTM installed as a macOS Launch Agent."
echo ""
echo "  Status:    launchctl list $LABEL"
echo "  Logs:      tail -f ~/.memda/logs/ctm.log"
echo "  Errors:    tail -f ~/.memda/logs/ctm.err"
echo "  Dashboard: http://localhost:$PORT"
echo "  Uninstall: bash tools/install-service.sh --uninstall"
echo ""
echo "  Auto-restarts on crash. Clean exit (SIGTERM/SIGINT) stops the service."
echo "  To manually stop: launchctl kill SIGTERM gui/$(id -u)/$LABEL"
