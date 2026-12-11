'use strict';

// Third extraction slice out of server.js's monolithic `_wsMessageHandler`
// switch; mirrors the pattern in
// lib/ws/misc.js and lib/ws/lifecycle.js. Group (a) of the four-group
// move: the state-sync family -- 'ack', 'nack', 'frame-receipt',
// 'keyframe-req', 'snapshot'. These bodies are hot-path (recent codex fixes
// touched ack/nack/frame-receipt directly) -- moved VERBATIM, zero logic
// edits, with two mechanical changes only: (1) `sessions.get(x)` ->
// `getSession(x)` (ctx.getSession, the convention already used by
// lib/ws/misc.js and lib/ws/lifecycle.js), and (2) every socket reference
// in the case body rewritten to go through `ctx.ws` inline (no local
// alias -- per the lib/ws/*.js convention enforced by the connection-
// closure static check in tests/ws-router-parity.test.js). Every other
// server.js top-level dependency (functions, flags, singletons) is
// threaded through configure(deps) below, verbatim by name.

const { registerWsHandlers } = require('../ws-router');
const {
  classifyNackDisposition, NACK_DIAG_THROTTLE_MS,
} = require('../state-sync/nack-classification');
// report-only, zero-dependency.
const { maybePersistFrameApplyReceipt } = require('../state-sync/frame-apply-receipt');
// an ACP session (dsh) has no
// terminal to restore, so its snapshot is answered with the empty, not-terminal frame below — the
// Memda history redirect must NOT run for it.
const { isAcpSession } = require('../session-transport');

let _deps = null;

// One
// in-flight 'serialize' RPC per (session, grid) instead of one per client
// snapshot request. Every concurrent caller for the same sessionId+cols+rows
// attaches its own waiter to the SAME entry -- one post, one soft timer, one
// hard timer, one recordMiss. A request for a DIFFERENT grid
// while one is in flight gets its OWN entry (its own post): only a reply
// matching that grid can answer it, so the map key includes the grid
// Module-private -- callers (lib/ws/lifecycle.js's pre-cache) reach
// it only through the exported `_attachOrPostSerialize` below, never the map.
const _inflightSerialize = new Map();

// Coalescing MERGES requests, so the key must name every
// input that changes the REPLY, not just the grid. `scrollback` (how many
// scrollback rows the serialize asks the worker for) and the rollout-history
// decision (which zeroes scrollback and composes a different payload) both do.
// Two callers that differ in either one get two separate in-flight entries --
// only byte-identical requests are ever merged.
function _serializeKey(sessionId, cols, rows, scrollbackRows, rolloutHistory) {
  return `${sessionId}:${cols}x${rows}:${Number(scrollbackRows) || 0}:${rolloutHistory ? 1 : 0}`;
}

// Attach `waiter` ({ ws: <ctx.ws>, msg, onSoftTimeout(entry), onReply(entry,
// refreshed), onHardTimeout(entry) }) to an in-flight serialize for
// (sessionId, cols, rows), or start one. Hooks are now split into two kinds.
// `entryHooks` (the function's own
// `hooks` param) are used ONLY the first time a given key sees a waiter --
// they own the one post/one listener/one soft+hard timer pair/one
// recordMiss+recordReply, and the shared cache refresh (done once, using
// the ENTRY CREATOR's own marker/rollout decision, never a later attacher's)
// -- because those are genuinely shared, call-site-agnostic infrastructure.
// A DIFFERENT call site attaching later (e.g. lib/ws/lifecycle.js's
// pre-cache landing on the same session+grid as an in-flight interactive
// 'snapshot' request, or vice versa) must NOT inherit the creator's SEND
// behavior -- a pre-cache waiter never wants a message sent to its
// (already-unsubscribing) socket, and an interactive waiter always wants
// its own client answered regardless of who created the entry. So
// onSoftTimeout/onReply/onHardTimeout live on each WAITER instead, and the
// entry only fans out to them; hooks belong to whichever caller created the
// entry, but sends belong to whichever caller is asking.
// entryHooks: { headlessWorker, hostHealth, hostId, _reviveUnresponsiveHost,
// softMs, hardMs, makeReqId(), buildPost(reqId), refreshCache(entry, resp),
// scrollbackRows, rolloutHistory }. The last two are KEY inputs -- every
// caller must supply them, whether or not it ends up creating the entry.
// The hard timer passes `issuedAt: entry.startedAt` to recordMiss and
// routes a 'degraded' verdict to a 'host-degraded' diagnostic -- never to
// _reviveUnresponsiveHost, which only an 'unresponsive' verdict reaches.
function _attachOrPostSerialize(sessionId, cols, rows, waiter, entryHooks) {
  const key = _serializeKey(sessionId, cols, rows, entryHooks.scrollbackRows, entryHooks.rolloutHistory);
  const existing = _inflightSerialize.get(key);
  if (existing) {
    existing.waiters.add(waiter);
    // The entry's soft timer fires ONCE, for whoever was
    // attached at the time. A waiter that attaches after it fired would never
    // hear about it -- its client would sit with no `timedOut:true` notice at
    // all (the very signal that tells the client to retry). Deliver the same
    // notice out-of-band, deferred so the caller's own attach code finishes
    // first (identical ordering to the timer's own callback).
    // A reply or hard timeout can land in the same poll phase as this attach; the
    // check phase runs after it, so re-verify the entry is still in flight before
    // sending a stale notice after the real payload.
    if (existing.softTimedOut) setImmediate(() => { if (_inflightSerialize.get(key) === existing) waiter.onSoftTimeout?.(existing); });
    return existing;
  }
  const { headlessWorker } = entryHooks;
  const reqId = entryHooks.makeReqId();
  const entry = { reqId, cols, rows, startedAt: Date.now(), waiters: new Set([waiter]) };
  _inflightSerialize.set(key, entry);
  entry.softTimer = setTimeout(() => {
    entry.softTimedOut = true;
    for (const w of entry.waiters) w.onSoftTimeout?.(entry);
  }, entryHooks.softMs);
  entry.hardTimer = setTimeout(() => {
    headlessWorker.off('message', entry._onMessage);
    _inflightSerialize.delete(key);
    for (const w of entry.waiters) w.onHardTimeout?.(entry);
    // The readiness ledger's one deadlined-miss input for a
    // hosted session -- ONE call per coalesced request, never per waiter.
 // the readiness ledger's one deadlined-miss input for a
 // hosted session -- ONE call per coalesced request, never per waiter.
 // `issuedAt` is this
    // entry's own creation time, so the ledger can tell "this request family
    // timed out" (readiness) from "the host has said nothing at all" (liveness).
    if (entryHooks.hostId) {
      const verdictResult = entryHooks.hostHealth?.recordMiss?.(entryHooks.hostId, { sessionId, kind: 'hard', deadlineMs: 60000, issuedAt: entry.startedAt });
      if (verdictResult?.verdict === 'degraded') {
        // A host that relayed a frame after this request was issued is
        // talking -- its serialize path is slow/wedged, but it and every agent
        // in it stay alive. Report once per session for this host; NEVER revive.
        _deps?.recordSessionDiagnostic?.(sessionId, 'host-degraded', {
          hostId: entryHooks.hostId,
          reason: 'serialize-timeout',
          lastFrameAgoMs: verdictResult.lastFrameAgoMs,
        });
      } else if (verdictResult?.verdict === 'unresponsive') {
        // Only a host that has sent NO frame of any kind since the first
        // missed request was issued reaches here.
        // This is fire-and-forget from a timer. Without a
        // `.catch`, ANY rejection inside the revive (registry read, crash-cap
        // read, diagnostic write, host shutdown) becomes an unhandled rejection
        // -- which server.js turns into _fatalShutdown(1), killing the whole
        // primary because one host could not be revived. Report and move on.
        const revived = entryHooks._reviveUnresponsiveHost?.(entryHooks.hostId, verdictResult);
        if (revived && typeof revived.catch === 'function') {
          revived.catch((err) => console.warn(`[host-health] host=${entryHooks.hostId} revive failed: ${err?.message || err}`));
        }
      }
    }
  }, entryHooks.hardMs);
  entry._onMessage = (resp) => {
    if (resp.type !== 'serialized' || resp.requestId !== reqId) return;
    clearTimeout(entry.softTimer);
    clearTimeout(entry.hardTimer);
    headlessWorker.off('message', entry._onMessage);
    _inflightSerialize.delete(key);
    if (entryHooks.hostId) entryHooks.hostHealth?.recordReply?.(entryHooks.hostId);
    // Cache refresh (compose + persist) happens exactly ONCE per reply, using
    // the entry creator's own decision logic -- never re-run per waiter.
    // A throw in the shared refresh must not strand every
    // waiter attached to this entry (they would never be answered at all -- the
    // timers are already cleared above). Report and fan out with no refresh.
    let refreshed = null;
    try {
      refreshed = entryHooks.refreshCache(entry, resp);
    } catch (err) {
      console.warn(`[snapshot] serialize cache refresh failed for ${String(sessionId).slice(0, 8)} (reqId=${reqId}): ${err?.message || err}`);
    }
    for (const w of entry.waiters) w.onReply?.(entry, refreshed);
  };
  headlessWorker.on('message', entry._onMessage);
  headlessWorker.postMessage(entryHooks.buildPost(reqId));
  return entry;
}

// The ONE cache-refresh implementation
// both creators of a coalesced entry use -- this module's own `handleSnapshot`
// AND lib/ws/lifecycle.js's unsubscribe pre-cache. Before this, each call
// site had its own `refreshCache` body: the interactive one ran the stale-grid
// embargo, the pre-cache one didn't. Since whichever call
// CREATES the entry owns `refreshCache` (by design -- it runs exactly once
// per reply, never per waiter), a pre-cache-created entry silently skipped
// the embargo for an interactive waiter that later attached to it. Unifying
// on one implementation, parameterized ONLY by `source` (so each caller's
// existing diagnostic name and compose `source` tag survive), means the
// embargo -- and the rollout-compose decision, now correctly re-derived at
// REPLY time from the session's current state via
// `_liveRolloutSnapshotComposeDecision` rather than frozen at request time --
// always run regardless of which call site created the entry.
// opts: { source: 'snapshot' | 'unsubscribe-precache', sid, getSession,
// marker, requestedWithRolloutHistory, scrollbackRows, headlessWorker,
// recordSessionDiagnostic, _liveRolloutSnapshotComposeDecision,
// _codexRolloutHistoryActive, _composeCodexRolloutResp,
// _cacheSerializedSnapshot, _snapshotOutputMarker,
// CTM_STALE_GRID_EMBARGO_ENABLED }.
function _refreshSerializedSnapshotCache(entry, resp, opts) {
  const {
    source, sid, getSession, marker, requestedWithRolloutHistory, scrollbackRows,
    headlessWorker, recordSessionDiagnostic, _liveRolloutSnapshotComposeDecision,
    _codexRolloutHistoryActive, _composeCodexRolloutResp, _cacheSerializedSnapshot,
    _snapshotOutputMarker, CTM_STALE_GRID_EMBARGO_ENABLED,
  } = opts;
  const staleEventName = source === 'unsubscribe-precache'
    ? 'precache-stale-output-after-request'
    : 'snapshot-stale-output-after-request';
  const composeOpts = source === 'unsubscribe-precache' ? { source } : undefined;
  const cacheOpts = source === 'unsubscribe-precache' ? { source } : undefined;

  const s = getSession(sid);
  const composeLiveRollout = !!s && _liveRolloutSnapshotComposeDecision({
    requestedWithRolloutHistory,
    currentlyActive: _codexRolloutHistoryActive(s, sid),
  });
  if (composeLiveRollout && resp.data) resp = _composeCodexRolloutResp(s, sid, resp, composeOpts);
  let staleSnapshot = false;
  if (s && resp.data) {
    const stored = _cacheSerializedSnapshot(s, resp, marker, cacheOpts);
    staleSnapshot = !!stored.stale;
    if (staleSnapshot) {
      recordSessionDiagnostic(sid, staleEventName, {
        requestId: entry.reqId,
        marker: stored.marker,
        current: stored.current,
      });
    }
  }
  // Stale-grid embargo, final assert-style guard: the PTY can move AGAIN during
  // this serialize's round trip (the request-time coercion in handleSnapshot closes the
  // common case, not every race). If what was actually serialized disagrees with the
  // PTY's grid RIGHT NOW, do not forward it — that is exactly the stale-payload path
  // that re-poisons the client. Kick a background re-serialize at the PTY's
  // current grid so the cache is grid-correct for the next request; re-serializing and
  // forwarding inline would need a second worker round trip, which is not available in
  // this callback, so skip-over-forward is the safe fallback here. Runs identically
  // regardless of `source` -- the embargo protects the CLIENT reading this reply, not
  // just an interactive requester.
  const _sendPtyCols = Number(s?._ptyCols) || 0;
  const _sendPtyRows = Number(s?._ptyRows) || 0;
  const sendGridStale = CTM_STALE_GRID_EMBARGO_ENABLED && !!s && !!resp.data
    && _sendPtyCols > 0 && _sendPtyRows > 0
    && (Number(resp.cols) !== _sendPtyCols || Number(resp.rows) !== _sendPtyRows);
  if (sendGridStale) {
    recordSessionDiagnostic(sid, 'stale-grid-send-blocked', {
      requestId: entry.reqId, respCols: resp.cols || 0, respRows: resp.rows || 0,
      ptyCols: _sendPtyCols, ptyRows: _sendPtyRows, source: 'snapshot-fresh-send',
    });
    headlessWorker.postMessage({ type: 'resize', sessionId: sid, cols: _sendPtyCols, rows: _sendPtyRows });
    const _regridReqId = `${entry.reqId}-regrid`;
    const _onRegridSnap = (regridResp) => {
      if (regridResp.type !== 'serialized' || regridResp.requestId !== _regridReqId) return;
      clearTimeout(_regridHardTimer);
      headlessWorker.off('message', _onRegridSnap);
      const s2 = getSession(sid);
      if (!s2 || !regridResp.data) return;
      // Cache-content parity with the primary path above: rollout mode caches the
      // COMPOSED payload, never the raw viewport serialize.
      const cached = composeLiveRollout ? _composeCodexRolloutResp(s2, sid, regridResp, composeOpts) : regridResp;
      _cacheSerializedSnapshot(s2, cached, _snapshotOutputMarker(s2), cacheOpts);
    };
    // Same leak bound as the primary listener's hard timeout: a dead worker must not
    // strand this listener forever.
    const _regridHardTimer = setTimeout(() => {
      headlessWorker.off('message', _onRegridSnap);
    }, 60000);
    headlessWorker.on('message', _onRegridSnap);
    headlessWorker.postMessage({
      type: 'serialize', sessionId: sid, requestId: _regridReqId,
      scrollback: requestedWithRolloutHistory ? 0 : scrollbackRows,
    });
  }
  return { resp, s, staleSnapshot, sendGridStale };
}

// Called once at boot (mirrors lib/ws/misc.js's configure() pattern).
function configure({
  recordSessionDiagnostic,
  FRAME_PROTOCOL_V2,
  _stateSyncClientLedger,
  _noteTypingInteraction,
  headlessWorker,
  _reportWorkerIpc,
  admitV2ContentRecovery,
  markV2ContentRecoveryConsumed,
  _requestKeyframeGrant,
  _pushSecondarySnapshots,
  geometry,
  frameReceiptResizeDecision,
  _subscribeStateSyncClient,
  _noteKeyframeReqDropped,
  _impliedView,
  isV2ContentRecoveryConsumed,
  normalizeSnapshotScrollbackRows,
  sendTerminalSessionUnavailableSnapshot,
  isMemdaLikeSession,
  _sendMemdaSessionHistory,
  _sendMemdaHistoryErrorFrame,
  _wsSend,
  _maybeAutoStartDeferredRestore,
  sendDeferredRestoreStatus,
  CTM_PREWARM_INTERACTIVE_GATE,
  _interactiveSerializePending,
  _resolveRestoredHeadlessRequestGrid,
  decideServeGrid,
  CTM_STALE_GRID_EMBARGO_ENABLED,
  _admitStaleGridServe,
  _sendRestoredScrollbackSnapshotFile,
  _ensureScrollbackTailCache,
  cachedSnapshotMatchesAuthority,
  _serializedSnapshotIsBlank,
  sendCachedSnapshot,
  _snapshotOutputMarker,
  _codexRolloutHistoryActive,
  _liveRolloutSnapshotComposeDecision,
  _composeCodexRolloutResp,
  _cacheSerializedSnapshot,
  _wsClientAsset,
  _coalesceSnapshotSynchronizedFrames,
  _restoreMirrorToPtyGridAfterSerialize,
  _observeSessionRuntimePaint,
  // The readiness
  // ledger and a hostId lookup, injected the same way as every other server.js
  // collaborator here -- never a process global. `_reviveUnresponsiveHost` is
  // server.js's own kill/cap decision (next to `_shutdownOrphanHost`); this
  // module only calls it on a verdict, never decides the outcome itself.
  hostHealth,
  sessionHostManager,
  _reviveUnresponsiveHost,
  // Literals made injectable (minimal change) so a test can drive the
  // ledger to a verdict in milliseconds instead of waiting out the real 60s.
  SNAPSHOT_SOFT_TIMEOUT_MS = 8000,
  SNAPSHOT_HARD_TIMEOUT_MS = 60000,
} = {}) {
  _deps = {
    recordSessionDiagnostic,
    FRAME_PROTOCOL_V2,
    _stateSyncClientLedger,
    _noteTypingInteraction,
    headlessWorker,
    _reportWorkerIpc,
    admitV2ContentRecovery,
    markV2ContentRecoveryConsumed,
    _requestKeyframeGrant,
    _pushSecondarySnapshots,
    geometry,
    frameReceiptResizeDecision,
    _subscribeStateSyncClient,
    _noteKeyframeReqDropped,
    _impliedView,
    isV2ContentRecoveryConsumed,
    normalizeSnapshotScrollbackRows,
    sendTerminalSessionUnavailableSnapshot,
    isMemdaLikeSession,
    _sendMemdaSessionHistory,
    _sendMemdaHistoryErrorFrame,
    _wsSend,
    _maybeAutoStartDeferredRestore,
    sendDeferredRestoreStatus,
    CTM_PREWARM_INTERACTIVE_GATE,
    _interactiveSerializePending,
    _resolveRestoredHeadlessRequestGrid,
    decideServeGrid,
    CTM_STALE_GRID_EMBARGO_ENABLED,
    _admitStaleGridServe,
    _sendRestoredScrollbackSnapshotFile,
    _ensureScrollbackTailCache,
    cachedSnapshotMatchesAuthority,
    _serializedSnapshotIsBlank,
    sendCachedSnapshot,
    _snapshotOutputMarker,
    _codexRolloutHistoryActive,
    _liveRolloutSnapshotComposeDecision,
    _composeCodexRolloutResp,
    _cacheSerializedSnapshot,
    _wsClientAsset,
    _coalesceSnapshotSynchronizedFrames,
    _restoreMirrorToPtyGridAfterSerialize,
    _observeSessionRuntimePaint,
    hostHealth,
    sessionHostManager,
    _reviveUnresponsiveHost,
    SNAPSHOT_SOFT_TIMEOUT_MS,
    SNAPSHOT_HARD_TIMEOUT_MS,
  };
}

// The ack relay is plain and unconditional -- no proof
// construction, no superseded/unverified release-only rewrite (the emitter, frame-emitter.js,
// ignores any such field on its 'ack' case), no fence exit. The ack relay's sessionId/clientId/
// generation/seq fields are the whole wire contract; ctx.ws's own workerAckedSeqBySession map, the
// 'ack-received' typing stage and the ledger's noteAckReceived stay as diagnostics/liveness.
function handleAck(ctx, msg) {
  const {
    _stateSyncClientLedger,
    _noteTypingInteraction,
    headlessWorker,
  } = _deps;
        if (msg.id) {
          const ackSeq = Number(msg.seq || 0);
          // measure the frame's MAIN-side round trip BEFORE noteAckReceived
          // forgets the ledger's sentAt for this seq. -1 means "no evidence" (a seq the ledger
          // never recorded, or one already retired), never a fabricated 0 ms.
          const sentAt = Number(_stateSyncClientLedger.sentAtFor?.({
            clientId: ctx.ws.clientId || '',
            socketGeneration: ctx.ws.socketGeneration || 0,
            sessionId: msg.id,
            seq: ackSeq,
          }) || 0);
          const mainRttMs = sentAt > 0 ? Math.max(0, Date.now() - sentAt) : -1;
          _stateSyncClientLedger.noteAckReceived({
            clientId: ctx.ws.clientId || '',
            socketGeneration: ctx.ws.socketGeneration || 0,
            sessionId: msg.id,
            seq: ackSeq,
            gridRevision: Number(msg.gridRevision || 0),
          });
          ctx.ws.lastClientHealthBeatAt = Date.now();
          for (const interactionId of (Array.isArray(msg.interactionIds) ? msg.interactionIds : []).slice(0, 16)) {
            _noteTypingInteraction({
              interactionId,
              stage: 'ack-received',
              at: Date.now(),
              frameSeq: Number(msg.seq || 0),
              clientReported: true,
              sessionId: msg.id,
              clientId: ctx.ws.clientId || '',
              socketGeneration: Number(ctx.ws.socketGeneration || 0),
            });
          }
          headlessWorker.postMessage({
            type: 'ack', sessionId: msg.id, seq: Number(msg.seq || 0),
            clientId: ctx.ws.clientId || '', socketGeneration: Number(ctx.ws.socketGeneration || 0),
            mainRttMs,
          });
 // record the worker-reported
          // ackedSeq for this delivery on the socket itself -- _admitStaleGridServe reads this
          // instead of the ledger's ackReceivedSeq.
          if (!(ctx.ws._workerAckedSeqBySession instanceof Map)) {
            ctx.ws._workerAckedSeqBySession = new Map();
          }
          ctx.ws._workerAckedSeqBySession.set(msg.id, ackSeq);
        }
        return;

}

// The client refused every state-sync frame that
// arrived before its bootstrap base and says so here -- { type: 'frame-superseded', id, seq } names
// the highest seq it threw away. RELEASE-ONLY flow control, relayed to the headless worker exactly
// like `ack`: no ledger write, no proof, no fence exit -- the emitter's onSupersededByBootstrap is
// the only place that decides whether the named seq belongs to a live delivery's window. The shape
// is validated here (a non-string id or a non-finite/non-positive seq is dropped, never relayed).
function handleFrameSuperseded(ctx, msg) {
  const { headlessWorker } = _deps;
  if (typeof msg.id !== 'string' || !msg.id) return;
  const seq = Number(msg.seq);
  if (!Number.isFinite(seq) || seq <= 0) return;
  headlessWorker.postMessage({
    type: 'frame-superseded', sessionId: msg.id, seq,
    clientId: ctx.ws.clientId || '', socketGeneration: Number(ctx.ws.socketGeneration || 0),
  });
}

// Record WHY a NACK was
// sent, once per (socket, sessionId, disposition) per NACK_DIAG_THROTTLE_MS -- so a client stuck
// NACKing for 35 minutes produces a handful of rows, not thousands, while a genuinely NEW
// disposition (a real state change) is never swallowed: its own window starts empty, so its
// first row is always kept. Pure observability: does not change grant/push/heal control flow.
//
// The throttle used to key on the LAST disposition for the session, so
// `!prior || prior.disposition !== disposition` made ALTERNATION a bypass -- a client flipping
// between two dispositions every 4 ms recorded EVERY NACK (hundreds of rows/s), the exact
// cardinality this throttle exists to bound. Each disposition now owns its own 60 s window
// keyed independently, so alternation costs one row per disposition per window, not one per NACK.
function _recordNackDiagnostic(ctx, msg, disposition, recordSessionDiagnostic) {
  if (typeof recordSessionDiagnostic !== 'function') return;
  const sessionId = msg.id;
  const state = ctx.ws._nackDiagState instanceof Map
    ? ctx.ws._nackDiagState
    : (ctx.ws._nackDiagState = new Map());
  const now = Date.now();
  // Separator is the two-character ESCAPE '\u0000', never a literal NUL byte in this source
  // file -- git would then treat the whole module as binary and hide its diffs (pinned by
  // tests/approval-breaker.test.js). A session id can never contain it, so the (session,
  // disposition) key is unambiguous.
  const throttleKey = `${sessionId}\u0000${disposition}`;
  const prior = state.get(throttleKey);
  if (prior && (now - Number(prior.at || 0)) < NACK_DIAG_THROTTLE_MS) return;
  state.set(throttleKey, { at: now });
  // One entry per (session, disposition) this socket has ever NACKed. The disposition vocabulary
  // is a small fixed set and a socket subscribes to a bounded number of sessions, so this cannot
  // grow with NACK volume -- the cap is belt-and-braces against a client inventing dispositions.
  while (state.size > 256) state.delete(state.keys().next().value);

  const boundedNackNumber = (value, absent = 0) => {
    if (value === undefined || value === null) return absent;
    const numeric = Number(value);
    return Number.isFinite(numeric)
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(numeric)))
      : 0;
  };
  const baseSeq = boundedNackNumber(msg.baseSeq, null);
  const clientLastSeq = boundedNackNumber(msg.clientLastSeq, null);
  const kind = baseSeq !== null
    ? (baseSeq === 0 ? 'keyframe' : 'delta')
    : (msg.kind ? String(msg.kind).slice(0, 16) : 'unknown');

  recordSessionDiagnostic(sessionId, 'state-sync-nack-blocked', {
    clientId: String(ctx.ws.clientId || ''),
    socketGeneration: Number(ctx.ws.socketGeneration || 0),
    seq: Number(msg.seq || 0),
    kind,
    disposition,
    class: classifyNackDisposition(disposition),
    baseSeq,
    clientLastSeq,
    frameCols: boundedNackNumber(msg.cols),
    frameRows: boundedNackNumber(msg.rows),
    fenceCols: boundedNackNumber(msg.fence?.viewportCols),
    fenceRows: boundedNackNumber(msg.fence?.viewportRows),
    recoveryAllowed: msg.recoveryAllowed === true,
    supervisorState: String(msg.fence?.supervisor?.state || '').slice(0, 16),
  });
}

// The browser never sends a NACK any more -- a
// not-yet-reloaded old tab still might, so the wire registration stays, but it is now a pure
// diagnostic: one rate-limited row, no fence, no client-fault episode/squelch/send, no worker
// posts, no v2 content-recovery admission, no secondary snapshot push. Everything this used to
// drive (fence exit, recovery admission, secondary push) is gone with the mechanisms that read it.
function handleNack(ctx, msg) {
  const { recordSessionDiagnostic } = _deps;
  if (process.env.CTM_FRAME_NACK !== '0' && msg.id) {
    const disposition = String(msg.disposition || '').slice(0, 64);
    _recordNackDiagnostic(ctx, msg, disposition, recordSessionDiagnostic);
  }
}

//
// process-lifetime exit counters for the frame-receipt path. They make a receipt that dies before
// its stage is recorded visible: otherwise a hub-typed keystroke reads "unpainted" in the box's
// typing-latency rollup (last
// stage ack-received); the browser's `painted` stamp only ever arrives through handleFrameReceipt,
// so these counts name the stage a receipt dies at (`received` minus the other buckets = still
// inside the handler). INSTRUMENTATION ONLY: no receipt is admitted, refused, or shaped differently
// because of them, and nothing here reads or writes the per-peer rate limiter (server.js owns that
// refusal diagnostic). Read out through `GET /api/diagnostics/receipt-exits`; reset only by
// resetFrameReceiptExitCountsForTest().
const _frameReceiptExitCounts = {
  // every call into handleFrameReceipt that carries a msg.id.
  received: 0,
  // the existing stale-generation early return below.
  staleGeneration: 0,
  // receipts whose disposition maps to no trace stage (traceStage === ''), including the
  // not-in-the-`allowed` set early return, which maps to no stage by definition.
  noTraceStage: 0,
  // traceStage set, but msg.interactionIds absent or empty -- no _noteTypingInteraction call issued.
  noInteractionIds: 0,
  // traceStage set and at least one _noteTypingInteraction call issued.
  stamped: 0,
  // subset of `stamped` whose traceStage is 'painted'.
  paintedStamped: 0,
  // subset of `noInteractionIds` whose traceStage is 'painted'.
  paintedNoInteractionIds: 0,
};

// Shallow copy: the live object is module-private, so a caller can never write it by accident.
function getFrameReceiptExitCounts() {
  return { ..._frameReceiptExitCounts };
}

function resetFrameReceiptExitCountsForTest() {
  for (const key of Object.keys(_frameReceiptExitCounts)) _frameReceiptExitCounts[key] = 0;
}

function handleFrameReceipt(ctx, msg) {
  const {
    recordSessionDiagnostic,
    _stateSyncClientLedger,
    _noteTypingInteraction,
    geometry,
    _requestKeyframeGrant,
    _observeSessionRuntimePaint,
  } = _deps;
        if (!msg.id) return;
        _frameReceiptExitCounts.received += 1;
        const receiptSocketGeneration = Number(msg.socketGeneration || 0);
        if (receiptSocketGeneration > 0
            && receiptSocketGeneration !== Number(ctx.ws.socketGeneration || 0)) {
          _frameReceiptExitCounts.staleGeneration += 1;
          recordSessionDiagnostic(msg.id, 'state-sync-stale-frame-receipt', {
            receiptSocketGeneration,
            socketGeneration: Number(ctx.ws.socketGeneration || 0),
            seq: Number(msg.seq || 0),
          });
          return;
        }
        const disposition = String(msg.disposition || '').slice(0, 64);
        const allowed = new Set([
          'received', 'apply-started', 'applied', 'painted', 'buffered', 'rejected-stale-seed',
          'rejected-stale-generation', 'rejected-stale-epoch',
          'rejected-grid', 'rejected-desync', 'reseed', 'rejected-local-restore', 'rejected-dims',
          'rejected-transform-error', 'rejected-apply-error', 'apply-timeout',
        ]);
        // An unrecognised disposition exits here and produces no trace stage, so it belongs in
        // the same bucket as the dispositions that map to '' below -- this is exactly the "where did
        // the receipt die" reading the counters exist for.
        if (!allowed.has(disposition)) {
          _frameReceiptExitCounts.noTraceStage += 1;
          return;
        }
        const serverReceivedAt = Date.now();
        maybePersistFrameApplyReceipt(msg.id, msg, disposition, recordSessionDiagnostic, serverReceivedAt);
        const reportedClientAt = Number(msg.clientAt || 0);
        const clientAt = Number.isFinite(reportedClientAt)
          && Math.abs(reportedClientAt - serverReceivedAt) <= 5 * 60 * 1000
          ? reportedClientAt
          : serverReceivedAt;
        // Liveness stamps and the ledger's noteReceipt are
        // unconditional now -- the apply-timeout heal-input shaping (withholding them so the heal
        // ladder wouldn't see a stuck client as live) was gate machinery that is deleted; nothing
        // downstream reads that distinction any more.
        ctx.ws.lastClientHealthBeatAt = serverReceivedAt;
        ctx.ws.lastStateSyncReceiptAt = serverReceivedAt;
        ctx.ws._lastReceiptDisposition = disposition;
        if (disposition === 'applied' || disposition === 'painted') {
          ctx.ws._lastAppliedStateSyncReceiptAt = serverReceivedAt;
        }
        _stateSyncClientLedger.noteReceipt({
          clientId: ctx.ws.clientId || '',
          socketGeneration: ctx.ws.socketGeneration || 0,
          sessionId: msg.id,
          seq: Number(msg.seq || 0),
          disposition,
        });
        const ledgerEvent = {
          clientId: ctx.ws.clientId || '',
          socketGeneration: ctx.ws.socketGeneration || 0,
          sessionId: msg.id,
          seq: Number(msg.seq || 0),
          queuedBytes: Number(msg.queuedBytes || 0),
          queueDepth: Number(msg.queueDepth || 0),
          outstandingBytes: Number(msg.outstandingBytes || 0),
          reservedInteractiveBytes: Number(msg.reservedInteractiveBytes || 0),
          activeLoafMs: Number(msg.activeLoafMs || 0),
        };
        if (disposition === 'received') _stateSyncClientLedger.noteReceived(ledgerEvent);
        else if (disposition === 'apply-started') _stateSyncClientLedger.noteApplyStarted(ledgerEvent);
        else if (disposition === 'applied') _stateSyncClientLedger.noteApplied(ledgerEvent);
        else if (disposition === 'painted') _stateSyncClientLedger.notePainted(ledgerEvent);
        const traceStage = disposition === 'received'
          ? 'socket-received'
          : disposition === 'apply-started'
            ? 'apply-started'
          : disposition === 'applied'
            ? 'applied'
            : disposition === 'painted'
              ? 'painted'
              : '';
        if (traceStage) {
          // The exact ids the loop below will visit, so the counter reads "a call was issued"
          // -- a missing/empty interactionIds (or one whose entries all fall past the 16-id cap)
          // means the receipt reached this stage server-side but named no keystroke to stamp.
          const interactionIds = (Array.isArray(msg.interactionIds) ? msg.interactionIds : []).slice(0, 16);
          if (interactionIds.length > 0) {
            _frameReceiptExitCounts.stamped += 1;
            if (traceStage === 'painted') _frameReceiptExitCounts.paintedStamped += 1;
          } else {
            _frameReceiptExitCounts.noInteractionIds += 1;
            if (traceStage === 'painted') _frameReceiptExitCounts.paintedNoInteractionIds += 1;
          }
          for (const interactionId of interactionIds) {
            _noteTypingInteraction({
              interactionId,
              stage: traceStage,
              at: clientAt,
              clientReported: true,
              clientAt,
              serverReceivedAt,
              sessionId: msg.id,
              clientId: ctx.ws.clientId || '',
              socketGeneration: Number(ctx.ws.socketGeneration || 0),
              frameSeq: Number(msg.seq || 0),
              queuedBytes: ledgerEvent.queuedBytes,
              queueDepth: ledgerEvent.queueDepth,
              outstandingBytes: ledgerEvent.outstandingBytes,
              reservedInteractiveBytes: ledgerEvent.reservedInteractiveBytes,
              activeLoafMs: ledgerEvent.activeLoafMs,
            });
          }
        } else {
          // A disposition that reached this point but maps to no stage (buffered,
          // rejected-*, reseed, ...) -- the receipt was admitted and handled, yet can never stamp a
          // typing-interaction stage, so this is the bucket that explains an unpainted rollup.
          _frameReceiptExitCounts.noTraceStage += 1;
        }
        // The worker's emitter takes no 'frame-receipt' input (empty case,
        // lib/headless-term-service.js) -- the post is dead, deleted with the sender.
        if (disposition === 'painted') {
          if (typeof _observeSessionRuntimePaint === 'function') _observeSessionRuntimePaint(ctx.ws, msg);
        }
        // Every rejected-* disposition is now just the plain keyframe relay through the
        // 250 ms floor (handleKeyframeReq's KEYFRAME_FLOOR_MS via _requestKeyframeGrant) -- no
        // fence, no converge/secondary-push branching, no primary-vs-secondary distinction.
        if (disposition === 'rejected-stale-seed') {
          _requestKeyframeGrant(ctx.ws, msg.id, {
            priority: true,
            requestToken: String(msg.requestToken || ''),
          });
        } else if ((disposition === 'rejected-grid' || disposition === 'rejected-dims'
            || disposition === 'rejected-desync' || disposition === 'reseed')
            && Number(msg.cols) > 0 && Number(msg.rows) > 0) {
          geometry.recordDimensions(ctx.ws, msg.id, Number(msg.cols), Number(msg.rows), 'receipt');
          _requestKeyframeGrant(ctx.ws, msg.id, {
            priority: true,
            requestToken: String(msg.requestToken || ''),
          });
        }
        return;

}

// A keyframe-req can fail to relay in exactly ONE way now --
// an unknown session (diag + return), the same as a closed socket falling out of
// _requestKeyframeGrant's own missing-connection guard. No visibility refusal, no client-hidden NACK, no
// token-supersession NACK, no 15s/2s throttle, no dev-fault swallow. Every admitted request
// relays through _requestKeyframeGrant's 250 ms trailing floor (server.js) -- never dropped,
// never NACKed.
function handleKeyframeReq(ctx, msg) {
  const getSession = ctx.getSession;
  const {
    _subscribeStateSyncClient,
    _noteKeyframeReqDropped,
    _impliedView,
    FRAME_PROTOCOL_V2,
    _requestKeyframeGrant,
    recordSessionDiagnostic,
  } = _deps;
  if (!msg.id) return;
  // Auto-attach on keyframe-req: a client's request is asking to receive it, but
  // planFrameFanout drops frames for clients missing from attachment authority
  // (a frozen terminal can result
  // from exactly this gap) — see tests/create-subscribe-race.test.js.
  if (!getSession(msg.id)) {
    recordSessionDiagnostic(msg.id, 'keyframe-req-unknown-session', {
      clientId: String(ctx.ws?.clientId || '').slice(0, 12),
      socketGeneration: Number(ctx.ws?.socketGeneration || 0),
    });
    _noteKeyframeReqDropped(msg.id, ctx.ws, 'unknown-session');
    return;
  }
 // a keyframe request
  // for a session this socket is not viewing is a client bug -- the server adds it to
  // ctx.ws.viewing, serves the request, and records the bug so it stays visible.
  // through server.js's ONE _impliedView helper, which also pushes the new viewer set to the
  // worker (set-viewing) -- writing the socket's viewing set here directly left the worker's viewer set empty,
  // so the session got the one requested keyframe and then every frame was suppressed.
  _impliedView(ctx.ws, msg.id, 'keyframe-req');
  _subscribeStateSyncClient(ctx.ws, msg.id, 'keyframe-req');
  const deliveredSurfaceEpoch = Number(ctx.ws._lastFrameSurfaceEpochBySession?.get(msg.id) || 0);
  // The isV2ContentRecoveryConsumed check that used to run
  // here was diagnostic-only even before (not a gate on the client's OWN
  // keyframe request") and its 'content-recovery-epoch-consumed' event had no reader -- deleted.
  // deliveredSurfaceEpoch itself stays: it still feeds contentRecoveryEpoch below, which the
  // worker's reqCtx still carries through to frame-emitter.js (grep-verified: onKeyframeReq
  // itself does not read ctx.contentRecoveryEpoch -- the pending-keyframe registry is gone
  // that used to be its only reader; the field is now report-only pass-through).
  _requestKeyframeGrant(ctx.ws, msg.id, {
    requestToken: msg.requestToken,
    // Key a v2 client's own
    // recovery request to the surface epoch it was actually delivered, same as the NACK
    // path above -- otherwise a baseline-class recovery via keyframe-req is keyed at 0
    // and can mismatch the admission ledger's expectedEpoch.
    contentRecoveryEpoch: ctx.ws.frameProtocol === FRAME_PROTOCOL_V2 ? deliveredSurfaceEpoch : 0,
    reason: String(msg.reason || '').slice(0, 48), // report-only
    // Forward the client's committed baseline seq ONLY when it is a valid
    // non-negative safe integer, so "absent" (an old client, served exactly as today) stays
    // distinguishable from 0 (a current client that genuinely holds no baseline yet).
    ...(Number.isSafeInteger(msg.haveSeq) && msg.haveSeq >= 0 ? { haveSeq: msg.haveSeq } : {}),
  });
}

function handleSnapshot(ctx, msg) {
  const getSession = ctx.getSession;
  const {
    normalizeSnapshotScrollbackRows,
    sendTerminalSessionUnavailableSnapshot,
    isMemdaLikeSession,
    recordSessionDiagnostic,
    _sendMemdaSessionHistory,
    _sendMemdaHistoryErrorFrame,
    _wsSend,
    _maybeAutoStartDeferredRestore,
    sendDeferredRestoreStatus,
    CTM_PREWARM_INTERACTIVE_GATE,
    _interactiveSerializePending,
    _resolveRestoredHeadlessRequestGrid,
    decideServeGrid,
    CTM_STALE_GRID_EMBARGO_ENABLED,
    _admitStaleGridServe,
    _sendRestoredScrollbackSnapshotFile,
    _ensureScrollbackTailCache,
    cachedSnapshotMatchesAuthority,
    _serializedSnapshotIsBlank,
    sendCachedSnapshot,
    headlessWorker,
    _snapshotOutputMarker,
    _codexRolloutHistoryActive,
    _liveRolloutSnapshotComposeDecision,
    _composeCodexRolloutResp,
    _cacheSerializedSnapshot,
    _wsClientAsset,
    _coalesceSnapshotSynchronizedFrames,
    _restoreMirrorToPtyGridAfterSerialize,
    hostHealth,
    sessionHostManager,
    _reviveUnresponsiveHost,
    SNAPSHOT_SOFT_TIMEOUT_MS,
    SNAPSHOT_HARD_TIMEOUT_MS,
  } = _deps;
        // Phase 2: request serialized terminal state for tab-switch restore.
        // Fast path: if we have a pre-cached snapshot (from unsubscribe), send
        // it immediately and ALSO request a fresh one. (Note: the equivalent
        // attach handler path now skips fresh on pristine cache to eliminate
        // double-render. We deliberately keep the dual-send here because this
        // case is hit by the client's 3s retry timer when the previous attach
        // response was lost — under that scenario the extra fresh frame is the
        // recovery path, not redundant work.)
        if (!msg.id) return;
        const _snapScrollbackRows = normalizeSnapshotScrollbackRows(msg.scrollback);
        const _snapSession = getSession(msg.id);
        if (!_snapSession) {
          sendTerminalSessionUnavailableSnapshot(ctx.ws, msg.id, 'snapshot', msg);
          return;
        }
        if (isAcpSession(_snapSession)) {
          // A conv-only ACP session has no PTY and no terminal snapshot. Answer with the
          // same empty not-terminal frame the Memda redirect uses, but WITHOUT the Memda history
          // call (dsh history is CTM's own transcript, delivered by the session stream).
          if (ctx.ws.readyState === 1) {
            _wsSend(ctx.ws, JSON.stringify({
              type: 'snapshot',
              id: msg.id,
              data: null,
              notTerminal: true,
              restoreSource: 'snapshot-acp-no-terminal',
              clientRestoreSeq: msg.clientRestoreSeq,
            }));
          }
          return;
        }
        if (isMemdaLikeSession(_snapSession)) {
          recordSessionDiagnostic(msg.id, 'memda-snapshot-history-redirect', {
            source: msg.restoreSource || 'snapshot',
            deferred: !!_snapSession._restoreDeferred,
            autoStartRestore: !!msg.autoStartRestore,
            clients: Array.isArray(_snapSession.clients) ? _snapSession.clients.length : 0,
          });
          _sendMemdaSessionHistory(ctx.ws, _snapSession.id || msg.id, {
            limit: msg.limit,
            historyRequestId: msg.historyRequestId,
            source: 'snapshot-history-redirect',
          }).catch((error) => _sendMemdaHistoryErrorFrame(ctx.ws, _snapSession.id || msg.id, msg, error));
          if (ctx.ws.readyState === 1) {
            _wsSend(ctx.ws, JSON.stringify({
              type: 'snapshot',
              id: msg.id,
              data: null,
              notTerminal: true,
              restoreSource: 'snapshot-memda-history-redirect',
              clientRestoreSeq: msg.clientRestoreSeq,
            }));
          }
          return;
        }
        if (_snapSession) _snapSession._snapshotScrollbackRows = _snapScrollbackRows;
        if (_snapSession?._restoreDeferred) {
          const starting = _maybeAutoStartDeferredRestore(_snapSession, msg, 'snapshot', ctx.ws);
          sendDeferredRestoreStatus(ctx.ws, _snapSession, msg.id, msg.cols, msg.rows, 'snapshot', {
            scrollbackRows: _snapScrollbackRows,
            clientRestoreSeq: msg.clientRestoreSeq,
            restoreSource: 'snapshot-deferred-cache',
            starting,
          });
          return;
        }
        const _ws = ctx.ws;
        const _sid = msg.id;
        const _snapGrid = _resolveRestoredHeadlessRequestGrid(_snapSession, msg, 'snapshot', { prewarm: !!msg.prewarm });
        // Stale-grid embargo: a requested grid that disagrees with the CURRENT PTY grid is
        // stale by definition (the client had been dragged back to a superseded grid by an
        // activation seed re-application and asked for a snapshot at it while the PTY had already
        // moved on). Coerce to the PTY's grid here, upstream of BOTH the cached-snapshot dims
        // check and the fresh headless serialize below, so neither ever honors the stale ask.
        if (_snapSession) {
          const _snapServed = decideServeGrid({
            reqCols: _snapGrid.cols, reqRows: _snapGrid.rows,
            ptyCols: Number(_snapSession._ptyCols) || 0, ptyRows: Number(_snapSession._ptyRows) || 0,
            embargoEnabled: CTM_STALE_GRID_EMBARGO_ENABLED,
          });
          if (_snapServed.coerced) {
 // a
            // circuit breaker on top of the coercion itself — decideServeGrid has no memory, so
            // without this the SAME client asking for the SAME stale grid gets a fresh ~22KB
            // serialize every single request, over and over. Serve at most once
            // per backoff window; a client that starts acking again drops the throttle
            // immediately (see lib/stale-grid-embargo.js's decideStaleGridThrottle).
            if (!_admitStaleGridServe(msg.id, ctx.ws, _snapServed.cols, _snapServed.rows)) return;
            recordSessionDiagnostic(msg.id, 'stale-grid-request-coerced', {
              requestedCols: _snapGrid.cols || 0, requestedRows: _snapGrid.rows || 0,
              ptyCols: _snapServed.cols, ptyRows: _snapServed.rows, source: 'snapshot',
            });
            _snapGrid.cols = _snapServed.cols;
            _snapGrid.rows = _snapServed.rows;
          }
        }
        if (msg.stateSyncScrollbackSeed === true && _sendRestoredScrollbackSnapshotFile(_ws, _snapSession, _sid, _snapGrid.cols, _snapGrid.rows, 'snapshot', {
          clientRestoreSeq: msg.clientRestoreSeq,
          requireDimsMatch: true,
          restoreReason: 'scrollback-file-seed',
          scrollbackRows: _snapScrollbackRows,
        })) {
          return;
        }
        if (_snapSession) _ensureScrollbackTailCache(_snapSession);
        if (typeof _snapSession?._flushHeadlessFeed === 'function') _snapSession._flushHeadlessFeed();
        if (_snapSession && _snapSession._cachedSnapshot && (cachedSnapshotMatchesAuthority(_snapSession, _snapGrid.cols, _snapGrid.rows) || msg.allowMismatchedCache)
            // Never ship a BLANK cached snapshot during codex's silent resume-load — it would
            // dismiss the client's loading overlay and blank the tab for the rest of the load.
            && !(_snapSession._resumeLoading && _serializedSnapshotIsBlank(_snapSession._cachedSnapshot))) {
          // Send cached snapshot instantly — zero latency.
          // Do NOT consume the cache: if the client retries (because the fresh
          // serialize timed out), the second request would otherwise hit the
          // same slow worker and leave the tab blank. Leaving the cache intact
          // means every retry gets at least the last-known-good state; the
          // cache is refreshed below when a fresh serialize response arrives.
          sendCachedSnapshot(ctx.ws, _snapSession, msg.id, _snapGrid.cols, _snapGrid.rows, 'snapshot', {
            allowMismatched: !!msg.allowMismatchedCache,
            allowDirty: !!_snapSession._cachedSnapshotInterim,
            scrollbackRows: _snapScrollbackRows,
            clientRestoreSeq: msg.clientRestoreSeq,
          });
        }
        // A host
        // already verdicted unresponsive-capped gets NO further RPCs -- posting a
        // serialize to it would just burn another hard-timeout wait for a host the
        // crash cap has already refused to kill. Answer with the same
        // {data:null,timedOut:true} shape the soft/hard timers use below and skip
        // straight past the worker post.
        const _snapHostId = sessionHostManager?.hostIdForSession?.(_sid) || null;
        if (_snapHostId && hostHealth?.verdict?.(_snapHostId) === 'unresponsive-capped') {
          recordSessionDiagnostic(_sid, 'host-unresponsive-capped-serialize-skipped', { hostId: _snapHostId });
          if (_ws.readyState === 1) _wsSend(_ws, JSON.stringify({ type: 'snapshot', id: _sid, data: null, timedOut: true, clientRestoreSeq: msg.clientRestoreSeq, restoreSource: 'snapshot' }));
          return;
        }
        // Always request fresh snapshot from headless worker
        if (_snapGrid.cols && _snapGrid.rows) {
          headlessWorker.postMessage({ type: 'resize', sessionId: msg.id, cols: _snapGrid.cols, rows: _snapGrid.rows });
        }
        const _snapOutputMarker = _snapshotOutputMarker(_snapSession);
        const _useRolloutHistory = _codexRolloutHistoryActive(_snapSession, _sid);
        // Coalesce every
        // concurrent snapshot request for this (session, grid) onto ONE in-flight
        // 'serialize' RPC instead of each caller posting + timing its own -- see
        // `_attachOrPostSerialize` above. A
        // DIFFERENT call site (lib/ws/lifecycle.js's pre-cache) can land on this
        // same (session, grid) key and become the entry's creator instead of this
        // handler -- so this waiter carries its OWN onSoftTimeout/onReply/
        // onHardTimeout (this handler's exact pre-refactor send logic) rather than
        // relying on whichever caller happened to create the entry. Only the
        // cache refresh (`refreshCache`, entryHooks-only) is genuinely shared and
        // safe to run once regardless of who created the entry.
        _attachOrPostSerialize(_sid, _snapGrid.cols, _snapGrid.rows, {
          ws: _ws,
          msg,
          // Soft (8s): tell THIS client we're slow so it can retry, but the
          // listener (owned by the entry, not this waiter) stays registered.
          onSoftTimeout: (entry) => {
            recordSessionDiagnostic(_sid, 'snapshot-soft-timeout', { requestId: entry.reqId, cols: entry.cols || 0, rows: entry.rows || 0 });
            console.warn(`[snapshot] Headless worker soft-timeout for session ${_sid.slice(0, 8)} (reqId=${entry.reqId}) — keeping listener for late response`);
            if (_ws.readyState === 1) _wsSend(_ws, JSON.stringify({ type: 'snapshot', id: _sid, data: null, timedOut: true, clientRestoreSeq: msg.clientRestoreSeq, restoreSource: 'snapshot' }));
          },
          // Hard (60s): recordMiss/revive/listener-removal are handled generically
          // by the coalescer (exactly once per coalesced request) -- this hook only
          // owns this handler's own diagnostic line.
          onHardTimeout: (entry) => {
            recordSessionDiagnostic(_sid, 'snapshot-hard-timeout', { requestId: entry.reqId, cols: entry.cols || 0, rows: entry.rows || 0 });
            console.warn(`[snapshot] Headless worker HARD timeout for session ${_sid.slice(0, 8)} (reqId=${entry.reqId}) — listener removed`);
          },
          onReply: (entry, refreshed) => {
            // `refreshed` is null when the shared cache refresh threw -- the
            // waiter is still fanned out to (never stranded), it just has nothing
            // to forward.
            if (!refreshed) return;
            const { resp, s, staleSnapshot, sendGridStale } = refreshed;
            if (staleSnapshot || sendGridStale) {
              // A null stale acknowledgement completes the client's restore request without replaying bytes.
              if (_ws.readyState === 1) _wsSend(_ws, JSON.stringify({
                type: 'snapshot',
                id: _sid,
                data: null,
                stale: true,
                clientRestoreSeq: msg.clientRestoreSeq,
                restoreSource: 'snapshot',
                snapshotRequestId: entry.reqId,
              }));
              return;
            }
            recordSessionDiagnostic(_sid, entry.softTimedOut ? 'snapshot-late-fresh-send' : 'snapshot-fresh-send', {
              requestId: entry.reqId,
              clientAsset: _wsClientAsset(_ws),
              cols: resp.cols || 0,
              rows: resp.rows || 0,
              bytes: String(resp.data || '').length,
              stale: staleSnapshot,
            });
            // Forward only if no PTY bytes landed after this serialize request.
            // Otherwise the frame is stale relative to live output and replaying
            // it creates the visible old/new terminal flicker.
            if (!sendGridStale && !staleSnapshot && _ws.readyState === 1 && resp.data
                // Suppress a blank fresh serialize while codex is still in its silent resume-load
                // (mirror empty ⇒ blank grid). Sending it would tear down the loading overlay; the
                // client keeps the overlay until a real frame clears session._resumeLoading.
                && !(s && s._resumeLoading && _serializedSnapshotIsBlank(resp.data))) {
              const snapshotData = _coalesceSnapshotSynchronizedFrames(resp.data);
              _wsSend(_ws, JSON.stringify({
                type: 'snapshot',
                id: _sid,
                data: snapshotData,
                ptyCols: resp.cols,
                ptyRows: resp.rows,
                scrollback: resp.scrollback,
                clientRestoreSeq: msg.clientRestoreSeq,
                restoreSource: 'snapshot',
                restoreReason: 'fresh-snapshot',
                codexRolloutComposed: resp.codexRolloutComposed || undefined,
                frameOwnedViewport: resp.frameOwnedViewport || undefined,
                terminalDisplayMode: resp.terminalDisplayMode || undefined,
                renderProjection: resp.renderProjection || undefined,
                snapshotScrollbackFp: resp.snapshotScrollbackFp || undefined,
                snapshotViewportOffset: resp.snapshotViewportOffset || 0,
                snapshotMarker: _snapOutputMarker || undefined,
                snapshotCurrentMarker: _snapshotOutputMarker(s),
                snapshotRequestId: entry.reqId,
                fp: resp.fp,
              }));
              if (entry.softTimedOut) console.log(`[snapshot] Late snapshot arrived for ${_sid.slice(0, 8)} after soft timeout — sent to client to repair blank terminal`);
            }
          },
        }, {
          headlessWorker,
          hostHealth,
          hostId: _snapHostId,
          _reviveUnresponsiveHost,
          softMs: SNAPSHOT_SOFT_TIMEOUT_MS,
          hardMs: SNAPSHOT_HARD_TIMEOUT_MS,
          makeReqId: () => `snap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          // The two request inputs (besides session+grid) that change the
          // reply, so the coalescing key can only merge identical requests.
          scrollbackRows: _useRolloutHistory ? 0 : _snapScrollbackRows,
          rolloutHistory: _useRolloutHistory,
          buildPost: (reqId) => ({ type: 'serialize', sessionId: _sid, requestId: reqId, scrollback: _useRolloutHistory ? 0 : _snapScrollbackRows }),
          // Shared cache refresh -- runs ONCE per reply regardless of how many
          // waiters (or which call sites) are attached. This is
          // now the ONE shared `_refreshSerializedSnapshotCache` implementation
          // (also used by lib/ws/lifecycle.js's unsubscribe pre-cache) so the
          // stale-grid embargo and the rollout-compose decision always
          // run regardless of which call site created the entry. Always
          // updates the cache when a valid response arrives — even if a client
          // already got a timedOut notification. The cache powers
          // instant-restore on the NEXT tab switch. Without this, a timed-out
          // snapshot poisons the tab until the user manually switches away +
          // back to re-trigger the unsubscribe pre-cache.
          refreshCache: (entry, resp) => _refreshSerializedSnapshotCache(entry, resp, {
            source: 'snapshot',
            sid: _sid,
            getSession,
            marker: _snapOutputMarker,
            requestedWithRolloutHistory: _useRolloutHistory,
            scrollbackRows: _snapScrollbackRows,
            headlessWorker,
            recordSessionDiagnostic,
            _liveRolloutSnapshotComposeDecision,
            _codexRolloutHistoryActive,
            _composeCodexRolloutResp,
            _cacheSerializedSnapshot,
            _snapshotOutputMarker,
            CTM_STALE_GRID_EMBARGO_ENABLED,
          }),
        });
        _restoreMirrorToPtyGridAfterSerialize(_snapSession, _sid, _snapGrid, 'snapshot');
        return;

}

function register() {
  registerWsHandlers('state-sync', {
    'ack': async (ctx, msg) => handleAck(ctx, msg),
    // The release-only counterpart of `ack` -- "I discarded frames up to seq N for my
    // bootstrap gate". Registered here (same table as `ack`) so dispatchWs reaches it.
    'frame-superseded': async (ctx, msg) => handleFrameSuperseded(ctx, msg),
    'nack': async (ctx, msg) => handleNack(ctx, msg),
    'frame-receipt': async (ctx, msg) => handleFrameReceipt(ctx, msg),
    'keyframe-req': async (ctx, msg) => handleKeyframeReq(ctx, msg),
    'snapshot': async (ctx, msg) => handleSnapshot(ctx, msg),
  });
}

module.exports = {
  configure, register, _attachOrPostSerialize, _refreshSerializedSnapshotCache,
  // Test seam (tests/state-sync-nack-telemetry.test.js): drive the NACK diagnostic
  // recording directly rather than through a live socket.
  handleNack,
  // Test seam (tests/state-sync-keyframe-req-content-recovery-epoch.test.js): drive
  // the keyframe-req handler directly to prove contentRecoveryEpoch is threaded to
  // _requestKeyframeGrant for v2 sockets.
  handleKeyframeReq,
  // Test seam (tests/state-sync-client-fault.test.js): drive an
  // applied/painted receipt directly to prove it resets the client-fault episode counter.
  handleFrameReceipt,
  handleAck,
  // Test seam (tests/state-sync-frame-superseded.test.js): drive the
  // release-only receiver directly with a fake ctx rather than through a live socket.
  handleFrameSuperseded,
 // process-lifetime
  // frame-receipt exit counters, read out by GET /api/diagnostics/receipt-exits (no behaviour
  // change -- pure instrumentation).
  getFrameReceiptExitCounts,
  resetFrameReceiptExitCountsForTest,
};
