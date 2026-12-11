'use strict';

function _codexViewportHasPromptMarker(s) {
  if (!s || _clientAgentTypeForSession(s) !== 'codex' || !s.term) return false;
  try {
    const buf = s.term.buffer && s.term.buffer.active;
    if (!buf || typeof buf.getLine !== 'function') return false;
    const rows = Math.max(1, Number(s.term.rows || 0));
    const first = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
    const last = Math.min(Number(buf.length || 0) - 1, first + rows - 1);
    for (let row = first; row <= last; row += 1) {
      const line = buf.getLine(row);
      const text = line ? line.translateToString(true).trim() : '';
      if (text === '›' || text.startsWith('› ') || text === '>' || text.startsWith('> ')) return true;
    }
  } catch {}
  return false;
}

function _shouldSkipCodexPromptViewportFollow(s) {
  return !!(s &&
    _clientAgentTypeForSession(s) === 'codex' &&
    (_terminalProviderViewportMutationBlocked(s) ||
      _terminalRecentUserInputActive(s) ||
      _codexTerminalHasPromptFooterCue(s) ||
      _codexViewportHasPromptMarker(s)));
}

function _shouldSkipCodexHotActivationFollow(s) {
  return _shouldSkipCodexPromptViewportFollow(s);
}

function _reuseHotTerminalOnActivation(s, id, opts) {
  if (!s || !s.term) return;
  opts = opts || {};
  if (_deferTerminalMutationForRenderController(s, 'reuse-hot-terminal-activation', () => {
    _reuseHotTerminalOnActivation(s, id, opts);
  }, { key: 'reuse-hot-terminal-activation:' + (id || '') })) return;
  const now = Date.now();
  const hiddenCols = Number(s._hotHiddenCols || 0);
  const hiddenRows = Number(s._hotHiddenRows || 0);
  const hotFit = _terminalLocalFitProposal(s);
  const hiddenGridChanged = !!(hiddenCols && hiddenRows
    && (hiddenCols !== s.term.cols || hiddenRows !== s.term.rows));
  const localFitChanged = !!(hotFit
    && (hotFit.cols !== s.term.cols || hotFit.rows !== s.term.rows));
  const shouldResizePty = !opts.deferGeometry && (hiddenGridChanged || localFitChanged);
  // A retained terminal can become measurable against a new pane before its
  // renderer has published settled cell metrics. Arm one event-scoped correction
  // for this geometry fence; render events may observe it repeatedly, but only the
  // first measured resize consumes it.
  if (!opts.deferGeometry && hotFit && s._terminalDimsMeasured) {
    _sessionGeometryRuntimeFor(s)?.setCorrectionFence(Math.max(
      1,
      Number(state._socketGeneration || 0),
    ));
    s._terminalGeometryCorrectionTarget = { ...hotFit };
  }
  s._hotActivationSnapshotBypassUntil = now + HOT_TERMINAL_SNAPSHOT_BYPASS_MS;
  s._hotActivationReuseAt = now;
  s._hotActivationReuseSeq = Number(s._terminalMutationSeq || 0);
  s._restorePlaceholderActive = false;
  s._snapshotPending = null;
  s._snapshotInterimPendingAt = 0;
  clearTimeout(s._snapshotRetryTimer);
  clearTimeout(s._blankCheckTimer);
  s._snapshotRetryTimer = null;
  s._blankCheckTimer = null;
  _dismissLoadingOverlay(s);
  if (s.writer && !_terminalUserScrollHoldActive(s)) {
    s.writer.followMode = true;
    s.writer._userScrollLocked = false;
  }
  // Defer the queued-write flush to after the first paint below, so the initial
  // hot-reuse repaint shows a settled frame instead of racing the flush's own already-async
  // chunkedWrite. This is the single new deferred-flush rAF the hard rules allow — the
  // flush itself is unchanged (still force:true, still goes through _flushTerminalWriterQueue's
  // existing chunkedWrite call, which already time-budgets/chunks any backlog over the
  // interactive chunk threshold; no separate 64KiB gate needed here). Flag OFF: unchanged call
  // order (flush before paint), byte-equivalent to pre-.
  if (_repaintCauseTaxonomyEnabled()) {
    requestOwnerFrame(s, '_hotReuseFlushRaf', function flushHotReuseWriter() { _flushTerminalWriterQueue(s, { force: true }); });
  } else {
    _flushTerminalWriterQueue(s, { force: true });
  }
  if (shouldResizePty) {
    _markClientUiRefreshOutputSuppression(s);
    // The term was mutated while hidden (server snapshot pushes apply at the MIRROR/PTY
    // grid), so its current dims ECHO the PTY — they are not this pane's truth. Sending
    // them back (the old behavior) bounce-cancelled the held true-fit resize on every
    // tab switch, so a stale PTY grid could never converge (each reuse re-sent the stale
    // rows and killed the held true fit). Re-fit from the
    // LIVE container instead — the fully-guarded path (stream deferral, composer holds,
    // micro-flap policy) decides what, if anything, reaches the PTY.
    _fitTerminalPreservingViewport(s, id, { sendResize: true, resizeReason: 'reuse-hot-terminal' });
  }
  // A plain hot reuse with a live renderer repaints nothing here — the
  // buffer is already painted and nothing changed; that WAS the point of the hot-reuse path.
  // Only a genuine renderer swap (the addon is about to be recreated this activation, see
  // _activationRendererSwapPending) earns the initial repaint + atlas clear. The old
  // unconditional double-rAF repaint is deleted outright under the flag: at most one
  // repaint, only when a cause exists. Flag OFF: byte-equivalent to pre- (both repaints
  // always fire, unconditionally, exactly as before).
  const _rendererSwapPending = _repaintCauseTaxonomyEnabled() && _activationRendererSwapPending(s);
  if (!_repaintCauseTaxonomyEnabled() || _rendererSwapPending) {
    _repaintTerminalViewport(s, 'reuse-hot-terminal-paint-initial', {
      clearTextureAtlas: true,
      cause: _repaintCauseTaxonomyEnabled() ? _activationRendererSwapCause(s) : undefined,
      skipDuringInputHold: true,
      key: 'reuse-hot-terminal-paint:' + (id || ''),
    });
  }
  if (!_shouldSkipCodexHotActivationFollow(s)) {
    _maybeEnsureScrolledToBottom(s, 'reuse-hot-terminal-paint-initial');
  }
  // Under the flag, this second unconditional repaint is deleted outright — at
  // most one repaint, only when a cause exists ( above already covered the one case that
  // earns it). The visibility guard + post-paint bookkeeping (helper textarea alignment
  // paint-settled ledger stamp, view-ready check) still runs on the next settled frame either
  // way — those aren't repaints, they're observation/alignment. Flag OFF: unchanged, byte-
  // equivalent to pre- (repaint always fires here too).
  requestOwnerFrame(s, '_hotReusePaintRaf', function hotReusePaintSettle() {
    if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return;
    if (!_repaintCauseTaxonomyEnabled()) {
      _repaintTerminalViewport(s, 'reuse-hot-terminal-paint', {
        skipDuringInputHold: true,
        key: 'reuse-hot-terminal-paint:' + (id || ''),
      });
    }
    try { _alignXtermHelperTextareaToViewport(s); } catch {}
    const ledger = _terminalRenderLedger(s);
    if (ledger) ledger.paintSettledAt = Date.now();
    _maybeMarkTerminalViewReady(s, 'reuse-hot-terminal-paint');
  }, { frames: 2 });
  if (state.activeTab === id) focusTerminalIfSafe(id);
  _terminalRenderCheckFullyRendered(s, 'reuse-hot-terminal');
  _maybeMarkTerminalViewReady(s, 'reuse-hot-terminal');
}

function _snapshotShouldBypassForHotActivation(s, msg) {
  if (!s || !s.term || !msg || !msg.data) return false;
  // Interim/cache bridge frames must flow through the interim restore path, and
  // a pending full restore must be allowed to repaint. Otherwise old retained
  // hot-buffer content can masquerade as a completed attach restore and cancel
  // the visible proof that a fresh full snapshot arrived.
  if (msg.interim || s._snapshotPending || s._snapshotInterimPendingAt) return false;
  // A dimension-mismatched Claude prompt/footer frame must NOT be bypassed. Hot
  // activation repaints the LOCAL xterm buffer as-is, but a Claude TUI box drawn
  // at a different width renders stale (detached branch pill / doubled border).
  // Fall through to onSnapshot's dimension-mismatch branch so it drives the
  // reflow+redraw that regenerates Claude's frame from source at the right width.
  // (Regression: dimension-mismatch.spec.js "one-column drift is not rendered
  // stale-width" — the contract that the hot-activation bypass dropped.)
  const ptyCols = msg.ptyCols || msg.cols || s.term.cols;
  const ptyRows = msg.ptyRows || msg.rows || s.term.rows;
  if ((ptyCols !== s.term.cols || ptyRows !== s.term.rows) && _claudeSnapshotRequiresExactCols(s, msg.data)) {
    return false;
  }
  const source = _snapshotRestoreSource(s, msg);
  if (source === 'clean-snapshot' || _snapshotSourceIsFinalExit(source)) return false;
  if (_codexRestoreShouldSanitizeTransientBusyRows(s, source) &&
      _translatedTerminalTextHasCodexBusyStatus(_stripAnsiForActivity(msg.data))) {
    return false;
  }
  const id = msg.id;
  if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return false;
  if (!_hotActivationReuseReasonFreshEnoughForSnapshotBypass(s)) return false;
  const agentType = _clientAgentTypeForSession(s);
  if (agentType === 'codex' && !_codexTerminalHasPromptFooterCue(s)) return false;
  // An explicit authoritative-recovery need — the server dropped output, a
  // lifecycle change occurred, or a forced authoritative snapshot is pending —
  // means the local buffer is known stale/incomplete. Never bypass it, for ANY
  // agent. This was previously gated to non-codex, which swallowed a Codex
  // recovery snapshot after an output-budget drop during the hot-activation
  // window (the recovery reflow fired but its snapshot was dropped).
  // (Regression: reflow-recovery.spec.js "dirty Codex recovery waits until
  // active typing finishes".)
  if (s._needsAuthoritativeSnapshot || s._serverDroppedOutput || s._needsLifecycleSnapshot) return false;
  if (agentType !== 'codex') {
    if (s.writer && (s.writer._queueTruncated || s.writer._chunking || s.writer._syncFrameChunkingDepth)) return false;
  }
  const until = Number(s._hotActivationSnapshotBypassUntil || 0);
  if (!until || Date.now() > until) return false;
  if (!_terminalMeaningfulContentForHotReuse(s)) return false;
  // The hot activation path already accepted the local xterm buffer as the
  // current replica and explicitly repaints it. A transient canvas paint probe
  // failure here must not let an older activation snapshot replay over it.
  s._hotActivationSnapshotBypassDomPaintable = _terminalDomLooksPaintable(s);
  return true;
}

function _disposeTerminalRenderer(s) {
  if (!s) return;
  // The delivery-path reset: the _stateSyncAtomicLeases.destroy call is
  // deleted -- _stateSyncAtomicLeases is always undefined (createAtomicEnvelopeLeaseController
  // no longer exists), so `settlement` was always `undefined` here already. Keep the same
  // Promise.resolve().finally() microtask deferral for detachQueue() (not a sync call) so
  // dispose ordering relative to the rest of this function is unchanged.
  try {
    Promise.resolve().finally(() => s._terminalApplySupervisor?.detachQueue?.());
  } catch {
    s._terminalApplySupervisor?.detachQueue?.();
  }
  try { _codexRevisionRepairBudget?.detach?.(s._id); } catch {}
  try { s._codexRevisionRepairJob?.abort?.(); } catch {}
  s._codexRevisionRepairJob = null;
  if (s._stateSyncPaintReceiptAnimationFrame) {
    cancelAnimationFrame(s._stateSyncPaintReceiptAnimationFrame);
    s._stateSyncPaintReceiptAnimationFrame = 0;
  }
  s._stateSyncPaintReceiptCandidates = [];
  s._stateSyncLastPaintReceiptFrame = null;
  if (s._stateSyncApplyRecoveryTimer) {
    clearTimeout(s._stateSyncApplyRecoveryTimer);
    s._stateSyncApplyRecoveryTimer = null;
  }
  if (s._promptAnchorRebuildRaf) {
    cancelAnimationFrame(s._promptAnchorRebuildRaf);
    s._promptAnchorRebuildRaf = 0;
  }
  _disposePromptAnchorRegistry(s._promptAnchors);
  s._promptAnchors = null;
  if (Array.isArray(s._terminalRestoreParserGuardDisposables)) {
    for (const disposable of s._terminalRestoreParserGuardDisposables) {
      try { disposable?.dispose?.(); } catch {
        /* expected: this is renderer teardown (_disposeTerminalRenderer) — one disposable
           throwing must not stop the rest of the loop from disposing, and the whole array
           is discarded (set to null) right after regardless of any individual failure. */
      }
    }
    s._terminalRestoreParserGuardDisposables = null;
    s._terminalRestoreParserGuardsInstalled = false;
  }
  if (s._attachmentCursorMoveDisposer) {
    try { s._attachmentCursorMoveDisposer.dispose(); } catch {}
    s._attachmentCursorMoveDisposer = null;
  }
  if (s._helperAlignDisposer) {
    try { s._helperAlignDisposer.dispose(); } catch {}
    s._helperAlignDisposer = null;
  }
  if (s._terminalAttachmentShelfGeometryRaf) cancelAnimationFrame(s._terminalAttachmentShelfGeometryRaf);
  s._terminalAttachmentShelfGeometryRaf = 0;
  clearTimeout(s._terminalAttachmentShelfGeometryRetryTimer);
  s._terminalAttachmentShelfGeometryRetryTimer = null;
  clearTimeout(s._terminalDraftRecoveryTimer);
  s._terminalDraftRecoveryTimer = null;
  clearTimeout(s._focusedNoWebglTimer);
  s._focusedNoWebglTimer = null;
  s._terminalAttachmentPendingRemoval = null;
  if (s._docReviewLinkProvider) {
    try { s._docReviewLinkProvider.dispose(); } catch {}
    s._docReviewLinkProvider = null;
  }
  if (s._urlLinkProvider) { s._urlLinkProvider.dispose(); s._urlLinkProvider = null; } // never throws
  _disposeTerminalWebgl(s);
}

function _terminalBufferLineText(buffer, row) {
  try { return String(buffer?.getLine(Number(row))?.translateToString(true) || ''); } catch { return ''; }
}

function _terminalRangeText(buffer, range) {
  const start = range?.start;
  const end = range?.end;
  if (!start || !end) return '';
  const lines = [];
  for (let row = Number(start.y); row <= Number(end.y); row += 1) {
    let text = _terminalBufferLineText(buffer, row);
    if (row === Number(start.y)) text = text.slice(Number(start.x || 0));
    if (row === Number(end.y)) {
      const endCol = Number(end.x || 0) - (row === Number(start.y) ? Number(start.x || 0) : 0);
      text = text.slice(0, Math.max(0, endCol));
    }
    lines.push(text);
  }
  return lines.join('\n');
}

function _captureTerminalScrollbackForRestore(s) {
  if (!s || !s.term) return;
  try {
    const buf = s.term.buffer.active;
    s._savedViewportY = Number(buf.viewportY || 0);
    s._savedViewportWasAtBottom = Number(buf.viewportY || 0) >= Number(buf.baseY || 0);
    s._savedViewportAnchor = null;
    for (let offset = 0; offset < Math.min(8, Number(s.term.rows || 0)); offset += 1) {
      const row = s._savedViewportY + offset;
      const text = _terminalBufferLineText(buf, row);
      if (!text.trim()) continue;
      s._savedViewportAnchor = {
        row,
        offset,
        text: text.slice(0, 1000),
        before: _terminalBufferLineText(buf, row - 1).slice(0, 1000),
        after: _terminalBufferLineText(buf, row + 1).slice(0, 1000),
      };
      break;
    }
    s._savedSelection = null;
    if (typeof s.term.hasSelection === 'function' && s.term.hasSelection()) {
      const range = typeof s.term.getSelectionPosition === 'function' ? s.term.getSelectionPosition() : null;
      const text = typeof s.term.getSelection === 'function' ? s.term.getSelection() : '';
      if (range && text) {
        s._savedSelection = {
          range,
          text: String(text).slice(0, 10000),
          identity: _terminalRangeText(buf, range).slice(0, 10000),
          startOffset: Number(range.start?.y || 0) - s._savedViewportY,
          endOffset: Number(range.end?.y || 0) - s._savedViewportY,
        };
      }
    }
    const lines = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    s._savedScrollbackText = lines.join('\r\n');
    s._savedScrollbackStats = _terminalPlainTextStats(s._savedScrollbackText);
    s._savedScrollbackCapturedAt = Date.now();
  } catch {}
}

function _runOnNextIdleAfterPaint(fn) {
  const run = () => { try { fn(); } catch { /* expected: deferred best-effort work must never throw into rAF/rIC */ } };
  requestAnimationFrame(() => {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(run, { timeout: 1500 });
    } else {
      setTimeout(run, 50);
    }
  });
}

function _scheduleOutgoingTerminalCapture(s, reason /* 'tab-hidden' | 'hot-evict' */) {
  if (!s) return;
  if (!_deferOutgoingCaptureEnabled()) {
    // Legacy synchronous mode: old behavior, unchanged.
    _captureTerminalScrollbackForRestore(s);
    return;
  }
  if (s._outgoingCapturePending) return; // already scheduled — coalesce
  s._outgoingCapturePending = true;
  const id = s._id;
  _runOnNextIdleAfterPaint(() => {
    s._outgoingCapturePending = false;
    if (!s.term) return; // disposed before the idle callback fired
    if (id && state.sessions.get(id) !== s) return; // session removed/replaced
    const _applySpan = (window.CTM_APPLY_SPAN !== false && window.CTMApplySpan)
      ? window.CTMApplySpan.measure('outgoing-capture', 0, () => _captureTerminalScrollbackForRestore(s))
      : _captureTerminalScrollbackForRestore(s);
    void _applySpan;
    void reason;
  });
}

function _scheduleTerminalHotCacheEviction(id, reason /* 'hot-evict' */) {
  if (!id) return false;
  const s = state.sessions.get(id);
  if (!s) return false;
  if (!_deferOutgoingCaptureEnabled()) {
    // Legacy synchronous mode: old behavior, unchanged.
    return _disposeTerminalForHotCache(id);
  }
  if (s._outgoingCapturePending) return false; // already scheduled — coalesce, don't double-count
  s._outgoingCapturePending = true;
  _runOnNextIdleAfterPaint(() => {
    s._outgoingCapturePending = false;
    if (state.sessions.get(id) !== s || !s.term) return; // removed/disposed before idle fired
    _disposeTerminalForHotCache(id);
    void reason;
  });
  // Optimistically report "will be evicted" so the synchronous prune-pass budget
  // accounting (nonProtectedLiveCount) matches the old behavior; _disposeTerminalForHotCache
  // re-validates all real eligibility guards (activeTab, split-visible, history viewport)
  // itself inside the deferred callback, so a session that becomes ineligible before idle
  // fires simply skips its own dispose without corrupting this pass's count.
  return true;
}

function _restoreCapturedTerminalViewport(s) {
  if (!s || !s.term || s._savedViewportWasAtBottom !== false) return false;
  let viewportY = Math.max(0, Number(s._savedViewportY || 0));
  try {
    const buffer = s.term.buffer.active;
    const anchor = s._savedViewportAnchor;
    if (anchor?.text) {
      let best = -1;
      let bestScore = -Infinity;
      for (let row = 0; row < Number(buffer.length || 0); row += 1) {
        if (_terminalBufferLineText(buffer, row) !== anchor.text) continue;
        let score = -Math.abs(row - Number(anchor.row || 0));
        if (_terminalBufferLineText(buffer, row - 1) === anchor.before) score += 100000;
        if (_terminalBufferLineText(buffer, row + 1) === anchor.after) score += 100000;
        if (score > bestScore) { best = row; bestScore = score; }
      }
      if (best >= 0) viewportY = Math.max(0, best - Number(anchor.offset || 0));
    }
    _withProgrammaticTerminalScroll(s, () => s.term.scrollToLine(viewportY));
    if (s.writer) {
      s.writer.followMode = false;
      s.writer._userScrollLocked = true;
    }
    const saved = s._savedSelection;
    const start = saved?.range?.start;
    const end = saved?.range?.end;
    if (start && end && saved.text && typeof s.term.select === 'function') {
      const adjusted = {
        start: { ...start, y: viewportY + Number(saved.startOffset || 0) },
        end: { ...end, y: viewportY + Number(saved.endOffset || 0) },
      };
      if (_terminalRangeText(buffer, adjusted).slice(0, 10000) === saved.identity) {
        s.term.select(Number(adjusted.start.x || 0), Number(adjusted.start.y || 0), saved.text.length);
      }
    }
    return true;
  } catch {
    return false;
  }
}

function _touchTerminalHotCache(id) {
  if (!id || !state.sessions.has(id)) return;
  const s = state.sessions.get(id);
  if (!s || !s.term || s.meta?.type === 'memda') return;
  if (!Array.isArray(state.terminalHotOrder)) state.terminalHotOrder = [];
  state.terminalHotOrder = state.terminalHotOrder.filter(sid => sid !== id);
  state.terminalHotOrder.push(id);
}

// A LIVE non-visible
// terminal past the hot-cache budget is disposable now. It is safe because a hidden tab already stopped receiving frames on view-lost
// (lib/ws/lifecycle.js _viewLoseId detaches state-sync; runtime-15 _terminalQueueOutputForLater
// "replaced by the keyframe it gets on regaining view"), and a disposed live session
// (needsTerminal) re-activates through the existing bootstrap (_terminalBootstrapRequired).
// What the lazy re-create does NOT carry across (it replaces the session object) is per-session
// held input and an in-flight bootstrap/switch/apply -- such a session keeps its terminal.
function _warmTerminalDisposalBlocked(s) {
  if (!s) return true;
  if (typeof s._terminalBootstrapHeldInput === 'string' && s._terminalBootstrapHeldInput) return true;
  if (s._terminalAttachmentHeld || s._terminalInputSendRetryQueue) return true;
  if (s._terminalBootstrapPending === true || s._terminalBootstrapAwaitingLive
    || s._terminalBootstrapRetryTimer) return true;
  if (s._switchPaintEpisode && !s._switchPaintEpisode.settled) return true;
  return s._stateSyncFrameApplyPending === true || s._snapshotRestoreInProgress === true;
}

// Eviction order: exited first (unchanged landed contract), then live sessions that run
// on another machine (remote-mirror park or a non-self execution host), then local live ones.
function _warmTerminalEvictionRank(s) {
  if (!s || s._exited) return 0;
  return _isBoxSessionRow(s) ? 1 : 2;
}

// A session that runs on another machine (a remote-mirror park or a non-self execution host).
function _isBoxSessionRow(s) {
  const meta = (s && s.meta) || {};
  if (meta.parkReason === 'remote-mirror') return true;
  const machine = String(meta.machine || '').trim();
  return !!machine && meta.machineSelf !== true && meta.machine_self !== true;
}

// CTM_HUB_DESKTOP_PARITY, published to
// the page in the boot flags object window.CTM_AGENT_UI_FLAGS (lib/agent-ui-flags.js). Default ON; only
// an explicit false (the hub set CTM_HUB_DESKTOP_PARITY=0) restores the pre-parity page.
function _hubDesktopParityEnabled() {
  const flags = typeof window !== 'undefined' ? window.CTM_AGENT_UI_FLAGS : null;
  return !(flags && flags.hubDesktopParity === false);
}

// The HUB_DESKTOP_RECENT_BOX_TABS most recently activated live box tabs are never chosen for
// disposal (coming back to one would otherwise cost a box round trip). Recency is the activation click
// stamp both the warm and the cold switch write (_stampActivationClick); ties go to the later hot-order slot.
const HUB_DESKTOP_RECENT_BOX_TABS = 3;
function _recentBoxTabIds(liveIds) {
  const clicks = typeof _activationClickTimestamps !== 'undefined' ? _activationClickTimestamps : null;
  if (!clicks || typeof clicks.get !== 'function') return new Set();
  const order = Array.isArray(state.terminalHotOrder) ? state.terminalHotOrder : [];
  return new Set(liveIds
    .filter(sid => _warmTerminalEvictionRank(state.sessions.get(sid)) === 1 && Number.isFinite(clicks.get(sid)))
    .map(sid => ({ sid, at: Number(clicks.get(sid)), slot: order.indexOf(sid) }))
    .sort((a, b) => b.at - a.at || b.slot - a.slot)
    .slice(0, HUB_DESKTOP_RECENT_BOX_TABS)
    .map(entry => entry.sid));
}

// A box tab's evicted-buffer record lives BOX_EVICTED_RECORD_TTL_MS (60 min); a local tab's
// keeps TERMINAL_EVICTED_RECORD_TTL_MS (10 min). Both constants sit beside the sweep in index.html.
function _evictedBufferRecordTtlMs(s) {
  const record = s && s._evictedBufferRecord;
  const box = !!record && (record.box === true || _isBoxSessionRow(s));
  return box && _hubDesktopParityEnabled() && typeof BOX_EVICTED_RECORD_TTL_MS === 'number'
    ? BOX_EVICTED_RECORD_TTL_MS
    : TERMINAL_EVICTED_RECORD_TTL_MS;
}

// Ids whose record the TTL sweep dropped, so the next rehydrate can say 'expired'
// rather than 'no-record'. Bounded like the other session-keyed client maps.
const _evictedRecordExpiredIds = new Map();
function _noteEvictedRecordExpired(id) {
  if (!id) return;
  _evictedRecordExpiredIds.delete(id);
  _evictedRecordExpiredIds.set(id, Date.now());
  while (_evictedRecordExpiredIds.size > 256) {
    _evictedRecordExpiredIds.delete(_evictedRecordExpiredIds.keys().next().value);
  }
}

/**
 * Record WHY the evicted rehydrate did (or did not) paint, on the open switch episode as
 * `l0Why` (tests/switch-episode-summary.test.js). Returns true only for 'hit' -- the rehydrate's own return value.
 * A hit on a box tab also shows its "as of" marker. Reasons: hit | expired | no-record |
 * l0-cache-applied | stale-generation | stale-capture | empty | error | disabled | no-term.
 */
function _noteEvictedRehydrateWhy(s, id, why, record) {
  let reason = String(why || 'unknown').slice(0, 40);
  if (reason === 'no-record' && _evictedRecordExpiredIds.has(id)) reason = 'expired';
  _evictedRecordExpiredIds.delete(id);
  const episode = s && s._switchPaintEpisode;
  if (episode && !episode.settled) episode.l0Why = reason;
  if (reason !== 'hit') return false;
  if (record && record.box === true) {
    try { _showStalePaintMarker(s, id, Number(record.capturedAt || 0)); } catch (error) {
      console.warn('[stale-paint-marker] show failed:', error); // REPORT: the paint itself already succeeded
    }
  }
  return true;
}

// The "as of HH:MM:SS · updating" marker. It sits in the pane's chip slot (top-left of
// #term-<id>), is text only (never inside.xterm-screen, never term.write), and goes away on the first
// live frame: _settleAppliedFrame (state-sync-client part 02) clears it at once, and the existing 2 s
// record sweep (index.html) also clears it once an authoritative baseline replaced the painted one (a
// snapshot path paints no state-sync frame). Kept in a page map keyed by session id, never on the session.
const _stalePaintMarkers = new Map(); // sessionId -> { el, s, shownAt, baseline }
const STALE_PAINT_MARKER_CSS = 'position:absolute;left:12px;top:8px;z-index:20;padding:2px 8px;'
  + 'border-radius:10px;font-size:11px;background:var(--bg-tertiary,#333);color:var(--text-secondary,#bbb);'
  + 'opacity:0.85;pointer-events:none;white-space:nowrap';

function _stalePaintMarkerText(asOfMs) {
  const t = new Date(Number(asOfMs) || Date.now());
  const pad = n => (n < 10 ? '0' : '') + n;
  return 'as of ' + pad(t.getHours()) + ':' + pad(t.getMinutes()) + ':' + pad(t.getSeconds()) + ' · updating';
}

function _showStalePaintMarker(s, id, asOfMs) {
  if (!s || !id || !_hubDesktopParityEnabled() || !(Number(asOfMs) > 0)) return false;
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return false;
  const pane = document.getElementById('term-' + id);
  if (!pane) return false;
  _clearStalePaintMarker(null, id);
  const el = document.createElement('div');
  el.className = 'ctm-stale-paint-marker';
  el.setAttribute('role', 'status');
  el.style.cssText = STALE_PAINT_MARKER_CSS;
  el.textContent = _stalePaintMarkerText(asOfMs);
  pane.appendChild(el);
  _stalePaintMarkers.set(id, { el, s, shownAt: Date.now(), baseline: s._stateSyncBaseline || null });
  return true;
}

/** Remove the marker of session id `id` (or of session object `s`). Cheap when none is shown. */
function _clearStalePaintMarker(s, id) {
  if (_stalePaintMarkers.size === 0) return false;
  let key = id && _stalePaintMarkers.has(id) ? id : '';
  if (!key && s) for (const [sid, entry] of _stalePaintMarkers) if (entry.s === s) { key = sid; break; }
  const entry = key ? _stalePaintMarkers.get(key) : null;
  if (!entry) return false;
  _stalePaintMarkers.delete(key);
  if (entry.el && entry.el.parentNode) entry.el.parentNode.removeChild(entry.el);
  return true;
}

/** The sweep-tick fallback: a replaced session, a detached pane or a new authoritative baseline = live. */
function _checkStalePaintMarkers() {
  for (const [id, entry] of Array.from(_stalePaintMarkers)) {
    const s = entry.s;
    const live = state.sessions.get(id) !== s || !entry.el.parentNode
      || Number(s._terminalFrameAppliedAt || 0) > entry.shownAt
      || (s._stateSyncBaseline && s._stateSyncBaseline !== entry.baseline);
    if (live) _clearStalePaintMarker(null, id);
  }
}

// A switch that shows a box tab's retained (warm) buffer paints content that stopped updating
// when the tab lost view. Called from noteEpisodeHotPath before the switch declares its view: a session
// that was already in the declared view (a split leaf) is live, so it gets no marker.
function _markWarmStalePaint(id) {
  const s = id ? state.sessions.get(id) : null;
  if (!s || !s.term || !_isBoxSessionRow(s) || _stalePaintMarkers.has(id)) return false;
  const declared = state._lastDeclaredView && state._lastDeclaredView.ids;
  if (declared && typeof declared.has === 'function' && declared.has(id)) return false;
  return _showStalePaintMarker(s, id, Number(s._terminalFrameAppliedAt || 0));
}

function _disposeTerminalForHotCache(id) {
  const s = state.sessions.get(id);
  if (!s || !s.term || s.meta?.type === 'memda') return false;
  const live = !s._exited;
  if (live && _warmTerminalDisposalBlocked(s)) {
    _releaseWarmTerminalRenderer(s, 'hot-cache-dispose-live');
    return false;
  }
  if (state.splitRoot && isSessionVisibleInSplit(id)) return false;
  if (state.activeTab === id) return false;
  // The history viewport (public/js/terminal-history-viewport.js) is a SEPARATE
  // ephemeral Terminal that overlays this session's live pane; its `getLive` closure
  // holds a direct reference to THIS session's xterm instance. A session can be left in
  // an open history view while backgrounded (history mode only exits on user action —
  // Escape, scroll-to-bottom, or session teardown, never on tab switch). Disposing the
  // live terminal out from under an active history view would hand that closure a torn-
  // down xterm object. Leave the session hot until history mode exits.
  if (window.TerminalHistoryViewport && window.TerminalHistoryViewport.isActive(id)) return false;
  _captureTerminalScrollbackForRestore(s);
  // Capture fp+grid HERE, while s.term is still
  // alive, right before dispose below hands it to term.dispose/nulls s.term -- this is the
  // only point after which the live-fp branch in the activation request builder (known.
  // viewportFp above) has nothing to read. (full evicted-buffer rehydrate) is out of
  // scope; this only needs to survive long enough for the server to answer 'unchanged'.
  if (_switchIdentitySnapshotEnabled()) {
    try {
      s._evictedViewportFp = window.TerminalReconciler?.clientFingerprint?.(s.term) || '';
      s._evictedViewportGrid = { cols: Number(s.term.cols || 0), rows: Number(s.term.rows || 0) };
      s._evictedViewportCapturedAt = Date.now();
    } catch (_) {
      s._evictedViewportFp = '';
      s._evictedViewportGrid = null; /* expected: best-effort capture; a failed read just
leaves the post-dispose activation request without a retained fp, same as pre- */
    }
  }
  // Keep enough local snapshot state to render a newly recreated terminal before its next
  // authoritative frame: content, grid, accepted sequence, capture time, and process
  // generation. Strings/numbers only (no DOM/xterm object survives disposal).
  // _captureTerminalScrollbackForRestore already ran above and populated s._savedScrollbackText
  // -- reuse it rather than re-serializing; cap it at the SAME 2MB tail-keeping bound
  // _capTerminalRestoreTextSize already applies at restore time, so a record built here is
  // never larger than what a normal restore would ever write.
  if (_evictedBufferRehydrateEnabled()) {
    try {
      const rawContent = String(s._savedScrollbackText || '');
      s._evictedBufferRecord = {
        content: typeof _capTerminalRestoreTextSize === 'function'
          ? _capTerminalRestoreTextSize(rawContent)
          : rawContent,
        grid: { cols: Number(s.term.cols || 0), rows: Number(s.term.rows || 0) },
        appliedSeq: Number(s._stateSyncBaseline?.seq || 0),
        viewportFp: s._evictedViewportFp || (window.TerminalReconciler?.clientFingerprint?.(s.term) || ''),
        capturedAt: Date.now(),
        processGeneration: Number(s._terminalProcessGeneration || 0),
        box: _isBoxSessionRow(s), // 60 min TTL + "as of" marker (meta is not back yet at rehydrate)
      };
    } catch (_) {
      s._evictedBufferRecord = null; /* expected: best-effort capture; a failed read just
leaves re-promotion with no record to rehydrate from, same as pre- cold path */
    }
  }
  s._hotRealtimeEligible = false;
  s._hotHiddenCols = 0;
  s._hotHiddenRows = 0;
  // Eviction is a memory
  // concern only — it must not talk to the server. Losing view is declared (or not) by
  // _declareView at the next activation change, never by a hot-cache eviction.
  _disposeTerminalRenderer(s);
  if (s.writer) {
    // Once the renderer is disposed, queued bytes are no longer a valid first
    // paint for the next activation. Restore from saved scrollback/cache/server
    // snapshot instead of replaying stale output into a fresh xterm.
    s.writer.queue = '';
    s.writer.scheduled = false;
    s.writer._queueTruncated = false;
  }
  if (s._snapshotRetryTimer) clearTimeout(s._snapshotRetryTimer);
  if (s._blankCheckTimer) clearTimeout(s._blankCheckTimer);
  if (s._scrollBottomGuard) clearTimeout(s._scrollBottomGuard);
  s._snapshotRetryTimer = null;
  s._blankCheckTimer = null;
  s._scrollBottomGuard = null;
  s._snapshotPending = null;
  s._needsDeltaCatchup = true;
  try { s.term.dispose(); } catch {}
  s.term = null;
  s.fitAddon = null;
  s.searchAddon = null;
  s.needsTerminal = true;
  s.needsFontRefresh = true;
  // A live surface stays registered (warm select falls to the cold path on !s.term)
  // re-register it so the surface runtime drops its reference to the disposed xterm.
  if (live && typeof _registerWarmSessionSurface === 'function') _registerWarmSessionSurface(id, s);
  const xtermEl = s.container && s.container.querySelector('.xterm');
  if (xtermEl) xtermEl.remove();
  if (Array.isArray(state.terminalHotOrder)) {
    state.terminalHotOrder = state.terminalHotOrder.filter(sid => sid !== id);
  }
  window.HistoryPaintedRows?.drop?.(id); // A disposed terminal takes no frames -- its painted rows are dropped with it (a parked reader keeps them while the tab is alive)
  return true;
}

function _releaseTerminalRendererKeepBuffer(s, id) {
  if (!s || !s.term || s.meta?.type === 'memda') return false;
  if (state.splitRoot && isSessionVisibleInSplit(id)) return false;
  if (state.activeTab === id) return false;
  _captureTerminalScrollbackForRestore(s);
  s._hotRealtimeEligible = false;
  s._hotHiddenCols = s.term.cols || s._hotHiddenCols || 0;
  s._hotHiddenRows = s.term.rows || s._hotHiddenRows || 0;
  s._hotHiddenMutationSeq = Number(s._terminalMutationSeq || 0);
  // Memory-only release, no server transport (see _disposeTerminalForHotCache above).
  if (s._snapshotRetryTimer) clearTimeout(s._snapshotRetryTimer);
  if (s._blankCheckTimer) clearTimeout(s._blankCheckTimer);
  s._snapshotRetryTimer = null;
  s._blankCheckTimer = null;
  s._snapshotPending = null;
  s._needsDeltaCatchup = true;
  if (_disposeTerminalWebgl(s)) _markTerminalRendererChanged(s, 'hot-cache-release-keep-buffer');
  if (Array.isArray(state.terminalHotOrder)) {
    state.terminalHotOrder = state.terminalHotOrder.filter(sid => sid !== id);
  }
  return true;
}

function _pruneTerminalHotCache(activeId, opts) {
  // Before this, the ONLY
  // callers were tab-activation/split-teardown sites — a page left on one tab (no switch
  // no split change) never re-runs this prune, so a backgrounded-then-forgotten tab's hot
  // cache never sheds past TERMINAL_HOT_CACHE_LIMIT. `trigger` records WHY this pass ran
  // (activation/visibility/timer) so the eviction diag row below is diagnosable.
  const trigger = (opts && opts.trigger) || 'activation';
  if (!Array.isArray(state.terminalHotOrder)) state.terminalHotOrder = [];
  const liveIds = [];
  for (const [sid, s] of state.sessions) {
    if (s && s.term && s.meta?.type !== 'memda') liveIds.push(sid);
  }
  state.terminalHotOrder = state.terminalHotOrder.filter(sid => liveIds.includes(sid));
  for (const sid of liveIds) {
    if (!state.terminalHotOrder.includes(sid)) state.terminalHotOrder.push(sid);
  }
  const protectedIds = new Set();
  if (activeId) protectedIds.add(activeId);
  // `activeId` is NOT always
  // the tab on screen -- createTerminal (index.html:14908) prunes with the id of a BACKGROUND
  // terminal it just built on a sessions-list update, which parked the on-screen reader (view
  // snapped to bottom). The on-screen tab is skipped in the park and eviction loops below (its
  // reader and WebGL renderer survive); it is NOT added to `protectedIds`, so the budget is unchanged.
  const activeTabId = state.activeTab || null;
  if (state.splitRoot) {
    try {
      allLeaves(state.splitRoot).forEach(leaf => {
        if (leaf && leaf.sessionId) protectedIds.add(leaf.sessionId);
      });
    } catch {}
  }
  // Split-visible panes are
  // never disposed (they are always in protectedIds), but they must still count AGAINST
  // the hot-cache limit rather than sit outside it — otherwise a 3+ pane split leaves the
  // limit meaningless (every pane exempt, nothing ever evicted). The budget for
  // NON-protected terminals is therefore the limit minus however many protected panes are
  // currently live, floored at 0 so an over-limit split never goes negative.
  // Park EVERY backgrounded reader before this pass evaluates ANY
  // session for disposal -- not just the ones that end up over budget below. This is why
  // `_disposeTerminalForHotCache`'s own `TerminalHistoryViewport.isActive(id)` refusal (and
  // the loop's own `_releaseTerminalRendererKeepBuffer` fallback branch just below) is never
  // actually reached for a backgrounded tab any more: by the time either runs, park() has
  // already made `isActive(sid)` false for every non-protected session. No new trigger --
  // this pre-pass runs on the SAME four existing prune triggers (activation/visibility/timer/
  // split-teardown) as the rest of this function.
  for (const sid of liveIds) {
    if (protectedIds.has(sid)) continue; // Never park activeTab or a split-visible pane by visibility/prune alone
    if (activeTabId && sid === activeTabId) continue; // The tab on screen keeps its reader no matter which id this pass was called with
    try { window.TerminalHistoryViewport?.park(sid, 'prune'); } catch { /* expected: best-effort -- a park failure here must never block the prune pass itself */ }
  }

  const liveBudget = Math.max(0, TERMINAL_HOT_CACHE_LIMIT - protectedIds.size);
  let nonProtectedLiveCount = liveIds.length - protectedIds.size;
  let disposedCount = 0;
  // Candidates in eviction-rank order (exited, remote live, local live), least
  // recently active first within a rank (terminalHotOrder is oldest-first).
  const evictionOrder = state.terminalHotOrder
    .map((sid, index) => ({ sid, index, rank: _warmTerminalEvictionRank(state.sessions.get(sid)) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(entry => entry.sid);
  // The 3 most recently activated box tabs still count against the budget
  // but are never chosen (bounded: at most 3 over the cap).
  const recentBoxTabs = _hubDesktopParityEnabled() ? _recentBoxTabIds(liveIds) : null;
  for (const sid of evictionOrder) {
    if (nonProtectedLiveCount <= liveBudget) break;
    if (protectedIds.has(sid) || (activeTabId && sid === activeTabId)) continue; // The on-screen tab keeps its renderer too
    if (recentBoxTabs && recentBoxTabs.has(sid)) continue;
    const s = state.sessions.get(sid);
    if (s && !s._exited && _warmTerminalDisposalBlocked(s)) {
      _releaseWarmTerminalRenderer(s, 'hot-cache-live');
      continue;
    }
    // A session pruned past the hot
    // limit used to only free its WebGL renderer (the now-deleted renderer-cool
    // helper) — the xterm buffer itself
    // (12 bytes/cell x full width, pre-allocated) stayed resident for every backgrounded
    // tab. Dispose the terminal outright instead; _disposeTerminalForHotCache captures
    // the plain-text scrollback first (below) so reactivation repaints from that mirror
    // (or, in the default v2 activation path, from the server's own history/keyframe —
    // the client copy is a same-tick fallback, not the source of truth) with no content
    // loss and no blank frame.
    //
    // A full dispose is unsafe while the D history viewport is open on this
    // session — it holds a direct reference to the live xterm instance
    // (_disposeTerminalForHotCache's isActive guard refuses and returns false).
    // now exits history mode for a session as soon as the user switches away from it
    // (activateTab), so this branch is a defensive fallback for a viewport somehow still
    // active on a backgrounded session, not the expected steady state. Release just the
    // renderer instead — the buffer is still resident, so nonProtectedLiveCount is not
    // decremented — and keep considering the rest of the hot order.
    if (window.TerminalHistoryViewport?.isActive(sid)) {
      const s = state.sessions.get(sid);
      if (s) _releaseTerminalRendererKeepBuffer(s, sid);
      continue;
    }
    // The eligibility SELECTION above stays synchronous on the click tick — only
    // the expensive body (_disposeTerminalForHotCache: capture + term.dispose) defers to
    // the next idle slot after paint, via _scheduleTerminalHotCacheEviction.
    if (_scheduleTerminalHotCacheEviction(sid, 'hot-evict')) {
      nonProtectedLiveCount -= 1;
      disposedCount += 1;
    }
  }
  // Surface the trigger on the SAME client-diag channel every other
  // hot-cache/eviction diagnostic already uses (see handleClientDiag) so a visibility- or
  // timer-driven prune (as opposed to the pre-existing activation-driven one) is
  // distinguishable in session_diagnostics. Only worth a row when it actually disposed
  // something -- an activation-tick prune that evicts nothing is the common case and would
  // otherwise flood the channel.
  if (disposedCount > 0) {
    // The SAME rollup gains residentStats's four fields -- readers/
    // parked/residentRows/residentPages, read AFTER this pass's own park pre-pass above --
    // so a prune row is diagnosable for reader occupancy too, not just xterm-buffer disposal.
    const readerStats = window.TerminalHistoryViewport?.residentStats?.()
      || { readers: 0, parked: 0, residentRows: 0, residentPages: 0 };
    try {
      send({
        type: 'client-diag', id: activeId || '', event: 'hot-cache-prune',
        details: { trigger, disposedCount, ...readerStats },
      });
    } catch { /* expected: best-effort diagnostic, never blocks the prune itself */ }
  }
}

function _runSavedScrollbackReleaseSweep() {
  const now = Date.now();
  for (const [, s] of state.sessions) {
    if (!s || !s._savedScrollbackText || !s.term) continue;
    if (s.needsTerminal || s.needsAttach || s._restorePlaceholderActive) continue;
    if (s._snapshotPending || s._snapshotInterimPendingAt) continue;
    const anchor = Math.max(Number(s._savedScrollbackCapturedAt || 0),
                            Number(s._savedScrollbackUsedAt || 0));
    if (!anchor || now - anchor < SAVED_SCROLLBACK_RELEASE_DELAY_MS) continue;
    if (!_terminalBufferHasMeaningfulContent(s, 80)) continue;
    s._savedScrollbackText = null;
    s._savedScrollbackStats = null;
  }
}

function _runCachedSnapshotReleaseSweep() {
  const now = Date.now();
  for (const [id, s] of state.sessions) {
    if (!s || !s._cachedSnapshot) continue;
    if (_sessionVisibleForTerminalRestore(id)) continue;
    if (s._snapshotPending || s._snapshotInterimPendingAt) continue;
    if (s.needsTerminal || s.needsAttach || s._restorePlaceholderActive) continue;
    const anchor = Math.max(Number(s._cachedSnapshotComposedAt || 0), Number(s._cachedSnapshotUsedAt || 0));
    if (!anchor || now - anchor < CACHED_SNAPSHOT_RELEASE_DELAY_MS) continue;
    s._cachedSnapshot = null;
    s._cachedSnapshotCols = 0;
    s._cachedSnapshotRows = 0;
    s._cachedSnapshotScrollbackRows = null;
    s._cachedSnapshotInterim = false;
    s._cachedSnapshotRendererVersion = '';
    s._cachedSnapshotComposedAt = 0;
    s._cachedSnapshotAgeLabel = '';
    s._cachedSnapshotUsedAt = 0;
  }
}

function _refreshExitedTerminalLocally(s, id, reason) {
  if (!s || !s.term) return;
  if (s._snapshotRetryTimer) clearTimeout(s._snapshotRetryTimer);
  if (s._blankCheckTimer) clearTimeout(s._blankCheckTimer);
  if (s._blankSkipReflowTimer) clearTimeout(s._blankSkipReflowTimer);
  s._snapshotRetryTimer = null;
  s._blankCheckTimer = null;
  s._blankSkipReflowTimer = null;
  s._snapshotPending = null;
  s._snapshotInterimPendingAt = 0;
  s._restorePlaceholderActive = false;
  _dismissLoadingOverlay(s);
  try {
    if (s.fitAddon) _fitTerminalWithBaseline(s, id);
  } catch (e) {
    console.warn('[terminal] exited reflow fit failed:', e && e.message ? e.message : e);
  }
  const finish = () => {
    if (!_terminalUserScrollHoldActive(s)) _maybeEnsureScrolledToBottom(s, reason || 'exited-local-refresh');
    _requestTerminalForcePaint(s);
    _terminalRenderCheckFullyRendered(s, reason || 'exited-local-refresh');
    _maybeMarkTerminalViewReady(s, reason || 'exited-local-refresh');
    if (state.activeTab === id) focusTerminalIfSafe(id);
  };
  if (!_terminalBufferHasMeaningfulContent(s, 80) && s._savedScrollbackText) {
    _restoreSavedScrollbackText(s, (info) => {
      if (!(info && info.skipped)) _captureTerminalScrollbackForRestore(s);
      finish();
    });
    return;
  }
  if (_deferTerminalMutationForRenderController(s, 'exited-terminal-refresh', () => {
    _repaintTerminalViewport(s, 'exited-terminal-refresh', {
      clearTextureAtlas: true,
      allowDuringRenderControllerLease: true,
    });
    finish();
  }, { key: 'exited-terminal-refresh:' + (id || '') })) {
    return;
  }
  _repaintTerminalViewport(s, 'exited-terminal-refresh', {
    clearTextureAtlas: true,
    key: 'exited-terminal-refresh:' + (id || ''),
  });
  finish();
}

function _switchIdentitySnapshotEnabled() {
  return window.CTM_SWITCH_IDENTITY_SNAPSHOT === true;
}

function _invalidateSwitchIdentitySnapshot(s, _reason) {
  if (s) s._switchIdentitySnapshot = null;
}

function _runTerminalMutation(s, kind, fn) {
  _noteSwitchIdentityMutation(s, kind);
  if (s?._switchPaintEpisode
      && /(?:l0-cache-write|blank-check-clear$|local-text-restore-(?:reset|clear)$|agent-grid-narrowed-clear|grow-exposed-rows-clear|full-buffer|snapshot-replay)/.test(String(kind || ''))) {
    window.StateSyncClient?.noteDestructiveWrite?.(s._switchPaintEpisode, kind, Date.now());
  }
  const controller = s && s.terminalRenderController;
  if (controller && typeof controller.withTerminalMutation === 'function') {
    return controller.withTerminalMutation(kind, fn);
  }
  try {
    return typeof fn === 'function' ? fn() : undefined;
  } catch (error) {
    window.ClientErrors.report('terminal-mutation:' + (kind || 'terminal'), error, {
      sessionId: s && s._id,
    });
    throw error;
  }
}

function _settleSwitchPaintEpisode(s, reason) {
  const episode = s && s._switchPaintEpisode;
  if (!episode || episode.settled) return null;
  // Snapshot the counters BEFORE settleSwitchEpisode below
  // which only flips `settled`/`settledAt` on the same episode object — the counters accumulated
  // on it by the note* calls above remain readable afterward, but building the summary first
  // keeps this independent of that implementation detail.
  const episodeSummary = window.StateSyncClient?.buildSwitchEpisodeSummary?.(episode);
  const report = window.StateSyncClient?.settleSwitchEpisode?.(episode, Date.now());
  s._switchPaintEpisode = null;
  if (report) {
    send({
      type: 'client-diag', id: report.sessionId, event: 'switch-paint-budget',
      details: { ...report, reason: String(reason || 'settled') },
    });
  }
  if (episodeSummary) {
    send({
      type: 'client-diag', id: episodeSummary.sessionId, event: 'switch-episode-summary',
      details: episodeSummary,
    });
  }
  for (const source of report?.deferredRecovery || []) {
    if (source === 'blank-check' && typeof s._runActivationBlankCheck === 'function') {
      s._blankCheckTimer = setTimeout(s._runActivationBlankCheck, 0);
    }
  }
  return report;
}

function _terminalRenderControllerNativeLeaseActive(s) {
  const controller = s && s.terminalRenderController;
  return !!(controller && typeof controller.isNativeComposerLeaseActive === 'function' &&
    controller.isNativeComposerLeaseActive());
}

function _deferTerminalMutationForRenderController(s, kind, fn, opts) {
  const controller = s && s.terminalRenderController;
  if (!controller || typeof controller.deferMutation !== 'function') return false;
  if (!_terminalRenderControllerNativeLeaseActive(s)) return false;
  return controller.deferMutation(kind, fn, opts || {});
}

function _repaintCauseTaxonomyEnabled() {
  return window.CTM_REPAINT_CAUSE_TAXONOMY === true;
}

function _repaintTerminalViewport(s, reason, opts) {
  opts = opts || {};
  if (!s || !s.term) return false;
  // When the taxonomy flag is ON, an atlas clear is only allowed when the caller
  // names a cause that earns it (renderer-swap/context-loss). Any other cause loses atlas-clear
  // rights — the repaint itself still runs; only the full re-raster is stripped. Scoped to
  // callers that OPT IN by passing a `cause` key at all ( and their sibling hot-switch
  // sites, below) — every other pre-existing clearTextureAtlas caller in the file (theme
  // apply, manual reflow, exited-terminal refresh, activation-refused recovery, the
  // wake-paint/render-health/cover-sweep rescue ladders) never mentions `cause` and is therefore
  // untouched, unconditionally, regardless of flag state. This is deliberately narrower than "every
  // clearTextureAtlas call site in the file" — see the report's uncaused-survivor table for
  // the full sweep and why each one is left alone rather than force-fit into the taxonomy.
  // Flag OFF: byte-equivalent to pre- behavior (this block is a no-op).
  if (_repaintCauseTaxonomyEnabled() && opts.clearTextureAtlas === true &&
      Object.prototype.hasOwnProperty.call(opts, 'cause') &&
      CTM_ATLAS_CLEAR_CAUSES.indexOf(opts.cause) === -1) {
    opts = { ...opts, clearTextureAtlas: false };
    send({
      type: 'client-diag',
      event: 'repaint-atlas-clear-suppressed',
      details: { reason: String(reason || ''), cause: String(opts.cause || 'uncaused') },
    });
  }
  // (tests/switch-episode-summary.test.js): count every call into this single repaint funnel, keyed
  // by reason, into the open switch episode, if any. Pure counter — no effect on the repaint
  // decision/behavior below, including the sync-mode early return.
  if (s._switchPaintEpisode) {
    window.StateSyncClient?.noteEpisodeRepaint?.(s._switchPaintEpisode, reason || 'viewport');
    // Also record the cause-keyed variant into the same funnel — same map, additional
    // entry, so tests can distinguish "renderer-swap" repaints from "uncaused survivors" via the
    // existing episode.repaints counters without a parallel scheme.
    if (_repaintCauseTaxonomyEnabled()) {
      window.StateSyncClient?.noteEpisodeRepaint?.(
        s._switchPaintEpisode, (reason || 'viewport') + ':' + (opts.cause || 'uncaused'));
    }
  }
  if (!opts.allowDuringSynchronizedOutput && _terminalSyncModeActive(s)) {
    _scheduleTerminalSyncModeWatchdog(s, reason || 'terminal-repaint-sync-hold');
    return false;
  }
  const key = opts.key || ('terminal-repaint:' + (reason || 'viewport'));
  const repaint = () => {
    if (!s || !s.term) return false;
    if (opts.skipDuringInputHold && _terminalProviderViewportMutationBlocked(s)) return false;
    try {
      const run = () => {
        s._terminalViewportRepaintReason = reason || 'terminal-repaint';
        s._terminalViewportRepaintClearAtlas = !!opts.clearTextureAtlas;
        if (opts.clearTextureAtlas && typeof s.term.clearTextureAtlas === 'function') {
          s.term.clearTextureAtlas();
        }
        const maxRow = Math.max(0, s.term.rows - 1);
        const start = Number.isFinite(opts.rowStart) ? Math.max(0, Math.min(opts.rowStart, maxRow)) : 0;
        const end = Number.isFinite(opts.rowEnd) ? Math.max(start, Math.min(opts.rowEnd, maxRow)) : maxRow;
        s.term.refresh(start, end);
        return true;
      };
      const controller = s.terminalRenderController;
      return controller && typeof controller.withTerminalMutation === 'function'
        ? controller.withTerminalMutation(reason || 'terminal-repaint', run)
        : run();
    } catch {
      return false;
    }
  };
  if (!opts.allowDuringRenderControllerLease &&
      _deferTerminalMutationForRenderController(s, reason || 'terminal-repaint', repaint, { key })) {
    return false;
  }
  return repaint();
}

function _terminalQueueImageWork(queue, id, work) {
  const key = String(id || '');
  const previous = queue.get(key) || Promise.resolve();
  const queued = previous.catch(() => {}).then(work);
  queue.set(key, queued);
  return queued.finally(() => {
    if (queue.get(key) === queued) queue.delete(key);
  });
}

function onTerminalImageAttachResult(msg) {
  const pending = _terminalImageAttachRequests.get(String(msg && msg.requestId || ''));
  if (!pending) return;
  _terminalImageAttachRequests.delete(String(msg.requestId));
  clearTimeout(pending.timer);
  if (msg.ok) {
    // The client-triggered (legacy) attach path already wrote the paste before
    // replying -- mark the write observed so a settle can drain any bytes deferred during
    // the wait, through the shared deliveryPending predicate.
    const s = state.sessions.get(String(msg.id || ''));
    const attachment = s && s._terminalAttachmentDraft && s._terminalAttachmentDraft.attachments
      .find(item => item && item.attachmentId === String(msg.attachmentId || ''));
    if (attachment) attachment._providerWriteObserved = true;
    // In legacy mode the nearest settle is the `finally` of
    // _terminalAttachDraftImageNow, which is reached only AFTER the multi-second
    // acknowledgement wait -- so without this call the deferral window still ends at the
    // acknowledgement, not at the write.
    _terminalSettleAttachmentDeferredInput(String(msg.id || ''), 'attach-result');
    pending.resolve(msg);
  } else pending.reject(Object.assign(new Error(msg.message || msg.code || 'Image attachment failed'), {
    code: msg.code || 'CTM_IMAGE_ATTACH_FAILED',
    status: Number(msg.status || 0),
    attempts: 1,
  }));
}

function _terminalReleaseAttachmentSource(attachment) {
  if (!attachment) return;
  // Removing an attachment (cancel, dismiss, submit-guard discard, session
  // teardown) removes its retained evidence. The reservation owns no timer and no network of
  // its own -- the upload controller it registered is aborted by the same caller.
  if (typeof attachment._uploadRelease === 'function') attachment._uploadRelease();
  delete attachment._uploadRelease;
  delete attachment._uploadReservation;
  if (attachment._localPreviewUrl) {
    try { URL.revokeObjectURL(attachment._localPreviewUrl); } catch {}
  }
  delete attachment._localPreviewUrl;
  delete attachment._blob;
  delete attachment._uploadIndex;
  delete attachment._uploadAbortController;
}

