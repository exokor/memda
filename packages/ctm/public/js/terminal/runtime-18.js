'use strict';

function _forceTerminalPaint(s, opts) {
  opts = opts || {};
  if (!s || !s.term) return false;
  if (_clientAgentTypeForSession(s) === 'codex' &&
      !_terminalInputDraftHasContent(s) &&
      (s._terminalPaintNudgeReason === 'codex-composer-echo-settle' ||
        s._terminalPaintNudgeAppliedReason === 'codex-composer-echo-settle')) {
    _cancelTerminalPaintNudge(s, 'stale-codex-composer-echo-settle-force-paint');
    s._terminalPaintNudgeReason = '';
    s._terminalPaintNudgeAppliedReason = '';
    return false;
  }
  if (_codexNativeDraftClearedViewportHoldActive(s)) {
    _scheduleTerminalInputDeferredForcePaint(s, opts);
    return false;
  }
  if (!opts.allowDuringRenderControllerLease &&
      _deferTerminalMutationForRenderController(s, 'force-terminal-paint', () => _forceTerminalPaint(s, opts), {
        key: 'force-terminal-paint:' + (s._id || ''),
      })) return false;
  if (_codexNativeComposerLayoutHoldActive(s)) {
    _scheduleCodexDeferredForcePaint(s, opts);
    return false;
  }
  if (_terminalInputDisplayHoldActive(s)) {
    _scheduleTerminalInputDeferredForcePaint(s, opts);
    return false;
  }
  if (_claudeTuiResizeHoldActive(s)) {
    clearTimeout(s._claudeDeferredForcePaintTimer);
    s._claudeDeferredForcePaintTimer = setTimeout(() => {
      s._claudeDeferredForcePaintTimer = null;
      _forceTerminalPaint(s, opts);
    }, CLAUDE_TUI_DEFERRED_FIT_RETRY_MS);
    return false;
  }
  if (!opts.allowWhileActive && _terminalWriteOrSyncActive(s)) {
    _deferTerminalForcePaint(s, opts, 'write-or-sync-active');
    return false;
  }
  requestOwnerFrame(s, '_forceTerminalPaintRaf', function forceTerminalPaintSettle() {
    if (!s || !s.term) return;
    if (_codexNativeDraftClearedViewportHoldActive(s)) {
      _scheduleTerminalInputDeferredForcePaint(s, opts);
      return;
    }
    if (s._id && state.activeTab !== s._id && !isSessionVisibleInSplit(s._id)) return;
    if (!opts.allowDuringRenderControllerLease &&
        _deferTerminalMutationForRenderController(s, 'force-terminal-paint', () => _forceTerminalPaint(s, opts), {
          key: 'force-terminal-paint:' + (s._id || ''),
        })) return;
    if (!opts.allowWhileActive && _terminalWriteOrSyncActive(s)) {
      _deferTerminalForcePaint(s, opts, 'write-or-sync-active-raf');
      return;
    }
    if (opts.resetRenderer) {
      if (s._webglAddon) _ensureTerminalWebgl(s, 'force-paint-reset', { replace: true });
    }
    if (opts.clearTextureAtlas || opts.resetRenderer) {
      _runTerminalMutation(s, 'force-paint-clear-atlas', () => s.term.clearTextureAtlas());
    }
    if (opts.resetRenderer) {
      try {
        const sz = s.term.options.fontSize;
        s.term.options.fontSize = sz + 1;
        s.term.options.fontSize = sz;
      } catch {}
      try { if (s.fitAddon) _fitTerminalWithBaseline(s, s._id || ''); } catch {}
    }
    _repaintTerminalViewport(s, 'force-terminal-paint', {
      allowDuringRenderControllerLease: !!opts.allowDuringRenderControllerLease,
      key: 'force-terminal-paint:' + (s._id || ''),
    });
  }, { frames: 2 });
  return true;
}

function _terminalFitFontKey(s) {
  const opts = s?.term?.options || {};
  return [
    opts.fontFamily || '',
    opts.fontSize || '',
    opts.letterSpacing || '',
    opts.lineHeight || '',
    _terminalCellMetricKey(s),
  ].join('|');
}

function _terminalFitContainerWidth(s) {
  if (!s || !s.container) return 0;
  try {
    const xterm = s.container.querySelector('.xterm');
    const rect = (xterm || s.container).getBoundingClientRect();
    return Math.round(rect.width || 0);
  } catch {
    return 0;
  }
}

function _findTerminalFitBaseline(width, fontKey) {
  const baselines = Array.isArray(state._terminalFitBaselines) ? state._terminalFitBaselines : [];
  return baselines.find(b => b.fontKey === fontKey && Math.abs((b.width || 0) - width) <= 4) || null;
}

function _recordTerminalFitBaseline(s) {
  if (!s || !s.term) return;
  const width = _terminalFitContainerWidth(s);
  const cols = Number(s.term.cols || 0);
  if (width <= 40 || cols <= 0) return;
  const fontKey = _terminalFitFontKey(s);
  if (!Array.isArray(state._terminalFitBaselines)) state._terminalFitBaselines = [];
  const existing = _findTerminalFitBaseline(width, fontKey);
  if (!existing) {
    state._terminalFitBaselines.push({ width, fontKey, cols, at: Date.now() });
    if (state._terminalFitBaselines.length > 12) state._terminalFitBaselines.shift();
    return;
  }
  if (Math.abs((existing.cols || 0) - cols) <= 2) {
    existing.width = width;
    existing.cols = cols;
    existing.at = Date.now();
  }
}

function _recordTerminalGridClientDiagnostic(s, id, event, details) {
  if (!s || !id) return false;
  const now = Date.now();
  if (!(s._gridDiagnosticAtByEvent instanceof Map)) s._gridDiagnosticAtByEvent = new Map();
  const last = Number(s._gridDiagnosticAtByEvent.get(event)) || 0;
  if (last && now - last < 1000) return false;
  s._gridDiagnosticAtByEvent.set(event, now);
  send({ type: 'client-diag', id, event, details: details || {} });
  return true;
}

function _normalizeTerminalColsToFitBaseline(s, id, proposal) {
  if (!s || !s.term) return false;
  const width = _terminalFitContainerWidth(s);
  const cols = Number(s.term.cols || 0);
  if (width <= 40 || cols <= 0) return false;
  const fontKey = _terminalFitFontKey(s);
  const baseline = _findTerminalFitBaseline(width, fontKey);
  if (baseline && baseline.cols > 0) {
    const delta = Math.abs(baseline.cols - cols);
    if (delta === 0) return false;
    // A baseline wider than what the pane can hold is stale, never snap up past the proposal.
    if (delta <= COL_OSCILLATION_TOLERANCE && !(proposal && baseline.cols > Number(proposal.cols))) {
      // Small oscillation at a stable width — snap to the remembered-good col
      // count (up OR down) so the rendered/serialized width stays consistent.
      try {
        _runTerminalMutation(s, 'fit-baseline-correction', () => s.term.resize(baseline.cols, s.term.rows));
        // Only claim a correction that actually happened. The cols-pin chokepoint
        // can refuse this snap (a narrowing onto the remembered col count), and reporting
        // "corrected" plus refreshing the baseline would then describe a grid this client never
        // held -- the next fit would keep snapping toward it.
        if (Number(s.term.cols) !== baseline.cols) return false;
        baseline.width = width;
        baseline.at = Date.now();
        s._fitBaselineCorrectedAt = Date.now();
        s._fitBaselineCorrectedFrom = cols;
        s._fitBaselineCorrectedTo = baseline.cols;
        const correctionRatio = delta / Math.max(1, cols);
        if (correctionRatio > 0.10) {
          _recordTerminalGridClientDiagnostic(s, id || s._id, 'fit-baseline-large-hit', {
            fromCols: cols,
            toCols: baseline.cols,
            ratio: correctionRatio,
            width: Math.round(width),
          });
        }
        return true;
      } catch {}
      return false;
    }
    // Large divergence — the fresh fit reflects a real layout change. Adopt it and
    // refresh the baseline so the new width→cols mapping is remembered. Never
    // ratchet down to a transient reading. This used to adopt silently
    // (only the >10% correction above beaconed) -- every adoption past the
    // oscillation tolerance now beacons too, on the same throttled diag path.
    _recordTerminalGridClientDiagnostic(s, id || s._id, 'fit-baseline-adopted', {
      fromCols: baseline.cols,
      toCols: cols,
      widthPx: Math.round(width),
      reason: 'large-divergence',
      // The fit width
      // alone could not explain a "pane measured wider than the viewport" mismatch -- the browser viewport width
      // and whether split view was on are the layout facts that separate a real pane resize from
      // a transient container reading. `window` is probed (not dereferenced bare) because this
      // function is evaluated by several existing windowless harnesses
      // (tests/terminal-fit-baseline-adopted-beacon.test.js, tests/terminal-grid-pane-fit.test.js);
      // it is always defined in the page, and the guard only keeps the beacon from throwing there.
      viewportWidthPx: Math.round(Number(typeof window === 'undefined' ? 0 : window.innerWidth) || 0),
      split: !!state.splitRoot,
    });
    baseline.cols = cols;
    baseline.width = width;
    baseline.at = Date.now();
    return false;
  }
  _recordTerminalFitBaseline(s);
  return false;
}

function _markTerminalDimsMeasured(s, id, reason) {
  if (!s || !s.term) return;
  const cols = Number(s.term.cols || 0);
  const rows = Number(s.term.rows || 0);
  if (!(cols > 0) || !(rows > 0)) return;
  const becameMeasured = !s._terminalDimsMeasured;
  s._terminalDimsMeasured = true;
  s._terminalDimsMeasuredAt = Date.now();
  s._terminalDimsMeasuredCols = cols;
  s._terminalDimsMeasuredRows = rows;
  s._terminalDimsMeasuredReason = reason || 'fit';
  const v = _sessionViewState(s, id || s._id || '');
  if (v) {
    v.lastMeasuredDims = { cols, rows, reason: reason || 'fit', at: s._terminalDimsMeasuredAt };
  }
  if (becameMeasured && _sessionGeometrySnapshot(s).correctionFence) {
    queueMicrotask(() => {
      if (!_sessionGeometrySnapshot(s).correctionFence || !id) return;
      _queueTerminalActivationGridCorrection(s, id, 'terminal-grid-first-measurement');
    });
  }
}

function _recordTerminalFitMeasurement(s, id, measuredGrid, opts) {
  if (!s || !s.term || !window.TerminalGeometryClaim) return null;
  const socketGeneration = Number(state._socketGeneration || 0);
  if (!s._terminalMeasurementLedger) {
    s._terminalMeasurementLedger = window.TerminalGeometryClaim.createMeasurementLedger({ socketGeneration });
  } else {
    s._terminalMeasurementLedger.beginSocket?.(socketGeneration);
  }
  const grid = measuredGrid || s.term;
  const context = _terminalGeometryMeasurementContextV2(s, id || s._id || '');
  const args = { ...context, cols: Number(grid.cols || 0), rows: Number(grid.rows || 0) };
  const measurement = opts && opts.adopted
    ? s._terminalMeasurementLedger.recordAdopted(args)
    : s._terminalMeasurementLedger.recordFit(args);
  const previousMeasurement = _sessionGeometrySnapshot(s).measurement || null;
  const measurementChanged = !!measurement && (
    Number(measurement.socketGeneration) !== Number(previousMeasurement?.socketGeneration)
    || Number(measurement.measurementId) !== Number(previousMeasurement?.measurementId)
  );
  _sessionGeometryRuntimeFor(s)?.setMeasurement(measurement);
  if (measurement) {
    if (measurementChanged) {
      s._geometryClaimDispositionV2 = 'pending';
      s._geometryClaimReasonV2 = 'measurement-awaiting-claim';
      s._sessionGeometryRuntime?.setPending(true);
      s._terminalGeometryClaimCasRetryV2 = 0;
    }
    if (measurementChanged || s._geometryClaimDispositionV2 !== 'accepted') {
      _sendTerminalGeometryClaimV2(s, id || s._id || '', s._terminalGeometryClaimIntentV2 || 'activation');
    }
    if (measurementChanged) {
      // A new local grid invalidates the old activation/geometry tuple before
      // the claim round-trip starts. Project the lock synchronously so no byte
      // can be admitted in the local-fit/server-commit gap.
      _syncTerminalInputOwnership(s, _resumeStateForSession(s));
    }
  }
  return measurement;
}

function _terminalGeometryInputLeaseCurrent(s) {
  if (false) return true;
  const committed = _sessionGeometrySnapshot(s).committedGrid;
  return !!(s?.term
    && _sessionGeometrySnapshot(s).access === 'owner'
    && s._geometryClaimDispositionV2 === 'accepted'
    && s._terminalGeometryCorrectionPreparingV2 !== true
    // An awaiting token only means "a claim is genuinely in flight" when no deferral is recorded.
    // _onTerminalGeometryClaimAckV2's queued branch returns BEFORE it clears this flag, on purpose:
    // the token is the correlation handle the server's bounded timer needs to deliver the eventual
    // terminal ACK. So a deferred decision leaves BOTH flags set, and vetoing on this one re-locked
    // input even after the queued veto was removed.
    // A correlation handle is not a reason to refuse bytes: while the decision is deferred the
    // terminal has been rolled back to the committed grid and nothing is about to move.
    && !(_sessionGeometrySnapshot(s).pending && !_sessionGeometrySnapshot(s).queued)
    // A QUEUED transition is deliberately deferred until the stream goes quiet — resizing the PTY
    // mid-stream corrupts scrollback, so holding the RESIZE back is right. Holding INPUT back is
    // not: typing sends bytes, it does not resize anything, and the queue lasts as long as the
    // turn. A measurement answered
    // 'queued / streaming-grid-transition-queued' during a turn can leave the lease owner unable to
    // type for the whole turn, reported by the authority probe as a grid mismatch with
    // leaseOwnerMatches:true. The safety property that matters is the committed-grid comparison
    // below, which still refuses bytes whenever the local terminal disagrees with what the PTY
    // committed; the queued flag added nothing to it. `_terminalGeometryClaimAwaitingV2` above
    // stays, because an in-flight claim is sub-second and the committed grid may be about to move.
    && Number(committed?.cols || 0) > 0
    && Number(committed?.rows || 0) > 0
    && Number(s.term.cols || 0) === Number(committed.cols)
    && Number(s.term.rows || 0) === Number(committed.rows));
}

function _terminalGeometryOutputInFlight(s, now = Date.now()) {
  const last = Math.max(
    Number(s?._lastOutputAt || 0),
    Number(s?._lastTerminalWriteAt || 0),
    Number(s?.writer?._lastTerminalWriteAt || 0),
    Number(s?._terminalGeometryAuthoritativeFrameAt || 0),
  );
  return last > 0 && Number(now) - last < STREAM_RESIZE_REAL_QUIET_MS;
}

// An owed fit is a GRID debt: the pane proposes a policy-adjusted (cols, rows) pair that the
// term.resize wrapper (or a streaming/quiet guard) kept xterm from reaching on either axis.
// The record below is the one place that debt lives; it is cleared only when BOTH dimensions
// reach the target. A column that reached its target while the row count is still stale keeps
// the record -- otherwise the deferred whole-grid fit in _fitTerminalWithBaseline (which
// defers cols and rows together) would silently drop the row half of the debt.
const TERMINAL_FIT_OWED_IDLE_MAX_HOLD_MS = 5000; // == the server's queued-claim escalation delay

// The column count the local grid is expected to reach for a proposal. Mirrors the
// term.resize wrapper: a legacy-pinned agent TUI never narrows, and a fit-the-pane agent TUI
// narrows no further than CTM_AGENT_MIN_FIT_COLS.
function _terminalFitTargetCols(s, proposal) {
  const want = Number(proposal?.cols);
  const cur = Number(s?.term?.cols || 0);
  if (!(want > 0)) return cur;
  if (_isAgentTuiSession(s)) {
    if (!_fitAgentPaneEnabled() && _pinAgentGridWidthEnabled()) return Math.max(want, cur);
    if (_fitAgentPaneEnabled() && want < cur) return Math.max(want, Math.min(cur, CTM_AGENT_MIN_FIT_COLS));
  }
  return want;
}

// The row count the local grid is expected to reach for a proposal. Rows carry no pinning or
// minimum-floor policy (that is a column rule), so a finite positive proposal row count is the
// target verbatim, consistent with what FitAddon.fit() would apply. A missing, non-finite or
// non-positive row proposal inherits the grid's CURRENT rows, so an invalid measurement can
// never invent a new row dimension or manufacture a phantom row debt on its own.
function _terminalFitTargetRows(s, proposal) {
  const cur = Number(s?.term?.rows || 0);
  const want = Number(proposal?.rows);
  return Number.isFinite(want) && want >= 1 ? Math.floor(want) : cur;
}

// Streaming evidence that stamps the owed fit's idle bound: the turn itself (`_working`), a Codex composer
// layout hold, or a pending approval/choice. The Claude repaint-frame hold alone is NOT turn evidence: a TUI
// that keeps repainting (status ticker) after its turn ended must not keep the debt's clock restarting.
function _terminalFitOwedTurnStreaming(s) {
  if (!s) return false;
  if (s._working) return true;
  if (_codexNativeComposerLayoutHoldActive(s)) return true;
  return !!(s._waitingForInput && (s._waitingReason === 'approval' || s._waitingReason === 'choice'));
}

// Idempotent; keeps the first `since`. `proposal` may be null (then the live proposal is read).
// cause: 'pin-clamped' | 'stream-deferred' | 'output-quiet-guard' | 'activation-correction'.
// While the session streams, every call refreshes `streamingAt` so the idle bound runs from
// the END of the stream.
function _noteTerminalFitOwed(s, id, cause, proposal) {
  if (!s || !s.term) return null;
  const want = proposal || _terminalLocalFitProposal(s);
  // Record when EITHER axis of the policy-adjusted target pair differs from the live grid; an
  // equal column count alone must not drop the row half of a deferred whole-grid fit.
  if (!want || (_terminalFitTargetCols(s, want) === s.term.cols
    && _terminalFitTargetRows(s, want) === s.term.rows)) return null;
  const now = Date.now();
  if (!s._terminalFitOwed) {
    s._terminalFitOwed = { since: now, streamingAt: _terminalFitOwedTurnStreaming(s) ? now : 0, cause };
    _recordTerminalGridClientDiagnostic(s, id || s._id, 'fit-owed', _terminalFitOwedDetail(s, want, cause, 0));
  } else if (_terminalFitOwedTurnStreaming(s)) {
    s._terminalFitOwed.streamingAt = now;
  }
  return s._terminalFitOwed;
}

// True when the idle hold has run out. Also stamps the last moment streaming was observed, so
// callers that poll it while the stream runs keep the bound measured from the stream's end.
function _terminalFitOwedHoldExpired(s, now = Date.now()) {
  const owed = s && s._terminalFitOwed;
  if (!owed) return false;
  const want = _terminalLocalFitProposal(s); // the pane bounced back: nothing is owed any more
  if (want && _settleTerminalFitOwed(s, s._id, want)) return false;
  if (_terminalFitOwedTurnStreaming(s)) owed.streamingAt = now;
  if (_isSessionStreaming(s)) return false;
  return now - Math.max(owed.since, owed.streamingAt) >= TERMINAL_FIT_OWED_IDLE_MAX_HOLD_MS;
}

// The only function that clears the record by settlement, and only when the grid has reached
// the policy-adjusted target pair for `proposal` on BOTH axes. Called at the end of a completed visible fit, from
// _terminalFitOwedHoldExpired, and from the stream-resize poll's 'drop' verdict.
function _settleTerminalFitOwed(s, id, proposal) {
  const owed = s && s._terminalFitOwed;
  if (!owed || !proposal || !s.term) return false;
  // ...and settle only when BOTH axes have reached their policy-adjusted targets.
  if (_terminalFitTargetCols(s, proposal) !== s.term.cols
    || _terminalFitTargetRows(s, proposal) !== s.term.rows) return false;
  s._terminalFitOwed = null;
  _recordTerminalGridClientDiagnostic(s, id || s._id, 'fit-owed-settled',
    _terminalFitOwedDetail(s, proposal, owed.cause, Date.now() - owed.since));
  return true;
}

// Called from the term.resize wrapper when it refuses a narrow: records the debt and queues
// the stream-resize poll, which applies the narrow once the stream ends.
function _noteAgentGridNarrowRefused(s, id, requestedCols) {
  if (!s || !s.term || !id) return;
  _noteTerminalFitOwed(s, id, 'pin-clamped', { cols: Number(requestedCols), rows: s.term.rows });
  if (state.activeTab === id || isSessionVisibleInSplit(id)) {
    _deferResizeDuringStream(s, id, 'agent-narrow-refused', { cols: s.term.cols, rows: s.term.rows });
  }
}

function _terminalFitOwedDetail(s, proposal, cause, heldMs) {
  const xterm = s.container ? s.container.querySelector('.xterm') : null;
  return {
    cause: String(cause || ''), heldMs: Math.max(0, Number(heldMs) || 0),
    termCols: s.term.cols, termRows: s.term.rows,
    proposalCols: Number(proposal?.cols) || 0, proposalRows: Number(proposal?.rows) || 0,
    renderer: String(s._rendererMode || ''), cellMetric: _terminalCellMetricKey(s),
    scrollLeft: xterm ? Math.round(xterm.scrollLeft) : 0,
    streaming: _isSessionStreaming(s),
  };
}

// A fit dropped by the output-quiet guard above used to
// have no retry at all -- a resize done within STREAM_RESIZE_REAL_QUIET_MS of the session's
// own last write was simply lost until a SECOND real resize came along. Mirrors the
// correction-path renderer timer in _queueTerminalActivationGridCorrection: schedule ONE deferred re-entry into
// _fitTerminalWithBaseline once the quiet window has actually elapsed, so the retried fit
// passes through every existing gate unchanged (including this same guard, which by then
// reads false). Coalesced to one pending timer per session; a fresh call to
// _fitTerminalWithBaseline (below) supersedes any pending retry, since it's about to
// either fit or re-arm its own retry with fresher timing.
function _scheduleOutputQuietRefit(s, id, options) {
  if (!s) return;
  const resumeOwnerFit = typeof options?.resumeOwnerFitAfterDeferral === 'function'
    ? options.resumeOwnerFitAfterDeferral
    : null;
  // A direct baseline caller must not erase an owner continuation already waiting
  // on this one timer. A newer owner call replaces it, without extending quiet.
  if (resumeOwnerFit) s._terminalOutputQuietRefitResume = resumeOwnerFit;
  if (s._terminalOutputQuietRefitTimer) return; // coalesce: one pending retry per session
  const last = Math.max(
    Number(s._lastOutputAt || 0),
    Number(s._lastTerminalWriteAt || 0),
    Number(s.writer?._lastTerminalWriteAt || 0),
    Number(s._terminalGeometryAuthoritativeFrameAt || 0),
  );
  const delay = Math.max(50, STREAM_RESIZE_REAL_QUIET_MS - (Date.now() - last) + 25);
  s._terminalOutputQuietRefitTimer = setTimeout(() => {
    const resumeOwnerFitAtFire = s._terminalOutputQuietRefitResume;
    s._terminalOutputQuietRefitTimer = null;
    s._terminalOutputQuietRefitResume = null;
    if (!s.term || !s.fitAddon) return;
    if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return;
    if (s._terminalBootstrapPending === true || (typeof _terminalBootstrapGridLeaseActive === 'function' && _terminalBootstrapGridLeaseActive(s))) return;
    if (typeof resumeOwnerFitAtFire === 'function') {
      resumeOwnerFitAtFire();
      return;
    }
    _fitTerminalWithBaseline(s, id, options); // re-enters every existing gate unchanged
  }, delay);
}

function _terminalReadOnlyActivationProjection(s) {
  const grant = s?._terminalReadOnlyActivationGrantV2;
  return !!(s
    && _sessionGeometrySnapshot(s).access === 'read-only'
    && Number(_sessionGeometrySnapshot(s).socketGeneration || 0)
      === Number(state._socketGeneration || 0)
    && s._geometryClaimDispositionV2 === 'retained'
    && s._geometryClaimReasonV2 === 'live-owner-retained'
    && Number(grant?.socketGeneration || 0) === Number(state._socketGeneration || 0)
    && Number(grant?.ownerGeneration || 0) > 0
    && Number(grant?.cols || 0) > 0
    && Number(grant?.rows || 0) > 0);
}

// Content-keyframe grid convergence: the frame helpers below repair
// the PTY-vs-pane grid mismatch. They are deliberately thin so the frozen
// frame-dependency builder stays small, and they introduce NO new session boolean, epoch, timer,
// transport format or feature flag -- every field/API they read already exists.

// Captures the write lifetime of ONE content frame at APPLY time as a read-only closure. The
// frame's PARSED completion (the real term.write callback) can arrive after a reconnect, a
// resume, a process restart or a term/writer swap; this predicate is the fence that decides
// whether the completion that just fired still belongs to the projection it was issued for.
// Writer generation zero is a legitimate initial generation (TerminalWriteOutcome.statusApplies
// normalizes it), so nothing here invents a generation-1 floor.
function _captureStateSyncFrameLifetime(s, msg) {
  const capturedSession = s;
  const capturedTerm = s?.term || null;
  const capturedWriter = s?.writer || null;
  const capturedWriteGeneration = Number(capturedWriter?._writeGeneration || 0);
  const capturedSocketGeneration = Number(state._socketGeneration || 0);
  const capturedSequenceSocketGeneration = Number(s?._stateSyncSequenceSocketGeneration || 0);
  const capturedProcessGeneration = Number(s?._terminalProcessGeneration || 0);
  const frameProcessGeneration = Number(msg?.processGeneration || 0);
  const frameId = String(msg?.id || '');
  // Same checks, same order; each failure names the clause. isCurrent() is exactly
  // notCurrentReason() === '' -- one implementation, unchanged truth table.
  const notCurrentReason = function _stateSyncFrameLifetimeNotCurrentReason() {
    if (!capturedSession) return 'session-replaced';
    if (!capturedTerm) return 'term-replaced';
    if (!capturedWriter) return 'writer-replaced';
    // The session object must still be the one the map holds (a resume/reconnect replaces it).
    if (state.sessions.get(frameId) !== capturedSession) return 'session-replaced';
    if (capturedSession.term !== capturedTerm) return 'term-replaced';
    if (capturedSession.writer !== capturedWriter) return 'writer-replaced';
    const localSocketGeneration = Number(state._socketGeneration || 0);
    const sequenceSocketGeneration = Number(capturedSession._stateSyncSequenceSocketGeneration || 0);
    if (!(capturedSocketGeneration > 0)) return 'socket-generation-unset';
    if (!(capturedSequenceSocketGeneration > 0)) return 'sequence-generation-unset';
    if (localSocketGeneration !== capturedSocketGeneration) return 'socket-generation-moved';
    if (sequenceSocketGeneration !== capturedSequenceSocketGeneration) return 'sequence-generation-moved';
    // The frame's sequence lineage must be the SAME socket generation as the live local socket.
    if (capturedSequenceSocketGeneration !== capturedSocketGeneration) return 'sequence-not-this-socket';
    const processGeneration = Number(capturedSession._terminalProcessGeneration || 0);
    if (!(capturedProcessGeneration > 0)) return 'process-generation-unset';
    if (processGeneration !== capturedProcessGeneration) return 'process-generation-moved';
    if (!(frameProcessGeneration > 0)) return 'frame-process-generation-unset';
    if (processGeneration !== frameProcessGeneration) return 'frame-process-generation-mismatch';
    // The writer's live generation is the actual parse fence: statusApplies('complete', N, live).
    const liveWriteGeneration = Number(capturedWriter._writeGeneration || 0);
    return window.TerminalWriteOutcome.statusApplies('complete', capturedWriteGeneration, liveWriteGeneration) === true
      ? '' : 'write-generation-moved';
  };
  const isCurrent = () => notCurrentReason() === '';
  // The two values the named clause compared (numbers, or null for an identity clause).
  const compared = function _stateSyncFrameLifetimeCompared(reason) {
    switch (reason) {
      case 'socket-generation-unset': return { a: capturedSocketGeneration, b: 0 };
      case 'sequence-generation-unset': return { a: capturedSequenceSocketGeneration, b: 0 };
      case 'socket-generation-moved':
        return { a: Number(state._socketGeneration || 0), b: capturedSocketGeneration };
      case 'sequence-generation-moved':
        return { a: Number(capturedSession._stateSyncSequenceSocketGeneration || 0), b: capturedSequenceSocketGeneration };
      case 'sequence-not-this-socket':
        return { a: capturedSequenceSocketGeneration, b: capturedSocketGeneration };
      case 'process-generation-unset':
        return { a: Number(capturedSession._terminalProcessGeneration || 0), b: 0 };
      case 'process-generation-moved':
        return { a: Number(capturedSession._terminalProcessGeneration || 0), b: capturedProcessGeneration };
      case 'frame-process-generation-unset':
      case 'frame-process-generation-mismatch':
        return { a: Number(capturedSession._terminalProcessGeneration || 0), b: frameProcessGeneration };
      case 'write-generation-moved':
        return { a: capturedWriteGeneration, b: Number(capturedWriter._writeGeneration || 0) };
      default: return { a: null, b: null };
    }
  };
  return Object.freeze({
    isCurrent,
    notCurrentReason,
    compared,
    session: capturedSession,
    term: capturedTerm,
    writer: capturedWriter,
    writeGeneration: capturedWriteGeneration,
    processGeneration: capturedProcessGeneration,
    socketGeneration: capturedSocketGeneration,
    sequenceSocketGeneration: capturedSequenceSocketGeneration,
  });
}


// The per-frame pane-correction controller: captures the write lifetime ONCE (so setDims,
// writeFrame and onRendered all share the same fence) and returns three methods that keep no
// other shared state. setDims adopts the actual content-v2 surface grid and records an actual
// grid change; it never arms or queues. writeFrame writes through the existing frame writer and
// fences the applier completion on the captured lifetime. onRendered runs the existing
// bookkeeping callback and then (a) may ARM the EXISTING activation-grid correction for a real
// changed content keyframe on a visible pane under a confirmed current owner, binding the armed
// intent's isCurrent to the frame's actually adopted surface grid, and (b) re-drives an
// ALREADY-armed current intent through the existing queue from ANY parsed frame (a later delta
// included). A newer committed baseline never discards a real parsed adoption; only a later
// DIFFERENT geometry invalidates it, and a hidden window does neither.
function _createStateSyncFramePaneCorrection(s, msg, onRendered) {
  const lifetime = _captureStateSyncFrameLifetime(s, msg);
  const contentFrameV2 = msg?.type === 'frame-v2';
  const isKeyframeV2 = contentFrameV2
    && msg?.kind === 'keyframe'
    && Number(msg?.baseSeq || 0) === 0;
  let gridChanged = false;
  return {
    // Existing inverted convention: true = adopted OK. Never arms or queues here -- arming is
    // the parsed-completion step in onRendered below. An ACTUAL grid change means the term's own
    // dimensions moved across the adoption (the equal-grid branch of the chokepoint is inert).
    setDims: () => {
      if (!contentFrameV2) return false;
      const beforeCols = Number(s?.term?.cols || 0);
      const beforeRows = Number(s?.term?.rows || 0);
      const adopted = _adoptStateSyncContentSurfaceGrid(s, msg) === true;
      if (adopted && isKeyframeV2 && s?.term) {
        const moved = Number(s.term.cols || 0) !== beforeCols
          || Number(s.term.rows || 0) !== beforeRows;
        gridChanged = gridChanged || moved;
      }
      return !adopted;
    },
    // Calls the applier completion only if the captured lifetime is still current. No timeout or
    // RAF may drive this; it is the real term.write completion that arrives here.
    writeFrame: (out, complete) => _writeStateSyncFrame(s, out, (status) => {
      if (!lifetime.isCurrent()) {
        if (typeof _noteStateSyncFrameCompletionFenced === 'function') _noteStateSyncFrameCompletionFenced(s, msg, 'writeFrame', lifetime);
        return;
      }
      if (typeof complete === 'function') complete(status);
    }),
    onRendered: (frame, out) => {
      // Bookkeeping runs for a same-lifetime frame; an OLDER lifetime's callback is fenced out
      // entirely (the pending-seq ownership rule still protects a newer frame's marker -- see
      // _settleStateSyncFrameApplyPending).
      if (!lifetime.isCurrent()) {
        if (typeof _noteStateSyncFrameCompletionFenced === 'function') _noteStateSyncFrameCompletionFenced(s, msg, 'onRendered', lifetime);
        return;
      }
      if (typeof onRendered === 'function') onRendered(frame, out);
      // Consume this closure's own actual-adoption fact once: only the frame that really adopted a
      // changed content surface may ARM, never an arbitrary later delta.
      const adoptedChanged = gridChanged;
      gridChanged = false;
      const id = s._id || String(msg?.id || '');
      // A hidden window never arms a new content intent nor schedules a content-intent RAF fit;
      // hidden/read-only sessions still parse their actual content (the applier completion above
      // is untouched). Deliberately NOT gated on a newer committed baseline: a real parsed
      // adoption is not discarded just because a later frame committed first -- the intent below
      // stays bounded by the term-grid check, so only a later DIFFERENT geometry invalidates it.
      if (document.hidden !== true && isKeyframeV2 && adoptedChanged) {
        const seq = Number(msg?.seq || 0);
        const visible = state.activeTab === id || isSessionVisibleInSplit(id);
        if (seq > 0 && visible && _terminalContentFrameIntentMayWait(s)) {
          const armed = _armTerminalActivationGridCorrectionIfNeeded(s, Number(state._socketGeneration || 0));
          const target = s._terminalGeometryCorrectionTarget;
          const adoptedCols = Number(msg?.surface?.cols || 0);
          const adoptedRows = Number(msg?.surface?.rows || 0);
          // Attach isCurrent ONLY when the existing arm helper actually created the target; never
          // overwrite an unrelated predicate on a failed arm.
          if (armed === true && target) {
            // Lifetime only: the captured frame must still be current and the term must still sit
            // on the surface THIS frame actually adopted. Authority to FIT is separate (the queue
            // requires awaiting/queued/pending clear AND the strict accepted owner).
            target.isCurrent = () => lifetime.isCurrent()
              && document.hidden !== true
              && Number(s.term?.cols || 0) === adoptedCols
              && Number(s.term?.rows || 0) === adoptedRows;
          }
        }
      }
      // Any parsed frame (this keyframe, or a later delta with no new adoption) re-drives an
      // ALREADY-armed current content intent through the existing queue; it never arms from a bare
      // render. The queue itself blocks while a frame is apply-pending or a newer unparsed baseline
      // exists, and re-checks lifetime/owner/visibility/term-grid.
      const intent = s._terminalGeometryCorrectionTarget;
      if (intent && typeof intent.isCurrent === 'function' && document.hidden !== true) {
        _queueTerminalActivationGridCorrection(s, id, 'terminal-activation-render-correction');
      }
    },
  };
}

// Settles the apply-pending marker when a frame's PARSED completion lands (called from
// _stateSyncFrameOnRendered). Ownership is keyed by the pending seq: only a completion that OWNS
// the current pending seq (or a session with no apply pending at all) may clear the fields and
// their recovery timer. An UNKNOWN pending seq (0 while pending) is NOT ownership -- its fields and
// timer are retained so an older callback cannot erase a later frame's marker.
function _settleStateSyncFrameApplyPending(s, msg) {
  if (!s) return;
  const pending = s._stateSyncFrameApplyPending === true;
  const pendingSeq = Number(s._stateSyncFrameApplyPendingSeq || 0);
  // Ownership means: nothing is pending, or this completion's seq is the positive pending seq.
  // An UNKNOWN pending seq (0 while pending) belongs to no completion and is retained.
  const ownsPending = !pending || (pendingSeq > 0 && Number(msg?.seq || 0) === pendingSeq);
  if (!ownsPending) return;
  s._stateSyncFrameApplyPending = false;
  s._stateSyncFrameApplyPendingSeq = 0;
  s._stateSyncFrameApplyStartedAt = 0;
  if (s._stateSyncApplyRecoveryTimer) {
    clearTimeout(s._stateSyncApplyRecoveryTimer);
    s._stateSyncApplyRecoveryTimer = null;
  }
}

function _queueTerminalActivationGridCorrection(s, id, reason) {
  if (!s || !id || !_sessionGeometrySnapshot(s).correctionFence || s._terminalGeometryCorrectionQueued) return;
  // terminal-bootstrap owns both the local xterm grid and the server base until its exact
  // ACK/ready transition. A correction queued inside that transaction can execute after the
  // base write, resize the client ahead of the first ordered frame, and create a permanent
  // delta/apply gap. The next real layout/renderer signal can measure again after ready.
  if (s._terminalBootstrapPending === true
      || (typeof _terminalBootstrapGridLeaseActive === 'function'
        && _terminalBootstrapGridLeaseActive(s))) return;
  if (s._terminalGeometryClaimAwaitingV2 || s._terminalGeometryClaimQueuedV2) return;
  if (_terminalReadOnlyActivationProjection(s)) {
    s._terminalGeometryCorrectionPreparingV2 = false;
    _cancelGridCorrectionPreparingTtl(s);
    _sessionGeometryRuntimeFor(s)?.setCorrectionFence(0);
    s._terminalGeometryCorrectionTarget = null;
    return;
  }
  // (content-keyframe grid convergence): refuse while a frame is apply-pending (its parsed
  // watermark is mid-flight and a resize would advance it) or a positive committed baseline is
  // newer than the last rendered seq. A CONTENT intent (existing target with an isCurrent
  // predicate) additionally requires its lifetime+owner to still be current; an expired one has
  // ONLY its own state cleared, via the existing cancellation helper. Bootstrap/hot-fit targets
  // (no predicate) keep their current guards. Rechecked inside the RAF below because state can change between queueing and execution.
  if (s._stateSyncFrameApplyPending === true) return;
  if (Number(s._stateSyncBaseline?.seq || 0) > 0
      && Number(s._stateSyncBaseline.seq) > Number(s._stateSyncLastRenderedSeq || 0)) return;
  const _contentTarget = s._terminalGeometryCorrectionTarget;
  if (_contentTarget && typeof _contentTarget.isCurrent === 'function') {
    // A hidden window must never drive a content-intent fit; retain the armed intent (do not
    // clear it) until the pane is visible again.
    if (document.hidden === true) return;
    // Retain while a genuine claim is in flight (may-wait); only a lost lifetime/lease clears.
    if (_contentTarget.isCurrent() !== true || !_terminalContentFrameIntentMayWait(s)) {
      s._terminalGeometryCorrectionPreparingV2 = false; _cancelGridCorrectionPreparingTtl(s);
      _sessionGeometryRuntimeFor(s)?.setCorrectionFence(0); s._terminalGeometryCorrectionTarget = null;
      return;
    }
  }
  if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return;
  if (true && _terminalRecentUserInputActive(s)) {
    if (!s._terminalGeometryCorrectionInputTimer) {
      s._terminalGeometryCorrectionInputTimer = setTimeout(() => {
        s._terminalGeometryCorrectionInputTimer = null;
        _queueTerminalActivationGridCorrection(s, id, reason || 'terminal-grid-input-settled');
      }, 100);
    }
    return;
  }
  s._terminalGeometryCorrectionQueued = true;
  requestAnimationFrame(() => {
    s._terminalGeometryCorrectionQueued = false;
    if (s._terminalBootstrapPending === true
        || (typeof _terminalBootstrapGridLeaseActive === 'function'
          && _terminalBootstrapGridLeaseActive(s))) return;
    if (_terminalReadOnlyActivationProjection(s)) {
      s._terminalGeometryCorrectionPreparingV2 = false;
      _cancelGridCorrectionPreparingTtl(s);
      _sessionGeometryRuntimeFor(s)?.setCorrectionFence(0);
      s._terminalGeometryCorrectionTarget = null;
      return;
    }
    // (content-keyframe grid convergence): refuse while a frame is apply-pending (its parsed
    // watermark is mid-flight and a resize would advance it) or a positive committed baseline is
    // newer than the last rendered seq. A CONTENT intent (existing target with an isCurrent
    // predicate) additionally requires its lifetime+owner to still be current; an expired one has
    // ONLY its own state cleared, via the existing cancellation helper. Bootstrap/hot-fit targets
    // (no predicate) keep their current guards. State is rechecked here after the queued RAF begins.
    if (s._stateSyncFrameApplyPending === true) return;
    if (Number(s._stateSyncBaseline?.seq || 0) > 0
        && Number(s._stateSyncBaseline.seq) > Number(s._stateSyncLastRenderedSeq || 0)) return;
    const _contentTarget = s._terminalGeometryCorrectionTarget;
    if (_contentTarget && typeof _contentTarget.isCurrent === 'function') {
      if (document.hidden === true) return; // retain the armed intent; a hidden window never fits
      if (_contentTarget.isCurrent() !== true || !_terminalContentFrameIntentMayWait(s)) {
        s._terminalGeometryCorrectionPreparingV2 = false; _cancelGridCorrectionPreparingTtl(s);
        _sessionGeometryRuntimeFor(s)?.setCorrectionFence(0); s._terminalGeometryCorrectionTarget = null;
        return;
      }
    }
    if (!_sessionGeometrySnapshot(s).correctionFence || !s.term || !s.fitAddon) return;
    if (s._terminalGeometryClaimAwaitingV2 || s._terminalGeometryClaimQueuedV2) return;
    if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return;
    // A content intent may be RETAINED while its claim is in flight (may-wait), but issuing the
    // fit requires the STRICT current accepted owner. Return without clearing so the intent stays
    // armed for the accepted ACK to re-drive; a rejected/foreign/void ACK drops it via may-wait.
    if (_contentTarget && typeof _contentTarget.isCurrent === 'function'
        && !_terminalContentFrameOwnerCurrent(s)) return;
    // Geometry-v2 cannot mutate the local grid ahead of the server lease. Raw
    // output recency applies to every provider (including shells), while
    // _isSessionStreaming intentionally models only agent TUI resize hazards.
    // The owed record bounds the raw-output hold (keystroke echo must not starve the fit); a
    // streaming agent keeps its hold, and the call refreshes the record's streaming stamp.
    _noteTerminalFitOwed(s, id, 'activation-correction', null);
    _terminalFitOwedHoldExpired(s);
    if (_isSessionStreaming(s) || (_terminalGeometryOutputInFlight(s) && !_terminalFitOwedHoldExpired(s))) {
      s._terminalGeometryCorrectionPreparingV2 = false;
      _cancelGridCorrectionPreparingTtl(s);
      _syncTerminalInputOwnership(s, _resumeStateForSession(s));
      if (!s._terminalGeometryCorrectionRendererTimer) {
        const expectedEpoch = Number(_sessionGeometrySnapshot(s).correctionFence || 0);
        s._terminalGeometryCorrectionRendererTimer = setTimeout(() => {
          s._terminalGeometryCorrectionRendererTimer = null;
          if (Number(_sessionGeometrySnapshot(s).correctionFence || 0) !== expectedEpoch) return;
          _queueTerminalActivationGridCorrection(s, id, reason || 'terminal-grid-stream-settled');
        }, 250);
      }
      return;
    }
    if (s._webglLoadPending) {
      s._terminalGeometryCorrectionPreparingV2 = false;
      _cancelGridCorrectionPreparingTtl(s);
      _syncTerminalInputOwnership(s, _resumeStateForSession(s));
      if (!s._terminalGeometryCorrectionRendererTimer) {
        const expectedEpoch = Number(_sessionGeometrySnapshot(s).correctionFence || 0);
        s._terminalGeometryCorrectionRendererTimer = setTimeout(() => {
          s._terminalGeometryCorrectionRendererTimer = null;
          if (Number(_sessionGeometrySnapshot(s).correctionFence || 0) !== expectedEpoch) return;
          _queueTerminalActivationGridCorrection(s, id, reason || 'terminal-grid-renderer-settled');
        }, 100);
      }
      return;
    }
    const proposal = _terminalLocalFitProposal(s);
    if (!proposal || (proposal.cols === s.term.cols && proposal.rows === s.term.rows)) {
      s._terminalGeometryCorrectionPreparingV2 = false;
      _cancelGridCorrectionPreparingTtl(s);
      _sessionGeometryRuntimeFor(s)?.setCorrectionFence(0);
      s._terminalGeometryCorrectionTarget = null;
      _syncTerminalInputOwnership(s, _resumeStateForSession(s));
      return;
    }
    s._terminalGeometryCorrectionPreparingV2 = true;
    _armGridCorrectionPreparingTtl(s, id, _sessionGeometrySnapshot(s).correctionFence);
    _syncTerminalInputOwnership(s, _resumeStateForSession(s));
    _fitTerminalPreservingViewport(s, id, {
      sendResize: true,
      force: true,
      resizeReason: reason || 'terminal-activation-render-correction',
      activationGridCorrection: true,
    });
  });
}

function _armTerminalActivationGridCorrectionIfNeeded(s, socketGeneration) {
  if (!s || !s.term || !s.fitAddon) return false;
  if (_terminalReadOnlyActivationProjection(s)) {
    _sessionGeometryRuntimeFor(s)?.setCorrectionFence(0);
    s._terminalGeometryCorrectionTarget = null;
    return false;
  }
  const proposal = _terminalLocalFitProposal(s);
  if (!proposal || (proposal.cols === s.term.cols && proposal.rows === s.term.rows)) return false;
  _sessionGeometryRuntimeFor(s)?.setCorrectionFence(Math.max(1, Number(socketGeneration || state._socketGeneration || 0)));
  s._terminalGeometryCorrectionTarget = { ...proposal };
  _noteTerminalFitOwed(s, s._id, 'activation-correction', proposal);
  return true;
}

function _fitTerminalWithBaseline(s, id, options) {
  if (!s || !s.fitAddon) return;
  options = options || {};
  if (true
      && _sessionGeometrySnapshot(s).access === 'read-only') return;
  if (true
      && _sessionGeometrySnapshot(s).access === 'owner'
      && s._geometryClaimDispositionV2 === 'accepted'
      && options?.allowActivationMeasurement !== true
      && _terminalGeometryOutputInFlight(s)
      && !_terminalFitOwedHoldExpired(s)) {
    _noteTerminalFitOwed(s, id, 'output-quiet-guard', null);
    _scheduleOutputQuietRefit(s, id, options);
    return 'fit-deferred';
  }
  // A fit that actually proceeds past the output-quiet guard supersedes any retry still
  // pending for this session -- that pending re-entry would just redo (at best) what this
  // call is about to do itself, or (at worst) fire later against now-stale `options`.
  clearTimeout(s._terminalOutputQuietRefitTimer);
  s._terminalOutputQuietRefitTimer = null;
  s._terminalOutputQuietRefitResume = null;
  if (s._hotActivationGeometryPending && options?.allowActivationMeasurement !== true) return 'fit-blocked';
  if (_codexNativeDraftClearedViewportHoldActive(s)) return 'fit-blocked';
  const resumeOwnerFit = options.resumeOwnerFitAfterDeferral;
  if (_deferTerminalMutationForRenderController(s, 'terminal-fit', typeof resumeOwnerFit === 'function' ? resumeOwnerFit : () => _fitTerminalWithBaseline(s, id, options), {
    key: 'terminal-fit:' + (id || s._id || ''),
    ownerContinuation: typeof resumeOwnerFit === 'function',
  })) return 'fit-deferred';
  const oldCols = s.term ? s.term.cols : 0;
  const oldRows = s.term ? s.term.rows : 0;
  const wasSuppressed = !!s._suppressResize;
  let completedVisibleFit = false;
  let fitHeld = false;
  let fitProposal = null;
  const runFit = () => {
    s._suppressResize = true;
    try {
      // Finite-dimension guard: a NaN/zero/hidden-container
      // proposal must NEVER drive a resize. xterm's FitAddon.proposeDimensions()
      // returns garbage (NaN, 0, or stale cell metrics) when the container is
      // display:none or has zero size — calling fit() with that collapses the
      // terminal to a degenerate grid, which then serializes snapshots at a
      // foreign width. Mirrors xterm #3029/#3118.
      let proposed = null;
      try { proposed = s.fitAddon.proposeDimensions(); } catch { proposed = null; }
      const propCols = proposed ? Number(proposed.cols) : NaN;
      const propRows = proposed ? Number(proposed.rows) : NaN;
      const containerVisible = (() => {
        try {
          const el = s.term && s.term.element ? s.term.element : null;
          if (!el) return true; // can't measure — fall back to xterm's own internal guard
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        } catch { return true; }
      })();
      const dimsValid = Number.isFinite(propCols) && Number.isFinite(propRows)
        && propCols >= 1 && propRows >= 1;
      if (dimsValid && containerVisible) {
        // Note: the agent-TUI narrow policy is enforced centrally in the createTerminal
        // term.resize wrapper, so fitAddon.fit()'s cols-narrowing is refused or floored there
        // regardless of which fit/geometry path drove it. A refused narrow is `fitHeld`.
        s.fitAddon.fit();
        fitProposal = { cols: propCols, rows: propRows };
        fitHeld = s.term.cols > _terminalFitTargetCols(s, fitProposal);
        if (!fitHeld) _normalizeTerminalColsToFitBaseline(s, id, fitProposal);
        completedVisibleFit = true;
      } else if (!s._terminalDimsMeasured) {
        s._terminalDimsSkippedFits = Number(s._terminalDimsSkippedFits || 0) + 1;
      }
      // Otherwise: skip the fit and leave current dims untouched.
    } finally {
      s._suppressResize = wasSuppressed;
    }
  };
  const controller = s.terminalRenderController;
  if (controller && typeof controller.withTerminalMutation === 'function') {
    controller.withTerminalMutation('terminal-fit', runFit);
  } else {
    runFit();
  }
  if (s.term && (s.term.cols !== oldCols || s.term.rows !== oldRows)) {
    _markTerminalLayoutChanged(s, 'fit:' + (id || s._id || 'terminal'));
  }
  if (completedVisibleFit) {
    _markTerminalDimsMeasured(s, id, fitHeld ? 'fit-held' : 'fit');
    if (options.recordGeometryMeasurement !== false) _recordTerminalFitMeasurement(s, id);
    _settleTerminalFitOwed(s, id, fitProposal);
  }
  if (_reportGridExceedsPane(s, id, Date.now())) _ensureReadinessHonestyMonitor();
}

function _scheduleTerminalActivationSettleFit(s, id) {
  if (!s || !s.term || !s.fitAddon || !id) return;
  clearTimeout(s._activationSettleFitTimer);
  s._activationSettleFitTimer = setTimeout(() => {
    s._activationSettleFitTimer = null;
    if (!s || !s.term || !s.fitAddon) return;
    if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return;
    if (s._terminalBootstrapPending === true
        || (typeof _terminalBootstrapGridLeaseActive === 'function'
          && _terminalBootstrapGridLeaseActive(s))) {
      _scheduleTerminalActivationSettleFit(s, id);
      return;
    }
    if (_codexNativeComposerLayoutHoldActive(s)) {
      _syncCodexActiveComposerGeometry(s, id, 'activation-settle-fit', { force: true });
      clearTimeout(s._activationSettleFitTimer);
      s._activationSettleFitTimer = setTimeout(() => _scheduleTerminalActivationSettleFit(s, id), CODEX_NATIVE_COMPOSER_MAINTENANCE_SETTLE_MS);
      _scheduleCodexNativeComposerMaintenance(s, 'activation-settle-fit');
      return;
    }
    if (_terminalInputDisplayHoldActive(s)) {
      clearTimeout(s._activationSettleFitTimer);
      s._activationSettleFitTimer = setTimeout(() => _scheduleTerminalActivationSettleFit(s, id), TERMINAL_ACTIVE_INPUT_HOLD_MS);
      return;
    }
    if (_claudeTuiResizeHoldActive(s)) {
      clearTimeout(s._activationSettleFitTimer);
      s._activationSettleFitTimer = setTimeout(() => _scheduleTerminalActivationSettleFit(s, id), CLAUDE_TUI_DEFERRED_FIT_RETRY_MS);
      return;
    }
    if (_deferTerminalMutationForRenderController(s, 'activation-settle-fit', () => {
      _scheduleTerminalActivationSettleFit(s, id);
    }, { key: 'activation-settle-fit:' + (id || '') })) return;
    if (_clientAgentTypeForSession(s) === 'codex' && _activeTerminalHasFocus(s)) {
      try { _alignXtermHelperTextareaToViewport(s); } catch {}
      return;
    }
    const proposal = _terminalLocalFitProposal(s);
    if (!proposal || (proposal.cols === s.term.cols && proposal.rows === s.term.rows)) {
      if (proposal) _recordActivationSettleNoop(s, id, 'activation-settle-fit');
      return;
    }
    _fitTerminalPreservingViewport(s, id, { sendResize: true });
    _normalizeTerminalColsToFitBaseline(s, id, proposal);
    _repaintTerminalViewport(s, 'activation-settle-fit', {
      cause: 'grid-change',
      key: 'activation-settle-fit:' + (id || ''),
    });
    try { _alignXtermHelperTextareaToViewport(s); } catch {}
  }, 180);
}

// Fit a visible terminal whose grid no longer matches its pane. Coalesced per session and run
// 180 ms later (after the renderer/layout has published its dimensions). Goes through the fully
// guarded _fitTerminalPreservingViewport, which defers while an agent streams or a composer/input
// hold is active; a no-op when the pane already fits the grid.
function _scheduleTerminalPaneRefit(s, id, reason) {
  if (!s || !s.term || !s.fitAddon || !id) return;
  clearTimeout(s._terminalPaneRefitTimer);
  s._terminalPaneRefitTimer = setTimeout(() => {
    s._terminalPaneRefitTimer = null;
    if (!s.term || !s.fitAddon) return;
    if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return;
    if (s._terminalBootstrapPending === true
        || (typeof _terminalBootstrapGridLeaseActive === 'function'
          && _terminalBootstrapGridLeaseActive(s))) {
      _scheduleTerminalPaneRefit(s, id, reason);
      return;
    }
    if (_sessionGeometrySnapshot(s).access === 'read-only') return;
    const proposal = _terminalLocalFitProposal(s);
    if (!proposal || (proposal.cols === s.term.cols && proposal.rows === s.term.rows)) return;
    _fitTerminalPreservingViewport(s, id, { sendResize: true, resizeReason: reason || 'pane-refit' });
  }, 180);
}

function _snapshotDimsMatchTerm(s, cols, rows) {
  if (!s || !s.term) return false;
  const c = Number(cols);
  const r = Number(rows);
  // Older cached snapshots may not carry dimensions. Keep using them as a
  // last-known-good fallback; new caches include both cols and rows.
  if (!Number.isFinite(c) || !Number.isFinite(r) || c <= 0 || r <= 0) return true;
  return c === s.term.cols && r === s.term.rows;
}

function _snapshotHasKnownGridDims(cols, rows) {
  const c = Number(cols);
  const r = Number(rows);
  return Number.isFinite(c) && Number.isFinite(r) && c > 0 && r > 0;
}

function _terminalPlainTextStats(text) {
  const raw = String(text || '');
  const lines = raw.split(/\r\n|\n|\r/);
  let nonBlank = 0;
  let printableChars = 0;
  let first = '';
  let last = '';
  for (const line of lines) {
    const trimmed = String(line || '').trim();
    if (!trimmed) continue;
    nonBlank++;
    printableChars += trimmed.length;
    if (!first) first = trimmed;
    last = trimmed;
  }
  return { nonBlank, printableChars, first, last };
}

function _terminalAnsiTextStats(data) {
  const text = String(data || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, (seq) => {
      const final = seq[seq.length - 1];
      return (final === 'H' || final === 'f') ? '\n' : '';
    })
    .replace(/\x1bc/g, '\n')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  return _terminalPlainTextStats(text);
}

function _prepareTerminalForLocalTextRestore(s, source) {
  if (!s || !s.term) return;
  s._lastLocalTextRestoreResetAt = Date.now();
  s._lastLocalTextRestoreResetSource = source || '';
  _invalidatePromptAnchorsForReset(s, 'local-text-restore');
  if (window.CTM_ATOMIC_FRAME_APPLY === false) {
    _runTerminalMutation(s, 'local-text-restore-reset', () => s.term.reset());
    _runTerminalMutation(s, 'local-text-restore-clear', () => s.term.clear());
    _runTerminalMutation(s, 'local-text-restore-clear-atlas', () => s.term.clearTextureAtlas());
  }
  if (s._switchPaintEpisode
      && !s._switchPaintEpisode.settled) {
    window.StateSyncClient?.noteDestructiveWrite?.(
      s._switchPaintEpisode,
      'local-text-restore:' + (source || 'restore'),
      Date.now(),
    );
  }
  try {
    if (s.writer) {
      s.writer.queue = '';
      s.writer.scheduled = false;
      s.writer._queueTruncated = false;
      s.writer._snapshotGen = (s.writer._snapshotGen || 0) + 1;
      s.writer._syncFrameQueueHeldSince = 0;
      s.writer._syncFrameQueueHeldSource = '';
      if (s.writer._syncFrameQueueHoldTimer) {
        clearTimeout(s.writer._syncFrameQueueHoldTimer);
        s.writer._syncFrameQueueHoldTimer = null;
      }
    }
  } catch {}
  _markTerminalContentChanged(s, 'local-text-restore-reset:' + (source || 'restore'));
}

