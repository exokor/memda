'use strict';

// Postgres twins of brain/model-registry-page.js. COLLATE "C" makes the id
// comparison and ORDER BY byte-ordered, matching SQLite's BINARY collation.
function createPgModelRegistryPageHandlers({ modelRegistrySelect }) {
  function parseCapabilities(rows) {
    for (const row of rows) { if (row.capabilities) { try { row.capabilities = JSON.parse(row.capabilities); } catch { /* expected: JSON.parse of model_registry.capabilities — a legacy plain-text value is returned as the raw string, matching brain/models.js */ } } }
    return rows;
  }
  return {
    async listModelRegistryPage(pool, [{ afterId = '', limit, providerIds, includeDisabled = false }]) {
      if (!Array.isArray(providerIds) || providerIds.length === 0) return [];
      const { rows } = await pool.query(
        `SELECT ${modelRegistrySelect('mr')}, mp.name AS provider_name, mp.type AS provider_type
           FROM memda.model_registry mr
           JOIN memda.model_providers mp ON mp.id = mr.provider_id
          WHERE mr.id COLLATE "C" > $1 AND mr.provider_id = ANY($2::text[])${includeDisabled ? '' : ' AND mr.enabled = 1'}
          ORDER BY mr.id COLLATE "C" LIMIT $3`,
        [afterId, providerIds, limit]);
      return parseCapabilities(rows);
    },
    async countModelRegistry(pool, [{ providerIds, includeDisabled = false }]) {
      if (!Array.isArray(providerIds) || providerIds.length === 0) return 0;
      const { rows } = await pool.query(
        `SELECT COUNT(*)::int AS n FROM memda.model_registry WHERE provider_id = ANY($1::text[])${includeDisabled ? '' : ' AND enabled = 1'}`,
        [providerIds]);
      return rows[0].n;
    },
    async listModelRegistryByIds(pool, [ids]) {
      if (!Array.isArray(ids) || ids.length === 0) return [];
      if (ids.length > 100) throw new RangeError('listModelRegistryByIds accepts at most 100 ids');
      const { rows } = await pool.query(
        `SELECT ${modelRegistrySelect('mr')}, mp.name AS provider_name, mp.type AS provider_type
           FROM memda.model_registry mr
           JOIN memda.model_providers mp ON mp.id = mr.provider_id
          WHERE mr.id = ANY($1::text[]) AND mr.enabled = 1
          ORDER BY mr.id COLLATE "C"`,
        [ids]);
      return parseCapabilities(rows);
    },
    async listModelFactsPage(pool, [{ afterModelId = '', limit }]) {
      const { rows } = await pool.query(
        'SELECT * FROM memda.model_facts WHERE model_id COLLATE "C" > $1 ORDER BY model_id COLLATE "C" LIMIT $2',
        [afterModelId, limit]);
      return rows;
    },
    // Postgres has no rowid, so first_model_id is the model_id of the enabled
    // row with the lexicographically smallest id under COLLATE "C" (SQLite uses
    // the lowest rowid; both are a stable "first enabled row" of the provider).
    async listModelRegistryFallbackSummary(pool) {
      const { rows } = await pool.query(
        `SELECT provider_id, COUNT(*)::int AS model_count,
                (ARRAY_AGG(model_id ORDER BY id COLLATE "C"))[1] AS first_model_id
           FROM memda.model_registry
          WHERE enabled = 1
          GROUP BY provider_id`);
      return rows;
    },
  };
}

module.exports = { createPgModelRegistryPageHandlers };
