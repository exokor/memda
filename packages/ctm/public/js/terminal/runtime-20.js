'use strict';

function _resumeRequiresTerminalSurface(s) {
  const resume = s && (s.resume || s.meta?.resume);
  return Number(resume?.schemaVersion) === 2
    && ['preparing', 'spawning', 'loading', 'streaming', 'awaiting_user'].includes(String(resume.phase || ''));
}

function _isResumeStillLoading(s) {
  if (!s || !s.term) return false;
  const rs = _resumeStateForSession(s);
  return !!rs && (
    rs.chipVisible
    || rs.chipPending
    || rs.dismissBlocked
    || rs.promptInputEnabled
  );
}

function _isLargeCodexResumeStillLoading(s) {
  return _isResumeStillLoading(s);
}

function _resumeProgressLine(s, agentLabel) {
  const resume = (s && (s.resume || (s.meta && s.meta.resume))) || null;
  if (!resume || Number(resume.schemaVersion) !== 2) return null;
  const firstOutAt = Number(resume.wakeFirstOutputAt) || 0;
  const paintedAt = Number(resume.wakePaintedAt) || 0;
  const reason = String(resume.lastClassifyReason || '');
  const frozenMs = Math.max(0, Number(resume.viewportFrozenMs) || 0);
  if (!firstOutAt) return agentLabel + ' is starting up…';
  if (!paintedAt) return agentLabel + ' is loading this session…';
  if (reason === 'dialog-blocked') {
    return agentLabel + ' is asking for confirmation — check the terminal.';
  }
  if (frozenMs > 30000) {
    return agentLabel + ' has not updated its screen for ' + Math.round(frozenMs / 1000) + 's. '
      + 'It may be stuck — use “Start a fresh session here” to keep working.';
  }
  const postPaintMs = Math.max(0, Date.now() - paintedAt);
  return agentLabel + ' is on screen but has not accepted input yet (' + Math.round(postPaintMs / 1000) + 's).';
}

function _resumeHistoryModeLabel(s) {
  const resume = (s && (s.resume || (s.meta && s.meta.resume))) || null;
  const mode = String((resume && resume.historyMode) || '');
  if (mode === 'legacy') return 'legacy history';
  if (mode === 'paginated') return 'paginated history';
  return '';
}

function _resumeParenWithHistory(sizeInner, historyLabel) {
  const parts = [sizeInner, historyLabel].filter(Boolean);
  return parts.length ? ' (' + parts.join(', ') + ')' : '';
}

function _resumeLoadingText(s) {
  const bytes = Number((s && s.fileSize) || 0);
  // Prefer the server's resume-load start (non-racy) over the client anchor a blank
  // dismiss could zero, so the elapsed counter never resets to 0 mid-load.
  const startedAt = Number((s && (s.resumeLoadingStartedAt || s._resumeLoadStartedAt)) || 0);
  const elapsed = startedAt ? Math.max(0, Math.round((Date.now() - startedAt) / 1000)) : 0;
  const sizeStr = bytes >= 1024 * 1024 * 1024
    ? (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB'
    : Math.round(bytes / (1024 * 1024)) + ' MB';
  const historyLabel = _resumeHistoryModeLabel(s);
  const agentType = _clientAgentTypeForSession(s);
  const agentLabel = (_clientAgentCaps(agentType) && _clientAgentCaps(agentType).label)
    || ({ claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', cursor: 'Cursor' }[agentType])
    || 'agent';
  const rs = _resumeStateForSession(s);
  const headline = 'Synchronizing session…';
  if (agentType === 'codex' && bytes >= CODEX_LARGE_RESUME_LOADING_BYTES) {
    // Prefer the real progress signal over the bare elapsed counter. Only when NO schema-v2
    // resume projection exists at all (older server, or the lifecycle flag off) does this fall
    // back to elapsed-only — and even then it says plainly that no progress signal is available,
    // rather than letting a rising number imply one.
    const progress = _resumeProgressLine(s, agentLabel);
    if (progress) return headline + '\n' + progress;
    // Name what's loading — size AND history mode, not just size. Line/turn
    // count predicts codex's replay cost better than byte size, so the
    // wording below deliberately does NOT claim size alone explains the wait.
    return headline + '\nCodex is loading this large session'
      + _resumeParenWithHistory(sizeStr, historyLabel) + ' — ' + elapsed + 's…\n'
      + 'How long this takes tracks the length of the saved conversation, not just the file size. '
      + 'Codex has not reported any progress, so this counter is only how long CTM has been '
      + 'waiting. To keep working now, use “Start a fresh session here”.';
  }
  if (rs && rs.showSlowProgress) {
    const sizeInner = bytes > 0 ? sizeStr + (agentType === 'claude' ? ' transcript' : '') : '';
    const sizeCopy = _resumeParenWithHistory(sizeInner, historyLabel);
    // Applies to EVERY provider, not just large codex resumes. This is the branch a slow
    // claude resume takes — and claude is what produced the case this change exists for:
    // a large claude resume can sit here showing nothing but a rising number,
    // then exit without ever becoming ready. Leaving the highest-volume provider on a bare
    // counter would miss the actual reported case.
    const slowProgress = _resumeProgressLine(s, agentLabel);
    if (slowProgress) return headline + '\nResuming ' + agentLabel + ' session' + sizeCopy + '\n' + slowProgress;
    return headline + '\nResuming ' + agentLabel + ' session' + sizeCopy + ' — ' + elapsed + 's…';
  }
  if (rs && rs.state === window.ResumeState.STATES.SPAWNING) {
    return headline + '\nstarting ' + agentLabel + '…';
  }
  return headline + '\nreconnecting live session…';
}

function _startFreshSessionForResumeLoading(s) {
  const cwd = (s && (s.cwd || s.project)) || '';
  try {
    showNewSessionModal();
    const cwdInput = document.getElementById('ns-cwd');
    if (cwdInput && cwd) cwdInput.value = cwd;
    const agentType = _clientAgentTypeForSession(s) || 'claude';
    try { _selectAgentCard(agentType + ':'); } catch (_) {}
  } catch (e) {
    toast('Open New Session manually' + (cwd ? ' with cwd: ' + cwd : ''), { type: 'info' });
  }
}

function _reloadCodexResumeRender(s) {
  const sessionId = _resumeClientSessionId(s);
  if (!s || !sessionId || !s.term) return;
  if (!Number.isFinite(s.term.cols) || !Number.isFinite(s.term.rows)) return;
  try { _sendTerminalRestoreRequest(sessionId, 'reconcile', { cols: s.term.cols, rows: s.term.rows }); } catch (_) {}
}

function _clearResumePromptPending(s) {
  if (!s) return;
  if (s._resumePromptPendingTimer) clearTimeout(s._resumePromptPendingTimer);
  s._resumePromptPendingTimer = null;
  s._resumePromptRequestPending = false;
}

function _submitResumePromptChoice(s, option, renderedIdentity) {
  const rs = _resumeStateForSession(s);
  const prompt = rs && rs.prompt;
  if (!s || !prompt || !rs.promptInputEnabled || !rs.structuredPrompt) return false;
  const identity = renderedIdentity || {
    generation: rs.generation,
    promptKey: prompt.promptKey || '',
    fingerprint: prompt.fingerprint || '',
  };
  const currentIdentity = String(prompt.promptKey || prompt.fingerprint || '');
  const clickedIdentity = String(identity.promptKey || identity.fingerprint || '');
  if (!clickedIdentity || clickedIdentity !== currentIdentity
      || Number(identity.generation) !== Number(rs.generation)) return false;
  const requestId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : 'resume-choice-' + Date.now();
  _clearResumePromptPending(s);
  s._resumePromptRequestId = requestId;
  s._resumePromptRequestPending = true;
  s._resumePromptPendingTimer = setTimeout(() => {
    if (s._resumePromptRequestId !== requestId || s._resumePromptRequestPending !== true) return;
    _clearResumePromptPending(s);
    s._resumePromptRequestId = '';
    _renderResumeOptionStrip(s);
    toast('The terminal did not confirm that choice. Try again.', {
      type: 'warning',
      key: 'resume-prompt-timeout:' + _resumeClientSessionId(s),
      rateLimitMs: RESUME_SELECT_PENDING_MS,
    });
  }, RESUME_SELECT_PENDING_MS);
  send({
    type: 'resume-prompt-select',
    id: _resumeClientSessionId(s),
    requestId,
    generation: Number(identity.generation),
    promptKey: String(identity.promptKey || ''),
    fingerprint: String(identity.fingerprint || ''),
    value: String(option && option.value || ''),
    label: String(option && option.label || ''),
  });
  _renderResumeOptionStrip(s);
  return true;
}

function _renderResumeOptionStrip(s) {
  if (!s || !s.container) return false;
  const existing = s.container.querySelector('.resume-option-strip');
  const rs = _resumeStateForSession(s);
  const prompt = rs && rs.prompt;
  if (!_resumeOptionStripEnabled() || !rs || String(rs.state || '') !== 'awaiting_user'
      || !rs.promptInputEnabled || !rs.structuredPrompt || !prompt
      || !Array.isArray(prompt.options) || !prompt.options.length) {
    if (existing) {
      existing.remove();
    }
    return false;
  }

  const promptKey = String(prompt.promptKey || prompt.fingerprint || '');
  const optionsKey = prompt.options
    .map((option) => String(option.value || '') + ':' + String(option.label || ''))
    .join('\n');
  const renderKey = [Number(rs.generation || 0), promptKey, optionsKey].join(':');
  if (existing && existing.dataset.renderKey === renderKey) {
    existing.querySelectorAll('.resume-option-chip').forEach((button) => {
      button.disabled = s._resumePromptRequestPending === true;
    });
    return true;
  }
  if (existing) existing.remove();

  const strip = document.createElement('div');
  strip.className = 'resume-option-strip';
  strip.dataset.renderKey = renderKey;
  strip.setAttribute('role', 'toolbar');
  strip.setAttribute('aria-label', String(prompt.title || 'Choose how to continue'));
  for (const option of prompt.options) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'resume-option-chip';
    button.textContent = String(option.label || option.value || 'Continue');
    button.dataset.generation = String(Number(rs.generation || 0));
    button.dataset.promptKey = String(prompt.promptKey || '');
    button.dataset.fingerprint = String(prompt.fingerprint || '');
    button.dataset.value = String(option.value || '');
    button.dataset.label = String(option.label || '');
    button.setAttribute('role', 'button');
    button.disabled = s._resumePromptRequestPending === true;
    button.addEventListener('click', () => _submitResumePromptChoice(s, option, {
      generation: Number(button.dataset.generation || 0),
      promptKey: button.dataset.promptKey,
      fingerprint: button.dataset.fingerprint,
    }));
    strip.appendChild(button);
  }
  s.container.appendChild(strip);
  return true;
}

function onResumePromptResult(msg) {
  const s = state.sessions.get(String(msg && msg.id || ''));
  if (!s) return;
  const knownRequest = !!msg.requestId && msg.requestId === s._resumePromptRequestId;
  if (!knownRequest) return;
  s._resumePromptLastResult = {
    ok: msg.ok === true,
    error: String(msg.error || ''),
    requestId: String(msg.requestId || ''),
    at: Date.now(),
  };
  if (msg.requestId === s._resumePromptRequestId) {
    _clearResumePromptPending(s);
    s._resumePromptRequestId = '';
  }
  if (msg.ok !== true && msg.error === 'choice_read_unavailable') {
    toast('CTM couldn\'t read this terminal — try again.', {
      type: 'warning',
      key: 'resume-prompt:' + String(msg.id || ''),
      rateLimitMs: 10000,
    });
  } else if (msg.ok !== true) {
    toast(msg.error === 'stale_prompt' ? 'That prompt changed. Review the current choices.' : 'Could not send that choice.', {
      type: 'warning',
      key: 'resume-prompt:' + String(msg.id || ''),
      rateLimitMs: 10000,
    });
  }
  _renderResumeOptionStrip(s);
}

function _renderResumeLoadingOverlay(s) {
  if (!s || !s.container) return false;
  const overlay = s.container.querySelector('.snapshot-loading-overlay');
  if (!overlay) return false;
  // The resume-blocked card shares this shell class (index.html
  // ~3825); its copy is the CARD's, and a loading label written here is what made a stranded card
  // read as a stuck resume. The card's renderer owns the shell until the server row's
  // resumeBlocked:false clears the store lifecycle in onSessionsList.
  if (_presentationStore.getSessionState(_resumeClientSessionId(s))?.lifecycle === 'resume-blocked') return false;
  const lbl = overlay.querySelector('.snapshot-loading-text');
  if (lbl) lbl.textContent = _resumeLoadingText(s);
  const rs = _resumeStateForSession(s);
  _renderResumeOptionStrip(s);
  if (_resumeTerminalFirstEnabled() && String(rs?.state || '') === 'awaiting_user') {
    _dismissLoadingOverlay(s, { authority: 'activation-ready' });
    return true;
  }
  if (rs && rs.showSlowProgress && !overlay.querySelector('.snapshot-loading-actions')) {
    const actions = document.createElement('div');
    actions.className = 'snapshot-loading-actions';
    const fresh = document.createElement('button');
    fresh.className = 'snapshot-loading-btn primary';
    fresh.textContent = 'Start a fresh session here';
    fresh.onclick = () => _startFreshSessionForResumeLoading(s);
    const reload = document.createElement('button');
    reload.className = 'snapshot-loading-btn';
    reload.textContent = 'Reload render';
    reload.onclick = () => _reloadCodexResumeRender(s);
    actions.appendChild(fresh);
    actions.appendChild(reload);
    overlay.appendChild(actions);
  }
  if (typeof _renderResumeSkeletonPreview === 'function') _renderResumeSkeletonPreview(s);
  return true;
}

function _renderCodexResumeLoadingOverlay(s) {
  return _renderResumeLoadingOverlay(s);
}

function _renderResumeSkeletonPreview(s) {
  if (!s || !s.container) return false;
  const overlay = s.container.querySelector('.snapshot-loading-overlay');
  if (!overlay) return false;
  const RS = (typeof window !== 'undefined' && window.ResumeState) || null;
  const rs = RS ? _resumeStateForSession(s) : null;
  let block = overlay.querySelector('.snapshot-loading-preview');
  const lines = (RS && rs && rs.showSkeleton) ? RS.previewLines(s.promptPreviews, { max: 6, width: 64 }) : [];
  if (!lines.length) { if (block) block.remove(); return false; }
  if (!block) {
    block = document.createElement('div');
    block.className = 'snapshot-loading-preview';
    block.appendChild(Object.assign(document.createElement('div'), { className: 'rs-skel-header' }));
    overlay.insertBefore(block, overlay.firstChild); // preview sits ABOVE the status/footer + actions
  }
  const header = block.querySelector('.rs-skel-header');
  if (header) header.textContent = rs.headerText || RS.STRINGS.skeletonHeader;
  // Reconcile the line rows in place (count == lines.length) so repeated ticks don't flicker.
  const rows = Array.from(block.querySelectorAll('.rs-skel-line'));
  for (let i = rows.length; i < lines.length; i++) {
    block.appendChild(Object.assign(document.createElement('div'), { className: 'rs-skel-line' }));
  }
  for (let i = lines.length; i < rows.length; i++) rows[i].remove();
  block.querySelectorAll('.rs-skel-line').forEach((row, i) => { row.textContent = lines[i]; });
  // The status card always retains the unified headline. The preview is independent content,
  // never an alternate owner of the resume status copy.
  const lbl = overlay.querySelector('.snapshot-loading-text');
  if (lbl) lbl.textContent = _resumeLoadingText(s);
  return true;
}

function _ensureResumeLoadingOverlay(s) {
  if (!s || !s.container) return;
  const sessionId = _resumeClientSessionId(s);
  if (!sessionId) return;
  if (!(state.activeTab === sessionId || (typeof isSessionVisibleInSplit === 'function' && isSessionVisibleInSplit(sessionId)))) return;
  try { _renderResumeChip(s); } catch (_) {}
  _renderResumeOptionStrip(s);
  const rs = _resumeStateForSession(s);
  if (_resumeTerminalFirstEnabled() && String(rs?.state || '') === 'awaiting_user') {
    _dismissLoadingOverlay(s, { authority: 'activation-ready' });
    return;
  }
  if (!_isResumeStillLoading(s)) return;
  if (!s.container.querySelector('.snapshot-loading-overlay')) _showLoadingOverlay(s, { resuming: true });
  _renderResumeLoadingOverlay(s);
}

function _ensureCodexResumeLoadingOverlay(s) {
  return _ensureResumeLoadingOverlay(s);
}

function _maybeSeedResumePreview(s, resuming) {
  if (!s || !resuming) return;
  _renderResumeSkeletonPreview(s);
  if (Array.isArray(s.promptPreviews) && s.promptPreviews.length) return;
  if (s._resumePreviewFetchTried) return;
  if (typeof _refreshPromptNavFromConversationTail !== 'function') return;
  s._resumePreviewFetchTried = true;
  const sessionId = _resumeClientSessionId(s);
  if (!sessionId) return;
  try {
    Promise.resolve(_refreshPromptNavFromConversationTail(sessionId, { limit: 12 }))
      .then(() => _renderResumeSkeletonPreview(s))
      .catch(() => {});
  } catch (_) {}
}

function _isPlainResumeLoadingState(state) {
  const St = (typeof window !== 'undefined' && window.ResumeState && window.ResumeState.STATES) || null;
  if (!St) return false;
  return state === St.SPAWNING || state === St.PREVIEW || state === St.SLOW
    || state === St.STREAMING || state === St.STALLED;
}

function _renderResumeChipFlyout(s, chip, rs) {
  const flyout = chip.querySelector('.resume-chip-flyout');
  if (!flyout) return;
  flyout.innerHTML = '';
  const detail = document.createElement('div');
  detail.className = 'resume-chip-flyout-text';
  const bootstrapUnavailable = s?._terminalBootstrapPending === true
    || s?._terminalBootstrapRetryable === true;
  // The flyout keyed its copy AND its Retry button off bare
  // _terminalBootstrapRetryable while the chip beside it uses the budget-aware terminalBootstrapChipState,
  // so mid-ladder the chip said "Synchronizing terminal…" while the flyout said "paused. Retry" --
  // a Retry that restarts a ladder already climbing. Both now read the SAME predicate: paused/Retry
  // once the budget is exhausted OR (runtime-23.js) the wait resolves; '' = still waiting.
  const bootstrapChipState = window.TerminalBootstrapClient.terminalBootstrapChipState({
    retryable: s?._terminalBootstrapRetryable === true,
    retryCount: s?._terminalBootstrapRetryCount,
    budget: window.TERMINAL_BOOTSTRAP_RETRY_BUDGET, sessionId: s?._id,
  });
  // Same precedence fix as the chip's own `chipText` above --
  // narration wins whenever it exists AND the bootstrap retry budget is not yet exhausted.
  // ...and `refused` sits above BOTH, in the same order the chip uses.
  // The flyout is the chip's own detail expansion; the two disagreeing about which fact is
  // most urgent is the identical pathology the comment above this block already describes.
  const refused = Date.now() < Number(s?._resumeInputRefusedUntil || 0);
  detail.textContent = refused
    ? 'Still resuming - key not sent'
    : (s?._restoreRetryNarration && !bootstrapChipState.exhausted)
      ? _restoreRetryLabel(s._restoreRetryNarration)
      : bootstrapUnavailable
        ? (bootstrapChipState.exhausted
          ? 'Terminal synchronization paused. Retry the current session route.'
          : ((typeof _terminalBootstrapChipResolvedText === 'function' && _terminalBootstrapChipResolvedText(s)) || bootstrapChipState.detail || 'Synchronizing the current terminal route…'))
        : _resumeLoadingText(s);
  flyout.appendChild(detail);
  const actions = document.createElement('div');
  actions.className = 'resume-chip-actions';
  if (bootstrapUnavailable && (bootstrapChipState.exhausted || (typeof _terminalBootstrapChipResolvedText === 'function' && !!_terminalBootstrapChipResolvedText(s)))) {
    const retry = document.createElement('button');
    retry.className = 'snapshot-loading-btn primary';
    retry.textContent = 'Retry';
    retry.onclick = (e) => {
      e.stopPropagation();
      _retryTerminalBootstrapFromUi(s);
      chip.classList.remove('rs-chip-expanded');
    };
    actions.appendChild(retry);
  }
  if (rs.state === window.ResumeState.STATES.STALLED) {
    const restart = document.createElement('button');
    restart.className = 'snapshot-loading-btn primary';
    restart.textContent = 'Restart';
    restart.onclick = (e) => { e.stopPropagation(); _retryBlockedResume(s); };
    actions.appendChild(restart);
    const keep = document.createElement('button');
    keep.className = 'snapshot-loading-btn';
    keep.textContent = 'Keep waiting';
    keep.onclick = (e) => { e.stopPropagation(); chip.classList.remove('rs-chip-expanded'); };
    actions.appendChild(keep);
  }
  const fresh = document.createElement('button');
  fresh.className = 'snapshot-loading-btn';
  fresh.textContent = 'Start a fresh session here';
  fresh.onclick = (e) => { e.stopPropagation(); _startFreshSessionForResumeLoading(s); };
  actions.appendChild(fresh);
  flyout.appendChild(actions);
}

function _renderResumeChip(s) {
  if (!s || !s.container || typeof document === 'undefined') return false;
  if (!_resumeChipUiEnabled()) {
    const off = s.container.querySelector('.resume-chip');
    if (off) off.remove();
    return false;
  }
  const sessionId = _resumeClientSessionId(s);
  const rs = _resumeStateForSession(s);
  const bootstrapUnavailable = s._terminalBootstrapPending === true
    || s._terminalBootstrapRetryable === true;
  const foreground = state.activeTab === sessionId
    || (typeof isSessionVisibleInSplit === 'function' && isSessionVisibleInSplit(sessionId));
  if (foreground && !bootstrapUnavailable) {
    const foregroundSignals = _resumeSignalsForSession(s);
    const foregroundElapsedMs = Math.max(0, Number(foregroundSignals?.elapsedMs || 0));
    // The reducer owns visibility. In particular, a large transcript whose input is still gated
    // deliberately sets chipVisible immediately; the generic sub-second narration delay must not
    // overrule that higher-value progress signal. Delay only reducers that still mark the chip
    // pending, preserving the quiet fast-resume experience.
    if (!rs?.chipVisible && foregroundElapsedMs < NARRATION_MIN_MS) {
      const activeChip = s.container.querySelector('.resume-chip');
      if (activeChip) activeChip.remove();
      if (s._resumeChipTicker) {
        clearInterval(s._resumeChipTicker);
        s._resumeChipTicker = null;
      }
      // This early return skips the render entirely, so nothing re-invokes
      // _renderResumeChip once NARRATION_MIN_MS elapses. On a genuinely SILENT resume (no PTY
      // bytes, no repaints — exactly the slow/stalled case where narration matters MOST) nothing
      // else would ever re-check, so the chip appeared late or never. Arm a one-shot that
      // re-evaluates once the threshold passes. Guarded on `resuming` — the same signal that
      // decides a chip could ever be wanted here — so it never fires for sessions that aren't
      // resuming at all, and it's idempotent: never stacks a second timer for this session.
      if (foregroundSignals?.resuming && !s._resumeChipNarrationTimer) {
        const waitMs = Math.max(0, NARRATION_MIN_MS - foregroundElapsedMs);
        s._resumeChipNarrationTimer = setTimeout(() => {
          s._resumeChipNarrationTimer = null;
          // REPORT: a failed narration repaint costs the user the progress chip on a silent
          // resume — exactly the case this timer exists for — so it must not vanish silently.
          try { _renderResumeChip(s); }
          catch (error) { console.warn('[resume-chip] narration timer render failed:', error?.message || error); }
        }, waitMs);
      }
      return false;
    } else if (s._resumeChipNarrationTimer) {
      clearTimeout(s._resumeChipNarrationTimer);
      s._resumeChipNarrationTimer = null;
    }
  }
  const renderStorm = s._resumeRenderStorm;
  const latestRenderStormEvent = renderStorm?.events?.at(-1);
  const latestRenderStormAt = Number(
    latestRenderStormEvent && typeof latestRenderStormEvent === 'object'
      ? latestRenderStormEvent.at
      : latestRenderStormEvent,
  ) || 0;
  const stabilizing = !!(renderStorm?.stabilizing
    && Date.now() - latestRenderStormAt <= 30000);
  if (!rs || (!rs.chipVisible && !stabilizing && !bootstrapUnavailable)) {
    const gone = s.container.querySelector('.resume-chip');
    if (gone) gone.remove();
    if (rs?.chipPending) {
      if (!s._resumeChipTicker) {
        s._resumeChipTicker = setInterval(() => {
          try { _renderResumeChip(s); } catch (_) {}
        }, 250);
      }
    } else if (s._resumeChipTicker) {
      clearInterval(s._resumeChipTicker);
      s._resumeChipTicker = null;
    }
    if (s._resumeChipNarrationTimer) {
      clearTimeout(s._resumeChipNarrationTimer);
      s._resumeChipNarrationTimer = null;
    }
    return false;
  }
  let chip = s.container.querySelector('.resume-chip');
  const wasExpanded = !!(chip && chip.classList.contains('rs-chip-expanded'));
  if (!chip) {
    chip = document.createElement('div');
    chip.className = 'resume-chip';
    chip.setAttribute('role', 'status');
    chip.setAttribute('aria-live', 'polite');
    const icon = document.createElement('span');
    icon.className = 'resume-chip-icon';
    const text = document.createElement('span');
    text.className = 'resume-chip-text';
    const flyout = document.createElement('div');
    flyout.className = 'resume-chip-flyout';
    chip.appendChild(icon);
    chip.appendChild(text);
    chip.appendChild(flyout);
    chip.addEventListener('click', () => chip.classList.toggle('rs-chip-expanded'));
    s.container.appendChild(chip);
  }
  chip.className = 'resume-chip ' + _chipStateClass(bootstrapUnavailable ? 'degraded' : rs.state)
    + (wasExpanded ? ' rs-chip-expanded' : '');
  const iconEl = chip.querySelector('.resume-chip-icon');
  const textEl = chip.querySelector('.resume-chip-text');
  if (iconEl) iconEl.textContent = bootstrapUnavailable ? '⚠' : (stabilizing ? '◌' : (rs.chipIcon || ''));
  const refused = Date.now() < Number(s._resumeInputRefusedUntil || 0);
  // The "give up" chip text only shows once the retry BUDGET is exhausted -- while a bounded
  // retry (or the visual base install itself) is still in flight, narrate progress instead of a false
  // "unavailable" that would outlive itself for up to 5 more attempts. The predicate is the pure,
  // independently-tested terminalBootstrapChipState (terminal-bootstrap-client.js) plus the
  // resolving state, _terminalBootstrapChipResolvedText (runtime-23.js: '' = still waiting, not resolved).
  const bootstrapChipState = window.TerminalBootstrapClient.terminalBootstrapChipState({
    retryable: s._terminalBootstrapRetryable === true,
    retryCount: s._terminalBootstrapRetryCount,
    budget: window.TERMINAL_BOOTSTRAP_RETRY_BUDGET, sessionId: s?._id,
  });
  // The chip-only mount path never shows the full
  // cover once content exists, so a retryable restore failure's "retry a of N" narration has no
  // consumer unless the chip itself carries it.
  // The OLD precedence put `bootstrapUnavailable` first, so on
  // the state-sync/keyframe bootstrap route a live
  // `_restoreRetryNarration` was permanently masked by the generic "Synchronizing terminal…"
  // text even though the server's retry wire contract had landed correctly. The
  // fix: narration wins whenever it exists AND the bootstrap retry budget is not yet exhausted
  // (an exhausted bootstrap must still show its own terminal "unavailable - Retry" text, since
  // that is a DIFFERENT failure than the launch-plan retry loop narration describes).
  // `refused` goes back ON TOP. It is feedback about a keystroke the
  // user typed A MOMENT AGO and we dropped -- the most urgent thing this chip can say, and it
  // self-expires in ~1s. Sinking it under the retry narration (which persists for a whole
  // multi-attempt loop) meant a user typing into a resuming session got no acknowledgement at
  // all. Precedence: refused > narration > bootstrapUnavailable > stabilizing > rs.chipText.
  const chipText = refused
    ? 'Still resuming - key not sent'
    : (s._restoreRetryNarration && !bootstrapChipState.exhausted)
      ? _restoreRetryLabel(s._restoreRetryNarration)
      : bootstrapUnavailable
        ? ((typeof _terminalBootstrapChipResolvedText === 'function' && _terminalBootstrapChipResolvedText(s)) || bootstrapChipState.text)
        : stabilizing ? 'Stabilizing view…' : (rs.chipText || '');
  if (textEl && textEl.textContent !== chipText) textEl.textContent = chipText;
  if (textEl && textEl.title !== chipText) textEl.title = chipText;
  _renderResumeChipFlyout(s, chip, rs);
  // A light ticker keeps the elapsed-time chip copy (SLOW / large-transcript) live without
  // requiring a full PTY-data-driven re-render; cleared once bytes start flowing or the chip
  // disappears (see the `!rs.chipVisible` branch above).
  const St = window.ResumeState.STATES;
  if (rs.state === St.SPAWNING || rs.state === St.PREVIEW || rs.state === St.SLOW
      || rs.state === St.STREAMING || rs.state === St.AWAITING_USER || rs.state === St.STALLED
      || stabilizing || bootstrapUnavailable || refused) {
    if (!s._resumeChipTicker) {
      s._resumeChipTicker = setInterval(() => { try { _renderResumeChip(s); } catch (_) {} }, 1000);
    }
  } else if (s._resumeChipTicker) {
    clearInterval(s._resumeChipTicker);
    s._resumeChipTicker = null;
  }
  if (s._resumeChipNarrationTimer) {
    clearTimeout(s._resumeChipNarrationTimer);
    s._resumeChipNarrationTimer = null;
  }
  return true;
}

function _clientResumeAttemptIsProvisional(s) {
  if (!s) return false;
  const resumeState = _resumeStateForSession(s);
  return !!(s._resumeBlocked || (resumeState && resumeState.inputEnabled === false));
}

function _terminalLifecycleOverlaySuppressed(s) {
  const id = s && (s.id || s._id);
  if (!id || typeof _streamState === 'undefined') return false;
  const view = _streamState.activeView.get(id) || 'terminal';
  return view === 'conversation';
}

function _ackLifecycleWakeTuiPaintedAfterFrame(s) {
  if (!s || s._wakeTuiPaintAckScheduled) return;
  s._wakeTuiPaintAckScheduled = true;
  requestAnimationFrame(function() {
    requestAnimationFrame(function() {
      s._wakeTuiPaintAckScheduled = false;
      send({ type: 'wake-tui-painted', id: s.id || s._id });
    });
  });
}

function _maybeSeedStateSyncResumeScrollback(s, id) {
  if (!s || !s.term) return;
  // A Codex seed is composed transcript history, which the reader owns; the live buffer holds
  // only what frames paint, so there is nothing to seed.
  if (_isClientCodexSession(s)) return;
  if (!(typeof window !== 'undefined' && window.CTM_STATE_SYNC === true)) return;
  if (!_sessionVisibleForTerminalRestore(id)) return;
  clearTimeout(s._stateSyncResumeScrollbackSeedTimer);
  clearTimeout(s._stateSyncVisibleScrollbackHealthTimer);
  s._stateSyncVisibleScrollbackHealthTimer = null;
  // A fresh resume ⇒ re-arm the seed state machine (clears a prior _Done so a 2nd restart re-seeds).
  s._stateSyncResumeSeedDone = false;
  s._stateSyncResumeSeedPending = true;
  s._stateSyncResumeSeedAttempts = 0;
  s._stateSyncVisibleScrollbackSeedRequestedAt = Date.now();
  // Let the server's restore repaint + the dims-reassert resize round-trip settle before the FIRST
  // serialize, so the snapshot reflects the resumed, resized-to-this-client grid.
  s._stateSyncResumeScrollbackSeedTimer = setTimeout(() => _runStateSyncResumeSeedAttempt(s, id), 600);
}

function _runStateSyncResumeSeedAttempt(s, id) {
  s._stateSyncResumeScrollbackSeedTimer = null;
  if (!s.term || !_sessionVisibleForTerminalRestore(id)) return;
  if (s._stateSyncResumeSeedDone) return; // onSnapshot applied a matched-width seed ⇒ stop re-requesting
  // During Codex's silent resume-load the live mirror can still be blank, but the server now handles
  // stateSyncScrollbackSeed by serving the validated durable scrollback file first. If that file is
  // unavailable or the dims do not match, the server keeps blank live snapshots suppressed while
  // session._resumeLoading is true, so it is safe to keep the bounded seed loop moving.
  if (_isLargeCodexResumeStillLoading(s)) {
    s._stateSyncResumeSeedDuringLargeLoadingAt = Date.now();
  }
  s._stateSyncResumeScrollbackSeededAt = Date.now();
  const attempts = (s._stateSyncResumeSeedAttempts = (Number(s._stateSyncResumeSeedAttempts) || 0) + 1);
  // No allowMismatchedCache: a stale-width cached snapshot scatters Claude/Codex cursor-forward
  // history (every wrapped word stranded at the old wrap columns). Request a fresh serialize at our
  // dims; the onSnapshot resume-seed guard applies it ONLY when the serialized width matches ours.
  _sendTerminalRestoreRequest(id, 'snapshot', {
    cols: s.term.cols,
    rows: s.term.rows,
    stateSyncScrollbackSeed: true,
    restoreReason: 'scrollback-seed',
  });
  if (attempts < STATE_SYNC_RESUME_SEED_MAX_ATTEMPTS) {
    s._stateSyncResumeScrollbackSeedTimer = setTimeout(() => _runStateSyncResumeSeedAttempt(s, id), STATE_SYNC_RESUME_SEED_RETRY_MS);
  } else {
    // Persistent mismatch / timeout storm — stop the tight loop, then let the visible-health retry
    // re-arm later. This covers restore storms where scrollback preparation finishes after the early
    // seed budget is exhausted; without the delayed re-arm, the visible tab stays permanently baseY=0.
    s._stateSyncResumeSeedPending = false;
    s._stateSyncResumeSeedExhaustedAt = Date.now();
    _scheduleStateSyncVisibleScrollbackHealth(s, id, 'resume-seed-exhausted', STATE_SYNC_VISIBLE_SCROLLBACK_RETRY_MS);
  }
}

function _stateSyncVisibleScrollbackBaseY(s) {
  try { return Number(s?.term?.buffer?.active?.baseY) || 0; }
  catch { return 0; }
}

function _maybeEnsureStateSyncVisibleScrollback(s, id, reason, opts) {
  opts = opts || {};
  if (!s || !s.term || !id) return false;
  if (!window.StateSyncClient || typeof window.StateSyncClient.visibleScrollbackSeedDecision !== 'function') {
    s._stateSyncVisibleScrollbackLastDecision = 'skip-no-helper';
    s._stateSyncVisibleScrollbackLastDecisionReason = reason || '';
    s._stateSyncVisibleScrollbackLastDecisionAt = Date.now();
    return false;
  }
  const buf = s.term.buffer && s.term.buffer.active;
  const now = Date.now();
  const decision = window.StateSyncClient.visibleScrollbackSeedDecision({
    stateSyncEnabled: window.CTM_STATE_SYNC === true,
    visible: _sessionVisibleForTerminalRestore(id),
    hasTerm: !!s.term,
    bufferType: buf && buf.type,
    baseY: buf && buf.baseY,
    emptyBaseYThreshold: STATE_SYNC_VISIBLE_SCROLLBACK_MIN_ROWS,
    pending: !!s._stateSyncResumeSeedPending,
    timerActive: !!s._stateSyncResumeScrollbackSeedTimer,
    restoreDeferred: _sessionRestoreDeferred(s),
    largeResumeLoading: _isLargeCodexResumeStillLoading(s),
    providerScrollbackCleared: !!s._stateSyncProviderScrollbackClearedAt,
    resumeRecovery: !!s._stateSyncResumeRecoveryEligible,
    now,
    lastSeedRequestAt: s._stateSyncVisibleScrollbackSeedRequestedAt || 0,
    minIntervalMs: opts.userInitiated ? STATE_SYNC_VISIBLE_SCROLLBACK_USER_RETRY_MS : STATE_SYNC_VISIBLE_SCROLLBACK_RETRY_MS,
    healthAttempts: s._stateSyncVisibleScrollbackHealthAttempts || 0,
    maxHealthAttempts: STATE_SYNC_VISIBLE_SCROLLBACK_MAX_REARMS,
    force: !!opts.force,
  });
  s._stateSyncVisibleScrollbackLastDecision = decision;
  s._stateSyncVisibleScrollbackLastDecisionReason = reason || '';
  s._stateSyncVisibleScrollbackLastDecisionAt = now;
  if (decision !== 'seed') return false;
  s._stateSyncVisibleScrollbackSeedReason = reason || 'visible-health';
  if (!opts.userInitiated) {
    s._stateSyncVisibleScrollbackHealthAttempts = (Number(s._stateSyncVisibleScrollbackHealthAttempts) || 0) + 1;
  }
  _maybeSeedStateSyncResumeScrollback(s, id);
  return true;
}

function _scheduleStateSyncVisibleScrollbackHealth(s, id, reason, delayMs, opts) {
  if (!s || !s.term || !id) return false;
  // A Codex seed is composed transcript history, which the reader owns; the live buffer holds
  // only what frames paint, so there is nothing to seed.
  if (_isClientCodexSession(s)) return false;
  if (!(typeof window !== 'undefined' && window.CTM_STATE_SYNC === true)) return false;
  if (s._stateSyncProviderScrollbackClearedAt && !s._stateSyncResumeRecoveryEligible && !(opts && opts.force)) {
    clearTimeout(s._stateSyncVisibleScrollbackHealthTimer);
    s._stateSyncVisibleScrollbackHealthTimer = null;
    return false;
  }
  if (_stateSyncVisibleScrollbackBaseY(s) >= STATE_SYNC_VISIBLE_SCROLLBACK_MIN_ROWS) {
    clearTimeout(s._stateSyncVisibleScrollbackHealthTimer);
    s._stateSyncVisibleScrollbackHealthTimer = null;
    return false;
  }
  if (s._stateSyncVisibleScrollbackHealthTimer) {
    s._stateSyncVisibleScrollbackHealthCoalescedReason = reason || '';
    return true;
  }
  const wait = Math.max(0, Number(delayMs) || 0);
  s._stateSyncVisibleScrollbackHealthScheduledAt = Date.now();
  s._stateSyncVisibleScrollbackHealthScheduledReason = reason || '';
  s._stateSyncVisibleScrollbackHealthScheduledDelayMs = wait;
  s._stateSyncVisibleScrollbackHealthTimer = setTimeout(() => {
    s._stateSyncVisibleScrollbackHealthTimer = null;
    s._stateSyncVisibleScrollbackHealthFiredAt = Date.now();
    s._stateSyncVisibleScrollbackHealthFiredReason = reason || '';
    if (!_maybeEnsureStateSyncVisibleScrollback(s, id, reason || 'visible-health', opts)) {
      if (_stateSyncVisibleScrollbackBaseY(s) < STATE_SYNC_VISIBLE_SCROLLBACK_MIN_ROWS
          && _sessionVisibleForTerminalRestore(id)
          && !(s._stateSyncResumeSeedPending || s._stateSyncResumeScrollbackSeedTimer)) {
        _scheduleStateSyncVisibleScrollbackHealth(s, id, 'visible-health-retry', STATE_SYNC_VISIBLE_SCROLLBACK_RETRY_MS);
      }
    }
  }, wait);
  return true;
}

function _resumeBlockedAgentLabel(s, msg) {
  const agentType = String(msg?.agentType || _clientAgentTypeForSession(s) || '');
  return (_clientAgentCaps(agentType) && _clientAgentCaps(agentType).label)
    || ({ claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', cursor: 'Cursor' }[agentType])
    || 'The agent';
}

// The session a card is about. The label/cwd expressions are the ones the store rebuild already
// used, lifted here so the identity line and the rebuild cannot drift apart.
function _resumeBlockedSessionLabel(s) {
  return (s && s.meta && s.meta.title) || (s && s.title) || 'Session';
}

function _resumeBlockedSessionCwd(s) {
  return (s && s.meta && (s.meta.cwd || s.meta.projectPath || s.meta.project_path)) || (s && s.cwd) || '';
}

// A folder is shown with the home prefix as `~`, so no absolute path reaches the card.
function _resumeBlockedFolder(cwd) {
  return String(cwd || '').replace(/^\/(?:Users|home)\/[^/]+/, '~');
}

// `{label} · {agent} · {folder} · last active {date}` — the folder and the date segments are
// dropped when CTM has nothing to put in them, never rendered empty.
function _resumeBlockedIdentity(s, msg) {
  const parts = [_resumeBlockedSessionLabel(s), _resumeBlockedAgentLabel(s, msg)];
  const folder = _resumeBlockedFolder(_resumeBlockedSessionCwd(s));
  if (folder) parts.push(folder);
  const seen = msg && msg.lastSeenAt ? new Date(msg.lastSeenAt) : null;
  if (seen && !Number.isNaN(seen.getTime())) parts.push(`last active ${seen.toLocaleDateString()}`);
  return parts.join(' · ');
}

// Leave the blocked card for the resuming cover (shared by Retry now and Resume from stored history).
function _enterResumingFromBlocked(s) {
  s._resumeBlocked = false;
  s._resumeBlockedRung = '';
  s._resumeBlockedCode = '';
  s._resumeBlockedMessage = '';
  // A manual retry always supersedes any in-flight server-retry
  // narration from a prior attempt.
  _clearRestoreRetryNarration(s);
  s._restoreDeferred = true;
  s._restoreResuming = true;
  s._restoreStarting = true;
  _clearSessionLifecycle(s, 'restore'); // drop the blocked card so a fresh loading cover mounts
  _showLoadingOverlay(s, { resuming: true });
  _ensureResumeLoadingOverlay(s);
}

function _resumeRetryMessage(s, sessionId) {
  return {
    type: 'resume-retry',
    id: sessionId,
    cols: Number(s.term?.cols || 0),
    rows: Number(s.term?.rows || 0),
    terminalDimsMeasured: !!s._terminalDimsMeasured,
  };
}

function _retryBlockedResume(s) {
  const sessionId = _resumeClientSessionId(s);
  if (!s || !sessionId) return false;
  _enterResumingFromBlocked(s);
  send(_resumeRetryMessage(s, sessionId));
  return true;
}

function _openBlockedResumeConversation(s) {
  const sessionId = _resumeClientSessionId(s);
  if (!s || !sessionId || typeof setSessionView !== 'function') return false;
  setSessionView(sessionId, 'conversation', { remember: true, source: 'resume-blocked' });
  return true;
}

// Dynamic "removed" copy for the two missing-
// transcript codes when the server found local evidence CTM ingested the transcript on THIS
// host (msg.localHistory === 'removed') -- every other code, and the 'never_seen' case, still
// reads the static RESUME_BLOCKED_COPY table unchanged (today's behavior). Assigned via
// `.textContent` below, never innerHTML, so no escHtml here -- textContent never interprets its
// argument as markup, and escHtml-ing first would show literal "&amp;" etc. to the user instead
// of escaping anything real.
function _formatResumeBlockedBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  const rounded = v >= 100 || i === 0 ? Math.round(v) : Math.round(v * 10) / 10;
  return `${rounded} ${units[i]}`;
}

// ONE "why" sentence, built only from recorded facts, first match wins. It says what CTM knows
// happened; it never guesses, and it never asks the user to touch a file. Empty when nothing is known.
function _resumeBlockedWhy(msg, agent) {
  const m = msg || {};
  // ` on <date>` only when the recorded date parses: an older manifest without the key never renders "Invalid Date".
  const on = (x) => { const t = x ? new Date(x) : null; return t && !Number.isNaN(t.getTime()) ? ` on ${t.toLocaleDateString()}` : ''; };
  if (m.trashReason === 'archived') return `CTM's archiver moved it${on(m.trashedAt)}. CTM no longer does this.`;
  if (m.trashReason === 'delete-session') return `It was moved to CTM's trash when this session was deleted${on(m.trashedAt)}.`;
  if (m.localHistory === 'removed') {
    const size = _formatResumeBlockedBytes(m.lastSeenBytes);
    const seen = on(m.lastSeenAt);
    return `CTM last saw it${seen || ' here'}${size ? ` (${size})` : ''}; it was removed outside CTM.`;
  }
  if (m.localHistory === 'never_seen') {
    return 'CTM never saw it on this machine.'
      + (m.code === 'missing_codex_rollout' ? '' : ' Claude Code deletes transcripts older than its retention period, 30 days by default.');
  }
  return '';
}

// The missing-transcript card is a pure function of the facts on the message (origin,
// localHistory, resumeRung, storeTurns).
// The RUNG picks the headline (localHistory and the trash reason only pick the "why"
// sentence), every missing-transcript card opens with an identity line, and no path ever reaches the
// title or the body — the paths live in the collapsed Details row the renderer builds.
function _resumeBlockedCopyForMsg(s, msg) {
  const code = (msg && msg.code) || '';
  const base = RESUME_BLOCKED_COPY[code];
  if (!base) return null;
  if (!_resumeBlockedIsMissingTranscript(msg)) return base;
  const agent = _resumeBlockedAgentLabel(s, msg);
  const origin = msg.origin || 'unknown';
  const rung = msg.resumeRung || '';
  const identity = _resumeBlockedIdentity(s, msg);
  // Where the transcript lives, keyed on the server's `transcriptState` — a file
  // deleted HERE and a file living on machine X are different truths and must not share a sentence. An
  // older server (no transcriptState on the message) keeps the origin-only copy below, unchanged.
  const host = msg.originHostname || 'another machine';
  if (msg.transcriptState === 'on_other_machine') {
    return {
      tone: 'info',
      identity,
      title: `This session was created on ${host}.`,
      body: msg.originIsPeer
        ? `Its ${agent} transcript is there. CTM copies it here once the session has exited there.`
        : `Its ${agent} transcript is there, and this machine is not syncing with it.`,
    };
  }
  if (msg.transcriptState === 'copy_pending') {
    return { tone: 'info', identity, title: `Copying this session's transcript from ${host}…`, body: 'Resume will work once the copy completes.' };
  }
  if (msg.transcriptState === 'deleted_after_copy') {
    return {
      tone: 'info',
      identity,
      title: "This session's transcript was deleted from this machine.",
      body: `It was copied here from ${host}; CTM does not know whether ${host} still has it.`,
    };
  }
  if (!msg.transcriptState && origin === 'other_instance') {
    return { tone: 'info', identity, title: 'This session was created on another CTM instance.', body: `Its ${agent} transcript lives there.` };
  }
  const why = _resumeBlockedWhy(msg, agent);
  const st = msg.storeTurns || { human: 0, total: 0 };
  if (rung === 'restore' || rung === 'trash') {
    let body = `Restore puts it back where ${agent} looks for it and resumes the session.`;
    if (why) body += ` ${why}`;
    if (msg.restoreError && msg.restoreError !== 'not_implemented') body += ` The last restore did not finish (${msg.restoreError}).`;
    return { tone: 'info', identity, title: `${agent} can't find this session's transcript, but CTM kept a copy.`, body };
  }
  if (rung === 'store') {
    const cc = String((msg.coverage && msg.coverage.storeComplete) || '');
    const coverage = cc === 'yes' || cc === 'no' ? `, ${_resumeStoreCompleteText(cc)}` : '';
    let body = `CTM saved ${Number(st.human) || 0} prompts (${Number(st.total) || 0} turns) of the conversation; ${agent} can start from them${coverage}.`;
    if (why) body += ` ${why}`;
    return { tone: 'info', identity, title: `${agent} can't find this session's transcript, and CTM has no copy of the file.`, body };
  }
  if (rung === '') {
    // Unknown rung (the ladder could not answer): never the "nothing to resume" copy.
    return { tone: 'info', identity, title: "CTM couldn't check this session's history.", body: 'The check did not finish.' };
  }
  if (rung === 'native') return { tone: 'info', identity, title: "This session's transcript is back.", body: '' };
  // rung 'fresh' (and any rung CTM does not recognise): nothing was stored, so there is nothing to resume.
  return { tone: 'info', identity, title: `${agent} can't find this session's transcript, and CTM saved none of it.`, body: why || 'There is nothing to resume.' };
}

// The missing-transcript card names the rung the
// resume ladder chose, the coverage of CTM's stored copy, and the actions that rung allows.
function _resumeStoreCompleteText(storeComplete) {
  return {
    yes: 'the stored copy is complete',
    no: 'the stored copy is known to be incomplete',
    unknown: 'whether the stored copy is complete is unknown',
  }[storeComplete] || 'whether the stored copy is complete is unknown';
}

function _resumeBlockedIsMissingTranscript(msg) {
  const code = (msg && msg.code) || '';
  return code === 'missing_claude_transcript' || code === 'missing_codex_rollout';
}

function _resumeBlockedStoredLine(msg) {
  const st = (msg && msg.storeTurns) || { human: 0, total: 0 };
  if (st.known === false) return msg.resumeRung ? 'CTM could not check its stored history.' : ''; // the unknown-rung body already says so
  const total = Number(st.total) || 0;
  if (total === 0) return 'CTM stored none of this conversation.';
  const coverage = msg.coverage;
  const tail = coverage && Number.isFinite(Number(coverage.turnsTotal))
    ? `, ${_resumeStoreCompleteText(coverage.storeComplete)}.`
    : '.';
  return `CTM has ${Number(st.human) || 0} prompts (${total} turns) of this conversation${tail}`;
}

function _resumeCheckedRungWord(rung) {
  if (!rung) return 'could not read stored history';
  return { store: 'stored history', restore: 'archived copy', trash: 'trashed copy' }[rung] || 'nothing stored';
}

function _resumeCheckedLine(checkedAt, rung) {
  const when = checkedAt ? new Date(checkedAt) : null;
  const time = when && !Number.isNaN(when.getTime()) ? when.toLocaleTimeString() : new Date().toLocaleTimeString();
  return `Checked ${time}: ${_resumeCheckedRungWord(rung)}`;
}

// The file facts live in ONE collapsed Details row under the buttons, never in the card's title,
// body or identity line (a path is not something the user should have to read, let alone act on). The
// row is rendered only when it would hold at least one value; lines are written with textContent only.
function _resumeBlockedDetailLines(msg, checked) {
  const m = msg || {};
  const rung = String(m.resumeRung || '');
  const lines = [];
  const transcript = String(m.originalPath || m.storedPath || '');
  if (transcript) lines.push({ key: 'transcript', text: `Transcript: ${transcript}` });
  const copyPath = String(m.trashPath || (rung === 'restore' ? 'CTM archive' : ''));
  if (copyPath) lines.push({ key: 'copy', text: `Copy: ${copyPath}` });
  if (checked) lines.push({ key: 'checked', text: _resumeCheckedLine(m.checkedAt, rung) });
  return lines;
}

function _renderResumeBlockedDetails(overlay, msg, checked) {
  const lines = _resumeBlockedIsMissingTranscript(msg) ? _resumeBlockedDetailLines(msg, checked) : [];
  let details = overlay.querySelector('.resume-blocked-details');
  if (!lines.length) {
    if (details) details.remove();
    return null;
  }
  if (!details) {
    details = document.createElement('details');
    details.className = 'resume-blocked-details';
    const summary = document.createElement('summary');
    summary.textContent = 'Details';
    details.appendChild(summary);
    overlay.appendChild(details);
  }
  for (const child of Array.from(details.children)) if (String(child.tagName || '').toLowerCase() !== 'summary') child.remove(); // HTML tagName is upper-case
  for (const line of lines) {
    const el = document.createElement('div');
    el.className = `resume-blocked-detail-line resume-blocked-detail-${line.key}`;
    el.textContent = line.text;
    details.appendChild(el);
  }
  return details;
}

function _resumeBlockedBodyWithStore(body, msg) {
  // The stored line rides on any card carrying store-turn facts, not only the missing codes.
  // A card with no ladder facts (storeTurns absent) keeps its body exactly as the code's copy wrote it.
  if (!msg || !msg.storeTurns || msg.storeTurns.known === undefined) return body;
  // On a missing-transcript card the stored coverage is the RUNG's own sentence (the
  // card copy already wrote it), so nothing is appended here. No card ever names a path or tells the user
  // to move a file: paths live in the Details row, and "Restore and resume" does the restore itself.
  if (_resumeBlockedIsMissingTranscript(msg)) return body;
  let text = [body, _resumeBlockedStoredLine(msg)].filter(Boolean).join(' ');
  if (msg.restoreError && msg.restoreError !== 'not_implemented') text += '\nRestore failed: ' + msg.restoreError;
  return text;
}

// The facts the card was last rendered from; the sessions-list projection compares against them.
function _resumeBlockedFactsOf(msg) {
  const st = (msg && msg.storeTurns) || {};
  return {
    resumeRung: (msg && msg.resumeRung) || '',
    origin: (msg && msg.origin) || 'unknown',
    localHistory: (msg && msg.localHistory) || '',
    checkedAt: (msg && msg.checkedAt) || '',
    storeHuman: Number(st.human) || 0,
    storeTotal: Number(st.total) || 0,
  };
}

function _resumeBlockedFactsChanged(prev, msg) {
  const next = _resumeBlockedFactsOf(msg);
  return !prev || Object.keys(next).some((k) => prev[k] !== next[k]);
}

function _resumeBlockedNote(s, text) {
  const overlay = s && s.container && s.container.querySelector('.snapshot-loading-overlay');
  if (!overlay) return;
  let note = overlay.querySelector('.snapshot-loading-restore-note');
  if (!note) {
    note = document.createElement('div');
    note.className = 'snapshot-loading-restore-note';
    note.style.cssText = 'margin-top:8px;font-size:12px;opacity:0.85;';
    overlay.appendChild(note);
  }
  note.textContent = text;
}

// "Resume from stored history": write a new transcript from CTM's stored rows, then open it in a new tab.
async function _resumeBlockedFromStore(s, msg, btn) {
  const sessionId = _resumeClientSessionId(s);
  if (!s || !sessionId) return;
  const provider = _clientNormalizeAgentType(msg.agentType || _clientAgentTypeForSession(s)) === 'codex' ? 'codex' : 'claude';
  const cwd = _resumeBlockedSessionCwd(s);
  const label = _resumeBlockedSessionLabel(s);
  const idle = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Starting…';
  try {
    const r = await fetch('/api/session/resume-from-store', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ctmSessionId: sessionId, provider }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.agentSessionId) {
      toast(data.message || 'Could not resume from stored history.', { type: 'error', key: 'resume-from-store-failed' });
      btn.disabled = false;
      btn.textContent = idle;
      return;
    }
    _enterResumingFromBlocked(s);
    _launchResumedAgentSession(provider, data.agentSessionId, data.cwd || cwd, label, sessionId);
  } catch (e) {
    toast('Could not resume from stored history: ' + ((e && e.message) || 'error'), { type: 'error', key: 'resume-from-store-failed' });
    btn.disabled = false;
    btn.textContent = idle;
  }
}

// "Restore and resume": ask CTM to put the archived or trashed copy back, then retry the native resume.
async function _resumeBlockedRestore(s, msg, btn) {
  const sessionId = _resumeClientSessionId(s);
  if (!s || !sessionId) return;
  const idle = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Restoring…';
  try {
    const r = await fetch('/api/session/restore-transcript', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ctmSessionId: sessionId, provider: msg.agentType || '' }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.restored) { _retryBlockedResume(s); return; }
    // not_implemented is reported as it is: restore is not built yet, nothing was changed.
    _resumeBlockedNote(s, data.message || 'Could not restore the transcript.');
  } catch (e) {
    _resumeBlockedNote(s, 'Could not restore the transcript: ' + ((e && e.message) || 'error'));
  }
  btn.disabled = false;
  btn.textContent = idle;
}

function _resumeBlockedButton(actions, label, onclick, primary) {
  const btn = document.createElement('button');
  btn.className = 'snapshot-loading-btn' + (primary ? ' primary' : '');
  btn.textContent = label;
  btn.onclick = () => onclick(btn);
  actions.appendChild(btn);
  return btn;
}

// The third recovery option is a text link, not a fourth equal button. Same handler map.
function _resumeBlockedLinkButton(actions, label, onclick) {
  const btn = document.createElement('button');
  btn.className = 'resume-blocked-link';
  btn.textContent = label;
  btn.onclick = () => onclick(btn);
  actions.appendChild(btn);
  return btn;
}

// Buttons of the card as data: a pure function of the message facts, no DOM. Missing-transcript
// cards offer only the actions their rung can honor; the store is primary for an oversized Codex rollout.
// The store rebuild asks the ladder whether the native transcript is
// gone. It is offered ONLY on a missing-transcript code whose rung is store, fresh or '' (unknown), or
// when offerStoreFirst is true -- never on a non-missing code and never on rung native, restore or trash.
function _resumeBlockedActionsFor(msg) {
  const missing = _resumeBlockedIsMissingTranscript(msg);
  const m = msg || {};
  const fresh = { id: 'fresh', label: 'Start fresh here', primary: false };
  // At most two buttons and one text link, exactly one button primary. `link: true` marks the
  // action the renderer draws AFTER the buttons as a text-styled link (same handler map).
  const conversation = { id: 'conversation', label: 'Open Conversation', primary: false };
  const conversationLink = { ...conversation, link: true };
  const store = (primary) => ({ id: 'store', label: 'Resume from stored history', primary });
  const check = { id: 'check', label: 'Check again', primary: false };
  const st = m.storeTurns || { human: 0, total: 0 };
  const hasStore = Number(st.total) > 0;
  // Non-missing codes keep today's list exactly.
  if (!missing) return [{ id: 'retry', label: 'Retry now', primary: true }, fresh, conversation];
  if (m.offerStoreFirst === true) return [store(true), { id: 'retry', label: 'Retry now', primary: false }, conversationLink];
  const rung = String(m.resumeRung || '');
  if (rung === 'restore' || rung === 'trash') {
    // The rung can put the original back itself, so it leads and "Check again" is gone.
    const list = [{ id: 'restore', label: 'Restore and resume', primary: true }, fresh];
    if (hasStore) list.push(conversationLink);
    return list;
  }
  if (rung === 'store') return [store(true), fresh, conversationLink];
  if (rung === '') { // unknown: the answer is a re-check -- the check itself is what failed
    return hasStore ? [{ ...check, primary: true }, fresh, conversationLink] : [{ ...check, primary: true }, fresh];
  }
  // rung native with a missing transcript: the file is back, so resuming leads and the store is gone.
  if (rung === 'native') return [{ id: 'retry', label: 'Resume', primary: true }, fresh];
  return [{ ...fresh, primary: true }];
}

function _appendResumeBlockedActions(actions, s, msg) {
  const staleNote = actions.parentNode && actions.parentNode.querySelector('.snapshot-loading-restore-note');
  if (staleNote) staleNote.remove();
  const handlers = {
    retry: () => _retryBlockedResume(s),
    store: (b) => _resumeBlockedFromStore(s, msg, b),
    restore: (b) => _resumeBlockedRestore(s, msg, b),
    fresh: () => _startFreshSessionForResumeLoading(s),
    conversation: () => _openBlockedResumeConversation(s),
    check: (b) => _checkBlockedResumeAgain(s, b),
  };
  const list = _resumeBlockedActionsFor(msg);
  for (const action of list.filter((a) => !a.link)) {
    const handler = handlers[action.id];
    // Every click on a blocked card's button records which button it was before the
    // handler runs, so a card's outcome is attributable to the action the user actually pressed.
    const traced = typeof handler !== 'function' ? handler : (...args) => {
      send({ type: 'client-diag', id: _resumeClientSessionId(s), event: 'resume-blocked-action', details: { action: action.id, code: String(msg.code || '') } });
      return handler(...args);
    };
    _resumeBlockedButton(actions, action.label, traced, action.primary);
  }
  for (const action of list.filter((a) => a.link)) {
    const handler = handlers[action.id];
    const traced = typeof handler !== 'function' ? handler : (...args) => {
      send({ type: 'client-diag', id: _resumeClientSessionId(s), event: 'resume-blocked-action', details: { action: action.id, code: String(msg.code || '') } });
      return handler(...args);
    };
    _resumeBlockedLinkButton(actions, action.label, traced);
  }
  if (_resumeBlockedIsMissingTranscript(msg) && msg.restoreError === 'not_implemented') {
    _resumeBlockedNote(s, 'Restore lands with the archive work');
  }
}

// "Check again": re-ask the server for the facts without leaving the card (no loading cover, no
// flag clearing). The reply is either a fresh `resume-blocked` (normal re-render) or
// `resume-retry-noop` (onResumeRetryNoop); a bounded timer resets the button if neither arrives.
function _clearResumeCheckPending(s) {
  clearTimeout(s._resumeCheckTimer);
  s._resumeCheckTimer = null;
  s._resumeCheckPending = false;
}

function _checkBlockedResumeAgain(s, btn) {
  const sessionId = _resumeClientSessionId(s);
  if (!s || !sessionId) return false;
  btn.textContent = 'Checking\u2026';
  clearTimeout(s._resumeCheckTimer);
  s._resumeCheckPending = true;
  s._resumeCheckTimer = setTimeout(() => {
    s._resumeCheckTimer = null;
    s._resumeCheckPending = false;
    // Resolve at fire time: a surface round trip re-renders the card, detaching the clicked button.
    const actions = s.container && s.container.querySelector('.snapshot-loading-actions');
    for (const b of (actions ? Array.from(actions.children) : [])) if (b.textContent === 'Checking\u2026') b.textContent = 'Check again';
    btn.textContent = 'Check again';
  }, 15000);
  send(_resumeRetryMessage(s, sessionId));
  return true;
}

// The server found nothing to change: keep the card, stamp when it checked, reset the button.
function onResumeRetryNoop(msg) {
  const s = msg && msg.id && state.sessions.get(msg.id);
  if (!s || !s._resumeCheckPending) return;
  _clearResumeCheckPending(s);
  const overlay = s.container && s.container.querySelector('.snapshot-loading-overlay');
  // The stamp goes in the Details row (written once, replaced in place) -- never into the body.
  const rendered = s._resumeBlockedMsg || msg;
  if (overlay) {
    _renderResumeBlockedDetails(overlay, {
      ...rendered,
      resumeRung: rendered.resumeRung || s._resumeBlockedRung || '',
      checkedAt: msg.checkedAt,
    }, true);
  }
  const actions = overlay && overlay.querySelector('.snapshot-loading-actions');
  for (const b of (actions ? Array.from(actions.children) : [])) if (b.textContent === 'Checking\u2026') b.textContent = 'Check again';
}

// The rail line that stands in for the card while the Conversation surface is active.
function _resumeBlockedRailText(s) {
  const msg = s && s._resumeBlockedMsg;
  if (!msg) return 'This session cannot resume here.';
  const copy = _resumeBlockedCopyForMsg(s, msg);
  return (copy && copy.title) || 'This session cannot resume here.';
}

// Returning to the terminal re-mounts an EMPTY lifecycle shell (the renderer only knows the state);
// the card content is the card painter's, so repaint it from the last rendered message.
function _remountResumeBlockedCard(s) {
  if (!s || !s._resumeBlocked || !s._resumeBlockedMsg) return false;
  if (typeof _terminalLifecycleOverlaySuppressed === 'function' && _terminalLifecycleOverlaySuppressed(s)) return false;
  return _renderResumeBlockedOverlay(s, s._resumeBlockedMsg, { remount: true });
}

function _renderResumeBlockedOverlay(s, msg, opts) {
  if (!s || !s.container) return false;
  const copy = _resumeBlockedCopyForMsg(s, msg);
  if (!copy) return false;
  s._resumeBlockedMsg = msg;
  clearTimeout(s._loadingOverlayTimer);
  s._loadingOverlayTimer = null;
  _projectSessionLifecycle(s, 'resume-blocked'); // the renderer mounts (or keeps) the shell
  // The card the user actually saw is recorded once per render, with the action list it
  // offered -- the server side alone cannot say which of the three cards for one code was painted.
  send({
    type: 'client-diag', id: _resumeClientSessionId(s), event: 'resume-blocked-card',
    details: {
      code: String(msg.code || ''), rung: String(msg.resumeRung || ''),
      storeHuman: Number(msg.storeTurns && msg.storeTurns.human) || 0,
      actions: _resumeBlockedActionsFor(msg).map((a) => a.id).join(','),
    },
  });
  const overlay = s.container.querySelector('.snapshot-loading-overlay');
  // Off the terminal the renderer withholds the element on purpose: the rail line represents the card.
  if (!overlay) return typeof _terminalLifecycleOverlaySuppressed === 'function' && _terminalLifecycleOverlaySuppressed(s);
  overlay.classList.remove('is-resume-blocked-info', 'is-resume-blocked-warn');
  overlay.classList.add('is-resume-blocked', copy.tone === 'warn' ? 'is-resume-blocked-warn' : 'is-resume-blocked-info');
  const preview = overlay.querySelector('.snapshot-loading-preview');
  if (preview) preview.remove();
  let lbl = overlay.querySelector('.snapshot-loading-text');
  if (!lbl) {
    lbl = document.createElement('span');
    lbl.className = 'snapshot-loading-text';
    overlay.insertBefore(lbl, overlay.firstChild);
  }
  lbl.classList.add('is-static');
  // Every missing-transcript card names its subject first, in its own dim line above the headline.
  let ident = overlay.querySelector('.resume-blocked-identity');
  if (copy.identity) {
    if (!ident) {
      ident = document.createElement('div');
      ident.className = 'resume-blocked-identity';
      overlay.insertBefore(ident, lbl);
    }
    ident.textContent = copy.identity;
  } else if (ident) {
    ident.remove();
  }
  const agentLabel = _resumeBlockedAgentLabel(s, msg);
  const attempts = Math.max(0, Number(msg?.attempts || 0));
  let body = _resumeBlockedBodyWithStore(copy.body, msg);
  if (msg?.code === 'resume_exit_loop') {
    body = `${agentLabel} exited ${attempts || 3} times while resuming.`;
  } else if (msg?.code === 'resume_no_frame') {
    body = `${agentLabel} is producing output but never painted its screen.`;
  }
  const remount = !!(opts && opts.remount);
  let checked = false;
  if (!remount && s._resumeCheckPending && _resumeBlockedIsMissingTranscript(msg)) {
    // A Check again was in flight: this re-render is its answer. The stamp lives in Details.
    _clearResumeCheckPending(s);
    checked = true;
  }
  lbl.textContent = copy.title + (body ? '\n' + body : '');
  let detail = overlay.querySelector('.snapshot-loading-detail');
  const detailLines = String(msg?.detail || '').trim().split(/\r?\n/).filter(Boolean).slice(-6);
  if (detailLines.length) {
    if (!detail) {
      detail = document.createElement('pre');
      detail.className = 'snapshot-loading-detail';
      overlay.appendChild(detail);
    }
    detail.textContent = 'Last output:\n' + detailLines.join('\n');
  } else if (detail) {
    detail.remove();
  }
  let actions = overlay.querySelector('.snapshot-loading-actions');
  if (!actions) {
    actions = document.createElement('div');
    actions.className = 'snapshot-loading-actions';
    overlay.appendChild(actions);
  }
  actions.innerHTML = '';
  _appendResumeBlockedActions(actions, s, msg);
  if (typeof resumeBlockedOpenOnMachineAction === 'function') resumeBlockedOpenOnMachineAction(msg, actions, s); // hub
  if (remount && s._resumeCheckPending) {
    // A Check again is still in flight: a surface round trip is not its answer.
    for (const b of Array.from(actions.children)) if (b.textContent === 'Check again') b.textContent = 'Checking\u2026';
  }
  // The file facts are the LAST thing on the card, under the buttons -- a collapsed disclosure, not
  // something the user has to read or act on. Rendered after the actions so the DOM order is the visual order.
  _renderResumeBlockedDetails(overlay, msg, checked);
  return true;
}

// A Resume clicked from the Recent list targets a session with no tab: the server sends
// `resume-blocked` and no `created`. Build the tab through the one shape helper so the card has a
// surface to mount on, then make it the active tab.
function _mountResumeBlockedSession(id, msg) {
  const recent = typeof _recentSessionForTabId === 'function' ? _recentSessionForTabId(id) : null;
  const label = (msg && msg.label) || recent?.label || recent?.title || String(id).slice(0, 8);
  const s = _ensureTerminalSessionClientShape(id, {
    id,
    label,
    title: label,
    cwd: (msg && msg.cwd) || recent?.cwd || '',
    agentType: (msg && msg.agentType) || recent?.agent || null,
    status: 'stopped',
  });
  if (!s) return null;
  if (!state.tabOrder.includes(id)) {
    state.tabOrder.push(id);
    saveTabOrder();
  }
  activateTab(id);
  return state.sessions.get(id) || s;
}

function onSessionResumeBlocked(msg) {
  const id = msg && msg.id;
  let s = id && state.sessions.get(id);
  if (!s && id) s = _mountResumeBlockedSession(id, msg);
  if (!s) return;
  // A server-authoritative deterministic block also ends the
  // retry loop -- clear any in-flight narration before it can clobber the chip or pin the cover.
  _clearRestoreRetryNarration(s);
  s._restoreDeferredStarting = false;
  s._restoreDeferredReady = false;
  s._resumeBlocked = true;
  s._resumeBlockedCode = (msg && msg.code) || '';
  // The ladder rung, read by stream-view's _defaultSurfaceForBlockedSession.
  const prevRung = s._resumeBlockedRung || '';
  const wasPending = s._resumeCheckPending === true; // the render below consumes it; a re-check is not a new block
  s._resumeBlockedRung = String((msg && msg.resumeRung) || '');
  s._resumeBlockedMessage = (msg && msg.message) || '';
  s._resumeBlockedDetail = (msg && msg.detail) || '';
  s._resumeBlockedAttempts = Math.max(0, Number(msg && msg.attempts) || 0);
  s._resumeBlockedFacts = _resumeBlockedFactsOf(msg);
  _applySessionLifecycleState(s, 'deferred');
  _clearSessionLifecycle(s, 'park');
  _setSessionLifecycleBanner(s, '', 'deferred');
  _clearSessionRestoreUiState(s);
  // A server-authoritative block revokes any activation lease that may have settled in the same
  // delivery turn. Server admission already fails closed on `_resumeBlocked`; mirror that fact in
  // xterm immediately so the cursor/composer never presents a writable terminal over the card.
  // The lease-shaped 2nd argument
  // was already ignored by the raw ownership decision -- `_resumeBlocked` (set above) folds
  // directly into `ptyAlive` in `_terminalInputOwnershipForSession` (runtime-12.js), so a bare
  // re-sync recomputes the same `disableStdin:true` result through the transport ladder.
  _syncTerminalInputOwnership(s);
  s.needsAttach = true;
  s._snapshotPending = null;
  s._snapshotInterimPendingAt = 0;
  s._restorePlaceholderActive = false;
  s._restoreStartupNoticeActive = false;
  if (s._snapshotRetryTimer) clearTimeout(s._snapshotRetryTimer);
  s._snapshotRetryTimer = null;
  if (!s.container || !_renderResumeBlockedOverlay(s, msg)) {
    // No container yet, or an unrecognized code — never invent false calm; use the same honest
    // red failure banner as a generic restore failure.
    // Retract the block we just set BEFORE falling back. For the
    // CLIENT-owned `restore_retries_exhausted` code the sessions-list guard
    // refuses to clear it, so a flag left set with no card mounted revoked input permanently --
    // unclearable until reload. Only this code is client-owned; a server-authoritative block is
    // left exactly as it is (the server will re-assert it).
    _clearExhaustedResumeBlock(s);
    onSessionRestoreFailed(msg);
  }
  // The rung can arrive after activation; re-apply the surface on the transition INTO 'store' only,
  // never on a repeat message (the user may have chosen 'Resume options' since).
  if (!wasPending && s._resumeBlockedRung === 'store' && prevRung !== 'store' && state.activeTab === id
      && typeof _sessionSurfacePreference === 'function' && !_sessionSurfacePreference(id)
      && typeof applySessionSurfacePreference === 'function') {
    applySessionSurfacePreference(id);
  }
}

function _ensureTerminalSessionClientShape(id, meta) {
  let existing = id && state.sessions.get(id);
  const liveStatus = normalizeLiveSessionStatus(meta?.liveStatus || meta?.status);
  const warmLive = liveStatus !== 'stopped' && liveStatus !== 'exited';
  if (!existing || _sessionIsNativeMemda(existing)
      || (warmLive && existing.terminalBuildFailed !== true && (!existing.term || existing.needsTerminal === true))) {
    if (existing) {
      _terminalReleaseSessionAttachmentSources(existing);
      _disposeSessionClientSurface(existing);
    }
    _disposeMemdaSessionController(id, 'surface-replaced');
    state.sessions.delete(id);
    _presentationStore.removeSession(id);
    if (warmLive) _buildWarmTerminalOrStub(id, () => createTerminal(id, { active: false, agentType: meta?.agentType || meta?.type || '', agentCapabilities: meta?.agentCapabilities || null }));
    else _createTerminalStub(id);
    existing = state.sessions.get(id);
  }
  const s = state.sessions.get(id);
  if (s) {
    s.meta = { ...(s.meta || {}), ...(meta || {}) }; for (const k of Object.keys(meta || {})) { const v = meta[k]; s.meta[k] = Array.isArray(v) ? v.slice() : (v && typeof v === 'object' && !(v instanceof Date) ? { ...v } : v); } // Own one-level copies of the row's arrays/objects
    if (s.meta.type === 'memda') s.meta.type = 'pty';
    if (warmLive && s.term) {
      s.needsTerminal = false;
      s.needsAttach = true;
      _registerWarmSessionSurface(id, s);
    }
  }
  return s || null;
}

function activeSessionAgentOutputAtMs(s, now = Date.now()) {
  return SessionActivityUtils.sessionRecency(s, now).atMs;
}

function updateActiveListExpansionFromDividerDrag(deltaY, opts) {
  if (!activeListCanCollapse()) return false;
  opts = opts || {};
  const movement = Number(deltaY) || 0;
  const rowDelta = movement > 0
    ? Math.floor(movement / ACTIVE_LIST_ROW_STEP_PX)
    : Math.ceil(movement / ACTIVE_LIST_ROW_STEP_PX);
  if (rowDelta === 0) return false;
  const total = activeListSessionCount();
  const baseLimit = Number.isFinite(Number(opts.startLimit))
    ? Number(opts.startLimit)
    : activeListEffectiveVisibleLimit(total);
  return setActiveListVisibleLimit(baseLimit + rowDelta, opts);
}

function _activeSessionPointerActivationIsFresh(id, origin) {
  const activation = _sessionPointerDownActivation;
  return !!(activation && activation.id === id && Date.now() - activation.at < 1500
    && (!origin || activation.origin === origin));
}

function bindActiveSessionListActivation(list) {
  if (!list || list._activeSessionActivationBound || !list.addEventListener) return;
  list._activeSessionActivationBound = true;
  list.addEventListener('pointerdown', handleActiveSessionListPointerDown, true);
  list.addEventListener('pointerover', handleActiveSessionListPointerOver, true);
  list.addEventListener('pointerout', handleActiveSessionListPointerOut, true);
}

function _clientWaitingHasUnsubmittedInput(s) {
  return !!(s &&
    s._lastNonResolvingWaitingInputAt &&
    (!s._lastWaitingResolveInputAt ||
      s._lastNonResolvingWaitingInputAt > s._lastWaitingResolveInputAt));
}

function _clientWaitingForInputIsStale(s, now = Date.now()) {
  if (!s || !s._waitingForInput) return false;
  if (_isClientBlockingWaitingReason(s._waitingReason || '')) return false;
  if (_clientWaitingHasUnsubmittedInput(s)) return false;
  const waitingAt = _clientTimeMs(s._waitingForInputAt, 0);
  return !!(waitingAt && (now - waitingAt) > CLIENT_WAITING_INPUT_STALE_MS);
}

function _markClientUiRefreshOutputSuppression(s) {
  if (!s) return;
  s._uiRefreshStatusOnlySuppressUntil = Date.now() + UI_REFRESH_STATUS_ONLY_SUPPRESS_MS;
}

function _shouldSuppressClientUiRefreshOutput(s, data) {
  // During the UI-refresh window after tab activation / attach / resize, ANY
  // output (not just Codex status-only chunks) should be ignored for status
  // bookkeeping. Otherwise TUI redraw frames bump _lastOutputAt and the
  // recent-output precedence path returns 'running' for an idle/waiting tab.
  // data param kept for call-site compatibility.
  void data;
  if (!s) return false;
  const until = s._uiRefreshStatusOnlySuppressUntil || 0;
  return !!(until && Date.now() < until);
}

function activeTerminalOwnsInputFocus() {
  const sessionId = state.activeTab;
  if (!sessionId || sessionId === 'rules') return false;
  const s = state.sessions.get(sessionId);
  const active = document.activeElement;
  return !!(
    s &&
    s.container &&
    active &&
    s.container.contains(active) &&
    isTerminalFocusElement(active)
  );
}

function scheduleInputSafeSessionListRender() {
  _statusSensitiveRenderPending = true;
  if (!_statusSensitiveRenderPendingAt) _statusSensitiveRenderPendingAt = Date.now();
  // The gate owns the final timer and re-checks focus at the exact commit point. Delegating to
  // renderSessionList()'s older debounce would leave a 100 ms race in which terminal focus could
  // return before its force-render callback fired.
  if (activeTerminalOwnsInputFocus()) {
    _armStatusSensitiveSessionListRender();
    return;
  }
  _commitStatusSensitiveSessionListRender();
}

function setupRenameInput(input, currentText, finish) {
  // Stop events from bubbling to parent (e.g., activateTab → steal focus)
  for (const evt of ['click', 'mousedown', 'mouseup', 'pointerdown', 'dblclick']) {
    input.addEventListener(evt, (e) => e.stopPropagation());
  }
  input.addEventListener('blur', finish);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(); }
    if (e.key === 'Escape') { e.preventDefault(); input.value = currentText; finish(); }
  });
  input.addEventListener('keyup', (e) => e.stopPropagation());
}

function updateTabOverflowBtn(scrollContainer) {
  scrollContainer = scrollContainer || document.getElementById('tabbar-scroll');
  const btn = document.getElementById('tab-overflow-btn');
  const countEl = document.getElementById('tab-overflow-count');
  if (!scrollContainer || !btn) return;
  const tabs = scrollContainer.querySelectorAll('.tab');
  const overviewTab = document.querySelector('#tabbar .sessions-overview-tab');
  const isOverflowing = isTabbarOverflowing(scrollContainer);
  btn.classList.toggle('visible', isOverflowing);
  if (isOverflowing && countEl) {
    const tabCount = tabs.length + (overviewTab ? 1 : 0);
    countEl.textContent = String(tabCount);
    btn.title = 'Open tab list (' + tabCount + ' tabs)';
    btn.setAttribute('aria-label', 'Open tab list, ' + tabCount + ' tabs');
  } else {
    closeTabOverflowMenu();
  }
}
