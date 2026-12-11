#!/usr/bin/env bash
set -euo pipefail

REMOTE=""
LOCAL_PORT="${CTM_TUNNEL_LOCAL_PORT:-3456}"
REMOTE_PORT="${CTM_TUNNEL_REMOTE_PORT:-3456}"
DRY_RUN=0
STATUS=0
STOP=0

usage() {
  cat <<'EOF'
Usage: tools/ctm-tunnel.sh HOST [--local-port 3456] [--remote-port 3456] [--dry-run]
       tools/ctm-tunnel.sh HOST --status
       tools/ctm-tunnel.sh HOST --stop

Starts a managed local forward from http://127.0.0.1:LOCAL_PORT to the hosted
primary's loopback CTM listener on HOST:REMOTE_PORT. autossh is used when
available; otherwise ssh runs with ServerAlive options and ExitOnForwardFailure.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local-port) LOCAL_PORT="${2:-}"; shift 2 ;;
    --remote-port) REMOTE_PORT="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --status) STATUS=1; shift ;;
    --stop) STOP=1; shift ;;
    -h|--help) usage; exit 0 ;;
    --*) echo "Unknown argument: $1" >&2; usage; exit 2 ;;
    *) REMOTE="$1"; shift ;;
  esac
done

if [[ -z "$REMOTE" ]]; then
  echo "HOST is required" >&2
  usage
  exit 2
fi

STATE_DIR="${CTM_TUNNEL_STATE_DIR:-$HOME/.memda/tunnels}"
SAFE_NAME="$(printf '%s-%s-%s' "$REMOTE" "$LOCAL_PORT" "$REMOTE_PORT" | tr -c 'A-Za-z0-9_.-' '-')"
PID_FILE="$STATE_DIR/$SAFE_NAME.pid"
LOG_FILE="$STATE_DIR/$SAFE_NAME.log"

running_pid() {
  [[ -f "$PID_FILE" ]] || return 1
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [[ -n "$pid" ]] || return 1
  kill -0 "$pid" >/dev/null 2>&1 || return 1
  printf '%s\n' "$pid"
}

if [[ "$STATUS" == "1" ]]; then
  if pid="$(running_pid)"; then
    echo "running pid=$pid url=http://127.0.0.1:$LOCAL_PORT"
    exit 0
  fi
  echo "stopped"
  exit 1
fi

if [[ "$STOP" == "1" ]]; then
  if pid="$(running_pid)"; then
    kill "$pid"
    rm -f "$PID_FILE"
    echo "stopped pid=$pid"
    exit 0
  fi
  echo "already stopped"
  rm -f "$PID_FILE"
  exit 0
fi

if [[ "$DRY_RUN" != "1" ]] && command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:"$LOCAL_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Local port $LOCAL_PORT is already in use; choose --local-port." >&2
  exit 1
fi

common_args=(
  -N
  -L "127.0.0.1:${LOCAL_PORT}:127.0.0.1:${REMOTE_PORT}"
  -o ExitOnForwardFailure=yes
  -o ServerAliveInterval=15
  -o ServerAliveCountMax=3
  "$REMOTE"
)

if command -v autossh >/dev/null 2>&1; then
  cmd=(autossh -M 0 -f "${common_args[@]}")
  uses_autossh=1
else
  cmd=(ssh -f "${common_args[@]}")
  uses_autossh=0
fi

if [[ "$DRY_RUN" == "1" ]]; then
  printf 'dry-run:'
  if [[ "$uses_autossh" == "1" ]]; then printf ' %q' "AUTOSSH_GATETIME=0"; fi
  printf ' %q' "${cmd[@]}"
  printf '\n'
  echo "url: http://127.0.0.1:$LOCAL_PORT"
  exit 0
fi

mkdir -p "$STATE_DIR"

printf 'starting tunnel: http://127.0.0.1:%s -> %s:127.0.0.1:%s\n' "$LOCAL_PORT" "$REMOTE" "$REMOTE_PORT"
if [[ "$uses_autossh" == "1" ]]; then
  AUTOSSH_GATETIME=0 "${cmd[@]}" >>"$LOG_FILE" 2>&1
else
  "${cmd[@]}" >>"$LOG_FILE" 2>&1
fi

sleep 0.4
if pgrep -f "127.0.0.1:${LOCAL_PORT}:127.0.0.1:${REMOTE_PORT}.*${REMOTE}" >/dev/null 2>&1; then
  pgrep -f "127.0.0.1:${LOCAL_PORT}:127.0.0.1:${REMOTE_PORT}.*${REMOTE}" | tail -1 > "$PID_FILE"
  echo "ready: http://127.0.0.1:$LOCAL_PORT"
else
  echo "Tunnel did not stay running. Log: $LOG_FILE" >&2
  exit 1
fi
