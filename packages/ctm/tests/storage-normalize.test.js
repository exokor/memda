'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// Hermetic: normalization + the wildcard guard are pure (no DB, no Postgres).
// These lock the one rule that must hold across backfill, the live write path,
// and the comparator, plus the boot guard that keeps full shadow from arming by
// accident. NUL is built via String.fromCharCode(0) so this source stays text.
const {
  normalizeWriteValue, normalizeParams, canonicalizeForCompare,
  compare, readStorageEnv, describeStorageBoot, PgBackend, PgParityLogger, pgPoolConfig,
} = require('@memda/shared/storage');

const NUL = String.fromCharCode(0);

test('normalizeWriteValue: strips NUL, coerces BigInt, leaves the rest', () => {
  assert.strictEqual(normalizeWriteValue(`a${NUL}b`), 'ab');
  assert.strictEqual(normalizeWriteValue('plain'), 'plain');
  assert.strictEqual(normalizeWriteValue(10n), '10');
  assert.strictEqual(normalizeWriteValue(42), 42);
  assert.strictEqual(normalizeWriteValue(null), null);
  const buf = Buffer.from([0, 1, 2]); // NUL inside a Buffer is bytes, not text — untouched
  assert.strictEqual(normalizeWriteValue(buf), buf);
  assert.deepStrictEqual(normalizeWriteValue([`x${NUL}`, 3n, 5]), ['x', '3', 5]);
});

test('normalizeParams: whole bind array normalized, non-array passthrough', () => {
  assert.deepStrictEqual(normalizeParams([`k${NUL}`, 7n]), ['k', '7']);
  assert.strictEqual(normalizeParams(undefined), undefined);
});

test('canonicalizeForCompare: deep NUL strip and JSON-control scalar normalization', () => {
  assert.deepStrictEqual(
    canonicalizeForCompare({ a: `v${NUL}`, b: [`n${NUL}o`, 1], c: null }),
    { a: 'v', b: ['no', 1], c: null },
  );
  const d = new Date(0);
  assert.strictEqual(canonicalizeForCompare(d), '1970-01-01T00:00:00.000Z', 'Date canonicalizes to JSON control shape');
  assert.strictEqual(canonicalizeForCompare(7n), '7', 'BigInt canonicalizes to node-pg/control shape');
  const buf = Buffer.from('x');
  assert.strictEqual(canonicalizeForCompare(buf), buf, 'Buffer preserved by reference');
});

test('compare: a NUL-only divergence is NOT a parity mismatch', () => {
  // SQLite keeps the NUL; Postgres cannot store it. They must still compare equal.
  assert.strictEqual(compare('exact', `row${NUL}one`, 'rowone').ok, true);
  assert.strictEqual(
    compare('exact', { text: `a${NUL}b`, n: 1 }, { text: 'ab', n: 1 }).ok,
    true,
  );
  // A genuine difference still fails.
  assert.strictEqual(compare('exact', { text: 'ab' }, { text: 'ac' }).ok, false);
});

test('compare: mismatch verdicts include bounded hash details by default', () => {
  const verdict = compare('exact', { text: 'abc' }, { text: 'abd' });
  assert.strictEqual(verdict.ok, false);
  assert.strictEqual(verdict.reason, 'values differ');
  assert.strictEqual(verdict.diff[0].path, '$.text');
  assert.strictEqual(verdict.diff[0].primary.type, 'string');
  assert.match(verdict.diff[0].primary.sha1, /^[a-f0-9]{16}$/);
  assert.strictEqual(Object.hasOwn(verdict.diff[0].primary, 'preview'), false);

  const verbose = compare('exact', { text: 'abc' }, { text: 'abd' }, { detailMode: 'values' });
  assert.strictEqual(verbose.diff[0].primary.preview, 'abc');
});

test('wildcard guard: sqlite mode keeps "*" (it is a no-op there)', () => {
  const env = readStorageEnv('CTM', { CTM_DB_BACKEND: 'sqlite', CTM_DB_SHADOW_OPS: '*' });
  assert.strictEqual(env.allow, '*');
  assert.strictEqual(env.wildcardBlocked, false);
});

test('wildcard guard: shadow mode blocks "*" until explicitly confirmed', () => {
  const blocked = readStorageEnv('CTM', {
    CTM_DB_BACKEND: 'shadow-pg', CTM_DB_PG_URL: 'x', CTM_DB_SHADOW_OPS: '*',
  });
  assert.strictEqual(blocked.wildcardRequested, true);
  assert.strictEqual(blocked.wildcardBlocked, true);
  assert.deepStrictEqual(blocked.allow, [], 'blocked wildcard shadows 0 ops');

  const confirmed = readStorageEnv('CTM', {
    CTM_DB_BACKEND: 'shadow-pg', CTM_DB_PG_URL: 'x', CTM_DB_SHADOW_OPS: '*',
    CTM_DB_SHADOW_ALLOW_WILDCARD: '1',
  });
  assert.strictEqual(confirmed.wildcardBlocked, false);
  assert.strictEqual(confirmed.allow, '*');
});

test('wildcard guard: an explicit allowlist is never gated', () => {
  const env = readStorageEnv('MEMDA', {
    MEMDA_DB_BACKEND: 'shadow-pg', MEMDA_DB_PG_URL: 'x', MEMDA_DB_SHADOW_OPS: 'getKv,setKv',
  });
  assert.strictEqual(env.wildcardBlocked, false);
  assert.deepStrictEqual(env.allow, ['getKv', 'setKv']);
});

test('readStorageEnv: fanout and Postgres pool knobs are normalized', () => {
  const env = readStorageEnv('CTM', {
    CTM_DB_BACKEND: 'fanout-sqlite-pg',
    CTM_DB_FANOUT_START: 'parallel',
    CTM_DB_PG_VISIBILITY: 'staged',
    CTM_DB_FANOUT_LEDGER_REQUIRED: 'yes',
    CTM_DB_PG_POOL_MAX: '2000',
    CTM_DB_PG_CONNECTION_TIMEOUT_MS: '500',
    CTM_DB_PG_IDLE_TIMEOUT_MS: '600',
    CTM_DB_PG_MAX_USES: '700',
    CTM_DB_PG_MAX_LIFETIME_SECONDS: '800',
    CTM_DB_PG_TELEMETRY_POOL_MAX: '9',
    CTM_DB_PG_TELEMETRY_CONNECTION_TIMEOUT_MS: '50',
  });
  assert.strictEqual(env.backend, 'fanout-sqlite-pg');
  assert.strictEqual(env.fanoutStartMode, 'parallel');
  assert.strictEqual(env.pgVisibility, 'staged');
  assert.strictEqual(env.ledgerRequired, true);
  assert.deepStrictEqual(env.pgPoolOptions, {
    max: 1024,
    connectionTimeoutMillis: 500,
    idleTimeoutMillis: 600,
    maxUses: 700,
    maxLifetimeSeconds: 800,
    statementTimeoutMillis: 15000,
    queryTimeoutMillis: 17000,
    applicationName: 'ctm-shadow',
  });
  assert.deepStrictEqual(env.pgTelemetryPoolOptions, {
    max: 9,
    connectionTimeoutMillis: 50,
    idleTimeoutMillis: null,
    maxUses: null,
    maxLifetimeSeconds: null,
    statementTimeoutMillis: 15000,
    queryTimeoutMillis: 17000,
    applicationName: 'ctm-shadow-telemetry',
  });
});

test('readStorageEnv: handler pool defaults derive from shadow concurrency and PG timeouts', () => {
  const env = readStorageEnv('MEMDA', {
    MEMDA_DB_BACKEND: 'shadow-pg',
    MEMDA_DB_SHADOW_CONCURRENCY: '8',
    MEMDA_DB_PG_STATEMENT_TIMEOUT_MS: '12000',
    MEMDA_DB_SHADOW_RECHECK_MS: '25',
    MEMDA_DB_PARITY_DETAIL: 'values',
    MEMDA_DB_SHADOW_COMPARE_SELF: 'true',
    MEMDA_DB_SHADOW_NATIVE_PIPELINE: '0',
    MEMDA_DB_SHADOW_NATIVE_PIPELINE_SIZE: '99',
    MEMDA_DB_SHADOW_NATIVE_PIPELINE_TIMEOUT_MS: '25000',
  });
  assert.strictEqual(env.pgPoolOptions.max, 26);
  assert.strictEqual(env.pgPoolOptions.connectionTimeoutMillis, 5000);
  assert.strictEqual(env.pgPoolOptions.statementTimeoutMillis, 12000);
  assert.strictEqual(env.pgPoolOptions.queryTimeoutMillis, 14000);
  assert.strictEqual(env.pgPoolOptions.applicationName, 'memda-shadow');
  assert.strictEqual(env.recheckMs, 25);
  assert.strictEqual(env.parityDetailMode, 'values');
  assert.strictEqual(env.compareSelf, true);
  assert.strictEqual(env.nativePipeline, false);
  assert.strictEqual(env.nativePipelineSize, 16);
  assert.strictEqual(env.nativePipelineTimeoutMs, 25000);
  assert.ok(Array.isArray(env.durableOps));
  assert.ok(env.durableOps.includes('createPrompt'));
});

test('pgPoolConfig: applies valid node-postgres pool options and drops invalid ones', () => {
  assert.deepStrictEqual(pgPoolConfig('postgresql://local/db', {
    max: '8',
    connectionTimeoutMillis: '250',
    idleTimeoutMillis: '',
    maxUses: 'bad',
    maxLifetimeSeconds: '30',
    statementTimeoutMillis: '15000',
    queryTimeoutMillis: '17000',
    applicationName: 'ctm-shadow',
  }), {
    connectionString: 'postgresql://local/db',
    max: 8,
    connectionTimeoutMillis: 250,
    maxLifetimeSeconds: 30,
    statement_timeout: 15000,
    query_timeout: 17000,
    application_name: 'ctm-shadow',
  });

  assert.strictEqual(pgPoolConfig('x', { poolMax: '2' }).max, 2);
  assert.strictEqual(pgPoolConfig('x', { max: '-5' }).max, 1);
});

test('describeStorageBoot: shouts when the wildcard is blocked', () => {
  const env = readStorageEnv('CTM', {
    CTM_DB_BACKEND: 'shadow-pg', CTM_DB_PG_URL: 'x', CTM_DB_SHADOW_OPS: '*',
  });
  const line = describeStorageBoot('CTM', env, { opsCount: 43, allowedCount: 0 });
  assert.match(line, /WILDCARD BLOCKED/);
  assert.match(line, /CTM_DB_SHADOW_ALLOW_WILDCARD=1/);
});

test('PgBackend.run: bound params are NUL-normalized before reaching Postgres', async () => {
  // Fake pool records the params it was asked to bind; a real Postgres would
  // reject the NUL outright, so this proves the wrapper strips it in the live
  // write path — not just in the dev backfill.
  const calls = [];
  const fakePool = { query: async (text, params) => { calls.push({ text, params }); return { rows: [{ value: JSON.stringify('ok') }] }; } };
  const backend = new PgBackend({ pool: fakePool });
  await backend.run({ name: 'getSetting' }, `key${NUL}with-nul`);
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0].params, ['keywith-nul'], 'NUL stripped from the bound key');
});

test('PgParityLogger records outbox pool/query submetrics with the next metrics flush', async () => {
  const calls = [];
  let released = 0;
  const pool = {
    waitingCount: 2,
    async connect() {
      return {
        async query(sql, params) {
          calls.push({ sql: String(sql), params });
          if (/RETURNING id::bigint AS id/.test(String(sql))) {
            return { rows: [{ id: '7' }] };
          }
          return { rows: [], rowCount: 0 };
        },
        release() { released += 1; },
      };
    },
    async end() {},
  };
  const logger = new PgParityLogger(pool, { ownsPool: true });
  const ctx = { name: 'setKv', kind: 'write', equality: 'exact' };

  const id = await logger.enqueueOutbox(ctx, ['k', 'v'], { source: 'direct' });
  assert.strictEqual(id, '7');
  const row = await logger.recordMetric(ctx, { source: 'direct', phase: 'secondary_write', ms: 5 });

  assert.strictEqual(row.phase, 'secondary_write');
  const metricInsert = calls.find((call) => /INSERT INTO storage\.shadow_metrics/.test(call.sql));
  assert.ok(metricInsert, 'metrics insert was issued');
  const phases = [];
  for (let i = 3; i < metricInsert.params.length; i += 14) phases.push(metricInsert.params[i]);
  assert.ok(phases.includes('outbox_serialize'));
  assert.ok(phases.includes('outbox_insert_pool_wait'));
  assert.ok(phases.includes('outbox_insert_query'));
  assert.ok(phases.includes('secondary_write'));
  assert.ok(released >= 3, 'schema ensure, outbox insert, and metrics insert clients released');
  await logger.close();
});

test('PgParityLogger writes source-scoped parity stats', async () => {
  const calls = [];
  let released = 0;
  const pool = {
    totalCount: 0,
    idleCount: 0,
    waitingCount: 0,
    async connect() {
      return {
        async query(sql, params = []) {
          calls.push({ sql: String(sql), params });
          return { rows: [], rowCount: 0 };
        },
        release() { released += 1; },
      };
    },
    async end() {},
  };
  const logger = new PgParityLogger(pool, { ownsPool: true });
  const ctx = { name: 'getKv', kind: 'read', equality: 'exact' };

  await logger.recordStats([
    { ctx, field: 'compares', count: 2, source: 'direct' },
    { ctx, field: 'mismatches', count: 1, source: 'shadow' },
  ]);

  const insert = calls.find((call) => /INSERT INTO storage\.parity_stats/.test(call.sql));
  assert.ok(insert, 'parity stats insert was issued');
  assert.match(insert.sql, /source, op, field, count, updated_at/);
  assert.match(insert.sql, /ON CONFLICT \(source, op, field\)/);
  assert.deepStrictEqual(insert.params, ['direct', 'getKv', 'compares', 2, 'shadow', 'getKv', 'mismatches', 1]);
  assert.ok(released >= 2);
  await logger.close();
});

test('storage source files do not contain literal NUL bytes', () => {
  const root = path.resolve(__dirname, '../../..');
  const files = [
    'packages/shared/storage/normalize.js',
    'packages/shared/storage/pg-backend.js',
  ];
  for (const rel of files) {
    const buf = fs.readFileSync(path.join(root, rel));
    assert.strictEqual(buf.includes(0), false, `${rel} contains a literal NUL byte`);
  }
});
