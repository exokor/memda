'use strict';

const path = require('path');
const { ANCHOR_PREFIX, cursorAnchorGuard } = require('./source-checkpoint');

// The conversation cursor is an anchor guard and nothing else.
// No whole-prefix proof, no progress blob, no deferral, no synchronous budget branch.

/**
 * Resolve the stored conversation cursor row for `options.filePath`.
 *   - an anchor-v1 row is returned untouched (resolveStartCursor validates it);
 *   - a legacy row (any full-*, full-progress-v1:, tail-hex or empty guard) with offset > 0
 *     is adopted once, in place, when the inode still matches, the file is at least as large
 *     as the committed offset and the parser version matches: its guard is replaced by
 *     `cursorAnchorGuard(filePath, offset)` and the offset is kept;
 *   - otherwise the guard is dropped and the row resets to offset 0 with
 *     'identity-reset-legacy-guard'.
 * Never deferred; no legacy progress blob can survive to resolveStartCursor.
 */
function prepareCursorGuardStart(db, options) {
  const row = db.prepare('SELECT * FROM transcript_files WHERE jsonl_path=?').get(options.filePath);
  if (!row) return { row: null, resetReason: '', adopted: false };
  const offset = Math.max(0, Number(row.offset || 0));
  // Anchor rows are validated by resolveStartCursor, including the malformed case: a
  // guard carrying the prefix is passed through so a broken anchor resets rather than adopts.
  if (String(row.cursor_guard || '').startsWith(ANCHOR_PREFIX)) {
    return { row, resetReason: '', adopted: false };
  }
  // A guard at offset 0 commits nothing. Drop it so the retired full-progress-v1 deferral
  // branch in resolveStartCursor is unreachable from the conversation path.
  if (offset === 0) {
    return { row: row.cursor_guard ? { ...row, cursor_guard: '' } : row, resetReason: '', adopted: false };
  }
  const stat = options.stat || {};
  const inoMatches = !row.ino || String(row.ino) === String(stat.ino ?? '');
  const sizeCovers = Number(stat.size || 0) >= offset;
  const parserMatches = Number(row.parser_version || 0) === Number(options.parserVersion || 0);
  const resetRow = { ...row, offset: 0, partial_line: '', cursor_guard: '' };
  if (!inoMatches || !sizeCovers || !parserMatches) {
    return { row: resetRow, resetReason: 'identity-reset-legacy-guard', adopted: false };
  }
  try {
    return {
      row: { ...row, cursor_guard: cursorAnchorGuard(options.filePath, offset, options.metrics) },
      resetReason: '', adopted: true,
    };
  } catch (error) {
    if (!['CTM_CURSOR_PREFIX_UNAVAILABLE', 'CTM_CURSOR_PREFIX_SHORT_READ'].includes(error?.code)) throw error;
    return { row: resetRow, resetReason: 'identity-reset-legacy-guard', adopted: false };
  }
}

/** The O(1) anchor guard for the committed offset. Never deferred. */
function prepareCursorGuardCommit(db, options) {
  return { guard: cursorAnchorGuard(options.filePath, options.offset, options.metrics) };
}

function commitConversationBatchAndTranscriptCursor(db, options) {
  const upsert = db.prepare(`
    INSERT INTO transcript_files
      (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,mtime_ms,offset,partial_line,
       parser_version,ingest_chunk_size,cursor_guard,status,last_error,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'',?,0,?,'ok','',datetime('now'))
    ON CONFLICT(jsonl_path) DO UPDATE SET
      agent_session_id=excluded.agent_session_id,ctm_session_id=excluded.ctm_session_id,
      provider=excluded.provider,dev=excluded.dev,ino=excluded.ino,size=excluded.size,mtime_ms=excluded.mtime_ms,
      offset=excluded.offset,partial_line='',parser_version=excluded.parser_version,cursor_guard=excluded.cursor_guard,
      status='ok',last_error='',updated_at=datetime('now')
    WHERE transcript_files.agent_session_id IS NOT excluded.agent_session_id
       OR transcript_files.ctm_session_id IS NOT excluded.ctm_session_id
       OR transcript_files.provider IS NOT excluded.provider
       OR transcript_files.dev IS NOT excluded.dev
       OR transcript_files.ino IS NOT excluded.ino
       OR transcript_files.size IS NOT excluded.size
       OR transcript_files.offset IS NOT excluded.offset OR transcript_files.cursor_guard IS NOT excluded.cursor_guard
       OR transcript_files.partial_line IS NOT ''
       OR transcript_files.parser_version IS NOT excluded.parser_version
       OR transcript_files.status IS NOT 'ok'
       OR transcript_files.last_error IS NOT ''
  `);
  // A row's `ctm_session_id` changing under this upsert used to be silent -- one committed import
  // re-keys the file to a different owner (a re-import of the same rollout under another session)
  // with nothing in the log to say so. Read the prior owner inside the transaction, before the write.
  const readPriorOwner = db.prepare('SELECT ctm_session_id FROM transcript_files WHERE jsonl_path = ?');
  return db.transaction(() => {
    const priorOwner = readPriorOwner.get(options.filePath);
    const committed = options.commitBatch(db, options.batch);
    // The guard is stored as-is; the manifest receipt binding is deleted with
    // the whole-prefix proof it fenced.
    upsert.run(options.filePath, options.agentSessionId, options.ctmSessionId, options.provider,
      String(options.stat.dev ?? ''), String(options.stat.ino ?? ''), Number(options.stat.size || 0),
      Number(options.stat.mtimeMs || 0), options.offset, options.parserVersion, options.guard);
    // One line, ids only (truncated). The basename, never the full path, and never any content.
    const prior = priorOwner ? String(priorOwner.ctm_session_id || '') : '';
    const next = String(options.ctmSessionId || '');
    if (priorOwner && prior !== next) console.log(`[transcript-owner] cursor commit changed owner ${path.basename(String(options.filePath || ''))}: ${prior.slice(0, 8)} -> ${next.slice(0, 8)}`);
    return committed;
  })();
}

module.exports = {
  commitConversationBatchAndTranscriptCursor,
  prepareCursorGuardCommit,
  prepareCursorGuardStart,
};
