'use strict';

const ADMISSION_TIER = Object.freeze({ normal: 0, soft: 1, hard: 2 });
const ADMISSION_TIER_NAME = Object.freeze(['normal', 'soft', 'hard']);
const ADMISSION_CELL_COUNT = 4;

function createIngestAdmissionSignal(buffer = null) {
  const shared = buffer || new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * ADMISSION_CELL_COUNT);
  const view = new Int32Array(shared);
  return {
    buffer: shared,
    publish(status = {}) {
      Atomics.store(view, 0, ADMISSION_TIER[status.tier] ?? 0);
      Atomics.store(view, 1, Math.max(0, Math.ceil((Number(status.walBytes) || 0) / 1024)));
      Atomics.store(view, 2, Math.max(0, Math.round(Number(status.sojournMs) || 0)));
      Atomics.store(view, 3, Math.max(0, Math.round(Number(status.transitions) || 0)));
    },
    snapshot() {
      return {
        tier: ADMISSION_TIER_NAME[Math.max(0, Math.min(2, Atomics.load(view, 0)))] || 'normal',
        walBytes: Math.max(0, Atomics.load(view, 1)) * 1024,
        sojournMs: Math.max(0, Atomics.load(view, 2)),
        transitions: Math.max(0, Atomics.load(view, 3)),
      };
    },
  };
}

function createIngestAdmissionController(options = {}) {
  const enabled = options.enabled !== false;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const softWalBytes = Math.max(0, Number(options.softWalBytes ?? process.env.CTM_INGEST_SOFT_WAL_BYTES) || 32 * 1024 * 1024);
  const hardWalBytes = Math.max(softWalBytes, Number(options.hardWalBytes ?? process.env.CTM_INGEST_HARD_WAL_BYTES) || 128 * 1024 * 1024);
  const softSojournMs = Math.max(0, Number(options.softSojournMs ?? process.env.CTM_INGEST_SOJOURN_SOFT_MS) || 100);
  const hardSojournMs = Math.max(softSojournMs, Number(options.hardSojournMs ?? process.env.CTM_INGEST_SOJOURN_HARD_MS) || 1000);
  const softSojournSustainMs = Math.max(0, Number(
    options.softSojournSustainMs ?? process.env.CTM_INGEST_SOJOURN_SOFT_SUSTAIN_MS,
  ) || 1000);
  const softDelayMs = Math.max(0, Number(options.softDelayMs ?? process.env.CTM_INGEST_SOFT_DELAY_MS) || 50);
  const recoverySamples = Math.max(1, Number(options.recoverySamples) || 2);
  let healthySamples = 0;
  let softSojournSince = null;
  let state = {
    enabled,
    tier: 'normal',
    parked: false,
    reason: '',
    walBytes: 0,
    sojournMs: 0,
    chunkMultiplier: 1,
    delayMs: 0,
    transitions: 0,
  };

  function sample({ walBytes = 0, sojournMs = 0 } = {}) {
    const wal = Math.max(0, Number(walBytes) || 0);
    const sojourn = Math.max(0, Number(sojournMs) || 0);
    if (sojourn >= softSojournMs) {
      if (softSojournSince === null) softSojournSince = now();
    } else {
      softSojournSince = null;
    }
    const sustainedSoftSojourn = softSojournSince !== null
      && now() - softSojournSince >= softSojournSustainMs;
    let tier = !enabled ? 'normal'
      : (wal >= hardWalBytes || sojourn >= hardSojournMs ? 'hard'
        : (wal >= softWalBytes || sustainedSoftSojourn ? 'soft' : 'normal'));
    let recovering = false;
    if (tier === 'normal' && state.tier !== 'normal') {
      healthySamples += 1;
      if (healthySamples < recoverySamples) {
        tier = state.tier;
        recovering = true;
      }
    } else {
      healthySamples = 0;
    }
    const reason = tier === 'normal' ? ''
      : (recovering ? state.reason
        : (wal >= (tier === 'hard' ? hardWalBytes : softWalBytes) ? 'wal' : 'sojourn'));
    const changed = tier !== state.tier || reason !== state.reason;
    state = {
      enabled,
      tier,
      parked: tier === 'hard',
      reason,
      walBytes: wal,
      sojournMs: sojourn,
      chunkMultiplier: tier === 'normal' ? 1 : 0.5,
      delayMs: tier === 'soft' ? softDelayMs : 0,
      transitions: state.transitions + (changed ? 1 : 0),
    };
    return { ...state };
  }

  return { sample, getStatus: () => ({ ...state }) };
}

// A2 fix for the boot-wedge case: tier=hard only ever PARKED bulk
// work; nothing in that path shrank the WAL FILE itself. Periodic PASSIVE
// checkpoints elsewhere backfill frames but leave the file at its high-water mark
// — a large WAL with `log:0` (zero live frames) still
// reported hard tier forever, because nothing ever ran a TRUNCATE checkpoint. This
// controller runs a rate-limited, single-flight TRUNCATE checkpoint whenever the
// sampler observes hard tier for reason 'wal', so the tier can actually recover
// instead of absorbing. `runCheckpoint` is injected so this stays a pure,
// worker/db-free unit under test — db-owner-worker.js supplies the real
// db.checkpointWal('TRUNCATE') + fs.statSync before/after.
function createHardTierWalRepairController(options = {}) {
  const enabled = options.enabled !== false;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  // Floor 5000ms even if configured lower — this repair does real I/O against the
  // write handle and must never become a per-sample cost (see ingest-admission.js
  // module note: sampling stays cheap, repair is rate-limited and async to it).
  const intervalMs = Math.max(5000, Number(options.intervalMs) || 30000);
  const runCheckpoint = typeof options.runCheckpoint === 'function' ? options.runCheckpoint : null;
  const onResult = typeof options.onResult === 'function' ? options.onResult : () => {};
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  let inFlight = false;
  // Sentinel is -Infinity, not 0 — `now()` legitimately returns 0 as a real
  // timestamp in fake-clock tests, so 0 cannot double as "never run yet".
  let lastRunAt = -Infinity;

  function maybeRepair(status = {}) {
    if (!enabled || !runCheckpoint) return { attempted: false, reason: 'disabled' };
    if (status.tier !== 'hard' || status.reason !== 'wal') return { attempted: false, reason: 'not-applicable' };
    if (inFlight) return { attempted: false, reason: 'in-flight' };
    const nowTs = now();
    if (nowTs - lastRunAt < intervalMs) {
      return { attempted: false, reason: 'rate-limited' };
    }
    inFlight = true;
    lastRunAt = nowTs;
    try {
      const outcome = runCheckpoint();
      onResult(outcome);
      return { attempted: true, outcome };
    } catch (err) {
      // Never let a checkpoint failure interrupt the dispatch path — log and move on;
      // the next rate-limit window will retry.
      onError(err);
      return { attempted: true, error: err };
    } finally {
      inFlight = false;
    }
  }

  return { maybeRepair };
}

module.exports = {
  createIngestAdmissionController,
  createIngestAdmissionSignal,
  createHardTierWalRepairController,
};
