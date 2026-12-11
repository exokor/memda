// @a4-section pg-backend/handlers-c mode=object (61 members of object HANDLERS) -- moved verbatim from ../pg-backend.js (V lines 6611-7751) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let APPROVAL_OPTION_BITS, AUTH_PROFILE_UPDATE_COLS, CHANNEL_EVENTS_READ_LIMIT_MAX, HANDLERS,
  RUNTIME_TURN_STATUSES, approvalActionAllowed, approvalAiRefinementRuleSelect, approvalDecisionSelect,
  approvalDigest, approvalEnum, approvalOptionFlags, approvalRescuePatternSelect, authProfileSelect,
  channelMessageEventId, channelMessageEventSelect, channelOutboundLockId, codingSessionSelect,
  dailySummarySelect, encodeChannelLedgerMetadata, evaluateChannelClaimRetry, hooksSelect, imageSelect,
  normalizeRuntimeInputEnvelope, parseRuntimeEventRow, parseRuntimeInputEnvelope, parseRuntimeTurnRow,
  runtimeInputEnvelopeSelect, runtimeTurnSelect, slackThreadSelect, unitNormalize, workspaceSelect;
srv.$mirrors({
  APPROVAL_OPTION_BITS: (v) => { APPROVAL_OPTION_BITS = v; },
  AUTH_PROFILE_UPDATE_COLS: (v) => { AUTH_PROFILE_UPDATE_COLS = v; },
  CHANNEL_EVENTS_READ_LIMIT_MAX: (v) => { CHANNEL_EVENTS_READ_LIMIT_MAX = v; },
  HANDLERS: (v) => { HANDLERS = v; }, RUNTIME_TURN_STATUSES: (v) => { RUNTIME_TURN_STATUSES = v; },
  approvalActionAllowed: (v) => { approvalActionAllowed = v; },
  approvalAiRefinementRuleSelect: (v) => { approvalAiRefinementRuleSelect = v; },
  approvalDecisionSelect: (v) => { approvalDecisionSelect = v; },
  approvalDigest: (v) => { approvalDigest = v; }, approvalEnum: (v) => { approvalEnum = v; },
  approvalOptionFlags: (v) => { approvalOptionFlags = v; },
  approvalRescuePatternSelect: (v) => { approvalRescuePatternSelect = v; },
  authProfileSelect: (v) => { authProfileSelect = v; },
  channelMessageEventId: (v) => { channelMessageEventId = v; },
  channelMessageEventSelect: (v) => { channelMessageEventSelect = v; },
  channelOutboundLockId: (v) => { channelOutboundLockId = v; },
  codingSessionSelect: (v) => { codingSessionSelect = v; },
  dailySummarySelect: (v) => { dailySummarySelect = v; },
  encodeChannelLedgerMetadata: (v) => { encodeChannelLedgerMetadata = v; },
  evaluateChannelClaimRetry: (v) => { evaluateChannelClaimRetry = v; },
  hooksSelect: (v) => { hooksSelect = v; }, imageSelect: (v) => { imageSelect = v; },
  normalizeRuntimeInputEnvelope: (v) => { normalizeRuntimeInputEnvelope = v; },
  parseRuntimeEventRow: (v) => { parseRuntimeEventRow = v; },
  parseRuntimeInputEnvelope: (v) => { parseRuntimeInputEnvelope = v; },
  parseRuntimeTurnRow: (v) => { parseRuntimeTurnRow = v; },
  runtimeInputEnvelopeSelect: (v) => { runtimeInputEnvelopeSelect = v; },
  runtimeTurnSelect: (v) => { runtimeTurnSelect = v; }, slackThreadSelect: (v) => { slackThreadSelect = v; },
  unitNormalize: (v) => { unitNormalize = v; }, workspaceSelect: (v) => { workspaceSelect = v; },
});
srv.$members(() => ({
// @a4-prelude-end
  async searchSimilarMemories(pool, [queryEmbedding, limit = 10, filters = {}, modelName]) {
    const lit = `[${unitNormalize(queryEmbedding).join(',')}]`;
    const boundedLimit = Math.max(1, Math.min(Number(limit) || 10, 1000));
    const vectorWhere = ["v.entity_type = 'memory'"];
    const params = [lit];
    if (modelName) {
      params.push(modelName);
      vectorWhere.push(`v.model = $${params.length}`);
    }
    if (filters && filters.source) { params.push(filters.source); vectorWhere.push(`v.source = $${params.length}`); }
    if (filters && filters.domain) { params.push(filters.domain); vectorWhere.push(`v.domain = $${params.length}`); }
    if (filters && filters.topic) { params.push(filters.topic); vectorWhere.push(`v.topic = $${params.length}`); }
    params.push(boundedLimit);
    const { rows } = await pool.query(
      `WITH hnsw_config AS MATERIALIZED (
         SELECT set_config('hnsw.iterative_scan', 'strict_order', true),
                set_config('hnsw.ef_search', '100', true)
       ), nearest AS MATERIALIZED (
         SELECT v.rowid, (v.embedding <-> $1::halfvec) AS distance
           FROM memda.embedding_vectors v
           CROSS JOIN hnsw_config
          WHERE ${vectorWhere.join(' AND ')}
          ORDER BY v.embedding <-> $1::halfvec
          LIMIT $${params.length}
       )
       SELECT m.*, nearest.distance
         FROM nearest
         JOIN memda.embedding_map em ON em.rowid = nearest.rowid
         JOIN memda.memories m ON m.id::text = em.entity_id
        ORDER BY nearest.distance`,
      params,
    );
    return rows;
  },
  async searchSimilarKnowledge(pool, [queryEmbedding, limit = 10, modelName]) {
    const lit = `[${unitNormalize(queryEmbedding).join(',')}]`;
    const boundedLimit = Math.max(1, Math.min(Number(limit) || 10, 1000));
    const params = [lit];
    const vectorWhere = ["v.entity_type = 'knowledge'", "v.entity_status = 'active'"];
    if (modelName) {
      params.push(modelName);
      vectorWhere.push(`v.model = $${params.length}`);
    }
    params.push(boundedLimit);
    const { rows } = await pool.query(
      `WITH hnsw_config AS MATERIALIZED (
         SELECT set_config('hnsw.iterative_scan', 'strict_order', true),
                set_config('hnsw.ef_search', '100', true)
       ), nearest AS MATERIALIZED (
         SELECT v.rowid, (v.embedding <-> $1::halfvec) AS distance
           FROM memda.embedding_vectors v
           CROSS JOIN hnsw_config
          WHERE ${vectorWhere.join(' AND ')}
          ORDER BY v.embedding <-> $1::halfvec
          LIMIT $${params.length}
       )
       SELECT kn.*, nearest.distance
         FROM nearest
         JOIN memda.embedding_map em ON em.rowid = nearest.rowid
         JOIN memda.knowledge kn ON kn.id::text = em.entity_id
        ORDER BY nearest.distance`,
      params,
    );
    return rows;
  },
  async searchSimilarEntities(pool, [queryEmbedding, limit = 10, entityType = null, modelName]) {
    const lit = `[${unitNormalize(queryEmbedding).join(',')}]`;
    const boundedLimit = Math.max(1, Math.min(Number(limit) || 10, 1000));
    const where = [];
    const params = [lit];
    if (modelName) { params.push(modelName); where.push(`v.model = $${params.length}`); }
    if (entityType) { params.push(entityType); where.push(`v.entity_type = $${params.length}`); }
    params.push(boundedLimit);
    const { rows } = await pool.query(
      `WITH hnsw_config AS MATERIALIZED (
         SELECT set_config('hnsw.iterative_scan', 'strict_order', true),
                set_config('hnsw.ef_search', '100', true)
       ), nearest AS MATERIALIZED (
         SELECT v.rowid, (v.embedding <-> $1::halfvec) AS distance
           FROM memda.embedding_vectors v
           CROSS JOIN hnsw_config
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY v.embedding <-> $1::halfvec
          LIMIT $${params.length}
       )
       SELECT em.entity_id, em.entity_type, nearest.distance
         FROM nearest
         JOIN memda.embedding_map em ON em.rowid = nearest.rowid
        ORDER BY nearest.distance`,
      params,
    );
    return rows;
  },

  // CTM full-text search → tsvector. The op's equality class is 'rank' with
  // idKey 'id', so only the matched prompt ids are compared (bm25 vs ts_rank
  // orderings legitimately differ). websearch_to_tsquery tolerates raw input.
  async ftsSearchPrompts(pool, [query, limit = 20]) {
    const { rows } = await pool.query(
      // id::int so node-pg returns a JS number (it returns BIGINT as a string),
      // matching SQLite's integer rowid for a drop-in result shape.
      `SELECT id::int AS id, title, ts_rank(tsv, websearch_to_tsquery('english', $1)) AS rank
         FROM ctm.prompts
        WHERE tsv @@ websearch_to_tsquery('english', $1)
        ORDER BY rank DESC, id ASC
        LIMIT $2`,
      [query, limit],
    );
    return rows;
  },
  // --- auth_profiles ---
  // Memda auth_profiles (uuid pk, id-forwarded from the primary's insertAuthProfile).
  // schema-port drops SQLite DEFAULTs, so created_at/updated_at are set explicitly
  // (brain's insert relies on the created_at DEFAULT + an explicit updated_at).
  async insertAuthProfile(pool, [input = {}, forcedId]) {
    const id = forcedId != null ? String(forcedId) : require('crypto').randomUUID();
    await pool.query(
      `INSERT INTO memda.auth_profiles (id, name, type, credentials_kv_key, metadata, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5,
         to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO NOTHING`,
      [id, input.name, input.type, input.credentials_kv_key,
        input.metadata ? JSON.stringify(input.metadata) : null],
    );
    return { id }; // brain.js insertAuthProfile returns { id }
  },
  async getAuthProfile(pool, [id]) {
    const { rows } = await pool.query(
      `SELECT ${authProfileSelect('a')} FROM memda.auth_profiles a WHERE a.id = $1`, [id]);
    return rows[0] || null;
  },
  async getAuthProfileByName(pool, [name]) {
    const { rows } = await pool.query(
      `SELECT ${authProfileSelect('a')} FROM memda.auth_profiles a WHERE a.name = $1`, [name]);
    return rows[0] || null;
  },
  async updateAuthProfile(pool, [id, updates = {}]) {
    if (!updates || typeof updates !== 'object') throw new Error('Updates must be an object');
    const sets = [];
    const params = [];
    for (const k of Object.keys(updates)) {
      if (!AUTH_PROFILE_UPDATE_COLS.includes(k)) continue;
      let v = updates[k];
      if (k === 'metadata' && v && typeof v === 'object') v = JSON.stringify(v);
      params.push(v);
      sets.push(`${k} = $${params.length}`);
    }
    if (sets.length === 0) throw new Error('No valid update fields');
    sets.push(`updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`);
    params.push(id);
    const result = await pool.query(
      `UPDATE memda.auth_profiles SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    if ((result.rowCount || 0) === 0) throw new Error(`Auth profile not found: ${id}`);
    return undefined; // brain.js updateAuthProfile returns undefined
  },
  async deleteAuthProfile(pool, [id]) {
    // Defensive parity: brain refuses to delete a profile still referenced by a skill.
    const ref = await pool.query('SELECT COUNT(*)::int AS c FROM memda.skills WHERE auth_profile_id = $1', [id]);
    const refCount = ref.rows[0].c;
    if (refCount > 0) throw new Error(`Cannot delete auth profile ${id}: ${refCount} skill(s) still reference it`);
    const result = await pool.query('DELETE FROM memda.auth_profiles WHERE id = $1', [id]);
    if ((result.rowCount || 0) === 0) throw new Error(`Auth profile not found: ${id}`);
    return undefined; // brain.js deleteAuthProfile returns undefined
  },
  // --- hooks ---
  // CTM hooks (user-registered event hooks; surrogate autoincrement id forwarded
  // so later toggle/delete-by-id hit the SAME row on both engines).
  async createHook(pool, [input = {}, forcedId]) {
    // enabled + created_at inserted explicitly — the ported schema drops SQLite's
    // DEFAULT 1 / DEFAULT datetime('now'), so without these PG would store NULL
    // and diverge. action_config matches SQLite: JSON.stringify(actionConfig||{}).
    const cols = ['event', 'action_type', 'action_config', 'filter', 'enabled'];
    const params = [input.event, input.actionType, JSON.stringify(input.actionConfig || {}),
      input.filter || null, 1];
    if (forcedId != null) { cols.unshift('id'); params.unshift(Number(forcedId)); }
    const placeholders = params.map((_, i) => `$${i + 1}`);
    cols.push('created_at');
    placeholders.push(`to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`);
    const { rows } = await pool.query(
      `INSERT INTO ctm.hooks (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING id::int AS id`,
      params,
    );
    return rows[0] ? rows[0].id : null;
  },
  async listHooks(pool) {
    const { rows } = await pool.query(`SELECT ${hooksSelect()} FROM ctm.hooks h ORDER BY created_at`);
    return rows;
  },
  async getEnabledHooks(pool, [event]) {
    const { rows } = await pool.query(
      `SELECT ${hooksSelect()} FROM ctm.hooks h WHERE event = $1 AND enabled = 1`, [event]);
    return rows;
  },
  async toggleHook(pool, [id, enabled]) {
    await pool.query('UPDATE ctm.hooks SET enabled = $1 WHERE id = $2', [enabled ? 1 : 0, id]);
    return undefined;
  },
  async deleteHook(pool, [id]) {
    await pool.query('DELETE FROM ctm.hooks WHERE id = $1', [id]);
    return undefined;
  },
  // --- slack_threads ---
  // Memda slack_threads (client-provided TEXT pk `channelId:threadTs`, so no
  // id forwarding — both engines derive the SAME id deterministically). Every
  // column is TEXT. created_at's SQLite DEFAULT (datetime('now')) is dropped by
  // schema-port, so it is set explicitly (parity reads project it out anyway).
  async upsertSlackThread(pool, [input = {}]) {
    const id = `${input.channelId}:${input.threadTs}`;
    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO memda.slack_threads (id, channel_id, thread_ts, task_id, session_id, last_activity, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO UPDATE SET
         task_id = excluded.task_id,
         session_id = excluded.session_id,
         last_activity = excluded.last_activity`,
      [id, input.channelId, input.threadTs, input.taskId || null, input.sessionId || null, now],
    );
    return id; // brain.js upsertSlackThread returns the string id
  },
  async getSlackThread(pool, [channelId, threadTs]) {
    const { rows } = await pool.query(
      `SELECT ${slackThreadSelect('t')} FROM memda.slack_threads t WHERE t.id = $1`,
      [`${channelId}:${threadTs}`],
    );
    return rows[0]; // undefined when absent, matching better-sqlite3 .get()
  },
  async listActiveSlackThreads(pool, [watchDurationMs]) {
    // cutoff derived identically to brain.js (JS Date math on the same arg).
    const cutoff = new Date(Date.now() - (watchDurationMs || 7200000)).toISOString();
    const { rows } = await pool.query(
      `SELECT ${slackThreadSelect('t')} FROM memda.slack_threads t
        WHERE t.last_activity >= $1 ORDER BY t.last_activity DESC`,
      [cutoff],
    );
    return rows;
  },
  async updateSlackThread(pool, [id, updates = {}]) {
    const allowed = ['last_activity', 'last_seen_ts', 'task_id', 'session_id'];
    const sets = [];
    const params = [];
    for (const [k, v] of Object.entries(updates)) {
      if (allowed.includes(k)) { params.push(v); sets.push(`${k} = $${params.length}`); }
    }
    if (sets.length === 0) return undefined; // brain.js returns undefined on no-op
    params.push(id);
    await pool.query(`UPDATE memda.slack_threads SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    return undefined;
  },
  async deleteExpiredSlackThreads(pool, [watchDurationMs]) {
    const cutoff = new Date(Date.now() - (watchDurationMs || 7200000)).toISOString();
    const result = await pool.query('DELETE FROM memda.slack_threads WHERE last_activity < $1', [cutoff]);
    return result.rowCount || 0; // brain.js returns .changes (deleted row count)
  },
  // --- memda.daily_summaries ---
  // Memda memda.daily_summaries (uuid pk generated in brain.js → id-forwarded so
  // the id column lines up across engines). Positional args mirror the SQLite
  // signature insertDailySummary(date, summary, stats); the forwarded id is
  // appended last by the direct-shadow tap / parity seed.
  async insertDailySummary(pool, [date, summary, stats, forcedId]) {
    if (!date) throw new Error('Daily summary requires date');
    if (!summary) throw new Error('Daily summary requires summary');
    const id = forcedId != null ? String(forcedId) : require('crypto').randomUUID();
    // created_at DEFAULT was dropped by schema-port, so set it explicitly to the
    // SQLite datetime('now') text shape. stats is stored as TEXT (JSON-stringified
    // by the SQLite fn only when truthy) — replicate exactly.
    await pool.query(
      `INSERT INTO memda.daily_summaries (id, date, summary, stats, created_at)
       VALUES ($1, $2, $3, $4, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO NOTHING`,
      [id, date, summary, stats ? JSON.stringify(stats) : null],
    );
    return { id };
  },
  async getDailySummary(pool, [date]) {
    const { rows } = await pool.query(
      `SELECT ${dailySummarySelect('d')} FROM memda.daily_summaries d WHERE d.date = $1`,
      [date],
    );
    return rows[0] || null;
  },
  async listDailySummaries(pool, [limit]) {
    let sql = `SELECT ${dailySummarySelect('d')} FROM memda.daily_summaries d ORDER BY d.date DESC`;
    const params = [];
    if (limit) { params.push(limit); sql += ` LIMIT $${params.length}`; }
    const { rows } = await pool.query(sql, params);
    return rows;
  },
  // --- workspaces ---
  // CTM workspaces (client-provided TEXT primary key → NO id-forwarding; the same
  // id is seeded through both engines directly). Plain CRUD; the ported schema
  // drops SQLite's DEFAULTs, so collapsed(0) and created_at are set explicitly.
  async listWorkspaces(pool) {
    const { rows } = await pool.query(
      `SELECT ${workspaceSelect('w')} FROM ctm.workspaces w ORDER BY w.position, w.created_at`);
    return rows;
  },
  async createWorkspace(pool, [id, name, color]) {
    const finalColor = color || '#7aa2f7';
    const max = await pool.query('SELECT MAX(position)::int AS m FROM ctm.workspaces');
    const position = (max.rows[0].m || 0) + 1;
    await pool.query(
      `INSERT INTO ctm.workspaces (id, name, color, position, collapsed, created_at)
       VALUES ($1, $2, $3, $4, 0, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))`,
      [id, name, finalColor, position],
    );
    // Matches db.js createWorkspace's partial return shape exactly.
    return { id, name, color: finalColor, position };
  },
  async updateWorkspace(pool, [id, updates = {}]) {
    const sets = [];
    const params = [];
    const set = (col, val) => { params.push(val); sets.push(`${col} = $${params.length}`); };
    if (updates.name !== undefined) set('name', updates.name);
    if (updates.color !== undefined) set('color', updates.color);
    if (updates.position !== undefined) set('position', updates.position);
    if (updates.collapsed !== undefined) set('collapsed', updates.collapsed ? 1 : 0);
    if (sets.length === 0) return undefined; // db.js returns early when nothing to set
    params.push(id);
    await pool.query(`UPDATE ctm.workspaces SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    return undefined;
  },
  async deleteWorkspace(pool, [id]) {
    await pool.query('DELETE FROM ctm.workspaces WHERE id = $1', [id]);
    return undefined;
  },
  // --- agent_runner_evaluations ---
  async insertAgentRunnerEvaluation(pool, [input = {}]) {
    const {
      runnerId, providerType, modelId, taskType, phase, qualityScore, latencyMs,
      testsPassed, reviewVerdict, retries, filesChanged, costEstimate, wasSelected,
    } = input;
    if (!runnerId) throw new Error('Agent runner evaluation requires runnerId');
    if (!taskType) throw new Error('Agent runner evaluation requires taskType');
    const { rows } = await pool.query(
      `INSERT INTO memda.agent_runner_evaluations
         (runner_id, provider_type, model_id, task_type, phase, quality_score, latency_ms,
          tests_passed, review_verdict, retries, files_changed, cost_estimate, was_selected, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
               to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       RETURNING id::int AS id`,
      [
        runnerId, providerType || null, modelId || null, taskType, phase || null,
        qualityScore ?? null, latencyMs ?? null,
        testsPassed == null ? null : (testsPassed ? 1 : 0),
        reviewVerdict || null, retries ?? 0, filesChanged ?? 0, costEstimate ?? null,
        wasSelected ? 1 : 0,
      ],
    );
    return rows[0].id;
  },
  // Aggregate scorecard. Integer aggregates cast ::int (node-pg stringifies
  // bigint), and every AVG/SUM cast ::float8 so AVG-over-INTEGER (which PG
  // returns as a numeric string) comes back as a JS number matching SQLite's
  // double. cutoff is computed identically to brain.js so the created_at text
  // comparison lines up. SQLite .get() always yields the one aggregate row.
  async getAgentRunnerScorecard(pool, [runnerId, taskType = null, days = 30]) {
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    const params = [runnerId, cutoff];
    let taskFilter = '';
    if (taskType) {
      params.push(taskType);
      taskFilter = `AND task_type = $${params.length}`;
    }
    const { rows } = await pool.query(
      `SELECT
         COUNT(*)::int AS total_runs,
         AVG(quality_score)::float8 AS avg_quality,
         AVG(latency_ms)::float8 AS avg_latency_ms,
         SUM(cost_estimate)::float8 AS total_cost,
         SUM(CASE WHEN was_selected = 1 THEN 1 ELSE 0 END)::int AS selections,
         AVG(CASE WHEN tests_passed IS NULL THEN NULL WHEN tests_passed = 1 THEN 1.0 ELSE 0.0 END)::float8 AS test_pass_rate,
         AVG(CASE WHEN review_verdict IS NULL THEN NULL WHEN review_verdict = 'pass' THEN 1.0 ELSE 0.0 END)::float8 AS review_pass_rate,
         AVG(CASE
           WHEN tests_passed = 0 THEN 0.0
           WHEN review_verdict IN ('block', 'revise', 'blocker') THEN 0.0
           WHEN tests_passed = 1 OR review_verdict = 'pass' THEN 1.0
           ELSE NULL
         END)::float8 AS pass_rate,
         AVG(retries)::float8 AS avg_retries,
         SUM(files_changed)::int AS files_changed
       FROM memda.agent_runner_evaluations
       WHERE runner_id = $1 AND created_at >= $2 ${taskFilter}`,
      params,
    );
    return rows[0];
  },
  // --- approval_ai_refinement_rules ---
  async saveApprovalAiRefinementRule(pool, [input = {}, forcedId]) {
    const fingerprint = String(input.fingerprint || '').trim();
    if (!fingerprint) throw new Error('approval AI refinement fingerprint is required');
    const { rows: existingRows } = await pool.query(
      'SELECT * FROM ctm.approval_ai_refinement_rules WHERE fingerprint = $1', [fingerprint]);
    const existing = existingRows[0] || null;
    const next = {
      provider_id: input.providerId ?? input.provider_id ?? existing?.provider_id ?? '',
      miss_type: input.missType ?? input.miss_type ?? existing?.miss_type ?? '',
      source: input.source ?? existing?.source ?? '',
      status: input.status ?? existing?.status ?? 'candidate',
      detector_pattern: input.detectorPattern ?? input.detector_pattern ?? existing?.detector_pattern ?? '',
      question_pattern: input.questionPattern ?? input.question_pattern ?? existing?.question_pattern ?? '',
      yes_pattern: input.yesPattern ?? input.yes_pattern ?? existing?.yes_pattern ?? '',
      anchor_pattern: input.anchorPattern ?? input.anchor_pattern ?? existing?.anchor_pattern ?? '',
      tool_name: input.toolName ?? input.tool_name ?? existing?.tool_name ?? '',
      command_pattern: input.commandPattern ?? input.command_pattern ?? existing?.command_pattern ?? '',
      warning_pattern: input.warningPattern ?? input.warning_pattern ?? existing?.warning_pattern ?? '',
      approve_key: input.approveKey ?? input.approve_key ?? existing?.approve_key ?? '',
      confidence: Number(input.confidence ?? existing?.confidence ?? 0),
      rationale: input.rationale ?? existing?.rationale ?? '',
      sample_redacted_tail: String(input.sampleRedactedTail ?? input.sample_redacted_tail ?? existing?.sample_redacted_tail ?? '').slice(-4000),
      validation_status: input.validationStatus ?? input.validation_status ?? existing?.validation_status ?? '',
      validation_message: String(input.validationMessage ?? input.validation_message ?? existing?.validation_message ?? '').slice(0, 1000),
      telemetry_status: input.telemetryStatus ?? input.telemetry_status ?? existing?.telemetry_status ?? '',
      telemetry_error: String(input.telemetryError ?? input.telemetry_error ?? existing?.telemetry_error ?? '').slice(0, 1000),
      last_seen_at_ms: Number(input.lastSeenAtMs ?? input.last_seen_at_ms ?? existing?.last_seen_at_ms ?? Date.now()),
    };
    const cols = ['fingerprint', 'provider_id', 'miss_type', 'source', 'status', 'detector_pattern',
      'question_pattern', 'yes_pattern', 'anchor_pattern', 'tool_name', 'command_pattern', 'warning_pattern',
      'approve_key', 'confidence', 'rationale', 'sample_redacted_tail', 'validation_status',
      'validation_message', 'telemetry_status', 'telemetry_error', 'last_seen_at_ms', 'created_at', 'updated_at'];
    const params = [fingerprint, next.provider_id, next.miss_type, next.source, next.status, next.detector_pattern,
      next.question_pattern, next.yes_pattern, next.anchor_pattern, next.tool_name, next.command_pattern,
      next.warning_pattern, next.approve_key, next.confidence, next.rationale, next.sample_redacted_tail,
      next.validation_status, next.validation_message, next.telemetry_status, next.telemetry_error,
      next.last_seen_at_ms];
    // created_at + updated_at are set to the same now() literal on INSERT.
    const nowExpr = `to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`;
    if (forcedId != null) { cols.unshift('id'); params.unshift(Number(forcedId)); }
    const placeholders = params.map((_, i) => `$${i + 1}`);
    placeholders.push(nowExpr, nowExpr); // created_at, updated_at
    const { rows } = await pool.query(
      `INSERT INTO ctm.approval_ai_refinement_rules (${cols.join(', ')}) VALUES (${placeholders.join(', ')})
       ON CONFLICT (fingerprint) DO UPDATE SET
         provider_id = excluded.provider_id,
         miss_type = excluded.miss_type,
         source = excluded.source,
         status = excluded.status,
         detector_pattern = excluded.detector_pattern,
         question_pattern = excluded.question_pattern,
         yes_pattern = excluded.yes_pattern,
         anchor_pattern = excluded.anchor_pattern,
         tool_name = excluded.tool_name,
         command_pattern = excluded.command_pattern,
         warning_pattern = excluded.warning_pattern,
         approve_key = excluded.approve_key,
         confidence = excluded.confidence,
         rationale = excluded.rationale,
         sample_redacted_tail = excluded.sample_redacted_tail,
         validation_status = excluded.validation_status,
         validation_message = excluded.validation_message,
         telemetry_status = excluded.telemetry_status,
         telemetry_error = excluded.telemetry_error,
         last_seen_at_ms = excluded.last_seen_at_ms,
         updated_at = ${nowExpr}
       RETURNING id::int AS id`,
      params,
    );
    // The live shadow ignores the secondary write's return; SQLite (primary) is
    // the source of truth and returns the full row. Return { id } here so the id
    // is available for any id-forwarding bookkeeping.
    return rows[0] || null;
  },
  async getApprovalAiRefinementRule(pool, [fingerprint]) {
    if (!fingerprint) return null;
    const { rows } = await pool.query(
      `SELECT ${approvalAiRefinementRuleSelect()} FROM ctm.approval_ai_refinement_rules r WHERE r.fingerprint = $1`,
      [fingerprint]);
    return rows[0] || null;
  },
  // --- approval_decisions ---
  async addApprovalDecision(pool, [input = {}, forcedId]) {
    // created_at is set explicitly (the ported schema drops SQLite's
    // DEFAULT (datetime('now')), which the SQLite INSERT omits and relies on).
    const cols = ['session_id', 'decision', 'decided_by', 'rule_id', 'risk_level',
      'memda_request_id', 'memda_session_id', 'permission_schema_version', 'permission_context_id',
      'turn_id', 'action_hash', 'plan_hash', 'intent_hash', 'intent_revision',
      'approval_option_flags', 'reason_code', 'policy_revision', 'analysis_revision', 'state_revision', 'provider_turn_id', 'runtime_turn_id'];
    const params = [input.sessionId || '',
      approvalEnum(input.decision, ['escalated', 'approved', 'denied', 'dismissed', 'expired'], 'escalated'),
      approvalEnum(input.decidedBy, [
        'ai', 'ai-rescue', 'approval-agent', 'blocklist', 'heuristic', 'heuristic-rescue', 'kernel',
        'mobile', 'other', 'permission-rules', 'policy', 'posture', 'rescue-monitor', 'rescue-rule',
        'rescue-unresolved', 'system', 'timeout', 'user', 'user-deny', 'user-memda', 'verifier', 'memda',
      ], 'other'), input.ruleId || null,
      approvalEnum(input.riskLevel, ['low', 'medium', 'high', 'critical'], 'low'),
      input.memdaRequestId || '', input.memdaSessionId || '',
      Number(input.permissionSchemaVersion) >= 2 ? 2 : 1, input.permissionContextId || '',
      input.turnId || '', approvalDigest(input.actionHash), approvalDigest(input.planHash),
      approvalDigest(input.intentHash), Number(input.intentRevision) || 0,
      approvalOptionFlags(input.approvalOptions),
      approvalEnum(input.reasonCode, ['', 'inline_generated_source', 'permission_required', 'policy_ask', 'policy_deny', 'policy_review', 'tool_permission', 'user_review'], ''),
      approvalDigest(input.policyRevision), String(input.analysisRevision || '').trim().slice(0, 80),
      Math.max(1, Number(input.stateRevision) || 1),
      input.providerTurnId || input.turnId || '', input.runtimeTurnId || ''];
    if (forcedId != null) { cols.unshift('id'); params.unshift(Number(forcedId)); }
    const placeholders = params.map((_, i) => `$${i + 1}`);
    cols.push('created_at');
    placeholders.push(`to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`);
    const { rows } = await pool.query(
      `INSERT INTO ctm.approval_decisions (${cols.join(', ')}) VALUES (${placeholders.join(', ')})
       ON CONFLICT (intent_hash) WHERE intent_hash != '' DO UPDATE SET intent_hash = EXCLUDED.intent_hash
       RETURNING id::int AS id`,
      params,
    );
    return rows[0] ? rows[0].id : null;
  },
  async claimMemdaPermissionResolution(pool, [input = {}]) {
    const expected = input.expected || {};
    const hasLegacyExpected = Object.keys(expected).length > 0;
    const wantedAction = input.decision === 'deny' ? 'deny'
      : (input.mode === 'always_user' ? 'allow_always_user'
        : (input.mode === 'always_project' ? 'allow_always_project' : 'allow_once'));
    const claim = hasLegacyExpected
      ? await pool.query(
        `UPDATE ctm.approval_decisions SET resolution_id = $1, resolution_decision = $2,
           resolution_mode = $3, forward_state = 'forwarding', forward_updated_at = now(), state_revision = state_revision + 1
         WHERE memda_request_id = $4 AND decision = 'escalated' AND resolution_id = ''
           AND permission_schema_version = 2 AND permission_context_id = $5 AND session_id = $6 AND memda_session_id = $7
           AND turn_id = $8 AND action_hash = $9 AND plan_hash = $10
           AND intent_hash = $11 AND intent_revision = $12
           AND (approval_option_flags & $13) = $13
         RETURNING ${approvalDecisionSelect('approval_decisions')}`,
        [input.resolutionId || '', input.decision || '', input.mode || '', input.requestId || '',
          expected.permissionContextId || '', expected.ctmSessionId || '', expected.memdaSessionId || '',
          expected.turnId || '', approvalDigest(expected.actionHash), approvalDigest(expected.planHash),
          approvalDigest(expected.intentHash), Number(expected.intentRevision ?? expected.revision) || 0,
          APPROVAL_OPTION_BITS[wantedAction] || 0],
      )
      : await pool.query(
        `UPDATE ctm.approval_decisions SET resolution_id = $1, resolution_decision = $2,
           resolution_mode = $3, forward_state = 'forwarding', forward_updated_at = now(), state_revision = state_revision + 1
         WHERE memda_request_id = $4 AND session_id = $5 AND decision = 'escalated' AND resolution_id = ''
           AND permission_schema_version = 2 AND ($6 = 0 OR state_revision = $6)
           AND (approval_option_flags & $7) = $7
         RETURNING ${approvalDecisionSelect('approval_decisions')}`,
        [input.resolutionId || '', input.decision || '', input.mode || '', input.requestId || '',
          input.ctmViewSessionId || '', Number(input.expectedStateRevision || 0),
          APPROVAL_OPTION_BITS[wantedAction] || 0],
      );
    const { rows } = claim;
    if (rows[0]) return { ok: true, code: 'permission_claimed', row: rows[0] };
    const current = await pool.query(`SELECT ${approvalDecisionSelect()} FROM ctm.approval_decisions d WHERE memda_request_id = $1 ORDER BY id DESC LIMIT 1`, [input.requestId || '']);
    const row = current.rows[0];
    if (!row) return { ok: false, code: 'permission_not_found' };
    if (input.ctmViewSessionId && row.session_id !== input.ctmViewSessionId) {
      return { ok: false, code: 'permission_session_mismatch', field: 'ctmViewSessionId', row };
    }
    const expectedFields = hasLegacyExpected ? [
      ['permission_context_id', expected.permissionContextId],
      ['session_id', expected.ctmSessionId],
      ['memda_session_id', expected.memdaSessionId],
      ['turn_id', expected.turnId],
      ['action_hash', approvalDigest(expected.actionHash)],
      ['plan_hash', approvalDigest(expected.planHash)],
      ['intent_hash', approvalDigest(expected.intentHash)],
      ['intent_revision', expected.intentRevision ?? expected.revision],
    ] : [];
    const mismatch = expectedFields.find(([column, value]) => String(row[column] ?? '') !== String(value ?? ''));
    if (mismatch) return { ok: false, code: 'permission_intent_mismatch', field: mismatch[0], row };
    const exact = row.resolution_id === input.resolutionId && row.resolution_decision === input.decision && row.resolution_mode === input.mode;
    if (row.resolution_id === input.resolutionId && !exact) return { ok: false, code: 'idempotency_conflict', row };
    if (!row.resolution_id && !approvalActionAllowed(row.approval_option_flags, wantedAction)) {
      return { ok: false, code: 'permission_action_not_allowed', row };
    }
    if (!row.resolution_id && input.expectedStateRevision
        && Number(row.state_revision) !== Number(input.expectedStateRevision)) {
      return { ok: false, code: 'permission_state_revision_mismatch', field: 'expectedStateRevision', row };
    }
    return exact ? { ok: true, code: row.forward_state === 'terminal' ? 'permission_duplicate' : 'permission_forwarding', row }
      : { ok: false, code: row.resolution_id ? 'permission_already_resolved' : 'permission_intent_mismatch', row };
  },
  async commitMemdaPermissionResolution(pool, [input = {}]) {
    const { rowCount } = await pool.query(
      `UPDATE ctm.approval_decisions SET decision = $1, decided_by = 'user', forward_state = 'terminal', forward_updated_at = now(),
         result_status = $2, result_code = $3, result_flags = $4, result_reason = $5,
         state_revision = state_revision + 1
       WHERE memda_request_id = $6 AND resolution_id = $7 AND forward_state = 'forwarding'`,
      [approvalEnum(input.terminalDecision, ['approved', 'denied', 'expired'], 'expired'),
        Math.max(0, Math.min(999, Number(input.outcome?.status) || 0)),
        approvalEnum(input.outcome?.code, ['permission_duplicate', 'permission_expired', 'permission_resolved', 'permission_turn_ended'], 'permission_resolved'),
        (input.outcome?.resumed ? 1 : 0) | (input.outcome?.orphaned ? 2 : 0) | (input.outcome?.persistRefused ? 4 : 0),
        approvalEnum(input.outcome?.persistReason || input.outcome?.reason, ['', 'persist_ban', 'policy', 'turn_cancelled', 'turn_ended'], ''),
        input.requestId || '', input.resolutionId || ''],
    );
    if (rowCount === 1) return { ok: true, code: 'permission_committed' };
    const { rows } = await pool.query(
      `SELECT ${approvalDecisionSelect()} FROM ctm.approval_decisions d WHERE memda_request_id = $1 ORDER BY id DESC LIMIT 1`,
      [input.requestId || ''],
    );
    const row = rows[0];
    const duplicate = row && row.resolution_id === input.resolutionId
      && row.forward_state === 'terminal' && row.decision === input.terminalDecision;
    return duplicate ? { ok: true, code: 'permission_duplicate', row }
      : { ok: false, code: 'permission_commit_mismatch', row };
  },
  async expireOpenMemdaPermissions(pool, [input = {}]) {
    const params = [];
    const filters = ["decision = 'escalated'", "memda_request_id != ''"];
    if (input.requestId) { params.push(String(input.requestId)); filters.push(`memda_request_id = $${params.length}`); }
    if (input.sessionId) { params.push(String(input.sessionId)); filters.push(`session_id = $${params.length}`); }
    if (input.turnId) { params.push(String(input.turnId)); filters.push(`turn_id = $${params.length}`); }
    if (!input.requestId && !input.sessionId) {
      return { ok: false, code: 'permission_expire_identity_required', changes: 0 };
    }
    const { rows, rowCount } = await pool.query(
      `UPDATE ctm.approval_decisions
       SET decision = 'expired', decided_by = 'system', forward_state = 'terminal', forward_updated_at = now(),
           result_status = 410, result_code = 'permission_turn_ended', result_flags = 2,
           result_reason = '${approvalEnum(input.terminalReason, ['orphan_reconciled', 'turn_cancelled', 'turn_ended'], 'turn_ended')}',
           state_revision = state_revision + 1
       WHERE ${filters.join(' AND ')} RETURNING id::int AS id, session_id, turn_id, memda_request_id`,
      params,
    );
    return { ok: true, code: 'permission_expired', changes: rowCount, rows: rows.sort((a, b) => Number(a.id) - Number(b.id)) };
  },
  async getPendingEscalations(pool, [sessionId]) {
    let sql = `SELECT ${approvalDecisionSelect()} FROM ctm.approval_decisions d WHERE decision = 'escalated'`;
    const params = [];
    if (sessionId) { params.push(sessionId); sql += ` AND session_id = $${params.length}`; }
    sql += ' ORDER BY created_at DESC';
    const { rows } = await pool.query(sql, params);
    return rows;
  },
  // --- approval_rescue_patterns ---
  async getApprovalRescuePattern(pool, [fingerprint]) {
    if (!fingerprint) return null;
    const { rows } = await pool.query(
      `SELECT ${approvalRescuePatternSelect()} FROM ctm.approval_rescue_patterns r WHERE fingerprint = $1`,
      [fingerprint]);
    return rows[0] || null;
  },
  async saveApprovalRescuePattern(pool, [row = {}]) {
    const fingerprint = String(row.fingerprint || '').trim();
    if (!fingerprint) throw new Error('approval rescue fingerprint is required');
    const { rows: existRows } = await pool.query(
      `SELECT ${approvalRescuePatternSelect()} FROM ctm.approval_rescue_patterns r WHERE fingerprint = $1`,
      [fingerprint]);
    const existing = existRows[0] || null;
    // Merge exactly like the SQLite saveApprovalRescuePattern so an upsert reproduces
    // the same surviving row on both engines.
    const next = {
      provider_id: row.providerId ?? row.provider_id ?? existing?.provider_id ?? '',
      detection_source: row.detectionSource ?? row.detection_source ?? existing?.detection_source ?? '',
      gate_reason: row.gateReason ?? row.gate_reason ?? existing?.gate_reason ?? '',
      status: row.status ?? existing?.status ?? 'candidate',
      attempts: Number(row.attempts ?? existing?.attempts ?? 0),
      successes: Number(row.successes ?? existing?.successes ?? 0),
      failures: Number(row.failures ?? existing?.failures ?? 0),
      consecutive_failures: Number(row.consecutiveFailures ?? row.consecutive_failures ?? existing?.consecutive_failures ?? 0),
      last_decision: row.lastDecision ?? row.last_decision ?? existing?.last_decision ?? '',
      last_outcome: row.lastOutcome ?? row.last_outcome ?? existing?.last_outcome ?? '',
      last_diagnosis: row.lastDiagnosis ?? row.last_diagnosis ?? existing?.last_diagnosis ?? '',
      rule_label: row.ruleLabel ?? row.rule_label ?? existing?.rule_label ?? '',
      rule_description: row.ruleDescription ?? row.rule_description ?? existing?.rule_description ?? '',
      approval_key: row.approvalKey ?? row.approval_key ?? existing?.approval_key ?? '',
      requires_enter: Number(row.requiresEnter ?? row.requires_enter ?? existing?.requires_enter ?? 1) ? 1 : 0,
      promoted_rule_id: row.promotedRuleId ?? row.promoted_rule_id ?? existing?.promoted_rule_id ?? null,
      cooldown_until_ms: Number(row.cooldownUntilMs ?? row.cooldown_until_ms ?? existing?.cooldown_until_ms ?? 0),
      last_warning_at_ms: Number(row.lastWarningAtMs ?? row.last_warning_at_ms ?? existing?.last_warning_at_ms ?? 0),
      last_seen_at_ms: Number(row.lastSeenAtMs ?? row.last_seen_at_ms ?? existing?.last_seen_at_ms ?? Date.now()),
      last_attempt_at_ms: Number(row.lastAttemptAtMs ?? row.last_attempt_at_ms ?? existing?.last_attempt_at_ms ?? 0),
    };
    // Insert every column explicitly (ported schema drops SQLite DEFAULTs). On
    // conflict overwrite the data columns with the merged values and bump
    // updated_at; created_at is left untouched so it survives the update.
    await pool.query(
      `INSERT INTO ctm.approval_rescue_patterns (
         fingerprint, provider_id, detection_source, gate_reason, status,
         attempts, successes, failures, consecutive_failures,
         last_decision, last_outcome, last_diagnosis, rule_label, rule_description,
         approval_key, requires_enter, promoted_rule_id,
         cooldown_until_ms, last_warning_at_ms, last_seen_at_ms, last_attempt_at_ms,
         created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,
         to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (fingerprint) DO UPDATE SET
         provider_id = excluded.provider_id,
         detection_source = excluded.detection_source,
         gate_reason = excluded.gate_reason,
         status = excluded.status,
         attempts = excluded.attempts,
         successes = excluded.successes,
         failures = excluded.failures,
         consecutive_failures = excluded.consecutive_failures,
         last_decision = excluded.last_decision,
         last_outcome = excluded.last_outcome,
         last_diagnosis = excluded.last_diagnosis,
         rule_label = excluded.rule_label,
         rule_description = excluded.rule_description,
         approval_key = excluded.approval_key,
         requires_enter = excluded.requires_enter,
         promoted_rule_id = excluded.promoted_rule_id,
         cooldown_until_ms = excluded.cooldown_until_ms,
         last_warning_at_ms = excluded.last_warning_at_ms,
         last_seen_at_ms = excluded.last_seen_at_ms,
         last_attempt_at_ms = excluded.last_attempt_at_ms,
         updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
      [fingerprint, next.provider_id, next.detection_source, next.gate_reason, next.status,
        next.attempts, next.successes, next.failures, next.consecutive_failures,
        next.last_decision, next.last_outcome, next.last_diagnosis, next.rule_label, next.rule_description,
        next.approval_key, next.requires_enter, next.promoted_rule_id,
        next.cooldown_until_ms, next.last_warning_at_ms, next.last_seen_at_ms, next.last_attempt_at_ms]);
    const { rows } = await pool.query(
      `SELECT ${approvalRescuePatternSelect()} FROM ctm.approval_rescue_patterns r WHERE fingerprint = $1`,
      [fingerprint]);
    return rows[0] || null;
  },
  // --- channel_message_events ---
  async claimChannelMessageEvent(pool, [input = {}]) {
    const { channel, accountId, conversationId, threadId, messageId,
      direction = 'inbound', origin = 'user', source, deliveryId, payloadHash, metadata,
      leaseMs = 10 * 60 * 1000, retryDelayMs = 60 * 1000, maxAttempts = 3 } = input;
    if (!channel || !conversationId || !messageId) {
      throw new Error('Channel message event requires channel, conversationId, and messageId');
    }
    const id = channelMessageEventId({ channel, accountId, conversationId, messageId });
    const now = new Date().toISOString();
    const result = await pool.query(
      `INSERT INTO memda.channel_message_events
         (id, channel, account_id, conversation_id, thread_id, message_id, direction, origin, source, delivery_id, status, payload_hash, metadata, attempts, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'claimed', $11, $12, 1, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), $13)
       ON CONFLICT (id) DO NOTHING`,
      [
        id,
        String(channel),
        String(accountId || 'default'),
        String(conversationId),
        threadId == null ? null : String(threadId),
        String(messageId),
        String(direction || 'inbound'),
        origin || null,
        source || null,
        deliveryId || null,
        payloadHash || null,
        encodeChannelLedgerMetadata(metadata),
        now,
      ],
    );
    if ((result.rowCount || 0) > 0) return { id, claimed: true, attempts: 1 };
    const fetchExisting = async () => {
      const existing = await pool.query(
        `SELECT ${channelMessageEventSelect('e')} FROM memda.channel_message_events e
          WHERE e.channel = $1 AND e.account_id = $2 AND e.conversation_id = $3 AND e.message_id = $4`,
        [String(channel), String(accountId || 'default'), String(conversationId), String(messageId)],
      );
      return existing.rows[0] || null;
    };
    // Mirror brain.js lease semantics: 'claimed' rows older than leaseMs and
    // 'failed' rows older than retryDelayMs re-claim (bounded by maxAttempts);
    // everything else refuses. Same decision math, same {exhausted} marker.
    const event = await fetchExisting();
    const decision = evaluateChannelClaimRetry(event, {
      direction, leaseMs, retryDelayMs, maxAttempts, nowMs: Date.now(),
    });
    if (!decision.retry) {
      return { id, claimed: false, event, ...(decision.exhausted ? { exhausted: true } : {}) };
    }
    const reclaimed = await pool.query(
      `UPDATE memda.channel_message_events
          SET status = 'claimed', attempts = COALESCE(attempts, 0) + 1, error = NULL, updated_at = $1
        WHERE id = $2 AND status = $3 AND updated_at = $4`,
      [now, id, String(event.status || ''), String(event.updated_at || '')],
    );
    if ((reclaimed.rowCount || 0) > 0) {
      return { id, claimed: true, retry: true, attempts: (Number(event.attempts) || 0) + 1 };
    }
    return { id, claimed: false, event: await fetchExisting() };
  },
  async getChannelMessageEvent(pool, [{ channel, accountId, conversationId, messageId } = {}]) {
    if (!channel || !conversationId || !messageId) return null;
    const { rows } = await pool.query(
      `SELECT ${channelMessageEventSelect('e')} FROM memda.channel_message_events e
        WHERE e.channel = $1 AND e.account_id = $2 AND e.conversation_id = $3 AND e.message_id = $4`,
      [String(channel), String(accountId || 'default'), String(conversationId), String(messageId)],
    );
    return rows[0] || null;
  },
  // Mirror of brain.js listChannelMessageEventsByStatus:
  // same filters, same OLDEST-FIRST order (created_at, id), same limit clamp.
  async listChannelMessageEventsByStatus(pool, [{ channel = null, accountId = null, status = null, direction = null, limit = 50 } = {}]) {
    const size = Math.min(CHANNEL_EVENTS_READ_LIMIT_MAX, Math.max(1, Math.trunc(Number(limit)) || 1));
    const { rows } = await pool.query(
      `SELECT ${channelMessageEventSelect('e')} FROM memda.channel_message_events e
        WHERE ($1::text IS NULL OR e.channel = $1)
          AND ($2::text IS NULL OR e.account_id = $2)
          AND ($3::text IS NULL OR e.status = $3)
          AND ($4::text IS NULL OR e.direction = $4)
        ORDER BY e.created_at ASC, e.id ASC
        LIMIT $5`,
      [
        channel == null ? null : String(channel),
        accountId == null ? null : String(accountId || 'default'),
        status == null ? null : String(status),
        direction == null ? null : String(direction),
        size,
      ],
    );
    return rows;
  },
  async releaseChannelMessageEvent(pool, [id]) {
    if (!id) return 0;
    const result = await pool.query('DELETE FROM memda.channel_message_events WHERE id = $1', [id]);
    return result.rowCount || 0; // brain.js returns .changes (deleted row count)
  },
  async pruneChannelMessageEvents(pool, [ttlMs]) {
    // cutoff derived identically to brain.js (JS Date math + toISOString on the
    // same arg); updated_at is stored as an ISO-8601 TEXT string so the `< cutoff`
    // string comparison is lexicographically equivalent to SQLite's.
    const ttl = ttlMs == null ? 7 * 24 * 60 * 60 * 1000 : ttlMs;
    const cutoff = new Date(Date.now() - ttl).toISOString();
    const result = await pool.query('DELETE FROM memda.channel_message_events WHERE updated_at < $1', [cutoff]);
    return result.rowCount || 0; // brain.js returns .changes (deleted row count)
  },
  // --- channel_outbound_locks ---
  async claimOutboundSend(pool, [{ channel, accountId, conversationId, threadId, contentHash, windowMs = 60000 } = {}]) {
    if (!channel || !conversationId || !contentHash) {
      throw new Error('claimOutboundSend requires channel, conversationId, and contentHash');
    }
    const id = channelOutboundLockId({ channel, accountId, conversationId, threadId, contentHash });
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const threadKey = threadId == null ? '' : String(threadId);
    // schema-port drops SQLite DEFAULTs, so created_at/updated_at are set explicitly
    // to the same ISO text the SQLite fn stores (keeps prune's string compare aligned).
    const ins = await pool.query(
      `INSERT INTO memda.channel_outbound_locks
         (id, channel, account_id, conversation_id, thread_id, content_hash, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
       ON CONFLICT (id) DO NOTHING`,
      [id, String(channel), String(accountId || 'default'), String(conversationId), threadKey, String(contentHash), nowIso],
    );
    if (ins.rowCount > 0) return { claimed: true, id };
    const { rows } = await pool.query('SELECT updated_at FROM memda.channel_outbound_locks WHERE id = $1', [id]);
    const prev = rows[0] ? Date.parse(rows[0].updated_at) : 0;
    if (Number.isFinite(prev) && (now - prev) < windowMs) {
      return { claimed: false, id };
    }
    await pool.query('UPDATE memda.channel_outbound_locks SET updated_at = $1 WHERE id = $2', [nowIso, id]);
    return { claimed: true, id };
  },
  async pruneChannelOutboundLocks(pool, [ttlMs = 24 * 60 * 60 * 1000]) {
    const cutoff = new Date(Date.now() - ttlMs).toISOString();
    const result = await pool.query('DELETE FROM memda.channel_outbound_locks WHERE updated_at < $1', [cutoff]);
    return result.rowCount || 0; // brain.js returns .changes (deleted row count)
  },
  // --- coding_agent_sessions ---
  async insertCodingSession(pool, [session = {}]) {
    const id = session.id || require('crypto').randomUUID();
    await pool.query(
      `INSERT INTO memda.coding_agent_sessions
         (id, session_id, prompt, turns, git_committed, significance_score, benchmark_generated, classified_type, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO NOTHING`,
      [id, session.session_id || '', session.prompt || '', session.turns || 0,
        session.git_committed ? 1 : 0, session.significance_score || 0,
        session.benchmark_generated ? 1 : 0, session.classified_type || 'unknown',
        session.created_at || new Date().toISOString()],
    );
    return id; // brain.js insertCodingSession returns the id string
  },
  async markBenchmarkGenerated(pool, [id]) {
    await pool.query('UPDATE memda.coding_agent_sessions SET benchmark_generated = 1 WHERE id = $1', [id]);
    return undefined; // brain.js markBenchmarkGenerated returns undefined
  },
  async getCodingSessions(pool, [opts = {}]) {
    const { minSignificance, type, limit } = opts || {};
    let sql = `SELECT ${codingSessionSelect()} FROM memda.coding_agent_sessions c WHERE 1=1`;
    const params = [];
    if (minSignificance != null) { params.push(minSignificance); sql += ` AND significance_score >= $${params.length}`; }
    if (type) { params.push(type); sql += ` AND classified_type = $${params.length}`; }
    sql += ' ORDER BY significance_score DESC';
    if (limit) { params.push(limit); sql += ` LIMIT $${params.length}`; }
    const { rows } = await pool.query(sql, params);
    // Mirror brain.js getCodingSessions: JSON.parse the two TEXT columns and
    // coerce the int flags to booleans (reassigning in place keeps key order).
    return rows.map((r) => ({
      ...r,
      tool_calls: [], files_modified: [], git_diff: null,
      git_committed: !!r.git_committed,
      benchmark_generated: !!r.benchmark_generated,
    }));
  },
  // --- ctm.images ---
  async saveImage(pool, [input = {}, forcedId]) {
    const cols = ['prompt_id', 'filename', 'mime_type', 'file_path', 'annotations'];
    const params = [
      input.prompt_id != null && input.prompt_id > 0 ? input.prompt_id : null,
      input.filename,
      input.mime_type || 'image/png',
      input.file_path,
      '[]',
    ];
    if (forcedId != null) { cols.unshift('id'); params.unshift(Number(forcedId)); }
    const placeholders = params.map((_, i) => `$${i + 1}`);
    cols.push('created_at');
    placeholders.push(`to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`);
    const { rows } = await pool.query(
      `INSERT INTO ctm.images (${cols.join(', ')}) VALUES (${placeholders.join(', ')})
       ON CONFLICT (id) DO NOTHING
       RETURNING id::int AS id`,
      params,
    );
    return rows[0] ? rows[0].id : null;
  },
  async getImage(pool, [id]) {
    const { rows } = await pool.query(`SELECT ${imageSelect('i')} FROM ctm.images i WHERE i.id = $1`, [id]);
    return rows[0]; // undefined when absent — matches better-sqlite3 .get()
  },
  async updateImageAnnotations(pool, [id, annotations]) {
    await pool.query('UPDATE ctm.images SET annotations = $1 WHERE id = $2', [JSON.stringify(annotations), id]);
    return undefined;
  },
  async listImages(pool, [promptId]) {
    const { rows } = await pool.query(
      `SELECT ${imageSelect('i')} FROM ctm.images i WHERE i.prompt_id = $1 ORDER BY i.created_at`,
      [promptId],
    );
    return rows;
  },
  async deleteImage(pool, [id]) {
    await pool.query('DELETE FROM ctm.images WHERE id = $1', [id]);
    return undefined;
  },
  // --- ctm_runtime_events ---
  async hasRuntimeEvents(pool, [ctmSessionId]) {
    const cleanSessionId = String(ctmSessionId || '').trim();
    if (!cleanSessionId) return false;
    const { rows } = await pool.query(
      'SELECT 1 AS present FROM ctm.ctm_runtime_events WHERE ctm_session_id = $1 LIMIT 1',
      [cleanSessionId],
    );
    return rows.length > 0;
  },
  async latestRuntimeEventOfTypes(pool, [ctmSessionId, eventTypes, { turnId = '' } = {}]) {
    const cleanSessionId = String(ctmSessionId || '').trim();
    const types = Array.isArray(eventTypes)
      ? eventTypes.map((t) => String(t || '').trim()).filter(Boolean)
      : [];
    if (!cleanSessionId || !types.length) return null;
    const params = [cleanSessionId, types];
    let sql = `
      SELECT id::int AS id, event_id, idempotency_key, ctm_session_id, agent_session_id, turn_id,
             adapter, event_type, total_tokens, context_tokens, context_window, context_pct,
             pct_left_native, post_tokens, cost_usd, auto_compact, exact, suppress_pct,
             compacted, provider, model, fidelity, source, compact_boundary_id,
             created_at_ms, created_at
        FROM ctm.ctm_runtime_events
       WHERE ctm_session_id = $1 AND event_type = ANY($2::text[])`;
    const cleanTurnId = String(turnId || '').trim();
    if (cleanTurnId) {
      params.push(cleanTurnId);
      sql += ` AND turn_id = $${params.length}`;
    }
    sql += ' ORDER BY id DESC LIMIT 1';
    const { rows } = await pool.query(sql, params);
    return parseRuntimeEventRow(rows[0]);
  },

  // --- ctm_runtime_input_envelopes ---
  async getRuntimeInputEnvelope(pool, [inputId]) {
    const cleanInputId = String(inputId || '').trim();
    if (!cleanInputId) return null;
    const { rows } = await pool.query(
      `SELECT ${runtimeInputEnvelopeSelect('e')} FROM ctm.ctm_runtime_input_envelopes e WHERE e.input_id = $1`,
      [cleanInputId],
    );
    return parseRuntimeInputEnvelope(rows[0] || null);
  },
  async upsertRuntimeInputEnvelope(pool, [input = {}]) {
    const n = normalizeRuntimeInputEnvelope(input);
    if (!n.ctmSessionId || !n.inputId) return null;
    const now = Date.now();
    // Every NOT NULL column is set explicitly — schema-port drops SQLite DEFAULTs,
    // so an unset column would land NULL. created_at_ms is taken from the input
    // (deterministic); updated_at_ms is Date.now() (volatile → projected out).
    await pool.query(
      `INSERT INTO ctm.ctm_runtime_input_envelopes (
         input_id, ctm_session_id, agent_session_id, mode, source, created_at_ms,
         accepted_at_ms, delivered_at_ms, result, updated_at_ms
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (input_id) DO UPDATE SET
         ctm_session_id = EXCLUDED.ctm_session_id,
         agent_session_id = EXCLUDED.agent_session_id,
         mode = EXCLUDED.mode,
         source = EXCLUDED.source,
         created_at_ms = LEAST(ctm.ctm_runtime_input_envelopes.created_at_ms, EXCLUDED.created_at_ms),
         accepted_at_ms = EXCLUDED.accepted_at_ms,
         delivered_at_ms = EXCLUDED.delivered_at_ms,
         result = CASE
           WHEN ctm.ctm_runtime_input_envelopes.result IN ('delivered', 'rejected', 'cancelled')
             THEN ctm.ctm_runtime_input_envelopes.result
           ELSE EXCLUDED.result
         END,
         updated_at_ms = EXCLUDED.updated_at_ms
       WHERE ctm.ctm_runtime_input_envelopes.ctm_session_id IS DISTINCT FROM EXCLUDED.ctm_session_id
          OR ctm.ctm_runtime_input_envelopes.agent_session_id IS DISTINCT FROM EXCLUDED.agent_session_id
          OR ctm.ctm_runtime_input_envelopes.mode IS DISTINCT FROM EXCLUDED.mode
          OR ctm.ctm_runtime_input_envelopes.source IS DISTINCT FROM EXCLUDED.source
          OR ctm.ctm_runtime_input_envelopes.created_at_ms IS DISTINCT FROM LEAST(ctm.ctm_runtime_input_envelopes.created_at_ms, EXCLUDED.created_at_ms)
          OR ctm.ctm_runtime_input_envelopes.accepted_at_ms IS DISTINCT FROM EXCLUDED.accepted_at_ms
          OR ctm.ctm_runtime_input_envelopes.delivered_at_ms IS DISTINCT FROM EXCLUDED.delivered_at_ms
          OR (
            ctm.ctm_runtime_input_envelopes.result NOT IN ('delivered', 'rejected', 'cancelled')
            AND ctm.ctm_runtime_input_envelopes.result IS DISTINCT FROM EXCLUDED.result
          )`,
      [
        n.inputId, n.ctmSessionId, n.agentSessionId, n.mode, n.source,
        n.createdAtMs, n.acceptedAtMs, n.deliveredAtMs, n.result, now,
      ],
    );
    const { rows } = await pool.query(
      `SELECT ${runtimeInputEnvelopeSelect('e')} FROM ctm.ctm_runtime_input_envelopes e WHERE e.input_id = $1`,
      [n.inputId],
    );
    return parseRuntimeInputEnvelope(rows[0] || null);
  },
  // --- ctm_runtime_turns ---
  async upsertRuntimeTurn(pool, [turn]) {
    const t = turn || {};
    const ctmSessionId = String(t.ctmSessionId || t.ctm_session_id || t.sessionId || t.session_id || '').trim().slice(0, 160);
    const turnId = String(t.turnId || t.turn_id || '').trim().slice(0, 200);
    if (!ctmSessionId || !turnId) return null;
    const statusRaw = String(t.status == null ? '' : t.status).trim().toLowerCase().slice(0, 80);
    const status = RUNTIME_TURN_STATUSES.has(statusRaw) ? statusRaw : 'open';
    const openedRaw = Number(t.openedAtMs != null ? t.openedAtMs : t.opened_at_ms);
    const openedAtMs = Number.isFinite(openedRaw) ? openedRaw : Date.now();
    const closedRaw = Number(t.closedAtMs != null ? t.closedAtMs : t.closed_at_ms);
    const closedAtMs = Number.isFinite(closedRaw) ? closedRaw : 0;
    const params = [
      ctmSessionId,
      turnId,
      String(t.agentSessionId || t.agent_session_id || '').trim().slice(0, 200),
      String(t.parentTurnId || t.parent_turn_id || '').trim().slice(0, 200),
      String(t.userInputEventId || t.user_input_event_id || '').trim().slice(0, 200),
      status,
      openedAtMs,
      closedAtMs,
      Date.now(),
    ];
    await pool.query(`
      INSERT INTO ctm.ctm_runtime_turns (
        ctm_session_id, turn_id, agent_session_id, parent_turn_id, user_input_event_id,
        status, opened_at_ms, closed_at_ms, updated_at_ms
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (ctm_session_id, turn_id) DO UPDATE SET
        agent_session_id = excluded.agent_session_id,
        parent_turn_id = excluded.parent_turn_id,
        user_input_event_id = excluded.user_input_event_id,
        status = excluded.status,
        opened_at_ms = LEAST(ctm_runtime_turns.opened_at_ms, excluded.opened_at_ms),
        closed_at_ms = excluded.closed_at_ms,
        updated_at_ms = excluded.updated_at_ms
      WHERE ctm_runtime_turns.agent_session_id IS DISTINCT FROM excluded.agent_session_id
         OR ctm_runtime_turns.parent_turn_id IS DISTINCT FROM excluded.parent_turn_id
         OR ctm_runtime_turns.user_input_event_id IS DISTINCT FROM excluded.user_input_event_id
         OR ctm_runtime_turns.status IS DISTINCT FROM excluded.status
         OR ctm_runtime_turns.opened_at_ms IS DISTINCT FROM LEAST(ctm_runtime_turns.opened_at_ms, excluded.opened_at_ms)
         OR ctm_runtime_turns.closed_at_ms IS DISTINCT FROM excluded.closed_at_ms
    `, params);
    return HANDLERS.getRuntimeTurn(pool, [ctmSessionId, turnId]);
  },
  async getRuntimeTurn(pool, [ctmSessionId, turnId]) {
    const { rows } = await pool.query(
      `SELECT ${runtimeTurnSelect('t')} FROM ctm.ctm_runtime_turns t WHERE t.ctm_session_id = $1 AND t.turn_id = $2`,
      [String(ctmSessionId || '').trim(), String(turnId || '').trim()]);
    return parseRuntimeTurnRow(rows[0]);
  },
  // --- ctm_sessions ---
  async upsertSession(pool, [id, data = {}]) {
    const provider = data.provider || '';
    const titleSource = data.titleSource || '';
    const titleStatus = data.titleStatus || '';
    const titleStatusReason = data.titleStatusReason || '';
    const titleUpdatedAt = data.titleUpdatedAt
      || ((titleSource || titleStatus || titleStatusReason) ? new Date().toISOString() : '');
    const params = [
      id, provider, data.projectPath || '', data.cwd || '', data.title || '',
      titleSource, titleStatus, titleStatusReason, titleUpdatedAt,
      data.userRenamed ? 1 : 0, data.starred ? 1 : 0, String(data.createdAt || ''),
    ];
    await pool.query(
      `INSERT INTO ctm.ctm_sessions
         (id, provider, project_path, cwd, title, title_source, title_status, title_status_reason,
          title_updated_at, user_renamed, starred, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULLIF($9, ''), $10, $11,
          COALESCE(NULLIF($12, ''), to_char(now(), 'YYYY-MM-DD HH24:MI:SS')),
          to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO UPDATE SET
         provider = COALESCE(NULLIF(excluded.provider, ''), ctm.ctm_sessions.provider),
         project_path = COALESCE(NULLIF(excluded.project_path, ''), ctm.ctm_sessions.project_path),
         cwd = COALESCE(NULLIF(excluded.cwd, ''), ctm.ctm_sessions.cwd),
         title = CASE WHEN ctm.ctm_sessions.user_renamed = 1 AND NOT (excluded.user_renamed = 1)
                   THEN ctm.ctm_sessions.title
                   ELSE COALESCE(NULLIF(excluded.title, ''), ctm.ctm_sessions.title) END,
         title_source = COALESCE(NULLIF(excluded.title_source, ''), ctm.ctm_sessions.title_source),
         title_status = COALESCE(NULLIF(excluded.title_status, ''), ctm.ctm_sessions.title_status),
         title_status_reason = COALESCE(NULLIF(excluded.title_status_reason, ''), ctm.ctm_sessions.title_status_reason),
         title_updated_at = CASE
           WHEN excluded.title_source != '' OR excluded.title_status != '' OR excluded.title_status_reason != ''
           THEN COALESCE(excluded.title_updated_at, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
           ELSE ctm.ctm_sessions.title_updated_at END,
         user_renamed = CASE WHEN excluded.user_renamed = 1 THEN 1 ELSE ctm.ctm_sessions.user_renamed END,
         starred = CASE WHEN excluded.starred = 1 THEN 1 ELSE ctm.ctm_sessions.starred END,
         updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
      params,
    );
    return undefined; // db.js upsertSession returns undefined
  },
  async getAllSessionTitles(pool) {
    const { rows } = await pool.query(
      "SELECT id, title, user_renamed::int AS user_renamed FROM ctm.ctm_sessions WHERE title IS NOT NULL AND title != ''");
    const map = {};
    for (const r of rows) map[r.id] = { title: r.title, userRenamed: !!r.user_renamed };
    return map;
  },
  async setSessionTitleStatusNew(pool, [id, status, reason = '', source = 'ai_title']) {
    // Resolve the ctm session id: direct ctm_sessions row, else agent_session_id → ctm_session_id.
    let ctmId = id;
    const direct = await pool.query('SELECT id FROM ctm.ctm_sessions WHERE id = $1', [id]);
    if (!direct.rows.length) {
      const ag = await pool.query('SELECT ctm_session_id FROM ctm.agent_sessions WHERE agent_session_id = $1', [id]);
      if (ag.rows.length && ag.rows[0].ctm_session_id) ctmId = ag.rows[0].ctm_session_id;
    }
    const updatedAt = new Date().toISOString();
    const res = await pool.query(
      `UPDATE ctm.ctm_sessions SET
         title_source = COALESCE(NULLIF($1, ''), title_source),
         title_status = $2,
         title_status_reason = $3,
         title_updated_at = $4,
         updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
       WHERE id = $5`,
      [source || '', status || '', reason || '', updatedAt, ctmId]);
    if (res.rowCount === 0) {
      await pool.query(
        `INSERT INTO ctm.ctm_sessions (id, title_source, title_status, title_status_reason, title_updated_at)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
        [ctmId, source || '', status || '', reason || '', updatedAt]);
    }
    return undefined; // db.js setSessionTitleStatusNew returns undefined
  },
// @a4-epilogue-begin
}), {
  keys: [
    'searchSimilarMemories', 'searchSimilarKnowledge', 'searchSimilarEntities', 'ftsSearchPrompts',
    'insertAuthProfile', 'getAuthProfile', 'getAuthProfileByName', 'updateAuthProfile', 'deleteAuthProfile',
    'createHook', 'listHooks', 'getEnabledHooks', 'toggleHook', 'deleteHook', 'upsertSlackThread',
    'getSlackThread', 'listActiveSlackThreads', 'updateSlackThread', 'deleteExpiredSlackThreads',
    'insertDailySummary', 'getDailySummary', 'listDailySummaries', 'listWorkspaces', 'createWorkspace',
    'updateWorkspace', 'deleteWorkspace', 'insertAgentRunnerEvaluation', 'getAgentRunnerScorecard',
    'saveApprovalAiRefinementRule', 'getApprovalAiRefinementRule', 'addApprovalDecision',
    'claimMemdaPermissionResolution', 'commitMemdaPermissionResolution', 'expireOpenMemdaPermissions',
    'getPendingEscalations', 'getApprovalRescuePattern', 'saveApprovalRescuePattern',
    'claimChannelMessageEvent', 'getChannelMessageEvent', 'listChannelMessageEventsByStatus',
    'releaseChannelMessageEvent', 'pruneChannelMessageEvents', 'claimOutboundSend', 'pruneChannelOutboundLocks',
    'insertCodingSession', 'markBenchmarkGenerated', 'getCodingSessions', 'saveImage', 'getImage',
    'updateImageAnnotations', 'listImages', 'deleteImage', 'hasRuntimeEvents', 'latestRuntimeEventOfTypes',
    'getRuntimeInputEnvelope', 'upsertRuntimeInputEnvelope', 'upsertRuntimeTurn', 'getRuntimeTurn',
    'upsertSession', 'getAllSessionTitles', 'setSessionTitleStatusNew',
  ],
});
}; // @a4-epilogue-end
