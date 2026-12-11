'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { subscribeMemdaHistoryRequestClient } = require('../lib/memda-history-hydration');

// server.js is a monolith that spins up a real listener on require, so — matching the
// convention in tests/terminal-activation-refusal-contract.test.js — these two structural
// pins read its source rather than executing it.
const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'memda-history-serve.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/").replace(/require\('\.\.\/public\//g, "require('./public/") /* shard S8: moved Memda history serve cluster */;

function stubWs() {
  return { readyState: 1 };
}

for (const session of [
  { id: 'memda-deferred', type: 'memda', _restoreDeferred: true, clients: [] },
  { id: 'memda-live', type: 'memda', _restoreDeferred: false, clients: [] },
  {
    id: 'memda-restoring',
    _restoreDeferred: true,
    _restoreTask: { type: 'memda', chat_session_id: 'memda-restoring' },
    clients: [],
  },
]) {
  test(`${session.id} history request adds only the fanout client index`, () => {
    const ws = stubWs();
    assert.equal(subscribeMemdaHistoryRequestClient(session, ws), true);
    assert.ok(session.clients.includes(ws));
    assert.equal(subscribeMemdaHistoryRequestClient(session, ws), false);
    assert.equal(session.clients.length, 1);
  });
}

test('non-Memda and missing inputs remain no-op safe', () => {
  const ws = stubWs();
  const terminal = { id: 'pty', type: 'pty', clients: [] };
  assert.equal(subscribeMemdaHistoryRequestClient(terminal, ws), false);
  assert.equal(subscribeMemdaHistoryRequestClient(null, ws), false);
  assert.equal(subscribeMemdaHistoryRequestClient({ id: 'x', type: 'memda', clients: [] }, null), false);
});

// A memda session has no PTY worker to attach and no terminal reconnect ladder to reset.
// handleMemdaHistoryRequest's subscribe call site must opt out of both, or the fanout-only
// history subscribe wakes the pty worker with a client-attached it has nothing to do with.
test('handleMemdaHistoryRequest subscribes memda sessions without waking a PTY worker', () => {
  const start = serverSource.indexOf('function handleMemdaHistoryRequest(');
  assert.ok(start >= 0, 'handleMemdaHistoryRequest must exist');
  const end = serverSource.indexOf('\nfunction ', start + 1);
  const body = serverSource.slice(start, end);
  assert.match(
    body,
    /_subscribeStateSyncClient\(ws, id, 'memda-history-request', \{ skipWorkerAttach: true \}\)/,
    'the memda-history subscribe call site must pass skipWorkerAttach',
  );
});

// The other half of the same contract: _subscribeStateSyncClient must honor the worker opt-out.
test('_subscribeStateSyncClient honors skipWorkerAttach without a retired ladder option', () => {
  const start = serverSource.indexOf('function _subscribeStateSyncClient(');
  assert.ok(start >= 0, '_subscribeStateSyncClient must exist');
  const end = serverSource.indexOf('\nfunction ', start + 1);
  const body = serverSource.slice(start, end);
  assert.match(body, /if \(!opts\.skipWorkerAttach\) _notifyStateSyncClientAttached\(id, ws\);/);
  assert.doesNotMatch(body, /skipLadderReset|_reconnectLadder/);
});
