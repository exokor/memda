'use strict';

// Split (hand): the Claude/Codex stale-render and idle-render recovery probes, the placeholder
// retraction/consumption pair and the Codex busy-status scan, moved verbatim out of runtime-10.js (near
// the 1500-line cap). Loaded immediately after runtime-10.js on every page that loads it; both are
// classic scripts sharing the same global scope.

function _consumeRestorePlaceholderForLiveOutput(s, data) {
  if (!s) return data;
  if (!_retractRestorePlaceholderForAuthoritativeFrame(s)) return data;
  return TERMINAL_FULL_RESET + String(data || '');
}

function _isCodexBusyTerminalStatusData(data) {
  if (_translatedTerminalTextHasCodexBusyStatus(_stripAnsiForStatusLines(data))) return true;
  const stripped = _stripAnsiForActivity(data).trim();
  if (!stripped || stripped.length > 200) return false;
  if (_CODEX_BUSY_HINT_RE.test(stripped)) return true;
  const withoutLeadingSpinner = _normalizeCodexStatusLineText(stripped);
  return _isCodexBusyStatusLineText(withoutLeadingSpinner) ||
    (_isCodexRedraw(data) && /^working\b/i.test(withoutLeadingSpinner));
}

function _isCodexVisibleBusyTerminalLine(text) {
  const normalized = String(text || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length > 240) return false;
  const withoutLeadingSpinner = _normalizeCodexStatusLineText(normalized);
  if (/^(?:reconnecting|stream disconnected|falling back from websockets|retrying|waiting for (?:response|output|background terminal))/i.test(withoutLeadingSpinner)) {
    return true;
  }
  return _isCodexBusyStatusLineText(withoutLeadingSpinner);
}

function _translatedTerminalTextHasCodexBusyStatus(text) {
  const normalized = String(text || '')
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ');
  const compact = normalized.replace(/\s+/g, ' ').trim();
  if (_CODEX_BUSY_HINT_RE.test(compact) &&
      /(?:reconnecting|stream disconnected|falling back from websockets|retrying|waiting for (?:response|output|background terminal))/i.test(compact)) {
    return true;
  }
  return normalized.split('\n').some(line => _isCodexVisibleBusyTerminalLine(line));
}

function _codexBusyScanShouldReuse(cache, token, now, ttlMs) {
  if (!cache) return false;
  if (cache.token === token) return true;
  const ttl = (ttlMs > 0) ? ttlMs : CODEX_BUSY_SCAN_THROTTLE_MS;
  return (now - Number(cache.at || 0)) < ttl;
}

function _terminalBufferShowsCodexBusyStatus(s) {
  if (!_isClientCodexSession(s) || !s || !s.term || !s.term.buffer || !s.term.buffer.active) return false;
  const buffer = s.term.buffer.active;
  const rows = Number(s.term.rows || 24);
  const length = Number(buffer.length || 0);
  if (!length || typeof buffer.getLine !== 'function') return false;
  const viewportStart = Math.max(0, Number(buffer.baseY || 0));
  const viewportEnd = Math.min(length - 1, viewportStart + Math.max(rows, 1) - 1);
  const cacheToken = [
    Number(s._terminalMutationSeq || 0),
    Number(s._lastCodexBusyTerminalWriteSeq || 0),
    Number(s.writer && s.writer._snapshotGen || 0),
    Number(s._terminalParsedSeq || 0),
    Number(s._stateSyncBaseline?.seq || 0),
    Number(s._stateSyncLastRenderedSeq || 0),
    Number(buffer.baseY || 0),
    length,
    rows,
    viewportEnd,
  ].join(':');
  const _now = Date.now();
  if (_codexBusyScanShouldReuse(s._codexTerminalBusyScanCache, cacheToken, _now, CODEX_BUSY_SCAN_THROTTLE_MS)) {
    return !!s._codexTerminalBusyScanCache.value;
  }
  const scanLines = Math.max(1, Math.min(CODEX_TERMINAL_BUSY_SCAN_LINES, Math.max(rows, 1), length));
  const scanStart = Math.max(0, viewportEnd - scanLines + 1);
  let found = false;
  for (let i = viewportEnd; i >= scanStart; i--) {
    const line = buffer.getLine(i);
    if (!line || typeof line.translateToString !== 'function') continue;
    if (_translatedTerminalTextHasCodexBusyStatus(line.translateToString(true))) {
      found = true;
      break;
    }
  }
  s._codexTerminalBusyScanCache = { token: cacheToken, value: found, at: _now };
  return found;
}

function _codexSnapshotHasBusyStatus(data) {
  if (!data) return false;
  return _translatedTerminalTextHasCodexBusyStatus(_stripAnsiForStatusLines(data));
}

function _terminalViewportHasCodexBusyStatus(s) {
  if (!_isClientCodexSession(s) || !s || !s.term || !s.term.buffer || !s.term.buffer.active) return false;
  const buffer = s.term.buffer.active;
  const rows = Number(s.term.rows || 24);
  const length = Number(buffer.length || 0);
  if (!length || typeof buffer.getLine !== 'function') return false;
  const start = Math.max(0, Number(buffer.viewportY || buffer.baseY || 0));
  const end = Math.min(length - 1, start + Math.max(rows, 1) - 1);
  const cacheToken = [
    Number(s._terminalMutationSeq || 0),
    Number(s._lastCodexBusyTerminalWriteSeq || 0),
    Number(s.writer && s.writer._snapshotGen || 0),
    Number(s._terminalParsedSeq || 0),
    Number(s._stateSyncBaseline?.seq || 0),
    Number(s._stateSyncLastRenderedSeq || 0),
    start,
    end,
    length,
    rows,
  ].join(':');
  const _now = Date.now();
  if (_codexBusyScanShouldReuse(s._codexViewportBusyScanCache, cacheToken, _now, CODEX_BUSY_SCAN_THROTTLE_MS)) {
    return !!s._codexViewportBusyScanCache.value;
  }
  let found = false;
  for (let row = end; row >= start; row--) {
    const line = buffer.getLine(row);
    if (line && typeof line.translateToString === 'function' &&
        _translatedTerminalTextHasCodexBusyStatus(line.translateToString(true))) {
      found = true;
      break;
    }
  }
  s._codexViewportBusyScanCache = { token: cacheToken, value: found, at: _now };
  return found;
}

function _codexResolvedNonRunningStatus(s) {
  if (!_isClientCodexSession(s) || !s) return false;
  if (s._waitingForInput) return true;
  try {
    const status = getSessionStatus(s);
    return !!(status && status.cls && status.cls !== 'running');
  } catch {
    return false;
  }
}

function _shouldReconcileCodexTransientStatusRows(s) {
  return _codexResolvedNonRunningStatus(s); // the row verdict; the client derives no status of its own
}

function _codexFinalSnapshotProtectionActive(s, now = Date.now()) {
  if (!_isClientCodexSession(s) || !s) return false;
  const protectedAt = Number(s._terminalFinalSnapshotProtectedAt || 0);
  return !!(protectedAt && now - protectedAt < CODEX_FINAL_SNAPSHOT_PROTECTION_MS);
}

function _codexSyntheticMaintenanceBlockReason(s, source, opts) {
  opts = opts || {};
  if (!_isClientCodexSession(s) || !s || !s.term) return '';
  if (s._stateSyncFrameContentV2 === true) return 'content-v2-authority';
  if (_codexFinalSnapshotProtectionActive(s)) return 'final-snapshot-protected';
  if (s._exited && opts.allowExited !== true) return 'session-exited';
  if (opts.allowNativePicker !== true && (
      _codexNativeComposerProviderNavigationActive(s) ||
      _codexNativeComposerVisibleSkillPicker(s))) {
    return 'native-picker-owned';
  }
  return '';
}

function _codexSyntheticMaintenanceBlocked(s, source, stateKey, opts) {
  const reason = _codexSyntheticMaintenanceBlockReason(s, source, opts || {});
  if (!reason) return false;
  if (stateKey) s[stateKey] = reason;
  s._codexSyntheticMaintenanceBlockedLast = {
    at: Date.now(),
    source: source || 'codex-synthetic-maintenance',
    reason,
  };
  return true;
}

function _codexVisiblePromptCue(s, startAbs, endAbs, opts) {
  opts = opts || {};
  if (!_isClientCodexSession(s) || !s || !s.term || !s.term.buffer || !s.term.buffer.active) return false;
  const buf = s.term.buffer.active;
  const first = Math.max(0, startAbs || 0);
  const last = Math.max(first, endAbs || first);
  let promptAbs = -1;
  for (let row = first; row <= last; row++) {
    const line = buf.getLine(row);
    const text = line ? String(line.translateToString(true) || '').replace(/\u00a0/g, ' ').trim() : '';
    if (!text) continue;
    const promptCol = _ctmCodexPromptMarkerCol(text);
    if (promptCol >= 0 || /^user\s*[:>]\s+\S/i.test(text)) {
      const hasPromptText = promptCol >= 0 ? !!text.slice(promptCol + 1).trim() : true;
      if (!opts.requirePromptText || hasPromptText) {
        promptAbs = row;
        if (!_isCodexVisibleBusyTerminalLine(text)) return true;
      } else {
        promptAbs = -1;
      }
      continue;
    }
    if (promptAbs >= 0 && row - promptAbs <= 4 && _isCodexStatusFooterLine(text)) return true;
  }
  return false;
}

function _codexPromptCueBottomAbs(s, startAbs, endAbs) {
  if (!_isClientCodexSession(s) || !s || !s.term || !s.term.buffer || !s.term.buffer.active) return -1;
  const idleFooter = _findCodexIdlePromptFooter(s, startAbs, endAbs);
  if (idleFooter) return Math.max(Number(idleFooter.promptAbs || 0), Number(idleFooter.footerAbs || 0));
  const buf = s.term.buffer.active;
  const first = Math.max(0, startAbs || 0);
  const last = Math.max(first, endAbs || first);
  let promptAbs = -1;
  for (let row = first; row <= last; row++) {
    const line = buf.getLine(row);
    const text = line ? String(line.translateToString(true) || '').replace(/\u00a0/g, ' ').trim() : '';
    if (_ctmCodexPromptMarkerCol(text) >= 0 || /^user\s*[:>]\s+\S/i.test(text)) {
      promptAbs = row;
    }
  }
  return promptAbs;
}

function _codexPromptCueNearScreenBottom(s, startAbs, endAbs) {
  if (!_isClientCodexSession(s) || !s || !s.term) return false;
  const bottomAbs = _codexPromptCueBottomAbs(s, startAbs, endAbs);
  if (bottomAbs < 0) return false;
  const rows = Math.max(1, Number(s.term.rows || 0));
  const screenEnd = Math.max(startAbs || 0, endAbs || startAbs || 0);
  const tolerance = Math.max(4, Math.floor(rows * 0.12));
  return screenEnd - bottomAbs <= tolerance;
}

function _invalidateCodexBusySnapshotCacheForIdle(s, reason) {
  if (!_isClientCodexSession(s) || !s) return;
  s._cachedSnapshotDirty = true;
  if (s._cachedSnapshot && _codexSnapshotHasBusyStatus(s._cachedSnapshot)) {
    s._cachedSnapshot = null;
    s._cachedSnapshotCols = 0;
    s._cachedSnapshotRows = 0;
    s._cachedSnapshotScrollbackRows = null;
    s._cachedSnapshotInterim = false;
    s._snapshotInterimPendingAt = 0;
    s._codexBusySnapshotInvalidatedAt = Date.now();
    s._codexBusySnapshotInvalidatedReason = reason || 'codex-idle';
  }
  s._codexTerminalBusyScanCache = null;
}

function _claudeViewportHasStrandedRightFragment(s) {
  if (!s || !s.term || !s.term.buffer || !s.term.buffer.active) return false;
  const buf = s.term.buffer.active;
  const cols = Math.max(1, Number(s.term.cols || 0));
  const rows = Math.max(1, Number(s.term.rows || 0));
  const baseY = Math.max(0, Number(buf.baseY || 0));
  const screenEnd = Math.min(Number(buf.length || 0) - 1, baseY + rows - 1);
  for (let abs = baseY; abs <= screenEnd; abs++) {
    const line = buf.getLine(abs);
    if (!line) continue;
    if (_lineHasStrandedRightFragment(line.translateToString(true), cols)) return true;
  }
  return false;
}

function _claudeScrollbackHasStrandedRightFragment(s, maxRows) {
  if (!s || !s.term || !s.term.buffer || !s.term.buffer.active) return false;
  const buf = s.term.buffer.active;
  const cols = Math.max(1, Number(s.term.cols || 0));
  const baseY = Math.max(0, Number(buf.baseY || 0));
  if (baseY <= 0) return false; // nothing has scrolled off the top of the viewport
  const span = Math.max(1, Number(maxRows || CLAUDE_SCROLLBACK_GARBLE_SCAN_ROWS));
  const start = Math.max(0, baseY - span);
  for (let abs = start; abs < baseY; abs++) {
    const line = buf.getLine(abs);
    if (!line) continue;
    if (_lineLooksWidthBakedFragment(line.translateToString(true), cols)) return true;
  }
  return false;
}

function _confirmClaudePersistentViewportGarble(s, now) {
  if (!_claudeViewportHasStrandedRightFragment(s)) {
    s._claudeViewportGarbleSince = 0;
    return false;
  }
  if (!s._claudeViewportGarbleSince) {
    s._claudeViewportGarbleSince = now;
    return false;
  }
  return now - s._claudeViewportGarbleSince >= CLAUDE_GARBLE_CONFIRM_MS;
}

function _maybeRecoverCodexIdleTerminalRender(id, reason) {
  const s = state.sessions.get(id);
  if (!_isClientCodexSession(s) || !s || !s.term) return false;
  // Secondary viewer: server-pushed snapshots own the render; never self-redraw
  // (would SIGWINCH the shared PTY at this viewer's width). See arbitration.
  if (s._viewerRole === 'secondary') return false;
  if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return false;
  if (!_terminalViewportHasCodexBusyStatus(s)) return false;
  if (s.writer && s.writer._userScrollLocked) return false;
  if ((_terminalInputDraftHasContent(s) || _terminalRecentUserInputActive(s)) && _activeTerminalHasFocus(s)) return false;
  const now = Date.now();
  if (s._codexIdleRenderRecoveryRequestedAt && now - s._codexIdleRenderRecoveryRequestedAt < 12000) return false;
  s._codexIdleRenderRecoveryRequestedAt = now;
  s._codexIdleRenderRecoveryReason = reason || 'codex-idle';
  // Report-only, one row per episode.
  // `_codexIdleRenderRecoveryRequestedAt` above still self-gates this detector's own
  // 12s re-invocation cadence. Everything that assumed a REAL recovery would follow is
  // deleted: `_markStateSyncAuthoritativeRecoveryDebt`, `_needsLifecycleSnapshot`,
  // `_needsAuthoritativeSnapshot`, `_cachedSnapshotDirty` (each read by real hot-reuse/
  // local-echo/render-health gates elsewhere and never cleared without a real recovery), and
  // `_terminalRenderMarkDirty` (its `fullyRendered = false` is a real readiness blocker, not
  // telemetry).
  return _reportTerminalRenderDivergence(s, id, 'codex-idle-stale-viewport', 'status-push');
}

function _maybeRecoverClaudeIdleTerminalRender(id, reason) {
  const s = state.sessions.get(id);
  if (!_isClientClaudeSession(s) || !s || !s.term) return false;
  // Secondary viewer: server-pushed snapshots own the render; never self-redraw.
  if (s._viewerRole === 'secondary') return false;
  if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return false;
  // Never redraw mid-stream — a live turn is already repainting; a SIGWINCH would
  // duplicate in-flight scrollback (server-side guard mirrors this).
  if (s.writer && (s.writer.scheduled || s.writer._chunking || (s.writer.queue && s.writer.queue.length))) return false;
  if (s.writer && s.writer._userScrollLocked) return false;
  if ((_terminalInputDraftHasContent(s) || _terminalRecentUserInputActive(s)) && _activeTerminalHasFocus(s)) return false;
  const now = Date.now();
  if (s._claudeIdleRenderRecoveryRequestedAt && now - s._claudeIdleRenderRecoveryRequestedAt < 12000) return false;
  s._claudeIdleRenderRecoveryRequestedAt = now;
  s._claudeIdleRenderRecoveryReason = reason || 'claude-idle';
  // Same as the codex branch above -- report-only, one divergence row
  // per episode; `_markStateSyncAuthoritativeRecoveryDebt`, `_needsLifecycleSnapshot`,
  // `_needsAuthoritativeSnapshot`, `_cachedSnapshotDirty`, and `_terminalRenderMarkDirty` all
  // deleted for the same reasons (see the codex branch's comment).
  return _reportTerminalRenderDivergence(s, id, 'claude-idle-stale-viewport', 'status-push');
}

function _maybeRecoverIdleTerminalRender(id, reason) {
  const s = state.sessions.get(id);
  if (!s) return false;
  const type = _clientAgentTypeForSession(s);
  if (type === 'codex') return _maybeRecoverCodexIdleTerminalRender(id, reason);
  if (type === 'claude') return _maybeRecoverClaudeIdleTerminalRender(id, reason);
  return false;
}

function _codexVisibleBusyRowsOnActiveScreen(s) {
  if (!_isClientCodexSession(s) || !s || !s.term || !s.term.buffer || !s.term.buffer.active) return [];
  const buf = s.term.buffer.active;
  const rows = Math.max(1, Number(s.term.rows || 0));
  const length = Number(buf.length || 0);
  const baseY = Math.max(0, Number(buf.baseY || 0));
  const screenEnd = Math.min(length - 1, baseY + rows - 1);
  const found = [];
  for (let abs = baseY; abs <= screenEnd; abs++) {
    const line = buf.getLine(abs);
    const text = line ? line.translateToString(true) : '';
    if (_isCodexVisibleBusyTerminalLine(text)) {
      found.push({
        abs,
        screenRow: Math.max(1, Math.min(rows, abs - baseY + 1)),
        text,
      });
    }
  }
  return found;
}

function _codexSubmittedPromptSettleActive(s, now = Date.now()) {
  if (!_isClientCodexSession(s) || !s || !s.term) return false;
  if (!_ctmPromptDraftText(s._codexNativeComposerSubmittedDraft || '')) return false;
  const submittedAt = Number(s._codexNativeComposerSubmittedAt || 0);
  const reconciledAt = Number(s._codexSubmittedPromptRowsReconciledAt || 0);
  const newest = Math.max(submittedAt, reconciledAt);
  if (!newest || now - newest > CODEX_SUBMITTED_PROMPT_BUSY_SETTLE_MS) return false;
  return true;
}

// Races the freeze phase
// (per-attachment /freeze calls + the canonical-prompt image-ref record) against the
// submission deadline, instead of letting a stalled /freeze block input indefinitely.
// Top-level (not inside createTerminal) so the frozen createTerminal size ratchet is
// untouched; `deps` bundles the createTerminal-closure-local helpers this needs.
// Mutates `frozenRef.count` as attachments freeze so a caller whose await is interrupted by
// a thrown error (rather than a normal return) still sees an accurate count.
// Resolves 'frozen' | 'deadline' | 'superseded', or rejects with the freeze/record error.
async function _terminalRaceAttachmentFreeze(id, draft, Draft, started, attachments, textSnapshot, frozenRef, deps) {
  const deadlineAt = started.submission.deadlineAt;
  const freezeController = new AbortController();
  let deadlineTimer = null;
  const deadline = new Promise(resolve => { deadlineTimer = setTimeout(() => resolve('deadline'), Math.max(0, deadlineAt - Date.now())); });
  // True only while THIS submission is still the live one and hasn't already
  // been flipped to indeterminate by the deadline branch. Re-checked after every await (not
  // just at the top of the loop) so a response that lands after a lost race never mutates an
  // attachment the deadline branch already gave a final disposition to.
  const stillOurs = () => (!deps.isCurrent || deps.isCurrent()) && !!draft.submission
    && draft.submission.id === started.submission.id && draft.submission.phase !== 'indeterminate';
  const freezePhase = (async () => {
    for (const attachment of attachments) {
      if (!stillOurs()) return 'superseded';
      if (attachment._legacyExternalReference) {
        Draft.markFrozen(draft, attachment.clientId);
        frozenRef.count += 1;
        continue;
      }
      const response = await deps.fetchWithRetry('/api/sessions/' + encodeURIComponent(id) + '/image-drafts/' +
        encodeURIComponent(attachment.attachmentId) + '/freeze?token=' + encodeURIComponent(deps.token || ''), {
        method: 'POST',
        signal: freezeController.signal,
        headers: { 'Content-Type': 'application/json', 'If-Match': attachment.etag },
        body: JSON.stringify({ submittedInputId: started.submission.id }),
      }, { attempts: 3 });
      const data = await response.json().catch(() => ({}));
      // Keep the server's typed refusal (`data.code`, e.g. `machine_unreachable`
      // from lib/remote-session-forward.js:544) and the HTTP status on the Error, so the submit
      // catch's `Draft.failSubmission` can tell a typed refusal from an untyped one. `err.message`
      // is unchanged for every existing reader; a non-Error value still reads the same text.
      // `machineName`/`detail` ride along too so the send-failure line can name the machine.
      if (!response.ok) throw Object.assign(new Error(data.error || 'Could not freeze image draft'),
        { code: data.code, status: response.status, machineName: data.machineName || '', detail: data.detail || '' });
      if (!stillOurs()) return 'superseded';
      // A versioned freeze body is adopted through the shared
      // primitive; this operation's OWN markFrozen below still releases its own barrier, including
      // on an equal-version no-op. An unversioned body keeps the existing local assignment.
      const accepted = _terminalApplyServerMetadata(id, attachment, data);
      if (accepted.outcome === 'rejected') throw new Error('Image snapshot rejected: ' + accepted.reason);
      if (accepted.outcome !== 'legacy' && (attachment.state !== 'frozen'
        || attachment.submittedInputId !== started.submission.id)) throw new Error('Image snapshot rejected: foreign freeze');
      if (!stillOurs()) return 'superseded';
      frozenRef.count += 1;
      Draft.markFrozen(draft, attachment.clientId);
      deps.renderDraft(id);
    }
    if (!stillOurs()) return 'superseded';
    const canonicalPrompt = deps.canonicalPrompt(textSnapshot, attachments);
    await deps.recordImageRefs(id, attachments, canonicalPrompt, {
      submissionId: started.submission.id,
      submittedAt: started.submission.createdAt,
    });
    if (!stillOurs()) return 'superseded';
    return 'frozen';
  })();
  try {
    const winner = await Promise.race([freezePhase, deadline]);
    // If the deadline won, freezePhase is still running (possibly mid-fetch). Its late
    // resolution is already inert (the stillOurs() guards above make it a no-op), but a late
    // REJECTION would otherwise be an unhandled rejection once nothing else is awaiting this
    // promise -- swallow it here. The normal (freezePhase-won) path never reaches this branch.
    if (winner === 'deadline') {
      freezeController.abort();
      freezePhase.catch(() => { /* expected: late failure after a lost deadline race is already handled by the deadline branch above */ });
    }
    return winner;
  } finally {
    clearTimeout(deadlineTimer);
  }
}

// The deadline-outcome handler for _terminalRaceAttachmentFreeze's 'deadline' result: aborts
// the submission (Enter is never forwarded on this path, so nothing was committed to the
// provider and the draft is presumed aborted -- the chips return to attached/unconfirmed),
// renders, records the metric, flushes any input queued during the freeze wait, and toasts.
// Top-level for the same size-ratchet reason as its caller.
function _terminalHandleAttachmentSubmissionDeadline(id, draft, Draft, frozenCount, attachmentCount, deps) {
  const outcome = Draft.failSubmission(draft, 'Image send timed out before Enter');
  // This used to be a bare flush AFTER deps.renderDraft, whose own first
  // statement already settled -- so it saw an empty buffer and outcome:'deadline' was
  // unreachable. Settle with the outcome BEFORE the render (Enter is NOT forwarded here, so
  // this is also where the Enter boundary ends).
  _terminalSettleAttachmentDeferredInput(id, 'submission-deadline', 'deadline');
  deps.renderDraft(id);
  deps.metric(id, 'submission_deadline', { attachmentCount, frozen: frozenCount, outcome });
  if (typeof toast === 'function') {
    toast('Image send timed out — press Enter to try again', {
      type: 'warning', duration: 4000, key: 'terminal-attachment-submission-deadline',
    });
  }
}

// Content-v2 frames are authoritative: the client writes nothing synthetic for them. These two
// pieces of bookkeeping are DOM/state only, so they still run for a v2 frame.
function _stateSyncContentV2Bookkeeping(s, out) {
  if (!_isClientCodexSession(s)) return;
  _codexNativeComposerAcknowledgeProviderNavigationOutput(s, _codexRevisionMaintenanceFrameTail(out), 'state-sync-frame-rendered');
  const draft = _ctmPromptDraftText(_terminalInputDraftState(s)?.text || '');
  if (draft && _terminalInputDraftHasNativeCommandTrigger(draft) &&
      (_codexNativeComposerInputActive(s) || _codexNativeComposerPredictedActive(s))) {
    _scheduleCodexDraftScan(s, 'content-v2-frame-rendered');
  }
}
