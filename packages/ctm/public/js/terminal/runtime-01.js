'use strict';

function isCodingAgentWorkflowRoutingEnabled() {
  return CTM_CODING_AGENT_WORKFLOW_ROUTING_DEFAULT_ENABLED === true ||
    (typeof window !== 'undefined' && window.CTM_ENABLE_CODING_AGENT_WORKFLOW_ROUTING === true);
}

function _resumeChipUiEnabled() {
  return RESUME_CHIP_UI === true && (typeof window === 'undefined' || window.CTM_RESUME_CHIP_UI !== false);
}

function _deferWebglEnabled() {
  return true;
}

function _resumeTerminalFirstEnabled() {
  try { return localStorage.getItem('CTM_RESUME_TERMINAL_FIRST') !== '0'; }
  catch (error) { void error; return true; }
}

function _resumeOptionStripEnabled() {
  try { return localStorage.getItem('CTM_RESUME_OPTION_STRIP') !== '0'; }
  catch (error) { void error; return true; }
}

function _inputMetricV2Enabled() {
  return INPUT_METRIC_V2 === true && (typeof window === 'undefined' || true);
}

function _pendingInputEchoEnabled() {
  return PENDING_INPUT_ECHO === true && (typeof window === 'undefined' || window.CTM_PENDING_INPUT_ECHO !== false);
}

function _resumeWaitAffordanceEnabled() {
  return RESUME_WAIT_AFFORDANCE === true
    && (typeof window === 'undefined' || window.CTM_RESUME_WAIT_AFFORDANCE !== false);
}

function _resumeHonestProgressEnabled() {
  if (RESUME_HONEST_PROGRESS !== true) return false;
  try {
    return localStorage.getItem('CTM_RESUME_HONEST_PROGRESS') !== '0';
  } catch (error) {
    void error;
    return true;
  }
}

function _activationDeadlineLadderEnabled() {
  return ACTIVATION_DEADLINE_LADDER === true
    && (typeof window === 'undefined' || true);
}

function _terminalActivationStretchedDeadlineMs(s, baseMs) {
  const base = Math.max(1, Number(baseMs) || CTM_TERMINAL_ACTIVATION_CLIENT_DEADLINE_MS);
  const epochMs = Math.max(0, Number(s?._terminalActivationDeadlineMs) || 0);
  return epochMs <= 0 ? base : Math.round(base * Math.max(1, Math.min(4, epochMs / CTM_TERMINAL_ACTIVATION_CLIENT_DEADLINE_MS)));
}

function _stateSyncReceiptsEnabled() {
  return STATE_SYNC_RECEIPTS === true;
}

function _flowSeedExemptEnabled() {
  // Escape hatch is opt-IN ('1'), not opt-out -- the default (FLOW_SEED_EXEMPT=false) is
  // "count seed bytes" -- the flipped default. Any other window.CTM_FLOW_SEED_EXEMPT value
  // (including unset) leaves the flipped default in force.
  if (typeof window !== 'undefined' && window.CTM_FLOW_SEED_EXEMPT === '1') return true;
  return FLOW_SEED_EXEMPT === true;
}

function sanitizeResumeMode(mode) {
  const clean = String(mode || '').toLowerCase();
  return VALID_RESUME_MODES.has(clean) ? clean : 'ask';
}

function updateResumeModeControl(mode, status) {
  const clean = sanitizeResumeMode(mode);
  document.querySelectorAll('[data-resume-mode-option]').forEach((btn) => {
    const active = btn.dataset.resumeModeOption === clean;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const statusEl = document.getElementById('setup-resume-mode-status');
  if (statusEl) statusEl.textContent = status || `Current: ${RESUME_MODE_LABELS[clean]}`;
}

function initResumeModeControl() {
  if (!_resumeModeControlsBound) {
    document.querySelectorAll('[data-resume-mode-option]').forEach((btn) => {
      btn.addEventListener('click', () => saveResumeMode(btn.dataset.resumeModeOption));
    });
    _resumeModeControlsBound = true;
  }
  updateResumeModeControl(_resumeModeCurrent);
}

async function saveResumeMode(mode) {
  const clean = sanitizeResumeMode(mode);
  _resumeModeCurrent = clean;
  updateResumeModeControl(clean, 'Saving…');
  try {
    const resp = await fetch(`/api/settings?token=${state.token}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-CTM-Client-Id': state._clientId || '' },
      body: JSON.stringify({ ['ui_' + RESUME_MODE_SETTING]: clean }),
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    updateResumeModeControl(clean, `${RESUME_MODE_LABELS[clean]} saved`);
  } catch (e) {
    updateResumeModeControl(clean, 'Unable to save');
    console.error('[resume-mode] save failed:', e.message);
  }
}

function getTerminalTheme(themeName = getResolvedTheme()) {
  const palette = TERMINAL_THEME_PALETTES[themeName] || TERMINAL_THEME_PALETTES.dark;
  return { ...palette };
}

function applyTerminalThemeToSession(session) {
  if (!session || !session.term) return;
  const theme = getTerminalTheme();
  try {
    session.term.options.theme = theme;
    _sendClientThemeReport(session._id, theme);
    _repaintTerminalViewport(session, 'terminal-theme', {
      clearTextureAtlas: !!session._webglAddon,
      key: 'terminal-theme',
    });
  } catch (e) {
    console.warn('[theme] terminal theme apply failed:', e && e.message ? e.message : e);
  }
}

function applyTerminalThemeToAll() {
  const sessions = window._ctmState && window._ctmState.sessions;
  if (!sessions || typeof sessions.forEach !== 'function') return;
  sessions.forEach((session) => applyTerminalThemeToSession(session));
}

function _currentGeometryOwnerEligibility() {
  return true;
}

function applyAppVersionSnapshot(info, opts = {}) {
  const server = normalizeAppVersionInfo(info);
  if (!server) return;
  const packageLatest = _updateLatestVersion && _updateLatestVersion !== server.version
    ? _updateLatestVersion
    : server.version;
  setAppVersion(server.version, { ...server, latestVersion: packageLatest });
  if (!state.appRuntime.loaded) {
    state.appRuntime.loaded = server;
    state.appRuntime.latest = server;
    return server;
  }
  const previousLatest = state.appRuntime.latest;
  state.appRuntime.latest = server;
  if (server.backendRestartRequired) {
    requestInstalledUpdateReload({
      server,
      reason: 'backend-restart-required',
      source: opts.source || 'app-version',
      rebroadcast: false,
    });
    return server;
  }
  if (state.appRuntime.reloadRequired && sameAppVersionIdentity(previousLatest, server)) {
    return server;
  }
  if (shouldPromptForClientReload(state.appRuntime.loaded, server, 'desktop')) {
    requestInstalledUpdateReload({
      server,
      reason: opts.reason || 'server-version-changed',
      source: opts.source || 'app-version',
    });
  } else if (!sameAppVersionIdentity(state.appRuntime.loaded, server)) {
    state.appRuntime.loaded = server;
  }
  return server;
}

function _paintSessionLifecycleCard(overlay, s, entry) {
  // A latch whose card was cleared and re-mounted, whose row came back live, or that the server
  // answered with 'waking' is spent -- release it here.
  if (Number(s?._lifecycleWakeRequestedAt || 0) > 0 && typeof _lifecycleWakeLatchSpent === 'function'
    && _lifecycleWakeLatchSpent(s, overlay, entry)) _releaseLifecycleWakeLatch(s, 'card', { repaint: false });
  // The button's rendered state is derived from the session's wake latch, so the latch is
  // part of the memo key -- releasing it (a failed wake) must be able to repaint the button.
  const wakeRequested = Number(s?._lifecycleWakeRequestedAt || 0) > 0;
  if (overlay.dataset.lifecycleState === entry.lifecycle
    && overlay._lifecycleDetail === entry.detail
    && overlay.dataset.wakeRequested === String(wakeRequested)) return;
  const d = entry.detail || {};
  overlay._lifecycleDetail = entry.detail;
  overlay.dataset.lifecycleState = entry.lifecycle;
  overlay.dataset.blocked = d.blocked ? 'true' : 'false';
  overlay.dataset.wakeRequested = String(wakeRequested);
  overlay.setAttribute('role', entry.lifecycle === 'waking' ? 'status' : 'region');
  overlay.replaceChildren();
  if (entry.lifecycle === 'waking') return;
  overlay.setAttribute('aria-label', 'Session lifecycle status');
  const card = document.createElement('div');
  card.className = 'session-lifecycle-overlay-card';
  const icon = document.createElement('span');
  icon.className = 'session-lifecycle-overlay-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = entry.lifecycle === 'parking' ? '...' : '⏸';
  const title = document.createElement('div');
  title.className = 'session-lifecycle-overlay-title';
  title.textContent = d.title || 'Session parked';
  const detail = document.createElement('div');
  detail.className = 'session-lifecycle-overlay-detail';
  detail.textContent = d.detail || 'Your conversation and working directory are preserved.';
  card.append(icon, title, detail);
  if (entry.lifecycle !== 'parking') {
    const hint = document.createElement('div');
    hint.className = 'session-lifecycle-overlay-hint';
    hint.textContent = 'or press any key in this terminal';
    const resume = document.createElement('button');
    resume.type = 'button';
    resume.className = 'session-lifecycle-resume';
    resume.disabled = wakeRequested;
    resume.textContent = wakeRequested ? 'Resume requested...' : 'Resume session';
    resume.addEventListener('click', function() {
      // Never more than one wake send per latch.
      if (Number(s._lifecycleWakeRequestedAt || 0) > 0) return;
      // Latch only on a send that actually left the browser -- a click on a dead socket must
      // not strand the button on "Resume requested..." for the rest of the tab's life.
      if (!send({ type: 'wake', id: s.id || s._id, clientKind: 'desktop' })) {
        hint.textContent = 'Not connected — reconnecting…';
        return;
      }
      s._lifecycleWakeRequestedAt = Date.now();
      // The memo must agree with the DOM this click just changed, or a later release repaints nothing.
      overlay.dataset.wakeRequested = 'true';
      if (typeof _armLifecycleWakeLatch === 'function') _armLifecycleWakeLatch(s, overlay);
      resume.disabled = true;
      resume.textContent = 'Resume requested...';
    });
    card.append(resume, hint);
  }
  overlay.appendChild(card);
}

// The "Resume requested..." latch never outlives its reason. Besides a failed verdict and the
// wake-ready / wake-blocked frames (index.html), it releases -- whichever comes first -- when (a) the
// card it was set on is cleared (a re-mounted overlay), the server answers 'waking', or the row is
// live again; (b) that box's relay-link-state goes back to 'open' (relay-link-state.js calls
// _releaseLifecycleWakeLatchesForMachine); (c) max(10000, 3*rtoMs) passes with no verdict (rto from
// the box's link tier; a local session has none, so 10 s). Releasing re-enables the button; it never
// sends anything, so one click is at most one wake send.
// Per-session latch bookkeeping (the card it was set on, its timer, a token) lives here, not on the
// session object: only `_lifecycleWakeRequestedAt` is session state.
const _lifecycleWakeLatches = new WeakMap();

function _lifecycleWakeLatchMs(s) {
  const api = typeof window !== 'undefined' && window ? window.CTMRelayLinkState : null;
  const q = api && typeof api.tierForSession === 'function' ? api.tierForSession(s) : null;
  const rto = q ? Number(q.rtoMs) || 0 : 0;
  return Math.max(10000, 3 * rto);
}

function _armLifecycleWakeLatch(s, overlay) {
  if (!s) return;
  const previous = _lifecycleWakeLatches.get(s);
  if (previous && previous.timer) clearTimeout(previous.timer);
  const latch = { overlay: overlay || null, timer: null };
  _lifecycleWakeLatches.set(s, latch);
  latch.timer = setTimeout(() => { /* deadline-exempt: UI latch release -- re-enables a button, sends nothing, retries nothing */
    if (_lifecycleWakeLatches.get(s) !== latch) return; // a late timer of an older latch is inert
    latch.timer = null;
    _releaseLifecycleWakeLatch(s, 'deadline');
  }, _lifecycleWakeLatchMs(s));
}

function _lifecycleWakeLatchSpent(s, overlay, entry) {
  if (entry && entry.lifecycle === 'waking') return true;
  const latch = _lifecycleWakeLatches.get(s);
  if (latch && latch.overlay && latch.overlay !== overlay) return true;
  const life = String(s.meta?.lifecycleState || s.meta?.lifecycle_state || '');
  return life === 'live';
}

function _releaseLifecycleWakeLatch(s, why, opts) {
  if (!s) return false;
  const latch = _lifecycleWakeLatches.get(s);
  if (latch && latch.timer) clearTimeout(latch.timer);
  _lifecycleWakeLatches.delete(s);
  if (!(Number(s._lifecycleWakeRequestedAt || 0) > 0)) return false;
  s._lifecycleWakeRequestedAt = 0;
  // The card's memo key includes the latch, so an empty patch repaints the button.
  if (!(opts && opts.repaint === false) && typeof _presentationStore !== 'undefined' && typeof _resumeClientSessionId === 'function') {
    const id = _resumeClientSessionId(s);
    if (id) _presentationStore.updateSessionPresentation(id, {});
  }
  return true;
}

function _releaseLifecycleWakeLatchesForMachine(machine) {
  const id = String(machine || '').trim();
  if (!id || typeof state === 'undefined' || !state || !state.sessions) return 0;
  let released = 0;
  for (const [, s] of state.sessions) {
    if (String(s?.meta?.machine || '').trim() === id && _releaseLifecycleWakeLatch(s, 'link-open')) released += 1;
  }
  return released;
}

// The server's verdict releases the latch -- ok:false on a wake (refused, threw, or the
// session vanished) puts the parked card back and re-enables its button. Same projection as the
// session-wake-blocked branch; no timer and no retry loop.
function _releaseLifecycleWakeRequest(s, msg) {
  if (!s) return;
  s._lifecycleWakeRequestedAt = 0;
  _applySessionLifecycleState(s, 'parked');
  // A refusal the server typed as a
  // live-session-cap keeps the blocked card (and its numbers) instead of erasing it with the plain
  // parked projection. Anything else — refused, threw, or the session vanished — stays as before.
  const capped = msg && msg.code === 'live_session_cap';
  // A refusal that carries WHY ("Could not
  // prepare the session launch: …") keeps that sentence on the parked card, under a failed-resume
  // line, with the Resume button still enabled. The cap refusal keeps its own numbers instead.
  const failureDetail = !capped && msg && typeof msg.error === 'string' && msg.error ? msg.error : '';
  _projectSessionParked(s, {
    idleMin: Math.max(0, Number(s.meta && (s.meta.idleMin ?? s.meta.idle_min)) || 0),
    ...(capped ? {
      blocked: true,
      blockers: msg.blockers,
      liveCount: msg.liveCount,
      maxLiveSessions: msg.maxLiveSessions,
    } : {}),
    ...(failureDetail ? { failed: true, failureDetail } : {}),
  });
}

// The session's ONE
// baseline-loss sender, installed once per session from the receipt path (`runtime-16.js`
// `_noteStateSyncSocketReceipt`, before the lineage write, because that write can itself perform
// the reset that asks). `resetFrameApplyState` calls it the moment it nulls the baseline; the
// request itself is made by the page's ALREADY-PINNED visible-view restore seam
// (`_ensureTerminalRestoreForVisibleView`, runtime-13.js -- pinned in
// lint/delivery-contract.config.json#keyframeCallers), so adds no new caller to the set
// and no second wire path. It lives here rather than in runtime-16.js because that file
// is at its file-size ceiling (1338/1338).
//
// `explicit: true` is the one fact this caller adds to the reason. `decideTerminalSurfaceResume`
// answers 'none' for a live surface whose sequence scope is current -- the ordinary state of the
// pane whose baseline this reset just threw away -- so without it the seam would send nothing at
// exactly the loss exists to answer; `explicitRecovery` is the policy's own "the caller
// already knows this surface must be re-keyed now" channel, which is what a nulled baseline is.
//
// No own guard: the seam's first three lines ARE that rule's facts (no session / memda / no term /
// exited / outside the view set -- `state.activeTab === id || isSessionVisibleInSplit(id)`, the one
// view predicate, public/js/core/session-selectors.js:367). `hasWarm` is read here only to tell
// WHICH branch the seam took: with `explicit: true` its keyframe branch is taken exactly when its
// own `hasLiveSurface` fact (`s.term && hasWarm(id)`) holds, and only that branch's request is the
// keyframe-req whose one-shot latch the caller's `true` primes (a 'bootstrap' or 'none' branch must
// not spend it).
function _installBaselineKeyframeHook(s) {
  if (!s || typeof s !== 'object' || typeof s._requestBaselineKeyframe === 'function') return s || null;
  s._requestBaselineKeyframe = (why) => {
    const id = String(s._id || '');
    if (!id) return false;
    const warmSurface = !!s.term && !!(_getSessionSurfaceRuntime()?.hasWarm(id));
    const sent = _ensureTerminalRestoreForVisibleView(id, {
      reason: String(why).slice(0, 48),
      explicit: true,
      // The page holds no base at this instant, and it can say so: the seam forwards this to the
      // one sender, so the server can recognise a keyframe already in flight as answering it.
      haveSeq: 0,
    }) === true;
    return sent && warmSurface;
  };
  return s;
}

function _resetStateSyncSequenceWatermarks(s, socketGeneration, opts) {
  if (!s) return false;
  // The tuple + the fields resetFrameApplyState clears are the seq-lineage
  // reset a socket-generation change performs; `_stateSyncLastSourceSeq` is deleted
  // and `_stateSyncLastReceivedSeq` is kept only as an OBSERVE clock (still zeroed here since
  // a new socket generation genuinely has received nothing yet).
  // `opts.keyframeInHand` is the
  // receipt's own fact ("the frame being received is a keyframe, baseSeq 0") and is passed straight
  // through -- only the receipt knows whether this reset is about to apply a base.
  const stateSyncClient = typeof window !== 'undefined' ? window.StateSyncClient : null;
  if (stateSyncClient && typeof stateSyncClient.resetFrameApplyState === 'function') {
    stateSyncClient.resetFrameApplyState(s, 'socket-generation', opts);
  }
  s._stateSyncLastReceivedSeq = 0;
  s._stateSyncSequenceSocketGeneration = Math.max(0, Number(socketGeneration || 0));
  return true;
}

function _stateSyncRecoveryMinimumFrameSeq(s, socketGeneration, opts) {
  if (!s) return 0;
  const generation = Math.max(0, Number(socketGeneration || 0));
  const scopedGeneration = Math.max(0, Number(s._stateSyncSequenceSocketGeneration || 0));
  // Sequence numbers belong to one server/socket generation. Preserve legacy
  // in-generation state whose scope predates this field, but never compare a
  // replacement server's seq=1 against the predecessor's high-water mark.
  if (scopedGeneration > 0 && generation > 0 && scopedGeneration !== generation) {
    _resetStateSyncSequenceWatermarks(s, generation, opts);
  } else if (scopedGeneration === 0 && generation > 0) {
    s._stateSyncSequenceSocketGeneration = generation;
  }
  return Math.max(
    Number(s._stateSyncLastReceivedSeq || 0),
    Number(s._stateSyncBaseline?.seq || 0),
    Number(s._stateSyncLastRenderedSeq || 0),
  );
}

function _terminalGeometryMeasurementContextV2(s, id) {
  const view = _sessionViewState(s, id || s?._id || '');
  let rect = null;
  try { rect = s?.term?.element?.getBoundingClientRect?.() || null; } catch (error) { void error; }
  return {
    socketGeneration: Number(state._socketGeneration || 0),
    layoutEpoch: Math.max(1, Number(view?.layoutEpoch || 0)),
    visibilityEpoch: Math.max(1, Number(view?.visibilityEpoch || 0)),
    visible: document.visibilityState === 'visible'
      && _sessionVisibility(id || s?._id || '') !== 'hidden',
    termCols: Number(s?.term?.cols || 0),
    termRows: Number(s?.term?.rows || 0),
    containerWidth: Number(rect?.width || 0),
    containerHeight: Number(rect?.height || 0),
  };
}

function _currentTerminalGeometryMeasurementV2(s, id) {
  const generation = Number(state._socketGeneration || 0);
  s?._terminalMeasurementLedger?.beginSocket?.(generation);
  const measurement = s?._terminalMeasurementLedger?.current?.(
    _terminalGeometryMeasurementContextV2(s, id),
  ) || null;
  _sessionGeometryRuntimeFor(s)?.setMeasurement(measurement);
  return measurement;
}

function _sendTerminalGeometryClaimV2(s, id, intent) {
  if (false || !s || !id
      || !s._terminalMeasurementLedger) return false;
  const measurement = _currentTerminalGeometryMeasurementV2(s, id);
  if (!measurement) return false;
  const expectedOwnerGeneration = Math.max(0, Number(_sessionGeometrySnapshot(s).ownerGeneration) || 0);
  const claimIntent = intent || 'activation';
  const claimKey = [
    Number(state._socketGeneration || 0),
    Number(measurement.measurementId || 0),
    expectedOwnerGeneration,
    claimIntent,
  ].join(':');
  if (s._terminalGeometryClaimSentKeyV2 === claimKey) return false;
  const claim = window.TerminalGeometryClaim.buildGeometryClaim({
    sessionId: id,
    intent: claimIntent,
    measurement,
    expectedOwnerGeneration,
  });
  if (!claim) return false;
  const sent = send(claim);
  if (sent) {
    s._terminalGeometryClaimSentKeyV2 = claimKey;
    s._terminalGeometryClaimAwaitingV2 = {
      measurementId: Number(measurement.measurementId || 0),
      expectedOwnerGeneration,
      claimKey,
    };
    _sessionGeometryRuntimeFor(s)?.setPending(true);
    // Timestamp source for the claim-ACK
    // deadline clock (_evaluateGeometryClaimAckDeadline) -- an ACK
    // that never arrives must not leave this claim awaiting forever. Cleared wherever
    // `_terminalGeometryClaimAwaitingV2` clears below.
    s._terminalGeometryClaimSentAtV2 = Date.now();
  }
  return sent;
}

function _requestTerminalGeometryOwnershipForInput(s, id, intent) {
  if (false || !s || !id
      || _sessionGeometrySnapshot(s).access !== 'read-only'
      || state.ws?.readyState !== 1 || state.ws?._ctmHelloReceived !== true) return false;
  const claimIntent = intent === 'pointer' ? 'pointer' : 'keyboard';
  s._terminalGeometryClaimIntentV2 = claimIntent;
  // A read-only xterm deliberately renders the incumbent server grid. Claim
  // that exact, truthful grid first; proposing a different pane fit here would
  // fail the measurement ledger term/grid proof (or resize before authority).
  // After owner READY, the normal grid-correction path may safely fit the pane.
  const proposal = _terminalLocalFitProposal(s);
  if (proposal) {
    const renderedGrid = {
      cols: Number(s.term?.cols || 0),
      rows: Number(s.term?.rows || 0),
    };
    if (renderedGrid.cols > 0 && renderedGrid.rows > 0) {
      return !!_recordTerminalFitMeasurement(s, id, renderedGrid);
    }
  }
  return _sendTerminalGeometryClaimV2(s, id, claimIntent);
}

function _invalidateTerminalGeometryOwnerForVisibilityLoss(s, reason) {
  if (false || !s
      || _sessionGeometrySnapshot(s).access !== 'owner'
      || s._geometryClaimDispositionV2 !== 'accepted') return false;
  // Hiding destroys nothing. The server keeps this lease alive across
  // hide/show for CTM_GEOMETRY_REVOKE_GRACE_MS (server.js), so the client must
  // not unilaterally void its own authority just because the tab went
  // invisible — that was the bug that made the 0-RT hot path unreachable.
  // Stamp the hidden-at time only; the hot-decision guard consults it to
  // force a fire-and-forget revalidate before trusting the lease again, and
  // it clears on send. Disposition/owner/measurement bookkeeping (including
  // _geometryClaimReasonV2, which other sites read for 'live-owner-retained'
  // proof) is left exactly as it was — it flips only on a measured dims
  // change, an explicit server fence/revoke, or a socketGeneration change.
  s._geometryAuthorityHiddenAt = Date.now();
  return true;
}

function _voidGeometryLeaseBelief(s, reason) {
  if (!s) return false;
  s._geometryClaimDispositionV2 = 'pending';
  s._geometryClaimReasonV2 = String(reason || 'lease-belief-void');
  s._terminalGeometryClaimSentKeyV2 = null;
  s._terminalGeometryClaimAwaitingV2 = null;
  s._terminalGeometryClaimQueuedV2 = null;
  _sessionGeometryRuntimeFor(s)?.setPending(false);
  _sessionGeometryRuntimeFor(s)?.setQueued(false);
  s._terminalGeometryClaimSentAtV2 = 0;
  return true;
}

function _maybeReclaimGeometryLeaseOnManifestAck(s, id, statusEntry) {
  if (window.CTM_LEASE_BELIEF_RESET === false) return false;
  if (!s || !id || statusEntry?.activationRequired !== true) return false;
  const isTargetVisible = document.visibilityState === 'visible'
    && (state.activeTab === id || isSessionVisibleInSplit(id));
  if (!isTargetVisible) return false;
  // 'manifest-acked-reclaim' was never a member of the server
  // CLAIM_INTENTS allowlist -- every claim sent with it was rejected as intent-invalid. This
  // is exactly 'revalidate' semantics: re-assert a believed claim after an external event
  // (here, a manifest ack requiring reactivation), silently refreshed if the server still
  // agrees this client owns the lease at the same grid, or falling through to full
  // arbitration otherwise (see tests/geometry-authority-survives-hide.test.js).
  _voidGeometryLeaseBelief(s, 'manifest-acked-reclaim');
  return _sendTerminalGeometryClaimV2(s, id, 'revalidate');
}

function _onTerminalGeometryFenced(msg) {
  const id = String(msg?.id || '');
  const s = state.sessions.get(id);
  if (!s || !id) return false;
  const reported = Number(msg?.ownerGeneration);
  if (!Number.isFinite(reported) || reported < 0) return false;
  const priorOwnerGeneration = Number(_sessionGeometrySnapshot(s).ownerGeneration) || 0;
  const taughtLease = {
    socketGeneration: Number(msg?.socketGeneration || state._socketGeneration || 0),
    ownerGeneration: reported,
    committedGrid: {
      cols: Number(msg?.ptyCols || 0),
      rows: Number(msg?.ptyRows || 0),
    },
  };
  if (reported === priorOwnerGeneration) {
    _sessionGeometryRuntimeFor(s)?.setLease(taughtLease);
    return false;
  }

  _voidGeometryLeaseBelief(s, 'server-fenced');
  _sessionGeometryRuntimeFor(s)?.setLease(taughtLease);
  _sessionGeometryRuntimeFor(s)?.setAccess('pending');
  if (s._terminalMeasurementLedger) {
    s._terminalMeasurementLedger.invalidate();
    s._terminalMeasurementLedger.seedMeasurementLedger({
      leaseMeasurementId: Math.max(0, Number(msg?.leaseMeasurementId) || 0),
      ownerGeneration: reported,
      socketGeneration: Number(msg?.socketGeneration || state._socketGeneration || 0),
    });
  }

  const now = Date.now();
  if (s._geometryFenceReclaimAt && now - Number(s._geometryFenceReclaimAt) < 1000) return false;
  s._geometryFenceReclaimAt = now;
  const visible = document.visibilityState === 'visible'
    && (state.activeTab === id || isSessionVisibleInSplit(id));
  if (!visible) {
    s._geometryReclaimOnVisible = true;
    s._geometryReclaimOnVisibleSince = now;
    return false;
  }
  return _sendTerminalGeometryClaimV2(s, id, 'activation');
}

function _onTerminalGeometryOwnerRevoked(msg) {
  const s = state.sessions.get(String(msg?.id || ''));
  if (!s) return false;
  const id = String(msg?.id || '');
  _voidGeometryLeaseBelief(s, 'server-revoked');
  // A revoked lease means this client is a
  // non-owner NOW. Both the switch-in re-claim gate and the keyboard/paste recovery
  // gate (_requestTerminalGeometryOwnershipForInput) read `access`; leaving it 'owner' made both inert
  // (a revoked lease can leave a visible session read-only for minutes).
  _sessionGeometryRuntimeFor(s)?.setAccess('read-only');
  // Mirror the visibility-flip site (~6162-6163 _updateTerminalVisibilityState): invalidate the
  // measurement ledger before nulling the measurement so a later read can't see a stale
  // measurement paired with a not-yet-invalidated ledger.
  if (s._terminalMeasurementLedger) s._terminalMeasurementLedger.invalidate();
  _sessionGeometryRuntimeFor(s)?.setMeasurement(null);
  // A revoked lease is torn down here but nothing re-arms it -- the pointer
  // path (_requestTerminalGeometryOwnershipForInput) is the only re-claim that fires today, and
  // only on a click. A lease holder that lost its lease and still wants the resource re-requests
  // it (Leases, SOSP '89) instead of waiting for the grantor to re-offer. When
  // the session is on screen right now, re-claim immediately from the rendered grid; otherwise
  // defer to the next visibility/switch-in consumer.
  const isVisibleNow = document.visibilityState === 'visible'
    && (state.activeTab === id || (state.splitRoot && isSessionVisibleInSplit(id)));
  // A send is only a handoff. Preserve the recovery obligation until its exact
  // accepted ACK, including when a claim is parked during a visibility transition.
  s._geometryReclaimOnVisible = true;
  s._geometryReclaimOnVisibleSince = Date.now();
  _ensureReadinessHonestyMonitor();
  if (isVisibleNow) _reclaimGeometryAfterRevoke(s, id, msg?.reason);
  return true;
}

function _evaluateGeometryReclaimOnVisibleBackstop(s, now) {
  if (s._geometryReclaimOnVisible !== true
      || !(Number(s._geometryReclaimOnVisibleSince || 0) > 0)
      || Number(now || 0) - Number(s._geometryReclaimOnVisibleSince || 0) < 1000) return false;
  const reclaimed = _reclaimGeometryAfterRevoke(s, s._id, 'geometry-reclaim-forced') === true;
  if (!reclaimed) return false;
  try {
    send({ type: 'client-diag', id: s._id, event: 'geometry-reclaim-forced', details: {} });
  } catch (_) {
    /* expected: the handoff beacon is diagnostic; the accepted ACK owns completion */
  }
  return reclaimed;
}

const GEOMETRY_REVOKE_RECLAIM_MAX = 3;
const GEOMETRY_REVOKE_RECLAIM_WINDOW_MS = 30000;

function _reclaimGeometryAfterRevoke(s, id, reason) {
  if (!s || !id) return false;
  const currentAwaiting = s._terminalGeometryClaimAwaitingV2;
  const currentClaimPrefix = `${Number(state._socketGeneration || 0)}:`;
  // A parked or queued current-socket claim still owns its measurement. Repeated
  // visibility/backstop callbacks must await its ACK or reset, not supersede it.
  //
  // `ack-deadline` is the ONE caller allowed past this guard, and it must be:
  // _evaluateGeometryClaimAckDeadline fires precisely BECAUSE the awaiting
  // claim's ACK is overdue past its budget, so "await its ACK" is not an option
  // -- the claim this guard would defer to IS the claim that stalled. Without
  // the exemption the deadline evaluator re-mints nothing (it is pinned to reuse
  // this helper rather than invent a parallel path), so the
  // revoke-without-re-arm wedge this whole mechanism exists to break has no
  // recovery at all. Every other reason (visibility, switch-in, backstop) still
  // defers.
  if (reason !== 'ack-deadline'
      && currentAwaiting && Number(currentAwaiting.measurementId || 0) > 0
      && String(currentAwaiting.claimKey || '').startsWith(currentClaimPrefix)) {
    s._geometryReclaimSettleFitV2 = {
      socketGeneration: Number(state._socketGeneration || 0),
      measurementId: Number(currentAwaiting.measurementId || 0),
      claimKey: String(currentAwaiting.claimKey || ''),
    };
    return false;
  }
  const now = Date.now();
  const recentReclaims = (s._revokeReclaimTimestamps || []).filter(
    (t) => now - Number(t || 0) < GEOMETRY_REVOKE_RECLAIM_WINDOW_MS,
  );
  if (recentReclaims.length >= GEOMETRY_REVOKE_RECLAIM_MAX) {
    s._revokeReclaimTimestamps = recentReclaims;
    return false;
  }
  const renderedGrid = {
    cols: Number(s.term?.cols || 0),
    rows: Number(s.term?.rows || 0),
  };
  if (!(renderedGrid.cols > 0) || !(renderedGrid.rows > 0)) return false;
  const measurement = _recordTerminalFitMeasurement(s, id, renderedGrid);
  if (!measurement) return false;
  // Recording a grid alone is not a handoff: a vetoed or deduplicated send leaves
  // recovery debt with the existing visible consumer and bounded backstop.
  const awaiting = s._terminalGeometryClaimAwaitingV2;
  const claimPrefix = `${Number(state._socketGeneration || 0)}:${Number(measurement.measurementId || 0)}:`;
  if (!awaiting
      || Number(awaiting.measurementId || 0) !== Number(measurement.measurementId || 0)
      || !String(awaiting.claimKey || '').startsWith(claimPrefix)) return false;
  s._revokeReclaimTimestamps = [...recentReclaims, now];
  // The matching accepted ACK owns the guarded settle fit, even if a role event
  // has already restored owner access by the time the ACK arrives.
  s._geometryReclaimSettleFitV2 = {
    socketGeneration: Number(state._socketGeneration || 0),
    measurementId: Number(measurement.measurementId || 0),
    claimKey: String(awaiting.claimKey || ''),
  };
  _reportResumeBeacon('revoke-reclaim', id, now, { kind: reason || 'revoked' });
  return true;
}

// The CLIENT half of the
// adopt-server-truth round-trip. The server ships `{ type: 'authority-verdict', fields
// authorityTruth, verdictSerial }` (server.js _sendAuthorityVerdictV2) for every authority report
// whose diff found a divergence -- this converges the client to the server's truth via the
// adopt-rule table (public/js/authority-adopt-rules.js ADOPT_RULES) and then acks so the server
// can record lastVerdictAckSerial/lastVerdictAckAt. All real effectors are the SAME ones the
// revoke handler above uses (_voidGeometryLeaseBelief, _reclaimGeometryAfterRevoke); the third
// rule outcome, `_requestActivationReseed` below, is NOT itself a reseed actor -- despite its
// name it only records a `client-diag` beacon (event: activation-payload-rejected) for later
// diagnosis. This never hand-sets a claim disposition or re-implements a
// re-measure/re-activate path. Restored: an earlier runtime reset merge deleted these while keeping the
// 'authority-verdict' switch case and the server send site (server.js:43222) intact -- including
// whatever server-side reseed actor this beacon used to drive; no reseed actor survives the
// reset today. The
// original restored body's fallback read a per-session activation-v2 state field that the
// terminal-v2 retirement banned repo-wide (tests/terminal-v2-retirement-contract.test.js);
// this uses the same session-side epoch stand-in runtime-13.js:1107 already uses in its
// place (`_stateSyncLastRenderedSeq`) instead of reintroducing the retired field.
function _requestActivationReseed(s, input = {}) {
  if (!s?._id) return false;
  try {
    send({
      type: 'client-diag',
      id: s._id,
      event: 'activation-payload-rejected',
      details: {
        decision: String(input.decision || 'authority-adopt').slice(0, 40),
        activationEpoch: Number(input.activationEpoch
          || s._stateSyncLastRenderedSeq || 0),
      },
    });
    return true;
  } catch (_) {
    return false;
  }
}

function _applyAuthorityAdoptV2(s, msg, deps) {
  const d = deps || {};
  const voidLease = d.voidGeometryLeaseBelief || _voidGeometryLeaseBelief;
  const reclaim = d.reclaimGeometryAfterRevoke || _reclaimGeometryAfterRevoke;
  const requestReseed = d.requestActivationReseed || _requestActivationReseed;
  const rules = d.rules || window.AuthorityAdoptRules;
  const sender = d.send || send;
  const ensureReadinessHonestyMonitor = d.ensureReadinessHonestyMonitor || _ensureReadinessHonestyMonitor;
  const isVisible = d.isVisible || function () {
    return document.visibilityState === 'visible'
      && (state.activeTab === s._id || (state.splitRoot && isSessionVisibleInSplit(s._id)));
  };
  const id = s && s._id;
  if (!s || !id || !msg || !msg.authorityTruth) return false;
  const reclaimWithDeferredDebt = () => {
    s._geometryReclaimOnVisible = true;
    if (!(Number(s._geometryReclaimOnVisibleSince || 0) > 0)) {
      s._geometryReclaimOnVisibleSince = Date.now();
    }
    ensureReadinessHonestyMonitor();
    return reclaim(s, id, 'authority-adopt') === true;
  };
  const fields = Array.isArray(msg.fields) ? msg.fields : [];
  const applied = { voidLease: false, remeasure: false, requeryActivation: false, exempt: [] };
  for (const field of fields) {
    const rule = rules && rules.ruleFor ? rules.ruleFor(field) : null;
    if (rule === 'void-lease' && !applied.voidLease) {
      applied.voidLease = true;
      voidLease(s, 'authority-adopt');
      // Mirror _onTerminalGeometryOwnerRevoked exactly: invalidate the ledger before nulling the
      // measurement so a later read can't observe a stale measurement paired with a
      // not-yet-invalidated ledger, then re-claim now if visible or defer to the same backstop.
      if (s._terminalMeasurementLedger) s._terminalMeasurementLedger.invalidate();
      s._terminalMeasurementV2 = null;
      if (isVisible()) {
        reclaimWithDeferredDebt();
      } else {
        s._geometryReclaimOnVisible = true;
        s._geometryReclaimOnVisibleSince = Date.now();
      }
    } else if (rule === 'remeasure' && !applied.remeasure) {
      applied.remeasure = true;
      if (s._terminalMeasurementLedger) s._terminalMeasurementLedger.invalidate();
      s._terminalMeasurementV2 = null;
      reclaimWithDeferredDebt();
    } else if (rule === 'requery-activation' && !applied.requeryActivation) {
      applied.requeryActivation = true;
      requestReseed(s, { activationEpoch: msg.authorityTruth.activationEpoch });
    } else if (rule && typeof rule === 'object' && rule.exempt) {
      applied.exempt.push(field);
    }
  }
  try {
    sender({ type: 'authority-verdict-ack', id, verdictSerial: Number(msg.verdictSerial) || 0 });
  } catch (_) {
    /* expected: the ack is diagnostic bookkeeping and must never block the adoption it confirms */
  }
  return applied;
}

function _onAuthorityVerdict(msg) {
  const s = state.sessions.get(String(msg?.id || ''));
  if (!s) return false;
  _applyAuthorityAdoptV2(s, msg);
  return true;
}

function _onTerminalGeometryClaimAckResetV2(s, msg, verdict) {
  if (false) return false;
  const teach = verdict.teach || {};
  const ownerGeneration = Math.max(0, Number(teach.ownerGeneration) || 0);
  const leaseMeasurementId = Math.max(0, Number(teach.leaseMeasurementId) || 0);
  s._terminalGeometryClaimAwaitingV2 = null;
  _sessionGeometryRuntimeFor(s)?.setPending(false);
  s._terminalGeometryClaimSentKeyV2 = null;
  s._terminalGeometryClaimSentAtV2 = 0;
  if (s._terminalMeasurementLedger) {
    s._terminalMeasurementLedger.invalidate();
    s._terminalMeasurementLedger.seedMeasurementLedger({
      leaseMeasurementId,
      ownerGeneration,
      socketGeneration: Number(msg.socketGeneration || state._socketGeneration || 0),
    });
  }
  _sessionGeometryRuntimeFor(s)?.setOwnerGeneration(ownerGeneration);
  // Gate BEFORE the dedupe: a hidden tab must not burn the key it never acted on; the
  // on-visible backstop re-claims once the tab is visible.
  if (document.visibilityState !== 'visible'
      || !(state.activeTab === s._id || isSessionVisibleInSplit(s._id))) {
    s._geometryReclaimOnVisible = true;
    s._geometryReclaimOnVisibleSince = Date.now();
    return false;
  }
  const reclaimKey = `${ownerGeneration}:${leaseMeasurementId}`;
  if (s._terminalGeometryResetReclaimKeyV2 === reclaimKey) return false;
  s._terminalGeometryResetReclaimKeyV2 = reclaimKey;
  return _sendTerminalGeometryClaimV2(
    s,
    s._id || String(msg.id || ''),
    s._terminalGeometryClaimIntentV2 || 'activation',
  );
}
