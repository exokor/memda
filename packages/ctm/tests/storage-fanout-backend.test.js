'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  FanoutStorageBackend,
  OperationLedger,
  ParityLogger,
  opContext,
} = require('@memda/shared/storage');
const { waitFor } = require('../../../tools/wait-for');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function tick(n = 3) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

class FakeBackend {
  constructor(name, handlers = {}, events = []) {
    this.name = name;
    this.handlers = handlers;
    this.events = events;
  }

  async run(ctx, ...args) {
    this.events.push(`${this.name}:start:${ctx.name}:${args[0] == null ? '' : args[0]}`);
    const handler = this.handlers[ctx.name] || this.handlers.default;
    if (!handler) return `${this.name}:${ctx.name}`;
    return handler(ctx, args);
  }

  async transaction(ops) {
    this.events.push(`${this.name}:start:transaction:${ops.length}`);
    const handler = this.handlers.transaction || this.handlers.default;
    if (!handler) return ops.map((op) => `${this.name}:${op.name}`);
    return handler({ name: 'transaction', kind: 'write' }, [ops]);
  }

  async health() {
    return { ok: true, engine: this.name };
  }
}

test('FanoutStorageBackend parallel mode starts PG before SQLite authority finishes', async () => {
  const events = [];
  const sqliteGate = deferred();
  const pgGate = deferred();
  const sqlite = new FakeBackend('sqlite', {
    setSetting: async () => sqliteGate.promise,
  }, events);
  const pg = new FakeBackend('pg', {
    setSetting: async () => pgGate.promise,
  }, events);
  const ledger = new OperationLedger();
  const fanout = new FanoutStorageBackend({
    sqlite,
    pg,
    ledger,
    responseAuthority: 'sqlite',
    startMode: 'parallel',
  });

  const resultPromise = fanout.run(opContext('setSetting'), 'theme', 'dark');
  // Both gates are test-held, so the race is one-sided: wait on the event itself (the hang guard
  // bounds a hung PG start), never on a sleep or a wall-clock deadline.
  const pgStarted = await waitFor(() => events.includes('pg:start:setSetting:theme'), {
    label: 'PG work started while SQLite was still pending',
  });
  assert.ok(pgStarted, 'PG work started while SQLite was still pending');
  assert.strictEqual(ledger.recent(1)[0].outcome, 'pending');

  pgGate.resolve(undefined);
  sqliteGate.resolve('sqlite-ok');
  assert.strictEqual(await resultPromise, 'sqlite-ok');
  await fanout.drain({ timeoutMs: 0 });
  assert.strictEqual(ledger.recent(1)[0].outcome, 'both_committed');
});

test('FanoutStorageBackend after-authority mode does not start PG until SQLite succeeds', async () => {
  const events = [];
  const sqliteGate = deferred();
  const sqlite = new FakeBackend('sqlite', {
    setSetting: async () => sqliteGate.promise,
  }, events);
  const pg = new FakeBackend('pg', {
    setSetting: async () => undefined,
  }, events);
  const fanout = new FanoutStorageBackend({
    sqlite,
    pg,
    responseAuthority: 'sqlite',
    startMode: 'after-authority',
  });

  const resultPromise = fanout.run(opContext('setSetting'), 'theme', 'dark');
  await tick();
  assert.deepStrictEqual(events, ['sqlite:start:setSetting:theme']);

  sqliteGate.resolve('sqlite-ok');
  assert.strictEqual(await resultPromise, 'sqlite-ok');
  await fanout.drain({ timeoutMs: 0 });
  assert.deepStrictEqual(events, [
    'sqlite:start:setSetting:theme',
    'pg:start:setSetting:theme',
  ]);
});

test('FanoutStorageBackend records PG-orphan outcome when PG succeeds but SQLite authority fails', async () => {
  const sqlite = new FakeBackend('sqlite', {
    setSetting: async () => { throw new Error('sqlite rejected'); },
  });
  const pg = new FakeBackend('pg', {
    setSetting: async () => undefined,
  });
  const ledger = new OperationLedger();
  const fanout = new FanoutStorageBackend({
    sqlite,
    pg,
    ledger,
    responseAuthority: 'sqlite',
    startMode: 'parallel',
  });

  await assert.rejects(
    () => fanout.run(opContext('setSetting'), 'theme', 'dark'),
    /sqlite rejected/,
  );
  await fanout.drain({ timeoutMs: 0 });

  const rec = ledger.recent(1)[0];
  assert.strictEqual(rec.sqlite.status, 'error');
  assert.strictEqual(rec.pg.status, 'ok');
  assert.strictEqual(rec.outcome, 'pg_orphan');
});

test('FanoutStorageBackend serializes same-key PG writes while preserving SQLite authority returns', async () => {
  const events = [];
  const firstPg = deferred();
  let pgCalls = 0;
  const sqlite = new FakeBackend('sqlite', {
    setSetting: async (_ctx, args) => `sqlite:${args[1]}`,
  }, events);
  const pg = new FakeBackend('pg', {
    setSetting: async () => {
      pgCalls += 1;
      if (pgCalls === 1) return firstPg.promise;
      return undefined;
    },
  }, events);
  const fanout = new FanoutStorageBackend({
    sqlite,
    pg,
    responseAuthority: 'sqlite',
    startMode: 'parallel',
  });

  const a = fanout.run(opContext('setSetting'), 'same-key', 'a');
  const b = fanout.run(opContext('setSetting'), 'same-key', 'b');
  assert.strictEqual(await a, 'sqlite:a');
  assert.strictEqual(await b, 'sqlite:b');
  await tick();

  assert.strictEqual(events.filter((e) => e.startsWith('pg:start:setSetting')).length, 1);
  firstPg.resolve(undefined);
  await fanout.drain({ timeoutMs: 0 });
  assert.strictEqual(events.filter((e) => e.startsWith('pg:start:setSetting')).length, 2);
});

test('FanoutStorageBackend compares sampled reads and records fanout metrics', async () => {
  const parity = new ParityLogger();
  const sqlite = new FakeBackend('sqlite', {
    getSetting: async () => 'sqlite-value',
  });
  const pg = new FakeBackend('pg', {
    getSetting: async () => 'pg-value',
  });
  const ledger = new OperationLedger();
  const fanout = new FanoutStorageBackend({
    sqlite,
    pg,
    ledger,
    parity,
    responseAuthority: 'sqlite',
    startMode: 'parallel',
    sampleRate: 1,
    awaitSecondary: true,
  });

  assert.strictEqual(await fanout.run(opContext('getSetting'), 'theme'), 'sqlite-value');

  const rec = ledger.recent(1)[0];
  assert.strictEqual(rec.compare.status, 'mismatch');
  assert.strictEqual(rec.outcome, 'read_divergence');
  assert.strictEqual(parity.recent(1)[0].kind, 'read-divergence');
  assert.ok(parity.metrics({ source: 'fanout', phase: 'compare' }).length >= 1);
});

test('FanoutStorageBackend records executor timeout metrics for concurrent secondary work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const started = deferred();
  const parity = new ParityLogger();
  const sqlite = new FakeBackend('sqlite', {
    setSetting: async () => 'sqlite-ok',
  });
  const pg = new FakeBackend('pg', {
    setSetting: async () => { started.resolve(); return new Promise(() => {}); },
  });
  const fanout = new FanoutStorageBackend({
    sqlite,
    pg,
    parity,
    responseAuthority: 'sqlite',
    startMode: 'parallel',
    executorOptions: { timeoutMs: 1 },
    logger: { warn() {} },
  });

  assert.strictEqual(await fanout.run(opContext('setSetting'), 'theme', 'dark'), 'sqlite-ok');
  await started.promise;
  assert.strictEqual(parity.metrics({ source: 'fanout', op: 'setSetting', phase: 'executor_timeout' }).length, 0);
  t.mock.timers.tick(1);
  await fanout.drain({ timeoutMs: 0 });

  const rows = parity.metrics({ source: 'fanout', op: 'setSetting', phase: 'executor_timeout' });
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].count, 1);
  assert.strictEqual(rows[0].errorCount, 1);
});

test('FanoutStorageBackend settles parallel sampled read secondary when authority fails', async () => {
  const sqlite = new FakeBackend('sqlite', {
    getSetting: async () => { throw new Error('sqlite read rejected'); },
  });
  const pg = new FakeBackend('pg', {
    getSetting: async () => 'pg-value',
  });
  const ledger = new OperationLedger();
  const fanout = new FanoutStorageBackend({
    sqlite,
    pg,
    ledger,
    responseAuthority: 'sqlite',
    startMode: 'parallel',
    sampleRate: 1,
  });

  await assert.rejects(
    () => fanout.run(opContext('getSetting'), 'theme'),
    /sqlite read rejected/,
  );
  await fanout.drain({ timeoutMs: 0 });

  const rec = ledger.recent(1)[0];
  assert.strictEqual(rec.sqlite.status, 'error');
  assert.strictEqual(rec.pg.status, 'ok');
  assert.strictEqual(rec.outcome, 'read_authority_only');
});
