// @a4-section pg-backend/handlers-e mode=object (43 members of object HANDLERS) -- moved verbatim from ../pg-backend.js (V lines 8892-9968) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let HANDLERS, appendConversationEventPg, boundSkillMetaRows, boundedCollectionRows, chatJsonValue,
  chatMessagePartSelect, chatMessageSelect, conversationIntFields, conversationProjectionPg, hydrateChatPart,
  normalizeContextSources, normalizeStopReason, pgCurrentHostedInstanceId, shadowResultSelect,
  shapeStartupTaskRow, skillExecutionMetaSelect, skillExecutionSelect, skillMetaSelect, skillSelect,
  skillUsageSelect, startupTaskSelect, withPgTx;
srv.$mirrors({
  HANDLERS: (v) => { HANDLERS = v; }, appendConversationEventPg: (v) => { appendConversationEventPg = v; },
  boundSkillMetaRows: (v) => { boundSkillMetaRows = v; },
  boundedCollectionRows: (v) => { boundedCollectionRows = v; }, chatJsonValue: (v) => { chatJsonValue = v; },
  chatMessagePartSelect: (v) => { chatMessagePartSelect = v; },
  chatMessageSelect: (v) => { chatMessageSelect = v; },
  conversationIntFields: (v) => { conversationIntFields = v; },
  conversationProjectionPg: (v) => { conversationProjectionPg = v; },
  hydrateChatPart: (v) => { hydrateChatPart = v; },
  normalizeContextSources: (v) => { normalizeContextSources = v; },
  normalizeStopReason: (v) => { normalizeStopReason = v; },
  pgCurrentHostedInstanceId: (v) => { pgCurrentHostedInstanceId = v; },
  shadowResultSelect: (v) => { shadowResultSelect = v; },
  shapeStartupTaskRow: (v) => { shapeStartupTaskRow = v; },
  skillExecutionMetaSelect: (v) => { skillExecutionMetaSelect = v; },
  skillExecutionSelect: (v) => { skillExecutionSelect = v; }, skillMetaSelect: (v) => { skillMetaSelect = v; },
  skillSelect: (v) => { skillSelect = v; }, skillUsageSelect: (v) => { skillUsageSelect = v; },
  startupTaskSelect: (v) => { startupTaskSelect = v; }, withPgTx: (v) => { withPgTx = v; },
});
srv.$members(() => ({
// @a4-prelude-end
  // --- shadow_results ---
  async insertShadowResult(pool, [result = {}, forcedId]) {
    const id = result.id || (forcedId != null ? String(forcedId) : require('crypto').randomUUID());
    await pool.query(
      `INSERT INTO memda.shadow_results
         (id, session_id, task_type, prompt, primary_response, primary_model, primary_latency_ms,
          shadow_response, shadow_model, shadow_latency_ms, input_tokens, output_tokens, gen_tok_per_sec, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))`,
      [id, result.sessionId || null, result.taskType, result.prompt,
        result.primaryResponse || null, result.primaryModel || null, result.primaryLatencyMs || null,
        result.shadowResponse || null, result.shadowModel || null, result.shadowLatencyMs || null,
        result.inputTokens || null, result.outputTokens || null, result.genTokPerSec || null],
    );
    return id;
  },
  async updateShadowResultEval(pool, [id, evalData = {}]) {
    const { primaryScore, shadowScore, evalMethod, judgeModel } = evalData;
    await pool.query(
      `UPDATE memda.shadow_results SET
         primary_score = $1, shadow_score = $2, eval_method = $3,
         judge_model = $4, evaluated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
       WHERE id = $5`,
      [primaryScore ?? null, shadowScore ?? null, evalMethod || null,
        judgeModel || null, id],
    );
    return undefined; // brain.js updateShadowResultEval returns undefined
  },
  async getShadowResultById(pool, [id]) {
    const { rows } = await pool.query(
      `SELECT ${shadowResultSelect('s')} FROM memda.shadow_results s WHERE s.id = $1`, [id]);
    return rows[0] || null;
  },
  async getModelWinRates(pool) {
    // COUNT/SUM return BIGINT in PG (node-pg stringifies) → cast ::int to match
    // SQLite's numbers. Column order = SQLite SELECT order so the set comparator
    // hashes identical key orders.
    const { rows } = await pool.query(
      `SELECT shadow_model, task_type,
         COUNT(*)::int AS total,
         SUM(CASE WHEN shadow_score > primary_score THEN 1 ELSE 0 END)::int AS wins,
         SUM(CASE WHEN shadow_score >= primary_score - 0.1 THEN 1 ELSE 0 END)::int AS competitive
       FROM memda.shadow_results
       WHERE evaluated_at IS NOT NULL AND primary_score IS NOT NULL AND shadow_score IS NOT NULL
       GROUP BY shadow_model, task_type`);
    return rows;
  },
  async getModelWinRatesForModel(pool, [model]) {
    // AVG(double precision) stays double precision → node-pg parses to a JS
    // number matching SQLite's AVG. Column order = SQLite SELECT order.
    const { rows } = await pool.query(
      `SELECT shadow_model, task_type,
         COUNT(*)::int AS total,
         SUM(CASE WHEN shadow_score > primary_score THEN 1 ELSE 0 END)::int AS wins,
         SUM(CASE WHEN shadow_score >= primary_score - 0.1 THEN 1 ELSE 0 END)::int AS competitive,
         AVG(shadow_score) AS avg_shadow_score,
         AVG(primary_score) AS avg_primary_score
       FROM memda.shadow_results
       WHERE evaluated_at IS NOT NULL AND primary_score IS NOT NULL AND shadow_score IS NOT NULL
         AND shadow_model = $1
       GROUP BY shadow_model, task_type`,
      [model]);
    return rows;
  },
  async getBestWorstExamples(pool, [model, taskType]) {
    // Mirrors the two .get() lookups in brain.js: same projection, same ORDER BY,
    // returning a single row (or undefined when absent, matching SQLite .get()).
    const cols = 'id, prompt, shadow_score, primary_score, created_at';
    const where = `WHERE evaluated_at IS NOT NULL AND shadow_model = $1 AND task_type = $2 AND shadow_score IS NOT NULL`;
    const best = await pool.query(
      `SELECT ${cols} FROM memda.shadow_results ${where} ORDER BY shadow_score DESC LIMIT 1`, [model, taskType]);
    const worst = await pool.query(
      `SELECT ${cols} FROM memda.shadow_results ${where} ORDER BY shadow_score ASC LIMIT 1`, [model, taskType]);
    return { best: best.rows[0] || undefined, worst: worst.rows[0] || undefined };
  },
  // --- skill_usage ---
  async upsertSkillUsage(pool, [skillName, forcedId]) {
    // source/frequency/created_at are set explicitly — the ported schema drops
    // SQLite's column DEFAULTs, and `frequency + 1` on a NULL would poison the
    // counter. On conflict SQLite touches only frequency+last_used_at.
    const cols = ['skill_name'];
    const params = [skillName];
    if (forcedId != null) { cols.unshift('id'); params.unshift(Number(forcedId)); }
    const placeholders = params.map((_, i) => `$${i + 1}`);
    cols.push('source', 'frequency', 'last_used_at', 'created_at');
    placeholders.push(`'session'`, '1', `to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
      `to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`);
    const { rows } = await pool.query(
      `INSERT INTO ctm.skill_usage (${cols.join(', ')}) VALUES (${placeholders.join(', ')})
       ON CONFLICT (skill_name) DO UPDATE SET
         frequency = ctm.skill_usage.frequency + 1,
         last_used_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
       RETURNING id::int AS id`,
      params,
    );
    return rows[0] ? rows[0].id : null;
  },
  async listSkillUsage(pool, [limit = 50] = []) {
    const { rows } = await pool.query(
      `SELECT ${skillUsageSelect()} FROM ctm.skill_usage s
       ORDER BY frequency DESC, last_used_at DESC LIMIT $1`, [limit]);
    return rows;
  },
  // --- skills ---
  async insertSkill(pool, [input = {}, forcedId]) {
    if (!input.name) throw new Error('Skill requires name');
    const executionMode = input.execution
      || (input.prompt_template && input.prompt_template.startsWith('INTERNAL_SKILL:') ? 'script' : 'agent');
    const id = forcedId != null ? String(forcedId) : require('crypto').randomUUID();
    await pool.query(
      `INSERT INTO memda.skills
         (id, name, description, tool_definitions, trigger_type, trigger_config, prompt_template, execution,
          enabled, success_count, failure_count, import_source_tool, import_source_path,
          import_content_hash, import_customized, import_update_available,
          auto_disabled_attempts, archived_at, archive_reason, restore_enabled, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, 0, $10, $11, $12, 0, 0, 0,
          $13, $14, $15,
          to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO NOTHING`,
      [id, input.name, input.description || null, input.tool_definitions || null,
        input.trigger_type || 'interval', input.trigger_config || null,
        input.prompt_template || null, executionMode,
        input.enabled === undefined || input.enabled === null ? true : Boolean(input.enabled),
        input.import_source_tool || null, input.import_source_path || null,
        input.import_content_hash || null, input.archived_at || null,
        input.archive_reason || null,
        input.restore_enabled === undefined || input.restore_enabled === null
          ? null
          : Boolean(input.restore_enabled)],
    );
    return { id }; // brain.js insertSkill returns { id }
  },
  async getSkill(pool, [id]) {
    const { rows } = await pool.query(
      `SELECT ${skillSelect('s')} FROM memda.skills s WHERE s.id = $1`, [id]);
    return rows[0] || null;
  },
  async listSkillsMeta(pool, [filter = {}] = []) {
    const params = [];
    let sql = `SELECT ${skillMetaSelect('s')} FROM memda.skills s`;
    if (filter.enabled !== undefined && filter.enabled !== null) {
      params.push(Boolean(Number(filter.enabled)));
      sql += ` WHERE s.enabled = $${params.length}`;
    }
    sql += ' ORDER BY s.name';
    const { rows } = await pool.query(sql, params);
    return boundSkillMetaRows(rows);
  },
  async listSkillExecutionStats(pool, [filter = {}] = []) {
    const since = String(filter.since || '1970-01-01T00:00:00.000Z');
    const { rows } = await pool.query(
      `SELECT
         e.skill_id,
         SUM(CASE WHEN e.created_at >= $1 AND e.status = 'success' THEN 1 ELSE 0 END)::int AS success_30d,
         SUM(CASE WHEN e.created_at >= $1 AND e.status = 'failure' THEN 1 ELSE 0 END)::int AS failure_30d,
         MAX(CASE WHEN e.status = 'success' THEN e.created_at ELSE NULL END) AS last_success_at
       FROM memda.skill_executions e
       GROUP BY e.skill_id`,
      [since],
    );
    return rows;
  },
  // brain.insertSkillExecution mints a uuid + returns { id } → forwarded so the
  // list-by-skill reads compare by the SAME ids. memories_created(0) + created_at
  // defaults were dropped by schema-port, so set them explicitly.
  async insertSkillExecution(pool, [input = {}, forcedId]) {
    if (!input.skill_id) throw new Error('Skill execution requires skill_id');
    if (!input.status) throw new Error('Skill execution requires status');
    const id = forcedId != null ? String(forcedId) : require('crypto').randomUUID();
    // Migration 89 adds error_class + artifact_path (the failure
    // CLASS and the run-artifact path holding the error body). The pg schema is auto-ported
    // from the live SQLite schema (packages/shared/storage/dev/schema-port.js), so both columns exist
    // there too — mirror them so a shadow/pg write does not silently drop them.
    await pool.query(
      `INSERT INTO memda.skill_executions
         (id, skill_id, status, memories_created, duration_ms, model, error_class, artifact_path, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
          to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO NOTHING`,
      [id, input.skill_id, input.status, input.memories_created || 0,
        input.duration_ms || null, input.model || null,
        input.error_class || null, input.artifact_path || null],
    );
    return { id }; // brain.js insertSkillExecution returns { id }
  },
  async listSkillExecutions(pool, [filter = {}]) {
    const { skill_id, limit } = filter || {};
    const params = [];
    const meta = filter.view === 'meta';
    let sql = `SELECT ${meta ? skillExecutionMetaSelect('e') : skillExecutionSelect('e')} FROM memda.skill_executions e`;
    if (skill_id) { params.push(skill_id); sql += ` WHERE e.skill_id = $${params.length}`; }
    sql += ' ORDER BY e.created_at DESC';
    const boundedLimit = meta
      ? Math.min(Math.max(Number(limit) || 200, 1), 500)
      : Number(limit);
    if (Number.isFinite(boundedLimit) && boundedLimit > 0) {
      params.push(meta ? boundedLimit + 1 : boundedLimit);
      sql += ` LIMIT $${params.length}`;
    }
    const { rows } = await pool.query(sql, params);
    return meta ? boundedCollectionRows(rows, boundedLimit) : rows;
  },
  // brain.deleteSkill returns the deleted skills row (or throws if absent) and
  // cascade-deletes its skill_executions first. Replicated as sequential queries
  // (the fixture is single-threaded, matching the auth-profile delete handler).
  async deleteSkill(pool, [id]) {
    const { rows } = await pool.query(
      `SELECT ${skillSelect('s')} FROM memda.skills s WHERE s.id = $1`, [id]);
    const skill = rows[0];
    if (!skill) throw new Error(`Skill not found: ${id}`);
    await pool.query('DELETE FROM memda.skill_executions WHERE skill_id = $1', [id]);
    await pool.query('DELETE FROM memda.skills WHERE id = $1', [id]);
    return skill; // brain.js deleteSkill returns the deleted skill row
  },
  // --- slack_conversation_aliases ---
  async setSlackDmAlias(pool, [userId, channelId]) {
    if (!userId || !channelId) return false;
    await pool.query(
      `INSERT INTO memda.slack_conversation_aliases (user_id, channel_id, updated_at)
       VALUES ($1, $2, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (user_id) DO UPDATE SET channel_id = excluded.channel_id, updated_at = excluded.updated_at`,
      [String(userId), String(channelId)],
    );
    return true;
  },
  async getSlackDmChannelForUser(pool, [userId]) {
    if (!userId) return null;
    const { rows } = await pool.query(
      'SELECT channel_id FROM memda.slack_conversation_aliases WHERE user_id = $1', [String(userId)]);
    return rows.length ? rows[0].channel_id : null;
  },
  // --- startup_tasks ---
  async addStartupTask(pool, [sessionId, label, cmd, args, cwd, model_id, type, chatSessionId]) {
    // SQLite uses INSERT OR REPLACE → mirror with ON CONFLICT (ctm_session_id) DO UPDATE.
    const hostedInstanceId = await pgCurrentHostedInstanceId(pool);
    await pool.query(
      `INSERT INTO ctm.startup_tasks
         (ctm_session_id, label, cmd, args, cwd, created_at, model_id, type, chat_session_id,
          worktree_path, branch, ctm_instance_id, ctm_pid, status, exited_at, last_heartbeat,
          attention_dismissed_at, attention_dismissed_input_at, last_user_prompt_input_at,
          last_meaningful_activity_at, lifecycle_pinned,
          origin_instance_id, current_owner_instance_id, parked_at, park_reason,
          content_generation)
       VALUES ($1,$2,$3,$4,$5, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), $6,$7,$8,
          NULL, NULL, $9, $10, 'running', '', to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), 0, 0, 0, 0, 0,
          $11, $12, '', '', 1)
       ON CONFLICT (ctm_session_id) DO UPDATE SET
         label = excluded.label, cmd = excluded.cmd, args = excluded.args, cwd = excluded.cwd,
         created_at = excluded.created_at, model_id = excluded.model_id, type = excluded.type,
         chat_session_id = excluded.chat_session_id, ctm_instance_id = excluded.ctm_instance_id,
         ctm_pid = excluded.ctm_pid, status = excluded.status, exited_at = excluded.exited_at,
         last_heartbeat = excluded.last_heartbeat,
         origin_instance_id = excluded.origin_instance_id,
         current_owner_instance_id = excluded.current_owner_instance_id,
         parked_at = excluded.parked_at,
         park_reason = excluded.park_reason,
         content_generation = excluded.content_generation`,
      [sessionId, label || '', cmd || '', JSON.stringify(args || []), cwd || '',
        model_id || null, type || 'pty', chatSessionId || null, '', 0,
        hostedInstanceId, hostedInstanceId],
    );
    return undefined;
  },
  async updateStartupTaskLabel(pool, [sessionId, label]) {
    await pool.query('UPDATE ctm.startup_tasks SET label = $1 WHERE ctm_session_id = $2',
      [label || '', sessionId]);
    return undefined;
  },
  async updateStartupTaskMcpProfile(pool, [sessionId, profile]) {
    await pool.query('UPDATE ctm.startup_tasks SET mcp_profile = $1 WHERE ctm_session_id = $2',
      [profile || '', sessionId]);
    return undefined;
  },
  async updateStartupTaskBranch(pool, [sessionId, branch, worktreePath]) {
    await pool.query(
      'UPDATE ctm.startup_tasks SET branch = $1, worktree_path = $2 WHERE ctm_session_id = $3',
      [branch || null, worktreePath || null, sessionId]);
    return undefined;
  },
  async updateStartupTaskCwd(pool, [sessionId, cwd]) {
    const worktreePath = cwd && /\/\.(?:claude|memda)\/worktrees\//.test(cwd) ? cwd : null;
    await pool.query(
      'UPDATE ctm.startup_tasks SET cwd = $1, worktree_path = $2 WHERE ctm_session_id = $3',
      [cwd || '', worktreePath, sessionId]);
    return undefined;
  },
  async updateStartupTaskAgentSession(pool, [sessionId, agentSessionId, agentProjectDir, resumeArgs]) {
    // Current schema has no legacy agent_*/claude_* columns; the only durable
    // refresh is the materialized resume args cache, and only when it's an array.
    if (!Array.isArray(resumeArgs)) return undefined;
    await pool.query('UPDATE ctm.startup_tasks SET args = $1 WHERE ctm_session_id = $2',
      [JSON.stringify(resumeArgs), sessionId]);
    return undefined;
  },
  async removeStartupTask(pool, [sessionId]) {
    await pool.query('DELETE FROM ctm.startup_tasks WHERE ctm_session_id = $1', [sessionId]);
    return undefined;
  },
  async markStartupTaskExited(pool, [sessionId]) {
    await pool.query(
      `UPDATE ctm.startup_tasks SET status = 'exited',
         exited_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS'),
         last_heartbeat = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
       WHERE ctm_session_id = $1`, [sessionId]);
    return undefined;
  },
  async heartbeatStartupTasks(pool, [sessionIds]) {
    const ids = Array.from(new Set((sessionIds || []).map((v) => String(v || '').trim()).filter(Boolean)));
    if (!ids.length) return 0;
    await pool.query(
      `UPDATE ctm.startup_tasks SET last_heartbeat = to_char(now(), 'YYYY-MM-DD HH24:MI:SS'),
         ctm_instance_id = $1, ctm_pid = $2 WHERE ctm_session_id = ANY($3)`,
      ['', 0, ids]);
    return ids.length; // SQLite returns the input-id count, not affected rows
  },
  // Attention-dismiss marker: records when the user last typed into a session so the
  // startup-task attention state can reset. db.js returns the affected-row count (0 if the
  // session has no startup_tasks row); rowCount matches that. db.js guards on the column's
  // existence via PRAGMA — unnecessary here since the PG schema always has the column.
  async markStartupTaskUserPromptInput(pool, [sessionId, timestamp = 0]) {
    const id = String(sessionId || '').trim();
    if (!id) return 0;
    const ms = Math.max(0, Number(timestamp || Date.now()) || 0);
    const { rowCount } = await pool.query(
      `UPDATE ctm.startup_tasks SET last_user_prompt_input_at = $1 WHERE ctm_session_id = $2`,
      [ms, id]);
    return rowCount || 0;
  },
  async getStartupTask(pool, [sessionId]) {
    const { rows } = await pool.query(
      `SELECT ${startupTaskSelect()} FROM ctm.startup_tasks s WHERE ctm_session_id = $1`, [sessionId]);
    const row = rows[0];
    if (!row) return null;
    if (row.status === 'exited') return null;
    return shapeStartupTaskRow(row);
  },
  async listStartupTasks(pool) {
    const { rows } = await pool.query(
      `SELECT ${startupTaskSelect()} FROM ctm.startup_tasks s
       WHERE COALESCE(status, 'running') != 'exited' ORDER BY created_at`);
    return rows.map(shapeStartupTaskRow);
  },
  async clearStartupTasks(pool) {
    await pool.query('DELETE FROM ctm.startup_tasks');
    return undefined;
  },
  // The `memda.briefing_items` handlers (insertBriefingItem,
  // getBriefingItem, updateBriefingItem, findBriefingItemByTitle, listOpenBriefingItems)
  // are gone — brain migration 97 drops the table.
  // --- memda.chat_message_parts (+ memda.chat_messages) ---
  async insertChatMessage(pool, [input = {}]) {
    const { role, content, channel, session_id, id, parent_uuid, model_id, model_provider } = input;
    const messageId = id || require('crypto').randomUUID();
    const normalizedRole = String(role || '').trim().toLowerCase();
    const normalizedContent = String(content || '').normalize('NFKC').replace(/\r\n?/g, '\n').trim();
    if (!['user', 'assistant'].includes(normalizedRole) || !normalizedContent) {
      return { id: messageId, skipped: true, reason: 'non-durable-chat-message' };
    }
    // The per-turn source list and stop reason ride the same row.
    const contextSourcesJson = normalizeContextSources(input.context_sources);
    const normalizedStopReason = normalizeStopReason(input.stop_reason);
    const explicitParent = parent_uuid !== undefined;
    const { rows } = await pool.query(
      `WITH locked AS (
         SELECT CASE WHEN $5::text IS NULL THEN NULL
                     ELSE pg_advisory_xact_lock(hashtextextended($5::text, 0)) END
       ), resolved AS (
         SELECT
           CASE WHEN $9::boolean THEN $6::text
                ELSE (SELECT id FROM memda.chat_messages
                       WHERE session_id = $5
                       ORDER BY session_seq DESC NULLS LAST, created_at DESC, id DESC
                       LIMIT 1)
           END AS parent_uuid,
           COALESCE(
             (SELECT session_seq FROM memda.chat_messages WHERE id = $1),
             CASE WHEN $5::text IS NULL THEN NULL
                  ELSE (SELECT COALESCE(MAX(session_seq), 0) + 1
                        FROM memda.chat_messages WHERE session_id = $5)
             END
           ) AS session_seq
         FROM locked
       )
       INSERT INTO memda.chat_messages
         (id, role, content, channel, session_id, parent_uuid, model_id,
          model_provider, session_seq, context_sources_json, stop_reason, created_at)
       SELECT $1, $2, $3, $4, $5, resolved.parent_uuid, $7, $8,
              resolved.session_seq, $10, $11, to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
         FROM resolved
       ON CONFLICT (id) DO UPDATE SET
         role = excluded.role, content = excluded.content, channel = excluded.channel,
         session_id = excluded.session_id, parent_uuid = excluded.parent_uuid,
         model_id = excluded.model_id,
         model_provider = excluded.model_provider, session_seq = excluded.session_seq,
         context_sources_json = excluded.context_sources_json,
         stop_reason = excluded.stop_reason,
         created_at = memda.chat_messages.created_at
       WHERE memda.chat_messages.role IS DISTINCT FROM excluded.role
          OR memda.chat_messages.content IS DISTINCT FROM excluded.content
          OR memda.chat_messages.channel IS DISTINCT FROM excluded.channel
          OR memda.chat_messages.session_id IS DISTINCT FROM excluded.session_id
          OR memda.chat_messages.parent_uuid IS DISTINCT FROM excluded.parent_uuid
          OR memda.chat_messages.model_id IS DISTINCT FROM excluded.model_id
          OR memda.chat_messages.model_provider IS DISTINCT FROM excluded.model_provider
          OR memda.chat_messages.session_seq IS DISTINCT FROM excluded.session_seq
          OR memda.chat_messages.context_sources_json IS DISTINCT FROM excluded.context_sources_json
          OR memda.chat_messages.stop_reason IS DISTINCT FROM excluded.stop_reason
       RETURNING parent_uuid, session_seq::int AS session_seq`,
      [messageId, normalizedRole, normalizedContent, channel || 'ctm', session_id || null,
        parent_uuid || null, model_id || null, model_provider || null, explicitParent,
        contextSourcesJson, normalizedStopReason]);
    const stored = rows[0] || (await pool.query(
      'SELECT parent_uuid, session_seq::int AS session_seq FROM memda.chat_messages WHERE id = $1',
      [messageId],
    )).rows[0];
    return { id: messageId, parent_uuid: stored?.parent_uuid || null, session_seq: stored?.session_seq ?? null };
  },
  // insertChatMessagePart mirrors brain.js: requires part_type; INSERT OR REPLACE;
  // ordinal defaults to MAX(ordinal)+1 within message/session scope; data_json
  // resolved via _jsonString(data_json ?? data); created_at set explicitly.
  async insertChatMessagePart(pool, [input = {}]) {
    const partType = String(input.part_type || '').trim();
    if (!partType) throw new Error('Chat message part requires part_type');
    const partId = input.id || require('crypto').randomUUID();
    const normalizedContent = String(input.content || input.summary || '').normalize('NFKC').replace(/\r\n?/g, '\n').trim();
    if (!['assistant_progress_summary','assistant_context_summary','slack_inbound','slack_draft'].includes(partType) || !normalizedContent) {
      return { id: partId, skipped: true, reason: 'non-durable-chat-part' };
    }
    let ord;
    if (Number.isInteger(input.ordinal)) {
      ord = input.ordinal;
    } else if (input.message_id) {
      const { rows } = await pool.query(
        `SELECT COALESCE(MAX(ordinal) + 1, 0)::int AS next FROM memda.chat_message_parts WHERE message_id = $1`,
        [input.message_id]);
      ord = rows[0].next;
    } else if (input.session_id) {
      const { rows } = await pool.query(
        `SELECT COALESCE(MAX(ordinal) + 1, 0)::int AS next FROM memda.chat_message_parts WHERE session_id = $1 AND message_id IS NULL`,
        [input.session_id]);
      ord = rows[0].next;
    } else {
      ord = 0;
    }
    await pool.query(
      `INSERT INTO memda.chat_message_parts
         (id, session_id, message_id, parent_message_id, turn_id, role, part_type,
          ordinal, content, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
         to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO UPDATE SET
         session_id = excluded.session_id, message_id = excluded.message_id,
         parent_message_id = excluded.parent_message_id, turn_id = excluded.turn_id,
         role = excluded.role, part_type = excluded.part_type,
         ordinal = excluded.ordinal, content = excluded.content,
         created_at = memda.chat_message_parts.created_at
       WHERE memda.chat_message_parts.session_id IS DISTINCT FROM excluded.session_id
          OR memda.chat_message_parts.message_id IS DISTINCT FROM excluded.message_id
          OR memda.chat_message_parts.parent_message_id IS DISTINCT FROM excluded.parent_message_id
          OR memda.chat_message_parts.turn_id IS DISTINCT FROM excluded.turn_id
          OR memda.chat_message_parts.role IS DISTINCT FROM excluded.role
          OR memda.chat_message_parts.part_type IS DISTINCT FROM excluded.part_type
          OR memda.chat_message_parts.ordinal IS DISTINCT FROM excluded.ordinal
          OR memda.chat_message_parts.content IS DISTINCT FROM excluded.content`,
      [partId, input.session_id || null, input.message_id || null, input.parent_message_id || null,
        input.turn_id || null, 'assistant', partType, ord, normalizedContent]);
    return { id: partId, ordinal: ord };
  },
  async listChatMessages(pool, [filter = {}]) {
    const { session_id, channel, limit } = filter;
    const boundedLimit = Math.min(Math.max(Number(limit) || 200, 1), 5000);
    const params = [];
    const conds = [];
    if (session_id) { params.push(session_id); conds.push(`session_id = $${params.length}`); }
    if (channel) { params.push(channel); conds.push(`channel = $${params.length}`); }
    const whereSql = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
    // Most-recent N, then chronological — matches brain.js listChatMessages.
    params.push(boundedLimit + 1);
    const { rows } = await pool.query(
      `SELECT * FROM (
         SELECT ${chatMessageSelect()} FROM memda.chat_messages m${whereSql}
         ORDER BY session_seq DESC, created_at DESC, id DESC LIMIT $${params.length}
       ) sub ORDER BY session_seq ASC, created_at ASC, id ASC`, params);
    return boundedCollectionRows(rows, boundedLimit, true);
  },
  async listChatMessageParts(pool, [filter = {}]) {
    const { session_id, message_id, limit } = filter;
    const params = [];
    const conds = [];
    if (session_id) { params.push(session_id); conds.push(`session_id = $${params.length}`); }
    if (message_id) { params.push(message_id); conds.push(`message_id = $${params.length}`); }
    const whereSql = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
    let limSql = '';
    if (limit) {
      const lim = Math.min(Math.max(Number(limit) || 0, 1), 1000);
      params.push(lim);
      limSql = ` LIMIT $${params.length}`;
    }
    const { rows } = await pool.query(
      `SELECT ${chatMessagePartSelect()} FROM memda.chat_message_parts p${whereSql}
       ORDER BY created_at ASC, ordinal ASC, id ASC${limSql}`, params);
    return rows.map(hydrateChatPart).filter(Boolean);
  },
  // clearChatSession — deletes a session's parts then messages (brain runs both in
  // one transaction; the end-state is identical). Returns undefined like brain.js.
  async clearChatSession(pool, [sessionId]) {
    await pool.query('DELETE FROM memda.chat_message_parts WHERE session_id = $1', [sessionId]);
    await pool.query('DELETE FROM memda.chat_messages WHERE session_id = $1', [sessionId]);
    return undefined;
  },
  // --- memda canonical conversation ledger ---
  async createConversationSession(pool, [input = {}, forcedId]) {
    return withPgTx(pool, async (client) => {
      const session = {
        id: forcedId != null ? String(forcedId) : (input.id || require('crypto').randomUUID()),
        title: input.title || '',
        parent_session_id: input.parent_session_id || null,
        forked_from_turn_id: input.forked_from_turn_id || null,
        fork_mode: input.fork_mode || 'conversation_only',
        worktree_path: input.worktree_path || null,
        context_generation: 1,
        content_generation: 1,
        purge_fenced: 0,
      };
      const inserted = await client.query(
        `INSERT INTO memda.conversation_sessions
           (id, title, parent_session_id, forked_from_turn_id, fork_mode, worktree_path,
            context_generation, content_generation, purge_fenced, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
                 to_char(now(), 'YYYY-MM-DD HH24:MI:SS'),
                 to_char(now(), 'YYYY-MM-DD HH24:MI:SS')) RETURNING *`,
        [session.id, session.title, session.parent_session_id, session.forked_from_turn_id,
          session.fork_mode, session.worktree_path, session.context_generation,
          session.content_generation, session.purge_fenced]);
      await client.query(`INSERT INTO memda.conversation_context_generations
        (id, session_id, generation, reason, summary, token_count, created_at)
        VALUES ($1, $2, 1, 'initial', '', 0,
                to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))`,
      [`context-generation:${session.id}:1`, session.id]);
      await appendConversationEventPg(client, {
        session_id: session.id,
        event_type: session.parent_session_id ? 'session_forked' : 'session_created',
        entity_type: 'session',
        entity_id: session.id,
        payload: {
          parent_session_id: session.parent_session_id,
          forked_from_turn_id: session.forked_from_turn_id,
        },
      });
      return conversationIntFields(inserted.rows[0]);
    });
  },
  async appendConversationTurn(pool, [input = {}, forcedId]) {
    if (!input.session_id || input.prompt == null) throw new Error('Conversation turn requires session_id and prompt');
    return withPgTx(pool, async (client) => {
      const sourceKey = input.source_key || (input.source_message_id ? `chat-message:${input.source_message_id}` : null);
      const preflight = await client.query(
        `WITH locked_session AS MATERIALIZED (
           SELECT id
             FROM memda.conversation_sessions
            WHERE id = $1
            FOR UPDATE
         ), existing AS (
           SELECT t.*
             FROM memda.conversation_events e
             JOIN memda.conversation_turns t ON t.id = e.entity_id
            WHERE $2::text IS NOT NULL
              AND e.session_id = $1
              AND e.source_key = $2
            LIMIT 1
         ), reference_state AS (
           SELECT
             ($3::text IS NULL OR COUNT(*) FILTER (
               WHERE id = $3 AND session_id = $1
             ) > 0) AS edit_valid,
             ($4::text IS NULL OR COUNT(*) FILTER (
               WHERE id = $4 AND session_id = $1
             ) > 0) AS retry_valid
             FROM memda.conversation_turns
            WHERE id = ANY(array_remove(ARRAY[$3::text, $4::text], NULL))
         ), turn_state AS (
           SELECT (array_agg(id ORDER BY turn_seq DESC))[1] AS latest_id,
                  COALESCE(MAX(turn_seq), 0) + 1 AS next_seq
             FROM memda.conversation_turns
            WHERE session_id = $1
         )
         SELECT (SELECT to_jsonb(e) FROM existing e) AS existing_turn,
                r.edit_valid,
                r.retry_valid,
                s.latest_id,
                s.next_seq,
                (SELECT id FROM locked_session) AS locked_session_id
           FROM reference_state r
          CROSS JOIN turn_state s`,
        [input.session_id, sourceKey, input.edit_of_turn_id || null, input.retry_of_turn_id || null],
      );
      const state = preflight.rows[0] || {};
      if (state.existing_turn) {
        const turn = conversationIntFields(chatJsonValue(state.existing_turn, state.existing_turn));
        return { ...turn, attachments: [] };
      }
      if (!state.edit_valid) {
        throw new Error('edit_of_turn_id must reference a turn in the same conversation session');
      }
      if (!state.retry_valid) {
        throw new Error('retry_of_turn_id must reference a turn in the same conversation session');
      }
      const parent = input.parent_turn_id === undefined
        ? (state.latest_id || null)
        : input.parent_turn_id;
      const turn = {
        id: forcedId != null ? String(forcedId) : (input.id || require('crypto').randomUUID()),
        session_id: input.session_id,
        turn_seq: Number(state.next_seq),
        prompt: String(input.prompt),
        parent_turn_id: parent || null,
        edit_of_turn_id: input.edit_of_turn_id || null,
        retry_of_turn_id: input.retry_of_turn_id || null,
        source_message_id: input.source_message_id || null,
        origin_turn_id: input.origin_turn_id || null,
      };
      const inserted = await client.query(
        `INSERT INTO memda.conversation_turns
           (id, session_id, turn_seq, prompt, parent_turn_id,
            edit_of_turn_id, retry_of_turn_id, source_message_id, origin_turn_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
                 to_char(now(), 'YYYY-MM-DD HH24:MI:SS')) RETURNING *`,
        [turn.id, turn.session_id, turn.turn_seq, turn.prompt,
          turn.parent_turn_id, turn.edit_of_turn_id, turn.retry_of_turn_id, turn.source_message_id,
          turn.origin_turn_id]);
      if (turn.source_message_id) {
        await client.query(`INSERT INTO memda.conversation_item_sources
          (session_id, source_message_id, item_type, item_id, source_role, source_ordinal,
           payload_hash, created_at)
          VALUES ($1, $2, 'turn', $3, $4, $5, $6,
                  to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))`,
        [turn.session_id, turn.source_message_id, turn.id, input.source_role || 'user',
          input.source_ordinal ?? ((turn.turn_seq - 1) * 1000000),
          input.source_payload_hash || '']);
      }
      await appendConversationEventPg(client, {
        session_id: turn.session_id, event_type: 'turn_appended', entity_type: 'turn',
        entity_id: turn.id, source_key: sourceKey,
        payload: {
          turn_seq: turn.turn_seq,
          parent_turn_id: turn.parent_turn_id,
          edit_of_turn_id: turn.edit_of_turn_id,
          source_message_id: turn.source_message_id,
        },
      });
      const row = conversationIntFields(inserted.rows[0]);
      return { ...row, attachments: [] };
    });
  },
  async appendRunAttempt(pool, [input = {}, forcedId]) {
    if (!input.session_id || !input.turn_id) throw new Error('Run attempt requires session_id and turn_id');
    return withPgTx(pool, async (client) => {
      const sourceKey = input.source_key || (input.source_message_id ? `chat-message:${input.source_message_id}` : null);
      if (sourceKey) {
        const existing = await client.query(
          `SELECT a.* FROM memda.conversation_events e
             JOIN memda.conversation_attempts a ON a.id = e.entity_id
            WHERE e.session_id = $1 AND e.source_key = $2 AND e.entity_type = 'attempt'`,
          [input.session_id, sourceKey]);
        if (existing.rows[0]) return conversationIntFields(existing.rows[0]);
      }
      const lockedTurn = await client.query(
        'SELECT id, turn_seq FROM memda.conversation_turns WHERE id = $1 FOR UPDATE', [input.turn_id]);
      const next = await client.query(
        'SELECT COALESCE(MAX(attempt_no), 0) + 1 AS n FROM memda.conversation_attempts WHERE turn_id = $1',
        [input.turn_id]);
      const attemptId = forcedId != null ? String(forcedId) : (input.id || require('crypto').randomUUID());
      let snapshotId = null;
      // A present context_window is its own
      // signal a snapshot row is worth recording (mirrors
      // brain/conversation.js's SQLite _appendRunAttempt), and the row now
      // carries context_window_source too.
      if (Array.isArray(input.context_messages) || input.context_state_present === true || input.context_window != null) {
        snapshotId = require('crypto').randomUUID();
        await client.query(
          `INSERT INTO memda.conversation_context_snapshots
             (id, session_id, turn_id, attempt_id, token_count, context_window, context_window_source,
              context_generation, head_uuid, active_path_leaf_count, token_source, model_registry_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [snapshotId, input.session_id, input.turn_id, attemptId,
            input.token_count ?? null, input.context_window ?? null, input.context_window_source ?? null, input.context_generation || 1,
            input.head_uuid || null,
            input.active_path_leaf_count ?? (Array.isArray(input.context_messages) ? input.context_messages.length : null),
            input.token_source || null, input.model_registry_id || null]);
      }
      const terminal = ['completed', 'failed', 'cancelled', 'interrupted'].includes(input.status);
      const inserted = await client.query(
        `INSERT INTO memda.conversation_attempts
           (id, session_id, turn_id, attempt_no, status, provider, model_id, response,
            context_snapshot_id, completed_at, source_message_id, created_at, origin_attempt_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                 COALESCE($12, to_char(now(), 'YYYY-MM-DD HH24:MI:SS')), $13)
         RETURNING *`,
        [attemptId, input.session_id, input.turn_id, Number(next.rows[0].n), input.status || 'running',
          input.provider || null, input.model_id || null, input.response ?? null,
          snapshotId, input.completed_at || (terminal ? new Date().toISOString() : null),
          input.source_message_id || null, input.created_at || null, input.origin_attempt_id || null]);
      const attempt = conversationIntFields(inserted.rows[0]);
      if (attempt.source_message_id) {
        await client.query(`INSERT INTO memda.conversation_item_sources
          (session_id, source_message_id, item_type, item_id, source_role, source_ordinal,
           payload_hash, created_at)
          VALUES ($1, $2, 'attempt', $3, $4, $5, $6,
                  to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))`,
        [input.session_id, attempt.source_message_id, attempt.id, input.source_role || 'assistant',
          input.source_ordinal
            ?? ((Number(lockedTurn.rows[0]?.turn_seq || 1) - 1) * 1000000 + attempt.attempt_no),
          input.source_payload_hash || '']);
      }
      await appendConversationEventPg(client, {
        session_id: input.session_id, event_type: 'attempt_appended', entity_type: 'attempt',
        entity_id: attempt.id, source_key: sourceKey,
        payload: {
          turn_id: input.turn_id,
          attempt_no: attempt.attempt_no,
          status: attempt.status,
          source_message_id: attempt.source_message_id,
        },
      });
      return attempt;
    });
  },
  async getContextSnapshot(pool, [id]) {
    const { rows } = await pool.query('SELECT * FROM memda.conversation_context_snapshots WHERE id = $1', [id]);
    const row = conversationIntFields(rows[0]);
    return row ? { ...row, messages: [], provider_request_ref: null } : null;
  },
  async materializeConversationTranscript(pool, [input = {}]) {
    if (Number(input.schema_version) !== 1) {
      const error = new Error('Conversation materialization schema_version must be 1');
      error.code = 'canonical_schema_unsupported';
      throw error;
    }
    const sessionId = String(input.session_id || '').trim();
    const source = input.source && typeof input.source === 'object' ? input.source : {};
    const turns = Array.isArray(input.turns) ? input.turns.slice()
      .sort((left, right) => Number(left.source_ordinal) - Number(right.source_ordinal)) : [];
    if (!sessionId || source.kind !== 'ctm' || !String(source.identity_digest || '').trim()
      || Number(source.prompt_count) !== turns.length) {
      const error = new Error('Conversation materialization requires a complete CTM source manifest');
      error.code = 'canonical_source_invalid';
      throw error;
    }
    const desiredAliases = new Map();
    const priorTurnSources = new Set();
    for (const turn of turns) {
      const turnSource = String(turn?.source_message_id || '').trim();
      const turnAliases = Array.isArray(turn?.source_aliases) ? turn.source_aliases : [];
      if (!turnSource || turn.prompt == null
        || !turnAliases.some((entry) => String(entry?.source_message_id || '') === turnSource)
        || (turn.parent_source_message_id && !priorTurnSources.has(String(turn.parent_source_message_id)))) {
        const error = new Error('Conversation materialization has incomplete turn topology');
        error.code = 'canonical_source_topology_invalid';
        throw error;
      }
      priorTurnSources.add(turnSource);
      const register = (entry, itemType, item, ownerTurn) => {
        const sourceId = String(entry?.source_message_id || '').trim();
        const payloadHash = String(entry?.payload_hash || '').trim();
        const owner = `${itemType}:${item.source_message_id}`;
        if (!sourceId || !payloadHash || (desiredAliases.has(sourceId)
          && desiredAliases.get(sourceId).owner !== owner)) {
          const error = new Error(`Source identity ${sourceId} is invalid or belongs to multiple items`);
          error.code = 'canonical_source_identity_conflict';
          throw error;
        }
        desiredAliases.set(sourceId, { owner, itemType, item, ownerTurn, entry });
      };
      for (const entry of turnAliases) register(entry, 'turn', turn, turn);
      for (const attempt of (Array.isArray(turn.attempts) ? turn.attempts : [])) {
        const attemptSource = String(attempt?.source_message_id || '').trim();
        const aliases = Array.isArray(attempt?.source_aliases) ? attempt.source_aliases : [];
        if (!attemptSource || !aliases.some((entry) => String(entry?.source_message_id || '') === attemptSource)) {
          const error = new Error('Conversation materialization attempt omits its primary source alias');
          error.code = 'canonical_source_incomplete';
          throw error;
        }
        for (const entry of aliases) register(entry, 'attempt', attempt, turn);
      }
    }

    return withPgTx(pool, async (client) => {
      // Serialize enrollment for this conversation even before its session row exists.
      // A row lock cannot protect two concurrent first-time materializations.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [sessionId]);
      const sessionResult = await client.query(
        'SELECT * FROM memda.conversation_sessions WHERE id = $1 FOR UPDATE', [sessionId]);
      const existingSession = sessionResult.rows[0] || null;
      const priorCoverageResult = await client.query(
        'SELECT * FROM memda.conversation_materializations WHERE session_id = $1', [sessionId]);
      const priorCoverage = priorCoverageResult.rows[0] || null;
      if (!existingSession) {
        await HANDLERS.createConversationSession(client, [{
          id: sessionId, title: input.title || 'Imported conversation',
        }]);
      }

      const existingAliases = await client.query(
        'SELECT * FROM memda.conversation_item_sources WHERE session_id = $1', [sessionId]);
      for (const row of existingAliases.rows) {
        const desired = desiredAliases.get(String(row.source_message_id));
        if (!desired) {
          const error = new Error(`Source envelope omits existing identity ${row.source_message_id}`);
          error.code = 'canonical_source_incomplete';
          throw error;
        }
        if (desired.itemType !== row.item_type
          || (row.payload_hash && desired.entry.payload_hash !== row.payload_hash)) {
          const error = new Error(`Source identity ${row.source_message_id} changed payload or type`);
          error.code = 'canonical_source_identity_conflict';
          throw error;
        }
      }
      const existingTurns = await client.query(
        'SELECT * FROM memda.conversation_turns WHERE session_id = $1 ORDER BY turn_seq', [sessionId]);
      for (const row of existingTurns.rows) {
        const desired = row.source_message_id && desiredAliases.get(String(row.source_message_id));
        if (!desired || desired.itemType !== 'turn' || String(desired.item.prompt) !== String(row.prompt)) {
          const error = new Error(`Existing turn source ${row.source_message_id || row.id} conflicts with CTM history`);
          error.code = 'canonical_source_identity_conflict';
          throw error;
        }
      }
      const existingAttempts = await client.query(
        'SELECT * FROM memda.conversation_attempts WHERE session_id = $1 ORDER BY turn_id, attempt_no', [sessionId]);
      for (const row of existingAttempts.rows) {
        const desired = row.source_message_id && desiredAliases.get(String(row.source_message_id));
        if (!desired || desired.itemType !== 'attempt'
          || String(desired.item.response ?? '') !== String(row.response ?? '')) {
          const error = new Error(`Existing attempt source ${row.source_message_id || row.id} conflicts with CTM history`);
          error.code = 'canonical_source_identity_conflict';
          throw error;
        }
      }

      let changed = !existingSession;
      const turnIdBySource = new Map();
      const attemptIdBySource = new Map();
      const findExistingItem = async (itemType, item) => {
        const sourceIds = (Array.isArray(item.source_aliases) ? item.source_aliases : [])
          .map((entry) => String(entry.source_message_id));
        const aliasRows = sourceIds.length ? await client.query(
          `SELECT item_type, item_id FROM memda.conversation_item_sources
            WHERE session_id = $1 AND source_message_id = ANY($2::text[])`, [sessionId, sourceIds])
          : { rows: [] };
        const ids = new Set();
        for (const row of aliasRows.rows) {
          if (row.item_type !== itemType) {
            const error = new Error(`Source identity changed item type for ${item.source_message_id}`);
            error.code = 'canonical_source_identity_conflict';
            throw error;
          }
          ids.add(row.item_id);
        }
        const table = itemType === 'turn' ? 'conversation_turns' : 'conversation_attempts';
        const primary = await client.query(
          `SELECT id FROM memda.${table} WHERE session_id = $1 AND source_message_id = $2`,
          [sessionId, item.source_message_id]);
        if (primary.rows[0]) ids.add(primary.rows[0].id);
        if (ids.size > 1) {
          const error = new Error(`Aliases for ${item.source_message_id} resolve to multiple items`);
          error.code = 'canonical_source_identity_conflict';
          throw error;
        }
        return ids.size ? Array.from(ids)[0] : null;
      };
      const insertAliases = async (itemType, itemId, entries) => {
        for (const entry of entries) {
          const result = await client.query(`INSERT INTO memda.conversation_item_sources
            (session_id, source_message_id, item_type, item_id, source_role, source_ordinal,
             payload_hash, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
            ON CONFLICT (session_id, source_message_id) DO NOTHING`,
          [sessionId, entry.source_message_id, itemType, itemId, entry.source_role || '',
            Number(entry.source_ordinal), entry.payload_hash]);
          if (result.rowCount) changed = true;
          if (!result.rowCount) {
            const upgraded = await client.query(`UPDATE memda.conversation_item_sources
              SET source_role = $1, source_ordinal = $2, payload_hash = $3
              WHERE session_id = $4 AND source_message_id = $5 AND item_type = $6 AND item_id = $7
                AND (payload_hash = '' OR payload_hash = $3)
                AND (source_role <> $1 OR source_ordinal <> $2 OR payload_hash <> $3)`,
            [entry.source_role || '', Number(entry.source_ordinal), entry.payload_hash,
              sessionId, entry.source_message_id, itemType, itemId]);
            if (upgraded.rowCount) changed = true;
          }
        }
      };

      for (const turn of turns) {
        let turnId = await findExistingItem('turn', turn);
        if (!turnId) {
          const primaryAlias = turn.source_aliases.find(
            (entry) => entry.source_message_id === turn.source_message_id
          );
          const appended = await HANDLERS.appendConversationTurn(client, [{
            session_id: sessionId, prompt: turn.prompt,
            attachments: Array.isArray(turn.attachments) ? turn.attachments : [],
            parent_turn_id: null, source_message_id: turn.source_message_id,
            source_role: primaryAlias?.source_role,
            source_ordinal: primaryAlias?.source_ordinal,
            source_payload_hash: primaryAlias?.payload_hash,
          }]);
          turnId = appended.id;
          changed = true;
        }
        turnIdBySource.set(String(turn.source_message_id), turnId);
        await insertAliases('turn', turnId, turn.source_aliases);
      }
      for (const turn of turns) {
        const turnId = turnIdBySource.get(String(turn.source_message_id));
        const attempts = (Array.isArray(turn.attempts) ? turn.attempts : [])
          .slice().sort((left, right) => Number(left.source_ordinal) - Number(right.source_ordinal));
        for (const attempt of attempts) {
          let attemptId = await findExistingItem('attempt', attempt);
          if (!attemptId) {
            const primaryAlias = attempt.source_aliases.find(
              (entry) => entry.source_message_id === attempt.source_message_id
            );
            const appended = await HANDLERS.appendRunAttempt(client, [{
              session_id: sessionId, turn_id: turnId, status: attempt.status,
              provider: attempt.provider, model_id: attempt.model_id,
              response: attempt.response, error: attempt.error,
              source_message_id: attempt.source_message_id,
              source_role: primaryAlias?.source_role,
              source_ordinal: primaryAlias?.source_ordinal,
              source_payload_hash: primaryAlias?.payload_hash,
              created_at: attempt.created_at, completed_at: attempt.completed_at,
            }]);
            attemptId = appended.id;
            changed = true;
          } else {
            const owner = await client.query(
              'SELECT turn_id FROM memda.conversation_attempts WHERE id = $1 AND session_id = $2',
              [attemptId, sessionId]);
            if (!owner.rows[0] || owner.rows[0].turn_id !== turnId) {
              const error = new Error(`Attempt ${attempt.source_message_id} changed owning turn`);
              error.code = 'canonical_source_identity_conflict';
              throw error;
            }
          }
          attemptIdBySource.set(String(attempt.source_message_id), attemptId);
          await insertAliases('attempt', attemptId, attempt.source_aliases);
        }
      }

      const desiredTurnIds = turns.map((turn) => turnIdBySource.get(String(turn.source_message_id)));
      const currentTurns = await client.query(
        'SELECT id FROM memda.conversation_turns WHERE session_id = $1 ORDER BY turn_seq', [sessionId]);
      if (currentTurns.rows.length !== desiredTurnIds.length
        || currentTurns.rows.some((row, index) => row.id !== desiredTurnIds[index])) {
        await client.query('UPDATE memda.conversation_turns SET turn_seq = -turn_seq WHERE session_id = $1', [sessionId]);
        for (let index = 0; index < desiredTurnIds.length; index += 1) {
          await client.query(
            'UPDATE memda.conversation_turns SET turn_seq = $1 WHERE id = $2 AND session_id = $3',
            [index + 1, desiredTurnIds[index], sessionId]);
        }
        changed = true;
      }
      for (const turn of turns) {
        const turnId = turnIdBySource.get(String(turn.source_message_id));
        const parentId = turn.parent_source_message_id
          ? turnIdBySource.get(String(turn.parent_source_message_id)) : null;
        const parent = await client.query(
          'SELECT parent_turn_id FROM memda.conversation_turns WHERE id = $1', [turnId]);
        if ((parent.rows[0]?.parent_turn_id || null) !== (parentId || null)) {
          await client.query('UPDATE memda.conversation_turns SET parent_turn_id = $1 WHERE id = $2', [parentId, turnId]);
          changed = true;
        }
        const attempts = (Array.isArray(turn.attempts) ? turn.attempts : [])
          .slice().sort((left, right) => Number(left.source_ordinal) - Number(right.source_ordinal));
        const desiredAttemptIds = attempts.map((attempt) => attemptIdBySource.get(String(attempt.source_message_id)));
        const currentAttempts = await client.query(
          'SELECT id FROM memda.conversation_attempts WHERE turn_id = $1 ORDER BY attempt_no', [turnId]);
        if (currentAttempts.rows.length !== desiredAttemptIds.length
          || currentAttempts.rows.some((row, index) => row.id !== desiredAttemptIds[index])) {
          await client.query('UPDATE memda.conversation_attempts SET attempt_no = -attempt_no WHERE turn_id = $1', [turnId]);
          for (let index = 0; index < desiredAttemptIds.length; index += 1) {
            await client.query(
              'UPDATE memda.conversation_attempts SET attempt_no = $1 WHERE id = $2 AND turn_id = $3',
              [index + 1, desiredAttemptIds[index], turnId]);
          }
          changed = true;
        }
      }

      const coverageResult = await client.query(`INSERT INTO memda.conversation_materializations
        (session_id, source_kind, source_schema_version, source_projection_epoch,
         source_identity_digest, source_row_count, source_prompt_count, status, last_error_code,
         materialized_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'complete', '',
                to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
        ON CONFLICT (session_id) DO UPDATE SET
          source_kind=excluded.source_kind, source_schema_version=excluded.source_schema_version,
          source_projection_epoch=excluded.source_projection_epoch,
          source_identity_digest=excluded.source_identity_digest,
          source_row_count=excluded.source_row_count, source_prompt_count=excluded.source_prompt_count,
          status='complete', last_error_code='', updated_at=to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
        WHERE (conversation_materializations.source_kind,
               conversation_materializations.source_schema_version,
               conversation_materializations.source_projection_epoch,
               conversation_materializations.source_identity_digest,
               conversation_materializations.source_row_count,
               conversation_materializations.source_prompt_count,
               conversation_materializations.status,
               conversation_materializations.last_error_code)
          IS DISTINCT FROM
              (excluded.source_kind, excluded.source_schema_version,
               excluded.source_projection_epoch, excluded.source_identity_digest,
               excluded.source_row_count, excluded.source_prompt_count, 'complete', '')
        RETURNING *`, [sessionId, source.kind, Number(source.schema_version || 1),
        Number(source.projection_epoch || 1), String(source.identity_digest),
        Number(source.row_count), Number(source.prompt_count)]);
      const coverage = conversationIntFields(coverageResult.rows[0] || (await client.query(
        'SELECT * FROM memda.conversation_materializations WHERE session_id = $1', [sessionId],
      )).rows[0]);
      return {
        session_id: sessionId,
        created: !existingSession,
        replayed: !changed && priorCoverage?.source_identity_digest === source.identity_digest,
        turn_count: turns.length,
        attempt_count: turns.reduce((count, turn) => count
          + (Array.isArray(turn.attempts) ? turn.attempts.length : 0), 0),
        coverage: {
          status: coverage.status,
          source_kind: coverage.source_kind,
          source_projection_epoch: Number(coverage.source_projection_epoch),
          source_identity_digest: coverage.source_identity_digest,
          source_row_count: Number(coverage.source_row_count),
          source_prompt_count: Number(coverage.source_prompt_count),
        },
      };
    });
  },
  async getConversationMaterialization(pool, [sessionId]) {
    if (!sessionId) return null;
    const { rows } = await pool.query(
      'SELECT * FROM memda.conversation_materializations WHERE session_id = $1', [sessionId]);
    return conversationIntFields(rows[0]) || null;
  },
  async resolveConversationItemBySourceMessage(pool, [sessionId, sourceMessageId]) {
    if (!sessionId || !sourceMessageId) return null;
    const alias = await pool.query(`SELECT item_type, item_id
      FROM memda.conversation_item_sources WHERE session_id = $1 AND source_message_id = $2`,
    [sessionId, sourceMessageId]);
    if (alias.rows[0]) {
      if (alias.rows[0].item_type === 'turn') {
        return { ...alias.rows[0], turn_id: alias.rows[0].item_id, source_message_id: sourceMessageId };
      }
      const attempt = await pool.query(
        'SELECT turn_id FROM memda.conversation_attempts WHERE id = $1 AND session_id = $2',
        [alias.rows[0].item_id, sessionId]);
      return attempt.rows[0]
        ? { ...alias.rows[0], turn_id: attempt.rows[0].turn_id, source_message_id: sourceMessageId }
        : null;
    }
    const turn = await pool.query(
      'SELECT id FROM memda.conversation_turns WHERE session_id = $1 AND source_message_id = $2',
      [sessionId, sourceMessageId]);
    if (turn.rows[0]) {
      return { item_type: 'turn', item_id: turn.rows[0].id, turn_id: turn.rows[0].id, source_message_id: sourceMessageId };
    }
    const attempt = await pool.query(
      'SELECT id, turn_id FROM memda.conversation_attempts WHERE session_id = $1 AND source_message_id = $2',
      [sessionId, sourceMessageId]);
    return attempt.rows[0]
      ? { item_type: 'attempt', item_id: attempt.rows[0].id,
        turn_id: attempt.rows[0].turn_id, source_message_id: sourceMessageId }
      : null;
  },
  async getConversationProjection(pool, [sessionId, options = {}]) {
    return conversationProjectionPg(pool, sessionId, !!options.include_deleted);
  },
// @a4-epilogue-begin
}), {
  keys: [
    'insertShadowResult', 'updateShadowResultEval', 'getShadowResultById', 'getModelWinRates',
    'getModelWinRatesForModel', 'getBestWorstExamples', 'upsertSkillUsage', 'listSkillUsage', 'insertSkill',
    'getSkill', 'listSkillsMeta', 'listSkillExecutionStats', 'insertSkillExecution', 'listSkillExecutions',
    'deleteSkill', 'setSlackDmAlias', 'getSlackDmChannelForUser', 'addStartupTask', 'updateStartupTaskLabel',
    'updateStartupTaskMcpProfile', 'updateStartupTaskBranch', 'updateStartupTaskCwd',
    'updateStartupTaskAgentSession', 'removeStartupTask', 'markStartupTaskExited', 'heartbeatStartupTasks',
    'markStartupTaskUserPromptInput', 'getStartupTask', 'listStartupTasks', 'clearStartupTasks',
    'insertChatMessage', 'insertChatMessagePart', 'listChatMessages', 'listChatMessageParts',
    'clearChatSession', 'createConversationSession', 'appendConversationTurn', 'appendRunAttempt',
    'getContextSnapshot', 'materializeConversationTranscript', 'getConversationMaterialization',
    'resolveConversationItemBySourceMessage', 'getConversationProjection',
  ],
});
}; // @a4-epilogue-end
