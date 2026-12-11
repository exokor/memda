'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  createMemdaHistoryMigrationSupervisor,
} = require('../lib/memda-history-migration-supervisor');
const {
  MIGRATION_DISPOSITIONS,
} = require('../lib/memda-history-migration-result');

function fakeClock() {
  let now = 1000;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, delay) {
      const id = ++nextId;
      timers.set(id, { fn, at: now + delay });
      return { id, unref() {} };
    },
    clearTimeout(timer) { timers.delete(timer?.id); },
    async advance(ms) {
      now += ms;
      const ready = [...timers.entries()].filter(([, timer]) => timer.at <= now);
      for (const [id, timer] of ready) {
        timers.delete(id);
        await timer.fn();
      }
    },
    pending: () => timers.size,
    delays: () => [...timers.values()].map((timer) => timer.at - now),
  };
}

test('supervisor prioritizes opened session, coalesces events, pauses, retries, and closes cleanly', async () => {
  const clock = fakeClock();
  const calls = [];
  let paused = true;
  let failOnce = true;
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [
      { sessionId: 'old', sourceId: 'memda:old', filePath: '/old', priority: 20 },
      { sessionId: 'recent', sourceId: 'memda:recent', filePath: '/recent', priority: 10 },
    ],
    runSession: async (job) => {
      calls.push(job.sessionId);
      if (job.sessionId === 'opened' && failOnce) {
        failOnce = false;
        const error = new Error('busy');
        error.code = 'database_busy';
        throw error;
      }
      return { state: 'active', hasMore: false };
    },
    isPaused: () => paused ? { paused: true, reason: 'restore' } : { paused: false },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    random: () => 0,
    baseDelayMs: 100,
    autoSchedule: false,
  });
  await supervisor.start();
  assert.equal(supervisor.raisePriority('unknown', 0), false);
  supervisor.prioritize({
    sessionId: 'opened', sourceId: 'memda:opened', filePath: '/opened', priority: 0,
  });
  supervisor.prioritize({
    sessionId: 'opened', sourceId: 'memda:opened', filePath: '/opened', priority: 0,
  });
  assert.equal((await supervisor.runNow()).reason, 'restore');
  assert.deepEqual(calls, []);

  paused = false;
  const failed = await supervisor.runNow();
  assert.equal(failed.action, 'retry_scheduled');
  assert.deepEqual(calls, ['opened']);
  assert.equal(supervisor.status().queued, 3);
  await clock.advance(99);
  assert.deepEqual(calls, ['opened']);
  await clock.advance(1);
  assert.deepEqual(calls, ['opened', 'opened']);
  assert.equal(supervisor.raisePriority('recent', 0), true);
  await supervisor.runNow();
  await supervisor.runNow();
  assert.deepEqual(calls, ['opened', 'opened', 'recent', 'old']);

  supervisor.close();
  assert.equal(supervisor.status().closed, true);
  assert.equal(clock.pending(), 0);
  assert.equal(supervisor.prioritize({ sessionId: 'late' }), false);
});

test('permanent source failures quiesce without an unbounded retry loop', async () => {
  const clock = fakeClock();
  let calls = 0;
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{ sessionId: 'missing', sourceId: 'memda:missing', filePath: '/missing' }],
    runSession: async () => {
      calls += 1;
      const error = new Error('gone');
      error.code = 'source_missing';
      throw error;
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    autoSchedule: false,
  });
  await supervisor.start();
  const result = await supervisor.runNow();
  assert.equal(result.action, 'failed_permanent');
  assert.equal(calls, 1);
  assert.equal(supervisor.status().queued, 0);
  await clock.advance(60_000);
  assert.equal(calls, 1);
  supervisor.close();
});

test('a superseded-source result waits for a source change and does not retry on a 2s timer', async () => {
  const { supersededResult } = require('../lib/memda-import-source-authority');
  const clock = fakeClock();
  let calls = 0;
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{ sessionId: 'superseded', sourceId: 'memda:superseded', filePath: '/superseded', observedSize: 10 }],
    runSession: async () => { calls += 1; return supersededResult(); },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    autoSchedule: false,
  });
  await supervisor.start();
  const result = await supervisor.runNow();
  assert.equal(result.action, 'wait_for_source_change');
  assert.notEqual(result.result.errorCode, 'migration_result_contract_violation');
  assert.equal(supervisor.status().queued, 0);
  assert.equal(calls, 1);
  await clock.advance(60_000);
  assert.equal(calls, 1, 'no timer retry while the source observation is unchanged');
  supervisor.close();
});

test('empty startup inventory rescans and discovers a later session', async () => {
  const clock = fakeClock();
  let jobs = [];
  const calls = [];
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => jobs,
    runSession: async (job) => {
      calls.push(job.sessionId);
      return { state: 'active', hasMore: false };
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    inventoryIntervalMs: 1_000,
  });

  assert.deepEqual(await supervisor.start(), { started: true, queued: 0 });
  assert.equal(clock.pending(), 1, 'an empty first inventory must retain a bounded rescan timer');
  jobs = [{
    sessionId: 'later', sourceId: 'memda:later', filePath: '/later', modifiedAt: 2,
  }];
  await clock.advance(999);
  assert.deepEqual(calls, []);
  await clock.advance(1);
  await clock.advance(0);
  assert.deepEqual(calls, ['later']);
  supervisor.close();
  assert.equal(clock.pending(), 0);
});

test('periodic inventory retries a permanent failure only after its source observation changes', async () => {
  const clock = fakeClock();
  let modifiedAt = 1;
  let calls = 0;
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{
      sessionId: 'source', sourceId: 'memda:source', filePath: '/source', modifiedAt,
    }],
    runSession: async () => {
      calls += 1;
      const error = new Error('gone');
      error.code = 'source_missing';
      throw error;
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    inventoryIntervalMs: 1_000,
  });

  await supervisor.start();
  await clock.advance(0);
  assert.equal(calls, 1);
  await clock.advance(1_000);
  await clock.advance(0);
  assert.equal(calls, 1, 'unchanged permanent failures must not be re-enqueued');
  modifiedAt = 2;
  await clock.advance(1_000);
  await clock.advance(0);
  assert.equal(calls, 2, 'a new source observation makes the session eligible again');
  supervisor.close();
});

test('wait-for-source-change results quiesce until inventory observes source growth', async () => {
  const clock = fakeClock();
  let observedSize = 100;
  let calls = 0;
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{
      sessionId: 'stuck', sourceId: 'memda:stuck', filePath: '/stuck',
      modifiedAt: 10, observedSize,
    }],
    runSession: async () => {
      calls += 1;
      return {
        state: 'failed',
        action: 'wait_for_source_change',
        disposition: 'wait_for_source_change',
        errorCode: 'checkpoint_too_large_stuck',
        hasMore: true,
      };
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    autoSchedule: false,
  });

  await supervisor.start();
  const blocked = await supervisor.runNow();
  assert.equal(blocked.action, 'wait_for_source_change');
  assert.equal(calls, 1);
  assert.equal(supervisor.status().queued, 0);
  assert.equal(supervisor.status().blocked, 1);

  assert.deepEqual(await supervisor.refreshInventory(), {
    action: 'inventoried', discovered: 0, queued: 0,
  });
  await supervisor.runNow();
  assert.equal(calls, 1, 'an unchanged inventory observation must not re-run a stuck session');

  observedSize = 101;
  assert.deepEqual(await supervisor.refreshInventory(), {
    action: 'inventoried', discovered: 1, queued: 1,
  });
  await supervisor.runNow();
  assert.equal(calls, 2, 'source growth must re-arm the blocked migration');
  supervisor.close();
});

// Split of the old single "contract-violation debt
// must respect bounded backoff" case — that case only ever covered a violation NOT at byte
// parity with the source (existing behavior below, still requeued on a bounded timer). A
// violation that IS caught up (byteOffset===sourceSize) must resolve to wait_for_source_change
// and quiesce with NO timer requeue, exactly like a well-formed wait_for_source_change result —
// re-running only on a simulated source-change signal.
test('a contract violation at byte-parity with the source quiesces without a timer requeue', async () => {
  const clock = fakeClock();
  let observedSize = 100;
  let calls = 0;
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{
      sessionId: 'caught-up', sourceId: 'memda:caught-up', filePath: '/caught-up',
      modifiedAt: 10, observedSize,
    }],
    runSession: async () => {
      calls += 1;
      // Live incident shape: the producer didn't set an explicit disposition and used an
      // action this contract doesn't recognize, but byteOffset===sourceSize proves the source
      // is fully consumed — this must not become an unbounded hot-poll retry loop.
      return {
        action: 'unrecognized_producer_action',
        hasMore: true,
        byteOffset: observedSize,
        sourceSize: observedSize,
      };
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    baseDelayMs: 250,
    autoSchedule: false,
  });

  await supervisor.start();
  const first = await supervisor.runNow();
  assert.equal(first.action, MIGRATION_DISPOSITIONS.waitForSourceChange);
  assert.equal(first.result.errorCode, 'migration_result_contract_violation');
  assert.equal(supervisor.status().queued, 0);
  assert.equal(supervisor.status().blocked, 1);
  assert.equal(calls, 1);

  assert.deepEqual(await supervisor.refreshInventory(), {
    action: 'inventoried', discovered: 0, queued: 0,
  });
  await supervisor.runNow();
  assert.equal(calls, 1, 'a caught-up contract violation must not spin on a bounded timer');

  observedSize = 101;
  assert.deepEqual(await supervisor.refreshInventory(), {
    action: 'inventoried', discovered: 1, queued: 1,
  });
  await supervisor.runNow();
  assert.equal(calls, 2, 'source growth re-arms the blocked migration');
  supervisor.close();
});

// The caught-up shape seen repeatedly on a live session must
// complete cleanly through the supervisor, not just at the disposition-resolver unit level.
test('the live caught-up shape (append, hasMore:false, byte-parity) completes cleanly', async () => {
  const clock = fakeClock();
  let calls = 0;
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{
      sessionId: 'incident', sourceId: 'memda:incident', filePath: '/incident', modifiedAt: 1,
    }],
    runSession: async () => {
      calls += 1;
      return {
        action: 'append', hasMore: false, byteOffset: 64000000, sourceSize: 64000000, retryAtMs: null,
      };
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    autoSchedule: false,
  });

  await supervisor.start();
  const result = await supervisor.runNow();
  assert.equal(result.action, 'completed');
  assert.equal(result.result?.errorCode || '', '');
  assert.equal(calls, 1);
  supervisor.close();
});

test('completed unchanged inventory is suppressed until integrity expiry', async () => {
  const clock = fakeClock();
  let calls = 0;
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{ sessionId: 'complete-cache', sourceId: 'memda:complete-cache', filePath: '/complete', modifiedAt: 1, observedSize: 100, observedMtimeMs: 10 }],
    runSession: async () => { calls += 1; return { disposition: 'complete', hasMore: false }; },
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    autoSchedule: false, completedObservationExpiryMs: 1000,
  });
  await supervisor.start();
  await supervisor.runNow();
  assert.equal(calls, 1);
  assert.equal((await supervisor.refreshInventory()).discovered, 0);
  clock.advance(1001);
  assert.equal((await supervisor.refreshInventory()).discovered, 1);
  supervisor.close();
});

test('repair priority re-arms a completed source and coalesces onto its newest observation', async () => {
  const clock = fakeClock();
  let observedSize = 10;
  const calls = [];
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{
      sessionId: 'repair', sourceId: 'memda:repair', agentSessionId: 'agent-repair',
      filePath: '/repair.jsonl', projectPath: '/project', modifiedAt: 1,
      observedSize, observedMtimeMs: observedSize,
    }],
    runSession: async (job) => {
      calls.push({ filePath: job.filePath, observedSize: job.observedSize });
      return { disposition: 'complete', hasMore: false };
    },
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    autoSchedule: false, completedObservationExpiryMs: 60_000,
  });

  await supervisor.start();
  await supervisor.runNow();
  assert.equal((await supervisor.refreshInventory()).discovered, 0, 'passive unchanged inventory stays suppressed');

  assert.equal(supervisor.raisePriority('repair', 0), false, 'passive reads cannot re-arm a completed source');
  assert.equal(supervisor.raisePriority('repair', 0), false, 'repeated passive reads stay suppressed');
  assert.equal((await supervisor.runNow()).action, 'idle');
  assert.equal(calls.length, 1, 'passive reads do not import');

  assert.equal(supervisor.raisePriority('repair', 0, { force: true }), true, 'an explicit correctness repair re-arms the completed source');
  observedSize = 20;
  assert.equal((await supervisor.refreshInventory()).discovered, 1, 'the queued repair absorbs a newer source observation');
  assert.equal(supervisor.raisePriority('repair', 0, { force: true }), true, 'repeated repair notifications coalesce');
  assert.equal(supervisor.status().queued, 1);
  await supervisor.runNow();
  assert.deepEqual(calls, [
    { filePath: '/repair.jsonl', observedSize: 10 },
    { filePath: '/repair.jsonl', observedSize: 20 },
  ]);
  assert.equal(supervisor.raisePriority('unknown', 0), false);
  supervisor.close();
  assert.equal(supervisor.raisePriority('repair', 0), false);
});

test('a forced repair notification during an active import retains one continuation', async () => {
  let release;
  const calls = [];
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{ sessionId: 'active-repair', sourceId: 'memda:active-repair', filePath: '/active-repair' }],
    runSession: async () => {
      calls.push('run');
      if (calls.length === 1) return new Promise(resolve => { release = resolve; });
      return { disposition: 'complete', hasMore: false };
    },
    autoSchedule: false,
  });

  await supervisor.start();
  const active = supervisor.runNow();
  await Promise.resolve();
  assert.equal(supervisor.raisePriority('active-repair', 0, { force: true }), true);
  assert.equal(supervisor.raisePriority('active-repair', 0, { force: true }), true);
  release({ disposition: 'complete', hasMore: false });
  assert.equal((await active).action, 'refreshed');
  assert.equal(supervisor.status().queued, 1);
  await supervisor.runNow();
  assert.deepEqual(calls, ['run', 'run']);
  supervisor.close();
});

test('completed cache enforces count/bytes, identity changes, ttl, and force repair', async () => {
  const clock = fakeClock();
  let size = 1;
  let calls = 0;
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{ sessionId: 'cache', sourceId: 'source-a', agentSessionId: 'agent-a', filePath: '/cache', observedSize: size, observedMtimeMs: 1, observedInode: size, parserVersion: size }],
    runSession: async () => { calls++; return { disposition: 'complete', hasMore: false }; },
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    autoSchedule: false, completedObservationLimit: 1, completedObservationByteLimit: 2048, completedObservationExpiryMs: 1000,
  });
  await supervisor.start(); await supervisor.runNow();
  assert.equal((await supervisor.refreshInventory()).discovered, 0);
  assert.equal(supervisor.prioritize({ sessionId: 'cache', sourceId: 'source-a', agentSessionId: 'agent-a', filePath: '/cache', observedSize: size, observedMtimeMs: 1, observedInode: size, parserVersion: size }, 0, { force: true }), true);
  await supervisor.runNow();
  size = 2;
  assert.equal((await supervisor.refreshInventory()).discovered, 1, 'parser/inode identity change rearms');
  await supervisor.runNow(); clock.advance(1001);
  assert.equal((await supervisor.refreshInventory()).discovered, 1, 'integrity ttl rearms');
  assert.ok(calls >= 3); supervisor.close();
});

test('completed cache evicts count entries, rejects oversized entries, and prunes disappeared bytes', async () => {
  const clock = fakeClock();
  let jobs = [
    { sessionId: 'one', sourceId: 'one', filePath: '/one' },
    { sessionId: 'two', sourceId: 'two', filePath: '/two' },
  ];
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => jobs,
    runSession: async () => ({ disposition: 'complete', hasMore: false }),
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    autoSchedule: false, completedObservationLimit: 1, completedObservationByteLimit: 2048,
  });
  await supervisor.start(); await supervisor.runNow(); await supervisor.runNow();
  assert.equal(supervisor.status().completed, 1);
  assert.ok(supervisor.status().completedBytes > 0);
  assert.ok(supervisor.status().completedBytes <= 2048);
  jobs = [];
  await supervisor.refreshInventory();
  assert.equal(supervisor.status().completedBytes, 0);
  supervisor.close();

  const oversized = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{ sessionId: 'oversized', sourceId: 'oversized', filePath: `/${'x'.repeat(512)}` }],
    runSession: async () => ({ disposition: 'complete', hasMore: false }),
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    autoSchedule: false, completedObservationByteLimit: 128,
  });
  await oversized.start(); await oversized.runNow();
  assert.equal(oversized.status().completed, 0, 'retained replay metadata is included in the byte limit');
  oversized.close();
});

test('refresh during an active completion preserves the newer dirty observation', async () => {
  let resolveRun;
  let size = 100;
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{ sessionId: 'dirty', sourceId: 'memda:dirty', filePath: '/dirty', observedSize: size, observedMtimeMs: size }],
    runSession: async () => new Promise(resolve => { resolveRun = resolve; }),
    autoSchedule: false,
  });
  await supervisor.start();
  const running = supervisor.runNow();
  await Promise.resolve();
  size = 200;
  assert.equal((await supervisor.refreshInventory()).discovered, 1);
  resolveRun({ disposition: 'complete', hasMore: false });
  assert.equal((await running).action, 'refreshed');
  assert.equal(supervisor.status().queued, 1);
  supervisor.close();
});

test('dirty refresh survives completion, retry, transient, and permanent old outcomes', async () => {
  for (const outcome of ['complete', 'retry', 'transient', 'permanent']) {
    const clock = fakeClock();
    let size = 1;
    let release;
    const calls = [];
    const supervisor = createMemdaHistoryMigrationSupervisor({
      listJobs: async () => [{ sessionId: `dirty-${outcome}`, sourceId: 'source', filePath: '/dirty', observedSize: size, observedMtimeMs: size }],
      runSession: async job => {
        calls.push(job.observedSize);
        if (calls.length > 1) return { disposition: 'complete', hasMore: false };
        return new Promise((resolve, reject) => { release = () => {
          if (outcome === 'transient') return reject(Object.assign(new Error('busy'), { code: 'busy' }));
          if (outcome === 'permanent') return reject(Object.assign(new Error('missing'), { code: 'source_missing' }));
          resolve(outcome === 'retry' ? { disposition: 'retry_at', retryAtMs: clock.now() + 1000 } : { disposition: 'complete', hasMore: false });
        }; });
      },
      now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, autoSchedule: true, baseDelayMs: 10,
    });
    await supervisor.start();
    const old = supervisor.runNow();
    await Promise.resolve(); size = 2; await supervisor.refreshInventory(); release();
    assert.equal((await old).action, 'refreshed', outcome);
    await clock.advance(1);
    await Promise.resolve();
    assert.deepEqual(calls, [1, 2], outcome);
    supervisor.close();
  }
});

test('a source disappearing after inventory quiesces on the new missing observation and rearms on reappearance', async () => {
  const clock = fakeClock();
  let observedSize = 100;
  let observedMtimeMs = 10;
  let observationErrorCode = '';
  let calls = 0;
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{
      sessionId: 'vanished', sourceId: 'memda:vanished', filePath: '/vanished',
      modifiedAt: 1, observedSize, observedMtimeMs, observationErrorCode,
    }],
    runSession: async () => {
      calls += 1;
      return {
        action: 'wait_for_source_change',
        disposition: 'wait_for_source_change',
        hasMore: true,
        retryAtMs: null,
        errorCode: 'source_missing',
        observedSize: 0,
        observedMtimeMs: 0,
        observationErrorCode: 'ENOENT',
      };
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    autoSchedule: false,
  });

  await supervisor.start();
  assert.equal((await supervisor.runNow()).action, 'wait_for_source_change');
  assert.equal(calls, 1);

  observedSize = 0;
  observedMtimeMs = 0;
  observationErrorCode = 'ENOENT';
  assert.deepEqual(await supervisor.refreshInventory(), {
    action: 'inventoried', discovered: 0, queued: 0,
  }, 'the result observation must replace the stale pre-run inventory observation');
  assert.equal(calls, 1);

  observedSize = 125;
  observedMtimeMs = 20;
  observationErrorCode = '';
  assert.deepEqual(await supervisor.refreshInventory(), {
    action: 'inventoried', discovered: 1, queued: 1,
  });
  await supervisor.runNow();
  assert.equal(calls, 2, 'a real file observation must re-arm a missing-source wait');
  supervisor.close();
});

test('finite retry dispositions wait until retryAtMs and timer delays stay within Node limits', async () => {
  const clock = fakeClock();
  const retryAtMs = clock.now() + 3_000_000_000;
  let calls = 0;
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [{
      sessionId: 'retry', sourceId: 'memda:retry', filePath: '/retry', modifiedAt: 1,
    }],
    runSession: async () => {
      calls += 1;
      return calls === 1
        ? {
          state: 'failed', action: 'retry_scheduled', disposition: 'retry_at',
          retryAtMs, hasMore: true,
        }
        : { state: 'active', action: 'activate', disposition: 'complete', hasMore: false };
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    inventoryIntervalMs: 4_000_000_000,
  });

  await supervisor.start();
  await clock.advance(0);
  assert.equal(calls, 1);
  assert.equal(supervisor.status().queued, 1);
  assert.ok(clock.delays().every((delay) => delay <= 2_147_483_647),
    `Node timers must never receive an oversized delay: ${clock.delays().join(',')}`);
  await clock.advance(2_147_483_647);
  assert.equal(calls, 1);
  await clock.advance(3_000_000_000 - 2_147_483_647);
  assert.equal(calls, 2);
  supervisor.close();
});

// Part (a) of the split: both malformed shapes
// below carry no byteOffset/sourceSize evidence at all, so byteOffsetCaughtUp() cannot prove
// they're at EOF — they must keep the existing bounded-backoff requeue behavior. Part (b) (a
// violation that IS at byte parity) is the new "quiesces without a timer requeue" test above.
test('ambiguous or contradictory results defer with a contract diagnostic instead of spinning', async () => {
  for (const malformed of [
    { hasMore: true },
    { disposition: 'continue_now', action: 'stage', hasMore: false },
  ]) {
    const clock = fakeClock();
    let calls = 0;
    const supervisor = createMemdaHistoryMigrationSupervisor({
      listJobs: async () => [{ sessionId: 'ambiguous', filePath: '/ambiguous', observedSize: 10 }],
      runSession: async () => {
        calls += 1;
        return malformed;
      },
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      baseDelayMs: 250,
      autoSchedule: false,
    });

    await supervisor.start();
    const first = await supervisor.runNow();
    assert.equal(first.action, 'retry_scheduled');
    assert.equal(first.errorCode, 'migration_result_contract_violation');
    assert.equal(supervisor.status().queued, 1);
    assert.equal(calls, 1);
    await supervisor.runNow();
    assert.equal(calls, 1, 'contract-violation debt must respect bounded backoff');
    supervisor.close();
  }
});

// ── Sustained-pause starvation and silence ───────────────────────────────
// isPaused() returns { paused: true, reason: 'memory-critical' } whenever swap
// sits at or above 90%. On a machine above that threshold it fires on EVERY
// pass, so Memda history migration stopped entirely, with nothing
// logged. A session whose cutover stayed frozen
// mid-file while the user kept sending prompts had no new turn become durable,
// so the UI could only say "Some messages are unavailable", and every live
// response rendered under the PREVIOUS prompt because that was the newest one
// ingest had actually seen.
//
// Two things had to change: a long pause must be reported, and the session the
// user is attached to must not be starved forever by a condition that may never
// clear. Bulk backfill stays paused either way.

function pausedSupervisor(clock, overrides = {}) {
  const calls = [];
  const stalls = [];
  const cleared = [];
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => [
      // priority 0 = the session the user has open; 20 = bulk backfill.
      { sessionId: 'attached', sourceId: 'memda:attached', filePath: '/attached', priority: 0 },
      { sessionId: 'bulk', sourceId: 'memda:bulk', filePath: '/bulk', priority: 20 },
    ],
    runSession: async (job) => {
      calls.push(job.sessionId);
      return { state: 'active', hasMore: false };
    },
    isPaused: () => ({ paused: true, reason: 'memory-critical', retryAfterMs: 10_000 }),
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    random: () => 0,
    baseDelayMs: 100,
    autoSchedule: false,
    onPauseStall: (info) => stalls.push(info),
    onPauseCleared: (info) => cleared.push(info),
    ...overrides,
  });
  return { supervisor, calls, stalls, cleared };
}

test('a sustained pause is reported instead of failing silently', async () => {
  const clock = fakeClock();
  const { supervisor, stalls } = pausedSupervisor(clock, {
    pauseReportAfterMs: 60_000,
    pauseReportIntervalMs: 5 * 60_000,
    pauseEscapeEnabled: false,
  });
  await supervisor.start();

  // A brief pause is ordinary — it must stay quiet.
  await supervisor.runNow();
  assert.deepEqual(stalls, [], 'a momentary pause is not an incident');

  await clock.advance(90_000);
  const paused = await supervisor.runNow();
  assert.equal(paused.action, 'paused');
  assert.ok(paused.stalledMs >= 60_000, 'the result carries how long the pause has lasted');
  assert.equal(stalls.length, 1, 'the outage is reported once it is no longer momentary');
  assert.equal(stalls[0].reason, 'memory-critical');

  // Rate-limited: a 10s retry loop must not log every 10 seconds for hours.
  await clock.advance(30_000);
  await supervisor.runNow();
  assert.equal(stalls.length, 1, 'repeat pauses inside the report interval stay quiet');

  await clock.advance(5 * 60_000);
  await supervisor.runNow();
  assert.equal(stalls.length, 2, 'a still-stalled pause reports again after the interval');
  supervisor.close();
});

test('a long pause lets the attached session through, but never bulk backfill', async () => {
  const clock = fakeClock();
  const { supervisor, calls } = pausedSupervisor(clock, { pauseEscapeGraceMs: 5 * 60_000 });
  await supervisor.start();

  // Inside the grace window nothing runs — the pause is still respected.
  await supervisor.runNow();
  assert.deepEqual(calls, [], 'pressure still halts work while the pause is young');

  await clock.advance(5 * 60_000);
  const escaped = await supervisor.runNow();
  assert.notEqual(escaped.action, 'paused', 'the attached session is no longer starved');
  assert.deepEqual(calls, ['attached'], 'only the attached session escapes');

  // The queue still holds the bulk job, and it must stay held.
  await clock.advance(60 * 60_000);
  await supervisor.runNow();
  assert.deepEqual(calls, ['attached'], 'bulk backfill stays paused under pressure');
  supervisor.close();
});

test('the starvation escape can be switched off', async () => {
  const clock = fakeClock();
  const { supervisor, calls } = pausedSupervisor(clock, {
    pauseEscapeEnabled: false,
    pauseEscapeGraceMs: 1_000,
  });
  await supervisor.start();
  await clock.advance(60 * 60_000);
  const result = await supervisor.runNow();
  assert.equal(result.action, 'paused');
  assert.deepEqual(calls, []);
  supervisor.close();
});
