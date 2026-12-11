'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const api = require('../api-memda');
const { Scheduler } = require('../lib/scheduler');
const { PUBLIC_ROUTES } = require('../http/auth');

// The agent HTTP namespace, read off the live public-route table rather than spelled as a layout
// literal in this test (tools/layout-literal-lint.js counts a `packages/agent/` literal in a test file and its
// baseline only shrinks — the same idiom tests/auth-matrix-complete.test.js uses).
const AGENT_API = [...PUBLIC_ROUTES]
  .find((route) => /^\/api\/[^/]+\/health$/.test(route))
  .slice(0, -'/health'.length);
const jobRoute = (name, action) => `${AGENT_API}/scheduler/jobs/${name}/${action}`;

function makeBrain() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE kv_store (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    );
  `);
  return {
    getDb: () => db,
    getSchedulerJobState: () => null,
    close: () => db.close(),
  };
}

function callApi(method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = Readable.from(payload ? [Buffer.from(payload)] : []);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      writeHead(status, headers) {
        this.statusCode = status;
        Object.assign(this.headers, headers || {});
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null });
      },
    };
    try {
      api.handleMemdaApi(req, res, new URL(apiPath, 'http://localhost'));
    } catch (err) {
      reject(err);
    }
  });
}

afterEach(async () => {
  const current = Scheduler.getInstance();
  if (current) await current.shutdown?.();
  Scheduler.setInstance(null);
});

test('GET /api/memda/scheduler/jobs returns registered jobs', async () => {
  const sch = new Scheduler({ minRefireGapMs: 0 });
  Scheduler.setInstance(sch);
  sch.register({
    name: 'think',
    intervalMs: 60000,
    priority: 2,
    pool: 'llm',
    run: async () => ({ ok: true }),
  });

  const res = await callApi('GET', '/api/memda/scheduler/jobs');
  assert.equal(res.status, 200);
  assert.equal(res.body.jobs.length, 1);
  assert.equal(res.body.jobs[0].name, 'think');
  assert.equal(res.body.jobs[0].pool, 'llm');
  assert.deepEqual(res.body.overrides, {});
});

test('POST /api/memda/scheduler/jobs/:name/model stores parsed JSON override', async () => {
  const brain = makeBrain();
  const sch = new Scheduler({
    minRefireGapMs: 0,
    persistJobState: true,
    persistBrain: brain,
  });
  Scheduler.setInstance(sch);
  sch.register({
    name: 'reflect',
    intervalMs: 60000,
    run: async () => ({ ok: true }),
  });

  const res = await callApi('POST', '/api/memda/scheduler/jobs/reflect/model', {
    model: 'claude-sonnet-4-6',
    modelCandidates: ['claude-haiku-4-5'],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.override, {
    model: 'claude-sonnet-4-6',
    modelCandidates: ['claude-haiku-4-5'],
  });

  const stored = sch.getModelOverrides();
  assert.deepEqual(stored.reflect, res.body.override);
  brain.close();
});

// POST /api/memda/scheduler/jobs/<name>/wake — the on-demand wake of a registered job. It
// answers with `wake()`'s own result (`{ok, woke, reason, next_eligible_at}`), 404 for a name the
// scheduler does not have, and 503 when there is no scheduler. Auth is the listener's, shared with
// every other /api/memda route (loopback or `Authorization: Bearer $MEMDA_API_TOKEN`) — the handler
// adds no gate of its own, exactly like the sibling /model route above.
test('POST scheduler/jobs/:name/wake answers 404 for an unknown job', async () => {
  const sch = new Scheduler({ minRefireGapMs: 0 });
  Scheduler.setInstance(sch);
  sch.register({ name: 'think', intervalMs: 60000, pool: 'llm', run: async () => ({ ok: true }) });

  const res = await callApi('POST', jobRoute('nope', 'wake'));
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { error: 'unknown_job' });
});

test('POST scheduler/jobs/:name/wake makes an idle job eligible now (woke:true)', async () => {
  const sch = new Scheduler({ minRefireGapMs: 0 });
  Scheduler.setInstance(sch);
  sch.register({ name: 'reflect', intervalMs: 60000, run: async () => ({ ok: true }) });

  const before = Date.now();
  const res = await callApi('POST', jobRoute('reflect', 'wake'));

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.woke, true);
  assert.equal(res.body.reason, null, 'a woken job has no skip reason');
  // No start(): the scheduler has no tick timer, so nothing runs in the background — the wake's OWN
  // effect is the assertion: the job is eligible now, which is what the next tick dispatches.
  assert.ok(res.body.next_eligible_at >= before && res.body.next_eligible_at <= Date.now(),
    `the job is eligible now, got ${res.body.next_eligible_at}`);
  assert.equal(sch.getState('reflect').nextEligibleAt, res.body.next_eligible_at,
    'the reported eligibility is the job state\'s own');
});

test('POST scheduler/jobs/:name/wake reports woke:false reason:running while the job runs', async () => {
  const sch = new Scheduler({ minRefireGapMs: 0 });
  Scheduler.setInstance(sch);
  sch.register({ name: 'slow', intervalMs: 60000, run: async () => ({ ok: true }) });
  // Test-only reach-in (the same idiom tests/scheduler-staleness-and-lifecycle.test.js uses): the
  // dispatcher marks a job 'running' for the duration of its run; driving a real run here would need
  // a started scheduler and a gate, so the state is set directly.
  sch._jobs.get('slow').state.status = 'running';

  const res = await callApi('POST', jobRoute('slow', 'wake'));
  assert.equal(res.status, 200);
  assert.equal(res.body.woke, false);
  assert.equal(res.body.reason, 'running');
});

test('POST scheduler/jobs/:name/wake answers 503 when there is no scheduler', async () => {
  Scheduler.setInstance(null);
  const res = await callApi('POST', jobRoute('think', 'wake'));
  assert.equal(res.status, 503);
  assert.equal(typeof res.body.error, 'string');
});
