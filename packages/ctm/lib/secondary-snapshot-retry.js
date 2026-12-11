'use strict';

const MAX_ATTEMPTS = 3;
const DEFAULT_MIN_INTERVAL_MS = 1000;

function finiteInteger(value, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

function reject(reason, state) {
  return { accepted: false, reason, state: state || null };
}

function reduceSecondarySnapshotRetry(previous, input = {}) {
  if (!previous && input.capacityAvailable === false) {
    return reject('ledger-capacity', null);
  }
  const dirtyGeneration = finiteInteger(input.dirtyGeneration);
  if (dirtyGeneration == null) return reject('dirty-generation-invalid', previous);
  const currentDirtyGeneration = finiteInteger(input.currentDirtyGeneration);
  if (currentDirtyGeneration == null) return reject('current-dirty-generation-invalid', previous);
  if (dirtyGeneration !== currentDirtyGeneration) {
    return reject('dirty-generation-not-current', previous);
  }
  const attempt = finiteInteger(input.attempt, { min: 1, max: MAX_ATTEMPTS });
  if (attempt == null) return reject('attempt-invalid', previous);
  const now = Number(input.now);
  if (!Number.isFinite(now) || now < 0) return reject('time-invalid', previous);
  const minIntervalMs = Number.isFinite(Number(input.minIntervalMs))
    ? Math.max(0, Number(input.minIntervalMs))
    : DEFAULT_MIN_INTERVAL_MS;

  const priorGeneration = finiteInteger(previous?.dirtyGeneration);
  const sameGeneration = priorGeneration != null && dirtyGeneration === priorGeneration;
  if (priorGeneration != null && dirtyGeneration < priorGeneration) {
    return reject('dirty-generation-stale', previous);
  }
  const lastAt = Number(previous?.lastAt || 0);
  if (lastAt > 0 && now - lastAt < minIntervalMs) {
    return reject('rate-limited', previous);
  }
  if (sameGeneration) {
    const lastAttempt = finiteInteger(previous?.lastAttempt, { min: 1, max: MAX_ATTEMPTS }) || 0;
    if (attempt <= lastAttempt) return reject('attempt-not-increasing', previous);
  }

  return {
    accepted: true,
    reason: priorGeneration == null
      ? 'started'
      : sameGeneration ? 'advanced' : 'generation-reset',
    state: { dirtyGeneration, lastAttempt: attempt, lastAt: now },
  };
}

module.exports = {
  DEFAULT_MIN_INTERVAL_MS,
  MAX_ATTEMPTS,
  reduceSecondarySnapshotRetry,
};
