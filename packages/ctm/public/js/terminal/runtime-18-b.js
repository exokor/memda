'use strict';

// Split (hand): terminal restore-fidelity / render-health helpers, moved verbatim out of
// runtime-18.js (near the 1500-line cap). Loaded immediately after runtime-18.js on every page
// that loads it; both are classic scripts sharing the same global scope.

function _capTerminalRestoreTextSize(text) {
  const raw = String(text || '');
  if (raw.length <= TERMINAL_RESTORE_TEXT_MAX_BYTES) return raw;
  const tailStart = raw.length - TERMINAL_RESTORE_TEXT_MAX_BYTES;
  const boundary = raw.indexOf('\r\n', tailStart);
  return boundary >= 0 && boundary < raw.length ? raw.slice(boundary + 2) : raw.slice(tailStart);
}

function _restoreSavedScrollbackText(s, onDone) {
  if (!s || !s.term || !s._savedScrollbackText) { if (onDone) onDone(); return; }
  // This is a consumption of the saved text — re-stamp so the release sweep's
  // 8s window restarts from here rather than from the original capture.
  s._savedScrollbackUsedAt = Date.now();
  const text = _capTerminalRestoreTextSize(
    _stripLeakedTerminalRestoreArtifacts(s._savedScrollbackText) + '\r\n',
  );
  const skip = _maybeSkipDuplicateTerminalRestore(s, text, {
    kind: 'saved-scrollback',
    source: 'saved-scrollback',
    cols: s.term.cols,
    rows: s.term.rows,
  });
  if (skip) {
    _terminalRenderCheckFullyRendered(s, 'saved-scrollback-duplicate-skip');
    if (onDone) onDone(skip);
    return;
  }
  s._restorePlaceholderActive = false;
  _prepareTerminalForLocalTextRestore(s, 'saved-scrollback');
  const restoreSig = _terminalRestoreDataSignature(text, {
    kind: 'saved-scrollback',
    cols: s.term.cols,
    rows: s.term.rows,
  });
  const plainSig = _terminalRestorePlainSignature(text);
  // 'saved-scrollback' is an unchunked write with no size bound anywhere on
  // _savedScrollbackText — span it so later changes (chunkedWrite migration, capture-time cap)
  // can prove the win.
  const _applySpan = (window.CTM_APPLY_SPAN !== false && window.CTMApplySpan)
    ? window.CTMApplySpan.span('saved-scrollback', text.length, { sessionId: s._id })
    : null;
  const _onSavedScrollbackWriteDone = () => {
    if (_applySpan) _applySpan.end();
    _recordTerminalRestoreApplied(s, restoreSig, 'saved-scrollback', plainSig);
    if (onDone) onDone({ skipped: false, signature: restoreSig });
  };
  // Route through chunkedWrite (8ms slice budget) instead of one unchunked
  // term.write; flag off restores the old raw write for a quick kill-switch.
  if (_chunkAllActivationWritesEnabled()) {
    chunkedWrite(s, _localTextRestoreReplay(text), _onSavedScrollbackWriteDone, { source: 'saved-scrollback' });
  } else {
    _terminalWriteTracked(s, _localTextRestoreReplay(text), 'saved-scrollback', _onSavedScrollbackWriteDone);
  }
}

function _terminalRestoreHash(text) {
  const raw = String(text || '');
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function _terminalRestoreDataSignature(data, opts) {
  opts = opts || {};
  const text = String(data || '');
  const cols = Number(opts.cols) || 0;
  const rows = Number(opts.rows) || 0;
  const kind = opts.kind || 'snapshot';
  return [kind, cols + 'x' + rows, text.length, _terminalRestoreHash(text)].join(':');
}

function _terminalRestorePlainSignature(data) {
  const text = _stripLeakedTerminalRestoreArtifacts(data)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, (seq) => {
      const final = seq[seq.length - 1];
      return (final === 'H' || final === 'f' || final === 'J' || final === 'K') ? '\n' : '';
    })
    .replace(/\x1bc/g, '\n')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  const lines = text.split('\n').map(line => line.replace(/\s+$/g, ''));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const normalized = lines.join('\n');
  if (!normalized.trim()) return '';
  return [lines.length, normalized.length, _terminalRestoreHash(normalized)].join(':');
}

function _terminalBufferRestoreSignature(s) {
  if (!s || !s.term || !s.term.buffer || !s.term.buffer.active) return '';
  const buf = s.term.buffer.active;
  const indexes = [];
  const len = Number(buf.length || 0);
  if (_restoreSigV2Enabled()) {
    const viewportStart = Math.max(0, Number(buf.viewportY || 0));
    const viewportEnd = Math.min(len, viewportStart + Math.max(1, Number(s.term.rows || 0)));
    const selected = new Set();
    for (let i = viewportStart; i < viewportEnd; i++) selected.add(i);
    for (let i = Math.max(0, len - 200); i < len; i++) selected.add(i);
    indexes.push(...selected);
    indexes.sort((a, b) => a - b);
  } else {
    for (let i = 0; i < len; i++) indexes.push(i);
  }
  const lines = [];
  for (const i of indexes) {
    const line = buf.getLine(i);
    lines.push(line ? line.translateToString(true).replace(/\s+$/g, '') : '');
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const text = lines.join('\n');
  return [
    (s.term.cols || 0) + 'x' + (s.term.rows || 0),
    lines.length,
    text.length,
    _terminalRestoreHash(text),
  ].join(':');
}

function _terminalBufferPlainSignature(s) {
  if (!s || !s.term || !s.term.buffer || !s.term.buffer.active) return '';
  const buf = s.term.buffer.active;
  const len = Number(buf.length || 0);
  const indexes = [];
  if (_restoreSigV2Enabled()) {
    const selected = new Set();
    const viewportStart = Math.max(0, Number(buf.viewportY || 0));
    for (let i = viewportStart; i < Math.min(len, viewportStart + Math.max(1, Number(s.term.rows || 0))); i++) selected.add(i);
    for (let i = Math.max(0, len - 200); i < len; i++) selected.add(i);
    indexes.push(...selected);
    indexes.sort((a, b) => a - b);
  } else {
    for (let i = 0; i < len; i++) indexes.push(i);
  }
  const lines = [];
  for (const i of indexes) {
    const line = buf.getLine(i);
    lines.push(line ? line.translateToString(true).replace(/\s+$/g, '') : '');
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const normalized = lines.join('\n');
  if (!normalized.trim()) return '';
  return [lines.length, normalized.length, _terminalRestoreHash(normalized)].join(':');
}

function _terminalBufferPlainStats(s) {
  if (!s || !s.term || !s.term.buffer || !s.term.buffer.active) return null;
  const buf = s.term.buffer.active;
  const len = Number(buf.length || 0);
  const start = _restoreSigV2Enabled() ? Math.max(0, len - 200) : 0;
  const lines = [];
  for (let i = start; i < len; i++) {
    const line = buf.getLine(i);
    lines.push(line ? line.translateToString(true).replace(/\s+$/g, '') : '');
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const text = lines.join('\n');
  const base = _terminalPlainTextStats(text);
  return {
    ...base,
    lines: lines.length,
    text,
    hasExitBanner: /\[Process exited with code \d+\]/.test(text),
  };
}

function _terminalStatsSevereRegression(candidate, baseline) {
  if (!candidate || !baseline) return false;
  const baselineLines = Number(baseline.nonBlank || baseline.lines || 0);
  const baselineChars = Number(baseline.printableChars || 0);
  const candidateLines = Number(candidate.nonBlank || candidate.lines || 0);
  const candidateChars = Number(candidate.printableChars || 0);
  if (baselineLines < 6 || baselineChars < 300) return false;
  if (candidateChars < 80 && candidateLines <= 3) return true;
  const lostManyLines = candidateLines < Math.max(2, Math.floor(baselineLines * 0.35));
  const lostManyChars = candidateChars < Math.floor(baselineChars * 0.45);
  return lostManyLines && lostManyChars;
}

function _terminalStatsMeaningfullyHealthier(candidate, baseline) {
  if (!candidate) return false;
  if (!baseline) return true;
  const candidateLines = Number(candidate.nonBlank || candidate.lines || 0);
  const candidateChars = Number(candidate.printableChars || 0);
  const baselineLines = Number(baseline.nonBlank || baseline.lines || 0);
  const baselineChars = Number(baseline.printableChars || 0);
  return candidateLines >= Math.max(2, Math.floor(baselineLines * 0.8)) &&
    candidateChars >= Math.max(80, Math.floor(baselineChars * 0.75));
}

function _terminalTextFinalCueScore(text) {
  const raw = String(text || '');
  let score = 0;
  if (/\bWhat changed\s*:/i.test(raw)) score += 1;
  if (/\b(?:Verified|Validated)\s*:/i.test(raw)) score += 1;
  if (/\bFinal summary\s*:/i.test(raw)) score += 1;
  if (/\b(?:Committed|Merged|Validation|Review-Notes)\b/i.test(raw)) score += 1;
  if (/\[Process exited with code \d+\]/.test(raw)) score += 2;
  return score;
}

function _terminalSnapshotHealthStats(data) {
  const stats = _terminalAnsiTextStats(data);
  const text = _stripAnsiForActivity(data || '').replace(/\u00a0/g, ' ');
  return {
    ...stats,
    text,
    finalCueScore: _terminalTextFinalCueScore(text),
  };
}

function _terminalVisibleHealthStats(s) {
  const stats = _terminalBufferPlainStats(s);
  if (!stats) return null;
  return {
    ...stats,
    finalCueScore: _terminalTextFinalCueScore(stats.text || ''),
  };
}

function _terminalLastGoodRenderFresh(s, now = Date.now()) {
  const last = s && s._terminalLastGoodRender;
  return !!(last && last.at && now - last.at < TERMINAL_RENDER_HEALTH_BASELINE_TTL_MS);
}

function _recordTerminalRenderHealthBaseline(s, reason, opts) {
  if (!s || !s.term || s._restorePlaceholderActive) return null;
  opts = opts || {};
  const stats = _terminalVisibleHealthStats(s);
  if (!stats || stats.nonBlank < 2 || stats.printableChars < 40) return s._terminalLastGoodRender || null;
  const existing = _terminalLastGoodRenderFresh(s) ? s._terminalLastGoodRender : null;
  if (!opts.force && existing && _terminalStatsSevereRegression(stats, existing.stats)) {
    s._terminalRenderHealthBaselineRejectedAt = Date.now();
    s._terminalRenderHealthBaselineRejectedReason = reason || 'visible-regression';
    return existing;
  }
  const rawSnapshot = opts.rawSnapshot ? String(opts.rawSnapshot) : '';
  const text = String(stats.text || '');
  const entry = {
    at: Date.now(),
    reason: reason || 'visible-terminal',
    source: opts.source || '',
    stats,
    plainSig: _terminalBufferPlainSignature(s),
    restoreSig: _terminalBufferRestoreSignature(s),
    rawSnapshot: rawSnapshot && rawSnapshot.length <= TERMINAL_RENDER_HEALTH_BASELINE_MAX_CHARS ? rawSnapshot : '',
    text: text.length <= TERMINAL_RENDER_HEALTH_BASELINE_MAX_CHARS ? text : text.slice(-TERMINAL_RENDER_HEALTH_BASELINE_MAX_CHARS),
    cols: s.term.cols || 0,
    rows: s.term.rows || 0,
  };
  s._terminalLastGoodRender = entry;
  return entry;
}

function _scheduleTerminalRenderHealthBaseline(s, reason, opts) {
  const run = () => {
    s._terminalRenderHealthIdleHandle = null;
    _recordTerminalRenderHealthBaseline(s, reason, opts);
  };
  if (s._terminalRenderHealthIdleHandle != null) {
    try { cancelIdleCallback(s._terminalRenderHealthIdleHandle); } catch {
      /* expected: the handle may have come from requestIdleCallback OR the setTimeout
         fallback below, and the code doesn't track which — cancelIdleCallback throwing
         (or being undefined) on a setTimeout id is harmless, and clearTimeout right after
         covers the other case unconditionally. */
    }
    clearTimeout(s._terminalRenderHealthIdleHandle);
  }
  if (typeof requestIdleCallback === 'function') {
    s._terminalRenderHealthIdleHandle = requestIdleCallback(run, { timeout: 1000 });
  } else {
    s._terminalRenderHealthIdleHandle = setTimeout(run, 0);
  }
}

function _restoreTerminalLastGoodRender(s, baseline, reason, onDone) {
  if (!s || !s.term || !baseline) { if (onDone) onDone({ skipped: true }); return; }
  const restoreText = baseline.rawSnapshot || baseline.text || '';
  if (!restoreText) { if (onDone) onDone({ skipped: true }); return; }
  s._terminalRenderHealthRollbackAt = Date.now();
  s._terminalRenderHealthRollbackReason = reason || 'render-health-regression';
  const source = 'terminal-render-health-restore';
  const replay = TERMINAL_FULL_RESET_WITH_SCROLLBACK + (baseline.rawSnapshot ? baseline.rawSnapshot : String(restoreText).replace(/\n/g, '\r\n') + '\r\n');
  const _onRollbackWriteDone = () => {
    _recordTerminalRenderHealthBaseline(s, source, {
      source,
      rawSnapshot: baseline.rawSnapshot || '',
      force: true,
    });
    if (onDone) onDone({ skipped: false });
  };
  // Route through chunkedWrite (8ms slice budget) instead of one unchunked
  // reset+rewrite; flag off restores the old raw write.
  if (_chunkAllActivationWritesEnabled()) {
    chunkedWrite(s, replay, _onRollbackWriteDone, { source: 'render-health-rollback' });
  } else {
    _terminalWriteTracked(s, replay, source, _onRollbackWriteDone);
  }
}

function _snapshotWouldRegressTerminalRenderHealth(s, msg, restoreSource) {
  if (!s || !s.term || !msg || !msg.data || msg.interim) return '';
  if (_snapshotSourceIsFinalExit(restoreSource)) return '';
  // A frame-owned snapshot intentionally contains H only. Its live status,
  // composer, and final-answer cues arrive in the forced keyframe triggered by
  // restore-applied, so judging this intermediate payload as a complete screen
  // would reject the protocol before L can land.
  if (msg.frameOwnedViewport) return '';
  if (s._restorePlaceholderActive) return '';
  if (s._serverDroppedOutput || s._needsAuthoritativeSnapshot || s._needsLifecycleSnapshot) return '';
  const visibleBaseline = _recordTerminalRenderHealthBaseline(s, 'before-snapshot:' + (restoreSource || 'snapshot'));
  const visibleStats = _terminalVisibleHealthStats(s);
  const baseline = _terminalLastGoodRenderFresh(s) ? s._terminalLastGoodRender : visibleBaseline;
  const baselineStats = baseline && baseline.stats ? baseline.stats : visibleStats;
  if (!baselineStats) return '';
  const snapshotStats = _terminalSnapshotHealthStats(msg.data);
  if (!snapshotStats || !snapshotStats.printableChars) return '';
  const source = String(restoreSource || '');
  const automaticRestore = source === 'clean-snapshot' ||
    source === 'reflow' ||
    source.includes('attach') ||
    source.includes('snapshot') ||
    source.includes('cache') ||
    !source;
  if (!automaticRestore) return '';
  if (_terminalStatsSevereRegression(snapshotStats, baselineStats)) {
    return snapshotStats.printableChars < 80
      ? 'tiny-snapshot-over-meaningful-terminal'
      : 'short-snapshot-over-meaningful-terminal';
  }
  if (baselineStats.finalCueScore >= 2 &&
      snapshotStats.finalCueScore < baselineStats.finalCueScore &&
      !_terminalStatsMeaningfullyHealthier(snapshotStats, baselineStats)) {
    return 'snapshot-loses-final-cues';
  }
  return '';
}

function _snapshotPostRestoreRenderHealthRegression(s, msg, restoreSource, baseline) {
  if (!s || !s.term || !msg || msg.interim) return '';
  if (_snapshotSourceIsFinalExit(restoreSource)) return '';
  // Authoritative reconcile repair — never roll back (see _snapshotSourceIsReconcile).
  if (_snapshotSourceIsReconcile(restoreSource, msg)) return '';
  if (!baseline || !baseline.stats) return '';
  const currentStats = _terminalVisibleHealthStats(s);
  if (!currentStats) return '';
  if (_terminalStatsSevereRegression(currentStats, baseline.stats)) {
    return 'post-restore-visible-regression';
  }
  if (baseline.stats.finalCueScore >= 2 &&
      currentStats.finalCueScore < baseline.stats.finalCueScore &&
      !_terminalStatsMeaningfullyHealthier(currentStats, baseline.stats)) {
    return 'post-restore-final-cue-regression';
  }
  return '';
}

function _terminalRestoreForceRequested(s, opts) {
  opts = opts || {};
  if (opts.force) return true;
  if (_snapshotSourceIsFinalExit(opts.source) || _snapshotSourceIsFinalExit(opts.kind)) return true;
  if (opts.source === 'reflow') return true;
  return false;
}

function _terminalRestoreFidelity(source) {
  const label = String(source || 'snapshot');
  if (label === 'saved-scrollback') return 'saved-scrollback';
  if (label === 'interim-snapshot') return 'interim-snapshot';
  return 'full-snapshot';
}

function _maybeSkipDuplicateTerminalRestore(s, data, opts, signatures) {
  if (!s || !s.term || !data) return null;
  opts = opts || {};
  signatures = signatures || {};
  if (_terminalRestoreForceRequested(s, opts)) return null;
  if (s._restorePlaceholderActive) return null;
  if (!_terminalBufferHasMeaningfulContent(s)) return null;
  const restoreSig = signatures.restoreSig || _terminalRestoreDataSignature(data, opts);
  const plainSig = signatures.plainSig || _terminalRestorePlainSignature(data);
  const exactPrior = s._terminalRestoreAppliedByDataSig && s._terminalRestoreAppliedByDataSig[restoreSig];
  const plainPrior = plainSig && s._terminalRestoreAppliedByPlainSig && s._terminalRestoreAppliedByPlainSig[plainSig];
  if (!exactPrior && plainPrior) {
    const nextSource = opts.source || opts.kind || 'snapshot';
    if (_terminalRestoreFidelity(plainPrior.source) !== _terminalRestoreFidelity(nextSource)) return null;
  }
  const prior = exactPrior || plainPrior;
  if (!prior) return null;
  if (!_switchIdentityFastpathFreshnessOk(s, prior)) return null;
  const visibleSig = _terminalBufferRestoreSignature(s);
  const visiblePlainSig = _terminalBufferPlainSignature(s);
  const visibleExactMatch = !!(visibleSig && visibleSig === prior.visibleSig);
  const visiblePlainMatch = !!(plainSig && visiblePlainSig && visiblePlainSig === plainSig);
  if (!visibleExactMatch && !visiblePlainMatch) return null;
  if (!visiblePlainMatch && (prior.termCols !== s.term.cols || prior.termRows !== s.term.rows)) return null;
  s._snapshotRestoreSkipCount = Number(s._snapshotRestoreSkipCount || 0) + 1;
  s._snapshotRestoreLastSkippedAt = Date.now();
  s._snapshotRestoreLastSkippedSource = opts.source || opts.kind || 'snapshot';
  return { skipped: true, signature: restoreSig, visibleSig };
}
