'use strict';

// The PreToolUse path (lib/api/permissions.js → lib/lead-work-tracker.js `_delegationFromDb`)
// ran a FULL `worker_sessions` scan for every tool call of every session in the fleet — a
// main-thread block on the hub's hot path. lets the scan result be reused
// while it is younger than 500 ms: a lead's next tool call is far enough apart that a freshly
// launched worker is still discovered in the same turn, while a burst of hook calls shares one read.
//
// The clock is injected (`configure({ now })`) — no wall-clock asserts: every assertion here is
// about call counts and memo age, driven by an explicit clock.

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const tracker = require('../lib/lead-work-tracker');

const LEAD = 'lead-session-1';
const T0 = Date.parse('2026-01-01T00:00:00.000Z');

function workerRow(parentId, createdAtMs) {
  return { parent_ctm_session_id: parentId, created_at: new Date(createdAtMs).toISOString() };
}

function install({ rows = [], fail = false, now = () => T0 } = {}) {
  const calls = { list: 0 };
  tracker.configure({
    now,
    dbModule: {
      listLiveWorkerSessions() {
        calls.list += 1;
        if (fail) throw new Error('worker_sessions read failed');
        return rows;
      },
    },
  });
  return calls;
}

afterEach(() => { tracker._resetForTest(); });

describe('lead-work-tracker reuses a live-worker list younger than 500 ms', () => {
  test('10 PreToolUse snapshots within 500 ms run one listLiveWorkerSessions', () => {
    let now = T0;
    const rows = [workerRow(LEAD, T0)]; // launched at the prompt boundary
    const calls = install({ rows, now: () => now });
    tracker.notePrompt(LEAD);

    const answers = [];
    for (let i = 0; i < 10; i += 1) {
      now += 40; // 10 calls span 400 ms — inside the 500 ms window
      answers.push(tracker.snapshot(LEAD).promptHasDelegation);
    }

    assert.deepEqual(answers, Array(10).fill(true), 'every snapshot sees the same-turn delegation');
    assert.equal(calls.list, 1, 'ten hook calls must share ONE worker_sessions scan');
  });

  test('a read older than 500 ms is re-taken', () => {
    let now = T0;
    const calls = install({ rows: [workerRow(LEAD, T0)], now: () => now });
    tracker.notePrompt(LEAD);

    assert.equal(tracker.snapshot(LEAD).promptHasDelegation, true);
    assert.equal(calls.list, 1);

    now += 499; // still fresh
    tracker.snapshot(LEAD);
    assert.equal(calls.list, 1, 'under the TTL the scan is reused');

    now += 2; // 501 ms after the last read
    tracker.snapshot(LEAD);
    assert.equal(calls.list, 2, 'past the TTL the ledger is re-read');

    now += 1000;
    tracker.snapshot(LEAD);
    assert.equal(calls.list, 3, 'and again on the next stale call');
  });

  test('one memo serves every session (the scan is fleet-wide, not per session)', () => {
    let now = T0;
    const calls = install({ rows: [workerRow(LEAD, T0)], now: () => now });
    tracker.notePrompt(LEAD);
    tracker.notePrompt('lead-session-2');

    assert.equal(tracker.snapshot(LEAD).promptHasDelegation, true);
    now += 10;
    assert.equal(tracker.snapshot('lead-session-2').promptHasDelegation, false, 'a different lead has no worker row');
    assert.equal(calls.list, 1, 'both sessions shared the one scan');
  });

  test('a worker launched after the memoized read is seen on the next call past the TTL', () => {
    let now = T0;
    const rows = [];
    const calls = install({ rows, now: () => now });
    tracker.notePrompt(LEAD);

    assert.equal(tracker.snapshot(LEAD).promptHasDelegation, false);
    assert.equal(calls.list, 1);

    rows.push(workerRow(LEAD, T0 + 1)); // a worker launches mid-turn
    now += 600;
    assert.equal(tracker.snapshot(LEAD).promptHasDelegation, true, 'the next fresh read discovers it');
    assert.equal(calls.list, 2);
  });

  test('a throwing ledger read is never memoized (and answers "unknown")', () => {
    let now = T0;
    const calls = install({ rows: [], fail: true, now: () => now });
    tracker.notePrompt(LEAD);

    assert.equal(tracker.snapshot(LEAD).promptHasDelegation, false);
    assert.equal(tracker.snapshot(LEAD).promptHasDelegation, false);
    assert.equal(calls.list, 2, 'a failed read must be retried on the next call, never cached as an answer');
  });

  test('_resetForTest() drops the memo (no cross-test leak)', () => {
    const now = () => T0;
    let calls = install({ rows: [workerRow(LEAD, T0)], now });
    tracker.notePrompt(LEAD);
    tracker.snapshot(LEAD);
    assert.equal(calls.list, 1);

    tracker._resetForTest();
    calls = install({ rows: [workerRow(LEAD, T0)], now });
    tracker.notePrompt(LEAD);
    tracker.snapshot(LEAD);
    assert.equal(calls.list, 1, 'the fresh configuration starts with an empty memo');
  });

  test('a dbModule without listLiveWorkerSessions is not a delegation source', () => {
    tracker.configure({ now: () => T0, dbModule: {} });
    tracker.notePrompt(LEAD);
    assert.equal(tracker.snapshot(LEAD).promptHasDelegation, false);
  });
});
