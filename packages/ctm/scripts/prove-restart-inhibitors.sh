#!/usr/bin/env bash
# Planned restarts wait for declared work: prove it end to end on real dev processes — never on ports
# 3456/3457, never on the primary CTM/Memda.
#
#   On dev A, with a live `restart-inhibit run --scope build,restart … -- sleep 600` hold:
#          (1) POST /api/restart/ctm?force=true is refused 409 restart_inhibited naming the hold;
#          (2) `tools/fleet-apply.js --local <target>` against dev A waits (its state stays
#              waiting_idle and the update gate names the hold);
#          (3) after the hold is released the SAME apply proceeds, dev A restarts, and the dev
#              restart ledger records it.
#   Dev A's scratch clone with `ctm.fleetSelfRestart false`: the box-side fleet doors refuse
#          with `self_restart_off` — the idle-restart verdict, `tools/fleet-apply.js --local`, and
#          `acceptFleetBundle` (the HTTP bundle door's own function) — showing each response.
#
# Usage:
#   prove-restart-inhibitors.sh \
#     [DEV_A_PORT] [DEV_A_DATA_DIR] [DEV_A_REPO] [DEV_A_INHIB_DIR] \
#     [DEV_B_PORT] [DEV_B_DATA_DIR] [DEV_B_REPO] [DEV_B_INHIB_DIR]
#
# Each value may also be supplied through the matching DEV_A_*/DEV_B_* environment variable; an
# explicit environment value wins over the positional one. DEV_B_* is optional: nothing in this
# proof needs a second dev instance, and a bare dev CTM refuses an inbound bundle before the freeze
# (the peer-coordinator fence, packages/ctm/lib/api/fleet.js:1435-1440 ->
# packages/ctm/lib/replica-authority.js:182-195) — the frozen-clone case is therefore proven
# through dev A's own box-side fleet doors.
#
# The script starts the dev instances it needs with `bash tools/dev.sh --fresh`, prints a transcript of
# every step (command, HTTP status, JSON/ledger line), and its EXIT trap releases every hold and stops
# every instance it started with the documented `bash tools/dev.sh --stop <port>`.
#
# Nothing here writes the real restart-inhibitor registry: every hold and every dev instance is pinned
# to DEV_A_INHIB_DIR through CTM_RESTART_INHIBITOR_DIR.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
RESTART_INHIBIT="$REPO_ROOT/tools/restart-inhibit.js"

DEV_A_PORT="${DEV_A_PORT:-${1:-4418}}"
DEV_A_DATA_DIR="${DEV_A_DATA_DIR:-${2:-}}"
DEV_A_REPO="${DEV_A_REPO:-${3:-}}"
DEV_A_INHIB_DIR="${DEV_A_INHIB_DIR:-${4:-}}"
DEV_B_PORT="${DEV_B_PORT:-${5:-}}"
DEV_B_DATA_DIR="${DEV_B_DATA_DIR:-${6:-}}"
DEV_B_REPO="${DEV_B_REPO:-${7:-}}"
DEV_B_INHIB_DIR="${DEV_B_INHIB_DIR:-${8:-}}"

HOLD_PID=""
APPLY_PID=""
STARTED_DEV_A=0
STARTED_DEV_B=0
WORK_DIR=""

# COALESCING is a DIFFERENT gate from the restart inhibitor this proof is about: a fresh
# restart-ledger row (the refused POST above writes one) puts a local apply on
# `coalescing: min_interval` for up to MIN_INTERVAL_MS = 2 h
# (packages/ctm/lib/fleet-restart-coalesce.js:44, the hold text at
# packages/ctm/lib/fleet-restart-coalesce.js:137 coalesceHoldText). Pinning the policy to zero through its own
# documented env knobs (whole ms >= 0; see `policyFromEnv`, fleet-restart-coalesce.js:66-79) leaves
# the declared hold as the ONLY thing holding this apply — which is what this proof is about. Without it
# the run would sit ~2 h in the coalescing wait and the defer under test would be indistinguishable
# from the policy hold.
COALESCE_OFF=(CTM_FLEET_RESTART_QUIET_MS=0 CTM_FLEET_RESTART_MIN_INTERVAL_MS=0 CTM_FLEET_RESTART_MAX_WAIT_MS=0)

say() { printf '%s\n' "$*"; }
hdr() { printf '\n================================================================\n%s\n================================================================\n' "$*"; }
step() { printf '\n--- %s\n' "$*"; }
cmd() { printf '\n$ %s\n' "$*"; }

# Refuse the primary ports outright: this proof must never touch the owner's live workbench.
for port in "$DEV_A_PORT" "${DEV_B_PORT:-}"; do
  case "$port" in
    3456|3457) echo "refusing primary port $port (3456/3457 are the primary CTM/Memda, never a dev target)" >&2; exit 2 ;;
  esac
done

for name in DEV_A_PORT DEV_A_DATA_DIR DEV_A_REPO DEV_A_INHIB_DIR; do
  if [ -z "${!name}" ]; then
    echo "$name is required (port, data dir, scratch-clone repo root, inhibitor dir)" >&2
    exit 2
  fi
done

cleanup() {
  local rc="${1:-0}"
  set +e
  if [ -n "$APPLY_PID" ] && kill -0 "$APPLY_PID" 2>/dev/null; then
    say "[cleanup] stopping the fleet-apply helper (pid $APPLY_PID)"
    kill -TERM "$APPLY_PID" 2>/dev/null
  fi
  release_hold
  if [ "$STARTED_DEV_A" = "1" ]; then
    say "[cleanup] stopping dev A on :$DEV_A_PORT"
    ( cd "$DEV_A_REPO" && MEMDA_DEV_DIR="$DEV_A_DATA_DIR" bash tools/dev.sh --stop "$DEV_A_PORT" ) >/dev/null 2>&1 || true
  fi
  if [ "$STARTED_DEV_B" = "1" ] && [ -n "$DEV_B_PORT" ]; then
    say "[cleanup] stopping dev B on :$DEV_B_PORT"
    ( cd "${DEV_B_REPO:-$DEV_A_REPO}" && MEMDA_DEV_DIR="$DEV_B_DATA_DIR" bash tools/dev.sh --stop "$DEV_B_PORT" ) >/dev/null 2>&1 || true
  fi
  # A run with failed assertions keeps its logs (apply.log, the raw bodies) — the FAIL line points at
  # the reason and the full log is what a reader needs next; a clean run's scratch dir goes away.
  if [ "${FAIL_COUNT:-0}" -gt 0 ]; then
    say "[cleanup] keeping $WORK_DIR — this run had $FAIL_COUNT failed assertion(s)"
  elif [ -n "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
  exit "$rc"
}
trap 'cleanup $?' EXIT

# ---- helpers --------------------------------------------------------------------------------------

list_holds() {
  CTM_RESTART_INHIBITOR_DIR="$DEV_A_INHIB_DIR" node "$RESTART_INHIBIT" list --json
}

release_hold() {
  if [ -n "$HOLD_PID" ] && kill -0 "$HOLD_PID" 2>/dev/null; then
    say "[cleanup] releasing the declared hold (pid $HOLD_PID) — its CLI forwards SIGTERM to the sleep child and releases the registry entry"
    kill -TERM "$HOLD_PID" 2>/dev/null || true
    for _ in $(seq 1 20); do
      kill -0 "$HOLD_PID" 2>/dev/null || break
      sleep 0.5
    done
  fi
  HOLD_PID=""
}

wait_for_ready() {
  local port="$1" tries="${2:-60}"
  local i
  for i in $(seq 1 "$tries"); do
    if curl -sf -m 3 "http://127.0.0.1:$port/readyz" 2>/dev/null | grep -q '"ok":true'; then return 0; fi
    sleep 3
  done
  return 1
}

wait_for_log() {
  local file="$1" pattern="$2" tries="${3:-60}"
  local i
  for i in $(seq 1 "$tries"); do
    if grep -q "$pattern" "$file" 2>/dev/null; then return 0; fi
    sleep 3
  done
  return 1
}

http() {
  # http METHOD url [curl args…] — prints `HTTP <code>` then the pretty JSON body, and leaves the code
  # in HTTP_CODE / the raw body in HTTP_BODY for the assertion helpers below.
  local method="$1" url="$2"; shift 2
  local out="$WORK_DIR/http.out" code
  code="$(curl -sS -m 15 -o "$out" -w '%{http_code}' -X "$method" "$@" "$url" || echo 000)"
  HTTP_CODE="$code"
  HTTP_BODY="$out"
  say "HTTP $code"
  if python3 -c 'import sys,json;json.load(open(sys.argv[1]))' "$out" 2>/dev/null; then
    # Assertions grep the file the transcript SHOWS (json.tool's spacing), not curl's compact bytes.
    python3 -m json.tool "$out" | tee "$WORK_DIR/http.pretty.json"
    HTTP_BODY="$WORK_DIR/http.pretty.json"
  else
    cat "$out"
  fi
  return 0
}

# Assertions: an unattended proof has to say pass/fail per acceptance criterion rather than leaving the
# reader to eyeball the transcript. Every check below appends one PASS/FAIL line; the script exits
# non-zero if any failed (a FAILING proof is a finding — the run still prints its whole transcript).
PASS_COUNT=0
FAIL_COUNT=0
expect() {
  # expect <label> <actual> <expected>
  if [ "$2" = "$3" ]; then
    PASS_COUNT=$((PASS_COUNT + 1)); say "PASS  $1  ($2)"
  else
    FAIL_COUNT=$((FAIL_COUNT + 1)); say "FAIL  $1  — expected '$3', got '$2'"
  fi
}
expect_grep() {
  # expect_grep <label> <file> <pattern>
  if [ -f "$2" ] && grep -q -- "$3" "$2"; then
    PASS_COUNT=$((PASS_COUNT + 1)); say "PASS  $1  (contains '$3')"
  else
    FAIL_COUNT=$((FAIL_COUNT + 1)); say "FAIL  $1  — '$3' not found in $2"
  fi
}
expect_body() { expect_grep "$1" "$HTTP_BODY" "$2"; }

start_dev() {
  # start_dev <port> <data_dir> <repo> <inhib_dir> <logfile>
  local port="$1" data="$2" repo="$3" inhib="$4" log="$5"
  say "[start] dev instance :$port from $repo (data $data, inhibitors $inhib)"
  ( cd "$repo" \
    && DEV_CTM_PORT="$port" MEMDA_DEV_DIR="$data" MEMDA_DEV_PLUGIN_HOME="$data/plugin-home" \
       CTM_RESTART_INHIBITOR_DIR="$inhib" \
       nohup bash tools/dev.sh --fresh >"$log" 2>&1 & )
}

port_busy() { [ -n "$(lsof -ti ":$1" -sTCP:LISTEN 2>/dev/null || true)" ]; }

# ---- main -----------------------------------------------------------------------------------------

WORK_DIR="$(mktemp -d)"

hdr "planned restarts wait for declared work"
say "repo root (tools):  $REPO_ROOT"
say "dev A: port $DEV_A_PORT  data $DEV_A_DATA_DIR  clone $DEV_A_REPO  inhibitors $DEV_A_INHIB_DIR"
[ -n "$DEV_B_PORT" ] && say "dev B: port $DEV_B_PORT  data $DEV_B_DATA_DIR  clone ${DEV_B_REPO:-<same as A>}  inhibitors ${DEV_B_INHIB_DIR:-<same as A>}"

if port_busy "$DEV_A_PORT"; then
  say "[start] dev A is already listening on :$DEV_A_PORT — the trap will NOT stop an instance it did not start"
else
  start_dev "$DEV_A_PORT" "$DEV_A_DATA_DIR" "$DEV_A_REPO" "$DEV_A_INHIB_DIR" "$WORK_DIR/dev-a.log"
  STARTED_DEV_A=1
fi
if [ -n "$DEV_B_PORT" ] && [ "$DEV_B_PORT" != "$DEV_A_PORT" ]; then
  if port_busy "$DEV_B_PORT"; then
    say "[start] dev B is already listening on :$DEV_B_PORT"
  else
    start_dev "$DEV_B_PORT" "$DEV_B_DATA_DIR" "${DEV_B_REPO:-$DEV_A_REPO}" "${DEV_B_INHIB_DIR:-$DEV_A_INHIB_DIR}" "$WORK_DIR/dev-b.log"
    STARTED_DEV_B=1
  fi
fi

step "wait for dev A /readyz to report ready"
if ! wait_for_ready "$DEV_A_PORT" 80; then
  say "dev A never became ready; last log lines:"
  tail -40 "$WORK_DIR/dev-a.log" 2>/dev/null || true
  exit 1
fi
cmd "curl -sS http://127.0.0.1:$DEV_A_PORT/readyz"
BOOT_SHA="$(curl -sS -m 5 "http://127.0.0.1:$DEV_A_PORT/readyz" | python3 -c 'import sys,json;print(json.load(sys.stdin)["build"]["sha"])')"
say "dev A is ready; running build sha = $BOOT_SHA"

# ------------------------------------------------------------------------------------------------
hdr "a planned restart waits for a declared build+restart hold (dev A :$DEV_A_PORT)"

step "dev A's clone is not left frozen by an earlier frozen-clone run (the proof is re-runnable)"
cmd "git -C $DEV_A_REPO config --unset ctm.fleetSelfRestart 2>/dev/null || true   # unset: nothing to unfreeze"
git -C "$DEV_A_REPO" config --unset ctm.fleetSelfRestart 2>/dev/null || true
expect "the clone is unfrozen before the hold leg" "$(git -C "$DEV_A_REPO" config --get ctm.fleetSelfRestart || echo 'unset')" unset

step "the fleet target: one new local move on dev A's clone (so the restart boots a new build)"
cmd "git -C $DEV_A_REPO commit --allow-empty -m 'proof: local move'"
( cd "$DEV_A_REPO" && git -c user.email=proof@example.invalid -c user.name='Proof' commit --allow-empty -q -m 'proof: local move' )
TARGET_SHA="$(git -C "$DEV_A_REPO" rev-parse HEAD)"
say "dev A clone HEAD (target) = $TARGET_SHA"
if [ "$TARGET_SHA" = "$BOOT_SHA" ] || [ "${TARGET_SHA#"$BOOT_SHA"}" != "$TARGET_SHA" ]; then
  say "target equals the running build — the local apply would skip the restart; refusing to continue"
  exit 1
fi

step "declare the live hold: restart-inhibit run --scope build,restart … -- sleep 600"
HOLD_CMD=(node "$RESTART_INHIBIT" run --scope build,restart --reason "declared build+restart work" --hold 30m -- sleep 600)
cmd "CTM_RESTART_INHIBITOR_DIR=$DEV_A_INHIB_DIR CTM_DATA_DIR=$DEV_A_DATA_DIR CTM_PORT=$DEV_A_PORT ${HOLD_CMD[*]} &"
CTM_RESTART_INHIBITOR_DIR="$DEV_A_INHIB_DIR" CTM_DATA_DIR="$DEV_A_DATA_DIR" CTM_PORT="$DEV_A_PORT" \
  "${HOLD_CMD[@]}" >"$WORK_DIR/hold.log" 2>&1 &
HOLD_PID=$!
sleep 2
say "hold CLI pid = $HOLD_PID"
cmd "CTM_RESTART_INHIBITOR_DIR=$DEV_A_INHIB_DIR node $RESTART_INHIBIT list --json"
list_holds
HOLD_ID="$(list_holds | python3 -c 'import sys,json;e=[x for x in json.load(sys.stdin) if x.get("state")=="live" and "declared build+restart work" in (x.get("reason") or "")];print(e[0]["id"] if e else "")')"
say "live hold id = $HOLD_ID"
expect "the declared hold reads live" "$([ -n "$HOLD_ID" ] && echo yes || echo no)" yes
[ -n "$HOLD_ID" ] || { say "the declared hold did not read live"; exit 1; }

step "POST /api/restart/ctm?force=true is refused 409 restart_inhibited"
http POST "http://127.0.0.1:$DEV_A_PORT/api/restart/ctm?force=true" \
  -H "X-CTM-Restart-Requester: $(whoami) pid=$$ tty=prove-script"
expect "the restart door is refused" "$HTTP_CODE" 409
expect_body "the refusal code is restart_inhibited" '"error": "restart_inhibited"'
expect_body "the refusal names the declared hold" "$HOLD_ID"
expect_body "the refusal still reports build_change" '"build_change": true'

step "the update gate names the same hold (the defer reason fleet-apply polls)"
http GET "http://127.0.0.1:$DEV_A_PORT/api/instance/update-gate"
expect "the update gate is blocked" "$HTTP_CODE" 409
expect_body "the gate's reason is the hold" '"reason": "restart_inhibited"'
expect_body "the gate names the declared hold" "$HOLD_ID"
expect_body "the block is not an open-turn hold" '"open_turn_only": false'

say "coalescing policy pinned OFF for the applies below (${COALESCE_OFF[*]}) so the hold under test is the inhibitor (see the script header)"

step "the fleet apply against dev A waits (state = waiting_idle); it is started in the background"
cmd "CTM_PORT=$DEV_A_PORT CTM_DATA_DIR=$DEV_A_DATA_DIR CTM_RESTART_INHIBITOR_DIR=$DEV_A_INHIB_DIR env ${COALESCE_OFF[*]} node $DEV_A_REPO/bin/fleet-apply.js --local $TARGET_SHA &"
CTM_PORT="$DEV_A_PORT" CTM_DATA_DIR="$DEV_A_DATA_DIR" CTM_RESTART_INHIBITOR_DIR="$DEV_A_INHIB_DIR" \
  env "${COALESCE_OFF[@]}" node "$DEV_A_REPO/bin/fleet-apply.js" --local "$TARGET_SHA" >"$WORK_DIR/apply.log" 2>&1 &
APPLY_PID=$!
say "fleet-apply pid = $APPLY_PID; waiting one idle poll (15 s) before reading its state"
sleep 20
cmd "cat $DEV_A_DATA_DIR/fleet/state.json"
cat "$DEV_A_DATA_DIR/fleet/state.json" 2>/dev/null || say "(no state file yet)"
say ""
cmd "tail -5 $WORK_DIR/apply.log"
tail -5 "$WORK_DIR/apply.log" 2>/dev/null || true
expect_grep "the apply is waiting for idle" "$DEV_A_DATA_DIR/fleet/state.json" '"state":"waiting_idle"'
expect_grep "the coalescing policy is out of the way" "$WORK_DIR/apply.log" 'coalescing: ready'

step "it is STILL waiting one idle poll later, and dev A has NOT restarted (the hold is live)"
sleep 20
cmd "cat $DEV_A_DATA_DIR/fleet/state.json"
cat "$DEV_A_DATA_DIR/fleet/state.json" 2>/dev/null || say "(no state file yet)"
say ""
cmd "curl -sS http://127.0.0.1:$DEV_A_PORT/readyz   (build.sha while the hold is live)"
HELD_SHA="$(curl -sS -m 5 "http://127.0.0.1:$DEV_A_PORT/readyz" | python3 -c 'import sys,json;print(json.load(sys.stdin)["build"]["sha"])' 2>/dev/null || echo '')"
say "build.sha while held = $HELD_SHA  (boot was $BOOT_SHA; target $TARGET_SHA is NOT running yet)"
expect "dev A has not restarted while the hold is live" "$HELD_SHA" "$BOOT_SHA"
expect_grep "the apply is still waiting for idle" "$DEV_A_DATA_DIR/fleet/state.json" '"state":"waiting_idle"'

step "release the hold — SIGTERM the run CLI, which releases the registry entry"
release_hold
cmd "CTM_RESTART_INHIBITOR_DIR=$DEV_A_INHIB_DIR node $RESTART_INHIBIT list"
CTM_RESTART_INHIBITOR_DIR="$DEV_A_INHIB_DIR" node "$RESTART_INHIBIT" list
expect "the hold is released (registry is empty)" "$(list_holds | python3 -c 'import sys,json;print(len(json.load(sys.stdin)))')" 0

step "the SAME apply proceeds: restart accepted, dev A boots the new build, ledger row written"
if wait_for_log "$WORK_DIR/apply.log" 'restart accepted' 40; then
  say "fleet-apply observed: restart accepted"
else
  say "fleet-apply did not reach 'restart accepted' in time; log tail:"
fi
cmd "tail -12 $WORK_DIR/apply.log"
tail -12 "$WORK_DIR/apply.log" 2>/dev/null || true
TARGET_SHORT="${TARGET_SHA:0:12}"
expect_grep "the same apply restarted the box" "$WORK_DIR/apply.log" 'restart accepted (200)'
if wait_for_ready "$DEV_A_PORT" 80; then
  cmd "curl -sS http://127.0.0.1:$DEV_A_PORT/readyz  (build.sha)"
  curl -sS -m 5 "http://127.0.0.1:$DEV_A_PORT/readyz" | python3 -c 'import sys,json;b=json.load(sys.stdin)["build"];print(json.dumps(b))'
  NEW_SHA="$(curl -sS -m 5 "http://127.0.0.1:$DEV_A_PORT/readyz" | python3 -c 'import sys,json;print(json.load(sys.stdin)["build"]["sha"])')"
  say "dev A boot sha: $BOOT_SHA -> $NEW_SHA  (target $TARGET_SHA)"
else
  NEW_SHA=""
  say "dev A did not become ready again in time"
fi
expect "dev A boots the target build" "$NEW_SHA" "$TARGET_SHORT"
cmd "tail -1 $DEV_A_DATA_DIR/logs/restart-ledger.jsonl"
tail -1 "$DEV_A_DATA_DIR/logs/restart-ledger.jsonl" 2>/dev/null || say "(no ledger row)"
expect_grep "the dev restart ledger records the restart" "$DEV_A_DATA_DIR/logs/restart-ledger.jsonl" "$TARGET_SHORT"
cmd "tail -2 $WORK_DIR/dev-a.log   (the dev launcher's own relaunch line)"
tail -2 "$WORK_DIR/dev-a.log" 2>/dev/null || true
wait_for_log "$WORK_DIR/apply.log" 'updated: CTM is running' 20 || say "fleet-apply has not written its final line yet"
APPLY_RC=0
wait "$APPLY_PID" || APPLY_RC=$?
say "fleet-apply exit code = $APPLY_RC"
cmd "tail -14 $WORK_DIR/apply.log"
tail -14 "$WORK_DIR/apply.log" 2>/dev/null || true
APPLY_PID=""

# ------------------------------------------------------------------------------------------------
hdr "ctm.fleetSelfRestart=false refuses the fleet doors with self_restart_off"

step "freeze dev A's clone"
cmd "git -C $DEV_A_REPO config ctm.fleetSelfRestart false"
git -C "$DEV_A_REPO" config ctm.fleetSelfRestart false
cmd "git -C $DEV_A_REPO config --get ctm.fleetSelfRestart"
git -C "$DEV_A_REPO" config --get ctm.fleetSelfRestart
expect "the clone is frozen" "$(git -C "$DEV_A_REPO" config --get ctm.fleetSelfRestart || echo '')" false

step "the box-side apply helper refuses before any restart"
cmd "CTM_PORT=$DEV_A_PORT CTM_DATA_DIR=$DEV_A_DATA_DIR env ${COALESCE_OFF[*]} node $DEV_A_REPO/bin/fleet-apply.js --local $TARGET_SHA ; echo exit=\$?"
set +e
( CTM_PORT="$DEV_A_PORT" CTM_DATA_DIR="$DEV_A_DATA_DIR" CTM_RESTART_INHIBITOR_DIR="$DEV_A_INHIB_DIR" \
    env "${COALESCE_OFF[@]}" node "$DEV_A_REPO/bin/fleet-apply.js" --local "$TARGET_SHA" ) 2>&1 | tee "$WORK_DIR/frozen-apply.log"
APPLY_CODE="${PIPESTATUS[0]}"
set -e
say "exit=$APPLY_CODE"
expect "the apply helper exits 3 (refused)" "$APPLY_CODE" 3
expect_grep "the refusal names the freeze" "$WORK_DIR/frozen-apply.log" 'ctm.fleetSelfRestart is false in this clone'
expect_grep "no restart was attempted" "$WORK_DIR/frozen-apply.log" 'refused'

step "the fleet idle-restart door writes its refusal verdict"
say "  (a) handed the dev instance's own tag: the door refuses a dev instance OUTRIGHT, before it ever"
say "      reads the freeze (packages/ctm/lib/restart-guard.js:361-365 restartRefusalReason"
say "      -> 'dev_instance', called first at packages/ctm/lib/fleet-update.js:1042)"
cmd "CTM_INSTANCE_TAG=dev-$DEV_A_PORT CTM_PORT=$DEV_A_PORT CTM_DATA_DIR=$DEV_A_DATA_DIR node $DEV_A_REPO/bin/fleet-apply.js --idle-restart ; echo exit=\$?"
set +e
( CTM_INSTANCE_TAG="dev-$DEV_A_PORT" CTM_PORT="$DEV_A_PORT" CTM_DATA_DIR="$DEV_A_DATA_DIR" CTM_RESTART_INHIBITOR_DIR="$DEV_A_INHIB_DIR" \
    node "$DEV_A_REPO/bin/fleet-apply.js" --idle-restart )
IDLE_CODE=$?
set -e
say "exit=$IDLE_CODE"
cmd "cat $DEV_A_DATA_DIR/fleet-sync/last-restart.json"
cat "$DEV_A_DATA_DIR/fleet-sync/last-restart.json" 2>/dev/null || say "(no verdict file)"
expect "the idle-restart door exits 3" "$IDLE_CODE" 3
expect_grep "the verdict a dev instance gets is dev_instance" "$DEV_A_DATA_DIR/fleet-sync/last-restart.json" '"reason": "dev_instance"'
say ""
say "  (b) with the tag unset — the helper's own env contract, and what a plain checkout sees — the"
say "      FREEZE is what refuses it (packages/ctm/lib/fleet-update.js:1098-1102 -> 'self_restart_off')"
cmd "CTM_PORT=$DEV_A_PORT CTM_DATA_DIR=$DEV_A_DATA_DIR node $DEV_A_REPO/bin/fleet-apply.js --idle-restart ; echo exit=\$?"
set +e
( CTM_PORT="$DEV_A_PORT" CTM_DATA_DIR="$DEV_A_DATA_DIR" CTM_RESTART_INHIBITOR_DIR="$DEV_A_INHIB_DIR" \
    node "$DEV_A_REPO/bin/fleet-apply.js" --idle-restart )
IDLE_CODE=$?
set -e
say "exit=$IDLE_CODE"
cmd "cat $DEV_A_DATA_DIR/fleet-sync/last-restart.json"
cat "$DEV_A_DATA_DIR/fleet-sync/last-restart.json" 2>/dev/null || say "(no verdict file)"
expect "the idle-restart door exits 3" "$IDLE_CODE" 3
expect_grep "the verdict is self_restart_off" "$DEV_A_DATA_DIR/fleet-sync/last-restart.json" '"reason": "self_restart_off"'

step "acceptFleetBundle (the HTTP bundle door's own function) refuses the bundle with the JSON body"
BUNDLE="$WORK_DIR/frozen-clone.bundle"
# A THIN bundle: the door streams the body to disk with a 64 MiB cap
# (packages/ctm/lib/fleet-update.js:76 FLEET_BUNDLE_MAX_BYTES), and a full-history
# `git bundle create … main` is far larger — it would stop at HTTP 413 `fleet_bundle_too_large`
# before ever reaching the freeze check. `^<target>` keeps exactly the one commit under test, and the
# prerequisite is present in the clone the door reads, so `git bundle verify` passes.
cmd "git -C $DEV_A_REPO bundle create $BUNDLE $TARGET_SHA^..main"
git -C "$DEV_A_REPO" bundle create "$BUNDLE" "$TARGET_SHA^..main" >/dev/null
cmd "ls -l $BUNDLE"
ls -l "$BUNDLE"
cmd "node - $DEV_A_REPO $DEV_A_DATA_DIR $TARGET_SHA $BUNDLE   # probe body below: acceptFleetBundle(<bundle stream>, {to, repoRoot, dataDir})"
set +e
node - "$DEV_A_REPO" "$DEV_A_DATA_DIR" "$TARGET_SHA" "$BUNDLE" <<'PROBE' 2>&1 | tee "$WORK_DIR/bundle-door.log"
const fs = require('node:fs');
const path = require('node:path');
const [repoRoot, dataDir, to, bundlePath] = process.argv.slice(2);
let ctmDirs = ['packages/ctm'];
try { ctmDirs = require('@memda/shared/repo-root').CTM_DIR_CANDIDATES; } catch { /* expected: a checkout without the linked workspace */ }
const fleetUpdate = ctmDirs.map((dir) => path.join(repoRoot, dir, 'lib', 'fleet-update.js')).find((file) => fs.existsSync(file));
if (!fleetUpdate) throw new Error(`no lib/fleet-update.js under ${repoRoot} (tried ${ctmDirs.join(', ')})`);
const { acceptFleetBundle } = require(fleetUpdate);
(async () => {
  const result = await acceptFleetBundle(fs.createReadStream(bundlePath), { to, repoRoot, dataDir, port: process.env.CTM_PORT });
  process.stdout.write(`POST /api/fleet/bundle?to=${to} -> HTTP ${result.status}\n${JSON.stringify(result.body, null, 2)}\n`);
})().catch((error) => { process.stderr.write(`probe failed: ${error && error.stack}\n`); process.exit(1); });
PROBE
set -e
expect_grep "the bundle door refuses the bundle" "$WORK_DIR/bundle-door.log" 'HTTP 409'
expect_grep "the body is fleet_refused" "$WORK_DIR/bundle-door.log" '"error": "fleet_refused"'
expect_grep "the reason is self_restart_off" "$WORK_DIR/bundle-door.log" '"reason": "self_restart_off"'

say ""
say "the box-side fleet doors above each answered self_restart_off for the frozen clone."
hdr "assertions — planned restarts and the frozen clone"
say "PASS $PASS_COUNT   FAIL $FAIL_COUNT"
if [ "$FAIL_COUNT" -gt 0 ]; then
  say "RESULT: FAIL — $FAIL_COUNT assertion(s) failed; the FAIL lines above are the finding"
  hdr "proof complete — cleaning up (EXIT trap releases the hold and stops any dev instance it started)"
  exit 1
fi
say "RESULT: PASS — every assertion above passed"
hdr "proof complete — cleaning up (EXIT trap releases the hold and stops any dev instance it started)"
