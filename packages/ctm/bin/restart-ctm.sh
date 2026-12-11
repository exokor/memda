#!/bin/bash
# Graceful CTM restart via its supervisor: launchd on macOS, systemd --user on Linux.
# Tries the API first (graceful shutdown + supervisor auto-respawn). If the supervisor does NOT
# bring CTM back -- launchd can park CTM's deliberate graceful exit (code 42) instead of
# respawning, and a systemd unit can sit in its Restart=on-failure wait -- this RECOVERS via the
# supervisor and verifies again, so an API restart never silently leaves CTM down (the old script
# just exit 1'd here).
# A slow restore-storm boot is NOT force-restarted: we only recover when the supervisor reports no
# running/coming-back process for the job/unit. NO bash watchers or nohup -- the supervisor respawns.
# Supervisor detection (mirrors lib/restart-guard.js -> restartSupervisorOf, the API door's own
# supervisor naming): `launchd` on Darwin; `systemd` on Linux when `systemctl --user` knows the unit
# (CTM_SYSTEMD_UNIT, default ctm.service); otherwise `none` -- this script then only waits for
# /api/health and reports the timeout, never calling launchd (see _restart_supervisor).
#
# Exit codes: 0 restarted and healthy
#             1 refused/failed (guard 409, never healthy, recovery failed)
#             76 dependency preflight refused
CTM_PORT="${CTM_PORT:-3456}"
LABEL="com.memda.server"
# No default here -- the live unit is resolved below (env var, else the port owner, else the
# first enabled unit) BEFORE any supervisor probe or action. macOS leaves this empty (it uses $LABEL).
CTM_SYSTEMD_UNIT="${CTM_SYSTEMD_UNIT:-}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# The supervisor that respawns CTM, or `none`:
#   launchd -- Darwin. CTM runs as the launchd job $LABEL.
#   systemd -- Linux AND `systemctl --user show <unit>` knows the unit (LoadState != not-found).
#   none    -- anything else. Nothing respawns CTM, so the script only waits for health and reports.
# Read-only probes only (`uname`; `systemctl --user show`). The name mirrors the JS
# lib/restart-guard.js -> restartSupervisorOf, the API door's own supervisor naming; the script asks
# the supervisor directly because it has to be right BEFORE it acts, not just report what launched it.
_restart_supervisor() {
  case "$(uname -s)" in
    Darwin) printf 'launchd\n' ;;
    Linux)
      local load_state
      load_state="$(systemctl --user show "$CTM_SYSTEMD_UNIT" -p LoadState 2>/dev/null | sed -n 's/^LoadState=//p')"
      case "$load_state" in
        ""|not-found) printf 'none\n' ;;
        *) printf 'systemd\n' ;;
      esac
      ;;
    *) printf 'none\n' ;;
  esac
}
# `is-enabled`'s answer (enabled/disabled/masked/...), read-only. Kept on the `show` verb so the
# script's "read-only probes only" invariant (restart-ctm-kickstart-ledger.test.js) still holds.
_systemd_unit_file_state() {
  systemctl --user show "$1" -p UnitFileState 2>/dev/null | sed -n 's/^UnitFileState=//p'
}

# The unit that runs the LIVE CTM, in order -- $CTM_SYSTEMD_UNIT if set; else the unit owning the
# process listening on $CTM_PORT (/proc/<pid>/cgroup); else the first enabled unit among memda.service
# (the checkout unit) and ctm.service (the legacy unit); else today's default. Read-only throughout.
# CTM_PROC_ROOT is a test seam (a fake /proc on a host that has none); unset it keeps /proc.
_resolve_ctm_unit() {
  local pid="" unit="" cgroup_file
  local proc_root="${CTM_PROC_ROOT:-/proc}"
  if [[ -d "$proc_root" ]]; then
    if command -v lsof >/dev/null 2>&1; then
      pid="$(lsof -nP -iTCP:"$CTM_PORT" -sTCP:LISTEN -t 2>/dev/null | head -n1)"
    fi
    if [[ -z "$pid" ]] && command -v ss >/dev/null 2>&1; then
      pid="$(ss -ltnp 2>/dev/null | sed -n "s/.*:${CTM_PORT}[[:space:]].*pid=\([0-9][0-9]*\).*/\1/p" | head -n1)"
    fi
    if [[ -n "$pid" ]]; then
      cgroup_file="$proc_root/$pid/cgroup"
      unit="$(sed -n 's|.*/\([^/]*\.service\)$|\1|p' "$cgroup_file" 2>/dev/null | head -n1)"
      if [[ -n "$unit" ]]; then printf '%s\n' "$unit"; return 0; fi
    fi
  fi
  local candidate
  for candidate in memda.service ctm.service; do
    if [[ "$(_systemd_unit_file_state "$candidate")" == "enabled" ]]; then printf '%s\n' "$candidate"; return 0; fi
  done
  printf 'ctm.service\n'
}

# Resolve the unit ONCE, before any supervisor probe or action (Linux only).
if [[ -z "$CTM_SYSTEMD_UNIT" && "$(uname -s)" == "Linux" ]]; then
  CTM_SYSTEMD_UNIT="$(_resolve_ctm_unit)"
fi
SUPERVISOR="$(_restart_supervisor)"

# The noun a message uses for the recovery action, so a Linux run never says "launchd".
_recovery_label() {
  case "$SUPERVISOR" in
    launchd) printf 'launchd kickstart' ;;
    systemd) printf 'systemd start' ;;
    *) printf 'supervisor recovery' ;;
  esac
}

# (attributable restarts): the requester header
# apiRestartCtm (lib/restart-ledger.js -> requesterFromRequest) parses off
# `X-CTM-Restart-Requester`. `tty` is best-effort (redirected stdin has none).
# NB: `tty` itself prints "not a tty" to STDOUT (not stderr) and exits non-zero
# when stdin isn't a terminal -- `$(tty 2>/dev/null || echo 'no-tty')` would
# capture BOTH lines (tty's own "not a tty" AND the fallback echo), producing a
# multi-line value that breaks the curl -H header below. Only stdout matters here.
if _RESTART_REQUESTER_TTY="$(tty 2>/dev/null)" && [[ -n "$_RESTART_REQUESTER_TTY" ]]; then
  :
else
  _RESTART_REQUESTER_TTY="no-tty"
fi
# When the caller already knows its own
# label -- an agent, a fleet helper, the ops doc -- `$CTM_RESTART_REQUESTER` is used VERBATIM instead
# of the derived default, so the row names the real requester. Unset/empty keeps today's default exactly.
if [[ -n "${CTM_RESTART_REQUESTER:-}" ]]; then
  RESTART_REQUESTER_HEADER="$CTM_RESTART_REQUESTER"
else
  RESTART_REQUESTER_HEADER="${USER:-unknown} pid=$$ tty=${_RESTART_REQUESTER_TTY} session=${CTM_SESSION_ID:-}"
fi
# The script's own action rides the SAME header the identity does, so the SERVER-side
# apiRestartCtm row is attributed `action:script` exactly as this script's own ledger row already is
# (lib/restart-ledger.js#requesterFromRequest parses it, validated against the closed set). The URL is
# deliberately left bare -- tests-integration/restart-ctm-kickstart-ledger.test.js:309 forbids a query.
RESTART_REQUESTER_HEADER="${RESTART_REQUESTER_HEADER} action=script"

# Ledgers ONE JSON restart-ledger entry through the SAME lib/restart-ledger.js
# writer the server uses (bin/restart-ledger-append.js, a thin CLI wrapper) --
# never silent, never a bash reimplementation of JSONL rotation. Best-effort:
# a failure to ledger must never block the restart itself.
_ledger_write() {
  local method="$1" reason="$2" force_flag="$3" restart_id="${4:-}" stage="${5:-}"
  local node_bin ledger_repo_root action parent_command
  ledger_repo_root="$(cd "$SCRIPT_DIR/../../.." && pwd)"
  node_bin="$(bash "$ledger_repo_root/tools/node-bin.sh" 2>/dev/null || command -v node 2>/dev/null || true)"
  [[ -z "$node_bin" ]] && return 0
  # The script's own closed-set action (`script` / `script-kickstart`), the running pid, and the
  # first 200 chars of the command that invoked this script (so a script run with no session id is
  # still nameable). All three ride the PAYLOAD node's env -- `_RESTART_LEDGER_PID` was previously set
  # only on the append call, so every script row read `pid:null`.
  action="script"
  [[ "$method" == "script-kickstart" ]] && action="script-kickstart"
  parent_command="$(ps -o command= -p "$PPID" 2>/dev/null | cut -c1-200)"
  local payload
  payload="$(_RESTART_LEDGER_PID="$$" _RESTART_LEDGER_ACTION="$action" _RESTART_LEDGER_PARENT_COMMAND="$parent_command" _RESTART_REQUESTER_TTY="$_RESTART_REQUESTER_TTY" \
  "$node_bin" -e '
    const method = process.argv[1];
    const reason = process.argv[2];
    const force = process.argv[3] === "true";
    const restartId = process.argv[4] || "";
    const stage = process.argv[5] || "";
    const payload = {
      method, reason, force,
      requester: { source: "script", user: process.env.USER || "unknown", pid: Number(process.env._RESTART_LEDGER_PID) || null, tty: process.env._RESTART_REQUESTER_TTY || "", sessionId: process.env.CTM_SESSION_ID || "", action: process.env._RESTART_LEDGER_ACTION || "script", parentCommand: String(process.env._RESTART_LEDGER_PARENT_COMMAND || "").slice(0, 200) },
      guardVerdict: { blocked: false, blockers: [] },
    };
    if (restartId) payload.restartId = restartId;
    if (stage) {
      payload.stage = stage;
      payload.readiness = { ok: false, source: "restart-ctm.sh", reason };
      payload.rollback = { verdict: "not_available", reason: "restart_does_not_switch_artifact" };
      payload.error = {
        code: reason === "kickstart_failed"
          ? "CTM_RESTART_KICKSTART_FAILED"
          : "CTM_RESTART_HEALTH_TIMEOUT",
      };
    }
    process.stdout.write(JSON.stringify(payload));
  ' "$method" "$reason" "$force_flag" "$restart_id" "$stage" 2>/dev/null)"
  [[ -z "$payload" ]] && return 0
  _RESTART_REQUESTER_TTY="$_RESTART_REQUESTER_TTY" _RESTART_LEDGER_PID="$$" \
    "$node_bin" "$SCRIPT_DIR/restart-ledger-append.js" <<<"$payload" >/dev/null 2>&1 || true
}

_extract_restart_id() {
  local node_bin
  node_bin="$(bash "$SCRIPT_DIR/../../../tools/node-bin.sh" 2>/dev/null || command -v node 2>/dev/null || true)"
  [[ -z "$node_bin" ]] && return 0
  "$node_bin" -e '
    let raw = "";
    process.stdin.on("data", chunk => raw += chunk);
    process.stdin.on("end", () => {
      try {
        const value = String(JSON.parse(raw).restart_id || "");
        if (/^restart-[A-Za-z0-9._:-]+$/.test(value)) process.stdout.write(value);
      } catch { /* expected: malformed response body yields no restart id */ }
    });
  '
}

# Provision a STABLE-IDENTITY daemon node BEFORE the restart, so the node launchd respawns runs
# under a notarized / Developer-ID-signed identity whose macOS TCC grants persist across restarts
# (stops the recurring "access data from other apps" prompt). Best-effort and OFF the launchd boot
# path: the FIRST run may download the notarized Node once (cached under ~/.memda/notarized-node);
# every later run is instant. Never blocks the restart — ctm-launch.sh just prefers the result.
if [[ "$(uname -s)" == "Darwin" ]]; then
  REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
  PROV_NODE="$(bash "$REPO_ROOT/tools/node-bin.sh" 2>/dev/null || command -v node 2>/dev/null || true)"
  if [[ -n "$PROV_NODE" && -f "$REPO_ROOT/tools/ensure-stable-node.js" ]]; then
    STABLE_NODE="$("$PROV_NODE" "$REPO_ROOT/tools/ensure-stable-node.js" 2>/dev/null || true)"
    [[ -n "$STABLE_NODE" ]] && echo "Stable daemon node: $STABLE_NODE"
  fi
fi

# The
# restart guard (lib/restart-guard.js -> apiRestartCtm) returns 409 with a blocker list
# when running/approval-waiting sessions exist. Every real caller used to hardcode
# ?force=true, making the guard dead code. Default here is now the GUARDED call; --force
# opts back into the old unconditional behavior.
FORCE=false
# `--yes` acknowledges a NON-BLOCKING restart warning without the interactive y/N, for a caller
# that is deliberately unattended. It never waives a real block (the guard 409 still refuses).
ASSUME_YES=false
for _arg in "$@"; do
  case "$_arg" in
    --force) FORCE=true ;;
    --yes) ASSUME_YES=true ;;
  esac
done

# CTM_PORT (above) already overrides the target port -- reused here so tests can point
# this script at a throwaway local HTTP server without touching the primary (3456).

# deps preflight
# Runs BEFORE any restart action, on every branch below (the graceful-API path and the
# supervisor-recovery path alike) -- unlike the sqlite-driver check inside
# _recover_via_supervisor, which only guards the recovery branch. A refusal here means
# npm dependencies (not just the native sqlite driver) are known-broken and a restart
# would just respawn into the same broken state. CTM_SKIP_DEPS_PREFLIGHT=1 skips this
# block entirely (tests / an operator who already knows deps are fine).
if [[ "${CTM_SKIP_DEPS_PREFLIGHT:-}" != "1" ]]; then
  DEPS_REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
  DEPS_NODE_BIN="$(bash "$DEPS_REPO_ROOT/tools/node-bin.sh" 2>/dev/null || command -v node 2>/dev/null || true)"
  if [[ -n "$DEPS_NODE_BIN" && -f "$DEPS_REPO_ROOT/tools/deps-doctor.js" ]]; then
    # Per-user log dir, never a fixed world-writable /tmp path (predictable
    # /tmp names are symlink-attackable on multi-user systems).
    DEPS_LOG_DIR="${CTM_DEPS_LOG_DIR:-$HOME/.memda/logs}"
    mkdir -p "$DEPS_LOG_DIR" 2>/dev/null || DEPS_LOG_DIR="${TMPDIR:-/tmp}"
    # $PKG is only the stable LOG LABEL -- it names the log file and the operator-facing message,
    # and the tests key off it. The DIRECTORY it stands for is probed, never assumed: the OSS
    # export keeps these packages under `packages/` (ctm, agent) instead of the checkout's own
    # directory names, where `$DEPS_REPO_ROOT/$PKG` names nothing and deps-doctor would be pointed
    # at a missing tree. The probe falls back to the label itself, so a tree with neither layout
    # keeps its old path.
    for PKG in ctm memda; do
      if [ "$PKG" = "ctm" ]; then
        PKG_CANDIDATES="packages/ctm"
      else
        PKG_CANDIDATES="packages/agent memda"
      fi
      PKG_DIR="$PKG"
      for CAND in $PKG_CANDIDATES; do
        if [ -d "$DEPS_REPO_ROOT/$CAND" ]; then PKG_DIR="$CAND"; break; fi
      done
      # NB: capture $? from the command DIRECTLY, not from `if ! cmd; then rc=$?`
      # -- `!` negates the exit status bash reports for $?, so that idiom would
      # capture the NEGATED code (0/1) instead of deps-doctor's real 0/76/2.
      "$DEPS_NODE_BIN" "$DEPS_REPO_ROOT/tools/deps-doctor.js" "$DEPS_REPO_ROOT/$PKG_DIR" >"$DEPS_LOG_DIR/ctm-deps-doctor-$PKG.log" 2>&1
      rc=$?
      if [[ "$rc" == "76" ]]; then
        echo "Dependency preflight FAILED for $PKG (report: $DEPS_LOG_DIR/ctm-deps-doctor-$PKG.log)."
        echo "Fix with: cd $DEPS_REPO_ROOT/$PKG_DIR && npm install   (then re-run this script)"
        exit 76
      elif [[ "$rc" != "0" ]]; then
        # exit 2 / other: doctor couldn't run -- warn and continue (verify layer; never
        # block a restart because the checker itself is broken/missing).
        echo "deps-doctor could not verify $PKG (rc=$rc) -- continuing"
      fi
    done
  fi
fi

# The restart-inhibitor refusal's own `message`, VERBATIM. It is the sentence the API
# door wrote (lib/restart-guard.js#inhibitorRefusalMessage): it names the count, each holder's reason
# and pid, and the ONE waiver (`override_inhibitors`). jq is preferred, node (this project's runtime)
# is the fallback, and the raw body is the last resort so nothing is ever silently dropped.
_print_inhibitor_refusal() {
  local body="$1"
  if command -v jq >/dev/null 2>&1; then
    local message
    message="$(echo "$body" | jq -r '.message // empty' 2>/dev/null)"
    if [[ -n "$message" ]]; then printf '%s\n' "$message"; return 0; fi
  fi
  if command -v node >/dev/null 2>&1; then
    local message
    message="$(node -e '
      let raw = "";
      process.stdin.on("data", d => raw += d);
      process.stdin.on("end", () => {
        try {
          const m = JSON.parse(raw).message;
          if (m) process.stdout.write(String(m));
        } catch { /* expected: an unparseable body falls through to the raw echo below */ }
      });
    ' <<<"$body")"
    if [[ -n "$message" ]]; then printf '%s\n' "$message"; return 0; fi
  fi
  printf '%s\n' "$body"
}

_health_ok() { curl -sf "http://localhost:${CTM_PORT}/api/health" >/dev/null 2>&1; }

# Print each NON-BLOCKING restart warning's title and detail, legibly, in whatever JSON tool is
# available. jq is preferred; node (this project's own runtime) is the fallback; the raw body is the last
# resort so nothing is silently dropped.
_print_restart_warnings() {
  local body="$1"
  if command -v jq >/dev/null 2>&1; then
    local text
    text="$(echo "$body" | jq -r '(.warnings // [])[] | "Warning: " + (.title // "") + "\n  " + (.detail // "")' 2>/dev/null)"
    if [[ -n "$text" ]]; then printf '%s\n' "$text"; return 0; fi
  fi
  if command -v node >/dev/null 2>&1; then
    local text
    text="$(node -e '
      let raw = "";
      process.stdin.on("data", d => raw += d);
      process.stdin.on("end", () => {
        try {
          const out = [];
          for (const w of (JSON.parse(raw).warnings || [])) out.push("Warning: " + (w.title || "") + "\n  " + (w.detail || ""));
          if (out.length) process.stdout.write(out.join("\n"));
        } catch { /* expected: an unparseable body falls through to the raw echo below */ }
      });
    ' <<<"$body")"
    if [[ -n "$text" ]]; then printf '%s\n' "$text"; return 0; fi
  fi
  echo "Warning: the restart may leave this computer offline."
  printf '%s\n' "$body"
}

# The ack codes (`warnings[].code`, comma-joined) a needs-ack 409 names — the ONE waiver the owner
# confirms. jq preferred, node fallback; empty when the body names none (the caller then re-sends with no
# ack flag, and the server simply answers the same confirm again — never a silent wrong waiver).
_restart_ack_codes() {
  local body="$1"
  if command -v jq >/dev/null 2>&1; then
    local codes
    codes="$(echo "$body" | jq -r '[.warnings[]?.code] | map(select(. != null)) | join(",")' 2>/dev/null)"
    [[ -n "$codes" ]] && { printf '%s' "$codes"; return 0; }
  fi
  if command -v node >/dev/null 2>&1; then
    node -e '
      let raw = "";
      process.stdin.on("data", d => raw += d);
      process.stdin.on("end", () => {
        try {
          const w = JSON.parse(raw).warnings;
          if (Array.isArray(w)) process.stdout.write(w.map((x) => x && x.code).filter(Boolean).join(","));
        } catch { /* expected: an unparseable body names no ack codes */ }
      });
    ' <<<"$body"
  fi
}

# Render the guard's JSON error body (409 payload: {error, active_sessions,
# blocking_sessions:[{id,label,status,...}], ...}) legibly, in whatever JSON tool is
# available. jq is preferred; node (this project's own runtime) is the fallback so the
# hint always renders even on a jq-less box.
_print_restart_blockers() {
  local body="$1"
  if command -v jq >/dev/null 2>&1; then
    echo "$body" | jq -r '
      (.message // .error // "Blocked: sessions awaiting approval/choice on a host that may not survive, or non-hosted active work, would be interrupted."),
      (.blocking_sessions // [] | .[] | "  - " + (.label // .id // "unknown") + " — " + (.why_text // .status // "?"))
    ' 2>/dev/null && return 0
  fi
  if command -v node >/dev/null 2>&1; then
    node -e '
      let raw = "";
      process.stdin.on("data", d => raw += d);
      process.stdin.on("end", () => {
        try {
          const d = JSON.parse(raw);
          console.log(d.message || d.error || "Blocked: sessions awaiting approval/choice on a host that may not survive, or non-hosted active work, would be interrupted.");
          for (const s of (d.blocking_sessions || [])) {
            console.log("  - " + (s.label || s.id || "unknown") + " — " + (s.why_text || s.status || "?"));
          }
        } catch (_) {
          console.log("Blocked: sessions awaiting approval/choice on a host that may not survive, or non-hosted active work, would be interrupted.");
        }
      });
    ' <<<"$body" && return 0
  fi
  echo "Blocked: sessions awaiting approval/choice on a host that may not survive, or non-hosted active work, would be interrupted."
  echo "$body"
}

# True iff the detected supervisor reports CTM running OR on its way back up -- i.e. NOT parked.
#   launchd: a live (non-zero) pid for the job (the original _launchd_running test) -- it respawned
#            CTM even if CTM is still booting and not yet answering /api/health.
#   systemd: ActiveState is active/activating/reloading/deactivating, or SubState is auto-restart
#            (the Restart=on-failure wait window). Only inactive/failed with no pending restart is
#            "parked" and worth recovering.
# Read-only: `launchctl print` / `systemctl --user show` never mutate the job/unit.
_supervisor_running() {
  case "$SUPERVISOR" in
    launchd)
      launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -qE 'pid = [1-9][0-9]*'
      ;;
    systemd)
      local show active sub
      show="$(systemctl --user show "$CTM_SYSTEMD_UNIT" -p ActiveState -p SubState -p MainPID 2>/dev/null)" || return 1
      active="$(printf '%s\n' "$show" | sed -n 's/^ActiveState=//p')"
      sub="$(printf '%s\n' "$show" | sed -n 's/^SubState=//p')"
      case "$active" in
        active|activating|reloading|deactivating) return 0 ;;
      esac
      [[ "$sub" == "auto-restart" ]] && return 0
      return 1
      ;;
    *)
      # No supervisor: never claim "parked" -- there is nothing to recover with.
      return 0
      ;;
  esac
}

_recover_via_supervisor() {
  local reason="${1:-unspecified}" label
  label="$(_recovery_label)"
  # No supervisor at all: nothing can respawn CTM, and there is no launchd on this box. Say so
  # honestly instead of calling a tool that is not installed here.
  if [[ "$SUPERVISOR" == "none" ]]; then
    echo "No restart supervisor detected: systemd --user does not know unit '$CTM_SYSTEMD_UNIT', and no other supervisor manages CTM here; cannot recover automatically."
    _ledger_write "script-kickstart" "refused:no-supervisor" "$FORCE"
    return 1
  fi
  # incident: a test drove this script at an ephemeral CTM_PORT, the API
  # call failed, and this recovery path kickstarted the REAL launchd job (which owns
  # port 3456 only) -- restarting it three times. A non-primary port
  # is by definition not the supervisor's job: refuse, ledger the refusal, and let the
  # caller see it. Only the primary port may ever reach the supervisor from here.
  if [[ "$CTM_PORT" != "3456" ]]; then
    local owner
    if [[ "$SUPERVISOR" == "launchd" ]]; then owner="launchd job $LABEL"; else owner="systemd unit $CTM_SYSTEMD_UNIT"; fi
    echo "Refusing $label: CTM_PORT=$CTM_PORT is not the primary ($owner owns port 3456 only); a dev/test instance is never restarted through $SUPERVISOR."
    _ledger_write "script-kickstart" "refused:non-primary-port CTM_PORT=$CTM_PORT" "$FORCE"
    return 1
  fi
  # Never start a unit the service manager reports disabled/masked -- a plain `start` on one is
  # exactly the shape of the incident. Refuse, ledger WHY, and return non-zero.
  if [[ "$SUPERVISOR" == "systemd" ]]; then
    local unit_state
    unit_state="$(_systemd_unit_file_state "$CTM_SYSTEMD_UNIT")"
    case "$unit_state" in
      disabled|masked)
        echo "Refusing $label: systemd unit $CTM_SYSTEMD_UNIT is $unit_state; never starting a disabled/masked unit."
        _ledger_write "script-kickstart" "refused:unit-disabled $CTM_SYSTEMD_UNIT" "$FORCE"
        return 1 ;;
    esac
  fi
  # The recovery path is a hard-restart fallback (launchd `kickstart -k`; `systemctl start`)
  # and must NEVER be silent about why the graceful API path was skipped -- ledger AND print the
  # reason before acting, every time this function runs.
  echo "Recovering via $label (reason=${reason})..."
  _ledger_write "script-kickstart" "$reason" "$FORCE"
  local REPO_ROOT NODE_BIN
  REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
  # Run the preflight under the PINNED node (not ambient PATH) so it can never rebuild
  # the native driver to a mismatched ABI. Falls back to PATH node in non-owner installs.
  NODE_BIN="$(bash "$REPO_ROOT/tools/node-bin.sh" 2>/dev/null || command -v node 2>/dev/null || true)"
  if [[ -n "$NODE_BIN" ]]; then
    echo "Checking SQLite native driver before $SUPERVISOR restart (node: $NODE_BIN)..."
    "$NODE_BIN" "$SCRIPT_DIR/check-sqlite-driver.js" >/tmp/ctm-sqlite-driver-check.log 2>&1 || {
      echo "SQLite driver preflight failed; $SUPERVISOR startup will retry self-repair."
      tail -20 /tmp/ctm-sqlite-driver-check.log 2>/dev/null || true
    }
  fi
  if [[ "$SUPERVISOR" == "launchd" ]]; then
    # hosts linger through the SIGTERM path; this fallback no longer kills sessions
    if launchctl kickstart -k "gui/$(id -u)/$LABEL" 2>/dev/null; then
      echo "Kicked via launchd."
    elif launchctl start "$LABEL" 2>/dev/null; then
      echo "Started via launchd."
    else
      echo "ERROR: launchd service '$LABEL' not installed."
      echo "Install: launchctl load ~/Library/LaunchAgents/com.memda.server.plist"
      return 1
    fi
  else
    # systemd: `start`, never `restart`/`kill` -- the same intent as `launchctl start`. `start` on a
    # unit that is already active (or coming back) is a no-op/queue, so it never interrupts a live CTM.
    if systemctl --user start "$CTM_SYSTEMD_UNIT" 2>/dev/null; then
      echo "Started via systemd."
    else
      echo "ERROR: systemd unit '$CTM_SYSTEMD_UNIT' not found."
      echo "Install the user unit, then: systemctl --user enable --now $CTM_SYSTEMD_UNIT"
      return 1
    fi
  fi
}

# Wait up to $1 seconds for /api/health. After a startup grace, if the supervisor reports CTM is
# neither running nor coming back for 5 consecutive seconds, conclude it parked the exit and stop
# early so the caller can recover. With no supervisor detected there is nothing to recover with, so
# we simply wait out the deadline and never report "parked".
# Returns: 0 = healthy, 2 = parked (needs recovery), 1 = timeout-while-running.
_await_health() {
  local deadline="${1:-120}" grace=8 parked=0 i
  for i in $(seq 1 "$deadline"); do
    _health_ok && return 0
    if [[ "$SUPERVISOR" != "none" ]] && (( i > grace )); then
      if _supervisor_running; then parked=0; else parked=$(( parked + 1 )); fi
      (( parked >= 5 )) && return 2
    fi
    sleep 1
  done
  return 1
}

# 1) Try the graceful API restart first (works when CTM is running).
# Ledgered BEFORE the curl call -- restart-ctm.sh writes its own
# script-api entry (the SAME JSONL ledger apiRestartCtm writes to) so a script
# invocation is attributable even when the API refuses/times out below.
_ledger_write "script-api" "restart-ctm.sh invocation" "$FORCE"
RESTART_QUERY=""
[[ "$FORCE" == true ]] && RESTART_QUERY="force=true"
RESTART_URL="http://localhost:${CTM_PORT}/api/restart/ctm"
[[ -n "$RESTART_QUERY" ]] && RESTART_URL="${RESTART_URL}?${RESTART_QUERY}"
RESPONSE="$(curl -s -w '\n%{http_code}' -X POST "$RESTART_URL" -H "X-CTM-Restart-Requester: ${RESTART_REQUESTER_HEADER}" 2>/dev/null)"
CURL_EXIT=$?
HTTP_CODE="${RESPONSE##*$'\n'}"
RESULT="${RESPONSE%$'\n'*}"

# A needs-ack 409 is NOT a refusal — the box wants the owner's acknowledgement of a NON-BLOCKING
# warning (the relay is refusing new connections and this computer reaches the coordinator only through
# the relay, so a restart may leave it offline). Print the warning(s); ask y/N when interactive, unless
# `--yes`; then re-send the SAME request with `ack_warnings=<codes>`. Never a `force`.
if [[ $CURL_EXIT -eq 0 && "$HTTP_CODE" == "409" && "$RESULT" == *'"needsAck":true'* ]]; then
  _print_restart_warnings "$RESULT"
  if [[ "$ASSUME_YES" != "true" && -t 0 ]]; then
    read -r -p "Restart anyway? [y/N] " _restart_answer
    case "$_restart_answer" in
      y|Y|yes|YES) : ;;
      *) echo "Restart cancelled."; exit 1 ;;
    esac
  fi
  _RESTART_ACK_CODES="$(_restart_ack_codes "$RESULT")"
  if [[ -n "$_RESTART_ACK_CODES" ]]; then
    RESTART_URL="${RESTART_URL}${RESTART_QUERY:+&}ack_warnings=${_RESTART_ACK_CODES}"
  fi
  RESPONSE="$(curl -s -w '\n%{http_code}' -X POST "$RESTART_URL" -H "X-CTM-Restart-Requester: ${RESTART_REQUESTER_HEADER}" 2>/dev/null)"
  CURL_EXIT=$?
  HTTP_CODE="${RESPONSE##*$'\n'}"
  RESULT="${RESPONSE%$'\n'*}"
fi

if [[ $CURL_EXIT -eq 0 && "$HTTP_CODE" == "409" ]]; then
  if [[ "$RESULT" == *'"error":"restart_inhibited"'* ]]; then
    # A declared piece of work holds CTM restarts. Print the body's own `message`
    # verbatim -- it names the holders and the ONE waiver -- and exit non-zero. `--force` does NOT
    # waive this block, so there is nothing else to suggest here.
    _print_inhibitor_refusal "$RESULT"
    exit 1
  fi
  echo "CTM restart blocked by the guard:"
  _print_restart_blockers "$RESULT"
  if [[ "$RESULT" == *'"error":"backup_in_progress"'* ]]; then
    # --force does not waive a running backup: its VACUUM INTO cannot be interrupted, so the exit
    # would hang until the watchdog SIGKILLs CTM. Only an explicit abandon_backup=true does.
    echo "A daily backup is running; --force does not override it. Wait for it to finish, or POST ${RESTART_URL%%\?*}?abandon_backup=true to abandon it."
  else
    echo "Re-run with --force to restart anyway (only the sessions listed above are interrupted)."
  fi
  exit 1
fi

if [[ $CURL_EXIT -eq 0 && "$RESULT" == *'"ok":true'* ]]; then
  RESTART_ID="$(printf '%s' "$RESULT" | _extract_restart_id)"
  case "$SUPERVISOR" in
    launchd) echo "CTM restarting via API (launchd should respawn)..." ;;
    systemd) echo "CTM restarting via API (systemd should respawn)..." ;;
    *) echo "CTM restarting via API (no restart supervisor detected -- nothing will respawn it)..." ;;
  esac
  sleep 2
  _await_health 120
  case $? in
    0) echo "CTM server is back up."; exit 0 ;;
    1)
      if [[ "$SUPERVISOR" == "none" ]]; then
        echo "No restart supervisor detected: CTM did not answer /api/health within the timeout, and nothing will respawn it."
      else
        echo "CTM is running but slow to answer /api/health (heavy boot) -- not force-restarting a live boot."
      fi
      exit 1 ;;
    2) echo "$SUPERVISOR did NOT respawn CTM (parked the graceful exit). Recovering..."; KICKSTART_REASON="parked" ;;  # fall through to recovery
  esac
else
  case "$SUPERVISOR" in
    launchd) echo "API unreachable. Attempting launchd restart..." ;;
    systemd) echo "API unreachable. Attempting systemd restart..." ;;
    *) echo "API unreachable. No restart supervisor detected." ;;
  esac
  KICKSTART_REASON="unreachable"
fi

# 2) Recover via the supervisor (parked-exit path, or API unreachable).
# KICKSTART_REASON is set above on each branch that falls through to here
# (parked graceful exit, or the API being unreachable) -- "unspecified" is a
# defensive default that should be unreachable in practice.
_recover_via_supervisor "${KICKSTART_REASON:-unspecified}" || {
  if [[ -n "${RESTART_ID:-}" ]]; then
    _ledger_write "script-api" "kickstart_failed" "$FORCE" "$RESTART_ID" "failed"
  fi
  exit 1
}
sleep 2
if _await_health 120; then
  echo "CTM server is back up."
  exit 0
fi
echo "CTM server did not come back after supervisor recovery (within timeout)."
if [[ -n "${RESTART_ID:-}" ]]; then
  _ledger_write "script-api" "health_timeout_after_kickstart" "$FORCE" "$RESTART_ID" "failed"
fi
exit 1
