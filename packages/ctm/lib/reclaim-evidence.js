'use strict';

// "exit is the reclamation, and it is measured."
// Every read-pool worker retirement and every _trimMemoryPressureCaches sweep journals a
// `{ before, after }` main-process footprint delta so a later doc can decide whether
// process-recycling is worth building at all -- this module only produces the evidence
//
//
// Dependency-injected (sampleFootprintMB/appendParkRecord/scheduleTimer/now) the same way
// lib/server-memory-sampler.js and lib/park-journal.js already are, so the 5s after-sample
// coalescing and the retire-ring arithmetic are unit-testable without real timers or a real
// `footprint` child process
//

const RING_SIZE = 3;
const DEFAULT_AFTER_DELAY_MS = 5000;

function createReclaimRecorder(options = {}) {
  const {
    appendParkRecord,
    journalPath,
    sampleFootprintMB,
    pid = process.pid,
    scheduleTimer = setTimeout,
    now = () => Date.now(),
    afterDelayMs = DEFAULT_AFTER_DELAY_MS,
    logger = console,
  } = options;

  let pendingTimer = null;
  let pendingBatch = [];
  let afterSampleCalls = 0;
  const retireRing = [];
  let retireNoReclaim = false;

  function _updateRetireRing(entry) {
    retireRing.push(entry);
    while (retireRing.length > RING_SIZE) retireRing.shift();
    // any single retirement that DID reclaim (Δ >= 50% of heapUsedBefore) resets the
    // flag immediately, even before the ring is full again -- "no reclaim" is a claim about
    // the last 3, not a sticky verdict once tripped.
    if (!entry.belowThreshold) {
      retireNoReclaim = false;
    } else if (retireRing.length === RING_SIZE && retireRing.every((r) => r.belowThreshold)) {
      retireNoReclaim = true;
    }
  }

  function _flush() {
    pendingTimer = null;
    const batch = pendingBatch;
    pendingBatch = [];
    afterSampleCalls += 1;
    // Returned (not fire-and-forgotten) so a caller driving a fake scheduler in tests can
    // await the full after-sample + journal-append chain deterministically.
    return Promise.resolve()
      .then(() => (typeof sampleFootprintMB === 'function' ? sampleFootprintMB(pid) : null))
      .catch((error) => {
        try { logger?.warn?.(`[reclaim-evidence] after-sample failed: ${error.message}`); } catch { /* expected: logging itself must never break the reclaim flush */ }
        return null;
      })
      .then((afterMB) => {
        const atMs = now();
        for (const entry of batch) {
          const record = {
            ...entry.record,
            after: { footprintMB: afterMB == null ? null : Number(afterMB), atMs },
          };
          try {
            appendParkRecord?.(record, { journalPath });
          } catch (error) {
            try { logger?.warn?.(`[reclaim-evidence] journal append failed: ${error.message}`); } catch { /* expected: a broken journal sink must not break reclaim bookkeeping */ }
          }
          if (entry.record.action === 'retire') {
            const beforeMB = Number(record.before?.footprintMB);
            const afterFootprintMB = Number(record.after?.footprintMB);
            const heapUsedBeforeMB = (Number(entry.record.detail?.heapUsedBefore) || 0) / (1024 * 1024);
            const deltaMB = Number.isFinite(beforeMB) && Number.isFinite(afterFootprintMB)
              ? (beforeMB - afterFootprintMB)
              : 0;
            const thresholdMB = 0.5 * heapUsedBeforeMB;
            _updateRetireRing({
              deltaMB,
              thresholdMB,
              belowThreshold: deltaMB < thresholdMB,
              atMs,
            });
          }
        }
      });
  }

  // action: 'retire' | 'trim'. beforeFootprintMB is the caller's own sweep-cached sample
  // (server.js's _sessionResourceSampler.snapshot.platform.main.footprintMB) -- this module
  // never samples "before" itself, only "after", so a caller with no fresh cache yet can
  // still record a null-before reclaim event rather than blocking on a synchronous sample.
  function recordReclaim({ action, detail, beforeFootprintMB }) {
    const record = {
      event: 'reclaim',
      action,
      before: { footprintMB: beforeFootprintMB == null ? null : Number(beforeFootprintMB) },
      detail: detail || {},
    };
    pendingBatch.push({ record });
    if (!pendingTimer) {
      pendingTimer = scheduleTimer(_flush, afterDelayMs);
      if (pendingTimer && typeof pendingTimer.unref === 'function') pendingTimer.unref();
    }
  }

  return {
    recordReclaim,
    getReclaimRing: () => retireRing.map((entry) => ({ ...entry })),
    getRetireNoReclaim: () => retireNoReclaim,
    _getAfterSampleCallCountForTests: () => afterSampleCalls,
  };
}

module.exports = { createReclaimRecorder };
