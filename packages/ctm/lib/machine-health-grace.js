'use strict';

// The hub's HOST-SUSPENSION GRACE
// for the machine probe walk.
//
//   Silence origin. The walk measures silence from `max(lastSeenAt, lastResumeAt())`, so the time
//       the hub spent ASLEEP is not counted as the box being silent: after a wake a box keeps its
//       health through the first miss and only reads `unreachable` after 60 s of silence the hub
//       actually observed (UNREACHABLE_AFTER_MS itself is unchanged).
//   Per-probe discard. A PROBE that STARTED before a resume ran across the
//       suspension: its observation measured a hub that was not running, so it is dropped — no probe
//       row, no ledger row, no miss count. The discard is by detector EVIDENCE (each probe's own start
//       vs the resume stamp, asked for synchronously), never by duration: one slow probe no longer
//       voids a whole sweep (a probe dials a row's urls sequentially, so a dark box can stretch it past
//       any timeout — the live `probed: 0, elapsedMs: 13005` for hours). Only a sweep whose EVERY probe
//       was dropped writes nothing at all. `unknown != dead` applies to the OBSERVER too.
//
// The `lastSeenAt > 0` guard keeps its exact meaning: a machine the hub has never seen answer
// carries no measured silence, so its grace is not "restarted" by a resume — there was nothing to
// restart. `deps.lastResumeAt` (a function) is the test/host seam; production reads the process-wide
// detector in lib/host-suspend-watch.js.
//
// SIZE-CAP OFFSET: lib/machine-registry.js sits exactly at its 1500-line ceiling
// (lint/file-size.config.json), so its pure row coercers (`_string` / `_trimUrl` / `_hostLabel` /
// `_isPinned`) moved here VERBATIM and are required back under the SAME names — every call site in
// that file is byte-identical. Same rule and same shape as lib/machine-manifest-blocks.js: an
// over-cap file offsets in place by moving a self-contained helper out; the ceiling is never raised.

const suspendWatch = require('./host-suspend-watch');

function _string(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function _trimUrl(url) {
  return _string(url, 1000).replace(/\/+$/, '');
}

function _hostLabel(url) {
  try { return _string(new URL(url).host, 160); } catch { return _string(url, 160); }
}

// A row is pinned once something observed the box: registerMachine stamps both fields, and the probe
// loop keeps last_seen_at moving. A seeded row (enabled=0, never probed) is NOT pinned — it carries
// no evidence about which box its URL points at.
// A dead `row.pinned` field was
// dropped here — nothing ever wrote it. The picker's star is `favorite`, a machine-owned setting
// (lib/machine-self.js + the manifest), which is NOT this identity pin and never was.
function _isPinned(row = {}) {
  return Number(row.lastSeenAt || row.last_seen_at || 0) > 0;
}

/**
 * The resume stamp the walk measures against: the caller's `deps.lastResumeAt` when it injects one
 * (the unit-test seam), else this process's detector. 0 = no resume seen in this process, which is
 * exactly the earlier behaviour (see `effectiveSilentMs`).
 */
function lastResumeAtFor(deps = {}) {
  const injected = deps ? deps.lastResumeAt : null;
  if (typeof injected === 'function') return Number(injected()) || 0;
  return Number(suspendWatch.lastResumeAt()) || 0;
}

/**
 * How long this machine has been silent AS OBSERVED BY A RUNNING HUB. The earlier expression
 * (`now - lastSeenAt`) is preserved exactly for a hub that never slept — `max(lastSeenAt, 0)` is
 * `lastSeenAt` — so the equivalence holds by construction (no resume ⇒ identical behaviour).
 */
function effectiveSilentMs(machine = {}, now = 0, deps = {}) {
  const lastSeenAt = Number(machine.lastSeenAt) || 0;
  // Never seen to answer ⇒ nothing was measured, so there is no silence to age (unchanged rule).
  if (!(lastSeenAt > 0)) return 0;
  return Number(now) - Math.max(lastSeenAt, lastResumeAtFor(deps));
}

/**
 * The resume stamp ASKED FOR NOW, not the passive read `effectiveSilentMs` uses. The caller's
 * `deps.lastResumeAt` stays the test seam (unchanged meaning); production runs the detector's own gap
 * check synchronously (`suspendWatch.checkNow()`), so a wake is seen at the moment the caller asks
 * rather than up to one 2 s tick later — the race an overdue abort timer used to win.
 */
function resumeStampNow(deps = {}) {
  if (deps && typeof deps.lastResumeAt === 'function') return Number(deps.lastResumeAt()) || 0;
  return Number(suspendWatch.checkNow()) || 0;
}

/**
 * Did THIS probe's dial span a suspension? Each probe stamps its own start, so a probe that
 * began before the most recent resume carries an observation the hub cannot trust — and ONLY that
 * probe is discarded (per-target isolation; one slow probe never voids the others). No probe bound is
 * assumed anywhere: a probe that began after the resume keeps its verdict however long it took.
 */
function probeSpannedResume(deps = {}, probeStartedAt = 0) {
  return resumeStampNow(deps) > (Number(probeStartedAt) || 0);
}

/**
 * Did this sweep START before the most recent resume? Evidence only — the resume stamp is
 * compared with the sweep's start, never with a duration. The old duration branch (`endedAt - start
 * >= timeoutMs + SUSPEND_GAP_MS`) assumed no probe can outlive its timeout; a probe dials a row's
 * urls sequentially and, live, one dark box stretched every sweep past 13 s and discarded them all
 * for hours (`probed: 0`, no resume logged). The wake race that branch covered is closed by asking
 * the detector synchronously (see `resumeStampNow`).
 */
function sweepSpannedResume(deps = {}, sweepStartedAt = 0) {
  return resumeStampNow(deps) > (Number(sweepStartedAt) || 0);
}

/**
 * The verdict of a discarded sweep. No `_lastSweep` write either — the sweep made no
 * observation, so it must not replace the hub's self-suspicion verdict with a fabricated `false`.
 * The health histogram is the registry's own state list, so a reader counting states still sees
 * every key.
 */
function discardedSweepResult(plannedRestart, healthStates) {
  return {
    ok: true,
    discarded: 'suspended',
    probed: 0,
    ...plannedRestart.healthCounts(healthStates),
    hubNetworkSuspect: false,
    results: [],
  };
}

// The EMPTY-SCOPE ALARM.
// A sweep that has ENABLED rows but admits none of them into its scope probes nothing, so no probe
// failure can ever name the fault — the scope itself must (an empty discovery is its own alarm,
// the rule Prometheus's `up == 0` can never catch). The first such sweep leaves ONE diagnostic; a
// further sweep inside SCOPE_EMPTY_REPORT_MS leaves none, so a 15 s cadence costs ≤ 6 rows/h instead
// of 240, and the failure still names itself. The stamp is process state (like the registry's own
// `_lastSweep`) and is reset by the registry's test seam. The sink is OPTIONAL: a caller that never
// injected one still records the verdict, it just cannot report it.
const SCOPE_EMPTY_REPORT_MS = 600_000;
let _scopeEmptyReportedAt = 0;

/**
 * Leave one `machine-sweep-scope-empty` diagnostic (at most once per SCOPE_EMPTY_REPORT_MS) when
 * the registry has enabled rows but the sweep's scope admitted none of them. Silent when there are no
 * enabled rows at all — an empty registry is not a fault — and silent when the scope is non-empty. It
 * changes no probe behaviour: the sweep that calls it still probes nothing.
 */
function noteSweepScope(deps = {}, now = 0, enabledCount = 0, scopedCount = 0) {
  if (!(Number(enabledCount) > 0) || Number(scopedCount) !== 0) return;
  const at = Number(now) || 0;
  if (at - _scopeEmptyReportedAt < SCOPE_EMPTY_REPORT_MS) return;
  _scopeEmptyReportedAt = at;
  if (typeof deps.recordDiagnostic === 'function') deps.recordDiagnostic('machine-sweep-scope-empty', { enabled: Number(enabledCount) });
}

// The SWEEP-VERDICT LOG. Every
// sweep leaves a verdict, and every verdict other than `probed` leaves ONE log line — without
// it a sweep could go silent with ZERO log lines naming the fault, because the only alarm (the
// empty-scope diagnostic above) is an in-memory session record that never reaches a log. Rate-limited
// PER VERDICT, so the 15 s
// production cadence costs ≤ 6 lines/h per verdict instead of 240; `probed` is the normal case and
// stays silent. The stamp is process state (like `_scopeEmptyReportedAt`) and the clock is injected,
// so a suite drives the window causally without a timer. REPORT disposition: the line IS the report.
const SWEEP_LOG_INTERVAL_MS = 600_000;
const _sweepVerdictLoggedAt = new Map();

/**
 * Leave one `[machine-sweep] verdict=… elapsedMs=… enabled=… scoped=… probed=… error=…` line
 * (console.warn) for a verdict other than `probed`, at most once per SWEEP_LOG_INTERVAL_MS per
 * verdict. A missing/empty verdict (no sweep has run yet) is not news and is silent; a logging fault
 * is swallowed so the sweep loop never dies of its own instrumentation.
 */
function noteSweepVerdict(sweep, deps = {}) {
  const verdict = _string(sweep && sweep.verdict, 40);
  if (!verdict || verdict === 'probed') return;
  const now = typeof deps.now === 'function' ? Number(deps.now()) || 0 : Date.now();
  if (now - (Number(_sweepVerdictLoggedAt.get(verdict)) || 0) < SWEEP_LOG_INTERVAL_MS) return;
  _sweepVerdictLoggedAt.set(verdict, now);
  try {
    console.warn(`[machine-sweep] verdict=${verdict} elapsedMs=${Number(sweep.elapsedMs) || 0} enabled=${Number(sweep.enabled) || 0} scoped=${Number(sweep.scoped) || 0} probed=${Number(sweep.probed) || 0} error=${_string(sweep.error, 200)}`);
  } catch { /* expected: a logging fault never fails a sweep */ }
}

/** Test seam: the rate-limit stamps are module state, so a suite resets them with the registry's own. */
function _resetSweepScopeStateForTests() {
  _scopeEmptyReportedAt = 0;
  _sweepVerdictLoggedAt.clear(); // The verdict log's own per-verdict stamps are module state too
}

/**
 * A resume clears the consecutive-miss bookkeeping — every miss it swallowed was never
 * observed, so the next miss after the wake must be a first miss (keeps the previous health) rather
 * than the second (which would read `unknown`). Subscribes once, at the caller's module load, and
 * returns the unsubscribe (no caller needs it: the registry's state lives as long as the process).
 */
function onResumeClearMisses(clear) {
  if (typeof clear !== 'function') return () => {};
  return suspendWatch.onResume(() => clear());
}

module.exports = {
  _string,
  _trimUrl,
  _hostLabel,
  _isPinned,
  lastResumeAtFor,
  effectiveSilentMs,
  // The resume stamp the walk asks for synchronously, and the per-probe discard rule.
  resumeStampNow,
  probeSpannedResume,
  sweepSpannedResume,
  discardedSweepResult,
  onResumeClearMisses,
  // The empty-scope alarm and its rate limit (the registry calls `noteSweepScope` per sweep).
  SCOPE_EMPTY_REPORT_MS,
  noteSweepScope,
  // The per-verdict log line and its rate limit (the worker calls `noteSweepVerdict` once
  // per returned sweep, from both loop variants).
  SWEEP_LOG_INTERVAL_MS,
  noteSweepVerdict,
  _resetSweepScopeStateForTests,
};
