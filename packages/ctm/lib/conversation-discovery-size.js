'use strict';

// D17 (packages/agent/): the size authority a
// corpus-discovery candidate should be compared against.
//
// `agent_sessions.file_size` is DISPLAY metadata. The jsonl watcher advances it to the physical
// EOF (plus the compact sibling's size) before it asks for a delta import
// (server/parts/16-recent-session.js -> the updateAgentSessionFileMetadata owner op), while a v2
// ingest records its committed progress separately in `conversation_ingest_cursor_v2`
// (lib/conversation-import/cursor-guard-owner.js commits both in one transaction). A display row
// already at physical EOF therefore hid a pending v2 tail from cold discovery, and v2 deliberately
// does not enroll the retired source-debt registry, so nothing re-selected the file.
//
// This owner answers one bounded question: how many bytes has v2 actually committed for THIS
// candidate's own physical member(s)? It never scans the cursor corpus — one indexed point lookup
// per member by the canonical source id (lib/transcript-source-identity.js), and at most two
// members (the live file and its own `.bak`).

const { transcriptCursorSourceId, isBakTranscriptPath } = require('./transcript-source-identity');

// Native client transcript providers. A model label is never a source identity: the cursor's
// `provider` column holds the durable form ('openai' for codex), so cursors are addressed by
// source id, which the ingest prefixes with THIS native provider.
const NATIVE_DISCOVERY_PROVIDERS = new Set(['claude', 'codex']);

function isNativeDiscoveryProvider(provider) {
  return NATIVE_DISCOVERY_PROVIDERS.has(String(provider || '').trim().toLowerCase());
}

function _committedBytesForSourceId(db, sourceId) {
  const row = db.prepare(
    'SELECT byte_offset FROM conversation_ingest_cursor_v2 WHERE source_id = ?'
  ).get(sourceId);
  return row ? Math.max(0, Number(row.byte_offset) || 0) : null;
}

// A store that has never had the v2 cursor table (pre-migration checkout, legacy handle) is the ONE
// failure that means "no evidence". The driver reports it as SQLite's own "no such table" for the
// table this module reads; anything else (a busy write lock, a corrupt page, a broken handle) must
// reach the caller instead of silently reading as "nothing committed", which would look exactly like
// a fresh, converged session.
function _isMissingCursorTableError(error) {
  return error?.code === 'SQLITE_ERROR'
    && /^no such table: (?:main\.)?conversation_ingest_cursor_v2$/.test(String(error?.message || ''));
}

/**
 * Committed v2 bytes for one discovery candidate, or null when this candidate has no v2 cursor
 * evidence and the caller must keep its display-size behavior.
 *
 * A committed zero is valid evidence (nothing has been ingested yet), never a fallback.
 * `hasCompactSibling` is the caller's own observation that `<filePath>.bak` exists: the archive
 * cursor belongs to this candidate only while that archive is there, so a `.bak` cursor left
 * behind by an older rotation contributes nothing.
 */
function committedBytesForCandidate(db, { provider, agentSessionId, filePath, hasCompactSibling = false } = {}) {
  if (!db || !isNativeDiscoveryProvider(provider)) return null;
  const id = String(agentSessionId || '').trim();
  if (!id) return null;
  const native = String(provider).trim().toLowerCase();
  try {
    const own = _committedBytesForSourceId(db, transcriptCursorSourceId(native, id, filePath));
    if (isBakTranscriptPath(filePath)) return own;
    const archive = hasCompactSibling
      ? _committedBytesForSourceId(db, transcriptCursorSourceId(native, id, `${filePath}.bak`))
      : null;
    if (own === null && archive === null) return null;
    return (own || 0) + (archive || 0);
  } catch (error) {
    if (_isMissingCursorTableError(error)) return null;
    throw error;
  }
}

module.exports = { committedBytesForCandidate, isNativeDiscoveryProvider };
