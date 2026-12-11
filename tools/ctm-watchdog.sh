#!/usr/bin/env bash
# ctm-watchdog — one tick of the primary CTM / Memda liveness guard (Linux, systemd --user).
#
# Run by ctm-watchdog.timer every 60 s (tools/install-ctm-watchdog.sh installs both units).
# It exists because `Restart=on-failure` never brings back a unit that something STOPPED:
# systemd.service(5) — a unit stopped with `systemctl stop` is not restarted. A unit test ran the
# migrator's real quiesce (`systemctl --user stop ctm.service`) and the primary stayed down.
#
# One tick:
#   1. hold  — skip when $CTM_WATCHDOG_HOLD exists (operator maintenance) or a create-memda /
#              create-memda migrate or cutover is running (its quiesce stops the unit on purpose).
#   2. down  — unit `inactive`/`failed` on DOWN_TICKS consecutive ticks → reset-failed + start.
#   3. hung  — unit `active` for > HUNG_GRACE_S but /livez fails on HUNG_TICKS consecutive ticks
#              → restart (session hosts live in their own scopes and survive a CTM restart).
#   4. memda — CTM answers but reports Memda not running on MEMDA_TICKS consecutive ticks
#              → POST /api/start/memda (CTM's own monitor already restarts a CRASHED Memda; this
#              covers a Memda that stays stopped).
# Every action is rate-limited to MAX_ACTIONS per hour; past that it logs `giving up` and waits.
# Transitional states (activating/deactivating/reloading) reset the counters: a fleet-apply or
# operator restart in flight is never raced.
#
# Logs go to stdout (the journal: `journalctl --user -u ctm-watchdog`). State is a small key=value
# file, so the counters survive between ticks.
set -uo pipefail

UNIT="${CTM_WATCHDOG_UNIT:-ctm.service}"
PORT="${CTM_PORT:-3456}"
BASE="http://127.0.0.1:${PORT}"
STATE_DIR="${CTM_WATCHDOG_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/ctm-watchdog}"
HOLD="${CTM_WATCHDOG_HOLD:-$HOME/.memda/ctm-watchdog.hold}"
DOWN_TICKS="${CTM_WATCHDOG_DOWN_TICKS:-2}"
HUNG_TICKS="${CTM_WATCHDOG_HUNG_TICKS:-5}"
HUNG_GRACE_S="${CTM_WATCHDOG_HUNG_GRACE_S:-600}"
MEMDA_TICKS="${CTM_WATCHDOG_MEMDA_TICKS:-3}"
MAX_ACTIONS="${CTM_WATCHDOG_MAX_ACTIONS_PER_HOUR:-3}"
SYSTEMCTL="${CTM_WATCHDOG_SYSTEMCTL:-systemctl}"
CURL="${CTM_WATCHDOG_CURL:-curl}"
PGREP="${CTM_WATCHDOG_PGREP:-pgrep}"
NOW="${CTM_WATCHDOG_NOW:-$(date +%s)}"

mkdir -p "$STATE_DIR"
STATE="$STATE_DIR/state"
ACTIONS="$STATE_DIR/actions"

log() { echo "[ctm-watchdog] $*"; }

down=0; hung=0; memda=0
# shellcheck disable=SC1090
[[ -f "$STATE" ]] && . "$STATE"
save() { printf 'down=%s\nhung=%s\nmemda=%s\n' "$down" "$hung" "$memda" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"; }

# Rate limit: keep action timestamps from the last hour; refuse past MAX_ACTIONS.
recent_actions() {
  [[ -f "$ACTIONS" ]] || { echo 0; return; }
  awk -v now="$NOW" 'now - $1 < 3600' "$ACTIONS" > "$ACTIONS.tmp" && mv "$ACTIONS.tmp" "$ACTIONS"
  wc -l < "$ACTIONS" | tr -d ' '
}
act() { # act <what> <cmd...>
  local what="$1"; shift
  local n; n="$(recent_actions)"
  if (( n >= MAX_ACTIONS )); then
    log "giving up: $what wanted but $n actions in the last hour (max $MAX_ACTIONS) — needs a human"
    return 1
  fi
  echo "$NOW $what" >> "$ACTIONS"
  log "action: $what"
  "$@"
}

# 1. hold
if [[ -e "$HOLD" ]]; then
  log "held by $HOLD — no action"; down=0; hung=0; memda=0; save; exit 0
fi
if "$PGREP" -f 'create-(memda|memda).*(migrate|cutover)' >/dev/null 2>&1; then
  log "held: a migrate/cutover is running — no action"; down=0; hung=0; memda=0; save; exit 0
fi

state="$("$SYSTEMCTL" --user show "$UNIT" -p ActiveState --value 2>/dev/null | tr -d '[:space:]')"
case "$state" in
  inactive|failed)
    down=$((down + 1)); hung=0; memda=0
    if (( down >= DOWN_TICKS )); then
      log "$UNIT is $state for $down ticks"
      "$SYSTEMCTL" --user reset-failed "$UNIT" >/dev/null 2>&1 || true
      act "start $UNIT (was $state)" "$SYSTEMCTL" --user start --no-block "$UNIT" && down=0
    else
      log "$UNIT is $state (tick $down/$DOWN_TICKS)"
    fi
    save; exit 0 ;;
  active) down=0 ;;
  *)
    # activating / deactivating / reloading / unknown: someone is mid-transition; never race it.
    log "$UNIT is '${state:-unknown}' — waiting"; down=0; hung=0; memda=0; save; exit 0 ;;
esac

# 2. active: is it answering?
if "$CURL" -fsS -m 10 -o /dev/null "$BASE/livez" 2>/dev/null; then
  hung=0
else
  enter_us="$("$SYSTEMCTL" --user show "$UNIT" -p ActiveEnterTimestampMonotonic --value 2>/dev/null | tr -d '[:space:]')"
  # ActiveEnterTimestampMonotonic is µs since boot; /proc/uptime is seconds since boot.
  boot_s="${CTM_WATCHDOG_UPTIME_S:-$(awk '{print int($1)}' /proc/uptime 2>/dev/null || echo 0)}"
  if [[ "${enter_us:-0}" =~ ^[0-9]+$ ]] && (( enter_us > 0 )); then
    up_s=$(( boot_s - enter_us / 1000000 ))
  else
    up_s=$(( HUNG_GRACE_S + 1 ))
  fi
  if (( up_s <= HUNG_GRACE_S )); then
    log "$UNIT active ${up_s}s, /livez not answering yet (startup grace ${HUNG_GRACE_S}s)"; hung=0; memda=0; save; exit 0
  fi
  hung=$((hung + 1)); memda=0
  if (( hung >= HUNG_TICKS )); then
    act "restart $UNIT (/livez failed $hung ticks)" "$SYSTEMCTL" --user restart --no-block "$UNIT" && hung=0
  else
    log "/livez failed (tick $hung/$HUNG_TICKS)"
  fi
  save; exit 0
fi

# 3. CTM answers: is Memda running?
status="$("$CURL" -fsS -m 10 "$BASE/api/services/status" 2>/dev/null || true)"
memda_down='"memda":{"running":false'
if [[ "$status" == *"$memda_down"* ]]; then
  memda=$((memda + 1))
  if (( memda >= MEMDA_TICKS )); then
    act "start Memda (not running $memda ticks)" "$CURL" -fsS -m 30 -o /dev/null -X POST \
      -H "X-CTM-Restart-Requester: ctm-watchdog pid=$$ tty=no-tty" "$BASE/api/start/memda" && memda=0
  else
    log "Memda not running (tick $memda/$MEMDA_TICKS)"
  fi
else
  memda=0
fi
save
exit 0
