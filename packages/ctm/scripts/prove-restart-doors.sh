#!/usr/bin/env bash
# Prove, on a throwaway dev instance, that TODAY's restart doors
# interrupt a working session — and print the three open-question measurements.
#
# The four doors:
#   "Restart All" in the UI: POST /api/restart/memda, then POST /api/restart/ctm (non-force).
#         before: Memda IS restarted and CTM refuses with 409 "Blocked: …" — the session dies anyway
#         because the Memda half already killed its MCP server.
#   The Memda-only door (POST /api/restart/memda): no session guard at all.
#   The approval-hook client's restart window (bin/approval-hook-client.js): the SECOND call
#         inside a fresh down-marker only waits SHORT_WAIT_MS (2 s) and then lets Claude's own
#         permission flow decide — a fail-open during a CTM restart.
#   The installer service switch (packages/installer/lib/service-unit.js): the stop/start path
#         consults no gate.
#
# `--expect before` asserts today's interrupting behaviour; later changes flip the same script with
# `--expect after` (the fix). Every check prints one PASS/FAIL line and the run ends with
# `PASS n / FAIL m`. See restart_all_client_sequence() for the hook.
#
# Safety: this script never touches the primary instance (ports 3456/3457/3459/3466 are refused), never
# calls systemctl/launchctl, never starts a provider login, and its EXIT trap stops only the dev
# instance it started (`bash tools/dev.sh --stop <port>`). Everything it writes lives in one scratch
# dir under $TMPDIR.
#
# The blocker: every door below needs a session the restart guard counts (why-token `approval_wait`).
# The script produces one for real: a session created over the terminal WebSocket running the repo's
# mock CLI fixture, with a PreToolUse hook request parked on /api/approval/hook (the hook process is
# held open, exactly as a live tool call would be). See arm_blocker().
#
# Usage: bash packages/ctm/scripts/prove-restart-doors.sh [--expect before|after] [DEV_PORT]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
NODE_BIN="$(bash "$REPO_ROOT/tools/node-bin.sh")"
MOCK_CLI="$REPO_ROOT/packages/ctm/tests/fixtures/mock-claude-approvals.js"
# The real approval-hook client. `WP0_HOOK_CLIENT` overrides it to a pre-fix copy: this worktree is
# shared, so a later change that fixes the client lands here uncommitted and `--expect before` would then
# (correctly) stop reproducing today's behaviour. Default is always the repo's own client.
HOOK_CLIENT="${WP0_HOOK_CLIENT:-$REPO_ROOT/packages/ctm/bin/approval-hook-client.js}"

MODE="before"
DEV_PORT_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --expect) MODE="${2:-}"; shift 2 ;;
    --expect=*) MODE="${1#*=}"; shift ;;
    -h|--help) sed -n '2,30p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) DEV_PORT_ARG="$1"; shift ;;
  esac
done
case "$MODE" in before|after) ;; *) echo "--expect must be before or after (got '$MODE')" >&2; exit 2 ;; esac

DEV_PORT="${DEV_CTM_PORT:-${DEV_PORT_ARG:-4726}}"
MEMDA_PORT=$((DEV_PORT + 1))
for p in "$DEV_PORT" "$MEMDA_PORT" $((DEV_PORT + 2)) $((DEV_PORT + 3)); do
  case "$p" in
    3456|3457|3459|3466) echo "refusing primary port $p — this proof never touches the owner's instance" >&2; exit 2 ;;
  esac
done

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ctm-wp0-doors.XXXXXX")"
DATA_DIR="$WORK_DIR/devdata"
MARKER_DIR="$WORK_DIR/markers"
DEV_LOG="$WORK_DIR/dev.log"
# Needs the detached intent helper (tools/fleet-apply.js --idle-restart) to read the SAME intent
# file the CTM server wrote. On a systemd box that helper runs as a transient unit (`systemd-run
# --user`), which forwards only CTM_PORT/CTM_DATA_DIR (lib/fleet-update.js#_spawnFleetApplyDetached),
# so any registry-path override we set here reaches the server and NOT the helper — the two would
# disagree and the helper would report the intent "missing". The registry is therefore left at its
# default, derived from CTM_DATA_DIR alone (lib/restart-inhibitors.js#registryDir), which both sides
# compute identically. XDG_STATE_HOME is cleared for the same reason: it moves the server's default
# state root and is not forwarded either.
unset XDG_STATE_HOME
STATE_ROOT="$HOME/.local/state"
INHIB_DIR="$STATE_ROOT/ctm-memda/restart-inhibitors/$(python3 -c 'import hashlib,sys;print(hashlib.sha256(sys.argv[1].encode()).hexdigest()[:12])' "$DATA_DIR")"
INTENT_FILE="$(dirname "$INHIB_DIR")/restart-intent-$(basename "$INHIB_DIR").json"
STARTED_DEV=0
PARK_PID=""
PARK_PIDS=""
CLIENT_PIDS=""

say() { printf '%s\n' "$*"; }
hdr() { printf '\n================================================================\n%s\n================================================================\n' "$*"; }
step() { printf '\n--- %s\n' "$*"; }
cmd() { printf '\n$ %s\n' "$*"; }
ms() { date +%s%3N; }

cleanup() {
  local rc="${1:-0}"
  set +e
  # shellcheck disable=SC2086  # CLIENT_PIDS / PARK_PIDS are deliberate space-separated pid lists
  for pid in $CLIENT_PIDS $PARK_PIDS; do
    kill -0 "$pid" 2>/dev/null || continue
    say "[cleanup] stopping helper pid $pid"
    # a parked approval is held by park-client.js, which spawns the real hook client as its child
    for kid in $(pgrep -P "$pid" 2>/dev/null); do kill -TERM "$kid" 2>/dev/null; done
    kill -TERM "$pid" 2>/dev/null
  done
  if [ "$STARTED_DEV" = "1" ]; then
    say "[cleanup] stopping the dev instance on :$DEV_PORT (bash tools/dev.sh --stop $DEV_PORT)"
    ( cd "$REPO_ROOT" && MEMDA_DEV_DIR="$DATA_DIR" bash tools/dev.sh --stop "$DEV_PORT" ) >/dev/null 2>&1 || true
  fi
  # The registry root is the default one (see the note by WORK_DIR): drop this dev instance's own entry
  # so a proof run leaves no intent behind.
  rm -f "$INTENT_FILE" "$INTENT_FILE.tmp" 2>/dev/null
  rmdir "$INHIB_DIR" 2>/dev/null
  say "[cleanup] scratch dir kept: $WORK_DIR"
  exit "$rc"
}
trap 'cleanup $?' EXIT

# ---- helpers --------------------------------------------------------------------------------------

PASS_COUNT=0
FAIL_COUNT=0
expect() {
  if [ "$2" = "$3" ]; then PASS_COUNT=$((PASS_COUNT + 1)); say "PASS  $1  ($2)"
  else FAIL_COUNT=$((FAIL_COUNT + 1)); say "FAIL  $1  — expected '$3', got '$2'"; fi
}
expect_grep() {
  if [ -f "$2" ] && grep -q -- "$3" "$2"; then PASS_COUNT=$((PASS_COUNT + 1)); say "PASS  $1  (contains '$3')"
  else FAIL_COUNT=$((FAIL_COUNT + 1)); say "FAIL  $1  — '$3' not found in $2"; fi
}
expect_not_grep() {
  if [ ! -f "$2" ] || ! grep -q -- "$3" "$2"; then PASS_COUNT=$((PASS_COUNT + 1)); say "PASS  $1  (absent '$3')"
  else FAIL_COUNT=$((FAIL_COUNT + 1)); say "FAIL  $1  — '$3' unexpectedly present in $2"; fi
}
expect_body() { expect_grep "$1" "$HTTP_BODY" "$2"; }
info() { say "INFO  $1"; }

http() {  # http METHOD url [curl args…]
  local method="$1" url="$2"; shift 2
  local out="$WORK_DIR/http.out" code
  code="$(curl -sS -m 30 -o "$out" -w '%{http_code}' -X "$method" "$@" "$url" || echo 000)"
  HTTP_CODE="$code"; HTTP_BODY="$out"
  say "HTTP $code"
  if python3 -c 'import sys,json;json.load(open(sys.argv[1]))' "$out" 2>/dev/null; then
    python3 -m json.tool "$out" | tee "$WORK_DIR/http.pretty.json" >/dev/null
    sed -n '1,12p' "$WORK_DIR/http.pretty.json"
    HTTP_BODY="$WORK_DIR/http.pretty.json"
  else cat "$out"; fi
  return 0
}
json_field() { python3 -c "import sys,json;d=json.load(sys.stdin);print($1)" 2>/dev/null || echo ""; }
services_status() { curl -sS -m 5 "http://127.0.0.1:$DEV_PORT/api/services/status"; }
ctm_pid() { services_status | json_field 'd["ctm"]["pid"]'; }
memda_pid() { services_status | json_field 'd["memda"]["pid"]'; }
wait_ready() {
  local i
  for i in $(seq 1 "${2:-80}"); do
    curl -sf -m 3 "http://127.0.0.1:$DEV_PORT/readyz" 2>/dev/null | grep -q '"ok":true' && return 0
    sleep 1
  done
  return 1
}
wait_pid_change() {  # wait_pid_change <fn> <old> [tries]
  local fn="$1" old="$2" i cur
  for i in $(seq 1 "${3:-60}"); do
    cur="$($fn)"; [ -n "$cur" ] && [ "$cur" != "$old" ] && { echo "$cur"; return 0; }
    sleep 0.5
  done
  return 1
}
port_busy() { [ -n "$(lsof -ti ":$1" -sTCP:LISTEN 2>/dev/null || true)" ]; }
requester() { echo "$(whoami) pid=$$ tty=prove-wp0 $1"; }

wait_for_gate_blocker() {  # poll GET /api/instance/update-gate until ctm.blockers names active_sessions
  local i out
  for i in $(seq 1 "${1:-40}"); do
    out="$(curl -sS -m 5 "http://127.0.0.1:$DEV_PORT/api/instance/update-gate" 2>/dev/null || true)"
    if printf '%s' "$out" | python3 -c 'import sys,json;d=json.load(sys.stdin);b=((d.get("restart_gate") or {}).get("ctm") or {}).get("blockers") or [];print("y" if any(x.get("code")=="active_sessions" for x in b) else "n")' 2>/dev/null | grep -q y; then
      return 0
    fi
    sleep 1
  done
  return 1
}
show_gate() {
  local out
  out="$(curl -sS -m 5 "http://127.0.0.1:$DEV_PORT/api/instance/update-gate" 2>/dev/null || true)"
  printf '%s' "$out" | python3 -c '
import sys, json
d = json.load(sys.stdin)
print("ok=%s reason=%s active_sessions=%s pending_creates=%s" % (d.get("ok"), d.get("reason"), d.get("active_sessions"), d.get("pending_creates")))
print("blocking_sessions:", json.dumps([{"id": b.get("id"), "status": b.get("status"), "why": b.get("why")} for b in d.get("blocking_sessions") or []]))
rg = (d.get("restart_gate") or {}).get("ctm") or {}
print("restart_gate.ctm.blockers:", json.dumps([{"code": b.get("code"), "n": b.get("active_sessions")} for b in rg.get("blockers") or []]))
' 2>/dev/null || say "(gate unreadable)"
}

# The parked approval: a real session (terminal WebSocket + the repo's mock CLI) holds one PreToolUse
# hook request open on /api/approval/hook, which the server parks for a human. That parked wait is the
# guard blocker (`why: approval_wait`) every door below is tested against.
write_park_client() {
  cat > "$WORK_DIR/park-client.js" <<'PARK'
'use strict';
// argv: ctmPort repoRoot sessionId command [ptyCmd]
// PARK_CMD / PARK_ARGS (JSON array) override the PTY child: the repo's mock CLI exits after 30 s (its
// own timeout safety), which tears the session down and with it the parked approval. A blocker that has
// to outlive a 30 s hold and a ~120 s create lease passes a child that simply stays alive.
const path = require('node:path');
const WebSocket = require(path.join(process.argv[3], 'node_modules', 'ws'));
const port = Number(process.argv[2]);
const sessionId = process.argv[4];
const command = process.argv[5];
const ptyCmd = process.env.PARK_CMD || process.argv[6];
const ptyArgs = process.env.PARK_ARGS ? JSON.parse(process.env.PARK_ARGS) : ['--scenario=risky'];
const ws = new WebSocket(`ws://127.0.0.1:${port}`);
let created = false;
ws.on('message', (raw) => {
  let m; try { m = JSON.parse(raw.toString()); } catch { return; }
  if (m.type === 'hello' && !created) {
    created = true;
    ws.send(JSON.stringify({ type: 'client-info', terminalProtocol: Number(m.terminalProtocol || 0),
      assetEpoch: String((m.appVersion && m.appVersion.assetEpoch) || ''), surface: 'test' }));
    ws.send(JSON.stringify({ type: 'create', id: sessionId, cmd: ptyCmd, args: ptyArgs, cwd: '/tmp' }));
    console.log(`PARK_SESSION_CREATED ${sessionId} at ${Date.now()}`);
    setTimeout(postHook, 2500);
  }
});
ws.on('error', (e) => { console.log(`PARK_WS_ERROR ${e.message}`); process.exit(1); });
// The hook request goes through the REAL client (bin/approval-hook-client.js), so its stdout/stderr
// contract — re-POST after a restart, re-park, or the "Claude's own permission flow decides" fail-open
// — is what the transcript records.
function postHook() {
  const { spawn } = require('node:child_process');
  console.log(`PARK_HOOK_SENT ${Date.now()}`);
  const child = spawn(process.env.NODE_BIN, [process.env.HOOK_CLIENT, '--port', String(port), '--path', '/api/approval/hook'],
    { stdio: ['pipe', 'inherit', 'inherit'], env: process.env });
  child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', session_id: sessionId, cwd: '/tmp',
    tool_name: 'Bash', tool_input: { command }, permission_mode: 'default' }));
}
setTimeout(() => { console.log('PARK_CLIENT_TIMEOUT'); process.exit(3); }, 600000);
PARK
}
arm_blocker() {  # arm_blocker <tag> [long]
  local tag="$1" long="${2:-}"
  local sid="wp0-$tag-$$-$RANDOM"
  write_park_client
  local park_cmd="$MOCK_CLI" park_args='["--scenario=risky"]'
  if [ "$long" = long ]; then
    # `long`: keep the session's PTY child alive. The mock CLI fixture self-exits after 30 s ("Timeout —
    # exiting"), which ends the session and the parked approval with it; the idle-restart door has to hold the box for
    # minutes, so it runs a child that never returns instead (see write_park_client).
    park_cmd="$NODE_BIN"; park_args='["-e","setInterval(() => {}, 1000)"]'
  fi
  say "[blocker] creating a session + parked approval (session=$sid)"
  NODE_BIN="$NODE_BIN" HOOK_CLIENT="$HOOK_CLIENT" CTM_APPROVAL_HOOK_MARKER_DIR="$MARKER_DIR" \
    PARK_CMD="$park_cmd" PARK_ARGS="$park_args" \
    "$NODE_BIN" "$WORK_DIR/park-client.js" "$DEV_PORT" "$REPO_ROOT" "$sid" "rm -rf /var/tmp/wp0-$tag" "$MOCK_CLI" \
    > "$WORK_DIR/park-$tag.out" 2>&1 &
  PARK_PID=$!
  PARK_PIDS="$PARK_PIDS $PARK_PID"
  if wait_for_gate_blocker 45; then
    say "[blocker] the restart guard now counts a blocker:"
    show_gate
    return 0
  fi
  say "[blocker] FAILED to arm — gate output:"
  show_gate
  return 1
}

# ---- Client harness --------------------------------------------------------------------------

ROUTINE_PAYLOAD='{"hook_event_name":"PreToolUse","session_id":"wp0-unknown","cwd":"/tmp","tool_name":"Bash","tool_input":{"command":"ls -la"}}'

run_client() {  # run_client <label>
  local label="$1" t0 t1 rc=0
  t0="$(ms)"
  printf '%s' "$ROUTINE_PAYLOAD" \
    | CTM_APPROVAL_HOOK_MARKER_DIR="$MARKER_DIR" "$NODE_BIN" "$HOOK_CLIENT" --port "$DEV_PORT" --path /api/approval/hook \
      > "$WORK_DIR/client-$label.out" 2> "$WORK_DIR/client-$label.err" || rc=$?
  t1="$(ms)"
  printf '%s\n' "$((t1 - t0))" > "$WORK_DIR/client-$label.ms"
  printf '%s\n' "$rc" > "$WORK_DIR/client-$label.rc"
}

# The non-owner "Restart All" sequence: the SAME two POSTs the UI sends — the Memda door first, then the
# CTM door — from a caller that is NOT the owner (a curl carrying only an X-CTM-Restart-Requester label;
# lib/restart-owner.js never reads a label as ownership). The fix changes what each DOOR answers,
# not which requests are sent: with a blocker armed and no force, BOTH doors must refuse, and neither
# process may be restarted. `--expect before` asserts the unguarded behaviour (Memda IS restarted, CTM
# refuses); `--expect after` asserts both refusals.
restart_all_client_sequence() {
  local tag="$1"
  MEMDA_CODE=""
  CTM_CODE=""
  MEMDA_PID_AFTER="$MEMDA_PID_BEFORE"
  http POST "http://127.0.0.1:$DEV_PORT/api/restart/memda" -H "X-CTM-Restart-Requester: $(requester "$tag-memda")"
  MEMDA_CODE="$HTTP_CODE"
  # Keep the Memda body: the CTM POST below overwrites $HTTP_BODY, so a later expect_body would grep the
  # CTM response and mis-report the Memda door's own refusal.
  cp -f "$HTTP_BODY" "$WORK_DIR/restartall-memda.body"
  MEMDA_BODY="$WORK_DIR/restartall-memda.body"
  local memda_new; memda_new="$(wait_pid_change memda_pid "$MEMDA_PID_BEFORE" 60 || echo "$MEMDA_PID_BEFORE")"
  MEMDA_PID_AFTER="$memda_new"
  say "[restartAll] Memda door: HTTP $MEMDA_CODE; Memda pid $MEMDA_PID_BEFORE -> $memda_new"
  http POST "http://127.0.0.1:$DEV_PORT/api/restart/ctm" -H "X-CTM-Restart-Requester: $(requester "$tag-ctm")"
  CTM_CODE="$HTTP_CODE"
  cp -f "$HTTP_BODY" "$WORK_DIR/restartall-ctm.body"
  CTM_BODY="$WORK_DIR/restartall-ctm.body"
  return 0
}

# ---- helpers: ledger rows, the intent helper, a legitimate owner credential, the planned marker ----

# The dev instance's restart ledger (lib/restart-ledger.js#restartLedgerPath: <dataDir>/logs/…).
LEDGER_FILE="$DATA_DIR/logs/restart-ledger.jsonl"
PLANNED_MARKER="$MARKER_DIR/ctm-restart-planned-$DEV_PORT.json"

# The value of a dotted field on the LAST ledger row that CONTAINS <sub> anywhere in its JSON (so a
# `reason`, a `stage`, an `intentId`, or a requester string like `intent:rint_…` all match).
# `<none>` when there is no such row — never a silent empty string (a missing row is a FAIL, not a pass).
write_ledger_reader() {
  cat > "$WORK_DIR/ledger.py" <<'LEDGER'
import sys, json
path, sub, field = sys.argv[1], sys.argv[2], sys.argv[3]
last = None
try:
    with open(path, encoding='utf-8') as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                d = json.loads(line)
            except Exception:
                continue
            if sub in json.dumps(d, separators=(',', ':')):
                last = d
except FileNotFoundError:
    pass
if last is None:
    print('<none>')
    sys.exit(0)
cur = last
for part in field.split('.'):
    if isinstance(cur, dict) and part in cur:
        cur = cur[part]
    else:
        cur = None
        break
print(json.dumps(cur))
LEDGER
}
ledger_field() { python3 "$WORK_DIR/ledger.py" "$LEDGER_FILE" "$1" "$2"; }
write_ledger_reader

# Poll GET /api/instance/update-gate until it names EXACTLY ONE blocker and that blocker is the parked
# approval (the WS create arms a short create-intent lease that also counts; the intent helper restarts
# only when active_sessions == 0, so the idle-restart check waits for the lease to age out before it starts).
wait_for_single_approval_blocker() {  # wait_for_single_approval_blocker [tries]
  local i out n why
  for i in $(seq 1 "${1:-150}"); do
    out="$(curl -sS -m 5 "http://127.0.0.1:$DEV_PORT/api/instance/update-gate" 2>/dev/null || true)"
    n="$(printf '%s' "$out" | json_field 'd.get("active_sessions")' 2>/dev/null || echo "")"
    why="$(printf '%s' "$out" | python3 -c 'import sys,json
try: d=json.load(sys.stdin)
except Exception: print(""); raise SystemExit
bs=[b for b in d.get("blocking_sessions") or [] if b.get("why")]
print(bs[0].get("why","") if len(bs)==1 else "")' 2>/dev/null || echo "")"
    if [ "$n" = "1" ] && [ "$why" = "approval_wait" ]; then return 0; fi
    sleep 1
  done
  return 1
}

# A LEGITIMATE owner credential on this dev instance: a live loopback WebSocket whose server-issued
# `clientId` this request names (lib/restart-owner.js#ownerRestartPrincipal branch (b); a curl with no
# live socket is refused). Holds the socket open exactly as a real browser tab does, prints the id, and
# keeps running until stopped; never a faked label.
write_owner_client() {
  cat > "$WORK_DIR/owner-client.js" <<'OWNER'
'use strict';
// argv: ctmPort repoRoot — keeps one loopback WS open and prints the server-issued clientId.
const path = require('node:path');
const WebSocket = require(path.join(process.argv[3], 'node_modules', 'ws'));
const port = Number(process.argv[2]);
const ws = new WebSocket(`ws://127.0.0.1:${port}`);
ws.on('message', (raw) => {
  let m; try { m = JSON.parse(raw.toString()); } catch { return; }
  if (m.type === 'hello') console.log(`OWNER_CLIENT_ID ${String(m.clientId)}`);
});
ws.on('error', (e) => { console.log(`OWNER_WS_ERROR ${e.message}`); process.exit(1); });
setTimeout(() => process.exit(0), 600000);
OWNER
}
owner_client_id() {  # owner_client_id [tries] -> prints the id, records the pid in $WORK_DIR/owner.pid
  local i
  write_owner_client
  : > "$WORK_DIR/owner.out"
  "$NODE_BIN" "$WORK_DIR/owner-client.js" "$DEV_PORT" "$REPO_ROOT" > "$WORK_DIR/owner.out" 2>&1 &
  # The pid goes through a FILE, not a variable: this function is called in a `$(…)` subshell, so any
  # assignment here would never reach the caller's shell (and `set -u` then aborts on the read).
  printf '%s\n' "$!" > "$WORK_DIR/owner.pid"
  for i in $(seq 1 "${1:-20}"); do
    if grep -q 'OWNER_CLIENT_ID' "$WORK_DIR/owner.out" 2>/dev/null; then
      grep -o 'OWNER_CLIENT_ID .*' "$WORK_DIR/owner.out" | awk '{print $2}' | head -1; return 0
    fi
    sleep 0.5
  done
  return 1
}

# ---- start the dev instance -----------------------------------------------------------------------

hdr "Restart-doors proof: today's restart doors interrupt a working session (--expect $MODE)"
say "repo:        $REPO_ROOT"
say "dev CTM:     :$DEV_PORT   dev Memda: :$MEMDA_PORT"
say "scratch:     $WORK_DIR"
say "env sanitised: CTM_PROCESS_ROLE='${CTM_PROCESS_ROLE:-<unset>}' CTM_PORT='${CTM_PORT:-<unset>}' MEMDA_API_TOKEN='${MEMDA_API_TOKEN:+<set>}'"

if port_busy "$DEV_PORT"; then
  say "port :$DEV_PORT is already in use — refusing to reuse an instance this script did not start" >&2
  exit 2
fi

step "start a throwaway dev instance (bash tools/dev.sh --fresh), scratch inhibitor + marker dirs pinned"
cmd "DEV_CTM_PORT=$DEV_PORT MEMDA_DEV_DIR=$DATA_DIR CTM_APPROVAL_HOOK_MARKER_DIR=$MARKER_DIR bash tools/dev.sh --fresh"
say "intent file:  $INTENT_FILE   (registry root left at its default: $INHIB_DIR)"
( cd "$REPO_ROOT" \
  && DEV_CTM_PORT="$DEV_PORT" MEMDA_DEV_DIR="$DATA_DIR" MEMDA_DEV_PLUGIN_HOME="$DATA_DIR/plugin-home" \
     CTM_APPROVAL_HOOK_MARKER_DIR="$MARKER_DIR" \
     nohup bash tools/dev.sh --fresh > "$DEV_LOG" 2>&1 & )
STARTED_DEV=1
if ! wait_ready 90; then say "dev instance never became ready; log tail:"; tail -30 "$DEV_LOG"; exit 1; fi
say "dev instance is ready"
CTM_PID_0="$(ctm_pid)"; MEMDA_PID_0="$(memda_pid)"
say "CTM pid=$CTM_PID_0  Memda pid=$MEMDA_PID_0"

step "the restart-inhibitor registry this dev instance reads is empty (no holds leak in)"
cmd "curl -sS http://127.0.0.1:$DEV_PORT/api/instance/update-gate   # restart_gate.ctm.blockers"
show_gate

# ---- -----------------------------------------------------------------------------------------
hdr "Restart All: the Memda door is hit first, then the CTM door refuses"

step "arm a blocker the guard counts (a session parked on /api/approval/hook)"
arm_blocker td1 || { say "cannot run without a blocker"; exit 1; }

step "replay restartAll(): POST /api/restart/memda then POST /api/restart/ctm (non-force)"
MEMDA_PID_BEFORE="$(memda_pid)"; CTM_PID_BEFORE="$(ctm_pid)"
D1_SID="$(grep -o 'PARK_SESSION_CREATED [^ ]*' "$WORK_DIR/park-td1.out" 2>/dev/null | awk '{print $2}' | head -1)"
say "before: Memda pid=$MEMDA_PID_BEFORE  CTM pid=$CTM_PID_BEFORE  session=${D1_SID:-<none>}"
restart_all_client_sequence td1
cmd "curl POST /api/restart/memda -> HTTP $MEMDA_CODE ($MEMDA_PID_BEFORE => $MEMDA_PID_AFTER)"
cmd "curl POST /api/restart/ctm   -> HTTP $CTM_CODE"
say "after:  Memda pid=$(memda_pid)  CTM pid=$(ctm_pid)"

if [ "$MODE" = before ]; then
  expect "Memda pid CHANGED (the Memda half already killed the session's MCP server)" \
    "$([ "$MEMDA_PID_AFTER" != "$MEMDA_PID_BEFORE" ] && echo changed || echo same)" changed
  expect "the CTM door refused the restart" "$CTM_CODE" 409
  expect_body "the refusal is a Blocked: body" '"error": "Blocked:'
else
  # A NON-owner Restart All is refused by BOTH doors; nothing is restarted.
  expect "the Memda door refused the non-owner restart" "$MEMDA_CODE" 409
  expect_grep "the Memda refusal names the code" "$MEMDA_BODY" 'active_sessions_would_be_interrupted'
  expect "Memda pid UNCHANGED" \
    "$([ "$MEMDA_PID_AFTER" = "$MEMDA_PID_BEFORE" ] && echo same || echo changed)" same
  expect "the CTM door refused the non-owner restart" "$CTM_CODE" 409
  expect_grep "the CTM refusal is a Blocked: body" "$CTM_BODY" '"error": "Blocked:'
  # The refusal killed nothing — the gate is still blocked and the parked session is still
  # there. Read the session from /api/diagnostics/session-resources (the same source the idle-restart leg uses): the
  # guard's own blocking_sessions list still shows only the create-intent lease this soon after arming, so
  # asserting on it alone would report a healthy session as missing.
  curl -sS -m 5 -o "$WORK_DIR/gate-after-td1.json" "http://127.0.0.1:$DEV_PORT/api/instance/update-gate" || true
  D1_GATE_OK="$(python3 -c 'import json
try: print("yes" if json.load(open("'"$WORK_DIR"'/gate-after-td1.json")).get("ok") is False else "no")
except Exception: print("no")' 2>/dev/null || echo no)"
  expect "the machine is still blocked after both refusals (nothing was freed)" "$D1_GATE_OK" yes
  D1_SESSIONS="$(curl -sS -m 5 "http://127.0.0.1:$DEV_PORT/api/diagnostics/session-resources" \
    | python3 -c 'import sys,json;print(" ".join(str(s.get("id","")) for s in (json.load(sys.stdin).get("sessions") or [])))' 2>/dev/null || echo "")"
  say "[restartAll] sessions after both refusals: ${D1_SESSIONS:-<none>}"
  expect "the session still answers: it is still listed after both refusals" \
    "$([ -n "$D1_SID" ] && printf '%s' "$D1_SESSIONS" | grep -Fc "$D1_SID" || echo 0)" 1
fi
expect "CTM itself did not restart" "$([ "$(ctm_pid)" = "$CTM_PID_BEFORE" ] && echo same || echo changed)" same

if [ "$MODE" = after ]; then
  # owner leg: a LEGITIMATE owner credential — a live loopback WS whose server-issued
  # clientId the request names (lib/restart-owner.js#ownerRestartPrincipal branch (b)) — is accepted,
  # the owner Restart All RUNS BOTH doors, and the ledger row records the real verdict `blocked:true`.
  # Skipped (reported, never faked) when the dev instance hands out no such socket.
  step "owner leg: a live owner socket's clientId restarts both (the owner is never refused)"
  OWNER_ID="$(owner_client_id 20 || true)"
  if [ -n "${OWNER_ID:-}" ]; then
    say "owner clientId=$OWNER_ID (via ownerRestartPrincipal branch (b): live loopback socket)"
    OW_MEMDA_BEFORE="$(memda_pid)"; OW_CTM_BEFORE="$(ctm_pid)"
    http POST "http://127.0.0.1:$DEV_PORT/api/restart/memda?clientId=$OWNER_ID" -H "X-CTM-Restart-Requester: $(requester td1-owner)"
    OW_MEMDA_CODE="$HTTP_CODE"
    OW_MEMDA_AFTER="$(wait_pid_change memda_pid "$OW_MEMDA_BEFORE" 60 || echo "$OW_MEMDA_BEFORE")"
    say "owner Memda door: HTTP $OW_MEMDA_CODE; pid $OW_MEMDA_BEFORE -> $OW_MEMDA_AFTER"
    OW_BLOCKED="$(ledger_field memda_restart guardVerdict.blocked)"
    OW_FORCE="$(ledger_field memda_restart force)"
    expect "(owner) the Memda door accepted the owner restart" "$OW_MEMDA_CODE" 200
    expect "(owner) Memda pid CHANGED" \
      "$([ "$OW_MEMDA_AFTER" != "$OW_MEMDA_BEFORE" ] && echo changed || echo same)" changed
    expect "(owner) the ledger row records the REAL verdict blocked:true" "$OW_BLOCKED" true
    info "(owner) ledger force=$OW_FORCE (the owner's licence, recorded)"
    # Then the CTM half: the owner is never refused either.
    http POST "http://127.0.0.1:$DEV_PORT/api/restart/ctm?clientId=$OWNER_ID" -H "X-CTM-Restart-Requester: $(requester td1-owner-ctm)"
    OW_CTM_CODE="$HTTP_CODE"
    say "owner CTM door: HTTP $OW_CTM_CODE"
    expect "(owner) the CTM door accepted the owner restart (never refused)" "$OW_CTM_CODE" 200
    if wait_ready 120; then say "CTM came back after the owner Restart All (pid $OW_CTM_BEFORE -> $(ctm_pid))"; else say "CTM never came back after the owner Restart All"; fi
    expect "(owner) the owner Restart All ran the CTM half too (pid changed)" \
      "$([ "$(ctm_pid)" != "$OW_CTM_BEFORE" ] && echo changed || echo same)" changed
    [ -f "$WORK_DIR/owner.pid" ] && kill "$(cat "$WORK_DIR/owner.pid")" 2>/dev/null || true
    # The owner restart destroyed the blocker; re-arm for the next leg.
    say "[blocker] re-arming after the owner Restart All"
    arm_blocker td1b || say "owner leg: could not re-arm the blocker (continuing)"
  else
    info "(owner) SKIPPED: this dev instance issued no live owner socket clientId; owner status is never faked"
  fi
fi

# ---- -----------------------------------------------------------------------------------------
hdr "the Memda-only door consults no session guard"

step "re-arm the blocker if its lease expired"
curl -sS -m 5 -o /dev/null "http://127.0.0.1:$DEV_PORT/api/projects" || true   # arms the create-intent lease
wait_for_gate_blocker 20 || say "[blocker] gate no longer reports active_sessions (continuing)"
show_gate

step "POST /api/restart/memda alone, with the blocker present"
MEMDA_PID_BEFORE="$(memda_pid)"
http POST "http://127.0.0.1:$DEV_PORT/api/restart/memda" -H "X-CTM-Restart-Requester: $(requester td2)"
MEMDA_CODE="$HTTP_CODE"
MEMDA_PID_AFTER="$(wait_pid_change memda_pid "$MEMDA_PID_BEFORE" 60 || echo "$MEMDA_PID_BEFORE")"
say "Memda pid $MEMDA_PID_BEFORE -> $MEMDA_PID_AFTER"

if [ "$MODE" = before ]; then
  expect "the Memda door answered 200" "$MEMDA_CODE" 200
  expect "Memda pid CHANGED (the session is interrupted)" \
    "$([ "$MEMDA_PID_AFTER" != "$MEMDA_PID_BEFORE" ] && echo changed || echo same)" changed
else
  expect "the Memda door refused the non-owner restart" "$MEMDA_CODE" 409
  expect_body "the refusal names the code" 'active_sessions_would_be_interrupted'
  expect "Memda pid UNCHANGED" "$([ "$MEMDA_PID_AFTER" = "$MEMDA_PID_BEFORE" ] && echo same || echo changed)" same

  # force leg: `?force=true` is the caller's explicit waiver and is NOT owner status —
  # the same non-owner caller may pass it, the restart runs, and the ledger row records the real
  # verdict together with the force field (`blocked:true, force:true`).
  step "POST /api/restart/memda?force=true (the non-owner's explicit waiver)"
  MEMDA_PID_FORCE_BEFORE="$MEMDA_PID_BEFORE"
  http POST "http://127.0.0.1:$DEV_PORT/api/restart/memda?force=true" -H "X-CTM-Restart-Requester: $(requester td2-force)"
  MEMDA_FORCE_CODE="$HTTP_CODE"
  MEMDA_PID_FORCE_AFTER="$(wait_pid_change memda_pid "$MEMDA_PID_FORCE_BEFORE" 60 || echo "$MEMDA_PID_FORCE_BEFORE")"
  say "forced Memda pid $MEMDA_PID_FORCE_BEFORE -> $MEMDA_PID_FORCE_AFTER"
  D2_BLOCKED="$(ledger_field memda_restart guardVerdict.blocked)"
  D2_FORCE="$(ledger_field memda_restart force)"
  expect "(force) the Memda door ran the restart" "$MEMDA_FORCE_CODE" 200
  expect "(force) Memda pid CHANGED" \
    "$([ "$MEMDA_PID_FORCE_AFTER" != "$MEMDA_PID_FORCE_BEFORE" ] && echo changed || echo same)" changed
  expect "(force) the ledger row records the REAL verdict blocked:true" "$D2_BLOCKED" true
  expect "(force) the ledger row records force:true" "$D2_FORCE" true
  sleep 5
fi

# ---- -----------------------------------------------------------------------------------------
hdr "two approval-hook clients during a real CTM restart; the second only waits 2 s"

step "ask for a forced CTM restart (the blocker would refuse a non-force one) and wait for CTM to drop"
rm -f "$MARKER_DIR"/down-*.json "$MARKER_DIR"/ctm-restart-planned-*.json
CTM_PID_T4="$(ctm_pid)"
curl -sS -m 10 -o "$WORK_DIR/t4-restart.json" -w '%{http_code}' -X POST \
  "http://127.0.0.1:$DEV_PORT/api/restart/ctm?force=true" \
  -H "X-CTM-Restart-Requester: $(requester td4)" > "$WORK_DIR/t4-restart.code" 2>/dev/null &
RESTART_PID=$!
DOWN=no
for _ in $(seq 1 400); do
  curl -sf -m 1 "http://127.0.0.1:$DEV_PORT/readyz" >/dev/null 2>&1 || { DOWN=yes; break; }
  sleep 0.1
done
T_DOWN="$(ms)"
expect "CTM stopped answering after the restart request" "$DOWN" yes

# The ACCEPTED door announces the planned restart by writing the per-port marker
# just before teardown; the next boot clears it at its ready line, so it is read HERE, while CTM is down.
PLANNED_MARKER_SEEN=no
for _ in $(seq 1 60); do
  [ -f "$PLANNED_MARKER" ] && { PLANNED_MARKER_SEEN=yes; break; }
  sleep 0.1
done
if [ -f "$PLANNED_MARKER" ]; then
  say "[marker] planned-restart marker written by the CTM door ($PLANNED_MARKER):"
  cat "$PLANNED_MARKER"; say ""
else
  say "[marker] no planned-restart marker at $PLANNED_MARKER"
fi

step "start the two clients 0.5 s apart while CTM is down"
run_client A & CLIENT_PIDS="$CLIENT_PIDS $!"; PID_A=$!
sleep 0.5
run_client B & CLIENT_PIDS="$CLIENT_PIDS $!"; PID_B=$!
wait "$PID_A" 2>/dev/null || true
wait "$PID_B" 2>/dev/null || true
A_MS="$(cat "$WORK_DIR/client-A.ms")"; B_MS="$(cat "$WORK_DIR/client-B.ms")"
say "client A: rc=$(cat "$WORK_DIR/client-A.rc") elapsed=${A_MS}ms"
say "client B: rc=$(cat "$WORK_DIR/client-B.rc") elapsed=${B_MS}ms"
cat "$WORK_DIR/client-B.err" || true

if wait_ready 120; then T_READY="$(ms)"; else T_READY="$(ms)"; fi
DOWNTIME=$((T_READY - T_DOWN))
say "CTM was down for ~${DOWNTIME} ms (client A window 45000 ms, client B window 2000 ms)"
cmd "curl POST /api/restart/ctm?force=true -> $(cat "$WORK_DIR/t4-restart.code" 2>/dev/null)"
say "CTM pid $CTM_PID_T4 -> $(ctm_pid)"
wait "$RESTART_PID" 2>/dev/null || true

expect "client A exited 0" "$(cat "$WORK_DIR/client-A.rc")" 0
expect "client B exited 0" "$(cat "$WORK_DIR/client-B.rc")" 0
if [ "$MODE" = before ]; then
  expect_grep "the second client gave up and fell open to Claude's own flow" \
    "$WORK_DIR/client-B.err" "this call is not a safety call"
  expect "the second client waited ~SHORT_WAIT_MS (2 s), not the 45 s window" \
    "$([ "$B_MS" -lt 4000 ] && echo short || echo long)" short
  info "client wall time: A=${A_MS}ms B=${B_MS}ms; CTM downtime ~${DOWNTIME}ms"
else
  # With the planned marker fresh, BOTH clients keep the FULL window and wait for the
  # successor — neither falls open at the 2 s short probe. The proof is that each got a real response
  # body (the fail-open path writes stdout EMPTY and one stderr line instead).
  expect "the CTM door wrote the planned-restart marker" "$PLANNED_MARKER_SEEN" yes
  expect_not_grep "client A did not fall open (no fail-open line)" \
    "$WORK_DIR/client-A.err" "this call is not a safety call"
  expect_not_grep "client B did not fall open (no fail-open line)" \
    "$WORK_DIR/client-B.err" "this call is not a safety call"
  expect "client A received a response body" \
    "$([ -s "$WORK_DIR/client-A.out" ] && echo yes || echo no)" yes
  expect "client B received a response body" \
    "$([ -s "$WORK_DIR/client-B.out" ] && echo yes || echo no)" yes
  info "client wall time, after: A=${A_MS}ms B=${B_MS}ms; CTM downtime ~${DOWNTIME}ms (B carries the full window, not the 2 s probe)"
fi

# ---- -----------------------------------------------------------------------------------------
hdr "the installer service switch: the plan path consults no gate; waitForServiceGate refuses a blocked box"

step "drive packages/installer/lib/service-unit.js with its fake service manager"
cat > "$WORK_DIR/td5-probe.js" <<'TD5'
'use strict';
// Probe: plan the service install the way the installer does, then run its stop commands through the
// kit's FAKE service manager (never the real systemctl/launchctl). A trap on node:http.request proves
// the path makes no HTTP call at all — in particular none to /api/instance/update-gate.
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const [repoRoot, workDir, ctmPort] = process.argv.slice(2);
const install = path.join(repoRoot, 'packages/installer/lib');
const serviceUnit = require(path.join(install, 'service-unit.js'));
const { writeFakeServiceManager } = require(path.join(install, 'cutover/fake-service-manager.js'));

const seen = [];
const origRequest = http.request;
http.request = function patched(...args) {
  const first = args[0] || {};
  seen.push(typeof first === 'string' ? first : String(first.path || first.host || ''));
  return origRequest.apply(this, args);
};
if (typeof globalThis.fetch === 'function') {
  globalThis.fetch = async (url, ...rest) => { seen.push(String(url)); return undefined; };
}

const home = path.join(workDir, 'fakehome');
fs.mkdirSync(home, { recursive: true });
const fake = writeFakeServiceManager({
  dir: path.join(workDir, 'fake-bin'), root: path.join(workDir, 'fake-root'), home,
  systemdUserDir: path.join(home, '.config', 'systemd', 'user'),
  agentsDir: path.join(home, 'Library', 'LaunchAgents'),
});

const plan = serviceUnit.planServiceInstall({
  platform: process.platform === 'darwin' ? 'darwin' : 'linux',
  home, checkout: repoRoot, nodeBin: process.execPath, port: Number(ctmPort),
});
console.log('serviceName:', plan.serviceName);
console.log('stopCommands:', JSON.stringify(plan.stopCommands));
console.log('startCommands:', JSON.stringify(plan.startCommands));

// runCommands is the ONE place any service-manager command reaches the system; the fake is invoked
// BY ABSOLUTE PATH out of its directory, exactly as the cutover driver does.
const ran = serviceUnit.runCommands(
  (file, args) => spawnSync(path.join(fake.dir, path.basename(file)), args, { encoding: 'utf8' }),
  plan.stopCommands,
  { log: (line) => console.log('  ' + line) },
);
console.log('issued:', JSON.stringify(ran));
console.log('fake service-calls.jsonl:', fs.existsSync(fake.calls) ? fs.readFileSync(fake.calls, 'utf8').trim() : '(none)');
console.log('http requests observed:', JSON.stringify(seen));
TD5
cmd "CTM_PORT=$DEV_PORT $NODE_BIN $WORK_DIR/td5-probe.js $REPO_ROOT $WORK_DIR $DEV_PORT"
set +e
CTM_PORT="$DEV_PORT" "$NODE_BIN" "$WORK_DIR/td5-probe.js" "$REPO_ROOT" "$WORK_DIR" "$DEV_PORT" 2>&1 | tee "$WORK_DIR/td5.log"
set -e
expect_grep "the installer plans a service stop command" "$WORK_DIR/td5.log" "stopCommands:"
expect_grep "the stop command was issued to the fake service manager" "$WORK_DIR/td5.log" "run: "
expect_grep "the fake service manager recorded the call" "$WORK_DIR/td5.log" "fake service-calls.jsonl: {"
expect_grep "no HTTP request was made by the path" "$WORK_DIR/td5.log" "http requests observed: \[\]"
cmd "grep -n 'update-gate\\|/api/restart' packages/installer/lib/service-unit.js || echo '(no gate reference)'"
if grep -q 'update-gate\|/api/restart' "$REPO_ROOT/packages/installer/lib/service-unit.js"; then
  FAIL_COUNT=$((FAIL_COUNT + 1)); say "FAIL  service-unit.js references a gate"
else
  PASS_COUNT=$((PASS_COUNT + 1)); say "PASS  service-unit.js itself references no gate"
fi

if [ "$MODE" = after ]; then
  # The service switch now asks the RUNNING CTM's restart gate first. This
  # calls the gate FUNCTION only — packages/installer/lib/service-gate.js#waitForServiceGate with
  # `mode:'no_wait'` — never a service manager, never the installer's service switch. `--no-wait`
  # reports blocked and stops nothing (create-memda exits 75 on that verdict).
  step "call waitForServiceGate({mode:'no_wait'}) against :$DEV_PORT with a blocker armed"
  TD5_PID_BEFORE="$(ctm_pid)"
  arm_blocker td5 || say "[blocker] gate probe: no blocker armed (the gate may read clear)"
  show_gate
  cat > "$WORK_DIR/td5-gate.js" <<'TD5G'
'use strict';
// Calls ONLY packages/installer/lib/service-gate.js#waitForServiceGate — never the service switch.
const gate = require(process.argv[2]);
(async () => {
  const port = Number(process.argv[3]);
  const r = await gate.waitForServiceGate({ port, mode: 'no_wait', log: (line) => console.log('LOG ' + line) });
  console.log('TD5_RESULT ' + JSON.stringify(r));
  process.exit(r.proceed ? 0 : 75);
})().catch((error) => { console.log('TD5_ERROR ' + String((error && error.stack) || error)); process.exit(6); });
TD5G
cmd "$NODE_BIN $WORK_DIR/td5-gate.js packages/installer/lib/service-gate.js $DEV_PORT"
set +e
"$NODE_BIN" "$WORK_DIR/td5-gate.js" "$REPO_ROOT/packages/installer/lib/service-gate.js" "$DEV_PORT" 2>&1 | tee "$WORK_DIR/td5-gate.log"
TD5_RC="${PIPESTATUS[0]}"
set -e
say "waitForServiceGate exited $TD5_RC"
expect "waitForServiceGate --no-wait reports blocked (exit 75)" "$TD5_RC" 75
expect_grep "the gate call says proceed:false" "$WORK_DIR/td5-gate.log" '"proceed":false'
expect_grep "the gate call names the no_wait reason" "$WORK_DIR/td5-gate.log" '"reason":"no_wait"'
expect_grep "the gate call names the blocker label(s)" "$WORK_DIR/td5-gate.log" '"blockers":\["'
expect "nothing was stopped: the CTM pid is unchanged by the gate call" \
    "$([ "$(ctm_pid)" = "$TD5_PID_BEFORE" ] && echo same || echo changed)" same
  expect "nothing was stopped: Memda is still up and answers" \
    "$([ -n "$(memda_pid)" ] && echo up || echo down)" up
fi

# ---- -----------------------------------------------------------------------------------------
# `--expect after` ONLY: the intent door, the detached helper and the ledger row it writes are
# artifacts. In `before` mode /api/restart/intent does not exist, so running this section there would
# spend ~5 minutes waiting on a restart that can never come and bury the unguarded behaviour the
# `before` transcript is for.
if [ "$MODE" = after ]; then
# The owner's "restart when idle" intent. The box is BLOCKED (a session
# parked on an approval), so the intent must WAIT — the gate reports it, CTM keeps running — and only
# when the blocker is answered does the detached helper (tools/fleet-apply.js `--idle-restart --intent
# <id>`, spawned by the CTM door itself) run the restart and record its verdict.
gate_json() { curl -sS -m 5 "http://127.0.0.1:$DEV_PORT/api/instance/update-gate" 2>/dev/null || true; }
intent_field() {  # intent_field <file> <field>
  python3 -c 'import json,sys
try: d=json.load(open(sys.argv[1]))
except Exception: print(""); raise SystemExit
print(((d.get("restart_gate") or {}).get("intent") or {}).get(sys.argv[2], ""))' "$1" "$2" 2>/dev/null || echo ""
}
hdr "restart-when-idle: the intent waits for the blocker, then the helper restarts CTM"

step "arm a blocker that outlives the window (a session parked on an approval)"
D6_PID_BEFORE="$(ctm_pid)"
arm_blocker td6 long || { say "cannot run without a blocker"; exit 1; }
D6_SID="$(grep -o 'PARK_SESSION_CREATED [^ ]*' "$WORK_DIR/park-td6.out" 2>/dev/null | awk '{print $2}' | head -1)"
say "[intent] parked session: ${D6_SID:-<none>}"

step "wait until the WS create-lease ages out, so the parked approval is the ONLY blocker left"
# A terminal WebSocket `create` arms a ~120 s create-intent lease that also counts as an active session,
# and the helper restarts only at active_sessions == 0 — so the intent is created once the approval is
# the last blocker standing.
if wait_for_single_approval_blocker 200; then
  PASS_COUNT=$((PASS_COUNT + 1)); say "PASS  the parked approval is the only blocker left"
else
  FAIL_COUNT=$((FAIL_COUNT + 1)); say "FAIL  the parked approval never became the only blocker"
fi
show_gate

step "POST /api/restart/intent {scope:'ctm', deadline_ms:600000}"
http POST "http://127.0.0.1:$DEV_PORT/api/restart/intent" \
  -H "X-CTM-Restart-Requester: $(requester td6)" -H 'Content-Type: application/json' \
  -d '{"scope":"ctm","deadline_ms":600000}'
D6_ID="$(python3 -c 'import json,sys;print((json.load(open(sys.argv[1])).get("intent") or {}).get("id",""))' "$HTTP_BODY" 2>/dev/null || echo "")"
D6_STATE0="$(python3 -c 'import json,sys;print((json.load(open(sys.argv[1])).get("intent") or {}).get("state",""))' "$HTTP_BODY" 2>/dev/null || echo "")"
expect "the intent door accepted the request" "$HTTP_CODE" 200
expect "the intent id is a rint_ id" "$(printf '%s' "$D6_ID" | grep -Ec '^rint_[0-9a-f]{16}$')" 1
expect "the intent is waiting" "$D6_STATE0" waiting
say "[intent] $INTENT_FILE:"; cat "$INTENT_FILE" 2>/dev/null || say "(no file)"

step "the gate's intent field reports it with the blocker label; CTM stays up for 30 s"
# `restart_gate` is a CACHED fact (lib/restart-gate.js RESTART_GATE_TTL_MS = 30 s, timer-free
# stale-while-revalidate): an EXPIRED cache is served at once while a background flight refreshes it.
# The intent the POST just wrote therefore reaches `restart_gate.intent` on the read AFTER the cache
# expires, not on the read 5 s later — so poll instead of sampling once and calling a healthy cache a
# failure. (The very next read after an expiry returns the refreshed value, so this is ~2 s of polling
# once the TTL lapses; the ceiling is generous on purpose.)
D6_GATE1="$WORK_DIR/td6-gate-1.json"
for _ in $(seq 1 75); do
  gate_json > "$D6_GATE1"
  [ "$(intent_field "$D6_GATE1" id)" = "$D6_ID" ] && break
  sleep 1
done
python3 - "$D6_GATE1" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
print("restart_gate.intent:", json.dumps((d.get("restart_gate") or {}).get("intent")))
print("blockers:", json.dumps([{"id": b.get("id"), "label": b.get("label"), "why": b.get("why")}
                               for b in d.get("blocking_sessions") or [] if b.get("why")]))
PY
expect "the gate reports the intent just created" "$(intent_field "$D6_GATE1" id)" "$D6_ID"
expect "the gate reports the intent as waiting" "$(intent_field "$D6_GATE1" state)" waiting
expect_grep "the gate names the parked approval as the blocker" "$D6_GATE1" 'approval_wait'
D6_PID_T0="$(ctm_pid)"
sleep 30
D6_PID_T30="$(ctm_pid)"
expect "CTM pid unchanged for 30 s while blocked" \
  "$([ "$D6_PID_T0" = "$D6_PID_T30" ] && echo same || echo changed)" same
info "CTM pid while blocked: $D6_PID_T0 -> $D6_PID_T30"
gate_json > "$WORK_DIR/td6-gate-2.json"

step "answer the parked approval the normal way (POST /api/runtime/approvals/:id/resolve)"
D6_AID="$(curl -sS -m 5 "http://127.0.0.1:$DEV_PORT/api/runtime/approvals?session_id=$D6_SID&status=pending" \
  | python3 -c 'import sys,json;a=(json.load(sys.stdin).get("approvals") or []);print(a[0].get("approval_id") if a else "")' 2>/dev/null || echo "")"
say "[intent] pending approval id='${D6_AID:-<none>}'"
if [ -n "$D6_AID" ]; then
  http POST "http://127.0.0.1:$DEV_PORT/api/runtime/approvals/$D6_AID/resolve" -H 'Content-Type: application/json' \
    -d "{\"ctm_session_id\":\"$D6_SID\",\"approval_id\":\"$D6_AID\",\"decision\":\"allow\"}"
  expect "the answer API accepted the decision" "$HTTP_CODE" 200
  expect_body "the answer names the decision it applied" '"decision": "allow"'
else
  FAIL_COUNT=$((FAIL_COUNT + 1)); say "FAIL  no pending approval row was left to answer"
fi

step "wait for the detached helper to restart CTM once the box is idle"
D6_PID_AFTER="$(wait_pid_change ctm_pid "$D6_PID_BEFORE" 600 || echo "$D6_PID_BEFORE")"
expect "the helper restarted CTM (pid changed)" \
  "$([ "$D6_PID_AFTER" != "$D6_PID_BEFORE" ] && echo changed || echo same)" changed
say "[intent] CTM pid $D6_PID_BEFORE -> $D6_PID_AFTER"
if wait_ready 180; then say "CTM is ready again"; else say "CTM never came back"; fi
D6_STATE="$(curl -sS -m 5 "http://127.0.0.1:$DEV_PORT/api/restart/intent" \
  | python3 -c 'import sys,json;print((json.load(sys.stdin).get("intent") or {}).get("state",""))' 2>/dev/null || echo "")"
expect "the intent state is done" "$D6_STATE" done
D6_LEDGER_METHOD="$(ledger_field "intent:$D6_ID" method)"
D6_LEDGER_BLOCKED="$(ledger_field "intent:$D6_ID" guardVerdict.blocked)"
say "[intent] ledger row naming intent:$D6_ID:"
grep -F "intent:$D6_ID" "$LEDGER_FILE" 2>/dev/null | tail -2 || say "(no such row)"
expect "the ledger carries a restart row naming intent:$D6_ID" \
  "$([ "$D6_LEDGER_METHOD" = "<none>" ] && echo missing || echo present)" present
expect "that row's guard verdict is the REAL one (blocked:false)" "$D6_LEDGER_BLOCKED" false

step "the session lost no turn: the parked call got its answer, and the session is still there"
expect_grep "the parked tool call received the real permission decision" "$WORK_DIR/park-td6.out" 'permissionDecision'
D6_SESSIONS="$(curl -sS -m 5 "http://127.0.0.1:$DEV_PORT/api/diagnostics/session-resources" \
  | python3 -c 'import sys,json;print(" ".join(str(s.get("id","")) for s in (json.load(sys.stdin).get("sessions") or [])))' 2>/dev/null || echo "")"
say "[intent] sessions after the restart: $D6_SESSIONS"
expect "the session is still listed after the restart" \
  "$(printf '%s' "$D6_SESSIONS" | grep -Fc "$D6_SID")" 1
fi  # --expect after only

# ---- ------------------------------------------------------------------------------------------
hdr "what a session sees when Memda restarts mid-MCP-call"

step "run the Memda MCP stdio bridge against the dev Memda, issue a tools/call, restart Memda mid-call"
cat > "$WORK_DIR/m1-probe.js" <<'M1'
'use strict';
// Speaks MCP over stdio to packages/agent/bin/memda-mcp-stdio.js. A burst of tools/call runs while
// POST /api/restart/memda?force=true tears Memda down, so several calls are genuinely in flight when
// it dies. Records every JSON-RPC response/refusal, its latency, and whether a retry succeeds.
const { spawn } = require('node:child_process');
const http = require('node:http');
const [nodeBin, bridge, ctmPort] = process.argv.slice(2);
const port = Number(ctmPort);
const child = spawn(nodeBin, [bridge], { env: { ...process.env, CTM_PORT: String(port), MEMDA_PORT: String(port + 1) }, stdio: ['pipe', 'pipe', 'pipe'] });
const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
const t0 = Date.now();
let ok = 0, err = 0, retried = false;
child.stdout.on('data', (chunk) => {
  for (const line of String(chunk).split('\n')) {
    if (!line.trim()) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (typeof m.id !== 'number' || m.id < 2) continue;
    if (m.error) { err += 1; console.log(`M1_RESPONSE id=${m.id} ERROR after ${Date.now() - t0} ms: ${JSON.stringify(m.error).slice(0, 240)}`); }
    else { ok += 1; console.log(`M1_RESPONSE id=${m.id} ok after ${Date.now() - t0} ms: ${JSON.stringify(m.result).slice(0, 120)}`); }
    if (m.id === 2 && !retried) { retried = true; console.log('M1 waiting for Memda to come back, then retrying…'); setTimeout(doRetry, 15000); }
    if (m.id === 99) { console.log(`M1_SUMMARY ok=${ok} err=${err}`); console.log('M1_DONE'); setTimeout(() => { child.kill('SIGTERM'); process.exit(0); }, 300); }
  }
});
child.stderr.on('data', (d) => console.log(`M1_BRIDGE_STDERR ${String(d).slice(0, 300).trim()}`));
function restartMemda() {
  const req = http.request({ host: '127.0.0.1', port, path: '/api/restart/memda?force=true', method: 'POST',
    headers: { 'X-CTM-Restart-Requester': `wp0-m1 pid=${process.pid} tty=probe` } }, (res) => {
    let t = ''; res.on('data', (c) => { t += c; });
    res.on('end', () => console.log(`M1_RESTART_MEMDA HTTP ${res.statusCode} after ${Date.now() - t0} ms ${t.slice(0, 200)}`));
  });
  req.on('error', (e) => console.log(`M1_RESTART_MEMDA error ${e.message}`));
  req.end();
}
function doRetry() {
  console.log(`M1_RETRY_SENT ${Date.now() - t0} ms`);
  send({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'memda_memory_status', arguments: {} } });
}
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'wp0-m1', version: '0' } } });
setTimeout(() => send({ jsonrpc: '2.0', method: 'notifications/initialized' }), 300);
setTimeout(() => {
  console.log(`M1_CALL_SENT ${Date.now() - t0} ms`);
  for (let i = 0; i < 12; i += 1)
    setTimeout(() => send({ jsonrpc: '2.0', id: 2 + i, method: 'tools/call', params: { name: 'memda_memory_status', arguments: {} } }), i * 150);
  setTimeout(restartMemda, 400);
}, 900);
setTimeout(() => { console.log('M1_HARD_TIMEOUT'); child.kill('SIGTERM'); process.exit(1); }, 90000);
M1
cmd "$NODE_BIN $WORK_DIR/m1-probe.js … (CTM_PORT=$DEV_PORT)"
set +e
"$NODE_BIN" "$WORK_DIR/m1-probe.js" "$NODE_BIN" "$REPO_ROOT/packages/agent/bin/memda-mcp-stdio.js" "$DEV_PORT" 2>&1 | tee "$WORK_DIR/m1.log"
set -e
expect_grep "the tools/call mid-restart returned a JSON-RPC response id=2" "$WORK_DIR/m1.log" "M1_RESPONSE id=2"
expect_grep "the retry after Memda was back succeeded (M1_DONE)" "$WORK_DIR/m1.log" "M1_DONE"

# ---- ------------------------------------------------------------------------------------------
hdr "does a parked approval survive a CTM restart?"

step "park a FRESH approval (the forced CTM restart above already destroyed the earlier park)"
M2_PARK="$WORK_DIR/park-m2.out"
arm_blocker m2 || { say "cannot run without a blocker"; exit 1; }
say "parked hook client pid=$PARK_PID"
cmd "grep '[approval-hook] PARKED' $DEV_LOG"
grep -c '\[approval-hook\] PARKED' "$DEV_LOG" | sed 's/^/PARKED lines so far: /'

step "force a CTM restart while the approval is parked"
CTM_PID_M2="$(ctm_pid)"
http POST "http://127.0.0.1:$DEV_PORT/api/restart/ctm?force=true" -H "X-CTM-Restart-Requester: $(requester m2)"
M2_RESTART_CODE="$HTTP_CODE"
if wait_ready 120; then say "CTM is ready again (pid $CTM_PID_M2 -> $(ctm_pid))"; else say "CTM never came back"; fi

step "what happened to the parked call"
sleep 3
say "--- parked hook client output (park-m2.out) ---"
cat "$M2_PARK" 2>/dev/null || say "(none)"
say "--- client state ---"
if kill -0 "$PARK_PID" 2>/dev/null; then say "the parked hook client is STILL RUNNING (pid $PARK_PID)"; else say "the parked hook client has exited"; fi
say "--- server log: PARKED / RESOLVED lines ---"
grep -E '\[approval-hook\] (PARKED|RESOLVED)' "$DEV_LOG" | tail -10 || true
say "--- pending approvals the UI would show ---"
curl -sS -m 5 "http://127.0.0.1:$DEV_PORT/api/runtime/approvals?session_id=$(grep -o 'PARK_SESSION_CREATED wp0-m2-[0-9]*-[0-9]*' "$M2_PARK" 2>/dev/null | awk '{print $2}' | head -1)" | head -c 600 || true

step "answer the pending approval through the API the UI uses"
M2_SID="$(grep -o 'PARK_SESSION_CREATED [^ ]*' "$M2_PARK" 2>/dev/null | awk '{print $2}' | head -1)"
M2_APPROVAL_ID="$(curl -sS -m 5 "http://127.0.0.1:$DEV_PORT/api/runtime/approvals?session_id=$M2_SID&status=pending" | python3 -c 'import sys,json;d=json.load(sys.stdin);a=d.get("approvals") or [];print(a[0].get("approvalId") or a[0].get("approval_id") or "" if a else "")' 2>/dev/null || echo "")"
say "session=$M2_SID pending approval id='${M2_APPROVAL_ID:-<none>}'"
if [ -n "$M2_APPROVAL_ID" ]; then
  http POST "http://127.0.0.1:$DEV_PORT/api/runtime/approvals/$M2_APPROVAL_ID/resolve" \
    -H 'Content-Type: application/json' \
    -d "{\"ctm_session_id\":\"$M2_SID\",\"approval_id\":\"$M2_APPROVAL_ID\",\"decision\":\"allow\"}"
  expect "the answer API did not 5xx" "$([ "$HTTP_CODE" -lt 500 ] && echo ok || echo error)" ok
else
  info "no pending approval row survived the restart (the UI would have nothing to answer)"
fi
sleep 3
say "--- parked hook client output, after the answer attempt ---"
cat "$M2_PARK" 2>/dev/null || say "(none)"

# ---- summary --------------------------------------------------------------------------------------
hdr "assertions — restart doors (--expect $MODE)"
say "PASS $PASS_COUNT   FAIL $FAIL_COUNT"
if [ "$FAIL_COUNT" -gt 0 ]; then
  say "RESULT: FAIL — $FAIL_COUNT assertion(s) failed; the FAIL lines above are the finding"
  hdr "proof complete — cleaning up (EXIT trap stops only what this script started)"
  exit 1
fi
say "RESULT: PASS — every assertion above reproduced today's behaviour"

step "cleanup evidence — the dev instance and its ports are released by the EXIT trap below"
cmd "bash tools/dev.sh --print-config   (DEV_CTM_PORT=$DEV_PORT)"
( cd "$REPO_ROOT" && DEV_CTM_PORT="$DEV_PORT" MEMDA_DEV_DIR="$DATA_DIR" bash tools/dev.sh --print-config ) || true
cmd "lsof -ti :$DEV_PORT  (empty once the trap has stopped the instance)"
say "(the trap runs after this line; the transcript tail shows the stop)"
hdr "proof complete — cleaning up (EXIT trap stops only what this script started)"
