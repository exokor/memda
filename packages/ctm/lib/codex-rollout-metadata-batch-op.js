'use strict';

// The read-pool worker's codexRolloutMetadataBatch op body,
// kept out of workers/read-pool-worker.js itself (lint/file-size-baseline.json has zero
// headroom there). Off-main codex rollout metadata (statSync + 512KB openSync/readSync
// prefix + JSON.parse per path; `~/.codex/sessions` can be Dropbox/CloudStorage-backed) for
// the main-thread session-file walk -- that cost belongs on this worker, never on the main loop.

const MAX_PATHS = 64;
const { readCodexRolloutMetadata, readCodexRolloutMetadataAsync } = require('./session-history');

// `task`/`createCancelCadence`/`assertTaskLive` are the worker's own cancellation plumbing,
// passed through rather than duplicated here (see workers/read-pool-worker.js's call site).
function _batchPaths(payload) {
  const paths = Array.isArray(payload.paths) ? payload.paths : [];
  if (paths.length > MAX_PATHS) {
    const error = new Error(`codexRolloutMetadataBatch accepts at most ${MAX_PATHS} paths`);
    error.code = 'CTM_READ_POOL_CODEX_ROLLOUT_BATCH_TOO_LARGE';
    throw error;
  }
  return paths;
}

// Legacy synchronous entry: retained for an old running worker that lazily loads this module after
// a source integration. NEVER change its return type.
function runCodexRolloutMetadataBatch(payload, task, createCancelCadence, assertTaskLive) {
  const paths = _batchPaths(payload);
  const results = [];
  const cancelCadence = createCancelCadence(() => assertTaskLive(task));
  for (const p of paths) {
    cancelCadence.observe(Buffer.byteLength(String(p || ''), 'utf8'));
    let meta = null;
    try { meta = readCodexRolloutMetadata(p); } catch { meta = null; }
    results.push({ path: p, meta });
  }
  return { results };
}

// The bounded async entry the worker now dispatches: reads a compressed prefix
// per path through readCodexRolloutMetadataAsync, so no main-side exact-size decode or full-frame
// cache population happens. Same 64-path limit, cancellation cadence, result ordering and meta:null
// failure shape as the synchronous export.
async function runCodexRolloutMetadataBatchAsync(payload, task, createCancelCadence, assertTaskLive) {
  const paths = _batchPaths(payload);
  const results = [];
  const cancelCadence = createCancelCadence(() => assertTaskLive(task));
  // The cadence only samples every 500 rows / 64 KiB, and a batch is <= 64 paths, so it never trips
  // on its own here. Re-check liveness explicitly after each awaited read and before returning, so a
  // task cancelled WHILE a metadata read was in flight is surfaced rather than silently completing.
  const assertLive = typeof assertTaskLive === 'function' ? () => assertTaskLive(task) : () => {};
  for (const p of paths) {
    cancelCadence.observe(Buffer.byteLength(String(p || ''), 'utf8'));
    let meta = null;
    try { meta = await readCodexRolloutMetadataAsync(p); } catch { meta = null; }
    assertLive();
    results.push({ path: p, meta });
  }
  assertLive();
  return { results };
}

module.exports = { runCodexRolloutMetadataBatch, runCodexRolloutMetadataBatchAsync, MAX_PATHS };
