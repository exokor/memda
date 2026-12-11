'use strict';

// The ONE runtime that runs the reconcile and owns this box's
// restart-pending bit.
//
// TRIGGERS, ONE AT A TIME. Three things ask a box to reconcile: boot, a change to the pool's expected
// set (`./expected.js` `onApplied`), and the owner's Fix action. They can overlap — a replicated
// expected set can land while the boot pass is still installing — so `run(trigger)` is SINGLE-FLIGHT:
// while one reconcile runs, a second call returns the RUNNING promise and records EXACTLY ONE
// follow-up run (the latest trigger wins). A box therefore never starts two install passes at once.
//
// NO RESTART ON BOOT OR REGISTER. A boot reconcile runs before `loadPlugins`, so it needs no
// restart; a register-change reconcile installs and then marks the box restart-pending so the banner
// can say so. Only `fix()` — the owner's click — schedules the restart, and only when the run actually
// installed something. The boot/register paths call `scheduleRestart` NEVER: the restart decision is
// the owner's, not a background pass's.
//
// THIS MODULE OWNS THE RESTART-PENDING BIT, NOT THE RESTART. `pendingRestart()` is sticky true after
// any install (or a strictExtras disable) until the process restarts, because this process keeps
// serving the OLD plugin set until then. `fix()` asks the injected `scheduleRestart` to perform the
// restart; the runtime only decides WHETHER to ask.
//
// DISABLED. `enabled()` is the `CTM_PLUGIN_PARITY` flag (lib/env-flags.js). When it is false,
// boot and register runs resolve `null` WITHOUT reconciling. `fix` ignores the flag: the owner asked,
// so the box obeys.
//
// Everything is injectable, so the unit test runs with no engine, no child process, no socket, no
// timer and no real clock. The ONE convention a caller must respect is `reconcileFn`: the built-in
// default (`./reconcile.js` with no layout/deps) is enough for the "no expectation → nothing to do"
// path, but a real install needs the engine layout + deps, so the production wiring in
// `server/init/09.js` passes its own `reconcileFn` closure (see the report's wiring note).

const DEFAULT_TRIGGER = 'register';

/** Read a dependency that may be a function or a literal; never throws. */
function _call(fn) {
  if (typeof fn !== 'function') return null;
  try {
    const value = fn();
    return value === undefined ? null : value;
  } catch {
    return null; // expected: an unreadable expected set / inventory is "nothing to compare", never a thrown run
  }
}

/**
 * @param {object} [deps]
 * @param {() => (object|null)} [deps.readExpected]  the pool's expected set (the `pool_plugins_expected`
 *        store value), or null
 * @param {() => (object|null)} [deps.inventory]      this host's `pluginInventory({host:'ctm'})` result
 * @param {(options: object) => Promise<object>} [deps.reconcileFn]  the reconcile
 * @param {(args: {reason: string}) => Promise<*>} [deps.scheduleRestart]  perform one idle self-restart
 * @param {() => number} [deps.now]
 * @param {() => boolean} [deps.enabled]  the CTM_PLUGIN_PARITY predicate (default: always on)
 */
function createParityRuntime(deps = {}) {
  const source = deps && typeof deps === 'object' ? deps : {};
  const readExpected = typeof source.readExpected === 'function' ? source.readExpected : () => null;
  const inventory = typeof source.inventory === 'function' ? source.inventory : () => null;
  const reconcileFn = typeof source.reconcileFn === 'function'
    ? source.reconcileFn
    : (options) => require('./reconcile').reconcile(options);
  const scheduleRestart = typeof source.scheduleRestart === 'function' ? source.scheduleRestart : async () => null;
  const now = typeof source.now === 'function' ? source.now : () => Date.now();
  const enabled = typeof source.enabled === 'function' ? source.enabled : () => true;

  let lastSummary = null;
  let restartPending = false;
  // The in-flight run's promise (what a concurrent `run` returns), and the ONE follow-up the chain
  // owes a caller that arrived mid-run. The latest trigger wins.
  let running = null;
  let queued = null;

  /** `fix` is never gated by the flag — the owner asked, so the box obeys. */
  function _isEnabled(trigger) {
    if (trigger === 'fix') return true;
    try {
      return enabled() !== false;
    } catch {
      return true; // expected: an unreadable flag stays ON, never silently disables parity
    }
  }

  async function _execute(trigger) {
    const summary = await reconcileFn({
      expected: _call(readExpected),
      inventory: _call(inventory),
      trigger,
      now,
    });
    lastSummary = summary || null;
    // Sticky. Once an install (or a strictExtras disable) landed, this process serves the OLD
    // plugin set until it restarts, so the bit stays true even if a later run installs nothing.
    if (summary && (
      (Array.isArray(summary.installed) && summary.installed.length > 0)
      || (Array.isArray(summary.disabledExtras) && summary.disabledExtras.length > 0)
    )) {
      restartPending = true;
    }
    return lastSummary;
  }

  /** Run `first`, then the ONE queued follow-up (if any); resolves to the LAST summary run. */
  async function _pump(first) {
    let summary = await _execute(first);
    while (queued !== null) {
      const next = queued;
      queued = null;
      summary = await _execute(next);
    }
    return summary;
  }

  /**
   * Run the reconcile for `trigger` ('boot' | 'register' | 'fix'). Single-flight: while a run is in
   * flight the SAME promise object is returned and exactly one follow-up run is scheduled. Resolves
   * `null` when disabled and `trigger !== 'fix'`.
   */
  function run(trigger = DEFAULT_TRIGGER) {
    if (!_isEnabled(trigger)) return Promise.resolve(null);
    if (running) {
      queued = trigger;
      return running;
    }
    running = _pump(trigger).finally(() => { running = null; });
    return running;
  }

  /**
   * The owner's Fix: reconcile, then — ONLY when something was installed — schedule exactly one idle
   * restart. Returns `{ summary, restart }` (`restart` is null when nothing was installed).
   */
  async function fix() {
    const summary = await run('fix');
    let restart = null;
    if (summary && Array.isArray(summary.installed) && summary.installed.length > 0) {
      try {
        restart = await scheduleRestart({ reason: 'plugin_parity' });
      } catch (error) {
        // REPORT: a scheduler that throws is "installed but could not restart" — never a silent
        // success, and never a lost summary.
        restart = { scheduled: false, reason: 'schedule_failed', detail: String((error && error.message) || error) };
      }
    }
    return { summary, restart };
  }

  return {
    run,
    fix,
    lastSummary: () => lastSummary,
    pendingRestart: () => restartPending,
  };
}

// ---- the process singleton `report.js` and the Fix route read (server/init/09.js sets it) --------
//
// The plugin report (`lib/plugin-parity/report.js`) is built on the report path and must not own the
// runtime, and the Fix route (`lib/api/plugin-parity.js`) is configured from server/init/09.js; both
// read the ONE runtime the boot built through this singleton. Unset reads as null — a bare unit
// harness, or an early boot, simply has no parity runtime (the report's two fields are then
// false/null).

let _shared = null;

/** Publish the process's parity runtime. Returns the value stored (null for an unusable one). */
function setSharedRuntime(runtime) {
  _shared = runtime
    && typeof runtime.run === 'function'
    && typeof runtime.fix === 'function'
    && typeof runtime.lastSummary === 'function'
    && typeof runtime.pendingRestart === 'function'
    ? runtime
    : null;
  return _shared;
}

/** The process's parity runtime, or null when none was published. */
function sharedRuntime() {
  return _shared;
}

function _resetSharedForTests() {
  _shared = null;
}

module.exports = {
  createParityRuntime,
  setSharedRuntime,
  sharedRuntime,
  _resetSharedForTests,
};
