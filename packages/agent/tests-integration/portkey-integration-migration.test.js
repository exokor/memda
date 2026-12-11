'use strict';

// Migration 62 — the
// one-time repair that turns the pre-fix Portkey shape (a shared gateway
// virtual key copied onto fabricated "catalog" rows, any of which the
// preferred-provider ranker could hand to an unrelated vendor's request)
// into the credential-scoped shape: bare gateway credentials + one
// integration row per workspace provider slug.
//
// The three real shapes seeded here:
//   - a contoso-style gateway row whose OWN credential still carries a bare
//     vendor provider header ('anthropic') and a virtual key
//     ('claude-code-abc123') plus metadata — the pre-fix shape the migration must reject
//     going forward (assertBareGatewayHeaders);
//   - a live route row (anthropic-portkey-contoso-test) with identical headers,
//     already carrying 3 registry rows — this is the row a pin must survive
//     migration on, so it keeps its id;
//   - two fabricated "catalog" rows (openai/deepseek) whose headers are the
//     gateway's minus the provider header, with registry rows tagged
//     source='portkey_catalog' — exactly the rows that let the ranker in
//     brain/models.js:104-114 hand an unrelated vendor's request the
//     gateway's Anthropic virtual key;
//   - a personal, unrelated direct row (api key only, no Portkey markers).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain.js');
const { parseCustomHeaders } = require('../llm/portkey');

const GATEWAY_ID = 'portkey-gateway-contoso-test';
const LIVE_ROUTE_ID = 'anthropic-portkey-contoso-test';
const OPENAI_CATALOG_ID = 'openai-portkey-catalog-contoso-test';
const DEEPSEEK_CATALOG_ID = 'deepseek-portkey-catalog-contoso-test';
const PERSONAL_ID = 'anthropic-personal';
const SLUG = 'claude-code-abc123';
const METADATA = JSON.stringify({ _user: 'contoso-test' });
const PRIOR_CREATED_AT = '2026-01-01T00:00:00.000Z';
const PRIOR_LAST_SUCCESS_AT = '2026-09-08T12:00:00.000Z';

function seedPreMigrationShape() {
  // The gateway credential itself, still carrying a bare vendor provider
  // header and a virtual key — the shape assertBareGatewayHeaders now
  // rejects on write. Inserted with raw SQL to bypass that new guard, the
  // same way the real pre-fix data got into a live DB (before the guard
  // existed).
  brain.getDb().prepare(`
    INSERT INTO model_providers (id, name, type, base_url, api_key_encrypted, custom_headers, enabled, updated_at)
    VALUES (?, ?, 'portkey_gateway', ?, ?, ?, 1, datetime('now'))
  `).run(
    GATEWAY_ID,
    'Contoso Portkey',
    'https://api.portkey.ai/v1',
    'gw-api-key',
    JSON.stringify({ 'x-portkey-provider': 'anthropic', 'x-portkey-virtual-key': SLUG, 'x-portkey-metadata': METADATA })
  );

  brain.upsertModelProvider({
    id: LIVE_ROUTE_ID,
    name: 'Anthropic via Portkey',
    type: 'anthropic',
    baseUrl: 'https://api.portkey.ai/v1',
    apiKeyEncrypted: 'gw-api-key',
    customHeaders: JSON.stringify({ 'x-portkey-provider': 'anthropic', 'x-portkey-virtual-key': SLUG, 'x-portkey-metadata': METADATA }),
    enabled: 1,
  });
  for (let i = 1; i <= 3; i += 1) {
    brain.upsertModelRegistryEntry({
      id: `${LIVE_ROUTE_ID}:claude-model-${i}`,
      providerId: LIVE_ROUTE_ID,
      modelId: `claude-model-${i}`,
      displayName: `Claude Model ${i}`,
      source: 'portkey',
      enabled: 1,
    });
  }

  const catalogHeaders = JSON.stringify({ 'x-portkey-virtual-key': SLUG, 'x-portkey-metadata': METADATA });
  brain.upsertModelProvider({
    id: OPENAI_CATALOG_ID,
    name: 'OpenAI catalog',
    type: 'openai',
    baseUrl: 'https://api.portkey.ai/v1',
    apiKeyEncrypted: 'gw-api-key',
    customHeaders: catalogHeaders,
    enabled: 1,
  });
  brain.upsertModelRegistryEntry({
    id: `${OPENAI_CATALOG_ID}:gpt-catalog-model`,
    providerId: OPENAI_CATALOG_ID,
    modelId: 'gpt-catalog-model',
    displayName: 'GPT Catalog Model',
    source: 'portkey_catalog',
    enabled: 1,
  });

  brain.upsertModelProvider({
    id: DEEPSEEK_CATALOG_ID,
    name: 'DeepSeek catalog',
    type: 'deepseek',
    baseUrl: 'https://api.portkey.ai/v1',
    apiKeyEncrypted: 'gw-api-key',
    customHeaders: catalogHeaders,
    enabled: 1,
  });
  brain.upsertModelRegistryEntry({
    id: `${DEEPSEEK_CATALOG_ID}:deepseek-catalog-model`,
    providerId: DEEPSEEK_CATALOG_ID,
    modelId: 'deepseek-catalog-model',
    displayName: 'DeepSeek Catalog Model',
    source: 'portkey_catalog',
    enabled: 1,
  });

  brain.upsertModelProvider({
    id: PERSONAL_ID,
    name: 'Anthropic personal',
    type: 'anthropic',
    apiKeyEncrypted: 'personal-key',
    enabled: 1,
  });

  brain.setProviderRoutePolicy({ type: 'openai', policy: 'portkey' });
  brain.setProviderRoutePolicy({ type: 'anthropic', policy: 'portkey' });

  // A live DB reached here from an EARLIER run of this
  // migration (or from portkey-sync's own upsertIntegrationRow), so the
  // integration kv already carries the sync outcome. Migration 62 used to
  // write {gateway_id, slug, created_at} wholesale, so a SCHEMA_INVARIANTS
  // forced re-run dropped last_success_at/last_error/models_seen and flipped
  // every gateway card to "Not connected" until the next hourly sync.
  brain.setKv(`portkey_integration:${LIVE_ROUTE_ID}`, JSON.stringify({
    gateway_id: GATEWAY_ID,
    slug: SLUG,
    created_at: PRIOR_CREATED_AT,
    last_success_at: PRIOR_LAST_SUCCESS_AT,
    last_error: '',
    models_seen: 3,
  }));
}

describe('migration 62 repairs the fabricated catalog / credential-scoped Portkey shape', () => {
  let testDir, dbPath;

  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mig62-'));
    dbPath = path.join(testDir, 'pre-mig62.db');
    brain.closeDb();
    brain.initDb(dbPath);
    seedPreMigrationShape();
    // Roll user_version back to pre-migration-62 so the next initDb() re-runs it.
    brain.getDb().pragma('user_version = 61');
    brain.closeDb();
  });

  after(() => {
    try { brain.closeDb(); } catch (_) { /* expected: teardown may run after the db is already closed */ }
    if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('runs migration 62 and repairs the shape', () => {
    brain.initDb(dbPath);
    const db = brain.getDb();

    const v = db.pragma('user_version', { simple: true });
    assert.equal(v, brain.SCHEMA_VERSION);

    const catalogRegistryCount = db.prepare("SELECT COUNT(*) AS c FROM model_registry WHERE source = 'portkey_catalog'").get().c;
    assert.equal(catalogRegistryCount, 0);

    const catalogProviderCount = db.prepare("SELECT COUNT(*) AS c FROM model_providers WHERE id LIKE '%-portkey-catalog-%'").get().c;
    assert.equal(catalogProviderCount, 0);

    const gateway = db.prepare('SELECT * FROM model_providers WHERE id = ?').get(GATEWAY_ID);
    assert.ok(gateway, 'gateway row must survive');
    assert.deepEqual(parseCustomHeaders(gateway.custom_headers), { 'x-portkey-metadata': METADATA });

    const liveRoute = db.prepare('SELECT * FROM model_providers WHERE id = ?').get(LIVE_ROUTE_ID);
    assert.ok(liveRoute, 'live route row must keep its id');
    assert.deepEqual(parseCustomHeaders(liveRoute.custom_headers), {
      'x-portkey-provider': `@${SLUG}`,
      'x-portkey-metadata': METADATA,
    });

    const liveRouteRegistryCount = db.prepare('SELECT COUNT(*) AS c FROM model_registry WHERE provider_id = ?').get(LIVE_ROUTE_ID).c;
    assert.equal(liveRouteRegistryCount, 3);

    const integrationKv = brain.getKv(`portkey_integration:${LIVE_ROUTE_ID}`);
    assert.ok(integrationKv, 'kv portkey_integration:<live route id> must exist');
    const parsedIntegrationKv = JSON.parse(integrationKv);
    assert.equal(parsedIntegrationKv.gateway_id, GATEWAY_ID);
    assert.equal(parsedIntegrationKv.slug, SLUG);
    // The prior sync outcome is merged over, never clobbered.
    assert.equal(parsedIntegrationKv.created_at, PRIOR_CREATED_AT);
    assert.equal(parsedIntegrationKv.last_success_at, PRIOR_LAST_SUCCESS_AT);
    assert.equal(parsedIntegrationKv.models_seen, 3);

    assert.equal(brain.getProviderRoutePolicy('openai'), 'auto');
    assert.equal(brain.getProviderRoutePolicy('anthropic'), 'portkey');

    const controlPlaneUrl = brain.getKv(`portkey_gateway:${GATEWAY_ID}:control_plane_url`);
    assert.equal(controlPlaneUrl, 'https://api.portkey.ai/v1');

    const tableExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'model_route_groups'").get();
    assert.ok(tableExists, 'model_route_groups table must exist');
  });

  it('running the migration again (re-open) is a no-op (idempotent)', () => {
    brain.closeDb();
    brain.initDb(dbPath);
    const db = brain.getDb();

    const v = db.pragma('user_version', { simple: true });
    assert.equal(v, brain.SCHEMA_VERSION);

    const gateway = db.prepare('SELECT * FROM model_providers WHERE id = ?').get(GATEWAY_ID);
    assert.deepEqual(parseCustomHeaders(gateway.custom_headers), { 'x-portkey-metadata': METADATA });

    const liveRoute = db.prepare('SELECT * FROM model_providers WHERE id = ?').get(LIVE_ROUTE_ID);
    assert.deepEqual(parseCustomHeaders(liveRoute.custom_headers), {
      'x-portkey-provider': `@${SLUG}`,
      'x-portkey-metadata': METADATA,
    });

    const liveRouteRegistryCount = db.prepare('SELECT COUNT(*) AS c FROM model_registry WHERE provider_id = ?').get(LIVE_ROUTE_ID).c;
    assert.equal(liveRouteRegistryCount, 3);

    const providerCount = db.prepare('SELECT COUNT(*) AS c FROM model_providers WHERE id LIKE ?').get('portkey-int-%').c;
    assert.equal(providerCount, 0, 'no new portkey-int-* row should be created a second time either');

    // And the sync outcome still survives the re-open.
    const parsedIntegrationKv = JSON.parse(brain.getKv(`portkey_integration:${LIVE_ROUTE_ID}`));
    assert.equal(parsedIntegrationKv.created_at, PRIOR_CREATED_AT);
    assert.equal(parsedIntegrationKv.last_success_at, PRIOR_LAST_SUCCESS_AT);
    assert.equal(parsedIntegrationKv.models_seen, 3);
  });
});

describe('upsertModelProvider rejects a non-bare portkey_gateway credential', () => {
  let testDir;

  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mig62-guard-'));
    brain.closeDb();
    brain.initDb(path.join(testDir, 'guard.db'));
  });

  after(() => {
    try { brain.closeDb(); } catch (_) { /* expected: teardown may run after the db is already closed */ }
    if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('throws gateway_credential_not_bare for a virtual-key-carrying gateway row', () => {
    assert.throws(
      () => brain.upsertModelProvider({
        id: 'portkey-gateway-guard-test',
        name: 'Guard Test Gateway',
        type: 'portkey_gateway',
        customHeaders: JSON.stringify({ 'x-portkey-api-key': 'k', 'x-portkey-virtual-key': 'v' }),
      }),
      (err) => {
        assert.equal(err.code, 'gateway_credential_not_bare');
        return true;
      }
    );
  });
});

// Gateway-suffix matching
// must be EXACT (`${type}-portkey-${gatewaySuffix}`), not endsWith — an
// endsWith match would let gateway suffix 'x-contoso' also satisfy a route row
// that actually belongs to gateway suffix 'contoso' (both produce a trailing
// '-portkey-contoso' substring). Two gateways whose suffixes are literal
// substrings of one another ('contoso' and 'x-contoso') is the sharpest fixture for
// this: if migration 62 ever fell back to endsWith, the 'anthropic-portkey-contoso'
// route row could be mis-attributed to the 'x-contoso' gateway (or vice versa)
// and converted to the WRONG slug.
describe('migration 62 matches each live route row to its own gateway, not a suffix-superset sibling', () => {
  let testDir, dbPath;
  const GW_CONTOSO = 'portkey-gateway-contoso';
  const GW_X_CONTOSO = 'portkey-gateway-x-contoso';
  const ROUTE_CONTOSO = 'anthropic-portkey-contoso';
  const ROUTE_X_CONTOSO = 'anthropic-portkey-x-contoso';
  const SLUG_CONTOSO = 'claude-code-contoso-slug';
  const SLUG_X_CONTOSO = 'claude-code-x-contoso-slug';

  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mig62-suffix-'));
    dbPath = path.join(testDir, 'pre-mig62-suffix.db');
    brain.closeDb();
    brain.initDb(dbPath);

    for (const [gwId, slug] of [[GW_CONTOSO, SLUG_CONTOSO], [GW_X_CONTOSO, SLUG_X_CONTOSO]]) {
      brain.getDb().prepare(`
        INSERT INTO model_providers (id, name, type, base_url, api_key_encrypted, custom_headers, enabled, updated_at)
        VALUES (?, ?, 'portkey_gateway', ?, ?, ?, 1, datetime('now'))
      `).run(gwId, `Gateway ${gwId}`, 'https://api.portkey.ai/v1', `${gwId}-api-key`, JSON.stringify({ 'x-portkey-provider': 'anthropic', 'x-portkey-virtual-key': slug }));
    }

    brain.upsertModelProvider({
      id: ROUTE_CONTOSO,
      name: 'Anthropic via contoso',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: `${GW_CONTOSO}-api-key`,
      customHeaders: JSON.stringify({ 'x-portkey-provider': 'anthropic', 'x-portkey-virtual-key': SLUG_CONTOSO }),
      enabled: 1,
    });
    brain.upsertModelProvider({
      id: ROUTE_X_CONTOSO,
      name: 'Anthropic via x-contoso',
      type: 'anthropic',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: `${GW_X_CONTOSO}-api-key`,
      customHeaders: JSON.stringify({ 'x-portkey-provider': 'anthropic', 'x-portkey-virtual-key': SLUG_X_CONTOSO }),
      enabled: 1,
    });

    brain.getDb().pragma('user_version = 61');
    brain.closeDb();
  });

  after(() => {
    try { brain.closeDb(); } catch (_) { /* expected: teardown may run after the db is already closed */ }
    if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('each route row is converted with its OWN gateway slug, never the suffix-superset sibling\'s', () => {
    brain.initDb(dbPath);
    const db = brain.getDb();

    const routeContoso = db.prepare('SELECT * FROM model_providers WHERE id = ?').get(ROUTE_CONTOSO);
    assert.deepEqual(parseCustomHeaders(routeContoso.custom_headers), { 'x-portkey-provider': `@${SLUG_CONTOSO}` });

    const routeXContoso = db.prepare('SELECT * FROM model_providers WHERE id = ?').get(ROUTE_X_CONTOSO);
    assert.deepEqual(parseCustomHeaders(routeXContoso.custom_headers), { 'x-portkey-provider': `@${SLUG_X_CONTOSO}` });

    const kvContoso = JSON.parse(brain.getKv(`portkey_integration:${ROUTE_CONTOSO}`));
    assert.equal(kvContoso.gateway_id, GW_CONTOSO);
    assert.equal(kvContoso.slug, SLUG_CONTOSO);

    const kvXContoso = JSON.parse(brain.getKv(`portkey_integration:${ROUTE_X_CONTOSO}`));
    assert.equal(kvXContoso.gateway_id, GW_X_CONTOSO);
    assert.equal(kvXContoso.slug, SLUG_X_CONTOSO);
  });
});

// Migration 67 adds model_routing_policies.inputs_generation (NULL default,
// forcing a one-time regenerate-on-read repair) and does the one-shot
// sweep of orphan portkey_gateway:<id>:*  kv rows whose <id> no longer names a
// model_providers row.
describe('migration 67: inputs_generation column + orphan portkey_gateway:*:* kv sweep', () => {
  let testDir, dbPath;
  const SURVIVING_GATEWAY_ID = 'portkey-gateway-survives';
  const ORPHAN_GATEWAY_ID = 'portkey-gateway-orphaned';

  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mig67-'));
    dbPath = path.join(testDir, 'pre-mig67.db');
    brain.closeDb();
    brain.initDb(dbPath);

    // A real gateway row -- its side-car kv must survive the sweep.
    brain.getDb().prepare(`
      INSERT INTO model_providers (id, name, type, base_url, api_key_encrypted, custom_headers, enabled, updated_at)
      VALUES (?, ?, 'portkey_gateway', ?, ?, '{}', 1, datetime('now'))
    `).run(SURVIVING_GATEWAY_ID, 'Surviving Gateway', 'https://api.portkey.ai/v1', 'gw-key');
    brain.setKv(`portkey_gateway:${SURVIVING_GATEWAY_ID}:control_plane_url`, 'https://api.portkey.ai/v1');
    brain.setKv(`portkey_gateway:${SURVIVING_GATEWAY_ID}:key_scope`, JSON.stringify({ can_list_providers: true }));

    // Side-car kv for a gateway id that no longer has a model_providers
    // row -- left behind by a provider delete that predates the generation
    // bump on deleteModelProvider.
    brain.setKv(`portkey_gateway:${ORPHAN_GATEWAY_ID}:control_plane_url`, 'https://api.portkey.ai/v1');
    brain.setKv(`portkey_gateway:${ORPHAN_GATEWAY_ID}:needs_data_plane_url`, '1');
    brain.setKv(`portkey_gateway:${ORPHAN_GATEWAY_ID}:key_scope`, JSON.stringify({ can_list_providers: false }));

    // A pre-existing routing policy row -- migration 67 must not set inputs_generation.
    brain.updateModelRoutingPolicy('default', {}); // creates the row (reads no longer do)

    brain.getDb().pragma('user_version = 63');
    brain.closeDb();
  });

  after(() => {
    try { brain.closeDb(); } catch (_) { /* expected: teardown may run after the db is already closed */ }
    if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('lands PRAGMA user_version at the live SCHEMA_VERSION (>= 67)', () => {
    brain.initDb(dbPath);
    assert.equal(brain.getDb().pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
    assert.ok(brain.SCHEMA_VERSION >= 67);
  });

  it('leaves inputs_generation NULL on a pre-existing policy row', () => {
    brain.initDb(dbPath);
    const row = brain.getDb().prepare('SELECT inputs_generation FROM model_routing_policies WHERE id = ?').get('default');
    assert.ok(row, 'the pre-existing policy row must survive the migration');
    assert.equal(row.inputs_generation, null);
    assert.equal(brain.getModelRoutingPolicy('default').policy.seeded_at, null, 'no effective rows -> migration 77 does not stamp seeded_at');
  });

  it('deletes orphan portkey_gateway:*:* kv for an id with no model_providers row', () => {
    brain.initDb(dbPath);
    assert.equal(brain.getKv(`portkey_gateway:${ORPHAN_GATEWAY_ID}:control_plane_url`), null);
    assert.equal(brain.getKv(`portkey_gateway:${ORPHAN_GATEWAY_ID}:needs_data_plane_url`), null);
    assert.equal(brain.getKv(`portkey_gateway:${ORPHAN_GATEWAY_ID}:key_scope`), null);
  });

  it('keeps portkey_gateway:*:* kv for an existing gateway row', () => {
    brain.initDb(dbPath);
    assert.equal(brain.getKv(`portkey_gateway:${SURVIVING_GATEWAY_ID}:control_plane_url`), 'https://api.portkey.ai/v1');
    assert.deepEqual(JSON.parse(brain.getKv(`portkey_gateway:${SURVIVING_GATEWAY_ID}:key_scope`)), { can_list_providers: true });
  });

  it('fallback-seed-once: migration 77 leaves an empty list unseeded; the first owner seed fills it, and a read never regenerates', () => {
    brain.initDb(dbPath);
    brain.getDb().prepare('DELETE FROM model_registry').run();
    brain.getDb().prepare('DELETE FROM model_providers').run();
    brain.upsertModelProvider({ id: 'ollama-local', name: 'Ollama', type: 'ollama', apiKeyEncrypted: '', enabled: 1 });
    brain.upsertModelRegistryEntry({
      id: 'ollama-local:m1', providerId: 'ollama-local', modelId: 'm1', displayName: 'm1', capabilities: ['chat'], enabled: 1,
    });
    brain.setDefaultProviderSelection({ type: 'ollama', requestedModel: 'm1', targetModel: 'm1' });

    const { getFallbackPolicy, getPersistedRoutingPolicy, seedFallbackRoutes } = require('../llm/routing-policy');
    const before = brain.getModelRoutingPolicy('default');
    assert.equal(before.policy.seeded_at, null, 'the empty list migrated to "unseeded"');

    const preview = getPersistedRoutingPolicy({ brain, env: {}, isCliAvailable: () => false });
    assert.equal(preview.seeded, false);
    assert.equal(preview.chain[0].provider_type, 'ollama', 'the unseeded read is a computed preview');
    assert.equal(brain.getModelRoutingPolicy('default').routes.effective.length, 0, 'a read writes nothing');

    seedFallbackRoutes({ brain, env: {}, isCliAvailable: () => false });
    const after = brain.getModelRoutingPolicy('default');
    assert.ok(after.policy.seeded_at, 'the owner seed stamps seeded_at');
    assert.equal(getFallbackPolicy({ brain, env: {}, isCliAvailable: () => false }).seeded, true);
  });
});
