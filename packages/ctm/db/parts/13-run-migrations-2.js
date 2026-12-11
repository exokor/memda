const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const migrateTo = require('./05-migrate-to');
const listConversation = require('./11-list-conversation');
const prunMigrations = require('./12-run-migrations');



// Wrapper — bypass + invalidate the _tableExists memo across the whole migration pass.
// _ensureWorkerSessionsTable() runs here, NOT inside _runMigrationsInner, because that inner
// function is frozen (lint/file-size.config.json) and must never grow by even one line.
function runMigrations() {
  syncOutbox._enterSchemaMutation();
  try {
    prunMigrations._runMigrationsInner();
    migrateTo._ensureWorkerSessionsTable();
    migrateTo._ensureTerminalDraftLifecycleColumns();
    require('../../lib/migrations/terminal-draft-delivery-ledger-schema').ensureTerminalDraftDeliveryLedgerSchema(writeLock.ensureTableSchema);
    S.usageAccountingStore.ensureUsageSchema();
  } finally { syncOutbox._exitSchemaMutation(); }
}
function _agentSessionColumns(d) {
  if (S._agentSessionColumnCache) return S._agentSessionColumnCache;
  try {
    S._agentSessionColumnCache = new Set(d.prepare('PRAGMA table_info(agent_sessions)').all().map(c => c.name));
  } catch (error) {
    syncOutbox._reportDbError('agent-session-columns', error);
    return new Set();
  }
  return S._agentSessionColumnCache;
}

function _updateCodingSessionModelOnHandle(d, sessionId, modelProvider, modelId, agentSessionId = '', provenance = {}) {
  const id = String(sessionId || '').trim();
  const model = String(modelId || '').trim();
  if (!id || !model) return 0;
  const provider = String(modelProvider || '').trim();
  const agentId = String(agentSessionId || '').trim();
  const {
    selected = '', source = '', observedAtMs = 0, lastTurn = '',
  } = (provenance && typeof provenance === 'object') ? provenance : {};
  let changed = 0;
  const txn = d.transaction(() => {
    const stCols = listConversation._startupTaskColumns(d);
    if (stCols.has('model_id')) {
      const sets = ['model_id = ?'];
      const vals = [model];
      if (provider && stCols.has('model_provider')) {
        sets.push('model_provider = ?');
        vals.push(provider);
      }
      if (stCols.has('updated_at')) sets.push("updated_at = datetime('now')");
      changed += d.prepare(`UPDATE startup_tasks SET ${sets.join(', ')} WHERE ctm_session_id = ?`)
        .run(...vals, id).changes || 0;
    }
    if (!agentId) return; // No agent id -> never touch agent_sessions rows
    const agentCols = _agentSessionColumns(d);
    const agentSets = ['model = ?', "updated_at = datetime('now')"];
    const agentVals = [model];
    if (agentCols.has('model_selected')) { agentSets.push('model_selected = ?'); agentVals.push(String(selected || '')); }
    if (agentCols.has('model_source')) { agentSets.push('model_source = ?'); agentVals.push(String(source || '')); }
    if (agentCols.has('model_observed_at')) { agentSets.push('model_observed_at = ?'); agentVals.push(Number(observedAtMs) || 0); }
    if (agentCols.has('model_last_turn')) { agentSets.push('model_last_turn = ?'); agentVals.push(String(lastTurn || '')); }
    agentVals.push(id, agentId);
    const rank = { 'codex:state-db': 2, 'codex:turn-context': 2, 'codex:link': 1, 'db:restore': 0 }[source]; // A lower-ranked Codex source never overwrites a higher one
    const guard = rank !== undefined && agentCols.has('model_source') ? " AND NOT (CASE model_source WHEN 'codex:state-db' THEN 2 WHEN 'codex:turn-context' THEN 2 WHEN 'codex:link' THEN 1 ELSE 0 END > ?)" : '';
    if (guard) agentVals.push(rank);
    changed += d.prepare(`UPDATE agent_sessions SET ${agentSets.join(', ')} WHERE ctm_session_id = ? AND agent_session_id = ?${guard}`)
      .run(...agentVals).changes || 0;
  });
  txn();
  return changed;
}

// --- Templates ---
function createTemplate({ name, description, content, content_html, variables, category }) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const result = writeLock.getDomainDb('core').prepare(
    'INSERT INTO templates (name, description, content, content_html, variables, category) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(name, description || '', content || '', content_html || '', JSON.stringify(variables || []), category || 'general');
  const newId = result.lastInsertRowid;
  S._settingsShadow.recordWrite('createTemplate', [{ name, description, content, content_html, variables, category }, newId], { primaryStart });
  return newId;
}

function listTemplates() {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const rows = writeLock.getDomainDb('core').prepare('SELECT * FROM templates ORDER BY category, name').all();
  S._settingsShadow.recordRead('listTemplates', [], rows, { primaryStart });
  return rows;
}

function getTemplate(id) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const row = writeLock.getDomainDb('core').prepare('SELECT * FROM templates WHERE id = ?').get(id);
  S._settingsShadow.recordRead('getTemplate', [id], row, { primaryStart });
  return row;
}

function deleteTemplate(id) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  writeLock.getDomainDb('core').prepare('DELETE FROM templates WHERE id = ?').run(id);
  S._settingsShadow.recordWrite('deleteTemplate', [id], { primaryStart });
}

// --- Prompt Usage ---
function trackPromptUsage({ prompt_id, session_id, result, effectiveness_score }) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  // prompt_usage is core (FK -> prompts, see db-domains.js) — route to core.
  writeLock.getDomainDb('core').prepare(
    'INSERT INTO prompt_usage (prompt_id, session_id, result, effectiveness_score) VALUES (?, ?, ?, ?)'
  ).run(prompt_id, session_id || '', result || '', effectiveness_score || null);
  S._settingsShadow.recordWrite('trackPromptUsage', [{ prompt_id, session_id, result, effectiveness_score }], { primaryStart });
}
exports.runMigrations = runMigrations;
exports._agentSessionColumns = _agentSessionColumns;
exports._updateCodingSessionModelOnHandle = _updateCodingSessionModelOnHandle;
exports.createTemplate = createTemplate;
exports.listTemplates = listTemplates;
exports.getTemplate = getTemplate;
exports.deleteTemplate = deleteTemplate;
exports.trackPromptUsage = trackPromptUsage;
