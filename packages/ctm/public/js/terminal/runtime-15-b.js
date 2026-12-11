'use strict';

// Split (hand): the standup snapshot cache (restore/merge) and the terminal render ledger,
// sync-mode watchdog, paint-settled bookkeeping and buffer-length-drop diagnostic, moved verbatim out
// of runtime-15.js (near the 1500-line cap). Loaded immediately after runtime-15.js on every page that
// loads it; both are classic scripts sharing the same global scope.

function standupRestoreCachedDashboardSnapshot() {
  if (state.standup.data) return false;
  try {
    const parsed = JSON.parse(localStorage.getItem(STANDUP_DASHBOARD_CACHE_KEY) || 'null');
    const ageMs = Date.now() - Number(parsed?.updatedAt || 0);
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > STANDUP_DASHBOARD_CACHE_MAX_AGE_MS) return false;
    const snapshot = standupCloneFullSnapshot(parsed?.snapshot);
    if (!snapshot || !Array.isArray(snapshot.sessions)) return false;
    snapshot.stale = true;
    snapshot.refreshing = true;
    snapshot.restoredFromCache = true;
    snapshot.cacheAgeMs = ageMs;
    state.standup.data = snapshot;
    state.standup.revision = String(parsed?.revision || snapshot.revision || '');
    state.standup.restoredFromCache = true;
    state.standup.lastLoadedAt = Number(parsed?.updatedAt || 0) || Date.now();
    renderStandupDashboard(snapshot);
    return true;
  } catch {
    return false;
  }
}

function standupMergeIncrementalSnapshot(previous, response) {
  if (!response || typeof response !== 'object') return previous || null;
  if (!response.incremental) return response;
  const base = standupCloneFullSnapshot(previous);
  if (!base) return response.unchanged ? null : response;
  if (response.unchanged) {
    return {
      ...base,
      generatedAt: response.generatedAt || base.generatedAt,
      revision: response.revision || base.revision,
      counts: response.counts || base.counts,
      lanes: response.lanes || base.lanes,
      stale: !!response.stale,
      refreshing: !!response.refreshing,
      snapshotSource: response.snapshotSource || base.snapshotSource,
      cacheAgeMs: response.cacheAgeMs,
      lastRefreshError: response.lastRefreshError || null,
      // The "unchanged" incremental shape otherwise drops top-level fields the
      // server always sends but that aren't part of the session diff — restore progress
      // must survive an unchanged poll just like a changed one.
      restore: response.restore || base.restore || null,
    };
  }
  if (!Array.isArray(response.sessionOrder) || !Array.isArray(response.sessions)) return response;
  const byId = new Map((base.sessions || []).map(session => [String(session.id || ''), session]).filter(([id]) => id));
  for (const id of response.removedSessionIds || []) byId.delete(String(id || ''));
  for (const session of response.sessions) {
    const id = String(session?.id || '');
    if (id) byId.set(id, { ...(byId.get(id) || {}), ...session });
  }
  return {
    ...base,
    ...response,
    sessions: response.sessionOrder.map(id => byId.get(String(id))).filter(Boolean),
    lanes: response.lanes || base.lanes,
  };
}

function _terminalRenderStats(data) {
  const text = String(data || '');
  const checksumChars = window.CTM_WRITE_TIME_BUDGET !== '0'
    ? Math.min(text.length, 4096)
    : text.length;
  let sum = 0;
  for (let i = 0; i < checksumChars; i++) sum = (sum + text.charCodeAt(i)) >>> 0;
  return { chars: text.length, sum };
}

function _terminalRenderControllerSnapshot(s) {
  const controller = s && s.terminalRenderController;
  if (!controller) return { running: false, queuedJobs: 0, currentSource: '', lastWriteSource: '', lastWriteStatus: '', lastSettledAt: 0 };
  const snapshot = typeof controller.getState === 'function' ? controller.getState() : {};
  return {
    ...snapshot,
    running: Number(controller.pendingWrites || 0) > 0,
    queuedJobs: Number(controller.pendingWrites || 0),
    pendingJobs: Number(controller.pendingWrites || 0),
    currentSource: controller.currentWriteSource || snapshot.currentSource || '',
    lastWriteSource: controller.lastWriteSource || snapshot.lastWriteSource || '',
    lastWriteStatus: controller.lastWriteStatus || snapshot.lastWriteStatus || '',
    lastSettledAt: controller.lastSettledAt || snapshot.lastSettledAt || 0,
  };
}

function _terminalControllerHasPendingWrites(s) {
  const controller = s && s.terminalRenderController;
  return !!(controller && Number(controller.pendingWrites || 0) > 0);
}

function _terminalRenderLedger(s) {
  if (!s) return null;
  if (!s._renderLedger) {
    s._renderLedger = {
      seq: 0,
      expectedChars: 0,
      renderedChars: 0,
      expectedSum: 0,
      renderedSum: 0,
      pendingChars: 0,
      pendingWriteCount: 0,
      canceledChars: 0,
      canceledSum: 0,
      timedOutWrites: 0,
      fullyRendered: true,
      fullyRenderedAt: Date.now(),
      lastDirtyAt: 0,
      lastExpectedAt: 0,
      lastWriteDoneAt: 0,
      lastReason: 'init',
      lastBlocking: '',
      pendingWrites: Object.create(null),
    };
  }
  return s._renderLedger;
}

function _terminalRenderMarkDirty(s, reason) {
  const ledger = _terminalRenderLedger(s);
  if (!ledger) return null;
  ledger.fullyRendered = false;
  ledger.lastDirtyAt = Date.now();
  ledger.lastReason = reason || 'dirty';
  return ledger;
}

function _terminalRenderStartWrite(s, data, source) {
  const stats = _terminalRenderStats(data);
  if (!stats.chars) return null;
  const ledger = _terminalRenderMarkDirty(s, 'write-start:' + (source || 'terminal'));
  if (!ledger) return null;
  const job = {
    id: ++ledger.seq,
    source: source || 'terminal',
    chars: stats.chars,
    sum: stats.sum,
    startedAt: Date.now(),
  };
  ledger.expectedChars += stats.chars;
  ledger.expectedSum = (ledger.expectedSum + stats.sum) >>> 0;
  ledger.pendingChars += stats.chars;
  ledger.pendingWriteCount += 1;
  ledger.pendingWrites[job.id] = job;
  ledger.lastExpectedAt = job.startedAt;
  return job;
}

function _terminalRenderFinishWrite(s, job, status) {
  const ledger = _terminalRenderLedger(s);
  if (!ledger || !job || job.done) return;
  job.done = true;
  delete ledger.pendingWrites[job.id];
  ledger.pendingWriteCount = Math.max(0, ledger.pendingWriteCount - 1);
  ledger.pendingChars = Math.max(0, ledger.pendingChars - job.chars);
  if (status === 'canceled') {
    ledger.canceledChars += job.chars;
    ledger.canceledSum = (Number(ledger.canceledSum || 0) + job.sum) >>> 0;
  } else {
    ledger.renderedChars += job.chars;
    ledger.renderedSum = (ledger.renderedSum + job.sum) >>> 0;
    if (status === 'timeout') ledger.timedOutWrites += 1;
  }
  if (status !== 'timeout') ledger.lastWriteDoneAt = Date.now();
  ledger.lastReason = 'write-' + (status || 'complete') + ':' + job.source;
  _terminalRenderCheckFullyRendered(s, ledger.lastReason);
}

function _terminalSyncModeActive(s) {
  return !!(s && s.term && s.term.modes && s.term.modes.synchronizedOutputMode);
}

function _terminalWriterIdleForSyncRepair(s) {
  if (!s || !s.term) return false;
  const writer = s.writer || {};
  const ledger = _terminalRenderLedger(s);
  return !(
    writer._chunking ||
    writer.scheduled ||
    (writer.queue && writer.queue.length) ||
    _terminalControllerHasPendingWrites(s) ||
    (ledger && (ledger.pendingWriteCount > 0 || ledger.pendingChars > 0)) ||
    s._snapshotPending ||
    s._snapshotInterimPendingAt ||
    s._restorePlaceholderActive ||
    s._restoreStartupNoticeActive
  );
}

function _clearTerminalSyncModeWatchdog(s) {
  if (!s || !s._terminalSyncModeWatchdogTimer) return;
  clearTimeout(s._terminalSyncModeWatchdogTimer);
  s._terminalSyncModeWatchdogTimer = null;
}

function _repairStaleTerminalSyncMode(s, reason) {
  if (!s || !s.term) return false;
  s._terminalSyncModeWatchdogTimer = null;
  if (!_terminalSyncModeActive(s)) return false;
  if (s._id && state.activeTab !== s._id && !isSessionVisibleInSplit(s._id)) {
    _scheduleTerminalSyncModeWatchdog(s, reason || 'hidden');
    return false;
  }
  if (!_terminalWriterIdleForSyncRepair(s)) {
    _scheduleTerminalSyncModeWatchdog(s, reason || 'writer-busy');
    return false;
  }
  const lastWriteAt = Math.max(
    Number(s._lastTerminalWriteAt || 0),
    Number(s.writer && s.writer._lastTerminalWriteAt || 0)
  );
  const quietFor = lastWriteAt ? Date.now() - lastWriteAt : TERMINAL_SYNC_FRAME_STALE_MS;
  if (quietFor < TERMINAL_SYNC_FRAME_STALE_MS) {
    _scheduleTerminalSyncModeWatchdog(s, reason || 'not-quiet', TERMINAL_SYNC_FRAME_STALE_MS - quietFor);
    return false;
  }
  s._terminalSyncModeWatchdogRepairs = Number(s._terminalSyncModeWatchdogRepairs || 0) + 1;
  s._terminalSyncModeWatchdogLastReason = reason || 'stale-sync-frame';
  _terminalWriteTracked(s, TERMINAL_SYNC_FRAME_END, 'stale-sync-frame-release', () => {
    _repaintTerminalViewport(s, 'stale-sync-frame-release', {
      key: 'stale-sync-frame-release:' + (s._id || ''),
    });
    _terminalRenderCheckFullyRendered(s, 'stale-sync-frame-release');
  });
  return true;
}

function _scheduleTerminalSyncModeWatchdog(s, reason, delayMs) {
  if (!s || !s.term) return false;
  _clearTerminalSyncModeWatchdog(s);
  const waitMs = Number.isFinite(delayMs) ? Math.max(80, Number(delayMs)) : TERMINAL_SYNC_FRAME_STALE_MS;
  s._terminalSyncModeWatchdogReason = reason || '';
  s._terminalSyncModeWatchdogTimer = setTimeout(() => {
    _repairStaleTerminalSyncMode(s, reason || 'stale-sync-frame');
  }, waitMs);
  return true;
}

function _trackTerminalSyncModeAfterWrite(s, data, source) {
  if (!s || !s.term) return;
  const raw = String(data || '');
  if (raw.indexOf(TERMINAL_SYNC_FRAME_START) < 0 && raw.indexOf(TERMINAL_SYNC_FRAME_END) < 0) return;
  if (_terminalSyncModeActive(s)) {
    _scheduleTerminalSyncModeWatchdog(s, source || 'terminal-write');
  } else {
    _clearTerminalSyncModeWatchdog(s);
  }
}

function _terminalRenderCheckFullyRendered(s, reason) {
  const ledger = _terminalRenderLedger(s);
  if (!ledger) return false;
  const writer = s && s.writer;
  const queuedChars = writer && writer.queue ? writer.queue.length : 0;
  const scheduled = !!(writer && writer.scheduled);
  const chunking = !!(writer && writer._chunking);
  const snapshotPending = !!(s && s._snapshotPending);
  const interimPending = !!(s && s._snapshotInterimPendingAt);
  const restorePlaceholder = !!(s && s._restorePlaceholderActive);
  const restoreStartupNotice = !!(s && s._restoreStartupNoticeActive);
  const needsAuthoritativeSnapshot = !!(s && (s._needsAuthoritativeSnapshot || s._serverDroppedOutput));
  const expectedRenderableChars = Math.max(0, Number(ledger.expectedChars || 0) - Number(ledger.canceledChars || 0));
  const expectedRenderableSum = (Number(ledger.expectedSum || 0) - Number(ledger.canceledSum || 0)) >>> 0;
  const charsMatch = expectedRenderableChars === Number(ledger.renderedChars || 0);
  const sumsMatch = expectedRenderableSum === (Number(ledger.renderedSum || 0) >>> 0);
  const ready = ledger.pendingWriteCount === 0 &&
    ledger.pendingChars === 0 &&
    charsMatch &&
    sumsMatch &&
    queuedChars === 0 &&
    !scheduled &&
    !chunking &&
    !snapshotPending &&
    !interimPending &&
    !restorePlaceholder &&
    !restoreStartupNotice &&
    !needsAuthoritativeSnapshot;
  if (!ready) {
    const blockers = [];
    if (ledger.pendingWriteCount) blockers.push('writes=' + ledger.pendingWriteCount);
    if (ledger.pendingChars) blockers.push('pendingChars=' + ledger.pendingChars);
    if (queuedChars) blockers.push('queuedChars=' + queuedChars);
    if (scheduled) blockers.push('scheduled');
    if (chunking) blockers.push('chunking');
    if (!charsMatch) blockers.push('charMismatch');
    if (!sumsMatch) blockers.push('sumMismatch');
    if (snapshotPending) blockers.push('snapshotPending');
    if (interimPending) blockers.push('interimPending');
    if (restorePlaceholder) blockers.push('restorePlaceholder');
    if (restoreStartupNotice) blockers.push('restoreStartupNotice');
    if (needsAuthoritativeSnapshot) blockers.push('needsAuthoritativeSnapshot');
    ledger.fullyRendered = false;
    ledger.lastBlocking = blockers.join(',');
    ledger.lastReason = reason || ledger.lastReason || 'blocked';
    return false;
  }
  if (_reconcileCodexStaleSubmittedPromptRows(s, s && s._id, reason || 'render-ready')) {
    ledger.fullyRendered = false;
    ledger.lastBlocking = 'codex-submitted-prompt-reconcile';
    ledger.lastReason = reason || 'render-ready';
    return false;
  }
  const wasRendered = ledger.fullyRendered;
  ledger.fullyRendered = true;
  ledger.fullyRenderedAt = Date.now();
  ledger.lastBlocking = '';
  ledger.lastReason = reason || 'settled';
  if (!wasRendered) _scheduleTerminalRenderSettled(s);
  else _maybeMarkTerminalViewReady(s, reason || 'settled');
  return true;
}

function _captureTerminalViewportRowText(s) {
  try {
    const buf = s.term.buffer.active;
    const rows = s.term.rows;
    const viewportY = buf.viewportY;
    const lines = new Array(rows);
    for (let i = 0; i < rows; i++) {
      const line = buf.getLine(viewportY + i);
      lines[i] = line ? line.translateToString(true) : '';
    }
    return { viewportY, rows, cols: s.term.cols, lines };
  } catch { return null; }
}

function _paintSettledScopedRepaint(s) {
  const key = 'paint-settled:' + (s._id || '');
  const cur = _captureTerminalViewportRowText(s);
  const pre = s._paintSettleLastSig;
  if (cur) s._paintSettleLastSig = cur;
  if (!pre || !cur || pre.viewportY !== cur.viewportY || pre.rows !== cur.rows || pre.cols !== cur.cols) {
    _repaintTerminalViewport(s, 'paint-settled', { key });
    return;
  }
  let min = -1, max = -1;
  for (let i = 0; i < cur.rows; i++) {
    if (pre.lines[i] !== cur.lines[i]) { if (min < 0) min = i; max = i; }
  }
  if (min < 0) return; // nothing changed since the last settle paint — no repaint, no flash
  _repaintTerminalViewport(s, 'paint-settled', { key, rowStart: min, rowEnd: max });
}

function _recordTerminalPaintSettled(s) {
  if (!s) return;
  const paintStartedAt = Number(s._terminalPaintSpanStartedAt);
  s._terminalPaintSpanStartedAt = 0;
  if (!Number.isFinite(paintStartedAt) || paintStartedAt <= 0) return;
  const visibleSinceAt = Number(s._terminalPaintVisibleSinceAt);
  const clampedStartedAt = Number.isFinite(visibleSinceAt) && visibleSinceAt > 0
    ? Math.max(paintStartedAt, visibleSinceAt)
    : paintStartedAt;
  window.ClientHealth?.recordRenderSpan?.(
    'render.terminal-state-sync-frame',
    clampedStartedAt,
    { sessionId: s._id || '' },
  );
}

