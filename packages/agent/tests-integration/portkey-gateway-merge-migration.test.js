'use strict';

// Migration 63:
// merges duplicate portkey_gateway rows that share the same (host, key)
// identity — e.g. a workspace re-added under a new gateway name instead of
// editing the existing card. Pure data repair, no schema DDL.
//
// Fixture mirrors one duplicate pair: four
// gateway rows, two of which (host B, key KC) are the same credential under
// different names.
//
// One initDb() per file (module scope or before() only): a single
// fresh-install initDb() call gives every scenario below a fully-migrated
// schema (already past migration 63, which is a no-op on an empty table).
// Each scenario then seeds its own pre-merge shape with raw SQL / brain
// helpers and invokes MIGRATIONS[63] directly — the exact function the
// runner would call — rather than rolling PRAGMA user_version back and
// re-opening the db.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain.js');
const createMigrationsModule = require('../brain/migrations.js');

function noop() {}
const migration63 = createMigrationsModule({
  backfillChatMessageParents: noop,
  backfillDefaultBenchmarkProvidersForDb: noop,
  backfillOllamaCodingModelCapabilitiesForDb: noop,
  detectRuleHostHygiene: () => null,
  pruneUnsupportedCloudModelRegistryRowsForDb: noop,
  sweepModelRegistryAnomalies: noop,
  ensureMemorySourceUniqueIndex: noop,
}).MIGRATIONS[63];

const HOST_A = 'https://a.portkey.example.com/v1';
const HOST_B = 'https://b.portkey.example.com/v1';
const KEY_A = 'test-key-A';
const KEY_B = 'test-key-B';
const KEY_C = 'test-key-C';
// Each describe below shares one db (H-4: one initDb() per file), so every
// scenario gets its OWN key fingerprint — reusing KEY_C across describes
// would fold an earlier scenario's surviving rows into a later scenario's
// merge group.
const KEY_D = 'test-key-D';
const KEY_E = 'test-key-E';
const KEY_F = 'test-key-F';

function seedGateway({ id, baseUrl, apiKey, enabled, name }) {
  brain.getDb().prepare(`
    INSERT INTO model_providers (id, name, type, base_url, api_key_encrypted, custom_headers, enabled, updated_at)
    VALUES (?, ?, 'portkey_gateway', ?, ?, '{}', ?, datetime('now'))
  `).run(id, name || id, baseUrl, apiKey === undefined ? null : apiKey, enabled ? 1 : 0);
}

function seedIntegration({ id, gatewayId, slug, vendorType }) {
  brain.upsertModelProvider({
    id,
    name: `${vendorType || 'anthropic'} via ${gatewayId}`,
    type: vendorType || 'anthropic',
    baseUrl: HOST_B,
    apiKeyEncrypted: 'irrelevant',
    customHeaders: JSON.stringify({ 'x-portkey-provider': `@${slug}` }),
    enabled: 1,
  });
  brain.upsertModelRegistryEntry({
    id: `${id}:model-1`,
    providerId: id,
    modelId: 'model-1',
    displayName: 'Model 1',
    source: 'portkey',
    enabled: 1,
  });
  brain.setKv(`portkey_integration:${id}`, JSON.stringify({
    gateway_id: gatewayId,
    slug,
    created_at: '2026-01-01T00:00:00.000Z',
  }));
}

let testDir, dbPath;

before(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mig63-'));
  dbPath = path.join(testDir, 'brain.db');
  brain.initDb(dbPath);
});

after(() => {
  try { brain.closeDb(); } catch (_) { /* expected: teardown may run after the db is already closed */ }
  if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
});

describe('fixture — 4 gateway rows, one duplicate pair', () => {
  const CONTOSO = 'portkey-gateway-contoso-example-dev';
  const S = 'portkey-gateway-example-s-dev';
  const LOSER = 'portkey-gateway-example-dev';
  const SURVIVOR = 'portkey-gateway-example-li-dev';

  let logs;

  before(() => {
    seedGateway({ id: CONTOSO, baseUrl: HOST_A, apiKey: KEY_A, enabled: true });
    seedIntegration({ id: 'anthropic-portkey-contoso', gatewayId: CONTOSO, slug: 'contoso-slug' });

    seedGateway({ id: S, baseUrl: HOST_B, apiKey: KEY_B, enabled: false });

    seedGateway({ id: LOSER, baseUrl: HOST_B, apiKey: KEY_C, enabled: false });

    seedGateway({ id: SURVIVOR, baseUrl: HOST_B, apiKey: KEY_C, enabled: true });
    for (let i = 1; i <= 14; i += 1) {
      seedIntegration({ id: `openai-portkey-li-${i}`, gatewayId: SURVIVOR, slug: `li-slug-${i}` });
    }

    logs = [];
    const origLog = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
    try {
      migration63(brain.getDb());
    } finally {
      console.log = origLog;
    }
  });

  it('drops the loser row and its three kv keys', () => {
    const row = brain.getDb().prepare('SELECT * FROM model_providers WHERE id = ?').get(LOSER);
    assert.equal(row, undefined, 'loser gateway row must be gone');
    assert.equal(brain.getKv(`portkey_gateway:${LOSER}:control_plane_url`), null);
    assert.equal(brain.getKv(`portkey_gateway:${LOSER}:key_scope`), null);
    assert.equal(brain.getKv(`portkey_gateway:${LOSER}:needs_data_plane_url`), null);
  });

  it('leaves the survivor (name, enabled, 14 integrations) unchanged', () => {
    const row = brain.getDb().prepare('SELECT * FROM model_providers WHERE id = ?').get(SURVIVOR);
    assert.ok(row, 'survivor must survive');
    assert.equal(row.enabled, 1);
    const count = brain.getDb().prepare("SELECT key, value FROM kv_store WHERE key LIKE 'portkey_integration:%'").all()
      .filter((r) => {
        try { return JSON.parse(r.value || 'null')?.gateway_id === SURVIVOR; } catch (_) { return false; }
      }).length;
    assert.equal(count, 14);
  });

  it('leaves distinct-key/host rows untouched', () => {
    const rowContoso = brain.getDb().prepare('SELECT * FROM model_providers WHERE id = ?').get(CONTOSO);
    assert.ok(rowContoso, 'distinct-host row must survive');
    const rowS = brain.getDb().prepare('SELECT * FROM model_providers WHERE id = ?').get(S);
    assert.ok(rowS, 'distinct-key row must survive');
    assert.equal(rowS.enabled, 0, 'disabled row must stay disabled');
  });

  it('logs exactly one merge line in the exact shape', () => {
    const mergeLines = logs.filter((l) => l.startsWith('[migration 63] merged'));
    assert.equal(mergeLines.length, 1);
    assert.equal(mergeLines[0], `[migration 63] merged ${LOSER} → ${SURVIVOR} (integrations moved 0, dropped 0)`);
  });
});

describe('slug move vs drop', () => {
  const GW_KEEP = 'portkey-gateway-keep';
  const GW_LOSE = 'portkey-gateway-lose';

  before(() => {
    // Survivor picked by integration count: GW_LOSE has 2 integrations
    // (shared-slug + unique-slug). GW_KEEP has a GENUINE third integration
    // (shared-slug + two keep-only slugs) so it unambiguously wins the
    // ranking on count alone -- no reliance on the enabled/updated_at
    // tiebreakers, which this fixture leaves identical (both enabled:true,
    // both inserted in the same before() with the same datetime('now')).
    seedGateway({ id: GW_KEEP, baseUrl: HOST_B, apiKey: KEY_D, enabled: true });
    seedIntegration({ id: 'anthropic-portkey-keep-shared', gatewayId: GW_KEEP, slug: 'shared-slug' });
    seedIntegration({ id: 'anthropic-portkey-keep-extra', gatewayId: GW_KEEP, slug: 'keep-only-slug' });
    seedIntegration({ id: 'anthropic-portkey-keep-extra2', gatewayId: GW_KEEP, slug: 'keep-only-slug-2' });

    seedGateway({ id: GW_LOSE, baseUrl: HOST_B, apiKey: KEY_D, enabled: true });
    seedIntegration({ id: 'anthropic-portkey-lose-shared', gatewayId: GW_LOSE, slug: 'shared-slug' });
    seedIntegration({ id: 'openai-portkey-lose-unique', gatewayId: GW_LOSE, slug: 'unique-slug' });

    migration63(brain.getDb());
  });

  it('drops the loser integration that collides on slug, with its registry rows and kv', () => {
    const db = brain.getDb();
    const row = db.prepare('SELECT * FROM model_providers WHERE id = ?').get('anthropic-portkey-lose-shared');
    assert.equal(row, undefined, 'colliding loser integration row must be dropped');
    const registryCount = db.prepare('SELECT COUNT(*) AS c FROM model_registry WHERE provider_id = ?').get('anthropic-portkey-lose-shared').c;
    assert.equal(registryCount, 0);
    assert.equal(brain.getKv('portkey_integration:anthropic-portkey-lose-shared'), null);
  });

  it('moves the loser integration whose slug the survivor lacks — kv rewritten, registry intact', () => {
    const db = brain.getDb();
    const row = db.prepare('SELECT * FROM model_providers WHERE id = ?').get('openai-portkey-lose-unique');
    assert.ok(row, 'non-colliding loser integration row must survive');
    const registryCount = db.prepare('SELECT COUNT(*) AS c FROM model_registry WHERE provider_id = ?').get('openai-portkey-lose-unique').c;
    assert.equal(registryCount, 1);
    const kv = JSON.parse(brain.getKv('portkey_integration:openai-portkey-lose-unique'));
    assert.equal(kv.gateway_id, GW_KEEP, 'kv gateway_id must be rewritten to the survivor');
    assert.equal(kv.slug, 'unique-slug');
  });

  it("leaves the survivor's own shared-slug integration untouched", () => {
    const db = brain.getDb();
    const row = db.prepare('SELECT * FROM model_providers WHERE id = ?').get('anthropic-portkey-keep-shared');
    assert.ok(row, 'survivor own integration must survive');
    const registryCount = db.prepare('SELECT COUNT(*) AS c FROM model_registry WHERE provider_id = ?').get('anthropic-portkey-keep-shared').c;
    assert.equal(registryCount, 1);
  });

  it('the loser gateway row itself is gone', () => {
    const row = brain.getDb().prepare('SELECT * FROM model_providers WHERE id = ?').get(GW_LOSE);
    assert.equal(row, undefined);
  });
});

describe('idempotent re-run', () => {
  const GW_KEEP = 'portkey-gateway-idem-keep';
  const GW_LOSE = 'portkey-gateway-idem-lose';

  before(() => {
    seedGateway({ id: GW_KEEP, baseUrl: HOST_B, apiKey: KEY_E, enabled: true });
    seedIntegration({ id: 'anthropic-portkey-idem-keep', gatewayId: GW_KEEP, slug: 'idem-slug' });

    seedGateway({ id: GW_LOSE, baseUrl: HOST_B, apiKey: KEY_E, enabled: false });

    migration63(brain.getDb());
  });

  it('calling the migration function again is a no-op (same row counts, kv identical)', () => {
    const db = brain.getDb();
    const providerCountBefore = db.prepare('SELECT COUNT(*) AS c FROM model_providers').get().c;
    const kvCountBefore = db.prepare('SELECT COUNT(*) AS c FROM kv_store').get().c;
    const survivorKvBefore = brain.getKv('portkey_integration:anthropic-portkey-idem-keep');

    migration63(db);

    const providerCountAfter = db.prepare('SELECT COUNT(*) AS c FROM model_providers').get().c;
    const kvCountAfter = db.prepare('SELECT COUNT(*) AS c FROM kv_store').get().c;
    assert.equal(providerCountAfter, providerCountBefore);
    assert.equal(kvCountAfter, kvCountBefore);

    const survivorRow = db.prepare('SELECT * FROM model_providers WHERE id = ?').get(GW_KEEP);
    assert.ok(survivorRow, 'survivor row must still be present');
    assert.equal(brain.getKv('portkey_integration:anthropic-portkey-idem-keep'), survivorKvBefore);
  });
});

describe('two rows sharing a non-normalisable base_url are never merged', () => {
  // portkeyHostKey() requires https -- a bare http:// base_url throws. Two
  // such rows, even with the identical api key, must NOT collide into one
  // group: the runtime's own identity check
  // (_findPortkeyGatewayByCredential, http/model-admin.js:1383-1398) treats
  // them as distinct, so the migration must too.
  const HTTP_1 = 'portkey-gateway-http-1';
  const HTTP_2 = 'portkey-gateway-http-2';

  before(() => {
    seedGateway({ id: HTTP_1, baseUrl: 'http://gw.test/v1', apiKey: KEY_F, enabled: true });
    seedGateway({ id: HTTP_2, baseUrl: 'http://gw.test/v1', apiKey: KEY_F, enabled: true });
    migration63(brain.getDb());
  });

  it('both rows survive intact', () => {
    const db = brain.getDb();
    assert.ok(db.prepare('SELECT * FROM model_providers WHERE id = ?').get(HTTP_1), 'first http row must survive');
    assert.ok(db.prepare('SELECT * FROM model_providers WHERE id = ?').get(HTTP_2), 'second http row must survive');
  });
});

describe('two same-host rows with a NULL key are never merged', () => {
  const NULLKEY_1 = 'portkey-gateway-nullkey-1';
  const NULLKEY_2 = 'portkey-gateway-nullkey-2';

  before(() => {
    seedGateway({ id: NULLKEY_1, baseUrl: HOST_A, apiKey: null, enabled: true });
    seedGateway({ id: NULLKEY_2, baseUrl: HOST_A, apiKey: null, enabled: true });
    migration63(brain.getDb());
  });

  it('both rows survive intact', () => {
    const db = brain.getDb();
    assert.ok(db.prepare('SELECT * FROM model_providers WHERE id = ?').get(NULLKEY_1), 'first null-key row must survive');
    assert.ok(db.prepare('SELECT * FROM model_providers WHERE id = ?').get(NULLKEY_2), 'second null-key row must survive');
  });
});

describe('a 3-row group never lands two rows on the same survivor slug', () => {
  const SURVIVOR3 = 'portkey-gateway-3row-survivor';
  const LOSER_A = 'portkey-gateway-3row-loser-a';
  const LOSER_B = 'portkey-gateway-3row-loser-b';
  const KEY_3ROW = 'test-key-3row';

  before(() => {
    // Survivor unambiguously wins on integration count (2 vs 1 vs 1).
    // Losers A and B tie on count -- enabled DESC breaks the tie so A is
    // processed before B, which is what makes the outcome ("A moved, B
    // dropped") deterministic rather than order-dependent.
    seedGateway({ id: SURVIVOR3, baseUrl: HOST_B, apiKey: KEY_3ROW, enabled: true });
    seedIntegration({ id: 'anthropic-portkey-3row-survivor-1', gatewayId: SURVIVOR3, slug: 'survivor-slug-1' });
    seedIntegration({ id: 'anthropic-portkey-3row-survivor-2', gatewayId: SURVIVOR3, slug: 'survivor-slug-2' });

    seedGateway({ id: LOSER_A, baseUrl: HOST_B, apiKey: KEY_3ROW, enabled: true });
    seedIntegration({ id: 'anthropic-portkey-3row-loser-a', gatewayId: LOSER_A, slug: 'contested-slug' });

    seedGateway({ id: LOSER_B, baseUrl: HOST_B, apiKey: KEY_3ROW, enabled: false });
    seedIntegration({ id: 'anthropic-portkey-3row-loser-b', gatewayId: LOSER_B, slug: 'contested-slug' });

    migration63(brain.getDb());
  });

  it('exactly one row for the contested slug remains, owned by the survivor', () => {
    const db = brain.getDb();
    const rowA = db.prepare('SELECT * FROM model_providers WHERE id = ?').get('anthropic-portkey-3row-loser-a');
    const rowB = db.prepare('SELECT * FROM model_providers WHERE id = ?').get('anthropic-portkey-3row-loser-b');
    assert.ok(rowA, 'loser A (processed first, no collision yet) must survive -- moved');
    assert.equal(rowB, undefined, 'loser B (processed second, collides with the now-moved A) must be dropped');

    const kvA = JSON.parse(brain.getKv('portkey_integration:anthropic-portkey-3row-loser-a'));
    assert.equal(kvA.gateway_id, SURVIVOR3, "loser A's kv gateway_id must be rewritten to the survivor");
    assert.equal(brain.getKv('portkey_integration:anthropic-portkey-3row-loser-b'), null, "loser B's kv must be deleted");

    const registryCountB = db.prepare('SELECT COUNT(*) AS c FROM model_registry WHERE provider_id = ?').get('anthropic-portkey-3row-loser-b').c;
    assert.equal(registryCountB, 0, "loser B's registry rows must be deleted");

    const contestedCount = db.prepare("SELECT key, value FROM kv_store WHERE key LIKE 'portkey_integration:%'").all()
      .filter((r) => {
        try { return JSON.parse(r.value || 'null')?.slug === 'contested-slug' && JSON.parse(r.value).gateway_id === SURVIVOR3; } catch (_) { return false; }
      }).length;
    assert.equal(contestedCount, 1, 'exactly one integration row for the contested slug must point at the survivor');
  });
});

describe('model_registry rows pinned directly to the loser GATEWAY id are deleted', () => {
  const GW_KEEP2 = 'portkey-gateway-registry-keep';
  const GW_LOSE2 = 'portkey-gateway-registry-lose';

  before(() => {
    seedGateway({ id: GW_KEEP2, baseUrl: HOST_B, apiKey: 'test-key-registry', enabled: true });
    seedIntegration({ id: 'anthropic-portkey-registry-keep', gatewayId: GW_KEEP2, slug: 'registry-keep-slug' });

    seedGateway({ id: GW_LOSE2, baseUrl: HOST_B, apiKey: 'test-key-registry', enabled: false });
    // A pre-62 shape: a model_registry row pinned directly to the GATEWAY
    // row id itself, not to a separate integration row.
    brain.upsertModelRegistryEntry({
      id: `${GW_LOSE2}:legacy-model`,
      providerId: GW_LOSE2,
      modelId: 'legacy-model',
      displayName: 'Legacy Model',
      source: 'portkey',
      enabled: 1,
    });

    migration63(brain.getDb());
  });

  it("the loser gateway's own model_registry rows are gone, not orphaned", () => {
    const db = brain.getDb();
    const registryCount = db.prepare('SELECT COUNT(*) AS c FROM model_registry WHERE provider_id = ?').get(GW_LOSE2).c;
    assert.equal(registryCount, 0);
  });
});

describe('SCHEMA_VERSION', () => {
  it('a fresh install lands at the live SCHEMA_VERSION (past migration 63)', () => {
    assert.equal(brain.getDb().pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
    assert.ok(brain.SCHEMA_VERSION >= 63, `expected SCHEMA_VERSION >= 63, got ${brain.SCHEMA_VERSION}`);
  });
});
