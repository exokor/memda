'use strict';
// Latest-wins in-flight coalescer (targeted conversation imports). The watcher fires file
// events DURING in-flight imports for any chatty session; without a trailing slot those
// events were silently dropped and durable freshness regressed to the poll sweep.

const { test } = require('node:test');
const assert = require('node:assert');
const { createInflightCoalescer } = require('../lib/inflight-coalescer');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setImmediate(r));

test('dispatches immediately when idle', async () => {
  const calls = [];
  const c = createInflightCoalescer({ dispatch: (key, payload) => { calls.push({ key, payload }); } });
  assert.equal(c.request('a', { reason: 'r1' }), 'dispatched');
  await tick();
  assert.deepEqual(calls, [{ key: 'a', payload: { reason: 'r1' } }]);
});

test('a request landing mid-flight is queued and re-dispatched after settle (latest wins)', async () => {
  const gate = deferred();
  const calls = [];
  const c = createInflightCoalescer({
    dispatch: (key, payload) => { calls.push(payload.tag); return payload.tag === 'first' ? gate.promise : undefined; },
  });
  c.request('a', { tag: 'first' });
  await tick();
  assert.equal(c.isInFlight('a'), true, 'active key is visible to callers');
  // Two trailing requests while 'first' is in flight — only the NEWEST survives.
  assert.equal(c.request('a', { tag: 'stale-middle' }), 'queued');
  assert.equal(c.request('a', { tag: 'trailing' }), 'queued');
  assert.equal(c.hasPending('a'), true, 'queued trailing request is visible to callers');
  assert.deepEqual(calls, ['first']);
  gate.resolve();
  await tick(); await tick();
  assert.deepEqual(calls, ['first', 'trailing'], 'trailing request re-dispatched once the run settled');
  await tick();
  assert.equal(c.isInFlight('a'), false);
  assert.equal(c.hasPending('a'), false);
});

test('mergePending can preserve a higher-priority trailing request', async () => {
  const gate = deferred();
  const calls = [];
  const c = createInflightCoalescer({
    dispatch: (key, payload) => { calls.push(payload.tag); return payload.tag === 'first' ? gate.promise : undefined; },
    mergePending: (existing, incoming) => {
      const rank = (payload) => payload && payload.priority === 'high' ? 0 : 1;
      if (existing && rank(existing) < rank(incoming)) return existing;
      return incoming;
    },
  });
  c.request('a', { tag: 'first', priority: 'low' });
  await tick();
  assert.equal(c.request('a', { tag: 'interactive', priority: 'high' }), 'queued');
  assert.equal(c.request('a', { tag: 'background', priority: 'low' }), 'queued');
  gate.resolve();
  await tick(); await tick();
  assert.deepEqual(calls, ['first', 'interactive']);
});

test('a rejected dispatch still releases the key and runs the trailing request', async () => {
  const gate = deferred();
  const calls = [];
  const c = createInflightCoalescer({
    dispatch: (key, payload) => { calls.push(payload.tag); return payload.tag === 'boom' ? gate.promise : undefined; },
  });
  c.request('a', { tag: 'boom' });
  await tick();
  c.request('a', { tag: 'after-failure' });
  gate.reject(new Error('worker died'));
  await tick(); await tick();
  assert.deepEqual(calls, ['boom', 'after-failure']);
  assert.equal(c.inFlightCount(), 0);
});

test('independent keys do not serialize behind each other', async () => {
  const gate = deferred();
  const calls = [];
  const c = createInflightCoalescer({
    dispatch: (key) => { calls.push(key); return key === 'slow' ? gate.promise : undefined; },
  });
  c.request('slow', {});
  await tick();
  assert.equal(c.request('fast', {}), 'dispatched');
  await tick();
  assert.deepEqual(calls, ['slow', 'fast']);
  gate.resolve();
});

test('requestResult resolves with the dispatch result and trailing callers wait for the trailing batch', async () => {
  const firstGate = deferred();
  const calls = [];
  const c = createInflightCoalescer({
    dispatch: async (_key, payload) => {
      calls.push(payload.tag);
      if (payload.tag === 'first') return firstGate.promise;
      return { tag: payload.tag, imported: 2 };
    },
  });

  const first = c.requestResult('a', { tag: 'first' });
  await tick();
  const trailing = c.requestResult('a', { tag: 'trailing' });
  firstGate.resolve({ tag: 'first', imported: 1 });

  assert.deepEqual(await first, { tag: 'first', imported: 1 });
  assert.deepEqual(await trailing, { tag: 'trailing', imported: 2 });
  assert.deepEqual(calls, ['first', 'trailing']);
});
