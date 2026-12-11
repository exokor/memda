'use strict';

const crypto = require('node:crypto');
const { buildWireExpectedFromRow } = require('./permission-intent-schema');
const permissionReplyLifecycleStats = Object.create(null);

function recordPermissionReplyLifecycle(code) {
  const key = String(code || 'unknown');
  permissionReplyLifecycleStats[key] = (permissionReplyLifecycleStats[key] || 0) + 1;
}

function getPermissionReplyLifecycleStats() {
  return { ...permissionReplyLifecycleStats };
}

function permissionDecisionParts(decision) {
  const value = String(decision || '');
  const parts = {
    allow_once: { decision: 'allow', mode: 'once', reply: 'once' },
    allow_always_project: { decision: 'allow', mode: 'always_project', reply: 'always_project' },
    allow_always_user: { decision: 'allow', mode: 'always_user', reply: 'always_user' },
    deny: { decision: 'deny', mode: 'once', reply: 'reject' },
  }[value];
  if (!parts) {
    const error = new Error('permission action is invalid');
    error.code = 'permission_action_invalid';
    throw error;
  }
  return parts;
}

function parseStoredOutcome(row = {}) {
  const flags = Number(row.result_flags) || 0;
  return {
    status: Number(row.result_status) || 0,
    code: String(row.result_code || ''),
    decision: String(row.resolution_decision || ''),
    mode: String(row.resolution_mode || ''),
    resumed: Boolean(flags & 1),
    orphaned: Boolean(flags & 2),
    persistRefused: Boolean(flags & 4),
    persistReason: String(row.result_reason || ''),
  };
}

async function resolveMemdaPermissionV2({ db, memdaClient, requestId, ctmViewSessionId = '', expected, expectedStateRevision = 0, resolutionId, decision, message = '', sandboxAction = '' } = {}) {
  let parts;
  try {
    parts = permissionDecisionParts(decision);
  } catch (error) {
    recordPermissionReplyLifecycle(error.code || 'permission_action_invalid');
    return { status: 400, code: error.code || 'permission_action_invalid', field: 'decision' };
  }
  const stableResolutionId = String(resolutionId || crypto.randomUUID());
  let claim;
  try {
    claim = await db.claimMemdaPermissionResolution({
      requestId, ctmViewSessionId, expected, expectedStateRevision, resolutionId: stableResolutionId,
      action: decision, decision: parts.decision, mode: parts.mode,
    });
  } catch (error) {
    recordPermissionReplyLifecycle('permission_service_unavailable');
    return {
      status: 503, code: 'permission_service_unavailable', retryable: true,
      error: error?.message || String(error),
    };
  }
  recordPermissionReplyLifecycle(claim?.code || 'permission_claim_failed');
  if (!claim?.ok) return { status: claim?.code === 'permission_not_found' ? 410 : 409, code: claim?.code || 'permission_claim_failed', field: claim?.field || '' };
  if (claim.code === 'permission_duplicate') {
    const stored = parseStoredOutcome(claim.row);
    if (claim.row?.decision === 'expired') {
      return { status: 410, code: stored.code || 'permission_expired', duplicate: true, ...stored };
    }
    return { status: 200, code: stored.code || claim.code, duplicate: true, ...stored };
  }

  // Browser v3 sends identifiers/revision; the successful claim supplies its wire identity.
  const forwardedExpected = claim.row && (expected == null || (typeof expected === 'object'
    && !Array.isArray(expected) && Object.keys(expected).length === 0))
    ? buildWireExpectedFromRow(claim.row) : expected;
  let forwarded;
  try {
    forwarded = await memdaClient.requestJson(`/api/memda/permissions/${encodeURIComponent(requestId)}/reply`, {
      method: 'POST',
      body: {
        schemaVersion: 2, resolutionId: stableResolutionId, expected: forwardedExpected,
        reply: parts.reply, decision: parts.decision, mode: parts.mode, message, sandboxAction,
      },
    });
  } catch (error) {
    recordPermissionReplyLifecycle('permission_forwarding');
    return { status: 202, code: 'permission_forwarding', retryable: true,
      stateRevision: Number(claim.row?.state_revision || 0), error: error?.message || String(error) };
  }
  const json = forwarded?.json || {};
  if (forwarded?.status !== 200 || json.ok !== true) {
    if (forwarded?.status === 410) {
      let committed;
      try {
        committed = await db.commitMemdaPermissionResolution({
          requestId, resolutionId: stableResolutionId, terminalDecision: 'expired',
          outcome: { status: 410, code: json.code || 'permission_expired' },
        });
      } catch (error) {
        recordPermissionReplyLifecycle('permission_commit_pending');
        return {
          status: 202, code: 'permission_commit_pending', retryable: true,
          error: error?.message || String(error),
        };
      }
      recordPermissionReplyLifecycle(committed?.code || 'permission_commit_pending');
      if (!committed?.ok) return { status: 202, code: 'permission_commit_pending', retryable: true };
      return { status: 410, code: json.code || 'permission_expired', field: json.field || '' };
    }
    if (forwarded?.status === 202 || Number(forwarded?.status) >= 500) {
      recordPermissionReplyLifecycle('permission_forwarding');
      return { status: 202, code: 'permission_forwarding', retryable: true,
        stateRevision: Number(claim.row?.state_revision || 0) };
    }
    return { status: 409, code: json.code || 'permission_forward_failed', field: json.field || '' };
  }
  const terminalDecision = parts.decision === 'deny' ? 'denied' : 'approved';
  const terminalOutcome = {
    status: 200,
    code: json.code || 'permission_resolved',
    decision: parts.decision,
    mode: parts.mode,
    persistRefused: Boolean(json.persistRefused),
    persistReason: json.persistReason || '',
    persistMessage: json.persistMessage || '',
    stateRevision: Number(claim.row?.state_revision || 0) + 1,
  };
  let committed;
  try {
    committed = await db.commitMemdaPermissionResolution({
      requestId, resolutionId: stableResolutionId, terminalDecision, outcome: terminalOutcome,
    });
  } catch (error) {
    recordPermissionReplyLifecycle('permission_commit_pending');
    return {
      status: 202, code: 'permission_commit_pending', retryable: true,
      error: error?.message || String(error),
    };
  }
  recordPermissionReplyLifecycle(committed?.code || 'permission_commit_pending');
  if (!committed?.ok) return { status: 202, code: 'permission_commit_pending', retryable: true };
  return {
    ...terminalOutcome,
    code: committed.code === 'permission_duplicate'
      ? (parseStoredOutcome(committed.row).code || 'permission_duplicate')
      : terminalOutcome.code,
    duplicate: Boolean(json.duplicate || committed.code === 'permission_duplicate'),
    persistRefused: Boolean(json.persistRefused), persistReason: json.persistReason || '', persistMessage: json.persistMessage || '',
  };
}

// This used to hand-build the expected-intent object inline. It must
// keep emitting the WIRE shape (`memdaSessionId`, `revision`) — this is the
// object resolveMemdaPermissionV2 forwards unchanged to Memda's
// /api/memda/permissions/:id/reply, which validates it against
// packages/shared/permission-intent.js's EXPECTED_FIELDS. The same object is ALSO
// passed to db.claimMemdaPermissionResolution(...), which now normalizes the
// wire shape onto its own DB-column keys internally (see
// lib/permission-intent-schema.js's normalizeExpectedIntent) — the alias
// translation happens at CTM's DB boundary, not here. Thin re-export of the
// schema module's wire builder so existing callers/tests that import
// `expectedPermissionFromRow` keep working.
const expectedPermissionFromRow = buildWireExpectedFromRow;

// `rows` is now REQUIRED to already
// be read -- the caller (server/approvals.js's runMemdaPermissionReconcileTick)
// reads them off the main thread via lib/memda-permission-reconcile-read.js
// before calling this. This function must never touch SQLite itself, so it
// takes `rows` directly rather than calling db.listForwardingMemdaPermissionResolutions.
async function reconcileForwardingMemdaPermissions({ db, memdaClient, rows } = {}) {
  const results = [];
  for (const row of rows || []) {
    const decision = row.resolution_decision === 'deny' ? 'deny'
      : (row.resolution_mode === 'always_user' ? 'allow_always_user'
        : (row.resolution_mode === 'always_project' ? 'allow_always_project' : 'allow_once'));
    results.push(await resolveMemdaPermissionV2({
      db, memdaClient, requestId: row.memda_request_id,
      expected: expectedPermissionFromRow(row), resolutionId: row.resolution_id, decision,
    }));
  }
  return results;
}

// Decide what to do after CTM forwards a coding permission reply to Memda.
//
// Background: a coding turn parks on a permission as an in-memory Promise in
// Memda's `_sharedPending` map. If that turn is no longer live (Memda restart,
// the turn already ended, or the card was rehydrated from history), the reply
// API returns 404 / `{resumed:false}` — the original turn cannot be resumed. The
// browser used to optimistically show "Allowed (always)" anyway, so an approval
// silently did nothing. This classifier reports only outcomes established by the
// live Memda request; it never constructs a continuation from browser input.
//
// `replyResult` is the memda-client requestJson result: { status, json, ... }.
// Memda reply responses:
//   200 { ok:true, resumed:true }                          -> a live turn accepted it
//   200 { ok:true, resumed:false, orphaned:true }            -> orphaned; no persistence
//   404 { error, resumed:false, orphaned:true }            -> orphaned; nothing persisted
function classifyMemdaPermissionReply(replyResult, decision) {
  const json = (replyResult && replyResult.json) || {};
  const isDeny = decision === 'deny';
  // A live turn accepted the reply -> the existing permission_resolved progress
  // event already marks the card; the ack just confirms truthfully.
  if (json.resumed === true) {
    return { ackStatus: 'resolved', resume: false, ruleAdded: !!json.ruleAdded };
  }
  // requestJson resolves non-2xx responses too. A 5xx, proxy error, or malformed
  // body proves no terminal outcome. An explicit orphan response can only expire
  // an allow card or close a stale deny card; schema-v1 is live-only.
  if (json.resumed !== false || json.orphaned !== true) {
    return { ackStatus: 'expired', resume: false, ruleAdded: false };
  }
  // Not resumed = orphaned (404 or resumed:false). Schema-v1 compatibility is
  // live-only: CTM must never synthesize a continuation or standing rule from
  // browser-supplied command text after the authoritative turn is gone.
  if (isDeny) {
    return { ackStatus: 'denied', resume: false, ruleAdded: false };
  }
  return { ackStatus: 'expired', resume: false, ruleAdded: false };
}

async function resolveMemdaApprovalLifecycle({
  db,
  runtimeApprovals,
  permId,
  sessionId = '',
  decision = '',
  report = (message) => console.error(message),
} = {}) {
  const id = String(permId || '').trim();
  const status = typeof runtimeApprovals?.approvalStatusFromDecision === 'function'
    ? runtimeApprovals.approvalStatusFromDecision(decision, 'approved')
    : (['timeout', 'expired'].includes(decision) ? 'expired'
      : (['deny', 'denied', 'reject', 'rejected'].includes(decision) ? 'denied' : 'approved'));
  const result = { rowResolved: false, runtimeResolved: false, errors: [] };
  if (!id) return result;

  try {
    const rows = typeof db?.getPendingEscalations === 'function'
      ? await db.getPendingEscalations(sessionId)
      : [];
    const row = (Array.isArray(rows) ? rows : []).find((entry) => String(entry.memda_request_id || '') === id);
    if (row && typeof db?.resolveApprovalDecision === 'function') {
      await db.resolveApprovalDecision(row.id, status);
      result.rowResolved = true;
    }
  } catch (error) {
    result.errors.push(`approval_decisions: ${error?.message || error}`);
    report(`[memda-permission] approval row resolution failed: ${error?.message || error}`);
  }

  try {
    if (typeof runtimeApprovals?.recordRuntimeApprovalResolved === 'function') {
      await runtimeApprovals.recordRuntimeApprovalResolved(db, `memda:${id}`, {
        ctmSessionId: sessionId,
        adapter: 'memda',
        source: 'memda-chat-reply',
        requestId: id,
        decision,
        status,
        decidedBy: 'user-memda',
      });
      result.runtimeResolved = true;
    }
  } catch (error) {
    result.errors.push(`runtime_approvals: ${error?.message || error}`);
    report(`[memda-permission] runtime approval resolution failed: ${error?.message || error}`);
  }
  return result;
}

module.exports = {
  permissionDecisionParts,
  resolveMemdaPermissionV2,
  expectedPermissionFromRow,
  reconcileForwardingMemdaPermissions,
  getPermissionReplyLifecycleStats,
  classifyMemdaPermissionReply,
  resolveMemdaApprovalLifecycle,
  parseStoredOutcome,
};
