'use strict';

// brain/job-store.js is the ONLY writer of `jobs` / `job_runs` (migration 91). Like
// tests-integration/inbox-store.test.js, this drives the real store against a real
// SQLite handle created by the real migration DDL — no hand-copied schema, so drift
// between brain/migrations.js and the store's statements fails here.
//
// The table is created by MIGRATIONS[91] rather than brain/schema.js createTables
// (which builds ~130 sibling tables this file has no use for); the parity between the
// two DDL sites is asserted by tests-integration/migration-baseline-parity.test.js and
// tests-integration/brain.test.js's table list.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const createMigrationsModule = require('../brain/migrations.js');
const createJobStoreModule = require('../brain/job-store.js');

const noop = () => {};
// brain/migrations.js takes the seven ladder helpers brain.js owns as deps; migration
// 91 uses none of them, so noops are the honest stand-in here (the same deps object
// tests/brain-migrations-module.test.js and tests-integration/inbox-store.test.js use).
const migrations = createMigrationsModule({
  backfillChatMessageParents: noop,
  backfillDefaultBenchmarkProvidersForDb: noop,
  backfillOllamaCodingModelCapabilitiesForDb: noop,
  detectRuleHostHygiene: () => null,
  pruneUnsupportedCloudModelRegistryRowsForDb: noop,
  sweepModelRegistryAnomalies: noop,
  ensureMemorySourceUniqueIndex: noop,
});

const NOW = Date.parse('2026-10-17T09:00:00Z');

let db;
let store;

function count(sql, ...params) {
  return db.prepare(sql).get(...params).n;
}

function codeOf(fn) {
  try { fn(); } catch (error) { return error.code; }
  return null;
}

function spec(overrides = {}) {
  return {
    name: 'nightly-notes',
    action_kind: 'prompt',
    prompt: 'Summarize the day.',
    trigger_kind: 'interval',
    trigger_spec: 'every 1h',
    ...overrides,
  };
}

before(() => {
  db = new Database(':memory:');
  migrations.MIGRATIONS[91](db);
  store = createJobStoreModule({ getDb: () => db });
});

after(() => { db.close(); });

beforeEach(() => {
  db.exec('DELETE FROM job_runs');
  db.exec('DELETE FROM jobs');
});

describe('job-store createJob / updateJob / deleteJob', () => {
  it('creates a job with a job_ id and a materialized next_run_at_ms', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    assert.match(job.id, /^job_[0-9a-f]{16}$/);
    assert.equal(job.enabled, 1);
    assert.equal(job.trigger_kind, 'interval');
    assert.equal(job.next_run_at_ms, NOW + 3_600_000);
    assert.equal(job.consecutive_failures, 0);
    assert.equal(job.source, 'user');
    assert.equal(job.delivery, 'inbox');
    assert.equal(count('SELECT COUNT(*) AS n FROM jobs'), 1);
  });

  it('refuses an invalid spec with an invalid_job code and stores nothing', () => {
    assert.equal(codeOf(() => store.createJob(spec({ name: '  ' }), { now: () => NOW })), 'invalid_job');
    assert.equal(codeOf(() => store.createJob(spec({ prompt: null }), { now: () => NOW })), 'invalid_job', 'prompt is required for action_kind=prompt');
    assert.equal(codeOf(() => store.createJob(spec({ action_kind: 'skill', action_ref: null, prompt: null }), { now: () => NOW })), 'invalid_job', 'action_ref is required for skill');
    assert.equal(codeOf(() => store.createJob(spec({ trigger_kind: 'nope' }), { now: () => NOW })), 'invalid_job');
    assert.equal(codeOf(() => store.createJob(spec({ trigger_spec: 'not a schedule' }), { now: () => NOW })), 'invalid_job');
    assert.equal(codeOf(() => store.createJob(spec({ trigger_kind: 'interval', trigger_spec: 'at 09:00' }), { now: () => NOW })), 'invalid_job', 'calendar spec on an interval kind');
    assert.equal(codeOf(() => store.createJob(spec({ delivery: 'email' }), { now: () => NOW })), 'invalid_job');
    assert.equal(count('SELECT COUNT(*) AS n FROM jobs'), 0, 'a rejected create stores nothing');
  });

  it('clamps timeout_ms to the 600000 ceiling', () => {
    const job = store.createJob(spec({ timeout_ms: 9_999_999 }), { now: () => NOW });
    assert.equal(job.timeout_ms, 600_000);
    const floor = store.createJob(spec({ name: 'floor', timeout_ms: 5 }), { now: () => NOW });
    assert.equal(floor.timeout_ms, 1_000, 'the floor keeps a job from being guaranteed to abort');
  });

  it('updateJob patches only the keys sent, and re-enabling clears the failure state', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    store.startRun(job.id, { now: NOW - 1000 });
    store.finishRun(db.prepare('SELECT id FROM job_runs LIMIT 1').get().id, { status: 'failed', errorClass: 'internal', now: NOW });
    store.updateJob(job.id, { enabled: 0 }, { now: NOW });
    const paused = store.getJob(job.id);
    assert.equal(paused.enabled, 0);
    assert.equal(paused.paused_reason, 'user');
    assert.equal(paused.consecutive_failures, 1);
    assert.equal(paused.name, 'nightly-notes', 'unsent keys are untouched');

    const reenabled = store.updateJob(job.id, { enabled: 1 }, { now: NOW });
    assert.equal(reenabled.enabled, 1);
    assert.equal(reenabled.paused_reason, null);
    assert.equal(reenabled.consecutive_failures, 0);
    assert.equal(reenabled.probe_attempts, 0);
    assert.equal(reenabled.next_run_at_ms, NOW + 3_600_000, 'a re-enabled job is scheduled again');
  });

  it('listJobs carries each job\'s last_run summary', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    assert.equal(store.listJobs()[0].last_run, null);
    const run = store.startRun(job.id, { now: NOW });
    store.finishRun(run.id, { status: 'succeeded', resultText: 'done', now: NOW + 10 });
    const [listed] = store.listJobs();
    assert.equal(listed.last_run.id, run.id);
    assert.equal(listed.last_run.status, 'succeeded');
    assert.equal(store.listJobs({ includeDisabled: false }).length, 1, 'enabled jobs are listed');
    store.updateJob(job.id, { enabled: 0 }, { now: NOW });
    assert.equal(store.listJobs({ includeDisabled: false }).length, 0);
  });

  it('deleteJob removes the job and its runs', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    store.startRun(job.id, { now: NOW });
    assert.equal(store.deleteJob(job.id), true);
    assert.equal(store.deleteJob(job.id), false);
    assert.equal(count('SELECT COUNT(*) AS n FROM job_runs'), 0);
  });

  it('deleteJob refuses a system job (it is re-seeded every boot; disable it instead)', () => {
    const job = store.createJob({ ...spec(), source: 'system' }, { now: () => NOW });
    assert.throws(() => store.deleteJob(job.id), (err) => err.code === 'invalid_job');
    assert.ok(store.getJob(job.id), 'the system job is still there');
  });
});

describe('job-store startRun / finishRun', () => {
  it('writes the run row BEFORE the work starts, with status running', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    const run = store.startRun(job.id, { trigger: 'schedule', now: NOW });
    assert.match(run.id, /^run_[0-9a-f]{16}$/);
    assert.equal(run.status, 'running');
    assert.equal(run.finished_at_ms, null);
    assert.equal(db.prepare('SELECT status FROM job_runs WHERE id = ?').get(run.id).status, 'running');
  });

  it('refuses an unknown trigger and an unknown job', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    assert.equal(codeOf(() => store.startRun(job.id, { trigger: 'whenever', now: NOW })), 'invalid_run');
    assert.equal(codeOf(() => store.startRun('job_missing', { now: NOW })), 'invalid_run');
  });

  it('a success records last_ok_at_ms, resets the streak, and truncates result_text to 16000', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    const first = store.startRun(job.id, { now: NOW });
    store.finishRun(first.id, { status: 'failed', errorClass: 'internal', now: NOW });
    assert.equal(store.getJob(job.id).consecutive_failures, 1);

    const second = store.startRun(job.id, { now: NOW + 1000 });
    const long = 'x'.repeat(20_000);
    const { run, job: updated } = store.finishRun(second.id, { status: 'succeeded', resultText: long, now: NOW + 2000 });
    assert.equal(run.status, 'succeeded');
    assert.equal(run.result_text.length, 16_000);
    assert.equal(updated.consecutive_failures, 0);
    assert.equal(updated.last_ok_at_ms, NOW + 2000);
    assert.equal(updated.last_run_at_ms, NOW + 2000);
    assert.equal(updated.next_run_at_ms, NOW + 2000 + 3_600_000, 'the next occurrence is computed from now, never replayed');
  });

  it('the 10th consecutive failure flips the job into auto-pause exactly once', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    let updated = null;
    for (let i = 1; i <= 10; i += 1) {
      const run = store.startRun(job.id, { now: NOW + i });
      updated = store.finishRun(run.id, { status: 'failed', errorClass: 'internal', now: NOW + i }).job;
      assert.equal(updated.consecutive_failures, i);
      if (i < 10) assert.equal(updated.enabled, 1, `still enabled after ${i} failure(s)`);
    }
    assert.equal(updated.enabled, 0);
    assert.equal(updated.paused_reason, 'auto_disabled');
    assert.equal(updated.paused_at_ms, NOW + 10);
  });

  it('a successful run closes the breaker: re-enabled with a full reset', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    for (let i = 0; i < 10; i += 1) {
      const run = store.startRun(job.id, { now: NOW + i });
      store.finishRun(run.id, { status: 'failed', errorClass: 'internal', now: NOW + i });
    }
    assert.equal(store.getJob(job.id).enabled, 0);
    const probe = store.startRun(job.id, { trigger: 'probe', now: NOW + 100 });
    const { job: healed } = store.finishRun(probe.id, { status: 'succeeded', now: NOW + 100 });
    assert.equal(healed.enabled, 1);
    assert.equal(healed.paused_reason, null);
    assert.equal(healed.consecutive_failures, 0);
    assert.equal(healed.probe_attempts, 0);
  });

  it('a failed PROBE advances probe_attempts instead of the failure streak', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    for (let i = 0; i < 10; i += 1) {
      const run = store.startRun(job.id, { now: NOW + i });
      store.finishRun(run.id, { status: 'failed', errorClass: 'internal', now: NOW + i });
    }
    let updated = null;
    for (let i = 1; i <= 3; i += 1) {
      const probe = store.startRun(job.id, { trigger: 'probe', now: NOW + 1000 * i });
      updated = store.finishRun(probe.id, { status: 'failed', errorClass: 'internal', now: NOW + 1000 * i }).job;
    }
    assert.equal(updated.probe_attempts, 3);
    assert.equal(updated.consecutive_failures, 10, 'a probe never extends the streak');
    assert.equal(updated.last_probe_at_ms, NOW + 3000);
  });

  it('a `once` job is switched off after its run', () => {
    const job = store.createJob(spec({
      name: 'one-shot',
      trigger_kind: 'once',
      trigger_spec: new Date(NOW + 60_000).toISOString(),
    }), { now: () => NOW });
    assert.equal(job.enabled, 1);
    const run = store.startRun(job.id, { now: NOW + 60_000 });
    const { job: updated } = store.finishRun(run.id, { status: 'succeeded', now: NOW + 60_000 });
    assert.equal(updated.enabled, 0);
  });

  it('a SKIPPED `once` job is not consumed — still enabled with its next_run_at_ms', () => {
    const job = store.createJob(spec({
      name: 'once-skipped',
      trigger_kind: 'once',
      trigger_spec: new Date(NOW + 60_000).toISOString(),
    }), { now: () => NOW });
    assert.equal(job.enabled, 1);
    assert.equal(job.next_run_at_ms, NOW + 60_000);

    const run = store.startRun(job.id, { now: NOW + 30_000 });
    const { job: updated, run: finished } = store.finishRun(run.id, {
      status: 'skipped', errorClass: 'connection_disabled', now: NOW + 30_000,
    });

    assert.equal(finished.status, 'skipped');
    assert.equal(updated.enabled, 1, 'a skip does not consume the once job');
    assert.equal(updated.next_run_at_ms, NOW + 60_000, 'and its instant is left as it was');
    assert.equal(updated.consecutive_failures, 0, 'a skip is not a failure');
  });

  it('a non-skipped `once` job (succeeded or failed) is still switched off', () => {
    for (const status of ['succeeded', 'failed']) {
      const job = store.createJob(spec({
        name: `once-${status}`,
        trigger_kind: 'once',
        trigger_spec: new Date(NOW + 60_000).toISOString(),
      }), { now: () => NOW });
      const run = store.startRun(job.id, { now: NOW + 60_000 });
      const { job: updated } = store.finishRun(run.id, {
        status, ...(status === 'failed' ? { errorClass: 'internal' } : {}), now: NOW + 60_000,
      });
      assert.equal(updated.enabled, 0, `a ${status} once job is consumed`);
      assert.equal(updated.next_run_at_ms, null, `a ${status} once job has no next occurrence`);
    }
  });

  it('markLostRuns turns a stranded running run into lost, and does NOT count it as a failure', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    const run = store.startRun(job.id, { now: NOW });
    assert.equal(store.getJob(job.id).consecutive_failures, 0);

    const lost = store.markLostRuns({ now: NOW + 60_000 });
    assert.equal(lost, 1);
    const stranded = store.getJobRun(run.id);
    assert.equal(stranded.status, 'lost');
    assert.equal(stranded.finished_at_ms, NOW + 60_000);
    const after = store.getJob(job.id);
    assert.equal(after.consecutive_failures, 0, 'a lost run is not a failed run');
    assert.equal(after.enabled, 1);
    assert.equal(store.markLostRuns({ now: NOW + 120_000 }), 0, 'nothing left to mark');
  });
});

describe('job-store retention', () => {
  it('pruneRuns keeps the newest N per job and listSurvivingRunIds reports them', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    for (let i = 0; i < 5; i += 1) {
      const run = store.startRun(job.id, { now: NOW + i });
      store.finishRun(run.id, { status: 'succeeded', now: NOW + i });
    }
    assert.equal(store.pruneRuns({ keep: 2 }), 3);
    const surviving = store.listSurvivingRunIds({ keep: 2 });
    assert.equal(surviving.length, 2);
    assert.deepEqual(
      store.listJobRuns(job.id, { limit: 10 }).map((run) => run.id),
      surviving,
      'the list and the retention keep-set agree',
    );
  });

  it('listJobRuns is bounded and newest-first', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    for (let i = 0; i < 4; i += 1) {
      const run = store.startRun(job.id, { now: NOW + i });
      store.finishRun(run.id, { status: 'succeeded', now: NOW + i });
    }
    const runs = store.listJobRuns(job.id, { limit: 2 });
    assert.equal(runs.length, 2);
    assert.equal(runs[0].started_at_ms, NOW + 3);
    assert.equal(runs[1].started_at_ms, NOW + 2);
  });
});

describe('job-store migration idempotence', () => {
  it('re-running MIGRATIONS[91] over the same handle changes nothing', () => {
    const job = store.createJob(spec(), { now: () => NOW });
    const before = db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id);
    migrations.MIGRATIONS[91](db);
    migrations.MIGRATIONS[91](db);
    const after = db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id);
    assert.deepEqual(after, before);
    assert.equal(count('SELECT COUNT(*) AS n FROM jobs'), 1);
  });
});
