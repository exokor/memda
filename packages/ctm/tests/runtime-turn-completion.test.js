'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  runtimeTurnDbStatusForCompletion,
  completeRuntimeTurnRecord,
  closeTerminalGoalRuntimeTurns,
} = require('../lib/runtime-turn-completion');

test('runtime turn completion maps work statuses to durable DB statuses', () => {
  assert.equal(runtimeTurnDbStatusForCompletion('completed'), 'closed');
  assert.equal(runtimeTurnDbStatusForCompletion('read_only'), 'closed');
  assert.equal(runtimeTurnDbStatusForCompletion('blocked'), 'closed');
  assert.equal(runtimeTurnDbStatusForCompletion('no_change'), 'closed');
  assert.equal(runtimeTurnDbStatusForCompletion('cancelled'), 'cancelled');
  assert.equal(runtimeTurnDbStatusForCompletion('failed'), 'failed');
});

test('runtime turn completion persists terminal state with rich metadata', () => {
  const calls = [];
  const db = {
    getRuntimeTurn() {
      return { metadata: { routeSource: 'session_override' } };
    },
    upsertRuntimeTurn(turn) {
      calls.push(turn);
      return { ok: true, ...turn };
    },
  };

  const result = completeRuntimeTurnRecord(db, {
    ctmSessionId: 'ctm-1',
    agentSessionId: 'agent-1',
    turnId: 'turn-1',
    status: 'read_only',
    summary: 'read_only_answer: workspace mismatch',
    closedAtMs: 1234,
  });

  assert.equal(result.status, 'closed');
  assert.equal(result.closedAtMs, 1234);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].metadata, {
    routeSource: 'session_override',
    completionStatus: 'read_only',
    completionSummary: 'read_only_answer: workspace mismatch',
  });
});

test('runtime turn completion ignores incomplete records', () => {
  const db = {
    upsertRuntimeTurn() {
      throw new Error('should not be called');
    },
  };

  assert.equal(completeRuntimeTurnRecord(db, { ctmSessionId: 'ctm-1' }), null);
  assert.equal(completeRuntimeTurnRecord(db, { turnId: 'turn-1' }), null);
});

test('terminal statuses win over an active goal projection', () => {
  const active = { goalProjection: { status: 'active' } };
  assert.equal(runtimeTurnDbStatusForCompletion('failed', active), 'failed');
  assert.equal(runtimeTurnDbStatusForCompletion('error', active), 'failed');
  assert.equal(runtimeTurnDbStatusForCompletion('cancelled', active), 'cancelled');
  assert.equal(runtimeTurnDbStatusForCompletion('completed', active), 'open');
});

test('failed completion with an active owning goal closes the turn', () => {
  const calls = [];
  const db = { upsertRuntimeTurn(turn) { calls.push(turn); return { ...turn }; } };
  const goalProjection = { status: 'active', goalId: 'g1', activationTurnId: 'turn-1' };
  completeRuntimeTurnRecord(db, {
    ctmSessionId: 'ctm-1', turnId: 'turn-1', status: 'failed', closedAtMs: 99, goalProjection,
  });
  assert.equal(calls[0].status, 'failed');
  assert.equal(calls[0].closedAtMs, 99);
  assert.equal(calls[0].metadata.completionStatus, 'failed');
  completeRuntimeTurnRecord(db, { ctmSessionId: 'ctm-1', turnId: 'turn-2', status: 'failed', goalProjection: { status: 'active', goalId: 'g1' } });
  assert.ok(calls[1].closedAtMs > 0);
  completeRuntimeTurnRecord(db, { ctmSessionId: 'ctm-1', turnId: 'turn-1', status: 'completed', goalProjection });
  assert.equal(calls[2].status, 'open');
  assert.equal(calls[2].closedAtMs, 0);
  assert.equal(calls[2].metadata.completionStatus, 'attempt_finished');
});

// A goal cancelled/completed by a DIFFERENT
// request than the one holding its runtime turn open must have that turn
// re-closed. closeTerminalGoalRuntimeTurns is the backstop called from
// server.js's onGoalChanged.
function fakeTurnDb(rows) {
  const upserts = [];
  return {
    rows,
    upserts,
    getRuntimeTurn(ctmSessionId, turnId) {
      return rows.find((row) => row.ctmSessionId === ctmSessionId && row.turnId === turnId) || null;
    },
    upsertRuntimeTurn(turn) {
      upserts.push(turn);
      const existing = rows.find((row) => row.ctmSessionId === turn.ctmSessionId && row.turnId === turn.turnId);
      const merged = { ...(existing || {}), ...turn };
      if (existing) Object.assign(existing, merged);
      else rows.push(merged);
      return merged;
    },
  };
}

test('closeTerminalGoalRuntimeTurns closes an open turn left behind by a cancelled goal', () => {
  const db = fakeTurnDb([
    { ctmSessionId: 'ctm-1', turnId: 'turn-1', status: 'open', closedAtMs: 0 },
  ]);
  const goal = {
    goalId: 'goal-1', status: 'cancelled',
    currentActivationTurnId: 'turn-1', sourceRuntimeTurnId: 'turn-1',
  };

  const closed = closeTerminalGoalRuntimeTurns(db, 'ctm-1', goal);

  assert.equal(closed.length, 1);
  assert.equal(db.upserts.length, 1, 'currentActivationTurnId === sourceRuntimeTurnId must only be closed once');
  const row = db.getRuntimeTurn('ctm-1', 'turn-1');
  assert.equal(row.status, 'cancelled');
  assert.ok(row.closedAtMs > 0);
});

test('closeTerminalGoalRuntimeTurns closes both the activation and source turn when they differ', () => {
  const db = fakeTurnDb([
    { ctmSessionId: 'ctm-1', turnId: 'turn-source', status: 'open', closedAtMs: 0 },
    { ctmSessionId: 'ctm-1', turnId: 'turn-activation', status: 'open', closedAtMs: 0 },
  ]);
  const goal = {
    goalId: 'goal-1', status: 'completed',
    currentActivationTurnId: 'turn-activation', sourceRuntimeTurnId: 'turn-source',
  };

  closeTerminalGoalRuntimeTurns(db, 'ctm-1', goal);

  assert.equal(db.getRuntimeTurn('ctm-1', 'turn-source').status, 'closed');
  assert.equal(db.getRuntimeTurn('ctm-1', 'turn-activation').status, 'closed');
});

test('closeTerminalGoalRuntimeTurns is idempotent: a second call on an already-closed row is a no-op', () => {
  const db = fakeTurnDb([
    { ctmSessionId: 'ctm-1', turnId: 'turn-1', status: 'open', closedAtMs: 0 },
  ]);
  const goal = { goalId: 'goal-1', status: 'cancelled', currentActivationTurnId: 'turn-1' };

  closeTerminalGoalRuntimeTurns(db, 'ctm-1', goal);
  assert.equal(db.upserts.length, 1);
  const firstClosedAtMs = db.getRuntimeTurn('ctm-1', 'turn-1').closedAtMs;

  const secondRun = closeTerminalGoalRuntimeTurns(db, 'ctm-1', goal);
  assert.equal(secondRun.length, 0, 'a row that is no longer open must not be touched again');
  assert.equal(db.upserts.length, 1, 'no second write happened');
  assert.equal(db.getRuntimeTurn('ctm-1', 'turn-1').closedAtMs, firstClosedAtMs);
});

test('closeTerminalGoalRuntimeTurns never touches a row that is already terminal for an unrelated reason', () => {
  const db = fakeTurnDb([
    { ctmSessionId: 'ctm-1', turnId: 'turn-1', status: 'failed', closedAtMs: 500 },
  ]);
  const goal = { goalId: 'goal-1', status: 'cancelled', currentActivationTurnId: 'turn-1' };

  const closed = closeTerminalGoalRuntimeTurns(db, 'ctm-1', goal);

  assert.equal(closed.length, 0);
  assert.equal(db.upserts.length, 0);
  assert.equal(db.getRuntimeTurn('ctm-1', 'turn-1').status, 'failed');
  assert.equal(db.getRuntimeTurn('ctm-1', 'turn-1').closedAtMs, 500);
});

test('closeTerminalGoalRuntimeTurns leaves an active goal\'s turn untouched (not terminal)', () => {
  const db = fakeTurnDb([
    { ctmSessionId: 'ctm-1', turnId: 'turn-1', status: 'open', closedAtMs: 0 },
  ]);
  const goal = { goalId: 'goal-1', status: 'active', currentActivationTurnId: 'turn-1' };

  const closed = closeTerminalGoalRuntimeTurns(db, 'ctm-1', goal);

  assert.equal(closed.length, 0);
  assert.equal(db.getRuntimeTurn('ctm-1', 'turn-1').status, 'open');
});

test('closeTerminalGoalRuntimeTurns leaves a blocked/paused goal\'s turn untouched (can still resume)', () => {
  const db = fakeTurnDb([
    { ctmSessionId: 'ctm-1', turnId: 'turn-1', status: 'open', closedAtMs: 0 },
  ]);
  assert.equal(closeTerminalGoalRuntimeTurns(db, 'ctm-1', { status: 'blocked', currentActivationTurnId: 'turn-1' }).length, 0);
  assert.equal(closeTerminalGoalRuntimeTurns(db, 'ctm-1', { status: 'paused', currentActivationTurnId: 'turn-1' }).length, 0);
  assert.equal(db.getRuntimeTurn('ctm-1', 'turn-1').status, 'open');
});
