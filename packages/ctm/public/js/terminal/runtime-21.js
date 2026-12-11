'use strict';

function positionTabOverflowMenu(btn, menu) {
  const rect = btn.getBoundingClientRect();
  const margin = 8;
  const availableHeight = Math.max(160, window.innerHeight - rect.bottom - margin - 4);
  menu.style.maxHeight = Math.min(400, availableHeight) + 'px';
  menu.style.visibility = 'hidden';
  menu.style.left = '0px';
  menu.style.top = '0px';
  const menuWidth = menu.offsetWidth || 240;
  const menuHeight = menu.offsetHeight || 0;
  const left = Math.max(margin, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - margin));
  let top = rect.bottom + 4;
  if (top + menuHeight > window.innerHeight - margin) {
    top = Math.max(margin, window.innerHeight - menuHeight - margin);
  }
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  menu.style.visibility = '';
}

function toggleTabOverflow(e) {
  if (e) {
    e.preventDefault();
    e.stopPropagation();
  }
  const btn = document.getElementById('tab-overflow-btn');
  if (_tabOverflowMenuState && _tabOverflowMenuState.btn === btn) {
    closeTabOverflowMenu();
    return;
  }
  closeTabOverflowMenu();

  const menu = document.createElement('div');
  menu.className = 'tab-overflow-menu';
  menu.id = 'tab-overflow-menu';
  menu.setAttribute('role', 'menu');

  const overviewItem = document.createElement('div');
  overviewItem.className = 'tab-overflow-item' + (isSessionsOverviewActive() ? ' active' : '');
  overviewItem.setAttribute('role', 'menuitem');
  overviewItem.innerHTML = `<span class="overflow-dot" style="background:var(--accent)"></span><span class="overflow-label">Overview</span>`;
  overviewItem.onclick = function() { closeTabOverflowMenu(); showStandupDashboard(); };
  menu.appendChild(overviewItem);

  for (const id of state.tabOrder) {
    // Skip tabs that aren't rendered
    if (id === 'codereview' || id === 'memda') continue;
    let label, dotColor, isActive, closeAction;
    const specialLabels = { rules: '📝 Rules', insights: '📊 Insights', permissions: '🔒 Permissions' };

    if (specialLabels[id]) {
      label = specialLabels[id];
      dotColor = 'var(--accent)';
      isActive = state.activeTab === id;
      closeAction = `closeSpecialTab('${id}')`;
    } else if (id === 'review') {
      const title = document.getElementById('review-title').textContent;
      label = '📋 ' + title;
      dotColor = 'var(--accent)';
      isActive = state.activeTab === 'review';
      closeAction = "closeSpecialTab('review')";
    } else {
      const s = state.sessions.get(id);
      if (!s) continue;
      label = activeSessionDisplayLabel(s, id);
      const st = getSessionStatus(s);
      dotColor = st.cls === 'running' ? 'var(--green)' : st.cls === 'waiting' ? 'var(--yellow)' : 'var(--fg-dim)';
      isActive = state.activeTab === id;
      closeAction = `killSession('${escHtml(id)}')`;
    }

    const item = document.createElement('div');
    item.className = 'tab-overflow-item' + (isActive ? ' active' : '');
    item.setAttribute('role', 'menuitem');
    item.innerHTML = `<span class="overflow-dot" style="background:${dotColor}"></span><span class="overflow-label">${escHtml(label)}</span><span class="overflow-close" onclick="event.stopPropagation();${closeAction}">&times;</span>`;
    item.onclick = function() { closeTabOverflowMenu(); activateTab(id); };
    menu.appendChild(item);
  }

  document.body.appendChild(menu);
  btn.setAttribute('aria-expanded', 'true');

  const onDocumentClick = function(ev) {
    if (!btn.contains(ev.target) && !menu.contains(ev.target)) closeTabOverflowMenu();
  };
  const onKeydown = function(ev) {
    if (ev.key === 'Escape') closeTabOverflowMenu();
  };
  const onReposition = function() {
    if (_tabOverflowMenuState && _tabOverflowMenuState.menu === menu) positionTabOverflowMenu(btn, menu);
  };
  _tabOverflowMenuState = { menu, btn, onDocumentClick, onKeydown, onReposition };
  positionTabOverflowMenu(btn, menu);
  setTimeout(() => {
    if (!_tabOverflowMenuState || _tabOverflowMenuState.menu !== menu) return;
    document.addEventListener('click', onDocumentClick);
    document.addEventListener('keydown', onKeydown);
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
  }, 0);
}

function _nsPathHandleInput() {
  _nsPathPickerState.open = true;
  _nsPathPickerState.autoActivePath = '';
  _nsPathPickerState.activeIndex = 0;
  _nsFetchFsSuggestions((document.getElementById('ns-cwd') || {}).value || '');
  _nsPathRenderSuggestions();
  _nsPathUpdateValidation();
  _nsPathScheduleWorktreeRecommendation(false);
}

function _storagePathPickerIdFromInput(input) {
  var root = input && input.closest ? input.closest('[data-storage-path-picker]') : null;
  return root ? root.dataset.storagePathPicker : '';
}

function _storagePathHandleInput(input) {
  var id = _storagePathPickerIdFromInput(input);
  if (!id) return;
  var st = _storagePathState(id);
  st.open = true;
  st.prefillCwd = '';
  st.autoActivePath = '';
  st.activeIndex = 0;
  _storagePathRenderSuggestions(id);
  _storagePathUpdateValidation(id);
}

function _storagePathRepaintOpen() {
  Object.keys(_storagePathPickerStates).forEach(function(id) {
    if (!_storagePathPickerStates[id].open) return;
    _storagePathRenderSuggestions(id);
    _storagePathUpdateValidation(id);
  });
}

function _wireTerminalSearchBar(s, bar) {
  const input = bar.querySelector('input');
  const countEl = bar.querySelector('.search-count');
  let _searchDebounce = null;
  input.addEventListener('input', () => {
    clearTimeout(_searchDebounce);
    _searchDebounce = setTimeout(() => {
      const q = input.value;
      if (q) {
        s.searchAddon.findNext(q, { regex: false, caseSensitive: false, incremental: true });
      } else {
        s.searchAddon.clearDecorations();
        countEl.textContent = '';
      }
    }, 100);
  });
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (input.value) {
        if (ev.shiftKey) s.searchAddon.findPrevious(input.value, { regex: false, caseSensitive: false });
        else s.searchAddon.findNext(input.value, { regex: false, caseSensitive: false });
      }
    }
    if (ev.key === 'Escape') { ev.preventDefault(); closeTermSearch(); }
  });
  bar.querySelector('.search-next').onclick = () => { if (input.value) s.searchAddon.findNext(input.value, { regex: false, caseSensitive: false }); };
  bar.querySelector('.search-prev').onclick = () => { if (input.value) s.searchAddon.findPrevious(input.value, { regex: false, caseSensitive: false }); };
  bar.querySelector('.search-close').onclick = () => closeTermSearch();
}

function _materializeSplitTerminalForActivation(sessionId) {
  const stub = state.sessions.get(sessionId);
  if (!stub || !stub.needsTerminal || stub.meta?.type === 'memda') return stub || null;
  const savedMeta = stub.meta;
  const savedQueue = Array.isArray(stub.writer?.queue) ? stub.writer.queue : [];
  stub.container?.classList?.add('active');
  createTerminal(sessionId, { active: true });
  const mounted = state.sessions.get(sessionId);
  if (!mounted) return null;
  mounted.meta = savedMeta;
  mounted.writer.queue = savedQueue;
  mounted.needsAttach = true;
  mounted.needsFontRefresh = true;
  return mounted;
}

function fitAllVisibleTerminals() {
  if (!state.splitRoot) return;
  allLeaves(state.splitRoot).forEach(function(leaf) {
    if (!leaf.sessionId) return;
    var s = state.sessions.get(leaf.sessionId);
    if (!s || !s.fitAddon || !s.term) return;
    if (_deferCodexNativeComposerFitIfActive(s, leaf.sessionId, { sendResize: true }, 'split-fit-active-composer')) return;
    _fitTerminalPreservingViewport(s, leaf.sessionId, { sendResize: true });
  });
}

function _isTerminalFollowingVisualBottom(s) {
  if (!s || !s.term) return false;
  if (s.writer && s.writer._userScrollLocked) return false;
  return _shouldTerminalAutoFollow(s) || _isAtTerminalFollowBottom(s);
}

function _fitTerminalPreservingViewport(s, sessionId, opts) {
  opts = opts || {};
  if (!s || !s.term || !s.fitAddon) return;
  if (s._terminalBootstrapPending === true || _terminalBootstrapGridLeaseActive(s)) return;
  if (true
      && _sessionGeometrySnapshot(s).access === 'read-only') return;
  // H (durable history) and L (the first live keyframe) must be authored at one
  // server-acknowledged grid. Layout, font, split-pane, and deferred-fit owners
  if (!opts.force && _codexNativeDraftClearedViewportHoldActive(s)) {
    clearTimeout(s._terminalInputDeferredFitTimer);
    s._terminalInputDeferredFitTimer = setTimeout(() => {
      s._terminalInputDeferredFitTimer = null;
      _fitTerminalPreservingViewport(s, sessionId, opts);
    }, Math.max(TERMINAL_ACTIVE_INPUT_HOLD_MS, _codexNativeDraftClearedViewportHoldRemainingMs(s)));
    return;
  }
  if (_codexNativeComposerLayoutHoldActive(s)) {
    _deferCodexNativeComposerFitIfActive(s, sessionId, opts, opts.resizeReason || 'fit-preserving-viewport');
    return;
  }
  if (!opts.force && _terminalInputDisplayHoldActive(s)) {
    // The input display hold keeps a focused draft's repaint stable; it does not pin a
    // grid the pane no longer has. A local fit proposal whose rows are strictly below the
    // current term.rows is positive evidence the rendered rows are already clipped, so that
    // case continues through the normal fit pipeline below (which still owes its own
    // geometry acceptance). Optional, equal-row, row-growth and invalid proposals keep the
    // old defer-and-rearm behavior untouched.
    const proposal = _terminalLocalFitProposal(s);
    const clippedRows = !!proposal && Number.isFinite(proposal.cols) && proposal.cols > 0
      && Number.isFinite(proposal.rows) && proposal.rows > 0 && proposal.rows < s.term.rows;
    if (!clippedRows) {
      clearTimeout(s._terminalInputDeferredFitTimer);
      s._terminalInputDeferredFitTimer = setTimeout(() => {
        s._terminalInputDeferredFitTimer = null;
        _fitTerminalPreservingViewport(s, sessionId, opts);
      }, TERMINAL_ACTIVE_INPUT_HOLD_MS);
      return;
    }
  }
  if (!opts.force && _claudeTuiResizeHoldActive(s)) {
    _scheduleClaudeDeferredFit(s, sessionId, opts, opts.resizeReason || 'fit-preserving-viewport');
    return;
  }
  // Any other actively-streaming AGENT session (Codex / authoritative `working`): hold
  // fit AND send together so xterm dims stay stable during the stream. The apply re-fits
  // to the latest container size, then issues one clean redraw. Keeps the dims-authority
  // fingerprint coherent (client never reports a width it didn't render at). Plain
  // shell PTYs are exempt — they handle SIGWINCH natively and want it immediately.
  if (!opts.force && _isAgentTuiSession(s) && _isSessionStreaming(s)) {
    _noteTerminalFitOwed(s, sessionId, 'stream-deferred', null);
    _deferResizeDuringStream(s, sessionId, opts.resizeReason || 'fit-preserving-viewport', { cols: s.term.cols, rows: s.term.rows });
    return;
  }
  const buf = s.term.buffer.active;
  const wasFollowing = _isTerminalFollowingVisualBottom(s);
  const savedLine = buf.viewportY;
  const oldCols = s.term.cols;
  const oldRows = s.term.rows;
  const savedAnchor = wasFollowing ? null : _getScrollAnchor(s.term);
  const savedFollow = s.writer ? !!s.writer.followMode : false;
  const savedLocked = s.writer ? !!s.writer._userScrollLocked : false;
  const priorViewportIntent = {
    preserve: savedLocked,
    viewportY: savedLine,
    anchor: savedAnchor,
    followMode: savedFollow,
    userScrollLocked: savedLocked,
  };

  const fitResult = _fitTerminalWithBaseline(s, sessionId, {
    recordGeometryMeasurement: opts.recordGeometryMeasurement !== false,
    allowActivationMeasurement: opts.allowBootstrapMeasurement === true,
    resumeOwnerFitAfterDeferral: () => _fitTerminalPreservingViewport(s, sessionId, opts),
  });
  if (fitResult === 'fit-deferred' || fitResult === 'fit-blocked') return;

  if (s.writer) {
    s.writer.followMode = savedFollow;
    s.writer._userScrollLocked = savedLocked;
  }
  if (opts.sendResize && sessionId) {
    _sendTerminalResizeIfChanged(s, sessionId, opts.resizeReason || 'fit-preserving-viewport', {
      force: opts.force,
      _fromDeferredApply: opts._fromDeferredApply,
      activationGridCorrection: opts.activationGridCorrection === true,
    });
  }

  // Fit-the-pane strand fix: a genuine narrowing of an agent TUI just committed (the
  // term.resize clamp allowed it). xterm has lossy-reflowed the wide-authored scrollback
  // into stranded fragments — CLEAR it so nothing garbled remains, then redraw the live
  // frame from source at the new width (the composer/card repaint clean into an empty
  // buffer; history stays in the server transcript / Conv view). Gated on opts.sendResize
  // so the snapshot re-fit path (no sendResize) never clears mid-replay; skipped for
  // secondary viewers (snapshot-served) and below the floor.
  if (_fitAgentPaneEnabled() && opts.sendResize && s._viewerRole !== 'secondary'
      && _isAgentTuiSession(s) && s.term.cols < oldCols && s.term.cols >= CTM_AGENT_MIN_FIT_COLS
      && !savedLocked) {
    _runTerminalMutation(s, 'agent-grid-narrowed-clear', () => s.term.clear());
    s._postResizeHealAt = Date.now(); // let the stale-width recovery bypass its cooldown ONCE
    try { _markClientUiRefreshOutputSuppression(s); } catch {}
    _sendTerminalRestoreRequest(sessionId, 'reflow', { cols: s.term.cols, rows: s.term.rows, redraw: true });
    if (s.writer) { s.writer.followMode = true; s.writer._userScrollLocked = false; }
    _ensureScrolledToBottom(s);
    return; // scrollback cleared → no anchor to restore
  }

  // A rows-ONLY change
  // (cols steady) just committed via the fit above — exactly what the attachment shelf's
  // mount/unmount causes. Unlike the cols-narrowing branch above, xterm never discards
  // scrollback for a rows-only resize, so `s.term.clear()` is FORBIDDEN in this branch
  // (an unconditional clear here would reintroduce the scrollback-erosion regression this fix
  // exists to avoid). Same outer guards as the cols-narrowing block
  // above (_fitAgentPaneEnabled/opts.sendResize/non-secondary-viewer/agent-TUI/!savedLocked) so
  // a snapshot re-fit (no opts.sendResize) never runs this either; the cols-specific conditions
  // (oldCols comparison, CTM_AGENT_MIN_FIT_COLS floor) are dropped since they don't apply to a
  // rows-only change.
  if (_fitAgentPaneEnabled() && opts.sendResize && s._viewerRole !== 'secondary'
      && _isAgentTuiSession(s) && !savedLocked
      && s.term.cols === oldCols && s.term.rows !== oldRows) {
    if (s.term.rows > oldRows) {
      // A GROW may expose rows that still hold stale pre-resize content; clear them
      // NOW instead of waiting for the next frame to trigger the frame-time orphan clear
      // (the `clear-orphan-rows` path in the state-sync frame handler, unchanged by this change) — on an idle/quiet session that next
      // frame may be minutes away. This is the ONE fit-time call site for growExposedRowsClear;
      // The decision-plus-clear path and the rows branch itself share it here.
      const mirror = s._stateSyncMirrorGrid;
      // There is no dedicated provenance tag for the MIRROR grid itself
      // lib/terminal-grid-provenance.js classifies inbound *messages* by their own gridSource
      // field, and this call site (fit time) has no message to classify. s._stateSyncMirrorGrid
      // is written ONLY from an authoritative state-sync frame's own cols/rows (the frame
      // handler that stamps `s._stateSyncMirrorGrid = { cols, rows }` from `msg.cols`/`msg.rows`)
      // — the server pins that mirror to the real PTY grid, so a mirror grid that EXISTS AT ALL
      // is measured by construction. Map presence -> 'measured', absence -> 'default' (the
      // GRID_SOURCES fail-safe bucket) so growExposedRowsClear's `gridSource !== 'measured'`
      // check refuses to clear whenever this signal is uncertain — the fail-safe direction is
      // mandatory, so 'default' (not an invented 'unmeasured' INPUT) is the honest "no signal"
      // value from the real GRID_SOURCES vocabulary.
      const gridSource = mirror ? 'measured' : 'default';
      const verdict = window.StateSyncClient.growExposedRowsClear({
        mirrorRows: mirror ? Number(mirror.rows) : NaN,
        termRows: s.term.rows,
        oldTermRows: oldRows,
        gridSource,
      });
      if (verdict.action === 'clear') {
        let clr = '';
        for (let r = verdict.rows[0]; r <= verdict.rows[1]; r++) clr += '\x1b[' + r + ';1H\x1b[2K';
        if (clr) {
          _runTerminalMutation(s, 'grow-exposed-rows-clear',
            () => window.TerminalProjectionWriter.write(s.term, '\x1b[?2026h' + clr + '\x1b[?2026l'));
        }
      }
      // Naming trap (see the frame-skew-* senders above): this emits the BARE event name
      // 'grow-exposed-clear'; the server prefixes 'client-' before it lands in
      // session_diagnostics as 'client-grow-exposed-clear'.
      send({
        type: 'client-diag',
        id: sessionId,
        event: 'grow-exposed-clear',
        details: {
          mirrorRows: mirror ? Number(mirror.rows) : 0,
          termRows: s.term.rows,
          oldTermRows: oldRows,
          outcome: verdict.action === 'clear' ? 'cleared' : ('skipped-' + verdict.reason),
        },
      });
    }
    // Issue the reflow request for the rows change so the agent reissues its live frame
    // at the new grid — EXCEPT when this fit came from _applyPendingStreamResize's deferred-
    // apply path (opts._fromDeferredApply). That caller already sends its OWN reflow request
    // right after this same _fitTerminalPreservingViewport call whenever dims actually changed
    // and the fit wasn't a cols-narrowing ("Widening / rows-only changes still take the
    // redraw-plan path", see _applyPendingStreamResize above) — a rows-only grow/shrink is
    // exactly that case. Sending a second one here would double the reflow request and, when
    // redraw resolves true, fire two PTY SIGWINCHes for one resize: the same duplicate-re-emit
    // hazard this branch's own comment exists to avoid. The grow-exposed CLEAR above still
    // runs unconditionally on both paths — the deferred-apply caller never clears, and the
    // clear (not the reflow request) is the whole point. A SHRINK has nothing to blank here —
    // xterm already trimmed the rows on the resize clamp — but still needs this request on the
    // non-deferred path. redraw follows _postResizeReflowPlan's shared policy, NOT an
    // unconditional `true`: an unconditional redraw:true SIGWINCHes the real PTY even for a
    // benign rows drift, and Claude then regenerates its TUI and RE-EMITS the just-finished
    // message into scrollback.
    if (!opts._fromDeferredApply) {
      const { redraw } = _postResizeReflowPlan(s);
      _sendTerminalRestoreRequest(sessionId, 'reflow', { cols: s.term.cols, rows: s.term.rows, redraw });
    }
  }

  if (wasFollowing) {
    _recomputeFollowBottom(s, {
      preserve: false,
      followMode: true,
      userScrollLocked: false,
    });
    if (_shouldSkipCodexPromptViewportFollow(s)) {
      _requestHelperTextareaAlign(s);
      return;
    }
  } else if (s.term.cols !== oldCols) {
    _recomputeFollowBottom(s, priorViewportIntent);
    s._promptLinesResolved = false;
  } else if (s.term.rows !== oldRows) {
    _recomputeFollowBottom(s, priorViewportIntent);
  } else {
    _withProgrammaticTerminalScroll(s, () => s.term.scrollToLine(savedLine));
  }
}

function fitActiveTerminal() {
  if (state.splitRoot) { fitAllVisibleTerminals(); return; }
  if (_fitDebounce) return;
  _fitDebounce = requestAnimationFrame(() => {
    _fitDebounce = null;
    if (state.activeTab && state.sessions.has(state.activeTab)) {
      const s = state.sessions.get(state.activeTab);
      if (!s.term || !s.fitAddon) return; // stub session — no terminal yet
      if (_deferCodexNativeComposerFitIfActive(s, state.activeTab, { sendResize: true }, 'resize-observer-active-composer')) return;
      _fitTerminalPreservingViewport(s, state.activeTab, { sendResize: true });
    }
  });
}

function _captureTerminalNoFollowWriteAnchor(s) {
  if (!s || !s.term || !s.writer || _shouldTerminalAutoFollow(s)) return null;
  if (_terminalInputOwnsViewport(s)) {
    return { inputOwnedViewport: true };
  }
  try {
    return _getScrollAnchor(s.term);
  } catch (_) {
    try {
      const buf = s.term.buffer.active;
      return { viewportY: buf.viewportY || 0, baseY: buf.baseY || 0, anchors: [] };
    } catch {
      return null;
    }
  }
}

function _restoreTerminalNoFollowWriteAnchor(s, anchor, reason) {
  if (!s || !s.term || !s.writer || !anchor) return false;
  if (_shouldTerminalAutoFollow(s)) return false;
  if (anchor.inputOwnedViewport) {
    _requestHelperTextareaAlign(s);
    return true;
  }
  s.writer.followMode = false;
  s.writer._userScrollLocked = true;
  const restore = () => {
    if (!s || !s.term || !s.writer || _shouldTerminalAutoFollow(s)) return;
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
    _withProgrammaticTerminalScroll(s, () => _restoreScrollAnchor(s.term, anchor), reason || 'preserve-user-scroll');
  };
  restore();
  requestOwnerFrame(s, '_noFollowAnchorRestoreRaf', function restoreNoFollowAnchor() {
    restore();
    _requestHelperTextareaAlign(s);
  });
  return true;
}

function _resumeWorktreeNameFromPath(cwd) {
  const match = String(cwd || '').match(/\/\.(?:claude|memda)\/worktrees\/([^/]+)\/?$/);
  return match ? match[1] : '';
}

function _resumeCreateWorktreeBody(info, agentType) {
  info = info || {};
  const normalizedAgent = typeof _clientNormalizeAgentType === 'function'
    ? (_clientNormalizeAgentType(agentType) || agentType)
    : agentType;
  return {
    name: info.worktreeName || _resumeWorktreeNameFromPath(info.cwd) || ('resume-' + Date.now().toString(36)),
    cwd: info.projectRoot || '',
    namespace: info.namespace || 'claude',
    agentType: normalizedAgent || 'claude',
  };
}

function _resumeCwdChoose(choice) {
  if (!_resumeCwdPending) return;
  const pending = _resumeCwdPending;
  _resumeCwdPending = null;
  closeModal('resume-cwd-modal');
  pending.resolve(choice);
}

function _resumeCwdShortPath(value) {
  return (globalThis.CtmFsPath?.shortenHome(String(value || ''), globalThis.CtmFsPath?.flavorForPath(String(value || ''))) ?? String(value || ''));
}

function _showResumeCwdModal(info, label) {
  return new Promise((resolve) => {
    _resumeCwdPending = { resolve };
    const modal = document.getElementById('resume-cwd-modal');
    const summary = document.getElementById('resume-cwd-summary');
    const paths = document.getElementById('resume-cwd-paths');
    const err = document.getElementById('resume-cwd-err');
    const createBtn = document.getElementById('resume-cwd-create-btn');
    if (summary) {
      summary.textContent = '"' + (label || 'This session').replace(/^Resume:\s*/i, '') + '" was associated with a worktree that no longer exists.';
    }
    if (paths) {
      paths.innerHTML =
        '<div><strong>Missing worktree:</strong> <code>' + escHtml(_resumeCwdShortPath(info.cwd)) + '</code></div>' +
        '<div><strong>Project root:</strong> <code>' + escHtml(_resumeCwdShortPath(info.projectRoot)) + '</code></div>';
    }
    if (err) err.textContent = '';
    if (createBtn) createBtn.textContent = 'Recreate Worktree';
    if (modal) modal.classList.remove('hidden');
  });
}

async function _resumeCwdStatus(cwd, resumeId) {
  const r = await fetch('/api/sessions/resume-cwd?token=' + encodeURIComponent(state.token || ''), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cwd: cwd || '', resumeId: resumeId || '' }),
  });
  const d = await r.json();
  if (!r.ok || d.error) throw new Error(d.error || ('HTTP ' + r.status));
  return d;
}

async function _resolveResumeCwdBeforeCreate(cwd, agentType, label, resumeId) {
  if (!cwd || !_nsIsAgentWorktreePath(cwd)) return cwd;
  let info;
  try {
    info = await _resumeCwdStatus(cwd, resumeId);
  } catch (e) {
    toast('Could not check worktree path before resume: ' + e.message, { type: 'warning', duration: 7000 });
    return cwd;
  }
  if (!info.missingWorktree) return info.effectiveCwd || cwd;
  // The transcript is still there: the server resumes by id from the nearest existing
  // folder and says so in a toast. Only a missing transcript needs a choice of folder.
  if (info.transcriptExists) return cwd;
  if (!info.projectRootExists) {
    toast('Cannot resume: both the worktree and its project root are missing.', { type: 'error', duration: 9000 });
    return null;
  }

  const choice = await _showResumeCwdModal(info, label);
  if (choice === 'cancel') return null;
  if (choice === 'project-root') return info.projectRoot;
  if (choice !== 'create-worktree') return null;

  const createBtn = document.getElementById('resume-cwd-create-btn');
  const err = document.getElementById('resume-cwd-err');
  if (createBtn) { createBtn.disabled = true; createBtn.textContent = 'Creating...'; }
  try {
    const body = _resumeCreateWorktreeBody(info, agentType);
    const d = await _wtCreateWithProgress(body, {
      title: 'Recreating missing worktree',
      branch: body.name,
      subtitle: 'CTM is restoring the checkout before resuming this session.',
      showAfterMs: 900,
    });
    toast(d.reused ? 'Reusing worktree: ' + (d.branch || body.name) : 'Worktree ready: ' + (d.branch || body.name), { type: 'success' });
    return d.path || info.cwd;
  } catch (e) {
    if (err) err.textContent = e.message;
    toast('Worktree recreation failed: ' + e.message, { type: 'error', duration: 9000 });
    return null;
  } finally {
    if (createBtn) { createBtn.disabled = false; createBtn.textContent = 'Recreate Worktree'; }
  }
}

function _clientResumeSpecFor(agentType, resumeId) {
  // The client twin of lib/agent-capabilities.js's shell row — a fresh shell in the
  // stored cwd under the same CTM id. `cmd: undefined` is deliberate: resumeSession omits the key so
  // the OWNER's serverConfig.SHELL runs. Checked before `!resumeId` because a shell needs no id.
  if (_clientNormalizeAgentType(agentType) === 'shell') return { cmd: undefined, args: [], text: 'shell (same folder)' };
  if (!resumeId) return null;
  agentType = _clientNormalizeAgentType(agentType) || 'shell';
  if (agentType === 'codex') return { cmd: 'codex', args: ['resume', resumeId], text: `codex resume ${resumeId}` };
  if (agentType === 'gemini') return { cmd: 'gemini', args: ['--session', resumeId], text: `gemini --session ${resumeId}` };
  if (agentType === 'claude') return { cmd: 'claude', args: ['--resume', resumeId], text: `claude --resume ${resumeId}` };
  if (agentType === 'cursor') {
    // Cursor chats are cloud-backed and CTM never captures a concrete chatId
    // (the resumeId here is just the CTM tab UUID). Open Cursor's own session
    // picker with a bare --resume rather than passing a chatId Cursor wouldn't
    // recognize.
    return { cmd: 'cursor-agent', args: ['--resume'], text: 'cursor-agent --resume' };
  }
  if (agentType === 'opencode') {
    // OpenCode replays prior history on resume by default (we never pass
    // --no-replay). Target the precise session when the conversation importer
    // pinned its ses_… id into agent_sessions; otherwise resumeId is the CTM
    // tab UUID, so continue the last session in the cwd instead of starting fresh.
    if (/^ses_/.test(String(resumeId))) {
      return { cmd: 'opencode', args: ['--session', resumeId], text: `opencode --session ${resumeId}` };
    }
    return { cmd: 'opencode', args: ['--continue'], text: 'opencode --continue' };
  }
  return null;
}

// Opens a NEW tab (or, with ctmSessionId, continues that CTM session in place) that resumes `agentSessionId` with the provider's own resume command. Shared by
// "Resume from stored history" on the resume-blocked card and the Claude Desktop fork.
function _launchResumedAgentSession(provider, agentSessionId, cwd, label, ctmSessionId) {
  const spec = _clientResumeSpecFor(provider, agentSessionId);
  if (!spec) return;
  send({
    type: 'create',
    id: ctmSessionId || undefined, // given: resume this CTM session in place; omitted: a new tab
    cmd: spec.cmd,
    args: spec.args,
    cwd: cwd || undefined,
    label: (label || 'Resumed session').replace(/^Resume:\s*/i, '').slice(0, 60),
    // The desktop fork's name is composed by CTM (or echoed from the row), never user intent.
    titleIntent: 'default',
  });
}

function resumeDesktopFork(desktopUuid, label) {
  const fork = (state._desktopForkMap || {})[desktopUuid];
  if (!fork) { openConvertDesktopModal(desktopUuid, label); return; }
  _launchResumedAgentSession('claude', fork.forkSessionId, fork.cwd, label || 'Desktop fork');
}

function clearSearchInput() {
  const input = document.getElementById('recent-search');
  _recentLocalSearchSchedule.cancel();
  input.value = '';
  document.getElementById('search-clear-btn').style.display = 'none';
  input.dispatchEvent(new Event('input'));
  input.focus();
}

function _syncSidebarWidthForViewport() {
  const sidebar = document.getElementById('sidebar');
  if (!sidebar) return;
  if (_sidebarDesktopMedia.matches && _sidebarWidthPreference !== null) {
    applySidebarWidth(_sidebarWidthPreference);
    return;
  }
  if (!_sidebarDesktopMedia.matches && sidebar.style.width) {
    sidebar.style.width = '';
    fitActiveTerminal();
  }
}

function onSessionResumed(msg) {
  if (globalThis.CtmRevivedChip) globalThis.CtmRevivedChip.onSessionBusy(msg.id);
  const s = state.sessions.get(msg.id);
  if (s) {
    clearCompactBannerForActivity(s);
    const startedAt = msg.timestamp || Date.now();
    if (!SessionPhase.shouldRetainRestoreNarration(s, 'running')) _clearSessionRestoreUiState(s);
    clearWaitingState(msg.id, { markInput: false, markWorking: true, timestamp: startedAt });
  }
  if (typeof scheduleStandupRefresh === 'function') scheduleStandupRefresh();
}

function onWaitingForInput(msg) {
  const sessionId = msg.id;
  const session = state.sessions.get(sessionId);
  if (session) {
    session._waitingForInput = true;
    session._waitingForInputAt = msg.timestamp || Date.now();
    session._waitingReason = msg.reason || 'input';
    session._serverLiveStatus = 'waiting';
    session._serverLiveStatusAt = session._waitingForInputAt;
    if (session.meta) session.meta.liveStatus = 'waiting';
    // A blocking menu disables the Conv composer's Send and shows its wait notice (conv-composer.js).
    if (typeof window !== 'undefined' && window.CTMConvComposer) window.CTMConvComposer.sync(sessionId);
    _invalidateCodexBusySnapshotCacheForIdle(session, 'waiting-for-input');
    _maybeRecoverCodexIdleTerminalRender(sessionId, 'waiting-for-input');
    _scheduleCodexTransientStatusReconcile(sessionId, 'waiting-for-input');
    if (_clientAgentTypeForSession(session) === 'claude' && (session._waitingReason === 'approval' || session._waitingReason === 'choice')) {
      session._claudeTuiFrameHoldUntil = Math.max(Number(session._claudeTuiFrameHoldUntil || 0), Date.now() + CLAUDE_TUI_FRAME_HOLD_MS);
      session._claudeTuiFrameReason = 'waiting-for-input:' + session._waitingReason;
    }
    if (typeof renderSessionStatusChrome === 'function') {
      renderSessionStatusChrome({ statusAffectsOrder: currentActiveSort === 'by_activity' });
    }
  }
  if (typeof scheduleStandupRefresh === 'function') scheduleStandupRefresh();
  // Re-scan prompts — JSONL is fully written when Claude yields back to user.
  // Invalidate cache so we get fresh data (not stale 30s cached results).
  invalidatePromptScanCacheForSession(sessionId);
  scanPromptLines(sessionId, { force: true, noCache: true });
  const label = msg.label || session?.meta?.label || sessionId.slice(0, 8);
  const reason = msg.reason || 'input';
  const reasonText = reason === 'approval' ? 'Needs approval'
    : reason === 'choice' ? 'Waiting for your choice'
    : reason === 'owner_question' ? 'Question waiting'
    : 'Ready for input';
  // D-B: a `choice` menu (e.g. the Codex hook-consent decision) is a DECISION the owner must make, so
  // it reads as a warning like an approval — yellow, alert sound — never a green "success". Only a
  // ready free-text composer ("Ready for input") stays green/chime.
  const warning = reason === 'approval' || reason === 'choice';
  // D-C: a label that already ends a sentence or clause ("…after you trust them.", "Pick one.") must
  // not render as "…them.: Waiting for your choice" — strip one trailing . / ? / : and whitespace
  // before joining.
  const labelHead = String(label == null ? '' : label).replace(/[.?:]\s*$/, '');
  // An owner-question reminder carries the question itself, so the toast names WHAT is
  // waiting instead of only which session it is. A busy session is deliberately NOT skipped here — the
  // reminder exists for the session the owner walked away from; the only skip above is the owner
  // already looking at this tab (`userIsViewing`), which stays.
  const ownerSnippet = String(msg.snippet || '').trim();
  const toastText = reason === 'owner_question'
    ? `Question waiting: ${ownerSnippet || String(sessionId || '').slice(0, 8)}`
    : `${labelHead}: ${reasonText}`;

  // If the user is viewing this session (active tab + page visible), skip all
  // notifications — they can already see the prompt in the terminal.
  const userIsViewing = state.activeTab === sessionId && !document.hidden;

  // 1. Add pulsing indicator to the tab (if not currently viewing this session)
  if (state.activeTab !== sessionId) {
    const tabs = document.querySelectorAll('#tabbar .tab');
    const tabOrder = state.tabOrder;
    for (let i = 0; i < tabOrder.length; i++) {
      if (tabOrder[i] === sessionId && tabs[i]) {
        tabs[i].classList.add('waiting');
        break;
      }
    }
  }

  if (userIsViewing) {
    // Clear dedup state when user views the session so next event fires fresh
    delete _lastNotif[sessionId];
    return;
  }

  // Dedup: skip if same session+reason notified within 30s
  const now = Date.now();
  const prev = _lastNotif[sessionId];
  if (prev && prev.reason === reason && (now - prev.ts) < 30000) return;
  _lastNotif[sessionId] = { reason, ts: now };

  // Top-bar speaker button: "Notifications" off skips the sound, the session-wait
  // toast, the browser Notification and the title flash below. The tab pulse and
  // the dedup bookkeeping above are state, not notifications, so they stay. A
  // failed /js/notify-prefs.js load leaves the previous behaviour untouched.
  const _notifyPrefs = typeof window !== 'undefined' ? window.CtmNotifyPrefs : null;
  if (_notifyPrefs && typeof _notifyPrefs.notificationsEnabled === 'function' && !_notifyPrefs.notificationsEnabled()) return;

  // 2. Play notification sound
  playNotificationSound(warning ? 'alert' : 'chime');

  // 3. Show a toast notification
  const toastColor = warning || reason === 'owner_question' ? 'var(--yellow)' : 'var(--green)';
  showToast(toastText, toastColor, 5000, () => activateTab(sessionId), {
    key: _sessionWaitingToastKey(sessionId, reason),
    kind: 'session-wait',
    sessionId,
  });

  // 4. Browser notification (only if page is not focused / tab hidden)
  if (document.hidden && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      const n = new Notification(`Claude: ${reasonText}`, {
        body: `${label}\n${msg.snippet || ''}`,
        icon: '/icon-192.png',
        tag: `waiting-${sessionId}`,
        requireInteraction: false,
        // The OS must not add its own sound when the speaker is muted.
        silent: !!(_notifyPrefs && typeof _notifyPrefs.soundsEnabled === 'function' && !_notifyPrefs.soundsEnabled()),
      });
      n.onclick = () => {
        window.focus();
        activateTab(sessionId);
        n.close();
      };
    } catch (e) { /* expected: Notification capability may fail in this browser context */ }
  }

  // 5. Flash the page title (when tab is hidden)
  if (document.hidden) {
    // Stop any existing flash first
    if (_titleFlashStop) { _titleFlashStop(); _titleFlashStop = null; }
    const origTitle = document.title;
    const flashTitle = reason === 'approval' ? '⚠ Needs Approval'
      : reason === 'owner_question' ? '❓ Question waiting'
      : '💬 Waiting for Input';
    let flashing = true;
    const flashInterval = setInterval(() => {
      document.title = flashing ? flashTitle : origTitle;
      flashing = !flashing;
    }, 1000);
    const stopFlash = () => {
      clearInterval(flashInterval);
      document.title = origTitle;
      document.removeEventListener('visibilitychange', onVisible);
      if (_titleFlashStop === stopFlash) _titleFlashStop = null;
    };
    _titleFlashStop = stopFlash;
    const onVisible = () => { if (!document.hidden) stopFlash(); };
    document.addEventListener('visibilitychange', onVisible);
    setTimeout(stopFlash, 30000);
  }
}

function shouldApplyQueueStateSnapshot(next, current = queueState) {
  if (!next || !next.sessionId || !current || current.sessionId !== next.sessionId) return true;
  const nextRevision = queueStateRevisionValue(next);
  const currentRevision = queueStateRevisionValue(current);
  if (nextRevision === null || currentRevision === null) return true;
  return nextRevision >= currentRevision;
}

function applyQueueStateSnapshot(next) {
  if (!shouldApplyQueueStateSnapshot(next)) return false;
  queueState = next || null;
  return true;
}

function qpCaptureEditInput(idx, textarea) {
  if (!textarea || idx < 0 || idx >= qpItems.length) return;
  if (!qpEditDraftMatches(idx)) qpStartEditDraft(idx);
  const value = textarea.value || '';
  qpEditDraft.value = value;
  qpEditDraft.selectionStart = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : value.length;
  qpEditDraft.selectionEnd = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : qpEditDraft.selectionStart;
  qpItems[idx].text = value;
}

function isQueuePanelInputFocused() {
  const panel = document.getElementById('queue-panel');
  return !!(panel && panel.contains(document.activeElement) && shouldPreserveUserFocus());
}

function qpWorkflowRouteChoice(match) {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.style.cssText = 'width:min(480px,calc(100vw - 24px));border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg-card,#24283b);color:var(--fg,#c0caf5);padding:16px;';
    const heading = document.createElement('h2');
    heading.textContent = match.workflowName;
    heading.style.cssText = 'font-size:16px;margin:0 0 8px;';
    const detail = document.createElement('p');
    detail.textContent = 'Workflow match · ' + Math.round(Number(match.confidence || 0) * 100) + '% confidence';
    detail.style.cssText = 'font-size:12px;line-height:1.5;color:var(--fg-dim,#9aa5ce);margin:0;';
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:14px;flex-wrap:wrap;';
    [['cancel','Cancel'],['normal','Send normally'],['workflow','Run workflow']].forEach(entry => {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'btn small'; button.textContent = entry[1];
      if (entry[0] === 'workflow') button.style.cssText = 'background:var(--accent,#7aa2f7);color:#1a1b26;';
      button.onclick = () => dialog.close(entry[0]); actions.appendChild(button);
    });
    dialog.append(heading, detail, actions); document.body.appendChild(dialog);
    dialog.addEventListener('close', () => { const choice = dialog.returnValue || 'cancel'; dialog.remove(); resolve(choice); }, { once: true });
    dialog.showModal(); actions.lastElementChild.focus();
  });
}

async function qpMaybeRouteWorkflow(sessionId, item) {
  if (!isCodingAgentWorkflowRoutingEnabled()) return false;
  const session = state.sessions.get(sessionId);
  const agentType = _clientAgentTypeForSession(session);
  if (!['codex', 'claude', 'opencode'].includes(agentType) || isMemdaQueueSession(sessionId)) return false;
  if ((item.images || []).length) return false;
  const prompt = qpBuildDisplayText(item).trim();
  if (!prompt) return false;
  const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + state.token };
  let matchResponse;
  let match;
  try {
    matchResponse = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/workflow-match', {
      method: 'POST', headers, body: JSON.stringify({ prompt }),
    });
    match = await matchResponse.json().catch(() => ({}));
  } catch (_) {
    toast('Workflow matching is unavailable; sending normally.', { type: 'warning' });
    return false;
  }
  if (!matchResponse.ok) {
    toast('Workflow matching is unavailable; sending normally.', { type: 'warning' });
    return false;
  }
  if (!match.matched || match.action === 'none') return false;
  if (match.action === 'suggest') {
    const choice = await qpWorkflowRouteChoice(match);
    if (choice === 'cancel') return true;
    if (choice === 'normal') {
      try {
        const outcome = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/workflow-outcome', {
          method: 'POST', headers, body: JSON.stringify({ prompt, workflowId: match.workflowId,
            outcome: 'dismissed', decisionId: match.decisionId }),
        });
        if (!outcome.ok) toast('Sent normally; match feedback could not be recorded.', { type: 'warning' });
      } catch (_) {
        toast('Sent normally; match feedback could not be recorded.', { type: 'warning' });
      }
      return false;
    }
  }
  const routeResponse = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/workflow-route', {
    method: 'POST', headers,
    body: JSON.stringify({ prompt, workflowId: match.workflowId, decisionId: match.decisionId,
      queueItemId: item.id, confirmed: match.action === 'suggest' }),
  });
  const routed = await routeResponse.json().catch(() => ({}));
  if (!routeResponse.ok) throw new Error(routed.error || 'Workflow routing failed');
  if (routed.queue) {
    queueState = routed.queue;
    applyQueueStateSnapshot(routed.queue);
    syncQpItemsFromQueueState(routed.queue);
    renderQueueBar();
  }
  qpSetItemStatus(item, 'queued');
  saveQpDraft(); renderQpItems();
  toast((match.action === 'auto' ? 'Automatically routed to ' : 'Queued workflow: ') + match.workflowName, { type: 'info' });
  return true;
}
