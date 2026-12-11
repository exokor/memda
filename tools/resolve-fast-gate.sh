#!/bin/bash
# resolve-fast-gate.sh — the FAST gate a `kind:"resolve"` landing job runs instead of `landing.gates`.
#
# WHAT IT GATES. A resolution is a merge commit whose two sides are the sides that conflicted. The
# paths the resolution actually decided are
#
#     RESOLVED = (git diff --name-only P1 <tree>) ∩ (git diff --name-only P2 <tree>)
#
# i.e. the files the merge changed relative to BOTH sides (a file only one side touched was taken
# wholesale and is not a decision anyone made). With RESOLVED empty the merge decided nothing by
# hand, so only lint runs; otherwise lint runs and then exactly the tests
# `node tools/test-impact-graph.js --select <RESOLVED files>` selects, through each project's canonical
# runner (packages/ctm/bin/run-test-suite.js, packages/agent/tests/run-hermetic.js) — never bare
# `node --test`.
#
# TWO CALLERS, TWO WAYS TO NAME THE PARENTS.
#   1. The queue runner (`landing.publish.resolveFastGate.run`, cwd = the train worktree, LAND_TRAIN
#      exported by lib/landing/gate.js). HEAD there IS the train's merge commit, so its two parents
#      are read from `git rev-list --parents -n 1 HEAD`.
#   2. The pre-commit hook's resolver lane. The STAGED SNAPSHOT is not a commit the author
#      made, and the session is mid-merge, so the hook passes the two sides explicitly:
#      `--parents <P1> <P2>` (the resolver worktree's HEAD and MERGE_HEAD) and `--root <snapshot>`.
#      The tree is then the snapshot's own (fully resolved) content and the diffs measure against it.
#
# FALLBACK. When neither the parents nor a 2-parent HEAD are available, the safe answer is the normal
# commit gate: `exec bash tools/test-gate.sh --commit`.
#
# `--lane-check` is the ONE extracted predicate the pre-commit hook asks for. It exits 0 only
# when, in the cwd, ALL THREE hold: the branch matches `sync/origin-*`, `<git-common-dir>/landing/
# resolver.json` exists and its `current.branch` equals that branch, and this worktree has a
# MERGE_HEAD. It never writes anything. No environment variable selects the lane.
#
# TIER POLICY. The impact graph's `--select` candidate pool is built from EVERY
# tier directory (`tools/test-impact-graph.js#testDiscoveryRoots`), so an unfiltered lane run picked up
# `tests-slow/**` files reachable from `tests/helpers/server-fixture.js`. Slow-tier
# files hold the host-wide exclusive `platform-service` broker resource for minutes
# (`tools/test-runner-adapter.js:168-178`), which ran the lane past the 120 s admission budget and
# produced `TEST_RESOURCE_ADMISSION_TIMEOUT` — a broker failure, not a code failure. The commit gate
# never runs that tier: `bin/run-test-suite.js#discoverAllTierFiles` skips `tests-slow/` unless
# `--slow` is passed, and `tools/test-plan.js#inventory` (L192) filters it out of the planner's
# candidate pool. Reached `tests-e2e/**` files are KEPT: the normal commit gate runs them when the
# planner selects them, so dropping them would make this lane weaker than ordinary commit coverage.
# The tiers are named through the ONE tier classifier the gate's own runner already uses —
# `tools/lib-test-env.js#tierForFile` (`tools/test-runner-adapter.js:172`) — rather than a second,
# hand-written directory list. `--filter-tiers` exposes that filter read-only for tests.
#
# The last line is the same one tools/test-gate.sh prints: `[test-gate] VERDICT: PASS` or
# `[test-gate] VERDICT: FAIL (<reasons>)`; exit 0 / 1 accordingly (2 = usage).

set -uo pipefail

usage() {
  echo "[resolve-fast-gate] usage: tools/resolve-fast-gate.sh [--root <dir>] [--parents <P1> <P2>] [--lane-check] [--filter-tiers <path>...]" >&2
}

# The tiers the commit gate never runs (see the TIER POLICY note above). Names come from
# tools/lib-test-env.js#tierForFile, never from a directory list re-spelled here.
GATE_EXCLUDED_TIERS="slow"

# filter_gate_tiers -- stdin: one repo-relative test path per line. stdout: first line
# `EXCLUDED <n>`, then the kept paths. Classifies with the SHARED tier classifier, so this lane and
# the commit gate agree on what a tier is by construction. Read-only.
filter_gate_tiers() {
  node -e '
    const { tierForFile } = require(process.argv[1]);
    const excluded = new Set(process.argv[2].split(" ").filter(Boolean));
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => {
      const kept = [];
      let dropped = 0;
      for (const line of input.split("\n")) {
        const file = line.trim();
        if (!file) continue;
        if (excluded.has(tierForFile(file))) { dropped += 1; continue; }
        kept.push(file);
      }
      process.stdout.write(`EXCLUDED ${dropped}\n`);
      for (const file of kept) process.stdout.write(`${file}\n`);
    });
  ' "$SCRIPT_DIR/lib-test-env.js" "$GATE_EXCLUDED_TIERS"
}

SET_ROOT=""
PARENTS=()
LANE_CHECK=0
FILTER_TIERS=0
while [ $# -gt 0 ]; do
  case "$1" in
    --root)
      SET_ROOT="${2:-}"
      [ -n "$SET_ROOT" ] || { usage; exit 2; }
      shift 2
      ;;
    --parents)
      [ $# -ge 3 ] || { usage; exit 2; }
      PARENTS=("${2}" "${3}")
      shift 3
      ;;
    --lane-check)
      LANE_CHECK=1
      shift
      ;;
    --filter-tiers)
      # Read-only test seam: the remaining argv are paths to classify. Nothing else runs.
      FILTER_TIERS=1
      shift
      break
      ;;
    *)
      echo "[resolve-fast-gate] unknown argument: $1" >&2
      usage
      exit 2
      ;;
  esac
done

# --- the resolver lane predicate, the ONLY thing --lane-check does ------------------------------
if [ "$LANE_CHECK" -eq 1 ]; then
  BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" || exit 1
  case "$BRANCH" in sync/origin-*) : ;; *) exit 1 ;; esac
  COMMON="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || exit 1
  [ -n "$COMMON" ] || exit 1
  [ -f "$COMMON/landing/resolver.json" ] || exit 1
  CURRENT_BRANCH="$(node -e '
    const fs = require("fs");
    try {
      const record = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const branch = record && record.current ? record.current.branch : null;
      process.stdout.write(typeof branch === "string" ? branch : "");
    } catch (error) {
      process.stdout.write("");
    }
  ' "$COMMON/landing/resolver.json" 2>/dev/null)" || exit 1
  [ -n "$CURRENT_BRANCH" ] || exit 1
  [ "$CURRENT_BRANCH" = "$BRANCH" ] || exit 1
  MERGE_HEAD_PATH="$(git rev-parse --git-path MERGE_HEAD 2>/dev/null)" || exit 1
  [ -n "$MERGE_HEAD_PATH" ] || exit 1
  case "$MERGE_HEAD_PATH" in /*) : ;; *) MERGE_HEAD_PATH="$PWD/$MERGE_HEAD_PATH" ;; esac
  [ -e "$MERGE_HEAD_PATH" ] || exit 1
  exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# --- read-only tier filter seam (--filter-tiers) ------------------------------------------------
# Prints `EXCLUDED <n>` then the kept paths, exactly like the lane's own filter step below, and
# exits 0. Nothing else runs: no git, no lint, no tests.
if [ "$FILTER_TIERS" -eq 1 ]; then
  FILTERED="$(printf '%s\n' "$@" | filter_gate_tiers)" || exit 1
  EXCLUDED_N="$(printf '%s\n' "$FILTERED" | sed -n '1s/^EXCLUDED //p')"
  echo "[resolve-fast-gate] excluded ${EXCLUDED_N:-0} slow-tier test(s) (commit gate never runs them)"
  printf '%s\n' "$FILTERED" | sed '1d'
  exit 0
fi

# The tree to measure. lib/landing/gate.js runs a gate with cwd = the train worktree and
# LAND_TRAIN pointing at it, so the env value is authoritative when it is set; otherwise the caller's
# cwd (the hook's convention, made explicit here with --root).
ROOT="${SET_ROOT:-${LAND_TRAIN:-$PWD}}"
case "$ROOT" in /*) : ;; *) ROOT="$PWD/$ROOT" ;; esac
if [ ! -d "$ROOT" ]; then
  echo "[resolve-fast-gate] --root is not a directory: $ROOT" >&2
  exit 1
fi
cd "$ROOT" || exit 1

REASONS=()

# --- RESOLVED -----------------------------------------------------------------------------------
DIFF1=""
DIFF2=""
if [ "${#PARENTS[@]}" -eq 2 ]; then
  for PARENT in "${PARENTS[0]}" "${PARENTS[1]}"; do
    git rev-parse --verify --quiet "$PARENT^{commit}" >/dev/null || {
      echo "[resolve-fast-gate] --parents $PARENT is not a commit" >&2
      exit 1
    }
  done
  DIFF1="$(git diff --name-only "${PARENTS[0]}")" || exit 1
  DIFF2="$(git diff --name-only "${PARENTS[1]}")" || exit 1
else
  HEAD_PARENTS="$(git rev-list --parents -n 1 HEAD 2>/dev/null)" || HEAD_PARENTS=""
  # shellcheck disable=SC2086
  set -- $HEAD_PARENTS
  if [ "$#" -ne 3 ]; then
    echo "[resolve-fast-gate] HEAD is not a 2-parent merge; running the normal commit gate"
    exec bash "$SCRIPT_DIR/test-gate.sh" --commit
  fi
  DIFF1="$(git diff --name-only "$2" HEAD)" || exit 1
  DIFF2="$(git diff --name-only "$3" HEAD)" || exit 1
fi
RESOLVED="$(comm -12 <(printf '%s\n' "$DIFF1" | sort -u) <(printf '%s\n' "$DIFF2" | sort -u) | sed '/^$/d')"

# --- (a) lint, exactly the chain tools/test-gate.sh's G0 runs -------------------------------------
# test-gate.sh runs, per project, `$GATE_NPM run lint`, i.e. this repo's
# `node ./lint-parallel.js --config lint/lint-chain.json` (package.json). The same command is
# run here directly, so no npm-path resolution is duplicated and no lint logic is copied.
run_lint() {
  local project
  for project in packages/ctm packages/agent; do
    [ -d "$ROOT/$project" ] || continue
    [ -f "$ROOT/$project/lint/lint-chain.json" ] || continue
    echo "[resolve-fast-gate] lint: $project"
    if ! (cd "$ROOT/$project" && node "$SCRIPT_DIR/lint-parallel.js" --config lint/lint-chain.json); then
      return 1
    fi
  done
  return 0
}

if ! run_lint; then
  REASONS+=("lint")
fi

# --- (b) the tests the impact graph selects for RESOLVED ----------------------------------------
if [ "${#REASONS[@]}" -eq 0 ]; then
  if [ -z "$RESOLVED" ]; then
    echo "[resolve-fast-gate] resolved no paths relative to both sides: lint only"
  else
    echo "[resolve-fast-gate] resolved paths:"
    # shellcheck disable=SC2086
    printf '  %s\n' $RESOLVED
    # shellcheck disable=SC2086
    GRAPH_SELECTED="$(node "$SCRIPT_DIR/test-impact-graph.js" --select $RESOLVED 2>/dev/null | sed -n 's/^  - \([^ ]*\).*/\1/p')"
    # Apply the commit gate's tier policy (see the header note): the opt-in slow tier is never
    # part of the commit gate, so this lane must not run it either; reached e2e tests stay.
    # shellcheck disable=SC2086
    TIER_FILTERED="$(printf '%s\n' $GRAPH_SELECTED | filter_gate_tiers)" || {
      echo "[resolve-fast-gate] tier filter failed" >&2
      REASONS+=("tier-filter")
      TIER_FILTERED="EXCLUDED 0"
    }
    EXCLUDED_N="$(printf '%s\n' "$TIER_FILTERED" | sed -n '1s/^EXCLUDED //p')"
    echo "[resolve-fast-gate] excluded ${EXCLUDED_N:-0} slow-tier test(s) (commit gate never runs them)"
    SELECTED="$(printf '%s\n' "$TIER_FILTERED" | sed '1d')"
    CTM_TESTS=()
    MEMDA_TESTS=()
    for FILE in $SELECTED; do
      case "$FILE" in
        packages/ctm/tests*) CTM_TESTS+=("${FILE#packages/ctm/}") ;;
        packages/agent/tests*) MEMDA_TESTS+=("${FILE#packages/agent/}") ;;
        *) : ;;
      esac
    done
    echo "[resolve-fast-gate] selected ${#CTM_TESTS[@]} ctm test(s), ${#MEMDA_TESTS[@]} memda test(s)"
    if [ "${#CTM_TESTS[@]}" -gt 0 ]; then
      if ! (cd "$ROOT/packages/ctm" && node bin/run-test-suite.js "${CTM_TESTS[@]}"); then
        REASONS+=("ctm-tests")
      fi
    fi
    if [ "${#MEMDA_TESTS[@]}" -gt 0 ]; then
      if ! (cd "$ROOT/packages/agent" && node tests/run-hermetic.js "${MEMDA_TESTS[@]}"); then
        REASONS+=("memda-tests")
      fi
    fi
  fi
fi

# --- the terminal line, byte-identical to tools/test-gate.sh's own --------------------------------
if [ "${#REASONS[@]}" -eq 0 ]; then
  echo "[test-gate] VERDICT: PASS"
  exit 0
fi
JOINED="$(IFS=', '; echo "${REASONS[*]}")"
echo "[test-gate] VERDICT: FAIL ($JOINED)"
exit 1
