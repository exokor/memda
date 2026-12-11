const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const runCtm = require('./06-run-ctm');
const remoteTerminal = require('./13-remote-terminal');
const markServer = require('./19-mark-server');
const startDeferred = require('./54-start-deferred');
const providerWaiting = require('./29-provider-waiting');
const inputReadiness = require('../../lib/input-readiness');
const ACTIVATION_DRAIN_SETTLE_MIN_MS = 800;
const ACTIVATION_DRAIN_SETTLE_MAX_MS = 60000;
const ACTIVATION_DRAIN_SETTLE_QUIET_MS = 1500;
const MEMDA_THREAD_ID_RE = /^(chat|review|job|slack)-[A-Za-z0-9:._-]+$/;


function _maybePruneSubmissionText() {
  const now = Date.now();
  if (now - S._lastSubmissionTextPruneAt < S.CTM_SUBMISSION_TEXT_PRUNE_INTERVAL_MS) return;
  S._lastSubmissionTextPruneAt = now;
  try {
    S.remoteRelayStore.pruneSubmissionText(S.dbModule.getDb(), { nowMs: now });
  } catch (err) {
    S.errorSink.report('queue-autosend:prune-submission-text', err);
  }
}

function _queuePendingRemoteSubmission(sessionId, entry) {
  if (!sessionId || !entry || !entry.text) return;
  const list = S._pendingRemoteSubmissionsBySession.get(sessionId) || [];
  const id = String(entry.messageId || '').trim();
  // Dedup by message id so a phone retry of the same activate doesn't double-queue.
  if (id && list.some((e) => String(e.messageId || '') === id)) return;
  list.push(entry);
  S._pendingRemoteSubmissionsBySession.set(sessionId, list);
}

// Drain any phone messages queued while a session was deferred. Called from the
// single place a deferred session goes live (_startDeferredRestoreSession's success
// tail) so it covers every revive trigger — explicit phone activate, the restore
// backoff retry, or even a desktop tab-open that happened to win the race.
async function _drainPendingRemoteSubmissions(sessionId) {
  const pending = S._pendingRemoteSubmissionsBySession.get(sessionId);
  if (!pending || !pending.length) return;
  S._pendingRemoteSubmissionsBySession.delete(sessionId);
  // Wait for the freshly-revived agent to boot its resume transcript and quiet down
  // before typing — a generous settle so even a large session delivers reliably.
  await remoteTerminal._waitForTerminalRenderSettle(S.sessions.get(sessionId), {
    minMs: ACTIVATION_DRAIN_SETTLE_MIN_MS,
    maxMs: ACTIVATION_DRAIN_SETTLE_MAX_MS,
    quietMs: ACTIVATION_DRAIN_SETTLE_QUIET_MS,
  });
  if (!remoteTerminal._isLiveTerminalSession(S.sessions.get(sessionId))) {
    for (const entry of pending) {
      if (entry.messageId) {
        remoteTerminal._storeRemoteSubmissionStatus(sessionId, entry.messageId, 'failed', {
          reason: 'activation_failed',
          message: 'CTM could not bring the session live to deliver this reply.',
          source: 'remote-activate',
        });
      }
    }
    return;
  }
  for (const entry of pending) {
    try {
      await S.remoteSessionsApi._sendRemoteTerminalSubmission({ ctmAuth: entry.authCtx || {} }, sessionId, entry.text, {
        messageId: entry.messageId,
        deviceId: entry.deviceId,
        messageType: entry.messageType || 'session.send_message',
        body: entry.body || {},
        message: entry.message || { id: entry.messageId, type: entry.messageType || 'session.send_message' },
      });
    } catch (err) {
      if (entry.messageId) {
        remoteTerminal._storeRemoteSubmissionStatus(sessionId, entry.messageId, 'failed', {
          reason: 'activation_delivery_error',
          message: err && err.message ? err.message : 'CTM failed to deliver this reply after activation.',
          source: 'remote-activate',
        });
      }
    }
  }
}

// Revive a deferred placeholder session on behalf of the phone. Optionally carries a
// `pending_text` to queue + deliver once live (auto-activate-on-send). Reuses
// _startDeferredRestoreSession so the existing tab is revived in place (same id) — the
// phone keeps its open detail view and subscription instead of getting a fresh tab.
async function _activateDeferredSession(req, sessionId, body = {}, message = {}) {
  const session = S.sessions.get(sessionId);
  if (!session) {
    return { ok: false, error: 'session_not_found', message: 'That session is no longer on the Mac.' };
  }
  const rawPending = body.pending_text != null ? body.pending_text : body.pendingText;
  const pendingText = (typeof rawPending === 'string' && rawPending.trim()) ? rawPending : '';
  const pendingMessageId = String(body.pending_message_id || body.pendingMessageId || '').trim();
  const deviceId = String(message.device_id || req?.ctmAuth?.deviceId || '').trim();
  const authCtx = req?.ctmAuth || {};
  const queueCarriedInput = async (messageText) => {
    const row = await remoteTerminal._createRemoteSubmissionRecord(sessionId, pendingText, {
      messageId: pendingMessageId, deviceId, messageType: 'session.send_message',
      status: 'queued', reason: 'queued_for_activation', messageText, source: 'remote-activate',
    });
    if (!row || row.message_id !== pendingMessageId || row.session_id !== sessionId
      || row.message_type !== 'session.send_message'
      || row.text_hash !== S.remoteRelayStore.submissionTextHash(pendingText)) {
      throw Object.assign(new Error('activation submission unavailable'), { code: 'activation_submission_unavailable' });
    }
    _queuePendingRemoteSubmission(sessionId, {
      text: pendingText, messageId: pendingMessageId, deviceId, authCtx,
      messageType: 'session.send_message', body,
      message: { id: pendingMessageId, type: 'session.send_message', device_id: deviceId },
    });
  };

  if (remoteTerminal._isLiveTerminalSession(session)) {
    if (pendingText) {
      await queueCarriedInput('CTM is delivering this reply to the live session.');
      setTimeout(() => {
        _drainPendingRemoteSubmissions(sessionId).catch((error) => {
          console.warn(`[remote-activate] pending-submission drain failed for ${sessionId}: ${error?.message || error}`);
        });
      }, 0);
      return { ok: true, status: 'already_live', queued: true, submission_id: pendingMessageId };
    }
    return { ok: true, status: 'already_live' };
  }

  if (!session._restoreDeferred) {
    return { ok: false, error: 'session_not_live', restore_deferred: false, message: 'This session has no saved terminal to revive.' };
  }

  if (pendingText) await queueCarriedInput('CTM is activating the session and will send this reply once it is live.');
  setTimeout(() => {
    _kickDeferredActivation(sessionId).catch((error) => {
      console.warn(`[remote-activate] deferred activation kick failed for ${sessionId}: ${error?.message || error}`);
    });
  }, 0);
  return { ok: true, status: 'activating', live: false, queued: !!pendingText,
    ...(pendingText ? { submission_id: pendingMessageId } : {}) };
}

// Background activation kick: revive the deferred session off the request path. On success
// _startDeferredRestoreSession's tail drains any queued submissions; on a hard failure (no
// backoff retry pending) we surface it so the phone isn't left waiting on a silent queue.
async function _kickDeferredActivation(sessionId) {
  const session = S.sessions.get(sessionId);
  if (!session || !session._restoreDeferred) return;
  try {
    await startDeferred._startDeferredRestoreSession(session, { source: 'remote-activate', clientKind: 'api' });
  } catch {
    /* fall through to the not-live handling below */
  }
  if (remoteTerminal._isLiveTerminalSession(S.sessions.get(sessionId))) return; // success tail handles the drain
  // Not live. If a backoff retry timer is pending it will revive later and drain then; mark the
  // queued submissions as still-working so the phone shows progress rather than a stuck spinner.
  const pending = S._pendingRemoteSubmissionsBySession.get(sessionId);
  if (pending) {
    for (const entry of pending) {
      if (entry.messageId) {
        remoteTerminal._storeRemoteSubmissionStatus(sessionId, entry.messageId, 'observing', {
          reason: 'activation_pending',
          message: 'CTM is still bringing this session live and will send your reply once it is ready.',
          source: 'remote-activate',
        });
      }
    }
  }
}

function _runtimeAdapterForSession(session) {
  if (!session) return 'unknown';
  if (session.type === 'memda') return 'memda';
  const agent = _remoteTerminalAgentType(session);
  if (/claude/i.test(agent)) return 'claude';
  if (/opencode/i.test(agent)) return 'opencode';
  if (/codex/i.test(agent)) return 'codex';
  if (/gemini/i.test(agent)) return 'gemini';
  if (/cursor/i.test(agent)) return 'cursor';
  if (/shell/i.test(agent)) return 'shell';
  return 'unknown';
}

function _recordRuntimeSessionLifecycle(subject, phase, options = {}) {
  const source = subject && typeof subject === 'object' ? subject : {};
  const ctmSessionId = String(source.id || source.session_id || subject || '').trim();
  if (!ctmSessionId) return null;
  const activeSession = S.sessions.get(ctmSessionId);
  const runtimeSubject = activeSession || source;
  const adapter = String(options.adapter || _runtimeAdapterForSession(runtimeSubject)).toLowerCase();
  if (!S.AGENT_WEB_LIFECYCLE_ADAPTERS.has(adapter)) return null;
  const lifecycleEpoch = Math.max(0, Number(
    options.epoch
      || runtimeSubject._agentWebLifecycleEpoch
      || runtimeSubject._restoreStartedAt
      || runtimeSubject._restoreDeferredAt
      || S._serverStartedAt
  ) || Date.now());
  if (phase === 'restoring' && runtimeSubject && typeof runtimeSubject === 'object') {
    runtimeSubject._agentWebLifecycleEpoch = lifecycleEpoch;
  }
  try {
    return S.runtimeSession.recordRuntimeSessionLifecycle(S.dbModule, {
      ctmSessionId,
      agentSessionId: _runtimeAgentSessionIdForSession(runtimeSubject),
      adapter,
      phase,
      epoch: lifecycleEpoch,
      timestamp: options.timestamp,
      reason: options.reason,
      detail: options.detail,
      retryable: options.retryable,
    });
  } catch (error) {
    wsOutbound.recordSessionDiagnostic(ctmSessionId, 'runtime-session-lifecycle-record-error', {
      phase: String(phase || ''),
      error: String(error?.message || error || '').slice(0, 240),
    });
    return null;
  }
}

function _runtimeAgentSessionIdForSession(session) {
  return String((session && (session.agentSessionId || session.chatSessionId || session.codexThreadId || session.id)) || '').trim();
}

function _runtimeInputBaseForSession(sessionId, session, input = {}) {
  const message = input.message || {};
  const messageId = String(input.messageId || input.message_id || message.id || '').trim();
  return {
    inputId: input.inputId || input.input_id || (messageId ? `remote:${messageId}` : ''),
    ctmSessionId: sessionId,
    agentSessionId: input.agentSessionId || input.agent_session_id || _runtimeAgentSessionIdForSession(session),
    adapter: input.adapter || _runtimeAdapterForSession(session),
    mode: input.mode || 'mailbox',
    source: input.source || 'runtime',
    text: input.text || '',
    attachments: Array.isArray(input.attachments) ? input.attachments : [],
    messageId,
    deviceId: input.deviceId || input.device_id || message.device_id || '',
    action: input.action || message.type || '',
    metadata: {
      messageType: input.messageType || input.message_type || message.type || '',
      ...(input.metadata || {}),
    },
    appendUserInputEvent: input.appendUserInputEvent !== false,
    result: input.result || '',
    resultReason: input.resultReason || input.result_reason || '',
  };
}

function _recordRuntimeInputAcceptedForSession(sessionId, session, input = {}) {
  const base = _runtimeInputBaseForSession(sessionId, session, input);
  if (!base.inputId && !base.text && !base.attachments.length) return null;
  try {
    return S.recordRuntimeTransition(
      S.runtimeInputs.recordRuntimeInputAccepted(S.dbModule, base),
      'input-accepted',
    );
  } catch (err) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'runtime-input-accepted-record-error', {
      action: base.action || '',
      messageId: base.messageId || '',
      error: err && err.message ? err.message : String(err || ''),
    });
    return null;
  }
}

function _recordRuntimeInputResultForSession(sessionId, session, input = {}, result = 'delivered', reason = '') {
  const base = _runtimeInputBaseForSession(sessionId, session, input);
  if (!base.inputId) return null;
  try {
    return S.runtimeInputs.recordRuntimeInputResult(S.dbModule, {
      ...base,
      result,
      resultReason: reason || input.resultReason || input.result_reason || '',
    });
  } catch (err) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'runtime-input-result-record-error', {
      action: base.action || '',
      messageId: base.messageId || '',
      result,
      error: err && err.message ? err.message : String(err || ''),
    });
    return null;
  }
}

function _completeAgentWebInputConfirmation(evt, match) {
  if (!match) return null;
  const session = S.sessions.get(evt.ctmSessionId);
  // Strip whichever lane namespace prefixed this input_id (`web:`/`memda:`), not just
  // the 4-char `web:` prefix — a memda-lane match handed the raw `memda:<id>` through the
  // old fixed-offset slice(4) untouched (`alle:<id>`).
  const clientMessageId = String(match.inputId).replace(/^(web|memda):/, '');
  const canonicalRootId = /^remote-v2:[a-f0-9]{64}$/u.test(clientMessageId);
  const originalScope = canonicalRootId ? S._remoteCommandRuntime.captureRootPromptCoordinator() : null;
  const rootLifetime = canonicalRootId
    ? S.rootPromptFlow.takeReadOnlyLifetime(evt.ctmSessionId, clientMessageId) : null;
  const originalRootConfirmationCurrent = () => !canonicalRootId || (
    originalScope?.isCurrent() === true
    && !!rootLifetime
    && S.rootDeliveryRuntime.isRootDeliveryJobLifetimeCurrent(rootLifetime, evt.ctmSessionId, clientMessageId)
    && rootLifetime.databaseHandle === originalScope.databaseHandle
    && rootLifetime.instanceId === originalScope.instanceId
    && rootLifetime.session === session
    && S.sessions.get(evt.ctmSessionId) === session
  );
  if (canonicalRootId && !originalRootConfirmationCurrent()) return null;
  S.runtimeInputPhaseCache.rememberDurableInputPhase(session, match.inputId, 'confirmed', {
    text: match.text || evt.text || evt.data?.text || '', clientMessageId,
  });
  if (originalRootConfirmationCurrent()) {
    _recordRuntimeInputResultForSession(evt.ctmSessionId, session, {
      inputId: match.inputId, source: 'composer', action: 'agent-web-confirm',
      messageId: evt.id || evt.eventId || evt.uuid || '',
      metadata: { clientMessageId }, appendUserInputEvent: false,
    }, 'confirmed', 'provider_transcript_match');
  }
  if (canonicalRootId) {
    if (originalRootConfirmationCurrent()) {
      Promise.resolve(remoteTerminal._storeRemoteSubmissionStatus(evt.ctmSessionId, clientMessageId, 'sent', {
        reason: 'provider_transcript_match', source: 'web', evidenceSource: 'transcript',
      }, rootLifetime)).catch(() => {
        if (originalRootConfirmationCurrent()) wsOutbound.recordSessionDiagnostic(evt.ctmSessionId,
          'root-prompt-confirmation-status-error', { phase: 'status_write', code: 'status_write_failed' });
      });
    }
    return null;
  }
  return S.agentSessionKernel.recordCanonicalEvent(S.dbModule, evt.ctmSessionId, {
    id: `input:${clientMessageId}:confirmed`, type: 'input.confirmed', role: 'event',
    data: { clientMessageId, messageId: evt.id || evt.eventId || evt.uuid || '' },
  }, { adapter: _runtimeAdapterForSession(session), agentSessionId: evt.agentSessionId || evt.sessionId || '' });
}

// id-based fallback alongside the existing text fast path. The client-minted id
// (`umsg-<uuid4>`) is only present on a stream event when the provider echo actually
// carries it — as of this WP, neither the Claude nor the Codex JSONL 'user' echo threads
// the composer's clientMessageId through (Claude stamps its own entry.uuid; Codex has no
// uuid field at all on the user-role structured message) — see
// lib/session-stream.js:930-973 and :1209-1233. The candidate field names below are kept
// broad and forward-compatible (matches memda-runtime-turn-identity.js's own id probing
// order) so this activates the moment any provider/lane starts threading the id through,
// without another server.js change; today it is expected to stay empty and the text fast
// path (phase cache) carries confirmation, same as before this WP.
function _agentWebStreamEventMessageUuid(evt) {
  return String(
    evt.messageUuid || evt.message_uuid || evt.uuid
    || evt.data?.uuid || evt.data?.messageUuid || evt.data?.clientMessageId || '',
  ).trim();
}

function _confirmAgentWebInputFromStreamEvent(evt) {
  if (!evt || evt.type !== 'user' || !evt.ctmSessionId) return null;
  // Only a human row confirms a composer input — a context note (subagent
  // hand-back, task notification, local-command echo, …) is not something the user typed.
  if (evt.data && evt.data.kind && evt.data.kind !== 'user_prompt') return null;
  const text = String(evt.text ?? evt.data?.text ?? '').trim();
  if (!text) return null;
  const match = S.runtimeInputPhaseCache.findDeliveredInputByText(S.sessions.get(evt.ctmSessionId), text);
  if (match) return _completeAgentWebInputConfirmation(evt, match);
  if (!S.CTM_CONV_TAIL_TRUTH) {
    return runCtm._runReadPoolOp('findRuntimeInputEnvelope', {
      dbPath: S.dbModule.getDbPath(), sessionId: evt.ctmSessionId, text, result: 'delivered',
    }, { timeoutMs: 500 }).then((result) => (
      result?.envelope ? _completeAgentWebInputConfirmation(evt, result.envelope) : null
    )).catch((error) => {
      console.warn(`[runtime-input] off-thread confirmation lookup unavailable for ${String(evt.ctmSessionId).slice(0, 8)}: ${error.message}`);
      return null;
    });
  }
  const messageUuid = _agentWebStreamEventMessageUuid(evt);
  if (!messageUuid) return null;
  return runCtm._runReadPoolOp('findRuntimeInputEnvelope', {
    dbPath: S.dbModule.getDbPath(), sessionId: evt.ctmSessionId, clientMessageId: messageUuid, result: 'delivered',
  }, { timeoutMs: 500 }).then((result) => (
    result?.envelope ? _completeAgentWebInputConfirmation(evt, result.envelope) : null
  )).catch((error) => {
    const message = error && error.message ? error.message : String(error || '');
    if (/no such (column|table)/i.test(message)) {
      S.errorSink.report('runtime-input:confirm-lookup', error, { sessionId: evt.ctmSessionId });
    }
    console.warn(`[runtime-input] off-thread confirmation lookup unavailable for ${String(evt.ctmSessionId).slice(0, 8)}: ${message}`);
    return null;
  });
}

function _runtimeInputFailureResultForError(errorCode) {
  return new Set(['session_busy', 'session_input_in_flight', 'memda_busy']).has(String(errorCode || ''))
    ? 'deferred'
    : 'rejected';
}

function _isDefaultMemdaChatSessionId(sessionId) {
  const id = String(sessionId || '').trim().toLowerCase();
  return id === 'default' || id === 'memda-default' || id === 'memda-default-chat';
}

function _isMemdaChatThreadId(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return false;
  if (_isDefaultMemdaChatSessionId(id)) return true;
  return MEMDA_THREAD_ID_RE.test(id);
}

async function _sendRemoteMemdaThreadMessage(threadId, text, body = {}) {
  if (!String(text || '').trim()) return { ok: false, error: 'message_required' };
  // The default aliases are one thread in Memda's brain; normalize so the
  // aliases and `default` cannot fork into two histories.
  const targetThreadId = _isDefaultMemdaChatSessionId(threadId) ? 'default' : String(threadId || '').trim();
  const attachments = Array.isArray(body.attachments) ? body.attachments : [];
  const explicitModel = body.model_id || body.model || '';
  const explicitProvider = body.model_provider || body.provider || '';
  const upstream = await S.memdaClient.requestJson('/api/memda/chat', {
    method: 'POST',
    body: {
      message: text,
      session_id: targetThreadId,
      channel: 'ctm',
      attachments: attachments.length ? attachments : undefined,
      model: explicitModel || undefined,
      provider: explicitProvider || undefined,
      // Forward a caller-supplied chip pin; the default chat lane has no
      // CTM session row to read one from.
      model_registry_id: body.model_registry_id || body.modelRegistryId || undefined,
      model_provider_id: body.model_provider_id || body.modelProviderId || undefined,
      modelPinned: body.modelPinned === true || body.model_pinned === true || !!explicitModel,
      allowProviderFallback: explicitModel ? false : body.allowProviderFallback === true,
    },
  });
  if (upstream.status >= 400) {
    return {
      ok: false,
      error: upstream.json?.error || upstream.json?.message || `memda_chat_failed_${upstream.status}`,
      status: upstream.status,
      providerError: upstream.json?.providerError || null,
    };
  }
  return {
    ok: true,
    delivered: true,
    session_id: targetThreadId,
    reply: upstream.json?.data?.reply || '',
  };
}

function _remoteTerminalAgentType(session) {
  if (!session || session.type === 'memda' || session.transport === 'acp') return '';
  return S.normalizeAgentType(session.agentType || session._providerId || '') ||
    S.detectAgentType(session.cmd || '') ||
    completeRestore._providerIdFromCmd(session.cmd || '') ||
    'shell';
}

function _remoteTerminalRequiresReadyPrompt(session) {
  return new Set(['claude', 'claude-code', 'codex', 'opencode', 'gemini', 'gemini-cli', 'cursor']).has(_remoteTerminalAgentType(session));
}

// Ownership-only. Busy is never a refusal: Claude Code, Codex, and the other
// TUIs queue mid-turn input themselves, so a status-bus or busy-stamp reading
// carries no ownership information and must not veto delivery.
// The only verdicts this function returns are about WHO owns
// the terminal right now — not live, mid-delivery, still restoring, or
// waiting on the user to answer an approval/choice.
function _remoteTerminalSubmissionBlocker(sessionId, session, now = Date.now(), options = {}) {
  // The lead-model switch relaunch parks the session and TERMs the old CLI generation
  // (lib/lead-model-switch/parts/02-create-lead.js:640, `<park reason:'model'>`). A prompt
  // typed into that window lands in the dying PTY: no turn starts, no model request leaves
  // CTM, and the reply still said `accepted` -- the prompt was lost silently. Refuse it here,
  // on the ONE seam the HTTP `submit-prompt` and the WS/terminal submit both reach.
  //
  // The settle signal is the switch's OWN request record -- the same store
  // `GET /api/sessions/:id/lead-model/request` serves -- never a second flag:
  // `awaiting_turn`/`applied` mean the target is armed (or the switch settled) and
  // `failed`/`cancelled` are terminal, so only an in-flight record blocks. This check
  // precedes the liveness read on purpose: while the switch has the session parked
  // `_isLiveTerminalSession` is false, and `session_not_live` is a not-retryable verdict,
  // which would turn the switch window into a lost prompt anyway.
  // Read defensively: the switch service is created by a later init shard, and the composed
  // logical source that tests slice this function out of does not carry the server state object.
  let leadSwitch = null;
  try { leadSwitch = S.leadModelSwitch; } catch { leadSwitch = null; }
  const leadSwitchRequest = leadSwitch && typeof leadSwitch.get === 'function'
    ? leadSwitch.get(sessionId) : null;
  const leadSwitchState = leadSwitchRequest && typeof leadSwitchRequest.state === 'string'
    ? leadSwitchRequest.state : '';
  if (leadSwitchState && leadSwitchState !== 'awaiting_turn' && leadSwitchState !== 'applied'
      && leadSwitchState !== 'failed' && leadSwitchState !== 'cancelled') {
    // Time-bound the gate: a record that never settles (a wedged relaunch) must not block
    // this session's prompts forever. Past the bound the prompt is admitted, and the stale
    // in-flight request is named once -- the session's short id only, no request ids.
    const requestedAt = Number(leadSwitchRequest.requested_at);
    const leadSwitchStaleMs = 120_000;
    if (Number.isFinite(requestedAt) && now - requestedAt > leadSwitchStaleMs) {
      console.error(`[lead-model-switch] admitting prompt for ${String(sessionId || '').slice(0, 8)}: in-flight request still '${leadSwitchState}' after ${Math.round((now - requestedAt) / 1000)}s`);
    } else {
      return {
        ok: false,
        error: 'lead_model_switching',
        reason: 'lead_model_switching',
        retryable: true,
        message: 'This session is switching its lead model. CTM will send this once the switch settles.',
      };
    }
  }
  if (!remoteTerminal._isLiveTerminalSession(session)) {
    return {
      ok: false,
      error: 'session_not_live',
      message: 'This session is not accepting terminal input.',
    };
  }
  if (session._remoteTerminalSubmissionInFlight) {
    return {
      ok: false,
      error: 'session_input_in_flight',
      retryable: true,
      message: 'Another prompt is already being delivered to this session.',
    };
  }
  // A SCREEN input answers a menu the
  // owner just read, so it is admitted under the SAME ownership verdicts above — the lead-model
  // switch, liveness and the in-flight marker — and refused by none of them more strictly. It is
  // deliberately NOT subjected to the composer-ready gate below: the composer is empty by definition
  // while a dialog is up, and gating on it is exactly what this envelope is exempt from. Callers
  // opt in with `{ screenInput: true }` (lib/api/remote-screen-input.js); the
  // default is byte-identical to before, which is what the bare-vm slices of this body rely on.
  if (options.screenInput === true) return null;
  const resumePolicy = S.resumePolicyForAttempt(session._resumeAttemptState);
  if (S.INPUT_READY_GATE_ENABLED && resumePolicy.inputChannel !== 'composer') {
    return {
      ok: false,
      error: 'session_resume_not_ready',
      retryable: true,
      reason: `resume-${resumePolicy.inputChannel}`,
      message: 'This session is still restoring, so CTM did not type into it yet.',
    };
  }
  if (!_remoteTerminalRequiresReadyPrompt(session)) return null;

  // A LATCHED blocking wait is
  // always the truer answer than "the agent is still starting", so it is decided BEFORE the
  // provider-launch clause below. Before this reorder the truthful `session_waiting_for_approval`
  // was UNREACHABLE while the launch clause was armed (a codex session sitting
  // on its "Hooks need review" startup menu refused the phone with `provider_not_ready` forever,
  // because a composer can never be drawn while the menu is up). The notice/approval bodies below
  // are unchanged except for an explicit `retryable: false`.
  const waiting = completeRestore._isServerWaitingForInput(sessionId, session, now);
  const waitingReason = markServer._standupWaitingReason(sessionId, session);
  // A LATCHED wait outranks "still starting" only while the screen still
  // shows the prompt it latched on. A latch can outlive its widget -- the incident's own session had
  // `_waitingForInputReason: choice` set from an earlier frame while codex had moved on -- and then the
  // non-retryable refusal below would tell the owner to answer a prompt that is not there, with no
  // re-drive. On a PENDING LAUNCH the live tail is asked first (`_providerBlockingPromptNow`, the same
  // read the launch clause uses): no prompt on the tail means the latch is stale, so the submission
  // falls through to the launch clause and keeps base retryability (`provider_not_ready`). Outside a
  // pending launch nothing here changes: the latch is the only evidence CTM has and base behaviour holds.
  const latchedBlockingWait = waiting && markServer._standupIsBlockingWaitingReason(waitingReason);
  const staleLatchedWait = latchedBlockingWait
    && providerWaiting._providerLaunchPendingGeneration(session) > 0
    && !(typeof providerWaiting._providerBlockingPromptNow === 'function'
      && providerWaiting._providerBlockingPromptNow(session));
  if (latchedBlockingWait && !staleLatchedWait) {
    // The Claude Code
    // auto-mode notice is its own blocking wait, not an approval — CTM answers it automatically, so
    // the refusal must say so instead of telling the user to answer an approval that is not there.
    if (String(waitingReason || '').toLowerCase() === 'notice') {
      return {
        ok: false,
        error: 'session_waiting_on_notice',
        reason: waitingReason,
        retryable: false, // A latched blocking wait is never auto-resendable — the owner must act
        message: "The session is showing Claude Code's auto-mode notice; CTM continues it automatically — retry in a moment.",
      };
    }
    return {
      ok: false,
      error: 'session_waiting_for_approval',
      reason: waitingReason,
      retryable: false, // Same symmetry as the gate's own blocking-prompt refusal below
      message: 'This session is waiting for an approval or choice. Respond to that prompt before sending a new message.',
    };
  }

  // An agent TUI that has not drawn its
  // composer yet must not be typed into. The whole window is the nested `providerLaunchRefusal` step
  // below (it is a nested declaration ON PURPOSE -- the shipped sandboxes that slice
  // this body out, tests/provider-ready-gate.test.js and tests/submission-blocker-truth.01.test.js,
  // carry no module scope, and a module-level helper would be undefined in them). `provider_not_ready`
  // is in CTM_QUEUE_AUTOSEND_ALLOWED_REASONS and root-prompt-flow's PREFLIGHT_RETRYABLE, so the
  // existing re-drive loops retry it once the ready transition fires. A plain shell (and any
  // non-ready-prompt agent) returned above and is never blocked. A LATCHED blocking
  // wait was decided BEFORE this clause -- it is always the truer answer than "still starting".
  //
  // The gate covers exactly ONE window: between CTM spawning (or respawning) an agent process and that
  // process first drawing its composer. It is keyed on the LAUNCH (`_providerLaunchPendingGeneration`,
  // stamped at the committed-PTY spawn boundary, server/parts/30-wait-state.js) and not on "has no
  // ready-composer fact": that fact is in-memory, so a PTY that survived a CTM restart (session-host
  // reattach) or was adopted comes back idle, prints nothing new, can never earn it again, and would be
  // refused every submission -- a process CTM did not launch -- until the 30-minute autosend max age.
  // With `CTM_PROVIDER_READY_GATE=0` it is skipped
  // entirely (pre-change behavior).
  //
  // The launch is armed, but before refusing, ask the provider the question ONE MORE
  // TIME -- against the session's CURRENT live PTY tail (`_providerComposerDrawnNow`, the sibling of the
  // idle-settle producer, server/parts/29-provider-waiting.js). The gate and its producer must agree on
  // the answer, and only the producer's 5 s settle pass used to run: a TUI that painted its composer in
  // the first half-second was refused for the whole window with its chrome already on screen
  // (mobile-devtunnel-origin.spec.js:581/:644 -- submissions land 2-5 s in). If the tail is drawn the
  // fact is stamped by the SAME `_markProviderComposerReady`, this call returns true, and the submission
  // is admitted here and now; otherwise the refusal stands.
  //
  // A codex hooks / trust / update menu REPLACES the composer, so
  // `_providerComposerDrawnNow` is false for as long as the menu is up. The blocking-prompt read is on
  // the same live PTY tail (the sibling of the composer read), and a hit is the truthful,
  // non-retryable answer (retry:'user' on the phone).
  //
  // Returns the refusal object, or null when the clause does not apply (nothing was written to the PTY
  // for either refusal, so re-running the same submission later is always safe).
  function providerLaunchRefusal() {
    if (!(inputReadiness.providerReadyGateEnabled()
        && providerWaiting._providerLaunchPendingGeneration(session) > 0
        && !session._resumeLiveComposerSeenAt
        && !providerWaiting._providerComposerDrawnNow(session))) {
      return null;
    }
    const blocking = typeof providerWaiting._providerBlockingPromptNow === 'function'
      ? providerWaiting._providerBlockingPromptNow(session) : null;
    if (blocking) {
      // Ask the ONE writer of `_waitingForInput` to latch this wait too — fire-and-forget, and
      // the gate itself NEVER writes the field (single-writer invariant). Errors are reported.
      _requestBlockingPromptWaitReconcile(sessionId, session);
      return {
        ok: false,
        error: 'session_waiting_for_approval',
        reason: blocking.reason,
        retryable: false,
        message: blocking.message,
      };
    }
    return {
      ok: false,
      error: 'provider_not_ready',
      reason: 'provider_not_ready',
      retryable: true,
      message: 'The agent is still starting; CTM will send this when its prompt is ready.',
    };
  }
  const launchRefusal = providerLaunchRefusal();
  if (launchRefusal) return launchRefusal;

  if (waiting) return null;

  // Claude Code mishandles a `/compact` (or any
  // other slash command) queued mid-turn -- a slash
  // command ALONE (never a plain-text prompt) must wait for the agent to go
  // idle rather than being typed into a busy composer. Do NOT re-read the raw
  // idle-notify rolling buffer here: `idleNotifyState.get(id).buf` is 3-4KB of
  // unstripped PTY bytes that can hold a stale "esc to interrupt" long after
  // the turn ended, and re-running the detector via `_providerActivelyGenerating`
  // has the side effect of re-stamping `session._lastActivelyGeneratingAt` on a
  // stale hit -- a false positive here would make the session read as Running
  // elsewhere too. `_sessionRecentlyGenerating` reads ONLY the already-maintained
  // timestamp (no detector call, no raw-buffer parsing, no side effects) within
  // the SAME hold window `_providerGenerationGateState` uses for the identical
  // "is it actively generating right now" question.
  const text = String(options.text || '');
  if (text.trimStart().startsWith('/') && _sessionRecentlyGenerating(session, now)) {
    return {
      ok: false,
      error: 'command_deferred_until_idle',
      reason: 'slash_command_mid_turn',
      retryable: true,
      message: 'The agent is mid-turn; CTM will send this command when it goes idle.',
    };
  }

  return null;
}

// When the submit gate recognizes a
// blocking prompt the wait state has not latched yet, it asks the ONE owner of `_waitingForInput`
// to evaluate the screen — it never writes the field itself. The write is a bonus, not a
// requirement: the gate answers truthfully whether or not the latch lands. Kept fire-and-forget (the
// caller is the synchronous submit path) and reported, so a failure is visible.
//
// The request rides `S._statusBindings.scheduleWaitEvaluation` (lib/session-status-runtime.js), the
// repo's sanctioned "re-evaluate this session" seam — NOT a direct `reconcileSessionWaitState(...)`
// call, which `bin/status-verdict-lint.js` (a re-evaluation is REQUESTED, never derived outside
// the ledger/spine) refuses from this file, and which would also reach server/parts/30-wait-state.js
// through 13-remote-terminal (a load cycle). The read is debounced (~1.2 s) and idempotent with the
// idle-settle pass, so a burst of phone re-sends asks at most once.
function _requestBlockingPromptWaitReconcile(sessionId, session) {
  const report = (error) => {
    try {
      wsOutbound.recordSessionDiagnostic(sessionId, 'submit-gate-wait-reconcile-error', {
        error: error && error.message ? error.message : String(error || ''),
      });
    } catch { /* expected: diagnostics never alter delivery */ }
  };
  try {
    const bindings = S._statusBindings;
    if (!session || !bindings || typeof bindings.scheduleWaitEvaluation !== 'function') return;
    bindings.scheduleWaitEvaluation(session, 'submit-gate-blocking-prompt');
  } catch (error) {
    report(error);
  }
}

// The synchronous "is this session actively
// generating right now" read for the slash-command deferral -- reads only the
// timestamp `_providerActivelyGenerating` already stamps as a side effect
// elsewhere (the viewport-based idle detector chokepoint), within the same
// hold window `_providerGenerationGateState` uses. No detector invocation, no
// raw-buffer parsing, no side effects of its own.
function _sessionRecentlyGenerating(session, now = Date.now()) {
  // Live gap (on a dev instance): `/compact` submitted
  // into an always-working fake Codex was typed instead of deferred.
  // `_lastActivelyGeneratingAt` is stamped only by viewport-read callers
  // (the idle-detect scan, the pre-submit read) -- for a session those
  // callers had not yet run against, it stays 0 even while the provider is
  // visibly busy. `_lastBusyStatusAt` is the live-PTY-bytes busy stamp
  // (refreshed ~every 5s while the provider prints its spinner) and is
  // fresh well before any viewport read fires. Take the MAX of the two
  // (never the suppressed-busy stamp, which exists for a different
  // purpose) so a fresh busy signal from either source defers a slash
  // command mid-turn.
  const generatingAt = Math.max(
    Number(session?._lastActivelyGeneratingAt || 0) || 0,
    Number(session?._lastBusyStatusAt || 0) || 0,
  );
  if (!generatingAt) return false;
  return (now - generatingAt) < markServer._providerRunningHoldMsForSession(session);
}
exports._maybePruneSubmissionText = _maybePruneSubmissionText;
exports._queuePendingRemoteSubmission = _queuePendingRemoteSubmission;
exports._drainPendingRemoteSubmissions = _drainPendingRemoteSubmissions;
exports._activateDeferredSession = _activateDeferredSession;
exports._kickDeferredActivation = _kickDeferredActivation;
exports._runtimeAdapterForSession = _runtimeAdapterForSession;
exports._recordRuntimeSessionLifecycle = _recordRuntimeSessionLifecycle;
exports._runtimeAgentSessionIdForSession = _runtimeAgentSessionIdForSession;
exports._runtimeInputBaseForSession = _runtimeInputBaseForSession;
exports._recordRuntimeInputAcceptedForSession = _recordRuntimeInputAcceptedForSession;
exports._recordRuntimeInputResultForSession = _recordRuntimeInputResultForSession;
exports._completeAgentWebInputConfirmation = _completeAgentWebInputConfirmation;
exports._agentWebStreamEventMessageUuid = _agentWebStreamEventMessageUuid;
exports._confirmAgentWebInputFromStreamEvent = _confirmAgentWebInputFromStreamEvent;
exports._runtimeInputFailureResultForError = _runtimeInputFailureResultForError;
exports._isDefaultMemdaChatSessionId = _isDefaultMemdaChatSessionId;
exports._isMemdaChatThreadId = _isMemdaChatThreadId;
exports._sendRemoteMemdaThreadMessage = _sendRemoteMemdaThreadMessage;
exports._remoteTerminalAgentType = _remoteTerminalAgentType;
exports._remoteTerminalRequiresReadyPrompt = _remoteTerminalRequiresReadyPrompt;
exports._remoteTerminalSubmissionBlocker = _remoteTerminalSubmissionBlocker;
exports._sessionRecentlyGenerating = _sessionRecentlyGenerating;
