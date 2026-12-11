'use strict';

// The client half. One shared "am I still needed"
// sweep tick instead of the god-function pattern _runReadinessHonestyMonitor grew into: every
// sweep concern registers a NAMED observer instead of being one more `if (...) keepRunning =
// true;` clause inline in a 260-line function nobody can safely touch in isolation.
//
// CTMSweepRegistry.register(name, { everyMs, sessionScoped, run, until })
//   - run(now) -> { keepRunning: boolean } | undefined. Returning undefined (or omitting
//     keepRunning) defaults to true — an observer that doesn't explicitly say it's done stays
//     pinned, matching the original code's fail-safe-on ("if in doubt, keep ticking") bias.
//   - everyMs: this observer's OWN cadence (default 0 = every tick). The shared tick itself
//     never exceeds tickMs (default 1000ms, same as the pre-existing setInterval); everyMs only
//     THROTTLES how often a given observer's run() actually executes on that shared tick,
//     mirroring the pre-existing `_visibleResubscribeSweepAt` 5s-throttle pattern.
//   - until(now): optional one-shot predicate. If it returns true AFTER a run, the observer is
//     unregistered automatically (its concern is done for good, not just for this tick).
//   - sessionScoped: bookkeeping-only flag surfaced in inventory() (the stated shape) — the
//     registry does not iterate sessions itself; a sessionScoped observer's own run() closure
//     is responsible for walking state.sessions.
//
// A throwing observer is reported via the caller-supplied onObserverError(name, error) hook
// (index.html wires this to the existing `client-diag` WS event, event:
// 'sweep-observer-threw') and is then unregistered — one broken observer can NEVER kill the
// shared tick for every other registered concern (this is the whole point of decomposing the
// old god-function, where one clause throwing would have taken the entire sweep down).
//
// Pure control-flow module: no window/DOM/Date.now reads except through the injected `clock`
// and `scheduleTick`/`clearScheduledTick` — testable exactly like
// public/js/state-sync-client.js.
(function initCtmSweepRegistry(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CTMSweepRegistry = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildCtmSweepRegistry() {
  const DEFAULT_TICK_MS = 1000;

  function createSweepRegistry(options = {}) {
    const tickMs = Number.isFinite(options.tickMs) && options.tickMs > 0 ? options.tickMs : DEFAULT_TICK_MS;
    const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
    const scheduleTick = typeof options.scheduleTick === 'function'
      ? options.scheduleTick
      : (fn, ms) => setInterval(fn, ms);
    const clearScheduledTick = typeof options.clearScheduledTick === 'function'
      ? options.clearScheduledTick
      : (handle) => clearInterval(handle);
    const onObserverError = typeof options.onObserverError === 'function' ? options.onObserverError : null;
    // A hidden tab must not run the sweep at all (a first-visible tick after hours hidden was
    // one runTick). Injected so the module stays DOM-free/unit-testable.
    const isDocumentHidden = typeof options.isDocumentHidden === 'function'
      ? options.isDocumentHidden
      : () => typeof document !== 'undefined' && document.hidden === true;
    // Per-observer wall time of the executed tick, surfaced to one optional consumer.
    const onTick = typeof options.onTick === 'function' ? options.onTick : null;

    const observers = new Map(); // name -> { everyMs, sessionScoped, run, until, lastRunAt, pinned }
    let timerHandle = null;

    // LoAF entry.startTime shares performance.now()'s time origin, so the wake-first-tick reporter
    // can overlap the tick window against the LoAF ring; fall back to the injected clock in hosts
    // without a Performance object.
    function perfNow() {
      if (typeof performance === 'object' && performance && typeof performance.now === 'function') {
        return performance.now();
      }
      return clock();
    }

    function emitOnTick(payload) {
      if (!onTick) return;
      try {
        onTick(payload);
      } catch {
        /* expected: a broken onTick consumer must never take the shared tick down with it */
      }
    }

    function register(name, opts) {
      if (!name || typeof name !== 'string') {
        throw new TypeError('CTMSweepRegistry.register: name must be a non-empty string');
      }
      if (!opts || typeof opts.run !== 'function') {
        throw new TypeError(`CTMSweepRegistry.register(${name}): opts.run must be a function`);
      }
      observers.set(name, {
        everyMs: Number.isFinite(opts.everyMs) && opts.everyMs > 0 ? opts.everyMs : 0,
        sessionScoped: opts.sessionScoped === true,
        run: opts.run,
        until: typeof opts.until === 'function' ? opts.until : null,
        lastRunAt: 0,
        // Pinned true at registration so the FIRST tick after registering always runs it
        // (an observer that hasn't run yet cannot have earned "not needed" status).
        pinned: true,
      });
      // Deliberately does NOT auto-start the shared tick. Registration is a one-time,
      // load-time wiring step for most call sites (index.html registers its ~6 readiness
      // observers once, at module init) — starting the tick eagerly there would replace the
      // original lazy-start behavior (the interval used to begin ONLY when
      // _ensureReadinessHonestyMonitor() was explicitly called) with an always-on tick from
      // page load. The caller decides when the shared tick should run via ensureTick().
      return () => unregister(name);
    }

    function unregister(name) {
      return observers.delete(name);
    }

    function inventory() {
      return [...observers.entries()].map(([name, o]) => ({
        name,
        everyMs: o.everyMs,
        sessionScoped: o.sessionScoped,
        pinned: o.pinned,
        lastRunAt: o.lastRunAt,
      }));
    }

    function runTick(options = {}) {
      // While the document is hidden nothing runs — observers stay pinned, the timer keeps
      // ticking (the `if (!anyPinned) stopTick()` line below must not be reached), so the first
      // visible tick is a REAL tick, not a restart.
      if (isDocumentHidden()) return;
      const now = clock();
      const startedAtPerf = perfNow();
      const observerRows = [];
      let anyPinned = false;
      for (const [name, observer] of [...observers.entries()]) {
        if (!observer.pinned) continue;
        if (observer.everyMs > 0 && observer.lastRunAt > 0 && now - observer.lastRunAt < observer.everyMs) {
          if (observer.pinned) anyPinned = true;
          continue;
        }
        observer.lastRunAt = now;
        const observerStartedAt = perfNow();
        let result;
        let threw = false;
        try {
          result = observer.run(now);
        } catch (error) {
          threw = true;
          if (onObserverError) {
            try {
              onObserverError(name, error);
            } catch {
              /* expected: a broken diag reporter must never take the shared tick down with it */
            }
          }
          observers.delete(name);
        }
        const ms = Math.max(0, perfNow() - observerStartedAt);
        const keepRunning = threw ? false : !(result && result.keepRunning === false);
        // A throwing observer is still reported (its measured ms and keepRunning:false) so the
        // wake-first-tick row shows which observer died, not just that one is missing.
        observerRows.push({ name, ms, keepRunning });
        if (threw) continue;
        observer.pinned = keepRunning;
        if (keepRunning) anyPinned = true;
        if (observer.until) {
          let done = false;
          try {
            done = observer.until(now) === true;
          } catch {
            done = false; // expected: a broken until() leaves the observer registered, never crashes the tick
          }
          if (done) observers.delete(name);
        }
      }
      const endedAtPerf = perfNow();
      emitOnTick({
        now,
        tickMs: Math.max(0, endedAtPerf - startedAtPerf),
        firstAfterVisible: options && options.firstAfterVisible === true,
        observers: observerRows,
        startedAtPerf,
        endedAtPerf,
      });
      if (!anyPinned) stopTick();
    }

    function ensureTick() {
      for (const observer of observers.values()) observer.pinned = true;
      if (timerHandle !== null) return;
      timerHandle = scheduleTick(runTick, tickMs);
    }

    function stopTick() {
      if (timerHandle === null) return;
      clearScheduledTick(timerHandle);
      timerHandle = null;
    }

    function isTicking() {
      return timerHandle !== null;
    }

    return { register, unregister, inventory, ensureTick, stopTick, isTicking, runTick };
  }

  return { createSweepRegistry };
});
