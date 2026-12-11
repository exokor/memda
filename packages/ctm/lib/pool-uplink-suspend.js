'use strict';

// The owner's drop/relink hold for the pool uplink (POST /api/machine-self/uplink, lib/api/machine-uplink-control.js).
// Pure timing, split out of lib/pool-uplink.js so createPoolUplink stays under the function-size limit.
// `drop` holds re-dialling off for a bounded window: DEFAULT 30 s (long enough to watch a coordinator's link
// row drop and a peer's `isolated` read flip), MAX 10 min, so a caller can never hold a member off the pool
// indefinitely. All timing is the injected `now()`.

const SUSPEND_DEFAULT_MS = 30_000;
const SUSPEND_MAX_MS = 600_000;
const KINDS = ['lan', 'other', 'relay', 'alias', 'loopback'];

/** Bound one holdMs to [0, SUSPEND_MAX_MS]; a missing or unparsable value is the default, never a throw. */
function clampHold(ms) {
  if (ms === undefined || ms === null || ms === '') return SUSPEND_DEFAULT_MS;
  const value = Number(ms);
  if (!Number.isFinite(value)) return SUSPEND_DEFAULT_MS;
  return Math.max(0, Math.min(value, SUSPEND_MAX_MS));
}

/** One hold: `hold(ms)` starts/moves the window (idempotent), `release()` ends it, `until()` is its end time. */
function createSuspension(now) {
  let until = 0;
  let only = null; // a test/diagnostic filter: dial only these candidate kinds (null = all). In memory, cleared by restart.
  const wall = () => Number(now()) || 0;
  return {
    isSuspended: () => until > wall(),
    hold(ms) { until = wall() + clampHold(ms); return until; },
    release() { until = 0; },
    until: () => until,
    onlyKinds: () => (only ? only.slice() : null),
    setOnlyKinds(kinds) {
      const allowed = (Array.isArray(kinds) ? kinds : []).map((k) => String(k)).filter((k) => KINDS.includes(k));
      only = allowed.length ? [...new Set(allowed)] : null;
      return only ? only.slice() : null;
    },
    /** Keep the urls whose parallel kind is allowed; no filter, or a kind list that does not line up, keeps all. */
    filterUrls(urls, kinds) {
      if (!only || !Array.isArray(kinds) || kinds.length !== urls.length) return urls;
      return urls.filter((_, index) => only.includes(kinds[index]));
    },
  };
}

/**
 * The two owner verbs over one uplink's closures. `suspend(ms)`: stop the standing loop now and hold re-dialling
 * off (idempotent; returns when it resumes). `resume()`: end the hold and dial now when armed.
 *
 * `suspend` arms ONE unref'd timer for the hold's END through the optional `armHoldEnd(until)`
 * hook, and `resume` cancels it through `disarmHoldEnd()` — so the uplink dials within ~3 s of the hold
 * expiring instead of waiting up to the 30 s tick (live: a 20 s drop re-dialled ~22 s after it ended).
 * The timer is re-armed by every `suspend` (a second drop moves the window). Both hooks are optional:
 * a caller that omits them gets the earlier behaviour exactly.
 */
function bindSuspendControls({ hold, dropLoop, setState, logChange, isArmed, tick, armHoldEnd, disarmHoldEnd }) {
  function suspend(ms) {
    dropLoop();
    const until = hold.hold(ms);
    setState('suspended');
    logChange();
    if (typeof armHoldEnd === 'function') armHoldEnd(until);
    return until;
  }
  function resume() {
    if (typeof disarmHoldEnd === 'function') disarmHoldEnd();
    hold.release();
    if (isArmed()) {
      tick();
    } else {
      setState('idle');
      logChange();
    }
    return true;
  }
  return { suspend, resume };
}

module.exports = { SUSPEND_DEFAULT_MS, SUSPEND_MAX_MS, clampHold, createSuspension, bindSuspendControls };
