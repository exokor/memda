'use strict';

function finiteDuration(value, fallback, min = 1) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.trunc(number)) : fallback;
}

function createBoundedActionMemoryEmbedder({
  embedBatch,
  timeoutMs = 1500,
  failureThreshold = 2,
  cooldownMs = 60_000,
  logger = console,
  now = () => Date.now(),
} = {}) {
  if (typeof embedBatch !== 'function') return null;
  const deadlineMs = finiteDuration(timeoutMs, 1500);
  const threshold = finiteDuration(failureThreshold, 2);
  const cooldown = finiteDuration(cooldownMs, 60_000);
  let consecutiveFailures = 0;
  let disabledUntil = 0;

  return {
    async embed(texts = []) {
      if (now() < disabledUntil) return null;
      let timer = null;
      try {
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(`action-memory embedding timed out after ${deadlineMs}ms`);
            error.code = 'MEMDA_ACTION_MEMORY_EMBEDDING_TIMEOUT';
            reject(error);
          }, deadlineMs);
          timer.unref?.();
        });
        const vectors = await Promise.race([
          Promise.resolve(embedBatch(texts, { timeoutMs: deadlineMs, logErrors: false })),
          timeout,
        ]);
        if (!Array.isArray(vectors) || vectors.length !== texts.length) throw new Error('action-memory embedding adapter returned no compatible vectors');
        consecutiveFailures = 0;
        return vectors;
      } catch (error) {
        consecutiveFailures += 1;
        if (consecutiveFailures >= threshold) disabledUntil = now() + cooldown;
        logger?.warn?.(`[action-memory] embedding adapter unavailable; using lexical order: ${error.message}`);
        return null;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    getStatus() {
      return { consecutiveFailures, disabledUntil, circuitOpen: now() < disabledUntil };
    },
  };
}

function createConfiguredActionMemoryEmbedder(options = {}) {
  if (options.embedder) {
    return createBoundedActionMemoryEmbedder({
      ...options,
      embedBatch: (texts, requestOptions) => options.embedder.embed(texts, requestOptions),
    });
  }
  // An explicitly supplied adapter is already the configuration signal. Do
  // not probe the global embedding service (which may perform local-provider
  // discovery) before using it.
  if (typeof options.embedBatch === 'function') {
    return createBoundedActionMemoryEmbedder(options);
  }
  let embeddings;
  try { embeddings = require('../embeddings'); } catch { return null; }
  if (!embeddings.getEmbeddingModel?.()) return null;
  return createBoundedActionMemoryEmbedder({
    ...options,
    embedBatch: (texts, requestOptions) => embeddings.batchComputeEmbeddings(texts, requestOptions),
  });
}

module.exports = {
  createBoundedActionMemoryEmbedder,
  createConfiguredActionMemoryEmbedder,
};
