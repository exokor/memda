#!/bin/sh
#
# The ONE supported container PID 1 entry.
#
# Standard shell exec, deliberately NOT Node's experimental `process.execve`: Node documents that
# `process.execve` discards outstanding resources without cleanup, and every resource this
# preparation opens must be settled before the application starts anyway.
#
# Contract:
#   1. run the payload's own container-entry.js PREP operation under the KNOWN base-image Node, which
#      is a metadata/bootstrap interpreter only;
#   2. capture the ONE verified absolute raw Node path it writes on stdout (stdout is the protocol:
#      diagnostics go to stderr);
#   3. reject an empty, relative, multi-line or control-bearing capture -- and because this script runs
#      under `set -e`, a non-zero preparation stops it BEFORE the application;
#   4. clear the ambient npm/node injection points (`NODE_OPTIONS`, `NODE_PATH`, `npm_execpath`,
#      `npm_node_execpath`), put the verified raw Node's own directory first on PATH, change to the
#      Memda directory and `exec` the ACTUAL raw selected Node on the fixed application entry.
#
# The application entry is one of TWO fixed files, chosen by MEMDA_CLOUD_ROLE
# — unset or `agent` runs the full agent
# (packages/agent/agent.js); `telemetry` runs the telemetry-only collector (packages/agent/bin/telemetry-server.js,
# the hosted create-memda app at 256 MB). Any other value fails BEFORE preparation. The role names a
# file; it is never a path, script or option.
#
# PID 1 is this shell and then the real application: there is no extra supervisor, no Node22 proxy, no MCP
# executor and no arbitrary script/runtime/environment option. Graceful SIGTERM behaviour depends
# entirely on the actual agent's own handlers; this script claims no improvement to it. Nothing is
# cleaned up after the `exec`, and nothing of the preparation is left open when the child exits 0.
#
# Test seam: the LITERAL assignment below is the whole fixture surface. A test copies this script into
# a throwaway directory and rewrites EXACTLY this one line (asserting a single occurrence) so a stub
# bootstrap can stand in for the base image's Node. There is deliberately no environment variable, no
# argv option and no PATH lookup for the bootstrap itself.

set -eu

BOOTSTRAP_NODE=/usr/local/bin/node

fail() {
  printf '%s\n' "container-entry: $1" >&2
  exit 1
}

# The payload root, derived from THIS script's own physical directory (never from cwd, never from an
# environment variable). `pwd -P` resolves a symlinked directory component.
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P) || fail "the entry script directory is unavailable"
root=$(CDPATH= cd -- "$script_dir/../../.." && pwd -P) || fail "the payload root is unavailable"

prep="$root/packages/agent/bin/container-entry.js"
[ -f "$prep" ] || fail "the container preparation program is missing"

role=${MEMDA_CLOUD_ROLE-}
case "$role" in
  ''|agent) app="$root/packages/agent/agent.js" ;;
  telemetry) app="$root/packages/agent/bin/telemetry-server.js" ;;
  *) fail "unknown MEMDA_CLOUD_ROLE (expected agent or telemetry)" ;;
esac
[ -f "$app" ] || fail "the selected application entry is missing"

# The metadata bootstrap must be protected too: a preload would execute before its first guard.
NODE_OPTIONS=''
NODE_PATH=''
export NODE_OPTIONS NODE_PATH
unset npm_execpath npm_node_execpath

raw=$("$BOOTSTRAP_NODE" "$prep") || fail "container preparation failed"

[ -n "$raw" ] || fail "container preparation reported no runtime executable"

case "$raw" in
  /*) ;;
  *) fail "container preparation did not report an absolute runtime executable" ;;
esac

newlines=$(printf '%s\n' "$raw" | wc -l | tr -d ' ')
[ "$newlines" = "1" ] || fail "container preparation reported more than one line"

cr=$(printf '\r')
case "$raw" in
  *"$cr"*) fail "container preparation reported a control character" ;;
esac

[ -x "$raw" ] || fail "the reported runtime executable is not executable"

node_dir=${raw%/*}

# Clear the ambient Node/npm injection points in the child environment, then put the verified raw
# Node's own directory first so node-gyp, and anything else that shells out to `node`, resolves to the
# SAME authenticated runtime the application runs on.
PATH="$node_dir${PATH:+:$PATH}"
export PATH

cd "$root/packages/agent" || fail "the memda application directory is unavailable"

exec "$raw" "$app"
