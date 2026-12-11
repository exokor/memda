'use strict';

// Every main-thread caller of
// getAllSessionFilesAsync must route codex rollout metadata reads through the read-pool
// worker rather than reading them synchronously inline (session-utils.js's
// pushCodexSessionFilesAsync no longer does that read itself -- see its own header comment).
// Kept out of server.js (lint/file-size-baseline.json has zero headroom there); server.js just
// constructs this once with its own _offthreadRead/createReadPoolBreaker and calls the two
// returned functions.

const DEGRADED_WARN_INTERVAL_MS = 10 * 60 * 1000;

function createMainThreadSessionWalk({ offthreadRead, createReadPoolBreaker, getAllSessionFilesAsync, prepareProjectEntries, onDegraded, breakerOptions }) {
  const breaker = createReadPoolBreaker(breakerOptions || { degradeAfter: 2, cooldownMs: 30000 });

  function codexRolloutMetadataBatchOffThread(paths, timeoutMs = 20000) {
    const list = Array.isArray(paths) ? paths : [];
    if (list.length === 0) return Promise.resolve(new Map());
    return offthreadRead({
      breaker,
      op: 'codexRolloutMetadataBatch',
      payload: { paths: list },
      timeoutMs: Math.max(2000, Number(timeoutMs) || 20000),
      onSuccess: (res) => (res && Array.isArray(res.results) ? new Map(res.results.map((r) => [r.path, r.meta || null])) : null),
      onFail: () => null,
    });
  }

  function projectEntriesBatch(items) {
    if (typeof prepareProjectEntries !== 'function') {
      throw Object.assign(new Error('Claude project metadata is unavailable; retry shortly'), {
        code: 'READ_POOL_UNAVAILABLE', statusCode: 503,
      });
    }
    return prepareProjectEntries(items);
  }

  let lastWarnAt = 0;
  async function getAllSessionFilesAsyncOnMain(opts) {
    const results = await getAllSessionFilesAsync({ ...(opts || {}), codexRolloutMetadataBatch: codexRolloutMetadataBatchOffThread, projectEntriesBatch });
    if (results?.codexMetadataDegraded && Date.now() - lastWarnAt >= DEGRADED_WARN_INTERVAL_MS) {
      lastWarnAt = Date.now();
      onDegraded();
    }
    return results;
  }

  return { getAllSessionFilesAsyncOnMain, codexRolloutMetadataBatchOffThread };
}

module.exports = { createMainThreadSessionWalk };
