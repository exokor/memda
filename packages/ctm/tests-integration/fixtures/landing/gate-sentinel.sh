#!/bin/sh
# Integration-test gate (local-landing-queue-multi-session-integration
# NEVER the real test suite: the queue's integration tests must not depend on this
# repository's own gate, so `landing.gates[0].run` points here and this script does nothing but
# record what it was asked to do.
#
# Env set by lib/landing/gate.js:  LAND_TRAIN LAND_BASE LAND_TIP LAND_JOB LAND_TOKEN
# Env set by the test:             LAND_SENTINEL_DIR
#
# Everything under $LAND_SENTINEL_DIR is file-based on purpose: the tests coordinate by files, not
# by sleeping, so they stay clock-free and cannot deadlock on a slow host.
#
#   gate-count        incremented once per gate invocation (the test's round counter)
#   release-count     the test's permission counter; with `hold` present the gate blocks until
#                     release-count >= gate-count
#   hold              enables blocking mode
#   exit-code         the status this gate exits with (default 0)
#   dirty             when present, the gate writes `gate-dirt.txt`, `stray.txt` and `.merge_file_AbC123`
#  ({"x":1}) into its (train) worktree — evidence world
#   grandchild        when present, the gate backgrounds a long-lived `sleep` and records its pid
#                     in `grandchild-pid` — the witness that a timeout kills the whole process
#                     group, not just `/bin/sh`
#   gates.log         one line per invocation: job= train= base= tip= cwd= gate=
#   runner-pids.txt   the pid of the `land` process this gate ran under (walked up the tree, never
#                     past `<sentinelDir>/stop-pid`, the test process that owns the world)
#   gate-pids.txt     this shell's own pid, so a test can clean up after killing a runner
#   gate.output       this script's own stdout+stderr
set -u

dir=${LAND_SENTINEL_DIR:?gate-sentinel: LAND_SENTINEL_DIR is required}
mkdir -p "$dir"
# Never write into a pipe whose reader (a SIGKILLed runner) is gone.
exec >>"$dir/gate.output" 2>&1

# The runner pid: walk up to the `land.js` process that spawned this gate. The gate is spawned by
# `spawnSync('/bin/sh', ['-c', ...])`, so the parent chain is land.js -> sh -> here (or land.js ->
# here when the shell execs the command directly).
#
# The walk NEVER crosses the process that owns the world: `stop-pid` (written by the fixture, see
# tests/helpers/landing-world.js mkWorld) is the test's own pid, and an ancestor above it is outside
# the world. A test that drives runTrain in-process has no `land.js` of its own, so without this it
# records the REAL landing runner whenever the suite runs under one -- and the fixture's cleanup then
# waits for the process waiting on this very gate.
stop=$(cat "$dir/stop-pid" 2>/dev/null)
pid=$PPID
steps=0
while [ -n "$pid" ] && [ "$pid" != "0" ] && [ "$pid" != "1" ] && [ "$steps" -lt 10 ]; do
  if [ -n "$stop" ] && [ "$pid" = "$stop" ]; then break; fi
  cmd=$(ps -o command= -p "$pid" 2>/dev/null)
  case "$cmd" in
    *land.js*) printf '%s\n' "$pid" >> "$dir/runner-pids.txt"; break ;;
  esac
  pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
  steps=$((steps + 1))
done
printf '%s\n' "$$" >> "$dir/gate-pids.txt"
# The runner pid and this shell's pid are recorded BEFORE gate-count is bumped: tests wait on
# gate-count and then read runner-pids.txt / gate-pids.txt, so the count must never be visible
# before the pids it implies (the ps walk can be slow on a loaded host).
n=$(cat "$dir/gate-count" 2>/dev/null || echo 0)
case "$n" in
  '' | *[!0-9]*) n=0 ;;
esac
n=$((n + 1))
printf '%s\n' "$n" > "$dir/gate-count"
printf 'job=%s train=%s base=%s tip=%s cwd=%s gate=%s\n' \
  "$LAND_JOB" "$LAND_TRAIN" "$LAND_BASE" "$LAND_TIP" "$PWD" "$n" >> "$dir/gates.log"


if [ -e "$dir/grandchild" ]; then
  sleep 300 &
  printf '%s\n' "$!" > "$dir/grandchild-pid"
fi

if [ -e "$dir/hold" ]; then
  waited=0
  while :; do
    rel=$(cat "$dir/release-count" 2>/dev/null || echo 0)
    case "$rel" in
      '' | *[!0-9]*) rel=0 ;;
    esac
    [ "$rel" -ge "$n" ] && break
    waited=$((waited + 1))
    # 120 s hard bound at 0.05 s: a wedged test fails loudly instead of hanging the runner.
    [ "$waited" -gt 2400 ] && break
    sleep 0.05
  done
fi

if [ -e "$dir/dirty" ]; then
  printf 'dirtied by gate %s\n' "$n" > gate-dirt.txt
  # Two more strays, in the
  # shapes a signalled git merge leaves behind — a plain file with no content read, and git's own
  # mkstemp %O/%A/%B temporary for an external merge driver, whose 7-byte content is the `head` the
  # gate records. Everything else about this sentinel is unchanged.
  printf 'stray\n' > stray.txt
  printf '%s' '{"x":1}' > .merge_file_AbC123
fi

if [ -e "$dir/exit-code" ]; then
  code=$(cat "$dir/exit-code" 2>/dev/null || echo 0)
  case "$code" in
    '' | *[!0-9]*) code=0 ;;
  esac
  exit "$code"
fi
exit 0
