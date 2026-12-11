const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const runCtm = require('./06-run-ctm');
const recordRuntime = require('./14-record-runtime');
const terminalTail = require('./28-terminal-tail');
const apiInstance = require('./48-api-instance');



async function _readStoredMemdaSubmissionDecision(sessionId, clientMessageId, text) {
  try {
    const result = await runCtm._runReadPoolOp('readRuntimeInputEnvelope', {
      dbPath: S.dbModule.getDbPath(), inputId: `memda:${clientMessageId}`,
    }, { timeoutMs: 1000 });
    return S.submissionAck.classifyDuplicateSubmission(
      result?.envelope || null,
      S.remoteRelayStore.submissionTextHash(text || ''),
    );
  } catch (error) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'memda-submission-dedup-read-error', {
      clientMessageId, error: error.message,
    });
    return { action: 'error', reason: 'dedup_unavailable' };
  }
}

function _sendStoredMemdaSubmissionDecision(ws, sessionId, clientMessageId, decision, source) {
  // The pure presentation lives in lib/submission-ack.js. This wrapper keeps the
  // effectful half only -- the durable-replay counter and the actual send -- and keys the
  // counter off the computed status, so an unreadable/unknown replay status cannot earn it.
  const response = S.submissionAck.memdaStoredSubmissionResponse(decision, source);
  if (response.status === 'sent') {
    wsOutbound.recordSessionDiagnostic(sessionId, 'memda-submission-durable-replay', {
      count: 1,
      source: String(source || ''),
    });
  }
  _sendMemdaSubmissionStatus(ws, sessionId, clientMessageId, response.status, response.details);
  return response.result;
}

async function handleMemdaMessage(ws, msg, internal = {}) {
  const session = S.sessions.get(msg.id);
  const clientMessageId = String(msg.clientMessageId || msg.client_message_id || '').trim();
  if (!session || session.type !== 'memda') {
    _sendMemdaSubmissionStatus(ws, msg.id, clientMessageId, 'failed', {
      reason: 'session_not_found',
      message: 'This Memda session is no longer available.',
    });
    return;
  }
  const received = await _receiveMemdaSubmissionEnvelope(session, msg);
  if (S.CTM_SUBMIT_JOURNAL_FIRST && clientMessageId && !received) {
    _sendMemdaSubmissionStatus(ws, session.id, clientMessageId, 'blocked', {
      reason: 'envelope_persist_failed',
      message: 'CTM could not durably receive this prompt. Your prompt remains available to retry.',
      retryable: true,
      source: msg.source || 'composer',
    });
    if (msg.source === 'queue') {
      throw S.deferQueueSend({
        code: 'envelope_persist_failed', reason: 'envelope_persist_failed',
        message: 'CTM is still securing the durable receipt for this queued prompt.',
        retryAfterMs: 25, maxAutoRetries: 8,
      });
    }
    return;
  }
  const ownerDecision = await apiInstance._sessionOwnerDecisionAsync(msg.id);
  if (!ownerDecision.ok) {
    if (apiInstance._ownerDecisionInvalidRequest(ownerDecision)) {
      await _rejectMemdaSubmission(received, ws, session, clientMessageId, 'blocked', 'session_id_required', {
        reason: 'session_id_required',
        message: 'A session id is required.',
        retryable: false,
      });
      return;
    }
    apiInstance._emitOwnerMismatchDiagnostic(ownerDecision);
  }
  let claimKey = '';
  let claimToken = null;
  if (S.CTM_SUBMIT_ACK_TRUTH && clientMessageId) {
    const source = msg.source || 'composer';
    const storedDecision = received?.storedDecision || await _readStoredMemdaSubmissionDecision(
      session.id, clientMessageId, msg.text,
    );
    if (storedDecision.action !== 'proceed') {
      return _sendStoredMemdaSubmissionDecision(
        ws, session.id, clientMessageId, storedDecision, source,
      );
    }
    claimKey = `${session.id}:${clientMessageId}`;
    const claim = S.memdaSubmissionInFlight.begin(
      claimKey, S.remoteRelayStore.submissionTextHash(msg.text || ''),
    );
    if (claim.conflict) {
      return _sendStoredMemdaSubmissionDecision(ws, session.id, clientMessageId, {
        action: 'conflict', reason: 'idempotency_conflict',
      }, source);
    }
    if (!claim.owner) {
      // Join the owner's admission checkpoint, then let the readiness outcome --
      // not the stored row alone -- decide whether this caller may re-enter admission.
      const readiness = await claim.ready;
      const storedReplayDecision = await _readStoredMemdaSubmissionDecision(
        session.id, clientMessageId, msg.text,
      );
      const replayDecision = S.submissionAck.classifyInFlightSubmissionDecision(storedReplayDecision, readiness);
      if (replayDecision.action !== 'proceed') {
        return _sendStoredMemdaSubmissionDecision(
          ws, session.id, clientMessageId, replayDecision, source,
        );
      }
      // The owner released the claim before its readiness checkpoint. Re-enter so
      // this retry can become the sole executor.
      return handleMemdaMessage(ws, msg, internal);
    }
    claimToken = claim.token;
  }
  try {
    return await S.withTranscriptMutation(session, 'send', () => (
      S.memdaTurnApi.handleMemdaMessageWithTranscriptLease(ws, msg, {
        ...internal,
        submissionEnvelope: received,
        submissionClaimKey: claimKey,
        submissionClaimToken: claimToken,
      })
    ));
  } catch (error) {
    if (error?.code !== 'source_session_busy') throw error;
    console.warn('[memda-session] ignored message while transcript mutation is busy:', session.id);
    if (msg.rejectOnBusy || msg.source === 'queue') throw error;
    await _rejectMemdaSubmission(received, ws, session, clientMessageId, 'blocked', 'lease_busy', {
      reason: 'lease_busy',
      message: 'Memda is finishing another conversation update. Your prompt was not submitted.',
      retryable: true,
    });
    return undefined;
  } finally {
    if (claimToken) S.memdaSubmissionInFlight.finish(claimKey, claimToken);
  }
}

async function _receiveMemdaSubmissionEnvelope(session, msg) {
  const clientMessageId = String(msg.clientMessageId || msg.client_message_id || '').trim();
  if (!S.CTM_SUBMIT_JOURNAL_FIRST || !session || !clientMessageId) return null;
  const runtimeInput = recordRuntime._runtimeInputBaseForSession(session.id, session, {
    inputId: `memda:${clientMessageId}`,
    mode: msg.source === 'queue' ? 'mailbox' : 'inline',
    source: msg.source === 'queue' ? 'queue' : 'composer',
    text: msg.text || '',
    attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
    action: 'memda-message',
    result: 'received',
    resultReason: 'lane_received',
    metadata: {
      clientMessageId,
      source: msg.source || 'composer',
      text_hash: S.remoteRelayStore.submissionTextHash(msg.text || ''),
    },
  });
  try {
    const receipt = await Promise.resolve(S.runtimeInputs.recordRuntimeInputReceived(S.dbModule, runtimeInput));
    if (!receipt?.envelope) return null;
    if (!receipt.inserted) {
      if (S.mayResumeStoredQueueSend({
        source: msg.source,
        resultReason: String(receipt.envelope.resultReason || receipt.envelope.result_reason || ''),
        recoveredDeferredAdmission: msg[S.RECOVERED_DEFERRED_ADMISSION] === true,
      })) {
        return { storedDecision: { action: 'proceed', reason: 'deferred_queue_dispatch' }, runtimeInput, persisted: true };
      }
      return {
        storedDecision: S.submissionAck.classifyDuplicateSubmission(
          receipt.envelope, S.remoteRelayStore.submissionTextHash(msg.text || ''),
        ),
        runtimeInput: null,
        persisted: true,
      };
    }
    return { storedDecision: { action: 'proceed' }, runtimeInput, persisted: true };
  } catch (error) {
    wsOutbound.recordSessionDiagnostic(session.id, 'memda-submission-received-record-error', {
      clientMessageId, error: String(error?.message || error || '').slice(0, 240),
    });
    return null;
  }
}

async function _rejectMemdaSubmission(envelopeRef, ws, session, clientMessageId, status, reason, details = {}) {
  if (envelopeRef?.runtimeInput && session) {
    try {
      await Promise.resolve(recordRuntime._recordRuntimeInputResultForSession(
        session.id, session, envelopeRef.runtimeInput,
        status === 'blocked' ? 'blocked' : 'rejected', reason,
      ));
    } catch (error) {
      wsOutbound.recordSessionDiagnostic(session.id, 'memda-submission-rejection-record-error', {
        clientMessageId, reason, error: String(error?.message || error || '').slice(0, 240),
      });
    }
  }
  _sendMemdaSubmissionStatus(ws, session?.id || '', clientMessageId, status, {
    ...details, reason, source: details.source || 'composer',
  });
  return false;
}

function _sendMemdaSubmissionStatus(ws, sessionId, clientMessageId, status, details = {}) {
  const cleanId = String(clientMessageId || '').trim();
  if (!S.CTM_SUBMIT_ACK_TRUTH || !cleanId) return false;
  const frame = S.submissionAck.memdaSubmissionStatusFrame(sessionId, cleanId, status, details);
  const sent = terminalTail._sendWsJsonBounded(ws, frame);
  const publicStatus = String(frame.status || 'accepted');
  if (publicStatus !== 'accepted') {
    S.promptSubmissionCounters.increment(details.source || 'unknown', publicStatus);
    wsOutbound.recordSessionDiagnostic(sessionId, 'prompt_submission_terminal', {
      lane: 'memda', status: publicStatus, signal: frame.signal || '', reason: frame.reason || '',
    });
  }
  return sent;
}

function _broadcastMemdaSubmissionStatus(session, ws, clientMessageId, status, details = {}) {
  if (!S.CTM_SUBMIT_ACK_TRUTH || !clientMessageId || !session) return;
  const frame = S.submissionAck.memdaSubmissionStatusFrame(session.id, clientMessageId, status, details);
  const payload = JSON.stringify(frame);
  for (const client of session.clients || []) {
    if (client === ws || client.readyState !== 1) continue;
    wsOutbound._wsSend(client, payload);
  }
}

async function _acceptMemdaSubmissionEnvelope(ws, session, msg, internal, runtimeInput) {
  const clientMessageId = String(msg.clientMessageId || msg.client_message_id || '').trim();
  const acceptedInput = recordRuntime._recordRuntimeInputAcceptedForSession(session.id, session, runtimeInput);
  const acceptedEnvelope = S.CTM_SUBMIT_ACK_TRUTH ? await Promise.resolve(acceptedInput) : acceptedInput;
  if (S.CTM_SUBMIT_ACK_TRUTH && !acceptedEnvelope) {
    await _rejectMemdaSubmission(internal.submissionEnvelope, ws, session, clientMessageId, 'blocked', 'envelope_persist_failed', {
      message: 'CTM could not durably accept this prompt. Your prompt was not submitted.',
      retryable: true,
      source: msg.source || 'composer',
    });
    return false;
  }
  if (internal.submissionClaimToken) {
    S.memdaSubmissionInFlight.markReady(
      internal.submissionClaimKey, internal.submissionClaimToken,
    );
  }
  _sendMemdaSubmissionStatus(ws, session.id, clientMessageId, 'accepted', {
    reason: 'envelope_accepted',
    message: 'Accepted - handing to Memda...',
    source: msg.source || 'composer',
  });
  return true;
}

async function _confirmMemdaSubmissionDelivery(ws, session, msg, runtimeInput) {
  if (!S.CTM_SUBMIT_ACK_TRUTH) return true;
  const clientMessageId = String(msg.clientMessageId || msg.client_message_id || '').trim();
  const deliveredEnvelope = await Promise.resolve(recordRuntime._recordRuntimeInputResultForSession(
    session.id, session, runtimeInput, 'delivered', 'durable_user_message_appended',
  ));
  if (deliveredEnvelope) return true;
  _sendMemdaSubmissionStatus(ws, session.id, clientMessageId, 'failed', {
    reason: 'delivery_record_persist_failed',
    message: 'The prompt was saved, but CTM could not persist delivery confirmation.',
    source: msg.source || 'composer',
  });
  return false;
}
exports._readStoredMemdaSubmissionDecision = _readStoredMemdaSubmissionDecision;
exports._sendStoredMemdaSubmissionDecision = _sendStoredMemdaSubmissionDecision;
exports.handleMemdaMessage = handleMemdaMessage;
exports._receiveMemdaSubmissionEnvelope = _receiveMemdaSubmissionEnvelope;
exports._rejectMemdaSubmission = _rejectMemdaSubmission;
exports._sendMemdaSubmissionStatus = _sendMemdaSubmissionStatus;
exports._broadcastMemdaSubmissionStatus = _broadcastMemdaSubmissionStatus;
exports._acceptMemdaSubmissionEnvelope = _acceptMemdaSubmissionEnvelope;
exports._confirmMemdaSubmissionDelivery = _confirmMemdaSubmissionDelivery;
