'use strict';

// Keyset reads over model_registry for the paged registry route
// (http/model-registry-list.js).
// Wired from brain.js with the same injected getDb as the models module.
// Pages are ordered by id in byte order (SQLite BINARY collation); no OFFSET.
function createModelRegistryPageModule({ getDb }) {
  function parseCapabilities(rows) {
    for (const row of rows) {
      if (row.capabilities) {
        try { row.capabilities = JSON.parse(row.capabilities); } catch { /* expected: legacy non-JSON capabilities text on this registry row; it is served as the raw string */ }
      }
    }
    return rows;
  }

  // Enabled rows only unless includeDisabled.
  function listModelRegistryPage({ afterId = '', limit, providerIds, includeDisabled = false }) {
    if (!Array.isArray(providerIds) || providerIds.length === 0) return [];
    const marks = providerIds.map(() => '?').join(', ');
    const rows = getDb().prepare(`
      SELECT mr.*, mp.name AS provider_name, mp.type AS provider_type
      FROM model_registry mr
      JOIN model_providers mp ON mp.id = mr.provider_id
      WHERE mr.id > ? AND mr.provider_id IN (${marks})${includeDisabled ? '' : ' AND mr.enabled = 1'}
      ORDER BY mr.id LIMIT ?
    `).all(afterId, ...providerIds, limit);
    return parseCapabilities(rows);
  }

  function countModelRegistry({ providerIds, includeDisabled = false }) {
    if (!Array.isArray(providerIds) || providerIds.length === 0) return 0;
    const marks = providerIds.map(() => '?').join(', ');
    return getDb().prepare(
      `SELECT COUNT(*) AS n FROM model_registry WHERE provider_id IN (${marks})${includeDisabled ? '' : ' AND enabled = 1'}`,
    ).get(...providerIds).n;
  }

  function listModelRegistryByIds(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return [];
    if (ids.length > 100) throw new RangeError('listModelRegistryByIds accepts at most 100 ids');
    const marks = ids.map(() => '?').join(', ');
    const rows = getDb().prepare(`
      SELECT mr.*, mp.name AS provider_name, mp.type AS provider_type
      FROM model_registry mr
      JOIN model_providers mp ON mp.id = mr.provider_id
      WHERE mr.id IN (${marks}) AND mr.enabled = 1
      ORDER BY mr.id
    `).all(...ids);
    return parseCapabilities(rows);
  }

  // model_facts keyset page: ordered by model_id in byte order, no OFFSET.
  // Rows are exactly what listModelFacts() returns (SELECT *).
  function listModelFactsPage({ afterModelId = '', limit }) {
    return getDb().prepare('SELECT * FROM model_facts WHERE model_id > ? ORDER BY model_id LIMIT ?').all(afterModelId, limit);
  }

  // One row per provider that has enabled registry rows, for the chat fallback
  // read op. first_model_id is the model_id of the enabled row with the LOWEST
  // rowid: that is the row listModelsByProvider's unordered
  // `WHERE provider_id = ? AND enabled = 1` returns first on SQLite in
  // practice (the provider_id index walks in rowid order within a provider).
  function listModelRegistryFallbackSummary() {
    return getDb().prepare(`
      SELECT mr.provider_id AS provider_id, COUNT(*) AS model_count,
             (SELECT f.model_id FROM model_registry f
               WHERE f.provider_id = mr.provider_id AND f.enabled = 1
               ORDER BY f.rowid LIMIT 1) AS first_model_id
        FROM model_registry mr
       WHERE mr.enabled = 1
       GROUP BY mr.provider_id
    `).all();
  }

  return {
    listModelRegistryPage, countModelRegistry, listModelRegistryByIds, listModelFactsPage, listModelRegistryFallbackSummary,
  };
}

module.exports = createModelRegistryPageModule;
