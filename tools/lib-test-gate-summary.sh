#!/bin/bash
# Shared summary/total formatter,
# extracted out of tools/test-gate.sh so it's independently testable via
# `source` in a plain `bash -c` with fake PHASE_* arrays
# (tests-integration/test-gate-summary.test.js). Reads globals set by the caller:
# PHASE_NAMES, PHASE_STATUSES, PHASE_SECONDS, PHASE_DETAILS (parallel arrays;
# PHASE_DETAILS is the "cpu-s X cores, idle@start Y, foreign-test-procs Z"
# string -- optional, defaults to "?" fields when a caller doesn't set it),
# TOTAL_SECONDS, OVERALL_STATUS, and the host-sample globals HOST_CORES /
# HOST_IDLE_START / HOST_IDLE_END / HOST_FOREIGN_START / HOST_LOAD_START /
# HOST_LOAD_END / HOST_PAGEOUTS_START / HOST_PAGEOUTS_END (also optional, default "?").
#
# THREE verdict words, not two. A phase rc of 3 means the host
# slot broker aborted admission for that phase (no test failed, no test ran)
# and prints INCONCLUSIVE instead of FAIL; OVERALL_STATUS is 1 if any phase
# has rc outside {0,3} (a FAIL always wins), else 3 if any phase has rc 3,
# else 0. The final line is `VERDICT: PASS` (byte-identical to before this
# run), `VERDICT: INCONCLUSIVE (<names>)` when nothing failed but something
# was inconclusive, or `VERDICT: FAIL (<names>)` -- with an
# `; inconclusive: <names>` clause appended inside the parentheses when both
# occurred. Does not change exit semantics for rc 0/1 or the
# `[test-gate] VERDICT: PASS|FAIL` line format the pre-push hook greps
# literally -- it only ADDS the rc-3/INCONCLUSIVE case.

# report_phase_result NAME -- reads back
# run_phase_member's $GATE_TMP/<name>.{rc,sec,detail} result files, appends to
# the same PHASE_* arrays print_gate_summary reads, and prints the immediate
# PASS/FAIL line. Lives here (not in tools/test-gate.sh) so it is independently
# testable via the same `source ... bash -c` harness as print_gate_summary,
# with a hand-crafted $GATE_TMP on disk instead of driving the whole gate.
#
# Fails CLOSED: an empty, missing, or non-numeric rc/sec file (a member's
# subshell killed mid-write, a corrupted file, any surprise) must never read
# as `[ "$rc" -ne 0 ]` erroring out and falling through to the PASS branch --
# that would silently bless a phase whose real result was never established.
#
# When tools/test-gate.sh ran with --fail-fast, a sibling the cut
# killed carries a $GATE_TMP/<name>.failfast marker and is recorded NOT-RUN via
# report_phase_not_run instead of having its SIGTERM rc read as FAIL.
report_phase_result() {
  local name="$1" wait_status="${2:-UNKNOWN}" wait_supplied=0
  [ "$#" -ge 2 ] && wait_supplied=1
  # tools/test-gate.sh --fail-fast kills a group's still-running
  # siblings and drops $GATE_TMP/<sib>.failfast next to the result files. The
  # sibling never wrote its own rc (so its wait status is the SIGTERM 143), and
  # reading that as FAIL would name a phase that never reached a verdict. The
  # marker wins over every other branch: it is recorded NOT-RUN, with the phase
  # that actually failed as the reason. FAIL_FAST_CAUSE is set by the gate
  # beside the marker; an older caller without it falls back to a generic name.
  if [ -f "$GATE_TMP/$name.failfast" ]; then
    report_phase_not_run "$name" "fail-fast after ${FAIL_FAST_CAUSE:-a sibling phase} FAILED"
    return 0
  fi
  local rc="" secs="" detail=""
  [ -f "$GATE_TMP/$name.rc" ] && rc="$(cat "$GATE_TMP/$name.rc")"
  [ -f "$GATE_TMP/$name.sec" ] && secs="$(cat "$GATE_TMP/$name.sec")"
  [ -f "$GATE_TMP/$name.detail" ] && detail="$(cat "$GATE_TMP/$name.detail")"
  if ! [[ "$rc" =~ ^(0|[1-9][0-9]{0,2})$ ]] || [ "$rc" -gt 255 ] || ! [[ "$secs" =~ ^(0|[1-9][0-9]{0,9})$ ]] || [ "$secs" -gt 2147483647 ] || [ -z "$detail" ] || { [ "$wait_supplied" -eq 1 ] && [[ "$wait_status" != 0 ]]; }; then
    echo "[test-infra] producer-result-missing phase=$name wait-status=$wait_status test-verdict=UNKNOWN rc=${rc:-MISSING} sec=${secs:-MISSING}"
    PHASE_NAMES+=("$name"); PHASE_STATUSES+=(3); PHASE_SECONDS+=("UNKNOWN"); PHASE_DETAILS+=("UNKNOWN producer result missing")
    [ "$OVERALL_STATUS" -eq 1 ] || OVERALL_STATUS=3
    echo "[test-gate] INCONCLUSIVE  $name (test verdict UNKNOWN: producer result missing, UNKNOWN wall, UNKNOWN measurements)"
    return 3
  fi

  PHASE_NAMES+=("$name")
  PHASE_STATUSES+=("$rc")
  PHASE_SECONDS+=("$secs")
  PHASE_DETAILS+=("$detail")
  if [ "$rc" -eq 0 ]; then
    echo "[test-gate] PASS  $name (${secs}s wall, ${detail})"
  elif [ "$rc" -eq 3 ]; then
    # Rc 3 = admission abort, not a test failure. Never downgrade an
    # existing FAIL (OVERALL_STATUS=1) back to 3 -- a 1 must never be
    # downgraded, only escalated from 0.
    if [ "$OVERALL_STATUS" -eq 0 ]; then OVERALL_STATUS=3; fi
    echo "[test-gate] INCONCLUSIVE  $name (no test failed: admission expired, infrastructure failed, or run budget exhausted, ${secs}s wall, ${detail})"
  else
    OVERALL_STATUS=1
    echo "[test-gate] FAIL  $name (exit $rc, ${secs}s wall, ${detail})"
    print_phase_signal_attribution "$name" "$rc"
  fi
  return 0
}

# + the main-verifier deferral: report_phase_deferred NAME DETAIL [SECONDS]
# records a phase the run deliberately DID NOT PROVE and hands it to a named owner, as
# a row whose status is 0 -- so it is never FAIL, never INCONCLUSIVE and never a PASS:
# the ONLY difference from a PASS row is the `DEFERRED  ` word the summary prints (see
# print_gate_summary below), driven by DETAIL's own `DEFERRED:` prefix. The prefix is
# enforced here rather than trusted from a caller, so a status-0 row can never read as
# PASS by accident.
#
# Like report_phase_result this lives here (not in tools/test-gate.sh) so it is testable
# through the same `source`-the-lib harness with a hand-crafted $GATE_TMP. The producer
# result files are written too: a deferred phase IS a finished producer, with rc 0.
report_phase_deferred() {
  local name="$1" detail="${2:-}" secs="${3:-0}"
  case "$detail" in
    DEFERRED:*) ;;
    *) detail="DEFERRED: ${detail:-no detail given}" ;;
  esac
  if [ -n "${GATE_TMP:-}" ]; then
    echo 0 > "$GATE_TMP/$name.rc"
    echo "$secs" > "$GATE_TMP/$name.sec"
    printf '%s\n' "$detail" > "$GATE_TMP/$name.detail"
  fi
  PHASE_NAMES+=("$name"); PHASE_STATUSES+=(0); PHASE_SECONDS+=("$secs"); PHASE_DETAILS+=("$detail")
  echo "[test-gate] DEFERRED  $name ($detail)"
  return 0
}

# + the main-verifier deferral: the over-budget branch of the --commit
# lane's ctm-render-edited phase, EXTRACTED out of tools/test-gate.sh so
# tests/test-gate-render-edited.test.js can source this lib and drive the REAL branch
# with a hand-made $GATE_TMP and a selector JSON -- never a re-implementation of it.
#
#   * an AUTHOR commit (LAND_JOB_KIND unset, or `train`) keeps the FAIL: the edited-spec
#     budget is the author's obligation. The producer DID finish, so the phase's rc (1) is
#     read from its result files -- report_phase_result is called with wait status 0, the
#     phase line then reads `FAIL  ctm-render-edited (exit 1, ..., N edited specs exceed
#     max 3)` rather than the old `wait-status=1` producer-result-missing INCONCLUSIVE.
#   * the MAIN VERIFIER (LAND_JOB_KIND=verifier) re-proves a RANGE of already-landed
#     commits, over which the per-commit budget cannot hold (a 78-commit range selected all
#     260 specs). LAND_VERIFIER_RENDER_DEFER is DEFAULT ON and `0` restores the FAIL. When
#     it holds, the specs are not run and the phase is not failed: a named deferral receipt
#     is written and the phase is recorded DEFERRED to the nightly render owner --
#     the same owner the browser contracts are already deferred to.
#
# Reads from the caller: $GATE_TMP (producer result files, and the receipt dir when no
# --evidence-root was given), $EVIDENCE_ROOT_OVERRIDE (the CANONICAL --evidence-root),
# $LAND_TIP / $LAND_BASE / $LAND_JOB, and LAND_JOB_KIND / LAND_VERIFIER_RENDER_DEFER.
# Args: $1 = the selector JSON (tools/render-edited-select.js --staged --json).
report_render_edited_over_budget() {
  local json="$1"
  local uncovered max_specs tree_key specs spec spec_quoted
  uncovered="$(node -e 'process.stdout.write(String(require(process.argv[1]).uncovered.length))' "$json")"
  max_specs="$(node -e 'process.stdout.write(String(require(process.argv[1]).maxSpecs))' "$json")"
  tree_key="$(node -e 'process.stdout.write(String(require(process.argv[1]).treeKey))' "$json")"
  specs=""
  while IFS= read -r spec; do
    [ -n "$spec" ] || continue
    printf -v spec_quoted '%q' "$spec"
    specs="${specs:+$specs }$spec_quoted"
  done < <(node -e 'for (const s of require(process.argv[1]).uncovered) process.stdout.write(s + "\n")' "$json")

  echo "[test-gate] ctm-render-edited: $uncovered edited specs exceed the commit budget ($max_specs); not run"
  node -e 'for (const s of require(process.argv[1]).uncovered) process.stdout.write("[test-gate]   - " + s + "\n")' "$json"

  local receipt dir="${EVIDENCE_ROOT_OVERRIDE:-$GATE_TMP}" write_rc=0
  if [ "${LAND_JOB_KIND:-}" = "verifier" ] && [ "${LAND_VERIFIER_RENDER_DEFER:-1}" != "0" ]; then
    receipt="$dir/render-deferral.json"
    node -e '
const fs = require("node:fs");
const [out, json, tip, base, job] = process.argv.slice(1);
const plan = require(json);
const payload = {
  kind: "render-edited-deferral-v1",
  owner: "nightly",
  tip,
  base,
  job,
  treeKey: plan.treeKey,
  maxSpecs: plan.maxSpecs,
  specs: [...plan.uncovered].sort(),
};
fs.writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
' "$receipt" "$json" "${LAND_TIP:-}" "${LAND_BASE:-}" "${LAND_JOB:-}" || write_rc=$?
    if [ "$write_rc" -eq 0 ]; then
      echo "[test-gate] ctm-render-edited: deferred to the nightly render owner ($receipt)"
      report_phase_deferred "ctm-render-edited" "DEFERRED: $uncovered edited specs over the commit budget ($max_specs) deferred to the nightly render owner; receipt $receipt"
      return 0
    fi
    # Fail CLOSED: a deferral that cannot name itself in a receipt is not a deferral.
    echo "[test-infra] render-deferral receipt not written ($receipt); recording the commit-budget FAIL instead"
  fi
  echo "[test-gate] prove them once (later commits then carry receipts): node tools/render-edited-select.js --run $specs"
  echo 1 > "$GATE_TMP/ctm-render-edited.rc"
  echo 0 > "$GATE_TMP/ctm-render-edited.sec"
  echo "$uncovered edited specs exceed max $max_specs" > "$GATE_TMP/ctm-render-edited.detail"
  report_phase_result "ctm-render-edited" 0
}

# print_phase_signal_attribution
# NAME RC -- for a phase that died of a signal (rc >= 128), print who sent it,
# read from tools/signal-witness.pl's $GATE_TMP/<name>.signals.jsonl, and retain
# $GATE_TMP so the record and its ps snapshots survive. Prints nothing for
# rc < 128. Instrumentation only: the phase stays FAIL either way. It adds
# the scope wording ("to the phase top" / "to the phase's process group") and
# the "overwritten siginfo" line.
print_phase_signal_attribution() {
  local name="$1" rc="$2" record text
  [[ "$rc" =~ ^[0-9]+$ ]] && [ "$rc" -ge 128 ] || return 0
  RETAIN_GATE_TMP=1
  record="${GATE_TMP:-}/$name.signals.jsonl"
  text="$(node -e '
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const [record, rc] = process.argv.slice(1);
let events = [];
try {
  events = fs.readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
} catch { /* expected: no record means the witness never ran or never saw a signal */ }
const sig = events.find((e) => e.event === "signal");
if (sig && sig.siginfoOverwritten) {
  // The witness record held a CLD code, so the pid it held was the
  // exiting child, not a sender.
  process.stdout.write(`SIG${sig.signal} to the phase top from an overwritten siginfo (sender unknown)`);
} else if (sig) {
  const m = typeof sig.sender === "string" ? /^\s*(\d+)\s+(\d+)\s+\d+\s+\d+\s+\S+\s+(.*)$/.exec(sig.sender) : null;
  const ppid = m ? m[2] : "?";
  const command = m ? m[3] : "(sender gone before ps)";
  // A group signal is attributed from the sentinel, so say which
  // scope it reached. The apostrophe is built with a char code: bash
  // single-quoting cannot carry the literal character.
  const where = sig.scope === "group"
    ? "to the phase" + String.fromCharCode(39) + "s process group"
    : "to the phase top";
  process.stdout.write(`SIG${sig.signal} ${where} from pid ${sig.senderPid} (uid ${sig.senderUid}, ppid ${ppid}): ${command}`);
} else {
  const exit = events.find((e) => e.event === "exit" && e.termSignal);
  const num = Number(rc) - 128;
  const byNum = Object.entries(os.constants.signals).find(([, n]) => n === num);
  const name = exit ? `SIG${exit.termSignal}` : (byNum ? byNum[0] : `signal ${num}`);
  let snapshot = "none";
  try {
    const dir = path.dirname(record), base = path.basename(record) + ".ps-";
    const hit = fs.readdirSync(dir).filter((f) => f.startsWith(base)).sort()[0];
    if (hit) snapshot = path.join(dir, hit);
  } catch { /* expected: no GATE_TMP dir means no snapshot */ }
  process.stdout.write(`${name} reached a descendant only (no witness record); ps snapshot: ${snapshot}`);
}
' "$record" "$rc" 2>/dev/null)"
  if [ -z "$text" ]; then
    text="SIG$(kill -l $((rc - 128)) 2>/dev/null || echo "?") reached a descendant only (no witness record); ps snapshot: none"
  fi
  echo "[test-gate]       signal: $text"
}

report_phase_not_run() {
  local name="$1" reason="$2"
  # (gate-overlap): a row appended OUT OF BAND (a skipped lane, a blocked prerequisite) must
  # never jump ahead of a group tools/test-gate.sh's overlap scheduler has launched but not replayed
  # yet -- the summary and the group sections are read in PHASE_NAMES order. The scheduler
  # declares overlap_flush_pending; a caller that does not (the isolated summary harness, a
  # sequential run) is a no-op here, and the overlap reporter itself sets OVERLAP_REPORTING so
  # its own replay cannot re-enter the flush.
  if [ "${OVERLAP_REPORTING:-0}" -ne 1 ] && declare -F overlap_flush_pending >/dev/null 2>&1; then
    overlap_flush_pending
  fi
  PHASE_NAMES+=("$name"); PHASE_STATUSES+=(3); PHASE_SECONDS+=("UNKNOWN"); PHASE_DETAILS+=("UNKNOWN not run: $reason")
  [ "$OVERALL_STATUS" -eq 1 ] || OVERALL_STATUS=3
  echo "[test-infra] producer-result-missing phase=$name wait-status=NOT-RUN test-verdict=UNKNOWN reason=$reason"
  echo "[test-gate] INCONCLUSIVE  $name (test verdict UNKNOWN: not run, UNKNOWN wall, UNKNOWN measurements)"
}

# report-only visibility for the RENDER OWNER. The render specs belong to the
# nightly gate (CTM_NIGHTLY_RENDER_OWNED), which can be red or paused for days
# with nobody seeing it; every gate summary therefore names the newest nightly
# receipt it published. The store is read through tools/nightly-receipt.js --
# resolveNightlyPaths() + readLastReceipt() -- so the pointer hash check lives in
# exactly one place and is never re-implemented here.
#
# The reader lives next to this library, so its directory is $GATE_BIN_DIR (read off
# this file's own path below, exactly as the base-red tool's): the oss export renames
# tools/ to tools/, and a spelled "bin" -- the old path.join(root, "bin", ...) -- named a
# directory the export does not have, so its summary always printed `unknown`.
#
# Reads $SCRIPT_ROOT (where the reader lives) and $ROOT (the repo whose store is
# named; inside the pre-commit snapshot it shares the git common dir with the real
# repo, so the store key is the same). `HOME` is the only isolation knob, since
# resolveNightlyPaths reads env.HOME -- a test HOME keeps the store inside it.
#
# Report-only: this line is never blocking. It must not touch OVERALL_STATUS,
# REASONS or INCONCLUSIVE_REASONS, and it always returns 0. No pointer at all is
# `none`; a missing node, a throwing require, an unfollowable store -- all print
# `unknown (<reason>)`.
print_render_owner_line() {
  local rendered="" rc=0
  rendered="$(node -e '
const fs = require("node:fs");
const reader = require(process.argv[1]);
const terse = (message) => (String(message === undefined || message === null ? "" : message).replace(/\s+/g, " ").trim().slice(0, 120) || "unknown");
const emit = (text) => { process.stdout.write(text + "\n"); };
const age = (ms) => {
  const seconds = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (seconds >= 86400) return Math.floor(seconds / 86400) + "d";
  if (seconds >= 3600) return Math.floor(seconds / 3600) + "h";
  return Math.floor(seconds / 60) + "m";
};
let paths;
try {
  paths = reader.resolveNightlyPaths({ repoRoot: process.argv[2] });
} catch (error) {
  emit("unknown (" + terse(error && error.message) + ")"); process.exit(0);
}
let found;
try {
  found = reader.readLastReceipt(paths);
} catch (error) {
  emit("unknown (" + terse(error && error.message) + ")"); process.exit(0);
}
const receipt = found && found.receipt;
if (!receipt) {
  // readLastReceipt() reports a pointer that is missing and one that is present
  // but unfollowable (corrupt JSON, hash mismatch, unsafe mode) with the same
  // error list, so the store itself decides which of the two this is: no
  // pointer at all is the ordinary "the nightly has never run here" case.
  let pointerPresent = false;
  try { pointerPresent = fs.lstatSync(paths.lastRunPath).isFile(); } catch { pointerPresent = false; }
  if (!pointerPresent) { emit("none (no final receipt under " + paths.root + ")"); process.exit(0); }
  const why = (Array.isArray(found.errors) && found.errors.length ? found.errors.join("; ") : "nightly receipt pointer is invalid");
  emit("unknown (" + terse(why) + ")"); process.exit(0);
}
const endedAtMs = Number.isFinite(receipt.finishedAtMs) ? receipt.finishedAtMs : receipt.startedAtMs;
if (!Number.isFinite(endedAtMs)) { emit("unknown (receipt has no usable run time)"); process.exit(0); }
const verdict = typeof receipt.verdict === "string" && receipt.verdict ? receipt.verdict : "UNKNOWN";
const head = typeof receipt.headOid === "string" ? receipt.headOid.slice(0, 10) : "?";
const runId = typeof receipt.runId === "string" && receipt.runId ? receipt.runId : "?";
emit(verdict + " " + age(endedAtMs) + " ago head=" + head + " (receipt " + runId + ")");
' "${SCRIPT_ROOT:-.}/$GATE_BIN_DIR/nightly-receipt.js" "${ROOT:-.}" 2>/dev/null)" || rc=$?
  [ "$rc" -eq 0 ] || rendered=""
  [ -n "$rendered" ] || rendered="unknown (nightly receipt reader unavailable)"
  echo "[test-gate] render owner: nightly $rendered"
  return 0
}

# A host fault is not a test failure and must never read as PASS. A test
# that waits on a real fs.watch calls requireHostFsEvents(t) (tools/host-precondition.js);
# on a degraded host it writes one JSON record under $CTM_HOST_PRECONDITION_DIR
# (= $GATE_TMP/host-preconditions, exported by tools/test-gate.sh) and skips. A skip
# alone would PASS the gate, so this latches the run to rc 3 -- INCONCLUSIVE,
# the same code admission aborts already use -- unless a real FAIL (OVERALL_STATUS=1)
# is already present, which is never downgraded.
#
# Called by print_gate_summary before the terminal VERDICT so the printed verdict
# reflects it. Report-only when the dir is missing or empty. GATE_TMP is set by the
# caller; an embedded caller that never set it is a no-op.
report_host_preconditions() {
  local dir="${GATE_TMP:-}"
  [ -n "$dir" ] || return 0
  dir="$dir/host-preconditions"
  [ -d "$dir" ] || return 0
  local n
  n="$(find "$dir" -name '*.json' -type f 2>/dev/null | wc -l | tr -d ' ')"
  [ "${n:-0}" -gt 0 ] 2>/dev/null || return 0
  [ "$OVERALL_STATUS" -eq 1 ] || OVERALL_STATUS=3
  INCONCLUSIVE_REASONS="$INCONCLUSIVE_REASONS host-precondition"
  local list
  list="$(node -e '
const fs = require("node:fs"), path = require("node:path");
const dir = process.argv[1];
let names = [];
try { names = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort(); } catch { /* expected: an unreadable dir still counts via find above */ }
const rows = names.map((name) => {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    return String(r.file || "?") + ":" + String(r.test || "?");
  } catch { /* expected: a corrupt record still names its file, never drops out */ }
  return name.replace(/\.json$/, "");
});
process.stdout.write(rows.join(", "));
' "$dir" 2>/dev/null)"
  [ -n "$list" ] || list="?"
  echo "[test-gate] INCONCLUSIVE  host-precondition fsevents degraded: $n test(s) not judged ($list); remedy: sudo kill -TERM \$(pgrep -x fseventsd)"
  return 0
}

# BASE-RED TOLERANCE -- the commit gate stops failing a change for a red main already has.
#
# The tolerance tool lives NEXT TO THIS LIBRARY (both are entry scripts of the same tree), and the OSS
# export renames that directory (`tools/` -> `tools/`), so its name is READ OFF THIS FILE's own path
# (packages/shared/repo-root.js's binDirName(), in shell) and never spelled: a literal `bin` names a directory
# the export does not have, where the caller would find no tool and every tolerated FAIL would stay
# FAIL. A source that reaches here with no path at all (piped into bash) keeps the tools spelling.
GATE_BIN_DIR="${BASH_SOURCE[0]:-$0}"
GATE_BIN_DIR="${GATE_BIN_DIR%/*}"
GATE_BIN_DIR="${GATE_BIN_DIR##*/}"
case "$GATE_BIN_DIR" in
  ''|.|/) GATE_BIN_DIR='bin' ;;
esac
#
# A main branch can be lint-red on both projects, which would make every
# session's commit gate fail lint for findings its own change never touched. tools/gate-base-red.js
# does the subtraction (the verifier's own base-red evidence first, then the base-tree lint rerun);
# this half is the CALL SITE, kept here rather than inline in tools/test-gate.sh so the `bash -c`
# summary harness can drive it with fake PHASE_* arrays and a stub tool.
#
# Only the COMMIT modes (--commit, and the pre-push lane's --fast --changed) may tolerate; a
# --merged-tree / --full / nightly run never calls the tool at all. MODE_COMMIT/MODE_FAST/MODE_CHANGED
# and MERGED_TREE_REF are tools/test-gate.sh's own globals.
#
# Nothing here ever turns a non-FAIL into a PASS: the caller only reaches the tool with
# OVERALL_STATUS=1, and a tool that exits non-zero (or is missing) leaves the verdict exactly as it
# was found. Privacy, secrets, gitleaks and commit-msg are never consulted -- they run before or
# outside this gate.
gate_base_red_eligible() {
  [ -n "${MERGED_TREE_REF:-}" ] && return 1
  [ "${MODE_COMMIT:-0}" -eq 1 ] && return 0
  [ "${MODE_FAST:-0}" -eq 1 ] && [ "${MODE_CHANGED:-0}" -eq 1 ] && return 0
  return 1
}

# The gate's own transcript, rebuilt from what the run already holds: every phase's `>>>` header, the
# transcript tools/test-gate.sh keeps at $GATE_TMP/<phase>.log, then that phase's verdict line. The
# `failing: phase=` line is NOT synthesized: it would add a `phase` identity for every failure and
# nothing else would ever be toleratable.
write_base_red_gate_log() {
  local out="$1" i name rc secs
  : > "$out" || return 1
  for i in "${!PHASE_NAMES[@]}"; do
    name="${PHASE_NAMES[$i]}"
    rc="${PHASE_STATUSES[$i]}"
    secs="${PHASE_SECONDS[$i]:-0}"
    printf '[test-gate] >>> %s\n' "$name" >> "$out"
    if [ -n "${GATE_TMP:-}" ] && [ -f "$GATE_TMP/$name.log" ]; then
      cat "$GATE_TMP/$name.log" >> "$out"
    fi
    if [ "$rc" -eq 0 ]; then
      printf '[test-gate] PASS  %s\n' "$name" >> "$out"
    elif [ "$rc" -eq 3 ]; then
      printf '[test-gate] INCONCLUSIVE  %s\n' "$name" >> "$out"
    else
      printf '[test-gate] FAIL  %s (exit %s, %ss wall)\n' "$name" "$rc" "$secs" >> "$out"
    fi
  done
  return 0
}

# Runs the tolerance tool when this run is a FAILING commit gate. Prints the tool's TOLERATED lines
# and flips OVERALL_STATUS to 0 on success; prints nothing at all when the tool refuses (the
# gate's output is unchanged), and always returns 0.
apply_base_red_tolerance() {
  [ "${OVERALL_STATUS:-0}" -eq 1 ] || return 0
  [ "${CTM_GATE_BASE_RED_TOLERANCE:-1}" != "0" ] || return 0
  gate_base_red_eligible || return 0
  [ -n "${GATE_TMP:-}" ] || return 0
  local plan_base="${PLAN_BASE_REV:-}"
  if [ -z "$plan_base" ]; then
    local resolved
    resolved="$(git -C "${ROOT:-.}" rev-parse --verify --quiet "${PLAN_BASE:-HEAD}^{commit}" 2>/dev/null)" || resolved=""
    plan_base="$resolved"
  fi
  [ -n "$plan_base" ] || return 0
  local tool="${SCRIPT_ROOT:-.}/$GATE_BIN_DIR/gate-base-red.js"
  [ -f "$tool" ] || return 0
  local log="$GATE_TMP/base-red-gate.log"
  write_base_red_gate_log "$log" || return 0
  local out rc=0
  out="$(node "$tool" --log "$log" --plan-base "$plan_base" --repo "${ROOT:-.}" --json-out "$GATE_TMP/base-red.json" 2>/dev/null)" || rc=$?
  if [ "$rc" -eq 0 ]; then
    if [ -n "$out" ]; then printf '%s\n' "$out"; fi
    OVERALL_STATUS=0
    REASONS=""
  fi
  return 0
}

print_gate_summary() {
  GATE_SUMMARY_PRINTED=1
  echo ""
  echo "[test-gate] --- summary ---"
  REASONS=""
  INCONCLUSIVE_REASONS=""
  local i name rc secs detail
  local default_detail="cpu-s ?, cores ?, idle@start ?, foreign-test-procs ?"
  for i in "${!PHASE_NAMES[@]}"; do
    name="${PHASE_NAMES[$i]}"
    rc="${PHASE_STATUSES[$i]}"
    secs="${PHASE_SECONDS[$i]}"
    detail="${PHASE_DETAILS[$i]:-$default_detail}"
    if [ "$rc" -eq 0 ]; then
      # A status-0 row whose detail names a deferral is NOT a PASS: the phase handed its
      # obligation to a named owner instead of proving it (report_phase_deferred above).
      case "$detail" in
        DEFERRED:*)
          echo "[test-gate] DEFERRED  $name (${secs}s wall, ${detail})"
          ;;
        *)
          echo "[test-gate] PASS  $name (${secs}s wall, ${detail})"
          ;;
      esac
    elif [ "$rc" -eq 3 ]; then
      if [ "$secs" = UNKNOWN ] || [[ "$detail" == UNKNOWN* ]]; then
        echo "[test-gate] INCONCLUSIVE  $name (test verdict UNKNOWN: producer result missing or dependent phase not run, ${secs}s wall, ${detail})"
      else
        echo "[test-gate] INCONCLUSIVE  $name (no test failed: admission expired, infrastructure failed, or run budget exhausted, ${secs}s wall, ${detail})"
      fi
      INCONCLUSIVE_REASONS="$INCONCLUSIVE_REASONS $name"
    else
      echo "[test-gate] FAIL  $name (exit $rc, ${secs}s wall, ${detail})"
      print_phase_signal_attribution "$name" "$rc"
      REASONS="$REASONS $name"
    fi
  done

  # One host line -- sampled once at gate start (before the first
  # phase) and once here, at the end, right before the totals.
  local po_s="${HOST_PAGEOUTS_START:-?}" po_e="${HOST_PAGEOUTS_END:-?}" po_txt
  po_txt="+? (? %)"
  case "$po_s$po_e" in
    *[!0-9]*|"") ;;
    *) if [ "$po_s" -gt 0 ] 2>/dev/null; then
         po_txt="$(awk -v s="$po_s" -v e="$po_e" 'BEGIN{d=e-s; printf "+%d (%.2f %%)", d, d*100/s}')"
       fi ;;
  esac
  echo "[test-gate] host: ${HOST_CORES:-?} cores, idle@start ${HOST_IDLE_START:-?} → idle@end ${HOST_IDLE_END:-?}, foreign-test-procs@start ${HOST_FOREIGN_START:-?}, load1@start ${HOST_LOAD_START:-?} → ${HOST_LOAD_END:-?}, pageouts@start ${po_s} → ${po_txt}"

  echo "[test-gate] total: ${TOTAL_SECONDS}s"

  # A host-precondition record latches this run to rc 3 (INCONCLUSIVE)
  # BEFORE the verdict is printed, so a host fault can never read as PASS. Never
  # downgrades an existing FAIL (OVERALL_STATUS=1).
  report_host_preconditions

  # report-only -- one line naming the render owner's newest nightly
  # receipt, between the totals and the terminal verdict. It never changes
  # OVERALL_STATUS or the verdict line.
  print_render_owner_line

  # Prerequisite: the FINAL STATUS SEAM. tools/test-gate.sh declares
  # finalize_gate_receipt for a --certification-baseline run; every other caller (and the
  # `source`-a-lib summary harness) never declares it, in which case this is a no-op and the
  # summary behaves exactly as before. It runs HERE -- after report_host_preconditions has
  # latched host faults into OVERALL_STATUS and after print_render_owner_line, and before the
  # one terminal verdict -- because print_gate_summary resets REASONS/INCONCLUSIVE_REASONS at
  # its top: a call earlier in this function would have its reason erased, and a call after
  # print_gate_verdict would not reach the terminal line at all.
  if declare -F finalize_gate_receipt >/dev/null 2>&1; then
    finalize_gate_receipt
  fi

  # The terminal verdict is emitted here, exactly once, and the one terminal
  # line is claimed so a later exit path (which must not print a second verdict)
  # can tell it already happened.
  print_gate_verdict "$OVERALL_STATUS"
  GATE_VERDICT_PRINTED=1
}

# print_gate_verdict [status] -- the one terminal `[test-gate] VERDICT:` line.
# Reads the REASONS / INCONCLUSIVE_REASONS globals print_gate_summary fills, and
# takes the status as an argument so the exit path can pass the ACTUAL final code
# (post-cleanup, post-publication) rather than a pre-computed one.
print_gate_verdict() {
  local status="${1:-$OVERALL_STATUS}"
  local reasons_trimmed inconclusive_trimmed
  if [ "$status" -eq 0 ]; then
    echo "[test-gate] VERDICT: PASS"
  elif [ "$status" -eq 3 ]; then
    echo "[test-gate] VERDICT: INCONCLUSIVE ($(echo "${INCONCLUSIVE_REASONS:-}" | sed 's/^ //'))"
  else
    reasons_trimmed="$(echo "${REASONS:-}" | sed 's/^ //')"
    inconclusive_trimmed="$(echo "${INCONCLUSIVE_REASONS:-}" | sed 's/^ //')"
    if [ -n "$inconclusive_trimmed" ]; then
      echo "[test-gate] VERDICT: FAIL ($reasons_trimmed; inconclusive: $inconclusive_trimmed)"
    else
      echo "[test-gate] VERDICT: FAIL ($reasons_trimmed)"
    fi
  fi
}
