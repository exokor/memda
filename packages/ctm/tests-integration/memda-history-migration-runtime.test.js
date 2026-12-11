'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createMemdaHistoryMigrationRuntime,
  enrichMemdaHistoryMigrationObservations,
  listMemdaHistoryMigrationJobs,
} = require('../lib/memda-history-migration-runtime');

function rowsHandle(rows) {
  return {
    prepare(sql) {
      assert.match(sql, /FROM agent_sessions/);
      return { all: () => rows };
    },
  };
}

test('runtime inventories one job per Memda CTM session and prioritizes active sessions', async () => {
  const rows = [
    { ctm_session_id: 'old', agent_session_id: 'a-old', jsonl_path: '/old', project_path: '/p', modified_at: 10 },
    { ctm_session_id: 'open', agent_session_id: 'a-open-1', jsonl_path: '/open-old', project_path: '/p', modified_at: 20 },
    { ctm_session_id: 'open', agent_session_id: 'a-open-2', jsonl_path: '/open-new', project_path: '/p', modified_at: 30 },
  ];
  const jobs = listMemdaHistoryMigrationJobs(rowsHandle(rows), {
    isAttached: (sessionId) => sessionId === 'open',
  });
  assert.equal(Array.isArray(jobs), true, 'DB-owner inventory query must not await filesystem I/O');
  assert.deepEqual(jobs.map((job) => [job.sessionId, job.filePath, job.priority]), [
    ['open', '/open-new', 0],
    ['old', '/old', 20],
  ]);

  const imports = [];
  let lockReleased = 0;
  const runtime = createMemdaHistoryMigrationRuntime({
    dbModule: { dbFor: () => rowsHandle(rows), getDbPath: () => '/tmp/runtime.db' },
    importSessionFile: async (...args) => {
      imports.push(args);
      return { state: 'active', hasMore: false };
    },
    projectEntry: '__memda__',
    isAttached: (sessionId) => sessionId === 'open',
    isPaused: () => ({ paused: false }),
    acquireLock: (dbPath) => {
      assert.equal(dbPath, '/tmp/runtime.db');
      return { release: () => { lockReleased += 1; } };
    },
    autoSchedule: false,
  });
  assert.equal((await runtime.start()).queued, 2);
  await runtime.runNow();
  assert.deepEqual(imports[0], [
    '/open-new', '/p', '__memda__',
    {
      returnDetails: true,
      transcriptMaxBytes: 2 * 1024 * 1024,
      memdaSessionId: 'open',
    },
  ]);
  runtime.close();
  runtime.close();
  assert.equal(lockReleased, 1);
});

test('runtime inventory observations change when a Memda source grows', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-migration-observation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'source.jsonl');
  fs.writeFileSync(filePath, 'one\n');
  const rows = [{
    ctm_session_id: 'observed', agent_session_id: 'agent-observed',
    jsonl_path: filePath, project_path: dir, modified_at: 1,
  }];

  const before = (await enrichMemdaHistoryMigrationObservations(
    listMemdaHistoryMigrationJobs(rowsHandle(rows)),
  ))[0];
  fs.appendFileSync(filePath, 'two\n');
  const after = (await enrichMemdaHistoryMigrationObservations(
    listMemdaHistoryMigrationJobs(rowsHandle(rows)),
  ))[0];
  assert.equal(before.observationErrorCode, '');
  assert.equal(after.observationErrorCode, '');
  assert.ok(after.observedSize > before.observedSize);
  assert.ok(after.observedMtimeMs >= before.observedMtimeMs);

  fs.unlinkSync(filePath);
  const missing = (await enrichMemdaHistoryMigrationObservations(
    listMemdaHistoryMigrationJobs(rowsHandle(rows)),
  ))[0];
  assert.equal(missing.observationErrorCode, 'ENOENT');
  assert.equal(missing.observedSize, 0);
  assert.equal(missing.observedMtimeMs, 0);

  fs.writeFileSync(filePath, 'restored\n');
  const restored = (await enrichMemdaHistoryMigrationObservations(
    listMemdaHistoryMigrationJobs(rowsHandle(rows)),
  ))[0];
  assert.equal(restored.observationErrorCode, '');
  assert.ok(restored.observedSize > 0);
});

test('filesystem observation enrichment is outside the query and concurrency-bounded', async () => {
  const jobs = Array.from({ length: 17 }, (_, index) => ({
    sessionId: `s-${index}`, filePath: `/source-${index}`, priority: 20, modifiedAt: index,
  }));
  let active = 0;
  let maxActive = 0;
  const enriched = await enrichMemdaHistoryMigrationObservations(jobs, {
    concurrency: 4,
    statFile: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return { size: 12, mtimeMs: 34 };
    },
  });
  assert.equal(enriched.length, jobs.length);
  assert.ok(maxActive > 1);
  assert.ok(maxActive <= 4, `stat concurrency exceeded bound: ${maxActive}`);
  assert.ok(enriched.every((job) => job.observedSize === 12 && job.observedMtimeMs === 34));
});

test('runtime pause policy is surfaced without opening the writer', async () => {
  let imported = 0;
  const runtime = createMemdaHistoryMigrationRuntime({
    dbModule: { dbFor: () => rowsHandle([
      { ctm_session_id: 's', agent_session_id: 'a', jsonl_path: '/s', project_path: '', modified_at: 1 },
    ]) },
    importSessionFile: async () => { imported += 1; },
    projectEntry: '__memda__',
    isPaused: () => ({ paused: true, reason: 'restore' }),
    autoSchedule: false,
  });
  await runtime.start();
  // `stalledMs` is how long this pause has been in force. It exists because a
  // pause used to be indistinguishable from "nothing to do": a machine parked
  // above the swap threshold pauses on every pass forever, and the elapsed time
  // is the only thing that separates a momentary pause from a history outage.
  const paused = await runtime.runNow();
  assert.equal(paused.action, 'paused');
  assert.equal(paused.reason, 'restore');
  assert.equal(typeof paused.stalledMs, 'number');
  assert.equal(imported, 0);
  runtime.close();
});

test('server runtime performs inventory and migration through the DB-owner operation boundary', async () => {
  const calls = [];
  const runtime = createMemdaHistoryMigrationRuntime({
    dbModule: {
      dbFor() { throw new Error('main-thread dbFor must not be used'); },
      getDbPath: () => '/tmp/runtime-owner.db',
    },
    importSessionFile() { throw new Error('main-thread importer must not be used'); },
    runDbOwnerOp: async (op, payload) => {
      calls.push([op, payload]);
      if (op === 'listMemdaHistoryMigrationJobs') {
        return [{
          sessionId: 'owned', sourceId: 'memda:owned', filePath: '/owned',
          projectPath: '/project', modifiedAt: 1, priority: 0,
        }];
      }
      if (op === 'runMemdaHistoryMigrationStep') {
        return { state: 'active', hasMore: false };
      }
      throw new Error(`unexpected op ${op}`);
    },
    projectEntry: '__memda__',
    isAttached: (sessionId) => sessionId === 'owned',
    listAttachedSessionIds: () => ['owned'],
    statFile: async () => ({ size: 123, mtimeMs: 456 }),
    acquireLock: () => ({ release() {} }),
    autoSchedule: false,
  });

  assert.equal((await runtime.start()).queued, 1);
  await runtime.runNow();
  assert.deepEqual(calls, [
    ['listMemdaHistoryMigrationJobs', { attachedSessionIds: ['owned'] }],
    ['runMemdaHistoryMigrationStep', {
      sessionId: 'owned',
      filePath: '/owned',
      projectPath: '/project',
      projectEntry: '__memda__',
      transcriptMaxBytes: 2 * 1024 * 1024,
    }],
  ]);
  runtime.close();
});
