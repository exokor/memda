'use strict';

// Extracted from lib/session-messages-page.js, which
// the retired v2 healer required at module top level purely to reach these two
// coverage/cutover-state queries (session-messages-page.js in turn lazily requires
// the retired v2 healer inside a function body for its own read-path once-latch heal —
// see that file's `_scheduleLegacyBackfillIfEligible` — so the pair formed a 2-file cycle).
// Both sides now depend downward on this shared leaf; the dependency-lint forbids either of
// them re-creating the cross-require.

const { createErrorSink } = require('./error-sink');

const errorSink = createErrorSink({ name: 'legacy-v2-coverage' });
const _sessionRowsKindSupport = new WeakMap();

function _hasCutoverV2Table(d) {
  try {
    return !!d.prepare(`SELECT 1 FROM sqlite_master
      WHERE type='table' AND name='conversation_session_cutover_v2'`).get();
  } catch {
    return false;
  }
}

// Local copy of session-messages-page.js's sessionRowsHaveKind memoization — deliberately not
// shared through it (that would recreate the cycle this file exists to remove); the cost is one
// extra WeakMap entry per db handle, not a correctness difference.
function _sessionRowsHaveKind(d) {
  if (!d || (typeof d !== 'object' && typeof d !== 'function')) return false;
  if (_sessionRowsKindSupport.has(d)) return _sessionRowsKindSupport.get(d);
  let supported = false;
  try {
    supported = d.prepare('PRAGMA table_info(session_message_rows)').all()
      .some((column) => String(column.name || '') === 'kind');
  } catch (error) {
    errorSink.report('session-rows-kind', error);
  }
  _sessionRowsKindSupport.set(d, supported);
  return supported;
}

function memdaCutoverState(d, sessionId) {
  if (!_hasCutoverV2Table(d)) return null;
  try {
    return d.prepare(`SELECT state,import_generation,verified_source_fingerprint,
      verified_source_size,verified_parser_version,verified_visible_count,
      verified_visible_digest,last_error_code,import_byte_offset,import_source_size
      FROM conversation_session_cutover_v2 WHERE session_id=?`).get(sessionId) || null;
  } catch {
    return null;
  }
}

function legacyCoversReadableV2(d, sessionId, { legacyTotal = 0, v2Total = 0 } = {}) {
  if (v2Total <= 0) return legacyTotal > 0;
  if (legacyTotal <= 0) return false;
  try {
    const hasKind = _sessionRowsHaveKind(d);
    const legacy = d.prepare(`SELECT
      SUM(CASE WHEN role='user'${hasKind ? " AND kind='conversation'" : ''} THEN 1 ELSE 0 END) AS prompts,
      SUM(CASE WHEN role='assistant'${hasKind ? " AND kind='conversation'" : ''} THEN 1 ELSE 0 END) AS answers,
      MIN(CASE WHEN timestamp IS NOT NULL AND timestamp != '' THEN timestamp END) AS oldest
      FROM session_message_rows WHERE ctm_session_id=?`).get(sessionId);
    const canonical = d.prepare(`SELECT
      SUM(CASE WHEN i.kind='user_prompt' THEN 1 ELSE 0 END) AS prompts,
      SUM(CASE WHEN i.kind='assistant_final' THEN 1 ELSE 0 END) AS answers,
      MIN(i.created_at_ms) AS oldest
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
      WHERE i.session_id=? AND p.visible=1`).get(sessionId);
    if (Number(legacy?.prompts || 0) < Number(canonical?.prompts || 0)) return false;
    if (Number(legacy?.answers || 0) < Number(canonical?.answers || 0)) return false;
    const canonicalOldest = Number(canonical?.oldest || 0);
    if (canonicalOldest > 0) {
      const legacyOldest = Date.parse(String(legacy?.oldest || ''));
      if (!Number.isFinite(legacyOldest) || legacyOldest > canonicalOldest) return false;
    }
    return true;
  } catch {
    // A coverage query is an authority proof. Failure must not let a shallow
    // projection hide a known-readable canonical prefix.
    return false;
  }
}

module.exports = { memdaCutoverState, legacyCoversReadableV2 };
