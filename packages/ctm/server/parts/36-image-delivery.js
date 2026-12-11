const S = require('../state');
// The one copy of the path
// algebra, whose `pathFlavor` folds an os ('win32' | 'darwin' | 'linux') to a path flavor. The flavor
// is always an ARGUMENT, never the ambient platform.
const fsPath = require('@memda/shared/platform/fs-path');
// The same pre-dispatch hook chain
// dispatchWs() runs, so the session-inventory fan-out can hand a mirror row to the relay.
const { runWsPreDispatchHooks } = require('../../lib/ws-router');
// The box-side
// effectively-once gate for replayed relayed input (hwm dedupe + current-socket gate).
const relayInputDedupe = require('../../lib/relay-input-dedupe');
// The box-side arbiter
// for a HELD relayed keystroke — direct-input map plus the precedence verdict at admission.
const relayHeldOrder = require('../../lib/relay-held-order');
// The box half of the per-minute `relay-input-rollup` row — fed by the dedupe gate's
// outcomes below, written through the box's OWN diagnostic sink (wsOutbound.recordSessionDiagnostic).
const relayInputRollup = require('../../lib/relay-input-rollup');
const wsOutbound = require('./01-ws-outbound');
// The rollup's pure deps: the real clock, and the box's one diagnostic sink. Built once (module scope),
// so the hot input path allocates nothing for it.
const relayInputRollupDeps = { now: () => Date.now(), recordDiagnostic: (sessionId, event, details) => wsOutbound.recordSessionDiagnostic(sessionId, event, details) };
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const recordRuntime = require('./14-record-runtime');
const markServer = require('./19-mark-server');
const broadcastAnalysis = require('./25-broadcast-analysis');
const recordLifecycle = require('./26-record-lifecycle');
const terminalTail = require('./28-terminal-tail');
const waitState = require('./30-wait-state');
const resumeLifecycle = require('./32-resume-lifecycle');
const fireResume = require('./33-fire-resume');
const executeGeometry = require('./37-execute-geometry');
const apiInstance = require('./48-api-instance');
const startDeferred = require('./54-start-deferred');
const TERMINAL_BOOTSTRAP_ACK_TIMEOUT_MS = 15_000;
const TERMINAL_BOOTSTRAP_INSTALL_TIMEOUT_MS = 5_000;
const TERMINAL_BOOTSTRAP_FLUSH_TIMEOUT_MS = 5_000;



function _sendTerminalBootstrapFailed(ws, id, reason, retryable = true, meta = {}) {
  // Record on EVERY failed
  // handshake, including a socket that has already closed (readyState !== 1 below still
  // returns before sending) -- today nothing is recorded on either failure path, so a live
  // incident like the restore-window race leaves zero trace. Record before the readyState
  // gate so a closed socket's failure is not silently dropped from telemetry too.
  if (id) {
    wsOutbound.recordSessionDiagnostic(id, 'terminal-bootstrap-failed', {
      reason: String(reason || 'failed'), retryable: retryable === true,
      phase: meta.phase || '', restoreInProgress: S._restoreInProgress === true,
      clientId: String(ws?.clientId || '').slice(0, 12), socketGeneration: Number(ws?.socketGeneration || 0),
    });
  }
  if (!ws || ws.readyState !== 1 || !id) return false;
  return wsOutbound._wsSend(ws, {
    type: 'terminal-bootstrap-failed', id: String(id),
    reason: String(reason || 'failed'), retryable: retryable === true,
  }, { class: 'interactive', channel: 'terminal-bootstrap', sessionId: id });
}

function _clearTerminalBootstrapGate(ws, id, {
  cancelWorker = true, detachProvisional = true, reason = '', notify = false,
} = {}) {
  const gate = ws?._terminalBootstrapGates?.get(id);
  if (!gate) return false;
  if (gate.timer) clearTimeout(gate.timer);
  if (gate.onSerialized) S.headlessWorker.off('message', gate.onSerialized);
  ws._terminalBootstrapGates.delete(id);
  if (notify) _sendTerminalBootstrapFailed(ws, id, reason || 'deadline', true, { phase: gate.phase });
  if (detachProvisional && gate.provisionalAttached) {
    const session = S.sessions.get(id);
    if (session) _detachTerminalBootstrapSocket(session, id, ws);
    gate.provisionalAttached = false;
  }
  if (cancelWorker) {
    try {
      S.headlessWorker.postMessage({
        type: 'terminal-bootstrap-cancel', sessionId: id,
        clientId: String(ws.clientId || ''), socketGeneration: Number(ws.socketGeneration || 0),
      });
    } catch (error) { wsOutbound._reportWorkerIpc('terminal-bootstrap-cancel', error, id); }
  }
  return true;
}

function _armTerminalBootstrapGateDeadline(ws, id, gate, phase) {
  if (gate.timer) clearTimeout(gate.timer);
  // Stamp how long the phase we
  // are LEAVING took before overwriting gate.phase/phaseStartedAt below, so a successful
  // handshake's `terminal-bootstrap-complete` diagnostic can report per-phase timing.
  if (gate.phase && Number.isFinite(gate.phaseStartedAt)) {
    if (!gate.phaseDurations) gate.phaseDurations = {};
    gate.phaseDurations[gate.phase] = Date.now() - gate.phaseStartedAt;
  }
  gate.phase = phase;
  const phaseCap = phase === 'serializing'
    ? S.CTM_INTERACTIVE_SERIALIZE_TIMEOUT_MS
    : phase === 'await-ack'
      ? TERMINAL_BOOTSTRAP_ACK_TIMEOUT_MS
      : phase === 'installing'
        ? TERMINAL_BOOTSTRAP_INSTALL_TIMEOUT_MS
        : TERMINAL_BOOTSTRAP_FLUSH_TIMEOUT_MS;
  gate.phaseStartedAt = Date.now();
  const deadline = Math.min(
    Number(gate.absoluteDeadlineAt || 0),
    gate.phaseStartedAt + Math.max(1, Number(phaseCap || 0)),
  );
  const remaining = Math.max(0, deadline - Date.now());
  gate.timer = setTimeout(() => _clearTerminalBootstrapGate(ws, id, {
    reason: 'deadline', notify: true,
  }), remaining);
}

function _detachTerminalBootstrapSocket(session, id, ws) {
  // The bootstrap route for this socket is being dropped (never completed, or replaced).
  wsOutbound._notifyStateSyncClientDetached(id, ws, { source: 'bootstrap-reset' });
  session.clients = (session.clients || []).filter(client => client !== ws);
  _forgetViewer(ws, id);
  S._viewerArbitration(session, id);
  executeGeometry._broadcastViewerRoles(session, id);
  _flowOnViewerChange(session, id, ws);
}

function handleSessionInventory(ws, msg, ctx) {
  const rows = Array.isArray(msg?.sessions) ? msg.sessions : null;
  if (!rows || rows.length > 128) return;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Object.keys(row).length !== 2
        || typeof row.id !== 'string' || !Number.isSafeInteger(row.lastAppliedSeq)
        || row.lastAppliedSeq < 0) continue;
    const single = {
      type: 'terminal-bootstrap',
      id: row.id,
      lastAppliedSeq: row.lastAppliedSeq,
      // Inventory intentionally carries only { id, lastAppliedSeq }; it has no client proof
      // that this is the same process generation. Zero forces a truthful base after restart even
      // when an unrelated new process happens to begin at the same sequence.
      knownProcessGeneration: 0,
    };
    // The hub must never answer for a session another machine owns. Offer the
    // row to the relay pre-dispatch hooks first; a row the relay claims (a box mirror id) travels
    // to its owner, and the hub does NOT answer it locally with a false session-not-found.
    // `ctx` is optional, so existing direct callers keep today's local-only fan-out byte for byte.
    if (ctx && runWsPreDispatchHooks(ctx, single)) continue;
    S.attachGeometry.handleTerminalBootstrap(ws, single);
  }
}

function _rebootstrapRoute({ ws, sessionId, attempt }) {
  if (!ws || ws.readyState !== 1 || !S.sessions.get(sessionId)) return { sent: false };
  const sent = wsOutbound._wsSend(ws, { type: 'terminal-route-rebootstrap', id: String(sessionId), attempt: Number(attempt) || 1, reason: 'route_unavailable' },
    { class: 'interactive', channel: 'terminal-bootstrap', sessionId: String(sessionId) }) === S.ADMISSION_RESULTS.SENT;
  wsOutbound.recordSessionDiagnostic(sessionId, 'terminal-route-rebootstrap', { attempt, sent, clientId: String(ws.clientId || '') }); return { sent };
}


function handleTerminalBootstrapAck(ws, msg) {
  let ack;
  try { ack = S.parseTerminalBootstrapAck(msg); } catch { return; }
  const gate = ws?._terminalBootstrapGates?.get(ack.id);
  // A genuine baseSeq mismatch against a
  // LIVE await-ack gate (as opposed to no gate at all, or a gate in a different phase -- both of
  // which are ordinary stale/duplicate acks) is otherwise dropped with no trace. Diagnostic only
  // -- still drops, never repairs or accepts the ack.
  if (gate && gate.phase === 'await-ack' && Number(gate.baseSeq) !== ack.baseSeq) {
    wsOutbound.recordSessionDiagnostic(ack.id, 'terminal-bootstrap-ack-mismatch', {
      clientId: String(ws?.clientId || '').slice(0, 12),
      socketGeneration: Number(ws?.socketGeneration || 0),
      gateBaseSeq: Number(gate.baseSeq) || 0,
      ackBaseSeq: Number(ack.baseSeq) || 0,
    });
  }
  if (!gate || gate.phase !== 'await-ack' || Number(gate.baseSeq) !== ack.baseSeq) return;
  const session = S.sessions.get(ack.id);
  if (!session || session._exited || !session.ptyProcess
      || waitState._terminalProcessGeneration(session) !== gate.processGeneration) {
    return _clearTerminalBootstrapGate(ws, ack.id, {
      reason: 'process-replaced', notify: true,
    });
  }
  _armTerminalBootstrapGateDeadline(ws, ack.id, gate, 'installing');
  S.headlessWorker.postMessage({
    type: 'terminal-bootstrap-ack', sessionId: ack.id, requestId: gate.requestId,
    clientId: String(ws.clientId || ''), socketGeneration: Number(ws.socketGeneration || 0), baseSeq: ack.baseSeq,
  });
}

function handleDetach(ws, msg) {
  _clearTerminalBootstrapGate(ws, String(msg?.id || ''));
  // The client asked to detach (its own `detach` message).
  if (msg.id) wsOutbound._notifyStateSyncClientDetached(msg.id, ws, { source: 'detach-msg' });
  const session = S.sessions.get(msg.id);
  if (session) {
    session.clients = session.clients.filter(c => c !== ws);
    _forgetViewer(ws, msg.id);
    if (!executeGeometry._handoffGeometryFocusAfterDeparture(session, msg.id, ws, 'detach')) {
      S._viewerArbitration(session, msg.id);
      executeGeometry._broadcastViewerRoles(session, msg.id);
    }
    _flowOnViewerChange(session, msg.id, ws);
    S.sessionEvents.emit('session:detached', { id: msg.id, clientCount: session.clients.length });
  }
}

function _resumeInputStatusFromEnvelope(envelope) {
  const result = String(envelope?.result || '');
  if (result === 'delivered' || result === 'confirmed') return 'pty_written';
  // 'held' is deleted -- the enter-advance flow's own 'deferred' result (text typed,
  // Enter not yet sent) is the only remaining envelope.result this public 'held' status maps.
  if (result === 'deferred') return 'held';
  if (result === 'accepted' || result === 'received') return 'accepted';
  if (result === 'rejected' || result === 'refused' || result === 'dedup') return 'refused';
  return envelope ? 'unknown' : 'not_found';
}

async function _executeTerminalInputPlan(ws, msg, existingInput, options = {}) {
  const session = S.sessions.get(String(msg && msg.id || ''));
  if (!session) return;
  // Rebuild from canonical text + structured attachments. The client plan is
  // only an envelope marker; its steps and delays are never trusted.
  const plan = terminalTail._terminalInputPlanForSession(
    session,
    String(msg && msg.data || ''),
    Array.isArray(msg.attachments) ? msg.attachments : [],
    true,
  );
  if (!plan.steps.length) return;

  const clientMessageId = S.agentSessionKernel.normalizeClientMessageId(msg.clientMessageId);
  // A refused entry kept no bytes, so a resend is a fresh attempt, unless it
  // is still sitting in the park queue (the one refusal that also retains bytes).
  if (existingInput && existingInput.result === 'refused' && !_resendBlockedByParkQueue(session, clientMessageId)) {
    existingInput = null;
  }
  if (existingInput && existingInput.result === 'delivered') {
    return await S.terminalInputPrepared._handleInputPrepared(ws, {
      ...msg, inputPlan: undefined, data: '\r', commit: true,
    }, existingInput, options);
  }
  if (existingInput && ['rejected', 'refused'].includes(existingInput.result)) {
    return { durableInputPhase: 'refused', reason: existingInput.resultReason || existingInput.result };
  }

  // If the text phase survived a restart but Enter did not, resume at Enter.
  // This preserves the existing accepted→delivered envelope recovery contract.
  const resumeAtCommit = !!existingInput;
  let acceptedInput = existingInput;
  let output;
  let firstPaste = true;
  for (const step of plan.steps) {
    if (!step || (step.type !== 'paste' && step.type !== 'enter')) continue;
    const isCommit = step.type === 'enter';
    if (resumeAtCommit && !isCommit) continue;
    const frame = {
      ...msg,
      inputPlan: undefined,
      data: String(step.data || ''),
      commit: isCommit,
      clientMessageId: (firstPaste || isCommit) ? clientMessageId : '',
      attachments: firstPaste ? (Array.isArray(msg.attachments) ? msg.attachments : []) : [],
      recordText: firstPaste ? String(msg.data || '') : '',
    };
    output = await S.terminalInputPrepared._handleInputPrepared(ws, frame, (firstPaste || isCommit) ? acceptedInput : null, options);
    if (firstPaste && !isCommit) {
      firstPaste = false;
      if (output && output.durableInputPhase === 'accepted') acceptedInput = { result: 'accepted' };
    }
    const holdMs = Math.max(0, Math.min(2000, Number(step.holdMs) || 0));
    if (holdMs > 0) await new Promise(resolve => setTimeout(resolve, holdMs));
  }
  return output;
}

// A SUPERSEDED relayed keystroke is answered on the SAME socket the frame arrived on,
// in the client's existing `input-dropped` shape plus the `relayInput` ref (lineage + seq), so the hub
// can free exactly that ledger seq as refused and every viewer's not-delivered list can name it.
// The reply names the session (`id`), so the box's own peer diet never drops it (lib/peer-link-frame-policy).
function _replyRelaySuperseded(ws, sessionId, relayInput) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    wsOutbound._wsSend(ws, {
      type: 'input-dropped',
      id: String(sessionId || ''),
      reason: 'relay_superseded',
      relayInput: { lineage: String(relayInput && relayInput.lineage || ''), seq: Number(relayInput && relayInput.seq || 0) },
    });
    return true;
  } catch {
    // expected: the answering socket closed between the verdict and the reply — the hub replays the seq
    return false;
  }
}

function handleInput(ws, msg, options = {}) {
  const recoveryBlock = S._ownerRecovery.rejectRequest(ws, msg); if (recoveryBlock) return recoveryBlock; const admit = relayInputDedupe.admitRelayedInput(S.sessions.get(String(msg && msg.id || '')), ws, msg, { currentSocketFor: relayInputDedupe.currentSocketFor, onEvent: (kind, lineage) => relayInputRollup.noteRelayInputRollup(relayInputRollupDeps, { side: 'box', lineage, sessionId: String(msg && msg.id || ''), kind, n: 1 }) }); if (!admit.accept) return { ok: false, dropped: admit.reason };
  // The box arbitrates a HELD relayed keystroke against input typed DIRECTLY at this box since — its own page, a phone/remote-api send, or another lineage's applied relay. A frame with no `relayInput.held` is never judged, so a healthy link keeps the byte-identical path below. A superseded key is NOT written: both hwms advance (a re-send is a `dup`, the gap counter is unmoved) and the verdict is answered on the SAME socket so the hub frees that exact ledger seq.
  const heldSession = S.sessions.get(String(msg && msg.id || ''));
  if (heldSession) {
    const heldMono = () => performance.now();
    const heldVerdict = relayHeldOrder.decide(heldSession, msg, { monoNow: heldMono });
    if (!heldVerdict.apply) {
      const relayed = (msg && msg.relayInput) || {};
      relayInputDedupe.consumeRelayedInput(heldSession, String(relayed.lineage || ''), Number(relayed.seq));
      _replyRelaySuperseded(ws, String(msg && msg.id || ''), relayed);
      return { ok: false, dropped: 'relay_superseded' };
    }
    const directKey = relayHeldOrder.directSourceKey(msg, options);
    if (directKey) relayHeldOrder.noteDirectInput(heldSession, directKey, heldMono());
  }
  const clientMessageId = S.agentSessionKernel.normalizeClientMessageId(msg && msg.clientMessageId); // The relayed-input gate runs FIRST — a duplicate (seq<=hwm) or stale-socket frame is dropped before any PTY write; a frame with no `relayInput` (local page / older hub) is untouched and takes the byte-identical path below. The same gate reports each outcome (dup/staleSocket/gap/malformed) to the per-(session, minute) `relay-input-rollup` row through `onEvent`
  if (!clientMessageId) return S.terminalInputPrepared._handleInputPrepared(ws, msg, null, options);

  const sessionId = String(msg && msg.id || '');
  if (!S.CTM_CLASSIFY_TAIL_BOUND) {
    const previous = S._durableInputDispatchTails.get(sessionId) || Promise.resolve();
    const task = previous.catch((error) => {
      console.warn(`[runtime-input] prior dispatch failed for ${sessionId.slice(0, 8)}: ${error.message}`);
    }).then(async () => {
      const durableInputId = `web:${clientMessageId}`;
      const session = S.sessions.get(sessionId);
      let existingInput = session?._durableInputPhases?.get(durableInputId) || null;
      if (
        !existingInput
        && session
        && !session._restoreDeferred
        && session.ptyProcess
        && !resumeLifecycle._resumeLifecycleActive(session)
      ) {
        try {
          const result = await runCtm._runReadPoolOp('readRuntimeInputEnvelope', {
            dbPath: S.dbModule.getDbPath(),
            inputId: durableInputId,
          }, { timeoutMs: 500 });
          existingInput = result && result.envelope || null;
        } catch (error) {
          console.warn(`[runtime-input] off-thread dedup lookup unavailable for ${sessionId.slice(0, 8)}: ${error.message}`);
        }
      }
      const output = msg && msg.inputPlan && typeof msg.inputPlan === 'object'
        ? await _executeTerminalInputPlan(ws, msg, existingInput, options)
        : await S.terminalInputPrepared._handleInputPrepared(ws, msg, existingInput, options);
      if (output?.durableInputPhase) {
        S.runtimeInputPhaseCache.rememberDurableInputPhase(
          S.sessions.get(sessionId), durableInputId, output.durableInputPhase,
          { text: String(msg.data || ''), clientMessageId },
        );
      }
      return output;
    }).catch((error) => {
      console.error(`[runtime-input] dispatch failed for ${sessionId.slice(0, 8)}: ${error.message}`);
    });
    S._durableInputDispatchTails.set(sessionId, task);
    task.finally(() => {
      if (S._durableInputDispatchTails.get(sessionId) === task) S._durableInputDispatchTails.delete(sessionId);
    }).catch((error) => {
      console.error(`[runtime-input] dispatch cleanup failed for ${sessionId.slice(0, 8)}: ${error.message}`);
    });
    return task;
  }
  return S._durableInputDispatchCoordinator.dispatch({
    sessionId,
    clientMessageId,
    getSession: () => S.sessions.get(sessionId),
    lookupPersistent: async (durableInputId) => {
      const session = S.sessions.get(sessionId);
      if (!session || session._restoreDeferred || !session.ptyProcess || resumeLifecycle._resumeLifecycleActive(session)) return null;
      const result = await runCtm._runReadPoolOp('readRuntimeInputEnvelope', {
        dbPath: S.dbModule.getDbPath(),
        inputId: durableInputId,
      }, { timeoutMs: 500 });
      return result && result.envelope || null;
    },
    onLookupError: (error) => {
      console.warn(`[runtime-input] off-thread dedup lookup unavailable for ${sessionId.slice(0, 8)}: ${error.message}`);
    },
    deliver: (existingInput) => (
      msg && msg.inputPlan && typeof msg.inputPlan === 'object'
        ? _executeTerminalInputPlan(ws, msg, existingInput, options)
        : S.terminalInputPrepared._handleInputPrepared(ws, msg, existingInput, options)
    ),
    rememberDetails: () => ({ text: String(msg.data || ''), clientMessageId }),
  }).catch((error) => {
    console.error(`[runtime-input] dispatch failed for ${sessionId.slice(0, 8)}: ${error.message}`);
  });
}

function handleResumeRetry(ws, msg) {
  if (S._ownerRecovery.rejectRequest(ws, msg)) return false; const id = String(msg && msg.id || '');
  const session = S.sessions.get(id);
  if (!session || !session._restoreDeferred) {
    // Nothing to re-run (not deferred, or an unknown id): still answer, so the card's Retry never sits waiting.
    // A quarantine record gets its full facts again; no record means there is nothing blocking.
    const record = id ? fireResume.getSessionResumeBlocked(id) : null;
    const send = (reply) => { if (ws) try { wsOutbound._wsSend(ws, JSON.stringify(reply)); } catch { /* expected: the asking socket closed; the next attach replays the record */ } };
    const wire = (r) => S.resumeBlockedWire(id, r, { agentType: session?.agentType, rungWire: S.resumeBlockedRungWire(r) });
    if (record) { // Check again re-asks the ladder for any blocked record; a stale record is never replayed as the answer
      Promise.resolve().then(() => { // every outcome replies: a throw anywhere below answers with the unchanged (stale) record
        const agent = S.dbModule.getSessionIdentity(id)?.primaryAgent || {};
        return require('../../lib/resume-preflight').recheckResumeBlockedRecord(record, { resolveRung: (input) => require('../../lib/resume-from-store-client').resolveResumeRungOffThread({ ...input, dbPath: S.dbModule.getDbPath(), trashRoot: S.SESSION_TRANSCRIPT_TRASH_ROOT }), input: { ctmSessionId: id, agentSessionId: String(agent.agent_session_id || ''), provider: record.agentType || session?.agentType, jsonlPath: String(agent.jsonl_path || '') } });
      }).then((fresh) => { fireResume.markSessionResumeBlocked(id, fresh, 'resume-retry-recheck'); send(wire(fireResume.getSessionResumeBlocked(id) || fresh)); })
        .catch((error) => { console.warn(`[resume-retry] recheck failed for ${id.slice(0, 8)}: ${error && error.message}`); send(wire(record)); });
    } else send(record ? wire(record) : { type: 'resume-retry-noop', id, checkedAt: new Date().toISOString() });
    return false;
  }
  fireResume.clearSessionResumeBlocked(id);
  session._resumeBlocked = false;
  session._resumeAttemptFailed = false;
  S._restoreBackoff.clear(id);
  wsOutbound.recordSessionDiagnostic(id, 'resume-attempt', { outcome: 'explicit-retry', source: 'input' });
  return startDeferred._startDeferredRestoreSession(session, {
    source: 'input',
    clientKind: broadcastAnalysis._lifecycleClientKind(ws, msg),
    cols: Number(msg.cols || session._ptyCols || 120),
    rows: Number(msg.rows || session._ptyRows || 30),
    terminalDimsMeasured: msg.terminalDimsMeasured === true,
  });
}

function _resumePromptNavigationDigits(attempt) {
  const digits = new Set(
    (Array.isArray(attempt?.prompt?.options) ? attempt.prompt.options : [])
      .map((option) => String(option?.value || ''))
      .filter((value) => /^\d$/.test(value)),
  );
  return digits.size ? digits : undefined;
}

// Input has three outcomes -- written, refused, dedup. 'held' is deleted:
// An earlier fix already stopped retaining bytes at every site except the parking hold
// (see _parkingInputQueue, kept only for the park-abort write), so a site that used to say
// 'held' kept nothing and was really always a refusal. `reason` is required when outcome is
// 'refused' (from REFUSAL_REASONS above); dedup and written carry no reason.
function _recordRuntimeInputOutcome(session, msg, outcome, reason) {
  const clientMessageId = S.agentSessionKernel.normalizeClientMessageId(msg?.clientMessageId);
  if (clientMessageId) {
    recordRuntime._recordRuntimeInputResultForSession(session?.id || msg?.id, session, {
      inputId: `web:${clientMessageId}`,
      source: msg?.source || 'composer',
      action: 'agent-web-input',
      metadata: { clientMessageId },
    }, outcome, reason);
  }
  return { durableInputPhase: outcome, reason };
}

// A refused resend with the SAME clientMessageId is a fresh attempt -- refused
// sites keep no bytes, so there is nothing to duplicate. The one exception is a still-parked
// entry: the parking hold is the only refusal that also enqueues, so a resend for an
// entry still sitting in that queue must not enqueue a second copy.
function _resendBlockedByParkQueue(session, clientMessageId) {
  if (!session || !clientMessageId) return false;
  return Array.isArray(session._parkingInputQueue)
    && session._parkingInputQueue.some((entry) => entry && typeof entry === 'object' && entry.clientMessageId === clientMessageId);
}

function _promoteDeferredRuntimeInputs(session, entries, reason) {
  const promoted = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const clientMessageId = S.agentSessionKernel.normalizeClientMessageId(entry?.clientMessageId);
    if (!clientMessageId || promoted.has(clientMessageId)) continue;
    promoted.add(clientMessageId);
    recordRuntime._recordRuntimeInputResultForSession(session?.id, session, {
      inputId: `web:${clientMessageId}`,
      source: entry.source || 'composer',
      action: 'agent-web-input',
      metadata: { clientMessageId },
    }, 'delivered', reason);
    // Without `text` here the phase
    // cache never sets a textFingerprint, so findDeliveredInputByText can never match a
    // deferred-then-promoted input's provider echo — the confirmation fast path silently
    // stayed empty for every held/queued composer send.
    S.runtimeInputPhaseCache.rememberDurableInputPhase(session, `web:${clientMessageId}`, 'delivered', {
      clientMessageId, text: String(entry.data || ''),
    });
  }
}

function _dropDeferredRuntimeInputs(session, entries, reason) {
  for (const entry of Array.isArray(entries) ? entries : []) {
    _recordRuntimeInputOutcome(session, entry, 'refused', reason);
    terminalTail.broadcastToSession(session.id, session,
      S.promptSubmissionContract.buildInputDroppedPayload({ ...entry, id: session.id }, reason));
  }
}

function _isSecondaryViewer(session, ws) { // shared w/ geometry deps.isSecondaryViewer
  const p = session && session._primaryWs;
  return !!p && p !== ws && session.clients.includes(p) && p.readyState === 1;
}
function _serverRawTerminalInputDecision(session, ws, options = {}, message = {}) {
  const facts = S.rootTerminalInputGateway.serverRawTerminalInputFacts(session, ws, options, message);
  const decision = S.decideRawTerminalInput({
    socketOpen: facts.socketOpen,
    helloAccepted: facts.helloAccepted,
    routeAttached: facts.routeAttached,
    ptyAlive: facts.ptyAlive,
    readOnly: facts.readOnly,
  });
  // The raw ladder's read-only fact (a server-assigned secondary viewer) is only
  // knowable here -- decideRawTerminalInput reports pty-unavailable ahead of read-only -- and a
  // read-only viewer's keystroke must never wake a deferred session. Reported only when true, so
  // the transport-only decision shape stays { allowed, reason } for every other caller (incl. the
  // rawInputAdmission projection); absence means "not read-only".
  return facts.readOnly === true ? { ...decision, readOnly: true } : decision;
}

// One source for the delivery ack window — the reconciler's token lifecycle and the
// hosted path-mode write acknowledgement must agree on how long a provider write may take.
function _imageDeliveryAckWindowMs() {
  return Math.max(1000, Number(process.env.CTM_IMAGE_ACK_WINDOW_MS) || 8000);
}

// The classified failure reason a refused/no-op image write leaves on the draft. Kept next to the
// delivery path so refusal, uncertain dispatch and a missing host ack stay distinct rather than
// claiming that every failed publication was known not to have left this process.
function _imageWriteFailureReason(error) {
  const code = String((error && error.code) || '');
  if (code === 'pty_write_not_posted' || code === 'pty_dispatch_uncertain') return code;
  if (code.startsWith('pty_write_ack_')) return code.slice(0, 64);
  return 'Provider delivery could not be started';
}

async function _deliverImageDraftAttempt(sessionId, attachmentId, deliveryAttemptId, opts = {}) {
  return S.imageDraftAttemptDelivery._deliverImageDraftAttempt(sessionId, attachmentId, deliveryAttemptId, opts);
}

async function handleAttachImage(ws, msg) {
  if (S._ownerRecovery.rejectRequest(ws, msg)) return null; const sessionId = String(msg && msg.id || '').trim();
  const attachmentId = String(msg && msg.attachmentId || '').trim();
  const requestId = String(msg && msg.requestId || '');
  const deliveryAttemptId = String(msg && msg.deliveryAttemptId || requestId);
  const startedAt = Date.now();
  const reply = (body) => {
    if (ws && ws.readyState === 1) wsOutbound._wsSend(ws, JSON.stringify({
      type: 'terminal-image-attach-result', id: sessionId, attachmentId, requestId, ...body,
    }));
  };
  try {
    const ownerDecision = await apiInstance._sessionOwnerDecisionAsync(sessionId);
    if (!ownerDecision.ok) {
      if (apiInstance._ownerDecisionInvalidRequest(ownerDecision)) return reply({ ok: false, code: 'session_id_required' });
      apiInstance._emitOwnerMismatchDiagnostic(ownerDecision);
    }
    if (!S.sessions.get(sessionId)) return reply({ ok: false, code: 'session_not_found' });
    const preflight = await S.terminalDraftOperation._runTerminalDraftOperation('internal', { sessionId, attachmentId });
    if (!preflight) return reply({ ok: false, code: 'attachment_not_found' });
    // _deliverImageDraftAttempt owns its own rollback (delivery-complete 'failed') on a
    // write failure that happens after delivery-begin, so there is nothing left to roll
    // back here on catch — see its comment above.
    const result = await _deliverImageDraftAttempt(sessionId, attachmentId, deliveryAttemptId, {
      expectedRevision: preflight.revision,
      clientKind: broadcastAnalysis._lifecycleClientKind(ws, msg),
      cols: msg.cols, rows: msg.rows,
    });
    return reply({ ok: true, delivery: result.delivery, mode: result.mode, revision: result.revision, etag: result.etag, state: result.state });
  } catch (error) {
    console.warn('[terminal-image] attach failed:', error && error.message ? error.message : error);
    wsOutbound.recordSessionDiagnostic(sessionId, 'image-client-evidence', {
      attachmentId,
      attemptId: deliveryAttemptId,
      stage: 'delivery_write',
      code: error && error.code || 'attach_failed',
      elapsedMs: Date.now() - startedAt,
    });
    return reply({ ok: false, code: error && error.code || 'attach_failed' });
  }
}

// The pasted path is quoted in the flavor of the box that RECEIVES the paste —
// the session's own host. A local session's os IS this server's platform; the session host manager
// carries the PTY host's platform (the same `_platform || process.platform` idiom
// server/parts/26-record-lifecycle.js already uses, and production passes process.platform). POSIX
// folds to the pre-change single-quote rule, so no POSIX byte moves.
function _imageReferencePathFlavor() {
  return fsPath.pathFlavor((S.sessionHostManager && S.sessionHostManager._platform) || process.platform);
}

function handleAttachImageReference(ws, msg) {
  if (S._ownerRecovery.rejectRequest(ws, msg)) return null; const sessionId = String(msg && msg.id || '').trim();
  try {
    const ownerDecision = apiInstance._sessionOwnerDecision(sessionId);
    if (!ownerDecision.ok) {
      if (apiInstance._ownerDecisionInvalidRequest(ownerDecision)) return;
      apiInstance._emitOwnerMismatchDiagnostic(ownerDecision);
    }
    const session = S.sessions.get(sessionId);
    if (!session) return;
    const payload = S.providerExplicitReferencePastePayload(msg && msg.path, _imageReferencePathFlavor());
    if (session._restoreDeferred) {
      // Do not enqueue -- schedule the restore and fail with the same error the
      // draft path fails with (session_resume_not_ready); this handler has no draft to roll
      // back, so the reply is the input-dropped message.
      broadcastAnalysis._markMeaningfulActivity(session, 'input', Date.now());
      S._scheduleDeferredRestoreStart(session, {
        source: 'input', clientKind: broadcastAnalysis._lifecycleClientKind(ws, msg),
        cols: msg.cols || 120, rows: msg.rows || 30,
      });
      if (ws?.readyState === 1) terminalTail._sendWsJsonBounded(ws,
        S.promptSubmissionContract.buildInputDroppedPayload(msg, 'session_resume_not_ready'));
    } else if (session.ptyProcess) {
      recordLifecycle._writeLifecyclePty(session, payload, 'image-reference');
    }
  } catch (error) {
    console.warn('[terminal-image] explicit reference attach rejected:', error && error.message ? error.message : error);
  }
}

// "Deliver now" — the user's override on a wait-reason
// chip action menu. Forces the reconciler to attempt delivery regardless of readiness (same
// PTY write _deliverImageDraftAttempt always uses; this only skips the readiness GATE, not
// any safety check). No-op (falls back to the legacy client-driven attach-image message) when
// CTM_IMAGE_SERVER_DELIVERY=0, since there is no reconciler decision to override in that mode.
function handleImageDeliverNow(ws, msg) {
  if (S._ownerRecovery.rejectRequest(ws, msg)) return null; const sessionId = String(msg && msg.id || '').trim();
  const attachmentId = String(msg && msg.attachmentId || '').trim();
  if (!sessionId || !attachmentId) return;
  const ownerDecision = apiInstance._sessionOwnerDecision(sessionId);
  if (!ownerDecision.ok) {
    if (apiInstance._ownerDecisionInvalidRequest(ownerDecision)) return;
    apiInstance._emitOwnerMismatchDiagnostic(ownerDecision);
  }
  if (!S.sessions.get(sessionId)) return;
  if (!S.imageDeliveryReconciler || !_imageServerDeliveryEnabled()) return;
  S.imageDeliveryReconciler.forceDeliver(sessionId, attachmentId);
}

function _imageServerDeliveryEnabled() {
  // Read fresh every call (not cached at boot) so CTM_IMAGE_SERVER_DELIVERY can be flipped
  // without a restart, as a kill switch. Default ON: this is a
  // deliberate choice over a "shadow mode, off by default" rollout — the
  // test suite is the validation instead of a soak period, so it ships enabled.
  return process.env.CTM_IMAGE_SERVER_DELIVERY !== '0';
}

function _terminalTokenEditWindowEnabled() {
  return process.env.CTM_TERMINAL_TOKEN_EDIT_WINDOW !== '0';
}

function _imageOptimisticAckEnabled() {
  return process.env.CTM_IMAGE_OPTIMISTIC_ACK !== '0';
}

function _imageSubmitGuardEnabled() {
  return process.env.CTM_IMAGE_SUBMIT_GUARD !== '0';
}

// Client-side perf toggles, plumbed the same way as
// CTM_IMAGE_SERVER_DELIVERY above (fresh env read, default ON, '0' opts out) so either can be
// killed instantly without a restart. Both only affect upload-plane behavior in the browser
// (parallel XHRs / worker-offloaded normalize) — neither changes delivery ownership.
function _imageParallelUploadsEnabled() {
  return process.env.CTM_IMAGE_PARALLEL_UPLOADS !== '0';
}
function _imageWorkerNormalizeEnabled() {
  return process.env.CTM_IMAGE_WORKER_NORMALIZE !== '0';
}

// Stale-client enforcement: default OFF, since it acts on every open
// tab and is meant to be enabled last. When on, every hello/reconnect carries the RUNNING server's own boot build id
// (the same value already surfaced as appVersion.bootBuildId) as `minClientBuild`; a client
// whose own loaded build differs is stale and should reload (see index.html's
// _evaluateMinClientBuildEnforcement). Build ids are content hashes (see
// lib/app-version-signature.js), not an ordered sequence, so "enforcement" here is strict
// inequality against the server's current build, not a numeric floor comparison.
function _minClientBuildEnforced() {
  return process.env.CTM_MIN_CLIENT_BUILD_ENFORCE === '1';
}

// A cleanup deleted this function's
// reload-nudge-suppression check (_reloadNudgeSuppressed/_recordReloadNudgeSuppressed) -- both
// were dangling (deleted by the runtime reset merge, while this call site and its
// enforcement gate survived). What's left is the min-client-build enforcement path itself,
// unconditional: when CTM_MIN_CLIENT_BUILD_ENFORCE=1, every hello/reconnect carries the
// RUNNING server's own boot build id so a client on a stale build reloads. Restoring the
// suppression behavior was out of that cleanup's scope.
function _minClientBuildForHello(ws, versionInfo) {
  if (!_minClientBuildEnforced()) return '';
  return versionInfo.bootBuildId || '';
}

// Mirrors the client's _clientAgentTypeForSession (public/index.html) closely enough for
// composer-marker purposes: explicit session field first, then cmd-sniffed.
function _terminalReconcilerAgentType(session) {
  if (!session) return '';
  const explicit = S.normalizeAgentType(session.agentType || session.meta?.agentType || '');
  if (explicit) return explicit;
  return S.detectAgentType(session.cmd || '') || '';
}

// Image delivery readiness reads the status ledger (_sessionHasOpenTurn), never the
// legacy session._activeTurnOpen flag — see lib/image-delivery-readiness.js.
function _terminalReconcilerReadinessSignals(sessionId, now = Date.now()) {
  return S.buildImageDeliveryReadinessSignals(S.sessions.get(sessionId), {
    hasOpenTurn: (session, at) => markServer._sessionHasOpenTurn(session, at),
    ledgerStatus: (session, at) => S._statusLedgerVerdict(session, at)?.status || '',
    restoreStartingActive: (session) => S.restoreRuntime.restoreStartingActive(session),
  }, now);
}

function _publishDraftSnapshot(sessionId, attachmentId, kind, receipt, hint = null) {
  if (!S._draftPublication) return { published: false, reason: 'unavailable' };
  return S._draftPublication.publish({ sessionId, attachmentId, kind, receipt, hint });
}

// The AUTHORITATIVE ownership question, asked at every publication instead of relying on
// "did we publish this id before?" — a reconciler tick can read its rows and then await the composer
// probe, so a retirement or a permanent deletion can land before the attachment's FIRST publication.
//   * the store's own retirement fence (`retiringSessions`) is set by `orphanSessionDrafts` for the RUN
//     being retired and cleared only by `reopenSessionDrafts` when a new run of the same id commits its
//     PTY generation — never "for the id, forever" — and it covers the session-retirement race;
//   * the live registry is the purge authority (a permanently deleted id is removed from it), which is
//     the deletion marker — this module keeps no tombstone of its own;
//   * with the media store absent (legacy write-behind-off lane, or before it is prepared) the DB
//     mutation that produced the receipt is the authority.
function _draftRowAdmits(row, { sessionId, attachmentId, snapshot }) {
  if (!row) return false;
  if (String(row.sessionId || '') !== String(sessionId)) return false;
  if (String(row.attachmentId || '') !== String(attachmentId)) return false;
  if (Number(row.stateVersion || 0) !== Number((snapshot && snapshot.stateVersion) || 0)) return false;
  const wantedAttempt = String((snapshot && snapshot.deliveryAttemptId) || '');
  if (wantedAttempt && String(row.deliveryAttemptId || '') !== wantedAttempt) return false;
  return true;
}

function _draftPublicationAdmitted({ sessionId, attachmentId, snapshot }) {
  const store = S._mediaStore;
  if (store) {
    if (typeof store.isSessionRetiring === 'function' && store.isSessionRetiring(sessionId)) return false;
    if (typeof store.draftRegistrySnapshot !== 'function') return true;
    return _draftRowAdmits(
      store.draftRegistrySnapshot().find((row) => row && row.attachmentId === attachmentId),
      { sessionId, attachmentId, snapshot },
    );
  }
  // Legacy (write-behind-off) lane: the receipt alone is NOT the authority — the DB row (the same
  // owner boundary every legacy mutation goes through) answers, asynchronously, before publication.
  return true;
}

// The legacy lane's authoritative gate, awaited by every server publication entry point. In the
// write-behind lane the sync fence above already ran inside the publisher, so this is a no-op there.
async function _draftPublicationAuthorityAdmits({ sessionId, attachmentId, snapshot }) {
  if (S._mediaStore) return true;
  const row = await S.terminalDraftOperation._runTerminalDraftOperation('internal', { sessionId, attachmentId }).catch(() => null);
  return _draftRowAdmits(row, { sessionId, attachmentId, snapshot });
}

// The ONE release boundary for a removed id — publication ownership (watermark, hint
// sequence, write evidence) and the in-flight write-proof correlation both stop here. Used by purge,
// retirement, session destroy and the retention sweep, so no path can leave either registry behind.
function _releaseDraftPublicationOwnership(entries) {
  const list = Array.isArray(entries) ? entries : [entries];
  let released = 0;
  for (const entry of list) {
    if (!entry) continue;
    const sessionId = entry.sessionId == null ? null : String(entry.sessionId);
    const attachmentId = String(entry.attachmentId || '');
    if (!attachmentId) continue;
    if (S._draftPublication) S._draftPublication.release(sessionId, attachmentId);
    if (S._imageWriteProofs) S._imageWriteProofs.release(sessionId, attachmentId);
    released += 1;
  }
  return released;
}

// The ONLY continuation that may attest a physical write for an image paste. The
// host reported this exact inputSeq as written; the proof is published only if the store row still
// owns the same attachment + delivery attempt and is in a state that can still use it (never
// guessing, never on a replaced PTY/session/attempt, never after a failure). Reads the CURRENT
// owned row rather than the receipt the post-time caller held.
async function _publishImageWriteProof(proof) {
  if (!proof || !S._draftPublication || !S._imageWriteProofs) return;
  // The proof is only valid for the LIFETIME that posted it. The captured session
  // object and PTY incarnation must still be the live ones — checked on both sides of the store read,
  // because a restart/replacement during that await must not let a delayed proof into the new lifetime.
  if (S.sessions.get(proof.sessionId) !== proof.session) return;
  if (!proof.pty || proof.session.ptyProcess !== proof.pty) return;
  const row = await S.terminalDraftOperation._runTerminalDraftOperation('internal', {
    sessionId: proof.sessionId, attachmentId: proof.attachmentId,
  }).catch(() => null);
  if (S.sessions.get(proof.sessionId) !== proof.session) return;
  if (!proof.pty || proof.session.ptyProcess !== proof.pty) return;
  const publication = S.imageWriteProofHint(proof, row);
  if (!publication) {
    wsOutbound.recordSessionDiagnostic(proof.sessionId, 'image-write-proof-skipped', {
      attachmentId: proof.attachmentId, attemptId: proof.attemptId, state: row && row.state || 'missing',
    });
    return;
  }
  _publishDraftSnapshot(publication.sessionId, publication.attachmentId, publication.kind, row, publication.hint);
}

// The reconciler's publication hook (the image-delivery-reconciler.js sites): it reports what a
// store mutation committed, and this wires the report to the single publication owner.
async function _imageDeliveryPublish(sessionId, attachmentId, request) {
  const kind = request && request.kind === 'hint' ? 'hint' : 'committed';
  const receipt = request ? request.receipt : null;
  // The legacy lane's authoritative gate must run BEFORE the owner is asked, because in
  // that lane the receipt is only a copy — a retirement or permanent deletion may have landed since.
  if (!S._mediaStore && receipt) {
    const admitted = await _draftPublicationAuthorityAdmits({ sessionId, attachmentId, snapshot: receipt });
    if (!admitted) {
      if (S._draftPublication) S._draftPublication.release(sessionId, attachmentId);
      if (S._imageWriteProofs) S._imageWriteProofs.release(sessionId, attachmentId);
      return { published: false, reason: 'not-admitted' };
    }
  }
  return _publishDraftSnapshot(sessionId, attachmentId, kind, receipt, request ? request.hint : null);
}
function _recordViewerDims(ws, sessionId, cols, rows, source = 'default') {
  const receipt = S.sessionGeometry.recordDimensions(ws, sessionId, cols, rows, source);
  if (receipt.status === 'rejected') return;
  if (source === 'measured') {
    // A focus claim refused for missing dims (grid-provenance veto) armed a waiter on this
    // socket; the measurement arriving IS the missing evidence, so re-drive that one claim
    // now. Consume the waiter first: the re-driven claim re-arms it if it is refused again,
    // and a consumed waiter never double-fires.
    if (ws._geometryFocusDimsWaiters?.has(sessionId)) {
      ws._geometryFocusDimsWaiters.delete(sessionId);
      setImmediate(() => {
        try { executeGeometry._claimGeometryFocus(ws, sessionId, 'dims-arrived', { applyGeometry: true }); }
        catch (e) { console.error(`[geometry] dims-arrived re-claim failed for ${sessionId}: ${e.message}`); }
      });
    }
  }
}
function _forgetViewer(ws, sessionId) {
  if (!ws || !sessionId) return;
  try {
    ws._geometryClaimV2Latest && ws._geometryClaimV2Latest.delete(sessionId);
  } catch {}
}
// Does any OTHER live viewer of this session remain fully geometry-eligible? This is the
// "eligible competitor" input to staleOwnerArbitration: a stale-build client is displaced
// (or refused) only when someone eligible is actually there to own instead.
function _sessionHasEligibleGeometryCandidate(session, sessionId, exceptWs) {
  return S._sessionViewers(session, sessionId).some(v => v.ws !== exceptWs
    && v.ws.clientBuild?.geometryOwnerEligible !== false
    && (!S.CTM_GRID_PROVENANCE || S.mayHoldGeometryFocus(v)));
}

// Is this websocket allowed to receive the RAW PTY byte stream for this session?
// Yes if it's the primary or its terminal dims match the PTY's (so the absolute-
// positioned bytes land correctly), OR it has not reported dims yet (just
// attached — default to raw so a viewer is never left blank). Secondaries whose
// dims differ are served reflowed snapshots instead (see _pushSecondarySnapshots).
function _wsIsRawStreamEligible(ws, session, sessionId) {
  if (!ws) return false;
  if (session && session._primaryWs === ws) return true;
  const dims = S._viewerDimensions(ws, sessionId);
  if (!dims) return true; // no dims reported yet — don't blank it
  const pc = session && session._ptyCols, pr = session && session._ptyRows;
  if (!(pc > 0) || !(pr > 0)) return true; // PTY dims unknown — fall back to raw
  return dims.cols === pc && dims.rows === pr;
}

// ── Flow control (backpressure) ────────────────────────────────────────────
// How many live clients consume the RAW PTY byte stream for this session. Pause
// is only justified when EVERY raw consumer is saturated (so a slow viewer can't
// freeze a fast one), and the budget fallback only stands down when there is at
// least one raw consumer to protect.
function _rawEligibleConsumerCount(session, sessionId) {
  if (!session || !Array.isArray(session.clients)) return 0;
  let n = 0;
  for (const ws of session.clients) {
    if (!ws || ws.readyState !== 1) continue;
    if (!pdbOwner.isSubscribed(ws, sessionId)) continue;
    if (_wsIsRawStreamEligible(ws, session, sessionId)) n += 1;
  }
  return n;
}
function _hasRawEligiblePrimary(session, sessionId) {
  return _rawEligibleConsumerCount(session, sessionId) > 0;
}
function _flowClearWatchdog(session) {
  if (session && session._flowWatchdogTimer) {
    clearTimeout(session._flowWatchdogTimer);
    session._flowWatchdogTimer = null;
  }
}
function _applyFlowPause(session, sessionId) {
  if (!session || session._flowPaused || !session.ptyProcess) return;
  try { session.ptyProcess.pause(); } catch {}
  session._flowPaused = true;
  session._flowPausedAt = Date.now();
  _flowClearWatchdog(session);
  // Watchdog: a PTY paused longer than the cap is force-resumed. A wedged PTY is
  // worse than the original render glitch, so this is mandatory.
  session._flowWatchdogTimer = setTimeout(() => {
    _forceFlowResume(session, sessionId, 'watchdog');
  }, S.CTM_FLOW_MAX_PAUSE_MS);
  session._flowWatchdogTimer.unref?.();
  wsOutbound.recordSessionDiagnostic(sessionId, 'flow-pause', { pausers: session._flowPausers ? session._flowPausers.size : 0 });
}
function _applyFlowResume(session, sessionId, reason) {
  if (!session || !session._flowPaused) return;
  _flowClearWatchdog(session);
  if (session.ptyProcess) { try { session.ptyProcess.resume(); } catch {} }
  session._flowPaused = false;
  session._flowPausedAt = 0;
  wsOutbound.recordSessionDiagnostic(sessionId, 'flow-resume', { reason: String(reason || '') });
}
// Force-resume regardless of the pauser set (lifecycle: detach/close/kill/no
// primary/watchdog). Clears the set so a later stale resume is a no-op.
function _forceFlowResume(session, sessionId, reason) {
  if (!session) return;
  if (session._flowPausers) session._flowPausers.clear();
  _applyFlowResume(session, sessionId, reason || 'force');
}
// On (re)attach, a dead socket from before a sleep/wake may still sit in the
// pauser set holding a stale pause (its 'close' may never have fired). Drop any
// non-live pauser and resume if the survivors no longer cover the raw consumers.
function _flowPruneStalePausers(session, sessionId) {
  if (!session || !session._flowPaused || !session._flowPausers) return;
  for (const w of Array.from(session._flowPausers)) {
    if (!w || w.readyState !== 1) session._flowPausers.delete(w);
  }
  const cover = _rawEligibleConsumerCount(session, sessionId);
  if (!S.flowControl.shouldPausePty(session._flowPausers.size, cover)) {
    _applyFlowResume(session, sessionId, 'attach-prune');
  }
}
// A viewer left (detach/unsubscribe/close) or roles were re-elected. Drop it
// from the pauser set and resume if the remaining pausers no longer cover the
// remaining raw consumers (in particular: zero consumers => never stay paused).
// Cheap no-op when flow control never paused this session.
function _flowOnViewerChange(session, sessionId, ws) {
  if (!session || !session._flowPaused) {
    if (session && session._flowPausers && ws) session._flowPausers.delete(ws);
    return;
  }
  if (session._flowPausers && ws) session._flowPausers.delete(ws);
  const cover = _rawEligibleConsumerCount(session, sessionId);
  const pausers = session._flowPausers ? session._flowPausers.size : 0;
  if (!S.flowControl.shouldPausePty(pausers, cover)) {
    _applyFlowResume(session, sessionId, 'viewer-change');
  }
}
function handleFlow(ws, msg) {
  if (!S.CTM_FLOW_CONTROL_ENABLED) return; // opt-out: never pause, byte-identical
  const sessionId = msg && msg.id;
  if (!sessionId) return;
  const session = S.sessions.get(sessionId);
  if (!session || !session.ptyProcess) return;
  const action = msg.action === 'pause' ? 'pause' : (msg.action === 'resume' ? 'resume' : null);
  if (!action) return;
  // Gen guard: ignore a flow message older than the last one applied from this
  // client so a stale resume can never cancel a fresher pause.
  if (!ws._flowGen) ws._flowGen = new Map();
  const lastGen = ws._flowGen.get(sessionId) || 0;
  if (!S.flowControl.flowGenAccept(lastGen, msg.gen)) return;
  ws._flowGen.set(sessionId, Number(msg.gen) || 0);
  const seedExemptEnabled = typeof S.CTM_FLOW_SEED_EXEMPT_ENABLED !== 'undefined'
    && S.CTM_FLOW_SEED_EXEMPT_ENABLED;
  if (seedExemptEnabled && msg.seedOnly === true) {
    if (!(ws._seedFlowPauseUntil instanceof Map)) ws._seedFlowPauseUntil = new Map();
    if (action === 'pause') ws._seedFlowPauseUntil.set(sessionId, Date.now() + 5000);
    else ws._seedFlowPauseUntil.delete(sessionId);
    wsOutbound.recordSessionDiagnostic(sessionId, 'flow-seed-only', {
      action,
      clientId: String(ws.clientId || '').slice(0, 12),
      backstopMs: 5000,
    });
    return;
  }
  // Only a raw-stream consumer may drive pause — secondaries render from
  // reflowed snapshots and must not freeze the PTY for everyone.
  if (!_wsIsRawStreamEligible(ws, session, sessionId)) return;
  if (!session._flowPausers) session._flowPausers = new Set();
  if (action === 'pause') session._flowPausers.add(ws);
  else session._flowPausers.delete(ws);
  const cover = _rawEligibleConsumerCount(session, sessionId);
  if (S.flowControl.shouldPausePty(session._flowPausers.size, cover)) {
    _applyFlowPause(session, sessionId);
  } else {
    _applyFlowResume(session, sessionId, 'lo-watermark');
  }
}
exports._sendTerminalBootstrapFailed = _sendTerminalBootstrapFailed;
exports._clearTerminalBootstrapGate = _clearTerminalBootstrapGate;
exports._armTerminalBootstrapGateDeadline = _armTerminalBootstrapGateDeadline;
exports._detachTerminalBootstrapSocket = _detachTerminalBootstrapSocket;
exports.handleSessionInventory = handleSessionInventory;
exports._rebootstrapRoute = _rebootstrapRoute;
exports.handleTerminalBootstrapAck = handleTerminalBootstrapAck;
exports.handleDetach = handleDetach;
exports._resumeInputStatusFromEnvelope = _resumeInputStatusFromEnvelope;
exports._executeTerminalInputPlan = _executeTerminalInputPlan;
exports.handleInput = handleInput;
exports.handleResumeRetry = handleResumeRetry;
exports._resumePromptNavigationDigits = _resumePromptNavigationDigits;
exports._recordRuntimeInputOutcome = _recordRuntimeInputOutcome;
exports._resendBlockedByParkQueue = _resendBlockedByParkQueue;
exports._promoteDeferredRuntimeInputs = _promoteDeferredRuntimeInputs;
exports._dropDeferredRuntimeInputs = _dropDeferredRuntimeInputs;
exports._isSecondaryViewer = _isSecondaryViewer;
exports._serverRawTerminalInputDecision = _serverRawTerminalInputDecision;
exports._imageDeliveryAckWindowMs = _imageDeliveryAckWindowMs;
exports._imageWriteFailureReason = _imageWriteFailureReason;
exports._deliverImageDraftAttempt = _deliverImageDraftAttempt;
exports.handleAttachImage = handleAttachImage;
exports.handleAttachImageReference = handleAttachImageReference;
exports.handleImageDeliverNow = handleImageDeliverNow;
exports._imageServerDeliveryEnabled = _imageServerDeliveryEnabled;
exports._terminalTokenEditWindowEnabled = _terminalTokenEditWindowEnabled;
exports._imageOptimisticAckEnabled = _imageOptimisticAckEnabled;
exports._imageSubmitGuardEnabled = _imageSubmitGuardEnabled;
exports._imageParallelUploadsEnabled = _imageParallelUploadsEnabled;
exports._imageWorkerNormalizeEnabled = _imageWorkerNormalizeEnabled;
exports._minClientBuildEnforced = _minClientBuildEnforced;
exports._minClientBuildForHello = _minClientBuildForHello;
exports._terminalReconcilerAgentType = _terminalReconcilerAgentType;
exports._terminalReconcilerReadinessSignals = _terminalReconcilerReadinessSignals;
exports._publishDraftSnapshot = _publishDraftSnapshot;
exports._draftRowAdmits = _draftRowAdmits;
exports._draftPublicationAdmitted = _draftPublicationAdmitted;
exports._draftPublicationAuthorityAdmits = _draftPublicationAuthorityAdmits;
exports._releaseDraftPublicationOwnership = _releaseDraftPublicationOwnership;
exports._publishImageWriteProof = _publishImageWriteProof;
exports._imageDeliveryPublish = _imageDeliveryPublish;
exports._recordViewerDims = _recordViewerDims;
exports._forgetViewer = _forgetViewer;
exports._sessionHasEligibleGeometryCandidate = _sessionHasEligibleGeometryCandidate;
exports._wsIsRawStreamEligible = _wsIsRawStreamEligible;
exports._rawEligibleConsumerCount = _rawEligibleConsumerCount;
exports._hasRawEligiblePrimary = _hasRawEligiblePrimary;
exports._flowClearWatchdog = _flowClearWatchdog;
exports._applyFlowPause = _applyFlowPause;
exports._applyFlowResume = _applyFlowResume;
exports._forceFlowResume = _forceFlowResume;
exports._flowPruneStalePausers = _flowPruneStalePausers;
exports._flowOnViewerChange = _flowOnViewerChange;
exports.handleFlow = handleFlow;
