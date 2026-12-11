const S = require('../state');
const { resolveTitleView } = require('../../lib/session-title/policy');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const runtimeKernel = require('./04-runtime-kernel');



// --- Chains ---
function createChain({ name, description }) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const result = writeLock.getDomainDb('core').prepare('INSERT INTO chains (name, description) VALUES (?, ?)').run(name, description || '');
  const id = result.lastInsertRowid;
  S._settingsShadow.recordWrite('createChain', [{ name, description }, id], { primaryStart });
  return id;
}

function getChain(id) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const chain = writeLock.getDomainDb('core').prepare('SELECT * FROM chains WHERE id = ?').get(id);
  if (!chain) {
    S._settingsShadow.recordRead('getChain', [id], null, { primaryStart });
    return null;
  }
  chain.nodes = writeLock.getDomainDb('core').prepare('SELECT * FROM chain_nodes WHERE chain_id = ? ORDER BY sort_order').all(id);
  chain.edges = writeLock.getDomainDb('core').prepare('SELECT * FROM chain_edges WHERE chain_id = ?').all(id);
  S._settingsShadow.recordRead('getChain', [id], chain, { primaryStart });
  return chain;
}

function listChains() {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const rows = writeLock.getDomainDb('core').prepare('SELECT * FROM chains ORDER BY updated_at DESC').all();
  S._settingsShadow.recordRead('listChains', [], rows, { primaryStart });
  return rows;
}

function updateChain(id, { name, description, nodes, edges }) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  writeLock.getDomainDb('core').prepare('UPDATE chains SET name=?, description=?, updated_at=datetime("now") WHERE id=?')
    .run(name, description || '', id);

  let mirroredNodes = nodes;
  let mirroredEdges = edges;
  if (nodes) {
    mirroredNodes = [];
    writeLock.getDomainDb('core').prepare('DELETE FROM chain_nodes WHERE chain_id = ?').run(id);
    const insertNode = writeLock.getDomainDb('core').prepare(
      'INSERT INTO chain_nodes (chain_id, prompt_id, node_type, position_x, position_y, config, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    for (const n of nodes) {
      const result = insertNode.run(id, n.prompt_id || null, n.node_type || 'prompt', n.position_x || 0, n.position_y || 0, JSON.stringify(n.config || {}), n.sort_order || 0);
      mirroredNodes.push({ ...n, id: result.lastInsertRowid });
    }
  }

  if (edges) {
    mirroredEdges = [];
    writeLock.getDomainDb('core').prepare('DELETE FROM chain_edges WHERE chain_id = ?').run(id);
    const insertEdge = writeLock.getDomainDb('core').prepare(
      'INSERT INTO chain_edges (chain_id, from_node_id, to_node_id, condition, label) VALUES (?, ?, ?, ?, ?)'
    );
    for (const e of edges) {
      const result = insertEdge.run(id, e.from_node_id, e.to_node_id, e.condition || '', e.label || '');
      mirroredEdges.push({ ...e, id: result.lastInsertRowid });
    }
  }
  S._settingsShadow.recordWrite('updateChain', [id, { name, description, nodes: mirroredNodes, edges: mirroredEdges }], { primaryStart });
}

function deleteChain(id) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  writeLock.getDomainDb('core').prepare('DELETE FROM chains WHERE id = ?').run(id);
  S._settingsShadow.recordWrite('deleteChain', [id], { primaryStart });
} // key -> { at, rows }
function _invalidatePermRulesCache() { S._permRulesCache.clear(); }
function listPermRules({ project, listType } = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const cacheKey = `${project || ''}\0${listType || ''}`;
  if (S._PERM_RULES_CACHE_MS > 0) {
    const hit = S._permRulesCache.get(cacheKey);
    if (hit && (Date.now() - hit.at) < S._PERM_RULES_CACHE_MS) {
      // Preserve shadow read-parity exactly as the uncached path recorded it.
      S._settingsShadow.recordRead('listPermRules', [{ project, listType }], hit.rows, { primaryStart });
      return hit.rows;
    }
  }
  let sql = 'SELECT * FROM perm_rules WHERE 1=1';
  const params = [];
  if (project) { sql += ' AND project = ?'; params.push(project); }
  if (listType) { sql += ' AND list_type = ?'; params.push(listType); }
  sql += ' ORDER BY project, rule';
  const rows = writeLock.getDomainDb('core').prepare(sql).all(...params);
  if (S._PERM_RULES_CACHE_MS > 0) S._permRulesCache.set(cacheKey, { at: Date.now(), rows });
  S._settingsShadow.recordRead('listPermRules', [{ project, listType }], rows, { primaryStart });
  return rows;
}

function addPermRule({ rule, listType, scope, project, exceptions }) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  writeLock.getDomainDb('core').prepare(
    `INSERT OR IGNORE INTO perm_rules (rule, list_type, scope, project, exceptions)
     VALUES (?, ?, ?, ?, ?)`
  ).run(rule, listType || 'allow', scope || 'global', project || '__global__',
    Array.isArray(exceptions) && exceptions.length ? JSON.stringify(exceptions) : null);
  _invalidatePermRulesCache();
  S._settingsShadow.recordWrite('addPermRule', [{ rule, listType, scope, project, exceptions }], { primaryStart });
}

function removePermRule({ rule, listType, project }) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  writeLock.getDomainDb('core').prepare(
    'DELETE FROM perm_rules WHERE rule = ? AND list_type = ? AND project = ?'
  ).run(rule, listType || 'allow', project || '__global__');
  _invalidatePermRulesCache();
  S._settingsShadow.recordWrite('removePermRule', [{ rule, listType, project }], { primaryStart });
}

// Replace the exceptions array on one rule row. `exceptions` is a validated
// array (the API layer validates shape/limits) or [] to clear. Returns the
// number of rows updated (0 = rule not found).
function setPermRuleExceptions({ rule, listType, project, exceptions }) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const json = Array.isArray(exceptions) && exceptions.length ? JSON.stringify(exceptions) : null;
  const res = writeLock.getDomainDb('core').prepare(
    'UPDATE perm_rules SET exceptions = ? WHERE rule = ? AND list_type = ? AND project = ?'
  ).run(json, rule, listType || 'deny', project || '__global__');
  _invalidatePermRulesCache();
  S._settingsShadow.recordWrite('setPermRuleExceptions', [{ rule, listType, project, exceptions }], { primaryStart });
  return res.changes;
}

// --- Legacy Permission Rules (old table, kept for backwards compat) ---
function listPermissionRules() {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const rows = writeLock.getDomainDb('core').prepare('SELECT * FROM permission_rules ORDER BY tool_name, pattern').all();
  S._settingsShadow.recordRead('listPermissionRules', [], rows, { primaryStart });
  return rows;
}

function upsertPermissionRule({ tool_name, pattern, action, project_path }) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  writeLock.getDomainDb('core').prepare(
    `INSERT INTO permission_rules (tool_name, pattern, action, project_path)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(tool_name, pattern, project_path) DO UPDATE SET action = excluded.action`
  ).run(tool_name, pattern || '*', action || 'ask', project_path || '*');
  S._settingsShadow.recordWrite('upsertPermissionRule', [{ tool_name, pattern, action, project_path }], { primaryStart });
}

function deletePermissionRule(id) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  writeLock.getDomainDb('core').prepare('DELETE FROM permission_rules WHERE id = ?').run(id);
  S._settingsShadow.recordWrite('deletePermissionRule', [id], { primaryStart });
}

function listPermissionLog({ session_id, tool_name, limit } = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  if (tool_name) return [];
  let sql = 'SELECT * FROM permission_log WHERE 1=1';
  const params = [];
  if (session_id) { sql += ' AND session_id = ?'; params.push(session_id); }
  sql += ' ORDER BY timestamp DESC';
  if (limit) { sql += ' LIMIT ?'; params.push(limit); }
  const rows = writeLock.getDomainDb('telemetry').prepare(sql).all(...params);
  S._settingsShadow.recordRead('listPermissionLog', [{ session_id, tool_name, limit }], rows, { primaryStart });
  return rows;
}
function _permissionLogShape(handle) {
  let shape = S._permissionLogShapeByHandle.get(handle);
  if (shape) return shape;
  const columns = runtimeKernel._columnsOnHandle(handle, 'permission_log');
  shape = {
    legacyToolName: columns.has('tool_name'),
    legacyDetails: columns.has('details'),
  };
  S._permissionLogShapeByHandle.set(handle, shape);
  return shape;
}

function addPermissionLog({ session_id, action_taken }) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const telemetry = writeLock.getDomainDb('telemetry');
  const shape = _permissionLogShape(telemetry);
  const columns = ['session_id', 'action_taken'];
  const values = [session_id || '', action_taken || ''];
  if (shape.legacyToolName) { columns.push('tool_name'); values.push(''); }
  if (shape.legacyDetails) { columns.push('details'); values.push(''); }
  const placeholders = columns.map(() => '?').join(', ');
  const result = telemetry.prepare(`
    INSERT OR IGNORE INTO permission_log (${columns.join(', ')})
    SELECT ${placeholders}
     WHERE NOT EXISTS (
       SELECT 1 FROM permission_log
        WHERE COALESCE(session_id, '') = ? AND COALESCE(action_taken, '') = ?
     )
  `).run(...values, session_id || '', action_taken || '');
  S._settingsShadow.recordWrite('addPermissionLog', [{ session_id, action_taken }, result.changes ? result.lastInsertRowid : null], { primaryStart });
}
function getAllSessionTitles() {
  const rows = writeLock.getDomainDb('core').prepare("SELECT id, title, user_renamed FROM ctm_sessions WHERE title IS NOT NULL AND title != ''").all();
  const map = {};
  for (const r of rows) map[r.id] = { title: r.title, userRenamed: !!r.user_renamed };
  return map;
}

// --- Always Ask (uses perm_rules.always_ask column) ---
function setAlwaysAsk(toolName, alwaysAsk) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  if (alwaysAsk) {
    // Set always_ask=1 on all matching rules across all projects
    const updated = writeLock.getDomainDb('core').prepare(
      `UPDATE perm_rules SET always_ask = 1 WHERE rule = ?`
    ).run(toolName);
    // If no matching rule exists, insert as global allow with always_ask
    if (updated.changes === 0) {
      writeLock.getDomainDb('core').prepare(
        `INSERT OR IGNORE INTO perm_rules (rule, list_type, scope, project, always_ask)
         VALUES (?, 'allow', 'global', '__global__', 1)`
      ).run(toolName);
    }
  } else {
    writeLock.getDomainDb('core').prepare(
      `UPDATE perm_rules SET always_ask = 0 WHERE rule = ?`
    ).run(toolName);
  }
  _invalidatePermRulesCache();
  S._settingsShadow.recordWrite('setAlwaysAsk', [toolName, alwaysAsk], { primaryStart });
}

// --- Session Conversations ---
function _normalizeConversationTimestamp(value) {
  if (value === null || value === undefined || value === '') return '';
  let ms = 0;
  if (typeof value === 'number') {
    ms = value < 10_000_000_000 ? value * 1000 : value;
  } else {
    const raw = String(value).trim();
    if (!raw) return '';
    if (/^\d+(?:\.\d+)?$/.test(raw)) {
      const n = Number(raw);
      if (Number.isFinite(n)) ms = n < 10_000_000_000 ? n * 1000 : n;
    } else {
      ms = Date.parse(raw);
    }
  }
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try { return new Date(ms).toISOString(); } catch { return ''; }
}

function _lastMessageAtFromMessages(messages) {
  if (!Array.isArray(messages)) return '';
  let newest = 0;
  for (const msg of messages) {
    const iso = _normalizeConversationTimestamp(
      msg?.timestamp ?? msg?.created_at ?? msg?.createdAt ?? msg?.time ?? ''
    );
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > newest) newest = ms;
  }
  return newest > 0 ? new Date(newest).toISOString() : '';
}

function _sessionHasExactTokens(sessionId) {
  if (!sessionId) return false;
  try {
    const row = writeLock.getDomainDb('core').prepare(`
      SELECT tokens_exact
        FROM agent_sessions
       WHERE agent_session_id = ? OR ctm_session_id = ?
       ORDER BY COALESCE(NULLIF(tokens_updated_at, ''), updated_at, created_at) DESC
       LIMIT 1
    `).get(sessionId, sessionId);
    return Number(row?.tokens_exact) === 1;
  } catch {
    return false;
  }
}

function _tokenSummaryFromMessageMetadata(messages, modelId, opts = {}) {
  try {
    return require('../../lib/session-token-usage').exactUsageFromMessages(messages || [], modelId || '', opts);
  } catch {
    return null;
  }
}

function _storedBreakdownFromSummary(summary) {
  return summary && summary.breakdown ? JSON.stringify(summary.breakdown) : null;
}

function commitConversationDelta(delta, options) {
  return S.conversationCommitKernel.commitConversationDelta(syncOutbox.getDb(), delta, options);
}

// Bounded, idempotent backfill for sessions whose order keys were written by an older
// member-rank-primary reindex. Gated on
// CTM_CHRONOLOGICAL_ORDER_KEY; wired into runBootRepairs (db-owner worker only — never main).
function repairConversationOrderKeys(options = {}) {
  return S.conversationCommitKernel.repairConversationOrderKeys(syncOutbox.getDb(), options);
}

function enrollConversationSource(source) {
  return S.conversationSourceRegistry.enrollConversationSource(syncOutbox.getDb(), source);
}

function getConversationSource(sourceId) {
  return S.conversationSourceRegistry.getConversationSource(syncOutbox.getDb(), sourceId);
}

function listConversationSourcesForSession(ctmSessionId) {
  return S.conversationSourceRegistry.listConversationSourcesForSession(syncOutbox.getDb(), ctmSessionId);
}

function listConversationSourceMembers(sourceId) {
  return S.conversationSourceRegistry.listConversationSourceMembers(syncOutbox.getDb(), sourceId);
}

function listConversationSourceManifest(sourceId, generation) {
  return S.conversationSourceRegistry.listConversationSourceManifest(syncOutbox.getDb(), sourceId, generation);
}

/**
 * The ONE resolver's text for a session row — the db-module face of
 * `lib/session-title/policy.js#resolveTitleView`. The local `pickDisplayTitle` copy is deleted; the
 * precedence (stored title when rank > 0 → rename_name → first human message → last_user_content →
 * first_assistant_text → '') and the envelope rule now live only in the policy module.
 *
 * `row` may be any object with some subset of those fields (ctm_sessions, agent_sessions, row
 * metadata, or the merged view produced by getAllSessionsData).
 */
function resolveTitleText(row) {
  return resolveTitleView(row).text;
}

function _listCanonicalSessionConversations(opts = {}) {
  // agent_sessions/ctm_sessions are CORE; the optional message-count aggregate is FIREHOSE.
  // Flag-off / pre-flip both resolve to getDb(), so this is byte-identical.
  return S.queryCanonicalSessionConversations(writeLock.getDomainDb('core'), {
    ...opts,
    firehoseDb: writeLock.getDomainDb('firehose'),
  });
}

function listSessionRowMetadata(opts = {}) {
  return _listCanonicalSessionConversations(opts);
}

function _canonicalConversationCountsFromRegistry(ownerId, sourceId) {
  const owner = S.rowCursorRegistry.get(ownerId);
  const source = S.rowCursorRegistry.get(sourceId);
  let selected = null;
  if (owner && Number(owner.rowCount || 0) > 0) selected = owner;
  else if (source && Number(source.rowCount || 0) > 0) selected = source;
  if (selected) {
    const total = Math.max(0, Number(selected.rowCount || 0));
    const semantic = Math.min(total, Math.max(0, Number(selected.semanticRowCount || 0)));
    const users = Math.min(total, Math.max(0, Number(selected.userPromptCount || 0)));
    return {
      total,
      users,
      assistants: Math.max(0, semantic - users),
      last_message_at: String(selected.rowMaxTimestamp || ''),
    };
  }
  const family = S.rowCursorRegistry.forCtmSession(ownerId)
    .filter((entry) => entry.sourceId !== ownerId && Number(entry.rowCount || 0) > 0);
  if (family.length === 0) return null;
  return family.reduce((counts, entry) => {
    const total = Math.max(0, Number(entry.rowCount || 0));
    const semantic = Math.min(total, Math.max(0, Number(entry.semanticRowCount || 0)));
    const users = Math.min(total, Math.max(0, Number(entry.userPromptCount || 0)));
    counts.total += total;
    counts.users += users;
    counts.assistants += Math.max(0, semantic - users);
    if (String(entry.rowMaxTimestamp || '') > counts.last_message_at) {
      counts.last_message_at = String(entry.rowMaxTimestamp || '');
    }
    return counts;
  }, { total: 0, users: 0, assistants: 0, last_message_at: '' });
}

function _semanticConversationCountsFromMessages(messages) {
  const arr = Array.isArray(messages) ? messages : [];
  return arr.reduce((counts, message) => {
    const role = String(message?.role || '').trim();
    if (role === 'user') counts.users += 1;
    else if (role === 'assistant') counts.assistants += 1;
    return counts;
  }, { users: 0, assistants: 0 });
}
function _warnIfDomainRoutingFault(fnName, err) {
  const message = String(err?.message || '');
  if (!/no such table/i.test(message)) return; // only this class — every other error keeps today's silent behavior
  const key = `${fnName}: ${message}`;
  if (S._domainRoutingFaultsWarned.has(key)) return;
  S._domainRoutingFaultsWarned.add(key);
  console.warn(`[domain-routing] ${fnName} caught "${message}" — this is a routing fault (a query reached a handle that does not own the table), not a normal condition. Degrading gracefully as usual, but this needs fixing.`);
}

function getSessionLastFootprint(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  try {
    const row = writeLock.getDomainDb('core').prepare('SELECT last_footprint_mb FROM ctm_sessions WHERE id = ?').get(id);
    return row && row.last_footprint_mb != null ? Number(row.last_footprint_mb) : null;
  } catch (error) {
    syncOutbox._reportDbError('get-session-last-footprint', error, { sessionId: id });
    return null;
  }
}
function _resetStartupTaskColumnCache() {
  S._startupTaskColumnCache = null;
}

function _startupTaskColumns(d) {
  if (S._startupTaskColumnCache) return S._startupTaskColumnCache;
  try {
    S._startupTaskColumnCache = new Set(d.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name));
  } catch (error) {
    syncOutbox._reportDbError('startup-task-columns', error);
    return new Set();
  }
  return S._startupTaskColumnCache;
}
function _resetAgentSessionColumnCache() {
  S._agentSessionColumnCache = null;
}
exports.createChain = createChain;
exports.getChain = getChain;
exports.listChains = listChains;
exports.updateChain = updateChain;
exports.deleteChain = deleteChain;
exports._invalidatePermRulesCache = _invalidatePermRulesCache;
exports.listPermRules = listPermRules;
exports.addPermRule = addPermRule;
exports.removePermRule = removePermRule;
exports.setPermRuleExceptions = setPermRuleExceptions;
exports.listPermissionRules = listPermissionRules;
exports.upsertPermissionRule = upsertPermissionRule;
exports.deletePermissionRule = deletePermissionRule;
exports.listPermissionLog = listPermissionLog;
exports._permissionLogShape = _permissionLogShape;
exports.addPermissionLog = addPermissionLog;
exports.getAllSessionTitles = getAllSessionTitles;
exports.setAlwaysAsk = setAlwaysAsk;
exports._normalizeConversationTimestamp = _normalizeConversationTimestamp;
exports._lastMessageAtFromMessages = _lastMessageAtFromMessages;
exports._sessionHasExactTokens = _sessionHasExactTokens;
exports._tokenSummaryFromMessageMetadata = _tokenSummaryFromMessageMetadata;
exports._storedBreakdownFromSummary = _storedBreakdownFromSummary;
exports.commitConversationDelta = commitConversationDelta;
exports.repairConversationOrderKeys = repairConversationOrderKeys;
exports.enrollConversationSource = enrollConversationSource;
exports.getConversationSource = getConversationSource;
exports.listConversationSourcesForSession = listConversationSourcesForSession;
exports.listConversationSourceMembers = listConversationSourceMembers;
exports.listConversationSourceManifest = listConversationSourceManifest;
exports.resolveTitleText = resolveTitleText;
exports._listCanonicalSessionConversations = _listCanonicalSessionConversations;
exports.listSessionRowMetadata = listSessionRowMetadata;
exports._canonicalConversationCountsFromRegistry = _canonicalConversationCountsFromRegistry;
exports._semanticConversationCountsFromMessages = _semanticConversationCountsFromMessages;
exports._warnIfDomainRoutingFault = _warnIfDomainRoutingFault;
exports.getSessionLastFootprint = getSessionLastFootprint;
exports._resetStartupTaskColumnCache = _resetStartupTaskColumnCache;
exports._startupTaskColumns = _startupTaskColumns;
exports._resetAgentSessionColumnCache = _resetAgentSessionColumnCache;
