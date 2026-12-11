'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { PgBackend, opContext } = require('..');

function fakePool() {
  const calls = [];
  return {
    calls,
    async query(query, params) {
      const config = typeof query === 'string'
        ? { text: query, values: params }
        : query;
      calls.push(config);
      const text = config.text;
      if (/FROM ctm\.settings/.test(text)) return { rows: [{ value: '"dark"' }] };
      if (/FROM memda\.kv_store/.test(text)) return { rows: [{ value: 'value' }] };
      if (/FROM memda\.loop_checkpoints/.test(text)) return { rows: [] };
      if (/FROM memda\.scheduler_job_state/.test(text)) return { rows: [] };
      if (/COUNT\(\*\).*ctm\.session_message_rows/s.test(text)) {
        return { rows: [{ row_count: 2, min_index: 0, max_index: 1 }] };
      }
      return { rows: [], rowCount: 1 };
    },
  };
}

test('opt-in PostgreSQL read cache hits without a round trip and invalidates by table', async () => {
  const pool = fakePool();
  const backend = new PgBackend({ pool, schemaSync: false, readCacheMs: 1000 });

  assert.equal(await backend.run(opContext('getSetting'), 'theme', 'light'), 'dark');
  assert.equal(await backend.run(opContext('getSetting'), 'theme', 'light'), 'dark');
  assert.equal(pool.calls.length, 1);

  await backend.run(opContext('setSetting'), 'theme', 'light');
  assert.equal(await backend.run(opContext('getSetting'), 'theme', 'light'), 'dark');
  assert.equal(pool.calls.length, 3);
});

test('PostgreSQL read cache is disabled by default', async () => {
  const pool = fakePool();
  const backend = new PgBackend({ pool, schemaSync: false });

  await backend.run(opContext('getKv'), 'key');
  await backend.run(opContext('getKv'), 'key');

  assert.equal(pool.calls.length, 2);
});

test('prepared statement opt-in names exactly the five approved hot reads', async () => {
  const pool = fakePool();
  const backend = new PgBackend({ pool, schemaSync: false, preparedStatements: true });
  const invocations = [
    ['getSetting', ['theme', null]],
    ['getKv', ['key']],
    ['getCheckpoint', ['memory']],
    ['getSchedulerJobState', ['daily']],
    ['countSessionMessageRows', ['session-1']],
  ];
  for (const [name, args] of invocations) {
    await backend.run(opContext(name), ...args);
  }

  const names = pool.calls.map((call) => call.name).filter(Boolean);
  assert.equal(new Set(names).size, 5);
  assert.ok(names.every((name) => /^storage_[a-z0-9_]+_v1$/.test(name)));
});

test('prepared statements are disabled by default', async () => {
  const pool = fakePool();
  const backend = new PgBackend({ pool, schemaSync: false });

  await backend.run(opContext('getSetting'), 'theme', null);

  assert.equal(pool.calls[0].name, undefined);
});

// A review fix:
// upsertModelFacts/getModelFacts/listModelFacts/countModelFacts had no PgBackend
// twins at all — PgBackend.run() throws "op ... not implemented yet" with no
// generic-dispatch-to-brain.js fallback (that fallback only exists on
// SqliteBackend), so any PG-backed deployment calling these ops would fail at
// runtime. These four tests assert (a) the ops are implemented and dispatch
// through PgBackend.run() without throwing "not implemented", and (b) the
// upsert's SQL carries the exact same manual/provider-api-outranks-litellm
// precedence guards as the SQLite ON CONFLICT in packages/agent/brain/models.js's
// upsertModelFacts.
function factsPool(getRow) {
  const calls = [];
  return {
    calls,
    async query(query, params) {
      const config = typeof query === 'string' ? { text: query, values: params } : query;
      calls.push(config);
      if (/SELECT \* FROM memda\.model_facts WHERE model_id/.test(config.text)) {
        return { rows: getRow ? [getRow] : [] };
      }
      if (/SELECT \* FROM memda\.model_facts ORDER BY model_id/.test(config.text)) {
        return { rows: [{ model_id: 'claude-opus-5' }, { model_id: 'gpt-5.5' }] };
      }
      if (/SELECT source, COUNT\(\*\)/.test(config.text)) {
        return { rows: [{ source: 'seed', c: 640 }, { source: 'litellm', c: 1 }] };
      }
      return { rows: [], rowCount: 1 };
    },
  };
}

test('upsertModelFacts is implemented on PgBackend and its SQL mirrors the SQLite manual/provider-api precedence guards', async () => {
  const pool = factsPool();
  const backend = new PgBackend({ pool, schemaSync: false });

  await backend.run(opContext('upsertModelFacts'), {
    model_id: 'claude-fable-5-1',
    vendor: 'anthropic',
    context_window: 1000000,
    max_output_tokens: 64000,
    cost_per_1m_input: 3,
    cost_per_1m_output: 15,
    cost_per_1m_cache_read: 0.3,
    cost_per_1m_cache_write: 3.75,
    source: 'litellm',
    source_key: 'claude-fable-5-1',
    fetched_at: '2026-09-19T00:00:00.000Z',
  });

  assert.equal(pool.calls.length, 1);
  const sql = pool.calls[0].text;
  assert.match(sql, /INSERT INTO memda\.model_facts/);
  assert.match(sql, /ON CONFLICT \(model_id\) DO UPDATE SET/);
  // manual never overwritten by litellm OR provider-api (controller
  // ruling: extended from litellm-only; every mutable column)
  assert.match(sql, /WHEN memda\.model_facts\.source = 'manual' AND excluded\.source IN \('litellm', 'provider-api'\) THEN memda\.model_facts\.vendor/);
  assert.match(sql, /WHEN memda\.model_facts\.source = 'manual' AND excluded\.source IN \('litellm', 'provider-api'\) THEN memda\.model_facts\.context_window/);
  assert.match(sql, /WHEN memda\.model_facts\.source = 'manual' AND excluded\.source IN \('litellm', 'provider-api'\) THEN memda\.model_facts\.max_output_tokens/);
  assert.match(sql, /WHEN memda\.model_facts\.source = 'manual' AND excluded\.source IN \('litellm', 'provider-api'\) THEN memda\.model_facts\.cost_per_1m_input/);
  assert.match(sql, /WHEN memda\.model_facts\.source = 'manual' AND excluded\.source IN \('litellm', 'provider-api'\) THEN memda\.model_facts\.cost_per_1m_output/);
  assert.match(sql, /WHEN memda\.model_facts\.source = 'manual' AND excluded\.source IN \('litellm', 'provider-api'\) THEN memda\.model_facts\.cost_per_1m_cache_read/);
  assert.match(sql, /WHEN memda\.model_facts\.source = 'manual' AND excluded\.source IN \('litellm', 'provider-api'\) THEN memda\.model_facts\.cost_per_1m_cache_write/);
  assert.match(sql, /WHEN memda\.model_facts\.source = 'manual' AND excluded\.source IN \('litellm', 'provider-api'\) THEN memda\.model_facts\.source\b/);
  assert.match(sql, /WHEN memda\.model_facts\.source = 'manual' AND excluded\.source IN \('litellm', 'provider-api'\) THEN memda\.model_facts\.source_key/);
  assert.match(sql, /WHEN memda\.model_facts\.source = 'manual' AND excluded\.source IN \('litellm', 'provider-api'\) THEN memda\.model_facts\.fetched_at/);
  // provider-api's context_window specifically outranks an incoming litellm write
  assert.match(sql, /WHEN memda\.model_facts\.source = 'provider-api' AND excluded\.source = 'litellm' THEN memda\.model_facts\.context_window/);
  // params: model_id, vendor, context_window, max_output_tokens, 4 cost cols, source, source_key, fetched_at
  assert.deepEqual(pool.calls[0].values, [
    'claude-fable-5-1', 'anthropic', 1000000, 64000, 3, 15, 0.3, 3.75, 'litellm', 'claude-fable-5-1', '2026-09-19T00:00:00.000Z',
  ]);
});

test('upsertModelFacts requires model_id and source', async () => {
  const pool = factsPool();
  const backend = new PgBackend({ pool, schemaSync: false });
  await assert.rejects(() => backend.run(opContext('upsertModelFacts'), { source: 'litellm' }), /requires model_id/);
  await assert.rejects(() => backend.run(opContext('upsertModelFacts'), { model_id: 'x' }), /requires source/);
  assert.equal(pool.calls.length, 0);
});

test('getModelFacts is implemented on PgBackend and returns null on no row / a null canonical id', async () => {
  const missPool = factsPool(null);
  const missBackend = new PgBackend({ pool: missPool, schemaSync: false });
  assert.equal(await missBackend.run(opContext('getModelFacts'), 'nonexistent'), null);
  assert.equal(await missBackend.run(opContext('getModelFacts'), ''), null);
  assert.equal(missPool.calls.length, 1); // the empty-string call short-circuits before querying

  const hitPool = factsPool({ model_id: 'claude-opus-5', context_window: 1000000 });
  const hitBackend = new PgBackend({ pool: hitPool, schemaSync: false });
  const row = await hitBackend.run(opContext('getModelFacts'), 'claude-opus-5');
  assert.deepEqual(row, { model_id: 'claude-opus-5', context_window: 1000000 });
});

test('listModelFacts is implemented on PgBackend', async () => {
  const pool = factsPool();
  const backend = new PgBackend({ pool, schemaSync: false });
  const rows = await backend.run(opContext('listModelFacts'));
  assert.equal(rows.length, 2);
  assert.match(pool.calls[0].text, /ORDER BY model_id/);
});

test('countModelFacts is implemented on PgBackend and tallies bySource the same shape as brain/models.js', async () => {
  const pool = factsPool();
  const backend = new PgBackend({ pool, schemaSync: false });
  const result = await backend.run(opContext('countModelFacts'));
  assert.deepEqual(result, { total: 641, bySource: { seed: 640, litellm: 1, 'provider-api': 0, manual: 0 } });
});
