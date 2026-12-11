'use strict';

// workers/brain-owner-worker.js wraps upsertSchedulerJobStates in a
// single transaction (behaviour-preserving, no flag). brain.js's
// upsertSchedulerJobState uses INSERT ... RETURNING updated_at instead of a
// redundant trailing SELECT. These tests cover:
//   1. the RETURNING value is consistent with what a follow-up read sees.
//   2. a mid-batch failure rolls back the *entire* batch (atomic flush).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { BrainOwnerWorkerClient } = require('../lib/brain-owner-worker-client');

const REAL_WORKER_PATH = path.resolve(__dirname, '..', 'workers', 'brain-owner-worker.js');

function freshDataDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function loadBrain(dataDir, dbPath) {
  const previousDataDir = process.env.MEMDA_DATA_DIR;
  const previousAllowEmbedded = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  process.env.MEMDA_DATA_DIR = dataDir;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  delete require.cache[require.resolve('../brain.js')];
  const brain = require('../brain.js');
  brain.initDb(dbPath);
  return {
    brain,
    restore() {
      try { brain.closeDb(true); } catch {}
      delete require.cache[require.resolve('../brain.js')];
      if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
      else process.env.MEMDA_DATA_DIR = previousDataDir;
      if (previousAllowEmbedded === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
      else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousAllowEmbedded;
    },
  };
}

test('upsertSchedulerJobState RETURNING updated_at matches a follow-up read', () => {
  const dataDir = freshDataDir('memda-scheduler-state-returning-');
  const dbPath = path.join(dataDir, 'brain.db');
  const { brain, restore } = loadBrain(dataDir, dbPath);
  try {
    brain.upsertSchedulerJobState({
      job_name: 'think',
      last_run_at: 100,
      last_finished_at: 120,
      next_eligible_at: 220,
      run_count: 2,
      error_count: 0,
    });

    const raw = brain.getDb().prepare(
      'SELECT updated_at FROM scheduler_job_state WHERE job_name = ?'
    ).get('think');
    const readBack = brain.getSchedulerJobState('think');

    assert.ok(raw && raw.updated_at, 'row should have an updated_at after upsert');
    assert.equal(readBack.updated_at, raw.updated_at, 'follow-up read must match the persisted row');

    // Update again; RETURNING must reflect the new row, not a stale value.
    brain.upsertSchedulerJobState({
      job_name: 'think',
      last_run_at: 200,
      last_finished_at: 230,
      next_eligible_at: 330,
      run_count: 3,
      error_count: 0,
    });
    const raw2 = brain.getDb().prepare(
      'SELECT updated_at, run_count FROM scheduler_job_state WHERE job_name = ?'
    ).get('think');
    assert.equal(raw2.run_count, 3);
    const readBack2 = brain.getSchedulerJobState('think');
    assert.equal(readBack2.updated_at, raw2.updated_at);
  } finally {
    restore();
  }
});

test('upsertSchedulerJobStates flush is atomic: a mid-batch error rolls back the whole batch', async () => {
  const dataDir = freshDataDir('memda-scheduler-state-atomic-');
  const dbPath = path.join(dataDir, 'brain.db');
  const client = new BrainOwnerWorkerClient({
    dbPath,
    workerPath: REAL_WORKER_PATH,
    requestTimeoutMs: 0, // real owner: no request timer (production default is 30 s; a short timer races host load)
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    await assert.rejects(
      client.upsertSchedulerJobStates([
        { job_name: 'think', last_run_at: 100, last_finished_at: 120, next_eligible_at: 220, run_count: 2 },
        { job_name: 'tasks', last_run_at: 200, last_finished_at: 230, next_eligible_at: 330, run_count: 1 },
        // Missing job_name -> brain.upsertSchedulerJobState throws mid-batch,
        // which must roll back the whole transaction (including 'think'/'tasks' above).
        { last_run_at: 300, run_count: 9 },
      ]),
    );
    await client.close();

    const { brain, restore } = loadBrain(dataDir, dbPath);
    try {
      assert.equal(brain.getSchedulerJobState('think'), null, 'partial batch write must be rolled back');
      assert.equal(brain.getSchedulerJobState('tasks'), null, 'partial batch write must be rolled back');
    } finally {
      restore();
    }
  } finally {
    try { await client.close(); } catch {}
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('upsertSchedulerJobStates flush persists every row in a clean batch (no partial commits)', async () => {
  const dataDir = freshDataDir('memda-scheduler-state-batch-ok-');
  const dbPath = path.join(dataDir, 'brain.db');
  const client = new BrainOwnerWorkerClient({
    dbPath,
    workerPath: REAL_WORKER_PATH,
    requestTimeoutMs: 0, // real owner: no request timer
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const jobs = Array.from({ length: 20 }, (_, i) => ({
      job_name: `job-${i}`,
      last_run_at: i,
      last_finished_at: i + 1,
      next_eligible_at: i + 2,
      run_count: i,
      error_count: 0,
    }));
    const result = await client.upsertSchedulerJobStates(jobs);
    assert.equal(result.count, 20);
    await client.close();

    const { brain, restore } = loadBrain(dataDir, dbPath);
    try {
      for (let i = 0; i < 20; i++) {
        const state = brain.getSchedulerJobState(`job-${i}`);
        assert.ok(state, `job-${i} should be persisted`);
        assert.equal(state.run_count, i);
      }
    } finally {
      restore();
    }
  } finally {
    try { await client.close(); } catch {}
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
