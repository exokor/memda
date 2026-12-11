const S = require('../state');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const checkpointWal = require('./10-checkpoint-wal');
const scheduleRecent = require('./17-schedule-recent');
const loadCursor = require('./22-load-cursor');
const terminalTail = require('./28-terminal-tail');
const _TARGETED_IMPORT_SKIP_LOG_THROTTLE_MS = 60_000;
// The re-attest registry. This
// file OWNS `requestTargetedConversationImport`, whose completion is the main-thread admission event
// that triggers a re-attest. The module is a leaf on this side (it requires only lib/program/*),
// so requiring it here adds no cycle; it no-ops until the grants store binds its production instance.
const grantReattest = require('../../lib/program/grant-reattest');



// When the cooperative scheduler reports
// conversation-import has been breaching the hard ceiling WITHOUT progress
// (lib/db-owner-cooperative-scheduler.js `status.consecutiveBreachesWithoutProgress`, threaded
// into `step({ breachesWithoutProgress })`), shrink the per-tick WORK instead of just letting the
// ceiling (CTM_COOP_HARD_CEILING_MS below) absorb it. A single oversized unit — one giant transcript's row-backfill re-scan — can blow the
// ceiling regardless of the time budget, so the lever is batch SIZE, not slice duration. Both
// fields are read payload-first by _backgroundTranscriptOptions (workers/db-owner-worker.js),
// which falls back to CTM_TRANSCRIPT_CATCHUP_BACKFILL_LIMIT / CTM_TRANSCRIPT_CATCHUP_MAX_FILES_PER_RUN
// only when the payload field is undefined — so passing explicit numbers here overrides the env
// defaults for just this call, without touching that file.
function _reducedConversationImportWorkOptions(breachesWithoutProgress) {
  const n = Number(breachesWithoutProgress) || 0;
  if (n <= 0) return {};
  const shrink = (base, min) => Math.max(min, Math.floor(base / (1 + n)));
  return {
    transcriptRowsBackfillLimit: shrink(100, 10),
    maxFilesPerRun: shrink(2, 1),
  };
}

async function runConversationImportOnDbOwner(capability, opts = {}) {
  // Kill switch for the whole poll-sweep: discovery + the two-lane drain run INSIDE
  // the db-owner worker under a 5-minute timeout, so a bug there can wedge the serial
  // writer with no other flag to isolate it (the lane rewrite itself has no legacy
  // path left to fall back to). With the sweep off, the event-delta pipeline and
  // targeted imports still keep fresh transcripts flowing.
  if (process.env.CTM_CONVERSATION_IMPORT_SWEEP === '0') return Promise.resolve({ skipped: 'disabled' });
  if (S._dbMaintenanceInProgress) return Promise.resolve({ skipped: 'db_maintenance' });
  if (scheduleRecent._underTransientLoadSurge()) return Promise.resolve({ skipped: 'load_pressure' });
  if (pdbOwner._dbOwnerIngestParked()) return Promise.resolve({ skipped: 'ingest_parked', deferred: true });
  if (S._conversationImportRunning) return Promise.resolve({ skipped: 'already_running' });
  if (capability !== S._conversationImportCooperativeCapability) {
    return Promise.resolve({ skipped: 'cooperative_scheduler_required', deferred: true });
  }
  if (!pdbOwner._dbOwnerPoolHasCapacity('background')) return Promise.resolve({ skipped: 'queue_pressure', deferred: true });
  // Never dispatch a heavy import to an already-degraded primary worker: it would enqueue behind
  // the wedged SQLite write and stall, and the .catch fallback could only skip anyway. Defer this
  // tick — the scheduler re-ticks and the breaker's half-open probe recovers the worker after its
  // cooldown. This (with bestEffort below) guarantees the import NEVER runs on main when the worker
  // is present-but-degraded (the restore-storm freeze). A disabled worker also returns a typed
  // skipped result; import work never runs on the event loop.
  if (checkpointWal._isDbWorkerDegraded()) return Promise.resolve({ skipped: 'worker_degraded' });
  S._conversationImportRunning = true;
  const t0 = Date.now();
  const _budgetMs = Math.min(50, Math.max(1, Number(opts.budgetMs) || S.CTM_CONVERSATION_IMPORT_SLICE_MS));
  const fallback = (error) => {
    S._logDroppedBestEffortOp('conversation-import', error);
    // Distinguish a worker-op TIMEOUT (lib/db-owner-worker-client.js rejects with
    // `DB owner worker request timed out: <op>`) from any other drop, so the coop watchdog line can
    // say `serviceMs=unknown timedOut=1` rather than presenting the slice as a measured service time.
    return {
      skipped: 'worker_unavailable',
      deferred: true,
      timedOut: /^DB owner worker request timed out:/.test(String(error?.message || '')),
    };
  };
  const _reducedWork = {};
  if (Number.isFinite(Number(opts.transcriptRowsBackfillLimit))) {
    _reducedWork.transcriptRowsBackfillLimit = Number(opts.transcriptRowsBackfillLimit);
  }
  if (Number.isFinite(Number(opts.maxFilesPerRun))) {
    _reducedWork.maxFilesPerRun = Number(opts.maxFilesPerRun);
  }
  return runCtm._runCtmDbWorkerCooperativeSlice(capability, 'runIncrementalConversationImport', {
    budgetMs: _budgetMs,
    ..._reducedWork,
  }, {
    timeoutMs: Math.max(2000, Number(process.env.CTM_CONVERSATION_IMPORT_WORKER_TIMEOUT_MS || 15 * 1000)),
    bestEffort: true,
    // Background durability — demote behind interactive writes in the worker's
    // two-lane scheduler so a bulk import never blocks a latency-sensitive write.
    priority: 'low',
    coalesceKey: 'conversation-import:sweep',
  }).then((result) => {
    const dur = Date.now() - t0;
    if (S._perfDebug && dur > 100) console.warn(`[perf] conversation-import worker took ${dur}ms`);
    return result || { done: true };
  }).catch(fallback).then(async (result) => {
    // Push freshness for the SWEEP route (after .catch so the in-process fallback is covered
    // too). The delta/targeted paths notify per-import, but during a post-restart backlog
    // grind the 60s bestEffort delta apply can't land and everything imports via this sweep —
    // without a push, a Conv tab whose bounded catch-up ladder already exhausted never
    // refetches and stays stale.
    // The fan-out is sliced (16ms + setImmediate), probed
    // (conversationImport:notifyFanout), and coalesced per (ctm session, row source) — a big
    // sweep batch would otherwise run every notification synchronously in this .then,
    // landing as off-CPU main-thread blocks right after scheduler:conversation-import completes.
    const ids = Array.isArray(result?.importedSources) ? result.importedSources : [];
    await _notifyConversationUpdatedBatch(ids, { reason: 'conversation-import-sweep' });
    return result;
  }).finally(() => {
    S._conversationImportRunning = false;
  });
}

// R4-15: sliced + deduped batch wrapper around _notifyConversationUpdated. Multiple imported
// sources frequently resolve to the SAME ctm session (multi-agent tabs) — the client only needs
// one 'conversation-updated' push per (session, row source) per batch. Never throws.
async function _notifyConversationUpdatedBatch(sourceIds, info = {}) {
  const ids = [...new Set((Array.isArray(sourceIds) ? sourceIds : []).map((v) => String(v || '').trim()).filter(Boolean))];
  if (ids.length === 0) return;
  const dedupeSeen = new Set();
  let index = 0;
  while (index < ids.length) {
    const sliceStart = Date.now();
    S._perfTracker.runSyncProbed('conversationImport:notifyFanout', () => {
      while (index < ids.length && Date.now() - sliceStart < 16) {
        _notifyConversationUpdated(ids[index++], { ...info, dedupeSeen });
      }
    }, { context: () => ({ total: ids.length, processed: index }) });
    if (index < ids.length) await new Promise((resolve) => setImmediate(resolve));
  }
}

function requestConversationImport(reason = 'manual') {
  try {
    const scheduler = S._ctmScheduler || S.Scheduler.getInstance?.();
    if (scheduler && scheduler.hasJob?.('conversation-import')) {
      scheduler.wake('conversation-import', reason);
      return true;
    }
  } catch {}
  return false;
}

// Push freshness (near-realtime import Phase 6): tell a session's live clients that its
// durable conversation store just advanced, so a Conv tab holding a stale (catchingUp)
// page refetches NOW instead of riding its timed poll ladder. Best-effort: no live tab →
// nobody to notify; the byte-cursor freshness on the next fetch remains the truth.
function _sessionMessageRowsHwm(rowSourceId) {
  const id = String(rowSourceId || '').trim();
  if (!id) return { rowCount: 0, maxRowId: 0, maxMessageIndex: -1, rowMaxTimestamp: '', projectionEpoch: 0, sourceAuthority: '' };
  try {
    const row = S.rowCursorRegistry.get(id);
    return {
      rowCount: Number(row?.rowCount || 0),
      maxRowId: Number(row?.maxRowId || 0),
      maxMessageIndex: Number(row?.maxMessageIndex ?? -1),
      rowMaxTimestamp: String(row?.rowMaxTimestamp || ''),
      projectionEpoch: Number(row?.projectionEpoch || 0),
      sourceAuthority: String(row?.sourceAuthority || ''),
    };
  } catch {
    return { rowCount: 0, maxRowId: 0, maxMessageIndex: -1, rowMaxTimestamp: '', projectionEpoch: 0, sourceAuthority: '' };
  }
}

function _notifyConversationUpdated(sourceId, info = {}) {
  try {
    let ctmId = String(info.ctmSessionId || sourceId || '').trim();
    if (!ctmId) return 0;
    if (!S.sessions.has(ctmId)) {
      const cursor = S.rowCursorRegistry.get(ctmId);
      if (cursor?.ctmSessionId) ctmId = String(cursor.ctmSessionId);
    }
    if (S.CTM_MSG_CACHE_SESSION_INVALIDATE) {
      S._msgResponseCache.deleteBySession(sourceId);
      if (ctmId !== sourceId) S._msgResponseCache.deleteBySession(ctmId);
    }
    const session = S.sessions.get(ctmId);
    if (!session || !Array.isArray(session.clients) || session.clients.length === 0) return 0;
    const rowSourceId = String(info.rowSourceId || ctmId || '').trim();
    // Within a batch (dedupeSeen from _notifyConversationUpdatedBatch), notify each
    // (ctm session, row source) pair once — duplicate pushes for the same tab are pure fan-out
    // cost. Non-batched callers pass no Set → behavior unchanged.
    if (info.dedupeSeen instanceof Set) {
      const key = `${ctmId}\0${rowSourceId}`;
      if (info.dedupeSeen.has(key)) return 0;
      info.dedupeSeen.add(key);
    }
    const rowHwm = _sessionMessageRowsHwm(rowSourceId);
    if (Number(info.committedRowHwm || 0) > rowHwm.maxRowId) {
      rowHwm.maxRowId = Number(info.committedRowHwm);
    }
    if (Number(info.projectionEpoch || 0) > rowHwm.projectionEpoch) {
      rowHwm.projectionEpoch = Number(info.projectionEpoch);
    }
    terminalTail.broadcastToSession(ctmId, session, {
      type: 'conversation-updated',
      ctmSessionId: ctmId,
      sourceId: String(sourceId || ''),
      inserted: Number(info.inserted || 0) || 0,
      reason: String(info.reason || ''),
      rowSourceId: rowSourceId === ctmId ? undefined : rowSourceId,
      rowHwm,
      rowCount: rowHwm.rowCount,
      rowMaxId: rowHwm.maxRowId,
      rowMaxMessageIndex: rowHwm.maxMessageIndex,
      rowMaxTimestamp: rowHwm.rowMaxTimestamp,
      projectionEpoch: rowHwm.projectionEpoch,
      projectionChanged: info.projectionChanged === true,
      timestamp: Date.now(),
    });
    return session.clients.reduce((count, client) => count + (client.readyState === 1 ? 1 : 0), 0);
  } catch {
    return 0;
  }
}

function _notifySessionImageRefsUpdated(sessionId, reason = 'secure-draft-manifest-repair') {
  try {
    const ctmId = String(sessionId || '').trim();
    const session = ctmId ? S.sessions.get(ctmId) : null;
    if (!session || !Array.isArray(session.clients) || session.clients.length === 0) return 0;
    terminalTail.broadcastToSession(ctmId, session, {
      type: 'session-image-refs-updated',
      ctmSessionId: ctmId,
      reason,
      timestamp: Date.now(),
    });
    return session.clients.reduce((count, client) => count + (client.readyState === 1 ? 1 : 0), 0);
  } catch {
    return 0;
  }
}

function _setConversationUpdateOutboxState(state, detail = '') {
  S._conversationUpdateOutboxState = state;
  const transition = S._conversationUpdateOutboxHysteresis.observe(state, detail);
  if (!transition) return;
  const suffix = transition.detail ? `: ${transition.detail}` : '';
  console.warn(`[conversation-publication] ${transition.state}${suffix}`);
}

function _resolveConversationUpdateOwner(ctmSessionId) {
  const requestedId = String(ctmSessionId || '').trim();
  if (!requestedId) return { resolved: false, ownerId: '' };
  const candidates = [
    loadCursor._resolveMemdaWatcherOwner(requestedId),
    loadCursor._resolveOwnerCtmSessionId(requestedId),
    requestedId,
  ].map((id) => String(id || '').trim()).filter(Boolean);
  try {
    const coreDb = S.dbModule.getDomainDb('core');
    const findOwner = coreDb.prepare('SELECT id FROM ctm_sessions WHERE id=? LIMIT 1');
    for (const candidate of [...new Set(candidates)]) {
      const row = findOwner.get(candidate);
      if (row?.id) return { resolved: true, ownerId: String(row.id) };
    }
  } catch (error) {
    return { resolved: false, ownerId: '', transientError: error };
  }
  return { resolved: false, ownerId: '' };
}

async function _drainConversationUpdateOutbox() {
  if (S._conversationUpdateOutboxDrainRunning) return;
  const workerDegraded = checkpointWal._isDbWorkerDegraded();
  S._conversationUpdateOutboxBackoff.observeDegraded(workerDegraded);
  if (workerDegraded) _setConversationUpdateOutboxState('degraded');
  if (!S._conversationUpdateOutboxBackoff.canAttempt()) {
    if (!workerDegraded) _setConversationUpdateOutboxState('backing-off');
    return;
  }
  S._conversationUpdateOutboxDrainRunning = true;
  try {
    // env-tunable base + halved after 2 consecutive ctm-db-worker OOM deaths.
    const pendingUpdatesLimit = S._dbWorkerOomBackoff.getBatchSize(
      'pendingUpdatesLimit',
      Number(S.serverConfig.CTM_PENDING_CONVERSATION_UPDATES_LIMIT) || 100,
      10,
    );
    const pending = await runCtm._runCtmDbWorkerOp('listPendingConversationUpdates', { limit: pendingUpdatesLimit }, {
      timeoutMs: 10_000,
      priority: 'high',
      bestEffort: true,
    });
    for (const update of Array.isArray(pending) ? pending : []) {
      const owner = _resolveConversationUpdateOwner(update.ctmSessionId);
      if (!owner.resolved) {
        if (owner.transientError) throw owner.transientError;
        const deadLetter = await runCtm._runCtmDbWorkerOp('runDbMutation', {
          action: 'markConversationUpdateUnresolvable',
          args: [update.ctmSessionId, update.latestRowHwm, 3],
        }, { timeoutMs: 10_000, priority: 'high', bestEffort: true });
        if (deadLetter?.deadLettered) {
          const error = new Error(
            `Conversation publication owner could not be resolved after ${deadLetter.attempts} attempts`,
          );
          error.code = 'CTM_CONVERSATION_PUBLICATION_UNRESOLVABLE';
          S.errorSink.report('conversation:publication-dead-letter', error, {
            ctmSessionId: update.ctmSessionId,
            latestRowHwm: Number(update.latestRowHwm || 0),
            attempts: Number(deadLetter.attempts || 0),
          });
        }
        continue;
      }
      const delivered = _notifyConversationUpdated(owner.ownerId, {
        ctmSessionId: owner.ownerId,
        committedRowHwm: update.latestRowHwm,
        latestRowHwm: update.latestRowHwm,
        latestMessageIndex: update.latestMessageIndex,
        latestTimestamp: update.latestTimestamp,
        projectionEpoch: update.projectionEpoch,
        reason: update.reason || 'durable-publication-replay',
      });
      if (delivered <= 0) {
        S.rowCursorRegistry.publish(update.ctmSessionId, {
          ctmSessionId: owner.ownerId,
          maxRowId: Number(update.latestRowHwm || 0),
          maxMessageIndex: Number(update.latestMessageIndex ?? -1),
          rowMaxTimestamp: String(update.latestTimestamp || ''),
          projectionEpoch: Number(update.projectionEpoch || 0),
        });
      }
      await runCtm._runCtmDbWorkerOp('runDbMutation', {
        action: 'markConversationUpdatePublished',
        args: [update.ctmSessionId, update.latestRowHwm],
      }, { timeoutMs: 10_000, priority: 'high', bestEffort: true });
    }
    S._conversationUpdateOutboxBackoff.recordSuccess();
    _setConversationUpdateOutboxState('healthy');
    if (S._conversationUpdateOutboxNeedsRecoveryNudge) {
      S._conversationUpdateOutboxNeedsRecoveryNudge = false;
      for (const debt of pdbOwner._conversationFreshnessDebtSnapshot()) {
        _notifyConversationUpdated(debt.sourceId, { reason: 'publication-outbox-recovered' });
      }
    }
  } catch (error) {
    S._conversationUpdateOutboxBackoff.recordFailure();
    S._conversationUpdateOutboxNeedsRecoveryNudge = true;
    _setConversationUpdateOutboxState('backing-off', error.message);
  } finally {
    S._conversationUpdateOutboxDrainRunning = false;
  }
}

function _startConversationUpdateOutboxPublisher() {
  if (S._conversationUpdateOutboxTimer) return;
  if (!S.conversationPublisherEnabled()) {
    console.warn('[conversation-publication] publisher paused by CTM_CONVERSATION_PUBLISHER=0; outbox retained');
    return;
  }
  S._conversationUpdateOutboxTimer = S._perfTracker.namedInterval('timer:conversation-outbox', () => {
    _drainConversationUpdateOutbox().catch(() => {});
  }, Math.max(250, Number(process.env.CTM_CONVERSATION_PUBLICATION_INTERVAL_MS || 1000)));
  S._conversationUpdateOutboxTimer.unref?.();
  _drainConversationUpdateOutbox().catch(() => {});
}

async function _readConversationImportDiagnosticsOffThread(sourceId = '', options = {}) {
  const timeoutMs = Math.max(100, Number(options.timeoutMs) || 5000);
  try {
    return await runCtm._runReadPoolOp('readConversationImportDiagnostics', {
      dbPath: S.dbModule.getDbPath(),
      sourceId: String(sourceId || '').trim(),
      limit: 250,
    }, { timeoutMs, requestClass: 'service' });
  } catch (error) {
    return {
      unavailable: true,
      reason: error?.code || error?.message || 'diagnostics_unavailable',
      aggregate: null,
      sources: [],
    };
  }
}

function _conversationStaleSourceEvidence(sessionId) {
  try {
    const db = S.dbModule.getDb();
    const canonicalId = loadCursor._resolveCanonicalRowSources(sessionId)?.canonicalSessionId || sessionId;
    const sources = db.prepare(`
      SELECT source_id, provider, adapter_kind, generation, observed_hwm, committed_hwm,
             continuation_json, state, last_error
        FROM conversation_sources WHERE canonical_session_id=? ORDER BY source_id
    `).all(canonicalId);
    const members = db.prepare(`
      SELECT member_id, member_role, generation, byte_cursor, observed_size,
             CASE WHEN partial_line='' THEN 0 ELSE 1 END AS partial_pending, committed_hwm
        FROM conversation_source_members WHERE source_id=? ORDER BY member_id
    `);
    return sources.map((source) => ({
      sourceId: source.source_id,
      provider: source.provider,
      adapter: source.adapter_kind,
      generation: Number(source.generation || 0),
      observedHwm: source.observed_hwm,
      committedHwm: source.committed_hwm,
      continuationPending: !!source.continuation_json,
      state: source.state,
      lastError: source.last_error || '',
      members: members.all(source.source_id).map((member) => ({
        memberId: member.member_id,
        role: member.member_role,
        generation: Number(member.generation || 0),
        byteCursor: Number(member.byte_cursor || 0),
        observedSize: Number(member.observed_size || 0),
        partialLinePending: !!member.partial_pending,
        committedHwm: member.committed_hwm,
      })),
    }));
  } catch {
    return [];
  }
}
function _shouldLogTargetedImportSkip(sourceId, reason) {
  const key = `${sourceId}:${reason}`;
  const now = Date.now();
  const last = S._targetedImportSkipLogAt.get(key) || 0;
  if (now - last < _TARGETED_IMPORT_SKIP_LOG_THROTTLE_MS) return false;
  S._targetedImportSkipLogAt.set(key, now);
  if (S._targetedImportSkipLogAt.size > 1000) {
    for (const [k, at] of S._targetedImportSkipLogAt) {
      if (now - at > _TARGETED_IMPORT_SKIP_LOG_THROTTLE_MS * 5) S._targetedImportSkipLogAt.delete(k);
    }
  }
  return true;
}

function _shouldContinueTargetedConversationRequest({
  priority,
  hasMore,
  imported,
  slices,
  maxSlices,
} = {}) {
  return priority === 'high'
    && hasMore === true
    && Number(imported || 0) > 0
    && Number(slices || 0) < Number(maxSlices || 0);
}

function _targetedConversationImportActivity(sourceIds) {
  let runningTurn = false;
  let focusedViewer = false;
  const ownerIds = new Set();
  for (const sourceId of sourceIds) {
    ownerIds.add(loadCursor._resolveOwnerCtmSessionId(sourceId) || sourceId);
  }
  for (const ownerId of ownerIds) {
    const session = S.sessions.get(ownerId);
    if (session?.abortController) runningTurn = true;
    if (!runningTurn) {
      try {
        const work = S.runtimeWorkRegistry.snapshot(ownerId);
        runningTurn = Number(work?.counts?.running || 0) > 0
          || (Array.isArray(work?.active) && work.active.length > 0);
      } catch { /* expected: runtimeWorkRegistry snapshot lookup can throw; runningTurn stays false, so the targeted import falls back to non-running-turn (lower) priority instead of failing the request */ }
    }
    for (const client of S.wss.clients) {
      if (client.readyState !== 1) continue;
      // The server keeps no whole-window hidden mirror; ws.viewing/ws.focused are
      // the only per-socket view state.
      if (client.focused === ownerId || client.viewing?.has(ownerId)) {
        focusedViewer = true;
        break;
      }
    }
  }
  return { runningTurn, focusedViewer };
}

function _recordDroppedTargetedConversationImport(ids, reason, opts, cause) {
  const now = Date.now();
  for (const id of ids) {
    const prior = S._conversationFreshnessDebt.get(id);
    pdbOwner._markConversationFreshnessDebt(id, {
      reason,
      cursorOnly: opts.cursorOnly,
      maxBytesPerFile: opts.maxBytesPerFile,
      firstRefusedAt: Number(prior?.firstRefusedAt || opts.firstRefusedAt || now),
      runningTurn: opts.runningTurn === true,
      focusedViewer: opts.focusedViewer === true,
      remarks: Number(prior?.remarks || 0) + 1,
      notBefore: now + 5000,
    }, cause);
  }
}

async function requestTargetedConversationImport(sourceIds, reason = 'session-db-catchup', opts = {}) {
  const ids = [...new Set((Array.isArray(sourceIds) ? sourceIds : [sourceIds])
    .map(v => String(v || '').trim())
    .filter(Boolean))];
  if (ids.length === 0) return { accepted: false, skipped: 'no_source_ids', imported: 0 };
  const activity = _targetedConversationImportActivity(ids);
  const priorityOptions = {
    ...opts,
    runningTurn: opts.runningTurn === true || activity.runningTurn,
    focusedViewer: opts.focusedViewer === true || activity.focusedViewer,
  };
  const initialPriority = S.targetedConversationImportPriority(reason, priorityOptions);
  const priority = S.droppedImportRetryPriority({
    priority: initialPriority,
    firstRefusedAt: opts.firstRefusedAt,
    runningTurn: priorityOptions.runningTurn,
    focusedViewer: priorityOptions.focusedViewer,
  });
  if (priority === 'low' && pdbOwner._dbOwnerIngestParked()) {
    _recordDroppedTargetedConversationImport(ids, reason, priorityOptions, 'ingest_parked');
    return { accepted: false, skipped: 'ingest_parked', imported: 0 };
  }
  if (priority === 'low' && scheduleRecent._underTransientLoadSurge()) {
    S._degradedOperations.degradeInsteadOfMain('targetedConversationImport', null, 'load_pressure');
    _recordDroppedTargetedConversationImport(ids, reason, priorityOptions, 'load_pressure');
    return { accepted: false, skipped: 'load_pressure', imported: 0 };
  }
  const payload = {
    reason,
    priority,
    lane: priority === 'low' ? 'background-targeted' : 'interactive-targeted',
    firstRefusedAt: Number(opts.firstRefusedAt || 0),
    runningTurn: priorityOptions.runningTurn,
    focusedViewer: priorityOptions.focusedViewer,
    ...(opts.cursorOnly === false ? { cursorOnly: false } : {}),
  };
  if (Number.isFinite(Number(opts.maxBytesPerFile)) && Number(opts.maxBytesPerFile) > 0) {
    payload.maxBytesPerFile = Number(opts.maxBytesPerFile);
  }
  const maxSlices = Math.max(1, Math.min(128, Number(opts.maxContinuationSlices || 64)));
  let slices = 0;
  let imported = 0;
  let results = [];
  let hasMore = false;
  do {
    results = await Promise.all(ids.map((id) => (
      S._targetedConversationImportCoalescer.requestResult(id, payload)
    )));
    slices += 1;
    const roundImported = results.reduce(
      (sum, result) => sum + Math.max(0, Number(result?.imported || 0)),
      0,
    );
    imported += roundImported;
    hasMore = results.some((result) => result?.hasMore === true);
    if (!_shouldContinueTargetedConversationRequest({
      priority,
      hasMore,
      imported: roundImported,
      slices,
      maxSlices,
    })) break;
    // Each worker dispatch remains one bounded slice. Yield here so urgent
    // writes and other event-loop work can run between giant-history chunks.
    await new Promise((resolve) => setImmediate(resolve));
  } while (true);
  const completed = results.every((result) => (
    result
    && result.hasMore !== true
    && Number(result.failed || 0) === 0
    && Number(result.missing || 0) === 0
    && !(Array.isArray(result.results) && result.results.some(S.isOutstandingImportResult))
  ));
  // The re-attest trigger. This is the main-thread completion of the targeted/delta import, and
  // `imported > 0` means at least one row was admitted for these sources. Map each admitted source to
  // the session that owns it and let the re-attest registry re-check that session's awaiting grants —
  // the owner's words now being in the store is exactly the event the re-attest waits for. Fired DETACHED: a
  // re-attest must never delay this import's own answer (its freshness path can re-enter here, which
  // the registry's per-session guard absorbs). No-op while the flag is off or no store is bound.
  if (imported > 0) {
    try {
      const sessionIds = [...new Set(ids
        .map((id) => (_resolveConversationUpdateOwner(id) || {}).ownerId)
        .map((value) => String(value || '').trim())
        .filter(Boolean))];
      if (sessionIds.length) void grantReattest.noteConversationAdmitted(sessionIds).catch(() => {});
    } catch {
      /* expected: a source id with no resolvable owner simply has no session to re-attest */
    }
  }
  return {
    accepted: true,
    completed,
    ...(results.length > 0 && results.every((result) => result?.skipped === 'missing-file') ? { skipped: 'missing-file' } : {}),
    imported,
    hasMore,
    results,
  };
}
exports._reducedConversationImportWorkOptions = _reducedConversationImportWorkOptions;
exports.runConversationImportOnDbOwner = runConversationImportOnDbOwner;
exports._notifyConversationUpdatedBatch = _notifyConversationUpdatedBatch;
exports.requestConversationImport = requestConversationImport;
exports._sessionMessageRowsHwm = _sessionMessageRowsHwm;
exports._notifyConversationUpdated = _notifyConversationUpdated;
exports._notifySessionImageRefsUpdated = _notifySessionImageRefsUpdated;
exports._setConversationUpdateOutboxState = _setConversationUpdateOutboxState;
exports._resolveConversationUpdateOwner = _resolveConversationUpdateOwner;
exports._drainConversationUpdateOutbox = _drainConversationUpdateOutbox;
exports._startConversationUpdateOutboxPublisher = _startConversationUpdateOutboxPublisher;
exports._readConversationImportDiagnosticsOffThread = _readConversationImportDiagnosticsOffThread;
exports._conversationStaleSourceEvidence = _conversationStaleSourceEvidence;
exports._shouldLogTargetedImportSkip = _shouldLogTargetedImportSkip;
exports._shouldContinueTargetedConversationRequest = _shouldContinueTargetedConversationRequest;
exports._targetedConversationImportActivity = _targetedConversationImportActivity;
exports._recordDroppedTargetedConversationImport = _recordDroppedTargetedConversationImport;
exports.requestTargetedConversationImport = requestTargetedConversationImport;
