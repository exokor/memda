const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const broadcastAnalysis = require('./25-broadcast-analysis');
const recordLifecycle = require('./26-record-lifecycle');
const stateSync = require('./27-state-sync');
const terminalTail = require('./28-terminal-tail');
const handleClient = require('./38-handle-client');
const restoreIdentity = require('./45-restore-identity');
const heartbeatToken = require('./46-heartbeat-token');
const SCROLLBACK_TAIL_CACHE_BYTES = 196608;




function cachedSnapshotMatchesDimensions(session, cols, rows) {
  if (!session || !session._cachedSnapshot) return false;
  if (session._cachedSnapshotInterim) return false;
  const reqCols = Number(cols);
  const reqRows = Number(rows);
  if (!Number.isFinite(reqCols) || !Number.isFinite(reqRows) || reqCols <= 0 || reqRows <= 0) return true;
  const cachedCols = Number(session._cachedSnapshotCols);
  const cachedRows = Number(session._cachedSnapshotRows);
  if (!Number.isFinite(cachedCols) || !Number.isFinite(cachedRows) || cachedCols <= 0 || cachedRows <= 0) return true;
  return cachedCols === reqCols && cachedRows === reqRows;
}

function snapshotPtyGridCacheEnabled() {
  return typeof S.CTM_SNAPSHOT_PTY_GRID_ENABLED !== 'undefined'
    && S.CTM_SNAPSHOT_PTY_GRID_ENABLED === true;
}

function cachedSnapshotMatchesAuthority(session, cols, rows) {
  if (!snapshotPtyGridCacheEnabled()) {
    return cachedSnapshotMatchesDimensions(session, cols, rows);
  }
  return cachedSnapshotMatchesDimensions(
    session,
    Number(session?._ptyCols) || 0,
    Number(session?._ptyRows) || 0,
  );
}

function cachedSnapshotDimensionsKnown(session, cols, rows) {
  return [cols, rows, session?._cachedSnapshotCols, session?._cachedSnapshotRows]
    .every((value) => Number.isFinite(Number(value)) && Number(value) > 0);
}

function cachedSnapshotMatchesScrollback(session, scrollbackRows) {
  if (!session || !session._cachedSnapshot || session._cachedSnapshotInterim) return false;
  if (session._cachedSnapshotScrollbackRows == null) return false;
  const cached = Number(session._cachedSnapshotScrollbackRows);
  if (!Number.isFinite(cached)) return false;
  return S.normalizeSnapshotScrollbackRows(cached) === S.normalizeSnapshotScrollbackRows(scrollbackRows);
} // requestId -> startedAt
function _noteInteractiveSerializeStart(reqId) { if (reqId) S._interactiveSerializeInFlight.set(reqId, Date.now()); }
function _noteInteractiveSerializeDone(reqId) { if (reqId) S._interactiveSerializeInFlight.delete(reqId); }
function _interactiveSerializePending() {
  if (S._interactiveSerializeInFlight.size === 0) return false;
  const cutoff = Date.now() - Math.max(S.CTM_INTERACTIVE_SERIALIZE_TIMEOUT_MS * 2, 6000);
  for (const [k, t] of S._interactiveSerializeInFlight) { if (t < cutoff) S._interactiveSerializeInFlight.delete(k); }
  return S._interactiveSerializeInFlight.size > 0;
}

function _serveCachedSnapshotOnSerializeTimeout(ws, session, sessionId, cols, rows, restoreSource, clientRestoreSeq) {
  if (!ws || ws.readyState !== 1) return false;
  if (!session) return false;
  // A REFLOW (unlike a cold attach) targets a terminal that already has a rendered frame
  // on screen. The bridge below is applied as a forced repaint EXEMPT from the client
  // seq-behind guard — so bridging a STALE frame over a reflow REVERTS a good render to a
  // bad one. That is exactly the "reflow fixes it, then it reverts in a second" loop on a
  // huge, continuously-emitting Codex session whose ~800KB serialize keeps timing out:
  // each timeout re-paints the dirty cache. For a reflow we therefore refuse to bridge a
  // STALE cache (dirty, or the interim/wrong-width STEPS 2-4 below) — we leave the client's
  // current frame untouched (the reflow falls to data:null → keep-frame) and let the
  // heartbeat / stale-skip retry pull a fresh frame once the worker frees. A cold ATTACH
  // still bridges (a stale frame beats a 30s blank). Only a CLEAN dims-correct cache (a
  // genuine good frame, not a revert) is still served on a reflow.
  const isReflow = restoreSource === 'reflow';
  const authorityMatch = !!session._cachedSnapshot
    && cachedSnapshotMatchesAuthority(session, cols, rows);
  const frameOwnedReplay = S._frameOwnedCacheReplayDecision({
    frameOwnedViewport: !!session._cachedSnapshotFrameOwnedViewport,
    cachedInterim: !!session._cachedSnapshotInterim,
    authorityMatch,
    dimensionsKnown: snapshotPtyGridCacheEnabled()
      ? cachedSnapshotDimensionsKnown(session, session._ptyCols, session._ptyRows)
      : cachedSnapshotDimensionsKnown(session, cols, rows),
  });
  if (session._cachedSnapshot && frameOwnedReplay === 'skip') {
    wsOutbound.recordSessionDiagnostic(sessionId, 'frame-owned-serialize-timeout-cache-skip', {
      restoreSource: restoreSource || '',
      cachedInterim: !!session._cachedSnapshotInterim,
      authorityMatch,
      cachedCols: Number(session._cachedSnapshotCols) || 0,
      cachedRows: Number(session._cachedSnapshotRows) || 0,
      requestedCols: Number(cols) || 0,
      requestedRows: Number(rows) || 0,
    });
    return false;
  }
  const rolloutCacheReplay = S._cachedSnapshotServeDecision({
    rolloutHistoryActive: S.codexRolloutHistory._codexRolloutHistoryActive(session, sessionId),
    cachedComposed: !!session._cachedSnapshotComposed,
    cachedInterim: !!session._cachedSnapshotInterim,
  });
  if (session._cachedSnapshot && rolloutCacheReplay === 'skip-noncomposed') {
    wsOutbound.recordSessionDiagnostic(sessionId, 'rollout-noncomposed-serialize-timeout-cache-skip', {
      restoreSource: restoreSource || '',
      cols: Number(session._cachedSnapshotCols) || 0,
      rows: Number(session._cachedSnapshotRows) || 0,
      bytes: String(session._cachedSnapshot || '').length,
    });
    return false;
  }
  // STEP 1 (always on): a complete, dimension-correct cached frame — the ideal bridge.
  // cachedSnapshotMatchesDimensions also rejects an interim cache, so this is a full frame.
  // Applied as a forced full repaint (RIS), exempt from the client seq-behind guard; the
  // heartbeat divergence check + settle re-check pull a FRESH frame once the worker frees.
  if (session._cachedSnapshot && authorityMatch) {
    const data = _coalesceSnapshotSynchronizedFrames(
      session._cachedSnapshotInterim || !session._cachedSnapshotComposed
        ? S.neuterQueries(session._cachedSnapshot)
        : session._cachedSnapshot
    );
    if (isReflow && session._cachedSnapshotDirty) {
      wsOutbound.recordSessionDiagnostic(sessionId, 'serialize-timeout-dirty-reflow-skip', {
        cols: Number(session._cachedSnapshotCols) || 0,
        rows: Number(session._cachedSnapshotRows) || 0,
        bytes: String(session._cachedSnapshot || '').length,
      });
      return false; // keep the client's current frame; do not revert it to the dirty cache
    }
    wsOutbound.recordSessionDiagnostic(sessionId, 'serialize-timeout-cache-fallback', {
      restoreSource: restoreSource || '',
      cols: Number(session._cachedSnapshotCols) || 0,
      rows: Number(session._cachedSnapshotRows) || 0,
      bytes: String(session._cachedSnapshot || '').length,
      dirty: !!session._cachedSnapshotDirty,
      interim: false,
    });
    wsOutbound._wsSend(ws, JSON.stringify({
      type: 'snapshot',
      id: sessionId,
      data,
      ptyCols: Number(session._cachedSnapshotCols) || cols,
      ptyRows: Number(session._cachedSnapshotRows) || rows,
      scrollback: session._cachedSnapshotScrollbackRows,
      interim: false,
      clientRestoreSeq,
      restoreSource: restoreSource || 'reflow',
      fromCache: true,
      codexRolloutComposed: session._cachedSnapshotComposed || undefined,
      scrollbackFileSeed: session._cachedSnapshotDurableSeed || undefined,
      frameOwnedViewport: session._cachedSnapshotFrameOwnedViewport || undefined,
      terminalDisplayMode: session._cachedSnapshotDisplayMode || undefined, archiveRow0: Number.isFinite(session._cachedSnapshotArchiveRow0) ? session._cachedSnapshotArchiveRow0 : null,
    }));
    return true;
  }
  // STEPS 2-4 (gated): no dims-correct frame exists, but a clean-yet-stale or wrong-width
  // frame still beats a 30s blank. Serve the best we have — an interim/dirty/mismatched
  // in-memory cache, or the on-disk scrollback tail — as an INTERIM bridge. The client
  // interim branch paints it readable (seq-guard exempt, never reverted) and waits for the
  // fresh frame; the heartbeat/reconcile then pulls a dims-correct serialize and heals it.
  if (!S.CTM_SERIALIZE_TIMEOUT_BRIDGE) return false;
  // For a reflow, an interim/wrong-width bridge would also revert the live frame (it is
  // seq-guard-exempt too). The client already has content — keep it; only cold restores
  // need this anti-blank bridge.
  if (isReflow) return false;
  if (!authorityMatch) return false;
  _ensureScrollbackTailCache(session); // loads the disk tail into _cachedSnapshot if there's no in-memory cache
  if (!session._cachedSnapshot) return false;
  if (session._cachedSnapshotInterim) return false;
  const data = _coalesceSnapshotSynchronizedFrames(
    !session._cachedSnapshotComposed
      ? S.neuterQueries(session._cachedSnapshot)
      : session._cachedSnapshot
  );
  // Never bridge a Codex transcript-pager frame (it would paint the pager over live output).
  if (_isCodexTranscriptPagerSnapshot(session, data)) return false;
  wsOutbound.recordSessionDiagnostic(sessionId, 'serialize-timeout-bridge-fallback', {
    restoreSource: restoreSource || '',
    cols: Number(session._cachedSnapshotCols) || 0,
    rows: Number(session._cachedSnapshotRows) || 0,
    bytes: String(session._cachedSnapshot || '').length,
    dirty: !!session._cachedSnapshotDirty,
    interim: false,
  });
  wsOutbound._wsSend(ws, JSON.stringify({
    type: 'snapshot',
    id: sessionId,
    data,
    ptyCols: Number(session._cachedSnapshotCols) || 0,
    ptyRows: Number(session._cachedSnapshotRows) || 0,
    scrollback: session._cachedSnapshotScrollbackRows,
    interim: false,
    clientRestoreSeq,
    restoreSource: restoreSource || 'reflow',
    fromCache: true,
    codexRolloutComposed: session._cachedSnapshotComposed || undefined,
    scrollbackFileSeed: session._cachedSnapshotDurableSeed || undefined,
    terminalDisplayMode: session._cachedSnapshotDisplayMode || undefined, archiveRow0: Number.isFinite(session._cachedSnapshotArchiveRow0) ? session._cachedSnapshotArchiveRow0 : null,
  }));
  return true;
}

function _markTerminalLifecycleChanged(session, reason) {
  if (!session) return;
  session._terminalLifecycleCounter = Number(session._terminalLifecycleCounter || 0) + 1;
  session._cachedSnapshotDirty = true;
  heartbeatToken._markHeartbeatDirty(session);
  wsOutbound.recordSessionDiagnostic(session.id || '', 'terminal-lifecycle-changed', {
    reason: reason || '',
    marker: _snapshotOutputMarker(session),
  });
  // Emit a fresh heartbeat at the NEW lifecycle. Without this, a resume/restart
  // bumps the lifecycle but the last heartbeat fp stays at the OLD lifecycle; the
  // client (now ahead by a lifecycle) can never match it, so the client-side
  // lifecycle gate in decide() would defer forever and a genuine post-resume
  // divergence would never heal. Debounced via the output-quiet scheduler so a
  // burst of lifecycle changes coalesces into one refresh.
  try { completeRestore._scheduleFingerprintRefreshAfterOutputQuiet(session); } catch {}
  try { _emitSessionStatusIfChanged(session); } catch { /* expected: a broken status push must never break the lifecycle-change caller */ }
}

// This is the client half of
// the session-status FSM projection (lib/session-status.js) -- projectSessionStatus()
// already exists server-side but was never pushed. _markTerminalLifecycleChanged is the
// existing single choke point every lifecycle-relevant mutation already funnels through (13
// call sites across resume/turn/approval/plan flows), so hooking the projection here reaches
// every real transition without touching each of the ~16 `_lifecycleState =` assignment
// sites individually. Only pushes on an actual phase/flags change (cheap string-cache
// comparison) -- a burst of unrelated lifecycle-changed reasons that don't move the
// projection never spams the wire. Outbound send goes through broadcastToSession, the same
// per-session fan-out sibling broadcasts (queue-state, runtime-work-state, ...) use --
// there is no separate outbound registry for this type, by design (brief: do not invent one).
function _emitSessionStatusIfChanged(session) {
  if (!session || !session.id) return;
  const projection = S.projectSessionStatus(session);
  const flagsKey = projection.activeFlags.slice().sort().join(',');
  if (session._lastSessionStatusPhase === projection.phase
    && session._lastSessionStatusFlagsKey === flagsKey) {
    return;
  }
  session._lastSessionStatusPhase = projection.phase;
  session._lastSessionStatusFlagsKey = flagsKey;
  const changedAt = Date.now();
  terminalTail.broadcastToSession(session.id, session, {
    type: 'session-status',
    sessionId: session.id,
    phase: projection.phase,
    activeFlags: projection.activeFlags,
    changedAt,
  });
}

function _snapshotOutputMarker(session) {
  return `${Number(session?._outputBytesCounter || 0)}:${Number(session?._terminalLifecycleCounter || 0)}`;
}

function _coalesceSnapshotSynchronizedFrames(data) {
  if (typeof data !== 'string' || !data.includes('\x1b[?2026h')) return data;
  return S._coalesceSyncFrames(data);
}

// Single removal seam so the budget's accounting can never drift from the map. Every
// deletion goes through here.
function _deleteExitedTerminalSnapshot(sessionId) {
  const had = S.exitedTerminalSnapshots.delete(sessionId);
  S._exitedSnapshotBudget.remove(sessionId);
  return had;
}

function _pruneExitedTerminalSnapshots(now = Date.now()) {
  for (const [sessionId, entry] of S.exitedTerminalSnapshots.entries()) {
    if (!entry || now - Number(entry.storedAt || 0) > S.EXITED_TERMINAL_SNAPSHOT_TTL_MS) {
      _deleteExitedTerminalSnapshot(sessionId);
    }
  }
}

function _storeExitedTerminalSnapshot(sessionId, resp, source, opts = {}) {
  if (!sessionId || !resp?.data) return;
  const data = _coalesceSnapshotSynchronizedFrames(resp.data);
  _pruneExitedTerminalSnapshots();
  const bytes = Buffer.byteLength(String(data), 'utf8');
  // admit() already removes-then-re-admits a re-store of the same id (delete-before-set,
  // moving it to the newest position for eviction purposes) and refuses anything over the
  // per-entry/pool cap -- counted in oversizedRejections/rejectedEntryBytes instead of
  // silently overrunning the budget.
  if (!S._exitedSnapshotBudget.admit(sessionId, bytes)) return;
  S.exitedTerminalSnapshots.set(sessionId, {
    bytes,
    data,
    cols: resp.cols,
    rows: resp.rows,
    scrollback: resp.scrollback,
    source: source || 'codex-final-exit',
    marker: opts.marker || '',
    exitCode: opts.exitCode,
    signal: opts.signal,
    exitBannerIncluded: !!opts.exitBannerIncluded,
    storedAt: Date.now(),
  });
}

function _sendExitedTerminalSnapshot(ws, sessionId, source, msg = {}) {
  if (!ws || ws.readyState !== 1 || !sessionId) return false;
  const entry = S.exitedTerminalSnapshots.get(sessionId);
  if (!entry) return false;
  if (Date.now() - Number(entry.storedAt || 0) > S.EXITED_TERMINAL_SNAPSHOT_TTL_MS) {
    _deleteExitedTerminalSnapshot(sessionId);
    return false;
  }
  wsOutbound._wsSend(ws, JSON.stringify({
    type: 'snapshot',
    id: sessionId,
    data: entry.data,
    ptyCols: entry.cols,
    ptyRows: entry.rows,
    scrollback: entry.scrollback,
    exited: true,
    exitCode: entry.exitCode,
    signal: entry.signal,
    exitBannerIncluded: !!entry.exitBannerIncluded,
    clientRestoreSeq: msg.clientRestoreSeq,
    restoreSource: `${source || 'snapshot'}-exited-final-cache`,
    restoreReason: 'exited-final-cache',
    snapshotMarker: entry.marker || undefined,
    cachedSnapshot: true,
  }));
  wsOutbound.recordSessionDiagnostic(sessionId, `${source || 'snapshot'}-exited-final-cache-send`, {
    clientRestoreSeq: msg.clientRestoreSeq || null,
    cols: entry.cols || 0,
    rows: entry.rows || 0,
    bytes: String(entry.data || '').length,
  });
  return true;
}

function _snapshotAgentType(session) {
  return S.normalizeAgentType(session?.agentType || session?._providerId || session?.type || '')
    || S.detectAgentType(session?.cmd || '')
    || '';
}

function _isCodexTranscriptPagerSnapshot(session, data) {
  return S.looksLikeCodexTranscriptPagerSnapshot(_snapshotAgentType(session), data);
}

function _clearCachedSnapshot(session, reason, details = {}) {
  if (!session) return false;
  const hadSnapshot = !!session._cachedSnapshot;
  const bytes = String(session._cachedSnapshot || '').length;
  if (session.id) S._terminalSnapshotBudget.remove(session.id);
  session._cachedSnapshot = null;
  session._cachedSnapshotCols = 0;
  session._cachedSnapshotRows = 0;
  session._cachedSnapshotScrollbackRows = null;
  session._cachedSnapshotInterim = false;
  session._cachedSnapshotDirty = false;
  session._cachedSnapshotComposed = false;
  session._cachedSnapshotDurableSeed = false;
  session._cachedSnapshotFrameOwnedViewport = false;
  session._cachedSnapshotDisplayMode = '';
  if (hadSnapshot && session.id) {
    wsOutbound.recordSessionDiagnostic(session.id, reason || 'cached-snapshot-cleared', {
      bytes,
      ...(details || {}),
    });
  }
  return hadSnapshot;
}

function _terminalSnapshotProtected(session) {
  const hasViewer = !!session?._primaryWs
    || (Array.isArray(session?.clients) && session.clients.some((client) => client?.readyState === 1));
  const resumable = session?._restoreDeferred === true
    || String(session?._lifecycleState || '') === 'parked';
  return hasViewer || resumable;
}

function _admitTerminalSnapshot(session, data, options = {}) {
  if (!session?.id || !data) return false;
  const bytes = Buffer.byteLength(String(data), 'utf8');
  return S._terminalSnapshotBudget.admit(session.id, bytes, {
    protected: options.protected === true || _terminalSnapshotProtected(session),
  });
}

function _cacheSerializedSnapshot(session, resp, outputMarker, opts = {}) {
  if (!session || !resp?.data) return { stored: false, stale: false };
  const data = _coalesceSnapshotSynchronizedFrames(resp.data);
  const marker = String(outputMarker ?? _snapshotOutputMarker(session));
  const current = _snapshotOutputMarker(session);
  const stale = current !== marker;
  if (_isCodexTranscriptPagerSnapshot(session, data)) {
    wsOutbound.recordSessionDiagnostic(session.id, 'codex-transcript-pager-snapshot-cache-skip', {
      marker,
      current,
      stale,
      cols: resp.cols || 0,
      rows: resp.rows || 0,
      bytes: String(data || '').length,
      interim: !!opts.interim,
      dirty: !!opts.dirty,
    });
    return { stored: false, stale: false, skipped: true, reason: 'codex-transcript-pager', marker, current };
  }
  if (stale && !opts.allowStaleCache) {
    session._cachedSnapshotDirty = true;
    wsOutbound.recordSessionDiagnostic(session.id, 'stale-serialized-snapshot-cache-skip', {
      marker,
      current,
      cols: resp.cols || 0,
      rows: resp.rows || 0,
      bytes: String(data || '').length,
      restoreSource: opts.restoreSource || opts.source || '',
      reason: opts.reason || opts.restoreReason || '',
    });
    return { stored: false, stale: true, skipped: true, reason: 'stale-output-marker', marker, current };
  }
  if (!_admitTerminalSnapshot(session, data)) {
    wsOutbound.recordSessionDiagnostic(session.id, 'serialized-snapshot-byte-budget-skip', {
      bytes: Buffer.byteLength(String(data), 'utf8'),
      marker,
      current,
    });
    return { stored: false, stale, skipped: true, reason: 'byte-budget', marker, current };
  }
  session._cachedSnapshot = data;
  session._cachedSnapshotCols = resp.cols;
  session._cachedSnapshotRows = resp.rows; session._cachedSnapshotArchiveRow0 = Number.isFinite(resp.archiveRow0) ? resp.archiveRow0 : null; // worker-computed identity-seam anchor, stored next to the cached bytes it describes
  session._cachedSnapshotScrollbackRows = S.normalizeSnapshotScrollbackRows(resp.scrollback);
  session._cachedSnapshotInterim = !!opts.interim;
  session._cachedSnapshotDirty = stale || !!opts.dirty;
  session._cachedSnapshotMarker = current;
  session._cachedSnapshotRequestMarker = marker;
  session._cachedSnapshotStoredAt = Date.now();
  session._cachedSnapshotRendererVersion = resp.rendererVersion ?? (
    resp.codexRolloutComposed ? S.CODEX_HISTORY_EFFECTIVE_RENDERER_VERSION : ''
  );
  session._cachedSnapshotComposedAt = Number(resp.composedAt) || session._cachedSnapshotStoredAt;
  session._cachedSnapshotSource = opts.restoreSource || opts.source || '';
  session._cachedSnapshotReason = opts.reason || opts.restoreReason || '';
  // The composed bit must survive the cache: a replay of this entry (sendCachedSnapshot)
  // has to tag its ws payload the same way the original send did, or a raw-bytes-flagged-
  // composed replay poisons a rollout-history client into the alt buffer (see the rescue
  // in state-sync-client.js, which only fires when the flag is honest).
  session._cachedSnapshotComposed = !!resp.codexRolloutComposed;
  session._cachedSnapshotDurableSeed = opts.durableSeed === true;
  session._cachedSnapshotFrameOwnedViewport = !!resp.frameOwnedViewport;
  session._cachedSnapshotDisplayMode = resp.terminalDisplayMode || '';
  return { stored: true, stale, marker, current };
}

function _scrollbackIdentityForSession(session, overrides = {}) {
  const cmd = overrides.cmd || session?.cmd || '';
  const args = Array.isArray(overrides.args) ? overrides.args : (Array.isArray(session?.args) ? session.args : []);
  const agentType = S.detectAgentType(cmd) || S.normalizeAgentType(session?.type || '') || 'shell';
  const resume = S.extractResumeTarget(agentType, args);
  const resumeSessionId = resume?.sessionId || '';
  const providerResumeId = session?._providerResumeId || (agentType === 'codex' ? resumeSessionId : '') || '';
  const agentSessionId = session?._claudeSessionId || resumeSessionId || '';
  return {
    agentType,
    agentSessionId,
    providerResumeId,
    cwd: overrides.cwd || session?.cwd || '',
    cmd,
    args,
  };
}

function _prepareScrollbackForSession(sessionId, session, source, overrides = {}) {
  if (!sessionId || typeof S.dbModule.prepareScrollbackForSession !== 'function') {
    return { restoreAllowed: true, cleared: false };
  }
  const identity = _scrollbackIdentityForSession(session, overrides);
  const options = {
    requireIdentity: S.detectAgentType(overrides.cmd || session?.cmd || '') === 'codex',
    deferClear: !!overrides.deferClear,
  };
  const inspected = session?._scrollbackPrepareResult
    || { restoreAllowed: true, cleared: false, deferred: true };
  _schedulePrepareScrollbackForSession(sessionId, session, source, identity, options).catch(() => {});
  return inspected;
}

function _recordPreparedScrollbackResult(sessionId, source, result) {
  if (!sessionId || !result) return;
  if (result.clearDeferred) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'scrollback-identity-reset-deferred', {
      source: source || '',
      reason: result.reason || '',
      agent_type: result.identity?.agent_type || '',
      agent_session_id: String(result.identity?.agent_session_id || '').slice(0, 8),
      provider_resume_id: String(result.identity?.provider_resume_id || '').slice(0, 8),
      cwd: result.identity?.cwd || '',
    });
    getHeadless._clearScrollbackOnDbOwner(sessionId).catch(() => {});
    console.log(
      `[scrollback] scheduled unsafe chunk cleanup for ${sessionId.slice(0, 8)} ` +
      `(${result.reason || 'identity reset'}, ${source || 'session'})`
    );
    return;
  }
  if (result.cleared) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'scrollback-identity-reset', {
      source: source || '',
      reason: result.reason || '',
      rowCountBefore: result.rowCountBefore || 0,
      agent_type: result.identity?.agent_type || '',
      agent_session_id: String(result.identity?.agent_session_id || '').slice(0, 8),
      provider_resume_id: String(result.identity?.provider_resume_id || '').slice(0, 8),
      cwd: result.identity?.cwd || '',
    });
    // scrollback_log was dropped in schema v10 (see
    // tests/scrollback-log-drop-migration.test.js), so `_tableExists('scrollback_log')` is
    // false, rowCountBefore is always 0, and `result.cleared` here is reached only via the
    // identity_mismatch branch in db.js's prepareScrollbackForSession (the missing_identity
    // branch requires rowCountBefore > 0, which can never happen). The old "cleared N unsafe
    // chunk(s)" wording described a content no-op as if it removed rows. What actually
    // happens — and is worth logging — is that the plain-text tail cache gets disabled for
    // this session because its identity no longer matches.
    console.log(
      `[scrollback] identity-mismatch: plain-text tail cache disabled for ${sessionId.slice(0, 8)} ` +
      `(${source || 'session'})`
    );
  }
}

function _schedulePrepareScrollbackForSession(sessionId, session, source, identity, options) {
  if (!sessionId || typeof S.dbModule.prepareScrollbackForSession !== 'function') {
    return Promise.resolve({ restoreAllowed: true, cleared: false });
  }
  if (session?._scrollbackPrepareInFlight) {
    return session._scrollbackPreparePromise || Promise.resolve({ scheduled: true, skipped: 'in_flight' });
  }
  if (session) session._scrollbackPrepareInFlight = true;
  const promise = runCtm._runCtmDbWorkerOp('prepareScrollbackForSession', { sessionId, identity, options }, { timeoutMs: 15 * 1000 })
    .then((result) => {
      if (session) session._scrollbackPrepareResult = result;
      _recordPreparedScrollbackResult(sessionId, source, result);
      return result;
    })
    .catch((e) => {
      console.error('[ctm] prepareScrollbackForSession error:', e.message);
      const result = { restoreAllowed: false, cleared: false, deferred: true, error: e.message };
      if (session) session._scrollbackPrepareResult = result;
      return result;
    })
    .finally(() => {
      if (session) session._scrollbackPrepareInFlight = false;
    });
  if (session) session._scrollbackPreparePromise = promise;
  return promise;
}

function _loadScrollbackTail(sessionId, maxBytes = SCROLLBACK_TAIL_CACHE_BYTES) {
  if (!sessionId) return '';
  // Scrollback is no longer in SQLite. Read the live in-memory plain-text tail
  // maintained by _appendScrollbackOnDbOwner (fed from PTY output). After a restart
  // a restored session's tail rebuilds from new output; the standup attention signal
  // is "recent" by design, so a freshly-restored empty tail is acceptable.
  const session = S.sessions.get(sessionId);
  const tail = (session && session._textTail) || '';
  if (!tail) return '';
  return tail.length > maxBytes ? tail.slice(-maxBytes) : tail;
}

function _ensureScrollbackTailCache(session) {
  if (!session?.id || session._cachedSnapshot) return false;
  // A deferred placeholder's persisted disk record carries its OWN
  // identity guard (_readScrollbackSnapshotForRestore compares rec.agentSessionId to the
  // resume target), so this fallback must not wait on _prepareScrollbackForSession's async
  // DB-chunk inspection -- on the FIRST cold click after a boot, prep.deferred is true and
  // session._scrollbackPrepareResult is not yet set, so the gate below would return false
  // before ever reaching a tail check. Checked here, above the prepare gate, so the very
  // first click still serves the persisted last screen.
  if (session._restoreDeferred === true && session.type !== 'memda') {
    const task = session._restoreTask || {};
    const agentType = session.agentType || S.detectAgentType(task.cmd || '') || 'shell';
    const resumeTarget = S.extractResumeTarget(agentType, Array.isArray(task.args) ? task.args : []);
    const rec = restoreIdentity._readScrollbackSnapshotForRestore(session.id, resumeTarget?.sessionId || '', 'deferred-cold-click');
    return recordLifecycle._applyPersistedSnapshotToPlaceholder(session, rec);
  }
  // `_textTail` is an observation aid, not a serialized terminal frame. Do not
  // promote raw PTY deltas into `_cachedSnapshot`: a client cannot safely replay
  // them as a history seed after the terminal's geometry or cursor state changed.
  return false;
}

function sendCachedSnapshot(ws, session, sessionId, cols, rows, source, opts = {}) {
  if (!ws || ws.readyState !== 1 || !session?._cachedSnapshot) return false;
  if (session._cachedSnapshotInterim) return false;
  const data = _coalesceSnapshotSynchronizedFrames(
    !session._cachedSnapshotComposed
      ? S.neuterQueries(session._cachedSnapshot)
      : session._cachedSnapshot
  );
  if (_isCodexTranscriptPagerSnapshot(session, data)) {
    _clearCachedSnapshot(session, 'codex-transcript-pager-cached-snapshot-drop', {
      source: source || 'snapshot',
    });
    return false;
  }
  if (session._cachedSnapshotDirty && !opts.allowDirty) return false;
  const requestedScrollback = S.normalizeSnapshotScrollbackRows(opts.scrollbackRows);
  // A park-time placeholder (_createDeferredRestoreSession) never
  // records _cachedSnapshotScrollbackRows -- the DB-backed restore-snapshot row it is built
  // from carries no scrollback-depth value to mirror (unlike the live-serialize site, which
  // stamps this field from the request's own opts.scrollback). cachedSnapshotMatchesScrollback
  // always returns false for a null-scrollback session regardless of what's requested, which
  // would otherwise make a best-effort deferred-restore cache serve (allowMismatched callers
  // already accept an authority-grid mismatch on purpose) refuse a real park placeholder's
  // shape outright. Treat "no recorded scrollback depth" as a match ONLY for allowMismatched
  // callers, never for a strict/live snapshot request.
  const scrollbackUnknownButAllowed = opts.allowMismatched
    && !session._cachedSnapshotInterim
    && session._cachedSnapshotScrollbackRows == null;
  if (!session._cachedSnapshotInterim && !scrollbackUnknownButAllowed
      && !cachedSnapshotMatchesScrollback(session, requestedScrollback)) return false;
  let matches = cachedSnapshotMatchesAuthority(session, cols, rows);
  // stale-grid embargo: a REQUESTED grid that disagrees with the current PTY is, by
  // definition, stale — a snapshot request arrived at the pre-correction grid while the PTY
  // had already moved on; the cache, already fresh at the PTY's grid, was discarded instead of
  // served. When the cache is fresh at the PTY's OWN grid,
  // coerce the mismatch and serve it rather than falling through to a fresh serialize honoring
  // the stale request. `allowMismatched` callers (deferred-restore's best-effort cache serve)
  // already accept a mismatch on purpose and are left alone.
  if (!matches && S.CTM_STALE_GRID_EMBARGO_ENABLED && !opts.allowMismatched) {
    const served = S.decideServeGrid({
      reqCols: cols, reqRows: rows,
      ptyCols: Number(session._ptyCols) || 0, ptyRows: Number(session._ptyRows) || 0,
    });
    if (served.coerced
        && Number(session._cachedSnapshotCols) === served.cols
        && Number(session._cachedSnapshotRows) === served.rows) {
      wsOutbound.recordSessionDiagnostic(sessionId, 'stale-grid-request-coerced', {
        requestedCols: cols || 0, requestedRows: rows || 0,
        ptyCols: served.cols, ptyRows: served.rows, source: source || 'snapshot',
      });
      matches = true;
    }
  }
  const frameOwnedReplay = S._frameOwnedCacheReplayDecision({
    frameOwnedViewport: !!session._cachedSnapshotFrameOwnedViewport,
    cachedInterim: !!session._cachedSnapshotInterim,
    authorityMatch: matches,
    dimensionsKnown: S.CTM_SNAPSHOT_PTY_GRID_ENABLED
      ? cachedSnapshotDimensionsKnown(session, session._ptyCols, session._ptyRows)
      : cachedSnapshotDimensionsKnown(session, cols, rows),
  });
  if (frameOwnedReplay === 'skip') {
    wsOutbound.recordSessionDiagnostic(sessionId, 'frame-owned-cached-snapshot-skip', {
      source: source || 'snapshot',
      cachedInterim: !!session._cachedSnapshotInterim,
      authorityMatch: matches,
      cachedCols: session._cachedSnapshotCols || 0,
      cachedRows: session._cachedSnapshotRows || 0,
      requestedCols: cols || 0,
      requestedRows: rows || 0,
    });
    return false;
  }
  if (!matches && !opts.allowMismatched) return false;
  // A cache entry that is neither composed nor interim, replayed while rollout-backed Term
  // history is active for this session, is raw claude/codex bytes recorded BEFORE the
  // compose upgrade (or by a path that never composes) — it can net into the alt screen and
  // poison the client (see the rescue in state-sync-client.js). Withhold it rather than
  // clear it: mid-turn flows still reuse this same cache entry via other paths.
  const serveDecision = S._cachedSnapshotServeDecision({
    rolloutHistoryActive: S.codexRolloutHistory._codexRolloutHistoryActive(session, sessionId),
    cachedComposed: !!session._cachedSnapshotComposed,
    cachedInterim: !!session._cachedSnapshotInterim,
  });
  if (serveDecision === 'skip-noncomposed') {
    wsOutbound.recordSessionDiagnostic(sessionId, 'rollout-noncomposed-cached-snapshot-skip', {
      source: source || 'snapshot',
      bytes: session._cachedSnapshot.length,
    });
    return false;
  }
  wsOutbound._wsSend(ws, JSON.stringify({
    type: 'snapshot',
    id: sessionId,
    data,
    ptyCols: session._cachedSnapshotCols,
    ptyRows: session._cachedSnapshotRows,
    scrollback: session._cachedSnapshotScrollbackRows,
    interim: false,
    clientRestoreSeq: opts.clientRestoreSeq,
    restoreSource: opts.restoreSource || `${source || 'snapshot'}-cache`,
    restoreReason: opts.restoreReason || session._cachedSnapshotReason || 'cached-snapshot', archiveRow0: Number.isFinite(session._cachedSnapshotArchiveRow0) ? session._cachedSnapshotArchiveRow0 : null, // every cached-serve restoreSource variant this fn backs
    snapshotMarker: session._cachedSnapshotRequestMarker || undefined,
    snapshotCurrentMarker: session._cachedSnapshotMarker || undefined,
    cachedSnapshot: true,
    codexRolloutComposed: session._cachedSnapshotComposed || undefined,
    scrollbackFileSeed: session._cachedSnapshotDurableSeed || undefined,
    frameOwnedViewport: session._cachedSnapshotFrameOwnedViewport || undefined,
    terminalDisplayMode: session._cachedSnapshotDisplayMode || undefined,
    rendererVersion: session._cachedSnapshotRendererVersion || undefined,
    composedAt: session._cachedSnapshotComposedAt || session._cachedSnapshotStoredAt || undefined,
    snapshotAgeLabel: session._cachedSnapshotAgeLabel || undefined,
  }));
  wsOutbound.recordSessionDiagnostic(sessionId, `${source}-cached-snapshot-send`, {
    source,
    clientRestoreSeq: opts.clientRestoreSeq || null,
    clientAsset: handleClient._wsClientAsset(ws),
    cols: session._cachedSnapshotCols,
    rows: session._cachedSnapshotRows,
    bytes: session._cachedSnapshot.length,
    interim: false,
  });
  return true;
}

function sendDeferredRestoreStatus(ws, session, sessionId, cols, rows, source, opts = {}) {
  if (!sessionId || !session) return false;
  _ensureScrollbackTailCache(session);
  const served = sendCachedSnapshot(ws, session, sessionId, cols, rows, source || 'restore', {
    allowMismatched: true,
    allowDirty: true,
    scrollbackRows: opts.scrollbackRows,
    clientRestoreSeq: opts.clientRestoreSeq,
    restoreSource: opts.restoreSource || `${source || 'restore'}-deferred-cache`,
  });
  wsOutbound.recordSessionDiagnostic(sessionId, `${source || 'restore'}-deferred-status-send`, {
    cached: served,
    clientRestoreSeq: opts.clientRestoreSeq || null,
    cols: cols || 0,
    rows: rows || 0,
  });
  if (ws && ws.readyState === 1) {
    // The caller's `starting` comes from
    // _maybeAutoStartDeferredRestore, which returns FALSE for an unfocused/prewarm client --
    // even while `session._restoreStarting` is true because a restore is genuinely in flight
    // (an earlier focused client's attempt, or a server-initiated retry). Reporting
    // starting:false there made the client dismiss the cover and write the xterm "Terminal
    // restore deferred" notice MID-RETRY: two surfaces, the exact pathology this replaced.
    // session._restoreStarting is the truth about "is a restore running"; the caller's flag
    // only adds "...and THIS request is what started it".
    const starting = !!opts.starting || !!session._restoreStarting;
    wsOutbound._wsSend(ws, JSON.stringify({
      type: 'session-restore-deferred',
      id: sessionId,
      cached: served,
      starting,
      // Fill the existing, always-'' field with the session's last skip reason
      // (no new wire name, no client change; an explicit caller reason still wins).
      reason: String(opts.reason || session?._lastRestoreSkip?.reason || ''),
      message: opts.message || (starting
        ? 'Starting terminal process for the visible session.'
        : 'Session terminal process is deferred until this tab is activated.'),
    }));
  }
  return served;
}

// The ONE live-defer announcement.
// A process that dies under an open tab leaves the session in the deferred state; without this frame
// the attached tab keeps its "current route proof" and never sends a terminal-bootstrap, so the
// server's deferred wake never runs. Announce through the existing session-restore-deferred frame
// (starting:false) to every open client, exactly like the idle-park loop above.
function _announceLiveDefer(session, sessionId, source) {
  const sent = S.announceLiveDefer({
    clients: session?.clients || [],
    send: (ws) => sendDeferredRestoreStatus(ws, session, sessionId, session._ptyCols, session._ptyRows, source, { reason: source }),
  });
  wsOutbound.recordSessionDiagnostic(sessionId, 'live-defer-announced', { source, sent });
  return sent;
}

function _maybeAutoStartDeferredRestore(session, msg, source, ws) {
  if (!session?._restoreDeferred || !msg?.autoStartRestore) {
    // This ONE bail answers session-restore-deferred{starting:false}
    // for two different worlds, and used to do so silently. A deferred session whose attach simply
    // did not ask to start (the peer hop drops the browser's autoStartRestore:true, so the box sees a
    // bare attach) is exactly the wake that never gets admitted -- the viewer then watches a spinner
    // with no server-side trace. No gate change: same return, same reply, same reasons -- only the
    // existing diagnostic channel learns, so the operator can tell "not requested" from "not deferred".
    if (session?._restoreDeferred) {
      wsOutbound.recordSessionDiagnostic(session.id, `${source || msg?.type || 'restore'}-deferred-autostart-not-requested`, {
        source: source || msg?.type || '',
        reason: 'auto-start-not-requested',
        clientKind: broadcastAnalysis._lifecycleClientKind(ws, msg),
      });
    }
    return false;
  }
  const focused = msg.focused === true || msg.visible === true
    || !!(ws?.viewing && ws.viewing.has(session.id))
    || stateSync._sessionHasViewer(session.id);
  if (msg.prewarm === true || !focused) {
    wsOutbound.recordSessionDiagnostic(session.id, `${source || msg.type || 'restore'}-deferred-autostart-blocked`, {
      source: source || msg.type || '',
      reason: msg.prewarm === true ? 'prewarm-disabled' : 'background-client',
      clientKind: broadcastAnalysis._lifecycleClientKind(ws, msg),
    });
    // AutoStartNotAttach: same latch as every other skip -- a background
    // client that keeps re-attaching records once per episode, not once per message.
    recordLifecycle._noteWakeSkip(session, 'AutoStartNotAttach', { autostartBlock: msg.prewarm === true ? 'prewarm-disabled' : 'background-client' });
    return false;
  }
  if (!S.shouldAutoStartDeferredRestore(session, msg, source)) {
    if (S.isMemdaLikeSession(session)) {
      wsOutbound.recordSessionDiagnostic(session.id, `${source || msg.type || 'restore'}-memda-deferred-autostart-blocked`, {
        source: source || msg.type || '',
        clientRestoreSeq: msg.clientRestoreSeq || null,
      });
    }
    return false;
  }
  return S._scheduleDeferredRestoreStart(session, {
    cols: msg.cols || session._ptyCols || 120,
    rows: msg.rows || session._ptyRows || 30,
    terminalDimsMeasured: msg.terminalDimsMeasured === true,
    scrollbackRows: S.normalizeSnapshotScrollbackRows(msg.scrollback),
    clientRestoreSeq: msg.clientRestoreSeq,
    source: source || msg.type || 'restore',
    clientKind: broadcastAnalysis._lifecycleClientKind(ws, msg),
  });
}

function sendTerminalSessionUnavailableSnapshot(ws, sessionId, source, msg = {}) {
  if (!sessionId) return;
  if (_sendExitedTerminalSnapshot(ws, sessionId, source, msg)) return;
  wsOutbound.recordSessionDiagnostic(sessionId, `${source || 'snapshot'}-session-unavailable`, {
    source: source || '',
    clientRestoreSeq: msg.clientRestoreSeq || null,
    cols: msg.cols || 0,
    rows: msg.rows || 0,
  });
  if (ws && ws.readyState === 1) {
    wsOutbound._wsSend(ws, JSON.stringify({
      type: 'snapshot',
      id: sessionId,
      data: null,
      notFound: true,
      restoreSource: source || 'snapshot',
      clientRestoreSeq: msg.clientRestoreSeq,
    }));
  }
}


// Is this session even a candidate for delta reattach right now? Deliberately
// conservative — every one of these is a reason the ring/epoch can't be trusted as "the
// current live state," so any true here means "make the caller fall back to the normal
// attach/snapshot path," never "block a legitimate hit."
function _terminalBootstrapGatesFor(ws) {
  if (!(ws?._terminalBootstrapGates instanceof Map)) ws._terminalBootstrapGates = new Map();
  return ws._terminalBootstrapGates;
}
exports.cachedSnapshotMatchesDimensions = cachedSnapshotMatchesDimensions;
exports.snapshotPtyGridCacheEnabled = snapshotPtyGridCacheEnabled;
exports.cachedSnapshotMatchesAuthority = cachedSnapshotMatchesAuthority;
exports.cachedSnapshotDimensionsKnown = cachedSnapshotDimensionsKnown;
exports.cachedSnapshotMatchesScrollback = cachedSnapshotMatchesScrollback;
exports._noteInteractiveSerializeStart = _noteInteractiveSerializeStart;
exports._noteInteractiveSerializeDone = _noteInteractiveSerializeDone;
exports._interactiveSerializePending = _interactiveSerializePending;
exports._serveCachedSnapshotOnSerializeTimeout = _serveCachedSnapshotOnSerializeTimeout;
exports._markTerminalLifecycleChanged = _markTerminalLifecycleChanged;
exports._emitSessionStatusIfChanged = _emitSessionStatusIfChanged;
exports._snapshotOutputMarker = _snapshotOutputMarker;
exports._coalesceSnapshotSynchronizedFrames = _coalesceSnapshotSynchronizedFrames;
exports._deleteExitedTerminalSnapshot = _deleteExitedTerminalSnapshot;
exports._pruneExitedTerminalSnapshots = _pruneExitedTerminalSnapshots;
exports._storeExitedTerminalSnapshot = _storeExitedTerminalSnapshot;
exports._sendExitedTerminalSnapshot = _sendExitedTerminalSnapshot;
exports._snapshotAgentType = _snapshotAgentType;
exports._isCodexTranscriptPagerSnapshot = _isCodexTranscriptPagerSnapshot;
exports._clearCachedSnapshot = _clearCachedSnapshot;
exports._terminalSnapshotProtected = _terminalSnapshotProtected;
exports._admitTerminalSnapshot = _admitTerminalSnapshot;
exports._cacheSerializedSnapshot = _cacheSerializedSnapshot;
exports._scrollbackIdentityForSession = _scrollbackIdentityForSession;
exports._prepareScrollbackForSession = _prepareScrollbackForSession;
exports._recordPreparedScrollbackResult = _recordPreparedScrollbackResult;
exports._schedulePrepareScrollbackForSession = _schedulePrepareScrollbackForSession;
exports._loadScrollbackTail = _loadScrollbackTail;
exports._ensureScrollbackTailCache = _ensureScrollbackTailCache;
exports.sendCachedSnapshot = sendCachedSnapshot;
exports.sendDeferredRestoreStatus = sendDeferredRestoreStatus;
exports._announceLiveDefer = _announceLiveDefer;
exports._maybeAutoStartDeferredRestore = _maybeAutoStartDeferredRestore;
exports.sendTerminalSessionUnavailableSnapshot = sendTerminalSessionUnavailableSnapshot;
exports._terminalBootstrapGatesFor = _terminalBootstrapGatesFor;
