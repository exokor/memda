'use strict';

// `wedged: inputLocked && ptyAlive && divergences.length > 0`
// (lib/terminal-authority-divergence.js:87) had zero consumers — its own comment
// said "This is the condition worth alerting on". A wedged run recorded wedged:true every few
// seconds for over a minute with no action taken. This module is the pure decision (bounded,
// DI'd clock) that
// turns a RUN of consecutive actionable reports into a single trigger, so the caller
// (server.js's _recordTerminalAuthorityReport) can hand the moment to the shared
// activation-reseed actor/budget without duplicating any bookkeeping here — a
// wedge storm and a rejection storm cannot double-spend one budget, which is why this module
// owns ONLY the consecutive-run decision, never the reseed side effect itself.
//
//
// this module used to reset the run to zero on ANY single non-actionable observation (the
// alternating wedged / lockedWithoutDivergence-agreeing shape from the OLD `observe(clientId,
// sessionId, actionable) -> boolean` surface below never reached `requiredConsecutive`, so it
// never fired). Live evidence: a session was input-locked for many minutes while the server
// logged divergence rows the whole time and never remediated — the reset-on-any-non-actionable
// rule is the reason. The new surface
// is duration-aware:
//   observe(clientId, sessionId, { actionable, lockedSinceMs, now }) -> { fire: bool, tier: 0|1|2|3 }
// A non-actionable observation now ENDS the run only when it represents TRUE recovery
// (`actionable === false && !(lockedSinceMs > 0)`) — an agreeing-but-still-locked probe (a shape
// that should no longer even reach here after the server.js caller change that ships alongside
// this module, but this module stays defensive about it) does NOT reset the run; it keeps
// accumulating count/duration exactly like an actionable:true report.
//
// `tier` is the higher of two independent duration reads — trackedSpan (now - firstAt, this
// module's own clock) and the caller-supplied `lockedSinceMs` (the CLIENT's clock, which can
// already be minutes old on the very first report the server ever sees for a fresh process/
// restart) — against the same three thresholds: tier 1 >=15s, tier 2 >=60s, tier 3 >=180s. This
// is why a probe arriving with lockedSinceMs=26min fires immediately at count=1: waiting for
// `requiredConsecutive` consecutive reports before believing a duration the client already
// measured would just re-introduce a different flavor of the 26-minute hole.
//
// The legacy trigger — `count >= requiredConsecutive && span >= minSpanMs` — still fires on its
// own (grandfathers every existing consecutive-run test); when it fires with an otherwise-zero
// duration read, it is reported as tier 1 (the minimum firing tier), never tier 0, so the caller
// can dispatch on tier alone without special-casing "fired via the legacy path".
//
// A firing run is no longer deleted wholesale — deleting was itself how a REPEATING wedge
// (still locked 5 reports later) restarted counting from zero every time budget/remediation ran,
// so a merely-annoying wedge could never escalate past tier 1 even after minutes locked. Instead
// the entry remembers `lastFiredAt`/`lastFiredTier` and re-arms — fires again — only when the
// tier has increased since the last fire, or `rearmMs` (default 30s) has elapsed since the last
// fire, so a persisting wedge escalates through the tiers instead of either going silent after
// one shot or spamming the caller every single report.

const DEFAULT_REQUIRED_CONSECUTIVE = 3;
const DEFAULT_MIN_SPAN_MS = 10000;
const DEFAULT_MAX_SIZE = 500;
const DEFAULT_REARM_MS = 30000;
const TIER_1_MS = 15000;
const TIER_2_MS = 60000;
const TIER_3_MS = 180000;

function _keyFor(clientId, sessionId) {
  return `${String(clientId || '')}:${String(sessionId || '')}`;
}

function _tierForDuration(ms) {
  if (ms >= TIER_3_MS) return 3;
  if (ms >= TIER_2_MS) return 2;
  if (ms >= TIER_1_MS) return 1;
  return 0;
}

function createWedgeConsecutiveTracker(deps = {}) {
  const defaultNow = deps.now || (() => Date.now());
  const requiredConsecutive = Math.max(1, Number(deps.requiredConsecutive) || DEFAULT_REQUIRED_CONSECUTIVE);
  const minSpanMs = Math.max(0, Number(deps.minSpanMs) || DEFAULT_MIN_SPAN_MS);
  const maxSize = Math.max(1, Number(deps.maxSize) || DEFAULT_MAX_SIZE);
  const rearmMs = Math.max(0, Number(deps.rearmMs) || DEFAULT_REARM_MS);

  // key -> { firstAt, count, maxLockedSinceMs, lastFiredAt, lastFiredTier } -- same bounded-Map
  // house pattern as server.js's session._clientDiagAtByEvent (capped size, oldest-first
  // eviction) and this actor's sibling lib/activation-reseed-actor.js's own `state` map.
  const state = new Map();

  function _prune(t) {
    if (state.size <= maxSize) return;
    const oldest = [...state.entries()].sort((a, b) => a[1].firstAt - b[1].firstAt);
    for (const [key] of oldest) {
      if (state.size <= maxSize) break;
      state.delete(key);
    }
  }

  return {
    // Called once per terminal-authority report for a (clientId, sessionId). `actionable` is the
    // caller-computed boolean for "this report is worth alerting on". `lockedSinceMs` is the
    // client-reported duration the input has been locked (0 when enabled/unknown). Returns
    // `{ fire, tier }` — `fire` is true exactly on the report(s) the caller should remediate on;
    // `tier` (0-3) is the highest duration bucket reached, for the caller's escalation ladder.
    observe(clientId, sessionId, opts) {
      const { actionable, lockedSinceMs, now: nowArg } = opts || {};
      const t = Number.isFinite(nowArg) ? nowArg : defaultNow();
      const key = _keyFor(clientId, sessionId);
      const lockedMs = Number(lockedSinceMs) || 0;
      const isLocked = lockedMs > 0;

      // True recovery -- and ONLY true recovery -- ends the run.
      if (actionable !== true && !isLocked) {
        state.delete(key);
        return { fire: false, tier: 0 };
      }

      let entry = state.get(key);
      if (!entry) {
        entry = { firstAt: t, count: 0, maxLockedSinceMs: 0, lastFiredAt: 0, lastFiredTier: 0 };
        state.set(key, entry);
      }
      entry.count += 1;
      if (lockedMs > entry.maxLockedSinceMs) entry.maxLockedSinceMs = lockedMs;

      const span = t - entry.firstAt;
      const rawTier = Math.max(_tierForDuration(span), _tierForDuration(entry.maxLockedSinceMs));
      const legacyFires = entry.count >= requiredConsecutive && span >= minSpanMs;
      const wouldFire = legacyFires || rawTier >= 1;
      const tier = wouldFire ? Math.max(rawTier, 1) : rawTier;

      let fire = false;
      if (wouldFire) {
        if (!entry.lastFiredAt) fire = true;
        else if (tier > entry.lastFiredTier) fire = true;
        else if (t - entry.lastFiredAt >= rearmMs) fire = true;
      }
      if (fire) {
        entry.lastFiredAt = t;
        entry.lastFiredTier = tier;
      }
      _prune(t);
      return { fire, tier };
    },

    // Test/observability hooks — deliberately minimal, mirrors activation-reseed-actor.js.
    size() { return state.size; },
    peek(clientId, sessionId) {
      const entry = state.get(_keyFor(clientId, sessionId));
      return entry ? { ...entry } : null;
    },
  };
}

module.exports = {
  createWedgeConsecutiveTracker,
  DEFAULT_REQUIRED_CONSECUTIVE,
  DEFAULT_MIN_SPAN_MS,
  DEFAULT_REARM_MS,
  TIER_1_MS,
  TIER_2_MS,
  TIER_3_MS,
};
