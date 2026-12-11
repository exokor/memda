'use strict';

const { ensureConversationKernelTables } = require('../conversation-source-registry');
const { rebuildProjectionManifest } = require('../memda-history-projection');
const sessionIds = require('@memda/shared/session-id.js'); // the ONE session-prefix decision (reads BOTH brands)
const phantomScan = require('./memda-identity-phantoms'); // both-brand phantom scan + the per-boot count line

const MIGRATION_KEY = 'memda-identity-rekey-v1';
const TOMBSTONE_PREFIX = '__memda_identity_tombstone__:';

function _tableExists(db, table) {
  return !!db.prepare(
    "SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name=?",
  ).get(table);
}

function _ownerExists(coreDb, ownerId) {
  if (!ownerId) return false;
  try {
    return !!coreDb.prepare('SELECT 1 AS found FROM ctm_sessions WHERE id=?').get(ownerId);
  } catch {
    return false;
  }
}

function auditMemdaIdentityPhantoms(db, options = {}) {
  ensureConversationKernelTables(db);
  const coreDb = options.coreDb || db;
  let ownedPhantomRows = 0;
  let orphanPhantomRows = 0;
  let ownedPhantomSessions = 0;
  let orphanPhantomSessions = 0;
  const helpers = options.helpers || sessionIds;
  for (const phantomId of phantomScan.phantomIds(db, helpers)) {
    const ownerId = helpers.stripSessionIdPrefix(phantomId);
    const count = _tableExists(db, 'session_message_rows')
      ? Number(db.prepare(
        "SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id=? AND kind!='identity-tombstone'",
      ).get(phantomId)?.n || 0)
      : 0;
    if (_ownerExists(coreDb, ownerId)) {
      ownedPhantomSessions += 1;
      ownedPhantomRows += count;
    } else {
      orphanPhantomSessions += 1;
      orphanPhantomRows += count;
    }
  }
  return {
    ownedPhantomRows,
    orphanPhantomRows,
    ownedPhantomSessions,
    orphanPhantomSessions,
  };
}

function shouldReportMemdaIdentityAudit(rekey, audit) {
  if (rekey?.enabled === false || rekey?.dryRun === true) return false;
  if (Number(rekey?.remaining || 0) > 0) return false;
  return Number(audit?.ownedPhantomRows || 0) > 0;
}

function _rowIdentity(row) {
  const uuid = String(row.message_uuid || '').trim();
  if (uuid) return `uuid:${uuid}`;
  const semantic = String(row.semantic_message_key || '').trim();
  if (semantic) return `semantic:${semantic}`;
  return [
    'content',
    String(row.role || ''),
    String(row.timestamp || ''),
    String(row.text || ''),
  ].join('\u001f');
}

function _canonicalRowScore(row, canonicalSourceId) {
  let score = 0;
  if (String(row.source_id || '') === canonicalSourceId) score += 8;
  if (String(row.source_event_key || '').startsWith('ctm-jsonl:')) score += 4;
  if (String(row.kind || '') === 'conversation') score += 2;
  if (String(row.message_uuid || '')) score += 1;
  return score;
}

function _rekeyRows(db, phantomId, ownerId) {
  if (!_tableExists(db, 'session_message_rows')) {
    return { rekeyedRows: 0, collapsedTwins: 0 };
  }
  const canonicalSourceId = `memda:${ownerId}`;
  const phantomSourceId = `memda:${phantomId}`;
  const ownerRows = db.prepare(
    'SELECT * FROM session_message_rows WHERE ctm_session_id=? ORDER BY message_index,id',
  ).all(ownerId);
  const phantomRows = db.prepare(
    "SELECT * FROM session_message_rows WHERE ctm_session_id=? AND kind!='identity-tombstone' ORDER BY message_index,id",
  ).all(phantomId);
  if (!phantomRows.length) return { rekeyedRows: 0, collapsedTwins: 0 };

  const ownerByIdentity = new Map(ownerRows.map((row) => [_rowIdentity(row), row]));
  let nextOwnerIndex = Number(db.prepare(
    'SELECT COALESCE(MAX(message_index),-1) AS n FROM session_message_rows WHERE ctm_session_id=?',
  ).get(ownerId)?.n ?? -1) + 1;
  const tombstoneId = `${TOMBSTONE_PREFIX}${ownerId}`;
  let nextTombstoneIndex = Number(db.prepare(
    'SELECT COALESCE(MAX(message_index),-1) AS n FROM session_message_rows WHERE ctm_session_id=?',
  ).get(tombstoneId)?.n ?? -1) + 1;
  const update = db.prepare(`
    UPDATE session_message_rows
       SET ctm_session_id=?, message_index=?, source_id=?,
           kind=?, meta=?
     WHERE id=?
  `);
  let collapsedTwins = 0;

  for (const row of phantomRows) {
    const key = _rowIdentity(row);
    const prior = ownerByIdentity.get(key);
    if (!prior) {
      const meta = String(row.meta || '{}');
      update.run(ownerId, nextOwnerIndex++, canonicalSourceId, row.kind || 'conversation', meta, row.id);
      ownerByIdentity.set(key, { ...row, source_id: canonicalSourceId });
      continue;
    }

    const priorScore = _canonicalRowScore(prior, canonicalSourceId);
    const incomingScore = _canonicalRowScore(row, canonicalSourceId);
    if (incomingScore > priorScore) {
      const priorMeta = JSON.stringify({
        ...(safeJson(prior.meta)),
        identityTombstone: { ownerId, winnerRowId: row.id, reason: 'semantic-twin' },
      });
      update.run(
        tombstoneId, nextTombstoneIndex++, canonicalSourceId,
        'identity-tombstone', priorMeta, prior.id,
      );
      const rowMeta = String(row.meta || '{}');
      update.run(ownerId, prior.message_index, canonicalSourceId, row.kind || 'conversation', rowMeta, row.id);
      ownerByIdentity.set(key, { ...row, source_id: canonicalSourceId });
    } else {
      const rowMeta = JSON.stringify({
        ...safeJson(row.meta),
        identityTombstone: { ownerId, winnerRowId: prior.id, reason: 'semantic-twin' },
      });
      update.run(
        tombstoneId, nextTombstoneIndex++, canonicalSourceId,
        'identity-tombstone', rowMeta, row.id,
      );
    }
    collapsedTwins += 1;
  }

  const rows = db.prepare(`
    SELECT id FROM session_message_rows
     WHERE ctm_session_id=? ORDER BY
       CASE WHEN order_key='' THEN printf('%020d', message_index) ELSE order_key END,
       message_uuid, id
  `).all(ownerId);
  const setIndex = db.prepare('UPDATE session_message_rows SET message_index=? WHERE id=?');
  for (let index = 0; index < rows.length; index += 1) setIndex.run(-(index + 1), rows[index].id);
  for (let index = 0; index < rows.length; index += 1) setIndex.run(index, rows[index].id);
  db.prepare('UPDATE session_message_rows SET source_id=? WHERE source_id=?')
    .run(canonicalSourceId, phantomSourceId);
  return { rekeyedRows: phantomRows.length, collapsedTwins };
}

function safeJson(value) {
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function _mergeSessionSingletons(db, phantomId, ownerId) {
  if (_tableExists(db, 'conversation_projection_state')) {
    const phantom = db.prepare(
      'SELECT * FROM conversation_projection_state WHERE ctm_session_id=?',
    ).get(phantomId);
    if (phantom) {
      const owner = db.prepare(
        'SELECT * FROM conversation_projection_state WHERE ctm_session_id=?',
      ).get(ownerId);
      if (!owner) {
        db.prepare(
          'UPDATE conversation_projection_state SET ctm_session_id=? WHERE ctm_session_id=?',
        ).run(ownerId, phantomId);
      } else {
        db.prepare(`
          UPDATE conversation_projection_state SET
            projection_epoch=MAX(projection_epoch,?),
            ordering_epoch=MAX(ordering_epoch,?),
            source_set_version=MAX(source_set_version,?),
            latest_row_hwm=MAX(latest_row_hwm,?),
            semantic_count=MAX(semantic_count,?),
            last_user_timestamp=MAX(last_user_timestamp,?),
            state='catching_up', updated_at=datetime('now')
          WHERE ctm_session_id=?
        `).run(
          phantom.projection_epoch, phantom.ordering_epoch, phantom.source_set_version,
          phantom.latest_row_hwm, phantom.semantic_count, phantom.last_user_timestamp, ownerId,
        );
        db.prepare('DELETE FROM conversation_projection_state WHERE ctm_session_id=?').run(phantomId);
      }
    }
  }
  if (_tableExists(db, 'conversation_reindex_debt')) {
    const phantom = db.prepare(
      'SELECT * FROM conversation_reindex_debt WHERE ctm_session_id=?',
    ).get(phantomId);
    if (phantom) {
      const owner = db.prepare(
        'SELECT 1 AS found FROM conversation_reindex_debt WHERE ctm_session_id=?',
      ).get(ownerId);
      if (!owner) {
        db.prepare(
          'UPDATE conversation_reindex_debt SET ctm_session_id=? WHERE ctm_session_id=?',
        ).run(ownerId, phantomId);
      } else {
        db.prepare(`
          UPDATE conversation_reindex_debt SET dirty=1, reason='memda-identity-rekey',
            updated_at=datetime('now') WHERE ctm_session_id=?
        `).run(ownerId);
        db.prepare('DELETE FROM conversation_reindex_debt WHERE ctm_session_id=?').run(phantomId);
      }
    }
  }
  if (_tableExists(db, 'conversation_update_outbox')) {
    const phantom = db.prepare(
      'SELECT * FROM conversation_update_outbox WHERE ctm_session_id=?',
    ).get(phantomId);
    if (phantom) {
      db.prepare(`
        INSERT INTO conversation_update_outbox
          (ctm_session_id,latest_row_hwm,latest_message_index,latest_timestamp,
           projection_epoch,reason,committed_at,published_at,attempts)
        VALUES (?,?,?,?,?,'memda-identity-rekey',datetime('now'),NULL,?)
        ON CONFLICT(ctm_session_id) DO UPDATE SET
          latest_row_hwm=MAX(latest_row_hwm,excluded.latest_row_hwm),
          latest_message_index=MAX(latest_message_index,excluded.latest_message_index),
          latest_timestamp=MAX(latest_timestamp,excluded.latest_timestamp),
          projection_epoch=MAX(projection_epoch,excluded.projection_epoch),
          reason=excluded.reason,committed_at=excluded.committed_at,published_at=NULL,
          attempts=MIN(attempts,excluded.attempts)
      `).run(
        ownerId, phantom.latest_row_hwm, phantom.latest_message_index,
        phantom.latest_timestamp, phantom.projection_epoch, phantom.attempts,
      );
      db.prepare('DELETE FROM conversation_update_outbox WHERE ctm_session_id=?').run(phantomId);
    }
  }
  for (const table of [
    'session_message_rows_generations',
    'session_message_row_cursors',
    'conversation_content_generations',
  ]) {
    if (!_tableExists(db, table)) continue;
    const key = table === 'conversation_content_generations' ? 'content_generation'
      : table === 'session_message_rows_generations' ? 'generation' : 'row_count';
    const phantom = db.prepare(`SELECT * FROM ${table} WHERE ctm_session_id=?`).get(phantomId);
    if (!phantom) continue;
    const owner = db.prepare(`SELECT * FROM ${table} WHERE ctm_session_id=?`).get(ownerId);
    if (!owner) {
      db.prepare(`UPDATE ${table} SET ctm_session_id=? WHERE ctm_session_id=?`).run(ownerId, phantomId);
    } else {
      db.prepare(`UPDATE ${table} SET ${key}=MAX(${key},?) WHERE ctm_session_id=?`)
        .run(phantom[key], ownerId);
      db.prepare(`DELETE FROM ${table} WHERE ctm_session_id=?`).run(phantomId);
    }
  }
  if (_tableExists(db, 'memda_history_projection_manifests')) {
    db.prepare(
      'DELETE FROM memda_history_projection_manifests WHERE ctm_session_id IN (?,?)',
    ).run(ownerId, phantomId);
  }
}

function _mergeSources(db, phantomId, ownerId) {
  const oldSourceId = `memda:${phantomId}`;
  const newSourceId = `memda:${ownerId}`;
  const oldSource = db.prepare('SELECT * FROM conversation_sources WHERE source_id=?')
    .get(oldSourceId);
  if (!oldSource) {
    db.prepare(`
      UPDATE conversation_sources SET canonical_session_id=?, updated_at=datetime('now')
      WHERE provider='memda' AND canonical_session_id=?
    `).run(ownerId, phantomId);
    return 0;
  }
  const newSource = db.prepare('SELECT * FROM conversation_sources WHERE source_id=?')
    .get(newSourceId);
  if (!newSource) {
    db.prepare(`
      INSERT INTO conversation_sources (
        source_id,provider,adapter_kind,canonical_session_id,logical_session_key,
        lineage_group,generation,content_generation,source_version,observed_hwm,
        committed_hwm,continuation_json,parser_version,state,last_error,created_at,updated_at
      )
      SELECT ?,provider,adapter_kind,?,logical_session_key,lineage_group,generation,
             content_generation,source_version,observed_hwm,committed_hwm,continuation_json,
             parser_version,state,last_error,created_at,updated_at
        FROM conversation_sources WHERE source_id=?
    `).run(newSourceId, ownerId, oldSourceId);
  } else {
    const oldCursor = Number(db.prepare(
      'SELECT COALESCE(MAX(byte_cursor),0) AS n FROM conversation_source_members WHERE source_id=?',
    ).get(oldSourceId)?.n || 0);
    const newCursor = Number(db.prepare(
      'SELECT COALESCE(MAX(byte_cursor),0) AS n FROM conversation_source_members WHERE source_id=?',
    ).get(newSourceId)?.n || 0);
    const checkpointWinner = oldCursor > newCursor ? oldSource : newSource;
    db.prepare(`
      UPDATE conversation_sources SET
        canonical_session_id=?, logical_session_key=?, lineage_group=?,
        generation=MAX(generation,?), content_generation=MAX(content_generation,?),
        source_version=MAX(source_version,?),
        observed_hwm=?, committed_hwm=?, continuation_json=?,
        parser_version=MAX(parser_version,?), state='active', updated_at=datetime('now')
      WHERE source_id=?
    `).run(
      ownerId,
      oldSource.logical_session_key || newSource.logical_session_key,
      oldSource.lineage_group || newSource.lineage_group,
      oldSource.generation, oldSource.content_generation, oldSource.source_version,
      checkpointWinner.observed_hwm, checkpointWinner.committed_hwm,
      checkpointWinner.continuation_json, oldSource.parser_version, newSourceId,
    );
  }

  if (_tableExists(db, 'conversation_source_members')) {
    const members = db.prepare(
      'SELECT * FROM conversation_source_members WHERE source_id=?',
    ).all(oldSourceId);
    for (const member of members) {
      const existing = db.prepare(
        'SELECT * FROM conversation_source_members WHERE source_id=? AND member_id=?',
      ).get(newSourceId, member.member_id);
      if (!existing) {
        db.prepare(
          'UPDATE conversation_source_members SET source_id=? WHERE source_id=? AND member_id=?',
        ).run(newSourceId, oldSourceId, member.member_id);
      } else if (Number(member.byte_cursor || 0) > Number(existing.byte_cursor || 0)) {
        db.prepare(`
          UPDATE conversation_source_members SET
            locator=?,locator_hash=?,locator_basename=?,fingerprint=?,member_role=?,
            generation=?,byte_cursor=?,partial_line=?,observed_size=?,observed_mtime_ms=?,
            committed_hwm=?,updated_at=datetime('now')
          WHERE source_id=? AND member_id=?
        `).run(
          member.locator, member.locator_hash, member.locator_basename, member.fingerprint,
          member.member_role, member.generation, member.byte_cursor, member.partial_line,
          member.observed_size, member.observed_mtime_ms, member.committed_hwm,
          newSourceId, member.member_id,
        );
        db.prepare(
          'DELETE FROM conversation_source_members WHERE source_id=? AND member_id=?',
        ).run(oldSourceId, member.member_id);
      } else {
        db.prepare(
          'DELETE FROM conversation_source_members WHERE source_id=? AND member_id=?',
        ).run(oldSourceId, member.member_id);
      }
    }
  }
  if (_tableExists(db, 'conversation_source_manifest')) {
    const manifests = db.prepare(
      'SELECT * FROM conversation_source_manifest WHERE source_id=?',
    ).all(oldSourceId);
    const insert = db.prepare(`
      INSERT INTO conversation_source_manifest
        (source_id,generation,source_event_key,semantic_message_key,row_uuid,content_hash,
         provider_order_key,projection_authority,last_seen_generation,tombstone,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_id,generation,source_event_key) DO UPDATE SET
        semantic_message_key=CASE WHEN excluded.semantic_message_key!=''
          THEN excluded.semantic_message_key ELSE semantic_message_key END,
        row_uuid=CASE WHEN excluded.row_uuid!='' THEN excluded.row_uuid ELSE row_uuid END,
        tombstone=MIN(tombstone,excluded.tombstone),
        last_seen_generation=MAX(last_seen_generation,excluded.last_seen_generation),
        updated_at=MAX(updated_at,excluded.updated_at)
    `);
    for (const row of manifests) {
      insert.run(
        newSourceId, row.generation, row.source_event_key, row.semantic_message_key,
        row.row_uuid, row.content_hash, row.provider_order_key, row.projection_authority,
        row.last_seen_generation, row.tombstone, row.updated_at,
      );
    }
    db.prepare('DELETE FROM conversation_source_manifest WHERE source_id=?').run(oldSourceId);
  }
  for (const table of ['conversation_projection_staging', 'conversation_source_debt']) {
    if (!_tableExists(db, table)) continue;
    if (table === 'conversation_projection_staging') {
      db.prepare(`DELETE FROM ${table} WHERE source_id=?`).run(oldSourceId);
      continue;
    }
    const debt = db.prepare(`SELECT * FROM ${table} WHERE source_id=?`).get(oldSourceId);
    if (debt) {
      db.prepare(`
        INSERT INTO conversation_source_debt
          (source_id,member_id,reason,priority,observed_hwm,attempts,remark_count,
           not_before_ms,first_observed_at_ms,updated_at_ms,last_error,quarantined)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(source_id) DO UPDATE SET
          priority=MIN(priority,excluded.priority),
          attempts=MAX(attempts,excluded.attempts),
          remark_count=remark_count+excluded.remark_count,
          first_observed_at_ms=CASE WHEN first_observed_at_ms=0 THEN excluded.first_observed_at_ms
            ELSE MIN(first_observed_at_ms,excluded.first_observed_at_ms) END,
          updated_at_ms=MAX(updated_at_ms,excluded.updated_at_ms)
      `).run(
        newSourceId, debt.member_id, debt.reason, debt.priority, debt.observed_hwm,
        debt.attempts, debt.remark_count, debt.not_before_ms, debt.first_observed_at_ms,
        debt.updated_at_ms, debt.last_error, debt.quarantined || 0,
      );
      db.prepare('DELETE FROM conversation_source_debt WHERE source_id=?').run(oldSourceId);
    }
  }
  db.prepare('DELETE FROM conversation_sources WHERE source_id=?').run(oldSourceId);
  return 1;
}

function runMemdaIdentityRekey(db, options = {}) {
  ensureConversationKernelTables(db);
  const coreDb = options.coreDb || db;
  const enabled = process.env.CTM_MEMDA_IDENTITY_BACKFILL !== '0';
  const limit = Math.max(1, Math.min(32, Number(options.maxSessionsPerRun) || 32));
  const helpers = options.helpers || sessionIds;
  const phantoms = phantomScan.phantomIds(db, helpers);
  const matched = phantomScan.matchCounts(phantoms, helpers);
  const owned = phantoms.filter((id) => _ownerExists(coreDb, helpers.stripSessionIdPrefix(id)));
  const orphanPhantoms = phantoms.length - owned.length;
  if (!enabled || options.dryRun) {
    const skipped = {
      enabled,
      dryRun: options.dryRun === true,
      rekeyedSessions: 0,
      rekeyedRows: 0,
      collapsedTwins: 0,
      mergedSources: 0,
      rebuiltManifests: 0,
      matched,
      orphanPhantoms,
      remaining: owned.length,
    };
    phantomScan.emitCountLine(skipped, options);
    return skipped;
  }

  const selected = owned.slice(0, limit);
  let rekeyedRows = 0;
  let collapsedTwins = 0;
  let mergedSources = 0;
  const transaction = db.transaction(() => {
    for (const phantomId of selected) {
      const ownerId = helpers.stripSessionIdPrefix(phantomId);
      const rowResult = _rekeyRows(db, phantomId, ownerId);
      rekeyedRows += rowResult.rekeyedRows;
      collapsedTwins += rowResult.collapsedTwins;
      _mergeSessionSingletons(db, phantomId, ownerId);
      mergedSources += _mergeSources(db, phantomId, ownerId);
    }
  });
  transaction();

  let rebuiltManifests = 0;
  for (const phantomId of selected) {
    const ownerId = helpers.stripSessionIdPrefix(phantomId);
    try {
      if (rebuildProjectionManifest(db, ownerId)) rebuiltManifests += 1;
    } catch {
      // expected: The next projection-repair sweep sees the deliberately removed stale manifest.
    }
  }
  const remaining = phantomScan.phantomIds(db, helpers)
    .filter((id) => _ownerExists(coreDb, helpers.stripSessionIdPrefix(id))).length;
  db.prepare(`
    INSERT INTO conversation_migration_state
      (provider,phase,cursor,compared_count,accepted_count,error_count,last_error,
       completed_at,updated_at)
    VALUES (?,?,?,?,?,0,'',?,datetime('now'))
    ON CONFLICT(provider) DO UPDATE SET
      phase=excluded.phase,cursor=excluded.cursor,
      compared_count=compared_count+excluded.compared_count,
      accepted_count=accepted_count+excluded.accepted_count,
      completed_at=excluded.completed_at,updated_at=datetime('now')
  `).run(
    MIGRATION_KEY,
    remaining ? 'repair' : 'complete',
    selected.at(-1) || '',
    selected.length,
    selected.length,
    remaining ? null : new Date().toISOString(),
  );
  const result = {
    enabled: true,
    dryRun: false,
    rekeyedSessions: selected.length,
    rekeyedRows,
    collapsedTwins,
    mergedSources,
    rebuiltManifests,
    matched,
    orphanPhantoms,
    remaining,
  };
  phantomScan.emitCountLine(result, options);
  return result;
}

module.exports = {
  MIGRATION_KEY,
  TOMBSTONE_PREFIX,
  auditMemdaIdentityPhantoms,
  runMemdaIdentityRekey,
  shouldReportMemdaIdentityAudit,
  formatRekeyCountLine: phantomScan.formatRekeyCountLine,
  _resetRekeyCountLineForTest: phantomScan.resetCountLineForTest,
};
