const S = require('../state');
const sessionIds = require('@memda/shared/session-id.js'); // the ONE session-prefix decision (reads BOTH brands)
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const runCtm = require('./06-run-ctm');
const remoteTerminal = require('./13-remote-terminal');
const psmartRouting = require('./18-smart-routing');
const apiSession = require('./20-api-session');
const waitState = require('./30-wait-state');
const phandleKill = require('./39-handle-kill');
const sessionPayload = require('./44-session-payload');
const heartbeatToken = require('./46-heartbeat-token');
const refreshSession = require('./47-refresh-session');
// The standup "Waiting on you" overlay. It lives in its own module because
// lib/session-standup.js is size- and function-frozen; the snapshot builder below applies it.
const { applyOwnerQuestionsToStandup } = require('../../lib/owner-question-standup');
// One derivation of a standup response's shape, shared with its unit test.
const { standupResponseShape } = require('../../lib/standup-incremental');
// The ONE title resolver, so the standup snapshot's local card title is
// resolved from the SAME rule — and the same durable row — the desktop payload uses.
const { resolveTitleView, membershipForRow } = require('../../lib/session-title/policy');
const path = require('path');
const { homeEnv, homeDir } = require('@memda/shared/platform/fs-path.js');
const STANDUP_MATERIALIZED_REFRESH_AFTER_MS = 1500;
const STANDUP_MATERIALIZED_STALE_AFTER_MS = 10000;
const PROVIDER_MIN_RUNNING_HOLD_MS = 5000;



async function _applyStandupAttention(pairs, now = Date.now()) {
  for (const pair of pairs) {
    const attention = await psmartRouting._standupAttentionFor(pair.session, pair.summary || {}, now);
    if (!attention || attention.severity === 'none') continue;
    pair.session.attention = attention;
    if (pair.summary) pair.summary.attention = attention;
  }
}

function _recordFutureActivityTimestamp(session, field, value, info, source, now) {
  if (!session || !session.id || !info?.futureRejected) return;
  const key = `${session.id}:${field}`;
  const previous = S._futureActivityTimestampDiagnostics.get(key) || 0;
  if (previous && now - previous < S.FUTURE_ACTIVITY_DIAGNOSTIC_INTERVAL_MS) return;
  S._futureActivityTimestampDiagnostics.set(key, now);
  const details = {
    field,
    source: source || '',
    value: typeof value === 'number' ? value : String(value || ''),
    parsedAt: new Date(info.rawMs).toISOString(),
    serverNow: new Date(now).toISOString(),
    futureMs: Math.round(info.futureMs || 0),
  };
  wsOutbound.recordSessionDiagnostic(session.id, 'future-activity-timestamp-ignored', details);
  try {
    S.telemetry.track('session_future_activity_timestamp_ignored', {
      session_id: String(session.id || '').slice(0, 8),
      field,
      source: details.source,
      future_ms: details.futureMs,
    });
  } catch {}
  try {
    console.warn(
      `[session-time] ignored future ${field} for ${String(session.id || '').slice(0, 8)} ` +
      `(${details.futureMs}ms ahead, source=${details.source || 'unknown'})`
    );
  } catch {}
}

function _serverObservedTimeMs(value, now = Date.now(), session = null, field = 'activity', source = '') {
  const info = S.observedTimeInfo(value, now);
  if (info.futureRejected) _recordFutureActivityTimestamp(session, field, value, info, source, now);
  return info.ms;
}
// Session status truth: one ledger per session owns the verdict.

function _providerIdForSession(session) {
  if (!session) return '';
  return session._providerId || completeRestore._providerIdFromCmd(session.cmd || '');
}

// Convergence fingerprint + reason for an interactive selection card (ExitPlanMode plan
// approval, AskUserQuestion menu, permission prompt), or {fp:null} when no card is present.
// Anchored on the PROVEN, footer-agnostic classifiers — isPlanApprovalPrompt and
// evaluateWaitState's position-based choice/approval (which fire even when an 'esc to
// interrupt' composer footer is co-painted). It deliberately does NOT use the
// composer-gated isLiveApprovalPrompt, which is what defeated earlier render fixes. Shared
// by _sendCleanSnapshot (authoritative serialize) and the per-session detect closures so
// "is this frame a card" is decided identically on both sides. Expects ANSI-stripped text.
function _selectionCardFpForSession(session, cleanText) {
  try {
    return S.selectionCardForViewport({
      providerId: _providerIdForSession(session),
      viewportText: cleanText,
    }) || { fp: null, reason: null };
  } catch {
    return { fp: null, reason: null };
  }
}

function _sessionSupportsActiveTurnLifecycle(session) {
  if (!session) return false;
  if (session.type === 'memda') return true;
  const caps = S.getAgentCapabilities(session.agentType || session._providerId || completeRestore._providerIdFromCmd(session.cmd || ''));
  return !!(caps && caps.liveStatus && caps.agentType !== 'shell');
}

function _activeTurnObservedMs(value, now = Date.now(), session = null, field = 'activeTurn') {
  return _serverObservedTimeMs(value, now, session, field, 'active-turn') || 0;
}

// A wheel-forwarded repaint is not agent output (the classifier's mouse veto).
function _mouseProvokedNow(session, now) {
  return S.outputIsMouseProvoked({ lastMouseInputAtMs: session._lastMouseInputAt || 0, lastNonMouseInputAtMs: session._lastNonMouseInputAt || 0, nowMs: now });
}

// Whether generic words may release a detected wait: never a wheel repaint; with a structured source AND a precise busy
// line, only fresh busy-line evidence (an approval card repaint is words too). Wait release only, never a status.
function _wordsMayUnstickWait(session, now, hasAuthoritativeSource) {
  if (_mouseProvokedNow(session, now)) return false;
  if (!hasAuthoritativeSource) return true;
  let busyCapable = false;
  try { busyCapable = typeof S.getStateDetector(_providerIdForSession(session))?.textHasCodexBusyStatus === 'function'; } catch { /* expected: unknown provider has no precise busy channel */ }
  if (!busyCapable) return true;
  const busyAt = Number(session._lastBusyStatusAt) || 0;
  return !!(busyAt && (now - busyAt) < _providerRunningHoldMsForSession(session));
}

function _markServerSessionTurnOpen(session, timestamp = Date.now(), source = '', opts = null) {
  if (!_sessionSupportsActiveTurnLifecycle(session)) return 0;
  const ms = _activeTurnObservedMs(timestamp, Date.now(), session, 'activeTurnOpenedAt') || Date.now();
  if (!session._activeTurnOpen) {
    session._activeTurnStartedAt = ms;
  } else if (!session._activeTurnStartedAt) {
    session._activeTurnStartedAt = ms;
  }
  session._activeTurnOpen = true;
  session._activeTurnClosedAt = 0;
  session._activeTurnLastEvidenceAt = Math.max(
    _activeTurnObservedMs(session._activeTurnLastEvidenceAt, ms, session, 'activeTurnLastEvidenceAt'),
    ms
  );
  session._activeTurnSource = source || session._activeTurnSource || 'turn-open';
  // A terminal Enter is recorded by its input site (USER_SUBMIT / USER_INPUT); every other opener is
  // agent evidence and enters through _markServerSessionTurnEvidence.
  if (opts && opts.kind) S._recordStatusEvidence(session, opts.kind, ms, source, opts.meta);
  heartbeatToken._markHeartbeatDirty(session);
  _armTurnOutputQuietBackstop(session);
  return ms;
}

function _turnOutputQuietBackstopEligible(session) {
  if (!S.TURN_OUTPUT_QUIET_BACKSTOP_ENABLED) return false;
  if (!session || !session.id) return false;
  if (session.type === 'memda') return false;
  return _sessionSupportsActiveTurnLifecycle(session);
}

function _scheduleTurnOutputQuietBackstop(session, delayMs) {
  if (!session) return;
  session._turnOutputQuietBackstopTimer = setTimeout(
    () => _fireOrRearmTurnOutputQuietBackstop(session),
    Math.max(250, Number(delayMs) || S.TURN_OUTPUT_QUIET_BACKSTOP_MS),
  );
  session._turnOutputQuietBackstopTimer.unref?.();
}

function _clearTurnOutputQuietBackstop(session) {
  if (session && session._turnOutputQuietBackstopTimer) {
    clearTimeout(session._turnOutputQuietBackstopTimer);
    session._turnOutputQuietBackstopTimer = null;
  }
}

// Armed once per turn (from _markServerSessionTurnOpen, which every evidence path funnels
// through); it self-reschedules on fire instead of re-arming per output chunk, so the hot
// output path stays untouched — freshness comes from reading lastPtyActivity at fire time.
function _armTurnOutputQuietBackstop(session) {
  if (!_turnOutputQuietBackstopEligible(session)) return;
  if (session._turnOutputQuietBackstopTimer) return;
  _scheduleTurnOutputQuietBackstop(session, S.TURN_OUTPUT_QUIET_BACKSTOP_MS);
}

function _turnStallHasPendingInput(session) {
  return S._queueAutosendDirtySessions.has(String(session?.id || ''));
}

function _maybeAutoNudgeStalledTurn(session, now = Date.now()) {
  if (!session || !S.shouldAutoNudgeStalledTurn({
    now,
    stalledAt: session._turnStalledAt,
    thresholdMs: S.TURN_OUTPUT_QUIET_BACKSTOP_MS,
    hasPendingInput: _turnStallHasPendingInput(session),
    alreadyNudged: !!session._turnStallAutoNudged,
    enabled: S.STALL_AUTO_INTERRUPT,
  })) return false;
  const result = remoteTerminal._injectSessionInterrupt(session, 'auto-nudge');
  if (!result.ok) return false;
  session._turnStallAutoNudged = true;
  wsOutbound.recordSessionDiagnostic(session.id, 'stall-auto-nudge', {
    stalledAt: session._turnStalledAt,
    stalledMs: Math.max(0, now - Number(session._turnStalledAt || now)),
    pendingDurable: S._queueAutosendDirtySessions.has(session.id),
  });
  return true;
}


function _fireOrRearmTurnOutputQuietBackstop(session) {
  if (!session) return;
  session._turnOutputQuietBackstopTimer = null;
  if (S.sessions.get(session.id) !== session) return;
  const now = Date.now();
  if (!S.TURN_OUTPUT_QUIET_BACKSTOP_ENABLED || !_sessionSupportsActiveTurnLifecycle(session)
      || session.type === 'memda' || !S._statusLedgerVerdict(session)?.turn?.open || session._waitingForInput
      || session._exited || session._intentionalKill) return;
  S._fireLedgerStallBackstop(session, now);
}

function _markServerSessionTurnEvidence(session, timestamp = Date.now(), source = '', opts = null) {
  if (!_sessionSupportsActiveTurnLifecycle(session)) return 0;
  const ms = _markServerSessionTurnOpen(session, timestamp, source || 'turn-evidence');
  if (!ms) return 0;
  session._activeTurnLastEvidenceAt = Math.max(
    _activeTurnObservedMs(session._activeTurnLastEvidenceAt, ms, session, 'activeTurnLastEvidenceAt'),
    ms
  );
  session._activeTurnSource = source || session._activeTurnSource || 'turn-evidence';
  if (!(opts && opts.ledger === false && S._statusLedgerVerdict(session)?.status === 'stalled')) { session._turnStalledAt = 0; session._turnStallAutoNudged = false; }
  if (!(opts && opts.ledger === false)) {
    S._recordStatusEvidence(session, (opts && opts.kind) || S.statusRuntime.evidenceKindForSource(source), ms, source || 'turn-evidence');
  }
  heartbeatToken._markHeartbeatDirty(session);
  return ms;
}

function _markServerSessionHookActivity(session, timestamp = Date.now()) {
  if (!session || !session.id) return 0;
  session._lastHookActivityAt = timestamp;
  return _markServerSessionTurnEvidence(session, timestamp, 'hook-activity');
}

function _markServerSessionTurnClosed(session, timestamp = Date.now(), source = '', opts = null) {
  if (!_sessionSupportsActiveTurnLifecycle(session)) return 0;
  const ms = _activeTurnObservedMs(timestamp, Date.now(), session, 'activeTurnClosedAt') || Date.now();
  if (!(opts && opts.ledger === false)) {
    const ev = opts && opts.kind
      ? { kind: opts.kind, meta: opts.meta }
      : S.statusRuntime.closeEventForSource(source, { isBlockingWait: _standupIsBlockingWaitingReason });
    if (ev) S._recordStatusEvidence(session, ev.kind, ms, source || 'turn-closed', ev.meta);
  }
  session._activeTurnOpen = false;
  session._activeTurnClosedAt = ms;
  _clearTurnOutputQuietBackstop(session);
  session._activeTurnSource = source || session._activeTurnSource || 'turn-closed';
  session._turnStalledAt = 0;
  session._turnStallAutoNudged = false;
  heartbeatToken._markHeartbeatDirty(session);
  // Branch recheck (a `git checkout -b` most likely just landed), queue wake, auto-drive, routing refresh: fire-and-forget, never inside the request zone.
  S.runTurnClosedFanout(session, source, { runOutsideRequestZone: S._mainDbCensus.runOutsideRequestZone, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, scheduleBranchRecheck: refreshSession._scheduleBranchRecheck,
    wakeQueue: (id, why) => S.queueEngine.wake(id, why), autoDriveBlockedSubmissions: remoteTerminal._autoDriveBlockedSubmissions,
    scheduleSmartRoutingSummaryRefresh: (s, why) => psmartRouting._scheduleSmartRoutingSummaryRefresh(s.id, s, psmartRouting._smartRoutingAgentTypeForSession(s), why) });
  return ms;
}

function _providerRunningHoldMsForSession(session) {
  const providerId = _providerIdForSession(session);
  let detectorMs = 0;
  try {
    const detector = S.getStateDetector(providerId);
    detectorMs = Number(detector && detector.idleDebounceMs) || 0;
  } catch {
    // Unknown providers fall back to the conservative minimum running hold.
  }
  return Math.max(PROVIDER_MIN_RUNNING_HOLD_MS, detectorMs);
}

function _addMemdaPermissionCandidate(paths, filePath) {
  const raw = String(filePath || '').trim();
  if (!raw) return;
  try {
    paths.add(path.resolve(raw));
  } catch {}
}

// Delegates the common root order to memdaTranscript.transcriptRootCandidates,
// keeping only this process's own extra roots (dev dir / serverConfig data dir / the legacy
// MEMDA_SESSIONS_DIR constant) as higher-precedence candidates ahead of the shared default tail.
function _memdaTranscriptRootCandidates() {
  return S.memdaTranscript.transcriptRootCandidates(
    { ...process.env, ...homeEnv(S.serverConfig.HOME || homeDir()) },
    [
      S.MEMDA_SESSIONS_DIR,
      S.serverConfig.MEMDA_DEV_DIR ? path.join(S.serverConfig.MEMDA_DEV_DIR, 'sessions') : '',
      S.serverConfig.MEMDA_DATA_DIR ? path.join(S.serverConfig.MEMDA_DATA_DIR, 'sessions') : '',
    ],
  );
}

function _memdaSessionIdCandidates(session) {
  const ids = new Set();
  const add = (value) => {
    const id = String(value || '').trim();
    if (!id) return;
    // The id ITSELF plus each prefix + bare form (current first), and the bare alias only when the
    // id itself is bare -- exactly the old {id, prefixed-id} set, so tools is unchanged and a
    // carried legacy row still reaches its own file name.
    for (const spelling of sessionIds.sessionIdSpellings(id)) ids.add(spelling);
  };
  add(session?.id);
  add(session?.agentSessionId);
  add(session?.chatSessionId);
  return [...ids];
}

function _memdaCwdCandidates(session, agentRows = []) {
  const cwds = new Set();
  const add = (value) => {
    const cwd = String(value || '').trim();
    if (cwd) cwds.add(cwd);
  };
  add(session?.cwd);
  add(session?.project);
  add(session?.projectPath);
  add(session?.worktree_path);
  for (const row of agentRows) {
    add(row?.project_path || row?.projectPath);
    add(row?.cwd);
  }
  return [...cwds];
}

function _memdaPendingPermissionCandidatePaths(session, identity) {
  if (!session || session.type !== 'memda') return [];
  const paths = new Set();
  const ids = new Set(_memdaSessionIdCandidates(session));
  const agentRows = Array.isArray(identity?.agentWorkspaces) ? identity.agentWorkspaces : [];

  _addMemdaPermissionCandidate(paths, session.jsonlPath);
  _addMemdaPermissionCandidate(paths, identity?.primaryJsonlPath);
  for (const id of identity?.agentSessionIds || []) {
    const cleanId = String(id || '').trim();
    if (!cleanId) continue;
    for (const spelling of sessionIds.sessionIdSpellings(cleanId)) ids.add(spelling);
  }

  const roots = _memdaTranscriptRootCandidates();
  for (const id of ids) {
    for (const root of roots) {
      _addMemdaPermissionCandidate(paths, path.join(root, `${id}.jsonl`));
    }
  }

  const cwds = _memdaCwdCandidates(session, [
    ...agentRows,
    { projectPath: identity?.primaryProjectPath },
    { projectPath: identity?.ctmProjectPath, cwd: identity?.ctmCwd },
  ]);
  for (const cwd of cwds) {
    let slug = '';
    try { slug = S.ctmProjectPaths.projectSlug(cwd); } catch { slug = ''; }
    if (!slug) continue;
    for (const id of ids) {
      for (const root of roots) {
        _addMemdaPermissionCandidate(paths, path.join(root, slug, `${id}.jsonl`));
      }
    }
  }
  return [...paths].slice(0, 256);
}

async function _refreshMemdaPendingPermissionsOffThread(snapshot) {
  const memdaSessions = (Array.isArray(snapshot) ? snapshot : [])
    .filter((session) => session?.id && session.type === 'memda');
  if (memdaSessions.length === 0) return true;
  try {
    const ids = memdaSessions.map((session) => String(session.id));
    const identityResult = await runCtm._runReadPoolOp('getSessionIdentitiesCompact', {
      dbPath: S.dbModule.getDbPath(),
      ids,
    }, { timeoutMs: 5000, telemetryReason: 'memda-permission-identities' });
    const identities = identityResult?.identities || {};
    const result = await runCtm._runReadPoolOp('readMemdaPendingPermissions', {
      items: memdaSessions.map((session) => ({
        sessionId: session.id,
        paths: _memdaPendingPermissionCandidatePaths(session, identities[session.id]),
      })),
    }, { timeoutMs: 10_000, telemetryReason: 'memda-pending-permissions' });
    const byId = new Map((Array.isArray(result?.rows) ? result.rows : [])
      .map((row) => [String(row?.sessionId || ''), row?.pending || null]));
    const observedAt = Date.now();
    for (const session of memdaSessions) {
      session._memdaPendingPermissionSnapshot = {
        pending: byId.get(String(session.id)) || null,
        observedAt,
        // Stamped ONLY on this successful-refresh path (never in the
        // catch below), so a failed/timed-out refresh leaves the previous
        // refreshedAt in place and isMemdaPermissionSnapshotFresh reads it as
        // stale. A timed-out refresh that left no trace would deny the
        // watchdog's exemption any way to know evidence was unavailable.
        refreshedAt: observedAt,
      };
    }
    return true;
  } catch (error) {
    console.error('[memda-permission] projection refresh failed:', error?.message || error);
    return false;
  }
}

function _memdaPendingPermissionProjection(session, now = Date.now()) {
  const pending = session?._memdaPendingPermissionSnapshot?.pending || null;
  if (!pending) return null;
  const observedAt = _serverObservedTimeMs(
    pending.timestamp || session?._waitingForInputAt || session?.lastActivity,
    now,
    session,
    'memdaPendingPermissionAt',
    'memda-transcript'
  );
  return {
    waitingForInput: true,
    waitingReason: 'approval',
    waitingForInputAt: observedAt || now,
    pendingPermission: pending,
  };
}

function _standupWaitingReason(sessionId, session) {
  return String(session?._waitingForInputReason || S.idleNotifyState.get(sessionId)?.reason || '').toLowerCase();
}

// Single definition shared with the client + standup classifier via session-phase.js.
function _standupIsBlockingWaitingReason(reason) {
  // The Claude Code
  // auto-mode billing notice is a BLOCKING wait — a queued prompt typed into it lands in the dialog
  // and its trailing `\r` answers it blind. public/js/session-phase.js is deliberately NOT changed
  // (no public/ edit): the browser reaches Needs you through the generic `waiting` projection, so
  // this server-side arm is what holds the queue.
  const normalized = String(reason || '').toLowerCase();
  if (normalized === 'notice') return true;
  // A generic `dialog` wait is BLOCKING
  // for the same reason — the screen is holding a tool call until a key is pressed, and a queued prompt's
  // trailing `\r` would answer it blind. Also mirrored in public/js/session-phase.js (the client's arm).
  if (normalized === 'dialog') return true;
  return S.SessionPhase.isBlockingWaitingReason(reason);
}

function _standupHasRecentNonResolvingInput(session) {
  return !!(session?._waitingForInput &&
    session._lastNonResolvingWaitingInputAt &&
    (!session._lastWaitingResolveInputAt ||
      session._lastNonResolvingWaitingInputAt > session._lastWaitingResolveInputAt));
}

function _restartGuardBlocksWaitingForInput(sessionId, session, now = Date.now()) {
  if (completeRestore._isServerWaitingForInput(sessionId, session, now)) {
    return _standupIsBlockingWaitingReason(_standupWaitingReason(sessionId, session));
  }
  const verdict = session && session.type !== 'memda' ? S._statusLedgerVerdict(session, now) : null;
  if (!verdict || verdict.status !== 'needs_you') return false;
  try { if (waitState._waitStateGet(sessionId, session)) return true; } catch { /* expected: wait store unavailable means no evidence */ }
  const buf = S.autoApprovalBuffers.get(sessionId);
  if (buf && (buf.reviewing || buf._workerPending || buf.manualReview)) return true;
  return (now - (Number(verdict.since) || 0)) <= S.LEDGER_WAITING_INPUT_GRACE_MS;
}

function _standupLiveStatusForSession(session, now = Date.now()) {
  return _standupLiveStatusWithReasonForSession(session, now).status;
}

function _detectBackgroundAgentsCount(session, data) {
  try {
    const providerId = session?._providerId || completeRestore._providerIdFromCmd(session?.cmd || '');
    const detector = S.getStateDetector(providerId);
    return Number(detector?.detectBackgroundAgentsActive?.(data)?.count || 0) || 0;
  } catch { return 0; }
}

function _markBackgroundAgentsEvidence(session, data, now = Date.now()) {
  if (!S.CTM_BACKGROUND_AGENTS_RUNNING || !session) return false;
  const count = _detectBackgroundAgentsCount(session, data);
  if (!count) return false;
  const ledger = session._statusLedger; // a declared set implies the ledger already exists
  if (ledger && ledger.backgroundDeclared === true) {
    // A declared set outranks the screen; the detector only leaves a parity row (per session per 10 min).
    const view = ledger.backgroundView(now);
    const declaredTypes = view ? Object.keys(view.types || {}) : [];
    const covered = declaredTypes.some((t) => t === 'subagent' || t === 'workflow' || t === 'teammate');
    if (!covered && now - (Number(session._backgroundParityAt) || 0) >= S.BACKGROUND_PARITY_INTERVAL_MS) {
      session._backgroundParityAt = now;
      wsOutbound.recordSessionDiagnostic(session.id, 'status-background-parity', { screenCount: count, declaredTypes });
    }
    return false;
  }
  session._backgroundAgentsAt = now;
  session._backgroundAgentsCount = count;
  S._recordStatusEvidence(session, S.STATUS_EVIDENCE.AGENT_BACKGROUND_WORK, now, 'background-agents');
  return true;
}

// Non-verdict consumers only (park blocker, hasBackgroundShell row field); the verdict reads the ledger.
function _backgroundAgentsActive(session, now = Date.now()) {
  if (!S.CTM_BACKGROUND_AGENTS_RUNNING) return false;
  const seenAt = Number(session?._backgroundAgentsAt || 0) || 0;
  return !!(seenAt && now - seenAt < S.BACKGROUND_AGENTS_HOLD_MS);
}




// The whole non-Memda spine is the ledger verdict. Memda chat tabs have no PTY and own no ledger:
// a non-generating chat is available for the next message, not blocked waiting for operator input.
function _standupLiveStatusWithReasonForSession(session, now = Date.now()) {
  if (!session) return { status: '', reason: '' };
  if (session.type === 'memda') {
    if (_memdaPendingPermissionProjection(session, now)) return { status: 'waiting_input', reason: 'memda:pending-permission' };
    if (completeRestore._isServerWaitingForInput(session.id, session, now)) return { status: 'waiting_input', reason: 'memda:waiting-input' };
    return session.abortController
      ? { status: 'running', reason: 'memda:generating' }
      : { status: 'idle', reason: 'memda:idle' };
  }
  return S._ledgerLiveStatus(session, S._statusLedgerVerdict(session, now), now);
}

// True while the turn is open: the ledger verdict; a Memda tab (no ledger) while its stream runs.
function _sessionHasOpenTurn(session, now = Date.now()) {
  if (!session) return false;
  if (session.type === 'memda') return !!session.abortController;
  const verdict = S._statusLedgerVerdict(session, now);
  return !!(verdict && verdict.turn && verdict.turn.open);
}

// --- Session phase projection (redesign) ---
// The ledger verdict is the one status input: it is seeded as a HIGH-confidence condition and
// SessionPhase.derivePhase() maps it to the phase string; nothing else decides status.

function _mapLiveStatusToPhase(liveStatus) {
  switch (String(liveStatus || '')) {
    case 'running': return 'running';
    case 'waiting_input': return 'needs_you';
    case 'needs_you': return 'needs_you';
    case 'stalled': return 'needs_you';
    case 'unknown': return 'idle'; // Unknown is not rendered yet; until it is, the phase floor is idle
    case 'resuming': return 'resuming';
    case 'idle': return 'idle';
    case 'exited': return 'exited';
    default: return '';
  }
}

// Returns { phase, cls, source, confidence, reason } or null for no-PTY/empty.
function _sessionPhaseProjection(session, now, liveStatus, liveStatusReason) {
  if (!session) return null;
  try {
    const status = typeof liveStatus === 'string'
      ? liveStatus
      : _standupLiveStatusForSession(session, now);
    const reason = liveStatusReason != null
      ? liveStatusReason
      : (_standupLiveStatusWithReasonForSession(session, now).reason || '');

    const conditions = [];

    // Seed the server's considered verdict as the HIGH-confidence spine.
    const verdictPhase = _mapLiveStatusToPhase(status);
    if (verdictPhase) {
      const waitKind = /^waiting:(.*)$/.exec(reason || '');
      const blocking = verdictPhase === 'needs_you' &&
        _standupIsBlockingWaitingReason(waitKind ? waitKind[1] : _standupWaitingReason(session.id, session));
      conditions.push(S.SessionPhase.condition(verdictPhase, S.SessionPhase.CONFIDENCE.HIGH, now,
        `server:${reason || status}`, blocking ? { blocking: true } : null));
    }
    // Weakest floor so a live session with no positive signal reads idle, not unknown.
    if (remoteTerminal._isLiveTerminalSession(session)) {
      conditions.push(S.SessionPhase.condition('idle', S.SessionPhase.CONFIDENCE.LOW, now, 'default-idle'));
    }
    if (!conditions.length) return null;

    const derived = S.SessionPhase.derivePhase(conditions, { now });
    if (!derived.phase) return null;

    const looping = !!(derived.reason && /looping:scheduled-wake/.test(derived.reason));
    const loopingWake = looping ? completeRestore._sessionScheduledWake(session) : null;
    return {
      phase: derived.phase,
      cls: S.SessionPhase.phaseToCls(derived.phase),
      source: derived.source,
      confidence: derived.confidence,
      reason: status === 'stalled' ? 'stalled' : derived.reason,
      looping,
      loopingUntil: loopingWake ? loopingWake.at : 0,
    };
  } catch (e) {
    wsOutbound.recordSessionDiagnostic(session.id || '', 'phase-projection-failed', { error: e && e.message ? e.message : String(e || '') });
    return null;
  }
}

// The phone card showed the RUNTIME label (`Claude Code: /tmp/proj-a`) where
// the desktop sidebar shows the stored durable title, for the two ways a LOCAL card is built without a
// live in-memory session: (a) a deferred-restore placeholder registered with only its runtime label
// (`_createDeferredRestoreSession` → `label: task.label`) and rendered through the lightweight payload
// (which skips the cold title read — `_activeSessionTitleFallback`, source 'default', rank 10); and (b) a
// startup-task seed placeholder (`startupTaskPlaceholderSession` sets `label` but no `titleSource`, so
// its view resolved rank 0 → empty text). Resolve every LOCAL card from the durable row with ONE batched
// read — the same read, and the same resolver, the desktop payload uses — so the card carries the same
// title view the desktop carries. A BOX row is skipped: it is not on this host and its title belongs to its own
// machine. Called AFTER the seed/remote appends so both local shapes are covered; a row with no durable
// title keeps the view its payload already computed. Extracted from _buildStandupSnapshot to stay under
// that function's own-line budget.
function _stampLocalCardTitles(activeSessions) {
  if (typeof S.dbModule.getSessionTitlesByIds !== 'function') return;
  try {
    const localSessions = activeSessions.filter((s) => s && !String(s.machine || '').trim());
    const titlesById = localSessions.length
      ? S.dbModule.getSessionTitlesByIds(localSessions.map((s) => s.id || s.sessionId).filter(Boolean))
      : null;
    for (const session of localSessions) {
      const info = titlesById?.get?.(String(session.id || session.sessionId || ''));
      const stored = String(info?.title || '').trim();
      if (!stored) continue;
      const titleView = resolveTitleView(
        { title: stored, title_source: info.titleSource || '', user_renamed: info.userRenamed ? 1 : 0 },
        membershipForRow(session),
      );
      if (!titleView.text) continue;
      session.label = titleView.text;
      session.title = titleView.text;
      session.displayTitle = titleView.text;
      session.titleSource = titleView.source;
      session.titleView = titleView;
    }
  } catch (e) {
    console.error('[standup] durable local-title read error:', e.message);
  }
}

async function _buildStandupSnapshot(options = {}) {
  const forceRefresh = options.forceRefresh === true;
  const includeTimeline = options.includeTimeline !== false;
  const includeAttention = options.includeAttention !== false;
  if (forceRefresh) {
    await phandleKill._refreshSessionWorktreeStatusCache({ force: true });
  } else {
    phandleKill._refreshSessionWorktreeStatusCache().catch(() => {});
  }
  const source = psmartRouting._standupStreamSource();
  let statuses = [];
  if (source && typeof source.getAllStatuses === 'function') {
    try { statuses = source.getAllStatuses(); } catch (e) { console.error('[standup] status snapshot error:', e.message); }
  }

  const summaries = [];
  const standupPairs = [];
  const now = Date.now();
  const activeSessions = [];
  // The machine tag inputs, computed ONCE per rebuild (cheap: the registry's TTL
  // snapshot). With ZERO registered machines nothing below changes a byte — no key is stamped on a
  // local card and no remote card is appended — mirroring mergeSessionRows' byte-identity rule.
  const machineTags = S.remoteMachineCatalog.machineTagInputs();
  const machinesRegistered = machineTags.machines.length > 0;
  // The ONE local machine stamp. Both the live cards (below) and the startup-task
  // placeholders (the placeholders used to be pushed UNSTAMPED, so the phone's self chip fell back
  // to the literal "This Mac") spread this SAME object, so a placeholder can never disagree with a live
  // card about which machine owns it. null with zero registered machines — the byte-identity rule.
  const selfStamp = machinesRegistered
    ? { machine: '', machineName: machineTags.selfName || '', machineHealth: '', machineSelf: !!machineTags.selfName }
    : null;
  // The serving machine's OWN identity, so the phone labels the box it is talking to without
  // guessing from the URL host (an alias) or the OS. `displayName` is the catalog's self name (the
  // canonical manifest build: machine_self.displayName, else HOSTNAME); `os` is informational only —
  // no label branches on it. `localIds[0]` is this host's own minted instance id.
  const selfIdentity = machinesRegistered
    ? {
        instanceId: String((Array.isArray(machineTags.localIds) && machineTags.localIds[0]) || ''),
        displayName: String(machineTags.selfName || ''),
        os: String(process.platform || ''),
      }
    : null;

  // Split the per-session work into a cheap synchronous pass (everything below is
  // in-memory/sync) and the one slow await — the timeline-summary lookup. Sequentially
  // awaiting that per session stretched a cold-cache rebuild linearly with session count
  // (widening the boot-window race); a small worker pool bounds the wall-clock cost while a
  // per-session timeout degrades to the raw stream summary (mergeTimelineSummaries already
  // tolerates a null timeline side) instead of letting one slow session hold up the batch.
  const sessionDescriptors = Array.from(S.sessions.values(), (session) => {
    const payload = sessionPayload._sessionPayload(session, { lightweight: true });
    const agentSessionId = payload.agentSessionId || session._claudeSessionId || null;
    const timelineIdentity = apiSession._resolveSessionTimelineIdentity(payload.id);
    const rawSummary = psmartRouting._standupSummaryFor(source, payload.id, agentSessionId, timelineIdentity);
    return { session, payload, agentSessionId, timelineIdentity, rawSummary };
  });
  const timelineSummaries = includeTimeline
    ? await S.runWithConcurrency(sessionDescriptors, S.STANDUP_TIMELINE_SUMMARY_CONCURRENCY, async (d) => {
        try {
          return await S.withTimeout(
            psmartRouting._cachedTimelineSummaryForStandup(d.payload.id, d.timelineIdentity, d.rawSummary),
            S.STANDUP_TIMELINE_SUMMARY_TIMEOUT_MS,
            null,
          );
        } catch (e) {
          console.error('[standup] timeline summary error:', e.message);
          return null;
        }
      })
    : sessionDescriptors.map(() => null);

  for (let i = 0; i < sessionDescriptors.length; i++) {
    const { session, payload, agentSessionId, timelineIdentity, rawSummary } = sessionDescriptors[i];
    const timelineSummary = timelineSummaries[i];
    const rawMergedSummary = S.mergeTimelineSummaries(rawSummary, timelineSummary);
    let summary = rawMergedSummary ? {
      ...rawMergedSummary,
      ctmSessionId: rawMergedSummary.ctmSessionId || payload.id,
      agentSessionId: rawMergedSummary.agentSessionId || agentSessionId || timelineIdentity?.agentSessionIds?.[0] || null,
      sessionId: rawMergedSummary.sessionId || rawMergedSummary.agentSessionId || agentSessionId || payload.id,
    } : null;
    if (summary && rawSummary && timelineSummary) {
      summary.summarySources = [
        rawSummary.summaryLookupId ? `stream:${rawSummary.summaryLookupId}` : 'stream',
        timelineSummary.timelineSource || 'conversation-timeline',
      ];
    }
    if (summary) summaries.push(summary);
    const memdaPendingPermission = _memdaPendingPermissionProjection(session, now);
    // Authoritative liveness: a session is "active" to remote clients only when it
    // actually has a live PTY. After a Mac restart, prior sessions sit in the map as
    // deferred placeholders (ptyProcess:null) until something resumes them — flagging
    // those as active made the phone hide its Activate affordance while every send was
    // still rejected `session_not_live`. Tell the truth so the phone can offer to
    // activate (revive) the deferred session instead of retrying into a dead end.
    const terminalLive = remoteTerminal._isLiveTerminalSession(session);
    const restoreDeferred = !!session._restoreDeferred && !terminalLive;
    const activationPending = !terminalLive && S._pendingRemoteSubmissionsBySession.has(session.id);
    const live = memdaPendingPermission ? null : _standupLiveStatusWithReasonForSession(session, now);
    const standupSession = {
      ...payload,
      activeCtmSession: terminalLive,
      active_ctm_session: terminalLive,
      runtimeActive: terminalLive,
      runtime_active: terminalLive,
      terminalLive,
      terminal_live: terminalLive,
      restoreDeferred,
      restore_deferred: restoreDeferred,
      activationPending,
      activation_pending: activationPending,
      standupStatus: live ? live.status : 'waiting_input',
      backgroundWork: live?.verdict?.background || null,
      statusReason: live?.reason || '',
      waitingForInput: memdaPendingPermission ? true : completeRestore._isServerWaitingForInput(session.id, session),
      waitingForInputAt: memdaPendingPermission?.waitingForInputAt || session._waitingForInputAt || null,
      waitingReason: memdaPendingPermission?.waitingReason || session._waitingForInputReason || '',
      // A LOCAL card carries the routing fields — machineName = this box's own name
      // — but only once a machine is registered, so a single-machine hub's card keeps its earlier key set.
      ...(selfStamp || {}),
    };
    activeSessions.push(standupSession);
    standupPairs.push({ session: standupSession, summary });
  }

  // Union the durable startup-task catalog into the snapshot so the Overview's corpus
  // matches the sidebar's (DB-backed, /api/recent-sessions) from the very first snapshot after
  // boot, instead of only catching up ~13s later as the in-memory map fills. Read
  // dynamically (not cached at module load) so the kill switch takes effect without a
  // restart. These blocks hold the rebuild's only synchronous DB reads — the task list, the seed's own
  // batched durable-title read (the sidebar's ctm_sessions title), and the LOCAL card-title
  // read below — inside the materialized rebuild (already off the hot per-request path; see
  // _standupSnapshotForRequest).
  if (S.isStandupStartupTaskSeedEnabled(process.env)) {
    try {
      const startupTasks = S.dbModule.listStartupTasks();
      for (const placeholder of S.selectUnmatchedStartupTaskPlaceholders(activeSessions, startupTasks, S.dbModule.getSessionTitlesByIds)) {
        // The SAME local stamp a live card carries, through the ONE `selfStamp` helper —
        // an unstamped placeholder made the phone's self chip fall back to a literal.
        const card = selfStamp ? { ...placeholder, ...selfStamp } : placeholder;
        activeSessions.push(card);
        standupPairs.push({ session: card, summary: null });
      }
    } catch (e) {
      console.error('[standup] startup-task seed error:', e.message);
    }
  }

  // The box sessions. A LOCAL id always wins (the same rule mergeSessionRows enforces):
  // an id already present — a live session or a startup-task placeholder — is never re-added. A
  // remote card is classified from the box row's OWN status fields (lib/session-standup.js
  // remoteStandupSession); no local PTY helper is ever consulted for a session this host does not
  // own, and it carries no local stream summary (summary: null). Deliberately NOT pushed into
  // standupPairs: attention classification reads local scrollback/terminal state by session id.
  if (machinesRegistered) {
    const seenIds = new Set();
    for (const session of activeSessions) {
      const id = String(session?.id || session?.sessionId || '').trim();
      if (id) seenIds.add(id);
    }
    for (const row of S.remoteMachineCatalog.remoteRows()) {
      const id = String(row?.id || row?.sessionId || '').trim();
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      activeSessions.push(S.remoteStandupSession(row));
    }
  }

  // Stamp every LOCAL card's title from its durable row (see _stampLocalCardTitles).
  // Placed after the seed/remote appends so a deferred-restore placeholder AND a startup-task seed
  // placeholder are both covered.
  _stampLocalCardTitles(activeSessions);

  if (includeAttention) await _applyStandupAttention(standupPairs, now);

  const snapshot = S.buildSessionStandupSnapshot({
    sessions: activeSessions,
    summaries,
    statuses,
    now,
  });
  // A session with open owner questions says so on its card. The reader is the SAME
  // store instance the owner-question routes write through (lib/api/programs.js exposes it as a getter
  // because configure() runs after this module loads), reached lazily; `openSummary` is the store's
  // in-memory map, so this materialized rebuild never turns into one SQLite read per session. The
  // helper is fail-open, and the try keeps a store-module load failure from escaping either.
  applyOwnerQuestionsToStandup(snapshot, (sessionId) => {
    try {
      return require('../../lib/api/programs').ownerQuestions?.openSummary(sessionId) || [];
    } catch (error) {
      console.error('[standup] open owner questions read failed:', (error && error.message) || error);
      return [];
    }
  }, now);
  // An honest boot-window snapshot instead of a silent partial one — `expected` is
  // cached once at boot (the same startup-task count boot restore consumes), `registered` is
  // the live in-memory count. The client shows a "Restoring… N of M" banner while these
  // differ and _restoreInProgress is true.
  return {
    ...snapshot,
    // The ENABLED
    // registered boxes (`{instanceId, displayName, health}`) ride the snapshot so the phone's box
    // filter can show a box that has no sessions at all — otherwise such a box vanishes. Omitted entirely when
    // none are registered, so a machine-less install's bytes are exactly what they were (the same
    // byte-identity rule `machineTags` above is computed under).
    ...(machinesRegistered ? { machines: machineTags.machines } : {}),
    // The serving machine's own identity (`{instanceId, displayName, os}`) rides
    // the snapshot next to `machines`, so the phone names THIS box from the server's own truth instead
    // of a literal or the URL host. Omitted when nothing is registered (byte-identity rule above).
    ...(selfIdentity ? { self: selfIdentity } : {}),
    restore: {
      inProgress: S._restoreInProgress,
      expected: S._standupExpectedSessionCount,
      registered: S.sessions.size,
    },
  };
}

function _storeStandupMaterializedSnapshot(snapshot, options = {}) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const now = Date.now();
  S._standupMaterialized.snapshot = {
    ...snapshot,
    snapshotSource: options.source || S._standupMaterialized.source || 'materialized',
  };
  S._standupMaterialized.updatedAt = now;
  S._standupMaterialized.source = options.source || 'materialized';
  S._standupMaterialized.dirty = options.dirty === true;
  S._standupMaterialized.dirtyReason = options.dirtyReason || '';
  S._standupMaterialized.lastError = null;
  return S._standupMaterialized.snapshot;
}

async function _refreshStandupMaterializedSnapshot(options = {}) {
  if (S._standupMaterialized.refreshPromise) return S._standupMaterialized.refreshPromise;
  S._standupMaterialized.refreshPromise = (async () => {
    const previousSnapshot = S._standupMaterialized.snapshot;
    const snapshot = await _buildStandupSnapshot({
      forceRefresh: options.force === true,
      includeTimeline: true,
      includeAttention: true,
    });
    const stored = _storeStandupMaterializedSnapshot(snapshot, {
      source: 'materialized',
      dirty: false,
    });
    // This is the push half of the freshness fix — without it, nothing ever tells an
    // already-open Overview tab that a background rebuild finished (the client's own
    // onDataChanged('standup') handler is the pull trigger; see public/index.html). Broadcast
    // only when the rebuild actually changed something: an identical rebuild (a dirty-mark
    // that turned out to be a no-op) must stay silent, or refresh -> broadcast -> client
    // refetch -> dirty-mark -> refresh would cycle forever.
    if (S.snapshotRevisionChanged(previousSnapshot, stored)) {
      sessionPayload.broadcastDataChanged('standup', 'refreshed');
    }
    return stored;
  })();
  try {
    return await S._standupMaterialized.refreshPromise;
  } catch (e) {
    S._standupMaterialized.lastError = {
      message: e?.message || String(e || 'standup refresh failed'),
      at: new Date().toISOString(),
    };
    throw e;
  } finally {
    S._standupMaterialized.refreshPromise = null;
    if (S._standupMaterialized.rerunAfterRefresh) { S._standupMaterialized.rerunAfterRefresh = false; _scheduleStandupMaterializedRefresh('rerun-after-inflight', 0, { markDirty: true }); }
  }
}

function _scheduleStandupMaterializedRefresh(reason = 'scheduled', delayMs = 0, options = {}) {
  if (options.markDirty) {
    psmartRouting._markStandupMaterializedDirty(reason);
  } else if (reason) {
    S._standupMaterialized.dirtyReason = S._standupMaterialized.dirtyReason || reason;
  }
  if (options.markDirty && S._standupMaterialized.refreshPromise) S._standupMaterialized.rerunAfterRefresh = true;
  if (S._standupMaterialized.refreshPromise || S._standupMaterialized.refreshTimer) return;
  S._standupMaterialized.refreshTimer = setTimeout(() => {
    S._standupMaterialized.refreshTimer = null;
    _refreshStandupMaterializedSnapshot({ reason }).catch((e) => {
      console.warn('[standup] background refresh failed:', e?.message || e);
    });
  }, Math.max(0, Number(delayMs) || 0));
}

async function _standupSnapshotForRequest(options = {}) {
  const forceRefresh = options.forceRefresh === true;
  if (forceRefresh) {
    const snapshot = await _refreshStandupMaterializedSnapshot({ force: true, reason: 'force' });
    return { snapshot, stale: false, refreshing: false, source: 'materialized' };
  }

  const now = Date.now();
  const cached = S._standupMaterialized.snapshot;
  const ageMs = psmartRouting._standupMaterializedAgeMs(now);
  if (cached) {
    if (S._standupMaterialized.dirty || ageMs > STANDUP_MATERIALIZED_REFRESH_AFTER_MS) {
      _scheduleStandupMaterializedRefresh(S._standupMaterialized.dirtyReason || 'stale', 0);
    }
    return {
      snapshot: cached,
      stale: S._standupMaterialized.dirty || ageMs > STANDUP_MATERIALIZED_STALE_AFTER_MS,
      refreshing: !!(S._standupMaterialized.refreshPromise || S._standupMaterialized.refreshTimer),
      source: S._standupMaterialized.source || 'materialized',
    };
  }

  const snapshot = await _buildStandupSnapshot({
    forceRefresh: false,
    includeTimeline: false,
    includeAttention: false,
  });
  _storeStandupMaterializedSnapshot(snapshot, {
    source: 'bootstrap-fast',
    dirty: true,
    dirtyReason: 'bootstrap-refresh',
  });
  _scheduleStandupMaterializedRefresh('bootstrap-refresh', 0);
  return { snapshot, stale: true, refreshing: true, source: 'bootstrap-fast' };
}

function _standupResponseFromSnapshot(snapshot, since, meta = {}) {
  const payload = S._standupIncrementalCache.buildResponse(snapshot, since);
  const ageMs = psmartRouting._standupMaterializedAgeMs();
  return {
    ...payload,
    stale: !!meta.stale,
    refreshing: !!meta.refreshing,
    snapshotSource: meta.source || snapshot?.snapshotSource || '',
    cacheAgeMs: ageMs,
    lastRefreshError: S._standupMaterialized.lastError || null,
    // Read from the full materialized `snapshot`, not `payload` — the incremental
    // cache's "unchanged"/"changed" response shapes only carry a subset of top-level fields,
    // and restore progress must survive every response shape, not just the rare full one.
    restore: snapshot?.restore || null,
    // The same rule for the ENABLED boxes — the box list must survive the
    // "unchanged" shape too, or the chips would vanish from a phone that is merely polling. Omitted
    // when no box is registered, so a machine-less install's bytes are unchanged.
    ...(Array.isArray(snapshot?.machines) && snapshot.machines.length ? { machines: snapshot.machines } : {}),
    // The SAME rule for the serving machine's OWN identity — every response shape that
    // carries `machines` must carry `self` too, from the full snapshot. A phone whose first read after
    // a reload/restore is an incremental `?since=` (its cached revision) would otherwise never learn
    // this machine's name and the self chip would read "This computer" while the peer chips are named.
    ...(snapshot?.self ? { self: snapshot.self } : {}),
  };
}

async function apiSessionStandup(req, res, url) {
  try {
    const forceRefresh = url.searchParams.get('force') === '1';
    const { snapshot, stale, refreshing, source } = await _standupSnapshotForRequest({ forceRefresh });
    const since = url.searchParams.get('since') || '';
    const payload = _standupResponseFromSnapshot(snapshot, since, { stale, refreshing, source });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'private, no-cache',
      'ETag': `"standup-${payload.revision}"`,
      'X-CTM-Standup-Revision': payload.revision || '',
      // Make the delta-versus-full decision visible on the wire — unchanged /
      // delta / full, the same shape stats() counts.
      'X-CTM-Standup-Shape': standupResponseShape(payload),
      'X-CTM-Standup-Stale': payload.stale ? '1' : '0',
    });
    res.end(JSON.stringify(payload));
  } catch (e) {
    console.error('[standup] snapshot error:', e.stack || e.message || e);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message || 'standup snapshot failed' }));
  }
}
exports._applyStandupAttention = _applyStandupAttention;
exports._recordFutureActivityTimestamp = _recordFutureActivityTimestamp;
exports._serverObservedTimeMs = _serverObservedTimeMs;
exports._providerIdForSession = _providerIdForSession;
exports._selectionCardFpForSession = _selectionCardFpForSession;
exports._sessionSupportsActiveTurnLifecycle = _sessionSupportsActiveTurnLifecycle;
exports._activeTurnObservedMs = _activeTurnObservedMs;
exports._mouseProvokedNow = _mouseProvokedNow;
exports._wordsMayUnstickWait = _wordsMayUnstickWait;
exports._markServerSessionTurnOpen = _markServerSessionTurnOpen;
exports._turnOutputQuietBackstopEligible = _turnOutputQuietBackstopEligible;
exports._scheduleTurnOutputQuietBackstop = _scheduleTurnOutputQuietBackstop;
exports._clearTurnOutputQuietBackstop = _clearTurnOutputQuietBackstop;
exports._armTurnOutputQuietBackstop = _armTurnOutputQuietBackstop;
exports._turnStallHasPendingInput = _turnStallHasPendingInput;
exports._maybeAutoNudgeStalledTurn = _maybeAutoNudgeStalledTurn;
exports._fireOrRearmTurnOutputQuietBackstop = _fireOrRearmTurnOutputQuietBackstop;
exports._markServerSessionTurnEvidence = _markServerSessionTurnEvidence;
exports._markServerSessionHookActivity = _markServerSessionHookActivity;
exports._markServerSessionTurnClosed = _markServerSessionTurnClosed;
exports._providerRunningHoldMsForSession = _providerRunningHoldMsForSession;
exports._addMemdaPermissionCandidate = _addMemdaPermissionCandidate;
exports._memdaTranscriptRootCandidates = _memdaTranscriptRootCandidates;
exports._memdaSessionIdCandidates = _memdaSessionIdCandidates;
exports._memdaCwdCandidates = _memdaCwdCandidates;
exports._memdaPendingPermissionCandidatePaths = _memdaPendingPermissionCandidatePaths;
exports._refreshMemdaPendingPermissionsOffThread = _refreshMemdaPendingPermissionsOffThread;
exports._memdaPendingPermissionProjection = _memdaPendingPermissionProjection;
exports._standupWaitingReason = _standupWaitingReason;
exports._standupIsBlockingWaitingReason = _standupIsBlockingWaitingReason;
exports._standupHasRecentNonResolvingInput = _standupHasRecentNonResolvingInput;
exports._restartGuardBlocksWaitingForInput = _restartGuardBlocksWaitingForInput;
exports._standupLiveStatusForSession = _standupLiveStatusForSession;
exports._detectBackgroundAgentsCount = _detectBackgroundAgentsCount;
exports._markBackgroundAgentsEvidence = _markBackgroundAgentsEvidence;
exports._backgroundAgentsActive = _backgroundAgentsActive;
exports._standupLiveStatusWithReasonForSession = _standupLiveStatusWithReasonForSession;
exports._sessionHasOpenTurn = _sessionHasOpenTurn;
exports._mapLiveStatusToPhase = _mapLiveStatusToPhase;
exports._sessionPhaseProjection = _sessionPhaseProjection;
exports._buildStandupSnapshot = _buildStandupSnapshot;
exports._storeStandupMaterializedSnapshot = _storeStandupMaterializedSnapshot;
exports._refreshStandupMaterializedSnapshot = _refreshStandupMaterializedSnapshot;
exports._scheduleStandupMaterializedRefresh = _scheduleStandupMaterializedRefresh;
exports._standupSnapshotForRequest = _standupSnapshotForRequest;
exports._standupResponseFromSnapshot = _standupResponseFromSnapshot;
exports.apiSessionStandup = apiSessionStandup;
