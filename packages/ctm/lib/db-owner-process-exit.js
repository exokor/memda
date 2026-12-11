'use strict';

// The one exit-door SEQUENCE
// every clean-process-exit path funnels through -- checkpoint, then close every DB-owner
// worker, then close the main-thread handle -- instead of each call site (shutdown(),
// apiRestartCtm(), and every _exitForLaunchdRestart caller) inlining its own copy. Pure
// orchestration: server.js's own checkpoint/close-workers/close-db functions (closures over
// its private module state) are injected rather than required here, so this stays a plain,
// dependency-free sequencer. Kept out of server.js so its file-size ratchet (server.js has
// frozen-length history) isn't forced to trade this instrumentation against something else.
async function closeDbForProcessExit(reason, {
  timeoutMs = 5000,
  checkpointTimeoutMs = 2000,
  checkpoint,
  closeWorkers,
  closeMainDb,
  measureAsync: injectedMeasureAsync,
} = {}) {
  const measureAsync = typeof injectedMeasureAsync === 'function' ? injectedMeasureAsync : (label, fn) => fn();
  // 'wal-checkpoint'/'close-db-workers'/'db-close' are the same _restartProfile labels these
  // steps carried inline at their old call sites -- tests/restart-teardown-profile.test.js
  // source-asserts all three are still timed here, now that this door owns them.
  const checkpointResult = await measureAsync('wal-checkpoint', () => checkpoint(reason, { timeoutMs: checkpointTimeoutMs }));
  const { workers } = await measureAsync('close-db-workers', () => closeWorkers(reason, timeoutMs));
  await measureAsync('db-close', async () => closeMainDb());
  // Fails CLOSED: 'clean' requires positive evidence from at least one DB-owner worker.
  // An EMPTY list is not "everything closed cleanly" -- it means no worker close was observed
  // (worker disabled, never created, or an unreported failure), which reports as 'skipped'.
  return { clean: workers.length > 0 && workers.every((w) => w.closed === 'clean'), checkpoint: checkpointResult, workers };
}

// The `dbClose` value _exitForLaunchdRestart needs to pick its exit mode -- 'clean' when
// every DB-owner worker closed cleanly, 'skipped' when no worker close was observed at all,
// otherwise the first non-clean outcome seen (falling back to 'timed_out').
function dbCloseOutcome(dbExit) {
  if (dbExit.clean) return 'clean';
  if (!dbExit.workers.length) return 'skipped'; // no worker close observed -- reports 'skipped'
  return dbExit.workers.find((w) => w.closed !== 'clean')?.closed || 'timed_out';
}

module.exports = { closeDbForProcessExit, dbCloseOutcome };
