'use strict';
const S = require('../state');
const functions1 = require('./01-functions');



function getConversationSourceDebtBacklog(db) {
  functions1.ensureConversationKernelTables(db);
  const row = db.prepare(`
    SELECT COUNT(*) AS count,
           COALESCE(MIN(d.first_observed_at_ms), 0) AS oldestFirstObservedMs,
           COALESCE(SUM(MAX(COALESCE(m.observed_size, 0) - COALESCE(m.byte_cursor, 0), 0)), 0) AS lagBytes
      FROM conversation_source_debt d
      JOIN conversation_sources s ON s.source_id=d.source_id
      LEFT JOIN conversation_source_members m
        ON m.source_id=d.source_id AND m.member_id=d.member_id
     WHERE d.quarantined=0 AND s.state != 'paused'
  `).get() || {};
  return {
    count: Math.max(0, Number(row.count || 0)),
    oldestFirstObservedMs: Math.max(0, Number(row.oldestFirstObservedMs || 0)),
    lagBytes: Math.max(0, Number(row.lagBytes || 0)),
  };
}

// Record that a drain pass DEFERRED this source instead of importing/continuing it.
// Deliberately separate from markConversationSourceDebt — that function is also the write path
// `observeConversationSourceMember` uses on every fresh observation, and the deferral
// telemetry must survive observation traffic (only the `reason` field is observation-owned and gets
// overwritten). `reason` itself is intentionally left untouched here; callers that also want the
// row's `reason` set to a `deferred-*` value must call markConversationSourceDebt separately (as
// _drainConversationSourceDebt's defer branch does).
function recordConversationSourceDeferral(db, sourceId, reason) {
  functions1.ensureConversationKernelTables(db);
  const id = String(sourceId || '').trim();
  if (!id) return 0;
  const token = functions1.assertDebtReason(reason);
  return db.prepare(`
    UPDATE conversation_source_debt
       SET defer_count = defer_count + 1, last_defer_reason = ?
     WHERE source_id = ?
  `).run(token, id).changes || 0;
}

function clearConversationSourceDebt(db, sourceId, { notAfterMs } = {}) { // notAfterMs: a drain's claim; a row re-marked since survives
  functions1.ensureConversationKernelTables(db);
  const cap = notAfterMs != null && Number.isFinite(Number(notAfterMs)) ? [Number(notAfterMs)] : [];
  return db.prepare(`DELETE FROM conversation_source_debt WHERE source_id=?${cap.length ? ' AND updated_at_ms <= ?' : ''}`).run(String(sourceId || ''), ...cap).changes || 0;
}

// Stop re-importing a source whose debt cannot converge (e.g. a memda checkpoint that still
// fails _checkpointValid after CTM_MEMDA_CHECKPOINT_MAX_ATTEMPTS clean-rebuild attempts). The row
// is kept (for operator visibility / diagnostics) but excluded from listConversationSourceDebt
// selection above, so the drain stops claiming it. Mirrors the conversation_reindex_debt
// quarantine pattern — additive, non-destructive, operator-clearable via UPDATE.
function quarantineConversationSourceDebt(db, sourceId, reason) {
  functions1.ensureConversationKernelTables(db);
  const id = String(sourceId || '').trim();
  if (!id) return 0;
  return db.prepare(`
    UPDATE conversation_source_debt
       SET quarantined = 1, last_error = ?, updated_at_ms = ?
     WHERE source_id = ?
  `).run(String(reason || 'quarantined').slice(0, 500), Date.now(), id).changes || 0;
}

function failConversationSourceDebt(db, sourceId, error, options = {}) {
  functions1.ensureConversationKernelTables(db);
  const delayMs = Math.max(1000, Number(options.delayMs || 5000));
  const now = Math.max(1, Number(options.nowMs || Date.now()) || Date.now());
  const fault = functions1.classifyPermanentFault(error);
  const message = `${fault ? `${fault}: ` : ''}${String(error?.message || error || '')}`.slice(0, 500);
  const id = String(sourceId || '');
  const transaction = db.transaction(() => {
    const changed = db.prepare(`
      UPDATE conversation_source_debt
         SET attempts=attempts+1, not_before_ms=?, updated_at_ms=?, last_error=?
       WHERE source_id=?
    `).run(now + delayMs, now, message, id).changes || 0;
    if (!changed) return 0;
    const row = db.prepare('SELECT attempts FROM conversation_source_debt WHERE source_id=?').get(id);
    if (fault || Number(row?.attempts || 0) >= S.DEBT_ATTEMPT_CEILING) {
      db.prepare(`UPDATE conversation_source_debt
        SET quarantined=1, updated_at_ms=? WHERE source_id=?`).run(now, id);
    }
    return changed;
  });
  return typeof transaction.immediate === 'function' ? transaction.immediate() : transaction();
}

function redriveConversationSourceDebt(db, sourceId) {
  functions1.ensureConversationKernelTables(db);
  return db.prepare(`UPDATE conversation_source_debt
    SET quarantined=0, attempts=0, not_before_ms=0, last_error='', updated_at_ms=?
    WHERE source_id=?`).run(Date.now(), String(sourceId || '')).changes || 0;
}

function repairLegacyConversationDeltaDebt(db) {
  functions1.ensureConversationKernelTables(db);
  const now = Date.now();
  return db.prepare(`
    UPDATE conversation_source_debt
       SET quarantined=0,
           attempts=0,
           reason='repair-conversation-delta-ordinal',
           not_before_ms=0,
           updated_at_ms=?,
           last_error=''
     WHERE reason != 'repair-conversation-delta-ordinal'
       AND last_error LIKE '%sourceEventKey must be non-empty and unique in a delta%'
  `).run(now).changes || 0;
}

function listConversationSourceMembersForAudit(db, options = {}) {
  functions1.ensureConversationKernelTables(db);
  let cursor = ['', '', ''];
  try {
    const parsed = JSON.parse(String(options.cursor || ''));
    if (Array.isArray(parsed) && parsed.length === 3) cursor = parsed.map((value) => String(value || ''));
  } catch {
    cursor[0] = String(options.cursor || '');
  }
  const limit = Math.max(1, Math.min(1000, Number(options.limit || 100)));
  return db.prepare(`
    SELECT m.source_id AS sourceId, m.member_id AS memberId, m.locator,
           m.locator_hash AS locatorHash, m.member_role AS role,
           m.byte_cursor AS byteCursor, m.observed_size AS observedSize,
           m.observed_mtime_ms AS observedMtimeMs, s.provider,
           s.canonical_session_id AS canonicalSessionId
      FROM conversation_source_members m INDEXED BY idx_conversation_source_members_audit
      JOIN conversation_sources s ON s.source_id=m.source_id
     WHERE (m.locator_hash, m.source_id, m.member_id) > (?, ?, ?)
       AND m.locator != '' AND s.state != 'paused'
     ORDER BY m.locator_hash, m.source_id, m.member_id
     LIMIT ?
  `).all(cursor[0], cursor[1], cursor[2], limit).map((row) => ({
    ...row,
    auditCursor: JSON.stringify([row.locatorHash, row.sourceId, row.memberId]),
  }));
}

function getConversationImportAuditState(db, auditKey = 'source-members') {
  functions1.ensureConversationKernelTables(db);
  return db.prepare(`SELECT audit_key AS auditKey, cursor,
    cycle_started_at_ms AS cycleStartedAtMs, completed_at_ms AS completedAtMs,
    files_statted AS filesStatted, last_duration_ms AS lastDurationMs,
    updated_at_ms AS updatedAtMs
    FROM conversation_import_audit_state WHERE audit_key=?`).get(String(auditKey));
}

function saveConversationImportAuditState(db, state = {}) {
  functions1.ensureConversationKernelTables(db);
  const key = String(state.auditKey || 'source-members');
  db.prepare(`
    INSERT INTO conversation_import_audit_state
      (audit_key, cursor, cycle_started_at_ms, completed_at_ms, files_statted,
       last_duration_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(audit_key) DO UPDATE SET
      cursor=excluded.cursor,
      cycle_started_at_ms=excluded.cycle_started_at_ms,
      completed_at_ms=excluded.completed_at_ms,
      files_statted=excluded.files_statted,
      last_duration_ms=excluded.last_duration_ms,
      updated_at_ms=excluded.updated_at_ms
  `).run(
    key,
    String(state.cursor || ''),
    Math.max(0, Number(state.cycleStartedAtMs || 0)),
    Math.max(0, Number(state.completedAtMs || 0)),
    Math.max(0, Number(state.filesStatted || 0)),
    Math.max(0, Number(state.lastDurationMs || 0)),
    Math.max(0, Number(state.updatedAtMs || Date.now())),
  );
  return getConversationImportAuditState(db, key);
}
exports.getConversationSourceDebtBacklog = getConversationSourceDebtBacklog;
exports.recordConversationSourceDeferral = recordConversationSourceDeferral;
exports.clearConversationSourceDebt = clearConversationSourceDebt;
exports.quarantineConversationSourceDebt = quarantineConversationSourceDebt;
exports.failConversationSourceDebt = failConversationSourceDebt;
exports.redriveConversationSourceDebt = redriveConversationSourceDebt;
exports.repairLegacyConversationDeltaDebt = repairLegacyConversationDeltaDebt;
exports.listConversationSourceMembersForAudit = listConversationSourceMembersForAudit;
exports.getConversationImportAuditState = getConversationImportAuditState;
exports.saveConversationImportAuditState = saveConversationImportAuditState;
