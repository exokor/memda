const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const pdbOwner = require('./05-db-owner');
const notifyConversation = require('./09-notify-conversation');
const checkpointWal = require('./10-checkpoint-wal');
const path = require('path');
const readPoolBreadcrumb = require('../../lib/read-pool-breadcrumb');
const { getDataDir } = require('../../lib/data-dir');


function _getReadPoolClient() {
  if (!S.CTM_READ_POOL_ENABLED) return null;
  if (!S._ctmReadPool) {
    // The pool opts its OWN breadcrumb dir in explicitly, derived once from the server's data
    // dir and shared with the boot scan below. lib/read-pool-breadcrumb.js no longer defaults to
    // getDataDir(), so a client that gives no breadcrumbDir (tests, fixtures, helpers) writes nothing.
    const breadcrumbDir = path.join(getDataDir(), readPoolBreadcrumb.BREADCRUMB_DIR_NAME);
    S._ctmReadPool = S.createReadPoolClient({
      logger: console,
      breadcrumbDir,
      // The single authoritative bootstrap identity for this server boot: captured once
      // by the pool (and forwarded to its workers / bulk child) as read-only consistency
      // metadata. The lazy factory, wrappers and routing above are unchanged.
      historyReaderContext: { serverBootId: S._serverBootId },
      onBatchSliceConsumed: () => S._loadPressure.consumeBatchToken(),
      // Fires after every real retirement, whichever of the two call sites
      // triggered it (the standing idle-retire timer inside the pool itself, or the
      // pressure-time call from _trimMemoryPressureCaches below) -- one hook, both paths.
      onWorkerRetired: ({ count, heapUsedBefore }) => {
        S._reclaimRecorder.recordReclaim({
          action: 'retire',
          // The RETIRED workers' heap (summed), captured by the pool before close() zeroed it.
          detail: { heapUsedBefore: Number(heapUsedBefore) || 0, workersRetired: count },
          beforeFootprintMB: S._sessionResourceSampler.snapshot?.platform?.main?.footprintMB ?? null,
        });
      },
    });
    // Warm in the background so the first Conversation load doesn't pay spawn cost.
    S._ctmReadPool.start().catch((err) => console.error('[read-pool] start failed:', err.message));
    // Read-pool isolate OOM containment: report (once) every read-pool worker from
    // a previous process that died with an op in flight, then reclaim its breadcrumb files. Async
    // and fire-and-forget: a scan failure is logged and boot continues (REPORT).
    readPoolBreadcrumb.scanReadPoolBreadcrumbs({
      dir: breadcrumbDir,
      log: console,
      isPidAlive: readPoolBreadcrumb.defaultIsPidAlive,
    }).catch((error) => {
      console.error(`[read-pool] breadcrumb scan failed: ${error.message}`);
    });
  }
  return S._ctmReadPool;
}
// The read-pool read side of the worker/domain-routing design. Read call sites set
// payload.dbPath = getDbPath() (base); this rewrites it to the op's flip-aware domain
// sibling so the read-pool worker (which opens `_readonlyDb(payload.dbPath)`) serves it
// from the right file post-flip. Applied at BOTH read dispatch choke points
// (_runReadPoolOp and _offthreadRead — _offthreadRead does NOT go through _runReadPoolOp).
// Flag OFF: `_domainSplitEnabled()` false ⇒ returns payload unchanged (base) ⇒
// byte-identical. Flag ON: only a real OP_META-tagged single-domain read is rewritten
// (untagged / JOIN / cross-domain stays 'unclassified' ⇒ base); resolveFlipAwareReadDbPath
// is a no-op pre-flip (resolves back to base) and only diverges once the domain flips.
// Any failure falls through to the base dbPath — never worse than pre-split behavior.
function _domainRouteReadPayload(op, payload) {
  if (!S._domainSplitEnabled() || !payload || !payload.dbPath) return payload;
  if (S._dal.isBaseResidentOp(op, payload)) return payload; // see dal.js isBaseResidentOp doc
  try {
    const domain = S._dal.resolveDomain(op, payload);
    if (domain && domain !== 'unclassified') {
      const routed = S._dal.resolveFlipAwareReadDbPath(domain, payload.dbPath);
      if (routed && routed !== payload.dbPath) return { ...payload, dbPath: routed };
    }
  } catch {
    // fall through to the base dbPath
  }
  return payload;
}

function _runReadPoolOp(op, payload = {}, options = {}) {
  const pool = _getReadPoolClient();
  if (!pool) {
    const err = new Error('CTM read pool disabled');
    err.code = 'CTM_READ_POOL_DISABLED';
    return Promise.reject(err);
  }
  return pool.request(op, _domainRouteReadPayload(op, payload), options);
}

function _queueCodexSessionLink(id, session, options) {
  return S._mainTranscriptReads.queueCodexLink(id, session, options);
}

async function _readMobileAuthStore(method, ...args) {
  const result = await _runReadPoolOp('readMobileAuthStore', {
    dbPath: S.dbModule.getDbPath(),
    method,
    args,
  }, {
    requestClass: 'interactive',
    timeoutMs: 5000,
    telemetryReason: `mobile-auth:${String(method || 'unknown')}`,
  });
  return result?.value;
}

// The REQUEST-PATH device-token
// lookup, moved OFF the base writer. `S.mobileAuthStore.resolveDeviceToken` is bridged to the
// db-owner worker (_installStoreMutationBridges below), so awaiting it inside a request queued the
// auth step behind whatever owner write held the writer — a stall with no response
// headers, including a pool peer's bearer that can never match a device row. The lookup
// is pure reads (lib/mobile-auth-store.js#lookupDeviceToken), so it is served by the same declared
// read-pool op `readMobileAuthStore` that GET /api/auth/pairing-requests already reads through —
// never `runStoreMutation`. The caller bounds it with its own deadline.
async function _lookupDeviceTokenOffWriter(token, context = {}) {
  return _readMobileAuthStore('lookupDeviceToken', token, context);
}

// The one WRITE a lookup can produce: the 60 s-throttled sliding renewal. Dispatched fire-and-forget
// on the LOW lane — never awaited on the request path, so a busy writer can delay the renewal but
// never the response. It reuses the already-declared `mobileAuth.resolveDeviceToken` action: the
// worker re-runs the pure lookup (whose own throttle agrees a write is due, since the caller only
// dispatches when `renewal` is non-null) and applies the UPDATE. A dedicated
// `mobileAuth.applyDeviceTokenRenewal` action was rejected — it would need a budget declaration in
// lib/db-owner-op-registry.js and a case in lib/db-owner-store-mutations.js, neither of which this
// change owns.
// At most ONE renewal in flight per device row: the throttle is decided from the DB row, so while the
// writer is stalled every request for the token would otherwise queue another renewal op behind it.
const _deviceTokenRenewalsInFlight = new Set();
function _dispatchDeviceTokenRenewal(token, context = {}, renewal = null) {
  if (!renewal) return null;
  const renewalKey = String(renewal.id || '');
  if (renewalKey && _deviceTokenRenewalsInFlight.has(renewalKey)) return null;
  if (renewalKey) _deviceTokenRenewalsInFlight.add(renewalKey);
  const pending = _runCtmDbWorkerOp('runStoreMutation', {
    action: 'mobileAuth.resolveDeviceToken',
    args: [token, {
      remoteIp: context.remoteIp || '',
      userAgent: context.userAgent || '',
      transport: 'remote',
    }],
  }, { priority: 'low', requestClass: 'background' });
  // REPORT: a renewal that could not run is not this request's failure (the response already
  // carried), so it is reported through the error sink and swallowed — never surfaced to the caller.
  return pending.catch((error) => {
    try { S.errorSink.report('mobile-auth:device-token-renewal', error, {}); } catch { /* expected: a reporting fault must never escape the fire-and-forget tail */ }
  }).finally(() => { if (renewalKey) _deviceTokenRenewalsInFlight.delete(renewalKey); });
}
async function _refreshControlSnapshot({ reason = 'scheduled' } = {}) {
  if (S._controlSnapshotRefreshPromise) {
    S._controlSnapshotRefreshPending = true;
    return S._controlSnapshotRefreshPromise;
  }
  const expectedGeneration = S._controlSnapshot.snapshot().generation;
  S._controlSnapshotRefreshPromise = _runReadPoolOp('readControlSnapshot', {
    dbPath: S.dbModule.getDbPath(),
  }, {
    timeoutMs: Math.max(1000, Number(process.env.CTM_CONTROL_SNAPSHOT_TIMEOUT_MS) || 10_000),
    telemetryReason: `control-snapshot:${reason}`,
  }).then((payload) => {
    const published = S._controlSnapshot.publishIfCurrent(payload, { source: reason, expectedGeneration });
    if (!published.published) S._controlSnapshotRefreshPending = true;
    return S._controlSnapshot.snapshot();
  }).finally(() => {
    S._controlSnapshotRefreshPromise = null;
    if (S._controlSnapshotRefreshPending) {
      S._controlSnapshotRefreshPending = false;
      _scheduleControlSnapshotRefresh('coalesced');
    }
  });
  return S._controlSnapshotRefreshPromise;
}

function _scheduleControlSnapshotRefresh(reason = 'scheduled') {
  setImmediate(() => {
    _refreshControlSnapshot({ reason }).catch((error) => {
      console.warn('[control-snapshot] refresh failed:', error.message);
    });
  });
}

async function _readRuntimeProjectionOffThread(kind, sessionId, options = {}) {
  try {
    const result = await _runReadPoolOp('readRuntimeProjection', {
      dbPath: S.dbModule.getDbPath(),
      kind,
      sessionId,
      turnId: options.turnId || '',
      afterSeq: options.afterSeq || 0,
      status: options.status || '',
      limit: options.limit,
    }, { timeoutMs: Math.max(1000, Number(process.env.CTM_RUNTIME_READ_TIMEOUT_MS) || 15000) });
    return result ? result.projection : null;
  } catch (error) {
    console.error(`[runtime-read:${kind}] off-thread projection failed:`, error.message);
    return null;
  }
}

async function _readHostedStorageContextOffThread(instance) {
  try {
    const result = await _runReadPoolOp('getHostedRuntimeStorageContext', {
      dbPath: S.dbModule.getDbPath(),
      instanceId: instance?.instanceId || instance?.instance_id || '',
      identity: instance || null,
    }, { timeoutMs: Math.max(1000, Number(process.env.CTM_HOSTED_STORAGE_READ_TIMEOUT_MS) || 15000) });
    return {
      workspaceBindings: Array.isArray(result?.workspaceBindings) ? result.workspaceBindings : [],
      syncSchema: result?.syncSchema && typeof result.syncSchema === 'object' ? result.syncSchema : {},
      // conversationProjection no longer round-trips through the worker here — it's
      // multi-second batch-shaped SQL (see _refreshConversationProjectionDiagSnapshot)
      // that used to run inline on this ~30s-polled path. Read the background snapshot.
      conversationProjection: S._conversationProjectionDiagSnapshot,
    };
  } catch (error) {
    console.error('[hosted-storage] off-thread status read failed:', error.message);
    return {
      workspaceBindings: [],
      syncSchema: { unavailable: true, error: 'read_pool_unavailable' },
      conversationProjection: S._conversationProjectionDiagSnapshot,
    };
  }
}

async function _refreshConversationProjectionDiagSnapshot() {
  if (S._conversationProjectionDiagRefreshInFlight) return; // single-flight
  S._conversationProjectionDiagRefreshInFlight = true;
  try {
    const result = await _runReadPoolOp('readConversationProjectionDiagnostics', {
      dbPath: S.dbModule.getDbPath(),
    }, {
      requestClass: 'batch',
      timeoutMs: 60_000,
      telemetryReason: 'conversation-projection-diagnostics',
    });
    if (result && typeof result === 'object') {
      S._conversationProjectionDiagSnapshot = { ...result, pending: false, stale: false };
    }
  } catch (error) {
    console.error('[conversation-projection] background diagnostics refresh failed:', error.message);
    // Keep serving the previous snapshot rather than flipping hostedReadiness to
    // "degraded" on a transient read-pool hiccup — just mark it stale.
    S._conversationProjectionDiagSnapshot = { ...S._conversationProjectionDiagSnapshot, stale: true };
  } finally {
    S._conversationProjectionDiagRefreshInFlight = false;
  }
}

async function _hydrateCanonicalAgentEventCaches(sessionIds) {
  const { hydrateCanonicalEventsChunked } = require('../../lib/canonical-event-hydration-chunker');
  try {
    await hydrateCanonicalEventsChunked(sessionIds, {
      batchSize: S.CANONICAL_HYDRATE_BATCH_SIZE,
      fetchBatch: (batch) => _runReadPoolOp('readCanonicalAgentEvents', {
        dbPath: S.dbModule.getDbPath(),
        sessionIds: batch,
      }, { timeoutMs: Math.max(2000, Number(process.env.CTM_CANONICAL_HYDRATE_TIMEOUT_MS) || 30000) }),
      onBatch: (batch, result) => {
        for (const sessionId of batch) {
          S.agentSessionKernel.hydrateCanonicalEventCache(sessionId, result?.eventsBySession?.[sessionId] || []);
        }
        // This cache hydration only ever seeds a bounded recent-event LRU (older history
        // is served from the canonical DB on demand), so a truncated session is a
        // diagnosable-but-tolerable condition, not a hard failure — just log it.
        const truncatedIds = Object.keys(result?.truncated || {}).filter((id) => result.truncated[id]);
        if (truncatedIds.length) {
          console.warn(`[runtime-read:canonical-hydrate] truncated ${truncatedIds.length}/${batch.length} session(s) at the per-session event cap:`, truncatedIds.slice(0, 10));
        }
      },
    });
    return true;
  } catch (error) {
    console.error('[runtime-read:canonical-hydrate] off-thread hydration failed:', error.message);
    return false;
  }
}

function _ingestRowCursorSeedResult(result) {
  const snapshots = Array.isArray(result?.rowCursors) ? result.rowCursors : [];
  if (snapshots.length === 0) return 0;
  return S.rowCursorRegistry.ingest(snapshots).length;
}

function _seedRowCursorRegistryOffMain(sourceIds, options = {}) {
  const ids = Array.isArray(sourceIds)
    ? [...new Set(sourceIds.map((value) => String(value || '').trim()).filter(Boolean))]
    : [];
  return _runReadPoolOp('seedRowCursorRegistry', {
    dbPath: S.dbModule.getDbPath(),
    ...(ids.length ? { sourceIds: ids } : {}),
  }, {
    timeoutMs: options.timeoutMs,
    heavy: true,
    priority: options.priority,
    requestClass: options.requestClass || 'row-cursor-seed',
    coalesceKey: options.coalesceKey || '',
  }).then((result) => {
    _ingestRowCursorSeedResult(result);
    return result;
  });
}

function _seedScopedRowCursorRegistryOffMain(sourceIds, options = {}) {
  const ids = Array.isArray(sourceIds)
    ? [...new Set(sourceIds.map((value) => String(value || '').trim()).filter(Boolean))]
    : [];
  return _runReadPoolOp('seedScopedRowCursorRegistry', {
    dbPath: S.dbModule.getDbPath(),
    sourceIds: ids,
  }, {
    timeoutMs: options.timeoutMs,
    heavy: false,
    priority: options.priority,
    requestClass: 'interactive',
    coalesceKey: options.coalesceKey || '',
  }).then((result) => {
    _ingestRowCursorSeedResult(result);
    return result;
  });
}
function _getWorktreeWorkerClient() {
  if (!S.CTM_WORKTREE_WORKER_ENABLED) return null;
  if (!S._ctmWorktreeWorker) {
    S._ctmWorktreeWorker = S.createWorktreeWorkerClient({ logger: console });
    S._ctmWorktreeWorker.start().catch(error => console.error('[worktree-worker] start failed:', error.message));
  }
  return S._ctmWorktreeWorker;
}
function _getFileResolverWorkerClient() {
  if (!S.CTM_WORKTREE_WORKER_ENABLED) return null;
  if (!S._ctmFileResolverWorker) {
    S._ctmFileResolverWorker = S.createWorktreeWorkerClient({ logger: console });
    S._ctmFileResolverWorker.start().catch(error => console.error('[file-resolver-worker] start failed:', error.message));
  }
  return S._ctmFileResolverWorker;
}
async function _runFileResolverWorkerOp(payload, options = {}) {
  const worker = _getFileResolverWorkerClient();
  if (!worker) {
    const error = new Error('CTM file resolver worker disabled');
    error.code = 'CTM_WORKTREE_WORKER_DISABLED';
    error.statusCode = 503;
    throw error;
  }
  try {
    return await worker.request('resolveFileReference', payload, options);
  } catch (error) {
    if (!error.statusCode && /^CTM_WORKTREE_WORKER_/.test(String(error.code || ''))) error.statusCode = 503;
    throw error;
  }
}
async function _runWorktreeWorkerOp(op, payload = {}, options = {}) {
  const worker = _getWorktreeWorkerClient();
  if (!worker) {
    const error = new Error('CTM worktree worker disabled');
    error.code = 'CTM_WORKTREE_WORKER_DISABLED';
    error.statusCode = 503;
    throw error;
  }
  try {
    return await worker.request(op, payload, options);
  } catch (error) {
    if (!error.statusCode && /^CTM_WORKTREE_WORKER_/.test(String(error.code || ''))) error.statusCode = 503;
    throw error;
  }
}

async function _runCtmDbWorkerOp(op, payload = {}, options = {}) {
  // Never throw synchronously: these ops run from setInterval/setTimeout callbacks, where a
  // synchronous throw becomes an uncaughtException that takes down the whole process. Any
  // failure to obtain the worker must surface as a rejected promise the caller can .catch().
  let worker;
  try {
    worker = pdbOwner._getCtmDbWorkerClient();
  } catch (err) {
    return Promise.reject(err);
  }
  if (!worker) {
    const err = new Error('CTM DB owner worker disabled');
    err.code = 'CTM_DB_OWNER_WORKER_DISABLED';
    return Promise.reject(err);
  }
  // Ops the
  // registry declares `blocking:true` (currently only runVacuum) must never dispatch
  // through `_ctmDbWorker` — that is the whole point of the maintenance worker. The
  // declaration lookup is the same one _pump() uses on the worker thread; doing it
  // here, before postMessage, is what actually keeps a multi-minute VACUUM off the
  // interactive queue instead of just asserting it should be after the fact.
  let declaration = null;
  try { declaration = S.getDbOwnerDispatchDeclaration(op, payload); } catch { /* expected: unknown op falls through to the normal worker, whose own dispatch will reject it with the real error */ }
  // A declaration's `worker:'maintenance'` is load-bearing even when the op is not
  // `blocking` — `runBootRepairs` is a low-priority background slice chain whose single repair unit
  // is a synchronous helper call that can take many seconds, so it must never share the interactive
  // client's queue with listPendingConversationUpdates/loadOwnerPresence. runVacuum and
  // verifyMemdaProjection declare `blocking:true` (and `worker:'maintenance'`), so OR-ing the two
  // spellings keeps a future op from routing by declaration and still landing on the interactive
  // owner. `options.worker === 'maintenance'` is the caller's redundant, fail-safe spelling: the
  // declaration stays authoritative, but a caller that passes it still routes off the interactive
  // owner even if the declaration lookup above threw and left `declaration` null.
  //
  // quickCheckDomainFile keeps its declaration (the worker's case list is pinned to the registry) but
  // no longer reaches this function in production: lib/db-integrity-probe.js runs it in its own
  // short-lived worker_thread (createQuickCheckOffOwnerRunner, wired from server/parts/60-run-boot.js)
  // so it occupies neither owner lane. That is what keeps the maintenance queue below short enough
  // for runBootRepairs' 30 s caller-side slice timeout.
  const maintenanceBound = declaration?.blocking === true
    || declaration?.worker === 'maintenance'
    || options.worker === 'maintenance';
  if (maintenanceBound) {
    let maintenanceWorker;
    try {
      maintenanceWorker = pdbOwner._getCtmDbMaintenanceWorkerClient();
    } catch (err) {
      return Promise.reject(err);
    }
    if (!maintenanceWorker) {
      const err = new Error('CTM DB maintenance worker disabled');
      err.code = 'CTM_DB_OWNER_WORKER_DISABLED';
      return Promise.reject(err);
    }
    // Real gate now, not a dead constant — see its declaration for why this matters more,
    // not less, after blocking ops moved to their own thread. Keyed on `exclusiveLock`, NOT on
    // `blocking`: the flag exists for VACUUM's EXCLUSIVE whole-file lock, and a report-only
    // quick_check ("changes nothing else") must not suppress the sweeps it short-circuits.
    // `declaration?.` because the `options.worker === 'maintenance'` fallback can reach here
    // with a null declaration (the lookup threw) — there is no lock to raise then.
    const exclusiveLock = declaration?.exclusiveLock === true;
    if (exclusiveLock) S._dbMaintenanceInProgress = true;
    try {
      return await maintenanceWorker.request(op, payload, options);
    } finally {
      if (exclusiveLock) S._dbMaintenanceInProgress = false;
      pdbOwner._scheduleCtmDbMaintenanceWorkerIdleClose();
    }
  }
  const requestClass = String(options.requestClass || 'interactive');
  const pressure = S._loadPressure.getStatus();
  if (!S.canRunDbOwnerProducer(requestClass, pressure)) {
    const error = new Error('DB owner background work deferred by load pressure');
    error.code = 'CTM_LOAD_PRESSURE_DEFERRED';
    return Promise.reject(error);
  }
  await worker.start();
  if (requestClass === 'background' && pressure.allowBatchSlice === true) {
    S._loadPressure.consumeBatchToken();
  }
  // The worker-routing and schema-lane design ("A. Worker-op
  // domain routing") is the shared choke point for the worker ops the earlier pass deferred
  // per-function domain routing on (flushSessionMetadataUpdates, appendRuntimeEventsBatch,
  // batchRestoreIdentities, persistRecentSessionIndex, materializeRestoredSessionIndex,
  // persistJsonlReconciliationBatch, addApprovalObservationsBatch, pruneApprovalObservations,
  // pruneApprovalAiRefinementRules — see lib/db-owner-op-registry.js for the full op-name
  // list this function dispatches). Flag OFF: `_domainSplitEnabled()` is false, so this
  // whole block is skipped and dispatch is EXACTLY `worker.request(op, payload, options)`
  // below — byte-identical to every call site's behavior before this change, still the
  // one pinned `_ctmDbWorker` on `task-manager.db`. Flag ON, the op carries a real
  // OP_META domain, AND that domain has actually flipped: redirect to that domain's own
  // owner-worker client (same flip-aware decision lib/dal.js's write() uses) instead of
  // the base worker — this is what lets a domain-scoped worker's own getDb() actually be
  // reached for these ops, with zero edits to the op functions themselves. Any resolution
  // failure (including pre-flip, where resolveDbOwnerWriterClient itself resolves back to
  // the base file) falls through to the base worker — a routing bug must never be worse
  // than the dispatch predating this choke point.
  if (S._domainSplitEnabled()) {
    try {
      const domain = S._dal.resolveDomain(op, payload);
      if (domain && domain !== 'unclassified') {
        const domainClient = await S._dal.resolveDbOwnerWriterClient(domain, S.dbModule.getDbPath());
        if (domainClient && domainClient !== worker) return domainClient.request(op, payload, options);
      }
    } catch {
      // fall through to the base worker
    }
  }
  return worker.request(op, payload, options);
}

function _runCtmDbWorkerCooperativeSlice(capability, op, payload = {}, options = {}) {
  if (capability !== S._conversationImportCooperativeCapability) {
    const error = new Error('Cooperative DB-owner dispatch requires the scheduler capability');
    error.code = 'CTM_DB_OWNER_COOPERATIVE_CAPABILITY_REQUIRED';
    return Promise.reject(error);
  }
  return _runCtmDbWorkerOp(op, payload, {
    ...options,
    cooperativeCapability: capability,
  });
}

function _notifyMemdaProjectionRepair(result, reason) {
  if (!result?.sessionId) return;
  notifyConversation._notifyConversationUpdated(result.sessionId, {
    reason,
    projectionChanged: true,
    projectionEpoch: Number(result.projectionEpoch || 0),
  });
  // 'suspect' means the row store never caught up to its source — a local
  // rebuild can only reproduce the same under-count, so the fix is a re-import, not
  // another rewrite-down. Passive history reads only raise an already queued job; this is the
  // explicit correctness-repair path that may re-arm a completed source for re-import.
  if (result.needsReimport) {
    try {
      S._memdaHistoryMigrationRuntime?.raisePriority(result.sessionId, 0, { force: true });
    } catch (error) {
      S.errorSink.report('memda-history:reimport-dispatch', error, { sessionId: result.sessionId });
    }
  }
}

function _recordMemdaProjectionHealth(health) {
  if (!health || typeof health !== 'object') return;
  S.memdaHistoryRepairMetrics.setProjectionHealth(health);
  const ageSeconds = Math.max(0, Number(health.oldestInvalidAgeSeconds) || 0);
  if (ageSeconds <= 15 * 60) {
    S._memdaProjectionHealthAlertedAt = 0;
    return;
  }
  const now = Date.now();
  if (S._memdaProjectionHealthAlertedAt && now - S._memdaProjectionHealthAlertedAt < 15 * 60 * 1000) return;
  S._memdaProjectionHealthAlertedAt = now;
  console.error(
    `[memda-history] service alert: projection invalid for ${ageSeconds}s `
      + `(manifests=${(health.invalidManifests || []).reduce((sum, row) => sum + Number(row?.count || 0), 0)})`,
  );
}

async function _refreshMemdaProjectionHealth() {
  const health = await _runReadPoolOp('readMemdaProjectionManifestHealth', {
    dbPath: S.dbModule.getDbPath(),
    nowMs: Date.now(),
  }, { requestClass: 'service', timeoutMs: 5000 });
  _recordMemdaProjectionHealth(health);
  return health;
}

function _logMemdaProjectionRepairDeferralRateLimited(sessionId, reason) {
  if (!S._memdaProjectionRepairDeferralLogger.shouldLog(`${reason}\0${sessionId}`)) return;
  console.warn(`[memda-history] repair deferred session=${String(sessionId).slice(0, 8)} reason=${reason}`);
}

function _scheduleMemdaProjectionRepair(
  sessionId,
  reason = 'memda-history-projection-repair',
  options = {},
) {
  const id = String(sessionId || '').trim();
  const onResult = typeof options.onResult === 'function' ? options.onResult : null;
  const report = (result) => {
    if (!onResult) return;
    try { onResult(result); } catch (error) {
      S.errorSink.report('memda-history:repair-result-callback', error, { sessionId: id });
    }
  };
  if (!id) {
    S.memdaHistoryRepairMetrics.recordProjectionRepair('failed');
    report({ status: 'failed', error: 'missing_session_id' });
    return false;
  }
  if (S._memdaProjectionRepairInFlight.has(id) || S._memdaProjectionRepairRetryTimers.has(id)) {
    S.memdaHistoryRepairMetrics.recordProjectionRepair('deferred');
    if (S.serverConfig.CTM_REPAIR_AGING !== '0') {
      _logMemdaProjectionRepairDeferralRateLimited(id, 'repair_already_scheduled');
    }
    report({ status: 'deferred', error: 'repair_already_scheduled' });
    return false;
  }
  if (options.force !== true && !S._memdaProjectionRepairCooldown.eligible(id)) {
    S.memdaHistoryRepairMetrics.recordProjectionRepair('deferred');
    if (S.serverConfig.CTM_REPAIR_AGING !== '0') {
      _logMemdaProjectionRepairDeferralRateLimited(id, 'repair_cooldown');
    }
    report({ status: 'deferred', error: 'repair_cooldown' });
    return false;
  }
  if (!S._memdaProjectionRepairBudget.consume(id)) {
    S.memdaHistoryRepairMetrics.recordProjectionRepair('budget_exhausted');
    if (S.serverConfig.CTM_REPAIR_AGING !== '0') {
      const remaining = S._memdaProjectionRepairBudget.remaining(id);
      console.warn(`[memda-history] repair budget exhausted session=${String(id).slice(0, 8)} remaining=${remaining}`);
    }
    report({ status: 'deferred', error: 'repair_budget_exhausted' });
    return false;
  }
  S._memdaProjectionRepairInFlight.add(id);
  S.memdaHistoryRepairMetrics.recordProjectionRepair('dispatched');
  setTimeout(async () => {
    try {
      const { structuralRepairDispatchOptions } = require('../../lib/memda-structural-repair');
      const request = _runCtmDbWorkerOp('repairMemdaHistoryProjectionManifests', {
        sessionId: id,
        limit: 1,
        force: options.force === true,
        forceEvidence: options.forceEvidence === true || options.viewed === true,
      }, {
        timeoutMs: 30_000,
        ...structuralRepairDispatchOptions({ viewed: options.viewed === true }),
      });
      const batch = await request;
      S._memdaProjectionRepairCooldown.recordDispatchSuccess(id);
      const result = batch?.results?.[0];
      if (result) _notifyMemdaProjectionRepair(result, reason);
      _recordMemdaProjectionHealth(batch?.health);
      const status = result ? 'repaired' : 'noop';
      S.memdaHistoryRepairMetrics.recordProjectionRepair(status);
      S._memdaProjectionRepairRetryPolicies.get(id)?.recordSuccess(batch);
      S._memdaProjectionRepairRetryPolicies.delete(id);
      report({
        status,
        manifest: result ? {
          status: String(result.status || ''),
          epoch: Number(result.projectionEpoch || 0),
          rowCount: Number(result.rowCount || 0),
        } : undefined,
      });
    } catch (error) {
      const policy = S._memdaProjectionRepairRetryPolicies.get(id) || new S.HistoryRepairPolicy();
      S._memdaProjectionRepairRetryPolicies.set(id, policy);
      const retry = policy.recordError(error);
      const canRetry = S._memdaProjectionRepairBudget.remaining(id) > 0;
      const status = canRetry ? 'deferred' : 'failed';
      S.memdaHistoryRepairMetrics.recordProjectionRepair(status);
      console.error(
        `[memda-history] projection repair ${status} session=${id.slice(0, 8)} `
          + `code=${String(error?.code || 'UNKNOWN')}: ${error.message}`,
      );
      report({ status, error: String(error?.code || error?.message || 'projection_repair_failed') });
      if (canRetry) {
        const { structuralRepairRetryDelay } = require('../../lib/memda-structural-repair');
        const timer = setTimeout(() => {
          S._memdaProjectionRepairRetryTimers.delete(id);
          _scheduleMemdaProjectionRepair(id, `${reason}:retry`, {
            force: true,
            viewed: options.viewed === true,
            forceEvidence: options.forceEvidence === true,
          });
        }, structuralRepairRetryDelay(retry.nextDelayMs, { viewed: options.viewed === true }));
        timer.unref?.();
        S._memdaProjectionRepairRetryTimers.set(id, timer);
      }
    } finally {
      S._memdaProjectionRepairInFlight.delete(id);
    }
  }, 0).unref?.();
  return true;
}

function _installStoreMutationBridges() {
  const stores = {
    mobileAuth: S.mobileAuthStore,
    mobilePush: S.mobilePushStore,
    remoteRelay: S.remoteRelayStore,
    feedback: require('../../lib/feedback-store'),
  };
  for (const [namespace, methods] of Object.entries(S.STORE_OWNER_MUTATION_METHODS)) {
    for (const method of methods) {
      if (typeof stores[namespace]?.[method] !== 'function') {
        throw new Error(`Store owner mutation is not exported: ${namespace}.${method}`);
      }
      stores[namespace][method] = (_mainDbHandle, ...args) => {
        const payload = { action: `${namespace}.${method}`, args };
        const declaration = S.getDbOwnerDispatchDeclaration('runStoreMutation', payload);
        const priority = declaration.opClass === 'user-blocking' ? 'urgent'
          : (declaration.opClass === 'background' || declaration.opClass === 'bulk' ? 'low' : 'high');
        const pending = _runCtmDbWorkerOp('runStoreMutation', {
          ...payload,
        }, { priority, requestClass: declaration.opClass });
        pending.catch((error) => {
          S._detachedOwnerMutationRollup.record(`${namespace}.${method}`, error?.code || error?.message || error);
        });
        // The write ran in the db-owner worker, so a pairing-queue change is
        // announced HERE, on the main process where the phone-pairing push outbox listens.
        if (namespace === 'mobileAuth') pending.then((result) => stores.mobileAuth.notifyPairingMutation(method, result), () => false /* expected: a failed write changed nothing; the catch above records it */);
        return pending;
      };
    }
  }
}
function _startMobileAuthArtifactCleanup() {
  if (S._mobileAuthCleanupTimer) return;
  const run = () => {
    void pdbOwner._detachOwnerMutation('mobile-auth-artifact-cleanup', () =>
      S.mobileAuthStore.cleanupMobileAuthArtifacts(null));
    const ownerRuntime = S._microsoftOwnerRuntime;
    void Promise.resolve(ownerRuntime?.initialize?.())
      .then(() => ownerRuntime?.cleanupArtifacts?.())
      .catch((error) => {
        const code = /^owner_[a-z0-9_]{1,64}$/u.test(String(error?.code || '')) ? error.code : 'owner_auth_unavailable';
        S._detachedOwnerMutationRollup.record('microsoft-owner-artifact-cleanup', code);
      });
  };
  run();
  S._mobileAuthCleanupTimer = S._perfTracker.namedInterval('timer:mobile-auth-artifact-cleanup', run, 15 * 60 * 1000);
  S._mobileAuthCleanupTimer.unref?.();
}

function _reportMemdaIdentityAudit(rekey, audit) {
  const { shouldReportMemdaIdentityAudit } = require('../../lib/migrations/dc-memda-identity-rekey');
  if (!shouldReportMemdaIdentityAudit(rekey, audit)) return;
  const error = new Error(
    `${audit.ownedPhantomRows} Memda conversation row(s) remain under provider-native session ids`,
  );
  error.code = 'CTM_MEMDA_IDENTITY_PHANTOM_ROWS';
  S.errorSink.report('memda:identity-phantom-rows', error, {
    count: Number(audit.ownedPhantomRows || 0),
    sessions: Number(audit.ownedPhantomSessions || 0),
  });
}

// Applies the results of a successful `runBootRepairs` pass: schedules the
// resumable background jobs it identified (Memda identity rekey,
// conversation-source migration), logs title-repair counts, and refreshes
// the control snapshot. Called both from the initial deferred pass and from
// each background retry (_scheduleBootRepairsRetry below) so a repairs pass
// that only succeeds on retry gets the exact same follow-up treatment as one
// that succeeded on its first post-serving attempt.
function _applyBootRepairsResult(repairs) {
  _reportMemdaIdentityAudit(repairs?.memdaIdentityRekey, repairs?.memdaIdentityAudit);
  if (repairs?.memdaIdentityRekey?.enabled !== false
      && Number(repairs?.memdaIdentityRekey?.remaining || 0) > 0) {
    const continueMemdaIdentityRekey = async () => {
      try {
        const result = await _runCtmDbWorkerOp('runMemdaIdentityRekey', { limit: 32 }, {
          timeoutMs: 30_000,
          priority: 'low',
        });
        _reportMemdaIdentityAudit(result?.rekey, result?.audit);
        if (result?.rekey?.enabled !== false && Number(result?.rekey?.remaining || 0) > 0) {
          const timer = setTimeout(continueMemdaIdentityRekey, 250);
          timer.unref?.();
        }
      } catch (error) {
        S.errorSink.report('memda:identity-backfill', error);
      }
    };
    const timer = setTimeout(continueMemdaIdentityRekey, 250);
    timer.unref?.();
  }
  return _refreshControlSnapshot({ reason: 'db-owner-ready' });
}

// runBootRepairs performs REPAIRS
// (codex identity/metadata repair, conversation-source
// migration, order-key backfill, Memda identity rekey) — none of it is
// load-bearing for serving HTTP. The old code awaited this with no
// try/catch, so a single rejection
// permanently skipped listener activation with no retry — see
// _prepareDbOwnerAndArm below. This bounded, unref'd background retry gives
// a failed pass a few more chances to land without holding up boot or the
// process itself. Each attempt's outcome is logged.
//
// An attempt is now the SLICE CHAIN
// in _runBootRepairSlices — the op itself is cooperative and resumable, so a pass is many short
// dispatches and the retry delays below cover only a slice that genuinely FAILED (never a caller-side
// timeout, which is a cooperative yield — see _runBootRepairSlices).
function _scheduleBootRepairsRetry(worker, attempt = 1) {
  const delay = S.nextBootRepairsRetryDelayMs(attempt);
  if (delay == null) {
    console.error(
      `[db-owner] runBootRepairs still failing after ${attempt - 1} background retries; ` +
      'giving up until next restart. Repairs remain pending.'
    );
    return;
  }
  const timer = setTimeout(() => {
    _runBootRepairSlices(worker)
      .then((repairs) => {
        console.log(`[db-owner] background boot-repairs retry #${attempt} succeeded.`);
        return repairs;
      })
      .catch((error) => {
        console.error(`[db-owner] background boot-repairs retry #${attempt} failed:`, error.message);
        S.errorSink.report('boot:repairs-failed', error, { severity: 'error' });
        _scheduleBootRepairsRetry(worker, attempt + 1);
      });
  }, delay);
  if (timer && typeof timer.unref === 'function') timer.unref();
}
function _startBootRepairsAfterServing(reason = 'post-restore') {
  if (S._bootRepairsAfterServingPromise) return S._bootRepairsAfterServingPromise;
  // The chain runs on the MAINTENANCE owner client, never the interactive one —
  // _getBootRepairsWorkerClient explains why and mirrors _scheduleProjectionVerify. Before this the
  // chain borrowed pdbOwner._getCtmDbWorkerClient() (interactive), which is exactly why
  // listPendingConversationUpdates/loadOwnerPresence can time out behind
  // `occupant=runBootRepairs` on the base writer.
  const worker = _getBootRepairsWorkerClient();
  if (!worker) {
    S._bootRepairsAfterServingPromise = Promise.resolve(null);
    return S._bootRepairsAfterServingPromise;
  }
  console.log(`[db-owner] starting deferred boot repairs after serving settled (${reason || 'post-restore'}).`);
  S._bootRepairsAfterServingPromise = _runBootRepairSlices(worker)
    .catch((error) => {
      console.error('[db-owner] deferred boot repairs failed; continuing with repairs pending:', error.message);
      S.errorSink.report('boot:repairs-failed', error, {
        severity: 'error',
        bypassRateLimit: true,
      });
      _scheduleBootRepairsRetry(worker);
      return null;
    })
    .finally(() => {
      _scheduleProjectionReconcile();
      _scheduleProjectionVerify();
      // Release the lazily-created maintenance thread once the chain (and the verify it schedules)
      // has had its turn (mirrors _runCtmDbWorkerOp / _scheduleProjectionVerify).
      pdbOwner._scheduleCtmDbMaintenanceWorkerIdleClose();
    });
  return S._bootRepairsAfterServingPromise;
}

// --- the runBootRepairs slice chain -----------------------------------
// One slice's caller-side backstop. A slice is short by construction (the op stops after
// BOOT_REPAIR_SLICE_MS of work plus the unit it was in); this only bounds a slice that wedges anyway.
const BOOT_REPAIRS_SLICE_TIMEOUT_MS = 30_000;
// The gap between slices, so the owner loop — and the urgent/interactive work the slice just yielded
// to — gets a turn before the low lane is re-entered. Same shape as the projection-reconcile chain's
// PROJECTION_RECONCILE_SLICE_RETRY_MS.
const BOOT_REPAIRS_SLICE_GAP_MS = 50;
// After a caller-side timeout the next slice waits for the worker to report the timed-out one
// finished. Poll cadence + hard bound (a worker that never reports idle must not become an unbounded
// wait); the bound is deliberately the same as a slice's own deadline.
const BOOT_REPAIRS_SETTLE_POLL_MS = 100;
const BOOT_REPAIRS_SETTLE_MAX_MS = 30_000;
// Hard stop for a chain that never reaches `done` (defensive: four families is the honest worst case,
// and every family is idempotent). Reaching it is a failure, so the caller's retry delays apply.
const BOOT_REPAIRS_MAX_SLICES = 64;
// The runBootRepairs slice-hold bound. A slice must hold its owner for ≤ the target
// bound; the hard cap is what a slice past it gets LOGGED against, not what aborts it (the worker
// finishes the one repair unit it was inside — no helper takes a shouldCancel). The worker's own
// budget is BOOT_REPAIR_SLICE_MS (workers/db-owner-worker/parts/02-run-op.js), so a slice is at most
// `sliceMs` of work plus that one unit, and a unit is a single synchronous helper call that can run
// for many seconds. That is why the LOAD-BEARING guarantee is the client the chain runs on, not the
// number: the whole chain is dispatched on the MAINTENANCE client (_getBootRepairsWorkerClient), so
// the interactive owner's hold is zero by construction and no interactive op can queue behind a unit.
// _checkBootRepairSliceHold turns any unit that blows the cap into one greppable journal
// line, so the residual is observed instead of inferred.
const BOOT_REPAIRS_SLICE_HOLD_BOUND_MS = 250;
const BOOT_REPAIRS_SLICE_HOLD_HARD_CAP_MS = 1000;
// The result fields the worker's slice carries; they match the op's pre-slice-chain return shape, so
// _applyBootRepairsResult reads exactly what it always did.
const BOOT_REPAIR_RESULT_KEYS = ['rolloutIdentityRepair', 'metadataRepair', 'memdaIdentityRekey', 'memdaIdentityAudit'];

function _isBootRepairsSliceTimeout(error) {
  return /timed out/i.test(String(error?.message || ''));
}

// Named (not inline in the catch below) so the one-per-timeout line is not a bare console call in a
// rejection tail, and so it reads like its sibling log helpers (_logMemdaProjectionRepairDeferralRateLimited).
function _logBootRepairsSliceTimeout(error) {
  console.warn(
    `[db-owner] boot-repairs slice timed out; waiting for it to settle before the next slice (${error.message}).`
  );
}

// Report a slice that held its owner past the hard cap. ONE line per offending slice,
// naming the bound and pointing at the non-yielding family, so the live journal identifies the unit
// instead of leaving a bare occupantAgeMs to infer it from.
function _checkBootRepairSliceHold(holdMs, sliceNumber) {
  if (!Number.isFinite(holdMs) || holdMs <= BOOT_REPAIRS_SLICE_HOLD_HARD_CAP_MS) return;
  console.warn(
    `[db-owner] runBootRepairs slice #${sliceNumber} held the owner ${Math.round(holdMs)} ms `
    + `(bound ${BOOT_REPAIRS_SLICE_HOLD_BOUND_MS} ms, hard cap ${BOOT_REPAIRS_SLICE_HOLD_HARD_CAP_MS} ms); `
    + 'a repair family is one synchronous helper call — see workers/db-owner-worker/parts/02-run-op.js.'
  );
}

// The client the boot-repairs slice chain runs on. Deliberately the MAINTENANCE owner
// client, never the interactive one, mirroring _scheduleProjectionVerify — one repair unit is a single
// synchronous helper call (seconds long) and the caller-side slice bound
// cannot interrupt it, so a different queue is the only thing that makes an interactive op
// (listPendingConversationUpdates, loadOwnerPresence) safe from it. The handle cancels the maintenance
// thread's idle-close on every request (the chain spans many slices, and a settle wait can outlast
// CTM_DB_MAINTENANCE_WORKER_IDLE_CLOSE_MS = 30 s — server/parts/05-db-owner.js) and the chain's
// caller re-arms it once the chain settles.
function _getBootRepairsWorkerClient() {
  const worker = pdbOwner._getCtmDbMaintenanceWorkerClient();
  if (!worker) return null;
  return {
    role: worker.role,
    request(op, payload, options) {
      pdbOwner._cancelCtmDbMaintenanceWorkerIdleClose();
      return worker.request(op, payload, options);
    },
    refreshStatus: typeof worker.refreshStatus === 'function' ? worker.refreshStatus.bind(worker) : undefined,
    getStatus: typeof worker.getStatus === 'function' ? worker.getStatus.bind(worker) : undefined,
  };
}

// Refuse to run the chain on the interactive owner. Bare test doubles omit `role`, so
// only a client that POSITIVELY declares role==='interactive' (lib/db-owner-worker-client.js, the
// default) is rejected — a regression to _getCtmDbWorkerClient() then fails loudly at the first
// slice instead of silently re-creating the starvation the journal recorded.
function _assertBootRepairsOffInteractiveOwner(worker) {
  if (worker && worker.role === 'interactive') {
    const error = new Error('runBootRepairs must not run on the interactive db-owner client');
    error.code = 'CTM_BOOT_REPAIRS_INTERACTIVE_OWNER';
    throw error;
  }
}

function _unrefSleep(ms) {
  return new Promise((resolve) => {
    /* deadline-exempt: pacing sleep between boot-repair slices, not a recovery deadline */
    const timer = setTimeout(resolve, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

function _mergeBootRepairResult(target, sliceResult) {
  if (!sliceResult || typeof sliceResult !== 'object') return target;
  for (const key of BOOT_REPAIR_RESULT_KEYS) {
    if (sliceResult[key] !== undefined) target[key] = sliceResult[key];
  }
  return target;
}

// "Wait for the worker to report that slice finished." The worker client exposes NO promise for a
// timed-out request's late response — its _pending entry is dropped at timeout, and only the private
// _timedOut map / _logLateCompletion see the response — so the report this reads is the out-of-band
// STATUS channel: getStatus().workerActive is the op the worker last reported as its head
// (lib/db-owner-worker-client.js:443-449), and refreshStatus() pings {type:'status'} and waits briefly
// for the fresh snapshot (answered from the worker's message handler, never through the wedged request
// queue, lib/db-owner-worker-client.js:660-665). Bounded, and returns the last snapshot either way.
async function _waitForBootRepairSliceSettled(worker, {
  sleep = _unrefSleep,
  pollMs = BOOT_REPAIRS_SETTLE_POLL_MS,
  maxMs = BOOT_REPAIRS_SETTLE_MAX_MS,
  now = Date.now,
} = {}) {
  const deadline = now() + maxMs;
  let status = null;
  for (;;) {
    status = typeof worker.refreshStatus === 'function'
      ? await worker.refreshStatus(pollMs)
      : (typeof worker.getStatus === 'function' ? worker.getStatus() : null);
    if (!status || status.workerActive !== 'runBootRepairs' || now() >= deadline) return status;
    await sleep(pollMs);
  }
}

// The slice chain. Each turn awaits ONE slice's RESULT and schedules the next only after the previous
// one returned, so a caller-side timeout can never dispatch a second slice while the first is still
// running. A timeout is a cooperative yield, NOT a failure: the client already asked the
// worker to cancel that slice (it posts {type:'cancel'} and flips the slice's cancelView,
// lib/db-owner-worker-client.js:846-859, which the op polls via sampleIngest._taskCancelled), so this
// waits for the worker to report the slice returned and then resumes from the SAME cursor — every
// family is idempotent. A non-timeout error propagates to the caller's existing retry delays.
async function _runBootRepairSlices(worker, {
  sleep = _unrefSleep,
  waitForSettle = _waitForBootRepairSliceSettled,
  applyResult = _applyBootRepairsResult,
  sliceTimeoutMs = BOOT_REPAIRS_SLICE_TIMEOUT_MS,
  maxSlices = BOOT_REPAIRS_MAX_SLICES,
  now = Date.now,
} = {}) {
  // Fail loudly if a caller hands us the interactive owner client.
  _assertBootRepairsOffInteractiveOwner(worker);
  const repairs = {};
  let cursor = null;
  for (let sliceNumber = 1; sliceNumber <= maxSlices; sliceNumber += 1) {
    let slice;
    let timedOut = false;
    const sliceStartedAt = now();
    try {
      slice = await worker.request('runBootRepairs', cursor ? { cursor } : {}, {
        timeoutMs: sliceTimeoutMs,
        priority: 'low',
      });
    } catch (error) {
      if (!_isBootRepairsSliceTimeout(error)) throw error;
      timedOut = true;
      _logBootRepairsSliceTimeout(error);
    }
    // Measure what this slice actually held its owner for, and report a unit that blew
    // the hard cap. Timed-out slices are measured too — the worker keeps running the unit it was in.
    _checkBootRepairSliceHold(now() - sliceStartedAt, sliceNumber);
    if (timedOut) {
      await waitForSettle(worker);
      await sleep(BOOT_REPAIRS_SLICE_GAP_MS);
      continue;
    }
    if (slice?.cancelled) {
      // Only reachable when the WORKER cancelled the task itself (its own op deadline) — our own
      // timeout rejects the request instead of resolving it. That is a failure, not a yield.
      const cancelled = new Error('runBootRepairs slice was cancelled by the worker before completing');
      cancelled.code = 'CTM_BOOT_REPAIRS_SLICE_CANCELLED';
      throw cancelled;
    }
    _mergeBootRepairResult(repairs, slice?.result);
    if (slice?.done) {
      await applyResult(repairs);
      return repairs;
    }
    cursor = slice?.cursor || null;
    await sleep(BOOT_REPAIRS_SLICE_GAP_MS);
  }
  const overrun = new Error(`runBootRepairs slice chain exceeded ${maxSlices} slices without completing`);
  overrun.code = 'CTM_BOOT_REPAIRS_SLICE_BUDGET';
  throw overrun;
}

// Redrives a journal `pendingReconcile` request (a
// completed marker that was unclean only for a reconcile-class reason — see
// bin/conversation-storage-auto-migration-lib.js's RERUN_CLASS partition) via the
// cooperative, resumable rebuildMemdaProjection db-owner op. Runs from the SAME
// post-listener hook as _scheduleBootRepairsRetry (never before the listener binds), and
// reuses nextBootRepairsRetryDelayMs's fixed 3-step backoff (nextProjectionReconcileAction)
// so redrive is capped at 3 attempts total, persisted across restarts in the journal
// itself (unlike runBootRepairs' per-boot counter).
// Dispatches through the cooperative lane because the op is resumable; this redrive is the only writer of
// pendingReconcile.attempts — counted at DISPATCH time (noteProjectionReconcileStarted) so an attempt
// that dies mid-op still counts, and completed on not-ok/rejection without double-counting — so the 3-step
// cap holds even when the process never reaches the completion branch (the rebuild holds the base
// writer and a death mid-op leaves the count unwritten, so every boot redrove
// forever). A `cancelled` result consumes one of the 3 — the op did start — and that is acceptable because
// the cap is per build, so a new build resets it (see nextProjectionReconcileAction). The worker op only
// clears the request on success.
//
// Crash-redrive containment:
// ONE ATTEMPT = ONE FULL PASS, MANY SLICES. The op now returns `{ ok: true, done: false, cursor }`
// when a slice reaches its sliceMs/`shouldYield` boundary; that is PROGRESS, not a failed attempt, so
// the slice chain persists the cursor (`noteProjectionReconcileSlice`) and redrives the very next
// slice after a short fixed delay — WITHOUT another start/attempt note. Only this function (i.e. the
// entry point of an attempt: the boot hook, or the retry after a failed one) counts an attempt, so a
// process death mid-pass still counts exactly one attempt and the 3-step cap is preserved, while
// the next boot resumes from `pendingReconcile.cursor` instead of row zero. `done: true && ok` still
// clears the request exactly as before.
const PROJECTION_RECONCILE_SLICE_RETRY_MS = 250;
// One slice's client deadline. The op's own registry declaration (rebuildMemdaProjection.sliceMs =
// 1000) is what makes a slice short; this is the backstop for a slice that wedges anyway.
const PROJECTION_RECONCILE_SLICE_TIMEOUT_MS = 30_000;

function _scheduleProjectionReconcile() {
  const worker = pdbOwner._getCtmDbWorkerClient();
  if (!worker) return;
  const { readConversationMigrationJournal } = require('../../lib/conversation-storage-migration-status');
  const { resolveAutomaticConversationMigrationOptions } = require('../../bin/conversation-storage-service-entry-lib');
  const {
    nextProjectionReconcileAction, noteProjectionReconcileStarted, noteProjectionReconcileAttempt,
    noteProjectionReconcileSlice,
  } = require('../../bin/conversation-storage-reconcile');
  const { JOURNAL_FILE } = require('../../bin/conversation-storage-auto-migration-lib');
  const options = resolveAutomaticConversationMigrationOptions();
  const journalPath = path.join(options.controlDir, JOURNAL_FILE);
  readConversationMigrationJournal({ controlDir: options.controlDir }).then((journal) => {
    const pending = journal?.pendingReconcile;
    if (!pending) return;
    // The whole record, not just the count: reconcile-converge makes the 3-step cap PER BUILD, so
    // the decision needs the build identity the attempts were accumulated on
    // (pendingReconcile.lastAttemptBuild; missing on a journal written before that key existed).
    const decision = nextProjectionReconcileAction(pending);
    if (decision.action === 'stop') {
      console.error(`[conversation-storage-reconcile] attempt=${decision.attempt} reason=${pending.reason} result=stop`);
      return;
    }
    const timer = setTimeout(() => {
      // Count the attempt BEFORE dispatch. The rebuild holds the base writer for a long stretch and a death
      // mid-op never reaches the `.then`/`.catch` below, so a completion-only counter stayed at 0 and
      // every boot redrove the same rebuild. An unwritable journal must not
      // dispatch: an uncounted attempt is exactly the loop this closes.
      //
      // Note the START of the attempt only here — this is the attempt's first slice, whether it
      // is a fresh pass or one resumed from `pending.cursor` after a death mid-pass. The slice chain
      // inside runProjectionReconcileSlice never notes again.
      try {
        noteProjectionReconcileStarted(journalPath);
      } catch (noteError) {
        console.error(`[conversation-storage-reconcile] note_started_failed ${noteError.message}`);
        return;
      }
      runProjectionReconcileSlice(pending.cursor || null, decision.attempt, pending.reason);
    }, decision.delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }).catch((error) => {
    console.error(`[conversation-storage-reconcile] journal_read_failed ${error.message}`);
  });
  // One slice of the attempt started above. `cursor` is the journal's persisted resume point (null
  // on the attempt's first slice). Recursion here is the slice chain, never a new attempt: nothing
  // below this line notes a start or an attempt except the not-ok completion branch.
  function runProjectionReconcileSlice(cursor, attempt, reason) {
    _runCtmDbWorkerCooperativeSlice(S._conversationImportCooperativeCapability, 'rebuildMemdaProjection', { cursor }, { timeoutMs: PROJECTION_RECONCILE_SLICE_TIMEOUT_MS, priority: 'low' })
      .then((result) => {
        const outcome = result?.ok ? (result?.done === false ? 'slice' : 'ok') : (result?.cancelled ? 'cancelled' : 'error:not_ok');
        if (outcome !== 'slice') console.log(`[conversation-storage-reconcile] attempt=${attempt} reason=${reason} result=${outcome}`); // a slice is progress; log only terminal outcomes
        if (result?.ok && result?.done === false) {
          // Progress, not an attempt: save the cursor and come straight back for the next slice. An
          // unwritable cursor must NOT redrive — the next slice would silently restart from row zero,
          // which is the loop this closes.
          try {
            noteProjectionReconcileSlice(journalPath, { cursor: result.cursor });
          } catch (noteError) {
            console.error(`[conversation-storage-reconcile] note_slice_failed ${noteError.message}`);
            return;
          }
          // The next slice of the SAME attempt after a short fixed delay, so the owner loop — and the
          // urgent/interactive work the op just yielded to — gets a turn before the low lane is
          // re-entered. Unref'd and chain-terminating: the pass ends the moment a slice reports
          // `done` (or fails), and every slice either advances the persisted cursor or ends it.
          const sliceTimer = setTimeout(() => runProjectionReconcileSlice(result.cursor, attempt, reason), PROJECTION_RECONCILE_SLICE_RETRY_MS); /* deadline-exempt: fixed 250 ms re-dispatch of the next slice of a reconcile pass already in flight -- a cooperative yield between slices, not a recovery/activation deadline (nothing here waits on a peer or a wedged resource); unref'd, and the chain ends with the pass */
          if (sliceTimer && typeof sliceTimer.unref === 'function') sliceTimer.unref();
          return;
        }
        // `cancelled` is not a completed attempt, but its start note already consumed one of the 3 and
        // is deliberately not rolled back: the op did start (and hold the base writer), the counting rule
        // stays monotone, and the cap is per build — a new build gets a fresh 3.
        if (!result?.ok && !result?.cancelled) {
          try {
            noteProjectionReconcileAttempt(journalPath, {
              error: new Error('rebuildMemdaProjection: rebuild/shadow verification did not pass'),
            });
          } catch (noteError) {
            console.error(`[conversation-storage-reconcile] note_attempt_failed ${noteError.message}`);
          }
          _scheduleProjectionReconcile();
        }
      })
      .catch((error) => {
        console.error(`[conversation-storage-reconcile] attempt=${attempt} reason=${reason} result=error:${error.message}`);
        try {
          noteProjectionReconcileAttempt(journalPath, { error });
        } catch (noteError) {
          console.error(`[conversation-storage-reconcile] note_attempt_failed ${noteError.message}`);
        }
        _scheduleProjectionReconcile();
      });
  }
}

// The detector the reconcile needs -- an earlier design deleted
// the boot-path shadow comparison, so a completed marker whose CTM/Memda rows have quietly
// diverged (identity intact, projection stale) went silent. Runs the cooperative
// verifyMemdaProjection db-owner op exactly once per boot, from the SAME post-listener hook
// as _scheduleBootRepairsRetry/_scheduleProjectionReconcile (never before the listener
// binds -- verification stays OUT of the serving path). A mismatch writes
// the journal's `pendingReconcile` record inside the op itself; redriving
// _scheduleProjectionReconcile here just means a mismatch found this boot does not sit idle
// until the next one.
function _scheduleProjectionVerify() {
  // This op opens both DBs
  // readonly for a long stretch. Dispatched on the interactive owner client it head-of-line
  // blocks every queued interactive write (e.g. the queue-draft PUT) until that caller's
  // request timeout fires. It is declared
  // blocking/worker:'maintenance' (lib/db-owner-op-registry.js), the same contract
  // runVacuum/quickCheckDomainFile carry, so dispatch on the maintenance client and release
  // that lazily-created thread once the one-shot op settles (mirrors _runCtmDbWorkerOp).
  const worker = pdbOwner._getCtmDbMaintenanceWorkerClient();
  if (!worker) return;
  worker.request('verifyMemdaProjection', {}, { timeoutMs: 65_000, priority: 'low' })
    .then((result) => {
      const outcome = result?.ok
        ? 'ok'
        : (result?.cancelled ? 'cancelled' : (result?.requested ? 'mismatch' : 'error:not_ok'));
      console.log(`[conversation-storage-verify] result=${outcome}`);
      if (result?.requested) _scheduleProjectionReconcile();
    })
    .catch((error) => {
      console.error(`[conversation-storage-verify] result=error:${error.message}`);
    })
    .finally(() => {
      pdbOwner._scheduleCtmDbMaintenanceWorkerIdleClose();
    });
}

function _prepareDbOwnerAndArm() {
  if (S._dbOwnerPolicyReadyPromise) return S._dbOwnerPolicyReadyPromise;
  S._dbOwnerPolicyReadyPromise = (async () => {
    // The domain-split stand-up gate is intentionally closed for the first few
    // milliseconds of boot. Selecting the worker before it settles returns null,
    // which is safe for background callers that retry, but not for this one-shot
    // boot initializer: it would permanently configure mutation bridges and the
    // media-store boot step against a missing worker. Wait for the bounded,
    // fail-open gate before making the single authoritative worker selection.
    await S._domainSplitBootGate.promise;
    const worker = pdbOwner._getCtmDbWorkerClient();
    if (worker) {
      await worker.start();
      await S.runtimeApprovals.expireAbandonedShadowApprovals(worker, S._serverStartedAt);
    }
    S.dbModule.getOrCreateInstanceIdentity({
      fallbackInstanceId: S.serverConfig.CTM_INSTANCE_ID || '',
      hostname: S.HOSTNAME,
      port: S.PORT,
    });
    S.dbModule.configureOwnerMutations(
      (action, args, dispatchOptions) => {
        if (action === 'appendRuntimeEvent' && process.env.CTM_RUNTIME_EVENT_BATCH !== '0') {
          return S._runtimeEventBuffer.enqueue(args?.[0]);
        }
        return _runCtmDbWorkerOp('runDbMutation', { action, args }, dispatchOptions);
      },
      {
        actionOptions: {
          insertRuntimeInputEnvelopeIfAbsent: { priority: 'urgent', timeoutMs: 10_000 },
          upsertRuntimeInputEnvelope: { priority: 'urgent', timeoutMs: 10_000 },
          updateRuntimeInputEnvelope: { priority: 'urgent', timeoutMs: 10_000 },
          addApprovalDecision: { priority: 'urgent', timeoutMs: 10_000 },
          resolveApprovalDecision: { priority: 'urgent', timeoutMs: 10_000 },
          claimMemdaPermissionResolution: { priority: 'urgent', timeoutMs: 10_000 },
          commitMemdaPermissionResolution: { priority: 'urgent', timeoutMs: 10_000 },
          // expireOpenMemdaPermissions is classified user-blocking in
          // db-owner-op-registry.js (completing a user's already-recorded decision
          // IS user-blocking work) but was missing here, so the 15s orphan
          // reconciler (_reconcileOrphanedMemdaPermissions) threw the
          // 'user-blocking DB owner operations must use the urgent lane' assert
          // on its default 'high' priority whenever an orphaned escalation needed
          // expiring. Do NOT reclassify the op as background to dodge the assert.
          expireOpenMemdaPermissions: { priority: 'urgent', timeoutMs: 10_000 },
          supersedeHeldApprovalDecision: { priority: 'urgent', timeoutMs: 10_000 },
          expireStaleHeldApprovalDecision: { priority: 'urgent', timeoutMs: 10_000 },
          markStartupTaskUserPromptInput: { priority: 'urgent', timeoutMs: 10_000 },
          saveImage: { priority: 'urgent', timeoutMs: 10_000 },
          saveImageDecoupled: { priority: 'urgent', timeoutMs: 10_000 },
          recordSessionImageRefs: { priority: 'urgent', timeoutMs: 10_000 },
          cancelTerminalDraftRequest: { priority: 'urgent', requestClass: 'user-blocking', timeoutMs: 10_000 },
          upsertRuntimeApproval: { priority: 'urgent', timeoutMs: 10_000 },
          resolveRuntimeApproval: { priority: 'urgent', timeoutMs: 10_000 },
        },
        // A detached failure must say WHICH store op failed. `hubRoleStoreMutate` is ONE owner
        // action over 15 store ops (lib/storage/hub-role-store.js), so the bare action name left
        // a rerun's refusal unattributable: nothing said the failure was `populationSet` rather than a
        // read. The request args arrive as the third argument — the SAME ones `onCommitted` below already
        // receives — so the label is `hubRoleStoreMutate:<op>`. Until db-owner-client.js forwards them
        // (root `db-owner-client.js#reportDetachedError` currently passes only `(error, context)`), `args`
        // is undefined and the label stays exactly the action name it is today.
        onDetachedError: (error, action, args) => {
          const storeOp = Array.isArray(args) && typeof args[0] === 'string' ? args[0] : '';
          const label = action === 'hubRoleStoreMutate' && storeOp ? `${action}:${storeOp}` : action;
          S._detachedOwnerMutationRollup.record(label, error?.code || error?.message || error);
        },
        onCommitted: (action, args, value) => {
          S.dbModule.raw.applyActiveApprovalMutation(action, args, value);
          const applied = S._controlSnapshot.applyCommittedMutation(action, args);
          if (applied.needsRefresh) _scheduleControlSnapshotRefresh(`owner-ack:${action}`);
        },
      },
    );
    // Cut the feedback edge — lib/agent-session-kernel.js's sequence-gap
    // diagnostic must not dispatch another owner mutation while the worker is
    // degraded (that dispatch was the wedged queue diagnosing itself). Threaded in
    // here rather than a new global/circular require, alongside the rest of the
    // owner-mutation dispatch wiring.
    S.agentSessionKernel.configureDegradedDiagnostics({
      isDegraded: () => checkpointWal._isDbWorkerDegraded(),
      recordDiagnostic: (sid, event, details) => wsOutbound.recordSessionDiagnostic(sid, event, details),
    });
    _installStoreMutationBridges();
    _startMobileAuthArtifactCleanup();
    S.setMainThreadWriteEnforcement(true);
    if (!worker) console.warn('[db-owner] worker disabled; CTM is running read-only for mutations');
    return { workerReady: !!worker };
  })().catch((error) => {
    try { S.telemetry.track('session_title_startup_repair_error', { error: error.message }); } catch {}
    throw error;
  });
  return S._dbOwnerPolicyReadyPromise;
}
exports._getReadPoolClient = _getReadPoolClient;
exports._domainRouteReadPayload = _domainRouteReadPayload;
exports._runReadPoolOp = _runReadPoolOp;
exports._queueCodexSessionLink = _queueCodexSessionLink;
exports._readMobileAuthStore = _readMobileAuthStore;
// The request-path device lookup off the writer
// queue, and the fire-and-forget renewal dispatch (11-authorize-ws.js _legacyAuthContextForRequest).
exports._lookupDeviceTokenOffWriter = _lookupDeviceTokenOffWriter;
exports._dispatchDeviceTokenRenewal = _dispatchDeviceTokenRenewal;
exports._refreshControlSnapshot = _refreshControlSnapshot;
exports._scheduleControlSnapshotRefresh = _scheduleControlSnapshotRefresh;
exports._readRuntimeProjectionOffThread = _readRuntimeProjectionOffThread;
exports._readHostedStorageContextOffThread = _readHostedStorageContextOffThread;
exports._refreshConversationProjectionDiagSnapshot = _refreshConversationProjectionDiagSnapshot;
exports._hydrateCanonicalAgentEventCaches = _hydrateCanonicalAgentEventCaches;
exports._ingestRowCursorSeedResult = _ingestRowCursorSeedResult;
exports._seedRowCursorRegistryOffMain = _seedRowCursorRegistryOffMain;
exports._seedScopedRowCursorRegistryOffMain = _seedScopedRowCursorRegistryOffMain;
exports._getWorktreeWorkerClient = _getWorktreeWorkerClient;
exports._getFileResolverWorkerClient = _getFileResolverWorkerClient;
exports._runFileResolverWorkerOp = _runFileResolverWorkerOp;
exports._runWorktreeWorkerOp = _runWorktreeWorkerOp;
exports._runCtmDbWorkerOp = _runCtmDbWorkerOp;
exports._runCtmDbWorkerCooperativeSlice = _runCtmDbWorkerCooperativeSlice;
exports._notifyMemdaProjectionRepair = _notifyMemdaProjectionRepair;
exports._recordMemdaProjectionHealth = _recordMemdaProjectionHealth;
exports._refreshMemdaProjectionHealth = _refreshMemdaProjectionHealth;
exports._logMemdaProjectionRepairDeferralRateLimited = _logMemdaProjectionRepairDeferralRateLimited;
exports._scheduleMemdaProjectionRepair = _scheduleMemdaProjectionRepair;
exports._installStoreMutationBridges = _installStoreMutationBridges;
exports._startMobileAuthArtifactCleanup = _startMobileAuthArtifactCleanup;
exports._reportMemdaIdentityAudit = _reportMemdaIdentityAudit;
exports._applyBootRepairsResult = _applyBootRepairsResult;
exports._scheduleBootRepairsRetry = _scheduleBootRepairsRetry;
exports._startBootRepairsAfterServing = _startBootRepairsAfterServing;
exports._runBootRepairSlices = _runBootRepairSlices;
exports._getBootRepairsWorkerClient = _getBootRepairsWorkerClient;
exports._assertBootRepairsOffInteractiveOwner = _assertBootRepairsOffInteractiveOwner;
exports.BOOT_REPAIRS_SLICE_HOLD_BOUND_MS = BOOT_REPAIRS_SLICE_HOLD_BOUND_MS;
exports.BOOT_REPAIRS_SLICE_HOLD_HARD_CAP_MS = BOOT_REPAIRS_SLICE_HOLD_HARD_CAP_MS;
exports.BOOT_REPAIRS_SLICE_GAP_MS = BOOT_REPAIRS_SLICE_GAP_MS;
exports.BOOT_REPAIRS_SLICE_TIMEOUT_MS = BOOT_REPAIRS_SLICE_TIMEOUT_MS;
exports._waitForBootRepairSliceSettled = _waitForBootRepairSliceSettled;
exports._scheduleProjectionReconcile = _scheduleProjectionReconcile;
exports._scheduleProjectionVerify = _scheduleProjectionVerify;
exports._prepareDbOwnerAndArm = _prepareDbOwnerAndArm;
