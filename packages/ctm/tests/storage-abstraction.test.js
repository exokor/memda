'use strict';

const test = require('node:test');
const assert = require('node:assert');

// Hermetic: the storage abstraction touches no real database. We back
// SqliteBackend with a fake module, so this suite needs no DB connection.
const {
  StorageBackend,
  SqliteBackend,
  ShadowBackend,
  FanoutStorageBackend,
  shadowWriteArgs,
  ParityLogger,
  OperationLedger,
  OP_META,
  opContext,
  buildBackend,
  buildOverrides,
  pgImplementedOpsFor,
  parseAllow,
  readStorageEnv,
  MODES,
  isCompactedOutboxArgs,
  claimSqliteOwnerToken,
} = require('@memda/shared/storage');

function writeBackend(db = fakeDb(), databaseId = `test-${Math.random()}`) {
  return new SqliteBackend(db, {
    databaseId,
    ownerToken: claimSqliteOwnerToken({ databaseId, ownerId: 'storage-test' }),
  });
}

function fakeDb() {
  const calls = [];
  return {
    calls,
    getSetting: (k) => { calls.push(['getSetting', k]); return `v:${k}`; },
    setSetting: (k, v) => { calls.push(['setSetting', k, v]); return true; },
    getDbPath: () => '/tmp/fake-task-manager.db',
  };
}

test('SqliteBackend delegates run() to the underlying module function', async () => {
  const db = fakeDb();
  const be = new SqliteBackend(db);
  const out = await be.run(opContext('getSetting'), 'theme');
  assert.strictEqual(out, 'v:theme');
  assert.deepStrictEqual(db.calls.at(-1), ['getSetting', 'theme']);
});

test('SqliteBackend.run() throws on an unknown op', async () => {
  const be = new SqliteBackend(fakeDb());
  await assert.rejects(() => be.run(opContext('nopeNotReal')), /unknown op "nopeNotReal"/);
});

test('SqliteBackend requires a module and reports health', async () => {
  assert.throws(() => new SqliteBackend(null), /requires the data module/);
  const h = await new SqliteBackend(fakeDb()).health();
  assert.strictEqual(h.ok, true);
  assert.strictEqual(h.engine, 'sqlite');
  assert.strictEqual(h.path, '/tmp/fake-task-manager.db');
  assert.strictEqual(h.access, 'read-only');
});

test('SqliteBackend requires its unforgeable owner token for writes and transactions', async () => {
  const readonly = new SqliteBackend(fakeDb(), { databaseId: 'test-readonly' });
  await assert.rejects(() => readonly.run(opContext('setSetting'), 'theme', 'dark'), (error) => error.code === 'SQLITE_OWNER_TOKEN_REQUIRED');
  const writable = writeBackend(fakeDb(), 'test-writable');
  assert.equal(await writable.run(opContext('setSetting'), 'theme', 'dark'), true);
  assert.equal((await writable.health()).access, 'read-write');
});

test('opContext pulls kind/equality from OP_META and defaults conservatively', () => {
  assert.deepStrictEqual(opContext('getSetting'), { name: 'getSetting', kind: 'read', equality: 'exact' });
  assert.deepStrictEqual(opContext('setSetting'), { name: 'setSetting', kind: 'write', equality: 'exact' });
  // Unknown op -> conservative default (write + exact), never silently weakened.
  assert.deepStrictEqual(opContext('mysteryOp'), { name: 'mysteryOp', kind: 'write', equality: 'exact' });
  assert.ok(OP_META.getSetting && OP_META.getKv, 'proof ops are registered');
});

test('buildBackend("sqlite") returns the sqlite backend unchanged', () => {
  const sqlite = new SqliteBackend(fakeDb());
  assert.strictEqual(buildBackend('sqlite', { sqlite }), sqlite);
  // Default (undefined) mode is sqlite.
  assert.strictEqual(buildBackend(undefined, { sqlite }), sqlite);
});

test('readStorageEnv defaults to sqlite and leaves Postgres disabled until flagged', () => {
  const empty = readStorageEnv('CTM', {});
  assert.strictEqual(empty.backend, 'sqlite');
  assert.strictEqual(empty.pgUrl, null);
  assert.strictEqual(empty.sampleRate, 0.05);
  assert.strictEqual(empty.allow, '*');

  const flagged = readStorageEnv('CTM', {
    CTM_DB_BACKEND: 'shadow-pg',
    CTM_DB_PG_URL: 'postgresql://127.0.0.1:55432/workbench',
    CTM_DB_SHADOW_SAMPLE: '1',
    CTM_DB_SHADOW_OPS: 'getSetting,setSetting',
  });
  assert.strictEqual(flagged.backend, 'shadow-pg');
  assert.strictEqual(flagged.pgUrl, 'postgresql://127.0.0.1:55432/workbench');
  assert.strictEqual(flagged.sampleRate, 1);
  assert.deepStrictEqual(flagged.allow, ['getSetting', 'setSetting']);
});

test('shadow-pg refuses primary-shaped launchd environments without an explicit override', () => {
  const primaryEnv = {
    MEMDA_DB_BACKEND: 'shadow-pg',
    MEMDA_MANAGED_BY_LAUNCHD: '1',
  };
  assert.throws(
    () => readStorageEnv('MEMDA', primaryEnv),
    (error) => error && error.code === 'CTM_PG_SHADOW_PRIMARY_REFUSED',
  );
  assert.equal(readStorageEnv('MEMDA', {
    ...primaryEnv,
    CTM_ALLOW_PG_SHADOW_ON_PRIMARY: '1',
  }).backend, 'shadow-pg');
  assert.equal(readStorageEnv('MEMDA', {
    MEMDA_DB_BACKEND: 'shadow-pg',
    DEV_CTM_PORT: '45678',
  }).backend, 'shadow-pg');
});

test('Postgres/shadow modes fail loud (no Postgres backend in this build)', () => {
  const sqlite = new SqliteBackend(fakeDb());
  for (const m of ['postgres', 'shadow-pg', 'shadow-sqlite', 'fanout-sqlite-pg', 'fanout-pg-sqlite']) {
    assert.throws(() => buildBackend(m, { sqlite }), /requires a Postgres backend/, `mode ${m}`);
  }
});

test('buildBackend rejects an unknown mode', () => {
  const sqlite = new SqliteBackend(fakeDb());
  assert.throws(() => buildBackend('mysql', { sqlite }), /unknown \*_DB_BACKEND="mysql"/);
  assert.deepStrictEqual(MODES, ['sqlite', 'shadow-pg', 'shadow-sqlite', 'postgres', 'fanout-sqlite-pg', 'fanout-pg-sqlite']);
});

test('shadow and fanout modes build when a pg backend is supplied', () => {
  const sqlite = new SqliteBackend(fakeDb());
  const pg = new SqliteBackend(fakeDb()); // stand-in with the StorageBackend shape
  const shadowPg = buildBackend('shadow-pg', { sqlite, pg });
  assert.ok(shadowPg instanceof ShadowBackend);
  assert.strictEqual(shadowPg.primary, sqlite);   // SQLite is truth in shadow-pg
  assert.strictEqual(shadowPg.secondary, pg);
  const shadowSqlite = buildBackend('shadow-sqlite', { sqlite, pg });
  assert.strictEqual(shadowSqlite.primary, pg);    // Postgres is truth in shadow-sqlite
  assert.strictEqual(shadowSqlite.secondary, sqlite);
  assert.strictEqual(buildBackend('postgres', { sqlite, pg }), pg);
  const ledger = new OperationLedger();
  const fanoutSqlitePg = buildBackend('fanout-sqlite-pg', { sqlite, pg, fanoutStartMode: 'parallel', ledger });
  assert.ok(fanoutSqlitePg instanceof FanoutStorageBackend);
  assert.strictEqual(fanoutSqlitePg.responseAuthority, 'sqlite');
  assert.strictEqual(fanoutSqlitePg.startMode, 'parallel');
  assert.strictEqual(fanoutSqlitePg.ledger, ledger);
  const fanoutPgSqlite = buildBackend('fanout-pg-sqlite', { sqlite, pg });
  assert.strictEqual(fanoutPgSqlite.responseAuthority, 'pg');
});

test('fanout build rejects unsupported staged PG visibility', () => {
  const sqlite = new SqliteBackend(fakeDb());
  const pg = new SqliteBackend(fakeDb());
  assert.throws(
    () => buildBackend('fanout-sqlite-pg', { sqlite, pg, pgVisibility: 'staged' }),
    /requires \*_DB_PG_VISIBILITY=direct/,
  );
});

test('buildOverrides routes only allowlisted ops through the backend', async () => {
  const db = fakeDb();
  const be = new SqliteBackend(db);
  // allow '*' -> every listed op is routed
  const all = buildOverrides(be, { ops: ['getSetting', 'setSetting'] });
  assert.deepStrictEqual(Object.keys(all).sort(), ['getSetting', 'setSetting']);
  assert.strictEqual(await all.getSetting('x'), 'v:x'); // routed call reaches the module

  // allow subset -> only that op is routed
  const some = buildOverrides(be, { ops: ['getSetting', 'setSetting'], allow: ['getSetting'] });
  assert.deepStrictEqual(Object.keys(some), ['getSetting']);
});

test('pgImplementedOpsFor exposes only Postgres handlers present on a module', () => {
  const ops = pgImplementedOpsFor({
    getSetting() {},
    setSetting() {},
    ftsSearchPrompts() {},
    notMigratedYet() {},
  }).sort();
  assert.deepStrictEqual(ops, ['ftsSearchPrompts', 'getSetting', 'setSetting']);
});

test('parseAllow normalizes the allowlist flag', () => {
  assert.strictEqual(parseAllow(undefined), '*');
  assert.strictEqual(parseAllow(''), '*');
  assert.strictEqual(parseAllow('*'), '*');
  assert.deepStrictEqual(parseAllow('getSetting, setSetting ,'), ['getSetting', 'setSetting']);
});

test('ShadowBackend skeleton degrades to the primary and validates inputs', async () => {
  assert.throws(() => new ShadowBackend({ primary: null, secondary: {} }), /requires both/);
  const primary = new SqliteBackend(fakeDb());
  const secondary = new SqliteBackend(fakeDb());
  const sb = new ShadowBackend({ primary, secondary });
  // Chunk 1: run() degrades to the primary (no compare yet).
  assert.strictEqual(await sb.run(opContext('getSetting'), 'k'), 'v:k');
});

test('ParityLogger records, caps, and never throws', () => {
  const log = new ParityLogger({ max: 3 });
  for (let i = 0; i < 5; i++) log.log(opContext('getSetting'), { kind: 'read-divergence', i });
  assert.strictEqual(log.count(), 3, 'ring buffer capped at max');
  assert.strictEqual(log.recent(1)[0].op, 'getSetting');
});

test('ParityLogger records durable promotion counters without raw data', () => {
  const log = new ParityLogger();
  log.record(opContext('getSetting'), 'reads');
  log.record(opContext('getSetting'), 'compares', 2);
  log.record(opContext('setSetting'), 'writes');
  const stats = log.stats();
  assert.strictEqual(stats.reads, 1);
  assert.strictEqual(stats.compares, 2);
  assert.strictEqual(stats.writes, 1);
  assert.deepStrictEqual(stats.perOp.getSetting, { reads: 1, compares: 2 });
  assert.deepStrictEqual(stats.perSource.shadow.perOp.getSetting, { reads: 1, compares: 2 });
  assert.deepStrictEqual(log.stats({ op: 'setSetting' }).perOp.setSetting, { writes: 1 });
});

test('ParityLogger records per-minute shadow metric buckets', () => {
  const log = new ParityLogger();
  log.recordMetric(opContext('getSetting'), {
    source: 'shadow',
    phase: 'secondary_read',
    ms: 2.5,
    pending: 3,
    instanceId: 'test-instance',
    processPid: 12345,
    ts: 1735689600123,
  });
  log.recordMetric(opContext('getSetting'), {
    source: 'shadow',
    phase: 'secondary_read',
    ms: 4,
    error: true,
    pending: 1,
    instanceId: 'test-instance',
    processPid: 12345,
    ts: 1735689659123,
  });
  const rows = log.metrics({ op: 'getSetting', phase: 'secondary_read' });
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].count, 2);
  assert.strictEqual(rows[0].errorCount, 1);
  assert.strictEqual(rows[0].totalMs, 6.5);
  assert.strictEqual(rows[0].maxMs, 4);
  assert.strictEqual(rows[0].pendingSum, 4);
  assert.strictEqual(rows[0].maxPending, 3);
  assert.strictEqual(rows[0].instanceId, 'test-instance');
  assert.strictEqual(rows[0].processPid, 12345);
});

test('ParityLogger records coverage counters and outbox status', () => {
  const log = new ParityLogger();
  log.recordCoverage(opContext('getSetting'), {
    source: 'direct',
    implemented: true,
    shadowed: true,
  });
  log.recordCoverage(opContext('getSetting'), {
    source: 'direct',
    implemented: true,
    shadowed: true,
  });

  const coverage = log.coverage({ op: 'getSetting' });
  assert.strictEqual(coverage.length, 1);
  assert.strictEqual(coverage[0].calls, 2);
  assert.strictEqual(coverage[0].shadowed, true);

  const id = log.enqueueOutbox(opContext('setSetting'), ['theme', 'dark'], { source: 'direct' });
  const row = log.markOutbox(id, 'error', { error: 'pg down' });
  assert.strictEqual(row.status, 'error');
  assert.strictEqual(row.attempts, 1);
  assert.ok(row.instanceId);
  assert.strictEqual(row.processPid, process.pid);
  assert.match(log.pendingOutbox({ status: 'error', due: false })[0].argsHash, /^[a-f0-9]{16}$/);
});

test('ParityLogger can compact oversized outbox args without losing the args hash', () => {
  const log = new ParityLogger();
  const id = log.enqueueOutbox(opContext('setSetting'), ['theme', 'x'.repeat(200)], {
    source: 'direct',
    compactArgs: true,
    maxArgsBytes: 32,
  });
  const row = log.pendingOutbox({ status: 'pending', due: false })[0];

  assert.strictEqual(row.id, id);
  assert.match(row.argsHash, /^[a-f0-9]{16}$/);
  assert.strictEqual(row.detail.compacted, true);
  assert.strictEqual(row.detail.estimatedBytes, true);
  assert.strictEqual(row.detail.compactReason, 'args_json_too_large');
  assert.strictEqual(isCompactedOutboxArgs(row.argsJson), true);
});

test('ParityLogger compacts done outbox payloads after successful replay', () => {
  const log = new ParityLogger();
  const id = log.enqueueOutbox(opContext('appendSessionMessageRows'), [
    'session-1',
    [{ role: 'assistant', text: 'x'.repeat(200) }],
    0,
  ], { source: 'direct' });

  const marked = log.markOutbox(id, 'done');
  assert.strictEqual(marked.status, 'done');
  assert.strictEqual(isCompactedOutboxArgs(marked.argsJson), true);
  assert.strictEqual(marked.argsJson[0].argsHash, marked.argsHash);
  assert.strictEqual(marked.argsJson[0].reason, 'done_payload_released');
  assert.strictEqual(marked.detail.doneCompacted, true);
});

test('ParityLogger can delete successful direct-shadow outbox rows', () => {
  const log = new ParityLogger();
  const id = log.enqueueOutbox(opContext('setSetting'), ['theme', 'dark'], { source: 'direct' });

  const deleted = log.deleteOutbox(id);

  assert.deepStrictEqual(deleted, {
    id,
    status: 'done',
    attempts: 0,
    deleted: true,
    previousStatus: 'pending',
  });
  assert.deepStrictEqual(log.pendingOutbox({ status: 'pending', due: false }), []);
});

test('ParityLogger prunes only old completed outbox rows', () => {
  const log = new ParityLogger();
  const oldDone = log.enqueueOutbox(opContext('setSetting'), ['old', 'value'], { source: 'direct' });
  const recentDone = log.enqueueOutbox(opContext('setSetting'), ['new', 'value'], { source: 'direct' });
  const pending = log.enqueueOutbox(opContext('setSetting'), ['pending', 'value'], { source: 'direct' });
  log.markOutbox(oldDone, 'done');
  log.markOutbox(recentDone, 'done');

  const doneRows = log.pendingOutbox({ status: 'done', due: false });
  doneRows.find((row) => row.id === oldDone).updatedAt = Date.now() - 48 * 60 * 60 * 1000;

  const report = log.pruneOutbox({ retainMs: 24 * 60 * 60 * 1000, limit: 10 });

  assert.strictEqual(report.deleted, 1);
  assert.deepStrictEqual(log.pendingOutbox({ status: 'done', due: false }).map((row) => row.id), [recentDone]);
  assert.deepStrictEqual(log.pendingOutbox({ status: 'pending', due: false }).map((row) => row.id), [pending]);
});

test('ParityLogger claims due outbox rows by source/op', () => {
  const log = new ParityLogger();
  const setting = log.enqueueOutbox(opContext('setSetting'), ['theme', 'dark'], { source: 'shadow' });
  const kv = log.enqueueOutbox(opContext('setKv'), ['owner', 'jane'], { source: 'direct' });
  log.markOutbox(setting, 'error', { error: 'pg down' });
  log.markOutbox(kv, 'error', { error: 'pg down' });

  const rows = log.claimOutbox({ status: 'error', source: 'shadow', op: 'setSetting', due: false });

  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].id, setting);
  assert.strictEqual(rows[0].status, 'running');
  assert.strictEqual(rows[0].attempts, 2);
  assert.strictEqual(log.pendingOutbox({ status: 'error', due: false }).length, 1);
});


test('StorageBackend base run()/transaction() are abstract', async () => {
  await assert.rejects(() => new StorageBackend().run(opContext('x')), /run\(\) not implemented/);
  await assert.rejects(() => new StorageBackend().transaction([]), /transaction\(\) not implemented/);
});

test('ShadowBackend.transaction: primary atomic + commits first, secondary best-effort', async () => {
  const seen = { primary: null, secondary: null };
  const primary = { transaction: async (ops) => { seen.primary = ops; return ['ok']; } };
  const secondary = { transaction: async (ops) => { seen.secondary = ops; } };
  const sb = new ShadowBackend({ primary, secondary, sampleRate: 1, awaitCompare: true });
  const ops = [{ name: 'setSetting', args: ['a', 1] }, { name: 'setSetting', args: ['b', 2] }];
  const result = await sb.transaction(ops);
  assert.deepStrictEqual(result, ['ok'], 'caller gets the primary result');
  assert.strictEqual(seen.primary, ops, 'primary ran the batch');
  assert.strictEqual(seen.secondary, ops, 'secondary mirrored the batch');
  assert.strictEqual(sb.stats.writes, 2, 'counts each op');
});

test('ShadowBackend.transaction: a secondary failure never breaks the caller', async () => {
  const primary = { transaction: async () => ['ok'] };
  const secondary = { transaction: async () => { throw new Error('pg down'); } };
  const sb = new ShadowBackend({ primary, secondary, sampleRate: 1, awaitCompare: true });
  const result = await sb.transaction([{ name: 'setSetting', args: ['a', 1] }]);
  assert.deepStrictEqual(result, ['ok'], 'primary result still returned despite secondary failure');
  assert.strictEqual(sb.stats.writeErrors, 1, 'secondary failure recorded');
});

test('ShadowBackend records promotion counters through the parity recorder', async () => {
  const records = [];
  const metrics = [];
  const parity = {
    record: async (ctx, field, count, opts = {}) => { records.push({ op: ctx.name, field, count, source: opts.source }); },
    recordMetric: async (ctx, metric) => { metrics.push({ op: ctx.name, phase: metric.phase, source: metric.source }); },
    log: async () => {},
  };
  const primary = { run: async () => [{ id: 1 }] };
  const secondary = { run: async () => [{ id: '1' }] };
  const sb = new ShadowBackend({ primary, secondary, parity, sampleRate: 1, awaitCompare: true });

  await sb.run(opContext('ftsSearchPrompts'), 'pizza', 10);

  assert.strictEqual(sb.stats.reads, 1);
  assert.strictEqual(sb.stats.compares, 1);
  assert.deepStrictEqual(records, [
    { op: 'ftsSearchPrompts', field: 'reads', count: 1, source: 'shadow' },
    { op: 'ftsSearchPrompts', field: 'compares', count: 1, source: 'shadow' },
  ]);
  assert.deepStrictEqual(metrics.map((m) => m.phase), ['primary_read', 'secondary_read', 'compare']);
  assert.ok(metrics.every((m) => m.source === 'shadow'));
});

test('ShadowBackend records executor timeout metrics for async shadow work', async () => {
  const parity = new ParityLogger();
  const primary = { run: async () => 'sqlite-value' };
  const secondary = { run: async () => new Promise(() => {}) };
  const sb = new ShadowBackend({
    primary,
    secondary,
    parity,
    sampleRate: 1,
    executorOptions: { timeoutMs: 1 },
  });

  assert.strictEqual(await sb.run(opContext('getSetting'), 'theme', 'light'), 'sqlite-value');
  await sb.drain();

  const rows = parity.metrics({ source: 'shadow', op: 'getSetting', phase: 'executor_timeout' });
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].count, 1);
  assert.strictEqual(rows[0].errorCount, 1);
});

test('ShadowBackend can replay claimed outbox writes to the secondary', async () => {
  const parity = new ParityLogger();
  const id = parity.enqueueOutbox(opContext('setSetting'), ['theme', 'dark'], { source: 'shadow' });
  parity.markOutbox(id, 'error', { error: 'temporary pg outage' });
  const calls = [];
  const primary = { run: async () => undefined };
  const secondary = { run: async (ctx, ...args) => { calls.push({ op: ctx.name, args }); } };
  const sb = new ShadowBackend({ primary, secondary, parity, sampleRate: 0, awaitCompare: true });

  const report = await sb.replayOutbox({ due: false });

  assert.deepStrictEqual(report, { scanned: 1, replayed: 1, done: 1, error: 0, dead: 0, skipped: 0 });
  assert.deepStrictEqual(calls, [{ op: 'setSetting', args: ['theme', 'dark'] }]);
  assert.strictEqual(parity.pendingOutbox({ status: 'done', due: false })[0].id, id);
});

test('ShadowBackend lazy outbox skips success rows but records failure rows', async () => {
  const okParity = new ParityLogger();
  const okPrimary = { run: async () => true };
  const okSecondary = { run: async () => true };
  const ok = new ShadowBackend({
    primary: okPrimary,
    secondary: okSecondary,
    parity: okParity,
    sampleRate: 0,
    awaitCompare: true,
    durableOps: ['createPrompt'],
  });
  assert.strictEqual(await ok.run(opContext('setSetting'), 'theme', 'dark'), true);
  assert.deepStrictEqual(okParity.outboxDepth(), {});

  const failParity = new ParityLogger();
  const fail = new ShadowBackend({
    primary: { run: async () => true },
    secondary: { run: async () => { throw new Error('pg down'); } },
    parity: failParity,
    sampleRate: 0,
    awaitCompare: true,
    durableOps: ['createPrompt'],
  });
  assert.strictEqual(await fail.run(opContext('setSetting'), 'theme', 'dark'), true);
  assert.deepStrictEqual(failParity.outboxDepth(), { error: 1 });
});

test('ShadowBackend rechecks transient mismatches before logging', async () => {
  const parity = new ParityLogger();
  let reads = 0;
  const sb = new ShadowBackend({
    primary: { run: async () => 'new' },
    secondary: {
      run: async () => {
        reads += 1;
        return reads === 1 ? 'old' : 'new';
      },
    },
    parity,
    sampleRate: 1,
    awaitCompare: true,
    recheckMs: 0,
  });

  assert.strictEqual(await sb.run(opContext('getSetting'), 'theme', 'light'), 'new');
  assert.strictEqual(sb.stats.transientMismatches, 1);
  assert.strictEqual(sb.stats.mismatches, 0);
  assert.strictEqual(parity.recent().length, 0);
});

test('ShadowBackend rechecks read mismatches against a fresh primary read', async () => {
  const parity = new ParityLogger();
  let primaryReads = 0;
  const sb = new ShadowBackend({
    primary: {
      run: async () => {
        primaryReads += 1;
        return primaryReads === 1 ? 'snapshot' : 'fresh';
      },
    },
    secondary: { run: async () => 'fresh' },
    parity,
    sampleRate: 1,
    awaitCompare: true,
    recheckMs: 0,
  });

  assert.strictEqual(await sb.run(opContext('getSetting'), 'theme', 'light'), 'snapshot');
  assert.strictEqual(primaryReads >= 2, true);
  assert.strictEqual(sb.stats.transientMismatches, 1);
  assert.strictEqual(sb.stats.mismatches, 0);
  assert.strictEqual(parity.recent().length, 0);
});

test('ShadowBackend compare-self re-runs primary instead of comparing the same reference', async () => {
  let primaryReads = 0;
  let secondaryReads = 0;
  const sb = new ShadowBackend({
    primary: { run: async () => ({ id: 'row-1', n: 7n, at: new Date('2026-01-01T00:00:00.000Z') }) },
    secondary: { run: async () => { secondaryReads += 1; return null; } },
    parity: new ParityLogger(),
    sampleRate: 1,
    awaitCompare: true,
    compareSelf: true,
  });
  sb.primary.run = async () => {
    primaryReads += 1;
    return { id: 'row-1', n: 7n, at: new Date('2026-01-01T00:00:00.000Z') };
  };

  await sb.run(opContext('getSetting'), 'fixture', null);

  assert.strictEqual(primaryReads, 2);
  assert.strictEqual(secondaryReads, 0);
  assert.strictEqual(sb.stats.mismatches, 0);
});

test('ShadowBackend stale outbox check marks terminal without replaying payload', async () => {
  const parity = new ParityLogger();
  const id = parity.enqueueOutbox(opContext('setSetting'), ['theme', 'old'], { source: 'shadow' });
  parity.markOutbox(id, 'error', { error: 'temporary pg outage' });
  const calls = [];
  const primary = { run: async () => undefined };
  const secondary = { run: async (ctx, ...args) => { calls.push({ op: ctx.name, args }); } };
  const sb = new ShadowBackend({ primary, secondary, parity, sampleRate: 0, awaitCompare: true });

  const report = await sb.replayOutbox({
    due: false,
    staleCheck: () => ({ stale: true, reason: 'sqlite value changed' }),
  });

  assert.deepStrictEqual(report, { scanned: 1, replayed: 0, done: 0, error: 0, dead: 1, skipped: 1 });
  assert.deepStrictEqual(calls, []);
  const row = parity.pendingOutbox({ status: 'dead', due: false })[0];
  assert.strictEqual(row.id, id);
  assert.strictEqual(row.detail.stale, true);
});

test('ShadowBackend marks compacted outbox payloads dead instead of replaying placeholders', async () => {
  const parity = new ParityLogger();
  const id = parity.enqueueOutbox(opContext('setSetting'), ['theme', 'x'.repeat(200)], {
    source: 'shadow',
    compactArgs: true,
    maxArgsBytes: 32,
  });
  parity.markOutbox(id, 'error', { error: 'temporary pg outage' });
  const calls = [];
  const primary = { run: async () => undefined };
  const secondary = { run: async (ctx, ...args) => { calls.push({ op: ctx.name, args }); } };
  const sb = new ShadowBackend({ primary, secondary, parity, sampleRate: 0, awaitCompare: true });

  const report = await sb.replayOutbox({ due: false });

  assert.deepStrictEqual(report, { scanned: 1, replayed: 0, done: 0, error: 0, dead: 1, skipped: 1 });
  assert.deepStrictEqual(calls, []);
  const row = parity.pendingOutbox({ status: 'dead', due: false })[0];
  assert.strictEqual(row.id, id);
  assert.strictEqual(row.detail.compacted, true);
  assert.match(row.detail.reason, /replay unavailable/);
});

test('shadowWriteArgs carries SQLite generated ids for prompt creates', () => {
  assert.deepStrictEqual(
    shadowWriteArgs(opContext('createPrompt'), [{ title: 'A' }], 42),
    [{ title: 'A' }, 42],
  );
  assert.deepStrictEqual(
    shadowWriteArgs(opContext('createFolder'), [{ name: 'F' }], 7),
    [{ name: 'F' }, 7],
  );
  assert.deepStrictEqual(
    shadowWriteArgs(opContext('createTemplate'), [{ name: 'T' }], 8),
    [{ name: 'T' }, 8],
  );
  assert.deepStrictEqual(
    shadowWriteArgs(opContext('createChain'), [{ name: 'C' }], 9),
    [{ name: 'C' }, 9],
  );
  assert.deepStrictEqual(
    shadowWriteArgs(opContext('insertKnowledge'), [{ subject: 'A' }], { id: 'k1' }),
    [{ subject: 'A' }, 'k1'],
  );
  assert.deepStrictEqual(
    shadowWriteArgs(opContext('insertMemory'), [{ source: 'calendar', content: 'x' }], { id: 'm1' }),
    [{ source: 'calendar', content: 'x' }, 'm1'],
  );
  assert.deepStrictEqual(
    shadowWriteArgs(opContext('setSetting'), ['theme', 'dark'], undefined),
    ['theme', 'dark'],
  );
});
