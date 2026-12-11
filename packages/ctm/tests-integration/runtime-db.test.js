'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const tempDb = require('../tests/helpers/temp-db');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-db-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  return dir;
}

function closeTempDb(dir) {
  try { db.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('runtime DB stores idempotent payload-free metrics and ordered session reads', () => {
  const dir = initTempDb();
  try {
    const first = db.appendRuntimeEvent({
      eventId: 'evt-1',
      idempotencyKey: 'idem-1',
      ctmSessionId: 'ctm-1',
      agentSessionId: 'agent-1',
      turnId: 'turn-1',
      adapter: 'codex',
      type: 'context_token_usage',
      payload: { total: 10, ctx: 4, contextWindow: 100 },
      createdAtMs: 100,
    });
    const duplicate = db.appendRuntimeEvent({
      eventId: 'evt-duplicate',
      idempotencyKey: 'idem-1',
      ctmSessionId: 'ctm-1',
      adapter: 'codex',
      type: 'context_token_usage',
      payload: { total: 999, ctx: 999, contextWindow: 999 },
      createdAtMs: 101,
    });
    const second = db.appendRuntimeEvent({
      eventId: 'evt-2',
      idempotencyKey: 'idem-2',
      ctmSessionId: 'ctm-1',
      agentSessionId: 'agent-1',
      turnId: 'turn-1',
      adapter: 'codex',
      type: 'context_token_usage',
      payload: { total: 20, ctx: 8, contextWindow: 100 },
      createdAtMs: 200,
    });

    assert.match(first.eventId, /^event-v2:[a-f0-9]{32}$/);
    assert.equal(duplicate.eventId, first.eventId);
    const events = db.listRuntimeEvents('ctm-1');
    assert.equal(events.length, 2);
    assert.deepEqual(events.map((event) => event.eventId), [first.eventId, second.eventId]);
    assert.deepEqual(events.map((event) => event.payload.cumulativeTotal), [10, 20]);
  } finally {
    closeTempDb(dir);
  }
});

test('R3-C1 runtime DB appends a deduplicated metric batch atomically', () => {
  const dir = initTempDb();
  try {
    const base = {
      ctmSessionId: 'ctm-batch', adapter: 'codex', type: 'context_token_usage', createdAtMs: 100,
    };
    const rows = db.appendRuntimeEventsBatch([
      { ...base, eventId: 'evt-a', idempotencyKey: 'idem-a', payload: { total: 1 } },
      { ...base, eventId: 'evt-b', idempotencyKey: 'idem-b', payload: { total: 2 } },
      { ...base, eventId: 'evt-a-duplicate', idempotencyKey: 'idem-a', payload: { total: 999 } },
    ]);
    assert.equal(rows[2].eventId, rows[0].eventId);
    assert.deepEqual(db.listRuntimeEvents('ctm-batch').map(row => row.payload.cumulativeTotal), [1, 2]);
  } finally {
    closeTempDb(dir);
  }
});

test('runtime DB upserts turns, input envelopes, routes, and approvals', () => {
  const dir = initTempDb();
  try {
    const turn = db.upsertRuntimeTurn({
      ctmSessionId: 'ctm-2',
      turnId: 'turn-2',
      adapter: 'memda',
      status: 'open',
      openedAtMs: 1000,
      modelRoute: { provider: 'openai', model: 'gpt-5.5' },
    });
    assert.equal(turn.turnId, 'turn-2');
    assert.equal(turn.status, 'open');
    assert.deepEqual(turn.modelRoute, {}, 'provider routing payload is not durable on the turn row');

    const closed = db.upsertRuntimeTurn({
      ctmSessionId: 'ctm-2',
      turnId: 'turn-2',
      status: 'closed',
      openedAtMs: 2000,
      closedAtMs: 3000,
    });
    assert.equal(closed.openedAtMs, 1000, 'upsert preserves earliest opened time');
    assert.equal(closed.closedAtMs, 3000);
    assert.deepEqual(closed.modelRoute, {}, 'partial turn updates preserve the minimized route shape');
    assert.equal(db.listRuntimeTurns('ctm-2').length, 1);

    const input = db.upsertRuntimeInputEnvelope({
      inputId: 'input-2',
      ctmSessionId: 'ctm-2',
      mode: 'mailbox',
      source: 'queue',
      text: 'queued prompt',
      attachments: [{ label: '[Image #1]', path: '/tmp/fake.png' }],
      createdAtMs: 111,
    });
    assert.equal(input.result, 'pending');
    assert.equal(input.text, '');
    assert.deepEqual(input.attachments, []);

    const delivered = db.updateRuntimeInputEnvelope('input-2', {
      result: 'delivered',
      deliveredAtMs: 222,
      resultReason: 'sent',
    });
    assert.equal(delivered.result, 'delivered');
    assert.equal(delivered.resultReason, '');
    assert.equal(db.getRuntimeInputEnvelope('input-2').result, 'delivered');
    assert.equal(db.listRuntimeInputEnvelopes('ctm-2', { result: 'delivered' }).length, 1);

    db.upsertRuntimeInputEnvelope({
      inputId: 'input-2', ctmSessionId: 'ctm-2', text: 'queued prompt', result: 'accepted',
    });
    assert.equal(db.getRuntimeInputEnvelope('input-2').result, 'delivered', 'terminal envelope results never regress');

    db.upsertRuntimeRouteSnapshot({
      routeId: 'route-old',
      ctmSessionId: 'ctm-2',
      turnId: 'turn-2',
      requestedModel: 'auto',
      resolvedModel: 'deepseek-v4-pro',
      provider: 'deepseek',
      connectionLayer: 'portkey',
      routeSource: 'default',
      createdAtMs: 10,
    });
    db.upsertRuntimeRouteSnapshot({
      routeId: 'route-new',
      ctmSessionId: 'ctm-2',
      turnId: 'turn-2',
      requestedModel: 'auto',
      resolvedModel: 'gpt-5.5',
      provider: 'openai',
      connectionLayer: 'direct',
      routeSource: 'session_override',
      supportsTools: true,
      createdAtMs: 20,
    });
    const route = db.getLatestRuntimeRouteSnapshot('ctm-2', { turnId: 'turn-2' });
    assert.equal(route.routeId, 'route-new');
    assert.equal(route.provider, 'openai');
    assert.equal(route.supportsTools, true);

    db.upsertRuntimeApproval({
      approvalId: 'approval-2',
      ctmSessionId: 'ctm-2',
      turnId: 'turn-2',
      status: 'pending',
      toolName: 'Bash',
      prompt: 'Run tests?',
      requestedAtMs: 333,
    });
    db.upsertRuntimeApproval({
      approvalId: 'approval-2-newer',
      ctmSessionId: 'ctm-2',
      turnId: 'turn-2',
      status: 'pending',
      toolName: 'Bash',
      prompt: 'Run newer command?',
      requestedAtMs: 444,
    });
    assert.equal(db.resolveRuntimeApproval('approval-2', {
      ctmSessionId: 'wrong-session', status: 'approved', decision: 'allow',
    }), null, 'a session mismatch cannot resolve an approval');
    const approval = db.resolveRuntimeApproval('approval-2', {
      ctmSessionId: 'ctm-2',
      status: 'approved',
      decision: 'allow',
      decidedBy: 'user',
      metadata: { source: 'test' },
    });
    assert.equal(approval.status, 'approved');
    assert.equal(approval.decision, 'allow');
    assert.deepEqual(approval.metadata, {});
    assert.equal(db.listRuntimeApprovals('ctm-2', { status: 'approved' }).length, 1);
    const lateRequestObservation = db.upsertRuntimeApproval({
      approvalId: 'approval-2',
      ctmSessionId: 'ctm-2',
      turnId: 'turn-2',
      status: 'pending',
      requestedAtMs: 555,
    });
    assert.equal(lateRequestObservation.status, 'approved',
      'a late request observation cannot reopen a terminal approval');
    assert.equal(lateRequestObservation.resolvedAtMs, approval.resolvedAtMs);
    assert.deepEqual(db.listRuntimeApprovals('ctm-2', { status: 'pending' }).map((item) => item.approvalId),
      ['approval-2-newer'], 'a late request observation does not rejoin the pending projection');
    assert.equal(db.resolveRuntimeApproval('approval-2', {
      ctmSessionId: 'ctm-2', status: 'denied', decision: 'deny',
    }), null, 'an already-resolved approval cannot resolve twice');
    assert.deepEqual(db.listRuntimeApprovals('ctm-2', { status: 'pending' }).map((item) => item.approvalId),
      ['approval-2-newer'], 'resolving the older request leaves the newer request pending');
  } finally {
    closeTempDb(dir);
  }
});

test('boot reconciliation expires only shadow approvals from an earlier process epoch', () => {
  const dir = initTempDb();
  try {
    for (const approval of [
      { approvalId: 'shadow:old-session:old-fingerprint', ctmSessionId: 'ctm-old', requestedAtMs: 100 },
      { approvalId: 'shadow:new-session:new-fingerprint', ctmSessionId: 'ctm-new', requestedAtMs: 300 },
      { approvalId: 'memda:perm-live', ctmSessionId: 'ctm-memda', requestedAtMs: 100 },
      { approvalId: 'provider:native-live', ctmSessionId: 'ctm-provider', requestedAtMs: 100 },
    ]) {
      db.upsertRuntimeApproval({ ...approval, status: 'pending' });
    }

    const result = db.expirePendingShadowRuntimeApprovalsBefore(200, 250);
    assert.deepEqual(result, { expired: 1, cutoffMs: 200, resolvedAtMs: 250 });
    assert.equal(db.listRuntimeApprovals('ctm-old')[0].status, 'expired');
    assert.equal(db.listRuntimeApprovals('ctm-old')[0].resolvedAtMs, 250);
    assert.equal(db.listRuntimeApprovals('ctm-new')[0].status, 'pending');
    assert.equal(db.listRuntimeApprovals('ctm-memda')[0].status, 'pending');
    assert.equal(db.listRuntimeApprovals('ctm-provider')[0].status, 'pending');

    assert.deepEqual(
      db.expirePendingShadowRuntimeApprovalsBefore(200, 300),
      { expired: 0, cutoffMs: 200, resolvedAtMs: 300 },
      'the cleanup is idempotent',
    );
  } finally {
    closeTempDb(dir);
  }
});

test('journal-first insert preserves the minimized envelope without overwriting a duplicate id', () => {
  const dir = initTempDb();
  try {
    const first = db.insertRuntimeInputEnvelopeIfAbsent({
      inputId: 'memda:stable', ctmSessionId: 'ctm-journal', text: 'original',
      result: 'received', resultReason: 'lane_received', metadata: { text_hash: 'one' },
    });
    const duplicate = db.insertRuntimeInputEnvelopeIfAbsent({
      inputId: 'memda:stable', ctmSessionId: 'ctm-journal', text: 'different',
      result: 'received', resultReason: 'lane_received', metadata: { text_hash: 'two' },
    });
    assert.equal(first.inserted, true);
    assert.equal(duplicate.inserted, false);
    assert.equal(duplicate.envelope.text, '');
    assert.deepEqual(duplicate.envelope.metadata, {});
  } finally {
    closeTempDb(dir);
  }
});
