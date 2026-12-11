// @test-inputs: ../bin/lib/fair-compare/dev-driver.js ../bin/lib/fair-compare/dev-instance.js ../bin/lib/fair-compare/cost.js ../bin/lib/fair-compare/cmd-probe.js ../bin/lib/fair-compare/cmd-recost.js ../bin/lib/fair-compare/arms.js ../bin/lib/fair-compare/runner.js ../bin/lib/fair-compare/fake-driver.js ../lib/lane-trial/report.js helpers/fair-compare-fakes.js helpers/git-repo-fixture.js
'use strict';

// The focused
// test for the dev-CTM Driver and the read-only cost reader. FAKES ONLY — no dev instance, no
// network, no CTM, no model, no clock dependence. The driver is driven by a fake WebSocket and a fake
// fetch; the cost reader by two temp SQLite fixtures under os.tmpdir().
// No model id, session id, machine name or home path is a literal here (a design rule): the
// symbolic models are `lead-model` / `worker-model` / ..., and every path is under os.tmpdir().
// the dev-instance / staffing-route / owner-words / preflight / boot-timeout tests moved to
// tests/fair-compare-dev-instance.test.js (a pure move, to keep this file under the file-size cap).
// The fakes the two files share live in tests/helpers/fair-compare-fakes.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDevDriver, createLaneDriver, snapshotFromBoard, assertSafePort, PRIMARY_PORTS, DriverUnsupportedError, isTransientRead, READ_RETRY_ATTEMPTS, READ_RETRY_DELAYS_MS } = require('../bin/lib/fair-compare/dev-driver');
const devInstance = require('../bin/lib/fair-compare/dev-instance');
const { readCost, isReviewerWorker, microsToUsd, MICROS_PER_USD, descendantsOf, childIndex } = require('../bin/lib/fair-compare/cost');
// the window predicate itself is the unit under test for the numeric-bounds defect.
const { withinWindow } = require('../bin/lib/fair-compare/cost');
const { checkArmPurity, DL_SEGMENTS, resolveArmModels } = require('../bin/lib/fair-compare/arms');
const { parseArgs: probeParseArgs } = require('../bin/lib/fair-compare/cmd-probe');
// the runner's launch window + the per-task work_type it sends on every lane_create.
const {
  runTask, laneParamsFor, taskWorkType, taskScopePaths, reviewArgsFor, TASK_WORK_TYPE, ARM_REVIEW_OVERRIDE_REASON,
} = require('../bin/lib/fair-compare/runner');
const { createFakeDriver } = require('../bin/lib/fair-compare/fake-driver');
// fair-compare `--force-t4` (test-only): the seed's head resolver (LANE-START vs REVIEW-HEAD mode).
const { runForceT4Seed, resolveSeedHead } = require('../bin/lib/fair-compare/force-t4');
// The git fixture spawn lives in tests/helpers/ (a shared fixture dir the tier classifier skips):
// a `git` spawn in a tests/**.test.js file is an integration signal (tools/classify-test-tier.js
// SPAWN_CALL_RE -> uses-child-process) and would put this unit-tier file over tools/tier-placement-lint.js.
const { gitIn } = require('./helpers/git-repo-fixture');
const { resp, makeFakeWebSocket, answerCreate, EM_TOKEN, EM_SESSION, laneFetch } = require('./helpers/fair-compare-fakes');

// The repo root's script directory (the oss export renames root `bin/` to `tools/`), never spelled.
const ROOT_BIN = require('@memda/shared/repo-root').binDirName(__dirname);
const TEST_MODEL = 'strong-model';
const TEST_ROUTE = 'route-alias-1';
const WORKER_MODEL = 'worker-model';

/* ------------------------------------------------------------------ *
 * port refusal
 * ------------------------------------------------------------------ */

test('the driver and the dev-instance helper refuse every primary port', () => {
  for (const port of [3456, 3457, 3458, 3459]) {
    assert.ok(PRIMARY_PORTS.has(port));
    assert.throws(() => createDevDriver({ ctmPort: port, fetch: async () => resp(200), WebSocket: makeFakeWebSocket().FakeWebSocket }), /primary port/);
    assert.throws(() => assertSafePort(port), /primary port/);
    assert.throws(() => devInstance.assertSafePort(port), /primary port/);
  }
  // A port abutting the primary range (its Memda / OAuth-proxy neighbours) is refused too.
  assert.throws(() => assertSafePort(3455), /abuts/);
  // A comfortably-outside port is accepted and builds a driver.
  const driver = createDevDriver({ ctmPort: 4321, fetch: async () => resp(200), WebSocket: makeFakeWebSocket().FakeWebSocket });
  assert.equal(driver.ctmPort, 4321);
  assert.equal(driver.memdaPort, 4322);
});

/* ------------------------------------------------------------------ *
 * the WS create handshake
 * ------------------------------------------------------------------ */

test('createSession sends client-info BEFORE create, and selects a native model through --model args', async () => {
  const { FakeWebSocket, created } = makeFakeWebSocket({ onFrame: answerCreate });
  const driver = createDevDriver({ ctmPort: 4321, fetch: async () => resp(200), WebSocket: FakeWebSocket });

  const { ctmSessionId } = await driver.createSession({ role: 'lead', cwd: '/tmp/fc-cwd', model: TEST_MODEL, route: 'native' });

  assert.match(ctmSessionId, /^[0-9a-f-]{36}$/);
  const ws = created[0];
  assert.equal(ws.url, 'ws://127.0.0.1:4321/');
  // A bare create is refused `client-epoch-missing`; the handshake frame must come first.
  assert.equal(ws.sent[0].type, 'client-info');
  assert.equal(ws.sent[1].type, 'create');
  const frame = ws.sent[1];
  assert.equal(frame.cmd, 'claude');
  assert.equal(frame.id, ctmSessionId);
  assert.equal(frame.cwd, '/tmp/fc-cwd');
  assert.deepEqual(frame.args, ['--model', TEST_MODEL]);
  assert.equal(frame.env, undefined, 'a native lead carries no proxy env');
  // The socket is kept open for later input rather than being torn down.
  assert.equal(ws.readyState, 1);
  driver.close();
  assert.equal(ws.readyState, 3);
});

test('createSession passes a SUPPLIED routed env through and never adds a native --model flag', async () => {
  const { FakeWebSocket, created } = makeFakeWebSocket({ onFrame: answerCreate });
  const routeEnv = { ANTHROPIC_BASE_URL: `http://127.0.0.1:4323/r/${TEST_ROUTE}`, ANTHROPIC_AUTH_TOKEN: 'ctml_supplied' };
  const driver = createDevDriver({
    ctmPort: 4321, fetch: async () => resp(200), WebSocket: FakeWebSocket,
    deps: { leadRouteEnv: async () => routeEnv },
  });

  await driver.createSession({ role: 'lead', cwd: '/tmp/fc-cwd', model: TEST_MODEL, route: TEST_ROUTE });

  const frame = created[0].sent.find((f) => f.type === 'create');
  assert.deepEqual(frame.args, [], 'a routed lead must NOT get a native --model flag');
  assert.deepEqual(frame.env, routeEnv, 'msg.env rides the launch env (resolve-launch-params.js:449)');
  driver.close();
});

test('createSession refuses (typed) a routed lead it has no env for, rather than fabricating a token', async () => {
  const { FakeWebSocket } = makeFakeWebSocket();
  const driver = createDevDriver({ ctmPort: 4321, fetch: async () => resp(200), WebSocket: FakeWebSocket });
  await assert.rejects(
    () => driver.createSession({ role: 'lead', cwd: '/tmp/fc-cwd', model: TEST_MODEL, route: TEST_ROUTE }),
    (err) => err instanceof DriverUnsupportedError
      && err.code === 'routed_lead_unlaunchable'
      && /_launchLeadRoute|memory-only|step-up/.test(err.message)
      && err.whatWouldFixIt.length > 0,
  );
});

test('sendInput writes a terminal input frame and stopSession deletes through the API', async () => {
  const fetchCalls = [];
  const fetchImpl = async (url, opts = {}) => { fetchCalls.push({ url, method: opts.method || 'GET' }); return resp(200, { ok: true }); };
  const { FakeWebSocket, created } = makeFakeWebSocket({ onFrame: answerCreate });
  const driver = createDevDriver({ ctmPort: 4321, fetch: fetchImpl, WebSocket: FakeWebSocket });

  const { ctmSessionId } = await driver.createSession({ role: 'lead', cwd: '/tmp/fc-cwd', model: TEST_MODEL, route: 'native' });
  await driver.sendInput(ctmSessionId, 'hello');
  const input = created[0].sent.find((f) => f.type === 'input');
  assert.equal(input.id, ctmSessionId);
  assert.equal(input.data, 'hello\r');
  assert.equal(input.inputChannel, 'terminal');

  await driver.stopSession(ctmSessionId);
  const del = fetchCalls.find((c) => c.method === 'DELETE');
  assert.ok(del && del.url.includes(encodeURIComponent(ctmSessionId)), 'stopSession deletes the session through the API');
  assert.equal(created[0].readyState, 3);
});

/* ------------------------------------------------------------------ *
 * the delegate pick
 * ------------------------------------------------------------------ */

test('setDelegatePick writes the SESSION scope key on the dev CTM and reports it visible', async () => {
  const fetchCalls = [];
  const fetchImpl = async (url, opts = {}) => {
    fetchCalls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    if ((opts.method || 'GET') === 'PUT') return resp(200, { ok: true });
    return resp(200, { effective: { model: WORKER_MODEL, route_id: TEST_ROUTE } });
  };
  const driver = createDevDriver({ ctmPort: 4321, fetch: fetchImpl, WebSocket: makeFakeWebSocket().FakeWebSocket });

  const sessionId = 'session-abc';
  const pick = await driver.setDelegatePick({ ctmSessionId: sessionId, model: WORKER_MODEL, route: TEST_ROUTE });

  const put = fetchCalls.find((c) => c.method === 'PUT');
  assert.ok(put, 'the pick is written with a PUT');
  assert.equal(put.url, 'http://127.0.0.1:4321/api/models/delegate-prefs');
  assert.equal(put.body.scope_key, `session:${sessionId}`);
  assert.equal(put.body.model, WORKER_MODEL);
  assert.equal(put.body.route_id, TEST_ROUTE);
  assert.equal(put.body.lane, 'routed');
  // And it is read back on the very same route before "visible" is claimed.
  assert.ok(fetchCalls.some((c) => (c.method || 'GET') === 'GET' && c.url.includes(`ctm_session_id=${sessionId}`)));
  assert.equal(pick.visible, true);
});

/* ------------------------------------------------------------------ *
 * delegate / resume / wait
 * ------------------------------------------------------------------ */

test('delegate posts the caller identity, and resumeWorker re-supplies the remembered parent', async () => {
  const fetchCalls = [];
  const fetchImpl = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    fetchCalls.push({ url, method: opts.method || 'GET', body });
    if (url.endsWith('/api/sessions/delegate')) return resp(201, { ctm_session_id: 'worker-1', report_path: '/tmp/w1.md' });
    if (url.endsWith('/worker-resume')) return resp(202, { accepted: true, ctm_session_id: 'worker-1', report_path: '/tmp/w1.md' });
    return resp(200, {});
  };
  const driver = createDevDriver({ ctmPort: 4321, fetch: fetchImpl, WebSocket: makeFakeWebSocket().FakeWebSocket, token: 't0ken' });

  const delegated = await driver.delegate({ parentCtmSessionId: 'lead-1', cwd: '/tmp/cwd', briefPath: '/tmp/brief.md', workerProfile: 'review' });
  assert.equal(delegated.workerId, 'worker-1');
  assert.equal(delegated.reportPath, '/tmp/w1.md');
  const post = fetchCalls.find((c) => c.url.endsWith('/api/sessions/delegate'));
  assert.equal(post.method, 'POST');
  assert.equal(post.body.parent_agent_session_id, 'lead-1');
  assert.equal(post.body.worker_profile, 'review');
  assert.equal(post.body.brief_path, '/tmp/brief.md');
  assert.equal(post.body.model, '', 'the model comes from the session pick, never the delegate body');

  const resumed = await driver.resumeWorker({ workerId: 'worker-1', text: 'fix the diff' });
  assert.equal(resumed.workerId, 'worker-1');
  const resume = fetchCalls.find((c) => c.url.endsWith('/worker-resume'));
  assert.equal(resume.body.text, 'fix the diff');
  assert.equal(resume.body.parent_agent_session_id, 'lead-1', 'the parent recorded at delegate time is re-supplied');
  assert.ok(resume.body.clientMessageId, 'a client message id is always present');
});

test('waitWorker polls worker-status to a terminal state', async () => {
  const states = ['running', 'running', 'report_ready'];
  let calls = 0;
  const fetchImpl = async () => resp(200, { status: states[Math.min(calls++, states.length - 1)], report_path: '/tmp/r.md' });
  const driver = createDevDriver({
    ctmPort: 4321, fetch: fetchImpl, WebSocket: makeFakeWebSocket().FakeWebSocket,
    deps: { sleep: async () => {}, now: () => 0 },
  });
  const result = await driver.waitWorker('worker-1', { timeoutMs: 1000 });
  assert.equal(result.state, 'report_ready');
  assert.equal(result.reportPath, '/tmp/r.md');
  assert.equal(calls, 3);
});

/* ------------------------------------------------------------------ *
 * the cost reader
 * ------------------------------------------------------------------ */

/** Build a temp core.db + usage.db fixture and return their paths (and the temp root). */
function buildFixture({ workers = [], usage = [] } = {}) {
  const { DatabaseSync } = require('node:sqlite');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-cost-'));
  const coreDbPath = path.join(root, 'core.db');
  const usageDbPath = path.join(root, 'usage.db');

  const core = new DatabaseSync(coreDbPath);
  try {
    core.exec('CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT, launch_json TEXT, agent_session_id TEXT)');
    const ins = core.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, launch_json, agent_session_id) VALUES (?, ?, ?, ?)');
    for (const row of workers) ins.run(row.ctmSessionId, row.parentCtmSessionId || null, row.launchJson || null, row.agentSessionId || null);
  } finally {
    core.close();
  }

  const usageDb = new DatabaseSync(usageDbPath);
  try {
    usageDb.exec('CREATE TABLE usage_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, model TEXT, cost_micros INTEGER, ts TEXT)');
    const ins = usageDb.prepare('INSERT INTO usage_calls (session_id, model, cost_micros, ts) VALUES (?, ?, ?, ?)');
    for (const row of usage) ins.run(row.sessionId, row.model, row.costMicros, row.ts);
  } finally {
    usageDb.close();
  }

  return { root, coreDbPath, usageDbPath };
}

test('readCost sums the lead and its RECURSIVE worker descendants and splits reviewers per model', async () => {
  const fixture = buildFixture({
    workers: [
      { ctmSessionId: 'L1', parentCtmSessionId: null, launchJson: null, agentSessionId: null },       // the lead
      { ctmSessionId: 'W1', parentCtmSessionId: 'L1', launchJson: null, agentSessionId: null },        // a worker
      // A deeper worker whose ledger row is keyed by its PROVIDER transcript id, not its CTM id:
      // the reader must still attribute it (the alias step) and must still find it (recursion).
      { ctmSessionId: 'W2', parentCtmSessionId: 'W1', launchJson: null, agentSessionId: 'prov-w2' },
      { ctmSessionId: 'R1', parentCtmSessionId: 'L1', launchJson: JSON.stringify({ checkpointReviewId: 'rev-1' }), agentSessionId: null },
    ],
    usage: [
      { sessionId: 'L1', model: 'lead-model', costMicros: 1 * MICROS_PER_USD, ts: '2026-11-27T10:00:00.000Z' },
      { sessionId: 'L1', model: 'lead-model-2', costMicros: 0.05 * MICROS_PER_USD, ts: '2026-11-27T10:00:01.000Z' },
      { sessionId: 'W1', model: WORKER_MODEL, costMicros: 0.5 * MICROS_PER_USD, ts: '2026-11-27T10:00:02.000Z' },
      { sessionId: 'prov-w2', model: WORKER_MODEL, costMicros: 0.25 * MICROS_PER_USD, ts: '2026-11-27T10:00:03.000Z' },
      { sessionId: 'R1', model: 'review-model', costMicros: 0.1 * MICROS_PER_USD, ts: '2026-11-27T10:00:04.000Z' },
    ],
  });

  const cost = await readCost({ usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath, rootCtmSessionIds: ['L1'], settleMs: 400 });

  assert.equal(cost.usd, 1.9);
  // the lead's SECOND model is the legacy mid-conversation switch, so it is the TAKEOVER,
  // not the lead — the four parts still sum to the arm total (1 + 0.75 + 0.1 + 0.05).
  assert.equal(cost.lead, 1);
  assert.equal(cost.workers, 0.75);
  assert.equal(cost.reviewers, 0.1);
  assert.equal(cost.takeover, 0.05);
  // Each part is money rounded to 6 dp, so their IEEE-754 sum is not bit-identical to the rounded total
  // (1 + 0.75 + 0.1 + 0.05 === 1.9000000000000001): compare at the ledger's own precision.
  assert.ok(Math.abs((cost.lead + cost.workers + cost.reviewers + cost.takeover) - cost.usd) < 1e-9,
    'lead / workers / reviewers / takeover partition the total');
  assert.deepEqual(cost.byModel, { 'lead-model': 1, 'lead-model-2': 0.05, 'review-model': 0.1, [WORKER_MODEL]: 0.75 });
  assert.deepEqual(cost.models.lead, ['lead-model']);
  assert.deepEqual(cost.models.workers, [WORKER_MODEL]);
  assert.deepEqual(cost.models.reviewers, ['review-model']);
  assert.deepEqual(cost.models.takeover, ['lead-model-2']);
  assert.deepEqual(cost.calls, { 'lead-model': 1, 'lead-model-2': 1, 'review-model': 1, [WORKER_MODEL]: 2 });
  assert.equal(cost.settled, true, 'a stable ledger settles within the budget');
});

test('readCost honours the since/until window', async () => {
  const fixture = buildFixture({
    workers: [{ ctmSessionId: 'L1' }, { ctmSessionId: 'W1', parentCtmSessionId: 'L1' }],
    usage: [
      { sessionId: 'L1', model: 'lead-model', costMicros: 1 * MICROS_PER_USD, ts: '2026-11-27T10:00:00.000Z' },
      { sessionId: 'W1', model: WORKER_MODEL, costMicros: 0.5 * MICROS_PER_USD, ts: '2026-11-27T10:00:02.000Z' },
      { sessionId: 'W1', model: WORKER_MODEL, costMicros: 9 * MICROS_PER_USD, ts: '2000-01-01T00:00:00.000Z' },
    ],
  });

  const all = await readCost({ usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath, rootCtmSessionIds: ['L1'], settleMs: 0 });
  assert.equal(all.usd, 10.5, 'no window keeps every row');

  const windowed = await readCost({
    usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath, rootCtmSessionIds: ['L1'], settleMs: 0,
    since: '2020-01-01T00:00:00.000Z', until: '2030-01-01T00:00:00.000Z',
  });
  assert.equal(windowed.usd, 1.5, 'the pre-window row is dropped');
  assert.equal(windowed.workers, 0.5);
});

test('a NUMERIC window (epoch ms) drops a row before `since` and a row after `until`', async () => {
  // The defect: records store epoch ms NUMBER bounds, and `Date.parse(<number>)` is NaN, which read as
  // "in window" — so no window ever applied. usage_calls.ts is INTEGER epoch ms in the dev ledger.
  const { DatabaseSync } = require('node:sqlite');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-numwin-'));
  const usageDbPath = path.join(root, 'usage.db');
  const coreDbPath = path.join(root, 'core.db');
  const core = new DatabaseSync(coreDbPath);
  try {
    core.exec('CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT, launch_json TEXT, agent_session_id TEXT)');
    core.prepare('INSERT INTO worker_sessions VALUES (?, ?, ?, ?)').run('L1', null, null, null);
  } finally {
    core.close();
  }
  const usage = new DatabaseSync(usageDbPath);
  try {
    usage.exec('CREATE TABLE usage_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, model TEXT, cost_micros INTEGER, ts INTEGER)');
    const ins = usage.prepare('INSERT INTO usage_calls (session_id, model, cost_micros, ts) VALUES (?, ?, ?, ?)');
    ins.run('L1', 'lead-model', 1 * MICROS_PER_USD, 1000); // BEFORE since -> dropped
    ins.run('L1', 'lead-model', 2 * MICROS_PER_USD, 2000); // inside [1000, 2000]
    ins.run('L1', 'lead-model', 4 * MICROS_PER_USD, 3000); // AFTER until -> dropped
  } finally {
    usage.close();
  }

  // A numeric string bound compares like with like against the integer ts.
  const numeric = await readCost({ usageDbPath, coreDbPath, rootCtmSessionIds: ['L1'], since: '1000', until: 2000, settleMs: 0 });
  assert.equal(numeric.usd, 3, 'the before-since row ($1) and the after-until row ($4) are both dropped');

  // An ISO bound is the same instant, so the same row is selected.
  const iso = await readCost({
    usageDbPath, coreDbPath, rootCtmSessionIds: ['L1'], settleMs: 0,
    since: new Date(1000).toISOString(), until: new Date(3000).toISOString(),
  });
  assert.equal(iso.usd, 7, 'all three rows are inside the widened ISO window');

  // The predicate itself: a row strictly AFTER `until` is excluded (the top bound is inclusive).
  assert.equal(withinWindow(3000, 1000, 2000), false, 'a row after until is excluded');
  assert.equal(withinWindow(2000, 1000, 2000), true, 'until is inclusive');
  assert.equal(withinWindow(1000, 1000, 2000), true, 'since is inclusive');
  assert.equal(withinWindow('1500', 1000, 2000), true, 'a numeric-string row timestamp is compared as epoch ms');
  assert.equal(withinWindow('', 1000, 2000), true, 'a row with no timestamp is never silently dropped');
  assert.equal(withinWindow(3000, null, 2000), false, 'until alone still applies');
});

test('readCost reports settled:false when two consecutive reads disagree', async () => {
  // The injectable readOnce seam: the second read is a different ledger, so no two reads agree before
  // the budget runs out. A fake clock keeps the loop bounded with no real sleeping.
  let reads = 0;
  let clock = 1_000_000;
  const readOnce = async () => {
    reads += 1;
    return { total_usd: reads, lead_usd: reads, workers_usd: 0, reviewers_usd: 0, by_model: {}, models: { lead: [], workers: [], reviewers: [] }, calls: {} };
  };
  const cost = await readCost({
    readOnce,
    settleMs: 300,
    now: () => clock,
    sleep: async (ms) => { clock += ms + 100; },
  });
  assert.equal(cost.settled, false);
  assert.ok(reads >= 2, 'it keeps re-reading until the budget is out');
  assert.equal(cost.usd, reads, 'the last read is the reported one');
});

test('readCost reports settled:true as soon as two reads agree', async () => {
  let reads = 0;
  const readOnce = async () => {
    reads += 1;
    return { total_usd: 2.5, lead_usd: 2.5, workers_usd: 0, reviewers_usd: 0, by_model: {}, models: { lead: [], workers: [], reviewers: [] }, calls: {} };
  };
  const cost = await readCost({ readOnce, settleMs: 1_000 });
  assert.equal(cost.settled, true);
  assert.equal(cost.usd, 2.5);
  assert.equal(reads, 2, 'two agreeing reads are enough');
});

test('microsToUsd and the copied tree helpers behave as report.js does', () => {
  assert.equal(microsToUsd(MICROS_PER_USD), 1);
  assert.equal(microsToUsd(0), 0);
  const children = childIndex([
    { ctmSessionId: 'b', parentCtmSessionId: 'a' },
    { ctmSessionId: 'c', parentCtmSessionId: 'b' },
    { ctmSessionId: 'd', parentCtmSessionId: 'zz' },
  ]);
  assert.deepEqual(children.get('a'), ['b']);
  assert.deepEqual(descendantsOf('a', children).sort(), ['b', 'c']);
});

/* ------------------------------------------------------------------ *
 * recost: re-read every record through its stored window
 * ------------------------------------------------------------------ */

test('recost re-reads each record with its stored window, re-runs purity, and keeps the first reading', async () => {
  const recost = require('../bin/lib/fair-compare/cmd-recost');
  // The ledger now holds what the runner did NOT see at READY time (the async ingest caught up).
  const fixture = buildFixture({
    workers: [{ ctmSessionId: 'L1', parentCtmSessionId: null, launchJson: null, agentSessionId: null }],
    usage: [{ sessionId: 'L1', model: TEST_MODEL, costMicros: 2 * MICROS_PER_USD, ts: '2026-11-27T10:00:00.000Z' }],
  });
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-recost-'));
  const runId = 'r1';
  const runRoot = path.join(stateRoot, 'fair-compare', runId);
  const recordPath = path.join(runRoot, 'arms', 't1', 'OO', 'record.json');
  fs.mkdirSync(path.dirname(recordPath), { recursive: true });
  fs.writeFileSync(path.join(runRoot, 'run.json'), JSON.stringify({
    runId, seed: 1, models: { strong: { model: TEST_MODEL }, economy: { model: WORKER_MODEL } },
  }));
  // What the runner wrote at READY: a short reading (the ledger had not caught up yet) and its window.
  const atReady = {
    runId, taskId: 't1', arm: 'OO', status: 'ready', leadSessionId: 'L1', head: 'h1',
    costUsd: { usd: 0.5, models: { lead: [TEST_MODEL], workers: [], reviewers: [] } },
    costWindow: { rootCtmSessionIds: ['L1'], since: null, until: null },
  };
  fs.writeFileSync(recordPath, JSON.stringify(atReady));

  const result = await recost.run([
    '--run-id', runId, '--state-root', stateRoot,
    '--usage-db', fixture.usageDbPath, '--core-db', fixture.coreDbPath, '--settle-ms', '0',
  ]);

  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.json.records, [{ taskId: 't1', arm: 'OO', usd: 2, settled: false, pure: true }]);
  const rewritten = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(rewritten.costUsd.usd, 2, 'the settled reading becomes costUsd');
  assert.equal(rewritten.costUsdAtReady.usd, 0.5, 'the runner first reading is preserved');
  assert.deepEqual(rewritten.costWindow, { rootCtmSessionIds: ['L1'], since: null, until: null });
  assert.deepEqual(rewritten.costPurity, { pure: true, violations: [] });

  fs.rmSync(fixture.root, { recursive: true, force: true });
  fs.rmSync(stateRoot, { recursive: true, force: true });
});

test('recost refuses a run id whose run root does not exist', async () => {
  const recost = require('../bin/lib/fair-compare/cmd-recost');
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-recost-miss-'));
  const result = await recost.run(['--run-id', 'nope', '--state-root', stateRoot]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.json.error, 'run_not_found');
  fs.rmSync(stateRoot, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * claudeVersion takes CTM's resolver as an injected seam
 * ------------------------------------------------------------------ */

test('claudeVersion takes the injected resolver and never guesses', async () => {
  const withSeam = createDevDriver({ ctmPort: 4321, fetch: async () => resp(200), WebSocket: makeFakeWebSocket().FakeWebSocket, deps: { claudeCliVersion: async () => '1.2.3' } });
  assert.equal(await withSeam.claudeVersion(), '1.2.3');

  const nullSeam = createDevDriver({ ctmPort: 4321, fetch: async () => resp(200), WebSocket: makeFakeWebSocket().FakeWebSocket, deps: { claudeCliVersion: async () => null } });
  assert.equal(await nullSeam.claudeVersion(), null, 'an undiscoverable CLI reports null, never a fabricated version');

  // reach cut: the resolver is INJECTED, never required inside the driver (a static require
  // would put CTM's launch/session closure behind every importer — tools/test-reach-lint.js), so a
  // driver built without the seam refuses loudly instead of silently reporting "unknown".
  const noSeam = createDevDriver({ ctmPort: 4321, fetch: async () => resp(200), WebSocket: makeFakeWebSocket().FakeWebSocket });
  await assert.rejects(() => noSeam.claudeVersion(), /requires deps\.claudeCliVersion/);
});

/* ------------------------------------------------------------------ *
 * the probe's own argument parsing
 * ------------------------------------------------------------------ */

test('probe parses --flag value and --flag=value', () => {
  const args = probeParseArgs(['--seed-route', 'prov-1', '--strong-model=m', '--strong-route', 'r', '--dry']);
  assert.equal(args['seed-route'], 'prov-1');
  assert.equal(args['strong-model'], 'm');
  assert.equal(args['strong-route'], 'r');
  assert.equal(args.dry, true);
});

/* ------------------------------------------------------------------ *
 * the LANE driver (the harness as the dev program's EM)
 * ------------------------------------------------------------------ */

test('the LANE driver refuses every primary port', () => {
  for (const port of [3456, 3457, 3458, 3459]) {
    assert.throws(() => createLaneDriver({ ctmPort: port, fetch: async () => resp(200) }), /primary port/);
  }
  assert.throws(() => createLaneDriver({ ctmPort: 3455, fetch: async () => resp(200) }), /abuts/);
  const driver = createLaneDriver({ ctmPort: 4321, fetch: async () => resp(200) });
  assert.equal(driver.ctmPort, 4321);
});

test('every program call carries the Bearer + X-CTM-Session-Id headers and hits the right door', async () => {
  const board = {
    lanes: [{
      ticket_id: 'tkt-1', ctm_session_id: 'lead-1', reports: [{ state: 'ready', at: 't0' }],
      final_review: { rounds: 2, last_verdict: 'approve' }, model_choice: { source: 'escalation' },
      open_questions: [{ id: 'q1', question: 'which?', default: 'yes', blocking: false }], ended: null,
    }],
  };
  const { impl, calls } = laneFetch([
    ['/api/programs/staffing', () => resp(200, { ok: true })],
    ['/api/programs/mine/end', () => resp(200, { ok: true })],
    ['/api/programs/lanes/', () => resp(200, { ok: true })],
    ['/api/programs/prog-1/board', () => resp(200, board)],
    ['/api/programs/prog-1/lanes', () => resp(200, {
      ticket_id: 'tkt-1', ctm_session_id: 'lead-1', workspace: { path: '/tmp/clone/.claude/worktrees/x', branch: 'fc-x' }, model_choice: { source: 'default' },
    })],
    ['/api/programs', () => resp(200, { program_id: 'prog-1' })],
  ]);
  const driver = createLaneDriver({
    ctmPort: 4321, token: EM_TOKEN, emSessionId: EM_SESSION, fetch: impl,
    dataDir: '/tmp/does-not-exist-fc',
    deps: { coreReader: async () => ({ reports: [], finalReviews: [], questions: { open: [], defaulted: [] } }) },
  });

  const program = await driver.startProgram({ title: 'fc-t1' });
  assert.equal(program.programId, 'prog-1');
  await driver.setStaffing({ role: 'tl', harness: 'claude-code', model: 'strong-model', route: 'strong-route', effort: 'e1', said: 'owner words' });
  const lane = await driver.createLane({
    programId: 'prog-1', slug: 'fc-t1-DD', repoRoot: '/tmp/clone', modelTier: 'economy', reviewPolicy: 'final',
    scopeMd: 'the brief', sourceMd: 'Replayed task; see scope.', doneCriteria: ['a', 'b'],
  });
  assert.deepEqual(
    { ticketId: lane.ticketId, leadSessionId: lane.leadSessionId, workspacePath: lane.workspacePath, branch: lane.branch },
    { ticketId: 'tkt-1', leadSessionId: 'lead-1', workspacePath: '/tmp/clone/.claude/worktrees/x', branch: 'fc-x' },
  );
  const snap = await driver.laneSnapshot({ programId: 'prog-1', ticketId: 'tkt-1' });
  assert.equal(snap.leadSessionId, 'lead-1');
  assert.equal(snap.finalReviewSummary.last_verdict, 'approve');
  await driver.messageLane({ ticketId: 'tkt-1', text: 'proceed' });
  await driver.endLane({ ticketId: 'tkt-1', reason: 'arm_complete' });
  await driver.endProgram({ reason: 'task_complete' });

  // Every single call carried both headers.
  assert.ok(calls.length >= 6);
  for (const call of calls) {
    assert.equal(call.headers.authorization, `Bearer ${EM_TOKEN}`, `${call.method} ${call.url}`);
    assert.equal(call.headers['x-ctm-session-id'], EM_SESSION, `${call.method} ${call.url}`);
  }
  // The doors and their payloads.
  const post = (needle) => calls.find((c) => c.url.includes(needle));
  assert.equal(post('/api/programs/mine/end').method, 'POST');
  const start = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/programs'));
  assert.deepEqual(start.body, { title: 'fc-t1' });
  const staffing = post('/api/programs/staffing');
  assert.equal(staffing.method, 'PUT');
  assert.deepEqual(
    { role: staffing.body.role, harness: staffing.body.harness, model: staffing.body.model, said: staffing.body.said },
    { role: 'tl', harness: 'claude-code', model: 'strong-model', said: 'owner words' },
  );
  const laneCreate = post('/api/programs/prog-1/lanes');
  assert.deepEqual(laneCreate.body, {
    slug: 'fc-t1-DD', lane_class: 'implementation', why_session: 'multi_wp',
    scope_md: 'the brief', source_md: 'Replayed task; see scope.', repo_root: '/tmp/clone',
    model_tier: 'economy', review_policy: 'final', done_criteria: ['a', 'b'], harness: 'claude-code',
  });
  const msg = post('/api/programs/lanes/tkt-1/message');
  assert.deepEqual(msg.body, { text: 'proceed' });
  const end = post('/api/programs/lanes/tkt-1/end');
  assert.deepEqual(end.body, { reason: 'arm_complete' });
});

test('createLane sends work_type + scope_paths + override_reason in the door names, and invents none', async () => {
  const { impl, calls } = laneFetch([
    ['/api/programs/prog-1/lanes', () => resp(200, {
      ticket_id: 'tkt-1', ctm_session_id: 'lead-1', workspace: { path: '/tmp/clone/x', branch: 'fc-x' }, model_choice: { source: 'default' },
    })],
  ]);
  const driver = createLaneDriver({ ctmPort: 4321, token: EM_TOKEN, emSessionId: EM_SESSION, fetch: impl });

  // (1) Declared: the three fields ride the create body under the door's own snake_case names —
  // `lib/program/lane-create.js:148` reads `scope_paths`, `lib/program/lane-review-level.js:151` reads
  // `work_type`, and CTM's refuses an economy-led create with no work_type 400.
  await driver.createLane({
    programId: 'prog-1', slug: 'fc-t1-dd', repoRoot: '/tmp/clone', modelTier: 'economy', reviewPolicy: 'final',
    workType: 'tooling', scopePaths: ['tools/docs-index.js', 'tests/docs-index.test.js'], overrideReason: 'the arm policy is the condition',
  });
  const declared = calls.filter((c) => c.url.includes('/api/programs/prog-1/lanes'))[0];
  assert.equal(declared.body.work_type, 'tooling');
  assert.deepEqual(declared.body.scope_paths, ['tools/docs-index.js', 'tests/docs-index.test.js']);
  assert.equal(declared.body.override_reason, 'the arm policy is the condition');

  // (2) Undeclared: an ordinary create's body is byte-identical to what it was before (no
  // invented work_type, no empty scope_paths array, no empty override_reason).
  await driver.createLane({ programId: 'prog-1', slug: 'fc-t1-oo', repoRoot: '/tmp/clone', modelTier: 'default', reviewPolicy: 'none' });
  const plain = calls.filter((c) => c.url.includes('/api/programs/prog-1/lanes'))[1];
  assert.deepEqual(Object.keys(plain.body).sort(), ['done_criteria', 'harness', 'lane_class', 'model_tier', 'repo_root', 'review_policy', 'scope_md', 'slug', 'source_md', 'why_session']);
});

test('setDefaultRung writes default:<agent> and reads the DEFAULT row itself back', async () => {
  const fetchCalls = [];
  const fetchImpl = async (url, opts = {}) => {
    fetchCalls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    if ((opts.method || 'GET') === 'PUT') return resp(200, { row: { scope_key: 'default:claude', model: WORKER_MODEL } });
    return resp(200, { effective: { lane: 'routed', model: WORKER_MODEL, route_id: TEST_ROUTE } });
  };
  const driver = createLaneDriver({ ctmPort: 4321, token: EM_TOKEN, emSessionId: EM_SESSION, fetch: fetchImpl });

  const rung = await driver.setDefaultRung({ model: WORKER_MODEL, route: TEST_ROUTE });
  const put = fetchCalls.find((c) => c.method === 'PUT');
  assert.equal(put.url, 'http://127.0.0.1:4321/api/models/delegate-prefs');
  assert.equal(put.body.scope_key, 'default:claude');
  assert.equal(put.body.model, WORKER_MODEL);
  assert.equal(put.body.route_id, TEST_ROUTE);
  assert.equal(put.body.lane, 'routed');
  // The read-back asks for the DEFAULT ROW (agent, no session id): `effectiveDelegatePref` folds a
  // `session:<id>` row ABOVE it (../agent/brain/delegate-model-prefs-store.js:132), and run-em's own
  // preflight writes such a row on the EM — with a session id here the EM's Opus pick would shadow the
  // rung and every non-Opus arm would look un-launchable.
  const read = fetchCalls.find((c) => c.method === 'GET');
  assert.ok(read.url.includes('agent=claude'), read.url);
  assert.equal(read.url.includes('ctm_session_id'), false, 'the shadowing session rung is never asked for');
  assert.equal(rung.visible, true);

  // (2) A row that is not the one written is reported NOT visible — returned, never thrown.
  const stale = await createLaneDriver({
    ctmPort: 4321, token: EM_TOKEN, emSessionId: EM_SESSION,
    fetch: async (url, opts = {}) => ((opts.method || 'GET') === 'PUT'
      ? resp(200, { row: { scope_key: 'default:claude' } })
      : resp(200, { effective: { lane: 'routed', model: 'other-model', route_id: TEST_ROUTE } })),
  }).setDefaultRung({ model: WORKER_MODEL, route: TEST_ROUTE, timeoutMs: 0, pollMs: 1 });
  assert.equal(stale.visible, false);
  assert.equal(stale.effective.model, 'other-model');

  // (3) A REFUSED write is an error, not a silent invisible rung.
  await assert.rejects(
    () => createLaneDriver({ ctmPort: 4321, token: EM_TOKEN, emSessionId: EM_SESSION, fetch: async () => resp(400, { error: 'delegate_pref_invalid' }) })
      .setDefaultRung({ model: WORKER_MODEL, route: TEST_ROUTE }),
    (e) => e.code === 'delegate_rung_refused' && e.status === 400,
  );
});

test('endLane forwards the door outcome, so a dialog-blocked lane ends as the door accepts', async () => {  const { impl, calls } = laneFetch([['/api/programs/lanes/tkt-1/end', () => resp(200, { ok: true })]]);
  const driver = createLaneDriver({ ctmPort: 4321, token: EM_TOKEN, emSessionId: EM_SESSION, fetch: impl });
  await driver.endLane({ ticketId: 'tkt-1', reason: 'dialog_blocked', outcome: 'stopped' });
  const end = calls.find((c) => c.url.includes('/api/programs/lanes/tkt-1/end'));
  // `lib/program/program-ops.js#laneEnd` accepts exactly LANE_END_OUTCOMES. A dialog-blocked lane never
  // reported ready, so runTask's one `closeLane` names it `stopped` — the truthful outcome, and the one
  // the door accepts (an outcome-less end is refused `invalid_request` and leaves the lane open).
  assert.deepEqual(end.body, { reason: 'dialog_blocked', outcome: 'stopped' });
});

test('snapshotFromBoard parses the board lane row and laneSnapshot merges the core.db detail', async () => {
  const board = {
    lanes: [{
      ticket_id: 'tkt-1', ctm_session_id: 'lead-1', reports: [{ state: 'ready', at: 't0' }],
      final_review: { rounds: 1, last_verdict: 'request_changes', escalated_trigger: null },
      model_choice: { source: 'default', tier: 'economy' },
      open_questions: [{ id: 'q1', question: 'which?', default: 'yes', blocking: false }], ended: null,
      // the board's own stage verdict — a lane parked on a vendor dialog carries it.
      stage: { stage: 'blocked', block_code: 'dialog', dialog_id: 'dlg-7', dialog: { dialog_kind: 'folder_trust', excerpt: 'Trust this folder?' } },
    }, { ticket_id: 'tkt-2', ctm_session_id: 'lead-2' }],
  };
  const snap = snapshotFromBoard(board, 'tkt-1');
  assert.equal(snap.leadSessionId, 'lead-1');
  assert.deepEqual(snap.reports, [{ state: 'ready', at: 't0' }]);
  assert.deepEqual(snap.finalReviews, [], 'the board itself has no per-round rows');
  assert.equal(snap.finalReviewSummary.last_verdict, 'request_changes');
  assert.equal(snap.questions.open.length, 1);
  // `stage` is carried (object or null) — the runner types `blocked/dialog` as an infra defect.
  assert.deepEqual(snap.stage, board.lanes[0].stage, 'the board stage is carried verbatim');
  // A lane row with no (or a non-object) stage reads as null, so the runner can test it without a shape guard.
  assert.equal(snapshotFromBoard(board, 'tkt-2').stage, null);
  assert.equal(snapshotFromBoard({ lanes: [{ ticket_id: 'tkt-3', stage: 'blocked' }] }, 'tkt-3').stage, null, 'a non-object stage reads as null');
  assert.equal(snapshotFromBoard(board, 'nope'), null);

  // With a core reader supplying the detailed rows, those win over the board summary.
  const driver = createLaneDriver({
    ctmPort: 4321, fetch: async () => resp(200, board),
    deps: {
      coreReader: async () => ({
        reports: [{ state: 'done', at: 't9' }],
        finalReviews: [{ round: 1, head: 'h1', verdict: 'approve', state: 'done', escalatedTrigger: null, settledAt: 't9' }],
        questions: { open: [], defaulted: [{ id: 'q2' }] },
      }),
    },
  });
  const merged = await driver.laneSnapshot({ programId: 'p', ticketId: 'tkt-1' });
  assert.deepEqual(merged.reports, [{ state: 'done', at: 't9' }]);
  assert.equal(merged.finalReviews.length, 1);
  assert.equal(merged.questions.defaulted.length, 1);
});

test('cost.js classifies a finalReviewId worker as a reviewer (and readCost splits it)', async () => {
  assert.equal(isReviewerWorker({ launchJson: JSON.stringify({ finalReviewId: 'fr-1' }) }), true);
  assert.equal(isReviewerWorker({ launchJson: JSON.stringify({ checkpointReviewId: 'cp-1' }) }), true);
  assert.equal(isReviewerWorker({ launchJson: JSON.stringify({}) }), false);
  assert.equal(isReviewerWorker({ launchJson: null }), false);

  const fixture = buildFixture({
    workers: [
      { ctmSessionId: 'L1', parentCtmSessionId: null },
      { ctmSessionId: 'R1', parentCtmSessionId: 'L1', launchJson: JSON.stringify({ finalReviewId: 'fr-1' }) },
    ],
    usage: [
      { sessionId: 'L1', model: 'lead-model', costMicros: MICROS_PER_USD, ts: '2026-11-27T10:00:00.000Z' },
      { sessionId: 'R1', model: 'review-model', costMicros: MICROS_PER_USD, ts: '2026-11-27T10:00:01.000Z' },
    ],
  });
  const cost = await readCost({ usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath, rootCtmSessionIds: ['L1'], settleMs: 0 });
  assert.equal(cost.reviewers, 1);
  assert.deepEqual(cost.models.reviewers, ['review-model']);
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * transient READ retry (one board 500 ended the run)
 * ------------------------------------------------------------------*/

/**
 * The driver's INJECTED sleeper/clock: it records the backoff it was asked to wait and never
 * runs a timer, so the bounded backoff is asserted without waiting ~2 real minutes.
 */
function makeRetryTiming() {
  const delays = [];
  return { delays, sleep: async (ms) => { delays.push(ms); }, now: () => 0 };
}

/** A lane driver whose core.db detail read is stubbed out (these tests never touch a real core.db). */
function laneDriverWith(fetchImpl, timing) {
  return createLaneDriver({
    ctmPort: 4321, token: EM_TOKEN, emSessionId: EM_SESSION, fetch: fetchImpl,
    deps: {
      ...timing,
      coreReader: async () => ({ reports: [], finalReviews: [], questions: { open: [], defaulted: [] } }),
    },
  });
}

test('isTransientRead classifies 5xx / a lock-busy body / a transport throw — never a 4xx', () => {
  assert.equal(isTransientRead(null), true, 'a missing response (a failed fetch) is transient');
  assert.equal(isTransientRead({ status: 500, text: '{"error":"internal_error"}' }), true);
  assert.equal(isTransientRead({ status: 200, text: '{"summary":"SQLite write lock busy in a lane report"}' }), false, 'a 2xx is served even if its body quotes lock text');
  assert.equal(isTransientRead({ status: 409, text: 'database is locked' }), true);
  // A refusal the caller OWNS is not transient: it is surfaced on the first attempt.
  assert.equal(isTransientRead({ status: 404, text: 'no such lane' }), false);
  assert.equal(isTransientRead({ status: 400, text: 'bad request' }), false);
  assert.equal(isTransientRead({ status: 200, text: '{"lanes":[]}' }), false);
  assert.equal(READ_RETRY_ATTEMPTS, 6);
  assert.deepEqual(READ_RETRY_DELAYS_MS, [4000, 8000, 16000, 32000, 60000]);
});

test('a board GET that 500s twice then succeeds is retried and the run continues', async () => {
  const timing = makeRetryTiming();
  const board = { lanes: [{ ticket_id: 'tkt-1', ctm_session_id: 'lead-1', reports: [{ state: 'ready', at: 't0' }] }] };
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    // The replay shape: a lock-busy 500 (the dev CTM's own body), then a transport reset, then the read.
    if (calls === 1) return resp(500, { error: 'internal_error', detail: 'SQLite write lock busy pid=12345 label=transaction' });
    if (calls === 2) throw new Error('ECONNRESET');
    return resp(200, board);
  };
  const driver = laneDriverWith(fetchImpl, timing);

  const snap = await driver.laneSnapshot({ programId: 'prog-1', ticketId: 'tkt-1' });

  assert.equal(snap.leadSessionId, 'lead-1', 'the read lands and the run continues');
  assert.equal(calls, 3, 'two transient failures, then the success');
  assert.equal(driver.retryCount(), 2, 'both retries are counted');
  assert.deepEqual(timing.delays, READ_RETRY_DELAYS_MS.slice(0, 2), 'the INJECTED sleeper carries the bounded backoff');
});

test('an exhausted retry fails exactly as today, with the LAST error', async () => {
  const timing = makeRetryTiming();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    const detail = `attempt-${calls} lock busy`;
    return resp(500, { code: 'internal_error', detail });
  };
  const driver = laneDriverWith(fetchImpl, timing);

  await assert.rejects(
    () => driver.laneSnapshot({ programId: 'prog-1', ticketId: 'tkt-1' }),
    (err) => err.name === 'DriverHttpError' && err.status === 500
      && /board refused \(500\)/.test(err.message)
      && err.message.includes(`attempt-${READ_RETRY_ATTEMPTS}`),   // the LAST body, never the first
  );
  assert.equal(calls, READ_RETRY_ATTEMPTS, 'the attempts are bounded (6), never unbounded');
  assert.equal(driver.retryCount(), READ_RETRY_ATTEMPTS - 1);
  assert.equal(timing.delays.length, READ_RETRY_ATTEMPTS - 1, 'five backoffs over ~2 min');
});

test('a 4xx read is NOT retried — a real refusal is surfaced on the first attempt', async () => {
  const timing = makeRetryTiming();
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return resp(404, { code: 'lane_unknown' }); };
  const driver = laneDriverWith(fetchImpl, timing);

  await assert.rejects(() => driver.laneSnapshot({ programId: 'prog-1', ticketId: 'nope' }), /board refused \(404\)/);
  assert.equal(calls, 1);
  assert.equal(driver.retryCount(), 0);
  assert.deepEqual(timing.delays, []);
});

test('every other idempotent read the EM polls is retried too (staffing, delegate pick, worker status)', async () => {
  const timing = makeRetryTiming();
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.includes('/api/programs/staffing')) return resp(503, { detail: 'core.db.write-lock busy' });
    if (url.includes('/api/models/delegate-prefs')) return resp(500, { error: 'internal_error' });
    if (url.includes('/worker-status')) return resp(502, { error: 'internal_error' });
    return resp(200, {});
  };
  const driver = laneDriverWith(fetchImpl, timing);

  // Each read fails TRANSIENTLY on every attempt, so each ends with the LAST response (today's error).
  await assert.rejects(() => driver.readStaffing(), /staffing read refused \(503\)/);
  const pick = await driver.readDelegatePick({ ctmSessionId: 's1' });
  assert.equal(pick.status, 500, 'readDelegatePick reports the LAST status rather than throwing (its 4xx/5xx is data)');
  assert.equal(pick.visible, false);
  const worker = await driver.waitWorker('w1', { timeoutMs: 0 });
  assert.equal(worker.timedOut, true, 'waitWorker still reports its own timeout rather than throwing');

  assert.equal(seen.length, READ_RETRY_ATTEMPTS * 3, 'each of the three polled reads was attempted six times');
  assert.equal(driver.retryCount(), (READ_RETRY_ATTEMPTS - 1) * 3, 'every retried probe is counted');
  assert.equal(timing.delays.length, (READ_RETRY_ATTEMPTS - 1) * 3);
});

test('a WRITE is never retried (start/staffing/lane/message/end doors, one attempt each)', async () => {
  const timing = makeRetryTiming();
  const calls = [];
  const fetchImpl = async (url, opts = {}) => { calls.push({ url, method: opts.method || 'GET' }); return resp(500, { code: 'internal_error' }); };
  const driver = laneDriverWith(fetchImpl, timing);

  await assert.rejects(() => driver.startProgram({ title: 'fc-t' }), /program_start refused \(500\)/);
  await assert.rejects(() => driver.setStaffing({ role: 'tl' }), /staffing refused \(500\)/);
  await assert.rejects(() => driver.createLane({ programId: 'p', slug: 'fc-x' }), /lane_create refused \(500\)/);
  await assert.rejects(() => driver.messageLane({ ticketId: 'tkt-1', text: 'go' }), /lane_message refused \(500\)/);
  await assert.rejects(() => driver.endLane({ ticketId: 'tkt-1' }), /lane_end refused \(500\)/);
  await assert.rejects(() => driver.endProgram({}), /program_end refused \(500\)/);

  assert.equal(calls.length, 6, 'every write door was attempted exactly ONCE (a retried write can duplicate)');
  assert.ok(calls.every((c) => c.method !== 'GET'), 'all six calls were writes');
  assert.equal(driver.retryCount(), 0, 'a write refusal never counts as a retry');
  assert.deepEqual(timing.delays, [], 'a write never waits');
});

/* ------------------------------------------------------------------ *
 * reviewer attribution is counted once, and never leaks into the first draft
 * ------------------------------------------------------------------*/

const FIX13_STRONG = 'claude-opus-5-5';
const FIX13_ECONOMY = 'deepseek-v4p1-flash';
const FIX13_RUN_CONFIG = {
  runId: 'run-fixture',
  models: { strong: { model: FIX13_STRONG }, economy: { model: FIX13_ECONOMY } },
};

/**
 * The second-attempt DL shape: a program FINAL reviewer (`finalReviewId`) that also hangs UNDER the
 * lead in `worker_sessions`, with the runner naming it BOTH as a lead root and as a reviewer root. The
 * lead spent 0.272077 (economy) and the reviewer 1.289888 (Opus).
 */
function buildReviewerDescendsFixture() {
  return buildFixture({
    workers: [
      { ctmSessionId: 'L1', parentCtmSessionId: null },
      { ctmSessionId: 'R1', parentCtmSessionId: 'L1', launchJson: JSON.stringify({ finalReviewId: 'fr-1' }) },
    ],
    usage: [
      { sessionId: 'L1', model: FIX13_ECONOMY, costMicros: 0.272077 * MICROS_PER_USD, ts: '2026-11-27T10:00:00.000Z' },
      { sessionId: 'R1', model: FIX13_STRONG, costMicros: 1.289888 * MICROS_PER_USD, ts: '2026-11-27T10:00:04.000Z' },
    ],
  });
}

test('a reviewer descending from the lead counts ONCE, under reviewers only', async () => {
  const fixture = buildReviewerDescendsFixture();
  // The runner's DL window: rootCtmSessionIds names the lead AND the reviewer root; reviewerRootIds names
  // the reviewer root again — the exact double-naming that produced lead 1.561965 and 2x Opus.
  const cost = await readCost({
    usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath,
    rootCtmSessionIds: ['L1', 'R1'], reviewerRootIds: ['R1'], settleMs: 0,
  });
  assert.equal(cost.lead, 0.272077, 'the lead third excludes the reviewer money');
  assert.equal(cost.workers, 0);
  assert.equal(cost.reviewers, 1.289888, 'the reviewer is counted exactly once');
  assert.equal(cost.usd, 1.561965, 'total = lead + reviewer, no double count');
  assert.deepEqual(cost.models.lead, [FIX13_ECONOMY]);
  assert.deepEqual(cost.models.reviewers, [FIX13_STRONG]);
  assert.equal(cost.byModel[FIX13_STRONG], 1.289888, 'Opus appears once, never 2x');
  // The corrected DL post_review attribution raises NO false "lead used opus" setup defect.
  const purity = checkArmPurity('DL', cost, FIX13_RUN_CONFIG, { segment: DL_SEGMENTS.POST_REVIEW });
  assert.deepEqual(purity.violations, []);
  assert.equal(purity.pure, true);
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

test('the first draft (DD / deepseek_first_draft) excludes reviewer rows ENTIRELY', async () => {
  const fixture = buildReviewerDescendsFixture();
  // The DD row / first-draft segment: the `until` bound was first-draft detection, which landed AFTER the review opened, so
  // the window must drop the reviewer rows outright (`excludeReviewers`) — a review is not the draft.
  const cost = await readCost({
    usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath,
    rootCtmSessionIds: ['L1'], reviewerRootIds: [], excludeReviewers: true, settleMs: 0,
  });
  assert.equal(cost.reviewers, 0, 'no reviewer money in the draft');
  assert.equal(cost.usd, 0.272077, 'the draft is the lead only');
  assert.deepEqual(cost.models.reviewers, []);
  assert.equal(Object.prototype.hasOwnProperty.call(cost.byModel, FIX13_STRONG), false, 'no strong row in the draft');
  // Both the DD record and the DL first-draft segment are pure on the corrected attribution.
  assert.equal(checkArmPurity('DD', cost, FIX13_RUN_CONFIG).pure, true);
  assert.equal(checkArmPurity('DL', cost, FIX13_RUN_CONFIG, { segment: DL_SEGMENTS.FIRST_DRAFT }).pure, true);
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

test('a REAL strong row from a DD lead or worker IS still flagged', () => {
  // The fix must not neuter the gate: a genuine strong-model row attributed to the DD LEAD or a worker
  // is still impure, and a strong row in the first draft still trips the (d) byModel check.
  const leadStrong = { models: { lead: [FIX13_STRONG], workers: [], reviewers: [] }, byModel: { [FIX13_STRONG]: 1 } };
  assert.equal(checkArmPurity('DD', leadStrong, FIX13_RUN_CONFIG).pure, false);
  const workerStrong = { models: { lead: [FIX13_ECONOMY], workers: [FIX13_STRONG], reviewers: [] }, byModel: {} };
  assert.equal(checkArmPurity('DD', workerStrong, FIX13_RUN_CONFIG).pure, false);
  const draftByModel = { models: { lead: [FIX13_ECONOMY], workers: [], reviewers: [] }, byModel: { [FIX13_STRONG]: 0.1 } };
  assert.equal(checkArmPurity('DL', draftByModel, FIX13_RUN_CONFIG, { segment: DL_SEGMENTS.FIRST_DRAFT }).pure, false);
});

/* ------------------------------------------------------------------ *
 * the lane end door carries the outcome the door requires
 * ------------------------------------------------------------------*/

test('endLane sends `outcome` + `accept_unverified_reason`, and invents neither', async () => {
  const { impl, calls } = laneFetch([
    ['/api/programs/lanes/', () => resp(200, { ok: true })],
  ]);
  const driver = createLaneDriver({ ctmPort: 4321, token: EM_TOKEN, emSessionId: EM_SESSION, fetch: impl });
  const bodyOf = () => calls[calls.length - 1].body;

  // A `completed` replay lane carries BOTH: the door's outcome name AND accept reason (a replay
  // lane never lands, so the gate would otherwise hold `completed_unverified` and leave the lane open).
  await driver.endLane({
    ticketId: 'tkt-1', reason: 'arm_complete', outcome: 'completed',
    acceptUnverifiedReason: 'the frozen hidden grader is the evidence; a replay lane never lands.',
  });
  assert.deepEqual(bodyOf(), {
    reason: 'arm_complete', outcome: 'completed',
    accept_unverified_reason: 'the frozen hidden grader is the evidence; a replay lane never lands.',
  });

  // A `stopped` (never-ready) lane sends the outcome and NO accept reason — the flag is never invented.
  await driver.endLane({ ticketId: 'tkt-1', reason: 'nudge_exhausted', outcome: 'stopped' });
  assert.deepEqual(bodyOf(), { reason: 'nudge_exhausted', outcome: 'stopped' });

  // The old call shape (no outcome/reason) still posts the same EMPTY body it always did — the door is
  // what refuses it (`invalid_request`), the driver never guesses an outcome on the caller's behalf.
  await driver.endLane({ ticketId: 'tkt-1' });
  assert.deepEqual(bodyOf(), {});
  assert.equal(driver.retryCount(), 0, 'a write door is attempted exactly once');
});

/* ------------------------------------------------------------------ *
 * the LAUNCH WINDOW the runner drives — rung before create, pick after — and the
 * `work_type` every `lane_create` must declare (an economy-led lane is refused 400 without it).
 * Moved here from tests/fair-compare-runner.test.js (which was at the file-size cap): the harness
 * below is that file's, copied rather than shared, exactly as tests/fair-compare-dialog.test.js does.
 * `gitIn` (tests/helpers/git-repo-fixture.js) keeps the git spawn off this file's spine, so it stays
 * unit-tier (tools/classify-test-tier.js SPAWN_CALL_RE).
 * ------------------------------------------------------------------*/

const RUN_CONFIG = {
  runId: 'run-fixture',
  seed: 20261127,
  ctmSha: 'abc1234',
  models: { strong: { model: 'strong-model', route: 'strong-route' }, economy: { model: 'economy-model', route: 'economy-route' } },
};
const CAPS = {
  totalUsd: 100, runUsd: 15, runWallMs: 1000000, pollMs: 50, idleNudgeMs: 1000000,
  concurrency: 3, effort: 'e1', maxObservedRounds: 6,
};

/** The harness git seam: `git(args, {cwd})` -- argv, never a shell. */
function gitDep(args, { cwd } = {}) {
  return gitIn(cwd)(...args);
}

/** A temp source repo with a `base` commit and a later `future` commit (the forbidden object). */
function makeSourceRepo(root) {
  const dir = path.join(root, 'source');
  fs.mkdirSync(dir, { recursive: true });
  gitDep(['init', '-q', '-b', 'main'], { cwd: dir });
  gitDep(['config', 'user.email', 'src@invalid'], { cwd: dir });
  gitDep(['config', 'user.name', 'src'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
  gitDep(['add', '-A'], { cwd: dir });
  gitDep(['commit', '-q', '-m', 'base', '--no-gpg-sign'], { cwd: dir });
  const base = gitDep(['rev-parse', 'HEAD'], { cwd: dir }).trim();
  fs.writeFileSync(path.join(dir, 'future.txt'), 'future\n');
  gitDep(['add', '-A'], { cwd: dir });
  gitDep(['commit', '-q', '-m', 'future', '--no-gpg-sign'], { cwd: dir });
  const future = gitDep(['rev-parse', 'HEAD'], { cwd: dir }).trim();
  return { dir, base, future };
}

/** The minimal inline `replay` dep: a real `git clone` of the source, checked out at base. */
function makeReplay(source) {
  return {
    createReplayClone({ base, dest, git = gitDep }) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      git(['clone', '-q', '--no-hardlinks', source, dest]);
      git(['checkout', '-q', '-B', 'main', base], { cwd: dest });
      try { git(['remote', 'remove', 'origin'], { cwd: dest }); } catch { /* expected: no origin */ }
    },
    prepareCloneEnv({ clone }) {
      fs.mkdirSync(path.join(clone, '.fair-compare'), { recursive: true });
    },
    assertNoFuture({ clone, forbidden, git = gitDep }) {
      for (const sha of forbidden || []) {
        if (!sha) continue;
        try {
          git(['cat-file', '-e', sha], { cwd: clone });
        } catch {
          continue; // expected: object absent -> not reachable
        }
        const err = new Error('future_object_reachable');
        err.code = 'future_object_reachable';
        throw err;
      }
    },
  };
}

/** A fake clock whose `sleep` only advances time -- no timer, no real wait. */
function makeClock(start = 1000000) {
  const state = { t: start };
  return { now: () => state.t, sleep: async (ms) => { state.t += Number(ms) || 0; }, at: () => state.t };
}

function makeTask(source, over = {}) {
  return {
    taskId: 'fixture-task',
    slug: 'fixture-task',
    base: source.base,
    landedMerge: '0'.repeat(40),
    laneTip: '1'.repeat(40),
    doneCriteria: ['The obvious thing works', 'No new files at the repo root'],
    ...over,
  };
}

function makeDeps({ driver, replay, clock, spentSoFar = null, readCost }) {
  return {
    driver,
    replay,
    clock: clock.now,
    sleep: clock.sleep,
    git: gitDep,
    readCost: readCost || driver.readCost.bind(driver),
    spentSoFar,
    log: () => {},
  };
}

test('work_type is a property of the TASK (explicit table -> src_files -> default)', () => {
  // The two frozen tasks carry an EXPLICIT value: both are behaviour-changing tooling.
  assert.deepEqual(taskWorkType({ taskId: 'docs-index-determinism' }), { workType: 'tooling', workTypeSource: 'table' });
  assert.deepEqual(taskWorkType({ taskId: 'h3-port-regex' }), { workType: 'tooling', workTypeSource: 'table' });
  assert.deepEqual(Object.keys(TASK_WORK_TYPE).sort(), ['docs-index-determinism', 'h3-port-regex']);
  // An UNKNOWN task derives from its own files through the rule's forced-tooling list, so a new
  // task can never send nothing.
  for (const f of [`${ROOT_BIN}/test-hygiene-lint.js`, `${ROOT_BIN}/sub/generate-index.js`, `${ROOT_BIN}/docs-index.js`]) {
    assert.deepEqual(taskWorkType({ taskId: 'new-task', srcFiles: [f] }), { workType: 'tooling', workTypeSource: 'src_files' }, f);
  }
  // Anything else: the default — a coding change, one final review — never an empty string.
  assert.deepEqual(taskWorkType({ taskId: 'new-task', srcFiles: ['lib/foo.js'] }), { workType: 'bugfix', workTypeSource: 'default' });
  assert.deepEqual(taskWorkType({ taskId: 'x' }), { workType: 'bugfix', workTypeSource: 'default' });
  assert.deepEqual(taskWorkType(undefined), { workType: 'bugfix', workTypeSource: 'default' });
  assert.equal(taskWorkType({ taskId: '', srcFiles: [`${ROOT_BIN}/docs-index.js`] }).workTypeSource, 'src_files', 'no table row -> derive');

  // scope_paths are the task's own srcFiles; whitespace-only entries are dropped, never sent empty.
  assert.deepEqual(taskScopePaths({ srcFiles: ['tools/docs-index.js', ' tests/x.test.js ', '   '] }), ['tools/docs-index.js', ' tests/x.test.js ']);
  assert.deepEqual(taskScopePaths({ srcFiles: [] }), []);
  assert.deepEqual(taskScopePaths({}), []);
});

test('reviewArgsFor keeps each arm policy and states the override on EVERY lane', () => {
  for (const arm of ['OO', 'OL', 'DD', 'DL']) {
    assert.equal(reviewArgsFor(arm).reviewPolicy, laneParamsFor(arm).reviewPolicy, `${arm}: the arm policy is UNCHANGED`);
  }
  // the reason rides EVERY lane. Only the arms that REQUEST the economy tier used to get
  // it, but the door also calls a lane economy-led when its lead model IS the stored delegate default — which
  // the launch window makes true for OO (it writes the strong rung right before the OO create), so OO's
  // `none` policy would otherwise be refused 400 against its `tooling` floor of `final2`.
  for (const arm of ['OO', 'OL', 'DD', 'DL']) {
    assert.equal(reviewArgsFor(arm).overrideReason, ARM_REVIEW_OVERRIDE_REASON, `${arm}: carries the reason`);
  }
  assert.deepEqual(reviewArgsFor('OO'), { reviewPolicy: 'none', overrideReason: ARM_REVIEW_OVERRIDE_REASON });
  assert.deepEqual(reviewArgsFor('OL'), { reviewPolicy: 'none', overrideReason: ARM_REVIEW_OVERRIDE_REASON });
  assert.equal(reviewArgsFor('DD').overrideReason, ARM_REVIEW_OVERRIDE_REASON);
  assert.equal(reviewArgsFor('DL').overrideReason, ARM_REVIEW_OVERRIDE_REASON);
  // The reason says the truth: the level's own review is not what the arm runs.
  assert.match(ARM_REVIEW_OVERRIDE_REASON, /NOT what this arm runs/);
});

test('every arm writes its OWN worker rung BEFORE the lane create, then its session pick', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-launch-window-'));
  const source = makeSourceRepo(root);
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { OO: { kind: 'noop-ready' }, OL: { kind: 'noop-ready' }, DD: { kind: 'noop-ready' }, review: ['approve'] },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({ task, runRoot: path.join(root, 'run'), hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, briefText: 'brief' });

  const creates = driver.calls.filter((c) => c.op === 'createLane');
  const launchOps = new Set(['setDefaultRung', 'createLane', 'setDelegatePick']);
  assert.equal(creates.length, 3, 'one lane per runnable arm');
  for (const create of creates) {
    const arm = create.args.arm;
    const own = resolveArmModels(arm, RUN_CONFIG).worker.model;
    // (1) The create itself saw THIS arm's rung — not another arm's, and not the run-wide economy rung
    // `cmd-run.js` wrote once at startup (a defect: OO launched under deepseek).
    assert.equal(create.args.rungModel, own, `${arm}: created under its own worker rung`);
    // (2) The window ORDER: this arm's rung write is the LAUNCH call immediately before the create (a
    // lane already running may log a read in between), and exactly one session pick follows it, for the
    // lead this create returned — so no other arm's launch interleaves this one.
    const i = driver.calls.indexOf(create);
    const priorLaunch = driver.calls.slice(0, i).filter((c) => launchOps.has(c.op)).pop();
    assert.equal(priorLaunch.op, 'setDefaultRung', `${arm}: rung written before the create`);
    assert.equal(priorLaunch.args.model, own);
    const picks = driver.calls.filter((c) => c.op === 'setDelegatePick' && c.args.ctmSessionId === create.args.leadSessionId);
    assert.equal(picks.length, 1, `${arm}: exactly one session pick for the created lead`);
    assert.equal(picks[0].args.model, own);
  }
  // OO is the arm this case exists for: its launch rung is the STRONG model, and the record proves it.
  const oo = records.find((r) => r.arm === 'OO');
  assert.equal(oo.conditions.workerModel, 'strong-model');
  assert.equal(oo.conditions.launchRungModel, 'strong-model');
  for (const rec of records) {
    assert.equal(rec.conditions.launchRungModel, rec.conditions.workerModel, `${rec.arm}: launch rung == its worker model`);
  }

  fs.rmSync(root, { recursive: true, force: true });
});

test('a rung or pick that never reads back is a recorded invalid, and its lane is ended', async () => {
  /** Run the OO arm once under a driver whose `wrap` decides which read-back never becomes visible. */
  const runInvisible = async (dirName, wrap) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), dirName));
    const source = makeSourceRepo(root);
    const clock = makeClock();
    const driver = wrap(createFakeDriver({ git: gitDep, clock: clock.now, script: { OO: { kind: 'noop-ready' } } }));
    const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });
    const records = await runTask({
      task: makeTask(source), runRoot: path.join(root, 'run'), hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
      caps: CAPS, deps, arms: ['OO'], briefText: 'brief',
    });
    fs.rmSync(root, { recursive: true, force: true });
    return { records, driver };
  };

  // (i) The rung never becomes visible: NO lane may be created (the lead would launch on a foreign
  // model), and the program still CLOSED — an un-launchable arm must not strand the EM as a member.
  {
    const { records, driver } = await runInvisible('fc-rung-invisible-', (base) => ({
      ...base,
      setDefaultRung: async (args) => ({ ...(await base.setDefaultRung(args)), visible: false, effective: { model: null } }),
    }));
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'invalid');
    assert.equal(records[0].reason, 'launch_rung_not_visible');
    assert.match(records[0].setupDefects[0], /^launch_rung_not_visible:/);
    assert.equal(driver.calls.filter((c) => c.op === 'createLane').length, 0, 'no lane was created');
    assert.equal(driver.calls.filter((c) => c.op === 'endProgram').length, 1);
  }

  // (ii) The lane IS created but the session pick never becomes visible: the lane is ENDED with it — an
  // open lane makes the door refuse `endProgram` -> the next task 409 `already_member`.
  {
    const { records, driver } = await runInvisible('fc-pick-invisible-', (base) => ({
      ...base, setDelegatePick: async () => ({ visible: false, effective: { model: null } }),
    }));
    const created = driver.calls.find((c) => c.op === 'createLane');
    assert.ok(created, 'the lane was created before its pick was refused');
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'invalid');
    assert.equal(records[0].reason, 'delegate_pick_not_visible');
    assert.match(records[0].setupDefects[0], /^delegate_pick_not_visible:/);
    assert.equal(records[0].leadSessionId, created.args.leadSessionId, 'the record names the lane it refused');
    const ends = driver.calls.filter((c) => c.op === 'endLane');
    assert.equal(ends.length, 1, 'the created lane was ended');
    assert.equal(ends[0].args.outcome, 'stopped');
    assert.equal(ends[0].args.reason, 'delegate_pick_not_visible');
    assert.equal(driver.calls.filter((c) => c.op === 'endProgram').length, 1, 'the program closed');
  }
});

test('every lane declares the task work_type + scope_paths, and every record records them', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-worktype-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source, { taskId: 'docs-index-determinism', srcFiles: ['tools/docs-index.js', 'tests/docs-index.test.js'] });
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { OO: { kind: 'noop-ready' }, OL: { kind: 'noop-ready' }, DD: { kind: 'noop-ready' }, review: ['approve'] },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({ task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, briefText: 'brief' });

  const creates = driver.calls.filter((c) => c.op === 'createLane');
  assert.equal(creates.length, 3);
  for (const c of creates) {
    assert.equal(c.args.workType, 'tooling', `${c.args.arm}: the task's own work_type`);
    assert.deepEqual(c.args.scopePaths, task.srcFiles, `${c.args.arm}: the task's own scope_paths`);
    assert.equal(c.args.reviewPolicy, laneParamsFor(c.args.arm).reviewPolicy, `${c.args.arm}: its own review policy`);
    // every lane carries the reason (floors OO/OL too — see `reviewArgsFor`).
    assert.equal(c.args.overrideReason, ARM_REVIEW_OVERRIDE_REASON, `${c.args.arm}: carries the override reason`);
  }
  // The SAME task declares the same work_type under EVERY arm, and every record records it beside the
  // model conditions (an AA report never has to re-derive the value).
  assert.equal(new Set(creates.map((c) => c.args.workType)).size, 1, 'one work_type per task, whatever the arm');
  for (const rec of records) {
    assert.equal(rec.conditions.workType, 'tooling', `${rec.arm}: conditions.workType`);
    assert.equal(rec.conditions.workTypeSource, 'table', `${rec.arm}: conditions.workTypeSource`);
    assert.deepEqual(rec.conditions.scopePaths, task.srcFiles, `${rec.arm}: conditions.scopePaths`);
  }

  fs.rmSync(root, { recursive: true, force: true });
});

test('the fake driver refuses exactly what the door refuses (economy-led + the floor)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-i6-mirror-'));
  const source = makeSourceRepo(root);
  const driver = createFakeDriver({ git: gitDep, clock: () => 0, models: { strong: 'strong-model', economy: 'economy-model' } });
  await driver.setStaffing({ role: 'tl', harness: 'claude-code', model: 'strong-model', route: 'strong-route' });
  const base = { programId: 'p', repoRoot: source.dir };
  const refusal = (field) => (err) => err.status === 400 && err.code === 'invalid_request' && err.field === field;

  // (1) NOT economy-led: the run-wide ECONOMY rung stands while a `default`-tier lane leads on the strong
  // model — the v34 state. No work_type and no reason are needed (this is why the docs-index OO lane of
  // the replay was created at all).
  await driver.setDefaultRung({ model: 'economy-model' });
  assert.ok((await driver.createLane({ ...base, slug: 'fc-a', modelTier: 'default', reviewPolicy: 'none' })).ticketId);

  // (2) economy-led by TIER: no work_type -> the door's own refusal, naming the field. (The fake's
  // `createLane` is a plain function, so the arrow must be ASYNC: Node's `assert.rejects` lets a
  // synchronous throw escape un-validated.)
  await assert.rejects(
    async () => driver.createLane({ ...base, slug: 'fc-b', modelTier: 'economy', reviewPolicy: 'final' }),
    refusal('work_type'),
  );

  // (3) economy-led by the LEAD MODEL == the rung standing at create time: this case exists for it. work_type declared, policy under the `tooling` floor, no reason -> refused.
  await driver.setDefaultRung({ model: 'strong-model' });
  await assert.rejects(
    async () => driver.createLane({ ...base, slug: 'fc-c', modelTier: 'default', reviewPolicy: 'none', workType: 'tooling', scopePaths: ['tools/docs-index.js'] }),
    refusal('review_policy'),
  );
  // The reason is what lets it through; a policy AT the floor needs nothing.
  assert.ok((await driver.createLane({ ...base, slug: 'fc-d', modelTier: 'default', reviewPolicy: 'none', workType: 'tooling', scopePaths: ['tools/docs-index.js'], overrideReason: 'why' })).ticketId);
  assert.ok((await driver.createLane({ ...base, slug: 'fc-e', modelTier: 'economy', reviewPolicy: 'final2', workType: 'tooling', scopePaths: ['tools/docs-index.js'] })).ticketId);
  // An unknown work_type is refused like a missing one.
  await assert.rejects(
    async () => driver.createLane({ ...base, slug: 'fc-f', modelTier: 'economy', reviewPolicy: 'final2', workType: 'nonsense' }),
    refusal('work_type'),
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test('OO under its OWN strong rung is CREATED (a `none` policy floored by `tooling` no longer 400s)', async () => {
  // Regression for the blocking defect: the launch window writes the OO worker rung (the strong model)
  // right before the OO create, so the OO lead IS the delegate default and its `tooling` work
  // type floors it at `final2`. Before the always-send fix, `reviewArgsFor('OO')` sent no reason and the
  // create was refused — this test fails there and passes now.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-i6-oo-created-'));
  const source = makeSourceRepo(root);
  const clock = makeClock();
  const task = makeTask(source, { taskId: 'docs-index-determinism', srcFiles: ['tools/docs-index.js'] });
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    models: { strong: 'strong-model', economy: 'economy-model' },
    script: { OO: { kind: 'noop-ready' } },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot: path.join(root, 'run'), hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
    caps: CAPS, deps, arms: ['OO'], briefText: 'brief',
  });

  const create = driver.calls.find((c) => c.op === 'createLane');
  assert.ok(create, 'the OO lane was created (the door did not refuse it)');
  assert.equal(create.args.rungModel, 'strong-model', 'OO leads on the strong model == its own rung (economy-led)');
  assert.equal(create.args.workType, 'tooling');
  assert.equal(create.args.overrideReason, ARM_REVIEW_OVERRIDE_REASON, 'and the create still carries the reason');
  assert.equal(driver.calls.filter((c) => c.op === 'createLaneRefused').length, 0, 'no refusal was ever thrown');
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'ready', "OO is READY, not refused \"below this lane's 'final2'\"");
  assert.equal(records[0].conditions.launchRungModel, 'strong-model');

  fs.rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * fair-compare `--force-t4`: the seed's head resolver. LANE-START
 * mode (the runner's own call, right after `createLane`) resolves the
 * lane's BASE commit; REVIEW-HEAD mode resolves a real ANCESTOR of the
 * review head — never the review head itself (would reuse that row).
 * ------------------------------------------------------------------ */

test('force-t4: resolveSeedHead resolves the BASE in lane-start mode and an ANCESTOR in review-head mode', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-force-t4-head-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = makeSourceRepo(root);
  const git = (args, { cwd } = {}) => gitDep(args, { cwd: cwd || source.dir });
  const head = git(['rev-parse', 'HEAD']).trim();
  assert.notEqual(head, source.base);
  // LANE-START mode (no review head known yet — the runner's call site): the lane's BASE commit. NB this
  // fixture repo's HEAD is at `future`; the runner's arm clone is checked out AT base (`prepareArmClone`).
  assert.equal(await resolveSeedHead({ deps: { git }, clone: source.dir, base: source.base }), source.base, 'the base commit');
  assert.equal(await resolveSeedHead({ deps: { git }, clone: source.dir }), source.future, 'the clone HEAD when no base is known');
  // REVIEW-HEAD mode (the observation-timed caller): an ancestor, never the review head itself.
  assert.equal(await resolveSeedHead({ deps: { git }, clone: source.dir, reviewHead: head }), source.base, 'the merge base');
  assert.equal(await resolveSeedHead({ deps: { git }, clone: source.dir, base: 'nope', reviewHead: head }), source.base, 'first-parent fallback');
  assert.equal(await resolveSeedHead({ deps: { git }, clone: source.dir, base: source.base, reviewHead: source.base }), '', 'never the review head');
  assert.equal(await resolveSeedHead({ deps: { git: null }, clone: source.dir, reviewHead: head }), '', 'no git -> no head');

  // The seeder is a no-op unless enabled; a lane-start call with no dev db is a RECORDED reason, never a throw.
  let calls = 0;
  const spy = () => { calls += 1; return { seeded: true, reviewId: 'x' }; };
  assert.equal(await runForceT4Seed({ deps: { forceT4Seeder: spy }, ticketId: 't', reviewHead: head, enabled: false }), null);
  assert.equal(calls, 0, 'no seeder call when disabled');
  assert.deepEqual(await runForceT4Seed({ deps: { forceT4Seeder: spy }, ticketId: 't' }), { seeded: true, reviewId: 'x' });
  assert.equal(calls, 1, 'exactly one seeder call when enabled (lane-start mode: no review head)');
  assert.deepEqual(await runForceT4Seed({ deps: {}, ticketId: 't' }), { seeded: false, reason: 'no_dev_db' });
});

/* ------------------------------------------------------------------ *
 * Retaining each arm's provider transcripts
 *
 * The end-to-end case lives HERE, not in tests/fair-compare-runner.test.js: that file sits at
 * its 1500-line cap (tools/file-size-lint.js) and this one already imports `runTask` + `createFakeDriver`.
 * ------------------------------------------------------------------ */

/** Three fixture provider transcripts a fake arm "leaves behind"; only their paths matter. */
function writeTranscriptFixtures(root) {
  const mk = (name, body) => { const p = path.join(root, name); fs.writeFileSync(p, body); return p; };
  return {
    lead: mk('lead.jsonl', '{"t":"lead"}\n'),
    worker: mk('worker.jsonl', '{"t":"worker"}\n'),
    reviewer: mk('reviewer.jsonl', '{"t":"reviewer"}\n'),
  };
}

/** The four tables resolves one lane's sessions from, with `rows`: [id, path|null] per session. */
function transcriptsCoreDb(root, { lead, workers = [], reviewers = [], rows = [] }) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(root, 'core.db'));
  try {
    db.exec('CREATE TABLE program_lanes (ticket_id TEXT PRIMARY KEY, ctm_session_id TEXT)');
    db.exec('CREATE TABLE worker_sessions (ctm_session_id TEXT, parent_ctm_session_id TEXT)');
    db.exec('CREATE TABLE lane_final_reviews (ticket_id TEXT, worker_ctm_session_id TEXT)');
    db.exec('CREATE TABLE agent_sessions (ctm_session_id TEXT, jsonl_path TEXT)');
    db.prepare('INSERT INTO program_lanes (ticket_id, ctm_session_id) VALUES (?, ?)').run('tkt-1', lead);
    const insW = db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?, ?)');
    for (const w of workers) insW.run(w.id, w.parent);
    const insR = db.prepare('INSERT INTO lane_final_reviews (ticket_id, worker_ctm_session_id) VALUES (?, ?)');
    for (const r of reviewers) insR.run('tkt-1', r);
    const insA = db.prepare('INSERT INTO agent_sessions (ctm_session_id, jsonl_path) VALUES (?, ?)');
    for (const [id, p] of rows) insA.run(id, p);
  } finally { db.close(); }
}

test('listArmTranscripts keeps ONE entry per distinct transcript row (a resumed session has several)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-core'));
  transcriptsCoreDb(root, {
    lead: 'L1',
    workers: [{ id: 'W1', parent: 'L1' }, { id: 'W3', parent: 'L1' }, { id: 'W2', parent: 'OTHER' }],
    reviewers: ['R1'],
    rows: [
      ['L1', '/tmp/fc/l1.jsonl'], ['L1', '/tmp/fc/l1-resumed.jsonl'], ['L1', '/tmp/fc/l1.jsonl'],
      ['W1', '/tmp/fc/w1.jsonl'], ['W2', '/tmp/fc/w2.jsonl'], ['R1', '/tmp/fc/r1.jsonl'],
    ],
  });
  const entries = await createLaneDriver({ ctmPort: 4321, dataDir: root }).listArmTranscripts({ ticketId: 'tkt-1' });
  const roles = (id) => entries.filter((e) => e.sessionId === id).map((e) => e.role);
  assert.deepEqual(roles('L1'), ['lead', 'lead'], 'two rows -> two entries (the duplicate path is dropped)');
  assert.deepEqual(entries.filter((e) => e.sessionId === 'L1').map((e) => e.path),
    ['/tmp/fc/l1.jsonl', '/tmp/fc/l1-resumed.jsonl'], 'both provider transcripts, in row order');
  assert.deepEqual(roles('W1'), ['worker']);
  assert.deepEqual(roles('R1'), ['reviewer']);
  assert.equal(entries.some((e) => e.sessionId === 'W2'), false, 'a worker of another lead is not this lane\'s');
  const noRow = entries.find((e) => e.sessionId === 'W3');
  assert.deepEqual({ role: noRow.role, path: noRow.path }, { role: 'worker', path: '' }, 'a session with no row -> one empty-path entry');
  // No core.db at all -> [], never a throw.
  assert.deepEqual(await createLaneDriver({ ctmPort: 4321, dataDir: path.join(root, 'nope') }).listArmTranscripts({ ticketId: 'tkt-1' }), []);
  assert.deepEqual(devInstance.DEV_LEDGER_FILES, ['core.db', 'usage.db'], 'the dev-instance ledger list is unchanged');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a fake-driver DD arm run copies one.jsonl per session into <arm>/transcripts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-dd'));
  const source = makeSourceRepo(root);
  const clock = makeClock();
  const runRoot = path.join(root, 'run');
  const fx = writeTranscriptFixtures(root);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { DD: { kind: 'noop-ready' }, review: ['approve'] },
    transcripts: ({ leadSessionId }) => ([
      { sessionId: leadSessionId, role: 'lead', path: fx.lead },
      { sessionId: 'w-1', role: 'worker', path: fx.worker },
      { sessionId: 'w-2', role: 'worker', path: path.join(root, 'gone.jsonl') },
      { sessionId: 'r-1', role: 'reviewer', path: fx.reviewer },
    ]),
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });
  const records = await runTask({
    task: makeTask(source), runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
    caps: CAPS, deps, arms: ['DD'], briefText: 'brief',
  });
  assert.deepEqual(records.map((r) => r.arm), ['DD']);
  const dir = path.join(runRoot, 'arms', 'fixture-task', 'DD', 'transcripts');
  // Exactly one `.jsonl` per PRESENT session plus the index; the absent one has no file.
  assert.deepEqual(fs.readdirSync(dir).sort(), ['index.json', 'lead-1.jsonl', 'reviewer-1.jsonl', 'worker-1.jsonl']);
  assert.equal(fs.readFileSync(path.join(dir, 'lead-1.jsonl'), 'utf8'), '{"t":"lead"}\n');
  assert.equal(fs.readFileSync(path.join(dir, 'reviewer-1.jsonl'), 'utf8'), '{"t":"reviewer"}\n');
  assert.ok(fs.existsSync(path.join(runRoot, 'arms', 'fixture-task', 'DD', 'record.json')), 'record.json still written');
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  assert.equal(index.arm, 'DD');
  const bySession = Object.fromEntries(index.entries.map((e) => [e.sessionId, e]));
  assert.equal(bySession[records[0].leadSessionId].file, 'lead-1.jsonl', 'the session id lives ONLY in index.json');
  assert.equal(bySession['w-1'].file, 'worker-1.jsonl');
  assert.equal(bySession['r-1'].file, 'reviewer-1.jsonl');
  assert.equal(bySession['w-2'].missing, 'ENOENT', 'a missing transcript is recorded, never fatal');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a DL run fills BOTH the DD and the DL transcripts dirs (one lane, two records)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-dl'));
  const source = makeSourceRepo(root);
  const clock = makeClock();
  const runRoot = path.join(root, 'run');
  const patchPath = path.join(root, 'fix.patch');
  fs.writeFileSync(patchPath, ['diff --git a/fix.txt b/fix.txt', 'new file mode 100644', '--- /dev/null', '+++ b/fix.txt', '@@ -0,0 +1 @@', '+fixed', ''].join('\n'));
  const fx = writeTranscriptFixtures(root);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { DD: [{ kind: 'noop-ready' }, { kind: 'apply-patch', patchPath }], review: ['request_changes', 'approve'] },
    transcripts: ({ ticketId }) => ([{ sessionId: `lead-${ticketId}`, role: 'lead', path: fx.lead }]),
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });
  const records = await runTask({
    task: makeTask(source), runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
    caps: CAPS, deps, arms: ['DL'], briefText: 'brief',
  });
  assert.deepEqual(records.map((r) => r.arm).sort(), ['DD', 'DL']);
  for (const arm of ['DD', 'DL']) {
    const dir = path.join(runRoot, 'arms', 'fixture-task', arm, 'transcripts');
    assert.ok(fs.existsSync(path.join(dir, 'lead-1.jsonl')), `${arm}: the lane's transcript is retained`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8')).arm, arm);
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('a driver whose listArmTranscripts throws is recorded in index.json and the arm still finishes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-throw'));
  const source = makeSourceRepo(root);
  const clock = makeClock();
  const runRoot = path.join(root, 'run');
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { DD: { kind: 'noop-ready' }, review: ['approve'] },
    transcripts: () => { const err = new Error('listing exploded'); err.code = 'EBROKEN'; throw err; },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });
  const records = await runTask({
    task: makeTask(source), runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
    caps: CAPS, deps, arms: ['DD'], briefText: 'brief',
  });
  assert.deepEqual(records.map((r) => r.arm), ['DD'], 'the arm still finishes (never stalls)');
  const index = JSON.parse(fs.readFileSync(path.join(runRoot, 'arms', 'fixture-task', 'DD', 'transcripts', 'index.json'), 'utf8'));
  assert.deepEqual(index.entries.map((e) => e.missing), ['listing:EBROKEN'], 'the listing failure is RECORDED');
  assert.equal(fs.readdirSync(path.join(runRoot, 'arms', 'fixture-task', 'DD', 'transcripts')).length, 1, 'only index.json');
  fs.rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * no scratch left behind
 * ------------------------------------------------------------------ */

test.after(() => {
  // The fixtures live under os.tmpdir(); nothing in the repo. Nothing to clean up explicitly (the
  // OS owns it), but assert the invariants this file promises.
  assert.ok(fs.existsSync(path.join(__dirname, 'fair-compare-driver.test.js')));
});
