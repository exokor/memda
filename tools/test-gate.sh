#!/bin/bash
# The ONE commit/push gate. Thin
# bash over the two projects' node runners -- this script owns MODE selection and
# phase aggregation; run-test-suite.js / run-hermetic.js own the actual test
# execution, quarantine reclassification, and per-phase exit-code honesty.
#
#   bash tools/test-gate.sh [--fast] [--changed] [--full] [--merged-tree <ref>]
#
#   --commit               The pre-commit gate: --fast MINUS the two
#                           Playwright render phases, PLUS --changed selection. Render
#                           phases and integration tiers belong to pre-push (--fast) and
#                           nightly (--full).
#   --fast                 CTM unit tier + memda unit tier + packages/shared/ (lint always
#                           runs once in G0 before direct project test runners --
#                           neither signal suppresses the other).
#   --changed               Combined with --fast (or alone -- --fast is the implicit
#                           default whenever --full/--merged-tree aren't given): ALSO
#                           runs each project's changed-file selection (vs main;
#                           --commit selects vs HEAD~1 = the staged delta, see below).
#   --full                  Everything, including the integration/e2e tiers.
#   --slow                  Combined with --full only: ALSO passes --slow through to
#                           both runners' --tier all, so tests-slow/ (soak/GPU-pipeline
#                           files) runs too. A no-op without --full.
#   --merged-tree <ref>     Runs --fast against a temporary detached worktree of
#                           merge(HEAD, <ref>) -- never touches this working tree,
#                           never uses git stash. Always cleaned up.
#   --certification-baseline
#                           Certification prerequisite: legal ONLY as --full WITH an explicit --evidence-root.
#                           Builds and persists a durable, commit-bound REQUIRED Node
#                           inventory at HEAD, so a full run reconciles its Node coverage
#                           against a nonzero obligation set instead of the empty one
#                           `requiredPlanFiles(null)` returns. This is required Node
#                           evidence for a FUTURE certification -- it is NOT a certificate,
#                           NOT publication approval, and it claims nothing about browser,
#                           lint, policy, toolchain or platform obligations, which all stay
#                           open. A normal --full (without this flag) keeps its existing
#                           plan-less behavior.
#
# Exit semantics (mirroring the CI check-results rule): any phase that crashes, is
# skipped unexpectedly, or parses zero tests while files were scheduled = exit 1 (this
# is enforced primarily INSIDE run-test-suite.js / run-hermetic.js; this script's job
# is to never swallow a nonzero phase exit code). Prints one PASS/FAIL line per phase
# and a final `[test-gate] VERDICT: PASS|FAIL (<reasons>)` line.

set -uo pipefail
# CRITICAL: see tools/pre-commit-hook.sh's header comment --
# git-exported GIT_* vars leaking into a phase's spawned test children let a test
# fixture's OWN `git init`/`git commit` in a tmpdir silently operate on the REAL
# repo instead. Strip unconditionally, whether this script is reached via a hook or
# run standalone.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_ALTERNATE_OBJECT_DIRECTORIES
SCRIPT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$SCRIPT_ROOT"
# This tree's bin directory NAME ('bin' here, 'tools' in the OSS export, which renames the
# directory) -- derived from this script's own location, never spelled (tools/deflake.sh's
# idiom). The --merged-tree worktree is a worktree of THIS tree, so it carries the same name.
BIN_DIR_NAME="$(basename "$(cd "$(dirname "$0")" && pwd)")"
# ── the workspace layout ─────────────────────────────────────────────────────
# The project directories this gate drives, written the way EVERY other path in this script is
# written: the values below are the path map's SOURCE spellings, and the OSS export re-spells them
# on the way out through routing.json's own path map, exactly as it re-spells the script paths
# below. A directory is therefore named ONCE, here, and every prefix, phase argument and
# change-class regex below reads it from this table; no site spells one of its own (a `^`-anchored
# grep pattern cannot carry a mapped token, which is why those interpolate these values instead).
# The trailing slash is the directory spelling the path map reads. The script directory needs no
# entry: its name comes from this script's own location, above.
GATE_CTM_DIR="packages/ctm/"
GATE_AGENT_DIR="packages/agent/"
GATE_SHARED_DIR="packages/shared/"
GATE_INSTALLER_DIR="packages/installer/"
# The workspace PARENT directory: where this tree keeps its packages (`dirname` of a project
# directory, off the same table) -- the repository root in a tree that carries them at the top
# level, `packages` in one that nests them. It is the directory a whole-workspace phase
# (`split-section check-all --root`, `npm run lint:oss`) scans, so those phases take it from here
# rather than spelling a root of their own.
GATE_WORKSPACE_DIR="$(dirname "$GATE_CTM_DIR")"
export PATH="$(dirname "$(bash "$SCRIPT_ROOT/tools/node-bin.sh" 2>/dev/null || echo /nonexistent/node-bin-failed/node)"):$PATH"
# The gate ROOT lowers its own OS priority to CTM_BACKGROUND_NICE (default 10)
# before it spawns a single phase, so every phase -- and every test child under it -- inherits it
# and CTM's main thread wins the CPU on a loaded box. It never raises priority, never throws, and
# `|| true` keeps a priority HINT from ever failing a gate (tools/background-priority.js). Placed
# after PATH is set above, because it runs on this tree's pinned node.
node "$SCRIPT_ROOT/tools/background-priority.js" --pid $$ >/dev/null 2>&1 || true
# npm phases run the npm CO-LOCATED with the node above
# (<runtime>/lib/node_modules/npm/bin/npm-cli.js) -- the pinned runtime ships no bin/npm,
# and an ssh/launchd PATH may have no npm at all (a remote gate once failed ctm-lint with
# exit 127).
GATE_NODE="$(command -v node || true)"
GATE_NPM="'$GATE_NODE' '$(dirname "$(dirname "${GATE_NODE:-/x/x}")")/lib/node_modules/npm/bin/npm-cli.js'"
# Stamps the persisted plan filename (tests/.results/plan-<ms>-<pid>.json);
# captured once, at process start, so every persisted plan this run writes (there is
# at most one) shares the same timestamp.
GATE_STARTED_AT_MS="$(node -e 'process.stdout.write(String(Date.now()))')"

# The gate tells the truth about waiting --
# every phase gets a per-phase /usr/bin/time capture file under here (bash 3.2:
# no associative arrays, so one file per phase name rather than a map). Removed
# unconditionally in on_exit below.
UNAME_S="$(uname -s 2>/dev/null || echo unknown)"
GATE_TMP="$(mktemp -d "${TMPDIR:-/tmp}/ctm-memda-gate.XXXXXX" 2>/dev/null || echo '')"
export GATE_TMP
# Host preconditions:
# a test guarded by `requireHostFsEvents(t)` (tools/host-precondition.js) writes one JSON
# record per (file, test) under this dir when the host's FSEvents delivery is degraded;
# report_host_preconditions() (tools/lib-test-gate-summary.sh) reads them before the verdict
# and latches the run to rc 3 (INCONCLUSIVE) instead of letting the skips read as PASS.
# Guarded by a non-empty GATE_TMP: mktemp may have failed, and an empty value would point
# the records at "/host-preconditions".
if [ -n "$GATE_TMP" ]; then
  export CTM_HOST_PRECONDITION_DIR="$GATE_TMP/host-preconditions"
fi
# The DAG executor's group members hand results back to the parent
# shell via files under $GATE_TMP (background bash -- no shared memory) -- unlike
# the single-process /usr/bin/time capture (an optional nicety, degraded
# gracefully when mktemp failed), that hand-off is load-bearing, so a gate that
# cannot make its own tmp dir fails loudly now instead of silently losing every
# phase's result.
# Every fatal pre-summary path prints its one terminal VERDICT line through HERE.
emit_fatal_verdict() {
  # Claim the one terminal line: the exit path must not print a second one.
  echo "[test-gate] VERDICT: FAIL ($1)" >&2
  GATE_VERDICT_PRINTED=1
}

# The ONE case that is neither a phase failure nor a crash -- an explicit
# --evidence-root the private-directory contract cannot accept. Exit 3
# (INCONCLUSIVE), never 1: nothing ran, so no verdict about the change set exists.
# Claim the one terminal line exactly like emit_fatal_verdict.
emit_inconclusive_verdict() {
  echo "[test-gate] VERDICT: INCONCLUSIVE ($1)" >&2
  GATE_VERDICT_PRINTED=1
}

if [ -z "$GATE_TMP" ]; then
  emit_fatal_verdict "could not create a private tmp dir for phase coordination"
  exit 1
fi

# ── disk-leak fix, part 1: $GATE_TMP is created above, but the real EXIT trap
# (on_exit, in the "gate exit handlers" block far below) is installed only after argument
# parsing, the broker registration and the --evidence-root/--phases-file checks. Every fatal
# path in between exits with no trap at all, so each one left an EMPTY ctm-memda-gate.* dir
# behind (most such dirs in the host tmp dir were
# empty -- a probe that exits before its phases leaves exactly one per run). This minimal trap
# covers exactly that window; `trap on_exit EXIT` below REPLACES it for the rest of the run,
# so post-parse behaviour -- including every deliberate RETAIN_GATE_TMP path -- is unchanged.
# The exit status is preserved: a usage error still exits 2 and an unusable --evidence-root
# still exits 3 (a trap body's last command would otherwise decide it).
release_gate_tmp_early() {
  local rc=$?
  if [ "${RETAIN_GATE_TMP:-0}" -eq 0 ] && [ -n "${GATE_TMP:-}" ]; then rm -rf "$GATE_TMP"; fi
  exit "$rc"
}
trap release_gate_tmp_early EXIT

# ── disk-leak fix, part 2: a gate that latches RETAIN_GATE_TMP keeps its scratch
# (deliberate: the run prints `scratch: $GATE_TMP`, and the phase .log files under it are what
# a reader needs), and a SIGKILLed gate keeps it by definition -- nothing ever removed either,
# so they piled up. Once per start, at most
# once per GATE_TMP_SWEEP_INTERVAL_S per parent dir, the retained siblings older than
# GATE_TMP_RETAIN_DAYS whose owning gate is not alive are removed. Safety rules:
#   * a LIVE gate's dir is never touched. Age is the primary bound (a whole run is bounded by
#     its own phase timeouts, far inside 2 days), and the pid the dir records in .owner.pid
#     (written just below) is the second: a recorded pid that still answers `kill -0` is
#     skipped. A dir with no record is judged by mtime alone. (A pid owned by another user
#     reads as not-alive through `kill -0`; the 2-day bound is what makes that safe here.)
#   * the throttle is load-bearing, not politeness: this tree's host tmp dir holds tens of
#     thousands of entries, and one readdir plus one lstat per
#     ctm-memda-gate.* sibling measures seconds on a cold cache -- too much to pay on every
#     gate start.
#   * best effort throughout: a sweep that cannot list, read or write changes no verdict, no
#     exit code and no phase result.
#
# ── the RENDER ARTIFACT dirs, part of the same sweep. render_artifact_dir()
# mktemps one dir per render phase under this same parent, and run_render_phase() removes it
# only after a PASSING phase -- a failed phase keeps it as evidence and a gate killed mid-phase
# keeps it by definition, so nothing ever collected those either. NOTE the names: phase names
# already start with `ctm-render-`, so the default dirs really are
# `ctm-render-ctm-render-<phase>.XXXXXX`. They are matched by that doubly-prefixed name and swept
# by the SAME one-hour
# throttle, single find pass and summary line; only dirs (-type d) are considered, so a
# different producer's regular file (ctm-render-test-server-*.log) is untouched. A
# caller-supplied CTM_RENDER_OUTPUT_DIR is never matched: it only lands under this parent if
# the caller put it there, and then only if it happens to carry the mktemp naming above.
# These dirs record no .owner.pid, so `cat` fails and the pid check reads as not-alive --
# age alone decides, exactly as the rule above already says for a dir with no record.
GATE_TMP_RETAIN_DAYS=2
GATE_TMP_SWEEP_INTERVAL_S=3600
sweep_stale_gate_tmp() {
  # One assignment per `local`: bash 3.2 expands every word of a single `local a=… b=$a` BEFORE
  # it assigns any of them, so `stamp="$parent/…"` read as unbound under `set -u` there.
  local parent="${TMPDIR:-/tmp}"
  local stamp="$parent/.ctm-memda-gate-sweep"
  local now last dir pid
  local removed=0
  [ -n "${GATE_TMP:-}" ] && [ -d "$parent" ] || return 0
  now="$(date +%s 2>/dev/null)" || return 0
  last="$(cat "$stamp" 2>/dev/null || true)"
  case "$last" in '' | *[!0-9]*) last=0 ;; esac
  [ $((now - last)) -lt "$GATE_TMP_SWEEP_INTERVAL_S" ] && return 0
  printf '%s\n' "$now" > "$stamp" 2>/dev/null || true
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    [ "$dir" = "$GATE_TMP" ] && continue
    pid="$(cat "$dir/.owner.pid" 2>/dev/null || true)"
    case "$pid" in '' | *[!0-9]*) pid="" ;; esac
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then continue; fi
    rm -rf "$dir" 2>/dev/null && removed=$((removed + 1))
  done <<SWEEP_CANDIDATES
$(find "$parent" -maxdepth 1 -type d \( -name 'ctm-memda-gate.*' -o -name 'ctm-render-ctm-render-*' \) -mtime +"$GATE_TMP_RETAIN_DAYS" -print 2>/dev/null || true)
SWEEP_CANDIDATES
  [ "$removed" -gt 0 ] && echo "[test-gate] swept $removed retained scratch dir(s) older than ${GATE_TMP_RETAIN_DAYS}d under $parent" >&2
  return 0
}
# The owner record the sweep reads: this run's pid, so a retained dir can be judged alive
# instead of by its mtime. Best effort -- a dir without it is still swept by age.
printf '%s\n' "$$" > "$GATE_TMP/.owner.pid" 2>/dev/null || true
sweep_stale_gate_tmp || true

# `--selection-out`: the gate explains itself. One JSON record per run, written atomically (tmp +
# mv) from on_exit, for EVERY verdict -- the summary's PASS/FAIL/INCONCLUSIVE,
# a fatal path's, and a signal's. Telemetry only: it changes nothing this gate
# tests, lands or refuses. Without `--selection-out` it returns immediately, so
# the flag-free gate writes no file and tees no transcript.
#
# Counts come from validated gate-owned logical-file receipts and the bound plan.
#   selected  required plan files (unknown without a plan)
#   cached    validated CACHED verdict rows
#   executed  unknown: logical outcomes do not measure physical test executions
#   uncached  legacy log diagnostics, explicitly labeled as such
#   phases    the per-phase rc/seconds the summary already prints.
# A number that cannot be computed is null -- never a guess.
#
# `broadRules`: `broadReasons` is kept byte-for-byte as it always was; beside it the
# record now names every RULE and FILE that made the gate broad --
#   { rule: "planner:<reason>", file: <path|null> }  one per planner `fallback === "broad"`
#                                                    uncertainty entry;
#   { rule: "class:<name>",     file: <path> }       one per changed file whose class is one
#                                                    of those that set SHELL_CLASS_BROAD (
#                                                    `infra` alone unless the planner-authority
#                                                    flag is 0, then all three).
# A narrow run records `broadRules: []`. Telemetry only: it changes nothing this gate tests,
# lands or refuses.
#
# `at`: the record carries its own write time as an ISO 8601 string, so a reader can place a
# gate in a time window without falling back to the file's mtime (which can land a millisecond or two
# ahead of the reader's clock).

# The changed files whose CLASS forces the broad fallback (see the planner-authority note below)
# (`infra`, plus shared-src / other when CTM_GATE_PLANNER_AUTHORITY=0), one `<class>\t<file>`
# row per line in CHANGE_FILES order. Classification is `classify_one_path` itself -- the same
# function class routing used -- so the record can never disagree with the routing that widened
# the run. It records; it never decides.
broad_class_rows() {
  declare -F classify_one_path >/dev/null 2>&1 || return 0
  local f cls
  for f in ${CHANGE_FILES[@]+"${CHANGE_FILES[@]}"}; do
    [ -n "$f" ] || continue
    cls="$(classify_one_path "$f")"
    # The same arms that set SHELL_CLASS_BROAD -- only `infra` under planner
    # authority (CTM_GATE_PLANNER_AUTHORITY unset or != 0), all three when it is 0.
    case "$cls" in
      infra) printf '%s\t%s\n' "$cls" "$f" ;;
      shared-src|other)
        if [ "${CTM_GATE_PLANNER_AUTHORITY:-1}" = "0" ]; then printf '%s\t%s\n' "$cls" "$f"; fi ;;
    esac
  done
}

write_gate_selection_out() {
  local status="${1:-1}"
  [ -n "${GATE_SELECTION_OUT:-}" ] || return 0
  # A --merged-tree supervisor runs no phase itself (the inner gate owns the
  # transcript); it must never overwrite the inner run's record with an empty one.
  [ -z "${MERGED_TREE_REF:-}" ] || return 0

  local verdict mode names_blob rcs_blob secs_blob broad_reasons broad_rules plan_base out tmp sidecar had_plan
  case "$status" in
    0) verdict="PASS" ;;
    3) verdict="INCONCLUSIVE" ;;
    *) verdict="FAIL" ;;
  esac

  names_blob="$(printf '%s\n' ${PHASE_NAMES[@]+"${PHASE_NAMES[@]}"})"
  rcs_blob="$(printf '%s\n' ${PHASE_STATUSES[@]+"${PHASE_STATUSES[@]}"})"
  secs_blob="$(printf '%s\n' ${PHASE_SECONDS[@]+"${PHASE_SECONDS[@]}"})"

  if [ "${PLAN_BROAD_FALLBACK:-0}" = "1" ] || [ "${SHELL_CLASS_BROAD:-0}" = "1" ]; then
    mode="broad"
  elif [ "$(printf '%s ' ${PHASE_NAMES[@]+"${PHASE_NAMES[@]}"})" = "doc-lint " ]; then
    # `docs`: the doc-lint lane is the ONLY phase this run recorded.
    mode="docs"
  else
    mode="narrow"
  fi

  broad_reasons=""
  if [ "${PLAN_BROAD_FALLBACK:-0}" = "1" ]; then broad_reasons="planner: ${PLAN_BROAD_REASONS:-}"; fi
  if [ "${SHELL_CLASS_BROAD:-0}" = "1" ]; then broad_reasons="${broad_reasons:+$broad_reasons
}shell"; fi

  # The per-file half of the same two decisions, as `<rule>\t<file>` lines
  # (an empty file field = the planner named no file, e.g. `declared-sites-invalid`). Each side is
  # read from the SAME source its `broadReasons` entry is: the plan's own `uncertainty[]`, and
  # `classify_one_path` over the very file list the class routing classified.
  broad_rules=""
  if [ "${PLAN_BROAD_FALLBACK:-0}" = "1" ] && [ -n "${PLAN_FILE:-}" ] && [ -f "${PLAN_FILE:-}" ]; then
    broad_rules="$(node -e 'const p = require(process.argv[1]); for (const u of p.uncertainty || []) { if (u.fallback !== "broad") continue; process.stdout.write("planner:" + u.reason + "\t" + (u.file || "") + "\n"); }' "$PLAN_FILE" 2>/dev/null)" || broad_rules=""
  fi
  if [ "${SHELL_CLASS_BROAD:-0}" = "1" ]; then
    local _row _cls _file
    while IFS=$'\t' read -r _cls _file; do
      [ -n "$_cls" ] || continue
      _row="$(printf 'class:%s\t%s' "$_cls" "$_file")"
      broad_rules="${broad_rules:+$broad_rules
}$_row"
    done < <(broad_class_rows)
  fi

  # The plan's own base, as the run resolved it (passed on as --plan-base).
  plan_base=""
  if [ -n "${PLAN_BASE:-}" ]; then
    plan_base="$(git -C "$ROOT" rev-parse --verify "${PLAN_BASE}^{commit}" 2>/dev/null)" || plan_base=""
  fi

  # The persisted plan's obligation identities, verbatim (null when no plan was
  # built), and this run's per-invocation occurrence rows.
  local plan_obligations_json occurrences_tsv obligations_source
  plan_obligations_json="null"
  occurrences_tsv="${GATE_TMP:-}/phase-occurrences.tsv"
  obligations_source="${PLAN_PERSISTED_FILE:-}"
  if [ -z "$obligations_source" ] || [ ! -f "$obligations_source" ]; then obligations_source="${PLAN_FILE:-}"; fi
  if [ "${PLAN_BUILT:-0}" -eq 1 ] && [ -n "$obligations_source" ] && [ -f "$obligations_source" ]; then
    # A legacy plan carries no field: that is the KNOWN-EMPTY identity set, not an unknown.
    plan_obligations_json="$(node -e 'const p=require(process.argv[1]); process.stdout.write(JSON.stringify(p.phaseObligations === undefined ? [] : p.phaseObligations))' "$obligations_source" 2>/dev/null || echo null)"
  fi

  # Did this run have a plan at all? A run that did must always carry the
  # cache-decision map -- the map itself when the evidence walk produced one, else an
  # explicitly present-but-EMPTY object -- so a reader can tell "this gate decided nothing"
  # from "this gate's accounting never ran". A run that built NO plan is the separate case:
  # there was nothing to decide, so the placeholder's null stands (see the report).
  # PLAN_PERSISTED_FILE is set at the same moment PLAN_BUILT flips to 1, and the plan-refusal
  # paths set the path BEFORE the flip, so the path -- never the flag -- is the honest test.
  had_plan=0
  if [ -n "${PLAN_PERSISTED_FILE:-}" ]; then had_plan=1; fi

  out="$GATE_SELECTION_OUT"
  tmp="${out}.tmp.$$"
  # The per-file cache-miss sidecar, beside the record. `--selection-out`
  # without a trailing `.json` still gets the suffix appended, so the two files
  # always sit together. Its own write failure never touches the record.
  # A reader trusts the sidecar ONLY when its `at` equals the record's `at`: the
  # landing runner deletes the record (never the sidecar) before a retrained
  # round, so a leftover sidecar from an earlier round is recognisable, not wrong.
  sidecar="${out%.json}.cache-misses.json"
  mkdir -p "$(dirname "$out")" 2>/dev/null || true
  if ! node -e '
const fs = require("fs");
const path = require("path");
const [dir, verdict, mode, planBase, broadReasons, broadRulesBlob, namesBlob, rcsBlob, secsBlob, planObligationsJson, occurrencesTsv, modulePath, repoRoot, tree, planPath, evidenceValid, hadPlan, sidecarPath, ...invocationDirs] = process.argv.slice(1);
const KNOWN = ["unknown source authority", "undeclared source read", "declared input not found"];

// The sidecar is BOUNDED so a whole-tree run can never write an unbounded file.
// 20,000 rows is ~3 MB at the observed ~150 B/row and sits ~7x above the largest measured
// per-run file count (644,628 covered files over 231 records ~= 2,790/run), so an ordinary
// run loses no row; a run that does has the loss RECORDED (`truncated`/`rowsDropped`), never
// silently dropped.
const CACHE_MISS_ROW_CAP = 20000;

// `<rule>\t<file>` per line, an empty file field meaning "the rule named no file".
const broadRules = broadRulesBlob ? broadRulesBlob.split("\n").filter(Boolean).map((line) => {
  const tab = line.indexOf("\t");
  const rule = tab === -1 ? line : line.slice(0, tab);
  const file = tab === -1 ? "" : line.slice(tab + 1);
  return { rule: rule, file: file ? file : null };
}) : [];

const record = {
  contract: 1,
  // The write time of this record. A consumer placing the gate in a time window reads `at`;
  // a record written before the field existed is dated by the file write time instead.
  // (No apostrophe in this comment: it lives inside the single-quoted node program.)
  at: new Date().toISOString(),
  verdict: verdict,
  mode: mode,
  broadReasons: broadReasons ? broadReasons.split("\n").filter(Boolean) : [],
  broadRules: broadRules,
  planBase: planBase || null,
};
let readable = true;
try { fs.statSync(dir).isDirectory(); } catch (error) { readable = false; }
let logs = [];
if (readable) { try { logs = fs.readdirSync(dir).filter((name) => name.endsWith(".log")).sort(); } catch (error) { readable = false; } }
// Legacy log diagnostics only; file counts come from validated owned receipts.
const uncached = {};
if (readable) {
  for (const name of logs) {
    let text = "";
    try { text = fs.readFileSync(path.join(dir, name), "utf8"); } catch (error) { continue; }
    for (const line of text.split("\n")) {
      const prefix = /^\[(?:test-suite|run-hermetic)\] uncached: /.exec(line);
      if (!prefix) continue;
      const rest = line.slice(prefix[0].length).trim();
      let reason = null;
      for (const known of KNOWN) {
        if (rest.startsWith(known)) { reason = known; break; }
      }
      if (reason === null) {
        const words = rest.split(/\s+/);
        const cut = words.findIndex((word) => word.includes("/"));
        reason = (cut === -1 ? words : words.slice(0, cut)).join(" ").trim();
      }
      if (reason) uncached[reason] = (uncached[reason] || 0) + 1;
    }
  }
}
const names = namesBlob ? namesBlob.split("\n") : [];
const rcs = rcsBlob ? rcsBlob.split("\n") : [];
const secs = secsBlob ? secsBlob.split("\n") : [];
const phases = {};
for (let index = 0; index < names.length; index += 1) {
  const name = names[index];
  if (!name) continue;
  const rc = Number(rcs[index]);
  const seconds = Number(secs[index]);
  // The CPU this phase burned, beside its wall, from the <name>.cpu file
  // run_phase_member writes next to <name>.sec. Those are user+sys seconds from the already-existing
  // phase_cpu_seconds(). A phase with no file (a gate before this change) or an EMPTY one (the parse
  // missed, so the runner wrote nothing) is null -- never 0, which reads as "this phase was free".
  let cpuSeconds = null;
  try {
    const raw = fs.readFileSync(path.join(dir, name + ".cpu"), "utf8").trim();
    if (raw !== "" && Number.isFinite(Number(raw))) cpuSeconds = Number(raw);
  } catch (error) { /* expected: this phase left no cpu file -- its cost is unknown, not zero */ }
  phases[name] = {
    verdict: rc === 0 ? "PASS" : (rc === 3 ? "INCONCLUSIVE" : "FAIL"),
    seconds: Number.isFinite(seconds) ? seconds : null,
    cpu: cpuSeconds,
  };
}
let files = { contract: 2, unit: "logical-file", required: null, covered: null, missing: null, byVerdict: null, cacheDecisions: null, evidence: "unavailable" };
if (evidenceValid === "1") {
  try {
    files = require(modulePath).collectGateFileAccounting({ invocationDirs, repoRoot, tree, planPath: planPath || null });
  } catch (error) { /* Telemetry cannot change the gate verdict. */ }
}
// A run that HAD a plan never reports `cacheDecisions: null`. The walk above supplies the
// map when it could be made; when it could not (an unavailable walk, or one that threw) the field
// is an explicitly present-but-EMPTY object instead, so "this gate decided nothing" and "this
// gate ran no accounting" stay distinguishable. A run with NO plan keeps the placeholder null --
// there was no plan, so there was nothing to decide. Telemetry only: never the verdict.
if (hadPlan === "1" && (files.cacheDecisions === null || files.cacheDecisions === undefined)) {
  files = { ...files, cacheDecisions: {} };
}
record.files = files;
record.selected = files.evidence === "validated" ? files.required : null;
record.cached = files.evidence === "validated" ? files.byVerdict.CACHED : null;
record.executed = null;
record.uncachedEvidence = "legacy-log";
record.uncached = uncached;
record.phases = phases;
// The planner cost this run planned with, persisted with the record instead of being
// returned and dropped. A run with no plan file, or a plan predating the field, records null -- never
// 0, which would read as "planning was free".
let plannerMs = null;
if (planPath) {
  try {
    const parsedPlan = JSON.parse(fs.readFileSync(planPath, "utf8"));
    if (parsedPlan && typeof parsedPlan.plannerMs === "number" && Number.isFinite(parsedPlan.plannerMs)) {
      plannerMs = parsedPlan.plannerMs;
    }
  } catch (error) { /* expected: no readable plan for this run -- the planner cost stays unknown */ }
}
record.plannerMs = plannerMs;
// The obligation identity this run was measured against (null only when no plan was
// built; a legacy plan is the known-empty set) and one row per ACTUAL invocation, in run order.
// An unknown fact stays null -- never 0 and never a fabricated hash.
record.phaseObligations = planObligationsJson && planObligationsJson.trim() && planObligationsJson.trim() !== "null"
  ? JSON.parse(planObligationsJson)
  : null;
record.phaseOccurrences = (() => {
  if (!occurrencesTsv) return [];
  let raw = "";
  try { raw = fs.readFileSync(occurrencesTsv, "utf8"); } catch (error) { /* expected: nothing ran */ return []; }
  return raw.split("\n").filter(Boolean).map((line) => {
    const [name, verdictText, seconds, resolved, dflt, executed, overridden] = line.split("\t");
    const asHash = (value) => (/^[0-9a-f]{64}$/.test(value || "") ? value : null);
    return {
      name, verdict: verdictText,
      seconds: /^\d+$/.test(seconds || "") ? Number(seconds) : null,
      resolvedCommandSha256: asHash(resolved),
      defaultCommandSha256: asHash(dflt),
      executedCommandSha256: asHash(executed),
      overridden: overridden === "true" ? true : overridden === "false" ? false : null,
    };
  });
})();
// The per-file cache-miss reason for every gate, in a sidecar beside the
// record so cache-miss causes can be answered from records. BEST EFFORT: an unavailable or
// throwing walk is written as `rows: []` with a short `error`, and a sidecar
// write that fails is swallowed -- the record on stdout stays byte-identical.
// This write is UNCONDITIONAL (every run that writes a record inherits its
// sidecar), the row list is BOUNDED by CACHE_MISS_ROW_CAP, and an overflow is
// RECORDED (`truncated`/`rowsDropped`) rather than silently shortening the array.
if (sidecarPath) {
  let rows = [];
  let sidecarError = null;
  if (files.evidence === "validated") {
    try {
      rows = require(modulePath).collectGateCacheMissRows({ invocationDirs, repoRoot, tree, planPath: planPath || null }).rows;
    } catch (error) {
      rows = [];
      sidecarError = "cache-miss collection failed";
    }
  } else {
    sidecarError = "gate file accounting unavailable";
  }
  // Each row is [file, reason, digest]. `file` is the repo-root-RELATIVE identity, so the owning
  // root of the file (the corpus/project it belongs to -- the grouping cache-miss reports use) is its
  // first path segment; the identity is never a bare basename, so the root is always carried.
  const truncated = rows.length > CACHE_MISS_ROW_CAP;
  const keptRows = truncated ? rows.slice(0, CACHE_MISS_ROW_CAP) : rows;
  const sidecar = {
    contract: 1,
    // The SAME write time as the record: a consumer placing the gate in a time window
    // reads one clock, not two.
    at: record.at,
    tree: /^[0-9a-f]{40}$/.test(tree || "") ? tree : null,
    columns: ["file", "reason", "digest"],
    rows: keptRows,
    // Bounded-size provenance: `rowsLimit` is the cap this writer kept, `rowsDropped` how many
    // rows the walk produced beyond it (0 on every run that fits), `truncated` the same fact as
    // a boolean so a reader does not have to infer it from a non-zero count.
    rowsLimit: CACHE_MISS_ROW_CAP,
    rowsDropped: rows.length - keptRows.length,
    truncated: truncated,
    error: sidecarError,
  };
  try {
    const sidecarTmp = sidecarPath + ".tmp." + process.pid;
    fs.writeFileSync(sidecarTmp, JSON.stringify(sidecar) + "\n", { mode: 0o600 });
    fs.renameSync(sidecarTmp, sidecarPath);
  } catch (error) { /* expected: telemetry cannot change the gate verdict */ }
}
process.stdout.write(JSON.stringify(record) + "\n");
' "$GATE_TMP" "$verdict" "$mode" "$plan_base" "$broad_reasons" "$broad_rules" "$names_blob" "$rcs_blob" "$secs_blob" "$plan_obligations_json" "$occurrences_tsv" "$SCRIPT_ROOT/tools/test-gate-coverage.js" "$ROOT" "${NODE_GATE_TREE:-}" "${PLAN_PERSISTED_FILE:-}" "${NODE_EVIDENCE_VALID:-0}" "$had_plan" "$sidecar" ${NODE_INVOCATION_DIRS[@]+"${NODE_INVOCATION_DIRS[@]}"} > "$tmp" 2>/dev/null; then
    rm -f "$tmp"
    return 1
  fi
  mv -f "$tmp" "$out" 2>/dev/null || { rm -f "$tmp"; return 1; }
  return 0
}

MODE_FAST=0
MODE_COMMIT=0
MODE_CHANGED=0
MODE_STAGED_SNAPSHOT=0
MODE_FULL=0
MODE_SLOW=0
# Certification prerequisite: the opt-in that gives --full a durable required Node inventory. 0 keeps
# every other mode byte-identical to today.
CERTIFICATION_BASELINE=0
# Certification prerequisite: the durable FINAL RECORD switch. A --certification-baseline run
# records per-phase command provenance for EVERY phase it executes (not only a planned lint
# obligation) and publishes one immutable final.json inside its own node-evidence directory.
# 0 everywhere else, so every other mode keeps its existing provenance and stdout byte-for-byte.
GATE_RECEIPT_PROVENANCE=0
# The exact commit the baseline inventory is bound to. Resolved once from HEAD (never a ref
# mutation, never a checkout) and handed to the planner as --target.
PLAN_TARGET_OID=""
MERGED_TREE_REF=""
NO_LOCK=0
PHASES_FILE=""
ROOT_OVERRIDE=""
# --selection-out: where to
# write this run's one-line self-description. Empty = today's behaviour exactly:
# no file is written and no phase transcript is teed (see stream_phase_output).
GATE_SELECTION_OUT=""
# `--plan-base`: the selection
# base for `--commit --staged-snapshot`. Empty = today's behaviour exactly (HEAD~1,
# the snapshot's first parent). When set it names the TARGET side (e.g. main, or the
# train's LAND_BASE), so an author's merge-of-main commit -- or an ff train of that
# merge tip -- selects the BRANCH's net delta instead of main's (measured: branch
# coverage 0/4..7/9 with HEAD~1, and a broad fallback on top of it).
PLAN_BASE_OVERRIDE=""
# The resolved commit sha of PLAN_BASE_OVERRIDE, empty until --plan-base is validated
# (proof the flag resolved AND is an ancestor of HEAD). The three selection sites below
# read this, never the raw argument, so the printed value and the diffed value are the
# same object.
PLAN_BASE_REV=""
# The `--full` RANGE base. Set iff MODE_FULL=1 and `--plan-base` resolved to
# a commit; the three range phases (one of which is privacy) judge
# `FULL_RANGE_BASE..HEAD` exactly as commit mode judges `--plan-base..HEAD`. Empty under
# --full means the caller named no base, and the gate then registers none of the three (one
# printed line, never a silent pass on an empty HEAD..HEAD range). Under --commit this
# stays empty and the three phases keep their existing commit-mode inputs, byte for byte.
FULL_RANGE_BASE=""
# The phases that stay OUT of --full, each with the
# reason it is already covered there. tests/gate-full-superset.test.js reads this variable
# and accepts one of these names in place of a full-aware guard. Nothing here is a switch:
# the value is read only by that test, never by this script.
FULL_MODE_EXEMPT="ctm-changed:subsumed-by-ctm-full memda-changed:subsumed-by-memda-full ctm-unit:subsumed-by-ctm-full memda-unit:subsumed-by-memda-full *-selected:subsumed-by-full-tiers ctm-render-edited:nightly-browser-release phase-obligations:commit-plan-only file-size-advisory:never-fails"
# Caller-named canonical base for durable Node evidence. Empty means the
# ordinary ROOT/tests/.results destination; never an environment switch.
EVIDENCE_ROOT_OVERRIDE=""
# The one opt-out for the green-result cache; default ON.
NO_CACHE=0
# A PRIOR run's node-evidence root to resume every full-suite phase from.
# Empty means "no resume" -- every phase runs its whole inventory, exactly as before.
RESUME_FROM_ROOT=""
# --fail-fast stops the gate at the first
# phase whose terminal status is a real FAIL (rc ∉ {0,3}), kills that group's
# still-running siblings, and records every later group's phases NOT-RUN. Default
# OFF and CLI-only (never an environment switch): the developer commit hook and the
# box gate keep the full failure inventory; committed landing policy opts in.
FAIL_FAST=0
# 1 once a terminal FAIL has cut the run. Every later group call site reads this.
FAIL_FAST_TRIPPED=0
# The phase name whose terminal FAIL tripped the cut. It names the reason every
# phase skipped by the cut carries ("fail-fast after <cause> FAILED").
FAIL_FAST_CAUSE=""
# Gate overlap: CTM_GATE_OVERLAP_GROUPS, default ON (0 restores the strict sequence; see the
# resolution below). G0 (lint) and G1 (release-contracts / test-substrate / create-memda-unit /
# shared) produce no input for the node lanes that follow, so with this on the gate LAUNCHES each
# group at its build site and JOINTS it later, in its canonical transcript position (see
# overlap_launch_group below). A run with the flag at 0 -- and every --fail-fast run, whose whole
# point is to stop at the first FAIL -- keeps the strict group sequence, byte for byte. Read the same
# way the other environment switches in this file are (`${VAR:-default}`), never through a helper.
# Resolved AFTER the argument loop below: --fail-fast turns it off.
GATE_OVERLAP=1
# A landing whose own gate skipped
# the release-contracts phase can leave main red: --print-phases is the read-only selection seam its
# regression test drives. After class routing and every widening rule have run it
# prints the effective phase list (the exact predicate phase_selected() applies) and
# exits 0 before a single phase runs. Requires --commit -- the only mode with class
# routing; --fast/--full select every phase by design.
PRINT_PHASES=0
# Culprit phase bisect: --only-phase <name> runs exactly ONE phase. Its consumer is
# packages/ctm/lib/landing/phase-bisect.js#probeCommand, which runs one phase per candidate
# commit in a scratch worktree to name the commit that introduced a red phase. The incident that
# records the gap: before this flag every bisect ended `unrunnable`. Empty = today exactly.
ONLY_PHASE=""
# The names --only-phase accepts: every phase IDENTITY this gate can report -- the `<GROUP>_ARGS+=(`
# set, the render lanes, the `<project>-selected` planner lanes, and the fixed steps (deps,
# phase-obligations, context-budget). A name outside this set is a usage error, so a typo is never a
# silent "ran nothing" a caller would read as a PASS.
KNOWN_PHASES="context-budget create-memda-selected create-memda-unit ctm-changed ctm-full ctm-lint ctm-render-edited ctm-render-selected ctm-render-smoke ctm-render-smoke-curated ctm-render-smoke-image ctm-selected ctm-unit deps derived-fresh doc-lint file-size-advisory installer-selected model-facts-lint model-roles-lint oss-lint phase-obligations planned privacy release-contracts root-full root-selected shared shared-copy-parity-lint shared-storage-selected split-check test-substrate memda-changed memda-full memda-lint memda-unit memda-selected"

while [ $# -gt 0 ]; do
  case "$1" in
    --fast) MODE_FAST=1; shift ;;
    --commit) MODE_COMMIT=1; MODE_CHANGED=1; shift ;;
    --staged-snapshot) MODE_STAGED_SNAPSHOT=1; shift ;;
    --fail-fast) FAIL_FAST=1; shift ;;
    --changed) MODE_CHANGED=1; shift ;;
    --full) MODE_FULL=1; shift ;;
    --slow) MODE_SLOW=1; shift ;;
    --certification-baseline) CERTIFICATION_BASELINE=1; shift ;;
    --no-lock) NO_LOCK=1; shift ;;
    --no-cache) NO_CACHE=1; shift ;;
    # Resume a displaced release-mode Node phase from a PRIOR run's node-evidence
    # root. Each phase whose prior receipt validates is handed to its runner with
    # --resume-from; a phase with no matching prior receipt runs normally.
    --resume-from)
      RESUME_FROM_ROOT="${2:-}"
      if [ -z "$RESUME_FROM_ROOT" ]; then
        echo "[test-gate] --resume-from requires a <dir> argument" >&2
        exit 2
      fi
      if [ ! -d "$RESUME_FROM_ROOT" ]; then
        echo "[test-gate] --resume-from <dir> is not a directory: $RESUME_FROM_ROOT" >&2
        exit 2
      fi
      # Canonicalize once, so the reaper below can tell this root apart from
      # its own candidates by identity rather than by spelling.
      if ! RESUME_FROM_ROOT="$(cd "$RESUME_FROM_ROOT" 2>/dev/null && pwd -P)" || [ -z "$RESUME_FROM_ROOT" ]; then
        echo "[test-gate] --resume-from <dir> is not a usable directory: ${2:-}" >&2
        exit 2
      fi
      shift 2
      ;;
    --print-phases) PRINT_PHASES=1; shift ;;
    --root)
      ROOT_OVERRIDE="${2:-}"
      if [ -z "$ROOT_OVERRIDE" ]; then
        echo "[test-gate] --root requires a <dir> argument" >&2
        exit 2
      fi
      shift 2
      ;;
    --evidence-root)
      EVIDENCE_ROOT_OVERRIDE="${2:-}"
      if [ -z "$EVIDENCE_ROOT_OVERRIDE" ]; then
        echo "[test-gate] --evidence-root requires a <dir> argument" >&2
        exit 2
      fi
      shift 2
      ;;
    --phases-file)
      PHASES_FILE="${2:-}"
      if [ -z "$PHASES_FILE" ]; then
        echo "[test-gate] --phases-file requires a <path> argument" >&2
        exit 2
      fi
      shift 2
      ;;
    --merged-tree)
      MERGED_TREE_REF="${2:-}"
      if [ -z "$MERGED_TREE_REF" ]; then
        echo "[test-gate] --merged-tree requires a <ref> argument" >&2
        exit 2
      fi
      shift 2
      ;;
    --selection-out)
      GATE_SELECTION_OUT="${2:-}"
      if [ -z "$GATE_SELECTION_OUT" ]; then
        echo "[test-gate] --selection-out requires a <file> argument" >&2
        exit 2
      fi
      shift 2
      ;;
    --plan-base)
      PLAN_BASE_OVERRIDE="${2:-}"
      if [ -z "$PLAN_BASE_OVERRIDE" ]; then
        echo "[test-gate] --plan-base requires a <rev> argument" >&2
        exit 2
      fi
      shift 2
      ;;
    --only-phase)
      ONLY_PHASE="${2:-}"
      if [ -z "$ONLY_PHASE" ]; then
        echo "[test-gate] --only-phase requires a <name> argument" >&2
        exit 2
      fi
      shift 2
      ;;
    *)
      echo "[test-gate] unknown argument: $1" >&2
      echo "[test-gate] usage: tools/test-gate.sh [--commit] [--fast] [--changed] [--full] [--slow] [--fail-fast] [--only-phase <name>] [--merged-tree <ref>] [--root <dir>] [--evidence-root <dir>] [--no-lock] [--no-cache] [--resume-from <dir>] [--phases-file <path>] [--selection-out <file>] [--plan-base <rev>] [--print-phases] [--certification-baseline]" >&2
      exit 2
      ;;
  esac
done

# --only-phase: the name must be one the gate can actually schedule. An unknown name is a
# usage error (exit 2) carrying the usage line -- the exact shape phase-bisect.js#isGateUsageError
# reads as "the gate cannot run this phase", never as "the phase is red".
if [ -n "$ONLY_PHASE" ]; then
  case " $KNOWN_PHASES " in
    *" $ONLY_PHASE "*) ;;
    *)
      echo "[test-gate] --only-phase: unknown phase '$ONLY_PHASE'" >&2
      echo "[test-gate] usage: tools/test-gate.sh --only-phase <name> (one of: $KNOWN_PHASES)" >&2
      exit 2
      ;;
  esac
fi

# --only-phase: the ONE other place the selector is read. `phase_selected()` is the primary
# seam, but a handful of phases never consult it -- the whole-tree G0 lints,
# split-check, the render lanes and context-budget read MODE_FULL/MODE_COMMIT/CHANGE_FILES
# directly -- so each of their own guards names this helper. Defined before every guard that uses it.
# --only-phase: with no argument this means "only when NO phase is selected" -- the
# OSS-routing probe at its one bare call site must not run when the caller restricted the run to a
# named phase. `"${1:-}"` keeps that tuple-safe under `set -u`; every named caller is unchanged.
phase_enabled() { [ -z "$ONLY_PHASE" ] || [ "$ONLY_PHASE" = "${1:-}" ]; }

# --plan-base retargets the commit lane's plan/changed/render selection
# base; anywhere else it can only be a mistake, so it is a usage error rather than a
# silent no-op that would leave the caller believing the base was honoured.
# --full names the
# base of its own range phases, so it is legal there too. --fast/--slow still refuse it.
if [ -n "$PLAN_BASE_OVERRIDE" ] && [ "$MODE_COMMIT" -ne 1 ] && [ "$MODE_FULL" -ne 1 ]; then
  echo "[test-gate] --plan-base requires --commit or --full" >&2
  exit 2
fi

# The selection seam has nothing to say outside --commit: phase_selected() is a
# no-op pass in --fast/--full, so "the selected phase list" would just be the
# whole DAG and would read as a routing verdict it never computed.
# --full is the exception. Its phase list is not a routing verdict at all --
# it is the FIXED full-mode membership, three whole-project tiers plus a
# workspace package's suite where the layout declares it -- so the seam can report the
# exact list the G2 block builds, from the same predicate, before any phase runs.
if [ "$PRINT_PHASES" -eq 1 ] && [ "$MODE_COMMIT" -ne 1 ] && [ "$MODE_FULL" -ne 1 ]; then
  echo "[test-gate] --print-phases requires --commit or --full" >&2
  exit 2
fi

# Certification prerequisite: --certification-baseline is a narrow opt-in, and every misuse is a
# usage error (exit 2) rather than a silent no-op -- a caller who asked for a durable
# certification-baseline inventory must never be handed an ordinary plan-less full run, and a
# caller who asked for a diff-scoped lane must never be handed a whole-tree inventory.
# An explicit --evidence-root is required because the plan, its receipts and the reconciliation
# report must outlive the checkout: a baseline bound to transient local scratch is not evidence.
if [ "$CERTIFICATION_BASELINE" -eq 1 ]; then
  if [ "$MODE_FULL" -ne 1 ]; then
    echo "[test-gate] --certification-baseline requires --full" >&2
    exit 2
  fi
  if [ "$MODE_COMMIT" -eq 1 ] || [ "$MODE_FAST" -eq 1 ] || [ "$MODE_CHANGED" -eq 1 ] || [ "$MODE_SLOW" -eq 1 ]; then
    echo "[test-gate] --certification-baseline is legal only as --full alone (no --commit/--fast/--changed/--slow)" >&2
    exit 2
  fi
  if [ -n "$MERGED_TREE_REF" ]; then
    echo "[test-gate] --certification-baseline cannot run against --merged-tree <ref>: the inventory binds the checked-out commit" >&2
    exit 2
  fi
  if [ "$PRINT_PHASES" -eq 1 ]; then
    echo "[test-gate] --certification-baseline cannot be combined with --print-phases" >&2
    exit 2
  fi
  if [ -z "$EVIDENCE_ROOT_OVERRIDE" ]; then
    echo "[test-gate] --certification-baseline requires an explicit --evidence-root <dir>" >&2
    exit 2
  fi
fi

# Keep this as runner-owned argv, never as an environment switch.  Slot-wrapper
# options must precede its `--`; project-runner options belong to that runner.
RUNNER_CACHE_SUFFIX=""
if [ "$NO_CACHE" -eq 1 ]; then RUNNER_CACHE_SUFFIX=" --no-cache"; fi

# --root lets a caller whose OWN repo predates --root/routing
# (e.g. a staged snapshot of an older test-gate.sh) still be pointed at a newer
# gate's phase/routing logic while operating on that snapshot's tree. Every
# phase below already derives paths from "$ROOT/...", never from $0 directly.
if [ -n "$ROOT_OVERRIDE" ]; then
  ROOT="$(cd "$ROOT_OVERRIDE" && pwd -P)"
else
  ROOT="$(cd "$ROOT" && pwd -P)"
fi

# Resolve `--plan-base <rev>` exactly once, here, where $ROOT is
# final (--root may have redirected the tree), and refuse a rev that is not an
# ancestor of HEAD. The plan diffs `<base>...HEAD`, so a non-ancestor base measures
# an unrelated side of history (or, when base is `HEAD` inside a snapshot worktree,
# an empty delta) instead of the delta the caller asked for.
#
# Under
# --full the base is the RANGE base for privacy/export-layout/parity-ev1-core-alone, and the
# gate asks only that it RESOLVE to a commit -- the nightly's own base is chosen to be an
# ancestor of the pinned tip, but a caller's arbitrary rev is not second-guessed here. The
# commit-mode arm below is unchanged (same resolve, same ancestor proof, same message), and
# `--commit --full` (an anti-goal hybrid) keeps the commit-mode proof because the plan
# base is what the plan itself diffs.
if [ -n "$PLAN_BASE_OVERRIDE" ]; then
  PLAN_BASE_REV="$(git -C "$ROOT" rev-parse --verify "${PLAN_BASE_OVERRIDE}^{commit}" 2>/dev/null)" || PLAN_BASE_REV=""
  if [ -z "$PLAN_BASE_REV" ] || { [ "$MODE_COMMIT" -eq 1 ] && ! git -C "$ROOT" merge-base --is-ancestor "$PLAN_BASE_REV" HEAD; }; then
    echo "[test-gate] --plan-base $PLAN_BASE_OVERRIDE is not an ancestor of HEAD" >&2
    exit 2
  fi
  echo "[test-gate] plan base: $(git -C "$ROOT" rev-parse --short "$PLAN_BASE_REV") (--plan-base)"
  # The full-mode range base (`FULL_RANGE_BASE`): a resolved sha, never the raw argument.
  if [ "$MODE_FULL" -eq 1 ]; then FULL_RANGE_BASE="$PLAN_BASE_REV"; fi
fi

# --full with no base registers NONE of the three range
# phases and says so exactly once. A guessed base (HEAD~1) would be a silent narrowing of the
# check, and failing outright would break every interactive `--full` today, so the gate
# prints one honest line instead. A resolved base never prints it.
if [ "$MODE_FULL" -eq 1 ] && [ -z "$FULL_RANGE_BASE" ]; then
  echo "[test-gate] full: range checks not run (no --plan-base): privacy"
fi

# Resolve an explicit --evidence-root ONCE, through its own
# canonical/private-directory owner, BEFORE broker registration and before any
# phase. An unusable destination (missing value already exited 2 above; a
# relative path, a file, a symlink leaf, a foreign owner or a non-0700
# directory here) is INCONCLUSIVE (exit 3) with nothing started and no target
# mutation. On success EVIDENCE_ROOT_OVERRIDE holds the CANONICAL path every
# later consumer (plan persistence, the node-evidence base) derives from.
if [ -n "$EVIDENCE_ROOT_OVERRIDE" ]; then
  EVIDENCE_ROOT_EXPLICIT="$EVIDENCE_ROOT_OVERRIDE"
  EVIDENCE_ROOT_CANONICAL="$(node "$SCRIPT_ROOT/tools/test-gate-coverage.js" prepare-evidence-root --directory "$EVIDENCE_ROOT_EXPLICIT" 2>/dev/null)" || EVIDENCE_ROOT_CANONICAL=""
  if [ -z "$EVIDENCE_ROOT_CANONICAL" ]; then
    write_gate_selection_out 3 || true
    emit_inconclusive_verdict "evidence-root unusable: $EVIDENCE_ROOT_EXPLICIT is not a canonical private directory"
    exit 3
  fi
  EVIDENCE_ROOT_OVERRIDE="$EVIDENCE_ROOT_CANONICAL"
fi

# ONE family id per gate RUN, set here (if the caller has not pinned one) and inherited
# by every phase through the registered broker context below. The broker stamps it on every slot
# request, so a phase that waits behind a SIBLING phase of the SAME run (another tenant, same family)
# is a LOCAL wait that restarts its admission clock instead of exhausting the 120 s budget
# (tools/test-slot-broker/init/02.js#_acquireGlobal; tools/test-broker-context.js#familyOf). This is what
# makes CTM_GATE_OVERLAP_GROUPS default-ON safe. A nested gate from a fixture world gets its own
# env and so its own family (tests/helpers/gate-native-counter-fixture.js does not forward this key).
CTM_TEST_SLOT_FAMILY="${CTM_TEST_SLOT_FAMILY:-gate-$$-$GATE_STARTED_AT_MS}"
export CTM_TEST_SLOT_FAMILY
# The per-run ADMISSION-WAIT log
# every slot requester appends to (tools/test-slot-broker/admission-log.js). One JSON line per
# acquisition -- {"phase":…,"waitedMs":…} -- written in a single O_APPEND write, so phase rows can
# report how long the phase SAT WAITING for a slot instead of only how long it ran. Gated on this
# variable being set: outside a gate the writer is inert, so nothing else changes. Guarded by a
# non-empty GATE_TMP for the same reason CTM_HOST_PRECONDITION_DIR is (mktemp may have failed).
if [ -n "$GATE_TMP" ]; then
  export CTM_GATE_ADMISSION_LOG="$GATE_TMP/admission-wait.jsonl"
fi
# These fatal paths happen BEFORE the EXIT trap is installed, so the
# --selection-out record is written inline; `|| true` keeps the exit status unchanged.
if [ ! -f "$SCRIPT_ROOT/tools/test-broker-context.js" ]; then write_gate_selection_out 1 || true; emit_fatal_verdict "missing broker context bootstrap"; exit 1; else
  CTM_TEST_BROKER_CONTEXT="$(node "$SCRIPT_ROOT/tools/test-broker-context.js" register --cwd "$ROOT" --tested-worktree "$ROOT" --owner-pid "$$" --owner-ppid "$PPID")" || { write_gate_selection_out 1 || true; emit_fatal_verdict "could not register broker context"; exit 1; }
  export CTM_TEST_BROKER_CONTEXT
  CTM_TEST_BROKER_DIR="$(node -e 'process.stdout.write(JSON.parse(process.env.CTM_TEST_BROKER_CONTEXT).brokerDir)')" || { write_gate_selection_out 1 || true; exit 1; }
  export CTM_TEST_BROKER_DIR CTM_TEST_BROKER_PROTOCOL_VERSION=2
fi

# Test-only phase-command override hook (no new env flags): sourcing this
# optional file lets a test fixture replace any
# phase's real command (project installs, real test tiers) with a fast stub
# by setting PHASE_CMD_<phase-name-with-dashes-as-underscores> variables.
# Never sourced outside an explicit --phases-file argument.
if [ -n "$PHASES_FILE" ]; then
  if [ ! -f "$PHASES_FILE" ]; then
    echo "[test-gate] --phases-file not found: $PHASES_FILE" >&2
    exit 2
  fi
  # shellcheck disable=SC1090
  source "$PHASES_FILE"
fi

# Gate overlap: resolve the group-overlap switch HERE -- after the argument loop (so an
# explicit --fail-fast is known) and after --phases-file (so a harness can turn it off the same
# way it stubs a phase command). `GATE_OVERLAP` is declared with the other flags above; `0` in
# CTM_GATE_OVERLAP_GROUPS restores today's strict group sequence byte for byte, and a
# diagnostic --fail-fast run is always sequential: a run whose whole point is to stop at the
# first FAIL must not have later groups already running behind it.
# DEFAULT ON. It was once OFF for this reason: with the overlap on, a
# later group's phase was launched while earlier groups still held the gate's slot reservation, and a
# phase that could not be admitted within the 120 s admission budget ended INCONCLUSIVE (observed in
# tests-integration's early-verdict fixture: LOGICAL_EXHAUSTED with the delegated slots held by
# sibling phases). That cause is FIXED by the sibling-family rule: every request from this run carries CTM_TEST_SLOT_FAMILY
# and the broker now treats a wait behind a SIBLING phase (another tenant, same family) as a LOCAL wait
# that restarts the admission clock instead of consuming it (tools/test-slot-broker/init/02.js), so a
# sibling wait ends when the sibling releases and never times out. `0` in CTM_GATE_OVERLAP_GROUPS
# restores today's strict sequence byte for byte.
case "${CTM_GATE_OVERLAP_GROUPS:-1}" in
  1) GATE_OVERLAP=1 ;;
  *) GATE_OVERLAP=0 ;;
esac
if [ "$FAIL_FAST" -eq 1 ]; then GATE_OVERLAP=0; fi

# Deferred joins: resolve the join-deferral switch in the same place, for the same
# reason. The scheduler above launches a group at its build site; deferral moves the JOIN of G1/G2/G3
# from a few lines after each launch to the single canonical flush, so every group that is built
# starts immediately and the three node groups run against each other instead of in lock step.
# `0` in CTM_GATE_DEFER_JOINS restores yesterday's immediate join (the plain overlap shape) and is the
# opt-out; the default is ON. Deferral is a property OF the scheduler, so it is forced off
# whenever the scheduler is off (`CTM_GATE_OVERLAP_GROUPS=0`, `--fail-fast`): with no launched
# group there is nothing to defer, and those two runs must stay byte-identical to the strict
# sequence they always were. See overlap_defer_join / overlap_join_deferred_groups below.
GATE_DEFER_JOINS=1
case "${CTM_GATE_DEFER_JOINS:-1}" in
  1) GATE_DEFER_JOINS=1 ;;
  *) GATE_DEFER_JOINS=0 ;;
esac
[ "$GATE_OVERLAP" -eq 1 ] || GATE_DEFER_JOINS=0
if [ "$FAIL_FAST" -eq 1 ]; then GATE_DEFER_JOINS=0; fi

# --- run record: start, early FAIL marker, finish ---
# Every invocation that gets this far owns one durable record under
# ${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda/gate-runs/<runId>/ -- NEVER inside
# $GATE_TMP, which gate_cleanup removes on exit -- so a watcher can read a phase's
# verdict while the commit gate keeps collecting the full failure set. macOS
# runs /bin/bash 3.2 here (no associative arrays, no `wait -n`), so every rule lives
# in tools/gate-run-record.js and these are call sites only. The record is ADVISORY:
# any error is one `[test-gate] run-record: <code>` line on stderr from that script
# and never changes this gate's exit code or verdict.
GATE_MODE="fast"
if [ "$MODE_COMMIT" -eq 1 ]; then
  GATE_MODE="commit"
elif [ "$MODE_FULL" -eq 1 ]; then
  GATE_MODE="full"
fi
GATE_RUN_ID=""
GATE_RUN_DIR=""
GATE_RUN_JSON=""
# Lint flow: WHERE this run belongs and WHICH BRANCH it is a run of.
#
# The ORIGINATING worktree. Under --staged-snapshot the gate is pointed at the hook's throwaway
# snapshot commit via --root, so $ROOT is NOT the tree the developer is working in; the tree that
# TRIGGERED the commit is the one tools/test-broker-hook-bootstrap.sh registered the broker context
# from (test-broker-context.js `register --cwd "$WT_ROOT"` -> context.originWorktree, exported as
# CTM_TEST_BROKER_CONTEXT), and the broker registration below hands that inherited record straight
# back (test-broker-context.js inheritedContext()), so its originWorktree is the origin here. A
# DIRECT invocation (box gate, /ctm-dev, a bare terminal) has no such context and then $ROOT IS the
# tree under test.
#
# The BRANCH. The snapshot is a detached worktree, so its own `rev-parse --abbrev-ref HEAD` is the
# literal `HEAD` -- every hook run would group under one bogus branch, which is exactly what the
# record's "runs-until-first-PASS per branch" measurement must not do. The originating checkout's
# branch is the branch this run is a run of, so it is read first (the broker context carries no
# branch field of its own: test-broker-context.js names the worktree, not its HEAD).
#
# Both halves are functions so they can be driven for real (packages/ctm/tests-integration
# /gate-base-red.test.js lifts the hook's own functions the same way) and both are ADVISORY: an
# unreadable path, a tree without git and a detached HEAD all end up as the empty string, which the
# record stores as null. Nothing here can change this gate's exit code or verdict.
gate_run_origin_worktree() {
  [ -n "${CTM_TEST_BROKER_CONTEXT:-}" ] || return 0
  node -e 'try { const w = JSON.parse(process.argv[1]).originWorktree; process.stdout.write(typeof w === "string" ? w : ""); } catch (error) { /* no parse: no originating worktree, the caller falls back to ROOT */ }' "$CTM_TEST_BROKER_CONTEXT" 2>/dev/null || true
}
# The branch of the originating checkout when there is one, else of $ROOT. A literal `HEAD`
# (detached) is passed as EMPTY, so the record stores null: "no branch could be named" is never
# spelled as a branch called HEAD, and a detached origin falls through to the tree under test (itself
# detached in a snapshot run, i.e. null -- the honest answer).
gate_run_branch() {
  local origin="${1:-}" branch=""
  if [ -n "$origin" ]; then
    branch="$(git -C "$origin" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
    if [ "$branch" = "HEAD" ]; then branch=""; fi
  fi
  if [ -z "$branch" ]; then
    branch="$(git -C "${ROOT:-.}" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
    if [ "$branch" = "HEAD" ]; then branch=""; fi
  fi
  printf '%s' "$branch"
}
GATE_RUN_ORIGIN_WORKTREE="$(gate_run_origin_worktree)"
GATE_RUN_WORKTREE="${GATE_RUN_ORIGIN_WORKTREE:-$ROOT}"
GATE_RUN_BRANCH="$(gate_run_branch "$GATE_RUN_ORIGIN_WORKTREE")"
if [ -f "$SCRIPT_ROOT/tools/gate-run-record.js" ]; then
  # stderr stays the gate's stderr: a record failure is one `[test-gate] run-record: <code>`
  # line (advisory), and `|| true` is what keeps it out of this gate's exit code.
  # --branch/--head-sha/--plan-base name the SAME objects the run selected and gated with
  # (PLAN_BASE_REV is the resolved --plan-base sha, empty unless the caller passed one), so a reader
  # can place this record without guessing. An unresolvable value is empty and stores null.
  GATE_RUN_JSON="$(node "$SCRIPT_ROOT/tools/gate-run-record.js" start --mode "$GATE_MODE" \
    --gate-tmp "$GATE_TMP" --pid $$ \
    --branch "$GATE_RUN_BRANCH" \
    --head-sha "$(git -C "$ROOT" rev-parse HEAD 2>/dev/null)" \
    --plan-base "${PLAN_BASE_REV:-}" \
    --worktree "$GATE_RUN_WORKTREE" || true)"
fi
# bash 3.2: no `node -p` object destructuring over an argument, so one tiny parse
# per field. An unparsable record leaves GATE_RUN_DIR empty and the run simply has
# no record (exactly today's behaviour plus nothing).
if [ -n "$GATE_RUN_JSON" ]; then
  # One parse produces both fields -- runId on the first line, runDir as
  # the rest. An unparsable record writes nothing, so both stay empty (exactly
  # today's behaviour plus nothing).
  _gate_run_parsed="$(node -e 'try { const j = JSON.parse(process.argv[1]) || {}; process.stdout.write(String(j.runId || "") + "\n" + String(j.runDir || "")); } catch (error) { /* no parse: no run id/dir */ }' "$GATE_RUN_JSON" 2>/dev/null || true)"
  GATE_RUN_ID="${_gate_run_parsed%%$'\n'*}"
  GATE_RUN_DIR="${_gate_run_parsed#*$'\n'}"
  if [ "$_gate_run_parsed" = "" ]; then GATE_RUN_ID=""; GATE_RUN_DIR=""; fi
fi
if [ -n "$GATE_RUN_DIR" ]; then
  echo "[test-gate] run $GATE_RUN_JSON"
fi

# The FIRST phase whose rc is a terminal FAIL publishes failing.json and prints
# one line. The predicate is the fail-fast poll loop's, verbatim: rc ∉ {"",0,3}. A
# phase killed by fail-fast carries its .failfast marker and is NOT a terminal FAIL,
# so it must never publish. Called from run_phase_member, i.e. from a
# background subshell whose stdout is this gate's stdout -- hence the line appears
# while the group is still running.
gate_mark_failing() {
  local name="$1" rc="$2" out=""
  [ -n "${GATE_RUN_DIR:-}" ] || return 0
  out="$(node "$SCRIPT_ROOT/tools/gate-run-record.js" failing --run-dir "$GATE_RUN_DIR" --run-id "$GATE_RUN_ID" --phase "$name" --rc "$rc" --log "$GATE_TMP/$name.log" || true)"
  case "$out" in
    *'"written":true'*)
      echo "[test-gate] failing: phase=$name rc=$rc at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      # Gate overlap: the EARLY NOTICE. This runs in the member's own subshell the
      # moment its rc receipt exists, so a lint phase that fails in the first minutes is
      # named on stdout (and in the run record the background-gate watcher polls) minutes
      # before the gate's final summary -- otherwise a long commit
      # gate whose lint phases failed early says so only at the end.
      # Collect-all is unchanged: the remaining phases still run. Under --fail-fast the
      # sentence is the true one (the cut stops the rest).
      if [ "${FAIL_FAST:-0}" -eq 1 ]; then
        echo "[test-gate] EARLY FAIL: $name failed; verdict will be FAIL; --fail-fast stops the remaining phases"
      else
        echo "[test-gate] EARLY FAIL: $name failed; verdict will be FAIL; remaining phases continue to collect all failures"
      fi
      ;;
  esac
  return 0
}

# Every phase whose .rc satisfies the terminal-FAIL predicate above, in rc-file mtime order.
# Fills GATE_FAILED_PHASES (bash 3.2: no associative arrays, so an indexed array).
gate_collect_failed_phases() {
  local file name rc
  GATE_FAILED_PHASES=()
  # `ls -tr` (oldest first); the here-document keeps this loop in the current shell,
  # so the array it fills survives. GATE_TMP paths never contain a newline.
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    name="${file##*/}"
    name="${name%.rc}"
    rc="$(cat "$file" 2>/dev/null || true)"
    case "$rc" in
      ""|0|3) ;;
      *) GATE_FAILED_PHASES+=("$name") ;;
    esac
  done <<EOF
$(ls -tr "$GATE_TMP"/*.rc 2>/dev/null || true)
EOF
}

# Lint flow: the side files tools/gate-run-record.js `finish` reads back --
#   phase-seconds.json  `{ <phase>: <wall seconds> }`, built from the SAME arrays print_gate_summary
#                       prints from (PHASE_NAMES/PHASE_SECONDS), so the record can never carry a
#                       second, differently-measured clock;
#   base-red.json       the decision the tolerance tool writes with its own `--json-out` during
#                       apply_base_red_tolerance (absent on every run that never consulted the tool:
#                       green, --full, --merged-tree, or CTM_GATE_BASE_RED_TOLERANCE=0 -> the record
#                       stores null). The tool's path is spelled only at its one call site, which
#                       tests-integration/gate-base-red.test.js pins.
#   admission-wait.jsonl the per-phase slot ADMISSION log the gate exports as
#                       $CTM_GATE_ADMISSION_LOG (see its export above). The record's `admission` field
#                       is read from a COPY of it, because the writer appends to $GATE_TMP, which
#                       gate_cleanup removes -- so the copy is staged here, one line before cleanup,
#                       exactly like the two files above. Absent when no phase waited: the record then
#                       stores `{ phases: [] }`.
# They land in the RUN RECORD's own dir, not $GATE_TMP: gate_cleanup removes $GATE_TMP and runs
# BEFORE gate_finish_run in on_exit, so a path under it is already gone by the time the record is
# written and both fields would always read back empty. Called from on_exit, one line before
# gate_cleanup, for exactly that reason. ADVISORY, like the record itself: every step is guarded and
# a failure here changes no verdict and no exit code.
GATE_RUN_PHASE_SECONDS_FILE=""
GATE_RUN_BASE_RED_FILE=""
GATE_RUN_ADMISSION_FILE=""
write_gate_run_side_inputs() {
  [ -n "${GATE_RUN_DIR:-}" ] || return 0
  GATE_RUN_PHASE_SECONDS_FILE="$GATE_RUN_DIR/phase-seconds.json"
  GATE_RUN_BASE_RED_FILE="$GATE_RUN_DIR/base-red.json"
  GATE_RUN_ADMISSION_FILE="$GATE_RUN_DIR/admission-wait.jsonl"
  local i name secs rows=""
  # bash 3.2 + `set -u`: `${arr[@]}` on an array the run has not reached yet is an unbound-variable
  # error, so the expansion is guarded rather than assumed (a fatal exit before the summary runs
  # still reaches on_exit).
  if [ "${PHASE_NAMES+set}" = "set" ]; then
    for i in "${!PHASE_NAMES[@]}"; do
      name="${PHASE_NAMES[$i]}"
      secs="${PHASE_SECONDS[$i]:-0}"
      case "$secs" in '' | *[!0-9]*) secs=0 ;; esac
      rows="${rows:+$rows,}\"$name\":$secs"
    done
  fi
  # Phase names are [A-Za-z0-9._ -] (see the reason escaping in gate_finish_run_fast), so no JSON
  # escaping is needed here; umask 077 in a subshell keeps the file as private as the records.
  ( umask 077; printf '{%s}\n' "$rows" > "$GATE_RUN_PHASE_SECONDS_FILE" ) 2>/dev/null || true
  if [ -f "${GATE_TMP:-}/base-red.json" ]; then
    cp -f "$GATE_TMP/base-red.json" "$GATE_RUN_BASE_RED_FILE" 2>/dev/null || true
  fi
  # Preserve the admission log before gate_cleanup deletes $GATE_TMP. `cp -f` is a read of the
  # log, never a write to it, so a concurrent requester mid-append cannot be corrupted; a copy that
  # races a final line simply loses that line, which is the same guarantee the record already gives.
  if [ -n "${CTM_GATE_ADMISSION_LOG:-}" ] && [ -f "$CTM_GATE_ADMISSION_LOG" ]; then
    cp -f "$CTM_GATE_ADMISSION_LOG" "$GATE_RUN_ADMISSION_FILE" 2>/dev/null || true
  fi
  return 0
}

# completed.json on every exit path, including the signal traps. Advisory.
gate_finish_run() {
  local exit_code="$1" verdict="$2"
  shift 2
  [ -n "${GATE_RUN_DIR:-}" ] || return 0
  local reason_args=() reason
  for reason in "$@"; do
    [ -n "$reason" ] || continue
    reason_args+=(--reason "$reason")
  done
  # The side inputs write_gate_run_side_inputs staged in the run dir. Both are optional: an
  # absent file stores null/{} (a run that produced no base-red decision, or a signal path that
  # never reached the writer) and never changes the record, the verdict or the exit code.
  local side_args=()
  if [ -n "${GATE_RUN_BASE_RED_FILE:-}" ]; then side_args+=(--base-red-json "$GATE_RUN_BASE_RED_FILE"); fi
  if [ -n "${GATE_RUN_PHASE_SECONDS_FILE:-}" ]; then side_args+=(--phase-seconds-json "$GATE_RUN_PHASE_SECONDS_FILE"); fi
  if [ -n "${GATE_RUN_ADMISSION_FILE:-}" ]; then side_args+=(--admission-json "$GATE_RUN_ADMISSION_FILE"); fi
  node "$SCRIPT_ROOT/tools/gate-run-record.js" finish --run-dir "$GATE_RUN_DIR" --run-id "$GATE_RUN_ID" --exit "$exit_code" --verdict "$verdict" ${reason_args[@]+"${reason_args[@]}"} ${side_args[@]+"${side_args[@]}"} >/dev/null || true
  return 0
}

# The SIGNAL path only: the same record, written from bash, with no Node process to
# spawn. tools/bounded.js escalates TERM -> SIGKILL 1 s later, and on a loaded host the Node
# CLI above can lose that race: the `VERDICT: FAIL
# (interrupted by SIGTERM; already failed: ctm-lint)` line was printed and the run dir held
# no completed.json. printf + an EXCLUSIVE `ln` finishes inside the grace and keeps the
# Node writer's first-writer rule (an existing completed.json is never replaced). Read side:
# tools/gate-run-record.js readRun()/readRecord() lstat the file, reject a symlink or a
# non-object, and parse the JSON -- nothing else -- so this stays byte-compatible. Advisory
# like the rest: any failure here changes neither the verdict nor the exit code.
gate_finish_run_fast() {
  local exit_code="$1" verdict="$2" sig_name="$3"
  shift 3
  [ -n "${GATE_RUN_DIR:-}" ] || return 0
  local temp="$GATE_RUN_DIR/.completed.$$.tmp"
  local reasons="" reason escaped
  for reason in "interrupted by SIG$sig_name" "$@"; do
    [ -n "$reason" ] || continue
    # Escaped even though a phase name is [A-Za-z0-9._ -]: the JSON text is the contract.
    escaped="${reason//\\/\\\\}"
    escaped="${escaped//\"/\\\"}"
    reasons="${reasons:+$reasons,}\"$escaped\""
  done
  # umask 077 in a subshell, so the temp is 0600 before any reader can see the name.
  if ! ( umask 077; printf '{"schemaVersion":1,"runId":"%s","exitCode":%s,"verdict":"%s","reasons":[%s],"finishedAtMs":%s}\n' \
      "$GATE_RUN_ID" "$exit_code" "$verdict" "$reasons" "$(date +%s)000" > "$temp" ) 2>/dev/null; then
    rm -f "$temp"
    return 0
  fi
  ln "$temp" "$GATE_RUN_DIR/completed.json" 2>/dev/null || true
  rm -f "$temp"
  return 0
}

# Parent-owned invocation bookkeeping. These arrays are populated only by direct
# parent calls to prepare_node_phase; no phase member mutates this state.
NODE_GATE_TREE=""
NODE_GATE_TREE_ATTEMPTED=0
NODE_EVIDENCE_ROOT=""
NODE_COVERAGE_REPORT=""
NODE_COVERAGE_JSON=""
NODE_INVOCATION_PHASES=()
NODE_INVOCATION_DIRS=()
NODE_EVIDENCE_VALID=1
NODE_EVIDENCE_NEEDED=0
NODE_UNKNOWN_GROUPS=()
NODE_COVERAGE_REPORTED=0

is_node_phase_name() {
  case "$1" in
    release-contracts|test-substrate|create-memda-unit|shared|ctm-unit|memda-unit|ctm-full|memda-full|ctm-changed|memda-changed|root-selected|shared-storage-selected|create-memda-selected|installer-selected|ctm-selected|memda-selected|root-full|*-full)
      return 0 ;;
    *) return 1 ;;
  esac
}

# The directory a tree's layout declares for a project id, or empty when that layout does
# not carry the project at all. The answer comes from the layout table itself
# (tools/lib-repo-layout.js projectDirs()), read against the tree being GATED ($ROOT) rather than the
# script's own tree, so it is the declared EDITION of $ROOT that decides -- and so a fixture can
# speak for itself. The OSS export routes the plugin's directory to the owner-only `personal`
# bucket, so a layout of the destination's shape does not declare that project and every caller
# below reads empty there.
declared_project_dir() {
  node -e 'process.stdout.write((require(process.argv[1]).projectDirs(process.argv[2]) || {})[process.argv[3]] || "")' \
    "$SCRIPT_ROOT/tools/lib-repo-layout.js" "$ROOT" "$1" 2>/dev/null
}

# The EXTRA full-tier phases a --full run schedules beyond the three whole-project tiers,
# one `<project>-full` per project in the `for project in` list below whose layout declares it.
# That list is the ONE place this script names such a project, and `for project in` is exactly the
# site the OSS export prunes for a project it does not carry (the export's gate-phases module,
# `for-project-list`), so the exported gate neither schedules the phase nor names the project. The
# phase NAME is built from the list entry at run time -- never written as a literal -- so the export
# carries no private id, and a tree whose layout declares nothing here schedules nothing.
extra_full_phases() {
  local project
  for project in ; do
    [ -n "$(declared_project_dir "$project")" ] || continue
    printf '%s\n' "${project}-full"
  done
}

# The phase names a --full run schedules, in group order: the three whole-project tiers,
# then the extras above. ONE predicate, read by both the --print-phases seam and the G2 build block
# below, so the reported list IS the list the DAG builds.
full_mode_phase_names() {
  printf '%s\n' root-full ctm-full memda-full
  extra_full_phases
}

node_invocation_index() {
  local phase="$1" i
  if [ "${#NODE_INVOCATION_PHASES[@]}" -gt 0 ]; then
    for i in "${!NODE_INVOCATION_PHASES[@]}"; do
      if [ "${NODE_INVOCATION_PHASES[$i]}" = "$phase" ]; then
        printf '%s\n' "$i"
        return 0
      fi
    done
  fi
  return 1
}

# Per-producer route for the EIGHT enumerated project phases only.
# Each of those phases binds its own CTM_TEST_RESULT_PATH / MEMDA_TEST_RESULT_PATH
# to the phase's ALREADY PREPARED canonical invocation directory, so each receipt,
# its .output tree and the cache-source capsule all derive their address from the
# durable result path -- and that holds for EVERY run, not only one
# with `--evidence-root`: the receipt lands next to the phase's `started.json`
# inside the evidence root, which is what `tools/test-resume-receipt.js`'s
# `planResume` needs (a sibling start record) and what `completed.json`'s
# receiptPath pointer names. The prefix carries its OWN `export VAR=<%q path>;` so
# the assignment survives the phase command's own `cd ... && node ...`. Every other
# phase is a clean no-op: empty output, status 0. Missing prepared context is empty
# output with a NONZERO status, so the caller's existing
# infrastructure/producer-unknown path reports it (exit 3 qualification) instead of
# running a default-path producer and fabricating a receipt.
project_result_environment() {
  local phase="${1:-}" index dir variable=""
  case "$phase" in
    ctm-unit|ctm-full|ctm-changed|ctm-selected) variable="CTM_TEST_RESULT_PATH" ;;
    memda-unit|memda-full|memda-changed|memda-selected) variable="MEMDA_TEST_RESULT_PATH" ;;
    *) return 0 ;;
  esac
  if ! index="$(node_invocation_index "$phase")"; then return 1; fi
  dir="${NODE_INVOCATION_DIRS[$index]:-}"
  [ -n "$dir" ] || return 1
  [ "$dir" = "$(cd "$dir" 2>/dev/null && pwd -P)" ] || return 1
  printf 'export %s=%q; ' "$variable" "$dir/result.json"
  return 0
}

# Node phase construction can fail while preparing result-path transport. Keep this
# state in the parent shell: invoking this helper in $(...) would discard the UNKNOWN
# evidence/report mutations and let an empty command reach a phase group.
build_node_phase_command() {
  local phase="$1" default="$2"
  NODE_PHASE_COMMAND=""
  if ! NODE_PHASE_COMMAND="$(phase_cmd "$phase" "$default")"; then
    node_evidence_unknown "$phase-command" "phase command construction failed"
    report_phase_not_run "$phase" "phase command construction failed"
    return 1
  fi
  return 0
}

# Lint-phase ownership: construction facts are APPENDED (never overwritten) when a
# required lint phase is built, and the executed hash is written by the member itself from the
# ACTUAL command string it was handed. Both are facts about one invocation, so no later write can
# mask an earlier overridden/failed construction.
# Hash a command string with node's own crypto -- no external hasher dependency. A
# hasher failure prints nothing, and an empty/unknown hash can never satisfy an obligation.
sha256_of_string() {
  node -e 'process.stdout.write(require("node:crypto").createHash("sha256").update(process.argv[1], "utf8").digest("hex"))' "${1:-}" 2>/dev/null
}
# The same digest as sha256_of_string, read from a FILE on stdin -- the oversize
# phase command must never travel through argv (Linux caps a single argv string at MAX_ARG_STRLEN =
# 128 KiB, so sha256_of_string would itself fail execve with E2BIG). Byte-identical: the file holds
# exactly the command text, no trailing newline.
sha256_of_file() {
  node -e 'let d = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (c) => { d += c; }).on("end", () => process.stdout.write(require("node:crypto").createHash("sha256").update(d, "utf8").digest("hex")))' < "${1:?}" 2>/dev/null
}
is_required_lint_phase() {
  local name="${1:-}" list="${GATE_TMP:-}/plan-required-phases.txt"
  [ -n "${GATE_TMP:-}" ] && [ -n "$name" ] && [ -f "$list" ] || return 1
  grep -Fxq -- "$name" "$list"
}
# Is this phase a LINT phase -- the only kind a `(phase)` quarantine entry may excuse?
# A name ending in `-lint`, plus `privacy` -- the same set as tools/phase-quarantine.js#isLintPhaseName
# and packages/ctm/lib/landing/never-block.js#isLintPhase. NOT is_required_lint_phase: its
# obligation set also carries `release-contracts`, which runs test files, and a TEST phase (ctm-*,
# memda-*, create-memda-*, root-full, shared, release-contracts, test-substrate, the render lanes)
# never takes a whole-phase entry.
is_lint_phase() {
  case "${1:-}" in
    *-lint|privacy) return 0 ;;
  esac
  return 1
}
# Prints "overridden<TAB>defaultSha256<TAB>resolvedSha256", or nothing when the count is not
# exactly one. Zero or several constructions is unknown, and verify_phase_obligations fails the
# run rather than trusting whichever write landed last.
phase_construction_metadata() {
  local name="${1:-}" file="${GATE_TMP:-}/phase-cmd-constructions.tsv" rows count
  [ -n "${GATE_TMP:-}" ] && [ -f "$file" ] || return 0
  rows="$(awk -F'\t' -v n="$name" '$1 == n { print $2 "\t" $3 "\t" $4 }' "$file")"
  count="$(printf '%s' "$rows" | grep -c . || true)"
  [ "$count" = "1" ] || return 0
  printf '%s' "$rows"
}
# One row per actual member invocation, in run order. An uncomputable fact is recorded as null --
# never 0, never a fabricated hash. A member that never wrote its rc is UNKNOWN, not PASS.
# Certification prerequisite: the per-phase provenance guard is either a planned lint obligation
# (the original path) or a --certification-baseline run, which needs the same facts for EVERY
# phase it executes. A mode with neither records nothing, exactly as before. Spelled inline (not
# through a helper) because tests-integration/test-gate-fail-fast.test.js slices run_phase_group out of this
# file into a bare script that defines neither this function nor append_phase_occurrence.
append_phase_occurrence() {
  local name="${1:-}" meta="${2:-}" wait_status="${3:-MISSING}" rc="" secs="" executed="" failfast=0
  local verdict="UNKNOWN" seconds="null" overridden="null" resolved="null" dflt="null"
  [ -n "${GATE_TMP:-}" ] || return 0
  [ -f "$GATE_TMP/$name.exechash" ] && executed="$(cat "$GATE_TMP/$name.exechash")"
  [ -f "$GATE_TMP/$name.failfast" ] && failfast=1
  # Adopt the status the parent ALREADY recorded for this member (report_phase_result) instead of
  # re-deriving validity from the phase-keyed files: that function records UNKNOWN/INCONCLUSIVE for
  # invalid seconds or a missing detail line even when the member's own rc was 0 and its wait was 0.
  local last=$(( ${#PHASE_NAMES[@]} - 1 ))
  rc=""
  if [ "$last" -ge 0 ] && [ "${PHASE_NAMES[$last]:-}" = "$name" ]; then
    rc="${PHASE_STATUSES[$last]:-}"
    secs="${PHASE_SECONDS[$last]:-}"
  fi
  case "$rc" in 0) verdict="PASS" ;; 3) verdict="INCONCLUSIVE" ;; ""|*[!0-9]*) verdict="UNKNOWN" ;; *) verdict="FAIL" ;; esac
  # The member's own rc file cannot grant PASS on its own: the parent must also have joined it
  # cleanly (wait status 0, no fail-fast cut). Otherwise the row is UNKNOWN, never PASS.
  if [ "$verdict" = "PASS" ] && { [ "$wait_status" != "0" ] || [ "$failfast" -eq 1 ]; }; then verdict="UNKNOWN"; fi
  case "$secs" in ""|*[!0-9]*) seconds="null" ;; *) seconds="$secs" ;; esac
  if [ -n "$meta" ]; then
    overridden="$(printf '%s' "$meta" | cut -f1)"
    dflt="$(printf '%s' "$meta" | cut -f2)"
    resolved="$(printf '%s' "$meta" | cut -f3)"
    [ "$overridden" = "0" ] && overridden="false"
    [ "$overridden" = "1" ] && overridden="true"
  fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$verdict" "$seconds" "$resolved" "$dflt" "$executed" "$overridden" >> "$GATE_TMP/phase-occurrences.tsv"
}
# Every required phase must be constructed exactly once, must have at least one occurrence, and
# EVERY occurrence must be PASS, un-overridden, and resolved == default == executed. Missing,
# ambiguous, UNKNOWN and INCONCLUSIVE all fail closed.
# An unproven obligation is FAIL(1) only when it is semantic -- an active override, or
# the phase's own failure. Anything the gate cannot prove because the phase itself was inconclusive
# or unknown stays INCONCLUSIVE(3), and a 1 already recorded is never downgraded.
emit_obligation_inconclusive() {
  emit_inconclusive_verdict "$1"
  return 3
}
# The terminal line must agree with the exit status. An unproven obligation is
# INCONCLUSIVE(3) only while nothing else has failed; an OVERALL_STATUS of 1 already recorded by a
# real phase failure dominates, so the verdict prints as FAIL and the status is 1.
finish_phase_obligation_failure() {
  local detail="$1" severity="${2:-3}"
  if [ "$severity" -eq 1 ] || [ "${OVERALL_STATUS:-0}" -eq 1 ]; then
    emit_fatal_verdict "phase obligation not proven: $detail"
    return 1
  fi
  emit_obligation_inconclusive "phase obligation not proven: $detail"
  return 3
}
# The validation itself is PURE -- it returns 0/1/3, stores its diagnostic sentence in
# PHASE_OBLIGATION_DETAIL and prints nothing. Printing a terminal verdict here is what used to cut
# the run at G0 in DEFAULT mode; the two consumers below decide what to do with the outcome
# (enforce_phase_obligations exits for explicit --fail-fast, record_phase_obligation_result
# records it for the collect-all default). The severity it returns follows the rule stated above
# emit_obligation_inconclusive: FAIL(1) only for a semantic violation, otherwise INCONCLUSIVE(3).
verify_phase_obligations() {
  PHASE_OBLIGATION_DETAIL=""
  [ "${PLAN_HAS_PHASE_OBLIGATIONS:-0}" -eq 1 ] || return 0
  local list="${GATE_TMP:-}/plan-required-phases.txt" occ="${GATE_TMP:-}/phase-occurrences.tsv"
  local cons="${GATE_TMP:-}/phase-cmd-constructions.tsv" phase constructions rows bad severity=0 detail=""
  if [ ! -s "$list" ]; then PHASE_OBLIGATION_DETAIL="no required-phase projection"; return 3; fi
  while IFS= read -r phase; do
    [ -n "$phase" ] || continue
    constructions=0
    if [ -f "$cons" ]; then constructions="$(awk -F'\t' -v n="$phase" '$1 == n' "$cons" | grep -c . || true)"; fi
    if [ "$constructions" != "1" ]; then
      detail="${detail:+${detail}; }$phase was constructed $constructions time(s)"
      [ "$severity" -eq 1 ] || severity=3
      continue
    fi
    rows=""
    if [ -f "$occ" ]; then rows="$(awk -F'\t' -v n="$phase" '$1 == n' "$occ")"; fi
    if [ -z "$rows" ]; then
      detail="${detail:+${detail}; }$phase never ran"
      [ "$severity" -eq 1 ] || severity=3
      continue
    fi
    # G0 constructs and runs each required lint phase exactly once; a second row would mean the
    # phase-keyed receipts mask a duplicate execution, so it is refused rather than interpreted.
    if [ "$(printf '%s\n' "$rows" | grep -c .)" != "1" ]; then
      detail="${detail:+${detail}; }$phase has duplicate execution receipts"
      [ "$severity" -eq 1 ] || severity=3
      continue
    fi
    # Semantic violations (FAIL): an active override -- even when its bytes equal the default --
    # and the phase's own non-zero, non-3 exit code.
    if printf '%s\n' "$rows" | awk -F'\t' '$7 == "true" { found = 1 } END { exit found ? 0 : 1 }'; then
      detail="${detail:+${detail}; }$phase ran an overridden command"
      severity=1
      continue
    fi
    if printf '%s\n' "$rows" | awk -F'\t' '$2 == "FAIL" { found = 1 } END { exit found ? 0 : 1 }'; then
      detail="${detail:+${detail}; }$phase failed"
      severity=1
      continue
    fi
    # Everything else is an unproven obligation: INCONCLUSIVE/UNKNOWN verdict, or a hash that is
    # not a real 64-hex digest (equality alone proves nothing).
    bad="$(printf '%s\n' "$rows" | awk -F'\t' '$2 != "PASS" || $7 != "false" || $4 != $5 || $6 != $5 || $4 !~ /^[0-9a-f]{64}$/ || $5 !~ /^[0-9a-f]{64}$/ || $6 !~ /^[0-9a-f]{64}$/ { print $0 }')"
    if [ -n "$bad" ]; then
      detail="${detail:+${detail}; }$phase occurrence unproven"
      [ "$severity" -eq 1 ] || severity=3
      continue
    fi
  done < "$list"
  if [ "$severity" -eq 0 ]; then return 0; fi
  PHASE_OBLIGATION_DETAIL="$detail"
  return "$severity"
}
# Exits with the appropriate status, propagating 3 for an unproven obligation and keeping a FAIL
# the rest of the run already recorded -- a 1 is never downgraded to 3.
enforce_phase_obligations() {
  local status=0
  verify_phase_obligations || status=$?
  [ "$status" -eq 0 ] && return 0
  finish_phase_obligation_failure "${PHASE_OBLIGATION_DETAIL:-phase obligation unproven}" "$status" || true
  if [ "$status" -eq 1 ] || [ "${OVERALL_STATUS:-0}" -eq 1 ]; then exit 1; fi
  exit 3
}
# The COLLECT-ALL boundary. The default gate no longer cuts the run at G0 for an unproven lint
# obligation -- an ordinary lint result is not an input any later phase needs -- so the required
# phases are re-validated ONCE here, after every runnable group has joined. It never prints a
# terminal verdict (print_gate_summary still emits exactly one) and never exits: the outcome is
# recorded as ONE synthetic summary row plus OVERALL_STATUS. That row is a validation RESULT, so it
# is never written as a phase occurrence -- a fabricated occurrence could otherwise satisfy the
# very obligation it describes.
record_phase_obligation_result() {
  [ "${PHASE_OBLIGATIONS_VERIFIED:-0}" -eq 1 ] && return 0
  PHASE_OBLIGATIONS_VERIFIED=1
  local status=0 row_status=3
  verify_phase_obligations || status=$?
  [ "$status" -eq 0 ] && return 0
  # FAIL dominance: a 1 already recorded by a real phase failure dominates an unproven (3)
  # obligation, so the row -- and OVERALL_STATUS -- read FAIL rather than INCONCLUSIVE.
  if [ "$status" -eq 1 ] || [ "${OVERALL_STATUS:-0}" -eq 1 ]; then row_status=1; fi
  PHASE_NAMES+=("phase-obligations")
  PHASE_STATUSES+=("$row_status")
  PHASE_SECONDS+=("UNKNOWN")
  PHASE_DETAILS+=("UNKNOWN required-phase obligation: ${PHASE_OBLIGATION_DETAIL:-unproven}")
  [ "$OVERALL_STATUS" -eq 1 ] || OVERALL_STATUS="$row_status"
  return 0
}

# The obligating phase must never be skipped just because a lint-only class leaves PLAN_NEEDED=0.
union_required_phases() {
  local list="${GATE_TMP:-}/plan-required-phases.txt" phase
  [ -n "${GATE_TMP:-}" ] && [ -s "$list" ] || return 0
  while IFS= read -r phase; do
    [ -n "$phase" ] || continue
    case " $SELECTED_PHASES " in *" $phase "*) ;; *) SELECTED_PHASES="$SELECTED_PHASES $phase" ;; esac
  done < "$list"
}
phase_cmd() {
  local key="$1" default="$2" wrapper="${3:-}"
  local varname="PHASE_CMD_$(echo "$key" | tr '-' '_')"
  local val="" positionals="" prefix="" body=""
  eval "val=\"\${$varname:-}\""
  # Bind the per-producer result-path override HERE -- the one join where
  # the fixture override choice (val vs default) is already made, so defaults and
  # fixture overrides both carry it. A missing prepared project context is an
  # infrastructure failure (nonzero), never a silent default-path producer.
  if ! prefix="$(project_result_environment "$key")"; then
    return 1
  fi
  if [ -n "$val" ]; then
    if is_node_phase_name "$key"; then
      if ! positionals="$(node_invocation_positionals "$key")"; then
        return 1
      fi
      body="$positionals$val"
    else
      body="$val"
    fi
  else
    body="$default"
  fi
  # Byte-identical command text to before whenever no explicit root is active
  # (prefix empty): the override is additive, never a rewrite of the transport.
  local out_str
  if [ -z "$prefix" ]; then out_str="$body"; else out_str="$prefix$body"; fi
  # Certification prerequisite: the optional THIRD argument is this phase's OUTER prefix --
  # the render phases' `export CTM_RENDER_RUN_ID=… CTM_RENDER_OUTPUT_DIR=…; ` wrapper, which
  # used to be concatenated OUTSIDE phase_cmd and therefore was invisible to the construction
  # digests while run_phase_member hashed it in the executed command (resolved != executed). It
  # is prepended here so the default digest, the resolved digest and the bytes the member
  # actually receives all describe the SAME effective command. An empty wrapper leaves the
  # printed command byte-identical to before this change.
  out_str="${wrapper}${out_str}"
  # Append (never overwrite) this construction's provenance for a REQUIRED lint
  # phase. Hashes cover the FULL construction -- prefix included -- with no trailing newline, which
  # is exactly the byte string command substitution hands the caller. The executed hash is NOT
  # computed here: run_phase_member hashes the command it actually received.
  if [ "${PLAN_HAS_PHASE_OBLIGATIONS:-0}" -eq 1 ] && is_required_lint_phase "$key"; then
    local overridden=0 dsha rsha
    if [ -n "$val" ]; then overridden=1; fi
    dsha="$(sha256_of_string "${wrapper}${prefix}${default}")"
    rsha="$(sha256_of_string "${wrapper}${prefix}${body}")"
    printf '%s\t%s\t%s\t%s\n' "$key" "$overridden" "$dsha" "$rsha" >> "$GATE_TMP/phase-cmd-constructions.tsv"
  fi
  # Certification prerequisite: a --certification-baseline run needs the same construction
  # provenance for EVERY phase it executes, so the obligation path above stays exactly as it is
  # and this one records the remaining phases instead (never both: the two conditions are
  # mutually exclusive, so one construction is appended once per phase construction). The
  # executed digest is still written by run_phase_member from the bytes it actually received.
  if [ "${GATE_RECEIPT_PROVENANCE:-0}" -eq 1 ] \
    && ! { [ "${PLAN_HAS_PHASE_OBLIGATIONS:-0}" -eq 1 ] && is_required_lint_phase "$key"; }; then
    local receipt_overridden=0
    if [ -n "$val" ]; then receipt_overridden=1; fi
    printf '%s\t%s\t%s\t%s\n' "$key" "$receipt_overridden" \
      "$(sha256_of_string "${wrapper}${prefix}${default}")" \
      "$(sha256_of_string "${wrapper}${prefix}${body}")" >> "$GATE_TMP/phase-cmd-constructions.tsv"
  fi
  printf '%s\n' "$out_str"
}

# The old host-wide mutex (acquire_gate_lock /
# release_gate_lock / GATE_LOCK_* / the per-second wait-and-retry loop / the
# 1,800s give-up) is DELETED -- every test-spawning phase already claims its own
# width from the host-wide capacity broker (tools/test-slot-broker.js
# via tools/with-test-slots.js), so two gates (any worktree, any mode) running
# their phases at the same time cannot oversubscribe the host; a named resource
# still gets mutual exclusion, but through a broker token (--exclusive browser
# for the render phases below), never a whole-gate lock. `--no-lock` stays a
# recognised, harmless no-op for one release rather than an unknown-argument
# error on an existing caller's command line.
if [ "$NO_LOCK" -eq 1 ]; then
  echo "[test-gate] --no-lock is a no-op since the capacity broker; flag removed next release"
fi

# Background member pids for the currently-running phase group, so a
# SIGINT/SIGTERM to the gate itself also terminates whatever its phases are
# still running, not just the gate process. Declared before the trap so on_exit
# can safely reference it under `set -u` no matter how early the gate exits.
BACKGROUND_PIDS=()
# Every pid kill_tree has signalled; gate_cleanup waits for them to be gone
# before it removes (or hands back) the scratch dir they may still write to.
SIGNALLED_PIDS=()
PROGRESS_OBSERVER_PID=""
PROGRESS_OBSERVER_STOP_FILE=""
RETAIN_GATE_TMP=0
CLEANUP_OWNERSHIP_UNPROVEN=0
GATE_VERDICT_PRINTED=0
GATE_SUMMARY_PRINTED=0
GATE_FATAL_REASON=""

stop_progress_observer() {
  [ -n "${PROGRESS_OBSERVER_PID:-}" ] || return 0
  if ! : > "$PROGRESS_OBSERVER_STOP_FILE"; then
    echo "[test-gate] INCONCLUSIVE progress observer shutdown channel unavailable" >&2
    RETAIN_GATE_TMP=1
    return 1
  fi
  if ! wait "$PROGRESS_OBSERVER_PID" 2>/dev/null; then
    echo "[test-gate] warning: progress observer exited unexpectedly" >&2
  fi
  PROGRESS_OBSERVER_PID=""; PROGRESS_OBSERVER_STOP_FILE=""
}

# kill_tree PID -- bottom-up SIGTERM of a pid and every live descendant
# (pgrep -P, recursive). A background phase member's real process tree is
# subshell -> [perl signal-witness] -> [/usr/bin/time] -> bash -c "<phase command>" -> the actual test/
# lint/render process(es) it spawns; killing only the tracked top pid would
# leave the real work running after the gate itself has exited.
kill_tree() {
  local pid="$1" expected_parent="${2:-$$}" child ppid
  if ! [[ "$pid" =~ ^[0-9]+$ && "$expected_parent" =~ ^[0-9]+$ ]] || [ "$pid" -le 1 ] || [ "$expected_parent" -le 1 ]; then
    echo "[test-infra] cancellation-ownership-unknown pid=$pid expected-parent=$expected_parent test-verdict=UNKNOWN" >&2
    RETAIN_GATE_TMP=1; CLEANUP_OWNERSHIP_UNPROVEN=1; return 1
  fi
  ppid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d '[:space:]')"
  if [ "$ppid" != "$expected_parent" ]; then
    echo "[test-infra] cancellation-ownership-unknown pid=$pid expected-parent=$expected_parent actual-parent=${ppid:-unknown} test-verdict=UNKNOWN" >&2
    RETAIN_GATE_TMP=1; CLEANUP_OWNERSHIP_UNPROVEN=1; return 1
  fi
  # Stop the owned parent before terminating its children: otherwise a waiting
  # shell can resume its next command when its child exits during teardown.
  if ! kill -STOP "$pid" 2>/dev/null; then
    echo "[test-infra] cancellation-ownership-unknown pid=$pid expected-parent=$expected_parent actual-parent=$ppid test-verdict=UNKNOWN" >&2
    RETAIN_GATE_TMP=1; CLEANUP_OWNERSHIP_UNPROVEN=1; return 1
  fi
  local listed
  listed="$(pgrep -P "$pid" 2>/dev/null)"; local pgrep_status=$?
  if [ "$pgrep_status" -gt 1 ]; then
    echo "[test-infra] cancellation-ownership-unknown pid=$pid expected-parent=$expected_parent test-verdict=UNKNOWN" >&2
    RETAIN_GATE_TMP=1; CLEANUP_OWNERSHIP_UNPROVEN=1; return 1
  fi
  for child in $listed; do
    kill_tree "$child" "$pid" || true
  done
  kill -TERM "$pid" 2>/dev/null || true
  kill -CONT "$pid" 2>/dev/null || true
  SIGNALLED_PIDS+=("$pid")
}

# wait_signalled_gone -- block until every pid kill_tree signalled has exited.
# A terminated member still writes into $GATE_TMP on its way out (the signal
# witness appends its record and a ps snapshot, /usr/bin/time its -o file), so
# removing the scratch dir before they are gone races those writes
# (an ENOTEMPTY race seen in the test-gate-summary tests). Direct children are
# reaped with `wait` (a zombie still answers kill -0); deeper descendants are
# reaped by whoever inherits them. The 30 s bound is a hang guard only: on
# expiry the scratch dir is retained, never removed under a live writer.
wait_signalled_gone() {
  local pid alive guard=300
  for pid in ${BACKGROUND_PIDS[@]+"${BACKGROUND_PIDS[@]}"}; do
    wait "$pid" 2>/dev/null || true
  done
  while :; do
    alive=()
    for pid in ${SIGNALLED_PIDS[@]+"${SIGNALLED_PIDS[@]}"}; do
      kill -0 "$pid" 2>/dev/null && alive+=("$pid")
    done
    [ ${#alive[@]} -eq 0 ] && return 0
    guard=$((guard - 1))
    if [ "$guard" -le 0 ]; then
      echo "[test-infra] cancellation-descendants-alive pids=${alive[*]} test-verdict=UNKNOWN" >&2
      RETAIN_GATE_TMP=1; return 1
    fi
    sleep 0.1
  done
}

# --- gate exit handlers (begin) ---
# A signal must never exit 0: inside a trap handler `$?` is the status of the
# last completed command (0 after any successful foreground step), so the old
# shared handler reported success when the gate was killed mid-phase
# (the pre-commit hook could print ok and let an unverified commit land).
gate_cleanup() {
  if [ -n "${PROGRESS_OBSERVER_PID:-}" ]; then
    stop_progress_observer || true
  fi
  if [ ${#BACKGROUND_PIDS[@]} -gt 0 ]; then
    local bgpid
    for bgpid in "${BACKGROUND_PIDS[@]}"; do
      kill_tree "$bgpid" "$$" || true
    done
    wait_signalled_gone || true
  fi
  if [ -n "${WT_DIR:-}" ] && [ "${RETAIN_GATE_TMP:-0}" -eq 0 ]; then
    git -C "$ROOT" worktree remove --force "$WT_DIR" >/dev/null 2>&1 || rm -rf "$WT_DIR"
  elif [ -n "${WT_DIR:-}" ]; then
    echo "[test-infra] cancellation evidence retained: worktree=$WT_DIR scratch=$GATE_TMP" >&2
  fi
  if [ -n "${GATE_TMP:-}" ] && [ "${RETAIN_GATE_TMP:-0}" -eq 0 ]; then
    rm -rf "$GATE_TMP"
  fi
}

# Emit the single terminal verdict line, at most once, from the ACTUAL final
# exit code -- after cleanup has adjusted the code. A known native FAIL stays FAIL.
print_final_verdict() {
  local final_rc="$1" status
  if [ "${GATE_VERDICT_PRINTED:-0}" -eq 1 ]; then return 0; fi
  GATE_VERDICT_PRINTED=1
  if [ "$final_rc" -eq 0 ]; then status=0; elif [ "$final_rc" -eq 3 ]; then status=3; else status=1; fi
  # lib-test-gate-summary.sh defines print_gate_verdict; source it here so an
  # early exit that never reached the summary still prints a well-formed line.
  if ! command -v print_gate_verdict >/dev/null 2>&1; then
    # shellcheck source=tools/lib-test-gate-summary.sh
    source "$SCRIPT_ROOT/tools/lib-test-gate-summary.sh" 2>/dev/null || true
  fi
  # A deferred fatal path never printed a phase summary: its captured reason IS
  # the terminal line. If the summary did run (a fatal discovered after it), the
  # reason is appended to the summary's own reason list so the single line still
  # names what stopped the run.
  if [ -n "${GATE_FATAL_REASON:-}" ]; then
    if [ "${GATE_SUMMARY_PRINTED:-0}" -ne 1 ]; then
      echo "[test-gate] VERDICT: FAIL ($GATE_FATAL_REASON)" >&2
      return 0
    fi
    REASONS="${REASONS:-} $GATE_FATAL_REASON"
  fi
  if command -v print_gate_verdict >/dev/null 2>&1; then print_gate_verdict "$status"; fi
}

on_exit() {
  local rc=$?
  # Order is load-bearing: let cleanup adjust the code, then print the one
  # terminal verdict from the ACTUAL final code -- so a fault cannot be preceded
  # by a premature PASS.
  if [ "${RETAIN_GATE_TMP:-0}" -eq 1 ] && [ "$rc" -eq 0 ]; then rc=3; fi
  # The --selection-out record is written here, while $GATE_TMP still holds
  # every phase's rc/second/transcript (gate_cleanup removes it on the next line),
  # and after the summary block has run, so the verdict matches the terminal line.
  write_gate_selection_out "$rc" || true
  # The run record's side inputs (phase seconds, the base-red decision) are staged HERE, for
  # the same reason -- gate_cleanup (next line) removes $GATE_TMP, and gate_finish_run runs after
  # it, so anything left under $GATE_TMP would never be readable by the record.
  write_gate_run_side_inputs || true
  gate_cleanup
  print_final_verdict "$rc"
  # completed.json for this run, from the ACTUAL final code, so a
  # watcher sees the same verdict this gate just printed. Advisory: a record
  # failure is one stderr line and never changes $rc.
  local run_verdict
  case "$rc" in
    0) run_verdict=PASS ;;
    3) run_verdict=INCONCLUSIVE ;;
    *) run_verdict=FAIL ;;
  esac
  # shellcheck disable=SC2086
  gate_finish_run "$rc" "$run_verdict" ${REASONS:-} ${GATE_FATAL_REASON:-}
  exit "$rc"
}
on_signal() {
  trap - EXIT INT TERM
  local sig_rc=143 failed_list="" failed_phase
  case "$1" in INT) sig_rc=130 ;; esac
  # The already-failed phases are collected BEFORE gate_cleanup removes
  # $GATE_TMP -- the verdict line names what is already known instead of leaving the
  # reader to grep a directory that no longer exists.
  gate_collect_failed_phases
  for failed_phase in ${GATE_FAILED_PHASES[@]+"${GATE_FAILED_PHASES[@]}"}; do
    failed_list="${failed_list:+$failed_list, }$failed_phase"
  done
  # The verdict and the run record go out BEFORE gate_cleanup: the verdict is
  # already decided (the signal code is fixed), while cleanup waits for children and
  # can outlast a supervisor's TERM->KILL grace (tools/bounded.js kills 1 s after
  # TERM; a TaskStop-ed gate can die in cleanup with neither the
  # VERDICT line nor completed.json). The terminal verdict comes from the actual
  # signal code -- and only once (a signal after the summary must not print a second line).
  if [ "${GATE_VERDICT_PRINTED:-0}" -eq 0 ]; then
    echo "[test-gate] VERDICT: FAIL (interrupted by SIG$1${failed_list:+; already failed: $failed_list})" >&2
    GATE_VERDICT_PRINTED=1
  fi
  # The interrupted run's own completion, with the same exit code the trap
  # is about to use, plus one reason per already-failed phase. Written from bash
  # (gate_finish_run_fast), never through a Node spawn: on the TERM->KILL grace
  # path this call IS the whole window, and a spawned CLI is what was observed
  # losing it (see that function's comment). on_exit keeps the Node CLI.
  gate_finish_run_fast "$sig_rc" FAIL "$1" ${GATE_FAILED_PHASES[@]+"${GATE_FAILED_PHASES[@]}"}
  gate_cleanup
  case "$1" in INT) exit 130 ;; *) exit 143 ;; esac
}
trap on_exit EXIT
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM
# --- gate exit handlers (end) ---

# --- --merged-tree: build a temp detached worktree of merge(HEAD, ref), re-invoke
# --fast INSIDE it, clean up unconditionally. Never git stash (shared-worktree rule).
if [ -n "$MERGED_TREE_REF" ]; then
  # Location is part of the test contract: hermetic path guards treat global temp
  # roots as fixtures, and shared modules resolve repository-level dependencies by
  # walking above nested worktrees. Mirror pre-commit's proven materialization root.
  if ! mkdir -p "$ROOT/.worktrees"; then
    emit_fatal_verdict "could not create merged-worktree parent: $ROOT/.worktrees"
    exit 1
  fi
  if ! WT_DIR="$(mktemp -d "$ROOT/.worktrees/test-gate-merged.XXXXXX")"; then
    emit_fatal_verdict "could not create merged worktree under $ROOT/.worktrees"
    exit 1
  fi
  # on_exit (registered above) already tears down $WT_DIR.
  echo "[test-gate] --merged-tree $MERGED_TREE_REF: creating detached worktree at $WT_DIR"
  if ! git -C "$ROOT" worktree add --detach "$WT_DIR" HEAD >/dev/null 2>&1; then
    emit_fatal_verdict "git worktree add failed"
    exit 1
  fi
  if ! git -C "$WT_DIR" merge --no-commit --no-ff "$MERGED_TREE_REF" >/tmp/test-gate-merge-$$.log 2>&1; then
    echo "[test-gate] merge of HEAD with $MERGED_TREE_REF failed or conflicted:"
    cat /tmp/test-gate-merge-$$.log >&2
    rm -f /tmp/test-gate-merge-$$.log
    emit_fatal_verdict "merge conflict against $MERGED_TREE_REF"
    exit 1
  fi
  rm -f /tmp/test-gate-merge-$$.log

  # Worktrees contain tracked files only; reuse the caller checkout's installed
  # dependencies exactly like the staged-index pre-commit materialization does.
  # Without these links, the merged-tree gate reports missing modules before it
  # exercises the merged code at all. The tree list IS tools/deps-doctor.js's
  # TREE_SUBS (tools/lib-tree-subs.sh), so the deps phase never meets an unlinked tree.
  . "$ROOT/tools/lib-tree-subs.sh"
  if ! ctm_load_tree_subs "$ROOT"; then
    emit_fatal_verdict "cannot read the dependency tree list (tools/deps-doctor.js TREE_SUBS)"
    exit 1
  fi
  # Borrow each tree's install into the merged worktree AND rebind in-repo `file:` dependencies
  # to THIS tree (tools/deps-doctor.js --materialize, list = TREE_SUBS): a wholesale symlink would
  # resolve `@memda/relay-runtime` back into the live checkout, so the merged gate would test
  # live bytes while claiming to test the merge result. ctm_dep_source picks the committing
  # tree when it has installs, else the canonical checkout (a fresh worktree has none).
  # The committing tree may be PARTIALLY linked, so ctm_dep_fallback names the
  # canonical checkout as a PER-PROJECT second source; empty (no canonical checkout) reads as "no
  # fallback" in deps-doctor, i.e. exactly today's plan.
  if ! node "$ROOT/tools/deps-doctor.js" --materialize --source "$(ctm_dep_source "$ROOT")" --fallback-source "$(ctm_dep_fallback "$ROOT")" --target "$WT_DIR"; then
    emit_fatal_verdict "could not materialize dependencies into merged worktree: $WT_DIR"
    exit 1
  fi
  for SUB in "${CTM_TREE_SUBS[@]}"; do
    SRC="$ROOT${SUB:+/$SUB}/node_modules"
    DST="$WT_DIR${SUB:+/$SUB}/node_modules"
    if [ -d "$SRC" ] && [ ! -d "$DST" ]; then
      emit_fatal_verdict "merged-worktree dependency link missing or dangling: $DST"
      exit 1
    fi
  done

  # Forward the two caller-selected routing options into the inner gate as
  # a real argv ARRAY -- never eval or text concatenation -- so a path with a
  # space or an apostrophe cannot be lost. Every other merge/dependency/cleanup
  # behavior above is untouched, and the inner gate re-validates the forwarded
  # root through its own prepare-evidence-root contract (EVIDENCE_ROOT_OVERRIDE
  # holds the CANONICAL path by the time this block runs).
  inner_args=(--fast)
  if [ "$NO_CACHE" -eq 1 ]; then inner_args+=(--no-cache); fi
  # The inner gate is the one that runs the phase groups, so a
  # caller-selected --fail-fast must reach it, or the flag would be silently lost
  # on this path.
  if [ "$FAIL_FAST" -eq 1 ]; then inner_args+=(--fail-fast); fi
  if [ -n "$EVIDENCE_ROOT_OVERRIDE" ]; then inner_args+=(--evidence-root "$EVIDENCE_ROOT_OVERRIDE"); fi
  bash "$WT_DIR/$BIN_DIR_NAME/test-gate.sh" "${inner_args[@]}"
  exit $?
fi

PHASE_NAMES=()
PHASE_STATUSES=()
# Per-phase wall seconds, mirrored into the
# post-phase line and the summary/total lines below.
PHASE_SECONDS=()
# Per-phase "cpu-s X cores, idle@start Y,
# foreign-test-procs Z" detail string, mirrored into the summary rows below.
PHASE_DETAILS=()
OVERALL_STATUS=0
GATE_START=$SECONDS

# Host sample once at gate start (before the first phase runs) -- the
# summary prints idle@start -> idle@end / load1@start -> load1@end using this
# plus a second sample taken right before print_gate_summary. A --sample-ms of
# 200 here keeps the one-time gate-start cost small; run_phase below re-samples
# per phase.
#
# --print-phases (PRINT_PHASES, set from the flag at the arg loop above) is the
# read-only selection seam: it exits at the plan boundary below, before any phase
# command runs and before source of tools/lib-test-gate-summary.sh -- the ONE reader
# of these globals. The gate-start sample is therefore 200 ms of pure cost on
# every seam call; a test that drives the seam repeatedly (13 calls in
# tests/gate-phase-selection.test.js) pays it 13 times. Skip it there and define
# the globals with the SAME '?' fallback the sample's own failure path uses
# (`|| echo 'cores=? idle=? ...'`), so any later reader still sees well-formed
# values rather than an unset variable.
host_sample_field() {
  # $1 = sample line (cores=<n> idle=<x.x> foreign=<k> load1=<y.y> pageouts=<n|?>), $2 = field name
  local val
  val="$(echo "$1" | sed -n "s/.*$2=\([^ ]*\).*/\1/p")"
  if [ -z "$val" ]; then val="?"; fi
  echo "$val"
}
if [ "$PRINT_PHASES" -eq 1 ]; then
  HOST_SAMPLE_START='cores=? idle=? foreign=? load1=? pageouts=?'
else
  HOST_SAMPLE_START="$(node "$SCRIPT_ROOT/tools/test-host-sample.js" --sample-ms 200 --exclude "$$" 2>/dev/null || echo 'cores=? idle=? foreign=? load1=? pageouts=?')"
fi
HOST_CORES="$(host_sample_field "$HOST_SAMPLE_START" cores)"
HOST_IDLE_START="$(host_sample_field "$HOST_SAMPLE_START" idle)"
HOST_FOREIGN_START="$(host_sample_field "$HOST_SAMPLE_START" foreign)"
HOST_LOAD_START="$(host_sample_field "$HOST_SAMPLE_START" load1)"
HOST_PAGEOUTS_START="$(host_sample_field "$HOST_SAMPLE_START" pageouts)"

# Parse user+sys seconds out of the /usr/bin/time capture file for one
# phase. Darwin (-l): first line is "<real> real <user> user <sys> sys" (values
# and labels interleaved, order-independent by design so this survives locale/
# column-width differences). Linux (-v): "User time (seconds): X" / "System
# time (seconds): Y" lines. Never fails the phase: prints "?" on any parse miss.
phase_cpu_seconds() {
  local time_file="$1"
  if [ ! -f "$time_file" ]; then echo "?"; return; fi
  local user_s="" sys_s=""
  if [ "$UNAME_S" = "Darwin" ]; then
    local line
    line="$(head -1 "$time_file")"
    user_s="$(echo "$line" | awk '{for (i = 1; i <= NF; i++) if ($i == "user") print $(i-1)}')"
    sys_s="$(echo "$line" | awk '{for (i = 1; i <= NF; i++) if ($i == "sys") print $(i-1)}')"
  else
    user_s="$(grep -m1 'User time (seconds)' "$time_file" | awk -F': ' '{print $2}')"
    sys_s="$(grep -m1 'System time (seconds)' "$time_file" | awk -F': ' '{print $2}')"
  fi
  case "$user_s" in ''|*[!0-9.]*) echo "?"; return ;; esac
  case "$sys_s" in ''|*[!0-9.]*) echo "?"; return ;; esac
  awk "BEGIN { printf \"%.1f\", $user_s + $sys_s }"
}

# cpu-s / wall seconds, two decimals; "n/a" when wall is 0 (a phase that
# finished within the same $SECONDS tick), "?" when cpu-s itself is unknown.
phase_cores() {
  local cpu_s="$1" wall="$2"
  case "$cpu_s" in ''|'?'|*[!0-9.]*) echo "?"; return ;; esac
  if [ "$wall" -eq 0 ] 2>/dev/null; then echo "n/a"; return; fi
  awk "BEGIN { printf \"%.2f\", $cpu_s / $wall }"
}

# report_phase_result (which reads a member's
# result files back and applies the rc/secs fail-closed guards) lives in
# tools/lib-test-gate-summary.sh -- sourced early here, well before any phase
# runs, precisely so it is independently testable in isolation exactly like
# print_gate_summary already is (source the lib in a plain `bash -c`, no need
# to shell out to the whole gate). The later re-source right before
# print_gate_summary (unchanged) is a harmless no-op redefinition.
# shellcheck source=tools/lib-test-gate-summary.sh
source "$SCRIPT_ROOT/tools/lib-test-gate-summary.sh"

# Signal witness: every phase's top process runs
# under tools/signal-witness.pl, which names the sender of a TERM/INT/HUP aimed at
# it (SA_SIGINFO) in $GATE_TMP/<name>.signals.jsonl. Instrumentation only:
# verdicts and exit codes are unchanged. Without /usr/bin/perl phases run as
# before, and this is said once here (run_phase_member runs in subshells).
SIGNAL_WITNESS_AVAILABLE=0
if [ ! -x /usr/bin/perl ]; then
  echo "[test-gate] signal witness unavailable: /usr/bin/perl not executable"
elif [ ! -f "$SCRIPT_ROOT/tools/signal-witness.pl" ]; then
  echo "[test-gate] signal witness unavailable: $SCRIPT_ROOT/tools/signal-witness.pl missing"
else
  SIGNAL_WITNESS_AVAILABLE=1
fi

# run_phase_member is the per-member BODY that run_phase_group
# runs -- same /usr/bin/time wrapper and host sample as the original serial run_phase.
# `mode` controls where the member's own stdout/stderr go:
#   buffered (default) -- multi-member groups: redirected to
#     $GATE_TMP/<name>.log, replayed by the parent (in declaration order)
#     only after every sibling in the group has finished, so concurrent
#     members' output never interleaves on the gate's own stdout.
#   stream -- exactly like a serial phase: a ONE-member group's command is not
#     redirected to a log; it is
#     relayed through a dedicated pipe, so the member's real-time output (a
#     pre-push hook's `>>> <phase>` -> "running: ..." translation, an 824s
#     render phase's own progress) stays live instead of only appearing,
#     buffered, after the phase finishes.
# Either way it writes $GATE_TMP/<name>.{rc,sec,detail} -- those arrays live
# in the PARENT shell; a background subshell's variable writes never reach it.
stream_phase_output() {
  # A streamed one-member group is relayed, never buffered to a log, so with
  # --selection-out the relay ALSO tees into that phase's usual $GATE_TMP/<name>.log
  # (the writer parses the same per-phase logs the buffered members already keep).
  # Without the flag STREAM_LOG_FILE is empty and this is exactly today's `| cat`.
  if [ -n "${STREAM_LOG_FILE:-}" ]; then
    "$@" 2>&1 | tee -a "$STREAM_LOG_FILE"
  else
    "$@" 2>&1 | cat
  fi
  local statuses=("${PIPESTATUS[@]}")
  if [ "${statuses[0]}" -ne 0 ]; then return "${statuses[0]}"; fi
  if [ "${statuses[1]}" -ne 0 ]; then return 3; fi
  return 0
}

# Step form: the one STEP a TEST phase's command named as its first failure, read from
# that phase's own log, or empty. The phase command's step runner prints exactly one marker
# `[test-gate] phase-step-failed: <phase>=<step>` when the first lint step of its `&&` tail fails,
# and nothing for a `node --test` tier red (the chain never reaches a tail step). The marker is the
# ONLY identity rc cannot give (a node red and a lint red both exit 1), so an ABSENT marker must never
# be read as a step failure -- and neither must two markers, which no single `&&` tail can produce.
# `<phase>=` is matched literally at column 0 so a phase name can never prefix-match another.
# With no marker, a CODED failure line
# (`[failure-code] <CODE>`, printed by the export CLI) is the step `code:<CODE>` -- read only when it
# is unambiguous: EXACTLY ONE distinct code at column 0 AND no TAP failure row (`not ok N`). The exit
# code is never read (a node red and a lint red both exit 1); an absent code line is still "no step".
phase_log_step() {
  local name="$1" file="$2" prefix count value code
  [ -n "$name" ] && [ -f "$file" ] || return 0
  prefix="[test-gate] phase-step-failed: ${name}="
  count="$(awk -v p="$prefix" 'index($0, p) == 1 { n += 1 } END { print n + 0 }' "$file" 2>/dev/null || echo 0)"
  if [ "$count" = "1" ]; then
    value="$(awk -v p="$prefix" 'index($0, p) == 1 { print substr($0, length(p) + 1); exit }' "$file" 2>/dev/null || true)"
    [ -n "$value" ] && printf '%s' "$value"
    return 0
  fi
  code="$(awk '/^\[failure-code\] [A-Z][A-Z0-9_][A-Z0-9_]+$/ { print substr($0, 16) }' "$file" 2>/dev/null | sort -u)"
  [ "$(printf '%s\n' "$code" | grep -c .)" = "1" ] || return 0
  grep -Eq '^[[:space:]]*not ok [0-9]' "$file" 2>/dev/null && return 0
  printf 'code:%s' "$code"
}

run_phase_member() {
  local name="$1" cmd="$2" mode="${3:-buffered}"
  # Publish THIS phase's name for the slot broker that runs inside the phase command. The
  # admission log records the phase of a wait from the environment (CTM_GATE_ADMISSION_PHASE) because
  # a nested-pool requester has no `--phase` argument of its own, and the HOST broker (constructed
  # in-process by tools/with-test-slots.js) reads the WRAPPER's process env, not its children's. Run in
  # a subshell per group (see run_phase_group), so a parallel phase's value never leaks into a sibling's.
  # Gated on the log being exported, so outside a gate nothing is set (admission-log is inert anyway).
  if [ -n "${CTM_GATE_ADMISSION_LOG:-}" ]; then export CTM_GATE_ADMISSION_PHASE="$name"; fi
  local phase_start=$SECONDS
  local log_file="$GATE_TMP/${name}.log"
  # A phase command can be far larger than one argv slot allows -- a wide
  # `<project>-selected` selection embeds every chosen test file in `$cmd`, and Linux caps a SINGLE
  # argv string at MAX_ARG_STRLEN (128 KiB). Handing `$cmd` to `bash -c` (and, through the signal
  # witness's own argv, to /usr/bin/perl) then failed execve with E2BIG -- `... /usr/bin/perl:
  # Argument list too long`, exit 126, a bogus phase FAIL. Write the command to its own script and
  # run THAT: the witness, /usr/bin/time, stream/buffered wrapper order, redirection and exit codes
  # are all unchanged, and no child ever sees the command text on its command line.
  local cmd_file="$GATE_TMP/${name}.cmd.sh"
  printf '%s' "$cmd" > "$cmd_file"
  chmod 0700 "$cmd_file" 2>/dev/null || true

  # The executed command's own bytes, hashed exactly where the command is handed to
  # bash -- read from the script file just written, never through argv -- independent of the
  # construction copy in phase_cmd. Required lint phases, plus (as a certification prerequisite) every
  # phase of a --certification-baseline run.
  if { [ "${PLAN_HAS_PHASE_OBLIGATIONS:-0}" -eq 1 ] && is_required_lint_phase "$name"; } \
    || [ "${GATE_RECEIPT_PROVENANCE:-0}" -eq 1 ]; then
    sha256_of_file "$cmd_file" > "$GATE_TMP/${name}.exechash"
  fi

  local host_sample idle_start foreign_start
  host_sample="$(node "$SCRIPT_ROOT/tools/test-host-sample.js" --sample-ms 200 --exclude "$$" 2>/dev/null || echo 'cores=? idle=? foreign=? load1=? pageouts=?')"
  idle_start="$(host_sample_field "$host_sample" idle)"
  foreign_start="$(host_sample_field "$host_sample" foreign)"

  # The witness takes the phase-top position /usr/bin/time held.
  local witness=()
  if [ "${SIGNAL_WITNESS_AVAILABLE:-0}" -eq 1 ]; then
    witness=(/usr/bin/perl "$SCRIPT_ROOT/tools/signal-witness.pl" --record "$GATE_TMP/${name}.signals.jsonl" --)
  fi
  local rc time_file="$GATE_TMP/${name}.time"
  # Only --selection-out asks for the streamed transcript to be kept.
  local stream_log=""
  if [ -n "${GATE_SELECTION_OUT:-}" ]; then stream_log="$log_file"; fi
  if [ -x /usr/bin/time ]; then
    if [ "$mode" = "stream" ]; then
      if [ "$UNAME_S" = "Darwin" ]; then
        STREAM_LOG_FILE="$stream_log" stream_phase_output ${witness[@]+"${witness[@]}"} /usr/bin/time -l -o "$time_file" bash "$cmd_file"
      else
        STREAM_LOG_FILE="$stream_log" stream_phase_output ${witness[@]+"${witness[@]}"} /usr/bin/time -v -o "$time_file" bash "$cmd_file"
      fi
    elif [ "$UNAME_S" = "Darwin" ]; then
      ${witness[@]+"${witness[@]}"} /usr/bin/time -l -o "$time_file" bash "$cmd_file" > "$log_file" 2>&1
    else
      ${witness[@]+"${witness[@]}"} /usr/bin/time -v -o "$time_file" bash "$cmd_file" > "$log_file" 2>&1
    fi
    rc=$?
  else
    if [ "$mode" = "stream" ]; then
      STREAM_LOG_FILE="$stream_log" stream_phase_output ${witness[@]+"${witness[@]}"} bash "$cmd_file"
    else
      ${witness[@]+"${witness[@]}"} bash "$cmd_file" > "$log_file" 2>&1
    fi
    rc=$?
    time_file=""
  fi
  local elapsed=$((SECONDS - phase_start))

  # Phase quarantine: the ONE place this phase's exit status becomes the run's verdict. A
  # non-zero exit may be covered by a PHASE quarantine entry in the ROOT ledger
  # (tests/quarantine.json); tools/phase-quarantine.js owns that contract and prints its own evidence
  # lines. It exits 0 only when the phase is honoured, in which case the rc recorded below is 0 -- so
  # gate_mark_failing never prints `[test-gate] failing: phase=` and the summary reads PASS. A
  # non-zero helper exit leaves rc untouched: today's FAIL, byte for byte.
  # A LINT phase keeps the whole-phase contract (its `(phase)` sentinel): the helper takes the
  # NAME only, and a per-command entry is matched inside the lint chain runner (tools/lint-parallel.js).
  # A TEST phase (`! is_lint_phase`) is covered by its test identities, never wholesale,
  # EXCEPT for the one pre-identity failure a phase can prove: its command's own step runner printed
  # exactly one `phase-step-failed: <phase>=<step>` marker for the FIRST failing lint step of an `&&`
  # tail (see the test-substrate command). `--cmd <step>` names that step and `--step` asserts it --
  # and only then may a per-step ledger entry excuse the phase. No marker (a `node --test` tier red,
  # or a streamed phase whose bytes were never logged) passes neither flag: today's FAIL, byte for
  # byte. An absent marker is NEVER read as a step failure.
  if [ "$rc" != "0" ] && [ "$rc" != "3" ]; then
    local q_args=() q_step="" q_lines=""
    if is_lint_phase "$name"; then
      q_args=(--lint-phase)
    else
      q_step="$(phase_log_step "$name" "$log_file")"
      if [ -n "$q_step" ]; then q_args=(--cmd "$q_step" --step); fi
    fi
    if q_lines="$(node "$SCRIPT_ROOT/tools/phase-quarantine.js" --ledger "$ROOT/tests/quarantine.json" \
      --phase "$name" --exit "$rc" ${q_args[@]+"${q_args[@]}"})"; then
      rc=0
    fi
    [ -n "$q_lines" ] && printf '%s\n' "$q_lines"
  fi

  local cpu_s="?" cores="?"
  if [ -n "$time_file" ]; then
    cpu_s="$(phase_cpu_seconds "$time_file")"
    cores="$(phase_cores "$cpu_s" "$elapsed")"
  fi
  # How long THIS phase waited for its test slots, summed from the
  # per-run admission log the slot requesters appended to (tools/test-slot-broker/admission-log.js).
  # Appended right after foreign-test-procs, so every pre-existing field stays byte-identical. A
  # phase that recorded nothing (or whose log is missing) reads `admission-wait 0s`, never a
  # fabricated value; a helper failure is 0 too -- a diagnostic never fails a phase.
  local admission_wait_s
  admission_wait_s="$(node "$SCRIPT_ROOT/tools/test-slot-broker/admission-log.js" sum --file "$GATE_TMP/admission-wait.jsonl" --phase "$name" 2>/dev/null || echo 0)"
  case "$admission_wait_s" in ''|*[!0-9]*) admission_wait_s=0 ;; esac
  local detail="${cpu_s} cpu-s, ${cores} cores, idle@start ${idle_start}, foreign-test-procs ${foreign_start}, admission-wait ${admission_wait_s}s"

  echo "$rc" > "$GATE_TMP/${name}.rc"
  # Once the rc receipt exists, a terminal FAIL publishes the run
  # record's failing.json and prints one `[test-gate] failing:` line -- the fail-fast
  # predicate verbatim (rc ∉ {"",0,3}), minus any member a fail-fast cut killed
  # (its .failfast marker is written before the kill, so it is never a terminal FAIL).
  case "$rc" in
    ""|0|3) ;;
    *) [ -f "$GATE_TMP/${name}.failfast" ] || gate_mark_failing "$name" "$rc" ;;
  esac
  echo "$elapsed" > "$GATE_TMP/${name}.sec"
  # The CPU cost phase_cpu_seconds() just computed, serialised beside the wall
  # instead of only living inside $detail's log string. An unreadable value ("?") writes an EMPTY file: the
  # record then carries cpu: null, never 0.
  case "$cpu_s" in ''|'?') : > "$GATE_TMP/${name}.cpu" ;; *) echo "$cpu_s" > "$GATE_TMP/${name}.cpu" ;; esac
  echo "$detail" > "$GATE_TMP/${name}.detail"
}

# run_phase_group "<group>" "<phase1>" "<cmd1>" ["<phase2>" "<cmd2>" ...]
# -- a one-member group streams live (see run_phase_member's `stream` mode
# above); a multi-member group launches every member in the background (own
# subshell, own log/rc/sec/detail files under $GATE_TMP), waits for ALL of
# them (a failing member never cancels a sibling still running), then replays
# each member's transcript in DECLARATION ORDER: a blank line,
# `[test-gate] >>> name`, the phase's own output, then its PASS/FAIL line.
# A group with more than one member gets a `[test-gate] group <name>: p1 ∥ p2 …`
# header first.
remove_background_pid() {
  local done_pid="$1" pid kept=()
  for pid in "${BACKGROUND_PIDS[@]}"; do [ "$pid" = "$done_pid" ] || kept+=("$pid"); done
  if [ ${#kept[@]} -eq 0 ]; then BACKGROUND_PIDS=(); else BACKGROUND_PIDS=("${kept[@]}"); fi
}

# The reason every phase the fail-fast cut skipped carries, so the summary
# names the phase that stopped the run rather than leaving an anonymous UNKNOWN.
# ${FAIL_FAST_CAUSE:-} because the fail-fast block is also executed by the
# extract-the-primitive harnesses in tests-integration/test-gate-summary.test.js,
# which slice run_phase_group out of this file into a bare `set -uo pipefail`
# script that never defines the gate's own globals.
fail_fast_reason() {
  printf 'fail-fast after %s FAILED' "${FAIL_FAST_CAUSE:-}"
}

# Has this phase name already been recorded (as PASS, FAIL or
# NOT-RUN) in this run? A group's own build block can record one of its phases
# not-run for an unrelated reason (for example a missing unit producer) before
# the fail-fast guard runs; naming it twice would be a second row for one phase.
fail_fast_phase_recorded() {
  local name="$1" seen
  for seen in ${PHASE_NAMES[@]+"${PHASE_NAMES[@]}"}; do
    [ "$seen" = "$name" ] && return 0
  done
  return 1
}

# A group that never launched because the run was already cut
# records each of its (name, cmd) pairs NOT-RUN (status 3) with the same reason.
fail_fast_skip_group() {
  local args=("$@") i name
  for ((i=0; i<${#args[@]}; i+=2)); do
    name="${args[$i]}"
    [ -n "$name" ] || continue
    fail_fast_phase_recorded "$name" && continue
    report_phase_not_run "$name" "$(fail_fast_reason)"
  done
}

run_phase_group() {
  local group="$1"
  shift
  local names=() cmds=()
  while [ $# -gt 0 ]; do
    names+=("$1")
    cmds+=("$2")
    shift 2
  done
  local n=${#names[@]}
  if [ "$n" -eq 0 ]; then
    return 0
  fi
  # Capture each member's construction provenance BEFORE it starts, and hold it in a
  # local until that member's own status is known -- a later construction can never mask it.
  local metas=()
  if [ "${PLAN_HAS_PHASE_OBLIGATIONS:-0}" -eq 1 ] || [ "${GATE_RECEIPT_PROVENANCE:-0}" -eq 1 ]; then
    local mi
    for mi in "${!names[@]}"; do metas[$mi]="$(phase_construction_metadata "${names[$mi]}")"; done
  fi

  if [ "$n" -eq 1 ]; then
    local name="${names[0]}" cmd="${cmds[0]}"
    echo ""
    echo "[test-gate] >>> $name"
    ( run_phase_member "$name" "$cmd" stream ) &
    local pid=$!
    BACKGROUND_PIDS+=("$pid")
    wait "$pid" 2>/dev/null; local wait_status=$?
    remove_background_pid "$pid"
    # Clear the tracked pid the moment this
    # group's own wait is done -- BACKGROUND_PIDS must never still name a
    # pid that has already exited normally by the time on_exit runs (a pid
    # the OS may have since recycled for an unrelated live process).
    GROUP_PRODUCERS_VALID=1
    report_phase_result "$name" "$wait_status" || GROUP_PRODUCERS_VALID=0
    if [ "${PLAN_HAS_PHASE_OBLIGATIONS:-0}" -eq 1 ] || [ "${GATE_RECEIPT_PROVENANCE:-0}" -eq 1 ]; then append_phase_occurrence "$name" "${metas[0]:-}" "$wait_status"; fi
    # The first terminal phase FAIL stops the gate: a one-member
    # group has no sibling to stop, but its own terminal FAIL still cuts every
    # later group (k = 0). The rc file is read only after the phase exited, so
    # this is the same predicate the poll loop applies -- and, like there, an
    # EMPTY rc is not a terminal FAIL: report_phase_result has just recorded the
    # phase INCONCLUSIVE ("producer result missing"), so it must not cut the run.
    if [ "${FAIL_FAST:-0}" -eq 1 ] && [ "$FAIL_FAST_TRIPPED" -eq 0 ]; then
      local exit_rc=""
      [ -f "$GATE_TMP/$name.rc" ] && exit_rc="$(cat "$GATE_TMP/$name.rc")"
      case "$exit_rc" in
        ""|0|3) ;;
        *) FAIL_FAST_TRIPPED=1
           FAIL_FAST_CAUSE="$name"
           echo "[test-gate] fail-fast: $name FAILED; stopping 0 running phase(s)" ;;
      esac
    fi
    return 0
  fi

  local header="[test-gate] group $group:" i
  for i in "${!names[@]}"; do
    if [ "$i" -eq 0 ]; then
      header="$header ${names[$i]}"
    else
      header="$header ∥ ${names[$i]}"
    fi
  done
  echo ""
  echo "$header"

  local pids=()
  for i in "${!names[@]}"; do
    ( run_phase_member "${names[$i]}" "${cmds[$i]}" buffered ) &
    pids[$i]=$!
    BACKGROUND_PIDS+=("$!")
  done
  PROGRESS_OBSERVER_STOP_FILE="$GATE_TMP/$group.progress.stop"
  local observer_args=("$SCRIPT_ROOT/tools/test-gate-progress.js" --group "$group" --gate-tmp "$GATE_TMP" --stop-file "$PROGRESS_OBSERVER_STOP_FILE")
  for i in "${!names[@]}"; do observer_args+=(--phase "${names[$i]}"); done
  node "${observer_args[@]}" | cat &
  PROGRESS_OBSERVER_PID=$!
  local wait_statuses=()
  # macOS /bin/bash is 3.2.57 -- no `wait -n`, no `wait -t` -- so
  # under the flag the members are polled once a second instead of blocked on in
  # turn. `${FAIL_FAST:-0}` (not `$FAIL_FAST`): the extract-the-primitive harnesses
  # in tests-integration/test-gate-summary.test.js slice this function into a bare
  # `set -uo pipefail` script, where the gate's own globals are not defined.
  if [ "${FAIL_FAST:-0}" -eq 1 ]; then
    # A member is finished when its $GATE_TMP/<name>.rc exists (run_phase_member's
    # last act, written after the runner's own isolated rerun, so a FLAKY-then-pass
    # never looks terminal) or its process is gone. The first terminal rc ∉ {0,3}
    # (rc 3 is INCONCLUSIVE and never trips) kills the still-running siblings
    # and cuts the run.
    local remaining=$n tripped_here=0 running=() j
    while [ "$remaining" -gt 0 ]; do
      for i in "${!names[@]}"; do
        [ "${wait_statuses[$i]+set}" = set ] && continue
        local member_pid="${pids[$i]}" member_name="${names[$i]}"
        if [ ! -f "$GATE_TMP/$member_name.rc" ] && kill -0 "$member_pid" 2>/dev/null; then
          continue
        fi
        wait "$member_pid" 2>/dev/null
        wait_statuses[$i]=$?
        remove_background_pid "$member_pid"
        remaining=$((remaining - 1))
        if [ "$tripped_here" -eq 0 ]; then
          local member_rc=""
          [ -f "$GATE_TMP/$member_name.rc" ] && member_rc="$(cat "$GATE_TMP/$member_name.rc")"
          case "$member_rc" in
            # rc 3 is INCONCLUSIVE and no rc at all means the member died
            # without writing its receipt -- report_phase_result records that
            # "producer result missing" as INCONCLUSIVE too, so neither is a
            # terminal FAIL and neither may cut the run.
            ""|0|3) ;;
            *) tripped_here=1
               FAIL_FAST_TRIPPED=1
               FAIL_FAST_CAUSE="$member_name"
               running=()
               for j in "${!names[@]}"; do
                 [ "${wait_statuses[$j]+set}" = set ] && continue
                 running+=("${names[$j]}")
               done
               echo "[test-gate] fail-fast: $member_name FAILED; stopping ${#running[@]} running phase(s)"
               for j in "${!names[@]}"; do
                 [ "${wait_statuses[$j]+set}" = set ] && continue
                 # The marker is what makes report_phase_result read this member
                 # as NOT-RUN instead of turning its SIGTERM rc 143 into a FAIL.
                 : > "$GATE_TMP/${names[$j]}.failfast"
                 kill_tree "${pids[$j]}" "$$" || true
               done ;;
          esac
        fi
      done
      [ "$remaining" -eq 0 ] && break
      sleep 1
    done
  else
    for i in "${!names[@]}"; do
      wait "${pids[$i]}" 2>/dev/null
      wait_statuses[$i]=$?
      remove_background_pid "${pids[$i]}"
    done
  fi
  # Progress is live only while group members run; stop it before replaying
  # complete logs so heartbeats cannot split ordered transcripts.
  if ! stop_progress_observer; then
    PHASE_NAMES+=("progress-observer-$group")
    PHASE_STATUSES+=(3)
    PHASE_SECONDS+=("?")
    PHASE_DETAILS+=("UNKNOWN progress observer shutdown")
    [ "$OVERALL_STATUS" -eq 1 ] || OVERALL_STATUS=3
  fi
  GROUP_PRODUCERS_VALID=1
  for i in "${!names[@]}"; do
    local name="${names[$i]}"
    local transcript_relay_failed=0
    echo ""
    echo "[test-gate] >>> $name"
    if [ -f "$GATE_TMP/$name.log" ]; then
      if ! cat "$GATE_TMP/$name.log"; then
        echo "[test-infra] transcript-relay-failed phase=$name test-verdict=UNKNOWN" >&2
        RETAIN_GATE_TMP=1
        GROUP_PRODUCERS_VALID=0
        transcript_relay_failed=1
      fi
    fi
    report_phase_result "$name" "${wait_statuses[$i]}" || GROUP_PRODUCERS_VALID=0
    if [ "${PLAN_HAS_PHASE_OBLIGATIONS:-0}" -eq 1 ] || [ "${GATE_RECEIPT_PROVENANCE:-0}" -eq 1 ]; then append_phase_occurrence "$name" "${metas[$i]:-}" "${wait_statuses[$i]}"; fi
    if [ "$transcript_relay_failed" -eq 1 ]; then
      report_phase_not_run "${name}-transcript-relay" "transcript relay failed"
    fi
  done
}

# One-member groups stay readable at every call site: run_phase "<name>" "<cmd>"
# is exactly run_phase_group "<name>" "<name>" "<cmd>" (streamed live, same
# transcript shape as before groups ran concurrently).
run_phase() {
  run_phase_group "$1" "$1" "$2"
}

# ─── Gate overlap: launch a group now, join and replay it in place later ─────────────
# CTM_GATE_OVERLAP_GROUPS (default ON; `0` restores the strict group sequence -- see the flag's
# declaration). G0 (lint) and G1 (release-contracts, test-substrate, create-memda-unit,
# shared) produce no input for the node lanes that follow, so the gate LAUNCHES them at their
# build site and JOINS them at their canonical transcript position: G0, then G1, then G2, then
# G3, then the planned group. A launched group's members write their usual
# $GATE_TMP/<name>.{rc,sec,detail,log} receipts, so report_phase_result -- and therefore every
# per-phase row, obligation occurrence and verdict -- is byte-identical to a sequential run.
# Only the wall clock changes.
#
# What this keeps, and why:
#   * per-phase result rows: untouched -- the same run_phase_member + report_phase_result pair,
#     replayed in the same declaration order.
#   * validate_node_group ordering: a launched group is still validated at ITS pipeline
#     position, never later -- G1 before G2 is prepared, G2 before G3, G3 before the planned
#     group -- but from the members' receipts (overlap_validate_group) instead of the PHASE_*
#     arrays, which are only filled at replay time.
#   * the deferred obligation verdict: record_phase_obligation_result is not touched.
#   * the export-view env scoping: the launcher is called INSIDE the export block, so the G0
#     member subshells inherit FUNCTION_SIZE_BASE / LAYOUT_LITERAL_BASE and the parent (and so
#     every later group) does not.
#   * the slot broker: nothing here adds an admission control; the same
#     bin/with-test-slots.js-wrapped commands simply start earlier and queue in the broker.
#   * --fail-fast: overlap is OFF for it (see the flag declaration), because a diagnostic run
#     that wants to stop at the first FAIL must not have later phases already running.
#   * LIVE PROGRESS (an overlapped gate must never look dead):
#     every launch prints its own `[test-gate] launched group ...` line and streams
#     its progress observer's heartbeats to the gate's stdout as they happen -- never into a
#     per-group file replayed later. A gate whose groups are still running must never look dead.
# Only a multi-member group is scheduled: a one-member group keeps run_phase_group's live
# `stream` relay, which is exactly the transcript --selection-out tees.
OVERLAP_LAUNCHED_GROUPS=""
OVERLAP_REPORTED_GROUPS=""
# "<group> <invocation-start>" pairs whose join was deferred to the canonical flush;
# whether that flush has already run; and whether the planned group was projected from PREDICTED
# coverage (which is what makes the reconcile tail necessary).
OVERLAP_DEFERRED_JOINS=()
OVERLAP_DEFERRED_JOINED=0
OVERLAP_PREDICTED_USED=0

overlap_group_launched() {
  case " $OVERLAP_LAUNCHED_GROUPS " in *" $1 "*) return 0 ;; esac
  return 1
}

overlap_group_reported() {
  case " $OVERLAP_REPORTED_GROUPS " in *" $1 "*) return 0 ;; esac
  return 1
}

# The status report_phase_result will record for this phase, read from its receipts: 3
# (INCONCLUSIVE) when the receipt is missing, non-numeric, out of range, or the phase carries a
# fail-fast marker; the member's own exit code otherwise. The overlap validators run before a
# group's transcript is replayed, so they cannot read the PHASE_* arrays.
overlap_phase_status() {
  local name="$1" rc=""
  if [ -f "$GATE_TMP/$name.failfast" ]; then printf '3\n'; return 0; fi
  rc="$(cat "$GATE_TMP/$name.rc" 2>/dev/null || true)"
  case "$rc" in
    ""|*[!0-9]*) printf '3\n'; return 0 ;;
  esac
  if [ "$rc" -gt 255 ]; then printf '3\n'; return 0; fi
  printf '%s\n' "$rc"
}

# Launch GROUP's members now. Each writes its own $GATE_TMP/<name>.log, so the transcript the
# replay below emits is the same bytes run_phase_group would emit -- only later.
#
# The one thing every launch owes the operator is a line saying what started (see the launch
# notice below) and then the group's own progress heartbeats, live (see the observer below).
# Both exist for this reason: a broad commit gate once replayed every group's
# transcript only in the FINAL flush, so a run whose groups were still running printed nothing
# at all, and the operator killed a gate that was in fact working the whole time.
overlap_launch_group() {
  local group="$1"; shift
  local names=() cmds=() metas=() i pid
  while [ $# -gt 0 ]; do names+=("$1"); cmds+=("$2"); shift 2; done
  local n=${#names[@]}
  [ "$n" -gt 0 ] || return 0
  if [ "${PLAN_HAS_PHASE_OBLIGATIONS:-0}" -eq 1 ] || [ "${GATE_RECEIPT_PROVENANCE:-0}" -eq 1 ]; then
    for i in "${!names[@]}"; do metas[$i]="$(phase_construction_metadata "${names[$i]}")"; done
  fi
  : > "$GATE_TMP/overlap-$group.meta"
  for i in "${!names[@]}"; do printf '%s\t%s\n' "${names[$i]}" "${metas[$i]:-}" >> "$GATE_TMP/overlap-$group.meta"; done
  : > "$GATE_TMP/overlap-$group.pids"
  for i in "${!names[@]}"; do
    # The member's own [start end] span in epoch ms ($GATE_TMP/<name>.span): the whole-second
    # .sec receipt cannot show two groups' runs intersecting, and overlap_report_group prints the
    # group's span from these (`[test-gate] overlap span ...`). The member's exit status is kept.
    ( span_start="$(node -e 'process.stdout.write(String(Date.now()))')"
      run_phase_member "${names[$i]}" "${cmds[$i]}" buffered; member_rc=$?
      printf '%s %s\n' "$span_start" "$(node -e 'process.stdout.write(String(Date.now()))')" > "$GATE_TMP/${names[$i]}.span"
      exit "$member_rc" ) &
    pid=$!
    BACKGROUND_PIDS+=("$pid")
    printf '%s\n' "$pid" >> "$GATE_TMP/overlap-$group.pids"
  done
  : > "$GATE_TMP/overlap-$group.waits"
  : > "$GATE_TMP/overlap-$group.observer"
  # The launch notice: the gate's OWN echo, on the gate's own stdout, before any member has to
  # be trusted to produce output. It is the same member list, in the same order, the replay's
  # `[test-gate] group <name>:` header prints later, so a reader can join the two lines; the
  # `launched` verb keeps it out of that header's namespace (nothing that filters `[test-gate]
  # group ` sees it). It is deliberately not the header itself: the header belongs to the group's
  # section in canonical order, and printing it here would put G3's header above G0's transcript.
  local launch_notice="[test-gate] launched group $group:" j
  for j in "${!names[@]}"; do
    if [ "$j" -eq 0 ]; then launch_notice="$launch_notice ${names[$j]}"; else launch_notice="$launch_notice ∥ ${names[$j]}"; fi
  done
  echo "$launch_notice"
  if [ "$n" -gt 1 ]; then
    local observer_args=("$SCRIPT_ROOT/tools/test-gate-progress.js" --group "$group" --gate-tmp "$GATE_TMP" --stop-file "$GATE_TMP/$group.progress.stop")
    for i in "${!names[@]}"; do observer_args+=(--phase "${names[$i]}"); done
    # This observer's stdout used to be captured into
    # $GATE_TMP/overlap-$group.progress.log and replayed by overlap_report_group -- and every
    # replay happens in the final flush, after the last group has been launched AND joined. On a
    # broad plan that made the gate print nothing between its planning lines and the end of the
    # run: the heartbeats across overlap-G0..G3.progress.log were
    # never seen, and the operator saw a silent
    # gate before the deadline killed a run that was working the whole time.
    #
    # The observer therefore writes straight to the gate's own stdout, exactly as the single
    # observer run_phase_group starts does, so `[test-gate] progress group=... phase=...
    # state=running` keeps appearing while groups run. Heartbeats from two concurrent groups
    # interleave; every line names its own group and phase, and that is the price of never
    # showing the operator a silent gate (the old comment claimed interleaving was the thing to
    # avoid -- a silent gate is worse).
    #
    # No `| cat` relay: a pipe would block-buffer these lines whenever the gate's stdout is a
    # file (the commit hook's log) or a pipe, which is exactly the case the fix is for. The
    # observer needs no relay -- it exits on its stop file and on its parent's death, and
    # overlap_stop_observer waits for it.
    node "${observer_args[@]}" &
    printf '%s\n' "$!" > "$GATE_TMP/overlap-$group.observer"
  fi
  OVERLAP_LAUNCHED_GROUPS="$OVERLAP_LAUNCHED_GROUPS $group"
  return 0
}

# report_phase_result's "producer result missing" predicate, verbatim (tools/lib-test-gate-summary.sh):
# an unusable rc, an unusable sec, an empty detail line, or a member the parent did not join cleanly.
overlap_phase_result_valid() {
  local name="$1" wait_status="${2:-UNKNOWN}" rc="" secs="" detail=""
  [ -f "$GATE_TMP/$name.rc" ] && rc="$(cat "$GATE_TMP/$name.rc")"
  [ -f "$GATE_TMP/$name.sec" ] && secs="$(cat "$GATE_TMP/$name.sec")"
  [ -f "$GATE_TMP/$name.detail" ] && detail="$(cat "$GATE_TMP/$name.detail")"
  if ! [[ "$rc" =~ ^(0|[1-9][0-9]{0,2})$ ]] || [ "$rc" -gt 255 ] \
    || ! [[ "$secs" =~ ^(0|[1-9][0-9]{0,9})$ ]] || [ "$secs" -gt 2147483647 ] \
    || [ -z "$detail" ] || [ "$wait_status" != 0 ]; then
    return 1
  fi
  return 0
}

overlap_stop_observer() {
  local group="$1" pid=""
  [ -f "$GATE_TMP/overlap-$group.observer" ] && pid="$(cat "$GATE_TMP/overlap-$group.observer" 2>/dev/null || true)"
  [ -n "$pid" ] || return 0
  # stop_progress_observer's contract, verbatim (tools/test-gate.sh, the sequential relay): an
  # unusable shutdown channel is INCONCLUSIVE, and the observer is NEVER WAITED ON.
  #
  # Found by the EISDIR shutdown-publication case in tests-integration/test-gate-summary.test.js
  # (the progress observer is reported INCONCLUSIVE without a PASS verdict): a member that
  # leaves a DIRECTORY at $GATE_TMP/<group>.progress.stop (the fixture does exactly that) makes
  # the `: >` below fail, so the observer never sees a stop file -- and an observer only exits on
  # that file, on SIGTERM, or when its PARENT dies. The old unconditional `wait "$pid"` was
  # therefore a permanent deadlock: it waited for the one process that could not stop until the
  # wait returned. The whole gate hung (no verdict, no exit, a 30-minute test-file deadline), which
  # is the same silent-gate failure mode this file's other fix addresses.
  if ! : > "$GATE_TMP/$group.progress.stop" 2>/dev/null; then
    echo "[test-gate] INCONCLUSIVE progress observer shutdown channel unavailable" >&2
    RETAIN_GATE_TMP=1
    return 1
  fi
  wait "$pid" 2>/dev/null
  return 0
}

# The sequential gate's own row for a failed observer shutdown (see stop_progress_observer's
# caller in run_phase_group): INCONCLUSIVE, so the run can never read as PASS.
overlap_report_observer_shutdown_failure() {
  local group="$1"
  PHASE_NAMES+=("progress-observer-$group")
  PHASE_STATUSES+=(3)
  PHASE_SECONDS+=("?")
  PHASE_DETAILS+=("UNKNOWN progress observer shutdown")
  [ "$OVERALL_STATUS" -eq 1 ] || OVERALL_STATUS=3
  return 0
}

# Join GROUP: wait for every member, keep its wait status, and settle GROUP_PRODUCERS_VALID.
# Idempotent.
overlap_join_group() {
  local group="$1"
  overlap_group_launched "$group" || return 0
  if [ ! -f "$GATE_TMP/overlap-$group.joined" ]; then
    local pids=() names=() pid name i
    while IFS= read -r pid; do [ -n "$pid" ] && pids+=("$pid"); done < "$GATE_TMP/overlap-$group.pids"
    while IFS=$'\t' read -r name _; do [ -n "$name" ] && names+=("$name"); done < "$GATE_TMP/overlap-$group.meta"
    : > "$GATE_TMP/overlap-$group.waits"
    for i in "${!pids[@]}"; do
      wait "${pids[$i]}" 2>/dev/null
      printf '%s\n' "$?" >> "$GATE_TMP/overlap-$group.waits"
      remove_background_pid "${pids[$i]}"
    done
    # report_phase_result's own validity predicate, applied to the receipts: the SEQUENTIAL gate
    # settles GROUP_PRODUCERS_VALID while replaying, and validate_node_group reads it to refuse a
    # group whose sidecars are uncertain. The overlap path replays later, so it must settle the
    # same flag here -- otherwise a run with a malformed producer receipt would prove valid.
    # Evaluated only after EVERY member has been joined: a sibling may still be writing (a
    # receipt-corruption fixture is exactly that) and the sequential replay never reads a receipt
    # before the whole group has exited.
    GROUP_PRODUCERS_VALID=1
    local wait_statuses=()
    while IFS= read -r line; do wait_statuses+=("$line"); done < "$GATE_TMP/overlap-$group.waits"
    for i in "${!names[@]}"; do
      overlap_phase_result_valid "${names[$i]}" "${wait_statuses[$i]:-UNKNOWN}" || GROUP_PRODUCERS_VALID=0
    done
    # Persist the join-time verdict as a receipt. The live variable is clobbered by the group's
    # replay (overlap_report_group re-derives it for its own rows), so a group that is validated
    # AFTER its replay -- the deferred join -- would otherwise read the replay's value and lose the
    # "phase-group sidecars are uncertain" finding the sequential gate reports. overlap_validate_group
    # reads this file, exactly as its contract says: from the members' receipts, not the PHASE_*
    # state (the node-evidence-G1 row must not disappear under overlap).
    printf '%s\n' "$GROUP_PRODUCERS_VALID" > "$GATE_TMP/overlap-$group.producers-valid"
    # A failed shutdown channel is recorded exactly where the sequential path records it: after
    # the group's members have been waited for, before its own rows are replayed (run_phase_group's
    # `if ! stop_progress_observer; then ... fi`).
    if ! overlap_stop_observer "$group"; then
      overlap_report_observer_shutdown_failure "$group"
    fi
    : > "$GATE_TMP/overlap-$group.joined"
  fi
  return 0
}

# Relay FILE to the gate's stdout, byte for byte, tolerating a full pipe.
#
# `cat` -- the obvious relay, and still the one run_phase_group uses -- dies with EAGAIN
# ("Resource temporarily unavailable") the moment one of its writes finds no room on the gate's
# stdout, which is what a pipe the reader has fallen behind on looks like to a non-blocking write
# end (`spawnSync`/`execFileSync` give the child end of a synchronous pipe exactly that). The
# overlap replay is where it bites: deferred joins put every join in one final flush, so a
# multi-MiB transcript is replayed as a single burst right after several groups have just
# finished, and one unlucky write turned a PASSing phase into `INCONCLUSIVE
# <phase>-transcript-relay` (tests-integration/test-gate-summary.test.js "observer
# groups replay exact large buffered transcripts and retain stream sentinels"). Retry the write
# instead of losing the transcript. A PERMANENT relay failure -- no reader at all -- still fails
# after the bounded retries, and still reports exactly as before.
relay_transcript_file() {
  local file="$1"
  node -e '
    const fs = require("node:fs");
    const buf = fs.readFileSync(process.argv[1]);
    const sleep = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
    let off = 0;
    let stalls = 0;
    while (off < buf.length) {
      try {
        off += fs.writeSync(1, buf, off);
        stalls = 0;
      } catch (error) {
        if (!error || error.code !== "EAGAIN" || ++stalls > 3000) throw error;
        sleep(1);
      }
    }
  ' "$file"
}

# Replay GROUP's transcript and record its rows, in the declaration order run_phase_group uses.
# Idempotent: a group is reported at most once.
overlap_report_group() {
  local group="$1"
  # Dynamic scope: report_phase_result/report_phase_not_run see this and never re-enter the flush
  # (tools/lib-test-gate-summary.sh guards on it).
  local OVERLAP_REPORTING=1
  overlap_group_reported "$group" && return 0
  overlap_group_launched "$group" || return 0
  overlap_join_group "$group"
  local names=() metas=() waits=() name meta line i
  while IFS=$'\t' read -r name meta; do
    [ -n "$name" ] || continue
    names+=("$name"); metas+=("$meta")
  done < "$GATE_TMP/overlap-$group.meta"
  while IFS= read -r line; do waits+=("$line"); done < "$GATE_TMP/overlap-$group.waits"
  OVERLAP_REPORTED_GROUPS="$OVERLAP_REPORTED_GROUPS $group"
  if [ "${#names[@]}" -gt 1 ]; then
    local header="[test-gate] group $group:"
    for i in "${!names[@]}"; do
      if [ "$i" -eq 0 ]; then header="$header ${names[$i]}"; else header="$header ∥ ${names[$i]}"; fi
    done
    echo ""
    # No heartbeat replay here: this group's progress lines were written to the gate's stdout
    # live, when the group was launched (see overlap_launch_group). Replaying a progress log at
    # this point is what made a run print nothing until its final flush.
    echo "$header"
  fi
  GROUP_PRODUCERS_VALID=1
  for i in "${!names[@]}"; do
    name="${names[$i]}"
    local transcript_relay_failed=0
    echo ""
    echo "[test-gate] >>> $name"
    if [ -f "$GATE_TMP/$name.log" ]; then
      if ! relay_transcript_file "$GATE_TMP/$name.log"; then
        echo "[test-infra] transcript-relay-failed phase=$name test-verdict=UNKNOWN" >&2
        RETAIN_GATE_TMP=1
        GROUP_PRODUCERS_VALID=0
        transcript_relay_failed=1
      fi
    fi
    report_phase_result "$name" "${waits[$i]:-UNKNOWN}" || GROUP_PRODUCERS_VALID=0
    if [ "${PLAN_HAS_PHASE_OBLIGATIONS:-0}" -eq 1 ] || [ "${GATE_RECEIPT_PROVENANCE:-0}" -eq 1 ]; then append_phase_occurrence "$name" "${metas[$i]:-}" "${waits[$i]:-MISSING}"; fi
    if [ "$transcript_relay_failed" -eq 1 ]; then
      report_phase_not_run "${name}-transcript-relay" "transcript relay failed"
    fi
  done
  # The group's span, epoch ms: its first member's start to its last member's end (each member's
  # .span receipt, written by overlap_launch_group). Printed only when every member left one.
  local span_start="" span_end="" member_start member_end
  for name in "${names[@]}"; do
    read -r member_start member_end 2>/dev/null < "$GATE_TMP/$name.span" || { span_start=""; break; }
    [[ "$member_start" =~ ^[0-9]+$ && "$member_end" =~ ^[0-9]+$ ]] || { span_start=""; break; }
    if [ -z "$span_start" ] || [ "$member_start" -lt "$span_start" ]; then span_start="$member_start"; fi
    if [ -z "$span_end" ] || [ "$member_end" -gt "$span_end" ]; then span_end="$member_end"; fi
  done
  if [ -n "$span_start" ]; then echo "[test-gate] overlap span group=$group start_ms=$span_start end_ms=$span_end"; fi
  return 0
}

# validate_node_group's contract, read from the members' receipts instead of the PHASE_* arrays
# (which only exist after the replay): every one of the group's registered producers joined with
# a non-INCONCLUSIVE status, and the group's producer records collect cleanly.
overlap_validate_group() {
  local group="$1" invocation_start="$2" i phase status saw=0
  # The group's producer validity is the JOIN-time fact, read from its receipt (see
  # overlap_join_group). A group whose receipt is absent -- `planned`, the one group the scheduler
  # never launches -- keeps reading the live variable, exactly as before.
  local joined_valid="${GROUP_PRODUCERS_VALID:-1}"
  if [ -f "$GATE_TMP/overlap-$group.producers-valid" ]; then
    joined_valid="$(cat "$GATE_TMP/overlap-$group.producers-valid")"
  fi
  for ((i=invocation_start; i<${#NODE_INVOCATION_PHASES[@]}; i++)); do
    phase="${NODE_INVOCATION_PHASES[$i]}"
    saw=1
    if [ ! -f "$GATE_TMP/$phase.rc" ]; then
      node_evidence_unknown "$group" "expected Node phase did not join"
      continue
    fi
    status="$(overlap_phase_status "$phase")"
    if [ "$status" = "3" ]; then
      NODE_EVIDENCE_VALID=0
      RETAIN_GATE_TMP=1
    fi
  done
  [ "$saw" -eq 1 ] || return 0
  if [ "$joined_valid" -ne 1 ]; then
    node_evidence_unknown "$group" "phase-group sidecars are uncertain"
  fi
  if ! collect_node_coverage "$GATE_TMP/node-coverage-$group.json" "$GATE_TMP/node-coverage-$group.stderr"; then
    node_evidence_unknown "$group" "Node producer records are incomplete or invalid"
  fi
  return 0
}

# phase_was_joined_valid, read from the receipts: the overlap path asks this before the group's
# rows exist (for example G3's lane gating on its own project's unit producer).
overlap_phase_was_joined_valid() {
  local phase="$1" status
  [ "$NODE_EVIDENCE_VALID" -eq 1 ] || return 1
  [ "${GROUP_PRODUCERS_VALID:-0}" -eq 1 ] || return 1
  [ -f "$GATE_TMP/$phase.rc" ] || return 1
  status="$(overlap_phase_status "$phase")"
  case "$status" in 3|UNKNOWN) return 1 ;; *) return 0 ;; esac
}

# Replay every launched group in the canonical group order. Called once, after the last group
# has been launched, so the summary rows and the transcript keep the exact order a sequential
# run produced.
#
# Every group is JOINED before any is replayed. A group's progress observer keeps
# writing to the gate's stdout until its own join, and deferred joins leave later groups running while an
# earlier one is replayed: a multi-MiB transcript relay interleaved with a live writer on a pipe
# whose reader has fallen behind is exactly what turns `cat` into "Resource temporarily
# unavailable" and an INCONCLUSIVE transcript-relay row. Joining first makes the replay the only
# writer, which is what the sequential flush always was. overlap_join_group is idempotent, so this
# changes no wait, only the moment each observer stops.
overlap_flush_groups() {
  local group
  for group in "$@"; do overlap_join_group "$group"; done
  for group in "$@"; do overlap_report_group "$group"; done
  return 0
}

# Replay whatever the scheduler launched, if anything. tools/lib-test-gate-summary.sh calls this
# from report_phase_not_run, so a row appended out of band (a skipped lane, a blocked
# prerequisite) can never appear ahead of a launched group's own rows.
overlap_flush_pending() {
  [ -n "${OVERLAP_LAUNCHED_GROUPS:-}" ] || return 0
  # shellcheck disable=SC2086
  overlap_flush_groups $OVERLAP_LAUNCHED_GROUPS
  return 0
}

# ─── Deferred joins, predicted coverage, the reconcile tail ────────────────────────
#
# The plain overlap launched G0/G1/G2/G3 at their build sites but still JOINED each of them a few lines later:
# G1 was joined before G2 was prepared, G2 before G3, G3 before planned. Only G0 therefore ever
# really overlapped anything. Deferral removes the three joins from the build sites and puts them in the
# one canonical flush, so a group starts the moment it is built.
#
# What the build sites actually READ from an earlier group decides what could be deferred, so it is
# worth naming exactly (re-measured here):
#   * G1 -> G2: NOTHING, except under --full, where G2's `root-full` inventory is the set of root
#     files G1 did NOT cover (root_full_inventory reads the collected coverage). That is a real
#     data dependency, so --full keeps the G1 join exactly where it was.
#   * G2 -> G3: nothing but the VALIDITY handoff (CTM_UNIT_VALID / MEMDA_UNIT_VALID). It is not a
#     data dependency -- the changed lanes read neither the unit lanes' files nor their coverage --
#     and deferral makes it a verdict-time gate instead of a launch-time one: the lanes are built, and
#     a unit lane that turns out INCONCLUSIVE at the flush still makes the run INCONCLUSIVE.
#   * G3 -> planned: THIS one is real. `run_remaining_node_owners` projects each project's required
#     files MINUS what the receipts prove covered, so planned could only start after G3 finished.
#     Deferral replaces "proven covered" with PREDICTED coverage -- the declared file list of every
#     launched G1-G3 lane -- and closes the difference afterwards with the reconcile tail.
#
# Hard rule the three pieces below are built to keep: nothing is dropped, and the overlap
# is only an ORDERING change. Predicted coverage is subtracted from the REQUIRED set, and every
# file the prediction claimed but the receipts did not prove is run by the reconcile tail -- so
# `required ⊆ (predicted ∪ reconcile ∪ actually-run)` holds by construction, and a run whose
# prediction could not be established at all falls back to the sequential contract (join first,
# then project) instead of to a smaller run.

# The launched groups that own Node invocations -- the ones whose declared file lists are the
# prediction. G0 is lint-only: it declares no file.
overlap_launched_node_groups() {
  local group
  for group in G1 G2 G3; do overlap_group_launched "$group" && printf '%s\n' "$group"; done
}

# Every lane name the launched G1-G3 groups declared, in canonical launch order.
overlap_launched_node_lanes() {
  local group name meta
  while IFS= read -r group; do
    while IFS=$'\t' read -r name meta; do
      [ -n "$name" ] && printf '%s\n' "$name"
    done < "$GATE_TMP/overlap-$group.meta"
  done < <(overlap_launched_node_groups)
}

# Record "<group> <invocation-start>" where the sequential call site would have joined it. The
# invocation start is the NODE_INVOCATION_PHASES index the group's build block captured, so the
# flush validates exactly the same phases the sequential gate validated at that point.
overlap_defer_join() {
  local group="$1" invocation_start="$2"
  overlap_group_launched "$group" || return 0
  OVERLAP_DEFERRED_JOINS+=("$group $invocation_start")
  return 0
}

# Join and validate every deferred group, in canonical group order, exactly once. Idempotent, so
# the planned-group paths and the safety net can all call it.
#
# Every group is JOINED before any group is validated. overlap_validate_group walks
# NODE_INVOCATION_PHASES from its own registered start to the END of the array, and the array holds
# every group prepared so far -- so a join interleaved with a validation makes the earlier group
# read a LATER group's phases as "expected Node phase did not join": their `.rc` receipts only exist
# once their own join has waited for them. G1 was the one group that hit it (it is validated first,
# before any row has forced the pending flush that joins the others), and that bogus UNKNOWN set
# NODE_EVIDENCE_VALID=0, which then skipped the whole planned group with "remaining owner group was
# not fully prepared". Joining first is the invariant overlap_flush_groups already relies on, and it
# is the smaller change: the two calls in the other order, no new parameter and no index arithmetic.
overlap_join_deferred_groups() {
  [ "$OVERLAP_DEFERRED_JOINED" -eq 0 ] || return 0
  OVERLAP_DEFERRED_JOINED=1
  local pair group invocation_start
  for pair in ${OVERLAP_DEFERRED_JOINS[@]+"${OVERLAP_DEFERRED_JOINS[@]}"}; do
    group="${pair%% *}"
    overlap_join_group "$group"
  done
  for pair in ${OVERLAP_DEFERRED_JOINS[@]+"${OVERLAP_DEFERRED_JOINS[@]}"}; do
    group="${pair%% *}"
    invocation_start="${pair##* }"
    overlap_validate_group "$group" "$invocation_start"
  done
  return 0
}

# The declared file list of ONE launched lane, read from its own gate-invocation START record --
# the same record the coverage validator later proves the completed run against, so for a lane
# that finishes, "declared" and "proven" are the same set and the reconcile tail is empty.
# A member writes the record once the slot broker admitted it (tools/test-runner-adapter), so this
# waits for it -- bounded, and abandoned the moment the member's own rc receipt exists, because
# from then on the record can no longer appear and waiting would only delay the fallback.
overlap_lane_declared_files() {
  local lane="$1" out="$2" index dir deadline
  index="$(node_invocation_index "$lane")" || return 1
  dir="${NODE_INVOCATION_DIRS[$index]}"
  [ -n "$dir" ] || return 1
  deadline=$((SECONDS + ${CTM_GATE_DECLARATION_WAIT_S:-60}))
  while [ ! -f "$dir/started.json" ]; do
    [ ! -f "$GATE_TMP/$lane.rc" ] || return 1
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 0.2
  done
  node -e '
    const fs = require("node:fs");
    let record;
    try { record = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(1); }
    if (!record || !Array.isArray(record.requestedFiles)) process.exit(1);
    for (const file of record.requestedFiles) if (typeof file === "string" && file) process.stdout.write(file + "\n");
  ' "$dir/started.json" > "$out" || return 1
  return 0
}

# Predicted coverage: the union of the declared file lists of every node lane this run launched in
# G1-G3. Written to predicted-coverage.txt under $GATE_TMP, sorted and deduped. Returns non-zero when ANY
# launched lane's declaration was unavailable -- an incomplete prediction is not a coverage claim,
# and the caller must fall back to the receipts rather than project from it.
overlap_predicted_coverage() {
  local out="$1" lane tmp rc=0
  local lanes=()
  : > "$out"
  while IFS= read -r lane; do lanes+=("$lane"); done < <(overlap_launched_node_lanes)
  for lane in ${lanes[@]+"${lanes[@]}"}; do
    tmp="$GATE_TMP/declared-$lane.txt"
    if overlap_lane_declared_files "$lane" "$tmp"; then
      cat "$tmp" >> "$out"
    else
      rc=1
    fi
  done
  LC_ALL=C sort -u "$out" -o "$out" 2>/dev/null || true
  return "$rc"
}

# The plan's REQUIRED files for one project, ignoring every receipt: the coverage CLI projects
# coverage "∅" when it is given no invocation directory. The prediction path needs the required
# side on its own, because it subtracts PREDICTED coverage where project_node_files subtracts
# proven coverage.
plan_project_files_all() {
  local project="$1" out="$2"
  if ! ensure_node_evidence; then return 1; fi
  local args=(project --project "$project" --repo-root "$ROOT" --tree "$NODE_GATE_TREE")
  if [ -n "$PLAN_PERSISTED_FILE" ]; then args+=(--plan "$PLAN_PERSISTED_FILE"); fi
  node "$SCRIPT_ROOT/tools/test-gate-coverage.js" "${args[@]}" > "$out" 2>/dev/null
}

# REQUIRED project files minus the predicted set, as a NUL-separated list (the shape the planned
# group's file readers expect). Both sides are sorted plain text; LC_ALL=C keeps the collation the
# two writers agree on.
remaining_from_prediction() {
  local project="$1" predicted="$2" out="$3"
  local all="$GATE_TMP/predicted-required-$project.nul" all_txt="$GATE_TMP/predicted-required-$project.txt"
  plan_project_files_all "$project" "$all" || return 1
  tr '\0' '\n' < "$all" | LC_ALL=C sort -u > "$all_txt"
  LC_ALL=C comm -23 "$all_txt" "$predicted" | tr '\n' '\0' > "$out"
  return 0
}

# REQUIRED project files that the reconcile set names, as a NUL-separated list. The reconcile set
# is already (declared MINUS proven); intersecting it with the plan's required set keeps the tail
# on obligations, exactly like every other owner group, and never re-runs a non-obligation. The
# required side is the file remaining_from_prediction already wrote for the planned projection, so
# this costs no second projection walk.
reconcile_project_files() {
  local project="$1" missing_txt="$2" out="$3"
  local all="$GATE_TMP/predicted-required-$project.nul" all_txt="$GATE_TMP/predicted-required-$project.txt"
  if [ ! -f "$all_txt" ]; then
    plan_project_files_all "$project" "$all" || return 1
    tr '\0' '\n' < "$all" | LC_ALL=C sort -u > "$all_txt"
  fi
  LC_ALL=C comm -12 "$all_txt" "$missing_txt" | tr '\n' '\0' > "$out"
  return 0
}

# The reconcile tail: every file a launched G1-G3 lane DECLARED and its receipts did not
# prove covered -- the only difference predicted coverage can introduce. A lane whose invocation
# never completed (the case this tail exists for) proves nothing, and every file it declared is
# reconciled here. Runs through the same per-project owner command the planned group uses, one
# phase per project that owns a file, so a file here is run, reported and covered exactly as it
# would have been. An empty tail is a printed `SKIP reconcile-tail (0 files)` and nothing else.
run_reconcile_tail() {
  [ "$GATE_DEFER_JOINS" -eq 1 ] || return 0
  [ "$OVERLAP_PREDICTED_USED" -eq 1 ] || return 0
  local predicted="$GATE_TMP/predicted-coverage.txt"
  local proven_json="$GATE_TMP/reconcile-proven-lane.json" proven_txt="$GATE_TMP/reconcile-proven.txt"
  local missing_txt="$GATE_TMP/reconcile-missing.txt"
  local lane index dir lane_args
  : > "$proven_txt"
  # Only a lane whose invocation COMPLETED can prove anything, and it proves exactly the files it
  # declared. Reading one lane at a time (rather than every invocation directory at once) is what
  # keeps an unreadable lane from making its SIBLINGS look unproven: a lane that cannot be read
  # here simply proves nothing, so only its own declared files stay in the reconcile set and no
  # file any lane did prove can be run a second time.
  while IFS= read -r lane; do
    index="$(node_invocation_index "$lane")" || continue
    dir="${NODE_INVOCATION_DIRS[$index]}"
    [ -n "$dir" ] || continue
    [ -f "$dir/started.json" ] && [ -f "$dir/completed.json" ] || continue
    lane_args=(collect --repo-root "$ROOT" --tree "$NODE_GATE_TREE" --invocation "$dir")
    if [ -n "$PLAN_PERSISTED_FILE" ]; then lane_args+=(--plan "$PLAN_PERSISTED_FILE"); fi
    if ! node "$SCRIPT_ROOT/tools/test-gate-coverage.js" "${lane_args[@]}" > "$proven_json" 2> "$GATE_TMP/reconcile-proven-$lane.stderr" \
      || ! node -e 'const fs=require("node:fs"),v=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); if(!v||!Array.isArray(v.coveredFiles)||v.coveredFiles.some((f)=>typeof f!=="string")) process.exit(1); process.stdout.write(v.coveredFiles.map((f)=>f+"\n").join(""))' "$proven_json" >> "$proven_txt"; then
      echo "[test-gate] reconcile-tail: receipts unreadable for $lane; its declared files stay reconciled"
    fi
  done < <(overlap_launched_node_lanes)
  LC_ALL=C sort -u "$proven_txt" -o "$proven_txt"
  LC_ALL=C comm -23 "$predicted" "$proven_txt" > "$missing_txt" 2>/dev/null || true
  if [ ! -s "$missing_txt" ]; then
    echo "[test-gate] SKIP reconcile-tail (0 files)"
    return 0
  fi

  local project list_file total=0
  local reconcile_projects=() reconcile_files=()
  for project in root shared-storage create-memda installer ctm memda; do
    list_file="$GATE_TMP/reconcile-tail-${project}.nul"
    if ! reconcile_project_files "$project" "$missing_txt" "$list_file"; then
      node_evidence_unknown "reconcile-tail" "reconcile projection failed for $project"
      return 1
    fi
    if [ -s "$list_file" ]; then
      reconcile_projects+=("$project")
      reconcile_files+=("$list_file")
      total=$((total + $(tr -cd '\0' < "$list_file" | wc -c)))
    fi
  done
  if [ "${#reconcile_projects[@]}" -eq 0 ]; then
    echo "[test-gate] SKIP reconcile-tail (0 files)"
    return 0
  fi
  echo "[test-gate] reconcile-tail: $total declared file(s) were not covered by their lane's receipts"

  local i phase invocation_start phase_start command wrapped file
  local files=()
  for i in "${!reconcile_projects[@]}"; do
    project="${reconcile_projects[$i]}"
    list_file="${reconcile_files[$i]}"
    phase="reconcile-tail-$project"
    files=()
    while IFS= read -r -d '' file; do files+=("$file"); done < "$list_file"
    invocation_start=${#NODE_INVOCATION_PHASES[@]}
    phase_start=${#PHASE_NAMES[@]}
    if ! prepare_node_phase "$phase"; then
      node_evidence_unknown "reconcile-tail" "reconcile phase preparation failed"
      return 1
    fi
    if ! command="$(project_phase_command "$project" "$phase" "${files[@]}")"; then
      node_evidence_unknown "reconcile-tail" "reconcile phase command could not be built"
      return 1
    fi
    if ! wrapped="$(phase_cmd "$phase" "$command")"; then
      node_evidence_unknown "reconcile-tail" "reconcile phase transport could not be built"
      return 1
    fi
    run_phase "$phase" "$wrapped"
    validate_node_group "$phase" "$invocation_start" "$phase_start"
  done
  return 0
}

# Dependency truth first: every mode
# (--commit, --fast, --full; --merged-tree re-invokes this script inside
# its worktree) checks, in milliseconds, that the install it borrows satisfies
# every package.json before any other phase starts. A missing declared dependency
# otherwise surfaces as scattered test failures an hour in. Check only -- the gate
# never installs; the doctor's output names the remedy.
# A PASS is a preflight, not a phase: one line, no PHASE_NAMES entry, nothing in
# the summary. Only a FAIL registers as a phase result and stops the gate.
# Landing bootstrap: the landing runner can hand this gate a tree an OLDER landing code
# built (six cachePaths, whole-directory node_modules links), so the linked package trees this gate
# needs -- a workspace package and its in-repo runtime -- can be missing from it. Repair ROOT itself, before the
# deps check, from the canonical checkout its git common dir names. Admission is the landing runner's
# own contract (packages/ctm/lib/landing/gate.js passes LAND_TRAIN/LAND_JOB/LAND_TOKEN): the
# canonical LAND_TRAIN must BE this tree and the job/token pair must be present. The token is only
# tested for non-emptiness -- never logged -- and an ordinary --root worktree without landing
# admission is never touched. The materializer is ROOT's own deps-doctor: the tree under test.
if [ -n "${LAND_TRAIN:-}" ] && [ -n "${LAND_JOB:-}" ] && [ -n "${LAND_TOKEN:-}" ]; then
  LAND_TRAIN_CANON="$(cd "$LAND_TRAIN" 2>/dev/null && pwd -P)"
  if [ -n "$LAND_TRAIN_CANON" ] && [ "$LAND_TRAIN_CANON" = "$ROOT" ]; then
    if [ ! -f "$ROOT/tools/deps-doctor.js" ] || [ ! -f "$ROOT/tools/lib-tree-subs.sh" ]; then
      emit_fatal_verdict "landing dependency bootstrap could not resolve the canonical checkout for $ROOT"
      exit 1
    fi
    # ctm_dep_source is the ONE --source rule -- ROOT when it has installs, else the
    # canonical checkout a train worktree with none is repaired from.
    # --fallback-source carries the SAME canonical checkout as a per-project second
    # source. Here it repeats --source by construction, so the repair this block already performs is
    # unchanged; the flag is present because every materialize site wires it the same way.
    . "$ROOT/tools/lib-tree-subs.sh"
    CANONICAL_SOURCE="$(ctm_dep_source "$ROOT")"
    if [ "$CANONICAL_SOURCE" != "$ROOT" ]; then
      echo "[test-gate] materializing $ROOT dependencies from $CANONICAL_SOURCE (landing job $LAND_JOB)"
      if ! node "$ROOT/tools/deps-doctor.js" --materialize --source "$CANONICAL_SOURCE" --fallback-source "$(ctm_dep_fallback "$ROOT")" --target "$ROOT"; then
        emit_fatal_verdict "landing dependency bootstrap failed for $ROOT"
        exit 1
      fi
    fi
  fi
fi
DEPS_DOCTOR="$SCRIPT_ROOT/tools/deps-doctor.js"
# The remedy a FAIL prints must name a directory the reader can still reach. Under
# --staged-snapshot the gate is pointed at the hook's throwaway snapshot (--root $ROOT under
# /tmp), so `npm ci --prefix <snapshot>/<sub>` names a path that is gone by the time the agent
# reads it. gate_run_origin_worktree names the checkout that actually triggered the run; the same
# package dir under THAT dir is the one to repair. A direct run has no broker context, so the origin
# IS $ROOT -- the --tree dir itself -- and then the flag is not passed at all: every line such a run
# prints is byte-identical to what it printed before.
DEPS_REMEDY_ROOT="$(gate_run_origin_worktree)"
[ -n "$DEPS_REMEDY_ROOT" ] || DEPS_REMEDY_ROOT="$ROOT"
DEPS_TREE_ARGS=()
if [ "$DEPS_REMEDY_ROOT" != "$ROOT" ]; then DEPS_TREE_ARGS=(--remedy-root "$DEPS_REMEDY_ROOT"); fi
DEPS_STARTED_MS="$(node -e 'process.stdout.write(String(Date.now()))')"
if [ -f "$DEPS_DOCTOR" ]; then
  DEPS_OUTPUT="$(node "$DEPS_DOCTOR" --tree "$ROOT" ${DEPS_TREE_ARGS[@]+"${DEPS_TREE_ARGS[@]}"} 2>&1)"
  DEPS_RC=$?
else
  DEPS_OUTPUT="deps: deps-doctor missing ($DEPS_DOCTOR)"
  DEPS_RC=1
fi
DEPS_MS=$(( $(node -e 'process.stdout.write(String(Date.now()))') - DEPS_STARTED_MS ))
if [ "$DEPS_RC" -eq 0 ]; then
  echo "[test-gate] deps OK ($(printf '%s\n' "$DEPS_OUTPUT" | grep -c .) package dirs, ${DEPS_MS} ms)"
else
  echo ""
  echo "[test-gate] >>> deps"
  printf '%s\n' "$DEPS_OUTPUT"
  echo "$DEPS_RC" > "$GATE_TMP/deps.rc"
  echo "$(( DEPS_MS / 1000 ))" > "$GATE_TMP/deps.sec"
  echo "cpu-s ?, cores ?, idle@start ?, foreign-test-procs ?" > "$GATE_TMP/deps.detail"
  report_phase_result "deps"
  TOTAL_SECONDS=$((SECONDS - GATE_START))
  HOST_SAMPLE_END="$(node "$SCRIPT_ROOT/tools/test-host-sample.js" --sample-ms 200 --exclude "$$" 2>/dev/null || echo 'cores=? idle=? foreign=? load1=? pageouts=?')"
  HOST_IDLE_END="$(host_sample_field "$HOST_SAMPLE_END" idle)"
  HOST_LOAD_END="$(host_sample_field "$HOST_SAMPLE_END" load1)"
  HOST_PAGEOUTS_END="$(host_sample_field "$HOST_SAMPLE_END" pageouts)"
  print_gate_summary
  exit 1
fi

# Change-class routing -- --commit ONLY.
# --fast/--full/--changed are untouched: phase_selected() is a no-op pass
# whenever MODE_COMMIT=0.
SELECTED_PHASES=""
CLASSES_SUMMARY=""
GATE_SKIP_LOCK=0
source "$SCRIPT_ROOT/tools/lib-test-gate-classes.sh"

# The `derived` path class. tools/lib-test-gate-classes.sh's
# classify_one_path() checks membership in DERIVED_PATHS FIRST and calls those paths `derived`:
# generated files (`.ctm.json#landing.refresh[].paths` / `landing.regenerate[].paths`) never
# widen the phase list and never set SHELL_CLASS_BROAD. The helper reads the tree being gated
# (`--root`, never SCRIPT_ROOT: the class is a property of the change, not of the gate's own
# checkout) and prints its reason on stderr when the config is missing or unparsable, leaving
# DERIVED_PATHS empty -- classification is then byte-identical to base.
DERIVED_PATHS="$(node "$SCRIPT_ROOT/tools/landing-derived-paths.js" --root "$ROOT" || true)"

# The plan is evidence and the tree is diffed once.
# tools/test-plan.js owns the ONE git diff a --commit run needs; its `classes`
# field (the exact class names tools/lib-test-gate-classes.sh computes) lets this
# script derive CLASSES_SUMMARY/SELECTED_PHASES from the plan's own change list
# instead of running a second, separate `git diff` first. Every --commit run
# persists its plan under <root>/tests/.results/plan-<GATE_STARTED_AT_MS>-<pid>.json
# -- even a docs-only or empty-delta commit gets one, before any phase
# selection happens.
PLAN_EXECUTION=0
PLAN_BROAD_FALLBACK=0
SHELL_CLASS_BROAD=0
PLAN_FILE="$GATE_TMP/test-plan.json"
PLAN_PERSISTED_FILE=""
PLAN_BASE=""
PLAN_MODE=""
PLAN_BUILT=0
PLAN_HAS_NODE_OBLIGATIONS=0
PLAN_HAS_PHASE_OBLIGATIONS=0
PLAN_REQUIRED_FILES_NUL="$GATE_TMP/required-node-files.nul"

# Every gate run leaves ONE <root>/tests/.results/
# node-evidence.XXXXXX dir behind, because the phase's completed.json names the
# receipt INSIDE it (tools/test-gate-coverage.js receiptForCompletion lstat's it
# after the phase) and the dir must therefore outlive the gate process.
# gate_cleanup only owns WT_DIR/GATE_TMP, so nothing ever removed them.
# Policy (the retainCleanOutput shape): keep the newest 20 by mtime -- a
# concurrent gate in this worktree may still own one of them, so age alone is
# never enough -- and remove only what is ALSO older than 7 days, one printed
# line per removal. The current root is never a candidate.
# Portable (macOS bash 3.2 + Linux): `ls -1dt` for the newest-first listing and
# POSIX `find -maxdepth 0 -mtime +7` for the age test; no arrays (bash 3.2
# `set -u` + `"${a[@]}"` on an empty array is an error) and no GNU-only flags.
reap_stale_node_evidence() {
  local results="$1" current="$2" protected="${3:-}" dir
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    [ "$dir" = "$current" ] && continue
    # A root named by --resume-from is LIVE proof for THIS invocation, so it is
    # never reaped even when it is both older than 7 days and past the newest-20 cutoff.
    [ -n "$protected" ] && [ "$dir" = "$protected" ] && continue
    [ -d "$dir" ] || continue
    [ -L "$dir" ] && continue
    [ -n "$(find "$dir" -maxdepth 0 -mtime +7 2>/dev/null)" ] || continue
    if rm -rf -- "$dir" 2>/dev/null; then
      echo "[test-gate] node-evidence reaped: $dir"
    fi
  done < <(ls -1dt "$results"/node-evidence.* 2>/dev/null | tail -n +21)
  return 0
}

ensure_node_evidence() {
  local results_dir results_real tree
  NODE_EVIDENCE_NEEDED=1
  if [ -z "$NODE_EVIDENCE_ROOT" ]; then
    if [ -n "$EVIDENCE_ROOT_OVERRIDE" ]; then
      # The explicit base was validated once at startup and is already
      # canonical and private. It is caller-owned durable proof, not transient
      # local scratch, so the local age/count reaper never runs against it;
      # the unique node-evidence.XXXXXX child below is still 0700 and canonical.
      results_real="$EVIDENCE_ROOT_OVERRIDE"
    else
      results_dir="$ROOT/tests/.results"
      if ! mkdir -p "$results_dir"; then return 1; fi
      if ! results_real="$(cd "$results_dir" 2>/dev/null && pwd -P)" || [ -z "$results_real" ]; then return 1; fi
    fi
    if ! NODE_EVIDENCE_ROOT="$(mktemp -d "$results_real/node-evidence.XXXXXX" 2>/dev/null)" || [ -z "$NODE_EVIDENCE_ROOT" ]; then return 1; fi
    if ! chmod 700 "$NODE_EVIDENCE_ROOT"; then return 1; fi
    if ! NODE_EVIDENCE_ROOT="$(cd "$NODE_EVIDENCE_ROOT" 2>/dev/null && pwd -P)" || [ -z "$NODE_EVIDENCE_ROOT" ]; then return 1; fi
    if [ -z "$EVIDENCE_ROOT_OVERRIDE" ]; then
      reap_stale_node_evidence "$results_real" "$NODE_EVIDENCE_ROOT" "${RESUME_FROM_ROOT:-}"
    fi
    # A chained resume must not lose banked work. Attempt N+1 resumes from root N, but
    # a phase that never ran in N+1 (dependency INCONCLUSIVE, admission expiry before start) leaves
    # NO receipt for that phase in N+1, so attempt N+2 resuming from N+1 would re-run it from
    # scratch. Record THIS invocation's own --resume-from source in the new root so
    # resume_receipt_for_phase can follow the chain back to the newest receipt that still exists.
    # Written once, at creation, beside the phase dirs (never inside them). Best-effort: an
    # unwritable chain record only costs the next attempt a full run.
    if [ -n "$RESUME_FROM_ROOT" ]; then
      printf '%s\n' "$RESUME_FROM_ROOT" > "$NODE_EVIDENCE_ROOT/resume-source" 2>/dev/null || true
    fi
    NODE_COVERAGE_REPORT="$NODE_EVIDENCE_ROOT/coverage.json"
    NODE_COVERAGE_JSON="$GATE_TMP/node-coverage-collection.json"
  fi
  if [ "$NODE_GATE_TREE_ATTEMPTED" -eq 0 ]; then
    NODE_GATE_TREE_ATTEMPTED=1
    if ! tree="$(git -C "$ROOT" rev-parse 'HEAD^{tree}' 2>/dev/null)" || ! [[ "$tree" =~ ^[a-f0-9]{40}$ ]]; then return 1; fi
    NODE_GATE_TREE="$tree"
  fi
  [ -n "$NODE_GATE_TREE" ] || return 1
  return 0
}

node_invocation_args() {
  local phase="$1" index dir quoted resume
  if ! index="$(node_invocation_index "$phase")"; then return 1; fi
  dir="${NODE_INVOCATION_DIRS[$index]}"
  [ -n "$dir" ] || return 1
  printf -v quoted '%q' "$dir"
  printf ' --gate-invocation %s' "$quoted"
  if [ -n "$PLAN_PERSISTED_FILE" ]; then
    printf -v quoted '%q' "$PLAN_PERSISTED_FILE"
    printf ' --plan %s' "$quoted"
  fi
  # Hand this phase the matching prior partial receipt, if any. The
  # runner validates it (tree/lane/plan/inventory/flags) and refuses on any
  # mismatch, so a stale or foreign root only ever costs a normal full run.
  if resume="$(resume_receipt_for_phase "$phase")"; then
    printf -v quoted '%q' "$resume"
    printf ' --resume-from %s' "$quoted"
  fi
}

# The newest prior partial receipt for one phase under the caller's
# --resume-from root, or a non-zero exit when there is none. TWO layouts name a file
# inside the root, and both keep the phase's started.json as a sibling
# (planResume refuses a receipt without one):
#   * the prepared invocation dir itself -- `project_result_environment` binds
#     <PROJECT>_TEST_RESULT_PATH to <invocationDir>/result.json, which is where
#     ctm-full/memda-full (and their unit/changed/selected siblings) write theirs;
#   * `artifacts/run-*/result.json`, the run dir the slot wrapper
#     (tools/with-test-slots.js) creates, which is where root-full writes its own.
# The newest of the two is the attempt that most recently ran, and its result.json is
# the partial receipt the launcher banked before the admission expiry.
resume_receipt_for_phase() {
  local phase="$1" root="$RESUME_FROM_ROOT" newest source depth=0
  [ -n "$RESUME_FROM_ROOT" ] || return 1
  # Follow the resume chain. Within one root the newest of the two layouts wins; if
  # this root holds NO receipt for the phase (a chained attempt that never ran it), fall back to
  # the root IT resumed from -- recorded as <root>/resume-source by ensure_node_evidence. Bounded
  # depth so a malformed/self-referential chain can never loop. Never crosses a different tree:
  # even if a stale chain names a foreign root, planResume (tools/test-resume-receipt.js) refuses a
  # receipt whose tree differs, so the worst case is a normal full run.
  while [ -n "$root" ] && [ "$depth" -lt 16 ]; do
    newest="$(ls -1dt "$root/$phase/result.json" "$root/$phase/artifacts"/run-*/result.json 2>/dev/null | head -n 1)"
    if [ -n "$newest" ] && [ -f "$newest" ]; then
      printf '%s' "$newest"
      return 0
    fi
    source=""
    if [ -f "$root/resume-source" ]; then
      IFS= read -r source < "$root/resume-source" 2>/dev/null || source=""
    fi
    [ -n "$source" ] && [ -d "$source" ] || return 1
    root="$source"
    depth=$((depth + 1))
  done
  return 1
}

node_invocation_positionals() {
  local phase="$1" index dir plan quoted_dir quoted_plan
  if ! index="$(node_invocation_index "$phase")"; then return 1; fi
  dir="${NODE_INVOCATION_DIRS[$index]}"
  [ -n "$dir" ] || return 1
  plan="${PLAN_PERSISTED_FILE:-}"
  printf -v quoted_dir '%q' "$dir"
  printf -v quoted_plan '%q' "$plan"
  printf 'set -- %s %s; ' "$quoted_dir" "$quoted_plan"
}

prepare_node_phase() {
  local phase="$1" index dir rc
  index=${#NODE_INVOCATION_PHASES[@]}
  NODE_INVOCATION_PHASES+=("$phase")
  NODE_INVOCATION_DIRS+=("")
  if ! ensure_node_evidence; then
    NODE_EVIDENCE_VALID=0
    RETAIN_GATE_TMP=1
    report_phase_not_run "node-evidence-prepare-$phase" "invocation root or tree unavailable"
    return 1
  fi
  dir="$NODE_EVIDENCE_ROOT/$phase"
  NODE_INVOCATION_DIRS[$index]="$dir"
  local args=(prepare --directory "$dir" --phase "$phase" --repo-root "$ROOT" --tree "$NODE_GATE_TREE")
  if [ -n "$PLAN_PERSISTED_FILE" ]; then args+=(--plan "$PLAN_PERSISTED_FILE"); fi
  node "$SCRIPT_ROOT/tools/test-gate-coverage.js" "${args[@]}" >/dev/null 2>"$GATE_TMP/node-prepare-$phase.stderr"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    NODE_EVIDENCE_VALID=0
    RETAIN_GATE_TMP=1
    report_phase_not_run "node-evidence-prepare-$phase" "invocation preparation failed"
    return 1
  fi
  return 0
}

# Is this invocation directory a PRODUCER? Only a directory whose producer published its start
# record is. prepare_node_phase writes request.json for every phase it registers, so a directory the
# gate prepared and then never started -- a lane whose command died before the runner published its
# start record, or a group prepared and then never launched -- holds request.json and nothing else.
#
# Handing such a directory to the coverage walk fails the WHOLE walk on the missing
# start record (tools/test-gate-coverage.js#validateStarted), and that one refusal is then reported by
# every collector as "Node producer records are incomplete or invalid" -- the cascade, and a claim
# that is not true of any collector's own producers. Skipping the directory leaves its files MISSING
# coverage (the plan's required set is untouched, so nothing here can turn not-run into PASS).
# run_reconcile_tail already reads a lane's coverage this way (`[ -f "$dir/started.json" ]`).
node_invocation_started() {
  [ -n "${1:-}" ] && [ -f "$1/started.json" ]
}

# A group that was PREPARED and then abandoned before its launch left registered
# phases with no producer at all -- request.json and nothing else. run_remaining_node_owners starts a
# group only after its own abort check, so nothing from `start` on will ever run. Report each such
# phase not-run, exactly as every other never-ran phase is reported (its files then stay MISSING
# coverage -- the plan's required set is untouched, so this can never turn not-run into PASS), and
# drop it from the invocation arrays: a later validation loop must not read the absent `.rc` receipt
# of a phase that was never launched as "expected Node phase did not join". Entries before `start`,
# and any entry in the range that DID start, are kept exactly as they were.
node_abandon_unstarted_phases() {
  local start="${1:-0}" i phase dir
  local kept_phases=() kept_dirs=()
  for ((i=0; i<${#NODE_INVOCATION_PHASES[@]}; i++)); do
    phase="${NODE_INVOCATION_PHASES[$i]}"
    dir="${NODE_INVOCATION_DIRS[$i]:-}"
    if [ "$i" -lt "$start" ] || node_invocation_started "$dir"; then
      kept_phases+=("$phase")
      kept_dirs+=("$dir")
      continue
    fi
    report_phase_not_run "$phase" "invocation was prepared but never started"
  done
  NODE_INVOCATION_PHASES=(${kept_phases[@]+"${kept_phases[@]}"})
  NODE_INVOCATION_DIRS=(${kept_dirs[@]+"${kept_dirs[@]}"})
  return 0
}

collect_node_coverage() {
  local outfile="$1" errfile="$2" rc dir
  if ! ensure_node_evidence; then return 1; fi
  local args=(collect --repo-root "$ROOT" --tree "$NODE_GATE_TREE")
  if [ -n "$PLAN_PERSISTED_FILE" ]; then args+=(--plan "$PLAN_PERSISTED_FILE"); fi
  if [ "${#NODE_INVOCATION_DIRS[@]}" -gt 0 ]; then
    for dir in "${NODE_INVOCATION_DIRS[@]}"; do
      node_invocation_started "$dir" || continue
      args+=(--invocation "$dir")
    done
  fi
  node "$SCRIPT_ROOT/tools/test-gate-coverage.js" "${args[@]}" > "$outfile" 2> "$errfile"
  rc=$?
  [ "$rc" -eq 0 ] || return 1
  node -e 'const fs=require("node:fs"),v=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); if(!v||!Array.isArray(v.coveredFiles)||v.coveredFiles.some(x=>typeof x!=="string")) process.exit(1); for(const file of v.coveredFiles) process.stdout.write(file+"\0")' "$outfile" > "$GATE_TMP/node-covered-files.nul" 2>/dev/null
}

node_evidence_unknown() {
  local group="$1" reason="$2" known=0 item
  NODE_EVIDENCE_VALID=0
  RETAIN_GATE_TMP=1
  if [ "${#NODE_UNKNOWN_GROUPS[@]}" -gt 0 ]; then
    for item in "${NODE_UNKNOWN_GROUPS[@]}"; do [ "$item" = "$group" ] && known=1; done
  fi
  if [ "$known" -eq 0 ]; then
    NODE_UNKNOWN_GROUPS+=("$group")
    report_phase_not_run "node-evidence-$group" "$reason"
  fi
}

phase_status_since() {
  local phase="$1" start="$2" i
  for ((i=${#PHASE_NAMES[@]}-1; i>=start; i--)); do
    if [ "${PHASE_NAMES[$i]}" = "$phase" ]; then
      printf '%s\n' "${PHASE_STATUSES[$i]}"
      return 0
    fi
  done
  return 1
}

phase_was_joined_valid() {
  local phase="$1" phase_start="$2" status
  [ "$NODE_EVIDENCE_VALID" -eq 1 ] || return 1
  [ "${GROUP_PRODUCERS_VALID:-0}" -eq 1 ] || return 1
  if ! status="$(phase_status_since "$phase" "$phase_start")"; then return 1; fi
  case "$status" in 3|UNKNOWN) return 1 ;; *) return 0 ;; esac
}

validate_node_group() {
  local group="$1" invocation_start="$2" phase_start="$3" i phase status saw=0
  for ((i=invocation_start; i<${#NODE_INVOCATION_PHASES[@]}; i++)); do
    phase="${NODE_INVOCATION_PHASES[$i]}"
    saw=1
    if ! status="$(phase_status_since "$phase" "$phase_start")"; then
      node_evidence_unknown "$group" "expected Node phase did not join"
      continue
    fi
    if [ "$status" = "3" ]; then
      NODE_EVIDENCE_VALID=0
      RETAIN_GATE_TMP=1
    fi
  done
  [ "$saw" -eq 1 ] || return 0
  # Group-level infrastructure phases (for example progress-observer shutdown)
  # are appended to the same phase snapshot but are not registered producers.
  # Any such UNKNOWN status still invalidates this Node group's evidence.
  for ((i=phase_start; i<${#PHASE_STATUSES[@]}; i++)); do
    if [ "${PHASE_STATUSES[$i]}" = "3" ]; then
      NODE_EVIDENCE_VALID=0
      RETAIN_GATE_TMP=1
    fi
  done
  if [ "${GROUP_PRODUCERS_VALID:-1}" -ne 1 ]; then
    node_evidence_unknown "$group" "phase-group sidecars are uncertain"
  fi
  if ! collect_node_coverage "$GATE_TMP/node-coverage-$group.json" "$GATE_TMP/node-coverage-$group.stderr"; then
    node_evidence_unknown "$group" "Node producer records are incomplete or invalid"
  fi
}

project_node_files() {
  local project="$1" outfile="$2" errfile="$3" rc dir
  if ! ensure_node_evidence; then return 1; fi
  local args=(project --project "$project" --repo-root "$ROOT" --tree "$NODE_GATE_TREE")
  if [ -n "$PLAN_PERSISTED_FILE" ]; then args+=(--plan "$PLAN_PERSISTED_FILE"); fi
  if [ "${#NODE_INVOCATION_DIRS[@]}" -gt 0 ]; then
    for dir in "${NODE_INVOCATION_DIRS[@]}"; do
      node_invocation_started "$dir" || continue
      args+=(--invocation "$dir")
    done
  fi
  node "$SCRIPT_ROOT/tools/test-gate-coverage.js" "${args[@]}" > "$outfile" 2> "$errfile"
  rc=$?
  [ "$rc" -eq 0 ]
}

root_full_inventory() {
  local list_file="$1" covered_json="$2"
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const root = process.argv[1], coveredJson = process.argv[2];
    const planner = require(path.join(root, "tools/test-plan.js"));
    const covered = JSON.parse(fs.readFileSync(coveredJson, "utf8"));
    if (!covered || !Array.isArray(covered.coveredFiles)) process.exit(2);
    const seen = new Set(covered.coveredFiles);
    const files = planner.inventory(root).filter((file) => planner.projectFor(file) === "root" && !file.startsWith("tests/fixtures/") && !seen.has(file));
    process.stdout.write(files.map((file) => file + "\0").join(""));
  ' "$ROOT" "$covered_json" > "$list_file"
}

# One extra-full project's own full-tier inventory. Same source of truth as every other
# project's inference -- the planner's PROJECT_TIERS entry (tools/test-plan.js) -- so a suite moved
# into one of that project's test roots is covered without a second list here. Nothing else in the
# gate runs those files, so unlike root_full_inventory there is no already-covered set to subtract.
# The project id is an ARGUMENT, never a literal, for the export reason extra_full_phases gives.
project_full_inventory() {
  local list_file="$1" project="$2"
  node -e '
    const path = require("node:path");
    const root = process.argv[1];
    const project = process.argv[2];
    const planner = require(path.join(root, "tools/test-plan.js"));
    const files = planner.inventory(root).filter((file) => planner.projectFor(file, root) === project);
    process.stdout.write(files.map((file) => file + "\0").join(""));
  ' "$ROOT" "$project" > "$list_file"
}

finalize_node_coverage() {
  [ "$NODE_EVIDENCE_NEEDED" -eq 1 ] || [ "$PLAN_HAS_NODE_OBLIGATIONS" -eq 1 ] || return 0
  local rc dir report_path root_path report_available=0
  if ensure_node_evidence; then
    NODE_COVERAGE_REPORT="$NODE_EVIDENCE_ROOT/coverage.json"
    local args=(check --repo-root "$ROOT" --tree "$NODE_GATE_TREE")
    if [ -n "$PLAN_PERSISTED_FILE" ]; then args+=(--plan "$PLAN_PERSISTED_FILE"); fi
    if [ "${#NODE_INVOCATION_DIRS[@]}" -gt 0 ]; then
      for dir in "${NODE_INVOCATION_DIRS[@]}"; do
        node_invocation_started "$dir" || continue
        args+=(--invocation "$dir")
      done
    fi
    args+=(--output "$NODE_COVERAGE_REPORT")
    node "$SCRIPT_ROOT/tools/test-gate-coverage.js" "${args[@]}" > "$GATE_TMP/node-coverage-check.stdout" 2> "$GATE_TMP/node-coverage-check.stderr"
    rc=$?
    if [ -f "$NODE_COVERAGE_REPORT" ]; then report_available=1; fi
    if [ "$rc" -ne 0 ] || [ "$report_available" -ne 1 ]; then
      node_evidence_unknown "final" "final Node coverage reconciliation failed"
    fi
    report_path="$NODE_COVERAGE_REPORT"
    root_path="$NODE_EVIDENCE_ROOT"
  else
    NODE_EVIDENCE_VALID=0
    RETAIN_GATE_TMP=1
    node_evidence_unknown "final" "final Node coverage report could not be prepared"
    if [ -n "$NODE_EVIDENCE_ROOT" ]; then
      root_path="$NODE_EVIDENCE_ROOT"
      report_path="$NODE_EVIDENCE_ROOT/coverage.json"
      echo "[test-gate] node coverage report unavailable: $report_path"
      echo "[test-gate] node evidence root: $root_path"
    else
      echo "[test-gate] node coverage report unavailable"
      echo "[test-gate] node evidence root unavailable"
    fi
    NODE_COVERAGE_REPORTED=1
  fi
  if [ "$NODE_COVERAGE_REPORTED" -eq 0 ]; then
    if [ "$report_available" -eq 1 ]; then
      echo "[test-gate] node coverage report: $report_path"
      echo "[test-gate] node evidence root: $root_path"
    else
      echo "[test-gate] node coverage report unavailable: $report_path"
      echo "[test-gate] node evidence root: $root_path"
    fi
    NODE_COVERAGE_REPORTED=1
  fi
}

# Certification prerequisite (the final structured receipt): the durable FINAL RECORD of a
# --certification-baseline run.
#
# Called by print_gate_summary (tools/lib-test-gate-summary.sh) through a `declare -F` seam --
# AFTER report_host_preconditions has latched every host fault into OVERALL_STATUS and BEFORE
# the one terminal verdict line. It must stay strictly after print_gate_summary's own
# REASONS/INCONCLUSIVE_REASONS reset (rapidly: at the top of that function), or the reasons
# this seam adds would be erased before the verdict is printed.
#
# Fail closed, and never upgrade. The parent's OWN arrays are the authoritative phase list, so
# a synthetic not-run/host-fault phase -- which never writes an occurrence row -- still reaches
# the record. Values travel as ARGUMENTS (nothing is interpolated into JS source), and the
# helper re-derives every identity (commit, tree, plan bytes, coverage bytes) from the real
# checkout and the real evidence files while they still exist.
#
# On success: print the one anchored line naming the absolute record path and change no verdict
# state. On failure: latch RETAIN_GATE_TMP (the scratch under $GATE_TMP is the only place this
# run's own facts still exist), record the reason, and raise the run to INCONCLUSIVE(3) -- but
# never downgrade a real FAIL(1), and never produce a PASS from a path that could not prove
# itself.
finalize_gate_receipt() {
  [ "${CERTIFICATION_BASELINE:-0}" -eq 1 ] || return 0
  local prior_status="${OVERALL_STATUS:-0}" helper_rc=0 rendered="" dir=""
  local scratch="$GATE_TMP/final-receipt-summary.json" stderr_file="$GATE_TMP/final-receipt.stderr"
  local names_blob statuses_blob secs_blob dirs_blob
  names_blob="$(printf '%s\n' ${PHASE_NAMES[@]+"${PHASE_NAMES[@]}"})"
  statuses_blob="$(printf '%s\n' ${PHASE_STATUSES[@]+"${PHASE_STATUSES[@]}"})"
  secs_blob="$(printf '%s\n' ${PHASE_SECONDS[@]+"${PHASE_SECONDS[@]}"})"
  dirs_blob="$(printf '%s\n' ${NODE_INVOCATION_DIRS[@]+"${NODE_INVOCATION_DIRS[@]}"})"
  if ! node -e '
    const fs = require("node:fs");
    const [out, namesBlob, statusesBlob, secondsBlob, dirsBlob] = process.argv.slice(1);
    const lines = (blob) => blob.split("\n").filter((line) => line.length > 0);
    const names = lines(namesBlob), statuses = lines(statusesBlob), seconds = lines(secondsBlob);
    if (names.length !== statuses.length || names.length !== seconds.length) process.exit(1);
    const phases = names.map((name, index) => {
      const raw = seconds[index];
      return { name, status: Number(statuses[index]), seconds: /^[0-9]+$/.test(raw) ? Number(raw) : null };
    });
    fs.writeFileSync(out, JSON.stringify({ phases, invocationDirs: lines(dirsBlob) }), { mode: 0o600 });
  ' "$scratch" "$names_blob" "$statuses_blob" "$secs_blob" "$dirs_blob" 2>/dev/null; then
    helper_rc=3
  fi
  if [ "$helper_rc" -eq 0 ]; then
    local receipt_args=()
    for dir in ${NODE_INVOCATION_DIRS[@]+"${NODE_INVOCATION_DIRS[@]}"}; do receipt_args+=(--invocation-dir "$dir"); done
    rendered="$(node "$SCRIPT_ROOT/tools/test-gate-final-receipt.js" publish \
      --repo-root "$ROOT" \
      --source-root "$SCRIPT_ROOT" \
      --expected-oid "${PLAN_TARGET_OID:-}" \
      --plan "${PLAN_PERSISTED_FILE:-}" \
      --coverage "${NODE_COVERAGE_REPORT:-}" \
      --occurrences "$GATE_TMP/phase-occurrences.tsv" \
      --phase-summary "$scratch" \
      --overall-status "$prior_status" \
      --output-dir "${NODE_EVIDENCE_ROOT:-}" \
      --run-id "${GATE_RUN_ID:-gate-${GATE_STARTED_AT_MS}-$$}" \
      ${receipt_args[@]+"${receipt_args[@]}"} 2>"$stderr_file")" || helper_rc=$?
  fi
  if [ "$helper_rc" -eq 0 ] && [ -n "$rendered" ]; then
    echo "[test-gate] final receipt: $rendered"
    return 0
  fi
  RETAIN_GATE_TMP=1
  INCONCLUSIVE_REASONS="$INCONCLUSIVE_REASONS final-receipt"
  [ "$prior_status" -eq 1 ] || OVERALL_STATUS=3
  local why=""
  [ -f "$stderr_file" ] && why="$(tr '\n' ' ' < "$stderr_file" | cut -c1-240)"
  echo "[test-gate] INCONCLUSIVE  final receipt not published (${why:-no reason recorded}; scratch: $GATE_TMP)"
  return 0
}

# File-size advisory (tools/file-size-lint.js#collectSizeWarnings, its commit-gate half): the 70% file-size
# advisory, printed for the files THIS commit touches and for nobody else. Inside the gate the lint
# runs under tools/lint-parallel.js, which prints only `PASS node ./file-size-lint.js …`, so the
# advisory it already computes never reaches the committing session -- and its full list is ~6.4k
# lines, useless at commit time. One line per near-limit touched file, just before the summary
# block, is the moment the author can still act on it in this branch.
#
# The touched set is the plan's own change list ($CHANGE_LIST: tools/test-plan.js owns the ONE
# diff), never a second `git diff`, and it names the tree the phases run against -- so a
# --staged-snapshot run, where nothing is staged in the gated worktree, reads exactly the staged
# set. Paths are relative to $ROOT (git's own spelling; --touched-root names that tree when the
# script's own checkout is not the gated one); the lint maps them into each config's project space
# and skips what that config does not measure (deleted, excluded, outside the roots).
#
# ADVISORY ONLY: this never touches OVERALL_STATUS/REASONS and never changes an exit status. The
# lint exits 0 even when it cannot compute the advisory (it prints its own one-line note); a hard
# failure here -- no node, argv too large, a config that will not load -- is ONE note line naming
# the config, never a gate failure.
report_file_size_warnings() {
  [ "$MODE_COMMIT" -eq 1 ] || return 0
  local list="${CHANGE_LIST:-}"
  [ -n "$list" ] && [ -f "$list" ] || return 0
  local files=() file config out rc
  while IFS= read -r -d '' file; do
    [ -n "$file" ] && files+=("$file")
  done < "$list"
  [ "${#files[@]}" -gt 0 ] || return 0
  # The workspace's file-size configs, spelled off the layout table above: the repository's own
  # bin/shared/scripts/... tree, then each project's. A tree that carries none of them (the OSS
  # export ships its own set) simply skips.
  for config in "$ROOT/lint/file-size.config.json" \
                "$ROOT/${GATE_CTM_DIR}lint/file-size.config.json" \
                "$ROOT/${GATE_AGENT_DIR}lint/file-size.config.json"; do
    [ -f "$config" ] || continue
    out="$(node "$SCRIPT_ROOT/tools/file-size-lint.js" --config "$config" --touched-root "$ROOT" --warn-touched "${files[@]}" 2>&1)"
    rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "[test-gate] file-size: advisory unavailable (file-size-lint exited $rc for ${config#"$ROOT"/})"
    elif [ -n "$out" ]; then
      printf '%s\n' "$out"
    fi
  done
  return 0
}

# build_and_validate_plan [<refusal>] -- runs tools/test-plan.js with $PLAN_BASE/$PLAN_MODE
# (or, for the baseline mode, $PLAN_TARGET_OID), validates its shape, and persists a copy
# under tests/.results/ -- or under the explicit --evidence-root, which is the ONE
# durable destination. Sets PLAN_BUILT=1 and PLAN_PERSISTED_FILE so a later call in this
# same process is a no-op (build_and_validate_plan is only ever invoked once per gate run).
# <refusal> is `fail` (default: a plan failure is a FAIL, exit 1, exactly as before) or
# `inconclusive` (a refusal BEFORE any phase ran, exit 3: the candidate, not the code, is the
# problem, so no verdict about the change set exists -- the evidence-root rule's shape).
build_and_validate_plan() {
  local refusal="${1:-fail}" refusal_fn="emit_fatal_verdict" refusal_code=1
  if [ "$refusal" = "inconclusive" ]; then refusal_fn="emit_inconclusive_verdict"; refusal_code=3; fi
  local planner_args=(--root "$ROOT")
  # The CHAINED plan base M. The verifier
  # proves M -- the tip of the previous GATED verify -- and hands it here as LAND_PLAN_BASE; planning
  # from M instead of V is exactly the train this run newly sees, so the plan stops re-proving the world.
  # M is validated exactly like `--plan-base` (it must resolve to a commit, be an ancestor of HEAD, and
  # have today's PLAN_BASE as an ancestor): a base that measures an unrelated side of history is IGNORED
  # with a printed reason, and the run plans from the fence V as before. Unset, or in baseline mode
  # (which diffs nothing), no validation and no line: byte-identical to the gate before chaining. Nothing here
  # touches `.ctm.json` -- gatesHash keys every proof, and the selection record is the verifier's own.
  local chained_plan_base_oid="" chained_ignored_reason=""
  if [ "$PLAN_MODE" != "baseline" ] && [ -n "${LAND_PLAN_BASE:-}" ]; then
    local plan_base_oid
    plan_base_oid="$(git -C "$ROOT" rev-parse --verify "${PLAN_BASE}^{commit}" 2>/dev/null)" || plan_base_oid=""
    chained_plan_base_oid="$(git -C "$ROOT" rev-parse --verify "${LAND_PLAN_BASE}^{commit}" 2>/dev/null)" || chained_plan_base_oid=""
    if [ -z "$chained_plan_base_oid" ]; then
      chained_ignored_reason="$LAND_PLAN_BASE does not resolve to a commit"
    elif [ "$chained_plan_base_oid" = "$plan_base_oid" ]; then
      chained_plan_base_oid="" # same window as the plan base: nothing to chain
    elif ! git -C "$ROOT" merge-base --is-ancestor "$chained_plan_base_oid" HEAD; then
      chained_ignored_reason="$LAND_PLAN_BASE is not an ancestor of HEAD"
      chained_plan_base_oid=""
    elif [ -z "$plan_base_oid" ] || ! git -C "$ROOT" merge-base --is-ancestor "$plan_base_oid" "$chained_plan_base_oid"; then
      chained_ignored_reason="$LAND_PLAN_BASE does not have the plan base ($PLAN_BASE) as an ancestor"
      chained_plan_base_oid=""
    fi
    if [ -n "$chained_plan_base_oid" ]; then PLAN_BASE="$chained_plan_base_oid"; fi
  fi
  if [ -n "$chained_ignored_reason" ]; then echo "[test-gate] chained plan base ignored: $chained_ignored_reason"; fi
  # The forced-include list the chained plan must run even though M..tip no longer shows the files.
  # Only a file that really exists is handed over; an env var that names nothing is ignored silently, so
  # the planner's own inventory stays the only source of what a test file is.
  if [ -n "${LAND_PLAN_INCLUDE_FILE:-}" ] && [ -f "$LAND_PLAN_INCLUDE_FILE" ]; then
    planner_args+=(--include-file "$LAND_PLAN_INCLUDE_FILE")
  fi
  # The STRICT changed-test window. PLAN_BASE is V -- the last VALIDATED commit -- so on a fence that keeps
  # holding, `changes` grows without bound and every test file in it is marked `changedTest` (no
  # rerun forgiveness). `LAND_CHANGED_BASE`, set by the verifier to the PREVIOUS verify's tip, names
  # the tighter window the runner marks from; selection, classes, dispositions and the `--changed`
  # phase base all keep PLAN_BASE. Validated exactly like `--plan-base` above ($ROOT is final,
  # the rev must resolve, be an ancestor of HEAD, and have PLAN_BASE as an ancestor): a base that
  # fails any of those measures an unrelated side of history, so it is IGNORED with a printed reason
  # and the run falls back to today's `changes` (refuse a bad S, never guess). Unset, equal to
  # the plan base, or in baseline mode (which diffs nothing) => no flag and no line, byte-identical
  # to the gate before the strict window. `.ctm.json` is untouched on purpose: gatesHash keys every proof.
  local strict_changed_base_rev="" strict_ignored_reason="" strict_plan_base_oid=""
  if [ "$PLAN_MODE" = "baseline" ]; then
    planner_args+=(--mode baseline --target "$PLAN_TARGET_OID")
  else
    planner_args+=(--base "$PLAN_BASE" --mode "$PLAN_MODE")
    if [ -n "${LAND_CHANGED_BASE:-}" ]; then
      strict_plan_base_oid="$(git -C "$ROOT" rev-parse --verify "${PLAN_BASE}^{commit}" 2>/dev/null)" || strict_plan_base_oid=""
      strict_changed_base_rev="$(git -C "$ROOT" rev-parse --verify "${LAND_CHANGED_BASE}^{commit}" 2>/dev/null)" || strict_changed_base_rev=""
      if [ -z "$strict_changed_base_rev" ]; then
        strict_ignored_reason="$LAND_CHANGED_BASE does not resolve to a commit"
      elif [ "$strict_changed_base_rev" = "$strict_plan_base_oid" ]; then
        strict_changed_base_rev="" # same window as the plan base: nothing to add
      elif ! git -C "$ROOT" merge-base --is-ancestor "$strict_changed_base_rev" HEAD; then
        strict_changed_base_rev=""
        strict_ignored_reason="$LAND_CHANGED_BASE is not an ancestor of HEAD"
      elif [ -z "$strict_plan_base_oid" ] || ! git -C "$ROOT" merge-base --is-ancestor "$strict_plan_base_oid" "$strict_changed_base_rev"; then
        strict_changed_base_rev=""
        strict_ignored_reason="$LAND_CHANGED_BASE does not have the plan base ($PLAN_BASE) as an ancestor"
      fi
      if [ -n "$strict_changed_base_rev" ]; then planner_args+=(--changed-base "$strict_changed_base_rev"); fi
    fi
  fi
  if [ -n "$strict_ignored_reason" ]; then echo "[test-gate] strict changed base ignored: $strict_ignored_reason"; fi
  if ! node "$SCRIPT_ROOT/tools/test-plan.js" "${planner_args[@]}" --json > "$PLAN_FILE"; then
    write_gate_selection_out "$refusal_code" || true
    "$refusal_fn" "test planner could not build an executable snapshot plan"
    exit "$refusal_code"
  fi
  if ! node -e 'require(process.argv[1]).loadExecutionPlan(process.argv[2])' "$SCRIPT_ROOT/tools/test-plan-consumer.js" "$PLAN_FILE" >/dev/null 2>&1; then
    write_gate_selection_out "$refusal_code" || true
    "$refusal_fn" "invalid test planner output"
    exit "$refusal_code"
  fi
  if [ -n "$strict_changed_base_rev" ]; then
    # Exactly ONE line, counted from the plan the runner itself will read (never a second
    # diff): N = the strictChanges rows whose path is a test file. A missing count (the plan was
    # written by a planner without --changed-base) prints 0 rather than an empty field.
    local strict_count
    strict_count="$(node -e 'const p=require(process.argv[1]);process.stdout.write(String((Array.isArray(p.strictChanges)?p.strictChanges:[]).filter((c)=>c&&typeof c.to==="string"&&c.to.endsWith(".test.js")).length))' "$PLAN_FILE" 2>/dev/null)" || strict_count=""
    echo "[test-gate] strict changed base ${strict_changed_base_rev:0:12} (plan base ${strict_plan_base_oid:0:12}): ${strict_count:-0} changed test file(s) strict"
  fi
  # With an explicit evidence root the persisted plan lands in that
  # durable base instead of the checkout's tests/.results.
  local results_dir
  if [ -n "$EVIDENCE_ROOT_OVERRIDE" ]; then results_dir="$EVIDENCE_ROOT_OVERRIDE"; else results_dir="$ROOT/tests/.results"; fi
  if ! mkdir -p "$results_dir"; then write_gate_selection_out "$refusal_code" || true; "$refusal_fn" "could not create the plan results directory"; exit "$refusal_code"; fi
  PLAN_PERSISTED_FILE="$results_dir/plan-${GATE_STARTED_AT_MS}-$$.json"
  if ! cp "$PLAN_FILE" "$PLAN_PERSISTED_FILE"; then write_gate_selection_out "$refusal_code" || true; "$refusal_fn" "could not persist the execution plan"; exit "$refusal_code"; fi
  if ! PLAN_PERSISTED_FILE="$(node -e 'process.stdout.write(require("node:fs").realpathSync(process.argv[1]))' "$PLAN_PERSISTED_FILE" 2>/dev/null)"; then
    write_gate_selection_out "$refusal_code" || true
    "$refusal_fn" "could not canonicalize the persisted execution plan"
    exit "$refusal_code"
  fi
  # ONE projection process loads the plan once and writes BOTH the Node-owner
  # NUL list and the phase list. Distinct exit codes keep the two refusals distinct: 3 for a
  # failed required-node projection, 4 for a failed required-phase projection. The files are
  # truncated exactly where the original shell redirects truncated them (the files file first,
  # the phases file only after the node projection succeeded).
  local _plan_proj_rc=0
  node -e '
    const api = require(process.argv[1]);
    const fs = require("node:fs");
    fs.writeFileSync(process.argv[3], "");
    let plan;
    try { plan = api.loadExecutionPlan(process.argv[2]); } catch (error) { process.stderr.write(String(error && error.message || error) + "\n"); process.exit(3); }
    let files;
    try { files = api.requiredPlanFiles(plan); } catch (error) { process.stderr.write(String(error && error.message || error) + "\n"); process.exit(3); }
    let fileOut = "";
    for (const file of files) fileOut += file + "\0";
    fs.writeFileSync(process.argv[3], fileOut);
    fs.writeFileSync(process.argv[4], "");
    let phases;
    try { phases = api.requiredPhases(plan); } catch (error) { process.stderr.write(String(error && error.message || error) + "\n"); process.exit(4); }
    let phaseOut = "";
    for (const phase of phases) phaseOut += phase + "\n";
    fs.writeFileSync(process.argv[4], phaseOut);
  ' "$SCRIPT_ROOT/tools/test-plan-consumer.js" "$PLAN_PERSISTED_FILE" "$PLAN_REQUIRED_FILES_NUL" "$GATE_TMP/plan-required-phases.txt" || _plan_proj_rc=$?
  if [ -s "$PLAN_REQUIRED_FILES_NUL" ]; then
    PLAN_HAS_NODE_OBLIGATIONS=1
    NODE_EVIDENCE_NEEDED=1
  fi
  if [ "$_plan_proj_rc" -eq 4 ]; then
    write_gate_selection_out "$refusal_code" || true
    "$refusal_fn" "could not project required phase owners from the execution plan"
    exit "$refusal_code"
  fi
  if [ "$_plan_proj_rc" -ne 0 ]; then
    write_gate_selection_out "$refusal_code" || true
    "$refusal_fn" "could not project required Node owners from the execution plan"
    exit "$refusal_code"
  fi
  # The canonical phase projection, from the SAME consumer as the Node projection
  # (never a duplicated predicate). It is deliberately separate from the Node obligation flag: a
  # lint obligation must survive the classes-none early exit and the PLAN_NEEDED=0 lint-only hole.
  if [ -s "$GATE_TMP/plan-required-phases.txt" ]; then
    PLAN_HAS_PHASE_OBLIGATIONS=1
  fi
  PLAN_BUILT=1
}

if [ "$MODE_COMMIT" -eq 1 ]; then
  # The snapshot's first parent is the branch side of an author's
  # merge-of-main, so --plan-base (the target side) wins when it was given.
  if [ "$MODE_STAGED_SNAPSHOT" -eq 1 ]; then PLAN_BASE="${PLAN_BASE_REV:-HEAD~1}"; PLAN_MODE="snapshot"; else PLAN_BASE="HEAD"; PLAN_MODE="worktree"; fi
  build_and_validate_plan
  CHANGE_FILES=()
  CHANGE_LIST="$GATE_TMP/changed-files.nul"
  # ONE node process classifies both NUL lists from the same $PLAN_FILE. Exit 3 keeps
  # the "change classification failed" fatal, exit 4 the "plan run-set classification failed" one
  # (checked at its original site, below the comments that sit between the two writers).
  _classify_rc=0
  node -e '
    const p = require(process.argv[1]);
    const fs = require("node:fs");
    fs.writeFileSync(process.argv[2], "");
    let changed;
    try { changed = new Set(p.changes.flatMap((c) => [c.from, c.to]).filter(Boolean)); } catch (error) { process.stderr.write(String(error && error.message || error) + "\n"); process.exit(3); }
    let changeOut = "";
    for (const file of changed) changeOut += file + "\0";
    fs.writeFileSync(process.argv[2], changeOut);
    fs.writeFileSync(process.argv[3], "");
    let runOut = "";
    try { for (const d of (p.dispositions || [])) if (d.disposition === "run") runOut += d.file + "\0"; } catch (error) { process.stderr.write(String(error && error.message || error) + "\n"); process.exit(4); }
    fs.writeFileSync(process.argv[3], runOut);
  ' "$PLAN_FILE" "$CHANGE_LIST" "$GATE_TMP/plan-run-tests.nul" || _classify_rc=$?
  # Any failure other than the run-set stage (4) -- including a crash loading the plan -- is the
  # change-classification fatal, exactly as the standalone change-list reader's non-zero exit was.
  if [ "$_classify_rc" -ne 0 ] && [ "$_classify_rc" -ne 4 ]; then emit_fatal_verdict "change classification failed"; exit 1; fi
  while IFS= read -r -d "" file; do CHANGE_FILES+=("$file"); done < "$CHANGE_LIST"
  # The planner's OWN impacted
  # RUN set, in the same NUL spelling as $CHANGE_LIST, written from the same $PLAN_FILE -- the
  # dispositions it says "run" (its `run` rows carry the `file` field). The selection
  # unions this with the changed set, because a change that breaks a test OUTSIDE the changed set
  # never appears in `git diff` (a change to packages/installer/lib/migrate/receipt.js once broke
  # packages/installer/tests/migrate-legacy-literal-guard.test.js, and the change list alone selected
  # too few entries, so the phase never judged the break). Written by node, exactly like the $CHANGE_LIST writer above.
  PLAN_RUN_TESTS_NUL="$GATE_TMP/plan-run-tests.nul"
  if [ "$_classify_rc" -ne 0 ]; then emit_fatal_verdict "plan run-set classification failed"; exit 1; fi
  # shellcheck source=tools/lib-test-gate-classes.sh
  # The gate's own libraries and lint scripts come from the gate's tree, not --root
  # (a --root snapshot may predate them).
  # shellcheck disable=SC2086
  compute_change_classes "${CHANGE_FILES[@]-}"
  # A landing whose own gate never
  # ran the release-contracts phase (tools/stabilization-lint.js + the ownership
  # registry release/ownership-registry.json) can leave main red -- the delta was classified so that
  # class routing never selected the phase (a change under packages/ctm/public/**, or
  # packages/ctm/public/** + packages/ctm/tests/**), while
  # every OTHER lane's gate ran the phase and failed it. A landing must not be able
  # to skip the phase the release surface is registered against, so it is
  # UNCONDITIONAL for --commit/landing: every staged class, including a delta that
  # touches only public/** client files, only docs/**, or only tests.
  # Appended (never prepended) so the `staged classes: ... → phases:` prefix that
  # existing contracts match keeps reading the same head.
  # A "none" delta (nothing staged) keeps its empty list: no phase runs at all.
  if [ "$CLASSES_SUMMARY" != "none" ]; then
    SELECTED_PHASES="$(_dedupe_words $SELECTED_PHASES release-contracts)"
  fi
  # The `derived-fresh` phase is UNCONDITIONAL for --commit/landing, exactly
  # like release-contracts and privacy: a generated file that is stale on the tree (a
  # stale packages/installer/lib/runtime-closure-policy.json can reach main
  # and fail create-memda-unit for every later gate) is a property of the tree, not of
  # which files this commit happened to touch -- and no change class may talk the gate out of
  # it. Appended (never prepended) so the `staged classes: ... → phases:` head keeps reading the
  # same way, and a "none" delta keeps its empty list.
  # --staged-snapshot ONLY (the hook's throwaway commit, the landing train): the phase re-runs the
  # refresh commands in $ROOT and `git checkout --`s a stale path back, which in a plain --commit
  # run would rewrite -- and discard uncommitted edits to -- the author's own worktree.
  if [ "$CLASSES_SUMMARY" != "none" ] && [ "$MODE_STAGED_SNAPSHOT" -eq 1 ]; then
    SELECTED_PHASES="$(_dedupe_words $SELECTED_PHASES derived-fresh)"
  fi
  # The privacy phase is UNCONDITIONAL for
  # --commit/landing, for the same reason release-contracts is -- a commit is exactly the moment a
  # leak must be found, so no change class may talk the gate out of it. It is appended (never
  # prepended) so the `staged classes: ... → phases:` head keeps reading the same way, and a
  # "none" delta keeps its empty list. Like release-contracts it runs a FIXED command (no planner
  # lane; see the PLAN_NEEDED loop below) and is therefore excluded from PLAN_NEEDED.
  if [ "$CLASSES_SUMMARY" != "none" ]; then
    SELECTED_PHASES="$(_dedupe_words $SELECTED_PHASES privacy)"
  fi
  # Commit route -- the obligating lint phase joins the selected set even though
  # *-lint is excluded from PLAN_NEEDED.
  union_required_phases
  SELECTED_PHASES="$SELECTED_PHASES"
  # --only-phase: the caller named ONE phase, so the class-routed list is discarded. Every
  # later reader -- the `→ phases:` line, the PLAN_NEEDED loop, the fail-fast NOT-RUN rows and
  # phase_selected() itself -- then names exactly that phase and no other.
  if [ -n "$ONLY_PHASE" ]; then SELECTED_PHASES="$ONLY_PHASE"; fi
  GATE_SKIP_LOCK="$SKIP_LOCK"
  PHASES_DISPLAY="$(echo "$SELECTED_PHASES" | sed 's/^ *//; s/ *$//; s/ /, /g')"
  if [ -z "$PHASES_DISPLAY" ]; then PHASES_DISPLAY="none"; fi
  echo "[test-gate] staged classes: ${CLASSES_SUMMARY} → phases: ${PHASES_DISPLAY}"

  # The empty-delta fast exit still owes --print-phases its one line (the seam
  # reports "none" rather than printing nothing at all), and a plan that carries
  # phase obligations is not empty. A run the caller restricted with
  # --only-phase is never "empty" -- a clean scratch worktree (the bisect's probe) has an empty
  # worktree diff, and the named phase judges its own `--plan-base <parent>`..HEAD range instead.
  if [ "$CLASSES_SUMMARY" = "none" ] && [ "$PLAN_HAS_NODE_OBLIGATIONS" -eq 0 ] && [ "${PLAN_HAS_PHASE_OBLIGATIONS:-0}" -eq 0 ] && [ "$PRINT_PHASES" -ne 1 ] && [ -z "$ONLY_PHASE" ]; then
    TOTAL_SECONDS=$((SECONDS - GATE_START))
    HOST_SAMPLE_END="$(node "$SCRIPT_ROOT/tools/test-host-sample.js" --sample-ms 200 --exclude "$$" 2>/dev/null || echo 'cores=? idle=? foreign=? load1=? pageouts=?')"
    HOST_IDLE_END="$(host_sample_field "$HOST_SAMPLE_END" idle)"
    HOST_LOAD_END="$(host_sample_field "$HOST_SAMPLE_END" load1)"
    HOST_PAGEOUTS_END="$(host_sample_field "$HOST_SAMPLE_END" pageouts)"
    # shellcheck source=tools/lib-test-gate-summary.sh
    source "$SCRIPT_ROOT/tools/lib-test-gate-summary.sh"
    print_gate_summary
    exit 0
  fi
fi

# --only-phase outside --commit: class routing builds SELECTED_PHASES only for --commit, so
# name the one phase here (the PLAN_NEEDED loop below reads it). phase_selected() honours ONLY_PHASE
# in every mode regardless; this only keeps the reported list honest.
if [ -n "$ONLY_PHASE" ] && [ "$MODE_COMMIT" -ne 1 ]; then SELECTED_PHASES="$ONLY_PHASE"; fi

# Certification prerequisite: --full alone never
# builds a plan, so its Node coverage reconciles against an EMPTY obligation set and reads
# COMPLETE. --certification-baseline is the ONE opt-in that gives the full run a durable required
# Node inventory, built at the actual checked-out commit and persisted under the explicit
# --evidence-root (so the plan, its receipts and the reconciliation report outlive the checkout).
# It runs BEFORE the first Node invocation, adds obligations (it can never shrink one), and
# changes nothing else about the full run: lint/render phases and broker routing are untouched
# and a normal --full stays plan-less. This proves required Node coverage only -- browser
# contracts, lint phases, policy, toolchain/platform identity and the certificate itself remain
# open, and the selection/coverage JSON is evidence, never a certificate.
if [ "$CERTIFICATION_BASELINE" -eq 1 ]; then
  # Resolved once, from the tree being gated: the planner re-reads HEAD itself and refuses a
  # target that is not that commit, so a moved HEAD between the two reads is a refusal, not a
  # plan about a tree nobody ran.
  PLAN_TARGET_OID="$(git -C "$ROOT" rev-parse --verify 'HEAD^{commit}' 2>/dev/null)" || PLAN_TARGET_OID=""
  if [ -z "$PLAN_TARGET_OID" ]; then
    write_gate_selection_out 3 || true
    emit_inconclusive_verdict "--certification-baseline could not resolve HEAD to a commit"
    exit 3
  fi
  PLAN_MODE="baseline"
  # Certification prerequisite: the run now records per-phase command provenance for every phase it
  # executes and publishes the durable final record through finalize_gate_receipt (called by
  # print_gate_summary). Both are scoped to this opt-in and are a no-op in every other mode.
  GATE_RECEIPT_PROVENANCE=1
  build_and_validate_plan inconclusive
  echo "[test-gate] certification baseline: $(tr -cd '\000' < "$PLAN_REQUIRED_FILES_NUL" | wc -c | tr -d ' ') required Node file(s) at $(git -C "$ROOT" rev-parse --short "$PLAN_TARGET_OID")"
  echo "[test-gate] certification baseline plan: $PLAN_PERSISTED_FILE"
  echo "[test-gate] certification baseline is required Node evidence only: browser, lint, policy, toolchain/platform and any certificate remain open"
fi

# Selective commit execution consumes one deterministic plan produced against the
# exact tree being tested. The plan is data only: this gate maps its file lists
# to fixed runner argv shapes below; it never evaluates a manifest command.
#
# A phase listed in this scan's skip set is selected by class routing alone and
# consumes no execution plan, so it must not switch the plan block below on by
# itself. `*-lint` phases run fixed lint commands. `release-contracts` is
# unconditional for --commit (see above) and runs a fixed Node
# phase, and class routing deliberately keeps the planner out of the deltas that
# can select it ALONE -- docs-only and lint-config-only (SKIP_LOCK/lint-only
# routes). Counting it here would make those landings run the plan block, where
# the zero-contract guard fails a delta the route never asked to plan
# (tests-integration/test-gate-classes.test.js: "lint configuration alone
# retains its lint obligation without inventing a broad test sweep"). Deltas
# that really do carry planner-driven lanes (public/** -> ctm-unit/ctm-changed,
# tests/** -> test-substrate) still set PLAN_NEEDED through those phases.
PLAN_NEEDED=0
for obligation in $SELECTED_PHASES; do
  # `privacy` runs one fixed command against the tree, exactly like release-contracts: it consumes
  # no execution plan, so counting it as planner-driven would turn a docs-only or lint-only delta
  # into a planned sweep (the zero-contract guard below then fails a delta the route never asked to
  # plan). `derived-fresh` is the same shape -- unconditional for --commit, one fixed
  # command, no planner lane, and precisely the phase a generated-only delta selects -- but it is
  # skipped on its own line so the `*-lint|release-contracts|privacy)` case line above stays exactly
  # the bytes the gate-phases test pins for the OSS export.
  if [ "$obligation" = "derived-fresh" ]; then continue; fi
  case "$obligation" in *-lint|release-contracts|privacy) ;; *) PLAN_NEEDED=1 ;; esac
done
if { [ "$MODE_COMMIT" -eq 1 ] && [ "$PLAN_NEEDED" -eq 1 ]; } || { [ "$MODE_FAST" -eq 1 ] && [ "$MODE_CHANGED" -eq 1 ]; }; then
  if [ "$PLAN_BUILT" -ne 1 ]; then
    if [ "$MODE_COMMIT" -eq 1 ]; then PLAN_BASE="HEAD"; PLAN_MODE="worktree"; else PLAN_BASE="main"; PLAN_MODE="worktree"; fi
    build_and_validate_plan
  fi
  if [ "$MODE_COMMIT" -eq 0 ]; then
    CHANGE_FILES=()
    CHANGE_LIST="$GATE_TMP/fast-changed-files.nul"
    if ! node -e 'const p=require(process.argv[1]); for(const file of new Set(p.changes.flatMap(c=>[c.from,c.to]).filter(Boolean))) process.stdout.write(file+"\0")' "$PLAN_FILE" > "$CHANGE_LIST"; then emit_fatal_verdict "fast change classification failed"; exit 1; fi
    while IFS= read -r -d '' file; do CHANGE_FILES+=("$file"); done < "$CHANGE_LIST"
    compute_change_classes "${CHANGE_FILES[@]-}"
    # Fast/--changed route -- same union, same fail-closed intent.
    union_required_phases
  fi
  # ONE node process computes every plan-summary field this block consults -- the broad
  # fallback flag, the run count, the required-Node count and the observational classification --
  # loading the plan once (same consumer/planner modules the standalone readers required). The four
  # single-token fields print one per line (broad_fallback, run_count, required_node_count,
  # observational_only); PLAN_BROAD_REASONS prints LAST and is recovered as "the rest" so an
  # embedded newline survives. Each field is computed inside its own try/catch: a throw prints its
  # stack to stderr exactly as the standalone reader did and leaves a value the shell inspects at
  # the ORIGINAL site (the empty string for the three the originals never checked; "__ERR__" for the
  # two they did -- those two abort there with their own fatal message).
  _plan_summary_rc=0
  _plan_summary_out="$(node -e '
    const p = require(process.argv[1]);
    const fields = [];
    let broad = "";
    try { broad = p.uncertainty.some((u) => u.fallback === "broad") ? "1" : "0"; } catch (error) { process.stderr.write(String((error && error.stack) || error) + "\n"); }
    fields.push(broad);
    let runCount = "";
    try { runCount = String(p.dispositions.filter((d) => d.disposition === "run").length); } catch (error) { process.stderr.write(String((error && error.stack) || error) + "\n"); }
    fields.push(runCount);
    let requiredNode = "";
    try {
      const { loadExecutionPlan, requiredPlanFiles } = require(process.argv[2]);
      requiredNode = String(requiredPlanFiles(loadExecutionPlan(process.argv[1])).length);
    } catch (error) { process.stderr.write(String((error && error.stack) || error) + "\n"); requiredNode = "__ERR__"; }
    fields.push(requiredNode);
    let observational = "";
    try {
      const { isObservationalChangeSet } = require(process.argv[3]);
      observational = isObservationalChangeSet(p.changes) ? "1" : "0";
    } catch (error) { process.stderr.write(String((error && error.stack) || error) + "\n"); observational = "__ERR__"; }
    fields.push(observational);
    let reasons = "";
    try { reasons = p.uncertainty.filter((u) => u.fallback === "broad").map((u) => u.file || u.reason).join(", "); } catch (error) { process.stderr.write(String((error && error.stack) || error) + "\n"); }
    process.stdout.write(fields.join("\n") + "\n" + reasons);
  ' "$PLAN_FILE" "$SCRIPT_ROOT/tools/test-plan-consumer.js" "$SCRIPT_ROOT/tools/test-plan.js")" || _plan_summary_rc=$?
  {
    IFS= read -r _plan_broad_fallback
    IFS= read -r _plan_run_count
    IFS= read -r _plan_required_node_count
    IFS= read -r _plan_observational_only
    IFS= read -r -d '' _plan_broad_reasons || true
  } <<< "$_plan_summary_out"
  _plan_broad_reasons="${_plan_broad_reasons%$'\n'}"
  # A hard crash of the batched process leaves the checked fields unproduced: treat them as failed
  # exactly as the standalone readers' non-zero exit did.
  if [ "$_plan_summary_rc" -ne 0 ]; then _plan_required_node_count="__ERR__"; _plan_observational_only="__ERR__"; fi
  PLAN_BROAD_FALLBACK="$_plan_broad_fallback"
  if [ "$MODE_COMMIT" -eq 0 ] && [ "$CLASSES_SUMMARY" = "none" ]; then SHELL_CLASS_BROAD=1; fi
  # Commit and fast mode keep the class widening: the planner is
  # intentionally narrower than gate infrastructure ownership, so changing the
  # gate, its planner, package metadata, or an unowned root executable
  # retains the whole legacy gate even when a static graph contains the file.
  # `locks` used to be in that
  # list and the CLASS HELPER did not do it -- `package-lock.json` classified as `other`, which
  # contributes no phase, so a lockfile-only delta ran only the two unconditional phases
  # (release-contracts, privacy) and nothing else; the sentence above claimed more than the code
  # did for locks. A lockfile now has its own class, `lockfile`
  # (tools/lib-test-gate-classes.sh), which is deliberately NOT widened here: it selects the lanes
  # its OWN project's install backs. The three lockfiles the planner itself names in
  # GATE_INFRASTRUCTURE_PATHS still reach the whole legacy gate -- through the planner's own
  # `gate-infrastructure` / `fallback: "broad"` uncertainty below, the same widening the sibling
  # lockfiles already took -- which is what this list always said about locks.
  case ", $CLASSES_SUMMARY," in
    # With planner authority ON (default; CTM_GATE_PLANNER_AUTHORITY unset or
    # != 0) ONLY class `infra` widens here. Classes `shared-src` and `other` are the planner's
    # to decide (graph closure, component fallback, or its own broad uncertainty).
    # CTM_GATE_PLANNER_AUTHORITY=0 keeps the two extra class arms exactly as they were.
    *", infra ("*) SHELL_CLASS_BROAD=1 ;;
  esac
  if [ "${CTM_GATE_PLANNER_AUTHORITY:-1}" = "0" ]; then
    case ", $CLASSES_SUMMARY," in
      *", shared-src ("*|*", other ("*) SHELL_CLASS_BROAD=1 ;;
    esac
  fi
  if [ "$PLAN_BROAD_FALLBACK" = "1" ] || [ "$SHELL_CLASS_BROAD" = "1" ]; then
    # Planner uncertainty and legacy shell class widening are independent
    # reasons to retain broad lanes. Neither is evidence of Node execution.
    SELECTED_PHASES="$(_dedupe_words $SELECTED_PHASES $ALL_PHASES)"
    if [ "$PLAN_BROAD_FALLBACK" = "1" ]; then
      PLAN_BROAD_REASONS="$_plan_broad_reasons"
      echo "[test-gate] planner fallback: broad ($PLAN_BROAD_REASONS)"
    fi
    if [ "$SHELL_CLASS_BROAD" = "1" ]; then
      echo "[test-gate] shell fallback: broad"
      # Name the class and file that forced it, one line per file -- the record's
      # `class:<name>` rows must never be the only place this decision is visible.
      while IFS=$'\t' read -r _bc_cls _bc_file; do
        [ -n "$_bc_cls" ] || continue
        echo "[test-gate] broad by class: $_bc_cls $_bc_file"
      done < <(broad_class_rows)
    fi
  else
    PLAN_EXECUTION=1
    PLAN_RUN_COUNT="$_plan_run_count"
    # Require coverage from direct-impact rows or the validated canonical Node set.
    # Component fallback already carries required scheduled-broad-lane contracts.
    PLAN_REQUIRED_NODE_COUNT="$_plan_required_node_count"
    if [ "$_plan_required_node_count" = "__ERR__" ]; then
      emit_fatal_verdict "planned Node contract summary failed"
      exit 1
    fi
    # --only-phase: the named phase is the whole run, and a plan-coverage refusal is not that
    # phase's verdict -- it would return exit 1 (a FAIL) for a commit whose delta simply carries no
    # planned contract, naming a false culprit in the bisect that drives this flag. The named phase
    # consumes no plan (a lint/static phase, or a range phase reading its own --plan-base..HEAD list),
    # so the coverage obligation is not this run's to enforce.
    if [ "$MODE_COMMIT" -eq 1 ] && [ "$GATE_SKIP_LOCK" -ne 1 ] && [ "$PLAN_RUN_COUNT" = "0" ] && [ "$PLAN_REQUIRED_NODE_COUNT" = "0" ] && [ -z "$ONLY_PHASE" ]; then
      OBSERVATIONAL_ONLY="$_plan_observational_only"
      if [ "$_plan_observational_only" = "__ERR__" ]; then
        emit_fatal_verdict "observational input classification failed"
        exit 1
      fi
      if [ "$OBSERVATIONAL_ONLY" != "1" ]; then
        emit_fatal_verdict "planner selected zero contracts for a nonempty change set"
        exit 1
      fi
      echo "[test-gate] observational-only changes: zero runnable contracts; metadata/lint obligations remain"
    fi
    echo "[test-gate] planner: $PLAN_RUN_COUNT direct-impact contracts; $PLAN_REQUIRED_NODE_COUNT required Node file contracts (browser lanes reported separately)"
  fi
fi

# The honest per-project summary -- one line per project with
# a nonzero inventory, reading straight off the plan's own selectedByProject/
# inventorySizes/dispositions/uncertainty (no independent shell recomputation).
# Runs whenever a plan was built at all (even a lint-config-only commit that
# never needed PLAN_EXECUTION), because the plan promises evidence for every plan,
# not only the ones that select tests.
if [ "$PLAN_BUILT" -eq 1 ]; then
  node -e '
    const p = require(process.argv[1]);
    // Certification prerequisite: a baseline plan has no change set and no impact graph, so it reports
    // its own required-inventory line per project instead of the reach/contract/self buckets
    // (which describe graph selection and would misdescribe a whole-tree obligation).
    const baseline = !!(p.snapshot && p.snapshot.mode === "baseline");
    const byProject = new Map();
    for (const d of p.dispositions || []) {
      if (d.disposition !== "run") continue;
      const bucket = byProject.get(d.project) || { reach: 0, contract: 0, self: 0 };
      const reason = (d.reasons || [])[0];
      if (reason && reason.manifest) bucket.contract += 1;
      else if (reason && reason.selfDynamic) bucket.self += 1;
      else bucket.reach += 1;
      byProject.set(d.project, bucket);
    }
    const broadAny = (p.uncertainty || []).some((u) => u.fallback === "broad");
    for (const project of Object.keys(p.inventorySizes || {})) {
      const inventory = p.inventorySizes[project] || 0;
      if (inventory === 0) continue;
      if (baseline && project === "browser") continue;
      const selected = (p.selectedByProject || {})[project] || 0;
      if (baseline) {
        process.stdout.write(`[test-gate] baseline inventory ${project}: ${selected} of ${inventory} required (reason: full-node-inventory) fallback: none\n`);
        continue;
      }
      const reasons = byProject.get(project) || { reach: 0, contract: 0, self: 0 };
      const componentFallback = (p.uncertainty || []).some((u) => u.fallback === "component" && u.component === project);
      const fallback = broadAny ? "broad" : (componentFallback ? "component" : "none");
      process.stdout.write(`[test-gate] plan ${project}: ${selected} of ${inventory} selected (reasons: reach ${reasons.reach}, contract ${reasons.contract}, self ${reasons.self}) fallback: ${fallback}\n`);
    }
    const g = p.graph || {};
    if (baseline) {
      const browser = (p.inventorySizes || {}).browser || 0;
      if (browser > 0) process.stdout.write(`[test-gate] baseline inventory browser: ${browser} spec file(s) not-impacted -- browser coverage is the full gate smoke phase own obligation, never this Node inventory\n`);
      process.stdout.write(`[test-gate] impact graph: not built (baseline inventory of tracked Node test files)\n`);
    } else {
      process.stdout.write(`[test-gate] graph: reparsed ${g.reparsed || 0} / cached ${g.fromCache || 0}\n`);
    }
  ' "$PLAN_FILE" | cat
fi

# The export-layout phase. Every other phase above judges the TOOLS tree, so a
# test that passes here and fails once the export has re-spelled the layout (once,
# packages/ctm/tests/landing-runner-code.test.js built a runner path out of the REPO-ROOT
# script directory name, which the export renames to `tools/`) surfaces only at the next sync
# replay, hours later. the export layout runner exports the tree under test, installs it
# offline and runs this change's OSS-routed test files THERE.
#
# Selection reuses the ONE changed-file set the plan above already produced (`$CHANGE_LIST`, written
# from $PLAN_FILE's own changes) and asks routing.json -- through `--select`, a read-only probe that
# prints one line and exits -- which of those paths are OSS-routed test files. No second diff is
# computed anywhere. A change with no such file simply does not select the phase, exactly like every
# other phase this run's class routing does not pick: it is absent from the phase list below and from
# `--print-phases`. A probe that cannot decide is a FAIL, never a silent skip.
# The changed set alone is not the impacted set -- a change can break a test it
# never touched. The plan's own `run` dispositions ($PLAN_RUN_TESTS_NUL) are unioned
# in through the phase's `--impacted-from`, handed to the probe here and to the phase command below.
# Under --full with
# a resolved base the phase judges exactly the `FULL_RANGE_BASE..HEAD` range, so its file list IS
# that diff -- the same `--files-from` input commit mode feeds from the plan's own change set. The
# list is written here, once; nothing else reads CHANGE_LIST in --full (the commit-mode plan owns
# it in --commit). `--name-only` output is newline-separated and the export layout runner
# parses the list by its actual separator, so no NUL rewriting is needed.
if [ "$MODE_FULL" -eq 1 ] && [ -n "$FULL_RANGE_BASE" ]; then
  CHANGE_LIST="$GATE_TMP/full-range-files.txt"
  if ! git -C "$ROOT" diff --name-only "$FULL_RANGE_BASE" HEAD > "$CHANGE_LIST"; then
    emit_fatal_verdict "full: could not compute the --plan-base..HEAD change list for"
    exit 1
  fi
fi
# --only-phase: the bisect runs the phase over the probed commit's own delta,
# so the file list is the `--plan-base <parent>`..HEAD range -- never the (empty) worktree diff a
# clean scratch checkout presents, and never the plan's change set. Written here, once, so the
# probe below and the phase command read the same list.
if [ "${ONLY_PHASE:-}" = "" ] && [ "$MODE_COMMIT" -eq 1 ] && [ -n "$PLAN_BASE_REV" ]; then
  CHANGE_LIST="$GATE_TMP/only-phase-range-files.txt"
  if ! git -C "$ROOT" diff --name-only "$PLAN_BASE_REV" HEAD > "$CHANGE_LIST"; then
    emit_fatal_verdict "only-phase : could not compute the --plan-base..HEAD change list"
    exit 1
  fi
fi
EXPORT_LAYOUT_SELECTED=0
# The planner's own impacted run set ($PLAN_RUN_TESTS_NUL, written above from
# $PLAN_FILE) is a SECOND selection input, unioned with the changed list by the phase's own
# `--impacted-from`. It is passed to BOTH the probe and the phase command, and only when the file
# exists and is non-empty -- so a run with no plan (a bare --full, or any mode that built none) keeps
# exactly today's command. The leading space -- like $EXPORT_LAYOUT_EVIDENCE_ARG -- keeps that
# no-impacted spelling byte-identical to what the gate built before this change.
EXPORT_LAYOUT_IMPACTED_ARG=""
if [ -n "${PLAN_RUN_TESTS_NUL:-}" ] && [ -s "${PLAN_RUN_TESTS_NUL}" ]; then
  EXPORT_LAYOUT_IMPACTED_ARG=" --impacted-from $PLAN_RUN_TESTS_NUL"
fi
# --only-phase: phase_enabled() keeps the OSS-routing probe from running at all when the
# caller restricted the run to a DIFFERENT phase -- a probe failure must never turn another phase's
# verdict into exit 1. When IS the named phase the probe is skipped too: the bisect
# already knows the phase is the one under test, and a probe that would not select it is not
# evidence the phase has nothing to judge.
if phase_enabled && { [ "$MODE_COMMIT" -eq 1 ] || [ -n "$FULL_RANGE_BASE" ]; } && [ -n "${CHANGE_LIST:-}" ] && [ -s "$CHANGE_LIST" ] && [ -f "$SCRIPT_ROOT/tools/export/export-layout-tests.js" ]; then
  if [ "${ONLY_PHASE:-}" = "" ]; then
    EXPORT_LAYOUT_SELECTED=1; SELECTED_PHASES="$(_dedupe_words $SELECTED_PHASES)"
  elif EXPORT_LAYOUT_SELECT="$(node "$SCRIPT_ROOT/tools/export/export-layout-tests.js" --repo "$ROOT" --select --files-from "$CHANGE_LIST"$EXPORT_LAYOUT_IMPACTED_ARG 2>"$GATE_TMP/export-layout-select.stderr")"; then
    case "$EXPORT_LAYOUT_SELECT" in
      selected*) EXPORT_LAYOUT_SELECTED=1; SELECTED_PHASES="$(_dedupe_words $SELECTED_PHASES)" ;;
    esac
  else
    emit_fatal_verdict "selection probe failed (see $GATE_TMP/export-layout-select.stderr)"
    exit 1
  fi
fi

shell_quote_words() {
  local word quoted out=""
  for word in "$@"; do
    printf -v quoted '%q' "$word"
    out="$out $quoted"
  done
  printf '%s' "$out"
}

# The run-first wiring.
# Both helpers read the ONE list this run wrote to "$RUN_FIRST_FILE" (computed once below, before
# the first test phase starts). Neither can ever fail the gate: with no list -- or on any error --
# it prints the caller's own order unchanged, so a phase command is byte-identical to the one
# before run-first on a run with no base.
#
# run_first_runner_arg: the `--run-first-file <list>` word pair for the phases that invoke a
# project runner (packages/ctm/bin/run-test-suite.js, packages/agent/tests/run-hermetic.js). These
# runners own the ordering (partitionRunFirst); the gate only names the list.
run_first_runner_arg() {
  [ -n "${RUN_FIRST_FILE:-}" ] && [ -s "$RUN_FIRST_FILE" ] || return 0
  printf ' --run-first-file %q' "$RUN_FIRST_FILE"
}

# run_first_order_files: the same files, reordered so the ones the list names come first, quoted
# for the gate's own command string -- the bare `node --test` lanes, which hand an explicit file
# list to node rather than to a project runner. tools/run-first-list.js --order-argv is the ordering
# (stable: the listed files in LIST order, then the rest in the order given). A failed or
# non-permuting reorder falls back to the caller's own list, never a shorter one.
run_first_order_files() {
  if [ -z "${RUN_FIRST_FILE:-}" ] || [ ! -s "$RUN_FIRST_FILE" ] || [ "$#" -eq 0 ]; then
    shell_quote_words "$@"
    return 0
  fi
  local ordered="" rc=0
  ordered="$(node "$SCRIPT_ROOT/tools/run-first-list.js" --order-argv --run-first-file "$RUN_FIRST_FILE" -- "$@" 2>/dev/null)" || rc=$?
  if [ "$rc" -ne 0 ] || [ -z "$ordered" ]; then
    printf '[test-gate] run-first: --order-argv failed for this lane (rc=%s); keeping its own file order\n' "$rc" >&2
    shell_quote_words "$@"
    return 0
  fi
  local -a files=()
  local line=""
  while IFS= read -r line; do
    [ -n "$line" ] && files+=("$line")
  done <<< "$ordered"
  if [ "${#files[@]}" -ne "$#" ]; then
    printf '[test-gate] run-first: --order-argv dropped a file (%s in, %s out); keeping its own file order\n' "$#" "${#files[@]}" >&2
    shell_quote_words "$@"
    return 0
  fi
  shell_quote_words "${files[@]}"
}

project_phase_command() {
  local project="$1" phase="$2" file rel transport
  shift 2
  local files=("$@") project_files=()
  [ ${#files[@]} -gt 0 ] || return 3
  if ! transport="$(node_invocation_args "$phase")"; then return 2; fi
  case "$project" in
    ctm)
      for file in "${files[@]}"; do project_files+=("${file#"$GATE_CTM_DIR"}"); done
      printf "cd %q && node bin/run-test-suite.js%s%s%s" "$ROOT/packages/ctm" "$RUNNER_CACHE_SUFFIX" "$transport" "$(shell_quote_words "${project_files[@]}")"
      ;;
    memda)
      for file in "${files[@]}"; do project_files+=("${file#"$GATE_AGENT_DIR"}"); done
      printf "cd %q && node tests/run-hermetic.js%s%s%s" "$ROOT/packages/agent" "$RUNNER_CACHE_SUFFIX" "$transport" "$(shell_quote_words "${project_files[@]}")"
      ;;
    # The data migrator's suite (this tree's `installer` project): plain `node --test` files run
    # from the migrator's own directory, exactly like the relay project's lane above. Its directory is the project
    # id itself -- GATE_INSTALLER_DIR above is a different thing (the create-memda package, which is
    # the OSS path map's SOURCE spelling for `packages/installer`) -- and the project does not exist
    # in the export at all, so this branch is never reached there.
    installer)
      for file in "${files[@]}"; do project_files+=("${file#installer/}"); done
      printf "cd %q && node %q --phase %q%s%s -- node --test%s" "$ROOT/packages/installer" "$SCRIPT_ROOT/tools/with-test-slots.js" "$phase" "$RUNNER_CACHE_SUFFIX" "$transport" "$(shell_quote_words "${project_files[@]}")"
      ;;
    root|shared-storage|create-memda)
      printf "cd %q && node %q --phase %q%s%s -- node --test%s" "$ROOT" "$SCRIPT_ROOT/tools/with-test-slots.js" "$phase" "$RUNNER_CACHE_SUFFIX" "$transport" "$(shell_quote_words "${files[@]}")"
      ;;
    *) return 3 ;;
  esac
}

phase_selected() {
  local name="$1"
  # --only-phase: the run is restricted to ONE phase, in EVERY mode. This is the earliest
  # word, so every phase whose build block calls phase_selected() (doc-lint, ctm-lint, memda-lint,
  # derived-fresh, release-contracts, test-substrate, the unit/changed lanes, ctm-render-edited)
  # is skipped unless it IS the name. The phases that never call it are covered instead by their
  # own phase_enabled() guard and by the G0 filter below.
  if [ -n "$ONLY_PHASE" ]; then
    [ "$name" = "$ONLY_PHASE" ]
    return
  fi
  # Planned project files replace both the former whole-unit G2 lane and its
  # --changed G3 supplement. Broad fallbacks deliberately keep those lanes.
  if [ "$PLAN_EXECUTION" -eq 1 ]; then
    case "$name" in ctm-unit|memda-unit|ctm-changed|memda-changed|shared|create-memda-unit) return 1 ;; esac
  fi
  [ "$MODE_COMMIT" -eq 0 ] && return 0
  case " $SELECTED_PHASES " in
    *" $name "*) return 0 ;;
    *) return 1 ;;
  esac
}

# GATE_SKIP_LOCK (from lib-test-gate-classes.sh's
# SKIP_LOCK) no longer gates anything -- there is no lock left to skip -- and
# now that the lock is deleted entirely, a message that still says "skipping
# the host-wide gate lock" is actively misleading (there is no lock to skip).
# The underlying signal is a docs-only commit with no planned Node obligations;
# a docs-class change may still carry a real planned contract owner.
if [ "$GATE_SKIP_LOCK" -eq 1 ]; then
  if [ "$PLAN_HAS_NODE_OBLIGATIONS" -eq 1 ]; then
    echo "[test-gate] documentation-class commit: retaining planned Node contracts"
  else
    echo "[test-gate] docs-only commit: no test lanes selected"
  fi
fi

# --print-phases is the read-only selection seam the
# release-contracts regression test drives (tests/gate-phase-selection.test.js).
# It reports the EFFECTIVE list -- the exact predicate every G0/G1/G2/G3 build
# block below calls, so a PLAN_EXECUTION suppression shows as the lane not being
# listed -- and exits before the first group block: no phase command runs, no
# lane is handed a file list, and the terminal verdict is the normal PASS of a
# run that selected nothing to fail. It is placed after the plan block on
# purpose: PLAN_EXECUTION is only decided there, so the list is the one the DAG
# would really build. Reading it costs one ordinary commit-mode plan build, the
# same one every --commit run already pays.
if [ "$PRINT_PHASES" -eq 1 ]; then
  PRINT_PHASES_LIST=""
  # --full reports full_mode_phase_names() -- the same predicate the G2 block below
  # schedules from -- rather than phase_selected(), which is a no-op pass outside --commit and
  # would therefore list the whole DAG as if routing had chosen it.
  if [ "$MODE_FULL" -eq 1 ]; then
    for _print_phase in $(full_mode_phase_names); do PRINT_PHASES_LIST="$PRINT_PHASES_LIST $_print_phase"; done
  fi
  for _print_phase in $SELECTED_PHASES; do
    if phase_selected "$_print_phase"; then PRINT_PHASES_LIST="$PRINT_PHASES_LIST $_print_phase"; fi
  done
  PRINT_PHASES_LIST="$(_dedupe_words $PRINT_PHASES_LIST)"
  if [ -z "$PRINT_PHASES_LIST" ]; then PRINT_PHASES_LIST="none"; fi
  # Same shape as before this change: one leading space before the first name (or before `none`).
  PRINT_PHASES_LIST=" $PRINT_PHASES_LIST"
  echo "[test-gate] print-phases:${PRINT_PHASES_LIST}"
  exit 0
fi

# Compute the run-first list ONCE, before the first test phase
# starts, from a base this gate already judges its delta against. Under --full that is the resolved
# range base (FULL_RANGE_BASE). Otherwise it is derived here, SEPARATELY from CHANGED_BASE (which
# the G3 --changed lanes keep judging exactly as before): --commit's CHANGED_BASE is HEAD, and
# `${HEAD}...HEAD` is an empty diff, so the post-merge verifier would order nothing. Run-first uses
# the merge's first parent instead -- `${PLAN_BASE_REV:-HEAD~1}`, the same base the commit-mode rules
# at the top of this file select against -- which is the previous main. A staged snapshot stays
# `${PLAN_BASE_REV:-HEAD~1}` and a plain --changed stays main, both of which are already the G3 base.
# If the commit-mode base does not resolve to a commit (a root commit has no HEAD~1) the list is off
# with that reason.
# A mode with no such base (a plain --fast push with no --changed, a lint-only invocation) has
# nothing to order by, so the list is off and every phase keeps its own order. This NEVER fails the
# gate and never drops or skips a phase: run-first is an ORDER over what already runs.
RUN_FIRST_FILE=""
if [ "$MODE_FULL" -eq 0 ] && [ "$MODE_CHANGED" -eq 1 ]; then
  if [ "$MODE_STAGED_SNAPSHOT" -eq 1 ]; then CHANGED_BASE="${PLAN_BASE_REV:-HEAD~1}"; elif [ "$MODE_COMMIT" -eq 1 ]; then CHANGED_BASE="HEAD"; else CHANGED_BASE="main"; fi
fi
RUN_FIRST_BASE=""
RUN_FIRST_OFF_REASON=""
if [ "$MODE_FULL" -eq 1 ]; then
  RUN_FIRST_BASE="${FULL_RANGE_BASE:-}"
  [ -n "$RUN_FIRST_BASE" ] || RUN_FIRST_OFF_REASON="no base rev for this mode"
elif [ "$MODE_CHANGED" -eq 1 ]; then
  if [ "$MODE_COMMIT" -eq 1 ]; then
    RUN_FIRST_BASE="${PLAN_BASE_REV:-HEAD~1}"
    if ! git -C "$ROOT" rev-parse --verify --quiet "${RUN_FIRST_BASE}^{commit}" >/dev/null 2>&1; then
      RUN_FIRST_OFF_REASON="$RUN_FIRST_BASE does not resolve to a commit"
      RUN_FIRST_BASE=""
    fi
  else
    RUN_FIRST_BASE="${CHANGED_BASE:-}"
    [ -n "$RUN_FIRST_BASE" ] || RUN_FIRST_OFF_REASON="no base rev for this mode"
  fi
else
  RUN_FIRST_OFF_REASON="no base rev for this mode"
fi
if [ -n "$RUN_FIRST_OFF_REASON" ]; then
  echo "[test-gate] run-first: off ($RUN_FIRST_OFF_REASON)"
elif [ -z "${GATE_TMP:-}" ] || [ ! -d "${GATE_TMP:-}" ]; then
  echo "[test-gate] run-first: off (no gate tmp directory)"
elif ! node "$SCRIPT_ROOT/tools/run-first-list.js" --root "$ROOT" --base "$RUN_FIRST_BASE" --out "$GATE_TMP/run-first.txt" 2>"$GATE_TMP/run-first.err"; then
  echo "[test-gate] run-first: off (list builder failed for base $RUN_FIRST_BASE)"
elif [ -s "$GATE_TMP/run-first.txt" ]; then
  RUN_FIRST_FILE="$GATE_TMP/run-first.txt"
  echo "[test-gate] run-first: $(wc -l < "$GATE_TMP/run-first.txt" | tr -d ' ') file(s) from $RUN_FIRST_BASE..HEAD"
else
  echo "[test-gate] run-first: 0 file(s) from $RUN_FIRST_BASE..HEAD"
fi

# The DAG. Groups build their member (name, cmd) pairs from
# the SAME phase_selected()/MODE_* gating as before -- only the execution shape
# changed (concurrent within a group, groups run in sequence) -- then hand the
# whole pair list to run_phase_group in one call so its members overlap.

# The EXPORT-VIEW BASE. Both export views
# (tools/file-size-lint.js#functionSizeExportViewCheck -> the export's function-size-export-view module,
# and tools/layout-literal-lint.js#exportViewCheck -> the export's layout-literal-export-view module)
# judge a DELTA against a merge-base, and both SEARCH for it over origin/main and main when no
# override is set. That search is only as good as the clone's refs: in a gate clone `origin` is the
# host's live main, so the nearest merge-base lands far behind HEAD and the window covers other
# lanes' commits (a release gate once ran its lint phases red over files that were not that run's
# change). The gate knows its own base, so it binds it:
#
#   * commit mode, OR --full --plan-base: the plan's base -- --plan-base when given, else HEAD
#     (HEAD~1 for a staged snapshot), i.e. the same commit the plan itself diffs against. Under
#     --full the base is the range base (`FULL_RANGE_BASE`), so the views judge the same <base>..HEAD
#     delta the range phases do; --full with no base keeps the HEAD/--changed arms below;
#   * --fast --changed: the plan base is `main` (the changed lane);
#   * --full/--fast with no plan base (a release gate on a tip): HEAD, so both views print NARROWED
#     and judge only uncommitted changes, which is none on a committed tip -- narrowed, never a
#     silent pass, and never a wide window either.
#
# An unresolvable base leaves both unset, which is exactly today's search (fail-open to the refs,
# never to a silent pass: a base that cannot be resolved is a visible SKIPPED line in the view).
EXPORT_VIEW_BASE=""
if [ -n "$PLAN_BASE_REV" ]; then
  EXPORT_VIEW_BASE="$(git -C "$ROOT" rev-parse --verify "${PLAN_BASE_REV}^{commit}" 2>/dev/null)"
elif [ "$MODE_COMMIT" -eq 1 ]; then
  EXPORT_VIEW_BASE="$(git -C "$ROOT" rev-parse --verify "${PLAN_BASE:-HEAD}^{commit}" 2>/dev/null)"
elif [ "$MODE_FAST" -eq 1 ] && [ "$MODE_CHANGED" -eq 1 ]; then
  EXPORT_VIEW_BASE="$(git -C "$ROOT" rev-parse --verify "${PLAN_BASE:-main}^{commit}" 2>/dev/null)"
else
  EXPORT_VIEW_BASE="$(git -C "$ROOT" rev-parse --verify "HEAD^{commit}" 2>/dev/null)"
fi
# The same binding as a command prefix, for the ONE phase that runs a lint and a node test runner in
# the same `bash -c` (test-substrate, below): the assignment is scoped to the lint commands
# themselves, so the node tier in that string never inherits an export-view base -- tests that
# exercise the ref SEARCH (the layout-literal export-view test) must see the real
# environment, not the gate's. LAYOUT_LITERAL_BASE keeps an operator's own value (`:-`): a base the
# operator named explicitly is never overridden. Empty when no base resolved, which binds nothing.
EXPORT_VIEW_ENV=""
if [ -n "$EXPORT_VIEW_BASE" ]; then
  EXPORT_VIEW_ENV="FUNCTION_SIZE_BASE='$EXPORT_VIEW_BASE' LAYOUT_LITERAL_BASE='${LAYOUT_LITERAL_BASE:-$EXPORT_VIEW_BASE}' "
fi

# Test-cache retention runs HERE, once, before the first phase of
# every gate mode. Synchronous and budgeted (15 s) on purpose: a background child would outlive
# the gate and trip process hygiene, and the call must never change the verdict (`|| true`).
# --if-due keeps an ordinary run to one state-file read; a run that spends its budget records a
# shard cursor for the next one (tools/test-cache-retention.js).
node "$SCRIPT_ROOT/tools/test-cache-retention.js" --if-due 86400000 --budget-ms 15000 || true

# Predicate convention for the G0 change-class guards below:
#
#   grep -qE "<ere>" < <(printf '%s\n' "${CHANGE_FILES[@]-}")
#
# i.e. the producer is a PROCESS SUBSTITUTION, never a pipe. The naive
# `printf '%s\n' "${CHANGE_FILES[@]-}" | grep -qE <ere>` is WRONG under this script's
# `set -uo pipefail` (line 48): bash's printf builtin issues one write() per argument, so `grep -q`
# can exit the instant its first match arrives while printf is still writing; printf then dies of
# SIGPIPE (141), pipefail surfaces 141 as the whole pipeline's status, and the predicate reads FALSE
# even though a line matched. Measured ~20 misses in 2000 iterations on an idle host, far more under
# load; this dropped model-facts-lint from G0 in one of two identical runs and redded the
# overlap ON/OFF case of tests-integration/test-gate-deferred-joins.test.js. With the producer in a process
# substitution its SIGPIPE can never reach the predicate's status -- `grep -q`'s own 0/1 is the
# verdict. Process substitution is fine under bash 3.2 (macOS): no mapfile/wait -n/[[ -v ]] here.
#
# Two G0 guards (split-check, oss-lint) keep the ORIGINAL `printf ... | grep -qE` bytes: their exact
# text is pinned by the gate-hook-layout test, and the oss-lint change class must stay
# a single-quoted `grep -qE` argument because the OSS destination release test reads it as one (see
# the note above that guard). Those two sites are the only ones still in the racy shape.

# G0: lint is owned once here for every gate mode; G2 invokes project runners directly.
G0_ARGS=()
if phase_selected doc-lint; then
  G0_ARGS+=("doc-lint" "$(phase_cmd doc-lint "node '$SCRIPT_ROOT/tools/doc-status-lint.js' --repo-root '$ROOT' && node '$SCRIPT_ROOT/tools/generate-doc-index.js' --docs-dir '$ROOT/packages/ctm/docs' --check")")
fi
# derived-fresh -- replay every `.ctm.json#landing.refresh` entry's own
# command in the tree being gated and FAIL, naming the path and the command, when an owned
# path differs afterwards (tools/landing-derived-paths.js --check does the run + `git diff`;
# the phase's wall time is the standard G0 PASS/FAIL line). `--commit --staged-snapshot` OR
# `--full` (the full arm; probed:
# `--check` leaves the gated tree byte-identical -- tools/landing-derived-paths.js replays in a
# private copy, verified with `git status --porcelain` empty after a probe run): the checker
# writes nothing, so a whole-tree freshness check is safe here and the nightly owns it.
# phase_selected() is a no-op PASS for --fast/--full, so the MODE_COMMIT guard is named here
# exactly as ctm-render-edited's is.
#
# Cost note (instrumentation only, no behaviour change). The phase builds a private
# replay worktree and materializes `node_modules` into it, so its cost sits well under the phase's
# 60 s threshold: the private replay tree is a fresh `mkdtemp` (REPLAY_PREFIX) per run and is
# removed on every path, so run 1 and run N cost the same -- only the OS page cache moves. That
# keeps the phase within its budget with no follow-up owed. (A derived-path delta is stale by
# construction, so `checkFresh` returns after the FIRST refresh entry with a stale path, which is
# why the delta is deliberately the LAST `landing.refresh` entry: every entry command replays before
# the check judges, and the wall time is the full phase.)
if { [ "$MODE_FULL" -eq 1 ] || { [ "$MODE_COMMIT" -eq 1 ] && [ "$MODE_STAGED_SNAPSHOT" -eq 1 ]; }; } && phase_selected derived-fresh; then
  G0_ARGS+=("derived-fresh" "$(phase_cmd derived-fresh "cd '$ROOT' && node '$SCRIPT_ROOT/tools/landing-derived-paths.js' --root '$ROOT' --check")")
fi
# Both project lint
# phases run with the DIFFERENTIAL verdict, so a lint that is already red on the plan base no longer
# stops a commit that never touched it (`node tools/lint-parallel.js --base <rev>`; the run prints
# PRE-EXISTING rows instead of FAIL for those entries). Only the two modes whose plan diffs a base
# qualify -- `--commit` and `--fast --changed`; `--full`, `--slow`, landing admission and the verifier
# keep today's absolute verdict: landing admission and the verifier do not
# pass --base. The base is `--plan-base` when the caller resolved one (PLAN_BASE_REV, empty
# otherwise), which is the same commit `EXPORT_VIEW_BASE` and the plan itself diff against; no base
# resolved means no flag, i.e. today's command. The value is interpolated HERE, at construction time:
# a phase command runs under `bash -c`, which never sees this file's shell variables.
LINT_BASE_REV=""
if [ -n "$PLAN_BASE_REV" ] && { [ "$MODE_COMMIT" -eq 1 ] || { [ "$MODE_FAST" -eq 1 ] && [ "$MODE_CHANGED" -eq 1 ]; }; }; then
  LINT_BASE_REV="$PLAN_BASE_REV"
fi
if phase_selected ctm-lint; then
  # `npm run lint` → tools/lint-parallel.js, which must know WHICH gate phase it is
  # running as so it can honour a `{file:"phase:ctm-lint", test:"<cmd>"}` entry. `--phase` on the
  # runner is the unrelated broker phase label, so the gate names itself through the THIRD
  # (outer-prefix) argument instead: the exported var rides the same `bash -c` bytes the member
  # executes, so it survives the runner's own `cd … && node …` and reaches every lint child.
  G0_ARGS+=("ctm-lint" "$(phase_cmd ctm-lint "cd '$ROOT/packages/ctm' && $GATE_NPM run lint${LINT_BASE_REV:+ -- --base $LINT_BASE_REV}" "export CTM_GATE_PHASE=ctm-lint; ")")
fi
if phase_selected memda-lint; then
  G0_ARGS+=("memda-lint" "$(phase_cmd memda-lint "cd '$ROOT/packages/agent' && $GATE_NPM run lint${LINT_BASE_REV:+ -- --base $LINT_BASE_REV}" "export CTM_GATE_PHASE=memda-lint; ")")
fi
# tools/lint-model-facts.js is a repo-root lint, not part of either project's own
# lint-chain.json, and the ctm-src/memda-src change classes above don't select
# ctm-lint/memda-lint (those only run on a lint-config-only or "everything" commit) --
# so it is gated directly on the staged/changed file set here, independent of
# phase_selected(): it must run whenever any changed file is
# under packages/agent/ or packages/ctm/{lib,server.js,workers}. It
# also fires on the lint script or its own test file changing directly --
# a commit touching ONLY tools/lint-model-facts.js/tests/lint-model-facts.test.js (no
# packages/agent/ or packages/ctm/ file) used to skip this phase entirely.
# It is a
# WHOLE-TREE lint, and CHANGE_FILES is empty outside --commit, so `--full` never registered it
# (eight such phases). The MODE_FULL arm runs it on every full gate; the commit arm
# is byte-identical to what it was.
if [ "$MODE_FULL" -eq 1 ] || grep -qE "^${GATE_AGENT_DIR}|^${GATE_CTM_DIR}(lib/|server\.js\$|workers/)|^${BIN_DIR_NAME}/lint-model-facts\.js\$|^tests/lint-model-facts\.test\.js\$" < <(printf '%s\n' "${CHANGE_FILES[@]-}"); then
  G0_ARGS+=("model-facts-lint" "$(phase_cmd model-facts-lint "node '$SCRIPT_ROOT/tools/lint-model-facts.js'")")
fi
# tools/lint-shared-copy-parity.js
# is a repo-root lint too. Rule one: sqlite-write-lock.js and sqlite-write-retry.js must each stay
# byte-identical across their root/shared and memda/shared copies. Rule two: the lock DB the module opens beside the lock path (a `.mutex` sibling) may
# only be named by the module itself (plus the docs/tests that deliberately name it), because an
# unrelated open()+close() on that path silently drops a live holder's POSIX lock.
# Gated on the files that can break either rule directly (narrow on purpose: a docs-only or
# tests-only commit must keep its exact phase list).
# Whole-tree
# lint, so the MODE_FULL arm runs it on every full gate; commit arm unchanged.
if [ "$MODE_FULL" -eq 1 ] || grep -qE "^(${GATE_AGENT_DIR})?${GATE_SHARED_DIR}sqlite-write-(lock|retry)\.js\$|^${GATE_CTM_DIR}tests/helpers/temp-db\.js\$|^${BIN_DIR_NAME}/lint-shared-copy-parity\.js\$|^tests/lint-shared-copy-parity\.test\.js\$" < <(printf '%s\n' "${CHANGE_FILES[@]-}"); then
  G0_ARGS+=("shared-copy-parity-lint" "$(phase_cmd shared-copy-parity-lint "node '$SCRIPT_ROOT/tools/lint-shared-copy-parity.js'")")
fi
# tools/lint-model-roles.js: model choice stays in packages/agent/llm/model-roles.js.
# Same repo-root-lint gating as model-facts-lint; also fires on packages/ctm/public/.
# Whole-tree
# lint, so the MODE_FULL arm runs it on every full gate; commit arm unchanged.
if [ "$MODE_FULL" -eq 1 ] || grep -qE "^${GATE_AGENT_DIR}|^${GATE_CTM_DIR}(lib/|public/|server\.js\$|workers/)|^${BIN_DIR_NAME}/lint-model-roles\.js\$|^tests/lint-model-facts\.test\.js\$" < <(printf '%s\n' "${CHANGE_FILES[@]-}"); then
  G0_ARGS+=("model-roles-lint" "$(phase_cmd model-roles-lint "node '$SCRIPT_ROOT/tools/lint-model-roles.js'")")
fi
# Split files (docs/contributing/split-files.md): an edited entry/section whose generated link
# code was not rebuilt silently diverges. Runs on --full and on any commit touching the workspace
# tree or the split tooling. The codemod and its libs are the destination's, so a tree that does
# not carry them is a clean no-op: the guard is the SCRIPT, and the workspace root it scans comes
# from the layout table above.
if [ -f "$SCRIPT_ROOT/tools/split-section.js" ] && { [ "$MODE_COMMIT" -eq 0 ] || printf '%s\n' "${CHANGE_FILES[@]-}" | grep -qE "^(${GATE_CTM_DIR}|${GATE_AGENT_DIR}|${GATE_SHARED_DIR}|${GATE_INSTALLER_DIR})|^${BIN_DIR_NAME}/split-section\.js\$|^${BIN_DIR_NAME}/lib/a4-"; }; then
  G0_ARGS+=("split-check" "$(phase_cmd split-check "cd '$ROOT' && node '$SCRIPT_ROOT/tools/split-section.js' check-all --root '$GATE_WORKSPACE_DIR'")")
fi
# OSS root-wide lints (`npm run lint:oss`: file-size and function-size over tools/ and packages/*,
# which the per-package chains do not cover on their own). Runs on --full and on any commit touching
# the workspace tree or the lint tooling itself. The root lint chain is the destination's, so a tree
# that does not carry it is a clean no-op: the guard is the chain manifest. This guard is the one
# place a change class must be a single-quoted `grep -qE` literal (the destination's release test
# reads it as one), so it names the layout through the path map's OWN source spellings, which the
# export re-spells for it, rather than through a variable.
if [ -f "$SCRIPT_ROOT/lint/lint-chain.json" ] && { [ "$MODE_COMMIT" -eq 0 ] || printf '%s\n' "${CHANGE_FILES[@]-}" | grep -qE '^(packages/ctm/|packages/agent/|packages/shared/|packages/installer/|tools/|lint/)|package\.json$'; }; then
  G0_ARGS+=("oss-lint" "$(phase_cmd oss-lint "cd '$ROOT' && $GATE_NPM run lint:oss")")
fi
# The parity catalogue lint: the
# parity harness owns parity/** and the future migrator owns migrate/**, so a change to either
# runs the designed-change catalogue lint. `--gate` mode blocks every lint error EXCEPT an open
# owner decision (rule `undecided`), which is printed as a warning instead of
# failing every unrelated harness commit; completeness ("no undecided entries") is enforced by
# `parity/cli.js phase-check` before a phase may start, not by this per-commit lint.
# Same repo-root-lint gating as model-facts-lint (CHANGE_FILES is populated only in commit mode
# or --fast --changed), so a docs-only commit keeps its exact phase list.
# The catalogue
# is a property of the tree, so the MODE_FULL arm runs the lint on every full gate; commit arm
# unchanged.
# The export isolation ratchet.
# The export CLI routes --check measures the whole isolation debt at one rev (unmapped paths,
# denyTerms hits per destination policy, cross-destination requires); --ratchet refuses a commit
# that makes it worse while the existing debt is burned down. G0 and every gate mode that runs it
# (~3 s). The routing config is the gate's OWN tree (the rule above); the repo checked is $ROOT.
# An ABSENT ledger is a FAIL, never a silent skip. The old guard existed only
# until lint/oss-isolation-baseline.json landed in its own isolated commit; keeping
# it after that turns "the ratchet's ledger is missing" into "the check passed", which is the
# fail-open this site is. The ledger lives in lint/ (routing rule oss-isolation-baseline, personal):
# its keys name the deny-term classes, so an oss-routed copy would be isolation debt itself; and not
# under tools/, which gate-test fixtures copy wholesale. A staged-snapshot run IS a detached worktree
# at a throwaway commit of the staged tree, so --staged (`git write-tree` in $ROOT) reads exactly
# the tree `git commit` would write.
#
# The one tree that neither runs nor fails this phase is a tree that carries no export tooling at
# all -- a copied gate fixture. That probe is on the TOOLING (the export CLI), never on
# the ledger: a tree with the tooling and no ledger FAILS.
if [ ! -f "$SCRIPT_ROOT/tools/export.js" ]; then
  echo "[test-gate] oss-isolation: not run (this tree carries no tools/export.js at $SCRIPT_ROOT)"
else
  OSS_ISOLATION_REV="--rev HEAD"
  if [ "$MODE_STAGED_SNAPSHOT" -eq 1 ]; then OSS_ISOLATION_REV="--staged"; fi
fi
# The export-layout phase's command (selection above; the rule in the export layout runner).
# The phase CLI is deliberately NOT wrapped in a slot lease of its own: the export layout runner
# gives EACH of its expensive stages (the export, `npm ci`, and every exported test file) its own
# tools/with-test-slots.js `--phase` grant, released when that stage's command exits. One
# opaque lease around the whole orchestrator was a single slot, and the nested test runner's own
# weighted request (a child-process file leases 2 CPU slots) could not be borrowed from it -- the very
# failure this phase exists to judge, not one it may fail on.
# The tree under test is the snapshot commit in a staged-snapshot run (the hook's throwaway commit of
# the staged index) and, standalone, a throwaway `write-tree`+`commit-tree` of the index -- never a
# ref move, never a commit of the author's.
# The privacy phase. `cli.js scan` classifies every
# path of the tree with THIS tree's export routing registry: an oss-routed path is judged for
# paths/names/terms/secrets/binaries, the rest for secrets (scan.js applies that itself), and
# `gitleaks` is in the set so a missing or mis-versioned pinned tool is UNMEASURED -- which fails
# exactly like a leak (and no flag turns a check off). `commits` is deliberately absent: the
# gate has no range to judge, and asking for it without a `--since` would report unmeasured on every
# run (the push-time layers own the pushed range). `private-content` is absent for the same reason --
# its index comes from `cli.js index --rev`, not from a single tree.
#
# The commit scan reads proposed changes: current working-tree bytes (staged, unstaged, and new
# nonignored files), or, for a staged snapshot (a train, a hook snapshot), the committed change set
# PLAN_BASE..HEAD read from HEAD's tree. Full publication scans stay separate.
# The engine and routing policy come from the GATE's tree ($SCRIPT_ROOT); scanned tree: $ROOT.
# Like the isolation phase, a tree that carries no engine at all (a copied gate fixture) cannot run
# this check; unlike it, there is nothing to fail closed ON -- the phase's whole subject is the
# engine -- so it prints the reason and does not join G0.
# The
# nightly could not report this phase at all (it was registered only for --commit). The
# --full arm registers it whenever a range base resolved; --full with no base is a printed
# skip, and the commit arm is byte-identical.
if { [ "$MODE_COMMIT" -eq 1 ] || [ -n "$FULL_RANGE_BASE" ] || [ "${ONLY_PHASE:-}" = "privacy" ]; } && phase_selected privacy; then
  if [ ! -f "$SCRIPT_ROOT/tools/privacy/cli.js" ]; then
    echo "[test-gate] privacy: not run (this tree carries no tools/privacy/cli.js at $SCRIPT_ROOT)"
  else
    PRIVACY_SCAN_SOURCE="--working-tree"
    # A staged-snapshot run (the landing train, and the hook's snapshot) is a detached worktree at an
    # already-BUILT commit: nothing is staged there, so `--staged` (`git diff --cached`) read ZERO
    # files and reported clean -- every landing train before this fix scanned=0
    # (a hostname and private-ipv4 errors reached origin through it). The scan is the
    # committed change set instead, PLAN_BASE..HEAD -- the same range that selects this gate's phases
    # (`--changed-from` fails closed: a range that names files can never come back with fewer read).
    if [ "$MODE_STAGED_SNAPSHOT" -eq 1 ]; then PRIVACY_SCAN_SOURCE="--rev HEAD --changed-from '$PLAN_BASE'"; fi
    # Under --full the scan judges the same shape of range, FULL_RANGE_BASE..HEAD --
    # the unverified stretch the nightly owns. Named last so a pure --full run cannot be
    # narrowed by a commit-lane arm.
    if [ "$MODE_FULL" -eq 1 ] && [ -n "$FULL_RANGE_BASE" ]; then PRIVACY_SCAN_SOURCE="--rev HEAD --changed-from '$FULL_RANGE_BASE'"; fi
    # --only-phase privacy: the bisect's scratch worktree is clean, so `--working-tree`
    # would scan nothing and pass. Judge the probed commit's own delta instead, `--plan-base`..HEAD.
    if [ "${ONLY_PHASE:-}" = "privacy" ] && [ -n "$PLAN_BASE_REV" ]; then PRIVACY_SCAN_SOURCE="--rev HEAD --changed-from '$PLAN_BASE_REV'"; fi
    # WHICH policy the scan runs under is a property of the ENGINE's tree, decided exactly as
    # tools/pre-commit-hook.sh decides it: the export routing registry routes personal, so the OSS
    # export never carries it, and in that tree a scan without --generic-only is a PolicyError
    # (exit 2) -- every commit refused by a check that could not run rather than by a finding. The
    # command therefore runs with the engine's GENERIC policy (the destination waivers the export
    # writes to tools/privacy/public-policy.json) and with --source dest: a destination's paths ARE
    # destination paths, so there is no routing to apply. --generic-only is itself REFUSED (exit 2)
    # when routing.json IS present (guard c), so this branch can never weaken a tree that carries
    # the tools policy; there the command is byte-for-byte what it always was.
    PRIVACY_MODE_FLAG=""
    PRIVACY_SOURCE_FLAG="--source tools"
    if [ ! -f "$SCRIPT_ROOT/tools/export/routing.json" ]; then
      PRIVACY_MODE_FLAG="--generic-only"
      PRIVACY_SOURCE_FLAG="--source dest"
    fi
    # A bare 8-hex session-id prefix is not UUID-shaped and the scan above has no session-id check:
    # only the machine-local private session index tells a real prefix from a made-up one (real
    # prefixes can reach main in oss-routed tests, and only a hand-run export audit sees them).
    # So the phase also counts real ids in every public-bound file of $ROOT where the index exists; on
    # a machine without it, or in a tree without the tools-only check, it prints why and passes.
    PRIVACY_SESSION_IDS=""
    if [ -f "$SCRIPT_ROOT/tools/audit/check-public-session-ids.js" ]; then
      PRIVACY_SESSION_IDS=" && node '$SCRIPT_ROOT/tools/audit/check-public-session-ids.js' --repo '$ROOT'"
    fi
    # The MIX-UP guard over the SAME committed range the scan
    # judges, so a commit that landed with --no-verify (both hooks skipped) is still caught when the
    # gate judges its range. It is a RANGE check by construction: a working tree has no base to
    # compare a copy against, and the staged case is the pre-commit hook's own job. Both exits refuse
    # -- 1 is a finding, 2 is unmeasured (a listed workspace repo unreadable or not a git repo) --
    # because a check that cannot run is never a pass. The report is value-free (path, repo id,
    # other path). Guarded by file presence so a tree that carries no copy (the OSS export) runs the
    # scan alone; it reads no routing.json, so it runs in tools and destination mode alike.
    REPO_BOUNDARY_CMD=""
    if [ -f "$SCRIPT_ROOT/tools/repo-boundary-check.js" ]; then
      REPO_BOUNDARY_RANGE=""
      if [ "$MODE_STAGED_SNAPSHOT" -eq 1 ] && [ -n "$PLAN_BASE" ]; then REPO_BOUNDARY_RANGE="$PLAN_BASE"
      elif [ "$MODE_FULL" -eq 1 ] && [ -n "$FULL_RANGE_BASE" ]; then REPO_BOUNDARY_RANGE="$FULL_RANGE_BASE"
      elif [ "${ONLY_PHASE:-}" = "privacy" ] && [ -n "$PLAN_BASE_REV" ]; then REPO_BOUNDARY_RANGE="$PLAN_BASE_REV"
      fi
      if [ -n "$REPO_BOUNDARY_RANGE" ]; then
        REPO_BOUNDARY_CMD=" && node '$SCRIPT_ROOT/tools/repo-boundary-check.js' --range '$REPO_BOUNDARY_RANGE..HEAD' --repo '$ROOT'"
      fi
    fi
    # The real-life sweep folds into THIS phase's verdict, exactly as the scan above does: the
    # lint's exit 1 (a real-life example on the tree) fails the phase, and its exit 2 (a family
    # it could not judge -- an unmeasured private family or an approval it could not verify
    # against CTM) is remapped to the runner's INCONCLUSIVE (exit 3), never read as clean. The
    # command is guarded by file presence for the same reason the scan is (a copied gate fixture
    # carries no lint); it reads no routing.json, so it runs in tools and destination mode alike.
    REAL_LIFE_CMD=""
    if [ -f "$SCRIPT_ROOT/tools/real-life-lint.js" ]; then
      REAL_LIFE_CMD=" && { echo '[test-gate] real-life: tree sweep'; node '$SCRIPT_ROOT/tools/real-life-lint.js' --tree; _rl_rc=\$?; if [ \"\$_rl_rc\" -eq 2 ]; then echo '[test-gate] real-life: unmeasured (could not judge the tree; rows above name which)' >&2; exit 3; fi; exit \"\$_rl_rc\"; }"
    fi
    G0_ARGS+=("privacy" "$(phase_cmd privacy "node '$SCRIPT_ROOT/tools/privacy/cli.js' scan --repo '$ROOT' $PRIVACY_SOURCE_FLAG $PRIVACY_SCAN_SOURCE --dest oss --checks paths,names,terms,pii,secrets,binaries,gitleaks,hashed-terms,corpus-fp $PRIVACY_MODE_FLAG$PRIVACY_SESSION_IDS$REPO_BOUNDARY_CMD$REAL_LIFE_CMD")")
  fi
fi
# The core-alone ratchet:
# export the staged tree and run core-alone on it, so a rename, a missing require or a boot-time
# break the export would carry is caught before the commit lands. Two properties matter here:
#   * SELECTION is exact, not a path grep: parity/gate/ev1-core-alone.js --select-only routes the
#     staged paths through the SAME export routing registry the export uses and exits 0 only for
#     an oss-routed JS/package.json or the export tooling. A commit touching only paths routing keeps
#     in tools (docs/, parity/, lint/, ...) therefore keeps its exact phase list. The routing is
#     the gate's OWN tree (the rule above); the repo checked is $ROOT.
#   * It is a RATCHET: main already carries export debt, so the phase fails only on findings the
#     staged tree ADDS over $EV1_BASE (the pre-change commit), never on debt that was already there.
# --base mirrors the oss-isolation block above: a staged-snapshot run IS a detached worktree at a
# throwaway commit whose first parent is the real pre-change commit, and --plan-base wins for a
# merge-of-main. TODO(boot smoke): the export cannot boot from source yet.
EV1_BASE_ARG="--base HEAD"
if [ "$MODE_STAGED_SNAPSHOT" -eq 1 ]; then EV1_BASE_ARG="--base ${PLAN_BASE_REV:-HEAD~1}"; fi
# Under --full the
# ratchet judges FULL_RANGE_BASE..HEAD -- the range the nightly owns -- and the registration guard
# names both halves of that rule: `--full` with a base selects the phase, `--full` without one
# selects nothing (an empty HEAD..HEAD range is a silent pass, which is forbidden), while
# `--fast`/`--slow`/`--commit` keep the historical `--base HEAD` (or snapshot) probe.
if [ "$MODE_FULL" -eq 1 ] && [ -n "$FULL_RANGE_BASE" ]; then EV1_BASE_ARG="--base $FULL_RANGE_BASE"; fi
# --only-phase: the bisect's clean scratch worktree makes the
# historical `--base HEAD` probe judge an empty delta, and the ratchet is a RANGE check -- so it
# judges `--plan-base <parent>`..HEAD instead, and registers without the `--select-only` probe
# (the caller already named the phase; a probe that would not select it is not a skip).
if [ "${ONLY_PHASE:-}" = "" ] && [ -n "$PLAN_BASE_REV" ]; then EV1_BASE_ARG="--base $PLAN_BASE_REV"; fi
# --only-phase: the whole-tree G0 lints and static phases (model-facts-lint,
# shared-copy-parity-lint, model-roles-lint, split-check, oss-lint and the
# others) never consult phase_selected() -- their guards read
# MODE_FULL / CHANGE_FILES / the file list directly -- so the selector drops every G0 member that
# is not the named phase here. A zero-member G0 is a run whose one phase lives in another group.
if [ -n "$ONLY_PHASE" ] && [ ${#G0_ARGS[@]} -gt 0 ]; then
  _op_all=("${G0_ARGS[@]}")
  G0_ARGS=()
  for (( _op_i=0; _op_i<${#_op_all[@]}; _op_i+=2 )); do
    if [ "${_op_all[$_op_i]}" = "$ONLY_PHASE" ]; then
      G0_ARGS+=("${_op_all[$_op_i]}" "${_op_all[$((_op_i+1))]}")
    fi
  done
  unset _op_all _op_i
fi
if [ ${#G0_ARGS[@]} -gt 0 ]; then
  # The two project lint phases run the export views (`npm run lint` -> ./file-size-lint.js /
  # ./layout-literal-lint.js) with no node test runner in the same process tree, so the group
  # exports the base for its members and takes the environment back the moment it returns -- a node
  # tier must never inherit one (see EXPORT_VIEW_ENV above). The binding is NOT inlined in those two
  # phase commands on purpose: tests-integration/test-gate-plan-base.test.js pins the ctm-lint
  # default byte-for-byte, and the run record hashes the constructed command. An operator's own values are
  # restored, never discarded.
  G0_VIEW_FUNCTION_SIZE_BASE_SET=0
  [ -n "${FUNCTION_SIZE_BASE+set}" ] && G0_VIEW_FUNCTION_SIZE_BASE_SET=1
  G0_VIEW_FUNCTION_SIZE_BASE_PREV="${FUNCTION_SIZE_BASE-}"
  G0_VIEW_LAYOUT_BASE_SET=0
  [ -n "${LAYOUT_LITERAL_BASE+set}" ] && G0_VIEW_LAYOUT_BASE_SET=1
  G0_VIEW_LAYOUT_BASE_PREV="${LAYOUT_LITERAL_BASE-}"
  if [ -n "$EXPORT_VIEW_BASE" ]; then
    export FUNCTION_SIZE_BASE="$EXPORT_VIEW_BASE"
    export LAYOUT_LITERAL_BASE="${LAYOUT_LITERAL_BASE:-$EXPORT_VIEW_BASE}"
  fi
  # Overlap: launched inside the export block, so the G0 member subshells inherit
  # the view base and the parent restores it the moment the launch returns -- no node tier of a
  # later group can ever see it. A one-member G0 keeps run_phase_group's live `stream` relay.
  if [ "$GATE_OVERLAP" -eq 1 ] && [ "${#G0_ARGS[@]}" -gt 2 ]; then
    overlap_launch_group "G0" "${G0_ARGS[@]}"
  else
    run_phase_group "G0" "${G0_ARGS[@]}"
  fi
  if [ "$G0_VIEW_FUNCTION_SIZE_BASE_SET" -eq 1 ]; then export FUNCTION_SIZE_BASE="$G0_VIEW_FUNCTION_SIZE_BASE_PREV"; else unset FUNCTION_SIZE_BASE; fi
  if [ "$G0_VIEW_LAYOUT_BASE_SET" -eq 1 ]; then export LAYOUT_LITERAL_BASE="$G0_VIEW_LAYOUT_BASE_PREV"; else unset LAYOUT_LITERAL_BASE; fi
fi
# G0 owns lint, and an EXPLICIT diagnostic --fail-fast keeps the early enforcement it has
# always had (including when G0 was interrupted -- the rows still exist). The DEFAULT gate defers
# it instead (see record_phase_obligation_result below): an ordinary lint result is not an input
# any later group needs, so cutting the run here would discard every independent failure the later
# groups would have found, and a non-PASS obligation is already unable to reach PASS.
if [ "${PLAN_HAS_PHASE_OBLIGATIONS:-0}" -eq 1 ] && [ "${FAIL_FAST:-0}" -eq 1 ]; then
  enforce_phase_obligations
  PHASE_OBLIGATIONS_VERIFIED=1
fi

# G1 (no dependency; the substrate tests guard the runner G2's lanes use, so it
# runs before them): repository-wide release contracts (neither CTM nor Memda
# implementation tests -- kept in one explicit phase so every fast/full verdict
# proves the checked-in public baseline and compatibility decisions are still
# parseable), the test-execution substrate itself, create-memda's own unit
# tier, and packages/shared/ -- packages/shared/'s command is identical whether MODE_FULL is set
# or not, so (unlike ctm-full/memda-full below) it belongs in G1 either way.
NODE_FULL="$MODE_FULL"
G1_ARGS=()
G1_INVOCATION_START=${#NODE_INVOCATION_PHASES[@]}
# stabilization-lint.test.js exceeds the 60 s unit budget, so it moved
# to the integration tier -- same
# 8-file phase membership, integration budget (tools/lib-test-env.js tierForFile). Kept
# ABOVE the `if` so tests/release-manifest-lint.test.js's adjacent-line contract holds.
if phase_selected release-contracts; then
  if prepare_node_phase release-contracts && build_node_phase_command release-contracts "cd '$ROOT' && node '$SCRIPT_ROOT/tools/with-test-slots.js' --phase release-contracts$RUNNER_CACHE_SUFFIX$(node_invocation_args release-contracts) -- node --test $(run_first_order_files    tests/capability-census.test.js tests/capability-manifest-lint.test.js   ) && node tools/release-manifest-lint.js && node tools/capability-manifest-lint.js && node tools/stabilization-lint.js"; then
    G1_ARGS+=("release-contracts" "$NODE_PHASE_COMMAND")
  fi
fi
if phase_selected test-substrate; then
  # tests/lint-model-facts.test.js is listed here -- it was
  # unreachable from every gate phase (model-facts-lint's own guard only ran the lint
  # binary, not this test file; memda-unit only scans packages/agent/tests/; memda-changed skips
  # silently on a root-bin-only commit after the zero-selection-guard fix).
  # tools/privacy-single-engine-lint.js joins the ROOT lint chain here,
  # beside gate-width-lint/test-inputs-lint/file-size-lint/layout-literal-lint -- the same
  # `node tools/<lint>` tail every other root lint is chained through (it also has its own unit test,
  # tests/lint-privacy-single-engine.test.js, which runs in this same phase). The probe is deliberate
  # and mirrors the phase probes around it: a tree that does not carry the script (a copied gate
  # fixture) runs no part of the tail's scripts it lacks, while the real tree always carries it --
  # and in the real tree the lint's exit status is the tail's.
  # The two export-view lints in that tail take the
  # gate's base as an INLINE environment prefix. It is scoped to exactly those two commands on
  # purpose: this phase's node runner shares the same `bash -c`, and a node tier must never inherit
  # an export-view base (the layout-literal export-view test exercises the ref SEARCH
  # and would otherwise read the gate's environment). G0 binds the same base per phase instead --
  # see EXPORT_VIEW_ENV and the G0 block.
  # tools/test-reach-lint.js closes the tail, so a
  # reach-ceiling breach (hub files over 25 %, db.js closure, largest cycle) fails this phase. It is
  # probed like the privacy lint: a copied gate fixture without the script or its baseline skips it.
  # The launcher integration coverage is the TEN test-process-launcher.NN.test.js fragments a
  # split produced. This list still named the pre-split single file,
  # which no longer exists -- and because node_invocation_args passes --gate-invocation,
  # tools/with-test-slots.js could not resolve the selection (explicitRootTestFiles realpath-throws
  # on the absent path and returns null) and refused the WHOLE phase with its admission code, so
  # every --full node tier was INCONCLUSIVE. Name files that exist here.
  # The tail's per-step runner. Each lint command in the tail runs through it,
  # so the FIRST failing step prints ONE machine-readable marker into this phase's log
  # (`[test-gate] phase-step-failed: test-substrate=<step>`) before the `&&` chain stops -- the only
  # identity its exit status cannot carry. The test tier above is deliberately NOT wrapped: a
  # test-tier red prints no marker, so the gate can never mistake it for a step.
  if prepare_node_phase test-substrate && build_node_phase_command test-substrate "run_step() { local step=\"\$1\"; shift; local rc=0; \"\$@\" || rc=\$?; [ \"\$rc\" -eq 0 ] || printf '%s\n' \"[test-gate] phase-step-failed: test-substrate=\$step\"; return \"\$rc\"; }; cd '$ROOT' && node '$SCRIPT_ROOT/tools/with-test-slots.js' --phase test-substrate$RUNNER_CACHE_SUFFIX$(node_invocation_args test-substrate) -- node --test $(run_first_order_files tests/task-verdict.test.js  tests/test-runner-adapter.test.js tests-integration/test-gate-red-attribution.test.js tests/classify-test-groups.test.js tests/check-isolated-commit.test.js tests-integration/test-impact-graph.test.js  tests/feature-drift-metric.test.js tests/lint-model-facts.test.js tests-integration/test-resource-scheduler.test.js tests-integration/test-process-launcher.01.test.js tests-integration/test-process-launcher.02.test.js tests-integration/test-process-launcher.03.test.js tests-integration/test-process-launcher.04.test.js tests-integration/test-process-launcher.05.test.js tests-integration/test-process-launcher.06.test.js tests-integration/test-process-launcher.07.test.js tests-integration/test-process-launcher.08.test.js tests-integration/test-process-launcher.09.test.js tests-integration/test-process-launcher.10.test.js tests-integration/dependency-lint-scanner.test.js tests/test-slot-broker.test.js tests-integration/test-slot-broker.test.js tests/layout-literal-lint.test.js) && run_step gate-width-lint node tools/gate-width-lint.js && run_step test-inputs-lint node tools/test-inputs-lint.js --root . && run_step fsevents-precondition-lint node tools/fsevents-precondition-lint.js && ${EXPORT_VIEW_ENV}run_step file-size-lint node tools/file-size-lint.js --config lint/file-size.config.json && ${EXPORT_VIEW_ENV}run_step layout-literal-lint node tools/layout-literal-lint.js && { [ ! -f tools/privacy-single-engine-lint.js ] || run_step privacy-single-engine-lint node tools/privacy-single-engine-lint.js; } && { [ ! -f tools/test-reach-lint.js ] || [ ! -f lint/test-reach-baseline.json ] || run_step test-reach-lint node tools/test-reach-lint.js --config lint/test-reach-baseline.json; }"; then
    G1_ARGS+=("test-substrate" "$NODE_PHASE_COMMAND")
  fi
fi
# The legacy phase also executes correctly-tiered integration contracts.
if phase_selected create-memda-unit; then
  if prepare_node_phase create-memda-unit && build_node_phase_command create-memda-unit "cd '$ROOT/packages/installer' && node '$SCRIPT_ROOT/tools/with-test-slots.js' --phase create-memda-unit$RUNNER_CACHE_SUFFIX$(node_invocation_args create-memda-unit) -- node --test tests/*.test.js tests-integration/*.test.js"; then
    G1_ARGS+=("create-memda-unit" "$NODE_PHASE_COMMAND")
  fi
fi
RUN_SHARED=0
if [ "$NODE_FULL" -eq 1 ]; then
  RUN_SHARED=1
elif phase_selected shared; then
  RUN_SHARED=1
fi
if [ "$RUN_SHARED" -eq 1 ]; then
  if prepare_node_phase shared && build_node_phase_command shared "cd '$ROOT/packages/shared' && node '$SCRIPT_ROOT/tools/with-test-slots.js' --phase shared$RUNNER_CACHE_SUFFIX$(node_invocation_args shared) -- node --test tests/*.test.js storage/tests/*.test.js"; then
    G1_ARGS+=("shared" "$NODE_PHASE_COMMAND")
  fi
fi
if [ ${#G1_ARGS[@]} -gt 0 ]; then
  G1_PHASE_START=${#PHASE_NAMES[@]}
  if [ "$FAIL_FAST_TRIPPED" -eq 1 ]; then
    fail_fast_skip_group "${G1_ARGS[@]-}"
  elif [ "$NODE_EVIDENCE_VALID" -eq 1 ]; then
    if [ "$GATE_OVERLAP" -eq 1 ] && [ "${#G1_ARGS[@]}" -gt 2 ]; then
      overlap_launch_group "G1" "${G1_ARGS[@]-}"
    else
      run_phase_group "G1" "${G1_ARGS[@]-}"
    fi
  else
    for phase in "${NODE_INVOCATION_PHASES[@]:$G1_INVOCATION_START}"; do report_phase_not_run "$phase" "G1 preparation was blocked by unknown Node evidence"; done
  fi
else
  G1_PHASE_START=${#PHASE_NAMES[@]}
fi
# A group the cut skipped is never validated -- the run is already
# FAIL and the UNKNOWN Node evidence validate_node_group would read is never
# consulted.
if [ "$FAIL_FAST_TRIPPED" -eq 0 ]; then
  if overlap_group_launched "G1"; then
    if [ "$GATE_DEFER_JOINS" -eq 1 ] && [ "$NODE_FULL" -ne 1 ]; then
      # Defer. G2 and G3 build nothing from G1's result (the one exception, --full's
      # root-full inventory, is why this arm keeps the join), so G1 keeps running while they start
      # and is joined -- with the same validation, in the same canonical order -- at the flush.
      overlap_defer_join "G1" "$G1_INVOCATION_START"
    else
      # Join G1 here (not at its replay) so its producers are proven -- and its Node evidence
      # collected -- exactly where a sequential run proves them: before G2 is prepared.
      overlap_join_group "G1"
      overlap_validate_group "G1" "$G1_INVOCATION_START"
    fi
  else
    validate_node_group "G1" "$G1_INVOCATION_START" "$G1_PHASE_START"
  fi
fi

# The whole-project browser
# selection runs on --fast/changed only. --commit does NOT run it -- a
# `public/` change maps to ~250 specs (test-contracts.json), which is the nightly
# owner's job, not a commit-lane one. The one render obligation a commit does own
# is the edited-spec set, run by the ctm-render-edited phase (below).
# Curated smoke names are removed here so a selected spec executes once.
planned_browser_command() {
  local list="$GATE_TMP/planned-browser.nul" file rel q out=""; : > "$list"
  if ! node -e 'const p=require(process.argv[1]), {selectUncuratedBrowserFiles}=require(process.argv[2]), component=p.uncertainty.some(u => u.fallback==="component" && u.component==="browser"), broad=p.uncertainty.some(u=>u.fallback==="broad"); for(const file of selectUncuratedBrowserFiles(p.dispositions, {component,broad})) process.stdout.write(file+"\0")' "$PLAN_FILE" "$SCRIPT_ROOT/tools/curated-browser-membership.js" > "$list"; then return 2; fi
  while IFS= read -r -d '' file; do rel="${file#"$GATE_CTM_DIR"}"; printf -v q '%q' "$rel"; out="$out $q"; done < "$list"
  [ -n "$out" ] || return 3
  printf "cd %q && node %q --phase ctm-render-selected --exclusive browser -- node %q --plan %q%s" "$ROOT/packages/ctm" "$SCRIPT_ROOT/tools/with-test-slots.js" "$SCRIPT_ROOT/tools/test-browser-selection.js" "$PLAN_PERSISTED_FILE" "$out"
}

# G2 starts only after the joined G1 snapshot is validated. In --full, root-full
# inventory is discovered from that snapshot before any G2 member is prepared.
G2_ARGS=()
G2_INVOCATION_START=${#NODE_INVOCATION_PHASES[@]}
ROOT_FULL_FILES=()
ROOT_FULL_EXPECTED=0
if [ "$NODE_FULL" -eq 1 ]; then
  if [ "$NODE_EVIDENCE_VALID" -eq 1 ]; then
    if collect_node_coverage "$GATE_TMP/node-coverage-before-root-full.json" "$GATE_TMP/node-coverage-before-root-full.stderr"; then
      ROOT_FULL_LIST="$GATE_TMP/root-full.nul"
      if root_full_inventory "$ROOT_FULL_LIST" "$GATE_TMP/node-coverage-before-root-full.json" 2>"$GATE_TMP/root-full-discovery.stderr"; then
        while IFS= read -r -d '' file; do ROOT_FULL_FILES+=("$file"); done < "$ROOT_FULL_LIST"
        [ ${#ROOT_FULL_FILES[@]} -eq 0 ] || ROOT_FULL_EXPECTED=1
      else
        node_evidence_unknown "root-full-discovery" "root inventory discovery failed after G1"
      fi
    else
      node_evidence_unknown "root-full-discovery" "G1 records could not be collected before root inventory"
    fi
  else
    report_phase_not_run "root-full" "G1 Node evidence is unknown"
  fi
fi

if [ "$NODE_EVIDENCE_VALID" -eq 1 ]; then
  if [ "$NODE_FULL" -eq 1 ]; then
    FULL_TIER_ARGS="--tier all"
    if [ "$MODE_SLOW" -eq 1 ]; then FULL_TIER_ARGS="--tier all --slow"; fi
    if [ "$ROOT_FULL_EXPECTED" -eq 1 ]; then
      if prepare_node_phase root-full; then
        ROOT_FULL_COMMAND="$(printf 'cd %q && node %q --phase root-full%s%s -- node --test%s' "$ROOT" "$SCRIPT_ROOT/tools/with-test-slots.js" "$RUNNER_CACHE_SUFFIX" "$(node_invocation_args root-full)" "$(run_first_order_files "${ROOT_FULL_FILES[@]}")")"
        if build_node_phase_command root-full "$ROOT_FULL_COMMAND"; then
          G2_ARGS+=("root-full" "$NODE_PHASE_COMMAND")
        fi
      fi
    fi
    if prepare_node_phase ctm-full; then
      if build_node_phase_command ctm-full "cd '$ROOT/packages/ctm' && node bin/run-test-suite.js $FULL_TIER_ARGS$(node_invocation_args ctm-full)$RUNNER_CACHE_SUFFIX$(run_first_runner_arg)"; then
        G2_ARGS+=("ctm-full" "$NODE_PHASE_COMMAND")
      fi
    fi
    if prepare_node_phase memda-full; then
      if build_node_phase_command memda-full "cd '$ROOT/packages/agent' && node tests/run-hermetic.js $FULL_TIER_ARGS$(node_invocation_args memda-full)$RUNNER_CACHE_SUFFIX$(run_first_runner_arg)"; then
        G2_ARGS+=("memda-full" "$NODE_PHASE_COMMAND")
      fi
    fi
    # Each extra full-tier phase (extra_full_phases above -- the same predicate
    # full_mode_phase_names reports through --print-phases) joins the nightly's full gate, but only
    # where this tree's layout declares the project. Its command comes from the shared per-project
    # arm (project_phase_command), so the project's DIRECTORY is spelled once, in the one place the
    # export prunes for a project it does not carry; nothing private is named here. A declared
    # project whose suite discovers no file is a FAIL, never an omission: the phase still runs and
    # exits non-zero, so a missing or empty suite can never read as a green result.
    for EXTRA_FULL_PHASE in $(extra_full_phases); do
      EXTRA_FULL_PROJECT="${EXTRA_FULL_PHASE%-full}"
      EXTRA_FULL_LIST="$GATE_TMP/${EXTRA_FULL_PHASE}.nul"
      EXTRA_FULL_FILES=()
      EXTRA_FULL_FAIL=""
      if project_full_inventory "$EXTRA_FULL_LIST" "$EXTRA_FULL_PROJECT" 2>"$GATE_TMP/${EXTRA_FULL_PHASE}-discovery.stderr"; then
        while IFS= read -r -d '' file; do EXTRA_FULL_FILES+=("$file"); done < "$EXTRA_FULL_LIST"
        [ ${#EXTRA_FULL_FILES[@]} -gt 0 ] || EXTRA_FULL_FAIL="the declared ${EXTRA_FULL_PROJECT} suite discovers no test file"
      else
        EXTRA_FULL_FAIL="the ${EXTRA_FULL_PROJECT} inventory could not be read"
      fi
      if prepare_node_phase "$EXTRA_FULL_PHASE"; then
        EXTRA_FULL_COMMAND=""
        if [ -n "$EXTRA_FULL_FAIL" ]; then
          EXTRA_FULL_COMMAND="cd '$ROOT' && printf '%s\n' '[test-gate] ${EXTRA_FULL_PHASE}: $EXTRA_FULL_FAIL' >&2 && false"
        else
          EXTRA_FULL_COMMAND="$(project_phase_command "$EXTRA_FULL_PROJECT" "$EXTRA_FULL_PHASE" "${EXTRA_FULL_FILES[@]}")" || EXTRA_FULL_COMMAND=""
          # A declared project with no runner arm is a FAIL too, never a silent omission.
          [ -n "$EXTRA_FULL_COMMAND" ] || EXTRA_FULL_COMMAND="cd '$ROOT' && printf '%s\n' '[test-gate] ${EXTRA_FULL_PHASE}: no runner for the declared ${EXTRA_FULL_PROJECT} suite' >&2 && false"
        fi
        if [ -n "$EXTRA_FULL_COMMAND" ] && build_node_phase_command "$EXTRA_FULL_PHASE" "$EXTRA_FULL_COMMAND"; then
          G2_ARGS+=("$EXTRA_FULL_PHASE" "$NODE_PHASE_COMMAND")
        fi
      fi
    done
  else
    if phase_selected ctm-unit; then
      if prepare_node_phase ctm-unit && build_node_phase_command ctm-unit "cd '$ROOT/packages/ctm' && node bin/run-test-suite.js --tier unit$(node_invocation_args ctm-unit)$RUNNER_CACHE_SUFFIX$(run_first_runner_arg)"; then G2_ARGS+=("ctm-unit" "$NODE_PHASE_COMMAND"); fi
    fi
    if phase_selected memda-unit; then
      if prepare_node_phase memda-unit && build_node_phase_command memda-unit "cd '$ROOT/packages/agent' && node tests/run-hermetic.js --tier unit$(node_invocation_args memda-unit)$RUNNER_CACHE_SUFFIX$(run_first_runner_arg)"; then G2_ARGS+=("memda-unit" "$NODE_PHASE_COMMAND"); fi
    fi
  fi
else
  if [ "$NODE_FULL" -eq 1 ]; then
    report_phase_not_run "ctm-full" "prior Node evidence is unknown"
    report_phase_not_run "memda-full" "prior Node evidence is unknown"
    # The same declared-edition predicate the build block reads, so a tree that does not
    # carry an extra-full project never reports a phase it would not have scheduled.
    for EXTRA_FULL_PHASE in $(extra_full_phases); do report_phase_not_run "$EXTRA_FULL_PHASE" "prior Node evidence is unknown"; done
  else
    if phase_selected ctm-unit; then report_phase_not_run "ctm-unit" "prior Node evidence is unknown"; fi
    if phase_selected memda-unit; then report_phase_not_run "memda-unit" "prior Node evidence is unknown"; fi
  fi
fi
G2_PHASE_START=${#PHASE_NAMES[@]}
if [ "$FAIL_FAST_TRIPPED" -eq 1 ] && [ ${#G2_ARGS[@]} -gt 0 ]; then
  fail_fast_skip_group "${G2_ARGS[@]}"
elif [ ${#G2_ARGS[@]} -gt 0 ] && [ "$NODE_EVIDENCE_VALID" -eq 1 ]; then
  if [ "$GATE_OVERLAP" -eq 1 ] && [ "${#G2_ARGS[@]}" -gt 2 ]; then
    overlap_launch_group "G2" "${G2_ARGS[@]}"
  else
    run_phase_group "G2" "${G2_ARGS[@]}"
  fi
elif [ ${#G2_ARGS[@]} -gt 0 ]; then
  for phase in "${NODE_INVOCATION_PHASES[@]:$G2_INVOCATION_START}"; do report_phase_not_run "$phase" "G2 preparation was blocked by unknown Node evidence"; done
fi
if [ "$FAIL_FAST_TRIPPED" -eq 0 ]; then
  if overlap_group_launched "G2"; then
    if [ "$GATE_DEFER_JOINS" -eq 1 ]; then
      # Deferred -- nothing between here and the flush builds from G2's result.
      overlap_defer_join "G2" "$G2_INVOCATION_START"
    else
      overlap_join_group "G2"
      overlap_validate_group "G2" "$G2_INVOCATION_START"
    fi
  else
    validate_node_group "G2" "$G2_INVOCATION_START" "$G2_PHASE_START"
  fi
fi

CTM_UNIT_VALID=0
MEMDA_UNIT_VALID=0
if [ "$NODE_FULL" -eq 0 ]; then
  if overlap_group_launched "G2"; then
    if [ "$GATE_DEFER_JOINS" -eq 1 ]; then
      # G2 is still running, so its unit producers cannot be read from their receipts
      # yet. The changed lanes are built on the launch-time state -- which is what they read
      # anyway, since neither reads the unit lane's coverage -- and the real gate is the flush's
      # overlap_validate_group "G2", which settles NODE_EVIDENCE_VALID (and so the verdict) for
      # both of them. Nothing is dropped: an unproven unit lane still makes the run non-PASS.
      CTM_UNIT_VALID=1
      MEMDA_UNIT_VALID=1
    else
      # G2's rows only exist once it is replayed, so its own producer gate is read from the
      # members' receipts (overlap_phase_was_joined_valid).
      overlap_phase_was_joined_valid ctm-unit && CTM_UNIT_VALID=1
      overlap_phase_was_joined_valid memda-unit && MEMDA_UNIT_VALID=1
    fi
  else
    phase_was_joined_valid ctm-unit "$G2_PHASE_START" && CTM_UNIT_VALID=1
    phase_was_joined_valid memda-unit "$G2_PHASE_START" && MEMDA_UNIT_VALID=1
  fi
fi

# G3 (after G2; ctm-changed/memda-changed are safe to overlap their OWN
# project's unit lane, but they still run after G2 so a unit-lane FAIL is
# reported before its changed lane runs -- a wall-time trade for transcript
# clarity, not a correctness requirement): each project's changed-file lane.
# --full has no changed lane of its own (it already ran everything in G2).
G3_ARGS=()
G3_INVOCATION_START=${#NODE_INVOCATION_PHASES[@]}
if [ "$NODE_FULL" -eq 0 ] && [ "$MODE_CHANGED" -eq 1 ] && [ "$FAIL_FAST_TRIPPED" -eq 1 ]; then
  # The cut already happened, so G3's lanes are never prepared or
  # launched. The phases this group WOULD have run are named here with the
  # fail-fast reason (phase_selected is the same predicate its build block uses);
  # the pass-through reasons its own block would have given are not re-derived.
  if phase_selected ctm-changed; then report_phase_not_run "ctm-changed" "$(fail_fast_reason)"; fi
  if phase_selected memda-changed; then report_phase_not_run "memda-changed" "$(fail_fast_reason)"; fi
elif [ "$NODE_FULL" -eq 0 ] && [ "$MODE_CHANGED" -eq 1 ]; then
  # --commit selects against HEAD~1, not main: the pre-commit hook runs this gate in a
  # detached snapshot whose HEAD is a throwaway commit of the staged index on top of
  # the real HEAD (tools/pre-commit-hook.sh), so HEAD~1...HEAD is exactly the staged
  # delta. Against main, every commit on a long branch re-ran all 200+ tests the
  # branch had ever touched.
  # --fast (pre-push) keeps main as the base so the whole branch is covered once.
  # The --changed lanes carry the same base as the plan, so a
  # merge-of-main snapshot selects the branch's changed tests, not main's.
  # CHANGED_BASE is computed ABOVE (before the first test phase), so the run-first
  # list and these lanes judge one and the same base -- do not re-derive it here.
  if [ "$NODE_EVIDENCE_VALID" -eq 1 ]; then
    if phase_selected ctm-changed; then
      if [ "$CTM_UNIT_VALID" -eq 1 ]; then
        if prepare_node_phase ctm-changed; then
          if build_node_phase_command ctm-changed "cd '$ROOT/packages/ctm' && node bin/run-test-suite.js --changed --base $CHANGED_BASE --commit-mode$(node_invocation_args ctm-changed)$RUNNER_CACHE_SUFFIX$(run_first_runner_arg)"; then
            G3_ARGS+=("ctm-changed" "$NODE_PHASE_COMMAND")
          fi
        fi
      else
        node_evidence_unknown "G3-prerequisite" "CTM changed tests require joined CTM unit coverage"
        report_phase_not_run "ctm-changed" "own CTM unit producer is not validated"
      fi
    fi
    if [ "$NODE_EVIDENCE_VALID" -eq 1 ] && phase_selected memda-changed; then
      if [ "$MEMDA_UNIT_VALID" -eq 1 ]; then
        if prepare_node_phase memda-changed; then
          if build_node_phase_command memda-changed "cd '$ROOT/packages/agent' && node tests/run-changed.js $CHANGED_BASE --commit-mode$(node_invocation_args memda-changed)$RUNNER_CACHE_SUFFIX"; then
            G3_ARGS+=("memda-changed" "$NODE_PHASE_COMMAND")
          fi
        fi
      else
        node_evidence_unknown "G3-prerequisite" "Memda changed tests require joined Memda unit coverage"
        report_phase_not_run "memda-changed" "own Memda unit producer is not validated"
      fi
    elif [ "$NODE_EVIDENCE_VALID" -ne 1 ] && phase_selected memda-changed; then
      report_phase_not_run "memda-changed" "prior Node evidence is unknown"
    fi
  else
    if phase_selected ctm-changed; then report_phase_not_run "ctm-changed" "prior Node evidence is unknown"; fi
    if phase_selected memda-changed; then report_phase_not_run "memda-changed" "prior Node evidence is unknown"; fi
  fi
fi
G3_PHASE_START=${#PHASE_NAMES[@]}
if [ "$FAIL_FAST_TRIPPED" -eq 1 ] && [ ${#G3_ARGS[@]} -gt 0 ]; then
  fail_fast_skip_group "${G3_ARGS[@]}"
elif [ ${#G3_ARGS[@]} -gt 0 ] && [ "$NODE_EVIDENCE_VALID" -eq 1 ]; then
  if [ "$GATE_OVERLAP" -eq 1 ] && [ "${#G3_ARGS[@]}" -gt 2 ]; then
    overlap_launch_group "G3" "${G3_ARGS[@]}"
  else
    run_phase_group "G3" "${G3_ARGS[@]}"
  fi
elif [ ${#G3_ARGS[@]} -gt 0 ]; then
  for phase in "${NODE_INVOCATION_PHASES[@]:$G3_INVOCATION_START}"; do report_phase_not_run "$phase" "G3 preparation was blocked by unknown Node evidence"; done
fi
if [ "$FAIL_FAST_TRIPPED" -eq 0 ]; then
  if overlap_group_launched "G3"; then
    if [ "$GATE_DEFER_JOINS" -eq 1 ]; then
      # Deferred. The planned group is the only reader of G3's coverage, and it now
      # reads it from the prediction (plus the reconcile tail) instead of waiting for this join.
      overlap_defer_join "G3" "$G3_INVOCATION_START"
    else
      overlap_join_group "G3"
      overlap_validate_group "G3" "$G3_INVOCATION_START"
    fi
  else
    validate_node_group "G3" "$G3_INVOCATION_START" "$G3_PHASE_START"
  fi
fi

run_remaining_node_owners() {
  [ "$PLAN_BUILT" -eq 1 ] || return 0
  if [ "$PLAN_HAS_NODE_OBLIGATIONS" -eq 0 ] && [ "$NODE_EVIDENCE_NEEDED" -eq 0 ]; then return 0; fi
  if [ "$FAIL_FAST_TRIPPED" -eq 1 ]; then
    # The cut already happened, so nothing is projected or launched
    # here; the group's phase is recorded not-run instead.
    if [ "$PLAN_HAS_NODE_OBLIGATIONS" -eq 1 ]; then report_phase_not_run "planned" "$(fail_fast_reason)"; fi
    return 1
  fi
  if [ "$NODE_EVIDENCE_VALID" -ne 1 ]; then
    if [ "$PLAN_HAS_NODE_OBLIGATIONS" -eq 1 ]; then report_phase_not_run "planned" "prior Node evidence is unknown"; fi
    return 1
  fi

  # The planned group is the only reader of an earlier group's coverage, so it is the
  # one group whose build had a real data dependency on the joins deferral removed. Establish predicted
  # coverage here, from the DECLARED file list of every launched G1-G3 lane, and project from it.
  # A prediction that cannot be established for every launched lane is not used at all: the joined
  # receipts are then read exactly as they were before (never a smaller run).
  if [ "$GATE_DEFER_JOINS" -eq 1 ] && [ -n "$(overlap_launched_node_groups)" ]; then
    if overlap_predicted_coverage "$GATE_TMP/predicted-coverage.txt"; then
      OVERLAP_PREDICTED_USED=1
      echo "[test-gate] predicted coverage: $(wc -l < "$GATE_TMP/predicted-coverage.txt" | tr -d ' ') declared file(s) from the launched G1-G3 lanes"
    else
      echo "[test-gate] predicted coverage unavailable; joining the launched groups before projection"
      overlap_join_deferred_groups
    fi
  fi

  local project list_file err_file projection_failed=0
  for project in root shared-storage create-memda installer ctm memda; do
    list_file="$GATE_TMP/remaining-${project}.nul"
    err_file="$GATE_TMP/remaining-${project}.stderr"
    if [ "$OVERLAP_PREDICTED_USED" -eq 1 ]; then
      if ! remaining_from_prediction "$project" "$GATE_TMP/predicted-coverage.txt" "$list_file"; then
        projection_failed=1
      fi
    elif ! project_node_files "$project" "$list_file" "$err_file"; then
      projection_failed=1
    fi
  done
  if [ "$projection_failed" -ne 0 ]; then
    node_evidence_unknown "planned-projection" "all-project coverage projection failed"
    report_phase_not_run "planned" "required project projection was not established"
    return 1
  fi

  local invocation_start=${#NODE_INVOCATION_PHASES[@]} phase_start=${#PHASE_NAMES[@]}
  local phase command wrapped file prepare_failed=0
  local PLAN_ARGS=() PROJECT_FILES=()
  for project in root shared-storage create-memda installer ctm memda; do
    list_file="$GATE_TMP/remaining-${project}.nul"
    PROJECT_FILES=()
    while IFS= read -r -d '' file; do PROJECT_FILES+=("$file"); done < "$list_file"
    [ ${#PROJECT_FILES[@]} -gt 0 ] || continue
    phase="${project}-selected"
    if ! prepare_node_phase "$phase"; then
      prepare_failed=1
      break
    fi
    if ! command="$(project_phase_command "$project" "$phase" "${PROJECT_FILES[@]}")"; then
      node_evidence_unknown "planned-command" "selected owner command could not be built"
      prepare_failed=1
      break
    fi
    if ! wrapped="$(phase_cmd "$phase" "$command")"; then
      node_evidence_unknown "planned-command" "selected owner phase transport could not be built"
      prepare_failed=1
      break
    fi
    PLAN_ARGS+=("$phase" "$wrapped")
  done

  if [ "$prepare_failed" -ne 0 ] || [ "$NODE_EVIDENCE_VALID" -ne 1 ]; then
    # Replay anything the overlap scheduler launched BEFORE this group's not-run row, so the
    # summary keeps the canonical group order even on the failure path.
    if [ -n "$OVERLAP_LAUNCHED_GROUPS" ]; then
      # shellcheck disable=SC2086
      overlap_flush_groups $OVERLAP_LAUNCHED_GROUPS
    fi
    # The phases prepared just above were never launched (the launch is below this
    # check), so each one is reported not-run and dropped from the invocation arrays. Without this,
    # their start-record-less directories reach the coverage walk and make every collector report
    # "Node producer records are incomplete or invalid", and their absent `.rc` receipts make
    # validate_node_group below add an "expected Node phase did not join" row for phases that simply
    # never ran. Their files stay MISSING coverage, so the verdict stays INCONCLUSIVE.
    node_abandon_unstarted_phases "$invocation_start"
    report_phase_not_run "planned" "remaining owner group was not fully prepared"
    validate_node_group "planned" "$invocation_start" "$phase_start"
    return 1
  fi
  if [ ${#PLAN_ARGS[@]} -gt 0 ]; then
    # The scheduler whenever it is on AND either this group is worth scheduling on its own or an
    # earlier group is still pending: a sequential `run_phase_group` here would print the planned
    # section (and append its rows) before G0..G3 are replayed.
    if [ "$GATE_OVERLAP" -eq 1 ] && { [ "${#PLAN_ARGS[@]}" -gt 2 ] || [ -n "$OVERLAP_LAUNCHED_GROUPS" ]; }; then
      # Launch the planned group FIRST, then replay every launched group in canonical order:
      # the earlier groups are already joined, so their transcripts land at G0's natural end
      # while the planned group is still running, and the planned group's own replay awaits it.
      overlap_launch_group "planned" "${PLAN_ARGS[@]}"
      # shellcheck disable=SC2086
      overlap_flush_groups $OVERLAP_LAUNCHED_GROUPS
      overlap_validate_group "planned" "$invocation_start"
    else
      run_phase_group "planned" "${PLAN_ARGS[@]}"
      validate_node_group "planned" "$invocation_start" "$phase_start"
    fi
  else
    # Nothing left to run: no planned phase is launched, so the deferred groups can be joined
    # here -- their receipts have to exist before the coverage this validation collects.
    overlap_join_deferred_groups
    validate_node_group "planned" "$invocation_start" "$phase_start"
  fi
  return 0
}

run_remaining_node_owners

# Overlap safety net for the paths above that return before the planned group is
# built (a projection failure, or no remaining owners at all) -- an idempotent replay of
# whatever the scheduler launched, in canonical order. A sequential run never launches a group
# through the scheduler, so this is a no-op for it.
if [ -n "$OVERLAP_LAUNCHED_GROUPS" ]; then
  # shellcheck disable=SC2086
  overlap_flush_groups $OVERLAP_LAUNCHED_GROUPS
fi
# The deferred joins happen here, at the canonical flush, and the reconcile tail then
# closes the difference between PREDICTED coverage and what the receipts proved. Both are
# idempotent no-ops for a run that never deferred a join (the flag at 0, --fail-fast, --full's G1,
# or a prediction that had to fall back to the receipts).
overlap_join_deferred_groups
run_reconcile_tail

# Browser selection is downstream of every Node owner. The projection is not
# evaluated when upstream evidence is unknown.
BROWSER_CMD=""
BROWSER_SCHEDULED=0
BROWSER_PROJECTION_FAILED=0
PLAN_BROWSER_COUNT=0
if [ "$PLAN_BUILT" -eq 1 ]; then
  PLAN_BROWSER_COUNT_OUTPUT="$(node -e 'const p=require(process.argv[1]); const component=p.uncertainty.some((u) => u.fallback === "component" && u.component === "browser"); const count=p.dispositions.filter((d) => d.project === "browser" && (component || d.disposition === "run")).length; process.stdout.write(String(count));' "$PLAN_FILE" 2>"$GATE_TMP/plan-browser-count.stderr")"
  PLAN_BROWSER_COUNT_STATUS=$?
  case "$PLAN_BROWSER_COUNT_OUTPUT" in
    ''|*[!0-9]*) BROWSER_PROJECTION_FAILED=1; PLAN_BROWSER_COUNT=0 ;;
    *)
      if [ "$PLAN_BROWSER_COUNT_STATUS" -ne 0 ]; then
        BROWSER_PROJECTION_FAILED=1
        PLAN_BROWSER_COUNT=0
      else
        PLAN_BROWSER_COUNT="$PLAN_BROWSER_COUNT_OUTPUT"
      fi
      ;;
  esac
fi
if [ "$MODE_COMMIT" -eq 1 ] && [ "$PLAN_BROWSER_COUNT" != "0" ]; then
  echo "[test-gate] browser contracts deferred to the nightly owner: $PLAN_BROWSER_COUNT selected; the commit lane runs only its edited render specs (ctm-render-edited)"
elif phase_enabled ctm-render-selected && [ "$MODE_FULL" -eq 0 ] && [ "$MODE_COMMIT" -eq 0 ] && [ "$MODE_FAST" -eq 1 ] && [ "$MODE_CHANGED" -eq 1 ] && [ "$PLAN_BROWSER_COUNT" != "0" ]; then
  if [ "$NODE_EVIDENCE_VALID" -eq 1 ]; then
    if BROWSER_CMD="$(planned_browser_command)"; then
      [ -z "$BROWSER_CMD" ] || BROWSER_SCHEDULED=1
    else
      BROWSER_COMMAND_STATUS=$?
      if [ "$BROWSER_COMMAND_STATUS" -ne 3 ]; then BROWSER_PROJECTION_FAILED=1; fi
    fi
  else
    report_phase_not_run "ctm-render-selected" "dependent Node evidence is unknown"
  fi
fi

finalize_node_coverage
if [ "$BROWSER_PROJECTION_FAILED" -eq 1 ]; then
  emit_fatal_verdict "browser planner projection failed"
  exit 1
fi
if [ "$BROWSER_SCHEDULED" -eq 1 ]; then
  if [ "$FAIL_FAST_TRIPPED" -eq 1 ]; then
    # The selected render lane is downstream of every Node owner, so
    # after a cut it is recorded not-run rather than launched.
    report_phase_not_run "ctm-render-selected" "$(fail_fast_reason)"
  elif [ "$NODE_EVIDENCE_VALID" -eq 1 ]; then
    run_phase "ctm-render-selected" "$(phase_cmd ctm-render-selected "$BROWSER_CMD")"
  else
    report_phase_not_run "ctm-render-selected" "dependent Node evidence is unknown"
  fi
fi

# Playwright's default outputDir lives inside the tested worktree. A failed
# --merged-tree run deletes that worktree on exit, taking its screenshots,
# traces and reporter summary with it. Keep each render phase's output in a
# private external directory and print the path before the phase starts.
# Caller-supplied CTM_RENDER_OUTPUT_DIR remains an exact destination.
# The default directory is removed after a PASSING phase
# (run_render_phase) -- ctm-render-* entries accumulate on $TMPDIR, one
# per render phase per gate run. A failed phase keeps it: that is the evidence.
render_artifact_dir() {
  local phase="$1"
  if [ -n "${CTM_RENDER_OUTPUT_DIR:-}" ]; then
    case "$CTM_RENDER_OUTPUT_DIR" in
      /*) printf '%s\n' "$CTM_RENDER_OUTPUT_DIR" ;;
      *) printf '%s/%s\n' "$ROOT/packages/ctm" "$CTM_RENDER_OUTPUT_DIR" ;;
    esac
  else
    mktemp -d "${TMPDIR:-/tmp}/ctm-render-${phase}.XXXXXX"
  fi
}

run_render_phase() {
  local phase="$1" default_cmd="$2" output_dir quoted_dir
  if ! output_dir="$(render_artifact_dir "$phase")"; then
    emit_fatal_verdict "could not allocate $phase artifacts outside the worktree"
    exit 1
  fi
  printf -v quoted_dir '%q' "$output_dir"
  echo "[test-gate] render artifacts ($phase): $output_dir"
  # Certification prerequisite: the wrapper is phase_cmd's optional OUTER prefix, so the
  # default/resolved construction digests and the bytes run_phase_member hashes all include it.
  # Passing it as an argument (never interpolated into JS or config) keeps the effective command
  # byte-identical to the concatenation that used to be spelled at this call site.
  run_phase "$phase" "$(phase_cmd "$phase" "$default_cmd" "export CTM_RENDER_RUN_ID=\"gate-$$-$phase\" CTM_RENDER_OUTPUT_DIR=$quoted_dir; ")"
  if [ -z "${CTM_RENDER_OUTPUT_DIR:-}" ] && [ "${PHASE_STATUSES[${#PHASE_STATUSES[@]}-1]:-1}" = "0" ]; then
    rm -rf "$output_dir"
  fi
}

# G4 (after G3; render phases hold the `browser` exclusive broker token for
# their whole child lifetime -- no whole-gate mutex, one named resource):
# --full runs the whole Playwright `smoke` project; --fast (never --commit:
# a single load-induced 60s spec timeout would block a commit) runs
# the cheap one-paste image
# invariant, THEN (arrow, not ∥ -- both hold the same `browser` token, so
# they'd only serialize anyway; two SEQUENTIAL run_phase calls keep that
# visible in the transcript instead of hiding it behind a same-group header)
# the curated rendering subset. Playwright has a config-level quarantine reporter
# (tests/rendering/playwright.config.js -> helpers/quarantine-reporter.js), and the
# image and curated lanes run through tools/test-render-lane.js, which reruns the failed
# cases once (--last-failed): pass = FLAKY evidence in the machine flake store, fail = FAIL.
if phase_enabled ctm-render-smoke && [ "$MODE_FULL" -eq 1 ] && [ "${CTM_NIGHTLY_RENDER_OWNED:-0}" != "1" ]; then
  # Both Playwright smoke projects (the curated rendering subset plus the one-paste
  # attachment-shelf invariant) — --fast only runs the image-only slice below, since the
  # whole `smoke` project measured 3.6min wall, too heavy per commit.
  # `export CTM_RENDER_RUN_ID="gate-$$-<phase>"` is
  # wrapped AROUND phase_cmd's result (default OR a test's PHASE_CMD_* override), not
  # baked only into the default string -- so a stubbed render phase in
  # tests-integration/test-gate-summary.test.js also observes it. `$$` here is THIS gate script's
  # own pid, expanded once at gate build time (not the eventual npm/playwright child's).
  if [ "$FAIL_FAST_TRIPPED" -eq 1 ]; then
    report_phase_not_run "ctm-render-smoke" "$(fail_fast_reason)"
  elif [ "$NODE_EVIDENCE_VALID" -eq 1 ]; then
    run_render_phase "ctm-render-smoke" "cd '$ROOT/packages/ctm' && node '$SCRIPT_ROOT/tools/with-test-slots.js' --phase ctm-render-smoke --exclusive browser -- $GATE_NPM run test:render:smoke"
  else
    report_phase_not_run "ctm-render-smoke" "dependent Node evidence is unknown"
  fi
elif [ "$MODE_FULL" -eq 0 ] && [ "$MODE_COMMIT" -eq 0 ]; then
  # One-paste attachment-shelf invariant only (Playwright `smoke-image` project) — cheap
  # enough for every push; the full `smoke` rendering project is reserved for --full.
  if phase_enabled ctm-render-smoke-image; then
    if [ "$FAIL_FAST_TRIPPED" -eq 1 ]; then
      report_phase_not_run "ctm-render-smoke-image" "$(fail_fast_reason)"
    elif [ "$NODE_EVIDENCE_VALID" -eq 1 ]; then
      run_render_phase "ctm-render-smoke-image" "cd '$ROOT/packages/ctm' && node '$SCRIPT_ROOT/tools/with-test-slots.js' --phase ctm-render-smoke-image --exclusive browser -- node '$SCRIPT_ROOT/tools/test-render-lane.js' --project smoke-image --budget-ms 240000"
    else
      report_phase_not_run "ctm-render-smoke-image" "dependent Node evidence is unknown"
    fi
  fi
  # Curated render-lane subset: cell-validation, column-reflow, and
  # scroll-sanctity from the `smoke` project, plus resume-narration.spec.js — which is
  # NOT in `smoke`'s testMatch (tests/rendering/playwright.config.js), so it only runs
  # under the `full` project. Two `playwright test` invocations, not one `--project
  # smoke --project full` call: passing both projects the same file list makes `full`
  # (whose testMatch is everything) re-run the three smoke-eligible specs a second
  # time, doubling their wall time for no benefit.
  # The curated script supplies each serial command's declared watchdog budget.
  if phase_enabled ctm-render-smoke-curated; then
    if [ "$FAIL_FAST_TRIPPED" -eq 1 ]; then
      report_phase_not_run "ctm-render-smoke-curated" "$(fail_fast_reason)"
    elif [ "$NODE_EVIDENCE_VALID" -eq 1 ]; then
      run_render_phase "ctm-render-smoke-curated" "cd '$ROOT/packages/ctm' && CTM_RENDER_RUN_ID=\"\${CTM_RENDER_RUN_ID:-curated}-curated\" CTM_RENDER_TRACE=off node '$SCRIPT_ROOT/tools/with-test-slots.js' --phase ctm-render-smoke-curated --exclusive browser -- node '$SCRIPT_ROOT/tools/test-render-lane.js' --project curated --project curated-latency-cat --budget-ms 10890000"
    else
      report_phase_not_run "ctm-render-smoke-curated" "dependent Node evidence is unknown"
    fi
  fi
fi

# --commit runs the render specs THIS commit edits --
# the staged packages/ctm/tests/rendering/**/*.spec.js files, plus every spec
# whose relative-require closure reaches a staged tests/rendering/{helpers,fixtures}/**
# file -- capped at render-edited-select.js's maxSpecs (3), each proven once per
# STAGED TREE through a content-addressed receipt:
#   0 uncovered       -> PASS "(N covered by receipt)" (0 s Playwright)
#   1..maxSpecs       -> run through tools/test-render-lane.js --project full
#   > maxSpecs        -> FAIL, printing the list and the --run command that proves it
# It is never --fast/--full: the edited-spec set is a commit-lane obligation, and the whole-project
# browser selection above stays the nightly owner's job.
if [ "$MODE_COMMIT" -eq 1 ] && phase_selected ctm-render-edited && [ "$FAIL_FAST_TRIPPED" -eq 1 ]; then
  # The cut already happened; the commit lane's edited-spec phase is
  # recorded not-run without running the selection at all.
  report_phase_not_run "ctm-render-edited" "$(fail_fast_reason)"
elif [ "$MODE_COMMIT" -eq 1 ] && phase_selected ctm-render-edited; then
  RENDER_EDITED_SELECT="$SCRIPT_ROOT/tools/render-edited-select.js"
  # The pre-commit hook runs the gate INSIDE a staged-snapshot worktree whose index
  # is clean, so there the staged delta is HEAD~1..HEAD. Standalone
  # --commit diffs the real index against HEAD.
  RENDER_EDITED_BASE="HEAD"
  # Same base as the plan, so a merge-of-main snapshot proves THIS
  # commit's edited render specs rather than main's.
  if [ "$MODE_STAGED_SNAPSHOT" -eq 1 ]; then RENDER_EDITED_BASE="${PLAN_BASE_REV:-HEAD~1}"; fi
  RENDER_EDITED_JSON="$GATE_TMP/ctm-render-edited.json"
  RENDER_EDITED_LIST="$GATE_TMP/ctm-render-edited-uncovered.txt"
  # Run from $ROOT: the selector resolves the repo from its cwd, and the pre-commit hook
  # starts this gate with cwd in the REAL worktree, where HEAD~1 is the grandparent, so
  # the parent commit's own render edits leaked into the selection.
  # ONE node process reads the selector's JSON, prints the four values one per line
  # (treeKey first, written raw so an undefined key still throws exactly as before) and writes the
  # uncovered list (argv: json path, list path). Any failure makes the whole condition false, just
  # as the four separate readers did; $RENDER_EDITED_LIST is read only inside the true branch.
  if (cd "$ROOT" && node "$RENDER_EDITED_SELECT" --staged --base "$RENDER_EDITED_BASE" --json) > "$RENDER_EDITED_JSON" 2>"$GATE_TMP/ctm-render-edited.err" \
    && _render_edited_out="$(node -e '
      const fs = require("node:fs");
      const j = require(process.argv[1]);
      process.stdout.write(j.treeKey);
      process.stdout.write("\n" + String(j.covered.length) + "\n" + String(j.uncovered.length) + "\n" + String(j.maxSpecs));
      let list = "";
      for (const s of j.uncovered) list += s + "\n";
      fs.writeFileSync(process.argv[2], list);
    ' "$RENDER_EDITED_JSON" "$RENDER_EDITED_LIST")" \
    && { IFS= read -r RENDER_EDITED_TREE_KEY; IFS= read -r RENDER_EDITED_COVERED; IFS= read -r RENDER_EDITED_UNCOVERED; IFS= read -r RENDER_EDITED_MAX; } <<< "$_render_edited_out" \
    && case "$RENDER_EDITED_COVERED:$RENDER_EDITED_UNCOVERED:$RENDER_EDITED_MAX" in *[!0-9:]*) false ;; *) true ;; esac; then
    RENDER_EDITED_SPECS=""
    while IFS= read -r render_spec; do
      [ -n "$render_spec" ] || continue
      printf -v render_spec_quoted '%q' "$render_spec"
      RENDER_EDITED_SPECS="${RENDER_EDITED_SPECS:+$RENDER_EDITED_SPECS }$render_spec_quoted"
    done < "$RENDER_EDITED_LIST"
    if [ "$RENDER_EDITED_UNCOVERED" -eq 0 ]; then
      echo 0 > "$GATE_TMP/ctm-render-edited.rc"
      echo 0 > "$GATE_TMP/ctm-render-edited.sec"
      echo "$RENDER_EDITED_COVERED covered by receipt (treeKey $RENDER_EDITED_TREE_KEY)" > "$GATE_TMP/ctm-render-edited.detail"
      report_phase_result "ctm-render-edited" 0
    elif [ "$RENDER_EDITED_UNCOVERED" -le "$RENDER_EDITED_MAX" ]; then
      if [ "$NODE_EVIDENCE_VALID" -eq 1 ]; then
        run_render_phase "ctm-render-edited" "cd '$ROOT/packages/ctm' && node '$SCRIPT_ROOT/tools/with-test-slots.js' --phase ctm-render-edited --exclusive browser -- node '$SCRIPT_ROOT/tools/render-edited-select.js' --run $RENDER_EDITED_SPECS"
      else
        report_phase_not_run "ctm-render-edited" "dependent Node evidence is unknown"
      fi
    else
      # The over-budget decision itself -- the author FAIL, or the main
      # verifier's DEFERRAL to the nightly render owner (LAND_JOB_KIND=verifier).
      # Extracted into tools/lib-test-gate-summary.sh so the branch is testable by
      # `source` without driving the whole gate (tests/test-gate-render-edited.test.js).
      report_render_edited_over_budget "$RENDER_EDITED_JSON"
    fi
  else
    report_phase_not_run "ctm-render-edited" "render selection failed"
  fi
fi

# The launch-time context floor ratchet. Lives in the pre-push lane (never
# --commit) because it spawns a real `claude` process against a loopback sink (a few
# seconds); --commit stays fast. Guarded on the baseline file existing so the gate stays
# green until lint/context-budget-baseline.json lands in its own isolated commit,
# and on `claude` being on PATH so a host without the CLI (or one mid-auto-update)
# skips with a warning rather than failing the push.
if phase_enabled context-budget && [ "$MODE_COMMIT" -eq 0 ]; then
  CONTEXT_BUDGET_BASELINE="$ROOT/packages/ctm/lint/context-budget-baseline.json"
  if [ ! -f "$CONTEXT_BUDGET_BASELINE" ]; then
    echo "[test-gate] context-budget: skipped (no baseline yet at lint/context-budget-baseline.json)"
  elif ! command -v claude >/dev/null 2>&1; then
    echo "[test-gate] context-budget: skipped (claude not found on PATH)"
  elif [ "$FAIL_FAST_TRIPPED" -eq 1 ]; then
    # The last later-group call site; a cut phase is recorded not-run.
    report_phase_not_run "context-budget" "$(fail_fast_reason)"
  else
    run_phase "context-budget" "$(phase_cmd context-budget "node '$ROOT/packages/ctm/bin/context-budget.js' --cwd '$ROOT' --profile core --check")"
  fi
fi

# The final boundary, and the default mode's ONLY obligation check -- an obligation that was
# never proven (a run whose G0 never executed, say) must not reach PASS. In --fail-fast mode G0
# already exited on a nonzero status, so this runs only when G0 proved every required phase.
if [ "${PLAN_HAS_PHASE_OBLIGATIONS:-0}" -eq 1 ] && [ "${PHASE_OBLIGATIONS_VERIFIED:-0}" -ne 1 ]; then
  record_phase_obligation_result
fi

# Total wall seconds across all phases, printed before VERDICT (below).
TOTAL_SECONDS=$((SECONDS - GATE_START))
# Second host sample, right before the summary -- pairs with
# HOST_SAMPLE_START for the "idle@start -> idle@end" / "load1@start -> ...end" host line.
HOST_SAMPLE_END="$(node "$SCRIPT_ROOT/tools/test-host-sample.js" --sample-ms 200 --exclude "$$" 2>/dev/null || echo 'cores=? idle=? foreign=? load1=? pageouts=?')"
HOST_IDLE_END="$(host_sample_field "$HOST_SAMPLE_END" idle)"
HOST_LOAD_END="$(host_sample_field "$HOST_SAMPLE_END" load1)"
HOST_PAGEOUTS_END="$(host_sample_field "$HOST_SAMPLE_END" pageouts)"
# The 70% file-size advisory for the files this commit touches, immediately before the
# summary block so the author reads it with the run's other results. Report-only by construction
# (see report_file_size_warnings): it changes no exit status and prints nothing when nothing is
# close to its limit.
report_file_size_warnings
# shellcheck source=tools/lib-test-gate-summary.sh
source "$SCRIPT_ROOT/tools/lib-test-gate-summary.sh"
# Base-red TOLERANCE, COMMIT MODES ONLY. A failing identity the verifier already proved red at (or before) this
# commit's plan base is main's debt, not this change's, so the verdict becomes a difference rather
# than a sum (a lint-red main once failed every session's commit gate for findings its own
# change never touched). The call is a no-op for --merged-tree / --full / the nightly, for a green
# run, for CTM_GATE_BASE_RED_TOLERANCE=0, and for a checkout that predates tools/gate-base-red.js; on
# exit 0 it prints the tool's one `[test-gate] TOLERATED base-red ...` line per identity and flips
# OVERALL_STATUS to 0, so the terminal `[test-gate] VERDICT: PASS` line below is byte-identical to
# every other green run. The tool never sees privacy, secrets, gitleaks, the isolated-commit check or commit-msg output:
# those checks run before this gate (tools/pre-commit-hook.sh) or outside it and are never relaxed.
apply_base_red_tolerance
print_gate_summary

exit "$OVERALL_STATUS"
