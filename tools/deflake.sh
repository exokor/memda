#!/bin/bash
# The ONLY sanctioned way to gather quarantine evidence.
# Runs one test file N times (default 10) via its project's real runner, writes a
# per-run pass/fail log + tally to <project>/tests/.deflake/<basename>-<YYYYMMDD>.log
# (LOCAL, gitignored scratch -- never committed), copies that final log, content-addressed by its
# sha256, into the machine's evidence store (${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda/
# deflake-evidence/logs/<sha256>.log), and prints the evidence string to paste into that entry's
# "evidence" field as `deflake sha256:<first 16 hex> <PASS>/<N> pass`. A green campaign also mints a
# whole-file pass receipt (tools/whole-file-pass-receipt.js) and echoes the release-commit trailer
# line (`Whole-File-Pass-Receipt: <json>`) to paste into the release commit message.
#
#   bash tools/deflake.sh <file> [n=10] [--load]
#   bash tools/deflake.sh --reap [--dry-run]
#
# --reap collects the deflake snapshots of this repository whose owner is gone
# and discards the records of settled campaigns, then exits with the reaper's own status.
# --dry-run reports exactly what --reap would do, with no Git or filesystem effect at all.
# Every campaign also reaps once, before it allocates its own snapshot.
#
# --load runs every repetition while one busy-loop process per core is running
# (tools/cpu-burn.js, started by tools/host-load.js after it takes the host-wide `host-load`
# broker token -- one --load campaign per host), because most flakes
# here are load-induced and an isolated pass proves little. The burners are always stopped
# on exit, Ctrl-C or SIGTERM, and the evidence header and string say load=on. Expect the
# run to be slower than usual.
#
# <file> may be given relative to the repo root, relative to the project itself, or as an
# absolute path -- its project directory is resolved from this tree's own layout table
# (tools/lib-repo-layout.js), so either tree's spelling of the project name works and the
# directory always names where the project really is here.
#
# The projects this wrapper accepts are
# EVERY project the gate runs tests for -- exactly the projects tools/lib-repo-layout.js#projectDirs
# resolves in this tree, never a list typed here. A workspace the layout table does not name
# (docs/site/, plugins/voice/, ...) has no gate phase and is still refused, which is the point of the check: it
# is narrowed, never deleted. ctm and memda run their own runner; every other project runs the same
# shape the repo root does (below). tools/deflake-source-snapshot.js#deflakeProjects derives the SAME
# set from the SAME table, so a file this wrapper resolves can always be prepared (a two-name list
# there once refused create-memda here where this wrapper had already accepted it).
#
# The repo root is also a project: a root-tier file (tests/x.test.js or
# tests-integration/x.test.js, relative to the repo root, ./ prefixed, or absolute)
# runs through the same wrapper the commit gate uses for them -- plain
# `node --test` from the repo root (tools/with-test-slots.js --phase deflake-root) --
# and its evidence log goes to tests/.deflake/<basename>-<YYYYMMDD>.log.

set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# The tool directory, read off this script's own location rather than written as a literal: the
# snapshot below is a git worktree of THIS repository, so the frozen helpers sit at the same
# repo-relative directory this script runs from -- `tools/` in tools, `tools/` in the OSS export,
# whose path map rewrites `$ROOT/tools/...` spellings but cannot see a `$SNAPSHOT_ROOT/...` one.
TOOL_DIR="$(basename "$(cd "$(dirname "$0")" && pwd)")"
export PATH="$HOME/.memda/notarized-node/bin:$PATH"

FILE=""
N=""
LOAD=off
REAP=off
DRY_RUN=off
for ARG in "$@"; do
  case "$ARG" in
    --load) LOAD=on ;;
    --reap) REAP=on ;;
    --dry-run) DRY_RUN=on ;;
    *) if [ -z "$FILE" ]; then FILE="$ARG"; elif [ -z "$N" ]; then N="$ARG"; else echo "[deflake] unexpected argument '$ARG'" >&2; exit 2; fi ;;
  esac
done
N="${N:-10}"

if [ "$DRY_RUN" = on ] && [ "$REAP" != on ]; then
  echo "[deflake] --dry-run is only meaningful with --reap" >&2
  exit 2
fi

# The reaper over this repository's registered snapshots, runnable on its own and
# read-only under --dry-run. Its verdict line goes to stderr; the exit status is its own.
if [ "$REAP" = on ]; then
  if [ "$DRY_RUN" = on ]; then
    node "$ROOT/tools/deflake-source-snapshot.js" reap "$ROOT" --dry-run
  else
    node "$ROOT/tools/deflake-source-snapshot.js" reap "$ROOT"
  fi
  exit $?
fi

if [ -z "$FILE" ]; then
  echo "usage: bash tools/deflake.sh <test-file> [n=10] [--load] | bash tools/deflake.sh --reap [--dry-run]" >&2
  exit 2
fi
if ! [[ "$N" =~ ^[1-9][0-9]*$ ]]; then
  echo "[deflake] n must be a positive integer (got '$N')" >&2
  exit 2
fi
# How many EXTRA repetitions a campaign may spend replacing a repetition that executed
# no test (INCONCLUSIVE -- a broker admission expiry, or a launcher that never started a test). The extra
# attempts exist so the campaign still reaches N JUDGED repetitions under host load; a not-run repetition
# is never a failure and never a pass, and the cap bounds the worst case at N + budget attempts. 0 is
# legal (no retry); a non-integer is a usage error, never a silent default.
RETRY_BUDGET="${CTM_DEFLAKE_RETRY_BUDGET:-2}"
if ! [[ "$RETRY_BUDGET" =~ ^[0-9]+$ ]]; then
  echo "[deflake] CTM_DEFLAKE_RETRY_BUDGET must be a non-negative integer (got '$RETRY_BUDGET')" >&2
  exit 2
fi

# The project DIRECTORY is never written as a literal here: it is read from THIS tree's own
# layout table (tools/lib-repo-layout.js), because the OSS export moves packages/ctm/ to
# packages/ctm/ and packages/agent/ to packages/agent/ under a brand rename, so a literal directory
# name is true in one tree and stale in the other. The same table carries every spelling of a
# project name, so a file argument spelled the other tree's way still resolves -- and
# PROJECT_ID/PROJECT_DIR always name the directory that is really HERE (the layout table is
# the one place that decides), which is what tools/deflake-source-snapshot.js is given.
PROJECT_LAYOUT="$ROOT/tools/lib-repo-layout.js"

case "$FILE" in
  tests/*|tests-integration/*|./tests/*|./tests-integration/*)
    PROJECT_DIR="$ROOT"
    REL="${FILE#./}"
    PROJECT_ID=.
    PROJECT_KIND=repo-root
    RUN_KIND=node-test
    ;;
  "$ROOT"/tests/*|"$ROOT"/tests-integration/*)
    PROJECT_DIR="$ROOT"
    REL="${FILE#"$ROOT"/}"
    PROJECT_ID=.
    PROJECT_KIND=repo-root
    RUN_KIND=node-test
    ;;
  *)
    # <project id> <TAB> <this tree's directory for it> <TAB> <file relative to that project>.
    # The ids are the layout table's own, so the export's brand rename moves them with it; a name
    # only counts at a path-segment boundary, so `packages/installer/tests/x.test.js` is not the
    # `memda` project and stays refused.
    PROJECT_FACTS=""
    if [ -f "$PROJECT_LAYOUT" ]; then
      PROJECT_FACTS="$(node -e '
const [layoutPath, root, file] = process.argv.slice(1);
const { NAME_TO_PROJECT, projectDirs } = require(layoutPath);
const dirs = projectDirs(root);
// The projects this wrapper runs are
// exactly the projects THE GATE RUNS TESTS FOR, and the layout table is the one place that decides
// which projects this tree has -- so this is derived from projectDirs(root), never typed. A
// workspace the table does not name (docs/site/, plugins/voice/, ...) has no gate phase and no
// runner here, and stays refused below. The repo root is handled by the case block above.
const allowed = new Set(Object.keys(dirs));
let match = null;
for (const [name, project] of NAME_TO_PROJECT) {
  if (name.startsWith("@") || !allowed.has(project)) continue;
  const needle = name + "/";
  let at = -1;
  for (let found = file.indexOf(needle); found >= 0; found = file.indexOf(needle, found + 1)) {
    if (found === 0 || file[found - 1] === "/") at = found;
  }
  if (at < 0) continue;
  const rel = file.slice(at + needle.length);
  if (!rel || (match && name.length <= match.name.length)) continue;
  match = { name, project, rel };
}
if (match) process.stdout.write(match.project + "\t" + dirs[match.project] + "\t" + match.rel + "\n");
' "$PROJECT_LAYOUT" "$ROOT" "$FILE" 2>/dev/null)"
    fi
    # A tree that carries no layout table is a copied fixture (tests/helpers/deflake-fixture.js
    # copies this script, not the repo's bin tree); its project directories ARE the historical
    # fixed names below, and no real checkout reaches this branch.
    case "$PROJECT_FACTS" in
      "") case "$FILE" in
            *packages/ctm/*) PROJECT_KIND=ctm; PROJECT_ID=packages/ctm; REL="${FILE##*packages/ctm/}" ;;
            *memda/*) PROJECT_KIND=memda; PROJECT_ID=memda; REL="${FILE##*memda/}" ;;
            *) echo "[deflake] cannot determine project for '$FILE' (expected a path in this tree's layout table -- tools/lib-repo-layout.js: packages/installer/, packages/shared/, ctm-relay/, packages/installer/, plugins/relay/, packages/ctm/, packages/agent/ -- or a repo-root tests/ or tests-integration/ path)" >&2
               exit 2 ;;
          esac ;;
      *) IFS=$'\t' read -r PROJECT_KIND PROJECT_ID REL <<< "$PROJECT_FACTS" ;;
    esac
    PROJECT_DIR="$ROOT/$PROJECT_ID"
    # A project with its own runner and its own result receipt is `named-node` (the strict
    # evidence contract, below); every other gate project runs the same shape the repo root
    # does -- the slot wrapper around a bare `node --test` of just this file -- so it is
    # `node-test`. ctm's rendering specs are the browser lane and keep their own branch.
    case "$PROJECT_KIND" in
      ctm) RUNNER="bin/run-test-suite.js"; RUN_KIND=named-node ;;
      memda) RUNNER="tests/run-hermetic.js"; RUN_KIND=named-node ;;
      *) RUNNER=""; RUN_KIND=node-test ;;
    esac
    ;;
esac

if [ ! -f "$PROJECT_DIR/$REL" ]; then
  echo "[deflake] not found: $PROJECT_DIR/$REL" >&2
  exit 2
fi

BASENAME="$(basename "$REL")"
STEM="${BASENAME%.test.js}"
LOGDIR="$PROJECT_DIR/tests/.deflake"
if ! mkdir -p "$LOGDIR"; then echo "[deflake] blocked: could not allocate evidence directory" >&2; exit 1; fi
STAMP="$(date +%Y%m%d)"
if ! SOURCE_RECORD="$(node "$ROOT/tools/deflake-source-snapshot.js" prepare "$ROOT" "$PROJECT_ID" "$REL" "$STEM" "$STAMP" "$$")"; then echo "[deflake] blocked: could not prepare immutable source/exclusive evidence" >&2; exit 1; fi
if ! SNAPSHOT_ROOT="$(node -e 'const r=require(process.argv[1]); if (typeof r.snapshotRoot !== "string" || !r.snapshotRoot) throw new Error("missing snapshot root"); process.stdout.write(r.snapshotRoot)' "$SOURCE_RECORD")"; then echo "[deflake] blocked: could not read prepared snapshot root; records retained at $SOURCE_RECORD" >&2; exit 1; fi
if ! LOGFILE="$(node -e 'const r=require(process.argv[1]); if (typeof r.logFile !== "string" || !r.logFile) throw new Error("missing exclusive evidence log"); process.stdout.write(r.logFile)' "$SOURCE_RECORD")"; then echo "[deflake] blocked: could not read prepared evidence log; records retained at $SOURCE_RECORD" >&2; exit 1; fi
FROZEN_HELPER="$SNAPSHOT_ROOT/$TOOL_DIR/deflake-source-snapshot.js"
echo "[deflake] source records: $SOURCE_RECORD"
RUN_ACTIVE=0
INTERRUPTED=0
# The campaign's load is one tools/host-load.js child that owns the
# host-wide `host-load` broker token and every burner under it. Stopping the load = stopping
# that one child (it SIGTERMs its burners, waits for them, releases the token) AND removing
# the private fifo directory it published its readiness line through.
HOST_LOAD_PID=""
LOAD_DIR=""
stop_burners() {
  if [ -n "$HOST_LOAD_PID" ]; then
    kill "$HOST_LOAD_PID" 2>/dev/null
    wait "$HOST_LOAD_PID" 2>/dev/null
    HOST_LOAD_PID=""
  fi
  if [ -n "$LOAD_DIR" ]; then
    rm -rf -- "$LOAD_DIR" 2>/dev/null
    LOAD_DIR=""
  fi
}
cleanup_campaign() {
  local status=$?
  trap - EXIT
  stop_burners
  if [ "$RUN_ACTIVE" -ne 0 ] || [ "$INTERRUPTED" -ne 0 ]; then
    echo "[deflake] blocked: active/interrupted campaign retained at $SOURCE_RECORD" >&2
    exit 1
  fi
  if ! node "$FROZEN_HELPER" cleanup "$SOURCE_RECORD"; then
    echo "[deflake] blocked: snapshot cleanup failed; source records retained at $SOURCE_RECORD" >&2
    exit 1
  fi
  if [ -n "${STRICT_QUARANTINE:-}" ] && ! rm -f -- "$STRICT_QUARANTINE"; then echo "[deflake] blocked: could not remove owned strict quarantine" >&2; exit 1; fi
  exit "$status"
}
trap cleanup_campaign EXIT
trap 'INTERRUPTED=1; stop_burners' INT TERM HUP
PROJECT_DIR="$SNAPSHOT_ROOT/$PROJECT_ID"

if ! STRICT_QUARANTINE="$(mktemp "${TMPDIR:-/tmp}/deflake-quarantine.XXXXXX")"; then echo "[deflake] blocked: could not allocate strict quarantine" >&2; exit 1; fi
if ! printf '{"entries":[]}\n' > "$STRICT_QUARANTINE"; then echo "[deflake] blocked: could not initialize strict quarantine" >&2; exit 1; fi

if [ "$LOAD" = on ]; then
  CORES="$(node -e 'console.log(require("node:os").availableParallelism())')"
  # Burners are started only by tools/host-load.js, and only after it
  # holds the host-wide `host-load` token. Its readiness line is published through a fifo, so the
  # wait is event-driven -- run 1 can never start before the load exists, and none starts at all
  # if the token is never granted (admission timeout -> exit 3 -> "blocked").
  # The token is no longer the only gate -- a campaign also waits for, and then yields to, a
  # landing post-merge verify, gate, nightly or pre-commit check that is running (tools/load-yield.js).
  echo "[deflake] --load: waiting for the host-wide host-load token (one --load campaign per host); the campaign also waits for, and yields to, a running landing verify, gate, nightly or pre-commit check"
  if ! LOAD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/deflake-load.XXXXXX")" || ! mkfifo "$LOAD_DIR/ready"; then
    echo "[deflake] blocked: could not allocate load fifo" >&2
    exit 1
  fi
  node "$ROOT/tools/host-load.js" "$CORES" > "$LOAD_DIR/ready" &
  HOST_LOAD_PID=$!
  if ! IFS= read -r LOAD_LINE < "$LOAD_DIR/ready" || [[ "$LOAD_LINE" != "[host-load] ready "* ]]; then
    wait "$HOST_LOAD_PID" 2>/dev/null
    LOAD_EXIT=$?
    echo "[deflake] blocked: host-load not admitted (exit $LOAD_EXIT)" >&2
    exit 1
  fi
  echo "[deflake] --load: starting $CORES busy-loop burners; ${N} run(s) will be slower than usual (typically 2-4x) and will slow other sessions on this host until they finish"
fi

PASS=0
FAIL=0
INCOMPLETE=0
# A repetition that executed no test at all. It is neither a pass nor a failure: it
# cannot be counted as flake evidence and it is not comparable to a genuine assertion failure.
# It is also RETRIED (up to CTM_DEFLAKE_RETRY_BUDGET extra repetitions), so this count is
# computed after the loop as the number of requested repetitions that never produced a judged result.
INCONCLUSIVE=0
# Requested repetitions that have produced a judged result (PASS / FAIL / INCOMPLETE). The
# campaign runs until this reaches N, or until ATTEMPT reaches N + RETRY_BUDGET.
JUDGED=0
ATTEMPT=0
PERSISTED_RAW=()
if [ "$PROJECT_ID" = . ]; then PROJECT_LABEL=root; else PROJECT_LABEL="$PROJECT_ID"; fi
# The slot wrapper's phase name for the node-test shape. The repo root keeps the name it has always
# had; every other node-test project names itself by its layout id (never its directory, which can
# contain a `/` -- `plugins/relay`).
case "$PROJECT_KIND" in
  repo-root) DEFLAKE_PHASE=deflake-root ;;
  *) DEFLAKE_PHASE="deflake-$PROJECT_KIND" ;;
esac
# Readiness adjudication: the completed-history archive is a STRICT
# NAMED-NODE property only. The repo-root tier writes no receipt and the project's
# rendering-spec branch is the browser lane, so both keep their existing semantics and
# capture nothing -- the exclusion is by the strict branch, never by project name alone.
CAPTURE_ARCHIVE=on
if [ "$RUN_KIND" != named-node ]; then CAPTURE_ARCHIVE=off; fi
if [ "$PROJECT_KIND" = ctm ] && [[ "$REL" == tests/rendering/*.spec.js ]]; then CAPTURE_ARCHIVE=off; fi
echo "[deflake] $REL x$N (project=$PROJECT_LABEL, strict-first-attempt, quarantine=disabled, load=$LOAD) -> $LOGFILE"
# The META and SOURCE header lines are evidence too, so they go through
# the SAME sanitizer the run bodies do (below, on $BODY_LOG) -- before this, only the bodies were
# neutralized and the header kept whatever the machine's own record spelled (a home path in a
# `node` binary path, the host name, a deny term in a ref). The header is built in its own temp file
# so the sanitizer's --in-place contract is the same one the body uses; a refusal keeps the RAW
# header for diagnosis, exactly like the raw run log.
if ! HEADER_LOG="$(mktemp "${TMPDIR:-/tmp}/deflake-header.XXXXXX")"; then echo "[deflake] blocked: could not allocate evidence header" >&2; exit 1; fi
if ! echo "META: strict-first-attempt; fresh=no-cache; quarantine=disabled; rerun=disabled; load=$LOAD" >> "$HEADER_LOG"; then echo "[deflake] blocked: could not write evidence header" >&2; exit 1; fi
if ! node -e 'const fs=require("node:fs"); const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); const {runId,originHEAD,sourceTree,snapshotTree,snapshotCommit,selectedFile,testBlob,testSha256}=r; const {binary,...node}=r.toolchain.node; const installations=r.toolchain.installations.map(({installedRoot,...hashes})=>hashes); const browserCLI=r.browserCLI ? {manifestSha256:r.browserCLI.manifestSha256,cliSha256:r.browserCLI.cliSha256} : undefined; console.log("SOURCE: " + JSON.stringify({runId,originHEAD,sourceTree,snapshotTree,snapshotCommit,selectedFile,testBlob,testSha256,node,installations,browserCLI,dependencyScope:r.toolchain.dependencyScope}));' "$SOURCE_RECORD" >> "$HEADER_LOG"; then echo "[deflake] blocked: could not persist source provenance" >&2; exit 1; fi
if ! node "$SNAPSHOT_ROOT/$TOOL_DIR/deflake-log-sanitize.js" --in-place "$ROOT" "${TMPDIR:-/tmp}" "$HEADER_LOG"; then
  echo "[deflake] blocked: could not sanitize the evidence header; raw header preserved at $HEADER_LOG" >&2
  exit 1
fi
# Read with the shell builtin, never `cat`: the run bodies below are the only `cat` this script runs, and the
# shell-evidence tests shim `cat` to fail exactly that body read.
if ! HEADER_TEXT="$(<"$HEADER_LOG")" || ! printf '%s\n' "$HEADER_TEXT" >> "$LOGFILE"; then echo "[deflake] blocked: could not persist the evidence header; raw header preserved at $HEADER_LOG" >&2; exit 1; fi
PERSISTED_RAW+=("$HEADER_LOG")
# ONE host-slot broker ticket for the WHOLE campaign. Exported once, before the run
# loop, so all N runs share one queue position (no fresh 120 s request per run) and the campaign
# DEADLINE -- not the per-request admission budget that once expired 15 campaigns in one day -- is what
# ends a wait. The pid is THIS shell: it outlives every run, so the broker retains the ticket between
# them. Default deadline 4 h; override with CTM_DEFLAKE_CAMPAIGN_DEADLINE_MS (ms from now) or set
# CTM_DEFLAKE_CAMPAIGN_DEADLINE_AT (absolute epoch ms) to pin it.
CTM_DEFLAKE_CAMPAIGN_ID="${CTM_DEFLAKE_CAMPAIGN_ID:-deflake-$(date -u +%Y%m%dT%H%M%SZ)-$$}"
CTM_DEFLAKE_CAMPAIGN_PID="$$"
CTM_DEFLAKE_CAMPAIGN_DEADLINE_AT="${CTM_DEFLAKE_CAMPAIGN_DEADLINE_AT:-$(node -e 'process.stdout.write(String(Date.now() + Number(process.env.CTM_DEFLAKE_CAMPAIGN_DEADLINE_MS || 14400000)))')}"
export CTM_DEFLAKE_CAMPAIGN_ID CTM_DEFLAKE_CAMPAIGN_PID CTM_DEFLAKE_CAMPAIGN_DEADLINE_AT
# Report a refused `check` as what it is.
#
# `check` has TWO unrelated refusal classes, and the helper's own diagnostic (streamed to stderr
# just above this call) names which one fired: its FIRST guard is the PRIOR RUNNER CLOSURE
# (an active/interrupted attempt, or a closure that is not `DEAD`), and only a later guard is the
# source/provenance comparison that can truthfully be called drift. Every call site here used to
# label ANY refusal "snapshot source drift", so a run whose process tree could not be proven closed
# read as a moved source -- a claim these lines are not entitled to make, and one that sends the
# reader after a source that never moved. This line therefore no longer names either class: the
# helper's own message above is the single source of truth for the reason, and the blocked record's
# lifecycle is printed beside it so a closure refusal is told apart from a moved source at a glance.
report_source_check_refusal() {
  local phase="$1" record="$2"
  node -e 'try { const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); process.stderr.write(`[deflake] source record lifecycle: state=${r.state} active=${r.active === true} interrupted=${r.interrupted === true} closure=${r.closure || "unset"}\n`); } catch { /* expected: an unreadable record is already named by the helper diagnostic above */ }' "$record"
  echo "[deflake] blocked: the snapshot source check refused $phase; its own reason is the helper diagnostic above; records at $record" >&2
}
# The campaign runs until N repetitions have been JUDGED (PASS / FAIL / INCOMPLETE), bounded at
# N + RETRY_BUDGET physical attempts. Without a not-run repetition this is exactly N iterations, so an
# ordinary campaign's evidence log is byte-for-byte what it always was.
while [ "$JUDGED" -lt "$N" ] && [ "$ATTEMPT" -lt "$((N + RETRY_BUDGET))" ]; do
  ATTEMPT=$((ATTEMPT + 1))
  if [ "$INTERRUPTED" -ne 0 ]; then echo "[deflake] blocked: interrupted campaign retained at $SOURCE_RECORD" >&2; exit 1; fi
  if ! node "$FROZEN_HELPER" check "$SOURCE_RECORD" snapshot; then report_source_check_refusal "before run $ATTEMPT" "$SOURCE_RECORD"; exit 1; fi
  # BSD mktemp (macOS) only substitutes TRAILING Xs: a `-XXXXXX.log` template created the literal
  # file, so a killed run left it behind and every later run died with "mkstemp: File exists".
  if ! RUN_LOG="$(mktemp "${TMPDIR:-/tmp}/deflake-run.XXXXXX")" || ! RUN_RESULT="$(mktemp "${TMPDIR:-/tmp}/deflake-result.XXXXXX")"; then echo "[deflake] blocked: could not allocate run evidence" >&2; exit 1; fi
  if ! rm -f -- "$RUN_RESULT"; then echo "[deflake] blocked: could not prepare run receipt; raw evidence retained at $RUN_LOG, $RUN_RESULT" >&2; exit 1; fi
  RUN_ACTIVE=1
  if [ "$PROJECT_KIND" = ctm ] && [[ "$REL" == tests/rendering/*.spec.js ]]; then
    if CTM_TEST_QUARANTINE_PATH="$STRICT_QUARANTINE" PLAYWRIGHT_JSON_OUTPUT_FILE="$RUN_RESULT" node "$FROZEN_HELPER" attempt "$SOURCE_RECORD" "$RUN_LOG" "$RUN_RESULT" "$STRICT_QUARANTINE" node "$SNAPSHOT_ROOT/$TOOL_DIR/with-test-slots.js" --phase deflake-browser --exclusive browser -- npx --no-install playwright test --config tests/rendering/playwright.config.js "$REL" --project=full --retries=0 --reporter=list,json; then
      RUN_STATUS=0
    else
      RUN_STATUS=$?
    fi
  elif [ "$RUN_KIND" = node-test ]; then
    # The repo root AND every other gate project with no runner of its own (create-memda,
    # ctm-relay, installer, relay-plugin, shared-storage): the gate's own shape for them --
    # the slot wrapper around a bare `node --test` of just this file, from the project
    # directory the snapshot froze. --test-reporter=tap is required for the strict pass proof
    # below (Node's default spec reporter prints no `1..N`/`# fail N` summary, so
    # hasCompleteTapSummary could never be satisfied). The wrapper is addressed by its
    # absolute path in the snapshot, so `cd $PROJECT_DIR` (line above) cannot miss it.
    if CTM_TEST_RERUN_FAILED_ONCE=0 MEMDA_TEST_FILE_ATTEMPTS=1 CTM_TEST_QUARANTINE_PATH="$STRICT_QUARANTINE" MEMDA_TEST_QUARANTINE_PATH="$STRICT_QUARANTINE" CTM_TEST_RESULT_PATH="$RUN_RESULT" MEMDA_TEST_RESULT_PATH="$RUN_RESULT" node "$FROZEN_HELPER" attempt "$SOURCE_RECORD" "$RUN_LOG" "$RUN_RESULT" "$STRICT_QUARANTINE" node "$SNAPSHOT_ROOT/$TOOL_DIR/with-test-slots.js" --phase "$DEFLAKE_PHASE" -- node --test --test-reporter=tap "$REL"; then
      RUN_STATUS=0
    else
      RUN_STATUS=$?
    fi
  else
    if CTM_TEST_RERUN_FAILED_ONCE=0 MEMDA_TEST_FILE_ATTEMPTS=1 CTM_TEST_QUARANTINE_PATH="$STRICT_QUARANTINE" MEMDA_TEST_QUARANTINE_PATH="$STRICT_QUARANTINE" CTM_TEST_RESULT_PATH="$RUN_RESULT" MEMDA_TEST_RESULT_PATH="$RUN_RESULT" node "$FROZEN_HELPER" attempt "$SOURCE_RECORD" "$RUN_LOG" "$RUN_RESULT" "$STRICT_QUARANTINE" node "$RUNNER" "$REL" --no-cache; then
      RUN_STATUS=0
    else
      RUN_STATUS=$?
    fi
  fi
  if [ "$INTERRUPTED" -ne 0 ] || [ "$RUN_STATUS" -ge 128 ]; then echo "[deflake] blocked: interrupted attempt; raw evidence at $RUN_LOG, $RUN_RESULT; source records at $SOURCE_RECORD" >&2; exit 1; fi
  RUN_ACTIVE=0
  if ! node "$FROZEN_HELPER" check "$SOURCE_RECORD" snapshot; then
    report_source_check_refusal "after run $ATTEMPT" "$SOURCE_RECORD"
    echo "[deflake] raw evidence at $RUN_LOG, $RUN_RESULT" >&2
    exit 1
  fi
  if [ "$PROJECT_KIND" = ctm ] && [[ "$REL" == tests/rendering/*.spec.js ]]; then
    # The browser proof over the Playwright JSON report. A strict PASS requires zero
    # `errors`, at least one spec, every test to carry EXACTLY one result (a second result is a
    # retried/flaky attempt and still fails), every result to be either `passed` or `skipped`,
    # and at least one result to have actually `passed`. Playwright grades an env-gated
    # `test.skip(...)` with exactly one result whose status is "skipped" -- never "passed" -- so
    # the previous `test.results[0].status === "passed"` predicate was unsatisfiable for any spec
    # file that skips (the CTM tests/rendering/scenarios files need private transcript data that is
    # not in the repo, so they skip on every CI/deflake host). The sibling node-test proof below has
    # the same shape (`# fail 0` and `# pass >= 1`, `# skipped N` allowed); the `passed >= 1`
    # clause keeps an all-skipped report from ever becoming a vacuous PASS. On success the verb
    # prints the pass/skip split, so the run's persisted evidence shows how many of the file's
    # tests a PASS actually covered.
    STRICT_PASS_CMD=(node -e 'const fs=require("node:fs"); try { const r=JSON.parse(fs.readFileSync(process.argv[1], "utf8")); const specs=[]; const walk=(suite)=>{ for(const spec of suite.specs||[]) specs.push(spec); for(const child of suite.suites||[]) walk(child); }; for(const suite of r.suites||[]) walk(suite); const statuses=specs.flatMap((spec) => spec.tests||[]).map((test) => ((test.results||[])[0]||{}).status); const passed=statuses.filter((status) => status === "passed").length; const skipped=statuses.filter((status) => status === "skipped").length; const ok=!(r.errors||[]).length && specs.length > 0 && specs.every((spec) => (spec.tests||[]).length > 0 && spec.tests.every((test) => (test.results||[]).length === 1)) && statuses.every((status) => status === "passed" || status === "skipped") && passed >= 1; if (ok) process.stdout.write(`${passed} passed, ${skipped} skipped`); process.exit(ok ? 0 : 1); } catch { process.exit(1); }' "$RUN_RESULT")
    # "Did any test execute?" for the browser lane -- Playwright's JSON report is the
    # only artifact that proves the runner started and reported cases. A launcher failure
    # before it starts writes no report at all, and an empty report proves nothing ran; both
    # are "no test executed", which RUN_STATUS alone cannot tell from a genuine failure. Exits
    # 0 when a test executed, non-zero otherwise.
    TEST_EXECUTED_CMD=(node -e 'const fs=require("node:fs"); try { const r=JSON.parse(fs.readFileSync(process.argv[1], "utf8")); let specs=0; const walk=(suite)=>{ for(const spec of suite.specs||[]) specs += 1; for(const child of suite.suites||[]) walk(child); }; for(const suite of r.suites||[]) walk(suite); process.exit(specs > 0 ? 0 : 1); } catch { process.exit(1); }' "$RUN_RESULT")
  elif [ "$RUN_KIND" = node-test ]; then
    # The node-test shape writes no receipt JSON: the run log must carry a complete TAP
    # summary with zero failures and at least one passing test. Exit 0 without that
    # proof is INCOMPLETE (below), never PASS.
    STRICT_PASS_CMD=(node -e 'const fs=require("node:fs"); try { const out=fs.readFileSync(process.argv[1], "utf8"); const { hasCompleteTapSummary }=require(process.argv[2]); const fail=/^# fail (\d+)\r?$/m.exec(out); const pass=/^# pass (\d+)\r?$/m.exec(out); process.exit(hasCompleteTapSummary(out) && fail && Number(fail[1]) === 0 && pass && Number(pass[1]) >= 1 ? 0 : 1); } catch { process.exit(1); }' "$RUN_LOG" "$SNAPSHOT_ROOT/$TOOL_DIR/test-process-launcher.js")
    # "Did any test execute?" for the node-test lane -- a complete TAP summary in the
    # run log is the runner's own proof that it started and reported cases. A wrapper that
    # never spawned its command (`[with-test-slots] failed to spawn: spawn npx ENOENT`) writes
    # only its own stderr, so the summary is absent; that is "no test executed", which
    # RUN_STATUS alone cannot tell from a genuine failure. Exits 0 when a test executed.
    TEST_EXECUTED_CMD=(node -e 'const fs=require("node:fs"); try { const { hasCompleteTapSummary }=require(process.argv[2]); process.exit(hasCompleteTapSummary(fs.readFileSync(process.argv[1], "utf8")) ? 0 : 1); } catch { process.exit(1); }' "$RUN_LOG" "$SNAPSHOT_ROOT/$TOOL_DIR/test-process-launcher.js")
  else
    # The named Node projects are verified by the FROZEN source owner's own production
    # verb, which composes the private record's facts, the actual selected-file
    # artifactDigest recipe, the native/raw APIs and the TAP boundary into one
    # decision. An exit-0 run whose evidence the verb rejects stays INCOMPLETE.
    STRICT_PASS_CMD=(node "$FROZEN_HELPER" verify-node-attempt "$SOURCE_RECORD" "$RUN_RESULT")
    # This lane's runner IS the evidence owner (packages/ctm/bin/run-test-suite.js,
    # packages/agent/tests/run-hermetic.js). tools/test-process-launcher.js already maps its OWN
    # infrastructure failures to the coded INCONCLUSIVE exit (`ADMISSION_EXIT_CODE`, = 3 --
    # tools/test-slot-broker/init/03.js), so a non-zero exit here is a real native outcome with
    # its own receipt and this probe is a no-op; the exit-3 arm below owns the infra case.
    TEST_EXECUTED_CMD=(true)
  fi
  # The strict verb's stdout is its pass/skip split (the frozen `verify-node-attempt` and
  # the node-test TAP proof print nothing), captured so a strict PASS can persist how many of the
  # file's tests it actually covered. A refused proof leaves the note empty.
  STRICT_PASS_NOTE=""
  if [ "$RUN_STATUS" -eq 0 ] && STRICT_PASS_NOTE="$("${STRICT_PASS_CMD[@]}")"; then
    RESULT="PASS"
    PASS=$((PASS + 1))
  elif [ "$RUN_STATUS" -eq 0 ]; then
    RESULT="INCOMPLETE"
    INCOMPLETE=$((INCOMPLETE + 1))
  elif [ "$RUN_STATUS" -eq 3 ] || ! "${TEST_EXECUTED_CMD[@]}"; then
    # Same class as the strict-pass fix above: a repetition in which NO test executed is
    # INCONCLUSIVE -- it is not a failure, it may not be consumed as quarantine evidence, and it
    # stays distinguishable from a genuine assertion failure. Two independent signals reach here:
    #   * exit 3 -- the repo's one coded "this judged nothing" outcome (ADMISSION_EXIT_CODE,
    #     tools/test-slot-broker/init/03.js:10; tools/test-gate.sh:443 reads it the same way);
    #   * the run's own lack of execution evidence (no complete TAP summary / no Playwright spec),
    #     which is what a launcher that never started a test leaves behind -- exactly
    #     `[with-test-slots] failed to spawn: spawn npx ENOENT`, previously graded FAIL ten times
    #     over for a campaign in which no test ran.
    # A run that did execute and failed keeps FAIL and its own count (below); the summary line
    # appends the inconclusive count only when this arm fires, so no genuine record moves.
    RESULT="INCONCLUSIVE"
  else
    RESULT="FAIL"
    FAIL=$((FAIL + 1))
  fi
  # A repetition that executed no test is NOT RUN, not a judged result -- it stays out of
  # PASS/FAIL/INCOMPLETE and the campaign retries it, so the evidence binding `attempt` took must be
  # handed back and the retry reuses the same ordinal (otherwise the captures stop being contiguous
  # 1..N and the campaign can never seal). A judged result (PASS/FAIL/INCOMPLETE) closes its slot.
  if [ "$RESULT" = INCONCLUSIVE ]; then
    if ! node "$FROZEN_HELPER" revert-attempt "$SOURCE_RECORD" "$RUN_RESULT"; then
      echo "[deflake] blocked: could not hand back the not-run attempt binding; raw evidence at $RUN_LOG, $RUN_RESULT; source records at $SOURCE_RECORD" >&2
      exit 1
    fi
  else
    JUDGED=$((JUDGED + 1))
  fi
  # Capture each strict PASS IMMEDIATELY, while the record still binds that exact last
  # attempt. A refusal exits HERE -- before the raw diagnostic tuple is pruned and before any
  # qualification is emitted -- and publishes no history root, so the campaign is unqualified
  # rather than silently archive-less.
  if [ "$CAPTURE_ARCHIVE" = on ] && [ "$RESULT" = PASS ]; then
    if ! node "$FROZEN_HELPER" capture-node-attempt "$SOURCE_RECORD" "$RUN_RESULT"; then
      echo "[deflake] blocked: history capture refused; raw evidence retained at $RUN_LOG, $RUN_RESULT; source records at $SOURCE_RECORD" >&2
      exit 1
    fi
  fi
  if ! BODY_LOG="$(mktemp "${TMPDIR:-/tmp}/deflake-body.XXXXXX")" || ! cp -- "$RUN_LOG" "$BODY_LOG"; then echo "[deflake] blocked: could not prepare sanitized evidence; raw log preserved at $RUN_LOG" >&2; exit 1; fi
  if ! node "$SNAPSHOT_ROOT/$TOOL_DIR/deflake-log-sanitize.js" --in-place "$ROOT" "${TMPDIR:-/tmp}" "$BODY_LOG"; then
    echo "[deflake] blocked: could not sanitize run $ATTEMPT evidence; raw log preserved at $RUN_LOG" >&2
    exit 1
  fi
  if {
    echo "=== run $ATTEMPT/$N: $RESULT ($(date -u +%Y-%m-%dT%H:%M:%SZ)) ===" &&
    { [ -z "$STRICT_PASS_NOTE" ] || echo "[deflake] run $ATTEMPT/$N strict pass: $STRICT_PASS_NOTE"; } &&
    cat "$BODY_LOG" &&
    echo ""
  } >> "$LOGFILE"; then :; else echo "[deflake] blocked: could not persist run $ATTEMPT evidence; raw log preserved at $RUN_LOG" >&2; exit 1; fi
  echo "  run $ATTEMPT/$N: $RESULT"
  PERSISTED_RAW+=("$RUN_LOG" "$RUN_RESULT" "$BODY_LOG")
done

# The number of requested repetitions that never produced a judged result -- a repetition the
# campaign retried and could not resolve (inside the budget) counts ONCE, and a repetition the budget
# never reached counts too. So the four counts still sum to N, exactly as before retries existed; the extra
# attempts are visible in the run lines above.
INCONCLUSIVE=$((N - JUDGED))
# The inconclusive count is appended ONLY when a repetition executed nothing, so a
# genuine PASS/FAIL/INCOMPLETE campaign's TALLY line is byte-for-byte unchanged. Its presence
# is itself the signal that this campaign ran no test for at least one repetition.
TALLY_LINE="TALLY: ${PASS}/${N} passed, ${FAIL}/${N} failed, ${INCOMPLETE}/${N} incomplete"
if [ "$INCONCLUSIVE" -ne 0 ]; then TALLY_LINE="${TALLY_LINE}, ${INCONCLUSIVE}/${N} inconclusive"; fi
if ! echo "$TALLY_LINE" >> "$LOGFILE"; then echo "[deflake] blocked: could not persist tally; evidence retained at $LOGFILE" >&2; exit 1; fi
echo ""
echo "[deflake] $TALLY_LINE"
echo "[deflake] evidence log: $LOGFILE"
echo ""
if [ "$INTERRUPTED" -ne 0 ]; then echo "[deflake] blocked: interrupted campaign retained at $SOURCE_RECORD" >&2; exit 1; fi
if ! node "$FROZEN_HELPER" check "$SOURCE_RECORD" snapshot || ! node "$FROZEN_HELPER" check "$SOURCE_RECORD" origin; then report_source_check_refusal "at the campaign's final check" "$SOURCE_RECORD"; exit 1; fi
# Seal only once every one of the N attempts is a strict PASS and the frozen
# owner's own final source checks have just passed. A failed, incomplete, interrupted or
# unsealed campaign therefore reaches cleanup exactly as it did before this change.
# The INCONCLUSIVE==0 clause is redundant while the four counts sum to N (PASS==N
# already forces it), but stated explicitly so a future count drift cannot let a campaign
# that executed nothing seal and mint a completed-campaign archive.
if [ "$CAPTURE_ARCHIVE" = on ] && [ "$PASS" -eq "$N" ] && [ "$FAIL" -eq 0 ] && [ "$INCOMPLETE" -eq 0 ] && [ "$INCONCLUSIVE" -eq 0 ]; then
  if ! node "$FROZEN_HELPER" seal-node-campaign "$SOURCE_RECORD" "$N"; then
    echo "[deflake] blocked: campaign seal failed; records at $SOURCE_RECORD" >&2
    exit 1
  fi
fi
# A GREEN whole-file campaign mints the release receipt the quarantine fence reads
# (`tools/whole-file-pass-receipt.js`, schema whole-file-pass-receipt/v1) -- proof the WHOLE FILE passed
# at `originHEAD`, not just the case a lane happened to run. The JSON goes to the LOCAL state store
# (never the repo tree) and the CLI prints the exact `Whole-File-Pass-Receipt:` trailer line, which is
# echoed below for pasting into the RELEASE COMMIT MESSAGE (the fence reads it there, not from the
# tree). It runs through the frozen module so the run's own tool revision writes its own schema. A
# write failure is a WARNING only: the campaign's result is already decided, and a receipt must never
# turn a green run red. The record holds no absolute path -- the store name is derived from the file.
if [ "$PASS" -eq "$N" ] && [ "$FAIL" -eq 0 ] && [ "$INCOMPLETE" -eq 0 ] && [ "$INCONCLUSIVE" -eq 0 ]; then
  ORIGIN_ROOT="$(node -e 'const r=require(process.argv[1]); if (typeof r.originRoot !== "string" || !r.originRoot) throw new Error("missing origin root"); process.stdout.write(r.originRoot)' "$SOURCE_RECORD" 2>/dev/null)" || ORIGIN_ROOT=""
  ORIGIN_HEAD="$(node -e 'const r=require(process.argv[1]); if (typeof r.originHEAD !== "string" || !r.originHEAD) throw new Error("missing origin head"); process.stdout.write(r.originHEAD)' "$SOURCE_RECORD" 2>/dev/null)" || ORIGIN_HEAD=""
  REL_TOOLS="$REL"
  if [ "$PROJECT_ID" != . ]; then REL_TOOLS="$PROJECT_ID/$REL"; fi
  RECEIPT_OUT=""
  if [ -z "$ORIGIN_ROOT" ] || [ -z "$ORIGIN_HEAD" ]; then
    echo "[deflake] warning: could not read the origin root/HEAD; no whole-file pass receipt written" >&2
  elif ! RECEIPT_OUT="$(node "$SNAPSHOT_ROOT/$TOOL_DIR/whole-file-pass-receipt.js" write --repo "$ORIGIN_ROOT" --file "$REL_TOOLS" --layout tools --sha "$ORIGIN_HEAD" --runs "$N" --passed "$PASS" --failed "$FAIL" --producer "$TOOL_DIR/deflake.sh")"; then
    echo "[deflake] warning: could not write the whole-file pass receipt; the campaign result is unchanged" >&2
    RECEIPT_OUT=""
  fi
  # The trailer is the CLI's LAST line; grep it out so a "not written: <reason>" note never becomes a
  # pasted trailer line. `tail` reads the whole producer stream, so the pipeline cannot SIGPIPE under
  # `set -o pipefail`.
  RECEIPT_TRAILER="$(printf '%s\n' "$RECEIPT_OUT" | grep '^Whole-File-Pass-Receipt: ' | tail -n1)"
  if [ -n "$RECEIPT_TRAILER" ]; then
    echo "[deflake] release receipt trailer (paste into the release commit message):"
    echo "  $RECEIPT_TRAILER"
  fi
fi
stop_burners
trap - EXIT
if ! node "$FROZEN_HELPER" cleanup "$SOURCE_RECORD"; then echo "[deflake] blocked: snapshot cleanup failed; records at $SOURCE_RECORD" >&2; exit 1; fi
if ! rm -f -- "$STRICT_QUARANTINE"; then echo "[deflake] blocked: could not remove owned strict quarantine" >&2; exit 1; fi
if [ "$INTERRUPTED" -ne 0 ]; then echo "[deflake] blocked: interrupted after settled cleanup; records at $SOURCE_RECORD" >&2; exit 1; fi
# The completed archive pointer is read back and printed ONLY past the existing
# cleanup, strict-quarantine-removal and post-cleanup interruption guards above -- so a
# late signal never turns into a claim that the original observations did not happen.
if ! HISTORY_COMPLETED="$(node -e 'const r=require(process.argv[1]); const h=r.historyCompleted; if (h) process.stdout.write(`${h.manifestPath} ${h.manifestDigest}`)' "$SOURCE_RECORD")"; then echo "[deflake] blocked: could not read completed campaign identity; records at $SOURCE_RECORD" >&2; exit 1; fi
if [ -n "$HISTORY_COMPLETED" ]; then echo "[deflake] completed campaign (historical-only): $HISTORY_COMPLETED"; fi
# Rule: no session data in source. The campaign log is LOCAL evidence -- it is
# gitignored and never committed. The content-addressed copy below is what makes the cited sha256
# verifiable later; a copy failure is a WARNING only (the campaign's result is already decided). The
# hash is computed from the FINAL log (header + every run body + TALLY), so the evidence string names
# exactly the bytes a reader can re-hash.
EVIDENCE_STORE="${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda/deflake-evidence/logs"
if ! EVIDENCE_SHA="$(node -e 'const fs=require("node:fs"),c=require("node:crypto");process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$LOGFILE")" || [ -z "$EVIDENCE_SHA" ]; then
  echo "[deflake] blocked: could not hash the final evidence log at $LOGFILE" >&2
  exit 1
fi
if mkdir -p "$EVIDENCE_STORE" && cp -- "$LOGFILE" "$EVIDENCE_STORE/$EVIDENCE_SHA.log"; then :; else
  echo "[deflake] warning: could not copy the evidence log into $EVIDENCE_STORE (campaign result unchanged)" >&2
fi
EVIDENCE_REF="deflake sha256:${EVIDENCE_SHA:0:16}"
# The sanitized campaign summary is already persisted in $LOGFILE, so raw-tuple pruning is deferred
# until the terminal checks, the settled cleanup and the final evidence identity have all
# succeeded. Every refusal above -- interruption, final snapshot/origin drift, snapshot cleanup,
# strict-quarantine removal, post-cleanup interruption, evidence identity -- exits before this
# line and leaves the exact recorded runLog/runResult/body tuple in place. Retained files are
# temporary diagnostics: never a snapshot, native or application close, and never a
# completed-campaign archive.
if [ "${#PERSISTED_RAW[@]}" -gt 0 ]; then rm -f -- "${PERSISTED_RAW[@]}"; fi
echo "[deflake] evidence string for quarantine.json's \"evidence\" field:"
# This line IS the sanctioned quarantine `evidence` string, so an INCONCLUSIVE
# campaign must not print a `0/N pass` rate a reader would take as "N runs, N failures". A
# repetition that executed nothing has no pass/fail rate to cite; it states its own reason.
# The local log path is printed on its own line above ("evidence log: ..."); the audit string
# below cites the content hash, never a repo-relative `.deflake/` path.
if [ "$INCONCLUSIVE" -ne 0 ]; then
  echo "  ${EVIDENCE_REF} INCONCLUSIVE (${INCONCLUSIVE}/${N} run(s) executed no test; not quarantine evidence)"
elif [ "$LOAD" = on ]; then echo "  ${EVIDENCE_REF} ${PASS}/${N} pass load=on"; else echo "  ${EVIDENCE_REF} ${PASS}/${N} pass"; fi

# The campaign is settled -- its snapshot is gone, its tally and source provenance
# are durably in $LOGFILE -- so its temporary record root is discarded here. The snapshot (and
# the frozen helper inside it) no longer exists, so this must be the origin's own copy. A
# failure to discard is a warning: the campaign's own result is already decided by then.
node "$ROOT/tools/deflake-source-snapshot.js" discard "$SOURCE_RECORD" || echo "[deflake] warning: could not discard settled records at $SOURCE_RECORD" >&2

# An INCONCLUSIVE campaign is not a green either -- it exits non-zero so a caller can
# never read it as a pass, exactly like the FAIL/INCOMPLETE cases above.
if [ "$FAIL" -ne 0 ] || [ "$INCOMPLETE" -ne 0 ] || [ "$INCONCLUSIVE" -ne 0 ]; then
  exit 1
fi
