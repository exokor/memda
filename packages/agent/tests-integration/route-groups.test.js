'use strict';

// Route groups compiled to gateway-native routing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const {
  routeGroupFor,
  upsertRouteGroup,
  generateRouteGroups,
  compileRouteGroup,
  executeRouteGroup,
  attributionFromResponse,
  deleteRouteGroup,
  regenerateAllRouteGroups,
} = require('../llm/route-groups');
const { rebuildIdentityMap, confirm, reject } = require('../llm/model-identity');
const { renameGeneratedRouteGroupIdsToIdentity } = require('../brain/model-identity-migration');

async function withBrainDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-route-groups-'));
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  try {
    await fn();
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The gateway fixture: a Portkey gateway with two OpenAI integrations
// (openai-alpha, openai-beta), each serving gpt-5.6-sol.
function seedGatewayRow(id) {
  brain.upsertModelProvider({
    id,
    name: `Portkey Gateway (${id})`,
    type: 'portkey_gateway',
    baseUrl: 'https://data-plane.example.com/v1',
    apiKeyEncrypted: 'wk-key',
    enabled: 1,
  });
}

function seedIntegrationRow({ id, gatewayId, slug, type = 'openai', modelId = 'gpt-5.6-sol' }) {
  brain.upsertModelProvider({
    id,
    name: `${type} (${slug})`,
    type,
    baseUrl: 'https://data-plane.example.com/v1',
    apiKeyEncrypted: 'wk-key',
    customHeaders: JSON.stringify({ 'x-portkey-provider': `@${slug}` }),
    enabled: 1,
  });
  brain.setKv(`portkey_integration:${id}`, JSON.stringify({ gateway_id: gatewayId, slug, created_at: '2026-01-01T00:00:00.000Z' }));
  brain.upsertModelRegistryEntry({
    id: `${id}:${modelId}`,
    providerId: id,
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

const GATEWAY_ID = 'portkey-gateway-example';
const ROW_A = 'portkey-int-openai-alpha';
const ROW_B = 'portkey-int-openai-beta';

function seedFixture() {
  seedGatewayRow(GATEWAY_ID);
  seedIntegrationRow({ id: ROW_A, gatewayId: GATEWAY_ID, slug: 'openai-alpha' });
  seedIntegrationRow({ id: ROW_B, gatewayId: GATEWAY_ID, slug: 'openai-beta' });
}

test('generateRouteGroups creates one generated group with two targets, is idempotent, and never touches a user group', async () => {
  await withBrainDb(async () => {
    seedFixture();

    const first = generateRouteGroups(brain, { gatewayId: GATEWAY_ID });
    assert.equal(first.created, 1);
    // A live, unchanged pair never triggers a delete.
    assert.equal(first.deleted, 0);

    const group = routeGroupFor(brain, { vendorType: 'openai', modelId: 'gpt-5.6-sol' });
    assert.ok(group);
    assert.equal(group.source, 'generated');
    assert.equal(group.targets.length, 2);
    const rowIds = group.targets.map((t) => t.provider_row_id);
    assert.deepEqual(rowIds, [ROW_A, ROW_B]); // localeCompare: '...-alpha' sorts before '...-beta'

    // Second run is a no-op.
    const second = generateRouteGroups(brain, { gatewayId: GATEWAY_ID });
    assert.equal(second.created, 0);
    assert.equal(second.updated, 0);
    // Idempotent re-runs report deleted 0, not just created/updated 0.
    assert.equal(second.deleted, 0);

    // A user-edited group is left untouched by a later generate pass.
    upsertRouteGroup(brain, {
      vendorType: 'openai',
      modelId: 'gpt-5.6-sol',
      strategy: { mode: 'loadbalance' },
      targets: [{ provider_row_id: ROW_A, weight: 3 }, { provider_row_id: ROW_B, weight: 1 }],
    }, { source: 'user' });

    const third = generateRouteGroups(brain, { gatewayId: GATEWAY_ID });
    assert.equal(third.skipped, 1);
    assert.equal(third.deleted, 0);
    const userGroup = routeGroupFor(brain, { vendorType: 'openai', modelId: 'gpt-5.6-sol' });
    assert.equal(userGroup.source, 'user');
    assert.equal(userGroup.strategy.mode, 'loadbalance');
  });
});

// Once a generated group's pair drops below 2 live members, the
// NEXT generateRouteGroups pass deletes the now-stale generated group — it
// never lingers pointing at a provider pair that no longer exists. A
// user-sourced group for an UNRELATED pair (which would also fail the
// liveKeys check, since it has only one target) proves the 'never delete
// source===user' rule holds independently of liveness.
test('generateRouteGroups deletes its own stale generated group once the pair drops below 2 live members; a user group survives', async () => {
  await withBrainDb(async () => {
    seedFixture();
    const first = generateRouteGroups(brain, { gatewayId: GATEWAY_ID });
    assert.equal(first.created, 1);

    // An unrelated user-sourced group (single target, never qualifies for
    // generation on its own) must survive regardless of liveness.
    brain.upsertModelProvider({
      id: 'anthropic-direct-a',
      name: 'Anthropic direct A',
      type: 'anthropic',
      apiKeyEncrypted: 'unit-key-anthropic',
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'anthropic-direct-a:claude-x',
      providerId: 'anthropic-direct-a',
      modelId: 'claude-x',
      displayName: 'claude-x',
      capabilities: ['chat'],
      enabled: true,
      source: 'manual',
    });
    upsertRouteGroup(brain, {
      vendorType: 'anthropic',
      modelId: 'claude-x',
      strategy: { mode: 'single' },
      targets: [{ provider_row_id: 'anthropic-direct-a' }],
    }, { source: 'user' });

    // Disable ROW_B's model: the openai/gpt-5.6-sol pair drops to 1 live member.
    brain.upsertModelRegistryEntry({
      id: `${ROW_B}:gpt-5.6-sol`,
      providerId: ROW_B,
      modelId: 'gpt-5.6-sol',
      displayName: 'gpt-5.6-sol',
      capabilities: ['chat'],
      enabled: false,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live',
      lastSeenAt: '2026-01-01T00:00:00.000Z',
    });

    const second = generateRouteGroups(brain, { gatewayId: GATEWAY_ID });
    assert.equal(second.deleted, 1);
    assert.equal(routeGroupFor(brain, { vendorType: 'openai', modelId: 'gpt-5.6-sol' }), null);

    const userGroup = routeGroupFor(brain, { vendorType: 'anthropic', modelId: 'claude-x' });
    assert.ok(userGroup);
    assert.equal(userGroup.source, 'user');
  });
});

// A generated group scoped to a DIFFERENT gatewayId is never
// touched by this gateway's generate pass, even though its pair key is not
// in this run's liveKeys — deletion requires EVERY target to be owned by the
// gateway currently being generated.
test('generateRouteGroups never deletes a generated group whose targets belong to a different gatewayId', async () => {
  await withBrainDb(async () => {
    seedFixture();
    const first = generateRouteGroups(brain, { gatewayId: GATEWAY_ID });
    assert.equal(first.created, 1);

    const GATEWAY_ID_2 = 'portkey-gateway-secondary';
    const ROW_C = 'portkey-int-secondary-openai-a';
    const ROW_D = 'portkey-int-secondary-openai-b';
    seedGatewayRow(GATEWAY_ID_2);
    seedIntegrationRow({ id: ROW_C, gatewayId: GATEWAY_ID_2, slug: 'secondary-a', modelId: 'gpt-5.6-other' });
    seedIntegrationRow({ id: ROW_D, gatewayId: GATEWAY_ID_2, slug: 'secondary-b', modelId: 'gpt-5.6-other' });

    const secondaryFirst = generateRouteGroups(brain, { gatewayId: GATEWAY_ID_2 });
    assert.equal(secondaryFirst.created, 1);
    const secondaryGroup = routeGroupFor(brain, { vendorType: 'openai', modelId: 'gpt-5.6-other' });
    assert.ok(secondaryGroup);
    assert.equal(secondaryGroup.source, 'generated');

    // Re-running GATEWAY_ID's own generate pass (its own pair still fully
    // live) must not delete the secondary gateway's generated group, even
    // though this run's liveKeys never mentions the 'gpt-5.6-other' pair.
    const rerun = generateRouteGroups(brain, { gatewayId: GATEWAY_ID });
    assert.equal(rerun.deleted, 0);
    const stillThere = routeGroupFor(brain, { vendorType: 'openai', modelId: 'gpt-5.6-other' });
    assert.ok(stillThere);
    assert.equal(stillThere.source, 'generated');
  });
});

test('compileRouteGroup (portkey) yields the loadbalance and fallback shapes byte-for-byte; strategy is always present; no x-portkey-provider', async () => {
  await withBrainDb(async () => {
    seedFixture();
    const rows = {
      [ROW_A]: brain.getModelProviderWithKey(ROW_A),
      [ROW_B]: brain.getModelProviderWithKey(ROW_B),
    };

    const loadbalanceGroup = {
      vendorType: 'openai',
      modelId: 'gpt-5.6-sol',
      strategy: { mode: 'loadbalance' },
      targets: [
        { provider_row_id: ROW_A, weight: 1 },
        { provider_row_id: ROW_B, weight: 1 },
      ],
    };
    const compiledLb = compileRouteGroup(loadbalanceGroup, { gatewayKind: 'portkey', rows });
    assert.equal(
      compiledLb.header['x-portkey-config'],
      '{"strategy":{"mode":"loadbalance"},"targets":[{"provider":"@openai-alpha","weight":1,"override_params":{"model":"gpt-5.6-sol"}},{"provider":"@openai-beta","weight":1,"override_params":{"model":"gpt-5.6-sol"}}]}',
    );
    assert.ok(!('x-portkey-provider' in compiledLb.header));

    const anthropicRowId = 'portkey-int-prod-anthropic';
    brain.upsertModelProvider({
      id: anthropicRowId,
      name: 'anthropic (anthropic)',
      type: 'anthropic',
      baseUrl: 'https://data-plane.example.com/v1',
      apiKeyEncrypted: 'wk-key',
      customHeaders: JSON.stringify({ 'x-portkey-provider': '@anthropic' }),
      enabled: 1,
    });
    const fallbackGroup = {
      vendorType: 'anthropic',
      modelId: 'gpt-5.6-sol',
      strategy: { mode: 'fallback' },
      targets: [
        { provider_row_id: anthropicRowId, model_id: 'claude-does-not-exist' },
        { provider_row_id: ROW_A, model_id: 'gpt-5.6-sol' },
      ],
    };
    const rowsWithAnthropic = { ...rows, [anthropicRowId]: brain.getModelProviderWithKey(anthropicRowId) };
    const compiledFb = compileRouteGroup(fallbackGroup, { gatewayKind: 'portkey', rows: rowsWithAnthropic });
    assert.equal(
      compiledFb.header['x-portkey-config'],
      '{"strategy":{"mode":"fallback"},"targets":[{"provider":"@anthropic","override_params":{"model":"claude-does-not-exist"}},{"provider":"@openai-alpha","override_params":{"model":"gpt-5.6-sol"}}]}',
    );

    const singleGroup = { vendorType: 'openai', modelId: 'gpt-5.6-sol', strategy: { mode: 'fallback' }, targets: [{ provider_row_id: ROW_A }] };
    const compiledSingle = compileRouteGroup(singleGroup, { gatewayKind: 'portkey', rows });
    assert.equal(JSON.parse(compiledSingle.header['x-portkey-config']).strategy.mode, 'single');
  });
});

test('save-time validation rejects an undiscovered slug and a model not live on that row', async () => {
  await withBrainDb(async () => {
    seedFixture();

    assert.throws(() => {
      upsertRouteGroup(brain, {
        vendorType: 'openai',
        modelId: 'gpt-5.6-sol',
        strategy: { mode: 'fallback' },
        targets: [{ provider_row_id: 'does-not-exist' }, { provider_row_id: ROW_A }],
      }, { source: 'user' });
    }, (err) => err.code === 'route_group_invalid');

    assert.throws(() => {
      upsertRouteGroup(brain, {
        vendorType: 'openai',
        modelId: 'model-not-live-anywhere',
        strategy: { mode: 'fallback' },
        targets: [{ provider_row_id: ROW_A }, { provider_row_id: ROW_B }],
      }, { source: 'user' });
    }, (err) => err.code === 'route_group_invalid');
  });
});

test('executeRouteGroup loadbalance draws land within 5% of 75/25 over 1000 runs; fallback tries both targets on a failing first target', async () => {
  await withBrainDb(async () => {
    const group = {
      vendorType: 'openai',
      modelId: 'gpt-5.6-sol',
      strategy: { mode: 'loadbalance' },
      targets: [{ provider_row_id: 'a', weight: 3 }, { provider_row_id: 'b', weight: 1 }],
    };
    let seed = 1;
    const seededRandom = () => {
      // Deterministic LCG so the test is reproducible.
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    let aCount = 0;
    let bCount = 0;
    for (let i = 0; i < 1000; i += 1) {
      const result = await executeRouteGroup(group, async (providerRowId) => ({ providerRowId }), { random: seededRandom });
      if (result.servedProviderId === 'a') aCount += 1;
      else bCount += 1;
    }
    assert.ok(Math.abs(aCount - 750) <= 50, `expected ~750 draws of a, got ${aCount}`);
    assert.ok(Math.abs(bCount - 250) <= 50, `expected ~250 draws of b, got ${bCount}`);

    const fallbackGroup = {
      vendorType: 'openai',
      modelId: 'gpt-5.6-sol',
      strategy: { mode: 'fallback' },
      targets: [{ provider_row_id: 'first' }, { provider_row_id: 'second' }],
    };
    const result = await executeRouteGroup(fallbackGroup, async (providerRowId) => {
      if (providerRowId === 'first') throw new Error('first target failed');
      return { ok: true, providerRowId };
    });
    assert.equal(result.servedProviderId, 'second');
    assert.equal(result.servedTargetIndex, 1);
    assert.deepEqual(result.attempts, [
      { providerId: 'first', status: 'error' },
      { providerId: 'second', status: 'ok' },
    ]);
  });
});

test('attributionFromResponse maps x-portkey-last-used-option-index to the matching provider row id', async () => {
  await withBrainDb(async () => {
    seedFixture();
    const group = routeGroupFor(brain, { vendorType: 'openai', modelId: 'gpt-5.6-sol' }) || {
      targets: [{ provider_row_id: ROW_B }, { provider_row_id: ROW_A }],
    };
    const response = { headers: { 'x-portkey-last-used-option-index': 'config.targets[1]' } };
    const attribution = attributionFromResponse('portkey', response, group);
    assert.equal(attribution.servedTargetIndex, 1);
    assert.equal(attribution.servedProviderId, group.targets[1].provider_row_id);

    const bareConfigResponse = { headers: { 'x-portkey-last-used-option-index': 'config' } };
    const bareAttribution = attributionFromResponse('portkey', bareConfigResponse, group);
    assert.equal(bareAttribution.servedTargetIndex, 0);
    assert.equal(bareAttribution.servedProviderId, group.targets[0].provider_row_id);

    const unknownResponse = { headers: {} };
    const unknownAttribution = attributionFromResponse('portkey', unknownResponse, group);
    assert.deepEqual(unknownAttribution, { servedTargetIndex: null, servedProviderId: null });
  });
});

// The real, non-tautological coverage (the actual production seam —
// api-read-operations.js's modelRegistryResolution skipping
// brain.sortModelProvidersByRoutePolicy — driven through resolveModelSelection)
// lives in packages/agent/tests-integration/chat-model-routing.test.js. This file
// stays scoped to the route-groups.js module itself.

// Review fix (OpenRouter unverified): attributionFromResponse for an
// OpenRouter target uses ONLY the slug validateRouteGroup recorded at save
// time (the row's own id — OpenRouter has no separate discovered-slug
// concept), never a guessed row.name/provider_name field.
//
// compileRouteGroup no longer returns a `body` for
// OpenRouter. Nothing in this repo reads an `extraBody` on a route, so a
// compiled body was silently dropped and — because it was non-empty — also
// suppressed the client-side executor, sending an ordinary single-target
// request while the UI claimed a fallback chain. OpenRouter therefore
// compiles to `{ executor: true }` and chat.js sets no extraBody.
test('OpenRouter: compileRouteGroup returns the client-side executor (no unread body), and attributionFromResponse matches the saved slug back', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({
      id: 'openrouter-main',
      name: 'OpenRouter (should never be read for identity)',
      type: 'openrouter',
      apiKeyEncrypted: 'unit-openrouter-key',
      enabled: 1,
    });
    brain.upsertModelProvider({
      id: 'openrouter-secondary',
      name: 'OpenRouter secondary (should never be read for identity)',
      type: 'openrouter',
      apiKeyEncrypted: 'unit-openrouter-key-2',
      enabled: 1,
    });
    brain.upsertModelRegistryEntry({
      id: 'openrouter-main:gpt-5.6-sol', providerId: 'openrouter-main', modelId: 'gpt-5.6-sol',
      displayName: 'gpt-5.6-sol', capabilities: ['chat'], enabled: true, source: 'manual',
    });
    brain.upsertModelRegistryEntry({
      id: 'openrouter-secondary:gpt-5.6-sol', providerId: 'openrouter-secondary', modelId: 'gpt-5.6-sol',
      displayName: 'gpt-5.6-sol', capabilities: ['chat'], enabled: true, source: 'manual',
    });

    const group = upsertRouteGroup(brain, {
      vendorType: 'openai',
      modelId: 'gpt-5.6-sol',
      strategy: { mode: 'fallback' },
      targets: [{ provider_row_id: 'openrouter-main' }, { provider_row_id: 'openrouter-secondary' }],
    }, { source: 'user' });
    assert.equal(group.targets[0].slug, 'openrouter-main');
    assert.equal(group.targets[1].slug, 'openrouter-secondary');

    const rows = {
      'openrouter-main': brain.getModelProviderWithKey('openrouter-main'),
      'openrouter-secondary': brain.getModelProviderWithKey('openrouter-secondary'),
    };
    const compiled = compileRouteGroup(group, { gatewayKind: 'openrouter', rows });
    assert.deepEqual(compiled, { executor: true });

    const response = { provider: 'openrouter-main' };
    const attribution = attributionFromResponse('openrouter', response, group, rows);
    assert.equal(attribution.servedTargetIndex, 0);
    assert.equal(attribution.servedProviderId, 'openrouter-main');
  });
});

// A saved group must never silently mix
// direct rows of DIFFERENT vendors — gatewayKeyForRow now scopes the
// 'direct' key by vendor type (`direct:<type>`), not one shared 'direct'
// key for every vendor. Two direct rows of the SAME vendor still group
// (that's the client-side-executor case); cross-vendor direct rows
// are rejected at save.
test('validateRouteGroup: two direct rows of the same vendor group; two direct rows of different vendors are rejected', async () => {
  await withBrainDb(async () => {
    brain.upsertModelProvider({ id: 'openai-direct-a', name: 'OpenAI direct A', type: 'openai', apiKeyEncrypted: 'unit-key-a', enabled: 1 });
    brain.upsertModelProvider({ id: 'openai-direct-b', name: 'OpenAI direct B', type: 'openai', apiKeyEncrypted: 'unit-key-b', enabled: 1 });
    brain.upsertModelProvider({ id: 'anthropic-direct-a', name: 'Anthropic direct A', type: 'anthropic', apiKeyEncrypted: 'unit-key-c', enabled: 1 });
    for (const [id] of [['openai-direct-a'], ['openai-direct-b'], ['anthropic-direct-a']]) {
      brain.upsertModelRegistryEntry({
        id: `${id}:gpt-5.6-sol`, providerId: id, modelId: 'gpt-5.6-sol', displayName: 'gpt-5.6-sol',
        capabilities: ['chat'], enabled: true, source: 'manual',
      });
    }

    // Same vendor (both 'openai') -> accepted.
    const sameVendorGroup = upsertRouteGroup(brain, {
      vendorType: 'openai',
      modelId: 'gpt-5.6-sol',
      strategy: { mode: 'fallback' },
      targets: [{ provider_row_id: 'openai-direct-a' }, { provider_row_id: 'openai-direct-b' }],
    }, { source: 'user' });
    assert.equal(sameVendorGroup.targets.length, 2);

    // Cross-vendor (openai + anthropic), both direct -> rejected.
    assert.throws(() => {
      upsertRouteGroup(brain, {
        vendorType: 'openai',
        modelId: 'gpt-5.6-sol',
        strategy: { mode: 'fallback' },
        targets: [{ provider_row_id: 'openai-direct-a' }, { provider_row_id: 'anthropic-direct-a' }],
      }, { source: 'user' });
    }, (err) => err.code === 'route_group_invalid' && err.detail === 'all targets must belong to the same gateway');
  });
});

// Identity: generateRouteGroups pairs by
// ${gatewayId}|${identity_id}|${variant}, not by raw spelling. These tests
// cover the generated-group cases and the controller's rulings.

const GATEWAY_ID_IDENTITY = 'portkey-gateway-identity';

test('two rows spelling GLM 5 differently within one gateway form ONE identity-keyed group; targets keep their own raw ids; routeGroupFor finds it by EITHER spelling via members', async () => {
  await withBrainDb(async () => {
    seedGatewayRow(GATEWAY_ID_IDENTITY);
    const ROW_BEDROCK = 'portkey-int-identity-bedrock-glm5';
    const ROW_FIREWORKS = 'portkey-int-identity-fireworks-glm5';
    seedIntegrationRow({ id: ROW_BEDROCK, gatewayId: GATEWAY_ID_IDENTITY, slug: 'bedrock-glm5', type: 'bedrock', modelId: 'zai.glm-5' });
    seedIntegrationRow({ id: ROW_FIREWORKS, gatewayId: GATEWAY_ID_IDENTITY, slug: 'fireworks-glm5', type: 'fireworks-ai', modelId: 'accounts/fireworks/models/glm-5' });

    // The rebuild itself regenerates the generated groups, so the
    // group exists before this explicit pass, which then finds nothing to do.
    rebuildIdentityMap(brain);

    const result = generateRouteGroups(brain, { gatewayId: GATEWAY_ID_IDENTITY });
    assert.deepEqual([result.created, result.updated, result.groups.length], [0, 0, 1]);

    // The ONLY runtime reader (lib/api-read-operations.js via
    // brain.routeGroupFor) always calls with a REAL (provider type, raw
    // model_id) pair -- never the gateway id or the identity id. Both
    // spellings this group covers must resolve to the SAME group via
    // model_route_group_members.
    const viaBedrock = routeGroupFor(brain, { vendorType: 'bedrock', modelId: 'zai.glm-5' });
    const viaFireworks = routeGroupFor(brain, { vendorType: 'fireworks-ai', modelId: 'accounts/fireworks/models/glm-5' });
    assert.ok(viaBedrock, 'expected the identity-keyed group to resolve by the bedrock spelling');
    assert.ok(viaFireworks, 'expected the identity-keyed group to resolve by the fireworks spelling');
    assert.equal(viaBedrock.id, `rg:${GATEWAY_ID_IDENTITY}:zai/glm-5`);
    assert.equal(viaFireworks.id, viaBedrock.id);
    assert.equal(viaBedrock.targets.length, 2);
    const byRow = new Map(viaBedrock.targets.map((t) => [t.provider_row_id, t.model_id]));
    // Each target's wire model is ITS OWN raw id, never the identity id
    // and never the sibling's spelling.
    assert.equal(byRow.get(ROW_BEDROCK), 'zai.glm-5');
    assert.equal(byRow.get(ROW_FIREWORKS), 'accounts/fireworks/models/glm-5');

    // The group's own (vendor_type, model_id) COLUMNS hold a real wire pair
    // too (its first, slug-sorted target) -- never the gateway/identity id,
    // per the earlier fix (no gateway_id column on the enrolled table).
    const db = brain.getDb();
    const rawRow = db.prepare('SELECT vendor_type, model_id FROM model_route_groups WHERE id = ?').get(viaBedrock.id);
    assert.ok(
      (rawRow.vendor_type === 'bedrock' && rawRow.model_id === 'zai.glm-5')
      || (rawRow.vendor_type === 'fireworks-ai' && rawRow.model_id === 'accounts/fireworks/models/glm-5'),
      `expected a real wire pair persisted on the group row, got ${rawRow.vendor_type}/${rawRow.model_id}`,
    );

    const entry = result.groups.find((g) => g.id === viaBedrock.id);
    assert.ok(entry);
    assert.equal(entry.identityKeyed, true);
  });
});

// Fix: upsertRouteGroup's ON CONFLICT is keyed on
// (vendor_type, model_id), not id. A user-authored group can own that exact
// pair under a DIFFERENT id than the `rg:<gateway>:<identity>` id an
// identity-keyed generated bucket would use (the persisted pair is always
// the bucket's first target's REAL wire pair, as above) -- the
// id-only "is this a user row" guard in generateRouteGroups' pre-existing
// code missed this collision entirely and let the generated upsert
// silently convert the user's row to source='generated', overwriting its
// id/strategy/targets.
test('a user group owning the SAME (vendor_type, model_id) pair under a DIFFERENT id blocks the identity-keyed generated group and is never overwritten', async () => {
  await withBrainDb(async () => {
    seedGatewayRow(GATEWAY_ID_IDENTITY);
    const ROW_BEDROCK = 'portkey-int-identity-i8-bedrock-glm5';
    const ROW_FIREWORKS = 'portkey-int-identity-i8-fireworks-glm5';
    seedIntegrationRow({ id: ROW_BEDROCK, gatewayId: GATEWAY_ID_IDENTITY, slug: 'i8-bedrock-glm5', type: 'bedrock', modelId: 'zai.glm-5' });
    seedIntegrationRow({ id: ROW_FIREWORKS, gatewayId: GATEWAY_ID_IDENTITY, slug: 'i8-fireworks-glm5', type: 'fireworks-ai', modelId: 'accounts/fireworks/models/glm-5' });
    rebuildIdentityMap(brain);

    // ROW_BEDROCK sorts first (slug order), so an identity-keyed bucket's
    // persisted pair would be exactly (bedrock, zai.glm-5) -- pre-seed a
    // user group at that pair under an id the generator would never pick.
    const userId = 'user-picked-glm5-bedrock-group';
    upsertRouteGroup(brain, {
      id: userId,
      vendorType: 'bedrock',
      modelId: 'zai.glm-5',
      strategy: { mode: 'fallback' },
      targets: [{ provider_row_id: ROW_BEDROCK }],
    }, { source: 'user' });

    const result = generateRouteGroups(brain, { gatewayId: GATEWAY_ID_IDENTITY });
    assert.equal(result.created, 0, 'the identity-keyed group must never be created over a user-owned pair');
    assert.ok(result.skipped >= 1);

    const db = brain.getDb();
    const userRowAfter = db.prepare('SELECT * FROM model_route_groups WHERE id = ?').get(userId);
    assert.ok(userRowAfter, 'the user row must still exist under its own id');
    assert.equal(userRowAfter.source, 'user');
    assert.equal(userRowAfter.vendor_type, 'bedrock');
    assert.equal(userRowAfter.model_id, 'zai.glm-5');
    assert.deepEqual(JSON.parse(userRowAfter.targets_json), [{ provider_row_id: ROW_BEDROCK, slug: 'i8-bedrock-glm5' }]);

    // routeGroupFor by the pair must resolve to the user's group, never a
    // generated `rg:...` row that silently took over its columns.
    const viaPair = routeGroupFor(brain, { vendorType: 'bedrock', modelId: 'zai.glm-5' });
    assert.ok(viaPair);
    assert.equal(viaPair.id, userId);
    assert.equal(viaPair.source, 'user');
  });
});

test('a disputed or rejected map row never joins a generated group', async () => {
  await withBrainDb(async () => {
    seedGatewayRow(GATEWAY_ID_IDENTITY);
    const ROW_A = 'portkey-int-identity-disputed-a';
    const ROW_B = 'portkey-int-identity-disputed-b';
    const ROW_REJECTED = 'portkey-int-identity-disputed-rejected';
    seedIntegrationRow({ id: ROW_A, gatewayId: GATEWAY_ID_IDENTITY, slug: 'disputed-a', type: 'bedrock', modelId: 'zai.glm-6' });
    seedIntegrationRow({ id: ROW_B, gatewayId: GATEWAY_ID_IDENTITY, slug: 'disputed-b', type: 'fireworks-ai', modelId: 'accounts/fireworks/models/glm-6' });
    seedIntegrationRow({ id: ROW_REJECTED, gatewayId: GATEWAY_ID_IDENTITY, slug: 'disputed-c', type: 'zai', modelId: 'glm-6' });

    rebuildIdentityMap(brain);

    const db = brain.getDb();
    db.prepare("UPDATE model_identity_map SET status = 'disputed' WHERE registry_id = ?").run(`${ROW_B}:accounts/fireworks/models/glm-6`);
    db.prepare("UPDATE model_identity_map SET status = 'rejected' WHERE registry_id = ?").run(`${ROW_REJECTED}:glm-6`);

    const result = generateRouteGroups(brain, { gatewayId: GATEWAY_ID_IDENTITY });
    // Only ROW_A is left joinable (grammar status) -- fewer than 2 members,
    // so no group is created at all.
    assert.equal(result.created, 0);
    assert.equal(routeGroupFor(brain, { vendorType: 'bedrock', modelId: 'zai.glm-6' }), null);
  });
});

test('routeGroupFor: legacy exact (vendor_type, model_id) lookup still works for a user-created group, unaffected by member lookup', async () => {
  await withBrainDb(async () => {
    seedGatewayRow(GATEWAY_ID_IDENTITY);
    const ROW_A = 'portkey-int-identity-legacy-a';
    const ROW_B = 'portkey-int-identity-legacy-b';
    seedIntegrationRow({ id: ROW_A, gatewayId: GATEWAY_ID_IDENTITY, slug: 'legacy-a', type: 'openai', modelId: 'gpt-5.6-legacy' });
    seedIntegrationRow({ id: ROW_B, gatewayId: GATEWAY_ID_IDENTITY, slug: 'legacy-b', type: 'openai', modelId: 'gpt-5.6-legacy' });

    upsertRouteGroup(brain, {
      vendorType: 'openai',
      modelId: 'gpt-5.6-legacy',
      strategy: { mode: 'fallback' },
      targets: [{ provider_row_id: ROW_A }, { provider_row_id: ROW_B }],
    }, { source: 'user' });

    const group = routeGroupFor(brain, { vendorType: 'openai', modelId: 'gpt-5.6-legacy' });
    assert.ok(group);
    assert.equal(group.source, 'user');
    assert.equal(group.id, 'rg:openai:gpt-5.6-legacy');
  });
});

test('deleteRouteGroup removes its model_route_group_members rows too', async () => {
  await withBrainDb(async () => {
    seedGatewayRow(GATEWAY_ID_IDENTITY);
    const ROW_BEDROCK = 'portkey-int-identity-delete-bedrock';
    const ROW_FIREWORKS = 'portkey-int-identity-delete-fireworks';
    seedIntegrationRow({ id: ROW_BEDROCK, gatewayId: GATEWAY_ID_IDENTITY, slug: 'delete-bedrock', type: 'bedrock', modelId: 'zai.glm-7' });
    seedIntegrationRow({ id: ROW_FIREWORKS, gatewayId: GATEWAY_ID_IDENTITY, slug: 'delete-fireworks', type: 'fireworks-ai', modelId: 'accounts/fireworks/models/glm-7' });

    rebuildIdentityMap(brain); // regenerates the groups
    const result = generateRouteGroups(brain, { gatewayId: GATEWAY_ID_IDENTITY });
    assert.equal(result.groups.length, 1);
    const groupId = result.groups[0].id;

    const db = brain.getDb();
    const beforeCount = db.prepare('SELECT COUNT(*) AS c FROM model_route_group_members WHERE group_id = ?').get(groupId).c;
    assert.equal(beforeCount, 2);

    assert.equal(deleteRouteGroup(brain, groupId), true);

    const afterCount = db.prepare('SELECT COUNT(*) AS c FROM model_route_group_members WHERE group_id = ?').get(groupId).c;
    assert.equal(afterCount, 0);
    assert.equal(routeGroupFor(brain, { vendorType: 'bedrock', modelId: 'zai.glm-7' }), null);
  });
});

test('a registry row with no identity-map row yet falls back to the old key and is marked identityKeyed:false', async () => {
  await withBrainDb(async () => {
    seedGatewayRow(GATEWAY_ID_IDENTITY);
    const ROW_A = 'portkey-int-identity-nomap-a';
    const ROW_B = 'portkey-int-identity-nomap-b';
    seedIntegrationRow({ id: ROW_A, gatewayId: GATEWAY_ID_IDENTITY, slug: 'nomap-a', type: 'openai', modelId: 'gpt-5.6-nomap' });
    seedIntegrationRow({ id: ROW_B, gatewayId: GATEWAY_ID_IDENTITY, slug: 'nomap-b', type: 'openai', modelId: 'gpt-5.6-nomap' });

    // Deliberately never call rebuildIdentityMap -- no model_identity_map
    // row exists for either registry id yet.
    const result = generateRouteGroups(brain, { gatewayId: GATEWAY_ID_IDENTITY });
    assert.equal(result.created, 1);

    const group = routeGroupFor(brain, { vendorType: 'openai', modelId: 'gpt-5.6-nomap' });
    assert.ok(group, 'expected the OLD-style (type, raw model_id) key to still be used');
    assert.equal(group.id, 'rg:openai:gpt-5.6-nomap');

    const entry = result.groups.find((g) => g.id === group.id);
    assert.ok(entry);
    assert.equal(entry.identityKeyed, false);
  });
});

test('rows with a variant (fp8) never join a variant-free group of the same identity', async () => {
  await withBrainDb(async () => {
    seedGatewayRow(GATEWAY_ID_IDENTITY);
    const ROW_PLAIN_A = 'portkey-int-identity-variant-plain-a';
    const ROW_PLAIN_B = 'portkey-int-identity-variant-plain-b';
    const ROW_FP8_A = 'portkey-int-identity-variant-fp8-a';
    const ROW_FP8_B = 'portkey-int-identity-variant-fp8-b';
    seedIntegrationRow({ id: ROW_PLAIN_A, gatewayId: GATEWAY_ID_IDENTITY, slug: 'variant-plain-a', type: 'zai', modelId: 'glm-5.2' });
    seedIntegrationRow({ id: ROW_PLAIN_B, gatewayId: GATEWAY_ID_IDENTITY, slug: 'variant-plain-b', type: 'zai', modelId: 'glm-5.2' });
    seedIntegrationRow({ id: ROW_FP8_A, gatewayId: GATEWAY_ID_IDENTITY, slug: 'variant-fp8-a', type: 'zai', modelId: 'glm-5.2-fp8' });
    seedIntegrationRow({ id: ROW_FP8_B, gatewayId: GATEWAY_ID_IDENTITY, slug: 'variant-fp8-b', type: 'zai', modelId: 'glm-5.2-fp8' });

    rebuildIdentityMap(brain);

    const db = brain.getDb();
    const plainRow = db.prepare('SELECT identity_id, variant FROM model_identity_map WHERE registry_id = ?').get(`${ROW_PLAIN_A}:glm-5.2`);
    const fp8Row = db.prepare('SELECT identity_id, variant FROM model_identity_map WHERE registry_id = ?').get(`${ROW_FP8_A}:glm-5.2-fp8`);
    assert.equal(plainRow.identity_id, fp8Row.identity_id, 'both spellings must resolve to the same identity for this test to prove the variant split, not an identity split');
    assert.equal(plainRow.variant, '');
    assert.equal(fp8Row.variant, 'fp8');

    const result = generateRouteGroups(brain, { gatewayId: GATEWAY_ID_IDENTITY }); // the rebuild already made both
    assert.equal(result.groups.length, 2);

    // routeGroupFor is called with a REAL wire pair (never the
    // gateway id or identity id).
    const plainGroup = routeGroupFor(brain, { vendorType: 'zai', modelId: 'glm-5.2' });
    const fp8Group = routeGroupFor(brain, { vendorType: 'zai', modelId: 'glm-5.2-fp8' });
    assert.ok(plainGroup);
    assert.ok(fp8Group);
    assert.notEqual(plainGroup.id, fp8Group.id);
    assert.equal(plainGroup.targets.length, 2);
    assert.equal(fp8Group.targets.length, 2);
    const plainRowIds = new Set(plainGroup.targets.map((t) => t.provider_row_id));
    const fp8RowIds = new Set(fp8Group.targets.map((t) => t.provider_row_id));
    assert.ok(plainRowIds.has(ROW_PLAIN_A) && plainRowIds.has(ROW_PLAIN_B));
    assert.ok(fp8RowIds.has(ROW_FP8_A) && fp8RowIds.has(ROW_FP8_B));
    // Never mixed.
    assert.ok(![...plainRowIds].some((id) => fp8RowIds.has(id)));
  });
});

// Identity: migration 74's body,
// renameGeneratedRouteGroupIdsToIdentity (packages/agent/brain/model-identity-migration.js).
// Proves: a legacy GENERATED route group (or pair of groups that now
// resolve to the SAME gateway+identity+variant) is rewritten to the
// identity-keyed id `rg:<gateway>:<identity_id>[:<variant>]`; a source='user'
// group is never touched; a group whose targets don't all agree on one
// joinable identity is left exactly as it was; re-running the migration body
// on its own output is a no-op.

function seedRenameFixtureRow({ providerId, gatewayId, modelId, type = 'portkey-int' }) {
  brain.upsertModelProvider({
    id: providerId,
    name: providerId,
    type,
    baseUrl: 'https://data-plane.example.com/v1',
    apiKeyEncrypted: 'wk-key',
    customHeaders: JSON.stringify({ 'x-portkey-provider': `@${providerId}` }),
    enabled: 1,
  });
  brain.setKv(`portkey_integration:${providerId}`, JSON.stringify({ gateway_id: gatewayId, slug: providerId, created_at: '2026-01-01T00:00:00.000Z' }));
  const registryId = `${providerId}:${modelId}`;
  brain.upsertModelRegistryEntry({
    id: registryId,
    providerId,
    modelId,
    displayName: modelId,
    capabilities: ['chat'],
    enabled: true,
    source: 'portkey',
    gatewayType: 'portkey',
    verificationStatus: 'live',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  });
  return registryId;
}

function insertRenameFixtureMapRow(db, { registryId, identityId, variant = '', status = 'grammar' }) {
  const now = '2026-01-01T00:00:00.000Z';
  db.prepare(`
    INSERT OR IGNORE INTO model_identity (identity_id, maker, family, version, tier, display_name, external_ids_json, created_at, updated_at)
    VALUES (?, 'zai', 'glm', '5', '', ?, '[]', ?, ?)
  `).run(identityId, identityId, now, now);
  db.prepare(`
    INSERT INTO model_identity_map
      (registry_id, identity_id, kind, variant, revision, region, packaging, grammar, confidence, status, source_kind, source_ref, retrieved_at, updated_at)
    VALUES (?, ?, 'model', ?, '', '', '', 'zai', 1.0, ?, 'grammar', '', ?, ?)
  `).run(registryId, identityId, variant, status, now, now);
}

function insertRenameFixtureGroup(db, { id, vendorType, modelId, targets, source = 'generated' }) {
  db.prepare(`
    INSERT INTO model_route_groups (id, vendor_type, model_id, strategy_json, targets_json, source, enabled, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `).run(id, vendorType, modelId, JSON.stringify({ mode: 'fallback' }), JSON.stringify(targets), source, '2026-01-01T00:00:00.000Z');
}

function readRenameFixtureGroup(db, id) {
  const row = db.prepare('SELECT * FROM model_route_groups WHERE id = ?').get(id);
  if (!row) return null;
  return { ...row, targets: JSON.parse(row.targets_json) };
}

function allRenameFixtureGroups(db) {
  return db.prepare('SELECT * FROM model_route_groups ORDER BY id').all();
}

test('migration 74: two legacy generated groups that now share one gateway+identity merge into rg:<gateway>:<identity_id>', async () => {
  await withBrainDb(async () => {
    const db = brain.getDb();
    const GATEWAY = 'gw-merge';

    const regBedrock1 = seedRenameFixtureRow({ providerId: 'row-bedrock-1', gatewayId: GATEWAY, modelId: 'zai.glm-5', type: 'bedrock' });
    const regBedrock2 = seedRenameFixtureRow({ providerId: 'row-bedrock-2', gatewayId: GATEWAY, modelId: 'zai.glm-5', type: 'bedrock' });
    const regFireworks1 = seedRenameFixtureRow({ providerId: 'row-fireworks-1', gatewayId: GATEWAY, modelId: 'accounts/fireworks/models/glm-5', type: 'fireworks-ai' });
    const regFireworks2 = seedRenameFixtureRow({ providerId: 'row-fireworks-2', gatewayId: GATEWAY, modelId: 'accounts/fireworks/models/glm-5', type: 'fireworks-ai' });

    insertRenameFixtureMapRow(db, { registryId: regBedrock1, identityId: 'zai/glm-5' });
    insertRenameFixtureMapRow(db, { registryId: regBedrock2, identityId: 'zai/glm-5' });
    insertRenameFixtureMapRow(db, { registryId: regFireworks1, identityId: 'zai/glm-5' });
    insertRenameFixtureMapRow(db, { registryId: regFireworks2, identityId: 'zai/glm-5' });

    // Legacy shape: one generated group per raw spelling (the old pairing
    // key required identical raw model_id).
    insertRenameFixtureGroup(db, {
      id: 'rg:bedrock:zai.glm-5', vendorType: 'bedrock', modelId: 'zai.glm-5',
      targets: [{ provider_row_id: 'row-bedrock-1' }, { provider_row_id: 'row-bedrock-2' }],
    });
    insertRenameFixtureGroup(db, {
      id: 'rg:fireworks-ai:accounts/fireworks/models/glm-5', vendorType: 'fireworks-ai', modelId: 'accounts/fireworks/models/glm-5',
      targets: [{ provider_row_id: 'row-fireworks-1' }, { provider_row_id: 'row-fireworks-2' }],
    });

    // A source='user' group, unrelated, must survive byte-for-byte.
    insertRenameFixtureGroup(db, {
      id: 'rg:openai:gpt-5.6-sol', vendorType: 'openai', modelId: 'gpt-5.6-sol',
      targets: [{ provider_row_id: 'row-bedrock-1' }], source: 'user',
    });
    const userGroupBefore = readRenameFixtureGroup(db, 'rg:openai:gpt-5.6-sol');

    renameGeneratedRouteGroupIdsToIdentity(db);

    assert.equal(readRenameFixtureGroup(db, 'rg:bedrock:zai.glm-5'), null, 'old bedrock-spelling id must be gone');
    assert.equal(readRenameFixtureGroup(db, 'rg:fireworks-ai:accounts/fireworks/models/glm-5'), null, 'old fireworks-spelling id must be gone');

    const merged = readRenameFixtureGroup(db, 'rg:gw-merge:zai/glm-5');
    assert.ok(merged, 'expected the merged identity-keyed group');
    assert.equal(merged.source, 'generated');
    // The row's (vendor_type, model_id) COLUMNS hold a REAL
    // wire pair (its first, provider_row_id-sorted target) -- never the
    // gateway id / identity id (no gateway_id column on the enrolled
    // table).
    assert.equal(merged.vendor_type, 'bedrock');
    assert.equal(merged.model_id, 'zai.glm-5');
    assert.equal(merged.targets.length, 4);
    const byRow = new Map(merged.targets.map((t) => [t.provider_row_id, t.model_id]));
    assert.equal(byRow.get('row-bedrock-1'), 'zai.glm-5');
    assert.equal(byRow.get('row-bedrock-2'), 'zai.glm-5');
    assert.equal(byRow.get('row-fireworks-1'), 'accounts/fireworks/models/glm-5');
    assert.equal(byRow.get('row-fireworks-2'), 'accounts/fireworks/models/glm-5');

    // Every real spelling this group serves is registered in
    // model_route_group_members -> this group's id (both bedrock targets
    // share one wire pair, both fireworks targets share the other, so
    // exactly 2 distinct member rows, not 4).
    const members = db.prepare('SELECT vendor_type, model_id, group_id FROM model_route_group_members ORDER BY vendor_type').all();
    assert.deepEqual(members, [
      { vendor_type: 'bedrock', model_id: 'zai.glm-5', group_id: merged.id },
      { vendor_type: 'fireworks-ai', model_id: 'accounts/fireworks/models/glm-5', group_id: merged.id },
    ]);

    const userGroupAfter = readRenameFixtureGroup(db, 'rg:openai:gpt-5.6-sol');
    assert.deepEqual(userGroupAfter, userGroupBefore, 'source=user group must be untouched');
    const userMemberCount = db.prepare('SELECT COUNT(*) AS c FROM model_route_group_members WHERE group_id = ?').get('rg:openai:gpt-5.6-sol').c;
    assert.equal(userMemberCount, 0, 'a user group never gets member rows');

    // Idempotent: a second pass over the ALREADY-renamed table changes nothing.
    const snapshotBefore = allRenameFixtureGroups(db);
    const membersBefore = db.prepare('SELECT * FROM model_route_group_members ORDER BY vendor_type, model_id').all();
    renameGeneratedRouteGroupIdsToIdentity(db);
    const snapshotAfter = allRenameFixtureGroups(db);
    const membersAfter = db.prepare('SELECT * FROM model_route_group_members ORDER BY vendor_type, model_id').all();
    assert.deepEqual(snapshotAfter, snapshotBefore);
    assert.deepEqual(membersAfter, membersBefore);
  });
});

// Fix: the migration's insertGroup is keyed on the SAME (vendor_type,
// model_id) ON CONFLICT target as generateRouteGroups' own upsert. If a
// user group already owns the merged bucket's persisted pair under a
// DIFFERENT id, the migration must leave it exactly as it was rather than
// overwrite its id/strategy/targets via that conflict.
test('migration 74: a user group owning the merged bucket\'s persisted pair under a different id is left untouched, and the merge is skipped', async () => {
  await withBrainDb(async () => {
    const db = brain.getDb();
    const GATEWAY = 'gw-merge-i8';

    // The registry row the migration's identity lookup must resolve is
    // keyed on (provider_row_id, model_id) = ('row-i8-bedrock-1',
    // 'zai.glm-5') -- seed it, but give the OLD generated group's own
    // top-level (vendor_type, model_id) columns an UNRELATED legacy pair
    // (buggy legacy shape: the group's own columns are stale, but its
    // target carries the real per-target model_id, exactly as
    // "repairs a buggy legacy row" below also exercises). This is what
    // lets the merged bucket's COMPUTED primary pair (bedrock, zai.glm-5)
    // differ from any row's own already-existing (vendor_type, model_id)
    // columns, so a user row can legitimately already occupy that
    // computed pair without violating the table's own UNIQUE constraint.
    const regBedrock1 = seedRenameFixtureRow({ providerId: 'row-i8-bedrock-1', gatewayId: GATEWAY, modelId: 'zai.glm-5', type: 'bedrock' });
    insertRenameFixtureMapRow(db, { registryId: regBedrock1, identityId: 'zai/glm-5' });

    insertRenameFixtureGroup(db, {
      id: 'rg:stale-legacy-pair', vendorType: 'bedrock', modelId: 'stale-legacy-id',
      targets: [{ provider_row_id: 'row-i8-bedrock-1', model_id: 'zai.glm-5' }],
    });

    // A user group already owns the bucket's computed primary pair
    // (bedrock, zai.glm-5), under an id the migration never picks.
    insertRenameFixtureGroup(db, {
      id: 'user-picked-i8-group', vendorType: 'bedrock', modelId: 'zai.glm-5',
      targets: [{ provider_row_id: 'row-i8-bedrock-1' }], source: 'user',
    });
    const userGroupBefore = readRenameFixtureGroup(db, 'user-picked-i8-group');

    renameGeneratedRouteGroupIdsToIdentity(db);

    const userGroupAfter = readRenameFixtureGroup(db, 'user-picked-i8-group');
    assert.deepEqual(userGroupAfter, userGroupBefore, 'the user row must be byte-for-byte untouched');

    // The merge must not have happened -- the pre-existing generated row
    // is left exactly as it was (never renamed/merged into an
    // `rg:gw-merge-i8:zai/glm-5` row that would have needed the blocked
    // pair on its INSERT).
    assert.ok(readRenameFixtureGroup(db, 'rg:stale-legacy-pair'), 'the pre-existing generated row must survive untouched');
    assert.equal(readRenameFixtureGroup(db, `rg:${GATEWAY}:zai/glm-5`), null, 'no merged identity-keyed row must have been created');
  });
});

test('migration 74: repairs a buggy legacy row (id already identity-keyed, but vendor_type/model_id hold gatewayId/identity_id and no members exist)', async () => {
  await withBrainDb(async () => {
    const db = brain.getDb();
    const GATEWAY = 'gw-repair';

    const regBedrock = seedRenameFixtureRow({ providerId: 'row-repair-bedrock', gatewayId: GATEWAY, modelId: 'zai.glm-5', type: 'bedrock' });
    const regFireworks = seedRenameFixtureRow({ providerId: 'row-repair-fireworks', gatewayId: GATEWAY, modelId: 'accounts/fireworks/models/glm-5', type: 'fireworks-ai' });
    insertRenameFixtureMapRow(db, { registryId: regBedrock, identityId: 'zai/glm-5' });
    insertRenameFixtureMapRow(db, { registryId: regFireworks, identityId: 'zai/glm-5' });

    // The EXACT buggy shape this fixture mirrors: id already
    // identity-keyed, but vendor_type/model_id hold the gatewayId/identity_id
    // (unreachable by any real routeGroupFor call), targets already carry
    // each one's own raw model_id, and NO members
    // rows exist at all.
    insertRenameFixtureGroup(db, {
      id: 'rg:gw-repair:zai/glm-5', vendorType: GATEWAY, modelId: 'zai/glm-5',
      targets: [
        { provider_row_id: 'row-repair-bedrock', model_id: 'zai.glm-5' },
        { provider_row_id: 'row-repair-fireworks', model_id: 'accounts/fireworks/models/glm-5' },
      ],
    });
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM model_route_group_members').get().c, 0, 'sanity: the buggy legacy shape has no members');

    renameGeneratedRouteGroupIdsToIdentity(db);

    const repaired = readRenameFixtureGroup(db, 'rg:gw-repair:zai/glm-5');
    assert.ok(repaired, 'the id is stable across the repair');
    assert.equal(repaired.vendor_type, 'bedrock');
    assert.equal(repaired.model_id, 'zai.glm-5');
    assert.equal(repaired.targets.length, 2);

    const members = db.prepare('SELECT vendor_type, model_id FROM model_route_group_members WHERE group_id = ? ORDER BY vendor_type').all(repaired.id);
    assert.deepEqual(members, [
      { vendor_type: 'bedrock', model_id: 'zai.glm-5' },
      { vendor_type: 'fireworks-ai', model_id: 'accounts/fireworks/models/glm-5' },
    ]);

    // Idempotent from the REPAIRED shape too.
    const snapshotBefore = allRenameFixtureGroups(db);
    renameGeneratedRouteGroupIdsToIdentity(db);
    assert.deepEqual(allRenameFixtureGroups(db), snapshotBefore);
  });
});

test('migration 74: a generated group whose targets do not agree on one joinable identity is left exactly as it was', async () => {
  await withBrainDb(async () => {
    const db = brain.getDb();
    const GATEWAY = 'gw-disagree';

    const regA = seedRenameFixtureRow({ providerId: 'row-disagree-a', gatewayId: GATEWAY, modelId: 'glm-9' });
    seedRenameFixtureRow({ providerId: 'row-disagree-b', gatewayId: GATEWAY, modelId: 'glm-9' });

    // Only one of the two targets has a joinable map row -- the other has
    // none at all (rebuild hasn't reached it yet).
    insertRenameFixtureMapRow(db, { registryId: regA, identityId: 'zai/glm-9' });

    insertRenameFixtureGroup(db, {
      id: 'rg:zai:glm-9', vendorType: 'zai', modelId: 'glm-9',
      targets: [{ provider_row_id: 'row-disagree-a' }, { provider_row_id: 'row-disagree-b' }],
    });

    const before = readRenameFixtureGroup(db, 'rg:zai:glm-9');
    renameGeneratedRouteGroupIdsToIdentity(db);
    const after = readRenameFixtureGroup(db, 'rg:zai:glm-9');
    assert.deepEqual(after, before, 'a group without full identity agreement must be left untouched');
  });
});

test('migration 74: a disputed or rejected target map row also leaves the group untouched', async () => {
  await withBrainDb(async () => {
    const db = brain.getDb();
    const GATEWAY = 'gw-disputed';

    const regA = seedRenameFixtureRow({ providerId: 'row-disputed-a', gatewayId: GATEWAY, modelId: 'glm-10' });
    const regB = seedRenameFixtureRow({ providerId: 'row-disputed-b', gatewayId: GATEWAY, modelId: 'glm-10' });

    insertRenameFixtureMapRow(db, { registryId: regA, identityId: 'zai/glm-10' });
    insertRenameFixtureMapRow(db, { registryId: regB, identityId: 'zai/glm-10', status: 'disputed' });

    insertRenameFixtureGroup(db, {
      id: 'rg:zai:glm-10', vendorType: 'zai', modelId: 'glm-10',
      targets: [{ provider_row_id: 'row-disputed-a' }, { provider_row_id: 'row-disputed-b' }],
    });

    const before = readRenameFixtureGroup(db, 'rg:zai:glm-10');
    renameGeneratedRouteGroupIdsToIdentity(db);
    const after = readRenameFixtureGroup(db, 'rg:zai:glm-10');
    assert.deepEqual(after, before);
  });
});

// Identity follow-ups: generated route groups follow the map.
// Every rebuild, confirm and reject regenerates them, so a group's id (which
// carries the identity id) never outlives the identity it names.

function generatedGroups(db) {
  return db.prepare("SELECT id, vendor_type, model_id, targets_json FROM model_route_groups WHERE source = 'generated' ORDER BY id").all();
}

test('follow-ups: migrations 72 then 74 on an EMPTY map, then the boot rebuild, leave no generated group with an old-shape id', async () => {
  await withBrainDb(async () => {
    const db = brain.getDb();
    const GATEWAY = 'gw-example-boot';
    seedGatewayRow(GATEWAY);
    // The raw id whose identity id changed order: openai/gpt-0125-4-preview -> openai/gpt-4-preview.
    seedIntegrationRow({ id: 'portkey-int-example-boot-a', gatewayId: GATEWAY, slug: 'boot-a', type: 'openai', modelId: 'gpt-4-0125-preview' });
    seedIntegrationRow({ id: 'portkey-int-example-boot-b', gatewayId: GATEWAY, slug: 'boot-b', type: 'openai', modelId: 'gpt-4-0125-preview' });
    // A legacy generated group, keyed by raw spelling.
    insertRenameFixtureGroup(db, {
      id: 'rg:openai:gpt-4-0125-preview', vendorType: 'openai', modelId: 'gpt-4-0125-preview',
      targets: [{ provider_row_id: 'portkey-int-example-boot-a' }, { provider_row_id: 'portkey-int-example-boot-b' }],
    });

    // Migration 74 with nothing in the map: it can rename nothing.
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM model_identity_map').get().c, 0);
    renameGeneratedRouteGroupIdsToIdentity(db);

    // runBootIdentityRebuild's body: one rebuild over the registry.
    rebuildIdentityMap(brain);

    const currentIdentities = new Set(db.prepare('SELECT identity_id FROM model_identity_map').all().map((r) => r.identity_id));
    assert.deepEqual([...currentIdentities], ['openai/gpt-4-preview']);
    const groups = generatedGroups(db);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].id, `rg:${GATEWAY}:openai/gpt-4-preview`);
    for (const group of groups) {
      assert.ok(!/gpt-0125-4/.test(group.id), `old-shape id survived: ${group.id}`);
      assert.ok(group.id.startsWith(`rg:${GATEWAY}:`), `a raw-spelling group survived: ${group.id}`);
    }
  });
});

test('follow-ups: after a rebuild, a confirm and a reject generated groups carry the current identity ids; user groups are byte-equal', async () => {
  await withBrainDb(async () => {
    const db = brain.getDb();
    const GATEWAY = 'gw-example-follow';
    seedGatewayRow(GATEWAY);
    const A = 'portkey-int-example-follow-a';
    const B = 'portkey-int-example-follow-b';
    const C = 'portkey-int-example-follow-c';
    const D = 'portkey-int-example-follow-d';
    const U1 = 'portkey-int-example-follow-u1';
    const U2 = 'portkey-int-example-follow-u2';
    seedIntegrationRow({ id: A, gatewayId: GATEWAY, slug: 'follow-a', type: 'openai', modelId: 'gpt-4-0125-preview' });
    seedIntegrationRow({ id: B, gatewayId: GATEWAY, slug: 'follow-b', type: 'openai', modelId: 'gpt-4-0125-preview' });
    seedIntegrationRow({ id: C, gatewayId: GATEWAY, slug: 'follow-c', type: 'openai', modelId: 'gpt-4-vision-preview' });
    seedIntegrationRow({ id: D, gatewayId: GATEWAY, slug: 'follow-d', type: 'openai', modelId: 'gpt-4-vision-preview' });
    seedIntegrationRow({ id: U1, gatewayId: GATEWAY, slug: 'follow-u1', type: 'openai', modelId: 'gpt-5.6-user' });
    seedIntegrationRow({ id: U2, gatewayId: GATEWAY, slug: 'follow-u2', type: 'openai', modelId: 'gpt-5.6-user' });
    upsertRouteGroup(brain, {
      vendorType: 'openai', modelId: 'gpt-5.6-user', strategy: { mode: 'fallback' },
      targets: [{ provider_row_id: U1 }, { provider_row_id: U2 }],
    }, { source: 'user' });
    const userRows = () => db.prepare("SELECT * FROM model_route_groups WHERE source = 'user' ORDER BY id").all();
    const userBefore = userRows();
    assert.equal(userBefore.length, 1);
    const targetsOf = (id) => JSON.parse(db.prepare('SELECT targets_json FROM model_route_groups WHERE id = ?').get(id).targets_json)
      .map((t) => t.provider_row_id).sort();

    // 1. rebuild. Put the stored state into the OLD shape first: an old-order
    // identity on the two preview rows and a group under that old id.
    rebuildIdentityMap(brain);
    const previewId = `rg:${GATEWAY}:openai/gpt-4-preview`;
    const visionId = `rg:${GATEWAY}:openai/gpt-4-vision-preview`;
    const oldId = `rg:${GATEWAY}:openai/gpt-0125-4-preview`;
    db.prepare(`INSERT INTO model_identity (identity_id, maker, family, version, tier, display_name, external_ids_json, created_at, updated_at)
                VALUES ('openai/gpt-0125-4-preview', 'openai', 'gpt-0125', '4', 'preview', 'old', '[]', '2026-01-01', '2026-01-01')`).run();
    db.prepare("UPDATE model_identity_map SET identity_id = 'openai/gpt-0125-4-preview' WHERE registry_id IN (?, ?)").run(`${A}:gpt-4-0125-preview`, `${B}:gpt-4-0125-preview`);
    db.prepare('UPDATE model_route_groups SET id = ? WHERE id = ?').run(oldId, previewId);
    db.prepare('UPDATE model_route_group_members SET group_id = ? WHERE group_id = ?').run(oldId, previewId);

    rebuildIdentityMap(brain);
    assert.deepEqual(generatedGroups(db).map((g) => g.id), [previewId, visionId].sort());
    assert.deepEqual(userRows(), userBefore, 'user group byte-equal after a rebuild');

    // 2. confirm: A joins the vision identity, so the preview pair drops below
    // two members and its group goes; the vision group gains A.
    assert.deepEqual(targetsOf(visionId), [C, D].sort());
    const confirmed = confirm(brain, `${A}:gpt-4-0125-preview`, { identityId: 'openai/gpt-4-vision-preview' });
    assert.equal(confirmed.ok, true);
    assert.deepEqual(generatedGroups(db).map((g) => g.id), [visionId]);
    assert.deepEqual(targetsOf(visionId), [A, C, D].sort());
    assert.deepEqual(userRows(), userBefore, 'user group byte-equal after a confirm');

    // 3. reject: D leaves the vision group.
    assert.ok(reject(brain, `${D}:gpt-4-vision-preview`));
    assert.deepEqual(targetsOf(visionId), [A, C].sort());
    assert.deepEqual(userRows(), userBefore, 'user group byte-equal after a reject');
    for (const group of generatedGroups(db)) {
      const identityId = group.id.slice(`rg:${GATEWAY}:`.length);
      assert.ok(db.prepare('SELECT 1 FROM model_identity_map WHERE identity_id = ?').get(identityId), `group ${group.id} names an identity no row carries`);
    }
  });
});

test('follow-ups: a no-change rebuild leaves groups alone; the boot mode ("always") repairs a missing one', async () => {
  await withBrainDb(async () => {
    const db = brain.getDb();
    const GATEWAY = 'gw-example-always';
    seedGatewayRow(GATEWAY);
    seedIntegrationRow({ id: 'portkey-int-example-always-a', gatewayId: GATEWAY, slug: 'always-a', type: 'openai', modelId: 'gpt-4-vision-preview' });
    seedIntegrationRow({ id: 'portkey-int-example-always-b', gatewayId: GATEWAY, slug: 'always-b', type: 'openai', modelId: 'gpt-4-vision-preview' });
    rebuildIdentityMap(brain);
    assert.equal(generatedGroups(db).length, 1);
    // An earlier failed regeneration left the group missing.
    db.prepare("DELETE FROM model_route_group_members").run();
    db.prepare("DELETE FROM model_route_groups WHERE source = 'generated'").run();
    rebuildIdentityMap(brain);
    assert.equal(generatedGroups(db).length, 0, "'on-change' regenerates nothing when the map did not change");
    rebuildIdentityMap(brain, { regenerateGroups: 'always' });
    assert.equal(generatedGroups(db).length, 1);
  });
});

// regenerateAllRouteGroups = one transaction, one registry read per provider.
function seedTwoGatewayFixture() {
  seedFixture();
  const GW2 = 'portkey-gateway-second';
  seedGatewayRow(GW2);
  seedIntegrationRow({ id: 'portkey-int-second-a', gatewayId: GW2, slug: 'second-a', type: 'anthropic', modelId: 'claude-x' });
  seedIntegrationRow({ id: 'portkey-int-second-b', gatewayId: GW2, slug: 'second-b', type: 'anthropic', modelId: 'claude-x' });
  return [GATEWAY_ID, GW2];
}
function groupSnapshot(db) {
  return {
    groups: db.prepare('SELECT * FROM model_route_groups ORDER BY id').all().map((r) => ({ ...r, created_at: undefined, updated_at: undefined })),
    members: db.prepare('SELECT * FROM model_route_group_members ORDER BY 1, 2, 3').all(),
  };
}
function clearGroups(db) {
  db.prepare('DELETE FROM model_route_group_members').run();
  db.prepare('DELETE FROM model_route_groups').run();
}

test('regenerateAllRouteGroups writes the same rows as per-gateway generateRouteGroups and reads each provider once', async () => {
  await withBrainDb(async () => {
    const gateways = seedTwoGatewayFixture();
    const db = brain.getDb();
    rebuildIdentityMap(brain);
    clearGroups(db);
    for (const gatewayId of gateways) generateRouteGroups(brain, { gatewayId });
    const expected = groupSnapshot(db);
    assert.ok(expected.groups.length >= 2);
    clearGroups(db);

    const seen = [];
    const spyBrain = Object.create(brain);
    spyBrain.listModelsByProvider = (...args) => { seen.push(JSON.stringify(args)); return brain.listModelsByProvider(...args); };
    regenerateAllRouteGroups(spyBrain);
    assert.deepEqual(groupSnapshot(db), expected);
    assert.equal(new Set(seen).size, seen.length, 'each distinct argument list is read at most once');
    assert.ok(seen.length > 0);
  });
});

test('one regenerateAllRouteGroups call is one transaction; one failing gateway does not stop the others', async () => {
  await withBrainDb(async () => {
    const gateways = seedTwoGatewayFixture();
    const db = brain.getDb();
    rebuildIdentityMap(brain);
    clearGroups(db);
    let txCalls = 0;
    const realTransaction = db.transaction.bind(db);
    const spyDb = new Proxy(db, { get(target, prop) {
      if (prop === 'transaction') return (fn) => { txCalls += 1; return realTransaction(fn); };
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    } });
    const spyBrain = Object.create(brain);
    spyBrain.getDb = () => spyDb;
    const realList = brain.listModelsByProvider.bind(brain);
    const failRow = 'portkey-int-second-a';
    spyBrain.listModelsByProvider = (id, ...rest) => {
      if (id === failRow) throw new Error('boom');
      return realList(id, ...rest);
    };
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (m) => warnings.push(String(m));
    try { regenerateAllRouteGroups(spyBrain); } finally { console.warn = origWarn; }
    assert.equal(txCalls, 1);
    assert.ok(warnings.some((m) => m.includes(gateways[1]) && m.includes('boom')));
    const groups = db.prepare('SELECT id FROM model_route_groups').all();
    assert.ok(groups.length >= 1, 'the healthy gateway still wrote its group');

    // Already inside a transaction: no nested one is opened.
    txCalls = 0;
    realTransaction(() => regenerateAllRouteGroups(spyBrain))();
    assert.equal(txCalls, 0);
  });
});

// ────────── Live-model reads ──────────

// The pass reads each provider row's live models ONCE, not once per group (and
// once per target inside validateRouteGroup -> modelIsLiveOnRow). Six integration rows
// forming three 2-target groups: the old path read 6 (row loop) + 3*2 (validation) = 12
// times; the memoised path reads 6.
test('generateRouteGroups reads listModelsByProvider once per provider row, not once per group/target', async () => {
  await withBrainDb(async () => {
    const GW = 'portkey-gateway-multigroup';
    seedGatewayRow(GW);
    const rows = [
      { id: 'int-mg-a1', type: 'openai', modelId: 'm-1', slug: 'mg-a1' },
      { id: 'int-mg-a2', type: 'openai', modelId: 'm-1', slug: 'mg-a2' },
      { id: 'int-mg-b1', type: 'openai', modelId: 'm-2', slug: 'mg-b1' },
      { id: 'int-mg-b2', type: 'openai', modelId: 'm-2', slug: 'mg-b2' },
      { id: 'int-mg-c1', type: 'anthropic', modelId: 'm-3', slug: 'mg-c1' },
      { id: 'int-mg-c2', type: 'anthropic', modelId: 'm-3', slug: 'mg-c2' },
    ];
    for (const row of rows) seedIntegrationRow({ id: row.id, gatewayId: GW, slug: row.slug, type: row.type, modelId: row.modelId });

    const seen = [];
    const spyBrain = Object.create(brain);
    spyBrain.listModelsByProvider = (id, ...rest) => { seen.push(id); return brain.listModelsByProvider(id, ...rest); };

    const result = generateRouteGroups(spyBrain, { gatewayId: GW });

    assert.equal(result.groups.length, 3, 'the fixture yields three generated groups');
    assert.deepEqual([...new Set(seen)].sort(), rows.map((r) => r.id).sort(), 'every provider row is read');
    assert.equal(seen.length, rows.length, `one read per provider row (expected ${rows.length}, got ${seen.length})`);
  });
});

// The owner-routed seam writes the SAME rows as the in-process path, for the same
// fixture. `runGatewayRouteSyncOwnerCall` is exactly the body the owner worker runs
// (workers/brain-owner-custom-calls.js gatewayRouteSync); the flag-off run mirrors
// model-gateways.js:1026's regenerate call.
test('the owner-routed path writes byte-identical route-group rows to the flag-off in-process path', async () => {
  await withBrainDb(async () => {
    const { runGatewayRouteSync, runGatewayRouteSyncOwnerCall } = require('../llm/portkey-sync');
    const GW = 'portkey-gateway-byteid';
    seedGatewayRow(GW);
    seedIntegrationRow({ id: 'int-bi-a', gatewayId: GW, slug: 'bi-a', type: 'openai', modelId: 'gpt-5.6-sol' });
    seedIntegrationRow({ id: 'int-bi-b', gatewayId: GW, slug: 'bi-b', type: 'openai', modelId: 'gpt-5.6-sol' });
    seedIntegrationRow({ id: 'int-bi-c', gatewayId: GW, slug: 'bi-c', type: 'anthropic', modelId: 'claude-x' });
    seedIntegrationRow({ id: 'int-bi-d', gatewayId: GW, slug: 'bi-d', type: 'anthropic', modelId: 'claude-x' });
    const db = brain.getDb();

    const savedFlag = process.env.MEMDA_GATEWAY_SYNC_WORKER;
    let localSnapshot;
    try {
      process.env.MEMDA_GATEWAY_SYNC_WORKER = '0';
      await runGatewayRouteSync({ brainApi: brain, mode: 'regenerate-route-groups', gatewayId: GW });
      localSnapshot = groupSnapshot(db);
    } finally {
      if (savedFlag === undefined) delete process.env.MEMDA_GATEWAY_SYNC_WORKER; else process.env.MEMDA_GATEWAY_SYNC_WORKER = savedFlag;
    }
    assert.ok(localSnapshot.groups.length >= 2, 'fixture produces at least two groups');

    clearGroups(db);
    await runGatewayRouteSyncOwnerCall(brain, { mode: 'regenerate-route-groups', gatewayId: GW });
    const ownerSnapshot = groupSnapshot(db);

    assert.equal(JSON.stringify(ownerSnapshot), JSON.stringify(localSnapshot),
      'owner-routed rows must be byte-identical to the in-process rows');
  });
});

// ─ Gateway route sync off the main thread ─
// The hourly sync and the HTTP triggers used to run their synchronous SQLite I/O on the
// daemon MAIN thread; the sync moves to the brain owner worker under one
// `gatewayRouteSync` op (llm/portkey-sync.js runGatewayRouteSync), gated by
// MEMDA_GATEWAY_SYNC_WORKER (default ON). These two tests pin both halves: the old
// in-process path really does write on main, and the routed path does not.
//
// The brief named tests-integration/portkey-sync.test.js for these two, but that file is
// frozen by packages/agent/lint/file-size-freeze.json at its current 1941 lines ("frozen files
// only shrink"), so nothing can be appended there without a split. They live in this
// file instead -- also named by the brief as an extension surface.

const { setMainThreadWriteEnforcement, resetMainThreadWritePolicyForTests } = require('@memda/shared/sqlite-write-lock');
const parentBrainOwner = require('../lib/parent-brain-owner-client');

function jsonSyncResult() {
  return {
    gateway: 'portkey', synced_at: '2026-12-02T00:00:00.000Z',
    integrations: [], errors: [], warnings: [], needs_resolution: [],
    legacyCatalogPruned: { providers: 0, models: 0 },
  };
}

// Discovery + catalog both answer with empty listings, so the sync performs no real
// network I/O while still walking its normal write path.
function emptyDiscoveryAndCatalogFetch() {
  const respond = (status, body) => ({ ok: status >= 200 && status < 300, status, async json() { return body; } });
  return async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/v1/providers') return respond(200, { object: 'list', total: 0, data: [] });
    if (parsed.pathname === '/v1/models') return respond(200, { object: 'list', total: 0, data: [] });
    assert.fail(`unexpected request: ${url}`);
  };
}

// The "before" shape, still reachable via the flag: the in-process sync writes to the
// brain on THIS thread, so the main-thread write tripwire refuses it. This is the bug
// this change exists to close.
test('(before-shape): the flag-off in-process sync writes on the main thread — the tripwire refuses it', async () => {
  await withBrainDb(async () => {
    seedGatewayRow('portkey-gateway-sync-off');
    const { runGatewayRouteSync } = require('../llm/portkey-sync');
    const savedFlag = process.env.MEMDA_GATEWAY_SYNC_WORKER;
    const savedAssert = process.env.CTM_ASSERT_NO_MAIN_WRITES;
    process.env.MEMDA_GATEWAY_SYNC_WORKER = '0';
    process.env.CTM_ASSERT_NO_MAIN_WRITES = '1';
    setMainThreadWriteEnforcement(true);
    try {
      await assert.rejects(
        () => runGatewayRouteSync({
          brainApi: brain,
          gatewayId: 'portkey-gateway-sync-off',
          fetchFn: emptyDiscoveryAndCatalogFetch(),
        }),
        (err) => {
          assert.equal(err && err.code, 'CTM_MAIN_THREAD_WRITE_FORBIDDEN',
            `expected the main-thread write tripwire; got ${err && err.code}: ${err && err.message}`);
          return true;
        },
      );
    } finally {
      resetMainThreadWritePolicyForTests();
      if (savedFlag === undefined) delete process.env.MEMDA_GATEWAY_SYNC_WORKER; else process.env.MEMDA_GATEWAY_SYNC_WORKER = savedFlag;
      if (savedAssert === undefined) delete process.env.CTM_ASSERT_NO_MAIN_WRITES; else process.env.CTM_ASSERT_NO_MAIN_WRITES = savedAssert;
    }
  });
});

// With the flag ON and an owner client present, the trigger makes exactly ONE
// `gatewayRouteSync` owner call and acquires ZERO main-thread writes (the armed tripwire
// would have thrown on the first local write).
test('a flag-on sync trigger dispatches exactly one gatewayRouteSync owner call and zero main-thread writes', async () => {
  await withBrainDb(async () => {
    seedGatewayRow('portkey-gateway-sync-on');
    const { runGatewayRouteSync } = require('../llm/portkey-sync');
    const calls = [];
    const savedAvailable = parentBrainOwner.isAvailable;
    const savedRequest = parentBrainOwner.request;
    const savedFlag = process.env.MEMDA_GATEWAY_SYNC_WORKER;
    const savedAssert = process.env.CTM_ASSERT_NO_MAIN_WRITES;
    parentBrainOwner.isAvailable = () => true;
    parentBrainOwner.request = async (op, payload) => { calls.push([op, payload]); return { ok: true, result: jsonSyncResult() }; };
    process.env.MEMDA_GATEWAY_SYNC_WORKER = '1';
    process.env.CTM_ASSERT_NO_MAIN_WRITES = '1';
    setMainThreadWriteEnforcement(true);
    try {
      // Control: the tripwire is live on this thread. Without this, the assertion below
      // would also pass on a broken/never-armed tripwire.
      assert.throws(
        () => brain.setKv('main-thread-write-probe', 'x'),
        (err) => err && err.code === 'CTM_MAIN_THREAD_WRITE_FORBIDDEN',
      );

      const result = await runGatewayRouteSync({ brainApi: brain, gatewayId: 'portkey-gateway-sync-on' });

      assert.equal(result.gateway, 'portkey');
      assert.equal(calls.length, 1, 'the whole sync is ONE owner call, never one per write');
      assert.equal(calls[0][0], 'brainCall');
      assert.equal(calls[0][1].method, 'gatewayRouteSync');
      assert.deepEqual(calls[0][1].args, [{ mode: 'sync', gatewayId: 'portkey-gateway-sync-on', integrationRowId: null }]);
    } finally {
      resetMainThreadWritePolicyForTests();
      parentBrainOwner.isAvailable = savedAvailable;
      parentBrainOwner.request = savedRequest;
      if (savedFlag === undefined) delete process.env.MEMDA_GATEWAY_SYNC_WORKER; else process.env.MEMDA_GATEWAY_SYNC_WORKER = savedFlag;
      if (savedAssert === undefined) delete process.env.CTM_ASSERT_NO_MAIN_WRITES; else process.env.CTM_ASSERT_NO_MAIN_WRITES = savedAssert;
    }
  });
});

// ── Failure paths of the new dispatch ─────
// `_dispatchGatewayRouteSyncToOwner` can fail for two distinct reasons, and both must
// end in today's in-process sync rather than a lost sync (llm/portkey-sync.js
// runGatewayRouteSync). (1) An owner exists but refuses the op
// (MEMDA_BRAIN_CALL_FORBIDDEN — the whitelist gate in
// workers/brain-owner-worker.js:292). (2) No owner is reachable at all
// (MEMDA_BRAIN_OWNER_UNAVAILABLE — brain-service.js:123). Each test installs a
// fake shared owner client through the module's own setSharedBrainOwnerClient seam and
// proves the local write path really ran by arming the main-thread tripwire.

const brainOwnerClient = require('../lib/brain-owner-worker-client');

test('failure path: an owner that refuses the op (MEMDA_BRAIN_CALL_FORBIDDEN) falls back to the in-process sync', async () => {
  await withBrainDb(async () => {
    const GW = 'portkey-gateway-sync-refused';
    seedGatewayRow(GW);
    const { runGatewayRouteSync } = require('../llm/portkey-sync');
    const calls = [];
    const savedClient = brainOwnerClient.getSharedBrainOwnerClient();
    const savedFlag = process.env.MEMDA_GATEWAY_SYNC_WORKER;
    const savedAssert = process.env.CTM_ASSERT_NO_MAIN_WRITES;
    const savedAvailable = parentBrainOwner.isAvailable;
    brainOwnerClient.setSharedBrainOwnerClient({
      brainCall: async (method, args) => {
        calls.push([method, args]);
        const err = new Error(`brainCall method not whitelisted: ${method}`);
        err.code = 'MEMDA_BRAIN_CALL_FORBIDDEN';
        throw err;
      },
    });
    // No runtime-child route either: this test is about the owner's refusal, not a
    // missing owner.
    parentBrainOwner.isAvailable = () => false;
    process.env.MEMDA_GATEWAY_SYNC_WORKER = '1';
    try {
      const result = await runGatewayRouteSync({
        brainApi: brain, gatewayId: GW, fetchFn: emptyDiscoveryAndCatalogFetch(),
      });
      assert.equal(calls.length, 1, 'the op was offered to the owner exactly once');
      assert.equal(calls[0][0], 'gatewayRouteSync');
      assert.equal(result.gateway, 'portkey', 'the refused op still produced the sync result');

      // Proof the fallback ran the local write path: with the tripwire armed, the very
      // same call must now be refused ON THIS THREAD (the owner still refuses first).
      process.env.CTM_ASSERT_NO_MAIN_WRITES = '1';
      setMainThreadWriteEnforcement(true);
      await assert.rejects(
        () => runGatewayRouteSync({ brainApi: brain, gatewayId: GW, fetchFn: emptyDiscoveryAndCatalogFetch() }),
        (err) => {
          assert.equal(err && err.code, 'CTM_MAIN_THREAD_WRITE_FORBIDDEN',
            `expected the local fallback to write on main; got ${err && err.code}: ${err && err.message}`);
          return true;
        },
      );
    } finally {
      resetMainThreadWritePolicyForTests();
      brainOwnerClient.setSharedBrainOwnerClient(savedClient);
      parentBrainOwner.isAvailable = savedAvailable;
      if (savedFlag === undefined) delete process.env.MEMDA_GATEWAY_SYNC_WORKER; else process.env.MEMDA_GATEWAY_SYNC_WORKER = savedFlag;
      if (savedAssert === undefined) delete process.env.CTM_ASSERT_NO_MAIN_WRITES; else process.env.CTM_ASSERT_NO_MAIN_WRITES = savedAssert;
    }
  });
});

test('failure path: no owner reachable (MEMDA_BRAIN_OWNER_UNAVAILABLE) falls back to the in-process sync', async () => {
  await withBrainDb(async () => {
    const GW = 'portkey-gateway-sync-noowner';
    seedGatewayRow(GW);
    const { runGatewayRouteSync } = require('../llm/portkey-sync');
    const savedClient = brainOwnerClient.getSharedBrainOwnerClient();
    const savedFlag = process.env.MEMDA_GATEWAY_SYNC_WORKER;
    const savedAssert = process.env.CTM_ASSERT_NO_MAIN_WRITES;
    const savedAvailable = parentBrainOwner.isAvailable;
    brainOwnerClient.setSharedBrainOwnerClient(null);
    parentBrainOwner.isAvailable = () => false;
    process.env.MEMDA_GATEWAY_SYNC_WORKER = '1';
    try {
      const result = await runGatewayRouteSync({
        brainApi: brain, gatewayId: GW, fetchFn: emptyDiscoveryAndCatalogFetch(),
      });
      assert.equal(result.gateway, 'portkey', 'a missing owner never loses the sync');

      process.env.CTM_ASSERT_NO_MAIN_WRITES = '1';
      setMainThreadWriteEnforcement(true);
      await assert.rejects(
        () => runGatewayRouteSync({ brainApi: brain, gatewayId: GW, fetchFn: emptyDiscoveryAndCatalogFetch() }),
        (err) => {
          assert.equal(err && err.code, 'CTM_MAIN_THREAD_WRITE_FORBIDDEN',
            `expected the local fallback to write on main; got ${err && err.code}: ${err && err.message}`);
          return true;
        },
      );
    } finally {
      resetMainThreadWritePolicyForTests();
      brainOwnerClient.setSharedBrainOwnerClient(savedClient);
      parentBrainOwner.isAvailable = savedAvailable;
      if (savedFlag === undefined) delete process.env.MEMDA_GATEWAY_SYNC_WORKER; else process.env.MEMDA_GATEWAY_SYNC_WORKER = savedFlag;
      if (savedAssert === undefined) delete process.env.CTM_ASSERT_NO_MAIN_WRITES; else process.env.CTM_ASSERT_NO_MAIN_WRITES = savedAssert;
    }
  });
});
