'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('path');

describe('Scheduler integration', () => {
  let Scheduler;

  before(() => {
    Scheduler = require('../lib/scheduler').Scheduler;
  });

  it('can be instantiated and started', () => {
    const s = new Scheduler({ tickMs: 100 });
    s.start();
    assert.ok(s.uptime() >= 0);
    s.shutdown();
  });

  // The scheduler drives dispatch from a global setInterval and stamps every
  // eligibility time with Date.now() (lib/scheduler.js:135,93,399,438-440), so these
  // cases fake both and advance the clock explicitly: a verdict is a tick, never a
  // real sleep, and every timestamp assertion is exact.
  const FAKE_NOW = 1_000_000;
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  it('registers and runs a job', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: FAKE_NOW });
    const s = new Scheduler({ tickMs: 50 });
    let ran = false;
    s.register({
      name: 'test-job',
      intervalMs: 10,
      run: async () => { ran = true; return { ok: true }; },
    });
    s.start();
    t.mock.timers.tick(50);
    const runPromise = s._jobs.get('test-job').runPromise;
    assert.ok(runPromise, 'the first tick dispatches the due job');
    await runPromise;
    assert.ok(ran, 'Job should have run');
    const state = s.getState('test-job');
    assert.strictEqual(state.runCount, 1);
    assert.strictEqual(state.nextEligibleAt, FAKE_NOW + 50 + 10);
    await s.shutdown();
  });

  it('respects pool limits', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: FAKE_NOW });
    const s = new Scheduler({ tickMs: 50, pools: { test: 1 } });
    const running = [];
    const gateA = deferred();
    const gateB = deferred();
    const startedB = deferred();
    s.register({
      name: 'pool-a',
      intervalMs: 10,
      pool: 'test',
      run: async () => {
        running.push('a');
        await gateA.promise;
        return {};
      },
    });
    s.register({
      name: 'pool-b',
      intervalMs: 10,
      pool: 'test',
      run: async () => {
        running.push('b');
        startedB.resolve();
        await gateB.promise;
        return {};
      },
    });
    s.start();
    t.mock.timers.tick(50);
    // Only 1 should be running at a time (pool limit = 1)
    let poolState = s.getPoolState();
    assert.ok(poolState.test.active.length <= 1, 'Pool limit should be respected');
    assert.deepStrictEqual(poolState.test.active, ['pool-a']);
    assert.deepStrictEqual(poolState.test.queued, ['pool-b']);
    assert.deepStrictEqual(running, ['a']);

    const runA = s._jobs.get('pool-a').runPromise;
    gateA.resolve();
    await runA;
    await startedB.promise;
    poolState = s.getPoolState();
    assert.deepStrictEqual(poolState.test.active, ['pool-b'], 'the freed slot goes to the queued job');
    assert.deepStrictEqual(running, ['a', 'b']);

    const runB = s._jobs.get('pool-b').runPromise;
    gateB.resolve();
    await runB;
    await s.shutdown();
  });

  it('wake() triggers immediate eligibility', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: FAKE_NOW });
    const s = new Scheduler({ tickMs: 50 });
    let runCount = 0;
    s.register({
      name: 'wake-test',
      intervalMs: 60000, // very long interval
      run: async () => { runCount++; return {}; },
    });
    s.start();
    t.mock.timers.tick(50);
    await s._jobs.get('wake-test').runPromise;
    assert.strictEqual(runCount, 1, 'Should run once initially');
    t.mock.timers.tick(50);
    assert.strictEqual(s._jobs.get('wake-test').runPromise, null, 'the long interval keeps the next tick idle');
    assert.strictEqual(runCount, 1, 'no second run before wake');
    s.wake('wake-test', 'test');
    t.mock.timers.tick(50);
    await s._jobs.get('wake-test').runPromise;
    assert.strictEqual(runCount, 2, 'Should run again after wake');
    await s.shutdown();
  });

  it('honors retry_after_ms returned by a job result', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: FAKE_NOW });
    const s = new Scheduler({ tickMs: 20 });
    let runCount = 0;
    s.register({
      name: 'retry-hint-test',
      intervalMs: 60000,
      // Always return the short retry hint, so every finished run schedules the
      // next one +30 ms out instead of the 60 s interval. The success-resets-
      // interval path is covered separately below.
      run: async () => {
        runCount++;
        return { skipped: 'temporarily_unavailable', retry_after_ms: 30 };
      },
    });
    s.start();
    t.mock.timers.tick(20);
    await s._jobs.get('retry-hint-test').runPromise;
    assert.strictEqual(runCount, 1);
    assert.strictEqual(s.getState('retry-hint-test').nextEligibleAt, FAKE_NOW + 20 + 30,
      'retry hint should replace the long interval');
    t.mock.timers.tick(20); // FAKE_NOW + 40: still inside the 30 ms hint
    assert.strictEqual(runCount, 1);
    t.mock.timers.tick(20); // FAKE_NOW + 60: past the hint, far inside the 60 s interval
    await s._jobs.get('retry-hint-test').runPromise;
    assert.strictEqual(runCount, 2, 'expected retry hint to run job again quickly');
    assert.strictEqual(s.getState('retry-hint-test').nextEligibleAt, FAKE_NOW + 60 + 30,
      'retry hint should replace the long interval');
    await s.shutdown();
  });

  it('does not reuse a stale retry_after_ms after a failed run', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: FAKE_NOW });
    const s = new Scheduler({ tickMs: 1000 });
    let runCount = 0;
    s.register({
      name: 'stale-retry-hint-test',
      intervalMs: 60000,
      run: async () => {
        runCount++;
        if (runCount === 1) return { ok: true, retry_after_ms: 30 };
        throw new Error('planned failure');
      },
    });

    const job = s._jobs.get('stale-retry-hint-test');
    s._dispatch(job);
    await job.runPromise;
    assert.strictEqual(runCount, 1);
    assert.strictEqual(s.getState('stale-retry-hint-test').nextEligibleAt, FAKE_NOW + 30);
    s._dispatch(job);
    await job.runPromise;
    assert.strictEqual(runCount, 2);

    const state = s.getState('stale-retry-hint-test');
    assert.strictEqual(state.lastError, 'planned failure');
    assert.strictEqual(
      state.nextEligibleAt, FAKE_NOW + 60000,
      'failed run should fall back to the normal interval instead of an older retry hint'
    );
    await s.shutdown();
  });
});

describe('JsonlWatcher', () => {
  const fs = require('fs');
  const os = require('os');
  let JsonlWatcher, tmpDir;

  before(() => {
    JsonlWatcher = require('../lib/fs-watcher').JsonlWatcher;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-watcher-test-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('can be instantiated', () => {
    const w = new JsonlWatcher();
    assert.ok(w);
    w.stop();
  });

  it('getKnownFiles returns empty map initially', () => {
    const w = new JsonlWatcher();
    const files = w.getKnownFiles();
    assert.ok(files instanceof Map);
    w.stop();
  });

  it('rescans watched directories in bounded batches', async () => {
    const w = new JsonlWatcher({ rescanDirsPerTick: 3 });
    // Multi-root watcher: the rescan rotation iterates _watchedDirs
    // records ({ dir, root, projectEntry }) keyed by watchKey.
    for (let i = 0; i < 10; i += 1) {
      w._watchedDirs.set(`p${i}`, { dir: path.join(tmpDir, `p${i}`), root: w._roots[0], projectEntry: `p${i}` });
    }
    const scanned = [];
    w._scanWatchedDir = (watchKey) => scanned.push(watchKey);

    await w._rescanWatchedDirs();
    assert.deepStrictEqual(scanned, ['p0', 'p1', 'p2']);

    await w._rescanWatchedDirs();
    assert.deepStrictEqual(scanned, ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']);
    w.stop();
  });
});

describe('session-jobs', () => {
  it('registerSessionJobs registers expected jobs', () => {
    const { Scheduler } = require('../lib/scheduler');
    const { registerSessionJobs } = require('../lib/session-jobs');
    const s = new Scheduler({ tickMs: 1000 });
    registerSessionJobs(s, {
      dbModule: { getDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }), getDomainDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }) },
      parseSessionFile: () => ({}),
      getAllSessionFilesAsync: async () => [],
      encodeProjectEntry: (s) => s,
      decodeProjectEntry: (s) => s,
      sessions: new Map(),
      broadcastSessionList: () => {},
      runAutoTitleGeneration: async () => {},
      healStartupTaskSessionIds: async () => {},
      sessionIntegrity: { runIntegrityCheck: () => ({}) },
      getAllSessionFiles: () => [],
      telemetry: { track: () => {} },
      syncCodingSessionModels: () => {},
    });

    assert.ok(s.hasJob('jsonl-reconciliation'));
    assert.ok(s.hasJob('session-metadata-sync'));
    assert.ok(s.hasJob('auto-title'));
    assert.ok(s.hasJob('session-healer'));
    assert.ok(s.hasJob('session-integrity'));
    assert.ok(s.hasJob('session-relink'));
    assert.ok(s.hasJob('model-sync'));
    s.shutdown();
  });

  it('jsonl reconciliation stores Codex subagent rollouts as agent identities, not top-level sessions', async () => {
    const fs = require('fs');
    const os = require('os');
    const { Scheduler } = require('../lib/scheduler');
    const { registerSessionJobs } = require('../lib/session-jobs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-subagent-reconcile-'));
    const childId = '5e559fbd-5e55-7000-8509-fc62de6371b9';
    const parentId = '5e552cf5-5e55-7d24-82e6-2156b0b9a399';
    const rolloutPath = path.join(tmpDir, `rollout-2026-05-24T21-41-25-${childId}.jsonl`);
    fs.writeFileSync(rolloutPath, `${'x'.repeat(2048)}\n`);
    const upsertedSessions = [];
    const upsertedAgentIdentities = [];
    try {
      const s = new Scheduler({ tickMs: 1000 });
      const db = {
        prepare: (sql) => {
          const text = String(sql);
          if (text.includes('SELECT agent_session_id, ctm_session_id, file_size, modified_at FROM agent_sessions')) {
            return { all: () => [] };
          }
          if (text.startsWith('UPDATE agent_sessions SET')) {
            return { run: () => {} };
          }
          return { all: () => [], get: () => null, run: () => {} };
        },
        transaction: (fn) => (batch) => fn(batch),
      };
      registerSessionJobs(s, {
        dbModule: {
          getDb: () => db,
          getDomainDb: () => db, // split flag off in tests → core handle == base handle
          upsertSession: (id, data) => upsertedSessions.push({ id, data }),
          upsertAgentSessionIdentity: (id, data) => upsertedAgentIdentities.push({ id, data }),
        },
        runDbOwnerOp: async (op, payload) => {
          assert.equal(op, 'persistJsonlReconciliationBatch');
          for (const child of payload.childIdentities || []) {
            upsertedAgentIdentities.push({ id: child.id, data: child.data });
          }
          return {};
        },
        getAllSessionFilesAsync: async () => [{
          filePath: rolloutPath,
          projectPath: '/repo/tools',
          projectEntry: 'codex',
          sessionId: childId,
        }],
        loadAgentSessionsCompactOffThread: async () => [],
        statTranscriptsOffThread: async (paths) => new Map(paths.map((p) => [p, {
          path: p, exists: p === rolloutPath, state: p === rolloutPath ? 'plain' : 'missing',
          size: p === rolloutPath ? 2048 : 0, mtimeMs: 0, birthtimeMs: 0,
        }])),
        parseSessionMetaBatchOffThread: async (items) => items.map((item) => ({
          filePath: item.filePath,
          parsed: {
            sessionId: childId, projectEntry: 'codex', project: '/repo/tools', cwd: '/repo/tools',
            firstMessage: 'Explore the sample project layout.',
            title: 'Explore the sample project layout.', fileSize: 2048,
            modifiedAt: new Date().toISOString(), timestamp: new Date().toISOString(), agent: 'codex', modelId: 'gpt-5.5',
            threadSource: 'subagent', parentAgentSessionId: parentId, agentNickname: 'Example Agent', agentRole: 'explorer',
            jsonlPath: rolloutPath, userMsgCount: 1,
          },
        })),
        encodeProjectEntry: (value) => value,
        decodeProjectEntry: (value) => value,
        sessions: new Map(),
        broadcastSessionList: () => {},
        runAutoTitleGeneration: async () => {},
        healStartupTaskSessionIds: async () => {},
        sessionIntegrity: { runIntegrityCheck: () => ({}) },
        getAllSessionFiles: () => [],
        telemetry: { track: () => {} },
        syncCodingSessionModels: () => {},
      });

      const result = await s._jobs.get('jsonl-reconciliation').descriptor.run();
      assert.strictEqual(result.upserted, 1);
      assert.deepStrictEqual(upsertedSessions, []);
      assert.strictEqual(upsertedAgentIdentities.length, 1);
      assert.strictEqual(upsertedAgentIdentities[0].id, childId);
      assert.strictEqual(upsertedAgentIdentities[0].data.threadSource, 'subagent');
      assert.strictEqual(upsertedAgentIdentities[0].data.parentAgentSessionId, parentId);
      await s.shutdown();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs message backfill with small chunks to avoid event-loop stalls', async () => {
    const { Scheduler } = require('../lib/scheduler');
    const { registerSessionJobs } = require('../lib/session-jobs');
    const s = new Scheduler({ tickMs: 1000 });
    let seenOpts = null;
    registerSessionJobs(s, {
      dbModule: { getDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }), getDomainDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }) },
      parseSessionFile: () => ({}),
      getAllSessionFilesAsync: async () => [],
      encodeProjectEntry: (value) => value,
      decodeProjectEntry: (value) => value,
      sessions: new Map(),
      broadcastSessionList: () => {},
      runAutoTitleGeneration: async () => {},
      healStartupTaskSessionIds: async () => {},
      sessionIntegrity: { runIntegrityCheck: () => ({}) },
      getAllSessionFiles: () => [],
      telemetry: { track: () => {} },
      syncCodingSessionModels: () => {},
      backfillSessionMessages: () => 0,
      backfillSessionMessagesAsync: async (opts) => {
        seenOpts = opts;
        return 0;
      },
    });

    const job = s._jobs.get('message-backfill');
    assert.ok(job, 'message-backfill job should be registered');
    await job.descriptor.run();
    assert.deepStrictEqual(seenOpts, { limit: 1, chunkSize: 10 });
    await s.shutdown();
  });

  it('does not defer worker-backed conversation import and backfill behind startup idle windows', async () => {
    const { Scheduler } = require('../lib/scheduler');
    const { registerSessionJobs } = require('../lib/session-jobs');
    const s = new Scheduler({ tickMs: 1000 });
    registerSessionJobs(s, {
      dbModule: { getDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }), getDomainDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }) },
      parseSessionFile: () => ({}),
      getAllSessionFilesAsync: async () => [],
      encodeProjectEntry: (value) => value,
      decodeProjectEntry: (value) => value,
      sessions: new Map(),
      broadcastSessionList: () => {},
      runAutoTitleGeneration: async () => {},
      healStartupTaskSessionIds: async () => {},
      sessionIntegrity: { runIntegrityCheck: () => ({}) },
      getAllSessionFiles: () => [],
      telemetry: { track: () => {} },
      syncCodingSessionModels: () => {},
      runIncrementalConversationImport: async () => ({ imported: 0 }),
      backfillSessionMessages: () => 0,
      backfillSessionMessagesAsync: async () => ({ extracted: 0 }),
    });

    const conversationJob = s._jobs.get('conversation-import');
    const backfillJob = s._jobs.get('message-backfill');
    assert.ok(conversationJob, 'conversation-import job should be registered');
    assert.ok(backfillJob, 'message-backfill job should be registered');
    assert.strictEqual(conversationJob.descriptor.startDelayMs, 0);
    assert.strictEqual(backfillJob.descriptor.startDelayMs, 0);
    assert.deepStrictEqual(backfillJob.descriptor.dependsOn, ['conversation-import']);
    assert.deepStrictEqual(backfillJob.descriptor.cascadeFrom, ['conversation-import']);
    await s.shutdown();
  });

  it('does not hide scheduler safety-net work behind long startup quiet windows', async () => {
    const { Scheduler } = require('../lib/scheduler');
    const { registerSessionJobs, registerStreamJobs } = require('../lib/session-jobs');
    const s = new Scheduler({ tickMs: 1000 });
    registerSessionJobs(s, {
      dbModule: { getDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }), getDomainDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }) },
      parseSessionFile: () => ({}),
      getAllSessionFilesAsync: async () => [],
      encodeProjectEntry: (value) => value,
      decodeProjectEntry: (value) => value,
      sessions: new Map(),
      broadcastSessionList: () => {},
      runAutoTitleGeneration: async () => {},
      healStartupTaskSessionIds: async () => {},
      sessionIntegrity: { runIntegrityCheck: () => ({}) },
      getAllSessionFiles: () => [],
      telemetry: { track: () => {} },
      syncCodingSessionModels: () => {},
      runIncrementalConversationImport: async () => ({ imported: 0 }),
      backfillSessionMessages: () => 0,
      backfillSessionMessagesAsync: async () => ({ extracted: 0 }),
    });
    registerStreamJobs(s, {
      sessionStream: {
        cleanStale: () => 0,
        reconcile: async () => ({ checked: 0 }),
      },
    });

    const expectedMaxDelayMs = 60 * 1000;
    for (const name of [
      'jsonl-reconciliation',
      'ghost-reaper',
      'session-metadata-sync',
      'session-metadata-repair',
      'auto-title',
      'session-healer',
      'session-integrity',
      'persist-agent-session-id',
      'conversation-import',
      'message-backfill',
      'stream-cleanup',
      'stream-reconciliation',
    ]) {
      const job = s._jobs.get(name);
      assert.ok(job, `${name} job should be registered`);
      assert.ok(
        Number(job.descriptor.startDelayMs || 0) <= expectedMaxDelayMs,
        `${name} should not use a long startup quiet-window delay`
      );
    }
    assert.strictEqual(s._jobs.get('jsonl-reconciliation').descriptor.startDelayMs, 0);
    assert.strictEqual(s._jobs.get('ghost-reaper').descriptor.startDelayMs, 0);
    assert.strictEqual(s._jobs.get('session-metadata-sync').descriptor.startDelayMs, 0);
    await s.shutdown();
  });

  it('keeps startup maintenance jobs out of the interactive restore window', async () => {
    const { Scheduler } = require('../lib/scheduler');
    const { registerSessionJobs, registerStreamJobs } = require('../lib/session-jobs');
    const previousGrace = process.env.CTM_STARTUP_MAINTENANCE_GRACE_MS;
    process.env.CTM_STARTUP_MAINTENANCE_GRACE_MS = '1000';
    let restoring = true;
    let startedAt = Date.now();
    let restoreCompletedAt = 0;
    const s = new Scheduler({ tickMs: 1000 });
    try {
      registerSessionJobs(s, {
        dbModule: { getDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }), getDomainDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }) },
        parseSessionFile: () => ({}),
        getAllSessionFilesAsync: async () => [],
        encodeProjectEntry: (value) => value,
        decodeProjectEntry: (value) => value,
        sessions: new Map(),
        broadcastSessionList: () => {},
        runAutoTitleGeneration: async () => {},
        healStartupTaskSessionIds: async () => {},
        sessionIntegrity: { runIntegrityCheck: () => ({}) },
        getAllSessionFiles: () => [],
        telemetry: { track: () => {} },
        syncCodingSessionModels: () => {},
        runIncrementalConversationImport: async () => ({ imported: 0 }),
        backfillSessionMessages: () => 0,
        backfillSessionMessagesAsync: async () => ({ extracted: 0 }),
        isRestoreInProgress: () => restoring,
        getServerStartedAt: () => startedAt,
        getRestoreCompletedAt: () => restoreCompletedAt,
      });
      registerStreamJobs(s, {
        sessionStream: {
          cleanStale: () => 0,
          reconcile: async () => ({ checked: 0 }),
        },
        isRestoreInProgress: () => restoring,
        getServerStartedAt: () => startedAt,
        getRestoreCompletedAt: () => restoreCompletedAt,
      });

      for (const name of [
        'jsonl-reconciliation',
        'ghost-reaper',
        'session-metadata-sync',
        'session-metadata-repair',
        'auto-title',
        'session-healer',
        'session-integrity',
        'model-sync',
        'conversation-import',
        'message-backfill',
        'persist-agent-session-id',
        'stream-cleanup',
        'stream-reconciliation',
      ]) {
        const job = s._jobs.get(name);
        assert.ok(job?.descriptor.shouldRun, `${name} should have a startup maintenance guard`);
        assert.strictEqual(job.descriptor.shouldRun(), false, `${name} should wait during restore`);
      }

      restoring = false;
      assert.strictEqual(s._jobs.get('conversation-import').descriptor.shouldRun(), false, 'conversation import should wait during warmup grace');
      startedAt = Date.now() - 2000;
      restoreCompletedAt = Date.now();
      assert.strictEqual(s._jobs.get('conversation-import').descriptor.shouldRun(), false, 'conversation import should wait after restore completion');
      restoreCompletedAt = Date.now() - 2000;
      for (const name of ['jsonl-reconciliation', 'conversation-import', 'message-backfill', 'stream-reconciliation']) {
        assert.strictEqual(s._jobs.get(name).descriptor.shouldRun(), true, `${name} should run after restore and warmup grace`);
      }
    } finally {
      await s.shutdown();
      if (previousGrace === undefined) delete process.env.CTM_STARTUP_MAINTENANCE_GRACE_MS;
      else process.env.CTM_STARTUP_MAINTENANCE_GRACE_MS = previousGrace;
    }
  });

  // The derived-column refresh must run on the AUTO-TITLE cadence and be
  // DISPATCHED before the title pass it feeds — lib/scheduler.js dispatches the due jobs of one tick in
  // ascending `priority`, so a job registered at 6 is started before auto-title's 7. Its `run` must go
  // through the narrow db-owner op (the repair reads Conversation Store v2, a different file than core,
  // so only the owner worker may run it), and it must never let a failed refresh take down the tick.
  it('runs the derived-metadata repair on the auto-title cadence, before the title pass', async () => {
    const { Scheduler } = require('../lib/scheduler');
    const { registerSessionJobs, registerStreamJobs } = require('../lib/session-jobs');
    const s = new Scheduler({ tickMs: 1000 });
    const calls = [];
    let failNext = false;
    // The op's own report, so a case can hand the job a slow / budget-exhausted tick.
    let nextReport = { repaired: 2, checked: 3 };
    try {
      registerSessionJobs(s, {
        dbModule: { getDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }), getDomainDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }) },
        parseSessionFile: () => ({}),
        getAllSessionFilesAsync: async () => [],
        encodeProjectEntry: (value) => value,
        decodeProjectEntry: (value) => value,
        sessions: new Map(),
        broadcastSessionList: () => {},
        runAutoTitleGeneration: async () => {},
        healStartupTaskSessionIds: async () => {},
        sessionIntegrity: { runIntegrityCheck: () => ({}) },
        getAllSessionFiles: () => [],
        telemetry: { track: () => {} },
        syncCodingSessionModels: () => {},
        runIncrementalConversationImport: async () => ({ imported: 0 }),
        backfillSessionMessages: () => 0,
        backfillSessionMessagesAsync: async () => ({ extracted: 0 }),
        runDbOwnerOp: async (op, payload) => {
          calls.push({ op, payload });
          if (failNext) throw new Error('owner unavailable');
          return nextReport; // the mutation action's own return value, via `runDbMutation`
        },
      });
      registerStreamJobs(s, { sessionStream: { cleanStale: () => 0, reconcile: async () => ({ checked: 0 }) } });

      const job = s._jobs.get('session-metadata-repair');
      const titleJob = s._jobs.get('auto-title');
      assert.ok(job && titleJob, 'both jobs are registered');
      assert.strictEqual(job.descriptor.intervalMs, 60 * 1000, 'same cadence as the auto-title tick');
      assert.ok(job.descriptor.priority < titleJob.descriptor.priority,
        `dispatched before auto-title (${job.descriptor.priority} < ${titleJob.descriptor.priority})`);
      assert.ok(Number(job.descriptor.startDelayMs || 0) <= Number(titleJob.descriptor.startDelayMs || 0),
        'and not later on the first tick either');

      const result = await job.descriptor.run();
      assert.strictEqual(calls.length, 1, 'the tick dispatches exactly one op');
      // No new op-registry entry: the tick crosses the EXISTING generic mutation lane (`runDbMutation`)
      // with the repair action name, the same shape conversation-summary-backfill uses.
      assert.strictEqual(calls[0].op, 'runDbMutation');
      assert.strictEqual(calls[0].payload?.action, 'repairCodexSessionMetadataFromConversations');
      const boundedLimit = Number(calls[0].payload?.args?.[0]?.limit);
      assert.ok(boundedLimit > 0 && boundedLimit <= 500, 'with a bounded limit that reaches the repair');
      // The tick narrows the candidate READ to the recency arm — the two
      // backlog arms re-scanned every 60 s held the base writer and starved concurrent writes.
      assert.strictEqual(calls[0].payload?.args?.[0]?.scope, 'recent', 'only the recency arm is scanned');
      // And it bounds the tick by TIME as well as rows — `scope` alone did not bound the
      // hold.
      assert.strictEqual(calls[0].payload?.args?.[0]?.budgetMs, 250, 'the tick carries the time budget');
      assert.strictEqual(result.repaired, 2, 'the op result is reported back to the scheduler');
      // A quiet tick reports `budgetExhausted: false` and its own `timing`, and says nothing.
      assert.strictEqual(result.budgetExhausted, false);
      assert.deepStrictEqual(result.timing, { selectMs: 0, lookupMs: 0, writeMs: 0 },
        'an op with no timing degrades to zeros rather than undefined');

      // A tick that ran out of time, or spent a second in total, says so ONCE — with the
      // report's own fields — so the next slow-tick investigation starts from the tick's own record.
      nextReport = {
        repaired: 1,
        checked: 2,
        scanned: 42,
        budgetExhausted: true,
        timing: { selectMs: 3.5, lookupMs: 402.25, writeMs: 12 },
      };
      const warns = [];
      const realWarn = console.warn;
      console.warn = (...args) => warns.push(args);
      let slow;
      try {
        slow = await job.descriptor.run();
      } finally { console.warn = realWarn; }
      assert.strictEqual(warns.length, 1, 'exactly ONE slow-tick line');
      assert.strictEqual(warns[0][0], '[session-metadata-repair] slow tick');
      assert.deepStrictEqual(warns[0][1], {
        scanned: 42,
        checked: 2,
        repaired: 1,
        budgetExhausted: true,
        timing: { selectMs: 3.5, lookupMs: 402.25, writeMs: 12 },
      });
      assert.strictEqual(slow.budgetExhausted, true, 'the fields are returned by `run` too');
      assert.strictEqual(slow.scanned, 42);
      nextReport = { repaired: 2, checked: 3 };

      // A failed refresh is contained: the tick still completes (the title pass then runs against
      // whatever the columns hold, and the next tick retries).
      failNext = true;
      const failed = await job.descriptor.run();
      assert.deepStrictEqual(failed, { done: true, skipped: 'db_owner_unavailable' });
    } finally {
      await s.shutdown();
    }
  });

  it('defers startup maintenance jobs while the db-owner worker is degraded, and resumes on recovery', async () => {
    const { Scheduler } = require('../lib/scheduler');
    const { registerSessionJobs, registerStreamJobs } = require('../lib/session-jobs');
    const previousGrace = process.env.CTM_STARTUP_MAINTENANCE_GRACE_MS;
    process.env.CTM_STARTUP_MAINTENANCE_GRACE_MS = '1000';
    // Past restore AND past the warmup grace, so ONLY the worker-degraded gate can hold jobs off.
    const startedAt = Date.now() - 60000;
    const restoreCompletedAt = Date.now() - 60000;
    let degraded = true;
    const s = new Scheduler({ tickMs: 1000 });
    try {
      registerSessionJobs(s, {
        dbModule: { getDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }), getDomainDb: () => ({ prepare: () => ({ all: () => [], get: () => null, run: () => {} }), transaction: (fn) => fn }) },
        parseSessionFile: () => ({}),
        getAllSessionFilesAsync: async () => [],
        encodeProjectEntry: (value) => value,
        decodeProjectEntry: (value) => value,
        sessions: new Map(),
        broadcastSessionList: () => {},
        runAutoTitleGeneration: async () => {},
        healStartupTaskSessionIds: async () => {},
        sessionIntegrity: { runIntegrityCheck: () => ({}) },
        getAllSessionFiles: () => [],
        telemetry: { track: () => {} },
        syncCodingSessionModels: () => {},
        runIncrementalConversationImport: async () => ({ imported: 0 }),
        backfillSessionMessages: () => 0,
        backfillSessionMessagesAsync: async () => ({ extracted: 0 }),
        isRestoreInProgress: () => false,
        getServerStartedAt: () => startedAt,
        getRestoreCompletedAt: () => restoreCompletedAt,
        isDbWorkerDegraded: () => degraded,
      });
      registerStreamJobs(s, {
        sessionStream: { cleanStale: () => 0, reconcile: async () => ({ checked: 0 }) },
        isRestoreInProgress: () => false,
        getServerStartedAt: () => startedAt,
        getRestoreCompletedAt: () => restoreCompletedAt,
        isDbWorkerDegraded: () => degraded,
      });

      const maintenanceJobs = ['jsonl-reconciliation', 'conversation-import', 'message-backfill', 'stream-reconciliation'];
      // Degraded worker → maintenance deferred, even though restore is done and the grace elapsed.
      degraded = true;
      for (const name of maintenanceJobs) {
        assert.strictEqual(s._jobs.get(name).descriptor.shouldRun(), false, `${name} should defer while the db-owner worker is degraded`);
      }
      // Worker recovers → maintenance resumes (the scheduler re-runs it on the next tick).
      degraded = false;
      for (const name of maintenanceJobs) {
        assert.strictEqual(s._jobs.get(name).descriptor.shouldRun(), true, `${name} should run once the db-owner worker recovers`);
      }
    } finally {
      await s.shutdown();
      if (previousGrace === undefined) delete process.env.CTM_STARTUP_MAINTENANCE_GRACE_MS;
      else process.env.CTM_STARTUP_MAINTENANCE_GRACE_MS = previousGrace;
    }
  });

  it('runs session metadata sync in bounded batches', async () => {
    const fs = require('fs');
    const os = require('os');
    const { Scheduler } = require('../lib/scheduler');
    const { registerSessionJobs } = require('../lib/session-jobs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metadata-sync-batch-'));
    const previousLimit = process.env.CTM_METADATA_SYNC_ROWS_PER_RUN;
    const previousCold = process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS;
    process.env.CTM_METADATA_SYNC_ROWS_PER_RUN = '2';
    process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS = '2'; // cold full-table sweep every 2nd tick
    const rows = [];
    const flushed = []; // each entry = array of agent_session_ids written that tick
    try {
      for (let i = 0; i < 5; i++) {
        const file = path.join(tmpDir, `session-${i}.jsonl`);
        fs.writeFileSync(file, '{}\n');
        rows.push({
          agent_session_id: `agent-${i}`,
          jsonl_path: file,
          file_size: 0,        // on disk the file is 2 bytes, so every visited row "changed"
          modified_at: '',
          provider: 'codex',
        });
      }

      // Only agent-0 is live in memory — the hot set. agent-1..4 are idle.
      const sessions = new Map([['live-tab', { agentSessionId: 'agent-0' }]]);

      const s = new Scheduler({ tickMs: 1000 });
      registerSessionJobs(s, {
        dbModule: {
          getDb: () => ({
            prepare: (sql) => {
              const q = String(sql);
              // Hot query: WHERE agent_session_id IN (...) — called with the live ids.
              if (q.includes('FROM agent_sessions WHERE') && q.includes(' IN (')) {
                return { all: (...ids) => rows.filter((r) => ids.includes(r.agent_session_id)) };
              }
              // Cold sweep: bounded LIMIT ? OFFSET ? page over the whole table.
              if (q.includes('FROM agent_sessions WHERE') && q.includes('LIMIT ? OFFSET ?')) {
                return { all: (limit, offset) => rows.slice(offset || 0, (offset || 0) + (limit || rows.length)) };
              }
              return { all: () => [], get: () => null, run: () => {} };
            },
            transaction: (fn) => fn,
          }),
          getDomainDb: function () { return this.getDb(); }, // core handle == base handle (split flag off)
        },
        // (composer transcript isolation): the read decision now runs
        // on the read-pool worker; main forwards live ids/offset/limit and applies what comes back.
        // This fake worker mirrors the real op's row selection over the same in-memory rows.
        readSessionMetadataBatchOffThread: async ({ liveIds, coldOffset, coldLimit }) => {
          const hot = rows.filter((r) => (liveIds || []).includes(r.agent_session_id));
          const cold = coldLimit > 0
            ? rows.slice(coldOffset || 0, (coldOffset || 0) + coldLimit)
            : [];
          const byId = new Map();
          for (const r of hot) if (!byId.has(r.agent_session_id)) byId.set(r.agent_session_id, r);
          for (const r of cold) if (!byId.has(r.agent_session_id)) byId.set(r.agent_session_id, r);
          const now = new Date().toISOString();
          return {
            updates: [...byId.values()].map((r) => ({ agentSessionId: r.agent_session_id, jsonlPath: r.jsonl_path, fileSize: fs.statSync(r.jsonl_path).size, modifiedAt: now })),
            checked: byId.size,
            live: (liveIds || []).length,
            cold: cold.length,
            nextColdOffset: coldLimit > 0 ? (cold.length < coldLimit ? 0 : (coldOffset || 0) + coldLimit) : (coldOffset || 0),
            missing: [], errors: [],
          };
        },
        runDbOwnerOp: async (op, payload) => {
          assert.strictEqual(op, 'flushSessionMetadataUpdates');
          const entries = Array.isArray(payload?.entries) ? payload.entries : [];
          flushed.push(entries.map((e) => e.agentSessionId).sort());
          return { updated: entries.length };
        },
        parseSessionFile: () => ({}),
        getAllSessionFilesAsync: async () => [],
        encodeProjectEntry: (value) => value,
        decodeProjectEntry: (value) => value,
        sessions,
        broadcastSessionList: () => {},
        runAutoTitleGeneration: async () => {},
        healStartupTaskSessionIds: async () => {},
        sessionIntegrity: { runIntegrityCheck: () => ({}) },
        getAllSessionFiles: () => [],
        telemetry: { track: () => {} },
        syncCodingSessionModels: () => {},
      });

      const job = s._jobs.get('session-metadata-sync');

      // Tick 1: hot set only (agent-0). Idle sessions are NOT touched — that's the whole point.
      const first = await job.descriptor.run();
      assert.strictEqual(first.live, 1);
      assert.strictEqual(first.cold, 0);
      assert.strictEqual(first.updated, 1);
      assert.deepStrictEqual(flushed[0], ['agent-0']);

      // Tick 2: hot set + cold sweep (every 2nd tick) walks the first bounded page (agent-0,1),
      // deduped with the hot row. Idle agent-1 reconciles here via the throttled sweep.
      const second = await job.descriptor.run();
      assert.strictEqual(second.live, 1);
      assert.strictEqual(second.cold, 2);
      assert.deepStrictEqual(flushed[1], ['agent-0', 'agent-1']);

      await s.shutdown();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (previousLimit === undefined) delete process.env.CTM_METADATA_SYNC_ROWS_PER_RUN;
      else process.env.CTM_METADATA_SYNC_ROWS_PER_RUN = previousLimit;
      if (previousCold === undefined) delete process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS;
      else process.env.CTM_METADATA_SYNC_COLD_SWEEP_TICKS = previousCold;
    }
  });

  it('runs ghost reaper in bounded batches', async () => {
    const { Scheduler } = require('../lib/scheduler');
    const { registerSessionJobs } = require('../lib/session-jobs');
    const previousLimit = process.env.CTM_GHOST_REAPER_ROWS_PER_RUN;
    process.env.CTM_GHOST_REAPER_ROWS_PER_RUN = '2';
    const deleted = [];
    const candidateInputs = [];
    try {
      const s = new Scheduler({ tickMs: 1000 });
      registerSessionJobs(s, {
        dbModule: {
          getDb: () => { throw new Error('ghost reaper must not read the main DB'); },
          reapGhostSessions: async ({ agentIds = [] }) => {
            deleted.push(...agentIds);
            return { agentsDeleted: agentIds.length };
          },
        },
        loadGhostReaperCandidatesOffThread: async (input) => {
          candidateInputs.push(input);
          const page = candidateInputs.length === 1
            ? { agentIds: ['agent-0', 'agent-1'], agentCursor: 'agent-1', partial: true }
            : { agentIds: ['agent-2', 'agent-3'], agentCursor: 'agent-3', partial: true };
          return { tables: ['agent_sessions'], checked: 2, legacyIds: [], legacyCursor: '', ...page };
        },
        parseSessionFile: () => ({}),
        getAllSessionFilesAsync: async () => [],
        encodeProjectEntry: (value) => value,
        decodeProjectEntry: (value) => value,
        sessions: new Map(),
        broadcastSessionList: () => {},
        runAutoTitleGeneration: async () => {},
        healStartupTaskSessionIds: async () => {},
        sessionIntegrity: { runIntegrityCheck: () => ({}) },
        getAllSessionFiles: () => [],
        telemetry: { track: () => {} },
        syncCodingSessionModels: () => {},
      });

      const job = s._jobs.get('ghost-reaper');
      const first = await job.descriptor.run();
      const second = await job.descriptor.run();
      assert.strictEqual(first.checked, 2);
      assert.strictEqual(first.reaped, 2);
      assert.strictEqual(first.partial, true);
      assert.strictEqual(second.checked, 2);
      assert.strictEqual(second.reaped, 2);
      assert.deepStrictEqual(deleted, ['agent-0', 'agent-1', 'agent-2', 'agent-3']);
      assert.equal(candidateInputs[0].agentCursor, '');
      assert.equal(candidateInputs[1].agentCursor, 'agent-1');
      await s.shutdown();
    } finally {
      if (previousLimit === undefined) delete process.env.CTM_GHOST_REAPER_ROWS_PER_RUN;
      else process.env.CTM_GHOST_REAPER_ROWS_PER_RUN = previousLimit;
    }
  });
});
