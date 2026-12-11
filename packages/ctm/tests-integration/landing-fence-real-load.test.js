'use strict';
// The load-hold PIPELINE is proved on a synthetic
// byte stream. This
// file proves the same pipeline on bytes THIS HOST just produced: the CTM runner is driven,
// pinned to ONE cpu, while K pinned spinner children contend for that SAME cpu, so the runner reaches
// its own per-file ceiling because of real CPU contention -- and its stdout+stderr are then fed,
// verbatim, through the production reader chain:
//
//   runner bytes -> failureIdentity.identitiesFromLog              (CEILING_KILL_RE sets loadAttributed)
//                -> mergeFirst.fenceDecision / fenceHoldReason      ('hold_load' / 'load_attributed')
//                -> mergeFirst.noteFenceObservation -> statusReport/statusLines
//
// Nothing here loads the whole host: only the chosen cpu id is ever used by the spinners, each spinner
// carries a hard self-deadline in its own body (the spinner self-deadline, sized to outlive the longest
// contended run), and every child is killed in `finally` and again in `after()`. The whole file is one
// calibration (~1 s) + one clean run + one no-op startup run + one killed kill-calibration run + a
// contended run bounded by runnerSpawnGuardMs (derived; see below) + the control run: ~2.5-4
// minutes on a host at load1 ~60-100 -- much of it the launcher's own bounded 120 s starved wait inside
// the contended run -- but its worst case (a clean run pinned to a starved core, paid out of the
// floor-sized allowance runBudgetMs gives it) still passes the 300 s integration tier, so
// tools/lib-test-env.js PER_FILE_TIMEOUT_MS keeps giving this file 600 s.
//
// The contended budget is DERIVED from the CONTENTION THIS FILE PINS, never from a wall time measured
// somewhere else in time. Pinning N spinners to the probe's own cpu puts N+1 runnable tasks on it, so
// the probe pays its own ~PROBE_CPU_TARGET_MS of CPU (calibrated in CPU TIME, load-independent) at a
// wall of AT LEAST (N+1)x that, whatever the host is doing; the per-file budget is a THIRD of that
// floor (see contendedBudgetMs). The kill is therefore caused by the pinned spinners, and by nothing
// the host may do to the share between one measurement and the next.
//
// THE PREMISE, AND WHY IT MOVED. "3x uncontended" only separates clean from contended if
// the contention really is several times the host's own claim on the pinned core. The first version
// got that wrong twice: it calibrated the probe with `process.hrtime` (WALL time) on a cpu the host's
// own processes also run on, and it held the spinner count fixed at 8. A wall-clock calibration does
// not measure "the loop costs X"; it measures the SHARE that core gives us, so under load the probe
// came out well under PROBE_CPU_TARGET_MS of CPU and node's own startup dominated the run. And with
// the fixed count, H other runnable host tasks per core leave a contended/clean wall ratio of about
// (8+1+H')/(1+H) -- which falls toward the 3x budget as H grows (H=2 gives ~3.7, H=3 gives ~3.0).
// MEASURED: under load the contended/clean ratio fell under the 3x budget, so the file failed. The
// fix is to stop assuming an idle core:
//   (a) calibrate on CPU TIME (`process.cpuUsage`, user+system), so the probe is ~PROBE_CPU_TARGET_MS
//       of CPU on any host, at any load;
//   (b) have the generated probe time its own loop both ways and write { cpuMs, wallMs } to a sidecar
//       file that the CLEAN run names through an env var -- cpuMs/wallMs IS this host's share of the
//       pinned core (1/(1+H)), clamped to [0.05, 1];
//   (c) size the contention from that same share: N = clamp(ceil(8 / share), 8, 192) spinners. No
//       retries, no bigger magic budget, no skip-under-load.
// The spinners still never touch another core, still carry their own self-deadline, and are still
// killed in `finally` and again in `after()`.
//
// AND WHY THE BUDGET DOES NOT READ THAT SHARE BACK. Sizing the BUDGET
// from the clean run's wall is the same stale-instant mistake one level down: the clean run is itself
// pinned, so a host spike inflates it. On a spiking host the clean run can measure a very small
// share and a very long wall time, so `3 x cleanRunMs` would arm an enormous ceiling and spinner
// count; the spike then passes, the probe finishes well inside that ceiling, and the "ceiling
// kill must be a FAIL" precondition sees runner exit 0. The budget is now a fraction of the contention
// floor the spinners GUARANTEE (N+1 tasks on one core), which no host-load swing can loosen -- see
// contendedBudgetMs. The share still sizes N (how much contention is honest for THIS host); it no
// longer silences the kill.
//
// One more premise falls with the same reasoning: a contended run is not just "the run". Pinning the
// runner's core is exactly what makes the launcher classify the killed probe STARVED, and the launcher
// then waits (bounded by its own DEFAULT_STARVED_RERUN_WAIT_MS, 120 s) for the host to go idle before
// running the isolated rerun. A spawn guard sized to the run alone therefore kills the measurement on
// the loaded host this file exists for -- on a heavily loaded host, a guard sized to the run alone
// failed the first attempt with `spawnSync taskset ETIMEDOUT`, and a `wait + 2 x
// budget + 60 s` guard failed the same way. The residual term was the flat
// slack: the runner's own startup is pinned to the saturated core too, so it inflates with the SAME
// contention. That term is now MEASURED (a no-op run of the same tree) instead of assumed, and the guard
// itself is one derived helper used by every run in the file. See runnerSpawnGuardMs.
//
// AND THE SECOND MISSING TERM. Even with the pinned-startup term
// measured, the guard was still ~0.2-0.85 s short: `budget + 250` is where the launcher ARMS its
// per-attempt ceiling, not where a killed attempt ENDS -- the report grace and TERM/KILL that follow it
// are real per-attempt wall time the `+250` does not cover, and the contended run makes two of them.
// It is a launcher-side constant (~1.6 s), NOT a contention term (measured identical with 32 spinners
// pinned to the runner's core), so it is MEASURED here by one extra killed probe run in before() --
// see KILL_PROBE_BUDGET_MS / killProbeSource / measuredKillOvershootMs.
//
// EVERY RUN'S SPAWN GUARD IS NOW DERIVED. The clean measurement was the last
// run still guarded by a flat constant -- a 60 s per-file ceiling plus 20 s of spawn slack -- and on a
// host at load1 ~100 it hit `spawnSync taskset ETIMEDOUT` at that bound while doing nothing wrong
// (measured total 105 208
// ms: the probe was killed at its 60 s ceiling, the launcher classified it starved and began its
// up-to-120 s idle wait, and the 80 s guard expired while it waited). Its per-file allowance is now
// derived from what the run must do -- PROBE_CPU_TARGET_MS of CPU, paid at the worst share this file
// tolerates (see runBudgetMs) -- and its guard is the same runnerSpawnGuardMs the contended run uses.
// The startup run, the kill-probe run and the control run shared that constant too; they are all derived
// now. The three runs that PRECEDE the measurements (clean, startup, kill) bound their unmeasured starts
// and the unmeasured launcher kill cost by one calibration-derived proxy (pinnedTreeProxyMs); the
// contended and control runs use the measurements.
//
// Runner path: the run keeps the PRODUCTION default of one isolated rerun after a
// failed first attempt (CTM_TEST_RERUN_FAILED_ONCE is left alone), so whichever path the runner really
// takes is the one asserted. The adapter's starved->PASS conversion fires only for a row whose verdict
// is FLAKY, i.e. only when the isolated rerun PASSES; the spinners hold the pinned cpu across the whole
// contended run -- both attempts AND the launcher's starved wait in between, which is why their
// self-deadline is sized from runnerSpawnGuardMs -- so both attempts are killed and the
// deciding row is the FAIL row. The test also asserts that no "STARVED (passed on isolated rerun ...)"
// row appeared -- if the mechanism ever changed to swallow this kill, that assertion is where it shows
// up, and a spinner that died of its own deadline before the rerun is exactly how it would show up.
//
// Tier: integration (real child processes, a real test runner, real contention).

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const failureIdentity = require('../lib/landing/failure-identity');
const mergeFirst = require('../lib/landing/merge-first');
const fenceStatus = require('../lib/landing/fence-status');
const { loadTargetLandingConfig } = require('../lib/landing/config');
const { waitFor } = require('../../../tools/wait-for');
const { createWorldRegistry } = require('../tests/helpers/landing-world');

const ROOT = path.resolve(__dirname, '..');
// The CTM project's own launcher, resolved as a MODULE (layout-literal-lint: a test never spells the
// bin directory; the OSS export rewrites module specifiers, so this stays the right file after
// `packages/ctm/` moves to `packages/ctm/`).
const RUNNER = require.resolve('../bin/run-test-suite.js');

// One cpu id, never the whole host: this box runs other host tasks too.
const CPU_COUNT = os.cpus().length;
const CPU_ID = CPU_COUNT > 0 ? CPU_COUNT - 1 : 0;
// The floor on the spinner count, i.e. the contention a fully idle core needs (share == 1). The test
// raises it to ceil(floor / share) when the pinned core is shared with other runnable host tasks -- see
// the header -- and caps it so a pathological share cannot spawn an unbounded process fan. The cap was
// raised once a low measured share on a many-core host demanded far more spinners than the old cap
// allowed, which left the contended/clean ratio near 3x and let the probe PASS inside its budget.
// Every spinner is still pinned to the one core and self-deadlined, so the cap only bounds the pid fan.
const SPINNER_MIN_COUNT = 8;
const SPINNER_MAX_COUNT = 192;
// The probe aims at ~1 s of CPU when it owns a core; the exact value is calibrated below, so this is a
// target to hit, not a timing any assertion depends on.
const PROBE_CPU_TARGET_MS = 1000;
const CALIBRATION_ITERS = 20_000_000;
const CALIBRATION_FLOOR_ITERS = 5_000_000;
// The most starved of the pinned core this file tolerates before it treats the host as pathological:
// 1/20 of a core. probeShare clamps to it (so the spinner count and the contention multiplier stay
// finite), and it is the worst case every run's per-file allowance is derived against -- see runBudgetMs.
const SHARE_FLOOR = 0.05;
// How many times the probe's OWN ~PROBE_CPU_TARGET_MS of CPU (calibrated in CPU TIME below, so it is the
// same amount of WORK on any host at any load) one run of the pinned tree is allowed: the probe pays it
// at a wall of PROBE_CPU_TARGET_MS / share, and the tree's own start/teardown is paid at the same share,
// so a multiple of that CPU covers both. See runBudgetMs.
const RUN_BUDGET_MULTIPLE = 3;
// The pinned tree's fixed per-run cost, as a multiple of the CALIBRATION spawn's own measured CPU (node
// start plus the calibrated loop). CPU time is load-independent, so this proxy is the same on a quiet and
// a saturated host; it is used only where a cost has not been timed yet -- the clean run, the no-op
// startup probe and the kill probe, which are (or precede) the measurements themselves -- and it also
// comfortably bounds the launcher's ~1.6 s per-attempt kill cost. See pinnedTreeProxyMs.
const RUNNER_TREE_MULTIPLE = 3;
// The fraction of the pinned contention's guaranteed floor the contended run's per-file budget may
// spend: 1/3. N pinned spinners plus the probe are N+1 runnable tasks on ONE core, so the probe's wall
// is at least (N+1) x its own CPU; a budget this far below that floor can never be met, and it is the
// pinned contention that meets it. See contendedBudgetMs.
const CONTENDED_FLOOR_DIVISOR = 3;
// tools/lib-test-env.js gives THIS file PER_FILE_TIMEOUT_MS = 600_000 (its measured run is ~280-420 s
// under load, past the 300 s integration tier). Every derived guard and every per-file allowance below
// is capped at the file budget minus the rest of the file's own work, so a too-small host reports this
// file's named failure rather than node's opaque file timeout -- the cap is a ceiling, never a slack
// term (those are measured; see runnerSpawnGuardMs). If the PER_FILE_TIMEOUT row moves, move these two
// with it.
const FILE_BUDGET_MS = 600_000;
const REST_OF_FILE_RESERVE_MS = 120_000;
// The launcher's own bounded starved-rerun wait. This is a HANG GUARD term, not a per-file budget: a
// killed run that is classified starved is one killed attempt, then the launcher's wait before the
// isolated rerun, then the rerun, also killed. THIS test guarantees the starved
// classification by construction -- N >= 8 spinners pinned to the runner's core mean the killed probe
// can never hold DEFAULT_STARVED_CPU_SHARE (25%) of its fired budget, and the very host busyness that
// stops the idle-core sample being granted is why the wait runs to its bound. tools/test-process-launcher
// .js's DEFAULT_STARVED_RERUN_WAIT_MS is 120 s and is NOT exported, and this file owns no launcher, so
// the bound is named here: if it moves there, move it here. On a heavily loaded host this test
// failed attempt 1 with `spawnSync taskset ETIMEDOUT` at the old 90 s guard.
const RUNNER_STARVED_RERUN_WAIT_MS = 120_000;
// The launcher polls its idle-core sample on a 2 s cadence and takes one 500 ms sample BEFORE the loop
// and one after the last sleep (tools/test-process-launcher.js `_waitForStarvedRerun`), so its bounded
// wait overshoots RUNNER_STARVED_RERUN_WAIT_MS by at most one poll plus one sample.
const STARVED_WAIT_OVERSHOOT_MS = 2_500;
// The launcher's own per-attempt process ceiling is `fileTimeoutMs + 250`
// (bin/run-test-suite.js: `processTimeoutMs = min(phaseTimeout, fileTimeoutMs + 250)`), the point at
// which it starts terminating the attempt.
const ATTEMPT_PROCESS_GRACE_MS = 250;
// THE TERM THIS GUARD USED TO MISS. `budget + 250` is where the launcher ARMS its ceiling, not where a
// killed attempt ENDS: on firing it still asks the child for a diagnostic report (`SIGUSR2`), waits
// out its own bounded report grace
// (tools/test-process-launcher.js `DEFAULT_REPORT_GRACE_MS` = 1_500 ms, polled every 50 ms), and only then
// TERMs/KILLs the process group. So one KILLED attempt really costs `budget + 250 + report grace +
// termination`, and the contended run makes two of them.
// MEASURED through this same pinned runner, per-attempt duration read from the
// runner's OWN receipt (`tests/.timings.json` `firstAttemptMs`), a probe guaranteed to outlive its
// ceiling:
//   budget  1000 -> attempt 2805 ms (overshoot over budget + 250: 1555 ms)
//   budget  3000 -> attempt 4817 ms (overshoot 1567 ms)
//   budget  6000 -> attempt 7828 ms (overshoot 1578 ms)
//   budget 12000 -> attempt 13845 ms (overshoot 1595 ms)
//   async-shaped probe, budget 3000 -> 4850 ms (overshoot 1600 ms)
// and with 32 spinners pinned to the runner's core (cpu/wall share ~0.03), budget 3000 -> 4845 ms
// (overshoot 1595 ms): the SAME overshoot, i.e. it is a launcher-side constant, NOT a term that scales
// with contention (the report grace is a cap, not a share). It is therefore MEASURED here -- one killed
// probe run in before() -- and never hard-coded; see measuredKillOvershootMs / killProbeSource.
// The killed calibration run's own per-file ceiling. The overshoot is budget-independent (table above),
// so this stays small; it only has to be long enough for the ceiling to fire, not to be representative.
const KILL_PROBE_BUDGET_MS = 2_000;
// How many times the calibrated ~PROBE_CPU_TARGET_MS loop one kill probe runs, so it is guaranteed to
// outlive KILL_PROBE_BUDGET_MS even on an idle core (~30 s of CPU at ~1 s per multiple): the ceiling
// always fires. If it ever did NOT, the probe would finish and before() fails with a named assertion
// rather than silently mis-measuring.
const KILL_PROBE_ITERS_MULTIPLE = 30;
// How many times ONE measured no-op run (measuredStartupMs) the contended run's non-attempt work
// costs: the runner's own start and teardown, plus the spawn/reap of both attempt children. One full
// no-op run already carries a start, one spawn/reap and a teardown, so two is the honest count; it is
// the margin over the launcher's own bounds, which are exact.
const CONTENDED_OVERHEAD_RUNS = 2;

// The number of attempts the guarded run really makes: the adapter's own rule, mirrored
// (tools/test-runner-adapter/parts/01-load-cache.js `attemptsFor`) and read from the SAME env the run is
// given (runnerEnv spreads process.env), so this term can never disagree with the run it guards.
function runnerAttempts() {
  return process.env.CTM_TEST_RERUN_FAILED_ONCE === '0' ? 1 : 2;
}

// The cpu-per-wall share of the pinned core, from a measured (cpuMs, wallMs) pair, clamped to
// [SHARE_FLOOR, 1]. 1 is an idle core; 0.5 means two runnable tasks per core, and so on. A missing or
// nonsensical pair is a premise break, not a pass -- the caller was told how to produce one, and without
// it the test would silently fall back to the fixed-count contention that made it flake under load.
function clampShare(cpuMs, wallMs, what) {
  const share = Number(cpuMs) / Number(wallMs);
  if (!Number.isFinite(share) || share <= 0) {
    throw new Error(`${what} produced no usable cpu/wall share (cpuMs ${cpuMs}, wallMs ${wallMs})`);
  }
  return Math.min(1, Math.max(SHARE_FLOOR, share));
}

// The spinner count a core with this share needs: the idle-core floor raised by 1/share, so the
// contended/clean ratio stays ~8x whatever the host load, capped so a pathological share cannot spawn
// an unbounded process fan (see SPINNER_MAX_COUNT).
function spinnerCountFor(share) {
  const s = Math.min(1, Math.max(SHARE_FLOOR, Number(share) || 0));
  return Math.min(SPINNER_MAX_COUNT, Math.max(SPINNER_MIN_COUNT, Math.ceil(SPINNER_MIN_COUNT / s)));
}

// The per-file budget a run of the pinned tree is given: what the run MUST do, paid at the worst share
// this file tolerates. The probe is PROBE_CPU_TARGET_MS of CPU, so its wall is PROBE_CPU_TARGET_MS /
// share; RUN_BUDGET_MULTIPLE covers the tree's own start/teardown at the same share and a swing between
// the measurement and the run. The share is taken as `min(measured, SHARE_FLOOR)`: a momentary lull can
// never shrink an allowance below the worst share this file tolerates, and a host MORE starved than the
// floor gets a proportionally longer one. Never a wall constant, and never `3 x the last run` (the run-10
// defect: a spike inflated the clean run, so a budget read back from it stopped separating at all).
function runBudgetMs({ share }) {
  const s = Math.min(Number(share) || SHARE_FLOOR, SHARE_FLOOR);
  return Math.min(FILE_BUDGET_MS - REST_OF_FILE_RESERVE_MS,
    Math.ceil(RUN_BUDGET_MULTIPLE * PROBE_CPU_TARGET_MS / s));
}

// The pinned tree's fixed per-run cost, in wall ms, as bounded BEFORE any run of it has been timed: the
// calibration spawn measured its own CPU time (node start plus the ~PROBE_CPU_TARGET_MS loop) under this
// same pinning, and CPU time is load-independent, so a small multiple of it is this host's fixed cost for
// the tree whatever share it is given. Used for `startupMs`, and -- being ~3 s, far above the launcher's
// ~1.6 s per-attempt kill cost -- for `killOvershootMs`, on the runs whose own cost is not measured yet.
function pinnedTreeProxyMs(calibration) {
  return Math.max(1, Math.ceil(RUNNER_TREE_MULTIPLE * calibration.cpuMs));
}

// The spawned runner's wall time, upper-bounded from the launcher's own bounds plus quantities THIS test
// measures on THIS host. A flat slack was the bug (it was sized for an IDLE host while the run is pinned
// to the SATURATED one), so every term below is either the launcher's own bound or a measurement. The
// run's wall is the sum of four bounded parts:
//   1. the launcher's own bounded idle wait between two killed attempts
//      (RUNNER_STARVED_RERUN_WAIT_MS + STARVED_WAIT_OVERSHOOT_MS); it exists only when the runner really
//      takes a second attempt (attempts > 1), because the wait fires only in the rerun branch. THIS test
//      guarantees the starved classification by construction: N >= 8 spinners pinned to the runner's
//      core mean the killed probe can never hold DEFAULT_STARVED_CPU_SHARE (25%) of its fired budget;
//   2. `attempts` killed attempts, each costing the launcher's own process ceiling
//      (budgetMs + ATTEMPT_PROCESS_GRACE_MS) PLUS the launcher's per-attempt kill cost -- the report
//      grace and TERM/KILL that follow the ceiling (killOvershootMs, MEASURED as measuredKillOvershootMs
//      for the runs that follow the kill probe; see KILL_PROBE_BUDGET_MS). `budget + 250` alone is where
//      termination BEGINS, not where it ends;
//   3. the pinned process tree's OWN fixed cost (startupMs) -- node startup, module load, TAP
//      bookkeeping, spawn/reap, teardown -- inflated by the SAME contention that starves the probe,
//      because the whole tree is pinned to the one core the spinners saturate. A core handing us `share`
//      of itself is sharing it 1/share ways and the spinners add spinnerCount more runnable tasks, so
//      every CPU-bound wall cost on that core inflates by
//      (1/share + spinnerCount) / (1/share) = 1 + spinnerCount x share;
//   4. nothing else: the tree is SIGKILLed in `finally` the moment runRunner returns and again in
//      `after()`, so the guard is never racing an orphan.
// Bounded: share is clamped to [SHARE_FLOOR, 1] and spinnerCount to SPINNER_MAX_COUNT (192), so the
// factor is at most 193 and every term is finite; and the whole sum is capped at the file's own tier
// budget (see FILE_BUDGET_MS), so this guard can never outlive the file it guards. The guard and its
// terms are printed in the run's own diagnostic line, so a failure is never anonymous. A genuinely hung
// runner is still killed by this guard (it is finite) -- see runnerSpawnFailure.
function runnerSpawnGuardMs({ budgetMs, attempts, startupMs, share, killOvershootMs }) {
  const contention = contentionFactor(share);
  const overheadMs = Math.ceil(CONTENDED_OVERHEAD_RUNS * contention * startupMs);
  const starvedWaitMs = attempts > 1 ? RUNNER_STARVED_RERUN_WAIT_MS + STARVED_WAIT_OVERSHOOT_MS : 0;
  const derived = starvedWaitMs + attempts * (budgetMs + ATTEMPT_PROCESS_GRACE_MS + killOvershootMs)
    + overheadMs;
  return Math.min(derived, FILE_BUDGET_MS - REST_OF_FILE_RESERVE_MS);
}

// The guard for a run whose own startup and launcher kill cost have NOT been timed yet (the clean run,
// the no-op startup probe and the kill probe -- the runs that are, or precede, the measurements): the
// same helper, with both unmeasured terms bounded by the calibration-derived proxy.
function premeasuredGuardMs({ budgetMs, attempts, calibration, share }) {
  const proxy = pinnedTreeProxyMs(calibration);
  return runnerSpawnGuardMs({ budgetMs, attempts, startupMs: proxy, share, killOvershootMs: proxy });
}

// The contended run's per-file ceiling: a THIRD of the wall time the pinned contention GUARANTEES the
// probe cannot beat. The probe is PROBE_CPU_TARGET_MS of CPU (calibrated in CPU TIME, load-independent);
// N pinned spinners plus the probe are N+1 runnable tasks on ONE core, so its wall is at least
// PROBE_CPU_TARGET_MS x (N+1) -- whatever share the host hands that core in the meantime. The ceiling is
// therefore always hit, and it is the PINNED CONTENTION that hits it, never a wall time measured at some
// earlier instant (the run-10 defect: `3 x cleanRunMs` armed a 199 s ceiling from a spike-inflated clean
// run, the spike passed, and the probe finished inside it).
function contendedBudgetMs({ probeCpuMs, spinnerCount }) {
  return Math.ceil((probeCpuMs * (spinnerCount + 1)) / CONTENDED_FLOOR_DIVISOR);
}

// The contention multiplier the guard uses for the pinned process tree (part 3 above), exposed so the
// test's diagnostic line and the guard can never drift apart.
function contentionFactor(share) {
  return 1 + spinnerCountFor(share) * share;
}

// A spawnSync failure with a message that names the DERIVED guard and every term it was built from, so
// an ETIMEDOUT reads as "the derived bound was exceeded", never as a bare `spawnSync taskset
// ETIMEDOUT`. A non-timeout error (or no error at all) is returned unchanged, so assert.ifError keeps
// its usual meaning. This is the path a genuinely hung runner takes.
function runnerSpawnFailure(error, terms) {
  if (!error) return null;
  if (error.code !== 'ETIMEDOUT') return error;
  return new Error(
    `the runner outran its DERIVED spawn guard of ${terms.guardMs}ms `
    + `(${terms.attempts} attempt(s) x (fileTimeoutMs ${terms.budgetMs}ms + ${ATTEMPT_PROCESS_GRACE_MS}ms `
    + `+ measured kill overshoot ${terms.killOvershootMs}ms) `
    + `+ starved wait ${RUNNER_STARVED_RERUN_WAIT_MS}ms + ${STARVED_WAIT_OVERSHOOT_MS}ms overshoot `
    + `+ ${CONTENDED_OVERHEAD_RUNS} x contention ${terms.contention.toFixed(2)} x measured startup `
    + `${terms.startupMs}ms), killed by spawnSync's timeout${error.signal ? ` (${error.signal})` : ''}. `
    + `Either the runner is genuinely hung, or the `
    + `host outran the pinned-startup cost this file measured -- rerun and read the diagnostic line.`,
  );
}
// A spinner must outlive the LONGEST contended run, not just the first attempt: that run includes the
// launcher's starved wait (up to RUNNER_STARVED_RERUN_WAIT_MS) before its isolated rerun, and a spinner
// that had already self-exited would hand that rerun an uncontended core, let the probe pass inside its
// 3x budget and make the runner print the "STARVED (passed on isolated rerun ...)" row this test
// asserts must never appear. So the bound is the spawn guard plus slack -- it is only the ORPHAN bound:
// the spinners are SIGKILLed in `finally` the moment runRunner returns, and again in `after()`.
const SPINNER_DEADLINE_SLACK_MS = 15_000;
// The generated probe writes its own loop timing here when this is set on the runner child (the clean
// run only). The name is CTM_TEST_-prefixed on purpose: that is the prefix both env plumbing layers
// keep (tools/lib-test-env.js spreads the runner's own env, and tools/test-fixture.js's allowlist keeps
// /^(?:CTM|MEMDA|MEMDA)_TEST_/), so the path survives runner -> launcher -> test process.
const PROBE_SIDECAR_ENV = 'CTM_TEST_FENCE_PROBE_TIMING_PATH';
const PROBE_SIDECAR_NAME = 'probe-loop-timing.json';

const KILL_ROW = /killed after \d+ms \(possible synchronous spin\)/;
const STARVED_PASS_ROW = /STARVED \(passed on isolated rerun/;
const VALIDATED = '0123456789ab'.padEnd(40, '0');

// The one arithmetic body every probe/calibration/spinner uses: honest CPU work, a FIXED iteration
// count (never wall-clock bounded, never a sleep, never an unbounded spin).
const ACC_DECL = 'let acc = 0;';
const accLoop = (iterations) => `for (let i = 0; i < ${iterations}; i += 1) acc = (acc + i * i) % 2147483647;`;
const accSink = "if (acc === Number.MIN_SAFE_INTEGER) process.stdout.write('');";

function probeSource(iterations) {
  return `'use strict';
// probe (generated by tests-integration/landing-fence-real-load.test.js): ~${PROBE_CPU_TARGET_MS} ms
// of CPU work -- a bounded arithmetic loop. It passes when it owns a core.
//
// The loop is timed BOTH ways -- process.cpuUsage (CPU) and process.hrtime (wall) -- and the pair is
// written to ${PROBE_SIDECAR_ENV} when this run was given one. cpuMs/wallMs is this run's SHARE of
// the pinned core (1/(1+H) for H other runnable tasks on it), which is what the test needs: a fixed
// spinner count only separates clean from contended if it knows how much of the core the host already
// holds. No path in the environment == no write, so a bare re-run of this fixture still just runs.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const ITERATIONS = ${iterations};
const SIDECAR_PATH = process.env.${PROBE_SIDECAR_ENV};
test('honest cpu work', () => {
  ${ACC_DECL}
  const cpuStarted = process.cpuUsage();
  const wallStarted = process.hrtime.bigint();
  ${accLoop('ITERATIONS')}
  const wallMs = Number(process.hrtime.bigint() - wallStarted) / 1e6;
  const cpuDelta = process.cpuUsage(cpuStarted);
  const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
  if (SIDECAR_PATH) fs.writeFileSync(SIDECAR_PATH, JSON.stringify({ cpuMs, wallMs }));
  ${accSink}
  assert.ok(acc >= 0);
});
`;
}

function controlSource() {
  return `'use strict';
// control probe: a genuine red, no CPU work at all -- this must never be read as host load.
const { test } = require('node:test');
const assert = require('node:assert');
test('a genuine red', () => {
  assert.strictEqual(1, 2);
});
`;
}

// The startup probe: the SAME pinned process tree, with no loop and no contention of its own. One run
// of it through the real runner is how before() measures this host's fixed cost for that tree (node
// startup, module load, TAP bookkeeping, spawn/reap, teardown) -- the slack term runnerSpawnGuardMs
// consumes (MEASURED here for the contended run; bounded by pinnedTreeProxyMs for the runs before it).
// It passes by construction.
function startupSource() {
  return `'use strict';
// startup probe (generated by tests-integration/landing-fence-real-load.test.js): no loop, no
// assertion work -- this file exists only to be a real runner run of the pinned tree.
const { test } = require('node:test');
const assert = require('node:assert');
test('no-op', () => {
  assert.ok(true);
});
`;
}

// The kill probe: the SAME pinned process tree running the same shared loop for far longer than any
// per-file ceiling this file gives it, so the launcher's ceiling ALWAYS fires and the run is always one
// killed attempt. One run of it through the real runner is how before() measures the launcher's real
// per-attempt kill cost -- ceiling + report grace + termination -- which `budget + 250` alone
// under-counts by ~1.6 s (see KILL_PROBE_BUDGET_MS). It is run with one attempt only (the caller passes
// CTM_TEST_RERUN_FAILED_ONCE=0), so a starved classification cannot add a 120 s wait to the
// measurement; the probe burns its pinned core, so it would not be starved anyway.
function killProbeSource(iterations) {
  return `'use strict';
// kill probe (generated by tests-integration/landing-fence-real-load.test.js): a loop that
// outlives any ceiling this file sets, so the run is always a real KILLED attempt.
const { test } = require('node:test');
const assert = require('node:assert');
const ITERATIONS = ${iterations};
test('outlives any ceiling this file sets', () => {
  ${ACC_DECL}
  ${accLoop('ITERATIONS')}
  ${accSink}
  assert.ok(acc >= 0);
});
`;
}

function spinnerSource(selfDeadlineMs) {
  return `'use strict';
// spinner: contends for ONE pinned cpu and exits by itself at its own hard deadline.
const until = Date.now() + ${selfDeadlineMs};
${ACC_DECL}
while (Date.now() < until) { ${accLoop(100_000)} }
${accSink}
`;
}

function tasksetAvailable() {
  if (process.platform !== 'linux') return false;
  const probe = spawnSync('taskset', ['--version'], { encoding: 'utf8' });
  return !probe.error && probe.status === 0;
}

const TASKSET_SKIP = tasksetAvailable()
  ? false
  : (process.platform !== 'linux'
    ? `the real-load test needs linux \`taskset\` to confine contention to one core (platform ${process.platform})`
    : 'the real-load test needs `taskset` on PATH to confine contention to one core');

// The inherited broker/registry variables a nested run must NOT carry. This test drives the real
// runner four times, and the adapter reads the parent registry and the slot reservation from the
// environment UNCONDITIONALLY (tools/test-runner-adapter/parts/02-read-delegated.js: `inheritedReservation`
// from CTM_TEST_SLOT_RESERVATION, and `controllerParent` from CTM_TEST_PARENT_PROCESS_REGISTRY -- the
// `delete` just above them covers only the launcher's own children, never the registry). A
// ChildProcessRegistry then publishes a `.delegates` link into every inherited registry
// (test-process-launcher.js `_publishParentLink`). The nested run's registry lives under its own
// disposable tmp run root, so the moment it exits the link dangles and the outer closure reads
// UNKNOWN -- which is how a fully green run blocks a deflake campaign with "snapshot source drift
// after run 1". Same failure, same in-test fix as tests-integration/test-impact-graph.test.js.
//
// Deliberately dropped rather than re-pointed: this run is a `--no-broker` meta-run whose subject is
// the runner's own ceiling/envelope behaviour, so it admits against nothing and needs no inherited
// broker world. CTM_TEST_BROKER_DIR in particular is NOT re-pointed at a fixture dir, because on this
// path nothing reads it: with `--no-broker` the adapter's brokerContext is null, so the registry lands
// under os.tmpdir() whatever that variable says, and inventing a fixture dir would only add a variable
// the run never consults (the precedent re-pointed it because its Memda routes do not pass
// --no-broker and DO admit against a broker).
const INHERITED_BROKER_ENV = [
  'CTM_TEST_PARENT_PROCESS_REGISTRY',
  'CTM_TEST_SLOT_RESERVATION',
  'CTM_TEST_BROKER_CONTEXT',
  'CTM_TEST_BROKER_PROTOCOL_VERSION',
];

// A child environment with node's own test-runner recursion guard stripped: this file runs UNDER
// `node --test`, and a leaked NODE_TEST_CONTEXT makes the runner's grandchildren silently run nothing.
function runnerEnv(extra) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  for (const key of INHERITED_BROKER_ENV) delete env[key];
  return env;
}

// How many CLOCK TICKS of cpu the child has consumed so far -- utime + stime, fields 14 and 15 of
// /proc/<pid>/stat, counted after the LAST ')' because `comm` may itself contain spaces and parens. 0
// when the child is gone or unreadable, so a poller reads "not on cpu yet" and "already exited" the
// same way (never a verdict on its own, just "keep waiting").
function spinnerCpuTicks(child) {
  try {
    const stat = fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(fields[11]) + Number(fields[12]);
  } catch {
    return 0; // expected: the child already exited, or /proc is not readable (the test skips without linux taskset)
  }
}

// What the runner prints for a file: its path RELATIVE to the project root, with `/`-normalized
// separators (tools/test-process-launcher.js relativeFile). A fixture under TMPDIR therefore appears as
// `../../…`, never as the absolute path, so an assertion has to name the relative form.
function runnerRel(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

// How many iterations of the shared loop are ~PROBE_CPU_TARGET_MS of CPU on `cpu`, AND this host's
// cpu-per-wall share of that cpu -- from ONE spawn. The calibration process times its own loop both ways
// (process.cpuUsage and process.hrtime.bigint) and prints the pair. CPU TIME is what sizes the probe, so
// it is ~1 s of WORK on any box at any load: wall time on a shared core is inflated by however little of
// that core the scheduler hands us, which would silently shrink the probe -- and, with it, this test's
// whole premise (see the header). The pair is the share every per-file allowance and every spawn guard
// below is derived from, and it is available BEFORE the first runner run.
function calibrateIterations(cpu) {
  const script = 'const c0 = process.cpuUsage();'
    + ' const w0 = process.hrtime.bigint();'
    + ` ${ACC_DECL} ${accLoop(CALIBRATION_ITERS)} ${accSink}`
    + ' const wallUs = Number(process.hrtime.bigint() - w0) / 1e3;'
    + ' const d = process.cpuUsage(c0);'
    + ' process.stdout.write(JSON.stringify({ cpuUs: d.user + d.system, wallUs }));';
  const out = spawnSync('taskset', ['-c', String(cpu), process.execPath, '-e', script], { encoding: 'utf8' });
  if (out.error || out.status !== 0) {
    throw new Error(`probe calibration failed (${out.error ? out.error.message : `exit ${out.status}`}): ${out.stderr}`);
  }
  let timing;
  try {
    timing = JSON.parse(String(out.stdout).trim());
  } catch (error) {
    throw new Error(`probe calibration produced no timing (${error.message}): ${JSON.stringify(out.stdout)}`);
  }
  const cpuUs = Number(timing.cpuUs);
  const wallUs = Number(timing.wallUs);
  if (!Number.isFinite(cpuUs) || cpuUs <= 0 || !Number.isFinite(wallUs) || wallUs <= 0) {
    throw new Error(`probe calibration produced no timing: ${JSON.stringify(out.stdout)}`);
  }
  return {
    iterations: Math.max(CALIBRATION_FLOOR_ITERS, Math.round((CALIBRATION_ITERS * PROBE_CPU_TARGET_MS * 1e3) / cpuUs)),
    cpuMs: cpuUs / 1000,
    wallMs: wallUs / 1000,
    // RAW, deliberately not clamped: spinnerCountFor clamps both ends, and runBudgetMs floors it itself,
    // because a host MORE starved than SHARE_FLOOR must get a LONGER allowance, not the floor's.
    share: cpuUs / wallUs,
  };
}

// This host's SHARE of the pinned core, from the clean run's own sidecar: cpuMs of CPU per wallMs on
// that core, clamped to [SHARE_FLOOR, 1]. A missing or nonsensical sidecar is a premise break, not a
// pass: the probe was told where to write it, and without it the contention below would silently fall
// back to the fixed-count version that made this file flake under load in the first place.
function probeShare(sidecarFile) {
  let raw;
  try {
    raw = fs.readFileSync(sidecarFile, 'utf8');
  } catch (error) {
    throw new Error(`the clean probe run wrote no timing sidecar at ${sidecarFile} (${error.message});`
      + ` ${PROBE_SIDECAR_ENV} must reach the runner's child`);
  }
  const parsed = JSON.parse(raw);
  return clampShare(parsed.cpuMs, parsed.wallMs, 'the clean probe sidecar');
}

// The 1-minute run queue, for the diagnostic line ONLY -- never for an assertion or a branch (a test
// that decides on the host's load is the flake this file exists to prevent).
function loadAverage() {
  try {
    return fs.readFileSync('/proc/loadavg', 'utf8').trim();
  } catch {
    return 'n/a'; // expected: no /proc on this platform (the test skips without linux taskset anyway)
  }
}

describe('the fence holds on a REAL ceiling kill under REAL CPU contention', { skip: TASKSET_SKIP }, () => {
  const world = createWorldRegistry();
  const { mkWorld, advanceTarget, runOk, landingDir, cleanup, killChildren } = world;

  let fixtureDir;
  let probeFile;
  let controlFile;
  let startupFile;
  let killFile;
  let calibration;
  let cleanRunMs;
  let measuredIterations;
  let calibrationShare;
  let measuredShare;
  let measuredStartupMs;
  let measuredKillOvershootMs;
  let spinnerCount;
  let spinners = [];
  let restoreFlags = null;

  const scratch = (name) => path.join(fixtureDir, name);

  function runRunner(files, { budget, spawnTimeoutMs, sidecarFile, extraEnv }) {
    return spawnSync('taskset', ['-c', String(CPU_ID), process.execPath, RUNNER, '--no-broker', '--no-cache', ...files], {
      cwd: ROOT,
      encoding: 'utf8',
      env: runnerEnv({
        CTM_TEST_FILE_TIMEOUT_MS: String(budget),
        // Where the probe writes its own { cpuMs, wallMs } for the loop. Only the clean measurement
        // sets it; the contended run is never read back (and would just overwrite it).
        ...(sidecarFile ? { [PROBE_SIDECAR_ENV]: sidecarFile } : {}),
        // Every durable artifact the runner writes goes to the fixture dir: no in-tree writes,
        // and no interference with the machine-level flake store.
        CTM_TEST_FLAKY_LEDGER_PATH: scratch('flake-events.jsonl'),
        CTM_TEST_RESULT_PATH: scratch('results.json'),
        CTM_TEST_TIMING_PATH: scratch('timings.json'),
        CTM_TEST_QUARANTINE_STREAKS_PATH: scratch('quarantine-streaks.json'),
        // Run-specific overrides (today: the kill calibration's single attempt), applied LAST so a
        // caller can override anything above -- including the artifacts -- without a second code path.
        ...(extraEnv || {}),
      }),
      timeout: spawnTimeoutMs,
    });
  }

  function startSpinners(selfDeadlineMs) {
    spinners = [];
    for (let i = 0; i < spinnerCount; i += 1) {
      spinners.push(spawn('taskset', ['-c', String(CPU_ID), process.execPath, '-e', spinnerSource(selfDeadlineMs)], { stdio: 'ignore' }));
    }
  }

  function stopSpinners() {
    for (const child of spinners) {
      try { child.kill('SIGKILL'); } catch { /* expected: an already-exited spinner is nothing to kill */ }
    }
    spinners = [];
  }

  // Flags are set in `before()` and restored in `after()`, never at module scope.
  before(() => {
    restoreFlags = {};
    for (const name of ['LAND_LOAD_ATTRIBUTED', 'LAND_NO_NEW_FAILURES']) {
      restoreFlags[name] = process.env[name];
      process.env[name] = '1';
    }

    // The temp ROOT itself may not exist yet (a harness can point TMPDIR at a per-worker dir it has
    // not created); the hygiene rules are about where fixtures GO, not about the root being pre-made.
    fs.mkdirSync(os.tmpdir(), { recursive: true });
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fence-real-load-'));
    probeFile = scratch('ac6c-honest-cpu.probe.test.js');
    controlFile = scratch('ac6c-genuine-red.probe.test.js');
    startupFile = scratch('ac6c-startup.probe.test.js');
    fs.writeFileSync(controlFile, controlSource());
    fs.writeFileSync(startupFile, startupSource());

    // 1. Calibrate: ~PROBE_CPU_TARGET_MS of CPU of the shared loop on THIS cpu, AND this host's share of
    //    that cpu, from the same spawn. The CPU time sizes the probe (so it is ~1 s of WORK here whatever
    //    the load); the share is what every per-file allowance and every spawn guard below is derived
    //    from, and it exists BEFORE the first runner run -- see runBudgetMs / runnerSpawnGuardMs.
    calibration = calibrateIterations(CPU_ID);
    measuredIterations = calibration.iterations;
    calibrationShare = calibration.share;
    fs.writeFileSync(probeFile, probeSource(measuredIterations));

    // 2. Measure the probe UNCONTENDED, on the same pinned cpu, through the real runner: it must pass,
    //    and the { cpuMs, wallMs } it writes says how much of that core this host is really handing a
    //    runnable process right now -- the load factor the contention is sized from. Its per-file
    //    allowance is DERIVED from what it must do (runBudgetMs), never `3 x its own wall`: at this point
    //    no run of the tree has been timed, so both its guard's unmeasured terms are the
    //    calibration-derived proxy (premeasuredGuardMs).
    const cleanBudgetMs = runBudgetMs({ share: calibrationShare });
    const cleanGuardMs = premeasuredGuardMs({
      budgetMs: cleanBudgetMs, attempts: runnerAttempts(), calibration, share: calibrationShare,
    });
    const startedAt = Date.now();
    const clean = runRunner([probeFile], {
      budget: cleanBudgetMs,
      spawnTimeoutMs: cleanGuardMs,
      sidecarFile: scratch(PROBE_SIDECAR_NAME),
    });
    cleanRunMs = Date.now() - startedAt;
    assert.ifError(runnerSpawnFailure(clean.error, {
      guardMs: cleanGuardMs, attempts: runnerAttempts(), budgetMs: cleanBudgetMs,
      startupMs: pinnedTreeProxyMs(calibration), share: calibrationShare,
      killOvershootMs: pinnedTreeProxyMs(calibration),
    }));
    assert.strictEqual(clean.status, 0, `the probe must PASS on an uncontended cpu:\n${clean.stdout}\n${clean.stderr}`);
    measuredShare = probeShare(scratch(PROBE_SIDECAR_NAME));
    // 3. Size the contention from that share: a core that gives us 1/(1+H) of itself needs ~(1+H)x the
    //    spinners so the probe's own cpu is spread N+1 ways, which is what the contended budget below
    //    divides (the failure this file was rewritten for). Capped, and never below the idle-core floor.
    spinnerCount = spinnerCountFor(measuredShare);

    // 4. Measure the pinned tree's OWN fixed cost, on the same cpu and right after the clean run so
    //    both see the same host: a no-op probe has no loop of its own, so its wall time through the
    //    same real runner IS this host's startup+teardown cost for the tree the contended run pins.
    //    runnerSpawnGuardMs scales this by the contention the spinners add -- the slack term is derived
    //    from a measurement on THIS host, never a constant sized for an idle one.
    const startupStartedAt = Date.now();
    const startupBudgetMs = runBudgetMs({ share: measuredShare });
    const startupGuardMs = premeasuredGuardMs({
      budgetMs: startupBudgetMs, attempts: runnerAttempts(), calibration, share: measuredShare,
    });
    const startup = runRunner([startupFile], {
      budget: startupBudgetMs,
      spawnTimeoutMs: startupGuardMs,
    });
    measuredStartupMs = Math.max(1, Date.now() - startupStartedAt);
    assert.ifError(runnerSpawnFailure(startup.error, {
      guardMs: startupGuardMs, attempts: runnerAttempts(), budgetMs: startupBudgetMs,
      startupMs: pinnedTreeProxyMs(calibration), share: measuredShare,
      killOvershootMs: pinnedTreeProxyMs(calibration),
    }));
    assert.strictEqual(startup.status, 0, `the no-op startup probe must PASS on an uncontended cpu:\n${startup.stdout}\n${startup.stderr}`);

    // 5. Measure the launcher's real per-attempt KILL cost: a probe whose loop outlives
    //    KILL_PROBE_BUDGET_MS by construction is killed at that ceiling, so its run IS one killed
    //    attempt. Subtract the no-op run's whole wall (the same start + one attempt + teardown) and the
    //    ceiling itself and what is left is the launcher's per-attempt overshoot beyond `budget + 250`:
    //    the report grace and TERM/KILL that `ATTEMPT_PROCESS_GRACE_MS` does not cover, the exact term
    //    every guard below was short by (see KILL_PROBE_BUDGET_MS for the measurements). One attempt
    //    only (CTM_TEST_RERUN_FAILED_ONCE=0) so a starved classification cannot add a 120 s wait here.
    killFile = scratch('ac6c-kill.probe.test.js');
    fs.writeFileSync(killFile, killProbeSource(Math.max(CALIBRATION_FLOOR_ITERS, measuredIterations * KILL_PROBE_ITERS_MULTIPLE)));
    const killGuardMs = premeasuredGuardMs({
      budgetMs: KILL_PROBE_BUDGET_MS, attempts: 1, calibration, share: measuredShare,
    });
    const killStartedAt = Date.now();
    const killRun = runRunner([killFile], {
      budget: KILL_PROBE_BUDGET_MS,
      spawnTimeoutMs: killGuardMs,
      extraEnv: { CTM_TEST_RERUN_FAILED_ONCE: '0' },
    });
    const killRunWallMs = Date.now() - killStartedAt;
    assert.ifError(runnerSpawnFailure(killRun.error, {
      guardMs: killGuardMs, attempts: 1, budgetMs: KILL_PROBE_BUDGET_MS,
      startupMs: pinnedTreeProxyMs(calibration), share: measuredShare,
      killOvershootMs: pinnedTreeProxyMs(calibration),
    }));
    assert.strictEqual(killRun.status, 1,
      `the kill probe must be KILLED at its ${KILL_PROBE_BUDGET_MS} ms ceiling (a FAIL), not pass -- if it`
      + ` passed, its loop did not outlive the ceiling and this measurement is meaningless:\n`
      + `${killRun.stdout}\n${killRun.stderr}`);
    const killOvershoot = killRunWallMs - measuredStartupMs - KILL_PROBE_BUDGET_MS;
    if (!Number.isFinite(killOvershoot) || killOvershoot <= 0) {
      throw new Error(`the kill probe measured no launcher kill overshoot (kill ${killRunWallMs} ms -`
        + ` startup ${measuredStartupMs} ms - ceiling ${KILL_PROBE_BUDGET_MS} ms = ${killOvershoot});`
        + ` a killed attempt must cost MORE than the no-op run plus its ceiling`);
    }
    measuredKillOvershootMs = killOvershoot;
  });

  after(async () => {
    stopSpinners();
    await killChildren();
    await cleanup();
    if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
    if (restoreFlags) {
      for (const [name, value] of Object.entries(restoreFlags)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test('the real runner hits its per-file ceiling on the probe, and the bytes decide hold_load', async (t) => {
    const attempts = runnerAttempts();
    const contention = contentionFactor(measuredShare);
    // The contended ceiling is a third of the wall the PINNED CONTENTION guarantees the probe cannot
    // beat, so the kill is caused by the spinners this test pinned and by nothing the host may do to the
    // share between one measurement and the next -- see contendedBudgetMs.
    const contendedBudget = contendedBudgetMs({ probeCpuMs: PROBE_CPU_TARGET_MS, spinnerCount });
    const contendedTimeoutMs = runnerSpawnGuardMs({
      budgetMs: contendedBudget, attempts, startupMs: measuredStartupMs, share: measuredShare,
      killOvershootMs: measuredKillOvershootMs,
    });
    startSpinners(contendedTimeoutMs + SPINNER_DEADLINE_SLACK_MS);
    // Wait on the REAL condition -- every spinner has actually been given cpu time on the pinned core --
    // rather than sleeping a fixed interval and hoping. No explicit deadline:
    // waitFor's own hang guard (tools/wait-for.js) names the failure if this never happens.
    await waitFor(
      () => spinners.every((child) => spinnerCpuTicks(child) > 0),
      { label: `all ${spinnerCount} spinners have consumed cpu time on core ${CPU_ID}` },
    );

    let run;
    try {
      run = runRunner([probeFile], { budget: contendedBudget, spawnTimeoutMs: contendedTimeoutMs });
    } finally {
      stopSpinners();
    }

    // A guarded run that overran says WHICH derived term it blew, never a bare ETIMEDOUT.
    assert.ifError(runnerSpawnFailure(run.error, {
      guardMs: contendedTimeoutMs, attempts, budgetMs: contendedBudget, startupMs: measuredStartupMs, contention,
      killOvershootMs: measuredKillOvershootMs,
    }));
    const logText = `${run.stdout || ''}${run.stderr || ''}`;
    t.diagnostic(`probe ${measuredIterations} iterations = ~${PROBE_CPU_TARGET_MS} ms of CPU; uncontended wall `
      + `${cleanRunMs} ms; cpu/wall share ${calibrationShare.toFixed(3)} (calibration) / `
      + `${measuredShare.toFixed(3)} (clean sidecar) -> ${spinnerCount} of max ${SPINNER_MAX_COUNT} spinners `
      + `pinned to cpu ${CPU_ID} of ${CPU_COUNT}, loadavg ${loadAverage()}`);
    t.diagnostic(`contended per-file budget ${contendedBudget} ms = ceil(${PROBE_CPU_TARGET_MS} ms of probe CPU `
      + `x (${spinnerCount} + 1) runnable tasks / ${CONTENDED_FLOOR_DIVISOR}): the probe cannot finish inside it `
      + `while ${spinnerCount} pinned spinners share its core, whatever the host is doing`);
    t.diagnostic(`derived spawn guard ${contendedTimeoutMs} ms (ceiling ${FILE_BUDGET_MS - REST_OF_FILE_RESERVE_MS}) `
      + `= ${RUNNER_STARVED_RERUN_WAIT_MS} starved wait + ${STARVED_WAIT_OVERSHOOT_MS} overshoot `
      + `+ ${attempts} x (${contendedBudget} budget + ${ATTEMPT_PROCESS_GRACE_MS} grace `
      + `+ ${measuredKillOvershootMs} ms measured kill overshoot) `
      + `+ ${CONTENDED_OVERHEAD_RUNS} x ${contention.toFixed(2)} contention x ${measuredStartupMs} ms measured startup`);
    t.diagnostic(`runner exit ${run.status}`);
    t.diagnostic(`runner bytes:\n${logText}`);

    assert.strictEqual(run.status, 1, 'the ceiling kill must be a FAIL, not a pass');
    assert.ok(KILL_ROW.test(logText), `the real ceiling-kill row must be in the run's own bytes:\n${logText}`);
    assert.ok(logText.includes(runnerRel(probeFile)), `the row must name the probe file:\n${logText}`);
    // The starved->PASS conversion needs the isolated rerun to PASS; the spinners hold the pinned cpu,
    // so it cannot -- if a STARVED pass ever appeared here the kill was swallowed, and that is the
    // finding, not something to retry past.
    assert.ok(!STARVED_PASS_ROW.test(logText), `a starved pass must not swallow the kill:\n${logText}`);

    // --- the production reader chain, on the freshly generated bytes -------------------------------
    const { identities } = failureIdentity.identitiesFromLog(logText);
    const row = identities.find((identity) => identity.key.endsWith(path.basename(probeFile)));
    assert.ok(row, `the run's own bytes must name the probe as an identity: ${JSON.stringify(identities)}`);
    assert.strictEqual(row.loadAttributed, true, 'the ceiling-kill form is the load attribution');
    assert.match(row.reason, KILL_ROW, "the identity keeps the runner's reason text, verbatim");

    // The triage outcome the verifier would pass: the probe is not on the validated base, so the base
    // rerun cannot reproduce the kill as a genuine red -- `newIdentities` is the empty set (
    // "T's log minus what V already reproduces"). `[]` is what `classifiedNewIdentities` yields for a
    // file that does not fail on the base; the load branch is decided BEFORE it regardless.
    const withBaseGreen = { verdict: 'FAIL', identities, newIdentities: [], validated: VALIDATED };
    assert.strictEqual(mergeFirst.fenceDecision(withBaseGreen), 'hold_load', 'a load-attributed identity never advances');
    assert.strictEqual(mergeFirst.fenceHoldReason(withBaseGreen), 'load_attributed');
    // ...and no configuration of the classification turns the ceiling kill into an advance.
    for (const newIdentities of [null, [], [row]]) {
      const decision = mergeFirst.fenceDecision({ verdict: 'FAIL', identities, newIdentities, validated: VALIDATED });
      assert.notStrictEqual(decision, 'advance', JSON.stringify({ newIdentities }));
      assert.notStrictEqual(decision, 'advance_no_new', JSON.stringify({ newIdentities }));
    }

    // --- what `land status` prints back -----------------------------------------------------------
    const mkWorldResult = mkWorld();
    const root = landingDir(mkWorldResult);
    runOk(mkWorldResult.repo, ['update-ref', 'refs/landing/validated/main', mkWorldResult.base]);
    const tip = advanceTarget(mkWorldResult, 'moved.txt', 'moved\n', 'main: a landed commit');
    const keys = identities.map(failureIdentity.identityKey);
    const loadKeys = identities.filter((identity) => identity.loadAttributed).map(failureIdentity.identityKey);
    const jobId = mergeFirst.verifierJobId('main', tip);
    const observed = mergeFirst.noteFenceObservation(root, {
      validated: mkWorldResult.base, tip, verdict: 'FAIL', identities: keys, advanced: false,
      holdReason: 'load_attributed', holdJobId: jobId, holdIdentities: loadKeys,
    });
    assert.strictEqual(observed.holdReason, 'load_attributed');
    assert.ok(loadKeys.length > 0, 'the probe is the actionable identity');
    assert.ok(loadKeys.some((key) => key.includes(path.basename(probeFile))), JSON.stringify(loadKeys));

    const report = mergeFirst.statusReport({ workdir: mkWorldResult.repo, root, config: loadTargetLandingConfig(mkWorldResult.repo) });
    assert.strictEqual(report.payload.fenceHold.reason, 'load_attributed');
    const holdLine = report.lines.find((line) => line.startsWith('fence hold: '));
    assert.ok(holdLine, `expected a hold line, got ${JSON.stringify(report.lines)}`);
    assert.match(holdLine, /^fence hold: load_attributed \(job verify-main-/);
    assert.ok(holdLine.includes(path.basename(probeFile)), `the hold line names the probe: ${holdLine}`);
    // The pure printer produces the same lines for the same observation -- `statusReport` hands
    // `statusLines` the summary (whose field is `validated`), so feed the payload back the same way.
    assert.deepStrictEqual(
      fenceStatus.statusLines({ ...report.payload, validated: report.payload.sha }),
      report.lines,
    );
    t.diagnostic(`status lines: ${JSON.stringify(report.lines)}`);
  });

  test('control — a genuine assert.strictEqual red is never load-attributed (same harness, no spinners)', (t) => {
    // Same derived per-file allowance and the same derived guard as every other run; by now both the
    // pinned tree's startup and the launcher's kill cost are MEASURED, so no term here is a proxy.
    const controlBudgetMs = runBudgetMs({ share: measuredShare });
    const controlGuardMs = runnerSpawnGuardMs({
      budgetMs: controlBudgetMs, attempts: runnerAttempts(), startupMs: measuredStartupMs,
      share: measuredShare, killOvershootMs: measuredKillOvershootMs,
    });
    const run = runRunner([controlFile], { budget: controlBudgetMs, spawnTimeoutMs: controlGuardMs });
    assert.ifError(runnerSpawnFailure(run.error, {
      guardMs: controlGuardMs, attempts: runnerAttempts(), budgetMs: controlBudgetMs,
      startupMs: measuredStartupMs, share: measuredShare, killOvershootMs: measuredKillOvershootMs,
    }));
    const logText = `${run.stdout || ''}${run.stderr || ''}`;
    t.diagnostic(`control runner exit ${run.status}\n${logText}`);

    assert.strictEqual(run.status, 1, 'a genuine red is a FAIL');
    assert.ok(logText.includes(runnerRel(controlFile)), `the row must name the control file:\n${logText}`);
    assert.ok(!KILL_ROW.test(logText), `a genuine red is not a ceiling kill:\n${logText}`);

    const { identities } = failureIdentity.identitiesFromLog(logText);
    const row = identities.find((identity) => identity.key.endsWith(path.basename(controlFile)));
    assert.ok(row, `the run's own bytes must name the control file: ${JSON.stringify(identities)}`);
    assert.strictEqual(row.loadAttributed, false, 'a real assertion failure is never host load');

    assert.strictEqual(mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities, newIdentities: [row], validated: VALIDATED }), 'new_failure');
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities, newIdentities: [row], validated: VALIDATED }), 'hold');
    // ...and a FAIL that names nothing at all is still the old `hold`, never the new row.
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [], newIdentities: [], validated: VALIDATED }), 'hold');
  });
});
