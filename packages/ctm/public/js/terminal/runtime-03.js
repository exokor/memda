'use strict';

// Rate-limits a readiness-violation beacon to once per
// (kind, viewEpoch, resume-generation) tuple so a stuck violation doesn't flood the diag ring
// every sweep tick while it remains true. An earlier runtime reset merge deleted these while keeping
// both call sites below intact.
function _readinessViolationKey(s, kind) {
  const v = _sessionViewState(s);
  const rs = _resumeStateForSession(s);
  return [kind, Number(v?.viewEpoch || 0), Number(rs?.generation || 0)].join(':');
}

function _reportReadinessViolationOnce(s, kind, since, gates, extraDetails) {
  const key = _readinessViolationKey(s, kind);
  if (!s._readinessViolationKeys) s._readinessViolationKeys = new Set();
  if (s._readinessViolationKeys.has(key)) return;
  s._readinessViolationKeys.add(key);
  if (s._readinessViolationKeys.size > 20) {
    s._readinessViolationKeys.delete(s._readinessViolationKeys.values().next().value);
  }
  _reportResumeBeacon('readiness-violation', s._id, since, { kind, gates: gates || [], ...(extraDetails || {}) });
}

// The durable cover-over-content row recorded only gates=[], so a cover
// that outlived its session by ~11 min could not be attributed. This snapshot names the three
// candidate holders beside the mounted element: storeLifecycle null/'active' with an overlay
// still in the DOM (the store forgot the session or already cleared it, so the clear is a silent
// no-op), storeLifecycle 'resume-blocked' (shared element, every dismissal refuses it),
// lastDismiss null or older than the cover (no dismissal ran). Instrumentation only: it reads
// state and never shows, dismisses or re-mounts anything. A missing/blocked DOM or CSS.escape
// degrades to 0/'' -- instrumentation must never be able to break the readiness sweep.
function _coverTruthSnapshot(s) {
  const id = String(s?._id || '');
  let containers = [];
  let overlaysInDom = 0;
  let label = null;
  try {
    if (id && typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id;
      containers = Array.from(document.querySelectorAll('.term-container[data-session-id="' + escaped + '"]'));
    }
    overlaysInDom = containers.reduce((n, c) => n + (c?.querySelectorAll?.(':scope > .snapshot-loading-overlay')?.length || 0), 0);
    label = s?.container?.querySelector?.('.snapshot-loading-overlay .snapshot-loading-text') || null;
  } catch (_) { /* expected: a missing/blocked DOM or CSS.escape must degrade the snapshot to zeros, never break the sweep */ }
  const rs = _resumeStateForSession(s);
  return {
    storeLifecycle: _presentationStore.getSessionState(id)?.lifecycle ?? null,
    termContainers: containers.length,
    overlaysInDom,
    labelHead: String(label?.textContent || '').slice(0, 48),
    rsState: String(rs?.state || ''),
    rsDismissBlocked: rs?.dismissBlocked === true,
    restoreFlags: {
      resumeLoading: s?.resumeLoading === true,
      deferred: !!s?._restoreDeferred,
      resuming: !!s?._restoreResuming,
      starting: !!s?._restoreStarting,
    },
    bootstrapPending: s?._terminalBootstrapPending === true,
    lastDismiss: s?._lastOverlayDismiss || null,
  };
}

// Invariant: while a view is visible, blocked and not excluded, exactly one backstop is pending,
// armed with the current epoch tuple (a re-arm on a changed tuple replaces the timer; a fire on a
// stale tuple re-arms), so a blocked visible terminal can never be left without a rescue.
function _clearTerminalViewReadyBackstop(s) {
  const v = _sessionViewState(s);
  if (!v) return;
  if (v._viewReadyBackstopTimer) clearTimeout(v._viewReadyBackstopTimer);
  v._viewReadyBackstopTimer = null;
  v._viewReadyBackstopTuple = null;
  v._viewReadyBlockedSince = 0;
}

function _forceTerminalViewReadyFromBackstop(s, expectedTuple) {
  const v = _sessionViewState(s);
  if (!v || _terminalReadinessBackstopExcluded(s)) return false;
  if (_sessionVisibility(s?._id) === 'hidden') {
    _clearTerminalViewReadyBackstop(s);
    return false;
  }
  if (!_terminalEpochTuplesEqual(_terminalEpochTuple(v), expectedTuple)) {
    return _armTerminalViewReadyBackstop(s, _terminalViewReadyBlockers(s)) && false;
  }
  if (!_terminalBufferHasMeaningfulContent(s, 80)) return false;
  const blockers = _terminalViewReadyBlockers(s);
  if (!blockers.length) return _maybeMarkTerminalViewReady(s, 'viewready-backstop-settled');
  const startedAt = Number(v._viewReadyBlockedSince || Date.now());
  v._viewReadyBackstopTimer = null;
  v._viewReadyBlockedSince = 0;
  v._viewReadyForcedTuple = _terminalEpochTuple(v);
  v._viewReadyForcedAt = Date.now();
  v._viewReadyForcedBlockers = blockers.slice();
  v.blockers = blockers.filter((blocker) => blocker === 'paintPending');
  v.lastReadyTuple = _terminalEpochTuple(v);
  v.lastReadyAt = Date.now();
  if (!v.blockers.includes('paintPending')) v.lastPaintSettledAt = v.lastReadyAt;
  _setTerminalViewPhase(s, _terminalRestorePhases().READY, 'viewready-backstop');
  _dismissLoadingOverlay(s, { authority: 'activation-ready' });
  _maybeDismissRestartOverlay('session-ready:viewready-backstop');
  _reportRenderRecoveryObservation({
    directive: 'rescue',
    reason: 'viewready-backstop',
    sessionId: s._id,
  });
  const forcedAt = v._viewReadyForcedAt;
  setTimeout(() => {
    if (v._viewReadyForcedAt !== forcedAt) return;
    _maybeMarkTerminalViewReady(s, 'viewready-backstop-forced-expired');
  }, 10001);
  _reportResumeBeacon('viewready-backstop-fired', s._id, startedAt, { gates: blockers });
  return true;
}

function _armTerminalViewReadyBackstop(s, blockers) {
  const v = _sessionViewState(s);
  const delayMs = _viewReadyBackstopMs();
  if (!v || delayMs <= 0 || !blockers.length || _terminalReadinessBackstopExcluded(s)
      || _sessionVisibility(s?._id) === 'hidden'
      || !_terminalBufferHasMeaningfulContent(s, 80)) {
    _clearTerminalViewReadyBackstop(s);
    return false;
  }
  const tuple = _terminalEpochTuple(v);
  if (v._viewReadyBackstopTimer) {
    if (_terminalEpochTuplesEqual(v._viewReadyBackstopTuple, tuple)) return true;
    clearTimeout(v._viewReadyBackstopTimer);
  }
  if (!v._viewReadyBlockedSince) v._viewReadyBlockedSince = Date.now();
  v._viewReadyBackstopTuple = tuple;
  v._viewReadyBackstopTimer = setTimeout(() => {
    v._viewReadyBackstopTimer = null;
    _forceTerminalViewReadyFromBackstop(s, tuple);
  }, delayMs);
  return true;
}

function _terminalVisibleViewportHasContent(s) {
  const buffer = s?.term?.buffer?.active;
  if (!buffer || typeof buffer.getLine !== 'function') return false;
  const start = Math.max(0, Number(buffer.viewportY || 0));
  const count = Math.max(1, Number(s.term.rows || 0));
  for (let i = start; i < start + count; i += 1) {
    const line = buffer.getLine(i);
    if (line && String(line.translateToString(true) || '').trim()) return true;
  }
  return false;
}

// Report-only invariant: a visible owner terminal that is idle (not streaming, no fit owed) whose
// grid is wider than its pane can hold, or whose .xterm is scrolled sideways, for >= 10 s gets ONE
// `grid-exceeds-pane` beacon. It never resizes, fits, sends, or writes scrollLeft. Returns true
// only while armed-and-unreported so the caller keeps the sweep ticking until the beacon is out.
function _reportGridExceedsPane(s, id, now) {
  if (!s) return false;
  const visible = !!(s && s.term && s.fitAddon && (state.activeTab === id || isSessionVisibleInSplit(id)))
    && _sessionGeometrySnapshot(s).access !== 'read-only';
  let exceeds = false;
  let proposal = null;
  let scrollLeft = 0;
  if (visible) {
    proposal = _terminalLocalFitProposal(s);
    scrollLeft = Math.round(s.container?.querySelector('.xterm')?.scrollLeft || 0);
    exceeds = !s._terminalFitOwed && !_isSessionStreaming(s)
      && ((proposal && s.term.cols > _terminalFitTargetCols(s, proposal)) || scrollLeft !== 0);
  }
  if (!exceeds) {
    s._gridExceedsPaneSince = 0;
    s._gridExceedsPaneReported = false;
    return false;
  }
  if (!s._gridExceedsPaneSince) s._gridExceedsPaneSince = now;
  if (s._gridExceedsPaneReported) return false;
  if (now - s._gridExceedsPaneSince < 10000) return true;
  _recordTerminalGridClientDiagnostic(s, id, 'grid-exceeds-pane', {
    termCols: s.term.cols,
    proposalCols: proposal ? proposal.cols : 0,
    scrollLeft,
    renderer: String(s._rendererMode || ''),
    cellMetric: _terminalCellMetricKey(s),
    sinceMs: now - s._gridExceedsPaneSince,
  });
  s._gridExceedsPaneReported = true;
  return false;
}

function _sweepVisibleSessionReadinessAndPaint(now) {
  let keepRunning = false;
  for (const s of state.sessions.values()) {
    if (!s?.term) continue;
    const sessionSelected = state.activeTab === s._id || isSessionVisibleInSplit(s._id);
    if (!sessionSelected) continue;
    const rs = _resumeStateForSession(s);
    const v = _sessionViewState(s);
    const overlay = s.container?.querySelector('.snapshot-loading-overlay');
    const excluded = _terminalReadinessBackstopExcluded(s);
    const fullCover = !!(overlay && !excluded);
    const blockers = _terminalViewReadyBlockers(s);
    const live = rs?.state === window.ResumeState.STATES.LIVE;
    if (fullCover || blockers.length || live) keepRunning = true;

    // Forces a stranded geometry reclaim once this SAME visible
    // session has held the flag >=30s -- see _evaluateGeometryReclaimOnVisibleBackstop. Pin
    // keepRunning while armed so the sweep survives long enough to reach the 30s threshold.
    if (s._geometryReclaimOnVisible === true) {
      keepRunning = true;
      _evaluateGeometryReclaimOnVisibleBackstop(s, now);
    }
    // The two infinite-wait deadlines. Both return true while
    // their respective pending state is armed (awaiting/pending), so the sweep does not
    // self-terminate mid-deadline the way `fullCover`/`blockers.length`/`live` already pin it.
    if (_evaluateGeometryClaimAckDeadline(s, now)) keepRunning = true;
    // Authority probe: let the server diff this client's belief against its own truth so any
    // disagreement is named as it happens, not reconstructed afterwards.
    _reportTerminalAuthority(s, now, false);
    if (_reportGridExceedsPane(s, s._id, now)) keepRunning = true;

    const coverOverContent = fullCover && _terminalBufferHasMeaningfulContent(s, 80);
    if (coverOverContent) {
      s._readinessCoverContentSince ||= now;
      if (now - s._readinessCoverContentSince >= 1000) {
        _reportReadinessViolationOnce(s, 'cover-over-content', s._readinessCoverContentSince, blockers, {
          predicate: 'cover-over-content',
          coverTruth: _coverTruthSnapshot(s),
        });
      }
    } else {
      s._readinessCoverContentSince = 0;
    }

    const viewportEmpty = !_terminalVisibleViewportHasContent(s);
    const paintAnchorAt = window.CTM_CONTENT_PAINT_CLOCK !== false
      ? Number(s._contentPaintAt || s._terminalPaintVisibleSinceAt || 0)
      : Number(s._paintLivenessAt || s._terminalPaintVisibleSinceAt || 0);
    const paintAnchorAgeMs = paintAnchorAt > 0 ? now - paintAnchorAt : 0;
    const paintClockStale = window.CTM_CONTENT_PAINT_CLOCK !== false
      && !document.hidden
      && paintAnchorAt > 0
      && now - paintAnchorAt >= 15000;
    const blankWhileLive = live && !document.hidden
      && (viewportEmpty || paintClockStale) && !excluded;
    if (blankWhileLive) {
      const predicate = viewportEmpty ? 'viewport-empty' : 'clock-stale';
      s._readinessBlankLiveSince ||= now;
      s._readinessBlankLiveChecks = Number(s._readinessBlankLiveChecks || 0) + 1;
      if (now - s._readinessBlankLiveSince >= 1000) {
        _reportReadinessViolationOnce(s, 'blank-while-live', s._readinessBlankLiveSince, blockers, {
          predicate,
          paintAnchorAgeMs,
          appliedSeq: Number(s._contentAppliedSeq || 0),
        });
      }
    } else {
      s._readinessBlankLiveSince = 0;
      s._readinessBlankLiveChecks = 0;
    }
  }
  return { keepRunning };
}

function _maybeMarkTerminalViewReady(s, reason) {
  const v = _sessionViewState(s);
  if (!v) return false;
  const id = s && s._id;
  if (id) v.visibility = _sessionVisibility(id);
  _maybeAcceptCurrentTerminalContentForReadiness(s, reason || 'ready-check');
  let blockers = _terminalViewReadyBlockers(s);
  if (v._viewReadyForcedTuple && window.StateSyncClient.forcedReadyTupleActive({
    tupleMatches: _terminalEpochTuplesEqual(_terminalEpochTuple(v), v._viewReadyForcedTuple),
    forcedAt: Number(v._viewReadyForcedAt || 0),
    now: Date.now(),
  })) {
    blockers = blockers.filter((blocker) => blocker === 'paintPending');
  } else {
    v._viewReadyForcedTuple = null;
    v._viewReadyForcedAt = 0;
    v._viewReadyForcedBlockers = [];
  }
  v.blockers = blockers;
  v.lastReadyCheckAt = Date.now();
  v.lastReadyCheckReason = reason || 'ready-check';
  if (blockers.length) {
    _armTerminalViewReadyBackstop(s, blockers);
    _ensureReadinessHonestyMonitor();
    if (v.phase === _terminalRestorePhases().READY) {
      _setTerminalViewPhase(s, _terminalRestorePhases().PAINT_SETTLING, reason || 'blocked');
    }
    return false;
  }
  _clearTerminalViewReadyBackstop(s);
  v.lastReadyTuple = _terminalEpochTuple(v);
  v.lastReadyAt = Date.now();
  v.lastPaintSettledAt = v.lastReadyAt;
  _setTerminalViewPhase(s, _terminalRestorePhases().READY, reason || 'ready');
  _dismissLoadingOverlay(s);
  _maybeDismissRestartOverlay('session-ready:' + (reason || 'ready'));
  _ensureReadinessHonestyMonitor();
  return true;
}

function _terminalViewStateSnapshot(id) {
  const sessionId = id || state.activeTab;
  const s = sessionId && state.sessions.get(sessionId);
  if (!s) return null;
  const v = _sessionViewState(s, sessionId);
  v.visibility = _sessionVisibility(sessionId);
  const blockers = _terminalViewReadyBlockers(s);
  const render = _terminalRenderStateSnapshot(sessionId);
  const tuple = _terminalEpochTuple(v);
  return {
    id: sessionId,
    visibility: v.visibility,
    phase: v.phase,
    phaseReason: v.phaseReason || '',
    blockers,
    ready: blockers.length === 0,
    epochs: tuple,
    lastReadyTuple: v.lastReadyTuple || null,
    readyTupleCurrent: _terminalEpochTuplesEqual(tuple, v.lastReadyTuple),
    lastReadyAt: v.lastReadyAt || 0,
    lastPaintSettledAt: v.lastPaintSettledAt || 0,
    lastRequest: v.lastRequest || null,
    requests: v.requests || {},
    lastSnapshot: v.lastSnapshot || null,
    lastResizeSkipped: v.lastResizeSkipped || null,
    render,
    cache: {
      hasSnapshot: !!s._cachedSnapshot,
      interim: !!s._cachedSnapshotInterim,
      dirty: !!s._cachedSnapshotDirty,
      cols: Number(s._cachedSnapshotCols || 0),
      rows: Number(s._cachedSnapshotRows || 0),
      scrollbackRows: s._cachedSnapshotScrollbackRows ?? null,
    },
    flags: {
      needsAttach: !!s.needsAttach,
      needsTerminal: !!s.needsTerminal,
      needsAuthoritativeSnapshot: !!(s._needsAuthoritativeSnapshot || s._needsLifecycleSnapshot || s._serverDroppedOutput),
      restorePlaceholder: !!s._restorePlaceholderActive,
      snapshotPending: !!s._snapshotPending,
      interimPending: !!s._snapshotInterimPendingAt,
      queueTruncated: !!(s.writer && s.writer._queueTruncated),
      restoreStartupNotice: !!s._restoreStartupNoticeActive,
      hotRealtimeEligible: !!s._hotRealtimeEligible,
    },
  };
}

function isTerminalFocusElement(el) {
  return !!(el && el.closest && el.closest('.xterm'));
}

function _reportActivationFocusRefusal(sessionId, context, reason) {
  if (!sessionId) return;
  send({
    type: 'client-diag',
    id: sessionId,
    event: 'activation-focus-refused',
    details: {
      context: String(context || '').slice(0, 60),
      reason: String(reason || '').slice(0, 40),
    },
  });
}

// While the history reader is open it owns the session's keyboard. A focus request for that
// session lands on the reader's own element (the one _mountOverlay focused), never on the live xterm
// textarea underneath, where PgUp/Home/arrows would be typed into the agent and close the reader.
// Exit paths are unaffected: they focus the terminal after `active` became false.
function _historyReaderClaimsFocus(sessionId) {
  const hv = window.TerminalHistoryViewport;
  if (!sessionId || !hv || typeof hv.isActive !== 'function' || !hv.isActive(sessionId)) return false;
  const c = typeof hv.get === 'function' ? hv.get(sessionId) : null;
  const el = c && c.el;
  if (el && typeof el.focus === 'function' && document.activeElement !== el) {
    try { el.focus({ preventScroll: true }); } catch { /* expected: focus is best-effort; the reader gate in _handleTerminalData still guards input */ }
  }
  return true;
}

function focusTerminalIfSafe(sessionId, opts) {
  opts = opts || {};
  const s = sessionId && state.sessions.get(sessionId);
  if (!s || !s.term) return false;
  const resumeState = _resumeStateForSession(s);
  const inputOwnership = _terminalInputOwnershipForSession(s, resumeState);
  if (inputOwnership.rawTerminalInputEnabled !== true
      && inputOwnership.promptActionEnabled !== true
      && resumeState?.promptInputEnabled !== true) return false;
  // Don't pull focus back into the terminal out from under an open popup: a
  // plain overlay div isn't "user editable", so shouldPreserveUserFocus() alone
  // (which only matches inputs/contenteditable) would happily refocus the
  // terminal under it — leaving the terminal to eat the Escape that was meant
  // to dismiss the popup. Checked here rather than inside shouldPreserveUserFocus()
  // so the queue-panel predicates that share it keep their narrower meaning.
  if (!opts.force && (shouldPreserveUserFocus() || _ctmOverlayOwnsEscape())) {
    if (opts.activationContext) {
      _reportActivationFocusRefusal(
        sessionId,
        opts.activationContext,
        shouldPreserveUserFocus() ? 'preserve-user-focus' : 'overlay-owns-escape',
      );
    }
    return false;
  }
  if (_historyReaderClaimsFocus(sessionId)) return true;
  if (_clientAgentTypeForSession(s) === 'codex') _terminalSkillHide(sessionId, { force: true });
  try {
    s.term.focus();
    return true;
  } catch (_) {
    return false;
  }
}

function _claimActivationFocusAfterCoverRelease(sessionId, context) {
  if (!sessionId) return;
  requestAnimationFrame(() => {
    if (state.activeTab !== sessionId && !isSessionVisibleInSplit(sessionId)) return;
    const selectedSession = state.sessions.get(sessionId);
    if (selectedSession?.term) {
      try {
        if (selectedSession._geometryReclaimOnVisible === true) {
          // Consume-then-act: the flag is a ONE-SHOT "there is a deferred reclaim
          // to pick up", so it is cleared BEFORE the helper runs. Reading it
          // without clearing left it armed forever, so every later
          // switch-in/visibility event re-fired the reclaim, burning the
          // 3-per-30s budget and re-emitting beacons. Retry belongs to the
          // bounded backstop/deadline, not to a sticky flag, and clearing first
          // also means a throw cannot leave it re-entrant.
          selectedSession._geometryReclaimOnVisible = false;
          selectedSession._geometryReclaimOnVisibleSince = 0;
          _reclaimGeometryAfterRevoke(selectedSession, sessionId, 'visible-consume');
        }
      } catch (_) {
        /* expected: geometry reclaim remains best-effort and is retried by its own deadline */
      }
    }
    if (_sessionConversationViewActive(sessionId)) return;
    focusTerminalIfSafe(sessionId, { activationContext: context });
  });
}

function terminalProviderControlDataForKeyEvent(e) {
  if (!e || e.type !== 'keydown') return '';
  if (e.metaKey || e.ctrlKey || e.altKey) return '';
  switch (e.key) {
    case 'Tab': return e.shiftKey ? '\x1b[Z' : '\t';
    case 'ArrowUp': return e.shiftKey ? '\x1b[1;2A' : '\x1b[A';
    case 'ArrowDown': return e.shiftKey ? '\x1b[1;2B' : '\x1b[B';
    case 'ArrowRight': return e.shiftKey ? '\x1b[1;2C' : '\x1b[C';
    case 'ArrowLeft': return e.shiftKey ? '\x1b[1;2D' : '\x1b[D';
    case 'Delete': return '\x1b[3~';
    case 'Home': return '\x1b[H';
    case 'End': return '\x1b[F';
    default: return '';
  }
}

function _codexNativeComposerShouldCaptureDocumentControl(s, data) {
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return false;
  const value = String(data || '');
  if (!value) return false;
  const draft = String(_terminalInputDraftState(s)?.text || '');
  const visibleDraft = _terminalInputDraftVisibleCodexNativePrompt(s);
  const draftOwns = _terminalInputDraftHasNativeCommandTrigger(draft);
  const visiblePromptOwns = _terminalInputDraftHasNativeCommandTrigger(visibleDraft);
  const pickerOwns = _codexNativeComposerVisibleSkillPicker(s);
  if (visiblePromptOwns && !draftOwns) {
    _terminalInputDraftPrimeForCodexNativeComposer(s, { allowNonNativePrime: true });
  }
  if (draftOwns || visiblePromptOwns || _codexNativeComposerProviderNavigationActive(s) || pickerOwns) {
    return _codexNativeComposerOwnsInput(s, value) || visiblePromptOwns || pickerOwns;
  }
  return false;
}

function _handleDocumentTerminalProviderControlKeydown(e) {
  const data = terminalProviderControlDataForKeyEvent(e);
  if (!data || e.defaultPrevented) return;
  const rawTarget = e.target;
  const target = rawTarget && rawTarget.nodeType === 1 ? rawTarget : (rawTarget && rawTarget.parentElement);
  if (!isTerminalFocusElement(target) && isUserEditableFocusElement(target)) return;
  const id = state.activeTab;
  const s = id && state.sessions.get(id);
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return;
  if (_sessionConversationViewActive(id)) return;
  if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return;
  if (!_codexNativeComposerShouldCaptureDocumentControl(s, data)) return;
  if (typeof s._terminalHandleProviderControlData !== 'function') return;
  e.preventDefault();
  e.stopPropagation();
  if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
  s._terminalHandleProviderControlData(data);
  setTimeout(() => focusTerminalIfSafe(id, { force: true }), 0);
}

function shouldRefocusTerminalAfterToolbarClick(e) {
  const rawTarget = e && e.target;
  const target = rawTarget && rawTarget.nodeType === 1
    ? rawTarget
    : (rawTarget && rawTarget.parentElement);
  if (!target || !target.closest) return false;
  if (target.closest('select, input, textarea, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]')) {
    return false;
  }
  // A button that opens a dialog (the session model chip's lead/delegate segments open CtmModelPicker)
  // owns focus: refocusing xterm 50 ms later would send the picker's arrow keys into the CLI.
  if (target.closest('button[aria-haspopup="dialog"]')) return false;
  return !!target.closest('button');
}

function showMemdaResumeContextDowngraded(msg) {
  const sessionId = String((msg && (msg.sessionId || msg.id)) || '');
  toast((msg && msg.message) || 'Resumed without interruption context.', {
    type: 'warning',
    key: 'resume-ctx-downgraded:' + sessionId,
    rateLimitMs: 30000,
  });
}

function onReconnected(reason) {
  // The close record belongs to the previous socket and is emitted once, after hello.
  if (_pendingWsCloseBeacon) {
    const closeBeacon = _pendingWsCloseBeacon;
    _pendingWsCloseBeacon = null;
    // Suspend evidence: the wall clock keeps running while the monotonic clock stops
    // across a machine sleep, so `Date.now() - (performance.timeOrigin + performance.now())` --
    // the offset between the two clocks -- jumps by exactly the suspended time. `driftAtCloseMs`
    // was stamped when the socket closed and `driftAtReportMs` is stamped now, so a `suspendMs`
    // well above 0 means the box slept between the drop and this report, and the code 1006 was a
    // suspend, not a network drop.
    const driftAtReportMs = Date.now() - (performance.timeOrigin + performance.now());
    const details = { ...closeBeacon, driftAtReportMs };
    const driftAtCloseMs = Number(closeBeacon.driftAtCloseMs);
    if (Number.isFinite(driftAtReportMs) && Number.isFinite(driftAtCloseMs)) {
      details.suspendMs = Math.round(driftAtReportMs - driftAtCloseMs);
    }
    const closedAt = Number(closeBeacon.closedAt);
    if (Number.isFinite(closedAt)) details.closedForMs = Date.now() - closedAt;
    send({
      type: 'client-diag', id: 'global', event: 'client-ws-close-observed',
      details,
    });
  }

  // Refresh control-plane data after a normal transport recovery.
  loadRecentSessions();
  refreshSessionPrompts();
  for (const key of Object.keys(_promptScanCache)) delete _promptScanCache[key];
  // Focus active terminal only if the user is not editing adjacent UI.
  if (state.activeTab && state.sessions.has(state.activeTab)) {
    requestOwnerFrame(state, '_reconnectFocusRaf', function focusActiveAfterReconnect() { focusTerminalIfSafe(state.activeTab); });
  }
}

function _flushDeferredCodexComposerMaintenance() {
  if (window.__ctmAwayWakeActive) return; // only replay once the gate is actually down
  for (const [, s] of state.sessions) {
    if (!s) continue;
    const reason = s._codexNativeComposerMaintenanceDeferredReason;
    if (!reason) continue;
    s._codexNativeComposerMaintenanceDeferredReason = null;
    _scheduleCodexNativeComposerMaintenance(s, reason, 0);
  }
}

function _activationManifestWaitBoundEnabled() {
  return true;
}
