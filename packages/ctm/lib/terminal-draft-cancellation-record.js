'use strict';

function draftRequestKey(sessionId, requestId) {
  return JSON.stringify([String(sessionId), String(requestId)]);
}

function validateDraftRequestSessionId(sessionId) {
  const session = String(sessionId || '');
  if (!session || session !== session.trim()) {
    throw Object.assign(new Error('Session id must be nonempty and unambiguous'), { code: 'CTM_DRAFT_SESSION_REQUIRED' });
  }
  return session;
}

function identity(sessionId, requestId) {
  const session = validateDraftRequestSessionId(sessionId);
  const request = String(requestId || '').trim();
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(request)) {
    throw Object.assign(new Error('Client request id is invalid'), { code: 'CTM_DRAFT_IDENTITY_INVALID' });
  }
  return { sessionId: session, requestId: request };
}

function hasDraftRequestCancellation(db, sessionId, requestId) {
  return !!db.prepare(`SELECT 1 FROM terminal_draft_request_cancellations
    WHERE session_id = ? AND request_id = ?`).get(String(sessionId), String(requestId));
}

function recordDraftRequestCancellation(db, input) {
  const { sessionId, requestId } = identity(input.sessionId, input.requestId);
  const cancelledAtMs = Number(input.cancelledAtMs);
  if (!Number.isSafeInteger(cancelledAtMs) || cancelledAtMs < 0) throw new TypeError('Cancellation timestamp is invalid');
  if (!db.prepare('SELECT 1 FROM ctm_sessions WHERE id = ?').get(sessionId)) {
    return { cancelled: false, sessionEnded: true };
  }
  db.prepare(`INSERT OR IGNORE INTO terminal_draft_request_cancellations
    (session_id, request_id, cancelled_at_ms) VALUES (?, ?, ?)`).run(sessionId, requestId, cancelledAtMs);
  return { cancelled: true, sessionEnded: false };
}

function replayDraftRequestCancellation(db, input) {
  const { sessionId, requestId } = identity(input.sessionId, input.requestId);
  if (!db.prepare('SELECT 1 FROM ctm_sessions WHERE id = ?').get(sessionId)) {
    return { cancelled: false, sessionEnded: true };
  }
  if (!hasDraftRequestCancellation(db, sessionId, requestId)) {
    throw Object.assign(new Error('Applied cancellation has no matching durable marker'), {
      code: 'CTM_MEDIA_JOURNAL_IDENTITY_CONFLICT',
    });
  }
  return { cancelled: true, sessionEnded: false };
}

module.exports = { draftRequestIdentity: identity, draftRequestKey, validateDraftRequestSessionId, hasDraftRequestCancellation, recordDraftRequestCancellation, replayDraftRequestCancellation };
