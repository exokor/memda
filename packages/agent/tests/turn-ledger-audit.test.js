'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createTurnLedgerStore } = require('../coding/turn-ledger/store');
const {
  auditTurnLedger,
  compareLegacyProjection,
} = require('../coding/turn-ledger/audit');

function seededStore(db, now = () => '2026-08-30T20:00:00.000Z') {
  let id = 0;
  return createTurnLedgerStore({ db, now, idFactory: () => `audit-${++id}` });
}

test('integrity audit proves canonical snapshot/event/hash invariants and stale outbox health', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = seededStore(db);
  await store.appendEvent({ sessionId: 's1', turnId: 't1', type: 'turn.accepted', payload: { mode: 'agentic' } });
  await store.appendEvent({ sessionId: 's1', turnId: 't1', type: 'message.user.created', payload: { messageId: 'u1', text: 'publish' } });
  await store.appendEvent({ sessionId: 's1', turnId: 't1', type: 'message.assistant.completed', payload: { messageId: 'a1', author: 'model', text: 'Push was blocked; the site is not live.' } });
  await store.appendEvent({ sessionId: 's1', turnId: 't1', type: 'turn.completed', payload: { answerMessageId: 'a1', outcome: 'delivered_unverified' } });

  const healthy = auditTurnLedger(db, { now: '2026-08-30T20:00:01.000Z', staleOutboxMs: 30_000 });
  assert.equal(healthy.ok, true);
  assert.equal(healthy.summary.snapshots, 1);
  assert.equal(healthy.summary.pendingOutbox, 4);
  assert.equal(healthy.summary.staleOutbox, 0);

  db.prepare('UPDATE turn_snapshots SET last_seq = 3, snapshot_hash = ? WHERE session_id = ? AND turn_id = ?')
    .run('tampered', 's1', 't1');
  db.prepare('UPDATE turn_event_outbox SET created_at = ? WHERE delivered_at IS NULL')
    .run('2026-08-30T19:58:00.000Z');
  const unhealthy = auditTurnLedger(db, { now: '2026-08-30T20:00:01.000Z', staleOutboxMs: 30_000 });
  assert.equal(unhealthy.ok, false);
  assert.deepEqual(new Set(unhealthy.issues.map(issue => issue.code)), new Set([
    'snapshot_column_sequence_mismatch',
    'snapshot_event_sequence_mismatch',
    'snapshot_hash_mismatch',
    'stale_transport_outbox',
  ]));
});

test('shadow parity flags the live contradictory terminal and stuck generating projection', () => {
  const snapshot = {
    sessionId: 'session-redacted',
    turnId: 'prompt-redacted',
    state: 'failed',
    lastSeq: 8,
    messages: {},
    tools: {},
    facts: [{ type: 'external_action.recorded', payload: { kind: 'git_push', status: 'blocked' } }],
    terminal: { status: 'failed', reason: 'agent_finished_without_answer', hasAnswer: false },
  };
  const legacyRecords = [{
    type: 'memda_part',
    partType: 'turn_terminal',
    data: { status: 'completed', outcome: 'delivered_unverified', hasAnswer: false },
  }, {
    type: 'memda_part',
    partType: 'progress',
    data: { generating: true },
  }];

  const parity = compareLegacyProjection(snapshot, legacyRecords);
  assert.equal(parity.ok, false);
  assert.deepEqual(new Set(parity.contradictions.map(item => item.code)), new Set([
    'external_action_count_contradiction',
    'legacy_completed_without_answer',
    'terminal_status_contradiction',
    'stuck_generating_after_terminal',
  ]));
});

test('shadow parity accepts a matching completed answer identity', () => {
  const snapshot = {
    sessionId: 's1',
    turnId: 't1',
    state: 'completed',
    lastSeq: 4,
    lastModelAnswerId: 'a1',
    messages: { a1: { role: 'assistant', author: 'model', text: 'Done.' } },
    tools: {},
    facts: [],
    terminal: { status: 'completed', answerMessageId: 'a1', changedFiles: ['index.html'] },
  };
  const parity = compareLegacyProjection(snapshot, [{
    type: 'assistant',
    uuid: 'a1',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
  }, {
    type: 'memda_part',
    partType: 'turn_terminal',
    data: { status: 'completed', hasAnswer: true, answerMessageId: 'a1', changedFiles: ['index.html'] },
  }]);
  assert.equal(parity.ok, true);
  assert.deepEqual(parity.contradictions, []);
});
