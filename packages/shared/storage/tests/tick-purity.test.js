'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  DirectShadowTap,
  ShadowBackend,
  SqliteBackend,
  FanoutStorageBackend,
  OperationLedger,
  claimSqliteOwnerToken,
} = require('..');

function writableSqlite(db, databaseId) {
  return new SqliteBackend(db, {
    databaseId,
    ownerToken: claimSqliteOwnerToken({ databaseId, ownerId: 'tick-purity-test' }),
  });
}

function shadowEnv(overrides = {}) {
  return {
    CTM_DB_BACKEND: 'shadow-pg',
    CTM_DB_SHADOW_SAMPLE: '1',
    CTM_DB_SHADOW_OPS: '*',
    CTM_DB_SHADOW_ALLOW_WILDCARD: '1',
    CTM_DB_SHADOW_DEFER_KEY: '1',
    ...overrides,
  };
}

class FakePg {
  constructor() {
    this.calls = [];
  }

  async run(ctx, ...args) {
    this.calls.push({ name: ctx.name, args });
    return undefined;
  }
}

class FakeParity {
  async record() {}
  async recordCoverage() {}
  async recordMetric() {}
  async log() {}
}

test('DirectShadowTap does not stringify write args on the caller tick', async () => {
  const tap = new DirectShadowTap({
    prefix: 'CTM',
    ops: ['tickPurityFixtureWrite'],
    env: shadowEnv(),
    pg: new FakePg(),
    parity: new FakeParity(),
  });
  const originalStringify = JSON.stringify;
  let synchronousStringifies = 0;
  JSON.stringify = (...args) => {
    synchronousStringifies += 1;
    return originalStringify(...args);
  };
  try {
    tap.recordWrite('tickPurityFixtureWrite', [{ payload: 'x'.repeat(4096) }]);
  } finally {
    JSON.stringify = originalStringify;
  }

  assert.equal(synchronousStringifies, 0);
  await tap.drain({ timeoutMs: 0 });
  await tap.close();
});

test('DirectShadowTap defer-key kill switch restores caller-tick identity hashing', async () => {
  const tap = new DirectShadowTap({
    prefix: 'CTM',
    ops: ['tickPurityFixtureWrite'],
    env: shadowEnv({ CTM_DB_SHADOW_DEFER_KEY: '0' }),
    pg: new FakePg(),
    parity: new FakeParity(),
  });
  const originalStringify = JSON.stringify;
  let synchronousStringifies = 0;
  JSON.stringify = (...args) => {
    synchronousStringifies += 1;
    return originalStringify(...args);
  };
  try {
    tap.recordWrite('tickPurityFixtureWrite', [{ payload: 'x'.repeat(4096) }]);
  } finally {
    JSON.stringify = originalStringify;
  }

  assert.ok(synchronousStringifies > 0);
  await tap.drain({ timeoutMs: 0 });
  await tap.close();
});

test('ShadowBackend schedules one combined task per asynchronous write', async () => {
  const scheduled = [];
  const executor = {
    schedule(task, opts) {
      scheduled.push({ task, opts });
      return Promise.resolve().then(task);
    },
    async drain() {},
    snapshot() { return { pending: 0 }; },
  };
  const primary = writableSqlite({ setSetting() {} }, 'tick-shadow');
  const secondary = new FakePg();
  const backend = new ShadowBackend({
    primary,
    secondary,
    parity: new FakeParity(),
    sampleRate: 0,
    executor,
  });

  await backend.run({ name: 'setSetting', kind: 'write', equality: 'exact' }, 'theme', 'dark');
  await backend.drain();

  assert.equal(scheduled.length, 1);
});

test('fanout authority result does not wait for ledger writes', async () => {
  let releaseLedger;
  const ledgerGate = new Promise((resolve) => { releaseLedger = resolve; });
  const ledger = new OperationLedger();
  for (const method of ['begin', 'markEngine', 'complete']) {
    const original = ledger[method].bind(ledger);
    ledger[method] = async (...args) => {
      await ledgerGate;
      return original(...args);
    };
  }
  const sqlite = writableSqlite({ setSetting: () => 'authority-result' }, 'tick-fanout');
  const pg = new FakePg();
  const backend = new FanoutStorageBackend({
    sqlite,
    pg,
    ledger,
    responseAuthority: 'sqlite',
    startMode: 'parallel',
    awaitSecondary: false,
  });
  let settled = false;
  const resultPromise = backend.run(
    { name: 'setSetting', kind: 'write', equality: 'exact' },
    'theme',
    'dark',
  ).then((value) => {
    settled = true;
    return value;
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, true, 'authority result was blocked by the ledger');
  assert.equal(await resultPromise, 'authority-result');
  releaseLedger();
  await backend.drain();
});

test('fanout ledger-required mode still fails closed before authority execution', async () => {
  let authorityCalls = 0;
  const sqlite = writableSqlite({
    setSetting() {
      authorityCalls += 1;
      return 'authority-result';
    },
  }, 'tick-ledger-required');
  const ledger = new OperationLedger();
  ledger.begin = async () => {
    throw new Error('ledger unavailable');
  };
  const backend = new FanoutStorageBackend({
    sqlite,
    pg: new FakePg(),
    ledger,
    ledgerRequired: true,
    responseAuthority: 'sqlite',
    startMode: 'parallel',
  });

  await assert.rejects(
    backend.run(
      { name: 'setSetting', kind: 'write', equality: 'exact' },
      'theme',
      'dark',
    ),
    /ledger unavailable/,
  );
  assert.equal(authorityCalls, 0);
  await backend.drain();
});
