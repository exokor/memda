'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createReadPoolClient } = require('../lib/read-pool-client');

const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function block(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return source.slice(start, end);
}

test('idle heartbeat consumes only dirty ids and never enumerates all sessions directly', () => {
  const heartbeat = block(
    'function _runLiveStatusHeartbeat() {',
    "\n_perfTracker.namedInterval('timer:live-status-heartbeat'",
  );
  assert.match(heartbeat, /_heartbeatDirtyQueue\.takeBatch/);
  assert.doesNotMatch(heartbeat, /Array\.from\(sessions\.values\(\)\)/);
  assert.match(heartbeat, /const snapshot = batch\.ids\.map/);
  assert.match(heartbeat, /_heartbeatDirtyQueue\.requeue\(batch\.ids\)/);
});

test('idle keepalive is metadata-only', () => {
  const delivery = block(
    'function _heartbeatClientDeliveryState(client) {',
    '\nfunction _sendHeartbeatToClient(',
  );
  const sandbox = {
    Map,
    WeakMap,
    _heartbeatClientDelivery: new WeakMap(),
    _HEARTBEAT_KEEPALIVE_MS: 9000,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${delivery}\nthis.plan = _heartbeatDeliveryPlan;`, sandbox);
  const plan = sandbox.plan({}, new Map(), null, 10_000);
  assert.equal(plan.metadataOnly, true);
  assert.deepEqual(Array.from(plan.rows), []);
});

test('token, lifecycle, approval-through-lifecycle, and both PTY paths mark a dirty session', () => {
  const marks = source.match(/_markHeartbeatDirty\(session\)/g) || [];
  assert.ok(marks.length >= 5, 'central lifecycle plus both PTY feeds must publish dirty hints');
  const token = block('function _rememberTokenSummary(', '\n// never compute');
  assert.match(token, /_markHeartbeatDirty\(s\)/);
});

test('heartbeat delta serialization returns final transfer bytes from the read service', async () => {
  const pool = createReadPoolClient({ size: 2, requestTimeoutMs: 10_000 });
  try {
    await pool.start();
    const result = await pool.request('serializeHeartbeatDelta', {
      rows: [{ id: 's', status: 'running' }],
      now: 123,
      metadataOnly: false,
    });
    assert.ok(Buffer.isBuffer(result.__resultBuffer));
    assert.deepEqual(JSON.parse(result.__resultBuffer), {
      type: 'session-activity', sessions: [{ id: 's', status: 'running' }], serverNow: 123,
    });
    const keepalive = await pool.request('serializeHeartbeatDelta', { rows: [], now: 456, metadataOnly: true });
    assert.deepEqual(JSON.parse(keepalive.__resultBuffer), {
      type: 'session-activity', sessions: [], keepalive: true, statusTimestamp: 456, serverNow: 456,
    });
  } finally {
    await pool.close();
  }
});

test('heartbeat delivery never stringifies deltas on the primary', () => {
  const delivery = block('async function _deliverHeartbeat(', '\nfunction _runLiveStatusHeartbeat(');
  assert.match(delivery, /serializeHeartbeatDelta/);
  assert.doesNotMatch(delivery, /JSON\.stringify/);
});

test('the empty keepalive frame is built on the main thread, never behind a read-pool op that can time out', () => {
  const delivery = block('async function _deliverHeartbeat(', '\nfunction _runLiveStatusHeartbeat(');
  const branch = delivery.indexOf('statusRuntime.keepaliveFrame(now)');
  assert.ok(branch > 0, 'the keepalive branch exists');
  assert.ok(branch < delivery.indexOf("_runReadPoolOp('serializeHeartbeatDelta'"), 'and precedes (bypasses) the read-pool op');
  const frame = require('../lib/session-status-runtime').keepaliveFrame(456);
  assert.deepEqual(JSON.parse(frame), { type: 'session-activity', sessions: [], keepalive: true, statusTimestamp: 456, serverNow: 456 });
});

test('heartbeat delivery sends a TEXT frame, never the raw Buffer', () => {
  // ws sends a Buffer as a BINARY WebSocket frame, but the client protocol is JSON text —
  // ws.onmessage JSON.parses e.data directly, so a binary session-activity frame throws
  // ("[object Blob]" is not valid JSON) on every heartbeat and the session list never
  // converges (observed live on a fresh page load: reconnect loop, zero sessions rendered).
  // The worker still serializes off-main; only the cheap utf8 decode happens on the primary.
  const delivery = block('async function _deliverHeartbeat(', '\nfunction _runLiveStatusHeartbeat(');
  assert.match(delivery, /__resultBuffer\.toString\('utf8'\)/);
  assert.doesNotMatch(delivery, /_sendHeartbeatToClient\(plan\.client, result\.__resultBuffer\)/);
});
