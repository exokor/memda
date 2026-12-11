// @a4-section brain/core/5-list-chat-message-parts -- moved verbatim from ../../brain.js (V lines 4178-5293) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
let DURABLE_CHAT_PART_SQL, SKILL_META_COLUMN_NAMES, _brainEvents, _hydrateChatPart, _kvShadow,
  _observerClaimResult, _shadowPrimaryStart, _sqlitePositiveInt, boundSkillMetaRows, createUsageAccounting,
  crypto, db, errorSink, estimateModelUsageCost, findModelRegistryForUsage, getDb, getKv, getModelFacts,
  getResponderMode, memoryDelete, path, pruneKnowledgeRecall, pruneSupersededKnowledge, runImmediateTransaction,
  setKv, uuidv4;
srv.$mirrors({
  DURABLE_CHAT_PART_SQL: (v) => { DURABLE_CHAT_PART_SQL = v; },
  SKILL_META_COLUMN_NAMES: (v) => { SKILL_META_COLUMN_NAMES = v; }, _brainEvents: (v) => { _brainEvents = v; },
  _hydrateChatPart: (v) => { _hydrateChatPart = v; }, _kvShadow: (v) => { _kvShadow = v; },
  _observerClaimResult: (v) => { _observerClaimResult = v; },
  _shadowPrimaryStart: (v) => { _shadowPrimaryStart = v; },
  _sqlitePositiveInt: (v) => { _sqlitePositiveInt = v; },
  boundSkillMetaRows: (v) => { boundSkillMetaRows = v; },
  createUsageAccounting: (v) => { createUsageAccounting = v; }, crypto: (v) => { crypto = v; },
  db: (v) => { db = v; }, errorSink: (v) => { errorSink = v; },
  estimateModelUsageCost: (v) => { estimateModelUsageCost = v; },
  findModelRegistryForUsage: (v) => { findModelRegistryForUsage = v; }, getDb: (v) => { getDb = v; },
  getKv: (v) => { getKv = v; }, getModelFacts: (v) => { getModelFacts = v; },
  getResponderMode: (v) => { getResponderMode = v; }, memoryDelete: (v) => { memoryDelete = v; },
  path: (v) => { path = v; }, pruneKnowledgeRecall: (v) => { pruneKnowledgeRecall = v; },
  pruneSupersededKnowledge: (v) => { pruneSupersededKnowledge = v; },
  runImmediateTransaction: (v) => { runImmediateTransaction = v; }, setKv: (v) => { setKv = v; },
  uuidv4: (v) => { uuidv4 = v; },
});
// @a4-prelude-end

function listChatMessageParts({ session_id, message_id, limit } = {}) {
  const params = [];
  let where = ' WHERE 1=1';
  if (session_id) { where += ' AND session_id = ?'; params.push(session_id); }
  if (message_id) { where += ' AND message_id = ?'; params.push(message_id); }
  const lim = limit ? Math.min(Math.max(Number(limit) || 0, 1), 1000) : 0;
  where += ` AND part_type IN (${DURABLE_CHAT_PART_SQL})`;
  const sql = `SELECT * FROM chat_message_parts${where} ORDER BY created_at ASC, ordinal ASC, id ASC${lim ? ' LIMIT ?' : ''}`;
  if (lim) params.push(lim);
  return getDb().prepare(sql).all(...params).map(_hydrateChatPart).filter(Boolean);
}

function listChatMessages({ session_id, channel, limit } = {}) {
  const params = [];
  let where = " WHERE role IN ('user','assistant') AND length(trim(content)) > 0";
  if (session_id) { where += ' AND session_id = ?'; params.push(session_id); }
  if (channel) { where += ' AND channel = ?'; params.push(channel); }

  const boundedLimit = Math.min(Math.max(Number(limit) || 200, 1), 5000);
  // Get the most recent N messages, then return in chronological order.
  const sql = `SELECT * FROM (SELECT * FROM chat_messages${where} ORDER BY session_seq DESC, created_at DESC, id DESC LIMIT ?) ORDER BY session_seq ASC, created_at ASC, id ASC`;
  params.push(boundedLimit + 1);
  const rows = getDb().prepare(sql).all(...params);
  if (rows.length <= boundedLimit) return rows;
  const data = rows.slice(rows.length - boundedLimit);
  if (data[0]) data[0] = { ...data[0], truncated: true, collection_truncated: true };
  return data;
}

// `context_sources_json` is a column, the wire shape is `context_sources`
// (parsed array) — `stop_reason` is already its own scalar. Parsing lives here, on
// the op the history route reads, so nothing downstream re-implements it.
function _hydrateContextSourceFields(row) {
  if (!row) return row;
  let sources = [];
  if (row.context_sources_json) {
    try {
      const parsed = JSON.parse(row.context_sources_json);
      if (Array.isArray(parsed)) sources = parsed;
    } catch {
      /* expected: a hand-edited or truncated JSON blob — the row still exports, with no sources */
    }
  }
  return { ...row, context_sources: sources, stop_reason: row.stop_reason == null ? null : row.stop_reason };
}

function listChatMessagesWithParts({ session_id, channel, limit } = {}) {
  const rows = listChatMessages({ session_id, channel, limit }).map(_hydrateContextSourceFields);
  if (rows.length === 0) return rows;
  const messageIds = rows.map((r) => r.id).filter(Boolean);
  if (messageIds.length === 0) return rows.map((r) => ({ ...r, parts: [] }));
  const placeholders = messageIds.map(() => '?').join(',');
  const parts = getDb().prepare(`
    SELECT * FROM chat_message_parts
    WHERE message_id IN (${placeholders})
      AND part_type IN (${DURABLE_CHAT_PART_SQL})
    ORDER BY created_at ASC, ordinal ASC, id ASC
  `).all(...messageIds).map(_hydrateChatPart).filter(Boolean);
  const byMessage = new Map();
  for (const part of parts) {
    const key = part.message_id || '';
    if (!byMessage.has(key)) byMessage.set(key, []);
    byMessage.get(key).push(part);
  }
  return rows.map((row) => ({ ...row, parts: byMessage.get(row.id) || [] }));
}

function searchChatMessages({ query, limit } = {}) {
  if (!query || !query.trim()) return [];
  const terms = query.trim().split(/\s+/).filter(Boolean);
  const conditions = terms.map(() => 'content LIKE ?');
  const params = terms.map(t => '%' + t + '%');
  const lim = Math.min(Math.max(limit || 50, 1), 200);
  params.push(lim);
  return getDb().prepare(
    `SELECT * FROM chat_messages WHERE role IN ('user','assistant') AND ${conditions.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`
  ).all(...params);
}

function deleteChatMessages({ session_id, user_content, assistant_content }) {
  const db = getDb();
  return runImmediateTransaction(db, (targetSessionId, userContent, assistantContent) => {
    if (userContent) {
      db.prepare('DELETE FROM chat_messages WHERE session_id = ? AND role = ? AND content = ?')
        .run(targetSessionId || 'default', 'user', userContent);
    }
    if (assistantContent) {
      db.prepare('DELETE FROM chat_messages WHERE session_id = ? AND role = ? AND content = ?')
        .run(targetSessionId || 'default', 'assistant', assistantContent);
    }
  }, session_id, user_content, assistant_content);
}

function clearChatSession(session_id) {
  const db = getDb();
  runImmediateTransaction(db, (targetSessionId) => {
    db.prepare('DELETE FROM chat_message_parts WHERE session_id = ?').run(targetSessionId);
    db.prepare('DELETE FROM chat_messages WHERE session_id = ?').run(targetSessionId);
  }, session_id);
}


// ── Chat Branches ── (retired: the conversation is a durable parentUuid tree built
// from chat_messages.parent_uuid; the only persisted branch state is the head-leaf
// KV memda_session_head:<sid>. The index-blob tables are dropped in migration 21.)

// -- Skills CRUD --

function insertSkill(input = {}) {
  const {
    name,
    description,
    tool_definitions,
    trigger_type,
    trigger_config,
    prompt_template,
    execution,
    enabled,
    import_source_tool,
    import_source_path,
    import_content_hash,
    archived_at,
    archive_reason,
    restore_enabled,
  } = input;
  if (!name) throw new Error('Skill requires name');
  // Default execution mode: derive from prompt_template prefix for back-compat
  // with callers that haven't been updated. Old `INTERNAL_SKILL:foo` markers
  // map to execution='script'; everything else is 'agent'.
  const executionMode = execution
    || (prompt_template && prompt_template.startsWith('INTERNAL_SKILL:') ? 'script' : 'agent');
  const enabledValue = enabled === undefined || enabled === null ? 1 : (enabled ? 1 : 0);
  const id = uuidv4();
  getDb().prepare(`
    INSERT INTO skills (
      id, name, description, tool_definitions, trigger_type, trigger_config,
      prompt_template, execution, enabled, import_source_tool,
      import_source_path, import_content_hash, archived_at, archive_reason,
      restore_enabled
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, name, description || null,
    tool_definitions || null,
    trigger_type || 'interval',
    trigger_config || null,
    prompt_template || null,
    executionMode,
    enabledValue,
    import_source_tool || null,
    import_source_path || null,
    import_content_hash || null,
    archived_at || null,
    archive_reason || null,
    restore_enabled === undefined ? null : (restore_enabled ? 1 : 0)
  );
  return { id };
}

function getSkill(id) {
  return getDb().prepare('SELECT * FROM skills WHERE id = ?').get(id) || null;
}

function getSkillByName(name) {
  return getDb().prepare('SELECT * FROM skills WHERE name = ?').get(name) || null;
}

let SKILL_META_COLUMNS; srv.$step(() => { (SKILL_META_COLUMNS = SKILL_META_COLUMN_NAMES.join(', ')); }, 'const');

function listSkillsMeta({ enabled } = {}) {
  if (enabled !== undefined && enabled !== null) {
    return boundSkillMetaRows(getDb().prepare(
      `SELECT ${SKILL_META_COLUMNS} FROM skills WHERE enabled = ? ORDER BY name`,
    ).all(enabled));
  }
  return boundSkillMetaRows(
    getDb().prepare(`SELECT ${SKILL_META_COLUMNS} FROM skills ORDER BY name`).all(),
  );
}

function listSkills({ enabled } = {}) {
  if (enabled !== undefined && enabled !== null) {
    return getDb().prepare('SELECT * FROM skills WHERE enabled = ? ORDER BY name').all(enabled);
  }
  return getDb().prepare('SELECT * FROM skills ORDER BY name').all();
}

function listSkillExecutionStats({ since } = {}) {
  const sinceValue = String(since || '1970-01-01T00:00:00.000Z');
  return getDb().prepare(`
    SELECT
      skill_id,
      SUM(CASE WHEN created_at >= ? AND status = 'success' THEN 1 ELSE 0 END) AS success_30d,
      SUM(CASE WHEN created_at >= ? AND status = 'failure' THEN 1 ELSE 0 END) AS failure_30d,
      MAX(CASE WHEN status = 'success' THEN created_at ELSE NULL END) AS last_success_at
    FROM skill_executions
    GROUP BY skill_id
  `).all(sinceValue, sinceValue);
}

const SKILL_ALLOWED_FIELDS = ['name', 'description', 'tool_definitions', 'trigger_type', 'trigger_config', 'prompt_template', 'execution', 'enabled', 'config_values', 'import_source_tool', 'import_source_path', 'import_content_hash', 'import_customized', 'import_update_available', 'import_updated_at', 'auto_disabled_at', 'auto_disabled_reason', 'auto_disabled_attempts', 'last_probe_at', 'auth_profile_id', 'archived_at', 'archive_reason', 'restore_enabled'];

function updateSkill(id, updates) {
  if (!updates || typeof updates !== 'object') throw new Error('Updates must be an object');
  const keys = Object.keys(updates);
  if (keys.length === 0) throw new Error('No updates provided');
  const invalid = keys.filter(k => !SKILL_ALLOWED_FIELDS.includes(k));
  if (invalid.length > 0) throw new Error(`Invalid update fields: ${invalid.join(', ')}`);

  const sets = keys.map(k => `${k} = ?`);
  const params = keys.map(k => updates[k]);
  params.push(id);
  const result = getDb().prepare(`UPDATE skills SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  if (result.changes === 0) throw new Error(`Skill not found: ${id}`);
}

function insertSkillExecution({ skill_id, status, memories_created, duration_ms, model, error_class, artifact_path }) {
  if (!skill_id) throw new Error('Skill execution requires skill_id');
  if (!status) throw new Error('Skill execution requires status');
  const id = uuidv4();
  // Run-failure instrumentation: error_class/artifact_path are
  // the ONLY diagnostic columns this table carries — the failure body itself lives in a
  // run-artifact file (lib/run-artifacts.js), per the storage-minimization contract.
  // `error` and `decision_reason` stay NULL (asserted by
  // tests-integration/skill-exec-decision-reason.test.js).
  getDb().prepare(`
    INSERT INTO skill_executions (id, skill_id, status, memories_created, duration_ms, model, error_class, artifact_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, skill_id, status, memories_created || 0, duration_ms || null, model || null,
    error_class || null, artifact_path || null);
  return { id };
}

function listSkillExecutions({ skill_id, limit, view } = {}) {
  const conditions = [];
  const params = [];
  if (skill_id) {
    conditions.push('skill_id = ?');
    params.push(skill_id);
  }
  const meta = view === 'meta';
  let sql = meta
    ? `SELECT id, skill_id, status, memories_created, duration_ms, model,
        created_at, error_class, artifact_path FROM skill_executions`
    : 'SELECT * FROM skill_executions';
  if (conditions.length > 0) {
    sql += ' WHERE ' + conditions.join(' AND ');
  }
  sql += ' ORDER BY created_at DESC';
  if (meta) {
    const boundedLimit = Math.min(Math.max(Number(limit) || 200, 1), 500);
    sql += ' LIMIT ?';
    params.push(boundedLimit + 1);
    const rows = getDb().prepare(sql).all(...params);
    if (rows.length <= boundedLimit) return rows;
    const data = rows.slice(0, boundedLimit);
    if (data[0]) data[0] = { ...data[0], truncated: true, collection_truncated: true };
    return data;
  }
  if (limit) {
    sql += ' LIMIT ?';
    params.push(limit);
  }
  return getDb().prepare(sql).all(...params);
}

function getSkillExecution(id) {
  return getDb().prepare('SELECT * FROM skill_executions WHERE id = ?').get(id) || null;
}

function updateSkillStats(skillId, success) {
  const now = new Date().toISOString();
  const field = success ? 'success_count' : 'failure_count';
  const lastResult = success ? 'success' : 'failure';
  const result = getDb().prepare(
    `UPDATE skills SET ${field} = ${field} + 1, last_run = ?, last_result = ? WHERE id = ?`
  ).run(now, lastResult, skillId);
  if (result.changes === 0) throw new Error(`Skill not found: ${skillId}`);
}

function deleteSkill(id) {
  const db = getDb();
  return runImmediateTransaction(db, (skillId) => {
    const skill = db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId);
    if (!skill) throw new Error(`Skill not found: ${skillId}`);
    db.prepare('DELETE FROM skill_executions WHERE skill_id = ?').run(skillId);
    db.prepare('DELETE FROM skills WHERE id = ?').run(skillId);
    return skill;
  }, id);
}

// ── Skill dispatch decision log (kv-backed) ──
// Stores per-skill last dispatch decision so the UI can render "skill X
// last skipped at HH:MM because backed-off". One JSON object in kv,
// keyed by skill name, overwritten each tick. Doesn't grow unbounded.

const SKILL_DISPATCH_KV_KEY = 'skill_dispatch_last_decision';

function recordSkillLastDecision(skillName, decision) {
  if (!skillName) return;
  try {
    const raw = getKv(SKILL_DISPATCH_KV_KEY);
    const all = raw ? JSON.parse(raw) : {};
    all[skillName] = {
      decision: decision.decision,
      reason: decision.reason || null,
      details: decision.details || null,
      ts: new Date().toISOString(),
    };
    // Cap to a sensible size — keep most recent 200 entries.
    const names = Object.keys(all);
    if (names.length > 200) {
      names.sort((a, b) => (all[a].ts || '').localeCompare(all[b].ts || ''));
      const drop = names.slice(0, names.length - 200);
      for (const n of drop) delete all[n];
    }
    setKv(SKILL_DISPATCH_KV_KEY, JSON.stringify(all));
  } catch (error) {
    errorSink.report('brain', 'record-skill-last-decision', error, { skill_name: skillName });
  }
}

/** Batched sibling of recordSkillLastDecision: merges N skill
 *  decisions into the shared kv blob with a single read-modify-write +
 *  setKv call instead of N. Used by skill-planner's runDueSkills to flush
 *  once at end-of-tick instead of once per skill. Accepts a Map or plain
 *  object keyed by skillName -> { decision, ts? } (ts defaults to now if
 *  omitted). Produces the exact same per-entry shape as
 *  recordSkillLastDecision, so getSkillLastDecision/listSkillLastDecisions
 *  readers are unaffected. */
function recordSkillLastDecisions(entries) {
  const list = entries instanceof Map ? [...entries.entries()] : Object.entries(entries || {});
  const valid = list.filter(([skillName]) => skillName);
  if (!valid.length) return;
  try {
    const raw = getKv(SKILL_DISPATCH_KV_KEY);
    const all = raw ? JSON.parse(raw) : {};
    for (const [skillName, entry] of valid) {
      const decision = entry && entry.decision ? entry.decision : entry;
      const ts = (entry && entry.ts) || new Date().toISOString();
      all[skillName] = {
        decision: decision.decision,
        reason: decision.reason || null,
        details: decision.details || null,
        ts,
      };
    }
    // Cap to a sensible size — keep most recent 200 entries.
    const names = Object.keys(all);
    if (names.length > 200) {
      names.sort((a, b) => (all[a].ts || '').localeCompare(all[b].ts || ''));
      const drop = names.slice(0, names.length - 200);
      for (const n of drop) delete all[n];
    }
    setKv(SKILL_DISPATCH_KV_KEY, JSON.stringify(all));
  } catch (error) {
    errorSink.report('brain', 'record-skill-last-decisions', error, { count: valid.length });
  }
}

function getSkillLastDecision(skillName) {
  try {
    const raw = getKv(SKILL_DISPATCH_KV_KEY);
    const all = raw ? JSON.parse(raw) : {};
    return all[skillName] || null;
  } catch { return null; }
}

function listSkillLastDecisions() {
  try {
    const raw = getKv(SKILL_DISPATCH_KV_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

// ── Auth profiles ──
//
// Named credential sets. Each profile points to a kv_store key that holds
// the actual token/secret — the profile row itself is a label + type +
// pointer. Skills can declare auth_profile in SKILL.md to override the
// global default.

function insertAuthProfile({ name, type, credentials_kv_key, metadata }) {
  if (!name) throw new Error('Auth profile requires name');
  if (!type) throw new Error('Auth profile requires type');
  if (!credentials_kv_key) throw new Error('Auth profile requires credentials_kv_key');
  const id = uuidv4();
  getDb().prepare(`
    INSERT INTO auth_profiles (id, name, type, credentials_kv_key, metadata, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
  `).run(id, name, type, credentials_kv_key, metadata ? JSON.stringify(metadata) : null);
  return { id };
}

function getAuthProfile(id) {
  return getDb().prepare('SELECT * FROM auth_profiles WHERE id = ?').get(id) || null;
}

function getAuthProfileByName(name) {
  return getDb().prepare('SELECT * FROM auth_profiles WHERE name = ?').get(name) || null;
}

function listAuthProfiles({ type } = {}) {
  if (type) {
    return getDb().prepare('SELECT * FROM auth_profiles WHERE type = ? ORDER BY name').all(type);
  }
  return getDb().prepare('SELECT * FROM auth_profiles ORDER BY name').all();
}

const AUTH_PROFILE_ALLOWED_FIELDS = ['name', 'type', 'credentials_kv_key', 'metadata'];

function updateAuthProfile(id, updates) {
  if (!updates || typeof updates !== 'object') throw new Error('Updates must be an object');
  const keys = Object.keys(updates).filter(k => AUTH_PROFILE_ALLOWED_FIELDS.includes(k));
  if (keys.length === 0) throw new Error('No valid update fields');
  const sets = keys.map(k => `${k} = ?`);
  sets.push("updated_at = datetime('now')");
  const params = keys.map(k => {
    const v = updates[k];
    if (k === 'metadata' && v && typeof v === 'object') return JSON.stringify(v);
    return v;
  });
  params.push(id);
  const result = getDb().prepare(`UPDATE auth_profiles SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  if (result.changes === 0) throw new Error(`Auth profile not found: ${id}`);
}

function deleteAuthProfile(id) {
  // Defensive: prevent deleting a profile that's still referenced by a skill.
  const refCount = getDb().prepare('SELECT COUNT(*) as c FROM skills WHERE auth_profile_id = ?').get(id).c;
  if (refCount > 0) {
    throw new Error(`Cannot delete auth profile ${id}: ${refCount} skill(s) still reference it`);
  }
  const result = getDb().prepare('DELETE FROM auth_profiles WHERE id = ?').run(id);
  if (result.changes === 0) throw new Error(`Auth profile not found: ${id}`);
}

// ── Task ledger ──
//
// The task engine (`tasks` / `task_runs` /
// `task_notifications`) is gone — `jobs` + `job_runs` replaced it, and
// migration 97 drops the tables. A later cleanup retired its last remnant, `task_events`
// (migration 99): nothing had written it since then, so the appendTaskEvent /
// listTaskEvents accessors are gone with it.

// -- Sessions (context compaction) --

function getSession(id) {
  return getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id) || null;
}

function upsertSession({ id, channel, summary, turn_count, token_estimate }) {
  const now = new Date().toISOString();
  getDb().prepare(`
    INSERT INTO sessions (id, channel, summary, turn_count, token_estimate, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      channel = excluded.channel,
      summary = excluded.summary,
      turn_count = excluded.turn_count,
      token_estimate = excluded.token_estimate,
      updated_at = excluded.updated_at
    WHERE sessions.channel IS NOT excluded.channel
       OR sessions.summary IS NOT excluded.summary
       OR sessions.turn_count IS NOT excluded.turn_count
       OR sessions.token_estimate IS NOT excluded.token_estimate
  `).run(id, channel || 'ctm', summary || null,
    turn_count || 0, token_estimate || 0, now, now);
  return id;
}

function listSessions({ channel, limit } = {}) {
  const params = [];
  let sql = 'SELECT * FROM sessions';
  if (channel) { sql += ' WHERE channel = ?'; params.push(channel); }
  sql += ' ORDER BY updated_at DESC';
  if (limit) { sql += ' LIMIT ?'; params.push(limit); }
  return getDb().prepare(sql).all(...params);
}

function expireSessions(maxAgeHours = 24) {
  const db = getDb();
  const cutoff = new Date(Date.now() - maxAgeHours * 3600000).toISOString();
  const result = db.prepare("DELETE FROM sessions WHERE updated_at < ?").run(cutoff);
  return result.changes;
}

// -- Slack Threads CRUD --

function upsertSlackThread({ channelId, threadTs, taskId, sessionId }) {
  const id = `${channelId}:${threadTs}`;
  const now = new Date().toISOString();
  getDb().prepare(`
    INSERT INTO slack_threads (id, channel_id, thread_ts, task_id, session_id, last_activity)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      task_id = excluded.task_id,
      session_id = excluded.session_id,
      last_activity = excluded.last_activity
  `).run(id, channelId, threadTs, taskId || null, sessionId || null, now);
  return id;
}

function getSlackThread(channelId, threadTs) {
  return getDb().prepare('SELECT * FROM slack_threads WHERE id = ?').get(`${channelId}:${threadTs}`);
}

function listActiveSlackThreads(watchDurationMs) {
  const cutoff = new Date(Date.now() - (watchDurationMs || 7200000)).toISOString();
  return getDb().prepare('SELECT * FROM slack_threads WHERE last_activity >= ? ORDER BY last_activity DESC').all(cutoff);
}

function updateSlackThread(id, updates) {
  const allowed = ['last_activity', 'last_seen_ts', 'task_id', 'session_id'];
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(updates)) {
    if (allowed.includes(k)) { sets.push(`${k} = ?`); vals.push(v); }
  }
  if (sets.length === 0) return;
  vals.push(id);
  getDb().prepare(`UPDATE slack_threads SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
}

function deleteExpiredSlackThreads(watchDurationMs) {
  const cutoff = new Date(Date.now() - (watchDurationMs || 7200000)).toISOString();
  return getDb().prepare('DELETE FROM slack_threads WHERE last_activity < ?').run(cutoff).changes;
}

// -- Channel Message Event Ledger --

function normalizeChannelAccountId(accountId) {
  return String(accountId || 'default');
}

function channelMessageEventId({ channel, accountId, conversationId, messageId } = {}) {
  if (!channel || !conversationId || !messageId) {
    throw new Error('Channel message event requires channel, conversationId, and messageId');
  }
  const canonical = JSON.stringify([
    String(channel),
    normalizeChannelAccountId(accountId),
    String(conversationId),
    String(messageId),
  ]);
  const digest = crypto.createHash('sha1').update(canonical).digest('hex');
  return `${String(channel)}:${digest}`;
}

function encodeLedgerMetadata(metadata) {
  if (metadata == null) return null;
  return typeof metadata === 'string' ? metadata : JSON.stringify(metadata);
}

function getChannelMessageEvent({ channel, accountId, conversationId, messageId } = {}) {
  if (!channel || !conversationId || !messageId) return null;
  const row = getDb().prepare(`
    SELECT * FROM channel_message_events
    WHERE channel = ? AND account_id = ? AND conversation_id = ? AND message_id = ?
  `).get(String(channel), normalizeChannelAccountId(accountId), String(conversationId), String(messageId));
  return row || null;
}

// A claim is a LEASE, not a permanent tombstone. Historical behavior — refuse any
// re-claim regardless of the existing row's status — meant a subprocess killed
// mid-reply (SIGTERM at the script-skill timeout) left the row 'claimed' forever
// and the user's message was silently dropped until the 7-day prune. Now:
//   - a 'claimed' row older than leaseMs is presumed abandoned and re-claimable;
//   - a 'failed' row older than retryDelayMs is re-claimable;
//   - both bounded by maxAttempts, after which callers see { exhausted: true }
//     and should dead-letter (reply with an honest failure) rather than retry.
// Terminal statuses ('completed', 'no_reply', 'outbound', ...) never re-claim.
const CLAIM_RETRYABLE_STATUSES = new Set(['claimed', 'failed']);
const DEFAULT_CLAIM_LEASE_MS = 10 * 60 * 1000;
const DEFAULT_CLAIM_RETRY_DELAY_MS = 60 * 1000;
const DEFAULT_CLAIM_MAX_ATTEMPTS = 3;

// created_at defaults to datetime('now') — "YYYY-MM-DD HH:MM:SS" UTC without a
// zone marker, which Date.parse would read as LOCAL time. updated_at is always
// written as toISOString() by claim/complete, but parse both shapes safely.
function parseLedgerTimestampMs(value) {
  if (!value) return NaN;
  const s = String(value);
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
}

function evaluateClaimRetry(event, { direction = 'inbound', leaseMs, retryDelayMs, maxAttempts, nowMs } = {}) {
  if (!event) return { retry: false };
  if (String(event.direction || '') !== String(direction || 'inbound')) return { retry: false };
  const status = String(event.status || '');
  if (!CLAIM_RETRYABLE_STATUSES.has(status)) return { retry: false };
  const attempts = Number(event.attempts) || 0;
  if (attempts >= maxAttempts) return { retry: false, exhausted: true };
  const ageMs = nowMs - parseLedgerTimestampMs(event.updated_at || event.created_at);
  const threshold = status === 'claimed' ? leaseMs : retryDelayMs;
  if (!Number.isFinite(ageMs) || ageMs < threshold) return { retry: false };
  return { retry: true };
}

function claimChannelMessageEvent({
  channel,
  accountId,
  conversationId,
  threadId,
  messageId,
  direction = 'inbound',
  origin = 'user',
  source,
  deliveryId,
  payloadHash,
  metadata,
  leaseMs = DEFAULT_CLAIM_LEASE_MS,
  retryDelayMs = DEFAULT_CLAIM_RETRY_DELAY_MS,
  maxAttempts = DEFAULT_CLAIM_MAX_ATTEMPTS,
} = {}) {
  if (!channel || !conversationId || !messageId) {
    throw new Error('Channel message event requires channel, conversationId, and messageId');
  }
  const id = channelMessageEventId({ channel, accountId, conversationId, messageId });
  if (getResponderMode().observer) return _observerClaimResult(id);
  const now = new Date().toISOString();
  const result = getDb().prepare(`
    INSERT OR IGNORE INTO channel_message_events
      (id, channel, account_id, conversation_id, thread_id, message_id, direction, origin, source, delivery_id, status, payload_hash, metadata, attempts, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, 1, ?)
  `).run(
    id,
    String(channel),
    normalizeChannelAccountId(accountId),
    String(conversationId),
    threadId == null ? null : String(threadId),
    String(messageId),
    String(direction || 'inbound'),
    origin || null,
    source || null,
    deliveryId || null,
    payloadHash || null,
    encodeLedgerMetadata(metadata),
    now
  );

  if (result.changes > 0) return { id, claimed: true, attempts: 1 };

  const event = getChannelMessageEvent({ channel, accountId, conversationId, messageId });
  const decision = evaluateClaimRetry(event, { direction, leaseMs, retryDelayMs, maxAttempts, nowMs: Date.now() });
  if (!decision.retry) {
    return {
      id,
      claimed: false,
      event,
      ...(decision.exhausted ? { exhausted: true } : {}),
    };
  }

  // Optimistic re-claim guarded on the exact (status, updated_at) we observed so
  // two contending processes cannot both win the same lease.
  const reclaimed = getDb().prepare(`
    UPDATE channel_message_events
       SET status = 'claimed', attempts = COALESCE(attempts, 0) + 1, error = NULL, updated_at = ?
     WHERE id = ? AND status = ? AND updated_at = ?
  `).run(now, id, String(event.status || ''), String(event.updated_at || ''));
  if (reclaimed.changes > 0) {
    return { id, claimed: true, retry: true, attempts: (Number(event.attempts) || 0) + 1 };
  }
  return {
    id,
    claimed: false,
    event: getChannelMessageEvent({ channel, accountId, conversationId, messageId }),
  };
}

// Inbound rows that burned every retry attempt and still aren't terminal.
// These are dead-letter candidates: the channel owner should send an honest
// "I couldn't answer this" fallback and mark the row 'dead_letter' — a user
// must never be unable to distinguish "ignored" from "broken".
function listExhaustedChannelMessageEvents({
  channel = null,
  direction = 'inbound',
  maxAttempts = DEFAULT_CLAIM_MAX_ATTEMPTS,
  leaseMs = DEFAULT_CLAIM_LEASE_MS,
  retryDelayMs = DEFAULT_CLAIM_RETRY_DELAY_MS,
  limit = 5,
} = {}) {
  // Staleness guards mirror the claim lease: an exhausted 'claimed' row with a
  // FRESH updated_at is the final attempt still in flight — dead-lettering it
  // now would race the worker that owns it.
  const nowMs = Date.now();
  const claimedCutoff = new Date(nowMs - leaseMs).toISOString();
  const failedCutoff = new Date(nowMs - retryDelayMs).toISOString();
  return getDb().prepare(`
    SELECT * FROM channel_message_events
     WHERE direction = ?
       AND (? IS NULL OR channel = ?)
       AND COALESCE(attempts, 0) >= ?
       AND (
         (status = 'claimed' AND updated_at < ?)
         OR (status = 'failed' AND updated_at < ?)
       )
     ORDER BY updated_at ASC
     LIMIT ?
  `).all(
    String(direction),
    channel == null ? null : String(channel),
    channel == null ? null : String(channel),
    Math.max(1, Number(maxAttempts) || DEFAULT_CLAIM_MAX_ATTEMPTS),
    claimedCutoff,
    failedCutoff,
    Math.max(1, Number(limit) || 5)
  );
}

// Inbound rows whose lease expired ('claimed' but abandoned) or that failed and
// are due a retry. A caller that can re-fetch the message from Slack can push it
// back through the normal reply path — this is what rescues a message after a
// poller's watermark has already advanced past it.
function listStuckChannelMessageEvents({
  channel = null,
  direction = 'inbound',
  leaseMs = DEFAULT_CLAIM_LEASE_MS,
  retryDelayMs = DEFAULT_CLAIM_RETRY_DELAY_MS,
  maxAttempts = DEFAULT_CLAIM_MAX_ATTEMPTS,
  limit = 10,
} = {}) {
  const nowMs = Date.now();
  const claimedCutoff = new Date(nowMs - leaseMs).toISOString();
  const failedCutoff = new Date(nowMs - retryDelayMs).toISOString();
  return getDb().prepare(`
    SELECT * FROM channel_message_events
     WHERE direction = ?
       AND (? IS NULL OR channel = ?)
       AND COALESCE(attempts, 0) < ?
       AND (
         (status = 'claimed' AND updated_at < ?)
         OR (status = 'failed' AND updated_at < ?)
       )
     ORDER BY updated_at ASC
     LIMIT ?
  `).all(
    String(direction),
    channel == null ? null : String(channel),
    channel == null ? null : String(channel),
    Math.max(1, Number(maxAttempts) || DEFAULT_CLAIM_MAX_ATTEMPTS),
    claimedCutoff,
    failedCutoff,
    Math.max(1, Number(limit) || 10)
  );
}

// The ledger read behind the Slack inbound draft
// drain. It answers "which events of this account are sitting in a given state",
// OLDEST FIRST, so a drain that only gets through part of a backlog always makes
// progress on the same end of it (newest-last would starve the oldest message).
//
// `limit` is clamped to CHANNEL_EVENTS_READ_LIMIT_MAX: this is a paging read, and
// the caller (slack/inbound/draft.js) asks for a handful. `accountId` is optional —
// omitting it reads across every account, which is why the clamp matters.
const CHANNEL_EVENTS_READ_LIMIT_MAX = 50;
function listChannelMessageEventsByStatus({
  channel = null,
  accountId = null,
  status = null,
  direction = null,
  limit = 50,
} = {}) {
  const size = Math.min(CHANNEL_EVENTS_READ_LIMIT_MAX, Math.max(1, Math.trunc(Number(limit)) || 1));
  return getDb().prepare(`
    SELECT * FROM channel_message_events
     WHERE (? IS NULL OR channel = ?)
       AND (? IS NULL OR account_id = ?)
       AND (? IS NULL OR status = ?)
       AND (? IS NULL OR direction = ?)
     ORDER BY created_at ASC, id ASC
     LIMIT ?
  `).all(
    channel == null ? null : String(channel),
    channel == null ? null : String(channel),
    accountId == null ? null : normalizeChannelAccountId(accountId),
    accountId == null ? null : normalizeChannelAccountId(accountId),
    status == null ? null : String(status),
    status == null ? null : String(status),
    direction == null ? null : String(direction),
    direction == null ? null : String(direction),
    size
  );
}

// Exact-attribution lookup for a stuck-claim recovery sweep: outbound reply
// delivery ids embed the inbound message ts as their final ":<ts>" segment
// (the delivery id's final ":<ts>" segment), so a stuck claim whose reply was
// posted — but whose completion write was lost (e.g. the executor was
// terminated mid-finalization) — can be reconciled instead of replayed, which
// would double-reply.
function findChannelOutboundReplyEvent({ channel, accountId, conversationId, messageId } = {}) {
  if (!channel || !conversationId || !messageId) return null;
  return getDb().prepare(`
    SELECT * FROM channel_message_events
     WHERE channel = ? AND account_id = ? AND conversation_id = ?
       AND direction = 'outbound'
       AND delivery_id LIKE '%:' || ?
     ORDER BY created_at DESC
     LIMIT 1
  `).get(
    String(channel),
    normalizeChannelAccountId(accountId),
    String(conversationId),
    String(messageId)
  ) || null;
}

function recordChannelOutboundEvent({
  channel,
  accountId,
  conversationId,
  threadId,
  messageId,
  origin = 'assistant',
  source,
  deliveryId,
  payloadHash,
  metadata,
} = {}) {
  if (!channel || !conversationId || !messageId) {
    throw new Error('Channel outbound event requires channel, conversationId, and messageId');
  }
  const id = channelMessageEventId({ channel, accountId, conversationId, messageId });
  const now = new Date().toISOString();
  const result = getDb().prepare(`
    INSERT OR IGNORE INTO channel_message_events
      (id, channel, account_id, conversation_id, thread_id, message_id, direction, origin, source, delivery_id, status, payload_hash, metadata, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'outbound', ?, ?, ?, 'outbound', ?, ?, ?)
  `).run(
    id,
    String(channel),
    normalizeChannelAccountId(accountId),
    String(conversationId),
    threadId == null ? null : String(threadId),
    String(messageId),
    origin || 'assistant',
    source || null,
    deliveryId || null,
    payloadHash || null,
    encodeLedgerMetadata(metadata),
    now
  );
  const event = getChannelMessageEvent({ channel, accountId, conversationId, messageId });
  return { id, recorded: result.changes > 0, event };
}

// `fromStatus` makes the write a compare-and-set: it applies only while the row
// is still in that status (a caller claims an `awaiting_draft` row this way, so two
// overlapping runs cannot both draft — and on an allow policy, send — it).
function completeChannelMessageEvent(id, { status = 'completed', error = null, metadata, fromStatus } = {}) {
  if (!id) return 0;
  const now = new Date().toISOString();
  let sql = 'UPDATE channel_message_events SET status = ?, error = ?, updated_at = ?';
  const args = [status, error || null, now];
  if (metadata !== undefined) {
    sql += ', metadata = ?';
    args.push(encodeLedgerMetadata(metadata));
  }
  sql += ' WHERE id = ?';
  args.push(id);
  if (fromStatus !== undefined) {
    sql += ' AND status = ?';
    args.push(fromStatus);
  }
  return getDb().prepare(sql).run(...args).changes;
}

function releaseChannelMessageEvent(id) {
  if (!id) return 0;
  return getDb().prepare('DELETE FROM channel_message_events WHERE id = ?').run(id).changes;
}

function pruneChannelMessageEvents(ttlMs = 7 * 24 * 60 * 60 * 1000) {
  const cutoff = new Date(Date.now() - ttlMs).toISOString();
  return getDb().prepare('DELETE FROM channel_message_events WHERE updated_at < ?').run(cutoff).changes;
}

// -- Canonical Slack identity: user(U…) → DM-channel(D…) alias map --
// One conversation must have exactly one canonical id. A 1:1 DM is reachable by both
// the user id and the DM channel id; we persist the mapping so the dedup ledger never
// claims the same message twice under two aliases.
function setSlackDmAlias(userId, channelId) {
  if (!userId || !channelId) return false;
  getDb().prepare(`
    INSERT INTO slack_conversation_aliases (user_id, channel_id, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET channel_id = excluded.channel_id, updated_at = excluded.updated_at
  `).run(String(userId), String(channelId));
  return true;
}

function getSlackDmChannelForUser(userId) {
  if (!userId) return null;
  const row = getDb().prepare('SELECT channel_id FROM slack_conversation_aliases WHERE user_id = ?').get(String(userId));
  return row ? row.channel_id : null;
}

// -- Durable send-once backstop --
// Even if the inbound canonical claim is somehow missed (a new alias, a race across
// paths), a reply can't double-post: the first send for a given
// (channel, account, conversation, thread, content_hash) claims a lock; identical
// content within `windowMs` is blocked. Legitimately-repeated content after the window
// is allowed (sliding window), so asking the same question twice an hour apart still works.
function channelOutboundLockId({ channel, accountId, conversationId, threadId, contentHash } = {}) {
  const canonical = JSON.stringify([
    String(channel),
    normalizeChannelAccountId(accountId),
    String(conversationId),
    threadId == null ? '' : String(threadId),
    String(contentHash),
  ]);
  return `${String(channel)}:${crypto.createHash('sha1').update(canonical).digest('hex')}`;
}

function claimOutboundSend({ channel, accountId, conversationId, threadId, contentHash, windowMs = 60000 } = {}) {
  if (!channel || !conversationId || !contentHash) {
    throw new Error('claimOutboundSend requires channel, conversationId, and contentHash');
  }
  const id = channelOutboundLockId({ channel, accountId, conversationId, threadId, contentHash });
  if (getResponderMode().observer) return _observerClaimResult(id);
  const d = getDb();
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const threadKey = threadId == null ? '' : String(threadId);
  const tx = d.transaction(() => {
    const ins = d.prepare(`
      INSERT OR IGNORE INTO channel_outbound_locks
        (id, channel, account_id, conversation_id, thread_id, content_hash, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, String(channel), normalizeChannelAccountId(accountId), String(conversationId), threadKey, String(contentHash), nowIso, nowIso);
    if (ins.changes > 0) return { claimed: true, id };
    const row = d.prepare('SELECT updated_at FROM channel_outbound_locks WHERE id = ?').get(id);
    const prev = row ? Date.parse(row.updated_at) : 0;
    if (Number.isFinite(prev) && (now - prev) < windowMs) {
      return { claimed: false, id };
    }
    d.prepare('UPDATE channel_outbound_locks SET updated_at = ? WHERE id = ?').run(nowIso, id);
    return { claimed: true, id };
  });
  return tx();
}

function pruneChannelOutboundLocks(ttlMs = 24 * 60 * 60 * 1000) {
  const cutoff = new Date(Date.now() - ttlMs).toISOString();
  return getDb().prepare('DELETE FROM channel_outbound_locks WHERE updated_at < ?').run(cutoff).changes;
}

// -- Brain retention --
//
// Age-based pruning for tables that grew unbounded.
// DELETEs are BATCHED via a bounded `rowid IN (SELECT ... LIMIT ?)` sub-select so each
// statement holds the cross-process write lock only briefly (a single unbounded DELETE
// over a huge table can hold it for seconds — see the CTM approval_observations fix). The
// table/column/where fragments are internal constants, never user input.
let _RETENTION_BATCH; srv.$step(() => { (_RETENTION_BATCH = Math.max(50, Math.min(5000, Number(process.env.MEMDA_RETENTION_BATCH) || 500))); }, 'const');
function _pruneRowsByAge(table, cutoffIso, { batchSize = _RETENTION_BATCH, column = 'created_at', where = '' } = {}) {
  if (!db) return 0;
  const batch = Math.max(50, Math.min(5000, Number(batchSize) || _RETENTION_BATCH));
  const extra = where ? ` AND ${where}` : '';
  const stmt = getDb().prepare(
    `DELETE FROM ${table} WHERE rowid IN (
       SELECT rowid FROM ${table} WHERE ${column} < ?${extra} ORDER BY rowid LIMIT ?
     )`
  );
  let deleted = 0;
  for (let i = 0; i < 5000; i += 1) { // backstop against a runaway loop
    const res = stmt.run(cutoffIso, batch);
    deleted += res.changes || 0;
    if (!res.changes || res.changes < batch) break;
  }
  return deleted;
}

function _ageCutoffIso(days, fallbackDays) {
  const d = Math.max(1, Number(days) || fallbackDays);
  return new Date(Date.now() - d * 24 * 60 * 60 * 1000).toISOString();
}

// Stale unanswered questions. With the generator fixed (contradictions auto-supersede),
// only genuine questions persist; a still-`pending` question older than the window has
// gone stale (the daily digest gave it ~30 chances). Resolved rows (answered/dismissed/
// inferred) are kept for audit — they're few. Deleting reclaims space from the historical
// contradiction backlog.
function pruneStalePendingQuestions({ retentionDays = 30, batchSize } = {}) {
  return { deleted: _pruneRowsByAge('pending_questions', _ageCutoffIso(retentionDays, 30), { batchSize, where: "status = 'pending'" }) };
}

function pruneActivityLog({ retentionDays = 30, batchSize } = {}) {
  return { deleted: _pruneRowsByAge('activity_log', _ageCutoffIso(retentionDays, 30), { batchSize }) };
}

function pruneSkillExecutions({ retentionDays = 30, batchSize } = {}) {
  const deleted = _pruneRowsByAge('skill_executions', _ageCutoffIso(retentionDays, 30), { batchSize });
  // A failure's BODY lives in a run-artifact file, not the row
  // (storage minimization), so pruning rows alone would leak files forever.
  // Keep every artifact still referenced by a surviving row; drop the rest. A failure
  // here must not fail retention — the orphaned files are retried on the next pass.
  let artifacts_deleted = 0;
  try {
    const referenced = getDb().prepare(
      'SELECT artifact_path FROM skill_executions WHERE artifact_path IS NOT NULL'
    ).all();
    const keepIds = new Set(referenced
      .map((row) => path.basename(String(row.artifact_path || '')))
      .filter((name) => name.endsWith('.log'))
      .map((name) => name.slice(0, -'.log'.length)));
    artifacts_deleted = require('./lib/run-artifacts').pruneRunArtifacts({ kind: 'skill', keepIds });
  } catch (err) {
    console.warn(`[brain] run-artifact prune failed: ${err && err.message}`); // REPORT: orphaned run-artifact files persist until the next retention pass
  }
  return { deleted, artifacts_deleted };
}

// `pruneTaskRuns` (the 30 s Slack-mentions task wrote
// a large volume of task_events) and `pruneInitiativeLog` are gone with their tables
// — migration 97 drops `task_runs` and `initiative_log`, and both had stopped
// being written long before. A later cleanup retires `task_events` too (migration 99): it was
// never written after that, so it needs no retention step at all.

// Cap a table at `maxRows` most-recent rows, deleting the oldest in bounded batches (same
// brief-lock discipline as _pruneRowsByAge). `orderColumn` decides recency. Internal
// constants only — never user input.
function _pruneRowsByCount(table, maxRows, { batchSize = _RETENTION_BATCH, orderColumn = 'occurred_at' } = {}) {
  if (!db) return 0;
  const cap = Math.max(0, Number(maxRows) || 0);
  if (!cap) return 0;
  const batch = Math.max(50, Math.min(5000, Number(batchSize) || _RETENTION_BATCH));
  const stmt = getDb().prepare(
    `DELETE FROM ${table} WHERE rowid IN (
       SELECT rowid FROM ${table}
       ORDER BY datetime(${orderColumn}) DESC, rowid DESC
       LIMIT ? OFFSET ?
     )`
  );
  let deleted = 0;
  for (let i = 0; i < 5000; i += 1) { // backstop against a runaway loop
    const res = stmt.run(batch, cap);
    deleted += res.changes || 0;
    if (!res.changes || res.changes < batch) break;
  }
  return deleted;
}

// The model_usage_ledger grows with every API call (chat, coding, and now CTM background
// features). Prune by age (default ~90d) and cap total rows so it can't grow unbounded.
// Row-count retention cap (a DB housekeeping limit, never a model context window), spelled
// `200 * 1000` so lint-model-facts' numeric-literal ban -- a window guard -- does not
// have to allowlist a row cap.
const MODEL_USAGE_LEDGER_MAX_ROWS = 200 * 1000;
function pruneModelUsageLedger({ retentionDays = 90, maxRows = MODEL_USAGE_LEDGER_MAX_ROWS, batchSize } = {}) {
  const byAge = _pruneRowsByAge('model_usage_ledger', _ageCutoffIso(retentionDays, 90), { batchSize, column: 'occurred_at' });
  const byCount = _pruneRowsByCount('model_usage_ledger', maxRows, { batchSize, orderColumn: 'occurred_at' });
  return { deleted: byAge + byCount, byAge, byCount };
}

// Hard-delete a memory and everything keyed to it: its memory_index row(s) and its
// embeddings (embedding_map + vec entries). Skills that re-sync external data
// (gws-workspace, claude-code-reader, google-calendar) used to `DELETE FROM memories
// WHERE id = ?` directly, which orphaned the embedding and the
// memory_index row. Route those deletes here so nothing leaks. memory_index has no FK to
// memories so it must be cleaned explicitly.
async function deleteMemory(id) {
  if (!id) return 0;
  const primaryStart = _shadowPrimaryStart();
  const d = getDb();
  const { deleted: changes, knowledgeIds } = memoryDelete.deleteMemoryRowsSync(d, [id]);
  const embeddings = require('./embeddings');
  // Knowledge rows that lost their last source go with their vectors.
  for (const entityId of [id, ...knowledgeIds]) {
    try {
      await embeddings.deleteEmbeddingsForEntity(entityId);
    } catch (error) {
      errorSink.report('brain', 'delete-memory-embedding-cleanup', error, { memory_id: id, entity_id: entityId });
    }
  }
  if (changes) _kvShadow.recordWrite('deleteMemory', [id], { primaryStart });
  return changes;
}

// One pass over all age-based retention (steps + env-tunable TTLs: brain/retention-steps.js).
let runBrainRetention, runBrainRetentionStep, brainRetentionJob, BRAIN_RETENTION_STEPS; srv.$step(() => { ({ runBrainRetention, runBrainRetentionStep, brainRetentionJob, BRAIN_RETENTION_STEPS } = require('./brain/retention-steps')({
  pruneStalePendingQuestions, pruneActivityLog, pruneSkillExecutions,
  pruneSupersededKnowledge, pruneKnowledgeRecall, pruneModelUsageLedger, ttl: _sqlitePositiveInt,
  pruneOrphanEmbeddings: (opts) => require('./embeddings').pruneOrphanEmbeddings(opts),
})); }, 'const');

// -- Slack inbound event ledger --
//
// The five legacy Slack-inbound ledger functions (claim, get, complete,
// release, prune) were deleted together with the
// bundled Slack mentions skill that owned the `slack_inbound_events` table.
// The DDL stays here (schema parity); the table itself is dropped by
// migration 97.

// A thin brain.js wrapper so packages/agent/lib/api-read-operations.js
// (dependency-lint's packages/agent/lib layer) can consult route groups without
// requiring packages/agent/llm/route-groups.js directly — that require would be a new
// "packages/agent/lib may not import memda" violation. brain.js itself sits in the
// unrestricted "memda" layer, same as the getDb/getKv/sortModelProvidersByRoutePolicy
// wrappers already exported below.
function routeGroupFor({ vendorType, modelId } = {}) {
  return require('./llm/route-groups').routeGroupFor({ getDb }, { vendorType, modelId });
}

// --- Memory Lifecycle Hooks (EventEmitter mixin) ---
function on(event, handler) { _brainEvents.on(event, handler); }
function off(event, handler) { _brainEvents.off(event, handler); }
function once(event, handler) { _brainEvents.once(event, handler); }

let usageAccountingApi; srv.$step(() => { (usageAccountingApi = createUsageAccounting({
  getDb, estimateModelUsageCost, findModelRegistryForUsage,
  getModelFacts: (lookup) => getModelFacts(typeof lookup === 'string' ? lookup : lookup.modelId),
})); }, 'const');
// @a4-epilogue-begin
srv.$provide({
  get listChatMessageParts() { return listChatMessageParts; },
  get listChatMessages() { return listChatMessages; },
  get listChatMessagesWithParts() { return listChatMessagesWithParts; },
  get searchChatMessages() { return searchChatMessages; },
  get deleteChatMessages() { return deleteChatMessages; }, get clearChatSession() { return clearChatSession; },
  get insertSkill() { return insertSkill; }, get getSkill() { return getSkill; },
  get getSkillByName() { return getSkillByName; }, get listSkillsMeta() { return listSkillsMeta; },
  get listSkills() { return listSkills; }, get listSkillExecutionStats() { return listSkillExecutionStats; },
  get updateSkill() { return updateSkill; }, get insertSkillExecution() { return insertSkillExecution; },
  get listSkillExecutions() { return listSkillExecutions; },
  get getSkillExecution() { return getSkillExecution; }, get updateSkillStats() { return updateSkillStats; },
  get deleteSkill() { return deleteSkill; }, get recordSkillLastDecision() { return recordSkillLastDecision; },
  get recordSkillLastDecisions() { return recordSkillLastDecisions; },
  get getSkillLastDecision() { return getSkillLastDecision; },
  get listSkillLastDecisions() { return listSkillLastDecisions; },
  get insertAuthProfile() { return insertAuthProfile; }, get getAuthProfile() { return getAuthProfile; },
  get getAuthProfileByName() { return getAuthProfileByName; },
  get listAuthProfiles() { return listAuthProfiles; }, get updateAuthProfile() { return updateAuthProfile; },
  get deleteAuthProfile() { return deleteAuthProfile; }, get getSession() { return getSession; },
  get upsertSession() { return upsertSession; }, get listSessions() { return listSessions; },
  get expireSessions() { return expireSessions; }, get upsertSlackThread() { return upsertSlackThread; },
  get getSlackThread() { return getSlackThread; },
  get listActiveSlackThreads() { return listActiveSlackThreads; },
  get updateSlackThread() { return updateSlackThread; },
  get deleteExpiredSlackThreads() { return deleteExpiredSlackThreads; },
  get channelMessageEventId() { return channelMessageEventId; },
  get getChannelMessageEvent() { return getChannelMessageEvent; },
  get claimChannelMessageEvent() { return claimChannelMessageEvent; },
  get listExhaustedChannelMessageEvents() { return listExhaustedChannelMessageEvents; },
  get listStuckChannelMessageEvents() { return listStuckChannelMessageEvents; },
  get listChannelMessageEventsByStatus() { return listChannelMessageEventsByStatus; },
  get findChannelOutboundReplyEvent() { return findChannelOutboundReplyEvent; },
  get recordChannelOutboundEvent() { return recordChannelOutboundEvent; },
  get completeChannelMessageEvent() { return completeChannelMessageEvent; },
  get releaseChannelMessageEvent() { return releaseChannelMessageEvent; },
  get pruneChannelMessageEvents() { return pruneChannelMessageEvents; },
  get setSlackDmAlias() { return setSlackDmAlias; },
  get getSlackDmChannelForUser() { return getSlackDmChannelForUser; },
  get claimOutboundSend() { return claimOutboundSend; },
  get pruneChannelOutboundLocks() { return pruneChannelOutboundLocks; },
  get pruneStalePendingQuestions() { return pruneStalePendingQuestions; },
  get pruneActivityLog() { return pruneActivityLog; },
  get pruneModelUsageLedger() { return pruneModelUsageLedger; }, get deleteMemory() { return deleteMemory; },
  get runBrainRetention() { return runBrainRetention; },
  get runBrainRetentionStep() { return runBrainRetentionStep; },
  get brainRetentionJob() { return brainRetentionJob; },
  get BRAIN_RETENTION_STEPS() { return BRAIN_RETENTION_STEPS; }, get routeGroupFor() { return routeGroupFor; },
  get on() { return on; }, get off() { return off; }, get once() { return once; },
  get usageAccountingApi() { return usageAccountingApi; },
}, 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffccccffffc');
}; // @a4-epilogue-end
