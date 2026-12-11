'use strict';

function _queueDepths(status) {
  if (!status || typeof status !== 'object') return null;
  return status.queueDepths || {
    high: Number(status.workerPendingHigh || 0),
    low: Number(status.workerPendingLow || 0),
    total: Number(status.workerPending || status.pendingClientRequests || 0),
  };
}

const NEVER_CERTIFIED_AGE_THRESHOLD_MS = 72 * 60 * 60 * 1000;

// The perf-certification ledger
// {firstAttemptAt, lastAttemptAt, lastAttemptLoad,
// lastAttemptCv, lastVerdict, lastVerdictAt} could sit at "attempted, never
// certified" for days with nothing surfacing that silence (observed: 4.5 days
// silent). This is SURFACING ONLY — it does not touch the 2ms budget or any
// gate logic; that decision stays with the user, now with a visible clock instead
// of silence. An entry is flagged once its first attempt is more than 72h old AND
// it still has no verdict (lastVerdict === null/undefined).
function _neverCertifiedEntries(ledger, now = Date.now()) {
  if (!ledger || typeof ledger !== 'object') return [];
  const out = [];
  for (const [name, entry] of Object.entries(ledger)) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.lastVerdict != null) continue; // has a verdict -- not "never certified"
    const firstAttemptAt = entry.firstAttemptAt;
    if (!firstAttemptAt) continue; // no attempt recorded yet -- nothing to be silent about
    const firstMs = new Date(firstAttemptAt).getTime();
    if (!Number.isFinite(firstMs)) continue;
    const ageMs = now - firstMs;
    if (ageMs <= NEVER_CERTIFIED_AGE_THRESHOLD_MS) continue;
    out.push({
      name,
      firstAttemptAt,
      lastAttemptAt: entry.lastAttemptAt ?? null,
      ageHours: Math.round((ageMs / (60 * 60 * 1000)) * 10) / 10,
    });
  }
  // Stable order: oldest first attempt (longest-silent) leads.
  out.sort((a, b) => new Date(a.firstAttemptAt).getTime() - new Date(b.firstAttemptAt).getTime());
  return out;
}

// Surfaces
// features whose background-llm calls are stuck hopping to the last-ditch
// branch instead of riding Memda's routing authority — same shape/intent as
// _neverCertifiedEntries above (silence should be visible, not just latched).
// An entry is flagged once its CONSECUTIVE last-ditch streak exceeds 50 calls
// OR has been running for more than 6h since streakSince — either condition
// alone is enough (a slow trickle over days is just as much "always last-ditch"
// as a fast burst).
const BACKGROUND_LLM_STREAK_THRESHOLD = 50;
const BACKGROUND_LLM_STREAK_AGE_THRESHOLD_MS = 6 * 60 * 60 * 1000;

function _alwaysLastDitchEntries(routeStats, now = Date.now()) {
  const features = routeStats && typeof routeStats === 'object' ? routeStats.features : null;
  if (!features || typeof features !== 'object') return [];
  const out = [];
  for (const [feature, entry] of Object.entries(features)) {
    if (!entry || typeof entry !== 'object') continue;
    const streak = Number(entry.lastDitchStreak) || 0;
    if (streak <= 0) continue; // no active streak -- last call (if any) went via Memda
    const streakSinceMs = entry.streakSince ? new Date(entry.streakSince).getTime() : NaN;
    const ageMs = Number.isFinite(streakSinceMs) ? now - streakSinceMs : 0;
    if (streak <= BACKGROUND_LLM_STREAK_THRESHOLD && ageMs <= BACKGROUND_LLM_STREAK_AGE_THRESHOLD_MS) continue;
    out.push({
      feature,
      lastDitchStreak: streak,
      streakSince: entry.streakSince ?? null,
      streakAgeHours: Number.isFinite(streakSinceMs) ? Math.round((ageMs / (60 * 60 * 1000)) * 10) / 10 : null,
      lastMemdaError: entry.lastMemdaError ?? null,
    });
  }
  // Stable order: worst streak leads.
  out.sort((a, b) => b.lastDitchStreak - a.lastDitchStreak);
  return out;
}

// Residual-memory-pressure follow-up: a thin client's lastMemdaError
// (a Portkey 403 that explained everything) was invisible because the only surfacing
// (backgroundLlm.alwaysLastDitch) requires a 50-call/6h streak, and this
// failure never hopped to last-ditch at all (a non-hop failure in
// background-llm.js). This surfaces EVERY feature's stats unconditionally,
// bounded and compact — no threshold gate. Mirrors _alwaysLastDitchEntries's
// null-safe style. Sort: features with a recorded error first (most recent
// error first among those), then by total call volume descending; capped at
// BACKGROUND_LLM_FEATURES_CAP entries so the block stays small.
const BACKGROUND_LLM_FEATURES_CAP = 12;
const BACKGROUND_LLM_ERROR_TRUNCATE_LEN = 200;

function _backgroundLlmFeaturesSummary(routeStats) {
  const features = routeStats && typeof routeStats === 'object' ? routeStats.features : null;
  if (!features || typeof features !== 'object') return [];
  const out = [];
  for (const [feature, entry] of Object.entries(features)) {
    if (!entry || typeof entry !== 'object') continue;
    const lastMemdaError = entry.lastMemdaError != null
      ? String(entry.lastMemdaError).slice(0, BACKGROUND_LLM_ERROR_TRUNCATE_LEN)
      : null;
    out.push({
      feature,
      viaMemda: Number(entry.viaMemda) || 0,
      lastDitch: Number(entry.lastDitch) || 0,
      memdaErrors: Number(entry.memdaErrors) || 0,
      lastDitchStreak: Number(entry.lastDitchStreak) || 0,
      lastMemdaError,
      lastMemdaErrorAt: entry.lastMemdaErrorAt ?? null,
    });
  }
  out.sort((a, b) => {
    const aHasError = a.lastMemdaError != null;
    const bHasError = b.lastMemdaError != null;
    if (aHasError !== bHasError) return aHasError ? -1 : 1;
    if (aHasError && bHasError) {
      const aAt = a.lastMemdaErrorAt ? new Date(a.lastMemdaErrorAt).getTime() : 0;
      const bAt = b.lastMemdaErrorAt ? new Date(b.lastMemdaErrorAt).getTime() : 0;
      if (aAt !== bAt) return bAt - aAt; // most recent error first
    }
    const aVol = a.viaMemda + a.lastDitch;
    const bVol = b.viaMemda + b.lastDitch;
    return bVol - aVol; // higher volume first
  });
  return out.slice(0, BACKGROUND_LLM_FEATURES_CAP);
}

function buildPerfSummary(input = {}) {
  const eventLoop = input.eventLoop || {};
  const pressure = input.pressure || {};
  const mainDb = input.mainDb || { top: [] };
  const syncIo = input.syncIo || { top: [] };
  const dbOwner = input.dbOwner || null;
  const readPool = input.readPool || null;
  const hostPressure = Math.max(0, Math.min(1, Number(pressure.hostPressure) || 0));
  const shedding = pressure.shedding === true;
  const winningTerm = pressure.winningTerm || 'none';
  const ingestAdmission = dbOwner?.ingestAdmission || null;
  // A shedding verdict without its attributable cause is
  // a lint failure elsewhere -- guidance here cites winningTerm rather than a generic
  // "hostPressure is elevated" so a reader knows WHICH signal fired.
  const guidance = shedding
    ? [
        `Shedding is attributed to winningTerm=${winningTerm} (see pressure.inputs).`,
        'Serialize sibling test runs with --test-concurrency=1.',
        'Stagger agent fleets until hostPressure is below 0.5.',
        'Treat OVERSUBSCRIBED blocks as environmental while hostPressure remains elevated.',
        'Do not terminate sibling processes from CTM.',
      ]
    : [];
  // A loop-stall win is a
  // CTM-side problem, not a host one -- the shedding verdict already excluded host load, so
  // the only remaining cause of winningTerm='loop-stall' is CTM's own main thread running
  // late. Name that and point at the action (a CPU profile) instead of host-staggering advice.
  if (shedding && winningTerm === 'loop-stall') {
    guidance.push(
      `Event-loop delay p99 ${pressure.inputs?.loopDelayP99Ms ?? '?'} ms on the CTM main thread — a CTM-side stall, not host load; capture a CPU profile (SIGUSR2).`,
    );
  }
  // A retire/respawn oscillation is invisible to the
  // shedding verdict by construction (respawns are pool-internal), so the storm surfaces here
  // -- INDEPENDENT of `shedding`, one line, citing the measured p50 cost.
  if (Number(readPool?.respawnsLast10Min) >= 20) {
    guidance.push(
      `Read-pool respawn storm: ${readPool.respawnsLast10Min} respawns in 10 min (p50 ${readPool.respawnMs?.p50 ?? 0} ms) — retire/respawn oscillation; see pressure.inputs.`,
    );
  }

  return {
    generatedAt: Date.now(),
    headline: {
      busyPct: Number(eventLoop.busyPct) || 0,
      maxBlockMs: Number(eventLoop.maxBlockMs) || 0,
      unknownSharePct: Number(eventLoop.unknownSharePct) || 0,
      topOps: Array.isArray(eventLoop.topOps) ? eventLoop.topOps.slice(0, 3) : [],
      walBytes: Math.max(0, Number(input.wal?.lastSizeBytes) || 0),
      dbOwnerQueueDepths: _queueDepths(dbOwner),
      readPoolQueueDepths: readPool?.queueDepths || null,
      primaryRssBytes: Math.max(0, Number(input.memory?.primaryRssBytes) || 0),
    },
    // Exposed VERBATIM -- the same object lifecycle.pressure reads, so a contract
    // test can assert deep-equal between the two endpoints. hostPressure/shedding/pauseBatch
    // above stay as flattened top-level fields for existing consumers; this is additive.
    pressure,
    hostPressure,
    shedding,
    pauseBatch: pressure.pauseBatch === true,
    ingestAdmission,
    ingestParked: ingestAdmission?.tier === 'hard',
    ingestParkReason: ingestAdmission?.tier === 'hard' ? String(ingestAdmission.reason || 'unknown') : '',
    mainDb,
    syncIo,
    wal: input.wal || null,
    workers: { dbOwner, readPool },
    // CPU per main-thread timer, { [namedInterval]: { count, userMs, systemMs } }.
    // Empty object when CTM_PERF_ATTRIBUTION=0 or no named timer has ticked yet.
    mainTimers: { cpuByTimer: input.mainTimers?.cpuByTimer || {} },
    // Per-reason session-list broadcast counters, { [reason]: { calls,
    // suppressed, coalesced, flushes, serialized, elided } } — see lib/broadcast-reason-stats.js.
    // Empty object when CTM_PERF_ATTRIBUTION=0.
    broadcast: { byReason: input.broadcast?.byReason || {} },
    // Passive child-process census, { main, worktreeWorker };
    // null when CTM_PERF_ATTRIBUTION=0 or the caller passed nothing (lib/spawn-attribution.js).
    spawns: input.spawns || null,
    insertChunkHoldMs: dbOwner?.insertChunkHoldMs || null,
    writeLock: input.writeLock || null,
    mainWriteEscapes: input.mainWriteEscapes || null,
    degraded: input.degraded || null,
    memory: input.memory || null,
    providerIndex: input.providerIndex || null,
    typingInteractions: input.typingInteractions || { interactions: [], providers: {} },
    codexInputTraces: input.codexInputTraces || { interactions: [], providers: {} },
    typingLatencyFlags: input.typingLatencyFlags || {},
    guidance,
    // Surfacing only -- see _neverCertifiedEntries above.
    perfCertification: {
      neverCertified: _neverCertifiedEntries(input.perfCertificationLedger, input.now),
    },
    // Surfacing only -- see _alwaysLastDitchEntries above.
    backgroundLlm: {
      alwaysLastDitch: _alwaysLastDitchEntries(input.backgroundLlmRouteStats, input.now),
      // Surfacing only -- see _backgroundLlmFeaturesSummary above.
      features: _backgroundLlmFeaturesSummary(input.backgroundLlmRouteStats),
    },
    // Cloud-backed transcript roots, classified
    // once at boot (lib/transcript-roots.js) -- surfacing only, no per-call cost here.
    transcriptRoots: Array.isArray(input.transcriptRoots) ? input.transcriptRoots : [],
    // The
    // headless terminal worker's own event-loop lag -- census found this measured nowhere
    // (monitorEventLoopDelay only ran on main). Surfacing only, no decision reads it.
    headlessWorker: input.headlessWorker || { maxMs: 0, p99Ms: 0, opQueueDepth: 0, at: 0 },
  };
}

module.exports = { buildPerfSummary };
