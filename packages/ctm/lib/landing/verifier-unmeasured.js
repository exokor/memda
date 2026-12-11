'use strict';
// A verify that never executed a test is
// INCONCLUSIVE, never a FAIL.
//
// What happens. A post-merge verify can FAIL in seconds without running a single test. A runner HANDOFF
// materializes the SAME verify worktree (`.worktrees/land-verify-main-<tip12>`) underneath a planner
// that is already running, so a module present at the tip — e.g. `tools/lib/lint-mask.js` — is torn out
// of the tree mid-plan and the planner dies. The fence then records FAIL with
// `holdReason: unclassified_fail` and `holdIdentities: []`; an empty identity list is the signature of a
// run that measured nothing, and it is that spurious FAIL the fence holds against main.
//
// The rule. A run the GATE itself reported as having measured nothing is INCONCLUSIVE: it advances no
// fence and it FAILs nothing (`fence-decision.js` already returns `hold` / `inconclusive` for a non-FAIL
// run — no new hold kind is invented). `gate.js` classifies its own evidence with the predicate here and
// returns `{verdict: null, reason: UNMEASURED_REASON}`, so `merge-first.js`'s existing
// `result.verdict === null ? 'INCONCLUSIVE'` yields INCONCLUSIVE and the metric row's `reason` reads
// `gate_unmeasured` rather than `gate_failed`.
//
// The retry bound. `merge-first.js` adds a range to `attempted` BEFORE the run; an INCONCLUSIVE
// outcome must not leave it there, or the range is skipped for the rest of the process. `settleInconclusive`
// counts the INCONCLUSIVE attempts per RANGE per PROCESS and CLEARS the key (re-arming the next tick)
// only while the count is under `INCONCLUSIVE_LIMIT` — the same bound `admission-dry-run.js` and the
// `lint_inconclusive` path reuse. At the bound the range stays attempted and this process stops
// retrying it; a later runner process re-arms, exactly as `attempted` itself is per-process. A genuinely
// broken tree therefore costs at most `INCONCLUSIVE_LIMIT` gate runs per process, never a loop.
//
// This module is a PUBLISHED PAYLOAD file (`packages/ctm/lib/**` is inside create-memda's
// payload, whose static walk only allows a require of another payload file), so its relative requires
// must stay payload-contained. It used to require NOTHING; it now requires `./triage`, which is a
// payload file too (`lib/landing/triage.js`), and only for the ONE shared "files this log names as
// failed" helper (`failingFilesFromLog`) — the verifier and the base-rerun triage must read the runner's
// evidence in exactly one place, or they disagree about which files a run blamed. The
// edge is acyclic: `triage.js`'s own require closure contains neither this file nor `gate.js` nor
// `merge-first.js`.
const triage = require('./triage');

// The gate's own reason word for a run that measured nothing. It rides `result.reason` into the
// metric row (`queue.recordVerifyMetric`) and into the execution record's `errorCode`, so an unmeasured
// run is told apart from a real FAIL in the record that already carries the verdict.
const UNMEASURED_REASON = 'gate_unmeasured';

// The predicate. The RAW strings it matches, verbatim from `tools/test-gate.sh`
// (`build_and_validate_plan`, the planner-refusal sites at `:3094`/`:3099`):
//
//   [test-plan] Cannot find module '../../../../tools/lib/lint-mask.js'
//   Require stack:
//   - .worktrees/land-verify-main-<tip12>/bin/logical-source/init/01.js
//   - .worktrees/land-verify-main-<tip12>/bin/logical-source.js
//   [test-gate] VERDICT: FAIL (test planner could not build an executable snapshot plan)
//   [test-gate] VERDICT: FAIL (invalid test planner output)
//
// The refusal line is emitted at COLUMN 0 (`^…$`, `m`), exactly as `tools/test-gate.sh` echoes it to
// stderr, and is only ever printed when the planner could not build a plan — i.e. before any phase ran,
// so no test was executed and nothing about the code set was measured.
const PLANNER_REFUSAL = /^\[test-gate\] VERDICT: FAIL \((?:test planner could not build an executable snapshot plan|invalid test planner output)\)\s*$/m;
// The planner's own module-load failure. On its own this is not proof the TREE was torn (a planner bug
// would print the same line), so `plannerCouldNotPlan` additionally requires the require stack to name a
// file INSIDE the verify worktree it was handed — the shape this guards against.
const PLANNER_MODULE_ERROR = /^\[test-plan\] Cannot find module /m;
const REQUIRE_STACK_HEADER = /^Require stack:/m;

/** The worktree directory's own basename, as a require-stack entry spells it (`…/land-verify-main-<tip12>` -> `land-verify-main-<tip12>`). */
function worktreeBasename(dir) {
  return String(dir === undefined || dir === null ? '' : dir).replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
}

// Does the require stack name a file inside `worktreeDir`? The stack is printed relative to the gate's
// cwd (the entries read `- .worktrees/land-verify-main-<tip12>/bin/…`), so the
// worktree's own basename is what is matched, never a full path.
function requireStackInWorktree(logText, worktreeDir) {
  const base = worktreeBasename(worktreeDir);
  if (!base) return false;
  const text = String(logText);
  const at = text.search(REQUIRE_STACK_HEADER);
  if (at < 0) return false; // no stack: cannot prove WHERE the module was missing, so this is not the torn-tree shape
  const stack = text.slice(at);
  return stack.includes(`/${base}/`) || stack.includes(`\\${base}\\`);
}

/**
 * Did this run's own bytes show a planner that could NOT build a plan — i.e. no test ever ran? PURE;
 * never throws. `worktreeDir` is the verify worktree the gate handed the planner, used only to scope the
 * `Cannot find module` branch; the refusal line needs no scoping (it is printed only for a planner
 * refusal, before any phase).
 *
 * @param {string} logText      the run's own bytes (never a previous run's — `gate.js` reads from its
 *                              own start offset)
 * @param {string|null} worktreeDir the gate's train worktree, or `null` when unknown
 * @returns {boolean}
 */
function plannerCouldNotPlan(logText, worktreeDir = null) {
  const text = typeof logText === 'string' ? logText : '';
  if (!text) return false;
  if (PLANNER_REFUSAL.test(text)) return true;
  if (!PLANNER_MODULE_ERROR.test(text)) return false;
  return requireStackInWorktree(text, worktreeDir);
}

// ── A GATE PHASE that ran ZERO tests ──────────────────────────────────────────────
//
// The SECOND way a run measures nothing. `plannerCouldNotPlan` above covers a planner that never built a
// plan; this covers a phase that built its plan, started, and exited non-zero having executed NOT ONE
// test. For example, an export-layout phase can run the OSS export, hit a refused `npm ci` on the edited
// manifest, exit 78 at the install stage and never reach a test — yet the run is recorded as a FAIL
// judgement about main.
//
//   [test-gate] failing: phase=export-layout rc=78 at=<iso>
//   export-layout: <n> changed oss-routed test file(s), 0 run, 0 failed, <m> not run; export …, npm ci …, tests 0s
//
// The precision requirement. A test-gate run executes its phases in PARALLEL GROUPS, so one window
// can hold a phase's honest `0 run, 0 failed` line AND a DIFFERENT phase's genuine failure. The
// classification is therefore keyed on the phase the gate NAMED as failed, never on "some line in the
// window": the two lines it reads are the SAME ones `lib/landing/failure-identity.js:56` / `:64` parse
// (`FAILING_PHASE` / `FAIL_PHASE_ROW` — re-spelled here only because this module must stay require-free,
// see its header). A `0 run` line can never speak for a phase it does not prefix.
//
// Never acquit wrongly. Both conditions are required:
//   (1) EVERY phase the run named as failed carries its OWN summary and that summary reports
//       `0 run, 0 failed` — a failed phase whose output is a lint red, a real test failure, or NO
//       summary at all is a genuine judgement about the code and stays `gate_failed`;
//   (2) NO phase's summary in the window reports a measured failure (`N failed`, N > 0) — defence in
//       depth for the parallel-group window the next line refuses to launder.
// `null`/absent text (an unreadable log) is `false`, never proof, and the clauses above are
// untouched — `gate.js#exitReason` ORs this beside `plannerCouldNotPlan`, in that order.

// `[test-gate] failing: phase=<name> rc=<n> at=<iso>` — the FIRST phase to fail (tools/test-gate.sh:591,
// through tools/gate-run-record.js). failure-identity.js:56 reads it for the `phase` identity.
const FAILING_PHASE = /^\[test-gate\]\s+failing:\s+phase=(\S+)/;
// `[test-gate] FAIL  <name> (exit N, <wall> wall, ...)` — the per-phase verdict row, printed for EVERY
// failed phase (the verifier does not run --fail-fast). failure-identity.js:64 reads it for the same
// reason; here it is what makes "every failed phase" checkable rather than just the first.
const FAIL_PHASE_ROW = /^\[test-gate\]\s+FAIL\s+([\w-]+)\s+\(exit\b/;
// A phase's own summary line, `<phase>: <n> run, <m> failed` — today only the export-layout phase prints
// this shape, but the reader is
// generic: the phase NAME is the line's own prefix, so a summary can only ever speak for itself.
const PHASE_SUMMARY = /^([\w-]+): .*?(\d+) run, (\d+) failed\b/;

/** Every phase summary the window carries, as `{phase, run, failed}` rows, in document order. Pure. */
function phaseSummaries(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    const row = PHASE_SUMMARY.exec(line);
    if (row) rows.push({ phase: row[1], run: Number(row[2]), failed: Number(row[3]) });
  }
  return rows;
}

/**
 * Did this run's own bytes show a phase that FAILED having measured NOTHING — i.e.
 * every phase the gate reported failed ran zero tests? PURE; never throws. `null`/absent/empty text is
 * `false`, never proof.
 *
 * @param {string} logText this run's own bytes (never a previous run's — `gate.js` reads from its own
 *                         start offset)
 * @returns {boolean}
 */
function phaseMeasuredNothing(logText) {
  const text = typeof logText === 'string' ? logText : '';
  if (!text) return false;
  const failed = new Set();
  for (const line of text.split('\n')) {
    const named = FAILING_PHASE.exec(line);
    if (named) failed.add(named[1]);
    const row = FAIL_PHASE_ROW.exec(line);
    if (row) failed.add(row[1]);
  }
  if (failed.size === 0) return false; // nothing was reported failed: not this predicate's business
  const summaries = phaseSummaries(text);
  // (2) any measured failure anywhere in the window forbids the classification, whoever reported it.
  if (summaries.some((row) => row.failed > 0)) return false;
  // (1) every failed phase must carry its OWN explicit zero-test summary.
  for (const phase of failed) {
    const own = summaries.find((row) => row.phase === phase);
    if (!own || own.run !== 0 || own.failed !== 0) return false;
  }
  return true;
}

// ── The gate's exit-3 reason, and the files the runner NAMED ──────
//
// `gate.js` folds a gate step's exit 3 into `{verdict: 'FAIL', reason: 'gate_inconclusive'}` — a
// host/infrastructure abort that judged no test — and the landing-JOB path depends on exactly that shape
// (`batch-runner/parts/02-fail-memo.js` holds and retries it). The VERIFIER path must not: a run that
// judged no test is INCONCLUSIVE, like the unmeasured shapes above, so it is retried under the per-range
// bound below instead of holding V as a nameless FAIL (`fence-decision.js`'s `unclassified_fail`).
//
// WHICH files such a run may blame. An earlier reader used the run's
// raw TAP `failureType: 'testCodeFailure'` blocks; that set is NOT the one the base-rerun triage acts on,
// so the two readers can disagree and the queue can open an empty `main_red` fix request (a run whose log
// carries raw TAP blocks and NO terminal failure list — node-evidence reconciliation failed — while
// named files and `triage.js#triageFailures` named none, answering
// `skipped: 'the gate log named no test file'`). So
// the reader now reads the very same evidence triage does, through the ONE shared helper:
// `triage.failingFilesFromLog` — the runners' terminal `[<label>] FAILED (N file(s)):` lists (folded to
// repo-root-relative by the gate PHASE that ran them, `train-log-parser.js#parseLogFailures`) plus the
// export-layout phase's own rows. A run whose log names no file there stays INCONCLUSIVE, whatever raw
// TAP blocks it carries, so the retry bound below re-runs it instead of FAILing main on evidence nothing
// can act on.
//
// The old scoping note is gone with the TAP reader, on purpose: the terminal list's rows are
// printed RELATIVE to the launcher's cwd (`tools/test-gate.sh` runs each node phase as `cd <project> &&
// node <runner> <files>`, and the adapter writes the block at `tools/test-runner-adapter/parts/01-load-cache.js:970`),
// never as absolute paths inside the run's worktree, so there is nothing to scope by worktree — the PHASE
// table is what places them, and it places them for triage too.
const GATE_INCONCLUSIVE_REASON = 'gate_inconclusive';

// The test-row identity `failure-identity.js#identitiesFromLog` builds (its `parsed.tests` loop) — the
// same object `merge-first.js`'s identity set carries, so nothing downstream reads a new shape.
function testIdentity(file) {
  return { kind: 'test', phase: '', key: file, project: null, detail: [], reason: null, loadAttributed: false };
}

/**
 * The VERIFIER lane's verdict for a gate result, and the identities that force it to FAIL.
 * A gate result that judged no test — `verdict: null` (the unmeasured shapes above) or
 * `reason: 'gate_inconclusive'` (exit 3) — is INCONCLUSIVE, never a nameless FAIL, UNLESS this run's own
 * log NAMED its failures the way the runner does (the terminal `[<label>] FAILED (N file(s)):` list, plus
 * the export-layout phase's rows — `triage.failingFilesFromLog`, the same evidence the base-rerun triage
 * reads), in which case it is a FAIL on exactly those files and quarantine-first applies. The return
 * shape is unchanged (`{verdict, identities}`), and so is the identity object (`testIdentity`). Never
 * throws; any other result is passed through unchanged.
 *
 * The old third argument (`worktreeDir`) is GONE — the terminal list carries
 * launcher-relative paths, never absolute ones inside the run's worktree, so the worktree was only ever
 * the TAP reader's scoping device. `merge-first.js`'s call site was updated with it.
 *
 * @param {object} result   the gate's own return value (`{verdict, reason, ...}`)
 * @param {string} logText  this run's own bytes
 * @param {string} [root]   the VERIFIED repository root (the run's worktree), so named files are spelled
 *        in that tree's layout, never in the layout of the checkout this code runs from
 * @returns {{verdict: string|null, identities: Array<object>}}
 */
function verdictForRun(result, logText, root) {
  const inconclusive = Boolean(result) && (result.verdict === null || result.reason === GATE_INCONCLUSIVE_REASON);
  if (!inconclusive) return { verdict: result ? result.verdict : null, identities: [] };
  const files = triage.failingFilesFromLog(logText, root);
  return files.length ? { verdict: 'FAIL', identities: files.map(testIdentity) } : { verdict: 'INCONCLUSIVE', identities: [] };
}

// ── The per-range INCONCLUSIVE bound ───────────────────────────────────────────────────────────
//
// Per PROCESS, exactly like `verifier.attempted` in `merge-first.js` — a later runner process re-arms.
// Kept HERE (not on `merge-first.js`'s `verifier` object) because that file is at its 1500-line cap.
const attempts = new Map();

/** The `attempted` key for a due fact — the same `${base}..${tip}` `merge-first.js` adds and `verify-quarantine.js` clears. */
function attemptKey(due) {
  return `${(due && due.base) || ''}..${(due && due.tip) || ''}`;
}

/** How many INCONCLUSIVE attempts this PROCESS has spent on the range `due` names. */
function attemptOf(due) {
  return attempts.get(attemptKey(due)) || 0;
}

/** Test seam: forget every counted attempt (process-lifetime state, exactly like `verifier.attempted`). */
function resetAttempts() {
  attempts.clear();
}

// Does this run's result say it measured nothing? The one outcome only: a genuine FAIL, a PASS, an
// advance or a held/stopped/retip shape (which clear or keep their own key) is NOT one of these.
function isInconclusive(result) {
  return Boolean(result) && result.verdict === 'INCONCLUSIVE';
}

/**
 * Record ONE INCONCLUSIVE attempt for this range and decide whether the next tick may re-run it.
 * Returns `true` when the range's `attempted` key was CLEARED (re-armed for the next tick), `false` when
 * the bound is spent (the key stays, so this process stops retrying the range). Emits ONE progress line
 * Through the loop's existing stream; never throws.
 *
 * @param {object} o
 * @param {object} o.due          the due facts (`{target, base, tip}`)
 * @param {Set<string>} o.attempted `verifier.attempted` — the per-process bound the key is removed from
 * @param {number} o.limit        the retry bound (`merge-first-tests.js#INCONCLUSIVE_LIMIT`)
 * @param {Function} [o.progress] the loop's progress writer
 * @param {string} [o.reason]     the reason word to name on the line
 * @returns {boolean} whether the range was re-armed
 */
function settleInconclusive({ due, attempted = null, limit = 1, progress = null, reason = UNMEASURED_REASON } = {}) {
  const key = attemptKey(due);
  const spent = (attempts.get(key) || 0) + 1;
  attempts.set(key, spent);
  const where = `verifier ${(due && due.target) || '?'} at ${String((due && due.tip) || '').slice(0, 12)}`;
  const say = typeof progress === 'function' ? progress : () => {};
  const clear = attempted && typeof attempted.delete === 'function';
  if (spent >= limit) {
    // The bound: leave the key in `attempted`, so this process stops re-running the range. A later
    // runner process starts from an empty map/Set and re-arms — the same lifetime `attempted` has.
    say(`${where}: INCONCLUSIVE ${spent}x (${reason}) — no test ran; retry bound (${limit}) reached, leaving the range attempted for this process`);
    return false;
  }
  if (clear) attempted.delete(key);
  say(`${where}: INCONCLUSIVE (${reason}) — no test ran; the range is NOT marked attempted and the next tick re-runs it (attempt ${spent}/${limit})`);
  return true;
}

// ── A FRESH worktree path per attempt ─────────────────────────────────────────────────────────
//
// The retry must not reuse the torn `.worktrees/land-verify-main-<tip12>` directory (the handoff deleted
// files under it). `merge-first.js` builds that path as `train.trainDirFor(trainsRoot, job.id)` — this is
// the one place the attempt number is turned into a directory, and attempt 0 is today's path byte for
// byte. The suffix keeps the `land-` basename `train.prepareTrainDir` requires.
function retryDir(baseDir, attempt = 0) {
  const n = Number.isInteger(attempt) && attempt > 0 ? attempt : 0;
  return n === 0 ? baseDir : `${baseDir}-retry${n}`;
}

module.exports = {
  UNMEASURED_REASON,
  PLANNER_REFUSAL,
  PLANNER_MODULE_ERROR,
  REQUIRE_STACK_HEADER,
  plannerCouldNotPlan,
  FAILING_PHASE,
  FAIL_PHASE_ROW,
  PHASE_SUMMARY,
  phaseSummaries,
  phaseMeasuredNothing,
  worktreeBasename,
  requireStackInWorktree,
  GATE_INCONCLUSIVE_REASON,
  verdictForRun,
  attemptKey,
  attemptOf,
  resetAttempts,
  isInconclusive,
  settleInconclusive,
  retryDir,
};
