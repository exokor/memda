// @a4-section pg-backend/handlers-b mode=object (71 members of object HANDLERS) -- moved verbatim from ../pg-backend.js (V lines 5482-6610) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let CURRENT_LOCATION_STATE_ID, PROJECT_JOURNAL_OPEN_WORK_LIMIT, approvalRuleSelect, autoApprovalSelect,
  boundedLimit, checkpointSelect, currentStateSelect, effectiveMemoryRow, knowledgeSelect, memoryQueryTerms,
  memorySelect, normReviewAnchor, normReviewSeverity, normReviewSide, normReviewStatus, parseCheckpointMetadata,
  permissionLogSelect, permissionRuleSelect, reviewCommentSelect, reviewSelect, runSingle, schedulerStateSelect,
  sourceForCheckpoint, unitNormalize, warnMissingRowDrift, withPgTx;
srv.$mirrors({
  CURRENT_LOCATION_STATE_ID: (v) => { CURRENT_LOCATION_STATE_ID = v; },
  PROJECT_JOURNAL_OPEN_WORK_LIMIT: (v) => { PROJECT_JOURNAL_OPEN_WORK_LIMIT = v; },
  approvalRuleSelect: (v) => { approvalRuleSelect = v; },
  autoApprovalSelect: (v) => { autoApprovalSelect = v; }, boundedLimit: (v) => { boundedLimit = v; },
  checkpointSelect: (v) => { checkpointSelect = v; }, currentStateSelect: (v) => { currentStateSelect = v; },
  effectiveMemoryRow: (v) => { effectiveMemoryRow = v; }, knowledgeSelect: (v) => { knowledgeSelect = v; },
  memoryQueryTerms: (v) => { memoryQueryTerms = v; }, memorySelect: (v) => { memorySelect = v; },
  normReviewAnchor: (v) => { normReviewAnchor = v; }, normReviewSeverity: (v) => { normReviewSeverity = v; },
  normReviewSide: (v) => { normReviewSide = v; }, normReviewStatus: (v) => { normReviewStatus = v; },
  parseCheckpointMetadata: (v) => { parseCheckpointMetadata = v; },
  permissionLogSelect: (v) => { permissionLogSelect = v; },
  permissionRuleSelect: (v) => { permissionRuleSelect = v; },
  reviewCommentSelect: (v) => { reviewCommentSelect = v; }, reviewSelect: (v) => { reviewSelect = v; },
  runSingle: (v) => { runSingle = v; }, schedulerStateSelect: (v) => { schedulerStateSelect = v; },
  sourceForCheckpoint: (v) => { sourceForCheckpoint = v; }, unitNormalize: (v) => { unitNormalize = v; },
  warnMissingRowDrift: (v) => { warnMissingRowDrift = v; }, withPgTx: (v) => { withPgTx = v; },
});
srv.$members(() => ({
// @a4-prelude-end
  async setAlwaysAsk(pool, [toolName, alwaysAsk]) {
    if (alwaysAsk) {
      const result = await pool.query('UPDATE ctm.perm_rules SET always_ask = 1 WHERE rule = $1', [toolName]);
      if ((result.rowCount || 0) === 0) {
        await pool.query(
          `INSERT INTO ctm.perm_rules (rule, list_type, scope, project, always_ask)
           VALUES ($1, 'allow', 'global', '__global__', 1)
           ON CONFLICT (rule, list_type, project) DO NOTHING`,
          [toolName],
        );
      }
    } else {
      await pool.query('UPDATE ctm.perm_rules SET always_ask = 0 WHERE rule = $1', [toolName]);
    }
    return undefined;
  },

  async listPermissionRules(pool) {
    const { rows } = await pool.query(`SELECT ${permissionRuleSelect('r')} FROM ctm.permission_rules r ORDER BY r.tool_name, r.pattern`);
    return rows;
  },

  async upsertPermissionRule(pool, [input = {}]) {
    await pool.query(
      `INSERT INTO ctm.permission_rules (tool_name, pattern, action, project_path)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tool_name, pattern, project_path) DO UPDATE SET action = excluded.action`,
      [input.tool_name, input.pattern || '*', input.action || 'ask', input.project_path || '*'],
    );
    return undefined;
  },

  async deletePermissionRule(pool, [id]) {
    await pool.query('DELETE FROM ctm.permission_rules WHERE id = $1', [id]);
    return undefined;
  },

  async listPermissionLog(pool, [filter = {}]) {
    if (filter.tool_name) return [];
    const params = [];
    let sql = `SELECT ${permissionLogSelect('l')} FROM ctm.permission_log l WHERE 1=1`;
    if (filter.session_id) { params.push(filter.session_id); sql += ` AND l.session_id = $${params.length}`; }
    sql += ' ORDER BY l.timestamp DESC';
    const limit = boundedLimit(filter.limit);
    if (limit) { params.push(limit); sql += ` LIMIT $${params.length}`; }
    const { rows } = await pool.query(sql, params);
    return rows;
  },

  async addPermissionLog(pool, [input = {}, forcedId]) {
    const cols = ['session_id', 'action_taken'];
    const params = [input.session_id || '', input.action_taken || ''];
    if (forcedId != null) {
      cols.unshift('id');
      params.unshift(Number(forcedId));
    }
    const placeholders = params.map((_, i) => `$${i + 1}`).join(', ');
    await pool.query(
      `INSERT INTO ctm.permission_log (${cols.join(', ')})
       VALUES (${placeholders})
       ON CONFLICT DO NOTHING`,
      params,
    );
    return undefined;
  },

  // CTM code reviews + comments
  async createReview(pool, [input = {}, forcedId]) {
    const cols = ['session_id', 'project_path', 'review_type', 'artifact_path', 'artifact_hash', 'base_ref', 'status', 'summary', 'file_count', 'comment_count'];
    const params = [
      input.session_id || null, input.project_path, input.review_type || 'code',
      input.artifact_path || '', input.artifact_hash || '', input.base_ref || '',
      'draft', '', 0, 0,
    ];
    if (forcedId != null) { cols.unshift('id'); params.unshift(Number(forcedId)); }
    // Build $-placeholders from the FINAL params, then append literal timestamp
    // exprs (mirroring SQLite's datetime('now') text shape) as extra columns.
    const placeholders = params.map((_, i) => `$${i + 1}`);
    cols.push('created_at', 'updated_at');
    placeholders.push(`to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`, `to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`);
    const { rows } = await pool.query(
      `INSERT INTO ctm.code_reviews (${cols.join(', ')}) VALUES (${placeholders.join(', ')})
       ON CONFLICT (id) DO NOTHING RETURNING id::int AS id`,
      params,
    );
    return rows[0] ? rows[0].id : null;
  },
  async getReview(pool, [id]) {
    const { rows } = await pool.query(`SELECT ${reviewSelect('r')} FROM ctm.code_reviews r WHERE r.id = $1`, [id]);
    if (!rows[0]) return null;
    const review = rows[0];
    const comments = await pool.query(
      `SELECT ${reviewCommentSelect('c')} FROM ctm.review_comments c WHERE c.review_id = $1 ORDER BY c.file_path, c.line_start`,
      [id],
    );
    review.comments = comments.rows;
    return review;
  },
  async listReviews(pool, [filter = {}]) {
    const { project_path, session_id, review_type, artifact_path, limit = 50 } = filter;
    const where = [];
    const params = [];
    if (project_path) { params.push(project_path); where.push(`project_path = $${params.length}`); }
    if (session_id) { params.push(session_id); where.push(`session_id = $${params.length}`); }
    if (review_type) { params.push(review_type); where.push(`review_type = $${params.length}`); }
    if (artifact_path) { params.push(artifact_path); where.push(`artifact_path = $${params.length}`); }
    params.push(limit);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const { rows } = await pool.query(
      `SELECT ${reviewSelect('r')} FROM ctm.code_reviews r ${clause} ORDER BY r.created_at DESC LIMIT $${params.length}`,
      params,
    );
    return rows;
  },
  async updateReview(pool, [id, patch = {}]) {
    const sets = [`updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`];
    const params = [];
    const set = (col, val) => { params.push(val); sets.push(`${col} = $${params.length}`); };
    if (patch.status !== undefined) {
      set('status', patch.status);
      if (patch.status === 'submitted') sets.push(`submitted_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`);
    }
    if (patch.summary !== undefined) set('summary', patch.summary);
    if (patch.file_count !== undefined) set('file_count', patch.file_count);
    if (patch.base_ref !== undefined) set('base_ref', patch.base_ref);
    if (patch.review_type !== undefined) set('review_type', patch.review_type || 'code');
    if (patch.artifact_path !== undefined) set('artifact_path', patch.artifact_path || '');
    if (patch.artifact_hash !== undefined) set('artifact_hash', patch.artifact_hash || '');
    params.push(id);
    await pool.query(`UPDATE ctm.code_reviews SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    return undefined;
  },
  async deleteReview(pool, [id]) {
    await pool.query('DELETE FROM ctm.code_reviews WHERE id = $1', [id]);
    return undefined;
  },
  async addReviewComment(pool, [input = {}, forcedId]) {
    return withPgTx(pool, async (client) => {
      // status defaults to 'open' in SQLite; the ported schema dropped defaults,
      // so set it explicitly to keep the shadow row byte-identical.
      const cols = ['review_id', 'file_path', 'line_start', 'line_end', 'side', 'anchor_kind', 'block_id', 'body', 'severity', 'status', 'ai_generated'];
      const params = [
        input.review_id, input.file_path, input.line_start, input.line_end || input.line_start,
        normReviewSide(input.side), normReviewAnchor(input.anchor_kind),
        String(input.block_id || '').slice(0, 512), input.body,
        normReviewSeverity(input.severity), 'open', input.ai_generated ? 1 : 0,
      ];
      if (forcedId != null) { cols.unshift('id'); params.unshift(Number(forcedId)); }
      const placeholders = params.map((_, i) => `$${i + 1}`);
      cols.push('created_at');
      placeholders.push(`to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`);
      const { rows } = await client.query(
        `INSERT INTO ctm.review_comments (${cols.join(', ')}) VALUES (${placeholders.join(', ')})
         ON CONFLICT (id) DO NOTHING RETURNING id::int AS id`,
        params,
      );
      await client.query(
        `UPDATE ctm.code_reviews SET comment_count = (SELECT count(*) FROM ctm.review_comments WHERE review_id = $1) WHERE id = $1`,
        [input.review_id],
      );
      return rows[0] ? rows[0].id : null;
    });
  },
  async updateReviewComment(pool, [id, patch = {}]) {
    const sets = [];
    const params = [];
    const set = (col, val) => { params.push(val); sets.push(`${col} = $${params.length}`); };
    if (patch.body !== undefined) set('body', patch.body);
    if (patch.severity !== undefined) set('severity', normReviewSeverity(patch.severity));
    if (patch.status !== undefined) set('status', normReviewStatus(patch.status));
    if (sets.length === 0) return undefined;
    params.push(id);
    await pool.query(`UPDATE ctm.review_comments SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    return undefined;
  },
  async deleteReviewComment(pool, [id]) {
    return withPgTx(pool, async (client) => {
      const found = await client.query('SELECT review_id::int AS review_id FROM ctm.review_comments WHERE id = $1', [id]);
      await client.query('DELETE FROM ctm.review_comments WHERE id = $1', [id]);
      if (found.rows[0]) {
        const rid = found.rows[0].review_id;
        await client.query(
          `UPDATE ctm.code_reviews SET comment_count = (SELECT count(*) FROM ctm.review_comments WHERE review_id = $1) WHERE id = $1`,
          [rid],
        );
      }
      return undefined;
    });
  },

  // CTM auto-approvals (id-forwarded so toggle/delete stay aligned)
  async listAutoApprovals(pool) {
    const { rows } = await pool.query(`SELECT ${autoApprovalSelect()} FROM ctm.auto_approvals a ORDER BY category, label`);
    return rows;
  },
  async upsertAutoApproval(pool, [input = {}, forcedId]) {
    const cols = ['pattern', 'response', 'label', 'category', 'enabled', 'occurrences'];
    const params = [input.pattern, input.response || 'yes', input.label || '', input.category || '',
      input.enabled == null ? 1 : input.enabled, input.occurrences || 0];
    if (forcedId != null) { cols.unshift('id'); params.unshift(Number(forcedId)); }
    const placeholders = params.map((_, i) => `$${i + 1}`);
    cols.push('created_at');
    placeholders.push(`to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`);
    const { rows } = await pool.query(
      `INSERT INTO ctm.auto_approvals (${cols.join(', ')}) VALUES (${placeholders.join(', ')})
       ON CONFLICT (pattern) DO UPDATE SET
         response = excluded.response, label = excluded.label, category = excluded.category,
         enabled = CASE WHEN excluded.enabled IS NOT NULL THEN excluded.enabled ELSE ctm.auto_approvals.enabled END,
         occurrences = CASE WHEN excluded.occurrences > 0 THEN excluded.occurrences ELSE ctm.auto_approvals.occurrences END
       RETURNING id::int AS id`,
      params,
    );
    return rows[0] ? rows[0].id : null;
  },
  async toggleAutoApproval(pool, [id, enabled]) {
    await pool.query('UPDATE ctm.auto_approvals SET enabled = $1 WHERE id = $2', [enabled ? 1 : 0, id]);
    return undefined;
  },
  async deleteAutoApproval(pool, [id]) {
    await pool.query('DELETE FROM ctm.auto_approvals WHERE id = $1', [id]);
    return undefined;
  },
  async getEnabledAutoApprovals(pool) {
    const { rows } = await pool.query(`SELECT ${autoApprovalSelect()} FROM ctm.auto_approvals a WHERE enabled = 1`);
    return rows;
  },

  // CTM approval_rules (learned agent rules; surrogate id, upsert on natural key
  // `pattern`, id forwarded so later toggle/delete/increment-by-id stay aligned).
  async upsertApprovalRule(pool, [input = {}, forcedId]) {
    // times_matched inserted explicitly (0) — the ported schema drops SQLite's
    // DEFAULT 0, and `times_matched + 1` on a NULL would poison the counter.
    const cols = ['pattern', 'label', 'description', 'category', 'risk_level', 'enabled',
      'times_matched', 'command_signature', 'auto_learned_source'];
    const params = [input.pattern, input.label || '', input.description || '', input.category || '',
      input.riskLevel || 'low', input.enabled ? 1 : 0, 0, input.commandSignature || '', input.autoLearnedSource || ''];
    if (forcedId != null) { cols.unshift('id'); params.unshift(Number(forcedId)); }
    const placeholders = params.map((_, i) => `$${i + 1}`);
    const { rows } = await pool.query(
      `INSERT INTO ctm.approval_rules (${cols.join(', ')}) VALUES (${placeholders.join(', ')})
       ON CONFLICT (pattern) DO UPDATE SET
         label = excluded.label,
         description = CASE WHEN excluded.description != '' THEN excluded.description ELSE ctm.approval_rules.description END,
         category = CASE WHEN excluded.category != '' THEN excluded.category ELSE ctm.approval_rules.category END,
         risk_level = excluded.risk_level,
         command_signature = CASE WHEN excluded.command_signature != '' THEN excluded.command_signature ELSE ctm.approval_rules.command_signature END,
         auto_learned_source = CASE WHEN excluded.auto_learned_source != '' THEN excluded.auto_learned_source ELSE ctm.approval_rules.auto_learned_source END,
         times_matched = ctm.approval_rules.times_matched + 1,
         updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
       RETURNING id::int AS id`,
      params,
    );
    return rows[0] ? rows[0].id : null;
  },
  async listApprovalRules(pool) {
    const { rows } = await pool.query(
      `SELECT ${approvalRuleSelect()} FROM ctm.approval_rules r ORDER BY times_matched DESC, label`);
    return rows;
  },
  async findApprovalRuleBySignature(pool, [signature]) {
    if (!signature) return null;
    const { rows } = await pool.query(
      `SELECT ${approvalRuleSelect()} FROM ctm.approval_rules r WHERE command_signature = $1 AND enabled = 1`, [signature]);
    return rows[0] || null;
  },
  async toggleApprovalRule(pool, [id, enabled]) {
    await pool.query(
      `UPDATE ctm.approval_rules SET enabled = $1, updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE id = $2`,
      [enabled ? 1 : 0, id]);
    return undefined;
  },
  async deleteApprovalRule(pool, [id]) {
    await pool.query('DELETE FROM ctm.approval_rules WHERE id = $1', [id]);
    return undefined;
  },
  async incrementApprovalRuleMatch(pool, [id]) {
    await pool.query(
      `UPDATE ctm.approval_rules SET times_matched = times_matched + 1, updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE id = $1`,
      [id]);
    return undefined;
  },

  // The `tasks` / `task_runs` / `task_notifications` op
  // handlers (insertTask, getTask, listTasks, updateTask, deleteTask, getDueTasks,
  // insertTaskRun, getTaskRun, listTaskRuns, updateTaskRun, insertTaskNotification,
  // listTaskNotifications, summarizeTaskRuns) are gone — brain migration 97 drops
  // the tables. `memda.task_events` and its two handlers
  // (appendTaskEvent / listTaskEvents) are gone the same way — brain migration 99
  // drops the table, and nothing had written it since.
  // The `task_notifications` handlers (insertTaskNotification,
  // listTaskNotifications) and summarizeTaskRuns (which counted `task_runs` rows) are
  // gone — brain migration 97 drops both tables.

  // Memda memda.kv_store
  async getKv(pool, [key]) {
    const { rows } = await pool.query('SELECT value FROM memda.kv_store WHERE key = $1', [key]);
    return rows.length ? rows[0].value : null;
  },
  async setKv(pool, [key, value]) {
    await pool.query(
      `INSERT INTO memda.kv_store (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, value],
    );
    return undefined; // brain.js setKv returns undefined
  },
  async deleteKv(pool, [key]) { await pool.query('DELETE FROM memda.kv_store WHERE key = $1', [key]); },

  // Memda memda.owner (getOwnerName() === getOwner('name'))
  async getOwner(pool, [key]) {
    const { rows } = await pool.query('SELECT value FROM memda.owner WHERE key = $1', [key]);
    return rows.length ? rows[0].value : null;
  },
  async getOwnerName(pool) {
    const { rows } = await pool.query("SELECT value FROM memda.owner WHERE key = 'name'");
    return rows.length ? rows[0].value : null;
  },
  async setOwner(pool, [key, value]) {
    await pool.query(
      `INSERT INTO memda.owner (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
    return undefined;
  },

  async getMemory(pool, [id]) {
    const { rows } = await pool.query(`SELECT ${memorySelect('m')} FROM memda.memories m WHERE m.id = $1`, [id]);
    return effectiveMemoryRow(rows[0]);
  },

  async listMemories(pool, [filter = {}]) {
    const conditions = ['m.archived_at IS NULL'];
    const params = [];
    if (filter.source) { params.push(filter.source); conditions.push(`m.source = $${params.length}`); }
    if (filter.since) { params.push(filter.since); conditions.push(`m.timestamp >= $${params.length}`); }
    if (filter.extractionStatus) { params.push(filter.extractionStatus); conditions.push(`m.extraction_status = $${params.length}`); }
    if (filter.memoryType) { params.push(filter.memoryType); conditions.push(`m.memory_type = $${params.length}`); }
    if (filter.subject) { params.push(filter.subject); conditions.push(`m.subject = $${params.length}`); }
    let sql = `SELECT ${memorySelect('m')} FROM memda.memories m WHERE ${conditions.join(' AND ')} ORDER BY m.timestamp DESC`;
    const limit = boundedLimit(filter.limit);
    if (limit) { params.push(limit); sql += ` LIMIT $${params.length}`; }
    const { rows } = await pool.query(sql, params);
    return rows;
  },

  async listMemoryConsolidationCandidates(pool, [options = {}]) {
    const limit = Math.min(Math.max(Number(options.limit) || 500, 1), 500);
    const { rows } = await pool.query(
      `SELECT ${memorySelect('m')} FROM memda.memories m
        WHERE m.archived_at IS NULL AND m.consolidated_at IS NULL
          AND ((m.source = 'memda-coding' AND m.memory_type = 'coding_journal')
            OR (m.source = 'memda-diary' AND m.memory_type = 'agent_diary')
            OR (m.source IN ('claude-code-jsonl', 'codex-jsonl', 'memda-jsonl')
              AND m.memory_type IN ('coding_session_user_message', 'coding_session_assistant_message', 'coding_session_exchange')))
        ORDER BY m.ingested_at ASC, m.id ASC LIMIT $1`, [limit]);
    return rows;
  },

  async supersedeOpenCodingJournals(pool, [subject, supersededBy, supersededAt]) {
    const sessionId = String(subject || '').trim();
    const successorId = String(supersededBy || '').trim();
    if (!sessionId || !successorId) return 0;
    const timestamp = String(supersededAt || new Date().toISOString());
    const result = await pool.query(
      `WITH head AS (
         SELECT candidate.source_id, candidate.timestamp
           FROM memda.memories AS candidate
          WHERE candidate.archived_at IS NULL
            AND candidate.source = 'memda-coding'
            AND candidate.memory_type = 'coding_journal'
            AND candidate.subject = $1
            AND NULLIF(candidate.source_id, '') IS NOT NULL
            AND storage.jsonb_is_valid(candidate.metadata)
            AND LEFT(LTRIM(COALESCE(candidate.metadata, '')), 1) = '{'
            AND storage.jsonb_text_or_empty(candidate.metadata, 'superseded_by') = ''
          ORDER BY candidate.timestamp DESC,
                   (candidate.source_id = $2) DESC,
                   candidate.source_id DESC
          LIMIT 1
       )
       UPDATE memda.memories AS m
          SET metadata = (
            COALESCE(NULLIF(BTRIM(m.metadata), ''), '{}')::jsonb
            || jsonb_build_object(
              'superseded_by', head.source_id,
              'superseded_at', COALESCE(head.timestamp::text, $3::text),
              'open_work_status', 'superseded'
            )
          )::text
         FROM head
        WHERE m.archived_at IS NULL
          AND m.source = 'memda-coding'
          AND m.memory_type = 'coding_journal'
          AND m.subject = $1
          AND m.source_id IS DISTINCT FROM head.source_id
          AND storage.jsonb_is_valid(m.metadata)
          AND LEFT(LTRIM(COALESCE(m.metadata, '')), 1) = '{'
          AND storage.jsonb_text_or_empty(m.metadata, 'superseded_by') = ''
          AND (storage.jsonb_array_length_or_zero(m.metadata, 'blockers') > 0
            OR storage.jsonb_array_length_or_zero(m.metadata, 'nextSteps') > 0)`,
      [sessionId, successorId, timestamp],
    );
    return result.rowCount || 0;
  },

  async markMemoryConsolidated(pool, [id, consolidatedAt]) {
    const updated = await pool.query(
      'UPDATE memda.memories SET consolidated_at = $2 WHERE id = $1 AND consolidated_at IS NULL RETURNING id',
      [id, String(consolidatedAt || new Date().toISOString())],
    );
    if (!updated.rows[0]) return null;
    const { rows } = await pool.query(`SELECT ${memorySelect('m')} FROM memda.memories m WHERE m.id = $1`, [id]);
    return rows[0] || null;
  },

  async getProjectMemorySummary(pool, [repoKey]) {
    const { rows } = await pool.query(
      `SELECT ${memorySelect('m')} FROM memda.memories m
        WHERE m.archived_at IS NULL AND m.source = 'memda-consolidation'
          AND m.memory_type = 'project_memory_summary' AND m.source_channel = $1 LIMIT 1`,
      [String(repoKey || '')],
    );
    return rows[0] || null;
  },

  async listDailyCodingJournals(pool, [day, options = {}]) {
    const normalizedDay = String(day || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDay)) return [];
    const start = `${normalizedDay}T00:00:00.000Z`;
    const startMs = Date.parse(start);
    if (!Number.isFinite(startMs)) return [];
    const end = new Date(startMs + 24 * 60 * 60 * 1000).toISOString();
    const limit = Math.min(Math.max(Number(options.limit) || 40, 1), 200);
    const { rows } = await pool.query(
      `SELECT * FROM (
         SELECT ${memorySelect('m')}
           FROM memda.memories m
          WHERE m.archived_at IS NULL
            AND m.source = 'memda-coding'
            AND m.memory_type = 'coding_journal'
            AND m.timestamp >= $1 AND m.timestamp < $2
          ORDER BY m.timestamp DESC, m.id DESC
          LIMIT $3
       ) newest
       ORDER BY timestamp ASC, id ASC`,
      [start, end, limit],
    );
    return rows;
  },

  async listStaleUnrecalledJournals(pool, [cutoff, options = {}]) {
    const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 500);
    const { rows } = await pool.query(
      `SELECT ${memorySelect('m')} FROM memda.memories m
        WHERE m.archived_at IS NULL
          AND ((m.source = 'memda-coding' AND m.memory_type = 'coding_journal')
            OR (m.source = 'memda-diary' AND m.memory_type = 'agent_diary'))
          AND COALESCE(m.last_accessed, m.timestamp) < $1
        ORDER BY COALESCE(m.last_accessed, m.timestamp) ASC, m.id ASC LIMIT $2`,
      [String(cutoff || ''), limit],
    );
    return rows;
  },

  async getProjectJournalMemories(pool, [repoKey, options = {}]) {
    const key = String(repoKey || '');
    if (!key) return [];
    const recentLimit = Math.min(Math.max(Number(options.recentLimit) || 5, 1), 50);
    const { rows } = await pool.query(
      `WITH eligible AS (
         SELECT m.*
           FROM memda.memories m
          WHERE m.archived_at IS NULL
            AND m.source = 'memda-coding'
            AND m.memory_type = 'coding_journal'
            AND m.source_channel = $1
            AND storage.jsonb_is_valid(m.metadata)
            AND storage.jsonb_text_or_empty(m.metadata, 'provenance') <> 'tool'
            AND storage.jsonb_text_or_empty(m.metadata, 'superseded_by') = ''
       ), recent AS (
         SELECT id FROM eligible ORDER BY timestamp DESC, id DESC LIMIT $2
       ), open_work AS (
         SELECT id FROM eligible
          WHERE storage.jsonb_array_length_or_zero(metadata, 'blockers') > 0
             OR storage.jsonb_array_length_or_zero(metadata, 'nextSteps') > 0
          ORDER BY timestamp DESC, id DESC
          LIMIT $3
       ), picked AS (
         SELECT id FROM recent
         UNION
         SELECT id FROM open_work
       )
       SELECT ${memorySelect('m')}
         FROM eligible m JOIN picked USING (id)
        ORDER BY m.timestamp DESC, m.id DESC`,
      [key, recentLimit, PROJECT_JOURNAL_OPEN_WORK_LIMIT],
    );
    return rows;
  },

  async getSessionMemorySummaries(pool, [sessionAliases, options = {}]) {
    const aliases = [...new Set((Array.isArray(sessionAliases) ? sessionAliases : [sessionAliases])
      .map((value) => String(value || '').trim()).filter(Boolean))].slice(0, 50);
    if (!aliases.length) return [];
    const totalLimit = Math.min(Math.max(Number(options.limit) || 50, 1), 500);
    const perAliasLimit = Math.min(50, Math.max(1, Math.ceil(totalLimit / aliases.length)));
    const { rows } = await pool.query(
      `WITH eligible AS (
         SELECT m.id, m.subject, m.timestamp
           FROM memda.memories m
          WHERE m.archived_at IS NULL
            AND m.source IN ('memda-coding', 'memda-diary')
            AND m.memory_type IN ('coding_journal', 'coding_journal_segment', 'agent_diary')
            AND m.subject = ANY($1::text[])
            AND storage.jsonb_is_valid(m.metadata)
            AND storage.jsonb_text_or_empty(m.metadata, 'provenance') <> 'tool'
            AND storage.jsonb_text_or_empty(m.metadata, 'superseded_by') = ''
            AND lower(storage.jsonb_text_or_empty(m.metadata, 'excludeFromRecall')) NOT IN ('true', '1')
       ), ranked AS (
         SELECT id, ROW_NUMBER() OVER (PARTITION BY subject ORDER BY timestamp DESC, id DESC) AS alias_rank
           FROM eligible
       )
       SELECT ${memorySelect('m')}
        FROM ranked r JOIN memda.memories m ON m.id = r.id
        WHERE r.alias_rank <= $2
        ORDER BY m.timestamp ASC, m.id ASC
        LIMIT $3`,
      [aliases, perAliasLimit, totalLimit],
    );
    return rows;
  },

  async searchMemories(pool, [filter = {}]) {
    const terms = memoryQueryTerms(filter.query, filter.terms);
    if (!terms.length) return [];
    const ftsTerms = terms
      .map((term) => String(term).replace(/["']/g, ' ').trim())
      .filter(Boolean);
    const ftsQuery = ftsTerms.map((term) => `"${term}"`).join(' OR ');
    const ftsParams = [ftsQuery, ftsTerms];
    const ftsConditions = [
      "m.search_tsv @@ websearch_to_tsquery('simple', $1)",
      'm.archived_at IS NULL',
    ];
    if (filter.source) {
      ftsParams.push(filter.source);
      ftsConditions.push(`m.source = $${ftsParams.length}`);
    }
    if (filter.memory_type) {
      ftsParams.push(filter.memory_type);
      ftsConditions.push(`m.memory_type = $${ftsParams.length}`);
    }
    if (filter.since) {
      ftsParams.push(filter.since);
      ftsConditions.push(`m.timestamp >= $${ftsParams.length}`);
    }
    if (filter.until) {
      ftsParams.push(filter.until);
      ftsConditions.push(`m.timestamp <= $${ftsParams.length}`);
    }
    const limit = Math.min(Math.max(Number(filter.limit) || 50, 1), 200);
    ftsParams.push(limit);
    const { rows: ftsRows } = await pool.query(
      `SELECT ${memorySelect('m')},
              (SELECT count(*)::int
                 FROM unnest($2::text[]) AS term(value)
                WHERE m.search_tsv @@ phraseto_tsquery('simple', term.value)) AS match_score
         FROM memda.memories m
        WHERE ${ftsConditions.join(' AND ')}
        ORDER BY match_score DESC, m.timestamp DESC
        LIMIT $${ftsParams.length}`,
      ftsParams,
    );
    if (ftsRows.length) return ftsRows;

    // Preserve SQLite's substring fallback for terms that FTS tokenization
    // cannot match. The partial pg_trgm GIN index serves these predicates.
    const likePatterns = terms.map((t) => `%${t.replace(/[%_\\]/g, '\\$&')}%`);
    const params = [];
    const scoreParts = [];
    for (const pattern of likePatterns) {
      params.push(pattern);
      scoreParts.push(`CASE WHEN m.content ILIKE $${params.length} ESCAPE '\\' THEN 1 ELSE 0 END`);
    }
    const orParts = [];
    for (const pattern of likePatterns) {
      params.push(pattern);
      orParts.push(`m.content ILIKE $${params.length} ESCAPE '\\'`);
    }
    const conditions = [`(${orParts.join(' OR ')})`, 'm.archived_at IS NULL'];
    if (filter.source) { params.push(filter.source); conditions.push(`m.source = $${params.length}`); }
    if (filter.memory_type) { params.push(filter.memory_type); conditions.push(`m.memory_type = $${params.length}`); }
    if (filter.since) { params.push(filter.since); conditions.push(`m.timestamp >= $${params.length}`); }
    if (filter.until) { params.push(filter.until); conditions.push(`m.timestamp <= $${params.length}`); }
    params.push(limit);
    const { rows } = await pool.query(
      `SELECT ${memorySelect('m')}, (${scoreParts.join(' + ')}) AS match_score
         FROM memda.memories m
        WHERE ${conditions.join(' AND ')}
        ORDER BY match_score DESC, m.timestamp DESC
        LIMIT $${params.length}`,
      params,
    );
    return rows;
  },

  async searchMemoryRecallHints(pool, [filter = {}]) {
    const terms = memoryQueryTerms(filter.query, filter.terms);
    if (!terms.length) return [];
    const ftsQuery = terms.join(' ');
    if (!ftsQuery) return [];
    const params = [ftsQuery];
    const conditions = [
      "m.trigger_hint_tsv @@ plainto_tsquery('simple', $1)",
      'm.archived_at IS NULL',
    ];
    if (filter.source) { params.push(filter.source); conditions.push(`m.source = $${params.length}`); }
    if (filter.memory_type) { params.push(filter.memory_type); conditions.push(`m.memory_type = $${params.length}`); }
    if (filter.since) { params.push(filter.since); conditions.push(`m.timestamp >= $${params.length}`); }
    if (filter.until) { params.push(filter.until); conditions.push(`m.timestamp <= $${params.length}`); }
    params.push(Math.min(Math.max(Number(filter.limit) || 50, 1), 200));
    const { rows } = await pool.query(
      `SELECT ${memorySelect('m')}, 1::int AS trigger_match,
              (100000 + ts_rank(m.trigger_hint_tsv, plainto_tsquery('simple', $1))) AS match_score
         FROM memda.memories m
        WHERE ${conditions.join(' AND ')}
        ORDER BY match_score DESC, m.timestamp DESC
        LIMIT $${params.length}`,
      params,
    );
    return rows;
  },

  async updateMemoryExtraction(pool, [id, status]) {
    await pool.query('UPDATE memda.memories SET extraction_status = $1 WHERE id = $2', [status, id]);
    return undefined;
  },

  async updateMemoryClassification(pool, [id, domain, topic]) {
    await pool.query('UPDATE memda.memories SET domain = $1, topic = $2 WHERE id = $3', [domain || null, topic || null, id]);
    return undefined;
  },

  async upsertCheckpoint(pool, [loopName, data = {}, forcedNow]) {
    const now = forcedNow || new Date().toISOString();
    await pool.query(
      `INSERT INTO memda.loop_checkpoints (loop_name, last_run_at, last_memory_at, metadata, updated_at)
       VALUES ($1, $2, $3, $4, $2)
       ON CONFLICT (loop_name) DO UPDATE SET
         last_run_at = excluded.last_run_at,
         last_memory_at = excluded.last_memory_at,
         metadata = excluded.metadata,
         updated_at = excluded.updated_at`,
      [loopName, now, data.last_memory_at || null, data.metadata || null],
    );
    return undefined;
  },

  async getCheckpoint(pool, [loopName]) {
    const { rows } = await pool.query(`SELECT ${checkpointSelect('c')} FROM memda.loop_checkpoints c WHERE c.loop_name = $1`, [loopName]);
    return rows[0] || null;
  },

  async getSourceSyncLedger(pool) {
    const { rows } = await pool.query(`SELECT ${checkpointSelect('c')} FROM memda.loop_checkpoints c ORDER BY c.loop_name`);
    const now = Date.now();
    return rows.map((row) => {
      const metadata = parseCheckpointMetadata(row.metadata);
      const lastSuccessAt = row.last_run_at || row.updated_at || null;
      const lastMs = Date.parse(lastSuccessAt || '');
      return {
        source: sourceForCheckpoint(row.loop_name, metadata),
        accountId: String(metadata.accountId || metadata.account_id || metadata.account || 'default'),
        loopName: row.loop_name,
        cursor: row.last_memory_at || metadata.cursor || metadata.watermark || null,
        lastSuccessAt,
        lastRunAt: row.last_run_at || null,
        updatedAt: row.updated_at || null,
        lagSeconds: Number.isFinite(lastMs) ? Math.max(0, Math.round((now - lastMs) / 1000)) : null,
        status: metadata.status || (metadata.error ? 'degraded' : 'ok'),
        detail: metadata.error || metadata.detail || '',
        backlogEstimate: metadata.backlogEstimate ?? metadata.backlog_estimate ?? null,
        scope: 'host_local_cursor',
        hostInstanceId: '',
      };
    });
  },

  async setCurrentLocation(pool, [location, forcedUpdatedAt]) {
    if (!location || typeof location !== 'object') throw new Error('Location is required');
    const updatedAt = forcedUpdatedAt || new Date().toISOString();
    await pool.query(
      `INSERT INTO memda.current_state (id, state_type, value, priority, started_at, expires_at, updated_at)
       VALUES ($1, 'location', $2, 100, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         value = excluded.value,
         priority = excluded.priority,
         started_at = excluded.started_at,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
      [
        CURRENT_LOCATION_STATE_ID,
        JSON.stringify(location),
        location.captured_at || null,
        location.expires_at || null,
        updatedAt,
      ],
    );
    return location;
  },

  async getCurrentLocation(pool, [opts = {}]) {
    const { rows } = await pool.query(
      `SELECT ${currentStateSelect('s')}
         FROM memda.current_state s
        WHERE s.id = $1 AND s.state_type = $2`,
      [CURRENT_LOCATION_STATE_ID, 'location'],
    );
    const row = rows[0];
    if (!row) return null;
    let location;
    try {
      location = JSON.parse(row.value || '{}');
    } catch {
      return null;
    }
    const expiresAt = location.expires_at || row.expires_at;
    const expired = expiresAt ? Date.parse(expiresAt) <= Date.now() : true;
    if (expired && !opts.includeExpired) return null;
    return {
      ...location,
      captured_at: location.captured_at || row.started_at || null,
      expires_at: expiresAt || null,
      updated_at: row.updated_at || null,
      expired,
    };
  },

  async clearCurrentLocation(pool) {
    const result = await pool.query(
      'DELETE FROM memda.current_state WHERE id = $1 AND state_type = $2',
      [CURRENT_LOCATION_STATE_ID, 'location'],
    );
    return result.rowCount || 0;
  },

  async upsertSchedulerJobState(pool, [input = {}, forcedUpdatedAt]) {
    if (!input.job_name) throw new Error('upsertSchedulerJobState requires job_name');
    const updatedAt = forcedUpdatedAt || new Date().toISOString();
    await pool.query(
      `INSERT INTO memda.scheduler_job_state (
         job_name, last_run_at, last_finished_at, next_eligible_at,
         consecutive_errors, last_error, run_count, error_count, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (job_name) DO UPDATE SET
         last_run_at = excluded.last_run_at,
         last_finished_at = excluded.last_finished_at,
         next_eligible_at = excluded.next_eligible_at,
         consecutive_errors = excluded.consecutive_errors,
         last_error = excluded.last_error,
         run_count = excluded.run_count,
         error_count = excluded.error_count,
         updated_at = excluded.updated_at`,
      [
        input.job_name,
        input.last_run_at || null,
        input.last_finished_at || null,
        input.next_eligible_at || null,
        input.consecutive_errors || 0,
        input.last_error || null,
        input.run_count || 0,
        input.error_count || 0,
        updatedAt,
      ],
    );
    return undefined;
  },

  async getSchedulerJobState(pool, [jobName]) {
    const { rows } = await pool.query(`SELECT ${schedulerStateSelect('s')} FROM memda.scheduler_job_state s WHERE s.job_name = $1`, [jobName]);
    return rows[0] || null;
  },

  async listSchedulerJobStates(pool) {
    const { rows } = await pool.query(`SELECT ${schedulerStateSelect('s')} FROM memda.scheduler_job_state s ORDER BY s.next_eligible_at ASC`);
    return rows;
  },

  async deleteSchedulerJobState(pool, [jobName]) { await pool.query('DELETE FROM memda.scheduler_job_state WHERE job_name = $1', [jobName]); },

  async insertKnowledge(pool, [input = {}, forcedId, forcedNow]) {
    const id = forcedId || input.id;
    const now = forcedNow || new Date().toISOString();
    await pool.query(
      `INSERT INTO memda.knowledge (
         id, category, subject, predicate, object, confidence, source_memory_ids,
         first_seen, last_confirmed, valid_from, extraction_method, status, times_confirmed
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $8, $9, 'active', 1)
       ON CONFLICT (id) DO UPDATE SET
         category = excluded.category,
         subject = excluded.subject,
         predicate = excluded.predicate,
         object = excluded.object,
         confidence = excluded.confidence,
         source_memory_ids = excluded.source_memory_ids,
         first_seen = excluded.first_seen,
         last_confirmed = excluded.last_confirmed,
         valid_from = excluded.valid_from,
         extraction_method = excluded.extraction_method`,
      [
        id,
        input.category,
        input.subject,
        input.predicate,
        input.object,
        input.confidence ?? 0.5,
        input.source_memory_ids || null,
        now,
        input.extraction_method || 'llm',
      ],
    );
    return { id };
  },

  async getKnowledge(pool, [id]) {
    const { rows } = await pool.query(`SELECT ${knowledgeSelect('k')} FROM memda.knowledge k WHERE k.id = $1`, [id]);
    return rows[0] || null;
  },

  async findKnowledge(pool, [filter = {}]) {
    const conditions = [];
    const params = [];
    if (filter.subject) { params.push(filter.subject); conditions.push(`k.subject = $${params.length}`); }
    if (filter.predicate) { params.push(filter.predicate); conditions.push(`k.predicate = $${params.length}`); }
    if (filter.status) { params.push(filter.status); conditions.push(`k.status = $${params.length}`); }
    if (filter.category) { params.push(filter.category); conditions.push(`k.category = $${params.length}`); }
    if (filter.as_of) {
      params.push(filter.as_of);
      conditions.push(`(k.valid_from IS NULL OR k.valid_from <= $${params.length})`);
      params.push(filter.as_of);
      conditions.push(`(k.valid_to IS NULL OR k.valid_to > $${params.length})`);
    }
    let sql = `SELECT ${knowledgeSelect('k')} FROM memda.knowledge k`;
    if (conditions.length) sql += ` WHERE ${conditions.join(' AND ')}`;
    const validOrders = [
      'last_confirmed DESC', 'last_confirmed ASC',
      'confidence DESC', 'confidence ASC',
      'first_seen DESC', 'first_seen ASC',
      'valid_from DESC', 'valid_from ASC',
    ];
    if (filter.orderBy && validOrders.includes(filter.orderBy)) {
      sql += ` ORDER BY k.${filter.orderBy}`;
    } else {
      sql += ' ORDER BY k.last_confirmed DESC';
    }
    const limit = boundedLimit(filter.limit);
    if (limit) { params.push(limit); sql += ` LIMIT $${params.length}`; }
    const { rows } = await pool.query(sql, params);
    return rows;
  },

  async getKnowledgeTimeline(pool, [subject, filter = {}]) {
    const conditions = ['k.subject = $1'];
    const params = [subject];
    if (filter.since) {
      params.push(filter.since);
      conditions.push(`(COALESCE(k.valid_from, k.first_seen) >= $${params.length})`);
    }
    if (filter.until) {
      params.push(filter.until);
      conditions.push(`(COALESCE(k.valid_from, k.first_seen) <= $${params.length})`);
    }
    const { rows } = await pool.query(
      `SELECT ${knowledgeSelect('k')}
         FROM memda.knowledge k
        WHERE ${conditions.join(' AND ')}
        ORDER BY COALESCE(k.valid_from, k.first_seen) ASC
        LIMIT 100`,
      params,
    );
    return rows;
  },

  async supersedeKnowledge(pool, [oldId, newId, forcedNow]) {
    const now = forcedNow || new Date().toISOString();
    const result = await pool.query(
      "UPDATE memda.knowledge SET superseded_by = $1, status = 'superseded', valid_to = $2 WHERE id = $3",
      [newId, now, oldId],
    );
    // rowCount===0 is missing-row drift, not an exception — see
    // warnMissingRowDrift above. An error replay of the SAME args can never
    // make a nonexistent row exist, so the old throw here permanently dead-
    // capped the outbox row after a few attempts (~4).
    if ((result.rowCount || 0) === 0) warnMissingRowDrift('supersedeKnowledge', oldId);
    return undefined;
  },

  async updateKnowledgeStatus(pool, [id, status]) {
    const valid = ['active', 'superseded', 'disputed', 'retracted'];
    if (!valid.includes(status)) throw new Error(`Invalid knowledge status: ${status}. Must be one of: ${valid.join(', ')}`);
    const result = await pool.query('UPDATE memda.knowledge SET status = $1 WHERE id = $2', [status, id]);
    // Same missing-row-drift policy as supersedeKnowledge.
    if ((result.rowCount || 0) === 0) warnMissingRowDrift('updateKnowledgeStatus', id);
    return undefined;
  },

  async confirmKnowledge(pool, [id, forcedNow]) {
    const now = forcedNow || new Date().toISOString();
    const result = await pool.query(
      `UPDATE memda.knowledge
          SET status = 'active',
              last_confirmed = $1,
              valid_to = NULL,
              times_confirmed = COALESCE(times_confirmed, 0) + 1
        WHERE id = $2`,
      [now, id],
    );
    // Same missing-row-drift policy as supersedeKnowledge.
    if ((result.rowCount || 0) === 0) warnMissingRowDrift('confirmKnowledge', id);
    return undefined;
  },

  async getBrainStats(pool) {
    const { rows } = await pool.query(
      `SELECT
          (SELECT COUNT(*)::int FROM memda.memories) AS memory_count,
          (SELECT COUNT(*)::int FROM memda.knowledge) AS knowledge_count,
          (SELECT COUNT(*)::int FROM memda.people) AS people_count,
          (SELECT COUNT(*)::int FROM memda.patterns) AS pattern_count,
          (SELECT COUNT(*)::int FROM memda.pending_questions WHERE status = 'pending') AS pending_question_count`,
    );
    return rows[0] || {
      memory_count: 0,
      knowledge_count: 0,
      people_count: 0,
      pattern_count: 0,
      pending_question_count: 0,
    };
  },

  async updateKnowledgeEntityLinks(pool, [knowledgeId, subjectEntityId, objectEntityId]) {
    await pool.query(
      'UPDATE memda.knowledge SET subject_entity_id = $1, object_entity_id = $2 WHERE id = $3',
      [subjectEntityId || null, objectEntityId || null, knowledgeId],
    );
    return undefined;
  },

  // ── Memda embeddings (sqlite-vec int8 vec0 → pgvector halfvec) ──
  // The SQLite side keeps embedding_map(rowid,entity_id,entity_type,model) + a
  // per-model vec0 table joined on rowid. Postgres mirrors that structure exactly:
  // embedding_map (ported by schema-port) + memda.embedding_vectors(rowid, halfvec)
  // joined on rowid, L2 `<->` (matching sqlite-vec's default metric). Vectors are
  // unit-normalized on write (the int8 'unit' quantization SQLite used). Model
  // scoping is implicit: one active model per db, exactly as the SQLite active
  // model + the earlier flat halfvec design both assume.
  async createEmbeddingTables(pool) {
    await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
    await pool.query('CREATE TABLE IF NOT EXISTS memda.embedding_vectors (rowid bigint PRIMARY KEY, embedding halfvec(768) NOT NULL, entity_type text, model text, source text, domain text, topic text, entity_status text)');
    await pool.query(`
      ALTER TABLE memda.embedding_vectors
        ADD COLUMN IF NOT EXISTS entity_type text,
        ADD COLUMN IF NOT EXISTS model text,
        ADD COLUMN IF NOT EXISTS source text,
        ADD COLUMN IF NOT EXISTS domain text,
        ADD COLUMN IF NOT EXISTS topic text,
        ADD COLUMN IF NOT EXISTS entity_status text
    `);
    await pool.query(
      `UPDATE memda.embedding_vectors v
          SET entity_type = em.entity_type,
              model = em.model,
              source = m.source,
              domain = m.domain,
              topic = m.topic,
              entity_status = kn.status
         FROM memda.embedding_map em
         LEFT JOIN memda.memories m
           ON em.entity_type = 'memory' AND m.id::text = em.entity_id
         LEFT JOIN memda.knowledge kn
           ON em.entity_type = 'knowledge' AND kn.id::text = em.entity_id
        WHERE em.rowid = v.rowid
          AND (
            v.entity_type IS DISTINCT FROM em.entity_type
            OR v.model IS DISTINCT FROM em.model
            OR v.source IS DISTINCT FROM m.source
            OR v.domain IS DISTINCT FROM m.domain
            OR v.topic IS DISTINCT FROM m.topic
            OR v.entity_status IS DISTINCT FROM kn.status
          )`,
    );
    await pool.query(`
      CREATE OR REPLACE FUNCTION memda.sync_memory_embedding_dimensions()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE memda.embedding_vectors AS vectors
           SET source = NEW.source, domain = NEW.domain, topic = NEW.topic
          FROM memda.embedding_map AS map
         WHERE map.rowid = vectors.rowid
           AND map.entity_type = 'memory'
           AND map.entity_id = NEW.id::text;
        RETURN NEW;
      END;
      $$;
      DROP TRIGGER IF EXISTS sync_memory_embedding_dimensions ON memda.memories;
      CREATE TRIGGER sync_memory_embedding_dimensions
        AFTER INSERT OR UPDATE OF source, domain, topic ON memda.memories
        FOR EACH ROW EXECUTE FUNCTION memda.sync_memory_embedding_dimensions();

      CREATE OR REPLACE FUNCTION memda.sync_knowledge_embedding_dimensions()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE memda.embedding_vectors AS vectors
           SET entity_status = NEW.status
          FROM memda.embedding_map AS map
         WHERE map.rowid = vectors.rowid
           AND map.entity_type = 'knowledge'
           AND map.entity_id = NEW.id::text;
        RETURN NEW;
      END;
      $$;
      DROP TRIGGER IF EXISTS sync_knowledge_embedding_dimensions ON memda.knowledge;
      CREATE TRIGGER sync_knowledge_embedding_dimensions
        AFTER INSERT OR UPDATE OF status ON memda.knowledge
        FOR EACH ROW EXECUTE FUNCTION memda.sync_knowledge_embedding_dimensions();
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_embedding_vectors_scope ON memda.embedding_vectors(entity_type, model)');
    await pool.query('CREATE INDEX IF NOT EXISTS embedding_vectors_hnsw ON memda.embedding_vectors USING hnsw (embedding halfvec_l2_ops)');
    await pool.query("CREATE INDEX IF NOT EXISTS embedding_vectors_memory_hnsw ON memda.embedding_vectors USING hnsw (embedding halfvec_l2_ops) WHERE entity_type = 'memory'");
    await pool.query("CREATE INDEX IF NOT EXISTS embedding_vectors_knowledge_hnsw ON memda.embedding_vectors USING hnsw (embedding halfvec_l2_ops) WHERE entity_type = 'knowledge'");
    return true;
  },
  async storeEmbedding(pool, [entityId, entityType, embedding, options = {}]) {
    // rowid + model are forwarded from the SQLite primary (embedding_map.rowid is
    // its autoincrement join key; model is the active model). Unit-normalize the
    // vector on write, exactly like the SQLite 'unit' int8 path.
    const rowid = options.rowid;
    const model = options.model;
    if (rowid == null || rowid === '') throw new Error('storeEmbedding requires forwarded rowid');
    if (!model) throw new Error('storeEmbedding requires forwarded model');
    const lit = `[${unitNormalize(embedding).join(',')}]`;
    await runSingle(
      pool,
      `WITH stale_map AS (
         DELETE FROM memda.embedding_map
          WHERE entity_id = $1 AND rowid <> $2
          RETURNING rowid
       ), deleted_vectors AS (
         DELETE FROM memda.embedding_vectors
          WHERE rowid IN (SELECT rowid FROM stale_map)
          RETURNING rowid
       ), upserted_map AS (
         INSERT INTO memda.embedding_map (rowid, entity_id, entity_type, model, created_at)
         VALUES ($2, $1, $3, $4, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
         ON CONFLICT (rowid) DO UPDATE SET
           entity_id = excluded.entity_id,
           entity_type = excluded.entity_type,
           model = excluded.model,
           created_at = excluded.created_at
         RETURNING rowid
       ), upserted_vector AS (
         INSERT INTO memda.embedding_vectors
           (rowid, embedding, entity_type, model, source, domain, topic, entity_status)
         SELECT map.rowid, $5::halfvec, $3, $4,
                memory.source, memory.domain, memory.topic, knowledge.status
           FROM upserted_map map
           LEFT JOIN memda.memories memory
             ON $3 = 'memory' AND memory.id::text = $1
           LEFT JOIN memda.knowledge knowledge
             ON $3 = 'knowledge' AND knowledge.id::text = $1
         ON CONFLICT (rowid) DO UPDATE SET
           embedding = excluded.embedding,
           entity_type = excluded.entity_type,
           model = excluded.model,
           source = excluded.source,
           domain = excluded.domain,
           topic = excluded.topic,
           entity_status = excluded.entity_status
         RETURNING rowid
       )
       SELECT (SELECT count(*) FROM deleted_vectors) AS vectors_deleted,
              (SELECT count(*) FROM upserted_vector) AS vectors_upserted`,
      [entityId, rowid, entityType, model, lit],
    );
    return undefined;
  },
  async hasEmbedding(pool, [entityId, entityType, modelName]) {
    const params = [entityId];
    let sql = 'SELECT 1 FROM memda.embedding_map WHERE entity_id = $1';
    if (entityType) { params.push(entityType); sql += ` AND entity_type = $${params.length}`; }
    if (modelName) { params.push(modelName); sql += ` AND model = $${params.length}`; }
    const { rows } = await pool.query(`${sql} LIMIT 1`, params);
    return rows.length > 0;
  },
  async getEmbeddingStats(pool, [modelName] = []) {
    const params = [];
    const where = modelName ? ' WHERE model = $1' : '';
    if (modelName) params.push(modelName);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE entity_type = 'memory')::int AS memories,
              count(*) FILTER (WHERE entity_type = 'knowledge')::int AS knowledge,
              MAX(model) AS model
         FROM memda.embedding_map${where}`,
      params);
    const r = rows[0];
    return { total: r.total, memories: r.memories, knowledge: r.knowledge, model: modelName || r.model };
  },
  async getAllEmbeddingStats(pool) {
    const { rows } = await pool.query('SELECT model, count(*)::int AS c FROM memda.embedding_map GROUP BY model');
    const stats = {};
    for (const row of rows) stats[row.model] = row.c;
    return stats;
  },
  async deleteEmbeddingsForModel(pool, [modelName]) {
    const { rows } = await pool.query('SELECT count(*)::int AS c FROM memda.embedding_map WHERE model = $1', [modelName]);
    await pool.query('DELETE FROM memda.embedding_vectors WHERE rowid IN (SELECT rowid FROM memda.embedding_map WHERE model = $1)', [modelName]);
    await pool.query('DELETE FROM memda.embedding_map WHERE model = $1', [modelName]);
    return { deleted: rows[0].c };
  },
  async deleteEmbeddingsForEntity(pool, [entityId]) {
    const { rows } = await pool.query('SELECT count(*)::int AS c FROM memda.embedding_map WHERE entity_id = $1', [entityId]);
    if (!rows[0].c) return { deleted: 0 };
    await pool.query('DELETE FROM memda.embedding_vectors WHERE rowid IN (SELECT rowid FROM memda.embedding_map WHERE entity_id = $1)', [entityId]);
    await pool.query('DELETE FROM memda.embedding_map WHERE entity_id = $1', [entityId]);
    return { deleted: rows[0].c };
  },
// @a4-epilogue-begin
}), {
  keys: [
    'setAlwaysAsk', 'listPermissionRules', 'upsertPermissionRule', 'deletePermissionRule', 'listPermissionLog',
    'addPermissionLog', 'createReview', 'getReview', 'listReviews', 'updateReview', 'deleteReview',
    'addReviewComment', 'updateReviewComment', 'deleteReviewComment', 'listAutoApprovals', 'upsertAutoApproval',
    'toggleAutoApproval', 'deleteAutoApproval', 'getEnabledAutoApprovals', 'upsertApprovalRule',
    'listApprovalRules', 'findApprovalRuleBySignature', 'toggleApprovalRule', 'deleteApprovalRule',
    'incrementApprovalRuleMatch', 'getKv', 'setKv', 'deleteKv', 'getOwner', 'getOwnerName', 'setOwner',
    'getMemory', 'listMemories', 'listMemoryConsolidationCandidates', 'supersedeOpenCodingJournals',
    'markMemoryConsolidated', 'getProjectMemorySummary', 'listDailyCodingJournals',
    'listStaleUnrecalledJournals', 'getProjectJournalMemories', 'getSessionMemorySummaries', 'searchMemories',
    'searchMemoryRecallHints', 'updateMemoryExtraction', 'updateMemoryClassification', 'upsertCheckpoint',
    'getCheckpoint', 'getSourceSyncLedger', 'setCurrentLocation', 'getCurrentLocation', 'clearCurrentLocation',
    'upsertSchedulerJobState', 'getSchedulerJobState', 'listSchedulerJobStates', 'deleteSchedulerJobState',
    'insertKnowledge', 'getKnowledge', 'findKnowledge', 'getKnowledgeTimeline', 'supersedeKnowledge',
    'updateKnowledgeStatus', 'confirmKnowledge', 'getBrainStats', 'updateKnowledgeEntityLinks',
    'createEmbeddingTables', 'storeEmbedding', 'hasEmbedding', 'getEmbeddingStats', 'getAllEmbeddingStats',
    'deleteEmbeddingsForModel', 'deleteEmbeddingsForEntity',
  ],
});
}; // @a4-epilogue-end
