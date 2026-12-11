'use strict';

// A Portkey integration row stores BARE headers
// (`{x-portkey-provider: '@slug'}`) and keeps the gateway credential
// in api_key_encrypted. The adapters detect a Portkey route by
// `x-portkey-api-key` alone (llm/anthropic.js:465), so unless the RUNTIME
// re-adds that header the row falls onto the real vendor SDK branch: it
// authenticates with `x-api-key` and — because base_url already ends in
// `/v1` — requests `<base_url>/v1/messages`.
//
// These tests assert at the ADAPTER BOUNDARY (a real fetch stub, the outgoing
// URL and the outgoing header map), never on the stored header map, because
// every pre-existing test asserted only the stored shape and therefore stayed
// green through the regression.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveModelSelection } = require('../chat');
const { createClient } = require('../llm/client');
const { upsertRouteGroup } = require('../llm/route-groups');
const brain = require('../brain');

const GATEWAY_ID = 'portkey-gateway-c1';
const GATEWAY_KEY = 'unit-portkey-workspace-key';
const DATA_PLANE = 'https://gw.example/v1';

async function withBrainDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-portkey-c1-'));
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  try {
    await fn();
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function seedGateway() {
  brain.upsertModelProvider({
    id: GATEWAY_ID,
    name: 'Portkey Gateway (c1)',
    type: 'portkey_gateway',
    baseUrl: DATA_PLANE,
    apiKeyEncrypted: GATEWAY_KEY,
    enabled: 1,
  });
}

function seedIntegration({ rowId, slug, type, modelId }) {
  brain.upsertModelProvider({
    id: rowId,
    name: `${type} via Portkey Gateway (c1)`,
    type,
    baseUrl: DATA_PLANE,
    apiKeyEncrypted: GATEWAY_KEY,
    // The BARE stored shape migration 62 writes and portkey-sync upserts.
    customHeaders: JSON.stringify({ 'x-portkey-provider': `@${slug}` }),
    enabled: 1,
  });
  brain.setKv(`portkey_integration:${rowId}`, JSON.stringify({ gateway_id: GATEWAY_ID, slug, created_at: '2026-01-01T00:00:00.000Z' }));
  brain.upsertModelRegistryEntry({
    id: `${rowId}:${modelId}`,
    providerId: rowId,
    modelId,
    displayName: modelId,
    capabilities: ['chat'],
    enabled: true,
    source: 'portkey',
    gatewayType: 'portkey',
    verificationStatus: 'live',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  });
}

function anthropicFetchStub(calls) {
  return async (url, options) => {
    calls.push({ url: String(url), headers: options.headers || {} });
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      async json() {
        return { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn' };
      },
    };
  };
}

test('an anthropic integration row resolves to a Portkey provider and posts to <base_url>/messages, not /v1/v1/messages', async () => {
  await withBrainDb(async () => {
    seedGateway();
    seedIntegration({ rowId: 'portkey-int-c1-anthropic-prod', slug: 'anthropic-prod', type: 'anthropic', modelId: 'claude-sonnet-4-5-20260101' });

    const route = await resolveModelSelection('claude-sonnet-4-5-20260101', 'anthropic');
    assert.equal(route.provider, 'anthropic');

    const calls = [];
    const provider = createClient('anthropic', { ...route.providerConfig, _fetch: anthropicFetchStub(calls) });
    assert.equal(provider._isPortkey, true, 'the integration row must resolve to the Portkey fetch wrapper, not the Anthropic SDK');

    await provider.chat({ model: route.model, messages: [{ role: 'user', content: 'hi' }] });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://gw.example/v1/messages');
    assert.equal(calls[0].headers['x-portkey-api-key'], GATEWAY_KEY);
    assert.equal(calls[0].headers['x-portkey-provider'], '@anthropic-prod');
    assert.equal(calls[0].headers['x-api-key'], undefined);
  });
});

test('an openai integration row sends x-portkey-api-key and x-portkey-provider on the wire', async () => {
  await withBrainDb(async () => {
    seedGateway();
    seedIntegration({ rowId: 'portkey-int-c1-openai-marketplace', slug: 'openai-marketplace', type: 'openai', modelId: 'gpt-5.6-sol' });

    const route = await resolveModelSelection('gpt-5.6-sol', 'openai');
    assert.equal(route.provider, 'openai');

    const calls = [];
    // llm/openai.js hands the SDK its own `fetch` shim (ca-trust-fetch), so a
    // globalThis.fetch stub is bypassed and the net-guard blocks the request. Inject the
    // stub through the provider's `_fetch` seam (same convention as anthropic).
    const fetchStub = async (url, options = {}) => {
      const headers = options.headers && typeof options.headers.forEach === 'function'
        ? Object.fromEntries([...options.headers].map(([key, value]) => [String(key).toLowerCase(), value]))
        : Object.fromEntries(Object.entries(options.headers || {}).map(([key, value]) => [String(key).toLowerCase(), value]));
      calls.push({ url: String(url), headers });
      return new Response(JSON.stringify({
        id: 'chatcmpl-1',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const provider = createClient('openai', { ...route.providerConfig, _fetch: fetchStub });
    await provider.chat({ model: route.model, messages: [{ role: 'user', content: 'hi' }] });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers['x-portkey-api-key'], GATEWAY_KEY);
    assert.equal(calls[0].headers['x-portkey-provider'], '@openai-marketplace');
  });
});

test('a Portkey route group keeps x-portkey-api-key while x-portkey-config replaces the row-level slug header', async () => {
  await withBrainDb(async () => {
    seedGateway();
    seedIntegration({ rowId: 'portkey-int-c1-openai-a', slug: 'openai-marketplace', type: 'openai', modelId: 'gpt-5.6-sol' });
    seedIntegration({ rowId: 'portkey-int-c1-openai-b', slug: 'openai-marketpl-0970ea', type: 'openai', modelId: 'gpt-5.6-sol' });
    upsertRouteGroup(brain, {
      vendorType: 'openai',
      modelId: 'gpt-5.6-sol',
      strategy: { mode: 'fallback' },
      targets: [{ provider_row_id: 'portkey-int-c1-openai-a' }, { provider_row_id: 'portkey-int-c1-openai-b' }],
    }, { source: 'user' });

    const route = await resolveModelSelection('gpt-5.6-sol', 'openai');
    assert.equal(route.routeGroupGatewayKind, 'portkey');

    const calls = [];
    // Same `_fetch` seam as the other Portkey tests — the SDK's ca-trust-fetch shim bypasses globalThis.fetch.
    const fetchStub = async (url, options = {}) => {
      calls.push({
        url: String(url),
        headers: Object.fromEntries([...new Headers(options.headers || {})].map(([key, value]) => [String(key).toLowerCase(), value])),
      });
      return new Response(JSON.stringify({
        id: 'chatcmpl-1',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const provider = createClient('openai', { ...route.providerConfig, _fetch: fetchStub });
    await provider.chat({ model: route.model, messages: [{ role: 'user', content: 'hi' }] });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers['x-portkey-api-key'], GATEWAY_KEY);
    assert.ok(calls[0].headers['x-portkey-config'], 'the compiled group config must reach the wire');
    assert.equal(calls[0].headers['x-portkey-provider'], undefined);
    assert.equal(calls[0].headers['x-portkey-virtual-key'], undefined);
    // No unread request body field is smuggled onto the route.
    assert.equal(route.providerConfig.extraBody, undefined);
  });
});
