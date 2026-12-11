'use strict';

function onTuiMode(msg) {
  if (!msg || !msg.id) return;
  const s = state.sessions.get(msg.id);
  if (s) _terminalPresentationIntegration.noteReceived(s, msg);
  if (!s) return;
  s._tuiAltScreen = !!msg.altScreen;
  s._tuiAppMouse = !!msg.appMouse;
  s._tuiMouseEnc = msg.mouseEnc || 'DEFAULT';
}

// Degraded content must not veto its OWN repair. Admitted:
// DEGRADED rung repair, the abandon-path last resort, plus the visible-session attach.
// Ordinary/watchdog stay refused.
// 'projection-generation-recovery' and 'projection-recovery-adopt-failed'
// dropped -- the detached-candidate
// rebuild that sent those reasons is deleted.
// 'nack-recover', 'delivery-degraded', and 'capacity-retry' dropped --
// the heal loops that sent those reasons are deleted (see runtime-02.js/runtime-16.js/index.html).
// 'switch-catchup-ring-gap'/'switch-activation-deadline' dropped -- the
// switch-catchup ladder that sent them is deleted (dead code, zero callers).
// This list has no reader anywhere in the tree (unused since an earlier refusal-ladder
// deletion -- `_requestStateSyncKeyframe` is one unconditional send with no refusal
// gate) but is left on `window` as a compatibility no-op for any stale caller.
const STATE_SYNC_DEGRADED_KEYFRAME_REASONS = [
  'projection-degraded', 'visible-session-attach',
];
window.STATE_SYNC_DEGRADED_KEYFRAME_REASONS = STATE_SYNC_DEGRADED_KEYFRAME_REASONS;

// Compatibility no-op for retired request timers.
function _clearStateSyncKeyframeRequest(s) {}

// Keyframe requests are always served; the client keeps no retry budget here.
function _requestStateSyncKeyframe(id, options) {
  const opts = options || {};
  const requestToken = String(opts.requestToken || '');
  return send({
    type: 'keyframe-req',
    id,
    claimVisible: opts.claimVisible === true,
    requestToken,
    priority: opts.priority === true,
    reason: String(opts.reason || '').slice(0, 48), // report-only
    // The client's own committed baseline seq, so the server can recognise a
    // request its already-in-flight keyframe answers. Sent only when valid -- an omitted haveSeq
    // means "old client" and is served exactly as today, while an explicit 0 means "no baseline".
    ...(Number.isSafeInteger(opts.haveSeq) && opts.haveSeq >= 0 ? { haveSeq: opts.haveSeq } : {}),
  }) === true;
}

// The visibility-return retry of an authoritative-recovery token
// (a bare `_requestStateSyncKeyframe(id, { claimVisible, requestToken: pending.requestToken,
// retry: true })`) is deleted -- it re-asked on document visibility-return for a token the
// server already holds. A request on a live socket is not lost; a regenerated socket already
// returns false above (the socketGeneration guard); a lost FRAME is the emitter sweep's job,
// not this client-side re-ask. Only the terminal-grid-changed branch survives: a resize is a
// real client-side fact the server cannot know on its own, not an inference that the
// server has gone quiet.
function _resumeStateSyncAuthoritativeRecovery(s, id, opts) {
  const pending = s?._stateSyncAuthoritativeRecovery;
  if (!pending || !id || document.visibilityState !== 'visible' || s._terminalBootstrapPending === true) return false;
  if (pending.transferredToActivation === true) return false;
  if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return false;
  if (Number(pending.socketGeneration || 0) !== Number(state._socketGeneration || 0)) return false;
  if (Number(pending.processGeneration || 0) > 0
      && Number(pending.processGeneration || 0) !== Number(s._terminalProcessGeneration || 0)) return false;
  // A record armed while hidden (deferUntilVisible) was never SENT, so the premise ("a request on a
  // live socket is not lost") does not cover it. This is the deferred first send, not a re-ask of a sent token. Only
  // the frame that completes the activation's own keyframe (opts.afterActivationFrame) sends it: the
  // emitter keeps the latest request, so a token sent mid-handshake is replaced and lost.
  const unsent = pending.waitingForVisibility === true && opts?.afterActivationFrame === true;
  const gridChanged = Number(pending.cols || 0) !== Number(s.term?.cols || 0)
    || Number(pending.rows || 0) !== Number(s.term?.rows || 0);
  if (!unsent && !gridChanged) return false;
  if (gridChanged) _markStateSyncAuthoritativeRecoveryDebt(s, 'terminal-grid-changed');
  // The deferred record is replaced by a sent one (the dedupe inside would otherwise return true
  // without sending); restore it when the requester refuses so the obligation is not dropped.
  if (unsent) s._stateSyncAuthoritativeRecovery = null;
  const sent = _requestStateSyncAuthoritativeRecovery(
    s,
    id,
    gridChanged ? 'terminal-grid-changed' : (pending.reason || 'terminal-dirty'),
    {
      cols: Number(s.term?.cols || 0),
      rows: Number(s.term?.rows || 0),
      ...(unsent ? { dirtyGeneration: Number(pending.dirtyGeneration || 0) } : {}),
    },
  );
  if (unsent && !sent) s._stateSyncAuthoritativeRecovery = pending;
  return sent;
}

// A relayed frame names the
// box connection behind it in `upstreamSocketGeneration` (end-to-end; the hub rewrites the
// hop-by-hop `socketGeneration`). A change of that upstream on the SAME local socket is a new
// seq lineage, so it performs the same watermark reset a local socket-generation change does.
// First sight, or a new local socket, adopts without a reset (a fresh bootstrap baseline must
// never be wiped).
function _noteStateSyncUpstreamLineage(s, msg) {
  const upstream = Math.max(0, Number(msg?.upstreamSocketGeneration || 0));
  if (!s || !(upstream > 0)) return false;
  const local = Number(state._socketGeneration || 0);
  const prior = s._stateSyncUpstreamLineage;
  const reset = !!prior && prior.socketGeneration === local && prior.upstream !== upstream;
  if (reset) _resetStateSyncSequenceWatermarks(s, local, { keyframeInHand: Number(msg?.baseSeq || 0) === 0 }); // Only the receipt holds "a keyframe (baseSeq 0) is about to apply", so this reset owes no request; a delta (baseSeq > 0) carries no base, so its reset asks
  s._stateSyncUpstreamLineage = { socketGeneration: local, upstream };
  return reset;
}

function _noteStateSyncSocketReceipt(msg) {
  if (!msg?.id || msg._ctmSocketReceiptSent) return false;
  msg._ctmSocketReceiptSent = true;
  if (!Number.isFinite(Number(msg._ctmSocketReceivedAt))) msg._ctmSocketReceivedAt = _browserEpochNow();
  const s = state.sessions.get(msg.id);
  if (s) _terminalPresentationIntegration.noteReceived(s, msg);
  if (s) {
    if (Number(msg.processGeneration || 0) > 0) {
      s._terminalProcessGeneration = Number(msg.processGeneration);
    }
    if (Number(msg.resumeGeneration || 0) > 0) {
      s._terminalResumeGeneration = Number(msg.resumeGeneration);
    }
    _installBaselineKeyframeHook(s); _noteStateSyncUpstreamLineage(s, msg); // Installer first -- the lineage write can itself perform the reset that asks. Both on one line (not their own): runtime-16.js is at its file-size ceiling, like public/js/terminal-history-viewport.js:651.
    const socketGeneration = Math.max(
      0,
      Number(msg.socketGeneration || state._socketGeneration || 0),
    );
    _stateSyncRecoveryMinimumFrameSeq(s, socketGeneration, { keyframeInHand: Number(msg?.baseSeq || 0) === 0 });
    const receivedSeq = Math.max(0, Number(msg.seq || 0));
    s._stateSyncLastReceivedSeq = Math.max(Number(s._stateSyncLastReceivedSeq || 0), receivedSeq);
  }
  _sendStateSyncFrameReceipt(s, msg, 'received');
  window.ClientHealth?.recordStateSync?.({
    sessionId: msg.id,
    stage: 'received',
    seq: Number(msg.seq || 0),
    clientId: state._clientId || '',
    socketGeneration: Number(state._socketGeneration || 0),
    queuedBytes: Number(s?._stateSyncQueuedBytes || 0),
    queueDepth: Number(s?._stateSyncQueueDepth || 0),
    outstandingBytes: Number(s?._stateSyncOutstandingBytes || 0),
    reservedInteractiveBytes: Number(s?._stateSyncReservedInteractiveBytes || 0),
    interactionIds: Array.isArray(msg.interactionIds) ? msg.interactionIds : [],
  });
  return true;
}

function _schedulePaintedReceiptAfterAnimationFrame(s) {
  if (!s) return false;
  if (s._stateSyncLastPaintReceiptFrame) {
    s._stateSyncPaintReceiptCandidates = window.StateSyncClient?.queuePaintReceiptCandidate?.(
      s._stateSyncPaintReceiptCandidates,
      s._stateSyncLastPaintReceiptFrame,
    ) || [s._stateSyncLastPaintReceiptFrame];
    s._stateSyncLastPaintReceiptFrame = null;
  }
  if (s._stateSyncPaintReceiptAnimationFrame) return false;
  s._stateSyncPaintReceiptAnimationFrame = requestAnimationFrame(() => {
    // The first rAF runs before the browser paints. A second rAF means the candidate survived one
    // complete render opportunity, so the sampled "painted" stage no longer reports pre-paint time.
    s._stateSyncPaintReceiptAnimationFrame = requestAnimationFrame(() => {
      s._stateSyncPaintReceiptAnimationFrame = 0;
      const renderedFrames = Array.isArray(s._stateSyncPaintReceiptCandidates)
        ? s._stateSyncPaintReceiptCandidates
        : [];
      s._stateSyncPaintReceiptCandidates = [];
      const paintedAt = _browserEpochNow();
      const renderSerial = Math.max(0, Number(s._terminalRenderSerial) || 0);
      const projectionGeneration = Math.max(1, Number(s.writer?._writeGeneration) || 1);
      const retry = [];
      for (const renderedFrame of renderedFrames) {
        const sameGeneration = !renderedFrame.projectionGeneration
          || Number(renderedFrame.projectionGeneration) === projectionGeneration;
        const renderedAfterApplyStarted = renderSerial
          > Math.max(0, Number(renderedFrame.renderSerialAtApplyStart) || 0);
        if (sameGeneration && renderedAfterApplyStarted) {
          _notePaintedReceipt(s, paintedAt, renderedFrame);
          continue;
        }
        const attempts = Math.max(0, Number(renderedFrame.presentationAttempts) || 0);
        if (sameGeneration && renderedFrame.synchronizedFrame === true && attempts < 2) {
          retry.push({ ...renderedFrame, presentationAttempts: attempts + 1 });
        }
      }
      if (retry.length) {
        s._stateSyncPaintReceiptCandidates = retry;
        _schedulePaintedReceiptAfterAnimationFrame(s);
      }
      _terminalPresentationIntegration.qualify(s);
    });
  });
  return true;
}

function _notePaintedReceipt(s, clientAt, observedFrame) {
  if (!_paintedReceiptCoalescer || !s?._id) return false;
  const renderedFrame = observedFrame || {};
  if (observedFrame && s._stateSyncLastPaintReceiptFrame === observedFrame) {
    s._stateSyncLastPaintReceiptFrame = null;
  }
  if (Array.isArray(renderedFrame.interactionIds) && renderedFrame.interactionIds.length > 0) {
    _sendStateSyncFrameReceipt(s, {
      ...renderedFrame,
      id: s._id,
      seq: Number(renderedFrame.seq || 0),
      _ctmReceiptClientAt: clientAt,
    }, 'painted'); if (typeof window !== 'undefined' && window.CTMTypedPaintRecorder) window.CTMTypedPaintRecorder.noteInteractionPainted(s._id, renderedFrame.interactionIds);
    return true;
  }
  const receipt = _paintedReceiptCoalescer.note({
    id: s._id,
    seq: Number(renderedFrame.seq || s._stateSyncLastRenderedSeq || s._stateSyncBaseline?.seq || 0),
  }, Date.now());
  if (!receipt) return false;
  _sendStateSyncFrameReceipt(s, { ...renderedFrame, ...receipt, _ctmReceiptClientAt: clientAt }, 'painted'); if (typeof window !== 'undefined' && window.CTMTypedPaintRecorder) window.CTMTypedPaintRecorder.noteInteractionPainted(s._id, renderedFrame.interactionIds);
  return true;
}

// The nack-recovery keyframe heal is deleted -- the server never NACKs
// a keyframe request for visibility any more, and inferring "the server must be behind" from a
// rejected delta and asking again unprompted is exactly the class of heal loop this change removes.
// The `nack` message to the server (below) is unchanged; only the client's own recovery request
// is gone.
function _releaseTerminalBootstrapGridLeaseAtRenderedWatermark(s) {
  const lease = s?._terminalBootstrapGridLease;
  if (!lease || typeof _terminalBootstrapGridLeaseActive !== 'function'
      || !_terminalBootstrapGridLeaseActive(s)) return false;
  const throughSeq = Number(lease.throughSeq);
  const baseSeq = Number(lease.baseSeq || 0);
  const baseline = s._stateSyncBaseline || {};
  const socketGeneration = Number(lease.socketGeneration || 0);
  if (!Number.isSafeInteger(throughSeq) || throughSeq < baseSeq
      || Number(state._socketGeneration || 0) !== socketGeneration
      || Number(s._stateSyncSequenceSocketGeneration || 0) !== socketGeneration
      || Number(baseline.socketGeneration || 0) !== socketGeneration) return false;
  // Bootstrap's base projection has already rendered before ready. A later held frame needs
  // its own rendered marker: baseline now commits at write issue, before onRendered runs.
  if (throughSeq === baseSeq && Number(baseline.seq || 0) < throughSeq) return false;
  if (throughSeq > baseSeq && Number(s._stateSyncLastRenderedSeq || 0) < throughSeq) return false;
  s._terminalBootstrapGridLease = null;
  if (state.activeTab === s._id || isSessionVisibleInSplit(s._id)) {
    _scheduleTerminalActivationSettleFit(s, s._id);
  }
  return true;
}
function _handleTerminalBootstrapFlushComplete(msg) {
  const wire = typeof _terminalBootstrapWireFlushComplete === 'function'
    ? _terminalBootstrapWireFlushComplete(msg) : null;
  const s = wire && state.sessions.get(wire.id);
  const lease = s?._terminalBootstrapGridLease;
  if (!wire || !lease
      || Number(lease.socketGeneration || 0) !== Number(state._socketGeneration || 0)
      || (Number(lease.processGeneration || 0) > 0
        && Number(lease.processGeneration || 0) !== Number(s._terminalProcessGeneration || 0))
      || Number(lease.baseSeq || 0) !== wire.baseSeq) return;
  const priorThroughSeq = Number(lease.throughSeq);
  if (Number.isSafeInteger(priorThroughSeq) && priorThroughSeq >= wire.throughSeq) {
    _releaseTerminalBootstrapGridLeaseAtRenderedWatermark(s);
    return;
  }
  lease.throughSeq = wire.throughSeq;
  _releaseTerminalBootstrapGridLeaseAtRenderedWatermark(s);
}

// The receipt send policy. A receipt goes on the wire only when the frame is
// interaction-correlated (non-empty interactionIds -- every stage of a key-to-paint trace), the
// disposition is exceptional (apply-timeout / rejected-* / reseed), the frame is `applied` at or
// above the slow-apply threshold lib/state-sync/frame-apply-receipt.js persists on
// (SLOW_APPLY_THRESHOLD_MS = 300, lib/state-sync/frame-apply-receipt.js:14, compared at :76), or it
// is this session's liveness beat. Everything else is counted (by disposition) and never sent.
//
// RECEIPT_BEAT_MS stays a quarter of the SMALLEST age threshold the stamps a receipt refreshes are
// read with -- 10000 ms (transportEvidenceVetoMs, default lib/attachment-reconciler.js:114,
// compared at lib/attachment-reconciler.js:277, fed by server/parts/38-handle-client.js:400) and
// 15000 ms (public/js/stream-resize-policy.js:97, fed by server/parts/38-handle-client.js:655) --
// so a flowing frame stream can never let a reader see a stale stamp. 2500 <= 10000 / 4.
const RECEIPT_BEAT_MS = 2500;
// The server constant the `applied` duration branch mirrors, in the client's own name.
const RECEIPT_SLOW_APPLY_MS = 300;
// Beat ledger: sessionId -> last beat ms, bounded (oldest insertion evicted) like runtime-04.js's
// width-drop ledger. Kept here, not on the session object, so no client-session field is added to
// the session record.
const RECEIPT_BEAT_MAX_SESSIONS = 64;
const _stateSyncReceiptBeatAt = new Map();

function _stateSyncReceiptAdmitted(msg, disposition, now) {
  if ((Array.isArray(msg.interactionIds) ? msg.interactionIds : []).length > 0) return true; // (a)
  const d = String(disposition || '');
  if (d === 'apply-timeout' || d === 'reseed' || d.startsWith('rejected-')) return true; // (b)
  if (d !== 'applied') return false;
  if (Number(msg.applyDurationMs) >= RECEIPT_SLOW_APPLY_MS) return true; // (c)
  const sessionId = String(msg.id || '');
  const last = _stateSyncReceiptBeatAt.get(sessionId);
  if (last !== undefined && now - last < RECEIPT_BEAT_MS) return false; // (d)
  _stateSyncReceiptBeatAt.delete(sessionId);
  _stateSyncReceiptBeatAt.set(sessionId, now);
  while (_stateSyncReceiptBeatAt.size > RECEIPT_BEAT_MAX_SESSIONS) {
    _stateSyncReceiptBeatAt.delete(_stateSyncReceiptBeatAt.keys().next().value);
  }
  return true;
}

// Counted on the page's existing state-sync counter surface: client-health's `receiptCounters` map
// (public/js/client-health-main.js:1258-1261), keyed `suppressed:<disposition>`.
function _countSuppressedStateSyncReceipt(msg, disposition) {
  window.ClientHealth?.recordStateSync?.({
    sessionId: msg.id,
    stage: `receipt:suppressed:${String(disposition || '')}`,
    seq: Number(msg.seq || 0),
    clientId: state._clientId || '',
    socketGeneration: Number(state._socketGeneration || 0),
  });
}

function _sendStateSyncFrameReceipt(s, msg, disposition) {
  if (!msg?.id) return;
  const nackEvidence = (String(disposition).startsWith('rejected-') || disposition === 'reseed') && (msg._ctmNackEvidence || window.FrameNackFence?.deriveStateSyncNackEvidence?.(s, msg));
  if (_isStateSyncTerminalDisposition(disposition) && msg._ctmTerminalSettled !== true) {
    void _settleStateSyncTerminalDisposition(s, nackEvidence ? { ...msg, _ctmNackEvidence: nackEvidence } : msg, disposition);
    return;
  }
  if (window.CTMStateSyncReceiptTestHook?.recordAndGate(window, msg, disposition) === false) return; // test hook
  if (disposition === 'applied' && s) {
    if (typeof _terminalBootstrapGridLeaseActive === 'function'
        && _terminalBootstrapGridLeaseActive(s)) {
      const lease = s._terminalBootstrapGridLease;
      if (Number(msg.socketGeneration || 0) !== Number(lease.socketGeneration || 0)
          || Number(msg.seq || 0) < Number(lease.baseSeq || 0)) {
        // A late callback from the previous route must not release this route's grid lease.
      } else if (Number.isSafeInteger(Number(lease.throughSeq))) {
        _releaseTerminalBootstrapGridLeaseAtRenderedWatermark(s);
      } else {
        // Compatibility with servers that predate terminal-bootstrap-flush-complete.
        s._terminalBootstrapGridLease = null;
        if (state.activeTab === s._id || isSessionVisibleInSplit(s._id)) {
          _scheduleTerminalActivationSettleFit(s, s._id);
        }
      }
    }
  }
  if (window.CTM_FRAME_NACK !== false
      && (String(disposition).startsWith('rejected-') || disposition === 'reseed')) {
    if (s) s._stateSyncLastRejectDisposition = String(disposition).slice(0, 64);
    send({ type: 'nack', id: msg.id, seq: Number(msg.seq || 0), disposition, fence: _deriveNackFence(s), ...nackEvidence });
  }
  if (!_stateSyncReceiptsEnabled() || !_stateSyncReceiptLimiter) return;
  if (!_stateSyncReceiptAdmitted(msg, disposition, Date.now())) {
    _countSuppressedStateSyncReceipt(msg, disposition);
    return;
  }
  const receipt = {
    id: msg.id,
    seq: Number(msg.seq || 0),
    socketGeneration: Number(msg.socketGeneration || 0),
    activationEpoch: Math.max(0, Number(msg.activationEpoch || 0)),
    activationKeyframe: msg.activationKeyframe === true,
    baseSeq: Math.max(0, Number(msg.baseSeq || 0)),
    gridRevision: Math.max(0, Number(msg.gridRevision || 0)),
    baseGridRevision: Math.max(0, Number(msg.baseGridRevision || 0)),
    frameCols: Math.max(0, Number(msg.surface?.cols || msg.cols || 0)),
    frameRows: Math.max(0, Number(msg.surface?.rows || msg.rows || 0)),
    disposition,
    interactionIds: Array.isArray(msg.interactionIds) ? msg.interactionIds.slice(0, 16) : [],
    queuedBytes: Math.max(0, Number(s?._stateSyncQueuedBytes || 0)),
    queueDepth: Math.max(0, Number(s?._stateSyncQueueDepth || 0)),
    outstandingBytes: Math.max(0, Number(s?._stateSyncOutstandingBytes || 0)),
    reservedInteractiveBytes: Math.max(0, Number(s?._stateSyncReservedInteractiveBytes || 0)),
    maxOutstandingBytes: Math.max(0, Number(s?._stateSyncMaxOutstandingBytes || 0)),
    frameKind: Number(msg.baseSeq || 0) === 0 ? 'keyframe' : 'diff',
    visibility: document.visibilityState || 'unknown',
    focused: state.activeTab === msg.id && _activeTerminalHasFocus(s),
    clientAt: Number(msg._ctmReceiptClientAt)
      || (disposition === 'received' ? Number(msg._ctmSocketReceivedAt) : 0)
      || _browserEpochNow(),
    socketReceivedAt: Number(msg._ctmSocketReceivedAt) || 0,
  };
  const deliver = (rows) => {
    for (const row of rows || []) {
      send({
        type: 'frame-receipt',
        ...row,
        cols: Number(s?.term?.cols || 0),
        rows: Number(s?.term?.rows || 0),
      });
      window.ClientHealth?.recordStateSync?.({
        sessionId: row.id,
        stage: `receipt:${row.disposition}`,
        seq: row.seq,
        clientId: state._clientId || '',
        socketGeneration: Number(state._socketGeneration || 0),
        queuedBytes: row.queuedBytes,
        queueDepth: row.queueDepth,
        outstandingBytes: row.outstandingBytes,
        reservedInteractiveBytes: row.reservedInteractiveBytes,
      });
    }
  };
  if (disposition === 'received' || disposition === 'apply-timeout') {
    // An apply-timeout fires at most once per 10s per session (the writer-
    // health sweep's own deadline), so it bypasses the limiter the same way 'received' does --
    // a burst of other receipts in the same window must never drop the one row this change
    // exists to capture.
    deliver([receipt]);
    return;
  }
  if (receipt.interactionIds.length > 0) {
    // Joined typing traces have sub-100 ms stage deadlines. The general receipt limiter is
    // intentionally much slower, so correlated receipts must bypass it to avoid false stalls.
    deliver([receipt]);
    return;
  }
  deliver(_stateSyncReceiptLimiter.offer(receipt, Date.now()));
  if (_stateSyncReceiptFlushTimer) return;
  const flush = () => {
    _stateSyncReceiptFlushTimer = null;
    deliver(_stateSyncReceiptLimiter.flush(Date.now()));
    if (_stateSyncReceiptLimiter.pendingCount() > 0) {
      _stateSyncReceiptFlushTimer = setTimeout(flush, 250);
    }
  };
  if (_stateSyncReceiptLimiter.pendingCount() > 0) {
    _stateSyncReceiptFlushTimer = setTimeout(flush, 250);
  }
}

function _isStateSyncTerminalDisposition(disposition) {
  return !['received', 'apply-started', 'painted', 'apply-timeout'].includes(String(disposition || ''));
}

function _stateSyncTerminalSettlementKey(msg) {
  return [
    msg.id,
    Number(msg.socketGeneration || 0),
    Number(msg.processGeneration || 0),
    String(msg.outputEpoch || ''),
    Number(msg.seq || 0),
    String(msg._ctmAtomicTransferId || ''),
  ].join(':');
}

async function _settleStateSyncTerminalDisposition(s, msg, disposition) {
  if (!msg?.id || !_isStateSyncTerminalDisposition(disposition)) return false;
  const settlementKey = _stateSyncTerminalSettlementKey(msg);
  if (_stateSyncTerminalSettlements.has(settlementKey)) {
    return _stateSyncTerminalSettlements.get(settlementKey);
  }
  const settlement = (async () => {
    // The _stateSyncAtomicLeases.settle() call that
    // used to sit here is deleted -- createAtomicEnvelopeLeaseController no longer exists on
    // window.StateSyncClient (removed by an earlier change), so `_stateSyncAtomicLeases` was
    // already always `undefined` and every `_stateSyncAtomicLeases?.xxx?.()` call in this
    // file was already a guaranteed no-op before this change.
    const pacing = window.TerminalPresentationIntegration?.synchronizedFramePacingDecision(
      msg,
      disposition,
    );
    if (s) s._stateSyncLastSettledSeq = Math.max(Number(s._stateSyncLastSettledSeq || 0), Number(msg.seq || 0)); _stampStateSyncSettlement(s, msg, disposition); // apply-pipeline stall probe
    if (s && pacing?.schedulePaintBoundary) _schedulePaintedReceiptAfterAnimationFrame(s);
    _sendStateSyncFrameReceipt(s, { ...msg, _ctmTerminalSettled: true }, disposition);
    return true;
  })();
  _stateSyncTerminalSettlements.set(settlementKey, settlement);
  settlement.finally(() => {
    // This registry deduplicates concurrent terminal settlement only. Activation buffering
    // deliberately replays the same server frame after history commits; retaining a completed
    // key here mistakes that new apply attempt for the old one and leaves browser QoS running
    // forever. Generation scoping prevents cross-socket aliasing, and prompt removal preserves
    // legitimate same-generation replay.
    if (_stateSyncTerminalSettlements.get(settlementKey) === settlement) {
      _stateSyncTerminalSettlements.delete(settlementKey);
    }
  });
  return settlement;
}

// The bootstrap base transaction owns the apply path while open --
// this reports the refusal gate so a dead-ack client isn't silent (restored from an earlier change,
// minus the setter-less `_ctmQosAdmitted` settle branch).
//
// The box keeps a refused frame in flight for 3 s, so a client that merely drops the frame
// leaves the session waiting out that timer for a base it is never going to accept. A gate refusal
// therefore also releases the frame server-side (`frame-superseded`). One release per session per
// socket generation, and only forward: a refusal for a seq at or below the last one released is
// stale (the gate refuses in arrival order, so this can only be a duplicate), and a new socket
// generation invalidates the whole comparison.
function _refuseStateSyncFrameForBootstrapGate(msg, reason) {
  _noteBootstrapReservationRefusal(msg.id); if (typeof window !== 'undefined' && window.CTMTypedPaintRecorder) window.CTMTypedPaintRecorder.noteFrameRefused(msg.id, reason); // Counts only while the phase is 'reserved'
  const reasonText = String(reason).slice(0, 32);
  send({
    type: 'client-diag', id: msg.id, event: 'terminal-bootstrap-delta-refused',
    details: { reason: reasonText, seq: Number(msg.seq || 0) },
  });
  if (!reasonText.startsWith('gate-')) return;
  const seq = Number(msg.seq);
  if (!Number.isFinite(seq) || !(seq > 0)) return;
  const s = state.sessions.get(msg.id);
  if (!s) return;
  const socketGeneration = Number(state._socketGeneration || 0);
  if (Number(s._frameSupersededSocketGeneration) === socketGeneration
    && Number.isFinite(Number(s._frameSupersededSeq))
    && seq <= Number(s._frameSupersededSeq)) return;
  s._frameSupersededSeq = seq;
  s._frameSupersededSocketGeneration = socketGeneration;
  send({ type: 'frame-superseded', id: msg.id, seq });
}

// The per-session local-mutation queue (public/js/terminal-apply-supervisor.js), created on
// first use by TerminalRenderController.scheduleTerminalMutation.
function _stateSyncApplySupervisorFor(s) {
  if (!s || !window.TerminalApplySupervisor?.createTerminalApplySupervisor) return null;
  if (!s._terminalApplySupervisor) {
    s._terminalApplySupervisor = window.TerminalApplySupervisor.createTerminalApplySupervisor({
      initialGeneration: Math.max(1, Number(s.writer?._writeGeneration) || 1),
      maxDepth: 32,
      onMutationError: (error, metadata) => window.ClientErrors?.report?.(
        'terminal-projection-local-mutation',
        error,
        { sessionId: s._id, kind: String(metadata?.kind || '') },
      ),
    });
  }
  return s._terminalApplySupervisor;
}

// _settleStateSyncApplyAttempt, _abandonStateSyncApplyAttempt
// and _retireStateSyncApplyAttempt deleted here. All three existed to settle/retire a
// supervisor frame-apply TOKEN (`s._stateSyncApplyAttempt`), but nothing in the codebase ever
// assigned that field a non-null value (grep confirms only `= null` assignments repo-wide;
// the frame path's only token producer, the supervisor's begin(), had zero production
// callers -- see terminal-apply-supervisor.js). runtime-02.js's `_onTerminalApplyGapReactivation`
// (the one external caller of _retireStateSyncApplyAttempt) always took its `token` falsy
// branch instead; index.html's writer-health reap sweep's call to _abandonStateSyncApplyAttempt
// was itself inside an unreachable branch (supervisor.snapshot().currentAgeMs was always 0).

function _stateSyncViewportFingerprint(term) {
  try {
    const buf = term && term.buffer && term.buffer.active;
    const rows = Number(term && term.rows) || 0;
    if (!buf || rows <= 0) return null;
    const base = Number(buf.viewportY) || Number(buf.baseY) || 0;
    let out = '';
    for (let i = 0; i < rows; i++) {
      const line = buf.getLine(base + i);
      out += (line && typeof line.translateToString === 'function' ? line.translateToString(true) : '') + '\n';
    }
    return out;
  } catch (error) {
    return null;
  }
}

// _shouldReportStateSyncAtomicOrphan deleted -- its only
// caller was the atomic-lease controller's `report` callback (index.html), which was never
// invoked (createAtomicEnvelopeLeaseController no longer exists, so `_stateSyncAtomicLeases`
// was always undefined).

function _scheduleCodexRevisionMaintenance(s, msg, data) {
  if (!_codexRevisionRepairScheduler || !_isClientCodexSession(s)) return false;
  const id = String(msg.id || '');
  const boundedData = _codexRevisionMaintenanceFrameTail(data);
  const operations = [
    { name: 'busy-prompt-mask', run: () => _installCodexBusyPromptBelowWorkingMask(s, boundedData) },
    { name: 'composer-reflow-nudge', run: () => _maybeForceCodexComposerReflowNudge(s) },
    { name: 'submitted-prompt-reconcile', run: () => _scheduleCodexSubmittedPromptRowReconcileForOutput(s, id, boundedData, 'state-sync-frame-rendered') },
    { name: 'busy-viewport-reconcile', run: () => {
      if (_terminalViewportHasCodexBusyStatus(s)) {
        _scheduleCodexSubmittedPromptRowReconcile(id, 'state-sync-frame-busy-viewport', { delayMs: 90 });
      }
    } },
    { name: 'composer-cursor-repair', run: () => _scheduleCodexNativeComposerCursorRepair(s, 'state-sync-frame-rendered') },
    { name: 'provider-navigation-ack', run: () => _codexNativeComposerAcknowledgeProviderNavigationOutput(s, boundedData, 'state-sync-frame-rendered') },
  ];
  let index = 0;
  function runSlice({ aborted, yieldNow, setLabel }) {
    if (aborted() || index >= operations.length) return null;
    const operation = operations[index++];
    setLabel(operation.name);
    operation.run();
    if (index >= operations.length) return null;
    yieldNow();
    return runSlice;
  }
  const job = _codexRevisionRepairScheduler.schedule(
    `codex-revision-repair:${id}`,
    state.activeTab === id && !document.hidden ? 'visible' : 'background',
    runSlice,
  );
  s._codexRevisionRepairJob = job;
  job.done.finally(() => {
    if (s._codexRevisionRepairJob === job) s._codexRevisionRepairJob = null;
  });
  return true;
}

function _adoptStateSyncFrameLifecycle(s) {
  if (!s || s._serverSeq == null || !window.TerminalReconciler) return;
  if (window.TerminalReconciler.shouldAdoptServerLifecycle(s._localSeq, s._serverSeq, { frameOwned: true })) {
    s._localSeq = s._serverSeq;
  }
}

function _stateSyncShouldApplyColdMismatchedKeyframe(s, msg) {
  if (!s || !s.term || !msg) return false;
  if (Number(msg.baseSeq || 0) !== 0) return false;
  const coldGridAction = window.StateSyncClient?.coldMismatchedKeyframeAction?.({
    frameCols: Number(msg.cols || 0),
    frameRows: Number(msg.rows || 0),
    termCols: Number(s.term.cols || 0),
    termRows: Number(s.term.rows || 0),
    dimsMeasured: _terminalRestoreDimsAreMeasured(msg.id || s._id || '', {
      cols: Number(s.term.cols || 0), rows: Number(s.term.rows || 0),
    }),
  });
  if (coldGridAction === 'drop-resync') return false;
  const restoreActive = !!(s._restoreResuming || s._restoreStarting || s._restoreDeferred || s._restoreDeferredStarting);
  const createdAt = Number(s.meta && s.meta.createdAt || 0);
  const freshUserCreate = !!(createdAt && Date.now() - createdAt < 15000 && !restoreActive);
  if (freshUserCreate) return true;
  if (Number(s._stateSyncBaseline?.seq || 0) > 0 || Number(s._stateSyncLastRenderedSeq || 0) > 0) return false;
  if (!restoreActive) return true;
  return !_terminalBufferHasMeaningfulContent(s, 40);
}

function _frameSkewPaintTelemetryState(s) {
  if (!s._frameSkewPaintTelemetry) {
    s._frameSkewPaintTelemetry = {
      counts: { match: 0, 'client-shorter': 0, 'client-taller': 0 },
      windowStartedAt: 0,
    };
  }
  return s._frameSkewPaintTelemetry;
}

function _emitFrameSkewPaintTelemetry(s, msg, mRows, tRows, decision) {
  if (!s || !msg) return;
  // decision is 'match' or 'tolerate' here (the 'reassert' branch never reaches this call site).
  // Re-derive direction from the row comparison itself (not `decision`) so a cols-only tolerate
  // still classifies correctly by rows, matching skewPlacement's own frameRows-vs-termRows axis.
  const direction = mRows === tRows ? 'match' : (mRows > tRows ? 'client-shorter' : 'client-taller');
  const st = _frameSkewPaintTelemetryState(s);
  st.counts[direction] = (st.counts[direction] || 0) + 1;
  if (!st.windowStartedAt) st.windowStartedAt = Date.now();
  const total = st.counts.match + st.counts['client-shorter'] + st.counts['client-taller'];
  const now = Date.now();
  const due = total >= FRAME_SKEW_PAINT_FLUSH_EVERY
    || (now - st.windowStartedAt) >= FRAME_SKEW_PAINT_FLUSH_WINDOW_MS;
  if (!due) return;
  // Verdict is RECORDED for observability only — the call site does not consume it (no
  // behaviour change).
  const verdict = (window.StateSyncClient && window.StateSyncClient.skewPlacement)
    ? window.StateSyncClient.skewPlacement(mRows, tRows)
    : { action: 'apply', shiftBy: 0 };
  const sinceLocalGridChangeMs = s._lastLocalTermGridChangeAt ? Math.max(0, now - s._lastLocalTermGridChangeAt) : 0;
  const paintAgeMs = s._paintLivenessAt ? Math.max(0, now - s._paintLivenessAt) : -1;
  send({
    type: 'client-diag', id: msg.id, event: 'frame-skew-paint',
    details: {
      frameRows: mRows, termRows: tRows, direction, action: verdict.action,
      sinceLocalGridChangeMs, paintAgeMs,
      windowMs: now - st.windowStartedAt,
      windowMatch: st.counts.match,
      windowClientShorter: st.counts['client-shorter'],
      windowClientTaller: st.counts['client-taller'],
    },
  });
  st.counts = { match: 0, 'client-shorter': 0, 'client-taller': 0 };
  st.windowStartedAt = 0;
}

function _adoptStateSyncContentSurfaceGrid(s, msg) {
  if (!s || !s.term || !msg || msg.type !== 'frame-v2') return false;
  const cols = Number(msg.surface && msg.surface.cols || 0);
  const rows = Number(msg.surface && msg.surface.rows || 0);
  if (!Number.isSafeInteger(cols) || cols <= 0 || !Number.isSafeInteger(rows) || rows <= 0) return false;
  const canRecordMeasurement = !!(s._id
    && typeof _recordTerminalFitMeasurement === 'function'
    && typeof window !== 'undefined' && window.TerminalGeometryClaim);
  if (Number(s.term.cols || 0) === cols && Number(s.term.rows || 0) === rows) {
    // The equal-grid branch of the OTHER chokepoint that lands a viewer on the PTY grid -- without a ledger _sendTerminalGeometryClaimV2 vetoes every claim forever (mirrors _applyTerminalActivationGrid in runtime-04.js).
    if (!s._terminalMeasurementLedger && canRecordMeasurement) {
      _recordTerminalFitMeasurement(s, s._id, { cols, rows }, { adopted: true });
    }
    return true;
  }
  // Resizing invalidates coordinates that a delta intentionally leaves unverified: only a keyframe
  // replaces and digests every row. A mismatched delta is rejected before apply and requests a keyframe (no content-NACK budget).
  if (msg.kind !== 'keyframe' || Number(msg.baseSeq || 0) !== 0) return false;
  const priorCols = Number(s.term.cols || 0);
  const priorRows = Number(s.term.rows || 0);
  const wasSuppressed = !!s._suppressResize;
  s._suppressResize = true;
  // Mark the PTY's exact target grid for the one call that can reach it; the term.resize wrapper honours the marker only at these exact cols, and this is the file's only non-null assignment site.
  s._ptyGridAdoption = { cols, rows };
  try {
    const resized = _runFrameGateMutation(
      s,
      'content-v2-surface-grid',
      () => s.term.resize(cols, rows),
    );
    if (!resized) return false;
  } finally {
    s._ptyGridAdoption = null;
    s._suppressResize = wasSuppressed;
  }
  if (Number(s.term.cols || 0) !== cols || Number(s.term.rows || 0) !== rows) {
    // The local agent-TUI grid policy pins
    // COLS only, so a narrower surface grid is refused on width and applied on rows -- a HYBRID (this
    // client's cols, the PTY's rows) that is neither grid and that the next report path records as this
    // client's measured fit. Undo it; runtime-04.js _undoRefusedTerminalGridAdoption holds the same rule.
    _undoRefusedTerminalGridAdoption(s, priorCols, priorRows);
    return false;
  }
  // A NARROWER adoption leaves this viewer's own fit owed (the
  // adopted grid is the PTY's, not this pane's); the existing stream-resize policy converges it. (runtime-16 is the only _ptyGridAdoption writer.)
  if (priorCols > cols && typeof _noteTerminalFitOwed === 'function') {
    _noteTerminalFitOwed(s, s._id, 'surface-adopted-narrow',
      (typeof _terminalLocalFitProposal === 'function' ? _terminalLocalFitProposal(s) : null));
  }
  s._lastResizeSentCols = cols;
  s._lastResizeSentRows = rows;
  // This resize bypasses _applyTerminalActivationGrid and lands a cold-attached secondary on the PTY grid ~2 s after its own fit, so it bootstraps a ledger (never overrides the fit).
  if (canRecordMeasurement) {
    _recordTerminalFitMeasurement(s, s._id, { cols, rows }, { adopted: true });
  }
  return true;
}

function _maybeReassertStateSyncDims(s, msg) {
  // Content-v2 geometry is handled exclusively by _adoptStateSyncContentSurfaceGrid. Keep this
  // fail-safe here as well as at the caller so no future call site can queue legacy clears for an
  // immutable v2 frame.
  if (msg && msg.type === 'frame-v2') return false;
  const mRows = Number(msg && msg.rows) || 0;
  const mCols = Number(msg && msg.cols) || 0;
  if (!mRows || !mCols || !s.term) return false;
  const tRows = Number(s.term.rows) || 0;
  const tCols = Number(s.term.cols) || 0;
  if (!tRows || !tCols) return false;
  // Only a LARGE divergence (resume-stale mirror or real width change) warrants a forced resize + keyframe.
  // A SMALL transient divergence — a streaming-deferred resize, or a server-side ±1 repaint nudge — should
  // APPLY the frame so the live status renders, NOT skip it and storm keyframe-reqs (which froze the
  // "Working (Xs)" status for a whole turn). Decision is a pure, node-tested predicate (StateSyncClient).
  const decision = (window.StateSyncClient && window.StateSyncClient.reassertDimsDecision)
    ? window.StateSyncClient.reassertDimsDecision(mCols, mRows, tCols, tRows)
    : (mCols === tCols && mRows === tRows ? 'match' : 'reassert');
  if (decision === 'reassert' && _stateSyncShouldApplyColdMismatchedKeyframe(s, msg)) {
    s._stateSyncColdMismatchedKeyframeAppliedAt = Date.now();
    s._stateSyncDimsSkipStreak = 0;
    return false;
  }
  if (decision !== 'reassert') {
    // Tolerated divergence where our terminal is TALLER than the mirror: the frame paints only the mirror's
    // mRows rows, and the server can't clear below that (it diffs an mRows-tall mirror against an mRows-tall
    // acked grid). In idle/static frames those extra bottom rows are stale client-only orphans and should be
    // cleared. During active provider-owned composer/approval rendering, however, clearing them tears the
    // TUI's own bottom layout while the PTY/mirror is still held at the smaller height; temporarily adopt the
    // mirror row count instead so the frame applies into matching dimensions.
    const contentFrameV2 = msg && msg.type === 'frame-v2';
    const rowsAction = !contentFrameV2 && (window.StateSyncClient && window.StateSyncClient.toleratedRowsMismatchAction)
      ? window.StateSyncClient.toleratedRowsMismatchAction(mCols, mRows, tCols, tRows, {
        providerOwnsViewport: typeof _terminalProviderViewportMutationBlocked === 'function'
          ? _terminalProviderViewportMutationBlocked(s)
          : false,
      })
      : null;
    if (rowsAction && rowsAction.action === 'adopt-mirror-rows') {
      const rows = Number(rowsAction.rows || 0);
      if (rows > 0 && rows !== tRows) {
        _runFrameGateMutation(s, 'adopt-mirror-rows', () => s.term.resize(tCols, rows));
      }
    } else {
      const span = rowsAction && rowsAction.action === 'clear-orphans'
        ? rowsAction.rows
        : ((window.StateSyncClient && window.StateSyncClient.orphanRowsToClear)
          ? window.StateSyncClient.orphanRowsToClear(mRows, tRows) : null);
      if (span) {
        let clr = '';
        for (let r = span[0]; r <= span[1]; r++) clr += '\x1b[' + r + ';1H\x1b[2K';
        if (clr) {
          _runFrameGateMutation(s, 'clear-orphan-rows',
            () => window.TerminalProjectionWriter.write(s.term, '\x1b[?2026h' + clr + '\x1b[?2026l'));
        }
      }
    }
    // Tolerated divergence where our terminal is SHORTER than the mirror: frame rows below
    // tRows clamp onto our bottom row until the local grid converges. The fit that would
    // converge us only runs on incidental layout events (and its micro-flap guard used to
    // eat it) — kick one deterministically, throttled. If the container truly can't fit
    // mRows, the fit proposal equals the current grid and everything no-ops.
    if (!contentFrameV2 && mRows > tRows && mCols === tCols) _scheduleMirrorGridConvergeFit(s, msg.id);
    s._stateSyncDimsSkipStreak = 0;
    _emitFrameSkewPaintTelemetry(s, msg, mRows, tRows, decision); // Observe only, see above
    return false; // 'match' or 'tolerate' → apply the frame
  }
  // Telemetry: a 'reassert' decision means THIS frame is being skipped (not applied).
  // If the corrective resize never converges (e.g. deferred for the whole duration of an
  // active streaming turn — see stream-resize-policy.js), every subsequent frame keeps
  // hitting this same branch and the viewport never updates again — structurally the same
  // shape as the production freeze (server mirror healthy, client viewport frozen). Track
  // the streak so a persistent skip run is visible server-side instead of only ever being
  // inferred from a stuck screenshot.
  if (_frameGateV2Enabled() && window.StateSyncClient?.dimsReassertV2Decision) {
    const bounded = window.StateSyncClient.dimsReassertV2Decision({
      decision,
      streak: Number(s._stateSyncDimsSkipStreak || 0),
    });
    if (bounded.action === 'capitulate') {
      s._stateSyncDimsSkipStreak = 0;
      // The losing viewer adopts the mirror grid through the shared all-or-nothing
      // primitive -- the cols-pin chokepoint refuses a narrower mirror, so a bare resize would land
      // a hybrid AND seed _lastResizeSentCols/Rows with a grid that was never sent. The frame gate
      // still owns this mutation (withOwnedTerminalMutation); _adoptTerminalGrid reads the grid
      // back, so a mutation the gate only QUEUED is not an adoption.
      let adopted = false;
      const gated = _runFrameGateMutation(
        s,
        'dims-reassert-capitulation',
        () => { adopted = _adoptTerminalGrid(s, mCols, mRows, 'dims-reassert-capitulation') === true; },
      );
      const resizeSucceeded = gated === true && adopted;
      if (resizeSucceeded) {
        const cellHeight = Number(s.term?._core?._renderService?.dimensions?.css?.cell?.height) || 0;
        const containerHeight = Number(s.container?.clientHeight) || 0;
        const overflows = window.StateSyncClient?.terminalGridOverflowDecision?.({
          mirrorRows: mRows,
          cellHeight,
          containerHeight,
        }) === true;
        s.container?.classList?.toggle('term-grid-overflow', overflows);
        // The losing viewer adopts the mirror grid as its resize-send baseline.
        // A later real container resize still proposes new values, while an
        // unchanged loser no longer restarts the 1.5s reassert cycle.
        s._lastResizeSentCols = mCols;
        s._lastResizeSentRows = mRows;
        send({
          type: 'client-diag',
          id: msg.id,
          event: bounded.diagnostic,
          mirrorCols: mCols,
          mirrorRows: mRows,
          clientCols: tCols,
          clientRows: tRows,
        });
      }
      return false;
    }
    s._stateSyncDimsSkipStreak = bounded.streak;
  } else {
    s._stateSyncDimsSkipStreak = Number(s._stateSyncDimsSkipStreak || 0) + 1;
  }
  _maybeRecordStateSyncDimsSkipDiagnostic(s, msg.id, { mCols, mRows, tCols, tRows });
  const now = Date.now();
  if (s._stateSyncDimsReassertAt && now - s._stateSyncDimsReassertAt < STATE_SYNC_DIMS_REASSERT_COOLDOWN_MS) {
    if (!s._stateSyncDimsSettleKeyframeTimer) {
      const settleDelay = Math.max(1, STATE_SYNC_DIMS_REASSERT_COOLDOWN_MS - (now - s._stateSyncDimsReassertAt));
      s._stateSyncDimsSettleKeyframeTimer = setTimeout(() => {
        s._stateSyncDimsSettleKeyframeTimer = null;
        _requestStateSyncKeyframe(msg.id);
      }, settleDelay);
    }
    return true;
  }
  s._stateSyncDimsReassertAt = now;
  // Send our authoritative dims so the server drives the PTY + mirror to match, then re-keyframe at the
  // corrected size. Route through the normal resize sender so restored-session guards can distinguish
  // a measured visible browser grid from hidden/prewarm fallback dimensions.
  _markTerminalDimsMeasured(s, msg.id, 'state-sync-dims-reassert');
  _sendTerminalResizeIfChanged(s, msg.id, 'state-sync-dims-reassert', { force: true, cols: tCols, rows: tRows });
  _requestStateSyncKeyframe(msg.id);
  return true;
}

function _maybeRecordStateSyncDimsSkipDiagnostic(s, id, dims) {
  const streak = Number(s._stateSyncDimsSkipStreak || 0);
  if (streak < STATE_SYNC_DIMS_SKIP_DIAG_THRESHOLD) return;
  const now = Date.now();
  if (s._stateSyncDimsSkipDiagAt && now - s._stateSyncDimsSkipDiagAt < STATE_SYNC_DIMS_SKIP_DIAG_COOLDOWN_MS) return;
  s._stateSyncDimsSkipDiagAt = now;
  const lastRenderedAt = Number(s._paintLivenessAt || s._stateSyncLastRenderedAt) || 0;
  send({
    type: 'client-diag', id, event: 'state-sync-dims-skip',
    details: {
      sessionId: String(id || ''),
      mirrorCols: Number(dims.mCols) || 0,
      mirrorRows: Number(dims.mRows) || 0,
      termCols: Number(dims.tCols) || 0,
      termRows: Number(dims.tRows) || 0,
      consecutiveSkips: streak,
      lastRenderedAgeMs: lastRenderedAt ? (now - lastRenderedAt) : -1,
    },
  });
}

function _codexMcpStatusFromText(text) {
  const value = String(text || '').replace(/\u00a0/g, ' ');
  const incomplete = /MCP startup incomplete\s*\(failed:\s*([^)]+)\)/i.exec(value);
  if (incomplete) {
    return {
      state: 'incomplete',
      text: `MCP incomplete (failed: ${incomplete[1].trim().slice(0, 120)})`,
    };
  }
  const starting = /Starting MCP servers\s*\((\d+)\s*\/\s*(\d+)\)/i.exec(value);
  if (starting) {
    return {
      state: 'starting',
      text: `MCP starting (${Number(starting[1])}/${Number(starting[2])})`,
    };
  }
  return null;
}

function _codexMcpViewportText(s, maxRows) {
  const buffer = s?.term?.buffer?.active;
  if (!buffer || typeof buffer.getLine !== 'function') return '';
  const rows = Math.max(8, Number(maxRows) || 32);
  const end = Math.max(0, Number(buffer.length || 0));
  const lines = [];
  for (let row = Math.max(0, end - rows); row < end; row += 1) {
    const line = buffer.getLine(row);
    if (line) lines.push(String(line.translateToString(true) || ''));
  }
  return lines.join('\n');
}

function _renderCodexMcpStatusChip(s, status) {
  const slot = document.getElementById('tray-provider-slot');
  if (!slot || !s || state.activeTab !== (s._id || s.id)) return false;
  if (!status?.text || _clientAgentTypeForSession(s) !== 'codex') {
    slot.replaceChildren();
    delete slot.dataset.sessionId;
    return false;
  }
  const chip = document.createElement('span');
  chip.className = 'tray-provider-status';
  chip.textContent = status.text;
  chip.title = status.text;
  chip.dataset.state = status.state;
  slot.dataset.sessionId = s._id || s.id;
  slot.replaceChildren(chip);
  return true;
}

function _scheduleCodexMcpStatusRefresh(s) {
  if (!s || (_clientAgentTypeForSession(s) !== 'codex' && !s._codexMcpStatus)) return;
  clearTimeout(s._codexMcpStatusTimer);
  s._codexMcpStatusTimer = setTimeout(() => {
    s._codexMcpStatusTimer = null;
    if (s.writer?._chunking || s.writer?.queue) {
      _scheduleCodexMcpStatusRefresh(s);
      return;
    }
    const status = _codexMcpStatusFromText(_codexMcpViewportText(s, 36));
    s._codexMcpStatus = status;
    _renderCodexMcpStatusChip(s, status);
  }, 120);
}

function _createOutputOrderingScheduler(options) {
  const opts = options || {};
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const setTimer = typeof opts.setTimeout === 'function' ? opts.setTimeout : setTimeout;
  const clearTimer = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : clearTimeout;
  const renderOrdering = typeof opts.renderOrdering === 'function' ? opts.renderOrdering : function() {};
  const refreshStatus = typeof opts.refreshStatus === 'function' ? opts.refreshStatus : function() {};
  const canRenderOrdering = typeof opts.canRenderOrdering === 'function'
    ? opts.canRenderOrdering
    : function() { return true; };
  const minIntervalMs = Number(opts.minIntervalMs) || STREAM_CHROME_OUTPUT_ORDER_MIN_INTERVAL_MS;
  const quietTrailingMs = Number(opts.quietTrailingMs) || STREAM_CHROME_OUTPUT_QUIET_TRAILING_MS;
  const flowWindowMs = Number(opts.flowWindowMs) || STREAM_CHROME_OUTPUT_FLOW_WINDOW_MS;
  let orderingTimer = null;
  let quietTimer = null;
  let lastOrderingAt = Number.NEGATIVE_INFINITY;
  let lastOutputAt = 0;

  const flushOrdering = (reason) => {
    if (orderingTimer) clearTimer(orderingTimer);
    orderingTimer = null;
    if (reason !== 'quiet' && !canRenderOrdering()) {
      orderingTimer = setTimer(() => flushOrdering(reason), 100);
      return;
    }
    const current = now();
    const remaining = minIntervalMs - (current - lastOrderingAt);
    if (remaining > 0) {
      orderingTimer = setTimer(() => flushOrdering(reason), remaining);
      return;
    }
    lastOrderingAt = current;
    renderOrdering(reason);
  };

  const scheduleOrdering = () => {
    if (orderingTimer) return;
    const remaining = Math.max(0, minIntervalMs - (now() - lastOrderingAt));
    if (remaining === 0) {
      flushOrdering('flow');
      return;
    }
    orderingTimer = setTimer(() => flushOrdering('flow'), remaining);
  };

  const scheduleQuietTrailing = () => {
    if (quietTimer) clearTimer(quietTimer);
    quietTimer = setTimer(() => {
      quietTimer = null;
      const remaining = quietTrailingMs - (now() - lastOutputAt);
      if (remaining > 0) {
        scheduleQuietTrailing();
        return;
      }
      flushOrdering('quiet');
    }, quietTrailingMs);
  };

  return {
    noteOutput(sessionId) {
      const current = now();
      if (lastOutputAt && current - lastOutputAt > flowWindowMs) {
        if (orderingTimer) clearTimer(orderingTimer);
        orderingTimer = null;
        lastOrderingAt = Number.NEGATIVE_INFINITY;
      }
      lastOutputAt = current;
      refreshStatus(sessionId);
      scheduleOrdering();
      scheduleQuietTrailing();
    },
    cancel() {
      if (orderingTimer) clearTimer(orderingTimer);
      if (quietTimer) clearTimer(quietTimer);
      orderingTimer = null;
      quietTimer = null;
    },
  };
}

function _renderOutputDrivenSessionOrdering(reason) {
  try { window._ctmOnOutputOrderingRender?.(reason); }
  catch (error) { console.warn('[stream-chrome] ordering probe failed:', error); }
  renderSessionList(true);
}

function _scheduleOutputDrivenSessionListRender(sessionId) {
  if (!_streamChromeCoalesceEnabled()) {
    renderSessionList();
    return;
  }
  _outputOrderingScheduler.noteOutput(sessionId);
}

function onOutput(msg) {
  const s = state.sessions.get(msg.id);
  if (!s) return;
  if (msg.data && _isBoxSessionRow(s)) window.CTMRelayLinkState?.noteHeard?.(String((s.meta || {}).machine || '').trim()); // Output heard from a remote box cancels the pending-wait chip
  _terminalPresentationIntegration.noteReceived(s, msg);
  const visibleInSplit = isSessionVisibleInSplit(msg.id);
  // A live frame just landed for a VISIBLE session -- the click-time snapshot (if
  // any survived this long) no longer describes "nothing has changed since the click," so any
  // later skip-check must fall back to a live compare instead of trusting it.
  if (_switchIdentitySnapshotEnabled() && s._switchIdentitySnapshot
      && (state.activeTab === msg.id || visibleInSplit)) {
    _invalidateSwitchIdentitySnapshot(s, 'live-frame-applied');
  }
  if (!_shouldSkipClientCodexStatusSurfaceRefresh(s, msg.id, state.activeTab, visibleInSplit)) {
    _scheduleCodexMcpStatusRefresh(s);
  }
  if (s._snapshotPending && s._snapshotRequestSource === 'attach'
      && s._activationLocalRestoreQueuedAt
      && Date.now() - Number(s._activationLocalRestoreQueuedAt || 0) < 30000) {
    s._rawOutputSuppressedDuringAttachRestoreAt = Date.now();
    s._rawOutputSuppressedDuringAttachRestoreBytes = String(msg.data || '').length;
    return;
  }
  const outputFrame = Number(msg.frame);
  if (s._snapshotPending && s._snapshotRequestSource === 'attach' && Number.isFinite(outputFrame)) {
    const lastOutputFrame = Number(s._lastOutputFrame);
    if (Number.isFinite(lastOutputFrame) && outputFrame <= lastOutputFrame) {
      s._staleOutputFrameSkippedDuringAttachAt = Date.now();
      s._staleOutputFrameSkippedDuringAttach = outputFrame;
      return;
    }
  }
  // Width arbitration: a SECONDARY viewer (its terminal width differs from the
  // shared PTY width) must NOT apply the raw, PTY-width-positioned byte stream —
  // the absolute cursor moves would clamp/strand and corrupt this viewer's
  // scrollback. Secondary viewers render from server-pushed reflowed snapshots
  // (restoreSource:'secondary-push') at their OWN width instead. The server also
  // skips sending us these frames, but guard here too (in-flight frames around a
  // role transition). See onViewerRole / _maybeReconcile.
  if (s._viewerRole === 'secondary') return;
  // Discard output frames strictly behind what we've already applied (stale
  // reconnect-replay). seqLess is lifecycle-then-bytes aware. Normal streaming
  // frames have seq >= localSeq (seqLess false) so they are NOT skipped.
  if (msg.seq != null && s._localSeq != null && window.TerminalReconciler
      && window.TerminalReconciler.seqLess(msg.seq, s._localSeq)) {
    return;
  }
  // Track the server's post-batch seq marker so the reconciler can tell whether
  // the client has caught up to the server's authoritative state. Every path
  // below applies/queues this frame, so record it once here.
  if (msg.seq != null) s._localSeq = msg.seq;
  if (msg.data) {
    const sanitizedData = _stripLeakedTerminalRestoreArtifacts(msg.data);
    if (sanitizedData !== msg.data) {
      msg = { ...msg, data: sanitizedData };
      s._liveOutputSanitizedRestoreArtifactsAt = Date.now();
    }
  }
  _terminalRenderMarkDirty(s, 'output-received');
  // Flow control: count the received bytes toward this session's render backlog.
  // Counted once here (before stub/fast/RAF branches) on the raw received length,
  // so queue-merges and carry prefixes below don't double-count; the matching
  // decrement happens as bytes are applied in _terminalRawWriteTracked.
  _flowNoteReceived(s, msg.data ? String(msg.data).length : 0);
  // Situation changed: new PTY bytes mean the screen content moved, so un-stick the
  // render-stable latch — the next activation must re-validate this frame.
  if (Number.isFinite(outputFrame)) {
    s._lastOutputFrame = Math.max(Number(s._lastOutputFrame) || 0, outputFrame);
  }
  const outputVisible = state.activeTab === msg.id || isSessionVisibleInSplit(msg.id);
  if (window.CTM_BACKGROUND_OUTPUT_LANE !== false && !outputVisible) {
    _markTerminalOutputMutation(s, msg.data);
    _terminalQueueOutputForLater(s, msg.data);
    _terminalRenderCheckFullyRendered(s, 'output-buffered-background');
    return;
  }

  const markOutputActivity = (data, derivations) => {
    // Output bytes paint the terminal; they never touch the session STATUS. The server
    // ledger classifies agent vs viewer output (classifyPtyChunk) and sends the verdict row.
    // _lastOutputAt survives only as the terminal's own write/geometry quiet clock.
    const suppressUiRefreshOutput = _shouldSuppressClientUiRefreshOutput(s, data);
    const resumeState = _resumeStateForSession(s);
    const resumeNoiseOnly = !!(resumeState && resumeState.inputEnabled === false
      && window.ResumeNoise
      && window.ResumeNoise.classifyResumeNoise(_clientAgentTypeForSession(s), data).noiseOnly);
    if (!resumeNoiseOnly &&
        _isClientActiveOutput(s, data, derivations) &&
        !suppressUiRefreshOutput &&
        !(s._waitingForInput && _isClientCodexStatusOnlyOutput(s, data, derivations))) {
      s._lastOutputAt = Date.now();
    }
    return suppressUiRefreshOutput;
  };

  // Phase 1B: if terminal hasn't been created yet (lazy stub), just buffer
  if (!s.term) {
    const stubDerivations = _clientOutputDerivations(msg.data);
    _markTerminalOutputMutation(s, msg.data);
    markOutputActivity(msg.data, stubDerivations);
    _terminalQueueOutputForLater(s, msg.data);
    _terminalRenderCheckFullyRendered(s, 'output-buffered-stub');
    return;
  }

  let data = _normalizeCodexPromptBackground(s, msg.data);
  data = _consumeRestorePlaceholderForLiveOutput(s, data);
  const codexSkillSelectionCarry = _codexNativeSkillPickerSelectionCarryPrefix(s, data);
  if (codexSkillSelectionCarry) data = codexSkillSelectionCarry + data;
  _markClaudeTuiFrame(s, data, 'output');
  _markTerminalOutputMutation(s, data);
  if (msg.codexNativeSkillRedraw
      && _isClientCodexSession(s)
      && _terminalRecentInputAgeMs(s) <= TERMINAL_INTERACTIVE_CHUNK_INPUT_WINDOW_MS
      && (state.activeTab === msg.id || isSessionVisibleInSplit(msg.id))) {
    s._lastOutputAt = Date.now();
    if (s.writer._chunking) {
      _terminalQueueOutputForLater(s, data);
      _terminalRenderCheckFullyRendered(s, 'codex-native-redraw-buffered-during-chunk');
      return;
    }
    if (s.writer.queue) {
      data = s.writer.queue + data;
      s.writer.queue = '';
      s.writer.scheduled = false;
    }
    if (_terminalQueueHasOpenSynchronizedFrame(data)) {
      _terminalQueueOutputForLater(s, data);
      _scheduleTerminalWriterQueueFlush(s, msg.id, 'codex-native-skill-redraw-held');
      return;
    }
    const redrawAnchor = _captureTerminalNoFollowWriteAnchor(s);
    chunkedWrite(s, data, () => {
      _scheduleCodexSubmittedPromptRowReconcileForOutput(s, msg.id, data, 'codex-native-skill-redraw-fast-written');
      _scheduleCodexNativeComposerCursorRepair(s, 'codex-native-skill-redraw-fast');
      if (_shouldTerminalAutoFollow(s)) {
        if (!_scheduleCodexNativeComposerMaintenance(s, 'codex-native-skill-redraw-fast')) _maybeEnsureScrolledToBottom(s, 'codex-native-skill-redraw-fast');
      } else {
        _restoreTerminalNoFollowWriteAnchor(s, redrawAnchor, 'codex-native-skill-redraw-fast-preserve-user-scroll');
      }
      _codexNativeComposerAcknowledgeProviderNavigationOutput(s, data, 'codex-native-skill-redraw-fast-written');
    }, { source: 'codex-native-skill-redraw' });
    return;
  }
  const outputDerivations = _clientOutputDerivations(data);
  if (_isClientCodexSession(s) &&
      _translatedTerminalTextHasCodexBusyStatus(outputDerivations.statusStripped())) {
    _clearCodexNativeComposerState(s, 'busy-output');
    _scheduleCodexSubmittedPromptRowReconcile(msg.id, 'busy-output-received', { delayMs: 90 });
  }

  markOutputActivity(data, outputDerivations);

  const directInlineInputEcho = _isClientCodexSession(s)
    && _isInlineInputEchoFrame(data)
    && _terminalRecentInputAgeMs(s) <= TERMINAL_INTERACTIVE_CHUNK_INPUT_WINDOW_MS
    && (state.activeTab === msg.id || isSessionVisibleInSplit(msg.id))
    && !s._snapshotRestoreInProgress
    && !s.writer._chunking
    && !s.writer.scheduled
    && !s.writer.queue;
  if (directInlineInputEcho) {
    _terminalWriteTracked(s, data, 'codex-inline-input-echo', () => {
      _scheduleCodexSubmittedPromptRowReconcileForOutput(s, msg.id, data, 'codex-inline-input-echo-written');
      _scheduleCodexNativeComposerCursorRepair(s, 'codex-inline-input-echo');
      _codexNativeComposerAcknowledgeProviderNavigationOutput(s, data, 'codex-inline-input-echo-written');
      _terminalRenderCheckFullyRendered(s, 'codex-inline-input-echo-written');
    });
    return;
  }

  if (msg.codexNativeSkillRedraw
      && (state.activeTab === msg.id || isSessionVisibleInSplit(msg.id))
      && !s.writer._chunking) {
    const idlePromptRedraw = _isClientCodexIdlePromptRedraw(s, data, outputDerivations);
    if (s.writer.queue) {
      data = s.writer.queue + data;
      s.writer.queue = '';
      s.writer.scheduled = false;
    }
    if (_terminalQueueHasOpenSynchronizedFrame(data)) {
      _terminalQueueOutputForLater(s, data);
      _scheduleTerminalWriterQueueFlush(s, msg.id, 'codex-native-skill-redraw-held');
      s._lastOutputAt = Date.now();
      return;
    }
    const redrawAnchor = _captureTerminalNoFollowWriteAnchor(s);
    chunkedWrite(s, data, () => {
      _scheduleCodexSubmittedPromptRowReconcileForOutput(s, msg.id, data, 'codex-native-skill-redraw-written');
      _scheduleCodexNativeComposerCursorRepair(s, 'codex-native-skill-redraw');
      if (_shouldTerminalAutoFollow(s)) {
        if (!_scheduleCodexNativeComposerMaintenance(s, 'codex-native-skill-redraw')) _maybeEnsureScrolledToBottom(s, 'codex-native-skill-redraw');
      } else {
        _restoreTerminalNoFollowWriteAnchor(s, redrawAnchor, 'codex-native-skill-redraw-preserve-user-scroll');
      }
      if (idlePromptRedraw && _shouldReconcileCodexTransientStatusRows(s)) {
        _scheduleCodexTransientStatusReconcile(msg.id, 'idle-prompt-redraw');
      }
      _codexNativeComposerAcknowledgeProviderNavigationOutput(s, data, 'codex-native-skill-redraw-written');
    }, { source: 'codex-native-skill-redraw' });
    s._lastOutputAt = Date.now();
    return;
  }

  // followMode is maintained by the term.onScroll listener — no manual check needed here.

  // RAF write batcher — coalesces rapid output chunks into ~60fps frames.
  const sid = msg.id;
  _terminalQueueOutputForLater(s, data);
  _terminalRenderCheckFullyRendered(s, 'output-queued');
  _scheduleTerminalWriterQueueFlush(s, sid, 'output');
}

function _settleReconcileSnapshotGuard(s, msg) {
  if (!s || (msg.restoreReason !== 'reconcile' && msg.restoreSource !== 'reconcile')) return 'not-reconcile';
  const decision = window.StateSyncClient?.reconcileCompletionDecision?.(
    s._reconcileInFlightUntil,
    Date.now(),
  );
  // Fail closed if the helper is unavailable: the time comparison in
  // _maybeReconcile still releases the guard naturally at its deadline.
  if (!decision) return 'hold';
  s._reconcileInFlightUntil = decision.inFlightUntil;
  return decision.action;
}

function _recordTerminalReconcileProbe(s, id, probe) {
  if (!s) return;
  s._lastTerminalReconcileProbe = {
    at: Date.now(),
    id,
    reason: probe && probe.reason || '',
    verdict: probe && probe.verdict || '',
    action: probe && probe.action || '',
    provider: _clientAgentTypeForSession(s),
    viewerRole: s._viewerRole || 'primary',
    active: state.activeTab === id,
    visibleInSplit: isSessionVisibleInSplit(id),
    cols: Number(s.term?.cols || 0),
    rows: Number(s.term?.rows || 0),
    serverCols: Number(s._serverFpCols || 0),
    serverRows: Number(s._serverFpRows || 0),
    localSeq: s._localSeq == null ? null : String(s._localSeq),
    serverSeq: s._serverSeq == null ? null : String(s._serverSeq),
    serverFp: s._serverFp || null,
    clientFp: probe && probe.clientFp || null,
    pendingWrites: Number(probe && probe.pendingWrites) || 0,
    editing: !!(probe && probe.editing),
    codexDivergeKey: probe && probe.codexDivergeKey || null,
    codexLastDivergeKey: s._codexReflowDivergeKey || null,
    codexFailStreak: Number(s._codexReflowFailStreak || 0),
    codexLastReflowAt: Number(s._codexReflowSettleAt || 0),
  };
}

function _scheduleInputSettleRecheck(s, id) {
  if (!s || s._exited || !id) return;
  if (s._inputSettleRecheckTimer) clearTimeout(s._inputSettleRecheckTimer); // coalesce to the LAST keystroke
  s._inputSettleRecheckTimer = setTimeout(() => {
    s._inputSettleRecheckTimer = null;
    if (s._exited) return;
    if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return;
    _terminalPresentationIntegration.observePendingInput(s, Date.now());
    _ensureReadinessHonestyMonitor();
    // Still mid-compose (a keystroke landed within the hold) — let the next one re-arm
    // rather than reconcile under an active composer.
    if (_terminalRecentUserInputActive(s)) { _scheduleInputSettleRecheck(s, id); return; }
    if (s._secondarySnapshotDeferred) {
      if (_replayDeferredSecondarySnapshotAfterInput(s, id)) return;
      if (s._secondarySnapshotDeferred) {
        _scheduleInputSettleRecheck(s, id);
        return;
      }
    }
    // First sight ARMS the divergence (1s persistence gate); the settle-recheck confirms it
    // ~1.15s later — same two-sighting contract the heartbeat/self-check path uses.
    try { _maybeReconcile(s, id, 'input-settle'); } catch {}
    try { _maybeRecoverClaudeStaleWidthRender(id, 'input-settle'); } catch {}
    if (s._reconcileDivergedSince || s._claudeViewportGarbleSince) _scheduleSettleRecheck(s, id);
  }, INPUT_SETTLE_RECHECK_MS);
  if (s._inputSettleRecheckTimer && s._inputSettleRecheckTimer.unref) s._inputSettleRecheckTimer.unref();
}
