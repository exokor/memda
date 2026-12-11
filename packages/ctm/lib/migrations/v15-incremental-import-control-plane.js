'use strict';

const {
  ensureConversationKernelTables,
  markConversationSourceDebt,
} = require('../conversation-source-registry');

const MIGRATION_KEY = 'incremental-import-control-plane';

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
    patch.phase ?? current.phase ?? 'seed-debt',
    String(patch.cursor ?? current.cursor ?? ''),
    Number(patch.comparedCount ?? current.compared_count ?? 0),
    Number(patch.acceptedCount ?? current.accepted_count ?? 0),
    Number(patch.errorCount ?? current.error_count ?? 0),
    String(patch.lastError ?? current.last_error ?? ''),
    patch.completedAt ?? current.completed_at ?? null,
  );
}

function _decodeCursor(value) {
  try {
    const decoded = JSON.parse(String(value || ''));
    return { sourceId: String(decoded.sourceId || ''), memberId: String(decoded.memberId || '') };
  } catch {
    return { sourceId: '', memberId: '' };
  }
}

function _checkpointValid(source, member) {
  if (source.provider !== 'memda') return true;
  let checkpoint = null;
  try { checkpoint = JSON.parse(source.continuation_json || ''); } catch {}
  return !!checkpoint
    && Number(checkpoint.version || 0) === 1
    && Number(checkpoint.consumedBytes || 0) === Number(member.byte_cursor || 0)
    && checkpoint.fold && typeof checkpoint.fold === 'object';
}

function runIncrementalImportControlPlaneMigration(db, options = {}) {
  ensureConversationKernelTables(db);
  const limit = Math.max(1, Math.min(1000, Number(options.limit || 250)));
  let state = _state(db);
  if (!state) {
    _writeState(db, { phase: 'seed-debt', cursor: '' });
    state = _state(db);
  }
  if (state.completed_at) return { complete: true, phase: 'complete', scanned: 0, accepted: 0 };

  const cursor = _decodeCursor(state.cursor);
  const rows = db.prepare(`
    SELECT m.source_id, m.member_id, m.byte_cursor, m.observed_size,
           s.provider, s.continuation_json
      FROM conversation_source_members m
      JOIN conversation_sources s ON s.source_id=m.source_id
     WHERE m.source_id > ? OR (m.source_id=? AND m.member_id>?)
     ORDER BY m.source_id, m.member_id
     LIMIT ?
  `).all(cursor.sourceId, cursor.sourceId, cursor.memberId, limit);
  let accepted = 0;
  for (const row of rows) {
    const behind = Number(row.byte_cursor || 0) < Number(row.observed_size || 0);
    const checkpointInvalid = !_checkpointValid(row, row);
    if (!behind && !checkpointInvalid) continue;
    markConversationSourceDebt(db, row.source_id, {
      memberId: row.member_id,
      reason: checkpointInvalid ? 'upgrade-memda-checkpoint' : 'upgrade-source-behind',
      priority: checkpointInvalid ? 7 : 3,
      observedHwm: { bytes: Number(row.observed_size || 0) },
    });
    accepted += 1;
  }

  const comparedCount = Number(state.compared_count || 0) + rows.length;
  const acceptedCount = Number(state.accepted_count || 0) + accepted;
  if (rows.length === limit) {
    const last = rows.at(-1);
    const nextCursor = JSON.stringify({ sourceId: last.source_id, memberId: last.member_id });
    _writeState(db, { phase: 'seed-debt', cursor: nextCursor, comparedCount, acceptedCount });
    return { complete: false, phase: 'seed-debt', scanned: rows.length, accepted, cursor: nextCursor };
  }

  _writeState(db, {
    phase: 'complete', cursor: state.cursor || '', comparedCount, acceptedCount,
    completedAt: new Date().toISOString(),
  });
  return { complete: true, phase: 'complete', scanned: rows.length, accepted };
}

module.exports = {
  MIGRATION_KEY,
  runIncrementalImportControlPlaneMigration,
  // Exposed so the debt drain
  // (api-prompts.js `_drainConversationSourceDebt`) can re-check the SAME structural-validity
  // predicate that originally seeded an `upgrade-memda-checkpoint` debt row, instead of drifting
  // from it with a second, looser definition of "converged".
  checkpointValid: _checkpointValid,
};
