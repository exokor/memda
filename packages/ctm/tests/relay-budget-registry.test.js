'use strict';

// @test-inputs: ../lib/relay-budget-registry.js
//
// The FEATURE registry. Pure data plus two lookups, so
// every assertion here is unit-level — no socket, no data dir, no clock. Every host, peer id and path
// is SYNTHETIC.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const registry = require('../lib/relay-budget-registry');

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

/** The frozen rows, as `feature -> { class, relay, dailyBytes? }`. */
const EXPECTED = {
  'box-replica': { class: 'bulk', relay: 'never' },
  'conversation-replica': { class: 'bulk', relay: 'never' },
  'memory-join': { class: 'bulk', relay: 'never' },
  'memory-sync': { class: 'background', relay: 'budget', dailyBytes: 512 * MiB },
  'population-data': { class: 'bulk', relay: 'never' },
  'population-history': { class: 'bulk', relay: 'never' },
  'pool-config': { class: 'control', relay: 'never' },
  'pool-credentials': { class: 'control', relay: 'never' },
  'hub-bridge:landing.forward': { class: 'bulk', relay: 'budget', dailyBytes: 2 * GiB },
  'hub-bridge:fs.put': { class: 'bulk', relay: 'budget', dailyBytes: 1 * GiB },
  'hub-bridge': { class: 'interactive', relay: 'allow' },
  'session-forward': { class: 'interactive', relay: 'allow' },
  'probe-': { class: 'control', relay: 'budget', dailyBytes: 128 * MiB },
  'peer-path:': { class: 'control', relay: 'budget', dailyBytes: 128 * MiB },
  'sync-manifest': { class: 'control', relay: 'budget', dailyBytes: 128 * MiB },
  unspecified: { class: 'background', relay: 'budget', dailyBytes: 256 * MiB },
  // Interactive-only rows (no dial purpose of their own).
  'viewer-ws': { class: 'interactive', relay: 'allow' },
  'ingress-other': { class: 'interactive', relay: 'allow' },
};

describe('the feature table', () => {
  test('every row is present with its class, relay policy and daily budget', () => {
    const byName = new Map(registry.FEATURES.map((row) => [row.feature, row]));
    for (const [feature, expected] of Object.entries(EXPECTED)) {
      const row = byName.get(feature);
      assert.ok(row, `the table names ${feature}`);
      assert.equal(row.class, expected.class, `${feature} class`);
      assert.equal(row.relay, expected.relay, `${feature} relay`);
      if (expected.dailyBytes === undefined) {
        assert.equal(row.dailyBytes, undefined, `${feature} carries no dailyBytes`);
      } else {
        assert.equal(row.dailyBytes, expected.dailyBytes, `${feature} dailyBytes`);
      }
      assert.equal(typeof row.reason, 'string', `${feature} carries a reason`);
      assert.ok(row.reason.length > 0, `${feature} reason is not empty`);
    }
    assert.equal(registry.FEATURES.length, Object.keys(EXPECTED).length, 'no unnamed row and no duplicate');
    assert.ok(Object.isFrozen(registry.FEATURES), 'the table is frozen');
    for (const row of registry.FEATURES) assert.ok(Object.isFrozen(row), `${row.feature} is frozen`);
  });

  test('no two rows share a feature name — a duplicate would silently shadow the shorter one', () => {
    const names = registry.FEATURES.map((row) => row.feature);
    const duplicates = names.filter((name, index) => names.indexOf(name) !== index);
    assert.deepEqual(duplicates, [], `duplicate feature row(s): ${duplicates.join(', ')}`);
    for (const name of names) assert.equal(registry.featureByName(name), registry.FEATURES[names.indexOf(name)], `${name} resolves to its one row`);
  });

  test('every bulk row is relay never or budget, and carries a reason', () => {
    for (const row of registry.FEATURES.filter((r) => r.class === 'bulk')) {
      assert.ok(row.relay === 'never' || row.relay === 'budget', `${row.feature} may not relay freely`);
      assert.ok(row.reason && row.reason.length > 0, `${row.feature} carries a reason`);
    }
  });

  test('a bulk row that may relay freely is refused at load, with the offending row named', () => {
    assert.throws(
      () => registry.validateFeatures([{ feature: 'bulk-fixture', class: 'bulk', relay: 'allow', reason: 'synthetic' }]),
      /bulk-fixture must be relay never or budget, not allow/,
    );
    assert.throws(
      () => registry.validateFeatures([{ feature: 'bulk-fixture', class: 'bulk', relay: 'never' }]),
      /bulk-fixture must carry a reason/,
    );
    assert.throws(
      () => registry.validateFeatures([{ feature: 'budget-fixture', class: 'control', relay: 'budget' }]),
      /budget-fixture needs a positive dailyBytes/,
    );
    assert.throws(
      () => registry.validateFeatures([{ feature: 'class-fixture', class: 'nonsense', relay: 'allow', reason: 'synthetic' }]),
      /class-fixture has class nonsense/,
    );
    // A well-formed bulk row (never, with a reason) validates.
    assert.doesNotThrow(() => registry.validateFeatures([{ feature: 'ok-fixture', class: 'bulk', relay: 'never', reason: 'synthetic' }]));
  });
});

describe('featureForPurpose — a dial purpose resolves to its feature', () => {
  test('an exact purpose resolves, and an op-bearing purpose resolves to the longest prefix', () => {
    assert.equal(registry.featureForPurpose('box-replica').feature, 'box-replica');
    assert.equal(registry.featureForPurpose('hub-bridge:landing.forward').feature, 'hub-bridge:landing.forward');
    assert.equal(registry.featureForPurpose('hub-bridge:fs.put').feature, 'hub-bridge:fs.put');
    // A colon-suffixed op the table does not name falls back to the generic interactive row, never to
    // `unspecified` — the prefix rule is what keeps an unlisted hub-bridge op interactive.
    assert.equal(registry.featureForPurpose('hub-bridge:exec').feature, 'hub-bridge');
    assert.equal(registry.featureForPurpose('session-forward:open').feature, 'session-forward');
    assert.equal(registry.featureForPurpose('probe-latency').feature, 'probe-');
    assert.equal(registry.featureForPurpose('peer-path:walk').feature, 'peer-path:');
    assert.equal(registry.featureForPurpose('sync-manifest').feature, 'sync-manifest');
    assert.equal(registry.featureForPurpose('memory-sync').feature, 'memory-sync');
  });

  test('the transport\'s own purpose fold (dots to dashes) still reaches the op-bearing rows', () => {
    // lib/peer-transport `_purposeOf` turns every run outside [a-z0-9:-] into '-', so the hub-bridge op
    // `landing.forward` arrives as `hub-bridge:landing-forward`. Both spellings must reach the row, or
    // the 2 GiB landing cap would never apply on the sender.
    assert.equal(registry.featureForPurpose('hub-bridge:landing-forward').feature, 'hub-bridge:landing.forward');
    assert.equal(registry.featureForPurpose('hub-bridge:fs-put').feature, 'hub-bridge:fs.put');
    assert.equal(registry.featureForPurpose('hub-bridge:landing-forward').dailyBytes, 2 * GiB);
  });

  test('an empty, missing or unrecognised purpose reads the `unspecified` safety net', () => {
    for (const value of [undefined, null, '', '   ', 'not-a-registered-feature']) {
      assert.equal(registry.featureForPurpose(value).feature, 'unspecified', `${String(value)}`);
    }
    assert.equal(registry.featureForPurpose('unspecified').relay, 'budget');
  });

  test('case and surrounding space never change the row', () => {
    assert.equal(registry.featureForPurpose('  BOX-REPLICA  ').feature, 'box-replica');
    assert.equal(registry.featureForPurpose('Hub-Bridge:FS.Put').feature, 'hub-bridge:fs.put');
  });
});

describe('featureForIngressRoute — one ingress request resolves to its feature', () => {
  test('the box-replica prefix, the memory-sync family and the memory-join family each resolve', () => {
    assert.equal(registry.featureForIngressRoute('POST', '/api/pool/replica/v1/begin').feature, 'box-replica');
    assert.equal(registry.featureForIngressRoute('POST', '/api/pool/replica/v1/pages').relay, 'never');
    for (const path of ['/api/sync/brain/v2/vector', '/api/sync/brain/v2/changes', '/api/sync/brain/v2/apply', '/api/sync/brain/v2/digest']) {
      assert.equal(registry.featureForIngressRoute('POST', path).feature, 'memory-sync', path);
    }
    assert.equal(registry.featureForIngressRoute('GET', '/api/sync/brain/v2/vector?table=synthetic').feature, 'memory-sync', 'query string ignored');
    for (const path of [
      '/api/memda/sync/v2/join/snapshot',
      '/api/sync/brain/v2/join/chunk',
      '/api/sync/brain/v2/join/transfer',
      '/api/sync/brain/v2/join/import',
      '/api/sync/brain/v2/join/status',
    ]) {
      const row = registry.featureForIngressRoute('POST', path);
      assert.equal(row.feature, 'memory-join', path);
      assert.equal(row.relay, 'never', path);
    }
  });

  test('the population and hub-bridge prefixes resolve, and the upgrade is viewer-ws', () => {
    assert.equal(registry.featureForIngressRoute('POST', '/api/sync/conversation/v2/pages').feature, 'population-data');
    assert.equal(registry.featureForIngressRoute('POST', '/api/hub-bridge/landing-forward').feature, 'hub-bridge');
    assert.equal(registry.featureForIngressRoute('POST', '/api/hub-bridge/landing-forward').relay, 'allow');
    assert.equal(registry.featureForIngressRoute('GET', '/socket', true).feature, 'viewer-ws');
    assert.equal(registry.featureForIngressRoute('GET', '/socket', true).relay, 'allow');
  });

  test('no bulk route resolves to the dial-only `unspecified` safety net', () => {
    // `unspecified` exists for a SENDER dial that declares nothing; every ingress route must land on a
    // real bulk-family row, never on that dial safety net.
    const routes = [
      ['POST', '/api/pool/replica/v1/begin'],
      ['POST', '/api/sync/brain/v2/changes'],
      ['POST', '/api/sync/brain/v2/join/chunk'],
      ['GET', '/api/memda/sync/v2/join/snapshot'],
      ['POST', '/api/sync/conversation/v2/pages'],
      ['POST', '/api/hub-bridge/landing-forward'],
      ['GET', '/api/machine/manifest'],
      ['GET', '/socket', true],
      [undefined, undefined],
    ];
    for (const [method, routePath, upgrade] of routes) {
      const row = registry.featureForIngressRoute(method, routePath, upgrade === true);
      assert.notEqual(row.feature, 'unspecified', `${String(method)} ${String(routePath)} must not read the dial safety net`);
      assert.ok(registry.featureByName(row.feature), `${row.feature} is a registered row`);
    }
  });

  test('anything unnamed — and a malformed input — reads the ingress-other catch-all', () => {
    assert.equal(registry.featureForIngressRoute('GET', '/api/machine/manifest').feature, 'ingress-other');
    assert.equal(registry.featureForIngressRoute(undefined, undefined).feature, 'ingress-other');
    assert.equal(registry.featureForIngressRoute('GET', true).feature, 'ingress-other');
    assert.equal(registry.featureForIngressRoute('GET', '/api/sync/brain/v2/vectorish').feature, 'ingress-other', 'an exact path, not a prefix');
  });
});

describe('featureByName', () => {
  test('resolves a known name and answers undefined for anything else', () => {
    assert.equal(registry.featureByName('memory-sync').dailyBytes, 512 * MiB);
    assert.equal(registry.featureByName('nope'), undefined);
    assert.equal(registry.featureByName(undefined), undefined);
  });
});
