'use strict';

// A queued claim's dedupe key stays set while the server's bounded replay is due, but not
// forever: the deadline is the ack's own replay due time (when it carries one) plus
// GEOMETRY_QUEUED_CLAIM_DUE_GRACE_MS, or -- when it does not -- the server's 10 s minimum
// owner hold (GEOMETRY_OWNER_MIN_HOLD_MS) plus the same grace, measured from the send.
const GEOMETRY_QUEUED_CLAIM_DUE_GRACE_MS = 5000;
const GEOMETRY_QUEUED_CLAIM_SENT_DEADLINE_MS = 15000;

function _geometryClaimAckDeadlineDecision(state, nowMs) {
  const sentAt = Number(state && state.sentAt) || 0;
  const now = Number(nowMs) || 0;
  if (!sentAt) return { fire: false, awaitingMs: 0 };
  const awaitingMs = Math.max(0, now - sentAt);
  if (awaitingMs < GEOMETRY_CLAIM_ACK_DEADLINE_MS) return { fire: false, awaitingMs };
  return { fire: true, awaitingMs };
}

// The queued-claim deadline in epoch ms: the server's replay due time (or the send-time
// fallback) plus the grace, or 0 when the session carries neither timestamp.
function _geometryQueuedClaimDeadlineMs(s) {
  const dueAt = Math.max(0, Number(s?._terminalGeometryClaimQueuedV2?.dueAt) || 0);
  if (dueAt > 0) return dueAt + GEOMETRY_QUEUED_CLAIM_DUE_GRACE_MS;
  const sentAt = Math.max(0, Number(s?._terminalGeometryClaimSentAtV2) || 0);
  return sentAt > 0 ? sentAt + GEOMETRY_QUEUED_CLAIM_SENT_DEADLINE_MS : 0;
}

// A queued claim whose bounded replay never resolved is finished: clear the queued flag, the
// dedupe key and the awaiting record so the next keystroke asks again. No send happens here --
// the input path owns the re-ask, so this can never self-drive a claim loop.
function _abandonQueuedTerminalGeometryClaimV2(s) {
  if (!s) return false;
  s._terminalGeometryClaimQueuedV2 = null;
  s._terminalGeometryClaimAwaitingV2 = null;
  s._terminalGeometryClaimSentKeyV2 = null;
  s._terminalGeometryClaimSentAtV2 = 0;
  _sessionGeometryRuntimeFor(s)?.setPending(false);
  _sessionGeometryRuntimeFor(s)?.setQueued(false);
  return true;
}

function _evaluateGeometryClaimAckDeadline(s, now) {
  const id = s && s._id;
  if (!id || !s.term) return false;
  const awaiting = s._terminalGeometryClaimAwaitingV2;
  if (!awaiting) {
    s._geometryClaimAckDeadlineExhaustedReported = false;
    return false;
  }
  if (s._terminalGeometryClaimQueuedV2) {
    // Keep the sweep alive (return true) until the queued replay's bounded deadline, then treat
    // the claim as finished so a later keystroke can take the terminal back.
    s._geometryClaimAckDeadlineExhaustedReported = false;
    const deadlineMs = _geometryQueuedClaimDeadlineMs(s);
    if (!deadlineMs || Number(now || 0) < deadlineMs) return true;
    return _abandonQueuedTerminalGeometryClaimV2(s);
  }
  const decision = _geometryClaimAckDeadlineDecision({ sentAt: s._terminalGeometryClaimSentAtV2 }, now);
  if (!decision.fire) return true;
  const measurementId = Number(awaiting.measurementId || 0);
  const reclaimed = _reclaimGeometryAfterRevoke(s, id, 'ack-deadline');
  if (reclaimed) {
    // A fresh claim was sent by _reclaimGeometryAfterRevoke -> _recordTerminalFitMeasurement ->
    // _sendTerminalGeometryClaimV2, which already re-stamped `_terminalGeometryClaimSentAtV2`.
    // Nothing else to do here; the deadline clock is now measuring the NEW claim.
    return true;
  }
  // Either the 3/30s shared re-mint budget is exhausted, or there is no rendered grid to re-mint
  // from. Either way, stop trying and leave the state for the server-side remediation to
  // converge -- report the exhaustion exactly once per awaiting episode.
  if (!s._geometryClaimAckDeadlineExhaustedReported) {
    s._geometryClaimAckDeadlineExhaustedReported = true;
    const attempts = (s._revokeReclaimTimestamps || []).length;
    _reportResumeBeacon('geometry-claim-ack-deadline-exhausted', id, now, {
      attempts,
      awaitingMs: decision.awaitingMs,
      measurementId,
    }, 0);
  }
  return true;
}

// The gap-TTL keyframe heal is deleted -- inferring the server is behind
// from a client-side apply-pending timeout and asking for a keyframe unprompted is exactly the
// heal-loop class this change removes. A genuinely stalled apply pipeline is now surfaced report-only
// by `_terminalApplyPipelineStallSweep` (below); nothing client-side force-clears the pending
// flag or requests recovery on its own any more.

function _reportRenderRecoveryObservation(message) {
  const detail = message || {};
  const id = String(detail.sessionId || state.activeTab || '');
  if (id) {
    send({ type: 'client-diag', id, event: 'render-recovery-observed', details: {
      reason: String(detail.reason || 'unknown').slice(0, 80),
    }});
  }
  return { applied: false, diagnosticOnly: true };
}

function _captureTerminalCanvasMetrics(s) {
  const out = { backingW: 0, cssW: 0, dpr: Math.round((window.devicePixelRatio || 1) * 100) / 100, renderer: 'dom' };
  try {
    const canvas = s && s.container && s.container.querySelector('.xterm-screen canvas');
    if (canvas) {
      out.renderer = 'canvas';
      out.backingW = Math.round(Number(canvas.width) || 0);
      out.cssW = Math.round(canvas.getBoundingClientRect().width) || 0;
    }
  } catch (_) { /* measurement is best-effort */ }
  return out;
}

function _reportActivationGeometryAudit(s, sessionId, commit, before) {
  try {
    if (!s || !s.term || !commit) return;
    const correctedCols = Math.floor(Number(s.term.cols) || 0);
    const correctedRows = Math.floor(Number(s.term.rows) || 0);
    const dpr = (before && before.dpr) || (window.devicePixelRatio || 1);
    const backingW = (before && before.backingW) || 0;
    const cssW = (before && before.cssW) || 0;
    const stretchPct = backingW > 0 ? Math.max(0, Math.round(((cssW * dpr) / backingW - 1) * 100)) : 0;
    const deltaCols = commit.cols && correctedCols ? correctedCols - commit.cols : 0;
    const deltaRows = commit.rows && correctedRows ? correctedRows - commit.rows : 0;
    if (deltaCols === 0 && deltaRows === 0 && stretchPct < 8) return;
    _reportResumeBeacon('terminal-activation-geometry-audit', sessionId, Date.now(), {
      switchPath: s._restoreDeferred ? 'deferred' : 'seed',
      geometry: {
        committedCols: commit.cols, committedRows: commit.rows,
        correctedCols, correctedRows,
        stretchPct, stableCount: commit.stableCount, fallbackUsed: commit.fallbackUsed === true,
        renderer: (before && before.renderer) || 'dom',
        containerW: commit.containerW || 0, containerH: commit.containerH || 0,
        cellH: commit.cellH || 0, metricsReady: commit.metricsReady === true,
      },
    }, 0);
  } catch (_) { /* diagnostics must never break activation */ }
}

function _beginActivationPaintTelemetry(sessionId, switchingTabs, fromSessionId) {
  const s = state.sessions.get(sessionId);
  if (!s) return;
  const deferred = !!(s._restoreDeferred || s._restoreResuming || s._restoreStarting
    || s._restoreDeferredStarting || s.needsTerminal);
  const prior = _activationPaintTelemetry.get(sessionId);
  if (prior) {
    if (prior.timer) clearTimeout(prior.timer);
    _reportActivationPaint(sessionId, { force: true, token: prior.token });
  }
  const row = {
    token: ++_activationPaintTelemetrySeq,
    t0: _activationClickTimestamps.get(sessionId),
    deferred,
    cold: deferred,
    switchingTabs: !!(switchingTabs && fromSessionId && state.sessions.has(fromSessionId)),
    l0Outcome: 'bypass',
    switchPath: deferred ? 'deferred' : 'seed',
    hotRejectReason: 'unrecorded',
    firstPaintMs: null,
    pixelsReported: false,
    switchReported: false,
    timer: null,
  };
  s._activationMetricDimensions = row;
  row.timer = setTimeout(() => {
    row.timer = null;
    if (!row.pixelsReported || !row.switchReported) {
      row.l0Outcome = (row.l0Outcome === 'hit' || row.l0Outcome === 'evicted-hit') ? row.l0Outcome : 'error'; // An evicted hit stays a hit
      _reportActivationPaint(sessionId, { force: true, token: row.token });
    }
  }, 15000);
  _activationPaintTelemetry.set(sessionId, row);
  // FIFO cap, same idiom as _pendingResumeProjections (onResumeState) — a
  // session-keyed telemetry Map with no lifecycle-wired eviction otherwise grows for
  // every session ever activated in the tab's lifetime.
  while (_activationPaintTelemetry.size > 256) {
    _activationPaintTelemetry.delete(_activationPaintTelemetry.keys().next().value);
  }
}

function _hotActivationRejectReason(s) {
  const reason = (() => {
    if (!s || !s.term || s.needsTerminal) return 'disposed';
    if (s.writer && s.writer._queueTruncated) return 'truncated';
    if (s._serverDroppedOutput) return 'serverDropped';
    if (s._restoreDeferred) return 'parked';
    // The geometry-authority veto (input lease
    // not 'accepted') is the dominant real cause and must win over the generic checks
    // below — otherwise it silently collapses into 'noContent'/'other' whenever the
    // vetoed terminal also happens to look content-empty, hiding the true reason.
    // The candidate record's `at`
    // timestamp was recorded but never consulted, so a geometry veto from an EARLIER switch
    // could win this priority check and mislabel a later, unrelated reject. Honor the record
    // only when it is a fresh REJECT (ok === false, within 5s) — a stale or accepted record
    // contributes nothing and the label falls through to 'unrecorded'.
    const _cand = s._hotActivationReuseCandidateLast;
    const _candFresh = !!_cand && _cand.ok === false
      && Date.now() - Number(_cand.at || 0) < 5000;
    const r = _candFresh ? String(_cand.reason || '') : '';
    if (r === 'geometry-authority-pending') return 'geometry-authority-pending';
    // false-reject fix: _terminalMeaningfulContentForHotReuse can say
    // "no content" for a long-running session whose oldest ~120 rows are blank even
    // though the viewport/near buffer plainly has output. Re-check a shorter top-of-
    // buffer scan (limit 80) before committing to 'noContent' — a hit there means the
    // buffer HAS meaningful content, so fall through to the next check instead of
    // force-classifying (never force-ACCEPT the hot path; only skip this one reason).
    if (!_terminalMeaningfulContentForHotReuse(s) && !_terminalBufferHasMeaningfulContent(s, 80)) {
      return 'noContent';
    }
    if (/dimension|grid/.test(r)) return 'dims';
    return r ? 'other' : 'unrecorded';
  })();
  // Hot-cache reject-reason counter. No cheap
  // client->server diagnostic channel exists for this today, so this stays a
  // client-side-aggregated plain counter map rather than building new transport. Purely additive —
  // does not change this function's return value.
  if (!window._ctmHotActivationRejects) window._ctmHotActivationRejects = Object.create(null);
  window._ctmHotActivationRejects[reason] = (window._ctmHotActivationRejects[reason] || 0) + 1;
  return reason;
}

function _markActivationPaintPath(sessionId, switchPath, hotRejectReason) {
  const row = _activationPaintTelemetry.get(sessionId);
  if (!row) return;
  if (['hot', 'delta', 'unchanged', 'seed', 'deferred', 'coalesced'].includes(switchPath)) {
    row.switchPath = switchPath;
  }
  if (hotRejectReason) row.hotRejectReason = hotRejectReason;
  // Pure counters into
  // the open switch episode, if any — no effect on the switchPath/hotRejectReason above.
  const episode = state.sessions.get(sessionId)?._switchPaintEpisode;
  if (episode) {
    window.StateSyncClient?.noteEpisodePlan?.(episode, switchPath, hotRejectReason);
    if (switchPath === 'hot') window.StateSyncClient?.noteEpisodeHotPath?.(episode, true);
  }
}

function _captureActivationFirstPaint(sessionId, token) {
  const row = _activationPaintTelemetry.get(sessionId);
  if (!row || row.firstPaintMs != null) return false;
  if (token != null && Number(token) !== Number(row.token)) return false;
  const s = state.sessions.get(sessionId);
  if (!s || state.activeTab !== sessionId || !_terminalBufferHasMeaningfulContent(s, 20)) return false;
  row.firstPaintMs = Math.max(0, _now() - row.t0);
  return true;
}

function _reportActivationPaint(sessionId, opts) {
  const row = _activationPaintTelemetry.get(sessionId);
  if (!row || !Number.isFinite(row.t0)) return false;
  if (opts?.token != null && Number(opts.token) !== Number(row.token)) return false;
  const s = state.sessions.get(sessionId);
  if (!(opts && opts.force) && s && !_terminalBufferHasMeaningfulContent(s, 20)) return false;
  const details = {
    l0Outcome: row.l0Outcome,
    switchPath: row.switchPath,
    hotRejectReason: row.hotRejectReason,
    cold: row.cold,
  };
  if (row.deferred && !row.pixelsReported) {
    row.pixelsReported = true;
    _reportResumeBeacon('ctm_resume_time_to_pixels', sessionId, row.t0, details, row.firstPaintMs);
  }
  if (row.switchingTabs && !row.switchReported) {
    row.switchReported = true;
    _reportResumeBeacon('ctm_switch_time_to_paint', sessionId, row.t0, details, row.firstPaintMs);
    // (tests/switch-episode-summary.test.js): reuse this same time-to-paint value as ttpMs on the
    // open switch episode, if any. Pure counter — no effect on the beacon above.
    // the routed-hot path already settled+nulled the episode before this call runs, so this
    // only ever fires for the still-open unchanged/hot-cache path — the episode's one settle.
    if (s && s._switchPaintEpisode) {
      window.StateSyncClient?.noteEpisodeTtp?.(s._switchPaintEpisode, row.firstPaintMs);
      _settleSwitchPaintEpisode(s, 'unchanged-hot');
    }
  }
  if ((!row.deferred || row.pixelsReported) && (!row.switchingTabs || row.switchReported)) {
    if (row.timer) clearTimeout(row.timer);
    _activationPaintTelemetry.delete(sessionId);
  }
  return true;
}

function _scheduleActivationPaintReport(sessionId) {
  const row = _activationPaintTelemetry.get(sessionId);
  if (!row) return;
  const token = row.token;
  requestOwnerFrame(row, '_paintReportRaf', function reportActivationPaint() {
    _captureActivationFirstPaint(sessionId, token);
    _reportActivationPaint(sessionId, { token });
  });
}

function _completeRoutedActivationPaint(sessionId) {
  const row = _activationPaintTelemetry.get(sessionId);
  if (!row) return;
  _settleSwitchPaintEpisode(state.sessions.get(sessionId), 'routed-hot');
  row.l0Outcome = 'bypass';
  _markActivationPaintPath(sessionId, 'hot', '');
  const token = row.token;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    _captureActivationFirstPaint(sessionId, token);
    _reportActivationPaint(sessionId, { force: true, token });
  }));
}

// The apply-pipeline stall sweep: a backlogged apply pipeline can let received state-sync frames
// sit without reaching applied, with no
// existing watchdog covering "the apply pipeline is backlogged and nothing progresses" (the
// running-slot 2.5s check, the supervisor token reaper's 10s deadline, and the write-callback 2s
// timeout only ever cover a frame that already began). This sweep runs once per session out of
// the existing 2s writer-health reaper (_reapStateSyncApplySupervisors) and ships a small
// client-diag snapshot within 5s of a detected stall. It is REPORT-ONLY -- it never heals,
// retires, resets, or forces a keyframe. Frames are written straight to xterm, so a stall here
// means "frames keep arriving but xterm's write callback is not firing".
//
// (Historical: supervisor offer/onInteractiveReserved are
// deleted by the delivery-path reset; kept for the "why appliedSeq not settled"
// reasoning below, which still holds): under sustained typing, an input-correlated frame
// arriving while another is applying reserved the slot and CANCELLED the running apply
// (supervisor offer() -> onInteractiveReserved -> owner.cancel -> finishSuperseded ->
// 'superseded' receipt).
// With large keyframes every frame can cancel the previous one, so frames keep arriving and
// keep settling 'superseded' while NOTHING ever renders. Folding a "settled" seq into
// the progress mark made the probe blind to exactly that stall (settled kept pace with
// received). The progress mark is therefore appliedSeq ONLY (rendered/acked frames); the probe's
// own receivedSeq-arrival gate (public/js/terminal-apply-stall.js) is what excludes the
// idle-after-rejection false positive instead.
function _stampStateSyncSettlement(s, msg, disposition) {
  if (!s) return;
  const d = String(disposition || '').slice(0, 32);
  s._stateSyncLastSettledDisposition = d;
  s._stateSyncSettledCounts = s._stateSyncSettledCounts || {};
  s._stateSyncSettledCounts[d] = (s._stateSyncSettledCounts[d] || 0) + 1;
}

function _terminalApplyPipelineStallSweep(s, nowMs) {
  if (!s?._id || !s.term || !window.TerminalApplyStall) return;
  if (!s._stateSyncApplyStallProbe) {
    s._stateSyncApplyStallProbe = window.TerminalApplyStall.createApplyPipelineStallProbe();
  }
  const probe = s._stateSyncApplyStallProbe;

  // Fix:
  // The progress mark MUST be the ACKED seq (`_stateSyncBaseline.seq`, stamped in
  // `_sendFrameAck` -- state-sync-client.js ~859, exactly the quantity the server emitter's
  // in-flight gate waits on), never the client's own parse-completion mark (stamped in
  // `_finishFrameApply` -- state-sync-client.js ~992, before verification and before the ack).
  // A ~300KB keyframe that PARSES but is never rendered/acked still advances that
  // parse-completion mark while nothing has actually settled -- folding it in (as an earlier
  // version of this probe did, matching `_deriveTerminalTailReadiness`'s 'apply-lag' expression in
  // runtime-13.js) made the probe blind to exactly that stall. Also NOT
  // `_stateSyncLastRenderedSeq`: it legitimately lags acks during paint coalescing and would
  // create false reports.
  const receivedSeq = Number(s._stateSyncLastReceivedSeq || 0);
  const appliedSeq = Number(s._stateSyncBaseline?.seq || 0);
  const hidden = document.hidden === true || document.visibilityState === 'hidden'
    || (state.activeTab !== s._id
      && !(typeof isSessionVisibleInSplit === 'function' && isSessionVisibleInSplit(s._id)));

  const decision = probe.observe({
    receivedSeq,
    appliedSeq,
    hidden,
  }, nowMs);
  if (decision.action === 'none') return;

  const pendingFrame = s._stateSyncFrameContent?.pendingFrame || null;
  const recovery = s._stateSyncAuthoritativeRecovery || null;
  const settledCounts = s._stateSyncSettledCounts || {};
  // Report-only --
  // this probe MEASURES a stalled apply pipeline and never heals it (no retire-attempt, no
  // detach-queue, no keyframe request, no authoritative-recovery kick). `gate` names the most
  // likely reason nothing is progressing, purely for diagnosis.
  const gate = recovery ? 'authoritative-recovery-pending' : 'unknown';
  // Flattened to scalars only: lib/client-diag-handler.js's generic intake branch
  // keeps at most 24 detail keys and only number/boolean/string/array-of-string values -- a
  // nested object value is silently DROPPED, so the earlier queue/mutations/supervisor/lease/
  // pendingFrame/recovery/keyframeRequest sub-objects never persisted.
  send({
    type: 'client-diag',
    id: s._id,
    event: 'state-sync-apply-pipeline-stalled',
    details: {
      action: decision.action,
      stalledMs: Number(decision.stalledMs || 0),
      reports: Number(decision.reports || 0),
      gate,
      receivedSeq,
      appliedSeq,
      settledSeq: Number(s._stateSyncLastSettledSeq || 0),
      applyStartedAgeMs: s._stateSyncFrameApplyStartedAt ? nowMs - s._stateSyncFrameApplyStartedAt : 0,
      pendingFrameSeq: Number(pendingFrame?.seq || 0),
      lastSettled: String(s._stateSyncLastSettledDisposition || '').slice(0, 48),
      supersededCount: Number(settledCounts.superseded || 0),
      appliedCount: Number(settledCounts.applied || 0),
      recoveryReason: recovery ? String(recovery.reason || '').slice(0, 48) : '',
      recoveryAgeMs: recovery ? nowMs - Number(recovery.requestedAt || 0) : 0,
    },
  });
  // Each diag row counts settlements since the LAST report, not cumulatively.
  s._stateSyncSettledCounts = {};
}
