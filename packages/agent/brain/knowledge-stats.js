'use strict';

// Usefulness as numbers. Read-only; each figure is one aggregate statement
// served by an index (the plans are asserted in tests-integration/brain.test.js). Raw
// `FROM knowledge` SQL stays in the storage layer (brain/).

const STATS_SQL = Object.freeze({
  by_status: "SELECT status, COUNT(*) AS n FROM knowledge WHERE status IN ('active', 'superseded') GROUP BY status",
  active_shape: "SELECT COUNT(*) AS total, COUNT(DISTINCT lower(trim(subject)) || '|' || lower(trim(predicate)) || '|' || lower(trim(object))) AS distinct_keys, SUM(CASE WHEN times_confirmed > 1 THEN 1 ELSE 0 END) AS confirmed FROM knowledge WHERE status = 'active'",
  recalls: "SELECT COUNT(*) AS recalls, COALESCE(SUM(used = 1), 0) AS used FROM knowledge_recall WHERE ts >= datetime('now', '-7 days')",
  added: 'SELECT COUNT(*) AS n FROM knowledge WHERE first_seen >= ?',
  confirmed: 'SELECT COUNT(*) AS n FROM knowledge WHERE last_confirmed >= ? AND times_confirmed > 1',
  cost: "SELECT SUM(cost_usd) AS usd FROM model_usage_ledger WHERE feature = 'knowledge-extraction' AND occurred_at >= datetime('now', '-7 days')",
});

function createKnowledgeStatsModule({ getDb }) {
  function getKnowledgeStats() {
    const d = getDb();
    const since = new Date(Date.now() - 7 * 86400000).toISOString(); // first_seen/last_confirmed are ISO strings
    const byStatus = Object.fromEntries(d.prepare(STATS_SQL.by_status).all().map((r) => [r.status, r.n]));
    const shape = d.prepare(STATS_SQL.active_shape).get();
    const rc = d.prepare(STATS_SQL.recalls).get();
    const added = d.prepare(STATS_SQL.added).get(since).n;
    const confirmed = d.prepare(STATS_SQL.confirmed).get(since).n;
    const hasLedger = d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'model_usage_ledger'").get();
    const usd = hasLedger ? d.prepare(STATS_SQL.cost).get().usd : null;
    const active = shape.total || 0;
    const divisor = added + confirmed;
    return {
      active,
      superseded: byStatus.superseded || 0,
      duplicates_exact: active - (shape.distinct_keys || 0),
      confirmed_ratio: active ? Number(((shape.confirmed || 0) / active).toFixed(3)) : 0,
      recalls_7d: rc.recalls,
      used_7d: rc.used,
      added_7d: added,
      confirmed_7d: confirmed,
      cost_per_new_fact_7d: divisor > 0 && usd != null ? Number((usd / divisor).toFixed(4)) : null,
    };
  }
  // Gold candidates for the recall eval (eval/knowledge-recall.js): active, confirmed, substantial objects.
  function listKnowledgeEvalRows() {
    return getDb().prepare(
      "SELECT id, subject, predicate, object FROM knowledge WHERE status = 'active' AND times_confirmed >= 1 AND length(object) >= 12 ORDER BY id LIMIT 5000"
    ).all();
  }

  return { getKnowledgeStats, listKnowledgeEvalRows };
}

module.exports = createKnowledgeStatsModule;
module.exports.STATS_SQL = STATS_SQL;
