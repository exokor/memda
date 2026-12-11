#!/bin/bash
# Quality-gate
# trial runner. For each --brief x --routes pair, this script:
#   1. creates a THROWAWAY `git worktree add` of the current HEAD under --out (never
#      inside the repo -- the repo's own worktree is never touched by a trial);
#   1b. symlinks (never copies) every dependency root that exists in the SOURCE worktree
#       (node_modules, packages/ctm/node_modules, memda/node_modules,
#       create-memda/node_modules, shared/node_modules) into the same relative path in the
#       throwaway worktree -- `git worktree add` checks out tracked files only, so without
#       this every `Test:` command (and the worker's own test run) would fail on missing
#       deps. Recorded per entry as `nodeModulesLinked`. If the SOURCE worktree itself has
#       no root node_modules (e.g. this repo's own nested `git worktree` checkouts), Node's
#       resolver would normally keep walking up past it to an ANCESTOR node_modules -- the
#       throwaway's ancestors (under the scratchpad) never have one, so this also symlinks
#       whatever ancestor node_modules the resolver would have found at the source into
#       <throwaway>/node_modules (findAncestorNodeModules in the lib).
#   1c. copies the brief into <throwaway>/.worker-trial/brief.md and delegates THAT path --
#       delegate-worker.js's brief_path validation requires the brief live inside the
#       worker's cwd, which the original --brief path (under the scratchpad, outside the
#       throwaway) never satisfies. `.worker-trial/` is excluded from every
#       `git diff --stat` snapshot below since it is runner scaffolding, not the worker's
#       change.
#   2. runs the brief's `Test:` command(s) once on the pristine worktree (baseline);
#   3. POSTs /api/sessions/delegate on the /ctm-dev instance at $DEV_CTM_PORT and polls
#      /worker-status until a terminal status (report_ready/failed/exited) or --timeout;
#   4. snapshots wall time, stages the worker's changes (including new untracked files,
#      excluding `.worker-trial/` scaffolding) and computes `git diff --cached --stat`,
#      writes the full patch to <out>/logs/<slug>-<alias>-<stamp>.diff.patch for the lead's
#      review, and re-runs the same test command(s) (never trusting the
#      worker's own report of pass/fail);
#   5. removes the throwaway worktree (`git worktree remove --force`) -- results are
#      never removed.
# The lead review verdict and fix-round count are hand-entered later (review: null,
# fixRounds: null in the results JSON) -- this script never resumes a worker itself.
#
# Every brief x route COMBO is isolated behind `if ! _run_one_combo; then`
# (see below) so a delegate refusal, a poll timeout, a failing test command, or any other
# unexpected error in one combo can never silently abort the rest of the run under
# `set -e` -- each combo either appends a real result entry or a best-effort error entry,
# always prints exactly one outcome line (worker-trial-lib.js's formatEntryLine), and the
# results JSON + markdown table are ALWAYS written at the end via a single script-wide
# EXIT trap, not just on a clean fall-through.
#
# Usage:
#   DEV_CTM_PORT=<port> \
#     bash bin/worker-trial.sh --brief <path> [--brief <path> ...] \
#       --routes alias:model[,alias:model...] --worktree <repo-dir> --out <scratch-dir> \
#       [--rounds <n>] [--timeout <seconds>] [--ctm-db <path-to-ctm-sqlite-db>] \
#       [--parallel <n>] [--agent claude|codex] [--worker-profile legacy|implementation]
#
# --parallel N (default 1, the runner's serial behaviour):
# the local route serves several concurrent streams at higher aggregate
# throughput than one brief at a time uses, so combos are grouped by route
# (worker-trial-lib.js's groupByRoute) --
# routes still run one after another, but within a route up to N briefs run
# concurrently as background jobs. bash on this host is 3.2 (no `wait -n`, no
# associative arrays) -- concurrency is a plain indexed-array sliding window: wait on
# the OLDEST tracked pid once the window is full, then drop it and keep going.
#
# Do not (brief's own "Do not" list): no commits by this script; never against
# primary (3456/3457/3459 -- refused by worker-trial-lib.js parse-args); /ctm-dev only;
# no sub-agents.
set -euo pipefail

# BASH_SOURCE[0], not $0 -- $0 names the CALLING process (e.g. plain "bash", or a test
# harness) when this file is `source`d rather than executed directly, which would
# resolve SCRIPT_DIR/LIB to the wrong directory entirely.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB="$SCRIPT_DIR/worker-trial-lib.js"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

command -v node >/dev/null 2>&1 || { echo "worker-trial: node not on PATH" >&2; exit 1; }

# Plain property lookup by name (never eval) -- parse-args's own output is the only
# input, but this stays a safe lookup on principle.
_field() { node -e 'const d=JSON.parse(process.argv[1]); const v=d[process.argv[2]]; process.stdout.write(typeof v==="string"?v:JSON.stringify(v));' "$ARGS_JSON" "$1"; }

# Run each newline-delimited command in "$2" (a JSON array) against cwd "$1", in the
# order given, and print one "<rc>\t<cmd>" line per command to stdout. `eval` is
# deliberate: a brief's Test: line is a whole shell command ("node --test x.test.js"),
# not an argv array.
_run_test_commands() {
  local dir="$1" cmds_json="$2" log_prefix="$3"
  local cmd rc i=0
  while IFS= read -r cmd; do
    [ -z "$cmd" ] && continue
    i=$((i + 1))
    local log="${log_prefix}.${i}.log"
    # eval is intentional here: a brief's `Test:` line is itself a whole shell command
    # ("node --test add.test.js", "npm test -- foo") the reviewer authored and placed
    # under the scratchpad -- running it IS the point (brief: "the test command(s) named
    # in the brief run by the runner itself, not trusting the report"). Not attacker input.
    if (cd "$dir" && eval "$cmd") >"$log" 2>&1; then rc=0; else rc=$?; fi
    printf '%s\t%s\n' "$rc" "$cmd"
  done < <(node -e 'JSON.parse(process.argv[1]).forEach(c=>process.stdout.write(c+"\n"))' "$cmds_json")
}

_slug() { printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '-' | sed 's/-\{2,\}/-/g'; }

# Portable ms-epoch: BSD/macOS `date` has no %N (bash-only "date +%s%3N" silently
# emits a literal "N" there), so use node's Date.now() -- available everywhere this
# script already requires node.
_now_ms() { node -e 'process.stdout.write(String(Date.now()))'; }

# With `--parallel N` > 1, several `_run_one_combo` calls append to the SAME
# $ENTRIES_FILE from concurrent background jobs -- a bare read-modify-write here would
# lose entries (classic race: two jobs both read the same array, both append, whichever
# writes last wins and the other's entry vanishes). `mkdir` is atomic (POSIX guarantees
# only one caller ever succeeds when several race the same path), so it doubles as a
# portable lock with no extra dependency -- spin on it, with a generous but bounded
# timeout so a crashed holder can never wedge the whole run.
_entries_lock_acquire() {
  local lock_dir="$ENTRIES_FILE.lock" waited=0
  while ! mkdir "$lock_dir" 2>/dev/null; do
    waited=$((waited + 1))
    if [ "$waited" -gt 200 ]; then
      echo "worker-trial: WARNING entries lock $lock_dir held >10s -- proceeding without it (best effort)" >&2
      return 1
    fi
    sleep 0.05
  done
  return 0
}

_entries_lock_release() {
  rmdir "$ENTRIES_FILE.lock" 2>/dev/null || true
}

_append_entry() {
  local entry_json="$1"
  _entries_lock_acquire || true
  node -e '
    const fs = require("fs");
    const [file, entryJson] = [process.argv[1], process.argv[2]];
    const arr = JSON.parse(fs.readFileSync(file, "utf8"));
    arr.push(JSON.parse(entryJson));
    fs.writeFileSync(file, JSON.stringify(arr));
  ' "$ENTRIES_FILE" "$entry_json"
  _entries_lock_release
}

_print_entry_line() {
  local entry_json="$1"
  printf '%s' "$entry_json" | node "$LIB" format-entry-line
}

# Best-effort worktree cleanup -- safe to call even if $WT_DIR is empty, already
# removed, or never created.
_cleanup_worktree() {
  [ "${KEEP_WORKTREE:-0}" = "1" ] && return 0
  [ -n "${WT_DIR:-}" ] || return 0
  git -C "$WORKTREE_SOURCE" worktree remove --force "$WT_DIR" >/dev/null 2>&1 || true
}

# ALWAYS write the results JSON + markdown table, even if the script dies
# partway through an entry for a reason none of the per-combo guards below caught. Guarded
# by _RESULTS_WRITTEN so the normal end-of-script call and this trap-triggered call (which
# fires on every exit, including a clean one) never write twice.
_write_final_results() {
  [ "$_RESULTS_WRITTEN" = "1" ] && return 0
  _RESULTS_WRITTEN=1
  [ -f "$ENTRIES_FILE" ] || echo '[]' >"$ENTRIES_FILE"
  local meta_file="$OUT_DIR/.meta-$$.json"
  if ! node -e '
    const [runCount, rounds, port] = process.argv.slice(1);
    console.log(JSON.stringify({
      date: new Date().toISOString().slice(0,10),
      generatedAt: new Date().toISOString(),
      runCount: Number(runCount),
      roundsCap: Number(rounds),
      devCtmPort: Number(port),
      paidApiUsage: "none (Sonnet runs use the normal Claude Code auth; local runs use a local route)",
      note: "review and fixRounds per entry are hand-entered by the lead after reading the diff.",
    }));
  ' "$RUN_COUNT" "$ROUNDS" "$PORT" >"$meta_file" 2>/dev/null; then
    echo '{}' >"$meta_file"
  fi
  local result_json
  if result_json="$(node "$LIB" write-results --out "$OUT_DIR" --entries "$ENTRIES_FILE" --meta "$meta_file" 2>&1)"; then
    rm -f "$ENTRIES_FILE" "$meta_file"
    echo "=== done: $RUN_COUNT run(s) ==="
    echo "$result_json"
  else
    echo "worker-trial: FAILED to write final results (entries preserved at $ENTRIES_FILE): $result_json" >&2
  fi
}

# Single script-wide safety net: whatever the LAST-known throwaway worktree was gets
# force-removed (no-op if already cleaned up), and results always get written, no matter
# how the script exits.
_on_exit() {
  local ec=$?
  _cleanup_worktree
  _write_final_results
  exit "$ec"
}

# One full brief x route combo: throwaway worktree, node_modules links, brief copy,
# baseline tests, delegate, poll, diff, after-tests, append entry, print outcome line,
# cleanup. Called as `if ! _run_one_combo ...; then` by the outer loop so `set -e` never
# aborts the whole run because of a single failing step in here -- every reachable path
# either appends its own entry (delegate_failed, success) or falls through to the
# catch-all error entry at the bottom, and every path prints its one-line outcome before
# returning.
_run_one_combo() {
  local BRIEF_PATH="$1" BRIEF_SLUG="$2" TEST_CMDS_JSON="$3" ALIAS="$4" MODEL="$5"
  local STAMP LOG_PREFIX DELEGATE_JSON DELEGATE_RESPONSE_VALID HTTP_STATUS SESSION_ID AGENT_SESSION_ID REPORT_PATH
  local EXPECTED_GENERATION PRESERVED_WORKTREE_PATH RECEIPT_JSON TRIAL_PATHS_JSON AFTER_TESTS_STATUS
  KEEP_WORKTREE=0
  local POLL_ARGS POLL_JSON T0 T1 WALL_MS STATUS TURNS DIFF_STAT_TEXT DIFF_STAT_JSON
  local AFTER_TSV AFTER_JSON BASELINE_FILE AFTER_FILE NEW_FAILURES_JSON ENTRY_JSON
  local NODE_MODULES_LINKED_JSON ANCESTOR_JSON ANCESTOR_PATH HAS_ROOT_LINK BRIEF_IN_WT
  local DIFF_PATCH_PATH

  STAMP="$(date +%Y%m%d-%H%M%S)"
  TRIAL_PATHS_JSON="$(node "$LIB" trial-scratch-paths --out-dir "$OUT_DIR" --brief-slug "$BRIEF_SLUG" --route "$ALIAS" --stamp "$STAMP")"
  WT_DIR="$(printf '%s' "$TRIAL_PATHS_JSON" | node -e 'process.stdin.on("data",d=>process.stdout.write(JSON.parse(d).worktreePath))')"
  LOG_PREFIX="$(printf '%s' "$TRIAL_PATHS_JSON" | node -e 'process.stdin.on("data",d=>process.stdout.write(JSON.parse(d).logPrefix))')"

  echo "=== [$RUN_COUNT] brief=$BRIEF_PATH route=$ALIAS model=$MODEL worktree=$WT_DIR ==="

  if ! git -C "$WORKTREE_SOURCE" worktree add --detach --quiet "$WT_DIR" HEAD; then
    echo "worker-trial: git worktree add failed for $WT_DIR" >&2
    WT_DIR=""
    ENTRY_JSON="$(node -e '
      console.log(JSON.stringify({brief: process.argv[1], route: process.argv[2], model: process.argv[3],
        status: "error", error: "git worktree add failed", turns: "unmeasured", wallMs: 0, diffStat: null,
        diffPatchPath: null,
        testsBaseline: [], testsAfter: [], testsNewFailures: [], review: null, fixRounds: null,
        ctm_session_id: null, agent_session_id: null, report_path: null, nodeModulesLinked: []}));
    ' "$BRIEF_PATH" "$ALIAS" "$MODEL")"
    _append_entry "$ENTRY_JSON"
    _print_entry_line "$ENTRY_JSON"
    return 1
  fi

  # `git worktree add` checks out tracked files only -- no node_modules anywhere in the
  # throwaway worktree, so a brief's `Test:` command (and the worker's own test run)
  # would fail on missing deps. Symlink (never copy -- a copy would duplicate gigabytes
  # and go stale immediately) each dependency root that actually exists in the SOURCE
  # worktree into the same relative path in the throwaway one.
  NODE_MODULES_LINKED_JSON="$(node "$LIB" plan-node-modules --source "$WORKTREE_SOURCE")"
  while IFS= read -r REL; do
    [ -z "$REL" ] && continue
    mkdir -p "$(dirname "$WT_DIR/$REL")"
    ln -s "$WORKTREE_SOURCE/$REL" "$WT_DIR/$REL"
  done < <(node -e 'JSON.parse(process.argv[1]).forEach(r=>process.stdout.write(r+"\n"))' "$NODE_MODULES_LINKED_JSON")

  # The source worktree may itself have no root node_modules (Node's
  # resolver then walks past it to an ancestor) -- if the plan above didn't already cover
  # the root 'node_modules' rel path, look for that ancestor and link it in too so
  # `require()` resolves the same way inside the throwaway as it does at the source.
  HAS_ROOT_LINK="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).includes("node_modules")?"1":"0")' "$NODE_MODULES_LINKED_JSON")"
  if [ "$HAS_ROOT_LINK" != "1" ]; then
    ANCESTOR_JSON="$(node "$LIB" find-ancestor-node-modules --source "$WORKTREE_SOURCE")"
    ANCESTOR_PATH="$(printf '%s' "$ANCESTOR_JSON" | node -e 'process.stdin.on("data",d=>process.stdout.write(JSON.parse(d).path||""))')"
    if [ -n "$ANCESTOR_PATH" ]; then
      ln -s "$ANCESTOR_PATH" "$WT_DIR/node_modules"
      NODE_MODULES_LINKED_JSON="$(node -e '
        const a = JSON.parse(process.argv[1]);
        a.push("node_modules (ancestor: " + process.argv[2] + ")");
        process.stdout.write(JSON.stringify(a));
      ' "$NODE_MODULES_LINKED_JSON" "$ANCESTOR_PATH")"
    fi
  fi

  # delegate-worker.js's brief_path validation requires the brief live
  # inside the worker's cwd -- copy it into the throwaway worktree and delegate THAT
  # path. `.worker-trial/` is runner scaffolding, excluded from every git diff --stat
  # snapshot below.
  mkdir -p "$WT_DIR/.worker-trial"
  cp "$BRIEF_PATH" "$WT_DIR/.worker-trial/brief.md"
  BRIEF_IN_WT="$WT_DIR/.worker-trial/brief.md"

  BASELINE_TSV="$(_run_test_commands "$WT_DIR" "$TEST_CMDS_JSON" "${LOG_PREFIX}.baseline")"
  BASELINE_JSON="$(printf '%s\n' "$BASELINE_TSV" | node "$LIB" parse-test-tsv)"

  T0=$(_now_ms)
  # From this point, even a transport interruption is uncertain: CTM may have
  # accepted the worker before the client lost its response. Protect the checkout
  # before making the request; only a structured definitive refusal clears it.
  KEEP_WORKTREE=1
  PRESERVED_WORKTREE_PATH="$WT_DIR"
  echo "worker-trial: delegate outcome pending; protecting throwaway worktree at $PRESERVED_WORKTREE_PATH" >&2
  # The delegate CLI subprocess itself can fail before it ever writes a JSON
  # line (e.g. the dev instance is down -> fetch throws ECONNREFUSED) -- guard against an
  # empty/invalid DELEGATE_JSON here rather than letting every downstream JSON.parse of it
  # crash silently (each of those failures was individually -e-suppressed inside this
  # function, so the combo would otherwise fall all the way through to `_cleanup_worktree;
  # return 0` having appended NO entry and printed NO outcome line at all -- observed live
  # in the smoke test against a dead port).
  DELEGATE_RESPONSE_VALID=1
  if ! DELEGATE_JSON="$(node "$LIB" delegate --port "$PORT" --brief-path "$BRIEF_IN_WT" --cwd "$WT_DIR" --route "$ALIAS" --model "$MODEL" --title "${BRIEF_SLUG}-${ALIAS}" --agent "$AGENT" --worker-profile "$WORKER_PROFILE" 2>"${LOG_PREFIX}.delegate-cli-stderr.log")"; then
    DELEGATE_RESPONSE_VALID=0
    echo "worker-trial: delegate CLI subprocess failed before producing a response -- see ${LOG_PREFIX}.delegate-cli-stderr.log" >&2
  fi
  if [ -z "$DELEGATE_JSON" ] || ! printf '%s' "$DELEGATE_JSON" | node -e 'JSON.parse(require("fs").readFileSync(0,"utf8"))' >/dev/null 2>&1; then
    DELEGATE_RESPONSE_VALID=0
    DELEGATE_JSON='{"responseValid":false,"httpStatus":0,"error":"delegate_cli_error","detail":"the delegate CLI subprocess produced no valid JSON response (e.g. connection refused) -- see the .delegate-cli-stderr.log for this entry"}'
  fi
  HTTP_STATUS="$(printf '%s' "$DELEGATE_JSON" | node -e 'process.stdin.on("data",d=>process.stdout.write(String(JSON.parse(d).httpStatus??"")))')"
  if [ "$HTTP_STATUS" != "201" ]; then
    echo "worker-trial: delegate failed (http $HTTP_STATUS): $DELEGATE_JSON" >&2
    if [ "$(printf '%s' "$DELEGATE_JSON" | node "$LIB" should-retain-after-delegate --response-valid "$DELEGATE_RESPONSE_VALID")" = "true" ]; then
      PRESERVED_WORKTREE_PATH="$WT_DIR"
      KEEP_WORKTREE=1
      AFTER_TESTS_STATUS='not_run_delegate_uncertain'
      echo "worker-trial: delegate result does not prove a refusal; keeping worktree at $PRESERVED_WORKTREE_PATH" >&2
    else
      PRESERVED_WORKTREE_PATH=""
      KEEP_WORKTREE=0
      AFTER_TESTS_STATUS='not_run_delegate_refused'
    fi
    ENTRY_JSON="$(node -e '
      const d = JSON.parse(process.argv[1]), preserved = process.argv[9] || null;
      console.log(JSON.stringify({brief: process.argv[2], route: process.argv[3], model: process.argv[4],
        status: process.argv[10] === "not_run_delegate_uncertain" ? "delegate_uncertain" : "delegate_failed", httpStatus: d.httpStatus, error: d.error||d.detail||"", turns: "unmeasured",
        wallMs: 0, diffStat: null, diffPatchPath: null,
        testsBaseline: JSON.parse(process.argv[5]), testsAfter: [], testsNewFailures: [],
        review: null, fixRounds: null, ctm_session_id: null, agent_session_id: null, report_path: null,
        harness: d.harness||d.worker_harness||d.agent||process.argv[7], workerProfile: d.worker_profile||process.argv[8],
        generation: d.generation??d.worker_generation??null, expectedGeneration: d.generation??d.worker_generation??null,
        reportSource: null, reportProvisional: null, exitCode: null, exitSignal: null,
        preservedWorktreePath: preserved, afterTestsStatus: process.argv[10], nodeModulesLinked: JSON.parse(process.argv[6])}));
    ' "$DELEGATE_JSON" "$BRIEF_PATH" "$ALIAS" "$MODEL" "$BASELINE_JSON" "$NODE_MODULES_LINKED_JSON" "$AGENT" "$WORKER_PROFILE" "$PRESERVED_WORKTREE_PATH" "$AFTER_TESTS_STATUS")"
    _append_entry "$ENTRY_JSON"
    _print_entry_line "$ENTRY_JSON"
    if [ "$KEEP_WORKTREE" = "1" ]; then WT_DIR=""; KEEP_WORKTREE=0; else _cleanup_worktree; WT_DIR=""; fi
    return 0
  fi

  SESSION_ID="$(printf '%s' "$DELEGATE_JSON" | node -e 'process.stdin.on("data",d=>process.stdout.write(JSON.parse(d).ctm_session_id||""))')"
  AGENT_SESSION_ID="$(printf '%s' "$DELEGATE_JSON" | node -e 'process.stdin.on("data",d=>process.stdout.write(JSON.parse(d).agent_session_id||""))')"
  REPORT_PATH="$(printf '%s' "$DELEGATE_JSON" | node -e 'process.stdin.on("data",d=>process.stdout.write(JSON.parse(d).report_path||""))')"

  EXPECTED_GENERATION="$(printf '%s' "$DELEGATE_JSON" | node -e 'process.stdin.on("data",d=>{const r=JSON.parse(d); const g=r.generation??r.worker_generation??r.process_generation; if(g!=null)process.stdout.write(String(g));})')"
  POLL_ARGS=(--port "$PORT" --session-id "$SESSION_ID" --timeout-ms "$TIMEOUT_MS" --agent-session-id "$AGENT_SESSION_ID")
  [ -n "$EXPECTED_GENERATION" ] && POLL_ARGS+=(--expected-generation "$EXPECTED_GENERATION")
  [ -n "$CTM_DB" ] && POLL_ARGS+=(--ctm-db "$CTM_DB")
  if ! POLL_JSON="$(node "$LIB" poll "${POLL_ARGS[@]}")"; then
    echo "worker-trial: poll failed unexpectedly for session=$SESSION_ID" >&2
    POLL_JSON='{"status":"poll_error","timedOut":false,"turnInfo":{"turns":"unmeasured"}}'
  fi
  T1=$(_now_ms)
  WALL_MS=$((T1 - T0))

  PRESERVED_WORKTREE_PATH=""
  if [ "$(printf '%s' "$POLL_JSON" | node "$LIB" should-retain-worktree)" = "true" ]; then
    PRESERVED_WORKTREE_PATH="$WT_DIR"
    KEEP_WORKTREE=1
    echo "worker-trial: timed out with worker exit still alive/unknown; keeping throwaway worktree at $PRESERVED_WORKTREE_PATH for later cleanup" >&2
  else
    PRESERVED_WORKTREE_PATH=""
    KEEP_WORKTREE=0
  fi

  STATUS="$(printf '%s' "$POLL_JSON" | node -e 'process.stdin.on("data",d=>process.stdout.write(JSON.parse(d).status||""))')"
  TURNS="$(printf '%s' "$POLL_JSON" | node -e 'process.stdin.on("data",d=>{const t=JSON.parse(d).turnInfo; process.stdout.write(JSON.stringify(t&&t.turns!=null?t.turns:"unmeasured"))})')"

  DIFF_STAT_JSON='null'
  DIFF_PATCH_PATH=''
  AFTER_JSON='[]'
  NEW_FAILURES_JSON='[]'
  if [ "$KEEP_WORKTREE" = "1" ]; then
    AFTER_TESTS_STATUS='not_run_worker_exit_unproven'
  else
    AFTER_TESTS_STATUS='ran'
    # Stage the worker's changed and new files, excluding runner scaffolding.
    git -C "$WT_DIR" add -A -- . ':!.worker-trial' || true
    DIFF_STAT_TEXT="$(git -C "$WT_DIR" diff --cached --stat)"
    DIFF_STAT_JSON="$(printf '%s' "$DIFF_STAT_TEXT" | node "$LIB" parse-diff-stat)"
    DIFF_PATCH_PATH="${LOG_PREFIX}.diff.patch"
    git -C "$WT_DIR" diff --cached >"$DIFF_PATCH_PATH"

    AFTER_TSV="$(_run_test_commands "$WT_DIR" "$TEST_CMDS_JSON" "${LOG_PREFIX}.after")"
    AFTER_JSON="$(printf '%s\n' "$AFTER_TSV" | node "$LIB" parse-test-tsv)"

    BASELINE_FILE="${LOG_PREFIX}.baseline-results.json"; printf '%s' "$BASELINE_JSON" >"$BASELINE_FILE"
    AFTER_FILE="${LOG_PREFIX}.after-results.json"; printf '%s' "$AFTER_JSON" >"$AFTER_FILE"
    NEW_FAILURES_JSON="$(node "$LIB" new-failures --baseline "$BASELINE_FILE" --after "$AFTER_FILE")"
  fi
  RECEIPT_JSON="$(printf '%s\n%s\n' "$DELEGATE_JSON" "$POLL_JSON" | node "$LIB" build-receipt --agent "$AGENT" --worker-profile "$WORKER_PROFILE" --preserved-worktree-path "$PRESERVED_WORKTREE_PATH" --after-tests-status "$AFTER_TESTS_STATUS")"

  ENTRY_JSON="$(node -e '
    const [brief, route, model, status, turns, wallMs, diffStat, diffPatchPath, baseline, after, newFail, sid, asid, rpath, linked, receiptText] = process.argv.slice(1);
    console.log(JSON.stringify({
      brief, route, model, status, turns: JSON.parse(turns), wallMs: Number(wallMs),
      diffStat: JSON.parse(diffStat), diffPatchPath: diffPatchPath || null,
      testsBaseline: JSON.parse(baseline), testsAfter: JSON.parse(after),
      testsNewFailures: JSON.parse(newFail), review: null, fixRounds: null,
      ctm_session_id: sid, agent_session_id: asid, report_path: rpath || null,
      ...JSON.parse(receiptText),
      nodeModulesLinked: JSON.parse(linked),
    }));
  ' "$BRIEF_PATH" "$ALIAS" "$MODEL" "$STATUS" "$TURNS" "$WALL_MS" "$DIFF_STAT_JSON" "$DIFF_PATCH_PATH" "$BASELINE_JSON" "$AFTER_JSON" "$NEW_FAILURES_JSON" "$SESSION_ID" "$AGENT_SESSION_ID" "$REPORT_PATH" "$NODE_MODULES_LINKED_JSON" "$RECEIPT_JSON")"
  _append_entry "$ENTRY_JSON"
  _print_entry_line "$ENTRY_JSON"

  if [ "$KEEP_WORKTREE" = "1" ]; then
    WT_DIR=""
    KEEP_WORKTREE=0
  else
    _cleanup_worktree
    WT_DIR=""
  fi
  return 0
}

# --parallel 1 (default) -- unchanged brief-outer/route-inner nested loop, run entirely
# in THIS shell (no subshells), so behaviour/output/ordering stays byte-for-byte
# identical to before --parallel existed.
_dispatch_combos_serial() {
  local briefs_json="$1" routes_json="$2"
  while IFS= read -r BRIEF_PATH; do
    [ -z "$BRIEF_PATH" ] && continue
    [ -f "$BRIEF_PATH" ] || { echo "worker-trial: brief not found: $BRIEF_PATH" >&2; exit 1; }
    BRIEF_SLUG="$(_slug "$(basename "$BRIEF_PATH")")"
    TEST_CMDS_JSON="$(node "$LIB" parse-brief-tests "$BRIEF_PATH")"
    if [ "$TEST_CMDS_JSON" = "[]" ]; then
      echo "worker-trial: WARNING no 'Test: <cmd>' line found in $BRIEF_PATH -- test results will be empty" >&2
    fi

    while IFS=$'\t' read -r ALIAS MODEL; do
      [ -z "$ALIAS" ] && continue
      RUN_COUNT=$((RUN_COUNT + 1))
      # `if ! _run_one_combo ...; then` -- not a bare call -- so `set -e`
      # never treats one combo's unexpected failure as a reason to kill the whole run; the
      # next brief x route pair always gets a chance.
      if ! _run_one_combo "$BRIEF_PATH" "$BRIEF_SLUG" "$TEST_CMDS_JSON" "$ALIAS" "$MODEL"; then
        echo "worker-trial: [$RUN_COUNT] brief=$BRIEF_PATH route=$ALIAS model=$MODEL failed unexpectedly -- recorded as an error entry, continuing" >&2
      fi
    done < <(node -e 'JSON.parse(process.argv[1]).forEach(r=>process.stdout.write(r.alias+"\t"+r.model+"\n"))' "$routes_json")
  done < <(node -e 'JSON.parse(process.argv[1]).forEach(b=>process.stdout.write(b+"\n"))' "$briefs_json")
}

# --parallel N > 1: routes still run one after another (outer loop), but within
# a route up to N briefs run concurrently as background jobs -- each in its own subshell
# (so its own private WT_DIR; a concurrent sibling can never clobber it -- WT_DIR is a
# plain global that `_run_one_combo` sets/clears, and subshells never write their
# variables back to the parent). Bash 3.2 here has no `wait -n`, so the "up to N
# concurrent" window is a plain indexed-array queue: once it holds N pids, wait on the
# OLDEST one before launching the next job, then drop it from the queue.
_dispatch_combos_parallel() {
  local briefs_json="$1" routes_json="$2" parallel="$3"
  local grouped_json
  grouped_json="$(node "$LIB" group-by-route --briefs "$briefs_json" --routes "$routes_json")"

  while IFS=$'\t' read -r ALIAS MODEL GROUP_BRIEFS_JSON; do
    [ -z "$ALIAS" ] && continue
    local JOB_PIDS=()
    while IFS= read -r BRIEF_PATH; do
      [ -z "$BRIEF_PATH" ] && continue
      [ -f "$BRIEF_PATH" ] || { echo "worker-trial: brief not found: $BRIEF_PATH" >&2; exit 1; }
      local BRIEF_SLUG TEST_CMDS_JSON THIS_RUN
      BRIEF_SLUG="$(_slug "$(basename "$BRIEF_PATH")")"
      TEST_CMDS_JSON="$(node "$LIB" parse-brief-tests "$BRIEF_PATH")"
      if [ "$TEST_CMDS_JSON" = "[]" ]; then
        echo "worker-trial: WARNING no 'Test: <cmd>' line found in $BRIEF_PATH -- test results will be empty" >&2
      fi
      RUN_COUNT=$((RUN_COUNT + 1))
      THIS_RUN="$RUN_COUNT"
      (
        if ! _run_one_combo "$BRIEF_PATH" "$BRIEF_SLUG" "$TEST_CMDS_JSON" "$ALIAS" "$MODEL"; then
          echo "worker-trial: [$THIS_RUN] brief=$BRIEF_PATH route=$ALIAS model=$MODEL failed unexpectedly -- recorded as an error entry, continuing" >&2
        fi
      ) &
      JOB_PIDS+=("$!")
      if [ "${#JOB_PIDS[@]}" -ge "$parallel" ]; then
        wait "${JOB_PIDS[0]}" 2>/dev/null || true
        JOB_PIDS=("${JOB_PIDS[@]:1}")
      fi
    done < <(node -e 'JSON.parse(process.argv[1]).forEach(b=>process.stdout.write(b+"\n"))' "$GROUP_BRIEFS_JSON")
    local pid
    for pid in "${JOB_PIDS[@]}"; do
      wait "$pid" 2>/dev/null || true
    done
  done < <(node -e 'JSON.parse(process.argv[1]).forEach(g=>process.stdout.write(g.alias+"\t"+g.model+"\t"+JSON.stringify(g.briefs)+"\n"))' "$grouped_json")
}

_dispatch_combos() {
  local briefs_json="$1" routes_json="$2" parallel="${3:-1}"
  if [ "$parallel" -le 1 ]; then
    _dispatch_combos_serial "$briefs_json" "$routes_json"
  else
    _dispatch_combos_parallel "$briefs_json" "$routes_json" "$parallel"
  fi
}

# Everything from arg parsing through the final results write lives in _main so this
# file can be `source`d (e.g. from a test) to get the function definitions above without
# running a real trial -- see the sourcing guard at the very bottom.
_main() {
  ARGS_JSON="$(node "$LIB" parse-args "$@")"

  WORKTREE_SOURCE="$(_field worktreeSource)"
  OUT_DIR="$(_field outDir)"
  PORT="$(_field port)"
  TIMEOUT_MS="$(_field timeoutMs)"
  ROUNDS="$(_field rounds)"
  CTM_DB="$(_field ctmDbPath)"
  [ "$CTM_DB" = "null" ] && CTM_DB=""
  BRIEFS_JSON="$(_field briefs)"
  ROUTES_JSON="$(_field routes)"
  PARALLEL="$(_field parallel)"
  AGENT="$(_field agent)"
  WORKER_PROFILE="$(_field workerProfile)"

  mkdir -p "$OUT_DIR" "$OUT_DIR/worktrees" "$OUT_DIR/logs"

  echo "worker-trial: port=$PORT timeout=${TIMEOUT_MS}ms rounds-cap=$ROUNDS out=$OUT_DIR parallel=$PARALLEL agent=$AGENT worker_profile=$WORKER_PROFILE"

  ENTRIES_FILE="$OUT_DIR/.entries-$$.json"
  echo '[]' >"$ENTRIES_FILE"

  RUN_COUNT=0
  WT_DIR=""
  _RESULTS_WRITTEN=0

  trap _on_exit EXIT

  _dispatch_combos "$BRIEFS_JSON" "$ROUTES_JSON" "$PARALLEL"

  _write_final_results
}

# Only run a real trial when this file is executed directly (`bash bin/worker-trial.sh
# ...`) -- when `source`d (e.g. `source bin/worker-trial.sh` from a test, with no real
# argv), $0 is the sourcing shell/process, not this file, so BASH_SOURCE[0] != $0 and
# _main never runs; the test then gets every function above to call/override directly.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  _main "$@"
fi
