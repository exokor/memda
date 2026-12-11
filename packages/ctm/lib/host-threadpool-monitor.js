'use strict';

// A dead
// libuv threadpool is a named, reported fact within 10s -- report-only, never
// kills/respawns/migrates anything (that is an anti-goal).
// This module is pure/injectable on purpose: every I/O primitive
// (fs.access, timers, Date.now, the async_hooks module) is a constructor
// option so a unit test can simulate a wedged threadpool without ever
// touching a real one, and the two call sites
// (workers/session-host-pool-process.js, workers/session-host-process.js)
// only need to construct + start() + feed their own `send()`.
//
// An async_hooks hook counts every init for the four threadpool-backed
// provider types (FSREQCALLBACK, FSREQPROMISE, ZLIB, GETADDRINFOREQWRAP) into
// a per-minute counter (byType/requestsPerMin), and keeps an asyncId ->
// {type, startedAt} map so oldestPendingMs is computable purely from
// injected `now()` -- no process._getActiveRequests() call anywhere, since
// the async_hooks map alone drives the decision.
//
// Only FSREQCALLBACK/FSREQPROMISE (real fs threadpool ops) may ever
// drive the 'stalled' state or oldestPendingMs. A long-lived ZLIB handle
// (a gzip stream can legitimately run for minutes) or a slow
// GETADDRINFOREQWRAP (DNS lookups can legitimately take >10s before their
// own timeout) would otherwise false-positive a healthy pool into
// 'stalled'. They are still counted in byType/requestsPerMin (rate
// metric) -- just excluded from the staleness signal.
//
// Every probeIntervalMs, fs.access(rootDir, cb) races a probeDeadlineMs
// timeout. A miss (the callback never fires before the deadline) is treated
// exactly like the async_hooks map showing a stale-tracked pending request
// older than staleRequestMs -- both flip state to 'stalled' and emit a frame
// immediately. Recovery (a later probe/tick sees neither condition) flips
// back to 'ok' and emits immediately too. Besides those edge-triggered
// frames, one periodic frame goes out every reportIntervalMs regardless of
// state, carrying this window's requestsPerMin -- this is what proves the
// counter is alive and what the main server writes as its once-a-
// minute __host__ diagnostic row; it is NOT a per-tick echo of the
// state, so a stalled pool does not spam frames between report ticks.

const fs = require('fs');
const asyncHooks = require('async_hooks');
const { getDataDir } = require('./data-dir');

const TRACKED_TYPES = ['FSREQCALLBACK', 'FSREQPROMISE', 'ZLIB', 'GETADDRINFOREQWRAP'];
const TRACKED_TYPE_SET = new Set(TRACKED_TYPES);
// Subset of TRACKED_TYPES whose age may drive the stalled decision.
const STALE_SIGNAL_TYPE_SET = new Set(['FSREQCALLBACK', 'FSREQPROMISE']);
// Cap on tracked pending entries so a genuinely wedged pool (every fs
// request inits and never destroys) can never turn
// this report-only monitor into what OOMs the host process.
const MAX_TRACKED_PENDING = 20_000;

function emptyByType() {
  const out = {};
  for (const type of TRACKED_TYPES) out[type] = 0;
  return out;
}

function createHostThreadpoolMonitor({
  rootDir = getDataDir(),
  probeIntervalMs = 5000,
  probeDeadlineMs = 3000,
  reportIntervalMs = 60000,
  staleRequestMs = 10000,
  fsAccess = fs.access,
  now = Date.now,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  onFrame = () => {},
  // The frame's per-session view. A caller-provided provider
  // (the pool wires the headless service's oldest in-flight ops here) is merged
  // into EVERY emitted frame. Report-only: a throwing provider is swallowed --
  // it can never change `state`, fail a probe, or stop a frame going out.
  extraSnapshot = () => ({}),
  // Injectable seam for unit tests only (defaults to the real module): lets a
  // test simulate a request the real threadpool would never finish (init
  // fires, `after` never does) without needing an actual stuck libuv worker.
  asyncHooksModule = asyncHooks,
} = {}) {
  let started = false;
  let state = 'ok';
  // asyncId -> { type, startedAt }. Pruned on `after`; an op the
  // threadpool never finishes simply never gets pruned, which is the signal.
  const pending = new Map();
  let windowCounts = emptyByType();
  let probeTimer = null;
  let reportTimer = null;
  let lastProbeMs = null;
  let inFlightProbeToken = 0;
  // Count of inits dropped because `pending` was already at
  // MAX_TRACKED_PENDING. Monotonic by design (simpler than resetting it when
  // pending.size dips back under the cap, and a monotonic overflow counter is
  // still an accurate "at least this many were untracked" reading for a
  // report-only diagnostic).
  let pendingUntracked = 0;

  const hook = asyncHooksModule.createHook({
    init(asyncId, type) {
      if (!TRACKED_TYPE_SET.has(type)) return;
      windowCounts[type] = (windowCounts[type] || 0) + 1;
      if (pending.size >= MAX_TRACKED_PENDING) {
        pendingUntracked += 1;
        return;
      }
      pending.set(asyncId, { type, startedAt: now() });
    },
    // observe completion with `after`, NEVER `destroy`. A `destroy` hook forces Node to
    // track every Promise instance through the garbage collector -- "Using the destroy
    // hook results in additional overhead because it enables tracking of Promise
    // instances via the garbage collector" (async_hooks). `after` runs when
    // the tracked resource's callback returns, which is exactly "this request finished",
    // and carries no per-Promise GC cost.
    //
    // Measured this on the pinned Node: `after` fires for
    // BOTH FSREQCALLBACK (fs.access cb) and FSREQPROMISE (fs.promises.access) -- it takes
    // only `asyncId`, so the type comes from the `init` map above -- and awaited
    // promises cost markedly less under {init,after} than under {init,destroy}. `after` is
    // the preferred form. A request whose `after` never fires (the planted
    // never-finishing op) stays in `pending`, so the stale-request signal is unchanged.
    after(asyncId) {
      pending.delete(asyncId);
    },
  });

  // Only FSREQCALLBACK/FSREQPROMISE ages may drive the stalled
  // decision -- a long-lived ZLIB stream or a slow DNS lookup is not a wedged
  // fs threadpool. ZLIB/GETADDRINFOREQWRAP stay in `pending`/byType for the
  // rate metric; they are simply skipped here.
  function oldestPendingMs() {
    let oldest = 0;
    const n = now();
    for (const entry of pending.values()) {
      if (!STALE_SIGNAL_TYPE_SET.has(entry.type)) continue;
      const age = n - entry.startedAt;
      if (age > oldest) oldest = age;
    }
    return oldest;
  }

  function snapshot() {
    return {
      state,
      pendingRequests: pending.size,
      pendingUntracked,
      oldestPendingMs: oldestPendingMs(),
      requestsPerMin: Object.values(windowCounts).reduce((a, b) => a + b, 0),
      byType: { ...windowCounts },
      probeMs: lastProbeMs,
    };
  }

  function emitFrame(extra = {}) {
    // A report-only extraSnapshot provider is merged shallowly into every
    // frame, but `state` is re-asserted from the monitor's own snapshot last, so
    // a provider can never change what the detector decided.
    let extraFields = {};
    try {
      extraFields = extraSnapshot() || {};
    } catch { /* expected: a report-only provider must not break the frame */ }
    const base = snapshot();
    onFrame({ ...base, ...extraFields, ...extra, state: base.state });
  }

  function resetWindow() {
    windowCounts = emptyByType();
  }

  function maybeTransition(stalledNow) {
    const newState = stalledNow ? 'stalled' : 'ok';
    if (newState === state) return;
    state = newState;
    emitFrame();
  }

  function runProbe() {
    // Stale-request check: independent of whether the probe itself
    // completes -- an op stuck since before this tick already proves the
    // pool is wedged without waiting on a fresh fs.access.
    if (oldestPendingMs() >= staleRequestMs) {
      maybeTransition(true);
    }

    const token = (inFlightProbeToken += 1);
    const startedAt = now();
    let settled = false;
    const deadline = setTimeoutFn(() => {
      if (settled || token !== inFlightProbeToken) return;
      settled = true;
      // The probe itself never called back within budget -- a miss, same as
      // a stale pending request.
      maybeTransition(true);
    }, probeDeadlineMs);
    deadline.unref?.();
    try {
      fsAccess(rootDir, () => {
        if (settled) return;
        settled = true;
        clearTimeoutFn(deadline);
        lastProbeMs = now() - startedAt;
        if (oldestPendingMs() < staleRequestMs) maybeTransition(false);
      });
    } catch (err) {
      // fsAccess threw synchronously (bad rootDir, etc.) -- treat as a miss
      // rather than letting it escape into the caller's process, but do not
      // fabricate a probeMs reading for it.
      if (!settled) {
        settled = true;
        clearTimeoutFn(deadline);
        maybeTransition(true);
      }
    }
  }

  function runReport() {
    emitFrame();
    resetWindow();
  }

  function start() {
    if (started) return;
    started = true;
    hook.enable();
    probeTimer = setIntervalFn(runProbe, probeIntervalMs);
    probeTimer.unref?.();
    reportTimer = setIntervalFn(runReport, reportIntervalMs);
    reportTimer.unref?.();
  }

  function stop() {
    if (!started) return;
    started = false;
    clearIntervalFn(probeTimer);
    clearIntervalFn(reportTimer);
    probeTimer = null;
    reportTimer = null;
    try { hook.disable(); } catch { /* expected: hook already disabled/never enabled */ }
    pending.clear();
  }

  return { start, stop, snapshot };
}

module.exports = {
  createHostThreadpoolMonitor,
  TRACKED_TYPES,
};
