'use strict';

const COUNTER_NAMES = Object.freeze([
  'memda_history_audit_flip_total',
  'memda_history_adopted_island_total',
  'memda_history_prepend_novisible_total',
  'memda_history_scrollback_dropped_total',
  'memda_history_jump_present_click_total',
  // Passive-telemetry twin of the client
  // allowlist in public/js/memda-session.js's recordMemdaHistoryRepairMetric — no ordering
  // behavior change, this only lets the server accept/count the client's beacon.
  'memda_conv_order_inversion_total',
]);

const counters = Object.fromEntries(COUNTER_NAMES.map((name) => [name, 0]));
const turnFailureCounters = { internal: 0, provider: 0 };
const projectionRepairCounters = {
  dispatched: 0,
  repaired: 0,
  noop: 0,
  deferred: 0,
  failed: 0,
  budget_exhausted: 0,
};
const recordedTurnFailures = new Set();
let projectionHealth = {
  invalid_manifests: [],
  oldest_invalid_age_seconds: 0,
  invalid_manifest_alert: false,
  suspectManifests: 0,
};

function record(values = {}) {
  for (const name of COUNTER_NAMES) {
    const increment = Math.max(0, Math.min(10_000, Number(values[name]) || 0));
    if (increment > 0) counters[name] += increment;
  }
  return snapshot();
}

function snapshot() {
  return {
    ...counters,
    memda_turn_failed_total: { ...turnFailureCounters },
    memda_projection_repair_total: { ...projectionRepairCounters },
    ...projectionHealth,
  };
}

function resetForTests() {
  for (const name of COUNTER_NAMES) counters[name] = 0;
  turnFailureCounters.internal = 0;
  turnFailureCounters.provider = 0;
  for (const status of Object.keys(projectionRepairCounters)) projectionRepairCounters[status] = 0;
  recordedTurnFailures.clear();
  projectionHealth = {
    invalid_manifests: [],
    oldest_invalid_age_seconds: 0,
    invalid_manifest_alert: false,
    suspectManifests: 0,
  };
}

function recordProjectionRepair(status) {
  const key = String(status || 'failed');
  if (!Object.prototype.hasOwnProperty.call(projectionRepairCounters, key)) return false;
  projectionRepairCounters[key] += 1;
  return true;
}

function recordTurnFailure({
  turnId,
  sessionId,
  source,
  error,
  logger = console,
} = {}) {
  const normalizedTurnId = String(turnId || '').trim();
  const normalizedSessionId = String(sessionId || '').trim();
  const key = normalizedTurnId
    ? `${normalizedSessionId}\0${normalizedTurnId}`
    : `${normalizedSessionId}\0${String(error?.code || '')}\0${String(error?.message || '')}`;
  if (recordedTurnFailures.has(key)) return false;
  recordedTurnFailures.add(key);
  if (recordedTurnFailures.size > 4096) {
    const oldest = recordedTurnFailures.values().next().value;
    if (oldest) recordedTurnFailures.delete(oldest);
  }
  const normalizedSource = source === 'provider' ? 'provider' : 'internal';
  turnFailureCounters[normalizedSource] += 1;
  const code = String(error?.code || 'UNKNOWN');
  const stack = String(error?.stack || error?.message || error || '');
  const providerRaw = String(error?.providerError?.rawMessage || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  logger.error(
    `[memda-turn] failed session=${normalizedSessionId || '(unknown)'} `
      + `turn=${normalizedTurnId || '(unknown)'} code=${code} source=${normalizedSource}`
      + (providerRaw ? ` provider_error=${JSON.stringify(providerRaw)}` : ''),
    stack,
  );
  return true;
}

function setProjectionHealth({
  invalidManifests,
  oldestInvalidAgeSeconds,
  suspectManifests,
} = {}) {
  const rows = Array.isArray(invalidManifests) ? invalidManifests : [];
  const ageSeconds = Math.max(0, Number(oldestInvalidAgeSeconds) || 0);
  // Prefer the caller's precomputed suspectManifests (projectionManifestHealth
  // already derives it); fall back to summing the raw rows so a caller that only passes
  // invalidManifests (e.g. an older/alternate producer) still surfaces the count.
  const suspectCount = Number.isFinite(Number(suspectManifests))
    ? Math.max(0, Number(suspectManifests))
    : rows.filter((row) => String(row?.status || '') === 'suspect')
      .reduce((sum, row) => sum + Math.max(0, Number(row?.count) || 0), 0);
  projectionHealth = {
    invalid_manifests: rows.slice(0, 100).map((row) => ({
      status: String(row?.status || ''),
      error: String(row?.error || ''),
      count: Math.max(0, Number(row?.count) || 0),
    })),
    oldest_invalid_age_seconds: ageSeconds,
    invalid_manifest_alert: ageSeconds > 15 * 60,
    suspectManifests: suspectCount,
  };
  return snapshot();
}

module.exports = {
  COUNTER_NAMES,
  record,
  recordTurnFailure,
  recordProjectionRepair,
  resetForTests,
  setProjectionHealth,
  snapshot,
};
