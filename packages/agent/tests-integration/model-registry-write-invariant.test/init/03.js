'use strict';
const S = require('../state');
const seedLive = require('../parts/01-seed-live');
const test = require('node:test');
const assert = require('node:assert/strict');



test('PG registry page: keyset is strictly-after on COLLATE "C" id, filters enabled + provider, binds $1..$3 in order, limit passes through', async () => {
  const { PG_HANDLERS } = require('@memda/shared/storage/pg-backend');
  const pool = seedLive.recordingPool([]);
  await PG_HANDLERS.listModelRegistryPage(pool, [{ afterId: 'm:b', limit: 6, providerIds: ['p1', 'p2'] }]);
  const { sql, params } = pool.calls[0];
  assert.match(sql, /WHERE mr\.id COLLATE "C" > \$1 AND mr\.provider_id = ANY\(\$2::text\[\]\) AND mr\.enabled = 1 ORDER BY mr\.id COLLATE "C" LIMIT \$3$/);
  assert.doesNotMatch(sql, />=|OFFSET/);
  assert.match(sql, /JOIN memda\.model_providers mp ON mp\.id = mr\.provider_id/);
  assert.deepEqual(params, ['m:b', ['p1', 'p2'], 6], 'limit is the caller\'s pageSize+1, not adjusted again');
  assert.deepEqual(seedLive.placeholdersOf(sql), [1, 2, 3]);

  await PG_HANDLERS.listModelRegistryPage(pool, [{ limit: 3, providerIds: ['p1'], includeDisabled: true }]);
  assert.doesNotMatch(pool.calls[1].sql, /enabled = 1/, 'includeDisabled drops the enabled filter');
  assert.deepEqual(pool.calls[1].params, ['', ['p1'], 3], 'afterId defaults to the empty string');
  assert.deepEqual(seedLive.placeholdersOf(pool.calls[1].sql), [1, 2, 3]);

  assert.deepEqual(await PG_HANDLERS.listModelRegistryPage(pool, [{ limit: 3, providerIds: [] }]), []);
  assert.equal(pool.calls.length, 2, 'an empty provider list never reaches the database');
});

test('PG registry count: same enabled/provider filter as the list, no paging clauses, number result', async () => {
  const { PG_HANDLERS } = require('@memda/shared/storage/pg-backend');
  for (const includeDisabled of [false, true]) {
    const pool = seedLive.recordingPool([{ n: 7 }]);
    const list = seedLive.recordingPool([]);
    assert.equal(await PG_HANDLERS.countModelRegistry(pool, [{ providerIds: ['p1', 'p2'], includeDisabled }]), 7);
    await PG_HANDLERS.listModelRegistryPage(list, [{ limit: 1, providerIds: ['p1', 'p2'], includeDisabled }]);
    const { sql, params } = pool.calls[0];
    assert.deepEqual(params, [['p1', 'p2']]);
    assert.deepEqual(seedLive.placeholdersOf(sql), [1]);
    assert.doesNotMatch(sql, /ORDER BY|LIMIT|OFFSET/);
    assert.match(sql, /COUNT\(\*\)::int AS n FROM memda\.model_registry WHERE provider_id = ANY\(\$1::text\[\]\)/);
    for (const clause of [/enabled = 1/, /ANY\(\$\d::text\[\]\)/]) {
      assert.equal(clause.test(sql), clause.test(list.calls[0].sql), `count and list agree on ${clause} (includeDisabled=${includeDisabled})`);
    }
  }
  const pool = seedLive.recordingPool([{ n: 1 }]);
  assert.equal(await PG_HANDLERS.countModelRegistry(pool, [{ providerIds: [] }]), 0);
  assert.equal(pool.calls.length, 0);
});

test('PG by-ids: empty list is [] without a query, over 100 ids throws RangeError, ids bind as one array, enabled rows only', async () => {
  const { PG_HANDLERS } = require('@memda/shared/storage/pg-backend');
  const pool = seedLive.recordingPool([]);
  assert.deepEqual(await PG_HANDLERS.listModelRegistryByIds(pool, [[]]), []);
  assert.equal(pool.calls.length, 0);
  await assert.rejects(() => PG_HANDLERS.listModelRegistryByIds(pool, [Array.from({ length: 101 }, (_, i) => `id${i}`)]), RangeError);
  assert.equal(pool.calls.length, 0);
  await PG_HANDLERS.listModelRegistryByIds(pool, [Array.from({ length: 100 }, (_, i) => `id${i}`)]);
  const { sql, params } = pool.calls[0];
  assert.match(sql, /WHERE mr\.id = ANY\(\$1::text\[\]\) AND mr\.enabled = 1 ORDER BY mr\.id COLLATE "C"$/);
  assert.equal(params.length, 1);
  assert.equal(params[0].length, 100);
});

test('PG facts page and fallback summary: strictly-after COLLATE "C" model_id, enabled-only grouping', async () => {
  const { PG_HANDLERS } = require('@memda/shared/storage/pg-backend');
  const pool = seedLive.recordingPool([]);
  await PG_HANDLERS.listModelFactsPage(pool, [{ afterModelId: 'gpt-4', limit: 11 }]);
  await PG_HANDLERS.listModelFactsPage(pool, [{ limit: 2 }]);
  assert.equal(pool.calls[0].sql, 'SELECT * FROM memda.model_facts WHERE model_id COLLATE "C" > $1 ORDER BY model_id COLLATE "C" LIMIT $2');
  assert.deepEqual(pool.calls[0].params, ['gpt-4', 11]);
  assert.deepEqual(pool.calls[1].params, ['', 2]);
  await PG_HANDLERS.listModelRegistryFallbackSummary(pool, []);
  assert.match(pool.calls[2].sql, /WHERE enabled = 1 GROUP BY provider_id$/);
  assert.match(pool.calls[2].sql, /COUNT\(\*\)::int AS model_count/);
});

test('PG registry rows have the same columns and parsed shape as the SQLite twin', async () => {
  const { PG_HANDLERS } = require('@memda/shared/storage/pg-backend');
  const db = seedLive.openFixtureDb();
  try {
    seedLive.insertProvider(db, { id: 'twin-a', type: 'openai' });
    seedLive.insertProvider(db, { id: 'twin-b', type: 'anthropic' });
    seedLive.insertModel(db, { id: 'twin-a:one', providerId: 'twin-a', modelId: 'one' });
    seedLive.insertModel(db, { id: 'twin-a:two', providerId: 'twin-a', modelId: 'two', source: 'catalog', verificationStatus: 'verified' });
    seedLive.insertModel(db, { id: 'twin-a:off', providerId: 'twin-a', modelId: 'off', enabled: 0 });
    seedLive.insertModel(db, { id: 'twin-b:three', providerId: 'twin-b', modelId: 'three' });
    db.prepare("UPDATE model_registry SET capabilities = ? WHERE id = 'twin-a:one'").run(JSON.stringify(['chat', 'tools']));
    db.prepare("UPDATE model_registry SET capabilities = 'legacy plain text' WHERE id = 'twin-a:two'").run();

    const providerIds = ['twin-a', 'twin-b'];
    const sqliteRows = S.brain.listModelRegistryPage({ afterId: '', limit: 10, providerIds });
    assert.deepEqual(sqliteRows.map((row) => row.id), ['twin-a:one', 'twin-a:two', 'twin-b:three'], 'SQLite twin: id order, disabled row excluded');

    // The PG pool returns the same stored rows, capabilities as raw TEXT.
    const raw = db.prepare(`SELECT mr.*, mp.name AS provider_name, mp.type AS provider_type FROM model_registry mr
      JOIN model_providers mp ON mp.id = mr.provider_id WHERE mr.enabled = 1 ORDER BY mr.id`).all();
    const pool = seedLive.recordingPool(raw.map((row) => ({ ...row })));
    const pgRows = await PG_HANDLERS.listModelRegistryPage(pool, [{ afterId: '', limit: 10, providerIds }]);
    assert.deepEqual(pgRows, sqliteRows, 'same keys, same values, capabilities parsed (or left as legacy text) identically');
    assert.deepEqual(await PG_HANDLERS.listModelRegistryByIds(seedLive.recordingPool(raw.map((row) => ({ ...row }))), [['twin-a:one', 'twin-a:two', 'twin-b:three']]),
      S.brain.listModelRegistryByIds(['twin-a:one', 'twin-a:two', 'twin-b:three']));

    // The PG SELECT list names exactly the columns SQLite's `mr.*` returns.
    const select = pool.calls[0].sql.match(/^SELECT (.*?) FROM memda\.model_registry/)[1];
    const pgColumns = select.split(', ').map((part) => part.split(/ AS |\./).pop()).sort();
    assert.deepEqual(pgColumns, Object.keys(raw[0]).sort());

    const sqliteFallback = S.brain.listModelRegistryFallbackSummary().map((row) => row.provider_id).sort();
    assert.deepEqual(sqliteFallback, providerIds, 'one summary row per provider with enabled rows');
  } finally {
    seedLive.closeFixtureDb();
  }
});