'use strict';

// @test-inputs: ../lib/relay-budget-registry.js ../lib/api/box-replica.js ../lib/api/memory-sync-routes.js ../lib/api/conversation-sync-routes.js ../lib/api-router.js
//
// Every BULK ingress route the receiver can be reached on
// must resolve to a `never` or `budget` row, so a bulk family can never be served under a relaxed policy
// by accident.
//
// The route paths are read STATICALLY from the three modules' own registration tables (the route
// literals), so this file opens no DB, binds no port and requires no server module — `lib/api-router.js`
// is required only by those modules at runtime, and loading it here would (correctly) put this file in
// the integration tier. The union is checked against the REGISTRY, which is the real policy source.
//
// A route path the tables construct some other way (a computed string) is NOT seen here — the guard is
// as complete as the literal route tables, which is exactly where a new bulk route is declared. The
// parity test tests-integration/api-router-parity.test.js is the runtime cross-check.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const registry = require('../lib/relay-budget-registry');

const CTM_ROOT = path.resolve(__dirname, '..');

// The three modules that own the bulk route families (replica pages, the brain/v2 memory-sync and
// memory-join family, and the conversation/v2 population family).
const BULK_ROUTE_SOURCES = Object.freeze([
  'lib/api/box-replica.js',
  'lib/api/memory-sync-routes.js',
  'lib/api/conversation-sync-routes.js',
]);

// The prefixes counted as bulk: a path under one of these MUST resolve to never/budget.
const BULK_PREFIXES = Object.freeze([
  '/api/pool/replica/',
  '/api/sync/brain/v2/',
  '/api/sync/conversation/v2/',
]);

/** Every `/api/...` route path literal (or `${PREFIX}/suffix` template) in one module's source. */
function routeSpecsIn(rel) {
  const source = fs.readFileSync(path.join(CTM_ROOT, rel), 'utf8');
  const specs = new Set();
  // `{ method: 'GET', path: '/api/...' }` — the literal route entries.
  for (const match of source.matchAll(/path:\s*'(\/api\/[^']*)'/g)) specs.add(match[1]);
  // `${ROUTE_PREFIX}/begin` — a route built from a file-local string const.
  const consts = new Map([...source.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*'([^']*)'/g)].map((m) => [m[1], m[2]]));
  for (const match of source.matchAll(/`\$\{([A-Za-z_$][\w$]*)\}([^`]*)`/g)) {
    const base = consts.get(match[1]);
    if (base && base.startsWith('/api/')) specs.add(`${base}${match[2]}`);
  }
  return [...specs];
}

const BULK_ROUTES = BULK_ROUTE_SOURCES.flatMap(routeSpecsIn).filter((spec) => BULK_PREFIXES.some((prefix) => spec.startsWith(prefix)));

describe('every bulk ingress route is relay never or budget', () => {
  test('each bulk route the tables declare resolves to a real, never-or-budget feature', () => {
    assert.ok(BULK_ROUTES.length >= 10, `expected the bulk families to be found, saw ${BULK_ROUTES.length}`);
    for (const routePath of BULK_ROUTES) {
      const row = registry.featureForIngressRoute('POST', routePath);
      assert.ok(
        row.relay === 'never' || row.relay === 'budget',
        `${routePath} resolved to ${row.feature}/${row.relay}, which is neither never nor budget`,
      );
      assert.notEqual(row.feature, 'unspecified', `${routePath} must not read the dial safety net`);
      assert.notEqual(row.feature, 'ingress-other', `${routePath} must not fall through to the catch-all`);
    }
  });

  test('every bulk family is represented, and resolves to the class it declares', () => {
    for (const expected of [
      '/api/pool/replica/v1/begin',
      '/api/sync/brain/v2/changes',
      '/api/sync/brain/v2/join/chunk',
      '/api/sync/conversation/v2/changes',
    ]) {
      assert.ok(BULK_ROUTES.includes(expected), `the replica/memory-sync/memory-join/population family is missing ${expected}`);
    }
    assert.equal(registry.featureForIngressRoute('POST', '/api/pool/replica/v1/pages').feature, 'box-replica');
    assert.equal(registry.featureForIngressRoute('POST', '/api/sync/brain/v2/changes').feature, 'memory-sync');
    assert.equal(registry.featureForIngressRoute('POST', '/api/sync/brain/v2/join/chunk').feature, 'memory-join');
    assert.equal(registry.featureForIngressRoute('POST', '/api/sync/conversation/v2/changes').feature, 'population-data');
  });

  test('the replica pause switch is NOT a bulk route — it is the owner\'s local control', () => {
    // `/api/box-replica/pause` sits beside the four signed replica routes but is a local control path,
    // so it must not resolve to the box-replica bulk row.
    const row = registry.featureForIngressRoute('POST', '/api/box-replica/pause');
    assert.notEqual(row.feature, 'box-replica');
    assert.equal(row.relay, 'allow');
    assert.ok(!BULK_ROUTES.includes('/api/box-replica/pause'), 'the pause switch is not under a bulk prefix');
  });
});
