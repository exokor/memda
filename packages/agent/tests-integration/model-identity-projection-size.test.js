'use strict';

// The grouped identity projection's size pin: GET
// /api/models/identity?projection=grouped on a live-scale fixture (many rows /
// identities across many providers), reused via
// tests-integration/fixtures/identity-live-scale.js's generateLiveScaleIdentityFixtureRows(),
// must encode under 786,432 B (75% of the 1 MiB read-pool cap) on the
// ENCODED IPC ENVELOPE -- never the raw response JSON (the rule: an
// earlier regression re-escaped the body a second time and blew the cap even
// though the body itself measured under it). A fully-expanded grouped feed
// cannot fit every identity's routes in any field shape, so the UNFILTERED
// response is a per-identity SUMMARY (no `routes[]`) and never needs to
// truncate, and any filter (maker/family/q/identity_id) switches to full
// `routes[]` on a narrowed, small result set. This test prints the measured
// bytes and asserts invariants only, never a baseline diff.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let brain;
let testDir;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  brain = require('../brain.js');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
});

function openFixtureDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-identity-size-'));
  brain.closeDb(true);
  brain.initDb(path.join(testDir, 'brain.db'));
  return brain.getDb();
}

function closeFixtureDb() {
  brain.closeDb(true);
  if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  testDir = undefined;
}

// Seeds providers/registry/identity/map tables directly from the pure
// generator's row data -- bypasses the grammar pass (the golden
// corpus already covers grammar correctness; this fixture is about payload
// size, not parse correctness) but exercises the REAL GET handler, the REAL
// store query, and the REAL circuit-breaker/servable resolution end to end.
function seedLiveScaleIdentityFixture(db) {
  const { generateLiveScaleIdentityFixtureRows } = require('./fixtures/identity-live-scale');
  const { rows, providerCount } = generateLiveScaleIdentityFixtureRows();

  const providerIds = new Set(rows.map((row) => row.provider_id));
  assert.equal(providerIds.size, providerCount);
  const insertProvider = db.prepare(`
    INSERT INTO model_providers (id, name, type, base_url, enabled) VALUES (?, ?, ?, ?, 1)
  `);
  const insertModel = db.prepare(`
    INSERT INTO model_registry (id, provider_id, model_id, display_name, enabled) VALUES (?, ?, ?, ?, 1)
  `);
  const insertIdentity = db.prepare(`
    INSERT INTO model_identity (identity_id, maker, family, version, tier, display_name, external_ids_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)
    ON CONFLICT(identity_id) DO NOTHING
  `);
  const insertMapRow = db.prepare(`
    INSERT INTO model_identity_map
      (registry_id, identity_id, kind, variant, revision, region, packaging, grammar, confidence, status, source_kind, source_ref, retrieved_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, '', 'fixture', ?, ?, 'grammar', '', ?, ?)
  `);

  const now = new Date().toISOString();
  const seededProviders = new Set();
  const seededIdentities = new Set();
  const insertAll = db.transaction((fixtureRows) => {
    for (const row of fixtureRows) {
      if (!seededProviders.has(row.provider_id)) {
        insertProvider.run(row.provider_id, row.provider_id, row.provider_type, 'https://api.example.com/v1');
        seededProviders.add(row.provider_id);
      }
      if (!seededIdentities.has(row.identity_id)) {
        insertIdentity.run(row.identity_id, row.maker, row.family, row.version, row.tier, row.identity_id, now, now);
        seededIdentities.add(row.identity_id);
      }
      insertModel.run(row.registry_id, row.provider_id, row.model_id, row.display_name);
      insertMapRow.run(row.registry_id, row.identity_id, row.kind, row.variant, row.revision, row.region, row.confidence, row.status, now, now);
    }
  });
  insertAll(rows);
  return { rows, providerCount };
}

// A fully-expanded grouped feed cannot fit the envelope in any field shape,
// and a half-truncated identity catalog defeats the "one identity feed"
// promise. The UNFILTERED response now returns per-identity SUMMARIES
// (route_count/by_status/provider_types/circuit_summary, no `routes[]`) --
// small by construction, so the invariant is now: the unfiltered summary on this
// same 602-identity/3,964-row fixture stays ≤ 786,432 B AND never
// truncates (catalog_status:'ok', identities.length === 602). Naming ANY
// filter (here: identity_id) switches that one identity to its full
// `routes[]` shape, which -- narrowed to one identity -- stays small too.
test('UNFILTERED projection=grouped returns all 602 identity SUMMARIES, no routes[], well under 786,432 B and never truncated', async () => {
  const db = openFixtureDb();
  try {
    const { rows } = seedLiveScaleIdentityFixture(db);

    const { runModelAdminRequest } = require('../http/model-admin-isolated');
    const { encodeIpcResult } = require('../lib/ipc-result-codec');

    const response = await runModelAdminRequest({ method: 'GET', path: '/api/models/identity?projection=grouped', headers: {}, body: '' });
    assert.equal(response.statusCode, 200);

    const env = encodeIpcResult(response, { maxBytes: 1024 * 1024 });
    // eslint-disable-next-line no-console -- intentional: report the measured envelope bytes
    console.log(`[size-pin] UNFILTERED projection=grouped IPC envelope for ${rows.length} rows / 602 identities: ${env.metrics.resultBytes} bytes`);
    assert.equal(env.overLimit, false, `IPC envelope must stay <= 1 MiB, measured ${env.metrics.resultBytes} bytes`);
    assert.ok(env.metrics.resultBytes <= 786432, `expected <= 786,432 B (75% of the 1 MiB cap), measured ${env.metrics.resultBytes} bytes`);

    assert.equal(response.body.catalog_status, 'ok', 'the unfiltered summary must never need to truncate');
    assert.equal(response.body.truncated, undefined);
    assert.equal(response.body.identities.length, 602);
    assert.equal(response.body.counts.identities, 602);
    assert.equal(response.body.counts.rows, rows.length);
    for (const identity of response.body.identities) {
      assert.equal(Object.prototype.hasOwnProperty.call(identity, 'routes'), false, 'unfiltered identities must not carry routes[]');
      assert.equal(typeof identity.route_count, 'number');
      assert.ok(identity.by_status);
      assert.ok(Array.isArray(identity.provider_types));
      assert.ok(identity.circuit_summary);
    }
  } finally {
    closeFixtureDb();
  }
});

test('a filtered request (identity_id=<one fixture identity>) returns that identity WITH routes[], well under the cap', async () => {
  const db = openFixtureDb();
  try {
    const { rows } = seedLiveScaleIdentityFixture(db);
    const targetIdentityId = rows[0].identity_id;
    const expectedRouteCount = rows.filter((row) => row.identity_id === targetIdentityId).length;

    const { runModelAdminRequest } = require('../http/model-admin-isolated');
    const { encodeIpcResult } = require('../lib/ipc-result-codec');

    const response = await runModelAdminRequest({
      method: 'GET',
      path: `/api/models/identity?projection=grouped&identity_id=${encodeURIComponent(targetIdentityId)}`,
      headers: {},
      body: '',
    });
    assert.equal(response.statusCode, 200);

    const env = encodeIpcResult(response, { maxBytes: 1024 * 1024 });
    // eslint-disable-next-line no-console -- intentional: report the measured envelope bytes
    console.log(`[size-pin] FILTERED (identity_id=${targetIdentityId}) IPC envelope: ${env.metrics.resultBytes} bytes`);
    assert.equal(env.overLimit, false);
    assert.ok(env.metrics.resultBytes < 786432 / 10, `a single-identity filtered response should be a tiny fraction of the cap, measured ${env.metrics.resultBytes} bytes`);

    assert.equal(response.body.catalog_status, 'ok');
    assert.equal(response.body.identities.length, 1);
    assert.equal(response.body.identities[0].identity_id, targetIdentityId);
    assert.equal(response.body.identities[0].routes.length, expectedRouteCount);
    assert.equal(Object.prototype.hasOwnProperty.call(response.body.identities[0], 'route_count'), false, 'a filtered (routes-bearing) identity must not also carry the summary fields');
  } finally {
    closeFixtureDb();
  }
});
