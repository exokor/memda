'use strict';

// Split (hand): the prompt-chip jump targets, the Codex prompt-history hydration/affordance layer and
// the terminal tail-readiness derivation, moved verbatim out of runtime-13.js (near the 1500-line cap).
// Loaded immediately after runtime-13.js on every page that loads it; both are classic scripts sharing
// the same global scope.

function _jumpTerminalCurrentPromptChipToPrompt(id) {
  const s = state.sessions.get(id);
  if (!s || !s.term) return;
  let target = PROMPT_CHIP_VIEWPORT_ANCHOR ? s._terminalCurrentPromptChipTarget : null;
  if (!target) target = _latestTerminalCurrentPromptTarget(id, s, { force: true });
  _jumpTerminalCurrentPromptTarget(id, target, 'terminal-current-prompt-jump');
}

function _jumpTerminalCurrentPromptChipToLatest(id) {
  const s = state.sessions.get(id);
  if (!s || !s.term) return;
  const target = _latestTerminalCurrentPromptTarget(id, s, { force: true });
  if (target.unmapped || !(Number(target.line) >= 0)) {
    if (s._terminalLatestJumpPending) {
      _completePendingTerminalLatestJump(id, { fallback: true });
      return;
    }
    s._terminalLatestJumpPending = true;
    // The unmapped-target keyframe heal is deleted -- this now waits
    // passively for the next frame (or the 10s fallback below) instead of asking for one.
    clearTimeout(s._terminalLatestJumpTimer);
    s._terminalLatestJumpTimer = setTimeout(() => {
      _completePendingTerminalLatestJump(id, { fallback: true });
    }, 10000);
    return;
  }
  _jumpTerminalCurrentPromptTarget(id, target, 'terminal-current-prompt-latest');
}

function _completePendingTerminalLatestJump(id, opts) {
  const s = state.sessions.get(id);
  if (!s?._terminalLatestJumpPending) return false;
  clearTimeout(s._terminalLatestJumpTimer);
  s._terminalLatestJumpTimer = null;
  const target = _latestTerminalCurrentPromptTarget(id, s, { force: true });
  if (Number(target.line) >= 0 && opts?.fallback !== true) {
    s._terminalLatestJumpPending = false;
    _jumpTerminalCurrentPromptTarget(id, target, 'terminal-current-prompt-latest-caught-up');
    return true;
  }
  s._terminalLatestJumpPending = false;
  if (typeof setSessionView === 'function') setSessionView(id, 'conversation', { force: true });
  return true;
}

function _codexPromptPreviewFromSnapshotLine(line) {
  const clean = _stripAnsiForActivity(line).replace(/\u00a0/g, ' ').trim();
  if (!clean || !_isTerminalPromptLine('codex', clean)) return null;
  const body = clean
    .replace(/^\s*(?:[›❯>]\s*|user\s*[:>]\s+)/i, '')
    .trim();
  return _extractPromptPreview(body || clean);
}

function _codexPromptPreviewsFromComposedSnapshot(data) {
  const raw = String(data || '');
  if (!raw) return [];
  const previews = [];
  const lines = raw.split(/\r\n|\n|\r/);
  for (const line of lines) {
    const preview = _codexPromptPreviewFromSnapshotLine(line);
    if (!preview) continue;
    if (previews[previews.length - 1] === preview) continue;
    previews.push(preview);
  }
  return previews.length > CODEX_SNAPSHOT_PROMPT_HISTORY_LIMIT
    ? previews.slice(-CODEX_SNAPSHOT_PROMPT_HISTORY_LIMIT)
    : previews;
}

function _hydrateCodexPromptHistoryFromSnapshot(id, s, msg) {
  if (!id || !s || !msg || !msg.codexRolloutComposed || !msg.data) return false;
  // Codex only: the claude compose path was retired, so a claude session never carries
  // msg.codexRolloutComposed any more (the guard above already excludes it in practice) --
  // this check makes it explicit rather than relying on that alone.
  if (!_isClientCodexSession(s)) return false;
  const incoming = _codexPromptPreviewsFromComposedSnapshot(msg.data);
  if (!incoming.length) return false;
  const existing = Array.isArray(s.promptPreviews) && s.promptPreviews.length
    ? s.promptPreviews
    : (_promptScanCacheForSession(id, s)?.previews || []);
  const previews = _mergePromptPreviewsPreservingHistory(existing, incoming, {
    allowNeedleOverlap: true,
  });
  const changed = _writePromptPreviewsToSession(id, previews, {
    cacheFresh: false,
    conversationCheckedAt: Date.now(),
    source: 'codex-composed-snapshot',
  });
  s._codexHistoryMetadataHydratedAt = Date.now();
  s._codexHistoryMetadataHydratedCount = incoming.length;
  s._codexHistoryMetadataHydratedChanged = !!changed;
  _scheduleCodexTerminalAffordanceUpdate(s, 'codex-history-metadata-hydrated');
  return changed;
}

function _scanPromptLinesFromTerminal(id) {
  const s = state.sessions.get(id);
  if (!s) return;
  const agentType = _clientAgentTypeForSession(s);
  const caps = _clientAgentCaps(agentType);
  if (caps.promptNavigation === 'none') {
    s.promptLines = [];
    s.promptPreviews = null;
    s.promptNavIdx = -1;
    promptNavUpdateBadge(id);
    return;
  }
  const buf = s.term.buffer.active;
  const lines = [];
  let prevText = '';
  for (let i = 0; i <= buf.baseY + buf.cursorY; i++) {
    const line = buf.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    if (_isTerminalPromptLine(agentType, text) &&
        !_terminalPromptMarkerRequiresNeedle(agentType, text)) {
      if (text !== prevText) {
        lines.push(i);
        prevText = text;
      }
    }
  }
  s.promptLines = lines;
  s.promptPreviews = null;
  s.promptNavIdx = -1;
  promptNavUpdateBadge(id);
}

function _latestPromptLineForCodexAffordance(s) {
  if (!s || !Array.isArray(s.promptLines) || !s.promptLines.length) return -1;
  const line = Number(s.promptLines[s.promptLines.length - 1]);
  return Number.isFinite(line) && line >= 0 ? line : -1;
}

function _codexTerminalAffordancesEnabled(s) {
  return !!(
    s &&
    s.term &&
    s.container &&
    (_isClientCodexSession(s) || _isClientClaudeSession(s)) &&
    !_sessionConversationViewActive(s._id)
  );
}

function _latestPromptPreviewForCodexAffordance(s) {
  if (!s) return '';
  const fromSession = Array.isArray(s.promptPreviews) ? s.promptPreviews : [];
  if (fromSession.length) return String(fromSession[fromSession.length - 1] || '').trim();
  const cache = _promptScanCacheForSession(s._id, s);
  const fromCache = Array.isArray(cache?.previews) ? cache.previews : [];
  if (fromCache.length) return String(fromCache[fromCache.length - 1] || '').trim();
  if (s.term && Array.isArray(s.promptLines) && s.promptLines.length) {
    const idx = s.promptLines[s.promptLines.length - 1];
    const line = Number.isFinite(idx) && idx >= 0 ? s.term.buffer.active.getLine(idx) : null;
    const text = line ? line.translateToString(true).replace(/^(?:›|❯|>)[ \u00a0]*/, '').trim() : '';
    if (text) return text;
  }
  return '';
}

function _scheduleCodexLatestPromptMetadataRefresh(s, reason) {
  if (!s || !s._id || !(_isClientCodexSession(s) || _isClientClaudeSession(s))) return;
  if (s._codexLatestPromptRefreshInFlight) return;
  const now = Date.now();
  const cache = _promptScanCacheForSession(s._id, s);
  const lastChecked = Math.max(
    Number(s._codexLatestPromptRefreshAt || 0),
    Number(cache?.versionCheckedAt || 0)
  );
  if (lastChecked && now - lastChecked < CODEX_LATEST_PROMPT_REVALIDATE_MS) return;

  const sessionId = s._id;
  const lifetime = typeof _getRootPromptHistoryLifetime === 'function' ? _getRootPromptHistoryLifetime() : null;
  const context = typeof _captureRootPromptHistoryContext === 'function'
    ? _captureRootPromptHistoryContext(sessionId, s)
    : null;
  if (!lifetime || !context || context.session !== s) return;
  const refreshRecord = { context };
  s._codexLatestPromptRefreshAt = now;
  s._codexLatestPromptRefreshInFlight = refreshRecord;
  Promise.resolve()
    .then(async () => {
      if (!lifetime.isCurrent(context) || s._codexLatestPromptRefreshInFlight !== refreshRecord) return;
      const version = await _fetchPromptVersion(sessionId, s, context);
      if (!version || !lifetime.isCurrent(context) || s._codexLatestPromptRefreshInFlight !== refreshRecord) return;
      const latestFromServer = _normalizePromptVersionPreview(version?.lastPromptPreview);
      _stampPromptCacheVersion(sessionId, s, version || {});

      const refreshed = s;
      if (!latestFromServer || !lifetime.isCurrent(context)) return;
      const latestLocal = _normalizePromptVersionPreview(_latestPromptPreviewForCodexAffordance(refreshed));
      const localCount = Array.isArray(refreshed.promptPreviews) ? refreshed.promptPreviews.length : 0;
      const serverCount = Number(version?.userPromptCount);
      const countMismatch = Number.isFinite(serverCount) && serverCount !== localCount;
      if (latestFromServer !== latestLocal || countMismatch || localCount === 0) {
        const lookup = _promptNavApiLookup(sessionId, refreshed);
        if (lookup) {
          await _scanPromptLinesFromAPI(sessionId, lookup.apiProjectEntry, lookup.apiLookupId, { noCache: true, context });
        }
      }
    })
    .catch((err) => {
      if (reason === 'debug' && lifetime.isCurrent(context)) console.warn('[codex-latest-prompt] refresh failed:', err && err.message ? err.message : err);
    })
    .finally(() => {
      if (s._codexLatestPromptRefreshInFlight !== refreshRecord) return;
      s._codexLatestPromptRefreshInFlight = false;
      if (lifetime.isCurrent(context)) _scheduleCodexTerminalAffordanceUpdate(s, 'latest-prompt-refresh');
      lifetime.release(context);
    });
}

function _ensureCodexTerminalAffordanceLayer(s) {
  if (!s || !s.container) return null;
  let layer = s.container.querySelector('[data-codex-terminal-affordance]');
  if (layer) return layer;

  layer = document.createElement('div');
  layer.className = 'codex-terminal-affordance-layer';
  layer.dataset.codexTerminalAffordance = '1';

  const latest = document.createElement('button');
  latest.type = 'button';
  latest.className = 'codex-last-prompt-chip';
  latest.title = 'Jump to latest prompt';
  latest.innerHTML = '<span class="codex-last-prompt-label">Latest prompt</span><span class="codex-last-prompt-text"></span>';
  latest.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    _jumpToCodexLatestPrompt(s._id);
  });

  const bottom = document.createElement('button');
  bottom.type = 'button';
  bottom.className = 'codex-jump-bottom-chip';
  bottom.title = 'Jump to terminal bottom';
  bottom.innerHTML = '<span>Jump to bottom</span><kbd>Ctrl+End</kbd><span aria-hidden="true">↓</span>';
  bottom.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    _jumpCodexTerminalToBottom(s._id);
  });

  const bottomWrap = document.createElement('div');
  bottomWrap.className = 'codex-jump-bottom-wrap';
  bottomWrap.tabIndex = -1;
  bottomWrap.appendChild(bottom);

  layer.appendChild(latest);
  layer.appendChild(bottomWrap);
  s.container.appendChild(layer);
  return layer;
}

function _hideCodexTerminalAffordance(s) {
  const layer = s?.container?.querySelector?.('[data-codex-terminal-affordance]');
  if (!layer) return;
  layer.classList.remove('visible');
  layer.querySelector('.codex-last-prompt-chip')?.classList.remove('visible');
  layer.querySelector('.codex-jump-bottom-chip')?.classList.remove('visible');
  layer.querySelector('.codex-jump-bottom-wrap')?.classList.remove('visible');
}

function _updateCodexTerminalAffordance(s, reason) {
  if (!s) return;
  if (!_codexTerminalAffordancesEnabled(s)) {
    _hideCodexTerminalAffordance(s);
    return;
  }
  _updateTerminalCurrentPromptChip(s._id);
  const layer = _ensureCodexTerminalAffordanceLayer(s);
  if (!layer) return;
  const promptChip = layer.querySelector('.codex-last-prompt-chip');
  const promptText = layer.querySelector('.codex-last-prompt-text');
  const bottomChip = layer.querySelector('.codex-jump-bottom-chip');
  const bottomWrap = layer.querySelector('.codex-jump-bottom-wrap');
  const isActiveSurface = state.activeTab === s._id || isSessionVisibleInSplit(s._id);
  const presentation = _terminalTailPresentationForSession(s);
  const tailReadiness = presentation.readiness;
  s._tailReadiness = tailReadiness;
  const prompt = _latestPromptPreviewForCodexAffordance(s);
  const show = !!(isActiveSurface && presentation.visible === true);
  if (show) _scheduleCodexLatestPromptMetadataRefresh(s, reason || 'affordance');

  layer.classList.toggle('visible', show);
  if (bottomChip) {
    bottomChip.classList.toggle('visible', show);
    bottomWrap?.classList.toggle('visible', show);
    if (bottomChip.dataset) bottomChip.dataset.tailReadiness = tailReadiness.state;
    bottomChip.disabled = presentation.disabled === true;
    if (bottomWrap) bottomWrap.tabIndex = bottomChip.disabled ? 0 : -1;
    bottomChip.setAttribute('aria-disabled', bottomChip.disabled ? 'true' : 'false');
    if (presentation.action === 'scroll-local') {
      bottomChip.innerHTML = '<span>Jump to bottom</span><kbd>Ctrl+End</kbd><span aria-hidden="true">↓</span>';
      bottomChip.title = presentation.title;
    } else {
      bottomChip.textContent = presentation.label;
      bottomChip.title = presentation.title;
    }
    if (bottomWrap) {
      bottomWrap.title = bottomChip.title;
      bottomWrap.setAttribute('aria-label', bottomChip.title);
    }
  }
  if (promptChip) {
    // The generic current-prompt chip owns the top prompt affordance for every
    // terminal session. Keep Codex's layer for its separate bottom jump button.
    promptChip.classList.remove('visible');
    promptChip.disabled = true;
    promptChip.setAttribute('aria-disabled', 'true');
    promptChip.title = 'Latest prompt is shown by the current prompt chip';
  }
  if (promptText) {
    promptText.textContent = prompt;
    promptText.title = prompt;
  }
}

function _deriveTerminalTailReadiness(s) {
  const tailApi = typeof TerminalTailReadiness !== 'undefined' ? TerminalTailReadiness : null;
  const buffer = s?.term?.buffer?.active;
  const localViewportY = Number(buffer?.viewportY || 0);
  const localBaseY = Number(buffer?.baseY || 0);
  if (typeof window !== 'undefined' && false) {
    return localBaseY > localViewportY
      ? { state: 'local-scrollback', localRowsBehind: localBaseY - localViewportY }
      : { state: 'at-latest' };
  }
  if (!tailApi) {
    return localBaseY > localViewportY
      ? { state: 'local-scrollback', localRowsBehind: localBaseY - localViewportY }
      : { state: 'at-latest' };
  }
  const geometryClaimsRequired = typeof window !== 'undefined'
    && true;
  const measurement = geometryClaimsRequired
    ? _currentTerminalGeometryMeasurementV2(s, s?._id || '')
    : null;
  const currentGeometryTuple = !geometryClaimsRequired || !!(
    measurement
    && s._geometryClaimDispositionV2 === 'accepted'
    && Number(measurement.socketGeneration || 0) === Number(state._socketGeneration || 0)
    && Number(measurement.cols || 0) === Number(s?.term?.cols || 0)
    && Number(measurement.rows || 0) === Number(s?.term?.rows || 0)
  );
  const receivedHwm = Number(s?._stateSyncLastReceivedSeq || 0);
  const appliedHwm = Math.max(
    Number(s?._stateSyncBaseline?.seq || 0),
    Number(s?._contentAppliedSeq || 0),
  );
  return tailApi.deriveTerminalTailReadiness({
    activationPhase: 'ready',
    currentGeometryTuple,
    localViewportY,
    localBaseY,
    pendingWrites: Math.max(
      Number(s?._stateSyncQueueDepth || 0),
      s?._stateSyncLastPaintReceiptFrame ? 1 : 0,
    ),
    sourceHwm: Number(s?._serverFrameSeq || 0),
    receivedHwm,
    appliedHwm,
    paintedHwm: Number(s?._stateSyncLastRenderedSeq || 0),
    applyGap: !!(s?._needsDeltaCatchup
      || s?._stateSyncApplyRecoveryTimer
      || s?._terminalApplyGapRecoveryId),
    catchupInFlight: s?._terminalBootstrapPending === true,
    degraded: s?._stateSyncContentDegraded === true
      || s?._terminalReconnectStatus === 'degraded',
    syncTimedOut: false,
    retryAllowed: false,
  });
}

function _terminalTailPresentationForSession(s) {
  const readiness = _deriveTerminalTailReadiness(s);
  const tailApi = typeof TerminalTailReadiness !== 'undefined' ? TerminalTailReadiness : null;
  const presentation = tailApi?.terminalTailPresentation?.(readiness) || {
    visible: readiness.state === 'local-scrollback',
    disabled: readiness.state !== 'local-scrollback',
    label: readiness.state === 'local-scrollback' ? 'Jump to bottom' : '',
    action: readiness.state === 'local-scrollback' ? 'scroll-local' : 'none',
    title: readiness.state === 'local-scrollback'
      ? 'Show the newest output already loaded in this terminal.'
      : '',
  };
  const diagnosticKey = [
    readiness.state || 'unknown',
    readiness.reason || 'none',
    Math.min(1000, Number(readiness.sourceLag || readiness.localRowsBehind || 0)),
    'ready',
  ].join(':');
  if (s?._id && s._terminalTailDiagnosticKey !== diagnosticKey) {
    s._terminalTailDiagnosticKey = diagnosticKey;
    send({
      type: 'client-diag',
      id: s._id,
      event: 'terminal-tail-readiness',
      details: {
        state: ['at-latest', 'local-scrollback', 'syncing', 'degraded'].includes(readiness.state)
          ? readiness.state : 'unknown',
        reason: String(readiness.reason || 'none').slice(0, 32),
        lag: Math.min(1000, Math.max(0, Number(readiness.sourceLag || 0))),
        activationPhase: 'ready',
        localAtBottom: Number(s?.term?.buffer?.active?.baseY || 0)
          <= Number(s?.term?.buffer?.active?.viewportY || 0),
      },
    });
  }
  return { ...presentation, readiness };
}

