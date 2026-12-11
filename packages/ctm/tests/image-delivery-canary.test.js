'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createImageDeliveryCanary, SESSION_ID_PREFIX } = require('../lib/image-delivery-canary');

// --- Fakes ------------------------------------------------------------------------------

function makeFakeMediaStore({ fail = false } = {}) {
  const drafts = new Map();
  return {
    calls: { createDraft: 0, getDraftInternal: 0, setDraftState: 0, purgeDraft: 0 },
    createDraft: async function createDraft(input) {
      this.calls.createDraft += 1;
      if (fail === 'create') throw new Error('synthetic create failure');
      const attachmentId = `att-${drafts.size + 1}`;
      const draft = { attachmentId, sessionId: input.sessionId, revision: 1, state: 'ready' };
      drafts.set(attachmentId, draft);
      return draft;
    },
    getDraftInternal: function getDraftInternal(sessionId, attachmentId) {
      this.calls.getDraftInternal += 1;
      return drafts.get(attachmentId) || null;
    },
    setDraftState: async function setDraftState(input) {
      this.calls.setDraftState += 1;
      if (fail === 'cleanup') throw new Error('synthetic cleanup failure');
      const draft = drafts.get(input.attachmentId);
      if (draft) draft.state = input.state;
      return draft;
    },
    purgeDraft: async function purgeDraft(input) {
      this.calls.purgeDraft += 1;
      drafts.delete(input.attachmentId);
    },
  };
}

// A working fake headless probe: the FIRST composerProbe call after 'feed' of the scripted
// composer line reports known:true with no tokens; after the scripted image echo is fed, the
// NEXT composerProbe call reports the added token. Mirrors the real headless-term-service's
// composer-probe contract closely enough to exercise the canary's own logic in isolation.
function makeFakeHeadlessProbe({ neverConfirms = false, neverKnown = false } = {}) {
  const sessions = new Map(); // sessionId -> { fed: string[] }
  return {
    destroyCalls: [],
    async create(sessionId) { sessions.set(sessionId, { fed: [] }); },
    async feed(sessionId, data) { const s = sessions.get(sessionId); if (s) s.fed.push(data); },
    async composerProbe(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return { known: false, composerActive: false, composerTokens: [], bufferTokens: [] };
      if (neverKnown) return { known: false, composerActive: false, composerTokens: [], bufferTokens: [] };
      const hasEcho = s.fed.some((chunk) => /\[Image #1\]/.test(chunk));
      const tokens = (hasEcho && !neverConfirms) ? ['[Image #1]'] : [];
      return { known: true, composerActive: true, composerTokens: tokens, bufferTokens: tokens };
    },
    async destroy(sessionId) { this.destroyCalls.push(sessionId); sessions.delete(sessionId); },
  };
}

// --- Tests -------------------------------------------------------------------------------

test('canary v2: happy path -- both storeCanary and deliveryCanary pass, session ids use the canary prefix', async () => {
  const store = makeFakeMediaStore();
  const probe = makeFakeHeadlessProbe();
  const canary = createImageDeliveryCanary({
    getMediaStore: async () => store,
    headlessProbe: probe,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  const result = await canary.runOnce();
  assert.equal(result.storeCanary.pass, true);
  assert.equal(result.storeCanary.stage, 'complete');
  assert.equal(result.deliveryCanary.pass, true);
  assert.equal(result.deliveryCanary.stage, 'complete');
  assert.equal(store.calls.createDraft, 1);
  assert.equal(store.calls.setDraftState, 1, 'the synthetic draft is cleaned up after the check');
  assert.equal(store.calls.purgeDraft, 1, 'the synthetic draft does not accumulate in the canary store');
  assert.equal(probe.destroyCalls.length, 1, 'the synthetic headless session is always torn down');
  assert.ok(probe.destroyCalls[0].startsWith(SESSION_ID_PREFIX), 'canary sessions use the pseudo-session prefix');
});

test('canary v2: a fault confined to the mirror-probe path turns deliveryCanary red while storeCanary stays green', async () => {
  const store = makeFakeMediaStore();
  const brokenProbe = makeFakeHeadlessProbe({ neverConfirms: true }); // simulates reverting the mirror probe
  const canary = createImageDeliveryCanary({
    getMediaStore: async () => store,
    headlessProbe: brokenProbe,
    ackTimeoutMs: 50,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  const result = await canary.runOnce();
  assert.equal(result.storeCanary.pass, true, 'the store-only plane is untouched by a mirror-probe fault');
  assert.equal(result.deliveryCanary.pass, false);
  assert.equal(result.deliveryCanary.stage, 'ack_not_observed');
  assert.match(result.deliveryCanary.error, /never observed/);
  assert.equal(brokenProbe.destroyCalls.length, 1, 'cleanup still runs on failure');
});

test('canary v2: a composer marker the probe never recognizes fails fast with stage composer_not_known', async () => {
  const store = makeFakeMediaStore();
  const probe = makeFakeHeadlessProbe({ neverKnown: true });
  const canary = createImageDeliveryCanary({
    getMediaStore: async () => store,
    headlessProbe: probe,
    setInterval: () => 0,
    clearInterval: () => {},
  });
  const result = await canary.runOnce();
  assert.equal(result.deliveryCanary.pass, false);
  assert.equal(result.deliveryCanary.stage, 'composer_not_known');
});

test('canary v2: storeCanary fails independently when the media store is unavailable, delivery still runs', async () => {
  const probe = makeFakeHeadlessProbe();
  const canary = createImageDeliveryCanary({
    getMediaStore: async () => null,
    headlessProbe: probe,
    setInterval: () => 0,
    clearInterval: () => {},
  });
  const result = await canary.runOnce();
  assert.equal(result.storeCanary.pass, false);
  assert.equal(result.storeCanary.stage, 'store_unavailable');
  assert.equal(result.deliveryCanary.pass, true, 'independent checks -- a store outage does not fail delivery');
});

test('canary v2: storeCanary create failure is reported with stage "store" and does not throw', async () => {
  const store = makeFakeMediaStore({ fail: 'create' });
  const probe = makeFakeHeadlessProbe();
  const canary = createImageDeliveryCanary({
    getMediaStore: async () => store,
    headlessProbe: probe,
    setInterval: () => 0,
    clearInterval: () => {},
  });
  const result = await canary.runOnce();
  assert.equal(result.storeCanary.pass, false);
  assert.match(result.storeCanary.error, /synthetic create failure/);
});

test('canary v2: onResult is called once per runOnce with the combined result', async () => {
  const store = makeFakeMediaStore();
  const probe = makeFakeHeadlessProbe();
  const seen = [];
  const canary = createImageDeliveryCanary({
    getMediaStore: async () => store,
    headlessProbe: probe,
    onResult: (result) => seen.push(result),
    setInterval: () => 0,
    clearInterval: () => {},
  });
  await canary.runOnce();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].storeCanary.pass, true);
});

test('canary v2: getStatus reflects the last completed run', async () => {
  const store = makeFakeMediaStore();
  const probe = makeFakeHeadlessProbe();
  const canary = createImageDeliveryCanary({ getMediaStore: async () => store, headlessProbe: probe, setInterval: () => 0, clearInterval: () => {} });
  assert.equal(canary.getStatus(), null);
  await canary.runOnce();
  assert.ok(canary.getStatus());
  assert.equal(canary.getStatus().storeCanary.pass, true);
});

test('canary v2: concurrent runOnce calls do not overlap -- the second returns the in-flight/previous result without re-running', async () => {
  let inFlight = 0;
  let maxConcurrent = 0;
  const store = makeFakeMediaStore();
  // Test-held gate: the first createDraft parks here until the test releases it, so "a check
  // run is in flight" is an observable state rather than a wall-clock accident. Overlap is only
  // observable while this await is pending — an unguarded second runOnce() would reach createDraft
  // and raise maxConcurrent to 2 before the gate opens, and its microtasks are guaranteed to have
  // run by then because the test awaits the entry signal plus one setImmediate scheduling barrier.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const firstEntered = new Promise((resolve) => { entered = resolve; });
  const slowStore = {
    ...store,
    createDraft: async (input) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      entered();
      await gate;
      inFlight -= 1;
      return store.createDraft(input);
    },
  };
  const probe = makeFakeHeadlessProbe();
  const canary = createImageDeliveryCanary({
    getMediaStore: async () => slowStore,
    headlessProbe: probe,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  const runs = [canary.runOnce(), canary.runOnce()];
  await firstEntered;
  // Scheduling barrier, not a delay: drain every microtask the (hypothetically unguarded) second
  // call could queue, so its createDraft would already have bumped inFlight before the gate opens.
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const [a] = await Promise.all(runs);
  assert.equal(maxConcurrent, 1, 'the second call must not start a second concurrent check run');
  assert.ok(a, 'the run that actually executed returns a result');
});

test('canary v2: start()/stop() wire a periodic timer and can be torn down cleanly', () => {
  let scheduledFn = null;
  let intervalMs = null;
  let cleared = false;
  const canary = createImageDeliveryCanary({
    getMediaStore: async () => null,
    headlessProbe: makeFakeHeadlessProbe(),
    intervalMs: 12345,
    setInterval: (fn, ms) => { scheduledFn = fn; intervalMs = ms; return { unref() {} }; },
    clearInterval: () => { cleared = true; },
  });
  canary.start();
  assert.equal(intervalMs, 12345);
  assert.equal(typeof scheduledFn, 'function');
  canary.start(); // idempotent -- calling twice does not schedule a second timer
  canary.stop();
  assert.equal(cleared, true);
});

test('canary v3 delegates delivery to the pool-hosted production-path probe', async () => {
  const store = makeFakeMediaStore();
  const calls = [];
  const canary = createImageDeliveryCanary({
    getMediaStore: async () => store,
    deliveryProbe: async (input) => {
      calls.push(input);
      return { pass: true, stage: 'complete', elapsedMs: 12, error: '', hosted: true, pooled: true };
    },
    setInterval: () => 0,
    clearInterval: () => {},
  });
  const result = await canary.runOnce();
  assert.equal(result.deliveryCanary.pass, true);
  assert.equal(result.deliveryCanary.hosted, true);
  assert.equal(calls.length, 1);
});

test('canary v3 probe-drop fault turns delivery red while store remains green', async () => {
  const store = makeFakeMediaStore();
  const canary = createImageDeliveryCanary({
    getMediaStore: async () => store,
    deliveryProbe: async () => ({
      pass: false, stage: 'observer_unavailable', elapsedMs: 3, error: 'probe reply dropped', hosted: true, pooled: true,
    }),
    setInterval: () => 0,
    clearInterval: () => {},
  });
  const result = await canary.runOnce();
  assert.equal(result.storeCanary.pass, true);
  assert.equal(result.deliveryCanary.pass, false);
  assert.equal(result.deliveryCanary.stage, 'observer_unavailable');
});
