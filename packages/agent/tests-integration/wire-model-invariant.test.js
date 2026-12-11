'use strict';

// Proves the wire-model
// canonicalization funnel. Model resolution matches registry rows
// CANONICALLY (canonicalModelId(row.model_id) === raw) but
// _registryRouteFromRow used to return row.model_id VERBATIM — so a row with
// model_id `claude-opus-5@default` reached the provider as the literal wire
// string, producing a 404 not_found_error. wireModelId() is the single funnel
// that strips the alias suffix before the route ever leaves resolveModelSelection.
//
// This file specifically covers the case model-registry-write-invariant.test.js
// and chat-model-routing.test.js do NOT: the existing coverage only exercises
// the aliased row LOSING resolution to a canonical sibling via route policy.
// Here the alias-suffixed row is the ONLY enabled match, so it WINS — and must
// still reach the wire clean.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
const { resolveModelSelection } = require('../chat');
const brain = require('../brain');
const { wireModelId } = require('../llm/model-catalog');
const { createAnthropicProvider } = require('../llm/anthropic');
const providerRegistry = require('../llm/registry');

function openFixtureDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wire-model-invariant-'));
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  return { db: brain.getDb(), dir };
}

function closeFixtureDb(dir) {
  brain.closeDb(true);
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
}

// Raw SQL insert (not brain.saveSetupProvider/upsertModelRegistryEntry) —
// per the write invariant, the public API now defaults source/
// verification_status to 'catalog'/'verified' on insert, so seeding a row
// with NULL source (the exact shape a corrupt weekly sync leaves behind)
// requires bypassing it, same as model-registry-write-invariant.test.js.
function insertProvider(db, { id, type, baseUrl = null, customHeaders = null }) {
  db.prepare(`
    INSERT INTO model_providers (id, name, type, base_url, custom_headers, enabled)
    VALUES (?, ?, ?, ?, ?, 1)
  `).run(id, id, type, baseUrl, customHeaders);
}

function insertModel(db, { id, providerId, modelId, source = null, verificationStatus = null, enabled = 1 }) {
  db.prepare(`
    INSERT INTO model_registry (id, provider_id, model_id, display_name, source, verification_status, enabled)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, providerId, modelId, modelId, source, verificationStatus, enabled);
}

// ---------------------------------------------------------------------------
// 1. wireModelId unit semantics (the four assertions pinned down).
// ---------------------------------------------------------------------------

test('wireModelId: strips a bare alias suffix', () => {
  assert.equal(wireModelId('claude-opus-5@default'), 'claude-opus-5');
});

test('wireModelId: leaves a clean catalog-slug id unchanged', () => {
  assert.equal(wireModelId('@anthropic/claude-opus-5'), '@anthropic/claude-opus-5');
});

test('wireModelId: strips the alias suffix but preserves the @slug/ prefix byte-for-byte', () => {
  assert.equal(wireModelId('@anthropic/claude-opus-5@default'), '@anthropic/claude-opus-5');
});

test('wireModelId: idempotent on already-clean ids', () => {
  const once = wireModelId('claude-opus-5');
  assert.equal(wireModelId(once), once);
  const slugOnce = wireModelId('@anthropic/claude-opus-5');
  assert.equal(wireModelId(slugOnce), slugOnce);
});

// ---------------------------------------------------------------------------
// 2. The wire-gate test. The alias-suffixed row is the ONLY enabled
//    match for the input — it WINS resolution, not loses it — and the route
//    must still carry the clean wire model plus wireModelSource provenance.
// ---------------------------------------------------------------------------

test('an alias-suffixed row that WINS resolution (sole match) reaches the route with the alias stripped', async () => {
  const { db, dir } = openFixtureDb();
  try {
    // Portkey-shaped provider: portkey-ish base_url + customHeaders, exactly
    // the topology that produced the live 404 (see the fixture).
    insertProvider(db, {
      id: 'anthropic-portkey-catalog-x',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai/v1',
      customHeaders: JSON.stringify({ 'x-portkey-api-key': 'pk-test' }),
    });
    insertModel(db, {
      id: 'anthropic-portkey-catalog-x:claude-opus-5@default',
      providerId: 'anthropic-portkey-catalog-x',
      modelId: 'claude-opus-5@default',
      // source/verificationStatus deliberately NULL — the orphan shape.
    });

    const route = await resolveModelSelection('claude-opus-5', 'anthropic');

    assert.equal(route.ambiguous, undefined);
    assert.equal(route.registryId, 'anthropic-portkey-catalog-x:claude-opus-5@default');
    // THE assertion that fails on revert of the _registryRouteFromRow funnel
    // change: model must be the wire-clean id, not the verbatim registry
    // model_id (`claude-opus-5@default`).
    assert.equal(route.model, 'claude-opus-5');
    assert.equal(route.wireModelSource, 'claude-opus-5@default');
  } finally {
    closeFixtureDb(dir);
  }
});

// ---------------------------------------------------------------------------
// 3. A catalog-slug route (@anthropic/claude-opus-5) is byte-identical
//    before/after — wireModelId must not touch a clean id.
// ---------------------------------------------------------------------------

test('a catalog-slug route resolves with model UNCHANGED (byte-identical)', async () => {
  const { db, dir } = openFixtureDb();
  try {
    insertProvider(db, { id: 'anthropic-catalog-slug', type: 'anthropic' });
    insertModel(db, {
      id: 'anthropic-catalog-slug:@anthropic/claude-opus-5',
      providerId: 'anthropic-catalog-slug',
      modelId: '@anthropic/claude-opus-5',
      source: 'catalog',
      verificationStatus: 'verified',
    });

    const route = await resolveModelSelection('claude-opus-5', 'anthropic');

    assert.equal(route.ambiguous, undefined);
    assert.equal(route.registryId, 'anthropic-catalog-slug:@anthropic/claude-opus-5');
    assert.equal(route.model, '@anthropic/claude-opus-5');
    assert.equal(route.wireModelSource, null);
  } finally {
    closeFixtureDb(dir);
  }
});

// ---------------------------------------------------------------------------
// 4. Adapter-boundary invariant. Wiring the alias-row fixture through the
//    full chat() path (registry -> coding-run-controller -> orchestrator ->
//    adapter) is disproportionate for this file — the change deliberately does NOT
//    touch those hops (single-funnel design). Instead: (a) the resolution
//    boundary test above proves the funnel strips the alias before
//    a route is ever returned, and (b) this test proves the Anthropic
//    adapter passes `model` through completely untouched — no second
//    sanitization hop, no silent re-corruption. Funnel invariant (a) +
//    adapter pass-through (b) together equal the full wire invariant.
// ---------------------------------------------------------------------------

test('adapter boundary: anthropic provider.chat() sends `model` through untouched, matching the wire-safe shape', async () => {
  let wireRequest;
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        async create(request) {
          wireRequest = request;
          return { id: 'msg-1', model: request.model, content: [], usage: { input_tokens: 1, output_tokens: 1 } };
        },
      },
    },
  });

  const wireModel = wireModelId('claude-opus-5@default'); // what the funnel would have produced
  await provider.chat({ model: wireModel, messages: [{ role: 'user', content: 'hi' }] });

  assert.equal(wireRequest.model, wireModel);
  assert.match(wireRequest.model, /^(@[a-z0-9._-]+\/)?[a-z0-9.:_-]+$/i);
  assert.doesNotMatch(wireRequest.model, /@default/);
});

test('adapter boundary: anthropic provider.chat() does not sanitize an (intentionally corrupted) alias-suffixed model either way', async () => {
  // Documents the "no second hop" guarantee: if a caller somehow
  // bypassed the funnel and handed the adapter a still-corrupted id, the
  // adapter must not silently fix it either — sanitization lives ONLY at
  // _registryRouteFromRow. This is a pass-through guarantee, not a repair.
  let wireRequest;
  const provider = createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        async create(request) {
          wireRequest = request;
          return { id: 'msg-2', model: request.model, content: [], usage: { input_tokens: 1, output_tokens: 1 } };
        },
      },
    },
  });

  await provider.chat({ model: 'claude-opus-5@default', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(wireRequest.model, 'claude-opus-5@default');
});

// ---------------------------------------------------------------------------
// 5. The rows.length===1 + explicitProvider COERCION branch
//    (resolveModelSelection, chat.js ~2074-2091) is a second, separate route
//    out of the registry lookup the cases above don't cover — it fires when
//    the sole matching row's model_id does NOT match the caller's explicit
//    provider (a corrupt/manual model-admin row: provider type is right,
//    but model_id names a different family), so resolveCompatibleModel()
//    coerces to that provider's registry-wide default model instead of
//    returning the row. That default is read from the provider's plugin
//    manifest (`defaultModel`), not from wireModelId — so if the manifest
//    default itself carries an alias suffix, the old code returned it
//    verbatim onto the wire. Patch the anthropic manifest's defaultModel to
//    an alias-suffixed value to prove the branch funnels it too.
// ---------------------------------------------------------------------------

test('the explicit-provider coercion branch strips an alias-suffixed default model before it reaches the route', async () => {
  const { db, dir } = openFixtureDb();
  providerRegistry.ensureBootstrapped();
  const originalAnthropicEntry = providerRegistry.get('anthropic');
  try {
    // Corrupt row: provider row IS type 'anthropic' (so it survives the
    // `mp.type = explicitProvider` filter in modelRegistryResolution), but
    // its model_id names an openai-family model — the shape a manual
    // model-admin write or discovery bug leaves behind.
    insertProvider(db, { id: 'anthropic-mismatched-row', type: 'anthropic' });
    insertModel(db, {
      id: 'anthropic-mismatched-row:gpt-4o',
      providerId: 'anthropic-mismatched-row',
      modelId: 'gpt-4o',
      source: 'catalog',
      verificationStatus: 'verified',
    });

    // Patch the anthropic manifest's defaultModel to an alias-suffixed value
    // so the coercion fallback (getDefaultModelForProvider) hands back a
    // dirty id, same failure shape as the registry-row case in the wire-gate test.
    providerRegistry.register(
      { ...originalAnthropicEntry, manifest: { ...originalAnthropicEntry.manifest, defaultModel: 'claude-opus-5@default' } },
      { replace: true },
    );

    const route = await resolveModelSelection('gpt-4o', 'anthropic');

    assert.equal(route.ambiguous, undefined);
    assert.equal(route.coercedFrom, 'gpt-4o');
    assert.equal(route.provider, 'anthropic');
    // THE assertion that fails on revert of the coercion-branch fix: model
    // must be the wire-clean default, not the verbatim manifest value.
    assert.equal(route.model, 'claude-opus-5');
    assert.doesNotMatch(route.model, /@default/);
    assert.equal(route.wireModelSource, 'claude-opus-5@default');
  } finally {
    providerRegistry.register(originalAnthropicEntry, { replace: true });
    closeFixtureDb(dir);
  }
});
