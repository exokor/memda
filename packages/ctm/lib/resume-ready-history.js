'use strict';

const { estimateResumeReadyMs } = require('./input-readiness');

function createResumeReadyEstimator({
  readHistory,
  now = Date.now,
  cacheTtlMs = 10 * 60_000,
} = {}) {
  if (typeof readHistory !== 'function') throw new TypeError('readHistory must be a function');
  const cache = new Map();

  async function historyFor(agentType) {
    const key = String(agentType || '').trim().toLowerCase() || 'unknown';
    const at = now();
    const existing = cache.get(key);
    if (existing?.history && existing.expiresAt > at) return existing.history;
    if (existing?.pending) return existing.pending;

    const pending = Promise.resolve()
      .then(() => readHistory(key))
      .then((history) => {
        const normalized = Array.isArray(history) ? history.slice(0, 50) : [];
        cache.set(key, { history: normalized, expiresAt: now() + cacheTtlMs, pending: null });
        return normalized;
      })
      .catch(() => {
        cache.set(key, { history: [], expiresAt: now() + cacheTtlMs, pending: null });
        return [];
      });
    cache.set(key, { history: null, expiresAt: 0, pending });
    return pending;
  }

  async function estimate({ agentType, fileSizeBytes } = {}) {
    const history = await historyFor(agentType);
    return estimateResumeReadyMs({ agentType, fileSizeBytes, history });
  }

  return { estimate };
}

module.exports = { createResumeReadyEstimator };
