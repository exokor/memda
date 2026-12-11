'use strict';

// Windowed model-sync diagnostics.
//
// The reporter that used to live in lib/coding-agent-models.js deduped FOREVER: a process-lifetime
// Set meant a failure repeating on every 5 s model-sync tick logged exactly once per boot, so a
// total model-sync outage looked like a single harmless blip. Dedup-forever cannot tell "happened
// once" from "still happening" — the alarm was not silent, it was lying.
//
// This reporter emits the FIRST occurrence of a key immediately (count 1) and then re-emits at most
// once per MODEL_SYNC_DIAGNOSTIC_REPEAT_MS, carrying `count` = the number of occurrences since the
// previous emit. A persisting 5 s-tick failure therefore produces at most 24 h / 15 min = 96 lines
// per key per day, each one stating how many ticks it stood for.
//
// The clock is injected (`now`) so the window is testable without real time; lib/coding-agent-models.js
// passes the same `modelSyncNow` source it already uses for slice timing.

const MODEL_SYNC_DIAGNOSTIC_REPEAT_MS = 15 * 60_000;

// sink(diagnostic) is called for each EMITTED diagnostic; when sink is not a function, emits
// console.warn(`[coding-agent-models] Model sync deferred (${reason})${message ? `: ${message}` : ''}${count > 1 ? ` (x${count} since last report)` : ''}`).
// diagnostic = { reason, generation, message, count }.
function createModelSyncDiagnosticReporter({ sink = null, now = () => Date.now(), repeatMs = MODEL_SYNC_DIAGNOSTIC_REPEAT_MS } = {}) {
  const states = new Map(); // key -> { pending: occurrences since the last emit, lastEmitAt: ms }
  const sinkFailuresReported = new Set(); // key -> the sink failure for this key was already surfaced

  function _emit(key, reason, generation, message, count) {
    const diagnostic = { reason, generation, message, count };
    if (typeof sink === 'function') {
      try {
        sink(diagnostic);
      } catch (err) {
        // REPORT: a diagnostic sink failure must not break model sync
        if (!sinkFailuresReported.has(key)) {
          sinkFailuresReported.add(key);
          console.warn('[coding-agent-models] Model sync diagnostic sink failed:', err?.message || err);
        }
      }
      return true;
    }
    console.warn(`[coding-agent-models] Model sync deferred (${reason})${message ? `: ${message}` : ''}${count > 1 ? ` (x${count} since last report)` : ''}`);
    return true;
  }

  // report() → true when a diagnostic was emitted, false when it was counted into the open window.
  function report(reason, err, generation, intent = null) {
    const base = err?.message || (err ? String(err) : '');
    const key = `${reason}:${base}`;
    const message = base + (intent ? ` [${String(intent.id).slice(0, 8)} ${intent.modelId || ''} ${intent.modelSource || ''}]` : '');
    const state = states.get(key);
    if (!state) {
      states.set(key, { pending: 0, lastEmitAt: now() });
      return _emit(key, reason, generation, message, 1);
    }
    state.pending += 1;
    if (now() - state.lastEmitAt < repeatMs) return false;
    const count = state.pending;
    state.pending = 0;
    state.lastEmitAt = now();
    return _emit(key, reason, generation, message, count);
  }

  return { report };
}

module.exports = { MODEL_SYNC_DIAGNOSTIC_REPEAT_MS, createModelSyncDiagnosticReporter };
