'use strict';

// The HUMAN-facing reader for the notice text `settleEventRow` settles but
// never rewrites — `payload_json` survives, so the line the session was told is still in the row.
//
// WHY IT IS ITS OWN MODULE. It reads the store's `program_events` rows, but it is the ONE reader in
// the program store that RENDERS a row — `attentionText(payload)` is lib/attention.js's job, and
// lib/storage/program-store.js is the module nearly every program/session-status test reaches. A
// renderer require held by that module put lib/attention.js over the test-reach hub ceiling
// (tools/test-reach-lint.js `hubFilesOver25Pct`); no other path in the store renders a line.
//
// It is a READ (a pool-reader/DB-owner-read shape, `db` is the caller's read handle) and it is
// reached only by the tests that pin the retained-notice line — nothing on the serving path calls
// it, so the store keeps no renderer dependency at all.
//
// The store's own row helpers are taken from program-store.js rather than copied: one definition of
// "an int argument" and one of "decode a payload column" (`toInt`, `decodeEventPayload`).
const { toInt, decodeEventPayload } = require('./program-store');
const { attentionText } = require('../attention');

/** The retained attention events for a target, oldest first, rendered as the line the session saw.
 * `args.target` (optional) limits to one ctm session id; `args.limit` defaults to 50 (1..500). */
function listRetainedNotices(db, args = {}) {
  if (!db || typeof db.prepare !== 'function') return [];
  const target = args.target == null ? '' : String(args.target), limit = Math.max(1, Math.min(500, toInt(args.limit, 50) || 50));
  let rows = [];
  try {
    rows = db.prepare('SELECT id, target_ctm_session_id, state, payload_json FROM program_events'
      + ` WHERE kind = 'attention'${target ? ' AND target_ctm_session_id = ?' : ''} ORDER BY id ASC LIMIT ?`)
      .all(...(target ? [target] : []), limit);
  } catch {
    return []; // expected: no program_events table yet — no notice was ever raised
  }
  return rows.map((row) => {
    const payload = decodeEventPayload(row.payload_json);
    return { eventId: Number(row.id), target: String(row.target_ctm_session_id), state: String(row.state),
      noticeId: typeof payload.id === 'string' ? payload.id : '', text: attentionText(payload) };
  });
}

module.exports = { listRetainedNotices };
