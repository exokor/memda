'use strict';

// Repair for Memda user rows written BEFORE memdaHistoryForReview carried attachment refs
// (lib/memda-ctm-history.js). Those rows kept the "[Image #1]" token in `text` but dropped the
// attachment pointers, so a reloaded session renders a bare token and Up-arrow recall restores the
// prompt with no image chip. The row still records where its source record lives
// (source_path/byte_start/byte_end), and the Memda JSONL user record still carries the ref-only
// attachment metadata — so the refs are recoverable without re-importing the session.
//
// The forward fix makes new rows correct; this only heals existing ones. Plan first (read-only),
// then apply: every candidate is verified against its source record's uuid before any write.

const { readByteRange } = require('./jsonl-range-reader');
const { attachmentRefsForRow } = require('./memda-ctm-history');

const DEFAULT_MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const DEFAULT_LIMIT = 500;

function _sourceRecord(row, maxSourceBytes) {
  const start = Number(row.byte_start || 0);
  const length = Number(row.byte_end || 0) - start;
  if (!row.source_path || length <= 0 || length > maxSourceBytes) return null;
  let raw = '';
  try { raw = readByteRange(row.source_path, start, length); } catch { return null; }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

function _recordText(record) {
  const message = record && record.message;
  const content = message && message.content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && (part.type === 'text' || typeof part.text === 'string'))
      .map((part) => String(part.text || ''))
      .join('');
  }
  if (typeof content === 'string') return content;
  if (typeof record?.text === 'string') return record.text;
  return '';
}

// session_message_rows.message_uuid is usually a CONTENT hash, not the provider record id
// (lib/session-rows-dedup-migration.js rewrites synthesized uuids to the content scheme), so it can
// never be compared against record.uuid on its own. The provider id lives in meta.uuid for Memda
// rows; when even that is missing, exact row/record text equality is the identity evidence.
function _sourceIdentityMatches(row, meta, record) {
  const recordUuid = String(record.uuid || '').trim();
  const metaUuid = String(meta.uuid || '').trim();
  const rowUuid = String(row.message_uuid || '').trim();
  if (recordUuid && (recordUuid === metaUuid || recordUuid === rowUuid)) return true;
  if (recordUuid && metaUuid) return false;
  const rowText = String(row.text || '');
  return !!rowText && rowText === _recordText(record);
}

function planMemdaRowAttachmentBackfill(db, options = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('db is required');
  const sessionId = String(options.sessionId || '').trim();
  const limit = Math.max(1, Number(options.limit) || DEFAULT_LIMIT);
  const maxSourceBytes = Math.max(1024, Number(options.maxSourceBytes) || DEFAULT_MAX_SOURCE_BYTES);
  const rows = db.prepare(`
    SELECT ctm_session_id, message_index, message_uuid, text, meta, source_path, byte_start, byte_end
      FROM session_message_rows
     WHERE role = 'user'
       AND text LIKE '%[Image #%'
       AND (meta IS NULL OR meta NOT LIKE '%"attachments"%')
       AND source_path <> ''
       ${sessionId ? 'AND ctm_session_id = ?' : ''}
     ORDER BY ctm_session_id, message_index
     LIMIT ${limit}
  `).all(...(sessionId ? [sessionId] : []));

  const candidates = [];
  const skipped = [];
  for (const row of rows) {
    const where = { sessionId: row.ctm_session_id, messageIndex: Number(row.message_index) };
    let meta = null;
    try { meta = JSON.parse(String(row.meta || '')); } catch { meta = null; }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      skipped.push({ ...where, reason: 'meta_unreadable' });
      continue;
    }
    if (meta.tcol === 1) {
      // A column-carried row reconstructs to {role,text,timestamp,parentUuid,metadata} on read,
      // so attachments stored in its meta would be discarded. Not a Memda row shape.
      skipped.push({ ...where, reason: 'tcol_meta_unsupported' });
      continue;
    }
    const record = _sourceRecord(row, maxSourceBytes);
    if (!record) {
      skipped.push({ ...where, reason: 'source_unreadable' });
      continue;
    }
    if (!_sourceIdentityMatches(row, meta, record)) {
      skipped.push({ ...where, reason: 'source_identity_mismatch' });
      continue;
    }
    const attachments = attachmentRefsForRow(record.attachments);
    if (!attachments.length) {
      skipped.push({ ...where, reason: 'source_without_attachments' });
      continue;
    }
    candidates.push({ ...where, attachments, meta: JSON.stringify({ ...meta, attachments }) });
  }
  return { scanned: rows.length, candidates, skipped };
}

function applyMemdaRowAttachmentBackfill(db, plan) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('db is required');
  const candidates = Array.isArray(plan && plan.candidates) ? plan.candidates : [];
  const update = db.prepare(`
    UPDATE session_message_rows SET meta = ?
     WHERE ctm_session_id = ? AND message_index = ?
  `);
  let updated = 0;
  for (const candidate of candidates) {
    const result = update.run(candidate.meta, candidate.sessionId, candidate.messageIndex);
    updated += Number(result && result.changes) || 0;
  }
  return { updated, requested: candidates.length };
}

module.exports = {
  planMemdaRowAttachmentBackfill,
  applyMemdaRowAttachmentBackfill,
  DEFAULT_MAX_SOURCE_BYTES,
  DEFAULT_LIMIT,
};
