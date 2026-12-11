'use strict';

// The legacy queue drain uses this feed. Root submit rows are excluded only
// when the caller opts in; every ordinary phone and existing caller keeps the
// historical query shape, limits, ordering, and decoded text payload.
function listUndeliveredRetryableSubmissions(db, sessionId, options = {}, helpers = {}) {
  const { ensureRemoteRelaySchema, submissionFromRow } = helpers;
  if (typeof ensureRemoteRelaySchema !== 'function' || typeof submissionFromRow !== 'function') {
    throw new TypeError('retry query requires the store schema and row decoder');
  }
  ensureRemoteRelaySchema(db);
  const id = String(sessionId || '').trim();
  if (!id) return [];
  const limit = Math.max(1, Math.min(100, Number(options.limit || 10) || 10));
  const reasons = Array.isArray(options.reasons) ? options.reasons.filter(Boolean) : [];
  if (!reasons.length) return [];
  const placeholders = reasons.map(() => '?').join(',');
  const rootPromptClause = options.excludeWebSubmitPrompt === true
    ? "AND s.message_type <> 'web.submit_prompt'" : '';
  // F5 (fix round 2, reviewer; same class as the supersede predicate in lib/remote-relay-store.js):
  // `json_extract` on a row whose `result_json` is malformed (an older/broken build, or a hand-repaired
  // row) raises `malformed JSON` and would fail this WHOLE feed — the session's one good queued copy
  // included. The CASE gates the extract, so an unreadable row is simply not selected; NULL IN (…) is
  // never true. Verified by tests/queue-autosend-truth.test.js "F5".
  const reasonClause = "(CASE WHEN json_valid(s.result_json) "
    + "THEN json_extract(s.result_json, '$.reason') END) IN (" + placeholders + ')';
  let rows;
  try {
    rows = db.prepare(`
      SELECT s.*, t.text AS text_full
      FROM ctm_remote_submissions s
      LEFT JOIN ctm_remote_submission_text t ON t.message_id = s.message_id
      WHERE s.session_id = ? AND s.status = 'blocked'
        AND ${reasonClause}
        ${rootPromptClause}
      ORDER BY s.created_at ASC
      LIMIT ?
    `).all(id, ...reasons, limit);
  } catch (error) {
    if (/no such table/i.test(String(error && error.message))) return [];
    throw error;
  }
  return rows.map(submissionFromRow).filter(Boolean);
}

module.exports = { listUndeliveredRetryableSubmissions };
