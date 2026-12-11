'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  enabledRegistryProviders,
  projectPublicRegistryModel,
} = require('../lib/model-registry-public-row');
const paged = require('../lib/paged-list');

test('public model registry projects only fields consumed by CTM model UIs', () => {
  const projected = projectPublicRegistryModel({
    id: 'provider:model', provider_id: 'provider', model_id: 'model', display_name: 'Model',
    capabilities: ['chat', 'code'], cost_per_1m_input: 1, cost_per_1m_output: 2,
    cost_per_1m_cache_read: 0.1, cost_per_1m_cache_write: 1.25,
    max_context_tokens: 200000, max_output_tokens: 64000, speed_tier: 2,
    enabled: 1, is_fine_tuned: 0, source: 'catalog', verification_status: 'verified',
    last_seen_at: '2026-08-30T00:00:00.000Z', gateway_type: 'portkey', secret_future_field: 'omit',
  }, { name: 'Provider', type: 'openai' });
  assert.deepEqual(projected, {
    id: 'provider:model', provider_id: 'provider', model_id: 'model', display_name: 'Model',
    capabilities: ['chat', 'code'], cost_per_1m_input: 1, cost_per_1m_output: 2,
    cost_per_1m_cache_read: 0.1, cost_per_1m_cache_write: 1.25,
    max_context_tokens: 200000, context_source: null, speed_tier: 2, enabled: 1, is_fine_tuned: 0,
    source: 'catalog', provider_name: 'Provider', provider_type: 'openai',
  });
});

// A minimal fake brain (the same DI param resolveModelFacts itself accepts) —
// no real DB, hermetic unit test. Real-DB coverage of the resolver's own
// precedence lives in tests/model-facts.test.js; this proves the
// projection (http/model-admin.js's caller + this file's projection) carries
// the resolved value + context_source through unchanged.
test('a Portkey route row with NULL cost/window columns projects the resolved model_facts values with context_source', () => {
  const { resolveModelFacts } = require('../lib/model-facts');
  const fakeBrain = {
    getModelFacts: (id) => (id === 'claude-fable-5-1' ? { context_window: 1000000, source: 'seed' } : null),
    getModelRegistryEntry: () => null,
  };
  // A Portkey route row: NULL cost/window columns (a later migration 65
  // eventually NULLs these for real; the readers must already be
  // correct for a row that already has them NULL).
  const portkeyRow = {
    id: 'portkey:claude-fable-5-1', provider_id: 'portkey', model_id: 'claude-fable-5-1',
    display_name: 'Claude Fable 5.1', capabilities: ['chat'],
    cost_per_1m_input: null, cost_per_1m_output: null,
    cost_per_1m_cache_read: null, cost_per_1m_cache_write: null,
    max_context_tokens: null, enabled: 1, is_fine_tuned: 0, source: 'portkey',
  };
  const facts = resolveModelFacts({ registryRow: portkeyRow, modelId: portkeyRow.model_id, providerId: portkeyRow.provider_id, brain: fakeBrain });
  const projected = projectPublicRegistryModel({
    ...portkeyRow,
    max_context_tokens: facts.contextWindow,
    context_source: facts.source.context,
  }, { name: 'Portkey', type: 'portkey' });
  assert.equal(projected.max_context_tokens, 1000000);
  assert.equal(projected.context_source, 'model-facts');
});

test('a production-scale projected registry pages under the budget and keeps every row and pricing field', () => {
  const models = Array.from({ length: 3205 }, (_, index) => projectPublicRegistryModel({
    id: `provider-${index % 80}:model-${index}`,
    provider_id: `provider-${index % 80}`,
    model_id: `model-family-${index % 300}-${index}`,
    display_name: `Model Family ${index % 300} Variant ${index}`,
    capabilities: ['chat', 'code', 'tools'],
    cost_per_1m_input: 1.25,
    cost_per_1m_output: 5,
    cost_per_1m_cache_read: 0.125,
    cost_per_1m_cache_write: 1.5625,
    max_context_tokens: 200000,
    speed_tier: 3,
    enabled: 1,
    is_fine_tuned: 0,
    source: 'portkey_catalog',
  }, { name: `Provider ${index % 80}`, type: `type-${index % 40}` }));
  const seen = [];
  let after = 0;
  let pages = 0;
  for (;;) {
    const body = paged.fitPageToBudget(models.slice(after, after + 501), (kept, next) => ({ models: kept, next_page_token: next, total_size: models.length }),
      { pageSize: 500, keyOf: (row) => row.id, filter: {}, maxBytes: paged.PAGE_BYTE_BUDGET });
    assert.ok(Buffer.byteLength(JSON.stringify(body)) <= paged.PAGE_BYTE_BUDGET);
    seen.push(...body.models);
    pages += 1;
    if (!body.next_page_token) break;
    after += body.models.length;
  }
  assert.ok(pages > 1, 'the fixture must need more than one page');
  assert.deepEqual(seen, models, 'every row comes back once, with every field (pricing included)');
  assert.ok(seen.every((row) => row.cost_per_1m_input === 1.25 && row.capabilities.length === 3));
});

test('the public registry excludes disabled and catalog-only provider mirrors', () => {
  assert.deepEqual(enabledRegistryProviders([
    { id: 'enabled', enabled: 1 },
    { id: 'disabled-zero', enabled: 0 },
    { id: 'disabled-false', enabled: false },
    { id: 'catalog-only', enabled: 1, catalog_only: true },
    { id: 'catalog-alias', enabled: 1, is_catalog: true },
    { id: 'bedrock-portkey-catalog-workspace', enabled: 1 },
    { id: 'opaque-catalog', name: 'Bedrock via Portkey catalog (workspace)', enabled: 1 },
    { id: 'implicit-enabled' },
  ]).map((provider) => provider.id), ['enabled', 'implicit-enabled']);
});

test('5,000 model_facts rows page under the budget with no row dropped', () => {
  const facts = Array.from({ length: 5000 }, (_, index) => ({
    model_id: `fixture-model-${index}`, vendor: 'anthropic', context_window: 200000, max_output_tokens: 64000,
    cost_per_1m_input: 3, cost_per_1m_output: 15, cost_per_1m_cache_read: 0.3, cost_per_1m_cache_write: 3.75,
    source: 'litellm', source_key: `fixture-model-${index}`, fetched_at: '2026-09-20T00:00:00.000Z',
  }));
  const seen = [];
  let after = 0;
  for (;;) {
    const body = paged.fitPageToBudget(facts.slice(after, after + 1001), (kept, next) => ({ facts: kept, next_page_token: next, total_size: facts.length }),
      { pageSize: 1000, keyOf: (row) => row.model_id, filter: {}, maxBytes: paged.PAGE_BYTE_BUDGET });
    assert.ok(Buffer.byteLength(JSON.stringify(body)) <= paged.PAGE_BYTE_BUDGET);
    seen.push(...body.facts);
    if (!body.next_page_token) break;
    after += body.facts.length;
  }
  assert.deepEqual(seen, facts);
});

// lib/paged-list.js primitives.

test('paged-list: token round trip, filter binding, malformed tokens', () => {
  const filter = { provider_id: 'a' };
  const token = paged.encodePageToken('a:model-9', filter);
  assert.equal(paged.decodePageToken(token, filter), 'a:model-9');
  assert.throws(() => paged.decodePageToken(token, { provider_id: 'b' }), (e) => e.status === 400 && e.code === 'invalid_page_token');
  assert.throws(() => paged.decodePageToken(token, {}), (e) => e.code === 'invalid_page_token');
  for (const bad of ['!!!', 'e30', Buffer.from('{"v":2,"after":"x","f":"y"}').toString('base64url'), Buffer.from('nope').toString('base64url')]) {
    assert.throws(() => paged.decodePageToken(bad, filter), (e) => e.status === 400 && e.code === 'invalid_page_token', bad);
  }
});

test('paged-list: parsePageRequest page_size parsing and clamping', () => {
  const parse = (q, opts) => paged.parsePageRequest(new URLSearchParams(q), opts);
  assert.deepEqual(parse('page_size=25'), { pageSize: 25, afterKey: '' });
  assert.equal(parse('page_size=9999').pageSize, 500);
  for (const bad of ['0', '-1', 'abc', '1.5', '']) {
    assert.throws(() => parse(`page_size=${bad}`), (e) => e.status === 400 && e.code === 'invalid_page_size', bad);
  }
  const token = paged.encodePageToken('k5', { x: '1' });
  assert.equal(parse(`page_size=3&page_token=${token}`, { filter: { x: '1' } }).afterKey, 'k5');
  assert.throws(() => parse(`page_size=3&page_token=${token}`), (e) => e.code === 'invalid_page_token');
});

test('paged-list: fitPageToBudget fits untouched, halves under a small budget, and refuses a single oversize row', () => {
  const rows = Array.from({ length: 11 }, (_, i) => ({ id: `r${String(i).padStart(2, '0')}`, pad: 'x'.repeat(100) }));
  const build = (kept, next) => ({ models: kept, next_page_token: next });
  const opts = { pageSize: 10, keyOf: (r) => r.id, filter: {} };
  const whole = paged.fitPageToBudget(rows, build, opts);
  assert.equal(whole.models.length, 10);
  assert.equal(paged.decodePageToken(whole.next_page_token, {}), 'r09');
  const last = paged.fitPageToBudget(rows.slice(0, 4), build, opts);
  assert.equal(last.models.length, 4);
  assert.equal(last.next_page_token, '');
  const small = paged.fitPageToBudget(rows, build, { ...opts, maxBytes: 600 });
  assert.ok(small.models.length > 0 && small.models.length < 10);
  assert.ok(Buffer.byteLength(JSON.stringify(small)) <= 600);
  assert.equal(paged.decodePageToken(small.next_page_token, {}), small.models[small.models.length - 1].id);
  assert.throws(() => paged.fitPageToBudget(rows, build, { ...opts, maxBytes: 50 }), (e) => e.code === 'MEMDA_HTTP_RESPONSE_TOO_LARGE');
});

test('paged-list: parsePageRequest clamps to maxPageSize when given and to 500 otherwise', () => {
  assert.equal(paged.parsePageRequest(new URLSearchParams('page_size=9000')).pageSize, 500);
  assert.equal(paged.parsePageRequest(new URLSearchParams('page_size=9000'), { maxPageSize: 5000 }).pageSize, 5000);
  assert.equal(paged.parsePageRequest(new URLSearchParams('page_size=40'), { maxPageSize: 5000 }).pageSize, 40);
});
