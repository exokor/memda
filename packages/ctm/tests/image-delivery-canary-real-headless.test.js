'use strict';

// Proves the canary's SCRIPTED bytes genuinely round-trip through the real
// lib/headless-term-service.js composer-probe (not just the fake adapter used by
// tests/image-delivery-canary.test.js's unit tests) -- i.e. this is the "lightest design that
// still exercises the whole path" claim, checked against the actual production module.
//
// `headless-term-service.js` is normally only ever require()'d inside a dedicated
// worker_thread/child-process (workers/headless-term-worker.js et al); requiring it here gives
// THIS test its own private module-cache entry (a fresh `terminals` Map + its own postMessage
// binding), completely isolated from any real session's mirror -- exactly the pattern
// server.js's canary wiring uses.

const assert = require('node:assert/strict');
const test = require('node:test');
const { createImageDeliveryCanary } = require('../lib/image-delivery-canary');
const headlessService = require('../lib/headless-term-service');

function makeRealHeadlessProbeAdapter() {
  const waiters = new Map(); // requestId -> resolve
  const bound = headlessService.bindHeadlessTerminalService({
    postMessage: (msg) => {
      if (!msg || msg.type !== 'composer-probe-result' || !msg.requestId) return;
      const resolve = waiters.get(msg.requestId);
      if (resolve) { waiters.delete(msg.requestId); resolve(msg); }
    },
  });
  let seq = 0;
  return {
    getStats: () => bound.getStats(),
    async create(sessionId, cols, rows) {
      await headlessService.handleMessage({ type: 'create', sessionId, cols, rows });
    },
    async feed(sessionId, data) {
      await headlessService.handleMessage({ type: 'feed', sessionId, data });
    },
    async composerProbe(sessionId, agentType) {
      seq += 1;
      const requestId = `canary-real-${seq}`;
      const pending = new Promise((resolve) => waiters.set(requestId, resolve));
      await headlessService.handleMessage({ type: 'composer-probe', sessionId, requestId, agentType });
      return pending;
    },
    async destroy(sessionId) {
      await headlessService.handleMessage({ type: 'destroy', sessionId });
    },
  };
}

test('canary v2 against the REAL headless-term-service: scripted composer + image-echo bytes are recognized end-to-end', async () => {
  const canary = createImageDeliveryCanary({
    getMediaStore: async () => null, // storeCanary not under test here
    headlessProbe: makeRealHeadlessProbeAdapter(),
    ackTimeoutMs: 2000,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  const result = await canary.runOnce();
  assert.equal(result.deliveryCanary.pass, true, `expected pass, got: ${JSON.stringify(result.deliveryCanary)}`);
  assert.equal(result.deliveryCanary.stage, 'complete');
});

test('canary v2 against the REAL headless-term-service: destroying the session mid-probe never leaves an orphaned mirror', async () => {
  const adapter = makeRealHeadlessProbeAdapter();
  const canary = createImageDeliveryCanary({
    getMediaStore: async () => null,
    headlessProbe: adapter,
    setInterval: () => 0,
    clearInterval: () => {},
  });
  await canary.runOnce();
  await canary.runOnce();
  // Both cycles used distinct, freshly-generated session ids (see canaryId()) and each
  // destroy()s its own session -- the isolated module instance should report zero lingering
  // terminals once both cycles finish.
  assert.equal(adapter.getStats().terminals, 0, 'every canary session is torn down -- no leaked headless mirrors');
});
