#!/bin/bash
# The nightly full-tier run. tools/test-gate.sh --fast is
# the commit/push gate (unit tiers only, for wall-time); tools/test-gate.sh --full
# additionally runs the integration/e2e tiers, which is too slow for every commit
# but must run SOMEWHERE on a cadence, unattended, against local main -- otherwise
# an integration/e2e regression sits undetected until someone happens to run --full
# by hand. This script is that somewhere.
#
# Reuses the --merged-tree pattern from tools/test-gate.sh (read that first): a
# detached git worktree, never the primary working tree, never `git stash`. Each
# invocation allocates its own throwaway path under .worktrees/ (already gitignored,
# see .gitignore's own worktree-symlink comment), pins local main once, and removes
# only that owned worktree on exit. node_modules is untracked, so each project's
# install is symlinked in from THIS checkout rather than reinstalled every night.
#
# Usage:
#   bash tools/nightly-gate.sh
#   CTM_NIGHTLY_TIER=fast bash tools/nightly-gate.sh   # dry-run seam, see below
#
# Installing the schedule (a USER step -- this script never bootstraps itself):
#   bash tools/install-nightly-schedule.sh
# That renders the plist template (tools/launchd/local.ctm-memda-nightly-gate.plist)
# and installs it into ~/Library/LaunchAgents, the directory launchd loads at login.
# `launchctl bootstrap gui/$UID <plist-in-the-repo>` is NOT the recipe: it loads the
# job for the current session only, which is how the job goes missing after a
# reboot. Label is `local.ctm-memda-nightly-gate`, deliberately NOT
# `com.ctm.*` -- see that plist's own header comment for why.
#
# Output: an external, immutable schema-2 receipt and atomically updated pointer
# under the shared private nightly receipt store.
# Exit code mirrors verdict (0 = PASS, 1 = FAIL).

set -uo pipefail
# CRITICAL: see tools/pre-commit-hook.sh's header comment.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_ALTERNATE_OBJECT_DIRECTORIES
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# The gate's children (tools/test-gate.sh, tools/deps-doctor.js, the browser release) must run on the
# repo's PINNED node, and tools/node-bin.sh is the repo's only authority for that decision. It is this
# script's SIBLING in every layout (tools/ in the source checkout, tools/ in the OSS export), so the
# line names no absolute home path and no ambient PATH node. A copied tree that does not carry the
# resolver keeps whatever node it was started with, loudly.
if [ -x "$ROOT/tools/node-bin.sh" ]; then
  if ! NODE_PATH_RESOLVED="$(bash "$ROOT/tools/node-bin.sh")" || [ -z "$NODE_PATH_RESOLVED" ]; then
    echo "[nightly-gate] cannot resolve the pinned node (tools/node-bin.sh)" >&2
    exit 1
  fi
  export PATH="$(dirname "$NODE_PATH_RESOLVED"):$PATH"
else
  echo "[nightly-gate] tools/node-bin.sh is absent; using the ambient node on PATH" >&2
fi

# The gate this wraps, and every helper it needs, is a memda-oss tool (routing rule core: tools/**), so
# a companion checkout reaches them in the core checkout BESIDE it -- the nightly unit runs
# memda-oss's `tools/test-gate.sh` and writes its receipt (the nightly
# unit renders from the companion checkout and passes MEMDA_CORE_DIR). The core is named by the
# ONE shared helper
# (tooling/core-path/index.js): corePath('tools') answers the tools layout (<core>/bin) and the public
# layout (<core>/tools), and the helper reads MEMDA_CORE_DIR. A tree that carries no helper is a
# tools-layout checkout (a fixture), whose core tools are its own tools/ -- the historical spelling.
CORE_TOOLS="$ROOT/tools"
if [ -f "$ROOT/tooling/core-path/index.js" ]; then
  CORE_TOOLS="$(node -e 'process.stdout.write(require(process.argv[1]).corePath("tools"))' "$ROOT/tooling/core-path/index.js")" \
    || { echo "[nightly-gate] cannot resolve the core checkout (tooling/core-path/index.js); set MEMDA_CORE_DIR to a memda-oss checkout" >&2; exit 1; }
fi

RECEIPT_HELPER="$ROOT/tools/nightly-receipt.js"
HELPER_FILES=("$ROOT/tools/nightly-receipt.js" "$CORE_TOOLS/test-browser-release.js" "$CORE_TOOLS/browser-release-core.js")
helper_fence() { shasum -a 256 "${HELPER_FILES[@]}"; }
if ! HELPER_FENCE_BEFORE="$(helper_fence)"; then echo "[nightly-gate] helper fence unavailable" >&2; exit 1; fi
umask 077
if ! mkdir -p "$ROOT/.worktrees"; then echo "[nightly-gate] worktree allocation root unavailable" >&2; exit 1; fi

# TIER seam: CTM_NIGHTLY_TIER=fast substitutes `test-gate.sh --fast` for the real
# `--full` run -- ONLY for producing a real last-run.json during development/dry-run
# of this script (e.g. under high host load, where a genuine --full pass would be
# irresponsible to launch). This is a harness-only seam (CTM_TEST_*/MEMDA_TEST_*
# pattern, tools/lib-test-env.js), never a feature flag: the SCHEDULED nightly run
# never sets it, so production nightly runs are always the real --full tier.
GATE_FLAG="--full"
TIER_LABEL="full"
if [ "${CTM_NIGHTLY_TIER:-}" = "fast" ]; then
  GATE_FLAG="--fast"
  TIER_LABEL="fast (CTM_NIGHTLY_TIER=fast dry-run override)"
fi

now_ms() { node -e 'process.stdout.write(String(Date.now()))'; }
if ! STARTED_AT_MS="$(now_ms)" || ! [[ "$STARTED_AT_MS" =~ ^[0-9]+$ ]]; then echo "[nightly-gate] clock unavailable" >&2; exit 1; fi

# --- allocate one owned detached worktree at one pinned local-main identity ---
# A linked worktree shares its object store/refs with every other worktree of the
# SAME repository, so no fetch is needed. Resolve once before creation: this run
# neither follows a moving ref nor touches any pre-existing worktree.
if ! PINNED_TIP="$(git -C "$ROOT" rev-parse --verify 'refs/heads/main^{commit}')"; then
  echo "[nightly-gate] cannot resolve pinned local main commit" >&2
  exit 1
fi
if ! WT_DIR="$(mktemp -d "$ROOT/.worktrees/nightly-gate.XXXXXX")"; then
  echo "[nightly-gate] cannot allocate owned nightly worktree path" >&2
  exit 1
fi
WT_CREATED=0
WT_CLEANUP_ATTEMPTED=0
WT_PHASE_ACTIVE=0
cleanup_nightly_worktree() {
  if [ "$WT_CLEANUP_ATTEMPTED" -eq 1 ]; then
    return 0
  fi
  WT_CLEANUP_ATTEMPTED=1
  if [ "$WT_CREATED" -eq 1 ]; then
    if ! git -C "$ROOT" worktree remove --force "$WT_DIR"; then
      echo "[nightly-gate] owned worktree cleanup failed: $WT_DIR" >&2
      return 1
    fi
    WT_CREATED=0
  elif [ -d "$WT_DIR" ]; then
    if ! rmdir "$WT_DIR"; then
      echo "[nightly-gate] uncreated nightly worktree path is nonempty; preserving: $WT_DIR" >&2
      return 1
    fi
  fi
  return 0
}
cleanup_nightly_worktree_on_exit() {
  local prior_status=$?
  trap - EXIT
  if [ "$WT_PHASE_ACTIVE" -eq 1 ]; then
    echo "[nightly-gate] phase still active; preserving owned worktree: $WT_DIR" >&2
    exit 1
  fi
  if [ "$WT_CLEANUP_ATTEMPTED" -eq 0 ] && ! cleanup_nightly_worktree; then
    exit 1
  fi
  exit "$prior_status"
}
trap cleanup_nightly_worktree_on_exit EXIT
if ! rmdir "$WT_DIR"; then
  echo "[nightly-gate] cannot release owned empty worktree allocation: $WT_DIR" >&2
  exit 1
fi
echo "[nightly-gate] creating owned worktree at $WT_DIR (detached at pinned local main $PINNED_TIP)"
if ! git -C "$ROOT" worktree add --detach "$WT_DIR" "$PINNED_TIP"; then
  echo "[nightly-gate] git worktree add failed for owned path: $WT_DIR" >&2
  exit 1
fi
WT_CREATED=1

TIP="$PINNED_TIP"

# node_modules is untracked -- symlink each project's install in from THIS
# checkout rather than reinstalling every night (same intent as
# tools/pre-commit-hook.sh's staged-index materialization). The tree list IS
# tools/deps-doctor.js's TREE_SUBS (tools/lib-tree-subs.sh), so a tree it checks can
# never be one nobody linked.
# Borrow each tree's install into the owned worktree AND rebind in-repo `file:` dependencies to
# THIS tree (tools/deps-doctor.js --materialize, list = TREE_SUBS). A wholesale symlink would
# resolve the linked runtime package back into the live checkout, so the night would gate live
# while claiming to test the pinned tip. ctm_dep_source (tools/lib-tree-subs.sh) picks the
# source -- this checkout when it has installs, else the canonical checkout its git common dir
# names -- so a nightly launched from a fresh worktree still links every TREE_SUBS tree.
# A checkout can be PARTIALLY linked -- only some TREE_SUBS trees set up by hand --
# and ctm_dep_fallback then names the canonical checkout as a PER-PROJECT second source, so the
# night links the rest instead of skipping them with `source-absent`. Empty output (no canonical
# checkout) reads as "no fallback" in deps-doctor: today's plan, byte for byte.
. "$CORE_TOOLS/lib-tree-subs.sh"
if ! node "$CORE_TOOLS/deps-doctor.js" --materialize --source "$(ctm_dep_source "$ROOT")" --fallback-source "$(ctm_dep_fallback "$ROOT")" --target "$WT_DIR"; then
  echo "[nightly-gate] dependency materialization failed for owned worktree: $WT_DIR" >&2
  exit 1
fi
# The links point INTO this checkout, so an incomplete install is fixed
# HERE. The gate's own deps phase still fails the run (the receipt records it);
# this line names the checkout to repair instead of the throwaway worktree path
# the gate's remedy would print (the same 0 s FAIL in both cases).
if ! DEPS_REPORT="$(node "$CORE_TOOLS/deps-doctor.js" --tree "$ROOT" 2>&1)"; then
  printf '%s\n' "$DEPS_REPORT" | grep -v ' OK ' | sed "s|^|[nightly-gate] source checkout dependency install incomplete: |" >&2
fi

# The export parity phase. Export this worktree's pinned HEAD through the routing into a plain
# directory, then run L1 against it for BOTH targets (pub = Memda core alone, own = core + the
# company/personal plugins) and the L2 test map. Every JSON verdict is kept as evidence beside the
# other nightly evidence; the phase's own log is what the receipt hashes.
#
# ADVISORY for now: the phase runs, keeps its evidence and records its own PASS/FAIL in the receipt
# (see tools/nightly-receipt.js ADVISORY_PHASES), but its FAIL does not change the night's verdict or
# exit code. It is advisory until L1 on main is clean; the remaining catalogue triage is tracked
# separately, and the phase becomes REQUIRED there once that is done.
#   TODO: the export `verify` command (the export drift verify) does not exist on
#   main yet. When it lands it runs here, on the same export, before the L1/L2 comparisons.
# Returns 0 when every step is clean, nonzero on any finding (exit 1) or harness error (exit 2).
run_parity_phase() {
  local evidence="$1" status=0 target
  local export_dir="$evidence/export"
  if ! mkdir -p "$evidence"; then echo "[nightly-gate] parity: evidence directory unavailable: $evidence" >&2; return 1; fi
  # The export below runs the npm lockfile pass (the export CLI asks for it by
  # default), and under the nightly's isolated $HOME
  # npm resolves its cache to $HOME/.npm. That cache is warm today only INCIDENTALLY: tools/test-gate.sh
  # runs the export-layout phase first and its testEnv() seeds it as a side effect. On a night whose
  # changed files are all non-OSS-routed that phase returns BEFORE its export stage (see
  # export-layout-tests runExportLayout's `selected.length === 0` early return), seeds nothing, and
  # this export then dies ENOTCACHED -- the L1 verdicts are never written and the receipt reads
  # "evidence unreadable". Seed the SAME dedicated cache here, with the SAME provisioner export-layout
  # uses (tools/npm-offline-cache.js), so parity never depends on another phase having run.
  # Idempotent and cheap when already seeded: a complete seed is confirmed by a stat per blob against
  # its receipt, never re-copied. A normal developer run is a no-op -- there the resolved cache IS the
  # host cache and the provisioner refuses it -- and the host cache is never written either way.
  if [ -f "$WT_DIR/bin/npm-offline-cache.js" ]; then
    if ! node "$WT_DIR/bin/npm-offline-cache.js" --repo "$WT_DIR" \
        >"$evidence/npm-cache-seed.json" 2>"$evidence/npm-cache-seed.log"; then
      echo "[nightly-gate] parity: offline npm cache provisioning failed (see $evidence/npm-cache-seed.log); continuing" >&2
    fi
  fi
  echo "[nightly-gate] parity: exporting HEAD of $WT_DIR to $export_dir"
  if ! (cd "$WT_DIR" && node tools/export.js export --dest oss --out "$export_dir" --rev HEAD); then
    echo "[nightly-gate] parity: export failed" >&2
    return 1
  fi
  for target in pub own; do
    echo "[nightly-gate] parity: L1 --target $target"
    node "$WT_DIR/parity/cli.js" l1 --a "$WT_DIR" --b "$export_dir" --target "$target" \
      --json --out "$evidence/l1-$target.json" || status=1
  done
  echo "[nightly-gate] parity: L2 test map"
  # l2 test-map has no --out flag (parity/cli.js usage), so its JSON verdict is teed into the
  # evidence file; `set -o pipefail` above keeps a failing map a failing pipeline.
  node "$WT_DIR/parity/cli.js" l2 test-map --tools "$WT_DIR" --memda "$export_dir" \
    --json | tee "$evidence/l2-test-map.json" || status=1
  return "$status"
}

# --- The EXTERNAL guard over the pinned checkout -----------------------------------------
# The same guard the commit-msg and pre-commit hooks call (tools/commit-msg-hook.sh,
# tools/pre-commit-hook.sh), swept over the whole tree at the pinned revision. This repo carries no
# copy of it: a deployment points `memda.externalGuard` at its own implementation, so this script
# knows only the path, the argv shape and the exit convention. It is an ADVISORY receipt phase (see
# tools/nightly-receipt.js ADVISORY_PHASES) with one wrinkle of its own: a genuine refusal -- exit 1
# or 2, or any code other than 0 and 3 -- appends an `external-guard` failure and turns the night
# red, while a guard that cannot run at all (config unset, file absent, exit 3) is recorded NOT RUN
# in the receipt and in this run's log and never fails the night, so an exported tree that carries no
# such configuration stays green instead of going red for a missing private tool.
# The check names are the guard's own vocabulary and are passed straight through; this line
# is the ONLY place they appear in this tree.
NIGHTLY_EXTERNAL_GUARD_CHECKS="legacy-brand,org-denylist,private-docs"
# Runs the guard over $PINNED_TIP with $WT_DIR as its repository root, capturing its stdout and
# stderr into the log named by $1. Returns 0 for PASS or NOT RUN and 1 for FAIL, and sets
# EXTERNAL_GUARD_VERDICT ('PASS' | 'FAIL' | 'NOT RUN'), EXTERNAL_GUARD_REASON (why it did not run, or
# what it refused) and EXTERNAL_GUARD_FINDINGS (the finding COUNT from the guard's own JSON report,
# never a matched value, or empty when there was no report to count).
run_external_guard_phase() {
  local log="$1" guard="" rc=0
  EXTERNAL_GUARD_VERDICT="NOT RUN"
  EXTERNAL_GUARD_REASON=""
  EXTERNAL_GUARD_FINDINGS=""
  if ! : > "$log"; then
    echo "[nightly-gate] external-guard: cannot write the phase log: $log" >&2
    EXTERNAL_GUARD_VERDICT="FAIL"; EXTERNAL_GUARD_REASON="the phase log could not be written"; return 1
  fi
  guard="$(git -C "$ROOT" config --get memda.externalGuard 2>/dev/null || true)"
  if [ -z "$guard" ]; then
    EXTERNAL_GUARD_REASON="memda.externalGuard is not set"
    printf 'external guard NOT RUN: %s\n' "$EXTERNAL_GUARD_REASON" >> "$log"
    return 0
  fi
  if [ ! -f "$guard" ]; then
    EXTERNAL_GUARD_REASON="the configured guard does not exist: $guard"
    printf 'external guard NOT RUN: %s\n' "$EXTERNAL_GUARD_REASON" >> "$log"
    return 0
  fi
  echo "[nightly-gate] external guard: $guard tree --rev $PINNED_TIP --checks $NIGHTLY_EXTERNAL_GUARD_CHECKS --root $WT_DIR --json" >&2
  case "$guard" in
    *.js) node "$guard" tree --rev "$PINNED_TIP" --checks "$NIGHTLY_EXTERNAL_GUARD_CHECKS" --root "$WT_DIR" --json >>"$log" 2>&1 || rc=$? ;;
    *) "$guard" tree --rev "$PINNED_TIP" --checks "$NIGHTLY_EXTERNAL_GUARD_CHECKS" --root "$WT_DIR" --json >>"$log" 2>&1 || rc=$? ;;
  esac
  # The count comes from the guard's last JSON object line (its contract: stdout's last line). Read
  # backwards so a NOT RUN note on stderr after the report does not hide it, and try every line
  # rather than filtering on a literal brace (the brace-counting seam a test extracts this function
  # with is literal-blind). A guard that printed no report leaves the count empty -- absence is not
  # zero.
  EXTERNAL_GUARD_FINDINGS="$(node - "$log" <<'NODE' 2>/dev/null
const fs = require('node:fs');
const lines = fs.readFileSync(process.argv[2], 'utf8').split('\n');
for (let index = lines.length - 1; index >= 0; index -= 1) {
  try {
    const report = JSON.parse(lines[index]);
    if (report && typeof report === 'object' && !Array.isArray(report) && 'verdict' in report) { process.stdout.write(Array.isArray(report.findings) ? String(report.findings.length) : ''); break; }
  } catch { /* expected: a non-report line between the guard's rows; keep walking back to its JSON */ }
}
NODE
)" || EXTERNAL_GUARD_FINDINGS=""
  if [ "$rc" -eq 0 ]; then
    EXTERNAL_GUARD_VERDICT="PASS"
  elif [ "$rc" -eq 3 ]; then
    EXTERNAL_GUARD_REASON="the guard reported a check it did not run (exit 3)"
    printf 'external guard NOT RUN: %s\n' "$EXTERNAL_GUARD_REASON" >> "$log"
  else
    EXTERNAL_GUARD_VERDICT="FAIL"
    EXTERNAL_GUARD_REASON="the guard refused the pinned tree (exit $rc)"
    return 1
  fi
  return 0
}
# The phase's one failure row. Kept as its own function so the shipped decision -- not a copy of it
# -- is what a test drives: a refusal appends `external-guard`, a NOT RUN appends nothing.
append_external_guard_failure() {
  if [ "${EXTERNAL_GUARD_STATUS:-0}" -ne 0 ]; then append_failure external-guard; fi
}

# --- single-phase harness seam (CTM_NIGHTLY_PHASE) -------------------------------------------
# The nightly is long enough that a phase can only otherwise be exercised by a whole-night run,
# which would also run the full Node and rendering tiers. This runs exactly ONE phase against the
# same worktree a real night would use, mirrors its status as the exit code, and writes no
# receipt. Harness-only seam, the same kind as CTM_NIGHTLY_TIER above: the SCHEDULED run never
# sets it, so production nights are unaffected.
if [ -n "${CTM_NIGHTLY_PHASE:-}" ]; then
  if ! PHASE_EVIDENCE="$(mktemp -d "$ROOT/.worktrees/nightly-phase.XXXXXX")"; then
    echo "[nightly-gate] phase evidence allocation failed" >&2; exit 1
  fi
  case "$CTM_NIGHTLY_PHASE" in
    parity) run_parity_phase "$PHASE_EVIDENCE"; PHASE_STATUS=$? ;;
    external-guard) run_external_guard_phase "$PHASE_EVIDENCE/external-guard.log"; PHASE_STATUS=$? ;;
    *) echo "[nightly-gate] unknown CTM_NIGHTLY_PHASE: $CTM_NIGHTLY_PHASE" >&2; exit 1 ;;
  esac
  echo "[nightly-gate] single phase $CTM_NIGHTLY_PHASE: rc=$PHASE_STATUS (evidence $PHASE_EVIDENCE)"
  exit "$PHASE_STATUS"
fi

# --- The night's
# PLAN BASE. Commit-mode range phases (privacy, export-layout, parity-ev1-core-alone) judge exactly
# a commit range, and the point of the superset is that the night judges the stretch of main the
# verifier has not yet proved -- `<base>..PINNED_TIP`. --full now accepts that base, so this
# is where it is chosen. Order:
#   1. refs/landing/validated/main -- exactly what the merge queue still has to prove;
#   2. the last final receipt's headOid (tools/nightly-receipt.js readLastReceipt) -- the previous
#      night's tip, i.e. the stretch this cadence has not covered;
#   3. PINNED_TIP~1 -- the ordinary single-commit case.
# Each candidate must resolve to a commit, be a strict ancestor of PINNED_TIP and not equal it: a
# base that is not an ancestor would diff an unrelated side of history, and a base equal to the tip
# would judge nothing (a guessed base is a silent narrowing).
#
# Read BEFORE this run's pending receipt is published (the PREPARE block below), or candidate 2
# would always answer with THIS run's own headOid and silently collapse to candidate 3.
nightly_plan_base_candidate() {
  local rev="$1" oid
  [ -n "$rev" ] || return 1
  oid="$(git -C "$ROOT" rev-parse --verify "${rev}^{commit}" 2>/dev/null)" || return 1
  [ -n "$oid" ] || return 1
  [ "$oid" != "$PINNED_TIP" ] || return 1
  git -C "$ROOT" merge-base --is-ancestor "$oid" "$PINNED_TIP" 2>/dev/null || return 1
  printf '%s' "$oid"
}
NIGHTLY_PLAN_BASE=""
NIGHTLY_PLAN_BASE_SOURCE=""
if NIGHTLY_PLAN_BASE="$(nightly_plan_base_candidate 'refs/landing/validated/main')"; then
  NIGHTLY_PLAN_BASE_SOURCE="validated"
else
  NIGHTLY_PLAN_BASE=""
  # The receipt reader is node-only (resolveNightlyPaths + readLastReceipt); a store that is absent,
  # unreadable or pointer-invalid is simply "no candidate" -- never a failure of the night.
  LAST_RECEIPT_HEAD="$(node -e '
    try {
      const api = require(process.argv[1]);
      const found = api.readLastReceipt(api.resolveNightlyPaths({ repoRoot: process.argv[2] }));
      const oid = found && found.receipt ? found.receipt.headOid : "";
      if (typeof oid === "string") process.stdout.write(oid);
    } catch (error) { /* HANDLE: an unreadable receipt store means "no candidate", not a night failure */ }
  ' "$RECEIPT_HELPER" "$ROOT" 2>/dev/null)" || LAST_RECEIPT_HEAD=""
  if NIGHTLY_PLAN_BASE="$(nightly_plan_base_candidate "$LAST_RECEIPT_HEAD")"; then
    NIGHTLY_PLAN_BASE_SOURCE="last-receipt"
  elif NIGHTLY_PLAN_BASE="$(nightly_plan_base_candidate "${PINNED_TIP}~1")"; then
    NIGHTLY_PLAN_BASE_SOURCE="parent"
  else
    NIGHTLY_PLAN_BASE=""
    echo "[nightly-gate] no plan base resolves (refs/landing/validated/main, the last receipt, $PINNED_TIP~1); the gate's range checks will not run" >&2
  fi
fi
# `--plan-base` is handed to the full branch only: the CTM_NIGHTLY_TIER=fast dry-run runs `--fast`,
# where --plan-base is a usage error (tools/test-gate.sh, "requires --commit or --full").
# The guarded array expansion is this repo's bash-3.2-safe empty-array idiom (macOS /bin/bash errors
# on `"${a[@]}"` under `set -u`): a resolved base is always passed, and the degenerate no-ancestor
# case above (a repository whose pinned tip is a root commit) degrades to the gate's own print
# instead of a usage error.
GATE_BASE_ARGS=()
if [ -n "$NIGHTLY_PLAN_BASE" ]; then
  GATE_BASE_ARGS=(--plan-base "$NIGHTLY_PLAN_BASE")
  echo "[nightly-gate] plan base $NIGHTLY_PLAN_BASE ($NIGHTLY_PLAN_BASE_SOURCE)"
fi

PREPARE_OUTPUT="$(node "$RECEIPT_HELPER" prepare --repo-root "$WT_DIR")" || { echo "[nightly-gate] receipt preparation failed" >&2; exit 1; }
if ! RUN_DIR="$(node -e 'const p=JSON.parse(process.argv[1]); process.stdout.write(p.runDir)' "$PREPARE_OUTPUT")"; then echo "[nightly-gate] prepared run directory parse failed" >&2; exit 1; fi
PREPARED_JSON="$RUN_DIR/prepared.json"
if ! printf '%s' "$PREPARE_OUTPUT" > "$PREPARED_JSON" || ! chmod 600 "$PREPARED_JSON"; then echo "[nightly-gate] prepared receipt write failed: $PREPARED_JSON" >&2; exit 1; fi
if ! PENDING_ID="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).runId+"-pending")' "$PREPARE_OUTPUT")"; then echo "[nightly-gate] pending receipt ID parse failed: $RUN_DIR" >&2; exit 1; fi
PENDING_JSON="$RUN_DIR/pending.json"
if ! node -e 'const fs=require("node:fs"),p=JSON.parse(fs.readFileSync(process.argv[1])); fs.writeFileSync(process.argv[2],JSON.stringify({schema:2,runId:process.argv[3],headOid:p.source.headOid,sourceTree:p.source.sourceTree,toolchain:{nodeVersion:p.source.nodeVersion,playwrightVersion:p.source.playwrightVersion,cliHash:p.source.cliHash,configHash:p.source.configHash,packageJsonHash:p.source.packageJsonHash},tier:"full",verdict:"INCONCLUSIVE",failures:["qualification-in-progress"],phases:[]}),{mode:0o600})' "$PREPARED_JSON" "$PENDING_JSON" "$PENDING_ID"; then echo "[nightly-gate] pending receipt write failed: $PENDING_JSON" >&2; exit 1; fi
node "$RECEIPT_HELPER" finalize --repo-root "$ROOT" --prepared "$PREPARED_JSON" --receipt "$PENDING_JSON" --pinned-head "$PINNED_TIP" --run-id "$PENDING_ID" >/dev/null || { echo "[nightly-gate] pending receipt publication failed" >&2; exit 1; }
GATE_LOG="$RUN_DIR/node-gate.log"
RENDER_LOG="$RUN_DIR/render.log"
echo "[nightly-gate] running Node gate: bash tools/test-gate.sh $GATE_FLAG (tier=$TIER_LABEL, tip=$TIP)"
# A displaced release-mode Node gate is RESUMED at the same revision rather than
# abandoned. An ordinary suite displaced by a protected verifier tenant leaves a truthful
# PARTIAL receipt of the files it completed (tools/test-process-launcher.js) inside the run's
# node-evidence root; tools/test-gate.sh --resume-from hands that receipt to each phase's own
# runner, which carries the completed rows and runs only the remainder, so the single
# receipt still covers the full inventory. The loop is bounded twice: by an attempt cap and
# by a stub-able pause between attempts. It stops on ANY outcome other than rc 3
# (INCONCLUSIVE) WITH resumable evidence -- a FAIL, a completed PASS, or an rc 3 run that
# left no node-evidence root stops. It never changes verifier priority, broker limits,
# admission deadlines, or shared queue settings.
NIGHTLY_NODE_ATTEMPT_CAP="${CTM_NIGHTLY_NODE_ATTEMPTS:-6}"
# How long a re-entry waits before re-requesting admission, so a saturated host cannot turn
# the loop into a spin. Kept as ONE function so the shipped loop is testable with it stubbed.
NIGHTLY_NODE_RESUME_PAUSE_MS="${CTM_NIGHTLY_NODE_RESUME_PAUSE_MS:-60000}"
nightly_node_resume_pause() { # $1 = pause ms
  local pause="${1:-0}"
  if ! [ "$pause" -gt 0 ] 2>/dev/null; then return 0; fi
  sleep "$(awk -v ms="$pause" 'BEGIN { printf "%.3f", ms / 1000 }')"
}
# The run's own node-evidence root, read from the gate log the attempt just wrote
# ("[test-gate] node evidence root: <path>"); the LAST such line is the newest attempt's.
nightly_node_resume_root() { # $1 = gate log
  [ -f "$1" ] || return 0
  awk -v prefix="[test-gate] node evidence root: " '
    /^\[test-gate\] node evidence root: / { root = substr($0, length(prefix) + 1) }
    END { if (root != "") printf "%s", root }' "$1"
}
# Prints the root to resume from, or nothing to STOP the loop. Only a full-tier run
# that exited rc 3 (INCONCLUSIVE) with a node-evidence root holding at least one phase
# receipt is resumable.
nightly_node_should_resume() { # $1 = gate status, $2 = gate log
  [ "$TIER_LABEL" = "full" ] || return 0
  [ "${1:-}" = "3" ] || return 0
  local root
  root="$(nightly_node_resume_root "$2")" || return 0
  [ -n "$root" ] || return 0
  # root-full banks artifacts/run-*/result.json; ctm-full/memda-full bank <phase>/result.json.
  # (B): the newest root's phases may have banked nothing (its whole run resumed from an
  # earlier attempt), so follow the chain that run recorded at <root>/resume-source -- the SAME
  # signal the gate's own resume_receipt_for_phase walks -- bounded to 16 hops, and resume from the
  # nearest ancestor that DID bank a receipt. A missing/non-directory source stops the walk.
  local depth=0 source receipt
  while [ -n "$root" ] && [ "$depth" -lt 16 ] && [ -d "$root" ]; do
    # (a loop, not `ls A B`: ls exits nonzero when either pattern matches nothing)
    for receipt in "$root"/*/artifacts/run-*/result.json "$root"/*/result.json; do
      if [ -f "$receipt" ]; then printf '%s' "$root"; return 0; fi
    done
    source=""
    if [ -f "$root/resume-source" ]; then IFS= read -r source < "$root/resume-source" 2>/dev/null || source=""; fi
    if [ -z "$source" ] || [ ! -d "$source" ]; then return 0; fi
    root="$source"
    depth=$((depth + 1))
  done
  return 0
}
# One bounded Node-gate attempt. $1 = the prior node-evidence root to resume from
# (empty = a normal, whole-inventory run). Kept as ONE function so a test can drive the
# shipped loop with it stubbed.
nightly_node_once() { # $1 = resume-from root (may be empty)
  local resume="$1" args=()
  if [ -n "$resume" ]; then args=(--resume-from "$resume"); fi
  if [ "$TIER_LABEL" = "full" ]; then
    (cd "$WT_DIR" && CTM_NIGHTLY_RENDER_OWNED=1 CTM_TEST_RELEASE_MODE=1 MEMDA_TEST_RELEASE_MODE=1 CTM_TEST_RERUN_FAILED_ONCE=0 MEMDA_TEST_FILE_ATTEMPTS=1 bash tools/test-gate.sh "$GATE_FLAG" ${GATE_BASE_ARGS[@]+"${GATE_BASE_ARGS[@]}"} --no-cache ${args[@]+"${args[@]}"})
  else
    (cd "$WT_DIR" && bash tools/test-gate.sh "$GATE_FLAG")
  fi
}
# The Node phase's resumable loop, kept as ONE function so a test can drive the shipped loop
# directly with nightly_node_once / nightly_node_should_resume / nightly_node_resume_pause
# stubbed. Sets GATE_STATUS / NODE_LOG_FAILURE / NODE_TERMINAL_FAILURE / NODE_EXIT_FAILURE.
nightly_node_phase() {
  local attempt=0 resume="" root
  : > "$GATE_LOG"
  GATE_STATUS=1; NODE_LOG_FAILURE=0; NODE_TERMINAL_FAILURE=0; NODE_EXIT_FAILURE=0
  while : ; do
    attempt=$((attempt + 1))
    nightly_node_once "$resume" 2>&1 | tee -a "$GATE_LOG"
    PIPE=(${PIPESTATUS[@]}); GATE_STATUS=${PIPE[0]}
    if [ ${PIPE[1]} -ne 0 ] || [ ! -f "$GATE_LOG" ] || [ ! -r "$GATE_LOG" ]; then NODE_LOG_FAILURE=1; GATE_STATUS=1; return; fi
    root="$(nightly_node_should_resume "$GATE_STATUS" "$GATE_LOG")"
    [ -n "$root" ] || return
    if [ "$attempt" -ge "$NIGHTLY_NODE_ATTEMPT_CAP" ]; then echo "[nightly-gate] node resume attempt cap ($NIGHTLY_NODE_ATTEMPT_CAP) reached; stopping"; return; fi
    echo "[nightly-gate] node gate INCONCLUSIVE (rc 3) with resumable evidence; resuming from $root (attempt $((attempt + 1)))"
    nightly_node_resume_pause "$NIGHTLY_NODE_RESUME_PAUSE_MS"
    resume="$root"
  done
}
NODE_STARTED_AT_MS="$(now_ms)" || exit 1
WT_PHASE_ACTIVE=1
nightly_node_phase
WT_PHASE_ACTIVE=0
NODE_FINISHED_AT_MS="$(now_ms)" || exit 1
if [ "$TIER_LABEL" = full ] && [ "$GATE_STATUS" -eq 0 ] && ! awk '/^\[test-gate\] VERDICT:/ { verdict=$0 } END { exit verdict != "[test-gate] VERDICT: PASS" }' "$GATE_LOG"; then NODE_TERMINAL_FAILURE=1; GATE_STATUS=1; fi
if [ "$GATE_STATUS" -ne 0 ] && [ "$GATE_STATUS" -ne 3 ] && [ "$NODE_LOG_FAILURE" -eq 0 ] && [ "$NODE_TERMINAL_FAILURE" -eq 0 ]; then NODE_EXIT_FAILURE=1; fi
# The export parity phase (see run_parity_phase above). It runs in BOTH tiers: it needs no
# browser, so the fast dry-run seam exercises it too, and its evidence stays under $RUN_DIR/parity
# beside the browser artifacts. ADVISORY: PARITY_STATUS is recorded in the receipt and printed, but
# deliberately never read by the verdict conditions below or written to the failure receipt.
PARITY_LOG="$RUN_DIR/parity.log"
echo "[nightly-gate] running export parity phase (L1 pub+own, L2 test map)"
PARITY_STARTED_AT_MS="$(now_ms)" || exit 1
WT_PHASE_ACTIVE=1
run_parity_phase "$RUN_DIR/parity" 2>&1 | tee "$PARITY_LOG"
PIPE=(${PIPESTATUS[@]}); WT_PHASE_ACTIVE=0
PARITY_STATUS=${PIPE[0]}
# The phase is only recordable when its hashed log exists; a run whose evidence could not be written
# records no parity phase rather than an unhashable one.
PARITY_EVIDENCE_OK=1
if [ ! -f "$PARITY_LOG" ] || [ ! -r "$PARITY_LOG" ]; then PARITY_EVIDENCE_OK=0; fi
PARITY_FINISHED_AT_MS="$(now_ms)" || exit 1
# One line, always: the advisory phase's own verdict plus the counts it found, so the debt is
# visible in every night's log without being red.
PARITY_REASON="evidence not written"
if [ "$PARITY_EVIDENCE_OK" -eq 1 ] && [ "$PARITY_STATUS" -ne 0 ]; then
  PARITY_REASON="$(node - "$RUN_DIR/parity" <<'NODE'
const fs = require('node:fs'); const path = require('node:path');
const dir = process.argv[2]; const parts = [];
const count = (value) => (Array.isArray(value) ? value.length : '?');
for (const target of ['pub', 'own']) {
  try {
    const report = JSON.parse(fs.readFileSync(path.join(dir, `l1-${target}.json`), 'utf8'));
    parts.push(`l1 ${target} ${count(report.uncatalogued)} uncatalogued, ${count(report.stale)} stale, ${count(report.ambiguous)} ambiguous, ${count(report.allowed)} allowed`);
  } catch { parts.push(`l1 ${target} evidence unreadable`); }
}
process.stdout.write(parts.join('; ') || 'no per-target evidence');
NODE
)" || PARITY_REASON="evidence summary unavailable"
fi
if [ "$PARITY_EVIDENCE_OK" -eq 0 ]; then
  echo "[nightly] parity (advisory): FAIL — the phase log could not be written (evidence $RUN_DIR/parity)"
elif [ "$PARITY_STATUS" -eq 0 ]; then
  echo "[nightly] parity (advisory): PASS (evidence $RUN_DIR/parity)"
else
  echo "[nightly] parity (advisory): FAIL — $PARITY_REASON (evidence $RUN_DIR/parity)"
fi
# The external guard phase (see run_external_guard_phase above). ADVISORY, like parity -- its
# verdict is recorded in the receipt either way -- with the one difference that a refusal is a real
# failure: EXTERNAL_GUARD_STATUS is appended to the failures receipt below. A NOT RUN phase (config
# unset, file absent, exit 3) is recorded with that verdict, is visible in the receipt and in this
# run's log, and blocks nothing.
EXTERNAL_GUARD_LOG="$RUN_DIR/external-guard.log"
echo "[nightly-gate] running external guard phase (whole tree at $PINNED_TIP)"
EXTERNAL_GUARD_STARTED_AT_MS="$(now_ms)" || exit 1
WT_PHASE_ACTIVE=1
run_external_guard_phase "$EXTERNAL_GUARD_LOG"
EXTERNAL_GUARD_STATUS=$?
WT_PHASE_ACTIVE=0
EXTERNAL_GUARD_FINISHED_AT_MS="$(now_ms)" || exit 1
# Only a log that exists can be hashed into a phase entry; an unwritable log is already a refusal
# (run_external_guard_phase returned 1), so it needs no separate failure row -- just no phase entry.
EXTERNAL_GUARD_EVIDENCE_OK=1
if [ ! -f "$EXTERNAL_GUARD_LOG" ] || [ ! -r "$EXTERNAL_GUARD_LOG" ]; then EXTERNAL_GUARD_EVIDENCE_OK=0; fi
if [ "$EXTERNAL_GUARD_VERDICT" = "PASS" ]; then
  echo "[nightly] external-guard (advisory): PASS (findings ${EXTERNAL_GUARD_FINDINGS:-unknown}; evidence $EXTERNAL_GUARD_LOG)"
elif [ "$EXTERNAL_GUARD_VERDICT" = "FAIL" ]; then
  echo "[nightly] external-guard (advisory): FAIL — $EXTERNAL_GUARD_REASON (evidence $EXTERNAL_GUARD_LOG)"
else
  echo "[nightly] external-guard (advisory): NOT RUN — $EXTERNAL_GUARD_REASON (evidence $EXTERNAL_GUARD_LOG)"
fi
RENDER_STATUS="not-run"
if [ "$TIER_LABEL" = "full" ]; then
  echo "[nightly-gate] running owned non-soak rendering inventory"
  # The release runs its bins strictly one after another (tools/test-browser-release.js bin loop), so it
  # is slow. Without its own deadline an overrun was killed by the outer job
  # limit with no final receipt; bounded.js exits 124/137 here, which RENDER_STATUS reports as a FAIL.
  RENDER_STARTED_AT_MS="$(now_ms)" || exit 1
  WT_PHASE_ACTIVE=1
  # Run from the worktree ROOT with bare repo-root tokens: the oss export rewrites `bin/x.js` after a
  # `cd "$WT_DIR"` to its own tools/ path, but not a `cd "$WT_DIR/<subdir>"` + `./x.js`
  # walk (the export has no packages/ctm/, so its full nightly's inventory died on that cd).
  # The release finds the repository through git and the CTM package through the layout table
  # (tools/test-browser-release.js#inspectReleaseSource), so the cwd only has to be inside the worktree.
  # CTM_TEST_SLOT_BACKGROUND=1 makes this the BACKGROUND tenant it always was in fact --
  # tools/with-test-slots.js#backgroundOwner reads it off the env and puts `{background: true}` on the
  # broker owner, so the nightly yields to every foreground request instead of competing as a plain
  # session. In practice the render's two `nightly-browser-release` holders carried
  # `background: None`, so the "a background row yields to every foreground request" rule never
  # applied and a post-merge verifier waited behind its exclusive browser token. The var rides the
  # whole chain (this shell -> bounded.js -> with-test-slots.js) because each step passes the
  # environment through unchanged.
  #
  # The ~160 min render runs as a 30-min-capped BACKGROUND tenant, so whenever a verifier
  # waits the holder COOPERATIVELY YIELDS (rc 3) after ~3 bins and 33 of 36 would never run. The run is
  # therefore RESUMED instead of abandoned: the release checkpoints completed bins in its own manifest
  # under the SAME --artifact-root, so each re-entry through normal background admission skips the bins
  # that already completed and only re-runs the interrupted remainder. The loop below is bounded twice
  # (a pathological loop can never run all night): by the nightly's own render deadline
  # (CTM_NIGHTLY_RENDER_DEADLINE_MS, default 18000000 = the outer job budget the release already ran
  # under) and by an attempt cap -- at ~30 min per yield the deadline alone allows ~10 attempts, so the
  # cap is a pure backstop against a fast failing loop. It stops on any outcome other than a cooperative
  # yield -- a source change, an operator interruption, a test failure, a release error, or a COMPLETE
  # manifest (tools/browser-release-core.js#releaseResumeDecision). One other resumable
  # case: an attempt that exited 3 having left NO manifest and NO artifact root was never admitted (the
  # broker's admission expired first), so it re-requests admission after a short pause rather than ending
  # the phase unmeasured; rc 3 WITH an artifact root means the release started and did not finish cleanly
  # and still stops. The background posture and the cap are unchanged: this never drops
  # CTM_TEST_SLOT_BACKGROUND=1, never makes the release foreground, and changes no admission deadline,
  # broker limit, verifier priority, or shared queue setting.
  NIGHTLY_RENDER_ATTEMPT_CAP="${CTM_NIGHTLY_RENDER_ATTEMPTS:-40}"
  # How long a "never admitted" re-entry waits before re-requesting admission, so a saturated
  # host cannot turn the loop into a spin. The pause is also capped by the render deadline (see the
  # pause function), so a re-entry can never run past it.
  NIGHTLY_RENDER_ADMISSION_PAUSE_MS="${CTM_NIGHTLY_RENDER_ADMISSION_PAUSE_MS:-60000}"
  # Prints the resume decision for one attempt -- "resume" (a cooperative yield), "resume-never-admitted"
  # (rc 3 with no manifest AND no artifact root: the release never obtained its reservation) or "stop". The
  # decision itself stays in tools/browser-release-core.js#releaseResumeDecision; this only hands it the two
  # extra facts the never-admitted case needs -- the attempt's exit status and whether the release's own
  # artifact root ($RUN_DIR/browser) exists.
  nightly_render_should_resume() { # $1 = manifest path, $2 = the attempt's exit status; prints the decision
    local root_exists=false
    if [ -e "$RUN_DIR/browser" ]; then root_exists=true; fi
    node -e 'const fs=require("fs");let m=null;try{m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));}catch{}const d=require(process.argv[4]).releaseResumeDecision(m,{status:Number(process.argv[2]),artifactRootExists:process.argv[3]==="true"});process.stdout.write(d.resume?(d.reason==="never admitted"?"resume-never-admitted":"resume"):"stop");' "$1" "${2:-}" "$root_exists" "$CORE_TOOLS/browser-release-core.js"
  }
  # The re-entry pause, kept as ONE function so the shipped loop is testable with it stubbed. $1 is
  # the render deadline's remaining ms; it sleeps min(configured pause, remaining) so it never runs past the
  # deadline (a remainder that has run out returns immediately instead of sleeping at all).
  nightly_render_admission_pause() { # $1 = remaining render-deadline ms
    local remaining="${1:-0}" pause="${NIGHTLY_RENDER_ADMISSION_PAUSE_MS:-60000}"
    if ! [ "$remaining" -gt 0 ] 2>/dev/null; then return 0; fi
    if [ "$pause" -gt "$remaining" ]; then pause="$remaining"; fi
    if ! [ "$pause" -gt 0 ] 2>/dev/null; then return 0; fi
    sleep "$(awk -v ms="$pause" 'BEGIN { printf "%.3f", ms / 1000 }')"
  }
  nightly_render_once() { # $1 = remaining deadline ms; one bounded, background release attempt
    (cd "$WT_DIR" && CTM_TEST_SLOT_BACKGROUND=1 node tools/bounded.js --deadline-ms "$1" -- node tools/with-test-slots.js --phase nightly-browser-release --exclusive browser --max 1 -- node tools/test-browser-release.js --artifact-root "$RUN_DIR/browser" --memory-pressure-admission kernel)
  }
  # The render phase's resumable loop, kept as ONE function so a test can drive the shipped loop
  # directly (tests-integration/browser-release-operator-process.test.js) with `nightly_render_once`
  # and `now_ms` stubbed. Sets RENDER_STATUS / RENDER_LOG_FAILURE / RENDER_EXIT_FAILURE for the caller.
  nightly_render_phase() {
    local deadline_ms="${CTM_NIGHTLY_RENDER_DEADLINE_MS:-18000000}" attempt=0 remaining_ms decision
    : > "$RENDER_LOG"
    RENDER_STATUS=1; RENDER_LOG_FAILURE=0; RENDER_EXIT_FAILURE=0
    while : ; do
      attempt=$((attempt + 1))
      remaining_ms=$(( deadline_ms - ( $(now_ms) - RENDER_STARTED_AT_MS ) ))
      if [ "$remaining_ms" -le 0 ]; then echo "[nightly-gate] render deadline reached before attempt $attempt"; RENDER_STATUS=1; RENDER_EXIT_FAILURE=1; return; fi
      nightly_render_once "$remaining_ms" 2>&1 | tee -a "$RENDER_LOG"
      PIPE=(${PIPESTATUS[@]}); RENDER_STATUS=${PIPE[0]}
      if [ ${PIPE[1]} -ne 0 ] || [ ! -f "$RENDER_LOG" ] || [ ! -r "$RENDER_LOG" ]; then RENDER_LOG_FAILURE=1; RENDER_STATUS=1; return; fi
      # Only a cooperative yield re-enters; rc 3 alone is not enough -- the manifest's own
      # `outcome` must say `cooperative-yield` and the run must not be complete. An attempt
      # that exited 3 and left NO manifest and NO artifact root was NEVER ADMITTED -- nothing ran and
      # nothing was lost -- so it re-requests admission instead of ending the phase unmeasured.
      decision="$(nightly_render_should_resume "$RUN_DIR/browser/manifest.json" "$RENDER_STATUS")"
      case "$decision" in resume|resume-never-admitted) ;; *) return ;; esac
      if [ "$attempt" -ge "$NIGHTLY_RENDER_ATTEMPT_CAP" ]; then echo "[nightly-gate] render resume attempt cap ($NIGHTLY_RENDER_ATTEMPT_CAP) reached; stopping"; return; fi
      if [ "$decision" = resume-never-admitted ]; then
        echo "[nightly-gate] render was never admitted (admission expired before the release started); re-requesting (attempt $((attempt + 1)))"
        nightly_render_admission_pause "$(( deadline_ms - ( $(now_ms) - RENDER_STARTED_AT_MS ) ))"
      else
        echo "[nightly-gate] render cooperatively yielded; resuming the pinned run (attempt $((attempt + 1)))"
      fi
    done
  }
  nightly_render_phase
  WT_PHASE_ACTIVE=0
  # Rc 3 is a cooperative YIELD (the holder released for a waiting verify), not a render
  # failure -- it must not append the `rendering-exit` failure line. Only a NON-yield, NON-zero final
  # attempt status is a render failure. (With the retry loop the final attempt is normally rc 0.)
  if [ "$RENDER_STATUS" -ne 0 ] && [ "$RENDER_STATUS" -ne 3 ]; then RENDER_EXIT_FAILURE=1; fi
  RENDER_FINISHED_AT_MS="$(now_ms)" || exit 1
fi

# Capture actual pinned source before cleanup; the external receipt survives the
# one-shot worktree teardown.
SOURCE_AFTER="$RUN_DIR/source-after.json"
SOURCE_AFTER_STATUS=0
if ! node "$RECEIPT_HELPER" inspect --repo-root "$WT_DIR" > "$SOURCE_AFTER"; then SOURCE_AFTER_STATUS=1; fi
if [ "$SOURCE_AFTER_STATUS" -eq 0 ] && ! chmod 600 "$SOURCE_AFTER"; then SOURCE_AFTER_STATUS=1; fi
# Remove the owned worktree before qualifying the run. A failed cleanup leaves its
# exact path for diagnosis and becomes a receipt failure; the EXIT trap will not
# retry it and thereby hide that failure.
CLEANUP_STATUS=0
if ! cleanup_nightly_worktree; then CLEANUP_STATUS=1; fi

FINISHED_AT_MS="$(now_ms)" || exit 1

# Rc 3 is the ADMISSION outcome, never a test failure -- for the node gate and,
# for the render too: a background holder whose renewal was refused YIELDS its lease to a
# waiting verify and exits 3 (tools/with-test-slots.js#runBackgroundCheckIn), so a refused nightly is
# recorded INCONCLUSIVE ("retry later"), never a false FAIL. Kept as ONE function so a test can drive
# the shipped decision directly (tests/test-slot-broker.test/init/05.js) instead of only reading this
# script's text. $1 cleanup status, $2 node-gate status, $3 render status (an exit code, or 'not-run').
nightly_verdict() {
  local cleanup="$1" gate="$2" render="$3" phase failed=0 inconclusive=0
  [ "$cleanup" -eq 0 ] || { printf 'FAIL'; return; }
  for phase in "$gate" "$render"; do
    if [ "$phase" = 'not-run' ] || [ "$phase" -eq 0 ]; then continue; fi
    if [ "$phase" -eq 3 ]; then inconclusive=1; continue; fi
    failed=1
  done
  if [ "$failed" -ne 0 ]; then printf 'FAIL'; elif [ "$inconclusive" -ne 0 ]; then printf 'INCONCLUSIVE'; else printf 'PASS'; fi
}
# ADVISORY: PARITY_STATUS is deliberately absent from this decision (see the parity block above);
# the phase still runs and still records its verdict in the receipt.
VERDICT="$(nightly_verdict "$CLEANUP_STATUS" "$GATE_STATUS" "$RENDER_STATUS")"
if [ "$SOURCE_AFTER_STATUS" -ne 0 ]; then VERDICT="FAIL"; fi
if ! HELPER_FENCE_AFTER="$(helper_fence)" || [ "$HELPER_FENCE_BEFORE" != "$HELPER_FENCE_AFTER" ]; then VERDICT="FAIL"; fi

FAILURE_LINES="$RUN_DIR/failures.txt"
if ! : > "$FAILURE_LINES"; then echo "[nightly-gate] failures receipt initialization failed: $FAILURE_LINES" >&2; exit 1; fi
append_failure() { if ! printf '%s\n' "$1" >> "$FAILURE_LINES"; then echo "[nightly-gate] failures receipt write failed: $FAILURE_LINES" >&2; exit 1; fi; }
# One row per DISTINCT phase failure: tools/test-gate.sh prints "FAIL  <phase>" inline at failure time
# AND again in its end-of-run recap, so the same phase names a line twice. The log keeps both
# occurrences (nothing is hidden there); this receipt scans the names once each, in first-seen order,
# so a real cause is never double-counted as two entries.
if [ ! -r "$GATE_LOG" ]; then append_failure nightly-node-log-unreadable; elif ! node -e 'const fs=require("node:fs"); const rows=fs.readFileSync(process.argv[1],"utf8").split("\n").filter(row=>/^\[test-gate\] FAIL  /.test(row)).map(row=>row.replace(/^\[test-gate\] FAIL  ([^ ]+).*/,"$1")).filter((name,i,all)=>all.indexOf(name)===i); fs.appendFileSync(process.argv[2],rows.length?`${rows.join("\n")}\n`:"")' "$GATE_LOG" "$FAILURE_LINES"; then echo "[nightly-gate] failures receipt scan failed: $FAILURE_LINES" >&2; exit 1; fi
if [ "$RENDER_STATUS" != "not-run" ] && [ "$RENDER_STATUS" -ne 0 ] && [ "$RENDER_STATUS" -ne 3 ]; then append_failure rendering-non-soak; fi
# ADVISORY: a parity FAIL is NOT appended here. `failures` is what turns a receipt into a
# non-clean pass, so appending it would make a failed advisory phase fail validation.
if [ "$NODE_LOG_FAILURE" -ne 0 ]; then append_failure node-log-write; fi
if [ "$NODE_TERMINAL_FAILURE" -ne 0 ]; then append_failure node-terminal-pass-missing; fi
if [ "$NODE_EXIT_FAILURE" -ne 0 ]; then append_failure node-gate-exit; fi
if [ "${RENDER_LOG_FAILURE:-0}" -ne 0 ]; then append_failure rendering-log-write; fi
if [ "${RENDER_EXIT_FAILURE:-0}" -ne 0 ]; then append_failure rendering-exit; fi
# The external guard phase's row. A refusal is a real failure of the night; a NOT RUN phase
# (config unset, file absent, exit 3) appends nothing here, so an exported tree that carries no such
# configuration is not red. See run_external_guard_phase and the phase block above.
if [ "$EXTERNAL_GUARD_STATUS" -ne 0 ]; then VERDICT="FAIL"; fi
append_external_guard_failure
if [ "$CLEANUP_STATUS" -ne 0 ]; then append_failure worktree-cleanup; fi
# A recurring flake no run reached, or an expired quarantine entry, fails the night.
FLAKE_CHECK_OUT="$(node "$CORE_TOOLS/flaky-report.js" --nightly-check)"; FLAKE_CHECK_STATUS=$?
if [ -n "$FLAKE_CHECK_OUT" ]; then echo "$FLAKE_CHECK_OUT"; fi
if [ "$FLAKE_CHECK_STATUS" -ne 0 ]; then VERDICT="FAIL"; append_failure flake-nightly-check; fi
if [ "$SOURCE_AFTER_STATUS" -ne 0 ]; then append_failure source-after-inspection; fi
if [ "${HELPER_FENCE_AFTER:-}" != "$HELPER_FENCE_BEFORE" ]; then append_failure helper-drift; fi
if ! FINAL_ID="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).runId+"-final")' "$PREPARE_OUTPUT")"; then echo "[nightly-gate] final receipt ID parse failed: $RUN_DIR" >&2; exit 1; fi
FINAL_JSON="$RUN_DIR/final.json"
if ! node - "$PREPARED_JSON" "$FAILURE_LINES" "$GATE_LOG" "$RENDER_LOG" "$([ "$TIER_LABEL" = full ] && echo full || echo fast)" "$VERDICT" "$FINAL_ID" "$STARTED_AT_MS" "$FINISHED_AT_MS" "$NODE_STARTED_AT_MS" "$NODE_FINISHED_AT_MS" "${RENDER_STARTED_AT_MS:-}" "${RENDER_FINISHED_AT_MS:-}" "$GATE_STATUS" "$RENDER_STATUS" "$RUN_DIR/browser/manifest.json" "$FINAL_JSON" "$PARITY_EVIDENCE_OK" "$PARITY_LOG" "$PARITY_STARTED_AT_MS" "$PARITY_FINISHED_AT_MS" "$PARITY_STATUS" "$EXTERNAL_GUARD_EVIDENCE_OK" "$EXTERNAL_GUARD_LOG" "$EXTERNAL_GUARD_STARTED_AT_MS" "$EXTERNAL_GUARD_FINISHED_AT_MS" "$EXTERNAL_GUARD_VERDICT" "$EXTERNAL_GUARD_FINDINGS" "$EXTERNAL_GUARD_REASON" <<'NODE'
const [prepared, failureFile, nodeLog, renderLog, tier, verdict, runId, startedAtMs, finishedAtMs, nodeStartedAtMs, nodeFinishedAtMs, renderStartedAtMs, renderFinishedAtMs, gateStatus, renderStatus, manifestPath, target, parityEvidenceOk, parityLog, parityStartedAtMs, parityFinishedAtMs, parityStatus, externalGuardEvidenceOk, externalGuardLog, externalGuardStartedAtMs, externalGuardFinishedAtMs, externalGuardVerdict, externalGuardFindings, externalGuardReason] = process.argv.slice(2);
const fs = require('node:fs'); const crypto = require('node:crypto');
const source = JSON.parse(fs.readFileSync(prepared)); const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const phase = (name, logPath, started, finished, status) => ({ name, verdict: Number(status) === 0 ? 'PASS' : Number(status) === 3 ? 'INCONCLUSIVE' : 'FAIL', startedAtMs: Number(started), finishedAtMs: Number(finished), logPath, logSha256: hash(logPath) });
const receipt = { schema: 2, runId, headOid: source.source.headOid, sourceTree: source.source.sourceTree,
  toolchain: { nodeVersion: source.source.nodeVersion, playwrightVersion: source.source.playwrightVersion, cliHash: source.source.cliHash, configHash: source.source.configHash, packageJsonHash: source.source.packageJsonHash },
  tier, startedAtMs: Number(startedAtMs), finishedAtMs: Number(finishedAtMs), verdict,
  failures: fs.readFileSync(failureFile, 'utf8').split('\n').filter(Boolean), phases: [phase('node', nodeLog, nodeStartedAtMs, nodeFinishedAtMs, gateStatus)] };
// An ADVISORY phase in BOTH tiers -- recorded with its own verdict (FAIL included) and its
// hashed log, but never asserted by the validator. The fast tier's receipt is diagnostic; a run
// whose evidence could not be written records nothing rather than an unhashable phase entry.
if (parityEvidenceOk === '1') receipt.phases.push(phase('parity', parityLog, parityStartedAtMs, parityFinishedAtMs, parityStatus));
// The external guard phase, ADVISORY in BOTH tiers like parity, but with a verdict vocabulary
// of its own -- 'PASS' | 'FAIL' | 'NOT RUN' (see tools/nightly-receipt.js ADVISORY_PHASES). It
// carries the finding COUNT (never a matched value) and, when it did not pass, its one-line reason.
// Recorded only when its log exists, so the entry always hashes; its failure row (if any) is a plain
// `failures` entry, which is what turns the night red.
if (externalGuardEvidenceOk === '1') {
  const guardPhase = { name: 'external-guard', verdict: externalGuardVerdict, startedAtMs: Number(externalGuardStartedAtMs), finishedAtMs: Number(externalGuardFinishedAtMs), logPath: externalGuardLog, logSha256: hash(externalGuardLog) };
  if (externalGuardFindings !== '') guardPhase.findings = Number(externalGuardFindings);
  if (externalGuardReason !== '') guardPhase.reason = externalGuardReason;
  receipt.phases.push(guardPhase);
}
if (tier === 'full') receipt.phases.push(phase('rendering-non-soak', renderLog, renderStartedAtMs, renderFinishedAtMs, renderStatus));
if (tier === 'full' && verdict === 'PASS') receipt.browserRelease = { manifestPath, manifestSha256: hash(manifestPath) };
fs.writeFileSync(target, JSON.stringify(receipt), { mode: 0o600 });
NODE
then echo "[nightly-gate] final receipt candidate write failed: $FINAL_JSON" >&2; exit 1; fi
if ! HELPER_FENCE_FINAL="$(helper_fence)" || [ "$HELPER_FENCE_FINAL" != "$HELPER_FENCE_BEFORE" ]; then echo "[nightly-gate] helper drift before finalization; retaining $RUN_DIR" >&2; exit 1; fi
FINAL_ARGS=(finalize --repo-root "$ROOT" --prepared "$PREPARED_JSON" --receipt "$FINAL_JSON" --pinned-head "$PINNED_TIP" --run-id "$FINAL_ID")
if [ "$VERDICT" = PASS ] && [ "$TIER_LABEL" = full ]; then FINAL_ARGS+=(--source-after "$SOURCE_AFTER"); fi
FINALIZE_STDERR="$RUN_DIR/finalize.stderr"
if ! node "$RECEIPT_HELPER" "${FINAL_ARGS[@]}" >/dev/null 2> "$FINALIZE_STDERR"; then echo "[nightly-gate] finalization rejected; pending barrier retained; candidate=$FINAL_JSON stderr=$FINALIZE_STDERR" >&2; VERDICT="FAIL"; fi


# (tools/test-cache-retention.js): the nightly keeps calling the
# retention CLI, unbudgeted (this is the long-run seat; the commit gate is the one
# with a 15 s budget). One call now owns the green-result cache's 30-day rows, the
# flake store's 60 days, orphaned runs/prepush dirs and old nightly run dirs -- the
# two inline `node -e` prunes that only covered the first two are gone. Never blocks
# the night's verdict (a retention failure is diagnostic, not a gate failure).
node "$ROOT/tools/test-cache-retention.js" || echo "[nightly-gate] cache retention failed (non-fatal)"

echo "[nightly-gate] VERDICT: $VERDICT (tier=$TIER_LABEL, external receipt $FINAL_JSON)"
if [ "$VERDICT" = "PASS" ]; then exit 0; else exit 1; fi
