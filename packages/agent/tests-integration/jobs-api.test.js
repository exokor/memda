'use strict';

// http/jobs-api.js — the Jobs surface.
//
// Two harnesses, deliberately (same shape as tests-integration/inbox-api.test.js):
//   * api.routeMemdaApi(req, res, url, routeHandlers) through api._setReadDb/_setBrain —
//     proves the dispatch line in routeMemdaApi() is actually registered, and that
//     the route reads/writes a REAL brain migrated by the real ladder. The write
//     seam is the in-process one (`_setReadDb` ⇒ brain[method](...)), so nothing
//     here needs the brain owner worker or a live database.
//   * handleJobsApi(req, res, url, deps) called directly — its own contract,
//     including the `false` it must return for a path that is not its own.
//
// POST /jobs/:id/run is the reason the runtime worker is INJECTED here: the route
// must start the run off the HTTP thread (the `jobs.runNow` op), and a test that
// let it reach lib/runtime-worker-pool would spawn real worker threads. The stub
// records the op/payload it was handed and performs the run in-process, which is
// exactly the contract the route depends on.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { Readable } = require('stream');

const brain = require('../brain.js');
const api = require('../api-memda.js');
const { handleJobsApi } = require('../http/jobs-api.js');
const { runJobNow, recoverLostRuns } = require('../jobs/job-runner.js');

let testDir;
let readDb;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-jobs-api-'));
  const testDbPath = path.join(testDir, 'test-brain.db');
  try { brain.closeDb(); } catch { /* expected: nothing open yet */ }
  brain.initDb(testDbPath);

  const Database = require('better-sqlite3');
  readDb = new Database(testDbPath, { readonly: true });
  api._setReadDb(readDb);
  api._setBrain(brain);
}

function teardownTestDb() {
  if (readDb) { try { readDb.close(); } catch { /* expected: already closed */ } }
  try { brain.closeDb(); } catch { /* expected: already closed */ }
  if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
}

function fakeReq(method, body) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  req.socket = { remoteAddress: '127.0.0.1' };
  return req;
}

// Mirrors tests-integration/api-memda.test.js's callApi: accumulate chunks, resolve
// once end() fires, so a handler that answers asynchronously is still awaited.
function callApi(method, apiPath, body, routeHandlers = {}) {
  return new Promise((resolve, reject) => {
    const req = fakeReq(method, body);
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(status, headers) {
        this.statusCode = status;
        Object.assign(this.headers, headers || {});
      },
      write(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null });
        } catch (error) {
          reject(error);
        }
      },
    };
    try {
      api.routeMemdaApi(req, res, new URL(apiPath, 'http://localhost'), routeHandlers);
    } catch (error) {
      reject(error);
    }
  });
}

/** A runtime-worker stub: records the (op, payload, options, completion) it was
 * handed and runs the job in-process, so the test never touches the real worker
 * pool. `completion` is what the caller awaits once the HTTP answer is out. */
function stubRuntimeWorker(executors, seen, failure = null) {
  return (op, payload, options) => {
    if (failure) {
      seen.push({ op, payload, options, completion: null });
      throw failure;
    }
    const completion = runJobNow(payload.jobId, { runId: payload.runId, brain, executors });
    seen.push({ op, payload, options, completion });
    return { started: true, completion };
  };
}

function createJob(overrides = {}) {
  return brain.createJob({
    name: 'nightly-notes',
    action_kind: 'prompt',
    prompt: 'Summarize the day.',
    trigger_kind: 'interval',
    trigger_spec: 'every 1h',
    ...overrides,
  });
}

before(() => { setupTestDb(); });
after(() => { teardownTestDb(); });

// One brain per file (a single initDb), so each test starts from an empty Jobs
// record and an empty Inbox — otherwise "exactly one job_result item" would be
// counting the items the previous test delivered.
beforeEach(() => {
  const db = brain.getDb();
  db.exec('DELETE FROM job_runs');
  db.exec('DELETE FROM jobs');
  db.exec('DELETE FROM inbox_items');
});

describe('routeMemdaApi dispatch', () => {
  it('dispatches the /api/memda/jobs prefix to http/jobs-api.js', async () => {
    const job = createJob();
    const res = await callApi('GET', '/api/memda/jobs');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.jobs.map((row) => row.id), [job.id]);
    assert.ok(res.body.jobs[0].last_run === null, 'a job with no runs carries a null last_run');
  });

  it('404s an unknown job on the run route without starting a run', async () => {
    const seen = [];
    const res = await callApi('POST', '/api/memda/jobs/job_does_not_exist/run', undefined, {
      jobs: { runtimeWorker: stubRuntimeWorker({}, seen) },
    });
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'not_found');
    assert.equal(seen.length, 0, 'a missing job never reaches the runtime worker');
  });

  it('handleJobsApi returns false for a path that is not its own', () => {
    const res = { writeHead() {}, end() {} };
    assert.equal(handleJobsApi(fakeReq('GET'), res, new URL('http://x/api/memda/jobsx'), {}), false);
    assert.equal(handleJobsApi(fakeReq('GET'), res, new URL('http://x/api/memda/inbox'), {}), false);
    // ...and true once a handler owns it.
    assert.equal(handleJobsApi(fakeReq('GET'), res, new URL('http://x/api/memda/jobs'), { readBrain: () => [] }), true);
  });
});

describe('POST /api/memda/jobs/:id/run', () => {
  it('answers 202 with the run id and starts the run off the HTTP thread', async () => {
    const job = createJob({ delivery: 'inbox' });
    const seen = [];
    const res = await callApi('POST', `/api/memda/jobs/${job.id}/run`, undefined, {
      jobs: { runtimeWorker: stubRuntimeWorker({ prompt: async () => ({ resultText: 'the answer is 42' }) }, seen) },
    });
    assert.equal(res.status, 202);
    assert.equal(res.body.started, true);
    assert.match(res.body.run_id, /^run_[0-9a-f]{16}$/);

    assert.equal(seen.length, 1, 'exactly one worker request');
    assert.equal(seen[0].op, 'jobs.runNow', 'the run is the jobs.runNow op, not work done on the HTTP thread');
    assert.deepEqual(seen[0].payload, { jobId: job.id, runId: res.body.run_id });
    assert.equal(seen[0].options.heavy, true);
    assert.equal(seen[0].options.criticality, 'interactive');
    assert.equal(seen[0].options.timeoutMs, 0, 'never cut off by the worker request timeout');
  });

  it('the run row it named ends up succeeded with result_text and trigger run_now', async () => {
    const job = createJob({ delivery: 'inbox' });
    const seen = [];
    const started = await callApi('POST', `/api/memda/jobs/${job.id}/run`, undefined, {
      jobs: { runtimeWorker: stubRuntimeWorker({ prompt: async () => ({ resultText: 'the answer is 42' }) }, seen) },
    });
    // The stub performs the run in-process and hands back its completion promise —
    // exactly what a real pool admission returns. Awaiting it is what a pool-backed
    // caller would do; the HTTP 202 above did not wait for it.
    await seen[0].completion;

    const listed = await callApi('GET', `/api/memda/jobs/${job.id}/runs`);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.runs.length, 1);
    const [run] = listed.body.runs;
    assert.equal(run.id, started.body.run_id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.result_text, 'the answer is 42');
    assert.equal(run.trigger, 'run_now');
    assert.ok(run.finished_at_ms, 'the run is closed, not left running');

    const items = brain.listInboxItems({ kind: 'job_result' }).items;
    assert.equal(items.length, 1, 'exactly one job_result item');
    assert.equal(items[0].payload.run_id, run.id);
    assert.equal(items[0].payload.job_id, job.id);
    assert.equal(items[0].title, 'nightly-notes', 'the item is titled with the job name');
    assert.equal(items[0].dedupe_key, `job_result:${run.id}`, 'one item per run, by construction');

    const single = await callApi('GET', `/api/memda/jobs/${job.id}`);
    assert.equal(single.status, 200);
    assert.equal(single.body.id, job.id);
    assert.equal(single.body.consecutive_failures, 0, 'a success cleared the streak');

    // The "last run status" column the Jobs view renders comes from the list route,
    // which folds in each job's newest run.
    const listedJobs = await callApi('GET', '/api/memda/jobs');
    assert.equal(listedJobs.body.jobs.find((row) => row.id === job.id).last_run.id, run.id);
  });

  it("delivery='silent' writes no inbox item, but the run still happens", async () => {
    const job = createJob({ name: 'quiet-job', delivery: 'silent' });
    const seen = [];
    const res = await callApi('POST', `/api/memda/jobs/${job.id}/run`, undefined, {
      jobs: { runtimeWorker: stubRuntimeWorker({ prompt: async () => ({ resultText: 'quiet' }) }, seen) },
    });
    assert.equal(res.status, 202);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(brain.listInboxItems({ kind: 'job_result' }).items.length, 0);
    const [run] = brain.listJobRuns(job.id, { limit: 5 });
    assert.equal(run.status, 'succeeded');
    assert.equal(run.inbox_item_id, null);
  });

  it('a refused admission is a 200 deferred carrying a retry hint and the run id, and the row is closed as skipped', async () => {
    const job = createJob({ name: 'deferred-job' });
    const seen = [];
    const refusal = Object.assign(new Error('resource governor refused'), {
      code: 'MEMDA_RESOURCE_DEFERRED',
      reason: 'host-memory',
      retryAfterMs: 2500,
    });
    const res = await callApi('POST', `/api/memda/jobs/${job.id}/run`, undefined, {
      jobs: { runtimeWorker: stubRuntimeWorker({}, seen, refusal) },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.deferred, true);
    assert.equal(res.body.started, false);
    assert.equal(res.body.reason, 'host-memory');
    assert.equal(res.body.retry_after_ms, 2500);
    assert.match(res.body.run_id, /^run_[0-9a-f]{16}$/, 'the deferred answer names the row it closed');

    // The row was written before admission and can never execute, so it is closed
    // as `skipped`/`deferred` in the same request: a `running` row left behind
    // here would only ever be resolved by the next daemon start.
    const runs = brain.listJobRuns(job.id, { limit: 5 });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].id, res.body.run_id);
    assert.equal(runs[0].status, 'skipped');
    assert.equal(runs[0].error_class, 'deferred');
    assert.ok(runs[0].finished_at_ms, 'the run is closed, not left running');
    assert.equal(brain.getJob(job.id).consecutive_failures, 0, 'a skipped run never advances the failure streak');
    assert.equal(brain.getJob(job.id).enabled, 1, 'a skipped run never auto-pauses the job');
    assert.equal(brain.listInboxItems({ kind: 'job_paused' }).items.length, 0);

    // This is still the recovery path for a run that genuinely strands mid-flight.
    const stranded = brain.startRun(job.id, { trigger: 'run_now' });
    assert.equal(brain.getJobRun(stranded.id).status, 'running');
    assert.equal(await recoverLostRuns({ brain }), 1);
    assert.equal(brain.getJobRun(stranded.id).status, 'lost');
    assert.equal(brain.getJob(job.id).consecutive_failures, 0, 'a lost run is not a failure');
  });
});

describe('job CRUD routes', () => {
  it('POST /api/memda/jobs creates a job and 400s an invalid spec', async () => {
    const created = await callApi('POST', '/api/memda/jobs', {
      name: 'created-via-api', action_kind: 'prompt', prompt: 'p', trigger_kind: 'interval', trigger_spec: 'every 30m',
    });
    assert.equal(created.status, 200);
    assert.match(created.body.id, /^job_/);
    assert.ok(created.body.next_run_at_ms > 0);

    const bad = await callApi('POST', '/api/memda/jobs', { name: '', action_kind: 'prompt', prompt: 'p', trigger_kind: 'interval', trigger_spec: 'every 30m' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'invalid_job');
    assert.ok(bad.body.message.length > 0);
  });

  it('GET /api/memda/jobs honours include_disabled=0', async () => {
    const paused = createJob({ name: 'a-paused-job' });
    brain.updateJob(paused.id, { enabled: 0 });
    createJob({ name: 'an-enabled-job' });

    const all = await callApi('GET', '/api/memda/jobs');
    assert.equal(all.status, 200);
    assert.equal(all.body.jobs.some((row) => row.id === paused.id), true);

    const enabledOnly = await callApi('GET', '/api/memda/jobs?include_disabled=0');
    assert.equal(enabledOnly.body.jobs.some((row) => row.id === paused.id), false);
    assert.equal(enabledOnly.body.jobs.length >= 1, true);
  });

  it('PATCH /api/memda/jobs/:id pauses and re-enables, and 404s an unknown id', async () => {
    const job = createJob({ name: 'patch-me' });
    const off = await callApi('PATCH', `/api/memda/jobs/${job.id}`, { enabled: 0 });
    assert.equal(off.status, 200);
    assert.equal(off.body.enabled, 0);
    assert.equal(off.body.paused_reason, 'user');

    const on = await callApi('PATCH', `/api/memda/jobs/${job.id}`, { enabled: 1, name: 'renamed' });
    assert.equal(on.status, 200);
    assert.equal(on.body.enabled, 1);
    assert.equal(on.body.name, 'renamed');
    assert.equal(on.body.paused_reason, null);

    const missing = await callApi('PATCH', '/api/memda/jobs/job_0000000000000000', { enabled: 0 });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, 'not_found');
  });

  it('GET and DELETE /api/memda/jobs/:id round-trip, and the delete takes the runs with it', async () => {
    const job = createJob({ name: 'doomed' });
    brain.startRun(job.id, { trigger: 'run_now' });
    assert.equal(brain.listJobRuns(job.id, { limit: 5 }).length, 1);

    const gone = await callApi('DELETE', `/api/memda/jobs/${job.id}`);
    assert.equal(gone.status, 200);
    assert.equal(gone.body.deleted, true);
    assert.equal(brain.getJob(job.id), null);
    assert.equal(brain.listJobRuns(job.id, { limit: 5 }).length, 0, 'runs are removed with the job');
    const again = await callApi('DELETE', `/api/memda/jobs/${job.id}`);
    assert.equal(again.body.deleted, false, 'a second delete reports nothing was deleted');
  });

  it('GET /api/memda/jobs/:id/runs is bounded and its artifact route 404s a run with no artifact', async () => {
    const job = createJob({ name: 'runs-me' });
    for (let i = 0; i < 3; i += 1) {
      const run = brain.startRun(job.id, { trigger: 'run_now' });
      brain.finishRun(run.id, { status: 'succeeded', resultText: `run ${i}` });
    }
    const runs = await callApi('GET', `/api/memda/jobs/${job.id}/runs?limit=2`);
    assert.equal(runs.status, 200);
    assert.equal(runs.body.runs.length, 2);

    const noArtifact = await callApi('GET', `/api/memda/jobs/${job.id}/runs/${runs.body.runs[0].id}/artifact`);
    assert.equal(noArtifact.status, 404);
    assert.equal(noArtifact.body.error, 'not_found');

    // A run id is not a capability: the same run under another job's path is a 404.
    const otherJob = createJob({ name: 'somebody-else' });
    const mismatched = await callApi('GET', `/api/memda/jobs/${otherJob.id}/runs/${runs.body.runs[0].id}/artifact`);
    assert.equal(mismatched.status, 404);
  });
});
