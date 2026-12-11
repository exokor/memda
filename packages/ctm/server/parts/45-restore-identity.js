const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const authorizeWs = require('./11-authorize-ws');
const recordLifecycle = require('./26-record-lifecycle');
const stateSync = require('./27-state-sync');
const terminalTail = require('./28-terminal-tail');
const cachedSnapshot = require('./35-cached-snapshot');
const imageDelivery = require('./36-image-delivery');
const deferredInputGeneration = require('../../lib/deferred-input-generation');
const _RESTORE_IDENTITY_CACHE_TTL_MS = 30000;

 // stale-cache safety valve

function _restoreIdentityCacheFresh() {
  return !!S._restoreIdentityCache
    && S._restoreIdentityCache.entries
    && (Date.now() - S._restoreIdentityCache.builtAt) < _RESTORE_IDENTITY_CACHE_TTL_MS;
}

// Look up a precomputed restore entry by id, but ONLY on the restore pass and
// only while the cache is fresh. Returns undefined on any miss so the caller
// falls back to the live synchronous read (never authoritative).
function _restoreIdentityCacheGet(id, isRestore) {
  if (!isRestore) return undefined;
  if (!_restoreIdentityCacheFresh()) return undefined;
  const key = String(id || '').trim();
  if (!key) return undefined;
  return S._restoreIdentityCache.entries.get(key);
}

// Best-effort, SYNCHRONOUS transcript-size hint for the drain's within-batch
// size-ascending ordering (see drainDeferredInBatches' getTranscriptSize dep). Reads the
// SAME prebuilt restore-identity cache the auto-resume pass already awaits before
// draining (_prebuildRestoreIdentityCache) — never a live fs stat on the main loop. A
// cache miss (cold cache, unresolved identity) returns 0, which just falls back to the
// batch window's existing MRU/priority order for that id — never blocks, never throws.
function _deferredResumeTranscriptSizeHint(id) {
  if (!_restoreIdentityCacheFresh()) return 0;
  const key = String(id || '').trim();
  if (!key) return 0;
  const entry = S._restoreIdentityCache.entries.get(key);
  return Number(entry?.resolved?.file_size || 0);
}

// Build the cache ONCE for a set of restore ids. Runs the batched read on the
// db-owner worker (off the main thread); a missing worker leaves the cache empty.
async function _prebuildRestoreIdentityCache(sessionIds) {
  const ids = [];
  const seen = new Set();
  for (const raw of (Array.isArray(sessionIds) ? sessionIds : [])) {
    const id = String(raw || '').trim();
    if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
  }
  if (!ids.length) { S._restoreIdentityCache = null; return null; }
  let entriesObj = {};
  try {
    for (let offset = 0; offset < ids.length; offset += 64) {
      const result = await runCtm._runCtmDbWorkerOp(
        'batchRestoreIdentities',
        { sessionIds: ids.slice(offset, offset + 64) },
        { timeoutMs: 15 * 1000 },
      );
      Object.assign(entriesObj, (result && result.entries) || {});
    }
  } catch (err) {
    console.error('[restore-identity-cache] prebuild deferred:', err.message);
    S._restoreIdentityCache = null;
    return null;
  }
  const entries = new Map();
  for (const id of Object.keys(entriesObj)) entries.set(id, entriesObj[id]);
  S._restoreIdentityCache = { builtAt: Date.now(), entries };
  console.log(`  Prebuilt restore identity cache: ${entries.size} session(s).`);
  return S._restoreIdentityCache;
}
function _boundedNumber(value, fallback, min, max = Infinity) {
  const n = Number(value);
  const resolved = Number.isFinite(n) ? n : fallback;
  return Math.max(min, Math.min(max, resolved));
}

// Flush one session's pending archive rows before neutral restored-scrollback
// hydration or mirror shutdown reads the archive. This is a bounded worker RPC:
// failure or timeout is non-fatal and leaves callers to use rows already on disk.
function _flushSessionArchiveForTopup(sessionId, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const requestId = `archive-flush-${String(sessionId).slice(0, 8)}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timer = setTimeout(() => {
      S.headlessWorker.off('message', onMessage);
      resolve({ flushed: false, timedOut: true });
    }, timeoutMs);
    timer.unref?.();
    const onMessage = (response) => {
      if (!response || response.type !== 'archive-flushed'
          || response.sessionId !== sessionId || response.requestId !== requestId) return;
      clearTimeout(timer);
      S.headlessWorker.off('message', onMessage);
      resolve({ flushed: true });
    };
    S.headlessWorker.on('message', onMessage);
    try {
      S.headlessWorker.postMessage({ type: 'flush-archive', sessionId, requestId });
    } catch {
      clearTimeout(timer);
      S.headlessWorker.off('message', onMessage);
      resolve({ flushed: false, error: 'postMessage failed' });
    }
  });
}

// Apply the interim bootstrap-scrollback cache fields onto a session.
// `cacheSnapshot` is the tail-truncated string stored as the interim cache;
// `scrollData` is the full (untruncated) string fed to background hydration.
// Centralized so the worker path and the synchronous fallback path set the
// EXACT same fields/flags that snapshot-restore-on-activation relies on.
function _applyRestoreScrollbackCacheFields(session, cacheSnapshot) {
  if (!session || !cacheSnapshot) return;
  if (!cachedSnapshot._admitTerminalSnapshot(session, cacheSnapshot, { protected: true })) return;
  session._cachedSnapshot = cacheSnapshot;
  // This bootstrap cache is raw PTY scrollback, not a serialized fixed-size
  // terminal grid. Leave dimensions unset so the client can paint it at the
  // current browser size while a proper serialized cache is prepared.
  session._cachedSnapshotCols = 0;
  session._cachedSnapshotRows = 0;
  session._cachedSnapshotScrollbackRows = null;
  session._cachedSnapshotInterim = true;
  // Interim cache is treated as dirty so the snapshot/attach handlers never
  // short-circuit on it. Snapshot/attach will request a fresh serialize once
  // background hydration reaches the headless terminal.
  session._cachedSnapshotDirty = true;
  // Raw bootstrap scrollback, never composed — see the comment on
  // _cacheSerializedSnapshot's fields.
  session._cachedSnapshotComposed = false;
  session._cachedSnapshotDurableSeed = false;
  session._cachedSnapshotFrameOwnedViewport = false;
  session._cachedSnapshotDisplayMode = '';
}

// Synchronous fallback: load + join + regex + truncate on the MAIN thread.
// Only used when the DB-owner worker is disabled (CTM_DB_OWNER_WORKER=0).
// Restore a session's terminal repaint from its snapshot FILE (the new model).
// Reads the per-session snapshot blob, validates it belongs to the session being
// restored (identity guard), hydrates it into the headless xterm (the serialized
// blob is the client-native format — feeding it reconstitutes the visual state),
// then deletes the file (consumed; the ~30s job re-creates it while the session
// lives). Synchronous file read; the hydration itself yields off the loop.
function _restoreScrollbackFromSnapshotFile(sessionId, priority = 1000) {
  if (!sessionId) return 0;
  const session = S.sessions.get(sessionId);
  if (!session) return 0;
  const cur = session._claudeSessionId || session._providerResumeId || '';
  const rec = _readScrollbackSnapshotForRestore(sessionId, cur, 'restore-hydration');
  if (!rec || !rec.data) return 0;
  if (session._restoredHeadlessFromSnapshotAtSpawn) {
    stateSync._stateSyncReleaseRestoreFrameHold(sessionId, 'restore-spawn-seed-ready');
    return rec.data.length;
  }
  // The session object (unlike its PTY) survives a park/deferred cycle, so a
  // PRIOR activation may already have fully re-fed + re-serialized this exact scrollback into
  // session._cachedSnapshot. If no PTY byte and no terminal-lifecycle change has happened since
  // that cache was written (_snapshotOutputMarker unchanged) and it isn't the raw-bootstrap
  // interim/dirty cache, re-feeding the ~768KB snapshot into a fresh headless mirror and
  // re-serializing it would reproduce byte-identical state for zero benefit — skip it and let
  // the existing cache keep serving snapshot/attach requests.
  const _replaySkip = S._decideResumeReplaySkip({
    enabled: S.RESUME_REPLAY_DEDUP_ENABLED,
    hasCachedData: !!session._cachedSnapshot,
    cacheDirty: !!session._cachedSnapshotDirty,
    cacheInterim: !!session._cachedSnapshotInterim,
    cachedMarker: session._cachedSnapshotMarker,
    currentMarker: cachedSnapshot._snapshotOutputMarker(session),
  });
  if (_replaySkip.skip) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'restore-scrollback-hydration-skip-cache-fresh', {
      marker: session._cachedSnapshotMarker || '',
      bytes: rec.data.length,
    });
    session._restoreHydrationStatus = 'ready';
    stateSync._stateSyncReleaseRestoreFrameHold(sessionId, 'restore-hydration-cache-fresh-skip');
    return rec.data.length;
  }
  // Feed the serialized blob into the headless xterm to reconstitute the visual
  // state. We intentionally LEAVE the file in place: the session is now active, so
  // the periodic snapshot keeps it current and the next graceful shutdown refreshes
  // it. It is removed on session close (_clearScrollbackOnDbOwner) or by the orphan
  // sweep once the session is gone — i.e. files exist only for live/pending sessions.
  _enqueueRestoredScrollbackHydration(sessionId, rec.data, {
    priority,
    // Forward this snapshot's own recorded seam row
    // (if any) to the probe -- see the sibling call site in handleCreate above.
    recordedSeamRow: Number.isFinite(rec.archiveSeamRow) ? rec.archiveSeamRow : null,
    seedRows: rec.rows,
    // Carry the
    // agent type through the queue so the deferred pump cleans the raw snapshot with the SAME gate
    // the spawn path used (a claude alt-active seed must still lose its stale prefix/picture).
    agentType: session.agentType || S.detectAgentType(session.cmd || ''),
  });
  return rec.data.length;
}

// Offload the per-session 768KB scrollback load + join + strip regex + tail
// truncation to the DB-owner worker thread (its own WAL reader connection).
// The MAIN thread never builds the big string anymore — it only does cheap
// field assignment + enqueues the (already-built) string into the chunked
// hydration feed (which itself yields via setTimeout). Returns a Promise that
// resolves to the loaded chunk count. Callers treat this as fire-and-forget;
// the interim cache + hydration arrive asynchronously.
// Entry point used by the restore/boot paths. Scrollback now restores from a LOCAL
// per-session snapshot file (no DB, no worker, no lock) — so the old worker-op +
// concurrency-gate machinery (which existed to keep the serial DB worker queue
// shallow during a boot storm) is no longer needed. Kept async for call-site compat.
async function _queueRestoredScrollbackForSession(sessionId, priority = 1000) {
  try {
    return _restoreScrollbackFromSnapshotFile(sessionId, priority);
  } catch (e) {
    console.error('[ctm] _queueRestoredScrollbackForSession error:', e.message);
    return 0;
  }
}

function _readScrollbackSnapshotForRestore(sessionId, expectedAgentSessionId = '', source = 'restore') {
  if (!sessionId) return null;
  let rec = null;
  try { rec = getHeadless._getScrollbackStore().read(sessionId); } catch { rec = null; }
  if (!rec || !rec.data) return null;
  const expected = String(expectedAgentSessionId || '');
  // Identity guard: only repaint if the snapshot belongs to this session's agent
  // (guards against a repurposed tab). If either side lacks an id, allow (cosmetic).
  if (rec.agentSessionId && expected && rec.agentSessionId !== expected) {
    try { getHeadless._getScrollbackStore().remove(sessionId); } catch {}
    wsOutbound.recordSessionDiagnostic(sessionId, 'scrollback-snapshot-identity-mismatch', {
      source: source || 'restore',
      expected: expected.slice(0, 8),
      actual: String(rec.agentSessionId || '').slice(0, 8),
    });
    return null;
  }
  return rec;
}

async function _readScrollbackSnapshotForRestoreAsync(sessionId, expectedAgentSessionId = '', source = 'restore') {
  if (!sessionId) return null;
  let rec = null;
  try { rec = await getHeadless._getScrollbackStore().readAsync(sessionId); } catch { rec = null; }
  if (!rec || !rec.data) return null;
  const expected = String(expectedAgentSessionId || '');
  if (rec.agentSessionId && expected && rec.agentSessionId !== expected) {
    try { getHeadless._getScrollbackStore().remove(sessionId); } catch {}
    wsOutbound.recordSessionDiagnostic(sessionId, 'scrollback-snapshot-identity-mismatch', {
      source: source || 'restore',
      expected: expected.slice(0, 8),
      actual: String(rec.agentSessionId || '').slice(0, 8),
    });
    return null;
  }
  return rec;
}

function _durableSnapshotFreshness(session, sessionId, rec, ws) {
  if (!S.CTM_DURABLE_SNAPSHOT_VERSIONED_ENABLED) {
    return {
      serve: true,
      stale: false,
      recompose: false,
      label: '',
      ageMs: 0,
      reason: 'disabled',
      requestClass: 'service',
    };
  }
  return S._durableSnapshotFreshnessDecision({
    rendererVersion: rec?.rendererVersion,
    currentRendererVersion: S.CODEX_HISTORY_EFFECTIVE_RENDERER_VERSION,
    composedAt: Number(rec?.composedAt) || Number(rec?.ts) || 0,
    now: Date.now(),
    maxAgeMs: S.CTM_DURABLE_SNAPSHOT_MAX_AGE_MS,
    hasRowStore: !!S.codexRolloutHistory._codexRowHistoryBase(session, sessionId),
    focused: ws?.focused === sessionId,
  });
}

function _durableSnapshotRenderPromises(session) {
  const requests = [];
  if (session?._codexHistoryRenderInFlight?.promise) {
    requests.push(session._codexHistoryRenderInFlight.promise);
  }
  for (const request of session?._codexHistoryRenderQueue || []) {
    if (request?.promise) requests.push(request.promise);
  }
  return requests;
}

function _scheduleDurableSnapshotRecompose(ws, session, sessionId, rec, freshness, source) {
  if (!freshness?.recompose || !session || session._durableSnapshotRecomposePromise) {
    return session?._durableSnapshotRecomposePromise || null;
  }
  const promise = (async () => {
    const baseResp = {
      // Never feed a stale history+viewport composite back into the renderer.
      // Older records lack viewportData; a clean history-only recompose is safer
      // than stamping legacy renderer garbage as current.
      data: String(rec.viewportData || '\r\n'),
      cols: Number(rec.cols) || Number(session._ptyCols) || 80,
      rows: Number(rec.rows) || Number(session._ptyRows) || 24,
      fp: rec.fp || '',
    };
    let composed = S.codexRolloutHistory._composeCodexRolloutResp(session, sessionId, baseResp, {
      durable: true,
      requestClass: freshness.requestClass,
      staleRecompose: true,
    });
    if (!composed?.codexRolloutComposed) {
      const pending = _durableSnapshotRenderPromises(session);
      if (pending.length > 0) await Promise.allSettled(pending);
      if (S.sessions.get(sessionId) !== session) return false;
      composed = S.codexRolloutHistory._composeCodexRolloutResp(session, sessionId, baseResp, {
        durable: true,
        requestClass: freshness.requestClass,
        staleRecompose: true,
      });
    }
    if (!composed?.codexRolloutComposed || !composed.data) return false;
    const composedAt = Number(composed.composedAt) || Date.now();
    const freshResp = {
      ...composed,
      rendererVersion: S.CODEX_HISTORY_EFFECTIVE_RENDERER_VERSION,
      composedAt,
    };
    cachedSnapshot._cacheSerializedSnapshot(session, freshResp, cachedSnapshot._snapshotOutputMarker(session), {
      allowStaleCache: true,
      source: 'durable-snapshot-recompose',
      reason: freshness.reason,
    });
    await getHeadless._getScrollbackStore().writeAsync(sessionId, {
      data: cachedSnapshot._coalesceSnapshotSynchronizedFrames(freshResp.data),
      cols: freshResp.cols,
      rows: freshResp.rows,
      fp: freshResp.fp,
      agentSessionId: session._claudeSessionId || session._providerResumeId || '',
      ts: Date.now(),
      rendererVersion: S.CODEX_HISTORY_EFFECTIVE_RENDERER_VERSION,
      composedAt,
      viewportData: typeof freshResp._durableViewportData === 'string'
        ? freshResp._durableViewportData
        : String(rec.viewportData || ''),
      // This recompose starts from `baseResp` (built from the EXISTING
      // record's viewportData, not a fresh 'serialized' worker response -- see
      // _composeCodexRolloutResp above), so there is no live archiveNextAbsRow to derive a
      // fresh seam from here; there is also no cheap headless-service API to fetch just
      // the cursor without a genuine serialize (getArchiveCursor() lives worker-side,
      // reached only through the 'serialize' op this recompose deliberately skips).
      // Previously this hardcoded null, which threw away a perfectly valid seam every time
      // a recompose ran -- and recomposes are exactly the kind of frequent, cheap refresh
      // that made most on-disk snapshots carry archiveSeamRow: null. Preserve the
      // INCOMING record's own seam instead: `rec` is the just-read, on-disk snapshot this
      // recompose is refreshing, so its `archiveSeamRow` is still a true claim about row 0
      // (the recompose does not touch the archive or change the mirror's row identity --
      // only the viewport/history text being served). The next real periodic/shutdown
      // snapshot (_snapshotSessionScrollbackToFile) still re-derives it from a genuine
      // serialize, so this is never worse than what was already on disk.
      archiveSeamRow: Number.isFinite(rec?.archiveSeamRow) ? rec.archiveSeamRow : null,
    });
    wsOutbound.recordSessionDiagnostic(sessionId, 'durable-snapshot-recomposed', {
      source: source || 'snapshot',
      reason: freshness.reason,
      requestClass: freshness.requestClass,
      bytes: String(freshResp.data || '').length,
    });
    const lifecycle = String(session._lifecycleState || '');
    const canSwap = session._restoreDeferred === true
      || session._resumeLoading === true
      || lifecycle === 'parked'
      || lifecycle === 'waking';
    if (canSwap && ws?.readyState === 1) {
      wsOutbound._wsSend(ws, JSON.stringify({
        type: 'snapshot',
        id: sessionId,
        data: freshResp.data,
        ptyCols: freshResp.cols,
        ptyRows: freshResp.rows,
        scrollback: S.normalizeSnapshotScrollbackRows(session._snapshotScrollbackRows),
        restoreSource: 'durable-snapshot-recompose',
        restoreReason: freshness.reason,
        cachedSnapshot: true,
        codexRolloutComposed: true,
        rendererVersion: S.CODEX_HISTORY_EFFECTIVE_RENDERER_VERSION,
        composedAt,
      }));
    }
    return true;
  })().catch((error) => {
    wsOutbound.recordSessionDiagnostic(sessionId, 'durable-snapshot-recompose-failed', {
      source: source || 'snapshot',
      reason: freshness.reason,
      error: error.message,
    });
    return false;
  }).finally(() => {
    if (session._durableSnapshotRecomposePromise === promise) {
      session._durableSnapshotRecomposePromise = null;
    }
  });
  session._durableSnapshotRecomposePromise = promise;
  return promise;
}

function _expectedRestoredScrollbackAgentSessionId(session) {
  if (!session) return '';
  // The identity guard (_readScrollbackSnapshotForRestore) compares this against the
  // agentSessionId the WRITE path persisted, which is EXACTLY
  // `session._claudeSessionId || session._providerResumeId || ''`
  // (see _snapshotSessionScrollbackToFile). The expected id MUST be derived the same way.
  //
  // The old codex fallback returned the CTM session id when _providerResumeId was empty —
  // but the write path NEVER stores the CTM session id, so for a real codex session (whose
  // seed carries the codex thread id) it fabricated an id that can never
  // match. _providerResumeId is transiently/permanently empty for codex (unset before the
  // thread links; blanked whenever resumeId===agentSessionId, see the _providerResumeId
  // assignment), so the guard false-mismatched and DELETED the valid seed on every restore —
  // stranding the session with no scrollback baseline and forcing an endless recompose loop
  // (repeated scrollback-snapshot-identity-mismatch → remove() → repeated recomposes).
  //
  // Mirror the write instead. When empty, the guard treats an unknown id as "allow
  // (cosmetic)" and serves the seed rather than destroying it; a genuinely different LINKED
  // agent still produces a real id that mismatches and is correctly withheld.
  return session._claudeSessionId || session._providerResumeId || '';
}

function _sendRestoredScrollbackSnapshotFile(ws, session, sessionId, cols, rows, source = 'snapshot', opts = {}) {
  if (!ws || ws.readyState !== 1 || !session || !sessionId) return false;
  const expected = _expectedRestoredScrollbackAgentSessionId(session);
  const rec = _readScrollbackSnapshotForRestore(sessionId, expected, `${source || 'snapshot'}-scrollback-file`);
  if (!rec || !rec.data) return false;
  const data = cachedSnapshot._coalesceSnapshotSynchronizedFrames(rec.data);
  if (terminalTail._serializedSnapshotIsBlank(data)) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'scrollback-file-seed-blank-skip', {
      source: source || 'snapshot',
      bytes: String(data || '').length,
    });
    return false;
  }
  if (cachedSnapshot._isCodexTranscriptPagerSnapshot(session, data)) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'scrollback-file-seed-pager-skip', {
      source: source || 'snapshot',
      bytes: String(data || '').length,
    });
    return false;
  }
  const recCols = Number(rec.cols) || 0;
  const recRows = Number(rec.rows) || 0;
  const reqCols = Number(cols) || 0;
  const reqRows = Number(rows) || 0;
  if (opts.requireDimsMatch && (
    (recCols > 0 && reqCols > 0 && recCols !== reqCols) ||
    (recRows > 0 && reqRows > 0 && recRows !== reqRows)
  )) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'scrollback-file-seed-dims-skip', {
      source: source || 'snapshot',
      recCols,
      recRows,
      reqCols,
      reqRows,
    });
    return false;
  }
  // A durable file persisted before the rollout-compose upgrade (or by a path that never
  // composes) is raw claude/codex bytes. When rollout history is active for this session, a
  // raw file that nets into the alt screen would poison the client the same way a stale
  // cached snapshot does (see cachedSnapshotServeDecision above) — withhold it and let the
  // caller fall through to a fresh composed serialize instead of seeding a dead end.
  const seedDecision = S._durableScrollbackSeedDecision({
    rolloutHistoryActive: S.codexRolloutHistory._codexRolloutHistoryActive(session, sessionId),
    data: rec.data,
  });
  if (!seedDecision.send) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'rollout-raw-alt-scrollback-file-skip', {
      source: source || 'snapshot',
      bytes: String(rec.data || '').length,
    });
    return false;
  }
  const freshness = _durableSnapshotFreshness(session, sessionId, rec, ws);
  const scrollbackRows = S.normalizeSnapshotScrollbackRows(opts.scrollbackRows ?? session._snapshotScrollbackRows);
  wsOutbound._wsSend(ws, JSON.stringify({
    type: 'snapshot',
    id: sessionId,
    data,
    ptyCols: recCols || reqCols || 0,
    ptyRows: recRows || reqRows || 0,
    scrollback: scrollbackRows,
    clientRestoreSeq: opts.clientRestoreSeq,
    restoreSource: source || 'snapshot',
    restoreReason: opts.restoreReason || 'scrollback-file-seed',
    scrollbackFileSeed: true,
    fp: rec.fp,
    codexRolloutComposed: seedDecision.composed || undefined,
    rendererVersion: rec.rendererVersion || undefined,
    composedAt: Number(rec.composedAt) || Number(rec.ts) || undefined,
    snapshotAgeLabel: freshness.label || undefined,
  }));
  wsOutbound.recordSessionDiagnostic(sessionId, 'scrollback-file-seed-send', {
    source: source || 'snapshot',
    cols: recCols || reqCols || 0,
    rows: recRows || reqRows || 0,
    bytes: String(data || '').length,
    scrollback: scrollbackRows,
    composed: seedDecision.composed || false,
    stale: freshness.stale || false,
    staleReason: freshness.stale ? freshness.reason : undefined,
  });
  if (freshness.recompose) {
    setImmediate(() => _scheduleDurableSnapshotRecompose(
      ws,
      session,
      sessionId,
      rec,
      freshness,
      source,
    ));
  }
  return true;
}

function _resolveRestoredHeadlessRequestGrid(session, msg = {}, source = 'snapshot', opts = {}) {
  if (S.CTM_SNAPSHOT_PTY_GRID_ENABLED
      && Number(session?._ptyCols) > 0
      && Number(session?._ptyRows) > 0) {
    return {
      cols: Number(session._ptyCols),
      rows: Number(session._ptyRows),
      requested: {
        cols: Number(msg.cols) || 0,
        rows: Number(msg.rows) || 0,
      },
      overridden: Number(msg.cols) !== Number(session._ptyCols)
        || Number(msg.rows) !== Number(session._ptyRows),
      source: 'pty-grid-v2',
    };
  }
  const grid = S.resolveRestoredHeadlessRequestGrid({
    requestedCols: msg.cols,
    requestedRows: msg.rows,
    terminalDimsMeasured: msg.terminalDimsMeasured === true,
    prewarm: !!msg.prewarm || !!opts.prewarm,
    hasRestoredHeadlessSeed: !!session?._restoredHeadlessFromSnapshotAtSpawn,
    authoritativeCols: session?._restoredHeadlessSnapshotCols,
    authoritativeRows: session?._restoredHeadlessSnapshotRows,
    fallbackCols: session?._ptyCols,
    fallbackRows: session?._ptyRows,
  });
  if (grid.overridden && session?.id) {
    wsOutbound.recordSessionDiagnostic(session.id, 'restored-headless-grid-authority', {
      source: source || msg.type || 'snapshot',
      requestedCols: grid.requested?.cols || 0,
      requestedRows: grid.requested?.rows || 0,
      cols: grid.cols,
      rows: grid.rows,
      measured: msg.terminalDimsMeasured === true,
      prewarm: !!msg.prewarm || !!opts.prewarm,
      reason: grid.source || '',
    });
  }
  return grid;
}

// After a serialize that resized the mirror to a client/seed grid, return the mirror to the
// authoritative PTY grid (same rule as handleReflow/handleReconcile): while the mirror sits at
// foreign rows, the TUI's scroll-at-believed-bottom-row misses the mirror's real bottom and bakes
// interleaved ghost rows INTO the mirror content. Post FIFO after the serialize request so the
// serialize itself still runs at the requested grid. A restored session's attach can serialize at
// the seed's grid while the PTY re-spawns at a different one — the mirror then sits at the wrong
// grid for the whole Codex resume repaint and the ghost rows land permanently in mirror scrollback.
// Fenced viewers are no longer serialized
// at their own grid; the only remaining foreign-grid serialize is a measured secondary in legacy
// CTM_SNAPSHOT_PTY_GRID=0 mode.
function _restoreMirrorToPtyGridAfterSerialize(session, sessionId, grid, source) {
  if (!session || !grid) return false;
  const ptyCols = Number(session._ptyCols) || 0;
  const ptyRows = Number(session._ptyRows) || 0;
  const gridCols = Number(grid.cols) || 0;
  const gridRows = Number(grid.rows) || 0;
  if (!(ptyCols > 0 && ptyRows > 0 && gridCols > 0 && gridRows > 0)) return false;
  if (ptyCols === gridCols && ptyRows === gridRows) return false;
  try {
    S.headlessWorker.postMessage({ type: 'resize', sessionId, cols: ptyCols, rows: ptyRows });
  } catch {
    return false;
  }
  wsOutbound.recordSessionDiagnostic(sessionId, 'mirror-restored-pty-grid', {
    source: source || '', cols: gridCols, rows: gridRows, ptyCols, ptyRows,
  });
  return true;
}


function _markRestoredHeadlessSeedApplied(session, rec) {
  // A PREPARED
  // seed is an APPLIED seed even when the claude clean strips it to the empty string. Only a MISSING
  // payload (null/undefined) means "no seed"; '' still sets the flag (and caches nothing, below), so
  // the deferred queue path's own guard fires and the raw stale snapshot is never re-fed.
  const seedData = rec?.data == null ? null : String(rec.data);
  if (!session?.id || seedData === null) return false;
  // Restore-seed dims consistency: rec.cols/rec.rows are the PERSISTED snapshot's dims, but
  // resolveRestoreSpawnGrid (lib/restore-terminal-dims.js) prefers a MEASURED client request over
  // the seed — so by the time we get here the PTY (session._ptyCols/_ptyRows, already set) can
  // legitimately disagree with the seed by a row or two. Tracking the seed's OWN dims as
  // "authoritative" made every downstream consumer (resolveRestoredHeadlessRequestGrid, the
  // deferred-resize skip guard, the mirror-vs-PTY reconciler) believe the mirror was at a
  // different row count than the PTY/headless were actually spawned at — a permanent
  // disagreement that turned a single fit resize into an indefinitely-held flap.
  // Align the TRACKED dims to the PTY's actual spawn grid; the seed BYTES are left untouched
  // (re-rendering them is out of scope — a one-row-tall content mismatch is cosmetic, an
  // indefinitely stuck resize is not).
  const seedCols = Number(rec.cols) || 0;
  const seedRows = Number(rec.rows) || 0;
  const effective = S.resolveRestoreSeedEffectiveGrid({
    seedCols, seedRows,
    ptyCols: session._ptyCols, ptyRows: session._ptyRows,
  });
  const effectiveCols = effective.cols || seedCols;
  const effectiveRows = effective.rows || seedRows;
  if (effective.mismatch) {
    wsOutbound.recordSessionDiagnostic(session.id, 'restore-seed-dims-mismatch', {
      seedCols, seedRows, ptyCols: Number(session._ptyCols) || 0, ptyRows: Number(session._ptyRows) || 0,
    });
  }
  session._restoredHeadlessFromSnapshotAtSpawn = true;
  session._restoredHeadlessSnapshotBytes = seedData.length;
  session._restoredHeadlessSnapshotCols = effectiveCols;
  session._restoredHeadlessSnapshotRows = effectiveRows;
  session._restoreHydrationStatus = 'ready';
  // An empty seed must never be cached. _cacheSerializedSnapshot already refuses falsy data and
  // stores nothing, but gate it explicitly so no reader can ever serve '' as a restored frame.
  if (seedData) {
    cachedSnapshot._cacheSerializedSnapshot(session, {
      data: seedData,
      cols: effectiveCols,
      rows: effectiveRows,
      fp: rec.fp,
      scrollback: null,
    }, cachedSnapshot._snapshotOutputMarker(session), {
      restoreSource: 'restore-spawn-seed',
      reason: 'restore-spawn-seed',
      durableSeed: true,
    });
  } else {
    // An empty seed IS the restored screen (a claude clean keeps nothing): drop the dead process's
    // cached snapshot so no attach/bootstrap serves its stale history before the next serialize.
    cachedSnapshot._clearCachedSnapshot(session, 'restore-spawn-seed-empty-cache-cleared');
  }
  wsOutbound.recordSessionDiagnostic(session.id, 'restore-spawn-seed-applied', {
    cols: effectiveCols,
    rows: effectiveRows,
    seedCols,
    seedRows,
    bytes: seedData.length,
    suppressReplay: !!session._restoreReplayHeadlessSuppressed,
    styledSeed: S._serializedSnapshotHasStyleAttrs(seedData),
  });
  // Hold client frame delivery until the resume repaint settles, then release with a keyframe. The
  // mirror ingests the repaint regardless; the hold only stops the browser seeing the seed→repaint
  // transition. The settle timer is re-armed by each output chunk (PTY path) and capped so it always
  // releases — even if the agent keeps streaming or never paints.
  stateSync._stateSyncHoldRestoreFrames(session.id, 'restore-spawn-seed');
  stateSync._scheduleStateSyncRestoreHoldRelease(session, 'restore-spawn-repaint-settled');
  return true;
}

function _releaseRestoreReplayHeadlessSuppression(session, sessionId, reason = 'release') {
  if (!session?._restoreReplayHeadlessSuppressed) return false;
  try {
    S.headlessWorker.postMessage({ type: 'release-pty-headless-feed', sessionId: sessionId || session.id });
  } catch (error) {
    wsOutbound._reportWorkerIpc('release-pty-headless-feed', error, sessionId || session.id);
    return false;
  }
  session._restoreReplayHeadlessSuppressed = false;
  wsOutbound.recordSessionDiagnostic(sessionId || session.id || '', 'restore-replay-headless-suppression-released', {
    reason: reason || 'release',
    suppressedBytes: Number(session._restoreReplaySuppressedBytes || 0),
  });
  return true;
}

async function _releaseRestoreReplayHeadlessSuppressionWithRetry(
  session,
  sessionId,
  reason = 'release',
  options = {},
) {
  if (!session?._restoreReplayHeadlessSuppressed) return true;
  const attempts = Math.max(1, Math.min(5, Number(options.attempts) || 3));
  const delayMs = Math.max(0, Math.min(250, Number(options.delayMs) || 25));
  const release = typeof options.release === 'function'
    ? options.release
    : _releaseRestoreReplayHeadlessSuppression;
  const sleep = typeof options.sleep === 'function'
    ? options.sleep
    : ms => new Promise(resolve => setTimeout(resolve, ms));
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await release(session, sessionId, reason)) return true;
    if (attempt + 1 < attempts && delayMs > 0) await sleep(delayMs);
  }
  return false;
}

function _queueRestoreReplaySuppressedInput(session, data, metadata = {}) {
  if (!session) return;
  if (!Array.isArray(session._restoreSuppressionPendingInputs)) {
    session._restoreSuppressionPendingInputs = [];
  }
  session._restoreSuppressionPendingInputs.push({ data: String(data ?? ''), ...(metadata || {}) });
}

function _clearRestoreSuppressionInputBackstop(session) {
  if (!session?._restoreSuppressionInputBackstopTimer) return;
  clearTimeout(session._restoreSuppressionInputBackstopTimer);
  session._restoreSuppressionInputBackstopTimer = null;
}

function _armRestoreSuppressionInputBackstop(session, sessionId, options = {}) {
  if (!session || session._restoreSuppressionInputBackstopTimer) return;
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
  const releaseWithRetry = typeof options.releaseWithRetry === 'function'
    ? options.releaseWithRetry
    : _releaseRestoreReplayHeadlessSuppressionWithRetry;
  const write = typeof options.write === 'function'
    ? options.write
    : data => recordLifecycle._writeLifecyclePty(session, data, 'restore-suppression-backstop');
  const report = typeof options.report === 'function'
    ? options.report
    : (type, detail) => wsOutbound.recordSessionDiagnostic(sessionId, type, detail);
  session._restoreSuppressionInputBackstopTimer = setTimer(async () => {
    session._restoreSuppressionInputBackstopTimer = null;
    const pending = Array.isArray(session._restoreSuppressionPendingInputs)
      ? session._restoreSuppressionPendingInputs.splice(0)
      : [];
    if (!pending.length) return;
    let released = false;
    try {
      released = await releaseWithRetry(session, sessionId, 'input-backstop');
    } catch (error) {
      report('restore-suppression-input-backstop-release-failed', {
        error: String(error?.message || error).slice(0, 240),
      });
    }
    const resumePolicy = S.resumePolicyForAttempt(session._resumeAttemptState);
    let refusedForReadiness = 0;
    report('restore-suppression-input-backstop', {
      released,
      count: pending.length,
      delayMs: 2000,
    });
    const refusedEntries = [];
    for (const value of pending) {
      const entry = value && typeof value === 'object'
        ? { ...value, data: String(value.data || '') }
        : { data: String(value || '') };
      const gate = S.evaluateResumeGateInput(entry.data, {
        channel: resumePolicy.inputChannel,
        digits: imageDelivery._resumePromptNavigationDigits(session._resumeAttemptState),
      });
      if (S.INPUT_READY_GATE_ENABLED && gate.action === 'hold') {
        refusedEntries.push(entry);
        refusedForReadiness += 1;
      } else if (gate.action === 'deliver') {
        write(gate.data);
      }
    }
    // This backstop used to discard held bytes with no message at all -- every
    // refusal now reaches the sender, broadcast to every socket on the session (the WS that queued
    // it may since have closed or reconnected).
    if (refusedEntries.length) imageDelivery._dropDeferredRuntimeInputs(session, refusedEntries, 'session_resume_not_ready');
    if (refusedForReadiness > 0) {
      report('restore-suppression-input-refused-for-readiness', {
        count: refusedForReadiness,
        generation: Number(session._launchPlanGeneration || 0),
      });
    }
  }, 2000);
  session._restoreSuppressionInputBackstopTimer?.unref?.();
}

function _prepareRestoreReplaySuppressionForInput(session, sessionId, inputData, options = {}) {
  const isTerminalTargetCurrent = typeof options.isTerminalTargetCurrent === 'function'
    ? options.isTerminalTargetCurrent
    : null;
  const isTerminalAttemptCurrent = typeof options.isTerminalAttemptCurrent === 'function'
    ? options.isTerminalAttemptCurrent
    : null;
  const isExecutionCurrent = () => S.remoteTerminalTarget.isTerminalExecutionCurrent(
    isTerminalTargetCurrent, isTerminalAttemptCurrent,
  );
  if (!isExecutionCurrent()) return authorizeWs._staticInputLaneResult(false);
  if (!session?._restoreReplayHeadlessSuppressed
      && !session?._restoreSuppressionPendingInputs?.length) return authorizeWs._staticInputLaneResult(true);
  return (async () => {
  const releaseWithRetry = typeof options.releaseWithRetry === 'function'
    ? options.releaseWithRetry
    : _releaseRestoreReplayHeadlessSuppressionWithRetry;
  const queueInput = typeof options.queueInput === 'function'
    ? options.queueInput
    : _queueRestoreReplaySuppressedInput;
  const write = typeof options.write === 'function'
    ? options.write
    : data => recordLifecycle._writeLifecyclePty(session, data, 'restore-suppressed-input');
  const guardedWrite = S.remoteTerminalTarget.guardTargetWrite(isTerminalTargetCurrent, write);
  const released = await releaseWithRetry(session, sessionId, 'terminal-input');
  if (!isExecutionCurrent()) return false;
  if (!released) {
    queueInput(session, inputData, options.metadata);
    if (!isExecutionCurrent()) return false;
    const armBackstop = typeof options.armBackstop === 'function'
      ? options.armBackstop
      : _armRestoreSuppressionInputBackstop;
    armBackstop(session, sessionId, { releaseWithRetry, write: guardedWrite });
    return false;
  }
  _clearRestoreSuppressionInputBackstop(session);
  if (!isExecutionCurrent()) return false;
  const pending = Array.isArray(session._restoreSuppressionPendingInputs)
    ? session._restoreSuppressionPendingInputs.splice(0)
    : [];
  for (const value of pending) {
    if (!isExecutionCurrent()) return false;
    guardedWrite(value && typeof value === 'object' ? String(value.data || '') : String(value || ''));
  }
  return isExecutionCurrent();
  })();
}

// Bytes typed while a session is a
// `_restoreDeferred` placeholder are QUEUED on the placeholder by lib/terminal-input-prepared.js
// `_wakeDeferredOnInput` (arrival order, generation-tagged via lib/deferred-input-generation -- the
// same queue parking uses) instead of being answered `session_resume_not_ready` and thrown away. The
// two functions below are the other two thirds of that contract, both driven from
// server/parts/55-set-deferred.js:
//   * `_flushDeferredRestoreInputs` runs at the ONE point a deferred restore owns a live PTY
//     (`restored._deferredInputGeneration = inputGeneration;`) and writes each queued entry ONCE, in
//     order, through the same lifecycle write surface the live path uses. It re-applies the session's
//     own input-readiness gate (`S.evaluateResumeGateInput`), exactly as the live handler does: what
//     the gate will not admit is REFUSED here with the relayInput echo, never written.
//   * `_refuseDeferredRestoreInputs` runs when the restore itself fails, or when the queued bytes
//     belong to a launch generation the live session does not own: a queued run that can never be
//     typed is refused with `session_resume_not_ready` (+ the relayInput echo from
//     lib/prompt-submission-contract.js), so the hub's ledger and the strip report it honestly.
// No new timer, sleep or retry loop lives here -- the flush is the restore's own live-PTY point and the
// refusal is its own failure point.
const DEFERRED_RESTORE_QUEUE_REASON = 'session_resume_not_ready';

function _flushDeferredRestoreInputs(placeholder, target, generation) {
  if (!placeholder) return 0;
  const queued = deferredInputGeneration.drainDeferredInputs(placeholder._deferredRestoreInputQueue, generation);
  placeholder._deferredRestoreInputQueue = [];
  if (!queued.entries.length && !queued.stale.length) return 0;
  // A generation the restored session does not own can never be typed into it (a superseded attempt):
  // refuse it, with the same closed-vocabulary reason a restore failure uses, rather than leaving it in
  // a queue nothing will ever drain. (A distinct token would need a REFUSAL_REASONS entry in
  // server/init/11.js, which this change does not own; reuse keeps the hub's ledger honest either way.)
  if (queued.stale.length) {
    imageDelivery._dropDeferredRuntimeInputs(target || placeholder, queued.stale, 'session_resume_not_ready');
  }
  if (!queued.entries.length) return 0;
  const attemptState = (target && target._resumeAttemptState) || placeholder._resumeAttemptState;
  const resumePolicy = S.resumePolicyForAttempt(attemptState);
  const gateEnabled = S.INPUT_READY_GATE_ENABLED
    && ['prompt-navigation', 'blocked'].includes(resumePolicy.inputChannel);
  const deliver = [];
  const refused = [];
  for (const entry of queued.entries) {
    if (!gateEnabled) { deliver.push(entry); continue; }
    const gate = S.evaluateResumeGateInput(entry.data, {
      channel: resumePolicy.inputChannel,
      digits: imageDelivery._resumePromptNavigationDigits(attemptState),
    });
    if (gate.action === 'deliver') deliver.push({ ...entry, data: gate.data });
    else refused.push(entry); // 'hold'/'drop': the gate will not admit these bytes -- refuse, never write
  }
  // `posted` is the ONE honest signal this server has --
  // `_writeLifecyclePty` returns `{posted:false}` when there is no live PTY, and a posted frame is
  // either written or answered by the host's own failed input-ack. An entry the write surface did not
  // post was NOT delivered, so it is refused (never promoted as if it had been).
  const posted = [];
  const notPosted = [];
  for (const entry of deliver) {
    const result = recordLifecycle._writeLifecyclePty(target, entry.data, 'restore-queued-input');
    if (result && result.posted === true) posted.push(entry);
    else notPosted.push(entry);
  }
  if (posted.length) imageDelivery._promoteDeferredRuntimeInputs(target, posted, 'deferred_restore_flush');
  if (notPosted.length) imageDelivery._dropDeferredRuntimeInputs(target, notPosted, 'session_resume_not_ready');
  if (refused.length) imageDelivery._dropDeferredRuntimeInputs(target, refused, 'session_resume_not_ready');
  return posted.length;
}

function _refuseDeferredRestoreInputs(placeholder, target, reason = DEFERRED_RESTORE_QUEUE_REASON) {
  if (!placeholder) return 0;
  const pending = Array.isArray(placeholder._deferredRestoreInputQueue)
    ? placeholder._deferredRestoreInputQueue.splice(0)
    : [];
  if (!pending.length) return 0;
  imageDelivery._dropDeferredRuntimeInputs(target || placeholder, pending, reason);
  return pending.length;
}

function _scheduleRestoreHydrationPump(delayMs = 0) {
  if (S._restoreHydrationTimer || S._restoreHydrationActive) return;
  S._restoreHydrationTimer = setTimeout(() => {
    S._restoreHydrationTimer = null;
    _pumpRestoredScrollbackHydration();
  }, Math.max(0, Number(delayMs) || 0));
  if (S._restoreHydrationTimer && typeof S._restoreHydrationTimer.unref === 'function') {
    S._restoreHydrationTimer.unref();
  }
}

// A restore activation calls
// TWO enqueue sites for the SAME session -- handleCreate's restore-spawn-seed-async
// (server.js ~44617) AND _restoreScrollbackFromSnapshotFile (~59507) -- and this function
// had no already-queued/hydrating guard, so both fire back-to-back and the session
// hydrates its own scrollback TWICE. The cache-fresh skip inside
// _restoreScrollbackFromSnapshotFile only catches a SECOND CALL once the first hydration
// has already completed and re-serialized; two enqueues racing back-to-back both land
// before that cache exists, so it never fires.
//
// This was cosmetic before: both replays were unconditionally suppressed, so the second
// feed just duplicated mirror content up to the cap -- a visual-only risk, never touched
// the archive. The ALIGNED path makes this an ARCHIVE-CORRUPTION vector instead: the
// FIRST replay archives its overflow correctly (unsuppressed capture); the SECOND
// replay then re-feeds the identical rows and its own unsuppressed trims re-archive
// already-archived content under FRESH absolute indices -- duplicate rows at wrong indices
// in the durable archive, permanently. This guard is therefore load-bearing correctness,
// not a perf optimization: skip the enqueue entirely, at the single funnel both call sites
// already go through, rather than trying to fix up either call site individually (a second
// or third future caller would just reopen the same hole).
function _enqueueRestoredScrollbackHydration(sessionId, scrollData, opts = {}) {
  if (!sessionId || !scrollData) return;
  const session = S.sessions.get(sessionId);
  const alreadyQueuedStatus = session
    && (session._restoreHydrationStatus === 'queued' || session._restoreHydrationStatus === 'hydrating');
  const alreadyInQueue = S._restoreHydrationQueue.some((item) => item.sessionId === sessionId);
  if (alreadyQueuedStatus || alreadyInQueue) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'restore-hydration-duplicate-skip', {
      status: session ? session._restoreHydrationStatus : null,
      reason: opts.reason || '',
    });
    return;
  }
  if (session) {
    session._restoreHydrationStatus = 'queued';
    stateSync._stateSyncHoldRestoreFrames(sessionId, opts.reason || 'restore-hydration');
  }
  S._restoreHydrationQueue.push({
    sessionId,
    scrollData,
    order: S._restoreHydrationSeq++,
    priority: Number.isFinite(Number(opts.priority)) ? Number(opts.priority) : 1000,
    // The durable snapshot's own recorded
    // archiveSeamRow, carried from the caller's `rec`/`restoreSeedSnapshot` through to
    // _probeHydrationAlignment. null for legacy files / clear-suppressed serializes that
    // never had one -- the probe falls back to its text-only scan in that case.
    recordedSeamRow: Number.isFinite(Number(opts.recordedSeamRow)) ? Number(opts.recordedSeamRow) : null,
    seedRows: opts.seedRows, // the snapshot's own rows; absent -> alt enters dropped, never guessed
    // The
    // agent type the caller used, stored on the item so the pump can hand it to the feed.
    agentType: opts.agentType || null,
  });
  S._restoreHydrationQueue.sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
  _scheduleRestoreHydrationPump(0);
}

function _pumpRestoredScrollbackHydration() {
  if (S._restoreHydrationActive) return;
  const item = S._restoreHydrationQueue.shift();
  if (!item) return;
  const session = S.sessions.get(item.sessionId);
  if (!session) {
    _scheduleRestoreHydrationPump(S.RESTORE_SCROLLBACK_SESSION_GAP_MS);
    return;
  }
  session._restoreHydrationStatus = 'hydrating';
  S._restoreHydrationActive = true;
  S._hydrateRestoredScrollbackInBackground(item.sessionId, item.scrollData, {
    recordedSeamRow: item.recordedSeamRow,
    seedRows: item.seedRows,
    // The
    // queue path must clean with the same agent gate as the spawn path, or a claude alt-active
    // snapshot re-feeds its stale normal prefix + dead picture under dropNormalUnderAlt:false.
    agentType: item.agentType,
    onDone: (status) => {
      const latest = S.sessions.get(item.sessionId);
      if (latest) latest._restoreHydrationStatus = status === 'serialized' ? 'ready' : status;
      stateSync._stateSyncReleaseRestoreFrameHold(item.sessionId, status || 'restore-hydration-done');
      S._restoreHydrationActive = false;
      _scheduleRestoreHydrationPump(S.RESTORE_SCROLLBACK_SESSION_GAP_MS);
    },
  });
}
exports._restoreIdentityCacheFresh = _restoreIdentityCacheFresh;
exports._restoreIdentityCacheGet = _restoreIdentityCacheGet;
exports._deferredResumeTranscriptSizeHint = _deferredResumeTranscriptSizeHint;
exports._prebuildRestoreIdentityCache = _prebuildRestoreIdentityCache;
exports._boundedNumber = _boundedNumber;
exports._flushSessionArchiveForTopup = _flushSessionArchiveForTopup;
exports._applyRestoreScrollbackCacheFields = _applyRestoreScrollbackCacheFields;
exports._restoreScrollbackFromSnapshotFile = _restoreScrollbackFromSnapshotFile;
exports._queueRestoredScrollbackForSession = _queueRestoredScrollbackForSession;
exports._readScrollbackSnapshotForRestore = _readScrollbackSnapshotForRestore;
exports._readScrollbackSnapshotForRestoreAsync = _readScrollbackSnapshotForRestoreAsync;
exports._durableSnapshotFreshness = _durableSnapshotFreshness;
exports._durableSnapshotRenderPromises = _durableSnapshotRenderPromises;
exports._scheduleDurableSnapshotRecompose = _scheduleDurableSnapshotRecompose;
exports._expectedRestoredScrollbackAgentSessionId = _expectedRestoredScrollbackAgentSessionId;
exports._sendRestoredScrollbackSnapshotFile = _sendRestoredScrollbackSnapshotFile;
exports._resolveRestoredHeadlessRequestGrid = _resolveRestoredHeadlessRequestGrid;
exports._restoreMirrorToPtyGridAfterSerialize = _restoreMirrorToPtyGridAfterSerialize;
exports._markRestoredHeadlessSeedApplied = _markRestoredHeadlessSeedApplied;
exports._releaseRestoreReplayHeadlessSuppression = _releaseRestoreReplayHeadlessSuppression;
exports._releaseRestoreReplayHeadlessSuppressionWithRetry = _releaseRestoreReplayHeadlessSuppressionWithRetry;
exports._queueRestoreReplaySuppressedInput = _queueRestoreReplaySuppressedInput;
exports._clearRestoreSuppressionInputBackstop = _clearRestoreSuppressionInputBackstop;
exports._armRestoreSuppressionInputBackstop = _armRestoreSuppressionInputBackstop;
exports._prepareRestoreReplaySuppressionForInput = _prepareRestoreReplaySuppressionForInput;
exports._flushDeferredRestoreInputs = _flushDeferredRestoreInputs;
exports._refuseDeferredRestoreInputs = _refuseDeferredRestoreInputs;
exports._scheduleRestoreHydrationPump = _scheduleRestoreHydrationPump;
exports._enqueueRestoredScrollbackHydration = _enqueueRestoredScrollbackHydration;
exports._pumpRestoredScrollbackHydration = _pumpRestoredScrollbackHydration;
