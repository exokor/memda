'use strict';

// Refusals are logged on
// STATE CHANGE. The 30 s sweep refuses the same session on every pass, which buries the one row that
// actually changed. This module is the small
// piece of per-session state both writers consult, so a refusal is written when it is NEWS:
//
//   - a new key (`reason|code|sorted(protections).join(',')`) is written immediately — the state changed;
//   - the same key inside the window is suppressed, and counted;
//   - once `repeatMs` (default 10 min) has passed since that key was last written, one heartbeat row is
//     written carrying `repeats = <how many identical refusals it suppressed>`.
//
// The window is a SUPPRESSION window, never a filter: nothing is dropped that a diagnostic reader needs
// (a per-event rate limit would drop unrelated lines — that is the rejected alternative).
//
// `enabled: false` (CTM_PARK_REFUSAL_DEDUP=0) is today's per-attempt output: every call writes, and
// `repeats` is always 0, so both writers emit byte-identical lines/rows to the legacy code.
//
// Purity: no fs, no db, no timers, no env read — the clock is injected (`now`), the config arrives as
// constructor arguments, and the flag itself is read once where the lifecycle config is read
// (lifecycleConfigFromEnv -> server/init/02.js), so this module is unit-testable with a hand-cranked
// clock and never re-parses a flag.

/** 10 min between heartbeats for an unchanged refusal key. */
const DEFAULT_REPEAT_MS = 10 * 60_000;

/**
 * The per-session key names: `reason|code|sorted(protections).join(',')`.
 *
 * Sorting (and de-duplicating) makes a caller's protection ORDER irrelevant — the same refusal set is
 * the same state however `evaluatePark` happened to push it. Absent fields become empty strings rather
 * than the words 'undefined'/'null', so a writer that omits `code` still has a stable, readable key.
 *
 * @param {{reason?: string, code?: string, protections?: string[]}} refusal
 * @returns {string}
 */
function refusalKey({ reason, code, protections } = {}) {
  const list = Array.isArray(protections) ? protections.map((protection) => String(protection)) : [];
  const sorted = [...new Set(list)].sort();
  return `${reason == null ? '' : String(reason)}|${code == null ? '' : String(code)}|${sorted.join(',')}`;
}

/**
 * A refusals log: `reason|code|sorted(protections)` handled in / out, per session.
 *
 * @param {object} [options]
 * @param {number} [options.repeatMs]  heartbeat window; a missing/unparseable value means the 10 min default
 * @param {boolean} [options.enabled]  `false` is today's per-attempt output (`CTM_PARK_REFUSAL_DEDUP=0`)
 * @param {() => number} [options.now] injected clock (tests); defaults to `Date.now`
 * @returns {{shouldWrite: Function, forget: Function, prune: Function}}
 */
function createRefusalLog({ repeatMs, enabled = true, now = Date.now } = {}) {
  const windowMs = repeatMs == null || !Number.isFinite(Number(repeatMs))
    ? DEFAULT_REPEAT_MS
    : Math.max(0, Number(repeatMs));
  const clock = typeof now === 'function' ? now : Date.now;
  const off = enabled === false;
  // sessionId -> { key, at, suppressed }: the last key WRITTEN for that session, when, and how many
  // identical refusals have been suppressed since. Insertion order is the pruning order.
  const state = new Map();

  return {
    /**
     * @param {string} sessionId
     * @param {{reason?: string, code?: string, protections?: string[]}} refusal
     * @returns {{write: boolean, repeats: number}} `repeats` is the suppressed count on a heartbeat write
     */
    shouldWrite(sessionId, refusal = {}) {
      if (off) return { write: true, repeats: 0 };
      const id = String(sessionId == null ? '' : sessionId);
      const key = refusalKey(refusal);
      const at = Number(clock()) || 0;
      const entry = state.get(id);
      if (!entry || entry.key !== key) {
        state.set(id, { key, at, suppressed: 0 });
        return { write: true, repeats: 0 };
      }
      if (at - entry.at >= windowMs) {
        const repeats = entry.suppressed;
        state.set(id, { key, at, suppressed: 0 });
        return { write: true, repeats };
      }
      entry.suppressed += 1;
      return { write: false, repeats: 0 };
    },

    /** A park SUCCEEDED — the refusal state it ended is gone, so the next refusal writes. */
    forget(sessionId) {
      state.delete(String(sessionId == null ? '' : sessionId));
    },

    /**
     * A session ENDED. The one choke point where CTM removes a session from its map
     * (`server/parts/08-get-headless.js` `_destroySession`) is not on this module's path, so the
     * 30 s lifecycle sweep reconciles for it instead: a tracked id that is no longer a live session can
     * never refuse again, so it is dropped. Returns how many entries went away.
     *
     * @param {Iterable<string>|Set<string>} liveIds
     * @returns {number}
     */
    prune(liveIds) {
      const live = liveIds instanceof Set
        ? new Set([...liveIds].map((id) => String(id)))
        : new Set([...(liveIds || [])].map((id) => String(id)));
      let dropped = 0;
      for (const id of [...state.keys()]) {
        if (live.has(id)) continue;
        state.delete(id);
        dropped += 1;
      }
      return dropped;
    },
  };
}

// The ONE instance per process ("one shared instance ... exposed on S"). Built in
// server/init/02.js next to S._lifecycleConfig (and therefore next to the flag reader), assigned both
// to S._parkRefusalLog and here: server/parts/27-state-sync.js reads it off S, while lib/session-park.js
// — a configure(deps) module whose seam in server/init/14.js does not carry this field — reads it
// through getSharedRefusalLog(). Both names are the same object, so a refusal is de-duplicated across
// the console writer and the journal writer exactly once.
let sharedLog = null;

/**
 * Build (and install) the process's single refusal log.
 * @param {object} options see `createRefusalLog`
 */
function configureRefusalLog(options) {
  sharedLog = createRefusalLog(options);
  return sharedLog;
}

/** The instance `configureRefusalLog` installed, or null before boot / after a test resets it. */
function getSharedRefusalLog() {
  return sharedLog;
}

module.exports = {
  DEFAULT_REPEAT_MS,
  refusalKey,
  createRefusalLog,
  configureRefusalLog,
  getSharedRefusalLog,
};
