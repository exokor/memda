const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const listConversation = require('./11-list-conversation');
const ploadScrollback = require('./22-load-scrollback');
const fs = require('fs');
const _ROW_COUNT_MEMO_MAX = 500;



// Reconstruct the exact render object from canonical row columns:
// the rare non-standard messages come back verbatim from `meta`; tcol-marked rows
// rebuild text from the column + carry-on fields; the common case is rebuilt
// from columns into {role, text, timestamp}.
function _messageRowToObject(row) {
  if (row.meta) {
    try {
      const parsed = JSON.parse(row.meta);
      if (parsed && parsed.tcol === 1) {
        const out = { role: row.role, text: row.text, timestamp: row.timestamp || '' };
        if ('parentUuid' in parsed) out.parentUuid = parsed.parentUuid;
        if ('metadata' in parsed) out.metadata = parsed.metadata;
        return out;
      }
      return parsed;
    } catch { /* fall through to columns */ }
  }
  return { role: row.role, text: row.text, timestamp: row.timestamp || '' };
}

function setSessionRowsShadowRepairReader(reader) {
  S._sessionRowsShadowRepairReader = typeof reader === 'function' ? reader : null;
}

function markRowCursorRegistryFullySeeded() {
  S._rowCursorRegistryFullySeeded = true;
}

function _sessionMessageRowsForShadowRepair(sessionId, opts) {
  if (S._sessionRowsShadowRepairReader) return S._sessionRowsShadowRepairReader(sessionId, opts);
  if (S.isMainThread) throw new Error('session row shadow repair requires an off-main DB owner');
  if (!sessionId || !writeLock._tableExists('session_message_rows')) return [];
  return syncOutbox.getDb().prepare(
    `SELECT role, text, timestamp, meta
       FROM session_message_rows
      WHERE ctm_session_id = ?
      ORDER BY message_index ASC`,
  ).all(sessionId).map(_messageRowToObject);
}

// SQLite-side per-session row counts for the idle-session drift-probe
// repair sweep. The DB owner publishes every row mutation into this registry
// so reading its process-local snapshot is O(number of sources) without taking
// the main SQLite connection through a multi-second GROUP BY. Until the full
// boot snapshot lands, the registry may contain only demand-seeded sources;
// defer the sweep so that partial coverage can never be treated as zero rows.
function _sessionMessageRowCountsForShadowRepair() {
  if (!S._rowCursorRegistryFullySeeded) return null;
  const snapshots = S.rowCursorRegistry.publishedAfter(0);
  if (!snapshots.length) return null;
  return new Map(snapshots.map((row) => [row.sourceId, Number(row.rowCount) || 0]));
}

function _canonicalRowOwnerId(d, sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return '';
  // agent_sessions is CORE — flip-aware handle, NOT the firehose/base handle callers pass
  // as `d` for the session_message_rows read that follows. Querying it on `d` throws
  // `no such table: agent_sessions` once a domain has flipped, and callers up the stack
  // (getSessionMessagesArray -> _getSessionConversationFromCanonicalRows) swallow that in
  // a try/catch, silently returning an empty conversation instead of the real one.
  const mapped = writeLock.dbFor('agent_sessions').prepare(`
    SELECT ctm_session_id
      FROM agent_sessions
     WHERE agent_session_id = ?
       AND ctm_session_id IS NOT NULL
       AND ctm_session_id != ''
     LIMIT 1
  `).get(id);
  return String(mapped?.ctm_session_id || id);
}

// Whole conversation as the faithful message array from canonical rows.
function getSessionMessagesArray(sessionId) {
  const d = syncOutbox.getDb();
  // The shared reader selects Conversation Store v2 first and falls back only
  // for explicit legacy fixtures. Absence is the normal v23 state.
  const ownerId = _canonicalRowOwnerId(d, sessionId);
  return require('../../lib/session-messages-page').getMessagesArray(d, {
    sessionId: ownerId,
  });
}

function _getSessionConversationFromCanonicalRows(sessionId, opts = {}) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  // agent_sessions ⨝ ctm_sessions are CORE — flip-aware handle (reached on main/read-pool; base
  // has neither post-flip). The firehose message/registry reads use their own handles.
  const d = writeLock.getDomainDb('core');
  let row = null;
  try {
    row = d.prepare(`
      SELECT
        a.agent_session_id,
        a.ctm_session_id,
        COALESCE(NULLIF(a.project_path, ''), NULLIF(c.project_path, ''), c.cwd, '') AS project_path,
        COALESCE(NULLIF(c.title, ''), NULLIF(a.title, ''), NULLIF(a.first_message, ''), '') AS title,
        a.first_message,
        a.last_user_content,
        a.first_assistant_text,
        a.rename_name,
        a.git_branch,
        a.user_msg_count,
        a.file_size,
        COALESCE(NULLIF(a.modified_at, ''), a.updated_at, a.created_at) AS modified_at,
        a.created_at,
        a.hostname,
        a.provider,
        a.model_provider,
        a.model,
        a.model_selected,
        a.model_source,
        a.model_observed_at,
        a.model_last_turn,
        a.import_parser_version,
        a.compact_bak_size,
        a.tokens_total,
        a.tokens_ctx,
        a.tokens_window,
        a.tokens_exact,
        a.tokens_breakdown,
        a.tokens_updated_at,
        c.created_at AS ctm_created_at
      FROM agent_sessions a
      LEFT JOIN ctm_sessions c ON c.id = a.ctm_session_id
      WHERE a.agent_session_id = ? OR a.ctm_session_id = ?
      ORDER BY CASE WHEN a.agent_session_id = ? THEN 0 ELSE 1 END,
        COALESCE(NULLIF(a.modified_at, ''), a.updated_at, a.created_at) DESC
      LIMIT 1
    `).get(id, id, id);
  } catch (err) {
    listConversation._warnIfDomainRoutingFault('_getSessionConversationFromCanonicalRows (agent_sessions/ctm_sessions read)', err);
  }
  if (!row) return null;
  const ownerId = row.ctm_session_id || id;
  const includeMessages = !!opts.includeMessages;
  let messages = '[]';
  let messageCount = 0;
  let semanticCounts = null;
  if (includeMessages) {
    try {
      const arr = getSessionMessagesArray(ownerId);
      messageCount = arr.length;
      semanticCounts = listConversation._semanticConversationCountsFromMessages(arr);
      messages = JSON.stringify(arr);
    } catch (err) {
      listConversation._warnIfDomainRoutingFault('_getSessionConversationFromCanonicalRows (getSessionMessagesArray)', err);
      messages = '[]';
    }
  }
  let counts = listConversation._canonicalConversationCountsFromRegistry(ownerId, row.agent_session_id || id);
  if (!counts) {
    counts = { total: 0, users: Number(row.user_msg_count || 0) || 0, assistants: 0, last_message_at: '' };
  }
  if (semanticCounts && messageCount > 0) {
    counts = {
      ...counts,
      users: semanticCounts.users,
      assistants: semanticCounts.assistants,
    };
  }
  return {
    id: null,
    ctm_session_id: ownerId,
    session_id: id,
    project_path: row.project_path || '',
    messages,
    user_msg_count: Number(counts.users || row.user_msg_count || 0) || 0,
    assistant_msg_count: Number(counts.assistants || 0) || 0,
    title: row.title || '',
    first_message: row.first_message || '',
    last_user_content: row.last_user_content || '',
    first_assistant_text: row.first_assistant_text || '',
    rename_name: row.rename_name || '',
    git_branch: row.git_branch || '',
    file_size: Number(row.file_size || 0) || 0,
    session_created_at: row.ctm_created_at || row.created_at || '',
    last_message_at: counts.last_message_at || row.modified_at || '',
    imported_at: row.modified_at || '',
    hostname: row.hostname || '',
    model_provider: row.model_provider || row.provider || '',
    model_id: row.model || '',
    model_selected: row.model_selected || '',
    model_source: row.model_source || '',
    model_observed_at: Number(row.model_observed_at || 0) || 0,
    model_last_turn: row.model_last_turn || '',
    import_parser_version: Number(row.import_parser_version || 0) || 0,
    compact_bak_size: Number(row.compact_bak_size || 0) || 0,
    tokens_total: row.tokens_total,
    tokens_ctx: row.tokens_ctx,
    tokens_window: row.tokens_window,
    tokens_exact: Number(row.tokens_exact || 0) || 0,
    tokens_breakdown: row.tokens_breakdown || null,
    tokens_updated_at: row.tokens_updated_at || '',
    extracted_source_len: Number(counts.total || 0) || 0,
    messages_len: includeMessages ? messageCount : Number(counts.total || 0),
    canonical_rows: 1,
  };
}

function getSessionRowConversation(sessionId) {
  const canonical = _getSessionConversationFromCanonicalRows(sessionId, { includeMessages: true });
  if (canonical) return canonical;
  return undefined;
}

// Like getSessionRowConversation but without materializing the reconstructed message array.
// Callers that need turns read session_message_rows through getSessionRowConversation().
// `messages_len` preserves the historical "does this row have content?" truthiness check.
function getSessionRowMetadata(sessionId) {
  const canonical = _getSessionConversationFromCanonicalRows(sessionId);
  if (canonical) return canonical;
  return undefined;
}

function _conversationV2HistoryEnabledFor(sessionId) {
  if (!writeLock._tableExists('conversation_text_items_v2')) return false;
  if (process.env.CTM_CONVERSATION_V2_HISTORY === '0'
      && writeLock._tableExists('session_message_rows')) return false;
  if (!process.env.NODE_TEST_CONTEXT || process.env.CTM_CONVERSATION_V2_HISTORY === '1') return true;
  try {
    const d = syncOutbox.getDb();
    return Number(d.prepare(`
      SELECT COUNT(*) AS n
        FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE i.session_id=? AND p.visible=1
    `).get(String(sessionId || '')).n || 0) > 0;
  } catch {
    return false;
  }
}

// Use the published row cursor after the boot seed. Both row writers republish the exact
// rowCount and maxMessageIndex, so live freshness checks stay O(1) instead of running an
// indexed aggregate under write contention. SQL remains the source of truth during cold
// start, before the registry is authoritative.
function _sessionMessageRowStats(d, id) {
  if (S._rowCursorRegistryFullySeeded) {
    const cursor = S.rowCursorRegistry.get(id);
    if (cursor) {
      const rowCount = Math.max(0, Number(cursor.rowCount || 0));
      const maxMessageIndex = Number(cursor.maxMessageIndex);
      return {
        n: rowCount,
        max_idx: rowCount > 0 && Number.isFinite(maxMessageIndex) ? maxMessageIndex : null,
        generation: Math.max(0, Number(cursor.projectionEpoch || 0)),
      };
    }
  }
  if (_conversationV2HistoryEnabledFor(id)) {
    return d.prepare(`
      SELECT COUNT(*) AS n,COALESCE(MAX(g.generation),0) AS generation
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
      LEFT JOIN conversation_session_generation_v2 g ON g.session_id=i.session_id
      WHERE i.session_id=? AND p.visible=1
    `).get(id) || {};
  }
  if (!writeLock._tableExists('session_message_rows')) return {};
  return d.prepare(`
    SELECT COUNT(*) AS n, MAX(message_index) AS max_idx
    FROM session_message_rows
    WHERE ctm_session_id = ?
  `).get(id) || {};
}

// Cheap half of getSmartRoutingSummaryRefreshInput: published row stats plus one
// last-item probe. Conversation Store v2 is authoritative after schema v23; the branch
// exists only for explicit legacy test fixtures.
function _getSmartRoutingSummaryFingerprint(ctmSessionId) {
  const id = String(ctmSessionId || '').trim();
  const useV2 = id ? _conversationV2HistoryEnabledFor(id) : false;
  if (!id || (!useV2 && !writeLock._tableExists('session_message_rows'))) {
    return { sessionId: id, messageCount: 0, fingerprint: '0:', lastMessageAt: '' };
  }
  const d = syncOutbox.getDb();
  const stats = _sessionMessageRowStats(d, id);
  const last = useV2
    ? (d.prepare(`
      SELECT i.stable_key,p.position_key,i.created_at_ms
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
      WHERE i.session_id=? AND p.visible=1
      ORDER BY p.position_key DESC
      LIMIT 1
    `).get(id) || {})
    : (d.prepare(`
      SELECT event_hash, source_seq, timestamp
      FROM session_message_rows
      WHERE ctm_session_id = ?
      ORDER BY message_index DESC
      LIMIT 1
    `).get(id) || {});
  const lastToken = last.stable_key || last.event_hash || last.source_seq || '';
  const lastMessageAt = useV2 && Number(last.created_at_ms) > 0
    ? new Date(Number(last.created_at_ms)).toISOString()
    : (last.timestamp || '');
  return {
    sessionId: id,
    messageCount: Number(stats.n || 0) || 0,
    fingerprint: `${Number(stats.n || 0) || 0}:${Number(stats.generation || 0) || 0}:${lastToken}`,
    lastMessageAt,
  };
}

function getSmartRoutingSummaryRefreshInput(ctmSessionId, { limit = 24 } = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const id = String(ctmSessionId || '').trim();
  const useV2 = id ? _conversationV2HistoryEnabledFor(id) : false;
  if (!id || (!useV2 && !writeLock._tableExists('session_message_rows'))) {
    const empty = { sessionId: id, messages: [], messageCount: 0, fingerprint: '0:', lastMessageAt: '' };
    S._settingsShadow.recordRead('getSmartRoutingSummaryRefreshInput', [ctmSessionId, { limit }], empty, { primaryStart });
    return empty;
  }
  const d = syncOutbox.getDb();
  const stats = _sessionMessageRowStats(d, id);
  const boundedLimit = Math.max(1, Math.min(100, Number(limit) || 24));
  let messages;
  if (useV2) {
    messages = require('../../lib/session-messages-page').getMessagesRecent(d, {
      sessionId: id,
      limit: boundedLimit,
    }).messages;
  } else {
    const rowsDesc = d.prepare(`
      SELECT message_index, role, text, timestamp, meta, event_hash, source_seq
      FROM session_message_rows
      WHERE ctm_session_id = ?
      ORDER BY message_index DESC
      LIMIT ?
    `).all(id, boundedLimit);
    messages = rowsDesc.slice().reverse().map((row) => ({
      message_index: Number(row.message_index || 0) || 0,
      messageIndex: Number(row.message_index || 0) || 0,
      role: row.role || '',
      text: row.text || '',
      timestamp: row.timestamp || '',
      meta: row.meta || '',
      event_hash: row.event_hash || '',
      eventHash: row.event_hash || '',
      source_seq: Number(row.source_seq || 0) || 0,
      sourceSeq: Number(row.source_seq || 0) || 0,
    }));
  }
  const last = messages[messages.length - 1] || {};
  const lastToken = last.stableKey || last.event_hash || last.source_seq || '';
  const value = {
    sessionId: id,
    messages,
    messageCount: Number(stats.n || 0) || 0,
    fingerprint: `${Number(stats.n || 0) || 0}:${Number(stats.generation || 0) || 0}:${lastToken}`,
    lastMessageAt: last.timestamp || '',
  };
  S._settingsShadow.recordRead('getSmartRoutingSummaryRefreshInput', [ctmSessionId, { limit }], value, { primaryStart });
  return value;
} // ctm_session_id -> expected (watermark at which it was TRUE)
function _invalidateRowsAvailCache(sessionId) { S._rowsAvailCache.delete(String(sessionId || '')); }

// Update the extraction high-water mark for a session's conversation row. No-op if
// the column/row is absent (older schema / row not yet imported). When a newer
// transcript timestamp is available, advance last_message_at without allowing
// partial rewrites or compacted sources to move activity backward.
function _setExtractedSourceLen(d, ctmSessionId, sourceLen, lastMessageAt = '') {
  // Any row write reaches here to advance the watermark — drop the cached rows-available verdict so
  // sessionContentRowsAvailable re-COUNTs once against the new state (covers same-watermark mutations).
  _invalidateRowsAvailCache(ctmSessionId);
}

// --- Session Messages (Phase 3: Deep message search) ---

function extractSessionMessages(sessionId) {
  if (!ploadScrollback._hasFtsTable('session_messages_fts')) return 0;
  if (!writeLock._tableExists('session_message_rows')) return 0;
  try {
    // Check if already extracted
    const existing = syncOutbox.getDb().prepare('SELECT 1 FROM session_messages WHERE ctm_session_id = ? LIMIT 1').get(sessionId);
    if (existing) return 0;

    const messages = getSessionMessagesArray(sessionId);
    if (!Array.isArray(messages)) return 0;

    let count = 0;
    const insertMsg = syncOutbox.getDb().prepare(
      'INSERT OR IGNORE INTO session_messages (ctm_session_id, message_index, role, content, created_at) VALUES (?, ?, ?, ?, ?)'
    );
    const insertFts = syncOutbox.getDb().prepare(
      'INSERT INTO session_messages_fts(rowid, content) VALUES (?, ?)'
    );

    const txn = syncOutbox.getDb().transaction(() => {
      for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        const { role, text } = ploadScrollback._messageTextForFts(msg);
        if (!role) continue;
        if (text.length < 5) continue;
        const info = insertMsg.run(sessionId, i, role, text, msg.timestamp || null);
        if (info.changes > 0) {
          try { insertFts.run(info.lastInsertRowid, text); } catch (e) { console.error('[db] message FTS insert error:', e.message); }
          count++;
        }
      }

      // Insert a sentinel row so backfill doesn't re-process sessions with 0 extractable messages
      if (count === 0) {
        insertMsg.run(sessionId, -1, 'system', '(no extractable messages)', null);
      }
      // Record source high-water mark (see _setExtractedSourceLen / the backfill
      // stale-check) so a fully-extracted session is not re-selected every tick.
      _setExtractedSourceLen(syncOutbox.getDb(), sessionId, messages.length);
    });
    txn();
    return count;
  } catch (e) {
    console.error('[db] Extract messages error:', e.message);
    return 0;
  }
}

// Incremental fast path for replaceSessionMessages. When the new message array is a
// pure EXTENSION of what was last extracted (same prefix, only a grown tail), insert
// just the new tail rows instead of deleting + re-inserting all of them. A growing,
// active conversation is re-imported as exactly this shape, so this turns the per-import
// cost from "rewrite all N rows" (a full rewrite holds the worker lock end to end) into
// "insert the handful of new rows". Returns the appended count, or -1 when not eligible
// (first import / shrink / compaction / prefix change) so the caller does a full rewrite
// — i.e. it can never corrupt the store; worst case is the existing behavior. The
// `reasonOut` object (when provided) receives `.reason` for the fallback cause (D).
function _tryAppendNewSessionMessages(d, sessionId, normalized, hasFts, reasonOut) {
  const bail = (reason) => { if (reasonOut) reasonOut.reason = reason; return -1; };
  let hwm = null;
  // The stored rows bound the previously-extracted prefix. Fetch them up front: they
  // validate the prefix (below) AND let us DERIVE a high-water mark when the stored one
  // is unusable. Check BOTH the first stored row (the head — what /compact rewrites) and
  // the last (the boundary), so a head-rewrite that leaves a later message unchanged
  // can't masquerade as an append.
  const minRow = d.prepare(
    'SELECT message_index AS idx, role, content FROM session_messages WHERE ctm_session_id = ? AND message_index >= 0 ORDER BY message_index ASC LIMIT 1'
  ).get(sessionId);
  const maxRow = d.prepare(
    'SELECT message_index AS idx, role, content FROM session_messages WHERE ctm_session_id = ? AND message_index >= 0 ORDER BY message_index DESC LIMIT 1'
  ).get(sessionId);

  // Need a prior extraction HWM. When extracted_source_len is unset (-1/0 — rows written by
  // code predating the column, i.e. the one-time post-upgrade backfill pass), DERIVE a
  // provisional HWM from the highest already-extracted index instead of giving up. The old
  // bail('no_hwm') forced a full delete+reinsert of EVERY row purely to stamp the mark — a
  // long worker-lock hog on a large session that saturates the db-owner worker and read pool
  // at boot, cascading into main-thread apiSessionPrompts fallbacks. Deriving it turns that
  // one-time pass into a cheap tail-append (usually zero new rows) that
  // still converges the stale-candidate predicate. The prefix validation below guards
  // correctness; worst case is identical to the existing steady-state append path.
  if (hwm == null || !Number.isFinite(hwm) || hwm <= 0) {
    if (!minRow || !maxRow) return bail('no_hwm'); // genuinely never extracted (or placeholder-only)
    hwm = maxRow.idx + 1;
  }
  if (normalized.length < hwm) return bail('shrank'); // shrank → compaction/truncation → full rewrite

  if (!minRow || !maxRow || maxRow.idx >= hwm) return bail('no_rows'); // no rows / placeholder-only / inconsistent
  for (const stored of (minRow.idx === maxRow.idx ? [maxRow] : [minRow, maxRow])) {
    const probe = ploadScrollback._messageTextForFts(normalized[stored.idx]);
    if (probe.role !== stored.role || probe.text !== stored.content) return bail('prefix_changed'); // prefix changed → full rewrite
  }

  // Pure extension confirmed — append only messages[hwm .. end].
  const insertMsg = d.prepare(
    'INSERT OR IGNORE INTO session_messages (ctm_session_id, message_index, role, content, created_at) VALUES (?, ?, ?, ?, ?)'
  );
  const insertFts = hasFts ? d.prepare('INSERT INTO session_messages_fts(rowid, content) VALUES (?, ?)') : null;
  const txn = d.transaction(() => {
    for (let i = hwm; i < normalized.length; i++) {
      const msg = normalized[i];
      const { role, text } = ploadScrollback._messageTextForFts(msg);
      if (!role || text.length < 5) continue;
      const info = insertMsg.run(sessionId, i, role, text, msg.timestamp || msg.created_at || null);
      if (info.changes > 0 && insertFts) {
        try { insertFts.run(info.lastInsertRowid, text); } catch (e) { console.error('[db] message FTS insert error:', e.message); }
      }
    }
    _setExtractedSourceLen(d, sessionId, normalized.length, listConversation._lastMessageAtFromMessages(normalized));
  });
  txn();
  // Return the TOTAL real-message row count (matching the full-rewrite path, which
  // returns the count of all rows it re-inserted) so callers see consistent semantics.
  const tot = d.prepare('SELECT COUNT(*) AS n FROM session_messages WHERE ctm_session_id = ? AND message_index >= 0').get(sessionId);
  return Number(tot?.n || 0);
}

function replaceSessionMessages(sessionId, messages) {
  if (!sessionId) return 0;
  const hasSessionMessages = !!syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_messages'").get();
  if (!hasSessionMessages) return 0;
  const d = syncOutbox.getDb();
  const hasFts = !!d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_messages_fts'").get();
  const normalized = Array.isArray(messages) ? messages : [];

  // Try the incremental append fast path first (pure-extension since last extraction).
  const _reasonOut = {};
  const appended = _tryAppendNewSessionMessages(d, sessionId, normalized, hasFts, _reasonOut);
  if (appended >= 0) { S._messageExtractionStats.append += 1; return appended; }

  // Falling back to a full delete + re-insert (opportunity D: track how often + why).
  S._messageExtractionStats.fullRewrite += 1;
  const _reason = _reasonOut.reason || 'unknown';
  if (S._messageExtractionStats.fallbackReasons[_reason] != null) S._messageExtractionStats.fallbackReasons[_reason] += 1;
  S._messageExtractionStats.lastFullRewrite = { sid: String(sessionId).slice(0, 8), reason: _reason, rows: normalized.length };

  const oldRows = d.prepare('SELECT id FROM session_messages WHERE ctm_session_id = ?').all(sessionId);
  const deleteFts = hasFts ? d.prepare('DELETE FROM session_messages_fts WHERE rowid = ?') : null;
  const deleteRowById = d.prepare('DELETE FROM session_messages WHERE id = ?');
  const insertMsg = d.prepare(
    'INSERT OR IGNORE INTO session_messages (ctm_session_id, message_index, role, content, created_at) VALUES (?, ?, ?, ?, ?)'
  );
  const insertFts = hasFts ? d.prepare('INSERT INTO session_messages_fts(rowid, content) VALUES (?, ?)') : null;

  // Chunk the delete + reinsert into bounded sub-transactions so a large full rewrite never
  // holds the write lock for the whole operation — which starves the db-owner worker →
  // request timeouts → main-thread fallback freezes. The incremental append path above
  // already covers the common pure-extension case, so this full rewrite only fires on first
  // import / compaction / prefix change.
  // session_messages is the FTS/search index copy (display reads the conversation blob and
  // live transcript), so the brief partial-visibility window during this rare re-extraction
  // only affects search completeness momentarily; the high-water mark is stamped LAST so a
  // crash mid-rewrite simply triggers another full rewrite from the durable blob next pass.
  const REWRITE_CHUNK = Math.max(50, Math.min(5000, Number(process.env.CTM_MESSAGE_REWRITE_CHUNK) || 500));

  const deleteChunk = d.transaction((slice) => {
    for (const row of slice) {
      if (deleteFts) {
        try { deleteFts.run(row.id); } catch (e) { console.error('[db] message FTS delete error:', e.message); }
      }
      deleteRowById.run(row.id);
    }
  });
  for (let i = 0; i < oldRows.length; i += REWRITE_CHUNK) {
    deleteChunk(oldRows.slice(i, i + REWRITE_CHUNK));
  }

  let count = 0;
  // Insert messages[start..end) — index = position in the normalized array (preserved).
  const insertRange = d.transaction((start, end) => {
    for (let i = start; i < end; i++) {
      const msg = normalized[i];
      const { role, text } = ploadScrollback._messageTextForFts(msg);
      if (!role || text.length < 5) continue;
      const info = insertMsg.run(sessionId, i, role, text, msg.timestamp || msg.created_at || null);
      if (info.changes > 0) {
        if (insertFts) {
          try { insertFts.run(info.lastInsertRowid, text); } catch (e) { console.error('[db] message FTS insert error:', e.message); }
        }
        count++;
      }
    }
  });
  for (let i = 0; i < normalized.length; i += REWRITE_CHUNK) {
    insertRange(i, Math.min(i + REWRITE_CHUNK, normalized.length));
  }

  // Finalize in one short transaction: placeholder when empty + stamp the high-water mark
  // (LAST, so the backfill stale-check won't treat a crashed mid-rewrite as complete and
  // won't re-pick this session until its conversation actually grows past normalized.length).
  d.transaction(() => {
    if (count === 0) {
      insertMsg.run(sessionId, -1, 'system', '(no extractable messages)', null);
    }
    _setExtractedSourceLen(d, sessionId, normalized.length, listConversation._lastMessageAtFromMessages(normalized));
  })();
  return count;
}

function replaceSessionMessagesFromConversation(sessionId, messages) {
  return replaceSessionMessages(sessionId, messages);
}

function _currentTranscriptParserVersion() {
  try { return Number(require('../../lib/transcript-store').PARSER_VERSION || 0) || 0; }
  catch { return 0; }
}

function seedRowCursorRegistry(options = {}) {
  const d = options.db || syncOutbox.getDb();
  const snapshotOptions = options.statFiles && typeof options.statFile !== 'function'
    ? { ...options, statFile: fs.statSync }
    : options;
  const snapshots = S.rowCursorRegistry.loadSnapshots(d, snapshotOptions);
  return S.rowCursorRegistry.publishMany(snapshots);
}

function _rowCursorStateFromRegistry(sessionId, opts = {}) {
  const id = String(sessionId || '').trim();
  const direct = S.rowCursorRegistry.get(id);
  if (!id || !direct) return null;
  const knownRowCount = Number.isFinite(opts.knownRowCount) ? Number(opts.knownRowCount) : null;
  const ownerId = direct.ctmSessionId || id;
  const related = S.rowCursorRegistry.forCtmSession(ownerId);
  const owner = S.rowCursorRegistry.get(ownerId);
  const rowCount = knownRowCount !== null
    ? knownRowCount
    : (Number(direct.rowCount || 0) > 0 ? Number(direct.rowCount) : Number(owner?.rowCount || 0));
  const hasFileState = (entry) => entry.jsonlSize !== 0 || entry.cursorOffset !== 0 || entry.jsonlMtimeMs !== 0;
  const files = related.filter(hasFileState);
  const oracle = S.rowCursorRegistry.getOracleState(id)
    || S.rowCursorRegistry.getOracleState(ownerId)
    || {};
  const out = {
    checked: files.length > 0,
    fresh: rowCount > 0,
    rowCount,
    maxRowId: Math.max(0, Number(direct.maxRowId || owner?.maxRowId || 0)),
    importedSize: 0,
    expectedSize: 0,
    lagBytes: 0,
    cursorLagBytes: 0,
    backfillLagBytes: 0,
    rowLagBytes: 0,
    renderableTailBytes: 0,
    pendingEvents: Number(oracle.pendingEvents || 0),
    cursorLagEvents: Number(oracle.cursorLagEvents || 0),
    rowBackfillLastError: String(oracle.rowBackfillLastError || ''),
    maxTranscriptEventId: Number(oracle.maxTranscriptEventId || 0),
    rowBackfillCursorEventId: Number(oracle.rowBackfillCursorEventId || 0),
    seededBackfillCursors: Number(oracle.seededBackfillCursors || 0),
    oldestLagMs: 0,
    state: rowCount > 0 ? 'db_only' : 'missing_rows',
    projectionState: String(direct.projectionState || owner?.projectionState || 'ready'),
    renderFresh: rowCount > 0
      && Number(oracle.pendingEvents || 0) === 0
      && String(direct.projectionState || owner?.projectionState || 'ready') === 'ready',
  };
  if (!out.checked) return out;
  const tolerance = Math.max(0, Number(process.env.CTM_SESSION_ROWS_SOURCE_LAG_TOLERANCE_BYTES ?? 65536));
  const parserVersion = _currentTranscriptParserVersion();
  let missing = 0;
  for (const file of files) {
    const size = Number(file.jsonlSize || 0);
    if (size < 0) { missing += 1; continue; }
    const offset = Math.max(0, Number(file.cursorOffset || 0));
    const cursorImported = Math.min(offset, size);
    out.expectedSize += size;
    out.importedSize += cursorImported;
    out.backfillLagBytes += Math.max(0, Number(file.backfillLagBytes || 0));
    // A zero byte HWM means this source has no byte-addressed rows. The legacy
    // oracle only computed this diagnostic when its source-specific row probe
    // found a match; preserve that distinction here.
    const tailBytes = Number(file.maxByteEnd || 0) > 0
      ? Math.max(0, cursorImported - Math.min(cursorImported, Number(file.maxByteEnd || 0)))
      : 0;
    out.renderableTailBytes += tailBytes;
    if (parserVersion > 0 && Number(file.parserVersion || 0) > 0 && Number(file.parserVersion || 0) < parserVersion) {
      out.rowLagBytes += tailBytes;
    }
    if (size > offset && file.publishedAt) {
      out.oldestLagMs = Math.max(out.oldestLagMs, Math.max(0, Date.now() - Number(file.publishedAt || 0)));
    }
  }
  out.cursorLagBytes = Math.max(0, out.expectedSize - out.importedSize) + out.backfillLagBytes;
  out.lagBytes = out.cursorLagBytes;
  if (rowCount <= 0) {
    out.fresh = false;
    out.state = 'missing_rows';
  } else if (missing > 0) {
    out.fresh = false;
    out.state = 'missing_source';
  } else if (out.expectedSize > 0 && out.importedSize <= 0) {
    out.fresh = false;
    out.state = 'missing_import_watermark';
  } else if (out.pendingEvents > 0) {
    out.fresh = false;
    out.state = 'rows_behind_cursor';
  } else if (out.rowLagBytes > tolerance) {
    out.fresh = false;
    out.state = 'rows_behind_cursor';
  } else if (out.cursorLagBytes > tolerance) {
    out.fresh = false;
    out.state = 'catching_up';
  } else if (out.cursorLagBytes > 0) {
    out.fresh = true;
    out.state = 'within_tolerance';
  } else {
    out.fresh = true;
    out.state = out.expectedSize > 0 ? 'fresh' : 'db_only';
  }
  out.renderFresh = rowCount > 0 && out.pendingEvents === 0 && out.projectionState === 'ready';
  return out;
}

function getSessionRowSourceCursorState(sessionId, opts = {}) {
  const seeded = _rowCursorStateFromRegistry(sessionId, opts);
  if (seeded) return seeded;
  // This API is used by prompt/messages/version polls and heartbeat payloads. A
  // registry miss must stay O(1): loadSnapshots() aggregates the complete row
  // family and can fault gigabytes of cold SQLite pages on the event loop.
  // Boot seeding and durable row-write publications populate the registry; a
  // caller that arrives before either completed gets an explicit pending state
  // and retries on its next poll.
  return {
    checked: false,
    fresh: false,
    rowCount: 0,
    maxRowId: 0,
    importedSize: 0,
    expectedSize: 0,
    lagBytes: 0,
    cursorLagBytes: 0,
    backfillLagBytes: 0,
    rowLagBytes: 0,
    renderableTailBytes: 0,
    pendingEvents: 0,
    cursorLagEvents: 0,
    rowBackfillLastError: '',
    maxTranscriptEventId: 0,
    rowBackfillCursorEventId: 0,
    seededBackfillCursors: 0,
    oldestLagMs: 0,
    parserVersion: _currentTranscriptParserVersion(),
    projectionState: 'pending',
    renderFresh: false,
    state: 'registry_pending',
  };
}

function _sourceCursorFreshnessForRows(d, sessionId) {
  const state = getSessionRowSourceCursorState(sessionId);
  if (!state.checked) return { checked: false, fresh: true, stale: [] };
  if (state.fresh) return { checked: true, fresh: true, stale: [] };
  return {
    checked: true,
    fresh: false,
    stale: [{
      reason: state.state || 'stale',
      lag: state.lagBytes || state.cursorLagBytes || state.rowLagBytes || 0,
      pendingEvents: state.pendingEvents || 0,
      lastError: state.rowBackfillLastError || '',
    }],
  };
}

function _recordSessionRowsRead(name, args, value, primaryStart = null) {
  S._settingsShadow.recordRead(name, args, value, primaryStart ? { primaryStart } : undefined);
  return value;
}

function _conversationProjectionState(sessionId) {
  try {
    const row = syncOutbox.getDb().prepare(`
      SELECT semantic_count AS semanticCount, state, projection_epoch AS projectionEpoch
        FROM conversation_projection_state WHERE ctm_session_id = ?
    `).get(String(sessionId || ''));
    return row ? {
      semanticCount: Number(row.semanticCount || 0),
      state: String(row.state || 'ready'),
      projectionEpoch: Number(row.projectionEpoch || 0),
    } : null;
  } catch {
    return null;
  }
}

function sessionContentRowsAvailable(sessionId) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const finish = (value) => _recordSessionRowsRead('sessionContentRowsAvailable', [sessionId], value, primaryStart);
  try {
    if (_conversationV2HistoryEnabledFor(sessionId)) {
      const d = syncOutbox.getDb();
      return finish(Number(d.prepare(`
        SELECT COUNT(*) AS n
          FROM conversation_text_items_v2 i
          JOIN conversation_item_placement_v2 p
            ON p.session_id=i.session_id AND p.stable_key=i.stable_key
         WHERE i.session_id=? AND p.visible=1
      `).get(String(sessionId || '')).n || 0) > 0);
    }
    const state = getSessionRowSourceCursorState(sessionId);
    if (state.checked) return finish(Number(state.rowCount || 0) > 0);
    const projection = _conversationProjectionState(sessionId);
    // Freshness controls retry/chrome, never rendering. Once the commit kernel has
    // published any semantic rows, readers may serve them while later deltas catch up.
    if (projection) return finish(projection.semanticCount > 0);
    _invalidateRowsAvailCache(sessionId);
    return finish(Number(state?.rowCount || 0) > 0);
  } catch { return finish(false); }
}

// True when the canonical row/source contract says history is not ready yet. This is the window
// where an O(Δ) append cannot prove its row base; normal JSONL imports resolve it by advancing the
// transcript_files cursor, while legacy blob backfills resolve it by filling session_message_rows.
function sessionRowsBackfillPending(sessionId) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const finish = (value) => _recordSessionRowsRead('sessionRowsBackfillPending', [sessionId], value, primaryStart);
  try {
    if (_conversationV2HistoryEnabledFor(sessionId)) return finish(false);
    const state = getSessionRowSourceCursorState(sessionId);
    if (state.checked) return finish(!state.fresh);
    const projection = _conversationProjectionState(sessionId);
    if (projection) return finish(projection.state !== 'ready');
    return finish(false);
  } catch { return finish(false); }
}

function getSessionMessageRowsDensity(sessionId) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const finish = (value) => _recordSessionRowsRead('getSessionMessageRowsDensity', [sessionId], value, primaryStart);
  try {
    if (_conversationV2HistoryEnabledFor(sessionId)) {
      const row = syncOutbox.getDb().prepare(`
        SELECT COUNT(*) AS rowCount,MIN(i.item_id) AS minIndex,MAX(i.item_id) AS maxIndex
          FROM conversation_text_items_v2 i
          JOIN conversation_item_placement_v2 p
            ON p.session_id=i.session_id AND p.stable_key=i.stable_key
         WHERE i.session_id=? AND p.visible=1
      `).get(String(sessionId || '')) || {};
      const rowCount = Number(row.rowCount || 0);
      return finish({
        checked: true,
        rowCount,
        minIndex: row.minIndex == null ? null : Number(row.minIndex),
        maxIndex: row.maxIndex == null ? null : Number(row.maxIndex),
        dense: true,
        nonDense: false,
      });
    }
    return finish(ploadScrollback._sessionMessageRowsDensity(syncOutbox.getDb(), sessionId));
  } catch {
    return finish({ checked: false, rowCount: 0, minIndex: null, maxIndex: null, dense: false, nonDense: false });
  }
}

// Newest-first offset page (matches lib/message-pagination.js semantics), O(limit) rows.
// Delegates to the shared lib/session-messages-page module so the SAME logic runs on the main
// thread (here) and on the read-pool worker (off-thread, read-only handle) — parity by construction.
function getSessionMessagesPage(sessionId, { offset = 0, limit = 200 } = {}) {
  return require('../../lib/session-messages-page').getMessagesPage(syncOutbox.getDb(), { sessionId, offset, limit });
}

// Memo key for countSessionMessageRows.
//
// The SQL filters on exactly ONE value: `WHERE ctm_session_id = <sessionId>`. So the only registry
// source whose republish can move that count is the one keyed by sessionId itself — every writer
// publishes the id it wrote, carrying the new rowCount (_recordSessionRowsWrite →
// _publishKnownSessionRows on main; the db-owner publishes after its own writes). rowCount is a
// REQUIRED_FIELD, so a changed count is always an accepted publish, which always bumps that id's
// version. A sibling agent source in the same family stores its rows under its OWN ctm_session_id
// and cannot change this count.
//
// The first cut of this memo keyed on the whole forCtmSession() family, which was both slower and
// weaker. A live session can carry many sources, so that key cost O(family) registry lookups plus a
// sort and a join on EVERY call — and any ONE sibling's churn busted the memo. On a busy primary
// something in the family is always churning, so the COUNT kept going to SQLite on the main thread
// and remained the largest slow main-thread query even with the memo in place.
//
// versionFor() is O(1) and moves if and only if THIS id was republished.
//
// Version 0 means the registry has never published this id. Once the boot seed has completed
// (markRowCursorRegistryFullySeeded) that absence is authoritative — the seed publishes every
// source present in session_message_rows — so the answer is memoizable under a sentinel, and a
// later first write publishes the id and moves the key off it. Before the seed lands, return ''
// so the caller skips the memo entirely and SQL stays the source of truth. Worker threads never
// mark themselves seeded, so they always read SQL — they are off-main, so the cost is harmless.
function _rowCountMemoKey(sessionId) {
  const version = S.rowCursorRegistry.versionFor(sessionId);
  if (version > 0) return `v:${version}`;
  return S._rowCursorRegistryFullySeeded ? 'seeded-absent' : '';
}

// Cheap row count (no fetch) — a content-version signal so callers can skip an
// expensive page fetch + re-render when the message set is unchanged.
//
// The SQL is an indexed covering scan, cheap when warm even on a large session. But it is called
// per-session on the broadcast/snapshot paths, and on a loaded main loop it was the single
// largest source of synchronous main-thread DB time. The count only changes when rows are written,
// and BOTH writers
// (main-thread and the db-owner worker) already bump the source's rowCursorRegistry version on
// every write. So memoize the SQL result against that version: an unchanged session answers from
// memory, and SQL stays the source of truth for everything else. See _rowCountMemoKey for what the
// key is and why. The memo can only ever SKIP a query, never invent an answer: before the boot seed
// completes the key is empty and every call reads SQL, so a cold registry costs a query rather than
// returning a wrong count.
function countSessionMessageRows(sessionId) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const finish = (value) => _recordSessionRowsRead('countSessionMessageRows', [sessionId], value, primaryStart);
  try {
    if (_conversationV2HistoryEnabledFor(sessionId)) {
      const d = syncOutbox.getDb();
      return finish(Number(d.prepare(`
        SELECT COUNT(*) AS n
          FROM conversation_text_items_v2 i
          JOIN conversation_item_placement_v2 p
            ON p.session_id=i.session_id AND p.stable_key=i.stable_key
         WHERE i.session_id=? AND p.visible=1
      `).get(String(sessionId || '')).n || 0));
    }
    if (!writeLock._tableExists('session_message_rows')) return finish(0);
    const key = _rowCountMemoKey(sessionId);
    const now = Date.now();
    if (key) {
      const hit = S._rowCountMemo.get(sessionId);
      if (hit && hit.key === key && (now - hit.at) < S._ROW_COUNT_MEMO_MAX_AGE_MS) return finish(hit.n);
    }
    const n = Number(syncOutbox.getDb().prepare('SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id = ?').get(sessionId).n) || 0;
    if (key) {
      if (!S._rowCountMemo.has(sessionId) && S._rowCountMemo.size >= _ROW_COUNT_MEMO_MAX) {
        S._rowCountMemo.delete(S._rowCountMemo.keys().next().value);
      }
      S._rowCountMemo.set(sessionId, { key, n, at: now });
    }
    return finish(n);
  } catch { return finish(0); }
}
exports._messageRowToObject = _messageRowToObject;
exports.setSessionRowsShadowRepairReader = setSessionRowsShadowRepairReader;
exports.markRowCursorRegistryFullySeeded = markRowCursorRegistryFullySeeded;
exports._sessionMessageRowsForShadowRepair = _sessionMessageRowsForShadowRepair;
exports._sessionMessageRowCountsForShadowRepair = _sessionMessageRowCountsForShadowRepair;
exports._canonicalRowOwnerId = _canonicalRowOwnerId;
exports.getSessionMessagesArray = getSessionMessagesArray;
exports._getSessionConversationFromCanonicalRows = _getSessionConversationFromCanonicalRows;
exports.getSessionRowConversation = getSessionRowConversation;
exports.getSessionRowMetadata = getSessionRowMetadata;
exports._conversationV2HistoryEnabledFor = _conversationV2HistoryEnabledFor;
exports._sessionMessageRowStats = _sessionMessageRowStats;
exports._getSmartRoutingSummaryFingerprint = _getSmartRoutingSummaryFingerprint;
exports.getSmartRoutingSummaryRefreshInput = getSmartRoutingSummaryRefreshInput;
exports._invalidateRowsAvailCache = _invalidateRowsAvailCache;
exports._setExtractedSourceLen = _setExtractedSourceLen;
exports.extractSessionMessages = extractSessionMessages;
exports._tryAppendNewSessionMessages = _tryAppendNewSessionMessages;
exports.replaceSessionMessages = replaceSessionMessages;
exports.replaceSessionMessagesFromConversation = replaceSessionMessagesFromConversation;
exports._currentTranscriptParserVersion = _currentTranscriptParserVersion;
exports.seedRowCursorRegistry = seedRowCursorRegistry;
exports._rowCursorStateFromRegistry = _rowCursorStateFromRegistry;
exports.getSessionRowSourceCursorState = getSessionRowSourceCursorState;
exports._sourceCursorFreshnessForRows = _sourceCursorFreshnessForRows;
exports._recordSessionRowsRead = _recordSessionRowsRead;
exports._conversationProjectionState = _conversationProjectionState;
exports.sessionContentRowsAvailable = sessionContentRowsAvailable;
exports.sessionRowsBackfillPending = sessionRowsBackfillPending;
exports.getSessionMessageRowsDensity = getSessionMessageRowsDensity;
exports.getSessionMessagesPage = getSessionMessagesPage;
exports._rowCountMemoKey = _rowCountMemoKey;
exports.countSessionMessageRows = countSessionMessageRows;
