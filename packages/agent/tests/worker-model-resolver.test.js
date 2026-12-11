'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveWorkerModel, _test } = require('../llm/worker-model-resolver');
const { tokenize } = _test;

// Fixture. `broken` is deliberately first so every
// other case proves a malformed row (models undefined) never derails
// resolution of the rows after it.
const routes = [
  { route: 'broken', models: undefined, agents: ['claude'] },
  { route: 'anthropic-oauth', models: ['claude-sonnet-5'], agents: ['claude'], type: 'anthropic' },
  { route: 'zai-default', models: ['glm-4.7', 'glm-5', 'glm-5.2'], agents: ['claude', 'codex'], type: 'zai' },
  { route: 'vendor-a-modal', models: ['glm-5-2-fp8', 'Qwen3.6-Example-A'], agents: ['claude', 'codex'], type: 'openai-compatible' },
  { route: 'openai-env', models: ['gpt-5.6-terra', 'gpt-5.6-sol'], agents: ['claude', 'codex'], type: 'openai' },
  { route: 'vendor-a-marketplace', models: ['gpt-5.6-terra'], agents: ['claude', 'codex'], type: 'openai' },
  { route: 'fireworks', models: ['qwen3-8b', 'qwen3-embed'], agents: ['claude'], type: 'openai-compatible' },
  { route: 'gateway-row', models: ['glm-5'], agents: [], routable: false, type: 'portkey_gateway' },
];

const registryModels = [
  { id: 'anthropic-oauth:claude-sonnet-5', provider_id: 'anthropic-oauth', model_id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', enabled: true },
  { id: 'zai-default:glm-4.7', provider_id: 'zai-default', model_id: 'glm-4.7', display_name: 'GLM-4.7', enabled: true },
  { id: 'zai-default:glm-5', provider_id: 'zai-default', model_id: 'glm-5', display_name: 'GLM-5', enabled: true },
  { id: 'zai-default:glm-5.2', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: true },
  { id: 'vendor-a-modal:glm-5-2-fp8', provider_id: 'vendor-a-modal', model_id: 'glm-5-2-fp8', display_name: 'GLM-5-2-FP8', enabled: true },
  { id: 'vendor-a-modal:Qwen3.6-Example-A', provider_id: 'vendor-a-modal', model_id: 'Qwen3.6-Example-A', display_name: 'Qwen3.6 A (Example)', enabled: true },
  { id: 'openai-env:gpt-5.6-terra', provider_id: 'openai-env', model_id: 'gpt-5.6-terra', display_name: 'GPT 5.6 Terra', enabled: true },
  { id: 'vendor-a-marketplace:gpt-5.6-terra', provider_id: 'vendor-a-marketplace', model_id: 'gpt-5.6-terra', display_name: 'GPT 5.6 Terra', enabled: true },
  { id: 'openai-env:gpt-5.6-sol', provider_id: 'openai-env', model_id: 'gpt-5.6-sol', display_name: 'GPT 5.6 Sol', enabled: true },
  { id: 'fireworks:qwen3-8b', provider_id: 'fireworks', model_id: 'qwen3-8b', display_name: 'Qwen3 8B', enabled: true },
  { id: 'fireworks:qwen3-embed', provider_id: 'fireworks', model_id: 'qwen3-embed', display_name: 'Qwen3 Embed', enabled: true },
  { id: 'gateway-row:glm-5', provider_id: 'gateway-row', model_id: 'glm-5', display_name: 'GLM-5 (gateway)', enabled: true },
];

function resolve(phrase, extra) {
  return resolveWorkerModel(phrase, { routes, registryModels, ...extra });
}

// Table-driven truth table over the fixture above. Case 13's expected matched_by was
// changed from an earlier suggestion — see the comment at that case.
const TRUTH_TABLE_CASES = [
  { n: 1, phrase: 'glm 5.2', agent: 'claude', expect: { ok: true, route: 'zai-default', model: 'glm-5.2', matched_by: 'family' } },
  { n: 2, phrase: 'glm-5.2', agent: 'claude', expect: { ok: true, route: 'zai-default', model: 'glm-5.2', matched_by: 'model_id' } },
  { n: 3, phrase: 'GLM-5.2', agent: 'claude', expect: { ok: true, route: 'zai-default', model: 'glm-5.2', matched_by: 'family' } },
  { n: 4, phrase: 'glm 5p2', agent: 'claude', expect: { ok: true, route: 'zai-default', model: 'glm-5.2', matched_by: 'family' } },
  { n: 5, phrase: 'glm-5-2-fp8', agent: 'claude', expect: { ok: true, route: 'vendor-a-modal', model: 'glm-5-2-fp8', matched_by: 'model_id' } },
  {
    n: 6,
    phrase: 'glm',
    agent: 'claude',
    expect: {
      ok: false,
      code: 'model_ambiguous',
      candidates: [
        { route: 'vendor-a-modal', model: 'glm-5-2-fp8', display_name: 'GLM-5-2-FP8' },
        { route: 'zai-default', model: 'glm-4.7', display_name: 'GLM-4.7' },
        { route: 'zai-default', model: 'glm-5', display_name: 'GLM-5' },
        { route: 'zai-default', model: 'glm-5.2', display_name: 'GLM-5.2' },
      ],
    },
  },
  {
    n: 7,
    phrase: 'terra',
    agent: 'codex',
    expect: {
      ok: false,
      code: 'model_ambiguous',
      candidates: [
        { route: 'openai-env', model: 'gpt-5.6-terra', display_name: 'GPT 5.6 Terra' },
        { route: 'vendor-a-marketplace', model: 'gpt-5.6-terra', display_name: 'GPT 5.6 Terra' },
      ],
    },
  },
  {
    n: 8,
    phrase: 'terra',
    agent: 'codex',
    ctxExtra: { default: { route: 'openai-env', model: 'gpt-5.6-terra' } },
    expect: { ok: true, route: 'openai-env', model: 'gpt-5.6-terra', matched_by: 'display_name' },
  },
  {
    n: 9,
    phrase: 'gpt-5.6-terra',
    agent: 'codex',
    expect: {
      ok: false,
      code: 'model_ambiguous',
      candidates: [
        { route: 'openai-env', model: 'gpt-5.6-terra' },
        { route: 'vendor-a-marketplace', model: 'gpt-5.6-terra' },
      ],
    },
  },
  {
    n: 10,
    phrase: 'gpt-5.6-terra',
    agent: 'codex',
    ctxExtra: { default: { route: 'openai-env', model: 'gpt-5.6-terra' } },
    expect: { ok: true, route: 'openai-env', model: 'gpt-5.6-terra', matched_by: 'model_id' },
  },
  { n: 11, phrase: 'qwen', agent: 'claude', expect: { ok: false, code: 'model_unknown', tried: ['route_id', 'model_id', 'registry_id', 'family', 'display_name'] } },
  {
    n: '11b',
    phrase: 'qwen3',
    agent: 'claude',
    expect: {
      ok: false,
      code: 'model_ambiguous',
      candidates: [
        { route: 'fireworks', model: 'qwen3-8b', display_name: 'Qwen3 8B' },
        { route: 'fireworks', model: 'qwen3-embed', display_name: 'Qwen3 Embed' },
        { route: 'vendor-a-modal', model: 'Qwen3.6-Example-A', display_name: 'Qwen3.6 A (Example)' },
      ],
    },
  },
  { n: 12, phrase: 'qwen3-8b', agent: 'claude', expect: { ok: true, route: 'fireworks', model: 'qwen3-8b', matched_by: 'model_id' } },
  // Case 13: an earlier suggestion was matched_by:'display_name', but the rule stops at
  // the FIRST step with >=1 candidate, and family fires first here:
  // canonicalModelId('Qwen3 8B', 'openai-compatible') === canonicalModelId('qwen3-8b', 'openai-compatible')
  // === 'qwen3-8b' (space -> '-', no case change needed). Verified with the
  // actual resolver; following the function over that earlier suggestion.
  { n: 13, phrase: 'Qwen3 8B', agent: 'claude', expect: { ok: true, route: 'fireworks', model: 'qwen3-8b', matched_by: 'family' } },
  { n: 14, phrase: 'zai-default', agent: 'claude', expect: { ok: true, route: 'zai-default', model: 'glm-4.7', matched_by: 'route_id' } },
  { n: 16, phrase: 'anthropic-oauth', agent: 'codex', expect: { ok: false, code: 'model_unknown', tried: ['route_id', 'model_id', 'registry_id', 'family', 'display_name'] } },
  { n: 17, phrase: 'claude-sonnet-5', agent: 'claude', expect: { ok: true, route: 'anthropic-oauth', model: 'claude-sonnet-5', matched_by: 'model_id' } },
  { n: 18, phrase: 'sonnet', agent: 'claude', expect: { ok: true, route: 'anthropic-oauth', model: 'claude-sonnet-5', matched_by: 'display_name' } },
  { n: 19, phrase: 'nonsense-xyz', agent: 'claude', expect: { ok: false, code: 'model_unknown', tried: ['route_id', 'model_id', 'registry_id', 'family', 'display_name'] } },
  { n: 20, phrase: '', agent: 'claude', expect: { ok: false, code: 'model_unknown', tried: [] } },
  { n: 21, phrase: '   ', agent: 'claude', expect: { ok: false, code: 'model_unknown', tried: [] } },
  { n: 22, phrase: 'glm-5', agent: 'claude', expect: { ok: true, route: 'zai-default', model: 'glm-5', matched_by: 'model_id' } },
  { n: 26, phrase: 'qwen3-8b', agent: 'codex', expect: { ok: false, code: 'model_unknown', tried: ['route_id', 'model_id', 'registry_id', 'family', 'display_name'] } },
];

test('resolveWorkerModel matches the truth table', () => {
  for (const c of TRUTH_TABLE_CASES) {
    const result = resolve(c.phrase, { agent: c.agent, ...(c.ctxExtra || {}) });
    assert.deepEqual(result, c.expect, `case ${c.n} (${JSON.stringify(c.phrase)}/${c.agent})`);
  }
});

// Case 15: explicit row.model wins over models[0] for route-id resolution.
test('route_id honors an explicit row.model over models[0] (case 15)', () => {
  const withModel = [{ route: 'zai-default', model: 'glm-5.2', models: ['glm-4.7', 'glm-5', 'glm-5.2'], agents: ['claude'], type: 'zai' }];
  const result = resolveWorkerModel('zai-default', { routes: withModel, agent: 'claude' });
  assert.deepEqual(result, { ok: true, route: 'zai-default', model: 'glm-5.2', matched_by: 'route_id' });
});

// Case 23: the malformed `broken` row (models undefined) never throws and
// never blocks resolution of any other row — case 1 re-run explicitly against
// the full fixture (which already carries `broken` first) proves this.
test('a malformed route row is skipped, never thrown, never blocks other rows (case 23)', () => {
  assert.doesNotThrow(() => resolve('glm 5.2', { agent: 'claude' }));
  const result = resolve('glm 5.2', { agent: 'claude' });
  assert.deepEqual(result, { ok: true, route: 'zai-default', model: 'glm-5.2', matched_by: 'family' });
});

// Case 24: candidate list is capped at 8, sorted by route id then model.
test('model_ambiguous caps candidates at 8, sorted by route then model (case 24)', () => {
  const manyRoutes = [];
  for (let i = 1; i <= 12; i += 1) {
    manyRoutes.push({ route: `r${String(i).padStart(2, '0')}`, models: ['kimi-k3'], agents: ['claude'], type: 'moonshot' });
  }
  const result = resolveWorkerModel('kimi-k3', { routes: manyRoutes, agent: 'claude' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'model_ambiguous');
  assert.equal(result.candidates.length, 8);
  const routeIds = result.candidates.map(c => c.route);
  const sorted = [...routeIds].sort();
  assert.deepEqual(routeIds, sorted);
  assert.deepEqual(routeIds, ['r01', 'r02', 'r03', 'r04', 'r05', 'r06', 'r07', 'r08']);
});

// Case 25: tokenizer splits on whitespace/-._()[] and drops empties.
test('tokenize splits on whitespace, -._()[] and drops empties (case 25)', () => {
  assert.deepEqual(tokenize('GLM-5.2 (fp8)'), ['glm', '5', '2', 'fp8']);
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize('  '), []);
  assert.deepEqual(tokenize('qwen3-8b'), ['qwen3', '8b']);
});

// Never substring-match a model id: 'qwen' alone must not match 'qwen3-8b'.
test('never substring-matches a bare model id', () => {
  const result = resolve('qwen', { agent: 'claude' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'model_unknown');
});

// Gateway rows (routable:false) are excluded even when their model id is an
// otherwise-exact match elsewhere.
test('a routable:false gateway row never contributes a candidate', () => {
  const result = resolve('glm-5', { agent: 'claude' });
  assert.deepEqual(result, { ok: true, route: 'zai-default', model: 'glm-5', matched_by: 'model_id' });
});

// _test exports are the documented seam for the tokenizer/normalizer.
test('_test exposes tokenize and normalizePhrase', () => {
  assert.equal(typeof _test.tokenize, 'function');
  assert.equal(typeof _test.normalizePhrase, 'function');
  assert.equal(_test.normalizePhrase('  glm-5.2  '), 'glm-5.2');
});

// The resolver's tier 4, exercised via
// an in-memory identityRows fixture (the listIdentityMapProjectionRows()
// shape) that deliberately shares NO family/display_name overlap with the
// legacy `routes`/`registryModels` fixture above, so these cases prove the
// NEW identity tier fires -- not an accidental legacy-tier match.
function identityRow(o) {
  return Object.assign({
    status: 'grammar', kind: 'model', region: '', variant: '', revision: '',
    source: 'live', verification_status: 'verified',
  }, o);
}

const identityRows = [
  identityRow({
    registry_id: 'id-zai-default', identity_id: 'zai/glm-5.2', maker: 'zai', family: 'glm', version: '5.2', tier: '',
    display_name: 'GLM 5.2', provider_id: 'zai-default', provider_type: 'zai', model_id: 'glm-5.2',
    base_url: 'https://api.z.ai/v1', provider_name: 'Z.AI',
  }),
  identityRow({
    registry_id: 'id-modal-1', identity_id: 'zai/glm-5.2', maker: 'zai', family: 'glm', version: '5.2', tier: '',
    display_name: 'GLM 5.2', provider_id: 'portkey-int-example-modal', provider_type: 'modal', model_id: 'glm5p2-fp8-eval',
    base_url: 'https://modal.com/x', provider_name: 'Modal tenant 1', variant: 'fp8', source: 'portkey',
  }),
  identityRow({
    registry_id: 'id-modal-2', identity_id: 'zai/glm-5.2', maker: 'zai', family: 'glm', version: '5.2', tier: '',
    display_name: 'GLM 5.2', provider_id: 'portkey-int-example-other-modal', provider_type: 'modal', model_id: 'glm5p2-fp8-eval2',
    base_url: 'https://modal.com/y', provider_name: 'Modal tenant 2', variant: 'fp8', source: 'portkey',
  }),
  ...[
    ['id-g53-modal-1', 'portkey-int-example-owner-dev-modal', 'modal', 'modal', 'glm-5-3', ''],
    ['id-g53-modal-2', 'portkey-int-example-team-test-modal', 'modal', 'modal', 'glm-5-3', ''],
    ['id-g53-bedrock-global', 'portkey-int-example-owner-dev-aws-bedrock', 'bedrock', 'aws-bedrock', 'global.zai.glm-5.3', 'global'],
    ['id-g53-bedrock-us', 'portkey-int-example-owner-dev-aws-bedrock', 'bedrock', 'aws-bedrock', 'us.zai.glm-5.3', 'us'],
  ].map(([registry_id, provider_id, provider_type, provider_name, model_id, region]) => identityRow({
    registry_id, identity_id: 'zai/glm-5.3', maker: 'zai', family: 'glm', version: '5.3', tier: '',
    display_name: 'GLM 5.3', provider_id, provider_type, provider_name, model_id, region,
    source: 'portkey', base_url: 'https://modal.example/v1',
  })),
  identityRow({
    registry_id: 'id-qwen-25', identity_id: 'alibaba/qwen-2.5', maker: 'alibaba', family: 'qwen', version: '2.5', tier: '',
    display_name: 'Qwen 2.5', provider_id: 'fireworks', provider_type: 'fireworks-ai', model_id: 'qwen2p5',
    base_url: 'https://api.fireworks.ai/v1', provider_name: 'Fireworks',
  }),
  identityRow({
    registry_id: 'id-qwen-3', identity_id: 'alibaba/qwen-3', maker: 'alibaba', family: 'qwen', version: '3', tier: '',
    display_name: 'Qwen 3', provider_id: 'fireworks', provider_type: 'fireworks-ai', model_id: 'qwen3',
    base_url: 'https://api.fireworks.ai/v1', provider_name: 'Fireworks',
  }),
  identityRow({
    registry_id: 'id-qwen-3-flash', identity_id: 'alibaba/qwen-3-flash', maker: 'alibaba', family: 'qwen', version: '3', tier: 'flash',
    display_name: 'Qwen 3 Flash', provider_id: 'fireworks', provider_type: 'fireworks-ai', model_id: 'qwen3-flash',
    base_url: 'https://api.fireworks.ai/v1', provider_name: 'Fireworks',
  }),
  identityRow({
    registry_id: 'id-gpt-terra', identity_id: 'openai/gpt-5.6-terra', maker: 'openai', family: 'gpt', version: '5.6', tier: 'terra',
    display_name: 'GPT 5.6 Terra', provider_id: 'openai-env', provider_type: 'openai', model_id: 'gpt-5.6-terra',
    base_url: 'https://api.openai.com/v1', provider_name: 'OpenAI',
  }),
];

function resolveIdentity(phrase, extra) {
  return resolveWorkerModel(phrase, {
    routes: [], registryModels: [], agent: 'codex', identityRows,
    circuitFor: () => null, admissionFor: () => null, policyByMaker: {}, prefs: {},
    ...extra,
  });
}

test('glm 5.2, agent codex, all circuits closed, policy auto -> zai-default/glm-5.2, offers both Modal fp8 routes', () => {
  const result = resolveIdentity('glm 5.2');
  assert.equal(result.ok, true);
  assert.equal(result.matched_by, 'identity');
  assert.equal(result.identity_id, 'zai/glm-5.2');
  assert.equal(result.route, 'zai-default');
  assert.equal(result.model, 'glm-5.2');
  assert.equal(result.chosen.registry_id, 'id-zai-default');
  const offerRoutes = result.offers.map((o) => o.route).sort();
  assert.deepEqual(offerRoutes, ['portkey-int-example-modal', 'portkey-int-example-other-modal']);
});

test('zai-default circuit open -> route_unavailable (only remaining routes are unnamed fp8 variants)', () => {
  const result = resolveIdentity('glm 5.2', {
    circuitFor: (providerId) => (providerId === 'zai-default' ? { open: true, retry_after_ms: 4000 } : null),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'route_unavailable');
  assert.equal(result.identity_id, 'zai/glm-5.2');
  const excludedDirect = result.excluded.find((e) => e.registry_id === 'id-zai-default');
  assert.equal(excludedDirect.reason, 'circuit_open');
  assert.equal(excludedDirect.retry_after_ms, 4000);
  const offerRoutes = result.offers.map((o) => o.route).sort();
  assert.deepEqual(offerRoutes, ['portkey-int-example-modal', 'portkey-int-example-other-modal', 'zai-default']);
});

test('naming the fp8 variant chooses a Modal route (tenant tie broken by catalog rank, then provider name)', () => {
  const result = resolveIdentity('glm 5.2 fp8', {
    circuitFor: (providerId) => (providerId === 'zai-default' ? { open: true } : null),
  });
  assert.equal(result.ok, true);
  assert.equal(result.route, 'portkey-int-example-modal');
  assert.equal(result.model, 'glm5p2-fp8-eval');
});

test('glm 5.2 fp8 on <route-id> pins that route -- matched_by identity, no ambiguity', () => {
  const result = resolveIdentity('glm 5.2 fp8 on portkey-int-example-other-modal');
  assert.equal(result.ok, true);
  assert.equal(result.matched_by, 'identity');
  assert.equal(result.route, 'portkey-int-example-other-modal');
  assert.equal(result.model, 'glm5p2-fp8-eval2');
  assert.equal(result.excluded.length, 0);
});

test('route pin: glm 5.2 on <route-id> with an unnamed variant -> ok, chosen.reason pinned (an explicit pin satisfies the rule)', () => {
  const result = resolveIdentity('glm 5.2 on portkey-int-example-modal');
  assert.equal(result.ok, true);
  assert.equal(result.matched_by, 'identity');
  assert.equal(result.route, 'portkey-int-example-modal');
  assert.equal(result.model, 'glm5p2-fp8-eval');
  assert.equal(result.chosen.reason, 'pinned');
});

test('route pin: pinned route circuit-open -> route_unavailable carrying that route\'s reason', () => {
  const result = resolveIdentity('glm 5.2 on portkey-int-example-modal', {
    circuitFor: (providerId) => (providerId === 'portkey-int-example-modal' ? { open: true, retry_after_ms: 9000 } : null),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'route_unavailable');
  assert.equal(result.excluded[0].reason, 'circuit_open');
  assert.equal(result.excluded[0].retry_after_ms, 9000);
});

test('route pin: unknown route id -> route_unavailable with route_not_found', () => {
  const result = resolveIdentity('glm 5.2 on no-such-route');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'route_unavailable');
  assert.equal(result.excluded[0].registry_id, 'no-such-route');
  assert.equal(result.excluded[0].reason, 'route_not_found');
  assert.ok(Array.isArray(result.excluded[0].tried));
  assert.ok(result.offers.length > 0);
});

test('glm 5.3 on portkey resolves to the region-free Modal tenant-1 route with reason pinned:gateway', () => {
  const result = resolveIdentity('glm 5.3 on portkey');
  assert.equal(result.ok, true);
  assert.equal(result.route, 'portkey-int-example-owner-dev-modal');
  assert.equal(result.model, 'glm-5-3');
  assert.equal(result.matched_by, 'identity');
  assert.equal(result.chosen.reason, 'pinned:gateway');
});

test('glm 5.3 on bedrock / on team-test pin by connector type and tenant tokens', () => {
  const bedrock = resolveIdentity('glm 5.3 on bedrock');
  assert.equal(bedrock.route, 'portkey-int-example-owner-dev-aws-bedrock');
  assert.equal(bedrock.model, 'global.zai.glm-5.3');
  assert.equal(bedrock.chosen.reason, 'pinned:provider_type');
  const tenant = resolveIdentity('glm 5.3 on team-test');
  assert.equal(tenant.route, 'portkey-int-example-team-test-modal');
  assert.equal(tenant.chosen.reason, 'pinned:route_tokens');
});

test('glm 5.3 on nowhere -> route_not_found with tried[] and offers', () => {
  const result = resolveIdentity('glm 5.3 on nowhere');
  assert.equal(result.code, 'route_unavailable');
  assert.equal(result.excluded[0].reason, 'route_not_found');
  assert.equal(result.excluded[0].tried.length, 4);
  assert.equal(result.offers.length, 4);
});

test('qwen -> model_ambiguous listing identities, not routes, capped at 8', () => {
  const result = resolveIdentity('qwen');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'model_ambiguous');
  assert.ok(result.identities.length <= 8);
  const ids = result.identities.map((i) => i.identity_id).sort();
  assert.deepEqual(ids, ['alibaba/qwen-2.5', 'alibaba/qwen-3', 'alibaba/qwen-3-flash']);
  for (const identity of result.identities) {
    assert.ok('route_count' in identity);
    assert.ok('display_name' in identity);
  }
});

test('gpt 5.6 terra -> openai/gpt-5.6-terra (single identity, no ambiguity)', () => {
  const result = resolveIdentity('gpt 5.6 terra');
  assert.equal(result.ok, true);
  assert.equal(result.identity_id, 'openai/gpt-5.6-terra');
  assert.equal(result.route, 'openai-env');
  assert.equal(result.model, 'gpt-5.6-terra');
});

test('identity tier: an unknown family with no matching identity returns model_unknown with suggestions', () => {
  const result = resolveIdentity('nonexistentmodelxyz');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'model_unknown');
  assert.deepEqual(result.suggestions, []);
});

test('identity tier: absent when the caller supplies no identityRows (backward compatible)', () => {
  const result = resolveWorkerModel('glm 5.2', { routes: [], registryModels: [], agent: 'codex' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'model_unknown');
  assert.ok(!result.tried.includes('identity'));
});

// Tier order is route_id -> model_id -> registry_id ->
// identity -> display_name for a caller that supplies identityRows -- the
// legacy family tier must never run for such a caller, and the identity tier
// must fire even when the SAME call also carries the full legacy
// routes/registryModels fixture (mcp-server.js always supplies all three
// together; a fixture that leaves routes/registryModels empty is not
// representative of the production call shape).
test('full fixture (legacy routes + registryModels + identityRows) -- glm 5.2 resolves via the identity tier, not the legacy family tier', () => {
  const result = resolveWorkerModel('glm 5.2', {
    routes, registryModels, identityRows, agent: 'codex',
    circuitFor: () => null, admissionFor: () => null, policyByMaker: {}, prefs: {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.matched_by, 'identity');
  assert.equal(result.identity_id, 'zai/glm-5.2');
  assert.equal(result.route, 'zai-default');
  assert.equal(result.model, 'glm-5.2');
});

test('full fixture -- qwen resolves to model_ambiguous with identities (not routes)', () => {
  const result = resolveWorkerModel('qwen', {
    routes, registryModels, identityRows, agent: 'codex',
    circuitFor: () => null, admissionFor: () => null, policyByMaker: {}, prefs: {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'model_ambiguous');
  assert.ok(Array.isArray(result.identities), 'must list identities, not routes');
  assert.ok(!('candidates' in result), 'the legacy route/model candidates shape must not appear');
  const ids = result.identities.map((i) => i.identity_id).sort();
  assert.deepEqual(ids, ['alibaba/qwen-2.5', 'alibaba/qwen-3', 'alibaba/qwen-3-flash']);
});

test('full fixture -- `on <route-id>` still pins the exact route with no ambiguity', () => {
  const result = resolveWorkerModel('glm 5.2 fp8 on portkey-int-example-other-modal', {
    routes, registryModels, identityRows, agent: 'codex',
    circuitFor: () => null, admissionFor: () => null, policyByMaker: {}, prefs: {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.matched_by, 'identity');
  assert.equal(result.route, 'portkey-int-example-other-modal');
  assert.equal(result.model, 'glm5p2-fp8-eval2');
  assert.equal(result.excluded.length, 0);
});

// The identity tier's phrase resolution must be verified against the full checked-in
// corpus, not a hand-crafted fixture that happens to omit the exact ids that
// exposed the defect. Loads packages/agent/data/model-identity.golden.json (the
// checked-in re-parse of the public connector catalogs) and reshapes matching
// records into the listIdentityMapProjectionRows() shape resolveWorkerModel
// expects as ctx.identityRows, then resolves the exact phrases the defect and
// its fix named: "claude sonnet 4.5" must never
// resolve to the bare Bedrock claude-v1/v2 identity; "kimi k2" must never
// resolve to k3; "sonnet"/"haiku" (tier-only) must list, never
// model_unknown; "glm 5.2" and "gpt 5.6 terra" must resolve to exactly one
// identity.

const golden = require('../data/model-identity.golden.json');
const ALL_GOLDEN_RECORDS = Object.values(golden.records);

// Reshape a golden record (provider_type/model_id/identity_id/maker/family/
// version/tier/variant/revision/region/packaging/grammar/confidence) into
// the listIdentityMapProjectionRows() row shape. base_url is set to a
// non-empty placeholder purely so route-rank.js's servability check
// (upstreamApisForRow) does not exclude every row for lack of a base_url --
// these tests assert IDENTITY resolution, not route selection.
function goldenIdentityRowsFor(makers) {
  const makerSet = new Set(makers);
  return ALL_GOLDEN_RECORDS
    .filter((r) => makerSet.has(r.maker))
    .map((r, i) => ({
      registry_id: `${r.provider_type}:${r.model_id}#${i}`,
      identity_id: r.identity_id,
      kind: r.kind || 'model',
      variant: r.variant || '',
      revision: r.revision || '',
      region: r.region || '',
      status: 'grammar',
      confidence: r.confidence,
      maker: r.maker,
      family: r.family,
      version: r.version,
      tier: r.tier,
      display_name: r.identity_id,
      model_id: r.model_id,
      provider_id: `${r.provider_type}-fixture`,
      source: '',
      verification_status: '',
      provider_type: r.provider_type === 'google' ? 'openai-compatible' : r.provider_type,
      base_url: 'https://fixture.test',
      provider_name: r.provider_type,
    }));
}

function resolveGolden(phrase, identityRows, agent = 'claude') {
  return resolveWorkerModel(phrase, { routes: [], registryModels: [], identityRows, agent });
}

test('golden: "claude sonnet 4.5" resolves to exactly the anthropic/claude-sonnet-4.5 identity, never a Bedrock claude-v1/v2 row', () => {
  const rows = goldenIdentityRowsFor(['anthropic']);
  const result = resolveGolden('claude sonnet 4.5', rows);
  assert.equal(result.matched_by, 'identity');
  assert.equal(result.identity_id, 'anthropic/claude-sonnet-4.5');
  assert.notEqual(result.identity_id, 'anthropic/claude');
});

test('golden: "qwen" alone does not resolve to a single identity', () => {
  const rows = goldenIdentityRowsFor(['alibaba']);
  const result = resolveGolden('qwen', rows);
  assert.equal(result.ok, false);
  // The alibaba catalog carries only versioned spellings (qwen2.5, qwen3,
  // qwen3-...); the bare "qwen" phrase matches none of them, so it is
  // model_unknown rather than a silent single-identity match.
  assert.equal(result.code, 'model_unknown');
});

test('golden: "kimi k2" resolves to a k2 identity or is ambiguous, but never a k3 identity', () => {
  const rows = goldenIdentityRowsFor(['moonshot']);
  const result = resolveGolden('kimi k2', rows);
  if (result.ok) {
    assert.equal(result.matched_by, 'identity');
    assert.match(result.identity_id, /k2/);
    assert.doesNotMatch(result.identity_id, /k3/);
  } else {
    assert.equal(result.code, 'model_ambiguous');
    for (const idn of result.identities) {
      assert.doesNotMatch(idn.identity_id, /k3(?!\d)/, `must never offer a k3 identity for "kimi k2": ${idn.identity_id}`);
    }
  }
});

test('golden: "sonnet" (tier-only) is ambiguous, listing several Claude Sonnet versions', () => {
  const rows = goldenIdentityRowsFor(['anthropic']);
  const result = resolveGolden('sonnet', rows);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'model_ambiguous');
  assert.ok(result.identities.length > 1);
  assert.ok(result.identities.every((i) => /sonnet/.test(i.identity_id)));
});

test('golden: "haiku" (tier-only) is ambiguous, never model_unknown', () => {
  const rows = goldenIdentityRowsFor(['anthropic']);
  const result = resolveGolden('haiku', rows);
  assert.equal(result.ok, false);
  assert.notEqual(result.code, 'model_unknown');
  assert.equal(result.code, 'model_ambiguous');
});

test('golden: "opus 4.8" resolves or is ambiguous, never model_unknown (the family exists)', () => {
  const rows = goldenIdentityRowsFor(['anthropic']);
  const result = resolveGolden('opus 4.8', rows);
  assert.notEqual(result.code, 'model_unknown');
  if (result.ok) {
    assert.equal(result.identity_id, 'anthropic/claude-opus-4.8');
  } else {
    assert.equal(result.code, 'model_ambiguous');
  }
});

test('golden: "glm 5.2" resolves to exactly zai/glm-5.2', () => {
  const rows = goldenIdentityRowsFor(['zai']);
  const result = resolveGolden('glm 5.2', rows);
  assert.equal(result.matched_by, 'identity');
  assert.equal(result.identity_id, 'zai/glm-5.2');
});

test('golden: "gpt 5.6 terra" resolves to exactly one identity, matching the real registry parse', () => {
  const rows = goldenIdentityRowsFor(['openai']);
  const real = ALL_GOLDEN_RECORDS.find((r) => r.model_id === 'gpt-5.6-terra');
  assert.ok(real, 'fixture assumption: gpt-5.6-terra exists in the golden');
  const result = resolveGolden('gpt 5.6 terra', rows);
  assert.equal(result.matched_by, 'identity');
  assert.equal(result.identity_id, real.identity_id);
});

// Identity follow-ups: the six phrases of the original test
// resolve as they did BEFORE ids kept the raw token order. The "before" column
// was recorded against the old grammar over every golden row; identities are
// described by (maker | family | version | tier), which the id change does not
// touch. `sonnet` is capped at eight identities picked by identity_id; the same
// eight as before come back because claude-4-sonnet and claude-sonnet-4 are one
// identity (line_word_before_version).
test('the six phrases resolve exactly as before the raw-order id change', () => {
  const rows = goldenIdentityRowsFor(ALL_GOLDEN_RECORDS.map((r) => r.maker));
  const shape = (id) => {
    const r = rows.find((row) => row.identity_id === id);
    return `${r.maker}|${r.family}|${r.version}|${r.tier}`;
  };
  const outcome = (phrase) => {
    const res = resolveGolden(phrase, rows);
    return {
      ok: res.ok,
      code: res.code || null,
      matched_by: res.matched_by || null,
      one: res.identity_id ? shape(res.identity_id) : null,
      many: (res.identities || []).map((i) => shape(i.identity_id)).sort(),
    };
  };
  assert.deepEqual(outcome('claude sonnet 4.5'), { ok: true, code: null, matched_by: 'identity', one: 'anthropic|claude-sonnet|4.5|', many: [] });
  assert.deepEqual(outcome('glm 5.2'), { ok: true, code: null, matched_by: 'identity', one: 'zai|glm|5.2|', many: [] });
  // gpt-terra was the old family bucket; the identity is the same one.
  assert.deepEqual(outcome('gpt 5.6 terra'), { ok: true, code: null, matched_by: 'identity', one: 'openai|gpt-terra|5.6|', many: [] });
  // The bare "qwen" phrase matches no catalog spelling, so it is unknown.
  assert.deepEqual(outcome('qwen'), { ok: false, code: 'model_unknown', matched_by: null, one: null, many: [] });
  assert.deepEqual(outcome('kimi k2'), {
    ok: false, code: 'model_ambiguous', matched_by: null, one: null,
    many: ['moonshot|kimi-k2.5||', 'moonshot|kimi-k2.6||', 'moonshot|kimi-k2||instruct', 'moonshot|kimi-k2||thinking'],
  });
  assert.deepEqual(outcome('sonnet'), {
    ok: false, code: 'model_ambiguous', matched_by: null, one: null,
    many: ['anthropic|claude-sonnet|3.5|', 'anthropic|claude-sonnet|3.7|', 'anthropic|claude-sonnet|3|', 'anthropic|claude-sonnet|4.0|', 'anthropic|claude-sonnet|4.5|', 'anthropic|claude-sonnet|4.6|', 'anthropic|claude-sonnet|4|', 'anthropic|claude-sonnet|5|'],
  });
});
