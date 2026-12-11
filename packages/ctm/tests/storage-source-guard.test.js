'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  sqliteFingerprint, claimSourceIdentity, assertSourceIdentity,
} = require('@memda/shared/storage/source-guard');
const { PgBackend, opContext } = require('@memda/shared/storage');

// A minimal fake pool that models storage.source_identity with INSERT ... ON
// CONFLICT DO NOTHING RETURNING + SELECT, so the guard logic is exercised without
// a live Postgres.
function fakePool() {
  const rowsBySchema = new Map();
  return {
    calls: [],
    async query(sql, params = []) {
      this.calls.push(sql.trim().split('\n')[0]);
      if (/CREATE SCHEMA|CREATE TABLE/.test(sql)) return { rows: [] };
      if (/^INSERT INTO storage\.source_identity/.test(sql.trim())) {
        const [schema, fingerprint, sqlite_path] = params;
        if (rowsBySchema.has(schema)) return { rows: [] }; // conflict → do nothing
        rowsBySchema.set(schema, { fingerprint, sqlite_path });
        return { rows: [{ schema_name: schema }] };
      }
      if (/^SELECT fingerprint/.test(sql.trim())) {
        const row = rowsBySchema.get(params[0]);
        return { rows: row ? [row] : [] };
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  };
}

test('sqliteFingerprint is deterministic and short', () => {
  const a = sqliteFingerprint('/a/b/brain.db');
  assert.strictEqual(a, sqliteFingerprint('/a/b/brain.db'));
  assert.notStrictEqual(a, sqliteFingerprint('/a/b/other.db'));
  assert.strictEqual(a.length, 16);
});

test('first claim binds; same source re-claims cleanly', async () => {
  const p = fakePool();
  const first = await claimSourceIdentity(p, { schema: 'memda', fingerprint: 'fp-live', sqlitePath: '/live.db' });
  assert.deepStrictEqual({ ok: first.ok, bound: first.bound }, { ok: true, bound: true });
  const again = await claimSourceIdentity(p, { schema: 'memda', fingerprint: 'fp-live', sqlitePath: '/live.db' });
  assert.strictEqual(again.ok, true);
  assert.strictEqual(again.bound, false, 'already-owned by same source is not a fresh bind');
});

test('a different source is a conflict, not an overwrite', async () => {
  const p = fakePool();
  await claimSourceIdentity(p, { schema: 'memda', fingerprint: 'fp-live', sqlitePath: '/live.db' });
  const other = await claimSourceIdentity(p, { schema: 'memda', fingerprint: 'fp-dev', sqlitePath: '/dev.db' });
  assert.strictEqual(other.ok, false);
  assert.strictEqual(other.conflict, true);
  assert.strictEqual(other.existing.fingerprint, 'fp-live');
  assert.match(other.message, /mirrors exactly one SQLite database/);
});

test('assertSourceIdentity strict throws on conflict', async () => {
  const p = fakePool();
  await claimSourceIdentity(p, { schema: 'ctm', fingerprint: 'fp-1', sqlitePath: '/1.db' });
  await assert.rejects(
    () => assertSourceIdentity(p, { schema: 'ctm', fingerprint: 'fp-2', sqlitePath: '/2.db' }, { mode: 'strict' }),
    (e) => e.code === 'STORAGE_SOURCE_CONFLICT',
  );
});

test('assertSourceIdentity warn logs and returns without throwing', async () => {
  const p = fakePool();
  await claimSourceIdentity(p, { schema: 'ctm', fingerprint: 'fp-1', sqlitePath: '/1.db' });
  const warnings = [];
  const verdict = await assertSourceIdentity(
    p, { schema: 'ctm', fingerprint: 'fp-2', sqlitePath: '/2.db' },
    { mode: 'warn', logger: { warn: (m) => warnings.push(m) } },
  );
  assert.strictEqual(verdict.ok, false);
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /SOURCE CONFLICT/);
});

test('PgBackend refuses a source conflict before running handlers', async () => {
  const p = fakePool();
  await claimSourceIdentity(p, { schema: 'ctm', fingerprint: 'fp-live', sqlitePath: '/live.db' });
  const backend = new PgBackend({
    pool: p,
    sourceIdentity: { schema: 'ctm', fingerprint: 'fp-dev', sqlitePath: '/dev.db' },
  });

  await assert.rejects(
    () => backend.run(opContext('getSetting'), 'theme'),
    (e) => e.code === 'STORAGE_SOURCE_CONFLICT',
  );
});
