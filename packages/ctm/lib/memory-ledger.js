'use strict';

function _bytes(value) {
  return Math.max(0, Math.floor(Number(value) || 0));
}

function _workerRows(workers) {
  const rows = [];
  for (const [owner, value] of Object.entries(workers || {})) {
    const items = Array.isArray(value) ? value : value ? [value] : [];
    for (const item of items) rows.push({ owner, ...(item || {}) });
  }
  return rows;
}

function buildMemoryLedger(input = {}) {
  const processMemory = input.processMemory || {};
  const primaryRssBytes = _bytes(processMemory.rss);
  const processTreeRssBytes = Math.max(primaryRssBytes, _bytes(input.processTreeRssBytes));
  const mainHeapBytes = _bytes(processMemory.heapUsed);
  // Node documents arrayBuffers as a subset of external. Keep it visible, but do
  // not add it twice to the RSS reconciliation.
  const mainExternalBytes = _bytes(processMemory.external);
  const mainArrayBufferBytes = _bytes(processMemory.arrayBuffers);
  const caches = {};
  let cacheOwnerBytes = 0;
  for (const [owner, status] of Object.entries(input.caches || {})) {
    const bytes = _bytes(status?.bytes);
    caches[owner] = { ...(status || {}), bytes };
    cacheOwnerBytes += bytes;
  }

  const workerRows = _workerRows(input.workers);
  let workerHeapBytes = 0;
  let workerExternalBytes = 0;
  let workerArrayBufferBytes = 0;
  let childHeapBytes = 0;
  let childExternalBytes = 0;
  let childProcessRssBytes = 0;
  let openSqliteConnections = 0;
  let retiredListed = 0;
  for (const row of workerRows) {
    // A worker the pool has already retired
    // (lib/read-pool-client.js `close()` / `retireIdleWorkers`) is a dead isolate -- its
    // last-known telemetry is a ghost of a heap that no longer exists. Counting it here
    // double-books memory the pool itself no longer holds. `retiredListed` keeps that count
    // visible (so a reader can see how many rows were excluded) without folding it into the
    // live sums below.
    if (row.retired === true) {
      retiredListed += 1;
      continue;
    }
    const isThread = row.kind === 'thread'
      || row.owner === 'readPool'
      || row.owner === 'workerThreads'
      || row.owner === 'dbOwner';
    if (isThread) {
      workerHeapBytes += _bytes(row.heapUsed);
      workerExternalBytes += _bytes(row.external);
      workerArrayBufferBytes += _bytes(row.arrayBuffers);
    } else {
      childHeapBytes += _bytes(row.heapUsed);
      childExternalBytes += _bytes(row.external);
    }
    openSqliteConnections += _bytes(row.openConnections);
    if (!isThread) {
      childProcessRssBytes += _bytes(row.rss);
    }
  }

  const namedRetainedBytes = mainHeapBytes + mainExternalBytes + workerHeapBytes + workerExternalBytes;
  const residualNativeBytes = Math.max(0, primaryRssBytes - namedRetainedBytes);
  // Worker isolate snapshots arrive asynchronously, so they are not guaranteed to be from the
  // same instant as the primary RSS sample. Preserve the arithmetic discrepancy instead of
  // silently making an impossible sample look fully reconciled.
  const reconciliationOverageBytes = Math.max(0, namedRetainedBytes - primaryRssBytes);
  const reconciliationDeltaBytes = primaryRssBytes - namedRetainedBytes;
  const unattributedTreeRssBytes = Math.max(0, processTreeRssBytes - primaryRssBytes - childProcessRssBytes);

  // Physical-footprint truth across the tree, once
  // the 60s sweep (lib/session-resource-sampler.js `_sample`) is sampling per-role footprints
  // instead of only the on-demand main-process sample. `input.footprints` is the caller-built
  // { treeFootprintBytes, knownFootprintBytes } pair (server.js assembles it from the sweep's
  // `platform`/`sessions[].footprintMB` roles) -- optional and additive, so a caller that has
  // not wired it through yet gets `null` fields rather than a throw.
  const footprints = input.footprints && typeof input.footprints === 'object' ? input.footprints : null;
  const treeFootprintBytes = footprints && footprints.treeFootprintBytes != null
    ? _bytes(footprints.treeFootprintBytes)
    : null;
  const knownFootprintBytes = footprints && footprints.knownFootprintBytes != null
    ? _bytes(footprints.knownFootprintBytes)
    : null;
  const unattributedTreeFootprintBytes = treeFootprintBytes != null && knownFootprintBytes != null
    ? Math.max(0, treeFootprintBytes - knownFootprintBytes)
    : null;

  // Shared-process attribution -- see the two
  // returned fields' comments below for what each half means.
  const mirrorAttributedBytesTotal = Array.isArray(input.mirrors)
    ? input.mirrors.reduce((sum, mirror) => sum
      + _bytes(mirror?.estBytes)
      + _bytes(mirror?.revisionStoreBytes)
      + _bytes(mirror?.recentFramesBytes)
      + _bytes(mirror?.liveEvidenceBytes), 0)
    : 0;
  const poolHostFootprintMB = input.poolHostFootprintMB != null && Number.isFinite(Number(input.poolHostFootprintMB))
    ? Number(input.poolHostFootprintMB)
    : null;
  const poolHostBaseMB = poolHostFootprintMB != null
    ? Math.round((poolHostFootprintMB - mirrorAttributedBytesTotal / (1024 * 1024)) * 10) / 10
    : null;

  return {
    primaryRssBytes,
    processTreeRssBytes,
    mainHeapBytes,
    mainExternalBytes,
    mainArrayBufferBytes,
    cacheOwnerBytes,
    caches,
    workerHeapBytes,
    workerExternalBytes,
    workerArrayBufferBytes,
    childHeapBytes,
    childExternalBytes,
    workers: workerRows,
    childProcessRssBytes,
    namedRetainedBytes,
    residualNativeBytes,
    reconciliationOverageBytes,
    reconciliationDeltaBytes,
    reconciliationStatus: reconciliationOverageBytes > 0 ? 'sampling-skew' : 'reconciled',
    // Present (never absent) when footprint data exists, so a reader does not mistake
    // the RSS-based estimate for the more precise dedup'd-page footprint measurement.
    unattributedTreeRssBytes: treeFootprintBytes != null ? null : unattributedTreeRssBytes,
    treeFootprintBytes,
    knownFootprintBytes,
    unattributedTreeFootprintBytes,
    openSqliteConnections,
    // Count of worker rows this ledger explicitly excluded from the live sums above
    // because the pool had already retired them (see the loop above). Zero when no input
    // row carries `retired === true` -- not merely absent -- so a reader always sees the
    // count rather than inferring "0 retired" from a missing key.
    retiredListed,
    // macOS `/usr/bin/footprint` physical footprint for the main process, which
    // replaced the
    // suspending `vmmap` reader.
    // Present (never absent) but explicitly `null` — not 0 — when that read failed or the
    // platform doesn't have it, so a reader can't mistake "unsampled" for "zero bytes".
    physFootprintBytes: input.physFootprintBytes == null ? null : _bytes(input.physFootprintBytes),
    // Per-session headless terminal mirror report from the pooled host process
    // (lib/headless-term-service.js `terminals` Map), previously invisible to every
    // diagnostics surface because those mirrors live in a separate process, not this heap.
    mirrors: Array.isArray(input.mirrors) ? input.mirrors : [],
    mirrorEstBytesTotal: Array.isArray(input.mirrors)
      ? input.mirrors.reduce((sum, mirror) => sum + _bytes(mirror?.estBytes), 0)
      : 0,
    // Every byte this ledger can now explicitly
    // attribute to a session's mirror (estBytes) PLUS the previously-invisible per-session
    // state getMirrorsReport() now also reports (revisionStoreBytes, recentFramesBytes,
    // liveEvidenceBytes) -- the number a later residual-gap analysis starts
    // from, instead of re-deriving it from mirrorEstBytesTotal alone.
    mirrorAttributedBytesTotal,
    // poolHostBaseMB isolates the pooled host's OWN process overhead (module load, xterm
    // module weight, node runtime) from every session-attributed byte above -- input.
    // poolHostFootprintMB is the caller's platform.sessionHostPool.footprintMB sweep sample
    // (server.js). `null`, never a fabricated number, when the sweep hasn't sampled the pool
    // host yet (footprint unknown), matching physFootprintBytes' own null-not-zero contract.
    poolHostBaseMB,
    // Gauges for the pools flagged as invisible to this ledger --
    // archive-store pending backlog (scrollback-archive-store.js), sessionDiagnostics
    // ring count, and _terminalTailState count. New optional field, backward compatible:
    // absent/malformed input yields {} rather than throwing.
    pools: (input.pools && typeof input.pools === 'object') ? { ...input.pools } : {},
  };
}

module.exports = { buildMemoryLedger };
