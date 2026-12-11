'use strict';

const { createUsageStore } = require('./usage-store');

function _tableExists(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_observations'").get();
}

function purgePromptUsage(db, { owner, sessionIds = [], promptIds = [], turnIdsBySession = {}, contentGenerations = {} } = {}) {
  const sessions = [...new Set(sessionIds.map(String).filter(Boolean))];
  const prompts = [...new Set(promptIds.map(String).filter(Boolean))];
  if (!_tableExists(db) || !sessions.length || (!prompts.length && !Object.values(turnIdsBySession).some((ids) => Array.isArray(ids) && ids.length))) return;
  // Reporting is optional for legacy databases.  Delay the import to avoid the
  // reporting store's usage-store dependency during module initialization.
  const hasReporting = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_price_evidence'").get();
  const usage = hasReporting ? require('./usage-reporting-store').createUsageReportingStore(db, { owner }) : createUsageStore(db, { owner });
  for (const sessionId of sessions) usage.purge({ sessionId, promptIds: prompts, turnIds: turnIdsBySession[sessionId] || [], contentGeneration: contentGenerations[sessionId] ?? null });
}

function countPromptUsage(db, { owner, sessionIds = [], promptIds = [], turnIdsBySession = {} } = {}) {
  const sessions = [...new Set(sessionIds.map(String).filter(Boolean))];
  const prompts = [...new Set(promptIds.map(String).filter(Boolean))];
  if (!_tableExists(db) || !sessions.length) return 0;
  const chunkSize = 400;
  const hasTasks = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_prompt_tasks'").get();
  const hasSourceFences = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_source_record_purge_fences'").get();
  return sessions.reduce((total, sessionId) => {
    const turns = [...new Set((turnIdsBySession[sessionId] || []).map(String).filter(Boolean))];
    let promptHits = 0; let promptTasks = 0;
    for (let offset = 0; offset < prompts.length; offset += chunkSize) {
      const batch = prompts.slice(offset, offset + chunkSize); const marks = batch.map(() => '?').join(',');
      promptHits += Number(db.prepare(`SELECT COUNT(*) AS n FROM usage_observations WHERE owner=? AND session_id=? AND origin_prompt_id IN (${marks})`)
        .get(owner, sessionId, ...batch)?.n || 0);
      if (hasTasks) promptTasks += Number(db.prepare(`SELECT COUNT(*) AS n FROM usage_prompt_tasks WHERE owner=? AND session_id=? AND prompt_id IN (${marks})`).get(owner, sessionId, ...batch)?.n || 0);
    }
    const fenced = hasSourceFences ? db.prepare(`SELECT COUNT(*) AS n FROM usage_observations o JOIN usage_source_record_purge_fences f
      ON f.owner=o.owner AND f.session_id=o.session_id AND f.source=o.source AND f.source_record_id=o.source_record_id
      WHERE o.owner=? AND o.session_id=? AND (f.content_generation IS NULL OR o.content_generation IS NULL OR o.content_generation<=f.content_generation)`).get(owner, sessionId)?.n || 0 : 0;
    let attr = 0; let task = 0;
    for (let offset = 0; offset < turns.length; offset += chunkSize) {
      const batch = turns.slice(offset, offset + chunkSize); const marks = batch.map(() => '?').join(',');
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_turn_attributions'").get()) attr += Number(db.prepare(`SELECT COUNT(*) AS n FROM usage_turn_attributions a WHERE a.owner=? AND a.target_session_id=? AND a.attribution_revision=(
        SELECT MAX(x.attribution_revision) FROM usage_turn_attributions x WHERE x.owner=a.owner AND x.source=a.source
          AND x.source_record_id=a.source_record_id AND x.target_session_id=a.target_session_id
      ) AND a.turn_id IN (${marks})`).get(owner, sessionId, ...batch)?.n || 0);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_turn_tasks'").get()) task += Number(db.prepare(`SELECT COUNT(*) AS n FROM usage_turn_tasks WHERE owner=? AND session_id=? AND turn_id IN (${marks})`).get(owner, sessionId, ...batch)?.n || 0);
    }
    return total + promptHits + promptTasks + Number(fenced) + attr + task;
  }, 0);
}

function _resolvedUsageDb(db, resolveDb, defaultResolveDb) {
  return resolveDb ? resolveDb('usage_observations') : defaultResolveDb('usage_observations', db);
}

function purgeResolvedPromptUsage(db, { resolveDb, defaultResolveDb, secureDelete = false, ...options } = {}) {
  const usageDb = _resolvedUsageDb(db, resolveDb, defaultResolveDb);
  if (secureDelete) usageDb.pragma('secure_delete=ON');
  purgePromptUsage(usageDb, options);
}

function countResolvedPromptUsage(db, { resolveDb, defaultResolveDb, ...options } = {}) {
  return countPromptUsage(_resolvedUsageDb(db, resolveDb, defaultResolveDb), options);
}

module.exports = { purgePromptUsage, countPromptUsage, purgeResolvedPromptUsage, countResolvedPromptUsage };
