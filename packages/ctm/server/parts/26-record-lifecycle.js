const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const scheduleRecent = require('./17-schedule-recent');
const markServer = require('./19-mark-server');
const stateSync = require('./27-state-sync');
const terminalTail = require('./28-terminal-tail');
const cachedSnapshot = require('./35-cached-snapshot');
const startDeferred = require('./54-start-deferred');
// The lifecycle view's `pinned` input also answers "in a pinned group?"
// (lib/session-group-stamp.js). Reads the group store's cached member index — no SQL per call.
const { groupPinnedFor } = require('../../lib/session-group-stamp');
// The win32 stop path for a parked session's processes.
const { killTree, supportsGracefulSignal } = require('@memda/shared/platform/process-tree.js');

async function _prewarmLifecycleCandidatesOnConnect(clientKind = 'desktop') {
  if (!S._lifecycleConfig.prewarm || S._lifecyclePressure.level !== 'normal') return 0;
  const candidates = [...S.sessions.values()]
    .filter(session => session?._restoreDeferred && !session._restoreStarting && !session._exited && S.sessionPolicy(session).relaunchFromRestore)
    .sort((a, b) => Number(b._lastFocusedAt || b.lastMeaningfulActivityAt || b.createdAt || 0)
      - Number(a._lastFocusedAt || a.lastMeaningfulActivityAt || a.createdAt || 0))
    .slice(0, Math.max(1, Number(S._lifecycleConfig.prewarmTopK || 1)));
  let admitted = 0;
  for (const session of candidates) {
    if (S._lifecyclePressure.level !== 'normal') break;
    const started = await startDeferred._startDeferredRestoreSession(session, {
      source: 'prewarm',
      prewarm: true,
      clientKind,
      intent: 'client-connect-mru',
    });
    if (started) admitted += 1;
  }
  return admitted;
}

function _lifecycleQueueDepth(sessionId) {
  try {
    const state = S.queueEngine.getState(sessionId);
    return Array.isArray(state?.items)
      ? state.items.filter(item => item && !['sent', 'cancelled', 'failed'].includes(item.status)).length
      : 0;
  } catch (error) {
    if (!S._lifecycleQueueReadWarned) {
      S._lifecycleQueueReadWarned = true;
      console.warn(`[lifecycle] queue state unavailable; parking fails closed: ${error.message}`);
    }
    return -1;
  }
}

function _lifecycleMruIds() {
  return new Set([...S.sessions.values()]
    .filter(session => session?.ptyProcess && !session._restoreDeferred && !session._exited)
    .sort((a, b) => Number(b._lastFocusedAt || b.createdAt || 0) - Number(a._lastFocusedAt || a.createdAt || 0))
    .slice(0, 2)
    .map(session => session.id));
}

function _sessionLifecycleView(session, options = {}) {
  const now = Number(options.now) || Date.now();
  const mruIds = options.mruIds || _lifecycleMruIds();
  const waitingReason = markServer._standupWaitingReason(session?.id, session);
  const approver = S.autoApprovalBuffers.get(session?.id);
  const agentType = S.detectAgentType(session?.cmd || '');
  const resumeId = _lifecycleResumeTarget(session, agentType);
  return {
    id: session?.id || '',
    state: session?._lifecycleState || (session?._restoreDeferred ? 'deferred' : (session?.ptyProcess ? 'live' : 'unavailable')),
    liveStatus: session?._restoreDeferred
      ? 'parked'
      : markServer._standupLiveStatusForSession(session, now),
    hasPendingApproval: !!(
      markServer._standupIsBlockingWaitingReason(waitingReason)
      || approver?.reviewing
      || approver?._workerPending
      || approver?.manualReview
    ),
    hasPendingInput: !!session?._lifecycleInputInFlight,
    queueDepth: _lifecycleQueueDepth(session?.id),
    // The last composer verdict parkSession read from the mirror; 'unread' until a
    // park attempt reads it. The browser-presence projection is gone.
    composerDraft: session?._parkComposerDraft?.state || 'unread',
    lastClientDisconnectAt: Number(session?._lastClientDisconnectAt || 0),
    resumable: !!(S.canResumeAgent(agentType) && S.getResumeSpec(agentType, resumeId)),
    parkable: S.sessionPolicy(session).parkable,
    // A session in a PINNED group is
    // pinned for the park blocker too, exactly like one the owner pinned by hand — `lib/session-lifecycle.js`
    // pushes the `'pinned'` protection off this one field, so the group's pin parks-protect every local
    // member without a per-member pin row. `groupPinnedFor` is the group store's cached member index read
    // with THIS CTM's instance id: O(1), no DB per call and never a call to another machine, and
    // the index is invalidated by every group write, so an unpin is visible on the very next evaluation.
    pinned: !!session?._lifecyclePinned || groupPinnedFor(session, { dbModule: S.dbModule }),
    isActiveTab: !!(session?.id && stateSync._sessionIsDeclaredShown(session.id)),
    isMru: !!(session?.id && mruIds.has(session.id)),
    hasBackgroundShell: !!(S._statusLedgerFor(session)?.backgroundActive(now)) || (!S._statusLedgerFor(session)?.backgroundDeclared && markServer._backgroundAgentsActive(session, now)),
    // The provider turn
    // itself, for the drift gate only (the display verdict is unchanged). Optional calls so a null
    // ledger, or one without the method, yields false rather than throwing.
    providerTurnOpen: !!(S._statusLedgerFor(session)?.providerTurnView?.(now)),
    isRestoring: scheduleRecent._inRestoreStorm() || S.restoreRuntime.restoreStartingActive(session),
    recentNonStatusActivityAt: Number(session?._lastMeaningfulNonStatusAt || session?.lastMeaningfulActivityAt || 0),
    lastActivatedAt: Number(session?._lastActivatedAt || 0),
    lastFocusedAt: Number(session?._lastFocusedAt || 0),
    lastMeaningfulActivityAt: Number(session?.lastMeaningfulActivityAt || session?.createdAt || now),
    // The park blocker reads agent output, not any PTY byte (viewer repaints must not pin a tab).
    lastPtyOutputAt: session?._statusLedger
      ? Number(session._statusLedger.lastAgentOutputAt || 0)
      : Number(session?.lastPtyActivity || 0),
    cpuPct: Number(session?.cpuPct || 0),
    visibilityGraceUntil: Number(S._lifecycleVisibilityGrace.get(session?.id) || 0),
    createdAt: Number(session?.createdAt || now),
    rssMB: Number(session?.rssMB || 0),
  };
}

function _liveLifecycleSessions() {
  return [...S.sessions.values()].filter(session => session?.ptyProcess && !session._restoreDeferred && !session._exited && !session._closing);
}

function _connectedLifecycleClientCount() {
  return [...S.wss.clients].filter(client => client.readyState === 1).length;
}

function _normalAutomaticParkConfig() {
  return {
    ...S.automaticParkSweepPolicy(S._lifecycleConfig, { pressure: 'normal' }).config,
    capEnforcement: true,
    // The count cap is admission control, but the shared predicate still applies the
    // automatic idle floor and all work/visibility protections before selecting a victim.
    idleParkAfterMs: 0,
    disconnectCollapseMs: 0,
  };
}

function _lifecyclePressureReliefConfig() {
  return {
    ...S._lifecycleConfig,
    idleParkAfterMs: 0,
    disconnectCollapseMs: 0,
    parkCooldownMs: S._lifecycleConfig.parkCooldownMs,
  };
}

function _lifecyclePressureCandidates(now = Date.now()) {
  const host = { now, connectedClients: _connectedLifecycleClientCount() };
  const config = _lifecyclePressureReliefConfig();
  return _liveLifecycleSessions()
    .map((session) => ({ session, view: _sessionLifecycleView(session, { now }) }))
    .map(({ session, view }) => ({ session, view, decision: S.evaluatePark(view, host, config) }))
    .filter(({ decision }) => decision.eligible)
    .sort((a, b) => {
      const aScore = (a.decision.trueIdleMs / 60_000) * (Number(a.view.rssMB) || 0);
      const bScore = (b.decision.trueIdleMs / 60_000) * (Number(b.view.rssMB) || 0);
      return bScore - aScore || String(a.view.id).localeCompare(String(b.view.id));
    })
    .map(({ session, view, decision }) => ({
      id: view.id,
      title: String(session.title || session.label || view.id),
      idleMin: Math.floor(decision.idleMs / 60_000),
      trueIdleMin: Math.floor(decision.trueIdleMs / 60_000),
      rssMB: Math.round(Number(view.rssMB) || 0),
    }));
}

function _lifecyclePressureStatusPayload() {
  const level = S._lifecyclePressure.level;
  const now = Date.now();
  for (const [id, until] of S._lifecycleVisibilityGrace) {
    if (Number(until) <= now || !S.sessions.has(id)) S._lifecycleVisibilityGrace.delete(id);
  }
  const liveSessions = _liveLifecycleSessions();
  const liveCount = liveSessions.length;
  const signals = S._sessionResourceSampler.snapshot.signals || {};
  const thresholds = {
    swapWarn: S._lifecycleConfig.pressureSwapWarn,
    swapCrit: S._lifecycleConfig.pressureSwapCrit,
    pageoutWarn: S._lifecycleConfig.pressurePageoutWarn,
    pageoutCrit: S._lifecycleConfig.pressurePageoutCrit,
  };
  const host = { now, connectedClients: _connectedLifecycleClientCount() };
  const mruIds = _lifecycleMruIds();
  const views = liveSessions.map(session => _sessionLifecycleView(session, { now, mruIds }));
  const eligibility = S.summarizeParkEligibility(views, host, _lifecyclePressureReliefConfig());
  const candidates = _lifecyclePressureCandidates(now);
  const actionAvailable = level !== 'normal' && eligibility.eligibleCount > 0;
  return {
    type: 'lifecycle-pressure',
    level,
    observed: S._sessionResourceSampler.snapshot.pressure || 'normal',
    signals,
    cause: S.describePressureCause(signals, thresholds, level),
    liveCount,
    liveRssMB: liveSessions.reduce((sum, session) => sum + Number(session.rssMB || 0), 0),
    rssBudgetMB: Number(S._lifecycleConfig.rssBudgetMB || 0),
    eligibleCount: eligibility.eligibleCount,
    blockers: eligibility.blockers,
    candidates,
    lastRelief: S._lastLifecycleRelief,
    protectionsEnforced: !!(
      S._lifecycleConfig.busyTruth
      && S._lifecycleConfig.visibilityFailsafe
      && S._lifecycleConfig.idleFloor
    ),
    actionAvailable,
  };
}

function _sendLifecyclePressureStatus(ws, payload = _lifecyclePressureStatusPayload()) {
  if (ws?.readyState !== 1) return;
  try { wsOutbound._wsSend(ws, JSON.stringify(payload)); } catch {}
}

function _broadcastLifecyclePressureStatus(force = false) {
  const payload = _lifecyclePressureStatusPayload();
  const causeValue = payload.cause?.kind === 'swap'
    ? Math.round(Number(payload.cause.value || 0) * 100)
    : Math.round(Number(payload.cause?.value || 0));
  const blockerKey = (payload.blockers || []).map(item => `${item.reason}:${item.count}`).join(',');
  const candidateKey = (payload.candidates || []).map(item => `${item.id}:${item.trueIdleMin}:${item.rssMB}`).join(',');
  const reliefKey = payload.lastRelief ? `${payload.lastRelief.at}:${payload.lastRelief.sessionId}` : '';
  const key = `${payload.level}|${payload.observed}|${payload.cause?.kind || ''}:${causeValue}|${payload.liveCount}|${payload.eligibleCount}|${blockerKey}|${candidateKey}|${reliefKey}`;
  if (!force && key === S._lifecyclePressureStatusKey) return payload;
  S._lifecyclePressureStatusKey = key;
  for (const client of S.wss.clients) _sendLifecyclePressureStatus(client, payload);
  return payload;
}

async function _parkLifecyclePressureReliefVictim(sessionId) {
  const requestedId = String(sessionId || '');
  if (!requestedId) return { ok: false, code: 'park_id_required', statusCode: 400 };
  const candidate = _lifecyclePressureCandidates().find(item => item.id === requestedId);
  if (!candidate) {
    _broadcastLifecyclePressureStatus(true);
    return { ok: false, code: 'park_candidate_stale', statusCode: 409 };
  }
  const result = await S.sessionPark.parkSession(candidate.id, {
    reason: 'pressure-relief',
    policyConfig: _lifecyclePressureReliefConfig(),
  });
  _broadcastLifecyclePressureStatus(true);
  return result;
}

// Origin is 'user-click' (default — matches ActivationGate's/lane-priority-queue's
// same-default convention: an unrecognized/omitted origin is treated as interactive, never
// silently deprioritized) or 'background' (auto-resume/prewarm/snapshot/reflow).
//
// The live-session COUNT limit is gone (an earlier change): there is no cap to test against, so
// this reservation never refuses a wake and never parks anyone for count. What is left is the
// bookkeeping the activation path still uses -- an idempotent reservation record (`alreadyReserved`
// on a re-entrant wake) read back by `_startDeferredRestoreSessionAttempt` and released when the
// attempt settles. Memory-pressure parking (the CTM_PARK_* sweep) is a separate path and decides
// on its own.
function _reserveLifecycleWakeSlot(id, { origin } = {}) {
  const effectiveOrigin = origin === 'background' ? 'background' : 'user-click';
  const reserve = async () => {
    if (S._lifecycleWakeReservations.has(id)) return { ok: true, alreadyReserved: true };
    S._lifecycleWakeReservations.set(id, { origin: effectiveOrigin, reservedAt: Date.now() });
    return { ok: true };
  };
  // Reservations still serialize, and dispatch ORDER stays lane-prioritized: a queued
  // user-click reservation jumps ahead of every still-queued background reservation instead of
  // waiting out a strict arrival-order FIFO (lib/lane-priority-queue.js).
  return new Promise((resolve, reject) => {
    const lane = S.RESUME_PRIORITY_LANE_ENABLED && effectiveOrigin === 'background' ? 'background' : 'interactive';
    S._lifecycleWakeAdmissionQueue.push(lane, { run: reserve, resolve, reject });
    _pumpLifecycleWakeAdmission();
  });
}

function _pumpLifecycleWakeAdmission() {
  if (S._lifecycleWakeAdmissionPumping) return;
  const item = S._lifecycleWakeAdmissionQueue.pop();
  if (!item) return;
  S._lifecycleWakeAdmissionPumping = true;
  item.run().then(item.resolve, item.reject).finally(() => {
    S._lifecycleWakeAdmissionPumping = false;
    _pumpLifecycleWakeAdmission();
  });
}

function _releaseLifecycleWakeSlot(id) {
  S._lifecycleWakeReservations.delete(id);
}

// The wake sources
// that are an EXPLICIT request -- a person or the EM asking for THIS session, now -- as opposed to the
// automatic triggers (the auto-resume drain, a prewarm, the hidden snapshot, the `program-event` drain,
// a bare attach/reflow echo). Only `input` (the resume-blocked card's own Retry click,
// server/parts/36-image-delivery.js#handleResumeRetry), `remote-activate` (the owner's Resume/activate
// click, server/parts/27-state-sync.js) and `queued-input` survive
// lib/session-lifecycle.js#normalizeActivationSource -- the EM's own `program-lane-resume` normalizes to
// 'attach' by the time the restore sees it, so the DETAILED wake (below) stamps the `explicitWake`
// marker on the options it forwards: the raw source is only readable here.
const EXPLICIT_WAKE_SOURCES = new Set(['program-lane-resume', 'remote-activate', 'input', 'queued-input']);

/** True when this wake (an options object) is an explicit request — the RAW source, or the forward marker. */
function _isExplicitWake(options) {
  if (!options || typeof options !== 'object') return false;
  if (options.explicitWake === true) return true;
  return EXPLICIT_WAKE_SOURCES.has(String(options.source || ''));
}

/** The quarantine record for this session, read at CALL time: 33-fire-resume requires this module. */
function _resumeBlockForWake(sessionId) {
  return require('./33-fire-resume').getSessionResumeBlocked(String(sessionId || ''));
}

/**
 * The DETAILED wake — the same attempt `_wakeLifecycleSession` always made, reported
 * with its reason instead of a bare boolean, so a refused wake can say WHY.
 *
 *   { ok:true,  state:'live'|'started' }
 *   { ok:false, reason:'not_in_map'|'replaced'|'no_pty'|'resume_blocked'|'restore_refused'|'threw',
 *     block?:{ code, message, deterministic }, error?:string }
 *
 * `resume_blocked` is learned WITHOUT changing `_startDeferredRestoreSession`'s boolean contract: after
 * a false result the quarantine record is read back (the replay path in
 * server/parts/55-set-deferred.js writes it before returning false). A throw is a verdict too — its
 * `code || message` travels as `error`, never discarded.
 */
async function _wakeLifecycleSessionDetailed(sessionId, options = {}) {
  const id = String(sessionId || '');
  let session = S.sessions.get(id);
  if (!session) return { ok: false, reason: 'not_in_map' };
  if (session._parking) {
    try { await session._parkingPromise; } catch {}
    session = S.sessions.get(id);
  }
  if (!session) return { ok: false, reason: 'replaced' };
  if (!session._restoreDeferred) return session.ptyProcess ? { ok: true, state: 'live' } : { ok: false, reason: 'no_pty' };
  const opts = _isExplicitWake(options) ? { ...options, explicitWake: true } : options;
  let started = false;
  try {
    started = (await startDeferred._startDeferredRestoreSession(session, opts)) === true;
  } catch (error) {
    // REPORT: the throw IS the answer — its code (or message) is carried to the EM, not swallowed.
    return { ok: false, reason: 'threw', error: String((error && (error.code || error.message)) || error || 'wake failed') };
  }
  if (started) return { ok: true, state: 'started' };
  const block = _resumeBlockForWake(id);
  if (block) {
    return {
      ok: false,
      reason: 'resume_blocked',
      block: { code: String(block.code || ''), message: String(block.message || ''), deterministic: block.deterministic === true },
    };
  }
  return { ok: false, reason: 'restore_refused' };
}

/** The boolean contract is EXACTLY `.ok` of the detailed form (every existing caller is unchanged). */
async function _wakeLifecycleSession(sessionId, options = {}) {
  return (await _wakeLifecycleSessionDetailed(sessionId, options)).ok;
}

function _lifecycleSessionDiagnostics(session, now = Date.now()) {
  const view = _sessionLifecycleView(session, { now });
  const decision = S.evaluatePark(view, { now, connectedClients: [...S.wss.clients].filter(client => client.readyState === 1).length }, S._lifecycleConfig);
  const hostedPty = S.sessionHostManager.lifecycleStatus(session.id, session.ptyProcess);
  const exitLifecycle = session._ptyExitLifecycle && typeof session._ptyExitLifecycle === 'object'
    ? {
      stage: String(session._ptyExitLifecycle.stage || ''),
      generation: Math.max(0, Number(session._ptyExitLifecycle.generation) || 0),
      startedAt: Math.max(0, Number(session._ptyExitLifecycle.startedAt) || 0),
      completedAt: Math.max(0, Number(session._ptyExitLifecycle.completedAt) || 0),
    }
    : null;
  return {
    id: session.id,
    state: view.state,
    pinned: view.pinned,
    idleMs: decision.idleMs,
    protections: decision.protections,
    background: _lifecycleBackgroundLease(session, now),
    lastFocusedAt: view.lastFocusedAt,
    lastMeaningfulActivityAt: view.lastMeaningfulActivityAt,
    lastActivation: session._lastActivation || null,
    rssMB: Number(session.rssMB || 0),
    rssWhale: Number(session.rssMB || 0) >= Number(S._lifecycleConfig.rssWhaleMB || 2048),
    cpuPct: Number(session.cpuPct || 0),
    procCount: Number(session.procCount || 0),
    // Logical lifecycle state and OS process samples can briefly disagree during provider
    // teardown. These content-free adapter facts identify whether the logical session still
    // owns the manager's route and whether a terminal exit is retained for late subscribers.
    hostedPty,
    ptyStartup: session.ptyProcess ? {
      handlersAttached: session._ptyLifecycleAttached === true,
      bufferedBytes: Math.max(0, Number(session._ptyStartupBufferedBytes) || 0),
      earlyExit: session._ptyStartupEarlyExit === true,
    } : null,
    exitLifecycle,
    // Agent/descendant attribution: split of the existing
    // procCount/rssMB total above into the agent itself (direct PTY child) vs
    // everything spawned beneath it — MCP servers, but also tool shells, caffeinate,
    // etc. NOT an MCP-only count (no name-matching is done to isolate MCP servers).
    // Additive — the totals above are unchanged.
    agentProcCount: Number(session.agentProcCount || 0),
    agentRssMB: Number(session.agentRssMB || 0),
    descendantProcCount: Number(session.descendantProcCount || 0),
    descendantRssMB: Number(session.descendantRssMB || 0),
    // Physical footprint: filled in by the session-resources
    // route after this row is built (needs an async footprint sample); `null` until then
    // so the field is always present, never absent.
    physFootprintMB: null,
    // The 60s sweep's OWN footprint sample (_sampleLifecycleResources
    // above), already fresh by the time this row is built -- unlike physFootprintMB above,
    // this never needs a second on-demand footprint round trip. `null` until the first sweep
    // has actually sampled this session's pid, never omitted.
    footprintMB: Number.isFinite(session.footprintMB) ? session.footprintMB : null,
    resourceSampledAt: Number(session.resourceSampledAt || 0),
    prewarmedAt: Number(session._prewarmedAt || 0),
    prewarmExpiresAt: Number(session._prewarmExpiresAt || 0),
    // The MCP profile this session was LAUNCHED with, and why. `null` for a
    // session created without going through the launch planner --
    // reported as null rather than defaulted to 'full', because "we do not know" and "we
    // know it is full" are different facts and the census exists to tell them apart.
    // Read together with descendantProcCount/descendantRssMB above: a 'none' session whose
    // descendant counts have not fallen is the signal that the profile did not take.
    mcpProfile: session._mcpProfile || null,
    mcpProfileSource: session._mcpProfileSource || null,
    mcpProfileApplied: session._mcpProfileApplied === true,
  };
}

function _lifecycleProvider(session) {
  return S.detectAgentType(session?.cmd || '') || session?.agentType || session?.type || 'unknown';
}

// The one recorder for a skip that does NOT flow through the
// _setDeferredRestoreStarting funnel. Per-session latch: a session skipped for the SAME reason
// (drain passes, background-client storms) records once per episode; the claim clears it.
function _noteWakeSkip(session, reason, detail = {}, id = '') {
  if (!reason) return;
  if (session && session._lastRestoreSkip?.reason === reason) return;
  if (session) session._lastRestoreSkip = { reason, at: Date.now() };
  const sid = String(id || session?.id || '');
  if (sid) {
    try { wsOutbound.recordSessionDiagnostic(sid, 'deferred-restore-skip', { reason, ...detail }); }
    catch { /* expected: session diagnostics ring is not constructed in sliced unit harnesses */ }
  }
  try { S._lifecycleDiagnostics.recordWakeSkip({ id: sid, provider: _lifecycleProvider(session), reason: String(reason) }); }
  catch { /* expected: lifecycle diagnostics are not constructed in sliced unit harnesses */ }
}

// The `onSkip(reason, id, session)` dep the extracted restore helpers use.
function _restoreWakeSkipSink(reason, id, session) { _noteWakeSkip(session, reason, {}, id); }

// The server-owned verdict for a wake that REVERTED to deferred/parked. The phone showed a failure
// ("Couldn't wake it") by INFERRING it from a waking -> deferred list observation; here the server
// states it. `reason` is one of capacity | gate_busy | not_started | restore_error and `epoch` is
// the reverting attempt's `wakeStartedAt`, so a client that saw a newer wake start never accepts an
// older verdict. Exactly one `[lifecycle] wake-reverted` line per revert path.
function _noteWakeRevert(session, reason, epoch, id = '') {
  if (!session || !reason) return;
  const startedAt = Number(epoch) || 0;
  session._wakeFailure = { epoch: startedAt, reason: String(reason), at: Date.now() };
  const sid = String(id || session.id || '');
  console.log(`[lifecycle] wake-reverted id=${sid.slice(0, 8)} reason=${reason} epoch=${startedAt}`);
}

function _canonicalLifecycleWakePhases(phases = {}) {
  return {
    admitted: Number(phases.gateAdmittedAt || phases.activationRequestedAt || 0),
    spawned: Number(phases.ptyStartedAt || phases.spawnStartedAt || 0),
    firstOutput: Number(phases.firstOutputAt || 0),
    tuiPainted: Number(phases.tuiPaintedAt || 0),
    promptReady: Number(phases.promptReadyAt || 0),
  };
}

function _recordLifecycleWakeFirstOutput(session, now = Date.now()) {
  if (!session?._wakeStartedAt || session._wakeFirstOutputAt) return;
  session._wakeFirstOutputAt = now;
  session._wakePhases = { ...(session._wakePhases || {}), firstOutputAt: now };
  const firstOutputMs = Math.max(0, now - session._wakeStartedAt);
  if (firstOutputMs <= S._lifecycleConfig.wakeAttributionMaxMs) {
    S._lifecycleDiagnostics.recordWakeLatency({ provider: _lifecycleProvider(session), firstOutputMs });
  }
  terminalTail.broadcastToSession(session.id, session, {
    type: 'session-wake-ready',
    id: session.id,
    phase: 'first-output',
    latencyMs: firstOutputMs,
  });
}

function _finalizeLifecycleWakeOutcome(session, now = Date.now()) {
  if (!session?._wakeStartedAt || session._wakeOutcome) return null;
  const classified = S.classifyWakeOutcome({
    wakeStartedAt: session._wakeStartedAt,
    busyAt: session._wakeBusyAt,
    promptReadyAt: session._wakePromptReadyAt,
    maxMs: S._lifecycleConfig.wakeAttributionMaxMs,
  });
  if (classified.outcome === 'unclassified' && now - session._wakeStartedAt < S._lifecycleConfig.wakeAttributionMaxMs) return null;
  session._wakeOutcome = classified.outcome;
  if (session._wakePaintTimer) clearTimeout(session._wakePaintTimer);
  session._wakePaintTimer = null;
  if (session._wakeAttributionTimer) clearTimeout(session._wakeAttributionTimer);
  session._wakeAttributionTimer = null;
  if (classified.promptReadyMs != null) {
    S._lifecycleDiagnostics.recordWakeLatency({
      provider: _lifecycleProvider(session),
      promptReadyMs: classified.promptReadyMs,
    });
  }
  S._lifecycleDiagnostics.recordWakeOutcome({
    id: session.id,
    provider: _lifecycleProvider(session),
    outcome: classified.outcome,
    phases: _canonicalLifecycleWakePhases(session._wakePhases),
  });
  return classified;
}

function _recordLifecycleWakeTuiPainted(session, now = Date.now()) {
  if (!session?._wakeStartedAt || !session._wakeFirstOutputAt || session._wakePhases?.tuiPaintedAt) return false;
  session._wakePhases = { ...(session._wakePhases || {}), tuiPaintedAt: Math.max(now, session._wakeFirstOutputAt) };
  if (session._wakePromptReadyAt) _finalizeLifecycleWakeOutcome(session, now);
  return true;
}

function _recordLifecycleWakePromptReady(session, now = Date.now()) {
  if (!session?._wakeStartedAt || session._wakePromptReadyAt) return;
  session._wakePromptReadyAt = now;
  session._wakePhases = { ...(session._wakePhases || {}), promptReadyAt: now };
  const classified = session._wakePhases?.tuiPaintedAt
    ? _finalizeLifecycleWakeOutcome(session, now)
    : null;
  if (!classified && !session._wakePaintTimer) {
    session._wakePaintTimer = setTimeout(() => {
      session._wakePaintTimer = null;
      _finalizeLifecycleWakeOutcome(session, Date.now());
    }, 500);
    session._wakePaintTimer.unref?.();
  }
  terminalTail.broadcastToSession(session.id, session, {
    type: 'session-wake-ready',
    id: session.id,
    phase: 'prompt-ready',
    latencyMs: classified?.promptReadyMs ?? null,
    outcome: classified?.outcome || 'pending',
  });
}

function _recordLifecycleWakeBusy(session, now = Date.now()) {
  if (!session?._wakeStartedAt || session._wakeBusyAt) return;
  session._wakeBusyAt = now;
  session._wakePhases = { ...(session._wakePhases || {}), busyAt: now };
  _finalizeLifecycleWakeOutcome(session, now);
}

function _lifecycleResumeTarget(session, agentType) {
  if (agentType === 'codex') return session?._providerResumeId || session?._claudeSessionId || '';
  return session?._claudeSessionId || session?._providerResumeId || session?.agentSessionId || '';
}

function _waitForLifecycleExit(session) {
  if (session._parkExitedAt) return Promise.resolve({ exitedAt: session._parkExitedAt });
  if (session._parkExitPromise) return session._parkExitPromise;
  session._parkExitPromise = new Promise((resolve) => { session._parkExitResolve = resolve; });
  return session._parkExitPromise;
}

function _signalLifecycleProcessGroup(session, signal, pgid = S.sessionPark._lifecycleProcessGroupId(session)) {
  if (!pgid) return false;
  // win32 has no process group, and only the session's own host can reach the console's
  // process list. The stop is that host's `kill` control request (the host calls killPty); with no
  // host to ask, the platform tree kill takes over (taskkill /T /F on win32). POSIX is unchanged.
  const platform = S.sessionHostManager?._platform || process.platform; // production: the manager's own value
  if (!supportsGracefulSignal({ platform })) {
    const host = S.sessionHostManager?.get?.(session?.id);
    if (host && !host.closed && typeof host.kill === 'function') { host.kill(signal); return true; }
    (S._platformKillTree || killTree)(pgid, { platform }); // pgid is the session's pty/session pid here
    return true;
  }
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    // Preserve parkSession's truthy "nothing left to signal" behavior while
    // allowing provider-exit's strict `=== true` check to exclude an already
    // absent group from its grace wait and SIGKILL count.
    if (error?.code === 'ESRCH') return 'absent';
    console.warn(`[lifecycle] ${signal} failed id=${String(session?.id || '').slice(0, 8)} pgid=${pgid} error=${error.message}`);
    return false;
  }
}

function _lifecycleOrphanTotals() {
  const groups = [...S._lifecycleOrphanGroups.values()];
  return {
    rssMB: groups.reduce((sum, group) => sum + Number(group.rssMB || 0), 0),
    procCount: groups.reduce((sum, group) => sum + Number(group.procCount || 0), 0),
    groupCount: groups.length,
    events: S._lifecycleOrphanEvents,
  };
}

async function _refreshLifecycleOrphanTotals() {
  if (S._lifecycleOrphanGroups.size === 0) return _lifecycleOrphanTotals();
  // ONE whole-table `ps` for the whole
  // sweep. N orphan groups used to mean N table reads; the rows are identical within a sweep.
  let rows;
  try {
    rows = await S._sessionResourceSampler.sampleProcessTable();
  } catch {
    /* expected: best-effort sweep — a failed read skips this refresh and keeps the stored groups for
       one more sweep, exactly like the per-group catch below, instead of dropping known orphans. */
    return _lifecycleOrphanTotals();
  }
  for (const [pgid, prev] of [...S._lifecycleOrphanGroups]) {
    try {
      // Carry the stored survivor set
      // forward, so a survivor that leads its OWN process group (invisible to the pgid rollup) is not
      // forgotten by the next sweep while it is still alive.
      const group = await S._sessionResourceSampler.sampleProcessGroup(pgid, prev?.survivorPids || [], { rows });
      if (group.procCount > 0) S._lifecycleOrphanGroups.set(pgid, group);
      else S._lifecycleOrphanGroups.delete(pgid);
    } catch {}
  }
  return _lifecycleOrphanTotals();
}

function _recordDroppedDeviceReply(session, source, classification) {
  if (!session?.id || !classification) return;
  wsOutbound.recordSessionDiagnostic(session.id, 'input-dropped-device-reply', {
    kind: String(classification.kind || 'unknown').slice(0, 32),
    source: String(source || 'input').slice(0, 64),
    len: String(classification.seq || '').length,
  });
}

function _terminalQueryStreamState(session, field) {
  const generation = Number(session?._terminalLifecycleCounter || 0);
  const current = session && session[field];
  if (current && current.generation === generation) return current;
  const next = { generation, carry: '' };
  if (session) session[field] = next;
  return next;
}

function _terminalThemeForSession(session) {
  const clients = Array.isArray(session?.clients) ? session.clients : [];
  const owner = S._geometryFocusClient(session, session?.id);
  if (owner && clients.includes(owner) && owner._terminalTheme) return owner._terminalTheme;
  let latest = null;
  for (const client of clients) {
    if (!client?._terminalTheme) continue;
    if (!latest || Number(client._terminalThemeAt || 0) > Number(latest._terminalThemeAt || 0)) latest = client;
  }
  return latest?._terminalTheme || session?._terminalTheme || S.DEFAULT_TERMINAL_QUERY_THEME;
}

function _answerPtyDeviceQueries(session, sessionId, data, site) {
  if (!session || !data) return 0;
  const stream = _terminalQueryStreamState(session, '_terminalQueryScannerState');
  const result = S.findResponseEliciting(data, stream.carry);
  stream.carry = result.carry;
  let answered = 0;
  for (const query of result.queries) {
    const answer = S.answerTerminalQuery(query, {
      theme: _terminalThemeForSession(session),
      cursor: session._mirrorCursor || { row: 1, col: 1 },
    });
    if (!answer) continue;
    const written = _writeLifecyclePty(session, answer, 'device-query-answer', {
      authoritativeDeviceReply: true,
    });
    if (!written.posted) continue;
    answered += 1;
    wsOutbound.recordSessionDiagnostic(sessionId, 'device-query-answered', {
      kind: String(query.kind || 'unknown').slice(0, 32),
      site: String(site || '').slice(0, 32),
      headless: !Array.isArray(session.clients) || !session.clients.some(client => client?.readyState === 1),
    });
  }
  return answered;
}

function _stripPtyOutputReplies(session, sessionId, data, site) {
  if (!session || !data) return String(data || '');
  const field = site === 'feed-attached'
    ? '_terminalReplyStripAttachedState'
    : '_terminalReplyStripPrimaryState';
  const stream = _terminalQueryStreamState(session, field);
  const result = S.stripRepliesStateful(data, stream.carry);
  stream.carry = result.carry;
  for (const stripped of result.stripped) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'output-reply-stripped', {
      kind: String(stripped.kind || 'unknown').slice(0, 32),
      site: String(site || '').slice(0, 32),
      len: String(stripped.seq || '').length,
    });
  }
  return result.cleaned;
}

function _writeLifecyclePty(session, data, source = 'input', options = {}) {
  if (!session?.ptyProcess) return { posted: false, inputSeq: 0, dispatchDisposition: 'preflight-refused' };
  // Image, typing and lifecycle frames share one monotonic transport sequence. Typing keeps its
  // separate echo counter and passes the exact allocated frame sequence through options.inputSeq.
  // ONE monotonic allocator for every host frame. Keystrokes pass the exact seq they
  // allocated from the same shared maximum, and both counters advance together, so an image paste, a
  // keystroke and a mouse/lifecycle write can never share a number (and no magic domain is needed).
  const inputSeq = Number.isFinite(options.inputSeq) && options.inputSeq > 0
    ? options.inputSeq
    : Math.max(1, Math.max(
      Number(session._inputEchoSequence || 0),
      Number(session._lifecycleInputSeq || 0),
    ) + 1);
  session._lifecycleInputSeq = Math.max(Number(session._lifecycleInputSeq || 0), inputSeq);
  S._wheelRttSampler.onInput(session.id, data);
  const authoritativeDeviceReply = options.authoritativeDeviceReply === true;
  // Only the live
  // user-input funnel (source 'input', the ONE path _writeInputWithEchoTracking uses for
  // every keystroke and forwarded mouse report) stamps mouse/non-mouse recency for the
  // mouse-provoked-output gate. Every other source here is CTM-generated (auto-answer,
  // dialog-skip, device-query reply, restore/park replay) or an authoritative device
  // reply -- never "the user just did X" -- and must not move either clock.
  if (source === 'input' && !authoritativeDeviceReply) {
    const stampAt = Date.now();
    if (S.isPureMouseReportInput(data)) {
      session._lastMouseInputAt = stampAt;
      session._lastViewerProvokeAt = stampAt; // mouse/focus reports make the app repaint
    } else {
      session._lastNonMouseInputAt = stampAt;
      if (data === '\x1b[I' || data === '\x1b[O') session._lastViewerProvokeAt = stampAt; // focus in/out
    }
  }
  session._lifecycleInputInFlight = true;
  let dispatchDisposition = 'preflight-refused';
  try {
    // Preserve the selected writer's legacy result while observing its actual route.
    // Neither a Boolean nor this local disposition is byte-write or withdrawal proof;
    // the separate input-ack is still the host's byte-write observation.
    const posted = S.writeWithDeviceReplyFirewall({
      data,
      exempt: authoritativeDeviceReply,
      write: value => {
        const observed = S._observePtyWrite(session.ptyProcess, value, { inputSeq });
        dispatchDisposition = observed.disposition;
        return observed.posted;
      },
      onDrop: classification => _recordDroppedDeviceReply(session, source, classification),
    });
    return { posted: posted === true, inputSeq, dispatchDisposition };
  }
  finally { session._lifecycleInputInFlight = false; }
}

function _lifecycleJournalHost() {
  const liveSessions = _liveLifecycleSessions();
  return S.hostMemorySnapshot(S._sessionResourceSampler.snapshot, {
    pressureLevel: S._lifecyclePressure.level,
    liveCount: liveSessions.length,
    liveRssMB: liveSessions.reduce((sum, session) => sum + Number(session.rssMB || 0), 0),
  });
}

// The ledger's background lease, summarized for the
// park journal and the lifecycle diagnostics row. Reads the ledger directly; _sessionLifecycleView stays a boolean.
function _lifecycleBackgroundLease(session, now = Date.now()) {
  const ledger = session ? S._statusLedgerFor(session) : null;
  const snap = ledger && typeof ledger.backgroundSnapshot === 'function' ? ledger.backgroundSnapshot(now) : null;
  if (!snap || !Array.isArray(snap.entries) || !snap.entries.length) return null;
  let shells = 0, tasks = 0, firstSeenAt = Infinity, renewedAt = 0, expiresAt = Infinity, renewals = 0, capCrossed = 0, quiet = 0, activeAt = 0;
  for (const e of snap.entries) {
    if (e.type === 'shell') shells += 1; else tasks += 1;
    firstSeenAt = Math.min(firstSeenAt, Number(e.firstSeenAt) || 0);
    renewedAt = Math.max(renewedAt, Number(e.renewedAt) || 0);
    expiresAt = Math.min(expiresAt, Number(e.expiresAt) || 0);
    renewals += Number(e.renewals) || 0;
    if (Number(e.capCrossedAt) > 0) capCrossed += 1;
    if (typeof ledger.backgroundQuiet === 'function' && ledger.backgroundQuiet(e, now)) quiet += 1; // No classifier, nothing is quiet
    activeAt = Math.max(activeAt, Number(e.activeAt) || 0);
  }
  return { shells, tasks, firstSeenAt, renewedAt, expiresAt, renewals, capCrossed, quiet, activeAt };
}

// A park ran BEFORE this
// row is written, so a write-time `_sessionLifecycleView` read describes post-park state (a row's
// lastPtyOutputAt can disagree with the quiet duration the park decision measured). When the decision carries
// `view` -- the fields `lib/session-park.js` parkDecision copied from the very view it evaluated -- those
// are the truth, and `decidedAt`/`atWrite.lastPtyOutputAt` expose both moments. Without a decision.view
// (a sweep victim, or an older caller) the shape is exactly the older one: no new keys.
function _lifecycleJournalGate(session, decision, configName) {
  const writeView = session ? _sessionLifecycleView(session) : {};
  const decisionView = decision && decision.view && typeof decision.view === 'object' ? decision.view : null;
  const view = decisionView || writeView;
  return {
    protections: Array.isArray(decision?.protections) ? decision.protections : [],
    idleMs: Number(decision?.idleMs) || 0,
    trueIdleMs: Number(decision?.trueIdleMs) || 0,
    cpuPct: Number(view.cpuPct) || 0,
    lastPtyOutputAt: Number(view.lastPtyOutputAt) || 0,
    isActiveTab: !!view.isActiveTab,
    visibilityGraceUntil: Number(view.visibilityGraceUntil) || 0,
    liveStatus: String(view.liveStatus || ''),
    config: configName,
    background: _lifecycleBackgroundLease(session, Date.now()),
    ...(decisionView ? { decidedAt: decisionView.at, atWrite: { lastPtyOutputAt: Number(writeView.lastPtyOutputAt) || 0 } } : {}),
  };
}

// The exact cached-snapshot field-copy block
// parkSession has always used when it has a `finalSnapshot`, lifted into a standalone
// helper so `_ensureScrollbackTailCache`'s disk-fallback branch (a cold click on a
// deferred placeholder after a restart, when the persisted snapshot was never read into
// this process at all) can apply the SAME field set from a store-shaped record without
// duplicating it.
function _applyPersistedSnapshotToPlaceholder(placeholder, rec) {
  if (!placeholder || !rec || !rec.data) return false;
  const admitted = cachedSnapshot._admitTerminalSnapshot(placeholder, rec.data, { protected: true });
  if (admitted) placeholder._cachedSnapshot = rec.data;
  placeholder._cachedSnapshotCols = Number(rec.cols || 0);
  placeholder._cachedSnapshotRows = Number(rec.rows || 0);
  placeholder._cachedSnapshotScrollbackRows = null;
  placeholder._cachedSnapshotDirty = false;
  placeholder._cachedSnapshotInterim = false;
  placeholder._cachedSnapshotComposed = false;
  placeholder._cachedSnapshotFrameOwnedViewport = false;
  placeholder._cachedSnapshotDisplayMode = '';
  // These bytes are
  // the durable record the mirror is seeded with (and pushes out) on wake -- the client must
  // push them out too when it paints them (sent as `scrollbackFileSeed`).
  placeholder._cachedSnapshotDurableSeed = true;
  placeholder._cachedSnapshotFp = String(rec.fp || '');
  return admitted;
}

exports._prewarmLifecycleCandidatesOnConnect = _prewarmLifecycleCandidatesOnConnect;
exports._lifecycleQueueDepth = _lifecycleQueueDepth;
exports._lifecycleMruIds = _lifecycleMruIds;
exports._sessionLifecycleView = _sessionLifecycleView;
exports._liveLifecycleSessions = _liveLifecycleSessions;
exports._connectedLifecycleClientCount = _connectedLifecycleClientCount;
exports._normalAutomaticParkConfig = _normalAutomaticParkConfig;
exports._lifecyclePressureReliefConfig = _lifecyclePressureReliefConfig;
exports._lifecyclePressureCandidates = _lifecyclePressureCandidates;
exports._lifecyclePressureStatusPayload = _lifecyclePressureStatusPayload;
exports._sendLifecyclePressureStatus = _sendLifecyclePressureStatus;
exports._broadcastLifecyclePressureStatus = _broadcastLifecyclePressureStatus;
exports._parkLifecyclePressureReliefVictim = _parkLifecyclePressureReliefVictim;
exports._reserveLifecycleWakeSlot = _reserveLifecycleWakeSlot;
exports._pumpLifecycleWakeAdmission = _pumpLifecycleWakeAdmission;
exports._releaseLifecycleWakeSlot = _releaseLifecycleWakeSlot;
exports._wakeLifecycleSession = _wakeLifecycleSession;
// The detailed sibling, the explicit-source rule it forwards, and the one predicate
// the quarantine short-circuit (server/parts/55-set-deferred.js) reuses so "explicit" has ONE spelling.
exports._wakeLifecycleSessionDetailed = _wakeLifecycleSessionDetailed;
exports.EXPLICIT_WAKE_SOURCES = EXPLICIT_WAKE_SOURCES;
exports._isExplicitWake = _isExplicitWake;
exports._lifecycleSessionDiagnostics = _lifecycleSessionDiagnostics;
exports._lifecycleProvider = _lifecycleProvider;
exports._noteWakeSkip = _noteWakeSkip;
exports._noteWakeRevert = _noteWakeRevert;
exports._restoreWakeSkipSink = _restoreWakeSkipSink;
exports._canonicalLifecycleWakePhases = _canonicalLifecycleWakePhases;
exports._recordLifecycleWakeFirstOutput = _recordLifecycleWakeFirstOutput;
exports._finalizeLifecycleWakeOutcome = _finalizeLifecycleWakeOutcome;
exports._recordLifecycleWakeTuiPainted = _recordLifecycleWakeTuiPainted;
exports._recordLifecycleWakePromptReady = _recordLifecycleWakePromptReady;
exports._recordLifecycleWakeBusy = _recordLifecycleWakeBusy;
exports._lifecycleResumeTarget = _lifecycleResumeTarget;
exports._waitForLifecycleExit = _waitForLifecycleExit;
exports._signalLifecycleProcessGroup = _signalLifecycleProcessGroup;
exports._lifecycleOrphanTotals = _lifecycleOrphanTotals;
exports._refreshLifecycleOrphanTotals = _refreshLifecycleOrphanTotals;
exports._recordDroppedDeviceReply = _recordDroppedDeviceReply;
exports._terminalQueryStreamState = _terminalQueryStreamState;
exports._terminalThemeForSession = _terminalThemeForSession;
exports._answerPtyDeviceQueries = _answerPtyDeviceQueries;
exports._stripPtyOutputReplies = _stripPtyOutputReplies;
exports._writeLifecyclePty = _writeLifecyclePty;
exports._lifecycleJournalHost = _lifecycleJournalHost;
exports._lifecycleBackgroundLease = _lifecycleBackgroundLease;
exports._lifecycleJournalGate = _lifecycleJournalGate;
exports._applyPersistedSnapshotToPlaceholder = _applyPersistedSnapshotToPlaceholder;
