'use strict';

// Regression test: the message-backfill job cascaded from conversation-import on
// the DEFAULT check (any numeric field > 0), so an idle import scan — which still reports
// total/scanned > 0 for sessions already on disk but imported 0 — re-triggered a backfill
// on nearly every tick, repeatedly churning the db-owner worker + write lock.
// The fix gates the cascade on `imported > 0`. This pins that gate deterministically by
// driving _checkCascades directly (no timers, no flakiness).

const { test } = require('node:test');
const assert = require('node:assert');
const { Scheduler } = require('../lib/scheduler');

function buildScheduler() {
  const s = new Scheduler({ tickMs: 100000 }); // large tick; we never start() so nothing auto-runs
  s.register({ name: 'conversation-import', intervalMs: 1e9, startDelayMs: 1e9, run: () => ({}) });
  s.register({
    name: 'message-backfill',
    intervalMs: 1e9,
    startDelayMs: 1e9, // initial nextEligibleAt is far in the future
    cascadeFrom: ['conversation-import'],
    cascadeCheck: (result) => Number(result && result.imported) > 0, // mirrors session-jobs.js
    run: () => ({}),
  });
  return s;
}

test('idle import (imported=0) does NOT cascade message-backfill', () => {
  const s = buildScheduler();
  const before = s.getState('message-backfill').nextEligibleAt;
  // An import scan that found sessions on disk but imported nothing new.
  s._checkCascades('conversation-import', { imported: 0, total: 5, scanned: 5, candidates: 0, failed: 0 });
  assert.strictEqual(s.getState('message-backfill').nextEligibleAt, before,
    'a non-productive import must not make backfill eligible');
});

test('productive import (imported>0) DOES cascade message-backfill', () => {
  const s = buildScheduler();
  s._checkCascades('conversation-import', { imported: 2, total: 5, scanned: 5 });
  assert.ok(s.getState('message-backfill').nextEligibleAt <= Date.now() + 50,
    'a productive import must make backfill immediately eligible');
});

test('default cascade check would have fired on idle import (proves the gate matters)', () => {
  // Sanity: without the custom cascadeCheck, total>0 alone triggers — the bug we fixed.
  const s = new Scheduler({ tickMs: 100000 });
  s.register({ name: 'conversation-import', intervalMs: 1e9, startDelayMs: 1e9, run: () => ({}) });
  s.register({ name: 'naive-backfill', intervalMs: 1e9, startDelayMs: 1e9, cascadeFrom: ['conversation-import'], run: () => ({}) });
  s._checkCascades('conversation-import', { imported: 0, total: 5 });
  assert.ok(s.getState('naive-backfill').nextEligibleAt <= Date.now() + 50,
    'default check fires on total>0 — this is the storm the gate prevents');
});
