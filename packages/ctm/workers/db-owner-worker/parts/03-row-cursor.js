'use strict';
const path = require('node:path');
const S = require('../state');
const sampleIngest = require('./01-sample-ingest');
const runOp = require('./02-run-op');

// --- boot: warm the program store schema on the core-owning worker --------------------------------
//
// The program tables are core-domain (lib/db-domain-tables.js). The program store's own ensure runs
// schema DDL through `db.exec`, which takes the cooperative cross-process core write lock — so running
// it lazily means the FIRST program write pays it, and (before the read side was fixed) the first
// program READ on the serving thread (lock timeout 0) could fail-fast into a bare 500. This warms the
// schema ONCE, at boot, on the SAME handle the program store will later use: `S.db.dbFor('programs')`
// resolves to `getDomainDb('core')`, exactly `createProgramStore`'s `getCoreDb`, so the store's own
// WeakSet memo then makes its first mutate free.
//
// It must run in the worker that OWNS the core tables and nowhere else — a telemetry worker must never
// open the core sibling just to warm this (opening a second writer onto core.db is the very contention
// this avoids). Which worker owns core: a per-domain worker owns ONLY its own sibling file, so it owns
// core iff its own dbPath is `core.db`; the base worker owns core unless the split has already moved
// `core` into that sibling (`isDomainFlipped('core')`).

/** Does THIS worker own the core-domain tables right now? Pure + injectable for the unit test. */
function _workerOwnsCoreTables(workerData = S.workerData || {}, isDomainFlipped) {
  const wd = workerData || {};
  if (wd.baseDbPath) return path.basename(String(wd.dbPath || '')).toLowerCase() === 'core.db';
  const flipped = typeof isDomainFlipped === 'function' ? isDomainFlipped : (S.db && S.db.isDomainFlipped);
  try {
    return !(typeof flipped === 'function' && flipped('core') === true);
  } catch {
    /* expected: an unreadable flip marker leaves the base file authoritative — the safe default */
    return true;
  }
}

/**
 * Warm the program store schema on the core-owning worker at boot. Never fatal and never swallowed: a
 * failure is REPORTED through the worker's error sink, and the store's lazy ensure on the write path
 * (lib/storage/program-store.js#createProgramStore#handle) stays the backstop. A no-op (returns false)
 * in any worker that does not own core. Dependencies are injectable so the behavior is unit-testable
 * without a live worker.
 * @returns {boolean} true when the ensure ran on this worker's core handle
 */
function _ensureProgramStoreSchemaAtBoot(deps = {}) {
  const workerData = deps.workerData || S.workerData || {};
  if (!_workerOwnsCoreTables(workerData, deps.isDomainFlipped)) return false;
  const db = deps.db || S.db;
  const report = typeof deps.report === 'function'
    ? deps.report
    : (label, error) => { try { S.errorSink.report(label, error); } catch { /* expected: a failing sink must not turn a reported non-fatal error into a fatal one */ } };
  const ensure = typeof deps.ensure === 'function'
    ? deps.ensure
    : (handle) => require('../../../lib/storage/program-store').ensureProgramStore(handle);
  let handle = null;
  try {
    handle = db && typeof db.dbFor === 'function' ? db.dbFor('programs') : null;
  } catch (error) {
    report('boot:program-store-ensure', error);
    return false;
  }
  if (!handle) return false;
  try {
    ensure(handle);
    return true;
  } catch (error) {
    // REPORT, then continue: this is a boot warm-up, not a gate — the store's own lazy ensure remains
    // the write-path backstop, so a failure here must not stop the worker from becoming ready.
    report('boot:program-store-ensure', error);
    return false;
  }
}



function _rowCursorSourceIds(op, payload, result) {
  const ids = new Set();
  const add = (value) => {
    const id = String(value || '').trim();
    if (id) ids.add(id);
  };
  add(payload?.sessionId);
  add(payload?.session_id);
  add(payload?.ctmSessionId);
  add(payload?.agentSessionId);
  if (op === 'runDbMutation' && payload?.action === 'commitConversationDelta') {
    const delta = Array.isArray(payload.args) ? payload.args[0] : null;
    add(delta?.canonicalSessionId);
    add(delta?.logicalSessionKey);
  } else if (op === 'runDbMutation' && payload?.action === 'commitConversationBatchV2') {
    const batch = Array.isArray(payload.args) ? payload.args[0] : null;
    for (const item of batch?.items || []) add(item?.sessionId);
  }
  for (const value of payload?.sourceIds || []) add(value);
  for (const value of result?.sourceIds || []) add(value);
  for (const value of result?.importedSources || []) add(value);
  for (const row of result?.results || []) {
    add(row?.sourceId);
    add(row?.agentId);
  }
  for (const value of Object.keys(payload?.providerByAgentId || {})) add(value);
  return [...ids];
}

async function _runOpWithCursorPublication(op, payload = {}, rowCursorBases = [], task = null) {
  sampleIngest._assertTaskLive(task);
  if (Array.isArray(rowCursorBases) && rowCursorBases.length > 0) {
    S.rowCursorRegistry.ingest(rowCursorBases);
  }
  const before = S.rowCursorRegistry.currentVersion();
  const revisionFloor = S.rowCursorRegistry.currentPublicationRevision();
  const result = await runOp._runOp(op, payload, task);
  sampleIngest._assertTaskLive(task);
  if (S.ROW_CURSOR_PUBLISHING_OPS.has(op)
      && S.rowCursorRegistry.currentVersion() === before
      && typeof S.db.seedRowCursorRegistry === 'function') {
    const sourceIds = _rowCursorSourceIds(op, payload, result);
    if (sourceIds.length > 0) S.db.seedRowCursorRegistry({ sourceIds, statFiles: false });
  }
  return {
    result,
    rowCursors: S.rowCursorRegistry.publishedAfter(before, { revisionFloor }),
    fileMetadata: op === 'flushSessionMetadataUpdates'
      ? (Array.isArray(payload.entries) ? payload.entries : [])
      : [],
  };
}
function _schedulePump() { if (S._pumpScheduled) return; S._pumpScheduled = true; setImmediate(() => { S._pumpScheduled = false; _pump(); }); }
function _pump() {
  if (S.active || S.closing) return;
  const dispatchNow = Date.now();
  const task = S.queue.next(dispatchNow, _postCancelledResponse);
  if (!task) {
    sampleIngest._postStatus();
    return;
  }
  if (task.priority === 'low') {
    S.observeLowDispatch({
      op: task.op,
      snapshot: S.workSignal?.snapshot(),
      queuedUrgent: S.queue.pendingUrgent(),
      queuedHigh: S.queue.pendingHigh(),
      at: dispatchNow,
    });
  }
  try {
    S.activeDecl = S.getDbOwnerDispatchDeclaration(task.op, task.payload);
    S.assertDbOwnerOpDispatch(S.activeDecl, {
      viaCoopScheduler: task.cooperativeSlice === true,
      priority: task.priority,
      op: task.op,
    });
  } catch (err) {
    S.active = null;
    S.activeTask = null;
    S.activeHint = '';
    S.activeDecl = null;
    S.failed += 1;
    S.parentPort.postMessage({ type: 'response', requestId: task.requestId, error: sampleIngest._serializeError(err) });
    _pump();
    return;
  }
  const admission = sampleIngest._sampleIngestAdmission(dispatchNow);
  // Extracted, unit-tested predicate (see db-owner-op-registry.js) so
  // ADMISSION_EXEMPT_OPS + CTM_ADMISSION_BOOT_EXEMPT are covered without a live
  // worker. This IS the production decision — tests call the same function.
  const admissionDecision = S.getAdmissionDispatchDecision(task.op, S.activeDecl, admission, {
    ingestAdmissionOp: S.INGEST_ADMISSION_OPS.has(task.op),
    bootExemptEnabled: S.ADMISSION_BOOT_EXEMPT_ENABLED,
  });
  if (admissionDecision === 'park') {
    task.admissionDeferred = true;
    task.notBefore = dispatchNow + 250;
    S.queue.requeueFront(task, task.priority);
    S.activeDecl = null;
    if (!S.admissionRetryTimer) {
      S.admissionRetryTimer = setTimeout(() => {
        S.admissionRetryTimer = null;
        _pump();
      }, 250);
      S.admissionRetryTimer.unref?.();
    }
    sampleIngest._postStatus();
    setImmediate(_pump);
    return;
  }
  if (admissionDecision === 'delay' && !task.admissionDelayed) {
    task.admissionDelayed = true;
    task.admissionDeferred = true;
    task.notBefore = dispatchNow + admission.delayMs;
    S.queue.requeueFront(task, task.priority);
    S.activeDecl = null;
    if (!S.admissionRetryTimer) {
      S.admissionRetryTimer = setTimeout(() => {
        S.admissionRetryTimer = null;
        _pump();
      }, admission.delayMs);
      S.admissionRetryTimer.unref?.();
    }
    sampleIngest._postStatus();
    setImmediate(_pump);
    return;
  }
  task.admissionDeferred = false;
  task.notBefore = 0;
  S.active = task.op;
  S.activeTask = task;
  S.activeSince = dispatchNow;
  S.activeHint = sampleIngest._payloadHint(task.payload);
  S.activeWedgeDumped = false;
  S.activeBudgetLogged = false;
  // Bump the loop-independent heartbeat right where active/activeSince/
  // activeHint are already set, so it cannot drift from the bookkeeping the
  // worker-side watchdog (below) and _describeWorkerActive already trust.
  try { S.dbOwnerHeartbeat?.beat(S.opIdForName(task.op)); } catch { /* expected: the heartbeat is best-effort observability; a write failure must not break dispatch */ }
  try {
    S.parentPort.postMessage({ type: 'started', requestId: task.requestId, priority: task.priority });
  } catch {}
  let isolationBroken = false;
  const dispatchError = new Error(`DB owner dispatch: ${task.op}`);
  Error.captureStackTrace?.(dispatchError, _pump);
  sampleIngest._postStatus();
  Promise.resolve()
    .then(() => sampleIngest._withAsyncDeadline(task, S.activeDecl, () => S.retryOnWriteLockBusy(() => _runOpWithCursorPublication(
      task.op,
      task.payload,
      task.rowCursorBases,
      task,
    ), {
      retries: S.WRITE_LOCK_RETRIES,
      backoffMs: 60,
      isRetryableError: (error) => S.isRetryableDbOwnerWriteError(error, { op: task.op, action: task.payload?.action }),
      onRetry: ({ attempt, retries }) => {
        S._writeLockRetryRollup.record(task.op, `retry-${attempt}-of-${retries}`);
      },
    }), dispatchError.stack))
    .then((published) => {
      S.completed += 1;
      S.consecutiveHeadDeadlines = 0;
      S.opQuarantine.recordSuccess(task.op, task.sourceKey);
      S.parentPort.postMessage({
        type: 'response',
        requestId: task.requestId,
        result: published.result,
        rowCursors: published.rowCursors,
        fileMetadata: published.fileMetadata,
      });
    }, (err) => {
      S.failed += 1;
      if (err?.code === 'OP_DEADLINE') {
        isolationBroken = true;
        S.isolationRecycleCount += 1;
        S.deadlineCount += 1;
        S.consecutiveHeadDeadlines += 1;
        const quarantine = S.opQuarantine.recordDeadline(task.op, task.sourceKey);
        console.error(
          `[db-owner-deadline] op='${task.op}' expectedMs=${S.activeDecl.expectedMs} ` +
          `budgetMs=${err.budgetMs} args=${sampleIngest._argsSummary(task.payload)}\n${sampleIngest._capStackFrames(err.dispatchStack)}`
        );
        if (quarantine?.wedgeSuspect) {
          console.error(`[db-owner] wedge-suspect deadlines=${S.opQuarantine.snapshot().windowDeadlineCount} head=${task.op} source=${task.sourceKey || 'unknown'}`);
        }
        if (quarantine) sampleIngest._postStatus();
      } else {
        S.consecutiveHeadDeadlines = 0;
        S.opQuarantine.recordOtherFailure();
      }
      S.parentPort.postMessage({ type: 'response', requestId: task.requestId, error: sampleIngest._serializeError(err) });
      if (isolationBroken) {
        // Promise.race cannot cancel an async continuation. Do not release this
        // serial queue lease: the parent must terminate the worker before any
        // queued operation may run, even when automatic threshold recycling is off.
        S.parentPort.postMessage({
          type: 'isolation-recycle',
          reason: `operation deadline invalidated worker isolation: ${task.op}`,
        });
      } else if (S.AUTO_RECYCLE && S.consecutiveHeadDeadlines >= S.AUTO_RECYCLE_AFTER && S.queue.pendingHigh() > 0) {
        S.parentPort.postMessage({ type: 'recycle', reason: `head deadline threshold reached by ${task.op}` });
      }
    })
    .finally(() => {
      if (isolationBroken) return;
      S.active = null;
      S.activeTask = null;
      S.activeHint = '';
      S.activeDecl = null;
      S.activeWedgeDumped = false;
      S.activeBudgetLogged = false;
      try { S.dbOwnerHeartbeat?.clear(); } catch { /* expected: same best-effort observability rationale as the beat() call above */ }
      _schedulePump();
    });
}

function _enqueue(msg) {
  const payload = S.decodeTransferPayload(msg);
  const sourceKey = S.sourceKeyForDbOwnerPayload(payload);
  const admission = S.opQuarantine.admit(msg.op, sourceKey);
  if (!admission.allowed) {
    const error = new Error(`DB owner operation is cooling down after consecutive deadlines: ${msg.op}`);
    error.code = 'CTM_DB_OWNER_OP_QUARANTINED';
    error.retryAfterMs = admission.retryAfterMs;
    S.parentPort.postMessage({ type: 'response', requestId: msg.requestId, error: sampleIngest._serializeError(error) });
    return;
  }
  const coalesceKey = String(msg.coalesceKey || '');
  for (const superseded of S.queue.removeCoalesceKey(coalesceKey)) {
    superseded.cancelled = true;
    _postCancelledResponse(superseded, 'superseded');
  }
  const admitted = S.queue.push({
    requestId: msg.requestId,
    op: msg.op,
    payload,
    sourceKey,
    rowCursorBases: Array.isArray(msg.rowCursorBases) ? msg.rowCursorBases : [],
    expiresAt: Math.max(0, Number(msg.expiresAt) || 0),
    deadline: Math.max(0, Number(msg.deadline || msg.expiresAt) || 0),
    requestClass: String(msg.requestClass || ''),
    priority: msg.priority === 'urgent' ? 'urgent' : (msg.priority === 'low' ? 'low' : 'high'),
    cooperativeSlice: msg.cooperativeSlice === true,
    coalesceKey,
    cancelView: msg.cancelBuffer instanceof SharedArrayBuffer ? new Int32Array(msg.cancelBuffer) : null,
    cancelled: false,
    enqueuedAt: Date.now(),
  }, msg.priority);
  for (const expired of admitted.evicted || []) _postCancelledResponse(expired, 'expired');
  if (!admitted.accepted) {
    S.queueFull += 1;
    if (admitted.lane === 'urgent') S.queueFullUrgent += 1;
    else if (admitted.lane === 'high') S.queueFullHigh += 1;
    else S.queueFullLow += 1;
    const error = new Error(`DB owner ${admitted.lane} lane is full`);
    error.code = admitted.code;
    S.parentPort.postMessage({ type: 'response', requestId: msg.requestId, error: sampleIngest._serializeError(error) });
    sampleIngest._postStatus();
    return;
  }
  S.enqueued += 1;
  _schedulePump();
}

function _postCancelledResponse(task, reason = '') {
  if (!task?.requestId) return;
  const expired = task.deadline > 0 && Date.now() >= task.deadline;
  const error = new Error(`DB owner worker request ${reason || (expired ? 'expired' : 'cancelled')} before execution: ${task.op || 'unknown'}`);
  error.code = expired ? 'CTM_DB_OWNER_REQUEST_EXPIRED' : 'CTM_DB_OWNER_REQUEST_CANCELLED';
  S.parentPort.postMessage({
    type: 'response',
    requestId: task.requestId,
    error: sampleIngest._serializeError(error),
  });
}

function _cancel(requestId) {
  if (!requestId) return;
  const removed = S.queue.remove(requestId);
  if (removed) _postCancelledResponse(removed);
  else if (S.activeTask?.requestId === requestId) S.activeTask.cancelled = true;
  sampleIngest._postStatus();
}

function _close() {
  clearInterval(S.admissionSampler); // closing is already set by the 'close' message handler
  const cancelled = S.queue.drainAllWithCancel((task) => _postCancelledResponse(task));
  let closeError = null; try { S.db.closeDb({ checkpointMode: 'NONE' }); } catch (err) { closeError = err?.message || String(err); S.errorSink.report('close', err, { bypassRateLimit: true }); }
  S.ready = false;
  try { S.parentPort.postMessage({ type: 'closed', cancelled, closeError }); } catch {}
  setImmediate(() => {
    try { S.parentPort.close(); } catch {}
  });
}

function _boot() {
  try {
    const dbPath = S.workerData && S.workerData.dbPath;
    if (!dbPath) throw new Error('DB owner worker requires dbPath');
    if (S.workerData.initDb) S.db.initDb(dbPath);
    else S.db.connectDb(dbPath);
    // A per-DOMAIN worker's dbPath is a sibling file (core.db/telemetry.db) whose getDb() has no
    // base-resident `settings` table. Tell db.js the true base path so flip detection and
    // cross-domain handle resolution anchor to it (fixes "no such table: ctm_sessions" on
    // cross-domain ops like upsertSmartRoutingSummary). Must run AFTER connectDb (which resets it).
    if (S.workerData.baseDbPath && typeof S.db.setBaseDbPath === 'function') S.db.setBaseDbPath(S.workerData.baseDbPath);
    // Warm the program store schema on the core-owning worker, once, on its own core handle (see the
    // note above `_ensureProgramStoreSchemaAtBoot`). Non-fatal: a failure is reported and boot proceeds.
    _ensureProgramStoreSchemaAtBoot();
    // A recycled worker shares its predecessor's heartbeat SharedArrayBuffer (the
    // client passes the same buffer to every spawn). Reset it here so a fresh
    // worker never inherits a stale "active" reading from the dead worker that
    // triggered the recycle (e.g. an isolation-recycle, which never runs this
    // module's own clear() — see the isolationBroken early-return in _pump()).
    try { S.dbOwnerHeartbeat?.clear(); } catch { /* expected: best-effort observability reset, must not block boot */ }
    S.ready = true;
    S.parentPort.postMessage({ type: 'ready', status: sampleIngest._status() });
  } catch (err) {
    S.parentPort.postMessage({ type: 'fatal', ...sampleIngest._serializeError(err) });
  }
}
exports._rowCursorSourceIds = _rowCursorSourceIds;
exports._runOpWithCursorPublication = _runOpWithCursorPublication;
exports._schedulePump = _schedulePump;
exports._pump = _pump;
exports._enqueue = _enqueue;
exports._postCancelledResponse = _postCancelledResponse;
exports._cancel = _cancel;
exports._close = _close;
exports._boot = _boot;
exports._workerOwnsCoreTables = _workerOwnsCoreTables;
exports._ensureProgramStoreSchemaAtBoot = _ensureProgramStoreSchemaAtBoot;
