'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const registry = require('../public/js/memda-history-request-registry');

function registerHistoryOperation(state, spec) {
  return registry.registerHistoryOperation(state, spec).operation;
}

function historySpec(overrides = {}) {
  return {
    sessionId: 'session-1',
    timelineIdentity: 'timeline-1',
    lane: 'history',
    mode: 'replace',
    transport: 'websocket',
    cursor: null,
    requestedGeneration: 7,
    requestedOrderingGeneration: 3,
    newCycle: true,
    startedAt: 100,
    ...overrides,
  };
}

function v3Reply(operation, overrides = {}) {
  return {
    sessionId: operation.sessionId,
    historyContractVersion: 3,
    historyRequestId: operation.requestId,
    historyCycleId: operation.cycleId,
    historyMode: operation.mode,
    requestedCursor: operation.cursor,
    requestedGeneration: operation.requestedGeneration,
    requestedOrderingGeneration: operation.requestedOrderingGeneration,
    ...overrides,
  };
}

test('each transport operation receives a fresh monotonic request id', () => {
  const state = registry.createHistoryRegistryState();
  const first = registerHistoryOperation(state, historySpec());
  const second = registerHistoryOperation(state, historySpec({ newCycle: true }));

  assert.equal(first.requestId, 1);
  assert.equal(second.requestId, 2);
  assert.equal(first.status, 'superseded');
  assert.equal(second.status, 'pending');
});

test('same-lane dispatch supersedes the old owner even when mode is unchanged', () => {
  const state = registry.createHistoryRegistryState();
  const first = registerHistoryOperation(state, historySpec({
    lane: 'older', mode: 'prepend', cursor: 'cursor-a', newCycle: false,
  }));
  const second = registerHistoryOperation(state, historySpec({
    lane: 'older', mode: 'prepend', cursor: 'cursor-b', newCycle: false,
  }));

  assert.equal(first.status, 'superseded');
  assert.equal(state.activeRequestByLane.older, second.requestId);
  const stale = registry.admitHistoryReply(state, {
    historyRequestId: first.requestId,
    mode: 'prepend',
  });
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, 'request_superseded');
});

test('older and newer lanes remain independently owned in one cycle', () => {
  const state = registry.createHistoryRegistryState();
  const base = registerHistoryOperation(state, historySpec());
  registry.transitionHistoryOperation(state, base.requestId, 'succeeded', 'loaded', 110);
  const older = registerHistoryOperation(state, historySpec({
    lane: 'older', mode: 'prepend', cursor: 'older', newCycle: false,
  }));
  const newer = registerHistoryOperation(state, historySpec({
    lane: 'newer', mode: 'newer', cursor: 'newer', newCycle: false,
  }));

  assert.equal(older.cycleId, newer.cycleId);
  assert.equal(state.activeRequestByLane.older, older.requestId);
  assert.equal(state.activeRequestByLane.newer, newer.requestId);
});

test('a new cycle supersedes pending pagination from the old cycle', () => {
  const state = registry.createHistoryRegistryState();
  registerHistoryOperation(state, historySpec());
  const older = registerHistoryOperation(state, historySpec({
    lane: 'older', mode: 'prepend', newCycle: false,
  }));
  const replacement = registerHistoryOperation(state, historySpec({ newCycle: true }));

  assert.equal(older.status, 'superseded');
  assert.equal(replacement.cycleId, older.cycleId + 1);
  assert.equal(state.activeRequestByLane.older, null);
});

test('version 3 admission validates the full immutable request contract', () => {
  const state = registry.createHistoryRegistryState();
  const operation = registerHistoryOperation(state, historySpec());

  assert.deepEqual(registry.admitHistoryReply(state, v3Reply(operation)), {
    accepted: true,
    reason: 'accepted',
    legacy: false,
    operation,
  });
  const wrongCursor = registry.admitHistoryReply(state, v3Reply(operation, {
    requestedCursor: 'wrong',
  }));
  assert.equal(wrongCursor.accepted, false);
  assert.equal(wrongCursor.reason, 'cursor_mismatch');
  assert.equal(operation.status, 'pending');
});

test('timeline mismatch is rejected before an owned reply can reduce history', () => {
  const state = registry.createHistoryRegistryState();
  const operation = registerHistoryOperation(state, {
    sessionId: 'session-1',
    timelineIdentity: 'timeline-a',
    lane: 'history',
    mode: 'replace',
    newCycle: true,
  });
  const reply = v3Reply(operation, {
    timeline: { identity: 'timeline-b' },
  });

  const admission = registry.admitHistoryReply(state, reply);
  assert.equal(admission.accepted, false);
  assert.equal(admission.reason, 'timeline_mismatch');
  assert.equal(operation.status, 'pending');
});

test('legacy replies are admitted only by exact unique pending id', () => {
  const state = registry.createHistoryRegistryState();
  const operation = registerHistoryOperation(state, historySpec());

  const admitted = registry.admitHistoryReply(state, {
    historyRequestId: operation.requestId,
    mode: operation.mode,
  });
  assert.equal(admitted.accepted, true);
  assert.equal(admitted.legacy, true);

  const missing = registry.admitHistoryReply(state, { mode: operation.mode });
  assert.equal(missing.accepted, false);
  assert.equal(missing.reason, 'request_id_missing');
});

test('terminal transitions are exact and duplicate delivery is a no-op', () => {
  const state = registry.createHistoryRegistryState();
  const operation = registerHistoryOperation(state, historySpec());
  assert.equal(registry.transitionHistoryOperation(
    state, operation.requestId, 'succeeded', 'loaded', 120,
  ).changed, true);
  assert.equal(registry.transitionHistoryOperation(
    state, operation.requestId, 'failed', 'late-error', 130,
  ).changed, false);
  assert.equal(operation.status, 'succeeded');
  assert.equal(operation.completedAt, 120);

  const duplicate = registry.admitHistoryReply(state, v3Reply(operation));
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.reason, 'request_duplicate');
});

test('an old timeout cannot release the newer lane owner', () => {
  const state = registry.createHistoryRegistryState();
  const first = registerHistoryOperation(state, historySpec({ newCycle: false }));
  const second = registerHistoryOperation(state, historySpec({ newCycle: false }));

  assert.equal(registry.transitionHistoryOperation(
    state, first.requestId, 'timed_out', 'deadline', 120,
  ).changed, false);
  assert.equal(state.activeRequestByLane.history, second.requestId);
  assert.equal(second.status, 'pending');
});

test('terminal retention never evicts pending operations', () => {
  const state = registry.createHistoryRegistryState({ terminalRetention: 2 });
  const pending = registerHistoryOperation(state, historySpec());
  for (let index = 0; index < 4; index += 1) {
    const operation = registerHistoryOperation(state, historySpec({
      lane: index % 2 ? 'older' : 'newer',
      mode: index % 2 ? 'prepend' : 'newer',
      newCycle: false,
    }));
    registry.transitionHistoryOperation(state, operation.requestId, 'succeeded', 'done', 200 + index);
  }

  assert.equal(state.requestsById.has(pending.requestId), true);
  const terminal = Array.from(state.requestsById.values()).filter((item) => item.status !== 'pending');
  assert.equal(terminal.length, 2);
});

test('history operation request contract cannot be mutated after registration', () => {
  const state = registry.createHistoryRegistryState();
  const operation = registerHistoryOperation(state, historySpec());

  assert.throws(() => { operation.cursor = 'mutated'; }, TypeError);
  assert.throws(() => { operation.cycleId = 99; }, TypeError);
  assert.equal(operation.cursor, null);
  assert.equal(operation.cycleId, 1);
});

test('repair replies require exact positive active ownership', () => {
  const state = registry.createRepairRegistryState();
  const operation = registry.registerRepairOperation(state, {
    sessionId: 'session-1', requestedGeneration: 7, startedAt: 100,
  });

  for (const requestId of [undefined, 0, operation.requestId + 1]) {
    const result = registry.admitRepairReply(state, { requestId });
    assert.equal(result.accepted, false);
    assert.equal(operation.status, 'pending');
    assert.equal(state.activeRequestId, operation.requestId);
  }

  const owned = registry.admitRepairReply(state, { requestId: operation.requestId });
  assert.equal(owned.accepted, true);
  assert.equal(owned.operation, operation);
});

test('a newer repair supersedes the old repair without sharing its deadline', () => {
  const state = registry.createRepairRegistryState();
  const first = registry.registerRepairOperation(state, {
    sessionId: 'session-1', requestedGeneration: 7,
  });
  const second = registry.registerRepairOperation(state, {
    sessionId: 'session-1', requestedGeneration: 8,
  });

  assert.equal(first.status, 'superseded');
  assert.equal(first.deadlineKey, `history-reproject:${first.requestId}`);
  assert.equal(second.deadlineKey, `history-reproject:${second.requestId}`);
  assert.notEqual(first.deadlineKey, second.deadlineKey);
});

test('history registration reports every superseded operation for deadline cleanup', () => {
  const state = registry.createHistoryRegistryState();
  const first = registry.registerHistoryOperation(state, historySpec({
    lane: 'older', mode: 'prepend', cursor: 'cursor-a', newCycle: false,
  })).operation;

  const result = registry.registerHistoryOperation(state, historySpec({
    lane: 'older', mode: 'prepend', cursor: 'cursor-b', newCycle: false,
  }));

  assert.equal(result.operation.requestId, first.requestId + 1);
  assert.deepEqual(result.superseded.map((operation) => operation.requestId), [first.requestId]);
  assert.equal(result.superseded[0].status, 'superseded');
});

test('history terminal transitions report released lanes and pruned ids', () => {
  const state = registry.createHistoryRegistryState({ terminalRetention: 0 });
  const operation = registry.registerHistoryOperation(state, historySpec()).operation;

  const result = registry.transitionHistoryOperation(
    state, operation.requestId, 'succeeded', 'loaded', 120,
  );

  assert.equal(result.changed, true);
  assert.equal(result.operation.status, 'succeeded');
  assert.equal(result.releasedLane, 'history');
  assert.deepEqual(result.prunedRequestIds, [operation.requestId]);
  assert.equal(state.requestsById.has(operation.requestId), false);
});
