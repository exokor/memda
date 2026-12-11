'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const db = require('../db');
const tempDb = require('../tests/helpers/temp-db');
const { resolveMemdaPermissionV2 } = require('../lib/memda-permission-reply');
const { PG_HANDLERS } = require('@memda/shared/storage/pg-backend');
const { PG_HANDLERS: MEMDA_PG_HANDLERS } = require('@memda/shared/storage/pg-backend');

function fixture(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-permission-cas-'));
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
  const suffix = randomUUID();
  const expected = {
    permissionContextId: `context-${suffix}`, ctmSessionId: 'ctm-1', memdaSessionId: `session-${suffix}`, turnId: `turn-${suffix}`,
    toolCallId: `call-${suffix}`, actionHash: 'a'.repeat(64), planHash: 'b'.repeat(64),
    intentHash: suffix.replaceAll('-', '').padEnd(64, 'c'), intentRevision: 1, ...overrides,
  };
  const requestId = `request-${suffix}`;
  db.addApprovalDecision({
    sessionId: 'ctm-1', toolName: 'run_shell', commandSummary: 'echo ok', decision: 'escalated',
    memdaRequestId: requestId, permissionSchemaVersion: 2,
    approvalOptions: ['allow_once', 'deny'], ...expected,
  });
  return { dir, expected, requestId };
}

test('schema-v3 approvals forward the claimed wire identity when the browser omits expected', async () => {
  const { PermissionResolutionCoordinator } = require('../lib/permission-resolution-coordinator');
  const { dir, expected, requestId } = fixture({
    intentHash: 'sha256:' + 'c'.repeat(64),
    actionHash: 'sha256:' + 'a'.repeat(64), planHash: 'sha256:' + 'b'.repeat(64),
  });
  const forwarded = [];
  const wireExpected = {
    intentHash: expected.intentHash, revision: expected.intentRevision,
    permissionContextId: expected.permissionContextId, ctmSessionId: expected.ctmSessionId,
    memdaSessionId: expected.memdaSessionId, turnId: expected.turnId,
    toolCallId: expected.toolCallId, actionHash: expected.actionHash, planHash: expected.planHash,
  };
  const coordinator = new PermissionResolutionCoordinator({
    db,
    memdaClient: {
      async requestJson(url, options) {
        forwarded.push(options.body.expected);
        if (forwarded.length === 1) throw new Error('reply transport unavailable');
        return { status: 200, json: { ok: true, code: 'permission_resolved' } };
      },
    },
  });
  try {
    const rejectedSession = await coordinator.resolve({
      schemaVersion: 3, sessionId: 'other-session', requestId,
      resolutionId: 'wrong-session-resolution', action: 'allow_once', expectedStateRevision: 1,
    });
    assert.equal(rejectedSession.code, 'permission_session_mismatch');
    const rejectedRevision = await coordinator.resolve({
      schemaVersion: 3, sessionId: 'ctm-1', requestId,
      resolutionId: 'stale-resolution', action: 'allow_once', expectedStateRevision: 2,
    });
    assert.equal(rejectedRevision.code, 'permission_state_revision_mismatch');
    assert.equal(forwarded.length, 0, 'rejected claims must not forward trusted identity');
    const pending = await coordinator.resolve({
      schemaVersion: 3, sessionId: 'ctm-1', requestId,
      resolutionId: 'schema-v3-resolution', action: 'allow_once', expectedStateRevision: 1,
    });
    assert.deepEqual(forwarded, [wireExpected], 'Memda must receive the identity claimed from its trusted ledger row');
    assert.equal(pending.state, 'forwarding');
    const held = db.listApprovalDecisions({ sessionId: 'ctm-1' }).find(entry => entry.memda_request_id === requestId);
    assert.equal(held.forward_state, 'forwarding');
    const result = await coordinator.resolve({
      schemaVersion: 3, sessionId: 'ctm-1', requestId,
      resolutionId: 'schema-v3-resolution', action: 'allow_once', expectedStateRevision: held.state_revision,
    });
    assert.deepEqual(forwarded, [wireExpected, wireExpected], 'an exact retry retains the same wire bytes');
    assert.equal(result.state, 'resolved');
    const row = db.listApprovalDecisions({ sessionId: 'ctm-1' }).find(entry => entry.memda_request_id === requestId);
    assert.equal(row.decision, 'approved');
    assert.equal(row.forward_state, 'terminal');
    assert.match(row.intent_hash, /^[a-f0-9]{64}$/, 'the durable ledger retains only its digest');
    assert.notEqual(row.intent_hash, expected.intentHash);
    assert.equal(row.wire_hashes, undefined, 'raw wire hashes are forgotten when the approval is terminal');
  } finally {
    db.closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CTM permission resolution CAS chooses one winner and makes exact retries idempotent', () => {
  const { dir, expected, requestId } = fixture();
  try {
    const unauthorized = db.claimMemdaPermissionResolution({
      requestId, expected, resolutionId: 'unauthorized-resolution', decision: 'allow', mode: 'always_user',
    });
    assert.equal(unauthorized.code, 'permission_action_not_allowed');
    const won = db.claimMemdaPermissionResolution({
      requestId, expected, resolutionId: 'resolution-1', decision: 'allow', mode: 'once',
    });
    assert.equal(won.code, 'permission_claimed');
    const retry = db.claimMemdaPermissionResolution({
      requestId, expected, resolutionId: 'resolution-1', decision: 'allow', mode: 'once',
    });
    assert.equal(retry.code, 'permission_forwarding');
    const conflict = db.claimMemdaPermissionResolution({
      requestId, expected, resolutionId: 'resolution-1', decision: 'deny', mode: 'once',
    });
    assert.equal(conflict.code, 'idempotency_conflict');
    const loser = db.claimMemdaPermissionResolution({
      requestId, expected, resolutionId: 'resolution-2', decision: 'deny', mode: 'once',
    });
    assert.equal(loser.code, 'permission_already_resolved');
    assert.equal(db.commitMemdaPermissionResolution({
      requestId, resolutionId: 'resolution-1', terminalDecision: 'approved',
    }).code, 'permission_committed');
    assert.equal(db.commitMemdaPermissionResolution({
      requestId, resolutionId: 'resolution-1', terminalDecision: 'approved',
    }).code, 'permission_duplicate');
    assert.equal(db.commitMemdaPermissionResolution({
      requestId, resolutionId: 'resolution-1', terminalDecision: 'denied',
    }).code, 'permission_commit_mismatch');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PostgreSQL permission CAS validates stale retries and exact terminal duplicates', async () => {
  const expected = {
    permissionContextId: 'context-1', ctmSessionId: 'ctm-1', memdaSessionId: 'memda-1',
    turnId: 'turn-1', toolCallId: 'call-1', actionHash: 'a'.repeat(64),
    planHash: 'b'.repeat(64), intentHash: 'c'.repeat(64), intentRevision: 1,
  };
  const terminalRow = {
    permission_context_id: expected.permissionContextId,
    session_id: expected.ctmSessionId,
    memda_session_id: expected.memdaSessionId,
    turn_id: expected.turnId,
    action_hash: expected.actionHash,
    plan_hash: expected.planHash,
    intent_hash: expected.intentHash,
    intent_revision: expected.intentRevision,
    resolution_id: 'resolution-1',
    resolution_decision: 'allow',
    resolution_mode: 'once',
    forward_state: 'terminal',
    decision: 'approved',
  };
  const pool = {
    async query(sql) {
      if (/^UPDATE ctm\.approval_decisions SET resolution_id/.test(sql)) return { rows: [], rowCount: 0 };
      if (/^UPDATE ctm\.approval_decisions SET decision/.test(sql)) return { rows: [], rowCount: 0 };
      if (/^SELECT/.test(sql)) return { rows: [terminalRow], rowCount: 1 };
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };

  const liveOnlyToolDrift = await PG_HANDLERS.claimMemdaPermissionResolution(pool, [{
    requestId: 'request-1', expected: { ...expected, toolCallId: 'stale-call' },
    resolutionId: 'resolution-1', decision: 'allow', mode: 'once',
  }]);
  assert.equal(liveOnlyToolDrift.code, 'permission_duplicate');

  const duplicate = await PG_HANDLERS.commitMemdaPermissionResolution(pool, [{
    requestId: 'request-1', resolutionId: 'resolution-1', terminalDecision: 'approved',
  }]);
  assert.equal(duplicate.code, 'permission_duplicate');

  const conflict = await PG_HANDLERS.commitMemdaPermissionResolution(pool, [{
    requestId: 'request-1', resolutionId: 'resolution-1', terminalDecision: 'denied',
  }]);
  assert.equal(conflict.code, 'permission_commit_mismatch');
});

test('PostgreSQL V3 permission CAS uses server-owned identity and state revision', async () => {
  let claimSql = '';
  let claimParams = [];
  const pool = {
    async query(sql, params) {
      claimSql = sql;
      claimParams = params;
      return { rows: [{ state_revision: 2, resolution_id: 'resolution-v3' }], rowCount: 1 };
    },
  };
  const result = await PG_HANDLERS.claimMemdaPermissionResolution(pool, [{
    requestId: 'request-v3', ctmViewSessionId: 'ctm-v3', expectedStateRevision: 1,
    resolutionId: 'resolution-v3', decision: 'allow', mode: 'once',
  }]);
  assert.equal(result.code, 'permission_claimed');
  assert.match(claimSql, /session_id = \$5/);
  assert.match(claimSql, /state_revision = \$6/);
  assert.doesNotMatch(claimSql, /AND intent_hash/);
  assert.deepEqual(claimParams.slice(3), ['request-v3', 'ctm-v3', 1, 1]);
});

test('CTM durable intent-hash mismatch has no durable side effect', () => {
  const { dir, expected, requestId } = fixture();
  try {
    const result = db.claimMemdaPermissionResolution({
      requestId, expected: { ...expected, intentHash: 'wrong-intent' },
      resolutionId: 'resolution-1', decision: 'allow', mode: 'once',
    });
    assert.equal(result.code, 'permission_intent_mismatch');
    assert.equal(result.field, 'intentHash');
    assert.equal(db.listForwardingMemdaPermissionResolutions().length, 0);
    assert.equal(db.getPendingEscalations('ctm-1').length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V3 CTM permission resolution loads immutable identity server-side and fences stale state', () => {
  const staleFixture = fixture();
  try {
    const stale = db.claimMemdaPermissionResolution({
      requestId: staleFixture.requestId, ctmViewSessionId: 'ctm-1', expectedStateRevision: 2,
      resolutionId: 'resolution-v3-stale', decision: 'allow', mode: 'once',
    });
    assert.equal(stale.code, 'permission_state_revision_mismatch');
    assert.equal(db.listForwardingMemdaPermissionResolutions().length, 0);

    const claimed = db.claimMemdaPermissionResolution({
      requestId: staleFixture.requestId, ctmViewSessionId: 'ctm-1', expectedStateRevision: 1,
      resolutionId: 'resolution-v3', decision: 'allow', mode: 'once',
    });
    assert.equal(claimed.code, 'permission_claimed');
    assert.equal(claimed.row.state_revision, 2);
  } finally {
    fs.rmSync(staleFixture.dir, { recursive: true, force: true });
  }
});

test('turn terminal reconciliation expires every matching open permission', () => {
  const { dir, expected, requestId } = fixture();
  try {
    const result = db.expireOpenMemdaPermissions({
      sessionId: expected.ctmSessionId,
      turnId: expected.turnId,
      terminalReason: 'turn_cancelled',
    });
    assert.equal(result.ok, true);
    assert.equal(result.code, 'permission_expired');
    assert.equal(result.changes, 1);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].memda_request_id, requestId);
    assert.equal(db.getPendingEscalations(expected.ctmSessionId)
      .some((entry) => entry.memda_request_id === requestId), false);
    const row = db.listApprovalDecisions({ sessionId: expected.ctmSessionId })
      .find((entry) => entry.memda_request_id === requestId);
    assert.equal(row.decision, 'expired');
    assert.equal(row.forward_state, 'terminal');
    assert.equal(row.result_status, 410);
    assert.equal(row.result_code, 'permission_turn_ended');
    assert.equal(row.result_flags, 2);
    assert.equal(row.result_reason, 'turn_cancelled');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PostgreSQL terminal reconciliation uses the same terminal outcome contract', async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rowCount: 2, rows: [] };
    },
  };
  const result = await PG_HANDLERS.expireOpenMemdaPermissions(pool, [{
    sessionId: 'ctm-1', turnId: 'turn-1', terminalReason: 'turn_closed',
  }]);
  assert.deepEqual(result, { ok: true, code: 'permission_expired', changes: 2, rows: [] });
  assert.match(calls[0].sql, /decision = 'expired'/);
  assert.match(calls[0].sql, /result_status = 410/);
  assert.match(calls[0].sql, /result_reason = 'turn_ended'/);
  assert.deepEqual(calls[0].params, ['ctm-1', 'turn-1']);
});

test('PostgreSQL Memda expiry adds the same owner predicate in both handlers', async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rowCount: 1, rows: [] };
    },
  };
  for (const handler of [PG_HANDLERS, MEMDA_PG_HANDLERS]) {
    calls.length = 0;
    await handler.expireOpenMemdaPermissions(pool, [{ sessionId: 'ctm-1', terminalReason: 'orphan_reconciled' }]);
    assert.match(calls[0].sql, /memda_request_id != ''/);
    assert.deepEqual(calls[0].params, ['ctm-1']);
    assert.match(calls[0].sql, /orphan_reconciled/);
  }
});

test('PostgreSQL stale held expiry enforces exact identity and preserves metadata', async () => {
  const calls = [];
  const pool = { async query(sql, params) { calls.push({ sql, params }); return { rows: [], rowCount: 1 }; } };
  const result = await PG_HANDLERS.expireStaleHeldApprovalDecision(pool, [{
    decisionId: 7, sessionId: 's', permissionContextId: 'p', actionHash: 'raw-action',
  }]);
  assert.deepEqual(result, { ok: true, code: 'expired', changed: 1 });
  assert.match(calls[0].sql, /id = \$1/);
  assert.match(calls[0].sql, /session_id = \$2/);
  assert.match(calls[0].sql, /permission_context_id = \$3/);
  assert.match(calls[0].sql, /action_hash = \$4/);
  assert.match(calls[0].sql, /decision = 'escalated'/);
  assert.match(calls[0].sql, /COALESCE\(memda_request_id, ''\) = ''/);
  assert.equal(calls[0].params[0], 7);
  assert.deepEqual(calls[0].params.slice(1, 3), ['s', 'p']);
  assert.match(calls[0].params[3], /^[a-f0-9]{64}$/);
});

test('Memda expiry never terminalizes provider-owned rows in the same session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-permission-owner-'));
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
  const sessionId = `mixed-${randomUUID()}`;
  const requestId = `memda-${randomUUID()}`;
  try {
    db.addApprovalDecision({ sessionId, decision: 'escalated', memdaRequestId: requestId, turnId: 'memda-turn-1' });
    db.addApprovalDecision({
      sessionId, decision: 'escalated', turnId: 'codex-turn',
      providerTurnId: 'codex-turn', runtimeTurnId: 'codex-runtime',
    });
    const other = `memda-${randomUUID()}`;
    db.addApprovalDecision({
      sessionId, decision: 'escalated', memdaRequestId: other,
      turnId: 'other-memda-turn', providerTurnId: 'other-memda-turn',
    });
    const scoped = db.expireOpenMemdaPermissions({ sessionId, turnId: 'memda-turn-1' });
    assert.equal(scoped.changes, 1);
    assert.deepEqual(scoped.rows.map(row => row.memda_request_id), [requestId]);
    assert.equal(db.listApprovalDecisions({ sessionId }).find(row => row.memda_request_id === other).decision, 'escalated');
    const result = db.expireOpenMemdaPermissions({ sessionId });
    assert.equal(result.changes, 1);
    assert.deepEqual(result.rows.map(row => row.memda_request_id), [other]);
    const rows = db.listApprovalDecisions({ sessionId });
    const codex = rows.find(row => row.memda_request_id === '');
    assert.equal(codex.decision, 'escalated');
    assert.equal(codex.decided_by, 'other');
    assert.equal(codex.reason_code, '');
  } finally {
    db.closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('two concurrent clients produce one terminal permission decision', async () => {
  const { dir, expected, requestId } = fixture();
  let forwards = 0;
  const memdaClient = {
    async requestJson() {
      forwards += 1;
      await new Promise((resolve) => setImmediate(resolve));
      return { status: 200, json: { ok: true, code: 'permission_resolved' } };
    },
  };
  try {
    const outcomes = await Promise.all([
      resolveMemdaPermissionV2({ db, memdaClient, requestId, expected, resolutionId: 'allow-resolution', decision: 'allow_once' }),
      resolveMemdaPermissionV2({ db, memdaClient, requestId, expected, resolutionId: 'deny-resolution', decision: 'deny' }),
    ]);
    assert.deepEqual(outcomes.map((entry) => entry.status).sort(), [200, 409]);
    assert.equal(forwards, 1);
    const row = db.listApprovalDecisions({ sessionId: 'ctm-1' }).find((entry) => entry.memda_request_id === requestId);
    assert.ok(['approved', 'denied'].includes(row.decision));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
