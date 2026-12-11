'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');

const { Scheduler } = require('../lib/scheduler');

function makeFakeBrain() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE IF NOT EXISTS kv_store (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS scheduler_jobs (
      name TEXT PRIMARY KEY,
      last_run_at INTEGER,
      last_finished_at INTEGER,
      next_eligible_at INTEGER,
      consecutive_errors INTEGER,
      last_error TEXT,
      run_count INTEGER,
      error_count INTEGER
    );
  `);
  return {
    getDb: () => db,
    getSchedulerJobState: (name) => {
      try {
        return db.prepare('SELECT * FROM scheduler_jobs WHERE name = ?').get(name) || null;
      } catch { return null; }
    },
    persistSchedulerJobState: () => {},
    upsertSchedulerJobState: () => {},
    closeDb: () => db.close(),
  };
}

test('setModelOverride: persists to kv_store', () => {
  const brain = makeFakeBrain();
  const sch = new Scheduler({
    persistJobState: true,
    persistBrain: brain,
    minRefireGapMs: 0,
  });

  const result = sch.setModelOverride('think', { model: 'claude-sonnet-4-6' });
  assert.deepStrictEqual(result, {
    think: { model: 'claude-sonnet-4-6', modelCandidates: null },
  });

  const row = brain.getDb().prepare("SELECT value FROM kv_store WHERE key = ?").get('scheduler_model_overrides');
  assert.ok(row);
  const parsed = JSON.parse(row.value);
  assert.strictEqual(parsed.think.model, 'claude-sonnet-4-6');
  brain.closeDb();
});

test('setModelOverride: also persists modelCandidates', () => {
  const brain = makeFakeBrain();
  const sch = new Scheduler({ persistJobState: true, persistBrain: brain, minRefireGapMs: 0 });
  sch.setModelOverride('reflect', {
    model: 'claude-sonnet-4-6',
    modelCandidates: ['claude-haiku-4-5'],
  });
  const overrides = sch.getModelOverrides();
  assert.deepStrictEqual(overrides.reflect, {
    model: 'claude-sonnet-4-6',
    modelCandidates: ['claude-haiku-4-5'],
  });
  brain.closeDb();
});

test('setModelOverride: null clears existing override', () => {
  const brain = makeFakeBrain();
  const sch = new Scheduler({ persistJobState: true, persistBrain: brain, minRefireGapMs: 0 });
  sch.setModelOverride('think', { model: 'claude-sonnet-4-6' });
  assert.ok(sch.getModelOverrides().think);

  sch.setModelOverride('think', null);
  assert.strictEqual(sch.getModelOverrides().think, undefined);
  brain.closeDb();
});

test('getModelOverrides: returns empty object when none configured', () => {
  const brain = makeFakeBrain();
  const sch = new Scheduler({ persistJobState: true, persistBrain: brain, minRefireGapMs: 0 });
  assert.deepStrictEqual(sch.getModelOverrides(), {});
  brain.closeDb();
});

test('setModelOverride: throws when no persist brain', () => {
  const sch = new Scheduler({ persistJobState: false, minRefireGapMs: 0 });
  assert.throws(() => sch.setModelOverride('think', { model: 'x' }), /no persist brain/);
});

test('_readModelOverrides: cached for 1s', () => {
  const brain = makeFakeBrain();
  const sch = new Scheduler({ persistJobState: true, persistBrain: brain, minRefireGapMs: 0 });
  sch.setModelOverride('think', { model: 'a' });

  const r1 = sch._readModelOverrides();
  assert.strictEqual(r1.think.model, 'a');

  brain.getDb().prepare("UPDATE kv_store SET value = ? WHERE key = ?").run(
    JSON.stringify({ think: { model: 'b' } }),
    'scheduler_model_overrides'
  );

  const r2 = sch._readModelOverrides();
  assert.strictEqual(r2.think.model, 'a');

  sch._modelOverridesCacheAt = 0;
  const r3 = sch._readModelOverrides();
  assert.strictEqual(r3.think.model, 'b');
  brain.closeDb();
});

test('scheduled job receives modelOverride in run() context', async () => {
  const brain = makeFakeBrain();
  const sch = new Scheduler({ persistJobState: true, persistBrain: brain, minRefireGapMs: 0 });

  let received = null;
  sch.register({
    name: 'test-job',
    intervalMs: 100,
    pool: 'llm',
    run: async (ctx) => {
      received = ctx;
      return { ok: true };
    },
  });

  sch.setModelOverride('test-job', {
    model: 'claude-sonnet-4-6',
    modelCandidates: ['claude-haiku-4-5'],
  });

  const job = sch._jobs.get('test-job');
  await sch._dispatch(job);
  if (job.runPromise) await job.runPromise;

  assert.ok(received, 'run() was called');
  assert.deepStrictEqual(received.modelOverride, {
    model: 'claude-sonnet-4-6',
    modelCandidates: ['claude-haiku-4-5'],
  });
  brain.closeDb();
});

test('scheduled job receives null modelOverride when none configured', async () => {
  const brain = makeFakeBrain();
  const sch = new Scheduler({ persistJobState: true, persistBrain: brain, minRefireGapMs: 0 });

  let received = null;
  sch.register({
    name: 'no-override-job',
    intervalMs: 100,
    pool: 'llm',
    run: async (ctx) => {
      received = ctx;
      return { ok: true };
    },
  });

  const job = sch._jobs.get('no-override-job');
  await sch._dispatch(job);
  if (job.runPromise) await job.runPromise;

  assert.ok(received);
  assert.strictEqual(received.modelOverride, null);
  brain.closeDb();
});
