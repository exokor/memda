'use strict';

(function initWebGLSteward(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.WebGLSteward = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildWebGLSteward() {
  const DEFAULT_BUDGET = 4;
  const DEFAULT_INPUT_QUIET_MS = 1500;
  const DEFAULT_MAX_DEFER_MS = 5000;
  // A terminal that loses its WebGL context twice within this
  // window stays on canvas for the rest of PROBATION_MS — unbounded retries re-trigger the
  // ~16-context eviction cascade, so: retry once, then hold.
  const PROBATION_LOSS_THRESHOLD = 2;
  const PROBATION_LOSS_WINDOW_MS = 10 * 60 * 1000;
  // Intentionally local (30 min); renderer probation has no dependency on a global recovery mode.
  // imported: this module is a standalone UMD file loaded directly via <script> in the browser
  // and via `require()` in isolation in tests (tests/webgl-steward.test.js), with no reliable
  // shared import path across both runtimes that wouldn't risk breaking either load contract.
  // Reuse the VALUE, not a new invented constant — if INCIDENT_TTL_MS's value
  // ever changes, this must change with it.
  const PROBATION_MS = 30 * 60 * 1000;

  function isSoftwareWebglRenderer(renderer) {
    const value = String(renderer || '').toLowerCase();
    return /swiftshader|llvmpipe|lavapipe|software raster|software renderer|basic render driver/.test(value);
  }

  function shouldDeferWebglUpgrade(options = {}) {
    const now = Number(options.now) || Date.now();
    const deferStartedAt = Math.max(0, Number(options.deferStartedAt) || 0);
    const maxDeferMs = Math.max(1, Number(options.maxDeferMs) || DEFAULT_MAX_DEFER_MS);
    if (deferStartedAt && now - deferStartedAt >= maxDeferMs) return false;
    const inputAgeMs = Number(options.inputAgeMs);
    const configuredInputQuietMs = Number(options.inputQuietMs);
    const inputQuietMs = Number.isFinite(configuredInputQuietMs)
      ? Math.max(0, configuredInputQuietMs)
      : DEFAULT_INPUT_QUIET_MS;
    return options.inputPending === true
      || options.writerIdle === false
      || (Number.isFinite(inputAgeMs) && inputAgeMs <= inputQuietMs);
  }

  function createWebglSteward(options = {}) {
    const budget = Math.max(1, Math.floor(Number(options.budget) || DEFAULT_BUDGET));
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const holders = new Map();
    const pendingReacquire = new Set();
    // Loss timestamps per key, for probation. Eviction (LRU disposal inside
    // acquire()) is NOT recorded here — it increments `evictions` instead, which is expected
    // bookkeeping, never a loss. Keep the two counters/logs distinct.
    const lossTimestamps = new Map();
    const probationUntil = new Map();
    let evictions = 0;
    let focused = null;

    function keyFor(id) {
      const key = String(id || '');
      if (!key) throw new TypeError('WebGL holder id is required');
      return key;
    }

    function touch(key) {
      const addon = holders.get(key);
      holders.delete(key);
      holders.set(key, addon);
      return addon;
    }

    function disposeHolder(key) {
      const addon = holders.get(key);
      if (!addon) return false;
      holders.delete(key);
      if (typeof addon.dispose === 'function') addon.dispose();
      return true;
    }

    function acquire(id, createAddon) {
      const key = keyFor(id);
      if (holders.has(key)) {
        pendingReacquire.delete(key);
        return touch(key);
      }
      if (typeof createAddon !== 'function') {
        throw new TypeError('WebGL addon factory is required');
      }
      if (holders.size >= budget) {
        let lruKey = null;
        for (const holderKey of holders.keys()) {
          if (holderKey === focused) continue;
          lruKey = holderKey;
          break;
        }
        if (!lruKey) return null;
        disposeHolder(lruKey);
        evictions += 1;
      }
      const addon = createAddon();
      if (!addon) {
        if (focused === key) pendingReacquire.add(key);
        return null;
      }
      holders.set(key, addon);
      pendingReacquire.delete(key);
      return addon;
    }

    function has(id) {
      return holders.has(String(id || ''));
    }

    function focus(id, createAddon) {
      const key = keyFor(id);
      focused = key;
      return acquire(key, createAddon);
    }

    function release(id) {
      const key = keyFor(id);
      const released = disposeHolder(key);
      if (focused === key) focused = null;
      pendingReacquire.delete(key);
      return released;
    }

    function contextLost(id) {
      const key = keyFor(id);
      const atMs = now();
      // Prune on write and keep only what the probation window can still see. Without this the
      // per-key list grows for the life of the page (a terminal on a flaky GPU can lose its
      // context many times an hour), and neither map was ever cleaned up for a closed session.
      const list = (lossTimestamps.get(key) || [])
        .filter((seenAtMs) => atMs - seenAtMs <= PROBATION_LOSS_WINDOW_MS)
        .slice(-(PROBATION_LOSS_THRESHOLD * 4));
      list.push(atMs);
      lossTimestamps.set(key, list);
      if (lossCountWithin(key, PROBATION_LOSS_WINDOW_MS) >= PROBATION_LOSS_THRESHOLD) {
        probationUntil.set(key, atMs + PROBATION_MS);
      }
      const released = disposeHolder(key);
      if (released || focused === key) pendingReacquire.add(key);
      return released;
    }

    // The webglcontextrestored fast path calls this on recovery — clears
    // the pendingReacquire bookkeeping for the key (the browser already restored the context in
    // place, so the drain-on-next-activation backstop has nothing left to do for this id) and
    // records the restore. Does NOT clear probation: probation is a budget-protection decision
    // about repeated loss, not a statement about whether any one restore succeeded — a terminal
    // that has already earned probation this incident stays on canvas even if this particular
    // context happened to restore, per the "retry once, then hold" rule.
    function noteRestored(id) {
      const key = keyFor(id);
      pendingReacquire.delete(key);
      return true;
    }

    // Drop all per-key bookkeeping for a terminal that is going away. Without this, a long-lived
    // page accumulates a loss list and a probation entry for every session it ever closed.
    function forget(id) {
      const key = keyFor(id);
      lossTimestamps.delete(key);
      probationUntil.delete(key);
      pendingReacquire.delete(key);
      return true;
    }

    // How many losses this key recorded within windowMs of "now". Pure query — takes no action.
    function lossCountWithin(id, windowMs) {
      const key = keyFor(id);
      const nowMs = now();
      const list = lossTimestamps.get(key) || [];
      return list.reduce((count, atMs) => (nowMs - atMs <= windowMs ? count + 1 : count), 0);
    }

    // Whether `id` is currently on canvas probation (2 losses within 10 min => canvas for the
    // rest of the incident TTL). Self-expiring: once `now()` passes the recorded expiry the
    // entry is treated as (and cleaned up as) no-longer-on-probation.
    function isOnProbation(id) {
      const key = keyFor(id);
      const until = probationUntil.get(key);
      if (!until) return false;
      if (now() >= until) {
        probationUntil.delete(key);
        return false;
      }
      return true;
    }

    // Nothing ever drained pendingReacquire — contextLost() recorded an id there
    // and no caller ever read it back out. index.html's activation path calls this on every
    // switch as the backstop for a context loss that never made it through the normal
    // xterm-onContextLoss disposal path (e.g. the addon's own listener chain was torn down by a
    // concurrent dispose before its 3s restoration grace elapsed). Returns the drained ids so the
    // caller can act on each one; empties the set so a stale id isn't reacted to twice.
    function drainPendingReacquire() {
      const drained = Array.from(pendingReacquire);
      pendingReacquire.clear();
      return drained;
    }

    function getState() {
      return {
        budget,
        active: focused && holders.has(focused) ? 1 : 0,
        holders: holders.size,
        evictions,
        focused,
        pendingReacquire: Array.from(pendingReacquire),
      };
    }

    return {
      acquire,
      focus,
      has,
      release,
      contextLost,
      drainPendingReacquire,
      noteRestored,
      forget,
      lossCountWithin,
      isOnProbation,
      getState,
    };
  }

  return {
    DEFAULT_BUDGET,
    DEFAULT_INPUT_QUIET_MS,
    DEFAULT_MAX_DEFER_MS,
    PROBATION_LOSS_THRESHOLD,
    PROBATION_LOSS_WINDOW_MS,
    PROBATION_MS,
    createWebglSteward,
    isSoftwareWebglRenderer,
    shouldDeferWebglUpgrade,
  };
});
