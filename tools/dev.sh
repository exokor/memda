#!/bin/bash
# Start a dev instance of CTM + Memda on separate ports with a DB snapshot.
# Primary instance stays untouched. Ctrl+C to stop.
#
# Usage:
#   bash tools/dev.sh              # Pick ports and start with fresh empty DBs
#   bash tools/dev.sh --refresh    # Pick ports and copy production DBs before starting
#   bash tools/dev.sh --fresh      # Pick ports and reset to empty DBs before starting
#   bash tools/dev.sh --reuse      # Pick ports and reuse existing DBs in MEMDA_DEV_DIR
#   bash tools/dev.sh --refresh --no-images  # Copy DBs only; skip image assets
#   bash tools/dev.sh --purge      # Remove dead dev instances' /tmp scratch dirs, then exit
#   bash tools/dev.sh --stop 4456  # Stop the dev instance on :4456 and everything it forked
#   bash tools/dev.sh --sandbox-home ~/.memda/sandbox-home   # Run the real claude CLI under HOME=
#   DEV_CTM_PORT=4456 bash tools/dev.sh  # Use an explicit base port for the four listeners
#
# NOTE: agents must use `bash tools/dev.sh --purge` to clean up dev dirs — a direct
# `rm -rf /tmp/memda-dev-*` is refused by the Claude Code sandbox floor; --purge
# deletes inside this script (and tools/ctm-dev-cleanup.js), which the floor allows.

set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Captured before anything below can override HOME (--sandbox-home exports its own HOME);
# the sandbox home links the REAL login keychain, so the real home must be known up front.
REAL_HOME="$HOME"
# Resolve the pinned Node binary (ignores ambient PATH) so a dev instance can
# never run under a different Node major and rebuild the shared better-sqlite3
# to a mismatched ABI — which would crash-loop the primary daemon.
NODE_BIN="$(bash "$ROOT/tools/node-bin.sh")" || { echo "[dev] could not resolve the pinned Node (see tools/node-bin.sh)" >&2; exit 1; }
MODE="fresh"
PRINT_CONFIG=0
POPULATION=0
COPY_IMAGES=1
KEEP_DATA_ON_EXIT="${CTM_DEV_KEEP_DATA:-0}"
CTM_NETWORK_MODE="local-only"
STOP_PORT=""
SANDBOX_HOME=""
ROUTED_ONLY=0

usage() {
  cat <<'EOF'
Usage: bash tools/dev.sh [--fresh|--refresh|--reuse] [--no-images] [--keep-data] [--live-network] [--population] [--print-config]
       bash tools/dev.sh --stop PORT
       bash tools/dev.sh --sandbox-home DIR

Starts an isolated CTM/Memda dev instance on random non-primary ports
(CTM, Memda, OAuth proxy, and the native mTLS listener that proxy derives).

Options:
  --fresh        Reset dev SQLite DBs before start (default)
  --refresh      Snapshot production CTM/Memda DBs before start
  --reuse        Reuse existing DBs in MEMDA_DEV_DIR and keep data on exit
  --purge        Remove dead dev instances' /tmp scratch dirs (no live ones), then exit
  --stop PORT    Stop the dev instance whose CTM port is PORT (and every process it forked), then exit
  --sandbox-home DIR
                 Run the dev instance with HOME=DIR so the REAL claude CLI runs against an
                 isolated home (never for the primary). Refuses to start if claude is not
                 already logged in under DIR: this launcher never starts a login.
  --routed-only  Agent auth for an instance whose sessions run ONLY on routed models (through
                 this instance's own model proxy): skip the --sandbox-home claude login
                 preflight and the keychain link, and copy NO credential or account file
                 from the real home (no ~/.codex/auth.json, no ~/.memda/config.json seed).
                 Prints one line saying so. Without it nothing changes.
  --no-images    With --refresh, skip copying CTM image assets
  --keep-data    Do not remove the dev data dir when the launcher exits
  --live-network Allow outbound connections only to the bounded provider/dev allowlist
  --population   Let this dev instance join a dev-only population (CTM_DEV_POPULATION=1);
                 ids must all be dev-<port>
  --print-config Print resolved ports (including the derived native listener port) and exit

Environment:
  MEMDA_DEV_PLUGIN_HOME DIR
                 Plugin home for this dev instance (default: DEV_DIR/plugin-home, i.e. inside the
                 throwaway dev dir). Seeded with the real ~/.memda/config.json on a first or
                 --fresh start — config only, never secrets/ or node_modules. An explicit DIR is
                 used as-is: never seeded, and never cleaned by --stop/--purge.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --fresh)
      MODE="fresh"
      ;;
    --refresh)
      MODE="refresh"
      ;;
    --reuse|--keep)
      MODE="reuse"
      KEEP_DATA_ON_EXIT=1
      ;;
    --purge)
      MODE="purge"
      ;;
    --no-images)
      COPY_IMAGES=0
      ;;
    --keep-data)
      KEEP_DATA_ON_EXIT=1
      ;;
    --live-network)
      CTM_NETWORK_MODE="allowlist"
      ;;
    --population)
      POPULATION=1
      ;;
    --print-config)
      PRINT_CONFIG=1
      ;;
    --stop)
      STOP_PORT="${2:-}"
      if [[ -z "$STOP_PORT" ]]; then
        echo "[dev] --stop requires a CTM port (e.g. bash tools/dev.sh --stop 4456)" >&2
        exit 2
      fi
      shift
      ;;
    --routed-only)
      ROUTED_ONLY=1
      ;;
    --sandbox-home)
      SANDBOX_HOME="${2:-}"
      if [[ -z "$SANDBOX_HOME" ]]; then
        echo "[dev] --sandbox-home requires a directory" >&2
        exit 2
      fi
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "[dev] Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

DEV_NETWORK_MODE="$CTM_NETWORK_MODE"

# --purge: clean up after dead dev instances and exit (no server start). Removes
# orphaned /tmp/{memda,ctm}-dev-* scratch dirs whose port has no live listener and
# sweeps stale/orphaned dev processes. Live instances + ports 3456/3457 untouched.
# This is the sandbox-safe path agents use instead of `rm -rf /tmp/memda-dev-*`
# (the deletion happens inside ctm-dev-cleanup.js, not as an agent tool call).
if [[ "$MODE" == "purge" ]]; then
  echo "[dev] Purging dead dev instances + /tmp scratch dirs (live instances untouched) ..."
  "$NODE_BIN" "$ROOT/tools/ctm-dev-cleanup.js" --kill --stale --rm-dirs
  exit 0
fi

is_integer() {
  [[ "$1" =~ ^[0-9]+$ ]]
}

# A port must be a CANONICAL decimal spelling: no leading zeros, at most five digits. Every
# range check, primary check, pairwise comparison and derivation below then reads the same
# string the same way, because a canonical spelling has exactly one meaning to Bash arithmetic.
# Validating LEXICALLY first is what keeps Bash arithmetic out of the decision: a padded literal
# is read as octal ("003456" is not 3456), an over-long literal wraps or errors as a 64-bit
# value, and "04458" is not even a valid octal number.
is_canonical_port() {
  [[ "$1" =~ ^[1-9][0-9]{0,4}$ ]]
}

assert_safe_port() {
  local name="$1"
  local port="$2"
  if ! is_integer "$port"; then
    echo "[dev] $name must be an integer port, got: $port" >&2
    exit 1
  fi
  if ! is_canonical_port "$port"; then
    echo "[dev] $name must be a canonical decimal port (no leading zeros, 1-65535), got: $port" >&2
    exit 1
  fi
  if (( port < 1 || port > 65535 )); then
    echo "[dev] $name must be a TCP port in 1-65535, got: $port" >&2
    exit 1
  fi
  if (( port == 3456 || port == 3457 )); then
    echo "[dev] Refusing to use primary CTM/Memda port $port ($name)" >&2
    exit 1
  fi
}

assert_distinct_port_pair() {
  local name_a="$1" port_a="$2" name_b="$3" port_b="$4"
  if (( port_a == port_b )); then
    echo "[dev] $name_a and $name_b must be distinct dev ports (both $port_a)" >&2
    exit 1
  fi
}

# Four listeners means four distinct ports: CTM, Memda, the OAuth proxy and the native mTLS
# listener that same proxy child derives as its own HTTP port + 1. An override that aliases two
# of them would put two listeners on one port, so refuse it outright rather than quietly
# choosing a different port on the caller's behalf.
assert_distinct_ports() {
  assert_distinct_port_pair "DEV_CTM_PORT" "$DEV_CTM_PORT" "DEV_MEMDA_PORT" "$DEV_MEMDA_PORT"
  assert_distinct_port_pair "DEV_CTM_PORT" "$DEV_CTM_PORT" "DEV_OAUTH_PROXY_PORT" "$DEV_OAUTH_PROXY_PORT"
  assert_distinct_port_pair "DEV_CTM_PORT" "$DEV_CTM_PORT" "$DEV_NATIVE_LEAD_PORT_LABEL" "$DEV_NATIVE_LEAD_PORT"
  assert_distinct_port_pair "DEV_MEMDA_PORT" "$DEV_MEMDA_PORT" "DEV_OAUTH_PROXY_PORT" "$DEV_OAUTH_PROXY_PORT"
  assert_distinct_port_pair "DEV_MEMDA_PORT" "$DEV_MEMDA_PORT" "$DEV_NATIVE_LEAD_PORT_LABEL" "$DEV_NATIVE_LEAD_PORT"
  assert_distinct_port_pair "DEV_OAUTH_PROXY_PORT" "$DEV_OAUTH_PROXY_PORT" "$DEV_NATIVE_LEAD_PORT_LABEL" "$DEV_NATIVE_LEAD_PORT"
}

port_is_free() {
  local port="$1"
  [[ -z "$(lsof -ti ":$port" -sTCP:LISTEN 2>/dev/null || true)" ]]
}

# A candidate owns FOUR listener ports: CTM (candidate), Memda (candidate+1), the OAuth
# proxy (candidate+2) and that proxy child's native mTLS listener (candidate+3, derived as
# the proxy port + 1). Probing only the first three accepted a "free" set whose native
# listener was already occupied.
pick_ctm_port() {
  local attempt candidate
  for attempt in $(seq 1 80); do
    candidate=$((4100 + RANDOM % 898))
    if port_is_free "$candidate" \
      && port_is_free "$((candidate + 1))" \
      && port_is_free "$((candidate + 2))" \
      && port_is_free "$((candidate + 3))"; then
      echo "$candidate"
      return 0
    fi
  done
  echo "[dev] Could not find four free dev ports in 4100-4999" >&2
  exit 1
}

# --stop PORT: stop one dev instance and EVERYTHING it forked, then exit. This is the supported
# counterpart to the launcher; the old recipe (kill whatever listens on the port) left the
# session-host pool alive as ppid 1 holding its PTYs open — including its real `claude` and that
# claude's `gh auth login --web` grandchild, which kept a GitHub device
# login open. The three steps below are ordered widest-last: the launcher (its own EXIT trap runs
# cleanup_dev), the dev dir's session-host records, then a final sweep of anything still carrying
# this dev dir in its environment. Ports 3456/3457 are refused before any of it — the primary is
# never stopped by this script.
if [[ -n "$STOP_PORT" ]]; then
  if [[ "$STOP_PORT" == "3456" || "$STOP_PORT" == "3457" ]]; then
    echo "[dev] Refusing --stop $STOP_PORT: the primary CTM/Memda on that port is never stopped by this launcher" >&2
    exit 2
  fi
  if ! is_canonical_port "$STOP_PORT"; then
    echo "[dev] --stop PORT must be a canonical decimal port (no leading zeros, 1-65535), got: $STOP_PORT" >&2
    exit 2
  fi
  STOP_DEV_DIR="${MEMDA_DEV_DIR:-/tmp/memda-dev-$STOP_PORT}"
  STOP_MEMDA_PORT="$((STOP_PORT + 1))"
  echo "[dev] Stopping dev instance on :$STOP_PORT ($STOP_DEV_DIR) ..."

  # 1. The launcher itself. Its EXIT trap runs cleanup_dev, which removes the active marker (so
  #    step 3 cannot race it) and sweeps its own ports.
  STOP_LAUNCHER_PID=""
  if [[ -f "$STOP_DEV_DIR/.ctm-dev-active" ]]; then
    STOP_LAUNCHER_PID="$(sed -n 's/^pid=//p' "$STOP_DEV_DIR/.ctm-dev-active" 2>/dev/null | head -n 1)"
  fi
  if [[ -n "$STOP_LAUNCHER_PID" ]] && kill -0 "$STOP_LAUNCHER_PID" 2>/dev/null; then
    echo "[dev]   SIGTERM dev launcher pid=$STOP_LAUNCHER_PID"
    kill -TERM "$STOP_LAUNCHER_PID" 2>/dev/null || true
    # Bounded wait for the launcher's EXIT trap (10 s); a launcher that ignores TERM is caught by
    # the sweep below, so this never blocks the stop.
    for _ in $(seq 1 100); do
      kill -0 "$STOP_LAUNCHER_PID" 2>/dev/null || break
      sleep 0.1
    done
  fi

  # 2. The dev dir's own session-host records: a host forks detached and outlives the launcher,
  #    so the launcher's port sweep cannot reach it.
  "$NODE_BIN" "$ROOT/tools/ctm-dev-cleanup.js" \
    --kill \
    --port "$STOP_PORT" \
    --memda-port "$STOP_MEMDA_PORT" >/dev/null 2>&1 || true

  # 3. Final sweep. `ps -E` appends each process's environment to its command line (macOS; the
  #    env is readable for third-party binaries like the notarized node, which is what a session
  #    host is). A process that belongs to THIS dev instance is exactly one whose environment
  #    carries the `CTM_DATA_DIR=<dev dir>` token on its own NAME=value boundary: never a prefix
  #    match (`/tmp/memda-dev-4456-old` is a different instance) and never this shell or pid 1.
  #    The token reaches awk through the ENVIRONMENT, never through argv, so this filter cannot
  #    match its own process (an argv `-v token=…` would render as `… token CTM_DATA_DIR=…` --
  #    a space-separated self-match).
  #    Linux has no `ps -E`: the same `<pid> <NAME=value ...>` rows come from /proc/<pid>/environ
  #    (NUL-separated), so the awk decision below is byte-for-byte the same on both platforms.
  #    An unreadable environ (another user's process) or a pid gone since the readdir has no row.
  stop_sweep_rows() {
    if [[ "$(uname -s)" == Linux ]]; then
      "$NODE_BIN" -e 'const fs = require("fs");
        for (const pid of fs.readdirSync("/proc")) {
          if (!/^[0-9]+$/.test(pid)) continue;
          let environ;
          try { environ = fs.readFileSync(`/proc/${pid}/environ`); } catch { continue; }
          process.stdout.write(`${pid} ${environ.toString("utf8").split("\0").join(" ")}\n`);
        }' 2>/dev/null
    else
      ps -E -ww -A -o pid=,command= 2>/dev/null
    fi
  }
  stop_sweep_pids() {
    stop_sweep_rows | STOP_SWEEP_TOKEN="CTM_DATA_DIR=$STOP_DEV_DIR" awk '
      BEGIN { token = ENVIRON["STOP_SWEEP_TOKEN"] }
      { pos = index($0, token); if (pos == 0) next
        if (pos > 1 && substr($0, pos - 1, 1) != " ") next
        rest = substr($0, pos + length(token), 1)
        if (rest == "" || rest == " ") print $1 }'
  }
  STOP_SWEPT=""
  for STOP_PID in $(stop_sweep_pids); do
    if [[ "$STOP_PID" == "$$" || "$STOP_PID" == "1" ]]; then
      continue
    fi
    echo "[dev]   SIGTERM leftover dev process pid=$STOP_PID ($STOP_DEV_DIR)"
    kill -TERM "$STOP_PID" 2>/dev/null || true
    STOP_SWEPT="$STOP_SWEPT $STOP_PID"
  done
  if [[ -n "${STOP_SWEPT// /}" ]]; then
    sleep 2
    for STOP_PID in $STOP_SWEPT; do
      if kill -0 "$STOP_PID" 2>/dev/null; then
        echo "[dev]   SIGKILL dev process pid=$STOP_PID (did not exit on SIGTERM)"
        kill -KILL "$STOP_PID" 2>/dev/null || true
      fi
    done
  fi
  STOP_REMAINING="$(stop_sweep_pids | grep -v -E "^(1|$$)$" | tr '\n' ' ' || true)"
  if [[ -n "${STOP_REMAINING// /}" ]]; then
    echo "[dev] Dev instance on :$STOP_PORT did NOT fully stop; still running: $STOP_REMAINING" >&2
    exit 1
  fi
  echo "[dev] Dev instance on :$STOP_PORT stopped; no process with CTM_DATA_DIR=$STOP_DEV_DIR remains"
  exit 0
fi

if [[ -z "${DEV_CTM_PORT:-}" ]]; then
  DEV_CTM_PORT="$(pick_ctm_port)"
else
  assert_safe_port "DEV_CTM_PORT" "$DEV_CTM_PORT"
fi

DEV_MEMDA_PORT="${DEV_MEMDA_PORT:-$((DEV_CTM_PORT + 1))}"
DEV_OAUTH_PROXY_PORT="${DEV_OAUTH_PROXY_PORT:-$((DEV_CTM_PORT + 2))}"
assert_safe_port "DEV_MEMDA_PORT" "$DEV_MEMDA_PORT"
assert_safe_port "DEV_OAUTH_PROXY_PORT" "$DEV_OAUTH_PROXY_PORT"
# The OAuth proxy child owns a SECOND listener for native Claude mTLS and derives it as its
# own HTTP port + 1 (packages/ctm/lib/model-proxy/native-lead-listener.js; design
# decision "Derive native port as HTTP+1"). It is DERIVED here, never independently
# configurable — there is no DEV_NATIVE_LEAD_PORT override in the environment — and it is
# deliberately NOT exported: the proxy child recomputes it from OAUTH_PROXY_PORT. A successor
# that is not a TCP port (OAuth 65535) or is a primary port (OAuth 3455 -> 3456) is refused
# here, before any cleanup, mkdir or service start, instead of failing later in that child.
DEV_NATIVE_LEAD_PORT="$((DEV_OAUTH_PROXY_PORT + 1))"
DEV_NATIVE_LEAD_PORT_LABEL="DEV_NATIVE_LEAD_PORT = DEV_OAUTH_PROXY_PORT + 1"
assert_safe_port "$DEV_NATIVE_LEAD_PORT_LABEL" "$DEV_NATIVE_LEAD_PORT"
# All four are validated (integer, canonical decimal, 1-65535, non-primary) before they are
# compared or derived from — the canonical spelling is what makes those comparisons and
# derivations unambiguous to Bash arithmetic. An explicit override is refused as requested,
# never rewritten to a nearby free port, and an explicit port is never probed for occupancy
# (that would break a supported same-dev restart).
assert_distinct_ports

DEV_DIR="${MEMDA_DEV_DIR:-/tmp/memda-dev-$DEV_CTM_PORT}"

# CTM_INSTANCE_TAG for this instance (process titles, journals). Default `dev-<port>`. A caller
# such as tools/oss-instance.sh may pick another `dev-…` tag: a title that does not match
# `dev-<digits>` keeps a long-lived instance out of other launchers' 24 h stale-process sweep
# (bin/ctm-dev-cleanup.js titleKind), while the `dev-` prefix keeps every transient-instance guard
# (e.g. packages/agent/lib/mcp-auto-config-policy.js) treating it as a non-primary instance.
DEV_INSTANCE_TAG="${DEV_INSTANCE_TAG:-dev-$DEV_CTM_PORT}"
if [[ ! "$DEV_INSTANCE_TAG" =~ ^dev-[A-Za-z0-9][A-Za-z0-9-]{0,40}$ ]]; then
  echo "[dev] DEV_INSTANCE_TAG must look like dev-<letters/digits/dashes>, got: $DEV_INSTANCE_TAG" >&2
  exit 1
fi

if [[ "$PRINT_CONFIG" == "1" ]]; then
  echo "DEV_CTM_PORT=$DEV_CTM_PORT"
  echo "DEV_MEMDA_PORT=$DEV_MEMDA_PORT"
  echo "DEV_OAUTH_PROXY_PORT=$DEV_OAUTH_PROXY_PORT"
  echo "DEV_NATIVE_LEAD_PORT=$DEV_NATIVE_LEAD_PORT"
  echo "MEMDA_DEV_DIR=$DEV_DIR"
  echo "DEV_INSTANCE_TAG=$DEV_INSTANCE_TAG"
  echo "DEV_NETWORK_MODE=$DEV_NETWORK_MODE"
  # Printed ONLY when the flag was given: an unconditional empty `CTM_DEV_POPULATION=` line would
  # change the shape every `--print-config` consumer parses.
  if [[ "$POPULATION" == "1" ]]; then
    echo "CTM_DEV_POPULATION=1"
  fi
  exit 0
fi

# Isolate the plugin home. The plugin host and the engine resolve the host config from
# MEMDA_PLUGINS_CONFIG (packages/shared/plugin-host/index.js:251, packages/shared/overlays.js:40) and their bare
# package names from MEMDA_PLUGINS_PATH (packages/shared/plugin-host/index.js:373), each falling back to
# the REAL ~/.memda/config.json and its directory — so a dev instance started plainly would read
# the developer's plugin list, install plugins into the live home and write secrets under it. There is
# no MEMDA_PLUGIN_HOME reader anywhere in packages/shared/ or packages/installer/,
# so exactly those two names are exported, in BOTH env blocks below: the second one reasserts them
# after production .env is sourced, because create-memda records MEMDA_PLUGINS_CONFIG /
# MEMDA_PLUGINS_PATH in an install's .env and this launcher sources it.
# MEMDA_DEV_PLUGIN_HOME is the caller's explicit override: use that directory instead, unseeded.
DEV_PLUGIN_HOME="${MEMDA_DEV_PLUGIN_HOME:-$DEV_DIR/plugin-home}"

# Resolve which production data dirs to refresh FROM (read-only). The rule (explicit
# DEV_SOURCE_*, this checkout's .env, the repository's MAIN checkout's .env, Memda's
# served-brain live-data dir, then ~/.memda/data) lives in one Node helper so a lane/worktree
# without its own .env still finds the primary install's configured dirs instead of a stale
# default. One line names the resolved dirs and the rule that chose each.
DEV_SOURCE_ENV="$("$NODE_BIN" "$ROOT/tools/dev-source-data-dirs.js" --cwd "$ROOT" 2>/dev/null || true)"
[[ -n "$DEV_SOURCE_ENV" ]] && eval "$DEV_SOURCE_ENV"
: "${PROD_CTM_DIR:=$HOME/.memda/data}"
: "${PROD_MEMDA_DIR:=$HOME/.memda/data}"
echo "[dev] refresh source: ${DEV_REFRESH_SOURCE_LINE:-ctm=$PROD_CTM_DIR (default) memda=$PROD_MEMDA_DIR (default)}"

mkdir -p "$DEV_DIR"
DEV_ACTIVE_MARKER="$DEV_DIR/.ctm-dev-active"
printf 'pid=%s\nport=%s\nmemda_port=%s\nmode=%s\nstarted_at=%s\n' \
  "$$" "$DEV_CTM_PORT" "$DEV_MEMDA_PORT" "$MODE" "$(date +%s)" > "$DEV_ACTIVE_MARKER" 2>/dev/null || true
# Isolate Codex rollouts. A /ctm-dev instance restores the prod session list, so
# without this it would `codex resume <live-id>` into the user's REAL, shared
# ~/.codex/sessions and become a 2nd/3rd concurrent writer on a live rollout JSONL
# (corruption + contention). A throwaway CODEX_HOME keeps dev codex writes — and
# CTM's own rollout reads, which resolve via the same CODEX_HOME — inside DEV_DIR.
mkdir -p "$DEV_DIR/codex/sessions"
# Seed the throwaway CODEX_HOME with the user's existing Codex login. The isolation above
# relocates CODEX_HOME, which ALSO relocates ~/.codex/auth.json — so without this, dev codex
# sessions are logged out and prompt for `codex login` (the "codex login issue in staging").
# Copy only auth.json from the real ~/.codex so dev codex is authenticated while rollouts/sessions
# stay isolated in DEV_DIR. We deliberately do NOT copy config.toml — it can carry MCP entries that
# point at the user's primary (e.g. the node_repl missing-binary noise). Idempotent: never clobber
# an existing dev login.
# --routed-only: no seeding of any kind (a routed-only instance is never signed in and
# nothing is copied into it); the one line below is the record that it was skipped.
if [[ "$ROUTED_ONLY" == "1" ]]; then
  echo "[dev] agent auth: routed-only; provider login preflight skipped; credential seeding skipped (no Codex auth.json, keychain link or plugin config copied from the real home)"
fi
_REAL_CODEX_HOME="$HOME/.codex"
if [[ "$ROUTED_ONLY" != "1" && -f "$_REAL_CODEX_HOME/auth.json" && ! -f "$DEV_DIR/codex/auth.json" ]]; then
  cp "$_REAL_CODEX_HOME/auth.json" "$DEV_DIR/codex/auth.json" 2>/dev/null \
    && chmod 600 "$DEV_DIR/codex/auth.json" 2>/dev/null \
    && echo "  seeded dev CODEX_HOME auth from $_REAL_CODEX_HOME/auth.json"
fi

# Isolate the plugin home (see DEV_PLUGIN_HOME above). Seeding and mode apply ONLY to the home this
# launcher owns, inside the throwaway dev dir; a caller's MEMDA_DEV_PLUGIN_HOME is left exactly as
# it is (never seeded, never re-seeded by --fresh, never chmodded) — it is the caller's directory,
# and --fresh is not allowed to delete a config.json that launcher did not write.
# 0700 because config.json can carry plugin api.config values. Seed config.json ONLY — secrets live
# in <home>/secrets/plugins/<id>.json (packages/shared/plugin-host/settings.js pluginHome) and node_modules
# is per-install, so neither is ever copied. Idempotent, except --fresh, which re-seeds so the dev
# instance starts from the real plugin list again.
mkdir -p "$DEV_PLUGIN_HOME"
if [[ -z "${MEMDA_DEV_PLUGIN_HOME:-}" ]]; then
  chmod 700 "$DEV_PLUGIN_HOME" 2>/dev/null || true
  if [[ "$MODE" == "fresh" ]]; then
    rm -f "$DEV_PLUGIN_HOME/config.json"
  fi
  _REAL_PLUGIN_HOME="$REAL_HOME/.memda"
  if [[ "$ROUTED_ONLY" != "1" && ! -f "$DEV_PLUGIN_HOME/config.json" && -f "$_REAL_PLUGIN_HOME/config.json" ]]; then
    cp "$_REAL_PLUGIN_HOME/config.json" "$DEV_PLUGIN_HOME/config.json" 2>/dev/null \
      && chmod 600 "$DEV_PLUGIN_HOME/config.json" 2>/dev/null \
      && echo "  seeded dev plugin home config from $_REAL_PLUGIN_HOME/config.json"
  fi
fi

cleanup_processes() {
  local stale_args=()
  if [[ "${1:-}" == "--stale" ]]; then
    stale_args=(--stale --max-age-min "${CTM_DEV_STALE_MAX_MIN:-1440}")
  fi
  "$NODE_BIN" "$ROOT/tools/ctm-dev-cleanup.js" \
    --kill \
    --port "$DEV_CTM_PORT" \
    --memda-port "$DEV_MEMDA_PORT" \
    "${stale_args[@]}" >/dev/null 2>&1 || true
  # Title selectors for THIS port only, anchored at BOTH ends: `pkill -f` searches the whole
  # argument list, so the bare `memda-dev-$DEV_CTM_PORT` form also matched unrelated argv that
  # merely mentions the dev dir (`--dev-dir /tmp/memda-dev-4717`) or a longer port
  # (`memda-dev-47170`). A launcher's own EXIT cleanup could then signal the harness that had
  # started it. Only the complete dev
  # process title for this port matches now. The trailing `[[:space:]]*` absorbs what a titled
  # node process's NUL-padded argv region renders as (the repo's own ps parsers trim that column
  # before comparing); no path, longer port, extra argument or primary title can pass the anchors.
  pkill -f "^ctm-dev-$DEV_CTM_PORT[[:space:]]*\$" 2>/dev/null || true
  pkill -f "^Coding Task Manager dev-$DEV_CTM_PORT[[:space:]]*\$" 2>/dev/null || true
  pkill -f "^memda-dev-$DEV_CTM_PORT[[:space:]]*\$" 2>/dev/null || true
  pkill -f "^Memda dev-$DEV_CTM_PORT[[:space:]]*\$" 2>/dev/null || true
  lsof -ti ":$DEV_CTM_PORT" -sTCP:LISTEN 2>/dev/null | xargs kill 2>/dev/null || true
  lsof -ti ":$DEV_MEMDA_PORT" -sTCP:LISTEN 2>/dev/null | xargs kill 2>/dev/null || true
  lsof -ti ":$DEV_OAUTH_PROXY_PORT" -sTCP:LISTEN 2>/dev/null | xargs kill 2>/dev/null || true
}

cleanup_dev() {
  # Restart race: a newer dev.sh may have taken over this DEV_DIR/port (rewriting the marker
  # with its own pid and seeding codex/auth.json) while this older one was still shutting
  # down. Our EXIT trap would then delete the new owner's marker, auth and live DBs, and
  # the port-based process cleanup would kill its server. Once the marker names another
  # pid, leave everything in place.
  local _marker_pid=""
  if [[ -f "$DEV_ACTIVE_MARKER" ]]; then
    _marker_pid="$(sed -n 's/^pid=//p' "$DEV_ACTIVE_MARKER" 2>/dev/null | head -n 1)"
  fi
  if [[ -n "$_marker_pid" && "$_marker_pid" != "$$" ]]; then
    echo "[dev] $DEV_DIR now owned by dev.sh pid=$_marker_pid; leaving it in place"
    return 0
  fi
  rm -f "$DEV_ACTIVE_MARKER" 2>/dev/null || true
  "$NODE_BIN" "$ROOT/tools/ctm-dev-cleanup.js" \
    --kill \
    --port "$DEV_CTM_PORT" \
    --memda-port "$DEV_MEMDA_PORT" >/dev/null 2>&1 || true
  cleanup_processes
  # Remove dev data directory to prevent /tmp bloat (each copy is large)
  if [[ "$KEEP_DATA_ON_EXIT" != "1" && "$DEV_DIR" == /tmp/memda-* && -d "$DEV_DIR" ]]; then
    echo "[dev] Cleaning up $DEV_DIR ..."
    rm -rf "$DEV_DIR"
  elif [[ "$KEEP_DATA_ON_EXIT" == "1" && -d "$DEV_DIR" ]]; then
    echo "[dev] Keeping dev data $DEV_DIR"
  fi
}

cleanup_processes --stale

# Remove orphaned /tmp scratch dirs left by dev instances that were killed by port
# (bypassing the EXIT trap) so they don't accumulate. Port-based: only dirs whose
# port has no live listener are removed; --keep-port protects THIS run's dir (and a
# --reuse target). Runs inside the script, so it's exempt from the agent rm -rf floor.
"$NODE_BIN" "$ROOT/tools/ctm-dev-cleanup.js" --kill --rm-dirs --keep-port "$DEV_CTM_PORT" >/dev/null 2>&1 || true

# Handle launch mode
if [[ "$MODE" == "fresh" ]]; then
  echo "[dev] Starting with fresh (empty) databases"
  rm -f "$DEV_DIR"/*.db "$DEV_DIR"/*.db-wal "$DEV_DIR"/*.db-shm
  # A stale key from an earlier refresh would seal nothing (the fresh brain has no
  # provider rows) but must not be left behind as an unowned secret on disk.
  rm -f "$DEV_DIR/keys/provider.key"
  # A stale conversation-storage-v2 journal would claim the migration is done over
  # EMPTY databases; a fresh start carries no migration state (see --refresh below).
  rm -rf "$DEV_DIR/.conversation-storage-v2"
elif [[ "$MODE" == "refresh" ]]; then
  echo "[dev] Snapshotting production databases to $DEV_DIR ..."
  "$NODE_BIN" "$ROOT/tools/sqlite-snapshot.js" "$PROD_CTM_DIR/task-manager.db" "$DEV_DIR/task-manager.db" "CTM"
  for domain_db in core telemetry; do
    if [[ -f "$PROD_CTM_DIR/$domain_db.db" ]]; then
      "$NODE_BIN" "$ROOT/tools/sqlite-snapshot.js" \
        "$PROD_CTM_DIR/$domain_db.db" \
        "$DEV_DIR/$domain_db.db" \
        "CTM $domain_db"
    else
      rm -f "$DEV_DIR/$domain_db.db" "$DEV_DIR/$domain_db.db-wal" "$DEV_DIR/$domain_db.db-shm"
    fi
  done
  "$NODE_BIN" "$ROOT/tools/sqlite-snapshot.js" "$PROD_MEMDA_DIR/memda-brain.db" "$DEV_DIR/memda-brain.db" "Brain"
  # Conversation-storage-v2 migration state. The boot migration
  # (bin/conversation-storage-service-entry.js) decides "already migrated" from one small file:
  # <CTM_DATA_DIR>/.conversation-storage-v2/conversation-storage-v2-migration.json. Without it a
  # refreshed dev instance re-runs the whole migration and writes large clean/rollback
  # copies per instance. The journal is carried with PROD-absolute paths rewritten to $DEV_DIR (a
  # later dev boot UNLINKS the paths it names, so prod paths must never survive the copy); the big
  # artifacts under backups/conversation-storage-v2/ are NEVER copied; and a stale dev journal is
  # removed when prod has none (the same rule as core.db/telemetry.db above).
  "$NODE_BIN" "$ROOT/tools/dev-refresh-copy.js" \
    --prod-ctm-dir "$PROD_CTM_DIR" \
    --prod-memda-dir "$PROD_MEMDA_DIR" \
    --dev-dir "$DEV_DIR"
  # The snapshot carries the sealed `v1:` provider credentials, and
  # lib/provider-key-at-rest.js resolves the key file as <brain db dir>/keys/provider.key
  # — so the dev instance needs the key file beside the snapshot or the sealed rows are
  # unreadable (PROVIDER_KEY_MISSING). The key is a secret: 0700 dir, 0600 file, and it
  # is only ever copied to the dev data dir (never printed, never into the repo).
  if [[ -f "$PROD_MEMDA_DIR/keys/provider.key" ]]; then
    mkdir -p "$DEV_DIR/keys"
    chmod 700 "$DEV_DIR/keys" 2>/dev/null || true
    cp -f "$PROD_MEMDA_DIR/keys/provider.key" "$DEV_DIR/keys/provider.key"
    chmod 600 "$DEV_DIR/keys/provider.key" 2>/dev/null || true
    echo "  Provider key: copied keys/provider.key (0600) for the sealed credentials"
  else
    rm -f "$DEV_DIR/keys/provider.key"
  fi
  if [[ "$COPY_IMAGES" == "1" && -d "$PROD_CTM_DIR/images" ]]; then
    echo "  Images: syncing $PROD_CTM_DIR/images -> $DEV_DIR/images"
    "$NODE_BIN" "$ROOT/tools/sync-images.js" "$PROD_CTM_DIR/images" "$DEV_DIR/images"
  elif [[ "$COPY_IMAGES" != "1" ]]; then
    echo "  Images: skipped (--no-images)"
  fi
  rm -rf "$DEV_DIR/scrollback"
  if [[ -d "$PROD_CTM_DIR/scrollback" ]]; then
    echo "  Scrollback: syncing $PROD_CTM_DIR/scrollback -> $DEV_DIR/scrollback"
    "$NODE_BIN" "$ROOT/tools/sync-images.js" "$PROD_CTM_DIR/scrollback" "$DEV_DIR/scrollback"
  fi
  # Ensure the dev instance owns its WAL files from first open.
  rm -f "$DEV_DIR"/*.db-wal "$DEV_DIR"/*.db-shm
elif [[ "$MODE" == "reuse" ]]; then
  echo "[dev] Reusing existing databases in $DEV_DIR"
fi

echo ""
echo "  Dev CTM:    http://localhost:$DEV_CTM_PORT"
echo "  Dev Memda: port $DEV_MEMDA_PORT"
echo "  Dev OAuth:  port $DEV_OAUTH_PROXY_PORT"
echo "  Dev native: port $DEV_NATIVE_LEAD_PORT (OAuth proxy + 1)"
echo "  Dev data:   $DEV_DIR"
echo "  Dev plugins: $DEV_PLUGIN_HOME"
echo "  Source:     $ROOT"
echo "  Network:    $DEV_NETWORK_MODE"
echo ""
echo "  Ctrl+C to stop. Primary instance on :3456 is unaffected."
echo ""

# Load production .env vars (API keys, etc.) but override ports and data dirs
export CTM_PORT="$DEV_CTM_PORT"
export MEMDA_PORT="$DEV_MEMDA_PORT"
export CTM_DATA_DIR="$DEV_DIR"
export MEMDA_DATA_DIR="$DEV_DIR"
export MEMDA_SESSIONS_DIR="$DEV_DIR/sessions"
# Isolate Codex rollouts so a dev resume never writes the user's live ~/.codex.
export CODEX_HOME="$DEV_DIR/codex"
export CTM_CODEX_SESSIONS_DIR="$DEV_DIR/codex/sessions"
# Isolate the plugin home too: the host reads MEMDA_PLUGINS_CONFIG and resolves bare package
# names through MEMDA_PLUGINS_PATH. Reasserted after the .env source below.
export MEMDA_PLUGINS_CONFIG="$DEV_PLUGIN_HOME/config.json"
export MEMDA_PLUGINS_PATH="$DEV_PLUGIN_HOME"
export CTM_HOST="127.0.0.1"
export CTM_INSTANCE_TAG="$DEV_INSTANCE_TAG"
export CTM_MANAGED_BY_LAUNCHD="0"
# The self-restart watchdog acts
# only under a supervisor it can name. A dev instance is not launchd/systemd — it is this launcher
# loop — so it declares itself, and lib/restart-guard.js#restartSupervisorOf reads it. Reasserted
# after the production .env source below, like CTM_MANAGED_BY_LAUNCHD.
export CTM_RESTART_SUPERVISOR="dev-loop"
# The dev server must not
# outlive its launcher. The primary runs under launchd with PPID 1 from birth, so it never sets
# this; a dev server whose launcher died is reparented to PID 1 and exits instead of lingering.
export CTM_EXIT_IF_ORPHANED=1
export OAUTH_PROXY_PORT="$DEV_OAUTH_PROXY_PORT"
export CTM_TLS_CERT=""
export CTM_TLS_KEY=""
# Dev instances must not rewrite user-level Codex/Claude MCP config to their
# temporary Memda port. Set MEMDA_MCP_AUTO_CONFIG=1 to opt in deliberately.
export MEMDA_MCP_AUTO_CONFIG="${MEMDA_MCP_AUTO_CONFIG:-0}"
# Memda runtime diagnostics are developer-only. The normal npm/npx startup path
# leaves this unset, so packaged users do not run extra monitors or diagnostic
# event collection unless they opt in deliberately.
export MEMDA_RUNTIME_DIAGNOSTICS="${MEMDA_RUNTIME_DIAGNOSTICS:-1}"

# Source the rest of .env (API keys, owner name, etc.). under
# local-only network mode, additionally strip the vars that would let a dev
# instance authenticate to a real (often corporate) LLM gateway or provider
# API from inside a throwaway process — ANTHROPIC_BASE_URL/AUTH_TOKEN/
# CUSTOM_HEADERS*, and any *_API_KEY. --live-network keeps today's
# behavior (full propagation) since that mode exists precisely to do real
# provider calls, bounded by the allowlist below.
_ENV_FILTER_BASE='^(CTM_PORT|MEMDA_PORT|CTM_DATA_DIR|MEMDA_DATA_DIR|MEMDA_SESSIONS_DIR|CODEX_HOME|CTM_CODEX_SESSIONS_DIR|MEMDA_PLUGINS_CONFIG|MEMDA_PLUGINS_PATH|CTM_HOST|CTM_INSTANCE_TAG|CTM_MANAGED_BY_LAUNCHD|OAUTH_PROXY_PORT|CTM_TLS_CERT|CTM_TLS_KEY|CTM_API_BASE_URL|CTM_SESSION_MEMORY_API_BASE_URL|MEMDA_MCP_AUTO_CONFIG|CTM_SKIP_DOTENV)='
_ENV_FILTER_LOCAL_ONLY_EXTRA='^(ANTHROPIC_BASE_URL|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_CUSTOM_HEADERS[A-Z0-9_]*|[A-Z0-9_]*_API_KEY|OPENAI_API_KEY)='
if [[ "$DEV_NETWORK_MODE" == "local-only" ]]; then
  ENV_FILTER_PATTERN="${_ENV_FILTER_BASE}|${_ENV_FILTER_LOCAL_ONLY_EXTRA}"
else
  ENV_FILTER_PATTERN="$_ENV_FILTER_BASE"
fi
if [[ -f "$ROOT/.env" ]]; then
  set -a
  source <(grep -v '^#' "$ROOT/.env" | grep -vE "$ENV_FILTER_PATTERN" | grep '=')
  set +a
fi
# Belt-and-braces: these vars may already be exported in the invoking shell
# (not just $ROOT/.env), so the filter above wouldn't touch them. Unset
# explicitly in local-only mode, including any *_API_KEY /
# ANTHROPIC_CUSTOM_HEADERS* name the invoking shell happens to carry.
if [[ "$DEV_NETWORK_MODE" == "local-only" ]]; then
  unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY OPENAI_API_KEY
  while IFS= read -r _leaked_var; do
    [[ -n "$_leaked_var" ]] && unset "$_leaked_var"
  done < <(compgen -v | grep -E '^(ANTHROPIC_CUSTOM_HEADERS[A-Z0-9_]*|[A-Z0-9_]*_API_KEY)$' || true)
fi

# Reassert the dev isolation boundary after loading production credentials.
# Some user .env files contain TLS/public-host settings for the primary CTM;
# the dev instance must stay loopback HTTP so Memda's internal CTM API probe,
# browser tests, and curl checks hit the isolated data dir instead.
export CTM_PORT="$DEV_CTM_PORT"
export MEMDA_PORT="$DEV_MEMDA_PORT"
export CTM_DATA_DIR="$DEV_DIR"
export MEMDA_DATA_DIR="$DEV_DIR"
export MEMDA_SESSIONS_DIR="$DEV_DIR/sessions"
# Reassert Codex isolation after sourcing prod .env (a user .env may pin
# CODEX_HOME / CTM_CODEX_SESSIONS_DIR at the live ~/.codex sessions).
export CODEX_HOME="$DEV_DIR/codex"
export CTM_CODEX_SESSIONS_DIR="$DEV_DIR/codex/sessions"
# Reassert plugin-home isolation after sourcing prod .env: create-memda writes
# MEMDA_PLUGINS_CONFIG / MEMDA_PLUGINS_PATH into an install's .env, and sourcing it here would
# otherwise point the dev instance's plugin host and installer at the real install's plugins.
export MEMDA_PLUGINS_CONFIG="$DEV_PLUGIN_HOME/config.json"
export MEMDA_PLUGINS_PATH="$DEV_PLUGIN_HOME"
# Report — never change — the Codex exec-sandbox verdict for THIS dev
# CODEX_HOME. Codex refuses every command when ~/.codex is a symlink that is not at/beneath
# CODEX_HOME, so a dev instance on such a host would launch Codex workers that
# cannot run anything. Banner only; the export above stays exactly as it is. Silent
# when the verdict is usable.
_codex_sbx=$("$NODE_BIN" -e 'const v=require(process.argv[1]).assessCodexSandboxHome();process.stdout.write(v.usable?"":v.message)' \
  "$ROOT/packages/ctm/lib/codex-sandbox-home.js" 2>/dev/null || true)
if [[ -n "$_codex_sbx" ]]; then
  echo "  ⚠ Codex workers/sessions cannot run commands on this dev instance:"
  echo "    $_codex_sbx"
fi
export CTM_HOST="127.0.0.1"
export CTM_INSTANCE_TAG="$DEV_INSTANCE_TAG"
export CTM_MANAGED_BY_LAUNCHD="0"
# Reassert the supervisor declaration too: sourcing the production .env above must not be
# able to unset it.
export CTM_RESTART_SUPERVISOR="dev-loop"
# Reassert the orphan guard too: sourcing the production .env above must not be able to unset it.
export CTM_EXIT_IF_ORPHANED=1
export OAUTH_PROXY_PORT="$DEV_OAUTH_PROXY_PORT"
export CTM_TLS_CERT=""
export CTM_TLS_KEY=""
export CTM_API_BASE_URL="http://127.0.0.1:$DEV_CTM_PORT"
export CTM_SESSION_MEMORY_API_BASE_URL="http://127.0.0.1:$DEV_CTM_PORT"
export MEMDA_MCP_AUTO_CONFIG="${MEMDA_MCP_AUTO_CONFIG:-0}"
export MEMDA_RUNTIME_DIAGNOSTICS="${MEMDA_RUNTIME_DIAGNOSTICS:-1}"
export CTM_SKIP_DOTENV="1"
# A dev CTM's temp data dir has no `.env`, so the fresh-install marker is
# ABSENT and the boot seed is already a no-op — but a dev .env written by runIfNeeded WOULD carry
# `CTM_REPO_TRUST_FIRST_RUN=1`, and CTM would then turn repo trust on for the throwaway dir and
# refuse every untrusted repo the developer submits. The launcher opts out explicitly: the process
# env wins over the .env line (CTM's loader only fills unset variables, server/init/01.js).
export CTM_REPO_TRUST_FIRST_RUN="0"

# Keep automated dev/test work local by default. --live-network remains bounded
# to known provider and CTM development hosts; it never means unrestricted egress.
export CTM_NETWORK_MODE="$DEV_NETWORK_MODE"
export CTM_NETWORK_GUARD_CONTEXT="ctm-dev-$DEV_CTM_PORT"
# A dev instance is ambient-silent unless --population was given. The opt-in is set here
# (after the .env sourcing above, so neither a user .env nor the invoking shell can smuggle it in)
# and is UNSET otherwise — the guarantee is about the ABSENCE of the variable, not its value.
if [[ "$POPULATION" == "1" ]]; then
  export CTM_DEV_POPULATION="1"
else
  unset CTM_DEV_POPULATION
fi
if [[ "$DEV_NETWORK_MODE" == "local-only" ]]; then
  export MEMDA_TELEMETRY="0"
  export MEMDA_DISABLE_UPDATE_CHECKS="1"
  export MEMDA_DISABLE_PORTKEY_SYNC="1"
  export CTM_DISABLE_UPDATE_CHECKS="1"
  export CTM_DISABLE_MS_TUNNEL_RECOVERY="1"
else
  # organisation-specific LLM gateway hosts come from plugins
  # (packages/shared/plugin-host api.network.addDevAllowlist) and are appended below, so
  # --live-network dev work against a corp gateway needs no unbounded/unrestricted
  # fallback. The plugin host refuses to allowlist any restricted host
  # (anti-goal: a restricted host is not an LLM gateway and must stay off this list).
  # slack.com + mcp.slack.com: the Slack Web API and
  # Slack's hosted MCP endpoint, so a Slack live check runs under
  # --live-network instead of an unrestricted fallback.
  export CTM_NETWORK_ALLOWLIST="${CTM_DEV_NETWORK_ALLOWLIST:-api.anthropic.com,api.openai.com,chatgpt.com,oaiusercontent.com,generativelanguage.googleapis.com,api.deepseek.com,api.moonshot.ai,api.z.ai,open.bigmodel.cn,api.portkey.ai,configs.portkey.ai,registry.npmjs.org,slack.com,mcp.slack.com}"
  if [[ -z "${CTM_DEV_NETWORK_ALLOWLIST:-}" ]]; then
    PLUGIN_DEV_HOSTS="$(node "$ROOT/packages/shared/plugin-host/cli.js" dev-allowlist 2>/dev/null || true)"
    if [[ -n "$PLUGIN_DEV_HOSTS" ]]; then
      export CTM_NETWORK_ALLOWLIST="$CTM_NETWORK_ALLOWLIST,$PLUGIN_DEV_HOSTS"
    fi
  fi
fi
export CTM_DEV_INSTANCE=1
export CTM_FTS_DEFERRED_INDEX="${CTM_FTS_DEFERRED_INDEX:-1}"
NETWORK_GUARD="$ROOT/packages/shared/network/external-network-guard.js"
if [[ " ${NODE_OPTIONS:-} " != *"--require=$NETWORK_GUARD"* ]]; then
  export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require=$NETWORK_GUARD"
fi

CTM_DEV_CHILD_PID=""
forward_signal() {
  local signal="$1"
  if [[ -n "$CTM_DEV_CHILD_PID" ]]; then
    kill -"$signal" "$CTM_DEV_CHILD_PID" 2>/dev/null || true
  fi
}

trap 'forward_signal INT' INT
trap 'forward_signal TERM' TERM
trap cleanup_dev EXIT

# --sandbox-home DIR: run this dev instance with
# HOME=DIR so the REAL claude CLI can be exercised without hand-rolling a sandbox home (the
# incident recipe). Everything below creates only what is missing and copies NO credential: the
# login keychain is LINKED, never copied, so the existing claude.ai login is the one that answers.
# This runs AFTER the EXIT trap is installed, so a refusal still cleans up what it prepared.
if [[ -n "$SANDBOX_HOME" ]]; then
  mkdir -p "$SANDBOX_HOME/.claude"
  # -L as well as -e: `-e` follows the link, so an EXISTING but DANGLING link (e.g. a repeated
  # run whose real HOME's Keychains was removed, or a sandbox home re-created over a moved real
  # home) reads as "absent" and the `ln -s` below then fails EEXIST. An existing link — live or
  # dangling — is preserved as-is and never replaced.
  # --routed-only links nothing: the keychain is the claude.ai login, which a routed-only home never has.
  if [[ "${ROUTED_ONLY:-0}" != "1" && ! -e "$SANDBOX_HOME/Library/Keychains" && ! -L "$SANDBOX_HOME/Library/Keychains" ]]; then
    mkdir -p "$SANDBOX_HOME/Library"
    ln -s "$REAL_HOME/Library/Keychains" "$SANDBOX_HOME/Library/Keychains"
    echo "[dev]   sandbox home: linked $SANDBOX_HOME/Library/Keychains -> $REAL_HOME/Library/Keychains"
  fi
  if [[ ! -f "$SANDBOX_HOME/.claude/settings.json" ]]; then
    printf '{"tui":"fullscreen"}\n' > "$SANDBOX_HOME/.claude/settings.json"
  fi
  # .claude.json: onboarding + trust for THIS repo only. Merge into whatever the sandbox home
  # already has; never copy another field over from the real ~/.claude.json.
  "$NODE_BIN" -e '
    const fs = require("fs");
    const [file, root] = process.argv.slice(1);
    let doc = {};
    try { doc = JSON.parse(fs.readFileSync(file, "utf8")); } catch { doc = {}; }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) doc = {};
    doc.hasCompletedOnboarding = true;
    if (!doc.projects || typeof doc.projects !== "object" || Array.isArray(doc.projects)) doc.projects = {};
    const entry = doc.projects[root] && typeof doc.projects[root] === "object" ? doc.projects[root] : {};
    entry.hasTrustDialogAccepted = true;
    doc.projects[root] = entry;
    fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  ' "$SANDBOX_HOME/.claude.json" "$ROOT"
  # The sandbox home is the login truth: a gateway base URL or a pinned client cert / config dir
  # inherited from the invoking shell would point the real CLI at something else.
  export HOME="$SANDBOX_HOME"
  unset ANTHROPIC_BASE_URL CLAUDE_CODE_CLIENT_CERT CLAUDE_CODE_CLIENT_KEY CLAUDE_CONFIG_DIR
  # preflight: run the real CLI's own auth status under HOME=DIR. This launcher never starts a
  # login and never types into one — a not-logged-in sandbox home is refused up front (exit 3)
  # instead of surfacing later as a browser OAuth prompt inside a dev session.
  # --routed-only skips it: that instance's sessions reach their model through CTM's proxy with the
  # per-session token CTM hands the CLI, so no login is expected (and none must be present).
  if [[ "$ROUTED_ONLY" == "1" ]]; then
    echo "[dev] Sandbox home ready: HOME=$SANDBOX_HOME (routed-only: no claude login checked or expected)"
  else
    set +e
    HOME="$SANDBOX_HOME" "$NODE_BIN" "$ROOT/tools/sandbox-cli.js" run --home "$SANDBOX_HOME" --require-claude-auth -- /usr/bin/true
    _sandbox_preflight_status="$?"
    set -e
    if [[ "$_sandbox_preflight_status" -ne 0 ]]; then
      echo "[dev] --sandbox-home refused: claude is not logged in under $SANDBOX_HOME (sandbox-cli preflight exit $_sandbox_preflight_status); dev.sh never starts a login" >&2
      exit 3
    fi
    echo "[dev] Sandbox home ready: HOME=$SANDBOX_HOME (claude is logged in there)"
  fi
fi

# Clean up stale dev/e2e data dirs older than 24h (from crashed sessions)
find /tmp -maxdepth 1 -name "memda-dev-*" -type d -mmin +1440 -exec rm -rf {} + 2>/dev/null || true
find /tmp -maxdepth 1 -name "memda-e2e-*" -type d -mmin +1440 -exec rm -rf {} + 2>/dev/null || true
find /tmp -maxdepth 1 -name "ctm-dev-*" -type d -mmin +1440 -exec rm -rf {} + 2>/dev/null || true

# Run in foreground so Ctrl+C stops it cleanly while keeping the shell trap alive.
# The service entry gates every server start on crash recovery and migration.
# It exits 42 for an intentional restart. The production launchd service
# respawns that exit; the dev launcher must provide the same contract so restart
# verification does not turn into a permanent shutdown and data-dir cleanup.
cd "$ROOT"
while true; do
  "$NODE_BIN" packages/ctm/bin/ctm-service-entry.js &
  CTM_DEV_CHILD_PID="$!"
  set +e
  wait "$CTM_DEV_CHILD_PID"
  status="$?"
  set -e
  CTM_DEV_CHILD_PID=""
  if [[ "$status" -eq 42 ]]; then
    echo "[dev] CTM requested restart; relaunching on :$DEV_CTM_PORT ..."
    sleep 0.2
    continue
  fi
  exit "$status"
done
