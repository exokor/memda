'use strict';
const S = require('../state');
const sampleIngest = require('../parts/01-sample-ingest');
const rowCursor = require('../parts/03-row-cursor');
const fs = require('node:fs');



{ const __split_t = require('node:worker_threads'); S.parentPort = __split_t.parentPort; S.workerData = __split_t.workerData; }

{ const __split_t = require('../../../lib/startup-task-retirement'); S.retireStartupTask = __split_t.retireStartupTask; }
{ const __split_t = require('../../../lib/media-store-registry'); S.readMediaStoreRegistryOperation = __split_t.readMediaStoreRegistryOperation; }
{ const __split_t = require('../../../lib/worker-error-metadata'); S.serializeCleanupError = __split_t.serializeCleanupError; }
{ const __split_t = require('@memda/shared/sqlite-write-lock'); S.retryOnWriteLockBusy = __split_t.retryOnWriteLockBusy; }
{ const __split_t = require('../../../lib/db-owner-write-retry'); S.isRetryableDbOwnerWriteError = __split_t.isRetryableDbOwnerWriteError; }
{ const __split_t = require('../../../lib/error-sink'); S.createErrorSink = __split_t.createErrorSink; }
{ const __split_t = require('../../../lib/db-owner-task-queue'); S.DbOwnerTaskQueue = __split_t.DbOwnerTaskQueue; }
{ const __split_t = require('../../../lib/db-owner-op-registry'); S.DB_OWNER_OPS = __split_t.DB_OWNER_OPS; S.getDbOwnerOpDeclaration = __split_t.getDbOwnerOpDeclaration; S.getDbOwnerDispatchDeclaration = __split_t.getDbOwnerDispatchDeclaration; S.getDbOwnerBudgetMs = __split_t.getDbOwnerBudgetMs; S.assertDbOwnerOpDispatch = __split_t.assertDbOwnerOpDispatch; S.getAdmissionDispatchDecision = __split_t.getAdmissionDispatchDecision; }
S.rowCursorRegistry = require('../../../lib/row-cursor-registry');
{ const __split_t = require('../../../lib/session-identity-guard'); S.reapStubAgentRows = __split_t.reapStubAgentRows; }
{ const __split_t = require('../../../lib/worker-payload-transfer'); S.decodeTransferPayload = __split_t.decodeTransferPayload; }
// This worker's own live zstd context
// count, reported alongside heap/external in the status memory object so the main isolate can
// attribute native zstd memory it cannot see from its own process.memoryUsage().
{ const __split_t = require('../../../lib/transcript-archive-codec'); S.liveDecoderCount = __split_t.liveDecoderCount; }
{ const __split_t = require('../../../lib/db-owner-op-deadline'); S.runWithAsyncDeadline = __split_t.runWithAsyncDeadline; }
{ const __split_t = require('../../../lib/db-owner-heartbeat'); S.createDbOwnerHeartbeat = __split_t.createDbOwnerHeartbeat; S.opIdForName = __split_t.opIdForName; }
{ const __split_t = require('../../../lib/db-owner-failure-rollup'); S.createFailureRollup = __split_t.createFailureRollup; }
{ const __split_t = require('../../../lib/db-owner-op-quarantine'); S.createDbOwnerOpQuarantine = __split_t.createDbOwnerOpQuarantine; S.sourceKeyForDbOwnerPayload = __split_t.sourceKeyForDbOwnerPayload; }
{ const __split_t = require('../../../lib/db-owner-work-signal'); S.createWorkSignal = __split_t.createWorkSignal; S.shouldYieldToPending = __split_t.shouldYieldToPending; }
{ const __split_t = require('../../../lib/ingest-admission'); S.createIngestAdmissionController = __split_t.createIngestAdmissionController; S.createIngestAdmissionSignal = __split_t.createIngestAdmissionSignal; S.createHardTierWalRepairController = __split_t.createHardTierWalRepairController; }
{ const __split_t = require('../../../lib/conversation-provider-adapters'); S.PROJECTION_AUTHORITY = __split_t.PROJECTION_AUTHORITY; S.commitProviderAppend = __split_t.commitProviderAppend; }
{ const __split_t = require('../../../lib/conversation-commit-kernel'); S.memdaLineageGroup = __split_t.memdaLineageGroup; }
{ const __split_t = require('../../../lib/db-owner-payload-limits'); S.DB_OWNER_PAYLOAD_LIMITS = __split_t.DB_OWNER_PAYLOAD_LIMITS; S.boundedPayloadArray = __split_t.boundedPayloadArray; }

S.db = require('../../../db');
S.memdaTranscript = require('../../../lib/memda-transcript');
// The boot backfill
// predicts a transcript path from (cwd, agent_session_id) and VERIFIES it before linking
// (lib/transcript-link.js) -- the same derived-not-discovered pair the resume preflight uses.
{ const __split_t = require('../../../lib/resume-cwd'); S.deriveClaudeTranscriptPath = __split_t.deriveClaudeTranscriptPath; }
{ const __split_t = require('../../../lib/transcript-link'); S.verifyClaudeTranscriptAt = __split_t.verifyClaudeTranscriptAt; }
// The coding-session model-owner batch body (see the store's module doc). Required
// here (not lazily) because this worker is the only caller, and the store has no db.js edge.
{ const __split_t = require('../../../lib/storage/coding-session-model-store'); S.persistModelSelectionBatch = __split_t.persistModelSelectionBatch; }
S.errorSink = S.createErrorSink({ name: 'worker:db-owner' });
S.workSignal = S.workerData?.workSignalBuffer
  ? S.createWorkSignal(S.workerData.workSignalBuffer)
  : null;
S.ingestAdmissionSignal = S.workerData?.ingestAdmissionBuffer
  ? S.createIngestAdmissionSignal(S.workerData.ingestAdmissionBuffer)
  : null;
// Loop-independent liveness. Absent only if the parent didn't transport a buffer
// (e.g. an older client, or a unit test constructing this worker module directly)
// — every call site below is optional-chained so that stays a no-op degrade, not a
// crash.
S.dbOwnerHeartbeat = S.workerData?.heartbeatBuffer
  ? S.createDbOwnerHeartbeat(S.workerData.heartbeatBuffer)
  : null;
S.ingestAdmission = S.createIngestAdmissionController({
  enabled: process.env.CTM_INGEST_ADMISSION !== '0',
});
// Default ON in source (see db-owner-op-registry.js ADMISSION_EXEMPT_OPS
// comment for the incident this closes): never flip to '=== "1"'.
S.ADMISSION_BOOT_EXEMPT_ENABLED = process.env.CTM_ADMISSION_BOOT_EXEMPT !== '0';
// Default ON in source: same incident, the self-healing half. A TRUNCATE
// checkpoint is real write-handle I/O, so this is rate-limited (floor 5s, default
// 30s) and single-flight — see lib/ingest-admission.js for why.
S.hardTierWalRepair = S.createHardTierWalRepairController({
  enabled: process.env.CTM_INGEST_WAL_REPAIR !== '0',
  intervalMs: process.env.CTM_INGEST_WAL_REPAIR_INTERVAL_MS,
  runCheckpoint: () => {
    const walPath = `${S.workerData.dbPath}-wal`;
    let bytesBefore = 0;
    try { bytesBefore = fs.statSync(walPath).size || 0; } catch { /* expected: the before-size is diagnostic only; a missing/unreadable -wal leaves bytesBefore at 0 and the checkpoint below still runs */ }
    // checkpointWalOrThrow, NOT checkpointWal: the latter swallows every error into
    // `catch {}` and returns undefined (db.js:11339), which would render this
    // controller's onError path dead code and log a misleading
    // "busy=0 log=unknown ... bytes X -> X" line for a checkpoint that never ran.
    // The throwing variant also treats busy>0 as a failure — correct here, because a
    // busy TRUNCATE is exactly the case where the WAL file is NOT reclaimed and the
    // hard tier will therefore persist. The controller catches and routes to onError.
    const rows = S.db.checkpointWalOrThrow('TRUNCATE');
    const row = Array.isArray(rows) ? rows[0] : rows;
    let bytesAfter = bytesBefore;
    try { bytesAfter = fs.statSync(walPath).size || 0; } catch { /* expected: the after-size is diagnostic only; on an fs error bytesAfter keeps bytesBefore, so the log line reports no reclamation rather than a bogus 0 */ }
    return {
      busy: Number(row?.busy ?? row?.[0] ?? 0),
      log: row?.log ?? row?.[1] ?? 'unknown',
      checkpointed: row?.checkpointed ?? row?.[2] ?? 'unknown',
      bytesBefore,
      bytesAfter,
    };
  },
  onResult: (outcome) => {
    console.warn(
      `[db-owner-ingest] hard-tier wal repair: busy=${outcome.busy} log=${outcome.log} `
      + `checkpointed=${outcome.checkpointed} bytes ${outcome.bytesBefore} -> ${outcome.bytesAfter}`,
    );
  },
  onError: (err) => {
    console.warn(`[db-owner-ingest] hard-tier wal repair failed: ${err?.message || err}`);
  },
});
S.lastWalSampleAt = 0;
S.lastWalBytes = 0;
S.admissionRetryTimer = null;
S.lastAdmissionLogKey = 'normal:';
S.INGEST_ADMISSION_OPS = new Set([
  'runIncrementalConversationImport',
  'importConversationSources',
  'runCursorConversationImport',
  'runOpencodeConversationImport',
  'catchUpTranscriptFiles',
  'applyTranscriptDelta',
  'drainFtsIndexDebt',
  'drainTranscriptByteBackfill',
]);

// Names a `low` dispatch while signalled high/urgent work is not yet queued.
S.observeLowDispatch = require('../../../lib/db-owner-dispatch-probe').createLowOverSignalledProbe();

// Background writer: transient write-lock contention with the main thread should
// retry rather than surface (e.g. a pasted image failing). Cleanup aggregates are
// admitted only when their failed deletes can safely replay after rollback.
// This worker thread may async-wait freely.
S.WRITE_LOCK_RETRIES = Math.max(0, Number(process.env.CTM_DB_OWNER_WORKER_BUSY_RETRIES) || 3);

// A write-lock-busy
// retry burst (main thread + worker fighting for the cross-process SQLite lock)
// used to fire one unrated console.warn per retry. Roll it up by op instead.
S._writeLockRetryRollup = S.createFailureRollup({ prefix: '[db-owner-worker]' });

S.ready = false;
S.closing = false;
S.active = null;
S.activeTask = null;
S.activeSince = 0;
S.activeHint = '';
S.activeDecl = null;
S.activeWedgeDumped = false;
S.activeBudgetLogged = false;
S.enqueued = 0;
S.completed = 0;
S.failed = 0;
S.queueFull = 0;
S.queueFullUrgent = 0;
S.queueFullHigh = 0;
S.queueFullLow = 0;
S.deadlineCount = 0;
S.consecutiveHeadDeadlines = 0;
S.isolationRecycleCount = 0;
S.ftsDebtStatus = { indexed: 0, remainingRows: 0, elapsedMs: 0 };
S.QUARANTINE_COOLDOWN_MS = Math.max(
  1000,
  Number(process.env.CTM_DB_OWNER_QUARANTINE_MS) || 60 * 1000,
);
S.opQuarantine = S.createDbOwnerOpQuarantine({ cooldownMs: S.QUARANTINE_COOLDOWN_MS });
S.AUTO_RECYCLE = process.env.CTM_DB_OWNER_AUTO_RECYCLE === '1';
S.AUTO_RECYCLE_AFTER = Math.max(3, Number(process.env.CTM_DB_OWNER_AUTO_RECYCLE_AFTER) || 3);
// Two-lane scheduler: interactive writes (default 'high') jump ahead of background
// 'low' work (e.g. the conversation import sweep) so a bulk import can never block a
// latency-sensitive write. CTM_DB_OWNER_PRIORITY_QUEUE=0 collapses to legacy FIFO.
S.queue = new S.DbOwnerTaskQueue({
  priorityEnabled: process.env.CTM_DB_OWNER_PRIORITY_QUEUE !== '0',
  lowLaneQuota: Number(process.env.CTM_DB_OWNER_LOW_LANE_QUOTA) || 8,
  urgentLaneQuota: Number(process.env.CTM_DB_OWNER_URGENT_LANE_QUOTA) || 64,
  urgentLaneLimit: Number(process.env.CTM_DB_OWNER_URGENT_LANE_LIMIT) || 64,
  highLaneLimit: Number(process.env.CTM_DB_OWNER_HIGH_LANE_LIMIT) || 256,
  lowLaneLimit: Number(process.env.CTM_DB_OWNER_LOW_LANE_LIMIT) || 512,
});
// Producer-side hard admission deliberately stops new bulk requests. Keep the
// authoritative gauges moving while the queue is idle so a successful WAL
// checkpoint clears the parked state without waiting for an unrelated request.
S.admissionSampler = setInterval(() => {
  if (!S.closing && S.ready && !S.active) sampleIngest._sampleIngestAdmission();
}, 1000);
S.admissionSampler.unref?.();

// Slow-op watchdog: the queue is strictly serial, so ONE op whose promise never
// settles silently freezes every durable write behind it while the thread looks
// idle from outside (a past incident: a long run of consecutive client timeouts, zero worker
// logs, culprit op unidentifiable). Name the head op from inside the worker —
// this survives client respawns and lands in the shared stderr log. 0 disables.
S.SLOW_OP_WARN_MS = Math.max(0, Number(process.env.CTM_DB_OWNER_SLOW_OP_WARN_MS ?? 60 * 1000));
S.WEDGE_WARN_MS = Math.max(0, Number(process.env.CTM_DB_OWNER_WEDGE_MS ?? 120 * 1000));
S.WEDGE_PROFILE_MS = Math.max(250, Number(process.env.CTM_DB_OWNER_WEDGE_PROFILE_MS || 5000));
S.WATCHDOG_FLOOR_MS = Math.min(...[S.SLOW_OP_WARN_MS, S.WEDGE_WARN_MS].filter(n => n > 0));
if (S.SLOW_OP_WARN_MS > 0 || S.WEDGE_WARN_MS > 0) {
  const watchdog = setInterval(() => {
    if (!S.active) return;
    const ageMs = Date.now() - S.activeSince;
    const runtimeBudgetMs = S.activeDecl ? S.getDbOwnerBudgetMs(S.activeDecl) : 0;
    if (runtimeBudgetMs > 0 && ageMs >= runtimeBudgetMs && !S.activeBudgetLogged) {
      S.activeBudgetLogged = true;
      console.warn(
        `[db-owner-budget] op='${S.active}' ageMs=${Math.round(ageMs)} expectedMs=${S.activeDecl.expectedMs} ` +
        `budgetMs=${runtimeBudgetMs}${S.activeHint ? ` hint=${S.activeHint}` : ''} ` +
        `pendingUrgent=${S.queue.pendingUrgent()} pendingHigh=${S.queue.pendingHigh()} pendingLow=${S.queue.pendingLow()}`
      );
    }
    const budgetMs = S.activeDecl ? Math.max(S.SLOW_OP_WARN_MS, 3 * Number(S.activeDecl.expectedMs || 0)) : S.SLOW_OP_WARN_MS;
    if (ageMs >= budgetMs) {
      console.warn(
        `[db-owner-hog] op='${S.active}' ageMs=${Math.round(ageMs)} expectedMs=${S.activeDecl ? S.activeDecl.expectedMs : '?'} resumable=${S.activeDecl ? !!S.activeDecl.resumable : '?'}`
        + `${S.activeHint ? ` hint=${S.activeHint}` : ''} pendingUrgent=${S.queue.pendingUrgent()} pendingHigh=${S.queue.pendingHigh()} pendingLow=${S.queue.pendingLow()}`
      );
    }
    if (S.WEDGE_WARN_MS > 0 && ageMs >= S.WEDGE_WARN_MS && !S.activeWedgeDumped) {
      S.activeWedgeDumped = true;
      sampleIngest._writeWedgeDump({ ageMs });
      sampleIngest._startWedgeProfile();
    }
  }, Math.max(25, Math.min(15 * 1000, Math.floor((S.WATCHDOG_FLOOR_MS || 1000) / 2))));
  if (typeof watchdog.unref === 'function') watchdog.unref();
}

S.apiPrompts = null;

S.promptHarvest = null;

S.sessionIntegrity = null;

S.transcriptStore = null;

S.sessionUtils = null;

S.sessionHistory = null;

S.stripTerminalReplies = null;

// The wake/boot catch-up may hold the base writer for one slice per tick, not 5 s.
// The ingest is a byte cursor, so a shorter slice simply resumes on the next tick; the registry
// declaration is the single source of the number (payload/env still override it).
S.CATCH_UP_TRANSCRIPT_SLICE_MS = (() => {
  const declared = Number(S.DB_OWNER_OPS.catchUpTranscriptFiles?.sliceMs);
  return Number.isFinite(declared) && declared > 0 ? declared : 1000;
})();

S.ROW_CURSOR_PUBLISHING_OPS = new Set([
  'runIncrementalConversationImport',
  'importConversationSources',
  'runCursorConversationImport',
  'runOpencodeConversationImport',
  'runContentRowsBackfillSweep',
  'catchUpTranscriptFiles',
  'applyTranscriptDelta',
  'drainTranscriptByteBackfill',
  'purgeCtmPromptFamily',
  'runDbMutation',
]);

// Dispatch on the NEXT turn, never inline from a delivery or a completion. Inline,
// every delivered request ran at once on an empty queue, so the MessagePort's FIFO decided the order
// and a high request posted behind three lows ran fourth (tests-integration/db-owner-repump-starvation.test.js).
S._pumpScheduled = false;

S.parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'request') {
    if (S.closing) { S.parentPort.postMessage({ type: 'response', requestId: msg.requestId, error: sampleIngest._serializeError(require('../../../lib/db-owner-close-evidence').closingRequestError(msg.op)) }); return; }
    rowCursor._enqueue(msg);
    return;
  }
  if (msg.type === 'status') {
    sampleIngest._postStatus();
    return;
  }
  if (msg.type === 'cancel') {
    rowCursor._cancel(msg.requestId);
    return;
  }
  if (msg.type === 'close') {
    S.closing = true; if (S.active) { // set before the wait below so the refusal applies immediately
      const interval = setInterval(() => {
        if (S.active) return;
        clearInterval(interval);
        rowCursor._close();
      }, 10);
      if (typeof interval.unref === 'function') interval.unref();
    } else {
      rowCursor._close();
    }
  }
});

rowCursor._boot();