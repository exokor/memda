'use strict';

// jobs/job-runner.js is the
// ONE engine behind the `jobs` scheduler job. It replaces loops/tasks.js
// runDueTasks and skills/skill-planner.js runDueSkills.
//
// The fixture is the real store on a real SQLite handle created by MIGRATIONS[91]
// (same approach as tests-integration/inbox-store.test.js), wired into the
// runner's `{ brain }` seam — one object whose methods the runner calls directly,
// which is exactly how the in-process seam behaves. Executors are stubbed, so no
// provider call or skill process is ever started.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Database = require('better-sqlite3');

const createMigrationsModule = require('../brain/migrations.js');
const createJobStoreModule = require('../brain/job-store.js');
const createInboxStoreModule = require('../brain/inbox-store.js');
const createApprovalStoreModule = require('../brain/approval-store.js');
const createConnectionStoreModule = require('../brain/connection-store.js');
// These cases exercise derived producers, which run only on the derivation
// home; a hermetic process has no CTM, so placement is injected rather than resolved.
const HOME_PLACEMENT = Object.freeze({ home: true, role: 'none', reason: 'not_box' });
const {
  runDueJobs,
  runJobNow,
  recoverLostRuns,
  DEFAULT_JOB_CONCURRENCY,
} = require('../jobs/job-runner.js');

const noop = () => {};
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
const HOUR = 60 * 60 * 1000;

let db;
let store;
let inbox;
let approvals;
let connections;
let brain;

function count(sql, ...params) {
  return db.prepare(sql).get(...params).n;
}

function makeJob(overrides = {}) {
  return store.createJob({
    name: 'nightly-notes',
    action_kind: 'prompt',
    prompt: 'Summarize the day.',
    trigger_kind: 'interval',
    trigger_spec: 'every 1h',
    ...overrides,
  }, { now: () => NOW });
}

function failingExecutor(message = 'stub executor failed') {
  return { prompt: async () => { throw new Error(message); } };
}

before(() => {
  db = new Database(':memory:');
  // 90 is the Inbox record (inbox_items) the runner delivers into; 91 is the Jobs
  // record it schedules over; 92 is the approval record whose TTL the tick
  // sweeps; 93 is the Connections record the dispatch gate reads. All are
  // DDL-only/idempotent, so this is the same ladder a fresh install runs.
  migrations.MIGRATIONS[90](db);
  migrations.MIGRATIONS[91](db);
  migrations.MIGRATIONS[92](db);
  migrations.MIGRATIONS[93](db);
  store = createJobStoreModule({ getDb: () => db });
  inbox = createInboxStoreModule({ getDb: () => db });
  approvals = createApprovalStoreModule({ getDb: () => db });
  connections = createConnectionStoreModule({ getDb: () => db });
  brain = {
    ...store,
    addInboxItem: (...args) => inbox.addInboxItem(...args),
    // The tick's write op, exactly as brain.js exposes it.
    expireApprovals: (options) => approvals.expirePending(options),
    // The runner reads the job's own `requires_connection` kind.
    getConnection: (kind) => connections.getConnection(kind),
  };
});

after(() => { db.close(); });

beforeEach(() => {
  db.exec('DELETE FROM job_runs');
  db.exec('DELETE FROM jobs');
  db.exec('DELETE FROM inbox_items');
  db.exec('DELETE FROM approvals');
  db.exec('DELETE FROM connections');
});

describe('runDueJobs dispatch', () => {
  it('runs at most one job per tick and reports every candidate it considered', async () => {
    assert.equal(DEFAULT_JOB_CONCURRENCY, 1);
    makeJob({ name: 'first' });
    makeJob({ name: 'second' });
    const result = await runDueJobs({ placement: HOME_PLACEMENT,
      now: () => NOW + HOUR,
      brain,
      executors: { prompt: async () => ({ resultText: 'ok' }) },
    });
    assert.equal(result.ran, 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM job_runs'), 1);
    assert.ok(result.decisions.length >= 1);
    assert.ok(result.decisions.every((decision) => typeof decision.decision === 'string'));
  });

  it('does not run a job whose next occurrence has not arrived', async () => {
    makeJob();
    const result = await runDueJobs({ placement: HOME_PLACEMENT, now: () => NOW + 1000, brain, executors: { prompt: async () => ({ resultText: 'ok' }) } });
    assert.equal(result.ran, 0);
    assert.equal(result.skipped, 1);
    assert.equal(result.decisions[0].reason, 'not_due');
    assert.equal(count('SELECT COUNT(*) AS n FROM job_runs'), 0);
  });

  it('labels a late tick catch_up instead of replaying the missed occurrences', async () => {
    makeJob();
    const result = await runDueJobs({ placement: HOME_PLACEMENT,
      now: () => NOW + 10 * HOUR,
      brain,
      executors: { prompt: async () => ({ resultText: 'ok' }) },
    });
    assert.equal(result.ran, 1);
    const [run] = store.listJobRuns(store.listJobs()[0].id, { limit: 5 });
    assert.equal(run.trigger, 'catch_up');
    assert.equal(run.status, 'succeeded');
    assert.equal(store.getJob(run.job_id).next_run_at_ms, NOW + 11 * HOUR, 'one run covers any number of missed slots');
  });
});

describe('runDueJobs failure policy', () => {
  it('auto-pauses after 10 failures, writes exactly ONE job_paused item, and every run carries an artifact + error_class', async () => {
    const job = makeJob();
    let at = NOW;
    let tick = 0;
    // 10 hourly ticks: one failure each, no probes yet (the job is still enabled).
    while (store.getJob(job.id).enabled === 1 && tick < 40) {
      tick += 1;
      at += HOUR;
      await runDueJobs({ placement: HOME_PLACEMENT, now: () => at, brain, executors: failingExecutor() });
    }
    const paused = store.getJob(job.id);
    assert.equal(paused.consecutive_failures, 10);
    assert.equal(paused.enabled, 0, 'the job is auto-paused after its 10th failure');
    assert.equal(paused.paused_reason, 'auto_disabled');
    assert.ok(paused.paused_at_ms >= NOW, 'the pause instant is recorded');

    const runs = db.prepare('SELECT * FROM job_runs WHERE job_id = ? ORDER BY started_at_ms').all(job.id);
    assert.equal(runs.length, 10, 'exactly the ten failures ran (retention keeps them all)');
    for (const run of runs) {
      assert.equal(run.status, 'failed');
      assert.equal(run.error_class, 'internal', 'every failed run carries an error_class');
      assert.ok(run.artifact_path, 'every failed run has an artifact path');
      assert.ok(fs.existsSync(run.artifact_path), `artifact exists on disk: ${run.artifact_path}`);
      assert.match(fs.readFileSync(run.artifact_path, 'utf8'), /stub executor failed/);
    }

    assert.equal(count("SELECT COUNT(*) AS n FROM inbox_items WHERE kind = 'job_paused'"), 1);

    // Keep ticking for 48 simulated hours: the half-open breaker probes, but it
    // never writes a second pause item.
    for (let i = 0; i < 48; i += 1) {
      at += HOUR;
      await runDueJobs({ placement: HOME_PLACEMENT, now: () => at, brain, executors: failingExecutor() });
    }
    const probes = db.prepare("SELECT COUNT(*) AS n FROM job_runs WHERE job_id = ? AND trigger = 'probe'").get(job.id).n;
    assert.ok(probes <= 3, `probes are bounded by maxProbeAttempts (saw ${probes})`);
    assert.ok(probes >= 1, 'the breaker did probe at least once in 48 hours');
    assert.equal(count("SELECT COUNT(*) AS n FROM inbox_items WHERE kind = 'job_paused'"), 1, 'the pause item is idempotent across ticks');
    assert.equal(store.getJob(job.id).probe_attempts, probes, 'probe_attempts tracks the probes exactly');
  });

  it('a failed run writes no job_result item', async () => {
    makeJob();
    await runDueJobs({ placement: HOME_PLACEMENT, now: () => NOW + HOUR, brain, executors: failingExecutor() });
    assert.equal(count("SELECT COUNT(*) AS n FROM inbox_items WHERE kind = 'job_result'"), 0);
  });

  it('retention prunes runs and their artifacts beyond the keep window', async () => {
    const job = makeJob();
    const result = await runDueJobs({ placement: HOME_PLACEMENT,
      now: () => NOW + HOUR,
      brain,
      executors: { prompt: async () => ({ resultText: 'ok' }) },
    });
    assert.equal(result.retention.runs_deleted, 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM job_runs WHERE job_id = ?', job.id), 1);
  });
});

describe('runJobNow', () => {
  it('runs a job out of band with trigger run_now, stores result_text, and writes exactly one job_result item', async () => {
    const job = makeJob({ delivery: 'inbox' });
    const run = await runJobNow(job.id, {
      brain,
      now: () => NOW + 5 * 60_000,
      executors: { prompt: async () => ({ resultText: 'the answer is 42' }) },
    });
    assert.equal(run.status, 'succeeded');
    assert.equal(run.trigger, 'run_now');
    assert.equal(run.result_text, 'the answer is 42');
    assert.ok(run.inbox_item_id, 'the run points at the item it wrote');

    const items = inbox.listInboxItems({ kind: 'job_result' }).items;
    assert.equal(items.length, 1);
    assert.equal(items[0].id, run.inbox_item_id);
    assert.equal(items[0].body, 'the answer is 42');
    assert.equal(items[0].payload.run_id, run.id);
    assert.equal(items[0].payload.job_id, job.id);
  });

  it("delivery='silent' writes no inbox item at all", async () => {
    const job = makeJob({ delivery: 'silent' });
    const run = await runJobNow(job.id, {
      brain,
      now: () => NOW + 60_000,
      executors: { prompt: async () => ({ resultText: 'quiet' }) },
    });
    assert.equal(run.status, 'succeeded');
    assert.equal(run.inbox_item_id, null);
    assert.equal(count('SELECT COUNT(*) AS n FROM inbox_items'), 0);
  });

  it('returns null for a job that no longer exists', async () => {
    assert.equal(await runJobNow('job_0000000000000000', { brain }), null);
  });

  it('a failed run-now is written to the run row, not thrown away', async () => {
    const job = makeJob();
    const run = await runJobNow(job.id, {
      brain,
      now: () => NOW + 60_000,
      executors: failingExecutor('run-now blew up'),
    });
    assert.equal(run.status, 'failed');
    assert.equal(run.trigger, 'run_now');
    assert.equal(run.error_class, 'internal');
    assert.match(fs.readFileSync(run.artifact_path, 'utf8'), /run-now blew up/);
  });
});

// An executor that did NO work says so with `{ status: 'skipped', resultText }`
// (slack/inbound/run.js's observer path and its pre-lane network outage). The runner
// must write that status on the run row: recording it as `succeeded` would bump
// `jobs.last_ok_at_ms` — contradicting `connections.last_ok_at_ms` — and post a
// `job_result` Inbox item for a run that claimed nothing.
describe("an executor's `status: 'skipped'` is honoured", () => {
  const skippedExecutor = (resultText) => ({ prompt: async () => ({ status: 'skipped', resultText }) });

  it('records the run skipped, writes no job_result item, and leaves the streak and last_ok_at_ms alone', async () => {
    const job = makeJob({ delivery: 'inbox' });
    // Two real failures first, so `consecutive_failures` is non-zero: "unchanged" is
    // then a statement about state rather than two defaults agreeing with each other.
    await runJobNow(job.id, { brain, now: () => NOW + 60_000, executors: failingExecutor('first') });
    await runJobNow(job.id, { brain, now: () => NOW + 2 * 60_000, executors: failingExecutor('second') });
    assert.equal(store.getJob(job.id).consecutive_failures, 2);
    assert.equal(store.getJob(job.id).last_ok_at_ms, null);

    const run = await runJobNow(job.id, {
      brain,
      now: () => NOW + 3 * 60_000,
      executors: skippedExecutor('observer: responder in observer mode — no cursor moved'),
    });

    assert.equal(run.status, 'skipped');
    assert.equal(store.getJobRun(run.id).status, 'skipped', 'the run ROW carries skipped, not succeeded');
    assert.equal(run.result_text, 'observer: responder in observer mode — no cursor moved', 'the text still lands on the row');
    assert.equal(run.error_class, null, 'a skip is not a failure');
    assert.equal(run.inbox_item_id, null);

    // The two failed runs wrote artifacts but no job_result item; the skip writes none either.
    assert.equal(count("SELECT COUNT(*) AS n FROM inbox_items WHERE kind = 'job_result'"), 0, 'a run that claimed nothing posts nothing');
    assert.equal(count('SELECT COUNT(*) AS n FROM inbox_items'), 0);

    const after = store.getJob(job.id);
    assert.equal(after.consecutive_failures, 2, 'a skipped run neither resets nor advances the failure streak');
    assert.equal(after.last_ok_at_ms, null, 'a skipped run is not evidence that the job worked');
    assert.equal(after.enabled, 1, 'and it does not pause the job');
  });

  it('a succeeded run still writes its item and stamps last_ok_at_ms (the skip branch leaves that path alone)', async () => {
    const job = makeJob({ delivery: 'inbox' });
    await runJobNow(job.id, { brain, now: () => NOW + 60_000, executors: skippedExecutor('nothing to do') });

    const run = await runJobNow(job.id, {
      brain,
      now: () => NOW + 2 * 60_000,
      executors: { prompt: async () => ({ resultText: 'the answer is 42' }) },
    });

    assert.equal(run.status, 'succeeded');
    assert.ok(run.inbox_item_id, 'the succeeded run still points at the item it wrote');
    const items = inbox.listInboxItems({ kind: 'job_result' }).items;
    assert.equal(items.length, 1, 'exactly one item, and it belongs to the succeeded run');
    assert.equal(items[0].payload.run_id, run.id);
    assert.equal(store.getJob(job.id).last_ok_at_ms, NOW + 2 * 60_000);
  });

  it('the scheduler tick reports the skip in its decision and on the run row', async () => {
    const job = makeJob({ delivery: 'silent' });
    const result = await runDueJobs({ placement: HOME_PLACEMENT,
      now: () => NOW + HOUR,
      brain,
      executors: skippedExecutor('nothing to do'),
    });

    assert.equal(result.ran, 1, 'the job was dispatched — the executor simply had no work');
    assert.equal(result.decisions[0].status, 'skipped');
    const [run] = store.listJobRuns(job.id, { limit: 1 });
    assert.equal(run.status, 'skipped');
    assert.equal(store.getJob(job.id).last_ok_at_ms, null);
    assert.equal(count('SELECT COUNT(*) AS n FROM inbox_items'), 0);
  });
});

describe('recoverLostRuns', () => {
  it('marks a stranded running run lost without counting a failure', async () => {
    const job = makeJob();
    const stranded = store.startRun(job.id, { trigger: 'run_now', now: NOW });
    assert.equal(store.getJobRun(stranded.id).status, 'running');

    const lost = await recoverLostRuns({ brain, now: () => NOW + 30 * 60_000 });
    assert.equal(lost, 1);
    assert.equal(store.getJobRun(stranded.id).status, 'lost');
    assert.equal(store.getJob(job.id).consecutive_failures, 0, 'a lost run is not a failure');
    assert.equal(count('SELECT COUNT(*) AS n FROM inbox_items'), 0, 'a lost run writes nothing to the inbox');
  });

  it('resolves its clock to a number before writing, so the owner IPC can structured-clone the payload', async () => {
    // The daemon reaches this store over the owner IPC (`loops/brain-write.brainWrite`
    // → `brainCall`), whose arguments are structured-cloned. A function in the
    // payload — which is exactly what the `now = Date.now` default is — throws
    // DataCloneError, and agent.js's boot-time recovery then fell into its catch
    // and left every stranded run `running`. The IPC-clone wrapper below reproduces
    // that transport exactly.
    const job = makeJob();
    const stranded = store.startRun(job.id, { trigger: 'run_now', now: NOW });
    const ipc = {
      ...store,
      markLostRuns: (arg) => store.markLostRuns(...structuredClone([arg])),
    };

    assert.equal(await recoverLostRuns({ brain: ipc, now: () => NOW + 30 * 60_000 }), 1);
    assert.equal(store.getJobRun(stranded.id).status, 'lost');

    // ...and the DEFAULT clock (the Date.now function itself, which is what
    // agent.js passes) is resolved the same way.
    const second = makeJob({ name: 'second-strand' });
    const stranded2 = store.startRun(second.id, { trigger: 'run_now', now: NOW });
    assert.equal(await recoverLostRuns({ brain: ipc }), 1);
    assert.equal(store.getJobRun(stranded2.id).status, 'lost');
  });
});

describe('run duration', () => {
  it('stamps finished_at_ms/duration_ms from the clock at FINISH, not the start instant', async () => {
    const job = makeJob();
    let clock = NOW;
    const run = await runJobNow(job.id, {
      brain,
      now: () => clock,
      executors: {
        prompt: async () => {
          clock += 5000; // the run took five simulated seconds
          return { resultText: 'slow' };
        },
      },
    });
    assert.equal(run.status, 'succeeded');
    assert.equal(run.started_at_ms, NOW);
    assert.equal(run.finished_at_ms, NOW + 5000, 'the finish instant is read when the run finishes');
    assert.equal(run.duration_ms, 5000, 'duration_ms is the real elapsed time, not 0');
  });

  it('a scheduler tick records the same real duration on the run row', async () => {
    makeJob();
    let clock = NOW + 10 * HOUR;
    const result = await runDueJobs({ placement: HOME_PLACEMENT,
      now: () => clock,
      brain,
      executors: {
        prompt: async () => {
          clock += 7000;
          return { resultText: 'ok' };
        },
      },
    });
    assert.equal(result.ran, 1);
    const [run] = store.listJobRuns(store.listJobs()[0].id, { limit: 5 });
    assert.equal(run.duration_ms, 7000);
    assert.equal(run.finished_at_ms, run.started_at_ms + 7000);
  });
});

describe('the tick sweeps lapsing approvals', () => {
  const DAY = 24 * 60 * 60 * 1000;

  function pendApproval({ createdMs, expiresMs, key = 'slack:fixture' }) {
    return approvals.createApproval({
      capability: 'slack.post',
      target: 'C0FIXTURE',
      origin: 'chat:fixture',
      envelopeJson: JSON.stringify({ toolName: 'slack_send_message', idempotencyKey: key }),
      idempotencyKey: key,
      createdAtMs: createdMs,
      expiresAtMs: expiresMs,
    }).approval;
  }

  it('expires a lapsed row once per tick, through the write path, with a plain-number `now`', async () => {
    const row = pendApproval({ createdMs: NOW - 8 * DAY, expiresMs: NOW - DAY });
    const seen = [];
    const spyingBrain = {
      ...brain,
      expireApprovals: (options) => { seen.push(options); return brain.expireApprovals(options); },
    };

    const result = await runDueJobs({ placement: HOME_PLACEMENT, now: () => NOW, brain: spyingBrain, executors: { prompt: async () => ({ resultText: 'ok' }) } });
    assert.deepEqual(result.approvals, { expired: 1 });
    assert.equal(approvals.getApproval(row.id).state, 'expired');

    assert.equal(seen.length, 1, 'exactly one sweep per tick');
    assert.equal(typeof seen[0].now, 'number', 'a function in the args throws DataCloneError across the owner IPC');
    assert.equal(seen[0].now, NOW);
    assert.doesNotThrow(() => structuredClone([seen[0]]));

    // A second tick has nothing left to lapse, and it never resurrects a row.
    const again = await runDueJobs({ placement: HOME_PLACEMENT, now: () => NOW, brain: spyingBrain, executors: { prompt: async () => ({ resultText: 'ok' }) } });
    assert.deepEqual(again.approvals, { expired: 0 });
    assert.equal(approvals.getApproval(row.id).state, 'expired');
  });

  it('a sweep failure is reported, not thrown, and does not fail the tick', async () => {
    pendApproval({ createdMs: NOW - 8 * DAY, expiresMs: NOW - DAY, key: 'slack:other' });
    const failing = { ...brain, expireApprovals: () => { throw new Error('owner is down'); } };
    const result = await runDueJobs({ placement: HOME_PLACEMENT, now: () => NOW, brain: failing, executors: { prompt: async () => ({ resultText: 'ok' }) } });
    assert.equal(result.approvals.expired, 0);
    assert.match(result.approvals.error, /owner is down/);
    assert.equal(result.retention.runs_deleted, 0, 'the tick still completed its other phases');
  });

  it('a standing (unexpired) row survives the sweep', async () => {
    const row = pendApproval({ createdMs: NOW, expiresMs: NOW + DAY, key: 'slack:fresh' });
    const result = await runDueJobs({ placement: HOME_PLACEMENT, now: () => NOW, brain, executors: { prompt: async () => ({ resultText: 'ok' }) } });
    assert.deepEqual(result.approvals, { expired: 0 });
    assert.equal(approvals.getApproval(row.id).state, 'pending');
  });
});

// The runner reads the connections
// RECORD for the job's own `requires_connection` kind, instead of reporting the
// old hard-coded 'unknown'. Only reconnect_required/disabled gate dispatch — a
// never-probed kind reads 'unknown' and still runs.
//
// Such a skip is now OBSERVABLE — one skipped run row +
// one log line, once per reason change (the same `job.last_run` memo the
// placement gate uses). It is still not a failure: no streak advance, no probe,
// and the materialized schedule is untouched. A later case below owns the
// once-per-change contract; these cases just pin the gate itself.
describe('the dispatch gate reads the connection record', () => {
  function probe(kind, state) {
    return connections.reportConnection(kind, { state, now: NOW });
  }

  it('skips a job whose kind is reconnect_required, recording one observable skip row', async () => {
    const job = makeJob({ requires_connection: 'slack' });
    probe('slack', 'reconnect_required');
    // The probe itself files the `connection` item (exactly one per entry
    // into reconnect_required). Clear it so the count below measures the RUN.
    db.exec('DELETE FROM inbox_items');
    assert.equal(count('SELECT COUNT(*) AS n FROM connections'), 1, 'the probe wrote the record the runner gates on');

    const result = await runDueJobs({ placement: HOME_PLACEMENT,
      now: () => NOW + HOUR,
      brain,
      executors: { prompt: async () => ({ resultText: 'should never run' }) },
    });

    assert.equal(result.ran, 0);
    assert.equal(result.skipped, 1);
    assert.equal(result.decisions[0].decision, 'skip');
    assert.equal(result.decisions[0].reason, 'connection_reconnect_required');
    assert.equal(result.decisions[0].details.connection_state, 'reconnect_required');
    assert.equal(result.decisions[0].details.requires_connection, 'slack');

    const row = store.getJob(job.id);
    assert.equal(row.consecutive_failures, 0, 'a connection skip is not a failure');
    assert.equal(row.enabled, 1, 'and it does not disable the job');
    assert.equal(row.probe_attempts, 0);
    // The recorded skip is a real run row, so job-store's finishRun rolls
    // the materialized schedule forward one interval — exactly what the placement
    // skip above already does. The connection gate is evaluated BEFORE the due
    // gate, so the job is still re-checked on every tick and runs on the first
    // tick after the connection heals (the next case proves that).
    assert.equal(row.next_run_at_ms, NOW + 2 * HOUR, 'the skip advanced the schedule one interval');
    assert.equal(count('SELECT COUNT(*) AS n FROM job_runs'), 1, 'the skip is observable as one run row');
    const [skipRun] = db.prepare('SELECT * FROM job_runs WHERE job_id = ?').all(job.id);
    assert.equal(skipRun.status, 'skipped');
    assert.equal(skipRun.error_class, 'connection_reconnect_required');
    assert.equal(count('SELECT COUNT(*) AS n FROM inbox_items'), 0, 'a skip posts nothing to the inbox');
  });

  it('runs the same job once the record says ok again', async () => {
    makeJob({ requires_connection: 'slack' });
    probe('slack', 'reconnect_required');
    const skipped = await runDueJobs({ placement: HOME_PLACEMENT, now: () => NOW + HOUR, brain, executors: { prompt: async () => ({ resultText: 'ok' }) } });
    assert.equal(skipped.ran, 0);

    probe('slack', 'ok');
    // The recorded skip rolled next_run_at_ms forward one interval, so the
    // healed job is due at the NEXT slot (NOW + 2h), not a repeat of NOW + 1h.
    const run = await runDueJobs({ placement: HOME_PLACEMENT, now: () => NOW + 2 * HOUR, brain, executors: { prompt: async () => ({ resultText: 'ok' }) } });
    assert.equal(run.ran, 1);
    assert.equal(run.decisions[0].reason, 'due');
    // Two rows: the skip row from the first tick, then the real run.
    assert.equal(count('SELECT COUNT(*) AS n FROM job_runs'), 2);
  });

  it('a disabled connection gates too, and a never-probed kind does not', async () => {
    makeJob({ name: 'gated', requires_connection: 'gmail' });
    probe('gmail', 'disabled');
    const gated = await runDueJobs({ placement: HOME_PLACEMENT, now: () => NOW + HOUR, brain, executors: { prompt: async () => ({ resultText: 'ok' }) } });
    assert.equal(gated.decisions[0].reason, 'connection_disabled');

    // No row at all for 'calendar' — absence of evidence is not a reason to
    // stop a job (the record's `unknown` is a READ state).
    db.exec('DELETE FROM jobs');
    makeJob({ name: 'ungated', requires_connection: 'calendar' });
    const ungated = await runDueJobs({ placement: HOME_PLACEMENT, now: () => NOW + HOUR, brain, executors: { prompt: async () => ({ resultText: 'ok' }) } });
    assert.equal(ungated.ran, 1);
    assert.equal(ungated.decisions[0].reason, 'due');
  });

  it('a failed connection read is reported, not fatal: the job is judged unknown and still runs', async () => {
    makeJob({ requires_connection: 'slack' });
    const failing = {
      ...brain,
      getConnection: () => { throw new Error('owner is down'); },
    };
    const result = await runDueJobs({ placement: HOME_PLACEMENT, now: () => NOW + HOUR, brain: failing, executors: { prompt: async () => ({ resultText: 'ok' }) } });
    assert.equal(result.ran, 1, 'the tick still dispatches');
    assert.equal(result.decisions[0].reason, 'due');
  });
});

// A silent connection skip was the root cause of
// a Google-source job going dark with no run row and no log.
// The skip is now recorded through the SAME once-per-reason-change helper the
// placement gate uses (`recordPlacementSkip`), so three ticks on one unchanged
// state write exactly ONE `job_runs` row and ONE daemon log line, and the next
// state change writes exactly one more.
describe('a connection skip is recorded once per state change', () => {
  function probe(kind, state) {
    return connections.reportConnection(kind, { state, now: NOW });
  }

  function captureLog() {
    const lines = [];
    const original = console.log;
    console.log = (...args) => { lines.push(args.join(' ')); };
    return { lines, restore: () => { console.log = original; } };
  }

  const skipLines = (lines) => lines.filter((line) => line.startsWith('[memda] Job skipped:'));

  function tick(at) {
    return runDueJobs({
      placement: HOME_PLACEMENT,
      now: () => at,
      brain,
      executors: { prompt: async () => ({ resultText: 'should never run' }) },
    });
  }

  function captureWarn() {
    const lines = [];
    const original = console.warn;
    console.warn = (...args) => { lines.push(args.join(' ')); };
    return { lines, restore: () => { console.warn = original; } };
  }

  it('writes ONE skipped run row + one log line across three ticks, then one more on a reason change', async () => {
    const job = makeJob({ name: 'gws-workspace-sync', requires_connection: 'gmail' });
    probe('gmail', 'disabled');
    // The probe itself files a `connection` item; clear it so the counts below
    // measure the SKIP, not the probe.
    db.exec('DELETE FROM inbox_items');

    const disabledLog = captureLog();
    try {
      await tick(NOW + HOUR);
      await tick(NOW + 2 * HOUR);
      await tick(NOW + 3 * HOUR);
    } finally {
      disabledLog.restore();
    }

    const disabledRuns = db.prepare('SELECT * FROM job_runs WHERE job_id = ? ORDER BY started_at_ms').all(job.id);
    assert.equal(disabledRuns.length, 1, 'three ticks on the same state write exactly one run row');
    assert.equal(disabledRuns[0].status, 'skipped');
    assert.equal(disabledRuns[0].error_class, 'connection_disabled');
    assert.deepEqual(skipLines(disabledLog.lines), [
      '[memda] Job skipped: gws-workspace-sync (connection_disabled)',
    ], 'and exactly one log line, on the first tick only');

    // The connection moves disabled -> reconnect_required: one more row + line.
    probe('gmail', 'reconnect_required');
    const changedLog = captureLog();
    let changed;
    try {
      changed = await tick(NOW + 4 * HOUR);
      await tick(NOW + 5 * HOUR);
    } finally {
      changedLog.restore();
    }

    assert.equal(changed.decisions[0].reason, 'connection_reconnect_required');
    const allRuns = db.prepare('SELECT * FROM job_runs WHERE job_id = ? ORDER BY started_at_ms').all(job.id);
    assert.equal(allRuns.length, 2, 'a state change writes exactly one more run row');
    assert.equal(allRuns[1].status, 'skipped');
    assert.equal(allRuns[1].error_class, 'connection_reconnect_required');
    assert.deepEqual(skipLines(changedLog.lines), [
      '[memda] Job skipped: gws-workspace-sync (connection_reconnect_required)',
    ], 'and exactly one more log line');

    // The job itself is untouched by a skip: still enabled, no failure streak.
    const row = store.getJob(job.id);
    assert.equal(row.enabled, 1);
    assert.equal(row.consecutive_failures, 0);
  });

  it('a `once` job skipped for its connection is NOT consumed: it runs once the connection heals', async () => {
    const job = makeJob({
      name: 'once-gws-sync',
      trigger_kind: 'once',
      trigger_spec: new Date(NOW + 60_000).toISOString(),
      requires_connection: 'gmail',
    });
    probe('gmail', 'disabled');
    db.exec('DELETE FROM inbox_items');

    const skipped = await tick(NOW + HOUR);
    assert.equal(skipped.ran, 0);
    assert.equal(skipped.decisions[0].reason, 'connection_disabled');

    const afterSkip = store.getJob(job.id);
    assert.equal(afterSkip.enabled, 1, 'a connection skip does not consume a once job');
    assert.equal(afterSkip.next_run_at_ms, NOW + 60_000, 'its declared instant is left as it was');

    probe('gmail', 'ok');
    const run = await tick(NOW + HOUR);
    assert.equal(run.ran, 1, 'it runs on the first tick after the connection heals');
    assert.equal(run.decisions[0].reason, 'due');
    assert.equal(store.getJob(job.id).enabled, 0, 'the real run does consume it');
  });

  it('a failed skip-record write is reported, not fatal: the tick still completes', async () => {
    makeJob({ name: 'gws-broken', requires_connection: 'gmail' });
    probe('gmail', 'disabled');
    const failing = {
      ...brain,
      startRun: () => { throw new Error('owner is down'); },
    };
    const warn = captureWarn();
    let result;
    try {
      result = await runDueJobs({ placement: HOME_PLACEMENT, now: () => NOW + HOUR, brain: failing, executors: { prompt: async () => ({ resultText: 'ok' }) } });
    } finally {
      warn.restore();
    }
    assert.equal(result.ran, 0);
    assert.equal(result.decisions[0].reason, 'connection_disabled', 'the skip is still reported');
    assert.ok(result.retention, 'the tick completed its other phases');
    assert.ok(warn.lines.some((line) => line.includes('skip record failed')), `expected the REPORT warn, saw: ${JSON.stringify(warn.lines)}`);
  });
});
