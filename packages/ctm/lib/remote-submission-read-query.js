'use strict';

function validRemoteSubmissionMessageId(messageId) {
  if (typeof messageId !== 'string' || messageId.length < 1 || messageId.length > 160
      || messageId.trim() !== messageId || /[\u0000-\u001f\u007f-\u009f]/u.test(messageId)) return false;
  for (let index = 0; index < messageId.length; index += 1) {
    const code = messageId.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = messageId.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

function listRemoteSubmissionsReadonly(db, options = {}, { submissionColumns, submissionFromRow } = {}) {
  if (typeof submissionColumns !== 'string' || typeof submissionFromRow !== 'function') {
    throw new TypeError('remote submission query requires store decoder and columns');
  }
  const limit = Math.max(1, Math.min(200, Number(options.limit || 50)));
  const sessionId = String(options.sessionId || options.session_id || '').trim();
  const sinceMs = Math.max(0, Number(options.sinceMs || options.since_ms || 0) || 0);
  const hasMessageIds = Object.hasOwn(options, 'messageIds');
  let messageIds = null;
  if (hasMessageIds) {
    if (!Array.isArray(options.messageIds) || options.messageIds.length < 1 || options.messageIds.length > 200
        || options.messageIds.some((messageId) => !validRemoteSubmissionMessageId(messageId))) return [];
    messageIds = Array.from(new Set(options.messageIds));
  }
  let rows;
  try {
    if (messageIds) {
      const clauses = ['updated_at >= ?', `message_id IN (${messageIds.map(() => '?').join(', ')})`];
      const params = [sinceMs, ...messageIds];
      if (sessionId) {
        clauses.push('session_id = ?');
        params.push(sessionId);
      }
      rows = db.prepare(`SELECT ${submissionColumns} FROM ctm_remote_submissions
        WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`).all(...params, limit);
    } else rows = sessionId
      ? db.prepare(`
          SELECT ${submissionColumns} FROM ctm_remote_submissions
          WHERE session_id = ? AND updated_at >= ?
          ORDER BY updated_at DESC
          LIMIT ?
        `).all(sessionId, sinceMs, limit)
      : db.prepare(`
          SELECT ${submissionColumns} FROM ctm_remote_submissions
          WHERE updated_at >= ?
          ORDER BY updated_at DESC
          LIMIT ?
        `).all(sinceMs, limit);
  } catch (error) {
    // The table is created lazily on the writable handle; an absent table is an empty list.
    if (/no such table/i.test(String(error && error.message))) return [];
    throw error;
  }
  return rows.map(submissionFromRow).filter(Boolean);
}

module.exports = { listRemoteSubmissionsReadonly, validRemoteSubmissionMessageId };
