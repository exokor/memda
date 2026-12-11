'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createClient, withStreamFallback } = require('../llm/client');
const { isDecideOnlyProviderType } = require('../llm/decide-only');
const providerRegistry = require('../llm/registry');

function reloadTransport() {
  const modulePath = require.resolve('../llm/provider-transport');
  delete require.cache[modulePath];
  return require(modulePath);
}

test('withStreamFallback declares native and synthetic transport capabilities', () => {
  const native = withStreamFallback({
    type: 'native',
    async chat() {},
    async *chatStream() {},
  });
  const blocking = withStreamFallback({
    type: 'blocking',
    async chat() { return { content: 'ok' }; },
  });

  assert.equal(native.capabilities.streaming, true);
  assert.equal(native.chatStream.synthetic, undefined);
  assert.equal(blocking.capabilities.streaming, false);
  assert.equal(blocking.chatStream.synthetic, true);
});

test('resolveTransportBounds distinguishes idle streaming from blocking deadlines', () => {
  const {
    DEFAULT_IDLE_TIMEOUT_MS,
    DEFAULT_REQUEST_DEADLINE_MS,
    resolveTransportBounds,
  } = reloadTransport();

  assert.deepEqual(resolveTransportBounds({ capabilities: { streaming: true } }), {
    mode: 'stream',
    idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    requestDeadlineMs: null,
  });
  assert.deepEqual(resolveTransportBounds({ capabilities: { streaming: false } }), {
    mode: 'blocking',
    idleTimeoutMs: null,
    requestDeadlineMs: DEFAULT_REQUEST_DEADLINE_MS,
  });
  assert.equal(DEFAULT_IDLE_TIMEOUT_MS, 300_000);
  assert.equal(DEFAULT_REQUEST_DEADLINE_MS, 600_000);
});

test('transport bounds prefer explicit values and retain the deprecated stall alias', () => {
  const previousIdle = process.env.MEMDA_IDLE_TIMEOUT_MS;
  const previousAlias = process.env.MEMDA_STREAM_STALL_MS;
  const previousDeadline = process.env.MEMDA_REQUEST_DEADLINE_MS;
  process.env.MEMDA_IDLE_TIMEOUT_MS = '1234';
  process.env.MEMDA_STREAM_STALL_MS = '9999';
  process.env.MEMDA_REQUEST_DEADLINE_MS = '5678';
  try {
    const { resolveTransportBounds } = reloadTransport();
    const envBounds = resolveTransportBounds({ capabilities: { streaming: true } });
    assert.equal(envBounds.idleTimeoutMs, 1234);
    assert.equal(envBounds.requestDeadlineMs, null);
    const explicit = resolveTransportBounds(
      { capabilities: { streaming: false } },
      { idleTimeoutMs: 40, requestDeadlineMs: 80 },
    );
    assert.equal(explicit.idleTimeoutMs, null);
    assert.equal(explicit.requestDeadlineMs, 80);

    delete process.env.MEMDA_IDLE_TIMEOUT_MS;
    const aliasBounds = resolveTransportBounds({ capabilities: { streaming: true } });
    assert.equal(aliasBounds.idleTimeoutMs, 9999);
  } finally {
    if (previousIdle == null) delete process.env.MEMDA_IDLE_TIMEOUT_MS;
    else process.env.MEMDA_IDLE_TIMEOUT_MS = previousIdle;
    if (previousAlias == null) delete process.env.MEMDA_STREAM_STALL_MS;
    else process.env.MEMDA_STREAM_STALL_MS = previousAlias;
    if (previousDeadline == null) delete process.env.MEMDA_REQUEST_DEADLINE_MS;
    else process.env.MEMDA_REQUEST_DEADLINE_MS = previousDeadline;
  }
});

test('every bundled createClient product declares a transport capability that matches its runtime stream', () => {
  providerRegistry.ensureBootstrapped();
  const ids = providerRegistry.ids();
  assert.ok(ids.length > 0);
  for (const id of ids) {
    const client = createClient(id, {
      apiKey: 'test-key',
      baseUrl: 'http://127.0.0.1:9',
      allowUnknownModels: true,
    });
    assert.ok(client, `${id} creates a client`);
    if (isDecideOnlyProviderType(id)) {
      // The rule matches a declared stream to a real iterator; a decide-only product has neither.
      assert.equal(client.chatStream, undefined, `${id} has no stream iterator`);
      assert.notEqual(client.capabilities.streaming, true, `${id} does not declare streaming`);
      continue;
    }
    assert.equal(
      client.capabilities.streaming,
      client.chatStream.synthetic !== true,
      `${id} runtime capability matches the actual iterator`,
    );
  }
});
