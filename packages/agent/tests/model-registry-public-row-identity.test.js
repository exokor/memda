'use strict';

// projectIdentityRoute/groupIdentityRoutes/
// boundIdentityProjectionPayload unit coverage. Pure functions, no DB -- lives
// in tests/ per H-6 tier placement.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  projectIdentityRoute,
  groupIdentityRoutes,
  boundIdentityProjectionPayload,
} = require('../lib/model-registry-public-row');

test('an empty-variant/revision/region/retry_after_ms row has NO such key in the projected route', () => {
  const route = projectIdentityRoute({
    registry_id: 'r1', provider_id: 'p1', provider_type: 'openai', model_id: 'm1',
    kind: 'model', status: 'grammar', confidence: 1, servable: ['openai-chat'], circuit: 'closed',
    variant: '', revision: '', region: '', retry_after_ms: null,
  });
  for (const key of ['variant', 'revision', 'region', 'retry_after_ms']) {
    assert.equal(Object.prototype.hasOwnProperty.call(route, key), false, `empty ${key} must be omitted, not sent as ''/null`);
  }
  // The required fields are always present.
  for (const key of ['registry_id', 'provider_id', 'provider_type', 'model_id', 'kind', 'status', 'confidence', 'servable', 'circuit']) {
    assert.equal(Object.prototype.hasOwnProperty.call(route, key), true, `required field ${key} must always be present`);
  }
});

test('a non-empty variant/revision/region/retry_after_ms row DOES carry that key', () => {
  const route = projectIdentityRoute({
    registry_id: 'r2', provider_id: 'p2', provider_type: 'modal', model_id: 'm2',
    kind: 'model', status: 'proposed', confidence: 0.6, servable: [], circuit: 'open',
    variant: 'fp8', revision: '20260101', region: 'us-east-1', retry_after_ms: 5000,
  });
  assert.equal(route.variant, 'fp8');
  assert.equal(route.revision, '20260101');
  assert.equal(route.region, 'us-east-1');
  assert.equal(route.retry_after_ms, 5000);
});

test('groupIdentityRoutes: groups by identity_id, counts reflect the grouped result', () => {
  const rows = [
    { identity_id: 'zai/glm-5.2', maker: 'zai', family: 'glm', version: '5.2', tier: '', display_name: 'GLM 5.2', registry_id: 'r1', provider_id: 'p1', provider_type: 'zai', model_id: 'glm-5.2', kind: 'model', status: 'grammar', confidence: 1, servable: ['openai-chat'], circuit: 'closed' },
    { identity_id: 'zai/glm-5.2', maker: 'zai', family: 'glm', version: '5.2', tier: '', display_name: 'GLM 5.2', registry_id: 'r2', provider_id: 'p2', provider_type: 'modal', model_id: 'glm-5-2-fp8', kind: 'model', status: 'proposed', confidence: 0.6, servable: [], circuit: 'closed', variant: 'fp8' },
    { identity_id: 'openai/gpt-5.6', maker: 'openai', family: 'gpt', version: '5.6', tier: '', display_name: 'GPT 5.6', registry_id: 'r3', provider_id: 'p3', provider_type: 'openai', model_id: 'gpt-5.6', kind: 'model', status: 'grammar', confidence: 1, servable: ['openai-chat', 'openai-responses'], circuit: 'closed' },
  ];
  const payload = groupIdentityRoutes(rows, {});
  assert.equal(payload.identities.length, 2);
  assert.equal(payload.counts.identities, 2);
  assert.equal(payload.counts.rows, 3);
  assert.equal(payload.counts.by_status.grammar, 2);
  assert.equal(payload.counts.by_status.proposed, 1);
  assert.equal(payload.catalog_status, 'ok');
});

// groupIdentityRoutes's `includeRoutes`
// decision -- true iff ANY of maker/family/identityId is present -- and the
// two resulting identity shapes (summary vs routes-bearing).
const GROUP_ROWS = [
  { identity_id: 'zai/glm-5.2', maker: 'zai', family: 'glm', version: '5.2', tier: '', display_name: 'GLM 5.2', registry_id: 'r1', provider_id: 'p1', provider_type: 'zai', model_id: 'glm-5.2', kind: 'model', status: 'grammar', confidence: 1, servable: ['openai-chat'], circuit: 'closed' },
  { identity_id: 'zai/glm-5.2', maker: 'zai', family: 'glm', version: '5.2', tier: '', display_name: 'GLM 5.2', registry_id: 'r2', provider_id: 'p2', provider_type: 'modal', model_id: 'glm-5-2-fp8', kind: 'model', status: 'proposed', confidence: 0.6, servable: [], circuit: 'open', variant: 'fp8' },
  { identity_id: 'openai/gpt-5.6', maker: 'openai', family: 'gpt', version: '5.6', tier: '', display_name: 'GPT 5.6', registry_id: 'r3', provider_id: 'p3', provider_type: 'openai', model_id: 'gpt-5.6', kind: 'model', status: 'grammar', confidence: 1, servable: ['openai-chat', 'openai-responses'], circuit: 'closed' },
];

test('no filter -> includeRoutes=false -- every identity is a SUMMARY (no routes[], has route_count/by_status/provider_types/circuit_summary)', () => {
  const payload = groupIdentityRoutes(GROUP_ROWS, {});
  assert.equal(payload.identities.length, 2);
  for (const identity of payload.identities) {
    assert.equal(Object.prototype.hasOwnProperty.call(identity, 'routes'), false);
    assert.equal(typeof identity.route_count, 'number');
    assert.ok(identity.by_status);
    assert.ok(Array.isArray(identity.provider_types));
    assert.ok(identity.circuit_summary);
  }
  const glm = payload.identities.find((entry) => entry.identity_id === 'zai/glm-5.2');
  assert.equal(glm.route_count, 2);
  assert.deepEqual(glm.by_status, { grammar: 1, proposed: 1, confirmed: 0, rejected: 0, disputed: 0 });
  assert.deepEqual(glm.provider_types.slice().sort(), ['modal', 'zai']);
  assert.deepEqual(glm.circuit_summary, { closed: 1, open: 1, throttled: 0 });
});

test('maker/family/identityId filter -> includeRoutes=true -- matching identities carry full routes[], not the summary fields', () => {
  for (const filter of [{ maker: 'zai' }, { family: 'glm' }, { identityId: 'zai/glm-5.2' }]) {
    const payload = groupIdentityRoutes(GROUP_ROWS, filter);
    assert.equal(payload.identities.length, 1, `filter ${JSON.stringify(filter)} must match exactly zai/glm-5.2`);
    const [identity] = payload.identities;
    assert.equal(identity.identity_id, 'zai/glm-5.2');
    assert.ok(Array.isArray(identity.routes), `filter ${JSON.stringify(filter)} must return routes[]`);
    assert.equal(identity.routes.length, 2);
    for (const key of ['route_count', 'by_status', 'provider_types', 'circuit_summary']) {
      assert.equal(Object.prototype.hasOwnProperty.call(identity, key), false, `routes-bearing identity must not carry summary field ${key}`);
    }
  }
});

test('boundIdentityProjectionPayload: a payload under maxBytes passes through unchanged', () => {
  const payload = { identities: [{ identity_id: 'a/b', routes: [] }], counts: { identities: 1, rows: 0, by_status: {} }, catalog_status: 'ok' };
  const bound = boundIdentityProjectionPayload(payload, 1024 * 1024);
  assert.deepEqual(bound, payload);
});

test('boundIdentityProjectionPayload: truncation recomputes counts to describe what actually came back', () => {
  const bigIdentities = [];
  for (let i = 0; i < 50; i += 1) {
    bigIdentities.push({
      identity_id: `maker/family-${i}`,
      maker: 'maker',
      family: 'family',
      version: String(i),
      tier: '',
      display_name: `Family ${i}`.padEnd(40, 'x'),
      routes: [
        { registry_id: `r${i}a`.padEnd(80, 'y'), provider_id: 'p', provider_type: 'openai', model_id: 'm', kind: 'model', status: 'grammar', confidence: 1, servable: ['openai-chat'], circuit: 'closed' },
        { registry_id: `r${i}b`.padEnd(80, 'y'), provider_id: 'p', provider_type: 'openai', model_id: 'm', kind: 'model', status: 'proposed', confidence: 0.5, servable: [], circuit: 'closed' },
      ],
    });
  }
  const payload = {
    generated_at: new Date().toISOString(),
    identities: bigIdentities,
    counts: { identities: 50, rows: 100, by_status: { grammar: 50, proposed: 50, confirmed: 0, rejected: 0, disputed: 0 } },
    catalog_status: 'ok',
  };
  const maxBytes = 2000; // small enough to force real truncation of the fixture above
  const bound = boundIdentityProjectionPayload(payload, maxBytes);

  assert.equal(bound.truncated, true);
  assert.ok(bound.identities.length < bigIdentities.length, 'must actually drop some identities under this tiny cap');
  assert.equal(bound.counts.identities, bound.identities.length, 'counts.identities must match what is actually returned, not the pre-truncation total');
  const actualRows = bound.identities.reduce((sum, entry) => sum + entry.routes.length, 0);
  assert.equal(bound.counts.rows, actualRows, 'counts.rows must match the actually-returned routes, not the pre-truncation total');
  assert.equal(bound.total_identities, 50);
  assert.equal(bound.catalog_status, 'partial');
  assert.ok(bound.catalog_warnings.some((w) => w.code === 'identity_truncated'));
  assert.ok(Buffer.byteLength(JSON.stringify(bound)) <= maxBytes);
});
