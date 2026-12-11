'use strict';

// The codes a read-pool
// rejection carries when the POOL could not run an op — its own admission state (disabled, breaker
// open, lane full, no pool registered, or a timeout), never anything about the requested data. A
// rejection carrying one of these is answered by falling back to the serial write queue; anything
// else (a genuine query error such as /no such table/) propagates. Mirrors server/init/05.js's
// S.READ_POOL_ADMISSION_ERROR_CODES; CTM_READ_POOL_INACTIVE is the additional code
// lib/read-pool-client.js's requestOnActiveReadPool rejects when no pool is registered.
const READ_POOL_UNAVAILABLE_ERROR_CODES = new Set([
  'QUEUE_FULL',
  'CTM_READ_POOL_DISABLED',
  'CTM_READ_POOL_INACTIVE',
  'CTM_READ_POOL_REQUEST_EXPIRED',
  'CTM_READ_POOL_BREAKER_OPEN',
  'CTM_READ_POOL_UNAVAILABLE',
  'CTM_READ_POOL_SLOT_TIMEOUT',
  'CTM_READ_POOL_WAIT_BUDGET_EXCEEDED',
]);

function createMediaJournalProjector(runDbWorkerOp) {
  return (entry, projection = {}) => {
    const urgent = entry.projectionPriority === 'urgent' || projection.urgent;
    const effectiveEntry = urgent && entry.projectionPriority !== 'urgent'
      ? { ...entry, projectionPriority: 'urgent' }
      : entry;
    return runDbWorkerOp('runDbMutation', {
      action: 'applyMediaJournalEntry',
      args: [effectiveEntry],
    }, {
      priority: urgent ? 'urgent' : 'low',
      requestClass: urgent ? 'user-blocking' : 'background',
      timeoutMs: urgent ? 10_000 : 30_000,
    });
  };
}

function buildMediaStoreOptions({
  dataDir, bootId, registry, assertDraftOwner, runDbWorkerOp, runReadPoolOp, getDbPath, onDrainProgress,
  currentOwnerId, isSameOwnerLineage,
}) {
  return {
    dataDir,
    bootId,
    loadUploadRequests: () => registry.uploadRequests || [],
    loadDrafts: () => registry.drafts || [],
    // Permanent deletion markers loaded through the registry op (db.js
    // listPurgedDraftAttachmentIds) — resolved before rememberDraft merges pending journal records.
    loadPurgedDraftIds: () => registry.purgedDraftIds || [],
    // Verified owner-lineage normalization runs through the store's single version
    // allocator at boot, after the highest pending journal version is recovered.
    currentOwnerId,
    isSameOwnerLineage,
    assertDraftOwner,
    cancelDraftDispatch: (sessionId, requestId) => runDbWorkerOp('runDbMutation', {
      action: 'cancelTerminalDraftRequest', args: [sessionId, requestId, { awaitDispatchDecision: true }],
    }, { priority: 'urgent', requestClass: 'user-blocking', timeoutMs: 10_000 }),
    // The cancellation-tombstone lookup is a pure read, so it runs on the read pool (a WAL
    // reader that never waits on the writer) when one is wired, and only falls back to the serial
    // write queue when the pool is unavailable/saturated/expired (or no pool was injected at all —
    // see READ_POOL_UNAVAILABLE_ERROR_CODES). A genuine query error (e.g. /no such table/)
    // propagates: it must never read as "not cancelled". The resolved value is the same boolean the
    // write-queue path returned.
    lookupCancelledDraftRequest: (sessionId, requestId) => {
      const viaWriteQueue = () => runDbWorkerOp(
        'hasTerminalDraftRequestCancellation', { sessionId, requestId }, {
          priority: 'high', requestClass: 'user-blocking', timeoutMs: 10_000,
        });
      if (typeof runReadPoolOp !== 'function' || typeof getDbPath !== 'function') return viaWriteQueue();
      return Promise.resolve()
        .then(() => runReadPoolOp('hasTerminalDraftRequestCancellation', {
          dbPath: getDbPath(), sessionId, requestId,
        }, { requestClass: 'interactive', timeoutMs: 10_000 }))
        .catch((error) => {
          if (READ_POOL_UNAVAILABLE_ERROR_CODES.has(String(error?.code || ''))) return viaWriteQueue();
          throw error;
        });
    },
    // Register
    // drain progress with the load-pressure controller so the media journal participates
    // in the same producer-debt/freshness framework as read-pool-batch/provider-index above.
    onDrainProgress,
    projectEntry: createMediaJournalProjector(runDbWorkerOp),
  };
}

async function prepareMainMediaStore({
  createStore, getDataDir, bootId, runDbWorkerOp, runReadPoolOp, getDbPath, assertDraftOwner,
  onDrainProgress, getCurrentOwnerId, isSameOwnerLineage,
}) {
  const registry = await runDbWorkerOp('loadMediaStoreRegistry', {}, {
    // Listener activation depends on this registry. It is boot-critical
    // maintenance, while the journal projections below remain background work.
    priority: 'high',
    requestClass: 'maintenance',
    timeoutMs: 30_000,
  });
  return createStore(buildMediaStoreOptions({
    dataDir: getDataDir(), bootId, registry, assertDraftOwner, runDbWorkerOp, runReadPoolOp, getDbPath, onDrainProgress,
    // The store
    // is the single draft version allocator. It recovers the highest pending journal version and
    // then applies verified owner-lineage normalization as one journaled mutation — the draft
    // restamp was removed from db.js restampOwnerLineage so the two can never allocate concurrently.
    // getCurrentOwnerId delegates to the existing LAZY, MEMOIZED identity
    // accessor only after the DB is open. It returns no invented hostname/port-derived identity.
    // isSameOwnerLineage is the existing dbModule-free lineage snapshot, not a new DB boundary.
    currentOwnerId: getCurrentOwnerId(), isSameOwnerLineage,
  }));
}

module.exports = { buildMediaStoreOptions, createMediaJournalProjector, prepareMainMediaStore };
