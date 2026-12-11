// @a4-section pg-backend/handlers-h mode=object (69 members of object HANDLERS) -- moved verbatim from ../pg-backend.js (V lines 11101-12232) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let HANDLERS, PG_VALID_ROUTE_POLICIES, analysisRunSelect, entityEditDistance, entitySelect, insightGroupSelect,
  insightRecommendationSelect, insightSkillSelect, knowledgeSelect, modelProviderEnabledSelect,
  modelProviderListSelect, modelProviderSelect, modelRegistrySelect, normScrollbackIdentity,
  pgCanonicalRateOrNull, pgCurrentHostedInstanceId, pgDomainOutboxEntryIsLocal, pgEnsureHostedPrimarySchema,
  pgFiniteNumberOrNull, pgHostedToken, pgLikePattern, pgMessageTextForFts, pgRepairDeferredLinks,
  pgResolveCtmColumn, pgSearchSnippet, pgSearchTerms, pgSessionConversationFromCanonicalRows,
  pgSessionMessagesArray, pgSyncEntityLastShippedAt, pgSyncFeatureEnabled, pgSyncOutboxCreatedBefore,
  pgValidAuthMethods, providerKey, scrollbackIdentitySelect, sessionAnalysisSelect, smrDedupeMessages,
  sortModelProvidersByRoutePolicyPg, withPgTx;
srv.$mirrors({
  HANDLERS: (v) => { HANDLERS = v; }, PG_VALID_ROUTE_POLICIES: (v) => { PG_VALID_ROUTE_POLICIES = v; },
  analysisRunSelect: (v) => { analysisRunSelect = v; }, entityEditDistance: (v) => { entityEditDistance = v; },
  entitySelect: (v) => { entitySelect = v; }, insightGroupSelect: (v) => { insightGroupSelect = v; },
  insightRecommendationSelect: (v) => { insightRecommendationSelect = v; },
  insightSkillSelect: (v) => { insightSkillSelect = v; }, knowledgeSelect: (v) => { knowledgeSelect = v; },
  modelProviderEnabledSelect: (v) => { modelProviderEnabledSelect = v; },
  modelProviderListSelect: (v) => { modelProviderListSelect = v; },
  modelProviderSelect: (v) => { modelProviderSelect = v; },
  modelRegistrySelect: (v) => { modelRegistrySelect = v; },
  normScrollbackIdentity: (v) => { normScrollbackIdentity = v; },
  pgCanonicalRateOrNull: (v) => { pgCanonicalRateOrNull = v; },
  pgCurrentHostedInstanceId: (v) => { pgCurrentHostedInstanceId = v; },
  pgDomainOutboxEntryIsLocal: (v) => { pgDomainOutboxEntryIsLocal = v; },
  pgEnsureHostedPrimarySchema: (v) => { pgEnsureHostedPrimarySchema = v; },
  pgFiniteNumberOrNull: (v) => { pgFiniteNumberOrNull = v; }, pgHostedToken: (v) => { pgHostedToken = v; },
  pgLikePattern: (v) => { pgLikePattern = v; }, pgMessageTextForFts: (v) => { pgMessageTextForFts = v; },
  pgRepairDeferredLinks: (v) => { pgRepairDeferredLinks = v; },
  pgResolveCtmColumn: (v) => { pgResolveCtmColumn = v; }, pgSearchSnippet: (v) => { pgSearchSnippet = v; },
  pgSearchTerms: (v) => { pgSearchTerms = v; },
  pgSessionConversationFromCanonicalRows: (v) => { pgSessionConversationFromCanonicalRows = v; },
  pgSessionMessagesArray: (v) => { pgSessionMessagesArray = v; },
  pgSyncEntityLastShippedAt: (v) => { pgSyncEntityLastShippedAt = v; },
  pgSyncFeatureEnabled: (v) => { pgSyncFeatureEnabled = v; },
  pgSyncOutboxCreatedBefore: (v) => { pgSyncOutboxCreatedBefore = v; },
  pgValidAuthMethods: (v) => { pgValidAuthMethods = v; }, providerKey: (v) => { providerKey = v; },
  scrollbackIdentitySelect: (v) => { scrollbackIdentitySelect = v; },
  sessionAnalysisSelect: (v) => { sessionAnalysisSelect = v; },
  smrDedupeMessages: (v) => { smrDedupeMessages = v; },
  sortModelProvidersByRoutePolicyPg: (v) => { sortModelProvidersByRoutePolicyPg = v; },
  withPgTx: (v) => { withPgTx = v; },
});
srv.$members(() => ({
// @a4-prelude-end
  async deleteCtmSession(pool, [ctmSessionId]) {
    const agentRows = (await pool.query(
      'SELECT agent_session_id, jsonl_path FROM ctm.agent_sessions WHERE ctm_session_id = $1', [ctmSessionId])).rows;
    const sourceIds = [ctmSessionId, ...agentRows.map((r) => r.agent_session_id).filter(Boolean)]
      .filter((value, index, arr) => value && arr.indexOf(value) === index);
    const jsonlPaths = agentRows.map((r) => r.jsonl_path).filter(Boolean);
    for (const [table, idColumn] of [['startup_tasks', 'ctm_session_id'], ['scrollback_log', 'ctm_session_id'], ['prompt_queues', 'ctm_session_id'], ['runtime_tasks', 'ctm_session_id']]) {
      const column = await pgResolveCtmColumn(pool, table, idColumn);
      if (column) await pool.query(`DELETE FROM ctm.${table} WHERE ${column} = $1`, [ctmSessionId]);
    }
    if (sourceIds.length) {
      for (const [table, idColumn] of [
        ['session_messages', 'ctm_session_id'],
        ['session_message_rows', 'ctm_session_id'],
        ['session_analyses', 'ctm_session_id'],
        ['transcript_events', 'ctm_session_id'],
        ['transcript_row_backfill_cursors', 'ctm_session_id'],
      ]) {
        const column = await pgResolveCtmColumn(pool, table, idColumn);
        if (column) await pool.query(`DELETE FROM ctm.${table} WHERE ${column} = ANY($1::text[])`, [sourceIds]);
      }
      const transcriptOwnerColumn = await pgResolveCtmColumn(pool, 'transcript_files', 'ctm_session_id');
      if (transcriptOwnerColumn) {
        // Match SQLite ownership semantics: retain a transcript already relinked
        // to another owner even if an old agent id happens to match.
        await pool.query(`DELETE FROM ctm.transcript_files WHERE ${transcriptOwnerColumn} = $1`, [ctmSessionId]);
      }
    }
    // schema-port drops the SQLite FK (agent_sessions → ctm_sessions ON DELETE CASCADE),
    // so the child agent rows must be removed explicitly to match the SQLite cascade.
    await pool.query('DELETE FROM ctm.agent_sessions WHERE ctm_session_id = $1', [ctmSessionId]);
    await pool.query('DELETE FROM ctm.ctm_sessions WHERE id = $1', [ctmSessionId]);
    return jsonlPaths;
  },
  // deleteAgentSessionForCtm / deleteAgentSessionIdentity / clearScrollbackIdentities are each
  // defined ONCE, later in this object: identical earlier duplicates (the later key won at runtime)
  // were removed, as memda-oss's pg-backend-handlers-keys test requires.
  // reapGhostSessions is defined ONCE, later in this object (the hosted-primary variant
  // with pgEnsureHostedPrimarySchema). An earlier duplicate here — a duplicate-key
  // casualty of a branch merge — was removed: the later key silently won at runtime,
  // and the duplicate OP_META entry it came with dropped `requiresPg` and broke the
  // storage-coverage inventory.
  // --- entities ---
  async insertEntity(pool, [input = {}, forcedId]) {
    const { canonical_name, entity_type, aliases, properties } = input;
    if (!canonical_name) throw new Error('Entity requires canonical_name');
    if (!entity_type) throw new Error('Entity requires entity_type');
    const id = forcedId != null ? String(forcedId) : require('crypto').randomUUID();
    await pool.query(
      `INSERT INTO memda.entities (id, canonical_name, entity_type, aliases, properties, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))`,
      [id, canonical_name, entity_type, aliases || null, properties || null],
    );
    return { id };
  },

  async getEntity(pool, [id]) {
    const { rows } = await pool.query(`SELECT ${entitySelect('e')} FROM memda.entities e WHERE e.id = $1`, [id]);
    return rows[0] || null;
  },

  async getEntityGraph(pool, [entityId, depth = 2]) {
    const nodes = new Map();
    const edges = [];
    const visited = new Set();
    const queue = [{ id: entityId, d: 0 }];
    const maxDepth = Math.max(0, Number(depth) || 0);
    while (queue.length > 0) {
      const { id, d } = queue.shift();
      if (visited.has(id) || d > maxDepth) continue;
      visited.add(id);
      const entity = await HANDLERS.getEntity(pool, [id]);
      if (!entity) continue;
      nodes.set(id, entity);
      const asSubject = await pool.query(
        `SELECT ${knowledgeSelect('k')}
           FROM memda.knowledge k
          WHERE k.subject_entity_id = $1 AND k.status = 'active'`,
        [id],
      );
      const asObject = await pool.query(
        `SELECT ${knowledgeSelect('k')}
           FROM memda.knowledge k
          WHERE k.object_entity_id = $1 AND k.status = 'active'`,
        [id],
      );
      for (const k of asSubject.rows) {
        edges.push({ from: id, to: k.object_entity_id, predicate: k.predicate, knowledge_id: k.id });
        if (k.object_entity_id && !visited.has(k.object_entity_id) && d + 1 <= maxDepth) queue.push({ id: k.object_entity_id, d: d + 1 });
      }
      for (const k of asObject.rows) {
        edges.push({ from: k.subject_entity_id, to: id, predicate: k.predicate, knowledge_id: k.id });
        if (k.subject_entity_id && !visited.has(k.subject_entity_id) && d + 1 <= maxDepth) queue.push({ id: k.subject_entity_id, d: d + 1 });
      }
    }
    return { nodes: Array.from(nodes.values()), edges: edges.filter((e) => e.from && e.to) };
  },

  async findEntity(pool, [name]) {
    if (!name) return null;
    const lower = name.toLowerCase().trim();
    const { rows } = await pool.query(
      `SELECT ${entitySelect('e')} FROM memda.entities e WHERE LOWER(e.canonical_name) = $1`,
      [lower],
    );
    return rows[0] || null;
  },

  // Faithful port of brain.js findEntityFuzzy: exact canonical → alias exact scan
  // → LIKE substring (LIMIT 1) → Levenshtein typo fallback. Scenarios are seeded so
  // each stage matches at most one row, keeping the LIMIT-1 / first-min-distance
  // choice deterministic across engines (neither engine imposes a row order).
  async findEntityFuzzy(pool, [name, maxDistance = 2]) {
    if (!name) return null;
    const lower = name.toLowerCase().trim();
    const exactRes = await pool.query(
      `SELECT ${entitySelect('e')} FROM memda.entities e WHERE LOWER(e.canonical_name) = $1`,
      [lower],
    );
    if (exactRes.rows[0]) return exactRes.rows[0];
    // Alias exact match (aliases is JSON stored as TEXT).
    const { rows: aliasRows } = await pool.query('SELECT id, aliases FROM memda.entities WHERE aliases IS NOT NULL');
    for (const e of aliasRows) {
      try {
        const aliases = JSON.parse(e.aliases);
        if (Array.isArray(aliases) && aliases.some((a) => a.toLowerCase().trim() === lower)) {
          const { rows } = await pool.query(`SELECT ${entitySelect('e')} FROM memda.entities e WHERE e.id = $1`, [e.id]);
          return rows[0] || null;
        }
      } catch { /* expected: JSON.parse of entities.aliases — a malformed alias blob skips that entity, exactly as brain.js findEntity does; the LIKE match below still runs */ }
    }
    // LIKE substring match.
    const { rows: likeRows } = await pool.query(
      `SELECT ${entitySelect('e')} FROM memda.entities e WHERE LOWER(e.canonical_name) LIKE $1 LIMIT 1`,
      [`%${lower}%`],
    );
    if (likeRows[0]) return likeRows[0];
    // Levenshtein fuzzy match (typos).
    if (lower.length >= 3) {
      const { rows: candidates } = await pool.query('SELECT id, canonical_name FROM memda.entities');
      let bestId = null;
      let bestDist = maxDistance + 1;
      for (const e of candidates) {
        const cn = (e.canonical_name || '').toLowerCase().trim();
        if (Math.abs(cn.length - lower.length) > maxDistance) continue;
        const dist = entityEditDistance(lower, cn);
        if (dist > 0 && dist <= maxDistance && dist < bestDist) {
          bestId = e.id;
          bestDist = dist;
        }
      }
      if (bestId) {
        const { rows } = await pool.query(`SELECT ${entitySelect('e')} FROM memda.entities e WHERE e.id = $1`, [bestId]);
        return rows[0] || null;
      }
    }
    return null;
  },

  // Repoint every knowledge reference from removeId → keepId, union the aliases
  // (plus the removed entity's canonical_name), then delete the source — all in one
  // transaction, mirroring brain.js mergeEntities exactly. Returns the same
  // { merged, kept, removed, aliases } summary object for exact parity.
  async mergeEntities(pool, [keepId, removeId]) {
    return withPgTx(pool, async (client) => {
      const keepRes = await client.query(`SELECT ${entitySelect('e')} FROM memda.entities e WHERE e.id = $1`, [keepId]);
      const removeRes = await client.query(`SELECT ${entitySelect('e')} FROM memda.entities e WHERE e.id = $1`, [removeId]);
      const keep = keepRes.rows[0];
      const remove = removeRes.rows[0];
      if (!keep || !remove) throw new Error('Both entities must exist');
      let keepAliases = [];
      let removeAliases = [];
      try { keepAliases = JSON.parse(keep.aliases || '[]'); } catch { /* expected: JSON.parse of the kept entity's aliases — a malformed blob contributes no aliases, exactly as brain.js mergeEntities does */ }
      try { removeAliases = JSON.parse(remove.aliases || '[]'); } catch { /* expected: JSON.parse of the removed entity's aliases — a malformed blob contributes no aliases, exactly as brain.js mergeEntities does */ }
      const mergedAliases = [...new Set([...keepAliases, ...removeAliases, remove.canonical_name])];
      await client.query(
        `UPDATE memda.entities SET aliases = $1, updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE id = $2`,
        [JSON.stringify(mergedAliases), keepId],
      );
      await client.query('UPDATE memda.knowledge SET subject_entity_id = $1 WHERE subject_entity_id = $2', [keepId, removeId]);
      await client.query('UPDATE memda.knowledge SET object_entity_id = $1 WHERE object_entity_id = $2', [keepId, removeId]);
      await client.query('DELETE FROM memda.entities WHERE id = $1', [removeId]);
      return { merged: true, kept: keepId, removed: removeId, aliases: mergedAliases };
    });
  },
  // --- insight_groups, insight_skills, insight_recommendations ---
  async replaceInsightGroups(pool, [groups = []]) {
    return withPgTx(pool, async (client) => {
      await client.query('DELETE FROM ctm.insight_groups');
      for (const g of groups) {
        await client.query(
          `INSERT INTO ctm.insight_groups (name, description, category, is_internal, session_ids, session_count, generated_at)
           VALUES ($1, $2, $3, $4, $5, $6, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))`,
          [g.name, g.description || '', g.category || '', g.is_internal ? 1 : 0,
            JSON.stringify(g.session_ids || []), g.count || g.session_count || 0],
        );
      }
      return undefined;
    });
  },
  async listInsightGroups(pool, [includeInternal]) {
    const where = includeInternal ? '' : 'WHERE g.is_internal = 0 ';
    const { rows } = await pool.query(
      `SELECT ${insightGroupSelect('g')} FROM ctm.insight_groups g ${where}ORDER BY g.session_count DESC`);
    return rows;
  },
  async replaceInsightSkills(pool, [skills = []]) {
    return withPgTx(pool, async (client) => {
      await client.query('DELETE FROM ctm.insight_skills');
      for (const s of skills) {
        await client.query(
          `INSERT INTO ctm.insight_skills (name, title, description, trigger_pattern, category, is_internal, based_on, priority, example_sessions, generated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))`,
          [s.name, s.title || '', s.description || '', s.trigger || s.trigger_pattern || '',
            s.category || '', s.is_internal ? 1 : 0, JSON.stringify(s.based_on || []),
            s.priority || 'low', JSON.stringify(s.example_sessions || [])],
        );
      }
      return undefined;
    });
  },
  async listInsightSkills(pool, [includeInternal]) {
    const where = includeInternal ? '' : 'WHERE s.is_internal = 0 ';
    const { rows } = await pool.query(
      `SELECT ${insightSkillSelect('s')} FROM ctm.insight_skills s ${where}ORDER BY s.priority DESC`);
    return rows;
  },
  async replaceInsightRecommendations(pool, [recs = []]) {
    return withPgTx(pool, async (client) => {
      await client.query('DELETE FROM ctm.insight_recommendations');
      for (const r of recs) {
        await client.query(
          `INSERT INTO ctm.insight_recommendations (type, category, title, description, evidence, impact, actionable, generated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))`,
          [r.type, r.category || '', r.title, r.description || '',
            JSON.stringify(r.evidence || {}), r.impact || 'medium', r.actionable || ''],
        );
      }
      return undefined;
    });
  },
  async listInsightRecommendations(pool) {
    const { rows } = await pool.query(
      `SELECT ${insightRecommendationSelect('r')} FROM ctm.insight_recommendations r ORDER BY r.impact DESC`);
    return rows;
  },
  // --- model_providers, model_registry ---
  async upsertModelProvider(pool, [input = {}]) {
    const { id, name, type, baseUrl, apiKeyEncrypted, customHeaders, enabled } = input;
    if (!id || !name || !type) throw new Error('Provider requires id, name, type');
    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO memda.model_providers
         (id, name, type, base_url, api_key_encrypted, custom_headers, auth_method, enabled, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'api_key', $7, $8, $8)
       ON CONFLICT (id) DO UPDATE SET
         name = excluded.name, type = excluded.type, base_url = excluded.base_url,
         api_key_encrypted = excluded.api_key_encrypted, custom_headers = excluded.custom_headers,
         enabled = excluded.enabled, updated_at = excluded.updated_at`,
      [id, name, type, baseUrl || null, apiKeyEncrypted ? providerKey.sealProviderKey(apiKeyEncrypted) : null, customHeaders || null,
        enabled !== undefined ? (enabled ? 1 : 0) : 1, now],
    );
    return undefined; // brain.js upsertModelProvider returns undefined
  },
  async getModelProvider(pool, [id]) {
    const { rows } = await pool.query(
      `SELECT ${modelProviderSelect('p')} FROM memda.model_providers p WHERE p.id = $1`, [id]);
    return providerKey.openProviderRow(rows[0]) || null;
  },
  async getModelProviderWithKey(pool, [id]) {
    const { rows } = await pool.query(
      `SELECT ${modelProviderSelect('p')} FROM memda.model_providers p WHERE p.id = $1`, [id]);
    return providerKey.openProviderRow(rows[0]) || null;
  },
  async listModelProviders(pool) {
    const { rows } = await pool.query(
      `SELECT ${modelProviderListSelect('p')} FROM memda.model_providers p ORDER BY p.name`);
    return rows;
  },
  async listEnabledProviders(pool) {
    const { rows } = await pool.query(
      `SELECT ${modelProviderEnabledSelect('p')} FROM memda.model_providers p WHERE p.enabled = 1 ORDER BY p.name`);
    return rows;
  },
  async getProviderByType(pool, [type]) {
    const { rows } = await pool.query(
      `SELECT ${modelProviderSelect('p')} FROM memda.model_providers p
        WHERE p.type = $1 AND p.enabled = 1
        ORDER BY CASE WHEN p.api_key_encrypted IS NOT NULL AND p.api_key_encrypted != '' THEN 0 ELSE 1 END,
                 p.updated_at DESC
        LIMIT 1`, [type]);
    return providerKey.openProviderRow(rows[0]) || null;
  },
  async getPreferredModelProviderForType(pool, [type]) {
    const providerType = String(type || '').trim().toLowerCase();
    if (!providerType) return null;
    const { rows } = await pool.query(
      `SELECT ${modelProviderSelect('p')} FROM memda.model_providers p WHERE p.type = $1 AND p.enabled = 1`,
      [providerType]);
    if (!rows.length) return null;
    const kv = await pool.query('SELECT value FROM memda.kv_store WHERE key = $1',
      [`model_provider_route_policy:${providerType}`]);
    const rawPolicy = kv.rows.length ? kv.rows[0].value : 'auto';
    const policy = PG_VALID_ROUTE_POLICIES.has(rawPolicy) ? rawPolicy : 'auto';
    return sortModelProvidersByRoutePolicyPg(rows.map((row) => providerKey.openProviderRow(row)), policy)[0] || null;
  },
  async setProviderAuthMethod(pool, [type, method]) {
    if (!pgValidAuthMethods().includes(method)) {
      throw new Error(`Invalid auth_method: ${method}. Must be one of: ${pgValidAuthMethods().join(', ')}`);
    }
    const result = await pool.query(
      `UPDATE memda.model_providers SET auth_method = $1, updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE type = $2`,
      [method, type]);
    return result.rowCount || 0; // brain.js returns .changes (updated row count)
  },
  async getProviderAuthMethod(pool, [type]) {
    const { rows } = await pool.query(
      'SELECT auth_method FROM memda.model_providers WHERE type = $1 LIMIT 1', [type]);
    return (rows[0] && rows[0].auth_method) || null;
  },
  async enableModelProviderByType(pool, [type]) {
    if (!type) throw new Error('Provider type required');
    const upd = await pool.query(
      `UPDATE memda.model_providers SET enabled = 1, updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE type = $1`,
      [type]);
    const getKvPg = async (key) => {
      const result = await pool.query('SELECT value FROM memda.kv_store WHERE key = $1', [key]);
      return result.rows.length ? result.rows[0].value : null;
    };
    return {
      type,
      enabled: upd.rowCount || 0,
      default_provider: (await getKvPg('memda_provider')) || null,
      default_model: (await getKvPg('memda_model')) || null,
    };
  },
  async disableModelProviderByType(pool, [type]) {
    if (!type) throw new Error('Provider type required');
    const upd = await pool.query(
      `UPDATE memda.model_providers SET enabled = 0, updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE type = $1`,
      [type]);
    const changes = upd.rowCount || 0;
    const setKvPg = (key, value) => pool.query(
      `INSERT INTO memda.kv_store (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, [key, value]);
    const getKvPg = async (key) => {
      const r = await pool.query('SELECT value FROM memda.kv_store WHERE key = $1', [key]);
      return r.rows.length ? r.rows[0].value : null;
    };
    let fallback = null;
    if ((await getKvPg('memda_provider')) === type) {
      const en = await pool.query(
        `SELECT ${modelProviderEnabledSelect('p')} FROM memda.model_providers p WHERE p.enabled = 1 ORDER BY p.name`);
      if (en.rows.length > 0) {
        fallback = en.rows[0];
        await setKvPg('memda_provider', fallback.type);
        const fallbackModel = await getKvPg(`memda_model_${fallback.type}`);
        if (fallbackModel) await setKvPg('memda_model', fallbackModel);
      }
    }
    return {
      type,
      disabled: changes,
      fallback_provider: fallback ? fallback.type : null,
      default_provider: (await getKvPg('memda_provider')) || null,
      default_model: (await getKvPg('memda_model')) || null,
    };
  },
  async deleteModelProvider(pool, [id]) {
    return withPgTx(pool, async (q) => { await q.query('DELETE FROM memda.model_routing_policy_routes WHERE provider_id = $1', [id]); return (await q.query('DELETE FROM memda.model_providers WHERE id = $1', [id])).rowCount || 0; }); // brain.js returns .changes; its fallback-list routes go in the same tx
  },
  async upsertModelRegistryEntry(pool, [input = {}]) {
    const { id, providerId, modelId, displayName, capabilities, enabled, isFineTuned, source, verificationStatus,
      lastSeenAt, gatewayType } = input;
    if (!id || !providerId || !modelId || !displayName) throw new Error('Registry entry requires id, providerId, modelId, displayName');
    const caps = (Array.isArray(capabilities) || (capabilities && typeof capabilities === 'object'))
      ? JSON.stringify(capabilities) : (capabilities || '[]');
    // Presence-bound: an absent key binds NULL, never a default, so the ON
    // CONFLICT COALESCE below can tell "caller didn't say" from "caller said
    // null/0" and leave an already-enriched row alone (write gate).
    // Mirrors
    // brain/models.js's upsertModelRegistryEntry -- keep both in sync.
    const costPer1mInput = 'costPer1mInput' in input ? pgCanonicalRateOrNull(input.costPer1mInput) : null;
    const costPer1mOutput = 'costPer1mOutput' in input ? pgCanonicalRateOrNull(input.costPer1mOutput) : null;
    const costPer1mCacheRead = 'costPer1mCacheRead' in input ? pgCanonicalRateOrNull(input.costPer1mCacheRead) : null;
    const costPer1mCacheWrite = 'costPer1mCacheWrite' in input ? pgCanonicalRateOrNull(input.costPer1mCacheWrite) : null;
    const maxContextTokens = 'maxContextTokens' in input ? (Number.isFinite(input.maxContextTokens) ? input.maxContextTokens : null) : null;
    const maxOutputTokens = 'maxOutputTokens' in input ? (Number.isFinite(input.maxOutputTokens) ? input.maxOutputTokens : null) : null;
    const speedTier = 'speedTier' in input ? (Number.isFinite(input.speedTier) ? input.speedTier : null) : null;
    const isFineTunedBound = 'isFineTuned' in input ? (isFineTuned ? 1 : 0) : null;
    const enabledBound = enabled === undefined ? null : (enabled ? 1 : 0);
    const boundSource = source ?? null;
    const boundVerificationStatus = verificationStatus ?? null;
    // NOTE: `excluded.col` reflects the VALUES(...) tuple AFTER its own
    // expressions are evaluated -- for a column whose VALUES()-side
    // expression is COALESCE($n, <fresh-row default>), `excluded.col` is
    // therefore ALREADY the default, never the raw omitted-or-not
    // parameter. So speed_tier/enabled/is_fine_tuned/source/
    // verification_status bind their raw value a SECOND time ($19-$23),
    // used directly in the SET clause instead of through `excluded`. See
    // the identical note on brain/models.js's upsertModelRegistryEntry.
    await pool.query(
      `INSERT INTO memda.model_registry
         (id, provider_id, model_id, display_name, capabilities, cost_per_1m_input, cost_per_1m_output,
          cost_per_1m_cache_read, cost_per_1m_cache_write, max_context_tokens, max_output_tokens,
          speed_tier, enabled, is_fine_tuned, source, verification_status, last_seen_at, gateway_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, COALESCE($12, 3), COALESCE($13, 1), COALESCE($14, 0), COALESCE($15, 'catalog'), COALESCE($16, 'verified'), $17, $18)
       ON CONFLICT (id) DO UPDATE SET
         provider_id = excluded.provider_id, model_id = excluded.model_id,
         display_name = excluded.display_name, capabilities = excluded.capabilities,
         cost_per_1m_input = COALESCE(excluded.cost_per_1m_input, memda.model_registry.cost_per_1m_input),
         cost_per_1m_output = COALESCE(excluded.cost_per_1m_output, memda.model_registry.cost_per_1m_output),
         cost_per_1m_cache_read = COALESCE(excluded.cost_per_1m_cache_read, memda.model_registry.cost_per_1m_cache_read),
         cost_per_1m_cache_write = COALESCE(excluded.cost_per_1m_cache_write, memda.model_registry.cost_per_1m_cache_write),
         max_context_tokens = COALESCE(excluded.max_context_tokens, memda.model_registry.max_context_tokens),
         max_output_tokens = COALESCE(excluded.max_output_tokens, memda.model_registry.max_output_tokens),
         speed_tier = COALESCE($19, memda.model_registry.speed_tier),
         enabled = COALESCE($20, memda.model_registry.enabled),
         is_fine_tuned = COALESCE($21, memda.model_registry.is_fine_tuned),
         source = COALESCE($22, memda.model_registry.source, 'catalog'),
         verification_status = COALESCE($23, memda.model_registry.verification_status, 'verified'),
         last_seen_at = COALESCE(excluded.last_seen_at, memda.model_registry.last_seen_at),
         gateway_type = COALESCE(excluded.gateway_type, memda.model_registry.gateway_type)`,
      [id, providerId, modelId, displayName, caps,
        costPer1mInput, costPer1mOutput, costPer1mCacheRead, costPer1mCacheWrite,
        maxContextTokens, maxOutputTokens,
        speedTier, enabledBound, isFineTunedBound,
        boundSource, boundVerificationStatus, lastSeenAt || null, gatewayType || null,
        speedTier, enabledBound, isFineTunedBound, boundSource, boundVerificationStatus],
    );
    return undefined; // brain.js upsertModelRegistryEntry returns undefined
  },
  async clearModelRegistryOverrides(pool, [id, columns]) {
    if (!id) throw new Error('clearModelRegistryOverrides requires id');
    const cols = Array.isArray(columns) ? columns : [];
    if (cols.length === 0) throw new Error('clearModelRegistryOverrides requires at least one column');
    const allowed = ['max_context_tokens', 'max_output_tokens', 'cost_per_1m_input', 'cost_per_1m_output',
      'cost_per_1m_cache_read', 'cost_per_1m_cache_write', 'speed_tier', 'is_fine_tuned'];
    for (const col of cols) {
      if (!allowed.includes(col)) throw new Error(`clearModelRegistryOverrides: unknown column "${col}"`);
    }
    const setClause = cols.map((col) => `${col} = NULL`).join(', ');
    const result = await pool.query(`UPDATE memda.model_registry SET ${setClause} WHERE id = $1`, [id]);
    return result.rowCount || 0;
  },
  async getModelRegistryEntry(pool, [id]) {
    const { rows } = await pool.query(
      `SELECT ${modelRegistrySelect('r')} FROM memda.model_registry r WHERE r.id = $1`, [id]);
    const row = rows[0];
    if (row && row.capabilities) { try { row.capabilities = JSON.parse(row.capabilities); } catch { /* expected: JSON.parse of model_registry.capabilities — a legacy plain-text value is returned as the raw string, matching brain/models.js getModelRegistryEntry */ } }
    return row || null;
  },
  async listModelsByProvider(pool, [providerId]) {
    const { rows } = await pool.query(
      `SELECT ${modelRegistrySelect('r')} FROM memda.model_registry r WHERE r.provider_id = $1 AND r.enabled = 1`,
      [providerId]);
    for (const row of rows) { if (row.capabilities) { try { row.capabilities = JSON.parse(row.capabilities); } catch { /* expected: JSON.parse of model_registry.capabilities — a legacy plain-text value is returned as the raw string, matching brain/models.js */ } } }
    return rows;
  },
  async listModelCountsByProvider(pool) {
    const { rows } = await pool.query(
      `SELECT provider_id, COUNT(*)::int AS model_count FROM memda.model_registry WHERE enabled = 1 GROUP BY provider_id`);
    return rows;
  },
  async listAllModels(pool) {
    const { rows } = await pool.query(
      `SELECT ${modelRegistrySelect('mr')}, mp.name AS provider_name, mp.type AS provider_type
         FROM memda.model_registry mr
         JOIN memda.model_providers mp ON mr.provider_id = mp.id
        ORDER BY mp.name, mr.display_name`);
    for (const row of rows) { if (row.capabilities) { try { row.capabilities = JSON.parse(row.capabilities); } catch { /* expected: JSON.parse of model_registry.capabilities — a legacy plain-text value is returned as the raw string, matching brain/models.js */ } } }
    return rows;
  },
  async deleteModelRegistryEntry(pool, [id]) {
    const result = await pool.query('DELETE FROM memda.model_registry WHERE id = $1', [id]);
    return result.rowCount || 0; // brain.js returns .changes (deleted row count)
  },
  async deleteModelRegistryByProvider(pool, [providerId]) {
    const result = await pool.query('DELETE FROM memda.model_registry WHERE provider_id = $1', [providerId]);
    return result.rowCount || 0; // brain.js returns .changes (deleted row count)
  },
  // --- model_facts ---
  // The one home for model FACTS (context window, cost) — separate from
  // model_registry's ROUTE rows above. PG twin of brain/models.js's
  // upsertModelFacts/getModelFacts/listModelFacts/countModelFacts (
  // PgBackend has no generic dispatch-to-brain.js
  // fallback the way SqliteBackend does, so every brain op needs an
  // explicit HANDLERS entry or a PG-backed deployment fails at runtime).
  //
  // ON CONFLICT rules mirrored EXACTLY from the SQLite ON CONFLICT in
  // brain/models.js's upsertModelFacts (extended
  // from litellm-only to EVERY automated source): a 'manual' row's fields
  // are never overwritten by an incoming 'litellm' OR 'provider-api' write;
  // a 'provider-api' row's context_window specifically is not overwritten
  // by an incoming 'litellm' write (provider-api outranks litellm for
  // context). Everything else updates normally. Enforced here (not in the
  // caller) so the rule holds no matter who calls upsertModelFacts.
  async upsertModelFacts(pool, [row = {}]) {
    const {
      model_id: modelId,
      vendor,
      context_window: contextWindow,
      max_output_tokens: maxOutputTokens,
      cost_per_1m_input: costPer1mInput,
      cost_per_1m_output: costPer1mOutput,
      cost_per_1m_cache_read: costPer1mCacheRead,
      cost_per_1m_cache_write: costPer1mCacheWrite,
      source,
      source_key: sourceKey,
      fetched_at: fetchedAt,
    } = row;
    if (!modelId) throw new Error('upsertModelFacts requires model_id');
    if (!source) throw new Error('upsertModelFacts requires source');
    await pool.query(
      `INSERT INTO memda.model_facts
         (model_id, vendor, context_window, max_output_tokens, cost_per_1m_input, cost_per_1m_output,
          cost_per_1m_cache_read, cost_per_1m_cache_write, source, source_key, fetched_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
       ON CONFLICT (model_id) DO UPDATE SET
         vendor = CASE
           WHEN memda.model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN memda.model_facts.vendor
           ELSE excluded.vendor END,
         context_window = CASE
           WHEN memda.model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN memda.model_facts.context_window
           WHEN memda.model_facts.source = 'provider-api' AND excluded.source = 'litellm' THEN memda.model_facts.context_window
           ELSE excluded.context_window END,
         max_output_tokens = CASE
           WHEN memda.model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN memda.model_facts.max_output_tokens
           ELSE excluded.max_output_tokens END,
         cost_per_1m_input = CASE
           WHEN memda.model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN memda.model_facts.cost_per_1m_input
           ELSE excluded.cost_per_1m_input END,
         cost_per_1m_output = CASE
           WHEN memda.model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN memda.model_facts.cost_per_1m_output
           ELSE excluded.cost_per_1m_output END,
         cost_per_1m_cache_read = CASE
           WHEN memda.model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN memda.model_facts.cost_per_1m_cache_read
           ELSE excluded.cost_per_1m_cache_read END,
         cost_per_1m_cache_write = CASE
           WHEN memda.model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN memda.model_facts.cost_per_1m_cache_write
           ELSE excluded.cost_per_1m_cache_write END,
         source = CASE
           WHEN memda.model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN memda.model_facts.source
           ELSE excluded.source END,
         source_key = CASE
           WHEN memda.model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN memda.model_facts.source_key
           ELSE excluded.source_key END,
         fetched_at = CASE
           WHEN memda.model_facts.source = 'manual' AND excluded.source IN ('litellm', 'provider-api') THEN memda.model_facts.fetched_at
           ELSE excluded.fetched_at END,
         updated_at = now()`,
      [
        modelId,
        vendor || '',
        pgFiniteNumberOrNull(contextWindow),
        pgFiniteNumberOrNull(maxOutputTokens),
        pgFiniteNumberOrNull(costPer1mInput),
        pgFiniteNumberOrNull(costPer1mOutput),
        pgFiniteNumberOrNull(costPer1mCacheRead),
        pgFiniteNumberOrNull(costPer1mCacheWrite),
        source,
        sourceKey || '',
        fetchedAt || new Date().toISOString(),
      ],
    );
    return undefined; // brain.js upsertModelFacts returns undefined
  },
  async getModelFacts(pool, [canonicalId]) {
    if (!canonicalId) return null;
    const { rows } = await pool.query('SELECT * FROM memda.model_facts WHERE model_id = $1', [canonicalId]);
    return rows[0] || null;
  },
  async listModelFacts(pool) {
    const { rows } = await pool.query('SELECT * FROM memda.model_facts ORDER BY model_id');
    return rows;
  },
  async countModelFacts(pool) {
    const { rows } = await pool.query('SELECT source, COUNT(*)::int AS c FROM memda.model_facts GROUP BY source');
    const bySource = { seed: 0, litellm: 0, 'provider-api': 0, manual: 0 };
    let total = 0;
    for (const row of rows) {
      if (Object.prototype.hasOwnProperty.call(bySource, row.source)) bySource[row.source] = row.c;
      total += row.c;
    }
    return { total, bySource };
  },
  // --- scrollback_identity ---
  async appendScrollbackBatch(pool, [sessionId, chunks = []]) {
    if (!chunks.length) return undefined; // matches db.js early-return
    const { rows: t } = await pool.query("SELECT to_regclass('ctm.scrollback_log') AS t");
    if (!t[0].t) return undefined; // table dropped in v10 → no-op
    for (const c of chunks) {
      await pool.query(
        `INSERT INTO ctm.scrollback_log (ctm_session_id, chunk_seq, data) VALUES ($1, $2, $3)
         ON CONFLICT (ctm_session_id, chunk_seq) DO UPDATE SET data = excluded.data`,
        [sessionId, c.seq, c.data],
      );
    }
    const maxSeq = chunks[chunks.length - 1].seq;
    if (maxSeq > 5000) {
      await pool.query('DELETE FROM ctm.scrollback_log WHERE ctm_session_id = $1 AND chunk_seq < $2', [sessionId, maxSeq - 5000]);
    }
    return undefined;
  },
  async getNextScrollbackSeq(pool, [sessionId]) {
    const { rows: t } = await pool.query("SELECT to_regclass('ctm.scrollback_log') AS t");
    if (!t[0].t) return 0; // matches db.js: returns 0 when the table is absent
    const { rows } = await pool.query(
      'SELECT COALESCE(MAX(chunk_seq), -1) + 1 AS next_seq FROM ctm.scrollback_log WHERE ctm_session_id = $1',
      [sessionId],
    );
    return Number(rows[0] && rows[0].next_seq || 0);
  },
  async loadScrollback(pool, [sessionId]) {
    const { rows: t } = await pool.query("SELECT to_regclass('ctm.scrollback_log') AS t");
    if (!t[0].t) return []; // matches db.js: returns [] when the table is absent
    const { rows } = await pool.query(
      'SELECT chunk_seq::int AS chunk_seq, data FROM ctm.scrollback_log WHERE ctm_session_id = $1 ORDER BY chunk_seq ASC',
      [sessionId],
    );
    return rows;
  },
  async clearScrollback(pool, [sessionId]) {
    const { rows: t } = await pool.query("SELECT to_regclass('ctm.scrollback_log') AS t");
    if (!t[0].t) return undefined; // matches db.js no-op when the table is absent
    await pool.query('DELETE FROM ctm.scrollback_log WHERE ctm_session_id = $1', [sessionId]);
    return undefined;
  },
  async getScrollbackIdentity(pool, [sessionId]) {
    const { rows } = await pool.query(
      `SELECT ${scrollbackIdentitySelect('s')} FROM ctm.scrollback_identity s WHERE s.ctm_session_id = $1`,
      [sessionId],
    );
    return rows[0] || null; // db.js: .get(sessionId) || null
  },
  async reapGhostSessions(pool, [payload = {}]) {
    await pgEnsureHostedPrimarySchema(pool);
    const legacyIds = [...new Set((payload.legacyIds || []).map(String).filter(Boolean))];
    const agentIds = [...new Set((payload.agentIds || []).map(String).filter(Boolean))];
    let legacyDeleted = 0;
    let agentsDeleted = 0;
    let ownersDeleted = 0;
    await withPgTx(pool, async (client) => {
      if (legacyIds.length) {
        const legacyTable = await client.query("SELECT to_regclass('ctm.sessions') AS t");
        if (legacyTable.rows[0]?.t) {
          const result = await client.query('DELETE FROM ctm.sessions WHERE id = ANY($1::text[])', [legacyIds]);
          legacyDeleted = result.rowCount || 0;
        }
      }
      if (agentIds.length) {
        const result = await client.query('DELETE FROM ctm.agent_sessions WHERE agent_session_id = ANY($1::text[])', [agentIds]);
        agentsDeleted = result.rowCount || 0;
        const owners = await client.query(
          `DELETE FROM ctm.ctm_sessions c
            WHERE NOT EXISTS (
              SELECT 1 FROM ctm.agent_sessions a WHERE a.ctm_session_id = c.id
            )
              AND NOT EXISTS (
              SELECT 1 FROM ctm.startup_tasks s WHERE s.ctm_session_id = c.id
            )`,
        );
        ownersDeleted = owners.rowCount || 0;
      }
    });
    return { legacyDeleted, agentsDeleted, ownersDeleted };
  },
  async transferSessionOwnership(pool, [sessionId, opts = {}]) {
    await pgEnsureHostedPrimarySchema(pool);
    const cleanSessionId = String(sessionId || '').trim();
    if (!cleanSessionId) return { ok: false, error: 'session_id_required' };
    const nextOwner = pgHostedToken(
      opts.newOwnerInstanceId || opts.newHolderInstanceId || opts.holderInstanceId || await pgCurrentHostedInstanceId(pool),
      '',
    );
    if (!nextOwner) return { ok: false, error: 'new_owner_required' };
    if (opts.requireStopped && !opts.stoppedConfirmed && !opts.ttlWaited) {
      return { ok: false, transferred: false, code: 'LIVE_RESOURCE_NOT_STOPPED' };
    }
    return withPgTx(pool, async (client) => {
      const expectedGeneration = Number(opts.expectedGeneration || 0) || 0;
      const lease = (await client.query(
        `SELECT * FROM ctm.resource_leases
          WHERE resource_type = 'ctm_session' AND resource_id = $1`,
        [cleanSessionId],
      )).rows[0];
      const currentGeneration = Number(lease?.generation || 0) || 0;
      if (!lease || currentGeneration !== expectedGeneration) return { ok: false, transferred: false, code: 'LEASE_GENERATION_STALE' };
      const updatedLease = await client.query(
        `UPDATE ctm.resource_leases
            SET holder_instance_id = $1, generation = generation + 1,
                lease_seconds = $2, renewed_at = $3
          WHERE resource_type = 'ctm_session' AND resource_id = $4 AND generation = $5`,
        [
          nextOwner,
          Math.max(1, Number(opts.leaseSeconds) || 30),
          new Date(opts.now == null ? Date.now() : opts.now).toISOString(),
          cleanSessionId,
          expectedGeneration,
        ],
      );
      if ((updatedLease.rowCount || 0) === 0) {
        return { ok: false, transferred: false, code: 'LEASE_GENERATION_STALE' };
      }
      const session = await client.query(
        `UPDATE ctm.ctm_sessions
            SET current_owner_instance_id = $1, updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
          WHERE id = $2`,
        [nextOwner, cleanSessionId],
      );
      return {
        ok: true,
        transferred: true,
        generation: expectedGeneration + 1,
        updated: session.rowCount || 0,
      };
    });
  },
  async reconcileSyncOutbox(pool, [options = {}]) {
    await pgEnsureHostedPrimarySchema(pool);
    if (!pgSyncFeatureEnabled()) return { ok: true, skipped: 'hybrid_sync_disabled', repaired: 0, rows: [] };
    const limit = Math.max(1, Math.min(1000, Number(options.limit || 200) || 200));
    const localInstanceId = await pgCurrentHostedInstanceId(pool);
    const repaired = [];
    await withPgTx(pool, async (client) => {
      const enqueueRepair = async (kind, entry) => {
        if (repaired.length >= limit) return false;
        if (!pgSyncFeatureEnabled(kind)) return true;
        if (!await pgDomainOutboxEntryIsLocal(client, entry, localInstanceId)) return true;
        const outboxEntry = { ...entry, sourceInstanceId: localInstanceId };
        const row = await HANDLERS.enqueueSyncOutbox(client, [outboxEntry]);
        if (row) repaired.push({ entityType: entry.entityType, entityId: entry.entityId, op: entry.op });
        return true;
      };
      const includeLocalOrigin = (row) => {
        const origin = pgHostedToken(row?.origin_instance_id || '', '');
        return !origin || origin === localInstanceId;
      };

      if (pgSyncFeatureEnabled('prompts')) {
        const { rows } = await client.query(
          `SELECT * FROM ctm.prompts
            WHERE COALESCE(origin_instance_id, '') IN ('', $1)
            ORDER BY COALESCE(NULLIF(updated_at, ''), created_at) DESC, id DESC
            LIMIT $2`,
          [localInstanceId, limit],
        );
        for (const row of rows) {
          if (!includeLocalOrigin(row)) continue;
          const entityId = String(row.id);
          const lastShippedAt = await pgSyncEntityLastShippedAt(client, 'prompt', entityId, localInstanceId);
          if (!pgSyncOutboxCreatedBefore(row.updated_at || row.created_at || '', lastShippedAt)) continue;
          if (!await enqueueRepair('prompts', { entityType: 'prompt', entityId, op: 'upsert', payload: { prompt: row } })) break;
        }
      }

      if (pgSyncFeatureEnabled('folders') && repaired.length < limit) {
        const { rows } = await client.query(
          `SELECT * FROM ctm.folders
            WHERE COALESCE(origin_instance_id, '') IN ('', $1)
            ORDER BY created_at DESC, id DESC
            LIMIT $2`,
          [localInstanceId, limit],
        );
        for (const row of rows) {
          if (!includeLocalOrigin(row)) continue;
          const entityId = String(row.id);
          const lastShippedAt = await pgSyncEntityLastShippedAt(client, 'folder', entityId, localInstanceId);
          if (!pgSyncOutboxCreatedBefore(row.created_at || '', lastShippedAt)) continue;
          if (!await enqueueRepair('folders', { entityType: 'folder', entityId, op: 'upsert', payload: { folder: row } })) break;
        }
      }

      if (pgSyncFeatureEnabled('settings') && repaired.length < limit) {
        const { rows } = await client.query('SELECT key, value, updated_at FROM ctm.settings ORDER BY updated_at DESC, key ASC LIMIT $1', [limit]);
        for (const row of rows) {
          let value;
          try { value = JSON.parse(row.value); } catch { value = row.value; }
          const entityId = String(row.key);
          const lastShippedAt = await pgSyncEntityLastShippedAt(client, 'setting', entityId, localInstanceId);
          if (!pgSyncOutboxCreatedBefore(row.updated_at || '', lastShippedAt)) continue;
          if (!await enqueueRepair('settings', { entityType: 'setting', entityId, op: 'upsert', payload: { key: entityId, value } })) break;
        }
      }

      if (pgSyncFeatureEnabled('sessions') && repaired.length < limit) {
        const { rows } = await client.query(
          `SELECT * FROM ctm.startup_tasks
            WHERE COALESCE(origin_instance_id, '') IN ('', $1)
            ORDER BY COALESCE(NULLIF(last_heartbeat, ''), created_at) DESC, ctm_session_id DESC
            LIMIT $2`,
          [localInstanceId, limit],
        );
        for (const row of rows) {
          if (!includeLocalOrigin(row)) continue;
          const entityId = String(row.ctm_session_id || '').trim();
          if (!entityId) continue;
          const lastShippedAt = await pgSyncEntityLastShippedAt(client, 'ctm_session', entityId, localInstanceId);
          if (!pgSyncOutboxCreatedBefore(row.last_heartbeat || row.created_at || '', lastShippedAt)) continue;
          if (!await enqueueRepair('sessions', {
            entityType: 'ctm_session',
            entityId,
            op: row.status === 'exited' ? 'complete' : 'upsert',
            payload: { sessionId: entityId, task: row },
          })) break;
        }
      }

      if (repaired.length < limit) {
        for (const row of await pgRepairDeferredLinks(client, limit - repaired.length)) {
          repaired.push({ entityType: 'deferred_link', entityId: `${row.entityType}:${row.entityId}`, op: 'repair', field: row.field });
        }
      }
    });
    return { ok: true, repaired: repaired.length, rows: repaired };
  },
  async deleteAgentSessionIdentity(pool, [agentSessionId]) {
    const id = String(agentSessionId || '').trim();
    if (!id) return 0;
    const result = await pool.query('DELETE FROM ctm.agent_sessions WHERE agent_session_id = $1', [id]);
    return result.rowCount || 0;
  },
  async deleteAgentSessionForCtm(pool, [ctmSessionId, agentSessionId]) {
    const result = await pool.query(
      'DELETE FROM ctm.agent_sessions WHERE ctm_session_id = $1 AND agent_session_id = $2',
      [String(ctmSessionId || ''), String(agentSessionId || '')],
    );
    return { deleted: result.rowCount || 0 };
  },
  async getOpenSyncGapConflict(pool, [sourceInstanceId]) {
    const source = String(sourceInstanceId || '').trim();
    if (!source) return null;
    const { rows } = await pool.query(
      `SELECT *
         FROM ctm.sync_peer_conflicts
        WHERE source_instance_id = $1 AND reason = 'sync_gap' AND status = 'open'
        ORDER BY last_seen_at DESC, created_at DESC, id DESC
        LIMIT 1`,
      [source],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      sourceInstanceId: row.source_instance_id,
      source_instance_id: row.source_instance_id,
      expectedSeq: Number(row.expected_seq || 0) || 0,
      expected_seq: Number(row.expected_seq || 0) || 0,
      actualSeq: Number(row.actual_seq || 0) || 0,
      actual_seq: Number(row.actual_seq || 0) || 0,
      reason: row.reason || '',
      detail: row.detail || '',
      status: row.status || 'open',
      occurrences: Number(row.occurrences || 0) || 0,
      lastSeenAt: row.last_seen_at || row.created_at || '',
      last_seen_at: row.last_seen_at || row.created_at || '',
      createdAt: row.created_at || '',
      created_at: row.created_at || '',
    };
  },
  async setScrollbackIdentity(pool, [sessionId, identity = {}]) {
    const n = normScrollbackIdentity(identity);
    // created_at has no column here; updated_at's SQLite DEFAULT (datetime('now'))
    // is dropped by schema-port so it is set explicitly (projected out of reads).
    await pool.query(
      `INSERT INTO ctm.scrollback_identity
         (ctm_session_id, agent_type, agent_session_id, provider_resume_id, cwd, cmd, args_hash, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (ctm_session_id) DO UPDATE SET
         agent_type = excluded.agent_type,
         agent_session_id = excluded.agent_session_id,
         provider_resume_id = excluded.provider_resume_id,
         cwd = excluded.cwd,
         cmd = excluded.cmd,
         args_hash = excluded.args_hash,
         updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
      [sessionId, n.agent_type, n.agent_session_id, n.provider_resume_id, n.cwd, n.cmd, n.args_hash],
    );
    return n; // db.js setScrollbackIdentity returns the normalized object
  },
  async clearScrollbackIdentities(pool) {
    const result = await pool.query('DELETE FROM ctm.scrollback_identity');
    return result.rowCount || 0;
  },
  // --- session_analyses ---
  async upsertSessionAnalysis(pool, [data = {}]) {
    await pool.query(
      `INSERT INTO ctm.session_analyses
         (ctm_session_id, project, title, category, topics, skills_used, complexity, summary,
          pattern, first_message, session_modified_at, analyzed_at, token_count, message_count, prompt_efficiency)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), $12,$13,$14)
       ON CONFLICT (ctm_session_id) DO UPDATE SET
         project=excluded.project, title=excluded.title, category=excluded.category,
         topics=excluded.topics, skills_used=excluded.skills_used, complexity=excluded.complexity,
         summary=excluded.summary, pattern=excluded.pattern, first_message=excluded.first_message,
         session_modified_at=excluded.session_modified_at, analyzed_at=excluded.analyzed_at,
         token_count=excluded.token_count, message_count=excluded.message_count,
         prompt_efficiency=excluded.prompt_efficiency`,
      [data.session_id, data.project || '', data.title || '', data.category || '',
        JSON.stringify(data.topics || []), JSON.stringify(data.skills_used || []),
        data.complexity || '', data.summary || '', data.pattern || '',
        data.first_message || '', data.session_modified_at || '',
        data.token_count || 0, data.message_count || 0,
        JSON.stringify(data.prompt_efficiency || {})],
    );
    return undefined; // SQLite fn returns undefined
  },
  async getSessionAnalysis(pool, [sessionId]) {
    const { rows } = await pool.query(
      `SELECT ${sessionAnalysisSelect('s')} FROM ctm.session_analyses s WHERE s.ctm_session_id = $1`,
      [sessionId]);
    return rows[0]; // undefined when absent, matching better-sqlite3 .get()
  },
  async getAllSessionAnalyses(pool) {
    const { rows } = await pool.query(
      `SELECT ${sessionAnalysisSelect('s')} FROM ctm.session_analyses s ORDER BY analyzed_at DESC`);
    return rows;
  },
  async getSessionAnalysisCount(pool) {
    // COUNT(*) is BIGINT in PG (node-pg stringifies) → cast ::int; SQLite returns
    // the scalar .count as a number.
    const { rows } = await pool.query('SELECT COUNT(*)::int AS count FROM ctm.session_analyses');
    return rows[0].count;
  },
  async deleteSessionAnalysis(pool, [sessionId]) {
    await pool.query('DELETE FROM ctm.session_analyses WHERE ctm_session_id = $1', [sessionId]);
    return undefined;
  },
  async deleteStaleAnalyses(pool, [validSessionIds = []]) {
    // Delete every row whose id is NOT in the valid set (empty set → delete all,
    // since `x = ANY('{}')` is false). Returns the removed count like the SQLite fn.
    const { rowCount } = await pool.query(
      `DELETE FROM ctm.session_analyses WHERE NOT (ctm_session_id = ANY($1::text[]))`,
      [validSessionIds]);
    return rowCount;
  },
  // FTS5 write. session_analyses_fts is skipped by schema-port (no ported target),
  // mirroring the prompts_fts precedent where the FTS write op is not shadowed.
  // Intentional no-op that returns undefined to match the SQLite fn's return shape.
  async upsertAnalysisFts() {
    return undefined;
  },
  async ftsSearchAnalyses(pool, [query, limit = 50]) {
    const terms = pgSearchTerms(query);
    if (!terms.length) return [];
    const params = [];
    const conds = terms.map((term) => {
      params.push(pgLikePattern(term));
      return `lower(coalesce(title, '') || ' ' || coalesce(summary, '') || ' ' || coalesce(topics, '') || ' ' || coalesce(category, '') || ' ' || coalesce(skills_used, '') || ' ' || coalesce(first_message, '') || ' ' || coalesce(project, '')) LIKE $${params.length} ESCAPE '\\'`;
    });
    params.push(Math.max(1, Math.min(500, Number(limit) || 50)));
    const { rows } = await pool.query(
      `SELECT NULL AS rowid,
              0 AS rank,
              title AS h_title,
              summary AS h_summary,
              topics AS h_topics,
              category AS h_category,
              skills_used AS h_skills,
              first_message AS h_first_message,
              project AS h_project,
              ctm_session_id AS session_id,
              ctm_session_id
         FROM ctm.session_analyses
        WHERE ${conds.join(' AND ')}
        ORDER BY analyzed_at DESC, ctm_session_id ASC
        LIMIT $${params.length}`,
      params,
    );
    return rows;
  },
  // analysis_runs (autoincrement id, forwarded so getLastAnalysisRun's row id
  // aligns across engines). status/counters set explicitly (schema-port drops the
  // DEFAULTs; a NULL counter would diverge from SQLite's 0). started_at set
  // explicitly and projected out of parity reads.
  async startAnalysisRun(pool, [forcedId]) {
    const cols = ['status', 'sessions_analyzed', 'sessions_skipped'];
    const params = ['running', 0, 0];
    if (forcedId != null) { cols.unshift('id'); params.unshift(Number(forcedId)); }
    const placeholders = params.map((_, i) => `$${i + 1}`);
    cols.push('started_at');
    placeholders.push(`to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`);
    const { rows } = await pool.query(
      `INSERT INTO ctm.analysis_runs (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING id::int AS id`,
      params);
    return rows[0].id; // SQLite returns lastInsertRowid
  },
  async completeAnalysisRun(pool, [id, opts = {}]) {
    await pool.query(
      `UPDATE ctm.analysis_runs SET completed_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS'),
         sessions_analyzed = $1, sessions_skipped = $2, status = $3 WHERE id = $4`,
      [opts.sessions_analyzed || 0, opts.sessions_skipped || 0, opts.status || 'completed', id]);
    return undefined;
  },
  async getLastAnalysisRun(pool) {
    const { rows } = await pool.query(
      `SELECT ${analysisRunSelect('r')} FROM ctm.analysis_runs r ORDER BY id DESC LIMIT 1`);
    return rows[0]; // undefined when absent, matching better-sqlite3 .get()
  },
  // --- canonical session conversation projection ---
  async getSessionRowConversation(pool, [sessionId]) {
    const canonical = await pgSessionConversationFromCanonicalRows(pool, sessionId, { includeMessages: true });
    return canonical || undefined;
  },
  async getSessionRowMetadata(pool, [sessionId]) {
    const canonical = await pgSessionConversationFromCanonicalRows(pool, sessionId);
    return canonical || undefined;
  },
  async getSessionMessagesArray(pool, [sessionId]) {
    return pgSessionMessagesArray(pool, sessionId);
  },
  async replaceSessionMessages(pool, [sessionId, messages]) {
    if (!sessionId) return 0;
    const { rows: t } = await pool.query("SELECT to_regclass('ctm.session_messages') AS t");
    if (!t[0].t) return 0;
    const { rows: fts } = await pool.query("SELECT to_regclass('ctm.session_messages_fts') AS t");
    const hasFts = !!fts[0].t;
    if (hasFts) {
      try {
        await pool.query(
          'DELETE FROM ctm.session_messages_fts WHERE rowid IN (SELECT id FROM ctm.session_messages WHERE ctm_session_id = $1)',
          [sessionId],
        );
      } catch { /* expected: DELETE from ctm.session_messages_fts — the SQLite fts5 table has no maintained PG twin, so a stand-in found by to_regclass may lack the rowid/content shape; ctm.session_messages below is still rewritten and stays the row-store source of truth */ }
    }
    await pool.query('DELETE FROM ctm.session_messages WHERE ctm_session_id = $1', [sessionId]);

    const normalized = smrDedupeMessages(sessionId, messages);
    let count = 0;
    for (let i = 0; i < normalized.length; i += 1) {
      const msg = normalized[i];
      const { role, text } = pgMessageTextForFts(msg);
      if (!role || text.length < 5) continue;
      const result = await pool.query(
        `INSERT INTO ctm.session_messages (ctm_session_id, message_index, role, content, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (ctm_session_id, message_index) DO NOTHING
         RETURNING id`,
        [sessionId, i, role, text, msg && (msg.timestamp || msg.created_at) || null],
      );
      if (result.rowCount > 0) {
        count += 1;
        if (hasFts && result.rows[0] && result.rows[0].id != null) {
          try {
            await pool.query('INSERT INTO ctm.session_messages_fts(rowid, content) VALUES ($1, $2)', [result.rows[0].id, text]);
          } catch { /* expected: INSERT into ctm.session_messages_fts — the SQLite fts5 table has no maintained PG twin, so a stand-in may lack the rowid/content shape; the ctm.session_messages row was already inserted and counted */ }
        }
      }
    }
    if (count === 0) {
      await pool.query(
        `INSERT INTO ctm.session_messages (ctm_session_id, message_index, role, content, created_at)
         VALUES ($1, -1, 'system', '(no extractable messages)', NULL)
         ON CONFLICT (ctm_session_id, message_index) DO NOTHING`,
        [sessionId],
      );
    }
    return count;
  },
  async ftsSearchMessages(pool, [query, limit = 50]) {
    const terms = pgSearchTerms(query);
    if (!terms.length) return [];
    const lim = Math.max(1, Math.min(500, Number(limit) || 50));
    const byKey = new Map();
    const queryTable = async (regclass, table, textColumn, rankBase) => {
      const { rows: exists } = await pool.query(`SELECT to_regclass('${regclass}') AS t`);
      if (!exists[0].t) return;
      const params = [];
      const conds = terms.map((term) => {
        params.push(pgLikePattern(term));
        return `lower(${textColumn}) LIKE $${params.length} ESCAPE '\\'`;
      });
      params.push(lim);
      const { rows } = await pool.query(
        `SELECT ctm_session_id AS session_id, role, message_index::int AS message_index, ${textColumn} AS content
           FROM ${table}
          WHERE ${conds.join(' AND ')}
          ORDER BY ctm_session_id ASC, message_index ASC
          LIMIT $${params.length}`,
        params,
      );
      for (let i = 0; i < rows.length; i += 1) {
        const r = rows[i];
        const key = `${r.session_id}\0${r.message_index}`;
        const score = rankBase + i;
        const prev = byKey.get(key);
        if (!prev || score < prev.score) {
          const content = r.content || '';
          byKey.set(key, {
            score,
            hit: {
              session_id: r.session_id,
              role: r.role,
              message_index: r.message_index,
              h_content: pgSearchSnippet(content, query),
              content_length: String(content).length,
            },
          });
        }
      }
    };
    await queryTable('ctm.session_message_rows', 'ctm.session_message_rows', 'text', 0);
    await queryTable('ctm.session_messages', 'ctm.session_messages', 'content', 1_000_000);
    return [...byKey.values()].sort((a, b) => a.score - b.score).slice(0, lim).map((v) => v.hit);
  },
  async updateSessionModel(pool, [sessionId, modelProvider, modelId]) {
    await pool.query(
      `UPDATE ctm.agent_sessions
          SET model_provider = COALESCE(NULLIF($1, ''), model_provider),
              model = COALESCE(NULLIF($2, ''), model),
              updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
        WHERE agent_session_id = $3 OR ctm_session_id = $3`,
      [modelProvider, modelId, sessionId]);
    return undefined; // db.js updateSessionModel returns undefined
  },
  // The last known physical-footprint sample, mirrors db.js's
  // updateSessionLastFootprint/getSessionLastFootprint on ctm.ctm_sessions.
  async updateSessionLastFootprint(pool, [sessionId, footprintMB]) {
    const value = footprintMB == null ? null : Number(footprintMB);
    await pool.query(
      `UPDATE ctm.ctm_sessions
          SET last_footprint_mb = $1,
              updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
        WHERE id = $2`,
      [Number.isFinite(value) ? value : null, sessionId]);
    return undefined; // db.js updateSessionLastFootprint returns undefined
  },
  async getSessionLastFootprint(pool, [sessionId]) {
    const { rows } = await pool.query(
      'SELECT last_footprint_mb FROM ctm.ctm_sessions WHERE id = $1',
      [sessionId]);
    return rows.length && rows[0].last_footprint_mb != null ? Number(rows[0].last_footprint_mb) : null;
  },
// @a4-epilogue-begin
}), {
  keys: [
    'deleteCtmSession', 'insertEntity', 'getEntity', 'getEntityGraph', 'findEntity', 'findEntityFuzzy',
    'mergeEntities', 'replaceInsightGroups', 'listInsightGroups', 'replaceInsightSkills', 'listInsightSkills',
    'replaceInsightRecommendations', 'listInsightRecommendations', 'upsertModelProvider', 'getModelProvider',
    'getModelProviderWithKey', 'listModelProviders', 'listEnabledProviders', 'getProviderByType',
    'getPreferredModelProviderForType', 'setProviderAuthMethod', 'getProviderAuthMethod',
    'enableModelProviderByType', 'disableModelProviderByType', 'deleteModelProvider',
    'upsertModelRegistryEntry', 'clearModelRegistryOverrides', 'getModelRegistryEntry', 'listModelsByProvider',
    'listModelCountsByProvider', 'listAllModels', 'deleteModelRegistryEntry', 'deleteModelRegistryByProvider',
    'upsertModelFacts', 'getModelFacts', 'listModelFacts', 'countModelFacts', 'appendScrollbackBatch',
    'getNextScrollbackSeq', 'loadScrollback', 'clearScrollback', 'getScrollbackIdentity', 'reapGhostSessions',
    'transferSessionOwnership', 'reconcileSyncOutbox', 'deleteAgentSessionIdentity', 'deleteAgentSessionForCtm',
    'getOpenSyncGapConflict', 'setScrollbackIdentity', 'clearScrollbackIdentities', 'upsertSessionAnalysis',
    'getSessionAnalysis', 'getAllSessionAnalyses', 'getSessionAnalysisCount', 'deleteSessionAnalysis',
    'deleteStaleAnalyses', 'upsertAnalysisFts', 'ftsSearchAnalyses', 'startAnalysisRun', 'completeAnalysisRun',
    'getLastAnalysisRun', 'getSessionRowConversation', 'getSessionRowMetadata', 'getSessionMessagesArray',
    'replaceSessionMessages', 'ftsSearchMessages', 'updateSessionModel', 'updateSessionLastFootprint',
    'getSessionLastFootprint',
  ],
});
}; // @a4-epilogue-end
