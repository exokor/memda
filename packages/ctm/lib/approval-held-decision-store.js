'use strict';

function createSupersedeHeldApprovalDecision(getDomainDb) {
  return function supersedeHeldApprovalDecision(input = {}) {
    const decisionId = Math.max(0, Number(input.decisionId) || 0);
    const replacementDecisionId = Math.max(0, Number(input.replacementDecisionId) || 0);
    const sessionId = String(input.sessionId || '');
    const permissionContextId = String(input.permissionContextId || '');
    if (!decisionId || !replacementDecisionId || decisionId === replacementDecisionId || !sessionId || !permissionContextId) {
      return { ok: false, code: 'invalid_supersession', changed: 0 };
    }
    const result = getDomainDb('telemetry').prepare(
      `UPDATE approval_decisions SET decision = 'expired'
       WHERE id = ? AND id != ? AND session_id = ? AND permission_context_id = ?
         AND decision = 'escalated' AND COALESCE(memda_request_id, '') = ''
         AND EXISTS (SELECT 1 FROM approval_decisions replacement
           WHERE replacement.id = ? AND replacement.session_id = approval_decisions.session_id
             AND replacement.permission_context_id = approval_decisions.permission_context_id
             AND replacement.action_hash = approval_decisions.action_hash
             AND COALESCE(replacement.memda_request_id, '') = '')`
    ).run(decisionId, replacementDecisionId, sessionId, permissionContextId, replacementDecisionId);
    return { ok: result.changes === 1, code: result.changes === 1 ? 'superseded' : 'stale', changed: result.changes };
  };
}

function createExpireStaleHeldApprovalDecision(getDomainDb, normalizeDigest = value => String(value || '')) {
  return function expireStaleHeldApprovalDecision(input = {}) {
    const decisionId = Math.max(0, Number(input.decisionId) || 0);
    const sessionId = String(input.sessionId || '');
    const permissionContextId = String(input.permissionContextId || '');
    const actionHash = normalizeDigest(input.actionHash);
    if (!decisionId || !sessionId || !permissionContextId || !actionHash) {
      return { ok: false, code: 'invalid_expiration', changed: 0 };
    }
    const result = getDomainDb('telemetry').prepare(
      `UPDATE approval_decisions SET decision = 'expired'
       WHERE id = ? AND session_id = ? AND permission_context_id = ? AND action_hash = ?
         AND decision = 'escalated' AND COALESCE(memda_request_id, '') = ''`
    ).run(decisionId, sessionId, permissionContextId, actionHash);
    return { ok: result.changes === 1, code: result.changes === 1 ? 'expired' : 'stale', changed: result.changes };
  };
}

function createApplyActiveApprovalMutation({ activeContexts, remember, forget }) {
  return function applyActiveApprovalMutation(action, args = [], value) {
    if (action === 'addApprovalDecision') return void remember(value, args[0] || {});
    if (action === 'resolveApprovalDecision') return void forget(args[0]);
    if (action === 'supersedeHeldApprovalDecision') {
      if (value?.ok) forget(args[0]?.decisionId);
      return;
    }
    if (action === 'expireStaleHeldApprovalDecision' && value?.ok) return void forget(args[0]?.decisionId);
    if (action === 'commitMemdaPermissionResolution') return void forget(args[0]?.requestId);
    if (action !== 'expireOpenMemdaPermissions' || !value?.ok) return;
    for (const row of (Array.isArray(value.rows) ? value.rows : [])) forget(row.id);
  };
}

module.exports = { createApplyActiveApprovalMutation, createExpireStaleHeldApprovalDecision, createSupersedeHeldApprovalDecision };
