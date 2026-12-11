'use strict';

// The
// decision-route resolver: logical model 'jev' -> ONE ranked route among every
// catalogued Jev row, honouring the Models-page maker policy, the per-identity
// pin, circuit state and credential presence.
//
// Fixture rows use the listIdentityMapProjectionRows shape (packages/agent/brain/
// model-identity-store.js:370) and mirror the live rows
// (two Portkey integrations, both with an @openrouter slug). The gateway host is
// a documentation host, never a real one.

const test = require('node:test');
const assert = require('node:assert');

const {
  DECISION_LOGICAL_MODELS,
  ENDPOINT_KINDS,
  decisionsEndpointKind,
  routeForKind,
  resolveDecisionRoute,
} = require('../llm/decisions-route');
const { buildIdentityRankInputs } = require('../llm/identity-rank-inputs');

const GW_BASE = 'https://gw.example/v1';
// Neutral integration ids only: model-id-grammar.test.js requires every
// fixture slug to start with `portkey-int-example-` (no real tenant names). The
// `a` < `b` ordering is load-bearing: it is the ranker's provider_id tie-break.
const GW_A = 'portkey-int-example-a-openrouter';
const GW_B = 'portkey-int-example-b-openrouter';
const GW_C = 'portkey-int-example-c-fireworks';
const DIRECT_TYPESAFE = 'typesafe-direct';
const DIRECT_OPENROUTER_OC = 'openrouter-direct-oc';
const DIRECT_OPENROUTER_OR = 'openrouter-direct-or';

function row(over = {}) {
  return {
    registry_id: '',
    identity_id: '',
    kind: 'model',
    variant: '',
    revision: '',
    region: '',
    status: 'grammar',
    confidence: 1.0,
    maker: 'typesafe',
    family: 'jev',
    version: '',
    tier: '',
    display_name: '',
    model_id: '',
    provider_id: '',
    source: 'portkey',
    verification_status: '',
    provider_type: 'openrouter',
    base_url: GW_BASE,
    provider_name: '',
    ...over,
  };
}

// Live rows: the alias identity (typesafe/jev) and the versioned identity
// (typesafe/jev-1.13), each mapped onto both Portkey integrations.
function liveRows({ baseUrl = GW_BASE } = {}) {
  return [
    row({ registry_id: `${GW_A}:typesafe/jev-1.13`, identity_id: 'typesafe/jev-1.13', confidence: 1.0, version: '1.13', model_id: 'typesafe/jev-1.13', provider_id: GW_A, base_url: baseUrl }),
    row({ registry_id: `${GW_B}:typesafe/jev-1.13`, identity_id: 'typesafe/jev-1.13', confidence: 1.0, version: '1.13', model_id: 'typesafe/jev-1.13', provider_id: GW_B, base_url: baseUrl }),
    row({ registry_id: `${GW_A}:~typesafe/jev-latest`, identity_id: 'typesafe/jev', kind: 'alias', confidence: 0.5, model_id: '~typesafe/jev-latest', provider_id: GW_A, base_url: baseUrl }),
    row({ registry_id: `${GW_B}:~typesafe/jev-latest`, identity_id: 'typesafe/jev', kind: 'alias', confidence: 0.5, model_id: '~typesafe/jev-latest', provider_id: GW_B, base_url: baseUrl }),
  ];
}

function directTypesafeRow() {
  return row({
    registry_id: `${DIRECT_TYPESAFE}:jev-latest`, identity_id: 'typesafe/jev', confidence: 1.0,
    model_id: 'jev-latest', provider_id: DIRECT_TYPESAFE, source: 'discovery',
    provider_type: 'typesafe', base_url: 'https://api.typesafe.ai',
  });
}

function directOpenrouterRow(providerId, providerType) {
  return row({
    registry_id: `${providerId}:~typesafe/jev-latest`, identity_id: 'typesafe/jev', kind: 'alias', confidence: 0.5,
    model_id: '~typesafe/jev-latest', provider_id: providerId, source: null,
    provider_type: providerType, base_url: 'https://openrouter.ai/api/v1',
  });
}

function fireworksRow() {
  return row({
    registry_id: `${GW_C}:~typesafe/jev-latest`, identity_id: 'typesafe/jev', kind: 'alias', confidence: 0.5,
    model_id: '~typesafe/jev-latest', provider_id: GW_C, provider_type: 'fireworks-ai',
  });
}

// providerHeadersFor is the caller-supplied (never-projected) gateway header
// lookup: the two Portkey integrations carry an integration slug, nothing else.
function gatewayHeaders(providerId) {
  if (providerId === GW_A || providerId === GW_B) return { 'x-portkey-provider': '@openrouter' };
  if (providerId === GW_C) return { 'x-portkey-provider': '@fireworks' };
  return {};
}

function inputs(rows, over = {}) {
  return {
    identityRows: rows,
    policyByMaker: {},
    prefs: {},
    circuitFor: () => null,
    hasCredentialFor: () => true,
    ...over,
  };
}

function excludedFor(result, registryId) {
  return result.excluded.filter((e) => e.registry_id === registryId);
}

test('live fixture under no policy picks the alias identity on a Portkey OpenRouter integration', () => {
  const result = resolveDecisionRoute({ model: 'jev', inputs: inputs(liveRows()), providerHeadersFor: gatewayHeaders });

  assert.equal(result.error, null);
  assert.equal(result.policy, 'auto');
  assert.equal(result.logical, 'jev');
  assert.equal(result.chosen.identity_id, 'typesafe/jev');
  assert.equal(result.chosen.model_id, '~typesafe/jev-latest');
  assert.equal(result.chosen.endpoint_kind, 'portkey_openrouter_alpha');
  assert.equal(result.chosen.route, 'portkey');
  // The ranker's own tiebreak (provider_name, then provider_id): the 'a' integration sorts first.
  assert.equal(result.chosen.provider_id, GW_A);
  // The alias identity itself yielded the choice, so no later identity was ranked.
  assert.deepEqual(result.identities_tried, ['typesafe/jev']);
  assert.equal(result.chosen.reason, '');
});

test('a direct typesafe row wins auto/direct and is offer-only under portkey', () => {
  const rows = liveRows().concat([directTypesafeRow()]);
  const directRegistryId = `${DIRECT_TYPESAFE}:jev-latest`;

  const auto = resolveDecisionRoute({ model: 'jev', inputs: inputs(rows), providerHeadersFor: gatewayHeaders });
  assert.equal(auto.policy, 'auto');
  assert.equal(auto.chosen.registry_id, directRegistryId);
  assert.equal(auto.chosen.endpoint_kind, 'typesafe_direct');
  assert.equal(auto.chosen.route, 'direct');

  const direct = resolveDecisionRoute({ model: 'jev', inputs: inputs(rows, { policyByMaker: { typesafe: 'direct' } }), providerHeadersFor: gatewayHeaders });
  assert.equal(direct.policy, 'direct');
  assert.equal(direct.chosen.registry_id, directRegistryId);
  assert.equal(direct.chosen.endpoint_kind, 'typesafe_direct');

  const portkey = resolveDecisionRoute({ model: 'jev', inputs: inputs(rows, { policyByMaker: { typesafe: 'portkey' } }), providerHeadersFor: gatewayHeaders });
  assert.equal(portkey.policy, 'portkey');
  assert.equal(portkey.chosen.endpoint_kind, 'portkey_openrouter_alpha');
  assert.equal(portkey.chosen.route, 'portkey');
  // The ranker's own reason string for a route the policy did not select.
  assert.deepEqual(excludedFor(portkey, directRegistryId), [
    { registry_id: directRegistryId, identity_id: 'typesafe/jev', reason: 'policy_offer_only' },
  ]);
});

test('a per-identity pin beats every policy value', () => {
  const rows = liveRows().concat([directTypesafeRow()]);
  const pinned = `${GW_B}:~typesafe/jev-latest`;

  for (const policy of ['auto', 'direct', 'portkey']) {
    const result = resolveDecisionRoute({
      model: 'jev',
      inputs: inputs(rows, { policyByMaker: { typesafe: policy }, prefs: { 'typesafe/jev': pinned } }),
      providerHeadersFor: gatewayHeaders,
    });
    assert.equal(result.chosen.registry_id, pinned, `policy ${policy}`);
    assert.equal(result.chosen.provider_id, GW_B, `policy ${policy}`);
    assert.equal(result.policy, policy, `policy ${policy}`);
  }
});

test('a fireworks-ai gateway row carrying a Jev id is never chosen', () => {
  const result = resolveDecisionRoute({
    model: 'jev',
    inputs: inputs(liveRows().concat([fireworksRow()])),
    providerHeadersFor: gatewayHeaders,
  });

  assert.equal(result.chosen.endpoint_kind, 'portkey_openrouter_alpha');
  assert.notEqual(result.chosen.registry_id, `${GW_C}:~typesafe/jev-latest`);
  assert.deepEqual(excludedFor(result, `${GW_C}:~typesafe/jev-latest`), [
    { registry_id: `${GW_C}:~typesafe/jev-latest`, identity_id: 'typesafe/jev', reason: 'no_decisions_endpoint' },
  ]);
});

test('with no alias rows the newest versioned identity is ranked first', () => {
  const rows = [
    row({ registry_id: `${GW_A}:typesafe/jev-1.13`, identity_id: 'typesafe/jev-1.13', version: '1.13', model_id: 'typesafe/jev-1.13', provider_id: GW_A }),
    row({ registry_id: `${GW_A}:typesafe/jev-1.14`, identity_id: 'typesafe/jev-1.14', version: '1.14', model_id: 'typesafe/jev-1.14', provider_id: GW_A }),
  ];
  const result = resolveDecisionRoute({ model: 'jev', inputs: inputs(rows), providerHeadersFor: gatewayHeaders });

  assert.equal(result.chosen.identity_id, 'typesafe/jev-1.14');
  assert.equal(result.chosen.model_id, 'typesafe/jev-1.14');
  // The alias identity is tried first and simply yields nothing.
  assert.deepEqual(result.identities_tried, ['typesafe/jev', 'typesafe/jev-1.14']);
});

test('an unknown model errors; a concrete Jev model id ranks only its own identity', () => {
  const unknown = resolveDecisionRoute({ model: 'gpt-4o', inputs: inputs(liveRows()), providerHeadersFor: gatewayHeaders });
  assert.deepEqual(unknown, {
    chosen: null, logical: null, policy: 'auto', identities_tried: [], excluded: [], offers: [],
    error: 'unknown_decision_model',
  });

  const concrete = resolveDecisionRoute({ model: 'typesafe/jev-1.13', inputs: inputs(liveRows()), providerHeadersFor: gatewayHeaders });
  assert.equal(concrete.error, null);
  assert.deepEqual(concrete.identities_tried, ['typesafe/jev-1.13']);
  assert.equal(concrete.chosen.identity_id, 'typesafe/jev-1.13');
  assert.equal(concrete.chosen.model_id, 'typesafe/jev-1.13');
  assert.equal(concrete.chosen.endpoint_kind, 'portkey_openrouter_alpha');
});

test('a direct OpenRouter row is chosen under auto/direct and offer-only under portkey', () => {
  for (const providerType of ['openai-compatible-openrouter', 'openrouter']) {
    const providerId = providerType === 'openrouter' ? DIRECT_OPENROUTER_OR : DIRECT_OPENROUTER_OC;
    const registryId = `${providerId}:~typesafe/jev-latest`;
    const rows = liveRows().concat([directOpenrouterRow(providerId, providerType)]);

    for (const policy of ['auto', 'direct']) {
      const result = resolveDecisionRoute({ model: 'jev', inputs: inputs(rows, { policyByMaker: { typesafe: policy } }), providerHeadersFor: gatewayHeaders });
      assert.equal(result.chosen.registry_id, registryId, `${providerType}/${policy}`);
      assert.equal(result.chosen.endpoint_kind, 'openrouter_direct', `${providerType}/${policy}`);
      assert.equal(result.chosen.route, 'direct', `${providerType}/${policy}`);
      assert.equal(result.chosen.provider_type, providerType, `${providerType}/${policy}`);
    }

    const portkey = resolveDecisionRoute({ model: 'jev', inputs: inputs(rows, { policyByMaker: { typesafe: 'portkey' } }), providerHeadersFor: gatewayHeaders });
    assert.equal(portkey.chosen.endpoint_kind, 'portkey_openrouter_alpha', providerType);
    assert.deepEqual(excludedFor(portkey, registryId), [
      { registry_id: registryId, identity_id: 'typesafe/jev', reason: 'policy_offer_only' },
    ], providerType);
  }

  // A GATEWAY row of the direct OpenRouter type needs an integration slug to be eligible.
  const gatewayOc = row({ identity_id: 'typesafe/jev', provider_type: 'openai-compatible-openrouter', provider_id: 'gw-oc' });
  assert.equal(decisionsEndpointKind(gatewayOc, { providerHeadersFor: () => ({}) }), null);
});

test('extra: an open circuit on the chosen row fails auto over to the other integration', () => {
  const result = resolveDecisionRoute({
    model: 'jev',
    inputs: inputs(liveRows(), {
      circuitFor: (providerId) => (providerId === GW_A ? { open: true, probe_due: false, retry_after_ms: 1000 } : null),
    }),
    providerHeadersFor: gatewayHeaders,
  });

  assert.equal(result.chosen.provider_id, GW_B);
  assert.equal(result.chosen.endpoint_kind, 'portkey_openrouter_alpha');
  assert.deepEqual(excludedFor(result, `${GW_A}:~typesafe/jev-latest`), [
    { registry_id: `${GW_A}:~typesafe/jev-latest`, identity_id: 'typesafe/jev', reason: 'circuit_open' },
  ]);
});

test('no base_url, header or key ever reaches a returned field', () => {
  const rows = liveRows({ baseUrl: 'https://canary-host.example/v1' })
    .map((r) => ({ ...r, api_key_encrypted: 'CANARY-KEY' }));
  const result = resolveDecisionRoute({ model: 'jev', inputs: inputs(rows), providerHeadersFor: gatewayHeaders });
  const serialized = JSON.stringify(result);

  assert.equal(serialized.includes('CANARY-KEY'), false);
  assert.equal(serialized.includes('canary-host.example'), false);
  assert.equal(serialized.includes('x-portkey-provider'), false);
});

test('inputs.providerHeadersFor is honoured when no top-level lookup is passed', () => {
  const withSlug = resolveDecisionRoute({ model: 'jev', inputs: inputs(liveRows(), { providerHeadersFor: gatewayHeaders }) });
  assert.equal(withSlug.chosen.endpoint_kind, 'portkey_openrouter_alpha');

  // No header lookup at all: every gateway row is ineligible, so no identity
  // yields a choice and every row is reported.
  const withoutSlug = resolveDecisionRoute({ model: 'jev', inputs: inputs(liveRows()) });
  assert.equal(withoutSlug.chosen, null);
  assert.deepEqual(withoutSlug.identities_tried, ['typesafe/jev', 'typesafe/jev-1.13']);
  assert.deepEqual(withoutSlug.excluded.map((e) => e.reason), [
    'no_decisions_endpoint', 'no_decisions_endpoint', 'no_decisions_endpoint', 'no_decisions_endpoint',
  ]);
});

test('decisionsEndpointKind: the four-kind table and its null cases', () => {
  const headersFor = () => ({ 'x-portkey-provider': '@openrouter' });
  const cases = [
    [row({ provider_type: 'typesafe', provider_id: 'd', source: null, base_url: 'https://api.typesafe.ai' }), {}, 'typesafe_direct'],
    [row({ provider_type: 'openrouter', provider_id: 'd', source: null, base_url: 'https://openrouter.ai/api/v1' }), {}, 'openrouter_direct'],
    [row({ provider_type: 'openai-compatible-openrouter', provider_id: 'd', source: null, base_url: 'https://openrouter.ai/api/v1' }), {}, 'openrouter_direct'],
    [row({ provider_type: 'typesafe', provider_id: 'g' }), { providerHeadersFor: () => ({ 'x-portkey-provider': '@typesafe' }) }, 'portkey_typesafe'],
    [row({ provider_type: 'openrouter', provider_id: 'g' }), { providerHeadersFor: headersFor }, 'portkey_openrouter_alpha'],
    [row({ provider_type: 'fireworks-ai', provider_id: 'g' }), { providerHeadersFor: () => ({ 'x-portkey-provider': '@fireworks' }) }, null],
    [row({ provider_type: 'openrouter', provider_id: 'g' }), { providerHeadersFor: () => ({}) }, null],
    [row({ provider_type: 'openai-compatible-openrouter', provider_id: 'g' }), { providerHeadersFor: () => ({}) }, null],
    [row({ provider_type: 'typesafe', provider_id: 'g' }), { providerHeadersFor: () => ({ 'x-portkey-provider': '@a/b' }) }, null],
  ];
  for (const [fixture, opts, expected] of cases) {
    assert.equal(decisionsEndpointKind(fixture, opts), expected, `${fixture.provider_type}/${JSON.stringify(opts)}`);
  }
  assert.deepEqual(Object.keys(ENDPOINT_KINDS).sort(), ['openrouter_direct', 'portkey_openrouter_alpha', 'portkey_typesafe', 'typesafe_direct']);
  assert.deepEqual(DECISION_LOGICAL_MODELS.jev, { maker: 'typesafe', family: 'jev', aliasIdentity: 'typesafe/jev' });
  assert.equal(routeForKind('typesafe_direct'), 'direct');
  assert.equal(routeForKind('openrouter_direct'), 'direct');
  assert.equal(routeForKind('portkey_typesafe'), 'portkey');
  assert.equal(routeForKind('portkey_openrouter_alpha'), 'portkey');
});

test('buildIdentityRankInputs: null on a missing brain and on a throwing getDb', () => {
  assert.equal(buildIdentityRankInputs(null), null);
  assert.equal(buildIdentityRankInputs(undefined), null);
  assert.equal(buildIdentityRankInputs({ getDb() { throw new Error('no db'); } }), null);
});

test('buildIdentityRankInputs: builds the ranker inputs from a brain handle', () => {
  const projection = liveRows();
  const fakeDb = {
    prepare(sql) {
      return { all: () => (/model_identity_map/.test(sql) ? projection : [{ identity_id: 'typesafe/jev', registry_id: `${GW_B}:~typesafe/jev-latest` }]) };
    },
  };
  const built = buildIdentityRankInputs({
    getDb: () => fakeDb,
    getKv: () => '',
    setKv: () => {},
    getProviderRoutePolicy: (maker) => (maker === 'typesafe' ? 'direct' : 'auto'),
    listKeyedProviderIds: () => [GW_A],
  });

  assert.equal(built.identityRows.length, projection.length);
  assert.deepEqual(built.policyByMaker, { typesafe: 'direct' });
  assert.deepEqual(built.prefs, { 'typesafe/jev': `${GW_B}:~typesafe/jev-latest` });
  assert.equal(built.circuitFor(GW_A, '~typesafe/jev-latest'), null);
  assert.equal(built.hasCredentialFor(GW_A), true);
  assert.equal(built.hasCredentialFor(GW_B), false);
  assert.equal(typeof built.admissionFor, 'undefined'); // admission stays in mcp-server.js

  const withoutKeyed = buildIdentityRankInputs({ getDb: () => fakeDb, getKv: () => '', setKv: () => {}, getProviderRoutePolicy: () => 'auto' });
  assert.equal(typeof withoutKeyed.hasCredentialFor, 'undefined');

  // The built inputs feed the resolver directly (the call shape): the
  // stored preference above pins the 'b' row, which beats the stored
  // 'direct' policy.
  const result = resolveDecisionRoute({ model: 'jev', inputs: built, providerHeadersFor: gatewayHeaders });
  assert.equal(result.policy, 'direct');
  assert.equal(result.chosen.registry_id, `${GW_B}:~typesafe/jev-latest`);
});
