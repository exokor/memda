'use strict';

// The ONE client-side renderer of a session's title. Every desktop surface (tab,
// active row, worker row, Recent, search, review, standup) and — with the same body inside
// public/m/session-row.js — every phone surface reads a payload's `titleView` through here and
// never re-derives the precedence order. `rank <= 20` is an AI/default name: with "show titles" off the
// first human message (`fallback`, computed server-side) is shown instead. `grouped` renders `base` —
// the stored title with a program lane's prefix stripped once.
const TITLE_SOURCE_LABEL = {
  user: 'Named by you',
  program: 'Named by the program',
  provider_title: 'Named by the agent',
  ai_title: 'AI title',
  default: 'Default name',
  '': 'Untitled',
};

function titleViewText(view, { showTitles = true, grouped = false } = {}) {
  if (!view) return '';
  const shown = grouped ? view.base : view.text;
  if (!showTitles && view.rank <= 20 && view.fallback) return view.fallback;
  return shown || view.fallback || '';
}

// An old payload — the phone's cache, or an older server — carries no
// `titleView`. Build one HERE, in this one desktop place, from the legacy fields; no other client code
// reads title/aiTitle/displayTitle/userRenamed for display. The origin guards keep a first message the
// server's own predicate (lib/.../message-origin.js) rates `session` out of the display, exactly as
// public/index.html's sessionDisplayText did before this change.
const TITLE_TIER_RANK = { user: 50, program: 40, provider_title: 30, ai_title: 20, default: 10 };
function legacyTitleView(s) {
  if (!s) return null;
  const clean = (text) => (typeof _cleanFirstMessage === 'function' ? _cleanFirstMessage(text) : String(text == null ? '' : text).trim());
  const first = clean((typeof isOwnerPrompt === 'function' && !isOwnerPrompt({ role: 'user', text: s.firstMessage || '' })) ? '' : s.firstMessage);
  const display = clean((typeof isOwnerPrompt === 'function' && !isOwnerPrompt({ role: 'user', text: s.displayTitle || '' })) ? '' : s.displayTitle);
  const ai = clean((typeof isOwnerPrompt === 'function' && !isOwnerPrompt({ role: 'user', text: s.aiTitle || '' })) ? '' : s.aiTitle);
  const title = String(s.title == null ? '' : s.title).trim();
  const source = s.titleSource || s.title_source || (s.userRenamed ? 'user' : (ai ? 'ai_title' : 'default'));
  const rank = TITLE_TIER_RANK[source] != null ? TITLE_TIER_RANK[source] : 0;
  const base = s.userRenamed ? (title || display || ai || first) : ((display && display !== first) ? display : (ai || display || first));
  return { text: base, base, prefix: '', source, rank, fallback: first };
}

function _deliveryBlockedActionNames(attention, labels) {
  const requestId = String(attention.requestId || '');
  return attention.actionable === true && requestId
    ? (Object.prototype.hasOwnProperty.call(attention, 'actions')
      ? (Array.isArray(attention.actions) ? attention.actions : [])
      : ['approve_now', 'retry', 'pause_auto'])
      .filter(actionName => typeof actionName === 'string'
        && Object.prototype.hasOwnProperty.call(labels, actionName))
    : [];
}

function isSessionPromptDropdownEnabled() {
  return CTM_SESSION_PROMPT_DROPDOWN_ENABLED === true ||
    (typeof window !== 'undefined' && window.CTM_ENABLE_SESSION_PROMPT_DROPDOWN === true);
}

function getSessionSnapshotScrollbackRows(id) {
  const map = state.sessionScrollbackRows && typeof state.sessionScrollbackRows === 'object'
    ? state.sessionScrollbackRows
    : {};
  return Object.prototype.hasOwnProperty.call(map, id)
    ? normalizeSnapshotScrollbackRows(map[id])
    : DEFAULT_SNAPSHOT_SCROLLBACK_ROWS;
}

function _isSessionInputLocked(s) {
  const ownership = s && s._terminalInputOwnership;
  return !!ownership && ownership.rawTerminalInputEnabled !== true;
}

function isUserEditableFocusElement(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  if (isTerminalFocusElement(el)) return false;

  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    return !['button', 'checkbox', 'hidden', 'image', 'radio', 'reset', 'submit'].includes(type);
  }
  if (el.isContentEditable) return true;
  if (el.closest) {
    return !!el.closest('[contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"], .ProseMirror, .cm-editor');
  }
  return false;
}

// A deferred focus (rAF/timer) yields when, since it was scheduled, the user moved focus to an
// editable element: the later, explicit focus wins over the earlier, automatic one.
function deferredFocusYields(activeWhenScheduled) {
  const active = document.activeElement;
  return active !== activeWhenScheduled && isUserEditableFocusElement(active);
}

function _isHotRealtimeSession(id, visible) {
  if (!id || !state.sessions.has(id) || visible?.has?.(id)) return false;
  const s = state.sessions.get(id);
  if (!s || s.meta?.type === 'memda' || !s.term || s.needsTerminal || s.needsAttach || s._exited) return false;
  return Array.isArray(state.terminalHotOrder) && state.terminalHotOrder.includes(id);
}

function _isSessionStreaming(s) {
  if (!s) return false;
  if (s._working) return true;
  if (_claudeTuiResizeHoldActive(s)) return true;
  if (_codexNativeComposerLayoutHoldActive(s)) return true;
  return false;
}

function _isAgentTuiSession(s) {
  const t = _clientAgentTypeForSession(s);
  return t !== 'shell' && t !== 'memda';
}

function isSessionsOverviewActive() {
  return state.activeTab === SESSIONS_OVERVIEW_TAB_ID || standupIsVisible();
}

function _projectSessionLifecycle(s, lifecycle, detail) {
  const id = _resumeClientSessionId(s);
  if (id) _presentationStore.updateSessionPresentation(id, { lifecycle, detail: detail || null });
}

// The reason words the server's typed
// wake refusal uses (lib/ws/lifecycle.js WAKE_BLOCKER_LABELS), kept identical here so the parked
// card and the refusal sentence name the same thing.
const PARK_BLOCKER_LABELS = {
  'not-parkable-class': 'workers',
  'active-tab': 'open in a browser',
  'running': 'working',
  'background-shell': 'running a background task',
  'idle-threshold': 'recently active',
  'pinned': 'pinned',
};

function _parkedBlockedDetail(options) {
  const liveCount = Number(options.liveCount);
  const maxLiveSessions = Number(options.maxLiveSessions);
  if (!Number.isFinite(liveCount) || !Number.isFinite(maxLiveSessions)) {
    return 'CTM reached its live session limit. Park another session, then resume this one.';
  }
  const top3 = (Array.isArray(options.blockers) ? options.blockers : [])
    .slice(0, 3)
    .map(b => `${b.count} ${PARK_BLOCKER_LABELS[b.reason] || b.reason}`)
    .join(', ');
  return `CTM is at its live-session limit (${liveCount}/${maxLiveSessions}). ${top3 ? top3 + '. ' : ''}Park another session, then resume this one.`;
}

// The machine's own label through the one browser policy (public/js/core/machine-owner-label.js,
// loaded first by both shells); the fixed fallback word for a peer with no name — never an id. Guarded so a
// node consumer that did not load that global still runs.
function _parkedMachineLabel(s) {
  const meta = (s && s.meta) || {};
  const lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
  if (lib) return lib.nameOf(meta, lib.ANOTHER);
  return String(meta.machineName || meta.machine_name || '').trim() || 'another machine';
}

function _projectSessionParked(s, options) {
  options = options || {};
  const idleMin = Math.max(0, Number(options.idleMin) || 0);
  const blocked = options.blocked === true;
  // A refused Resume whose reply carried a
  // reason keeps that reason (and "Try again") on the parked card instead of the generic pause copy.
  // `failed` rides the lifecycle entry so the card's memo key sees the failure, not just its text.
  const failed = options.failed === true && typeof options.failureDetail === 'string' && options.failureDetail.length > 0;
  const reason = String(options.reason || s.meta?.parkReason || s.meta?.park_reason || '');
  // A box the hub
  // still measures as good/fair/poor is WORKING -- its rows get the link chip, never "Session parked".
  // Only a down box keeps the card. The tier comes from the ONE per-machine store
  // (public/js/terminal/relay-link-state.js); with no tier (a hub with CTM_LINK_QUALITY_ADAPT=0, or no
  // frame yet) the card is exactly today's. A failed or cap-blocked Resume keeps its card: that
  // sentence is about the resume, not the link. (Inline, not a helper: page tests slice this function.)
  if (reason === 'remote-mirror' && !failed && !blocked) {
    const linkApi = typeof window !== 'undefined' && window ? window.CTMRelayLinkState : null;
    const q = linkApi && typeof linkApi.tierForSession === 'function' ? linkApi.tierForSession(s) : null;
    const tier = q && q.tier ? q.tier : '';
    if (tier && tier !== 'down') {
      if (typeof _clearSessionLifecycle === 'function') _clearSessionLifecycle(s, 'park');
      return;
    }
  }
  const detail = failed
    ? 'Resume failed — ' + options.failureDetail + ' Try again, or check the machine.'
    : blocked
      ? _parkedBlockedDetail(options)
      : reason === 'idle' || reason === 'freeze-expired'
        ? `${idleMin ? 'Paused after ' + idleMin + ' minutes of inactivity. ' : 'Paused after inactivity. '}Your conversation and working directory are preserved.`
        : reason === 'cap' || reason === 'prewarm-cap' || reason === 'interactive-preempt'
          ? 'Paused to keep the live-session limit available. Your conversation and working directory are preserved.'
          // A box-owned session the hub cannot reach shows its last known state; the box
          // still owns (and may still be running) it.
          // The hub also serves these mirror rows while a registered
          // box's health is `unknown` (reconnecting) or `restarting` (lib/remote-machine-catalog.js),
          // so "not reachable" is only the truth for `unreachable` — every other value means
          // the connection is still coming back, and the card says so instead of inviting a restart.
          : reason === 'remote-mirror'
            ? (s.meta?.machineHealth === 'unreachable'
              ? `Runs on ${_parkedMachineLabel(s)}, which is not reachable right now. This is its last known state; it updates when that machine is back.`
              : `Runs on ${_parkedMachineLabel(s)}. Reconnecting to it now — this updates by itself when the connection is back.`)
            : 'Paused to relieve system memory pressure. Your conversation and working directory are preserved.';
  _projectSessionLifecycle(s, 'parked', { title: 'Session parked', detail, blocked, ...(failed ? { failed: true } : {}) });
}

// The span of the one session chip that holds the lead label.
function _chipLeadHost(chip) {
  return (chip && chip.querySelector && chip.querySelector('.model-chip-lead')) || chip;
}

function _findSessionModelChip(s, sessionId) {
  if (!s) return null;
  var chip = s.container && s.container.querySelector('.model-switch-chip');
  if (chip) return chip;
  // The session id lives on s._id (the Map key), not s.id.
  var id = sessionId || s._id || s.id || s.sessionId;
  if (!id) return null;
  var sel = (window.CSS && CSS.escape) ? CSS.escape(id) : id;
  return document.querySelector('.model-switch-chip[data-session-id="' + sel + '"]');
}

function findRecentSessionByAnyId(id, source) {
  const rows = Array.isArray(source) ? source : allRecentSessions;
  return (rows || []).find(row => recentSessionHasId(row, id));
}

function normalizeLiveSessionStatus(status) {
  if (typeof SessionStatusPrecedence !== 'undefined' && SessionStatusPrecedence.normalizeLiveSessionStatus) {
    return SessionStatusPrecedence.normalizeLiveSessionStatus(status);
  }
  const text = String(status || '').toLowerCase();
  if (!text) return '';
  if (text === 'busy' || text === 'active' || text === 'thinking') return 'running';
  if (text === 'restoring' || text === 'resuming' || text === 'restore-starting' || text === 'restore_starting' || text === 'restarting') return 'resuming';
  if (text === 'waiting_input' || text === 'waiting-for-input') return 'waiting';
  if (['running', 'resuming', 'waiting', 'idle', 'exited', 'unknown', 'stalled'].includes(text)) return text;
  return '';
}

function _isClientCodexSession(s) {
  return _clientAgentTypeForSession(s) === 'codex';
}

function _isClientClaudeSession(s) {
  return _clientAgentTypeForSession(s) === 'claude';
}

// ---- The status verdict row -----------------------------------
// The server owns the verdict. The client stores the last row it received per session and
// renders it (SessionPhase.renderFromRow); it derives nothing from PTY bytes, keystrokes,
// holds or timers. `w` is a session-activity heartbeat frame or a sessions-list row.
const SENDING_PILL_MS = 3000;
// When Enter-with-text was sent, per session object (no session field). Expiry is armed as a one-shot 3 s timer in
// markSessionSending (the 3 s sweep alone could show it for ~6 s) and is also a timestamp
// getSessionStatus re-checks on every refresh.
const _sendingAtBySession = new WeakMap();
const _sendingTimerBySession = new WeakMap();

function _clearSessionSending(s) {
  _sendingAtBySession.delete(s);
  const timer = _sendingTimerBySession.get(s);
  if (timer) { clearTimeout(timer); _sendingTimerBySession.delete(s); }
}

function applyStatusRow(s, w, opts) {
  if (!s || !w) return false;
  const fromList = !!(opts && opts.list);
  const receivedAt = Date.now();
  const prev = s._statusRow || {};
  const row = Object.assign({}, prev, { receivedAt, fromList });
  const status = fromList ? w.liveStatus : (w.status !== undefined ? w.status : w.state);
  const hasStatus = status !== undefined && status !== null && status !== '';
  const hasExplicitVerdictAt = Object.prototype.hasOwnProperty.call(w, 'verdictAt');
  const rawVerdictAt = hasExplicitVerdictAt
    ? w.verdictAt
    : (w.statusTimestamp !== undefined ? w.statusTimestamp : (fromList ? w.liveStatusAt : undefined));
  const verdictAt = Number(rawVerdictAt);
  const hasVerdictAt = Number.isFinite(verdictAt) && verdictAt > 0;
  const previousVerdictAt = Number(prev.verdictAt);
  const hasPreviousVerdictAt = Number.isFinite(previousVerdictAt) && previousVerdictAt > 0;
  const accepted = hasStatus && (!hasPreviousVerdictAt || (hasVerdictAt && verdictAt >= previousVerdictAt));
  if (accepted) {
    row.status = String(status);
    const reason = w.statusReason !== undefined ? w.statusReason : w.status_reason;
    if (reason !== undefined) row.reason = String(reason || '');
    else if (fromList && row.status !== prev.status) row.reason = '';
    // Keep server verdict clocks server-owned; an unstamped legacy row remains unstamped.
    if (hasVerdictAt) row.verdictAt = verdictAt;
    else delete row.verdictAt;
    if (w.evidenceAges !== undefined) row.evidenceAges = w.evidenceAges || null;
    if (w.turnSource !== undefined) row.turnSource = String(w.turnSource || '');
    if (w.stalled !== undefined) row.stalled = w.stalled === true;
    if (w.backgroundWork !== undefined) row.backgroundWork = w.backgroundWork && typeof w.backgroundWork === 'object' ? w.backgroundWork : null;
    if (w.phaseReason !== undefined) row.phaseReason = String(w.phaseReason || '');
  }
  // Server timestamps are translated onto THIS browser's clock at receipt, so a skewed remote browser reads the
  // right age: age(now) = (serverNow - lastAgentOutputAt) + (now - receivedAt). A per-session frame's statusTimestamp
  // (and a keepalive's serverNow) is the server's "now"; a sessions-list row carries liveStatusAt (the server's now when the list was built).
  const serverNow = fromList ? (Number(w.liveStatusAt) || 0) : (Number(w.serverNow) || Number(w.statusTimestamp) || Number(opts && opts.serverNow) || 0);
  const toClientClock = (serverMs) => (serverNow ? receivedAt - Math.max(0, serverNow - serverMs) : serverMs);
  if (w.leaseUntil !== undefined) row.leaseUntil = Number(w.leaseUntil) || 0;
  if (w.lastAgentOutputAt !== undefined && w.lastAgentOutputAt !== null) {
    const outAt = Number(w.lastAgentOutputAt) || (typeof w.lastAgentOutputAt === 'string' ? Date.parse(w.lastAgentOutputAt) : 0) || 0;
    if (outAt) row.lastAgentOutputAt = toClientClock(outAt);
  }
  if (w.loopingUntil !== undefined) row.loopingUntil = Number(w.loopingUntil) || 0;
  s._statusRow = row;
  // "Sending..." clears only on a row computed AFTER the Enter (a heartbeat that repeats the pre-Enter verdict keeps it).
  const sendingAt = _sendingAtBySession.get(s) || 0;
  if (accepted && hasVerdictAt && sendingAt && toClientClock(verdictAt) > sendingAt) _clearSessionSending(s);
  return accepted;
}

function _isParkedRemoteMirror(s) {
  const meta = (s && s.meta) || {};
  return String(meta.lifecycleState || meta.lifecycle_state || '') === 'parked'
    && String(meta.parkReason || meta.park_reason || '') === 'remote-mirror';
}

// A parked/deferred session has no PTY and therefore no heartbeat verdict; its row must never
// age into "Stale". A remote-mirror row is the exception -- the box may still be running
// it, so a verdict it carried from when it was live is allowed to age like any other.
function _statusRowNeverStale(s) {
  const meta = s.meta || {};
  const life = String(meta.lifecycleState || meta.lifecycle_state || '');
  if (String(meta.parkReason || meta.park_reason || '') === 'remote-mirror') return false;
  return !!(s._restoreDeferred || meta.restoreDeferred || meta.restore_deferred
    || life === 'parked' || life === 'deferred');
}

// The one permitted optimism. Enter with non-empty text shows a "Sending..." pill for at
// most 3 s or until a row newer than the Enter arrives, whichever is first. It never changes the verdict class.
function markSessionSending(s) {
  if (!s) return;
  _clearSessionSending(s);
  const at = Date.now();
  _sendingAtBySession.set(s, at);
  _sendingTimerBySession.set(s, setTimeout(() => {
    _sendingTimerBySession.delete(s);
    if (_sendingAtBySession.get(s) !== at) return;
    _sendingAtBySession.delete(s);
    if (typeof refreshSessionStatusTags === 'function') refreshSessionStatusTags({ sessionId: s._id || s.id });
  }, SENDING_PILL_MS));
  if (typeof refreshSessionStatusTags === 'function') refreshSessionStatusTags({ sessionId: s._id || s.id });
}

// Memda chat tabs have no PTY or ledger; their state is the tab's own chat state.
function _memdaTabStatus(s) {
  const running = !!s.memdaState?.isGenerating || _memdaSessionHasRunningWork(s);
  return running ? { cls: 'running', text: 'Running', source: 'memda' } : { cls: 'idle', text: 'Idle', source: 'memda' };
}

// Hover text for the status pill: what the server said, or how old the verdict is when Stale.
function _statusTagTitle(s, st) {
  if (st && st.stale) return 'no status frame for ' + Math.round((st.frameAgeMs || 0) / 1000) + 's';
  const reason = (st && st.reason) || (s._statusRow && s._statusRow.reason) || '';
  const at = st && st.verdictAt ? ' · verdict at ' + new Date(st.verdictAt).toLocaleTimeString() : '';
  return reason ? 'server: ' + reason + at : 'status: ' + ((st && (st.source || st.cls)) || '');
}

function getSessionStatus(s) {
  if (!s) return { cls: 'idle', text: 'Idle' };
  if (s._exited || s.meta?.liveStatus === 'exited' || s.meta?.status === 'exited') {
    return { cls: 'exited', text: 'Exited' };
  }
  if (s.meta?.type === 'memda') {
    return _applyMemdaLivenessBadge(s, statusAfterAttentionDismissal(s, _memdaTabStatus(s)));
  }
  const lastStatusFrameAt = _statusRowNeverStale(s) ? 0 : Number(state._lastStatusFrameAt) || 0;
  const rendered = SessionPhase.renderFromRow(s._statusRow, Date.now(), { lastStatusFrameAt });
  // A parked remote-mirror row is the box's last known state, not a live process on
  // this page; a "running" verdict it kept from before it parked is history, never the current pill. (A
  // local park nulls the row server-side, so other parked rows keep today's never-stale rendering.)
  const r = rendered.cls === 'running' && _isParkedRemoteMirror(s)
    ? { ...rendered, cls: 'idle', label: 'Idle' }
    : rendered;
  let st = {
    cls: r.cls,
    text: r.label,
    source: 'row:' + (r.reason || r.phase),
    stale: r.stale,
    unknown: r.unknown,
    stalled: r.stalled,
    reason: r.reason,
    frameAgeMs: r.frameAgeMs,
    verdictAt: r.verdictAt,
  };
  st.title = _statusTagTitle(s, st);
  st = _applyBackgroundBadge(s, _applyLoopingBadge(s, statusAfterAttentionDismissal(s, st)));
  const sendingAt = _sendingAtBySession.get(s) || 0;
  if (sendingAt && Date.now() - sendingAt < SENDING_PILL_MS && !r.stale) {
    st = { ...st, text: 'Sending\u2026', sending: true };
  }
  return st;
}

function sessionTabVisualStatusClass(statusCls) {
  return SESSION_TAB_STATUS_CLASSES.includes(statusCls) ? statusCls : '';
}

function isTabbarOverflowing(scrollContainer) {
  return scrollContainer.scrollWidth > tabbarAvailableWidthWithoutAffordances(scrollContainer) + 2;
}

function isMovableTabDrag(id) {
  return !!id && state.tabOrder.includes(id);
}

function getLastSessionCwd() {
  const isWorktree = (p) => _nsIsAgentWorktreePath(p);
  const usable = (p, meta, source) => _nsPathCandidateUsableOnHost(p, source, meta || {});
  // Try most recently active session's cwd, preferring non-worktree paths
  let latest = null;
  let latestNonWt = null;
  for (const [id, s] of state.sessions) {
    if (s.meta?.cwd && usable(s.meta.cwd, s.meta, 'session') && (!latest || (s.meta.lastActivity || 0) > (latest.lastActivity || 0))) {
      latest = s.meta;
    }
    if (s.meta?.cwd && usable(s.meta.cwd, s.meta, 'session') && !isWorktree(s.meta.cwd) && (!latestNonWt || (s.meta.lastActivity || 0) > (latestNonWt.lastActivity || 0))) {
      latestNonWt = s.meta;
    }
  }
  if (latestNonWt?.cwd) return latestNonWt.cwd;
  if (latest?.cwd) return latest.cwd;
  // Fall back to the project filter if the user explicitly set one
  if (currentProjectFilter && usable(currentProjectFilter, {}, 'filter')) return currentProjectFilter;
  // Last resort: most recent non-worktree session from filesystem
  for (const s of allRecentSessions) {
    const p = s.cwd || s.project || '';
    if (p && usable(p, s, 'recent') && !isWorktree(p)) return p;
  }
  for (const s of allRecentSessions) {
    const p = s.cwd || s.project || '';
    if (p && usable(p, s, 'recent')) return p;
  }
  return '';
}

function findLeafBySession(node, sessionId) {
  if (!node) return null;
  if (node.type === 'leaf') return node.sessionId === sessionId ? node : null;
  return findLeafBySession(node.children[0], sessionId) || findLeafBySession(node.children[1], sessionId);
}

function isSessionVisibleInSplit(sessionId) {
  if (!state.splitRoot) return false;
  return !!findLeafBySession(state.splitRoot, sessionId);
}

function isCtmSession(s) {
  // Sessions from CTM project directories (various paths used)
  const proj = s.project || '';
  if (proj.includes('packages/ctm') || proj.includes('claude-task-manager') || proj.includes('claude/task/manager')) return true;
  // Sessions matching CTM automation patterns
  const text = s.firstMessage || titleViewText(s.titleView || legacyTitleView(s)) || '';
  return CTM_SESSION_PATTERNS.some(p => p.test(text));
}

function getFilteredSessions() {
  return _applyRecentSidebarFilters(allRecentSessions);
}

function findRenderedRecentSessionByAnyId(id) {
  if (!id) return null;
  const sources = [allRecentSessions];
  try { if (Array.isArray(_lastServerSearchResults)) sources.push(_lastServerSearchResults); } catch {}
  for (const rows of sources) {
    for (const row of rows || []) {
      if (recentSessionIdentityIds(row).includes(id)) return row;
    }
  }
  return null;
}

function selectSessionPaletteItem(item) {
  closeSessionPalette();
  if (!item || !item.sessionId) return;
  if (item.kind === 'active') {
    try { activateTab(item.sessionId); } catch (e) { console.warn('[palette] activateTab failed:', e); }
  } else {
    try { openSessionReview(item.sessionId); } catch (e) { console.warn('[palette] openSessionReview failed:', e); }
  }
}

function getQpSessionId() {
  const sel = document.getElementById('qp-session-select');
  return sel && sel.value ? sel.value : null;
}

function isMemdaQueueSession(sessionId) {
  const session = state.sessions.get(sessionId);
  if (_sessionIsNativeMemda(session)) return true;
  const meta = session && session.meta;
  return !!(meta && (
    meta.type === 'memda' ||
    meta.agentType === 'memda' ||
    meta.sessionType === 'memda' ||
    meta.nativeMemdaSession === true ||
    meta.native_memda_session === true
  ));
}
