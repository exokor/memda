'use strict';

// Pins the dispatcher prelude and the two ops no other test names, ahead of the
// table-driven dispatch refactor: ignored legacy ops, unknown ops, and
// bootstrap-cancel on a live and an unknown session.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { readCtmSource } = require('./helpers/ctm-server-source');
const { bindHeadlessTerminalService } = require('../lib/headless-term-service');

test('handleMessage: unknown and ignored ops resolve undefined without posting', async () => {
  const replies = [];
  const service = bindHeadlessTerminalService({ postMessage: (m) => replies.push(m) });
  const pending = service.handleMessage({ type: 'no-such-op', sessionId: 'dispatch-unknown' });
  assert.ok(pending instanceof Promise);
  assert.equal(await pending, undefined);
  for (const type of ['client-fault', 'frame-receipt', 'nack', 'constructor', 'toString']) {
    assert.equal(await service.handleMessage({ type, sessionId: 'dispatch-unknown' }), undefined, type);
  }
  assert.equal(service.getStats().terminals, 0);
  assert.deepEqual(replies, []);
});

test('terminal-bootstrap-cancel resolves undefined for a live and an unknown session', async () => {
  const replies = [];
  const service = bindHeadlessTerminalService({ postMessage: (m) => replies.push(m) });
  const sessionId = `dispatch-cancel-${Date.now()}`;
  try {
    await service.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
    assert.equal(await service.handleMessage({
      type: 'terminal-bootstrap-cancel', sessionId, clientId: 'c1', socketGeneration: 1,
    }), undefined);
    assert.equal(await service.handleMessage({
      type: 'terminal-bootstrap-cancel', sessionId: 'dispatch-never-created', clientId: 'c1', socketGeneration: 1,
    }), undefined);
    assert.equal(service.getStats().terminals, 1);
  } finally {
    await service.handleMessage({ type: 'destroy', sessionId });
  }
});

// handleMessage is called directly and its caller chains .finally/.catch on the result, so it must
// itself be an AsyncFunction -- a plain function that threw would throw synchronously out of
// handleMessage, and one returning a non-promise would break the chain. Dispatch is one
// `switch (msg.type)`, not a handler table: the service is a split loader
// (lib/headless-term-service.js) and the switch lives in lib/headless-term-service/parts/*, so read
// the COMPOSED program text (bin/ctm-server-source.js readCtmSource reads such an entry that way).
test('handleMessage is declared async and dispatches every op through one switch', () => {
  const source = readCtmSource(path.join(__dirname, '..', 'lib', 'headless-term-service.js'));
  assert.match(source, /^async function handleMessage\(msg\) \{/m,
    'handleMessage must be declared `async function` so every dispatch arm returns a promise');
  assert.match(source, /switch \(msg\.type\) \{/,
    'every op is dispatched through the one switch');
});
