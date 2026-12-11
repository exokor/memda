'use strict';

const test = require('node:test');
const assert = require('node:assert');

// Hermetic: a fake backend factory exercises the router's routing/LRU/fail-closed
// logic with no Postgres.
const { TenantRouter } = require('@memda/shared/storage');

function fakeFactory() {
  const made = [];
  const factory = (url) => {
    const b = { url, closed: false, close: async () => { b.closed = true; } };
    made.push(b);
    return b;
  };
  factory.made = made;
  return factory;
}

const REG = {
  alice: { dbName: 'tenant_alice', s3Prefix: 's3://memda-tenants/alice/' },
  bob: { dbName: 'tenant_bob', s3Prefix: 's3://memda-tenants/bob/' },
};
const resolve = async (id) => REG[id] || null;
const urlForDb = (db) => `postgresql://host/${db}`;

test('constructor validates resolve and urlForDb', () => {
  assert.throws(() => new TenantRouter({ urlForDb }), /resolve/);
  assert.throws(() => new TenantRouter({ resolve }), /urlForDb/);
});

test('fail-closed: unknown tenant throws and is never served another DB', async () => {
  const router = new TenantRouter({ resolve, urlForDb, backendFactory: fakeFactory() });
  await assert.rejects(() => router.backendForTenant('mallory'), (e) => e.code === 'UNKNOWN_TENANT');
  assert.strictEqual(router.poolCount(), 0, 'no pool created for unknown tenant');
});

test('routes each tenant to its own database; reuses the pool', async () => {
  const factory = fakeFactory();
  const router = new TenantRouter({ resolve, urlForDb, backendFactory: factory });
  const a1 = await router.backendForTenant('alice');
  const a2 = await router.backendForTenant('alice'); // same tenant → same backend
  const b1 = await router.backendForTenant('bob');
  assert.strictEqual(a1, a2, 'pool reused for same database');
  assert.notStrictEqual(a1, b1, 'different tenant → different database backend');
  assert.strictEqual(a1.url, 'postgresql://host/tenant_alice');
  assert.strictEqual(b1.url, 'postgresql://host/tenant_bob');
  assert.strictEqual(factory.made.length, 2, 'exactly one backend per database');
  assert.strictEqual(router.poolCount(), 2);
});

test('bounded LRU: evicts and closes the least-recently-used pool', async () => {
  const factory = fakeFactory();
  const router = new TenantRouter({ resolve, urlForDb, backendFactory: factory, maxPools: 1 });
  const a = await router.backendForTenant('alice');
  await router.backendForTenant('bob'); // exceeds cap → evicts alice
  assert.strictEqual(router.poolCount(), 1, 'pool count stays at the cap');
  await new Promise((r) => setImmediate(r)); // let the async close settle
  assert.strictEqual(a.closed, true, 'evicted backend was closed');
});

test('closeAll closes every live backend', async () => {
  const factory = fakeFactory();
  const router = new TenantRouter({ resolve, urlForDb, backendFactory: factory });
  await router.backendForTenant('alice');
  await router.backendForTenant('bob');
  await router.closeAll();
  assert.strictEqual(router.poolCount(), 0);
  assert.ok(factory.made.every((b) => b.closed), 'all backends closed');
});
