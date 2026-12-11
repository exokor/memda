'use strict';

function createConversationImportProgressTracker(options = {}) {
  const windowSize = Math.max(1, Number(options.windowSize || 3));
  const progressThresholdBytes = Math.max(1, Number(options.progressThresholdBytes || 64 * 1024));
  const baseDelayMs = Math.max(1, Number(options.baseDelayMs || 5_000));
  const maxDelayMs = Math.max(baseDelayMs, Number(options.maxDelayMs || 5 * 60_000));
  const states = new Map();

  function record(sourceId, bytesAdvanced) {
    const id = String(sourceId || '').trim();
    if (!id) return { lowProgress: false, backoffMs: 0, changed: false };
    const previous = states.get(id) || { samples: [], lowProgress: false, streak: 0, backoffMs: 0 };
    const samples = previous.samples.concat(Math.max(0, Number(bytesAdvanced || 0))).slice(-windowSize);
    const windowBytes = samples.reduce((sum, value) => sum + value, 0);
    let lowProgress = previous.lowProgress;
    let streak = previous.streak;
    let backoffMs = previous.backoffMs;

    if (windowBytes >= progressThresholdBytes) {
      lowProgress = false;
      streak = 0;
      backoffMs = 0;
    } else if (samples.length >= windowSize) {
      lowProgress = true;
      streak = previous.lowProgress ? previous.streak + 1 : 1;
      backoffMs = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.max(0, streak - 1)));
    }

    const state = { samples, windowBytes, lowProgress, streak, backoffMs, updatedAt: Date.now() };
    states.set(id, state);
    return {
      ...state,
      changed: lowProgress !== previous.lowProgress || backoffMs !== previous.backoffMs,
    };
  }

  function snapshot(sourceId) {
    if (sourceId != null) return states.get(String(sourceId || '').trim()) || null;
    return Array.from(states.entries()).map(([id, state]) => ({ sourceId: id, ...state }));
  }

  function clear(sourceId) {
    states.delete(String(sourceId || '').trim());
  }

  return { record, snapshot, clear };
}

module.exports = { createConversationImportProgressTracker };
