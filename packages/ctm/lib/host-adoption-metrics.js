'use strict';

// The pure in-memory rollup behind
// /api/diagnostics/resume-metrics's `adoption{attempted, adopted, revived,
// p95ReattachMs}` block. Extracted out of server.js so the counting/percentile
// logic is testable without loading server.js as a module (never done in this
// codebase) -- server.js owns exactly one instance of this and feeds it from
// _adoptStartupTaskSession's three outcomes.

const DEFAULT_REATTACH_RING_LIMIT = 500;

// How many revived session ids the rollup keeps. The ledgers that
// consume summary() bound themselves (lib/restart-ledger.js keeps an object's first 10
// keys), so this is the in-memory cap, not the on-disk one.
const REVIVED_SESSIONS_LIMIT = 50;

// Nearest-rank percentile over an ALREADY-sorted-ascending array. p in [0,1].
function percentile(sortedAsc, p) {
  if (!Array.isArray(sortedAsc) || !sortedAsc.length) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(p * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

// Record ONE revived session and
// the reason its host was not adopted -- the id+reason pair the restart ledger reads back as
// `adoption.revivedSessions[]`, and the join target for `predictedAdoptButRevived`. A guarded
// restart's preflight listed a session under `willAdopt` and the boot revived it instead; the
// counter alone could not say WHICH sessions, from which host, or that the
// prediction had failed. Counting stays with recordOutcome('revived') (lib/restart-outcome-truth.js's
// recordEagerRevive is its one caller), so this never double-counts.
//
// Reason vocabulary, first match wins: the host-kill reason the boot reconcile recorded for this
// session's host ('stale-record' | 'probe:<reason>' | 'orphan-host' | 'crash-cap'), else the
// restore task's own revive reason ('adopt-failed': a live host was found and the reattach failed),
// else 'no-host' (no surviving host at all).
//
// Callers pass only what they have. A rollup that cannot record (an older instance, or a harness
// that stubs only part of the state) is a no-op, never a throw: instrumentation must not be able to
// break the restore loop it describes.
function recordRestoreRevive(rollup, sessionId, detail) {
  if (!rollup || typeof rollup.recordRevived !== 'function') return '';
  const { killedReason, reviveReason, hadSurvivingHost } = detail || {};
  const reason = String(killedReason || reviveReason || (hadSurvivingHost ? 'adopt-failed' : 'no-host'));
  rollup.recordRevived(sessionId, reason);
  return reason;
}

function createHostAdoptionRollup({ reattachRingLimit = DEFAULT_REATTACH_RING_LIMIT, now = () => Date.now() } = {}) {
  const state = { attempted: 0, adopted: 0, revived: 0, deferred: 0, handedOff: 0, reattachMsRing: [] };
  const killed = [];
  // WHO was revived, and why -- see recordRevived below.
  const revivedSessions = [];
  // Host handoffs (attempted per host, not per session). `stale` is a gauge: hosts currently flagged staleHost.
  const handoffs = { attempted: 0, completed: 0, failed: 0, skipped: 0 };
  const staleHosts = new Set();
  let restoreStartedAt = 0;
  let firstAdoptedAt = 0;
  let lastAdoptedAt = 0;
  let crashCapTrippedThisBoot = false;
  let crashCapDeathCount = 0;

  // outcome: 'adopted' | 'revived' | 'deferred'. Every adopt FAILURE (dial error,
  // task-level miss, or any thrown error inside the adopt attempt) falls through
  // to today's eager/defer classification for that session -- 'revived'
  // is that fallback count when the classification actually lands on an eager
  // (real provider) spawn. A later correction: a
  // fallback that lands on 'defer' instead is NOT a revive-tier spawn -- it's a
  // placeholder, no process runs -- so it's counted as 'deferred': `attempted`
  // still increments (an adopt WAS attempted), but neither `adopted` nor
  // `revived` does. `attempted >= adopted + revived` holds by construction.
  function recordOutcome(outcome, reattachMs) {
    state.attempted += 1;
    if (outcome === 'adopted') {
      state.adopted += 1;
      const at = now();
      if (!firstAdoptedAt) firstAdoptedAt = at;
      lastAdoptedAt = at;
      const ms = Number(reattachMs);
      if (Number.isFinite(ms) && ms >= 0) {
        state.reattachMsRing.push(ms);
        if (state.reattachMsRing.length > reattachRingLimit) state.reattachMsRing.shift();
      }
    } else if (outcome === 'revived') {
      state.revived += 1;
    } else if (outcome === 'handedOff') {
      state.handedOff += 1;
    } else {
      state.deferred += 1;
    }
  }

  // outcome: 'completed' | 'failed' (after the one immediate retry; the host is now stale) | 'recovered'
  // (a stale host handed off later: failed -> completed) | 'skipped' (upgrade-pending but not attempted,
  // e.g. no live control connection). `sessions` moved count toward handedOff.
  function recordHandoff(hostId, outcome, sessions = 0) {
    const id = String(hostId);
    if (outcome === 'skipped') { handoffs.skipped += 1; return; }
    if (outcome === 'failed') { handoffs.attempted += 1; handoffs.failed += 1; staleHosts.add(id); return; }
    if (outcome === 'recovered') { handoffs.failed = Math.max(0, handoffs.failed - 1); staleHosts.delete(id); } else { handoffs.attempted += 1; }
    handoffs.completed += 1;
    state.handedOff += Math.max(0, Number(sessions) || 0);
  }

  function recordHostKilled(hostId, reason) {
    killed.push({ hostId: String(hostId == null ? '' : hostId), reason: String(reason == null ? '' : reason).slice(0, 80) });
    if (killed.length > 50) killed.shift();
  }

  // The IDENTITY behind
  // `state.revived`. A guarded restart's preflight listed a session under `willAdopt` and the
  // boot revived it instead -- the plain counter could not say WHICH sessions,
  // from which host, or that the prediction had failed. This is the id+reason companion to
  // recordOutcome('revived'); COUNTING stays there (lib/restart-outcome-truth.js's
  // recordEagerRevive is its one caller), so this never double-counts.
  function recordRevived(sessionId, reason) {
    revivedSessions.push({
      id: String(sessionId == null ? '' : sessionId),
      reason: String(reason == null ? '' : reason).slice(0, 80),
    });
    if (revivedSessions.length > REVIVED_SESSIONS_LIMIT) revivedSessions.shift();
  }

  function markRestoreStarted() {
    restoreStartedAt = now();
  }

  function recordCrashCapTripped(deathCount) {
    crashCapTrippedThisBoot = true;
    crashCapDeathCount = Math.max(crashCapDeathCount, Number(deathCount) || 0);
  }

  function summary() {
    const sorted = state.reattachMsRing.slice().sort((a, b) => a - b);
    return {
      attempted: state.attempted,
      adopted: state.adopted,
      revived: state.revived,
      deferred: state.deferred,
      handedOff: state.handedOff,
      handoffs: { ...handoffs, stale: staleHosts.size },
      killed: killed.slice(),
      // Placed this early ON PURPOSE. lib/restart-outcome-truth.js's
      // appendRestoreCompleteLedger nests this object under `adoption` and lib/restart-ledger.js
      // keeps only an object's FIRST 10 keys, so a key appended after the timings would never
      // reach the restore_complete row this metric is judged on (the same reason `proxy` is
      // nested first). Consequence: `lastAdoptedMs` is now past that window in the row; the
      // full object is still what /api/diagnostics/resume-metrics serves.
      revivedSessions: revivedSessions.slice(),
      firstAdoptedMs: restoreStartedAt && firstAdoptedAt ? firstAdoptedAt - restoreStartedAt : -1,
      lastAdoptedMs: restoreStartedAt && lastAdoptedAt ? lastAdoptedAt - restoreStartedAt : -1,
      p95ReattachMs: percentile(sorted, 0.95),
      crashCapTrippedThisBoot,
      crashCapDeathCount,
    };
  }

  return { recordOutcome, recordHandoff, recordHostKilled, recordRevived, markRestoreStarted, recordCrashCapTripped, summary };
}

module.exports = { createHostAdoptionRollup, percentile, recordRestoreRevive };
