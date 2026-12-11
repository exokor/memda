'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  DirectShadowTap,
  ShadowBackend,
  opContext,
} = require('@memda/shared/storage');

test('outbox replay reports rejection and schedules the next replay tick', async (t) => {
  // This used to race the wall clock (real 5ms setTimeout
  // ticks against a 250ms real-time deadline) -- under host load the event
  // loop can fall behind the nominal interval and the poll never observes a
  // second claim, failing then passing on rerun. Drive the mock clock
  // instead: each tick fires the pending setTimeout, then we flush
  // microtasks so the async claim/replay/reschedule chain settles before the
  // next tick. Bounded by iteration count, not by wall-clock time -- no
  // sleep, no flakiness from scheduler lag.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let claims = 0;
  const reports = [];
  const parity = {
    async reclaimStaleClaims() { return { reclaimed: 0 }; },
    async claimOutbox() {
      claims += 1;
      throw new Error('claim failed');
    },
    async markOutbox() {},
  };
  const tap = new DirectShadowTap({
    prefix: 'MEMDA',
    ops: ['setKv'],
    env: {
      MEMDA_DB_BACKEND: 'shadow-pg',
      MEMDA_DB_SHADOW_OPS: '*',
      MEMDA_DB_SHADOW_ALLOW_WILDCARD: '1',
      MEMDA_DB_SHADOW_REPLAY: '1',
    },
    pg: {},
    parity,
    outboxReplayIntervalMs: 5,
    reportError: (event, error) => reports.push({ event, error }),
  });
  tap._ensure();
  try {
    tap._scheduleOutboxReplay(true);
    for (let i = 0; i < 40 && claims < 2; i++) {
      t.mock.timers.tick(5);
      // Let the async claimOutbox rejection / _replayOutboxOnce catch /
      // _scheduleOutboxReplay reschedule chain drain its microtasks before
      // advancing the clock again.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }

    assert.ok(claims >= 2, `expected replay to reschedule after rejection, saw ${claims} claim(s)`);
    assert.ok(reports.some((entry) => entry.event === 'outbox-replay' && /claim failed/.test(entry.error.message)));
  } finally {
    tap._closing = true;
    tap._enabled = false;
    if (tap._outboxReplayTimer) clearTimeout(tap._outboxReplayTimer);
  }
});

test('stat and metric flush failures retain their batches and schedule another tick', async () => {
  const reports = [];
  const parity = {
    async recordStats() { throw new Error('stats unavailable'); },
    async recordMetrics() { throw new Error('metrics unavailable'); },
  };
  const tap = new DirectShadowTap({
    prefix: 'MEMDA',
    statFlushMs: 50,
    metricFlushMs: 50,
    reportError: (event, error) => reports.push({ event, error }),
  });
  tap._parity = parity;
  tap._queueStat(opContext('setKv'), 'writes', 1);
  tap._queueMetric(opContext('setKv'), {
    source: 'direct',
    phase: 'secondary_write',
    ms: 1,
  });

  try {
    await Promise.all([tap._flushPendingStats(), tap._flushPendingMetrics()]);

    assert.equal(tap._pendingStats.size, 1);
    assert.equal(tap._pendingMetrics.size, 1);
    assert.ok(tap._statFlushTimer, 'stat retry timer should be scheduled');
    assert.ok(tap._metricFlushTimer, 'metric retry timer should be scheduled');
    assert.ok(reports.some((entry) => entry.event === 'stat-flush' && /stats unavailable/.test(entry.error.message)));
    assert.ok(reports.some((entry) => entry.event === 'metric-flush' && /metrics unavailable/.test(entry.error.message)));
  } finally {
    tap._closing = true;
    if (tap._statFlushTimer) clearTimeout(tap._statFlushTimer);
    if (tap._metricFlushTimer) clearTimeout(tap._metricFlushTimer);
  }
});

test('legacy per-record stat failures retain the batch and schedule another tick', async () => {
  const reports = [];
  const tap = new DirectShadowTap({
    prefix: 'MEMDA',
    statFlushMs: 50,
    reportError: (event, error) => reports.push({ event, error }),
  });
  tap._parity = {
    async record() {
      throw new Error('legacy stats unavailable');
    },
  };
  tap._queueStat(opContext('setKv'), 'writes', 1);

  try {
    await tap._flushPendingStats();

    assert.equal(tap._pendingStats.size, 1);
    assert.ok(tap._statFlushTimer, 'legacy stat retry timer should be scheduled');
    assert.ok(reports.some((entry) => (
      entry.event === 'stat-flush' && /legacy stats unavailable/.test(entry.error.message)
    )));
  } finally {
    tap._closing = true;
    if (tap._statFlushTimer) clearTimeout(tap._statFlushTimer);
  }
});

test('outbox prune failures preserve the recurring prune schedule', async () => {
  const reports = [];
  const tap = new DirectShadowTap({
    prefix: 'MEMDA',
    outboxRetentionMs: 1000,
    outboxPruneIntervalMs: 1000,
    reportError: (event, error) => reports.push({ event, error }),
  });
  tap._parity = {
    async pruneOutbox() { throw new Error('prune unavailable'); },
  };

  try {
    await tap._pruneOutboxOnce();

    assert.ok(tap._outboxPruneTimer, 'prune retry timer should be scheduled');
    assert.ok(reports.some((entry) => entry.event === 'outbox-prune' && /prune unavailable/.test(entry.error.message)));
  } finally {
    tap._closing = true;
    if (tap._outboxPruneTimer) clearTimeout(tap._outboxPruneTimer);
  }
});

test('shadow task failures increment status counters and report without rejecting callers', async () => {
  const reports = [];
  const shadow = new ShadowBackend({
    primary: { run: async () => null },
    secondary: { run: async () => null },
    executorOptions: {
      reportError: (event, error, details) => reports.push({ event, error, details }),
    },
  });

  const result = await shadow._track(
    async () => { throw new Error('secondary write failed'); },
    { label: 'setKv:write' },
  );

  assert.equal(result, undefined);
  assert.equal(shadow.stats.taskFailures, 1);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].event, 'task-failure');
  assert.equal(reports[0].details.label, 'setKv:write');
});

test('shadow outbox bookkeeping failures are counted and reported', async () => {
  const reports = [];
  const shadow = new ShadowBackend({
    primary: { run: async () => null },
    secondary: { run: async () => null },
    parity: {
      async enqueueOutbox() { throw new Error('outbox unavailable'); },
    },
    executorOptions: {
      reportError: (event, error) => reports.push({ event, error }),
    },
  });

  const id = await shadow._outbox(opContext('setKv'), ['key', 'value']);

  assert.equal(id, null);
  assert.equal(shadow.stats.outboxBookkeepingFailures, 1);
  assert.ok(reports.some((entry) => entry.event === 'outbox-bookkeeping'));
});

// Every op a brain-side shadow tap mirrors must have a Postgres handler:
// PgBackend.run throws "not implemented yet" for a missing one, so each tapped
// write becomes a storage error and the mirror silently keeps the old row
// (deleteKv shipped that way with gateway Remove).
test('every op mirrored by the brain.js and embeddings.js shadow taps has a Postgres handler', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { PG_HANDLERS } = require('@memda/shared/storage/pg-backend');
  const tapped = [];
  for (const file of ['brain.js', 'embeddings.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const match = src.match(/createDirectShadowTap\(\{[\s\S]*?ops: \[([\s\S]*?)\]/);
    assert.ok(match, `${file} declares a shadow tap op list`);
    tapped.push(...[...match[1].matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]));
  }
  assert.ok(tapped.includes('deleteKv'));
  assert.deepEqual(tapped.filter((name) => typeof PG_HANDLERS[name] !== 'function'), []);
});

// The reverse direction: an op recorded through the brain.js tap but missing from
// its op list is dropped silently (direct-shadow _ctxFor returns null). updateMemory
// shipped that way while the bundled sync skills moved onto it.
test('every op recorded through the brain.js shadow tap is in its op list', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const brainSrc = fs.readFileSync(path.join(root, 'brain.js'), 'utf8');
  const listed = new Set([...brainSrc.match(/createDirectShadowTap\(\{[\s\S]*?ops: \[([\s\S]*?)\]/)[1]
    .matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]));
  const files = ['brain.js', ...fs.readdirSync(path.join(root, 'brain'))
    .filter((f) => f.endsWith('.js')).map((f) => path.join('brain', f))];
  const missing = [];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const m of src.matchAll(/_kvShadow\.record(?:Write|Read)\(\s*'([A-Za-z0-9_]+)'/g)) {
      if (!listed.has(m[1])) missing.push(`${rel}: ${m[1]}`);
    }
  }
  assert.ok(listed.has('updateMemory'));
  assert.deepEqual(missing, []);
});

test('deleteKv mirrors as one pipeline-safe DELETE of the key', async () => {
  const { collectPipelineStatements } = require('@memda/shared/storage/pg-backend');
  const statements = await collectPipelineStatements([{ name: 'deleteKv', args: ['portkey_gateway:g:key_scope'] }]);
  assert.equal(statements.length, 1);
  assert.match(statements[0].text, /^DELETE FROM memda\.kv_store WHERE key = \$1$/);
  assert.deepEqual(statements[0].values, ['portkey_gateway:g:key_scope']);
});
