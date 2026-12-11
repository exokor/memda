'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildWorkerRoute,
  normalizeRouteBaseUrl,
  upstreamApisForRow,
  routeDeploymentConfigRevision,
  servableAgents,
  VENDOR_DEFAULT_BASE_URLS,
  CLI_EFFORT_LEVELS,
  reasoningParamsForRoute,
  routeReasoningLevels,
  routeReasoningLevelsForRow,
  CLAUDE_CLI_EFFORT_LEVELS,
  routeModelReasoningLevels,
  routeModelReasoningLevelsForRow,
} = require('../llm/worker-route');
const { resolveReasoningControl } = require('../llm/reasoning-control');
const { isPortkeyRouteRow, portkeyRequestHeaders } = require('../llm/portkey');
const { probeWorkerCapability } = require('../llm/worker-capability-probe');
const { requestProbe } = require('../bin/probe-worker-capability');

const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'worker-route-rows.json');
const rows = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
const rowById = Object.fromEntries(rows.map(row => [row.id, row]));

// Table-driven expectations per rule, written explicitly.
const RULE_TABLE_CASES = [
  {
    id: 'portkey-anthropic',
    routable: true, unroutable_reason: null,
    upstream_apis: ['anthropic-messages'],
    base_url: 'https://gw.example/v1',
    low: {}, off: {},
  },
  {
    id: 'portkey-modal',
    routable: true, unroutable_reason: null,
    upstream_apis: ['openai-chat'],
    base_url: 'https://gw.example/v1',
    low: { reasoning_effort: 'low' }, off: { reasoning_effort: 'none' },
  },
  {
    id: 'portkey-openai',
    routable: true, unroutable_reason: null,
    upstream_apis: ['openai-responses', 'openai-chat'],
    base_url: 'https://gw.example/v1',
    low: { reasoning_effort: 'low' }, off: {},
  },
  {
    id: 'portkey-openrouter',
    routable: true, unroutable_reason: null,
    upstream_apis: ['openai-responses', 'openai-chat'],
    base_url: 'https://gw.example/v1',
    low: {}, off: {},
  },
  {
    id: 'bare-gateway',
    routable: false, unroutable_reason: 'gateway_credential_row',
    upstream_apis: [],
    base_url: 'https://gw.example/v1',
    low: {}, off: {},
  },
  {
    id: 'direct-zai',
    routable: true, unroutable_reason: null,
    upstream_apis: ['openai-chat'],
    base_url: 'https://api.z.ai/api/coding/paas/v4',
    low: { thinking: { type: 'enabled' } }, off: { thinking: { type: 'disabled' } },
  },
  {
    id: 'direct-anthropic-key',
    routable: true, unroutable_reason: null,
    upstream_apis: ['anthropic-messages'],
    base_url: 'https://api.anthropic.com/v1',
    low: {}, off: {},
  },
  {
    id: 'direct-anthropic-oauth',
    routable: true, unroutable_reason: null,
    upstream_apis: ['anthropic-messages'],
    base_url: 'https://api.anthropic.com/v1',
    low: {}, off: {},
  },
  {
    id: 'box-a',
    routable: true, unroutable_reason: null,
    upstream_apis: ['openai-chat'],
    base_url: 'https://box-a.example:8443/v1',
    low: { reasoning_effort: 'low' }, off: {},
  },
  {
    id: 'ollama-nourl',
    routable: false, unroutable_reason: 'no_base_url',
    upstream_apis: [],
    base_url: null,
    low: {}, off: {},
  },
  {
    id: 'google-native',
    routable: false, unroutable_reason: 'native_wire_only',
    upstream_apis: [],
    base_url: 'https://generativelanguage.example/v1beta/v1',
    low: {}, off: {},
  },
  {
    id: 'deepseek-nourl',
    row: { id: 'deepseek-nourl', type: 'deepseek', base_url: null, custom_headers: null, api_key_encrypted: 'sk-ds-test-example-key' },
    routable: true, unroutable_reason: null,
    upstream_apis: ['openai-chat'],
    base_url: 'https://api.deepseek.com/v1',
    low: { reasoning_effort: 'low' }, off: {},
  },
  {
    id: 'moonshot-nourl',
    row: { id: 'moonshot-nourl', type: 'moonshot', base_url: null, custom_headers: null, api_key_encrypted: 'sk-ms-test-example-key' },
    routable: true, unroutable_reason: null,
    upstream_apis: ['openai-chat'],
    base_url: 'https://api.moonshot.ai/v1',
    low: { thinking: 'enabled' }, off: { thinking: 'disabled' },
  },
  {
    id: 'zai-nourl',
    row: { id: 'zai-nourl', type: 'zai', base_url: null, custom_headers: null, api_key_encrypted: 'zk-zai-test-example-key' },
    routable: true, unroutable_reason: null,
    upstream_apis: ['openai-chat'],
    base_url: 'https://api.z.ai/api/paas/v4',
    low: { thinking: { type: 'enabled' } }, off: { thinking: { type: 'disabled' } },
  },
];

test('buildWorkerRoute matches the rule table for every fixture row', () => {
  for (const expected of RULE_TABLE_CASES) {
    const row = expected.row || rowById[expected.id];
    assert.ok(row, `fixture row ${expected.id} must exist`);
    const route = buildWorkerRoute(row);
    assert.equal(route.routable, expected.routable, `${expected.id}.routable`);
    assert.equal(route.unroutable_reason, expected.unroutable_reason, `${expected.id}.unroutable_reason`);
    assert.deepEqual(route.upstream_apis, expected.upstream_apis, `${expected.id}.upstream_apis`);
    assert.equal(route.base_url, expected.base_url, `${expected.id}.base_url`);
    assert.deepEqual(route.reasoning_params.low, expected.low, `${expected.id}.reasoning_params.low`);
    assert.deepEqual(route.reasoning_params.off, expected.off, `${expected.id}.reasoning_params.off`);
  }
});

test('openai/deepseek omit reasoning_effort entirely at level off (it is not a valid value)', () => {
  const deepseek = buildWorkerRoute({ id: 'ds', type: 'deepseek', base_url: 'https://ds.example', api_key_encrypted: 'k' });
  assert.deepEqual(deepseek.reasoning_params.off, {});
  assert.deepEqual(deepseek.reasoning_params.medium, { reasoning_effort: 'medium' });
});

// Modal (SGLang behind Portkey) speaks the OpenAI-standard
// reasoning_effort at every level; off maps to 'none'.
test('modal routes send OpenAI reasoning_effort at every level; off is \'none\'', () => {
  const route = buildWorkerRoute({ id: 'm', type: 'modal', base_url: 'https://modal.example/v1' });
  assert.deepEqual(route.reasoning_params, {
    low: { reasoning_effort: 'low' },
    medium: { reasoning_effort: 'medium' },
    xhigh: { reasoning_effort: 'xhigh' },
    off: { reasoning_effort: 'none' },
  });
});

// The modal branch is type-gated, not chat-capability-gated — other
// hosted vendor types keep {} until each is probed, and modal fragments carry
// reasoning_effort and nothing else.
test('other hosted vendor types keep {} until probed; modal fragments carry only reasoning_effort', () => {
  for (const type of ['fireworks-ai', 'vertex-ai', 'bedrock']) {
    const route = buildWorkerRoute({ id: `t-${type}`, type, base_url: 'https://h.example/v1' });
    assert.deepEqual(route.reasoning_params, { low: {}, medium: {}, xhigh: {}, off: {} }, `${type}.reasoning_params`);
  }
  const openrouter = buildWorkerRoute(rowById['portkey-openrouter']);
  assert.deepEqual(openrouter.reasoning_params, { low: {}, medium: {}, xhigh: {}, off: {} }, 'portkey-openrouter.reasoning_params');
  const modal = buildWorkerRoute(rowById['portkey-modal']);
  for (const level of ['low', 'medium', 'xhigh', 'off']) {
    assert.deepEqual(Object.keys(modal.reasoning_params[level]), ['reasoning_effort'], `portkey-modal.${level} keys`);
  }
});

// Header parity — every Portkey-marked row's headers must equal
// portkeyRequestHeaders(row) exactly, and carry the runtime-written key.
test('Portkey rows get exactly portkeyRequestHeaders(row), including x-portkey-api-key', () => {
  for (const row of rows) {
    if (!isPortkeyRouteRow(row)) continue;
    const route = buildWorkerRoute(row);
    const expected = portkeyRequestHeaders(row);
    assert.deepEqual(route.headers, expected, `${row.id}.headers must equal portkeyRequestHeaders(row)`);
    assert.ok(route.headers['x-portkey-api-key'], `${row.id}.headers must carry x-portkey-api-key`);
  }
});

// Direct Anthropic auth shapes.
test('direct Anthropic rows pick x-api-key or oauth Bearer + anthropic-beta', () => {
  const keyed = buildWorkerRoute(rowById['direct-anthropic-key']);
  assert.equal(keyed.headers['x-api-key'], rowById['direct-anthropic-key'].api_key_encrypted);
  assert.equal(keyed.headers.authorization, undefined);

  const oauth = buildWorkerRoute(rowById['direct-anthropic-oauth']);
  assert.equal(oauth.headers.authorization, `Bearer ${rowById['direct-anthropic-oauth'].api_key_encrypted}`);
  assert.equal(oauth.headers['anthropic-beta'], 'interleaved-thinking-2025-05-14,oauth-2025-04-20');
  assert.equal(oauth.headers['x-api-key'], undefined);
});

// box-a bearer + passthrough fields; unroutable rows.
test('box-a headers/passthrough fields and unroutable-row shapes', () => {
  const boxA = buildWorkerRoute(rowById['box-a']);
  assert.equal(boxA.headers.authorization, `Bearer ${rowById['box-a'].api_key_encrypted}`);
  assert.equal(boxA.ca_cert_pem, rowById['box-a'].ca_cert_pem);
  assert.equal(boxA.max_output_tokens, 16384);

  const ollama = buildWorkerRoute(rowById['ollama-nourl']);
  assert.equal(ollama.routable, false);
  assert.equal(ollama.unroutable_reason, 'no_base_url');
  assert.deepEqual(ollama.headers, {});

  const gateway = buildWorkerRoute(rowById['bare-gateway']);
  assert.equal(gateway.unroutable_reason, 'gateway_credential_row');

  const google = buildWorkerRoute(rowById['google-native']);
  assert.equal(google.unroutable_reason, 'native_wire_only');
});

// includeSecrets: false.
test('includeSecrets false omits headers, reports has_credential, never leaks key strings', () => {
  for (const row of rows) {
    const route = buildWorkerRoute(row, { includeSecrets: false });
    assert.equal(route.headers, undefined, `${row.id}.headers must be omitted`);
    assert.equal(typeof route.has_credential, 'boolean', `${row.id}.has_credential must be boolean`);
    const key = row.api_key_encrypted || row.api_key || '';
    if (key) {
      assert.ok(!JSON.stringify(route).includes(key), `${row.id} result must not contain the raw key string`);
    }
  }
  assert.equal(buildWorkerRoute(rowById['ollama-nourl'], { includeSecrets: false }).has_credential, false);
  assert.equal(buildWorkerRoute(rowById['direct-anthropic-key'], { includeSecrets: false }).has_credential, true);
  assert.equal(buildWorkerRoute(rowById['direct-zai'], { includeSecrets: false }).has_credential, true);
});

// normalizeRouteBaseUrl table.
test('normalizeRouteBaseUrl normalizes trailing slashes and version segments', () => {
  const cases = [
    ['https://h', 'https://h/v1'],
    ['https://h/', 'https://h/v1'],
    ['https://h/v1', 'https://h/v1'],
    ['https://h/v1/', 'https://h/v1'],
    ['https://api.z.ai/api/coding/paas/v4', 'https://api.z.ai/api/coding/paas/v4'],
    ['http://127.0.0.1:11434', 'http://127.0.0.1:11434/v1'],
    ['', null],
    ['   ', null],
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeRouteBaseUrl(input), expected, `normalizeRouteBaseUrl(${JSON.stringify(input)})`);
  }
});

// servableAgents.
test('servableAgents maps upstream_apis to servable coding agents', () => {
  assert.deepEqual(servableAgents(['anthropic-messages']), ['claude']);
  assert.deepEqual(servableAgents(['openai-responses', 'openai-chat']), ['claude', 'codex']);
  assert.deepEqual(servableAgents(['openai-responses']), ['codex']);
  assert.deepEqual(servableAgents([]), []);
});

// Protocol comes only from `type` + Portkey markers.
test('worker-route.js never reads process.env, auth_method, or a base_url substring test', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'llm', 'worker-route.js'), 'utf8');
  assert.ok(!source.includes('process.env'), 'must not read process.env');
  assert.ok(!source.includes('auth_method'), 'must not read row.auth_method');
  assert.ok(!source.includes("includes('portkey"), 'must not substring-test for portkey');
  assert.ok(!source.includes("includes('openai"), 'must not substring-test for openai');
});

// Stray case/whitespace in `type` is normalized before dispatch.
test('a row type with stray case/whitespace behaves like its normalized form', () => {
  const messy = { ...rowById['direct-anthropic-key'], type: ' Anthropic ' };
  const clean = buildWorkerRoute(rowById['direct-anthropic-key']);
  const route = buildWorkerRoute(messy);
  assert.equal(route.type, 'anthropic');
  assert.deepEqual(route.upstream_apis, clean.upstream_apis);
  assert.equal(route.base_url, clean.base_url);
  assert.deepEqual(route.headers, clean.headers);
});

test('worker capability projection is exact-model scoped and credential-free', () => {
  const capabilities = [
    {
      model_id: 'vendor/glm-4.6', harness: 'codex-cli', state: 'observed', revision: 2,
      expires_at: '2026-12-01T00:00:00.000Z', generation_protocol: 'openai-chat',
      count_tokens_mode: 'local-estimate', max_output_tokens: 32768,
      reasoning_field: 'reasoning_effort', reasoning_replay: null, effort_params: { high: { reasoning_effort: 'high' } },
      count_tokenizer: { format: 'huggingface-json-v1', tokenizer_sha256: 'a'.repeat(64), config_sha256: 'b'.repeat(64),
        template_sha256: 'c'.repeat(64), calibration_sha256: 'd'.repeat(64), max_input_bytes: 262144, max_messages: 128,
        max_tools: 16, extra_tokens: 3, parameters: { reasoning_effort: 'high', clear_thinking: true } },
      default_effort: 'low',
      api_key: 'must-not-leak',
    },
    {
      model_id: 'vendor/glm-4.6-air', harness: 'codex-cli', state: 'production', revision: 1,
      expires_at: '2026-12-01T00:00:00.000Z', generation_protocol: 'openai-chat',
      count_tokens_mode: 'upstream', max_output_tokens: null, reasoning_field: null, reasoning_replay: null, effort_params: null,
      default_effort: null,
    },
    {
      provider_id: 'other-route', model_id: 'vendor/other-model', harness: 'codex-cli', state: 'production', revision: 1,
      expires_at: '2026-12-01T00:00:00.000Z', generation_protocol: 'openai-chat',
      count_tokens_mode: 'upstream', max_output_tokens: null, reasoning_field: null, effort_params: null,
    },
  ];
  const route = buildWorkerRoute({ id: 'modal-shared', type: 'modal', base_url: 'https://modal.example/v1' }, {
    includeSecrets: false,
    capabilityRows: capabilities,
  });
  assert.deepEqual(route.worker_capabilities, [
    {
      model_id: 'vendor/glm-4.6', harness: 'codex-cli', state: 'observed', revision: 2,
      expires_at: '2026-12-01T00:00:00.000Z', generation_protocol: 'openai-chat',
      count_tokens_mode: 'local-estimate', max_output_tokens: 32768,
      reasoning_field: 'reasoning_effort', reasoning_replay: null, effort_params: { high: { reasoning_effort: 'high' } },
      count_tokenizer: { format: 'huggingface-json-v1', tokenizer_sha256: 'a'.repeat(64), config_sha256: 'b'.repeat(64),
        template_sha256: 'c'.repeat(64), calibration_sha256: 'd'.repeat(64), max_input_bytes: 262144, max_messages: 128,
        max_tools: 16, extra_tokens: 3, parameters: { reasoning_effort: 'high', clear_thinking: true } },
      default_effort: 'low',
    },
    {
      model_id: 'vendor/glm-4.6-air', harness: 'codex-cli', state: 'production', revision: 1,
      expires_at: '2026-12-01T00:00:00.000Z', generation_protocol: 'openai-chat',
      count_tokens_mode: 'upstream', max_output_tokens: null, reasoning_field: null, reasoning_replay: null, effort_params: null,
      count_tokenizer: null,
      default_effort: null,
    },
  ]);
  assert.ok(!JSON.stringify(route).includes('must-not-leak'));
});

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

function probeProvider(type = 'anthropic') {
  return {
    id: 'probe-provider', type, base_url: 'https://provider.example/v1',
    api_key_encrypted: 'probe-secret-key', custom_headers: '{}',
  };
}

test('worker probe: Messages generation succeeds while count_tokens failure is reported safely', async () => {
  const calls = [];
  const result = await probeWorkerCapability({
    provider: probeProvider(), model_id: 'vendor/model', harness: 'claude-code',
    generation_protocol: 'anthropic-messages',
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      return calls.length === 1
        ? jsonResponse(200, { type: 'message', id: 'msg_1', content: [{ type: 'text', text: 'secret generated output' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } })
        : jsonResponse(500, { error: 'count failed with secret' });
    },
  });
  assert.equal(result.generation_ok, true);
  assert.equal(result.outcome, 'observed');
  assert.equal(result.count_tokens.worked, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(JSON.stringify(result).includes('secret'), false);
  assert.equal(JSON.stringify(calls).includes('probe-secret-key'), true);
  assert.equal(JSON.stringify(result).includes('probe-secret-key'), false);
  assert.equal(calls[0].options.body.includes('secret generated output'), false);
});

test('worker probe: OpenAI Chat and Responses accept their own response shapes', async () => {
  const chat = await probeWorkerCapability({
    provider: probeProvider('modal'), model_id: 'm', harness: 'codex-cli', generation_protocol: 'openai-chat',
    fetchImpl: async () => jsonResponse(200, { id: 'chatcmpl_1', choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { total_tokens: 4 } }),
  });
  assert.equal(chat.generation_ok, true);
  assert.equal(chat.stop_reason, 'stop');
  const responses = await probeWorkerCapability({
    provider: probeProvider('openai'), model_id: 'm', harness: 'codex-cli', generation_protocol: 'openai-responses',
    fetchImpl: async () => jsonResponse(200, { id: 'resp_1', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }], usage: { input_tokens: 2, output_tokens: 1 } }),
  });
  assert.equal(responses.generation_ok, true);
  assert.equal(responses.stop_reason, 'completed');
});

test('worker probe: thinking-only Anthropic and reasoning-only Chat responses remain observed protocol results', async () => {
  const anthropic = await probeWorkerCapability({
    provider: probeProvider(), model_id: 'vendor/glm', harness: 'claude-code', generation_protocol: 'anthropic-messages',
    fetchImpl: async () => jsonResponse(200, {
      type: 'message', id: 'msg_thinking', content: [{ type: 'thinking', thinking: 'private reasoning', signature: 'signature' }],
      stop_reason: 'max_tokens', usage: { input_tokens: 4, output_tokens: 64 },
    }),
  });
  assert.equal(anthropic.generation_ok, true);
  assert.equal(anthropic.outcome, 'observed');
  assert.equal(anthropic.stop_reason, 'max_tokens');
  assert.equal(JSON.stringify(anthropic).includes('private reasoning'), false);

  const chat = await probeWorkerCapability({
    provider: probeProvider('modal'), model_id: 'vendor/glm', harness: 'codex-cli', generation_protocol: 'openai-chat',
    fetchImpl: async () => jsonResponse(200, {
      id: 'chatcmpl_reasoning', choices: [{
        message: { role: 'assistant', content: null, reasoning_content: 'private reasoning' }, finish_reason: 'length',
      }], usage: { completion_tokens: 64 },
    }),
  });
  assert.equal(chat.generation_ok, true);
  assert.equal(chat.outcome, 'observed');
  assert.equal(chat.stop_reason, 'length');
  assert.equal(JSON.stringify(chat).includes('private reasoning'), false);
});

test('worker probe: malformed shapes fail and unsupported route/protocol pairs make no request', async () => {
  const malformed = await probeWorkerCapability({
    provider: probeProvider('modal'), model_id: 'm', harness: 'codex-cli', generation_protocol: 'openai-chat',
    fetchImpl: async () => jsonResponse(200, { choices: [] }),
  });
  assert.equal(malformed.generation_ok, false);
  assert.equal(malformed.protocol_shape_valid, false);
  let requests = 0;
  await assert.rejects(probeWorkerCapability({
    provider: probeProvider('anthropic'), model_id: 'm', harness: 'claude-code', generation_protocol: 'openai-chat',
    fetchImpl: async () => { requests += 1; return jsonResponse(200, {}); },
  }), /does not support/);
  assert.equal(requests, 0);
});

test('worker probe can test an explicitly recorded exact protocol beyond route-type hints', async () => {
  let calls = 0;
  const candidate = {
    provider_id: 'probe-provider', model_id: 'glm-5-3', harness: 'claude-code',
    state: 'observed', generation_protocol: 'anthropic-messages',
    expires_at: '2099-01-01T00:00:00.000Z',
  };
  const result = await probeWorkerCapability({
    provider: probeProvider('modal'), model_id: 'glm-5-3', harness: 'claude-code',
    generation_protocol: 'anthropic-messages', candidate,
    fetchImpl: async (_url, options) => {
      calls += 1;
      assert.equal(options.redirect, 'error');
      return calls === 1
        ? jsonResponse(200, { type: 'message', id: 'msg_1', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' })
        : jsonResponse(500, { error: 'count unsupported' });
    },
  });
  assert.equal(result.generation_ok, true);
  assert.equal(result.count_tokens.worked, false);
  assert.equal(calls, 2);

  await assert.rejects(probeWorkerCapability({
    provider: probeProvider('modal'), model_id: 'another-model', harness: 'claude-code',
    generation_protocol: 'anthropic-messages', candidate,
    fetchImpl: async () => { calls += 1; return jsonResponse(200, {}); },
  }), /does not support/);
  assert.equal(calls, 2, 'a different model cannot borrow the candidate claim');
});

test('worker probe: rejects generation protocols unsupported by the harness before network egress', async () => {
  for (const [harness, generation_protocol] of [
    ['claude-code', 'openai-responses'],
    ['codex-cli', 'anthropic-messages'],
  ]) {
    let requests = 0;
    await assert.rejects(probeWorkerCapability({
      provider: probeProvider('openai'), model_id: 'm', harness, generation_protocol,
      fetchImpl: async () => { requests += 1; return jsonResponse(200, {}); },
    }), (error) => {
      assert.equal(error.status, 400);
      assert.match(error.message, /generation_protocol.*harness/i);
      return true;
    });
    assert.equal(requests, 0);
  }
});

test('worker probe: responses over 64 KiB and timed out requests fail with sanitized status', async () => {
  const oversized = await probeWorkerCapability({
    provider: probeProvider('modal'), model_id: 'm', harness: 'codex-cli', generation_protocol: 'openai-chat',
    fetchImpl: async () => new Response('x'.repeat(65 * 1024), { status: 200 }),
  }).catch((error) => error);
  assert.equal(oversized.status, 502);
  const timedOut = await probeWorkerCapability({
    provider: probeProvider('modal'), model_id: 'm', harness: 'codex-cli', generation_protocol: 'openai-chat', timeoutMs: 10,
    fetchImpl: (_url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => {
      const error = new Error('secret'); error.name = 'AbortError'; reject(error);
    }, { once: true })),
  }).catch((error) => error);
  assert.equal(timedOut.status, 504);
  assert.equal(timedOut.message.includes('secret'), false);
});

test('worker capability CLI bounds Memda response bytes and request time', async () => {
  await assert.rejects(requestProbe('https://memda.example/probe', {}, {
    fetchImpl: async () => new Response('x'.repeat(65 * 1024), { status: 200 }),
  }), /exceeded 64 KiB/);

  await assert.rejects(requestProbe('https://memda.example/probe', {}, {
    timeoutMs: 10,
    fetchImpl: (_url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    }),
  }), /timed out/);
});

test('worker capability CLI replaces malformed response parse errors with a fixed message', async () => {
  const secretMarker = 'memda-secret-response-marker';
  await assert.rejects(requestProbe('https://memda.example/probe', {}, {
    fetchImpl: async () => new Response(`{"error":"${secretMarker}`, { status: 200 }),
  }), (error) => {
    assert.equal(error.message, 'Memda returned an invalid response');
    assert.equal(error.message.includes(secretMarker), false);
    return true;
  });
});

test('a typesafe row is unroutable as native_wire_only even with a base_url', () => {
  const { upstreamApisForRow } = require('../llm/worker-route');
  const r = upstreamApisForRow({ type: 'typesafe', base_url: 'https://api.typesafe.ai' });
  assert.equal(r.routable, false);
  assert.equal(r.unroutable_reason, 'native_wire_only');
  assert.deepEqual(r.upstream_apis, []);
});

// A keyed direct row of the three vendor-default types with a
// blank base_url is routable on the openai-chat wire shape and derives its
// route base_url from the same vendor default the in-process client uses.
test('a blank base_url row of a vendor-default type is routable and gets the vendor default URL', () => {
  const derived = upstreamApisForRow({ type: 'deepseek', base_url: null });
  assert.deepEqual(derived, {
    routable: true, unroutable_reason: null,
    upstream_apis: ['openai-chat'],
    base_url_default: 'https://api.deepseek.com',
  });
  assert.equal(
    buildWorkerRoute({ id: 'deepseek-default', type: 'deepseek', base_url: null, api_key_encrypted: 'k' }).base_url,
    'https://api.deepseek.com/v1',
  );

  const moonshot = upstreamApisForRow({ type: 'moonshot', base_url: null });
  assert.equal(moonshot.base_url_default, 'https://api.moonshot.ai/v1');
  assert.equal(
    buildWorkerRoute({ id: 'moonshot-default', type: 'moonshot', base_url: null, api_key_encrypted: 'k' }).base_url,
    'https://api.moonshot.ai/v1',
  );

  const zai = upstreamApisForRow({ type: 'zai', base_url: null });
  assert.equal(zai.base_url_default, 'https://api.z.ai/api/paas/v4/');
  assert.equal(
    buildWorkerRoute({ id: 'zai-default', type: 'zai', base_url: null, api_key_encrypted: 'k' }).base_url,
    'https://api.z.ai/api/paas/v4',
  );
});

test('other types with a blank base_url stay no_base_url with no base_url_default key', () => {
  for (const type of ['ollama', 'openai', 'anthropic']) {
    const derived = upstreamApisForRow({ type, base_url: null });
    assert.equal(derived.routable, false, `${type}.routable`);
    assert.equal(derived.unroutable_reason, 'no_base_url', `${type}.unroutable_reason`);
    assert.deepEqual(derived.upstream_apis, [], `${type}.upstream_apis`);
    assert.equal('base_url_default' in derived, false, `${type} must not gain a base_url_default key`);
  }
});

test('a row with its own base_url keeps it and gains no base_url_default key', () => {
  const derived = upstreamApisForRow({ type: 'zai', base_url: 'https://api.z.ai/api/coding/paas/v4' });
  assert.equal(derived.routable, true);
  assert.equal(derived.unroutable_reason, null);
  assert.deepEqual(derived.upstream_apis, ['openai-chat']);
  assert.equal('base_url_default' in derived, false);
  const route = buildWorkerRoute({ id: 'zai-coding', type: 'zai', base_url: 'https://api.z.ai/api/coding/paas/v4', api_key_encrypted: 'k' });
  assert.equal(route.base_url, 'https://api.z.ai/api/coding/paas/v4');
  assert.equal('base_url_default' in route, false);
});

// The derivation table is pinned to the in-process clients' own
// DEFAULT_BASE_URL — the two can never drift apart silently.
test('VENDOR_DEFAULT_BASE_URLS equals each provider module\'s DEFAULT_BASE_URL', () => {
  assert.deepEqual(Object.keys(VENDOR_DEFAULT_BASE_URLS).sort(), ['deepseek', 'moonshot', 'zai']);
  const modules = {
    deepseek: require('../llm/deepseek'),
    moonshot: require('../llm/moonshot'),
    zai: require('../llm/zai'),
  };
  for (const [type, url] of Object.entries(VENDOR_DEFAULT_BASE_URLS)) {
    assert.equal(url, modules[type].DEFAULT_BASE_URL, `VENDOR_DEFAULT_BASE_URLS.${type}`);
  }
});

test('buildWorkerRoute: profile facts are projected, and absent facts yield empty maps', () => {
  const row = rows[0];
  const bare = buildWorkerRoute(row, { includeSecrets: false });
  assert.deepEqual(bare.execution_profiles, {});
  assert.deepEqual(bare.max_output_tokens_facts, {});
  const profileFacts = { execution_profiles: { m: { 'claude-code': { max_turns: 60 } } }, max_output_tokens_facts: { m: 8192 } };
  const withFacts = buildWorkerRoute(row, { includeSecrets: false, profileFacts });
  assert.deepEqual(withFacts.execution_profiles, profileFacts.execution_profiles);
  assert.deepEqual(withFacts.max_output_tokens_facts, { m: 8192 });
});

test('buildWorkerRoute: exact model deployment metadata and unavailable status are explicit', () => {
  const row = { id: 'route-deploy', type: 'openai', base_url: 'https://api.example/v1' };
  const deployment = {
    version: 1, providerId: 'route-deploy', routeId: 'route-deploy', wireModelId: 'same-slug',
    identityId: 'vendor/model-a', factsRevision: 'a'.repeat(64), protocol: 'openai-responses',
    contextTokens: 128000, inputTokens: null, maxOutputTokens: 8192, limitsSource: 'vendor',
    sourceKey: 'model-facts-provider-api', observedAt: '2026-10-13T00:00:00.000Z',
    inputModalities: ['text'], toolCalling: null, reasoningLevels: [],
  };
  const metadata = { ...deployment };
  const { modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');
  const revision = modelDeploymentsHash([deployment]);
  const route = buildWorkerRoute(row, { includeSecrets: false, profileFacts: {
    execution_profiles: { 'same-slug': {} }, max_output_tokens_facts: { 'same-slug': 8192 },
    model_deployments: [metadata], metadata_revision: revision,
  } });
  assert.deepEqual(route.model_deployments, [metadata]);
  assert.equal(route.metadata_revision, revision);
  assert.equal(route.metadata_status, 'available');
  const unavailable = buildWorkerRoute(row, { includeSecrets: false, profileFacts: { metadata_status: 'unavailable' } });
  assert.equal(unavailable.metadata_status, 'unavailable');
  assert.equal(unavailable.model_deployments, null);
});

test('route deployment config revision changes for endpoint/policy drift without hashing credentials', () => {
  const row = { id: 'route-fingerprint', type: 'openai', base_url: 'https://api.example/v1', api_key: 'key-a', reasoning_effort_default: 'low' };
  const original = routeDeploymentConfigRevision({ row });
  const moved = routeDeploymentConfigRevision({ row: { ...row, base_url: 'https://api.example/v2' } });
  const policyChanged = routeDeploymentConfigRevision({ row: { ...row, reasoning_effort_default: 'xhigh' } });
  const protocolChanged = routeDeploymentConfigRevision({ row: { ...row, type: 'anthropic' } });
  const credentialChanged = routeDeploymentConfigRevision({ row: { ...row, api_key: 'key-b' } });
  assert.notEqual(original, moved);
  assert.notEqual(original, policyChanged);
  assert.notEqual(original, protocolChanged);
  assert.equal(original, credentialChanged);
  assert.doesNotMatch(original, /key-a|key-b|https?:/i);
});

test('model deployment facts use supplied database/fact readers and preserve truthful route limits', () => {
  const { buildModelDeploymentFacts } = require('../brain/model-deployment-facts');
  const rows = [
    { provider_id: 'route-facts', model_id: 'operator-model', max_context_tokens: 100000, max_output_tokens: 4096, registry_source: 'manual', last_seen_at: '2026-10-12 00:00:00', identity_id: 'vendor/operator-model' },
    { provider_id: 'route-facts', model_id: 'catalog-model', max_context_tokens: 100000, max_output_tokens: 8192, registry_source: 'catalog', last_seen_at: '2026-10-12 00:00:00', identity_id: 'vendor/catalog-model' },
  ];
  const db = { prepare: () => ({ all: () => rows }) };
  const factRows = new Map([
    ['operator-model', { context_window: 200000, max_output_tokens: 8192, source: 'provider-api', updated_at: '2026-10-13 01:00:00', fetched_at: '2026-10-13 00:00:00' }],
    ['catalog-model', { context_window: 200000, max_output_tokens: 16384, source: 'provider-api', updated_at: '2026-10-13 01:00:00', fetched_at: '2026-10-13 00:00:00' }],
  ]);
  const getFacts = (routeConfigRevision) => buildModelDeploymentFacts({ db, providerId: 'route-facts', protocol: 'openai-chat', routeConfigRevision, getFactRow: (id) => factRows.get(id) || null });
  const result = getFacts('a'.repeat(64));
  const moved = getFacts('b'.repeat(64));
  assert.equal(result.model_deployments[0].contextTokens, 100000);
  assert.equal(result.model_deployments[0].limitsSource, 'deployment-override');
  assert.equal(result.model_deployments[1].contextTokens, 100000);
  assert.equal(result.model_deployments[1].limitsSource, 'vendor');
  assert.equal(result.model_deployments[0].observedAt, '2026-10-13T01:00:00.000Z');
  assert.equal(result.metadata_revision.length, 64);
  assert.notEqual(result.model_deployments[0].factsRevision, moved.model_deployments[0].factsRevision);

  const refreshedFacts = new Map([...factRows].map(([id, fact]) => [id, {
    ...fact, fetched_at: '2026-10-14 00:00:00', updated_at: '2026-10-14 01:00:00',
  }]));
  const refreshed = buildModelDeploymentFacts({ db, providerId: 'route-facts', protocol: 'openai-chat', routeConfigRevision: 'a'.repeat(64), getFactRow: (id) => refreshedFacts.get(id) || null });
  assert.equal(refreshed.model_deployments[0].observedAt, '2026-10-14T01:00:00.000Z');
  assert.equal(refreshed.model_deployments[0].factsRevision, result.model_deployments[0].factsRevision, 'a timestamp-only refresh preserves exact deployment identity');
  assert.equal(refreshed.metadata_revision, result.metadata_revision, 'a timestamp-only refresh preserves the route metadata revision');

  const changedRows = rows.map((row) => row.model_id === 'catalog-model' ? { ...row, max_context_tokens: 90000 } : row);
  const changedDb = { prepare: () => ({ all: () => changedRows }) };
  const contextChanged = buildModelDeploymentFacts({ db: changedDb, providerId: 'route-facts', protocol: 'openai-chat', routeConfigRevision: 'a'.repeat(64), getFactRow: (id) => factRows.get(id) || null });
  assert.equal(contextChanged.model_deployments[1].contextTokens, 90000);
  assert.notEqual(contextChanged.model_deployments[1].factsRevision, result.model_deployments[1].factsRevision, 'a real context change creates a new exact revision');
});

test('worker route profile assembler owns feed joins and preserves injected facts/pricing/deployment callbacks', () => {
  const { buildModelRouteProfileFacts } = require('../brain/model-route-profile-facts');
  const routeRows = [{
    provider_id: 'profile-route', model_id: 'wire-model', identity_id: 'vendor/canonical-model',
    max_context_tokens: null, max_output_tokens: null, registry_source: 'catalog', last_seen_at: '2026-10-13 00:00:00',
  }];
  const db = {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('model_identity_exec_profile')) return [];
          if (sql.includes('r.model_id AS model_id')) return routeRows.map((row) => ({ model_id: row.model_id, identity_id: row.identity_id }));
          if (sql.includes('r.provider_id, r.model_id')) return routeRows;
          throw new Error(`unexpected test query: ${sql}`);
        },
        get() {
          if (sql.includes('SELECT type FROM model_providers')) return { type: 'openai' };
          throw new Error(`unexpected test query: ${sql}`);
        },
      };
    },
  };
  const fact = { context_window: 128000, max_output_tokens: 4096, cost_per_1m_input: 1, source: 'provider-api', updated_at: '2026-10-13 00:00:00' };
  const outputFactCalls = [];
  const deploymentFactCalls = [];
  const priceCalls = [];
  const result = buildModelRouteProfileFacts({
    db, providerId: 'profile-route', protocol: 'openai-chat', routeConfigRevision: 'a'.repeat(64),
    getModelOutputFact(wireId, identityId) {
      outputFactCalls.push([wireId, identityId]);
      return wireId === 'wire-model' && identityId === 'vendor/canonical-model' ? 4096 : null;
    },
    getDeploymentFactRow(id) { deploymentFactCalls.push(id); return id === 'canonical-model' ? fact : null; },
    priceModel(input) { priceCalls.push(input); return { input: 1, output: 2, cacheRead: null, cacheWrite: null, source: 'model-facts' }; },
    buildDeploymentFacts: require('../brain/model-deployment-facts').buildModelDeploymentFacts,
  });
  assert.deepEqual(Object.keys(result.execution_profiles), ['wire-model']);
  assert.equal(result.max_output_tokens_facts['wire-model'], 4096);
  assert.equal(result.pricing['wire-model'].source, 'model-facts');
  assert.equal(result.model_deployments[0].wireModelId, 'wire-model');
  assert.equal(result.model_deployments[0].identityId, 'vendor/canonical-model');
  assert.equal(result.model_deployments[0].contextTokens, 128000);
  assert.equal(result.metadata_revision.length, 64);
  assert.deepEqual(priceCalls, [{ providerId: 'profile-route', providerType: 'openai', modelId: 'wire-model', identityId: 'vendor/canonical-model' }]);
  assert.deepEqual(outputFactCalls, [['wire-model', 'vendor/canonical-model']], 'the assembler receives only the resolved numeric output fact');
  assert.ok(deploymentFactCalls.includes('canonical-model'), 'deployment capacity uses the separate DB-backed canonical fact reader');

  const unavailable = buildModelRouteProfileFacts({
    db, providerId: 'profile-route', protocol: 'openai-chat', routeConfigRevision: 'a'.repeat(64),
    getModelOutputFact: () => null, getDeploymentFactRow: () => null, priceModel: () => null,
    buildDeploymentFacts() { throw new Error('internal details must not escape'); },
  });
  assert.equal(unavailable.metadata_status, 'unavailable');
  assert.equal(unavailable.model_deployments, null);
});

// routeReasoningLevels is the ordered subset of a route's
// CLI-expressible effort levels whose upstream request fragment is a non-empty
// object. 'off' is never offered — Claude --effort has no off, and Codex 'none'
// reaches the proxy as the route default.
const EXPECTED_ROUTE_LEVELS = {
  'portkey-anthropic': [],
  'portkey-modal': ['low', 'medium', 'xhigh'],
  'portkey-openai': ['low', 'medium', 'xhigh'],
  'portkey-openrouter': [],
  'bare-gateway': [],
  'direct-zai': ['low', 'medium', 'xhigh'],
  'direct-anthropic-key': [],
  'direct-anthropic-oauth': [],
  'box-a': ['low', 'medium', 'xhigh'],
  'ollama-nourl': [],
  'google-native': [],
  'deepseek-nourl': ['low', 'medium', 'xhigh'],
  'moonshot-nourl': ['low', 'medium', 'xhigh'],
  'zai-nourl': ['low', 'medium', 'xhigh'],
};

test('routeReasoningLevels is the CLI effort subset of the per-level request fragments', () => {
  assert.ok(Object.isFrozen(CLI_EFFORT_LEVELS), 'CLI_EFFORT_LEVELS is frozen');
  assert.deepEqual([...CLI_EFFORT_LEVELS], ['low', 'medium', 'xhigh'], 'off is never a CLI effort level');
  for (const expected of RULE_TABLE_CASES) {
    const row = expected.row || rowById[expected.id];
    assert.ok(row, `fixture row ${expected.id} must exist`);
    const apis = upstreamApisForRow(row).upstream_apis;
    assert.deepEqual(
      routeReasoningLevels(reasoningParamsForRoute(row.type, apis)),
      EXPECTED_ROUTE_LEVELS[expected.id],
      `${expected.id}.routeReasoningLevels`,
    );
    assert.deepEqual(routeReasoningLevelsForRow(row), EXPECTED_ROUTE_LEVELS[expected.id], `${expected.id}.routeReasoningLevelsForRow`);
  }
  // The three route shapes, spelled out explicitly.
  assert.deepEqual(routeReasoningLevels(reasoningParamsForRoute('modal', ['openai-chat'])), ['low', 'medium', 'xhigh']);
  assert.deepEqual(routeReasoningLevels(reasoningParamsForRoute('modal', ['anthropic-messages'])), []);
  assert.deepEqual(routeReasoningLevels(reasoningParamsForRoute('fireworks-ai', ['openai-chat'])), []);
  // Null / non-object / empty-object input is never a level source.
  for (const bad of [null, undefined, 'x', 7, [], {}]) {
    assert.deepEqual(routeReasoningLevels(bad), [], `routeReasoningLevels(${JSON.stringify(bad)})`);
  }
});

// buildWorkerRoute publishes reasoning_levels beside the
// untouched reasoning_params fragment map.
test('buildWorkerRoute exposes reasoning_levels and leaves reasoning_params byte-identical', () => {
  const modal = buildWorkerRoute(rowById['portkey-modal']);
  assert.deepEqual(modal.reasoning_levels, ['low', 'medium', 'xhigh']);
  assert.deepEqual(modal.reasoning_params, reasoningParamsForRoute('modal', ['openai-chat']));
  const anthropic = buildWorkerRoute(rowById['portkey-anthropic']);
  assert.deepEqual(anthropic.reasoning_levels, []);
  assert.deepEqual(anthropic.reasoning_params, reasoningParamsForRoute('anthropic', ['anthropic-messages']));
  for (const row of rows) {
    const route = buildWorkerRoute(row);
    assert.deepEqual(route.reasoning_params, reasoningParamsForRoute(route.type, route.upstream_apis), `${row.id}.reasoning_params unchanged`);
  }
});

// buildModelDeploymentFacts stamps the route's CLI effort
// levels on every deployment unless the per-model routePolicy overrides them.
test('buildModelDeploymentFacts applies routeReasoningLevels with the per-model policy winning', () => {
  const { buildModelDeploymentFacts } = require('../brain/model-deployment-facts');
  const deploymentRows = [
    { provider_id: 'route-levels', model_id: 'defaulted', max_context_tokens: 100000, max_output_tokens: 4096, registry_source: 'manual', last_seen_at: '2026-10-12 00:00:00', identity_id: 'vendor/defaulted' },
    { provider_id: 'route-levels', model_id: 'pinned', max_context_tokens: 100000, max_output_tokens: 4096, registry_source: 'manual', last_seen_at: '2026-10-12 00:00:00', identity_id: 'vendor/pinned' },
  ];
  const db = { prepare: () => ({ all: () => deploymentRows }) };
  const build = (extra) => buildModelDeploymentFacts({
    db, providerId: 'route-levels', protocol: 'openai-chat', routeConfigRevision: 'c'.repeat(64),
    getFactRow: () => null, ...extra,
  });

  const levels = ['low', 'medium', 'xhigh'];
  const facts = build({ routeReasoningLevels: levels });
  assert.deepEqual(facts.model_deployments[0].reasoningLevels, levels, 'the route default reaches every deployment');
  assert.deepEqual(facts.model_deployments[1].reasoningLevels, levels);
  levels.push('mutated');
  assert.deepEqual(facts.model_deployments[0].reasoningLevels, ['low', 'medium', 'xhigh'], 'the caller array is copied, never aliased');

  const pinned = build({ routeReasoningLevels: ['low'], routePolicy: { pinned: { reasoningLevels: ['xhigh'] } } });
  assert.deepEqual(pinned.model_deployments[0].reasoningLevels, ['low'], 'a row without a per-model policy gets the route default');
  assert.deepEqual(pinned.model_deployments[1].reasoningLevels, ['xhigh'], 'a per-model routePolicy still wins');

  const empty = build({});
  assert.deepEqual(empty.model_deployments[0].reasoningLevels, [], 'no route levels means today\'s []');

  for (const bad of [['high'], 'low', [1], null, [null]]) {
    assert.throws(() => build({ routeReasoningLevels: bad }), (error) => {
      assert.equal(error.name, 'TypeError');
      assert.equal(error.message, 'routeReasoningLevels invalid');
      return true;
    }, `routeReasoningLevels ${JSON.stringify(bad)} must throw`);
  }

  assert.notEqual(
    facts.model_deployments[0].factsRevision,
    empty.model_deployments[0].factsRevision,
    'the route effort levels change the exact deployment identity',
  );
});

// On an anthropic-messages route the deployment
// levels come from the one (route, wire model) producer rather than the route's
// chat-fragment list, and a per-model routePolicy.reasoningLevels still wins.
test('an anthropic-messages deployment gets the wire model\'s own effort levels, and routePolicy still wins', () => {
  const { buildModelDeploymentFacts } = require('../brain/model-deployment-facts');
  const deploymentRows = [
    { provider_id: 'anthropic-levels', model_id: 'claude-opus-5-5', max_context_tokens: 200000, max_output_tokens: 8192, registry_source: 'manual', last_seen_at: '2026-10-12 00:00:00', identity_id: 'anthropic/claude-opus-5.5' },
    { provider_id: 'anthropic-levels', model_id: 'claude-opus-4-5-20251101', max_context_tokens: 200000, max_output_tokens: 8192, registry_source: 'manual', last_seen_at: '2026-10-12 00:00:00', identity_id: 'anthropic/claude-opus-4.5' },
  ];
  const db = { prepare: () => ({ all: () => deploymentRows }) };
  const build = (extra) => buildModelDeploymentFacts({
    db, providerId: 'anthropic-levels', protocol: 'anthropic-messages', routeConfigRevision: 'd'.repeat(64),
    getFactRow: () => null, ...extra,
  });

  // The route-wide list on an anthropic-messages route is [] (the chat-translate
  // fragment map has no anthropic entry) -- the per-model producer is what makes
  // the route publish anything at all.
  const facts = build({ routeReasoningLevels: [] });
  assert.deepEqual(facts.model_deployments[0].reasoningLevels, ['low', 'medium', 'high', 'xhigh', 'max'], 'Opus 5.5 carries the Claude Code --effort matrix');
  assert.deepEqual(facts.model_deployments[1].reasoningLevels, [], 'a pre-4.6 wire model carries no CLI level');

  // The existing precedence is unchanged: a per-model routePolicy override wins
  // over the derived matrix, and over the (empty) route list.
  const pinned = build({ routeReasoningLevels: [], routePolicy: { 'claude-opus-5-5': { reasoningLevels: ['xhigh'] } } });
  assert.deepEqual(pinned.model_deployments[0].reasoningLevels, ['xhigh'], 'a per-model routePolicy still wins on an anthropic route');
  assert.deepEqual(pinned.model_deployments[1].reasoningLevels, [], 'the other row is untouched by a per-model override');

  // A non-anthropic protocol keeps the route-wide list exactly as before
  // (routePolicy is the only per-model source there).
  const openai = buildModelDeploymentFacts({
    db, providerId: 'anthropic-levels', protocol: 'openai-chat', routeConfigRevision: 'd'.repeat(64),
    getFactRow: () => null, routeReasoningLevels: ['low', 'medium', 'xhigh'],
  });
  assert.deepEqual(openai.model_deployments[0].reasoningLevels, ['low', 'medium', 'xhigh'], 'a non-anthropic route still uses the route list');

  // Every deployment is a fresh array -- no shared identity between descriptors.
  assert.notEqual(facts.model_deployments[0].reasoningLevels, facts.model_deployments[1].reasoningLevels);
  assert.notEqual(facts.model_deployments[0].reasoningLevels, pinned.model_deployments[0].reasoningLevels);
});

// The worker profile assembler forwards the route effort levels
// into every deployment it builds.
test('the worker route profile assembler forwards routeReasoningLevels into every deployment', () => {
  const { buildModelRouteProfileFacts } = require('../brain/model-route-profile-facts');
  const routeRows = [{
    provider_id: 'levels-route', model_id: 'example-model-a', identity_id: 'vendor/canonical-model',
    max_context_tokens: 100000, max_output_tokens: 4096, registry_source: 'catalog', last_seen_at: '2026-10-13 00:00:00',
  }];
  const db = {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('model_identity_exec_profile')) return [];
          if (sql.includes('r.model_id AS model_id')) return routeRows.map((row) => ({ model_id: row.model_id, identity_id: row.identity_id }));
          if (sql.includes('r.provider_id, r.model_id')) return routeRows;
          throw new Error(`unexpected test query: ${sql}`);
        },
        get() {
          if (sql.includes('SELECT type FROM model_providers')) return { type: 'modal' };
          throw new Error(`unexpected test query: ${sql}`);
        },
      };
    },
  };
  const modalRow = { id: 'levels-route', type: 'modal', base_url: 'https://modal.example/v1' };
  const result = buildModelRouteProfileFacts({
    db, providerId: 'levels-route', protocol: 'openai-chat', routeConfigRevision: 'a'.repeat(64),
    routeReasoningLevels: routeReasoningLevelsForRow(modalRow),
    getModelOutputFact: () => null,
    getDeploymentFactRow: () => null,
    priceModel: () => null,
    buildDeploymentFacts: require('../brain/model-deployment-facts').buildModelDeploymentFacts,
  });
  assert.deepEqual(result.model_deployments.map((deployment) => deployment.reasoningLevels), [['low', 'medium', 'xhigh']]);
});

// The (route, wire model) producer's expected
// value for EVERY provider row × four wire model ids, written out cell by cell. A new
// row type cannot land without a table row (the loop throws on a missing
// key), and either producer drifting fails the exact value.
const WIRE_MODEL_IDS = Object.freeze(['claude-opus-5-5', 'claude-opus-4-6', 'claude-opus-4-5-20251101', 'example-model-a']);
const CLAUDE_FIVE_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CLAUDE_FOUR_LEVELS = ['low', 'medium', 'high', 'max'];
const CHAT_THREE_LEVELS = ['low', 'medium', 'xhigh'];
const EXPECTED_MODEL_LEVELS = {
  // anthropic-messages passthrough rows: the Claude CLI ladder for that model
  // (five levels on Claude 5+, four on the 4.6 pair, [] on Opus 4.5 and on any
  // non-Claude id).
  'portkey-anthropic': {
    'claude-opus-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-opus-4-6': ['low', 'medium', 'high', 'max'],
    'claude-opus-4-5-20251101': [],
    'example-model-a': [],
  },
  'direct-anthropic-key': {
    'claude-opus-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-opus-4-6': ['low', 'medium', 'high', 'max'],
    'claude-opus-4-5-20251101': [],
    'example-model-a': [],
  },
  'direct-anthropic-oauth': {
    'claude-opus-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-opus-4-6': ['low', 'medium', 'high', 'max'],
    'claude-opus-4-5-20251101': [],
    'example-model-a': [],
  },
  // Every non-anthropic-messages row: today's fragment-derived value for all
  // four ids — the model id never reaches the chat-translate producer.
  'portkey-modal': {
    'claude-opus-5-5': ['low', 'medium', 'xhigh'],
    'claude-opus-4-6': ['low', 'medium', 'xhigh'],
    'claude-opus-4-5-20251101': ['low', 'medium', 'xhigh'],
    'example-model-a': ['low', 'medium', 'xhigh'],
  },
  'portkey-openai': {
    'claude-opus-5-5': ['low', 'medium', 'xhigh'],
    'claude-opus-4-6': ['low', 'medium', 'xhigh'],
    'claude-opus-4-5-20251101': ['low', 'medium', 'xhigh'],
    'example-model-a': ['low', 'medium', 'xhigh'],
  },
  'portkey-openrouter': {
    'claude-opus-5-5': [],
    'claude-opus-4-6': [],
    'claude-opus-4-5-20251101': [],
    'example-model-a': [],
  },
  'bare-gateway': {
    'claude-opus-5-5': [],
    'claude-opus-4-6': [],
    'claude-opus-4-5-20251101': [],
    'example-model-a': [],
  },
  'direct-zai': {
    'claude-opus-5-5': ['low', 'medium', 'xhigh'],
    'claude-opus-4-6': ['low', 'medium', 'xhigh'],
    'claude-opus-4-5-20251101': ['low', 'medium', 'xhigh'],
    'example-model-a': ['low', 'medium', 'xhigh'],
  },
  'box-a': {
    'claude-opus-5-5': ['low', 'medium', 'xhigh'],
    'claude-opus-4-6': ['low', 'medium', 'xhigh'],
    'claude-opus-4-5-20251101': ['low', 'medium', 'xhigh'],
    'example-model-a': ['low', 'medium', 'xhigh'],
  },
  'ollama-nourl': {
    'claude-opus-5-5': [],
    'claude-opus-4-6': [],
    'claude-opus-4-5-20251101': [],
    'example-model-a': [],
  },
  'google-native': {
    'claude-opus-5-5': [],
    'claude-opus-4-6': [],
    'claude-opus-4-5-20251101': [],
    'example-model-a': [],
  },
  'deepseek-nourl': {
    'claude-opus-5-5': ['low', 'medium', 'xhigh'],
    'claude-opus-4-6': ['low', 'medium', 'xhigh'],
    'claude-opus-4-5-20251101': ['low', 'medium', 'xhigh'],
    'example-model-a': ['low', 'medium', 'xhigh'],
  },
  'moonshot-nourl': {
    'claude-opus-5-5': ['low', 'medium', 'xhigh'],
    'claude-opus-4-6': ['low', 'medium', 'xhigh'],
    'claude-opus-4-5-20251101': ['low', 'medium', 'xhigh'],
    'example-model-a': ['low', 'medium', 'xhigh'],
  },
  'zai-nourl': {
    'claude-opus-5-5': ['low', 'medium', 'xhigh'],
    'claude-opus-4-6': ['low', 'medium', 'xhigh'],
    'claude-opus-4-5-20251101': ['low', 'medium', 'xhigh'],
    'example-model-a': ['low', 'medium', 'xhigh'],
  },
};

test('routeModelReasoningLevels is the (route, wire model) table for every fixture row', () => {
  assert.ok(Object.isFrozen(CLAUDE_CLI_EFFORT_LEVELS), 'CLAUDE_CLI_EFFORT_LEVELS is frozen');
  assert.deepEqual([...CLAUDE_CLI_EFFORT_LEVELS], ['low', 'medium', 'high', 'xhigh', 'max'], 'the Claude Code --effort vocabulary, in display order');
  assert.equal(EXPECTED_MODEL_LEVELS['portkey-anthropic']['claude-opus-5-5'].length, 5);
  for (const expected of RULE_TABLE_CASES) {
    const row = expected.row || rowById[expected.id];
    assert.ok(row, `fixture row ${expected.id} must exist`);
    const table = EXPECTED_MODEL_LEVELS[expected.id];
    assert.ok(table, `EXPECTED_MODEL_LEVELS is missing row type ${expected.id} — extend the table`);
    const apis = upstreamApisForRow(row).upstream_apis;
    const type = String(row.type || '').trim().toLowerCase();
    for (const modelId of WIRE_MODEL_IDS) {
      assert.ok(Object.hasOwn(table, modelId), `EXPECTED_MODEL_LEVELS['${expected.id}'] is missing ${modelId}`);
      const expectedLevels = table[modelId];
      assert.deepEqual(
        routeModelReasoningLevels({ type, upstream_apis: apis, model_id: modelId }),
        expectedLevels,
        `${expected.id} × ${modelId}`,
      );
      assert.deepEqual(
        routeModelReasoningLevelsForRow(row, modelId),
        expectedLevels,
        `${expected.id} × ${modelId} (routeModelReasoningLevelsForRow)`,
      );
    }
  }
  // The three explicit cases, spelled out.
  const anthropic = { type: 'anthropic', upstream_apis: ['anthropic-messages'] };
  assert.deepEqual(routeModelReasoningLevels({ ...anthropic, model_id: 'claude-opus-5-5' }), CLAUDE_FIVE_LEVELS);
  assert.deepEqual(routeModelReasoningLevels({ ...anthropic, model_id: 'claude-opus-4-6' }), CLAUDE_FOUR_LEVELS);
  assert.deepEqual(routeModelReasoningLevels({ ...anthropic, model_id: 'claude-opus-4-5-20251101' }), []);
  assert.deepEqual(routeModelReasoningLevels({ ...anthropic, model_id: 'example-model-a' }), []);
  // Garbage in, [] out — never a throw.
  for (const bad of [null, undefined, {}, 'x', 7, [], { upstream_apis: 'anthropic-messages' }, { upstream_apis: [null, 7] }, { type: null, upstream_apis: null, model_id: null }]) {
    assert.deepEqual(routeModelReasoningLevels(bad), [], `routeModelReasoningLevels(${JSON.stringify(bad)})`);
  }
  assert.deepEqual(routeModelReasoningLevelsForRow(null, 'claude-opus-5-5'), [], 'a null row is not routable');
});

// For every NON-passthrough row the new producer is
// byte-identical to the unchanged fragment producer, for all four model ids.
test('routeModelReasoningLevels equals routeReasoningLevels(reasoningParamsForRoute(...)) for every non-passthrough row', () => {
  let checked = 0;
  for (const expected of RULE_TABLE_CASES) {
    const row = expected.row || rowById[expected.id];
    const apis = upstreamApisForRow(row).upstream_apis;
    if (apis.includes('anthropic-messages')) continue;
    const type = String(row.type || '').trim().toLowerCase();
    const fragmentLevels = routeReasoningLevels(reasoningParamsForRoute(type, apis));
    for (const modelId of WIRE_MODEL_IDS) {
      assert.deepEqual(
        routeModelReasoningLevels({ type, upstream_apis: apis, model_id: modelId }),
        fragmentLevels,
        `${expected.id} × ${modelId} must stay fragment-derived`,
      );
    }
    checked += 1;
  }
  assert.ok(checked >= 8, `at least 8 non-passthrough fixture rows are covered (got ${checked})`);
});

// The result is a fresh array in CLAUDE_CLI_EFFORT_LEVELS order, and
// mutating one call's result can never change another call's.
test('routeModelReasoningLevels returns a new array in Claude-vocabulary order every call', () => {
  const args = { type: 'anthropic', upstream_apis: ['anthropic-messages'], model_id: 'claude-opus-5-5' };
  const first = routeModelReasoningLevels(args);
  const second = routeModelReasoningLevels(args);
  assert.deepEqual(first, [...CLAUDE_CLI_EFFORT_LEVELS], 'the Claude 5 ladder is the constant, in order');
  assert.notEqual(first, second, 'a new array every call');
  first.length = 0;
  first.push('mutated');
  assert.deepEqual(routeModelReasoningLevels(args), CLAUDE_FIVE_LEVELS, 'mutating a result never leaks into the next call');

  const chatArgs = { type: 'modal', upstream_apis: ['openai-chat'], model_id: 'claude-opus-5-5' };
  const chatFirst = routeModelReasoningLevels(chatArgs);
  const chatSecond = routeModelReasoningLevels(chatArgs);
  assert.notEqual(chatFirst, chatSecond, 'the fragment branch also returns a new array every call');
  chatFirst.push('mutated');
  assert.deepEqual(chatSecond, CHAT_THREE_LEVELS);
});

// Abuse (seed PRNG, no wall-clock assertions): 2,000 random
// {type, upstream_apis, model_id} triples must never throw, always return an
// array, never offer a level outside the two frozen vocabularies, and never
// over-offer past the Claude matrix for an anthropic-messages input.
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('abuse: 2,000 random (type, upstream_apis, model_id) triples never throw and never over-offer', () => {
  const families = ['opus', 'sonnet', 'haiku', 'fable', 'mythos'];
  // The full modern/legacy Claude id spellings, plus gateway prefixes, dotted
  // minors and date/version tags — well past the 268-id validation corpus.
  const claudeIds = [];
  for (const family of families) {
    for (let major = 1; major <= 9; major += 1) {
      for (let minor = 0; minor <= 9; minor += 1) {
        claudeIds.push(`claude-${family}-${major}`);
        claudeIds.push(`claude-${family}-${major}-${minor}`);
        claudeIds.push(`claude-${family}-${major}.${minor}`);
        claudeIds.push(`claude-${major}-${minor}-${family}-20260101`);
      }
    }
  }
  claudeIds.push('claude-opus-5-5', 'claude-opus-4-6', 'claude-opus-4-5-20251101', 'claude-3-5-sonnet-20241022', 'claude-2.1', 'us.anthropic.claude-opus-5', 'anthropic/claude-opus-4-8', 'claude-opus-4-5@20251101', 'claude-opus-5-5[1m]', 'CLAUDE-Opus-5.5');
  assert.ok(claudeIds.length >= 268, `the Claude corpus covers the 268-id validation scale (got ${claudeIds.length})`);
  const nonClaudeIds = [];
  for (let i = 0; i < 50; i += 1) {
    nonClaudeIds.push(`gpt-5.${i}`, `gemini-3-${i}-flash`, `deepseek-v4-${i}`, `kimi-k2.${i}`, `glm-4.${i}`, `llama3:${i}b`);
  }
  const allModelIds = [...claudeIds, ...nonClaudeIds];
  const garbageModelIds = ['', '   ', 'claude', 'claude-', 'claude-opus-', 'claude-opus-x', 'claude--5', '5-5', '🙂', '-', '.', 'null', 'undefined', 'claude-opus-5-5-5-5-5', 'x'.repeat(64), 'claude-opus-9999999999', 'opus', 'anthropic/', '/', '0'];
  assert.equal(garbageModelIds.length, 20, 'twenty garbage model ids');

  const types = ['anthropic', 'openai', 'modal', 'portkey_gateway', 'google', 'mlx', 'typesafe', 'deepseek', 'moonshot', 'zai', 'ollama', 'openrouter', 'openai-compatible', 'openai-compatible-custom', 'fireworks-ai', 'bedrock', '', '  ANTHROPIC  ', null, 7, {}, 'unknown-type'];
  const apiSets = [
    ['anthropic-messages'], ['openai-chat'], ['openai-responses', 'openai-chat'], [], ['anthropic-messages', 'openai-chat'],
    ['openai-responses'], ['bogus-api'], [null], 'anthropic-messages', 7, {}, null,
  ];
  const allowed = new Set([...CLAUDE_CLI_EFFORT_LEVELS, ...CLI_EFFORT_LEVELS]);
  const rand = mulberry32(0x5EED1234);
  const mangler = mulberry32(0xC0FFEE);
  const mangle = (value) => (mangler() < 0.15 ? null : (mangler() < 0.3 ? 7 : value));

  for (let i = 0; i < 2000; i += 1) {
    const pick = (list) => list[Math.floor(rand() * list.length) % list.length];
    const modelId = rand() < 0.1 ? pick(garbageModelIds) : pick(allModelIds);
    const triple = {
      type: pick(types),
      upstream_apis: pick(apiSets),
      model_id: rand() < 0.1 ? mangle(modelId) : modelId,
    };
    let result;
    assert.doesNotThrow(() => { result = routeModelReasoningLevels(triple); }, `triple ${i}: ${JSON.stringify(triple)}`);
    assert.ok(Array.isArray(result), `triple ${i} returned a non-array: ${JSON.stringify(result)}`);
    for (const level of result) {
      assert.ok(allowed.has(level), `triple ${i} offered ${level}, outside both vocabularies`);
    }
    if (Array.isArray(triple.upstream_apis) && triple.upstream_apis.includes('anthropic-messages')) {
      const matrix = resolveReasoningControl({ providerType: 'anthropic', modelId: triple.model_id }).values.map((option) => option.value);
      for (const level of result) {
        assert.ok(matrix.includes(level), `triple ${i} over-offered ${level} past the Claude matrix for ${String(triple.model_id)}`);
      }
    }
  }
});
