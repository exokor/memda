'use strict';

function authorityRuntimeStatus(decision) {
  const value = String(decision || '').trim().toLowerCase();
  if (!value || value === 'escalated' || value === 'forwarding' || value === 'pending') return '';
  if (['approved', 'allow', 'allowed', 'auto_approved', 'manually_approved'].includes(value)) return 'approved';
  if (['denied', 'deny', 'rejected', 'reject'].includes(value)) return 'denied';
  // Any other non-pending authority verdict (expired, dismissed, cancelled,
  // stale, timeout, interrupted) means there is no longer a live approval.
  return 'expired';
}

function approvalDecisionRowId(record) {
  const value = Number(record?.metadata?.approvalDecisionRowId || 0);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function memdaRequestId(record, authority) {
  const fromAuthority = String(authority?.memda_request_id || '').trim();
  if (fromAuthority) return fromAuthority;
  const fromMetadata = String(record?.metadata?.requestId || '').trim();
  if (fromMetadata) return fromMetadata;
  const approvalId = String(record?.approvalId || record?.approval_id || '').trim();
  return approvalId.startsWith('memda:') ? approvalId.slice('memda:'.length) : '';
}

async function reconcileTerminalMemdaRuntimeApprovalMirrors({
  db,
  runtimeApprovals,
  retireTurn = null,
  completeTurn = null,
  broadcast = null,
  limit = 500,
  report = () => {},
} = {}) {
  const pending = await Promise.resolve(db?.listPendingMemdaRuntimeApprovals?.({ limit })) || [];
  const rowIds = [...new Set(pending.map(approvalDecisionRowId).filter(Boolean))];
  const authorityRows = rowIds.length
    ? await Promise.resolve(db?.getApprovalDecisionsByIds?.(rowIds)) || []
    : [];
  const authorityById = new Map(authorityRows.map((row) => [Number(row.id), row]));
  const result = { examined: pending.length, repaired: 0, skipped: 0, errors: [] };

  for (const record of pending) {
    const authority = authorityById.get(approvalDecisionRowId(record));
    const status = authorityRuntimeStatus(authority?.decision);
    if (!authority || !status) {
      result.skipped += 1;
      continue;
    }
    const approvalId = String(record.approvalId || record.approval_id || '').trim();
    const sessionId = String(record.ctmSessionId || record.ctm_session_id || authority.session_id || '').trim();
    const requestId = memdaRequestId(record, authority);
    const runtimeTurnId = String(
      record.turnId || record.turn_id || authority.runtime_turn_id || '',
    ).trim();
    try {
      if (typeof runtimeApprovals?.recordRuntimeApprovalResolved === 'function') {
        await runtimeApprovals.recordRuntimeApprovalResolved(db, approvalId, {
          ctmSessionId: sessionId,
          adapter: 'memda',
          source: 'memda-authority-reconcile',
          requestId,
          decision: String(authority.decision || status),
          status,
          decidedBy: String(authority.decided_by || 'authority-reconcile'),
          metadata: {
            approvalDecisionRowId: Number(authority.id),
            authorityDecision: String(authority.decision || ''),
          },
        });
      }

      // Approval/denial terminalizes the owning parked run. An approved mirror
      // is only repaired here; the still-live tool/turn owns its own completion.
      if (runtimeTurnId && status !== 'approved') {
        if (typeof retireTurn === 'function') {
          await retireTurn({
            sessionId,
            turnId: runtimeTurnId,
            status: 'stopped',
            summary: 'Approval is no longer pending.',
          });
        }
        if (typeof completeTurn === 'function') {
          await completeTurn({
            ctmSessionId: sessionId,
            turnId: runtimeTurnId,
            status: 'stopped',
            summary: 'Approval is no longer pending.',
          });
        }
      }
      if (typeof broadcast === 'function') broadcast(sessionId);
      result.repaired += 1;
    } catch (error) {
      const detail = {
        approvalId,
        sessionId,
        error: String(error?.message || error),
      };
      result.errors.push(detail);
      report(detail);
    }
  }
  return result;
}

module.exports = {
  authorityRuntimeStatus,
  reconcileTerminalMemdaRuntimeApprovalMirrors,
};
