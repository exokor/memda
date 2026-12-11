'use strict';
const S = require('../state');
const penv = require('../parts/01-env');
const test = require('node:test');
const assert = require('node:assert');






{ const __split_t = require('@memda/shared/storage'); S.DirectShadowTap = __split_t.DirectShadowTap; S.PgBackend = __split_t.PgBackend; S.ParityLogger = __split_t.ParityLogger; S.ShadowExecutor = __split_t.ShadowExecutor; S.compare = __split_t.compare; S.withDirectShadowSuppressed = __split_t.withDirectShadowSuppressed; S.opContext = __split_t.opContext; }
{ const __split_t = require('../../../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }

S.FakePg = class FakePg {
  constructor(results = {}) {
    this.results = results;
    this.calls = [];
  }

  async run(ctx, ...args) {
    this.calls.push({ op: ctx.name, args });
    const value = this.results[ctx.name];
    return typeof value === 'function' ? value(...args) : value;
  }
};

S.FakeParity = class FakeParity {
  constructor() {
    this.records = [];
    this.logs = [];
    this.metrics = [];
    this.coverage = [];
  }

  async record(ctx, field, count = 1) {
    this.records.push({ op: ctx.name, field, count });
  }

  async log(ctx, detail) {
    this.logs.push({ op: ctx.name, detail });
  }

  async recordMetric(ctx, metric) {
    this.metrics.push({ op: ctx.name, metric });
  }

  async recordCoverage(ctx, detail) {
    this.coverage.push({ op: ctx.name, detail });
  }
};

test('DirectShadowTap stays inert when storage is not shadow-pg', async () => {
  const pg = new S.FakePg({ getSetting: 'pg' });
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['getSetting'],
    env: {},
    pg,
    parity,
  });

  tap.recordRead('getSetting', ['theme', 'light'], 'light');
  await tap.drain({ timeoutMs: 0 });

  assert.deepStrictEqual(pg.calls, []);
  assert.deepStrictEqual(parity.records, []);
  assert.strictEqual(tap.stats.reads, 0);
});

test('DirectShadowTap records and compares reads through the Postgres sidecar', async () => {
  const pg = new S.FakePg({ getSetting: 'dark' });
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['getSetting'],
    env: penv.env(),
    pg,
    parity,
  });

  tap.recordRead('getSetting', ['theme', 'light'], 'dark');
  await tap.drain({ timeoutMs: 0 });

  assert.deepStrictEqual(pg.calls, [{ op: 'getSetting', args: ['theme', 'light'] }]);
  assert.strictEqual(tap.stats.reads, 1);
  assert.strictEqual(tap.stats.compares, 1);
  assert.strictEqual(tap.stats.mismatches, 0);
  assert.deepStrictEqual(parity.records, [
    { op: 'getSetting', field: 'reads', count: 1 },
    { op: 'getSetting', field: 'compares', count: 1 },
  ]);
  assert.deepStrictEqual(parity.metrics.map((m) => m.metric.phase), ['secondary_read', 'compare']);
  assert.ok(parity.metrics.every((m) => m.metric.source === 'direct'));
});

test('DirectShadowTap records primary read timing for sampled comparisons', async () => {
  const pg = new S.FakePg({ getSetting: 'dark' });
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['getSetting'],
    env: penv.env(),
    pg,
    parity,
  });

  tap.recordRead('getSetting', ['theme', 'light'], 'dark', { primaryMs: 12.5 });
  await tap.drain({ timeoutMs: 0 });

  assert.deepStrictEqual(parity.metrics.map((m) => m.metric.phase), ['primary_read', 'secondary_read', 'compare']);
  assert.strictEqual(parity.metrics[0].metric.ms, 12.5);
  assert.strictEqual(parity.metrics[0].metric.source, 'direct');
});

test('DirectShadowTap compare-self uses a serialization control copy', async () => {
  const fixture = {
    id: 'row-1',
    n: 12n,
    at: new Date('2026-01-01T00:00:00.000Z'),
    nested: { text: 'ok' },
  };
  const pg = new S.FakePg({ getSetting: 'unused' });
  const parity = new S.FakeParity();
  let sawDistinctObjects = false;
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['getSetting'],
    env: penv.env({ CTM_DB_SHADOW_COMPARE_SELF: '1' }),
    pg,
    parity,
    compareFn: (equality, primary, secondary, opts) => {
      sawDistinctObjects = primary !== secondary;
      return S.compare(equality, primary, secondary, opts);
    },
  });

  tap.recordRead('getSetting', ['fixture', null], fixture);
  await tap.drain({ timeoutMs: 1000 });

  assert.strictEqual(sawDistinctObjects, true);
  assert.deepStrictEqual(pg.calls, []);
  assert.strictEqual(tap.stats.mismatches, 0);
  assert.deepStrictEqual(parity.logs, []);
});

test('DirectShadowTap retries read mismatches before logging divergence', async () => {
  const values = ['old', 'old', 'old', 'new'];
  const pg = new S.FakePg({ getSetting: () => values.shift() });
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['getSetting'],
    env: penv.env({
      CTM_DB_SHADOW_RECHECK_MS: '1',
      CTM_DB_SHADOW_RECHECK_ATTEMPTS: '3',
    }),
    pg,
    parity,
  });

  tap.recordRead('getSetting', ['theme', 'light'], 'new');
  await tap.drain({ timeoutMs: 1000 });

  assert.strictEqual(pg.calls.length, 4);
  assert.strictEqual(tap.stats.transientMismatches, 1);
  assert.strictEqual(tap.stats.mismatches, 0);
  assert.deepStrictEqual(parity.logs, []);
  const recheckMetric = parity.metrics.find((m) => m.metric.phase === 'secondary_read_recheck');
  assert.ok(recheckMetric);
  assert.strictEqual(recheckMetric.metric.count, 3);
  assert.deepStrictEqual(tap.snapshotStats().recheck, { attempts: 3, delayMs: 1 });
});

test('DirectShadowTap classifies same-key writes after a read snapshot as hot-key mismatches', async () => {
  const pg = {
    async run(ctx) {
      if (ctx.name === 'getCheckpoint') return { loop_name: 'memory', last_run_at: 'old' };
      return undefined;
    },
  };
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['getCheckpoint', 'upsertCheckpoint'],
    env: penv.env({
      CTM_DB_SHADOW_RECHECK_MS: '1',
      CTM_DB_SHADOW_RECHECK_ATTEMPTS: '1',
    }),
    pg,
    parity,
  });

  tap.recordRead('getCheckpoint', ['memory'], { loop_name: 'memory', last_run_at: 'snapshot' });
  tap.recordWrite('upsertCheckpoint', ['memory', { last_run_at: 'new' }]);
  await tap.drain({ timeoutMs: 1000 });

  assert.strictEqual(tap.stats.transientMismatches, 1);
  assert.strictEqual(tap.stats.hotKeyMismatches, 1);
  assert.strictEqual(tap.stats.mismatches, 0);
  assert.deepStrictEqual(parity.logs, []);
});

test('DirectShadowTap batches direct metrics before flushing them', async () => {
  const pg = new S.FakePg({ getSetting: 'dark' });
  const parity = new S.FakeParity();
  parity.metricBatches = [];
  parity.recordMetrics = async (records) => {
    parity.metricBatches.push(records.map((rec) => ({
      op: rec.ctx.name,
      phase: rec.metric.phase,
      count: rec.metric.count,
    })));
  };
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['getSetting'],
    env: penv.env(),
    pg,
    parity,
    metricFlushMs: 5000,
    readCoalesce: false,
  });

  tap.recordRead('getSetting', ['theme', 'light'], 'dark');
  tap.recordRead('getSetting', ['theme', 'light'], 'dark');
  tap.recordRead('getSetting', ['theme', 'light'], 'dark');
  await tap.drain({ timeoutMs: 1000 });

  assert.strictEqual(parity.metricBatches.length, 1);
  const rowsByPhase = Object.fromEntries(parity.metricBatches[0].map((row) => [row.phase, row]));
  assert.strictEqual(rowsByPhase.secondary_read.count, 3);
  assert.strictEqual(rowsByPhase.compare.count, 3);
  assert.deepStrictEqual(parity.metrics, []);
  await tap.drain({ timeoutMs: 1000 });
  assert.strictEqual(parity.metricBatches.length, 2);
  assert.deepStrictEqual(parity.metricBatches[1].map((m) => m.phase), ['metric_write']);
});

test('DirectShadowTap records executor timeouts in direct metric buckets', async () => {
  const pg = {
    calls: [],
    async run(ctx, ...args) {
      this.calls.push({ op: ctx.name, args });
      return new Promise(() => {});
    },
  };
  const parity = new S.FakeParity();
  parity.metricBatches = [];
  parity.recordMetrics = async (records) => {
    parity.metricBatches.push(records.map((rec) => ({
      op: rec.ctx.name,
      source: rec.metric.source,
      phase: rec.metric.phase,
      kind: rec.metric.kind,
      equality: rec.metric.equality,
      count: rec.metric.count,
      errorCount: rec.metric.errorCount,
      totalMs: rec.metric.totalMs,
    })));
  };
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['getSetting'],
    env: penv.env({ CTM_DB_SHADOW_TIMEOUT_MS: '1' }),
    pg,
    parity,
    metricFlushMs: 5000,
    logger: { warn() {} },
  });

  tap.recordRead('getSetting', ['theme', 'light'], 'dark');
  await tap.drain({ timeoutMs: 100 });

  const rows = parity.metricBatches.flat();
  const timeout = rows.find((row) => row.phase === 'executor_timeout');
  assert.ok(timeout, `expected executor_timeout metric, saw ${JSON.stringify(rows)}`);
  assert.strictEqual(timeout.op, 'getSetting');
  assert.strictEqual(timeout.source, 'direct');
  assert.strictEqual(timeout.kind, 'read');
  assert.strictEqual(timeout.equality, 'exact');
  assert.strictEqual(timeout.count, 1);
  assert.strictEqual(timeout.errorCount, 1);
  assert.ok(timeout.totalMs >= 0);
});

test('DirectShadowTap records executor queue drops in direct metric buckets', async () => {
  const pg = {
    calls: [],
    async run(ctx, ...args) {
      this.calls.push({ op: ctx.name, args });
      return new Promise(() => {});
    },
  };
  const parity = new S.FakeParity();
  parity.metricBatches = [];
  parity.recordMetrics = async (records) => {
    parity.metricBatches.push(records.map((rec) => ({
      op: rec.ctx.name,
      source: rec.metric.source,
      phase: rec.metric.phase,
      count: rec.metric.count,
      errorCount: rec.metric.errorCount,
      maxPending: rec.metric.maxPending,
    })));
  };
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['getSetting'],
    env: penv.env({
      CTM_DB_SHADOW_READ_MAX_PENDING: '1',
      CTM_DB_SHADOW_READ_DROP_DEPTH: '1',
      CTM_DB_SHADOW_TIMEOUT_MS: '0',
    }),
    pg,
    parity,
    metricFlushMs: 5000,
    logger: { warn() {} },
  });

  tap.recordRead('getSetting', ['theme', 'light'], 'dark');
  tap.recordRead('getSetting', ['model', 'sonnet'], 'sonnet');
  await tap.drain({ timeoutMs: 20 });

  const rows = parity.metricBatches.flat();
  const drop = rows.find((row) => row.phase === 'executor_drop');
  assert.ok(drop, `expected executor_drop metric, saw ${JSON.stringify(rows)}`);
  assert.strictEqual(drop.op, 'getSetting');
  assert.strictEqual(drop.source, 'direct');
  assert.strictEqual(drop.count, 1);
  assert.strictEqual(drop.errorCount, 1);
  assert.ok(drop.maxPending >= 1);
});

test('DirectShadowTap mirrors writes without blocking the caller', async () => {
  const pg = new S.FakePg({ setSetting: undefined });
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['setSetting'],
    env: penv.env(),
    pg,
    parity,
  });

  tap.recordWrite('setSetting', ['theme', 'dark']);
  await tap.drain({ timeoutMs: 0 });

  assert.deepStrictEqual(pg.calls, [{ op: 'setSetting', args: ['theme', 'dark'] }]);
  assert.strictEqual(tap.stats.writes, 1);
  assert.deepStrictEqual(parity.records, [{ op: 'setSetting', field: 'writes', count: 1 }]);
  assert.deepStrictEqual(parity.metrics.map((m) => m.metric.phase), ['pg_handler', 'secondary_write']);
});

test('DirectShadowTap records primary write timing beside mirrored writes', async () => {
  const pg = new S.FakePg({ setSetting: undefined });
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['setSetting'],
    env: penv.env(),
    pg,
    parity,
  });

  tap.recordWrite('setSetting', ['theme', 'dark'], { primaryMs: 7 });
  await tap.drain({ timeoutMs: 0 });

  assert.deepStrictEqual(parity.metrics.map((m) => m.metric.phase), ['pg_handler', 'primary_write', 'secondary_write']);
  assert.strictEqual(parity.metrics[1].metric.ms, 7);
});

test('DirectShadowTap keeps enqueue-first outbox for durable forwarded-id ops', async () => {
  const pg = new S.FakePg({ createFolder: undefined });
  class OutboxParity extends S.FakeParity {
    constructor() {
      super();
      this.nextId = 1;
      this.enqueued = [];
      this.deleted = [];
      this.marked = [];
    }

    async enqueueOutbox(ctx, args, opts) {
      const id = this.nextId++;
      this.enqueued.push({ id, op: ctx.name, args, opts });
      return id;
    }

    async deleteOutbox(id) {
      this.deleted.push(id);
      return { id, status: 'done', deleted: true };
    }

    async markOutbox(id, status) {
      this.marked.push({ id, status });
    }
  }
  const parity = new OutboxParity();
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['createFolder'],
    env: penv.env(),
    pg,
    parity,
  });

  tap.recordWrite('createFolder', [{ name: 'Work' }, 7]);
  await tap.drain({ timeoutMs: 0 });

  assert.deepStrictEqual(pg.calls, [{ op: 'createFolder', args: [{ name: 'Work' }, 7] }]);
  assert.deepStrictEqual(parity.enqueued.map((row) => row.op), ['createFolder']);
  assert.deepStrictEqual(parity.deleted, [1]);
  assert.deepStrictEqual(parity.marked, []);
  assert.deepStrictEqual(parity.metrics.map((m) => m.metric.phase), [
    'outbox_enqueue',
    'pg_handler',
    'outbox_mark',
    'secondary_write',
  ]);
});

test('DirectShadowTap repairs base-behind session row appends with a full replace', async () => {
  const baseBehind = Object.assign(new Error('base behind'), {
    name: 'ShadowBaseBehindError',
    code: 'SHADOW_BASE_BEHIND',
    sessionId: 'sid-1',
    have: 1,
    want: 2,
    reason: 'base-behind',
  });
  const pg = {
    calls: [],
    async run(ctx, ...args) {
      this.calls.push({ op: ctx.name, args });
      if (ctx.name === 'appendSessionMessageRows') throw baseBehind;
      return Array.isArray(args[1]) ? args[1].length : undefined;
    },
  };
  class OutboxParity extends S.FakeParity {
    constructor() {
      super();
      this.nextId = 1;
      this.enqueued = [];
      this.deleted = [];
      this.marked = [];
    }

    async enqueueOutbox(ctx, args, opts) {
      const id = this.nextId++;
      this.enqueued.push({ id, op: ctx.name, args, opts });
      return id;
    }

    async deleteOutbox(id) {
      this.deleted.push(id);
      return { id, status: 'done', deleted: true };
    }

    async markOutbox(id, status, detail) {
      this.marked.push({ id, status, detail });
    }
  }
  const parity = new OutboxParity();
  const fullRows = [
    { role: 'user', text: 'old', timestamp: 't0' },
    { role: 'assistant', text: 'new', timestamp: 't1' },
  ];
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['appendSessionMessageRows', 'replaceSessionMessageRows'],
    env: penv.env({ CTM_DB_SHADOW_DURABLE_OPS: 'appendSessionMessageRows' }),
    pg,
    parity,
    repairProvider: {
      getSessionMessageRows(sessionId) {
        assert.strictEqual(sessionId, 'sid-1');
        return fullRows;
      },
    },
  });

  tap.recordWrite('appendSessionMessageRows', ['sid-1', [{ role: 'assistant', text: 'new' }], 2]);
  await tap.drain({ timeoutMs: 1000 });

  assert.deepStrictEqual(pg.calls.map((c) => c.op), ['appendSessionMessageRows', 'replaceSessionMessageRows']);
  assert.deepStrictEqual(pg.calls[1].args, ['sid-1', fullRows]);
  assert.deepStrictEqual(parity.enqueued.map((row) => row.op), ['appendSessionMessageRows']);
  assert.deepStrictEqual(parity.deleted, [1]);
  assert.deepStrictEqual(parity.marked, []);
  assert.strictEqual(tap.stats.writeErrors, 0);
  assert.strictEqual(tap.stats.sessionRowRepairs, 1);
});

test('DirectShadowTap keeps cooldown-skipped session row appends retryable', async () => {
  const baseBehind = Object.assign(new Error('base behind'), {
    name: 'ShadowBaseBehindError',
    code: 'SHADOW_BASE_BEHIND',
    sessionId: 'sid-hot',
    have: 1,
    want: 2,
    reason: 'base-behind',
  });
  const pg = {
    calls: [],
    async run(ctx, ...args) {
      this.calls.push({ op: ctx.name, args });
      if (ctx.name === 'appendSessionMessageRows') throw baseBehind;
      return Array.isArray(args[1]) ? args[1].length : undefined;
    },
  };
  class OutboxParity extends S.FakeParity {
    constructor() {
      super();
      this.nextId = 1;
      this.enqueued = [];
      this.deleted = [];
      this.marked = [];
    }

    async enqueueOutbox(ctx, args, opts) {
      const id = this.nextId++;
      this.enqueued.push({ id, op: ctx.name, args, opts });
      return id;
    }

    async deleteOutbox(id) {
      this.deleted.push(id);
      return { id, status: 'done', deleted: true };
    }

    async markOutbox(id, status, detail) {
      this.marked.push({ id, status, detail });
    }
  }
  const parity = new OutboxParity();
  let reads = 0;
  const fullRows = [{ role: 'user', text: 'full', timestamp: 't0' }];
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['appendSessionMessageRows', 'replaceSessionMessageRows'],
    env: penv.env({
      CTM_DB_SHADOW_DURABLE_OPS: 'appendSessionMessageRows',
      CTM_DB_SHADOW_SESSION_REPAIR_COOLDOWN_MS: '60000',
    }),
    pg,
    parity,
    repairProvider: {
      getSessionMessageRows(sessionId) {
        assert.strictEqual(sessionId, 'sid-hot');
        reads += 1;
        return fullRows;
      },
    },
  });

  tap.recordWrite('appendSessionMessageRows', ['sid-hot', [{ role: 'assistant', text: 'one' }], 2]);
  await tap.drain({ timeoutMs: 1000 });
  tap.recordWrite('appendSessionMessageRows', ['sid-hot', [{ role: 'assistant', text: 'two' }], 2]);
  await tap.drain({ timeoutMs: 1000 });

  assert.deepStrictEqual(pg.calls.map((c) => c.op), ['appendSessionMessageRows', 'replaceSessionMessageRows', 'appendSessionMessageRows']);
  assert.strictEqual(reads, 1);
  assert.deepStrictEqual(parity.enqueued.map((row) => row.op), ['appendSessionMessageRows', 'appendSessionMessageRows']);
  assert.deepStrictEqual(parity.deleted, [1]);
  assert.strictEqual(parity.marked.length, 1);
  assert.strictEqual(parity.marked[0].id, 2);
  assert.strictEqual(parity.marked[0].status, 'error');
  assert.strictEqual(tap.stats.sessionRowRepairs, 1);
  assert.strictEqual(tap.stats.writeErrors, 1);
});

test('DirectShadowTap repairs dead append outbox rows with a full replace', async () => {
  const pg = {
    calls: [],
    async run(ctx, ...args) {
      this.calls.push({ op: ctx.name, args });
      return Array.isArray(args[1]) ? args[1].length : undefined;
    },
  };
  const parity = new S.ParityLogger();
  const fullRows = [{ role: 'user', text: 'full', timestamp: 't0' }];
  const id = parity.enqueueOutbox(
    S.opContext('appendSessionMessageRows'),
    ['sid-dead', [{ role: 'assistant', text: 'lost' }], 4],
    { source: 'direct' },
  );
  parity.markOutbox(id, 'dead', { error: 'Query read timeout' });
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['appendSessionMessageRows', 'replaceSessionMessageRows'],
    env: penv.env({ CTM_DB_SHADOW_OUTBOX_REPLAY_INTERVAL_MS: '0' }),
    pg,
    parity,
    repairProvider: {
      getSessionMessageRows(sessionId) {
        assert.strictEqual(sessionId, 'sid-dead');
        return fullRows;
      },
    },
  });
  tap._ensure();

  const report = await tap._replayOutboxOnce();
  await tap.drain({ timeoutMs: 1000 });

  assert.deepStrictEqual(report, { scanned: 0, replayed: 0, done: 1, error: 0, dead: 0, skipped: 0 });
  assert.deepStrictEqual(pg.calls, [{ op: 'replaceSessionMessageRows', args: ['sid-dead', fullRows] }]);
  assert.strictEqual(parity.pendingOutbox({ status: 'done', due: false })[0].id, id);
  assert.strictEqual(tap.stats.sessionRowRepairs, 1);
});

test('DirectShadowTap skips idle repair when the SQLite count snapshot is unavailable', async () => {
  const pg = {
    pool: {
      async query() {
        throw new Error('PG must not be queried without a complete SQLite count snapshot');
      },
    },
  };
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['appendSessionMessageRows', 'replaceSessionMessageRows'],
    env: penv.env(),
    pg,
    parity: new S.ParityLogger(),
    repairProvider: { getSessionMessageRowCounts() { return null; } },
  });
  tap._ensure();

  assert.deepStrictEqual(await tap._idleSessionRowRepairSweep(), { scanned: 0, repaired: 0 });
});

test('DirectShadowTap accepts primaryStart timing from call sites', async () => {
  const pg = new S.FakePg({ setSetting: undefined });
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['setSetting'],
    env: penv.env(),
    pg,
    parity,
  });

  const primaryStart = process.hrtime.bigint();
  tap.recordWrite('setSetting', ['theme', 'dark'], { primaryStart });
  await tap.drain({ timeoutMs: 0 });

  assert.deepStrictEqual(parity.metrics.map((m) => m.metric.phase), ['pg_handler', 'primary_write', 'secondary_write']);
  assert.ok(parity.metrics[1].metric.ms >= 0);
});

test('DirectShadowTap coalesces coverage and stat records for hot direct reads', async () => {
  const pg = new S.FakePg({ getSetting: 'dark' });
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['getSetting'],
    env: penv.env({ CTM_DB_SHADOW_SAMPLE: '0' }),
    pg,
    parity,
    statFlushMs: 5000,
  });

  tap.recordRead('getSetting', ['theme', 'light'], 'dark');
  tap.recordRead('getSetting', ['theme', 'light'], 'dark');
  tap.recordRead('getSetting', ['theme', 'light'], 'dark');
  await tap.drain({ timeoutMs: 0 });

  assert.deepStrictEqual(pg.calls, []);
  assert.strictEqual(tap.stats.reads, 3);
  assert.deepStrictEqual(parity.coverage.map((c) => c.op), ['getSetting']);
  assert.deepStrictEqual(parity.records, [{ op: 'getSetting', field: 'reads', count: 3 }]);
  assert.deepStrictEqual(parity.metrics, []);
});

test('DirectShadowTap can coalesce latest-write-wins operations by identity key', async () => {
  const pg = new S.FakePg({ setKv: undefined });
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'MEMDA',
    ops: ['setKv'],
    env: {
      MEMDA_DB_BACKEND: 'shadow-pg',
      MEMDA_DB_SHADOW_OPS: '*',
      MEMDA_DB_SHADOW_ALLOW_WILDCARD: '1',
      MEMDA_DB_SHADOW_SAMPLE: '1',
    },
    pg,
    parity,
    coalesceWrites: ['setKv'],
    writeCoalesceMs: 5000,
    statFlushMs: 5000,
  });

  tap.recordWrite('setKv', ['hot:key', 'v1']);
  tap.recordWrite('setKv', ['hot:key', 'v2']);
  await tap.drain({ timeoutMs: 0 });

  assert.deepStrictEqual(pg.calls, [{ op: 'setKv', args: ['hot:key', 'v2'] }]);
  assert.strictEqual(tap.stats.writes, 2);
  assert.strictEqual(tap.stats.coalescedWrites, 1);
  assert.deepStrictEqual(parity.records, [{ op: 'setKv', field: 'writes', count: 2 }]);
  assert.deepStrictEqual(parity.metrics.map((m) => m.metric.phase), ['pg_handler', 'secondary_write']);
});

test('DirectShadowTap keeps primary timing aligned with coalesced writes', async () => {
  const pg = new S.FakePg({ setKv: undefined });
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'MEMDA',
    ops: ['setKv'],
    env: {
      MEMDA_DB_BACKEND: 'shadow-pg',
      MEMDA_DB_SHADOW_OPS: '*',
      MEMDA_DB_SHADOW_ALLOW_WILDCARD: '1',
      MEMDA_DB_SHADOW_SAMPLE: '1',
    },
    pg,
    parity,
    coalesceWrites: ['setKv'],
    writeCoalesceMs: 5000,
    statFlushMs: 5000,
  });

  tap.recordWrite('setKv', ['hot:key', 'v1'], { primaryMs: 2 });
  tap.recordWrite('setKv', ['hot:key', 'v2'], { primaryMs: 9 });
  await tap.drain({ timeoutMs: 0 });

  assert.deepStrictEqual(pg.calls, [{ op: 'setKv', args: ['hot:key', 'v2'] }]);
  assert.deepStrictEqual(parity.metrics.map((m) => m.metric.phase), ['pg_handler', 'primary_write', 'secondary_write']);
  assert.strictEqual(parity.metrics[1].metric.ms, 9);
});

test('PgBackend appendSessionMessageRows supports transcript first-ingest with source rows', async () => {
  const inserts = [];
  const pool = {
    async query(sql, params) {
      const text = String(sql);
      if (/ORDER BY message_index DESC/.test(text) && /message_index = 0/.test(text)) {
        return { rows: [{ maxidx: null, has_zero: false }] };
      }
      if (/message_uuid = ANY/.test(text)) return { rows: [] };
      if (/INSERT INTO ctm\.session_message_rows/.test(text)) {
        inserts.push(params);
        return { rowCount: 1, rows: [] };
      }
      if (/DELETE FROM ctm\.session_message_row_cursors/.test(text)) return { rowCount: 0, rows: [] };
      throw new Error(`unexpected SQL: ${text}`);
    },
  };
  const backend = new S.PgBackend({ pool });

  const result = await backend.run(
    S.opContext('appendSessionMessageRows'),
    'ctm-first',
    [{ role: 'user', text: 'hello', timestamp: '2026-07-04T00:00:00Z' }],
    0,
    [{
      sourceId: 'agent-first',
      sourcePath: '/tmp/session.jsonl',
      sourceProvider: 'claude',
      sourceSeq: 7,
      byteStart: 11,
      byteEnd: 22,
      eventHash: 'hash-first',
      messageUuid: 'uuid-first',
      parentUuid: 'parent-first',
      parserVersion: 1,
    }],
  );

  assert.strictEqual(result, 1);
  assert.strictEqual(inserts.length, 1);
  assert.deepStrictEqual(inserts[0].map((col) => col[0]).slice(0, 14), [
    'ctm-first',
    0,
    'user',
    'hello',
    '2026-07-04T00:00:00Z',
    null,
    'agent-first',
    '/tmp/session.jsonl',
    'claude',
    7,
    11,
    22,
    'hash-first',
    'uuid-first',
  ]);
  assert.strictEqual(inserts[0][14][0], 'parent-first');
  assert.strictEqual(inserts[0][15][0], 1);
});

test('PgBackend batches appendSessionMessageRows inserts into one multi-row statement', async () => {
  const inserts = [];
  const pool = {
    async query(sql, params) {
      const text = String(sql);
      if (/ORDER BY message_index DESC/.test(text) && /message_index = 0/.test(text)) {
        return { rows: [{ maxidx: null, has_zero: false }] };
      }
      if (/message_uuid = ANY/.test(text)) return { rows: [] };
      if (/INSERT INTO ctm\.session_message_rows/.test(text)) {
        inserts.push({ sql: text, params });
        return { rowCount: params[0].length, rows: [] };
      }
      if (/DELETE FROM ctm\.session_message_row_cursors/.test(text)) return { rowCount: 0, rows: [] };
      throw new Error(`unexpected SQL: ${text}`);
    },
  };
  const backend = new S.PgBackend({ pool });

  const result = await backend.run(
    S.opContext('appendSessionMessageRows'),
    'ctm-batch',
    [
      { role: 'user', text: 'one' },
      { role: 'assistant', text: 'two' },
      { role: 'user', text: 'three' },
    ],
    0,
  );

  assert.strictEqual(result, 3);
  assert.strictEqual(inserts.length, 1);
  assert.strictEqual(inserts[0].params.length, 22);
  assert.deepStrictEqual(inserts[0].params[0], ['ctm-batch', 'ctm-batch', 'ctm-batch']);
  assert.deepStrictEqual(inserts[0].params[1], [0, 1, 2]);
  assert.match(inserts[0].sql, /SELECT \* FROM unnest\(/);
  assert.doesNotMatch(inserts[0].sql, /VALUES \(\$1, \$2, \$3/);
});

test('PgBackend wraps batched session row inserts in a transaction when using a pool', async () => {
  const clientCalls = [];
  let released = false;
  const client = {
    async query(sql, params) {
      clientCalls.push({ sql: String(sql), params });
      if (/INSERT INTO ctm\.session_message_rows/.test(String(sql))) {
        return { rowCount: params[0].length, rows: [] };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {
      released = true;
    },
  };
  const pool = {
    async query(sql) {
      const text = String(sql);
      if (/ORDER BY message_index DESC/.test(text) && /message_index = 0/.test(text)) {
        return { rows: [{ maxidx: null, has_zero: false }] };
      }
      throw new Error(`unexpected pool SQL: ${text}`);
    },
    async connect() {
      return client;
    },
  };
  const backend = new S.PgBackend({ pool });

  const result = await backend.run(
    S.opContext('appendSessionMessageRows'),
    'ctm-tx',
    [{ role: 'user', text: 'one' }, { role: 'assistant', text: 'two' }],
    0,
  );

  assert.strictEqual(result, 2);
  assert.deepStrictEqual(clientCalls.map((call) => call.sql), [
    'BEGIN',
    "SELECT set_config('statement_timeout', $1, true)",
    clientCalls[2].sql,
    clientCalls[3].sql,
    clientCalls[4].sql,
    clientCalls[5].sql,
    'COMMIT',
  ]);
  assert.deepStrictEqual(clientCalls[1].params, ['60000ms']);
  assert.match(clientCalls[2].sql, /ORDER BY message_index DESC\s+LIMIT 1/);
  assert.match(clientCalls[3].sql, /message_uuid = ANY/);
  assert.match(clientCalls[4].sql, /INSERT INTO ctm\.session_message_rows/);
  assert.match(clientCalls[5].sql, /DELETE FROM ctm\.session_message_row_cursors/);
  assert.strictEqual(released, true);
});

test('DirectShadowTap honors the shadow op allowlist', async () => {
  const pg = new S.FakePg({ getSetting: 'dark', setSetting: undefined });
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['getSetting', 'setSetting'],
    env: penv.env({ CTM_DB_SHADOW_OPS: 'getSetting' }),
    pg,
    parity,
  });

  tap.recordRead('getSetting', ['theme', 'light'], 'dark');
  tap.recordWrite('setSetting', ['theme', 'dark']);
  await tap.drain({ timeoutMs: 0 });

  assert.deepStrictEqual(pg.calls, [{ op: 'getSetting', args: ['theme', 'light'] }]);
  assert.strictEqual(tap.stats.reads, 1);
  assert.strictEqual(tap.stats.writes, 0);
});

test('DirectShadowTap logs read divergences without raw arguments', async () => {
  const pg = new S.FakePg({ getSetting: 'pg-value' });
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['getSetting'],
    env: penv.env(),
    pg,
    parity,
  });

  tap.recordRead('getSetting', ['secret-key', 'fallback-secret'], 'sqlite-value');
  await tap.drain({ timeoutMs: 0 });

  assert.strictEqual(tap.stats.mismatches, 1);
  assert.strictEqual(parity.logs.length, 1);
  assert.strictEqual(parity.logs[0].detail.kind, 'read-divergence');
  assert.match(parity.logs[0].detail.argsHash, /^[a-f0-9]{16}$/);
  assert.doesNotMatch(JSON.stringify(parity.logs), /secret-key|fallback-secret|sqlite-value|pg-value/);
});

test('DirectShadowTap suppression prevents double counting from SqliteBackend passthroughs', async () => {
  const pg = new S.FakePg({ getSetting: 'dark' });
  const parity = new S.FakeParity();
  const tap = new S.DirectShadowTap({
    prefix: 'CTM',
    ops: ['getSetting'],
    env: penv.env(),
    pg,
    parity,
  });

  S.withDirectShadowSuppressed(() => {
    tap.recordRead('getSetting', ['theme', 'light'], 'dark');
  });
  await tap.drain({ timeoutMs: 0 });

  assert.deepStrictEqual(pg.calls, []);
  assert.strictEqual(tap.stats.reads, 0);
});