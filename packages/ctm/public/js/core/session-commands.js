'use strict';

// ctx for MR.buildTurns on the Review page (same shape the Conversation tab passes). The newest
// non-setup turn is "latest" only when the page reaches the tail; older pages have no latest turn.
function _reviewTurnCtx(sessionId, sessionData, page) {
  let runtimeLive = false;
  try {
    if (typeof getSessionStatus === 'function' && sessionData) {
      const effective = getSessionStatus(sessionData);
      const cls = effective && (effective.cls || effective.status || effective.label);
      runtimeLive = String(cls || '').toLowerCase() === 'running';
    }
  } catch { /* expected: status lookup is best-effort for the badge, never fatal */ }
  const tail = [...(page?.turns || [])].reverse().find(turn => turn && turn.kind !== 'setup');
  const latestTurnId = !page?.hasNewer && tail ? String(tail.turnId) : '';
  const importState = page?.catchingUp ? 'store_behind' : 'in_sync';
  return { runtimeLive, latestTurnId, importState, sessionId: String(sessionId || '') };
}

function _resumeSignalsForSession(s) {
  if (!s) return { resuming: false };
  const serverResumeLoading = s.resumeLoading === true || !!(s.meta && s.meta.resumeLoading === true);
  const serverStartedAt = Number(s.resumeLoadingStartedAt || (s.meta && s.meta.resumeLoadingStartedAt) || 0);
  const restoreActive = !!(serverResumeLoading || s._restoreDeferred || s._restoreResuming
    || s._restoreStarting || s._restoreDeferredStarting);
  const startedAt = serverStartedAt
    || Number(s._restoreUiStartedAt || (s.meta && (s.meta.restoreStartedAt || s.meta.restore_started_at)) || 0)
    || Number(s._resumeLoadStartedAt || 0);
  const rawMeaningful = !!(s.term && _terminalBufferHasMeaningfulContent(s, 80));
  const agentType = _clientAgentTypeForSession(s);
  const lastOut = Number(s._lastOutputAt || 0);
  const claudeReadyFrameAt = Number(s._claudeTuiReadyFrameAt || 0);
  const liveEvidenceAt = agentType === 'claude'
    ? claudeReadyFrameAt
    : (!serverResumeLoading ? lastOut : 0);
  // The server keeps resumeLoading authoritative until the provider-specific readiness detector
  // accepts an interactive frame. Startup warnings can stamp _lastOutputAt, but they must not
  // advance the UI to LIVE_PENDING or mask genuine slow-resume progress while that hold remains.
  const liveOutputSinceResume = !!(startedAt && liveEvidenceAt >= startedAt);
  const providerReadySinceResume = agentType !== 'claude' || !restoreActive || !!(
    claudeReadyFrameAt && (!startedAt || claudeReadyFrameAt >= startedAt)
  );
  const placeholderActive = !!(s._restorePlaceholderActive || s._restoreStartupNoticeActive
    || (s.term && _terminalBufferLooksLikeRestorePlaceholder(s)));
  // Byte activity can advance the visual progress state, but cannot overrule the server's
  // provider-specific readiness detector. This also covers startup banners split across chunks:
  // the conservative noise classifier may fail open, yet stale history still cannot become live.
  const meaningful = !serverResumeLoading && rawMeaningful && !placeholderActive
    && (!restoreActive || liveOutputSinceResume) && providerReadySinceResume;
  return {
    resuming: restoreActive,
    resume: s.resume || (s.meta && s.meta.resume) || null,
    socketConnected: state.ws?.readyState === 1,
    processGeneration: Number(s._terminalProcessGeneration || 0),
    agentType,
    // "We have prior conversation to preview as a skeleton" — sourced from promptPreviews
    // (already maintained client-side, decoupled from the live xterm buffer), or a buffer that
    // already shows real content. Drives showSkeleton without seeding the live terminal.
    hasHistorySnapshot: rawMeaningful || !!(Array.isArray(s.promptPreviews) && s.promptPreviews.length),
    serverResumeLoading,
    firstLiveByteAt: liveOutputSinceResume ? liveEvidenceAt : 0,
    meaningfulContent: meaningful,
    inputReady: typeof _resumeInputReadySignal === 'function'
      ? _resumeInputReadySignal(s)
      : undefined,
    fileSize: Number(s.fileSize || (s.meta && s.meta.fileSize) || s.resumeLoadingFileSize || 0),
    elapsedMs: startedAt ? Math.max(0, Date.now() - startedAt) : 0,
    preflightError: s._resumeBlocked
      ? String(s._resumeBlockedCode || s._resumeBlockedMessage || 'resume_blocked')
      : '',
    providerWorking: s._working === true || s.memdaState?.isGenerating === true,
    // The server's own status bus already drops every blocker reason (input/approval/choice)
    // when the provider is mid-turn (_providerActivelyGenerating(), server.js:36387-36396). This
    // is that same verdict, normalised client-side — NOT s._activeTurnOpen, which can be
    // stale-true across a restart and would suppress a genuine resume prompt.
    liveStatus: normalizeLiveSessionStatus(s._serverLiveStatus) || '',
    title: (s.name || s.title || (s.meta && s.meta.name) || '').toString(),
    waitAffordance: _resumeWaitAffordanceEnabled(),
    honestProgress: typeof _resumeHonestProgressEnabled === 'function'
      ? _resumeHonestProgressEnabled()
      : true,
  };
}

function _resumeStateForSession(s) {
  const RS = (typeof window !== 'undefined' && window.ResumeState) || null;
  if (!RS) return null;
  const signals = _resumeSignalsForSession(s);
  const derived = RS.deriveResumeState(signals);
  _syncTerminalInputOwnership(s, derived);
  try { _observeResumeInputEdges(s, derived, signals); } catch (_) {}
  return derived;
}

function _resumeClientSessionId(s) {
  return String((s && (s._id || s.id || (s.meta && (s.meta.id || s.meta.session_id)))) || '');
}

// The Claude / Codex session chip:
//   [ lead model · tokens ⌄ ] [request note] [→ usage]
// ONE button opens CtmSessionModelPicker (public/js/session-model-picker.js) on the Lead role. Its only
// span (.model-chip-lead) is the CLI-reported model: populateModelSwitcher writes it, and a pending
// switch request shows in the separate .model-request-note beside it, never in the label. Effort and the
// delegate model are not in the label; they live in the chip's title / aria-label (painted by syncChip).
function createSessionModelControl(sessionId) {
  var s = state.sessions.get(sessionId);
  if (!_sessionSupportsModelPicker(s)) return null;
  var picker = window.CtmSessionModelPicker;

  var control = document.createElement('span');
  control.className = 'model-switch-control';

  var chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'model-switch-chip';
  chip.setAttribute('aria-haspopup', 'dialog');
  // Tag with the session id: when this session is active its toolbar is reparented
  // into the shared #tabbar-session-controls, so s.container no longer contains the
  // chip. The refresh paths look it up globally by this id (see _findSessionModelChip).
  if (sessionId) chip.dataset.sessionId = sessionId;
  chip.title = 'Detecting model…';
  var leadSpan = document.createElement('span');
  leadSpan.className = 'model-chip-lead';
  leadSpan.textContent = '(detecting…)';
  chip.appendChild(leadSpan);
  chip.dataset.detectingAt = String(Date.now());
  chip.addEventListener('click', function() { if (picker) picker.open(sessionId, chip, 'lead'); });
  control.appendChild(chip);

  if (picker) control.appendChild(picker.createRequestNote(sessionId));

  var usageArrow = document.createElement('a');
  usageArrow.className = 'model-usage-arrow';
  usageArrow.textContent = '→';
  usageArrow.href = '/usage.html?session_id=' + encodeURIComponent(sessionId);
  usageArrow.target = '_blank';
  usageArrow.rel = 'noopener';
  usageArrow.setAttribute('aria-label', 'Open session usage');
  usageArrow.title = 'Open session usage';
  if (sessionId) usageArrow.dataset.sessionId = sessionId;
  control.appendChild(usageArrow);
  return control;
}

// ── Machine chip ──
// The branch badge's sibling: ONE presenter, rendered from the session row's own facts
// (`machine` / `machineName` / `machineHealth`, served by the hub) and looked up GLOBALLY by
// data-session-id so every refresh path keeps working after the toolbar reparent (the
// same rule as _findSessionModelChip). A local session (`machine === ''`) gets NO
// chip at all, so local rows render exactly as they did before this work.
const MACHINE_HEALTH_UNREACHABLE = 'unreachable';
// Card states that still render in the new-session grid: reachable is selectable, the other three
// (`restarting` included) render DISABLED with their reason; `unreachable` is ABSENT.
const MACHINE_CARD_STATES = ['reachable', 'unknown', 'unhealthy', 'restarting'];

// Machine facts off either a `sessions`-frame row or a client session object (`s.meta`).
function sessionMachineFacts(row) {
  const meta = (row && row.meta) || row || {};
  return {
    machine: String(meta.machine || '').trim(),
    name: String(meta.machineName || meta.machine_name || '').trim(),
    health: String(meta.machineHealth || meta.machine_health || '').trim(), self: !!(meta.machineSelf || meta.machine_self), lastKnownAt: Number(meta.lastKnownAt) || 0,
  };
}

// Pure presentation: null for a local session (a `machineSelf` row gets the quiet self chip), else the label/title/health the chip renders.
function machineChipPresentation(row) {
  const facts = sessionMachineFacts(row);
  if (!facts.machine) return facts.self && facts.name ? { machine: '', name: facts.name, health: '', unreachable: false, self: true, title: `Runs on ${facts.name} (this machine)`, label: '◈ ' + facts.name } : null;
  const name = typeof CTMMachineLabel !== 'undefined' && CTMMachineLabel ? CTMMachineLabel.nameOf((row && row.meta) || row, CTMMachineLabel.ANOTHER) : facts.name;
  const unreachable = facts.health === MACHINE_HEALTH_UNREACHABLE;
  const title = unreachable
    ? (facts.lastKnownAt > 0 && typeof relativeAge === 'function' ? `Runs on ${name} — unreachable (last known state from ${relativeAge(Date.now() - facts.lastKnownAt)} ago)` : `Runs on ${name} — unreachable (showing its last known state)`)
    : facts.health === 'restarting' ? `Runs on ${name} — restarting (reconnecting)` : `Runs on ${name}`;
  // `machine` is the member's instance id — the same id the trust file and the pending/grant rows
  // key on, so a click on the chip can name the exact card on the Machines page.
  return { machine: facts.machine, name, health: facts.health, unreachable, self: false, title, label: (unreachable ? '⚠ ' : '◈ ') + name };
}

// HTML twin, for the row templates that build markup as strings.
function machineChipHtml(row) {
  const view = machineChipPresentation(row);
  if (!view) return '';
  const classes = 'machine-chip' + (view.unreachable ? ' unreachable' : '') + (view.self ? ' machine-chip-self' : '');
  const id = _machineRowId(row);
  return `<span class="${classes}" title="${escHtml(view.title)}" aria-label="${escHtml(view.title)}"`
    + (id ? ` data-session-id="${escHtml(id)}"` : '')
    + ` data-machine-id="${escHtml(view.machine)}"` + (view.self ? ' data-machine-self="1"' : '')
    + ` data-machine-name="${escHtml(view.name)}" data-machine-health="${escHtml(view.health)}">${escHtml(view.label)}</span>`;
}

// Node twin, for the tab chrome (built with createElement, like the branch badge).
function machineSessionChipNode(row, sessionId) {
  const view = machineChipPresentation(row);
  if (!view) return null;
  const chip = document.createElement('span');
  chip.className = 'machine-chip' + (view.unreachable ? ' unreachable' : '') + (view.self ? ' machine-chip-self' : '');
  chip.textContent = view.label;
  chip.title = view.title;
  chip.setAttribute('aria-label', view.title);
  chip.dataset.machineId = view.machine;
  chip.dataset.machineName = view.name;
  chip.dataset.machineHealth = view.health; if (view.self) chip.dataset.machineSelf = '1'; // the self chip is decoration, never a Machines-page control
  const id = String(sessionId || _machineRowId(row) || '');
  if (id) chip.dataset.sessionId = id;
  return chip;
}

function _machineRowId(row) {
  if (!row) return '';
  const meta = row.meta || {};
  return String(row._id || row.sessionId || row.session_id || row.id || meta.id || meta.sessionId || '');
}

// The global lookup by data-session-id (same rule as the model chip): an active session's toolbar
// is reparented into #tabbar-session-controls, so its container no longer holds the chip.
function _findSessionMachineChip(sessionId) {
  if (!sessionId) return null;
  const escaped = (window.CSS && CSS.escape) ? CSS.escape(String(sessionId)) : String(sessionId);
  return document.querySelector('.machine-chip[data-session-id="' + escaped + '"]');
}

// Repaint an already-mounted chip from fresh facts (health flips reachable -> unreachable without
// a tab rebuild, since the tab unit's structural hash does not carry machine health).
function refreshSessionMachineChip(row) {
  const view = machineChipPresentation(row);
  if (!view) return false;
  const chip = _findSessionMachineChip(_machineRowId(row));
  if (!chip) return false;
  chip.textContent = view.label;
  chip.title = view.title;
  chip.setAttribute('aria-label', view.title);
  chip.dataset.machineName = view.name;
  chip.dataset.machineHealth = view.health;
  chip.classList.toggle('unreachable', view.unreachable);
  return true;
}

function refreshSessionMachineChips(rows) {
  if (!Array.isArray(rows)) return 0;
  let changed = 0;
  for (const row of rows) {
    const facts = sessionMachineFacts(row); if (!facts.machine) continue; if (typeof TerminalBootstrapClient !== 'undefined' && TerminalBootstrapClient && typeof TerminalBootstrapClient.noteMachineHealth === 'function') TerminalBootstrapClient.noteMachineHealth(_machineRowId(row), facts); // Record the frame's machine fact for the terminal sync chip; the store lives in TerminalBootstrapClient because this file is size-frozen
    if (refreshSessionMachineChip(row)) changed += 1;
  }
  return changed;
}

function createSessionsOverviewTab() {
  const tab = document.createElement('div');
  tab.className = `tab pinned-tab sessions-overview-tab ${isSessionsOverviewActive() ? 'active' : ''}`;
  tab.dataset.sessionId = SESSIONS_OVERVIEW_TAB_ID;
  tab.dataset.pinned = 'true';
  tab.draggable = false;
  tab.title = 'Sessions overview';
  tab.onclick = () => showStandupDashboard();

  const tabLabel = document.createElement('span');
  tabLabel.className = 'tab-label';
  tabLabel.textContent = 'Overview';
  tabLabel.dataset.fullTitle = 'Overview';
  tab.appendChild(tabLabel);
  tab.ondragover = function(e) {
    if (!isMovableTabDrag(_tabDragId)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    tab.classList.add('tab-drop-after');
  };
  tab.ondragleave = function() { tab.classList.remove('tab-drop-after'); };
  tab.ondrop = function(e) {
    e.preventDefault();
    tab.classList.remove('tab-drop-after');
    if (moveTabToStart(_tabDragId)) {
      _tabDragId = null;
    }
  };
  return tab;
}

function _createStreamChromePanelTab(unit) {
  const tab = document.createElement('div');
  tab.className = 'tab panel-tab';
  tab.dataset.sessionId = unit.id;
  const panel = {
    rules: ['\ud83d\udcdd Rules', 'rules'],
    insights: ['\ud83d\udcca Insights', 'insights'],
    permissions: ['\ud83d\udd12 Permissions', 'permissions'],
  }[unit.id];
  tab.innerHTML = `<span>${panel[0]}</span><span class="close-tab" onclick="event.stopPropagation();closeSpecialTab('${panel[1]}')">&times;</span>`;
  tab.onclick = () => activateTab(unit.id);
  return tab;
}

function _createStreamChromeReviewTab(unit) {
  const tab = document.createElement('div');
  tab.className = 'tab panel-tab';
  tab.dataset.sessionId = 'review';
  tab.draggable = true;
  tab.innerHTML = `<span class="tab-label">\ud83d\udccb ${escHtml(unit.title)}</span><span class="close-tab" onclick="event.stopPropagation();closeSpecialTab('review')">&times;</span>`;
  tab.onclick = function() {
    if (_reviewClickTimer) clearTimeout(_reviewClickTimer);
    _reviewClickTimer = setTimeout(function() {
      _reviewClickTimer = null;
      activateTab('review');
    }, 250);
  };
  tab.ondblclick = function(e) {
    e.preventDefault();
    e.stopPropagation();
    if (_reviewClickTimer) {
      clearTimeout(_reviewClickTimer);
      _reviewClickTimer = null;
    }
    setTimeout(function() {
      const label = document.querySelector('#tabbar .tab[data-session-id="review"] .tab-label');
      if (label) startRenameReviewTabLabel(label);
    }, 10);
  };
  tab.ondragstart = function(e) {
    _tabDragId = 'review';
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', 'review');
    tab.style.opacity = '0.4';
  };
  tab.ondragend = function() { tab.style.opacity = ''; };
  tab.ondragover = function(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    tab.classList.add('tab-drag-over');
  };
  tab.ondragleave = function() { tab.classList.remove('tab-drag-over'); };
  tab.ondrop = function(e) {
    e.preventDefault();
    tab.classList.remove('tab-drag-over');
    if (!_tabDragId || _tabDragId === 'review') return;
    const from = state.tabOrder.indexOf(_tabDragId);
    const to = state.tabOrder.indexOf('review');
    if (from === -1 || to === -1) return;
    state.tabOrder.splice(from, 1);
    state.tabOrder.splice(to, 0, _tabDragId);
    _tabDragId = null;
    saveTabOrder();
    renderTabs();
  };
  return tab;
}

function _createStreamChromeSessionTab(unit) {
  const { id, label, agent, branchInfo, lifecycleHtml, workspaceTracking } = unit;
  const tab = document.createElement('div');
  tab.className = 'tab';
  tab.dataset.sessionId = id;
  tab.dataset.agent = agent;
  tab.draggable = true;

  const tabIcon = document.createElement('span');
  tabIcon.className = 'tab-icon';
  tabIcon.innerHTML = providerIconSvg(agent, 12);
  const tabLabel = document.createElement('span');
  tabLabel.className = 'tab-label';
  tabLabel.textContent = label;
  tabLabel.dataset.fullTitle = label;
  tab.appendChild(tabIcon);
  tab.appendChild(tabLabel);

  // The same shared chip builder the legacy tab mode uses (SessionWorkspaceTracking
  // .tabBranchNode) — one presenter, one renderer, one inline style, and the branch-only
  // fallback for a session with no tracking payload. No second visual design.
  const trackingBadge = typeof window.SessionWorkspaceTracking !== 'undefined'
    ? window.SessionWorkspaceTracking.tabBranchNode(workspaceTracking, branchInfo.full, '\u25ed', window.branchBadgeHtml)
    : null;
  if (trackingBadge) tab.appendChild(trackingBadge);

  // The machine chip sits beside the branch badge, built by the same
  // presenter the sidebar rows use. Local sessions produce null and the tab is unchanged.
  const machineChip = machineSessionChipNode(unit.session, id);
  if (machineChip) tab.appendChild(machineChip);

  const lifecycleTemplate = document.createElement('template');
  lifecycleTemplate.innerHTML = lifecycleHtml;
  const lifecycleChip = lifecycleTemplate.content.firstElementChild;
  if (lifecycleChip) tab.appendChild(lifecycleChip);
  const close = document.createElement('span');
  close.className = 'close-tab';
  close.textContent = '\u00d7';
  close.onclick = function(e) {
    e.stopPropagation();
    killSession(id);
  };
  tab.appendChild(close);

  tab.onpointerdown = function(e) {
    if (e.button === undefined || e.button === 0) requestLifecyclePrewarm(id, 'tab-pointerdown');
  };
  tab.onclick = function(e) { sessionItemClick(id, e); };
  tab.ondblclick = function(e) {
    e.preventDefault();
    e.stopPropagation();
    if (_sessionClickTimer) {
      clearTimeout(_sessionClickTimer);
      _sessionClickTimer = null;
    }
    setTimeout(function() {
      const labelNode = document.querySelector(`#tabbar .tab[data-session-id="${id}"] .tab-label`);
      if (labelNode) startRenameSession(id, labelNode);
    }, 10);
  };
  tab.ondragstart = function(e) {
    _tabDragId = id;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', id);
    tab.style.opacity = '0.4';
  };
  tab.ondragend = function() { tab.style.opacity = ''; };
  tab.oncontextmenu = function(e) { _showTabContextMenu(e, id); };
  tab.ondragover = function(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    tab.classList.add('tab-drag-over');
  };
  tab.ondragleave = function() { tab.classList.remove('tab-drag-over'); };
  tab.ondrop = function(e) {
    e.preventDefault();
    tab.classList.remove('tab-drag-over');
    if (!_tabDragId || _tabDragId === id) return;
    const from = state.tabOrder.indexOf(_tabDragId);
    const to = state.tabOrder.indexOf(id);
    if (from === -1 || to === -1) return;
    state.tabOrder.splice(from, 1);
    state.tabOrder.splice(to, 0, _tabDragId);
    _tabDragId = null;
    saveTabOrder();
    renderTabs();
  };
  return tab;
}

function _createStreamChromeTabNode(unit) {
  if (unit.type === 'overview') return createSessionsOverviewTab();
  if (unit.type === 'panel') return _createStreamChromePanelTab(unit);
  if (unit.type === 'review') return _createStreamChromeReviewTab(unit);
  if (unit.type === 'native-review') return window.CTMNativeSubagentReview.createTabNode(unit);
  return _createStreamChromeSessionTab(unit);
}

function _reconcileSessionListTabOwnership(serverIds, preservedExitedIds, restoring) {
  const specialPanelIds = new Set(['rules', 'review', 'insights', 'permissions', 'prompts', 'codereview', 'memda', 'models', 'backups', 'worktrees']);
  const nativeTabs = window.CTMNativeSubagentReview;
  nativeTabs?.reconcileForSessionList(serverIds, preservedExitedIds, restoring);
  if (!restoring) {
    state.tabOrder = state.tabOrder.filter(id => serverIds.has(id)
      || specialPanelIds.has(id)
      || preservedExitedIds.has(id)
      || nativeTabs?.hasTab(id));
  }
  return specialPanelIds;
}

function _patchStreamChromeTabVisual(tab, unit) {
  tab.classList.toggle('active', !!unit.active);
  if (unit.type === 'native-review') tab.setAttribute('aria-selected', String(!!unit.active));
  if (unit.type === 'session') applySessionTabStatus(tab, unit.status);
}

function _tryRestoreNativeSessionRoute(route) {
  const leadId = route?.params?.session || '';
  const key = route?.params?.native || '';
  if (!leadId || !key) return false;
  const restored = window.CTMNativeSubagentReview?.restoreHashView(leadId, key) === true;
  if (restored && state.pendingHashSession === leadId
    && (state.pendingHashType === 'native' || state.pendingHashType === 'active')) {
    state._sessionHashRetryOwner?.cancel?.();
    state.pendingHashSession = null;
    state.pendingHashType = null;
  }
  return restored;
}

function _armSessionHashActivationRetry(target, type, nativeKey = '') {
  if (!target || !['active', 'native'].includes(type) || (type === 'native' && !nativeKey)) return false;
  const app = window._ctmState;
  const access = window.CTMRootPrivateAccess;
  const lease = access?.capture?.();
  if (!app || (type === 'native' && (!access || !lease || access.isCurrent(lease) !== true))) return false;
  let owner = app._sessionHashRetryOwner;
  if (owner?.app === app && owner.access === access && owner.lease === lease) {
    if (app._pendingHashActivationTimer && app._pendingHashActivationTimer !== owner.timer) clearTimeout(app._pendingHashActivationTimer);
    if (owner.timer && app._pendingHashActivationTimer === owner.timer) clearTimeout(owner.timer);
    owner.timer = null;
  } else {
    owner?.cancel?.();
    if (app._pendingHashActivationTimer) clearTimeout(app._pendingHashActivationTimer);
    owner = { app, access, lease, target, type, nativeKey, attempts: 0, timer: null, active: true, disposerRegistered: false, cancel: null };
    owner.cancel = () => {
      if (app._sessionHashRetryOwner !== owner) return false;
      owner.active = false;
      if (owner.timer && app._pendingHashActivationTimer === owner.timer) {
        clearTimeout(owner.timer);
        app._pendingHashActivationTimer = null;
      }
      owner.timer = null;
      if (app.pendingHashType === owner.type && app.pendingHashSession === owner.target) {
        app.pendingHashSession = null;
        app.pendingHashType = null;
      }
      owner.target = ''; owner.nativeKey = '';
      return true;
    };
    owner.dispose = () => {
      owner.cancel();
      if (app._sessionHashRetryOwner === owner) app._sessionHashRetryOwner = null;
    };
    app._sessionHashRetryOwner = owner;
  }
  owner.target = target;
  owner.type = type;
  owner.nativeKey = nativeKey;
  owner.attempts = 0;
  owner.active = true;
  app.pendingHashSession = target;
  app.pendingHashType = type;
  if (type === 'native' && !owner.disposerRegistered) {
    try {
      if (access.registerDisposer(lease, owner.dispose) !== true) { owner.cancel(); return false; }
      owner.disposerRegistered = true;
    } catch { owner.cancel(); return false; }
  }
  const retry = () => {
    if (!owner.active || app._sessionHashRetryOwner !== owner || app !== window._ctmState
      || (type === 'native' && (access !== window.CTMRootPrivateAccess || access.capture() !== lease || access.isCurrent(lease) !== true))
      || app._pendingHashActivationTimer !== owner.timer) {
      owner.cancel();
      return;
    }
    app._pendingHashActivationTimer = null;
    owner.timer = null;
    const route = _parseHashRoute();
    if (app.pendingHashType !== type || app.pendingHashSession !== target
      || (type === 'native' && (route.params?.session !== target || route.params?.native !== nativeKey))) { owner.cancel(); return; }
    if (type === 'native' ? _tryRestoreNativeSessionRoute(route)
      : _tryActivateRestoreTargetFromPartialList('server-ready-hash-retry')) { owner.cancel(); return; }
    owner.attempts += 1;
    if (owner.attempts >= 20) { owner.cancel(); return; }
    schedule();
  };
  const schedule = () => {
    const timer = setTimeout(() => {
      if (owner.timer !== timer) return;
      retry();
    }, 250);
    owner.timer = timer;
    app._pendingHashActivationTimer = timer;
  };
  schedule();
  return true;
}

function _handleNativeSessionRoute(route, retryWhenUnavailable = false) {
  const leadId = route?.params?.session || '';
  const key = route?.params?.native || '';
  if (!leadId || !key) return false;
  if (route.params.view && typeof window.setSessionNavigationView === 'function') {
    window.setSessionNavigationView(route.params.view);
  }
  if (_tryRestoreNativeSessionRoute(route)) return true;
  state.pendingHashSession = leadId;
  state.pendingHashType = 'native';
  if (retryWhenUnavailable) _armSessionHashActivationRetry(leadId, 'native', key);
  return true;
}

function closeTabOverflowMenu() {
  const current = _tabOverflowMenuState;
  if (!current) return;
  try { current.menu.remove(); } catch {}
  try { current.btn.setAttribute('aria-expanded', 'false'); } catch {}
  document.removeEventListener('click', current.onDocumentClick);
  document.removeEventListener('keydown', current.onKeydown);
  window.removeEventListener('resize', current.onReposition);
  window.removeEventListener('scroll', current.onReposition, true);
  _tabOverflowMenuState = null;
}

function createSession() {
  var agentVal = document.getElementById('ns-agent').value || 'claude:';
  var agentType = agentVal.replace(/:$/, '');  // claude, codex, gemini, opencode, memda, cursor, shell

  var cwd = document.getElementById('ns-cwd').value || undefined;
  var label = document.getElementById('ns-label').value;
  var useWorktree = document.getElementById('ns-worktree').checked;
  // The selected machine travels with the create frame as `machine`; '' is this
  // machine and the field is omitted, so the local create frame is byte-identical to today.
  var machine = machineSelection();
  // MCP profile:
  // Send the selected MCP profile for every agent (the server only applies it to
  // Claude/Codex, simpler than special-casing here) and remember it per project.
  var mcpProfileEl = document.getElementById('ns-mcp-profile');
  var mcpProfile = mcpProfileEl ? mcpProfileEl.value : 'core';
  if (cwd) _nsRememberMcpProfileForCwd(cwd, mcpProfile);

  // Should the server mkdir the cwd? True when the user picked "Create folder", or
  // typed a path the latest filesystem check reported as not-yet-existing. The server
  // guards with its own existsSync, so a false positive on an existing dir is a no-op.
  var _rawCwd = document.getElementById('ns-cwd').value || '';
  var _normCwd = _nsNormalizeCwdForCompare(_rawCwd);
  var _fsSug = _nsPathPickerState.fsSuggest;
  var _typedMissing = !!(_fsSug && _fsSug.q && _nsPathEffectiveQuery(_rawCwd) === _fsSug.q && !_fsSug.typedExists);
  var wantCreateCwd = (!!_nsPathPickerState.createCwd && _nsPathPickerState.createCwd === _normCwd) || _typedMissing;

  function _doCreate(finalCwd) {
    // The client mints the create id, so the box's late `created` (or its row in a later
    // sessions list) can be matched back to THIS click even when the hub answers with an error first.
    // The id comes from PendingCreate.newId(), never from `crypto` directly: crypto.randomUUID is
    // secure-context only (a hub over plain http on a LAN address has no such function), and a page
    // that loads this file without pending-create.js simply sends today's id-less frame.
    var _pc = (typeof PendingCreate === 'object' && PendingCreate) || null;
    var msg = { type: 'create', cwd: finalCwd, label: label || undefined, mcp_profile: mcpProfile };
    if (_pc) msg.id = _pc.newId();
    if (machine) msg.machine = machine;
    if (wantCreateCwd && !useWorktree && finalCwd) msg.createCwd = true;
    // Spawn the PTY at the terminal's real size so the agent's first paint
    // matches the final height (no 120x30→fit reflow that strands Codex's cursor).
    // A conv-only agent has no PTY, so it sends no cols/rows at all.
    if (agentType !== 'dsh') {
      var dims = _estimateNewSessionTermDims();
      if (dims) { msg.cols = dims.cols; msg.rows = dims.rows; }
    }

    if (agentType === 'claude') {
      msg.cmd = 'claude';
      msg.args = [];
    } else if (agentType === 'codex') {
      msg.cmd = 'codex';
      msg.args = [];
    } else if (agentType === 'gemini') {
      msg.cmd = 'gemini';
      msg.args = [];
    } else if (agentType === 'opencode') {
      msg.cmd = 'opencode';
      msg.args = [];
    } else if (agentType === 'memda') {
      msg.cmd = 'memda';
      msg.agentType = 'memda';
    } else if (agentType === 'cursor') {
      msg.cmd = 'cursor-agent';
      msg.args = [];
    } else if (agentType === 'dsh') {
      // Conv-only ACP agent. `dsh` is the command word the server detects
      // (lib/agent-capabilities.js detectAgentType). The card's Model select contributes the
      // route — absent/'' means "Auto (DeepSeek on Portkey)" and no routeAlias is sent at all.
      msg.cmd = 'dsh';
      msg.agentType = 'dsh';
      msg.args = [];
      var dshPick = (window.NewSessionAgentGrid && typeof window.NewSessionAgentGrid.dshRoutePick === 'function')
        ? window.NewSessionAgentGrid.dshRoutePick() : null;
      if (dshPick && dshPick.routeAlias) {
        msg.routeAlias = dshPick.routeAlias;
        if (dshPick.model) msg.model = dshPick.model;
      }
    } else if (agentType === 'shell') {
      // default shell
    }

    // Register the pending create BEFORE the frame leaves, so a `create-accepted`,
    // a `created`, an `error` or a sessions list that lands before this line still finds the entry.
    if (_pc) {
      _pc.begin({
        id: msg.id, machine: machine || '', machineName: machineSelectionName(),
        label: label, activeTabAtClick: state.activeTab,
      });
    }
    if (!send(msg) && _pc) _pc.holdUnsent(msg); // a non-OPEN socket never sent it: hold the frame, flushUnsent sends it after reconnect
    closeModal('new-session-modal');
  }

  if (useWorktree && cwd) {
    var wtName = document.getElementById('ns-worktree-name').value.trim();
    if (!wtName) {
      // Auto-generate from session title or timestamp
      wtName = (label || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
      if (!wtName) wtName = 'wt-' + Date.now().toString(36);
    }
    var createBtn = document.querySelector('#new-session-modal .btn.primary');
    if (createBtn) { createBtn.disabled = true; createBtn.textContent = 'Creating worktree...'; }
    // The worktree is created ON the selected machine, so `cwd` is the
    // box-local path the picker returned and `machine` routes the request (the hub proxies
    // POST /api/worktrees/create?machine=<id>). No local source field is ever named here —
    // the box refuses `machine_source_mixed` if one is.
    _wtCreateWithProgress({
        name: wtName,
        cwd: cwd,
        namespace: _nsWorktreeNamespaceForAgent(agentType),
        agentType: agentType,
      }, {
        title: 'Preparing session worktree',
        branch: wtName,
        subtitle: 'CTM is creating the isolated checkout before launching the session.',
        showAfterMs: 900,
        machine: machine,
    })
      .then(function(d) {
        if (d.error) {
          // A box mid-update says so instead of leaving the user with a bare failure.
          var updatingText = typeof machineUpdatingToastText === 'function' ? machineUpdatingToastText(d.box_updating) : '';
          toast(updatingText || d.error, { type: 'error', title: 'Worktree creation failed' });
          if (createBtn) { createBtn.disabled = false; createBtn.textContent = 'Create'; }
          return;
        }
        var msg;
        if (d.reused) msg = 'Reusing existing worktree: ' + (d.branch || wtName);
        else if (d.attached) msg = 'Attached to existing branch: ' + (d.branch || wtName);
        else if (d.suffixed) msg = 'Created worktree: ' + d.branch + ' ("' + (d.requestedName || wtName) + '" was already in use)';
        else msg = 'Created worktree: ' + wtName + ' (' + (d.branch || wtName) + ')';
        toast(msg, { type: d.suffixed ? 'warning' : 'success' }); // a resolved name conflict warns; message unchanged
        _doCreate(d.path || cwd);
      })
      .catch(function(e) {
        if (createBtn) { createBtn.disabled = false; createBtn.textContent = 'Create'; }
        if (e && e.code === 'cwd_not_a_git_work_tree') return _nsRenderCreateBlocked({ code: e.code, cwd: cwd, hint: e.hint || 'This folder is not a Git repository. Create the session here without a worktree, or pick a folder inside a repository.', onContinueWithoutWorktree: function() { _doCreate(cwd); } }); // the typed refusal renders the dialog choice (index.html) and is never toasted
        // `_wtCreateWithProgress` carries the hub's `box_updating` on the thrown error.
        var updatingText = typeof machineUpdatingToastText === 'function' ? machineUpdatingToastText(e && e.box_updating) : '';
        toast(updatingText || ('Worktree error: ' + e.message), { type: 'error' });
      });
  } else {
    _doCreate(cwd);
  }
}

function closeAllTabs() {
  _hideTabContextMenu();
  const sessionIds = state.tabOrder.filter(t => state.sessions.has(t));
  const nativeIds = state.tabOrder.filter(t => window.CTMNativeSubagentReview?.hasTab(t));
  if (sessionIds.length + nativeIds.length === 0) return;
  if (!confirm(`Close all ${sessionIds.length + nativeIds.length} open tab${sessionIds.length + nativeIds.length > 1 ? 's' : ''}?`)) return;
  sessionIds.forEach(_killTabSilent);
  nativeIds.forEach(id => window.CTMNativeSubagentReview.removeTab(id));
  const closedNativeIds = new Set(nativeIds);
  // Close special tabs too
  state.tabOrder = state.tabOrder.filter(t => !['rules', 'insights', 'permissions'].includes(t) && !t.startsWith('review') && !closedNativeIds.has(t));
  saveTabOrder();
  showStandupDashboard();
  renderTabs();
  refreshRecentActiveSessionBadges();
}

function closeOtherTabs(keepId) {
  _hideTabContextMenu();
  const sessionIds = state.tabOrder.filter(t => t !== keepId && state.sessions.has(t));
  const nativeIds = state.tabOrder.filter(t => t !== keepId && window.CTMNativeSubagentReview?.hasTab(t));
  if (sessionIds.length + nativeIds.length === 0) return;
  if (!confirm(`Close ${sessionIds.length + nativeIds.length} other tab${sessionIds.length + nativeIds.length > 1 ? 's' : ''}?`)) return;
  sessionIds.forEach(_killTabSilent);
  nativeIds.forEach(id => window.CTMNativeSubagentReview.removeTab(id));
  // Also remove special tabs (not the kept one)
  state.tabOrder = state.tabOrder.filter(t => t === keepId || (!state.sessions.has(t) && !['rules', 'insights', 'permissions'].includes(t) && !t.startsWith('review')));
  // Actually keep only the target + special tabs that are still open
  state.tabOrder = [keepId];
  saveTabOrder();
  activateTab(keepId);
  renderTabs();
  renderSessionList();
  refreshRecentActiveSessionBadges();
}

function closeTabsToRight(id) {
  _hideTabContextMenu();
  const idx = state.tabOrder.indexOf(id);
  if (idx === -1) return;
  const toClose = state.tabOrder.slice(idx + 1).filter(t => state.sessions.has(t) || window.CTMNativeSubagentReview?.hasTab(t));
  if (toClose.length === 0) return;
  if (!confirm(`Close ${toClose.length} tab${toClose.length > 1 ? 's' : ''} to the right?`)) return;
  toClose.forEach(tabId => state.sessions.has(tabId) ? _killTabSilent(tabId) : window.CTMNativeSubagentReview.removeTab(tabId));
  state.tabOrder = state.tabOrder.slice(0, idx + 1);
  if (toClose.includes(state.activeTab) && state.tabOrder.includes(id)) activateTab(id);
  saveTabOrder();
  renderTabs();
  renderSessionList();
  refreshRecentActiveSessionBadges();
}

function closeSpecialTab(tabId) {
  if (window.CTMNativeSubagentReview?.hasTab(tabId)) {
    const tab = window.CTMNativeSubagentReview.tabInfo(tabId);
    const oldOrder = state.tabOrder.slice();
    const oldIndex = oldOrder.indexOf(tabId);
    const wasActive = state.activeTab === tabId;
    window.CTMNativeSubagentReview.removeTab(tabId);
    state.tabOrder = state.tabOrder.filter(id => id !== tabId);
    if (wasActive) {
      const previous = oldOrder.slice(0, oldIndex).reverse().find(id => state.sessions.has(id) || window.CTMNativeSubagentReview.hasTab(id));
      const next = state.sessions.has(tab?.leadId) ? tab.leadId : previous || state.tabOrder.slice().reverse().find(id => state.sessions.has(id) || window.CTMNativeSubagentReview.hasTab(id));
      if (next) activateTab(next); else showStandupDashboard();
    }
    renderTabs();
    return;
  }
  state.tabOrder = state.tabOrder.filter(t => t !== tabId);
  if (tabId === 'review') {
    if (typeof _cancelReviewCatchUp === 'function') _cancelReviewCatchUp();
    state.reviewingSessionId = null;
    state.reviewMachine = '';
    savePref('reviewing_session', null);
    document.querySelectorAll('.recent-item.reviewing').forEach(el => el.classList.remove('reviewing'));
    // Stop receiving live updates for the no-longer-reviewed session.
    if (typeof _wireReviewLiveStream === 'function') _wireReviewLiveStream(null);
  }
  if (state.activeTab === tabId) {
    // Prefer switching to an active session, then fall back to sessions nav
    const nextSession = state.tabOrder.filter(t => state.sessions.has(t)).pop();
    if (nextSession) {
      activateTab(nextSession);
    } else {
      navTo('sessions');
    }
  }
  renderTabs();
}

function closeRulesTab() { closeSpecialTab('rules'); }

async function resumeSession(sessionId, cwd, label) {
  // If state.sessions already has this entry, just activate — activateTab
  // handles BOTH (a) live terms (just switch focus) and (b) stub/disposed
  // terms via the s.needsTerminal lazy-recreate path (line 6025). Falling
  // through to send({type:'create'}) when the entry exists hits the
  // server's handleAttach branch, which sends a snapshot but no `created`
  // event — so the frontend never updates state.activeTab, never calls
  // history.replaceState, and the user sees literal nothing happen on
  // click. Common trigger: user opened the session tab earlier (term
  // created), switched to review tab (term disposed but entry kept),
  // then clicked Resume on the review page.
  if (state.sessions.has(sessionId)) {
    activateTab(sessionId);
    return;
  }
  // Prefer the linked agent id. If the tab has none, the server classifies a non-thread id as a
  // deterministic resume-blocked.
  let resumeId = sessionId;
  const activeSession = state.sessions.get(sessionId);
  // No default-to-Claude. Order is
  // live meta.cmd detect → recent.agent normalized → linked agent id ⇒ 'claude' → else 'shell'.
  let agentType = _clientDetectAgentType(activeSession?.meta?.cmd || '');
  const recent = _recentSessionForTabId(sessionId);
  const agentIds = _sessionAgentSessionIds(sessionId, activeSession, recent);
  if (agentIds[0]) resumeId = agentIds[0];
  if (!agentType && recent?.agent) agentType = _clientNormalizeAgentType(recent.agent) || '';
  if (!agentType) agentType = agentIds[0] ? 'claude' : 'shell';
  if (!agentIds[0] && recent?.provisionalId === sessionId && recent.sessionId !== sessionId) {
    resumeId = recent.sessionId;
  }
  if (_clientNormalizeAgentType(agentType) === 'codex') {
    resumeId = _sessionProviderResumeId(activeSession, recent) || resumeId;
  }
  const resumeSpec = _clientResumeSpecFor(agentType, resumeId);
  if (!resumeSpec) {
    alert('This provider does not support session resume yet.');
    return;
  }
  // A stamped Recent row is resumed ON its box. The cwd pre-check must ask the same
  // box (the hub-local worktree check would consult the wrong filesystem), and the create carries
  // `machine` so the server forwards it. An unstamped row keeps today's message byte for byte.
  const machine = String(recent?.machine || '').trim();
  const resumeCwd = machine
    ? await _resolveMachineResumeCwdBeforeCreate(cwd, machine, label)
    : await _resolveResumeCwdBeforeCreate(cwd, agentType, label, resumeId);
  if (resumeCwd === null) return;
  send({
    type: 'create',
    id: sessionId,
    ...(agentType === 'shell' ? {} : { cmd: resumeSpec.cmd }), // a shell sends no cmd → the OWNER's default shell
    args: resumeSpec.args,
    cwd: resumeCwd || undefined,
    label: label.replace(/^Resume:\s*/i, '').slice(0, 60),
    ...(machine ? { machine } : {}),
  });
}

// `POST /api/path-status` is already proxied with ?machine=. The machine twin of
// _resolveResumeCwdBeforeCreate: it asks the BOX whether the resume cwd still exists there. A probe
// that cannot answer never blocks the resume — the create itself reports the real error.
async function _resolveMachineResumeCwdBeforeCreate(cwd, machine, label) {
  if (!cwd) return cwd;
  try {
    const r = await fetch('/api/path-status?machine=' + encodeURIComponent(machine), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [cwd] }),
    });
    if (!r.ok) return cwd;
    let d = null;
    try { d = await r.json(); } catch { /* expected: a probe body that is not JSON leaves the verdict unknown */ }
    const row = Array.isArray(d?.paths) ? d.paths.find(p => p && p.path === cwd) : null;
    if (row && row.directory === false) {
      toast('"' + (label || 'This session').replace(/^Resume:\s*/i, '') + '" was created in a folder that no longer exists on that computer.', { type: 'warning', duration: 7000, key: 'resume-machine-cwd-missing' });
    }
  } catch { /* expected: a probe failure must never block the resume the user asked for */ }
  return cwd;
}

function resumeMemdaSession(sessionId, cwd, label, chatSessionId) {
  if (state.sessions.has(sessionId)) {
    activateTab(sessionId);
    return;
  }
  send({
    type: 'create',
    id: sessionId,
    cmd: 'memda',
    args: [],
    cwd: cwd || undefined,
    agentType: 'memda',
    resumeMemda: true,
    chatSessionId: chatSessionId || undefined,
    label: String(label || '').replace(/^Resume:\s*/i, '').slice(0, 60),
    _skipProjectConfig: true,
  });
}

async function deleteSession(sessionId, projectEntry) {
  if (!confirm(`Delete session ${sessionId.slice(0, 8)}...? This cannot be undone.`)) return;
  const res = await fetch(`/api/session?id=${sessionId}&project=${encodeURIComponent(projectEntry)}&token=${state.token}`, { method: 'DELETE' });
  const data = await res.json();
  if (data.ok) {
    allRecentSessions = allRecentSessions.filter(s => s.sessionId !== sessionId);
    // If we were reviewing the deleted session, close the review panel
    if (state.reviewingSessionId === sessionId) {
      state.reviewingSessionId = null;
      const firstTab = state.tabOrder.find(t => t !== 'review' && state.sessions.has(t));
      if (firstTab) {
        activateTab(firstTab);
      } else {
        // No active tabs — clear review content and reset hash
        const panel = document.getElementById('review-panel');
        if (panel) panel.innerHTML = '';
        location.hash = '';
      }
    }
    // Always render local results immediately for instant feedback
    renderFilteredSessions();
    // Also re-trigger server search if active to refresh ranked/highlighted results
    const q = document.getElementById('recent-search').value.trim();
    if (q && _serverSearchActive) {
      performServerSearch(q);
    }
  }
}

async function reviewSession(sessionId, projectEntry, title, sessionData, opts) {
  // An unnormalizable row with no linked agent session is a shell (a hub row read from a box
  // that has not been migrated yet carries 'unknown'); a shell's history is its terminal
  // output, never a transcript — so that row gets the scrollback pane.
  const explicitAgentType = _clientNormalizeAgentType(sessionData?.agent || sessionData?.agentType)
    || ((sessionData?.agent || sessionData?.agentType) && !_sessionAgentSessionIds(sessionId, sessionData).length ? 'shell' : null);
  if (explicitAgentType && _clientAgentCaps(explicitAgentType).historySurface === 'terminal') return _reviewTerminalHistory(sessionId, projectEntry, title, sessionData, opts);
  if (explicitAgentType && !_clientAgentCaps(explicitAgentType).structuredTranscript) { toast('Transcript review is not available for this provider yet'); return; }
  if (!state.tabOrder.includes('review')) state.tabOrder.push('review');

  // Track which review is in flight so stale fetches are discarded
  const reviewRequestId = (state._reviewRequestCounter = (state._reviewRequestCounter || 0) + 1);
  state.reviewingSessionId = sessionId;
  // A stamped Recent row's
  // transcript lives on that box, so every review page request carries its machine (resolved by
  // _reviewMessagesUrl). '' for a hub/Local row, which keeps its URL byte-identical.
  state.reviewMachine = String(sessionData?.machine || '').trim();
  _cancelReviewCatchUp();

  // Persist for restore after CTM restart
  savePref('reviewing_session', sessionId);

  // Update URL hash for deep linking (review= for session review)
  if (!opts?.background) {
    history.replaceState(null, '', location.pathname + location.search + '#review=' + sessionId);
  }

  document.getElementById('review-title').textContent = title || sessionId.slice(0, 8);
  const _reviewMsgContainer = document.getElementById('review-messages');
  _reviewMsgContainer.textContent = '';
  delete _reviewMsgContainer.dataset.turnMode;
  delete _reviewMsgContainer.dataset.sessionId;
  _reviewMsgContainer.dataset.reviewState = 'loading';
  if (sessionData) sessionData.reviewCountVerified = false;
  const _loadingEl = document.createElement('div');
  _loadingEl.style.cssText = 'padding:40px;color:var(--fg-dim);text-align:center';
  _loadingEl.textContent = 'Loading session...';
  _reviewMsgContainer.appendChild(_loadingEl);

  // Render session info & actions — wrapped in try/catch to prevent aborting the fetch
  let reviewView = 'loading';
  try {
    if (sessionData) {
      document.getElementById('review-info').innerHTML = renderReviewInfo(sessionData); // escHtml output
      document.getElementById('review-actions').innerHTML = renderReviewActions(sessionData); // escHtml/escAttr output
    } else {
      document.getElementById('review-info').textContent = '';
      document.getElementById('review-actions').textContent = '';
    }
  } catch (infoErr) {
    console.error('[review] renderReviewInfo/Actions error:', infoErr.message, infoErr.stack);
    document.getElementById('review-info').textContent = '';
    document.getElementById('review-actions').textContent = '';
  }

  // Background mode: load content but don't activate the tab (used during restart restore)
  if (!opts?.background) {
    activateTab('review');
  }

  try {
    // Prefer the CTM session ID. The backend resolves every linked provider
    // session from agent_sessions and combines their messages.
    let fetchId = sessionId;
    // Back-compat for older rows where provisionalId was the CTM owner and
    // sessionId was the provider-native agent id.
    const byProv = allRecentSessions.find(x => x.provisionalId === sessionId);
    if (byProv) fetchId = byProv.sessionId;

    const rawData = await reliableJsonFetch(_reviewMessagesUrl(fetchId, projectEntry, { outline: true }), { timeoutMs: 30000 });

    // Discard stale result if another review was started while fetching
    if (state._reviewRequestCounter !== reviewRequestId) return;

    if (rawData.error) {
      const c = document.getElementById('review-messages');
      reviewView = 'error';
      renderPaneError(c, {
        title: 'Could not load session messages',
        detail: rawData.error,
        onRetry: () => reviewSession(sessionId, projectEntry, title, sessionData, { background: true }),
      });
      return;
    }

    // Handle both formats: legacy plain array or paginated {messages, ...}.
    const page = _normalizeReviewMessagePage(rawData);
    reviewView = _reviewPageView(page);
    if (window.CTM_REVIEW_EMPTY_NOT_TERMINAL === false && page.turns.length === 0) {
      reviewView = 'settled-empty';
    }
    refreshReviewInfoFromLoadedPage(sessionData, page);

    if (reviewView === 'provisional') {
      const c = document.getElementById('review-messages');
      const retry = () => reviewSession(sessionId, projectEntry, title, sessionData, { background: true });
      _renderReviewStatus(
        c,
        "Still importing this session's messages\u2026",
        retry,
        page.readiness?.reason === 'rows_behind' ? 'Waiting for the transcript importer to catch up.' : '',
      );
      _appendReviewFreshnessAdvisory(c, page);
      _scheduleReviewCatchUp({
        container: c,
        sessionId,
        projectEntry,
        title,
        sessionData,
        attempt: opts?.catchUpAttempt,
      });
      return;
    }

    if (reviewView === 'settled-empty') {
      _renderReviewStatus(
        document.getElementById('review-messages'),
        'No messages in this session.',
        () => reviewSession(sessionId, projectEntry, title, sessionData, { background: true }),
      );
      return;
    }

	    // The top-level unit is a prompt turn (contract v4 page of whole turns), built and rendered
	    // by the SAME MR.buildTurns / MR.createConversationTurn as the Conversation tab.
	    const container = document.getElementById('review-messages');
	    container.dataset.turnMode = 'review';
	    container.dataset.sessionId = sessionId;
	    container.dataset.fetchId = fetchId;
	    container.dataset.projectEntry = projectEntry || '';
	    container._reviewTurnList = [];
	    if (!container._reviewElidedWired) {
	      container._reviewElidedWired = true;
	      container.addEventListener('conversation-elided-expand', (event) => _expandReviewElided(container, event.detail || {}));
	    }
	    container.textContent = '';
	    _mountReviewTurns(container, page.turns, _reviewTurnCtx(sessionId, sessionData, page), false);
	    _updateReviewLoadOlderBar(container, fetchId, projectEntry, page);
	    _appendReviewFreshnessAdvisory(container, page);
	    toggleToolMsgs();
	    reviewPromptNavReset();
  } catch (e) {
    // Discard errors from superseded reviews
    if (state._reviewRequestCounter !== reviewRequestId) return;
    console.error('[review] load error:', e.message, e.stack);
    reviewView = 'error';
    const c = document.getElementById('review-messages');
    const timedOut = /abort|timed out/i.test(String(e.message || ''));
    renderPaneError(c, {
      title: timedOut ? 'Session message request timed out' : 'Could not load session messages',
      detail: e.message || 'The request failed.',
      onRetry: () => reviewSession(sessionId, projectEntry, title, sessionData, { background: true }),
    });
  } finally {
    _reviewExitEpilogue({ sessionId, reviewRequestId, view: reviewView });
  }
}

function closeSessionPalette() {
  const overlay = document.getElementById('session-command-palette');
  if (overlay) overlay.remove();
  _sessionPaletteOpen = false;
  _sessionPaletteIdx = 0;
  _sessionPaletteItems = [];
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Machine surfaces
//   Cards            new-session machine cards (agent-grid pattern) + per-machine path truth
//   Routing          box picker routing (every request carries ?machine=<id>) and the
//                    same-repo prefill — plain gitRemoteKey equality, never client-side
//                    normalization (the server normalizes both ends)
//   Settings         register / list / remove machines (loopback-only writable)
// No feature flag: with zero machines the card grids do not render and the modal is identical
// to its pre-hub self.
// ─────────────────────────────────────────────────────────────────────────────────────────────

// `''` is this machine — the default, and the only selection when the hub has no machines.
// `renderedAt` is the clock the last card render judged staleness against, so a re-render
// (a popover pick) cannot move the numbers under the user; `pickerMachine` is the row picked
// from the popover, kept for THIS modal session only.
// `localKeysState` is the three-state read of THIS Mac's project list: 'idle' (never asked),
// 'loading', 'ok' (the map is the truth) and 'failed'. A failure is never a latch — the next modal
// open retries — and it is never reported as "no checkout" (see nsMachineAfterProjectsLoaded).
const _nsMachineState = {
  machines: [], localRepoKeyPath: null, localKeysState: 'idle', localCwd: '',
  renderedAt: 0, pickerMachine: '',
};

function machineSelection() {
  const el = document.getElementById('ns-machine');
  return el ? String(el.value || '') : '';
}

function machineSelectionName() {
  const id = machineSelection();
  if (!id) return 'This Mac';
  const machine = _nsMachineState.machines.find(m => m && m.instanceId === id);
  return typeof CTMMachineLabel !== 'undefined' && CTMMachineLabel ? CTMMachineLabel.nameOf(machine || { instanceId: id }, CTMMachineLabel.ANOTHER) : ((machine && machine.displayName) || id);
}

// A box can be REACHABLE and still have a
// coding CLI that is signed out, so a create would open at a login prompt. The hub refuses that
// create on its own (lib/remote-machine-create.js → machine_agent_signed_out), so the card only
// has to SAY it: the box stays selectable because shell sessions still work there. `agents` is the
// hub's last-read verdict ({claude, codex, checkedAt}); a missing field, or any value that is not
// exactly 'signed_out' (signed_in / unknown), adds nothing — the view is then byte-identical to
// its earlier form.
// The labels themselves are the ONE shared copy, MACHINE_AGENT_LABELS in
// public/js/machine-pool-shared.js, which public/index.html loads before this file (the phone reads
// the same pair through public/m/index.html). A second declaration here would be a forbidden duplicate.
function machineSignedOutAgents(machine) {
  const agents = machine && machine.agents;
  if (!agents || typeof agents !== 'object') return [];
  return ['claude', 'codex']
    .filter((key) => agents[key] === 'signed_out')
    .map((key) => MACHINE_AGENT_LABELS[key]);
}

// Reachable is selectable; unknown/unhealthy render DISABLED carrying their reason;
// unreachable (and any state the hub may add later) is ABSENT from the grid.
function machineCardView(machine, now) {
  const health = String((machine && machine.health) || '').trim();
  if (MACHINE_CARD_STATES.indexOf(health) === -1) return null;
  const id = String((machine && machine.instanceId) || '');
  if (!id) return null;
  const name = typeof CTMMachineLabel !== 'undefined' && CTMMachineLabel ? CTMMachineLabel.nameOf(machine, CTMMachineLabel.ANOTHER) : (machine.displayName || id);
  const note = health === 'reachable'
    ? (machine.url || '')
    : health === 'unknown'
      ? 'Health unknown — the box is not answering probes'
      : health === 'restarting' ? 'is restarting — reconnecting' : 'Unhealthy — the box is up but its hub is degraded';
  const view = { id, name, health, sub: health === 'reachable' ? 'reachable' : note, disabled: health !== 'reachable', note };
  // Only a reachable box can name an agent — a disabled card keeps its single reason.
  if (health === 'reachable') {
    const signInNeeded = machineSignedOutAgents(machine);
    if (signInNeeded.length) view.signInNeeded = signInNeeded;
  }
  // The box's live numbers are the card's third line. A box the hub has never sampled adds
  // NOTHING (the field is absent, never ''), so today's two-line card stays byte-identical and the
  // existing "no new field at all" pin keeps holding.
  const load = machineLoadLine(machine, now);
  if (load) view.load = load;
  return view;
}

function _nsMachineCardNode(view) {
  const card = document.createElement('div');
  card.className = 'ns-agent-card ns-machine-card' + (view.disabled ? ' disabled' : '');
  card.dataset.value = view.id;
  card.dataset.health = view.health;
  card.style.setProperty('--ns-card-accent', view.disabled ? 'var(--warning, #e0af68)' : '#7aa2f7');
  // The card stays clickable and keeps its accent — only the sub line and the tooltip name
  // the signed-out agents. '' here (nothing signed out) reproduces the earlier strings exactly.
  const signIn = !view.disabled && Array.isArray(view.signInNeeded) && view.signInNeeded.length
    ? view.signInNeeded.join(', ')
    : '';
  // The tooltip points
  // at the Machines page, which signs in a box's coding agent through the hub's own proxy — the
  // box's local page ("open <url> → AI Providers → Coding Agents → Sign in") is not reachable from
  // a phone, and no longer the instruction on either surface.
  card.title = view.disabled
    ? view.name + ': ' + view.note
    : signIn
      ? 'Create this session on ' + view.name + ' — not signed in there: ' + signIn + ' (Sign in from the Machines page)'
      : 'Create this session on ' + view.name;
  const icon = document.createElement('div');
  icon.className = 'ns-card-icon';
  icon.style.background = view.disabled ? 'var(--warning, #e0af68)' : '#7aa2f7';
  icon.textContent = view.id ? '◈' : '⌘';
  const name = document.createElement('div');
  name.className = 'ns-card-name';
  name.textContent = view.name;
  const sub = document.createElement('div');
  sub.className = 'ns-card-sub';
  sub.textContent = view.disabled ? 'unavailable' : (signIn ? 'sign in: ' + signIn : 'ready');
  // Name/sub/load live in one wrapper, so the compact card is a CSS row change.
  const text = document.createElement('div');
  text.className = 'ns-card-text';
  card.appendChild(icon);
  card.appendChild(text);
  text.appendChild(name);
  text.appendChild(sub);
  // The load line is the card's THIRD line and only exists when the hub holds a sample.
  if (view.load) {
    const load = document.createElement('div');
    load.className = 'ns-card-load';
    load.textContent = view.load;
    text.appendChild(load);
  }
  if (!view.disabled) card.onclick = function() { _selectMachineCard(view.id); };
  return card;
}

// ── Machine picker ──
// While N = 1 + the visible (non-hidden) registry rows is at most MACHINE_PICKER_CARD_LIMIT the
// grid stays the one-click card row it has always been; above the limit it keeps This Mac + the top
// three and adds a fifth "All machines (N)…" card. That card opens the APG combobox that already
// ships as window.CtmModelPicker — one combobox, never a fifth copy.
//
// MACHINE_PICKER_CARD_LIMIT, MACHINE_STATS_STALE_MS, MACHINE_RECENT_MS and the presenters
// below (machinePickerOrder / machineSearchText / machineLoadLine / machineIsOffline /
// machineIsFavorite / machinePickerGroupRows / machineHealthLabel / machineLastSeenText) now live in
// the ONE shared copy, public/js/machine-pool-shared.js, which public/index.html loads before this
// file and public/m/index.html loads for the phone. This file keeps only the desktop grid/combobox.
// The sentinel this card's data-value carries. It is never '' — an empty value would make
// _selectMachineCard paint the "All machines" card as the selected machine.
const MACHINE_ALL_CARD_VALUE = '__all_machines__';
// The machine pool is a first-class page — nav target `machines`, hash `#machines`
// (js/app/machines-page.js). index.html's router rewrites the old `#setup&tab=machines` deep link
// onto it, so bookmarks keep working.
const MACHINE_MANAGE_HREF = '#machines';
const MACHINE_MANAGE_LABEL = 'Manage machines';
const MACHINE_MANAGE_ID = 'ns-machine-manage';

// The picker component, or null on a page that never loaded it (an older boot snapshot): the card
// row still renders, the "All machines" card just does nothing.
function _machinePickerComponent() {
  if (typeof window !== 'undefined' && window && window.CtmModelPicker) return window.CtmModelPicker;
  if (typeof CtmModelPicker !== 'undefined' && CtmModelPicker) return CtmModelPicker;
  return null;
}

// The machine a row picked this modal session, moved into the THIRD top card. Cleared by
// loadNewSessionMachines, so it can never outlive the modal it was chosen in.
function _machineTopCardOrder(order) {
  const forced = String(_nsMachineState.pickerMachine || '');
  if (!forced) return order;
  const chosen = order.find((m) => m.instanceId === forced);
  if (!chosen) return order;
  const rest = order.filter((m) => m.instanceId !== forced);
  const head = rest.slice(0, MACHINE_PICKER_CARD_LIMIT - 2);
  return head.concat([chosen], rest.slice(MACHINE_PICKER_CARD_LIMIT - 2));
}

// The top three cards, in order, skipping any row that produces no card at all (an unreachable
// box stays out of the row but keeps its place in the popover's Offline group).
function _nsMachineTopViews(order, now) {
  const views = [];
  for (const machine of _machineTopCardOrder(order)) {
    if (views.length >= MACHINE_PICKER_CARD_LIMIT - 1) break;
    const view = machineCardView(machine, now);
    if (view) views.push(view);
  }
  return views;
}

// Picker groups. Favorites and Recent are filtered views of All (a box may legitimately appear in two
// groups); Offline carries the rows kept out of the card row, disabled with the reason a
// "where is my machine" search is looking for. The group SET is the shared
// machinePickerGroupRows (public/js/machine-pool-shared.js), so the phone's sheet lists the same
// groups in the same order; this function only turns each row into a CtmModelPicker row.
function _machinePickerGroups(now) {
  const groups = machinePickerGroupRows(_nsMachineState.machines, now)
    .map((group) => ({
      id: group.id,
      label: group.label,
      rows: group.rows.map((machine) => _machinePickerRow(machine, group.id, now)),
    }));
  return {
    groups,
    emptyMessage: 'No machines yet',
    noMatchMessage: 'No machine matches that search',
  };
}

function _machinePickerRow(machine, groupId, now) {
  const load = machineLoadLine(machine, now);
  const row = {
    // Group-scoped key: the same box may be listed in two groups, and only the option with this key
    // is ever marked selected.
    key: groupId + ':' + machine.instanceId, /* machine-id-ok: group-scoped option key, machine-readable, never rendered as a label */
    label: machine.displayName || machine.hostname || machine.url || machine.instanceId,
    sublabel: load,
    search: machineSearchText(machine),
    current: String(machine.instanceId) === machineSelection(),
    data: { instanceId: machine.instanceId },
  };
  if (machineIsOffline(machine)) {
    row.disabled = { reason: machineLastSeenText(machine) };
    row.badges = [{ text: 'offline', tone: 'warn' }];
  }
  return row;
}

function _machinePickerDetail(row, now) {
  const pane = document.createElement('div');
  const machine = row && row.data
    ? _nsMachineState.machines.find((m) => m && m.instanceId === row.data.instanceId)
    : null;
  if (!machine) {
    pane.className = 'memda-model-config-provider';
    pane.textContent = 'Pick a machine to see where the session will run.';
    return pane;
  }
  const eyebrow = document.createElement('div');
  eyebrow.className = 'memda-model-config-eyebrow';
  eyebrow.textContent = 'Machine';
  const title = document.createElement('div');
  title.className = 'memda-model-config-title';
  title.textContent = machine.displayName || machine.hostname || machine.url || machine.instanceId;
  const meta = document.createElement('div');
  meta.className = 'memda-model-config-provider';
  meta.textContent = [
    machineHealthLabel(machine),
    machineLastSeenText(machine),
    machineLoadLine(machine, now),
    [machine.os, machine.arch].filter(Boolean).join('/'),
    machine.url,
  ].filter(Boolean).join(' · ');
  pane.appendChild(eyebrow);
  pane.appendChild(title);
  pane.appendChild(meta);
  return pane;
}

// Choosing a row makes it the selected card for this modal session and goes through
// _selectMachineCard, so the per-machine path truth is re-keyed exactly as a card click does.
function _machinePickerChoose(row) {
  const id = row && row.data ? String(row.data.instanceId || '') : '';
  const machine = id ? _nsMachineState.machines.find((m) => m && m.instanceId === id) : null;
  if (!machine || machineIsOffline(machine)) return false;
  _nsMachineState.pickerMachine = id;
  renderNewSessionMachineCards(_nsMachineState.machines, _nsMachineState.renderedAt);
  _selectMachineCard(id);
  return true;
}

// The "All machines (N)…" card. It is a real button (role=button + tabindex + aria-haspopup), so
// the APG keyboard contract holds: Enter/Space opens the popover and focus lands back here on close.
function _nsMachineAllCardNode(count) {
  const card = document.createElement('div');
  card.className = 'ns-agent-card ns-machine-card ns-machine-all';
  card.dataset.value = MACHINE_ALL_CARD_VALUE;
  card.setAttribute('role', 'button');
  card.setAttribute('tabindex', '0');
  card.setAttribute('aria-haspopup', 'dialog');
  card.title = 'Show all ' + count + ' machines';
  const icon = document.createElement('div');
  icon.className = 'ns-card-icon';
  icon.style.background = '#7aa2f7';
  icon.textContent = '⋯';
  const name = document.createElement('div');
  name.className = 'ns-card-name';
  name.textContent = 'All machines (' + count + ')…';
  card.appendChild(icon);
  card.appendChild(name);
  card.onclick = function() { openAllMachinesPicker(card); };
  card.addEventListener('keydown', function(event) {
    const key = String((event && event.key) || '');
    if (key !== 'Enter' && key !== ' ' && key !== 'Spacebar') return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    openAllMachinesPicker(card);
  });
  return card;
}

// The popover's anchor, re-resolved because choosing a row re-renders the grid (the node we opened
// from is detached) and focus must land on the live card (APG).
function _nsMachineAllCardAnchor() {
  const grid = document.getElementById('ns-machine-grid');
  if (!grid || typeof grid.querySelectorAll !== 'function') return null;
  const cards = grid.querySelectorAll('.ns-machine-all');
  return cards && cards.length ? cards[0] : null;
}

function openAllMachinesPicker(anchor, now) {
  const picker = _machinePickerComponent();
  if (!picker || typeof picker.open !== 'function') return null;
  const at = Number(now == null ? Date.now() : now);
  return picker.open({
    anchor: anchor,
    title: 'Choose machine',
    tabs: [{
      id: 'machines',
      label: 'Machines',
      searchPlaceholder: 'Search machines',
      loadRows: function() { return Promise.resolve(_machinePickerGroups(at)); },
      detail: function(row) { return _machinePickerDetail(row, at); },
      actions: [{ id: 'choose', label: 'Choose this machine', primary: true, disabled: (row) => !row || !!row.disabled }],
      onApply: function(row) {
        // An offline row can never be committed: the hub would have nowhere to put the session.
        if (!_machinePickerChoose(row)) return Promise.resolve({ ok: false, message: 'That machine cannot be selected.' });
        return Promise.resolve({ ok: true });
      },
    }],
    onClose: function(reason) {
      // APG: focus returns to the "All machines" card. CtmModelPicker focuses the anchor it was
      // given, but a pick has re-rendered the grid, so re-resolve the live card and fall back to it.
      if (reason === 'replaced') return;
      const back = _nsMachineAllCardAnchor() || anchor;
      if (back && typeof back.focus === 'function') back.focus();
    },
  });
}

// The "Manage machines" link under the grid. There is no slot in index.html for it (that
// file is owned elsewhere), so it is created once and mounted as the grid's next sibling — the modal is its
// parent, and no markup change is needed to place it.
function _nsMachineManageLink() {
  let link = document.getElementById(MACHINE_MANAGE_ID);
  if (!link) {
    link = document.createElement('a');
    link.id = MACHINE_MANAGE_ID;
    link.className = 'ns-machine-manage';
    link.href = MACHINE_MANAGE_HREF;
    link.textContent = MACHINE_MANAGE_LABEL;
    link.title = 'Open the Machines page';
  }
  return link;
}

function _nsMachineMountManageLink(grid) {
  const link = _nsMachineManageLink();
  const parent = grid && grid.parentNode;
  // Nothing to mount into (a bare DOM stub, or a detached grid): the caller still gets the node so
  // it can flip its visibility.
  if (!link || !parent || typeof parent.insertBefore !== 'function') return link;
  if (link.parentNode !== parent) parent.insertBefore(link, grid.nextSibling || null);
  return link;
}

function _nsMachineShowManageLink(link, on) {
  if (link && link.style) link.style.display = on ? '' : 'none';
}

// With nothing renderable the block is removed from the DOM entirely (no grid, no
// hidden input value), which is what keeps the zero-machine modal pixel-identical to today.
// Above MACHINE_PICKER_CARD_LIMIT the grid keeps This Mac + the top three and adds the
// "All machines (N)…" card, which is the only way to reach a box that never renders a card.
// The disclosure toggle, the inline filter and the grid content they repaint live in
// public/js/new-session-machine-section.js — this file keeps only the two calls below.
function renderNewSessionMachineCards(machines, now) {
  const grid = document.getElementById('ns-machine-grid');
  const hint = document.getElementById('ns-machine-hint');
  const hidden = document.getElementById('ns-machine');
  if (!grid || !hidden || !nsMachineSectionPresent()) return false;
  const at = Number(now == null ? Date.now() : now);
  _nsMachineState.machines = (Array.isArray(machines) ? machines : []).filter(m => m && m.instanceId);
  _nsMachineState.renderedAt = at;
  const visible = _nsMachineState.machines.filter(m => !m.hidden);
  // Registry order, filtered to the rows that render — today's grid, unchanged.
  const views = visible.map(m => machineCardView(m, at)).filter(Boolean);
  const manage = _nsMachineMountManageLink(grid);
  if (!views.length) {
    grid.textContent = '';
    grid.style.display = 'none';
    nsMachineSectionHide();
    hidden.value = '';
    _nsMachineShowManageLink(manage, false);
    if (hint) { hint.textContent = ''; hint.style.display = 'none'; }
    return false;
  }
  grid.style.display = '';
  grid.textContent = '';
  // nsMachineSectionRender runs nsMachineSectionSync, which owns the display of the
  // grid, the hint, the filter AND this link — so re-rendering while collapsed cannot resurrect any
  // of them. Writing the link's display here would put it back after that sync had hidden it.
  nsMachineSectionRender(grid, at, views.length);
  hidden.value = '';
  _selectMachineCard('');
  _nsMachineSetHint('');
  return true;
}

function _nsMachineSetHint(text, warn) {
  const hint = document.getElementById('ns-machine-hint');
  if (!hint) return;
  hint.textContent = String(text || '');
  hint.style.display = text ? '' : 'none';
  hint.classList.toggle('warn', !!warn);
}

function _selectMachineCard(value) {
  const hidden = document.getElementById('ns-machine');
  const next = String(value || '');
  const previous = hidden ? String(hidden.value || '') : '';
  if (hidden) hidden.value = next;
  const grid = document.getElementById('ns-machine-grid');
  if (grid) {
    grid.querySelectorAll('.ns-machine-card').forEach(function(card) {
      card.classList.toggle('selected', String(card.dataset.value || '') === next);
    });
  }
  _nsMachineSetHint(next ? 'Sessions will spawn on ' + machineSelectionName() + ' — pick a folder on that box.' : '');
  nsMachineSectionSync(); // a pick while collapsed refreshes the toggle's "Machine: <name>" text
  // The agent grid's dsh card depends on the picked machine's own agent presence.
  if (window.NewSessionAgentGrid && typeof window.NewSessionAgentGrid.refresh === 'function') window.NewSessionAgentGrid.refresh();
  // Host-path truth belongs to exactly one machine. Re-run the picker reset on every
  // change — it rebinds the host probe (which now carries ?machine=) and forgets the previous
  // machine's project list — so a box answer can never land on a local path field.
  if (previous !== next && typeof _nsPathReset === 'function') {
    // The same-repo prefill matches THIS project (the local cwd the user had when they picked
    // the box), never just any repo both machines happen to share.
    const cwdInput = document.getElementById('ns-cwd');
    if (!previous) _nsMachineState.localCwd = cwdInput ? String(cwdInput.value || '').trim() : '';
    if (typeof _nsPathPickerState !== 'undefined') {
      _nsPathPickerState.machine = next;
      _nsPathPickerState.projectsLoaded = false;
      _nsPathPickerState.projectsError = false;
      _nsPathPickerState.projects = [];
    }
    // A new epoch first — new request identities, projectsLoading cleared, so
    // this machine's /api/projects read is never skipped behind the previous one.
    if (typeof nsMachineFoldersReset === 'function') nsMachineFoldersReset(next);
    _nsPathReset(next ? '' : (typeof getLastSessionCwd === 'function' ? getLastSessionCwd() : ''));
    if (typeof _maybeRecommendWorktreeForNewSession === 'function') _maybeRecommendWorktreeForNewSession(true); // re-gate for the newly picked machine
  }
  return next;
}

// The ?machine= fragment the picker routes carry. '' produces nothing, so every local
// request keeps its exact current URL.
function machineQueryParam() {
  const id = machineSelection();
  return id ? '&machine=' + encodeURIComponent(id) : '';
}

// The header form of the same routing, for POSTs that already own their query string
// (/api/path-status). A local selection adds nothing (routing is by query/header ONLY,
// so no request body ever carries the machine).
function machineScopedHeaders(baseHeaders) {
  const headers = Object.assign({}, baseHeaders || {});
  const id = machineSelection();
  if (id) headers['X-CTM-Machine'] = id;
  return headers;
}

// Local gitRemoteKey -> path, so the same-repo prefill is a plain key equality against the
// box's own /api/projects rows. Normalization stays server-side.
//
// The read is THREE-state, not a latch. Only 'loading'/'ok' short-circuit — 'idle' and
// 'failed' both retry, so one timed-out /api/projects (a hub read that stalls) cannot leave the map
// null for the page's lifetime and make the picker claim a checkout is missing.
function loadLocalRepoKeys() {
  const keysState = _nsMachineState.localKeysState;
  if (keysState === 'loading' || keysState === 'ok') return;
  _nsMachineState.localKeysState = 'loading';
  const token = (typeof state !== 'undefined' && state.token) || '';
  fetch('/api/projects?token=' + encodeURIComponent(token))
    .then(function(r) { return r.ok ? r.json() : null; })
    .then(function(rows) {
      if (!Array.isArray(rows)) {
        // A non-OK answer is a failed read, never an empty project list.
        _nsMachineState.localKeysState = 'failed';
        return;
      }
      const map = Object.create(null);
      rows.forEach(function(row) {
        if (row && row.path && row.gitRemoteKey) map[String(row.gitRemoteKey)] = row.path;
      });
      _nsMachineState.localRepoKeyPath = map;
      _nsMachineState.localKeysState = 'ok';
    })
    .catch(function() {
      // expected: without the local key list the picker browses — and the next open retries.
      _nsMachineState.localKeysState = 'failed';
    })
    .then(_nsMachineRecheckAfterLocalKeys);
}

// The box's rows may have arrived while this Mac's list was still loading; judge them now.
function _nsMachineRecheckAfterLocalKeys() {
  if (!machineSelection() || typeof _nsPathPickerState === 'undefined') return;
  if (_nsPathPickerState.projectsLoaded || _nsPathPickerState.projectsError) nsMachineAfterProjectsLoaded(_nsPathPickerState);
}

// A late prefill writes #ns-cwd only while the field is untouched ('' or our own prefill).
function _nsMachinePrefillField(input, pickerState, path) {
  if (!input || (input.value && input.value !== (pickerState && pickerState.prefillCwd))) return;
  input.value = path;
  if (pickerState) { pickerState.prefillCwd = path; pickerState.autoActivePath = path; }
  if (typeof _maybeRecommendWorktreeForNewSession === 'function') _maybeRecommendWorktreeForNewSession(true); // a prefill writes .value with no input event
}

// The three-state hint. `ok` + no equal key is today's "No checkout…" copy; `ok` + a match is
// today's prefill. Anything else (this Mac's list unread, or the box's own read failed) is UNKNOWN,
// never "no checkout" — the box may well carry the checkout and the user must still be able to pick.
function nsMachineAfterProjectsLoaded(pickerState) {
  const machine = machineSelection();
  if (!machine) return false;
  const input = document.getElementById('ns-cwd');
  if (!input) return false;
  // Still reading this Mac's list: say nothing final yet — the read's completion re-runs this check.
  // (A failed BOX read is already final, whatever this Mac's read is doing.)
  if (!(pickerState && pickerState.projectsError)
    && (_nsMachineState.localKeysState === 'loading' || _nsMachineState.localKeysState === 'idle')) {
    _nsMachineSetHint('Checking project lists…');
    return false;
  }
  if (_nsMachineState.localKeysState !== 'ok' || !!(pickerState && pickerState.projectsError)) {
    _nsMachineSetHint("Couldn't read the project lists right now — pick the folder on " + machineSelectionName() + '.', true);
    return false;
  }
  const rows = (pickerState && Array.isArray(pickerState.projects)) ? pickerState.projects : [];
  const localKey = localProjectKeyFor(_nsMachineState.localCwd, _nsMachineState.localRepoKeyPath);
  const match = localKey ? rows.find(function(row) {
    return row && row.path && String(row.gitRemoteKey || '') === localKey;
  }) : null;
  if (!match) {
    // No same-repo checkout — the folder last used on the box is the next default.
    const def = typeof nsMachineDefaultFolder === 'function' ? nsMachineDefaultFolder(localKey, rows) : null;
    if (def === null) { _nsMachineSetHint('Checking project lists…'); return false; } // the box read re-runs this
    if (!def.path) {
      _nsMachineSetHint('No checkout on ' + machineSelectionName() + " carries this project's git remote — browse to a folder on that box.", true);
      return false;
    }
    _nsMachinePrefillField(input, pickerState, def.path);
    _nsMachineSetHint(machineDefaultFolderHint(def, machineSelectionName(), localKey));
  } else {
    _nsMachinePrefillField(input, pickerState, match.path);
    _nsMachineSetHint('Same repository found on ' + machineSelectionName() + '.');
  }
  if (typeof _nsPathRenderSuggestions === 'function') _nsPathRenderSuggestions();
  if (typeof _nsPathUpdateValidation === 'function') _nsPathUpdateValidation();
  return true;
}

// Client half: a 502 whose body carries `box_updating` is not a broken box — it is
// the box restarting onto `to`. Naming the sha (its first 12 chars) turns "worktree error" into an
// instruction. '' when the body carries no update, so the caller keeps its own copy.
function machineUpdatingToastText(boxUpdating) {
  const to = String((boxUpdating && boxUpdating.to) || '');
  if (!to) return '';
  return machineSelectionName() + ' is restarting to apply update ' + to.slice(0, 12) + ' — try again in a minute.';
}

// Opened with the modal, so the machine list is fresh every time. A hub-less (older) server
// answers 404 and the modal stays exactly as it was.
function loadNewSessionMachines() {
  // A fresh modal starts from the plain top three — the popover pick belongs to the session it
  // was made in, never to the next one.
  _nsMachineState.pickerMachine = '';
  renderNewSessionMachineCards([]);
  const token = (typeof state !== 'undefined' && state.token) || '';
  fetch('/api/machines?token=' + encodeURIComponent(token))
    .then(function(r) { return r.ok ? r.json() : null; })
    .then(function(data) {
      const shown = renderNewSessionMachineCards(data && data.machines);
      if (shown) loadLocalRepoKeys();
    })
    .catch(function() { /* expected: no /api/machines on this server — nothing to render */ });
}

// Machine health / last-seen labels — the ONE copy lives in public/js/machine-pool-shared.js
// (machineHealthLabel / machineLastSeenText), loaded by public/index.html before this file and by
// public/m/index.html for the phone; the picker cards, the machines page and the
// phone page all read that copy.

// ── Resume-blocked open-on-machine (client half): "Open on <machine>" on the card ────────────────────────
// A resume-blocked wire that is parked on another machine MAY carry `openOnMachine`; the action
// sends this session's normal resume, which the server routes to that machine. Absent the field the
// card's actions are untouched. The button is appended to the card runtime-20 painted (never a
// second renderer) and is idempotent across repaints.
// Called by runtime-20's resume-blocked painter on EVERY paint (first paint and remount both rebuild
// the actions row from s._resumeBlockedMsg), so the button can never be lost to a repaint.
function resumeBlockedOpenOnMachineAction(msg, actions, s) {
  const target = msg && msg.openOnMachine;
  if (!target || !target.instanceId || !actions || !s) return false;
  const previous = actions.querySelector('.machine-open-action');
  if (previous) previous.remove();
  const name = typeof CTMMachineLabel !== 'undefined' && CTMMachineLabel ? CTMMachineLabel.nameOf(target, CTMMachineLabel.ANOTHER) : target.displayName;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'snapshot-loading-btn machine-open-action';
  btn.textContent = 'Open on ' + name;
  btn.title = 'Resume this session on ' + name;
  btn.onclick = function() {
    if (typeof _retryBlockedResume !== 'function') return;
    btn.textContent = 'Opening on ' + name + '…';
    _retryBlockedResume(s);
  };
  actions.appendChild(btn);
  return true;
}

// ── Chip click opens the Machines page ────────────────────────────
// The machine chip is a CONTROL, not decoration: clicking a `.machine-chip` (the sidebar row or the
// tab chrome) opens the Machines page with that machine's card scrolled into view and briefly
// highlighted. The handler is registered in the CAPTURE phase and stops propagation, so the row it
// sits in never also activates its session (the row's own click would switch tabs).
function machineChipMachineId(chip) {
  if (!chip) return '';
  const dataset = chip.dataset || {};
  return String(dataset.machineId || dataset.machineName || '').trim();
}

/** Open the Machines page at one machine. navTo routes through showMachinesPanel's reveal hook. */
function machineChipOpen(machineId, machineName) {
  const id = String(machineId || '');
  const name = String(machineName || '');
  if (typeof navTo === 'function') {
    navTo('machines', { revealMachine: id, revealMachineName: name });
    return true;
  }
  // No navTo (a unit slice): the reveal itself is machines-page.js's single implementation.
  return typeof machinesPageRevealCard === 'function' ? machinesPageRevealCard(id, name) : false;
}

/** Capture-phase delegated click: the chip wins, the row's own activation never runs. */
function machineChipClick(event) {
  if (!event) return false;
  const target = event.target;
  const chip = target && typeof target.closest === 'function' ? target.closest('.machine-chip') : null;
  if (!chip || (chip.dataset || {}).machineSelf) return false; // the self chip has no card; the row keeps the click
  if (typeof event.stopPropagation === 'function') event.stopPropagation();
  if (typeof event.preventDefault === 'function') event.preventDefault();
  const dataset = chip.dataset || {};
  return machineChipOpen(machineChipMachineId(chip), String(dataset.machineName || ''));
}

function bindMachineChipClickThrough(doc) {
  const target = doc || (typeof document !== 'undefined' ? document : null);
  if (!target || typeof target.addEventListener !== 'function') return false;
  target.addEventListener('click', machineChipClick, true);
  return true;
}

bindMachineChipClickThrough();
