// @a4-section pg-backend/handlers-g mode=object (27 members of object HANDLERS) -- moved verbatim from ../pg-backend.js (V lines 10617-11100) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let SKILL_ALLOWED_FIELDS, agentSessionSelect, ctmSessionSelect, memoryRecallHint, memorySelect, sessionSelect,
  skillSelect;
srv.$mirrors({
  SKILL_ALLOWED_FIELDS: (v) => { SKILL_ALLOWED_FIELDS = v; },
  agentSessionSelect: (v) => { agentSessionSelect = v; }, ctmSessionSelect: (v) => { ctmSessionSelect = v; },
  memoryRecallHint: (v) => { memoryRecallHint = v; }, memorySelect: (v) => { memorySelect = v; },
  sessionSelect: (v) => { sessionSelect = v; }, skillSelect: (v) => { skillSelect = v; },
});
srv.$members(() => ({
// @a4-prelude-end
  // --- memories ---
  async insertMemory(pool, [mem = {}, forcedId]) {
    if (!mem.source) throw new Error('Memory requires source');
    if (!mem.memory_type) throw new Error('Memory requires memory_type');
    if (forcedId == null && !mem.content) throw new Error('Memory requires content');
    if (!mem.timestamp) throw new Error('Memory requires timestamp');
    // Dedup on source + source_id (mirrors SQLite insertMemory: skip if present).
    if (forcedId == null && mem.source_id) {
      const dup = await pool.query(
        'SELECT id FROM memda.memories WHERE source = $1 AND source_id = $2 LIMIT 1',
        [mem.source, mem.source_id]);
      if (dup.rows.length) return null;
    }
    // No noise-stripping in PG (the fixture seeds pre-cleaned content); store
    // content_raw only when it differs from content, exactly as SQLite does.
    const cleanContent = mem.content;
    const effectiveRaw = mem.content_raw || mem.content;
    const rawToStore = effectiveRaw === cleanContent ? null : effectiveRaw;
    const id = forcedId != null ? String(forcedId) : require('crypto').randomUUID();
    if (forcedId != null && mem.source_id) {
      const stale = await pool.query(
        'DELETE FROM memda.memories WHERE source = $1 AND source_id = $2 AND id <> $3 RETURNING id',
        [mem.source, mem.source_id, id]);
      const staleIds = stale.rows.map((row) => row.id).filter(Boolean);
      if (staleIds.length) {
        try { await pool.query('DELETE FROM memda.memory_index WHERE memory_id = ANY($1::text[])', [staleIds]); } catch { /* expected: DELETE from memda.memory_index — 42P01 because memory_index is the SQLite FTS side table and is not part of the PG schema (dev/migrate.js); the stale memories rows were already deleted above */ }
        try {
          await pool.query('DELETE FROM memda.embedding_vectors WHERE rowid IN (SELECT rowid FROM memda.embedding_map WHERE entity_id = ANY($1::text[]))', [staleIds]);
          await pool.query('DELETE FROM memda.embedding_map WHERE entity_id = ANY($1::text[])', [staleIds]);
        } catch { /* expected: purge of memda.embedding_vectors/embedding_map — 42P01/0A000 when the pgvector extension or these tables are not provisioned on this PG; the memories rows were already replaced and the orphaned vectors are reconciled by the embeddings backfill */ }
      }
    }
    const accessCount = Number.isFinite(Number(mem.access_count)) ? Math.trunc(Number(mem.access_count)) : 0;
    // schema-port DROPS SQLite DEFAULTs, so ingested_at / extraction_status /
    // access_count are set EXPLICITLY (NULL access_count would poison
    // COALESCE(access_count,0)+1 on the first touch).
    await pool.query(
      `INSERT INTO memda.memories
         (id, source, source_id, source_channel, memory_type, direction, participants,
          subject, content, content_raw, metadata, importance, timestamp,
          ingested_at, consolidated_at, archived_at, extraction_status, domain, topic,
          last_accessed, access_count, dedup_group, trigger_hint)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
               COALESCE($14, to_char((clock_timestamp() AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
               $15, $16, COALESCE($17, 'pending'), $18, $19, $20, $21, $22, $23)
       ON CONFLICT (id) DO UPDATE SET
         source = excluded.source,
         source_id = excluded.source_id,
         source_channel = excluded.source_channel,
         memory_type = excluded.memory_type,
         direction = excluded.direction,
         participants = excluded.participants,
         subject = excluded.subject,
         content = excluded.content,
         content_raw = excluded.content_raw,
         metadata = excluded.metadata,
         importance = excluded.importance,
         timestamp = excluded.timestamp,
         ingested_at = excluded.ingested_at,
         consolidated_at = COALESCE(excluded.consolidated_at, memories.consolidated_at),
         archived_at = excluded.archived_at,
         extraction_status = excluded.extraction_status,
         domain = excluded.domain,
         topic = excluded.topic,
         last_accessed = excluded.last_accessed,
         access_count = excluded.access_count,
         dedup_group = excluded.dedup_group,
         trigger_hint = excluded.trigger_hint
       WHERE (memories.source, memories.source_id, memories.source_channel,
              memories.memory_type, memories.direction, memories.participants,
              memories.subject, memories.content, memories.content_raw,
              memories.metadata, memories.importance, memories.timestamp,
              memories.ingested_at, memories.consolidated_at, memories.archived_at, memories.extraction_status,
              memories.domain, memories.topic, memories.last_accessed,
              memories.access_count, memories.dedup_group, memories.trigger_hint)
          IS DISTINCT FROM
             (excluded.source, excluded.source_id, excluded.source_channel,
              excluded.memory_type, excluded.direction, excluded.participants,
              excluded.subject, excluded.content, excluded.content_raw,
              excluded.metadata, excluded.importance, excluded.timestamp,
              excluded.ingested_at, excluded.consolidated_at, excluded.archived_at, excluded.extraction_status,
              excluded.domain, excluded.topic, excluded.last_accessed,
              excluded.access_count, excluded.dedup_group, excluded.trigger_hint)`,
      [id, mem.source, mem.source_id || null, mem.source_channel || null,
       mem.memory_type, mem.direction || null, mem.participants || null,
       mem.subject || null, cleanContent, rawToStore,
       mem.metadata || null, mem.importance ?? 0.5, mem.timestamp,
       mem.ingested_at || null, mem.consolidated_at || null, mem.archived_at || null, mem.extraction_status || null,
       mem.domain || null, mem.topic || null, mem.last_accessed || null,
       accessCount, mem.dedup_group || null, memoryRecallHint(mem.metadata)]);
    return { id }; // SQLite insertMemory returns { id } (or null on dedup)
  },

  async updateMemoryMetadata(pool, [id, metadata]) {
    const value = typeof metadata === 'string' ? metadata : JSON.stringify(metadata || {});
    const result = await pool.query(
      'UPDATE memda.memories SET metadata = $2, trigger_hint = $3 WHERE id = $1',
      [id, value, memoryRecallHint(value)],
    );
    if ((result.rowCount || 0) === 0) return null;
    const { rows } = await pool.query(`SELECT ${memorySelect('m')} FROM memda.memories m WHERE m.id = $1`, [id]);
    return rows[0] || null;
  },

  async updateMemory(pool, [id, patch = {}]) {
    const sets = [];
    const params = [id];
    const add = (sql, value) => { params.push(value); sets.push(`${sql} = $${params.length}`); };
    if (Object.prototype.hasOwnProperty.call(patch, 'content')) {
      add('content', patch.content);
      sets.push('content_raw = NULL');
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'metadata')) {
      const value = typeof patch.metadata === 'string' ? patch.metadata : JSON.stringify(patch.metadata || {});
      add('metadata', value);
      add('trigger_hint', memoryRecallHint(value));
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'timestamp')) add('timestamp', patch.timestamp);
    if (Object.prototype.hasOwnProperty.call(patch, 'importance')) add('importance', patch.importance);
    if (!sets.length) {
      const { rows } = await pool.query(`SELECT ${memorySelect('m')} FROM memda.memories m WHERE m.id = $1`, [id]);
      return rows[0] || null;
    }
    const result = await pool.query(`UPDATE memda.memories SET ${sets.join(', ')} WHERE id = $1`, params);
    if ((result.rowCount || 0) === 0) return null;
    const { rows } = await pool.query(`SELECT ${memorySelect('m')} FROM memda.memories m WHERE m.id = $1`, [id]);
    return rows[0] || null;
  },

  async archiveMemory(pool, [id, details = {}]) {
    const archivedAt = details.archivedAt || new Date().toISOString();
    const { rows } = await pool.query(
      `UPDATE memda.memories AS m
          SET archived_at = $2,
              metadata = storage.archive_metadata_text(m.metadata, $3, $2, true),
              trigger_hint = storage.jsonb_text_or_empty(
                storage.archive_metadata_text(m.metadata, $3, $2, true), 'trigger_hint')
        WHERE m.id = $1
        RETURNING ${memorySelect('m')}`,
      [id, archivedAt, String(details.reason || '').slice(0, 240)],
    );
    return rows[0] || null;
  },

  async archiveMemoryIfUnrecalled(pool, [id, details = {}]) {
    const archivedAt = details.archivedAt || new Date().toISOString();
    const { rows } = await pool.query(
      `UPDATE memda.memories AS m
          SET archived_at = $2,
              metadata = storage.archive_metadata_text(m.metadata, $3, $2, false),
              trigger_hint = storage.jsonb_text_or_empty(
                storage.archive_metadata_text(m.metadata, $3, $2, false), 'trigger_hint')
        WHERE m.id = $1 AND m.archived_at IS NULL
          AND ((m.source = 'memda-coding' AND m.memory_type = 'coding_journal')
            OR (m.source = 'memda-diary' AND m.memory_type = 'agent_diary'))
          AND COALESCE(m.last_accessed, m.timestamp) < $4
        RETURNING ${memorySelect('m')}`,
      [id, archivedAt, String(details.reason || '').slice(0, 240), String(details.cutoff || '')],
    );
    return rows[0] || null;
  },

  async touchMemory(pool, [id, snapshot]) {
    if (snapshot && snapshot.id) {
      await pool.query(
        'UPDATE memda.memories SET last_accessed = $2, access_count = $3 WHERE id = $1',
        [id, snapshot.last_accessed || null, Number.isFinite(Number(snapshot.access_count)) ? Math.trunc(Number(snapshot.access_count)) : 0]);
      return undefined;
    }
    await pool.query(
      "UPDATE memda.memories SET last_accessed = to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), access_count = COALESCE(access_count, 0) + 1 WHERE id = $1",
      [id]);
    return undefined; // SQLite touchMemory is a void write
  },

  async touchMemories(pool, [ids, snapshots]) {
    const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
    if (!list.length) return 0;
    const rows = Array.isArray(snapshots) ? snapshots.filter((row) => row && row.id) : [];
    if (rows.length) {
      const res = await pool.query(
        `UPDATE memda.memories AS m
         SET last_accessed = v.last_accessed, access_count = v.access_count
         FROM (
           SELECT * FROM unnest($1::text[], $2::text[], $3::int[])
           AS t(id, last_accessed, access_count)
         ) AS v
         WHERE m.id = v.id`,
        [
          rows.map((row) => row.id),
          rows.map((row) => row.last_accessed || null),
          rows.map((row) => Number.isFinite(Number(row.access_count)) ? Math.trunc(Number(row.access_count)) : 0),
        ]);
      return res.rowCount;
    }
    const placeholders = list.map((_, i) => `$${i + 1}`).join(',');
    const res = await pool.query(
      `UPDATE memda.memories SET last_accessed = to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), access_count = COALESCE(access_count, 0) + 1 WHERE id IN (${placeholders})`,
      list);
    return res.rowCount; // SQLite returns res.changes (number of rows updated)
  },

  async decayImportance(pool, [opts = {}]) {
    const cutoff = opts && opts.cutoff
      ? String(opts.cutoff)
      : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const decayed = await pool.query(
      `UPDATE memda.memories
       SET importance = GREATEST(0.1, importance * 0.95)
       WHERE (last_accessed IS NULL OR last_accessed < $1) AND importance > 0.1`,
      [cutoff]);
    const boosted = await pool.query(
      `UPDATE memda.memories
       SET importance = LEAST(1.0, importance * 1.02)
       WHERE last_accessed IS NOT NULL AND last_accessed >= $1 AND importance < 1.0`,
      [cutoff]);
    return { decayed: decayed.rowCount, boosted: boosted.rowCount };
  },

  async deleteMemory(pool, [id]) {
    if (!id) return 0;
    const res = await pool.query('DELETE FROM memda.memories WHERE id = $1', [id]);
    // memory_index has no FK to memories, so clean it explicitly (best-effort);
    // embedding_map/embedding_vectors are mirrored without FK constraints, so
    // purge them explicitly too or deleted memories leave stale pgvector rows.
    try { await pool.query('DELETE FROM memda.memory_index WHERE memory_id = $1', [id]); } catch { /* expected: DELETE from memda.memory_index — 42P01 because memory_index is the SQLite FTS side table and is not part of the PG schema (dev/migrate.js); the memories row was already deleted above */ }
    try {
      await pool.query('DELETE FROM memda.embedding_vectors WHERE rowid IN (SELECT rowid FROM memda.embedding_map WHERE entity_id = $1)', [id]);
      await pool.query('DELETE FROM memda.embedding_map WHERE entity_id = $1', [id]);
    } catch { /* expected: purge of memda.embedding_vectors/embedding_map — 42P01/0A000 when the pgvector extension or these tables are not provisioned on this PG; the memories row was already deleted and the orphaned vector is reconciled by the embeddings backfill */ }
    return res.rowCount; // SQLite deleteMemory returns the memories-delete change count
  },

  async getMemoryIndex(pool, [memoryId]) {
    const { rows } = await pool.query('SELECT * FROM memda.memory_index WHERE memory_id = $1', [memoryId]);
    return rows[0] || null;
  },
  // --- settings ---
  async getSchemaVersion(pool, []) {
    const { rows } = await pool.query(
      "SELECT value FROM ctm.settings WHERE key = 'schema_version'",
    );
    return rows.length ? parseInt(rows[0].value, 10) : 0;
  },
  // --- skills ---
  async getSkillByName(pool, [name]) {
    const { rows } = await pool.query(
      `SELECT ${skillSelect('s')} FROM memda.skills s WHERE s.name = $1`, [name]);
    return rows[0] || null;
  },
  // brain.updateSkill: dynamic field update by id, whitelisted to SKILL_ALLOWED_FIELDS.
  // Returns undefined (void); throws if the id doesn't exist. Column names come only
  // from the validated whitelist (safe to splice as identifiers); values are $-bound.
  async updateSkill(pool, [id, updates]) {
    if (!updates || typeof updates !== 'object') throw new Error('Updates must be an object');
    const keys = Object.keys(updates);
    if (keys.length === 0) throw new Error('No updates provided');
    const invalid = keys.filter((k) => !SKILL_ALLOWED_FIELDS.includes(k));
    if (invalid.length > 0) throw new Error(`Invalid update fields: ${invalid.join(', ')}`);
    const params = [];
    const sets = keys.map((k) => { params.push(updates[k]); return `${k} = $${params.length}`; });
    params.push(id);
    const { rowCount } = await pool.query(
      `UPDATE memda.skills SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    if (rowCount === 0) throw new Error(`Skill not found: ${id}`);
  },
  // brain.updateSkillStats: increments success_count OR failure_count and stamps
  // last_run (a volatile ISO timestamp — projected out in reads) + last_result.
  // Counters must be seeded to 0 (insertSkill sets them explicitly since schema-port
  // dropped the DEFAULT 0), else NULL+1 poisons the counter. Returns undefined; throws
  // if the id doesn't exist.
  async updateSkillStats(pool, [skillId, success]) {
    const field = success ? 'success_count' : 'failure_count';
    const lastResult = success ? 'success' : 'failure';
    const now = new Date().toISOString();
    const { rowCount } = await pool.query(
      `UPDATE memda.skills SET ${field} = ${field} + 1, last_run = $1, last_result = $2 WHERE id = $3`,
      [now, lastResult, skillId]);
    if (rowCount === 0) throw new Error(`Skill not found: ${skillId}`);
  },
  // --- memda.sessions ---
  async getSession(pool, [id]) {
    const { rows } = await pool.query(
      `SELECT ${sessionSelect('s')} FROM memda.sessions s WHERE s.id = $1`, [id]);
    return rows[0] || null;
  },
  // brain.expireSessions(maxAgeHours=24) computes cutoff = now - maxAgeHours*3600000
  // as an ISO string and deletes rows whose (TEXT) updated_at sorts before it,
  // returning the deleted row count (result.changes).
  async expireSessions(pool, [maxAgeHours = 24]) {
    const cutoff = new Date(Date.now() - maxAgeHours * 3600000).toISOString();
    const result = await pool.query('DELETE FROM memda.sessions WHERE updated_at < $1', [cutoff]);
    return result.rowCount || 0;
  },
  // --- ctm.agent_sessions + ctm.ctm_sessions ---
  async getAgentSession(pool, [agentSessionId]) {
    const { rows } = await pool.query(
      `SELECT ${agentSessionSelect('a')} FROM ctm.agent_sessions a WHERE a.agent_session_id = $1`,
      [agentSessionId]);
    return rows[0] || null;
  },
  async getSessionIdentity(pool, [id]) {
    const cleanId = String(id || '').trim();
    if (!cleanId) return null;
    let ctm = (await pool.query(
      `SELECT ${ctmSessionSelect('c')} FROM ctm.ctm_sessions c WHERE c.id = $1`, [cleanId])).rows[0] || null;
    let ctmSessionId = ctm ? ctm.id : '';
    let requestedAgent = null;
    if (!ctm) {
      requestedAgent = (await pool.query(
        `SELECT ${agentSessionSelect('a')} FROM ctm.agent_sessions a WHERE a.agent_session_id = $1`,
        [cleanId])).rows[0] || null;
      if (requestedAgent && requestedAgent.ctm_session_id) {
        ctmSessionId = requestedAgent.ctm_session_id;
        ctm = (await pool.query(
          `SELECT ${ctmSessionSelect('c')} FROM ctm.ctm_sessions c WHERE c.id = $1`, [ctmSessionId])).rows[0] || null;
      }
    }
    if (!ctm && !requestedAgent) return null;
    let agents;
    if (ctmSessionId) {
      agents = (await pool.query(
        `SELECT ${agentSessionSelect('a')} FROM ctm.agent_sessions a WHERE a.ctm_session_id = $1
           ORDER BY COALESCE(NULLIF(a.modified_at, ''), a.updated_at, a.created_at) DESC,
             a.updated_at DESC, a.created_at DESC`,
        [ctmSessionId])).rows;
    } else {
      agents = requestedAgent ? [requestedAgent] : [];
    }
    if (!requestedAgent && cleanId !== ctmSessionId) {
      requestedAgent = agents.find((a) => a.agent_session_id === cleanId) || null;
    }
    const primaryAgent = requestedAgent || agents[0] || null;
    const agentSessionIds = agents.map((r) => r && r.agent_session_id).filter(Boolean);
    return {
      requested_id: cleanId,
      requested_is_agent: !!(requestedAgent && requestedAgent.agent_session_id === cleanId),
      ctm_session_id: ctmSessionId || cleanId,
      ctm,
      agents,
      primaryAgent,
      primary_agent_session_id: primaryAgent ? primaryAgent.agent_session_id : '',
      agent_session_ids: agentSessionIds,
    };
  },
  async listSessionLinkedRefs(pool) {
    const branches = [];
    const worktreePaths = [];
    const st = await pool.query(
      "SELECT ctm_session_id, label, branch, worktree_path, COALESCE(status, 'running') AS status FROM ctm.startup_tasks");
    for (const r of st.rows) {
      if (r.branch) branches.push({ ref: r.branch, source: 'startup_task', sessionId: r.ctm_session_id || '', label: r.label || '', status: r.status });
      if (r.worktree_path) worktreePaths.push({ path: r.worktree_path, source: 'startup_task', sessionId: r.ctm_session_id || '', label: r.label || '', status: r.status });
    }
    const ag = await pool.query(
      "SELECT DISTINCT git_branch AS ref, ctm_session_id FROM ctm.agent_sessions WHERE git_branch IS NOT NULL AND git_branch != ''");
    for (const r of ag.rows) {
      branches.push({ ref: r.ref, source: 'agent_session', sessionId: r.ctm_session_id || '', label: '', status: 'history' });
    }
    return { branches, worktreePaths };
  },
  async setSessionStar(pool, [id, starred]) {
    const val = starred ? 1 : 0;
    const res = await pool.query(
      "UPDATE ctm.ctm_sessions SET starred = $1, updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE id = $2",
      [val, id]);
    if (res.rowCount === 0) {
      const ag = await pool.query('SELECT ctm_session_id FROM ctm.agent_sessions WHERE agent_session_id = $1', [id]);
      if (ag.rows[0] && ag.rows[0].ctm_session_id) {
        await pool.query(
          "UPDATE ctm.ctm_sessions SET starred = $1, updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE id = $2",
          [val, ag.rows[0].ctm_session_id]);
      } else {
        // SQLite's INSERT OR IGNORE stub relies on column DEFAULTs (provider 'claude',
        // '' text, 0 flags, now() timestamps); schema-port drops those DEFAULTs, so set
        // them explicitly to keep the stub row byte-identical to SQLite.
        await pool.query(
          `INSERT INTO ctm.ctm_sessions
             (id, provider, project_path, cwd, title, title_source, title_status, title_status_reason,
              user_renamed, starred, created_at, updated_at)
           VALUES ($1, 'claude', '', '', '', '', '', '', 0, $2,
             to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
           ON CONFLICT (id) DO NOTHING`,
          [id, val]);
      }
    }
    return undefined; // db.js setSessionStar returns undefined
  },
  async getStarredSessionIds(pool) {
    const { rows } = await pool.query(
      `SELECT c.id, COALESCE(a.agent_session_id, '') AS agent_session_id
         FROM ctm.ctm_sessions c
         LEFT JOIN ctm.agent_sessions a ON a.ctm_session_id = c.id
        WHERE c.starred = 1`);
    return rows;
  },
  async getSessionTitleNew(pool, [id]) {
    let row = (await pool.query(
      'SELECT title, user_renamed::int AS user_renamed FROM ctm.ctm_sessions WHERE id = $1', [id])).rows[0];
    if (!row) {
      const ag = (await pool.query('SELECT ctm_session_id FROM ctm.agent_sessions WHERE agent_session_id = $1', [id])).rows[0];
      if (ag && ag.ctm_session_id) {
        row = (await pool.query(
          'SELECT title, user_renamed::int AS user_renamed FROM ctm.ctm_sessions WHERE id = $1', [ag.ctm_session_id])).rows[0];
      }
    }
    return row && row.title ? { title: row.title, userRenamed: !!row.user_renamed } : null;
  },
  async getSessionTitlesByIds(pool, [ids]) {
    const out = new Map();
    const list = Array.from(new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '')).filter(Boolean)));
    if (list.length === 0) return out;
    const direct = await pool.query(
      'SELECT id, title, user_renamed::int AS user_renamed FROM ctm.ctm_sessions WHERE id = ANY($1::text[])', [list]);
    const directById = new Map(direct.rows.map((r) => [String(r.id), r]));
    const unresolved = list.filter((id) => !directById.has(id));
    let aliasByAgentId = new Map();
    if (unresolved.length) {
      const alias = await pool.query(
        `SELECT a.agent_session_id AS aid, c.title AS title, c.user_renamed::int AS user_renamed
           FROM ctm.agent_sessions a JOIN ctm.ctm_sessions c ON c.id = a.ctm_session_id
          WHERE a.agent_session_id = ANY($1::text[])`, [unresolved]);
      aliasByAgentId = new Map(alias.rows.map((r) => [String(r.aid), r]));
    }
    for (const id of list) {
      if (directById.has(id)) {
        const d = directById.get(id);
        if (d && d.title) out.set(id, { title: d.title, userRenamed: !!d.user_renamed });
        continue; // titleless direct row → miss, no alias (matches getSessionTitleNew)
      }
      const al = aliasByAgentId.get(id);
      if (al && al.title) out.set(id, { title: al.title, userRenamed: !!al.user_renamed });
    }
    return out;
  },
  async updateCodingSessionModel(pool, [sessionId, modelProvider, modelId, agentSessionId = '']) {
    const id = String(sessionId || '').trim();
    const model = String(modelId || '').trim();
    if (!id || !model) return 0;
    const agentId = String(agentSessionId || '').trim();
    let changed = 0;
    // startup_tasks has NO updated_at column (SQLite guards on it), so only model_id is set.
    changed += (await pool.query(
      'UPDATE ctm.startup_tasks SET model_id = $1 WHERE ctm_session_id = $2', [model, id])).rowCount || 0;
    const agentWhere = agentId ? 'ctm_session_id = $2 AND agent_session_id = $3' : 'ctm_session_id = $2';
    const agentParams = agentId ? [model, id, agentId] : [model, id];
    changed += (await pool.query(
      `UPDATE ctm.agent_sessions SET model = $1, updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE ${agentWhere}`,
      agentParams)).rowCount || 0;
    return changed;
  },
  async listProviderChildAgentOwnerMappings(pool) {
    const { rows } = await pool.query(`
      SELECT
        child.agent_session_id AS agent_session_id,
        child.parent_agent_session_id AS parent_agent_session_id,
        COALESCE(parent.ctm_session_id, parent_ctm.id, '') AS owner_ctm_session_id
      FROM ctm.agent_sessions child
      LEFT JOIN ctm.agent_sessions parent
        ON parent.agent_session_id = child.parent_agent_session_id
       AND COALESCE(parent.ctm_session_id, '') != ''
      LEFT JOIN ctm.ctm_sessions parent_ctm
        ON parent_ctm.id = child.parent_agent_session_id
      WHERE lower(COALESCE(child.provider, '')) = 'codex'
        AND lower(COALESCE(child.thread_source, '')) = 'subagent'
        AND COALESCE(child.parent_agent_session_id, '') != ''
        AND COALESCE(parent.ctm_session_id, parent_ctm.id, '') != ''`);
    return rows;
  },
  async getForkForDesktopUuid(pool, [desktopUuid]) {
    const id = String(desktopUuid || '').trim();
    if (!id) return null;
    const { rows } = await pool.query(
      'SELECT agent_session_id, jsonl_path, ctm_session_id FROM ctm.agent_sessions WHERE forked_from_desktop_uuid = $1 LIMIT 1',
      [id]);
    return rows[0] || null;
  },
  async listDesktopForks(pool) {
    const { rows } = await pool.query(
      `SELECT forked_from_desktop_uuid AS "desktopUuid", agent_session_id AS "forkSessionId",
              jsonl_path AS "jsonlPath", project_path AS "projectPath"
         FROM ctm.agent_sessions WHERE forked_from_desktop_uuid != ''`);
    return rows;
  },
// @a4-epilogue-begin
}), {
  keys: [
    'insertMemory', 'updateMemoryMetadata', 'updateMemory', 'archiveMemory', 'archiveMemoryIfUnrecalled',
    'touchMemory', 'touchMemories', 'decayImportance', 'deleteMemory', 'getMemoryIndex', 'getSchemaVersion',
    'getSkillByName', 'updateSkill', 'updateSkillStats', 'getSession', 'expireSessions', 'getAgentSession',
    'getSessionIdentity', 'listSessionLinkedRefs', 'setSessionStar', 'getStarredSessionIds',
    'getSessionTitleNew', 'getSessionTitlesByIds', 'updateCodingSessionModel',
    'listProviderChildAgentOwnerMappings', 'getForkForDesktopUuid', 'listDesktopForks',
  ],
});
}; // @a4-epilogue-end
