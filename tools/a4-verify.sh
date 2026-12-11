#!/usr/bin/env bash
# A4 verification gate -- every lane runs this before handing a split to the integrator
# (docs/contributing/split-files.md). Fails only on NEW failures: lint failures listed in
# tools/a4-known-lint-failures.txt and the known unit failure(s) below are tolerated.
#
#   bash tools/a4-verify.sh [--steps tools,split,lint,unit,export,boot[,browser]] [--port 7456] [--scratch DIR]
#
#   tools   unit tests of the A4 tooling (codemod, virtual source, link runtime, sweep, lints)
#   split   every split entry's generated link code is up to date + round-trips (check-all)
#   lint    `npm run lint` in packages/ctm and packages/agent, diffed against the known set
#   unit    ctm + agent unit tiers
#   export  git archive HEAD into <scratch>/export (commit first: it exports HEAD)
#   boot    throwaway isolated instance (tools/oss-instance.sh with OSS_DIR=<scratch>, ports
#           PORT..PORT+3): CTM /livez + Memda /healthz 200 within 120 s, dashboard HTML 200, stop
#   browser (frontend lanes; opt-in, implies boot) before the instance stops: headless Chrome loads
#           the dashboard and /m/ (then /m/ OFFLINE from the service worker) -- no page errors, no
#           link/load console errors, no failed same-origin scripts, key UI present
#           (tools/a4-browser-smoke.js; screenshots in <scratch>/shots)
#
# Never touches the product's default ports (5000-5003, 3456-3459) or the staging block (6456-6459).
set -uo pipefail

ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
STEPS="tools,split,lint,unit,export,boot"
PORT=7456
SCRATCH="${A4_SCRATCH:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --steps) STEPS="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --scratch) SCRATCH="$2"; shift 2 ;;
    -h|--help) sed -n 2,20p "$0"; exit 0 ;;
    *) echo "[a4-verify] unknown arg $1" >&2; exit 2 ;;
  esac
done
case "$PORT" in 500[0-3]|345[6-9]|645[6-9]) echo "[a4-verify] refusing port $PORT (primary / OSS staging)" >&2; exit 2 ;; esac
for p in $((PORT + 1)) $((PORT + 2)) $((PORT + 3)); do
  case "$p" in 500[0-3]|345[6-9]|645[6-9]) echo "[a4-verify] refusing port block $PORT (+3 hits $p)" >&2; exit 2 ;; esac
done
[ -n "$SCRATCH" ] || SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/a4v.XXXXXX")"
mkdir -p "$SCRATCH"
KNOWN="$ROOT/tools/a4-known-lint-failures.txt"
KNOWN_UNIT_CTM="tests/main-sync-io-budget.test.js"
FAILED=()
has() { case ",$STEPS," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }
step() { echo; echo "=== [a4-verify] $1 ($(date '+%H:%M:%S'))"; }
fail() { echo "[a4-verify] FAIL: $1"; FAILED+=("$1"); }
cd "$ROOT" || exit 2

if has tools; then
  step "tools: A4 tooling unit tests"
  node --test tests/a4-split-section.test.js tests/a4-members.test.js tests/a4-tooling.test.js tests/a4-frontend.test.js tests/a4-extract-style.test.js packages/ctm/tests/module-link.test.js \
    > "$SCRATCH/tools.log" 2>&1 || { tail -40 "$SCRATCH/tools.log"; fail "tooling tests"; }
  grep -E '^ℹ (pass|fail)' "$SCRATCH/tools.log"
fi

if has split; then
  step "split: generated link code up to date (rebuild --check, round-trip)"
  node tools/split-section.js check-all --root packages || fail "split-section check-all"
fi

# lint_failures <log> <pkg>: normalized "pkg|line" for every FAIL block of lint-parallel output
# (`:<line>:` -> `:N:` so a known failure that merely moved lines still matches)
lint_failures() {
  awk -v pkg="$2" '
    /^\[lint-parallel\] FAIL / { inblk = 1; line = $0; sub(/ \([0-9]+ms\)$/, "", line); sub(/^\[lint-parallel\] /, "", line); print pkg "|" line; next }
    /^\[lint-parallel\] / { inblk = 0; next }
    inblk && NF == 0 { inblk = 0; next }
    inblk { l = $0; gsub(/:[0-9]+:/, ":N:", l); print pkg "|" l }
  ' "$1"
}

if has lint; then
  for pkg in ctm agent; do
    step "lint: packages/$pkg"
    (cd "packages/$pkg" && env -u CTM_PROCESS_ROLE npm run lint) > "$SCRATCH/lint-$pkg.log" 2>&1
    lint_failures "$SCRATCH/lint-$pkg.log" "$pkg" | sort -u > "$SCRATCH/lint-$pkg.fail"
    grep -E "^$pkg\|" "$KNOWN" | sort -u > "$SCRATCH/lint-$pkg.known"
    new="$(comm -23 "$SCRATCH/lint-$pkg.fail" "$SCRATCH/lint-$pkg.known")"
    gone="$(comm -13 "$SCRATCH/lint-$pkg.fail" "$SCRATCH/lint-$pkg.known")"
    grep -E '^\[lint-parallel\] [0-9]+ scripts' "$SCRATCH/lint-$pkg.log"
    if [ -n "$new" ]; then echo "NEW lint failures:"; echo "$new"; fail "lint $pkg"; fi
    [ -n "$gone" ] && { echo "note: known failures no longer present (update $KNOWN in the integrator commit):"; echo "$gone"; }
  done
fi

if has unit; then
  step "unit: packages/ctm --tier unit"
  (cd packages/ctm && env -u CTM_PROCESS_ROLE CTM_ASSERT_NO_MAIN_WRITES=1 node bin/run-test-suite.js --tier unit) > "$SCRATCH/unit-ctm.log" 2>&1
  ctm_status=$?
  failed_files="$(sed -n '/^\[test-suite\] FAILED/,$p' "$SCRATCH/unit-ctm.log" | sed -n 's/^  - \(tests[^:]*\):.*/\1/p' | sort -u)"
  unexpected="$(printf '%s\n' "$failed_files" | grep -v -x -F "$KNOWN_UNIT_CTM" | grep -v '^$' || true)"
  grep -E '^\[test-suite\] (FAIL|PASS|ok|FLAKY)|FLAKY' "$SCRATCH/unit-ctm.log" | tail -5
  if [ -n "$unexpected" ]; then echo "unexpected ctm unit failures:"; echo "$unexpected"; fail "ctm unit"; fi
  if [ "$ctm_status" -ne 0 ] && [ -z "$failed_files" ]; then tail -30 "$SCRATCH/unit-ctm.log"; fail "ctm unit (runner exit $ctm_status, no file list)"; fi
  step "unit: packages/agent --tier unit"
  (cd packages/agent && env -u CTM_PROCESS_ROLE node tests/run-hermetic.js --tier unit) > "$SCRATCH/unit-agent.log" 2>&1 \
    || { grep -E 'FAIL|not ok' "$SCRATCH/unit-agent.log" | head -20; fail "agent unit"; }
  grep -E '^# (pass|fail) ' "$SCRATCH/unit-agent.log" | tail -2
fi

if has export; then
  step "export: git archive HEAD"
  [ -z "$(git status --porcelain --untracked-files=no)" ] || echo "note: uncommitted changes are NOT in the export (it exports HEAD)"
  rm -rf "$SCRATCH/export"
  mkdir -p "$SCRATCH/export"
  { git archive HEAD | tar -x -C "$SCRATCH/export"; } > "$SCRATCH/export.log" 2>&1 || { tail -30 "$SCRATCH/export.log"; fail "git archive export"; }
  echo "exported $(find "$SCRATCH/export" -type f | wc -l) files" >> "$SCRATCH/export.log"
  tail -3 "$SCRATCH/export.log"
fi

if has boot || has browser; then
  step "boot: isolated instance on $PORT/$((PORT + 1)) (OSS_DIR=$SCRATCH/oss$PORT)"
  export OSS_DIR="$SCRATCH/oss$PORT" OSS_CTM_PORT="$PORT"
  stop_instance() { bash tools/oss-instance.sh stop > "$SCRATCH/boot-stop.log" 2>&1 || true; }
  trap stop_instance EXIT
  t0=$(date +%s)
  bash tools/oss-instance.sh start > "$SCRATCH/boot-start.log" 2>&1 &
  starter=$!
  ctm=000; memda=000
  for _ in $(seq 1 120); do
    ctm="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$PORT/livez" || true)"
    memda="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$((PORT + 1))/healthz" || true)"
    [ "$ctm" = 200 ] && [ "$memda" = 200 ] && break
    sleep 1
  done
  elapsed=$(( $(date +%s) - t0 ))
  dash="$(curl -sL -o "$SCRATCH/dashboard.html" -w '%{http_code}' --max-time 20 "http://127.0.0.1:$PORT/" || true)"
  echo "CTM /livez=$ctm Memda /healthz=$memda dashboard=$dash ($(wc -c < "$SCRATCH/dashboard.html" 2>/dev/null || echo 0) bytes) after ${elapsed}s"
  if [ "$ctm" != 200 ] || [ "$memda" != 200 ] || [ "$dash" != 200 ]; then
    tail -40 "$OSS_DIR/logs/oss-instance.log" 2>/dev/null
    fail "boot smoke"
  fi
  grep -qi '<html' "$SCRATCH/dashboard.html" 2>/dev/null || fail "dashboard is not HTML"
  grep -iE 'module-link|a4-link|assertLinked' "$OSS_DIR/logs/oss-instance.log" 2>/dev/null | head -5
  if has browser; then
    step "browser: dashboard + /m/ (+ offline) in headless Chrome on $PORT"
    if [ "$ctm" = 200 ]; then
      node tools/a4-browser-smoke.js --base "http://127.0.0.1:$PORT" --shots "$SCRATCH/shots" > "$SCRATCH/browser.log" 2>&1 \
        || fail "browser smoke"
      cat "$SCRATCH/browser.log"
    else
      fail "browser smoke (instance not up)"
    fi
  fi
  wait "$starter" 2>/dev/null || true
  stop_instance
  trap - EXIT
  sleep 2
  left="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | tail -n +2)"
  [ -n "$left" ] && { echo "$left"; fail "instance still listening on $PORT after stop"; }
fi

echo
if [ ${#FAILED[@]} -eq 0 ]; then
  echo "[a4-verify] ALL PASSED (steps: $STEPS; logs in $SCRATCH)"
  exit 0
fi
echo "[a4-verify] FAILED: ${FAILED[*]} (logs in $SCRATCH)"
exit 1
