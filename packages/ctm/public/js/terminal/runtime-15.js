'use strict';

function _resumeMetricDetails(s, rs, signals, unlockSource) {
  const sessionId = _resumeClientSessionId(s);
  const row = _activationPaintTelemetry.get(sessionId) || s?._activationMetricDimensions || {};
  return {
    l0Outcome: row.l0Outcome || 'unreported',
    switchPath: row.switchPath || 'unreported',
    hotRejectReason: row.hotRejectReason || 'unreported',
    cold: typeof row.cold === 'boolean' ? row.cold : !!row.deferred,
    // STREAMING is also the first-rendered-frame unlock for an idle resume.
    // Only provider work evidence distinguishes a resumed turn from an idle composer.
    busyOnArrival: signals?.providerWorking === true,
    unlockSource: unlockSource || rs?.unlockSource || 'unreported',
    awaitingUserMs: Math.max(0, Number(signals?.resume?.awaitingUserMs || 0)),
  };
}

function _observeResumeInputEdges(s, rs, signals) {
  if (!_inputMetricV2Enabled() || !s || !rs) return false;
  const sessionId = _resumeClientSessionId(s);
  if (!sessionId) return false;
  const t0 = _activationClickTimestamps.get(sessionId);
  if (!Number.isFinite(t0)) return false;
  let reported = false;
  if (rs.promptInputEnabled === true && s._resumePromptMetricT0 !== t0) {
    s._resumePromptMetricT0 = t0;
    _reportResumeBeacon(
      'ctm_resume_time_to_prompt',
      sessionId,
      t0,
      _resumeMetricDetails(s, rs, signals, 'prompt'),
    );
    reported = true;
  }
  // The dead resume-attempt
  // lease's derived flag no longer gates this metric. The only fact that ever writes xterm's
  // `disableStdin` is the transport-only ownership predicate (_terminalInputOwnershipForSession
  // -> decideTerminalInput, public/js/terminal/runtime-12.js, runtime-13.js's
  // _syncTerminalInputOwnership); this metric fires on that same edge, with 'transport' as the
  // reused (amended, not a new field) `unlockSource` value.
  const ownership = _terminalInputOwnershipForSession(s, rs);
  if (ownership.rawTerminalInputEnabled === true && s._resumeInputMetricT0 !== t0) {
    s._resumeInputMetricT0 = t0;
    _reportResumeBeacon(
      'ctm_resume_time_to_input',
      sessionId,
      t0,
      _resumeMetricDetails(s, rs, signals, 'transport'),
    );
    reported = true;
  }
  return reported;
}

function standupReconcileSnapshotWithActiveSessions(data) {
  const raw = data || {};
  const rawSessions = Array.isArray(raw.sessions) && raw.sessions.length
    ? raw.sessions
    : (raw.lanes || []).flatMap(lane => lane.sessions || []);
  // The standup card status is the server verdict; no client overlay re-lanes it.
  const sessions = rawSessions.map((card) => ({ ...(card || {}) }));
  const lanes = standupLaneShells(raw.lanes);
  const laneById = new Map(lanes.map(lane => [lane.id, lane]));
  for (const card of sessions) {
    const laneId = card.lane && laneById.has(card.lane) ? card.lane : 'continue_later';
    laneById.get(laneId).sessions.push(card);
  }

  const counts = { total: sessions.length };
  for (const lane of lanes) {
    lane.count = lane.sessions.length;
    counts[lane.id] = lane.sessions.length;
  }

  return {
    ...raw,
    counts,
    lanes,
    sessions,
  };
}

function standupCloneFullSnapshot(data) {
  if (!data || typeof data !== 'object') return null;
  const sessions = Array.isArray(data.sessions) && data.sessions.length
    ? data.sessions
    : (data.lanes || []).flatMap(lane => lane.sessions || []);
  return {
    ...data,
    sessions: sessions.map(session => ({ ...session })),
    lanes: Array.isArray(data.lanes) ? data.lanes.map(lane => ({ ...lane, sessions: [] })) : [],
    incremental: false,
    unchanged: false,
  };
}

function standupPersistDashboardSnapshot(data) {
  try {
    // Never let a boot-window partial (restore in progress) or otherwise-stale
    // snapshot overwrite the cached good one — a small partial snapshot must not be
    // reloaded ahead of the real, complete state.
    if (data?.restore?.inProgress || data?.stale) return;
    const snapshot = standupCloneFullSnapshot(data);
    if (!snapshot || !Array.isArray(snapshot.sessions)) return;
    localStorage.setItem(STANDUP_DASHBOARD_CACHE_KEY, JSON.stringify({
      updatedAt: Date.now(),
      revision: snapshot.revision || state.standup.revision || '',
      snapshot,
    }));
  } catch {}
}

function _scheduleStateSyncTerminalPaintObservation(s) {
  if (!s || s._stateSyncPaintObservationRaf) return;
  s._stateSyncPaintObservationRaf = true;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    s._stateSyncPaintObservationRaf = false;
    let recorded = false;
    try {
      if (!s.term || document.visibilityState !== 'visible') return;
      if (s._id && state.activeTab !== s._id && !isSessionVisibleInSplit(s._id)) return;
      _recordTerminalPaintSettled(s);
      // v2 frame writes bypass the render ledger (no _terminalRenderStartWrite/FinishWrite job
      // pairing), so ledger.paintSettledAt is never stamped for them and the ledger-driven
      // 'paintPending' blocker in _terminalViewReadyBlockers (runtime-02.js) never clears on its
      // own. This paint observation IS the settle signal a state-sync-only session gets -- stamp
      // the same field _scheduleTerminalRenderSettled stamps for a ledger-tracked write, or the
      // content-changed demotion above (_markTerminalOutputMutation → paint-settling) is never
      // promoted back to ready (view.phase stuck on paintPending while every other blocker is
      // clear -- see idle-stale-frame-heal.spec.js).
      const ledger = _terminalRenderLedger(s);
      if (ledger) ledger.paintSettledAt = Date.now();
      _maybeMarkTerminalViewReady(s, 'state-sync-paint-settled');
      recorded = true;
    } finally {
      if (!recorded) s._terminalPaintSpanStartedAt = 0;
    }
  }));
}

function _scheduleTerminalRenderSettled(s) {
  if (!s || s._renderSettledRaf) return;
  const scheduledScrollSeq = s.writer ? Number(s.writer._scrollSeq || 0) : 0;
  s._renderSettledRaf = true;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    s._renderSettledRaf = false;
    if (!s || !s.term) return;
    if (!_terminalRenderCheckFullyRendered(s, 'settle-verify')) return;
    if (s._id && state.activeTab !== s._id && !isSessionVisibleInSplit(s._id)) return;
    if (_codexNativeComposerLayoutHoldActive(s)) {
      _scheduleCodexNativeComposerMaintenance(s, 'paint-settled-active-input');
      const ledger = _terminalRenderLedger(s);
      if (ledger) ledger.paintSettledAt = Date.now();
      _recordTerminalPaintSettled(s);
      _maybeMarkTerminalViewReady(s, 'paint-settled-active-input');
      return;
    }
    if (_terminalInputDisplayHoldActive(s)) {
      const ledger = _terminalRenderLedger(s);
      if (ledger) ledger.paintSettledAt = Date.now();
      _recordTerminalPaintSettled(s);
      _maybeMarkTerminalViewReady(s, 'paint-settled-active-input');
      return;
    }
    if (_deferTerminalMutationForRenderController(s, 'paint-settled', () => {
      _scheduleTerminalRenderSettled(s);
    }, { key: 'paint-settled:' + (s._id || '') })) {
      const ledger = _terminalRenderLedger(s);
      if (ledger) ledger.paintSettledAt = Date.now();
      _maybeMarkTerminalViewReady(s, 'paint-settled-native-composer');
      return;
    }
    try { _clearStaleTerminalScrollLock(s); } catch {}
    const scrollChangedAfterSettle = s.writer && Number(s.writer._scrollSeq || 0) !== scheduledScrollSeq;
    if (!s.writer || (_shouldTerminalAutoFollow(s) && (!scrollChangedAfterSettle || _isAtTerminalFollowBottom(s)))) {
      try { _maybeEnsureScrolledToBottom(s, 'paint-settled'); } catch {}
    }
    _paintSettledScopedRepaint(s);
    try { _alignXtermHelperTextareaToViewport(s); } catch {}
    const ledger = _terminalRenderLedger(s);
    if (ledger) ledger.paintSettledAt = Date.now();
    _recordTerminalPaintSettled(s);
    _maybeMarkTerminalViewReady(s, 'paint-settled');
  }));
}

function _flowControlClientEnabled() {
  return typeof window === 'undefined' || window.CTM_DISABLE_FLOW_CONTROL !== true;
}

function _emitFlow(s, action, reason) {
  if (!s || !s._id) return;
  if (action === 'pause' && s._flowPaused) return;
  if (action === 'resume' && !s._flowPaused) return;
  s._flowPaused = (action === 'pause');
  s._flowGen = (Number(s._flowGen) || 0) + 1;
  try { send({ type: 'flow', id: s._id, action, reason: String(reason || ''), gen: s._flowGen }); } catch {}
}

function _maybeEmitFlowControl(s) {
  if (!s || !_flowControlClientEnabled() || !window.FlowControlPolicy) return;
  const visible = state.activeTab === s._id || isSessionVisibleInSplit(s._id);
  if (!visible || s._viewerRole === 'secondary') {
    if (s._flowPaused) _emitFlow(s, 'resume', 'not-visible');
    return;
  }
  const interactiveRecent = _terminalRecentInputAgeMs(s) <= TERMINAL_INTERACTIVE_CHUNK_INPUT_WINDOW_MS;
  const decision = window.FlowControlPolicy.decide({
    pendingBytes: Number(s._flowPendingBytes) || 0,
    seedPendingBytes: Number(s._flowSeedPendingBytes) || 0,
    seedExempt: _flowSeedExemptEnabled(),
    paused: !!s._flowPaused,
    interactiveRecent,
  });
  if (decision === 'pause') _emitFlow(s, 'pause', 'hi-watermark');
  else if (decision === 'resume') _emitFlow(s, 'resume', 'lo-watermark');
}

function _flowSourceIsSeed(source) {
  return /(?:snapshot|restore|secondary-push)/.test(String(source || ''));
}

function _flowNoteReceived(s, n, source) {
  if (!s || !(n > 0) || !_flowControlClientEnabled()) return;
  const accounting = window.FlowControlPolicy.pendingByteAccounting({
    livePendingBytes: Number(s._flowPendingBytes) || 0,
    seedPendingBytes: Number(s._flowSeedPendingBytes) || 0,
    incomingBytes: n,
    source: _flowSourceIsSeed(source) ? 'seed' : 'live',
    seedExempt: _flowSeedExemptEnabled(),
  });
  s._flowPendingBytes = accounting.livePendingBytes;
  s._flowSeedPendingBytes = accounting.seedPendingBytes;
  _maybeEmitFlowControl(s);
}

function _flowNoteApplied(s, n, source) {
  if (!s || !_flowControlClientEnabled()) return;
  if (n > 0 && _flowSeedExemptEnabled() && _flowSourceIsSeed(source)) {
    s._flowSeedPendingBytes = Math.max(0, (Number(s._flowSeedPendingBytes) || 0) - n);
  } else if (n > 0) {
    s._flowPendingBytes = Math.max(0, (Number(s._flowPendingBytes) || 0) - n);
  }
  _maybeEmitFlowControl(s);
}

function _flowResyncDrained(s) {
  if (!s || !_flowControlClientEnabled()) return;
  const queued = s.writer && s.writer.queue ? s.writer.queue.length : 0;
  if (queued > 0) return;
  s._flowPendingBytes = 0;
  s._flowSeedPendingBytes = 0;
  if (s._flowPaused) _maybeEmitFlowControl(s);
}

function _flowReset(s, reason) {
  if (!s) return;
  s._flowPendingBytes = 0;
  s._flowSeedPendingBytes = 0;
  if (s._flowPaused) _emitFlow(s, 'resume', reason || 'reset');
}

// A destructive write can drop the whole buffer (buffer.length -> exactly
// `rows`, scrollback gone), and it cannot always be attributed to a specific write. This
// is the SOLE funnel every RIS/ESC[3J write to a live terminal passes through (terminal-write-lint
// enforces it), so it is the one place that can truthfully answer "did THIS write drop the buffer,
// and by how much" without guessing at the many call sites upstream. Rate-limited to one beacon per
// session per 5s so a run of destructive writes (e.g. a retrying bootstrap) doesn't spam client-diag.
const TERMINAL_BUFFER_LENGTH_DROP_DIAG_THROTTLE_MS = 5000;

function _terminalWriteIsDestructive(data) {
  const payload = String(data || '');
  return payload.includes('\x1bc') || payload.includes('\x1b[3J');
}

// Which destructive-write `source` strings carry their OWN fresh identity and must NOT have
// `_noteTerminalBufferLengthDrop` null `s._archiveRow0` out from under them. `reason` below
// is the exact `source` string `_terminalRawWriteTracked`'s caller already threads through,
// so no extra session field is needed.
// Decision table:
//   'attach'             -- onSnapshot (public/index.html) sets s._archiveRow0 from THIS
//                            SAME snapshot response's own archiveRow0 field BEFORE the write
//                            below runs; nulling here would immediately undo what was just
//                            established in the same response.
//   'terminal-bootstrap'  -- a mode:'base' bootstrap write
//                            (public/index.html _handleTerminalBootstrapResult)
//                            sets s._archiveRow0 from THIS SAME terminal-bootstrap-result's own
//                            archiveRow0 field (worker-computed, lib/headless-term-service.js)
//                            BEFORE the write below runs -- the exact same precede-the-write
//                            shape as 'attach'. A cold terminal-bootstrap never sends a
//                            follow-up attach, so the bootstrap carries its own identity
//                            directly instead of relying on one.
// Every other source (reflow, clean-snapshot, secondary-push, reconcile, codex-*,
// restart-banner, etc.) carries no identity of its own -- a real length drop under one of
// those means the identity genuinely is stale and must be refused until the next attach.
const TERMINAL_WRITE_SOURCES_CARRYING_IDENTITY = new Set(['attach', 'terminal-bootstrap']);

function _noteTerminalBufferLengthDrop(s, bufferLengthBefore, reason) {
  try {
    if (!s || !s.term) return;
    const buf = s.term.buffer && s.term.buffer.active;
    if (!buf) return;
    const to = Number(buf.length) || 0;
    const from = Number(bufferLengthBefore) || 0;
    if (to >= from) return;
    // A real buffer wipe invalidates the client identity
    // seam anchor -- it has no meaning until the next attach snapshot re-establishes it.
    // The LOCATED exact seam (controller._seamExactRow0) was found against the
    // OLD estimate/buffer, so it must be invalidated in lockstep -- never left stale.
    if (!TERMINAL_WRITE_SOURCES_CARRYING_IDENTITY.has(String(reason || ''))) {
      s._archiveRow0 = null;
      try { window.TerminalHistoryIdentity && window.TerminalHistoryIdentity.invalidateSeamExact(s._id || s.id); } catch { /* expected: best-effort seam-cache invalidation */ }
    }
    if (state.ws?.readyState !== 1) return; // "connected" — mirrors send()'s own gate
    const now = Date.now();
    const last = Number(s._bufferLengthDropDiagAt) || 0;
    if (last && now - last < TERMINAL_BUFFER_LENGTH_DROP_DIAG_THROTTLE_MS) return;
    s._bufferLengthDropDiagAt = now;
    send({
      type: 'client-diag',
      id: s._id,
      event: 'buffer-length-drop',
      details: {
        from,
        to,
        reason: String(reason || ''),
        seq: Number(s._terminalBootstrapBaseSeq || s._stateSyncBaseline?.seq || 0) || 0,
        socketGeneration: Number(state._socketGeneration || 0),
      },
    });
  } catch (_) { /* expected: diagnostic beacon is best-effort */ }
}

function _terminalRawWriteTracked(s, data, source) {
  return new Promise((resolve) => {
    if (!s || !s.term) { resolve('canceled'); return; }
    if (!s.writer) { resolve('canceled'); return; }
    const isDestructiveWrite = _terminalWriteIsDestructive(data);
    let bufferLengthBeforeWrite = 0;
    if (isDestructiveWrite) {
      try { bufferLengthBeforeWrite = Number(s.term.buffer?.active?.length) || 0; } catch { bufferLengthBeforeWrite = 0; }
    }
    const writeGeneration = Math.max(1, Number(s.writer._writeGeneration || 0));
    s.writer._writeGeneration = writeGeneration;
    const controller = s.terminalRenderController || null;
    let renderSeq = 0;
    let job = null;
    let started = false;
    let finished = false;
    let timer = null;
    let settleMutation = null;
    const releaseMutation = () => {
      const release = settleMutation;
      settleMutation = null;
      if (release) release();
    };
    const finish = (status) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (job) _terminalRenderFinishWrite(s, job, status || 'complete');
      const applied = window.TerminalWriteOutcome.statusApplies(
        status,
        writeGeneration,
        s.writer._writeGeneration,
      );
      if (controller && started) {
        controller.pendingWrites = Math.max(0, Number(controller.pendingWrites || 0) - 1);
        controller.lastWriteSource = source || 'terminal-write';
        controller.lastWriteStatus = status || 'complete';
        controller.lastWriteAt = Date.now();
        if (controller.pendingWrites === 0) {
          controller.currentWriteSource = '';
          controller.lastSettledAt = Date.now();
        }
        if (applied) controller.noteMutationApplied(source || 'terminal-write', renderSeq);
      }
      if (applied) {
        const current = state.sessions.get(s._id) || s;
        current._cacheTerminalAttachmentComposerSnapshot?.();
        current._reconcileTerminalAttachmentState?.();
      }
      if (applied && isDestructiveWrite) _noteTerminalBufferLengthDrop(s, bufferLengthBeforeWrite, source);
      if (started) _terminalPresentationIntegration.noteParsed(s);
      if (started && status === 'timeout') {
        // The raw-projection-unavailable heal stays
        // deleted. The terminal-write-timeout keyframe request is
        // restored -- the client abandoned writes of generation N and needs the authoritative
        // viewport back, a fact only the client knows, not an inference about the server.
        window.TerminalWriteOutcome.applyTimeout(
          s,
          source,
          writeGeneration,
          (id, opts) => _requestStateSyncKeyframe(id, opts),
          () => {},
        );
      }
      if (applied) {
        // Flow control: only parser-confirmed bytes release producer credit.
        _flowNoteApplied(s, String(data || '').length, source);
        if (!controller || controller.pendingWrites === 0) _flowResyncDrained(s);
      }
      resolve(status || 'complete');
    };
    const write = () => new Promise((completeMutation) => {
      settleMutation = completeMutation;
      if (finished) { releaseMutation(); return; }
      started = true;
      renderSeq = controller ? controller.noteProviderOutput(data, source) : 0;
      if (controller) {
        controller.pendingWrites = Math.max(0, Number(controller.pendingWrites || 0)) + 1;
        controller.currentWriteSource = source || 'terminal-write';
      }
      job = _terminalRenderStartWrite(s, data, source);
      _markTerminalProgrammaticScroll(s, 'terminal-write:' + (source || 'unknown'), 500);
      _requestTerminalPaintNudge(s, source, data);
      window.TerminalProjectionWriter.write(s.term, data, () => {
        if (finished) { releaseMutation(); return; }
        _trackTerminalSyncModeAfterWrite(s, data, source);
        _maybeForceCodexComposerReflowNudge(s);
        finish('complete');
        releaseMutation();
      });
    });
    try {
      // Arm the deadline BEFORE scheduling, not inside write() -- a mutation that stays
      // {queued:true} behind a frame owner never reaches write() at all, so a timer armed only
      // inside write() never fires for it. Arming here covers both the queued-never-executed
      // case and the executed-but-hung case with the same deadline.
      timer = setTimeout(() => {
        finish('timeout');
        releaseMutation();
      }, TERMINAL_WRITE_TIMEOUT_MS);
      if (controller && typeof controller.scheduleTerminalMutation === 'function') {
        const outcome = controller.scheduleTerminalMutation(
          source || 'terminal-write',
          write,
          {
            async: true,
            onDrop: () => { finish('canceled'); releaseMutation(); },
            onError: () => { finish('canceled'); releaseMutation(); },
          },
        );
        if (!outcome?.executed && !outcome?.queued) finish('canceled');
      } else {
        void write().catch(() => { finish('canceled'); releaseMutation(); });
      }
    } catch (_) {
      finish('canceled');
    }
  });
}

window.TerminalProjectionWriteAdapter = Object.freeze({
  apply: _terminalRawWriteTracked,
});

function _terminalWriteTrackedAsync(s, data, source) {
  if (!s || !s.term) return Promise.resolve('canceled');
  if (!String(data || '')) return Promise.resolve('empty');
  if (s._stateSyncFrameContentV2 === true && _codexSyntheticMaintenanceBlocked(
    s,
    source || 'terminal-write',
    '_stateSyncV2TerminalWriteBlockedReason',
  )) return Promise.resolve('content-v2-authority');
  return _terminalRawWriteTracked(s, data, source || 'terminal-write');
}

function _terminalWriteTracked(s, data, source, onDone) {
  _terminalWriteTrackedAsync(s, data, source).then((status) => {
    if (onDone) onDone(status);
  });
}

function _terminalRenderStateSnapshot(id) {
  const s = state.sessions.get(id || state.activeTab);
  if (!s) return null;
  const ledger = _terminalRenderLedger(s);
  const writer = s.writer || {};
  let viewportY = 0;
  let baseY = 0;
  let bufferLength = 0;
  let followTarget = 0;
  try {
    const buf = s.term && s.term.buffer && s.term.buffer.active;
    if (buf) {
      viewportY = Number(buf.viewportY || 0);
      baseY = Number(buf.baseY || 0);
      bufferLength = Number(buf.length || 0);
      followTarget = _terminalFollowViewportTarget(s);
    }
  } catch {}
  return {
    fullyRendered: !!ledger.fullyRendered,
    expectedChars: ledger.expectedChars,
    renderedChars: ledger.renderedChars,
    expectedSum: ledger.expectedSum >>> 0,
    renderedSum: ledger.renderedSum >>> 0,
    pendingChars: ledger.pendingChars,
    pendingWriteCount: ledger.pendingWriteCount,
    queuedChars: writer.queue ? writer.queue.length : 0,
    scheduled: !!writer.scheduled,
    chunking: !!writer._chunking,
    queueTruncated: !!writer._queueTruncated,
    snapshotPending: !!s._snapshotPending,
    interimPending: !!s._snapshotInterimPendingAt,
    restorePlaceholder: !!s._restorePlaceholderActive,
    restoreStartupNotice: !!s._restoreStartupNoticeActive,
    needsAuthoritativeSnapshot: !!(s._needsAuthoritativeSnapshot || s._serverDroppedOutput),
    lastReason: ledger.lastReason,
    lastBlocking: ledger.lastBlocking,
    fullyRenderedAt: ledger.fullyRenderedAt || 0,
    lastDirtyAt: ledger.lastDirtyAt || 0,
    lastExpectedAt: ledger.lastExpectedAt || 0,
    lastWriteDoneAt: ledger.lastWriteDoneAt || 0,
    paintSettledAt: ledger.paintSettledAt || 0,
    timedOutWrites: ledger.timedOutWrites,
    canceledChars: ledger.canceledChars,
    canceledSum: ledger.canceledSum || 0,
    controller: _terminalRenderControllerSnapshot(s),
    renderHealthLastGoodAt: s._terminalLastGoodRender?.at || 0,
    renderHealthLastGoodReason: s._terminalLastGoodRender?.reason || '',
    renderHealthLastSkipReason: s._snapshotSkippedRenderHealthReason || '',
    renderHealthLastRollbackReason: s._snapshotRollbackRenderHealthReason || '',
    scrollSeq: writer._scrollSeq || 0,
    userScrollLocked: !!writer._userScrollLocked,
    autoFollow: _shouldTerminalAutoFollow(s),
    programmaticScrollActive: _terminalProgrammaticScrollActive(s),
    userScrollInteractionActive: _terminalUserScrollInteractionActive(s),
    viewportY,
    baseY,
    followTarget,
    bufferLength,
  };
}

// A custom parser handler that throws would otherwise propagate out of xterm's parser loop
// and leave later bytes unparsed (the same dead-ack shape a throwing write callback causes).
// guardParserHandler catches it, reports it, and returns false so xterm's own fallback
// handling for that sequence still runs.
function guardParserHandler(s, kind, fn) {
  return function () {
    try {
      return fn.apply(this, arguments);
    } catch (error) {
      window.ClientErrors?.report?.('terminal-parser-handler', error, { kind });
      send({
        type: 'client-diag',
        id: (s && s._id) || '',
        event: 'terminal-parser-handler-threw',
        details: { kind, message: String(error?.message || '').slice(0, 120) },
      });
      return false;
    }
  };
}

// Where each ESC[I / ESC[O came from. A mark is placed synchronously just before xterm emits the report
// (our ?h CSI handler runs before the built-in one; a document capture-phase focus/blur listener runs
// before xterm's own textarea listener), consumed by _shouldDropTerminalDeviceReply in the same stack, and
// expires in a microtask so it can never be carried to a later, unrelated report.
let _focusReportDomMark = null;            // { trigger: 'dom-focus'|'dom-blur', target: HTMLElement } | null
let _focusReportDomListenerInstalled = false;
const FOCUS_REPORT_TALLY_IDLE_MS = 2000;   // Flush 2 s after the last focus report (≥ the 1 s server throttle)

function _expireFocusReportMark(read, clear, mark) {
  queueMicrotask(() => { if (read() === mark) clear(); });
}

function _installFocusReportDomListener() {
  if (_focusReportDomListenerInstalled || typeof document === 'undefined') return;
  _focusReportDomListenerInstalled = true;
  const onFocusChange = (event) => {
    const t = event.target;
    if (!t || !t.classList || !t.classList.contains('xterm-helper-textarea')) return;
    const mark = { trigger: event.type === 'focus' ? 'dom-focus' : 'dom-blur', target: t };
    _focusReportDomMark = mark;
    _expireFocusReportMark(() => _focusReportDomMark, () => { _focusReportDomMark = null; }, mark);
  };
  document.addEventListener('focus', onFocusChange, true);
  document.addEventListener('blur', onFocusChange, true);
}

function _paramsEnableFocusReporting(params) {
  // xterm passes (number | number[])[]; ?1004h may be combined, e.g. CSI ?25;1004h.
  return Array.from(params || []).some((p) => p === 1004 || (Array.isArray(p) && p[0] === 1004));
}

function _takeFocusReportTrigger(s) {
  if (s && s._focusReportDecsetMark) { s._focusReportDecsetMark = null; return 'decset-1004'; }
  const dom = _focusReportDomMark;
  if (dom && s && s.term && dom.target === s.term.textarea) { _focusReportDomMark = null; return dom.trigger; }
  return 'unknown';
}

function _installTerminalRestoreParserGuards(s) {
  if (!s || !s.term || s._terminalRestoreParserGuardsInstalled) return;
  const parser = s.term.parser;
  if (!parser ||
      typeof parser.registerOscHandler !== 'function' ||
      typeof parser.registerCsiHandler !== 'function' ||
      typeof parser.registerEscHandler !== 'function') return;
  const disposables = [];
  const consumeDeviceQuery = (kind) => {
    s._terminalRestoreParserGuardHits = Number(s._terminalRestoreParserGuardHits || 0) + 1;
    send({
      type: 'client-diag',
      id: s._id,
      event: 'device-query-consumed',
      details: { kind: String(kind || 'unknown').slice(0, 32), source: 'terminal-parser' },
    });
    return true;
  };
  const hasOscQuery = data => String(data || '').split(';').includes('?');
  try {
    [10, 11, 12].forEach((ident) => {
      disposables.push(parser.registerOscHandler(ident, guardParserHandler(s, `osc-${ident}`, data => (
        hasOscQuery(data) && consumeDeviceQuery(`osc-${ident}`)
      ))));
    });
    // Ignore OSC 8 hyperlinks (always consume): xterm gives a link cell an implied underline, so
    // Codex's per-character URL links would render as a permanent underline. URLs stay clickable
    // through the CTM URL link provider (js/terminal-url-links.js). Matches the server mirror (headless-term-service).
    disposables.push(parser.registerOscHandler(8, guardParserHandler(s, 'osc-8', () => true)));
    [4, 5, 52].forEach((ident) => {
      disposables.push(parser.registerOscHandler(ident, guardParserHandler(s, `osc-${ident}`, data => (
        hasOscQuery(data) && consumeDeviceQuery(`osc-${ident}`)
      ))));
    });
    [
      [{ final: 'n' }, 'dsr'],
      [{ prefix: '?', final: 'n' }, 'dec-dsr'],
      [{ final: 'c' }, 'da1'],
      [{ prefix: '?', final: 'c' }, 'da1'],
      [{ prefix: '>', final: 'c' }, 'da2'],
      [{ prefix: '=', final: 'c' }, 'da3'],
      [{ prefix: '>', final: 'q' }, 'xtversion'],
      [{ prefix: '?', intermediates: '$', final: 'p' }, 'decrqm'],
      [{ final: 't' }, 'window-op'],
      [{ prefix: '?', final: 'u' }, 'kitty-kbd'],
      [{ intermediates: '*', final: 'y' }, 'decrqcra'],
    ].forEach(([csiId, kind]) => {
      disposables.push(parser.registerCsiHandler(csiId, guardParserHandler(s, kind, (params) => {
        if (kind === 'window-op') {
          const operation = Number(Array.isArray(params) ? params[0] : NaN);
          if (operation < 11 || operation > 21) return false;
        }
        return consumeDeviceQuery(kind);
      })));
    });
    _installFocusReportDomListener();
    disposables.push(parser.registerCsiHandler({ prefix: '?', final: 'h' }, guardParserHandler(s, 'decset-focus-mark', (params) => {
      if (_paramsEnableFocusReporting(params)) {
        const mark = { trigger: 'decset-1004' };
        s._focusReportDecsetMark = mark;
        _expireFocusReportMark(() => s._focusReportDecsetMark, () => { s._focusReportDecsetMark = null; }, mark);
      }
      return false;   // always fall through: xterm's built-in DECSET must still apply
    })));
    if (typeof parser.registerDcsHandler === 'function') {
      disposables.push(parser.registerDcsHandler({ intermediates: '$', final: 'q' }, guardParserHandler(s, 'decrqss', () => consumeDeviceQuery('decrqss'))));
      disposables.push(parser.registerDcsHandler({ intermediates: '+', final: 'q' }, guardParserHandler(s, 'xtgettcap', () => consumeDeviceQuery('xtgettcap'))));
    }
    disposables.push(parser.registerEscHandler({ final: 'Z' }, guardParserHandler(s, 'da1', () => consumeDeviceQuery('da1'))));
    disposables.push(parser.registerEscHandler({ final: 'c' }, guardParserHandler(s, 'terminal-ris', () => {
      // xterm 6 replaces its BufferSet on RIS without disposing marker handles
      // retained by application code. Dispose CTM's generation explicitly, then
      // return false so xterm's built-in RIS handler still performs the reset.
      _invalidatePromptAnchorsForReset(s, 'terminal-ris');
      return false;
    })));
    s._terminalRestoreParserGuardsInstalled = true;
    s._terminalRestoreParserGuardDisposables = disposables;
  } catch (_) {
    try { disposables.forEach(d => d && d.dispose && d.dispose()); } catch {}
  }
}

function _shouldDropTerminalDeviceReply(s, data, source) {
  const classification = window.CTMTerminalQueryProtocol &&
    window.CTMTerminalQueryProtocol.classifyHostBoundReply(data);
  if (!classification) return false;
  if (s) {
    s._suppressedTerminalGeneratedInputAt = Date.now();
    s._suppressedTerminalGeneratedInputKind = classification.kind;
  }
  const resumeState = _resumeStateForSession(s);
  if (s && s._id) {
    const resolvedSource = source || (resumeState && resumeState.inputEnabled === false ? 'resume-queue' : 'onData');
    const details = { kind: classification.kind, source: resolvedSource, len: String(data || '').length };
    if (classification.kind === 'focus') {
      details.trigger = _takeFocusReportTrigger(s);
      _tallyFocusReport(s, resolvedSource, details.trigger);
    }
    send({ type: 'client-diag', id: s._id, event: 'device-reply-dropped', details });
  }
  return true;
}

function _stripLeakedTerminalRestoreArtifacts(data) {
  const raw = String(data || '');
  if (!raw) return raw;
  const protocol = window.CTMTerminalQueryProtocol;
  return protocol ? protocol.stripLeakedTerminalGeneratedColorReplies(raw) : raw;
}

function _terminalQueueOutputForLater(s, data) {
  if (!s || !s.writer) return;
  s.writer.queue += String(data || '');
  // The hidden-hot apply branch (queued output applied to a hidden-but-still-
  // declared tab) is deleted -- _lastDeclaredView only ever holds active + split ids, so a tab
  // that is neither was never in it (dead by construction). A hidden tab's queue just
  // bounds itself here and is replaced by the keyframe it gets on regaining view.
  if (s.writer.queue.length > 262144) {
    s.writer.queue = s.writer.queue.slice(-131072);
    s.writer._queueTruncated = true;
  }
}

function _beginTerminalFlushBatchLayout(s, reason) {
  if (!s || !_streamChromeCoalesceEnabled()) return null;
  const layout = s._terminalFlushBatchLayout || {
    depth: 0,
    raf: 0,
    align: false,
    follow: false,
    reason: '',
  };
  s._terminalFlushBatchLayout = layout;
  layout.depth += 1;
  layout.reason = reason || layout.reason || 'terminal-write';
  return layout;
}

function _queueTerminalFlushBatchLayout(s, reason, opts) {
  if (!s || !_streamChromeCoalesceEnabled()) return false;
  opts = opts || {};
  const layout = s._terminalFlushBatchLayout || {
    depth: 0,
    raf: 0,
    align: false,
    follow: false,
    reason: '',
  };
  s._terminalFlushBatchLayout = layout;
  layout.align = true;
  layout.follow = layout.follow || opts.follow === true;
  layout.reason = reason || layout.reason || 'terminal-write';
  if (layout.depth > 0 || layout.raf) return true;
  layout.raf = requestAnimationFrame(() => {
    layout.raf = 0;
    if (layout.depth > 0) return;
    const follow = layout.follow;
    const batch = {
      reason: layout.reason || 'terminal-write',
    };
    layout.align = false;
    layout.follow = false;
    layout.reason = '';
    if (follow) {
      _ensureScrolledToBottom(s, { flushBatch: true, layout: batch });
    } else {
      _alignXtermHelperTextareaToViewport(s);
    }
    _scheduleCodexTerminalAffordanceUpdate(s, batch.reason);
  });
  return true;
}

function _settleTerminalFlushBatchLayout(s, reason) {
  if (!_streamChromeCoalesceEnabled()) return false;
  const layout = s && s._terminalFlushBatchLayout;
  if (!layout) return false;
  layout.depth = Math.max(0, Number(layout.depth || 0) - 1);
  return _queueTerminalFlushBatchLayout(s, reason || layout.reason || 'terminal-write-settled');
}

function _terminalRecentInputAgeMs(s) {
  const last = _latestTerminalInputAt(s);
  if (!last) return Infinity;
  return Math.max(0, Date.now() - last);
}

function _terminalClassifyChunkPayload(s, data, source) {
  const agentType = _clientAgentTypeForSession(s);
  const raw = String(data || '');
  const src = String(source || '');
  if (!raw || (agentType !== 'codex' && agentType !== 'claude')) {
    return { agentType, hasPayload: !!raw, interactivePayload: false };
  }
  if (agentType === 'codex') {
    return {
      agentType,
      hasPayload: true,
      interactivePayload: src === 'codex-native-skill-redraw' || _isCodexRedraw(raw),
    };
  }
  return {
    agentType,
    hasPayload: true,
    interactivePayload: _isClaudeInteractiveTuiFrame(s, raw) ||
      raw.includes('\x1b[?2026h') ||
      /\x1b\[[0-9;?]*[HJfK]/.test(raw),
  };
}

function _terminalUsesInteractiveChunkBudget(s, data, source, payloadClassification) {
  if (!s || !s.term) return false;
  const classification = payloadClassification || null;
  const agentType = classification ? classification.agentType : _clientAgentTypeForSession(s);
  if (agentType !== 'codex' && agentType !== 'claude') return false;
  if (_terminalRecentInputAgeMs(s) > TERMINAL_INTERACTIVE_CHUNK_INPUT_WINDOW_MS) return false;

  if (classification) {
    if (!classification.hasPayload) return false;
    if (agentType === 'codex') {
      const composerActive = _terminalInputDraftHasContent(s) ||
        _codexNativeComposerPredictedActive(s) ||
        Date.now() < Number(s._codexNativeVisiblePromptPrimeUntil || 0);
      return composerActive || classification.interactivePayload;
    }
    return classification.interactivePayload;
  }

  const raw = String(data || '');
  if (!raw) return false;
  const src = String(source || '');

  if (agentType === 'codex') {
    const composerActive = _terminalInputDraftHasContent(s) ||
      _codexNativeComposerPredictedActive(s) ||
      Date.now() < Number(s._codexNativeVisiblePromptPrimeUntil || 0);
    return composerActive ||
      src === 'codex-native-skill-redraw' ||
      _isCodexRedraw(raw);
  }

  return _isClaudeInteractiveTuiFrame(s, raw) ||
    raw.includes('\x1b[?2026h') ||
    /\x1b\[[0-9;?]*[HJfK]/.test(raw);
}

function _terminalChunkSizeForWrite(s, data, source, payloadClassification) {
  return _terminalUsesInteractiveChunkBudget(s, data, source, payloadClassification)
    ? TERMINAL_INTERACTIVE_CHUNK_SIZE
    : TERMINAL_BULK_CHUNK_SIZE;
}

function _chunkAllActivationWritesEnabled() {
  return true;
}

function _terminalHasCompleteSynchronizedFrame(data) {
  const raw = String(data || '');
  const start = raw.lastIndexOf(TERMINAL_SYNC_FRAME_START);
  return start >= 0 && raw.indexOf(TERMINAL_SYNC_FRAME_END, start) >= 0;
}

function _terminalCoalesceInteractiveSynchronizedFrames(s, data, source) {
  void s;
  void source;
  // Provider TUIs use ordered synchronized frames as a transaction log. An
  // earlier frame can clear stale picker rows or restore the prompt while the
  // later frame updates only status/no-match rows. Dropping "older" complete
  // frames makes the terminal settle into a valid-looking but stale state.
  return String(data || '');
}

function _terminalQueuedReplacementSynchronizedFrame(s, queued, source) {
  void s;
  void queued;
  void source;
  // Replacing queued synchronized output with the latest frame has the same
  // correctness problem as coalescing: row-only picker/status updates depend on
  // preceding frames. Keep queue order intact and let the controller serialize.
  return '';
}

function _terminalChunkEndPreservingSynchronizedFrameMarkers(data, offset, chunkSize) {
  const raw = String(data || '');
  const safeOffset = Math.max(0, Number(offset) || 0);
  const nominalEnd = Math.min(safeOffset + chunkSize, raw.length);
  if (nominalEnd >= raw.length) return nominalEnd;

  // A synchronized frame may span many bounded writes. xterm keeps paint
  // atomic until ?2026l, while chunkedWrite tracks that open depth and avoids
  // interleaving snapshot/queued output. Only keep the marker bytes themselves
  // intact; extending to the closing marker would turn a large TUI redraw back
  // into one event-loop-blocking write.
  const sequences = [TERMINAL_SYNC_FRAME_START, TERMINAL_SYNC_FRAME_END];
  for (const seq of sequences) {
    for (let len = 1; len < seq.length && nominalEnd - len >= safeOffset; len += 1) {
      if (raw.slice(nominalEnd - len, nominalEnd) === seq.slice(0, len)) {
        return nominalEnd - len > safeOffset ? nominalEnd - len : Math.min(safeOffset + seq.length, raw.length);
      }
    }
  }
  return nominalEnd;
}

function _terminalSynchronizedFrameBalanceDelta(data) {
  const raw = String(data || '');
  if (!raw) return 0;
  const count = (seq) => {
    let n = 0;
    let at = raw.indexOf(seq);
    while (at >= 0) {
      n += 1;
      at = raw.indexOf(seq, at + seq.length);
    }
    return n;
  };
  return count(TERMINAL_SYNC_FRAME_START) - count(TERMINAL_SYNC_FRAME_END);
}

function _terminalSynchronizedFrameOpenBalance(data) {
  const raw = String(data || '');
  if (!raw) return 0;
  let balance = 0;
  for (let at = 0; at < raw.length;) {
    const nextStart = raw.indexOf(TERMINAL_SYNC_FRAME_START, at);
    const nextEnd = raw.indexOf(TERMINAL_SYNC_FRAME_END, at);
    if (nextStart < 0 && nextEnd < 0) break;
    if (nextStart >= 0 && (nextEnd < 0 || nextStart < nextEnd)) {
      balance += 1;
      at = nextStart + TERMINAL_SYNC_FRAME_START.length;
    } else {
      balance = Math.max(0, balance - 1);
      at = nextEnd + TERMINAL_SYNC_FRAME_END.length;
    }
  }
  return balance;
}

function _terminalQueueHasOpenSynchronizedFrame(data) {
  const raw = String(data || '');
  if (!raw || raw.indexOf(TERMINAL_SYNC_FRAME_START) < 0) return false;
  return _terminalSynchronizedFrameOpenBalance(raw) > 0;
}

function _terminalShouldHoldOpenSynchronizedQueue(s, batch, source) {
  if (!s || !s.writer || !_terminalQueueHasOpenSynchronizedFrame(batch)) {
    if (s && s.writer) {
      s.writer._syncFrameQueueHeldSince = 0;
      s.writer._syncFrameQueueHeldSource = '';
    }
    return false;
  }
  const heldSince = Number(s.writer._syncFrameQueueHeldSince || 0);
  if (heldSince && Date.now() - heldSince > TERMINAL_SYNC_FRAME_MAX_HOLD_MS) {
    // The open frame never closed within the bounded window — stop holding and
    // let the flush write what we have rather than freezing output indefinitely.
    s.writer._syncFrameQueueHeldSince = 0;
    s.writer._syncFrameQueueHeldSource = '';
    s.writer._syncFrameQueueHoldTimedOutAt = Date.now();
    return false;
  }
  s.writer._syncFrameQueueHeldSince = heldSince || Date.now();
  s.writer._syncFrameQueueHeldSource = source || '';
  _terminalRenderCheckFullyRendered(s, 'sync-frame-queue-held:' + (source || 'output'));
  return true;
}

function _terminalBrowserInputPending() {
  return ctmInputPending({ includeContinuous: true });
}

function _scheduleTerminalWriterQueueFlush(s, sid, source) {
  if (!s || !s.writer) return false;
  const id = sid || s._id || '';
  const flushSource = source || 'output';
  // Only a visible (active or split) terminal flushes; the hidden-apply exception
  // required a non-visible tab in _lastDeclaredView, which cannot exist.
  if (id && state.activeTab !== id && !isSessionVisibleInSplit(id)) return false;
  // Don't schedule a new RAF if a chunked write is still in progress. The
  // current chunk writer will pick up queued bytes when it reaches a safe
  // boundary. If the flag is stale, release it so the queue can drain.
  if (s.writer._chunking) {
    if (s.writer._chunkingStartedAt && Date.now() - s.writer._chunkingStartedAt > 5000) {
      console.warn('[chunking] Force-resetting stuck _chunking for', String(id).slice(0, 8));
      s.writer._chunking = false;
    } else {
      return false;
    }
  }
  if (s.writer.scheduled) return true;
  const scheduledSnapshotGen = Number(s.writer._snapshotGen || 0);
  s.writer.scheduled = true;
  _terminalRenderCheckFullyRendered(s, flushSource + '-scheduled');
  requestAnimationFrame(() => {
    if (!s || !s.writer || Number(s.writer._snapshotGen || 0) !== scheduledSnapshotGen) {
      if (s && s.writer) s.writer.scheduled = false;
      _terminalRenderCheckFullyRendered(s, flushSource + '-superseded');
      return;
    }
    let batch = s.writer.queue;
    _clearStaleTerminalScrollLock(s);
    const follow = _shouldTerminalAutoFollow(s);
    if (_terminalShouldHoldOpenSynchronizedQueue(s, batch, flushSource)) {
      s.writer.scheduled = false;
      if (!s.writer._syncFrameQueueHoldTimer) {
        s.writer._syncFrameQueueHoldTimer = setTimeout(() => {
          s.writer._syncFrameQueueHoldTimer = null;
          if (s.writer && s.writer.queue) {
            _scheduleTerminalWriterQueueFlush(s, id, 'sync-frame-queue-resume');
          }
        }, 25);
      }
      return;
    }
    batch = _stripCodexStaleSubmittedPromptRowsFromFrame(s, batch);
    batch = _codexNativeComposerStyleSemanticPromptBatch(s, batch, flushSource);
    s.writer.queue = '';
    s.writer.scheduled = false;
    if (follow) {
      s.writer.followMode = true;
      const idlePromptRedraw = _isClientCodexIdlePromptRedraw(s, batch);
      chunkedWrite(s, batch, () => {
        _installCodexBusyPromptBelowWorkingMask(s, batch);
        _reconcileCodexStaleSubmittedPromptRowsAfterAppliedOutput(s, id, batch, flushSource + '-written');
        if (_isClientCodexSession(s) && _terminalViewportHasCodexBusyStatus(s)) {
          _scheduleCodexSubmittedPromptRowReconcile(id, flushSource + '-busy-viewport', { delayMs: 90 });
        }
        if (_isCodexRedraw(batch) && _codexNativeComposerInputActive(s) && _activeTerminalHasFocus(s)) {
          _repairCodexNativeComposerCursor(s);
        }
        if (_shouldTerminalAutoFollow(s)) {
          if (!_scheduleCodexNativeComposerMaintenance(s, flushSource)) _maybeEnsureScrolledToBottom(s, flushSource);
        }
        if (idlePromptRedraw && _shouldReconcileCodexTransientStatusRows(s)) {
          _scheduleCodexTransientStatusReconcile(id, 'idle-prompt-' + flushSource);
        }
        _codexNativeComposerAcknowledgeProviderNavigationOutput(s, batch, flushSource + '-written');
      }, { source: flushSource });
    } else {
      const savedAnchor = _captureTerminalNoFollowWriteAnchor(s);
      chunkedWrite(s, batch, () => {
        _installCodexBusyPromptBelowWorkingMask(s, batch);
        _reconcileCodexStaleSubmittedPromptRowsAfterAppliedOutput(s, id, batch, flushSource + '-no-follow-written');
        if (_isClientCodexSession(s) && _terminalViewportHasCodexBusyStatus(s)) {
          _scheduleCodexSubmittedPromptRowReconcile(id, flushSource + '-no-follow-busy-viewport', { delayMs: 90 });
        }
        if (_isCodexRedraw(batch) && _codexNativeComposerInputActive(s) && _activeTerminalHasFocus(s)) {
          _repairCodexNativeComposerCursor(s);
        }
        _restoreTerminalNoFollowWriteAnchor(s, savedAnchor, flushSource + '-preserve-user-scroll');
        _codexNativeComposerAcknowledgeProviderNavigationOutput(s, batch, flushSource + '-no-follow-written');
      }, { source: flushSource + '-no-follow' });
    }

    // --- Deferred housekeeping (once per frame, not per WS message) ---

    // Idle timer: reset after output stops for 1.5s (dimension drift auto-heal)
    // Skip if user is actively scrolling — proposeDimensions + fit causes jank
    clearTimeout(s._outputIdleTimer);
    s._outputIdleTimer = setTimeout(() => {
      if (state.activeTab === id && !s.writer._userScrollLocked) {
        if (_codexNativeComposerQuietActive(s)) {
          _syncCodexActiveComposerGeometry(s, id, 'output-idle-active-composer', { force: true });
          _scheduleCodexNativeComposerMaintenance(s, 'output-idle');
          return;
        }
        try {
          const dims = s.fitAddon.proposeDimensions();
          if (dims && (dims.cols !== s.term.cols || dims.rows !== s.term.rows)) {
            _fitTerminalPreservingViewport(s, id, { sendResize: true });
            return;
          }
        } catch (_) { /* proposeDimensions may fail if container hidden */ }
        if (_reportGridExceedsPane(s, id, Date.now())) _ensureReadinessHonestyMonitor();
        if (_shouldTerminalAutoFollow(s)) {
          if (!_scheduleCodexNativeComposerMaintenance(s, 'output-idle')) _maybeEnsureScrolledToBottom(s, 'output-idle');
        }
      }
    }, 1500);

    // Remove compact banner on new activity (once per frame, not per chunk). No refit:
    // it's an absolute overlay now, so removal doesn't change the terminal height — and
    // refitting here (right as output starts streaming) is exactly when a SIGWINCH would
    // bake a duplicate scrollback block.
    if (!s._bannerCleared) clearCompactBannerForActivity(s);
  });
  return true;
}

// Defined last on purpose: release/ownership-registry.json keys recovery timers by their per-file
// timer ordinal, so this timer is #5 and the four timers above it keep #1..#4.
function _tallyFocusReport(s, source, trigger) {
  if (!s || !s._id) return;
  const key = `${source}.${trigger}`;                      // ≤ 32 chars: 'history-reader.decset-1004' = 26
  const tally = s._focusReportTally || (s._focusReportTally = Object.create(null));
  tally[key] = (tally[key] || 0) + 1;
  if (s._focusReportTallyTimer) clearTimeout(s._focusReportTallyTimer);
  s._focusReportTallyTimer = setTimeout(() => {
    const counts = s._focusReportTally; s._focusReportTally = null; s._focusReportTallyTimer = null;
    if (counts) send({ type: 'client-diag', id: s._id, event: 'focus-report-tally', details: counts });
  }, FOCUS_REPORT_TALLY_IDLE_MS);
}
