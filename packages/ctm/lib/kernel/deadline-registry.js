'use strict';

// Kernel primitive. A single shared "when things are due" host so
// scattered private setTimeout/setInterval owners (watchdogs, alarms, backoff timers) can arm a
// deadline against ONE ticking clock instead of each owning a private OS timer. Fewer live
// timer handles, one place to fake the clock in tests, one place to catch a misbehaving onFire.
//
// API (exact):
//   createDeadlineRegistry({ tickMs=1000, clock=()=>Date.now(), schedule=setInterval-like })
//   arm({ key, afterMs, onFire, rearm=false, meta })  — re-arming an existing key REPLACES it
//   disarm(key)
//   armed()   → array of { key, dueAt, meta }
//   tick(now) — exposed for tests; also what the internal interval calls
//   start()/stop()
//
// onFire exceptions are caught and reported through the error sink (disposition REPORT) —
// never thrown out of tick(), so one bad watchdog can't take down every other deadline sharing
// the registry. Reentrancy-safe: an onFire may arm/disarm any key (including its own, including
// the one currently firing) without corrupting the sweep in progress.

const { createErrorSink } = require('../error-sink');

function createDeadlineRegistry(options = {}) {
  const clock = typeof options.clock === 'function' ? options.clock : Date.now;
  const tickMs = Math.max(1, Number(options.tickMs) || 1000);
  const scheduleFn = typeof options.schedule === 'function' ? options.schedule : setInterval;
  const clearFn = typeof options.clear === 'function' ? options.clear : clearInterval;
  const errorScope = String(options.errorScope || 'kernel:deadline-registry');
  const errorSink = options.errorSink || createErrorSink({ name: 'kernel:deadline-registry' });

  const deadlines = new Map(); // key -> { dueAt, onFire, meta }
  let timerHandle = null;
  let running = false;

  function reportOnFireError(key, error) {
    try {
      errorSink.report(errorScope, error, { severity: 'warn' });
    } catch { /* expected: error-sink itself must never throw back into the tick loop */ }
  }

  function arm({ key, afterMs, onFire, rearm = false, meta } = {}) {
    const normalizedKey = String(key == null ? '' : key);
    if (!normalizedKey) throw new Error('deadline-registry.arm: key required');
    if (typeof onFire !== 'function') throw new Error('deadline-registry.arm: onFire function required');
    const exists = deadlines.has(normalizedKey);
    if (exists && !rearm) {
      // Re-arming an existing key replaces it regardless of the `rearm` flag's literal name —
      // the API contract is "re-arming an existing key replaces it". `rearm` is accepted for
      // call-site clarity/future use but does not gate the replace-on-arm behavior.
    }
    const delay = Math.max(0, Number(afterMs) || 0);
    const dueAt = clock() + delay;
    deadlines.set(normalizedKey, { dueAt, onFire, meta: meta === undefined ? null : meta });
    return normalizedKey;
  }

  function disarm(key) {
    return deadlines.delete(String(key == null ? '' : key));
  }

  function armed() {
    return [...deadlines.entries()].map(([key, row]) => ({ key, dueAt: row.dueAt, meta: row.meta }));
  }

  // Fire every deadline due at or before `now`, in ascending dueAt order (ties broken by
  // insertion/key order, i.e. Map iteration order). Snapshotting the due set BEFORE invoking any
  // onFire makes this reentrancy-safe: an onFire that arms/disarms keys (including itself, or a
  // key not-yet-visited in this sweep) mutates `deadlines` directly, but the sweep only ever
  // consults the pre-computed due list, and re-checks liveness+dueAt at fire time so a
  // disarm-during-fire or rearm-during-fire is honored instead of double/stale-firing.
  function tick(now) {
    const at = Number.isFinite(now) ? now : clock();
    const due = [];
    for (const [key, row] of deadlines) {
      if (row.dueAt <= at) due.push(key);
    }
    due.sort((a, b) => (deadlines.get(a)?.dueAt || 0) - (deadlines.get(b)?.dueAt || 0));
    for (const key of due) {
      const row = deadlines.get(key);
      if (!row || row.dueAt > at) continue; // disarmed or rearmed-later during this same sweep
      deadlines.delete(key);
      try {
        row.onFire({ key, dueAt: row.dueAt, meta: row.meta, firedAt: at });
      } catch (error) {
        reportOnFireError(key, error);
      }
    }
    return due.length;
  }

  function start() {
    if (running) return;
    running = true;
    timerHandle = scheduleFn(() => tick(clock()), tickMs);
    if (timerHandle && typeof timerHandle.unref === 'function') timerHandle.unref();
  }

  function stop() {
    if (timerHandle != null) clearFn(timerHandle);
    timerHandle = null;
    running = false;
  }

  return {
    arm,
    disarm,
    armed,
    tick,
    start,
    stop,
    get running() { return running; },
    get size() { return deadlines.size; },
  };
}

module.exports = { createDeadlineRegistry };
