#!/bin/bash
# launchd entrypoint for the CTM primary.
#
# The runtime lane is decided by THIS application root's OWN declared
# `memdaRuntime` role, read through the fixed tools/node-bin.sh `--role`
# interface — never by an environment variable, argv or the current directory.
#
#   * PUBLIC (a shipped managed payload): the qualified raw runtime that
#     tools/managed-node-bin.js proves from the root's own retained receipt and
#     policy is exec'd. There is NO branded/stable-marker ladder and NO npm
#     dependency/repair preflight in this lane: those resolve through the
#     user's PATH npm and would mutate the authenticated runtime closure. A
#     qualified installation's dependencies are verified by the installer;
#     runtime repair is offered through the qualified CLI start / native health.
#   * SOURCE (an owner checkout): the historical behavior below, unchanged —
#     CTM_LAUNCH_NODE_BIN, the codesign identity ladder, the .node-version pin
#     gate, the stable cache candidate and the boot preflights.
#
# `exec` replaces this shell with the node process, so launchd's KeepAlive
# supervises node directly. The service entry is always resolved from this
# script's OWN physical code root, so no environment variable can point the exec
# at another tree.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
SERVER="$ROOT/packages/ctm/bin/ctm-service-entry.js"

# Exec the chosen runtime — or, under CTM_LAUNCH_PRINT_CHOICE (tests), print the path it WOULD exec
# and exit 0 without launching the server. Keeps the candidate ladder below assertable end-to-end.
_exec_choice() {
  local bin="$1"; shift
  if [ -n "${CTM_LAUNCH_PRINT_CHOICE:-}" ]; then printf '%s\n' "$bin"; exit 0; fi
  exec "$bin" "$SERVER" "$@"
}

# ── the runtime lane of THIS application root ────────────────────────────────────────────────────
ROLE=""
if ! ROLE="$(bash "$ROOT/tools/node-bin.sh" --role)"; then
  echo "[ctm-launch] could not establish the runtime role of $ROOT (see the node-bin diagnostic above)" >&2
  exit 78
fi

case "$ROLE" in
  public)
    # The fixed helper proves this root's own qualified tuple and prints the raw runtime it proved.
    # CTM_LAUNCH_NODE_BIN is deliberately IGNORED here: it is a SOURCE/test injection point, and
    # honouring it in a managed payload would let an ambient 25 runtime (or a caller) become the
    # service runtime for a tree that was qualified for exactly one other tuple.
    NODE_BIN=""
    if ! NODE_BIN="$(bash "$ROOT/tools/node-bin.sh")"; then
      echo "[ctm-launch] $ROOT is a PUBLIC managed payload whose qualified runtime could not be proved" >&2
      exit 78
    fi
    case "$NODE_BIN" in
      /*) ;;
      *)
        echo "[ctm-launch] the managed runtime proof returned no absolute runtime path; refusing to start" >&2
        exit 78
        ;;
    esac
    if [ ! -x "$NODE_BIN" ]; then
      echo "[ctm-launch] the proved managed runtime is not an executable file; refusing to start" >&2
      exit 78
    fi
    _exec_choice "$NODE_BIN" "$@"
    ;;
  source)
    ;;
  *)
    echo "[ctm-launch] $ROOT declares an unrecognised runtime role; refusing to start" >&2
    exit 78
    ;;
esac

# ── SOURCE lane (owner checkout): unchanged ──────────────────────────────────────────────────────
# CTM_LAUNCH_NODE_BIN lets a test inject the pinned node without running node-bin.sh.
NODE_BIN="${CTM_LAUNCH_NODE_BIN:-"$(bash "$ROOT/tools/node-bin.sh")"}"
PINNED_V="$("$NODE_BIN" -v 2>/dev/null)"

# npm-dependency preflight. This is a launchd boot path with KeepAlive: if we refused to exec
# here on a broken-deps verdict, launchd would just respawn us into the same refusal every
# ~5s (a spiral that never converges, same failure shape the sqlite-driver check below was
# written to avoid). So this block NEVER blocks the exec below -- a failed repair still falls
# through to the exec (launchd respawn, but the marker below prevents a hot-loop of `npm
# install` itself).
#
# the CTM package's OWN missing/invalid pure-JS deps (e.g. a merge that added a runtime
# dependency to package.json without the checkout getting `npm install`) are REPAIRED here,
# via ctm-deps-preflight.js reusing the same marker-guarded attemptDepsRepair primitive
# memda's supervisor uses: one `npm install` attempt per manifest hash, with a crash-safe
# marker written BEFORE the install runs so a mid-install crash can't hot-loop. This is
# necessary because the CTM server process dies at `require` time on a missing module --
# before any in-process repair (unlike memda, which has a supervisor watching a child
# process and can repair after the fact) ever gets a chance to run.
#
# memda's deps are NOT repaired here -- its own supervisor + lib/memda-deps-repair.js already
# does that correctly at runtime (memda runs as a supervised child, so a require-time crash
# there IS observable and repairable in-process). memda stays on the plain doctor check
# (log-only, evidence for the daemon's own preflight / repair latch).
#
# Repair is gated on CTM_LAUNCH_PRINT_CHOICE being empty: tests exercising the runtime-identity
# candidate ladder must never spawn a real `npm install`. Under PRINT_CHOICE the doctor check
# still runs (pure npm-manifest/node_modules inspection, no process spawn, cheap enough to run
# even in those tests) so they can assert the deps log was written without a second invocation.
DEPS_DOCTOR="$ROOT/tools/deps-doctor.js"
CTM_DEPS_PREFLIGHT="$ROOT/packages/ctm/bin/ctm-deps-preflight.js"
if [ -f "$DEPS_DOCTOR" ]; then
  # Per-user log dir, never a fixed world-writable /tmp path (predictable /tmp
  # names are symlink-attackable on multi-user systems). CTM_DEPS_LOG_DIR is a
  # test override.
  DEPS_LOG_DIR="${CTM_DEPS_LOG_DIR:-$HOME/.memda/logs}"
  mkdir -p "$DEPS_LOG_DIR" 2>/dev/null || DEPS_LOG_DIR="${TMPDIR:-/tmp}"
  DEPS_LOG="$DEPS_LOG_DIR/ctm-boot-deps-check.log"
  : >"$DEPS_LOG"
  # $PKG is only the stable LOG LABEL (the tests assert the `=== <label> ===` lines), never a
  # path: the package directory in THIS tree is probed rather than assumed, so the block runs
  # wherever the packages actually live. PKG_DIR is the directory that package has here.
  for PKG in ctm memda; do
    if [ "$PKG" = "ctm" ]; then
      PKG_CANDIDATES="packages/ctm"
    else
      PKG_CANDIDATES="packages/agent memda"
    fi
    PKG_DIR=""
    for CAND in $PKG_CANDIDATES; do
      if [ -d "$ROOT/$CAND" ]; then PKG_DIR="$CAND"; break; fi
    done
    if [ -n "$PKG_DIR" ]; then
      if [ "$PKG" = "ctm" ] && [ -f "$CTM_DEPS_PREFLIGHT" ]; then
        # NB plain string, not a bash array: the default macOS /bin/bash is 3.2,
        # where "${ARR[@]}" on an EMPTY array under `set -u` throws "unbound
        # variable" instead of expanding to nothing (a bash 4+ behavior this
        # script cannot assume). An unquoted single flag is safe here because
        # it never contains whitespace.
        REPAIR_FLAG=""
        [ -z "${CTM_LAUNCH_PRINT_CHOICE:-}" ] && REPAIR_FLAG="--repair"
        DEPS_RC=0
        {
          echo "=== $PKG ==="
          "$NODE_BIN" "$CTM_DEPS_PREFLIGHT" "$ROOT/$PKG_DIR" --node "$NODE_BIN" --marker-dir "$DEPS_LOG_DIR" $REPAIR_FLAG
        } >>"$DEPS_LOG" 2>&1 || DEPS_RC=$?
        if [ "$DEPS_RC" -ne 0 ]; then
          echo "[ctm-launch] deps preflight verdict non-clean for $PKG (rc=$DEPS_RC) -- see $DEPS_LOG (boot continues)" >&2
        fi
      else
        {
          echo "=== $PKG ==="
          "$NODE_BIN" "$DEPS_DOCTOR" "$ROOT/$PKG_DIR" \
            || echo "[ctm-launch] deps preflight verdict non-clean for $PKG (rc=$?) -- boot continues; server-side deps repair owns the runtime response"
        } >>"$DEPS_LOG" 2>&1
      fi
    fi
  done
fi

# Self-heal the native SQLite driver BEFORE exec'ing the server. A hard power-off can leave
# better_sqlite3.node torn on disk, and a Homebrew node upgrade can leave it built for the wrong
# ABI. The server DETECTS this but cannot hot-reload a native module mid-process, so it wedges
# the boot: DB-owner worker dies -> "Database not initialized" everywhere -> no port bound ->
# launchd respawns into the SAME broken state every ~5s (a respawn spiral that never converges).
# Running the preflight here rebuilds the driver if needed, so the fresh `exec` below loads a good
# binary. It is cheap on the happy path (a require + smoke-test that early-returns when the ABI
# already matches) and only does the heavy `npm rebuild` when the driver is genuinely broken.
# Best-effort: a failure here never blocks the boot — the server's own in-process repair still runs.
# Skipped under CTM_LAUNCH_PRINT_CHOICE: it is irrelevant to runtime selection and needs a real DB.
# Placed AFTER the deps preflight above so a repair that (re)installs a native module can still
# be fixed up by this check (e.g. a fresh `npm install` landing an ABI-mismatched prebuilt).
CHECK_DRIVER="$ROOT/packages/ctm/bin/check-sqlite-driver.js"
if [ -z "${CTM_LAUNCH_PRINT_CHOICE:-}" ] && [ -f "$CHECK_DRIVER" ]; then
  ( cd "$ROOT/packages/ctm" && "$NODE_BIN" "$CHECK_DRIVER" ) >/tmp/ctm-boot-sqlite-check.log 2>&1 \
    || echo "[ctm-launch] sqlite driver preflight reported a problem; see /tmp/ctm-boot-sqlite-check.log (boot continues; server self-repair still applies)" >&2
fi

# Prefer a STABLE-IDENTITY node so macOS TCC grants (e.g. the "Coding Task Manager would like to
# access data from other apps" prompt) PERSIST across restarts. macOS keys a TCC grant to the
# binary's code-signing Designated Requirement: a notarized / Developer-ID-signed node keeps its
# grant; the self-signed bundle node or an ad-hoc PATH node does not → it re-prompts every restart.
# The notarized node + Dev-ID-signed bundle are provisioned off the boot path by
# tools/ensure-stable-node.js (run from restart-ctm.sh); here we only PREFER whatever is present.
# Every candidate is gated on an exact version match with the pinned node, so a `.node-version`
# bump can never select a mismatched-ABI runtime (preserves the "upgrade = edit .node-version"
# guarantee, and the daemon's native modules stay ABI-correct).
_ver_match() { [ -x "$1" ] && [ "$("$1" -v 2>/dev/null)" = "$PINNED_V" ]; }
# Does this binary carry a stable code-signing Team Identifier (Developer-ID signed)? Signal that a
# TCC/Full-Disk-Access grant will PERSIST and that prompts show a branded name. A fast local read.
# NB this alone CANNOT distinguish "our branded CTM bundle" from the bare notarized node — the
# notarized node is also Developer-ID signed (by the Node.js Foundation team). The discriminator
# is the code-signing IDENTIFIER (see _is_ctm_bundle_identity).
# NB capture codesign's output FIRST, then match the string — do NOT pipe `codesign | grep -q`.
# `grep -q` exits on the first match and closes the pipe; codesign then dies with SIGPIPE (141), and
# under `set -o pipefail` (above) the pipeline is reported as FAILED even though the pattern matched.
# That false-negative is exactly what made the daemon keep running the wrong node. Capturing to a
# var runs codesign to completion (exit 0), then a here-string grep has no upstream to kill.
_has_team_id() { local o; o="$(codesign -dv "$1" 2>&1)" || true; grep -q '^TeamIdentifier=[A-Z0-9]' <<<"$o"; }
# Is this binary OUR branded CTM bundle (Identifier=com.memda.ctm)? That is the EXACT identity the
# Full Disk Access banner tells the user to grant ("Coding Task Manager.app"). The notarized node's
# Identifier is "node", so this cleanly separates the two.
_is_ctm_bundle_identity() { local o; o="$(codesign -dv "$1" 2>&1)" || true; grep -q '^Identifier=com\.memda\.ctm$' <<<"$o"; }

CTM_BUNDLE="$HOME/.memda/bundles/Coding Task Manager.app/Contents/MacOS/Coding Task Manager"

# 0) The branded CTM bundle (Identifier=com.memda.ctm) — the EXACT identity the FDA banner asks the
#    user to grant Full Disk Access to. Prefer it ABOVE the stable-node marker. WHY first: the marker
#    written by ensure-stable-node.js can point at the bare notarized node ("node", the Node.js Foundation team);
#    because that node IS Developer-ID signed it would satisfy a naive "has a Team Identifier" check
#    and win — the daemon then runs as "node", the user's grant to "Coding Task Manager.app" never
#    applies, and the macOS "network volume"/FDA prompt recurs on EVERY restart. Checking THIS bundle
#    path + its com.memda.ctm identity makes the grant-matching runtime authoritative. Gated on the
#    version (ABI) match too. Costs one fast `codesign -dv` read per boot (boots are rare); on a
#    no-Dev-ID machine the bundle is absent/self-signed so this falls through with no behavior change.
if _ver_match "$CTM_BUNDLE" && _is_ctm_bundle_identity "$CTM_BUNDLE" && _has_team_id "$CTM_BUNDLE"; then
  _exec_choice "$CTM_BUNDLE" "$@"
fi
# 1) The stable daemon node chosen by tools/ensure-stable-node.js (run off the boot path from
#    restart-ctm.sh). On a machine WITHOUT a Developer ID this is the bare notarized node — the best
#    stable identity available there. Version-gated; the version check rejects a stale marker.
MARKER="$HOME/.memda/.stable-daemon-node"
if [ -f "$MARKER" ]; then
  STABLE_NODE="$(head -n1 "$MARKER" 2>/dev/null)"
  if [ -n "$STABLE_NODE" ] && _ver_match "$STABLE_NODE"; then
    _exec_choice "$STABLE_NODE" "$@"
  fi
fi
# 2) Notarized node handed in by the downloadable Developer-ID Memda.app.
if [ -n "${MEMDA_NOTARIZED_NODE:-}" ] && _ver_match "$MEMDA_NOTARIZED_NODE"; then
  _exec_choice "$MEMDA_NOTARIZED_NODE" "$@"
fi
# 2.5) The adopted Developer-ID-notarized Memda.app's vendored node (create-memda
#    ensureNotarizedBrandedApp) — branded "Memda" AND grant-persisting, for no-Dev-ID machines.
#    Gated on the version match + a stable Team Identifier (skips a self-signed/wrong bundle).
BRANDED_APP_NODE="$HOME/.memda/notarized-app/Memda.app/Contents/Resources/node"
if _ver_match "$BRANDED_APP_NODE" && _has_team_id "$BRANDED_APP_NODE"; then
  _exec_choice "$BRANDED_APP_NODE" "$@"
fi
# 3) Notarized node we provisioned ourselves (~/.memda/notarized-node) — stable but anonymous
#    ("node"); the fallback for machines without a Developer ID.
NOTARIZED_NODE="$HOME/.memda/notarized-node/bin/node"
if _ver_match "$NOTARIZED_NODE"; then
  _exec_choice "$NOTARIZED_NODE" "$@"
fi
# 4) The branded bundle node even if only self-signed (branded name, but may re-prompt).
if _ver_match "$CTM_BUNDLE"; then
  _exec_choice "$CTM_BUNDLE" "$@"
fi
# 5) Last resort: the pinned node (ABI-correct, but no stable TCC identity → may re-prompt).
_exec_choice "$NODE_BIN" "$@"
