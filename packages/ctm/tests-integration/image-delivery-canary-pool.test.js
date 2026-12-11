'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createMediaStore } = require('../lib/media-store');
const { runPoolDeliveryCanary } = require('../lib/image-delivery-canary-v3');
const { SessionHostManager, HeadlessTerminalRouter } = require('../lib/session-host-manager');

async function harness(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-canary-v3-'));
  const store = await createMediaStore({
    dataDir, bootId: 'canary-test', assertDraftOwner: () => 'local', projectEntry: async () => ({}),
  });
  const manager = new SessionHostManager({ usePool: true, logger: { log() {}, warn() {} } });
  const legacy = new EventEmitter();
  legacy.postMessage = () => {};
  legacy.terminate = () => {};
  const router = new HeadlessTerminalRouter({ legacyWorker: legacy, sessionHostManager: manager });
  let requestSeq = 0;
  // The probe resolves on the pool's own composer-probe-result reply: no test-side
  // timer races the real pooled host, so a slow reply under load is not a timedOut verdict.
  const composerProbe = (sessionId, agentType) => new Promise((resolve) => {
    const requestId = `canary-test-${++requestSeq}`;
    const onMessage = (message) => {
      if (message.type !== 'composer-probe-result' || message.requestId !== requestId) return;
      router.off('message', onMessage);
      resolve(message);
    };
    router.on('message', onMessage);
    router.postMessage({ type: 'composer-probe', sessionId, requestId, agentType });
  });
  t.after(async () => {
    router.terminate();
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { store, manager, composerProbe };
}

test('canary v3 crosses a real pooled PTY, router, media store, and reconciler', async (t) => {
  const { store, manager, composerProbe } = await harness(t);
  const result = await runPoolDeliveryCanary({
    getMediaStore: async () => store,
    sessionHostManager: manager,
    composerProbe,
  });
  assert.deepEqual(result, {
    pass: true, stage: 'complete', elapsedMs: result.elapsedMs, error: '', hosted: true, pooled: true,
  });
  assert.equal(manager.hosts.size, 0, 'canary session is retired after the cycle');
});

test('canary v3 probe-drop fault is red while the upload/store plane remains available', async (t) => {
  const { store, manager, composerProbe } = await harness(t);
  // timeoutMs is shared by runPoolDeliveryCanary for two unrelated concerns: (1) bounding
  // the real pooled-provider subprocess's spawn/boot wait for CTM_IMAGE_CANARY_READY, and
  // (2) the fault-observation deadline. With fault 'probe-drop' the probe short-circuits to
  // timedOut:true synchronously (no internal wait), so stage:'observer_unavailable' is decided
  // immediately once the provider is ready. A shrunk timeoutMs only made (1) load-sensitive,
  // so both tests run the production default (lib/image-delivery-canary-v3.js:23).
  const result = await runPoolDeliveryCanary({
    getMediaStore: async () => store,
    sessionHostManager: manager,
    composerProbe,
    fault: 'probe-drop',
  });
  assert.equal(result.pass, false);
  assert.equal(result.stage, 'observer_unavailable');
  const status = store.getStatus();
  assert.equal(status.enabled, true);
});
