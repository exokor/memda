'use strict';

function createPgApprovalAssessmentHandlers({ approvalDigest }) {
  return {
    async resolveApprovalDecision(pool, [id, decision]) {
      await pool.query(
        `UPDATE ctm.approval_decisions SET decision = $1, decided_by = 'user' WHERE id = $2`,
        [decision, id]);
      return undefined;
    },
    async supersedeHeldApprovalDecision(pool, [input = {}]) {
      const decisionId = Math.max(0, Number(input.decisionId) || 0);
      const replacementDecisionId = Math.max(0, Number(input.replacementDecisionId) || 0);
      const sessionId = String(input.sessionId || '');
      const permissionContextId = String(input.permissionContextId || '');
      if (!decisionId || !replacementDecisionId || decisionId === replacementDecisionId || !sessionId || !permissionContextId) {
        return { ok: false, code: 'invalid_supersession', changed: 0 };
      }
      const { rowCount } = await pool.query(
        `UPDATE ctm.approval_decisions SET decision = 'expired'
         WHERE id = $1 AND id != $2 AND session_id = $3 AND permission_context_id = $4
           AND decision = 'escalated' AND COALESCE(memda_request_id, '') = ''
           AND EXISTS (SELECT 1 FROM ctm.approval_decisions replacement
             WHERE replacement.id = $2 AND replacement.session_id = approval_decisions.session_id
               AND replacement.permission_context_id = approval_decisions.permission_context_id
               AND replacement.action_hash = approval_decisions.action_hash
               AND COALESCE(replacement.memda_request_id, '') = '')`,
        [decisionId, replacementDecisionId, sessionId, permissionContextId]);
      return { ok: rowCount === 1, code: rowCount === 1 ? 'superseded' : 'stale', changed: rowCount };
    },
    async expireStaleHeldApprovalDecision(pool, [input = {}]) {
      const decisionId = Math.max(0, Number(input.decisionId) || 0);
      const sessionId = String(input.sessionId || '');
      const permissionContextId = String(input.permissionContextId || '');
      const actionHash = String(input.actionHash || '');
      if (!decisionId || !sessionId || !permissionContextId || !actionHash) {
        return { ok: false, code: 'invalid_expiration', changed: 0 };
      }
      const { rowCount } = await pool.query(
        `UPDATE ctm.approval_decisions SET decision = 'expired'
         WHERE id = $1 AND session_id = $2 AND permission_context_id = $3 AND action_hash = $4
           AND decision = 'escalated' AND COALESCE(memda_request_id, '') = ''`,
        [decisionId, sessionId, permissionContextId, approvalDigest(actionHash)],
      );
      return { ok: rowCount === 1, code: rowCount === 1 ? 'expired' : 'stale', changed: rowCount };
    },
  };
}

module.exports = { createPgApprovalAssessmentHandlers };
