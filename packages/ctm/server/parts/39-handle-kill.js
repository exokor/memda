const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const waitState = require('./30-wait-state');
const fireResume = require('./33-fire-resume');
const cachedSnapshot = require('./35-cached-snapshot');
const pactiveSession = require('./42-active-session');
const restoreIdentity = require('./45-restore-identity');
const heartbeatToken = require('./46-heartbeat-token');
const apiInstance = require('./48-api-instance');
const papiCapabilities = require('./50-api-capabilities');
const computeWorktree = require('./51-compute-worktree');
// The accepted-close provenance
// record. Required as a MODULE OBJECT (not destructured) so the record can be observed by a test
// without touching the close itself.
const sessionCloseJournal = require('../../lib/session-close-journal');
// The finish gate lists the SESSION's own repo
// worktrees, resolved from its own path — not CTM's checkout — so a same-named branch in another
// repo can never supply its numbers.
const { repoToplevelFor } = require('../../lib/session-workspace-tracking-runtime');
const path = require('path');
const RENDER_CHURN_WINDOW_MS = 15000;



function _recordGridProvenanceDiagnostic(session, sessionId, event, details) {
  if (!session || !sessionId) return false;
  const now = Date.now();
  if (!(session._gridProvenanceDiagnosticAt instanceof Map)) {
    session._gridProvenanceDiagnosticAt = new Map();
  }
  const key = `${event}:${String(details?.clientId || '')}:${String(details?.source || '')}:${String(details?.reason || '')}`;
  const last = Number(session._gridProvenanceDiagnosticAt.get(key)) || 0;
  if (last && now - last < 1000) return false;
  session._gridProvenanceDiagnosticAt.delete(key);
  session._gridProvenanceDiagnosticAt.set(key, now);
  while (session._gridProvenanceDiagnosticAt.size > 64) {
    session._gridProvenanceDiagnosticAt.delete(session._gridProvenanceDiagnosticAt.keys().next().value);
  }
  wsOutbound.recordSessionDiagnostic(sessionId, event, details);
  return true;
}

function _sendTerminalGeometryFenceAck(ws, input = {}) {
  if (!ws || ws.readyState !== 1) return false;
  const reason = S._TERMINAL_GEOMETRY_FENCE_ACK_REASONS.has(input.reason)
    ? input.reason : 'resize-shape-invalid';
  const id = typeof input.id === 'string' && input.id.length <= 128 ? input.id : '';
  // This refusal carried no truth and the client had no handler for it, so a fenced RESIZE was
  // unrecoverable: the client kept resizing against a stale generation, and terminal input (which
  // requires the lease) stayed denied.
  // SCOPE: CLAIM rejections are not in this hole —
  // terminal-geometry-claim-ack-v2 carries ownerGeneration and _onTerminalGeometryClaimAckV2 absorbs
  // it, so that path self-corrects. This is the resize/interaction fence path only. Closed-loop
  // proof over the real reducer + this builder + the real client handler is in
  // tests/geometry-claim-convergence.test.js: converges in one round trip with the generation
  // attached, provably never without it.
  const fencedSession = S.getSession(id);
  const lease = S._geometryLease(fencedSession, id);
  wsOutbound._wsSend(ws, {
    type: 'terminal-geometry-fenced',
    id,
    socketGeneration: Number(ws.socketGeneration || 0),
    operation: input.operation === 'resize' ? 'resize' : 'unknown',
    reason,
    ownerGeneration: Number(lease?.ownerGeneration || 0),
    // Same teach shape as every other refusal site.
    leaseMeasurementId: Number(lease?.measurementId || 0),
    ptyCols: Number(fencedSession?._ptyCols || 0),
    ptyRows: Number(fencedSession?._ptyRows || 0),
    retryable: S.isGeometryRefusalRetryable(reason),
  }, { class: 'interactive', channel: 'terminal-geometry-fenced', sessionId: id });
  return true;
}
function _recordRenderChurn(session, kind) {
  if (!session) return;
  const churn = session._renderChurn || (session._renderChurn = { reconciles: [], reflows: [] });
  const list = kind === 'reflow' ? churn.reflows : churn.reconciles;
  const now = Date.now();
  list.push(now);
  // Trim to the window (+ a hard cap so a pathological loop can't grow unbounded).
  const cutoff = now - RENDER_CHURN_WINDOW_MS;
  while (list.length && list[0] < cutoff) list.shift();
  if (list.length > 256) list.splice(0, list.length - 256);
}

function handleReconcile(ws, msg) {
  if (!msg || !msg.id) return;
  const session = S.sessions.get(msg.id);
  if (!session) { cachedSnapshot.sendTerminalSessionUnavailableSnapshot(ws, msg.id, 'reconcile', msg); return; }
  _recordRenderChurn(session, 'reconcile');
  const rolloutHistoryActive = S.codexRolloutHistory._codexRolloutHistoryActive(session, msg.id);
  const scrollbackRows = rolloutHistoryActive ? 0 : S.normalizeSnapshotScrollbackRows(msg.scrollback);
  if (typeof session._flushHeadlessFeed === 'function') session._flushHeadlessFeed();
  const reconcileGrid = restoreIdentity._resolveRestoredHeadlessRequestGrid(session, msg, 'reconcile');
  if (S.CTM_RECONCILE_DAMPING_ENABLED
      && Date.now() - Number(session._lastCodexHistoryComposeAt || 0) < 15_000
      && cachedSnapshot._serveCachedSnapshotOnSerializeTimeout(
        ws,
        session,
        msg.id,
        reconcileGrid.cols,
        reconcileGrid.rows,
        'reconcile',
        msg.clientRestoreSeq,
      )) {
    wsOutbound.recordSessionDiagnostic(msg.id, 'reconcile-damping-served-cache', {
      cols: reconcileGrid.cols,
      rows: reconcileGrid.rows,
    });
    return;
  }
  // Single dimension authority: serialize at the CLIENT's dims so the snapshot
  // never replays at a foreign width.
  if (reconcileGrid.cols && reconcileGrid.rows) {
    S.headlessWorker.postMessage({ type: 'resize', sessionId: msg.id, cols: reconcileGrid.cols, rows: reconcileGrid.rows });
  }
  const reqId = `reconcile-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const beforeMarker = cachedSnapshot._snapshotOutputMarker(session);
  const hardTimer = setTimeout(() => { S.headlessWorker.off('message', onSnap); }, 60000);
  const onSnap = (resp) => {
    if (resp.type !== 'serialized' || resp.requestId !== reqId) return;
    clearTimeout(hardTimer);
    S.headlessWorker.off('message', onSnap);
    const s = S.sessions.get(msg.id);
    const composeLiveRollout = s && S._liveRolloutSnapshotComposeDecision({
      requestedWithRolloutHistory: rolloutHistoryActive,
      currentlyActive: S.codexRolloutHistory._codexRolloutHistoryActive(s, msg.id),
    });
    const composedResp = composeLiveRollout && resp.data
      ? S.codexRolloutHistory._composeCodexRolloutResp(s, msg.id, resp, {
        source: 'reconcile',
        forceMidTurnSnapshot: true,
      })
      : resp;
    if (s && composedResp.data) {
      try { cachedSnapshot._cacheSerializedSnapshot(s, composedResp, beforeMarker, { source: 'reconcile' }); } catch {}
    }
    // Unlike the proactive `snapshot` path, reconcile sends even if output landed
    // mid-serialize: the client explicitly demanded fresh authoritative state, and a
    // slightly-late fresh frame still beats the diverged frame the client is showing.
    if (ws.readyState === 1 && composedResp.data) {
      const snapshotData = cachedSnapshot._coalesceSnapshotSynchronizedFrames(composedResp.data);
      wsOutbound._wsSend(ws, JSON.stringify({
        type: 'snapshot', id: msg.id, data: snapshotData,
        ptyCols: composedResp.cols, ptyRows: composedResp.rows, scrollback: composedResp.scrollback,
        clientRestoreSeq: msg.clientRestoreSeq,
        restoreSource: 'reconcile', restoreReason: 'reconcile',
        snapshotMarker: beforeMarker || undefined,
        snapshotCurrentMarker: cachedSnapshot._snapshotOutputMarker(s),
        snapshotRequestId: reqId,
        codexRolloutComposed: composedResp.codexRolloutComposed || undefined,
        frameOwnedViewport: composedResp.frameOwnedViewport || undefined,
        terminalDisplayMode: composedResp.terminalDisplayMode || undefined,
        renderProjection: composedResp.renderProjection || undefined,
        fp: composedResp.fp,
      }));
    }
  };
  S.headlessWorker.on('message', onSnap);
  S.headlessWorker.postMessage({ type: 'serialize', sessionId: msg.id, requestId: reqId, scrollback: scrollbackRows });
  // The serialize runs at the CLIENT's dims; restore the mirror to the authoritative PTY
  // grid afterwards (FIFO after serialize) — the mirror must always match the grid the
  // TUI believes in (see handleReflow). Without this, a reconcile during a deferred
  // rows-only resize stranded the mirror at the client grid and the TUI corrupted the
  // mirror content for the rest of the hold (ghost "Working…" rows mid-transcript).
  if (session._ptyCols > 0 && session._ptyRows > 0 && reconcileGrid.cols && reconcileGrid.rows
      && (session._ptyCols !== reconcileGrid.cols || session._ptyRows !== reconcileGrid.rows)) {
    try { S.headlessWorker.postMessage({ type: 'resize', sessionId: msg.id, cols: session._ptyCols, rows: session._ptyRows }); } catch {}
  }
}


// Closing an EM
// closes its program. The rules live in lib/program/program-close.js; this is their ONE door on the
// EM's machine, so a hub-relayed frame, the phone and an older client all obey them.
//
// The "running" status is the CLIENT's own bucket, which is why the status reader below is markServer's:
// the session-list payload's `liveStatus` IS `_standupLiveStatusForSession` (resolved —
// server/parts/44-session-payload.js:74 computes it, :228 emits it; the client turns exactly that
// string into `cls` at public/js/core/session-selectors.js:201/237/292 ->
// public/js/session-phase.js:174 -> activeStatusBucket at public/index.html:25391).
const markServer = require('./19-mark-server');
const mainDbCensus = require('../../lib/main-db-census');
const programClose = require('../../lib/program/program-close');

/** The program store's owner mutation — the same surface lib/program/events-wiring.js reads. */
function _programStoreMutate(op, args) {
  const dbModule = S.dbModule;
  if (dbModule && typeof dbModule.programStoreMutate === 'function') return dbModule.programStoreMutate(op, args);
  if (dbModule && typeof dbModule.runDbOwnerMutationAction === 'function') return dbModule.runDbOwnerMutationAction('programStoreMutate', [op, args]);
  throw Object.assign(new Error('program close: no program store is configured'), { code: 'store_unavailable' });
}

/** Programs are domain 'core' (lib/program/events-wiring.js:263 reads this same handle). */
function _programCoreHandle() {
  const dbModule = S.dbModule;
  if (!dbModule) return null;
  if (typeof dbModule.dbFor === 'function') return dbModule.dbFor('programs');
  return typeof dbModule.getDomainDb === 'function' ? dbModule.getDomainDb('core') : null;
}

/** This machine's instance id, or '' — the conservative direction: a lane is then REMOTE, never killed here. */
function _selfInstanceId() {
  try {
    return String(S._instanceIdentityAccess.getCachedInstanceId() || '');
  } catch (error) {
    console.warn('[program-close] instance identity unavailable:', (error && error.message) || error);
    return '';
  }
}

function _programCloseDeps() {
  return {
    db: _programCoreHandle(),
    sessions: S.sessions,
    localInstanceId: _selfInstanceId(),
    liveStatusOf: (session) => markServer._standupLiveStatusForSession(session, Date.now()),
    mutate: _programStoreMutate,
    now: Date.now,
    grants: (S._deps && S._deps.grants) || null,
  };
}

/**
 * After a user close, end a program its EM no longer owns — the SAME deferred schedule the lead's
 * terminal-worker hide uses (lib/session-create/worker-lead-close.js), so the reads run outside this
 * request zone and after the closing session is marked `_closing`.
 */
function _scheduleEndProgramIfOrphaned(sessionId) {
  mainDbCensus.runOutsideRequestZone(() => setImmediate(() => {
    programClose.endProgramIfOrphaned(sessionId, _programCloseDeps()).catch((error) => {
      console.warn(`[program-close] orphan end for ${sessionId} failed:`, (error && error.message) || error);
    });
  }));
}

/**
 * The program this close acts on, or null. SYNCHRONOUS on purpose: every close that is not an EM of an
 * ACTIVE program — the overwhelming majority — must reach the ordinary path in the SAME turn, with no
 * await in between (`tests/codex-resume-loading-server.test.js` pins that ordering).
 * @returns {null|{programId:string, label:string, lanes:Array<object>}}
 */
function _programCloseRuleFor(msg) {
  return programClose.programOfEm(msg.id, _programCloseDeps());
}

/**
 * Resolve an EM close. @returns {Promise<true>} the frame is fully answered here — refused,
 * or the cascade closed every lane, the EM and the program — and the ordinary close must not run.
 */
async function _applyProgramCloseRule(rule, ws, msg, triggerSource) {
  const deps = _programCloseDeps();
  const running = rule.lanes.filter((lane) => lane.running);
  if (running.length && msg.closeRunningLanes !== true) {
    // NOTHING is closed. The refusal goes to the socket that asked; its own `error` handler drops
    // `pendingCloseIds` and toasts `message` (public/index.html:4295-4299), so no client change is needed.
    wsOutbound._wsSend(ws, {
      type: 'error',
      id: msg.id,
      code: 'program_lanes_running',
      message: `${rule.label} still has ${running.length} running lane(s): ${running.map((lane) => lane.slug || lane.id).join(', ')}. Close them first, or wait.`,
      lanes: running.map((lane) => ({ id: lane.id, slug: lane.slug, title: lane.title })),
    });
    return true;
  }
  // The lanes first, the EM last — one close path for all of them.
  for (const lane of rule.lanes) {
    if (!lane.local || !lane.live || !lane.id) continue;
    await closeSessionByOwner(lane.id, {
      reason: 'program_close_cascade', ws, programCascade: true,
      source: 'program-close-cascade', triggerSource,
    });
  }
  await closeSessionByOwner(msg.id, {
    ws, programCascade: true, source: 'program-close-em', triggerSource,
  });
  // Stamp what is still open, then end the program by owner. A lane on ANOTHER machine
  // is named in `leftLanes` instead — this server neither kills it nor pretends it closed it.
  await programClose.endProgramByOwner({
    programId: rule.programId,
    reason: programClose.OWNER_CLOSE_REASON,
    leftLanes: rule.lanes.filter((lane) => !lane.local && lane.id).map((lane) => lane.id),
  }, deps);
  return true;
}

function handleKill(ws, msg) {
  if (S._ownerRecovery.rejectRequest(ws, msg)) return null; handleKillAsync(ws, msg).catch((e) => {
    console.error('[kill] error:', e && e.message ? e.message : e);
  });
}

/**
 * The ONE answer for a
 * close naming an id this server does not hold — the existing `[kill-drop]` line plus a
 * `session_not_found` frame to the ASKING socket. The client's `error` handler drops the id from
 * `pendingCloseIds` (public/index.html:4295-4299), so a close that can never complete stops holding a
 * pending entry and a disabled ×. `ws` is null on the cascade lane and on any non-socket caller —
 * then there is nobody to answer.
 */
function _answerUnknownSessionClose(ws, sessionId) {
  console.warn(`[kill-drop] site=unknown-id id=${String(sessionId || '').slice(0, 200)}`);
  if (ws && ws.readyState === 1) {
    wsOutbound._wsSend(ws, {
      type: 'error', id: String(sessionId || ''), code: 'session_not_found', message: 'That session is already closed.',
    });
  }
}

async function handleKillAsync(ws, msg, { source = 'handle-kill' } = {}) {
  if (S._ownerRecovery.rejectRequest(ws, msg)) return null; const session = S.sessions.get(msg.id);
  if (!session) { _answerUnknownSessionClose(ws, msg.id); return; }
  // Before ANYTHING on this session is touched. No await on the ordinary path (the rule
  // is null for every session that is not an active program's EM), so the acceptance below is still
  // set in this same turn.
  const programCloseRule = _programCloseRuleFor(msg);
  if (programCloseRule) return _applyProgramCloseRule(programCloseRule, ws, msg, source);
  // The ordinary press: `reason` keeps the existing retire label `'kill'` byte-identically (only the
  // cascade's LANES pass 'program_close_cascade' — see closeSessionByOwner).
  // `source` is the caller's STATIC call-site label (default `'handle-kill'`); a caller that is
  // not the raw kill frame — a group close route, the session-cleanup sweep, a best-of pass — names
  // itself here, so the journal says which server path asked. It is never read from `msg`, and the
  // program cascade carries it through as `triggerSource` so the lane/EM records keep the original
  // caller as well as their own immediate label.
  return closeSessionByOwner(msg.id, { reason: 'kill', ws, source });
}

/**
 * THE one owner close of one session — the body `handleKillAsync` used to
 * inline, exported so the program rules can close a lane through the very same path the × uses (no
 * second killer, no direct PTY signal). `programCascade` marks a close made BY the cascade, whose
 * own end-of-program write is the authority — so no follow-up close is scheduled for it.
 * Once a close is ACCEPTED (the
 * session exists and the owner guard did not refuse it) and BEFORE any of the teardown below — the
 * `_closing` flag, the close broadcast, the PTY signal, the startup-task retirement — one provenance
 * line goes to `<dataDir>/session-close-journal.jsonl`. It is synchronous and best-effort: a write
 * failure returns false through the shared journaller and changes nothing about the close.
 * @param {string} sessionId
 * @param {{reason?:string, ws?:object|null, programCascade?:boolean, source?:string,
 *   triggerSource?:string}} [opts] `reason` is the retire LABEL
 *   `getHeadless._retireStartupTaskForUserClose` logs: `'kill'` for an ordinary user close
 *   (byte-identical to the earlier handler, which passed the literal) and `'program_close_cascade'`
 *   for a lane the cascade closes. `source` is the STATIC call-site label the journal records —
 *   never read from the incoming message. `triggerSource` defaults to `source` and is only DIFFERENT
 *   on a cascade close, where `_applyProgramCloseRule` passes the original caller's `source` through.
 */
async function closeSessionByOwner(sessionId, {
  reason = 'kill', ws = null, programCascade = false,
  source = 'close-session-by-owner', triggerSource = source,
} = {}) {
  const session = S.sessions.get(sessionId);
  if (!session) { _answerUnknownSessionClose(ws, sessionId); return; }
  const ownerDecision = apiInstance._sessionOwnerDecision(sessionId);
  if (!ownerDecision.ok) {
    if (apiInstance._ownerDecisionInvalidRequest(ownerDecision)) return;
    apiInstance._emitOwnerMismatchDiagnostic(ownerDecision);
  }
  // The acceptance record. Refusals above never reach here (`!session` answers and returns, an
  // owner refusal returns), so an unknown or refused close writes nothing — and this runs in the same
  // turn as the close, before the teardown below, never awaiting the database.
  sessionCloseJournal.appendSessionCloseRecord({ sessionId, reason, source, triggerSource, ws });
  session._closing = true;
  // An explicit user close ends this session id's lifecycle — drop any resume_blocked
  // quarantine mark for it now instead of letting the in-memory map grow unbounded across a
  // long-running process. A brand-new session created afterward (e.g. via "Start fresh here")
  // gets its own id anyway, so there is nothing left to protect by keeping this entry.
  fireResume.clearSessionResumeBlocked(sessionId);
  // Killing the session denies any parked hook approval (the tool must not run after
  // the user closed the session) and releases the held PreToolUse response.
  waitState._resolveHookApproval(sessionId, 'deny', 'session-killed');
  // A user close of a lead hides its terminal workers at once (deferred outside any request zone).
  if (session.agentRole !== 'worker') require('../../lib/session-create/worker-lead-close').scheduleHideTerminalWorkersOfLead(sessionId, { dbModule: S.dbModule, retireWorkerLater: S.delegateWorker.retireWorkerLater });
  // The same deferred schedule — an EM-less program ends with its last live lane.
  if (!programCascade) _scheduleEndProgramIfOrphaned(sessionId);
  // Worktree finish gate. The gate is the closer's decision, so it is sent only to the
  // socket that closed the session (never broadcast). Async fire-and-forget; never block shutdown.
  _maybeSendWorktreeFinishGate(session, sessionId, ws).catch(e => console.error('[kill] worktree-finish-check error:', e.message));
  if (session.type === 'memda' || session.transport === 'acp') {
    await getHeadless._retireStartupTaskForUserClose(sessionId, reason);
    if (session.abortController) session.abortController.abort();
    if (session.transport === 'acp') await S.dshRuntime.stop(sessionId, { reason: 'session-killed' });
    const exitPayload = JSON.stringify({ type: 'exit', id: sessionId, exitCode: 0, intentional: true });
    for (const client of session.clients) {
      if (client.readyState === 1) wsOutbound._wsSend(client, exitPayload);
    }
    await getHeadless._destroySession(sessionId, 'session-deleted');
    S.agentSessionKernel.forgetSession(sessionId);
    S.sessionDiagnostics.clear(sessionId); // Session fully retired -- ring must not outlive it
    heartbeatToken.broadcastSessionList(true, { reason: 'session-delete' });
    return;
  }
  session._intentionalKill = true;
  session._userCloseAccepted = true; // inventory stops listing it now; the kill always ends in exit + delete
  // Announce the close before anything is awaited, so no racing list can put the tab back.
  heartbeatToken.broadcastSessionList(true, { reason: 'session-close' });
  if (S.RESUME_LIFECYCLE_V2_ENABLED && session._resumeAttemptState) {
    S._resumeLifecycleCoordinator.dispatch(session, {
      type: S.RESUME_EVENT.CANCEL,
      generation: session._launchPlanGeneration,
      at: Date.now(),
    });
  }
  if (!session.ptyProcess) {
    await getHeadless._retireStartupTaskForUserClose(sessionId, reason);
    const exitPayload = JSON.stringify({ type: 'exit', id: sessionId, exitCode: 0, intentional: true });
    for (const client of session.clients || []) {
      try { if (client.readyState === 1) wsOutbound._wsSend(client, exitPayload); } catch {}
    }
    await getHeadless._destroySession(sessionId, 'session-deleted');
    S.agentSessionKernel.forgetSession(sessionId);
    S.sessionDiagnostics.clear(sessionId); // Session fully retired -- ring must not outlive it
    heartbeatToken.broadcastSessionList(true, { reason: 'session-delete' });
    return;
  }
  // Submit the durable startup_task retire FIRST — the op FIFO-queues on the DB owner, so a
  // restart racing this exit still finds it queued — then signal the PTY at once and await the
  // retire after. The PTY onExit retire stays as the idempotent backstop.
  const retire = getHeadless._retireStartupTaskForUserClose(sessionId, reason);
  try { S._killSessionProcess(session, 'user_close'); } catch { /* expected: a PTY already gone on user close must not fail the close handler */ }
  await retire;
}

/**
 * THE one runtime close for a
 * program lane — what `lib/program/lane-close.js#closeLaneSession` calls through its injected dep.
 *
 * Why it exists: the earlier lane close PARKED (a placeholder stays in the session map, so the
 * desktop client's terminal-bootstrap — and other legitimate revivers — could start it again
 * repeatedly). This goes through `closeSessionByOwner`, the SAME close the
 * × button uses (no second killer), so the process exits, the startup task is retired and the
 * session leaves the map; the transcript and the `ctm_sessions` row stay, so Recent Sessions lists it
 * and `lane_resume` can relaunch the SAME id.
 *
 * The gate (`laneCloseBlockers`, pure) is where the EM's end differs from a blind kill: a
 * RUNNING turn, a pending approval/question, queued input, a live background shell and a draft typed in
 * the last LANE_CLOSE_GRACE_MS all DEFER the close (the caller records `blockers` and the 60 s watchdog
 * retries). A lifecycle PIN is deliberately NOT among them — lanes are not pinnable
 * A stale row pin is the owner's, not a reason to keep a finished lane's process
 * alive. A draft OLDER than the grace is a stale program delivery: its text is copied
 * (capped) into the result so `ended_json.close.draft` keeps it, and the close proceeds.
 *
 * @param {string} sessionId
 * @param {{now?:number, ticketId?:string, endedAtMs?:number|null}} [opts] `ticketId` is the freshness
 *   handle: when the caller names the lane, this closer re-reads the ROW immediately before it closes
 *   anything, so a lane the EM released (or un-ended) after the caller's last read is never closed on a
 *   stale list. `endedAtMs` is the lane's end: a session the OWNER resumed or typed into
 *   after it is never closed at all.
 * @returns {Promise<{state:'closed'|'absent'|'deferred'|'released'|'reclaimed', cause?:string, blockers?:string[], draft?:string}>}
 */
async function closeLaneRuntime(sessionId, { now = Date.now(), ticketId = '', endedAtMs = null } = {}) {
  // Lazy require: server/parts/19-mark-server.js requires THIS module, so a top-level require of
  // 26-record-lifecycle would close a load cycle (39 -> 26 -> 19 -> 39).
  const recordLifecycle = require('./26-record-lifecycle');
  const laneClose = require('../../lib/program/lane-close');
  const id = String(sessionId == null ? '' : sessionId).trim();
  const session = id ? S.sessions.get(id) : null;
  if (!session) return { state: 'absent' };
  // The OWNER's own act wins over the lane's end. Asked FIRST, before the
  // blockers — the incident was a session resumed and closed moments later, and a blocker
  // read would only have deferred it into the same loss on the next tick. `lane-close.js#ownerReclaimCause`
  // is the one reader of the two stamps the owner's doors write.
  if (typeof endedAtMs === 'number' && Number.isFinite(endedAtMs)) {
    const cause = laneClose.ownerReclaimCause(session, endedAtMs);
    if (cause) return { state: 'reclaimed', cause };
  }
  let draft = '';
  // A placeholder (no PTY) has no live composer and nothing to protect: it closes at once, and
  // `closeSessionByOwner`'s own !ptyProcess branch retires + destroys it.
  if (session.ptyProcess) {
    // The composer verdict is read EXACTLY as lib/session-park.js#parkSession reads it (flush the
    // mirror feed, then the bounded row read), and it lands on the session BEFORE the view is taken —
    // `_sessionLifecycleView` reports `_parkComposerDraft.state` as its `composerDraft`.
    if (typeof S.readComposerDraft === 'function') {
      session._parkComposerDraft = await S.readComposerDraft(session, { getRows: getHeadless._getHeadlessRows });
    }
    const view = {
      ...recordLifecycle._sessionLifecycleView(session),
      // The same two fields lib/terminal-output-flush.js reads: a session records its last input on
      // whichever of the two its writer set.
      lastUserInputAt: Number(session.lastUserInputAt || session._lastInputTs || 0),
    };
    const blockers = laneClose.laneCloseBlockers(view, now);
    if (blockers.length) return { state: 'deferred', blockers };
    if (view.composerDraft === 'text') draft = await _laneDraftText(id, laneClose.LANE_CLOSE_DRAFT_MAX_CHARS);
  }
  // Re-read the lane ROW now — the caller's lane object was read up to a tick
  // (60 s) ago, and a release written since then means this session is no longer this lane's to close.
  // Asked IMMEDIATELY before the one owner close below, so the window between the question and the
  // action is as small as this file can make it. No `ticketId` (a caller that names no lane) keeps the
  // previous behaviour exactly.
  if (ticketId && !_laneStillOwnedByTicket(String(ticketId))) return { state: 'released' };
  // The ONE owner close, with the lane retire label (and this pass's own static source).
  await closeSessionByOwner(id, { reason: laneClose.LANE_CLOSE_REASON, source: 'program-lane-close' });
  return draft ? { state: 'closed', draft } : { state: 'closed' };
}

/**
 * Does `program_lanes.ticket_id` still say this lane owns its session, as of RIGHT NOW?
 *
 * The same core handle every other program read in this file uses (`_programCoreHandle`), the same
 * `ended_json` shape `store-read.js` parses, and the same `laneOwnsSession` predicate the closers ask —
 * one rule, asked twice (at tick time and at close time) instead of trusted once.
 *
 * `ended_json IS NULL` is FALSE here (the row's own freshness clause): an un-ended lane is one the EM resumed
 * through `lane_resume`, and a resumed lane's session is live and must never be closed by a stale tick.
 * An empty `machine_id` is required too — parity with `program_lane_end`'s own "local lanes only",
 * so a row bound to another machine is never the one this server closes.
 * A row that cannot be read (no program store on this handle) is REPORTED and answered `true` — the
 * caller's own lane object already said this lane owns its session, and a database hiccup must not
 * silently disable the whole follow-through.
 * @param {string} ticketId
 * @returns {boolean}
 */
function _laneStillOwnedByTicket(ticketId) {
  // Lazy require, like the closer above: server/parts/19-mark-server.js requires this module.
  const laneClose = require('../../lib/program/lane-close');
  const db = _programCoreHandle();
  if (!db || typeof db.prepare !== 'function') return true; // no program store here: nothing new to learn
  let row;
  try {
    row = db.prepare('SELECT ended_json, machine_id FROM program_lanes WHERE ticket_id = ?').get(String(ticketId));
  } catch (error) {
    // REPORT: an unreadable row cannot vouch for a release; keep the caller's answer (see above).
    console.warn('[program-close] fresh lane read failed:', (error && error.message) || error);
    return true;
  }
  if (!row) return false; // the lane row is gone: this lane does not own anything any more
  if (String(row.machine_id == null ? '' : row.machine_id).trim()) return false; // Not this machine's
  if (row.ended_json === null || row.ended_json === undefined) return false; // The EM resumed it
  return laneClose.laneOwnsSession({ ended_json: row.ended_json });
}

/**
 * The TEXT of the lane's stale composer draft, capped, for `ended_json.close.draft`. The park
 * verdict carries only a length (lib/park-composer-draft.js), so the rows are read once more — and only
 * when there IS a draft to copy. Never throws: a close must not be lost to an unreadable mirror.
 * @returns {Promise<string>}
 */
async function _laneDraftText(sessionId, maxChars) {
  const { composerState } = require('../../lib/terminal-composer');
  const { PARK_COMPOSER_READ_TIMEOUT_MS } = require('../../lib/park-composer-draft');
  try {
    const rows = await getHeadless._getHeadlessRows(sessionId, PARK_COMPOSER_READ_TIMEOUT_MS);
    return String(composerState(rows).text || '').slice(0, maxChars);
  } catch (error) {
    /* expected: an unreadable mirror yields no draft copy — the close itself still happens */
    return '';
  }
}

// Delegates to lib/session-workspace-binding.js's TTL-memoized safeRealpath (60s TTL, bounded
// Map) instead of a raw fs.realpathSync per call — see that file's comment for the lstat-storm
// this fixes. Fallback on lookup failure differs slightly from the old `path.resolve(p)` (it
// goes through normalizePath, which additionally expands `~` and runs path.normalize), but every
// caller here compares session/worktree paths, which are always absolute — no behavior change.
function _safePathForCompare(p) {
  if (!p) return '';
  return S._memoizedSafeRealpath(p);
}

// `preResolvedWorktrees` lets a sweep over many sessions resolve each worktree path ONCE
// (outside the per-session loop) instead of once per session × worktree — see
// _refreshSessionWorktreeStatusCache. Each entry is `{ wt, resolvedPath }`; when omitted, falls
// back to resolving on every call (still cheap thanks to _safePathForCompare's memoization, but
// callers that already have a stable worktree list for the whole sweep should hoist it).
function _findSessionWorktree(worktrees, session, preResolvedWorktrees = null, repoRoot = null) {
  const sessionPath = _safePathForCompare(session.worktree_path || session.cwd || '');
  const branch = session.branch || '';
  const resolvedList = preResolvedWorktrees
    || worktrees.map(wt => ({ wt, resolvedPath: _safePathForCompare(wt?.path || '') }));
  const pathMatches = sessionPath
    ? resolvedList
      .filter(({ resolvedPath }) => resolvedPath && (sessionPath === resolvedPath || sessionPath.startsWith(resolvedPath + path.sep)))
      .map(({ wt }) => wt)
      .sort((a, b) => String(b.path || '').length - String(a.path || '').length)
    : [];
  if (pathMatches.length > 0) return pathMatches[0];
  // A branch-name-only fallback is honoured
  // ONLY inside the session's own repository. A same-named branch in ANOTHER repo is not this
  // session's worktree — without a repo root to prove containment, there is no match at all.
  if (!branch) return null;
  const repoPrefix = repoRoot ? _safePathForCompare(repoRoot) : '';
  if (!repoPrefix) return null;
  const branchMatches = worktrees.filter(wt => wt && wt.branch === branch
    && (function (p) { return p === repoPrefix || p.startsWith(repoPrefix + path.sep); }(_safePathForCompare(wt?.path || ''))));
  return branchMatches.length === 1 ? branchMatches[0] : null;
}

function _worktreeFinishMessage(wt, branch) {
  const parts = [];
  const trackedDirty = wt.trackedDirtyFiles != null
    ? Number(wt.trackedDirtyFiles || 0)
    : Math.max(0, Number(wt.dirtyFiles || 0) - Number(wt.untrackedFiles || 0));
  if (trackedDirty > 0) parts.push(`${trackedDirty} tracked dirty file(s)`);
  if ((wt.unmergedCommits || 0) > 0) parts.push(`${wt.unmergedCommits} unmerged commit(s)`);
  if ((wt.behind || 0) > 0) parts.push(`${wt.behind} behind main`);
  const detail = parts.length ? parts.join(', ') : (wt.summary || wt.state || 'unfinished work');
  return `Worktree \`${branch}\` still has ${detail}. Choose how to finish it.`;
} // root -> promise
// Cheap main-branch sha probe — ONE rev-parse in the dedicated worker. Used to
// invalidate the worktree cache the moment main itself moves (e.g. a merge-to-main from
// another worktree or terminal) so every worktree's ahead/behind badge refreshes promptly
// instead of waiting out the 30s TTL. Returns '' on any failure (→ never forces a recompute).
function _cheapMainSha(root) {
  return runCtm._runWorktreeWorkerOp('mainSha', { cwd: root }, { timeoutMs: 5000 })
    .then(result => String(result?.mainSha || ''))
    .catch(() => '');
} // root -> { sha, at }
async function _cheapMainShaTtl(root) {
  const now = Date.now();
  const hit = S._mainShaProbeCache.get(root);
  if (hit && (now - hit.at) < S._MAIN_SHA_PROBE_TTL_MS) return hit.sha;
  const sha = await _cheapMainSha(root);
  S._mainShaProbeCache.set(root, { sha, at: now });
  return sha;
}

async function _cachedRichWorktrees(root, opts) {
  // autoRecover is side-effecting, but process creation still belongs in the worker.
  if (opts && opts.autoRecover) {
    const result = await runCtm._runWorktreeWorkerOp('listRichWorktrees', { cwd: root, opts });
    return Array.isArray(result?.worktrees) ? result.worktrees : [];
  }
  const force = !!(opts && opts.force);
  const now = Date.now();
  const hit = S._richWorktreesCache.get(root);
  if (!force && hit && (now - hit.at) < S._RICH_WORKTREES_CACHE_TTL_MS) {
    // Freshness: serve the cache only if main hasn't moved since it was computed. A moved
    // main means every worktree's ahead/behind is potentially stale → fall through to recompute.
    const mainSha = await _cheapMainShaTtl(root);
    if (!mainSha || mainSha === hit.mainSha) return hit.value;
  }
  if (!force && S._richWorktreesInFlight.has(root)) return S._richWorktreesInFlight.get(root);
  const promise = (async () => {
    try {
      // Offload the per-worktree Git fan-out to the dedicated worker. On worker
      // failure/timeout serve the last good list (stale); there is no main fallback.
      // The worker also returns `mainSha` (piggybacked onto the same op) so a fresh
      // compute costs ZERO extra main-thread git spawns.
      let workerMainSha = null;
      let workerFailed = false;
      let value;
      try {
        const response = await runCtm._runWorktreeWorkerOp('listRichWorktrees', { cwd: root }, { timeoutMs: 60_000 });
        if (response && typeof response.mainSha === 'string') workerMainSha = response.mainSha;
        value = Array.isArray(response?.worktrees) ? response.worktrees : (S._richWorktreesCache.get(root)?.value || []);
      } catch {
        workerFailed = true;
        value = S._richWorktreesCache.get(root)?.value || [];
      }
      if (Array.isArray(value)) {
        // Avoid a second doomed worker request on the failure path. The previous SHA keeps
        // the stale cache self-consistent until the worker recovers.
        const mainSha = workerMainSha != null
          ? workerMainSha
          : (workerFailed ? (S._richWorktreesCache.get(root)?.mainSha || '') : await _cheapMainShaTtl(root));
        if (workerMainSha != null) S._mainShaProbeCache.set(root, { sha: workerMainSha, at: Date.now() });
        S._richWorktreesCache.set(root, { at: Date.now(), value, mainSha });
        if (S._richWorktreesCache.size > 32) S._richWorktreesCache.delete(S._richWorktreesCache.keys().next().value);
        // Main moved since the last compute → force the per-session badge cache to refresh on
        // its next tick too, so OTHER worktrees' badges update promptly after a merge-to-main.
        if (mainSha && mainSha !== S._richWorktreesLastMainSha) {
          S._richWorktreesLastMainSha = mainSha;
          S._sessionWorktreeStatusLastRefreshAt = 0;
        }
      }
      return value;
    } finally {
      S._richWorktreesInFlight.delete(root);
    }
  })();
  if (!force) S._richWorktreesInFlight.set(root, promise);
  return promise;
}

function _invalidateWorktreeCaches(root) {
  S._richWorktreesCache.delete(root);
  S._richWorktreesInFlight.delete(root);
  S._mainShaProbeCache.delete(root);
  S._sessionWorktreeStatusLastRefreshAt = 0;
  try { computeWorktree._invalidateInventoryCache(); } catch (_) {}
}

async function _maybeSendWorktreeFinishGate(session, sessionId, ws) {
  if (!session) return;
  const binding = _sessionWorkspaceBindingPayload(session) || _resolveSessionWorkspaceBinding(session, []);
  const boundSession = S.sessionForWorkspaceBinding(session, binding);
  if (!boundSession || !boundSession.worktree_path) return;
  const branch = boundSession.branch || (boundSession.worktree_path.split('/').pop());
  if (!branch) return;
  if (branch === 'main' || branch === 'master') return;
  try {
    // The rich worktrees of the SESSION's OWN repository — resolved from the session's
    // own path — not CTM's checkout. A session working in another repo shows that repo's numbers.
    const ownRepoRoot = await repoToplevelFor(session.meta && session.meta.worktree_path
      || session.worktree_path || session.cwd || boundSession.worktree_path) || S._projectRoot;
    const worktrees = await _cachedRichWorktrees(ownRepoRoot);
    const freshBinding = _resolveSessionWorkspaceBinding(session, worktrees);
    const freshSession = S.sessionForWorkspaceBinding(session, freshBinding);
    const wt = _findSessionWorktree(worktrees, freshSession, null, ownRepoRoot);
    if (!wt || wt.isMain || wt.state === 'primary') return;
    const wtBranch = wt.branch || branch;
    if (wtBranch === 'main' || wtBranch === 'master') return;
    const dirtyFiles = wt.dirtyFiles || 0;
    const trackedDirtyFiles = wt.trackedDirtyFiles != null
      ? Number(wt.trackedDirtyFiles || 0)
      : Math.max(0, Number(wt.dirtyFiles || 0) - Number(wt.untrackedFiles || 0));
    const unmergedCommits = wt.unmergedCommits || 0;
    const actionableState = ['ahead', 'diverged', 'dirty', 'detached'].includes(wt.state);
    if (trackedDirtyFiles === 0 && unmergedCommits === 0 && !actionableState) return;
    const payload = {
      type: 'worktree-finish-gate',
      sessionId,
      branch: wtBranch,
      worktreeName: wt.worktreeName || path.basename(wt.path || freshSession.worktree_path),
      worktreePath: wt.path || freshSession.worktree_path,
      state: wt.state,
      ahead: wt.ahead || 0,
      behind: wt.behind || 0,
      dirtyFiles,
      trackedDirtyFiles,
      untrackedFiles: wt.untrackedFiles || 0,
      unmergedCommits,
      summary: wt.summary || '',
      recommendedAction: wt.recommendedAction || null,
      message: _worktreeFinishMessage(wt, wtBranch),
    };
    if (ws && ws.readyState === 1) wsOutbound._wsSend(ws, payload);
  } catch (e) {
    // Fallback preserves the old committed-work warning if rich status fails.
    try {
      const response = await runCtm._runWorktreeWorkerOp('getUnmergedCommitList', {
        cwd: S._projectRoot,
        branch,
        baseBranch: 'main',
      });
      const list = response?.commits || [];
      if (!list || list.length === 0) return;
      const payload = {
        type: 'worktree-finish-gate',
        sessionId,
        branch,
        worktreeName: path.basename(boundSession.worktree_path),
        worktreePath: boundSession.worktree_path,
        state: 'ahead',
        ahead: list.length,
        behind: 0,
        dirtyFiles: 0,
        unmergedCommits: list.length,
        summary: `${list.length} commit(s) not on main`,
        recommendedAction: { kind: 'finish_work', label: 'Finish', tone: 'success', reason: 'Branch has committed work not on main.' },
        message: `Worktree \`${branch}\` still has ${list.length} unmerged commit(s). Choose how to finish it.`,
      };
      if (ws && ws.readyState === 1) wsOutbound._wsSend(ws, payload);
    } catch (fallbackErr) {
      // best-effort — don't block kill on git failures
      console.error('[worktree-finish-gate] error for', branch, fallbackErr.message || e.message);
    }
  }
}

function _sessionNeedsWorktreeStatus(session) {
  if (!session) return false;
  return !!(session.worktree_path || session.cwd);
}

function _sessionWorkspaceIdentity(session) {
  if (!session?.id) return null;
  return Object.prototype.hasOwnProperty.call(session, '_workspaceIdentitySnapshot')
    ? session._workspaceIdentitySnapshot
    : null;
}

function _recordSessionRuntimeWorkContext(session, context = {}, worktrees = []) {
  if (!session) return null;
  const cwd = S.normalizeWorkspacePath(context.cwd || session.cwd || '');
  const explicitWorktreePath = S.normalizeWorkspacePath(context.worktreePath || context.worktree_path || '');
  const matchedWorktree = S.findWorkspaceWorktreeByPath(worktrees, explicitWorktreePath || cwd);
  const parsedWorktree = S.parseAgentWorktreePath(explicitWorktreePath || cwd);
  const hasExplicitRuntimePath = !!(context.cwd || explicitWorktreePath);
  const branch = S.normalizeWorkspaceBranch((matchedWorktree && matchedWorktree.branch) || context.branch || (!hasExplicitRuntimePath ? session.branch : '') || '');
  const matchedPath = S.normalizeWorkspacePath((matchedWorktree && matchedWorktree.path) || '');
  const worktreePath = matchedPath || explicitWorktreePath || (parsedWorktree ? parsedWorktree.cwd : '');
  const observedAt = Number(context.observedAt || Date.now()) || Date.now();
  const runtimeContext = {
    cwd,
    worktreePath,
    branch,
    source: String(context.source || 'runtime.current').trim() || 'runtime.current',
    confidence: matchedWorktree ? 'verified' : (String(context.confidence || 'current').trim() || 'current'),
    observedAt,
  };

  session._runtimeWorkContext = runtimeContext;
  if (cwd) session.cwd = cwd;
  if (branch) session.branch = branch;
  else if (hasExplicitRuntimePath) session.branch = '';
  if (branch && S.isWorkspaceMainBranch(branch)) {
    session.worktree_path = null;
  } else if (worktreePath && (papiCapabilities._isAgentWorktreePath(worktreePath) || matchedWorktree)) {
    session.worktree_path = worktreePath;
  } else if (hasExplicitRuntimePath) {
    session.worktree_path = null;
  }

  if (session.id) {
    S._sessionWorkspaceBindingCache.delete(session.id);
    S._sessionWorktreeStatusCache.delete(session.id);
  }
  session._workspaceBinding = null;
  return runtimeContext;
}

function _resolveSessionWorkspaceBinding(session, worktrees = []) {
  const cached = session && S._sessionWorkspaceBindingCache.get(session.id);
  if (cached && Array.isArray(worktrees) && worktrees.length === 0) return cached;
  const identity = _sessionWorkspaceIdentity(session);
  const binding = S.resolveSessionWorkspaceBinding(session, { identity, worktrees });
  if (session && binding) session._workspaceBinding = binding;
  return binding;
}

function _sessionWorkspaceBindingPayload(session, { allowColdRead = true } = {}) {
  if (!session) return null;
  let binding = S._sessionWorkspaceBindingCache.get(session.id) || session._workspaceBinding;
  if (!binding) {
    if (!allowColdRead) return null;
    binding = _resolveSessionWorkspaceBinding(session, []);
    if (binding) session._workspaceBinding = binding;
  }
  if (!binding || binding.status === 'unknown') return null;
  return binding;
}

function _normalizeSessionWorktreeStatus(session, wt) {
  if (!session || !wt) return null;
  const branch = wt.branch || session.branch || '';
  if (!branch) return null;
  const isMain = wt.isMain === true || branch === 'main' || branch === 'master';
  const mainRemote = isMain && wt.mainRemote ? wt.mainRemote : null;
  const dirtyFiles = Number(wt.dirtyFiles || 0);
  const trackedDirtyFiles = wt.trackedDirtyFiles != null
    ? Number(wt.trackedDirtyFiles || 0)
    : Math.max(0, dirtyFiles - Number(wt.untrackedFiles || 0));
  const untrackedFiles = Number(wt.untrackedFiles || 0);
  const unpushedCommits = isMain ? Number(mainRemote?.ahead || wt.unpushedCommits || 0) : 0;
  const unmergedCommits = isMain ? 0 : Number(wt.unmergedCommits || 0);
  // Whether merging this branch into main would actually change main (net content), vs.
  // having commits whose net change is already integrated/superseded. Lets the client
  // distinguish "N commits with real unmerged work" from "N commits but nothing lands".
  const netContentDiffers = isMain ? false : !!wt.netContentDiffers;
  const ahead = isMain ? unpushedCommits : Number(wt.ahead || 0);
  const behind = isMain ? Number(mainRemote?.behind || wt.behind || 0) : Number(wt.behind || 0);
  const status = {
    branch,
    worktreeName: wt.worktreeName || path.basename(wt.path || session.worktree_path || session.cwd || branch),
    worktreePath: wt.path || session.worktree_path || session.cwd || null,
    isMain,
    state: wt.state || 'unknown',
    dirtyFiles,
    trackedDirtyFiles,
    untrackedFiles,
    unmergedCommits,
    netContentDiffers,
    unpushedCommits,
    ahead,
    behind,
    summary: wt.summary || '',
    needsAttention: trackedDirtyFiles > 0 || unmergedCommits > 0 || unpushedCommits > 0,
  };
  if (mainRemote) {
    status.mainRemote = {
      remote: mainRemote.remote || '',
      ahead: Number(mainRemote.ahead || 0),
      behind: Number(mainRemote.behind || 0),
      state: mainRemote.state || '',
      summary: mainRemote.summary || '',
    };
    if (!status.summary && mainRemote.summary) status.summary = mainRemote.summary;
  }
  return status;
}

async function _refreshSessionWorktreeStatusCache(options = {}) {
  if (S._sessionWorktreeStatusRefreshInFlight) return;
  const now = Date.now();
  if (!options.force && now - S._sessionWorktreeStatusLastRefreshAt < S.SESSION_WORKTREE_STATUS_TTL_MS) return;
  S._sessionWorktreeStatusRefreshInFlight = true;
  S._sessionWorktreeStatusLastRefreshAt = now;
  try {
    for (const session of S.sessions.values()) {
      if (!_sessionNeedsWorktreeStatus(session)) continue;
      try { await S._workspaceTrackingRuntime.refresh(session, { force: !!options.force }); }
      catch (error) { wsOutbound.recordSessionDiagnostic(session.id, 'workspace-tracking-unavailable', { code: error?.code || 'refresh_failed' }); }
    }
    // Landing: one un-awaited, single-flight probe per repository with a live session.
    S._workspaceTrackingRuntime.refreshLanding(pactiveSession._listableSessions());
  } finally {
    S._sessionWorktreeStatusRefreshInFlight = false;
  }
}

function _sessionWorktreeStatusPayload(session) {
  const status = S._sessionWorktreeStatusCache.get(session?.id);
  if (!status || !status.needsAttention) return null;
  return status;
}

// Cheap per-session digest of the two off-session-field caches the lightweight payload folds in
// (worktree status + workspace binding). Fed into the broadcast memo key so a memoized IMMEDIATE
// broadcast rebuilds a session whose badge/binding changed. Mirrors EXACTLY the field set that
// `_sessionWorktreeStatusSnapshot` / `_sessionWorkspaceBindingSnapshot` use for change-detection, so
// this digest moves iff the cache-refresh would have flagged that session as changed. Scalars only —
// no JSON.stringify of the whole map, no DB read.
function _sessionWorktreeMemoSig(session) {
  const trackingSig = S.workspaceTrackingMemoSignature(S._workspaceTrackingRuntime.snapshot(session), S._workspaceTrackingRuntime.gitSnapshot(session), S._workspaceTrackingRuntime.landingView(session));
  if (trackingSig) return trackingSig;
  const id = session?.id;
  if (!id) return '';
  const wt = S._sessionWorktreeStatusCache.get(id);
  const bind = S._sessionWorkspaceBindingCache.get(id) || (session && session._workspaceBinding) || null;
  if (!wt && !bind) return '';
  let sig = '';
  if (wt) {
    sig += [wt.branch, wt.isMain, wt.state, wt.dirtyFiles, wt.trackedDirtyFiles, wt.untrackedFiles,
      wt.unmergedCommits, wt.netContentDiffers, wt.unpushedCommits, wt.ahead, wt.behind, wt.summary,
      wt.mainRemote?.state, wt.needsAttention].join('|');
  }
  sig += '#';
  if (bind) {
    sig += [bind.status, bind.branch, bind.worktreePath, bind.source, bind.confidence,
      bind.currentRuntime, bind.runtimeContextSource, bind.runtimeContextObservedAt,
      bind.hidesRuntimeBranch, bind.mismatchReason].join('|');
  }
  return sig;
}

// Targeted, lean refresh of ONE session's worktree dirty/commit badge. Called
// right after a turn finishes — the moment new commits / dirty files land. The
// 30s sweep only force-refreshes worktree status on a BRANCH change
// (`{ force: changed }`), so a same-branch turn used to leave the ✎/↑ badge
// stale for up to ~60s. This patches just this session's cache entry via a
// single-worktree git query (no full listRichWorktrees() fan-out — that path is
// a known CPU hog), and broadcasts only when the badge actually changes.
async function _refreshOneSessionWorktreeStatus(session) {
  if (!session || !_sessionNeedsWorktreeStatus(session)) return false;
  const tracking = await S._workspaceTrackingRuntime.refresh(session, { force: true });
  if (tracking.handled) return tracking.changed;
  const binding = _resolveSessionWorkspaceBinding(session, []);
  const boundSession = S.sessionForWorkspaceBinding(session, binding);
  const wtPath = boundSession?.worktree_path || boundSession?.cwd || session.cwd;
  if (!wtPath) return false;
  let wt = null;
  // Keep targeted status in the same dedicated lane as every other worktree Git command.
  // Worker failure preserves the cached badge; it never starts a process on main.
  try {
    // No hard-coded base. The worker
    // resolves the base from THIS session's worktree (its own repo, its own origin/HEAD), so a session
    // whose cwd is a foreign checkout no longer gets CTM-checkout numbers.
    const response = await runCtm._runWorktreeWorkerOp('richWorktreeStatusForPath', {
      worktreePath: wtPath,
    }, { timeoutMs: 5000 });
    wt = response?.worktree || null;
  } catch { return false; }
  const status = _normalizeSessionWorktreeStatus(boundSession, wt);
  const id = session.id;
  const prev = S._sessionWorktreeStatusCache.get(id) || null;
  const next = status && status.needsAttention ? status : null;
  const before = prev ? JSON.stringify(prev) : '';
  const after = next ? JSON.stringify(next) : '';
  if (before === after) return false;
  if (next) S._sessionWorktreeStatusCache.set(id, next);
  else S._sessionWorktreeStatusCache.delete(id);
  heartbeatToken.broadcastSessionList(true, { reason: 'worktree-status' });
  return true;
}
exports._recordGridProvenanceDiagnostic = _recordGridProvenanceDiagnostic;
exports._sendTerminalGeometryFenceAck = _sendTerminalGeometryFenceAck;
exports._recordRenderChurn = _recordRenderChurn;
exports.handleReconcile = handleReconcile;
exports.handleKill = handleKill;
exports.handleKillAsync = handleKillAsync;
// The ONE close path, by session id — what the program rules close a lane with.
exports.closeSessionByOwner = closeSessionByOwner;
// The program lane's runtime close — the injected dep of
// lib/program/lane-close.js#closeLaneSession (wired at server/init/14.js and lib/program/watchdog-wiring.js).
exports.closeLaneRuntime = closeLaneRuntime;
exports._safePathForCompare = _safePathForCompare;
exports._findSessionWorktree = _findSessionWorktree;
exports._worktreeFinishMessage = _worktreeFinishMessage;
exports._cheapMainSha = _cheapMainSha;
exports._cheapMainShaTtl = _cheapMainShaTtl;
exports._cachedRichWorktrees = _cachedRichWorktrees;
exports._invalidateWorktreeCaches = _invalidateWorktreeCaches;
exports._maybeSendWorktreeFinishGate = _maybeSendWorktreeFinishGate;
exports._sessionNeedsWorktreeStatus = _sessionNeedsWorktreeStatus;
exports._sessionWorkspaceIdentity = _sessionWorkspaceIdentity;
exports._recordSessionRuntimeWorkContext = _recordSessionRuntimeWorkContext;
exports._resolveSessionWorkspaceBinding = _resolveSessionWorkspaceBinding;
exports._sessionWorkspaceBindingPayload = _sessionWorkspaceBindingPayload;
exports._normalizeSessionWorktreeStatus = _normalizeSessionWorktreeStatus;
exports._refreshSessionWorktreeStatusCache = _refreshSessionWorktreeStatusCache;
exports._sessionWorktreeStatusPayload = _sessionWorktreeStatusPayload;
exports._sessionWorktreeMemoSig = _sessionWorktreeMemoSig;
exports._refreshOneSessionWorktreeStatus = _refreshOneSessionWorktreeStatus;
