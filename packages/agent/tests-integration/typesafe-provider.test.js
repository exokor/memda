'use strict';

// TypeSafe AI is a decide()-only provider, and the /api/decisions
// status + decide routes go through the shared Jev route resolver. All HTTP is a
// mocked fetch and a fake req/res pair; nothing touches a real server, and the
// cases run on injected brain rows + rank inputs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

const brain = require('../brain');
const llmClient = require('../llm/client');
const { createClient } = llmClient;
const { createTypesafeProvider } = require('../llm/typesafe');
const { ENDPOINT_KINDS } = require('../llm/decisions-route');
const { withUsageAccounting } = require('../llm/usage-accounting');
const { handleDecisionsApi } = require('../http/decisions-api');

const QUESTIONS = { same_task: { type: 'noul', instructions: 'Does the prompt continue the previous task?' } };
const OK_BODY = {
  model: 'jev-1.13.0',
  answers: { same_task: { type: 'noul', noul: 0.91, probabilities: { true: 0.91, false: 0.09 }, confidence: 0.8 } },
  usage: { input_tokens: 2000, output_tokens: 20 },
};

function mockFetch(responder) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const { status = 200, body } = responder(calls.length);
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return { ok: status >= 200 && status < 300, status, text: async () => text };
  };
  fn.calls = calls;
  return fn;
}

let testDir;
test.before(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-typesafe-'));
  cloneDb(testDir, { name: 'brain.db', brainModule: brain });
});
test.after(() => {
  try { brain.closeDb(true); } catch { /* expected: already closed */ }
  fs.rmSync(testDir, { recursive: true, force: true });
});

test('direct decide() posts to /v1/systemone with a bearer key and writes one ledger row', async () => {
  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const provider = createTypesafeProvider({ apiKey: 'ts-test-key', fetch, recordModelUsage: (row) => brain.recordModelUsage(row) });
  assert.equal(typeof provider.chat, 'undefined');
  const result = await provider.decide({ state: 'prompt text', questions: QUESTIONS });
  assert.equal(fetch.calls[0].url, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(fetch.calls[0].init.headers.authorization, 'Bearer ts-test-key');
  assert.equal(fetch.calls[0].body.model, 'jev-latest');
  assert.deepEqual(fetch.calls[0].body.questions, QUESTIONS);
  assert.equal(result.model, 'jev-1.13.0');
  assert.equal(result.answers.same_task.noul, 0.91);
  assert.deepEqual(result.usage, { input_tokens: 2000, output_tokens: 20 });
  assert.equal(result.provider, 'typesafe');
  assert.equal(result.route, 'direct');
  assert.equal(result.endpoint_kind, 'typesafe_direct');
  const rows = brain.getDb().prepare("SELECT * FROM model_usage_ledger WHERE provider_type = 'typesafe'").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].model_id, 'jev-1.13.0');
  assert.equal(rows[0].input_tokens, 2000);
  assert.equal(rows[0].output_tokens, 20);
  assert.equal(rows[0].feature, 'usage_task_judge');
  assert.ok(Math.abs(rows[0].cost_usd - 2000 * 0.042 / 1e6) < 1e-12);
  const meta = JSON.parse(rows[0].metadata);
  assert.deepEqual(meta.question_ids, ['same_task']);
  assert.deepEqual(meta.probabilities.same_task, { true: 0.91, false: 0.09 });
});

test('decide() accepts a results key, bare scalars and the options alias', async () => {
  const fetch = mockFetch(() => ({ body: { model: 'jev-1.13.0', results: { pick: 'a' }, usage: { input_tokens: 1 } } }));
  const provider = createTypesafeProvider({ apiKey: 'ts-test-key', fetch, recordModelUsage: () => {} });
  const result = await provider.decide({ state: 's', questions: { pick: { type: 'choice', instructions: 'x', options: { a: 'A', b: 'B' } } } });
  assert.deepEqual(result.answers.pick, { type: 'choice', choice: 'a' });
  assert.deepEqual(fetch.calls[0].body.questions.pick.criteria, { a: 'A', b: 'B' });
  assert.equal('options' in fetch.calls[0].body.questions.pick, false);
});

test('decide() through withUsageAccounting emits usage observations for the decide call', async () => {
  const rows = [];
  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const raw = createTypesafeProvider({ apiKey: 'ts-test-key', fetch, recordModelUsage: () => {} });
  const provider = withUsageAccounting(raw, { recordObservations: async (items) => { rows.push(...items); return { inserted: items.length, duplicates: 0, conflicts: [] }; }, idFactory: (() => { let n = 0; return () => `a-${++n}`; })() });
  await provider.decide({ state: 's', questions: QUESTIONS });
  assert.equal(rows.length, 2);
  assert.equal(rows[1].provider, 'typesafe');
  assert.equal(rows[1].served_model, 'jev-1.13.0');
  assert.equal(rows[1].status, 'completed');
});

test('a Portkey integration row without a direct key posts to <gateway>/v1/decisions', async () => {
  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const provider = createTypesafeProvider({
    apiKey: 'pk-gateway-key',
    baseUrl: 'https://gw.example',
    customHeaders: { 'x-portkey-api-key': 'pk-gateway-key', 'x-portkey-provider': '@typesafe' },
    fetch,
    recordModelUsage: () => {},
  });
  const result = await provider.decide({ state: 's', questions: QUESTIONS });
  assert.equal(fetch.calls[0].url, 'https://gw.example/v1/decisions');
  assert.equal(fetch.calls[0].init.headers['x-portkey-api-key'], 'pk-gateway-key');
  assert.equal(fetch.calls[0].init.headers['x-portkey-provider'], '@typesafe');
  assert.equal(fetch.calls[0].init.headers.authorization, undefined);
  assert.equal(result.route, 'portkey');
});

test('a gateway row with no provider header falls back to x-portkey-provider: typesafe', async () => {
  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const provider = createTypesafeProvider({ baseUrl: 'https://api.portkey.ai/v1', customHeaders: { 'x-portkey-api-key': 'k' }, fetch, recordModelUsage: () => {} });
  await provider.decide({ state: 's', questions: QUESTIONS });
  assert.equal(fetch.calls[0].url, 'https://api.portkey.ai/v1/decisions');
  assert.equal(fetch.calls[0].init.headers['x-portkey-provider'], 'typesafe');
});

test('upstream 4xx throws a provider error carrying status and a redacted body snippet; no ledger row', async () => {
  const written = [];
  const fetch = mockFetch(() => ({ status: 422, body: '{"error":"bad questions","api_key":"sk-abcdefghijklmnop123"}' }));
  const provider = createTypesafeProvider({ apiKey: 'ts-test-key', fetch, recordModelUsage: (row) => written.push(row) });
  await assert.rejects(provider.decide({ state: 's', questions: QUESTIONS }), (err) => {
    assert.equal(err.upstreamStatus, 422);
    assert.equal(err.status, 422);
    assert.ok(err.providerError);
    assert.ok(err.upstreamBody.includes('bad questions'));
    assert.equal(err.upstreamBody.includes('sk-abcdefghijklmnop123'), false);
    return true;
  });
  assert.equal(written.length, 0);
});

test('decide() aborts after timeoutMs', async (t) => {
  // The abort timer is the provider's own `setTimeout` (llm/typesafe.js:143), so the test
  // owns the clock and ticks it past the deadline instead of waiting it out on the host.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetch = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const provider = createTypesafeProvider({ apiKey: 'ts-test-key', fetch, recordModelUsage: () => {} });
  const pending = provider.decide({ state: 's', questions: QUESTIONS, timeoutMs: 20 });
  t.mock.timers.tick(20);
  await assert.rejects(pending);
});

test('createClient(typesafe) exposes decide and no chat or chatStream', () => {
  const client = createClient('typesafe', { apiKey: 'ts-test-key' });
  assert.equal(typeof client.decide, 'function');
  assert.equal(client.chat, undefined);
  assert.equal(client.chatStream, undefined);
});

// ── Endpoint kinds, record criteria, real ledger ──────────────────────

// One entry per ENDPOINT_KINDS key: the exported table is iterated and this one
// indexes it, so a new kind with no entry fails rather than silently passes.
const KIND_CASES = {
  typesafe_direct: { config: { apiKey: 'ts-test-key' }, url: 'https://api.typesafe.ai/v1/systemone' },
  portkey_typesafe: {
    config: { baseUrl: 'https://gw.example', customHeaders: { 'x-portkey-api-key': 'pk-gateway-key', 'x-portkey-provider': '@typesafe' } },
    url: 'https://gw.example/v1/decisions',
  },
  portkey_openrouter_alpha: {
    config: { baseUrl: 'https://gw.example/v1', customHeaders: { 'x-portkey-api-key': 'pk-gateway-key', 'x-portkey-provider': '@openrouter' } },
    url: 'https://gw.example/v1/alpha/decisions',
  },
  openrouter_direct: {
    config: { apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1' },
    url: 'https://openrouter.ai/api/alpha/decisions',
  },
};

function kindProvider(kind, extra = {}) {
  const { endpointKind, ...config } = { ...KIND_CASES[kind].config, ...extra };
  return createTypesafeProvider({ endpointKind: endpointKind ?? kind, ...config });
}

test('the test kind table covers every exported ENDPOINT_KINDS entry', () => {
  for (const kind of Object.keys(ENDPOINT_KINDS)) assert.ok(KIND_CASES[kind], `missing per-kind test config for ${kind}`);
  assert.deepEqual(Object.keys(ENDPOINT_KINDS).sort(), Object.keys(KIND_CASES).sort());
});

test('portkey_openrouter_alpha posts to <gateway>/v1/alpha/decisions with the integration headers only', async () => {
  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const provider = kindProvider('portkey_openrouter_alpha', { fetch, recordModelUsage: () => {} });
  const result = await provider.decide({ state: 's', questions: QUESTIONS });
  assert.equal(fetch.calls[0].url, 'https://gw.example/v1/alpha/decisions');
  assert.equal(fetch.calls[0].init.headers['x-portkey-api-key'], 'pk-gateway-key');
  assert.equal(fetch.calls[0].init.headers['x-portkey-provider'], '@openrouter');
  assert.equal(fetch.calls[0].init.headers.authorization, undefined);
  assert.equal(result.route, 'portkey');
  assert.equal(result.endpoint_kind, 'portkey_openrouter_alpha');
});

test('every kind sends record criteria and never an options key', async () => {
  for (const kind of Object.keys(ENDPOINT_KINDS)) {
    const fetch = mockFetch(() => ({ body: OK_BODY }));
    const provider = kindProvider(kind, { fetch, recordModelUsage: () => {} });
    await provider.decide({ state: 's', questions: { arr: { type: 'choice', instructions: 'i', options: ['a', 'b'] }, rec: { type: 'choice', instructions: 'i', criteria: { a: 'x' } } } });
    const sent = fetch.calls[0].body.questions;
    assert.equal(fetch.calls[0].url, KIND_CASES[kind].url, kind);
    assert.ok(fetch.calls[0].url.endsWith(ENDPOINT_KINDS[kind]), kind);
    assert.deepEqual(sent.arr.criteria, { a: null, b: null }, kind);
    assert.equal('options' in sent.arr, false, kind);
    assert.equal('options' in sent.rec, false, kind);
    assert.deepEqual(sent.rec.criteria, { a: 'x' }, kind);
  }
});

test('an absent endpointKind still derives the legacy kinds', async () => {
  const direct = mockFetch(() => ({ body: OK_BODY }));
  const directProvider = createTypesafeProvider({ apiKey: 'ts-test-key', fetch: direct, recordModelUsage: () => {} });
  const directResult = await directProvider.decide({ state: 's', questions: QUESTIONS });
  assert.equal(direct.calls[0].url, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(directResult.route, 'direct');
  assert.equal(directResult.endpoint_kind, 'typesafe_direct');

  const gateway = mockFetch(() => ({ body: OK_BODY }));
  const gatewayProvider = createTypesafeProvider({ baseUrl: 'https://gw.example', customHeaders: { 'x-portkey-api-key': 'pk', 'x-portkey-provider': '@openrouter' }, fetch: gateway, recordModelUsage: () => {} });
  const gatewayResult = await gatewayProvider.decide({ state: 's', questions: QUESTIONS });
  assert.equal(gateway.calls[0].url, 'https://gw.example/v1/decisions');
  assert.equal(gatewayResult.route, 'portkey');
  assert.equal(gatewayResult.endpoint_kind, 'portkey_typesafe');
});

test('portkey_openrouter_alpha without x-portkey-provider throws before any fetch or ledger row', async () => {
  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const ledger = [];
  const provider = createTypesafeProvider({
    endpointKind: 'portkey_openrouter_alpha',
    baseUrl: 'https://gw.example/v1',
    customHeaders: { 'x-portkey-api-key': 'pk-gateway-key' },
    fetch,
    recordModelUsage: (row) => ledger.push(row),
  });
  await assert.rejects(provider.decide({ state: 's', questions: QUESTIONS }), (err) => {
    assert.equal(err.code, 'decisions_route_misconfigured');
    return true;
  });
  assert.equal(fetch.calls.length, 0);
  assert.equal(ledger.length, 0);
});

test('openrouter_direct posts to the OpenRouter origin path with a bearer key and records gatewayType null', async () => {
  const fetch = mockFetch(() => ({ body: { ...OK_BODY, id: 'or-req-1' } }));
  const ledger = [];
  const provider = createTypesafeProvider({
    endpointKind: 'openrouter_direct',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'k',
    fetch,
    recordModelUsage: (row) => ledger.push(row),
  });
  const result = await provider.decide({ state: 's', questions: QUESTIONS });
  assert.equal(fetch.calls[0].url, 'https://openrouter.ai/api/alpha/decisions');
  assert.equal(fetch.calls[0].init.headers.authorization, 'Bearer k');
  assert.equal(Object.keys(fetch.calls[0].init.headers).some((h) => h.startsWith('x-portkey-')), false);
  assert.equal(result.route, 'direct');
  assert.equal(result.endpoint_kind, 'openrouter_direct');
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].gatewayType, null);
});

test('openrouter_direct misconfiguration throws with zero fetches', async () => {
  const cases = [
    { baseUrl: 'https://openrouter.ai/api/v1' }, // missing apiKey
    { baseUrl: 'http://openrouter.ai/api/v1', apiKey: 'k' }, // non-https
    { apiKey: 'k' }, // missing baseUrl
  ];
  for (const config of cases) {
    const fetch = mockFetch(() => ({ body: OK_BODY }));
    const ledger = [];
    const provider = createTypesafeProvider({ endpointKind: 'openrouter_direct', ...config, fetch, recordModelUsage: (row) => ledger.push(row) });
    await assert.rejects(provider.decide({ state: 's', questions: QUESTIONS }), (err) => {
      assert.equal(err.code, 'decisions_route_misconfigured', JSON.stringify(config));
      return true;
    });
    assert.equal(fetch.calls.length, 0, JSON.stringify(config));
    assert.equal(ledger.length, 0, JSON.stringify(config));
  }
});

test('an unknown endpointKind throws decisions_route_misconfigured with zero fetches', async () => {
  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const provider = createTypesafeProvider({ endpointKind: 'systemone_v2', apiKey: 'ts-test-key', fetch, recordModelUsage: () => {} });
  await assert.rejects(provider.decide({ state: 's', questions: QUESTIONS }), (err) => {
    assert.equal(err.code, 'decisions_route_misconfigured');
    return true;
  });
  assert.equal(fetch.calls.length, 0);
});

test('a provider-reported OpenRouter cost and output tokens land in the ledger row', async () => {
  const fetch = mockFetch(() => ({ body: { id: 'dec-cost-1', model: 'jev-1.13.0', answers: {}, usage: { input_tokens: 424, output_tokens: 41, cost: 0.000017808 } } }));
  const provider = createTypesafeProvider({
    endpointKind: 'portkey_openrouter_alpha',
    baseUrl: 'https://gw.example/v1',
    customHeaders: { 'x-portkey-api-key': 'pk-gateway-key', 'x-portkey-provider': '@openrouter' },
    providerType: 'openrouter',
    providerId: 'portkey-int-openrouter',
    registryId: 'reg-jev-1.13.0',
    fetch,
    recordModelUsage: (row) => brain.recordModelUsage(row),
  });
  const result = await provider.decide({ state: 's', questions: QUESTIONS });
  assert.deepEqual(result.usage, { input_tokens: 424, output_tokens: 41 });
  const rows = brain.getDb().prepare('SELECT * FROM model_usage_ledger WHERE request_id = ?').all('dec-cost-1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider_type, 'openrouter');
  assert.equal(rows[0].provider_id, 'portkey-int-openrouter');
  assert.equal(rows[0].model_registry_id, 'reg-jev-1.13.0');
  assert.equal(rows[0].gateway_type, 'portkey');
  assert.equal(rows[0].output_tokens, 41);
  assert.equal(rows[0].cost_usd, 0.000017808);
  assert.equal(rows[0].cost_source, 'provider_reported');
});

test('without usage.cost the ledger keeps the flat rate and typesafe_flat_rate', async () => {
  const fetch = mockFetch(() => ({ body: { id: 'dec-cost-2', model: 'jev-1.13.0', answers: {}, usage: { input_tokens: 424, output_tokens: 41 } } }));
  const provider = createTypesafeProvider({
    endpointKind: 'portkey_openrouter_alpha',
    baseUrl: 'https://gw.example/v1',
    customHeaders: { 'x-portkey-api-key': 'pk-gateway-key', 'x-portkey-provider': '@openrouter' },
    fetch,
    recordModelUsage: (row) => brain.recordModelUsage(row),
  });
  await provider.decide({ state: 's', questions: QUESTIONS });
  const rows = brain.getDb().prepare('SELECT * FROM model_usage_ledger WHERE request_id = ?').all('dec-cost-2');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider_type, 'typesafe');
  assert.equal(rows[0].output_tokens, 41);
  assert.ok(Math.abs(rows[0].cost_usd - 424 * 0.042 / 1e6) < 1e-12);
  assert.equal(rows[0].cost_source, 'typesafe_flat_rate');
  const meta = JSON.parse(rows[0].metadata);
  assert.equal(meta.route, 'portkey');
  assert.equal(meta.endpoint_kind, 'portkey_openrouter_alpha');
});

// Deterministic PRNG (mulberry32) — no Math.random.
function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('50 seeded-random question maps per kind never send options and always send non-array criteria', async () => {
  const rand = seededRandom(0x5eed);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  for (const kind of Object.keys(ENDPOINT_KINDS)) {
    const fetch = mockFetch(() => ({ body: OK_BODY }));
    const provider = kindProvider(kind, { fetch, recordModelUsage: () => {} });
    for (let n = 0; n < 50; n++) {
      const questions = {};
      for (let q = 0; q < 4; q++) {
        const shape = pick(['optionsArray', 'criteriaArray', 'criteriaRecord', 'bare']);
        const keys = Array.from({ length: Math.floor(rand() * 4) }, (_, i) => `opt${i}`);
        const values = Object.fromEntries(keys.map((k) => [k, pick(['desc', null])]));
        const base = { type: 'choice', instructions: `q${n}-${q}` };
        if (shape === 'optionsArray') questions[`q${q}`] = { ...base, options: keys };
        else if (shape === 'criteriaArray') questions[`q${q}`] = { ...base, criteria: keys };
        else if (shape === 'criteriaRecord') questions[`q${q}`] = { ...base, criteria: values };
        else questions[`q${q}`] = base;
      }
      await provider.decide({ state: `s${n}`, questions });
      const sent = fetch.calls[n].body.questions;
      assert.equal(fetch.calls[n].url, KIND_CASES[kind].url, `${kind} #${n}`);
      for (const [id, sentQ] of Object.entries(sent)) {
        assert.equal('options' in sentQ, false, `${kind} #${n} ${id}`);
        if (sentQ.criteria !== undefined) {
          assert.equal(Array.isArray(sentQ.criteria), false, `${kind} #${n} ${id}`);
          assert.equal(typeof sentQ.criteria, 'object', `${kind} #${n} ${id}`);
        }
      }
    }
    assert.equal(fetch.calls.length, 50, kind);
  }
});

// ── GET /api/decisions/status and POST /api/decisions ─────────────────
// Both routes call the resolver with the same inputs. The fixtures
// are injected: fake brain provider rows, explicit rank inputs, a mocked fetch.
// No network; ledger writes only through the injected recordModelUsage. One case
// runs with no injected deps at all, against the file's cloned brain DB, to keep
// the production default wiring honest.

const GW_BASE = 'https://gw.example/v1';
const GW_A = 'portkey-int-a-openrouter';
const GW_B = 'portkey-int-b-openrouter';
const GW_FIREWORKS = 'portkey-int-c-fireworks';
const DIRECT_TYPESAFE = 'typesafe-default';
const DIRECT_OPENROUTER = 'openai-compatible-openrouter-default';
const DIRECT_OPENROUTER_NOKEY = 'openai-compatible-openrouter-nokey';

const GW_HEADERS = JSON.stringify({ 'x-portkey-provider': '@openrouter' });

// Brain provider rows (`getModelProvider(id)`): the secrets live HERE and only
// here — every status assertion below checks they never reach a response.
const PROVIDER_ROWS = {
  [GW_A]: { id: GW_A, type: 'openrouter', base_url: GW_BASE, api_key_encrypted: 'pk-test-a', custom_headers: GW_HEADERS, source: 'portkey' },
  [GW_B]: { id: GW_B, type: 'openrouter', base_url: GW_BASE, api_key_encrypted: 'pk-test-b', custom_headers: GW_HEADERS, source: 'portkey' },
  [GW_FIREWORKS]: { id: GW_FIREWORKS, type: 'fireworks-ai', base_url: GW_BASE, api_key_encrypted: 'pk-test-c', custom_headers: JSON.stringify({ 'x-portkey-provider': '@fireworks' }), source: 'portkey' },
  [DIRECT_TYPESAFE]: { id: DIRECT_TYPESAFE, type: 'typesafe', base_url: 'https://api.typesafe.ai', api_key_encrypted: 'ts-test-key', custom_headers: '', source: 'env' },
  [DIRECT_OPENROUTER]: { id: DIRECT_OPENROUTER, type: 'openai-compatible-openrouter', base_url: 'https://openrouter.ai/api/v1', api_key_encrypted: 'or-test-key', custom_headers: '', source: 'env' },
  // A direct OpenRouter row with no stored key: the resolver still chooses it,
  // and the wire refuses it before any fetch (decisions_route_misconfigured).
  [DIRECT_OPENROUTER_NOKEY]: { id: DIRECT_OPENROUTER_NOKEY, type: 'openai-compatible-openrouter', base_url: 'https://openrouter.ai/api/v1', api_key_encrypted: null, custom_headers: '', source: 'env' },
};
const FIXTURE_KEYS = ['pk-test-a', 'pk-test-b', 'pk-test-c', 'ts-test-key', 'or-test-key'];

// One listIdentityMapProjectionRows row (packages/agent/brain/model-identity-store.js:370).
function idRow(providerId, identityId, version, modelId, kind = 'model') {
  const provider = PROVIDER_ROWS[providerId];
  return {
    registry_id: `${providerId}:${modelId}`,
    identity_id: identityId,
    kind,
    variant: '', revision: '', region: '',
    status: 'grammar',
    confidence: 1,
    maker: 'typesafe', family: 'jev',
    version,
    tier: '',
    display_name: modelId,
    model_id: modelId,
    provider_id: providerId,
    provider_type: provider.type,
    base_url: provider.base_url,
    source: provider.source,
    verification_status: '',
    provider_name: providerId,
  };
}

// Two Portkey OpenRouter integrations, each carrying typesafe/jev-1.13 and the
// ~typesafe/jev-latest alias. 'a' < 'b' is the ranker's provider_id tie-break.
function portkeyRows() {
  return [
    idRow(GW_A, 'typesafe/jev-1.13', '1.13', 'typesafe/jev-1.13'),
    idRow(GW_B, 'typesafe/jev-1.13', '1.13', 'typesafe/jev-1.13'),
    idRow(GW_A, 'typesafe/jev', '1.13', '~typesafe/jev-latest', 'alias'),
    idRow(GW_B, 'typesafe/jev', '1.13', '~typesafe/jev-latest', 'alias'),
  ];
}
const directTypesafeRows = () => [idRow(DIRECT_TYPESAFE, 'typesafe/jev', '1.13', 'jev-latest')];
const directOpenrouterRows = (providerId = DIRECT_OPENROUTER) => [idRow(providerId, 'typesafe/jev', '1.13', '~typesafe/jev-latest', 'alias')];

function rankInputs({ rows, policy = 'auto', prefs = {}, circuitFor = () => null }) {
  return {
    identityRows: rows,
    policyByMaker: { typesafe: policy },
    prefs,
    circuitFor,
    hasCredentialFor: () => true,
  };
}

async function callApi(deps, payload, { method = 'POST', pathname = '/api/decisions', search } = {}) {
  const req = new EventEmitter();
  req.method = method;
  const res = { status: null, body: null, writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
  // A plain { pathname } when no search is given: the status reader must default safely.
  const url = search === undefined ? { pathname } : { pathname, searchParams: new URLSearchParams(search) };
  const handled = handleDecisionsApi(req, res, url, deps);
  req.emit('data', Buffer.from(JSON.stringify(payload)));
  req.emit('end');
  return { handled: await handled, res };
}

function depsFor(inputs, extra = {}) {
  return {
    brain: { getModelProvider: (id) => PROVIDER_ROWS[id] || null },
    buildInputs: () => inputs,
    llm: llmClient,
    ...extra,
  };
}

const status = (inputs, opts = {}, depsExtra = {}) => callApi(depsFor(inputs, depsExtra), null, { method: 'GET', pathname: '/api/decisions/status', ...opts });

// The URL/typesafe.js composes for a kind, derived here from the exported path
// table only (so the assertion is independent of the code under test).
function urlFor(endpointKind, baseUrl) {
  const base = String(baseUrl).replace(/\/+$/, '');
  if (endpointKind === 'openrouter_direct') return `${new URL(base).origin}${ENDPOINT_KINDS.openrouter_direct}`;
  if (endpointKind === 'portkey_typesafe' || endpointKind === 'portkey_openrouter_alpha') {
    return `${/\/v1$/i.test(base) ? base : `${base}/v1`}${ENDPOINT_KINDS[endpointKind]}`;
  }
  return `${base}${ENDPOINT_KINDS[endpointKind]}`;
}

// The seven resolver states (plus the four endpoint kinds they
// exercise), each with the exact route status must report and POST must fetch.
const STATES = [
  {
    name: '1 OpenRouter only, auto',
    rows: portkeyRows(), policy: 'auto',
    provider_id: GW_A, model_id: '~typesafe/jev-latest', endpoint_kind: 'portkey_openrouter_alpha', route: 'portkey',
  },
  {
    name: '2 direct typesafe + OpenRouter, auto',
    rows: portkeyRows().concat(directTypesafeRows()), policy: 'auto',
    provider_id: DIRECT_TYPESAFE, model_id: 'jev-latest', endpoint_kind: 'typesafe_direct', route: 'direct',
  },
  {
    name: '3 the same, portkey',
    rows: portkeyRows().concat(directTypesafeRows()), policy: 'portkey',
    provider_id: GW_A, model_id: '~typesafe/jev-latest', endpoint_kind: 'portkey_openrouter_alpha', route: 'portkey',
  },
  {
    name: '4 the same, direct',
    rows: portkeyRows().concat(directTypesafeRows()), policy: 'direct',
    provider_id: DIRECT_TYPESAFE, model_id: 'jev-latest', endpoint_kind: 'typesafe_direct', route: 'direct',
  },
  {
    name: '5 pin to integration b',
    rows: portkeyRows().concat(directTypesafeRows()), policy: 'auto',
    prefs: { 'typesafe/jev': `${GW_B}:~typesafe/jev-latest` },
    provider_id: GW_B, model_id: '~typesafe/jev-latest', endpoint_kind: 'portkey_openrouter_alpha', route: 'portkey',
  },
  {
    name: '6 circuit open on a',
    rows: portkeyRows(), policy: 'auto',
    circuitFor: (providerId) => (providerId === GW_A ? { open: true, probe_due: false, retry_after_ms: 1000 } : null),
    provider_id: GW_B, model_id: '~typesafe/jev-latest', endpoint_kind: 'portkey_openrouter_alpha', route: 'portkey',
  },
  {
    name: '7 direct OpenRouter + Portkey rows, auto',
    rows: portkeyRows().concat(directOpenrouterRows()), policy: 'auto',
    provider_id: DIRECT_OPENROUTER, model_id: '~typesafe/jev-latest', endpoint_kind: 'openrouter_direct', route: 'direct',
  },
];

const inputsForState = (state) => rankInputs({ rows: state.rows, policy: state.policy, prefs: state.prefs, circuitFor: state.circuitFor });

test('for each resolver state status reports the route POST then calls, and status stays free', async () => {
  for (const state of STATES) {
    const inputs = inputsForState(state);
    const fetch = mockFetch(() => ({ body: OK_BODY }));
    const ledger = [];
    const providerConfig = { fetch, recordModelUsage: (row) => ledger.push(row) };

    const statusRes = await status(inputs, {}, { providerConfig });
    assert.equal(statusRes.handled, true, state.name);
    assert.equal(statusRes.res.status, 200, state.name);
    assert.equal(statusRes.res.body.configured, true, state.name);
    assert.equal(statusRes.res.body.route, state.route, state.name);
    assert.equal(statusRes.res.body.provider_id, state.provider_id, state.name);
    assert.equal(statusRes.res.body.model_id, state.model_id, state.name);
    assert.equal(statusRes.res.body.endpoint_kind, state.endpoint_kind, state.name);
    assert.equal(statusRes.res.body.policy, state.policy, state.name);
    assert.ok(Array.isArray(statusRes.res.body.excluded), state.name);
    // The probe pays for nothing.
    assert.equal(fetch.calls.length, 0, `${state.name}: status made a fetch`);
    assert.equal(ledger.length, 0, `${state.name}: status wrote a ledger row`);

    // POST with the LOGICAL model 'jev' sends the chosen row's model_id.
    const decideRes = await callApi(depsFor(inputs, { providerConfig }), { model: 'jev', state: 'prompt text', questions: QUESTIONS, feature: 'usage_task_judge' });
    assert.equal(decideRes.res.status, 200, state.name);
    assert.equal(decideRes.res.body.route_id, state.provider_id, state.name);
    assert.equal(fetch.calls.length, 1, state.name);
    const call = fetch.calls[0];
    assert.equal(call.url, urlFor(statusRes.res.body.endpoint_kind, PROVIDER_ROWS[state.provider_id].base_url), state.name);
    assert.equal(call.body.model, statusRes.res.body.model_id, state.name);
    assert.notEqual(call.body.model, 'jev', state.name);
    // The wire credentials follow the route kind: bearer for direct, the
    // integration's own headers (and no bearer) through the gateway.
    if (state.route === 'direct') {
      assert.equal(call.init.headers.authorization, `Bearer ${PROVIDER_ROWS[state.provider_id].api_key_encrypted}`, state.name);
      assert.equal(Object.keys(call.init.headers).some((h) => h.startsWith('x-portkey-')), false, state.name);
    } else {
      assert.equal(call.init.headers.authorization, undefined, state.name);
      assert.equal(call.init.headers['x-portkey-api-key'], PROVIDER_ROWS[state.provider_id].api_key_encrypted, state.name);
      assert.equal(call.init.headers['x-portkey-provider'], '@openrouter', state.name);
    }
    assert.equal(ledger.length, 1, state.name);
    assert.equal(ledger[0].providerId, state.provider_id, state.name);
    assert.equal(ledger[0].modelRegistryId, `${state.provider_id}:${state.model_id}`, state.name);
  }
});

test('the decide config carries the chosen row identity and the resolved endpoint kind', async () => {
  const inputs = inputsForState(STATES[1]);
  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const created = [];
  const deps = depsFor(inputs, {
    providerConfig: { fetch, recordModelUsage: () => {} },
    createClient: (type, config) => { created.push({ type, config }); return createClient(type, config); },
  });
  const { res } = await callApi(deps, { state: 's', questions: QUESTIONS });
  assert.equal(res.status, 200);
  assert.equal(created.length, 1);
  assert.equal(created[0].type, 'typesafe');
  assert.deepEqual(
    { endpointKind: created[0].config.endpointKind, providerId: created[0].config.providerId, providerType: created[0].config.providerType, registryId: created[0].config.registryId, apiKey: created[0].config.apiKey, baseUrl: created[0].config.baseUrl },
    { endpointKind: 'typesafe_direct', providerId: DIRECT_TYPESAFE, providerType: 'typesafe', registryId: `${DIRECT_TYPESAFE}:jev-latest`, apiKey: 'ts-test-key', baseUrl: 'https://api.typesafe.ai' },
  );
});

test('no eligible route reports unconfigured with the excluded rows and zero fetches', async () => {
  const inputs = rankInputs({ rows: [idRow(GW_FIREWORKS, 'typesafe/jev', '1.13', '~typesafe/jev-latest', 'alias')] });
  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const ledger = [];
  const providerConfig = { fetch, recordModelUsage: (row) => ledger.push(row) };

  const statusRes = await status(inputs, {}, { providerConfig });
  assert.equal(statusRes.res.status, 200);
  assert.deepEqual(statusRes.res.body, {
    configured: false,
    route: null,
    provider_id: null,
    provider_type: null,
    model_id: null,
    identity_id: null,
    endpoint_kind: null,
    policy: 'auto',
    reason: '',
    excluded: [{ provider_id: GW_FIREWORKS, model_id: '~typesafe/jev-latest', reason: 'no_decisions_endpoint' }],
  });

  const decideRes = await callApi(depsFor(inputs, { providerConfig }), { state: 's', questions: QUESTIONS });
  assert.equal(decideRes.res.status, 503);
  assert.equal(decideRes.res.body.error, 'decisions_unconfigured');
  assert.deepEqual(decideRes.res.body.excluded, [{ provider_id: GW_FIREWORKS, model_id: '~typesafe/jev-latest', reason: 'no_decisions_endpoint' }]);
  assert.equal(fetch.calls.length, 0);
  assert.equal(ledger.length, 0);
});

test('the excluded list is capped at 20 entries on both routes', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => idRow(GW_FIREWORKS, 'typesafe/jev', '1.13', `~typesafe/jev-latest-${i}`, 'alias'));
  const inputs = rankInputs({ rows });

  const statusRes = await status(inputs);
  assert.equal(statusRes.res.body.configured, false);
  assert.equal(statusRes.res.body.excluded.length, 20);
  assert.equal(statusRes.res.body.excluded.every((e) => e.provider_id === GW_FIREWORKS && e.reason === 'no_decisions_endpoint'), true);

  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const decideRes = await callApi(depsFor(inputs, { providerConfig: { fetch, recordModelUsage: () => {} } }), { state: 's', questions: QUESTIONS });
  assert.equal(decideRes.res.status, 503);
  assert.equal(decideRes.res.body.excluded.length, 20);
  assert.equal(fetch.calls.length, 0);
});

test('the production defaults (no injected deps) resolve against the real brain handle', async () => {
  // The decide path reaches the row -> config mapper through the client module
  // itself; assert the production accessor really is there.
  assert.equal(typeof llmClient._internals._configFromProviderRow, 'function');

  const plain = await callApi({}, null, { method: 'GET', pathname: '/api/decisions/status' });
  assert.equal(plain.handled, true);
  assert.equal(plain.res.status, 200);
  assert.equal(typeof plain.res.body.configured, 'boolean');
  assert.ok([null, 'direct', 'portkey'].includes(plain.res.body.route));
  assert.equal(typeof plain.res.body.policy, 'string');
  assert.ok(Array.isArray(plain.res.body.excluded));
  assert.equal(JSON.stringify(plain.res.body).includes('base_url'), false);
});

test('no response body ever carries a key, a header, a base_url or a host', async () => {
  const forbidden = ['api_key', 'api_key_encrypted', 'custom_headers', 'x-portkey-api-key', 'base_url', 'gw.example', 'openrouter.ai', ...FIXTURE_KEYS];
  const bodies = [];
  for (const state of STATES) {
    const inputs = inputsForState(state);
    bodies.push((await status(inputs)).res.body);
    // The 503 path is a response body too.
    const none = await callApi(depsFor(inputs), { state: 's', questions: QUESTIONS, model: 'gpt-4o' });
    assert.equal(none.res.status, 400, state.name);
    bodies.push(none.res.body);
  }
  bodies.push((await status(rankInputs({ rows: [idRow(GW_FIREWORKS, 'typesafe/jev', '1.13', '~typesafe/jev-latest', 'alias')] }))).res.body);
  bodies.push((await callApi(depsFor(rankInputs({ rows: [idRow(GW_FIREWORKS, 'typesafe/jev', '1.13', '~typesafe/jev-latest', 'alias')] })), { state: 's', questions: QUESTIONS })).res.body);

  for (const body of bodies) {
    const text = JSON.stringify(body);
    for (const needle of forbidden) assert.equal(text.includes(needle), false, `${needle} in ${text}`);
  }
});

test('a logical model name never reaches the wire; a concrete registry model id ranks its own identity', async () => {
  const inputs = inputsForState(STATES[0]);
  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const { res } = await callApi(depsFor(inputs, { providerConfig: { fetch, recordModelUsage: () => {} } }), { model: 'jev', state: 's', questions: QUESTIONS });
  assert.equal(res.status, 200);
  assert.equal(fetch.calls[0].body.model, '~typesafe/jev-latest');

  // A concrete registry model id is accepted and ranked as itself.
  const concrete = await status(inputsForState(STATES[0]), { search: '?model=typesafe/jev-1.13' });
  assert.equal(concrete.res.status, 200);
  assert.deepEqual(
    { provider_id: concrete.res.body.provider_id, model_id: concrete.res.body.model_id, identity_id: concrete.res.body.identity_id, endpoint_kind: concrete.res.body.endpoint_kind },
    { provider_id: GW_A, model_id: 'typesafe/jev-1.13', identity_id: 'typesafe/jev-1.13', endpoint_kind: 'portkey_openrouter_alpha' },
  );
});

test('status defaults to the logical model with a plain { pathname } url and honours ?model=', async () => {
  const inputs = inputsForState(STATES[1]);
  const plain = await status(inputs, { search: undefined });
  assert.equal(plain.res.status, 200);
  assert.equal(plain.res.body.model_id, 'jev-latest');
  assert.equal(plain.res.body.provider_id, DIRECT_TYPESAFE);

  const portkey = await status(inputs, { search: '?model=jev' });
  assert.equal(portkey.res.body.provider_id, DIRECT_TYPESAFE);
});

test('an unknown model is 400 unknown_decision_model on both routes', async () => {
  const inputs = inputsForState(STATES[0]);
  const statusRes = await status(inputs, { search: '?model=gpt-4o' });
  assert.equal(statusRes.res.status, 400);
  assert.equal(statusRes.res.body.error, 'unknown_decision_model');

  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const decideRes = await callApi(depsFor(inputs, { providerConfig: { fetch, recordModelUsage: () => {} } }), { model: 'gpt-4o', state: 's', questions: QUESTIONS });
  assert.equal(decideRes.res.status, 400);
  assert.equal(decideRes.res.body.error, 'unknown_decision_model');
  assert.equal(fetch.calls.length, 0);
});

test('unavailable rank inputs are 503 decisions_inputs_unavailable on both routes', async () => {
  const statusRes = await status(null);
  assert.equal(statusRes.res.status, 503);
  assert.deepEqual(statusRes.res.body, { error: 'decisions_inputs_unavailable' });

  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const decideRes = await callApi(depsFor(null, { providerConfig: { fetch, recordModelUsage: () => {} } }), { state: 's', questions: QUESTIONS });
  assert.equal(decideRes.res.status, 503);
  assert.deepEqual(decideRes.res.body, { error: 'decisions_inputs_unavailable' });
  assert.equal(fetch.calls.length, 0);
});

test('a chosen row whose route is misconfigured is 502 decisions_route_misconfigured with zero fetches', async () => {
  const inputs = rankInputs({ rows: directOpenrouterRows(DIRECT_OPENROUTER_NOKEY) });
  const fetch = mockFetch(() => ({ body: OK_BODY }));
  const ledger = [];
  const statusRes = await status(inputs);
  assert.equal(statusRes.res.body.configured, true);
  assert.equal(statusRes.res.body.endpoint_kind, 'openrouter_direct');

  const decideRes = await callApi(depsFor(inputs, { providerConfig: { fetch, recordModelUsage: (row) => ledger.push(row) } }), { state: 's', questions: QUESTIONS });
  assert.equal(decideRes.res.status, 502);
  assert.equal(decideRes.res.body.error, 'decisions_route_misconfigured');
  assert.equal(fetch.calls.length, 0);
  assert.equal(ledger.length, 0);
});

test('upstream 4xx becomes 502 typesafe_upstream with the upstream status', async () => {
  const inputs = inputsForState(STATES[0]);
  const fetch = mockFetch(() => ({ status: 401, body: 'Missing or invalid API key' }));
  const { res } = await callApi(depsFor(inputs, { providerConfig: { fetch, recordModelUsage: () => {} } }), { state: 's', questions: QUESTIONS });
  assert.equal(res.status, 502);
  assert.equal(res.body.error, 'typesafe_upstream');
  assert.equal(res.body.upstream_status, 401);
});

test('POST /api/decisions validates the body and ignores other routes and methods', async () => {
  const deps = depsFor(inputsForState(STATES[0]));
  const bad = await callApi(deps, { state: 's' });
  assert.equal(bad.res.status, 400);
  assert.equal(bad.res.body.error, 'invalid_request');
  const noState = await callApi(deps, { questions: QUESTIONS });
  assert.equal(noState.res.status, 400);
  assert.equal((await callApi(deps, null, { method: 'GET' })).handled, false);
  assert.equal((await callApi(deps, null, { pathname: '/api/other' })).handled, false);
  assert.equal((await callApi(deps, {}, { method: 'POST', pathname: '/api/decisions/status' })).handled, false);
  assert.equal((await callApi(deps, null, { method: 'GET', pathname: '/api/decisions' })).handled, false);
});

test('POST /api/decisions maps an unreadable body to 400 invalid_json before resolving', async () => {
  const deps = depsFor(inputsForState(STATES[0]));
  const req = new EventEmitter();
  req.method = 'POST';
  const res = { status: null, body: null, writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
  const handled = handleDecisionsApi(req, res, { pathname: '/api/decisions' }, deps);
  req.emit('data', Buffer.alloc(1024 * 1024 + 1)); // over the 1MB body limit
  req.emit('end');
  assert.equal(await handled, true);
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'invalid_json');
});
