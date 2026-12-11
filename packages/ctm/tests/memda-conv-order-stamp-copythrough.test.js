'use strict';
// Copy-through: live rows built by
// the client from server WS frames adopt the frame's turnId; provisional '1:' frame keys are
// NOT adopted (the reconcile must stay able to install the durable '0:' key later).
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

function loadMemdaSessionApi() {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const noop = new Proxy(function() {}, { get: () => noop, apply: () => noop });
  const sandbox = {
    window: { addEventListener() {}, MR: { classifyMessage: () => 'normal' } },
    document: new Proxy({ addEventListener() {} }, { get: () => noop }),
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    send: () => true, state: { sessions: new Map() }, escHtml: String,
    DOMPurify: { sanitize: String }, console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(source, sandbox);
  return sandbox.window.MemdaSession;
}

test('adoptServerOrderStamp: turnId copied; provisional orderKey NOT copied; durable orderKey copied', () => {
  const WS = loadMemdaSessionApi();
  const adopt = WS._adoptServerOrderStampForTest;
  assert.equal(typeof adopt, 'function');

  const row1 = { role: 'assistant', content: 'x' };
  adopt(row1, { turnId: 'umsg-prompt-1', orderKey: '1:2026-08-22T00:00:00.000Z:live:000000000001', orderKeyProvisional: true });
  assert.equal(row1.metadata.turnId, 'umsg-prompt-1');
  assert.equal(row1.orderKey, undefined, 'provisional key must not be adopted');

  const row2 = { role: 'assistant', content: 'y' };
  adopt(row2, { turnId: 'umsg-prompt-2', orderKey: '0:2026-08-22T00:00:00.000Z:000000:0000000000000042:k' });
  assert.equal(row2.orderKey, '0:2026-08-22T00:00:00.000Z:000000:0000000000000042:k');

  const row3 = { role: 'assistant', content: 'z', metadata: { turnId: 'existing' } };
  adopt(row3, { turnId: 'other' });
  assert.equal(row3.metadata.turnId, 'existing', 'existing identity never overwritten');
});

test('transcript order treats every 1: submit/live key as provisional, never durable', () => {
  const WS = loadMemdaSessionApi();
  assert.equal(
    WS.transcriptOrderValue({ orderKey: '1:2026-09-02T04:20:47.723Z:submit:0000000000000495' }),
    null,
  );
  assert.equal(
    WS.transcriptOrderValue({ orderKey: '0:2026-09-02T04:20:47.723Z:000000:0000000000000000:k' }),
    '0:2026-09-02T04:20:47.723Z:000000:0000000000000000:k',
  );
});
