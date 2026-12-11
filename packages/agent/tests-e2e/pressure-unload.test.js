'use strict';

// Sustained REAL host memory pressure unloads resident local
// (ollama) models exactly once per pressure episode, never on swap% alone,
// and never while a real local-model call is in flight.
//
// Every fixture upstream here is a loopback http.createServer (127.0.0.1) —
// NEVER a real network call and NEVER ollama (port 11434/3456/3457). Loading
// a large local model from a test is the failure these tests prevent.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { waitFor } = require('../../../tools/wait-for');

function startFixtureUpstream(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function stopFixtureUpstream(server) {
  return new Promise((resolve) => server.close(resolve));
}

function freshRequire(modulePath) {
  const resolved = require.resolve(modulePath);
  delete require.cache[resolved];
  return require(modulePath);
}

function qualifying({ level = 'hard', pageoutSustainedSamples = 3 } = {}) {
  return { level, pageoutSustainedSamples };
}

function normal() {
  return { level: 'ok', pageoutSustainedSamples: 0 };
}

// ── (1) unit: 3 consecutive qualifying samples -> exactly one unloadAll; latch; re-arm ──

test('pressure-unload: createPressureUnloader exists and fires once per episode, latches, re-arms', async () => {
  // Red-first proof: this import throws on base (createPressureUnloader did not exist
  // before this change). Kept as a plain require (not t.assert.throws) so a failure here reads as
  // "module/export missing" rather than being swallowed by a wrapping assertion.
  const { createPressureUnloader } = freshRequire('../lib/local-model-policy');
  assert.equal(typeof createPressureUnloader, 'function');

  let unloadCalls = 0;
  const unloadAll = async () => {
    unloadCalls += 1;
    return { unloaded: [{ name: 'gemma4:e4b', freedBytes: 9_500_000_000 }], freedBytes: 9_500_000_000 };
  };
  const unloader = createPressureUnloader({
    isLocalCallInFlight: () => false,
    unloadAll,
    enabled: true,
    minSamples: 3,
    log: () => {},
  });

  unloader.onPressureSample(qualifying());
  unloader.onPressureSample(qualifying());
  assert.equal(unloadCalls, 0, 'must not fire before minSamples consecutive qualifying samples');
  unloader.onPressureSample(qualifying());
  // Allow the fire-and-forget unloadAll() promise to settle.
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(unloadCalls, 1, 'exactly one unloadAll on reaching minSamples');

  // Latch: further qualifying samples in the same episode must not re-fire.
  unloader.onPressureSample(qualifying());
  unloader.onPressureSample(qualifying());
  await Promise.resolve();
  assert.equal(unloadCalls, 1, 'latched — no second unloadAll while episode continues');

  // Sub-warn sample ends the episode and re-arms.
  unloader.onPressureSample(normal());
  assert.equal(unloader._state().armed, true);

  // 3 more qualifying samples -> second unloadAll.
  unloader.onPressureSample(qualifying());
  unloader.onPressureSample(qualifying());
  unloader.onPressureSample(qualifying());
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(unloadCalls, 2, 'a fresh episode fires exactly one more unloadAll');
});

// ── (2) meta/abuse: square-wave pressure never fires; unsustained pageouts never fire ──

test('pressure-unload: alternating warn/normal square-wave never fires (consecutive requirement)', async () => {
  const { createPressureUnloader } = freshRequire('../lib/local-model-policy');
  let unloadCalls = 0;
  const unloader = createPressureUnloader({
    isLocalCallInFlight: () => false,
    unloadAll: async () => { unloadCalls += 1; return { unloaded: [], freedBytes: 0 }; },
    enabled: true,
    minSamples: 3,
    log: () => {},
  });

  for (let i = 0; i < 20; i++) {
    unloader.onPressureSample(i % 2 === 0 ? qualifying() : normal());
  }
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(unloadCalls, 0, 'never-consecutive qualifying samples must never trigger an unload');
});

test('pressure-unload: prolonged warn level with pageoutSustainedSamples=0 never fires', async () => {
  const { createPressureUnloader } = freshRequire('../lib/local-model-policy');
  let unloadCalls = 0;
  const unloader = createPressureUnloader({
    isLocalCallInFlight: () => false,
    unloadAll: async () => { unloadCalls += 1; return { unloaded: [], freedBytes: 0 }; },
    enabled: true,
    minSamples: 3,
    log: () => {},
  });

  for (let i = 0; i < 10; i++) {
    unloader.onPressureSample({ level: 'hard', pageoutSustainedSamples: 0 });
  }
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(unloadCalls, 0, 'level alone (no sustained pageouts) must never trigger an unload');
});

test('pressure-unload: never reads swapUsedPct — a swap-only sample never qualifies', async () => {
  const { createPressureUnloader } = freshRequire('../lib/local-model-policy');
  let unloadCalls = 0;
  const unloader = createPressureUnloader({
    isLocalCallInFlight: () => false,
    unloadAll: async () => { unloadCalls += 1; return { unloaded: [], freedBytes: 0 }; },
    enabled: true,
    minSamples: 3,
    log: () => {},
  });

  for (let i = 0; i < 5; i++) {
    // level 'ok' but swapUsedPct maxed — must never qualify since level < warn.
    unloader.onPressureSample({ level: 'ok', pageoutSustainedSamples: 0, swapUsedPct: 99.9 });
  }
  await Promise.resolve();
  assert.equal(unloadCalls, 0, 'swapUsedPct must never be able to trigger an unload on its own');
});

// ── (3) in-flight: qualifying trigger while a real local call is in flight is deferred ──

test('pressure-unload: trigger deferred while isLocalCallInFlight()=true, fires once cleared', async () => {
  const { createPressureUnloader } = freshRequire('../lib/local-model-policy');
  let inFlight = true;
  let unloadCalls = 0;
  const unloader = createPressureUnloader({
    isLocalCallInFlight: () => inFlight,
    unloadAll: async () => { unloadCalls += 1; return { unloaded: [], freedBytes: 0 }; },
    enabled: true,
    minSamples: 3,
    log: () => {},
  });

  unloader.onPressureSample(qualifying());
  unloader.onPressureSample(qualifying());
  unloader.onPressureSample(qualifying()); // hits minSamples, but in-flight -> deferred
  await Promise.resolve();
  assert.equal(unloadCalls, 0, 'must not fire while a real local call is in flight');
  assert.equal(unloader._state().pendingTrigger, true, 'the episode must not be lost — it stays pending');

  inFlight = false;
  unloader.onPressureSample(qualifying()); // next qualifying sample after in-flight clears
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(unloadCalls, 1, 'fires on the next qualifying sample once in-flight clears');
});

// ── (4) flag off -> onPressureSample is a no-op ──

test('pressure-unload: enabled=false makes onPressureSample a no-op', async () => {
  const { createPressureUnloader } = freshRequire('../lib/local-model-policy');
  let unloadCalls = 0;
  const unloader = createPressureUnloader({
    isLocalCallInFlight: () => false,
    unloadAll: async () => { unloadCalls += 1; return { unloaded: [], freedBytes: 0 }; },
    enabled: false,
    minSamples: 3,
    log: () => {},
  });

  for (let i = 0; i < 10; i++) unloader.onPressureSample(qualifying());
  await Promise.resolve();
  assert.equal(unloadCalls, 0, 'disabled unloader must never call unloadAll');
});

test('pressure-unload: MEMDA_LOCAL_MODEL_PRESSURE_UNLOAD=0 disables the default-constructed unloader', async () => {
  const saved = process.env.MEMDA_LOCAL_MODEL_PRESSURE_UNLOAD;
  try {
    process.env.MEMDA_LOCAL_MODEL_PRESSURE_UNLOAD = '0';
    const { createPressureUnloader } = freshRequire('../lib/local-model-policy');
    let unloadCalls = 0;
    const unloader = createPressureUnloader({
      isLocalCallInFlight: () => false,
      unloadAll: async () => { unloadCalls += 1; return { unloaded: [], freedBytes: 0 }; },
      minSamples: 3,
      log: () => {},
    });
    for (let i = 0; i < 10; i++) unloader.onPressureSample(qualifying());
    await Promise.resolve();
    assert.equal(unloadCalls, 0);
    assert.equal(unloader._state().enabled, false);
  } finally {
    if (saved === undefined) delete process.env.MEMDA_LOCAL_MODEL_PRESSURE_UNLOAD;
    else process.env.MEMDA_LOCAL_MODEL_PRESSURE_UNLOAD = saved;
    delete require.cache[require.resolve('../lib/local-model-policy')];
  }
});

// ── (5) ollama.js in-flight counter unit ──

test('pressure-unload: ollama provider in-flight counter is 1 during chat(), 0 after (incl. after a throw)', async () => {
  delete require.cache[require.resolve('../llm/ollama')];
  const { createOllamaProvider, isLocalCallInFlight, _inFlightCount } = require('../llm/ollama');

  assert.equal(isLocalCallInFlight(), false, 'no calls before the test — baseline must be idle');

  let releaseResponse;
  const server = await startFixtureUpstream((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      // Hold the response open until the test explicitly releases it so we can observe
      // the counter mid-flight.
      releaseResponse = () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: { role: 'assistant', content: 'ok' } }));
      };
    });
  });

  try {
    const provider = createOllamaProvider({ baseUrl: `http://127.0.0.1:${server.address().port}` });
    const chatPromise = provider.chat({ model: 'gemma4:e4b', messages: [{ role: 'user', content: 'hi' }] });

    // Wait for the request to actually land at the fixture before asserting in-flight.
    await waitFor(() => releaseResponse, { label: 'fixture received the chat request' });
    assert.ok(releaseResponse, 'fixture should have received the request');
    assert.equal(isLocalCallInFlight(), true, 'counter must be set while the HTTP call is outstanding');
    assert.equal(_inFlightCount(), 1);

    releaseResponse();
    await chatPromise;
    assert.equal(isLocalCallInFlight(), false, 'counter must clear after the call completes');
    assert.equal(_inFlightCount(), 0);
  } finally {
    await stopFixtureUpstream(server);
  }

  // Thrown call: finally-guard must still decrement.
  const deadServer = await startFixtureUpstream(() => {}); // never responds relative to a tiny timeout
  try {
    const provider = createOllamaProvider({ baseUrl: 'http://127.0.0.1:1' }); // guaranteed ECONNREFUSED
    await assert.rejects(() => provider.chat({ model: 'gemma4:e4b', messages: [{ role: 'user', content: 'hi' }] }));
    assert.equal(isLocalCallInFlight(), false, 'counter must clear even when the underlying call throws');
    assert.equal(_inFlightCount(), 0);
  } finally {
    await stopFixtureUpstream(deadServer);
  }
});
