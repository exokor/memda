'use strict';

function _stateSyncRecentOutputActivity(s, now) {
  const lastWriteAt = Math.max(
    Number(s._lastTerminalWriteAt || 0),
    Number(s.writer && s.writer._lastTerminalWriteAt || 0)
  );
  return !!lastWriteAt && (now - lastWriteAt) < STATE_SYNC_WATCHDOG_RECENT_OUTPUT_MS;
}

function _checkStateSyncFrameLivenessWatchdog(s, id, fpChanged) {
  if (!s || !window.StateSyncClient || typeof window.StateSyncClient.frameLivenessWatchdogDecision !== 'function') return;
  // Hidden tabs can't render: rAF is paused and timers are clamped to ~1/min in a
  // backgrounded tab, so a rendered frame can never land inside the stale window while hidden.
  // Firing rescue keyframes at a tab that structurally cannot apply them is pure waste and can
  // start a self-sustaining loop that keeps filling session_diagnostics. Record the skip so
  // visibilitychange can schedule one deferred wake-check instead of silently abandoning a
  // genuinely frozen viewport.
  const hidden = document.hidden === true || document.visibilityState === 'hidden';
  if (hidden) {
    s._stateSyncWatchdogSkippedHiddenAt = Date.now();
    return;
  }
  const frameOwned = window.CTM_STATE_SYNC === true && Number(s._stateSyncLastRenderedSeq || 0) > 0;
  if (!frameOwned) return;
  const now = Date.now();
  // Judge the PREVIOUS firing's productivity on the first tick after it: if no frame has
  // rendered since that firing, escalate the backoff (frameLivenessWatchdogDecision doubles the
  // throttle per consecutive unproductive firing). `onRendered` resets the counter to 0 the moment
  // ANY frame renders, so a rescue that actually works un-escalates immediately. The
  // lastEvaluatedAt guard makes each firing judged exactly once, on the tick right after it.
  if (s._stateSyncWatchdogFiredAt && s._stateSyncWatchdogFiredAt !== s._stateSyncWatchdogLastEvaluatedAt) {
    s._stateSyncWatchdogLastEvaluatedAt = s._stateSyncWatchdogFiredAt;
    if (Number(s._contentAppliedSeq || 0) <= Number(s._stateSyncWatchdogAppliedSeqAtFire || 0)) {
      s._stateSyncWatchdogUnproductiveCount = Number(s._stateSyncWatchdogUnproductiveCount || 0) + 1;
    }
  }
  const lastRenderedAt = window.CTM_CONTENT_PAINT_CLOCK !== false
    ? Number(s._contentPaintAt || 0)
    : Number(s._stateSyncLastRenderedAt || 0);
  const absoluteFrameDrought = lastRenderedAt > 0 && now - lastRenderedAt >= 30000;
  const decision = window.StateSyncClient.frameLivenessWatchdogDecision({
    frameOwned,
    hidden,
    generating: _isSessionStreaming(s) && _stateSyncRecentOutputActivity(s, now),
    fpChanged: !!fpChanged || absoluteFrameDrought,
    lastRenderedAt,
    now,
    lastWatchdogFiredAt: Number(s._stateSyncWatchdogFiredAt) || 0,
    unproductiveCount: Number(s._stateSyncWatchdogUnproductiveCount) || 0,
  }, { staleMs: STATE_SYNC_WATCHDOG_STALE_MS, throttleMs: STATE_SYNC_WATCHDOG_THROTTLE_MS });
  if (decision !== 'trigger') return;
  s._stateSyncWatchdogFiredAt = now;
  s._stateSyncWatchdogAppliedSeqAtFire = Number(s._contentAppliedSeq || 0);
  const idleMs = lastRenderedAt ? now - lastRenderedAt : -1;
  // The watchdog keyframe heal is deleted -- inferring the server is
  // behind from a client-side stale-frame timer and asking for a keyframe unprompted is exactly
  // the heal-loop class this change removes. The watchdog is now report-only: escalation is always
  // 'report', and the diagnostic row below is the one signal it emits.
  console.warn('[state-sync] frame-liveness watchdog fired session=' + String(id).slice(0, 8) + ' idleMs=' + idleMs);
  _reportRenderRecoveryObservation({ sessionId: id, reason: 'state-sync-watchdog' });
  send({
    type: 'client-diag', id, event: 'state-sync-watchdog',
    details: {
      sessionId: String(id || ''),
      watchdogReason: absoluteFrameDrought
        ? 'last-rendered-absolute'
        : (_isSessionStreaming(s) ? 'generating' : 'fp-changed'),
      lastRenderedAgeMs: idleMs,
      mirrorCols: Number(s._stateSyncMirrorGrid && s._stateSyncMirrorGrid.cols) || 0,
      mirrorRows: Number(s._stateSyncMirrorGrid && s._stateSyncMirrorGrid.rows) || 0,
      termCols: Number(s.term && s.term.cols) || 0,
      termRows: Number(s.term && s.term.rows) || 0,
      unproductiveCount: Number(s._stateSyncWatchdogUnproductiveCount) || 0,
      escalation: 'report',
    },
  });
}

function _openStateSyncWakeWindow(activeId, hiddenAt) {
  if (!_stateSyncLongtaskObserver) return;
  _stateSyncWakeLongtasks = [];
  _stateSyncWakeWindowOpenUntil = Date.now() + STATE_SYNC_WAKE_WINDOW_MS;
  const hiddenForMs = hiddenAt ? Math.max(0, Date.now() - hiddenAt) : 0;
  if (_stateSyncWakeWindowTimer) clearTimeout(_stateSyncWakeWindowTimer);
  _stateSyncWakeWindowTimer = setTimeout(() => {
    _stateSyncWakeWindowTimer = null;
    _stateSyncWakeWindowOpenUntil = 0;
    const tasks = _stateSyncWakeLongtasks;
    _stateSyncWakeLongtasks = [];
    if (!tasks.length || !activeId) return;
    send({
      type: 'client-diag', id: activeId, event: 'wake-longtasks',
      details: {
        count: tasks.length,
        totalMs: Math.round(tasks.reduce((a, b) => a + b, 0)),
        maxMs: Math.round(Math.max(...tasks)),
        hiddenForMs,
      },
    });
  }, STATE_SYNC_WAKE_WINDOW_MS);
}

function _terminalFollowViewportTarget(s) {
  if (!s || !s.term) return 0;
  const buf = s.term.buffer.active;
  const baseY = buf.baseY || 0;
  const rows = s.term.rows || 0;
  if (rows <= 0) return baseY;

  const agentType = _clientAgentTypeForSession(s);
  if (agentType !== 'codex') return baseY;

  // Codex restores often carry a screen drawn at the previous PTY height. When
  // CTM opens a taller browser viewport, xterm appends blank screen rows below
  // the live prompt. Literal scrollToBottom then anchors those blanks, making
  // the input look stuck halfway up the terminal. Anchor the last meaningful
  // screen row at the viewport bottom when the blank tail is large.
  const screenStart = baseY;
  const screenEnd = baseY + rows - 1;
  let lastMeaningful = -1;
  for (let row = screenEnd; row >= screenStart; row--) {
    const line = buf.getLine(row);
    if (line && line.translateToString(true).trim()) {
      lastMeaningful = row;
      break;
    }
  }
  if (lastMeaningful < 0) return baseY;
  const idleFooter = _findCodexIdlePromptFooter(s, screenStart, screenEnd);
  const cursorAbs = baseY + (buf.cursorY || 0);
  const cursorStranded = _codexCursorIsStrandedBelowFooter(s, idleFooter);
  const anchor = cursorStranded ? Math.max(lastMeaningful, idleFooter.footerAbs) : Math.max(lastMeaningful, cursorAbs);
  const blankTailRows = screenEnd - anchor;
  const threshold = idleFooter && (cursorStranded || idleFooter.footerAbs >= anchor - 1)
    ? 2
    : Math.max(6, Math.floor(rows * 0.20));
  if (blankTailRows < threshold) return baseY;
  const target = Math.max(0, Math.min(baseY, anchor - rows + 1));
  if (_codexComposerInputActive(s) && _activeTerminalHasFocus(s)) return target;
  return _codexViewportHasPromptGaps(s, target) ? baseY : target;
}

function _codexViewportHasPromptGaps(s, start) {
  if (!s || !s.term) return false;
  const buf = s.term.buffer.active;
  const rows = s.term.rows || 0;
  if (rows <= 0) return false;
  const first = Math.max(0, start || 0);
  const last = first + rows - 1;
  let promptCount = 0;
  let maxBlankRun = 0;
  let currentBlankRun = 0;
  let seenText = false;
  for (let row = first; row <= last; row++) {
    const line = buf.getLine(row);
    const text = line ? line.translateToString(true) : '';
    const trimmed = text.trim();
    if (trimmed.startsWith('›')) promptCount += 1;
    if (trimmed) {
      if (seenText) maxBlankRun = Math.max(maxBlankRun, currentBlankRun);
      seenText = true;
      currentBlankRun = 0;
    } else if (seenText) {
      currentBlankRun += 1;
    }
  }
  const threshold = Math.max(8, Math.floor(rows * 0.18));
  return promptCount >= 2 && maxBlankRun >= threshold;
}

function _isCodexStatusFooterLine(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/^gpt-[\w.-]+\s+/i.test(t)) return true;
  if (/\b(x?high|medium|low)\b.*(?:\s[-·]\s|\bfast\b|[~/])/i.test(t)) return true;
  if (/^(?:o\d|claude|sonnet|opus|haiku|deepseek|gemini|qwen|llama|mistral|kimi|moonshot)\b/i.test(t) &&
      /(?:\b(?:x?high|medium|low|fast)\b|\s[-·]\s|[~/])/.test(t)) {
    return true;
  }
  return false;
}

function _findCodexIdlePromptFooter(s, startAbs, endAbs) {
  if (!s || !s.term) return null;
  const buf = s.term.buffer.active;
  const first = Math.max(0, startAbs || 0);
  const last = Math.max(first, endAbs || first);
  let promptAbs = -1;
  let footerAbs = -1;
  for (let row = first; row <= last; row++) {
    const line = buf.getLine(row);
    const text = line ? line.translateToString(true).trim() : '';
    if (!text) continue;
    if (text.startsWith('›')) {
      promptAbs = row;
      footerAbs = -1;
      continue;
    }
    if (promptAbs >= 0 && row - promptAbs <= 4 && _isCodexStatusFooterLine(text)) {
      footerAbs = row;
    }
  }
  return promptAbs >= 0 && footerAbs >= 0 ? { promptAbs, footerAbs } : null;
}

function _codexCursorIsStrandedBelowFooter(s, idleFooter) {
  if (!s || !s.term || !idleFooter) return false;
  const buf = s.term.buffer.active;
  const cursorAbs = (buf.baseY || 0) + (buf.cursorY || 0);
  if (cursorAbs <= idleFooter.footerAbs + 1) return false;
  const cursorLine = buf.getLine(cursorAbs);
  const cursorText = cursorLine ? cursorLine.translateToString(true).trim() : '';
  return !cursorText;
}

function _repairCodexIdleFooterCursor(s, onDone) {
  if (!s || !s.term) return false;
  if (_clientAgentTypeForSession(s) !== 'codex') return false;
  if (_terminalViewportHasCodexBusyStatus(s)) return false;
  const buf = s.term.buffer.active;
  const baseY = buf.baseY || 0;
  const rows = s.term.rows || 0;
  const idleFooter = _findCodexIdlePromptFooter(s, baseY, baseY + rows - 1);
  if (!_codexCursorIsStrandedBelowFooter(s, idleFooter)) return false;
  const row = Math.max(1, idleFooter.promptAbs - baseY + 1);
  const col = Math.max(1, Math.min(s.term.cols || 1, (buf.cursorX || 0) + 1));
  _terminalWriteTracked(s, '\x1b[' + row + ';' + col + 'H', 'codex-idle-footer-cursor', () => { if (onDone) onDone(); });
  return true;
}

function _codexNativeComposerHasVisibleSkillPickerAfterPrompt(s, promptAbs, firstAbs, lastAbs) {
  if (!s || !s.term) return false;
  const buf = s.term.buffer && s.term.buffer.active;
  if (!buf || typeof buf.getLine !== 'function') return false;
  const first = Math.max(0, Number.isFinite(firstAbs) ? Number(firstAbs) : promptAbs + 1);
  const last = Math.max(first, Number.isFinite(lastAbs) ? Number(lastAbs) : first);
  let optionCount = 0;
  let sawHeader = false;
  let sawHint = false;
  for (let row = Math.max(first, promptAbs + 1); row <= last; row += 1) {
    const line = buf.getLine(row);
    const text = line ? line.translateToString(true).trim() : '';
    if (!text) continue;
    if (_ctmCodexNativeSkillPickerHeaderLine(text)) sawHeader = true;
    if (_ctmCodexNativeSkillOptionRow(text)) optionCount += 1;
    if (_ctmCodexNativeSkillPickerHintLine(text)) sawHint = true;
    if (optionCount > 0 && (sawHeader || sawHint)) return true;
  }
  return false;
}

function _repairCodexNativeComposerCursor(s, opts) {
  opts = opts || {};
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return false;
  if (_codexSyntheticMaintenanceBlocked(s, 'codex-native-composer-cursor', '_codexNativeComposerCursorRepairBlockedReason', { allowNativePicker: true })) return false;
  if (_codexNativeComposerProviderNavigationActive(s)) return false;
  if (_codexNativeComposerProviderNavigationSettling(s)) return false;
  if (_terminalViewportHasCodexBusyStatus(s)) return false;
  if (_activeTerminalHasFocus(s) && !opts.allowFocused) return false;
  if (_terminalInputOwnsViewport(s) && _terminalRecentUserInputActive(s)) return false;
  const draft = String(_terminalInputDraftState(s)?.text || '');
  if (!draft || !_terminalInputDraftHasNativeCommandTrigger(draft)) return false;
  const allowFocusedInputHoldRepair = !!opts.allowFocused && !_terminalRecentUserInputActive(s);
  if (_terminalInputDisplayHoldActive(s) && !opts.allowDuringInputHold && !allowFocusedInputHoldRepair) return false;
  if (_terminalRecentUserInputActive(s) && !opts.allowDuringInputHold && !allowFocusedInputHoldRepair) return false;
  const buf = s.term.buffer && s.term.buffer.active;
  if (!buf || typeof buf.getLine !== 'function') return false;
  const cols = Math.max(1, Number(s.term.cols || 0));
  const rows = Math.max(1, Number(s.term.rows || 0));
  const baseY = Number(buf.baseY || 0);
  const viewportY = Number(buf.viewportY || baseY || 0);
  const first = Math.max(0, viewportY);
  const last = Math.max(first, Math.min(Number(buf.length || 0) - 1, viewportY + rows - 1));
  const normalize = (value) => String(value || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trimEnd();
  const draftNorm = normalize(draft);
  if (!draftNorm) return false;

  let prompt = null;
  const seenPromptStarts = new Set();
  for (let row = last; row >= first; row--) {
    const group = _ctmCodexWrappedPromptGroupAt(s, row, first, last);
    if (!group || seenPromptStarts.has(group.startRow)) continue;
    seenPromptStarts.add(group.startRow);
    row = group.startRow;
    const promptText = String(group.visibleDraft || '').replace(/\u00a0/g, ' ');
    const promptNorm = normalize(promptText);
    if (!promptNorm) continue;
    const prefixLen = Math.min(80, Math.max(1, Math.min(promptNorm.length, draftNorm.length)));
    const promptPrefix = promptNorm.slice(0, prefixLen);
    const draftPrefix = draftNorm.slice(0, prefixLen);
    if (promptPrefix !== draftPrefix && !promptNorm.startsWith(draftPrefix) && !draftNorm.startsWith(promptPrefix)) {
      continue;
    }
    const exactVisible = promptNorm === draftNorm;
    const visiblePrefixLen = Math.max(
      _ctmCommonPrefixLength(promptNorm, draftNorm),
      promptNorm.startsWith(draftNorm) ? draftNorm.length : 0,
      draftNorm.startsWith(promptNorm) ? promptNorm.length : 0
    );
    const score = (exactVisible ? 100000 : 0) + Math.min(visiblePrefixLen, draftNorm.length);
    const candidate = {
      absRow: group.startRow,
      col: group.promptCol,
      draftStartCol: group.draftStartCol,
      text: promptText,
      norm: promptNorm,
      wrappedEndRow: group.endRow,
      score,
    };
    if (!prompt || candidate.score > prompt.score ||
        (candidate.score === prompt.score && candidate.absRow < prompt.absRow)) {
      prompt = candidate;
    }
  }
  if (!prompt) return false;
  const hasVisibleSkillPicker = _codexNativeComposerHasVisibleSkillPickerAfterPrompt(s, prompt.absRow, first, last);
  const recentImageTokenDraft = _ctmCodexPromptHasImageToken(draft);
  const completionPrimeActive = Number(s._codexNativeCompletionPrimeUntil || 0) > Date.now();
  const visibleCompletion = completionPrimeActive &&
    _terminalInputDraftLooksLikeNativeCompletion(draft, prompt.text);
  const promptVisibleText = _ctmPromptDraftText(prompt.text || '');
  const promptVisibleNorm = _ctmPromptDraftNorm(promptVisibleText);
  const draftVisibleText = _ctmPromptDraftText(draft);
  const draftVisibleNorm = _ctmPromptDraftNorm(draftVisibleText);
  const promptPlainlyExtendsDraft = !!(
    draftVisibleNorm &&
    promptVisibleNorm &&
    promptVisibleNorm.startsWith(draftVisibleNorm) &&
    promptVisibleNorm.length > draftVisibleNorm.length &&
    !_terminalInputDraftLooksLikeNativeCompletion(draftVisibleText, promptVisibleText)
  );
  if (!hasVisibleSkillPicker && !recentImageTokenDraft && !visibleCompletion && !promptPlainlyExtendsDraft) return false;

  let targetDraftLength = draft.length;
  const promptVisibleSemanticLength = Math.max(
    Math.min(promptVisibleNorm.length, draft.length + 64),
    Math.min(promptVisibleText.replace(/\s+$/g, '').length, draft.length + 64)
  );
  if (visibleCompletion) {
    targetDraftLength = Math.max(draft.length, promptVisibleSemanticLength + 1);
  } else if (promptPlainlyExtendsDraft) {
    targetDraftLength = Math.max(draft.length, promptVisibleSemanticLength);
  }
  const targetLinearCol = Number(prompt.draftStartCol || (prompt.col + 2)) + targetDraftLength;
  const targetAbs = prompt.absRow + Math.floor(targetLinearCol / cols);
  const cursorAbs = baseY + Number(buf.cursorY || 0);
  const promptOwnedEndAbs = Math.max(Number(prompt.wrappedEndRow || prompt.absRow), targetAbs);
  if (cursorAbs >= prompt.absRow && cursorAbs <= promptOwnedEndAbs) {
    return false;
  }
  if (cursorAbs > promptOwnedEndAbs && !visibleCompletion && !promptPlainlyExtendsDraft && !recentImageTokenDraft) return false;
  if (targetAbs < first || targetAbs > last) return false;
  const targetX = targetLinearCol % cols;
  const cursorX = Number(buf.cursorX || 0);
  if (cursorAbs === targetAbs && Math.abs(cursorX - targetX) <= 1) return false;
  const cursorLine = buf.getLine(cursorAbs);
  const cursorText = cursorLine ? cursorLine.translateToString(true).trim() : '';
  const detachedByRows = Math.abs(cursorAbs - targetAbs) > 1;
  if (opts.requireDetachedRows && !detachedByRows) return false;
  if (!detachedByRows && cursorText) return false;
  const repairedAt = Number(s._codexNativeComposerCursorRepairedAt || 0);
  const latestTerminalWriteAt = Math.max(
    Number(s._lastTerminalWriteAt || 0),
    Number(s.writer && s.writer._lastTerminalWriteAt || 0)
  );
  if (repairedAt && latestTerminalWriteAt <= repairedAt && Date.now() - repairedAt < 1200) return false;

  const row = Math.max(1, targetAbs - baseY + 1);
  const col = Math.max(1, Math.min(cols, targetX + 1));
  const seq = '\x1b[' + row + ';' + col + 'H';
  const now = Date.now();
  if (repairedAt &&
      s._codexNativeComposerCursorRepairSeq === seq &&
      s._codexNativeComposerCursorRepairDraft === draft &&
      now - repairedAt < 1500) {
    return false;
  }
  if (repairedAt &&
      s._codexNativeComposerCursorRepairSeq === seq &&
      s._codexNativeComposerCursorRepairDraft === draft &&
      latestTerminalWriteAt <= repairedAt &&
      now - repairedAt < 1500) {
    return false;
  }
  if (_codexNativeComposerProviderNavigationSettling(s, now)) return false;
  if (_terminalInputOwnsViewport(s) && _terminalRecentUserInputActive(s)) return false;
  s._codexNativeComposerCursorRepairedAt = now;
  s._codexNativeComposerCursorRepairSeq = seq;
  s._codexNativeComposerCursorRepairDraft = draft;
  try {
    _requestTerminalPaintNudge(s, 'codex-native-composer-cursor', seq);
    _terminalWriteTracked(s, seq, 'codex-native-composer-cursor', () => {
      _flushTerminalPaintNudge(s, 'codex-native-composer-cursor');
      try { _alignXtermHelperTextareaToViewport(s); } catch {}
    });
    return true;
  } catch (_) {
    return false;
  }
}

function _alignXtermHelperTextareaToViewport(s) {
  if (!s || !s.term || !s.container) return;
  if (_clientAgentTypeForSession(s) !== 'codex') return;
  const buf = s.term.buffer.active;
  const baseY = buf.baseY || 0;
  const viewportY = buf.viewportY || 0;
  const visualRow = baseY + (buf.cursorY || 0) - viewportY;
  if (visualRow < 0 || visualRow >= (s.term.rows || 0)) return;
  const ta = s.container.querySelector('.xterm-helper-textarea');
  if (!ta) return;
  let cellHeight = 0;
  let cellWidth = 0;
  try {
    const cell = s.term._core?._renderService?.dimensions?.css?.cell || {};
    cellHeight = cell.height || 0;
    cellWidth = cell.width || 0;
  } catch {}
  if (!cellHeight || !cellWidth) {
    const screen = s.container.querySelector('.xterm-screen');
    if (screen) {
      const rect = screen.getBoundingClientRect();
      cellHeight = cellHeight || (s.term.rows ? rect.height / s.term.rows : 0);
      cellWidth = cellWidth || (s.term.cols ? rect.width / s.term.cols : 0);
    }
  }
  if (!cellHeight || !cellWidth) return;
  ta.style.left = ((buf.cursorX || 0) * cellWidth) + 'px';
  ta.style.top = (visualRow * cellHeight) + 'px';
  ta.style.height = cellHeight + 'px';
  ta.style.lineHeight = cellHeight + 'px';
}

// The one slot that replaces 14
// bare per-call align frames.
function _requestHelperTextareaAlign(s) {
  if (!s) return 0;
  return requestOwnerFrame(s, '_helperTextareaAlignRaf', function alignHelperTextarea() {
    _alignXtermHelperTextareaToViewport(s);
  });
}

function _markTerminalProgrammaticScroll(s, reason, ms) {
  if (!s || !s.writer) return;
  const now = Date.now();
  const until = now + (Number.isFinite(ms) ? ms : TERMINAL_PROGRAMMATIC_SCROLL_GRACE_MS);
  s.writer._programmaticScrollUntil = Math.max(Number(s.writer._programmaticScrollUntil || 0), until);
  s.writer._programmaticScrollReason = reason || s.writer._programmaticScrollReason || 'programmatic';
}

function _terminalProgrammaticScrollActive(s) {
  if (!s || !s.writer) return false;
  if (Number(s.writer._programmaticScrollDepth || 0) > 0) return true;
  return Date.now() < Number(s.writer._programmaticScrollUntil || 0);
}

function _markTerminalUserScrollInteraction(s, reason, ms) {
  if (!s || !s.writer) return;
  const until = Date.now() + (Number.isFinite(ms) ? ms : 1200);
  s.writer._userScrollInteractionUntil = Math.max(Number(s.writer._userScrollInteractionUntil || 0), until);
  s.writer._userScrollInteractionReason = reason || s.writer._userScrollInteractionReason || 'user-scroll';
}

function _terminalUserScrollInteractionActive(s) {
  return !!(s && s.writer && Date.now() < Number(s.writer._userScrollInteractionUntil || 0));
}

function _terminalUserScrollHoldActive(s) {
  return !!(s && s.writer && s.writer._userScrollLocked);
}

function _shouldTerminalAutoFollow(s) {
  if (!s || !s.term || !s.writer) return false;
  if (_terminalInputOwnsViewport(s)) return false;
  return !_terminalUserScrollHoldActive(s);
}

function _withProgrammaticTerminalScroll(s, fn, reason) {
  if (!s || !s.writer) {
    try { fn(); } catch {}
    return;
  }
  _markTerminalProgrammaticScroll(s, reason);
  s.writer._programmaticScrollDepth = (s.writer._programmaticScrollDepth || 0) + 1;
  try { fn(); } catch {}
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (!s.writer) return;
    s.writer._programmaticScrollDepth = Math.max(0, (s.writer._programmaticScrollDepth || 1) - 1);
  };
  setTimeout(release, 50);
  // One pending two-frame slot per writer; every call's own idempotent release is queued
  // and the slotted callback runs them all, so N calls still release N depth (and a release the
  // 50 ms timer already ran is a no-op).
  const pending = s.writer._programmaticScrollPendingReleases || (s.writer._programmaticScrollPendingReleases = []);
  pending.push(release);
  requestOwnerFrame(s.writer, '_programmaticScrollReleaseRaf', function releaseProgrammaticScroll() {
    for (const r of pending.splice(0)) r();
  }, { frames: 2 });
}

function _scrollTerminalToFollowBottom(s, opts) {
  opts = opts || {};
  if (!s || !s.term) return;
  if (_codexNativeDraftClearedViewportHoldActive(s)) return;
  // A focused prompt marker can also be an idle prompt stranded above a blank
  // tail. Recent input retains the conservative hold; the input-ownership
  // check below separately protects active drafts and native composer edits.
  if (_clientAgentTypeForSession(s) === 'codex' && _activeTerminalHasFocus(s)
      && _codexViewportHasPromptMarker(s) && _terminalRecentUserInputActive(s)) return;
  if (_terminalInputOwnsViewport(s)) return;
  if (_deferTerminalMutationForRenderController(s, 'scroll-follow-bottom', () => {
    if (_codexNativeComposerLayoutHoldActive(s)) {
      _scheduleCodexNativeComposerMaintenance(s, 'deferred-scroll-follow-bottom');
      return;
    }
    _scrollTerminalToFollowBottom(s, opts);
  }, { key: 'scroll-follow-bottom:' + (s._id || '') })) return;
  const target = _terminalFollowViewportTarget(s);
  _withProgrammaticTerminalScroll(s, () => {
    s.term.scrollToLine(target);
  });
  if (opts.deferAlign) {
    _repairCodexIdleFooterCursor(s, () => {});
    return;
  }
  const align = () => _requestHelperTextareaAlign(s);
  if (!_repairCodexIdleFooterCursor(s, align)) align();
}

function _isAtTerminalFollowBottom(s) {
  if (!s || !s.term) return false;
  const target = _terminalFollowViewportTarget(s);
  const buf = s.term.buffer.active;
  const viewportY = buf.viewportY || 0;
  const baseY = buf.baseY || 0;
  return Math.abs(viewportY - target) <= 1 || Math.abs(viewportY - baseY) <= 1;
}

function _clearStaleTerminalScrollLock(s) {
  if (!s || !s.term || !s.writer || s.writer._chunking) return false;
  if (s.writer._userScrollLocked && _isAtTerminalFollowBottom(s)) {
    s.writer._userScrollLocked = false;
    s.writer.followMode = true;
    return true;
  }
  if (!s.writer._userScrollLocked && !s.writer.followMode) {
    s.writer.followMode = true;
    return true;
  }
  return false;
}

function _findCodexInternalBlankGap(s) {
  if (!s || !s.term) return null;
  if (_clientAgentTypeForSession(s) !== 'codex') return null;
  const buf = s.term.buffer.active;
  const rows = s.term.rows || 0;
  const baseY = buf.baseY || 0;
  const viewportY = buf.viewportY || 0;
  const followTarget = _terminalFollowViewportTarget(s);
  const atWritableScreenBottom = Math.abs(viewportY - baseY) <= 1 ||
    Math.abs(viewportY - followTarget) <= 1 ||
    _shouldTerminalAutoFollow(s);
  if (rows < 20 || !atWritableScreenBottom) return null;

  const meaningful = [];
  let promptAbs = -1;
  let busyAbs = -1;
  let promptCount = 0;
  let hasNonStatusAfterPrompt = false;
  for (let offset = 0; offset < rows; offset++) {
    const abs = baseY + offset;
    const line = buf.getLine(abs);
    const text = line ? line.translateToString(true) : '';
    const trimmed = text.trim();
    if (trimmed.startsWith('›')) {
      promptAbs = abs;
      promptCount += 1;
    }
    if (_isCodexVisibleBusyTerminalLine(trimmed)) busyAbs = abs;
    if (trimmed) meaningful.push(abs);
  }
  if (promptAbs < 0 || meaningful.length < 2) return null;
  if (_codexHasActiveSkillPickerAfterPrompt(s, meaningful, promptAbs)) return null;
  const idleFooter = _findCodexIdlePromptFooter(s, baseY, baseY + rows - 1);
  const hasIdleFooterAfterPrompt = !!(idleFooter && idleFooter.promptAbs === promptAbs);
  // Codex can leave the same blank island while still running: the bottom
  // cluster is a Working line followed by the live prompt, not a model footer.
  const hasBusyPromptCluster = busyAbs >= 0 && Math.abs(promptAbs - busyAbs) <= 6;
  for (const abs of meaningful) {
    if (abs <= promptAbs) continue;
    const line = buf.getLine(abs);
    const text = line ? line.translateToString(true).trim() : '';
    if (!text) continue;
    if (_isCodexStatusFooterLine(text)) continue;
    hasNonStatusAfterPrompt = true;
    break;
  }
  if (!hasNonStatusAfterPrompt && promptCount < 2 && !hasIdleFooterAfterPrompt && !hasBusyPromptCluster) return null;

  let best = null;
  for (let i = 1; i < meaningful.length; i++) {
    const prev = meaningful[i - 1];
    const next = meaningful[i];
    if (next > promptAbs) break;
    const gapRows = next - prev - 1;
    if (!best || gapRows > best.gapRows) best = { startAbs: prev + 1, nextAbs: next, gapRows };
  }
  const threshold = (hasIdleFooterAfterPrompt || hasBusyPromptCluster) && !hasNonStatusAfterPrompt && promptCount < 2
    ? Math.max(5, Math.floor(rows * 0.12))
    : Math.max(8, Math.floor(rows * 0.18));
  if (!best || best.gapRows < threshold) return null;
  const keepRows = 2;
  const deleteRows = best.gapRows - keepRows;
  if (deleteRows <= 0) return null;
  return { startAbs: best.startAbs, deleteRows };
}

function _codexHasActiveSkillPickerAfterPrompt(s, meaningfulRows, promptAbs) {
  if (!s || !s.term || !Array.isArray(meaningfulRows)) return false;
  const buf = s.term.buffer.active;
  let optionCount = 0;
  let sawHeader = false;
  let sawHint = false;
  for (const abs of meaningfulRows) {
    if (abs <= promptAbs) continue;
    const line = buf.getLine(abs);
    const text = line ? line.translateToString(true).trim() : '';
    if (!text) continue;
    if (_ctmCodexNativeSkillPickerHeaderLine(text)) sawHeader = true;
    if (_ctmCodexNativeSkillOptionRow(text)) optionCount += 1;
    if (_ctmCodexNativeSkillPickerHintLine(text)) sawHint = true;
  }
  return optionCount > 0 && (sawHeader || sawHint);
}

function _compactCodexInternalBlankGap(s, onDone) {
  if (!s || !s.term || s._codexBlankGapCompacting) return false;
  if (_codexSyntheticMaintenanceBlocked(s, 'codex-blank-gap-compact', '_codexBlankGapCompactBlockedReason')) return false;
  if (_codexNativeComposerInputActive(s) && _activeTerminalHasFocus(s)) return false;
  if (_terminalInputDraftHasContent(s) && _activeTerminalHasFocus(s)) return false;
  if (_codexSubmittedPromptSettleActive(s)) return false;
  if (_terminalViewportHasCodexBusyStatus(s)) {
    if (_terminalWriteOrSyncActive(s)) return false;
    // Wait for xterm to finish the synchronized redraw before deleting rows;
    // otherwise we can fight the next ratatui frame and reintroduce tearing.
    const latestBusyAt = Math.max(
      Number(s._lastCodexBusyTerminalWriteAt || 0),
      Number(s._lastTerminalWriteAt || 0)
    );
    if (latestBusyAt && Date.now() - latestBusyAt < CODEX_BUSY_GAP_SETTLE_MS) return false;
  }
  const gap = _findCodexInternalBlankGap(s);
  if (!gap) return false;
  const buf = s.term.buffer.active;
  const baseY = buf.baseY || 0;
  const deleteScreenRow = Math.max(1, gap.startAbs - baseY + 1);
  const cursorAbs = baseY + (buf.cursorY || 0);
  const nextCursorAbs = cursorAbs >= gap.startAbs ? Math.max(baseY, cursorAbs - gap.deleteRows) : cursorAbs;
  const nextCursorRow = Math.max(1, nextCursorAbs - baseY + 1);
  const nextCursorCol = Math.max(1, (buf.cursorX || 0) + 1);
  const seq = '\x1b[' + deleteScreenRow + ';1H\x1b[' + gap.deleteRows + 'M\x1b[' + nextCursorRow + ';' + nextCursorCol + 'H';

  s._codexBlankGapCompacting = true;
  if (s.writer) {
    _markTerminalProgrammaticScroll(s, 'codex-blank-gap-compact', 500);
    s.writer._programmaticScrollDepth = (s.writer._programmaticScrollDepth || 0) + 1;
  }
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    s._codexBlankGapCompacting = false;
    s._codexBlankGapPendingReleases = (s._codexBlankGapPendingReleases || 0) + 1;
    requestOwnerFrame(s, '_codexBlankGapReleaseRaf', function releaseBlankGapCompaction() {
      const n = s._codexBlankGapPendingReleases || 0;
      s._codexBlankGapPendingReleases = 0;
      if (s.writer) s.writer._programmaticScrollDepth = Math.max(0, (s.writer._programmaticScrollDepth || n) - n);
    }, { frames: 2 });
    if (onDone) onDone();
  };
  _terminalWriteTracked(s, seq, 'codex-blank-gap-compact', finish);
  setTimeout(finish, 500);
  return true;
}

function _terminalWriteOrSyncActive(s) {
  if (!s || !s.term) return false;
  const writer = s.writer || {};
  const ledger = _terminalRenderLedger(s);
  return !!(
    writer._chunking ||
    writer.scheduled ||
    (writer.queue && writer.queue.length) ||
    (ledger && (ledger.pendingWriteCount > 0 || ledger.pendingChars > 0)) ||
    (s.term.modes && s.term.modes.synchronizedOutputMode)
  );
}

function _terminalPaintNudgeVisible(s) {
  if (!s || !s.term) return false;
  const id = s._id;
  return !id || state.activeTab === id || isSessionVisibleInSplit(id);
}

function _isActiveCodexComposer(s, agentType) {
  const type = agentType || _clientAgentTypeForSession(s);
  return type === 'codex' &&
    _activeTerminalHasFocus(s) &&
    (_terminalInputDraftHasContent(s) || _codexNativeComposerInputActive(s) || _codexNativeComposerPredictedActive(s));
}

function _terminalPaintNudgeNeedsRefresh(s, source, data) {
  if (!s || !s.term) return false;
  if (!_terminalPaintNudgeVisible(s)) return false;
  const src = String(source || '');
  if (/snapshot|restore|saved-scrollback/.test(src)) return false;
  const raw = String(data || '');
  if (!raw) return false;
  const agentType = _clientAgentTypeForSession(s);
  const hasEscape = raw.indexOf('\x1b') >= 0;
  const hasCursorOrErase = /\x1b\[[0-9;?]*[HfABCDGJKLMP]/.test(raw);
  const hasSynchronizedOutput = raw.indexOf('\x1b[?2026') >= 0;
  const hasRecordedInput = _latestTerminalInputAt(s) > 0;
  const activeCodexComposer = _isActiveCodexComposer(s, agentType);
  if (activeCodexComposer && (!hasSynchronizedOutput || hasRecordedInput)) {
    return false;
  }
  if (hasSynchronizedOutput || hasCursorOrErase) return true;
  if ((agentType === 'codex' || agentType === 'claude') && (hasEscape || /[\r\b]/.test(raw))) {
    return /\x1b\[[0-9;?]*m/.test(raw) || _codexNativeComposerQuietActive(s) || _claudeTuiResizeHoldActive(s);
  }
  return false;
}

function _requestTerminalPaintNudge(s, source, data) {
  if (!_terminalPaintNudgeNeedsRefresh(s, source, data)) return false;
  const now = Date.now();
  const raw = String(data || '');
  s._terminalPaintNudgePending = true;
  s._terminalPaintNudgeReason = String(source || 'terminal-write');
  s._terminalPaintNudgeAllowDuringInputHold = !!s._terminalPaintNudgeAllowDuringInputHold ||
    (raw.indexOf('\x1b[?2026') >= 0 &&
      _latestTerminalInputAt(s) <= 0);
  if (!s._terminalPaintNudgeRequestedAt) s._terminalPaintNudgeRequestedAt = now;
  clearTimeout(s._terminalPaintNudgeFallbackTimer);
  s._terminalPaintNudgeFallbackTimer = setTimeout(() => {
    _flushTerminalPaintNudge(s, 'fallback');
  }, TERMINAL_PAINT_NUDGE_SYNC_RETRY_MS);
  return true;
}

function _cancelTerminalPaintNudge(s, reason) {
  if (!s) return false;
  const pending = !!s._terminalPaintNudgePending || !!s._terminalPaintNudgeFallbackTimer;
  clearTimeout(s._terminalPaintNudgeFallbackTimer);
  s._terminalPaintNudgeFallbackTimer = null;
  s._terminalPaintNudgePending = false;
  s._terminalPaintNudgeRequestedAt = 0;
  s._terminalPaintNudgeAllowDuringInputHold = false;
  s._terminalPaintNudgeReason = '';
  if (pending) s._terminalPaintNudgeCancelledReason = String(reason || 'cancelled');
  return pending;
}

function _flushTerminalPaintNudge(s, reason) {
  if (!s || !s.term || !s._terminalPaintNudgePending) return false;
  if (!_terminalPaintNudgeVisible(s)) return false;
  const pendingReason = String(reason || s._terminalPaintNudgeReason || '');
  const storedPendingReason = String(s._terminalPaintNudgeReason || '');
  if ((pendingReason === 'codex-composer-echo-settle' || storedPendingReason === 'codex-composer-echo-settle') &&
      !_terminalInputDraftHasContent(s)) {
    _cancelTerminalPaintNudge(s, 'stale-codex-composer-echo-settle');
    return false;
  }
  const draftClearHoldMs = _codexNativeDraftClearedViewportHoldRemainingMs(s);
  if (draftClearHoldMs > 0) {
    clearTimeout(s._terminalPaintNudgeFallbackTimer);
    s._terminalPaintNudgeFallbackTimer = setTimeout(() => {
      _flushTerminalPaintNudge(s, 'draft-clear-hold');
    }, draftClearHoldMs);
    return false;
  }
  if (_deferTerminalMutationForRenderController(s, 'paint-nudge', () => {
    _flushTerminalPaintNudge(s, reason || 'render-controller');
  }, { key: 'paint-nudge' })) {
    clearTimeout(s._terminalPaintNudgeFallbackTimer);
    s._terminalPaintNudgeFallbackTimer = null;
    return false;
  }
  if (!s._terminalPaintNudgeAllowDuringInputHold && _terminalInputDisplayHoldActive(s)) {
    clearTimeout(s._terminalPaintNudgeFallbackTimer);
    s._terminalPaintNudgeFallbackTimer = setTimeout(() => {
      _flushTerminalPaintNudge(s, 'input-hold');
    }, TERMINAL_ACTIVE_INPUT_HOLD_MS);
    return false;
  }
  const now = Date.now();
  const requestedAt = Number(s._terminalPaintNudgeRequestedAt || now);
  if (s.term.modes && s.term.modes.synchronizedOutputMode && now - requestedAt < TERMINAL_PAINT_NUDGE_SYNC_MAX_WAIT_MS) {
    clearTimeout(s._terminalPaintNudgeFallbackTimer);
    s._terminalPaintNudgeFallbackTimer = setTimeout(() => {
      _flushTerminalPaintNudge(s, 'sync-retry');
    }, TERMINAL_PAINT_NUDGE_SYNC_RETRY_MS);
    return false;
  }
  const last = Number(s._terminalPaintNudgeAppliedAt || 0);
  if (last && now - last < TERMINAL_PAINT_NUDGE_MIN_GAP_MS) {
    clearTimeout(s._terminalPaintNudgeFallbackTimer);
    s._terminalPaintNudgeFallbackTimer = setTimeout(() => {
      const nextReason = String(s._terminalPaintNudgeReason || '');
      _flushTerminalPaintNudge(
        s,
        /^codex-composer-(?:reflow|echo-settle)$/.test(nextReason) ? nextReason : 'throttled'
      );
    }, Math.max(0, TERMINAL_PAINT_NUDGE_MIN_GAP_MS - (now - last)));
    return false;
  }
  const allowDuringInputHold = !!s._terminalPaintNudgeAllowDuringInputHold;
  clearTimeout(s._terminalPaintNudgeFallbackTimer);
  s._terminalPaintNudgeFallbackTimer = null;
  s._terminalPaintNudgePending = false;
  s._terminalPaintNudgeRequestedAt = 0;
  s._terminalPaintNudgeAllowDuringInputHold = false;
  s._terminalPaintNudgeAppliedAt = now;
  s._terminalPaintNudgeAppliedReason = reason || s._terminalPaintNudgeReason || '';
  requestOwnerFrame(s, '_terminalPaintNudgeRaf', function applyTerminalPaintNudge() {
    if (!s || !s.term || !_terminalPaintNudgeVisible(s)) return;
    if (_codexNativeDraftClearedViewportHoldActive(s)) {
      s._terminalPaintNudgePending = true;
      _flushTerminalPaintNudge(s, 'draft-clear-hold-raf');
      return;
    }
    _repaintTerminalViewport(s, 'paint-nudge', {
      key: 'paint-nudge:' + (s._id || ''),
      skipDuringInputHold: !allowDuringInputHold,
    });
  });
  return true;
}

function _codexComposerReflowShifted(prevRow, curRow) {
  if (prevRow === undefined || prevRow === null) return false;
  return Number(prevRow) !== Number(curRow);
}

function _clearCodexComposerEchoSettleTimer(s) {
  if (!s) return;
  clearTimeout(s._codexComposerEchoSettleTimer);
  s._codexComposerEchoSettleTimer = null;
}

function _maybeForceCodexComposerReflowNudge(s) {
  if (!s || !s.term) return false;
  if (!_isActiveCodexComposer(s)) {
    s._codexComposerReflowRow = undefined;
    s._codexComposerReflowCol = undefined;
    // Leaving the composer (Enter/blur) triggers Codex's own full redraw —
    // a pending settle repaint would be redundant.
    _clearCodexComposerEchoSettleTimer(s);
    return false;
  }
  if (_codexNativeComposerProviderNavigationActive(s)) {
    s._codexComposerReflowRow = undefined;
    s._codexComposerReflowCol = undefined;
    _clearCodexComposerEchoSettleTimer(s);
    return false;
  }
  const buf = s.term.buffer && s.term.buffer.active;
  if (!buf) return false;
  const curRow = Number(buf.baseY || 0) + Number(buf.cursorY || 0);
  const curCol = Number(buf.cursorX || 0);
  const prevRow = s._codexComposerReflowRow;
  const prevCol = s._codexComposerReflowCol;
  s._codexComposerReflowRow = curRow;
  s._codexComposerReflowCol = curCol;
  if (_codexComposerReflowShifted(prevRow, curRow)) {
    // Row shift: force the nudge the active-composer suppression would
    // otherwise skip. Supersedes any pending settle repaint.
    _clearCodexComposerEchoSettleTimer(s);
    s._terminalPaintNudgePending = true;
    s._terminalPaintNudgeReason = 'codex-composer-reflow';
    s._terminalPaintNudgeAllowDuringInputHold = true;
    if (!s._terminalPaintNudgeRequestedAt) s._terminalPaintNudgeRequestedAt = Date.now();
    return _flushTerminalPaintNudge(s, 'codex-composer-reflow');
  }
  // The first active frame has no baseline to diff against, but it IS an echo
  // frame the suppression skipped — typically the trigger char that activated
  // the composer (a bare "$" opens Codex's skill picker, "/" its command
  // popup; both arrive with the composer draft going empty → one char). The
  // row/col shift tests can never fire for it, so without a settle repaint the
  // freshly drawn picker stays stale until a SECOND character shifts the
  // column. Schedule the same trailing settle for it; one repaint after the
  // activation pause is idempotent and cannot strobe.
  const hadBaseline = prevCol !== undefined && prevCol !== null;
  if (!hadBaseline || _codexComposerReflowShifted(prevCol, curCol)) {
    clearTimeout(s._codexComposerEchoSettleTimer);
    s._codexComposerEchoSettleTimer = setTimeout(() => {
      s._codexComposerEchoSettleTimer = null;
      if (!s || !s.term) return;
      if (!_isActiveCodexComposer(s) || !_terminalInputDraftHasContent(s)) {
        s._codexComposerReflowRow = undefined;
        s._codexComposerReflowCol = undefined;
        return;
      }
      if (_codexNativeComposerProviderNavigationActive(s)) return;
      s._terminalPaintNudgePending = true;
      s._terminalPaintNudgeReason = 'codex-composer-echo-settle';
      s._terminalPaintNudgeAllowDuringInputHold = true;
      if (!s._terminalPaintNudgeRequestedAt) s._terminalPaintNudgeRequestedAt = Date.now();
      _flushTerminalPaintNudge(s, 'codex-composer-echo-settle');
    }, CODEX_COMPOSER_ECHO_SETTLE_MS);
  }
  return false;
}

function _terminalExitCode(value) {
  const exitCode = Number(value);
  return Number.isFinite(exitCode) ? exitCode : 0;
}

function _terminalExitBanner(exitCode) {
  return `\r\n\x1b[90m[Process exited with code ${_terminalExitCode(exitCode)}]\x1b[0m`;
}

function _drainPendingTerminalLifecycleWrites(s) {
  if (!s || !s.term || s._snapshotRestoreInProgress) return false;
  const pendingExit = s._pendingExitBannerWrite;
  if (!pendingExit || !pendingExit.text) return false;
  s._pendingExitBannerWrite = null;
  if (s._exitBannerRenderedAt && s._exitBannerRenderedCode === pendingExit.exitCode) return true;
  _queueTerminalLifecycleWrite(s, pendingExit.text, pendingExit.source || 'exit-banner', (result) => {
    // A refused write (status guard in _queueTerminalLifecycleWrite) put nothing in the buffer.
    if (result && result.skipped) return;
    _markExitBannerRendered(s, pendingExit.exitCode);
    if (state.sessions.get(pendingExit.sessionId) === s && s.term) _captureTerminalScrollbackForRestore(s);
  }, { maxWaitMs: TERMINAL_LIFECYCLE_WRITE_MAX_WAIT_MS * 2 });
  return true;
}

function _schedulePendingTerminalLifecycleDrain(s, delayMs) {
  if (!s || !s.term || !s._pendingExitBannerWrite) return;
  clearTimeout(s._pendingLifecycleDrainTimer);
  const wait = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 80;
  s._pendingLifecycleDrainTimer = setTimeout(() => {
    s._pendingLifecycleDrainTimer = null;
    if (!s || !s.term || !s._pendingExitBannerWrite) return;
    if (!_drainPendingTerminalLifecycleWrites(s) && s._snapshotRestoreInProgress) {
      _schedulePendingTerminalLifecycleDrain(s, 100);
    }
  }, wait);
}

const _exitBannerAwaits = new WeakMap();

function _queueExitBannerAfterTerminalLifecycle(s, sessionId, exitCode, exitWrite, exitWriteSource) {
  if (!s || !s.term || !exitWrite) return;
  const normalizedExitCode = _terminalExitCode(exitCode);
  if (s._exitBannerRenderedAt && s._exitBannerRenderedCode === normalizedExitCode) return;
  if (_codexSyntheticMaintenanceBlockReason(s, 'exit-banner') === 'content-v2-authority') {
    // Content-v2: the server mirror owns every cell and feeds the exit banner itself, so the
    // browser writes nothing (a synthetic write is refused, and a frame repaint would erase it).
    // Record the banner as rendered the moment a frame puts it in the buffer.
    if (_exitBannerAwaits.has(s)) return;
    const stop = () => {
      const w = _exitBannerAwaits.get(s);
      _exitBannerAwaits.delete(s);
      if (!w) return;
      if (w.disposer && typeof w.disposer.dispose === 'function') w.disposer.dispose();
    };
    // The 5 s bound is a clock deadline checked on each parsed write (no extra timer surface).
    const deadline = Date.now() + TERMINAL_LIFECYCLE_WRITE_MAX_WAIT_MS;
    const check = () => {
      if (!s.term || state.sessions.get(sessionId) !== s || Date.now() > deadline) { stop(); return; }
      const stats = _terminalBufferPlainStats(s);
      if (!stats || !stats.hasExitBanner) return;
      stop();
      _markExitBannerRendered(s, normalizedExitCode);
      _captureTerminalScrollbackForRestore(s);
    };
    _exitBannerAwaits.set(s, {
      disposer: typeof s.term.onWriteParsed === 'function'
        ? s.term.onWriteParsed(check) : { dispose() {} },
    });
    check();
    return;
  }
  s._pendingExitBannerWrite = {
    text: exitWrite,
    source: exitWriteSource || 'exit-banner',
    sessionId,
    exitCode: normalizedExitCode,
  };
  _schedulePendingTerminalLifecycleDrain(s, 80);
}

function _ensureFinalSnapshotExitBanner(s, sessionId, exitCode) {
  const stats = _terminalBufferPlainStats(s);
  if (stats && stats.hasExitBanner) {
    _markExitBannerRendered(s, exitCode);
    return true;
  }
  _queueExitBannerAfterTerminalLifecycle(
    s,
    sessionId,
    exitCode,
    `${_terminalExitBanner(exitCode)}\r\n`,
    'final-exit-banner-repair'
  );
  return false;
}

function _queueTerminalLifecycleWrite(s, data, source, onDone, opts) {
  opts = opts || {};
  const text = String(data || '');
  if (!s || !s.term || !text) {
    if (onDone) onDone({ skipped: true });
    return;
  }
  const startedAt = Date.now();
  const maxWaitMs = Number.isFinite(opts.maxWaitMs)
    ? Math.max(0, opts.maxWaitMs)
    : TERMINAL_LIFECYCLE_WRITE_MAX_WAIT_MS;
  const schedule = (fn) => setTimeout(fn, 16);
  const run = () => {
    if (!s || !s.term) {
      if (onDone) onDone({ skipped: true });
      return;
    }
    if (_terminalWriteOrSyncActive(s) && Date.now() - startedAt < maxWaitMs) {
      schedule(run);
      return;
    }
    const done = (status) => {
      _terminalRenderCheckFullyRendered(s, 'lifecycle-write:' + (source || 'terminal'));
      // A refused write ('content-v2-authority', 'canceled', 'empty') wrote nothing: say so, so a
      // caller never records a banner as rendered that is not in the buffer. chunkedWrite calls
      // done() with no status; that path only completes after writing.
      const written = status === undefined || status === 'complete' || status === 'timeout';
      if (onDone) onDone({ skipped: !written, status: status || 'complete' });
    };
    if (text.length > _terminalChunkSizeForWrite(s, text, source || 'lifecycle-write')) {
      chunkedWrite(s, text, done, { source: source || 'lifecycle-write' });
    } else {
      _terminalWriteTracked(s, text, source || 'lifecycle-write', done);
    }
  };
  run();
}

function _beginTerminalSnapshotRestore(s, source) {
  if (!s) return;
  s._snapshotRestoreInProgress = true;
  s._snapshotRestoreInProgressSource = source || 'snapshot';
}

// The destructive snapshot
// replay is written in CHUNKS (chunkedWrite yields between them, public/index.html:20204-20215),
// and a state-sync frame goes straight to term.write -- so a frame arriving mid-replay would land
// INSIDE it and mix the screen. Hold frames until the restore settles, then dispatch in order.
// 256 is far above the frames a ~100-300 ms restore can receive; past it the list is dropped
// whole (the null tuple it leaves refuses those deltas anyway) but the newest keyframe is kept.
// The hold lives in a module-level WeakMap keyed by the session, not on the session itself: the
// client-session-field surface is registry-owned (tests-integration/stabilization-lint.test.js)
// and this is transient client state with no reader outside these three helpers.
const STATE_SYNC_RESTORE_HOLD_MAX = 256;
const _stateSyncRestoreHolds = new WeakMap();

function _stateSyncRestoreHold(s) {
  if (!s) return null;
  let hold = _stateSyncRestoreHolds.get(s);
  if (!hold) { hold = { frames: [], overflowed: false }; _stateSyncRestoreHolds.set(s, hold); }
  return hold;
}

function _holdStateSyncFrameForRestore(s, msg) {
  if (!s) return;
  const hold = _stateSyncRestoreHold(s);
  const isKeyframe = Number(msg && msg.baseSeq) === 0;
  // Once an episode overflows it holds keyframes only. The deltas it is still being handed are the
  // ones the drop declares worthless (it leaves a null tuple, so the gate refuses them anyway);
  // re-accumulating them below the ceiling would hand the release a list of exactly those frames,
  // and re-sending a diagnostic per frame would turn the overflow report into a storm.
  if (hold.overflowed === true) {
    if (isKeyframe) hold.frames = [msg];
    return;
  }
  hold.frames.push(msg);
  if (hold.frames.length <= STATE_SYNC_RESTORE_HOLD_MAX) return;
  let keptKeyframe = null;
  for (let index = hold.frames.length - 1; index >= 0; index -= 1) {
    if (Number(hold.frames[index] && hold.frames[index].baseSeq) === 0) { keptKeyframe = hold.frames[index]; break; }
  }
  const heldCount = hold.frames.length;
  hold.overflowed = true;
  hold.frames = keptKeyframe ? [keptKeyframe] : [];
  if (typeof send === 'function') {
    send({
      type: 'client-diag',
      id: s._id,
      event: 'state-sync-frames-held-overflow',
      details: { dropped: heldCount - hold.frames.length, keptKeyframe: !!keptKeyframe },
    });
  }
}

function _releaseStateSyncFramesHeldForRestore(s) {
  if (!s) return;
  const hold = _stateSyncRestoreHolds.get(s);
  _stateSyncRestoreHolds.delete(s);
  const held = hold && hold.frames;
  if (!Array.isArray(held) || !held.length) return;
  if (typeof _dispatchStateSyncFrame !== 'function') return;
  for (let index = 0; index < held.length; index += 1) _dispatchStateSyncFrame(s, held[index]);
}

// Drop (public/index.html _settleTerminalBootstrapRecovery): the bootstrap base supersedes any
// frame an abandoned restore was still holding, so the whole hold is discarded, not released.
function _dropStateSyncFramesHeldForRestore(s) {
  _stateSyncRestoreHolds.delete(s);
}

function _finishTerminalSnapshotRestore(s) {
  if (!s) return;
  s._snapshotRestoreInProgress = false;
  s._snapshotRestoreInProgressSource = '';
  _releaseStateSyncFramesHeldForRestore(s);
  _clearTerminalSnapshotPendingState(s, 'snapshot-restore-finished');
  clearTimeout(s._pendingLifecycleDrainTimer);
  s._pendingLifecycleDrainTimer = null;
  _drainPendingTerminalLifecycleWrites(s);
  _terminalRenderCheckFullyRendered(s, 'snapshot-restore-finished');
  _maybeMarkTerminalViewReady(s, 'snapshot-restore-finished');
}

function _clearTerminalSnapshotPendingState(s, reason) {
  if (!s) return;
  s._snapshotPending = null;
  s._snapshotInterimPendingAt = 0;
  s._restorePlaceholderActive = false;
  s._restoreStartupNoticeActive = false;
  if (s._snapshotRetryTimer) clearTimeout(s._snapshotRetryTimer);
  s._snapshotRetryTimer = null;
  s._snapshotPendingClearedAt = Date.now();
  s._snapshotPendingClearedReason = reason || 'restore-complete';
}

function _acceptCurrentTerminalContentAsRestore(s, reason, opts) {
  opts = opts || {};
  if (!s || !s.term) return false;
  if (!opts.allowAuthoritativeBypass &&
      (s._needsAuthoritativeSnapshot || s._serverDroppedOutput || s._needsLifecycleSnapshot)) {
    return false;
  }
  if (!opts.allowPlaceholder && _terminalBufferLooksLikeRestorePlaceholder(s)) return false;
  if (!_terminalBufferHasMeaningfulContent(s, opts.meaningfulLimit || 80)) return false;
  const source = reason || 'accept-current-terminal-content';
  _clearTerminalSnapshotPendingState(s, source);
  _dismissLoadingOverlay(s);
  _forceTerminalPaint(s, { clearTextureAtlas: true, ...(opts.forcePaint || {}) });
  _terminalRenderCheckFullyRendered(s, source);
  _maybeMarkTerminalViewReady(s, source);
  return true;
}

function _maybeAcceptCurrentTerminalContentForReadiness(s, reason) {
  if (!s || !s.term) return false;
  if (s._snapshotRestoreInProgress) return false;
  // Snapshot requests must be completed by a non-interim snapshot/timeout. Do
  // not let old hot-buffer content mark the restore complete, or the pending
  // retry is cancelled before a lost first full frame can be replaced.
  if (s._snapshotPending || s._snapshotInterimPendingAt) return false;
  if (!(s._snapshotPending || s._snapshotInterimPendingAt || s._restorePlaceholderActive)) return false;
  return _acceptCurrentTerminalContentAsRestore(s, 'readiness-current-content:' + (reason || 'ready-check'));
}

function _deferTerminalForcePaint(s, opts, reason) {
  if (!s || !s.term) return;
  opts = opts || {};
  clearTimeout(s._deferredForcePaintTimer);
  const now = Date.now();
  if (!s._deferredForcePaintStartedAt) s._deferredForcePaintStartedAt = now;
  s._deferredForcePaintReason = reason || 'write-active';
  s._deferredForcePaintOpts = { ...opts };
  s._deferredForcePaintTimer = setTimeout(() => {
    s._deferredForcePaintTimer = null;
    if (!s || !s.term) return;
    const startedAt = Number(s._deferredForcePaintStartedAt || now);
    const waitedMs = Date.now() - startedAt;
    if (_terminalWriteOrSyncActive(s) && waitedMs < TERMINAL_FORCE_PAINT_MAX_DEFER_MS) {
      _deferTerminalForcePaint(s, opts, 'retry:' + (reason || 'write-active'));
      return;
    }
    s._deferredForcePaintStartedAt = 0;
    s._deferredForcePaintReason = '';
    s._deferredForcePaintOpts = null;
    const retryOpts = _terminalWriteOrSyncActive(s)
      ? { ...opts, allowWhileActive: true, resetRenderer: false, clearTextureAtlas: false }
      : opts;
    if (_codexNativeComposerLayoutHoldActive(s)) {
      _scheduleCodexDeferredForcePaint(s, retryOpts);
      return;
    }
    if (_terminalInputDisplayHoldActive(s)) {
      _scheduleTerminalInputDeferredForcePaint(s, retryOpts);
      return;
    }
    _forceTerminalPaint(s, retryOpts);
  }, TERMINAL_FORCE_PAINT_DEFER_MS);
}

function _scheduleTerminalInputDeferredForcePaint(s, opts) {
  if (!s || !s.term) return false;
  clearTimeout(s._terminalInputDeferredForcePaintTimer);
  const draftClearHoldMs = _codexNativeDraftClearedViewportHoldRemainingMs(s);
  s._terminalInputDeferredForcePaintTimer = setTimeout(() => {
    s._terminalInputDeferredForcePaintTimer = null;
    if (!s || !s.term) return;
    if (_terminalInputDisplayHoldActive(s)) {
      _scheduleTerminalInputDeferredForcePaint(s, opts);
      return;
    }
    _forceTerminalPaint(s, opts);
  }, Math.max(TERMINAL_ACTIVE_INPUT_HOLD_MS, draftClearHoldMs));
  return true;
}
