const S = require('../state');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const scheduleRecent = require('./17-schedule-recent');
const apiInstance = require('./48-api-instance');
const path = require('path');
// a process-wide latch set
// at the one clean-exit door, BEFORE closeDb invalidates the instance-identity memo. Member sweeps
// and the peer-credential builder read it, so no peer dial starts once teardown has begun.
const { markShuttingDown } = require('../../lib/shutdown-latch');


function requestCursorConversationImport(reason = 'manual') {
  const now = Date.now();
  if (now - S._lastCursorImportRequestAt < 10000) return false; // coalesce bursts of cold misses
  S._lastCursorImportRequestAt = now;
  try {
    const scheduler = S._ctmScheduler || S.Scheduler.getInstance?.();
    if (scheduler && scheduler.hasJob?.('cursor-conversation-import')) {
      scheduler.wake('cursor-conversation-import', reason);
      return true;
    }
  } catch {}
  try {
    setTimeout(() => { runCursorConversationImportOnDbOwner().catch(() => {}); }, 0).unref?.();
    return true;
  } catch {
    return false;
  }
}

// Cursor import on the db-owner worker (off the main event loop), mirroring
// runConversationImportOnDbOwner. The reconstruct (blob-graph BFS) + the upsert both run on
// the worker; main only orchestrates the wake. Falls back to a direct in-process run if the
// worker op is unavailable.
async function runCursorConversationImportOnDbOwner() {
  if (S._dbMaintenanceInProgress) return Promise.resolve({ skipped: 'db_maintenance' });
  if (scheduleRecent._underTransientLoadSurge()) return Promise.resolve({ skipped: 'load_pressure' });
  if (pdbOwner._dbOwnerIngestParked()) return Promise.resolve({ skipped: 'ingest_parked', deferred: true });
  if (S._cursorImportRunning) return Promise.resolve({ skipped: 'already_running' });
  // Defer on a degraded worker (mirror runConversationImportOnDbOwner) — never stall/inline on main.
  if (_isDbWorkerDegraded()) return Promise.resolve({ skipped: 'worker_degraded' });
  if (!pdbOwner._dbOwnerPoolHasCapacity('background')) return Promise.resolve({ skipped: 'queue_pressure', deferred: true });
  S._cursorImportRunning = true;
  const t0 = Date.now();
  const configuredSliceLimit = Number(process.env.CTM_CURSOR_IMPORT_SLICE_SIZE || 1);
  const sliceLimit = Number.isFinite(configuredSliceLimit) ? Math.max(1, configuredSliceLimit) : 1;
  const fallback = S._skipHeavyWorkerJobOnDegraded('cursor-conversation-import', { skipped: 'worker_unavailable' }, async () => {
    try {
      let offset = 0;
      let result;
      do {
        result = (await S.runCursorConversationImport({ offset, limit: sliceLimit })) || { done: true };
        offset = result.nextOffset || 0;
      } while (result.hasMore);
      return result;
    } catch (e) {
      console.error(`[cursor-import] Error after ${Date.now() - t0}ms: ${e.message}`);
      return { error: e.message };
    } finally {
      S._cursorImportRunning = false;
    }
  });
  const runSlices = async () => {
    let offset = 0;
    let result;
    do {
      result = await runCtm._runCtmDbWorkerOp('runCursorConversationImport', { offset, limit: sliceLimit }, {
        timeoutMs: Math.max(30 * 1000, Number(process.env.CTM_CURSOR_IMPORT_WORKER_TIMEOUT_MS || 5 * 60 * 1000)),
        bestEffort: true,
        priority: 'low',
      });
      offset = result?.nextOffset || 0;
    } while (result?.hasMore);
    return result || { done: true };
  };
  return runSlices().catch(fallback).finally(() => {
    S._cursorImportRunning = false;
  });
}
async function runOpencodeConversationImportOnDbOwner() {
  if (S._dbMaintenanceInProgress) return Promise.resolve({ skipped: 'db_maintenance' });
  if (scheduleRecent._underTransientLoadSurge()) return Promise.resolve({ skipped: 'load_pressure' });
  if (pdbOwner._dbOwnerIngestParked()) return Promise.resolve({ skipped: 'ingest_parked', deferred: true });
  if (S._opencodeImportRunning) return Promise.resolve({ skipped: 'already_running' });
  if (_isDbWorkerDegraded()) return Promise.resolve({ skipped: 'worker_degraded' });
  if (!pdbOwner._dbOwnerPoolHasCapacity('background')) return Promise.resolve({ skipped: 'queue_pressure', deferred: true });
  S._opencodeImportRunning = true;
  const t0 = Date.now();
  const configuredSliceLimit = Number(process.env.CTM_OPENCODE_IMPORT_SLICE_SIZE || 1);
  const sliceLimit = Number.isFinite(configuredSliceLimit) ? Math.max(1, configuredSliceLimit) : 1;
  const fallback = S._skipHeavyWorkerJobOnDegraded('opencode-conversation-import', { skipped: 'worker_unavailable' }, async () => {
    try {
      let offset = 0;
      let result;
      do {
        result = (await S.runOpencodeConversationImport({ offset, limit: sliceLimit })) || { done: true };
        offset = result.nextOffset || 0;
      } while (result.hasMore);
      return result;
    } catch (e) {
      console.error(`[opencode-import] Error after ${Date.now() - t0}ms: ${e.message}`);
      return { error: e.message };
    } finally {
      S._opencodeImportRunning = false;
    }
  });
  const runSlices = async () => {
    let offset = 0;
    let result;
    do {
      result = await runCtm._runCtmDbWorkerOp('runOpencodeConversationImport', { offset, limit: sliceLimit }, {
        timeoutMs: Math.max(30 * 1000, Number(process.env.CTM_OPENCODE_IMPORT_WORKER_TIMEOUT_MS || 5 * 60 * 1000)),
        bestEffort: true,
        priority: 'low',
      });
      S.runtimeProviderImports.recordImportedAgentWebEvents(S.dbModule, result, { adapter: 'opencode' });
      offset = result?.nextOffset || 0;
    } while (result?.hasMore);
    return result || { done: true };
  };
  return runSlices().catch(fallback).finally(() => {
    S._opencodeImportRunning = false;
  });
}

async function runSessionIntegrityOnDbOwner() {
  if (S._dbMaintenanceInProgress) return { skipped: 'db_maintenance' };
  if (scheduleRecent._underTransientLoadSurge()) return { skipped: 'load_pressure' };
  if (S._sessionIntegrityRunning) return { skipped: 'already_running' };
  if (!runCtm._getReadPoolClient()?.poolHasCapacity?.('service')) return { skipped: 'read_pool_pressure', deferred: true };
  S._sessionIntegrityRunning = true;
  const t0 = Date.now();
  try {
    // The detection scan is a full-corpus read that can be slow on a cold store. Running it on the
    // single serial db-owner worker monopolizes it → interactive writes fall back to the
    // main thread and stall on cold-store I/O. detectMismatches
    // + the relink audit are read-only, so run them on the read pool's read-only connection
    // instead; only the rare recovery WRITES touch the db-owner worker (below).
    let detect;
    try {
      detect = await runCtm._runReadPoolOp('sessionIntegrityDetect', {
        dbPath: S.dbModule.getDbPath(),
        desktopSnapshotPath: S._desktopIndex.snapshotPath,
        desktopProviderDisabled: !S._desktopIndexEnabled
          || process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS === '1'
          || process.env.CLAUDE_DESKTOP_SESSIONS === '0',
      }, {
        timeoutMs: Math.max(60 * 1000, Number(S.serverConfig.CTM_SESSION_INTEGRITY_DETECT_TIMEOUT_MS || 3 * 60 * 1000)),
      });
    } catch (err) {
      console.warn(`[session-integrity] off-worker detect unavailable; deferring (${err && err.message})`);
      return { skipped: 'read_pool_unavailable', deferred: true, error: err?.message || String(err) };
    }

    const issues = Array.isArray(detect?.issues) ? detect.issues : [];
    const crossLinks = Array.isArray(detect?.crossLinks) ? detect.crossLinks : [];
    const recoverable = issues.filter((i) =>
      i.severity !== 'info' || i.type === 'stale_metadata' || i.type === 'timestamp_drift'
    );

    let recovery = null;
    if (recoverable.length > 0 || crossLinks.length > 0) {
      // Fixable issues found — apply ONLY the recovery WRITES on the db-owner worker
      // (bounded: per-issue updates + a cheap file-index enumeration, NOT the full scan,
      // which already ran off-worker). Keeps the serial worker free of the 60s scan.
      const combined = { fixed: 0, skipped: 0, actions: [] };
      for (let offset = 0; offset < recoverable.length; offset += 100) {
        const recoverResult = await runCtm._runCtmDbWorkerOp('recoverSessionIntegrity', {
          recoverable: recoverable.slice(offset, offset + 100),
        }, {
          timeoutMs: Math.max(30 * 1000, Number(S.serverConfig.CTM_SESSION_INTEGRITY_WORKER_TIMEOUT_MS || 5 * 60 * 1000)),
        }).catch((e) => {
          console.error('[session-integrity] recovery deferred:', e && e.message);
          return null;
        });
        const current = recoverResult?.recovery;
        if (!current) continue;
        combined.fixed += Number(current.fixed || 0);
        combined.skipped += Number(current.skipped || 0);
        if (Array.isArray(current.actions)) combined.actions.push(...current.actions);
      }
      const relinkResult = await S.applyRelinkRepairBatches(detect?.relinkAudit, {
        maxTabs: S.DB_OWNER_PAYLOAD_LIMITS.relinkAuditTabs,
        apply: (audit) => runCtm._runCtmDbWorkerOp('applySafeRelinkRepairs', { audit }, {
          timeoutMs: Math.max(30 * 1000, Number(S.serverConfig.CTM_SESSION_INTEGRITY_WORKER_TIMEOUT_MS || 5 * 60 * 1000)),
        }).catch((e) => {
          console.error('[session-integrity] relink recovery deferred:', e && e.message);
          return null;
        }),
      });
      combined.fixed += relinkResult.fixed;
      combined.skipped += relinkResult.skipped;
      combined.actions.push(...relinkResult.actions);
      recovery = combined.fixed || combined.skipped || combined.actions.length ? combined : null;
    }

    try { S.sessionIntegrity.printReport(issues, recovery); } catch {}
    const dur = Date.now() - t0;
    if (S._perfDebug && dur > 100) console.warn(`[perf] session-integrity (off-worker detect) took ${dur}ms`);
    return { issues, recovery, crossLinks, offloaded: true };
  } finally {
    S._sessionIntegrityRunning = false;
  }
}

async function runBackfillSessionMessagesOnDbOwner(opts = {}) {
  if (S._dbMaintenanceInProgress) return { skipped: 'db_maintenance', extracted: 0 };
  if (scheduleRecent._underTransientLoadSurge()) return { skipped: 'load_pressure', extracted: 0 };
  // Don't even dispatch a heavy sweep to an already-degraded worker; skip this tick.
  if (_isDbWorkerDegraded()) return { skipped: 'worker_degraded', extracted: 0 };
  if (!pdbOwner._dbOwnerPoolHasCapacity('background')) return { skipped: 'queue_pressure', deferred: true, extracted: 0 };
  const options = opts && typeof opts === 'object' ? opts : {};
  const fallback = S._skipHeavyWorkerJobOnDegraded('message-backfill', { skipped: 'worker_unavailable', extracted: 0 }, async () => {
    const extracted = await S.dbModule.backfillSessionMessagesAsync(options);
    return { extracted: Number(extracted || 0) };
  });
  return runCtm._runCtmDbWorkerOp('backfillSessionMessagesAsync', { options }, {
    timeoutMs: Math.max(30 * 1000, Number(process.env.CTM_MESSAGE_BACKFILL_WORKER_TIMEOUT_MS || 2 * 60 * 1000)),
    bestEffort: true,
  }).catch(fallback);
}

// Compaction summaries cut at the old 8,192-character cap are re-derived in the background, once,
// after an upgrade (lib/conversation-summary-backfill.js). Transcripts are streamed HERE, async;
// every DB touch is a short db-owner op: one read for the plan, one commitConversationBatchV2 per
// session, a few settings writes. A degraded/loaded worker SKIPS the tick (never runs on main).
async function runConversationSummaryBackfillOnDbOwner() {
  if (S._dbMaintenanceInProgress) return { skipped: 'db_maintenance' };
  if (scheduleRecent._underTransientLoadSurge()) return { skipped: 'load_pressure' };
  if (_isDbWorkerDegraded()) return { skipped: 'worker_degraded' };
  if (!pdbOwner._dbOwnerPoolHasCapacity('background')) return { skipped: 'queue_pressure', deferred: true };
  const op = (name, payload) => runCtm._runCtmDbWorkerOp(name, payload, {
    timeoutMs: 30 * 1000, bestEffort: true, priority: 'low', requestClass: 'background',
  });
  const backfill = require('../../lib/conversation-summary-backfill');
  return backfill.runSummaryBackfillTick(backfill.createWorkerIo(op), { log: (line) => console.log(line) });
}

async function _closeDbWorkers(reason, timeoutMs = 3000) {
  await S._errorSinkRuntimeRollup?.close({ flush: false });
  try { await S._runtimeEventBuffer.close({ flush: true, timeoutMs }); }
  catch (err) { console.warn(`[runtime-events] final flush failed during ${reason || 'close'}: ${err.message}`); }
  // `workers` is the ONLY accumulator the exit door reads (lib/db-owner-process-exit.js), so every
  // DB-owner close outcome -- a REJECTED one included -- must land in it or decides 'clean'
  // from absent evidence. The non-DB-owner closes below own their warn and not that verdict.
  await getHeadless._drainCtmDbWorkers(reason || 'close', timeoutMs); const workers = [];
  const native = await S._nativeLeadServerResources.close(reason || 'close');
  if (S._ctmDbWorker) {
    try {
      S._restartLedger.recordDbWorkerCloseResult(workers, 'ctm-db-worker', await S._ctmDbWorker.close({ timeoutMs }), reason);
    } catch (err) {
      console.warn(`[ctm-db-worker] close failed during ${reason || 'close'}: ${err.message}`);
      workers.push({ name: 'ctm-db-worker', ok: false, closed: 'post_failed', error: err.message }); // fail CLOSED
    } finally { S._ctmDbWorker = null; }
  }
  if (S._ctmDbMaintenanceWorker) {
    pdbOwner._cancelCtmDbMaintenanceWorkerIdleClose();
    try {
      S._restartLedger.recordDbWorkerCloseResult(workers, 'ctm-db-maintenance-worker', await S._ctmDbMaintenanceWorker.close({ timeoutMs }), reason);
    } catch (err) {
      console.warn(`[ctm-db-maintenance-worker] close failed during ${reason || 'close'}: ${err.message}`);
      workers.push({ name: 'ctm-db-maintenance-worker', ok: false, closed: 'post_failed', error: err.message }); // fail CLOSED
    } finally { S._ctmDbMaintenanceWorker = null; }
  }
  if (S._ctmReadPool) {
    try { await S._ctmReadPool.close(); }
    catch (err) { console.warn(`[read-pool] close failed during ${reason || 'close'}: ${err.message}`); }
    finally { S._ctmReadPool = null; }
  }
  if (S._ctmFileResolverWorker) {
    try { await S._ctmFileResolverWorker.close(); }
    catch (err) { console.warn(`[file-resolver-worker] close failed during ${reason || 'close'}: ${err.message}`); }
    finally { S._ctmFileResolverWorker = null; }
  }
  if (S._ctmWorktreeWorker) {
    try { await S._ctmWorktreeWorker.close(); }
    catch (err) { console.warn(`[worktree-worker] close failed during ${reason || 'close'}: ${err.message}`); }
    finally { S._ctmWorktreeWorker = null; }
  }
  // close the spawn broker with the other helper clients so shutdown drains it (SIGKILL is the fallback).
  try { await require('../../lib/process-launch').closeBroker(); }
  catch (err) { console.warn(`[spawn-broker] close failed during ${reason || 'close'}: ${err.message}`); }
  return { workers, native };
} // the ONE trim cadence both callers below share (see lib/trim-cadence.js)

// the SIZING half of the pressure sweep,
// factored out so a `small`-profile boot applies the same trims once at boot instead of waiting for
// pressure -- "Memory-pressure trim hook" row: " calls the same trims at boot when the profile
// is `small`, instead of waiting for pressure. No second mechanism." reach into the two
// budget primitives (_exitedSnapshotBudget/_historyWindowBudget) is part of this half. The runtime
// DB-handle drains are NOT: they are runtime relief, not sizing, so they stay in the sweep
// below (a boot has nothing to drain -- the handles were just opened). Deliberately SYNCHRONOUS: the
// mirror trim is an async IPC round-trip into the pooled host, which at boot holds nothing yet, so it
// stays in the async sweep.
// Callers: `_trimMemoryPressureCaches` below (always) and `server/parts/60-run-boot.js` (only when
// `profile.class === 'small'`). Returns the raw shrink results so the sweep can build its ledger row.
function applySmallProfileBudgets(S, { critical = false } = {}) {
  const responseTargetBytes = Math.max(
    1024 * 1024,
    Number(process.env.CTM_PRESSURE_RESPONSE_CACHE_BYTES) || 16 * 1024 * 1024,
  );
  const snapshotTargetBytes = Math.max(
    1024 * 1024,
    Number(process.env.CTM_PRESSURE_TERMINAL_SNAPSHOT_BYTES) || 16 * 1024 * 1024,
  );
  const responseShrink = S._msgResponseCache.shrinkToBytes(responseTargetBytes);
  const snapshotShrink = S._terminalSnapshotBudget.shrinkToBytes(snapshotTargetBytes, { includeProtected: critical });
  const exitedShrink = S._exitedSnapshotBudget.shrinkToBytes(4 * 1024 * 1024);
  const historyWindowShrink = S._historyWindowBudget.shrinkToBytes(4 * 1024 * 1024);
  const exclusions = S._sessionMessageExclusionsCache.size;
  S._sessionMessageExclusionsCache.clear();
  return { responseShrink, snapshotShrink, exitedShrink, historyWindowShrink, exclusions };
}
exports.applySmallProfileBudgets = applySmallProfileBudgets;

// relief now reaches the bytes that actually dominate. Before, a `warn` sweep shrank
// two main-process caches to 16 MB each and retired read-pool workers -- correct instinct,
// wrong magnitude: it touched no terminal mirror, while each session's headless mirror holds
// real bytes in the POOLED HOST process, which this process's own caches cannot see. The
// mirror trim is an IPC round-trip into that process, which is why this is now async.
//
// the "~18 MB" figure above was pre-flip
// (MIRROR_FOREGROUND_ROWS was 10000). Post-flip (lib/terminal-snapshot-options.js), a mirror's
// worst case is MIRROR_FOREGROUND_ROWS(2000) rows x cols x ~12 bytes/cell -- ~6 MB at 250 cols
// -- and a background/hidden mirror is shrunk to MIRROR_BACKGROUND_ROWS(300) rows, well under 1 MB.
//
// It is additive, not a replacement: cache shrinking still happens first and synchronously,
// so a caller that never awaits still gets the old behaviour immediately.
// `critical` (default false) is threaded from the two production callers below (the 5s
// capacity-pressure timer and the lifecycle warn-tier sweep) and is true ONLY when pressure is
// actually critical (see each call site). It gates one thing: whether the terminal-snapshot
// budget shrink may fall back through protected (parked) entries once every unprotected one is
// gone (a park guarantee, waived only under real pressure, never at warn). The sweep's
// reach into _exitedSnapshotBudget/_historyWindowBudget below runs unconditionally, regardless of tier.
async function _trimMemoryPressureCaches(reason = 'capacity-pressure', { critical = false, force = false } = {}) {
  const gate = S._trimCadence.shouldRun({ force }); // interval gate -- inside the interval no-op+skip (journaled as skipped)
  if (!gate.run) return { skipped: 'interval', nextAt: gate.nextAt, intervalMs: gate.intervalMs, reason, freedMB: 0 };
  // the sizing half (response/snapshot/exited/history-window budgets + exclusions) is shared
  // with the small-profile boot call; see applySmallProfileBudgets. The runtime DB-handle drains
  // below stay HERE -- they are runtime relief, not sizing.
  const { responseShrink, snapshotShrink, exitedShrink, historyWindowShrink, exclusions } = applySmallProfileBudgets(S, { critical });
  S._ctmReadPool?.retireIdleWorkers?.({ keep: 2, reason })
    .catch((error) => console.warn('[read-pool] idle retirement failed:', error.message));
  // shrink both long-lived RW SQLite handles' cache/heap back toward
  // cache_size on the same sweep that already trims everything else. Main
  // handle: direct, synchronous, no-op if closed. db-owner handle: fire-and-
  // forget over IPC -- best-effort, zeroed/ignored on timeout or a degraded
  // worker, never blocks this sweep. Read-pool workers already shrink on
  // recycle (workers/read-pool-worker.js); left alone here.
  try { S.dbModule.shrinkMemory?.(); } catch (error) { console.warn('[memory-pressure] main handle shrink_memory failed:', error.message); }
  pdbOwner._getCtmDbWorkerClient()?.request?.('shrinkMemory', {}, { timeoutMs: 2000, bestEffort: true, priority: 'low' })
    ?.catch(() => {});
  // shrink BACKGROUND/HIDDEN mirrors in the pooled host. Visible sessions are refused
  // by the host itself. Resolves to a zeroed result rather than rejecting when there
  // is no pool -- relief must never throw into the lifecycle sweep.
  let mirrorTrim = { mirrorRowsTrimmed: 0, sessionsTrimmed: 0, sessionsSkippedVisible: 0, sessionsRefused: null, sessionsDeferred: 0, timedOut: false };
  try {
    mirrorTrim = await S.sessionHostManager.requestPoolTrimMirrors({ targetRows: S.MIRROR_BACKGROUND_ROWS });
  } catch (error) {
    console.warn(`[memory-pressure] mirror trim failed: ${error.message}`);
  }
  const result = {
    responseEntries: responseShrink.evicted,
    responseBytes: responseShrink.beforeBytes - responseShrink.afterBytes,
    terminalSnapshots: snapshotShrink.evicted,
    terminalBytes: snapshotShrink.beforeBytes - snapshotShrink.afterBytes,
    critical,
    exitedSnapshots: exitedShrink.evicted,
    exitedBytes: exitedShrink.beforeBytes - exitedShrink.afterBytes,
    historyWindowEntries: historyWindowShrink.evicted,
    historyWindowBytes: historyWindowShrink.beforeBytes - historyWindowShrink.afterBytes,
    exclusionEntries: exclusions,
    mirrorRowsTrimmed: Number(mirrorTrim?.mirrorRowsTrimmed) || 0,
    mirrorSessionsTrimmed: Number(mirrorTrim?.sessionsTrimmed) || 0,
    // (journal visibility): carried through so a refused sweep (rightsize
    // flag off, archive off, or a partial-accept) shows up in the pressure log instead of
    // looking identical to "nothing needed trimming".
    mirrorSessionsRefused: mirrorTrim?.sessionsRefused ?? null,
    // sessionsDeferred is "budget exhausted, work left behind" -- distinct from
    // sessionsRefused (a flag/guard said no). timedOut means the pool never answered inside
    // the deadline, so mirrorRowsTrimmed/mirrorSessionsTrimmed being 0 here is NOT evidence
    // nothing needed trimming -- it's evidence we never found out.
    mirrorSessionsDeferred: Number(mirrorTrim?.sessionsDeferred) || 0,
    mirrorTrimTimedOut: mirrorTrim?.timedOut === true,
  };
  // warn-tier trims logged byte deltas that
  // nobody ever summed, so a warn host could not tell "trim freed nothing" from "trim froze
  // everything" -- freedMB is that sum, in MiB, including the mirror estimate (rows x cols x
  // bytes/cell; MIRROR_BACKGROUND_ROWS is the trim target above) since mirrorRowsTrimmed has
  // no byte count of its own.
  result.freedMB = (
    result.responseBytes + result.terminalBytes + result.exitedBytes + result.historyWindowBytes
    + result.mirrorRowsTrimmed * 120 * 12
  ) / (1024 * 1024);
  const refusedTotal = result.mirrorSessionsRefused
    ? (Number(result.mirrorSessionsRefused.rightsizeOff) || 0)
      + (Number(result.mirrorSessionsRefused.archiveOff) || 0)
      + (Number(result.mirrorSessionsRefused.archiveRefused) || 0)
    : 0;
  if (result.responseEntries > 0 || result.terminalSnapshots > 0 || result.exclusionEntries > 0
    || result.mirrorRowsTrimmed > 0 || refusedTotal > 0 || result.mirrorSessionsDeferred > 0
    || result.mirrorTrimTimedOut || result.exitedSnapshots > 0 || result.historyWindowEntries > 0) {
    console.warn(`[memory-pressure] reason=${reason} critical=${result.critical} responseEntries=${result.responseEntries} `
      + `responseBytes=${result.responseBytes} terminalSnapshots=${result.terminalSnapshots} `
      + `terminalBytes=${result.terminalBytes} exitedSnapshots=${result.exitedSnapshots} `
      + `exitedBytes=${result.exitedBytes} historyWindowEntries=${result.historyWindowEntries} `
      + `historyWindowBytes=${result.historyWindowBytes} exclusions=${result.exclusionEntries} `
      + `mirrorRowsTrimmed=${result.mirrorRowsTrimmed} mirrorSessionsTrimmed=${result.mirrorSessionsTrimmed} `
      + `mirrorSessionsDeferred=${result.mirrorSessionsDeferred} mirrorTrimTimedOut=${result.mirrorTrimTimedOut} `
      + `mirrorSessionsRefused=${JSON.stringify(result.mirrorSessionsRefused)}`);
  }
  // a reclaim record for every trim, not just ones that logged above --
  // "trim froze nothing" is itself evidence (lineage: zero-yield trims went
  // unmeasured before freedMB existed at all).
  S._reclaimRecorder.recordReclaim({
    action: 'trim',
    detail: {
      freedMB: result.freedMB,
      responseBytes: result.responseBytes,
      terminalBytes: result.terminalBytes,
      exitedBytes: result.exitedBytes,
      historyWindowBytes: result.historyWindowBytes,
      mirrorRowsTrimmed: result.mirrorRowsTrimmed,
    },
    beforeFootprintMB: S._sessionResourceSampler.snapshot?.platform?.main?.footprintMB ?? null,
  });
  const retireNoReclaim = S._reclaimRecorder.getRetireNoReclaim() === true; // feeds the cadence's back-off below
  const cad = S._trimCadence.record({ freedMB: result.freedMB, retireNoReclaim });
  if (cad.intervalMs !== cad.previousIntervalMs) console.warn(`[memory-pressure] trim interval ${cad.previousIntervalMs}->${cad.intervalMs}ms reason=${reason} freedMB=${result.freedMB.toFixed(1)} retireNoReclaim=${retireNoReclaim}`);
  return { ...result, intervalMs: cad.intervalMs, backedOff: cad.backedOff };
}
async function _prepareMediaStore() {
  if (!S._mediaWriteBehindEnabled) { await S._legacyDraftCancellationRecovery.prepare(); return null; }
  if (S._mediaStore) return S._mediaStore;
  if (S._mediaStorePromise) return S._mediaStorePromise;
  S._mediaStorePromise = S.prepareMainMediaStore({
      createStore: S.createMediaStore, getDataDir: () => S.serverConfig.CTM_DATA_DIR || path.dirname(S.dbModule.getDbPath()),
      bootId: S._serverBootId, assertDraftOwner: apiInstance._assertTerminalDraftOwnerAsync,
      runDbWorkerOp: runCtm._runCtmDbWorkerOp,
      // the draft-create
      // cancellation-tombstone read runs on the read pool (a WAL reader), never the serial write
      // queue. Passthrough — lib/media-store-options.js supplies the payload and its dbPath.
      runReadPoolOp: (op, payload, options) => runCtm._runReadPoolOp(op, payload, options),
      getDbPath: () => S.dbModule.getDbPath(),
      onDrainProgress: () => { try { S._loadPressure.recordProducerProgress('media-journal'); } catch {} },
      getCurrentOwnerId: () => S._instanceIdentityAccess.getInstanceIdentity({ required: false })?.instanceId
        || S._instanceIdentityAccess.getCachedInstanceId()
        || S.serverConfig.CTM_INSTANCE_ID || '',
      isSameOwnerLineage: pdbOwner._isSameOwnerLineageSnapshot,
  }).then(store => {
    // Review finding 6: permanent-delete receipts observed while this store was preparing are
    // applied FIRST — before `_mediaStore` is assigned and therefore before any reader (or the boot
    // reconciler below) can observe the registry.
    S._applyPendingPurgedDraftIds(store);
    S._mediaStore = store;
    // Journal replay can
    // resurrect drafts that were 'ready'/'delivery_pending' at the prior shutdown/crash, and the
    // reconciler only tracks a session once nudged — so without this boot sweep those drafts sit
    // unreconciled (an absorbing state, violating). The plan MUST come from the RECOVERED
    // store registry (SQL snapshot merged with pending journal, highest lifecycle version wins,
    // purged ids excluded), never from the SQL snapshot captured before recovery ran — otherwise a
    // draft whose SQL row failed but whose journal entry is 'ready' is never nudged.
    if (S.imageDeliveryReconciler) S.imageDeliveryReconciler.bootRecover(store.draftRegistrySnapshot());
    return store;
  }).catch(error => {
    S._mediaStorePromise = null;
    throw error;
  });
  return S._mediaStorePromise;
}

async function _closeMediaStore(timeoutMs = 2_000) {
  await S._legacyDraftCancellationRecovery.close();
  const store = S._mediaStore;
  if (!store) return;
  S._mediaStore = null;
  await Promise.race([
    store.close().catch(() => {}),
    new Promise(resolve => setTimeout(resolve, Math.max(1, timeoutMs))),
  ]);
}

// Lifecycle: incremental harvest + refresh — serialized through the CTM DB
// owner worker so prompt harvesting never blocks terminal input on the primary
// Node event loop or opens a secondary SQLite writer.
function _startupMaintenanceGraceMs() {
  const parsed = Number(process.env.CTM_STARTUP_MAINTENANCE_GRACE_MS);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 5 * 60 * 1000;
}
function _isDbWorkerDegraded() {
  const degraded = !!(S._ctmDbWorker && typeof S._ctmDbWorker.isDegraded === 'function' && S._ctmDbWorker.isDegraded());
  if (degraded) {
    const now = Date.now();
    if (now - S._dbWorkerDegradedDeferLogAt >= 10000) {
      S._dbWorkerDegradedDeferLogAt = now;
      console.warn('[ctm-db-worker] holding off heavy maintenance — worker degraded under load (resumes on recovery)');
    }
  }
  return degraded;
}
function _isStartupMaintenanceQuiet() {
  if (S._restoreInProgress) return true;
  if (_isDbWorkerDegraded()) return true;
  const admission = S._restoreAdmission.canAdmitTierB();
  if (!admission.allowed) return true;
  return false;
}
function _triggerHarvest() {
  if (_isStartupMaintenanceQuiet()) return;
  if (S._dbMaintenanceInProgress) return;
  if (S._harvestRunning) return;
  if (!pdbOwner._dbOwnerPoolHasCapacity('background')) return;
  if (pdbOwner._dbOwnerUnderIngestPressure()) {
    if (S._perfDebug) console.warn('[perf] harvest skipped — db-owner worker under ingest-backlog pressure');
    return;
  }
  S._harvestRunning = true;
  const t0 = Date.now();
  // Skip-on-degraded policy (matches runBackfillSessionMessagesOnDbOwner): if the harvest
  // worker is busy/slow/timed-out, SKIP this tick — never run harvest.runIncrementalLifecycleRefresh()
  // on the main loop. parseFullSession does fs.readFileSync + JSON.parse-per-line on potentially
  // large JSONL files, so an in-process fallback blocks the main thread for seconds. Only a genuinely DISABLED worker
  // (feature off via config) takes the in-process path.
  const fallback = (workerError) => {
    S._logDroppedBestEffortOp('harvest', workerError);
    return { skipped: 'worker_unavailable', deferred: true };
  };
  runCtm._runCtmDbWorkerOp('runIncrementalLifecycleRefresh', {
    budgetMs: Math.max(0, Number(process.env.CTM_HARVEST_TIMER_BUDGET_MS || 5000)),
    lifecycleBudgetMs: Math.max(0, Number(process.env.CTM_LIFECYCLE_REFRESH_BUDGET_MS || 3000)),
    // env-tunable base (mirrors runIncrementalLifecycleRefresh's own default), halved
    // after 2 consecutive ctm-db-worker OOM deaths.
    maxFiles: S._dbWorkerOomBackoff.getBatchSize(
      'harvestMaxFiles',
      Number(S.serverConfig.CTM_HARVEST_MAX_FILES_PER_RUN) || 2,
      1,
    ),
  }, {
    timeoutMs: Math.max(30 * 1000, Number(process.env.CTM_HARVEST_WORKER_TIMEOUT_MS || 2 * 60 * 1000)),
    bestEffort: true,
    priority: 'low',
  })
    .catch(fallback)
    .then((result) => {
      const dur = Date.now() - t0;
      if (result && result.skipped) {
        if (S._perfDebug) console.warn(`[perf] harvest skipped after ${dur}ms — worker ${result.skipped}`);
        return;
      }
      if (S._perfDebug && dur > 100) console.warn(`[perf] harvest took ${dur}ms`);
      else console.log(`[harvest] Completed in ${dur}ms`);
    })
    .catch((e) => console.error(`[harvest] Error after ${Date.now() - t0}ms: ${e.message}`))
    .finally(() => { S._harvestRunning = false; });
}
function _triggerHarvestWhenStartupReady() {
  if (S._isShuttingDown) return;
  if (_isStartupMaintenanceQuiet()) {
    const timer = setTimeout(_triggerHarvestWhenStartupReady, 1000);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return;
  }
  _triggerHarvest();
}
function _scheduleAfterStartupMaintenanceQuiet(fn, initialDelayMs = 0) {
  const run = () => {
    if (S._isShuttingDown) return;
    if (_isStartupMaintenanceQuiet()) {
      const retry = setTimeout(run, 1000);
      if (retry && typeof retry.unref === 'function') retry.unref();
      return;
    }
    fn();
  };
  const timer = setTimeout(run, Math.max(0, Number(initialDelayMs) || 0));
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}
function _schedulePostRestoreHarvest() {
  if (S._postRestoreHarvestTimer || S._isShuttingDown) return;
  S._postRestoreHarvestTimer = setTimeout(() => {
    S._postRestoreHarvestTimer = null;
    _triggerHarvestWhenStartupReady();
  }, Math.max(1000, _startupMaintenanceGraceMs()));
  if (S._postRestoreHarvestTimer && typeof S._postRestoreHarvestTimer.unref === 'function') {
    S._postRestoreHarvestTimer.unref();
  }
}

function _recordWalSize(walBytes, now = Date.now()) {
  if (!Number.isFinite(walBytes)) return;
  S._walCheckpointMetrics.lastSizeBytes = walBytes;
  const hardBytes = Number(process.env.CTM_WAL_TRUNCATE_BYTES) || 128 * 1024 * 1024;
  if (walBytes < hardBytes) {
    S._walCheckpointMetrics.stuckSince = 0;
    S._walCheckpointMetrics.walStuck = false;
    return;
  }
  if (!S._walCheckpointMetrics.stuckSince) S._walCheckpointMetrics.stuckSince = now;
  const stuck = now - S._walCheckpointMetrics.stuckSince >= 5 * 60 * 1000;
  if (stuck && !S._walCheckpointMetrics.walStuck) {
    console.warn(`[ctm-db-worker] WAL stuck above hard tier for 5m sizeBytes=${walBytes}`);
  }
  S._walCheckpointMetrics.walStuck = stuck;
}

function _recordWalCheckpointResult(mode, result, context = {}) {
  const normalizedMode = String(mode || 'PASSIVE').toUpperCase();
  const row = Array.isArray(result?.rows) ? result.rows[0] : result?.rows;
  const busy = Number(row?.busy ?? row?.[0] ?? 0) || 0;
  const log = Number(row?.log ?? row?.[1] ?? 0) || 0;
  const checkpointed = Number(row?.checkpointed ?? row?.[2] ?? 0) || 0;
  S._walCheckpointMetrics.completed += 1;
  S._walCheckpointMetrics.lastMode = normalizedMode;
  S._walCheckpointMetrics.lastAt = Date.now();
  S._walCheckpointMetrics.busyFrames += busy;
  S._walCheckpointMetrics.logFrames += log;
  S._walCheckpointMetrics.checkpointedFrames += checkpointed;
  if (normalizedMode === 'TRUNCATE' && busy === 0) S._walCheckpointMetrics.truncateSuccesses += 1;
  const event = S._walPolicy.buildCheckpointMetricEvent({
    cause: context.cause,
    mode: normalizedMode,
    result,
    totalMs: context.totalMs,
    queueMs: result?.__ctmOwnerTiming?.queueMs,
    interactiveBefore: context.interactiveBefore,
    interactiveAfter: context.interactiveAfter,
    admittedAt: context.admittedAt,
  });
  S._walCheckpointMetrics.lastEvent = event;
  S._walCheckpointMetrics.recentEvents.push(event);
  if (S._walCheckpointMetrics.recentEvents.length > 32) S._walCheckpointMetrics.recentEvents.shift();
  if (event.interactiveOverlap) {
    S._walCheckpointMetrics.interactiveOverlapFailures += 1;
    console.error(`[wal-checkpoint-overlap] mode=${event.mode} cause=${event.cause} `
      + `interactiveBefore=${event.interactiveBefore} interactiveAfter=${event.interactiveAfter}`);
  }
  return result;
}

function _interactiveReadDepth() {
  const status = S._ctmReadPool?.getStatus?.() || null;
  return Math.max(
    Number(status?.queueDepths?.interactive) || 0,
    Number(status?.classInFlight?.interactive) || 0,
  );
}

async function _checkpointWalBackground(
  mode = 'PASSIVE',
  walBytes = S._walCheckpointMetrics.lastSizeBytes,
  cause = 'periodic',
) {
  const normalizedMode = String(mode || 'PASSIVE').toUpperCase();
  const worker = pdbOwner._getCtmDbWorkerClient();
  if (!worker) {
    S._walCheckpointMetrics.skipped += 1;
    return { skipped: 'worker_unavailable' };
  }
  const escalated = normalizedMode === 'RESTART' || normalizedMode === 'TRUNCATE';
  const admittedAt = Date.now();
  if (normalizedMode === 'TRUNCATE') {
    const laneAdmission = S._walPolicy.checkpointAdmission({
      mode: normalizedMode,
      readPool: S._ctmReadPool?.getStatus?.(),
      dbOwner: worker.getStatus?.(),
      readerGapAt: Date.now(),
      now: Date.now(),
    });
    if (!laneAdmission.allowed) {
      S._walCheckpointMetrics.skipped += 1;
      S._walCheckpointMetrics.admissionDenied += 1;
      return { skipped: laneAdmission.reason, cause };
    }
  }
  if (escalated && S._ctmReadPool?.recycleReadonlyConnections) {
    const recycled = await S._ctmReadPool.recycleReadonlyConnections(`wal-${normalizedMode.toLowerCase()}`);
    if (recycled.recycled === recycled.requested) {
      S._walCheckpointMetrics.lastReaderGapAt = Date.now();
    }
  }
  if (normalizedMode === 'TRUNCATE') {
    const admission = S._walPolicy.checkpointAdmission({
      mode: normalizedMode,
      readPool: S._ctmReadPool?.getStatus?.(),
      dbOwner: worker.getStatus?.(),
      readerGapAt: S._walCheckpointMetrics.lastReaderGapAt,
      now: Date.now(),
    });
    if (!admission.allowed) {
      S._walCheckpointMetrics.skipped += 1;
      S._walCheckpointMetrics.admissionDenied += 1;
      return { skipped: admission.reason, cause };
    }
  }
  S._walCheckpointMetrics.attempts += 1;
  if (normalizedMode === 'TRUNCATE') S._walCheckpointMetrics.truncateAttempts += 1;
  const softBytes = Number(process.env.CTM_INGEST_SOFT_WAL_BYTES) || 32 * 1024 * 1024;
  const interactiveBefore = _interactiveReadDepth();
  const startedAt = Date.now();
  return worker.request('checkpointWal', { mode: normalizedMode, cause }, {
    timeoutMs: escalated ? 60 * 1000 : 5000,
    bestEffort: !(Number(walBytes) >= softBytes),
    priority: 'high',
    requestClass: 'maintenance',
    coalesceKey: `checkpoint:${normalizedMode}`,
  })
    .then((result) => _recordWalCheckpointResult(mode, result, {
      cause,
      admittedAt,
      totalMs: Date.now() - startedAt,
      interactiveBefore,
      interactiveAfter: _interactiveReadDepth(),
    }))
    .catch((err) => {
      S._walCheckpointMetrics.failed += 1;
      console.warn(`[ctm-db-worker] checkpoint ${mode} skipped after worker failure: ${err.message}`);
      return undefined;
    });
}
async function _checkpointWalOrThrowBackground(mode = 'PASSIVE') {
  const normalizedMode = String(mode || 'PASSIVE').toUpperCase();
  const worker = pdbOwner._getCtmDbWorkerClient();
  if (!worker) {
    const error = new Error('DB owner worker unavailable for strict checkpoint');
    error.code = 'CTM_DB_OWNER_WORKER_DISABLED';
    throw error;
  }
  const admittedAt = Date.now();
  if (normalizedMode === 'TRUNCATE') {
    const laneAdmission = S._walPolicy.checkpointAdmission({
      mode: normalizedMode,
      readPool: S._ctmReadPool?.getStatus?.(),
      dbOwner: worker.getStatus?.(),
      readerGapAt: Date.now(),
      now: Date.now(),
    });
    if (!laneAdmission.allowed) {
      S._walCheckpointMetrics.admissionDenied += 1;
      const error = new Error(`TRUNCATE checkpoint admission denied: ${laneAdmission.reason}`);
      error.code = 'CTM_WAL_ADMISSION_DENIED';
      throw error;
    }
    if (S._ctmReadPool?.recycleReadonlyConnections) {
      const recycled = await S._ctmReadPool.recycleReadonlyConnections('wal-truncate-strict');
      if (recycled.recycled === recycled.requested) S._walCheckpointMetrics.lastReaderGapAt = Date.now();
    }
    const admission = S._walPolicy.checkpointAdmission({
      mode: normalizedMode,
      readPool: S._ctmReadPool?.getStatus?.(),
      dbOwner: worker.getStatus?.(),
      readerGapAt: S._walCheckpointMetrics.lastReaderGapAt,
      now: Date.now(),
    });
    if (!admission.allowed) {
      S._walCheckpointMetrics.admissionDenied += 1;
      const error = new Error(`TRUNCATE checkpoint admission denied: ${admission.reason}`);
      error.code = 'CTM_WAL_ADMISSION_DENIED';
      throw error;
    }
  }
  S._walCheckpointMetrics.attempts += 1;
  if (normalizedMode === 'TRUNCATE') S._walCheckpointMetrics.truncateAttempts += 1;
  const interactiveBefore = _interactiveReadDepth();
  const startedAt = Date.now();
  return runCtm._runCtmDbWorkerOp('checkpointWalOrThrow', { mode: normalizedMode }, {
    timeoutMs: 60 * 1000,
    priority: 'high',
    requestClass: 'maintenance',
    coalesceKey: `checkpoint-strict:${normalizedMode}`,
  })
    .then((result) => _recordWalCheckpointResult(mode, result, {
      cause: 'explicit-strict',
      admittedAt,
      totalMs: Date.now() - startedAt,
      interactiveBefore,
      interactiveAfter: _interactiveReadDepth(),
    })).then((result) => {
      if (S._walCheckpointMetrics.lastEvent?.interactiveOverlap) {
        const error = new Error('Strict checkpoint overlapped an interactive read');
        error.code = 'CTM_WAL_INTERACTIVE_OVERLAP';
        throw error;
      }
      return result;
    })
    .catch((err) => {
      S._walCheckpointMetrics.failed += 1;
      console.warn(`[ctm-db-worker] checkpoint ${mode} failed; not falling back in-process: ${err.message}`);
      throw err;
    });
}

// PASSIVE checkpoints backfill WAL frames
// but do NOT shrink the WAL file — it's left at its high-water mark. That is
// how a large WAL that makes runBootRepairs time out built up in the first
// place: every
// clean shutdown ran PASSIVE, and PASSIVE had already done all its
// frame-backfill work (a WAL with zero live frames reports
// `{busy:0, log:0, checkpointed:0}`).
// TRUNCATE is what actually reclaims the file, and a clean shutdown/restart
// is the safe place to run it. Bounded independently of
// _checkpointWalOrThrowBackground's own internal 60s request timeout — the
// launchd job's ExitTimeOut currently has no override (defaults to 5s), so
// an unbounded wait here would turn a clean exit into a killed one. See
// runBoundedCheckpointWithFallback (lib/server-listeners.js) for the pure,
// unit-tested bounded-with-fallback decision core; this just wires it to the
// real checkpoint calls. On timeout or failure, falls back to a best-effort
// PASSIVE pass (which never throws) so shutdown always makes forward
// progress, and logs which mode actually ran.
//
// Deliberately NOT used by the fatal-shutdown path (_runFatalShutdownSteps):
// fatal means get out fast, and TRUNCATE's admission checks / reader-recycle
// step are more work than a fatal exit should risk — that path keeps its
// existing PASSIVE checkpoint with its existing 1000ms timeout, unchanged.
function _checkpointWalOnCleanExit(label, { timeoutMs = 2000 } = {}) {
  return S.runBoundedCheckpointWithFallback({
    label,
    timeoutMs,
    runPrimary: () => _checkpointWalOrThrowBackground('TRUNCATE'),
    runFallback: () => _checkpointWalBackground('PASSIVE', undefined, `${label}-truncate-fallback`),
    logger: console,
  });
}

// see lib/db-owner-process-exit.js for the exit-door sequence.
async function _closeDbForProcessExit(reason, options = {}) {
  // set the shutdown latch FIRST. CloseDb invalidates the instance-identity memo
  // (lib/instance-identity-access.js:131), after which a member sweep or a peer-credential build
  // has no own id — and signing an empty key id is the false successor.
  markShuttingDown();
  return S._closeDbForProcessExitSeq(reason, { ...options, checkpoint: _checkpointWalOnCleanExit, closeWorkers: _closeDbWorkers, closeMainDb: () => S.dbModule.closeDb({ checkpointMode: 'NONE' }), measureAsync: S._restartProfile.measureAsync });
}
exports.requestCursorConversationImport = requestCursorConversationImport;
exports.runCursorConversationImportOnDbOwner = runCursorConversationImportOnDbOwner;
exports.runOpencodeConversationImportOnDbOwner = runOpencodeConversationImportOnDbOwner;
exports.runSessionIntegrityOnDbOwner = runSessionIntegrityOnDbOwner;
exports.runBackfillSessionMessagesOnDbOwner = runBackfillSessionMessagesOnDbOwner;
exports.runConversationSummaryBackfillOnDbOwner = runConversationSummaryBackfillOnDbOwner;
exports._closeDbWorkers = _closeDbWorkers;
exports._trimMemoryPressureCaches = _trimMemoryPressureCaches;
exports._prepareMediaStore = _prepareMediaStore;
exports._closeMediaStore = _closeMediaStore;
exports._startupMaintenanceGraceMs = _startupMaintenanceGraceMs;
exports._isDbWorkerDegraded = _isDbWorkerDegraded;
exports._isStartupMaintenanceQuiet = _isStartupMaintenanceQuiet;
exports._triggerHarvest = _triggerHarvest;
exports._triggerHarvestWhenStartupReady = _triggerHarvestWhenStartupReady;
exports._scheduleAfterStartupMaintenanceQuiet = _scheduleAfterStartupMaintenanceQuiet;
exports._schedulePostRestoreHarvest = _schedulePostRestoreHarvest;
exports._recordWalSize = _recordWalSize;
exports._recordWalCheckpointResult = _recordWalCheckpointResult;
exports._interactiveReadDepth = _interactiveReadDepth;
exports._checkpointWalBackground = _checkpointWalBackground;
exports._checkpointWalOrThrowBackground = _checkpointWalOrThrowBackground;
exports._checkpointWalOnCleanExit = _checkpointWalOnCleanExit;
exports._closeDbForProcessExit = _closeDbForProcessExit;
