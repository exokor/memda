'use strict';

// Persists per-run
// redrive/provider-call spend so it survives past the run's own transcript.
// Reuses the SAME brain KV mechanism coding/session-workspaces.js already
// uses for coding-session state (`brain.getKv`/`brain.setKv`, backed by the
// existing generic `kv_store` table) — no new schema, no migration. Keyed
// by run id so every run gets its own row (append-only in effect: distinct
// runs never collide on the same key).
//
// WRITE-BEHIND ONLY: persistRunMetricsWriteBehind schedules the actual brain
// write via setImmediate so it never runs on the run's hot path, and a slow
// or failing brain write can never delay or alter the run's own result — the
// caller fires this after the run's result object is already fully built.
// A write failure is caught and logged (single console.error line); it must
// never throw back into the caller.

const RUN_METRICS_KEY_PREFIX = 'coding_run_metrics:';

// Observability only, default ON — flip MEMDA_RUN_METRICS_PERSIST=0 to
// disable entirely (e.g. a brain under load). Never gates any behavior
// other than this persistence write.
function isRunMetricsPersistEnabled() {
  return process.env.MEMDA_RUN_METRICS_PERSIST !== '0';
}

function buildRunMetricsRecord({
  runId,
  sessionId = '',
  providerCalls = 0,
  auditRedrives = 0,
  noProgressRedrives = 0,
  redriveTotal = 0,
  now = () => new Date().toISOString(),
} = {}) {
  return {
    run_id: String(runId || ''),
    session_id: sessionId ? String(sessionId) : '',
    provider_calls: Number(providerCalls) || 0,
    audit_redrives: Number(auditRedrives) || 0,
    no_progress_redrives: Number(noProgressRedrives) || 0,
    redrive_total: Number(redriveTotal) || 0,
    created_at: now(),
  };
}

// Schedules the write; returns synchronously (fire-and-forget) — callers
// must never `await` this for run-completion purposes. `scheduleWrite`
// defaults to setImmediate but is injectable for tests that want a
// deterministic drain point instead of racing the event loop.
function persistRunMetricsWriteBehind({
  brain,
  runId,
  sessionId,
  providerCalls,
  auditRedrives,
  noProgressRedrives,
  redriveTotal,
  scheduleWrite = (fn) => setImmediate(fn),
} = {}) {
  if (!isRunMetricsPersistEnabled()) return false;
  if (!brain || typeof brain.setKv !== 'function' || !runId) return false;
  const record = buildRunMetricsRecord({ runId, sessionId, providerCalls, auditRedrives, noProgressRedrives, redriveTotal });
  scheduleWrite(() => {
    try {
      brain.setKv(`${RUN_METRICS_KEY_PREFIX}${record.run_id}`, JSON.stringify(record));
    } catch (err) {
      // REPORT: a run_metrics persistence failure must never affect (or
      // resurface into) the run result it describes — this is
      // observability-only, write-behind, best-effort.
      console.error(`[coding] run_metrics persist failed for run ${record.run_id}: ${err && err.message ? err.message : err}`);
    }
  });
  return true;
}

function readRunMetrics(brain, runId) {
  if (!brain || typeof brain.getKv !== 'function' || !runId) return null;
  try {
    const raw = brain.getKv(`${RUN_METRICS_KEY_PREFIX}${runId}`);
    if (!raw) return null;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
}

module.exports = {
  RUN_METRICS_KEY_PREFIX,
  isRunMetricsPersistEnabled,
  buildRunMetricsRecord,
  persistRunMetricsWriteBehind,
  readRunMetrics,
};
