'use strict';

// The projection manifest's
// validity gates were all self-comparisons against session_message_rows — the same
// table the manifest itself is built from. This module gives the manifest an EXTERNAL
// referent: how far the real source (the memda v2 import lane, the v2 ingest cursor, or
// a log-adapter transcript file) has actually progressed, independent of what made it
// into the row store.
//
// Domain note: conversation_session_cutover_v2, conversation_ingest_cursor_v2, and
// transcript_files all live in the 'firehose' domain (see lib/db-domains.js), the SAME
// domain as session_message_rows and memda_history_projection_manifests. Every caller of
// this helper already holds a firehose-domain handle (workers/db-owner-worker.js passes
// db.getDb(), which is the firehose handle post-split) — this module reads through that
// SAME handle. It intentionally never opens a second connection and never ATTACHes across
// domains
//

function _tableExists(db, name) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  } catch {
    return false;
  }
}

function _emptyHwm() {
  return { bytes: null, ingestedBytes: null, ref: null, state: null };
}

// Priority order:
//   1. conversation_session_cutover_v2 — the memda v2 import lane's own progress record.
//   2. conversation_ingest_cursor_v2 (source_id = `memda:<sessionId>`) — the v2 ingest cursor.
//   3. transcript_files — log-adapter providers (compound-log/append-log).
// Read-only, tolerant of missing tables/columns, returns nulls when no source exists at all.
function readProjectionSourceHwm(db, sessionId) {
  const id = String(sessionId || '').trim();
  if (!db || !id) return _emptyHwm();

  if (_tableExists(db, 'conversation_session_cutover_v2')) {
    let row = null;
    try {
      row = db.prepare(`SELECT source_id, state, import_source_size, import_byte_offset
        FROM conversation_session_cutover_v2 WHERE session_id = ?`).get(id);
    } catch { /* expected: schema drift falls through to the next source */ }
    if (row) {
      return {
        bytes: Number(row.import_source_size || 0),
        ingestedBytes: Number(row.import_byte_offset || 0),
        ref: `cutover_v2:${String(row.source_id || '')}`,
        state: String(row.state || ''),
      };
    }
  }

  if (_tableExists(db, 'conversation_ingest_cursor_v2')) {
    let row = null;
    try {
      row = db.prepare(`SELECT source_id, byte_offset, source_size
        FROM conversation_ingest_cursor_v2 WHERE source_id = ?`).get(`memda:${id}`);
    } catch { /* expected: schema drift falls through to the next source */ }
    if (row) {
      return {
        bytes: Number(row.source_size || 0),
        ingestedBytes: Number(row.byte_offset || 0),
        ref: `ingest_cursor_v2:${String(row.source_id || '')}`,
        state: null,
      };
    }
  }

  if (_tableExists(db, 'transcript_files')) {
    let row = null;
    try {
      row = db.prepare(`SELECT jsonl_path, offset, size, status
        FROM transcript_files WHERE ctm_session_id = ?
        ORDER BY size DESC, jsonl_path ASC LIMIT 1`).get(id);
    } catch { /* expected: schema drift falls through to no external source */ }
    if (row) {
      return {
        bytes: Number(row.size || 0),
        ingestedBytes: Number(row.offset || 0),
        ref: `transcript_files:${String(row.jsonl_path || '')}`,
        state: String(row.status || ''),
      };
    }
  }

  return _emptyHwm();
}

// True when readProjectionSourceHwm found a real, non-trivial source for this session
//
//
function hasActiveProjectionSource(hwm) {
  if (!hwm || hwm.bytes == null) return false;
  return Number(hwm.bytes) > 0;
}

// source-progress gate: the source reports meaningfully more bytes than the
// row store could plausibly account for at its current row count, and/or the source
// lane itself reports it did not finish (state 'failed'/'migrating'/'verifying', or
// ingestedBytes < bytes). This is deliberately a coarse heuristic (bytes/row floor),
// not a byte-exact reconciliation — the goal is to catch orders-of-magnitude loss
// (a large source reduced to a single stored row), not to fence every legitimate
// small session.
const MIN_PLAUSIBLE_BYTES_PER_ROW = 200;
const MIN_UNACCOUNTED_BYTES = 1_000_000;
const IMPLAUSIBILITY_FACTOR = 50;

function sourceProgressSuspect(hwm, rowCount) {
  if (!hasActiveProjectionSource(hwm)) return false;
  const bytes = Number(hwm.bytes) || 0;
  const ingested = hwm.ingestedBytes != null ? Number(hwm.ingestedBytes) : bytes;
  const state = String(hwm.state || '');
  const notFullyConsumed = state === 'failed' || state === 'migrating' || state === 'verifying'
    || ingested < bytes;
  if (!notFullyConsumed) return false;
  const plausibleBytesForRows = Math.max(Number(rowCount) || 0, 1) * MIN_PLAUSIBLE_BYTES_PER_ROW;
  return bytes >= MIN_UNACCOUNTED_BYTES && bytes > plausibleBytesForRows * IMPLAUSIBILITY_FACTOR;
}

module.exports = {
  readProjectionSourceHwm,
  hasActiveProjectionSource,
  sourceProgressSuspect,
};
