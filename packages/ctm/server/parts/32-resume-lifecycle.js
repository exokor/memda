const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const remoteTerminal = require('./13-remote-terminal');
const recordLifecycle = require('./26-record-lifecycle');
const terminalTail = require('./28-terminal-tail');
const waitState = require('./30-wait-state');
const fireResume = require('./33-fire-resume');
const imageDelivery = require('./36-image-delivery');
const heartbeatToken = require('./46-heartbeat-token');
// The startup-dialog vocabulary, bound the same way 33-fire-resume.js binds it.
const { detectClaudeStartupDialog, claudeStartupDialogPhrase } = require('../../lib/input-readiness');
// The input-CLASS vocabulary for the
// `agent-silent-after-input` row. The tracker itself lives on wsOutbound (below), so this module
// keeps the single instance.
const { classifyInputClasses } = require('../../lib/agent-silence');
const fs = require('fs');
const crypto = require('crypto');



function _isMemdaTurnCancelled(session, err = {}) {
  return S.isMemdaTurnCancelled({
    cancelRequested: !!session?._memdaCancelRequested,
    infraAbort: session?._memdaInfraAbort || null,
    error: err,
  });
}

function _createMemdaCancelledError() {
  const err = new Error('Cancelled');
  err.name = 'AbortError';
  err.code = 'MEMDA_CANCELLED';
  return err;
}

// Notify all clients (except the originator) that a set of ui_* prefs changed.
// Receivers refetch via GET /api/settings?prefix=ui_ and apply selectively —
// keeping the broadcast tiny and the source of truth on the server.
function broadcastUiPrefs(keys, originatorId) {
  if (!keys || !keys.length) return;
  const payload = JSON.stringify({ type: 'ui-prefs-changed', keys });
  for (const client of S.wss.clients) {
    if (client.readyState !== 1) continue;
    if (originatorId && client.clientId === originatorId) continue;
    wsOutbound._wsSend(client, payload);
  }
}

function _codexArgsHaveExplicitCd(args) {
  const list = Array.isArray(args) ? args : [];
  return list.some((arg) => arg === '-C' || arg === '--cd' || String(arg || '').startsWith('--cd='));
}

function _withCodexResumeCd(args, cwd) {
  const list = Array.isArray(args) ? args.slice() : [];
  const dir = String(cwd || '').trim();
  const resumeIdx = list.indexOf('resume');
  if (!dir || resumeIdx < 0 || !list[resumeIdx + 1] || _codexArgsHaveExplicitCd(list)) return list;
  return [...list.slice(0, resumeIdx), '--cd', dir, ...list.slice(resumeIdx)];
}

function _ctmExpectedCodexResumeCwd(ctmSessionId, resumeId, fallbackCwd) {
  const candidates = [];
  try {
    const identity = typeof S.dbModule.getSessionIdentity === 'function'
      ? S.dbModule.getSessionIdentity(ctmSessionId)
      : null;
    const matchingAgent = (identity?.agents || []).find(agent => agent.agent_session_id === resumeId);
    if (matchingAgent?.project_path) candidates.push(matchingAgent.project_path);
    if (identity?.ctm?.cwd) candidates.push(identity.ctm.cwd);
  } catch (e) {
    console.error('[codex-resume] expected cwd lookup error:', e.message);
  }
  try {
    const agent = typeof S.dbModule.getAgentSession === 'function'
      ? S.dbModule.getAgentSession(resumeId)
      : null;
    if (agent?.ctm_session_id === ctmSessionId && agent.project_path) candidates.push(agent.project_path);
  } catch (e) {
    console.error('[codex-resume] agent session cwd lookup error:', e.message);
  }
  if (fallbackCwd) candidates.push(fallbackCwd);

  for (const candidate of candidates) {
    const cwd = String(candidate || '').trim();
    if (!cwd) continue;
    try {
      if (fs.existsSync(cwd) && fs.statSync(cwd).isDirectory()) return cwd;
    } catch (e) {
      console.error('[codex-resume] candidate cwd stat error:', e.message);
    }
  }
  return String(fallbackCwd || '').trim();
}

function _recordCodexResumeCwdMismatch(ctmSessionId, resumeId, info) {
  if (!info?.mismatch) return;
  const details = {
    resume_id: String(resumeId || '').slice(0, 8),
    expected_cwd: info.expectedCwd || '',
    state_cwd: info.stateCwd || '',
    rollout_cwd: info.rolloutCwd || '',
    source: info.source || '',
  };
  console.warn(`[codex-resume] CTM cwd overrides Codex state cwd for ${ctmSessionId.slice(0, 8)}: ${details.state_cwd} -> ${details.expected_cwd}`);
  wsOutbound.recordSessionDiagnostic(ctmSessionId, 'codex-resume-cwd-mismatch', details);
  try {
    S.telemetry.track('session_identity_codex_resume_cwd_mismatch', {
      session_id: String(ctmSessionId || '').slice(0, 8),
      resume_id: details.resume_id,
      source: details.source,
    });
  } catch (e) {
    console.error('[codex-resume] cwd mismatch telemetry error:', e.message);
  }
}
// A resume that actually holds a gated slot must release it exactly once, when its
// loading phase concludes (ready/blocked/exited) — see the release calls threaded
// through _clearResumeLoading (primary) and the pty onExit handler (safety net for
// providers/paths where resume-loading tracking never engages).
function _releaseResumeStormBudgetIfHeld(session) {
  if (!session || !session._resumeStormBudgetHeld) return;
  session._resumeStormBudgetHeld = false;
  const ticket = session._resumeStormBudgetTicket || null;
  session._resumeStormBudgetTicket = null;
  try { S._resumeStormBudget.release(ticket); } catch (e) { console.error('[resume-storm-budget] release error:', e.message); }
}

function _notifyResumeStormQueueState(session, queued, position = 0, source = '') {
  if (!session?.id) return;
  session._wakeQueued = queued === true;
  session._wakeQueuePosition = Math.max(0, Number(position) || 0);
  for (const client of session.clients || []) {
    if (client?.readyState !== 1) continue;
    try {
      wsOutbound._wsSend(client, JSON.stringify({
        type: 'session-waking',
        id: session.id,
        queued: queued === true,
        position: session._wakeQueuePosition,
        source: String(source || session._resumeStormOrigin || ''),
      }));
    } catch {}
  }
}

function _promotePendingResumeStormAdmission(session, source) {
  const normalizedSource = S.normalizeActivationSource(source);
  if (
    !S.RESUME_STORM_PROMOTE_ENABLED
    || !session
    || S.activationOriginForSource(normalizedSource) !== 'user-click'
  ) return false;
  if (!session._resumeStormBudgetTicket) {
    session._resumeStormPromotionRequestedSource = normalizedSource;
    return false;
  }
  const promoted = S._resumeStormBudget.promote(session._resumeStormBudgetTicket);
  if (!promoted.promoted) return false;
  session._resumeStormPromotionRequestedSource = '';
  session._resumeStormOrigin = 'user-click';
  session._resumeStormPromotedSource = normalizedSource;
  _notifyResumeStormQueueState(session, false, 0, normalizedSource);
  wsOutbound.recordSessionDiagnostic(session.id, 'resume-storm-budget-promoted', {
    waitedMs: promoted.waitedMs,
    position: promoted.position,
    source: normalizedSource,
  });
  return true;
}

function _resumeLoadingAgentEnabled(agentType) {
  if (!S.RESUME_LOADING_ENABLED) return false;
  const type = S.normalizeAgentType(agentType) || 'shell';
  if (type === 'codex' && process.env.CTM_CODEX_RESUME_LOADING === '0') return false;
  if (type === 'claude' && process.env.CTM_CLAUDE_RESUME_LOADING === '0') return false;
  return true;
}

function _resumeLoadingMaxMs(agentType) {
  const type = S.normalizeAgentType(agentType) || 'shell';
  const legacy = type === 'codex' ? process.env.CTM_CODEX_RESUME_LOADING_MAX_MS : '';
  return Math.max(60000, Number(S.serverConfig.CTM_RESUME_LOADING_MAX_MS || legacy) || 600000);
}

function _resumeLifecycleActive(session) {
  if (!S.RESUME_LIFECYCLE_V2_ENABLED || !session?._resumeAttemptState) return false;
  return [
    S.RESUME_PHASE.SPAWNING,
    S.RESUME_PHASE.LOADING,
    S.RESUME_PHASE.STREAMING,
    S.RESUME_PHASE.AWAITING_USER,
  ].includes(session._resumeAttemptState.phase);
}

function _resumeLifecycleWireState(session) {
  if (!S.RESUME_LIFECYCLE_V2_ENABLED) return null;
  const resume = S._resumeLifecycleCoordinator.serialize(session);
  if (!resume) return resume;
  // Every wire projection carries the server-boot epoch, not just the edge-triggered
  // broadcast from _publishResumeLifecycle — this function also feeds the attach-time resend
  // (handleAttach) and the session-list serialization, both of which build their own
  // serializeResumeAttempt() object rather than reusing _publishResumeLifecycle's.
  resume.bootEpoch = S._serverStartedAt;
  // Same live progress signal as _publishResumeLifecycle, so the session-list
  // projection and the attach-time resend never lag the edge broadcast's honesty.
  Object.assign(resume, _resumeWireProgressFields(session));
  if (S.RESUME_INTERACTIVE_HANDOFF_ENABLED || !resume.prompt) return resume;
  return {
    ...resume,
    prompt: { ...resume.prompt, canSelectStructurally: false },
  };
}

function _noteInputEchoSequence(session, inputSeq, acceptedAt = Date.now()) {
  if (!session || !(inputSeq > 0)) return;
  if (!(session._inputEchoPending instanceof Map)) session._inputEchoPending = new Map();
  session._inputEchoPending.set(inputSeq, acceptedAt);
  while (session._inputEchoPending.size > 64) {
    session._inputEchoPending.delete(session._inputEchoPending.keys().next().value);
  }
  try {
    // The caller invokes this only after the PTY accepts the input. Flush all output observed
    // before that synchronous write, then establish the worker barrier before a later PTY data
    // callback can enqueue output attributed to this input.
    session._flushHeadlessFeed?.();
    // The per-key payload the mirror's shadow echo matchers arm on.
    const tracedInput = session._typingInteractionByInputSeq?.get(inputSeq);
    S.headlessWorker.postMessage({
      type: 'note-input',
      sessionId: session.id,
      inputSeq,
      // 'note-input', not 'feed', is the op that reaches BOTH transports for every keystroke
      // (session-host-manager.js:1815-1834); a pool-hosted session's 'feed' never leaves that child process.
      interactionIds: S.pendingInteractionIdsFor(session._typingInteractionByInputSeq),
      echo: tracedInput?.echoChar ? { interactionId: tracedInput.interactionId, char: tracedInput.echoChar } : undefined,
    });
  } catch (error) {
    wsOutbound.recordSessionDiagnostic(session.id, 'resume-input-seq-note-failed', {
      inputSeq,
      error: String(error?.message || error).slice(0, 240),
    });
  }
}

function _randomTypingInteractionId(candidate) {
  const value = String(candidate || '').trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : crypto.randomUUID();
}

function _sampleCodexTypingInteraction(interactionId) {
  const suffix = String(interactionId || '').replace(/-/g, '').slice(-8);
  const bucket = Number.parseInt(suffix, 16);
  return Number.isFinite(bucket) && bucket % 20 === 0;
}

function _isPrintableTypingInput(data) {
  const value = String(data || '');
  if (!value || value.includes('\x1b')) return false;
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint >= 0x20 && codePoint !== 0x7f) return true;
  }
  return false;
}

function _noteFirstPtyOutputForTyping(session, at = Date.now()) {
  // This IS the PTY-data hook — every chunk the agent writes passes here. An open
  // `agent-silent-after-input` episode resolves on it; an episode still inside its 3 s arm window is
  // cancelled by it (output at 2.9 s ⇒ no row). Observe only.
  //
  // The `typeof` probe: the split-source tests slice this function out of the composed server.js into
  // a sandbox that binds only the entry's flat state names (tests/typing-interaction-wiring.test.js),
  // so a bare part alias throws there. Production always binds it, so the probe never changes a run.
  if (typeof wsOutbound !== 'undefined' && typeof wsOutbound._agentSilence === 'function') {
    wsOutbound._agentSilence().noteOutput(session?.id, at);
  }
  if (!(session?._typingInteractionByInputSeq instanceof Map)) return 0;
  let noted = 0;
  for (const trace of session._typingInteractionByInputSeq.values()) {
    if (!trace?.interactionId || trace.ptyOutputAt) continue;
    trace.ptyOutputAt = at;
    wsOutbound._noteTypingInteraction({ interactionId: trace.interactionId, stage: 'pty-output', at });
    noted += 1;
  }
  return noted;
}

function _writeInputWithEchoTracking(session, data, source = 'input', trace = {}) {
  if (!session?.ptyProcess) return { posted: false, inputSeq: 0 };
  // A pure mouse report is written, never tracked as a keystroke — it consumes the shared frame
  // sequence (below) but must not move the keystroke counter.
  if (S.isPureMouseReportInput(data)) return recordLifecycle._writeLifecyclePty(session, data, source);
  // Allocated from the SAME shared maximum the lifecycle/image allocator uses, so a
  // keystroke can never collide with an image paste or a mouse/lifecycle frame.
  const inputSeq = Math.max(1, Math.max(
    Number(session._inputEchoSequence || 0),
    Number(session._lifecycleInputSeq || 0),
  ) + 1);
  session._inputEchoSequence = inputSeq;
  const serverReceivedAt = Number(trace.serverReceivedAt || Date.now());
  const requestedInteractionStartedAt = Number(trace.interactionStartedAt);
  const interactionStartedAt = Number.isFinite(requestedInteractionStartedAt)
    && requestedInteractionStartedAt >= serverReceivedAt - 60_000
    && requestedInteractionStartedAt <= serverReceivedAt + 1000
    ? requestedInteractionStartedAt
    : serverReceivedAt;
  let interactionId = '';
  if (S._typingInteractionTracingEnabled) {
    const agentType = S.detectAgentType(session.cmd || '');
    const printable = _isPrintableTypingInput(data);
    interactionId = _randomTypingInteractionId(trace.interactionId);
    interactionId = S._typingInteractionTraces.begin({
      interactionId,
      sessionId: session.id,
      inputSeq,
      clientId: trace.clientId,
      socketGeneration: trace.socketGeneration,
      agentType,
      inputBytes: Buffer.byteLength(String(data || ''), 'utf8'),
      printable,
      sampled: S._typingInteractionTelemetryEnabled && agentType === 'codex' && printable
        && _sampleCodexTypingInteraction(interactionId),
      context: S._typingInteractionTelemetryEnabled && agentType === 'codex' && printable
        ? wsOutbound._codexInputTraceContext()
        : undefined,
      at: interactionStartedAt, clock: interactionStartedAt === requestedInteractionStartedAt ? 'client' : 'server',
    });
    wsOutbound._noteTypingInteraction({ interactionId, sessionId: session.id, clientId: trace.clientId, agentType: trace.agentType, stage: 'browser-keydown', at: interactionStartedAt, clock: interactionStartedAt === requestedInteractionStartedAt ? 'client' : 'server' });
    wsOutbound._noteTypingInteraction({ interactionId, sessionId: session.id, clientId: trace.clientId, agentType: trace.agentType, stage: 'server-received', at: serverReceivedAt });
    if (!(session._typingInteractionByInputSeq instanceof Map)) session._typingInteractionByInputSeq = new Map();
    session._typingInteractionByInputSeq.set(inputSeq, {
      interactionId,
      clientId: String(trace.clientId || ''),
      socketGeneration: Number(trace.socketGeneration || 0),
      mirrored: false,
      // The predicted echo char for this key; '' for anything but one printable grapheme.
      echoChar: printable && S.isSingleGraphemeEcho(data) ? data : '',
    });
    while (session._typingInteractionByInputSeq.size > 64) {
      session._typingInteractionByInputSeq.delete(session._typingInteractionByInputSeq.keys().next().value);
    }
  }
  // Pass the SAME
  // inputSeq we just allocated for typing-trace/echo tracking through to
  // _writeLifecyclePty so the ack that eventually comes back correlates to this exact
  // trace entry rather than a second, independently-allocated sequence number.
  const { posted } = recordLifecycle._writeLifecyclePty(session, data, source, { inputSeq });
  // `_lastRawInputPtyWriteAt`, the echo barrier (_noteInputEchoSequence) and the
  // 'pty-written' typing stage no longer stamp on this synchronous return -- that return is
  // only "posted to the host", not "written". They stamp in _onHostInputAck once the
  // host's 'input-ack' frame proves the syscall actually returned. This function stamps
  // 'host-posted' (the last stage this synchronous call is honest about) and, on a failed
  // POST (not a failed write -- that's a later ack), rolls back the trace entries it made.
  if (posted && interactionId) {
    wsOutbound._noteTypingInteraction({ interactionId, stage: 'host-posted', at: Date.now() });
  }
  // Posting records correlation only. The delivered echo map and worker barrier are stamped by ACK.
  if (posted) {
    if (!(session._pendingTypingWriteSeqs instanceof Set)) session._pendingTypingWriteSeqs = new Set();
    session._pendingTypingWriteSeqs.add(inputSeq);
    while (session._pendingTypingWriteSeqs.size > 64) {
      session._pendingTypingWriteSeqs.delete(session._pendingTypingWriteSeqs.values().next().value);
    }
    // The CLASSES of the bytes this frame carries (never the bytes) for the
    // `agent-silent-after-input` row. Recorded where the data is in hand; the ack funnel below
    // reads it back for the exact seq the host proved written. The `typeof` probe is the same
    // slice-sandbox guard as in _noteFirstPtyOutputForTyping above (tests/session-input-server-wiring
    // .test.js slices THIS function alone, binding only its own parameters).
    if (!(session._agentSilenceInputClasses instanceof Map)) session._agentSilenceInputClasses = new Map();
    session._agentSilenceInputClasses.set(inputSeq,
      typeof classifyInputClasses === 'function' ? classifyInputClasses(data) : []);
    while (session._agentSilenceInputClasses.size > 64) {
      session._agentSilenceInputClasses.delete(session._agentSilenceInputClasses.keys().next().value);
    }
  }
  if (!posted && session._inputEchoPending instanceof Map) session._inputEchoPending.delete(inputSeq);
  if (!posted && interactionId) session._typingInteractionByInputSeq.delete(inputSeq);
  return { posted, inputSeq };
}

// The ONE place an
// 'input-ack' frame (from either transport -- see lib/session-host-manager.js's
// onInputAck hook, wired below at sessionHostManager construction) is turned into
// truth. `written` here is the FIRST honest signal that the syscall returned; nothing
// upstream of this (posted/queued/host-posted) may be treated as delivery.
function _onHostInputAck(session, ack, origin = null) {
  if (!session || !ack || (origin && origin !== session.ptyProcess)) return;
  const inputSeq = Number(ack.inputSeq) || 0;
  // An image paste's write proof is resolved HERE, from the host's own outcome, and
  // only for the exact session object / PTY incarnation / attachment attempt that posted the frame.
  // A failed, expired, replaced-pty or replaced-session ack resolves to nothing (and always consumes
  // its one-in-flight entry, so per-input state stays bounded).
  if (S._imageWriteProofs && inputSeq > 0 && origin === session.ptyProcess) {
    const resolved = S._imageWriteProofs.noteAck({
      session, inputSeq, outcome: ack.outcome,
      // The frame length the host reports for this seq (lib/pty-input-writer.js chunk.bytes) — a
      // second correlation guard against a numeric seq collision with a keystroke.
      bytes: Number(ack.bytes),
    });
    if (resolved?.deliveryAck) {
      void S.imageDraftAttemptDelivery.recordDeliveryAck(resolved.deliveryAck).catch((error) => {
        console.warn('[terminal-image] durable write acknowledgement failed:', error && error.message);
      });
    }
    if (resolved && resolved.proof) {
      void imageDelivery._publishImageWriteProof(resolved.proof).catch((error) => {
        console.warn('[terminal-image] write-proof publication failed:', error && error.message);
      });
    } else if (resolved && resolved.matched && resolved.reason !== 'unknown-seq') {
      wsOutbound.recordSessionDiagnostic(session.id, 'image-write-proof-denied', {
        inputSeq, reason: resolved.reason, code: String(ack.code || '').slice(0, 64),
      });
    }
  }
  const trace = inputSeq > 0 && session._typingInteractionByInputSeq instanceof Map
    ? session._typingInteractionByInputSeq.get(inputSeq)
    : null;
  const interactionId = typeof trace === 'string' ? trace : trace?.interactionId;
  // Echo identity belongs to ACTUAL typing. An image paste or mouse/lifecycle frame
  // shares this one ack funnel (and the shared frame sequence) but is not in the keystroke echo map, so
  // it can never advance the echo watermark/barrier.
  const typingSeq = inputSeq > 0 && session._pendingTypingWriteSeqs instanceof Set
    && session._pendingTypingWriteSeqs.delete(inputSeq);
  if (ack.outcome === 'written') {
    session._lastRawInputPtyWriteAt = Date.now();
    if (typingSeq) _noteInputEchoSequence(session, inputSeq, Date.now());
    if (interactionId) {
      wsOutbound._noteTypingInteraction({ interactionId, stage: 'pty-written', at: Date.now() });
    }
    // The host proved the syscall returned — the LAST honest "the keys reached the PTY"
    // signal CTM has, and the arm point for the echo row. `typingSeq` (the session's
    // `_pendingTypingWriteSeqs` membership) separates a keystroke from a mouse/image frame, which
    // shares this funnel but may only contribute its classes to an already-open episode.
    const silenceClasses = inputSeq > 0 && session._agentSilenceInputClasses instanceof Map
      ? session._agentSilenceInputClasses.get(inputSeq)
      : undefined;
    if (inputSeq > 0 && session._agentSilenceInputClasses instanceof Map) session._agentSilenceInputClasses.delete(inputSeq);
    if (typeof wsOutbound !== 'undefined' && typeof wsOutbound._agentSilence === 'function') {
      wsOutbound._agentSilence().noteInputWritten(session.id, session, {
        at: Date.now(),
        classes: Array.isArray(silenceClasses) ? silenceClasses : [],
        typing: typingSeq,
      });
    }
    return;
  }
  if (ack.outcome !== 'failed') return;
  if (inputSeq > 0 && session._inputEchoPending instanceof Map) session._inputEchoPending.delete(inputSeq);
  if (inputSeq > 0 && session._typingInteractionByInputSeq instanceof Map) session._typingInteractionByInputSeq.delete(inputSeq);
  wsOutbound.recordSessionDiagnostic(session.id, 'input-write-failed', {
    inputSeq,
    code: String(ack.code || '').slice(0, 64),
    bytes: Number(ack.bytes) || 0,
  });
  const payload = { type: 'input-dropped', id: session.id, inputSeq, reason: 'pty_write_failed' };
  const clients = Array.isArray(session.clients) ? session.clients : [];
  for (const ws of clients) {
    if (ws && ws.readyState === 1) terminalTail._sendWsJsonBounded(ws, payload);
  }
}

// The top ≤3 recent main-thread spans overlapping [startMs, endMs], by overlapped ms
// descending, as `{ name, overlapMs }` -- "what was main running while this frame was in flight".
// Reads the same recent-span ring lib/perf-tracker.js's selectBlockCoverage reads (via its
// getRecentSpans accessor; `eventLoopBlockOverlap` is the aggregate view of the same ring and
// names no op, so it cannot answer this). A pure read + compute: no span is recorded, no counter
// moves, and a caller can never make this loop do work it would not otherwise do. Spans on a
// different clock (or absent) simply contribute nothing.
function _mainSpansForWindow(startMs, endMs) {
  const start = Number(startMs);
  const end = Number(endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return [];
  // The window's own start can be older than the ring's default 3 s lookback; ask for the ring's
  // full 24-span depth and let the overlap test below decide.
  const spans = S._perfTracker.getRecentSpans({ maxAgeMs: Math.max(3000, Date.now() - start + 1000), limit: 24 }).recent;
  const byName = new Map();
  for (const span of spans) {
    if (!span) continue;
    const spanStart = Number(span.start);
    const spanEnd = Number(span.end);
    if (!Number.isFinite(spanStart) || !Number.isFinite(spanEnd)) continue;
    const overlap = Math.min(spanEnd, end) - Math.max(spanStart, start);
    if (overlap <= 0) continue;
    const name = String(span.name || '').slice(0, 120);
    if (!name) continue;
    byName.set(name, (byName.get(name) || 0) + overlap);
  }
  return Array.from(byName, ([name, overlapMs]) => ({ name, overlapMs: Math.max(0, Math.floor(overlapMs)) }))
    .sort((a, b) => b.overlapMs - a.overlapMs)
    .slice(0, 3);
}

function _recordInputEchoFromFrame(session, echoedThroughSeq, at = Date.now(), target = {}) {
  if (!session || !(session._inputEchoPending instanceof Map)) return [];
  const echoed = Math.max(0, Number(echoedThroughSeq) || 0);
  if (!echoed) return [];
  let firstAcceptedAt = 0;
  let firstSeq = 0;
  const interactionIds = [];
  for (const [seq, acceptedAt] of session._inputEchoPending) {
    if (seq > echoed) continue;
    if (!firstAcceptedAt || acceptedAt < firstAcceptedAt) {
      firstAcceptedAt = acceptedAt;
      firstSeq = seq;
    }
    session._inputEchoPending.delete(seq);
  }
  const targetClientId = String(target.targetClientId || '');
  const targetSocketGeneration = Number(target.targetSocketGeneration || 0);
  // The frame's arrival
  // stamp, set by session-host-manager.js's `_stampMainArrival` at the first main-thread touch.
  // 0 (an older/unstamped sender) means "no arrival leg to price" -- never a real epoch 0.
  const frameArrivedAt = Math.max(0, Math.floor(Number(target.frameArrivedAt) || 0));
  for (const [seq, rawRecord] of session._typingInteractionByInputSeq || []) {
    if (seq > echoed) continue;
    const record = typeof rawRecord === 'string'
      ? { interactionId: rawRecord, clientId: '', socketGeneration: 0, mirrored: false }
      : rawRecord;
    if (!record?.interactionId) continue;
    if (!record.mirrored) {
      wsOutbound._noteTypingInteraction({ interactionId: record.interactionId, stage: 'mirror-revision', at });
      // Exactly the interactions that just got `mirror-revision` also get
      // `frame-arrived`, at the arrival instant rather than at the instant main finished
      // stamping -- the difference between the two IS the receiver-loop leg this measures.
      // The mainSpans are attached by the trace store once BOTH this stamp and the worker's
      // `frame-posted` are in (either order; see mainSpansForWindow at its construction).
      if (frameArrivedAt > 0) {
        wsOutbound._noteTypingInteraction({ interactionId: record.interactionId, stage: 'frame-arrived', at: frameArrivedAt });
      }
      record.mirrored = true;
      session._typingInteractionByInputSeq.set(seq, record);
    }
    const targetMatches = !targetClientId || (
      targetClientId === String(record.clientId || '')
      && targetSocketGeneration === Number(record.socketGeneration || 0)
    );
    if (!targetMatches) continue;
    interactionIds.push(record.interactionId);
    session._typingInteractionByInputSeq.delete(seq);
  }
  if (!firstAcceptedAt || !session._resumeAttemptState) return interactionIds;
  const generation = Number(session._launchPlanGeneration || 0);
  if (session._resumeInputEchoRecordedGeneration === generation) return interactionIds;
  session._resumeInputEchoRecordedGeneration = generation;
  const latencyMs = Math.max(0, at - firstAcceptedAt);
  const detail = {
    generation,
    inputSeq: firstSeq,
    echoedThroughSeq: echoed,
    latencyMs,
    fileSizeBytes: Number(session._resumeLoadingFileSize || 0),
  };
  wsOutbound.recordSessionDiagnostic(session.id, 'resume-input-latency', detail);
  try {
    S.telemetry.track('ctm_resume_time_to_first_echo', {
      latency_ms: latencyMs,
      file_size_bytes: detail.fileSizeBytes,
      provider: session._providerId || session._resumeAgentType || '',
    });
  } catch (error) {
    S.errorSink.report('resume-input:echo-telemetry', error, { sessionId: session.id });
  }
  try {
    terminalTail.broadcastToSession(session.id, session, {
      type: 'resume-input-echo',
      id: session.id,
      ...detail,
    });
  } catch (error) {
    S.errorSink.report('resume-input:echo-broadcast', error, { sessionId: session.id });
  }
  return interactionIds;
}




// Compatibility for hold entries persisted by older clients. Current clients
// reject pre-handoff terminal input instead of creating new hold entries. If an
// older entry is restored, a later, screen-truth-confirmed submit prevents its
// trailing Enter from remaining typed but unsubmitted. The attempt is
// generation-keyed and never retries.

function _clearLegacyResumeTimers(session) {
  if (!session) return;
  for (const field of [
    '_resumeLoadingTimer',
    '_resumeFirstByteWatchdogTimer',
    '_resumeFirstFrameWatchdogTimer',
  ]) {
    if (session[field]) clearTimeout(session[field]);
    session[field] = null;
  }
}

// `_wakePhases` (server.js ~27303: activationRequestedAt, gateAdmittedAt, spawnStartedAt,
// ptyStartedAt, firstOutputAt, tuiPaintedAt, promptReadyAt) is in-memory only — it does not survive
// a restart or a session eviction. Persist ONE durable session_diagnostics row per resume attempt,
// as deltas from activationRequestedAt, via the existing batched recordSessionDiagnostic (no sync
// DB/fs write on this path). Guarded to fire once per resume (a session without wake-phase data —
// e.g. a resume that never went through the lazy-wake/activation-gate path — is a no-op).
function _persistResumeWakePhases(session, outcome) {
  if (!session?._wakeStartedAt || session._wakePhasesDiagnosticRecorded) return;
  session._wakePhasesDiagnosticRecorded = true;
  const phases = session._wakePhases || {};
  const anchor = Number(phases.activationRequestedAt || session._wakeStartedAt) || Date.now();
  const deltaMs = (key) => {
    const at = Number(phases[key]) || 0;
    return at > 0 ? Math.max(0, at - anchor) : -1;
  };
  wsOutbound.recordSessionDiagnostic(session.id, 'wake-phases', {
    outcome: String(outcome || ''),
    provider: session._resumeAgentType || S.detectAgentType(session.cmd) || '',
    generation: session._launchPlanGeneration || 0,
    gateAdmittedMs: deltaMs('gateAdmittedAt'),
    spawnStartedMs: deltaMs('spawnStartedAt'),
    ptyStartedMs: deltaMs('ptyStartedAt'),
    firstOutputMs: deltaMs('firstOutputAt'),
    tuiPaintedMs: deltaMs('tuiPaintedAt'),
    promptReadyMs: deltaMs('promptReadyAt'),
  });
}

// The LIVE, client-facing
// counterpart to _resumePhaseFields/_resumeClassifyFields below — those two feed the
// [resume] LOG line only at outcome time; this feeds the wire projection while a resume is still
// in flight, so the interstitial can distinguish "loading normally" / "stuck" / "a dialog needs
// you" instead of a bare elapsed counter. Read-only: it observes session._wakePhases and
// session._classifyMisses (both landed) and never touches a detector or a dispatch
// decision — nothing here changes when a session is declared ready, only what the
// user is told while it isn't.
//
// viewportFrozenMs tracks how long the shape-only classify-miss fingerprint has stayed unchanged.
// The fingerprint STRING itself is never put on the wire (anti-goal: "do not render the viewport
// fingerprint to the user") — only the duration it has been stable, which is the one honest
// "the screen looks frozen" signal available without adding a new detector. Keyed to the current
// resume generation so a prior attempt's frozen span can never leak onto a fresh one.
function _resumeViewportFrozenMs(session, nowMs, generation) {
  if (!session) return 0;
  const misses = session._classifyMisses;
  const fingerprint = misses && typeof misses.fingerprint === 'string' ? misses.fingerprint : '';
  let watch = session._resumeFingerprintWatch;
  if (!watch || watch.generation !== generation) {
    watch = { generation, fingerprint: '', since: 0 };
    session._resumeFingerprintWatch = watch;
  }
  if (fingerprint !== watch.fingerprint) {
    watch.fingerprint = fingerprint;
    watch.since = fingerprint ? nowMs : 0;
    return 0;
  }
  return watch.since ? Math.max(0, nowMs - watch.since) : 0;
}

// Merged onto the schema-v2 `resume` wire object at both places it reaches the client: the
// edge-triggered broadcast (_publishResumeLifecycle, including its 5s reconcile republish — see
// _reconcileResumeProjectionRepublish above, the EXISTING level-triggered resend this reuses
// instead of a new poll/channel) and the session-list/attach projection (_resumeLifecycleWireState
// below). Both already carry every resume this touches; nothing new is invented.
function _resumeWireProgressFields(session) {
  const nowMs = Date.now();
  const phases = session?._wakePhases || {};
  const misses = session?._classifyMisses;
  const generation = Number(session?._launchPlanGeneration || 0);
  return {
    wakeFirstOutputAt: Number(phases.firstOutputAt) || 0,
    wakePaintedAt: Number(phases.tuiPaintedAt) || 0,
    classifyFails: misses ? Number(misses.total || 0) : 0,
    lastClassifyReason: misses && misses.lastReason ? String(misses.lastReason) : '',
    viewportFrozenMs: _resumeViewportFrozenMs(session, nowMs, generation),
    probes: Math.max(0, Number(session?._resumeEvidenceProbes) || 0),
    probeApplied: Math.max(0, Number(session?._resumeProbeAppliedCount) || 0),
    probeResp: Math.max(0, Number(session?._resumeProbeResponseCount) || 0),
    probeRespMs: Number(session?._resumeProbeFirstResponseMs) >= 0
      ? Number(session._resumeProbeFirstResponseMs)
      : -1,
    probeWinMs: Number(session?._resumeProbeResponseAt) > 0 && Number(session?._resumeLastProbeAt) > 0
      ? Math.max(0, Number(session._resumeProbeResponseAt) - Number(session._resumeLastProbeAt))
      : -1,
    evidenceSrc: String(session?._resumeEvidenceSource || ''),
    // Same fix as _logResumeOutcome's
    // readyPath below — no writer exists for _resumeReadyPath, so default to the honest 'unset'
    // rather than the real-looking 'revive'.
    readyPath: String(session?._resumeReadyPath || 'unset'),
    // The interstitial needs to name
    // what it's loading. _resumeHistoryFields already does the ONLY read this requires — the
    // same memoized 512KB-prefix readCodexRolloutMetadata performs for title/lineage lookups
    // (lib/session-history.js) — so exposing it on the wire costs a stat + map lookup per
    // broadcast, never a fresh file read. Non-codex sessions short-circuit before touching disk.
    historyMode: String(fireResume._resumeHistoryFields(session)?.historyMode || 'unknown'),
  };
}

// The ONE publisher of the
// client-visible `resume-input-ready` readiness edge. Every relaunch that advances the process
// generation -- a RESUME *and* a FRESH spawn/restore -- must publish exactly ONE edge naming that
// generation, so the hub's held-prompt release gate (`Draft.heldInputReady`) can open once the
// restarted CLI really accepts input. A fresh restore that ran no resume attempt would otherwise
// leave the resume-only producer unfired, so the hub would hold until its deadline.
//
// Once per generation is enforced HERE, on the session, so the producers can never double-publish:
// this file's resume lifecycle (RESUME_PHASE.READY, below) and the ready-composer fact
// (server/parts/29-provider-waiting.js `_markProviderComposerReady`) share the
// `_resumeInputReadyPublishedGeneration` guard -- whichever fires first wins, the other is a no-op.
// (A producer that fires on the first PTY frame -- before the CLI accepted input -- is premature;
// 14-record-runtime.js does not publish this edge.)
// The wire message and its client handler (`onResumeInputReady`, public/js/terminal/runtime-19.js)
// are unchanged: no parallel channel, no client heuristic. `generation` is the same identity in both
// producers (`session._launchPlanGeneration`).
function _publishInputReadyEdge(session, generation, source, at) {
  if (!session?.id) return false;
  const gen = Math.max(0, Math.floor(Number(generation) || 0));
  if (!(gen > 0)) return false;
  if (Number(session._resumeInputReadyPublishedGeneration || 0) === gen) return false;
  session._resumeInputReadyPublishedGeneration = gen;
  try {
    terminalTail.broadcastToSession(session.id, session, {
      type: 'resume-input-ready',
      id: session.id,
      generation: gen,
      inputReadyAt: Number(at || Date.now()),
      reason: String(source || 'INPUT_READY'),
    });
  } catch (error) {
    S.errorSink.report('resume-input-ready:broadcast', error, { sessionId: session.id });
  }
  return true;
}

function _publishResumeLifecycle(session, resume, transition) {
  if (!session || !resume) return;
  // Stamp the server-boot epoch onto the wire projection so a long-lived client can tell a
  // restarted server's generation-1 apart from the previous process's generation-N (see
  // acceptResumeProjection in public/js/resume-state.js).
  resume.bootEpoch = S._serverStartedAt;
  // Live progress signal, riding the same broadcast (including the 5s reconcile
  // republish) — see _resumeWireProgressFields above.
  Object.assign(resume, _resumeWireProgressFields(session));
  // The `slow` wire projection (serializeResumeAttempt) can diverge from the internal phase
  // (a stalled LOADING/STREAMING attempt still reports resume.phase='slow' on the wire) — every
  // server-side decision below must key off the real internal phase, not the wire projection.
  const internalPhase = session._resumeAttemptState?.phase || resume.phase;
  if (internalPhase === S.RESUME_PHASE.READY) {
    recordLifecycle._recordLifecycleWakePromptReady(session, Number(transition?.at || Date.now()));
  }
  const loading = [
    S.RESUME_PHASE.PREPARING,
    S.RESUME_PHASE.SPAWNING,
    S.RESUME_PHASE.LOADING,
    S.RESUME_PHASE.AWAITING_USER,
  ].includes(internalPhase);
  session._resumeLoading = loading;
  const terminal = S.RESUME_TERMINAL_PHASES.includes(internalPhase);
  const resumeProvider = S.normalizeAgentType(
    session._resumeAgentType || session._providerId || S.detectAgentType(session.cmd) || '',
  );
  // The resume producer routes through the shared once-per-generation
  // publisher so a resume that is also a fresh restore can never emit twice.
  if (internalPhase === S.RESUME_PHASE.READY) {
    _publishInputReadyEdge(session, resume.generation, transition?.reason, resume.inputReadyAt || transition?.at);
  }
  if (terminal) {
    // Surface-ready intentionally clears the visual loading flag before INPUT_READY. Release the
    // admission ticket from the terminal lifecycle edge itself so that early visual projection
    // cannot strand a large-resume storm slot.
    _releaseResumeStormBudgetIfHeld(session);
    _clearLegacyResumeTimers(session);
    waitState._retireResumeGenerationLocalState(session);
    S._resumeLifecycleCoordinator.dispose(session, resume.generation);
    _persistResumeWakePhases(session, internalPhase);
  }
  if (internalPhase === S.RESUME_PHASE.READY && !session._resumeLifecycleReadyRecorded) {
    session._resumeLifecycleReadyRecorded = true;
    S._resumeAttemptTracker.noteFrame(session.id, Date.now(), resume.generation);
    fireResume._logResumeOutcome(session, 'ready', { reason: transition?.reason || 'semantic-ready' });
    S._resumeAttemptTracker.ready(session.id, {
      generation: resume.generation,
      reason: transition?.reason || 'semantic-ready',
      attempt: session._resumeAttempt || 1,
    });
    session._resumeAttemptFailed = false;
  }
  try {
    terminalTail.broadcastToSession(session.id, session, {
      type: 'resume-state',
      id: session.id,
      resume,
      transition: transition || null,
    });
  } catch {}
  if (internalPhase === S.RESUME_PHASE.AWAITING_USER) {
    // Independent of RESUME_PROMPT_FIRST_ENABLED — the update-modal trap is a safety fix,
    // not part of the general menu-driven auto-answer feature it gates.
    remoteTerminal._maybeAutoAnswerCodexUpdateDialog(session, resume)?.catch(() => {
      /* expected: _maybeAutoAnswerCodexUpdateDialog already wraps its whole body in try/catch and
         resolves false on every failure; this only guards a synchronous throw before that promise
         executor starts, mirroring _maybeAutoAnswerResumePrompt's identical fire-and-forget call
         directly below. */
    });
  }
  if (internalPhase === S.RESUME_PHASE.AWAITING_USER && S.RESUME_PROMPT_FIRST_ENABLED) {
    remoteTerminal._maybeAutoAnswerResumePrompt(session, resume)?.catch(() => {});
  }
  try { heartbeatToken.broadcastSessionList(true, { reason: 'resume-phase' }); }
  catch (error) { S.errorSink.report('broadcast:session-list', error, { sessionId: session.id }); }
}

// Every reason gets its own sentence. `provider_exit` (the PTY really died) and
// `quiet_before_composer` (it stayed alive but never painted a composer) are opposite diagnoses and
// must not share the `default:` string, or a crash and a stall read the same.
// `viewport_unreadable` is the third case: the provider may be perfectly
// healthy and we simply never got a readable mirror — say that instead of blaming the provider.
function _resumeLifecycleFailureCopy(reason, label) {
  switch (reason) {
    case 'no_provider_output': return `${label} started but produced no terminal output.`;
    case 'resume_active_budget_exceeded': return `${label} kept restoring but did not become interactive.`;
    case 'provider_exit': return `${label} exited before the session became interactive.`;
    case 'quiet_before_composer': return `${label} stopped before reaching an interactive composer.`;
    case 'viewport_unreadable':
      return `CTM could not read this session's terminal, so it can't confirm whether ${label} is ready.`;
    default: return `${label} stopped before reaching an interactive composer.`;
  }
}

// Internal reducer reasons are intentionally diagnostic-rich. The browser owns
// a smaller, stable recovery-code vocabulary with actionable UI. Normalize at
// the wire boundary so an internal reason can never fall through to the generic
// destructive terminal-reset path.
function _resumeLifecycleFailureWireCode(reason) {
  switch (String(reason || '')) {
    case 'no_provider_output': return 'resume_no_output';
    case 'provider_exit': return 'resume_exit_loop';
    case 'quiet_before_composer':
    case 'resume_active_budget_exceeded':
    case 'viewport_unreadable':
      return 'resume_no_frame';
    default: return String(reason || '');
  }
}

function _terminateResumeLifecycle(session, failure) {
  if (!session || !failure) return;
  const generation = Number(session._launchPlanGeneration || 0);
  let attemptState = S._resumeAttemptTracker.get(session.id, generation) || {};
  if (attemptState.active) {
    attemptState = S._resumeAttemptTracker.fail(session.id, {
      generation,
      detail: String(failure.evidence?.viewport || ''),
      endedAt: Number(failure.at || Date.now()),
    }) || attemptState;
  }
  const label = S.getAgentCapabilities(session._resumeAgentType).label || 'The agent';
  let internalReason = String(failure.reason || 'quiet_before_composer');
  // Both of these verdicts assert something about what the agent painted. If the last read of the
  // mirror failed, we never observed that at all (the safety deadline still fires, so the resume
  // stays bounded) — report the real cause so this isn't mistaken for an agent fault.
  if (
    S.RESUME_VIEWPORT_READ_GUARD_ENABLED
    && session._resumeViewportUnreadableReason
    && S._VIEWPORT_DERIVED_FAILURE_REASONS.has(internalReason)
  ) {
    internalReason = 'viewport_unreadable';
  }
  const code = _resumeLifecycleFailureWireCode(internalReason);
  const detail = String(failure.evidence?.viewport || '');
  const agentType = session._resumeAgentType || S.detectAgentType(session.cmd) || '';
  // NAME the Claude startup dialog this session stopped on, from the same viewport
  // the block's `detail` already carries. Otherwise a Claude session held on an add-dir
  // (or any other) startup prompt is quarantined as a bare `resume_no_frame` with a screen dump and no
  // word for what it was waiting on. The wire code is unchanged; `dialog` is additive, and
  // nothing here answers, trusts or dismisses the dialog.
  //
  // The detector is a normal module-scope binding (the file header, like 33-fire-resume.js); the vm
  // context tests/resume-lifecycle-termination.test.js builds for this function injects both bindings.
  const dialog = /^claude/i.test(agentType)
    ? (detectClaudeStartupDialog(detail).kind || null)
    : null;
  const info = {
    code,
    message: dialog
      ? `${label} is waiting at ${claudeStartupDialogPhrase(dialog)}.`
      : _resumeLifecycleFailureCopy(internalReason, label),
    dialog,
    detail,
    attempts: Number(attemptState.failures || attemptState.attempt || 1),
    agentType,
    generation,
  };
  fireResume.markSessionResumeBlocked(session.id, info, 'lifecycle-terminate');
  session._resumeAttemptFailed = true;
  // This is a system-enforced provider termination, not an explicit user close. The PTY exit
  // handler already suppresses auto-restart while `resumeBlocked` is set, and
  // `_resumeAttemptFailed` makes sessionExitPersistenceDecision preserve the startup identity as
  // a deferred placeholder. Setting `_intentionalKill` here would override that typed failure
  // and retire (or strand) the very session the blocked overlay offers to retry.
  wsOutbound.recordSessionDiagnostic(session.id, 'resume-blocked', info);
  try {
    terminalTail.broadcastToSession(session.id, session, { type: 'resume-blocked', id: session.id, ...info, deterministic: false });
  } catch (error) {
    S.errorSink.report('broadcast:resume-blocked', error, { sessionId: session.id });
  }
  try { S._killSessionProcess(session, 'resume_lifecycle_terminated'); } catch {}
}

// The hard ceiling. See lib/resume-hard-ceiling.js for the root-cause writeup —
// this is the parent-side timer that cannot be marked, re-armed, or starved by PTY output the way
// the existing safety deadline can. Idempotent per (session, generation): a
// session that legitimately reaches a terminal outcome first (ready/blocked/exit) is a harmless
// no-op here when the deferred timer eventually fires — checked at fire time, not by cancelling the
// timer on every other resume-exit path (keeps this additive, not a rewrite of those paths).
/**
 * The instant a resume attempt is aged from — the activation request, else the attempt start, else the
 * loading start, else now. ONE owner so the hard ceiling's timer and the `ceiling_unverified`
 * stuck-screen stamp it writes at fire time both age from the same point.
 */
function _resumeCeilingAnchor(session) {
  const requestedAt = Number(session?._wakePhases?.activationRequestedAt) || 0;
  const attemptStartedAt = Number(session?._resumeAttemptState?.startedAt) || 0;
  const loadingStartedAt = Number(session?._resumeLoadingStartedAt) || 0;
  return requestedAt || attemptStartedAt || loadingStartedAt || Date.now();
}

function _armResumeHardCeiling(session) {
  if (!S.RESUME_HARD_CEILING_ENABLED || !session) return;
  const generation = Number(session._launchPlanGeneration || 0);
  const requestedAt = Number(session._wakePhases?.activationRequestedAt) || 0;
  const attemptStartedAt = Number(session._resumeAttemptState?.startedAt) || 0;
  const loadingStartedAt = Number(session._resumeLoadingStartedAt) || 0;
  const anchor = _resumeCeilingAnchor(session);
  if (!requestedAt && !attemptStartedAt && !loadingStartedAt) {
    wsOutbound.recordSessionDiagnostic(session.id, 'resume-hard-ceiling-anchor-fallback', {
      generation,
      anchor,
    });
  }
  const decision = S.resumeHardCeilingDecision({
    active: true,
    activationRequestedAt: anchor,
    now: Date.now(),
    ceilingMs: S.RESUME_HARD_CEILING_MS,
  });
  if (decision.action !== 'arm') return;
  if (session._resumeHardCeilingTimer) {
    try { clearTimeout(session._resumeHardCeilingTimer); } catch { /* expected: the timer may already have fired or been cleared — re-arming's only goal is that no stale timer survives, which is already true */ }
  }
  session._resumeHardCeilingArmedGeneration = generation;
  const timer = setTimeout(
    () => _fireResumeHardCeiling(session.id, generation),
    decision.remainingMs,
  );
  if (timer && typeof timer.unref === 'function') timer.unref();
  session._resumeHardCeilingTimer = timer;
}

// Elapsed time alone is never a verdict for a HEALTHY resume — a resume only fails on a
// positive signal (process exit, or a deadline with a named reason). This IS that named-reason
// deadline: the ceiling firing is itself the positive signal (a wall-clock budget with no
// terminal outcome reached is, by construction, a real failure — the same logic the pre-existing
// mark-only safety deadline was supposed to enforce but does not once bytes have flowed).
function _fireResumeHardCeiling(sessionId, generation) {
  const session = S.sessions.get(sessionId);
  if (!session) return;
  session._resumeHardCeilingTimer = null;
  if (Number(session._launchPlanGeneration || 0) !== Number(generation)) return; // superseded attempt
  if (!_resumeLifecycleActive(session)) return; // already reached a terminal outcome via another path
  if (session._resumeLifecycleReadyRecorded) return;
  if (session._resumeCeilingFired) return;
  const priorEvidenceSource = session._resumeEvidenceSource;
  session._resumeEvidenceSource = 'ceiling';
  const result = S._resumeLifecycleCoordinator.dispatch(session, {
    type: S.RESUME_EVENT.HARD_CEILING,
    generation,
    at: Date.now(),
    evidenceSource: 'ceiling',
  });
  if (!result?.changed) {
    session._resumeEvidenceSource = priorEvidenceSource;
    return;
  }
  session._resumeCeilingFired = true;
  session._resumeAttemptFailed = false;
  // The ceiling marks an UNVERIFIED screen READY without ever answering it. Record a stuck-screen
  // stamp so the lane's EM is told (screen_kind 'ceiling_unverified'), unless a stamp for this generation
  // already exists — a real blocking screen the revert raised, which is the same episode. `at` is the
  // same anchor the ceiling armed with, so the notice ages from the attempt's own start.
  const prevStamp = session._blockedScreenSince;
  if (!prevStamp || Number(prevStamp.generation) !== Number(generation)) {
    session._blockedScreenSince = {
      generation: Number(generation),
      fingerprint: `ceiling:${Number(generation)}`,
      at: _resumeCeilingAnchor(session),
      screen_kind: 'ceiling_unverified',
      excerpt: '',
      title: null,
    };
  }
  wsOutbound.recordSessionDiagnostic(session.id, 'resume-ceiling-admitted', {
    generation,
    ceilingMs: S.RESUME_HARD_CEILING_MS,
  });
}

function _maybePromoteResumeInputReadyFromRawSurface(session, at, source) {
  if (!_resumeLifecycleActive(session)) return null;
  if (S.resumePolicyForAttempt(session._resumeAttemptState).inputChannel === 'prompt-navigation') {
    return { inputReady: false, reason: 'dialog-blocked', holdInput: true };
  }
  const generation = session._launchPlanGeneration;
  if (!S.INPUT_READINESS_ENABLED) {
    return S._resumeLifecycleCoordinator.dispatch(session, {
      type: S.RESUME_EVENT.INPUT_READY,
      generation,
      at,
      evidence: { source: `${source}-readiness-disabled` },
    });
  }
  const decision = S.inputReadinessDecision({
    phase: 'streaming',
    liveComposerSeenAt: null,
    dialogKind: null,
  });
  if (!decision.inputReady) return decision;
  session._resumeEvidenceSource = decision.reason === 'live-composer' ? 'natural' : 'optimistic';
  return S._resumeLifecycleCoordinator.dispatch(session, {
    type: S.RESUME_EVENT.INPUT_READY,
    generation,
    at,
    evidence: { source },
    evidenceSource: session._resumeEvidenceSource,
  });
}
exports._isMemdaTurnCancelled = _isMemdaTurnCancelled;
exports._createMemdaCancelledError = _createMemdaCancelledError;
exports.broadcastUiPrefs = broadcastUiPrefs;
exports._codexArgsHaveExplicitCd = _codexArgsHaveExplicitCd;
exports._withCodexResumeCd = _withCodexResumeCd;
exports._ctmExpectedCodexResumeCwd = _ctmExpectedCodexResumeCwd;
exports._recordCodexResumeCwdMismatch = _recordCodexResumeCwdMismatch;
exports._releaseResumeStormBudgetIfHeld = _releaseResumeStormBudgetIfHeld;
exports._notifyResumeStormQueueState = _notifyResumeStormQueueState;
exports._promotePendingResumeStormAdmission = _promotePendingResumeStormAdmission;
exports._resumeLoadingAgentEnabled = _resumeLoadingAgentEnabled;
exports._resumeLoadingMaxMs = _resumeLoadingMaxMs;
exports._resumeLifecycleActive = _resumeLifecycleActive;
exports._resumeLifecycleWireState = _resumeLifecycleWireState;
exports._noteInputEchoSequence = _noteInputEchoSequence;
exports._randomTypingInteractionId = _randomTypingInteractionId;
exports._sampleCodexTypingInteraction = _sampleCodexTypingInteraction;
exports._isPrintableTypingInput = _isPrintableTypingInput;
exports._noteFirstPtyOutputForTyping = _noteFirstPtyOutputForTyping;
exports._writeInputWithEchoTracking = _writeInputWithEchoTracking;
exports._onHostInputAck = _onHostInputAck;
exports._mainSpansForWindow = _mainSpansForWindow;
exports._recordInputEchoFromFrame = _recordInputEchoFromFrame;
exports._clearLegacyResumeTimers = _clearLegacyResumeTimers;
exports._persistResumeWakePhases = _persistResumeWakePhases;
exports._resumeViewportFrozenMs = _resumeViewportFrozenMs;
exports._resumeWireProgressFields = _resumeWireProgressFields;
exports._publishResumeLifecycle = _publishResumeLifecycle;
exports._publishInputReadyEdge = _publishInputReadyEdge;
exports._resumeLifecycleFailureCopy = _resumeLifecycleFailureCopy;
exports._resumeLifecycleFailureWireCode = _resumeLifecycleFailureWireCode;
exports._terminateResumeLifecycle = _terminateResumeLifecycle;
exports._armResumeHardCeiling = _armResumeHardCeiling;
exports._fireResumeHardCeiling = _fireResumeHardCeiling;
exports._maybePromoteResumeInputReadyFromRawSurface = _maybePromoteResumeInputReadyFromRawSurface;
