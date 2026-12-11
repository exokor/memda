'use strict';

// Exact, transaction-local observation closure for prompt and canonical-turn purges.
// The temporary relation bounds JS memory and lets all dependent stores share the
// same source-record set without expanding a large placeholder list.
const MAX_TARGETS = 5000;
const SQL_CHUNK = 400;

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function createUsageTurnPurgeTargets(db, { owner, sessionId, promptIds = [], turnIds = [], generation = null } = {}) {
  if (!db.inTransaction) throw new Error('usage turn purge targets require an owner transaction');
  const prompts = [...new Set(promptIds.map(String).filter(Boolean))];
  const turns = [...new Set(turnIds.map(String).filter(Boolean))];
  db.exec('DROP TABLE IF EXISTS temp.usage_turn_purge_targets; CREATE TEMP TABLE usage_turn_purge_targets(source TEXT NOT NULL,source_record_id TEXT NOT NULL,PRIMARY KEY(source,source_record_id)) WITHOUT ROWID;');
  db.exec('DROP TABLE IF EXISTS temp.usage_turn_purge_cross_targets; CREATE TEMP TABLE usage_turn_purge_cross_targets(source TEXT NOT NULL,source_record_id TEXT NOT NULL,target_session_id TEXT NOT NULL,PRIMARY KEY(source,source_record_id,target_session_id)) WITHOUT ROWID;');
  if (!tableExists(db, 'usage_observations')) return 0;
  if (!prompts.length && !turns.length) db.prepare(`INSERT OR IGNORE INTO temp.usage_turn_purge_targets
    SELECT source,source_record_id FROM usage_observations WHERE owner=? AND session_id=?`).run(owner, sessionId);
  for (let offset = 0; offset < prompts.length; offset += SQL_CHUNK) {
    const batch = prompts.slice(offset, offset + SQL_CHUNK);
    db.prepare(`INSERT OR IGNORE INTO temp.usage_turn_purge_targets
      SELECT source,source_record_id FROM usage_observations WHERE owner=? AND session_id=? AND origin_prompt_id IN (${batch.map(() => '?').join(',')})`)
      .run(owner, sessionId, ...batch);
  }
  if (turns.length && tableExists(db, 'usage_turn_attributions')) {
    for (let offset = 0; offset < turns.length; offset += SQL_CHUNK) {
      const batch = turns.slice(offset, offset + SQL_CHUNK);
      db.prepare(`INSERT OR IGNORE INTO temp.usage_turn_purge_targets
        SELECT o.source,o.source_record_id FROM usage_observations o
        JOIN usage_turn_attributions a ON a.owner=o.owner AND a.source=o.source AND a.source_record_id=o.source_record_id
        WHERE o.owner=? AND o.session_id=? AND a.target_session_id=? AND a.attribution_revision=(
          SELECT MAX(latest.attribution_revision) FROM usage_turn_attributions latest
          WHERE latest.owner=a.owner AND latest.source=a.source AND latest.source_record_id=a.source_record_id
            AND latest.target_session_id=a.target_session_id
        ) AND a.session_id=? AND a.state='resolved' AND a.turn_id IN (${batch.map(() => '?').join(',')})`)
        .run(owner, sessionId, sessionId, sessionId, ...batch);
    }
  }
  if (tableExists(db, 'usage_turn_attributions')) {
    const conditions = [];
    const params = [owner, sessionId, sessionId];
    if (prompts.length) {
      conditions.push(`a.prompt_stable_key IN (${prompts.map(() => '?').join(',')})`);
      params.push(...prompts);
    }
    if (turns.length) {
      conditions.push(`a.turn_id IN (${turns.map(() => '?').join(',')})`);
      params.push(...turns);
    }
    const targetPredicate = conditions.length ? `AND (${conditions.join(' OR ')})` : '';
    db.prepare(`INSERT OR IGNORE INTO temp.usage_turn_purge_cross_targets(source,source_record_id,target_session_id)
      SELECT a.source,a.source_record_id,a.target_session_id FROM usage_turn_attributions a
      WHERE a.owner=? AND a.target_session_id=? AND a.session_id!=? ${targetPredicate}
        AND a.attribution_revision=(SELECT MAX(latest.attribution_revision) FROM usage_turn_attributions latest
          WHERE latest.owner=a.owner AND latest.source=a.source AND latest.source_record_id=a.source_record_id
            AND latest.target_session_id=a.target_session_id)`).run(...params);
  }
  if (tableExists(db, 'usage_observations')) {
    db.exec('DROP TABLE IF EXISTS temp.usage_turn_purge_member_ids; CREATE TEMP TABLE usage_turn_purge_member_ids(observation_id TEXT PRIMARY KEY) WITHOUT ROWID;');
    db.prepare(`INSERT OR IGNORE INTO temp.usage_turn_purge_member_ids SELECT o.observation_id FROM usage_observations o
      JOIN temp.usage_turn_purge_targets t ON t.source=o.source AND t.source_record_id=o.source_record_id
      WHERE o.owner=? AND o.session_id=?`).run(owner, sessionId);
    db.prepare(`INSERT OR IGNORE INTO temp.usage_turn_purge_targets SELECT c.source,c.source_record_id FROM usage_observations c
      JOIN temp.usage_turn_purge_member_ids target ON target.observation_id=c.usage_source_observation_id
      WHERE c.owner=? AND c.session_id=? AND c.event_kind='price_correction'`).run(owner, sessionId);
    db.prepare(`INSERT OR IGNORE INTO temp.usage_turn_purge_member_ids SELECT o.observation_id FROM usage_observations o
      JOIN temp.usage_turn_purge_targets t ON t.source=o.source AND t.source_record_id=o.source_record_id
      WHERE o.owner=? AND o.session_id=?`).run(owner, sessionId);
    db.prepare(`INSERT OR IGNORE INTO temp.usage_turn_purge_targets
      SELECT c.source,c.source_record_id FROM usage_observations c JOIN json_each(CASE WHEN json_valid(c.canonical_member_observation_ids_json)
        AND json_type(c.canonical_member_observation_ids_json)='array' AND json_array_length(c.canonical_member_observation_ids_json)<=32
        THEN c.canonical_member_observation_ids_json ELSE '[]' END) member
      JOIN temp.usage_turn_purge_member_ids target ON target.observation_id=member.value
      WHERE c.owner=? AND c.session_id=? AND c.source='usage_canonical'`).run(owner, sessionId);
  }
  const count = Number(db.prepare(`SELECT COUNT(*) AS n FROM temp.usage_turn_purge_targets`).get().n || 0);
  const physicalRows = Number(db.prepare(`SELECT COUNT(*) AS n FROM usage_observations o JOIN temp.usage_turn_purge_targets t
    ON t.source=o.source AND t.source_record_id=o.source_record_id WHERE o.owner=? AND o.session_id=?`).get(owner, sessionId).n || 0);
  if (count > MAX_TARGETS || physicalRows > MAX_TARGETS) {
    throw Object.assign(new RangeError(`usage turn purge target set exceeds ${MAX_TARGETS}`), { code: 'USAGE_PURGE_TARGETS_TOO_LARGE' });
  }
  const crossCount = Number(db.prepare('SELECT COUNT(*) n FROM temp.usage_turn_purge_cross_targets').get().n || 0);
  if (crossCount > MAX_TARGETS) throw Object.assign(new RangeError(`usage turn cross-target purge set exceeds ${MAX_TARGETS}`), { code: 'USAGE_PURGE_TARGETS_TOO_LARGE' });
  if (tableExists(db, 'usage_source_record_purge_fences')) {
    db.prepare(`INSERT INTO usage_source_record_purge_fences(owner,session_id,source,source_record_id,content_generation,fenced_at)
      SELECT ?,?,t.source,t.source_record_id,?,? FROM temp.usage_turn_purge_targets t
      WHERE 1 ON CONFLICT(owner,session_id,source,source_record_id) DO UPDATE SET
        content_generation=CASE WHEN usage_source_record_purge_fences.content_generation IS NULL OR excluded.content_generation IS NULL THEN NULL
          ELSE MAX(usage_source_record_purge_fences.content_generation,excluded.content_generation) END,
        fenced_at=excluded.fenced_at`)
      .run(owner, sessionId, generation, new Date().toISOString());
  }
  return count;
}

function deleteUsageTurnPurgeTargets(db, { owner, sessionId, turnIds = [] } = {}) {
  if (!db.inTransaction) throw new Error('usage turn purge deletion requires an owner transaction');
  if (!tableExists(db, 'usage_observations')) return 0;
  const before = Number(db.prepare(`SELECT COUNT(*) AS n FROM usage_observations o JOIN temp.usage_turn_purge_targets t
    ON t.source=o.source AND t.source_record_id=o.source_record_id WHERE o.owner=? AND o.session_id=?`).get(owner, sessionId).n || 0);
  db.exec('DROP TABLE IF EXISTS temp.usage_turn_purge_all_ids; CREATE TEMP TABLE usage_turn_purge_all_ids(observation_id TEXT PRIMARY KEY) WITHOUT ROWID;');
  db.prepare(`INSERT OR IGNORE INTO temp.usage_turn_purge_all_ids SELECT o.observation_id FROM usage_observations o
    JOIN temp.usage_turn_purge_targets t ON t.source=o.source AND t.source_record_id=o.source_record_id WHERE o.owner=? AND o.session_id=?`).run(owner, sessionId);
  let ancillaryChanged = 0;
  if (tableExists(db, 'usage_turn_attributions')) ancillaryChanged += Number(db.prepare(`DELETE FROM usage_turn_attributions
    WHERE owner=? AND target_session_id=? AND session_id!=? AND EXISTS (
      SELECT 1 FROM temp.usage_turn_purge_cross_targets t WHERE t.source=usage_turn_attributions.source
        AND t.source_record_id=usage_turn_attributions.source_record_id AND t.target_session_id=usage_turn_attributions.target_session_id
    )`).run(owner, sessionId, sessionId).changes || 0);
  if (tableExists(db, 'usage_call_links')) ancillaryChanged += Number(db.prepare(`DELETE FROM usage_call_links WHERE owner=? AND (
    local_observation_id IN (SELECT observation_id FROM temp.usage_turn_purge_all_ids) OR
    equivalent_observation_id IN (SELECT observation_id FROM temp.usage_turn_purge_all_ids))`).run(owner).changes || 0);
  if (tableExists(db, 'usage_price_evidence')) ancillaryChanged += Number(db.prepare(`DELETE FROM usage_price_evidence WHERE owner=? AND observation_id IN
    (SELECT observation_id FROM temp.usage_turn_purge_all_ids)`).run(owner).changes || 0);
  for (const [table, where] of [
    ['usage_source_first_anchors', 'owner=? AND session_id=? AND EXISTS (SELECT 1 FROM temp.usage_turn_purge_targets t WHERE t.source=usage_source_first_anchors.source AND t.source_record_id=usage_source_first_anchors.source_record_id)'],
    ['usage_turn_attributions', 'owner=? AND session_id=? AND EXISTS (SELECT 1 FROM temp.usage_turn_purge_targets t WHERE t.source=usage_turn_attributions.source AND t.source_record_id=usage_turn_attributions.source_record_id)'],
  ]) if (tableExists(db, table)) ancillaryChanged += Number(db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(owner, sessionId).changes || 0);
  if (tableExists(db, 'usage_observations')) db.prepare(`DELETE FROM usage_observations WHERE owner=? AND session_id=? AND EXISTS (
    SELECT 1 FROM temp.usage_turn_purge_targets t WHERE t.source=usage_observations.source AND t.source_record_id=usage_observations.source_record_id
  )`).run(owner, sessionId);
  const turns = [...new Set(turnIds.map(String).filter(Boolean))];
  if (turns.length && tableExists(db, 'usage_turn_tasks')) {
    ancillaryChanged += Number(db.prepare(`UPDATE usage_turn_tasks SET judge_task_turn_id=NULL,judge_label=NULL,
      judge_probability=NULL,judge_model=NULL,decided_at_ms=NULL,membership_revision=membership_revision+1
      WHERE owner=? AND session_id=? AND turn_kind='human'
        AND (judge_task_turn_id IS NOT NULL OR judge_label IS NOT NULL OR judge_probability IS NOT NULL
          OR judge_model IS NOT NULL OR decided_at_ms IS NOT NULL)
        AND EXISTS (SELECT 1 FROM usage_turn_tasks deleted
          WHERE deleted.owner=usage_turn_tasks.owner AND deleted.session_id=usage_turn_tasks.session_id
            AND deleted.turn_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
            AND deleted.conversation_epoch=usage_turn_tasks.conversation_epoch
            AND (usage_turn_tasks.position_key COLLATE BINARY > deleted.position_key COLLATE BINARY
              OR (usage_turn_tasks.position_key COLLATE BINARY=deleted.position_key COLLATE BINARY
                AND usage_turn_tasks.turn_id COLLATE BINARY>deleted.turn_id COLLATE BINARY)))`).run(owner, sessionId, JSON.stringify(turns)).changes || 0);
    for (let offset = 0; offset < turns.length; offset += SQL_CHUNK) {
      const batch = turns.slice(offset, offset + SQL_CHUNK);
      ancillaryChanged += Number(db.prepare(`DELETE FROM usage_turn_tasks WHERE owner=? AND session_id=? AND turn_id IN (${batch.map(() => '?').join(',')})`).run(owner, sessionId, ...batch).changes || 0);
    }
  }
  return { deleted: before, ancillaryChanged };
}

function countUsageTurnPurgeTargets(db, { owner, sessionId } = {}) {
  if (!tableExists(db, 'usage_source_record_purge_fences')) return 0;
  return Number(db.prepare('SELECT COUNT(*) AS n FROM usage_source_record_purge_fences WHERE owner=? AND session_id=?').get(owner, sessionId)?.n || 0);
}

module.exports = { MAX_TARGETS, createUsageTurnPurgeTargets, deleteUsageTurnPurgeTargets, countUsageTurnPurgeTargets };
