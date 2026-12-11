'use strict';

// lib/db-owner-worker-client.js's [db-owner-late] line must say whether the request ever
// started. Before this, a request that timed out before the worker dequeued it printed its
// WHOLE span as `serviceMs` with `queueMs=0` — the same shape a genuinely slow running op
// produced. That labelling hid requests that never started at all: a never-started request
// now prints `started=0 queueMs=<span> serviceMs=0`, and a
// started one keeps today's fields and appends `started=1`.
//
// Pure unit test: createDbOwnerWorkerClient's constructor spawns nothing, so the private
// timeout bookkeeping can be driven directly instead of through a live worker thread.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');

function lateClient() {
  const lines = [];
  const worker = createDbOwnerWorkerClient({
    dbPath: '/data/task-manager.db',
    logger: { warn: (m) => lines.push(String(m)), log() {}, error() {} },
  });
  return { worker, lines };
}

test('a request that never started reports its whole span as queue time, serviceMs=0', () => {
  const { worker, lines } = lateClient();
  const enqueuedAt = Date.now() - 40;
  const timedOutAt = Date.now() - 10;
  worker._recordTimedOut(11, {
    op: 'drain', action: '-', enqueuedAt, startedAt: 0, timedOutAt,
  });
  worker._logLateCompletion({ requestId: 11, error: { code: 'CTM_DB_OWNER_REQUEST_CANCELLED' } });
  worker._logLateCompletion({ requestId: 11, error: { code: 'CTM_DB_OWNER_REQUEST_CANCELLED' } });

  const late = lines.filter((l) => l.startsWith('[db-owner-late]'));
  assert.equal(late.length, 1, 'exactly one late line per timed-out request — the record is consumed');
  assert.match(late[0],
    /^\[db-owner-late\] writer=base op=drain action=- started=0 queueMs=\d+ serviceMs=0 lateByMs=\d+ result=error:CTM_DB_OWNER_REQUEST_CANCELLED$/);
  const queue = Number(late[0].match(/queueMs=(\d+)/)[1]);
  assert.ok(queue >= 30, `queueMs ${queue} carries the whole enqueue→timeout span for a request that never started`);
});

test('a request that started keeps today\'s numbers and appends started=1', () => {
  const { worker, lines } = lateClient();
  const enqueuedAt = Date.now() - 40;
  const startedAt = enqueuedAt + 5;
  const timedOutAt = Date.now() - 10;
  worker._recordTimedOut(12, {
    op: 'runDbMutation', action: 'upsertRuntimeApproval', enqueuedAt, startedAt, timedOutAt,
  });
  worker._logLateCompletion({ requestId: 12, result: {} });

  const late = lines.filter((l) => l.startsWith('[db-owner-late]'));
  assert.equal(late.length, 1);
  assert.match(late[0],
    /^\[db-owner-late\] writer=base op=runDbMutation action=upsertRuntimeApproval serviceMs=\d+ queueMs=\d+ lateByMs=\d+ result=ok started=1$/);
  // serviceMs is measured from the worker 'started' stamp; queueMs from enqueue→start.
  const service = Number(late[0].match(/serviceMs=(\d+)/)[1]);
  const queue = Number(late[0].match(/queueMs=(\d+)/)[1]);
  assert.ok(service >= 10, `serviceMs ${service} reflects that the op ran for the whole late window`);
  assert.equal(queue, 5, 'queueMs stays enqueue→start for a request that did start');
});

test('a response for a request that never timed out logs nothing', () => {
  const { worker, lines } = lateClient();
  worker._logLateCompletion({ requestId: 99, result: {} });
  assert.deepEqual(lines, []);
});
