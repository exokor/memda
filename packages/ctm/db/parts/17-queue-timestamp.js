const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const recordSync = require('./14-record-sync');
// The perm_rules cache invalidator lives in the 11-list-conversation
// part; both parts share the same S state, and a db part reaches a sibling part's
// function through require, exactly as recordSync above is reached.
const listConversation = require('./11-list-conversation');



// --- Prompt Queues CRUD ---

function queueTimestampMs(value) {
  if (!value) return 0;
  const raw = String(value).trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? raw.replace(' ', 'T') + 'Z'
    : raw;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function rowToPromptQueue(row) {
  let items = [];
  try {
    items = JSON.parse(row.items || '[]');
  } catch {
    items = [];
  }
  return {
    sessionId: row.ctm_session_id,
    mode: row.mode,
    status: row.status,
    currentIndex: row.current_index,
    items,
    idleTimeoutMs: row.idle_timeout_ms,
    createdAt: queueTimestampMs(row.created_at),
    updatedAt: queueTimestampMs(row.updated_at),
  };
}

function saveQueue(sessionId, { mode, status, currentIndex, items, idleTimeoutMs }) {
  writeLock.getDomainDb('core').prepare(
    `INSERT INTO prompt_queues (ctm_session_id, mode, status, current_index, idle_timeout_ms, items, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(ctm_session_id) DO UPDATE SET
       mode = excluded.mode, status = excluded.status, current_index = excluded.current_index,
       idle_timeout_ms = excluded.idle_timeout_ms, items = excluded.items, updated_at = excluded.updated_at`
  ).run(sessionId, mode, status, currentIndex, idleTimeoutMs, JSON.stringify(items));
  recordSync.flushWal();
}

function loadQueue(sessionId) {
  const row = writeLock.getDomainDb('core').prepare('SELECT * FROM prompt_queues WHERE ctm_session_id = ?').get(sessionId);
  if (!row) return null;
  return rowToPromptQueue(row);
}

function loadAllQueues() {
  const rows = writeLock.getDomainDb('core').prepare('SELECT * FROM prompt_queues WHERE status != ?').all('done');
  return rows.map(rowToPromptQueue);
}

function loadRecoverableDeferredQueues() {
  // A completed queue is normally immutable. The only exception is the old
  // history-deferral path that finalized its queue item before opening a turn.
  // Select from durable provenance + missing turn identity; never from prompt
  // text, command shape, provider output, or a known incident/session id.
  const rows = writeLock.getDomainDb('core').prepare(`
    SELECT q.*,
           json_group_array(json_extract(item.value, '$.id')) AS recoverable_item_ids
      FROM prompt_queues AS q
      JOIN json_each(CASE WHEN json_valid(q.items) THEN q.items ELSE '[]' END) AS item
     WHERE q.status = 'done'
       AND q.items LIKE '%history_deferred%'
       AND json_extract(item.value, '$.status') = 'sent'
       AND json_extract(item.value, '$.metadata.origin') = 'history_deferred'
       AND COALESCE(json_extract(item.value, '$.id'), '') != ''
       AND NOT EXISTS (
         SELECT 1
           FROM ctm_runtime_turns AS turn
          WHERE turn.ctm_session_id = q.ctm_session_id
            AND turn.turn_id = json_extract(item.value, '$.id')
       )
     GROUP BY q.ctm_session_id
     ORDER BY q.updated_at ASC, q.ctm_session_id ASC
  `).all();
  return rows.map((row) => {
    let recoverableItemIds = [];
    try { recoverableItemIds = JSON.parse(row.recoverable_item_ids || '[]'); }
    catch { recoverableItemIds = []; }
    return { ...rowToPromptQueue(row), recoverableItemIds };
  });
}

function deleteQueueDb(sessionId) {
  writeLock.getDomainDb('core').prepare('DELETE FROM prompt_queues WHERE ctm_session_id = ?').run(sessionId);
}

// --- Auto Approvals ---
function listAutoApprovals() {
  return writeLock.getDomainDb('core').prepare('SELECT * FROM auto_approvals ORDER BY category, label').all();
}

function upsertAutoApproval({ pattern, response, label, category, enabled, occurrences }) {
  // RETURNING id so the storage shadow can forward this row's id to Postgres
  // (keeps ids aligned across engines for later id-based toggle/delete).
  const row = writeLock.getDomainDb('core').prepare(
    `INSERT INTO auto_approvals (pattern, response, label, category, enabled, occurrences)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(pattern) DO UPDATE SET
       response = excluded.response,
       label = excluded.label,
       category = excluded.category,
       enabled = CASE WHEN excluded.enabled IS NOT NULL THEN excluded.enabled ELSE auto_approvals.enabled END,
       occurrences = CASE WHEN excluded.occurrences > 0 THEN excluded.occurrences ELSE auto_approvals.occurrences END
     RETURNING id`
  ).get(pattern, response || 'yes', label || '', category || '', enabled ?? 1, occurrences || 0);
  return row ? row.id : null;
}

function toggleAutoApproval(id, enabled) {
  writeLock.getDomainDb('core').prepare('UPDATE auto_approvals SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
}

function deleteAutoApproval(id) {
  writeLock.getDomainDb('core').prepare('DELETE FROM auto_approvals WHERE id = ?').run(id);
}

function getEnabledAutoApprovals() {
  return writeLock.getDomainDb('core').prepare('SELECT * FROM auto_approvals WHERE enabled = 1').all();
} // { at, rows } | null
function _invalidateApprovalRulesListCache() { S._approvalRulesListCache = null; }

// Explicit, idempotent retirement utility for an auto-learned approval rule. Callers must
// provide the exact content selector: executable CTM code intentionally carries no built-in
// network destination. Content-keyed (not id-keyed), because imported databases can assign
// different row ids. Kill switch: CTM_APPROVAL_RULE_RETIREMENT=0.
//
// approval_rules: DISABLE + annotate, never DELETE — times_matched is an audit trail;
// a future census must still be able to find
// this row and read its history.
// perm_rules: DELETE — this table has no enabled/disabled flag (see the DDL above:
// perm_rules is a flat allow/deny list with no soft-disable column), so removing the stale
// allow row is the only way to stop it from being read-time-visible again. approval_rules
// (row-per-rule, has `enabled`) and perm_rules (flat allow/deny list, no such column) are
// two independent surfaces that can both carry this permission, so retirement must update both.
function retirePoisonedApprovalRules(options = {}) {
  if (process.env.CTM_APPROVAL_RULE_RETIREMENT === '0') return { ok: false, skipped: true, reason: 'disabled' };
  if (!options.commandSignature || !options.permRule) {
    return { ok: false, skipped: true, reason: 'selector_required' };
  }
  const commandSignature = String(options.commandSignature);
  const autoLearnedSource = String(options.autoLearnedSource || 'approve_all');
  const permRule = String(options.permRule);
  const note = String(options.note || ' [retired: explicit operator-selected approval rule]');
  const d = writeLock.getDomainDb('core');
  const result = { approvalRulesDisabled: 0, permRulesDeleted: 0 };
  const txn = d.transaction(() => {
    if (writeLock._tableExists('approval_rules') && writeLock._tableHasColumn('approval_rules', 'command_signature')
      && writeLock._tableHasColumn('approval_rules', 'auto_learned_source')) {
      result.approvalRulesDisabled += d.prepare(`
        UPDATE approval_rules
        SET enabled = 0, description = description || ?, updated_at = datetime('now')
        WHERE command_signature = ? AND auto_learned_source = ? AND enabled = 1
      `).run(note, commandSignature, autoLearnedSource).changes || 0;
    }
    if (writeLock._tableExists('perm_rules') && writeLock._tableHasColumn('perm_rules', 'list_type')) {
      result.permRulesDeleted = d.prepare(
        "DELETE FROM perm_rules WHERE rule = ? AND list_type = 'allow'"
      ).run(permRule).changes || 0;
    }
  });
  txn();
  if (result.approvalRulesDisabled > 0 || result.permRulesDeleted > 0) {
    _invalidateApprovalRulesListCache?.();
    // A deleted perm_rules row must not stay visible from the perm-rules cache.
    if (result.permRulesDeleted > 0) listConversation._invalidatePermRulesCache?.();
    console.log(`[approval-rule-retirement] retired targeted network rule (approval_rules disabled=${result.approvalRulesDisabled}, perm_rules deleted=${result.permRulesDeleted})`);
  }
  return { ok: true, retired: result };
}
function listApprovalRules() {
  if (S._APPROVAL_RULES_CACHE_MS > 0 && S._approvalRulesListCache
      && (Date.now() - S._approvalRulesListCache.at) < S._APPROVAL_RULES_CACHE_MS) {
    return S._approvalRulesListCache.rows;
  }
  const rows = writeLock.getDomainDb('core').prepare('SELECT * FROM approval_rules ORDER BY times_matched DESC, label').all();
  if (S._APPROVAL_RULES_CACHE_MS > 0) S._approvalRulesListCache = { at: Date.now(), rows };
  return rows;
}

function upsertApprovalRule({ pattern, label, description, category, riskLevel, enabled, commandSignature, autoLearnedSource }) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  // RETURNING id yields the surviving row id on both INSERT and ON CONFLICT DO
  // UPDATE, so the Postgres shadow can be forced to the SAME id (approval_rules
  // has an autoincrement surrogate PK but upserts on the natural key `pattern`,
  // which is exactly the id-drift trap the forwarding bridge exists to close).
  const row = writeLock.getDomainDb('core').prepare(
    `INSERT INTO approval_rules (pattern, label, description, category, risk_level, enabled, command_signature, auto_learned_source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(pattern) DO UPDATE SET
       label = excluded.label,
       description = CASE WHEN excluded.description != '' THEN excluded.description ELSE approval_rules.description END,
       category = CASE WHEN excluded.category != '' THEN excluded.category ELSE approval_rules.category END,
       risk_level = excluded.risk_level,
       command_signature = CASE WHEN excluded.command_signature != '' THEN excluded.command_signature ELSE approval_rules.command_signature END,
       auto_learned_source = CASE WHEN excluded.auto_learned_source != '' THEN excluded.auto_learned_source ELSE approval_rules.auto_learned_source END,
       times_matched = approval_rules.times_matched + 1,
       updated_at = datetime('now')
     RETURNING id`
  ).get(pattern, label || '', description || '', category || '', riskLevel || 'low', enabled ? 1 : 0, commandSignature || '', autoLearnedSource || '');
  const id = row ? row.id : null;
  _invalidateApprovalRulesListCache();
  S._settingsShadow.recordWrite('upsertApprovalRule',
    [{ pattern, label, description, category, riskLevel, enabled, commandSignature, autoLearnedSource }, id],
    { primaryStart });
  return id;
}

function findApprovalRuleBySignature(signature) {
  if (!signature) return null;
  return writeLock.getDomainDb('core').prepare(
    "SELECT * FROM approval_rules WHERE command_signature = ? AND enabled = 1"
  ).get(signature) || null;
}

function toggleApprovalRule(id, enabled) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  writeLock.getDomainDb('core').prepare("UPDATE approval_rules SET enabled = ?, updated_at = datetime('now') WHERE id = ?").run(enabled ? 1 : 0, id);
  _invalidateApprovalRulesListCache();
  S._settingsShadow.recordWrite('toggleApprovalRule', [id, enabled ? 1 : 0], { primaryStart });
}

function deleteApprovalRule(id) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  writeLock.getDomainDb('core').prepare('DELETE FROM approval_rules WHERE id = ?').run(id);
  _invalidateApprovalRulesListCache();
  S._settingsShadow.recordWrite('deleteApprovalRule', [id], { primaryStart });
}
exports.queueTimestampMs = queueTimestampMs;
exports.rowToPromptQueue = rowToPromptQueue;
exports.saveQueue = saveQueue;
exports.loadQueue = loadQueue;
exports.loadAllQueues = loadAllQueues;
exports.loadRecoverableDeferredQueues = loadRecoverableDeferredQueues;
exports.deleteQueueDb = deleteQueueDb;
exports.listAutoApprovals = listAutoApprovals;
exports.upsertAutoApproval = upsertAutoApproval;
exports.toggleAutoApproval = toggleAutoApproval;
exports.deleteAutoApproval = deleteAutoApproval;
exports.getEnabledAutoApprovals = getEnabledAutoApprovals;
exports._invalidateApprovalRulesListCache = _invalidateApprovalRulesListCache;
exports.retirePoisonedApprovalRules = retirePoisonedApprovalRules;
exports.listApprovalRules = listApprovalRules;
exports.upsertApprovalRule = upsertApprovalRule;
exports.findApprovalRuleBySignature = findApprovalRuleBySignature;
exports.toggleApprovalRule = toggleApprovalRule;
exports.deleteApprovalRule = deleteApprovalRule;
