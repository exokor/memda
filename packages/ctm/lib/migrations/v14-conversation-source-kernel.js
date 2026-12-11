'use strict';

const path = require('node:path');
const {
  ensureConversationKernelTables,
  enrollConversationSource,
  historySourceSupport,
  providerAdapterKind,
  isLogAdapterProvider,
  conversationMigrationEnabled,
  upsertConversationSourceMember,
} = require('../conversation-source-registry');

const MIGRATION_KEY = 'provider-source-enrollment';

// Default ON in source per repo flag convention (`!== '0'`).
function ingestDeadletterEnabled() {
  return String(process.env.CTM_INGEST_DEADLETTER ?? '1').trim() !== '0';
}

function _tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

function _state(db) {
  return db.prepare('SELECT * FROM conversation_migration_state WHERE provider=?').get(MIGRATION_KEY);
}

function _writeState(db, patch = {}) {
  const current = _state(db) || {};
  db.prepare(`
    INSERT INTO conversation_migration_state
      (provider, phase, cursor, compared_count, accepted_count, error_count,
       last_error, completed_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(provider) DO UPDATE SET
      phase=excluded.phase, cursor=excluded.cursor,
      compared_count=excluded.compared_count, accepted_count=excluded.accepted_count,
      error_count=excluded.error_count, last_error=excluded.last_error,
      completed_at=excluded.completed_at, updated_at=datetime('now')
  `).run(
    MIGRATION_KEY,
    patch.phase ?? current.phase ?? 'enroll',
    String(patch.cursor ?? current.cursor ?? ''),
    Number(patch.comparedCount ?? current.compared_count ?? 0),
    Number(patch.acceptedCount ?? current.accepted_count ?? 0),
    Number(patch.errorCount ?? current.error_count ?? 0),
    String(patch.lastError ?? current.last_error ?? ''),
    patch.completedAt ?? current.completed_at ?? null,
  );
}

function _enrollBatch(db, state, limit) {
  if (!_tableExists(db, 'transcript_files')) return { done: true, scanned: 0, accepted: 0 };
  const rows = db.prepare(`
    SELECT jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino,
           size, mtime_ms, offset, partial_line, parser_version
      FROM transcript_files
     WHERE jsonl_path > ?
       AND ctm_session_id IS NOT NULL AND ctm_session_id != ''
     ORDER BY jsonl_path LIMIT ?
  `).all(String(state.cursor || ''), limit);
  let accepted = 0;
  let skippedNonLogAdapter = 0;
  for (const row of rows) {
    const provider = String(row.provider || 'claude').toLowerCase();
    // Now that providerAdapterKind() derives the REAL adapter (rather
    // than the old two-way ternary that mislabeled every non-claude provider
    // as 'append-log'), a memda/claude-desktop/cursor/opencode row here would
    // enroll as its real adapter (e.g. structured-projection for memda) and
    // `historySourceSupport` would happily accept it. But `conversation_sources`
    // / `conversation_source_manifest` here model jsonl byte-cursor membership
    // (locator=jsonl path, byteCursor=transcript_files.offset) — meaningful
    // only for the log-adapter lane (compound-log/append-log). Memda owns its
    // own source-of-truth and its own enrollment (lib/memda-history-migrator-v2.js,
    // sourceId `memda:<sessionId>`) driven off session-projection state, not
    // jsonl offsets; the same is true for the other structured-snapshot
    // providers. Double-enrolling them here with jsonl-shaped membership data
    // would silently corrupt that bookkeeping, so this migration explicitly
    // skips non-log-adapter providers rather than relying on
    // historySourceSupport() to reject them (chokepoints already keep
    // these providers' files out of transcript_files going forward; this
    // covers legacy rows already in the table from before that fix).
    if (ingestDeadletterEnabled() && !isLogAdapterProvider(provider)) {
      skippedNonLogAdapter += 1;
      continue;
    }
    const adapterKind = providerAdapterKind(provider);
    if (!historySourceSupport(provider, adapterKind).supported) continue;
    const sourceId = `${provider}:${row.agent_session_id}`;
    const source = enrollConversationSource(db, {
      sourceId,
      provider,
      adapterKind,
      canonicalSessionId: row.ctm_session_id,
      logicalSessionKey: row.agent_session_id,
      lineageGroup: `${provider}:${row.agent_session_id}`,
      generation: 1,
      parserVersion: Number(row.parser_version || 0),
    });
    upsertConversationSourceMember(db, source.sourceId, {
      memberId: path.basename(row.jsonl_path),
      locator: row.jsonl_path,
      role: String(row.jsonl_path).endsWith('.bak') ? 'archive' : 'active',
      generation: source.generation,
      // transcript_files predates lineage fingerprints. Do not substitute its
      // device/inode identity: live ingestion uses a prefix-content hash, and
      // mixing those domains would falsely advance every upgraded source's
      // generation and trigger a cold reparse on first use.
      fingerprint: '',
      byteCursor: Number(row.offset || 0),
      partialLine: row.partial_line || '',
      observedSize: Number(row.size || 0),
      observedMtimeMs: Number(row.mtime_ms || 0),
      committedHwm: { bytes: Number(row.offset || 0) },
    });
    accepted += 1;
  }
  if (skippedNonLogAdapter > 0) {
    console.log(`[v14-conversation-source-kernel] skipped ${skippedNonLogAdapter} non-log-adapter row(s) this batch (memda/claude-desktop/cursor/opencode own their own source enrollment)`);
  }
  return {
    done: rows.length < limit,
    scanned: rows.length,
    accepted,
    skippedNonLogAdapter,
    cursor: rows.at(-1)?.jsonl_path || state.cursor || '',
  };
}

function _classifyBatch(db, state, limit) {
  if (!_tableExists(db, 'session_message_rows')) return { done: true, scanned: 0, accepted: 0 };
  const rows = db.prepare(`
    SELECT id, ctm_session_id, source_id, source_provider, message_uuid,
           event_hash, message_index
      FROM session_message_rows
     WHERE id > ? AND source_id != ''
       AND (source_event_key = '' OR source_generation = 0)
     ORDER BY id LIMIT ?
  `).all(Math.max(0, Number(state.cursor || 0)), limit);
  const update = db.prepare(`
    UPDATE session_message_rows
       SET source_id=?, source_generation=1, source_event_key=?,
           semantic_message_key=CASE WHEN semantic_message_key='' THEN ? ELSE semantic_message_key END,
           order_key=CASE WHEN order_key='' THEN printf('%020d', message_index) ELSE order_key END
     WHERE id=?
  `);
  let accepted = 0;
  for (const row of rows) {
    const rawSource = String(row.source_id || '');
    const provider = String(row.source_provider || '').toLowerCase();
    const namespaced = rawSource.includes(':') || !provider ? rawSource : `${provider}:${rawSource}`;
    if (!db.prepare('SELECT 1 FROM conversation_sources WHERE source_id=?').get(namespaced)) continue;
    const eventKey = `legacy-row:${row.id}`;
    const semanticKey = String(row.message_uuid || row.event_hash || eventKey);
    update.run(namespaced, eventKey, semanticKey, row.id);
    db.prepare(`
      INSERT OR IGNORE INTO conversation_source_manifest
        (source_id, generation, source_event_key, semantic_message_key, row_uuid,
         content_hash, provider_order_key, last_seen_generation, tombstone, updated_at)
      VALUES (?, 1, ?, ?, ?, ?, ?, 1, 0, datetime('now'))
    `).run(namespaced, eventKey, semanticKey, String(row.message_uuid || ''), String(row.event_hash || ''), String(row.message_index).padStart(20, '0'));
    accepted += 1;
  }
  return {
    done: rows.length < limit,
    scanned: rows.length,
    accepted,
    cursor: String(rows.at(-1)?.id || state.cursor || 0),
  };
}

function runConversationSourceMigration(db, options = {}) {
  ensureConversationKernelTables(db);
  if (!conversationMigrationEnabled()) {
    return { complete: false, paused: true, phase: _state(db)?.phase || 'paused', scanned: 0, accepted: 0 };
  }
  const limit = Math.max(1, Math.min(1000, Number(options.limit || 250)));
  let state = _state(db);
  if (!state) {
    _writeState(db, { phase: 'enroll', cursor: '' });
    state = _state(db);
  }
  if (state.completed_at) return { complete: true, phase: 'complete', scanned: 0, accepted: 0 };
  const phase = state.phase || 'enroll';
  const result = phase === 'classify' ? _classifyBatch(db, state, limit) : _enrollBatch(db, state, limit);
  const comparedCount = Number(state.compared_count || 0) + result.scanned;
  const acceptedCount = Number(state.accepted_count || 0) + result.accepted;
  if (!result.done) {
    _writeState(db, { phase, cursor: result.cursor, comparedCount, acceptedCount });
    return { complete: false, phase, ...result };
  }
  if (phase === 'enroll') {
    _writeState(db, { phase: 'classify', cursor: '0', comparedCount, acceptedCount });
    return { complete: false, phase: 'classify', scanned: result.scanned, accepted: result.accepted };
  }
  _writeState(db, { phase: 'complete', cursor: result.cursor, comparedCount, acceptedCount, completedAt: new Date().toISOString() });
  return { complete: true, phase: 'complete', ...result };
}

module.exports = { MIGRATION_KEY, runConversationSourceMigration };
