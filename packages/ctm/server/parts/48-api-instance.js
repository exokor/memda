const S = require('../state');
const getMemda = require('./02-get-memda');
const handleMemda = require('./04-handle-memda');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const broadcastAnalysis = require('./25-broadcast-analysis');
const recordLifecycle = require('./26-record-lifecycle');
const stateSync = require('./27-state-sync');
const apiResume = require('./34-api-resume');
const heartbeatToken = require('./46-heartbeat-token');
const refreshSession = require('./47-refresh-session');
const catalogOwnerEvidence = require('../../lib/catalog-owner-evidence');
// The cached guard that refuses the OLD untyped bulk sync
// endpoints on a machine whose owner configured a population. It reads only the in-process
// configuration cache (no SQL, no actor, no URL), so requiring it here opens no cycle and no IO.
const { refuseLegacySync } = require('../../lib/population-legacy-guard');
// "is this session a program LANE?" — the one reader both pin doors share.
const { isProgramLaneSessionFor } = require('../../lib/program/lane-pin');
// "is this session a member of a user
// group?" — the pin refusal below, and the same question the ws door asks (lib/ws/lifecycle.js). It
// reads the group store's cached member index with this CTM's own instance id: one Map lookup, no SQL.
const { isGroupMember } = require('../../lib/session-group-stamp');
const os = require('os');



function _compactInstanceEnvelope(manifest) {
  const m = manifest && typeof manifest === 'object' ? manifest : {};
  const host = m.executionHost || {};
  const identity = m.identity || {};
  const lineage = identity.lineage && typeof identity.lineage === 'object' ? identity.lineage : null;
  return {
    instanceId: String(m.instanceId || identity.instanceId || '').trim(),
    displayName: String(host.displayName || host.hostLabel || host.hostname || m.instanceId || '').trim(),
    role: String(m.role || '').trim() || 'primary',
    kind: String(host.kind || '').trim() || 'local',
    hostname: String(host.hostname || S.HOSTNAME || os.hostname() || '').trim(),
    platform: String(host.os || process.platform || '').trim(),
    arch: String(process.arch || '').trim(),
    dataDir: String((m.ctm && m.ctm.dataDir) || S.CONFIG_DIR || '').trim(),
    identityFilePath: String(identity.identityFilePath || '').trim(),
    cloneDetected: identity.cloneDetected === true,
    cloneReason: String(identity.cloneReason || '').trim(),
    sameHostInstanceIds: [...(S._instanceIdentityAccess.getInstanceIdentity({ required: false })?.lineage || [])],
    lineage: lineage ? {
      importedFrom: String(lineage.priorInstanceId || lineage.prior_instance_id || identity.priorInstanceId || '').trim(),
      priorInstanceId: String(lineage.priorInstanceId || lineage.prior_instance_id || identity.priorInstanceId || '').trim(),
      newInstanceId: String(lineage.newInstanceId || lineage.new_instance_id || identity.instanceId || '').trim(),
      at: String(lineage.detectedAt || lineage.detected_at || '').trim(),
      reason: String(lineage.reason || identity.cloneReason || '').trim(),
    } : null,
  };
}

function _currentInstanceEnvelope() {
  const uptime = Math.floor((Date.now() - S._ctmStartTime) / 1000);
  return _compactInstanceEnvelope(refreshSession._buildInstanceManifest({}, uptime));
}

function _sessionOwnerDecision(sessionId) {
  const cleanId = String(sessionId || '').trim();
  if (!cleanId) return { ok: false, status: 400, error: 'SESSION_ID_REQUIRED' };
  const ownership = _sessionOwnershipProjection(cleanId, { refresh: false });
  if (!ownership) return { ok: true, sessionId: cleanId, reason: 'untracked' };
  const currentInstanceId = String(
    ownership.currentInstanceId || S._instanceIdentityAccess.getInstanceIdentity({ required: false })?.instanceId || ''
  ).trim();
  const ownerInstanceId = String(ownership.ownerInstanceId || '').trim();
  // A raw `!==`
  // here 409s a session stamped with a PRIOR instance id that is provably the same host (the
  // ids ping-pong on a flapping fingerprint — see instance_lineage). _isSameOwnerLineageSnapshot
  // accepts the transitive lineage closure (a boot-time-snapshotted Set — this function must stay
  // synchronous and dbModule-free, see that helper's own comment) while still rejecting a truly
  // unrelated instance id, so this stays a real ownership guard, not a rubber stamp.
  if (ownerInstanceId && currentInstanceId && ownerInstanceId !== currentInstanceId
      && !pdbOwner._isSameOwnerLineageSnapshot(ownerInstanceId, currentInstanceId)) {
    return {
      ok: false,
      status: 409,
      error: 'OWNER_MISMATCH',
      sessionId: cleanId,
      ctmSessionId: ownership.ctmSessionId || cleanId,
      currentInstanceId,
      owner: {
        instanceId: ownerInstanceId,
        displayName: ownerInstanceId,
      },
      provenance: {
        originInstanceId: ownership.originInstanceId || '',
        executionHostInstanceId: ownership.executionHostInstanceId || '',
        syncStatus: ownership.syncStatus || '',
        continuedFromSessionId: ownership.continuedFromSessionId || '',
      },
    };
  }
  return { ok: true, sessionId: cleanId, ctmSessionId: ownership.ctmSessionId || cleanId, currentInstanceId, ownerInstanceId };
}

// The read-only mirror refusal was removed: ownership mismatches are
// observability-only now — every caller must proceed with the operation instead of
// refusing it. This keeps a single diagnostic record per observed mismatch (via the
// existing addSessionDiagnostic → session_diagnostics/ctm_runtime_events sinks, no new
// table/endpoint) so the condition stays greppable. It deliberately does NOT ping the
// client over the WebSocket: `public/` is a boot snapshot, so an already-open browser
// tab (of which there can be dozens) may still be running the OLD client whose
// `onOwnerMismatch` latches `readonly: true` onto session meta and blocks input — sending
// this message would re-create the exact bug this change removes, for every open tab, on
// every server restart. Never blocks.
function _emitOwnerMismatchDiagnostic(decision) {
  if (!decision || decision.ok !== false || decision.error !== 'OWNER_MISMATCH') return;
  const sessionId = String(decision.sessionId || decision.ctmSessionId || '').trim();
  try {
    S.dbModule.addSessionDiagnostic?.(sessionId || 'unknown', 'owner-mismatch-observed', {
      sessionId,
      ownerInstanceId: decision.owner?.instanceId || '',
      currentInstanceId: decision.currentInstanceId || '',
    });
  } catch (err) {
    S.errorSink.report('owner-mismatch:diagnostic-write-failed', err, sessionId ? { sessionId } : {});
  }
}

// An ownership mismatch never blocks. But _sessionOwnerDecision also reports
// SESSION_ID_REQUIRED — genuine input validation, unrelated to ownership — which must
// still short-circuit the request as it did before the read-only gate was removed.
function _ownerDecisionInvalidRequest(decision) {
  return !!(decision && decision.ok === false && decision.error === 'SESSION_ID_REQUIRED');
}

function _draftOwnershipCacheEntry(sessionId) {
  const cached = S._sessionOwnershipProjectionCache.get(String(sessionId || '').trim());
  return {
    fresh: !!cached && (Date.now() - cached.at) < S._SESSION_OWNERSHIP_PROJECTION_TTL_MS,
    value: cached?.value || null,
  };
}
function _assertTerminalDraftOwnerAsync(sessionId) {
  if (!S._terminalDraftOwnerResolver) {
    S._terminalDraftOwnerResolver = S.createTerminalDraftOwnerResolver({
      mode: process.env.CTM_DRAFT_OWNER_ASSERT_MODE,
      currentInstanceId: () => S._instanceIdentityAccess.getInstanceIdentity({ required: false })?.instanceId || 'local',
      getCachedProjection: _draftOwnershipCacheEntry,
      refreshProjection: _refreshSessionOwnershipProjection,
      getLiveSession: broadcastAnalysis.findLiveSessionByAnyId,
      assertOwnerSync: id => S.dbModule.raw.assertLocalTerminalDraftOwnerSync(id),
      // Accept an owner id that is lineage-linked to this instance, not just an exact match.
      isSameOwnerLineage: (candidateId, currentId) => !!S.dbModule.isSameOwnerLineage?.(candidateId, currentId),
    });
  }
  return S._terminalDraftOwnerResolver(sessionId);
}

// A live session's projection must survive eviction: a fresh row built off the cached value is
// withheld (`unproven`) when the cache has no entry, so evicting a live session's entry is exactly
// how a solicited catalog reply came back short while a broadcast stayed full. The bound is still
// enforced, but only against keys that are NOT live sessions; `liveSpared` reports how many live
// keys the scan stepped over. One line per 60 s at most, counts only.
let _ownerProofPruneLoggedAt = 0;
function _noteOwnerProofPrune(size, dropped, liveSpared) {
  const now = Date.now();
  if (now - _ownerProofPruneLoggedAt < 60_000) return;
  _ownerProofPruneLoggedAt = now;
  console.log(`[owner-proof] prune size=${size} dropped=${dropped} liveSpared=${liveSpared}`);
}

function _pruneSessionOwnershipProjectionCache() {
  const cache = S._sessionOwnershipProjectionCache;
  if (!cache || cache.size <= 500) return;
  const size = cache.size;
  let dropped = 0;
  let liveSpared = 0;
  for (const key of cache.keys()) {
    if (cache.size <= 400) break;
    if (S.sessions && typeof S.sessions.has === 'function' && S.sessions.has(key)) {
      liveSpared += 1;
      continue;
    }
    cache.delete(key);
    dropped += 1;
  }
  _noteOwnerProofPrune(size, dropped, liveSpared);
}

// The sticky live owner proof: an explicit raw current owner, once seen for a LIVE session, is kept
// on the session object itself. Nothing else clears it — not a cache miss, not eviction, not a
// `{value:null}` rewrite and not a rejected read — so a later read that resolves "no row" cannot
// silently un-prove a session this box already proved it owns. A later EXPLICIT owner (same or
// different) replaces it. It is never read from the projection cache: that is the whole point.
function _liveOwnerProof(sessionId) {
  const sessions = S.sessions;
  if (!sessions || typeof sessions.get !== 'function') return null;
  const session = sessions.get(String(sessionId || '').trim());
  const proof = session && session._ownerProof;
  // A malformed or blank proof is "no proof", never an empty-string owner: callers chain this with
  // `??`, which a blank string would defeat.
  return proof && typeof proof.ownerInstanceId === 'string' && proof.ownerInstanceId.length > 0
    ? proof.ownerInstanceId : null;
}

// A live session whose ownership read resolved "no row" is the proof gap the peer catalog must not
// read as a deletion. Counted and reported at most once per 60 s; the first 8 characters of the id
// only, so the line names nothing a log reader could reconstruct.
let _ownerProofLiveNullCount = 0;
let _ownerProofLiveNullLoggedAt = 0;
function _noteLiveNullProof(sessionId) {
  _ownerProofLiveNullCount += 1;
  const now = Date.now();
  if (now - _ownerProofLiveNullLoggedAt < 60_000) return;
  _ownerProofLiveNullLoggedAt = now;
  console.log(`[owner-proof] live-null id=${String(sessionId || '').slice(0, 8)} count=${_ownerProofLiveNullCount}`);
}

// The
// export proof lives in a PRIVATE sidecar (lib/catalog-owner-evidence.js), so nothing else can
// notice it move. A cold owner read that returns no row caches the projection with an UNKNOWN proof;
// the async hydration that follows only ever reaches `_cacheSessionOwnershipProjection`, the 3 s
// live-status heartbeat sends a status token rather than a catalog build, and the peer stream's
// healthy baseline then skips its polls — so without this announcement the session would stay
// missing from the peer catalog until some unrelated event. Only the CHANGED proof is announced,
// through the EXISTING debounced broadcast (which coalesces): no new timer, no polling loop, no
// forced full list, and no ownership semantics move.
function _catalogOwnerExportProof(value) {
  if (!value || typeof value !== 'object') return null;
  const evidence = catalogOwnerEvidence.catalogOwnerEvidence(value);
  return evidence ? evidence.ownerInstanceId : null;
}

function _announceCatalogOwnerEvidenceChange(cleanId, previousProof, nextProof) {
  // unknown -> unknown, and a same-owner TTL refresh, are not changes: zero extra broadcasts.
  if (previousProof === nextProof) return;
  const session = S.sessions.get(cleanId);
  // The debounced flush rebuilds through the whole-payload memo, whose key carries no ownership
  // signature — so the changed proof must drop THIS session's memo, or the flush would re-send the
  // row still holding the previous evidence object.
  if (session) delete session._lightPayloadMemo;
  // Boot order: the peer catalog stream and the ws server own the fan-out. Before they exist the
  // first post-boot catalog build already carries the hydrated state, so there is nothing to repair.
  if (!S._peerCatalogPayload || !S.wss || !S.wss.clients) return;
  try {
    heartbeatToken.broadcastSessionList(false, { reason: 'catalog-owner-evidence-changed' });
  } catch (err) {
    S.errorSink.report('catalog-owner-evidence:notify-failed', err, { sessionId: cleanId });
  }
}

function _cacheSessionOwnershipProjection(sessionId, raw) {
  const cleanId = String(sessionId || '').trim();
  if (!cleanId) return null;
  // The proof currently exported for this id, read BEFORE the write below replaces it. The
  // EFFECTIVE proof is the sticky live proof when there is one, else today's export proof of the
  // cached value; comparing effective proofs is what keeps a moved live proof announced exactly once
  // and a null rewrite over a sticky proof silent.
  const previousProof = _liveOwnerProof(cleanId)
    ?? _catalogOwnerExportProof(S._sessionOwnershipProjectionCache.get(cleanId)?.value);
  if (!raw || typeof raw !== 'object') {
    S._sessionOwnershipProjectionCache.set(cleanId, { at: Date.now(), value: null });
    _pruneSessionOwnershipProjectionCache();
    // A raw that is not even a row loses any export proof the CACHE held for this id, which a peer
    // must hear as a removal — unless a sticky live proof still names the owner, in which case the
    // effective proof did not move and nothing is announced.
    _announceCatalogOwnerEvidenceChange(cleanId, previousProof, _liveOwnerProof(cleanId) ?? null);
    return null;
  }
  const currentInstanceId = S._instanceIdentityAccess.getInstanceIdentity({ required: false })?.instanceId || '';
  const ownerInstanceId = String(raw.currentOwnerInstanceId || raw.current_owner_instance_id || currentInstanceId || '').trim();
  const originInstanceId = String(raw.originInstanceId || raw.origin_instance_id || '').trim();
  const executionHostInstanceId = String(raw.executionHostInstanceId || raw.execution_host_instance_id || '').trim();
  // The projection must never produce a truthy readonly — the read-only mirror gate is
  // removed. _sessionOwnerDecision (the surviving reporting path) still independently compares
  // ownerInstanceId/currentInstanceId for diagnostics; this cached projection just no longer
  // advertises a blocking state to any consumer.
  const readonly = false;
  const value = {
    ctmSessionId: String(raw.ctmSessionId || raw.ctm_session_id || raw.id || cleanId),
    currentInstanceId,
    current_instance_id: currentInstanceId,
    ownerInstanceId,
    currentOwnerInstanceId: ownerInstanceId,
    current_owner_instance_id: ownerInstanceId,
    originInstanceId,
    origin_instance_id: originInstanceId,
    executionHostInstanceId,
    execution_host_instance_id: executionHostInstanceId,
    syncStatus: raw.syncStatus || raw.sync_status || '',
    sync_status: raw.syncStatus || raw.sync_status || '',
    continuedFromSessionId: raw.continuedFromSessionId || raw.continued_from_session_id || '',
    continued_from_session_id: raw.continuedFromSessionId || raw.continued_from_session_id || '',
    handoffTargetSessionId: raw.handoffTargetSessionId || raw.handoff_target_session_id || '',
    handoff_target_session_id: raw.handoffTargetSessionId || raw.handoff_target_session_id || '',
    readonly,
    readOnly: readonly,
    mode: readonly ? 'readonly_mirror' : 'owner',
  };
  // `ownerInstanceId` above is the DISPLAY normalization — a raw
  // row with no explicit current owner defaults to THIS instance's id. That default must never be
  // read as export proof, so record the RAW explicit owner privately, keyed by this exact value
  // object, BEFORE it is cached. lib/peer-catalog-stream.js's caller looks it up by that same
  // reference; no field is added to `value`, so every existing consumer (and the wire bytes) is
  // unchanged. See lib/catalog-owner-evidence.js for the sidecar's own contract.
  catalogOwnerEvidence.rememberCatalogOwnerEvidence(value, raw);
  // The sticky live proof: only a LIVE session can carry one, and only an EXPLICIT raw current
  // owner proves one. A blank raw owner leaves whatever proof the session already had untouched (a
  // later read that resolves "no row" must not un-prove it); a later explicit owner replaces it.
  const liveSession = S.sessions && typeof S.sessions.get === 'function' ? S.sessions.get(cleanId) : null;
  const explicitOwner = catalogOwnerEvidence.rawExplicitOwner(raw);
  if (liveSession && explicitOwner) {
    liveSession._ownerProof = { ownerInstanceId: explicitOwner, at: Date.now() };
  }
  S._sessionOwnershipProjectionCache.set(cleanId, { at: Date.now(), value });
  _pruneSessionOwnershipProjectionCache();
  _announceCatalogOwnerEvidenceChange(cleanId, previousProof, _liveOwnerProof(cleanId) ?? _catalogOwnerExportProof(value));
  return value;
}

// The row builder
// (parts/44-session-payload.js:118,160-166) reads the cached projection, so a landed refresh that
// CHANGES origin/executionHost/syncStatus changes the row — but the cache write alone reached nobody:
// a new session's first projection carries '' (lib/session-create/prepared.js seeds blanks), the
// corrected value landed and every stream frame kept the blanks; only a solicited `list` (which drops
// the memo, parts/42-active-session.js:727) showed the truth. Drop the session's payload memo and
// request one session-list broadcast, exactly as that path does. `heartbeatToken` is already the
// module this part requires for its other session-list reasons (session-park/pin/revive), so no new
// cross-part wiring is needed.
function _ownershipProjectionSignature(value) {
  // Only ever fed the plain object _cacheSessionOwnershipProjection builds (or null) — fixed key
  // order, no cycles, no BigInt — so this cannot throw and needs no try/catch.
  return value && typeof value === 'object' ? JSON.stringify(value) : '';
}

function _notifyOwnershipProjectionChanged(sessionId) {
  const session = typeof S.getSession === 'function' ? S.getSession(sessionId) : null;
  if (session && typeof session === 'object') delete session._lightPayloadMemo;
  try {
    heartbeatToken.broadcastSessionList(false, { reason: 'ownership-projection' });
  } catch (err) {
    // REPORT: the read landed and the cache is correct; a failed broadcast must not reject the
    // refresh promise (its callers `.catch(() => {})` would swallow it silently).
    S.errorSink.report('ownership-projection:broadcast-failed', err, { sessionId });
  }
}

function _refreshSessionOwnershipProjection(sessionId) {
  const cleanId = String(sessionId || '').trim();
  if (!cleanId) return Promise.resolve(null);
  const existing = S._sessionOwnershipProjectionInflight.get(cleanId);
  if (existing) return existing;
  const request = runCtm._runReadPoolOp('readSessionOwnership', {
    dbPath: S.dbModule.getDbPath(),
    sessionId: cleanId,
  }, {
    timeoutMs: Math.min(1500, Math.max(250,
      Number(process.env.CTM_SESSION_OWNERSHIP_READ_TIMEOUT_MS) || 1500)),
  })
    .then(result => {
      const cached = S._sessionOwnershipProjectionCache.get(cleanId)?.value;
      const before = _ownershipProjectionSignature(cached);
      // The RAW export proof this id holds right now, read before the write below replaces it (the
      // sidecar is keyed by the value object, so the new proof is only readable after that write).
      const beforeProof = _catalogOwnerExportProof(cached);
      const value = _cacheSessionOwnershipProjection(cleanId, result?.ownership || null);
      // The resolved-null path: a read that came back with no ownership row for a session this host
      // still holds LIVE. The cache write stands (the projection is genuinely unknown); the count is
      // the signal that a live session is riding on no proof, reported at most once per 60 s.
      if (!result?.ownership && S.sessions && typeof S.sessions.has === 'function' && S.sessions.has(cleanId)) {
        _noteLiveNullProof(cleanId);
      }
      // Unchanged cache value (including "no row, before or after") requests nothing — a rebuild that
      // re-reads an unchanged projection cannot arm another broadcast, so there is no loop.
      // A projection whose raw export proof MOVED was already announced by that cache write
      // (`catalog-owner-evidence-changed`); announcing again here would report one change twice.
      if (_ownershipProjectionSignature(value) !== before && _catalogOwnerExportProof(value) === beforeProof) {
        _notifyOwnershipProjectionChanged(cleanId);
      }
      return value;
    })
    .finally(() => {
      if (S._sessionOwnershipProjectionInflight.get(cleanId) === request) {
        S._sessionOwnershipProjectionInflight.delete(cleanId);
      }
    });
  S._sessionOwnershipProjectionInflight.set(cleanId, request);
  return request;
}

// Commit-time republish:
// the create path sends the optimistic `created` frame and the session-list
// broadcast BEFORE the atomic startup/ownership write settles, so an ownership read taken in that
// window caches an UNKNOWN proof that stays "fresh" for the whole TTL — and a healthy empty peer
// baseline then elides its polls, withholding a real session from the peer catalog until some
// unrelated event. This waits on the EXISTING persistence promise (never a new one, never a timer),
// then takes exactly ONE fresh authoritative read of this id through the existing
// `_refreshSessionOwnershipProjection` -> `_cacheSessionOwnershipProjection` -> changed-proof
// announcement path. A false or rejected persistence, or a session that is no longer live, reads
// nothing: an uncommitted row is never exported, and no owner is ever guessed from this instance's
// own id or from an origin/execution-host alias.
async function _refreshCommittedSessionOwnershipProjection(sessionId, startupPersistence) {
  const cleanId = String(sessionId || '').trim();
  if (!cleanId) return null;
  let committed;
  try {
    committed = await Promise.resolve(startupPersistence);
  } catch (err) {
    S.errorSink.report('session-ownership:startup-persistence-failed', err, { sessionId: cleanId });
    return null;
  }
  if (committed === false || !S.sessions.has(cleanId)) return null;
  // A read started before the write committed is stale evidence, and it is exactly what
  // `_refreshSessionOwnershipProjection` would otherwise hand back unchanged. Drain it first (its
  // own failure is not this caller's problem — a fresh authoritative read follows), then re-check
  // the session because the drain awaited, and only then ask for the ONE new read.
  const inflight = S._sessionOwnershipProjectionInflight.get(cleanId);
  if (inflight) {
    try { await inflight; } catch { /* expected: stale pre-commit read; the fresh read below supersedes it */ }
  }
  if (!S.sessions.has(cleanId)) return null;
  try {
    await _refreshSessionOwnershipProjection(cleanId);
  } catch (err) {
    S.errorSink.report('session-ownership:committed-refresh-failed', err, { sessionId: cleanId });
  }
  return null;
}

function _sessionOwnershipProjection(sessionId, options = {}) {
  const cleanId = String(sessionId || '').trim();
  if (!cleanId) return null;
  const now = Date.now();
  const cached = S._sessionOwnershipProjectionCache.get(cleanId);
  if (cached && (now - cached.at) < S._SESSION_OWNERSHIP_PROJECTION_TTL_MS) return cached.value;
  if (options.refresh !== false) _refreshSessionOwnershipProjection(cleanId).catch(() => {});
  return cached ? cached.value : null;
}

async function _sessionOwnerDecisionAsync(sessionId) {
  const cleanId = String(sessionId || '').trim();
  const cached = S._sessionOwnershipProjectionCache.get(cleanId);
  if (!cached || (Date.now() - cached.at) >= S._SESSION_OWNERSHIP_PROJECTION_TTL_MS) {
    try { await _refreshSessionOwnershipProjection(cleanId); } catch {}
  }
  return _sessionOwnerDecision(cleanId);
}

async function _buildRemoteSecuritySummary(manifest) {
  const summary = {
    authorizedDeviceCount: 0,
    connectedDeviceCount: 0,
    revokedDeviceCount: 0,
    expiredDeviceCount: 0,
  };
  try {
    const remoteSummary = await runCtm._runReadPoolOp('readRemoteSecuritySummary', {
      dbPath: S.dbModule.getDbPath(),
      connectedDeviceIds: stateSync.connectedDeviceIdsSnapshot(),
      nowMs: Date.now(),
    }, {
      requestClass: 'interactive',
      timeoutMs: 2000,
      telemetryReason: 'remote-security-summary',
    });
    Object.assign(summary, remoteSummary || {});
  } catch (err) {
    summary.error = err && err.message ? err.message : String(err);
  }
  return S.buildRemoteSecurityStatus({
    manifest,
    auth: summary,
    allowedOrigins: manifest.executionHost?.allowedOrigins || [],
    env: process.env,
    providerLogins: (await S.providerLoginBroker.getState()).providers,
    wsTicketPurgeOnRevoke: true,
    audit: { enabled: true, writer: 'mobile-auth-store', authEvents: true, serviceControls: false },
  });
}

function _storageRiskSnapshot() {
  try {
    return typeof S.dbModule.getStorageRisk === 'function' ? S.dbModule.getStorageRisk() : null;
  } catch {
    return null;
  }
}

async function _buildHostedRuntimeContextUncached() {
  const ctmUptime = Math.floor((Date.now() - S._ctmStartTime) / 1000);
  const memdaStatus = await refreshSession._getMemdaStatusSafe({ snapshot: true }); // Never the full ownership probe or the recovery await
  const instance = refreshSession._buildInstanceManifest(memdaStatus, ctmUptime);
  const envWorkspaceBindings = S.buildWorkspaceBindingsStatus({ manifest: instance, env: process.env });
  void pdbOwner._detachOwnerMutation('hosted-workspace-bindings-seed', () =>
    S.dbModule.seedHostedWorkspaceBindings?.(envWorkspaceBindings.bindings || [], instance.instanceId));
  const hostedStorage = await runCtm._readHostedStorageContextOffThread(instance);
  const storedWorkspaceBindings = hostedStorage.workspaceBindings;
  const workspaceBindings = S.buildWorkspaceBindingsStatus({
    manifest: instance,
    env: process.env,
    bindings: storedWorkspaceBindings.length ? storedWorkspaceBindings : undefined,
  });
  const localEdge = S.buildLocalEdgeStatus({ manifest: instance, env: process.env });
  const syncSchema = hostedStorage.syncSchema;
  syncSchema.worker = refreshSession._hostedSyncWorkerStatus();
  // The machine registry's rollup rides the sync status. Machine rows are read on
  // the main thread (they are one indexed SELECT), so no owner round-trip is needed here.
  const sync = S.buildInstanceSyncStatus({ manifest: instance, workspaceBindings, localEdge, env: process.env, schema: syncSchema, machines: S.machineRegistry.summarizeMachines({ db: S.dbModule }) });
  const security = await _buildRemoteSecuritySummary(instance);
  const terminalUx = S.buildTerminalRemoteUxStatus({ manifest: instance, env: process.env });
  const deadMan = S.buildDeadManStatus({ env: process.env });
  const permissionBridge = await S._buildPermissionBridgeDoctorWithRuntimeEvidence();
  const deploymentPlan = S.buildHostedDeploymentPlan({ manifest: instance, env: process.env });
  const hostedReadiness = S.buildHostedPrimaryReadiness({
    manifest: instance,
    sync,
    workspaceBindings,
    localEdge,
    security,
    terminalUx,
    deadMan,
    storageRisk: _storageRiskSnapshot(),
    conversationProjection: hostedStorage.conversationProjection,
    permissionBridge,
    env: process.env,
  });
  return {
    ctmUptime,
    memdaStatus,
    instance,
    sync,
    workspaceBindings,
    localEdge,
    security,
    terminalUx,
    deadMan,
    deploymentPlan,
    permissionBridge,
    hostedReadiness,
  };
}

async function _buildHostedRuntimeContext() {
  const now = Date.now();
  if (S._hostedRuntimeContextCache && (now - S._hostedRuntimeContextCache.at) < S._HOSTED_CONTEXT_TTL_MS) {
    return S._hostedRuntimeContextCache.value;
  }
  if (S._hostedRuntimeContextBuildPromise) return S._hostedRuntimeContextBuildPromise;
  S._hostedRuntimeContextBuildPromise = _buildHostedRuntimeContextUncached()
    .then((value) => {
      S._hostedRuntimeContextCache = { at: Date.now(), value };
      return value;
    })
    .catch((err) => {
      if (S._hostedRuntimeContextCache) return S._hostedRuntimeContextCache.value;
      throw err;
    })
    .finally(() => { S._hostedRuntimeContextBuildPromise = null; });
  return S._hostedRuntimeContextBuildPromise;
}

// Security hardening: the cross-origin reader is the desktop profile probe
// (`public/index.html` `_probeClientProfileEndpoint` -> `public/js/root-profile-actions.js`), a page on
// one local origin reading a sibling instance's manifest to identify it before switching. The body is
// caller-independent (`apiInstanceManifest` ignores `req`) and the read is authorized by loopback trust,
// not a cookie, so the probe needs NO credentials: echo the exact allowed Origin (so a configured probe
// origin can read the response) but never `Access-Control-Allow-Credentials`, which would let a
// configured origin read the manifest with the caller's cookies. `parseAllowedOrigins` normalizes each
// entry to an exact scheme://host[:port] origin, so a look-alike (`https://a.example.evil.test`) is
// never a member; `Vary: Origin` marks the Origin-dependent response.
function _manifestCorsHeaders(req) {
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return {};
  const allowed = new Set(S.parseAllowedOrigins(process.env.CTM_PROFILE_PROBE_ORIGINS || S.serverConfig.CTM_ALLOWED_ORIGINS || ''));
  if (!allowed.has(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin',
  };
}

// The single manifest builder. /api/instance/manifest and
// /api/auth/identity both call it, so the two can never drift apart.
async function instanceManifestPayload() {
  const ctmUptime = Math.floor((Date.now() - S._ctmStartTime) / 1000);
  const memdaStatus = await refreshSession._getMemdaStatusSafe({ snapshot: true }); // Status GETs read the snapshot, not the process table
  return refreshSession._buildInstanceManifest(memdaStatus, ctmUptime);
}

async function apiInstanceManifest(req, res) {
  const manifest = await instanceManifestPayload();
  S.sendConditionalJson(req, res, 200, manifest, _manifestCorsHeaders(req), { etagBody: S._manifestEtagBody(manifest) }); // the tag skips per-read noise the phone never reads
}

async function apiInstanceSyncStatus(req, res) {
  const { sync } = await _buildHostedRuntimeContext();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(sync));
}

async function apiInstanceSourceLedger(req, res) {
  const instance = _currentInstanceEnvelope();
  const sources = [];
  let memda = null;
  try {
    const upstream = await getMemda.requestMemdaJsonWithTimeout('/api/memda/status', {}, 2500);
    if (upstream.status >= 200 && upstream.status < 300) {
      const body = upstream.json && upstream.json.data ? upstream.json.data : upstream.json || {};
      memda = body;
      const ledger = Array.isArray(body.source_sync_ledger)
        ? body.source_sync_ledger
        : (Array.isArray(body.sourceSyncLedger) ? body.sourceSyncLedger : []);
      for (const item of ledger) {
        if (!item || typeof item !== 'object') continue;
        sources.push({
          source: String(item.source || '').trim(),
          account: String(item.account || item.accountId || item.account_id || '').trim(),
          cursor: String(item.cursor || '').trim().slice(0, 500),
          lastSuccessAt: item.lastSuccessAt || item.last_success_at || '',
          status: item.status || '',
          backlogEstimate: Number(item.backlogEstimate || item.backlog_estimate || 0) || 0,
          capability: item.capability || '',
          detail: item.detail || '',
        });
      }
      const responder = body.responder || body.responderMode || null;
      if (responder) {
        sources.push({
          source: 'side_effect_responder',
          account: 'default',
          status: responder.mode === 'observer' ? 'observer' : 'active',
          detail: responder.reason || '',
        });
      }
    }
  } catch (e) {
    sources.push({
      source: 'memda',
      account: 'default',
      status: 'unavailable',
      detail: e.message || 'memda_status_unavailable',
    });
  }

  sources.push({
    source: 'conversation_transcripts',
    account: 'ctm',
    status: 'host_scoped',
    detail: 'Transcript cursors stay on this host; completed records import as read-only history.',
  });
  if (process.platform !== 'darwin') {
    sources.push({
      source: 'email',
      account: 'Mail.app',
      status: 'missing_source',
      capability: 'macos_mail_jxa',
      detail: 'Email ingest requires macOS Mail on the Mac host.',
    });
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    ok: true,
    instance,
    generatedAt: new Date().toISOString(),
    sources,
    memdaResponder: memda && (memda.responder || memda.responderMode || null),
  }));
}

async function apiInstanceHostedReadiness(req, res) {
  const { hostedReadiness } = await _buildHostedRuntimeContext();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(hostedReadiness));
}

async function apiInstanceWorkspaceBindings(req, res) {
  const { workspaceBindings } = await _buildHostedRuntimeContext();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(workspaceBindings));
}

async function apiInstanceLocalEdgeStatus(req, res) {
  const { localEdge } = await _buildHostedRuntimeContext();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(localEdge));
}

async function apiInstanceSecurityStatus(req, res) {
  const { security } = await _buildHostedRuntimeContext();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(security));
}

async function apiInstanceDeploymentPlan(req, res) {
  const { deploymentPlan } = await _buildHostedRuntimeContext();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(deploymentPlan));
}

async function apiTerminalRemoteUx(req, res) {
  const { terminalUx } = await _buildHostedRuntimeContext();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(terminalUx));
}

async function apiSyncOutbox(req, res) {
  // On a CONFIGURED machine the old untyped bulk sync
  // endpoints are refused FIRST — before the query is parsed, before any owner op and before the
  // legacy cursor is read — so a configured node can never serve or accept a full-copy page. The
  // decision is the pure cached guard (lib/population-legacy-guard.js); a genuine legacy node
  // (owner-known unconfigured) is served exactly as before.
  if (refuseLegacySync(req, res, handleMemda.sendJsonResponse)) return true;
  try {
    const reqUrl = new URL(req.url, 'http://localhost');
    // Bounded server-side, whatever the caller asks for (the route used to pass `limit`
    // straight through; listSyncOutbox also clamps, this is the declared API contract).
    const limit = Math.max(1, Math.min(1000, Number(reqUrl.searchParams.get('limit') || 100) || 100));
    // An identified peer is served (and recorded) by its own cursor, never by the global
    // `delivered_at` column — see listSyncOutbox.
    const peerInstanceId = String(req.ctmAuth?.peerInstanceId || req.ctmAuth?.peer_instance_id || '').trim();
    const entries = S.dbModule.listSyncOutbox?.({
      afterSeq: reqUrl.searchParams.get('after_seq') || reqUrl.searchParams.get('afterSeq') || 0,
      limit,
      includeDelivered: reqUrl.searchParams.get('include_delivered') === '1',
      peerInstanceId,
    }) || [];
    if (peerInstanceId && entries.length) {
      // Remember what this peer was SERVED — the ceiling its ack is clamped to. An awaited
      // owner mutation, never a side effect of the read above.
      const servedThrough = entries.reduce((max, entry) => Math.max(max, Number(entry.seq || 0) || 0), 0);
      await S.dbModule.recordSyncOutboxServed?.(peerInstanceId, servedThrough);
    }
    return handleMemda.sendJsonResponse(res, 200, { ok: true, entries, count: entries.length });
  } catch (e) {
    return handleMemda.sendJsonResponse(res, 500, { ok: false, error: e.message || 'sync_outbox_failed' });
  }
}

// The owner mutations apiSyncApply/apiSyncResync/apiSyncOutboxAck
// call are Promises when the db-owner worker is armed (db-owner-client.js's Proxy), so an
// un-awaited call answered `200 {}` before anything was applied — a batch rejected with
// content_generation_stale or sync_gap was indistinguishable from success and the pusher then
// advanced its HWM past entries the receiver never applied. Every one of these is awaited now,
// and the status mapping lives in lib/sync-push.js (server.js only wires it). apiSyncPurge
// already dispatched correctly through _runCtmDbWorkerOp; these three use the client call
// directly because applySyncEntries / applySyncSnapshot / createSyncResyncSnapshot /
// markSyncOutboxDeliveredThrough are DB_OWNER_MUTATION_ACTIONS, not registered worker op names.
async function apiSyncApply(req, res) {
  // Refused BEFORE the body read — an invalid/unparseable body must not become
  // the answer on a configured node, and no owner mutation may be reachable through the legacy path.
  if (refuseLegacySync(req, res, handleMemda.sendJsonResponse)) return true;
  try {
    const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 2 * 1024 * 1024 });
    const sourceInstanceId = body.sourceInstanceId || body.source_instance_id;
    const principalPeerId = String(req.ctmAuth?.peerInstanceId || req.ctmAuth?.peer_instance_id || '').trim();
    if (principalPeerId && String(sourceInstanceId || '').trim() !== principalPeerId) {
      return handleMemda.sendJsonResponse(res, 403, { ok: false, error: 'sync_source_peer_mismatch' });
    }
    const isSnapshot = body.snapshot === true || body.snapshot === 1 || body.snapshot === '1';
    const result = await (isSnapshot
      ? S.dbModule.applySyncSnapshot?.({
        sourceInstanceId,
        entries: Array.isArray(body.entries) ? body.entries : [],
        resetHwmTo: body.resetHwmTo ?? body.reset_hwm_to ?? body.snapshotSeq ?? body.snapshot_seq,
      })
      : S.dbModule.applySyncEntries?.({
        sourceInstanceId,
        entries: Array.isArray(body.entries) ? body.entries : [],
        enforceContinuity: body.enforceContinuity ?? body.enforce_continuity ?? true,
      }));
    return handleMemda.sendJsonResponse(res, S.syncApplyResponseStatus(result), result || { ok: false, error: 'sync_apply_unavailable' });
  } catch (e) {
    return handleMemda.sendJsonResponse(res, e.message === 'request_body_too_large' ? 413 : 400, { ok: false, error: e.message || 'sync_apply_failed' });
  }
}

async function apiSyncPurge(req, res) {
  try {
    const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 256 * 1024 });
    const sourceInstanceId = String(body.sourceInstanceId || body.source_instance_id || '').trim();
    const principalPeerId = String(req.ctmAuth?.peerInstanceId || req.ctmAuth?.peer_instance_id || '').trim();
    if (!sourceInstanceId || (principalPeerId && sourceInstanceId !== principalPeerId)) {
      return handleMemda.sendJsonResponse(res, 403, { ok: false, error: 'sync_source_peer_mismatch' });
    }
    const sessions = Array.isArray(body.sessions)
      ? body.sessions
      : Object.entries(body.sessionGenerations || body.session_generations || {}).map(([sessionId, contentGeneration]) => ({
        sessionId,
        contentGeneration,
      }));
    const result = await runCtm._runCtmDbWorkerOp('applySyncPurgeCommand', {
      sourceInstanceId,
      jobId: body.jobId || body.job_id,
      sessions,
    }, { priority: 'low' });
    return handleMemda.sendJsonResponse(res, 200, result);
  } catch (e) {
    const conflict = ['content_generation_stale', 'session_owned_locally'].includes(String(e.message || ''));
    return handleMemda.sendJsonResponse(res, conflict ? 409 : 400, { ok: false, error: e.message || 'sync_purge_failed' });
  }
}

async function apiSyncResync(req, res) {
  // Refused BEFORE the body read — the legacy resync snapshot is the old path's
  // recovery mechanism and is never consulted on a configured node.
  if (refuseLegacySync(req, res, handleMemda.sendJsonResponse)) return true;
  try {
    const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 64 * 1024 });
    // Awaited — an un-awaited owner mutation answered `200 {}` with no entries, so the
    // puller's gap recovery applied nothing while the resync had already resolved its
    // conflict.
    const result = await S.dbModule.createSyncResyncSnapshot?.({
      sourceInstanceId: body.sourceInstanceId || body.source_instance_id,
    });
    return handleMemda.sendJsonResponse(res, 200, result || { ok: false, error: 'sync_resync_unavailable' });
  } catch (e) {
    return handleMemda.sendJsonResponse(res, e.message === 'request_body_too_large' ? 413 : 400, { ok: false, error: e.message || 'sync_resync_failed' });
  }
}

async function apiSyncOutboxAck(req, res) {
  // Refused BEFORE the body read — a configured node's outbox is not the native
  // feed's cursor, so an ack through this route would advance a legacy high-water mark nothing serves.
  if (refuseLegacySync(req, res, handleMemda.sendJsonResponse)) return true;
  try {
    const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 64 * 1024 });
    const throughSeq = body.throughSeq || body.through_seq || body.seq || 0;
    const principalPeerId = String(req.ctmAuth?.peerInstanceId || req.ctmAuth?.peer_instance_id || '').trim();
    const requestedPeerId = String(body.peerInstanceId || body.peer_instance_id || req.headers?.['x-ctm-sync-peer'] || '').trim();
    if (principalPeerId && requestedPeerId && requestedPeerId !== principalPeerId) {
      return handleMemda.sendJsonResponse(res, 403, { ok: false, error: 'sync_ack_peer_mismatch' });
    }
    // Awaited (the un-awaited Promise made `delivered` serialise as `{}`); the
    // db side clamps throughSeq to MAX(seq) / this peer's last_served_seq, so the body's
    // throughSeq is echoed as the CLAMPED value — a caller can see that its ack was bounded.
    const delivered = await S.dbModule.markSyncOutboxDeliveredThrough?.(throughSeq, {
      peerInstanceId: principalPeerId || requestedPeerId || '',
    }) || 0;
    const appliedThrough = await Promise.resolve(
      S.dbModule.getSyncOutboxDeliveredSeq?.(principalPeerId || requestedPeerId || '') || 0,
    );
    return handleMemda.sendJsonResponse(res, 200, {
      ok: true,
      throughSeq: Number(throughSeq || 0) || 0,
      appliedThrough,
      delivered,
    });
  } catch (e) {
    return handleMemda.sendJsonResponse(res, e.message === 'request_body_too_large' ? 413 : 400, { ok: false, error: e.message || 'sync_ack_failed' });
  }
}

async function apiInstanceMigrateExport(req, res) {
  try {
    const reqUrl = new URL(req.url, 'http://localhost');
    const includeDb = reqUrl.searchParams.get('include_db') === '1'
      || reqUrl.searchParams.get('includeDb') === '1'
      || reqUrl.searchParams.get('include_db_snapshots') === '1'
      || reqUrl.searchParams.get('includeDbSnapshots') === '1';
    const maxSnapshotBytes = Number(reqUrl.searchParams.get('max_snapshot_bytes') || reqUrl.searchParams.get('maxSnapshotBytes') || 0) || undefined;
    const { instance } = await _buildHostedRuntimeContext();
    const pack = await S.dbModule.createHostedMigrationPack?.({
      manifest: instance,
      includeDb,
      includeDbSnapshots: includeDb,
      ...(maxSnapshotBytes ? { maxSnapshotBytes } : {}),
    });
    return handleMemda.sendJsonResponse(res, 200, { ok: true, pack });
  } catch (e) {
    return handleMemda.sendJsonResponse(res, e.code === 'MIGRATION_SNAPSHOT_TOO_LARGE' ? 413 : 500, {
      ok: false,
      error: e.message || 'migration_export_failed',
      maxBytes: e.maxBytes || undefined,
      size: e.size || undefined,
    });
  }
}

async function apiInstanceMigrateImport(req, res) {
  try {
    const body = await handleMemda.readJsonRequestBody(req, { limitBytes: Number(S.serverConfig.CTM_MIGRATION_IMPORT_MAX_BYTES || 128 * 1024 * 1024) });
    const pack = body.pack || body;
    const identity = S.dbModule.getOrCreateInstanceIdentity?.({
      fallbackInstanceId: S.serverConfig.CTM_INSTANCE_ID || '',
      hostname: S.HOSTNAME,
      port: S.PORT,
    });
    const result = S.dbModule.importHostedMigrationPack?.(pack, {
      targetInstanceId: body.targetInstanceId || body.target_instance_id || identity?.instance_id || '',
      overwrite: body.overwrite === true,
      metadataOnly: body.metadataOnly === true || body.metadata_only === true,
      allowRunningImport: body.allowRunningImport === true || body.allow_running_import === true,
    });
    return handleMemda.sendJsonResponse(res, 200, result || { ok: false, error: 'migration_import_unavailable' });
  } catch (e) {
    const status = e.code === 'INVALID_MIGRATION_PACK' ? 400 : (e.code === 'MIGRATION_TARGET_RUNNING' ? 409 : (e.message === 'request_body_too_large' ? 413 : 500));
    return handleMemda.sendJsonResponse(res, status, { ok: false, error: e.message || 'migration_import_failed', validation: e.validation || undefined });
  }
}

async function apiInstanceSessionExportPack(req, res, sessionId) {
  try {
    const ownerDecision = await _sessionOwnerDecisionAsync(sessionId);
    if (!ownerDecision.ok) {
      if (_ownerDecisionInvalidRequest(ownerDecision)) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'SESSION_ID_REQUIRED' });
      _emitOwnerMismatchDiagnostic(ownerDecision);
    }
    const { instance } = await _buildHostedRuntimeContext();
    const pack = S.dbModule.createHostedMigrationPack?.({ manifest: instance, sessionId });
    return handleMemda.sendJsonResponse(res, 200, { ok: true, sessionId, pack, livePtyHandoff: 'unsupported' });
  } catch (e) {
    return handleMemda.sendJsonResponse(res, 500, { ok: false, error: e.message || 'session_export_pack_failed' });
  }
}

async function apiInstanceSessionImportPack(req, res) {
  try {
    const body = await handleMemda.readJsonRequestBody(req, { limitBytes: Number(S.serverConfig.CTM_MIGRATION_IMPORT_MAX_BYTES || 128 * 1024 * 1024) });
    const pack = body.pack || body;
    const result = S.dbModule.importHostedMigrationPack?.(pack, {
      targetInstanceId: body.targetInstanceId || body.target_instance_id || S.dbModule.getCurrentHostedInstanceId?.() || '',
      overwrite: body.overwrite === true,
      metadataOnly: body.metadataOnly !== false,
      allowRunningImport: body.allowRunningImport === true || body.allow_running_import === true,
    });
    return handleMemda.sendJsonResponse(res, 200, { ok: true, result, importMode: 'append_import' });
  } catch (e) {
    const status = e.code === 'INVALID_MIGRATION_PACK' ? 400 : (e.code === 'MIGRATION_TARGET_RUNNING' ? 409 : (e.message === 'request_body_too_large' ? 413 : 500));
    return handleMemda.sendJsonResponse(res, status, { ok: false, error: e.message || 'session_import_pack_failed', validation: e.validation || undefined });
  }
}

async function apiSyncHandoff(req, res, sessionId, action) {
  try {
    const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 1024 * 1024 });
    if (action === 'offer' || action === 'cancel') {
      const ownerDecision = await _sessionOwnerDecisionAsync(sessionId);
      if (!ownerDecision.ok) {
        if (_ownerDecisionInvalidRequest(ownerDecision)) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'SESSION_ID_REQUIRED' });
        _emitOwnerMismatchDiagnostic(ownerDecision);
      }
    }
    const live = S.sessions.get(sessionId);
    if (action === 'offer') {
      if (live && live.ptyProcess) {
        return handleMemda.sendJsonResponse(res, 409, {
          ok: false,
          error: 'live_session_handoff_unsupported',
          detail: 'Stop or park the session before offering ownership to another primary.',
        });
      }
      const offer = S.dbModule.offerStoppedSessionHandoff?.(sessionId, {
        targetInstanceId: body.targetInstanceId || body.target_instance_id,
      });
      return handleMemda.sendJsonResponse(res, 200, { ok: true, action, offer, livePtyHandoff: 'unsupported' });
    }
    if (action === 'cancel') {
      const cancel = S.dbModule.enqueueSyncOutbox?.({
        entityType: 'ctm_session',
        entityId: sessionId,
        op: 'handoff_cancel',
        payload: {
          sessionId,
          reason: String(body.reason || 'operator_cancel').slice(0, 200),
        },
      });
      return handleMemda.sendJsonResponse(res, 200, { ok: true, action, cancel });
    }
    if (action === 'accept') {
      const entry = body.entry || body.offer || null;
      const sourceInstanceId = body.sourceInstanceId || body.source_instance_id || entry?.sourceInstanceId || entry?.source_instance_id || '';
      if (!entry || !sourceInstanceId) {
        return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'source_instance_id_and_entry_required' });
      }
      const validation = S.dbModule.validateSyncEntries?.({ sourceInstanceId, entries: [entry] });
      if (validation && !validation.ok) {
        return handleMemda.sendJsonResponse(res, 409, { ok: false, error: validation.reason || 'sync_handoff_rejected' });
      }
      const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload : {};
      const expectedGeneration = Number(
        body.expectedGeneration
        || body.expected_generation
        || payload.leaseGeneration
        || payload.lease_generation
        || 0
      ) || 0;
      let leaseTransfer = null;
      if (expectedGeneration > 0) {
        leaseTransfer = S.dbModule.transferSessionOwnership?.(sessionId, {
          newOwnerInstanceId: S.dbModule.getCurrentHostedInstanceId?.() || '',
          expectedGeneration,
          requireStopped: true,
          stoppedConfirmed: body.stoppedConfirmed === true || body.stopped_confirmed === true || body.live === false,
          ttlWaited: body.ttlWaited === true || body.ttl_waited === true,
        });
        if (!leaseTransfer?.ok) {
          return handleMemda.sendJsonResponse(res, 409, { ok: false, error: leaseTransfer?.code || 'LEASE_TRANSFER_FAILED', leaseTransfer });
        }
      }
      const result = S.dbModule.applySyncEntries?.({ sourceInstanceId, entries: [entry] });
      if (result?.ok === false) {
        return handleMemda.sendJsonResponse(res, 409, { ok: false, error: result.conflict?.reason || 'sync_handoff_rejected', result });
      }
      await _refreshSessionOwnershipProjection(sessionId).catch(() => {});
      return handleMemda.sendJsonResponse(res, 200, {
        ok: true,
        action,
        leaseTransfer,
        result,
        livePtyHandoff: 'unsupported',
        nextStep: 'Use /api/sessions/{id}/revive after workspace bindings are correct.',
      });
    }
    return handleMemda.sendJsonResponse(res, 404, { ok: false, error: 'unknown_handoff_action' });
  } catch (e) {
    return handleMemda.sendJsonResponse(res, 500, { ok: false, error: e.message || 'handoff_failed' });
  }
}

function _startupTaskCreatePayload(task) {
  return {
    id: task.session_id || task.ctm_session_id,
    label: task.label || '',
    cmd: task.cmd || '',
    args: Array.isArray(task.args) ? task.args : [],
    cwd: task.cwd || S.serverConfig.HOME || '',
    model_id: task.model_id || null,
    type: task.type || 'pty',
    chatSessionId: task.chat_session_id || null,
    _isRestore: true,
  };
}

async function apiSessionPark(req, res, sessionId) {
  try {
    const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 64 * 1024 });
    const ownerDecision = await _sessionOwnerDecisionAsync(sessionId);
    if (!ownerDecision.ok) {
      if (_ownerDecisionInvalidRequest(ownerDecision)) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'SESSION_ID_REQUIRED' });
      _emitOwnerMismatchDiagnostic(ownerDecision);
    }
    const live = S.sessions.get(sessionId);
    if (live) {
      const result = await S.sessionPark.parkSession(sessionId, {
        reason: String(body.reason || 'manual'),
        manual: true,
      });
      return handleMemda.sendJsonResponse(res, result.statusCode || (result.ok ? 200 : 409), result);
    }
    // Compatibility for rows parked by the older archival endpoint. Lifecycle
    // parking never reaches this branch and never mutates startup-row status.
    const task = S.dbModule.markStartupTaskParked?.(sessionId, { reason: body.reason || 'operator' });
    if (!task) return handleMemda.sendJsonResponse(res, 404, { ok: false, error: 'startup_task_not_found' });
    if (live) live._parked = true;
    try { heartbeatToken.broadcastSessionList(true, { reason: 'session-park' }); }
    catch (error) { S.errorSink.report('broadcast:session-list', error, { sessionId }); }
    return handleMemda.sendJsonResponse(res, 200, { ok: true, sessionId, parked: true, task });
  } catch (e) {
    return handleMemda.sendJsonResponse(res, 500, { ok: false, error: e.message || 'park_failed' });
  }
}

async function apiSessionPin(req, res, sessionId) {
  try {
    const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 64 * 1024 });
    const ownerDecision = await _sessionOwnerDecisionAsync(sessionId);
    if (!ownerDecision.ok) {
      if (_ownerDecisionInvalidRequest(ownerDecision)) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'SESSION_ID_REQUIRED' });
      _emitOwnerMismatchDiagnostic(ownerDecision);
    }
    const session = S.sessions.get(sessionId);
    if (!session) return handleMemda.sendJsonResponse(res, 404, { ok: false, error: 'session_not_found' });
    const pinned = body.pinned !== false;
    // A program
    // LANE is not pinnable — the owner pins the PROGRAM (the EM row). UNPIN is never refused, so a pin
    // left over from before this rule stays clearable. The same question, the same 409 code on the ws
    // door (lib/ws/lifecycle.js).
    if (pinned && isProgramLaneSessionFor(sessionId, { dbModule: S.dbModule })) {
      return handleMemda.sendJsonResponse(res, 409, { ok: false, error: 'lane_pin_not_supported' });
    }
    // A session GROUP MEMBER is not pinnable either — the pin belongs
    // to the group (`session_groups.pinned`, transferred in on join), so a member's own pin would
    // be a second, divergent pin for one row. UNPIN is never refused, exactly like the lane rule above:
    // a pin left over from before this rule must stay clearable. The same question, the same 409 code
    // on the ws door (lib/ws/lifecycle.js#handlePin).
    if (pinned && isGroupMember(sessionId, { dbModule: S.dbModule })) {
      return handleMemda.sendJsonResponse(res, 409, { ok: false, error: 'group_member_pin_not_supported' });
    }
    session._lifecyclePinned = pinned;
    await runCtm._runCtmDbWorkerOp('updateStartupTaskLifecycle', {
      sessionId,
      options: { lifecyclePinned: pinned },
    }, { timeoutMs: 15_000 });
    heartbeatToken.broadcastSessionList(true, { reason: 'session-pin' });
    return handleMemda.sendJsonResponse(res, 200, { ok: true, sessionId, pinned });
  } catch (e) {
    return handleMemda.sendJsonResponse(res, 500, { ok: false, error: e.message || 'pin_failed' });
  }
}

async function apiSessionWake(req, res, sessionId) {
  try {
    await handleMemda.readJsonRequestBody(req, { limitBytes: 64 * 1024 });
    const ownerDecision = await _sessionOwnerDecisionAsync(sessionId);
    if (!ownerDecision.ok) {
      if (_ownerDecisionInvalidRequest(ownerDecision)) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'SESSION_ID_REQUIRED' });
      _emitOwnerMismatchDiagnostic(ownerDecision);
    }
    const session = S.sessions.get(sessionId);
    if (session && !session._restoreDeferred && !session._parking) {
      return handleMemda.sendJsonResponse(res, 200, { ok: true, sessionId, alreadyLive: true });
    }
    if (session?._restoreDeferred || session?._parking) {
      void recordLifecycle._wakeLifecycleSession(sessionId, {
        source: 'remote-activate',
        clientKind: 'api',
      }).catch(error => console.warn(`[lifecycle] API wake failed id=${String(sessionId).slice(0, 8)} error=${error.message}`));
      return handleMemda.sendJsonResponse(res, 202, {
        ok: true,
        sessionId,
        status: 'pending',
      });
    }
    return handleMemda.sendJsonResponse(res, 404, { ok: false, error: 'session_not_found' });
  } catch (e) {
    return handleMemda.sendJsonResponse(res, 500, { ok: false, error: e.message || 'wake_failed' });
  }
}

async function apiSessionRevive(req, res, sessionId) {
  try {
    const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 64 * 1024 });
    const ownerDecision = await _sessionOwnerDecisionAsync(sessionId);
    if (!ownerDecision.ok) {
      if (_ownerDecisionInvalidRequest(ownerDecision)) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'SESSION_ID_REQUIRED' });
      _emitOwnerMismatchDiagnostic(ownerDecision);
    }
    const live = S.sessions.get(sessionId);
    if (live && live.ptyProcess) return handleMemda.sendJsonResponse(res, 200, { ok: true, sessionId, alreadyLive: true });
    const parkedTask = S.dbModule.getStartupTask?.(sessionId, { includeParked: true });
    if (!parkedTask) return handleMemda.sendJsonResponse(res, 404, { ok: false, error: 'startup_task_not_found' });
    // CTM never relaunches a worker; it is continued with memda_resume_worker.
    if (S.dbModule.getWorkerSession?.(sessionId) || S.isWorkerSessionObj(live)) return handleMemda.sendJsonResponse(res, 409, { ok: false, error: 'worker_relaunch_refused', message: 'A delegated worker is continued with memda_resume_worker, never revived as a tab.' });
    const task = S.dbModule.reviveStartupTask?.(sessionId) || parkedTask;
    let started = false;
    if (body.start !== false && !S.sessions.get(sessionId)?.ptyProcess) {
      await apiResume.handleCreatePrepared(null, _startupTaskCreatePayload(task));
      started = true;
    }
    try { heartbeatToken.broadcastSessionList(true, { reason: 'session-revive' }); }
    catch (error) { S.errorSink.report('broadcast:session-list', error, { sessionId }); }
    return handleMemda.sendJsonResponse(res, 200, { ok: true, sessionId, revived: true, started, task });
  } catch (e) {
    return handleMemda.sendJsonResponse(res, 500, { ok: false, error: e.message || 'revive_failed' });
  }
}
exports._compactInstanceEnvelope = _compactInstanceEnvelope;
exports._currentInstanceEnvelope = _currentInstanceEnvelope;
exports._sessionOwnerDecision = _sessionOwnerDecision;
exports._emitOwnerMismatchDiagnostic = _emitOwnerMismatchDiagnostic;
exports._ownerDecisionInvalidRequest = _ownerDecisionInvalidRequest;
exports._draftOwnershipCacheEntry = _draftOwnershipCacheEntry;
exports._assertTerminalDraftOwnerAsync = _assertTerminalDraftOwnerAsync;
exports._pruneSessionOwnershipProjectionCache = _pruneSessionOwnershipProjectionCache;
exports._liveOwnerProof = _liveOwnerProof;
exports._cacheSessionOwnershipProjection = _cacheSessionOwnershipProjection;
exports._refreshSessionOwnershipProjection = _refreshSessionOwnershipProjection;
exports._refreshCommittedSessionOwnershipProjection = _refreshCommittedSessionOwnershipProjection;
exports._sessionOwnershipProjection = _sessionOwnershipProjection;
exports._sessionOwnerDecisionAsync = _sessionOwnerDecisionAsync;
exports._buildRemoteSecuritySummary = _buildRemoteSecuritySummary;
exports._storageRiskSnapshot = _storageRiskSnapshot;
exports._buildHostedRuntimeContextUncached = _buildHostedRuntimeContextUncached;
exports._buildHostedRuntimeContext = _buildHostedRuntimeContext;
exports._manifestCorsHeaders = _manifestCorsHeaders;
exports.instanceManifestPayload = instanceManifestPayload;
exports.apiInstanceManifest = apiInstanceManifest;
exports.apiInstanceSyncStatus = apiInstanceSyncStatus;
exports.apiInstanceSourceLedger = apiInstanceSourceLedger;
exports.apiInstanceHostedReadiness = apiInstanceHostedReadiness;
exports.apiInstanceWorkspaceBindings = apiInstanceWorkspaceBindings;
exports.apiInstanceLocalEdgeStatus = apiInstanceLocalEdgeStatus;
exports.apiInstanceSecurityStatus = apiInstanceSecurityStatus;
exports.apiInstanceDeploymentPlan = apiInstanceDeploymentPlan;
exports.apiTerminalRemoteUx = apiTerminalRemoteUx;
exports.apiSyncOutbox = apiSyncOutbox;
exports.apiSyncApply = apiSyncApply;
exports.apiSyncPurge = apiSyncPurge;
exports.apiSyncResync = apiSyncResync;
exports.apiSyncOutboxAck = apiSyncOutboxAck;
exports.apiInstanceMigrateExport = apiInstanceMigrateExport;
exports.apiInstanceMigrateImport = apiInstanceMigrateImport;
exports.apiInstanceSessionExportPack = apiInstanceSessionExportPack;
exports.apiInstanceSessionImportPack = apiInstanceSessionImportPack;
exports.apiSyncHandoff = apiSyncHandoff;
exports._startupTaskCreatePayload = _startupTaskCreatePayload;
exports.apiSessionPark = apiSessionPark;
exports.apiSessionPin = apiSessionPin;
exports.apiSessionWake = apiSessionWake;
exports.apiSessionRevive = apiSessionRevive;
