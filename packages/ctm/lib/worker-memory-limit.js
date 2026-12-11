'use strict';

// Detects Node's own resourceLimits-triggered worker termination — the exact string both the
// read-pool and ctm-db-worker logs show for an OOM-killed worker_thread ("Worker terminated due
// to reaching memory limit: JS heap out of memory"), as opposed to a normal crash/exit. Shared
// so both worker clients (lib/read-pool-client.js, lib/db-owner-worker-client.js) classify
// worker deaths identically.
function isWorkerMemoryLimitError(err) {
  return /reaching memory limit/i.test(String(err?.message || err || ''));
}

module.exports = { isWorkerMemoryLimitError };
