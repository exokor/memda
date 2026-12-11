'use strict';

function _codexSubmittedPromptMatchesVisibleDraft(submitted, visible) {
  const submittedText = _ctmPromptDraftText(submitted);
  const visibleText = _ctmPromptDraftText(visible);
  const submittedNorm = _ctmCodexPromptCanonicalSpaces(submittedText);
  const visibleNorm = _ctmCodexPromptCanonicalSpaces(visibleText);
  if (!submittedNorm || !visibleNorm) return false;
  const minVisible = Math.min(18, submittedNorm.length);
  if (visibleNorm.length < minVisible && submittedNorm !== visibleNorm) return false;
  if (submittedNorm === visibleNorm) return true;
  if (submittedNorm.startsWith(visibleNorm) || visibleNorm.startsWith(submittedNorm)) return true;
  const imageCompatibility = _ctmCodexPromptImageCompatibility(submittedText, visibleText);
  return !!imageCompatibility.compatible;
}

function _findCodexStaleSubmittedPromptRows(s) {
  if (!_isClientCodexSession(s) || !s || !s.term || !s.term.buffer || !s.term.buffer.active) return [];
  if (_terminalInputDraftHasContent(s)) return [];
  const submitted = _ctmPromptDraftText(s._codexNativeComposerSubmittedDraft || '');
  const submittedAt = Number(s._codexNativeComposerSubmittedAt || 0);
  if (!submitted || !submittedAt || Date.now() - submittedAt > CODEX_SUBMITTED_PROMPT_RECONCILE_TTL_MS) return [];

  const buf = s.term.buffer.active;
  const rows = Math.max(1, Number(s.term.rows || 0));
  const length = Number(buf.length || 0);
  const viewportY = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const first = viewportY;
  const last = Math.min(length - 1, viewportY + rows - 1);
  if (last < first) return [];

  let lastBusyAbs = -1;
  for (let abs = first; abs <= last; abs += 1) {
    const line = buf.getLine(abs);
    const text = line ? line.translateToString(true) : '';
    if (_isCodexVisibleBusyTerminalLine(text)) lastBusyAbs = abs;
  }
  if (lastBusyAbs < 0) return [];

  const ranges = [];
  let hasAuthoritativeSubmittedPrompt = false;
  const seenStarts = new Set();
  for (let abs = last; abs >= first; abs -= 1) {
    const group = _ctmCodexWrappedPromptGroupAt(s, abs, first, last);
    if (!group || seenStarts.has(group.startRow)) continue;
    seenStarts.add(group.startRow);
    abs = group.startRow;
    if (_codexNativeComposerHasVisibleSkillPickerAfterPrompt(s, group.startRow, first, last)) continue;
    if (!_codexSubmittedPromptMatchesVisibleDraft(submitted, group.visibleDraft)) continue;
    if (group.startRow <= lastBusyAbs) {
      hasAuthoritativeSubmittedPrompt = true;
      continue;
    }
    ranges.push({ startAbs: group.startRow, endAbs: group.endRow });
  }
  if (!hasAuthoritativeSubmittedPrompt) return [];
  return ranges.sort((a, b) => a.startAbs - b.startAbs);
}

function _maskCodexSubmittedPromptLine(line, submitted, cols) {
  if (!line || typeof line.translateToString !== 'function') return false;
  try {
    const state = _codexPromptLineMaskState(line, cols);
    if (!state.submittedDrafts.includes(submitted)) state.submittedDrafts.push(submitted);
    return true;
  } catch {
    return false;
  }
}

function _codexPromptLineMaskState(line, cols) {
  if (!line._ctmPromptMaskOriginalTranslateToString) {
    const original = line.translateToString.bind(line);
    line._ctmPromptMaskOriginalTranslateToString = original;
    line._ctmBusyPromptOriginalTranslateToString = original;
    line._ctmSubmittedPromptOriginalTranslateToString = original;
    line._ctmPromptMaskState = {
      busy: false,
      submittedDrafts: [],
      cols: Math.max(1, Number(cols || 0)),
    };
    line.translateToString = function ctmComposedPromptMaskedLine(trimRight, startColumn, endColumn) {
      const text = original(trimRight, startColumn, endColumn);
      const state = line._ctmPromptMaskState;
      if (!state) return text;
      const busyMatch = state.busy && /^\s*[›>]\s+/.test(_stripAnsiForStatusLines(text));
      const submittedMatch = state.submittedDrafts.some(submitted =>
        _codexSubmittedPromptMatchesVisibleDraft(submitted, text));
      if (!busyMatch && !submittedMatch) return text;
      const width = Math.max(0, Number(endColumn || state.cols) - Number(startColumn || 0));
      return trimRight ? '' : ' '.repeat(width || state.cols);
    };
  }
  line._ctmPromptMaskState.cols = Math.max(1, Number(cols || line._ctmPromptMaskState.cols || 0));
  return line._ctmPromptMaskState;
}

function _setCodexPromptLineMasks(line, opts) {
  if (!line || typeof line.translateToString !== 'function') return;
  opts = opts || {};
  const busy = opts.busy === true;
  const submittedDrafts = Array.isArray(opts.submittedDrafts) ? opts.submittedDrafts.filter(Boolean) : [];
  if (!busy && !submittedDrafts.length) {
    _restoreCodexPromptLineMask(line);
    return;
  }
  const state = _codexPromptLineMaskState(line, opts.cols);
  state.busy = busy;
  state.submittedDrafts = submittedDrafts;
}

function _restoreCodexPromptLineMask(line) {
  if (!line || !line._ctmPromptMaskOriginalTranslateToString) return;
  line.translateToString = line._ctmPromptMaskOriginalTranslateToString;
  line._ctmPromptMaskState = null;
  line._ctmPromptMaskOriginalTranslateToString = null;
  line._ctmBusyPromptOriginalTranslateToString = null;
  line._ctmSubmittedPromptOriginalTranslateToString = null;
}

function _codexBusyPromptMaskCacheKey(s, buf) {
  return {
    cols: Number(s?.term?.cols || 0),
    rows: Number(s?.term?.rows || 0),
    length: Number(buf?.length || 0),
    viewportY: Number(buf?.viewportY || 0),
    baseY: Number(buf?.baseY || 0),
  };
}

function _codexBusyPromptMaskCacheKeyEquals(left, right) {
  if (!left || !right) return false;
  return left.cols === right.cols &&
    left.rows === right.rows &&
    left.length === right.length &&
    left.viewportY === right.viewportY &&
    left.baseY === right.baseY;
}

function _codexBusyPromptMaskVerdict(s, buf) {
  const key = _codexBusyPromptMaskCacheKey(s, buf);
  const cached = buf._ctmBusyPromptMaskScanCache;
  if (_ctmCodexScanBoundsEnabled() && cached &&
      _codexBusyPromptMaskCacheKeyEquals(cached.key, key) &&
      Date.now() < Number(cached.leaseUntil || 0)) {
    _ctmCodexScanMemoRecord(s, true);
    return cached;
  }
  _ctmCodexScanMemoRecord(s, false);
  const first = Math.max(0, key.viewportY);
  const last = Math.min(key.length - 1, first + Math.max(1, key.rows) - 1);
  let workingAbs = -1;
  const promptRows = [];
  for (let row = first; row <= last; row += 1) {
    const candidate = buf._ctmBusyPromptOriginalGetLine(row);
    const original = candidate?._ctmPromptMaskOriginalTranslateToString;
    const text = candidate
      ? (original ? original(true) : candidate.translateToString(true))
      : '';
    const stripped = _stripAnsiForStatusLines(text);
    if (_translatedTerminalTextHasCodexBusyStatus(stripped)) workingAbs = row;
    if (/^\s*[›>]\s+/.test(stripped)) promptRows.push(row);
  }
  const promptAtOrAboveWorking = workingAbs >= 0 && promptRows.some(row => row <= workingAbs);
  const verdict = {
    key,
    leaseUntil: Date.now() + CTM_CODEX_SCAN_CACHE_LEASE_MS,
    workingAbs,
    maskedPromptRows: new Set(promptAtOrAboveWorking
      ? promptRows.filter(row => row > workingAbs)
      : []),
  };
  if (_ctmCodexScanBoundsEnabled()) buf._ctmBusyPromptMaskScanCache = verdict;
  return verdict;
}

function _codexPromptMaskedLineMap(buf) {
  if (buf._ctmPromptMaskedLines instanceof Map) return buf._ctmPromptMaskedLines;
  for (const line of buf._ctmPromptMaskedLines || []) _restoreCodexPromptLineMask(line);
  buf._ctmPromptMaskedLines = new Map();
  return buf._ctmPromptMaskedLines;
}

function _codexPromptMaskAddressActive(buf, abs, busyRows) {
  const row = Number(abs);
  const length = Math.max(0, Number(buf?.length || 0));
  if (!Number.isFinite(row) || row < 0 || row >= length) return false;
  if (busyRows?.has(row)) return true;
  const masks = Array.isArray(buf?._ctmSubmittedPromptMasks) ? buf._ctmSubmittedPromptMasks : [];
  return masks.some(mask => row >= Number(mask.startAbs) && row <= Number(mask.endAbs));
}

function _reconcileCodexPromptMaskedLines(buf, busyRows) {
  if (!buf) return;
  const retained = _codexPromptMaskedLineMap(buf);
  for (const [abs, line] of retained) {
    const current = buf._ctmBusyPromptOriginalGetLine?.(abs);
    if (current === line && _codexPromptMaskAddressActive(buf, abs, busyRows)) continue;
    _restoreCodexPromptLineMask(line);
    retained.delete(abs);
  }
}

function _installCodexComposedPromptMaskGetLine(s, buf) {
  if (buf._ctmPromptMaskGetLineInstalled) return true;
  if (typeof buf.getLine !== 'function') return false;
  if (!buf._ctmBusyPromptOriginalGetLine ||
      buf.getLine !== buf._ctmBusyPromptOriginalGetLine) {
    buf._ctmBusyPromptOriginalGetLine = buf.getLine.bind(buf);
  }
  buf._ctmPromptMaskedLines = new Map();
  buf.getLine = function ctmComposedPromptMaskedGetLine(abs) {
    let busyRows = null;
    if (buf._ctmMaskCodexBusyPromptBelowWorking) {
      busyRows = _codexBusyPromptMaskVerdict(s, buf).maskedPromptRows;
    }
    _reconcileCodexPromptMaskedLines(buf, busyRows);
    const line = buf._ctmBusyPromptOriginalGetLine(abs);
    if (!line) return line;
    const cols = Math.max(1, Number(s.term?.cols || 0));
    const busy = busyRows?.has(Number(abs)) === true;
    const masks = Array.isArray(buf._ctmSubmittedPromptMasks) ? buf._ctmSubmittedPromptMasks : [];
    const submittedDrafts = masks
      .filter(mask => Number(abs) >= mask.startAbs && Number(abs) <= mask.endAbs)
      .map(mask => mask.submitted);
    _setCodexPromptLineMasks(line, { busy, submittedDrafts, cols });
    const retained = _codexPromptMaskedLineMap(buf);
    if (busy || submittedDrafts.length) retained.set(Number(abs), line);
    else retained.delete(Number(abs));
    return line;
  };
  buf._ctmPromptMaskGetLineInstalled = true;
  return true;
}

function _maybeUninstallCodexComposedPromptMaskGetLine(buf) {
  if (!buf || buf._ctmMaskCodexBusyPromptBelowWorking) return false;
  if (Array.isArray(buf._ctmSubmittedPromptMasks) && buf._ctmSubmittedPromptMasks.length) return false;
  for (const line of _codexPromptMaskedLineMap(buf).values()) _restoreCodexPromptLineMask(line);
  if (buf._ctmBusyPromptOriginalGetLine) buf.getLine = buf._ctmBusyPromptOriginalGetLine;
  buf._ctmPromptMaskGetLineInstalled = false;
  buf._ctmPromptMaskedLines = new Map();
  buf._ctmBusyPromptMaskScanCache = null;
  return true;
}

function _installCodexBusyPromptBelowWorkingMask(s, writtenData) {
  if (!_isClientCodexSession(s) || !s || !s.term || !s.term.buffer || !s.term.buffer.active) return false;
  const buf = s.term.buffer.active;
  try {
    _installCodexComposedPromptMaskGetLine(s, buf);
    buf._ctmMaskCodexBusyPromptBelowWorking = true;
    const cached = buf._ctmBusyPromptMaskScanCache;
    if (cached && Date.now() >= Number(cached.leaseUntil || 0)) {
      const raw = String(writtenData || '');
      const explicitRows = Array.from(raw.matchAll(/\x1b\[(\d+);\d+[Hf]/g), match => Number(match[1] || 0) - 1);
      const cachedRows = new Set([
        Number(cached.workingAbs),
        ...Array.from(cached.maskedPromptRows || []),
      ]);
      const touchesPromptRows = !explicitRows.length || explicitRows.some(row => cachedRows.has(row));
      if (touchesPromptRows) buf._ctmBusyPromptMaskScanCache = null;
    }
    return true;
  } catch {
    return false;
  }
}

function _disarmCodexBusyPromptBelowWorkingMask(s, reason) {
  const buf = s?.term?.buffer?.active;
  if (!buf) return false;
  buf._ctmMaskCodexBusyPromptBelowWorking = false;
  buf._ctmBusyPromptMaskScanCache = null;
  _reconcileCodexPromptMaskedLines(buf, null);
  for (const line of _codexPromptMaskedLineMap(buf).values()) {
    const state = line._ctmPromptMaskState;
    _setCodexPromptLineMasks(line, {
      busy: false,
      submittedDrafts: state?.submittedDrafts || [],
      cols: s.term?.cols,
    });
  }
  s._codexBusyPromptMaskDisarmedAt = Date.now();
  s._codexBusyPromptMaskDisarmedReason = reason || 'busy-clear';
  _maybeUninstallCodexComposedPromptMaskGetLine(buf);
  return true;
}

function _clearCodexSubmittedPromptMasks(s, reason) {
  const buf = s?.term?.buffer?.active;
  if (!buf) return false;
  buf._ctmSubmittedPromptMasks = [];
  const busyRows = buf._ctmMaskCodexBusyPromptBelowWorking
    ? _codexBusyPromptMaskVerdict(s, buf).maskedPromptRows
    : null;
  _reconcileCodexPromptMaskedLines(buf, busyRows);
  for (const line of _codexPromptMaskedLineMap(buf).values()) {
    const state = line._ctmPromptMaskState;
    _setCodexPromptLineMasks(line, {
      busy: state?.busy === true,
      submittedDrafts: [],
      cols: s.term?.cols,
    });
  }
  s._codexSubmittedPromptMasksClearedAt = Date.now();
  s._codexSubmittedPromptMasksClearedReason = reason || 'clear';
  _maybeUninstallCodexComposedPromptMaskGetLine(buf);
  return true;
}

function _acceptCodexPromptMaskIdleHeartbeat(s) {
  const buf = s?.term?.buffer?.active;
  if (!_ctmCodexScanBoundsEnabled() || !buf) return false;
  const submittedMasks = Array.isArray(buf._ctmSubmittedPromptMasks)
    ? buf._ctmSubmittedPromptMasks
    : [];
  if (!buf._ctmMaskCodexBusyPromptBelowWorking && !submittedMasks.length) return false;
  // An accepted idle heartbeat is an explicit quiet-point revalidation, not a
  // streaming hot-path read. Expire the short burst lease so stale busy state
  // cannot keep the wrapper armed after the provider has gone idle.
  if (buf._ctmBusyPromptMaskScanCache) buf._ctmBusyPromptMaskScanCache.leaseUntil = 0;
  if (_codexBusyPromptMaskVerdict(s, buf).workingAbs >= 0) return false;
  _disarmCodexBusyPromptBelowWorkingMask(s, 'accepted-idle-heartbeat');
  _clearCodexSubmittedPromptMasks(s, 'accepted-idle-heartbeat');
  return true;
}

function _maskCodexStaleSubmittedPromptBufferRows(s, ranges, submitted) {
  if (!s || !s.term || !s.term.buffer || !s.term.buffer.active || !Array.isArray(ranges)) return false;
  const buf = s.term.buffer.active;
  const cols = Math.max(1, Number(s.term.cols || 0));
  let activeMasks = [];
  try {
    if (!_installCodexComposedPromptMaskGetLine(s, buf)) return false;
    if (!Array.isArray(buf._ctmSubmittedPromptMasks)) buf._ctmSubmittedPromptMasks = [];
    const addedMasks = ranges.map(range => ({
      startAbs: Number(range.startAbs || 0),
      endAbs: Number(range.endAbs || range.startAbs || 0),
      submitted,
      at: Date.now(),
    }));
    buf._ctmSubmittedPromptMasks.push(...addedMasks);
    if (buf._ctmSubmittedPromptMasks.length > 24) {
      buf._ctmSubmittedPromptMasks = buf._ctmSubmittedPromptMasks.slice(-24);
    }
    const retainedMasks = new Set(buf._ctmSubmittedPromptMasks);
    activeMasks = addedMasks.filter(mask => retainedMasks.has(mask));
  } catch {
    return false;
  }
  let masked = false;
  for (const mask of activeMasks) {
    for (let abs = mask.startAbs; abs <= mask.endAbs; abs += 1) {
      const line = buf.getLine(abs);
      if (_maskCodexSubmittedPromptLine(line, mask.submitted, cols)) masked = true;
    }
  }
  return masked;
}

// The Codex reconcile rechecks below use requestOwnerFrame slots (core/frame-slot.js):
// one pending two-frame pair per session per slotKey, latest fn wins, so a hidden page
// holds at most one pair per session per slot instead of one per output chunk or timer fire.

function _reconcileCodexStaleSubmittedPromptRows(s, id, reason) {
  if (!_isClientCodexSession(s) || !s || !s.term || !s.term.buffer || !s.term.buffer.active) return false;
  if (_codexSyntheticMaintenanceBlocked(s, 'codex-submitted-prompt-reconcile', '_codexSubmittedPromptRowsReconcileBlockedReason')) return false;
  if (s.writer && (s.writer._chunking || s.writer.scheduled || s.writer.queue)) {
    const sid = id || s._id;
    const retryReason = reason || 'writer-pending';
    if (_streamChromeCoalesceEnabled() && _deferCodexBackgroundReconcileForWriter(
      s,
      '_codexSubmittedPromptRowsWriterDeferral',
      () => _scheduleCodexSubmittedPromptRowReconcile(sid, retryReason, { delayMs: 0 }),
      retryReason,
    )) return false;
    _scheduleCodexSubmittedPromptRowReconcile(sid, retryReason, {
      delayMs: _streamChromeCoalesceEnabled() ? CODEX_COMPOSER_WRITER_RETRY_MIN_MS : 140,
    });
    return false;
  }
  if (!_terminalViewportHasCodexBusyStatus(s)) return false;
  if (_terminalWriteOrSyncActive(s)) {
    _scheduleCodexSubmittedPromptRowReconcile(id || s._id, reason || 'terminal-write-active', { delayMs: 80 });
    return false;
  }

  const ranges = _findCodexStaleSubmittedPromptRows(s);
  if (!ranges.length) {
    s._codexSubmittedPromptRowsPostWriteRetries = 0;
    return false;
  }
  const submitted = _ctmPromptDraftText(s._codexNativeComposerSubmittedDraft || '');

  const buf = s.term.buffer.active;
  const rows = Math.max(1, Number(s.term.rows || 0));
  const cols = Math.max(1, Number(s.term.cols || 0));
  const baseY = Math.max(0, Number(buf.baseY || 0));
  const viewportY = Math.max(0, Number(buf.viewportY || buf.baseY || 0));
  const viewportEnd = Math.min(Number(buf.length || 0) - 1, viewportY + rows - 1);
  const cursorAbs = baseY + Number(buf.cursorY || 0);
  const cursorInClearedRows = ranges.some(range => cursorAbs >= range.startAbs && cursorAbs <= range.endAbs);
  let restoreSeq = '\x1b8';
  if (cursorInClearedRows) {
    const busyRows = [];
    for (let abs = viewportY; abs <= viewportEnd; abs += 1) {
      const line = buf.getLine(abs);
      const text = line ? line.translateToString(true) : '';
      if (_isCodexVisibleBusyTerminalLine(text)) {
        busyRows.push({
          abs,
          screenRow: Math.max(1, Math.min(rows, abs - viewportY + 1)),
          text,
        });
      }
    }
    const busy = busyRows.slice(-1)[0];
    if (busy) {
      const col = Math.max(1, Math.min(cols, String(busy.text || '').replace(/\s+$/g, '').length + 1));
      restoreSeq = `\x1b[${busy.screenRow};${col}H`;
    }
  }

  let seq = '\x1b[?2026h\x1b[2J\x1b[3J\x1b[H\x1b[0m';
  for (let abs = viewportY; abs <= viewportEnd; abs += 1) {
    if (ranges.some(range => abs >= range.startAbs && abs <= range.endAbs)) continue;
    const line = buf.getLine(abs);
    const text = line ? line.translateToString(true) : '';
    if (!text) continue;
    const screenRow = Math.max(1, Math.min(rows, abs - viewportY + 1));
    seq += `\x1b[${screenRow};1H\x1b[2K${text}`;
  }
  seq += restoreSeq + '\x1b[?2026l';

  s._terminalMutationSeq = Number(s._terminalMutationSeq || 0) + 1;
  _noteSwitchIdentityMutation(s, 'codex-busy-row-rewrite');
  s._codexTerminalBusyScanCache = null;
  s._codexSubmittedPromptRowsReconciledAt = Date.now();
  s._codexSubmittedPromptRowsReconciledReason = reason || 'submitted-prompt-reconcile';
  s._codexSubmittedPromptRowsReconciledRanges = ranges;
  _maskCodexStaleSubmittedPromptBufferRows(s, ranges, submitted);
  _markTerminalContentChanged(s, 'codex-submitted-prompt-reconcile');
  _terminalWriteTracked(s, seq, 'codex-submitted-prompt-reconcile', () => {
    try { _alignXtermHelperTextareaToViewport(s); } catch {}
    requestOwnerFrame(s, '_codexStaleRowPostWriteRaf', function recheckCodexStaleRowsAfterWrite() {
      s._codexViewportBusyScanCache = null;
      s._codexTerminalBusyScanCache = null;
      if (_findCodexStaleSubmittedPromptRows(s).length) {
        const retries = Number(s._codexSubmittedPromptRowsPostWriteRetries || 0);
        if (retries < 3) {
          s._codexSubmittedPromptRowsPostWriteRetries = retries + 1;
          _scheduleCodexSubmittedPromptRowReconcile(id || s._id || s.id, 'post-write-verify', { delayMs: 60 });
          return;
        }
      } else {
        s._codexSubmittedPromptRowsPostWriteRetries = 0;
      }
    }, { frames: 2 });
  });
  return true;
}

function _scheduleCodexSubmittedPromptRowReconcile(id, reason, opts) {
  const s = id && state.sessions.get(id);
  if (!_isClientCodexSession(s) || !s || !s.term) return false;
  clearTimeout(s._codexSubmittedPromptRowsReconcileTimer);
  const delayMs = Math.max(0, Number(opts && opts.delayMs) || 80);
  s._codexSubmittedPromptRowsReconcileTimer = setTimeout(() => {
    s._codexSubmittedPromptRowsReconcileTimer = null;
    requestOwnerFrame(s, '_codexSubmittedPromptRowsReconcileRaf', function reconcileCodexSubmittedPromptRows() {
      _reconcileCodexStaleSubmittedPromptRows(s, id, reason || 'scheduled');
    }, { frames: 2 });
  }, delayMs);
  return true;
}

function _scheduleCodexSubmittedPromptRowReconcileForOutput(s, id, data, reason, opts) {
  if (!_isClientCodexSession(s) || !s || !s.term) return false;
  const boundedData = _codexRevisionMaintenanceFrameTail(data);
  if (!_translatedTerminalTextHasCodexBusyStatus(_stripAnsiForStatusLines(boundedData))) return false;
  const delayMs = Number.isFinite(Number(opts && opts.delayMs)) ? Number(opts.delayMs) : 30;
  const sid = id || s._id || s.id;
  return _scheduleCodexSubmittedPromptRowReconcile(sid, reason || 'busy-output-written', { delayMs });
}

function _stripCodexStaleSubmittedPromptRowsFromFrameLegacy(s, data) {
  const raw = String(data || '');
  if (!_isClientCodexSession(s) || !raw) return raw;
  const submitted = _ctmPromptDraftText(s._codexNativeComposerSubmittedDraft || '');
  if (!_translatedTerminalTextHasCodexBusyStatus(_stripAnsiForStatusLines(raw))) return raw;
  const rowWrites = [];
  raw.replace(/\x1b\[(\d+);1H\x1b\[2K([^\x1b]*)/g, (match, rowText, text) => {
    rowWrites.push({
      match,
      row: Number(rowText || 0),
      text: String(text || ''),
    });
    return match;
  });
  const workingRow = rowWrites.reduce((best, item) => {
    return _translatedTerminalTextHasCodexBusyStatus(_stripAnsiForStatusLines(item.text))
      ? Math.max(best, item.row)
      : best;
  }, -1);
  const terminalAlreadyBusy = _terminalViewportHasCodexBusyStatus(s);
  if (workingRow < 0 && !terminalAlreadyBusy) return raw;
  const hasPromptAtOrAboveWorking = rowWrites.some((item) =>
    (workingRow < 0 || item.row <= workingRow) &&
    /^\s*[›>]\s+/.test(_stripAnsiForStatusLines(item.text))
  );
  let sanitized = raw;
  for (const item of rowWrites) {
    if (workingRow >= 0 && item.row <= workingRow) continue;
    const promptBelowWorking = hasPromptAtOrAboveWorking &&
      /^\s*[›>]\s+/.test(_stripAnsiForStatusLines(item.text));
    if (!promptBelowWorking && (!submitted || !_codexSubmittedPromptMatchesVisibleDraft(submitted, item.text))) continue;
    sanitized = sanitized.replace(item.match, `\x1b[${item.row};1H\x1b[2K`);
  }
  return sanitized;
}

function _stripCodexStaleSubmittedPromptRowsFromFrame(s, data) {
  if (!_ctmCodexScanBoundsEnabled()) return _stripCodexStaleSubmittedPromptRowsFromFrameLegacy(s, data);
  const raw = String(data || '');
  if (!_isClientCodexSession(s) || !raw) return raw;
  const submitted = _ctmPromptDraftText(s._codexNativeComposerSubmittedDraft || '');
  if (!submitted) return raw;
  const maxScanChars = 16 * 1024;
  let scanStart = Math.max(0, raw.length - maxScanChars);
  if (scanStart > 0) {
    const nextCsi = raw.indexOf('\x1b[', scanStart);
    if (nextCsi < 0) return raw;
    scanStart = nextCsi;
  }
  const prefix = raw.slice(0, scanStart);
  const scan = raw.slice(scanStart);
  if (!_translatedTerminalTextHasCodexBusyStatus(_stripAnsiForStatusLines(scan))) return raw;
  const rowWrites = [];
  const rowWritePattern = /\x1b\[(\d+);1H\x1b\[2K([^\x1b]*)/g;
  let match;
  let workingRow = -1;
  while ((match = rowWritePattern.exec(scan)) !== null) {
    const text = String(match[2] || '');
    const statusText = _stripAnsiForStatusLines(text);
    const row = Number(match[1] || 0);
    const busy = _translatedTerminalTextHasCodexBusyStatus(statusText);
    rowWrites.push({
      start: match.index,
      end: rowWritePattern.lastIndex,
      row,
      text,
      prompt: /^\s*[›>]\s+/.test(statusText),
    });
    if (busy) workingRow = Math.max(workingRow, row);
  }
  if (workingRow < 0 && !_terminalViewportHasCodexBusyStatus(s)) return raw;
  let hasPromptAtOrAboveWorking = false;
  for (const item of rowWrites) {
    if (item.prompt && (workingRow < 0 || item.row <= workingRow)) {
      hasPromptAtOrAboveWorking = true;
      break;
    }
  }
  const pieces = [];
  let copyFrom = 0;
  let changed = false;
  for (const item of rowWrites) {
    if (workingRow >= 0 && item.row <= workingRow) continue;
    const promptBelowWorking = hasPromptAtOrAboveWorking && item.prompt;
    if (!promptBelowWorking && (!submitted || !_codexSubmittedPromptMatchesVisibleDraft(submitted, item.text))) continue;
    pieces.push(scan.slice(copyFrom, item.start), `\x1b[${item.row};1H\x1b[2K`);
    copyFrom = item.end;
    changed = true;
  }
  if (!changed) return raw;
  pieces.push(scan.slice(copyFrom));
  return prefix + pieces.join('');
}

function _reconcileCodexStaleSubmittedPromptRowsAfterAppliedOutput(s, id, data, reason, opts) {
  if (!_isClientCodexSession(s) || !s || !s.term) return false;
  if (!_translatedTerminalTextHasCodexBusyStatus(_stripAnsiForStatusLines(data))) return false;
  const sid = id || s._id || s.id;
  requestOwnerFrame(s, '_codexStaleRowAppliedOutputRaf', function recheckCodexStaleRowsAfterAppliedOutput() {
    if (_reconcileCodexStaleSubmittedPromptRows(s, sid, reason || 'busy-output-applied')) return;
    _scheduleCodexSubmittedPromptRowReconcile(sid, reason || 'busy-output-applied', {
      delayMs: Number.isFinite(Number(opts && opts.delayMs)) ? Number(opts.delayMs) : 40,
    });
  }, { frames: 2 });
  return true;
}

function _reconcileCodexTransientStatusRows(s, id, reason) {
  if (!_isClientCodexSession(s) || !s || !s.term || !s.term.buffer || !s.term.buffer.active) return false;
  if (_codexSyntheticMaintenanceBlocked(s, 'codex-transient-status-reconcile', '_codexTransientStatusReconcileBlockedReason')) return false;
  if (_codexSubmittedPromptSettleActive(s)) return false;
  if (s.writer && (s.writer._chunking || s.writer.scheduled || s.writer.queue)) {
    const sid = id || s._id;
    const retryReason = reason || 'writer-pending';
    if (_streamChromeCoalesceEnabled() && _deferCodexBackgroundReconcileForWriter(
      s,
      '_codexTransientStatusWriterDeferral',
      () => _scheduleCodexTransientStatusReconcile(sid, retryReason, { delayMs: 0 }),
      retryReason,
    )) return false;
    _scheduleCodexTransientStatusReconcile(sid, retryReason, {
      delayMs: _streamChromeCoalesceEnabled() ? CODEX_COMPOSER_WRITER_RETRY_MIN_MS : 140,
    });
    return false;
  }
  if (!_shouldReconcileCodexTransientStatusRows(s)) return false;

  const buf = s.term.buffer.active;
  const rows = Math.max(1, Number(s.term.rows || 0));
  const baseY = Math.max(0, Number(buf.baseY || 0));
  const screenEnd = Math.min(Number(buf.length || 0) - 1, baseY + rows - 1);
  const reasonText = String(reason || '');
  const allowSnapshotCleanup = /\b(?:snapshot|restore)\b/i.test(reasonText);
  const allowAuthoritativeCleanup = /\b(?:authoritative|session-activity|waiting-for-input|non-running|idle)\b/i.test(reasonText);
  if (!_codexVisiblePromptCue(s, baseY, screenEnd, { requirePromptText: !allowSnapshotCleanup })) return false;
  if (!allowSnapshotCleanup && !allowAuthoritativeCleanup && !_codexPromptCueNearScreenBottom(s, baseY, screenEnd)) return false;

  const busyRows = _codexVisibleBusyRowsOnActiveScreen(s);
  if (!busyRows.length) return false;

  const cursorScreenRow = Math.max(1, Math.min(rows, Number(buf.cursorY || 0) + 1));
  const cursorScreenCol = Math.max(1, Math.min(Math.max(1, Number(s.term.cols || 1)), Number(buf.cursorX || 0) + 1));
  let seq = '';
  for (const row of busyRows) {
    seq += `\x1b[${row.screenRow};1H\x1b[2K`;
  }
  seq += `\x1b[${cursorScreenRow};${cursorScreenCol}H`;

  s._terminalMutationSeq = Number(s._terminalMutationSeq || 0) + 1;
  _noteSwitchIdentityMutation(s, 'codex-busy-row-clear');
  s._lastCodexBusyTerminalWriteAt = 0;
  s._lastCodexBusyTerminalWriteSeq = 0;
  s._codexTerminalBusyScanCache = null;
  s._codexTransientStatusReconciledAt = Date.now();
  s._codexTransientStatusReconciledReason = reason || 'non-running-status';
  _markTerminalContentChanged(s, 'codex-transient-status-reconcile');
  _terminalWriteTracked(s, seq, 'codex-transient-status-reconcile', () => {
    const finishReconcile = () => {
      _repaintTerminalViewport(s, 'codex-transient-status-reconcile', {
        key: 'codex-transient-status-reconcile',
      });
      try { _alignXtermHelperTextareaToViewport(s); } catch {}
      if (_shouldTerminalAutoFollow(s)) {
        _maybeEnsureScrolledToBottom(s, 'codex-transient-status-reconcile');
      }
    };
    if (_deferTerminalMutationForRenderController(s, 'codex-transient-status-reconcile', finishReconcile, {
      key: 'codex-transient-status-reconcile',
    })) return;
    finishReconcile();
  });
  return true;
}

function _scheduleCodexTransientStatusReconcile(id, reason, opts) {
  const s = id && state.sessions.get(id);
  if (!_isClientCodexSession(s) || !s || !s.term) return false;
  clearTimeout(s._codexTransientStatusReconcileTimer);
  const delayMs = Math.max(0, Number(opts && opts.delayMs) || 60);
  s._codexTransientStatusReconcileTimer = setTimeout(() => {
    s._codexTransientStatusReconcileTimer = null;
    requestOwnerFrame(s, '_codexTransientStatusReconcileRaf', function reconcileCodexTransientStatus() {
      _reconcileCodexTransientStatusRows(s, id, reason || 'scheduled');
    }, { frames: 2 });
  }, delayMs);
  return true;
}

function _terminalSkillSelect(id, idx) {
  if (!_terminalSkillPickerVisibleFor(id)) return false;
  const s = state.sessions.get(id);
  const item = _terminalSkillPickerItems[idx];
  const st = s ? _terminalSkillState(s) : null;
  const trigger = st?.trigger;
  const safeName = _terminalSkillSafeName(item && item.name);
  if (!s || !safeName || !trigger) return false;
  const replacement = trigger.char + safeName + ' ';
  const typedLen = Math.max(0, st.draft.length - trigger.idx);
  const before = st.draft.slice(0, trigger.idx);
  const captured = _terminalSkillCaptureActive(st) && st.captureStart === trigger.idx;
  st.draft = before + replacement;
  _terminalSkillClearCapture(st);
  _terminalSkillHide(id);
  const replacementInput = _terminalSkillSelectionInput(id, replacement);
  if (captured) {
    _terminalForwardObservedInput(id, replacementInput, { resolveWaiting: false, feed: false });
  } else {
    // Destructive backspace-replay removed: this previously forwarded
    // '\x7f'.repeat(typedLen) + replacementInput, deleting `typedLen` chars based
    // on the PREDICTED draft length. When the predicted typed length diverged
    // from the terminal's actual line (the common case once local-echo is ceded
    // to Codex's native composer), it deleted the wrong number of chars and
    // corrupted user input. Per the "no destructive line rewrites" principle we
    // no longer emit backspaces here. The picker is disabled (see
    // _terminalSkillEnabledForSession), so this path is unreachable today; if it
    // is ever re-enabled, prefer a no-op over a wrong rewrite — correctness over
    // the picker's convenience. Re-introduce a non-destructive insertion path
    // (e.g. via captured local-echo) rather than blind backspaces.
    try { console.debug('[terminal-skill] select skipped non-destructively (no captured draft; backspace-replay removed)', { id: id && id.slice ? id.slice(0, 8) : id, typedLen }); } catch {}
  }
  focusTerminalIfSafe(id, { force: true });
  return true;
}

function _terminalSkillHandleControlData(id, data) {
  const s = state.sessions.get(id);
  const st = s ? _terminalSkillState(s) : null;
  if (_terminalSkillAbortForCodexNativeInput(id, data)) return false;
  const capturing = _terminalSkillCaptureActive(st);
  if (!_terminalSkillPickerVisibleFor(id)) {
    if (!capturing) return false;
    if (data === '\x1b') {
      _terminalSkillCancelCapture(id);
      return true;
    }
    if (data === '\x03' || data === '\x04' || data === '\x15') {
      _terminalSkillCancelCapture(id);
      return true;
    }
    if (data === '\r' || data === '\n' || data === '\t') {
      _terminalSkillFlushCapture(id);
      return false;
    }
    if (data === '\x1b[B' || data === '\x1b[A') return true;
    return false;
  }
  if (data === '\x1b[B') return _terminalSkillMove(id, 1);
  if (data === '\x1b[A') return _terminalSkillMove(id, -1);
  if (data === '\r' || data === '\n' || data === '\t') return _terminalSkillSelect(id, _terminalSkillPickerIdx);
  if (data === '\x1b') {
    _terminalSkillCancelCapture(id);
    return true;
  }
  return false;
}

function _terminalSkillHandleKeyEvent(id, e) {
  const s = state.sessions.get(id);
  const st = s ? _terminalSkillState(s) : null;
  const keyData = e && e.key === 'Backspace'
    ? '\x7f'
    : (e && e.key && e.key.length === 1 ? e.key : '');
  if (_terminalSkillAbortForCodexNativeInput(id, keyData)) return false;
  const capturing = _terminalSkillCaptureActive(st);
  if (!_terminalSkillPickerVisibleFor(id)) {
    if (!capturing) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      _terminalSkillCancelCapture(id);
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      _terminalSkillFlushCapture(id);
      return false;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      return true;
    }
    return false;
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    _terminalSkillMove(id, 1);
    return true;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    _terminalSkillMove(id, -1);
    return true;
  }
  if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault();
    _terminalSkillSelect(id, _terminalSkillPickerIdx);
    return true;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    _terminalSkillCancelCapture(id);
    return true;
  }
  return false;
}

function _terminalSkillHandleInputBeforeForward(id, data) {
  const s = state.sessions.get(id);
  if (_terminalSkillAbortForCodexNativeInput(id, data)) return false;
  if (!s || !s.term || !_terminalSkillEnabledForSession(s)) return false;
  const text = String(data || '');
  if (!text) return false;
  const st = _terminalSkillState(s);

  if (text.length !== 1) {
    const printableWord = /^[^\s\x00-\x1f\x7f]+$/.test(text);
    const nextDraft = st.draft + text;
    const trigger = _terminalSkillFindTrigger(nextDraft);
    const startsNewTrigger = trigger && trigger.idx >= st.draft.length && (trigger.char === '$' || trigger.char === '/');
    if (printableWord && (_terminalSkillCaptureActive(st) || startsNewTrigger)) {
      for (const ch of text) _terminalSkillHandleInputBeforeForward(id, ch);
      return true;
    }
    // Bulk paste should go straight to the PTY. It can contain Markdown paths,
    // XML-ish image blocks, or shell snippets that look like skill triggers.
    // Opening CTM autocomplete for those pastes is noisy and can overlap the TUI.
    if (_terminalSkillCaptureActive(st)) _terminalSkillFlushCapture(id);
    _terminalSkillHide(id);
    return false;
  }

  const ch = text;
  if (ch === '\x7f' || ch === '\b') {
    if (!_terminalSkillCaptureActive(st)) return false;
    st.pending = st.pending.slice(0, -1);
    st.draft = st.draft.slice(0, st.captureStart) + st.pending;
    if (!st.pending) {
      _terminalSkillClearCapture(st);
      _terminalSkillHide(id);
    } else {
      _terminalSkillMaybeShow(id);
    }
    return true;
  }

  if (ch < ' ' || ch === '\t') return false;
  if (/\s/.test(ch)) {
    if (_terminalSkillCaptureActive(st)) _terminalSkillFlushCapture(id);
    return false;
  }

  if (_terminalSkillCaptureActive(st)) {
    st.pending += ch;
    st.draft = st.draft.slice(0, st.captureStart) + st.pending;
    _terminalSkillMaybeShow(id);
    return true;
  }

  const nextDraft = st.draft + ch;
  const trigger = _terminalSkillFindTrigger(nextDraft);
  if (trigger && trigger.idx === st.draft.length && (trigger.char === '$' || trigger.char === '/')) {
    st.draft = nextDraft;
    st.pending = ch;
    st.captureStart = trigger.idx;
    st.trigger = trigger;
    _terminalSkillMaybeShow(id);
    return true;
  }

  return false;
}

function _terminalInputPayloadCanRepeatQuickly(data) {
  const text = String(data || '');
  if (!text) return false;
  if (text === '\t' || text === '\r' || text === '\n' || text === '\x7f' || text === '\b') return true;
  if (/^\x1b(?:\[[0-9;?]*[ABCDHF]|\[[0-9;?]*~|O[ABCDHF])$/.test(text)) return true;
  return false;
}

function _createTerminalStub(id) {
  if (state.sessions.has(id)) return; // already exists
  const container = document.createElement('div');
  container.className = 'term-container';
  container.id = `term-${id}`;
  container.dataset.sessionId = id;
  document.getElementById('terminal-area').appendChild(container);
  const stub = {
    _id: id,
    term: null,
    fitAddon: null,
    container,
    needsTerminal: true,  // signal to activateTab
    needsFontRefresh: true,
    writer: { queue: '', scheduled: false, followMode: true, _userScrollLocked: false,
              _chunking: false, _lastInputAt: 0 },
  };
  _sessionViewState(stub, id);
  state.sessions.set(id, stub);
}

function _isInlineInputEchoFrame(data) {
  if (typeof data !== 'string' || !data) return false;
  // The direct-write path is only for server echo of typed characters. Codex
  // often emits small final-answer/redraw chunks immediately after Enter; those
  // include CR/LF or ANSI controls and must go through the normal parsed-write
  // callback so follow-bottom uses the post-parse cursor and viewport.
  if (/[\r\n\x1b\f\v]/.test(data)) return false;
  return data.length <= 10 || _visibleEchoChars(data).length <= 64;
}

function _terminalBufferHasMeaningfulContent(s, limit) {
  if (!s || !s.term || !s.term.buffer || !s.term.buffer.active) return false;
  const buf = s.term.buffer.active;
  const scanTo = Math.min(buf.length || 0, limit || 200);
  for (let r = 0; r < scanTo; r++) {
    const line = buf.getLine(r);
    if (line && line.translateToString(true).trim()) return true;
  }
  return false;
}

function _terminalHasAnyViewportRowContent(s) {
  if (!s || !s.term || !s.term.buffer || !s.term.buffer.active) return false;
  const buf = s.term.buffer.active;
  const rows = Math.max(0, Number(s.term.rows || 0));
  if (!rows) return false;
  const viewportY = Number(buf.viewportY);
  const baseY = Number(buf.baseY);
  const start = Math.max(0, Number.isFinite(viewportY) ? viewportY : (Number.isFinite(baseY) ? baseY : 0));
  const end = Math.min(Number(buf.length || 0) || 0, start + rows);
  for (let r = start; r < end; r++) {
    const line = buf.getLine(r);
    if (line && line.translateToString(true).trim()) return true;
  }
  return false;
}

function _terminalMeaningfulContentForHotReuse(s) {
  return _switchIdentitySnapshotEnabled()
    ? _terminalHasAnyViewportRowContent(s)
    : _terminalBufferHasMeaningfulContent(s, 120);
}

function _terminalVisibleViewportContentStats(s, limit) {
  const empty = { nonBlank: 0, printableChars: 0, rows: 0, first: '', last: '' };
  if (!s || !s.term || !s.term.buffer || !s.term.buffer.active) return empty;
  const buf = s.term.buffer.active;
  const rowCount = Math.max(0, Number(s.term.rows || 0) || 0);
  const maxRows = Math.max(0, Math.min(rowCount || 0, Number(limit || rowCount || 0) || 0));
  if (!maxRows) return empty;
  const viewportY = Number(buf.viewportY);
  const baseY = Number(buf.baseY);
  const start = Math.max(0, Number.isFinite(viewportY) ? viewportY : (Number.isFinite(baseY) ? baseY : 0));
  const end = Math.min(Number(buf.length || 0) || 0, start + maxRows);
  const stats = { ...empty, rows: Math.max(0, end - start) };
  for (let r = start; r < end; r++) {
    const line = buf.getLine(r);
    const text = line ? line.translateToString(true).trim() : '';
    if (!text) continue;
    stats.nonBlank += 1;
    stats.printableChars += text.replace(/\s+/g, '').length;
    if (!stats.first) stats.first = text;
    stats.last = text;
  }
  return stats;
}

function _terminalVisibleViewportHasProtectableContent(s, limit) {
  // A viewport holding ONLY CTM's own restore placeholder ("Restoring session
  // output..." / "Loading the latest terminal snapshot...") is not content worth
  // protecting — it's our own filler text, not something the user or agent wrote.
  // Counting it as protectable made a COMPOSED snapshot arriving over a placeholder-
  // only idle terminal misclassify as 'history' (frames-own-the-viewport) instead of
  // 'cold' (apply), which skips writing the snapshot into the buffer and leaves an
  // idle session's pane permanently blank (no frame ever arrives to fill it — that
  // path assumes a RUNNING session whose frame stream owns the viewport).
  if (s && (s._restorePlaceholderActive || _terminalBufferLooksLikeRestorePlaceholder(s))) return false;
  const stats = _terminalVisibleViewportContentStats(s, limit);
  if (stats.printableChars >= 18) return true;
  return stats.nonBlank >= 3 && stats.printableChars >= 12;
}

function _terminalBufferLooksLikeRestorePlaceholder(s) {
  if (!s || !s.term || !s.term.buffer || !s.term.buffer.active) return false;
  const buf = s.term.buffer.active;
  const lines = [];
  const scanTo = Math.min(buf.length || 0, 12);
  for (let r = 0; r < scanTo; r++) {
    const line = buf.getLine(r);
    if (line) lines.push(line.translateToString(true));
  }
  const text = lines.join('\n');
  return text.includes('Restoring session output') &&
    text.includes('Loading the latest terminal snapshot');
}

function _terminalDomLooksPaintable(s) {
  if (!s || !s.term || !s.container) return false;
  if (!s.container.classList.contains('active') && !(s._id && isSessionVisibleInSplit(s._id))) return false;
  const screen = s.container.querySelector('.xterm-screen');
  const xterm = s.container.querySelector('.xterm');
  if (!screen || !xterm) return false;
  try {
    const containerRect = s.container.getBoundingClientRect();
    const screenRect = screen.getBoundingClientRect();
    const xtermRect = xterm.getBoundingClientRect();
    return containerRect.width > 40 && containerRect.height > 40 &&
      screenRect.width > 40 && screenRect.height > 20 &&
      xtermRect.width > 40 && xtermRect.height > 20 &&
      s.term.cols > 0 && s.term.rows > 0;
  } catch {
    return false;
  }
}

function _hasReadyHotViewTupleForActivation(s, id, wasSubscribedBeforeActivation) {
  if (!s || !id || !_lastDeclaredView.ids.has(id)) return false;
  if (s._needsDeltaCatchup) return false;
  if (wasSubscribedBeforeActivation !== true) return false;
  if (s.needsAttach || s.needsTerminal || s._restorePlaceholderActive) return false;
  if (s._needsAuthoritativeSnapshot || s._serverDroppedOutput) return false;
  if (s.writer && s.writer._queueTruncated) return false;
  if (!_terminalMeaningfulContentForHotReuse(s)) return false;
  const v = _sessionViewState(s, id);
  if (!v || !v.lastReadyTuple) return false;
  return _terminalEpochTuplesEqual(_terminalEpochTuple(v), v.lastReadyTuple);
}

function _canReuseHotTerminalOnActivation(s, id, opts) {
  opts = opts || {};
  const reject = (reason) => {
    if (s) {
      s._hotActivationReuseCandidateLast = {
        ok: false,
        reason,
        at: Date.now(),
        activeTab: state.activeTab || '',
        needsTerminal: !!s.needsTerminal,
        needsAttach: !!s.needsAttach,
        restorePlaceholderActive: !!s._restorePlaceholderActive,
        needsAuthoritativeSnapshot: !!s._needsAuthoritativeSnapshot,
        serverDroppedOutput: !!s._serverDroppedOutput,
        queueTruncated: !!(s.writer && s.writer._queueTruncated),
        needsDeltaCatchup: !!s._needsDeltaCatchup,
        stateSyncAuthoritativeRecoveryPending: !!s._stateSyncAuthoritativeRecovery,
        meaningful: !!_terminalMeaningfulContentForHotReuse(s),
        hotRealtimeEligible: !!s._hotRealtimeEligible,
        subscribed: _lastDeclaredView.ids.has(id),
        inHotOrder: Array.isArray(state.terminalHotOrder) && state.terminalHotOrder.includes(id),
      };
    }
    return false;
  };
  const accept = (reason) => {
    if (s) s._hotActivationReuseCandidateLast = { ok: true, reason, at: Date.now() };
    return true;
  };
  if (!s || !s.term || s.meta?.type === 'memda') return reject('no-terminal-or-memda');
  if (s.needsTerminal || s.needsAttach || s._restorePlaceholderActive) return reject('terminal-not-ready');
  if (s._stateSyncAuthoritativeRecovery) return reject('state-sync-authoritative-recovery-pending');
  if (true
      && !_terminalGeometryInputLeaseCurrent(s)
      && !_terminalReadOnlyActivationProjection(s)) {
    return reject('geometry-authority-pending');
  }
  const freshness = window.StateSyncClient?.hotTerminalReuseDecision?.({
    needsAuthoritativeSnapshot: !!s._needsAuthoritativeSnapshot,
    serverDroppedOutput: !!s._serverDroppedOutput,
    needsDeltaCatchup: !!s._needsDeltaCatchup,
    queueTruncated: !!(s.writer && s.writer._queueTruncated),
    terminalGrid: { cols: s.term.cols, rows: s.term.rows },
    authoritativeGrid: s._stateSyncMirrorGrid,
  });
  if (freshness && !freshness.reusable) return reject(freshness.reason);
  if (!freshness && (s._needsAuthoritativeSnapshot || s._serverDroppedOutput)) {
    return reject('authoritative-snapshot-required');
  }
  if (!freshness && s._needsDeltaCatchup) return reject('delta-catchup-required');
  if (!_terminalMeaningfulContentForHotReuse(s)) return reject('no-meaningful-content');
  // Do not gate hot reuse on the DOM paint probe here. During real tab
  // activation, xterm may report a transient unpainted canvas for a frame even
  // though the buffer is healthy. Sending a fresh snapshot in that window is
  // exactly the stale-replay race hot reuse is meant to avoid; _reuseHotTerminal
  // forces the paint after activation, and the blank watchdog still handles
  // genuinely lost renderers.
  if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return reject('not-visible');
  // Preferred path: a hidden terminal that remained in the small hot-cache
  // subscription set is a live replica. No output was missed, so activation
  // should repaint and flush its local queue instead of requesting a snapshot.
  if (_hotRealtimeReplicaCurrent(s, id, opts.wasSubscribedBeforeActivation)) {
    return accept('hot-realtime-replica');
  }
  if (_hasReadyHotViewTupleForActivation(s, id, opts.wasSubscribedBeforeActivation)) {
    return accept('ready-hot-view-tuple');
  }
  return reject('no-reuse-signal');
}

function _hotActivationReuseReasonFreshEnoughForSnapshotBypass(s) {
  const reason = String(s && s._hotActivationReuseCandidateLast && s._hotActivationReuseCandidateLast.reason || '');
  return reason === 'hot-realtime-replica' ||
    reason === 'retained-hidden-buffer' ||
    reason === 'ready-hot-view-tuple';
}

function _codexTerminalHasPromptFooterCue(s) {
  if (!s || !s.term || !s.term.buffer || !s.term.buffer.active) return false;
  try {
    const buf = s.term.buffer.active;
    const start = Math.max(0, (buf.length || 0) - 80);
    const lines = [];
    for (let r = start; r < (buf.length || 0); r++) {
      const line = buf.getLine(r);
      if (line) lines.push(line.translateToString(true));
    }
    const tail = lines.join('\n');
    return /(?:^|\n)\s*›\s*(?:\n|$)/.test(tail) ||
      /\bgpt-[\w. -]+(?:fast|medium|slow)?\s*·\s*/i.test(tail) ||
      /\b(?:codex|gpt-[\w. -]+)\s+(?:low|medium|high|xhigh)\b/i.test(tail);
  } catch {
    return false;
  }
}
