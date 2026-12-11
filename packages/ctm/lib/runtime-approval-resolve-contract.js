'use strict';

const APPROVAL_RESOLVE_STATES = Object.freeze([
  'resolved',
  'already_resolved',
  'unverified',
  'expired',
  'cancelled',
  'superseded',
  'unknown',
  'invalid',
]);

const PUBLIC_ERROR_BY_STATE = Object.freeze({
  already_resolved: 'approval_decision_conflict',
  unverified: 'approval_unverified',
  expired: 'approval_gone',
  cancelled: 'approval_gone',
  superseded: 'approval_superseded',
  unknown: 'approval_unknown',
  invalid: 'invalid_approval_request',
});

function stateForRuntimeApprovalStatus(status) {
  switch (String(status || '').trim().toLowerCase()) {
    case 'approved':
    case 'denied':
    case 'resolved':
      return 'already_resolved';
    case 'expired':
      return 'expired';
    case 'cancelled':
      return 'cancelled';
    case 'superseded':
      return 'superseded';
    default:
      return 'unknown';
  }
}

function decisionForRuntimeApprovalStatus(status) {
  const value = String(status || '').trim().toLowerCase();
  if (value === 'approved') return 'allow';
  if (value === 'denied') return 'deny';
  return '';
}

function statusForApprovalResolveResult(result = {}) {
  if (result.ok === true) return 200;
  switch (result.state) {
    case 'invalid': return 400;
    case 'unknown': return 404;
    case 'expired':
    case 'cancelled': return 410;
    case 'superseded':
    case 'already_resolved':
    case 'unverified':
    default: return 409;
  }
}

function approvalResolveResultIsTerminal(result = {}) {
  return ['resolved', 'already_resolved', 'expired', 'cancelled', 'superseded', 'unknown']
    .includes(String(result.state || ''));
}

function publicApprovalResolveBody(result = {}, approvalId = '', approvalSeq = 0) {
  const body = {
    ok: result.ok === true,
    state: APPROVAL_RESOLVE_STATES.includes(result.state) ? result.state : 'unknown',
  };
  if (result.decision) body.decision = result.decision;
  body.approval_id = String(approvalId || '');
  body.approval_seq = Math.max(0, Number(approvalSeq) || 0);
  if (!body.ok) body.error = PUBLIC_ERROR_BY_STATE[body.state] || 'approval_unknown';
  return body;
}

module.exports = {
  APPROVAL_RESOLVE_STATES,
  approvalResolveResultIsTerminal,
  decisionForRuntimeApprovalStatus,
  publicApprovalResolveBody,
  stateForRuntimeApprovalStatus,
  statusForApprovalResolveResult,
};
